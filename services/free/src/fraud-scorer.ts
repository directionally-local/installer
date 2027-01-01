/**
 * ENG-1230 (analytics v1): the five-level fraud classification scorer.
 *
 * Pure functions, no Worker imports, so the levels, the reason codes and the rules are tested
 * without a runtime. The thresholds are PRIVATE and live only in the private rules file on
 * dl-test (FRAUD_RULES_PATH); this module ships the level names, the reason codes, the
 * clamp rules and the scoring shape, never a threshold number. When the rules cannot be read
 * the scorer falls back to `FALLBACK_RULES`, which only ever sets `suspected` (never
 * `confirmed`), so a missing private file degrades safely.
 *
 * Levels, in order: legitimate < likely_legitimate < ambiguous < suspected < confirmed.
 *
 * Hard rules (schema: dl-brain shared/analytics-events.md):
 *  - append-only: a new row per change; a reversal is a new row, never an edit;
 *  - a failed CVC ALONE is at most `suspected`, never `confirmed`;
 *  - classification never blocks, refunds or suspends anyone: this module only returns a level;
 *  - no PII in any input or output (Stripe ids, account ids and reason codes only).
 */

export const FRAUD_LEVELS = ["legitimate", "likely_legitimate", "ambiguous", "suspected", "confirmed"] as const;
export type FraudLevel = (typeof FRAUD_LEVELS)[number];

export function fraudLevelRank(level: FraudLevel): number {
  return FRAUD_LEVELS.indexOf(level);
}

/** Why a level was set: short codes only, never text from a user or a reviewer. */
export type FraudReason =
  | "signup_age_ok"
  | "cvc_fail"
  | "cvc_unchecked"
  | "country_mismatch"
  | "card_country_listed"
  | "efw"
  | "dispute"
  | "dispute_lost"
  | "reviewer_block"
  | "card_across_accounts"
  | "small_first_charge_burst"
  | "failed_payment_spike"
  | "signup_burst_network"
  | "github_account_age"
  | "seed_eng1135_suspect"
  | "seed_eng1135_cvc_fail"
  | "clean_history"
  | "rule";

/** What the scorer was told about one account (or one card event) at scoring time. */
export interface FraudSignals {
  /** cvc_check of the first successful card charge: "pass" | "fail" | "unchecked" | "unavailable" | null. */
  cvcCheck?: "pass" | "fail" | "unchecked" | "unavailable" | null;
  /** card country vs billing country differ. */
  countryMismatch?: boolean;
  /** card country is on the private high-risk list (the rules file), not public copy. */
  cardCountryListed?: boolean;
  /** Stripe early fraud warning on a charge of this account. */
  efw?: boolean;
  /** A chargeback opened or lost on a charge of this account. */
  dispute?: boolean;
  disputeLost?: boolean;
  /** The moderation reviewer agent blocked this account (confidence at or above the block line). */
  reviewerBlocked?: boolean;
  /** The same card fingerprint paid on N distinct accounts. */
  accountsOnCard?: number;
  /** First charges under the small-charge line in the burst window. */
  smallFirstCharges?: number;
  /** Failed payments in the spike window. */
  failedPayments?: number;
  /** New accounts on one network in the burst window. */
  signupsOnNetwork?: number;
  /** GitHub account age in days at sign-up. */
  githubAgeDays?: number | null;
  /** Mapped countries of the billing address (ISO 3166-1 alpha-2), from the rules file only. */
  billingCountry?: string | null;
}

export interface FraudRules {
  /** A single cvc_fail + nothing else ever reaches this level (clamped by HARD_NEVER_CONFIRMED_ON_CVC_ONLY). */
  weights: Partial<Record<FraudReason, number>>;
  /** Minimum score to move from ambiguous to suspected, and from suspected to confirmed. */
  suspectedAt: number;
  confirmedAt: number;
  /** Signals that are enough on their own for `confirmed` (efw, dispute_lost, reviewer_block). */
  confirmReasons: FraudReason[];
  /** small first charges — burst window minutes and threshold; failed payments in the spike window. */
  smallFirstChargeUsd: number;
  smallFirstChargeBurst: number;
  failedPaymentSpike: number;
  failedPaymentWindowMin: number;
  cardAcrossAccounts: number;
  signupBurstNetwork: number;
  signupBurstWindowMin: number;
  githubAgeBurstDays: number;
  /** The wave's listed card countries and billing countries (private). */
  listedCardCountries: string[];
  listedBillingCountries: string[];
  /** Alert thresholds (private): what raises a #product-eng alert within 5 minutes. */
  alert: {
    failedPaymentSpike: number;
    cvcFailSpike: number;
    smallChargeBurst: number;
    cardAcrossAccounts: number;
    signupBurstNetwork: number;
    suspectedJump: number;
    windowMin: number;
  };
}

/**
 * The inert default when no private rules are configured: NO numbers live in the repo. Every
 * weight is 0 and every threshold is Infinity, so nothing reaches suspected/ambiguous or fires
 * an alert until the owner sets the private `fraudRules` (runtime config) with the tuned
 * values. The only classifications that happen on the default are the hard single confirms
 * (EFW, lost dispute, reviewer block), which come from Stripe/the reviewer, not thresholds.
 * A failed CVC alone can never confirm under any rules (see scoreFraud).
 */
export const FALLBACK_RULES: FraudRules = {
  weights: {},
  suspectedAt: Number.POSITIVE_INFINITY,
  confirmedAt: Number.POSITIVE_INFINITY,
  confirmReasons: ["efw", "dispute_lost", "reviewer_block"],
  smallFirstChargeUsd: 0,
  smallFirstChargeBurst: Number.POSITIVE_INFINITY,
  failedPaymentSpike: Number.POSITIVE_INFINITY,
  failedPaymentWindowMin: 0,
  cardAcrossAccounts: Number.POSITIVE_INFINITY,
  signupBurstNetwork: Number.POSITIVE_INFINITY,
  signupBurstWindowMin: 0,
  githubAgeBurstDays: 0,
  listedCardCountries: [],
  listedBillingCountries: [],
  alert: { failedPaymentSpike: Number.POSITIVE_INFINITY, cvcFailSpike: Number.POSITIVE_INFINITY, smallChargeBurst: Number.POSITIVE_INFINITY, cardAcrossAccounts: Number.POSITIVE_INFINITY, signupBurstNetwork: Number.POSITIVE_INFINITY, suspectedJump: Number.POSITIVE_INFINITY, windowMin: 0 },
};

/**
 * Where the private rules live on dl-test; never committed, never printed. The Worker reads
 * them from the `FRAUD_RULES` env var (JSON, set as a Worker secret by Mateo from this file
 * with the deploy); the repo holds no threshold numbers.
 */
export const FRAUD_RULES_PATH = "/root/work/private-fraud-rules.json";

/** Parse the private rules file into FraudRules; a JSON string (a Worker secret) is parsed first; anything missing falls back to FALLBACK_RULES. */
export function parseFraudRules(raw: unknown): FraudRules {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return FALLBACK_RULES;
    }
  }
  if (!value || typeof value !== "object") return FALLBACK_RULES;
  const obj = value as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback);
  const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length === 2).map((x) => x.toUpperCase()) : []);
  const weights: Partial<Record<FraudReason, number>> = { ...FALLBACK_RULES.weights };
  if (obj.weights && typeof obj.weights === "object") {
    for (const [k, v] of Object.entries(obj.weights as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) (weights as Record<string, number>)[k] = v;
  }
  const alertObj = (obj.alert && typeof obj.alert === "object" ? obj.alert : {}) as Record<string, unknown>;
  return {
    weights,
    suspectedAt: num(obj.suspectedAt, FALLBACK_RULES.suspectedAt),
    confirmedAt: num(obj.confirmedAt, FALLBACK_RULES.confirmedAt),
    confirmReasons: Array.isArray(obj.confirmReasons) ? (obj.confirmReasons.filter((x): x is FraudReason => typeof x === "string") as FraudReason[]) : FALLBACK_RULES.confirmReasons,
    smallFirstChargeUsd: num(obj.smallFirstChargeUsd, FALLBACK_RULES.smallFirstChargeUsd),
    smallFirstChargeBurst: num(obj.smallFirstChargeBurst, FALLBACK_RULES.smallFirstChargeBurst),
    failedPaymentSpike: num(obj.failedPaymentSpike, FALLBACK_RULES.failedPaymentSpike),
    failedPaymentWindowMin: num(obj.failedPaymentWindowMin, FALLBACK_RULES.failedPaymentWindowMin),
    cardAcrossAccounts: num(obj.cardAcrossAccounts, FALLBACK_RULES.cardAcrossAccounts),
    signupBurstNetwork: num(obj.signupBurstNetwork, FALLBACK_RULES.signupBurstNetwork),
    signupBurstWindowMin: num(obj.signupBurstWindowMin, FALLBACK_RULES.signupBurstWindowMin),
    githubAgeBurstDays: num(obj.githubAgeBurstDays, FALLBACK_RULES.githubAgeBurstDays),
    listedCardCountries: strList(obj.listedCardCountries),
    listedBillingCountries: strList(obj.listedBillingCountries),
    alert: {
      failedPaymentSpike: num(alertObj.failedPaymentSpike, FALLBACK_RULES.alert.failedPaymentSpike),
      cvcFailSpike: num(alertObj.cvcFailSpike, FALLBACK_RULES.alert.cvcFailSpike),
      smallChargeBurst: num(alertObj.smallChargeBurst, FALLBACK_RULES.alert.smallChargeBurst),
      cardAcrossAccounts: num(alertObj.cardAcrossAccounts, FALLBACK_RULES.alert.cardAcrossAccounts),
      signupBurstNetwork: num(alertObj.signupBurstNetwork, FALLBACK_RULES.alert.signupBurstNetwork),
      suspectedJump: num(alertObj.suspectedJump, FALLBACK_RULES.alert.suspectedJump),
      windowMin: num(alertObj.windowMin, FALLBACK_RULES.alert.windowMin),
    },
  };
}

export interface FraudScore {
  level: FraudLevel;
  prevLevel: FraudLevel;
  reasons: FraudReason[];
  /** set_by: a rule id, never free text. */
  setBy: string;
  score: number;
}

/**
 * Score one account from its signals. Deterministic and side-effect free.
 *
 * Rules:
 *  - Hard confirms (efw, dispute_lost, reviewer_block) -> confirmed, carried as reasons.
 *  - Otherwise, weighted reasons to `confirmedAt` -> confirmed; to `suspectedAt` -> suspected;
 *    any minor reason -> ambiguous; none -> likely_legitimate (or legitimate with clean history).
 *  - CVC fail ALONE: the score is clamped below `confirmedAt` and the level is clamped to
 *    `suspected` (the schema's hard rule: a failed CVC alone is at most suspected).
 *  - `prevLevel` is the account's current level (legitimate for a new account); a level never
 *    moves down on its own from a new signal set unless the caller explicitly passes a
 *    reversal (that is a new row written by setFraudLevel, not by the scorer).
 */
export function scoreFraud(input: { signals: FraudSignals; current?: FraudLevel; rules?: FraudRules; cleanHistory?: boolean }): FraudScore {
  const rules = input.rules ?? FALLBACK_RULES;
  const sig = input.signals;
  const current: FraudLevel = input.current ?? "legitimate";
  const reasons: FraudReason[] = [];
  const add = (reason: FraudReason): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  // ---- hard confirms, each is enough on its own ----
  if (sig.efw) add("efw");
  if (sig.disputeLost) add("dispute_lost");
  if (sig.reviewerBlocked) add("reviewer_block");
  const hard = reasons.filter((r) => rules.confirmReasons.includes(r));

  // ---- softer signals ----
  if (sig.cvcCheck === "fail") add("cvc_fail");
  else if (sig.cvcCheck === "unchecked") add("cvc_unchecked");
  const countryListed = (sig.billingCountry && rules.listedBillingCountries.includes(sig.billingCountry.toUpperCase())) || sig.cardCountryListed === true;
  if (sig.countryMismatch) add("country_mismatch");
  if (countryListed) add("card_country_listed");
  if (sig.dispute) add("dispute");
  if ((sig.accountsOnCard ?? 0) >= rules.cardAcrossAccounts) add("card_across_accounts");
  if ((sig.smallFirstCharges ?? 0) >= rules.smallFirstChargeBurst) add("small_first_charge_burst");
  if ((sig.failedPayments ?? 0) >= rules.failedPaymentSpike) add("failed_payment_spike");
  if ((sig.signupsOnNetwork ?? 0) >= rules.signupBurstNetwork) add("signup_burst_network");
  if (typeof sig.githubAgeDays === "number" && sig.githubAgeDays < rules.githubAgeBurstDays) add("github_account_age");

  let score = 0;
  for (const reason of reasons) score += rules.weights[reason] ?? 0;

  // CVC fail alone: clamp the score below the confirmed line and at most suspected.
  const cvcAlone = reasons.length === 1 && reasons[0] === "cvc_fail";
  if (cvcAlone) score = Math.min(score, rules.confirmedAt - 1);

  let level: FraudLevel;
  if (hard.length > 0) level = "confirmed";
  else if (score >= rules.confirmedAt) level = "confirmed";
  else if (score >= rules.suspectedAt) level = "suspected";
  else if (reasons.length > 0) level = "ambiguous";
  else level = input.cleanHistory ? "legitimate" : "likely_legitimate";

  if (cvcAlone && fraudLevelRank(level) > fraudLevelRank("suspected")) level = "suspected";

  // A scorer never lowers a level: a reversal is a new row written by a human or an agent (not here).
  if (fraudLevelRank(level) < fraudLevelRank(current)) level = current;

  const setBy = hard.length > 0 ? `rule:${hard[0]}` : `rule:score`;
  return { level, prevLevel: current, reasons, setBy, score };
}

/** The five alert kinds, as the ticket names them. */
export type FraudAlertKind = "failed_payment_spike" | "cvc_fail_spike" | "small_charge_burst" | "card_across_accounts" | "signup_burst_network" | "suspected_jump";

export interface FraudAlert {
  kind: FraudAlertKind;
  /** Opaque ids only (account ids, subscription ids, card fingerprint hash prefix), never a name or email. */
  ids: string[];
  count: number;
  windowStart: number;
  windowEnd: number;
  /** deterministic dedupe key: kind + window bucket, so one alert per bucket. */
  key: string;
}

export interface FraudWindowCounts {
  windowStart: number;
  windowEnd: number;
  failedPayments: number;
  cvcFails: number;
  smallFirstCharges: number;
  cardAcrossAccounts: number;
  signupBurstNetwork: number;
  newSuspected: number;
  ids?: string[];
}

/**
 * Decide which alerts a window raises. One alert per kind per window bucket; the caller stores
 * `key` so a second evaluation of the same window does not post twice.
 */
export const FRAUD_ALERT_BUCKET_MS = 5 * 60_000;

/** The alert bucket of an instant: floor(at / 5 min), so one alert per kind per 5-minute slot. */
export function fraudAlertBucket(at: number): number {
  return Math.floor(at / FRAUD_ALERT_BUCKET_MS);
}

/**
 * Decide which alerts a window raises. One alert per kind per 5-minute bucket (`kind:<floor(at/5min)>`),
 * so the 5-minute tick over a 5-minute window posts once per burst and never re-posts a signal the
 * next tick still sees at the window edge.
 */
export function evaluateFraudAlerts(counts: FraudWindowCounts, rules: FraudRules = FALLBACK_RULES): FraudAlert[] {
  const bucket = fraudAlertBucket(counts.windowEnd);
  const alerts: FraudAlert[] = [];
  const push = (kind: FraudAlertKind, n: number, threshold: number): void => {
    if (n >= threshold) alerts.push({ kind, ids: counts.ids ?? [], count: n, windowStart: counts.windowStart, windowEnd: counts.windowEnd, key: `${kind}:${bucket}` });
  };
  push("failed_payment_spike", counts.failedPayments, rules.alert.failedPaymentSpike);
  push("cvc_fail_spike", counts.cvcFails, rules.alert.cvcFailSpike);
  push("small_charge_burst", counts.smallFirstCharges, rules.alert.smallChargeBurst);
  push("card_across_accounts", counts.cardAcrossAccounts, rules.alert.cardAcrossAccounts);
  push("signup_burst_network", counts.signupBurstNetwork, rules.alert.signupBurstNetwork);
  push("suspected_jump", counts.newSuspected, rules.alert.suspectedJump);
  return alerts;
}

/** Whether a Stripe charge first amount is a small first charge (private threshold). */
export function isSmallFirstCharge(amountCents: number, rules: FraudRules = FALLBACK_RULES): boolean {
  return amountCents > 0 && amountCents <= Math.round(rules.smallFirstChargeUsd * 100);
}

/**
 * The fraud_level_changed event payload (schema: shared/analytics-events.md), plus the
 * deterministic id the outbox uses: uuid = UUIDv5 of `fraud:<change id>`, so a retry can never
 * create a second event. The change id is the row's auto-increment id in the FraudLevelObject.
 */
export function fraudLevelChangedEvent(input: { distinctId: string; changeId: number; level: FraudLevel; prevLevel: FraudLevel; reasons: readonly string[]; setBy: string; at: number; accountType?: "real" | "internal" | "test" }): { event: "fraud_level_changed"; distinctId: string; uuid: string; timestamp: number; properties: Record<string, unknown> } {
  return {
    event: "fraud_level_changed",
    distinctId: input.distinctId,
    uuid: `fraud:${input.changeId}`,
    timestamp: input.at,
    properties: {
      level: input.level,
      prev_level: input.prevLevel,
      reasons: [...input.reasons],
      set_by: input.setBy,
      ...(input.accountType ? { account_type: input.accountType } : {}),
    },
  };
}
