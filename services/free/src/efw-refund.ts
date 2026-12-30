/**
 * ENG-1213 (Sina, 30 Dec 10:27): auto-refund a charge when Stripe raises an early fraud warning
 * (radar.early_fraud_warning). A charge refunded before it becomes a dispute avoids the ~$15
 * dispute fee and does not count toward the dispute rate.
 *
 * One sweep, run from the 10-minute tick at most once every 15 minutes: list the EFWs created in
 * the last 30 days (Stripe's list endpoint), and for each actionable one that is ours, not
 * already refunded and not disputed, refund the charge in full (reason=fraudulent, idempotency
 * efw-<efw id>), cancel the subscription the charge's invoice identifies, immediately (whatever
 * its tier: a plan or a teams subscription) and record one refund log row (funnel event
 * `refunded` with reason `efw`), plus the #growth refund notice and the owner alert. One action
 * per EFW id, idempotent across sweep runs and retries (Directory markBillingEvent):
 *   - `efw:<id>` is claimed before the refund POST and marked `efw.refunded` the moment the POST
 *     returns; it is never cleared afterwards (a failed POST releases it; the idempotency key
 *     efw-<id> makes the retry safe);
 *   - the cancel is its own retriable step: a pending `efw-cancel:<id>` marker is retried on
 *     every sweep until the subscription is cancelled, and the owner is alerted when a cancel
 *     fails;
 *   - with the kill switch off (runtime config efwAutoRefund, default on) the EFW is only
 *     alerted about, deduped on a separate `efw-observed:<id>` marker, so turning the switch
 *     back on still refunds it.
 * Never blocks the account, never emails the user.
 */
import type { Ctx, Env } from "./app.js";
import type { Fetch } from "../../shared/src/github.js";
import { account, alert, directory, runtime } from "./app.js";
import { directoryFor } from "./directory-rpc.js";
import { readFreeConfig } from "./config.js";
import { applyOverrides } from "./runtime-config.js";
import { accountIdOf } from "./accounts.js";
import { idOf, invoiceSubscription, stripeRequest, StripeError } from "./stripe.js";
import { sendGrowthRefundNotice } from "./growth-payments.js";
import { cancelSubscriptionForEfwRefund, chargeAccount, recordFunnel } from "./paid-web.js";

/** How far back the EFW list looks on each sweep (the first run backfills 30 days). */
export const EFW_LOOKBACK_MS = 30 * 86_400_000;
/** At most one sweep per this window (the 10-minute tick runs it at most once per 15 minutes). */
export const EFW_SWEEP_WINDOW_MS = 15 * 60_000;
/** Stripe pages of 100 EFWs; 5 pages is 500 EFWs in the window, far beyond what a day raises. */
const EFW_MAX_PAGES = 5;

export type EfwSweepResult = {
  /** EFWs listed in the lookback window (every one, actionable or not). */
  read: number;
  /** Actionable EFWs refunded (and cancelled) by this sweep. */
  refunded: number;
  /** Actionable EFWs already handled (duplicate sweep/retry), already refunded or disputed. */
  skipped: number;
  /** One line per EFW for the admin run log. */
  lines: string[];
};

/** Dry-run result: the same listing and decisions, nothing written anywhere. */
export type EfwDryRunResult = {
  dryRun: true;
  read: number;
  wouldRefund: number;
  skipped: number;
  lines: string[];
};

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const messageOf = (error: unknown): string => (error instanceof StripeError ? error.message : error instanceof Error ? error.message : "error");

/** The EFW markers kept in the Directory's billing_events table. */
const efwMarker = (id: string) => `efw:${id}`;
const cancelMarker = (id: string) => `efw-cancel:${id}`;
const cancelAlertMarker = (id: string) => `efw-cancel-alert:${id}`;
const observedMarker = (id: string) => `efw-observed:${id}`;

/** Lists EFWs created in the lookback window (paginated, newest first as Stripe returns them). */
async function listEfws(c: Ctx, key: string): Promise<Array<{ efw: Record<string, any>; id: string }>> {
  const out: Array<{ efw: Record<string, any>; id: string }> = [];
  const fold: Record<string, unknown> = {};
  for (let page = 0; page < EFW_MAX_PAGES; page++) {
    const query: Record<string, unknown> = { limit: 100, "created[gte]": Math.floor((c.now() - EFW_LOOKBACK_MS) / 1000) };
    if (typeof fold.starting_after === "string") query.starting_after = fold.starting_after;
    const listing = await stripeRequest(c.fetch, key, "GET", "/v1/radar/early_fraud_warnings", query);
    const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
    for (const efw of data) out.push({ efw, id: idOf(efw.id) ?? "" });
    const last = data[data.length - 1];
    if (listing.has_more !== true || typeof last?.id !== "string" || data.length === 0) break;
    fold.starting_after = last.id;
  }
  return out;
}

/** Why an already-refunded or disputed charge is left alone; undefined otherwise. */
function chargeSkipReason(charge: Record<string, any>): string | undefined {
  const amount = num(charge.amount);
  if (charge.refunded === true || (amount > 0 && num(charge.amount_refunded) >= amount)) return "already refunded";
  if (charge.disputed === true || !!(charge.dispute && typeof charge.dispute === "object")) return "already disputed";
  return undefined;
}

/**
 * One EFW sweep (the real, acting path). `c.config.efwAutoRefund` false: logs and Slacks only
 * (no refund, no cancel). Never throws for one EFW (the line says what failed); throws only when
 * the Stripe list itself fails, so the caller's catch logs it.
 */
export async function runEfwAutoRefund(c: Ctx): Promise<EfwSweepResult> {
  const result: EfwSweepResult = { read: 0, refunded: 0, skipped: 0, lines: [] };
  const key = c.config.stripe.secretKey;
  if (!key) return result;
  const dir = directory(c);
  const effective = (await runtime(c)).config;
  const autoRefund = effective.efwAutoRefund !== false;
  let rows: Array<{ efw: Record<string, any>; id: string }>;
  try {
    rows = await listEfws(c, key);
  } catch (error) {
    result.lines.push(`list failed: ${messageOf(error)}`);
    throw error;
  }
  for (const { efw, id: efwId } of rows) {
    result.read++;
    if (!efwId) continue;
    try {
      const outcome = await settleEfw(c, efw, efwId, autoRefund, key);
      result.lines.push(outcome.line);
      if (outcome.action === "refund") result.refunded++;
      else if (outcome.action === "skip") result.skipped++;
    } catch (error) {
      result.lines.push(`efw ${efwId}: error (${messageOf(error)})`);
      console.error("efw auto refund: one warning failed", error instanceof Error ? error.name : "error");
    }
  }
  return result;
}

/**
 * One dry run: the same listing and decisions as runEfwAutoRefund, writing nothing (no Stripe
 * write, no Directory row, no alert). This is what GET /admin/paid/efw-sweep answers.
 */
export async function dryRunEfwAutoRefund(c: Ctx): Promise<EfwDryRunResult> {
  const result: EfwDryRunResult = { dryRun: true, read: 0, wouldRefund: 0, skipped: 0, lines: [] };
  const key = c.config.stripe.secretKey;
  if (!key) return result;
  const dir = directory(c);
  const effective = (await runtime(c)).config;
  const autoRefund = effective.efwAutoRefund !== false;
  const rows = await listEfws(c, key);
  for (const { efw, id: efwId } of rows) {
    result.read++;
    if (!efwId) continue;
    try {
      const line = await dryRunEfw(c, dir, efw, efwId, autoRefund, key);
      result.lines.push(line.line);
      if (line.wouldRefund) result.wouldRefund++;
      else result.skipped++;
    } catch (error) {
      result.lines.push(`efw ${efwId}: error (${messageOf(error)})`);
    }
  }
  return result;
}

type EfwOutcome = { action: "refund" | "skip" | "observe"; line: string };

/**
 * The subscription the charge's invoice names, when it is on this account's own rows (any tier:
 * a plan, a teams subscription, a Fast plan); undefined for a top-up / one-off charge. The
 * invoice lookup tolerates a missing invoice (it falls back to the charge's own invoice id).
 */
async function ownedInvoiceSubscription(c: Ctx, charge: Record<string, any>, accountNumber: number, key: string): Promise<string | undefined> {
  const invoiceId = idOf(charge.invoice);
  if (!invoiceId) return undefined;
  let invoice: Record<string, any>;
  try {
    invoice = await stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(invoiceId)}`);
  } catch {
    return undefined;
  }
  const subscriptionId = invoiceSubscription(invoice).subscriptionId ?? idOf(charge.subscription);
  if (!subscriptionId) return undefined;
  const rows = await account(c, accountNumber).listSubscriptions();
  return rows.some((row) => row.subscriptionId === subscriptionId) ? subscriptionId : undefined;
}

async function dryRunEfw(c: Ctx, dir: ReturnType<typeof directory>, efw: Record<string, any>, efwId: string, autoRefund: boolean, key: string): Promise<{ wouldRefund: boolean; line: string }> {
  const chargeId = idOf(efw.charge);
  if (!chargeId) return { wouldRefund: false, line: `efw ${efwId}: would skip (no charge)` };
  if (efw.actionable !== true) return { wouldRefund: false, line: `efw ${efwId}: would skip (not actionable)` };
  if (await dir.billingEventSeen(cancelMarker(efwId))) return { wouldRefund: true, line: `efw ${efwId}: would retry the cancel of the subscription on charge ${chargeId}` };
  if (await dir.billingEventSeen(efwMarker(efwId))) return { wouldRefund: false, line: `efw ${efwId}: would skip (already handled)` };
  if (!autoRefund) return { wouldRefund: false, line: `efw ${efwId}: efwAutoRefund off, would alert only` };
  const charge = (await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`)) as Record<string, any>;
  const accountNumber = await chargeAccount(c, charge);
  if (accountNumber === undefined) return { wouldRefund: false, line: `efw ${efwId}: would skip (charge ${chargeId} is not a dl.new charge)` };
  const state = chargeSkipReason(charge);
  if (state !== undefined) return { wouldRefund: false, line: `efw ${efwId}: would skip (${state})` };
  const subscriptionId = await ownedInvoiceSubscription(c, charge, accountNumber, key);
  return {
    wouldRefund: true,
    line: `efw ${efwId}: would refund ${num(charge.amount)} on ${chargeId} for ${accountIdOf(accountNumber)}${subscriptionId ? ` + cancel ${subscriptionId}` : ""}`,
  };
}

/** Handles one EFW: checks, refunds, then cancels the subscription and notifies. */
async function settleEfw(c: Ctx, efw: Record<string, any>, efwId: string, autoRefund: boolean, key: string): Promise<EfwOutcome> {
  const dir = directory(c);
  const chargeId = idOf(efw.charge);
  const fraudType = typeof efw.fraud_type === "string" ? efw.fraud_type : "unknown";
  // A cancel that failed after a successful refund is retried on every sweep until it succeeds.
  if (await dir.billingEventSeen(cancelMarker(efwId))) return retryCancelEfw(c, efw, efwId, fraudType, key);
  const marker = efwMarker(efwId);
  if (await dir.billingEventSeen(marker)) return { action: "skip", line: `efw ${efwId}: already handled` };
  if (!chargeId) return { action: "skip", line: `efw ${efwId}: no charge` };
  if (efw.actionable !== true) return { action: "skip", line: `efw ${efwId}: not actionable` };
  if (!autoRefund) {
    // Deduped on its own marker, so efw:<id> stays free: switching efwAutoRefund back on still
    // refunds this warning on the next sweep.
    if (await dir.markBillingEvent(observedMarker(efwId), "efw.observed", c.now())) {
      await alert(c, [{ subject: `dl.new: early fraud warning (${fraudType}) not auto-refunded`, text: `Stripe raised early fraud warning ${efwId} on charge ${chargeId} (fraud_type ${fraudType}). The efwAutoRefund switch is off, so nothing was refunded or cancelled. Refund it in the Stripe Dashboard or switch it on.` }]);
    }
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
  let refund: Record<string, any>;
  try {
    // Full refund, reason=fraudulent, idempotency key efw-<id>: a retried POST returns the same refund.
    refund = await stripeRequest(c.fetch, key, "POST", "/v1/refunds", { charge: chargeId, reason: "fraudulent" }, `efw-${efwId}`);
  } catch (error) {
    // The refund itself did not go through: release the claim so the next sweep retries it.
    try { await dir.clearBillingEvent(marker); } catch { /* ignore */ }
    throw error;
  }
  // The money has moved: the EFW is refunded for good from here on. Write the pending-cancel
  // marker FIRST, so a storage failure between these writes can never lose the cancel (the next
  // sweep retries it from efw-cancel:<id>). Then the claim row becomes the refunded row (one per
  // EFW id, never cleared again); only a failed refund (above) clears it.
  await dir.markBillingEvent(cancelMarker(efwId), "efw.cancel_pending", c.now());
  await dir.clearBillingEvent(marker);
  await dir.markBillingEvent(marker, "efw.refunded", c.now());
  const refundedCents = num(refund.amount) || amount;
  const currency = typeof refund.currency === "string" ? refund.currency : "usd";
  // #growth hears money leave right away (ENG-560); a notice failure never undoes the refund.
  try {
    await sendGrowthRefundNotice(c, { reason: "early-fraud-warning", amountCents: refundedCents, currency });
  } catch (error) {
    console.error("efw auto refund: growth notice failed", error instanceof Error ? error.name : "error");
  }
  const outcome = await cancelAndFinishEfw(c, charge, efwId, chargeId, accountNumber, refundedCents, fraudType, key, false);
  if (outcome === "cancel_failed") return { action: "refund", line: `efw ${efwId}: refunded ${refundedCents} on ${chargeId} for ${accountIdOf(accountNumber)}, cancel pending` };
  return { action: "refund", line: `efw ${efwId}: refunded ${refundedCents} on ${chargeId} for ${accountIdOf(accountNumber)}${outcome === "canceled" ? " + subscription cancelled" : ""}` };
}

/**
 * The cancel step after the refund went through: cancels the subscription the charge's invoice
 * identifies (any tier), writes the refund log row, clears the pending marker and alerts. A
 * failure leaves `efw-cancel:<id>` in place for the next sweep and alerts the owner (once).
 * Returns "canceled" (subscription cancelled), "none" (no subscription on this account) or
 * "cancel_failed".
 */
async function cancelAndFinishEfw(
  c: Ctx,
  charge: Record<string, any>,
  efwId: string,
  chargeId: string,
  accountNumber: number,
  refundedCents: number,
  fraudType: string,
  key: string,
  retry: boolean,
): Promise<"canceled" | "none" | "cancel_failed"> {
  const dir = directory(c);
  const person = account(c, accountNumber);
  const acct = accountIdOf(accountNumber);
  let subscriptionId: string | undefined;
  let owned = false;
  try {
    const fresh = retry ? ((await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`)) as Record<string, any>) : charge;
    subscriptionId = await ownedInvoiceSubscription(c, fresh, accountNumber, key);
    owned = subscriptionId !== undefined;
    if (owned && subscriptionId) {
      await cancelSubscriptionForEfwRefund(c, accountNumber, { subscriptionId, funnelId: `refund:${chargeId}`, amountCents: refundedCents });
    } else {
      // Top-up / one-off charge (no subscription on this account): refund only, one log row.
      await recordFunnel(c, { id: `refund:${chargeId}`, at: c.now(), event: "refunded", account: accountNumber, props: { amountCents: refundedCents, reason: "efw", result: fraudType } });
    }
  } catch (error) {
    // Alert the owner once per EFW (the first failure: the next sweep retries the cancel).
    if (await dir.markBillingEvent(cancelAlertMarker(efwId), "efw.cancel_failed", c.now())) {
      await alert(c, [{ subject: `dl.new: early fraud warning auto-refund: cancel FAILED for ${acct}`, text: `Stripe early fraud warning ${efwId} on charge ${chargeId} (fraud_type ${fraudType}) was refunded, but cancelling ${subscriptionId ?? "its subscription"} failed (${messageOf(error)}). The next sweep retries the cancel; cancel it in the Stripe Dashboard if it keeps failing. The account was not blocked.` }]);
    }
    return "cancel_failed";
  }
  await dir.clearBillingEvent(cancelMarker(efwId));
  const what = owned && subscriptionId ? `subscription cancelled (${subscriptionId})${retry ? ", retried" : ""}` : "no subscription on this account (top-up/one-off charge)";
  await alert(c, [{ subject: `dl.new: early fraud warning (${fraudType}) auto-refunded for ${acct}`, text: `Stripe raised early fraud warning ${efwId} on charge ${chargeId} (fraud_type ${fraudType}). Refunded $${(refundedCents / 100).toFixed(2)} (reason fraudulent); ${what}. The account was not blocked.` }]);
  return owned ? "canceled" : "none";
}

/** A pending cancel from an earlier sweep: retry it on this sweep. */
async function retryCancelEfw(c: Ctx, efw: Record<string, any>, efwId: string, fraudType: string, key: string): Promise<EfwOutcome> {
  const dir = directory(c);
  const chargeId = idOf(efw.charge);
  if (!chargeId) {
    await dir.clearBillingEvent(cancelMarker(efwId));
    return { action: "skip", line: `efw ${efwId}: pending cancel has no charge, marker cleared` };
  }
  const charge = (await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`)) as Record<string, any>;
  const accountNumber = await chargeAccount(c, charge);
  if (accountNumber === undefined) {
    if (await dir.markBillingEvent(cancelAlertMarker(efwId), "efw.cancel_failed", c.now())) {
      await alert(c, [{ subject: `dl.new: early fraud warning auto-refund: cancel FAILED for charge ${chargeId}`, text: `Stripe early fraud warning ${efwId} on charge ${chargeId} (fraud_type ${fraudType}) was refunded, but the cancel retry cannot find a dl.new account for the charge. Check the Stripe Dashboard. The account was not blocked.` }]);
    }
    return { action: "skip", line: `efw ${efwId}: cancel retry failed (charge ${chargeId} is not a dl.new charge)` };
  }
  const refundedCents = num(charge.amount) - num(charge.amount_refunded) > 0 ? num(charge.amount) - num(charge.amount_refunded) : num(charge.amount);
  const outcome = await cancelAndFinishEfw(c, charge, efwId, chargeId, accountNumber, refundedCents, fraudType, key, true);
  if (outcome === "cancel_failed") return { action: "skip", line: `efw ${efwId}: cancel retry failed, left pending` };
  return { action: "refund", line: `efw ${efwId}: cancel retried for ${accountIdOf(accountNumber)}${outcome === "canceled" ? " + subscription cancelled" : " (no subscription)"}` };
}

/** GET /admin/paid/efw-sweep is a dry run (writes nothing); POST runs the real sweep. */
export async function efwSweepAdmin(c: Ctx, dryRun: boolean): Promise<Response> {
  try {
    if (dryRun) return Response.json({ ok: true, ...(await dryRunEfwAutoRefund(c)) });
    const result = await runEfwAutoRefund(c);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return Response.json({ ok: false, error: messageOf(error) }, { status: 502 });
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
