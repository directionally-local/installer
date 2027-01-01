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
 * Thresholds and the high-risk country/card lists come from the `FRAUD_RULES` env var (JSON,
 * a Worker secret set from the private file on dl-test). When it is unset or unreadable the
 * inert FALLBACK_RULES applies: no weights, no thresholds (nothing reaches suspected/confirmed
 * by score, nothing alerts; only the hard single confirms EFW / lost dispute / reviewer block
 * classify, and a CVC fail alone can never confirm).
 *
 * Latency: the request-path callers schedule the whole classification with `fraudInBackground`,
 * which runs it on `c.background` (the execution context's background) under one total budget, so checkout and the
 * Stripe webhooks never wait on scoring.
 */
import type { Ctx } from "./app.js";
import { accountIdOf } from "./accounts.js";
import { directory } from "./directory-rpc.js";
import { postSlackText } from "./slack-feedback.js";
import { evaluateFraudAlerts, FALLBACK_RULES, fraudLevelChangedEvent, fraudLevelRank, isSmallFirstCharge, parseFraudRules, scoreFraud, type FraudAlert, type FraudRules, type FraudScore, type FraudSignals } from "./fraud-scorer.js";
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

/** One total budget for a classification task (all ledger calls + the outbox enqueue). */
export const FRAUD_TASK_BUDGET_MS = 2500;

/**
 * Runs a classification task off the request path when the request has a background
 * (c.background), inside one total budget; never throws and never rejects. Without a background
 * (tests, a cron) it awaits the task, still inside the budget. Returns the task's result or
 * undefined when it timed out or failed.
 */
export async function fraudInBackground<T>(c: Pick<Ctx, "background">, task: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), FRAUD_TASK_BUDGET_MS);
  });
  const run = (async () => {
    try {
      return await Promise.race([task(), budget]);
    } catch (error) {
      console.error("fraud task failed", error instanceof Error ? error.name : "error");
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  })();
  if (c.background) {
    c.background(run);
    return undefined;
  }
  return run;
}

export interface ClassifiedResult {
  /** The level before this call's signals, or null when the ledger could not be reached. */
  level: FraudLevel | null;
  /** True only when a new row was appended (so the caller emits exactly one event). */
  changed: boolean;
  score: FraudScore | null;
}

/**
 * ENG-1230: enqueue the fraud_level_changed row into Mateo's analytics outbox (ENG-1226) as
 * the Directory DO's `analyticsEnqueue` (one INSERT OR IGNORE; recordId = the change id so the
 * outbox hashes UUIDv5("fraud:<change id>"), the schema's uuid; timestamp = when the change happened). Best effort and bounded: while ENG-1226's PR is not
 * merged the method is absent and this is a no-op; the ledger row stays the source of truth
 * and the daily count check reconciles.
 */
async function enqueueFraudEvent(c: Ctx, event: { event: "fraud_level_changed"; distinctId: string; uuid: string; timestamp: number; properties: Record<string, unknown> }): Promise<boolean> {
  try {
    const dir = directory(c) as unknown as { analyticsEnqueue?: (input: { source: "fraud"; event: string; distinctId: string; tsMs: number; props: Record<string, unknown>; recordId: string }) => Promise<unknown> };
    if (typeof dir.analyticsEnqueue !== "function") return false;
    // recordId is the change id only: the outbox hashes UUIDv5("fraud:<change id>") = the schema's uuid.
    const changeId = event.uuid.startsWith("fraud:") ? event.uuid.slice("fraud:".length) : event.uuid;
    await Promise.race([dir.analyticsEnqueue({ source: "fraud", event: event.event, distinctId: event.distinctId, tsMs: event.timestamp, props: event.properties, recordId: changeId }), new Promise((resolve) => setTimeout(resolve, FRAUD_LEVEL_CALL_TIMEOUT_MS))]);
    return true;
  } catch (error) {
    console.error("fraud outbox enqueue failed", error instanceof Error ? error.name : "error");
    return false;
  }
}

/**
 * Score one account from the given signals, append a row when the level changes, enqueue
 * `fraud_level_changed` to the outbox, and return the new level plus the event payload. Never throws.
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
  await enqueueFraudEvent(c, event);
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
/** A short, opaque hash of a Stripe card fingerprint (sha256 hex prefix). The raw value never reaches the ledger. */
export async function hashCardFingerprint(fingerprint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`cardfp:${fingerprint}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/** Record a card fingerprint hash against an account; when the card is on >= threshold accounts, note card_across_accounts. */
export async function noteCardFingerprint(c: Ctx, input: { fingerprint: string | null | undefined; accountId: string; rules?: FraudRules }): Promise<number> {
  if (!input.fingerprint) return 0;
  const fpHash = await hashCardFingerprint(input.fingerprint);
  const count = await fraudLevelCall(c, (object) => object.recordCardFingerprint({ fpHash, accountId: input.accountId, at: c.now() }), 0);
  const rules = input.rules ?? fraudRulesFor(c);
  if (count >= rules.cardAcrossAccounts) {
    const ids = await fraudLevelCall(c, (object) => object.cardFingerprintAccounts(fpHash, c.now()), [input.accountId]);
    await noteFraudSignal(c, "card_across_accounts", ids.length > 0 ? ids : [input.accountId]);
  }
  return count;
}

export async function classifyFromPaymentReview(c: Ctx, input: { githubId: number | null; customerId: string | null; reviewSignals: readonly string[]; card?: { cardCountry?: string | null; billingCountry?: string | null; fingerprint?: string | null }; amountCents?: number | null }): Promise<{ result: ClassifiedResult; event: ReturnType<typeof fraudLevelChangedEvent> | null }> {
  const accountId = input.githubId !== null ? accountIdOf(input.githubId) : input.customerId ? `stripe:${input.customerId}` : null;
  if (!accountId) return { result: { level: null, changed: false, score: null }, event: null };
  const out = await classifyAccount(c, { accountId, signals: signalsFromReview(input.reviewSignals, input.card) });
  // ENG-1230: alert-window signals, from the same verdict (never blocks anything).
  if (input.reviewSignals.includes("cvc_fail")) await noteFraudSignal(c, "cvc_fail", [accountId]);
  const rules = fraudRulesFor(c);
  if (typeof input.amountCents === "number" && isSmallFirstCharge(input.amountCents, rules)) await noteFraudSignal(c, "small_first_charge", [accountId], input.amountCents / 100);
  await noteCardFingerprint(c, { fingerprint: input.card?.fingerprint ?? null, accountId, rules });
  if (out.result.changed && (out.result.level === "suspected" || out.result.level === "confirmed")) await noteFraudSignal(c, "suspected", [accountId]);
  return out;
}

/**
 * The 5-minute alert tick (STATUS_CRON, every 5 minutes): read the last window's signal counts
 * from the ledger, raise one alert per kind per bucket to #product-eng. No Directory reads.
 * Never throws: a cron must not fail on a missing binding or a Slack hiccup.
 */
export interface FraudTickEnv {
  FRAUD_LEVELS?: { getByName(name: string): {
    signalCounts(start: number, end: number): Promise<import("./fraud-levels-store.js").FraudWindowCountsResult>;
    enqueueAlerts(alerts: FraudAlert[]): Promise<void>;
    pendingAlerts(): Promise<FraudAlert[]>;
    claimAlert(input: { key: string; at: number; cooldownMs: number }): Promise<string | null>;
    acknowledgeAlert(input: { key: string; token: string; at: number }): Promise<boolean>;
    releaseAlert(input: { key: string; token: string }): Promise<void>;
  } };
  /** The #product-eng webhook (the ticket's channel). The ops SLACK_ALERT_WEBHOOK_URL is never used for fraud alerts. */
  PRODUCT_ENG_WEBHOOK_URL?: string;
  FRAUD_RULES?: unknown;
}

/** How wide the alert window is: one STATUS_CRON period (5 min), so each signal is seen by one tick. */
export const FRAUD_ALERT_WINDOW_MS = 5 * 60_000;

/**
 * The 5-minute alert tick (STATUS_CRON, every 5 minutes): read the last 5-minute window's signal
 * counts from the ledger and raise one alert per kind per 5-minute bucket to #product-eng
 * (PRODUCT_ENG_WEBHOOK_URL only; unset -> log, post nothing). No Directory reads and no request
 * context needed (only env, now and fetch). Never throws.
 */
export async function runFraudAlertTick(input: { env: FraudTickEnv; now: number; fetch: Ctx["fetch"]; windowMs?: number }): Promise<FraudAlert[]> {
  // Keep the supplied clock (also used by cron/tests), but include delivery/RPC elapsed time.
  const began = Date.now();
  const now = (): number => input.now + Math.max(0, Date.now() - began);
  const windowMs = input.windowMs ?? FRAUD_ALERT_WINDOW_MS;
  const end = input.now;
  const start = end - windowMs;
  const post = async (alert: FraudAlert): Promise<boolean> => {
    const url = input.env.PRODUCT_ENG_WEBHOOK_URL;
    const text = [`FRAUD ALERT (ENG-1230): ${alert.kind}`, `count: ${alert.count} in ${Math.round((alert.windowEnd - alert.windowStart) / 60000)} min`, alert.ids.length > 0 ? `ids: ${alert.ids.slice(0, 12).join(", ")}` : null, "Classification only: nothing was blocked, refunded or suspended."]
      .filter((line): line is string => line !== null)
      .join("\n");
    if (!url) {
      console.log(`fraud alert: PRODUCT_ENG_WEBHOOK_URL unset, not posted: ${text}`);
      return false;
    }
    return postSlackText(url, text, input.fetch, 3000, "fraud alert");
  };
  try {
    const object = input.env.FRAUD_LEVELS?.getByName(FRAUD_LEVELS_OBJECT);
    if (!object) return [];
    const counts = await object.signalCounts(start, end);
    const rules = parseFraudRules(input.env.FRAUD_RULES);
    const due = evaluateFraudAlerts(counts, rules);
    const cooldownMs = Math.max(0, rules.alert.cooldownMin ?? 0) * 60_000;
    await object.enqueueAlerts(due);
    const pending = await object.pendingAlerts();
    const posted: FraudAlert[] = [];
    for (const alert of pending) {
      // An unset webhook retains the pending payload without acquiring a lease or cooldown.
      if (!input.env.PRODUCT_ENG_WEBHOOK_URL) {
        await post(alert);
        continue;
      }
      const token = await object.claimAlert({ key: alert.key, at: now(), cooldownMs });
      if (!token) continue;
      if (await post(alert)) {
        // If acknowledgment fails, retain the lease for recovery rather than releasing it early.
        // Delivery is at-least-once: Slack may accept before acknowledgment fails, so an
        // eventual retry can duplicate the message; there is no exactly-once guarantee.
        if (await object.acknowledgeAlert({ key: alert.key, token, at: now() })) posted.push(alert);
      } else {
        await object.releaseAlert({ key: alert.key, token });
      }
    }
    return posted;
  } catch (error) {
    console.error("fraud alert tick failed", error instanceof Error ? error.name : "error");
    return [];
  }
}

/**
 * GET /admin/fraud-levels: a read-only view of the ledger — current counts per level, the
 * most recent classification changes, and the alerts posted. `account=acct_…` returns that
 * account's full append-only history instead of the recent list. Bounded (fraudLevelCall);
 * returns null when the ledger isn't bound.
 */
export async function fraudLevelsAdmin(c: Ctx, account?: string | null): Promise<{ counts: Record<string, number>; changes: Array<Record<string, unknown>>; alerts: Array<Record<string, unknown>> } | null> {
  const object = fraudLevels(c);
  if (!object) return null;
  const counts = await fraudLevelCall(c, (o) => o.levelCounts(), {});
  if (account) {
    const history = await fraudLevelCall(c, (o) => o.fraudLevelHistory(account), []);
    return { counts, changes: history as unknown as Array<Record<string, unknown>>, alerts: [] };
  }
  const [changes, alerts] = await Promise.all([fraudLevelCall(c, (o) => o.recentChanges(50), []), fraudLevelCall(c, (o) => o.recentAlerts(20), [])]);
  return { counts, changes: changes as unknown as Array<Record<string, unknown>>, alerts: alerts as unknown as Array<Record<string, unknown>> };
}

/** Record one alert-window signal in the ledger (best effort, never throws). */
export async function noteFraudSignal(c: Ctx, kind: "failed_payment" | "cvc_fail" | "small_first_charge" | "card_across_accounts" | "suspected", ids: readonly string[], amountUsd?: number | null): Promise<void> {
  await fraudLevelCall(c, (object) => object.recordSignal({ kind, ids, amountUsd: amountUsd ?? null, at: c.now() }), undefined);
}


/**
 * ENG-1230 seed (one-off load from the existing lists): append one classification row directly
 * (the scorer is not used) and enqueue `fraud_level_changed` like classifyAccount does. Never
 * lowers a level: the new level must rank above the current one (a repeat is a no-op).
 */
export async function seedFraudLevel(c: Ctx, input: { accountId: string; level: FraudLevel; reasons: readonly string[]; setBy: string }): Promise<{ changed: boolean; level: FraudLevel; prevLevel: FraudLevel }> {
  const current = await fraudLevelCall(c, (object) => object.fraudLevel(input.accountId), null);
  const prev: FraudLevel = (current?.level as FraudLevel | undefined) ?? "legitimate";
  if (fraudLevelRank(input.level) <= fraudLevelRank(prev)) return { changed: false, level: prev, prevLevel: prev };
  const row = await fraudLevelCall(
    c,
    (object) => object.setFraudLevel({ accountId: input.accountId, level: input.level, prevLevel: prev, reasons: input.reasons, setBy: input.setBy, at: c.now(), accountType: "real" }),
    null,
  );
  if (!row) return { changed: false, level: prev, prevLevel: prev };
  const event = fraudLevelChangedEvent({ distinctId: input.accountId, changeId: row.id, level: row.level, prevLevel: row.prev_level, reasons: row.reasons, setBy: row.set_by, at: row.at, accountType: "real" });
  await enqueueFraudEvent(c, event);
  return { changed: true, level: row.level, prevLevel: row.prev_level };
}

const SEED_ACCOUNT = /^(acct_[0-9a-z]{1,11}|stripe:cus_[A-Za-z0-9]+)$/;
const SEED_SET_BY = /^(rule|agent|human)(:[A-Za-z0-9_.-]{1,60})?$/;

/** POST /admin/fraud-levels/seed {accountId, level, reasons, setBy}: one seed row per call. */
export async function seedFraudLevelAdmin(c: Ctx, body: Record<string, unknown>): Promise<Response> {
  const { apiError, json } = await import("./errors.js");
  const { FRAUD_LEVELS } = await import("./fraud-scorer.js");
  const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
  if (!SEED_ACCOUNT.test(accountId)) return apiError(400, "invalid_request", "Send {accountId}: acct_… or stripe:cus_…");
  const level = typeof body.level === "string" ? body.level : "";
  if (!(FRAUD_LEVELS as readonly string[]).includes(level)) return apiError(400, "invalid_request", `Send {level}: ${FRAUD_LEVELS.join(", ")}.`);
  const rawReasons = body.reasons === undefined ? [] : body.reasons;
  if (!Array.isArray(rawReasons) || rawReasons.length > 12 || rawReasons.some((r) => typeof r !== "string" || !/^[a-z0-9_]{1,40}$/.test(r))) return apiError(400, "invalid_request", "Send {reasons}: up to 12 short codes (a-z0-9_).");
  const setBy = typeof body.setBy === "string" ? body.setBy.trim() : "";
  if (!SEED_SET_BY.test(setBy)) return apiError(400, "invalid_request", "Send {setBy}: rule:<id>, agent:<name> or human.");
  const out = await seedFraudLevel(c, { accountId, level: level as FraudLevel, reasons: rawReasons as string[], setBy });
  return json({ accountId, ...out });
}
export { isSmallFirstCharge, FALLBACK_RULES };
