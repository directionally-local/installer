/**
 * dl.new's paid plans (Starter, Plus, Max and the Fast line: Fast $20/$60/$129, ENG-274): which
 * models each one includes and its fixed weekly limit per model. No multipliers and no shared
 * pool: every model has its own meter.
 *
 * Limits are set and shown in REAL tokens with caching applied ("~62M a week (95.5% caching
 * applied)"), and enforced in COUNTED tokens: cached input at `cachedTokenWeight` (0.02 live),
 * fresh input and output in full (quota.ts chargedTokens). The two are converted at the plan mix:
 * 95.5% cached input, 3.8% fresh input, 0.7% output, so
 *
 *   counted = real x (0.955 x cachedTokenWeight + 0.038 + 0.007)
 *           = real x 0.0641 at cachedTokenWeight 0.02.
 *
 * The real-token numbers are runtime settings (`planTokens.<plan>.<model>`, and the shared
 * budget's own `planBudget.<plan>`, ENG-334), so they change without a deploy; the counted
 * limits follow from them and the live `cachedTokenWeight`.
 *
 * GPT-6 is in no plan. Paying accounts may get GPT-6.1 Sol as a launch bonus (gpt6-bonus.ts).
 */

import { DEEPSEEK_MODEL, HY4_MODEL, ULTRAFAST_MODEL, canonicalModelId, creditPrices, modelById, upstreamsOf, type FreeModel, type Provider } from "./models.js";
import type { CostGuardMode, Prices } from "./config.js";
import { timeLeft, weekEnd } from "./week.js";
import { TEAM_TIERS, TEAM_TIER_DEFAULTS, isTeamTier, teamTierName, type TeamTier, type TeamTiersConfig } from "./team-plans.js";
/** The team tier guard and type are re-exported here so callers read plans from one module (ENG-189). */
export { isTeamTier, type TeamTier } from "./team-plans.js";

/** ENG-1012: a time-boxed multiplier on every PAID plan's weekly caps. Unix ms, start inclusive, end exclusive; multiplier 1 = off. */
export interface HolidayBoostConfig {
  startAt: number;
  endAt: number;
  multiplier: number;
}
/** The active holiday boost at `now`, or undefined outside [startAt, endAt) (or when off / multiplier <= 1). */
export function holidayBoostAt(config: { holidayBoost?: HolidayBoostConfig | null }, now: number): { multiplier: number; startAt: number; endsAt: number } | undefined {
  const boost = config.holidayBoost;
  if (!boost || typeof boost !== "object") return undefined;
  if (typeof boost.multiplier !== "number" || !(boost.multiplier > 1)) return undefined;
  if (now < boost.startAt || now >= boost.endAt) return undefined;
  return { multiplier: boost.multiplier, startAt: boost.startAt, endsAt: boost.endAt };
}
/** The multiplier for paid plan caps at `now`: holidayBoost.multiplier while active, else 1. */
export function paidBoostMultiplier(config: { holidayBoost?: HolidayBoostConfig | null }, now: number): number {
  return holidayBoostAt(config, now)?.multiplier ?? 1;
}

/** The standard plans, cheapest first: Lite ($3) is the entry plan (ENG-454). */
export const STANDARD_PLANS = ["lite", "starter", "plus", "max"] as const;
/**
 * The Lite plan's id (ENG-454): $3/month, 25M real DeepSeek tokens a week, DeepSeek only. Its one
 * special rule beyond a smaller allowance is that the launch offer never applies to it (no coupon
 * on its Checkout, no first-month price on its card).
 */
export const LITE_PLAN = "lite" as const;
export function isLitePlan(value: unknown): boolean {
  return value === LITE_PLAN;
}
/**
 * The Fast plans (ENG-274): DeepSeek only, served by the Fireworks Ultra-fast route, with a hard
 * weekly real-token cap and no overage. Same endpoint and model id as every other plan; the plan
 * is what selects the upstream (app.ts routeServing), never a client flag.
 */
export const FAST_PLANS = ["fast20", "fast60", "fast129", "fast500"] as const;
/**
 * The Fast plans still sold to new buyers (ENG-346). fast20 stays in FAST_PLANS so its existing
 * subscribers keep being served, metered, renewed and billed, but it is out of the catalogue and
 * refused at Checkout.
 */
export const FAST_PLANS_ON_SALE = ["fast60", "fast129", "fast500"] as const;
export const PAID_PLANS = [...STANDARD_PLANS, ...FAST_PLANS] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];
export type StandardPlan = (typeof STANDARD_PLANS)[number];
export type FastPlan = (typeof FAST_PLANS)[number];
/** A plan with a weekly allowance: a billed plan, or one of the per-seat team tiers (ENG-189). */
export type Plan = PaidPlan | TeamTier;
/** An account's plan: one of the plans, or "none" (not paying). */
export type PlanTier = Plan | "none";

export function isPaidPlan(value: unknown): value is PaidPlan {
  return typeof value === "string" && (PAID_PLANS as readonly string[]).includes(value);
}

/**
 * ENG-1195: whether a requests.plan_tier value is a paying plan: a paid plan tier, the grouped
 * "fast" label (any Fast plan), a legacy Pro account ("pro"), or a team tier. "trial" (a card
 * trial) and "comp" (a complimentary plan from the admin tools), like "free" and "none", are
 * not paying: finance sees each as its own cost bucket.
 */
export function isPaidPlanTierName(tier: string): boolean {
  return isPaidPlan(tier) || tier === "fast" || tier === "pro" || isTeamTier(tier);
}

/** Whether a value names a plan with a weekly allowance: a paid plan or a team tier (ENG-189). */
export function isPlan(value: unknown): value is Plan {
  return isPaidPlan(value) || isTeamTier(value);
}

export function isFastPlan(value: unknown): value is FastPlan {
  return typeof value === "string" && (FAST_PLANS as readonly string[]).includes(value);
}

/** Whether a plan is still sold to new buyers: every standard plan, and the Fast plans on sale (ENG-346). */
export function isPlanOnSale(plan: PaidPlan): boolean {
  return !isFastPlan(plan) || (FAST_PLANS_ON_SALE as readonly string[]).includes(plan);
}

/** The models a plan can include, by their short setting name. */
export const PLAN_MODEL_KEYS = {
  deepseek: DEEPSEEK_MODEL,
  kimi: "moonshotai/kimi-k3.1-pro",
  hy4: HY4_MODEL,
  glm: "z-ai/glm-5.3-flash",
} as const;
export type PlanModelKey = keyof typeof PLAN_MODEL_KEYS;

/** The caching mix the plan numbers are quoted at: share of real tokens that are cached input, fresh input and output. */
export const PLAN_MIX = { cached: 0.955, fresh: 0.038, output: 0.007 } as const;
/**
 * The cached share of prompt tokens at the plan mix (about 0.9617): what an estimate assumes for a
 * person whose own share isn't known yet (too little usage reported to tell).
 */
export const PLAN_CACHED_SHARE = PLAN_MIX.cached / (PLAN_MIX.cached + PLAN_MIX.fresh);
/** How the plan numbers are labelled wherever they are shown. */
export const PLAN_MIX_LABEL = "95.5% caching applied";

/** Counted tokens per real token at the plan mix: 0.0641 at cachedTokenWeight 0.02. */
export function countedFactor(cachedTokenWeight: number): number {
  const weight = Math.min(1, Math.max(0, cachedTokenWeight));
  return PLAN_MIX.cached * weight + PLAN_MIX.fresh + PLAN_MIX.output;
}

/** A real-token limit as the counted tokens it is enforced at (rounded to a whole token). */
export function countedLimit(realTokens: number, cachedTokenWeight: number): number {
  return Math.round(Math.max(0, realTokens) * countedFactor(cachedTokenWeight));
}

/** The plan settings as the config keeps them: `planTokens.<plan>.<model>`, real tokens a week. */
export type PlanSettingsConfig = {
  "planTokens.lite.deepseek": number;
  "planTokens.starter.deepseek": number;
  "planTokens.starter.hy4": number;
  "planTokens.starter.glm": number;
  "planTokens.plus.deepseek": number;
  "planTokens.plus.kimi": number;
  "planTokens.plus.hy4": number;
  "planTokens.plus.glm": number;
  "planTokens.max.deepseek": number;
  "planTokens.max.kimi": number;
  "planTokens.max.hy4": number;
  "planTokens.max.glm": number;
  /** A standard plan's shared weekly budget, real tokens: DeepSeek, Hy4 and GLM together (ENG-334). */
  "planBudget.lite": number;
  "planBudget.starter": number;
  "planBudget.plus": number;
  "planBudget.max": number;
  /**
   * ENG-317: a standard plan's weekly cap on DeepSeek in REAL tokens (prompt + completion), NOT
   * dollars: the cost guard refuses the plan's DeepSeek requests once the week's settled real
   * tokens reach it. The same count for every cache profile and every upstream.
   */
  "planCost.lite": number;
  "planCost.starter": number;
  "planCost.plus": number;
  "planCost.max": number;
  /** The Fast plans' weekly DeepSeek cap, real tokens: what is enforced (counted) follows the mix. */
  "planTokens.fast20.deepseek": number;
  "planTokens.fast60.deepseek": number;
  "planTokens.fast129.deepseek": number;
  "planTokens.fast500.deepseek": number;
};

/**
 * ENG-745: the most seats one subscription may carry. A sanity bound for the API (well above any
 * real team); a subscription's seat quantity is its Stripe item quantity.
 */
export const MAX_SEATS = 10_000;

/** A requested seat quantity as the API accepts it: a whole number of 1 to MAX_SEATS, else undefined. */
export function parseSeatQuantity(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  return value >= 1 && value <= MAX_SEATS ? value : undefined;
}

/** Whether a plan sells seats (quantity N on one subscription): Starter, Plus and Max. */
export function planHasSeats(plan: Plan | "none"): boolean {
  return plan === "starter" || plan === "plus" || plan === "max";
}

/** A seat count as stored: a whole number of seats, at least 1 (1 when missing or unusable). */
export function normalizeSeats(value: unknown): number {
  const n = typeof value === "number" ? Math.trunc(value) : 1;
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/**
 * ENG-745: the plan settings with a subscription's seat count applied. Every weekly allowance
 * (`planTokens.*`), the shared weekly budget (`planBudget.*`) and the weekly real-token guard
 * (`planCost.*`) scale by the seats, so the counted limits computed from them do too. One seat
 * returns the config unchanged.
 */
export function withSeats<T extends PlanSettingsConfig>(config: T, seats: number): T {
  const n = normalizeSeats(seats);
  if (n === 1) return config;
  const scaled: Record<string, unknown> = { ...config };
  for (const key of Object.keys(PLAN_DEFAULTS) as Array<keyof PlanSettingsConfig>) {
    const value = config[key];
    if (typeof value === "number") scaled[key] = value * n;
  }
  return scaled as T;
}

/** The plan settings that are a weekly real-token cap (ENG-317), parsed apart from the whole() loop. */
export type PlanCostKey = "planCost.lite" | "planCost.starter" | "planCost.plus" | "planCost.max";

/**
 * ENG-317: the standard plans' weekly real-token caps on DeepSeek, real tokens a week. The guard
 * stops a plan's DeepSeek requests at the same real-token count whatever the cache mix or the
 * upstream: Lite 25M, Starter 120M, Plus 343M, Max 1.03B. At the plan mix a user reaches the
 * counted cap at the same point as the real cap (Lite, which has no headroom) or before it
 * (Starter/Plus/Max), so a normal user's experience is unchanged. Lite's cap is its own 25M
 * entitlement (ENG-454): a cache-heavy user can't turn a $3 plan into more real tokens.
 */
export const PLAN_COST_DEFAULTS: Readonly<Record<PlanCostKey, number>> = {
  "planCost.lite": 25_000_000,
  "planCost.starter": 120_000_000,
  "planCost.plus": 343_000_000,
  "planCost.max": 1_030_000_000,
};

/**
 * The config every plan function that can now see a team tier reads (ENG-189): the plan settings,
 * the live cached-token weight, and the team tiers. `teamTiers` is optional so pure unit tests
 * that pass PLAN_DEFAULTS and a weight still typecheck; when absent the defaults are used.
 */
export type PlanLimitsConfig = PlanSettingsConfig & { cachedTokenWeight: number; teamTiers?: TeamTiersConfig; holidayBoost?: HolidayBoostConfig | null };

/**
 * The owner's numbers (25 Nov 2026), real tokens a week at the plan mix. A standard plan's ONE
 * weekly budget is its own planBudget setting (ENG-334, planBudget): DeepSeek, Hy4 and GLM draw
 * from it at their rates (BUDGET_MODELS), and each model's own cap stays as a safety net. Kimi
 * K3.1 is outside the budget (ENG-310): its planTokens figure is its own weekly allowance, on its
 * own meter. The Fast plans are DeepSeek only.
 *
 * Hy4.1 Flash and GLM 5.3 Flash (ENG-287, served by DeepInfra): Hy4.1 $0.0060 (billed 20% off
 * list, ENG-1185), GLM 5.3 Flash $0.0379 per 1M real tokens against DeepSeek's $0.0122, which is
 * where the rates come from.
 */
export const PLAN_DEFAULTS: PlanSettingsConfig = {
  ...PLAN_COST_DEFAULTS,
  // ENG-454: Lite, $3/month. One 25M real-token DeepSeek allowance, and its own budget of the
  // same size (DeepSeek is the only budget model on it).
  "planTokens.lite.deepseek": 25_000_000,
  "planTokens.starter.deepseek": 62_000_000,
  // ENG-287: 100M / 20M at the same blended cost as the 62M DeepSeek cap.
  "planTokens.starter.hy4": 100_000_000,
  "planTokens.starter.glm": 20_000_000,
  "planTokens.plus.deepseek": 300_000_000,
  // ENG-310 (decision 6 Dec 2026): Kimi is its own weekly allowance, outside the shared budget.
  "planTokens.plus.kimi": 1_500_000,
  // ENG-287: 450M / 90M.
  "planTokens.plus.hy4": 450_000_000,
  "planTokens.plus.glm": 90_000_000,
  "planTokens.max.deepseek": 1_000_000_000,
  // ENG-310 (decision 6 Dec 2026): Kimi is its own weekly allowance, outside the shared budget.
  "planTokens.max.kimi": 4_000_000,
  // ENG-287: 1.5B / 300M.
  "planTokens.max.hy4": 1_500_000_000,
  "planTokens.max.glm": 300_000_000,
  // ENG-334: a standard plan's shared weekly budget in real units, no longer read from its
  // DeepSeek allowance. Starter is 200M/3 rounded up: 100M Hy4 at 2/3 and 20M GLM at 10/3 both fit.
  // ENG-454: Lite is DeepSeek-only, so its budget is exactly its 25M allowance.
  "planBudget.lite": 25_000_000,
  "planBudget.starter": 66_666_667,
  "planBudget.plus": 300_000_000,
  "planBudget.max": 1_000_000_000,
  // Fast plans (ENG-274): real tokens a week on DeepSeek at the plan mix. The caps cost
  // $17.68 / $53.05 / $114.95 a month at Fireworks list prices (~11–12% margin at $20/$60/$129).
  "planTokens.fast20.deepseek": 40_000_000,
  "planTokens.fast60.deepseek": 120_000_000,
  "planTokens.fast129.deepseek": 260_000_000,
  // Ultra Fast $500 (ENG-346): 1B real tokens a week, ~$442 a month at Fireworks Ultra-fast list prices.
  "planTokens.fast500.deepseek": 1_000_000_000,
};

/** Every plan setting name, with its env var. */
export const PLAN_SETTING_ENV: Readonly<Record<Exclude<keyof PlanSettingsConfig, PlanCostKey>, string>> = {
  "planTokens.lite.deepseek": "PLAN_TOKENS_LITE_DEEPSEEK",
  "planTokens.starter.deepseek": "PLAN_TOKENS_STARTER_DEEPSEEK",
  "planTokens.starter.hy4": "PLAN_TOKENS_STARTER_HY4",
  "planTokens.starter.glm": "PLAN_TOKENS_STARTER_GLM",
  "planTokens.plus.deepseek": "PLAN_TOKENS_PLUS_DEEPSEEK",
  "planTokens.plus.kimi": "PLAN_TOKENS_PLUS_KIMI",
  "planTokens.plus.hy4": "PLAN_TOKENS_PLUS_HY4",
  "planTokens.plus.glm": "PLAN_TOKENS_PLUS_GLM",
  "planTokens.max.deepseek": "PLAN_TOKENS_MAX_DEEPSEEK",
  "planTokens.max.kimi": "PLAN_TOKENS_MAX_KIMI",
  "planTokens.max.hy4": "PLAN_TOKENS_MAX_HY4",
  "planTokens.max.glm": "PLAN_TOKENS_MAX_GLM",
  "planBudget.lite": "PLAN_BUDGET_LITE",
  "planBudget.starter": "PLAN_BUDGET_STARTER",
  "planBudget.plus": "PLAN_BUDGET_PLUS",
  "planBudget.max": "PLAN_BUDGET_MAX",
  "planTokens.fast20.deepseek": "PLAN_TOKENS_FAST20_DEEPSEEK",
  "planTokens.fast60.deepseek": "PLAN_TOKENS_FAST60_DEEPSEEK",
  "planTokens.fast129.deepseek": "PLAN_TOKENS_FAST129_DEEPSEEK",
  "planTokens.fast500.deepseek": "PLAN_TOKENS_FAST500_DEEPSEEK",
};

/** The weekly real-token caps' env vars (ENG-317), parsed apart from the whole() loop. */
export const PLAN_COST_ENV: Readonly<Record<PlanCostKey, string>> = {
  "planCost.lite": "PLAN_COST_LITE",
  "planCost.starter": "PLAN_COST_STARTER",
  "planCost.plus": "PLAN_COST_PLUS",
  "planCost.max": "PLAN_COST_MAX",
};

/** The models of each plan, in the order they're shown (the default model first). */
const PLAN_MODELS: Readonly<Record<Plan, readonly PlanModelKey[]>> = {
  // ENG-454: Lite is DeepSeek only. A Lite account asking for Kimi/Hy4/GLM gets the normal
  // not-in-plan refusal (plan-limits.ts decide), never a silent fallback to another paid model.
  lite: ["deepseek"],
  // ENG-287: every standard plan now carries the two launch models, each on its own cap.
  starter: ["deepseek", "hy4", "glm"],
  plus: ["deepseek", "kimi", "hy4", "glm"],
  max: ["deepseek", "kimi", "hy4", "glm"],
  // Fast plans are DeepSeek only: Kimi is a standard-plan perk.
  fast20: ["deepseek"],
  fast60: ["deepseek"],
  fast129: ["deepseek"],
  fast500: ["deepseek"],
  // The team tiers carry the same four models as Plus and Max (ENG-189), DeepSeek first.
  team: ["deepseek", "kimi", "hy4", "glm"],
  team_plus: ["deepseek", "kimi", "hy4", "glm"],
  team_max: ["deepseek", "kimi", "hy4", "glm"],
};

/** One model's weekly limit on a plan. */
export interface PlanModelLimit {
  /** The model id clients send. */
  model: string;
  name: string;
  /** Real tokens a week at the plan mix: what users are shown ("~62M (95.5% caching applied)"). */
  realTokens: number;
  /** Counted tokens a week: what is enforced. */
  countedTokens: number;
}

/**
 * This week's pro-rata upgrade extra (ENG-416): the share of a bigger plan's extra weekly
 * allowance that an upgrade within a billing period unlocks for the rest of the week. Real
 * tokens; counted follows at the plan mix. Week-scoped: it resets with the plan budget on
 * Monday 00:00 UTC and never carries over.
 */
export interface PlanExtra {
  /** The plan before the first upgrade this week. */
  baseTier: PaidPlan;
  /** The plan the extra is computed for (the current plan). */
  targetTier: PaidPlan;
  /** ENG-753: the subscription that upgraded; absent on rows from before several subscriptions (first grant of targetTier). */
  subscriptionId?: string;
  /** The share of the difference unlocked (0..1), fixed at the first upgrade. */
  fraction: number;
  /** The base plan's weekly budget in real tokens: the allowance the week started with. */
  baseBudgetRealTokens: number;
  /** Extra real tokens for the shared budget: (target - base) x fraction. */
  budgetRealTokens: number;
  /** The base plan's real tokens per model. */
  baseModelRealTokens: Readonly<Record<string, number>>;
  /** Extra real tokens per model: (target - base) x fraction. */
  modelRealTokens: Readonly<Record<string, number>>;
}

/**
 * A team tier's per-model weekly limits (ENG-189): its own per-seat numbers, with Hy4 and GLM
 * derived from the DeepSeek budget at the Standard plans' rates (Hy4 = budget / (2/3), GLM =
 * budget / (10/3)), exactly as planBudget.plus gives 450M Hy4 and 90M GLM. Kimi is its own weekly
 * allowance on top (ENG-310). A model set to 0 tokens is left out.
 */
export function teamPlanLimits(plan: TeamTier, config: PlanLimitsConfig, now: number = Date.now()): PlanModelLimit[] {
  const tier = (config.teamTiers ?? TEAM_TIER_DEFAULTS)[plan];
  const raw: Readonly<Record<PlanModelKey, number>> = {
    deepseek: tier.realDeepseekTokens,
    kimi: tier.realKimiTokens,
    hy4: Math.round(tier.realDeepseekTokens / PLAN_MODEL_RATES.hy4),
    glm: Math.round(tier.realDeepseekTokens / PLAN_MODEL_RATES.glm),
  };
  const boost = paidBoostMultiplier(config, now);
  const real: Readonly<Record<PlanModelKey, number>> = {
    deepseek: raw.deepseek * boost,
    kimi: raw.kimi * boost,
    hy4: raw.hy4 * boost,
    glm: raw.glm * boost,
  };
  return PLAN_MODELS[plan]
    .map((key) => {
      const model = modelById(PLAN_MODEL_KEYS[key])!;
      const realTokens = real[key];
      return { model: model.id, name: displayName(model), realTokens, countedTokens: countedLimit(realTokens, config.cachedTokenWeight) };
    })
    .filter((limit) => limit.realTokens > 0);
}

/** A plan's models and their limits, the default model first. A model set to 0 tokens is left out. */
export function planLimits(plan: Plan, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): PlanModelLimit[] {
  // A team tier's allowance is its own per-seat numbers (ENG-189). A team tier change applies
  // immediately, so there is no pro-rata extra to add: `extra` is ignored.
  if (isTeamTier(plan)) return teamPlanLimits(plan, config, now);
  return PLAN_MODELS[plan]
    .map((key) => {
      // ENG-751: the Fast line's one model is the Ultra Fast entry (Fireworks ultra-fast route, the
      // plan's weekly allowance); a Standard plan's DeepSeek is the Standard entry. The setting is
      // still `planTokens.<fast plan>.deepseek`.
      const model = modelById(isFastPlan(plan) ? ULTRAFAST_MODEL : PLAN_MODEL_KEYS[key])!;
      const baseReal = config[`planTokens.${plan}.${key}` as keyof PlanSettingsConfig];
      // With an upgrade extra, the week's allowance is the base plan's plus the pro-rated share of
      // the difference, never the target plan's whole allowance (ENG-416).
      const raw = extra === undefined ? baseReal : (extra.baseModelRealTokens[model.id] ?? 0) + (extra.modelRealTokens[model.id] ?? 0);
      const realTokens = raw * paidBoostMultiplier(config, now);
      return { model: model.id, name: displayName(model), realTokens, countedTokens: countedLimit(realTokens, config.cachedTokenWeight) };
    })
    .filter((limit) => limit.realTokens > 0);
}

/** One model's limit on a plan, or undefined when the plan doesn't include it. */
export function planLimitFor(plan: Plan, modelId: string, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): PlanModelLimit | undefined {
  return planLimits(plan, config, extra, now).find((limit) => limit.model === modelId);
}

// ─── Both plans at once (ENG-751), and several subscriptions (ENG-753) ──────

/**
 * One plan an account holds: its tier, its own seat count (ENG-745) and, for a kept plan from a
 * mid-period Standard↔Fast switch (ENG-751), its end. A subscription row makes one grant; a kept
 * plan adds a second grant until its `until` (Unix ms). PlanState.plans carries them all.
 */
export interface PlanGrant {
  tier: PlanTier;
  seats: number;
  subscriptionId?: string;
  kept?: boolean;
  until?: number;
}

/**
 * What an account's capacity is made of: its grants (ENG-753; one per active/past_due
 * subscription plus any kept plan). Older callers pass only `tier` and `kept` (ENG-751); they are
 * read as the same grants (one seat each unless `seats` is given).
 */
export interface PlanCapacity {
  tier: PlanTier;
  seats?: number;
  kept?: { tier: PaidPlan; until: number };
  plans?: readonly PlanGrant[];
}

/** The grants a capacity stands for: `plans` when present and non-empty, else the legacy tier + kept plan. */
export function capacityGrants(capacity: PlanCapacity): Array<PlanGrant & { tier: Plan }> {
  if (capacity.plans !== undefined && capacity.plans.length > 0) {
    return capacity.plans
      .filter((grant): grant is PlanGrant & { tier: Plan } => grant.tier !== "none")
      .map((grant) => ({ ...grant, seats: normalizeSeats(grant.seats) }));
  }
  const grants: Array<PlanGrant & { tier: Plan }> = [];
  const seats = normalizeSeats(capacity.seats ?? 1);
  if (capacity.tier !== "none") grants.push({ tier: capacity.tier, seats });
  if (capacity.kept !== undefined) grants.push({ tier: capacity.kept.tier, seats, kept: true, until: capacity.kept.until });
  return grants;
}

/** A plan's place for "highest active plan" comparisons: Standard plans, then team tiers, then Fast. */
export function planRank(plan: Plan): number {
  if (isFastPlan(plan)) return STANDARD_PLANS.length + TEAM_TIERS.length + FAST_PLANS.indexOf(plan);
  if (isTeamTier(plan)) return STANDARD_PLANS.length + TEAM_TIERS.indexOf(plan);
  return STANDARD_PLANS.indexOf(plan as StandardPlan);
}

/** The highest-ranked plan among grants (or undefined when none names a plan). */
export function highestPlanOf(grants: readonly PlanGrant[]): Plan | undefined {
  let best: Plan | undefined;
  for (const grant of grants) {
    if (grant.tier === "none") continue;
    if (best === undefined || planRank(grant.tier) > planRank(best)) best = grant.tier;
  }
  return best;
}

/** The seat count for a plan's copy: its grant's seats (the largest when repeated), else the capacity's seats. */
export function seatsForPlan(capacity: PlanCapacity, plan: Plan): number {
  const matching = capacityGrants(capacity).filter((grant) => grant.tier === plan);
  if (matching.length > 0) return Math.max(...matching.map((grant) => grant.seats));
  return normalizeSeats(capacity.seats ?? 1);
}

/** Whether the account has Standard-plan capacity now (any Standard grant). */
export function hasStandardCapacity(capacity: PlanCapacity): boolean {
  return standardPlanOf(capacity) !== undefined;
}

/** Whether the account has Fast-plan (Ultra Fast) capacity now (any Fast grant). */
export function hasFastCapacity(capacity: PlanCapacity): boolean {
  return fastPlanOf(capacity) !== undefined;
}

/** The highest Standard-line plan the account holds now, or undefined. A team tier counts as Standard. */
export function standardPlanOf(capacity: PlanCapacity): Plan | undefined {
  return highestPlanOf(capacityGrants(capacity).filter((grant) => !isFastPlan(grant.tier)));
}

/** The highest Fast-line plan the account holds now, or undefined. */
export function fastPlanOf(capacity: PlanCapacity): FastPlan | undefined {
  const highest = highestPlanOf(capacityGrants(capacity).filter((grant) => isFastPlan(grant.tier)));
  return highest !== undefined && isFastPlan(highest) ? highest : undefined;
}

/** The plan whose allowance serves `modelId` now: a Fast plan for the Ultra Fast entry, else the highest Standard plan. */
export function planForModel(capacity: PlanCapacity, modelId: string): Plan | undefined {
  return modelId === ULTRAFAST_MODEL ? fastPlanOf(capacity) : standardPlanOf(capacity);
}

/**
 * Every model limit the account holds now, summed across its grants (ENG-753): each model's
 * real-token allowance is the sum of that model's allowance on every grant that includes it,
 * each grant scaled by its own seats, converted to counted tokens once at the plan mix. One bar
 * per model. `extra` (the week's pro-rata upgrade extra, ENG-416) applies only to the grant whose
 * tier is its target, as planExtraFor gives it.
 */
/**
 * ENG-753: whether this grant takes the week's pro-rata upgrade extra: the upgraded subscription's
 * own grant when the row names one, else (old rows) the first grant of the target tier.
 */
function grantTakesExtra(grant: PlanGrant & { tier: Plan }, extra: PlanExtra | undefined, applied: boolean): boolean {
  if (extra === undefined || applied || grant.tier !== extra.targetTier) return false;
  return extra.subscriptionId === undefined || grant.subscriptionId === extra.subscriptionId;
}

export function capacityLimits(capacity: PlanCapacity, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): PlanModelLimit[] {
  const grants = capacityGrants(capacity);
  // Standard models first, then the Ultra Fast entry (the order the single-plan UI has always used).
  const ordered = [...grants.filter((grant) => !isFastPlan(grant.tier)), ...grants.filter((grant) => isFastPlan(grant.tier))];
  const totals = new Map<string, { model: string; name: string; realTokens: number }>();
  const order: string[] = [];
  let extraApplied = false;
  for (const grant of ordered) {
    const grantConfig = withSeats(config, grant.seats);
    const grantExtra = grantTakesExtra(grant, extra, extraApplied) ? extra : undefined;
    if (grantExtra !== undefined) extraApplied = true;
    for (const limit of planLimits(grant.tier, grantConfig, grantExtra, now)) {
      const existing = totals.get(limit.model);
      if (existing) existing.realTokens += limit.realTokens;
      else {
        totals.set(limit.model, { model: limit.model, name: limit.name, realTokens: limit.realTokens });
        order.push(limit.model);
      }
    }
  }
  return order.map((model) => {
    const total = totals.get(model)!;
    return { model: total.model, name: total.name, realTokens: total.realTokens, countedTokens: countedLimit(total.realTokens, config.cachedTokenWeight) };
  });
}

/** One model's summed limit under a capacity, or undefined when no grant includes it. */
export function capacityLimitFor(capacity: PlanCapacity, modelId: string, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): PlanModelLimit | undefined {
  return capacityLimits(capacity, config, extra, now).find((limit) => limit.model === modelId);
}

/**
 * The account's shared weekly budget across its Standard grants (ENG-753): each non-Fast grant's
 * budget (scaled by its own seats, with `extra` on its target grant) summed into one budget with
 * the existing rates. Undefined for a Fast-only account. A single plan returns exactly planBudget.
 */
export function capacityBudget(capacity: PlanCapacity, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): { realUnits: number; countedUnits: number; rates: Readonly<Record<BudgetModelKey, number>> } | undefined {
  const grants = capacityGrants(capacity).filter((grant) => !isFastPlan(grant.tier));
  if (grants.length === 0) return undefined;
  let realUnits = 0;
  let extraApplied = false;
  for (const grant of grants) {
    const grantConfig = withSeats(config, grant.seats);
    const grantExtra = grantTakesExtra(grant, extra, extraApplied) ? extra : undefined;
    if (grantExtra !== undefined) extraApplied = true;
    realUnits += planBudget(grant.tier, grantConfig, grantExtra, now).realUnits;
  }
  return { realUnits, countedUnits: countedLimit(realUnits, config.cachedTokenWeight), rates: PLAN_MODEL_RATES };
}

/** The budget meter a reservation enforces across a capacity: summed size and the budget models' rates. */
export function capacityBudgetMeter(capacity: PlanCapacity, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): { units: number; rates: Readonly<Record<string, number>> } | undefined {
  const budget = capacityBudget(capacity, config, extra, now);
  if (budget === undefined) return undefined;
  const rates: Record<string, number> = {};
  for (const grant of capacityGrants(capacity)) {
    if (isFastPlan(grant.tier)) continue;
    for (const key of PLAN_MODELS[grant.tier].filter(isBudgetModelKey)) rates[PLAN_MODEL_KEYS[key]] = PLAN_MODEL_RATES[key];
  }
  return { units: budget.countedUnits, rates };
}

/**
 * ENG-317 / ENG-753: the weekly real-token guard summed across every Standard grant that carries
 * one, each scaled by its own seats; the mode is the highest guard's (per-plan overrides and the
 * global config unchanged). Undefined when no grant has a guard or all are off.
 */
export function capacityCostCeiling(
  capacity: PlanCapacity,
  config: PlanSettingsConfig & { cachedTokenWeight: number; planCostGuard: CostGuardMode; planCostGuardByPlan?: Partial<Record<StandardPlan, CostGuardMode>>; holidayBoost?: HolidayBoostConfig | null },
  now: number = Date.now(),
): { limitRealTokens: number; mode: CostGuardMode; plan: string } | undefined {
  const grants = capacityGrants(capacity)
    .filter((grant) => !isFastPlan(grant.tier))
    .sort((a, b) => planRank(b.tier) - planRank(a.tier));
  let limitRealTokens = 0;
  let mode: CostGuardMode | undefined;
  let plan: string | undefined;
  for (const grant of grants) {
    const grantConfig = withSeats(config, grant.seats);
    const ceiling = planCostCeiling(grant.tier, grantConfig, now);
    if (ceiling === undefined) continue;
    limitRealTokens += ceiling.limitRealTokens;
    if (mode === undefined) {
      mode = ceiling.mode;
      plan = ceiling.plan;
    }
  }
  if (mode === undefined || limitRealTokens <= 0) return undefined;
  return { limitRealTokens, mode, plan: plan! };
}

/**
 * ENG-751: the Ultra Fast weekly counter as the account reads it this week. Before the Ultra
 * Fast entry shipped, a Fast-only account's usage was counted under the Standard DeepSeek id; for
 * the transition week (an account with no Standard capacity) that counted usage is added, so no
 * existing Fast account's weekly counter resets at deploy.
 */
export function ultrafastCounted(capacity: PlanCapacity, counted: Readonly<Record<string, number>>): number {
  const own = counted[ULTRAFAST_MODEL] ?? 0;
  if (hasStandardCapacity(capacity)) return own;
  return own + (counted[DEEPSEEK_MODEL] ?? 0);
}

/** One model's meter count under the account's capacity (the Ultra Fast entry merges its transition-week legacy count). */
export function capacityCounted(capacity: PlanCapacity, modelId: string, counted: Readonly<Record<string, number>>): number {
  return modelId === ULTRAFAST_MODEL ? ultrafastCounted(capacity, counted) : (counted[modelId] ?? 0);
}

/**
 * The models that spend the plan's one weekly budget (ENG-281), in the order copy lists them.
 * Kimi K3.1 is not one of them (ENG-310, 6 Dec 2026): it has its own weekly allowance on its
 * own meter, and its use never counts against the budget. The one source for every budget
 * surface: planBudget's rates, planBudgetUsed, planBudgetMeter, planModelRates.
 */
export const BUDGET_MODELS = ["deepseek", "hy4", "glm"] as const;
export type BudgetModelKey = (typeof BUDGET_MODELS)[number];

/**
 * What one real token of each budget model costs in the week's shared budget, DeepSeek 1 (ENG-281).
 * The ratios are the plans' own costs per token, rounded in the customer's favour, so any mix
 * of models spends the same money and the plan's margin holds whatever is picked. Exact
 * fractions, shown as 0.667x and 3.33x (rateDisplay).
 */
export const PLAN_MODEL_RATES: Readonly<Record<BudgetModelKey, number>> = {
  deepseek: 1,
  hy4: 2 / 3,
  glm: 10 / 3,
};

/**
 * Budget units per counted token (ENG-428): the week's drawn budget is kept as whole units, so
 * the rates' exact fractions (Hy4 2/3, GLM 10/3) stay integers in the table.
 */
export const BUDGET_UNITS = 1000;

/** A rate as the copy shows it: 0.667, 3.33, 1 (three significant figures). */
export function rateDisplay(rate: number): number {
  return Number(rate.toPrecision(3));
}

/** A rate as the copy writes it: "0.667x", "3.33x", "1x". */
export function rateText(rate: number): string {
  return `${rateDisplay(rate)}x`;
}

/** Whether a plan model key spends the shared budget (false for Kimi, ENG-310). */
export function isBudgetModelKey(key: string): key is BudgetModelKey {
  return (BUDGET_MODELS as readonly string[]).includes(key);
}

/**
 * Whether a plan's weekly budget is shared by more than one model. True on Starter/Plus/Max and
 * the team tiers; false on a one-model plan (Lite, ENG-454, and the DeepSeek-only Fast line),
 * where "from the shared budget" would be wrong and the single allowance is the whole plan.
 */
export function planSharesBudget(plan: Plan): boolean {
  if (isTeamTier(plan)) return true;
  return PLAN_MODELS[plan].filter(isBudgetModelKey).length > 1;
}

/** Whether a model id spends the shared budget (DeepSeek, Hy4, GLM); Kimi and anything else don't. */
export function isBudgetModel(modelId: string): boolean {
  const id = canonicalModelId(modelId);
  return BUDGET_MODELS.some((key) => PLAN_MODEL_KEYS[key] === id);
}

/**
 * The shared budget's rate for a model id (DeepSeek 1, Hy4 2/3, GLM 10/3), with the id it is
 * keyed by; undefined for Kimi and anything else (ENG-310).
 */
export function budgetRate(modelId: string | undefined): { model: string; rate: number } | undefined {
  if (modelId !== undefined) modelId = canonicalModelId(modelId);
  const key = BUDGET_MODELS.find((candidate) => PLAN_MODEL_KEYS[candidate] === modelId);
  return key === undefined ? undefined : { model: PLAN_MODEL_KEYS[key], rate: PLAN_MODEL_RATES[key] };
}

/**
 * The model whose budget rate a request draws at (ENG-428): the model the person
 * asked for when it is a budget model (a GLM request served by DeepSeek's fallback still draws
 * GLM's 10/3), else DeepSeek when the DeepSeek fallback served a non-budget request (a Kimi
 * request whose own meter was used up draws 1), else undefined (Kimi served by Kimi, the GPT-6
 * bonus: no budget draw).
 */
export function budgetAsker(askedModelId: string, servedModelId: string): string | undefined {
  if (isBudgetModel(askedModelId)) return askedModelId;
  return servedModelId === DEEPSEEK_MODEL ? DEEPSEEK_MODEL : undefined;
}

/**
 * A plan's weekly budget in real tokens: its own planBudget setting (ENG-334), the one number
 * DeepSeek, Hy4 and GLM spend from. A Fast plan has no budget setting: its DeepSeek allowance is
 * its whole weekly cap.
 */
function planBudgetRawRealTokens(plan: Plan, config: PlanLimitsConfig): number {
  // A team tier's shared weekly budget is its real DeepSeek allowance (ENG-189); Kimi is its own
  // allowance on top (ENG-310).
  if (isTeamTier(plan)) return (config.teamTiers ?? TEAM_TIER_DEFAULTS)[plan].realDeepseekTokens;
  if (isFastPlan(plan)) return config[`planTokens.${plan}.deepseek` as keyof PlanSettingsConfig];
  return config[`planBudget.${plan}` as keyof PlanSettingsConfig];
}

export function planBudgetRealTokens(plan: Plan, config: PlanLimitsConfig, now: number = Date.now()): number {
  return planBudgetRawRealTokens(plan, config) * paidBoostMultiplier(config, now);
}

/** A plan's weekly budget in budget units (counted, what is enforced) and the rates that spend it (budget models only). */
export function planBudget(plan: Plan, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): { realUnits: number; countedUnits: number; rates: Readonly<Record<BudgetModelKey, number>> } {
  // With an upgrade extra, the week's budget is the base plan's plus the pro-rated share of the
  // difference, never the target plan's whole budget (ENG-416).
  const raw = extra === undefined ? planBudgetRawRealTokens(plan, config) : extra.baseBudgetRealTokens + extra.budgetRealTokens;
  const realUnits = raw * paidBoostMultiplier(config, now);
  return { realUnits, countedUnits: countedLimit(realUnits, config.cachedTokenWeight), rates: PLAN_MODEL_RATES };
}

/**
 * This week's use of the budget, in budget units: the week's drawn units when it has any (ENG-428,
 * each request at the rate of the model the person asked for), else this week's counted tokens
 * per model at their rates (a week from before budget_usage shipped, or one with no draw yet).
 * Kimi never counts (ENG-310).
 */
export function planBudgetUsed(plan: Plan, counted: Readonly<Record<string, number>>, config: PlanLimitsConfig, drawn?: number): number {
  if (drawn !== undefined) return drawn / BUDGET_UNITS;
  return BUDGET_MODELS.reduce((total, key) => total + (counted[PLAN_MODEL_KEYS[key]] ?? 0) * PLAN_MODEL_RATES[key], 0);
}

/**
 * The budget a reservation enforces (account-object.ts ReserveMeter): its size in counted units,
 * and the rate each budget model on the plan spends (never Kimi, ENG-310). The per-model meters
 * stay as the safety net.
 */
export function planBudgetMeter(plan: Plan, config: PlanLimitsConfig, extra?: PlanExtra, now: number = Date.now()): { units: number; rates: Readonly<Record<string, number>> } {
  return {
    units: planBudget(plan, config, extra, now).countedUnits,
    rates: Object.fromEntries(PLAN_MODELS[plan].filter(isBudgetModelKey).map((key) => [PLAN_MODEL_KEYS[key], PLAN_MODEL_RATES[key]])),
  };
}

/** A plan's budget models and their rates, for model cards and the calculator ("DeepSeek 1x, Hy4 0.667x, GLM 3.33x"). Kimi is left out (ENG-310). */
export function planModelRates(plan: Plan): Array<{ model: string; rate: number }> {
  return PLAN_MODELS[plan].filter(isBudgetModelKey).map((key) => ({ model: PLAN_MODEL_KEYS[key], rate: PLAN_MODEL_RATES[key] }));
}

/** The model a plan serves when a client names none of its models (Claude Code's own names): DeepSeek on every plan. */
export function planDefaultModel(_plan: Plan): string {
  return DEEPSEEK_MODEL;
}

/**
 * The next plan that includes `modelId` with more than `plan` gives, for the upgrade line;
 * undefined at the top of its line. Standard and Fast plans are separate product lines: a
 * standard account is never told to upgrade to a Fast plan, and a Fast account only ever sees
 * the bigger Fast plans.
 */
export function upgradeFor(plan: Plan, modelId: string, config: PlanLimitsConfig, now: number = Date.now()): { plan: Plan; limit: PlanModelLimit } | undefined {
  const mine = planLimitFor(plan, modelId, config, undefined, now)?.realTokens ?? 0;
  for (const next of upgradesAfter(plan)) {
    const limit = planLimitFor(next, modelId, config, undefined, now);
    if (limit && limit.realTokens > mine) return { plan: next, limit };
  }
  return undefined;
}

/**
 * The plans above `plan` on its own line, in ascending order. A team tier's line is the team
 * tiers alone (ENG-189): team -> team_plus -> team_max -> nothing, never a Standard or Fast plan.
 */
function upgradesAfter(plan: Plan): readonly Plan[] {
  if (isTeamTier(plan)) return TEAM_TIERS.slice(TEAM_TIERS.indexOf(plan) + 1);
  const line: readonly Plan[] = isFastPlan(plan) ? FAST_PLANS : STANDARD_PLANS;
  return line.slice(line.indexOf(plan) + 1);
}

/** The plans above `plan` on its own line, for the account page's upgrade list. */
export function plansAfter(plan: Plan): readonly Plan[] {
  return upgradesAfter(plan);
}

/** The name users see: "Kimi K3.1" and "DeepSeek V4.1 Flash 1214", without the catalogue's suffixes. */
export function displayName(model: Pick<FreeModel, "id" | "name">): string {
  if (model.id === DEEPSEEK_MODEL) return "DeepSeek V4.1 Flash 1214";
  if (model.id === ULTRAFAST_MODEL) return "DeepSeek V4.1 Flash Ultra Fast";
  if (model.id === PLAN_MODEL_KEYS.kimi) return "Kimi K3.1";
  return model.name;
}

/** The Fast plans' monthly prices, for their short name ("Fast $60"). */
const FAST_PLAN_PRICES: Readonly<Record<FastPlan, number>> = { fast20: 20, fast60: 60, fast129: 129, fast500: 500 };

/** "Lite", "Starter", "Plus", "Max", "Fast $20", "Fast $60", "Fast $129", "Fast $500", "Team", "Team Plus", "Team Max". */
export function planName(plan: Plan): string {
  if (isTeamTier(plan)) return teamTierName(plan);
  if (plan === "lite") return "Lite";
  if (plan === "starter") return "Starter";
  if (plan === "plus") return "Plus";
  if (plan === "max") return "Max";
  return `Fast $${FAST_PLAN_PRICES[plan]}`;
}

/**
 * Tokens as plan copy writes them: "~62M", "~1.5M", "~450M", "~96K". Rounded to at most one
 * decimal; the tilde says it's an estimate at the plan mix.
 */
export function approxTokens(tokens: number): string {
  const whole = Math.max(0, Math.round(tokens));
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (whole >= size) {
      const value = whole / size;
      const shown = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
      return `~${shown}${unit}`;
    }
  }
  return `~${whole}`;
}

/**
 * Tokens as the allowance copy writes them: "62M", "1.5M", "450M", "1B". No tilde, floored to
 * one decimal, so it never shows more than the plan gives.
 */
export function allowanceTokens(tokens: number): string {
  const whole = Math.max(0, Math.floor(tokens));
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (whole >= size) {
      const tenths = Math.floor((whole * 10) / size);
      return `${tenths % 10 === 0 ? tenths / 10 : (tenths / 10).toFixed(1)}${unit}`;
    }
  }
  return String(whole);
}

// ─── Cost math ───────────────────────────────────────────────────────────────

/** Weeks in an average month. */
export const WEEKS_PER_MONTH = 52 / 12;

/** USD per million real tokens at the plan mix, at `prices` (USD per million tokens). */
export function usdPerMillionReal(prices: Prices): number {
  return PLAN_MIX.cached * prices.cached + PLAN_MIX.fresh * prices.input + PLAN_MIX.output * prices.output;
}

/** One line of a plan's cost: a model fully used for a week, and for an average month. */
export interface PlanCostLine {
  model: string;
  realTokens: number;
  usdPerMillionReal: number;
  usdPerWeek: number;
  usdPerMonth: number;
}

/**
 * What a fully used plan costs us, per model and in total, at the given USD per million real
 * tokens per model (a measured cost, or `usdPerMillionReal(creditPrices(model))`).
 */
export function planCost(plan: PaidPlan, config: PlanSettingsConfig & { cachedTokenWeight: number }, perMillion: (modelId: string) => number): { lines: PlanCostLine[]; usdPerWeek: number; usdPerMonth: number } {
  const lines = planLimits(plan, config).map((limit) => {
    const rate = perMillion(limit.model);
    const usdPerWeek = (limit.realTokens / 1_000_000) * rate;
    return { model: limit.model, realTokens: limit.realTokens, usdPerMillionReal: rate, usdPerWeek, usdPerMonth: usdPerWeek * WEEKS_PER_MONTH };
  });
  const usdPerWeek = lines.reduce((sum, line) => sum + line.usdPerWeek, 0);
  return { lines, usdPerWeek, usdPerMonth: usdPerWeek * WEEKS_PER_MONTH };
}

// ─── The weekly real-token guard (ENG-317) ───────────────────────────────────

/**
 * The upstreams each plan model is served by in production (ENG-317). The admin margin view
 * prices a plan's DeepSeek cap at the dearest of these, so a cheaper route never makes the
 * reported cost too low.
 */
export const PLAN_LIVE_ROUTES: Readonly<Record<BudgetModelKey | "kimi", readonly Provider[]>> = {
  deepseek: ["luminal", "openrelay", "deepinfra"],
  hy4: ["deepinfra"],
  glm: ["deepinfra"],
  kimi: ["openrelay", "deepinfra"],
};

/**
 * One plan model's dearest live upstream (ENG-317): its provider and USD per million real tokens
 * at the plan mix. A model with no live route listed falls back to its own credit prices.
 */
export function worstLiveRoute(key: BudgetModelKey | "kimi", config: PlanSettingsConfig & { cachedTokenWeight: number }): { provider: Provider; usdPerMillionReal: number } {
  const model = modelById(PLAN_MODEL_KEYS[key])!;
  const routes = PLAN_LIVE_ROUTES[key];
  let worst: { provider: Provider; usdPerMillionReal: number } | undefined;
  for (const upstream of upstreamsOf(model)) {
    if (!routes.includes(upstream.provider)) continue;
    const usd = usdPerMillionReal(upstream.billedPrices ?? upstream.creditPrices ?? model.prices);
    if (!worst || usd > worst.usdPerMillionReal) worst = { provider: upstream.provider, usdPerMillionReal: usd };
  }
  return worst ?? { provider: model.provider, usdPerMillionReal: usdPerMillionReal(creditPrices(model)) };
}

/**
 * The guard a standard plan's requests are held to (ENG-317): its fixed weekly real-token cap and
 * the mode. Undefined for the Fast line, the Free plan, a plan with no positive cap, or "off".
 * The cap is a real-token count, so it is the same for every cache profile and upstream.
 */
export function planCostCeiling(plan: Plan, config: PlanSettingsConfig & { planCostGuard: CostGuardMode; planCostGuardByPlan?: Partial<Record<StandardPlan, CostGuardMode>>; holidayBoost?: HolidayBoostConfig | null }, now: number = Date.now()): { limitRealTokens: number; mode: CostGuardMode; plan: string } | undefined {
  if (!(STANDARD_PLANS as readonly string[]).includes(plan)) return undefined;
  const raw = config[`planCost.${plan}` as PlanCostKey] as number | undefined;
  if (raw === undefined || raw <= 0) return undefined;
  const limitRealTokens = raw * paidBoostMultiplier(config, now);
  // ENG-631: a plan's own mode wins (e.g. Lite "enforce" while the rest stay "observe"); with no
  // entry the global mode applies, so an empty map is exactly today's behaviour.
  const mode = config.planCostGuardByPlan?.[plan as StandardPlan] ?? config.planCostGuard;
  if (mode === "off") return undefined;
  return { limitRealTokens, mode, plan };
}

/**
 * The refusal for a plan whose week reached its real-token cap (ENG-317, ENG-512). The message
 * names the cap in real tokens, like /usage, so a heavy-cache user can tell why a bar with room
 * is refusing; `model` and `realLimit` let planRefusalResponse carry the top-up offer and the
 * plan_cap email. The token numbers are untouched: this is the plan's own week.
 */
/**
 * ENG-993 follow-up: the customer-facing wording is on hold until Sina OKs the ENG-993 copy
 * (Joe's v2/v3; Ash hold 22 Dec 16:05 SGT). Back to the previous live message, with no
 * dl.new/caching#ceiling link until that page has the section. The real-token numbers and the
 * costGuard fields in /v1/usage are unchanged.
 */
/**
 * The refusal for a plan whose week reached its real-token cap (ENG-317): the previous live
 * message (ENG-993 wording and the ceiling link wait on Sina's OK, then ship in the next PR).
 */
export function costRefusal(
  plan: PaidPlan,
  config: PlanSettingsConfig & { planCostGuard: CostGuardMode; planCostGuardByPlan?: Partial<Record<StandardPlan, CostGuardMode>>; holidayBoost?: HolidayBoostConfig | null },
  now: number,
): { status: 402; code: "plan_limit"; message: string; details: Record<string, unknown> } {
  const resetsAt = new Date(weekEnd(now)).toISOString();
  const realLimit = planCostCeiling(plan, config, now)?.limitRealTokens ?? ((config[`planCost.${plan}` as PlanCostKey] as number | undefined) ?? 0) * paidBoostMultiplier(config, now);
  return {
    status: 402,
    code: "plan_limit",
    message: `You've used this week's ${approxTokens(realLimit)} DeepSeek tokens on ${planName(plan)}. Resets Mon 00:00 UTC (in ${timeLeft(now, weekEnd(now))}).`,
    details: { plan, model: DEEPSEEK_MODEL, reason: "cost", realLimit, resetsAt, retryAfterSeconds: Math.max(1, Math.ceil((weekEnd(now) - now) / 1000)) },
  };
}

/**
 * What a plan's DeepSeek cap costs us a week at the dearest live route (ENG-317), for the admin
 * margin view only: the cap in real tokens at the plan mix's USD per million real tokens. Never
 * the gate: the gate counts real tokens.
 */
export function planCostAtWorstRoute(
  plan: PaidPlan,
  config: PlanSettingsConfig & { cachedTokenWeight: number; holidayBoost?: HolidayBoostConfig | null },
  now: number = Date.now(),
): { capRealTokens: number; provider: Provider; usdPerMillionReal: number; usdPerWeek: number; usdPerMonth: number } {
  const capRealTokens = ((config[`planCost.${plan}` as PlanCostKey] as number | undefined) ?? 0) * paidBoostMultiplier(config, now);
  const route = worstLiveRoute("deepseek", config);
  const usdPerWeek = (capRealTokens / 1_000_000) * route.usdPerMillionReal;
  return { capRealTokens, provider: route.provider, usdPerMillionReal: route.usdPerMillionReal, usdPerWeek, usdPerMonth: usdPerWeek * WEEKS_PER_MONTH };
}
