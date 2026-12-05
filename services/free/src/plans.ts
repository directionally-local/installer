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
 * The real-token numbers are runtime settings (`planTokens.<plan>.<model>`), so they change
 * without a deploy; the counted limits follow from them and the live `cachedTokenWeight`.
 *
 * GPT-6 is in no plan. Paying accounts may get GPT-6.1 Sol as a launch bonus (gpt6-bonus.ts).
 */

import { DEEPSEEK_MODEL, modelById, type FreeModel } from "./models.js";
import type { Prices } from "./config.js";

/** The standard plans. */
export const STANDARD_PLANS = ["starter", "plus", "max"] as const;
/**
 * The Fast plans (ENG-274): DeepSeek only, served by the Fireworks Ultra-fast route, with a hard
 * weekly real-token cap and no overage. Same endpoint and model id as every other plan; the plan
 * is what selects the upstream (app.ts routeServing), never a client flag.
 */
export const FAST_PLANS = ["fast20", "fast60", "fast129"] as const;
export const PAID_PLANS = [...STANDARD_PLANS, ...FAST_PLANS] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];
export type StandardPlan = (typeof STANDARD_PLANS)[number];
export type FastPlan = (typeof FAST_PLANS)[number];
/** An account's plan: one of the paid plans, or "none" (not paying). */
export type PlanTier = PaidPlan | "none";

export function isPaidPlan(value: unknown): value is PaidPlan {
  return typeof value === "string" && (PAID_PLANS as readonly string[]).includes(value);
}

export function isFastPlan(value: unknown): value is FastPlan {
  return typeof value === "string" && (FAST_PLANS as readonly string[]).includes(value);
}

/** The models a plan can include, by their short setting name. */
export const PLAN_MODEL_KEYS = {
  deepseek: DEEPSEEK_MODEL,
  kimi: "moonshotai/kimi-k3.1-pro",
  hy4: "tencent/hy4-flash",
  glm: "z-ai/glm-5.3-flash",
  minimax: "minimax/minimax-m3.1-flash",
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
  "planTokens.starter.deepseek": number;
  "planTokens.starter.hy4": number;
  "planTokens.starter.glm": number;
  "planTokens.starter.minimax": number;
  "planTokens.plus.deepseek": number;
  "planTokens.plus.kimi": number;
  "planTokens.plus.hy4": number;
  "planTokens.plus.glm": number;
  "planTokens.plus.minimax": number;
  "planTokens.max.deepseek": number;
  "planTokens.max.kimi": number;
  "planTokens.max.hy4": number;
  "planTokens.max.glm": number;
  "planTokens.max.minimax": number;
  /** The Fast plans' weekly DeepSeek cap, real tokens: what is enforced (counted) follows the mix. */
  "planTokens.fast20.deepseek": number;
  "planTokens.fast60.deepseek": number;
  "planTokens.fast129.deepseek": number;
};

/**
 * The owner's numbers (25 Nov 2026), real tokens a week at the plan mix. Every standard plan
 * carries its own weekly cap per model; the Fast plans are DeepSeek only.
 *
 * Hy4 Flash, GLM 5.3 Flash and MiniMax M3.1 Flash (ENG-286) are priced so each cap costs about
 * what the plan's DeepSeek allowance does, so a person who uses them instead of DeepSeek keeps
 * the same blended cost to us.
 */
export const PLAN_DEFAULTS: PlanSettingsConfig = {
  "planTokens.starter.deepseek": 62_000_000,
  // ENG-286: 100M / 20M / 30M at the same blended cost as the 62M DeepSeek cap.
  "planTokens.starter.hy4": 100_000_000,
  "planTokens.starter.glm": 20_000_000,
  "planTokens.starter.minimax": 30_000_000,
  "planTokens.plus.deepseek": 150_000_000,
  "planTokens.plus.kimi": 1_500_000,
  // ENG-286: 450M / 90M / 150M.
  "planTokens.plus.hy4": 450_000_000,
  "planTokens.plus.glm": 90_000_000,
  "planTokens.plus.minimax": 150_000_000,
  "planTokens.max.deepseek": 450_000_000,
  "planTokens.max.kimi": 4_000_000,
  // ENG-286: 1.5B / 300M / 500M.
  "planTokens.max.hy4": 1_500_000_000,
  "planTokens.max.glm": 300_000_000,
  "planTokens.max.minimax": 500_000_000,
  // Fast plans (ENG-274): real tokens a week on DeepSeek at the plan mix. The caps cost
  // $17.68 / $53.05 / $114.95 a month at Fireworks list prices (~11–12% margin at $20/$60/$129).
  "planTokens.fast20.deepseek": 40_000_000,
  "planTokens.fast60.deepseek": 120_000_000,
  "planTokens.fast129.deepseek": 260_000_000,
};

/** Every plan setting name, with its env var. */
export const PLAN_SETTING_ENV: Readonly<Record<keyof PlanSettingsConfig, string>> = {
  "planTokens.starter.deepseek": "PLAN_TOKENS_STARTER_DEEPSEEK",
  "planTokens.starter.hy4": "PLAN_TOKENS_STARTER_HY4",
  "planTokens.starter.glm": "PLAN_TOKENS_STARTER_GLM",
  "planTokens.starter.minimax": "PLAN_TOKENS_STARTER_MINIMAX",
  "planTokens.plus.deepseek": "PLAN_TOKENS_PLUS_DEEPSEEK",
  "planTokens.plus.kimi": "PLAN_TOKENS_PLUS_KIMI",
  "planTokens.plus.hy4": "PLAN_TOKENS_PLUS_HY4",
  "planTokens.plus.glm": "PLAN_TOKENS_PLUS_GLM",
  "planTokens.plus.minimax": "PLAN_TOKENS_PLUS_MINIMAX",
  "planTokens.max.deepseek": "PLAN_TOKENS_MAX_DEEPSEEK",
  "planTokens.max.kimi": "PLAN_TOKENS_MAX_KIMI",
  "planTokens.max.hy4": "PLAN_TOKENS_MAX_HY4",
  "planTokens.max.glm": "PLAN_TOKENS_MAX_GLM",
  "planTokens.max.minimax": "PLAN_TOKENS_MAX_MINIMAX",
  "planTokens.fast20.deepseek": "PLAN_TOKENS_FAST20_DEEPSEEK",
  "planTokens.fast60.deepseek": "PLAN_TOKENS_FAST60_DEEPSEEK",
  "planTokens.fast129.deepseek": "PLAN_TOKENS_FAST129_DEEPSEEK",
};

/** The models of each plan, in the order they're shown (the default model first). */
const PLAN_MODELS: Readonly<Record<PaidPlan, readonly PlanModelKey[]>> = {
  // ENG-286: every standard plan now carries the three launch models, each on its own cap.
  starter: ["deepseek", "hy4", "glm", "minimax"],
  plus: ["deepseek", "kimi", "hy4", "glm", "minimax"],
  max: ["deepseek", "kimi", "hy4", "glm", "minimax"],
  // Fast plans are DeepSeek only: Kimi is a standard-plan perk.
  fast20: ["deepseek"],
  fast60: ["deepseek"],
  fast129: ["deepseek"],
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

/** A plan's models and their limits, the default model first. A model set to 0 tokens is left out. */
export function planLimits(plan: PaidPlan, config: PlanSettingsConfig & { cachedTokenWeight: number }): PlanModelLimit[] {
  return PLAN_MODELS[plan]
    .map((key) => {
      const model = modelById(PLAN_MODEL_KEYS[key])!;
      const realTokens = config[`planTokens.${plan}.${key}` as keyof PlanSettingsConfig];
      return { model: model.id, name: displayName(model), realTokens, countedTokens: countedLimit(realTokens, config.cachedTokenWeight) };
    })
    .filter((limit) => limit.realTokens > 0);
}

/** One model's limit on a plan, or undefined when the plan doesn't include it. */
export function planLimitFor(plan: PaidPlan, modelId: string, config: PlanSettingsConfig & { cachedTokenWeight: number }): PlanModelLimit | undefined {
  return planLimits(plan, config).find((limit) => limit.model === modelId);
}

/** The model a plan serves when a client names none of its models (Claude Code's own names): DeepSeek on every plan. */
export function planDefaultModel(_plan: PaidPlan): string {
  return DEEPSEEK_MODEL;
}

/**
 * The next plan that includes `modelId` with more than `plan` gives, for the upgrade line;
 * undefined at the top of its line. Standard and Fast plans are separate product lines: a
 * standard account is never told to upgrade to a Fast plan, and a Fast account only ever sees
 * the bigger Fast plans.
 */
export function upgradeFor(plan: PaidPlan, modelId: string, config: PlanSettingsConfig & { cachedTokenWeight: number }): { plan: PaidPlan; limit: PlanModelLimit } | undefined {
  const mine = planLimitFor(plan, modelId, config)?.realTokens ?? 0;
  for (const next of upgradesAfter(plan)) {
    const limit = planLimitFor(next, modelId, config);
    if (limit && limit.realTokens > mine) return { plan: next, limit };
  }
  return undefined;
}

/** The plans above `plan` on its own line (standard or Fast), in ascending order. */
function upgradesAfter(plan: PaidPlan): readonly PaidPlan[] {
  const line: readonly PaidPlan[] = isFastPlan(plan) ? FAST_PLANS : STANDARD_PLANS;
  return line.slice(line.indexOf(plan) + 1);
}

/** The plans above `plan` on its own line, for the account page's upgrade list. */
export function plansAfter(plan: PaidPlan): readonly PaidPlan[] {
  return upgradesAfter(plan);
}

/** The name users see: "Kimi K3.1" and "DeepSeek V4.1 Flash", without the catalogue's suffixes. */
export function displayName(model: Pick<FreeModel, "id" | "name">): string {
  if (model.id === DEEPSEEK_MODEL) return "DeepSeek V4.1 Flash";
  if (model.id === PLAN_MODEL_KEYS.kimi) return "Kimi K3.1";
  return model.name;
}

/** "Starter", "Plus", "Max", "Fast $20", "Fast $60", "Fast $129". */
export function planName(plan: PaidPlan): string {
  if (plan === "starter") return "Starter";
  if (plan === "plus") return "Plus";
  if (plan === "max") return "Max";
  return `Fast $${plan === "fast20" ? 20 : plan === "fast60" ? 60 : 129}`;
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
