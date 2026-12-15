/**
 * Experiment C1: the low-cache warning email (c1_low_cache), a 50/50 account holdout. The arm is
 * a pure function of the account number, so it is the same on every run and after a restart:
 * sha256("c1:" + accountId), first byte even = email, odd = control. Nothing is stored to
 * remember it; the funnel's c1_assigned row records it for reporting.
 *
 * Plans assume 95.5% of prompt tokens are cached. A cache-light user's weekly budget runs out
 * days early and nothing tells them why; this email does, partway through the week, while they
 * can still change how they work. Who qualifies (Sina, 14 Dec; the eligibility replaces the
 * earlier flat "under 90%" rule):
 *
 *   - the week-to-date cache-miss cost is at least a fifth of the plan's weekly budget, where
 *     cache-miss cost (counted tokens) = promptCounted − promptTokens at the 95.5% plan mix
 *     = prompt × 0.98 × (0.955 − cacheShare). Prompt tokens only: output doesn't depend on cache.
 *     Starter has one shared budget; Free has a cap per model, so each model's miss is measured
 *     against that model's own cap.
 *   - at least 1M real tokens this week (one-off curl/API tests can't cache anyway)
 *   - usage on 2 or more different UTC days (one bad session doesn't count)
 *   - at least 2 whole UTC days left in the week, so it runs Monday to Friday only
 *   - Free and Starter plans only: Plus and Max are in the ENG-514 no-cap test until 11 Jan
 *
 * The candidate query (directory-object.ts lowCacheCandidates) checks the rest: active, has an
 * email, not unsubscribed, not an admin or internal service account, no C1 email in 4 weeks and
 * never assigned before.
 */

import { PLAN_MIX, countedFactor, planBudget, planBudgetUsed, type PlanExtra, type PlanLimitsConfig, type PlanTier } from "./plans.js";
import { freePlanCountedLimitFor, type FreePlanSettingsConfig } from "./free-plan.js";

/** The account's arm: sha256("c1:" + accountId), first byte even = email, odd = control. */
export type LowCacheVariant = "email" | "control";

/** The cache-miss cost that qualifies, as a share of the plan's weekly budget (Sina, 14 Dec). */
export const C1_MIN_CACHE_MISS_SHARE = 0.2;

/**
 * ENG-665 (Sina 15 Dec 10:36, Ash 10:38): the warning fires early, on a cache share below this,
 * once the week has 1M+ real tokens on 2+ UTC days with 2+ UTC days left. The old rule (cache-miss
 * cost >= 20% of the week's budget) only fired near the end of a bad week, which is "you failed".
 */
export const C1_MAX_CACHE_SHARE = 0.9;

/** The guide the warning email and the cap copy point at (Joe's page, dl.new/caching). */
export const CACHING_GUIDE_URL = "https://dl.new/caching";
/** Real tokens (prompt + completion) this week that qualify: one-off API tests can't cache. */
export const C1_MIN_REAL_TOKENS = 1_000_000;
/** Usage on at least this many different UTC days: one bad session doesn't count. */
export const C1_MIN_DAYS = 2;
/** Whole UTC days the week must still have: nothing on the wire (Saturday, Sunday, late Friday). */
export const C1_MIN_DAYS_LEFT = 2;
/** At most one C1 email per account in this many days: 4 weeks, the experiment's length. */
export const C1_COOLDOWN_DAYS = 28;

export async function lowCacheVariant(accountId: number, holdout = true): Promise<LowCacheVariant> {
  // ENG-665: while the warning is Sina's early alarm rather than an experiment there is no control
  // arm, so every account is emailed.
  if (!holdout) return "email";
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`c1:${accountId}`)));
  return bytes[0]! % 2 === 0 ? "email" : "control";
}

/** One model's week to date in the request log. */
export interface LowCacheModelUsage {
  /** The model id the request was served on. */
  model: string;
  promptTokens: number;
  cachedTokens: number;
}

/** One account's week to date, from the request log. */
export interface LowCacheUsage {
  /** Prompt tokens, cached ones included. */
  promptTokens: number;
  /** Of the prompt tokens, the ones served from the cache. */
  cachedTokens: number;
  completionTokens: number;
  /** Different UTC days in the week with at least one request. */
  days: number;
  /** The same prompt and cached tokens by model (Free has a weekly cap per model). */
  models?: readonly LowCacheModelUsage[];
}

/** The week's cache share: cached prompt tokens ÷ prompt tokens; null with no prompt tokens. */
export function cacheShare(promptTokens: number, cachedTokens: number): number | null {
  return promptTokens > 0 ? cachedTokens / promptTokens : null;
}

/** The week's counted prompt tokens: cached input at the live weight, fresh input in full. */
export function promptCounted(promptTokens: number, cachedTokens: number, cachedTokenWeight: number): number {
  return promptTokens - cachedTokens * (1 - cachedTokenWeight);
}

/**
 * What the week's bad caching cost, in counted tokens: the prompt tokens as counted now, minus the
 * same prompt tokens at the 95.5% plan mix. Zero at 95.5% or better cache, so anyone at the plan
 * mix never qualifies. Equals prompt × 0.98 × (0.955 − cacheShare) at the live 0.02 weight.
 */
export function cacheMissCounted(promptTokens: number, cachedTokens: number, cachedTokenWeight: number): number {
  return Math.max(0, promptCounted(promptTokens, cachedTokens, cachedTokenWeight) - promptTokens * countedFactor(cachedTokenWeight));
}

/** How many times faster than the plan mix this week's tokens burn: 1 at 95.5%, about 1.2 at 94%. */
export function burnMultiple(promptTokens: number, cachedTokens: number, cachedTokenWeight: number): number {
  return promptCounted(promptTokens, cachedTokens, cachedTokenWeight) / Math.max(1, promptTokens * countedFactor(cachedTokenWeight));
}

/** The email's {cache}: the share as a whole percent, truncated (95.9% never reads as 96%). */
export function cachePercentText(share: number): string {
  return String(Math.floor(Math.max(0, Math.min(1, share)) * 100));
}

/** The email's {x}: the burn multiple to 1 decimal ("1.2"). */
export function burnText(multiple: number): string {
  return multiple.toFixed(1);
}

/** The plans C1 warns about. Plus/Max (and Lite and the Fast line) are left out: see the header. */
export type LowCachePlan = "free" | "starter";

/**
 * The plan C1 measures this account on, or undefined when it is not in scope: Free and Starter
 * only. The paid tier comes first: an account that started on the Free plan and then subscribed
 * keeps its `freePlan` mark (AccountObject never clears it), so the tier, not the mark, decides.
 * A trial account is left out: its one-time allowance is not a weekly budget.
 */
export function lowCachePlan(tier: PlanTier, onTrial: boolean): LowCachePlan | undefined {
  if (onTrial) return undefined;
  if (tier === "starter") return "starter";
  if (tier === "none") return "free";
  return undefined;
}

/** What C1 reads off the plan settings (the live FreeConfig). */
export type LowCacheBudgetConfig = PlanLimitsConfig & FreePlanSettingsConfig;

/**
 * A standard plan's one shared weekly budget and this week's draw, both in counted tokens. The
 * draw is at each model's rate (planBudgetUsed, ENG-428/ENG-334).
 */
export function lowCacheStarterBudget(
  counted: Readonly<Record<string, number>>,
  drawnUnits: number | undefined,
  config: LowCacheBudgetConfig,
  extra?: PlanExtra,
): { budgetCounted: number; usedCounted: number } {
  const budget = planBudget("starter", config, extra);
  return { budgetCounted: budget.countedUnits, usedCounted: planBudgetUsed("starter", counted, config, drawnUnits) };
}

/**
 * The plan-independent conditions: usage on 2+ UTC days, 1M+ real tokens, and a cache share
 * under C1_MAX_CACHE_SHARE (ENG-665: fire early, not at the end of the week).
 */
export function lowCacheUsageDue(usage: LowCacheUsage, daysLeft: number): boolean {
  if (usage.days < C1_MIN_DAYS) return false;
  if (daysLeft < C1_MIN_DAYS_LEFT) return false;
  if (usage.promptTokens + usage.completionTokens < C1_MIN_REAL_TOKENS) return false;
  const share = cacheShare(usage.promptTokens, usage.cachedTokens);
  return share !== null && share < C1_MAX_CACHE_SHARE;
}

/**
 * Starter: since ENG-665 the rule is the cache share alone (a paid week below 90% cached burns the
 * shared budget faster than planned whichever model it is spent on), so it is the same plan-independent
 * test Free's model caps used to refine.
 */
export function lowCacheDue(input: { usage: LowCacheUsage; budgetCounted: number; cachedTokenWeight: number; daysLeft: number }): boolean {
  if (!lowCacheUsageDue(input.usage, input.daysLeft)) return false;
  return input.budgetCounted > 0;
}

/**
 * Free: the same plan-independent rule since ENG-665 (the share, not a per-model cap fraction),
 * and only for an account with a Free model it can actually use.
 */
export function lowCacheFreeDue(usage: LowCacheUsage, config: LowCacheBudgetConfig, daysLeft: number): boolean {
  if (!lowCacheUsageDue(usage, daysLeft)) return false;
  return (usage.models ?? []).some((model) => {
    const cap = freePlanCountedLimitFor(config, model.model);
    return cap !== undefined && cap > 0;
  });
}

/**
 * Free's budget for reporting: the model whose cache-miss cost fills the largest share of its own
 * cap (that is the model that would run out first). undefined when no model was used.
 */
export function lowCacheFreeBudget(usage: LowCacheUsage, config: LowCacheBudgetConfig): { model: string; budgetCounted: number; cacheMiss: number } | undefined {
  let best: { model: string; budgetCounted: number; cacheMiss: number; share: number } | undefined;
  for (const model of usage.models ?? []) {
    const cap = freePlanCountedLimitFor(config, model.model);
    if (cap === undefined || cap <= 0) continue;
    const cacheMiss = cacheMissCounted(model.promptTokens, model.cachedTokens, config.cachedTokenWeight);
    const share = cacheMiss / cap;
    if (best === undefined || share > best.share) best = { model: model.model, budgetCounted: cap, cacheMiss, share };
  }
  return best === undefined ? undefined : { model: best.model, budgetCounted: best.budgetCounted, cacheMiss: best.cacheMiss };
}
