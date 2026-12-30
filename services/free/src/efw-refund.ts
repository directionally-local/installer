/**
 * ENG-1213 (Sina, 30 Dec 10:27): auto-refund a charge when Stripe raises an early fraud warning
 * (radar.early_fraud_warning). A charge refunded before it becomes a dispute avoids the ~$15
 * dispute fee and does not count toward the dispute rate.
 *
 * One sweep, run from the 10-minute tick at most once every 15 minutes: list the EFWs created in
 * the last 30 days (Stripe's list endpoint), and for each actionable one that is ours, not
 * already refunded and not disputed, refund the charge in full (reason=fraudulent, idempotency
 * efw-<efw id>), cancel the plan subscription the charge's invoice identifies (ENG-415 path:
 * cancelSubscription + endPlanForRefund) and record one refund log row (funnel event `refunded`
 * with reason `efw`), plus the #growth refund notice and the owner alert. One action per EFW id,
 * idempotent across sweep runs and retries (Directory markBillingEvent). Never blocks the
 * account, never emails the user. Kill switch: runtime config efwAutoRefund (default on; off
 * logs and Slacks only).
 */
import type { Ctx, Env } from "./app.js";
import type { Fetch } from "../../shared/src/github.js";
import { account, alert, directory, runtime } from "./app.js";
import { directoryFor } from "./directory-rpc.js";
import { readFreeConfig } from "./config.js";
import { applyOverrides } from "./runtime-config.js";
import { accountIdOf } from "./accounts.js";
import { isPlanId } from "./plan-prices.js";
import { idOf, stripeRequest, StripeError } from "./stripe.js";
import { sendGrowthRefundNotice } from "./growth-payments.js";
import { chargeAccount, chargeSubscriptionId, endPlanForRefund, recordFunnel } from "./paid-web.js";

/** How far back the EFW list looks on each sweep (the first run backfills 30 days). */
export const EFW_LOOKBACK_MS = 30 * 86_400_000;
/** At most one sweep per this window (the 10-minute tick runs it at most once per 15 minutes). */
export const EFW_SWEEP_WINDOW_MS = 15 * 60_000;
/** Stripe pages of 100 EFWs; 5 pages is 500 EFWs in the window, far beyond what a day raises. */
const EFW_MAX_PAGES = 5;

export type EfwSweepResult = {
  /** EFWs listed in the lookback window (every one, actionable or not). */
  read: number;
  /** Actionable EFWs refunded and cancelled by this sweep. */
  refunded: number;
  /** Actionable EFWs already handled (duplicate sweep/retry), already refunded or disputed. */
  skipped: number;
  /** One line per EFW for the admin run log. */
  lines: string[];
};

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/**
 * One EFW sweep. `c.config.efwAutoRefund` false: logs and Slacks only (no refund, no cancel).
 * Never throws for one EFW (the line says what failed); throws only when the Stripe list itself
 * fails, so the caller's catch logs it.
 */
export async function runEfwAutoRefund(c: Ctx): Promise<EfwSweepResult> {
  const result: EfwSweepResult = { read: 0, refunded: 0, skipped: 0, lines: [] };
  const key = c.config.stripe.secretKey;
  if (!key) return result;
  const dir = directory(c);
  const effective = (await runtime(c)).config;
  const autoRefund = effective.efwAutoRefund !== false;
  const fold: Record<string, unknown> = {};
  for (let page = 0; page < EFW_MAX_PAGES; page++) {
    const query: Record<string, unknown> = { limit: 100, "created[gte]": Math.floor((c.now() - EFW_LOOKBACK_MS) / 1000) };
    if (typeof fold.starting_after === "string") query.starting_after = fold.starting_after;
    let listing: Record<string, any>;
    try {
      listing = await stripeRequest(c.fetch, key, "GET", "/v1/radar/early_fraud_warnings", query);
    } catch (error) {
      // A Stripe error here (bad key, API change) must not be silent: log and alert once per sweep.
      const message = error instanceof StripeError ? error.message : error instanceof Error ? error.message : "error";
      result.lines.push(`list failed: ${message}`);
      throw error;
    }
    const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
    for (const efw of data) {
      result.read++;
      const id = idOf(efw.id);
      if (!id) continue;
      try {
        const outcome = await settleEfw(c, efw, id, autoRefund, key);
        result.lines.push(outcome.line);
        if (outcome.action === "refund") result.refunded++;
        else if (outcome.action === "skip") result.skipped++;
      } catch (error) {
        const message = error instanceof StripeError ? error.message : error instanceof Error ? error.message : "error";
        result.lines.push(`efw ${id}: error (${message})`);
        console.error("efw auto refund: one warning failed", error instanceof Error ? error.name : "error");
      }
    }
    const last = data[data.length - 1];
    if (listing.has_more !== true || typeof last?.id !== "string" || data.length === 0) break;
    fold.starting_after = last.id;
  }
  if (result.refunded > 0 || result.skipped > 0) {
    try {
      await dir.claimGuardAlert(`efw-sweep:${Math.floor(c.now() / EFW_SWEEP_WINDOW_MS)}`, c.now(), EFW_SWEEP_WINDOW_MS);
    } catch {
      // best-effort bookkeeping only
    }
  }
  return result;
}

type EfwOutcome = { action: "refund" | "skip" | "observe"; line: string };

/** Handles one EFW: checks, refunds, cancels the plan subscription, records and notifies. */
async function settleEfw(c: Ctx, efw: Record<string, any>, efwId: string, autoRefund: boolean, key: string): Promise<EfwOutcome> {
  const dir = directory(c);
  const chargeId = idOf(efw.charge);
  const fraudType = typeof efw.fraud_type === "string" ? efw.fraud_type : "unknown";
  const actionable = efw.actionable === true;
  const marker = `efw:${efwId}`;
  // One action per EFW id, across sweep runs and retries. Claimed before any money moves so a
  // concurrent sweep cannot refund twice; a failed refund releases the claim (below).
  if (await dir.billingEventSeen(marker)) return { action: "skip", line: `efw ${efwId}: already handled` };
  if (!chargeId) return { action: "skip", line: `efw ${efwId}: no charge` };
  if (!actionable) return { action: "skip", line: `efw ${efwId}: not actionable` };
  if (!autoRefund) {
    await alert(c, [{ subject: `dl.new: early fraud warning (${fraudType}) not auto-refunded`, text: `Stripe raised early fraud warning ${efwId} on charge ${chargeId} (fraud_type ${fraudType}). The efwAutoRefund switch is off, so nothing was refunded or cancelled. Refund it in the Stripe Dashboard or switch it on.` }]);
    await dir.markBillingEvent(marker, "efw.observed", c.now());
    return { action: "observe", line: `efw ${efwId}: efwAutoRefund off, logged + alerted only` };
  }
  const charge = (await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`)) as Record<string, any>;
  const accountNumber = await chargeAccount(c, charge);
  if (accountNumber === undefined) return { action: "skip", line: `efw ${efwId}: charge ${chargeId} is not a dl.new charge` };
  const amount = num(charge.amount);
  const alreadyRefunded = charge.refunded === true || (amount > 0 && num(charge.amount_refunded) >= amount);
  if (alreadyRefunded) {
    await dir.markBillingEvent(marker, "efw.already_refunded", c.now());
    return { action: "skip", line: `efw ${efwId}: charge ${chargeId} already refunded` };
  }
  const disputed = charge.disputed === true || !!(charge.dispute && typeof charge.dispute === "object");
  if (disputed) {
    await dir.markBillingEvent(marker, "efw.disputed", c.now());
    return { action: "skip", line: `efw ${efwId}: charge ${chargeId} already disputed, left to the dispute flow` };
  }
  if (!(await dir.markBillingEvent(marker, "efw.claimed", c.now()))) return { action: "skip", line: `efw ${efwId}: already handled` };
  try {
    // Full refund, reason=fraudulent, idempotency key efw-<id> (a retried POST returns the same refund).
    const refund = await stripeRequest(c.fetch, key, "POST", "/v1/refunds", { charge: chargeId, reason: "fraudulent" }, `efw-${efwId}`);
    const refundedCents = num(refund.amount) || amount;
    const currency = typeof refund.currency === "string" ? refund.currency : "usd";
    // #growth hears money leave right away (ENG-560), before the cancel can fail.
    await sendGrowthRefundNotice(c, { reason: "early-fraud-warning", amountCents: refundedCents, currency });
    // Cancel the plan subscription the charge's invoice identifies, immediately (ENG-415 path). A
    // top-up / one-off charge has no plan subscription: refund only.
    const person = account(c, accountNumber);
    const subscriptionId = await chargeSubscriptionId(c, charge, person);
    let planEnded = false;
    if (subscriptionId && isPlanId((await person.listSubscriptions()).find((row) => row.subscriptionId === subscriptionId)?.tier ?? "")) {
      await endPlanForRefund(c, accountNumber, { subscriptionId, funnelId: `refund:${chargeId}`, amountCents: refundedCents, reason: "efw" });
      planEnded = true;
    } else {
      // No plan subscription (top-up / one-off charge): still one refund log row, reason efw.
      await recordFunnel(c, { id: `refund:${chargeId}`, at: c.now(), event: "refunded", account: accountNumber, props: { amountCents: refundedCents, reason: "efw", result: fraudType } });
    }
    await alert(c, [{ subject: `dl.new: early fraud warning (${fraudType}) auto-refunded for ${accountIdOf(accountNumber)}`, text: `Stripe raised early fraud warning ${efwId} on charge ${chargeId} (fraud_type ${fraudType}). Refunded $${(refundedCents / 100).toFixed(2)} (reason fraudulent); plan subscription ${subscriptionId ? (planEnded ? `cancelled (${subscriptionId})` : "not found") : "none (top-up/one-off charge)"}. The account was not blocked.` }]);
    await dir.markBillingEvent(marker, "efw.refunded", c.now());
    return { action: "refund", line: `efw ${efwId}: refunded ${refundedCents} on ${chargeId} for ${accountIdOf(accountNumber)}${planEnded ? " + plan cancelled" : ""}` };
  } catch (error) {
    // Release the claim: a retried sweep gets another go (the refund's idempotency key makes a
    // second POST harmless).
    try { await dir.clearBillingEvent(marker); } catch { /* ignore */ }
    throw error;
  }
}

/** GET /admin/paid/efw-sweep: runs one sweep now (the live-proof endpoint, admin only). */
export async function efwSweepAdmin(c: Ctx): Promise<Response> {
  try {
    const result = await runEfwAutoRefund(c);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "error";
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
}

/**
 * The cron entry (the 10-minute tick): at most one sweep per 15 minutes, claimed in the Directory
 * (`efw-sweep` guard key), so a 10-minute tick runs the sweep every 15-20 minutes; never throws.
 */
export async function runEfwAutoRefundCron(env: Env, fetcher: Fetch, now: () => number): Promise<EfwSweepResult | undefined> {
  if (!env.DIRECTORY) return undefined;
  const at = now();
  const directoryStub = directoryFor(env, "cron:efw-auto-refund", now);
  const config = applyOverrides(readFreeConfig(env as unknown as Record<string, unknown>), await directoryStub.overrides());
  if (!config.stripe.secretKey) return undefined;
  if (!(await directoryStub.claimGuardAlert("efw-sweep", at, EFW_SWEEP_WINDOW_MS))) return undefined;
  const c = { request: new Request("https://free.directionallylocal.com/admin/paid/efw-sweep"), url: new URL("https://free.directionallylocal.com/admin/paid/efw-sweep"), env, config, now: () => at, fetch: fetcher, ip: "127.0.0.1", ipNet: "127.0.0.1", base: "https://free.directionallylocal.com", statusCache: { value: undefined, at: 0 }, providersCache: { value: undefined, at: 0 }, emailGapMs: 0 } as unknown as Ctx;
  try {
    const result = await runEfwAutoRefund(c);
    if (result.read > 0) console.log(`efw auto refund: read ${result.read}, refunded ${result.refunded}, skipped ${result.skipped}`);
    return result;
  } catch (error) {
    console.error("efw auto refund: sweep failed", error instanceof Error ? error.name : "error");
    return undefined;
  }
}
