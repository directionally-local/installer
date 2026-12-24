/**
 * What dl.new's pages show of the paid plans (CONTRACT.md "Part B"): the public plan catalogue
 * (plan cards, Checkout line items, the welcome email) and one account's usage this week (the
 * dashboard's bars, tiles, per-day chart and by-tool table). Pure functions over what
 * AccountObject.planState / meters and DirectoryObject.gpt6BonusStatus return.
 */

import type { PlanState } from "./account-object.js";
import { BONUS_FULLY_CLAIMED, BONUS_LABEL, BONUS_LINE, type BonusView, type Gpt6BonusSettingsConfig, BONUS_ENDS_AT } from "./gpt6-bonus.js";
import type { MeterSnapshot } from "./plan-meter.js";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL } from "./models.js";
import { deepseekCapStateView, deepseekTestExemptCounted, type DeepseekTestEffective } from "./deepseek-test.js";
import { FAST_PLANS_ON_SALE, STANDARD_PLANS, PLAN_MIX, PLAN_MIX_LABEL, PLAN_MODEL_KEYS, PLAN_MODEL_RATES, BUDGET_MODELS, allowanceTokens, approxTokens, capacityBudgetMeter, capacityGrants, capacityLimits, countedFactor, holidayBoostAt, isBudgetModel, isFastPlan, isLitePlan, planBudget, planBudgetUsed, planCostCeiling, planSharesBudget, planLimits, planName, rateDisplay, rateText, standardPlanOf, withSeats, type HolidayBoostConfig, type PaidPlan, type PlanExtra, type PlanModelKey, type PlanSettingsConfig, type PlanTier, type StandardPlan } from "./plans.js";
import type { CostGuardMode } from "./config.js";
import { isoDay, weekEnd } from "./week.js";

type Config = PlanSettingsConfig & Gpt6BonusSettingsConfig & { cachedTokenWeight: number; paidPlans: boolean; planCostGuard?: CostGuardMode; planCostGuardByPlan?: Partial<Record<StandardPlan, CostGuardMode>>; planBudgetOn?: boolean; holidayBoost?: HolidayBoostConfig | null };

/** How the numbers are converted, for "how we get ~62M" and the real-to-counted line. */
export function mixView(cachedTokenWeight: number) {
  return { cached: PLAN_MIX.cached, fresh: PLAN_MIX.fresh, output: PLAN_MIX.output, label: PLAN_MIX_LABEL, cachedTokenWeight, countedFactor: countedFactor(cachedTokenWeight) };
}

/** The bonus for the plan page (no account): on, its copy, and whether new subscribers still get it. */
export function bonusOffer(config: Config, fullyClaimed: boolean, now: number) {
  const endsAt = Math.min(config.gpt6BonusEndsAt ?? BONUS_ENDS_AT, BONUS_ENDS_AT);
  const enabled = config.gpt6Bonus && now < endsAt;
  return {
    enabled,
    label: BONUS_LABEL,
    line: BONUS_LINE,
    weeklyUsd: config.gpt6BonusWeeklyUsd,
    fullyClaimed: enabled && fullyClaimed,
    /** The plan page's line when fully claimed. */
    fullyClaimedText: BONUS_FULLY_CLAIMED,
    endsAt: new Date(endsAt).toISOString(),
  };
}

/**
 * The plan catalogue: each plan's models with their weekly limits, real tokens (what users see,
 * "62M (95.5% caching applied)") and counted (what is enforced). `text` is the line a plan card,
 * a Checkout line item or the welcome email shows per model, as dl.new/pricing writes it: on a
 * standard plan the budget models (DeepSeek, Hy4, GLM) share one weekly budget, so each says its
 * cap comes "from the shared budget" ("up to 300M a week from the shared budget"); Kimi K3.1 says
 * its own weekly allowance, on top of the budget (ENG-310). `budget.rates` lists the budget
 * models only.
 */
function modelText(plan: PaidPlan, limit: { model: string; name: string; realTokens: number }): string {
  // A one-model plan (the Fast line, and Lite, ENG-454) keeps its single figure: there is nothing
  // else to share a budget with, so "from the shared budget" would read wrong.
  if (isFastPlan(plan) || isLitePlan(plan)) return `${limit.name} ${approxTokens(limit.realTokens)}/week (${PLAN_MIX_LABEL})`;
  if (!isBudgetModel(limit.model)) return `${limit.name}: ${allowanceTokens(limit.realTokens)} a week on top (${PLAN_MIX_LABEL})`;
  return `${limit.name}: up to ${allowanceTokens(limit.realTokens)} a week from the shared budget (${PLAN_MIX_LABEL})`;
}

export function planCatalog(config: Config, bonus: { fullyClaimed: boolean }, now: number) {
  const entry = (plan: PaidPlan) => {
    const budget = planBudget(plan, config, undefined, now);
    const limits = planLimits(plan, config, undefined, now);
    // Rates only for the budget models this plan actually includes: Lite (ENG-454) and the Fast
    // line are DeepSeek only, so listing Hy4/GLM rates there would advertise models it doesn't serve.
    const rates = Object.fromEntries(
      Object.entries(budget.rates)
        .filter(([key]) => limits.some((limit) => limit.model === PLAN_MODEL_KEYS[key as PlanModelKey]))
        .map(([key, rate]) => [key, rateDisplay(rate)]),
    );
    return {
      id: plan,
      name: planName(plan),
      /** The one weekly budget DeepSeek, Hy4 and GLM share (ENG-281): real tokens, and what one token of each spends from it (no Kimi, ENG-310). Rates are display-rounded (ENG-334). */
      budget: { ...budget, rates },
      models: limits.map((limit) => ({
        model: limit.model,
        name: limit.name,
        realTokensPerWeek: limit.realTokens,
        countedTokensPerWeek: limit.countedTokens,
        // The model's line as dl.new/pricing writes it. The budget models share one weekly budget
        // (ENG-315), so their cap reads "from the shared budget"; Kimi K3.1 is its own weekly
        // allowance on top of the budget (ENG-310). The Fast line (DeepSeek only) keeps its single figure.
        text: modelText(plan, limit),
      })),
    };
  };
  const boost = holidayBoostAt(config, now);
  return {
    plans: STANDARD_PLANS.map(entry),
    // The Fast line (ENG-274), a separate set of cards behind the site's toggle.
    fastPlans: FAST_PLANS_ON_SALE.map(entry),
    mix: mixView(config.cachedTokenWeight),
    resets: "Mon 00:00 UTC",
    bonus: bonusOffer(config, bonus.fullyClaimed, now),
    ...(boost ? { holidayBoost: { multiplier: boost.multiplier, endsAt: new Date(boost.endsAt).toISOString() } } : {}),
  };
}

function pct(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/**
 * ENG-985: the shared-budget rates of the account's Standard grants, keyed by model id, as the
 * catalogue's `budget.rates` write them ("1x", "0.667x", "3.33x"): only the budget models a
 * Standard grant actually includes (DeepSeek on every Standard plan; Hy4/GLM, and DeepSeek 1214 on
 * new plans, where included). `{}` when the account has no Standard grant (Fast-only, Lite, Free):
 * there is no shared budget to label. Same derivation as planCatalog's `budget.rates`, per grant.
 */
export function planBudgetRates(state: Pick<PlanState, "tier" | "seats" | "kept" | "plans">, config: Config): Record<string, string> {
  const rates: Record<string, string> = {};
  for (const grant of capacityGrants(state)) {
    // ENG-993 (Ash review): a one-model plan never shares a budget (Lite, the Fast line), so it
    // sends no rates: a rate would label its only model "shared budget" on dl usage.
    if (isFastPlan(grant.tier) || !planSharesBudget(grant.tier)) continue;
    const included = new Set(planLimits(grant.tier, withSeats(config, grant.seats)).map((limit) => limit.model));
    for (const key of BUDGET_MODELS) {
      const model = PLAN_MODEL_KEYS[key];
      if (included.has(model)) rates[model] = rateText(PLAN_MODEL_RATES[key]);
    }
  }
  return rates;
}

/**
 * One account's usage this week. Each plan model gets its bar: counted used against the counted
 * limit, and the same as real tokens at the plan mix (`usedAtPlanMix` of `realLimit`), plus the
 * person's own caching rate. Models used outside the plan (free usage before it, GLM) are listed
 * without a limit.
 */
export function planUsageView(input: {
  state: PlanState;
  meters: MeterSnapshot;
  config: Config;
  bonus: { granted: boolean; fullyClaimed: boolean };
  /** The DeepSeek top-up packs still spendable (ENG-366), from AccountObject.packsActive. */
  packs?: ReadonlyArray<{ tokens: number; used: number; left: number; expiresAt: number }>;
  /** ENG-514: the effective uncapped state, when the test applies to this account. */
  deepseekTest?: DeepseekTestEffective;
  /** ENG-882: a trial or trialing plan is shown instead of the shared budget. */
  trial?: boolean;
  /** ENG-882: the shared budget is off for this account (planBudgetOn false, or planStackedUntil). */
  budgetOn?: boolean;
  /** ENG-1119: false when reading an earlier week from history (the exemption and test state are this week's only). */
  currentWeek?: boolean;
  now: number;
}) {
  const { state, meters, now } = input;
  // ENG-745/ENG-753: each grant's allowances scale with its own seats (capacityLimits does it).
  const config = input.config;
  const plan: PlanTier = state.tier;
  // ENG-751/ENG-753: every plan's models across the account's grants (one bar per model, summed).
  // ENG-985: an account whose plan is only kept (the active one is Fast or none) still gets its
  // kept Standard grant's bars: capacityLimits reads grants, so `tier: none` was dropping them.
  const limits = capacityLimits(state, config, state.extra, now);
  const rowOf = (model: string) => meters.models.find((row) => row.model === model);
  // ENG-751 transition week: a Fast-only account's earlier usage was counted under the Standard
  // DeepSeek id; it is shown on the Ultra Fast bar too (and its own row is left out).
  const legacyMerged = standardPlanOf(state) === undefined && limits.some((limit) => limit.model === ULTRAFAST_MODEL);
  // ENG-689: grants and top-up packs pay requests the plan meter never sees; their separate
  // display-only meters are merged into the totals, days, tools and model usage below, never
  // into countedUsed or any limit (the bars and cap math stay plan-only).
  const topup = meters.topup ?? { models: [], days: [], tools: [] };
  const topupRowOf = (model: string) => topup.models.find((row) => row.model === model);
  // ENG-1119: while the test serves this account uncapped, the DeepSeek bar reads the week's
  // real tokens used; once capped (the guard latched, the test ended, or it is not active yet),
  // the bar is the enforced counted meter: the shadow counted usage less the week's exempt
  // uncapped usage (account-object.ts #reserveOnMeter subtracts the same number). Real tokens
  // stay a label only.
  const uncapped = input.currentWeek !== false && input.deepseekTest?.uncapped === true;
  const exemptCounted = input.currentWeek === false ? 0 : Math.max(0, state.deepseekTestCounted ?? 0);
  const modelView = (model: string, name: string, limit?: { realTokens: number; countedTokens: number }) => {
    const row = rowOf(model);
    // Only a Fast-only account's earlier DeepSeek count belongs to the Ultra Fast bar (a mixed
    // account's Standard DeepSeek row is its own meter and must never be added in).
    const legacy = legacyMerged && model === ULTRAFAST_MODEL ? rowOf(DEEPSEEK_MODEL) : undefined;
    const topupRow = topupRowOf(model);
    // The plan's bar leaves out what a free trial used this week (trials.ts): it never counts against the plan.
    const planReal = (row?.prompt ?? 0) + (row?.output ?? 0) + (legacy?.prompt ?? 0) + (legacy?.output ?? 0);
    const testAccount = uncapped && model === DEEPSEEK_MODEL;
    const exempt = !testAccount && model === DEEPSEEK_MODEL ? exemptCounted : 0;
    const counted = testAccount
      ? Math.max(0, planReal * countedFactor(config.cachedTokenWeight))
      : Math.max(0, (row?.counted ?? 0) + (legacy?.counted ?? 0) - (limit ? (row?.trialCounted ?? 0) : 0) - exempt);
    // Display fields include what grants and top-up packs paid (ENG-689); the bar stays plan-only.
    const cached = (row?.cached ?? 0) + (legacy?.cached ?? 0) + (topupRow?.cached ?? 0);
    const prompt = (row?.prompt ?? 0) + (legacy?.prompt ?? 0) + (topupRow?.prompt ?? 0);
    const output = (row?.output ?? 0) + (legacy?.output ?? 0) + (topupRow?.output ?? 0);
    // ENG-993: the weekly real-token guard (ENG-317) on the standard plans' DeepSeek row: the cap
    // in real DeepSeek tokens, this week's real tokens and cache share (the numbers the guard
    // counts and its refusal names), the mode and whether the week has reached the cap. Same
    // fields as the dashboard bar's `costGuard` (planLimitsView), plus `cacheShare` (0..1, null
    // with no prompt tokens). Absent on a plan with no guard (Free, Fast, team) and while the test
    // serves the account uncapped; present once capped, including Plus/Max test accounts.
    const guardCeiling = !uncapped && model === DEEPSEEK_MODEL && state.tier !== "none"
      ? planCostCeiling(state.tier, { ...config, planCostGuard: config.planCostGuard ?? "off" }, now)
      : undefined;
    const costGuard = guardCeiling
      ? { limitRealTokens: guardCeiling.limitRealTokens, usedRealTokens: state.costTokensUsed, cacheShare: state.cacheShare ?? null, mode: guardCeiling.mode, binds: state.costTokensUsed >= guardCeiling.limitRealTokens }
      : undefined;
    return {
      model,
      name,
      ...(costGuard ? { costGuard } : {}),
      realLimit: limit?.realTokens ?? null,
      countedLimit: limit?.countedTokens ?? null,
      countedUsed: Math.round(counted),
      /** The bar: counted used as real tokens at the plan mix ("19.6M of ~62M"). */
      usedAtPlanMix: testAccount ? Math.round(planReal) : limit && limit.countedTokens > 0 ? Math.round((counted / limit.countedTokens) * limit.realTokens) : null,
      usedShare: limit && limit.countedTokens > 0 ? Math.min(1, counted / limit.countedTokens) : null,
      realTokens: prompt + output,
      cachedInput: cached,
      freshInput: prompt - cached,
      output,
      /** This person's caching on the model ("at your caching rate (95.7%)"). */
      cachingPct: pct(cached, prompt),
      requests: (row?.requests ?? 0) + (legacy?.requests ?? 0) + (topupRow?.requests ?? 0),
      failovers: (row?.failovers ?? 0) + (legacy?.failovers ?? 0) + (topupRow?.failovers ?? 0),
    };
  };
  const models = limits.map((limit) => modelView(limit.model, limit.name, limit));
  for (const row of meters.models) {
    if (legacyMerged && row.model === DEEPSEEK_MODEL) continue;
    if (!limits.some((limit) => limit.model === row.model) && row.model !== "gpt-6.1-sol") models.push(modelView(row.model, row.model));
  }
  for (const row of topup.models) {
    if (!limits.some((limit) => limit.model === row.model) && !meters.models.some((entry) => entry.model === row.model) && row.model !== "gpt-6.1-sol") {
      models.push(modelView(row.model, row.model));
    }
  }
  const allRows = [...meters.models, ...topup.models];
  const sum = (pick: (row: MeterSnapshot["models"][number]) => number) => allRows.reduce((total, row) => total + pick(row), 0);
  const cachedInput = sum((row) => row.cached);
  const promptTokens = sum((row) => row.prompt);
  const output = sum((row) => row.output);
  const counted = sum((row) => row.counted);
  const real = promptTokens + output;
  const weekly = config.gpt6BonusWeeklyUsd;
  const bonusEnabled = config.gpt6Bonus && now < Math.min(config.gpt6BonusEndsAt ?? BONUS_ENDS_AT, BONUS_ENDS_AT);
  const bonus: BonusView = {
    // Lite is DeepSeek only (ENG-454): no GPT-6 launch bonus, and no line advertising one.
    enabled: bonusEnabled && plan !== "none" && !isLitePlan(plan),
    label: BONUS_LABEL,
    line: BONUS_LINE,
    granted: input.bonus.granted,
    fullyClaimed: input.bonus.fullyClaimed,
    weeklyUsd: weekly,
    spentUsd: Math.round(meters.bonusUsd * 100) / 100,
    leftUsd: Math.max(0, Math.round((weekly - meters.bonusUsd) * 100) / 100),
    endsAt: new Date(Math.min(config.gpt6BonusEndsAt ?? BONUS_ENDS_AT, BONUS_ENDS_AT)).toISOString(),
  };
  return {
    plan,
    /**
     * ENG-753: every plan the account holds now (one per active/past_due subscription plus any
     * kept plan), so /usage can list "2 × Plus" or "Plus + Ultra Fast $60" beside the summed bars.
     */
    plans: capacityGrants(state).map((grant) => ({
      plan: grant.tier,
      name: planName(grant.tier),
      seats: grant.seats,
      ...(grant.kept ? { kept: true, until: grant.until !== undefined ? new Date(grant.until).toISOString() : null } : {}),
    })),
    plansEnforced: config.paidPlans,
    fallback: state.fallback,
    weekStart: new Date(meters.weekStart).toISOString(),
    resetsAt: new Date(weekEnd(now)).toISOString(),
    mix: mixView(config.cachedTokenWeight),
    /** ENG-985: what each budget model counts at in the shared budget ("1x", "0.667x", "3.33x"), keyed by model id; {} without a Standard plan. */
    budgetRates: planBudgetRates(state, config),
    models,
    /**
     * ENG-993: this week's real-token guard (ENG-317) on the account's active standard plan, for
     * `dl usage`: `{ plan, limitRealTokens, usedRealTokens, cacheShare, mode, binds }`, or null when
     * no guard applies (Free, Fast, team, or while the test serves the account uncapped). `cacheShare` is cached prompt ÷
     * prompt over the week (0..1, null with no prompt tokens); `binds` once real tokens reach the
     * cap. The same numbers as each DeepSeek row's `costGuard`.
     */
    costGuard: (() => {
      const ceiling = plan !== "none" && !uncapped ? planCostCeiling(plan, { ...config, planCostGuard: config.planCostGuard ?? "off" }, now) : undefined;
      if (!ceiling) return null;
      return { plan, limitRealTokens: ceiling.limitRealTokens, usedRealTokens: state.costTokensUsed, cacheShare: state.cacheShare ?? null, mode: ceiling.mode, binds: state.costTokensUsed >= ceiling.limitRealTokens };
    })(),
    totals: {
      realTokens: real,
      countedTokens: counted,
      cachedInput,
      /** What the cached input counted as (cachedTokenWeight each). */
      cachedCountedAs: Math.ceil(cachedInput * config.cachedTokenWeight),
      freshInput: promptTokens - cachedInput,
      output,
      cachingPct: pct(cachedInput, promptTokens),
      /** Real tokens per counted token ("1 counted = 15.6 real"). */
      realToCounted: counted > 0 ? Math.round((real / counted) * 10) / 10 : null,
      requests: sum((row) => row.requests),
      failovers: sum((row) => row.failovers),
    },
    days: meters.days.map((day) => {
      const topupDay = topup.days.find((entry) => entry.day === day.day);
      const byModel: Record<string, number> = { ...day.byModel };
      for (const [model, counted] of Object.entries(topupDay?.byModel ?? {})) byModel[model] = (byModel[model] ?? 0) + counted;
      return {
        date: isoDay(day.day),
        counted: day.counted + (topupDay?.counted ?? 0),
        real: day.real + (topupDay?.real ?? 0),
        byModel,
      };
    }),
    tools: (() => {
      const merged = new Map<string, { tool: string; counted: number; real: number; requests: number }>();
      for (const tool of [...meters.tools, ...topup.tools]) {
        const existing = merged.get(tool.tool);
        if (existing) {
          existing.counted += tool.counted;
          existing.real += tool.real;
          existing.requests += tool.requests;
        } else {
          merged.set(tool.tool, { ...tool });
        }
      }
      return [...merged.values()].sort((a, b) => b.counted - a.counted);
    })(),
    /**
     * The DeepSeek top-up packs still spendable (ENG-366): each one's left in real tokens at the
     * plan mix (what a person reads) and counted (what is enforced), and when it expires. Oldest
     * expiry first, the order they are drawn in.
     */
    packs: (input.packs ?? []).map((pack) => ({
      remainingCountedTokens: pack.left,
      remainingRealTokens: Math.round(pack.left / countedFactor(config.cachedTokenWeight)),
      expiresAt: new Date(pack.expiresAt).toISOString(),
    })),
    /** This week's pro-rata upgrade extra (ENG-416), or null: the bigger plan's share unlocked. */
    planExtra: planExtraView(state.extra),
    /** ENG-514: the effective uncapped state while the test applies, else null. */
    deepseekCapState: deepseekCapStateView(input.deepseekTest, now),
    /** ENG-882: the shared weekly budget for this week, or null when there is none to show. */
    budget: planBudgetUsageView({ state, config, trial: input.trial === true, uncapped, budgetOn: input.budgetOn ?? (config.planBudgetOn !== false), currentWeek: input.currentWeek, now }),
    bonus,
  };
}

/** The week's pro-rata upgrade extra as the account pages show it, or null. */
export function planExtraView(extra: PlanExtra | undefined) {
  if (!extra) return null;
  return {
    basePlan: extra.baseTier,
    plan: extra.targetTier,
    fraction: extra.fraction,
    budgetRealTokens: Math.round(extra.budgetRealTokens),
    models: Object.fromEntries(Object.entries(extra.modelRealTokens).map(([model, realTokens]) => [model, Math.round(realTokens)])),
  };
}

/**
 * `/web/account` `limits[]` and `/web/usage` `models[].limit` (CONTRACT.md part A): one entry per
 * model of the plan, the bar's data. `state` is "warning" from 80%, "used_up" at the limit.
 */
export function planLimitsView(input: { state: PlanState; meters: MeterSnapshot; config: Config; deepseekTest?: DeepseekTestEffective; now: number }) {
  const { state, meters, now } = input;
  if (state.tier === "none") return null;
  // ENG-745/ENG-753: capacityLimits scales each grant by its own seats and sums per model.
  const config = input.config;
  const resetsAt = new Date(weekEnd(now)).toISOString();
  const uncapped = input.deepseekTest?.uncapped === true;
  const exemptCounted = uncapped ? 0 : Math.max(0, state.deepseekTestCounted ?? 0);
  return capacityLimits(state, config, state.extra, now).map((limit) => {
    const row = meters.models.find((entry) => entry.model === limit.model);
    const legacy = limit.model === ULTRAFAST_MODEL && standardPlanOf(state) === undefined ? meters.models.find((entry) => entry.model === DEEPSEEK_MODEL) : undefined;
    const realUsed = (row?.prompt ?? 0) + (row?.output ?? 0) + (legacy?.prompt ?? 0) + (legacy?.output ?? 0);
    const testAccount = uncapped && limit.model === DEEPSEEK_MODEL;
    const exempt = !testAccount && limit.model === DEEPSEEK_MODEL ? exemptCounted : 0;
    const countedUsed = testAccount
      ? Math.max(0, Math.round(realUsed * countedFactor(config.cachedTokenWeight)))
      : Math.max(0, (row?.counted ?? 0) + (legacy?.counted ?? 0) - (row?.trialCounted ?? 0) - exempt);
    const percent = limit.countedTokens > 0 ? Math.min(100, Math.floor((countedUsed / limit.countedTokens) * 100)) : 100;
    // ENG-512: the ENG-317 real-token guard's week, next to the bar, so /usage can say why a bar
    // with room is refusing. `binds` is true once the week's real tokens reach the guard's cap.
    const ceiling = limit.model === DEEPSEEK_MODEL && state.tier !== "none"
      ? planCostCeiling(state.tier, { ...config, planCostGuard: config.planCostGuard ?? "off" }, now)
      : undefined;
    const costGuard = ceiling && !uncapped
      ? { limitRealTokens: ceiling.limitRealTokens, usedRealTokens: state.costTokensUsed, mode: ceiling.mode, binds: state.costTokensUsed >= ceiling.limitRealTokens }
      : null;
    return {
      model: limit.model,
      name: limit.name,
      tokensPerWeek: limit.realTokens,
      countedTokensPerWeek: limit.countedTokens,
      countedUsed,
      /** Real tokens processed (prompt with cached, plus output). */
      realUsed,
      /** The bar in real tokens at the plan mix: "19.6M of ~62M". */
      usedAtPlanMix: testAccount ? Math.round(realUsed) : limit.countedTokens > 0 ? Math.round((countedUsed / limit.countedTokens) * limit.realTokens) : 0,
      cachingShare: row && row.prompt > 0 ? Math.round((row.cached / row.prompt) * 1000) / 1000 : null,
      percent,
      costGuard,
      resetsAt,
      state: countedUsed >= limit.countedTokens ? ("used_up" as const) : countedUsed >= limit.countedTokens * 0.8 ? ("warning" as const) : ("ok" as const),
    };
  });
}

/**
 * ENG-444: the shared weekly budget as `/web/account`'s `budget` sends it, so /usage displays the
 * service's number instead of re-deriving it from `limits` (Σ countedUsed × rate). Computed by the
 * same two functions the request path enforces with: planBudgetUsed for this week's use (the
 * drawn budget_usage units when the week has any, else the counted tokens per budget model at
 * their rates) and capacityBudgetMeter for the cap (planBudgetMeter across the account's
 * Standard grants: seats, extra copies and the pro-rata upgrade extra included; the same number
 * as planBudgetMeter for a single plan).
 *
 * `usedUnits` and `limitUnits` are whole budget units (counted-equivalent: the refusal's
 * budgetUsedUnits / budgetLimitUnits); `usedShare` is usedUnits / limitUnits capped at 1 (the
 * page floors it to a percentage); `spent` is those used units as real tokens at the plan mix
 * (round(usedUnits / countedFactor), the usedReal budgetRefusal prints).
 *
 * Null when there is no shared budget to show: no paid plan, a one-model plan (Lite: its single
 * DeepSeek allowance is its own meter, `planSharesBudget` false), a trial or a trialing plan
 * (their own meter is on the page), the shared budget turned off (planBudgetOn false, or the
 * per-account stacked caps, ENG-331), or a Fast-only account (its single DeepSeek allowance is
 * its own meter, not a shared budget). ENG-1119: while the test serves this account uncapped
 * the budget bar reads the week's real tokens used (plus the other budget models' counted draw);
 * while capped the exempt uncapped units are subtracted from the enforced counted budget.
 */
export function planBudgetView(input: {
  state: PlanState;
  config: Config;
  /** A trial's meter is on the page instead of the plan's budget (a trial, or a plan still trialing). */
  trial?: boolean;
  /** ENG-1119: the test serves this account uncapped right now (real-token bar); while capped the exempt uncapped units are subtracted. */
  uncapped?: boolean;
  /** The shared budget is off for this account (planBudgetOn false, or planStackedUntil, ENG-331). */
  budgetOn?: boolean;
  /** ENG-1119: false when reading an earlier week from history (the exemption and test state are this week's only). */
  currentWeek?: boolean;
  now?: number;
}): { usedUnits: number; limitUnits: number; usedShare: number | null; spent: number } | null {
  const { state, config } = input;
  const now = input.now ?? Date.now();
  if (input.budgetOn === false || input.trial === true) return null;
  const plan = standardPlanOf(state);
  if (plan === undefined) return null;
  // ENG-882: a one-model plan (Lite) is not a shared budget; every endpoint showing `budget` agrees.
  if (!planSharesBudget(plan)) return null;
  const meter = capacityBudgetMeter(state, config, state.extra, now);
  if (meter === undefined || meter.units <= 0) return null;
  const factor = countedFactor(config.cachedTokenWeight);
  // ENG-1119: while the test serves the account uncapped the budget bar reads the week's real
  // tokens used (plus the other budget models' counted draw). Once capped, the enforced counted
  // budget is the week's draw less the exempt uncapped units (plan-route.ts decide() does the same).
  const uncappedBar = input.uncapped === true;
  const exemptUnits = uncappedBar || input.currentWeek === false ? 0 : deepseekTestExemptCounted(state.deepseekTestBudgetUnits ?? 0);
  const usedUnits = uncappedBar
    ? Math.round((state.costTokensUsed ?? 0) * factor + BUDGET_MODELS.reduce((total, key) => {
        const model = PLAN_MODEL_KEYS[key];
        return model === DEEPSEEK_MODEL ? total : total + (state.counted?.[model] ?? 0) * PLAN_MODEL_RATES[key];
      }, 0))
    : Math.max(0, Math.round(planBudgetUsed(plan, state.counted ?? {}, config, state.budgetDrawnUnits) - exemptUnits));
  return {
    usedUnits,
    limitUnits: meter.units,
    usedShare: Math.min(1, usedUnits / meter.units),
    spent: Math.round(usedUnits / factor),
  };
}

/**
 * ENG-882: the shared weekly budget as /v1/usage, /web/usage and /admin/account show it: the
 * planBudgetView fields plus `left` (real tokens at the plan mix left this week, never negative:
 * round(max(0, limitUnits - usedUnits) / countedFactor), the same currency as `spent`, because the
 * CLI prints it directly as real tokens) and `sharePct` (usedShare as a percentage floored to one
 * decimal, capped at 100). Null under the same guards as planBudgetView; ENG-1119: while the
 * test serves the account uncapped it reads the week's real tokens used; while capped the exempt
 * uncapped units are subtracted from the enforced counted budget.
 */
export function planBudgetUsageView(input: {
  state: PlanState;
  config: Config;
  trial?: boolean;
  uncapped?: boolean;
  budgetOn?: boolean;
  currentWeek?: boolean;
  now?: number;
}): { usedUnits: number; limitUnits: number; left: number; sharePct: number; usedShare: number; spent: number } | null {
  const base = planBudgetView({ state: input.state, config: input.config, trial: input.trial, uncapped: input.uncapped, budgetOn: input.budgetOn, currentWeek: input.currentWeek, now: input.now });
  if (base === null) return null;
  const usedShare = base.usedShare ?? 0;
  return {
    ...base,
    usedShare,
    left: Math.round(Math.max(0, base.limitUnits - base.usedUnits) / countedFactor(input.config.cachedTokenWeight)),
    sharePct: Math.min(100, Math.floor(1000 * usedShare) / 10),
  };
}

/** `/web/account` `gpt6Bonus` (CONTRACT.md): the account's bonus this week, or null without it. */
export function bonusAccountView(input: { state: PlanState; meters: MeterSnapshot; config: Config; granted: boolean; now: number }) {
  const { config, now } = input;
  const endsAt = Math.min(config.gpt6BonusEndsAt ?? BONUS_ENDS_AT, BONUS_ENDS_AT);
  if (!config.gpt6Bonus || now >= endsAt || input.state.tier === "none" || isLitePlan(input.state.tier) || !input.granted) return null;
  const used = Math.round(input.meters.bonusUsd * 100) / 100;
  return {
    usdPerWeek: config.gpt6BonusWeeklyUsd,
    usedUsd: used,
    leftUsd: Math.max(0, Math.round((config.gpt6BonusWeeklyUsd - input.meters.bonusUsd) * 100) / 100),
    resetsAt: new Date(weekEnd(now)).toISOString(),
    until: "2027-01-31",
    label: BONUS_LABEL,
    line: BONUS_LINE,
  };
}
