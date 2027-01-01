/** ENG-1256. Read-only Stripe evidence; the sole action is the existing admin hold release.
 * A bounded/incomplete history is NOT a clean history. No customer data goes into alerts.
 */
import { directory, type Ctx, type Env } from "./app.js";
import type { Fetch } from "../../shared/src/github.js";
import { directoryFor } from "./directory-rpc.js";
import { readFreeConfig, type FreeConfig } from "./config.js";
import { applyOverrides } from "./runtime-config.js";
import type { PaymentReviewRow } from "./payment-review-store.js";
import { postReviewAlert, releaseReviewHold } from "./payment-review.js";
import { idOf, invoiceSubscription, stripeRequest } from "./stripe.js";

export const REVIEW_AUTO_WINDOW_MS = 10 * 60_000;
export const REVIEW_AUTO_MAX_ROWS = 5;
export const REVIEW_AUTO_MAX_PAGES = 3;
const DAY_MS = 86_400_000;
const MAX_READS = 40;
const EVIDENCE_TIMEOUT_MS = 15_000;

/** Only these locally authored diagnostics may appear in an evaluation alert. */
class EvidenceError extends Error {}

type Rule = 1 | 2 | 3 | 4 | 5;
export type AutoReviewDecision = { action: "hold" | "release"; rule: Rule; reason: string };
const RELEASE_DECISION: AutoReviewDecision = { action: "release", rule: 5, reason: "CVC pass, risk_score <75, complete clean history, supported hold signals" };
const releaseAlertPending = (subscriptionId: string) => "payment-review-auto-release-alert-pending:" + subscriptionId;
export interface AutoReviewEvidence {
  fraud?: boolean;
  blocked?: boolean;
  failedIntents?: number;
  cvc?: string | null;
  riskScore?: number | null;
  /** All other release preconditions (live subscription, paid/unrefunded charge, supported signals). */
  releaseEligible?: boolean;
  releaseIssue?: string;
  failure?: { rule: Rule; reason: string };
}

/** Ordered, pure, conservative tree. Positive earlier evidence wins over every later rule. */
export function autoReviewDecision(e: AutoReviewEvidence): AutoReviewDecision {
  const hold = (rule: Rule, reason: string): AutoReviewDecision => ({ action: "hold", rule, reason });
  if (e.fraud === true) return hold(1, "early fraud warning or dispute on charge/customer");
  if (e.fraud !== false || e.failure?.rule === 1) return hold(1, e.failure?.reason ?? "fraud history incomplete");
  if (e.blocked === true || (typeof e.failedIntents === "number" && e.failedIntents >= 2)) return hold(2, "checkout blocklist or repeated failed payment_intents in rolling 24h");
  if (e.blocked !== false || !Number.isSafeInteger(e.failedIntents) || e.failedIntents! < 0 || e.failure?.rule === 2) return hold(2, e.failure?.reason ?? "blocklist/payment_intent history incomplete");
  if (e.cvc !== "pass") return hold(3, "CVC is not pass (including missing CVC)");
  if (typeof e.riskScore !== "number" || !Number.isFinite(e.riskScore) || e.riskScore < 0 || e.riskScore > 100) return hold(4, "Stripe risk_score missing or invalid (expected 0..100)");
  if (e.riskScore >= 75) return hold(4, "Stripe risk_score >=75");
  if (e.failure || e.releaseIssue || e.releaseEligible !== true) return hold(5, e.failure?.reason ?? e.releaseIssue ?? "release eligibility incomplete");
  return { ...RELEASE_DECISION };
}

export async function paymentReviewAutoMode(c: Ctx): Promise<FreeConfig["paymentReviewAuto"]> {
  return applyOverrides(c.config, await directory(c).overrides()).paymentReviewAuto;
}

/** A request and wall-clock budget as well as page bounds (including charge resolutions). */
export async function evaluatePaymentReview(c: Ctx, row: PaymentReviewRow): Promise<AutoReviewDecision> {
  const e: AutoReviewEvidence = {};
  let stage: Rule = 1;
  let operation = "held charge";
  const deadline = Date.now() + EVIDENCE_TIMEOUT_MS;
  let reads = 0;
  const key = c.config.stripe.secretKey;
  const charges = new Map<string, Record<string, any>>();
  const read = async (path: string, query: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    if (!key) throw new EvidenceError("Stripe not configured");
    if (++reads > MAX_READS || Date.now() >= deadline) throw new EvidenceError("evidence read/time budget exhausted");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new EvidenceError("lookup timed out"));
      }, Math.min(5000, deadline - Date.now()));
    });
    try {
      // Race the complete Stripe read, including JSON parsing, not just response headers.
      return await Promise.race([stripeRequest((input, init) => c.fetch(input, { ...init, signal: controller.signal }), key, "GET", path, query), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  const chargeOf = async (value: unknown): Promise<Record<string, any>> => {
    const id = idOf(value);
    if (!id) throw new EvidenceError("missing charge reference");
    if (charges.has(id)) return charges.get(id)!;
    const charge = await read("/v1/charges/" + encodeURIComponent(id));
    if (charge.id !== id || !idOf(charge.customer)) throw new EvidenceError("missing charge/customer evidence");
    charges.set(id, charge);
    return charge;
  };
  const list = async (path: string, query: Record<string, unknown> = {}): Promise<Array<Record<string, any>>> => {
    const out: Array<Record<string, any>> = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < REVIEW_AUTO_MAX_PAGES; page++) {
      const response = await read(path, { ...query, limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
      if (!Array.isArray(response.data) || typeof response.has_more !== "boolean" || response.data.length > 100) throw new EvidenceError("malformed history page");
      for (const item of response.data) {
        const id = item?.id;
        if (typeof id !== "string" || !id || seen.has(id)) throw new EvidenceError("missing/repeated history id");
        seen.add(id);
        out.push(item);
      }
      if (!response.has_more) return out;
      cursor = idOf(response.data.at(-1)?.id);
      if (!cursor) throw new EvidenceError("missing pagination cursor");
    }
    throw new EvidenceError("history truncated at page bound");
  };
  try {
    if (!row.charge_id || !row.customer_id || !row.invoice_id) throw new EvidenceError("missing held payment identifiers");
    const charge = await chargeOf(row.charge_id);
    if (idOf(charge.customer) !== row.customer_id) throw new EvidenceError("held charge/customer mismatch");
    if (charge.disputed === true || charge.dispute != null) e.fraud = true;
    else {
      // Neither endpoint accepts a customer filter. Scan complete lists and resolve charge.customer.
      for (const path of ["/v1/radar/early_fraud_warnings", "/v1/disputes"]) {
        operation = path === "/v1/disputes" ? "dispute history" : "early fraud warning history";
        for (const item of await list(path)) {
          const related = await chargeOf(item.charge);
          if (related.id === row.charge_id || idOf(related.customer) === row.customer_id) {
            e.fraud = true;
            return autoReviewDecision(e);
          }
        }
      }
      e.fraud = false;
    }
    if (e.fraud) return autoReviewDecision(e);
    stage = 2;
    operation = "checkout blocklist";
    const fingerprint = charge.payment_method_details?.card?.fingerprint;
    if (typeof fingerprint !== "string" || !fingerprint) throw new EvidenceError("missing held card fingerprint");
    e.blocked = !!(await directory(c).checkoutBlockedUntil([
      "checkout-customer:" + row.customer_id, "checkout-fingerprint:" + fingerprint,
    ], c.now()));
    if (e.blocked) return autoReviewDecision(e);
    operation = "rolling 24h payment_intent history";
    const since = Math.floor((c.now() - DAY_MS) / 1000);
    const until = Math.floor(c.now() / 1000);
    const fingerprintFailures = new Set<string>();
    const customerFailures = new Set<string>();
    // Deliberately UNFILTERED by customer: the same fingerprint can be tried across customers.
    for (const event of await list("/v1/events", {
      type: "payment_intent.payment_failed", "created[gte]": since, "created[lte]": until,
    })) {
      if (event.object !== "event" || event.type !== "payment_intent.payment_failed" || !Number.isSafeInteger(event.created) || event.created < 0) throw new EvidenceError("malformed failure event");
      const pi = event.data?.object;
      if (!pi || pi.object !== "payment_intent" || typeof pi.id !== "string" || !pi.id || pi.status !== "requires_payment_method") throw new EvidenceError("malformed failure snapshot");
      // Event time is the failure time; PI creation and its mutable current status are irrelevant.
      if (event.created < since || event.created > until) continue;
      const customer = idOf(pi.customer);
      let pm = pi.last_payment_error?.payment_method;
      if (typeof pm === "string") {
        const resolved = await read("/v1/payment_methods/" + encodeURIComponent(pm));
        if (resolved.id !== pm || resolved.object !== "payment_method") throw new EvidenceError("malformed failure payment_method");
        pm = resolved;
      }
      if (pm != null && (typeof pm !== "object" || pm.object !== "payment_method" || typeof pm.id !== "string" || !pm.id || pm.type !== "card")) throw new EvidenceError("malformed failure payment_method");
      let fp = pm?.card?.fingerprint;
      if (typeof fp !== "string" || !fp) {
        const latest = pi.latest_charge ? await chargeOf(pi.latest_charge) : undefined;
        if (latest && (latest.status !== "failed" || idOf(latest.customer) !== customer)) throw new EvidenceError("failed charge identity/status incomplete");
        fp = latest?.payment_method_details?.card?.fingerprint;
      }
      if (!customer || typeof fp !== "string" || !fp) throw new EvidenceError("failed payment_intent identity/fingerprint incomplete");
      if (customer === row.customer_id) customerFailures.add(pi.id);
      if (fp === fingerprint) fingerprintFailures.add(pi.id);
    }
    e.failedIntents = Math.max(customerFailures.size, fingerprintFailures.size);
    if (e.failedIntents >= 2) return autoReviewDecision(e);
    e.cvc = charge.payment_method_details?.card?.checks?.cvc_check ?? null;
    e.riskScore = charge.outcome?.risk_score ?? null;
    if (e.cvc !== "pass" || typeof e.riskScore !== "number" || !Number.isFinite(e.riskScore) || e.riskScore < 0 || e.riskScore >= 75) return autoReviewDecision(e);
    stage = 5;
    operation = "release eligibility";
    const signals: unknown = JSON.parse(row.signals);
    if (!Array.isArray(signals) || !signals.length || !signals.every((s) => s === "country_mismatch" || s === "elevated")) e.releaseIssue = "unsupported or missing hold signals";
    else if (charge.status !== "succeeded" || charge.paid !== true || charge.captured !== true || charge.refunded !== false || charge.amount_refunded !== 0 || charge.disputed !== false) e.releaseIssue = "charge not confirmed paid, captured, unrefunded and undisputed";
    else {
      const sub = await read("/v1/subscriptions/" + encodeURIComponent(row.subscription_id));
      const invoice = await read("/v1/invoices/" + encodeURIComponent(row.invoice_id));
      if (sub.id !== row.subscription_id || sub.status !== "active" || idOf(sub.customer) !== row.customer_id) e.releaseIssue = "subscription inactive or customer mismatch";
      else if (invoice.id !== row.invoice_id || invoice.status !== "paid" || !(invoice.amount_paid > 0) || idOf(invoice.customer) !== row.customer_id || invoiceSubscription(invoice).subscriptionId !== row.subscription_id) e.releaseIssue = "invoice payment/subscription evidence incomplete";
      else e.releaseEligible = true;
    }
  } catch (error) {
    // Only our fixed diagnostics; never Stripe response bodies or customer details in alerts.
    const detail = error instanceof EvidenceError ? error.message : "lookup failed or timed out";
    e.failure = { rule: stage, reason: operation + ": " + detail };
  }
  return autoReviewDecision(e);
}

export function autoReviewText(mode: FreeConfig["paymentReviewAuto"], decision: AutoReviewDecision): string {
  return "paymentReviewAuto=" + mode + ": would " + decision.action + " (rule " + decision.rule + "): " + decision.reason;
}

/** Initial alert only: do not release inline while the claim/webhook is still applying its hold. */
export async function initialAutoReview(c: Ctx, row: PaymentReviewRow): Promise<{ text: string; key?: string } | undefined> {
  try {
    const mode = await paymentReviewAutoMode(c);
    if (mode === "off") return undefined;
    const decision = await evaluatePaymentReview(c, row);
    const text = autoReviewText(mode, decision);
    console.log("payment review auto: " + row.subscription_id + ": " + text);
    return { text, key: autoReviewObservationKey(row.subscription_id, mode, decision, true) };
  } catch {
    return { text: "paymentReviewAuto: would hold (rule 1): configuration/evidence unavailable" };
  }
}

/** Shared by the initial notification and sweeps; includes fixed diagnostic and actual outcome. */
function autoReviewObservationKey(subscriptionId: string, mode: FreeConfig["paymentReviewAuto"], decision: AutoReviewDecision, held: boolean): string {
  return "payment-review-auto-alert:" + JSON.stringify([subscriptionId, mode, decision.rule, decision.action, decision.reason, held ? "held" : "released"]);
}

/** Mark only a delivered observation. Does not modify review or activation state in shadow. */
export async function markAutoReviewDelivered(c: Ctx, key: string): Promise<void> {
  await directory(c).claimGuardAlert(key, c.now(), DAY_MS);
}

export async function runPaymentReviewAuto(c: Ctx): Promise<{ evaluated: number; released: number }> {
  const result = { evaluated: 0, released: 0 };
  const mode = await paymentReviewAutoMode(c);
  if (mode === "off") return result;
  const dir = directory(c);
  const rows: PaymentReviewRow[] = [];
  for (const row of await dir.paymentReviewRows(false)) {
    if (row.held || (row.released_at !== null && await dir.billingEventSeen(releaseAlertPending(row.subscription_id)))) rows.push(row);
  }
  // Rotate a bounded batch so old/unbound holds do not starve behind the newest rows.
  const offset = rows.length ? (Math.floor(c.now() / REVIEW_AUTO_WINDOW_MS) * REVIEW_AUTO_MAX_ROWS) % rows.length : 0;
  for (let i = 0; i < Math.min(rows.length, REVIEW_AUTO_MAX_ROWS); i++) {
    const row = rows[(offset + i) % rows.length]!;
    try {
      // A released row with an undelivered notification retries delivery, never activation.
      let decision = row.held ? await evaluatePaymentReview(c, row) : { ...RELEASE_DECISION };
      result.evaluated++;
      let outcome = row.held ? "" : "; released via admin release path";
      let held = !!row.held;
      if (held && mode === "on" && decision.action === "release") {
        if (row.github_id === null) outcome = "; awaiting later Checkout claim to bind account";
        else {
          // Separate from observation/alert markers: shadow must never consume a release.
          const marker = "payment-review-auto-release:" + row.subscription_id + ":" + Math.floor(c.now() / REVIEW_AUTO_WINDOW_MS);
          if (await dir.markBillingEvent(marker, "payment_review_auto.release", c.now())) {
            try {
              const fresh = await dir.paymentReviewRow(row.subscription_id);
              if (fresh?.held && fresh.github_id !== null) {
                // All evidence is freshly read under the action claim, never release a cached verdict.
                decision = await evaluatePaymentReview(c, fresh);
                if (decision.action === "release") {
                  // Persist the notification retry before activation can remove this held row.
                  const pending = releaseAlertPending(row.subscription_id);
                  await dir.markBillingEvent(pending, "payment_review_auto.release_alert", c.now());
                  try {
                    const released = await releaseReviewHold(c, row.subscription_id);
                    if (released.released) { result.released++; held = false; }
                    outcome = released.released ? "; released via admin release path" : "; release deferred: invoice lookup/activation incomplete";
                  } finally {
                    if (held) await dir.clearBillingEvent(pending);
                  }
                }
              }
            } finally {
              await dir.clearBillingEvent(marker);
            }
          }
        }
      }
      const text = autoReviewText(mode, decision) + outcome;
      console.log("payment review auto: " + row.subscription_id + ": " + text);
      const key = autoReviewObservationKey(row.subscription_id, mode, decision, held);
      // No clearGuardAlert RPC exists. Serialize delivery with a releasable billing-event claim,
      // then record the 24h observation only after Slack confirms success.
      // A crashed worker cannot keep delivery claimed beyond this sweep window.
      const delivery = key + ":delivery:" + Math.floor(c.now() / REVIEW_AUTO_WINDOW_MS);
      if (await dir.markBillingEvent(delivery, "payment_review_auto.alert", c.now())) {
        try {
          if (await dir.guardAlertAllowed(key, c.now(), DAY_MS) && await postReviewAlert(c, { subscriptionId: row.subscription_id, invoiceId: row.invoice_id, customerId: row.customer_id, accountId: null, chargeId: row.charge_id, signals: [], held, autoEvaluation: text, autoOnly: true })) {
            await markAutoReviewDelivered(c, key);
            if (!held) await dir.clearBillingEvent(releaseAlertPending(row.subscription_id));
          }
        } finally {
          await dir.clearBillingEvent(delivery);
        }
      }
    } catch {
      console.error("payment review auto: row evaluation/action failed; hold retained for retry");
    }
  }
  return result;
}

/** Same cron wrapper pattern as efw-refund.ts, with its own cadence and no new DO methods. */
export async function runPaymentReviewAutoCron(env: Env, fetcher: Fetch, now: () => number): Promise<{ evaluated: number; released: number } | undefined> {
  if (!env.DIRECTORY) return undefined;
  const dir = directoryFor(env, "cron:payment-review-auto", now);
  const config = applyOverrides(readFreeConfig(env as unknown as Record<string, unknown>), await dir.overrides());
  if (config.paymentReviewAuto === "off" || !config.stripe.secretKey) return undefined;
  if (!(await dir.claimGuardAlert("payment-review-auto-sweep", now(), REVIEW_AUTO_WINDOW_MS))) return undefined;
  const url = new URL("https://free.directionallylocal.com/admin/payment-review");
  const c = { request: new Request(url), url, env, config, now, fetch: fetcher, ip: "127.0.0.1", ipNet: "127.0.0.1", base: url.origin, statusCache: { value: undefined, at: 0 }, providersCache: { value: undefined, at: 0 }, emailGapMs: 0 } as Ctx;
  try {
    return await runPaymentReviewAuto(c);
  } catch {
    console.error("payment review auto: sweep failed; retry next tick");
    return undefined;
  }
}
