/** ENG-1256. Read-only Stripe evidence; the sole action is the existing admin hold release.
 * A bounded/incomplete history is NOT a clean history. No customer data goes into alerts.
 *
 * Runs only from the cron sweep (never inline on the webhook/claim path: it costs up to 40
 * Stripe reads / 15s and the customer waits on the claim page). Shadow posts one verdict per
 * payment to #product-eng with no mention; it does not re-alert.
 */
import { directory, type Ctx, type Env } from "./app.js";
import type { Fetch } from "../../shared/src/github.js";
import { directoryFor } from "./directory-rpc.js";
import { readFreeConfig, type FreeConfig } from "./config.js";
import { applyOverrides } from "./runtime-config.js";
import type { PaymentReviewRow } from "./payment-review-store.js";
import { releaseReviewHold } from "./payment-review.js";
import { postSlackText } from "./slack-feedback.js";
import { idOf, invoiceSubscription, StripeError, stripeRequest } from "./stripe.js";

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
/** Per-subscription "one shadow verdict" key: the first delivered verdict wins, later evaluations skip. */
const shadowVerdictKey = (subscriptionId: string) => "payment-review-auto-shadow-verdict:" + subscriptionId;
/** A release done by "on" mode whose outcome alert is still undelivered (in "on" mode only). */
const releaseAlertPending = (subscriptionId: string) => "payment-review-auto-release-alert-pending:" + subscriptionId;
/** "on" mode: the payment's alert (held verdict, or release outcome) was delivered. */
const onAlertedKey = (subscriptionId: string) => "payment-review-auto-on-alerted:" + subscriptionId;
export interface AutoReviewEvidence {
  fraud?: boolean;
  blocked?: boolean;
  failedIntents?: number;
  /** Distinct card fingerprints among this customer's failed payment_intents in the rolling 24h. */
  failedFingerprints?: number;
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
  if (e.blocked === true || (typeof e.failedIntents === "number" && e.failedIntents >= 2) || (typeof e.failedFingerprints === "number" && e.failedFingerprints >= 2)) {
    return hold(2, "checkout blocklist, repeated failed payment_intents or 2+ distinct failed card fingerprints for the customer in rolling 24h");
  }
  if (e.blocked !== false || !Number.isSafeInteger(e.failedIntents) || e.failedIntents! < 0 || !Number.isSafeInteger(e.failedFingerprints) || e.failedFingerprints! < 0 || e.failure?.rule === 2) {
    return hold(2, e.failure?.reason ?? "blocklist/payment_intent/fingerprint history incomplete");
  }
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
  // A charge reference may come expanded (an object with an id); only a string id is fetched.
  const chargeOf = async (value: unknown): Promise<Record<string, any>> => {
    if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") return value as Record<string, any>;
    const id = idOf(value);
    if (!id) throw new EvidenceError("missing charge reference");
    if (charges.has(id)) return charges.get(id)!;
    const charge = await read("/v1/charges/" + encodeURIComponent(id));
    if (charge.id !== id) throw new EvidenceError("missing charge evidence");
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
    if (charge.id !== row.charge_id || idOf(charge.customer) !== row.customer_id) throw new EvidenceError("held charge/customer mismatch");
    if (charge.disputed === true || charge.dispute != null) e.fraud = true;
    else {
      // Scoped to this payment: both endpoints accept a `charge` filter, so unrelated account
      // history never costs a read (a card-testing wave cannot exhaust the budget or skew us).
      for (const path of ["/v1/radar/early_fraud_warnings", "/v1/disputes"]) {
        operation = path === "/v1/disputes" ? "dispute history" : "early fraud warning history";
        if ((await list(path, { charge: row.charge_id })).length > 0) {
          e.fraud = true;
          return autoReviewDecision(e);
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
    // Rule 2 counts distinct failed intents for THIS CUSTOMER or THIS CARD FINGERPRINT, and
    // distinct failed card fingerprints for THIS CUSTOMER (card cycling on one PaymentIntent
    // emits several failures with the same PI id but different cards).
    // Nothing is fetched per event: a failure snapshot carries its PaymentMethod expanded, so one
    // list page is one read however busy a card-testing wave. Unrelated events (another card, no
    // customer, a non-card method) are skipped; this customer's unreadable failure fails closed.
    const fingerprintFailures = new Set<string>();
    const customerFailures = new Set<string>();
    const customerFingerprints = new Set<string>();
    // Deliberately UNFILTERED by customer: the same fingerprint can be tried across customers.
    // Only failures attributable to THIS customer's identity are judged; everything else (other
    // customers, other cards, non-card methods) is skipped, never fetched, never fatal.
    for (const event of await list("/v1/events", {
      type: "payment_intent.payment_failed", "created[gte]": since, "created[lte]": until,
    })) {
      if (event?.type !== "payment_intent.payment_failed") continue;
      const pi = event?.data?.object;
      // Not a usable failure event (truncated shape, unreadable time): malformed data fails closed.
      if (event?.object !== "event" || typeof event.created !== "number" || !Number.isSafeInteger(event.created) || event.created < 0) {
        throw new EvidenceError("malformed failure event");
      }
      // Event time is the failure time; PI creation and its mutable current status are irrelevant.
      if (event.created < since || event.created > until) continue;
      if (!pi || pi.object !== "payment_intent" || typeof pi.id !== "string" || !pi.id) throw new EvidenceError("malformed failure snapshot");
      // Only failures attributable to THIS customer or THIS card fingerprint are judged; every
      // other event (another customer, another card, a non-card method) is skipped, never fetched.
      const thisCustomer = idOf(pi.customer) === row.customer_id;
      let pm = pi.last_payment_error?.payment_method;
      if (typeof pm === "string") {
        // Only this customer's failures are resolved, and they share the evidence read budget.
        if (!thisCustomer) continue;
        const resolved = await read("/v1/payment_methods/" + encodeURIComponent(pm));
        if (resolved.id !== pm || resolved.object !== "payment_method") throw new EvidenceError("malformed failure payment_method");
        pm = resolved;
      }
      if (pm == null) {
        // No payment method on the snapshot: counts for this customer, nothing to compare otherwise.
        if (thisCustomer) customerFailures.add(pi.id);
        continue;
      }
      if (typeof pm !== "object" || pm.object !== "payment_method" || typeof pm.id !== "string" || !pm.id) {
        if (thisCustomer) throw new EvidenceError("malformed failure payment_method");
        continue;
      }
      if (pm.type !== "card") {
        // A non-card failure (wallet, Link) has no card fingerprint: it only counts for its customer.
        if (thisCustomer) customerFailures.add(pi.id);
        continue;
      }
      const fp = pm.card?.fingerprint;
      if (typeof fp !== "string" || !fp) {
        if (thisCustomer) throw new EvidenceError("failed payment_intent fingerprint incomplete");
        continue;
      }
      if (thisCustomer) customerFailures.add(pi.id);
      if (thisCustomer) customerFingerprints.add(fp);
      if (fp === fingerprint) fingerprintFailures.add(pi.id);
    }
    e.failedIntents = Math.max(customerFailures.size, fingerprintFailures.size);
    e.failedFingerprints = customerFingerprints.size;
    if (e.failedIntents >= 2 || e.failedFingerprints >= 2) return autoReviewDecision(e);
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
    // A Stripe HTTP status is a number (e.g. 403 permission vs 429/5xx), safe to name; an
    // aborted read is our own timeout. Anything else stays a fixed generic diagnostic.
    const detail = error instanceof EvidenceError
      ? error.message
      : error instanceof StripeError
        ? "lookup failed: Stripe HTTP " + error.status
        : error instanceof Error && error.name === "AbortError"
          ? "lookup timed out"
          : "lookup failed";
    e.failure = { rule: stage, reason: operation + ": " + detail };
  }
  return autoReviewDecision(e);
}

export function autoReviewText(mode: FreeConfig["paymentReviewAuto"], decision: AutoReviewDecision): string {
  return "paymentReviewAuto=" + mode + ": would " + decision.action + " (rule " + decision.rule + "): " + decision.reason;
}

/** Runs inside the cron sweep only: the claim/webhook path just applies the hold. */
export async function runPaymentReviewAuto(c: Ctx): Promise<{ evaluated: number; released: number }> {
  const result = { evaluated: 0, released: 0 };
  const mode = await paymentReviewAutoMode(c);
  if (mode === "off") return result;
  const dir = directory(c);
  const rows: PaymentReviewRow[] = [];
  for (const row of await dir.paymentReviewRows(false)) {
    // In shadow each held payment is evaluated and posted once; a delivered verdict is final.
    if (mode === "shadow" && row.held && (await dir.billingEventSeen(shadowVerdictKey(row.subscription_id)))) continue;
    // In "on" a released row is only revisited while its outcome alert is still undelivered.
    if (row.held || (mode === "on" && row.released_at !== null && await dir.billingEventSeen(releaseAlertPending(row.subscription_id)))) rows.push(row);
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
      const text = mode === "shadow" ? autoReviewText("shadow", decision) : autoReviewText(mode, decision) + outcome;
      console.log("payment review auto: " + row.subscription_id + ": " + text);
      // Shadow: one verdict per payment, posted once and never re-alerted. "on": one alert per
      // payment (held once, or the release outcome), with a release outcome retried until sent.
      const verdictKey = mode === "shadow" ? shadowVerdictKey(row.subscription_id) : onAlertedKey(row.subscription_id);
      // A released row whose outcome was not delivered retries; a held row in "on" that already
      // alerted is not re-posted (held once), so a deferred release is re-run by the next sweep.
      if (await dir.billingEventSeen(verdictKey) && mode === "shadow") continue;
      if (await dir.billingEventSeen(verdictKey) && mode === "on") {
        const pendingRelease = !held && await dir.billingEventSeen(releaseAlertPending(row.subscription_id));
        if (!pendingRelease) continue;
      }
      // Delivery is serialized with a releasable billing-event claim (a crashed worker only holds
      // the claim for this sweep window); the verdict is recorded only after Slack confirms it.
      const delivery = "payment-review-auto-alert-delivery:" + row.subscription_id + ":" + Math.floor(c.now() / REVIEW_AUTO_WINDOW_MS);
      if (await dir.markBillingEvent(delivery, "payment_review_auto.alert", c.now())) {
        try {
          if (await postAutoReviewAlert(c, row, held, text)) {
            // In "on" a deferred release (still held after it ran) is not settled: the next sweep
            // retries it and its eventual outcome alerts. Shadow's first delivered verdict is final.
            const settled = mode === "shadow" || !held || !outcome.includes("release deferred");
            if (settled) await dir.markBillingEvent(verdictKey, mode === "shadow" ? "payment_review_auto.shadow_verdict" : "payment_review_auto.alerted", c.now());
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

/** "signals: country_mismatch, elevated" from the stored JSON, or null when empty/unreadable. */
function reviewSignalsLine(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => typeof x === "string") ? "signals: " + parsed.join(", ") : null;
  } catch {
    return null;
  }
}

/** #product-eng only, no mention (Ash's review: shadow never pings Sina, and the verdict is
 * posted once per payment); Stripe ids and fixed diagnostics only, never customer data. */
async function postAutoReviewAlert(c: Ctx, row: PaymentReviewRow, held: boolean, text: string): Promise<boolean> {
  // Same #product-eng alerts webhook as postReviewAlert (the manual payment-review alert).
  const url = c.env.SLACK_ALERT_WEBHOOK_URL ?? c.env.PRODUCT_ENG_WEBHOOK_URL;
  const lines = [
    "PAYMENT REVIEW auto evaluation (ENG-1256)",
    `sub: ${row.subscription_id}`,
    reviewSignalsLine(row.signals),
    row.charge_id ? `charge: ${row.charge_id}` : null,
    row.invoice_id ? `invoice: ${row.invoice_id}` : null,
    row.customer_id ? `customer: ${row.customer_id}` : null,
    text,
    held ? "plan NOT activated (account stays on Free)." : "plan activated.",
  ].filter((line): line is string => line !== null);
  const message = lines.join("\n");
  if (!url) {
    console.log(`payment review: no webhook configured: ${message}`);
    return false;
  }
  return postSlackText(url, message, c.fetch, 3000, "payment review auto alert");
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
