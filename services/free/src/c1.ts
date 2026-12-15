/**
 * Experiment C1: the low-cache warning email (c1_low_cache), a 50/50 account holdout. The arm is
 * a pure function of the account number, so it is the same on every run and after a restart:
 * sha256("c1:" + accountId), first byte even = email, odd = control. Nothing is stored to
 * remember it; the funnel's c1_assigned row records it for reporting.
 *
 * Plans assume 95.5% of prompt tokens are cached. A cache-light user's weekly budget runs out
 * days early and nothing tells them why; this email does, partway through the week, while they
 * can still change how they work. Who qualifies (Amos measured it, Sina approved it on 15 Dec
 * 13:04; this replaces the flat "under 90% over the week" rule):
 *
 *   - at some 10-request boundary from request 30 on (requests 11-20 with 21-30, then 21-30 with
 *     31-40, and so on), the two adjacent windows of 10 are BOTH under 80% cached
 *     (C1_MAX_CACHE_SHARE). Every boundary already passed is tested, not only the latest 20: a
 *     busy account can make 50+ requests in 10 minutes, and a cold stretch followed by warm
 *     requests must still count (Amos, 15 Dec 13:4x). The week-to-date share is not the test:
 *     requests 1-10 are cold for everyone (good cachers reach about 70% by request 5 and 85% by
 *     request 10), and good and bad weeks only separate around requests 15-20 (good 95-97%, bad
 *     71-80% over their last 10). A 90% bar on the week also flags 35% of good weeks; this rule
 *     emails 74% of real bad weeks and only 1.4% of good ones, catching 54% of bad weeks (Amos,
 *     15 Dec, 368 user-weeks with 20+ requests).
 *   - at least 30 requests this week (C1_MIN_REQUESTS): below that the first pair is the opening
 *     20, which are cold for everyone. There is no real-token floor: a 1M one would cut the catch
 *     rate from 54% to 28% (Amos).
 *   - usage on 2 or more different UTC days (one bad session doesn't count)
 *   - at least 2 whole UTC days left in the week, so it runs Monday to Friday only
 *   - Free and Starter plans only: Plus and Max are in the ENG-514 no-cap test until 11 Jan
 *
 * The candidate query (directory-object.ts lowCacheCandidates) checks the rest: active, has an
 * email, not unsubscribed, not an admin or internal service account, no C1 email in 4 weeks and
 * never assigned before. It returns the week's totals (the email's {cache} and {x}) and the last
 * blocks; lowCacheWindowsDue is the one place the rule above is applied.
 */

import { PLAN_MIX, countedFactor, planBudget, planBudgetUsed, type PlanExtra, type PlanLimitsConfig, type PlanTier } from "./plans.js";
import { freePlanCountedLimitFor, type FreePlanSettingsConfig } from "./free-plan.js";

/** The account's arm: sha256("c1:" + accountId), first byte even = email, odd = control. */
export type LowCacheVariant = "email" | "control";

/**
 * ENG-665 (Amos 15 Dec, Sina 15 Dec 13:04): the warning fires early, when two adjacent windows
 * of 10 requests at a 10-request boundary are BOTH under this cache share (the rule is applied
 * to every boundary from request 30 on; see lowCacheWindowsDue). 90% would also flag 35% of good
 * weeks; 80% flags 1.4% of them and 74% of real bad ones.
 */
export const C1_MAX_CACHE_SHARE = 0.8;

/** The guide the warning email and the cap copy point at (Joe's page, dl.new/caching). */
export const CACHING_GUIDE_URL = "https://dl.new/caching";
/** Requests this week before the rule judges at all: the first 20 are cold for everyone. */
export const C1_MIN_REQUESTS = 30;
/** Requests in each of the windows the rule judges: blocks of 10 aligned from the week's first request. */
export const C1_MIN_WINDOW_REQUESTS = 10;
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

/** One 10-request window of the week's sequence: prompt tokens, and the ones served from the cache. */
export interface LowCacheWindow {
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
  /** Requests this week (C1_MIN_REQUESTS). */
  requests: number;
  /**
   * Every 10-request block of the week in order: entry 0 is requests 1-10, entry 1 is 11-20, and
   * so on. A block short of 10 requests is a zero-token placeholder.
   */
  windows: readonly LowCacheWindow[];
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
 * The plan-independent rule (Amos 15 Dec, Sina 15 Dec 13:04; every boundary from 16 Dec 13:4x),
 * the one place it is applied: the week has 30+ requests, usage on 2+ UTC days, 2+ whole UTC days
 * left, and at SOME 10-request boundary from request 30 on — windows (11-20, 21-30), (21-30,
 * 31-40), (31-40, 41-50), ... — both adjacent windows of 10 are under C1_MAX_CACHE_SHARE cached.
 * The newest two windows alone are not enough: a cold stretch followed by warm requests would
 * hide it. A window with no prompt tokens (an incomplete block, or none at all) has no share to
 * judge, so it is not under the line.
 */
export function lowCacheWindowsDue(input: { requests: number; windows: readonly LowCacheWindow[]; days: number; daysLeft: number }): boolean {
  if (input.requests < C1_MIN_REQUESTS) return false;
  if (input.days < C1_MIN_DAYS) return false;
  if (input.daysLeft < C1_MIN_DAYS_LEFT) return false;
  if (input.windows.length < 3) return false;
  const under = (window: LowCacheWindow): boolean => window.promptTokens > 0 && window.cachedTokens / window.promptTokens < C1_MAX_CACHE_SHARE;
  // Entry i is requests 10i+1..10i+10; the pair (i-1, i) ends the boundary at request 10(i+1),
  // so the first pair judged is (1, 2) = boundary at request 30.
  for (let i = 2; i < input.windows.length; i++) {
    if (under(input.windows[i - 1]!) && under(input.windows[i]!)) return true;
  }
  return false;
}

/**
 * Starter: the plan-independent rule, and a shared budget to measure against (a paid week that
 * has been cache-light at a 10-request boundary burns it faster than planned, whichever model it
 * is spent on).
 */
export function lowCacheDue(input: { usage: LowCacheUsage; budgetCounted: number; daysLeft: number }): boolean {
  if (!lowCacheWindowsDue({ requests: input.usage.requests, windows: input.usage.windows, days: input.usage.days, daysLeft: input.daysLeft })) return false;
  return input.budgetCounted > 0;
}

/**
 * Free: the same rule, and only for an account with a Free model it can actually use.
 */
export function lowCacheFreeDue(usage: LowCacheUsage, config: LowCacheBudgetConfig, daysLeft: number): boolean {
  if (!lowCacheWindowsDue({ ...usage, daysLeft })) return false;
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
