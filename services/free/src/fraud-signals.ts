/**
 * ENG-1230: the glue between the existing fraud signal sources (ENG-1135 payment review,
 * EFW, disputes, the reviewer agent) and the FraudLevelObject/scorer.
 *
 * Everything here is READ-ONLY with respect to blocking: it never holds, cancels, refunds or
 * blocks anyone. It writes one append-only row in the FraudLevelObject and returns the
 * `fraud_level_changed` event for the analytics outbox. A missing DO binding, a throw or no
 * answer in FRAUD_LEVEL_CALL_TIMEOUT_MS is logged and ignored: the caller's path (the Stripe
 * webhook, the claim, a sign-up) is never slowed or failed by classification.
 *
 * Thresholds and the high-risk country/card lists come from the private rules file on dl-test
 * (FRAUD_RULES_PATH, read once per isolate through the admin config endpoint that the owner
 * can rotate without a deploy). When the rules cannot be read, FALLBACK_RULES applies: it can
 * reach `suspected` from hard single signals and never `confirmed` from a CVC fail alone.
 */
import type { Ctx } from "./app.js";
import { accountIdOf } from "./accounts.js";
import { postSlackText } from "./slack-feedback.js";
import { evaluateFraudAlerts, FALLBACK_RULES, fraudLevelChangedEvent, isSmallFirstCharge, parseFraudRules, scoreFraud, type FraudAlert, type FraudRules, type FraudScore, type FraudSignals } from "./fraud-scorer.js";
import type { FraudLevel } from "./fraud-scorer.js";

/** How long a classifier call may take before the caller moves on (the webhook is on the clock). */
export const FRAUD_LEVEL_CALL_TIMEOUT_MS = 750;

/** The object name: one ledger for every account. */
export const FRAUD_LEVELS_OBJECT = "classification";

export function fraudLevels(c: Ctx) {
  return c.env.FRAUD_LEVELS?.getByName(FRAUD_LEVELS_OBJECT);
}

/** One bounded call to the ledger: a missing binding, a throw or a timeout all give `fallback`. Never throws. */
export async function fraudLevelCall<T>(c: Ctx, action: (object: NonNullable<ReturnType<typeof fraudLevels>>) => Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const object = fraudLevels(c);
    if (!object) return fallback;
    const timeout = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), FRAUD_LEVEL_CALL_TIMEOUT_MS);
    });
    return await Promise.race([action(object), timeout]);
  } catch (error) {
    console.error("fraud levels unavailable", error instanceof Error ? error.name : "error");
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The private rules: read from the runtime config override `fraudRules` when the owner set one
 * (POST /admin/config, so thresholds rotate without a deploy), else the safe fallback. The
 * private file on dl-test is the source the owner copies from; nothing here prints it.
 */
export function fraudRulesFor(c: Ctx, override?: unknown): FraudRules {
  return parseFraudRules(override ?? (c.env as { FRAUD_RULES?: unknown }).FRAUD_RULES);
}

export interface ClassifiedResult {
  /** The level before this call's signals, or null when the ledger could not be reached. */
  level: FraudLevel | null;
  /** True only when a new row was appended (so the caller emits exactly one event). */
  changed: boolean;
  score: FraudScore | null;
}

/**
 * Score one account from the given signals, append a row when the level changes, and return the
 * new level plus the event payload for the outbox (null when nothing changed). Never throws.
 */
export async function classifyAccount(c: Ctx, input: { accountId: string; signals: FraudSignals; rules?: FraudRules; accountType?: "real" | "internal" | "test" }): Promise<{ result: ClassifiedResult; event: ReturnType<typeof fraudLevelChangedEvent> | null }> {
  const rules = input.rules ?? fraudRulesFor(c);
  const current = await fraudLevelCall(c, (object) => object.fraudLevel(input.accountId), null);
  const prev: FraudLevel = (current?.level as FraudLevel | undefined) ?? "legitimate";
  const score = scoreFraud({ signals: input.signals, current: prev, rules });
  if (score.level === prev) {
    return { result: { level: prev, changed: false, score }, event: null };
  }
  const row = await fraudLevelCall(
    c,
    (object) => object.setFraudLevel({ accountId: input.accountId, level: score.level, prevLevel: prev, reasons: score.reasons, setBy: score.setBy, at: c.now(), accountType: input.accountType ?? "real" }),
    null,
  );
  if (!row) return { result: { level: prev, changed: false, score }, event: null };
  const event = fraudLevelChangedEvent({ distinctId: input.accountId, changeId: row.id, level: row.level, prevLevel: row.prev_level, reasons: row.reasons, setBy: row.set_by, at: row.at, accountType: input.accountType ?? "real" });
  return { result: { level: row.level, changed: true, score }, event };
}

/** The reason codes a payment-review verdict's signals map to (payment-review signals are lowercase names). */
export function signalsFromReview(reviewSignals: readonly string[], card?: { cardCountry?: string | null; billingCountry?: string | null }): FraudSignals {
  const has = (name: string): boolean => reviewSignals.includes(name);
  return {
    cvcCheck: has("cvc_fail") ? "fail" : has("cvc_unchecked") ? "unchecked" : has("cvc_pass") ? "pass" : null,
    countryMismatch: has("country_mismatch"),
    billingCountry: card?.billingCountry ?? null,
  };
}

/**
 * Classify from a payment-review verdict, on the claim or the invoice.paid webhook (ENG-1135
 * path already computed the signals: the scorer reuses them and does not call Stripe). The
 * ledger is keyed by the account id when the owner is known, else by the Stripe customer id's
 * account handle (the claim binds it once the account exists).
 */
export async function classifyFromPaymentReview(c: Ctx, input: { githubId: number | null; customerId: string | null; reviewSignals: readonly string[]; card?: { cardCountry?: string | null; billingCountry?: string | null }; amountCents?: number | null }): Promise<{ result: ClassifiedResult; event: ReturnType<typeof fraudLevelChangedEvent> | null }> {
  const accountId = input.githubId !== null ? accountIdOf(input.githubId) : input.customerId ? `stripe:${input.customerId}` : null;
  if (!accountId) return { result: { level: null, changed: false, score: null }, event: null };
  const out = await classifyAccount(c, { accountId, signals: signalsFromReview(input.reviewSignals, input.card) });
  // ENG-1230: alert-window signals, from the same verdict (never blocks anything).
  if (input.reviewSignals.includes("cvc_fail")) await noteFraudSignal(c, "cvc_fail", [accountId]);
  if (typeof input.amountCents === "number" && isSmallFirstCharge(input.amountCents)) await noteFraudSignal(c, "small_first_charge", [accountId], input.amountCents / 100);
  if (out.result.changed && (out.result.level === "suspected" || out.result.level === "confirmed")) await noteFraudSignal(c, "suspected", [accountId]);
  return out;
}

/**
 * The 5-minute alert check: given the window's counts (computed by the alerts path), return the
 * alerts to post and claim each key in the ledger so one alert posts once per bucket. Posting is
 * the caller's job (postSlack), keeping this function testable.
 */
export async function dueFraudAlerts(c: Ctx, counts: { windowStart: number; windowEnd: number; failedPayments: number; cvcFails: number; smallFirstCharges: number; cardAcrossAccounts: number; signupBurstNetwork: number; newSuspected: number; ids?: string[] }, rules: FraudRules = fraudRulesFor(c)): Promise<FraudAlert[]> {
  const due = evaluateFraudAlerts(counts, rules);
  const first: FraudAlert[] = [];
  for (const alert of due) {
    const claimed = await fraudLevelCall(c, (object) => object.claimAlert({ key: alert.key, kind: alert.kind, count: alert.count, ids: alert.ids, windowStart: alert.windowStart, windowEnd: alert.windowEnd, at: c.now() }), false);
    if (claimed) first.push(alert);
  }
  return first;
}

/** Post one fraud alert to #product-eng (ids and counts only, never a name or email). */
export async function postFraudAlert(c: Ctx, alert: FraudAlert): Promise<boolean> {
  const url = c.env.SLACK_ALERT_WEBHOOK_URL ?? c.env.PRODUCT_ENG_WEBHOOK_URL;
  const text = [`FRAUD ALERT (ENG-1230): ${alert.kind}`, `count: ${alert.count} in ${Math.round((alert.windowEnd - alert.windowStart) / 60000)} min`, alert.ids.length > 0 ? `ids: ${alert.ids.slice(0, 12).join(", ")}` : null, "Classification only: nothing was blocked, refunded or suspended."]
    .filter((line): line is string => line !== null)
    .join("\n");
  if (!url) {
    console.log(`fraud alert: no webhook configured: ${text}`);
    return false;
  }
  return postSlackText(url, text, c.fetch, 3000, "fraud alert");
}

/**
 * The 5-minute alert tick (STATUS_CRON, every 5 minutes): read the last window's signal counts
 * from the ledger, raise one alert per kind per bucket to #product-eng. No Directory reads.
 * Never throws: a cron must not fail on a missing binding or a Slack hiccup.
 */
export interface FraudTickEnv {
  FRAUD_LEVELS?: { getByName(name: string): { signalCounts(start: number, end: number): Promise<{ windowStart: number; windowEnd: number; failedPayments: number; cvcFails: number; smallFirstCharges: number; cardAcrossAccounts: number; signupBurstNetwork: number; newSuspected: number; ids: string[] }>; claimAlert(input: { key: string; kind: string; count: number; ids: readonly string[]; windowStart: number; windowEnd: number; at: number }): Promise<boolean> } };
  SLACK_ALERT_WEBHOOK_URL?: string;
  PRODUCT_ENG_WEBHOOK_URL?: string;
  FRAUD_RULES?: unknown;
}

/**
 * The 5-minute alert tick (STATUS_CRON, every 5 minutes): read the last window's signal counts
 * from the ledger, raise one alert per kind per bucket to #product-eng. No Directory reads and
 * no request context needed (only env, now and fetch). Never throws.
 */
export async function runFraudAlertTick(input: { env: FraudTickEnv; now: number; fetch: Ctx["fetch"]; windowMs?: number }): Promise<FraudAlert[]> {
  const windowMs = input.windowMs ?? 10 * 60_000;
  const end = input.now;
  const start = end - windowMs;
  const post = async (alert: FraudAlert): Promise<boolean> => {
    const url = input.env.SLACK_ALERT_WEBHOOK_URL ?? input.env.PRODUCT_ENG_WEBHOOK_URL;
    const text = [`FRAUD ALERT (ENG-1230): ${alert.kind}`, `count: ${alert.count} in ${Math.round((alert.windowEnd - alert.windowStart) / 60000)} min`, alert.ids.length > 0 ? `ids: ${alert.ids.slice(0, 12).join(", ")}` : null, "Classification only: nothing was blocked, refunded or suspended."]
      .filter((line): line is string => line !== null)
      .join("\n");
    if (!url) {
      console.log(`fraud alert: no webhook configured: ${text}`);
      return false;
    }
    return postSlackText(url, text, input.fetch, 3000, "fraud alert");
  };
  try {
    const object = input.env.FRAUD_LEVELS?.getByName(FRAUD_LEVELS_OBJECT);
    if (!object) return [];
    const counts = await object.signalCounts(start, end);
    const due = evaluateFraudAlerts(counts, parseFraudRules(input.env.FRAUD_RULES));
    const posted: FraudAlert[] = [];
    for (const alert of due) {
      const claimed = await object.claimAlert({ key: alert.key, kind: alert.kind, count: alert.count, ids: alert.ids, windowStart: alert.windowStart, windowEnd: alert.windowEnd, at: end });
      if (!claimed) continue;
      await post(alert);
      posted.push(alert);
    }
    return posted;
  } catch (error) {
    console.error("fraud alert tick failed", error instanceof Error ? error.name : "error");
    return [];
  }
}

/** Record one alert-window signal in the ledger (best effort, never throws). */
export async function noteFraudSignal(c: Ctx, kind: "failed_payment" | "cvc_fail" | "small_first_charge" | "card_across_accounts" | "signup_burst" | "suspected", ids: readonly string[], amountUsd?: number | null): Promise<void> {
  await fraudLevelCall(c, (object) => object.recordSignal({ kind, ids, amountUsd: amountUsd ?? null, at: c.now() }), undefined);
}

export { isSmallFirstCharge, FALLBACK_RULES };
