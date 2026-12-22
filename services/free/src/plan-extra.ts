/**
 * The week's pro-rata upgrade extra (ENG-416): when an account moves up a plan within a billing
 * period, it unlocks only the share of the bigger plan's extra weekly allowance that the rest of
 * the billing period covers. The extra is week-scoped: it resets with the weekly plan budget on
 * Monday 00:00 UTC and never carries over.
 *
 * The base plan (the plan before the first upgrade this week) and the fraction are fixed at that
 * first upgrade; a later upgrade in the same week only moves the target, so two upgrades never
 * exceed the target plan's allowance. A replayed webhook is idempotent: the tier only changes
 * once, and the row's base and fraction never move.
 *
 * The row is `plan_extra(week_start, base_tier, fraction, target_tier)`. The extra itself is
 * computed from the live plan settings (plans.ts) at read time, so a runtime setting change is
 * reflected without a migration.
 */

import { isFastPlan, isPaidPlan, planBudgetRealTokens, planLimitFor, planLimits, type HolidayBoostConfig, type PaidPlan, type Plan, type PlanExtra, type PlanSettingsConfig, type PlanTier } from "./plans.js";
import { isUpgrade } from "./plan-prices.js";
import { WEEK_MS, weekStart } from "./week.js";

/** What the plan-extra functions need of `ctx.storage.sql`. */
export interface PlanExtraSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

/** The week's upgrade row as stored. */
export interface PlanExtraRow {
  week_start: number;
  base_tier: string;
  fraction: number;
  target_tier: string;
  /** ENG-753: the subscription that upgraded (null on rows from before several subscriptions existed). */
  subscription_id: string | null;
}

export const PLAN_EXTRA_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS plan_extra (
     week_start      INTEGER PRIMARY KEY,
     base_tier       TEXT NOT NULL,
     fraction        REAL NOT NULL,
     target_tier     TEXT NOT NULL,
     subscription_id TEXT
   )`,
];

/** A share clamped to 0..1. */
function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** This week's upgrade row, or undefined when the account didn't upgrade this week. */
export function readPlanExtra(sql: PlanExtraSql, now: number): PlanExtraRow | undefined {
  return sql.exec<PlanExtraRow>("SELECT week_start, base_tier, fraction, target_tier, subscription_id FROM plan_extra WHERE week_start = ?", weekStart(now)).toArray()[0];
}

/**
 * Records an upgrade within the billing period. The first upgrade this week fixes the base plan
 * and the fraction; a later upgrade only moves the target (never down, so a replayed older event
 * can't lower it). A new subscription (no plan before), a downgrade, or a move between the
 * standard and Fast lines records nothing: the account gets the plan's whole allowance.
 */
export function recordPlanUpgrade(sql: PlanExtraSql, input: { from: PlanTier | undefined; to: PaidPlan; now: number; periodEnd: number | null | undefined; subscriptionId?: string }): void {
  const { from, to, now } = input;
  if (from === undefined || !isPaidPlan(from) || from === to) return;
  if (isFastPlan(from) !== isFastPlan(to)) return;
  if (!isUpgrade(from, to)) return;
  const week = weekStart(now);
  // Days left in the billing period over a week, capped at a full week. No period end: a full week.
  const fraction = input.periodEnd === null || input.periodEnd === undefined ? 1 : clamp01((input.periodEnd - now) / WEEK_MS);
  const existing = sql.exec<{ base_tier: string; fraction: number; target_tier: string; subscription_id: string | null }>("SELECT base_tier, fraction, target_tier, subscription_id FROM plan_extra WHERE week_start = ?", week).toArray()[0];
  if (existing) {
    // The base and fraction are fixed at the first upgrade this week; a later upgrade only moves
    // the target, and a replay of an older event never lowers it. ENG-753: the upgraded
    // subscription is recorded too, so the extra applies to its grant only.
    const target = isPaidPlan(existing.target_tier) ? existing.target_tier : to;
    if (isUpgrade(target, to)) sql.exec("UPDATE plan_extra SET target_tier = ?, subscription_id = COALESCE(?, subscription_id) WHERE week_start = ?", to, input.subscriptionId ?? null, week);
    return;
  }
  sql.exec("INSERT INTO plan_extra (week_start, base_tier, fraction, target_tier, subscription_id) VALUES (?, ?, ?, ?, ?)", week, from, fraction, to, input.subscriptionId ?? null);
}

/**
 * This week's extra for `plan`, from the stored row and the live settings: the share of the
 * difference between `plan` and the week's base plan that the billing period's remaining days
 * cover. Undefined when there is no row, the base is the same plan, the two are on different
 * product lines, or the row's target isn't the current plan (an upgrade followed by a downgrade
 * in the same week: the account gets its current plan's own full allowance, not a share of a
 * bigger plan's).
 */
export function planExtraFor(row: PlanExtraRow | undefined, plan: Plan, config: PlanSettingsConfig & { cachedTokenWeight: number; holidayBoost?: HolidayBoostConfig | null }): PlanExtra | undefined {
  // Only an individual plan upgrade gets an extra (ENG-416): a team tier never builds one (ENG-189).
  if (!isPaidPlan(plan)) return undefined;
  if (!row) return undefined;
  const base = isPaidPlan(row.base_tier) ? row.base_tier : undefined;
  if (base === undefined || base === plan) return undefined;
  if (isFastPlan(base) !== isFastPlan(plan)) return undefined;
  // The row is this week's upgrade to its target: once the account is on another plan (a
  // downgrade in the same week), the extra no longer applies and the plan's own allowance is it.
  if (!isPaidPlan(row.target_tier) || row.target_tier !== plan) return undefined;
  const fraction = clamp01(row.fraction);
  if (fraction <= 0) return undefined;
  const plain = { ...config, holidayBoost: null };
  const baseBudgetRealTokens = planBudgetRealTokens(base, plain);
  const budgetRealTokens = Math.max(0, planBudgetRealTokens(plan, plain) - baseBudgetRealTokens) * fraction;
  const baseModelRealTokens: Record<string, number> = {};
  const modelRealTokens: Record<string, number> = {};
  for (const limit of planLimits(plan, plain)) {
    const baseReal = planLimitFor(base, limit.model, plain)?.realTokens ?? 0;
    baseModelRealTokens[limit.model] = baseReal;
    const extra = Math.max(0, limit.realTokens - baseReal) * fraction;
    if (extra > 0) modelRealTokens[limit.model] = extra;
  }
  if (budgetRealTokens <= 0 && Object.keys(modelRealTokens).length === 0) return undefined;
  return { baseTier: base, targetTier: plan, ...(row.subscription_id ? { subscriptionId: row.subscription_id } : {}), fraction, baseBudgetRealTokens, budgetRealTokens, baseModelRealTokens, modelRealTokens };
}
