/**
 * One paid-plan request, end to end before it is reserved: which model serves, the meter it is
 * held to, and the notices the answer carries (plan-limits.ts), or the refusal. GPT-6.1 Sol goes
 * through the launch bonus (gpt6-bonus.ts); every other GPT-6 model is in no plan. app.ts `chat`
 * calls this for paying non-admin accounts only.
 */

import type { PlanState, ReserveMeter } from "./account-object.js";
import type { CostGuardMode } from "./config.js";
import { deepseekTestExempt, deepseekTestState } from "./deepseek-test.js";
import { BONUS_MODEL, BONUS_NAME, bonusBlock, bonusRefusalMessage, measuredRunRate, type BonusProjectionInput, type Gpt6BonusSettingsConfig, BONUS_ENDS_AT } from "./gpt6-bonus.js";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL, modelById, type FreeModel } from "./models.js";
import { budgetRefusal, capacityMeterFor, decide, fallbackNotice, limitRefusal, timeLeft, warningFor, type ModelMeter, type PlanDecisionConfig } from "./plan-limits.js";
import { BUDGET_UNITS, PLAN_MODEL_KEYS, capacityBudget, capacityBudgetMeter, capacityCostCeiling, displayName, isLitePlan, planBudgetUsed, type Plan } from "./plans.js";
import { weekEnd } from "./week.js";

/** The models a paid plan's meters are read for on every request. */
export const PLAN_METER_MODELS: readonly string[] = [...Object.values(PLAN_MODEL_KEYS), ULTRAFAST_MODEL];

export type PlanRouteConfig = PlanDecisionConfig & Gpt6BonusSettingsConfig & { gpt6PresendGuard: string; openaiCreditUsd: number; planCostGuard: CostGuardMode } & { deepseekUncappedTest?: boolean };

export interface PlanServe {
  kind: "serve";
  /** The model that serves. */
  model: string;
  /** What its reservation is held to. */
  meter: ReserveMeter;
  /** The plan meter (tokens) for the 80% warning; undefined for the bonus. */
  view: ModelMeter | undefined;
  /** Shown at the start of the answer (and in x-dl-notice). */
  notices: string[];
  /**
   * The notice that the plan serves DeepSeek in place of the model asked for. It rides at the
   * start of the answer like `notices`, but the caller shows it once per session and model
   * instead of on every request: an agent's tool calls send one request each, and the same line
   * before every answer is noise (ENG-504).
   */
  serveNotice?: string;
  /** A fallback model serves in place of the requested one. */
  fellBack: boolean;
  /** Paid from the GPT-6 launch bonus. */
  bonus: boolean;
  /** The most output tokens to ask for (the bonus's cap); undefined: the model's own. */
  maxOutputTokens?: number;
  /** ENG-514: served under the Plus/Max uncapped test (no DeepSeek cap, no warning). */
  uncapped?: true;
}

export interface PlanRefuse {
  kind: "refuse";
  status: 402;
  code: string;
  message: string;
  details: Record<string, unknown>;
}

/** The grant check's inputs from the gate: the OpenAI credit left and this week's spend. */
export function bonusProjection(config: PlanRouteConfig, gate: { openaiCreditUsedUsd: number; openaiWeekCreditUsd: number }, now: number): Omit<BonusProjectionInput, "holders"> {
  return {
    weeklyUsd: config.gpt6BonusWeeklyUsd,
    runRateUsdPerWeek: config.gpt6BonusRunRateUsdPerWeek ?? measuredRunRate(gate.openaiWeekCreditUsd, now),
    remainingCreditUsd: config.openaiCreditUsd - gate.openaiCreditUsedUsd,
    now,
    endsAt: Math.min(config.gpt6BonusEndsAt ?? BONUS_ENDS_AT, BONUS_ENDS_AT),
  };
}

/** The reservation meter for a plan meter, with the plan's shared budget and real-token guard (ENG-317). */
export function tokenMeter(view: ModelMeter, cachedTokenWeight: number, budget?: ReserveMeter["budget"], cost?: ReserveMeter["cost"], exemptCounted?: number): ReserveMeter {
  return { kind: "tokens", model: view.model, limit: view.limit, cachedTokenWeight, ...(budget ? { budget } : {}), ...(cost ? { cost } : {}), ...(exemptCounted !== undefined && exemptCounted > 0 && view.model === DEEPSEEK_MODEL ? { exemptCounted } : {}) };
}

/** ENG-1119: raises a shared budget's units by the week's exempt experimental-DeepSeek units. */
function withExemptBudget(budget: ReserveMeter["budget"] | undefined, units: number): ReserveMeter["budget"] | undefined {
  return budget === undefined || units <= 0 ? budget : { ...budget, units: budget.units + units };
}

export async function planRoute(input: {
  plan: Plan;
  state: PlanState;
  requested: FreeModel;
  /** Another agent or a tool key; undefined for Autopilot. */
  agent: string | undefined;
  config: PlanRouteConfig;
  /** Whether DeepSeek can serve right now. */
  deepseekAvailable: boolean;
  gate: { openaiCreditUsedUsd: number; openaiWeekCreditUsd: number };
  /** Grants (or keeps) the bonus for this account: the Directory's gpt6BonusGrant. */
  grantBonus: (projection: Omit<BonusProjectionInput, "holders">) => Promise<{ granted: boolean }>;
  now: number;
}): Promise<PlanServe | PlanRefuse> {
  const { plan, state, requested, config, now } = input;
  const weight = config.cachedTokenWeight;
  const resetsAt = new Date(weekEnd(now)).toISOString();
  const test = deepseekTestState({ plan, on: config.deepseekUncappedTest === true, latchGuardUsd: state.deepseekTestLatchGuardUsd ?? 0, spendUsd: state.deepseekTestSpendUsd ?? 0 });
  const uncapped = test?.uncapped === true;
  const exempt = deepseekTestExempt(state);
  if (requested.family === "gpt6") {
    const gptRefusal = (reason: string, message: string): PlanRefuse => ({
      kind: "refuse",
      status: 402,
      code: "gpt_limit",
      message,
      details: { family: "gpt6", reason, plan, alternative: DEEPSEEK_MODEL, resetsAt: reason === "bonus_used_up" ? resetsAt : null },
    });
    if (requested.id !== BONUS_MODEL) return gptRefusal("not_in_plan", `${displayName(requested)} isn't in dl.new plans. DeepSeek V4.1 Flash 1214 is in your plan.`);
    // Lite is DeepSeek only (ENG-454): the GPT-6 launch bonus is a paid-plan perk on the other
    // plans, and at ~$8.67/mo of OpenAI spend it never fits a $3 plan.
    if (isLitePlan(plan)) return gptRefusal("not_in_plan", "The GPT-6 launch bonus isn't included in Lite. DeepSeek V4.1 Flash 1214 is in your plan.");
    const projection = bonusProjection(config, input.gate, now);
    const block = bonusBlock({ config, paying: true, paidSince: state.paidSince, agent: input.agent, remainingCreditUsd: projection.remainingCreditUsd, now });
    if (block) return gptRefusal(`bonus_${block}`, bonusRefusalMessage(block, timeLeft(now, weekEnd(now)), config.gpt6BonusDelayHours));
    const grant = await input.grantBonus(projection);
    if (!grant.granted) return gptRefusal("bonus_fully_claimed", bonusRefusalMessage("not_granted", ""));
    if (state.bonusUsd >= config.gpt6BonusWeeklyUsd) {
      const deepseek = capacityMeterFor(state, DEEPSEEK_MODEL, Math.max(0, (state.counted[DEEPSEEK_MODEL] ?? 0) - exempt.counted), config, state.extra, now);
      if (state.fallback && input.deepseekAvailable && deepseek && (uncapped || deepseek.counted < deepseek.limit)) {
        const budget = config.planBudgetOn === false ? undefined : withExemptBudget(capacityBudgetMeter(state, config, state.extra, now), exempt.budgetUnits);
        const meter = tokenMeter(deepseek, weight, budget, capacityCostCeiling(state, config, now), exempt.counted);
        return { kind: "serve", model: DEEPSEEK_MODEL, meter: uncapped ? { ...meter, test: { guardUsd: test!.guardUsd }, ...(meter.cost ? { cost: { ...meter.cost, mode: "observe" as const } } : {}) } : meter, view: deepseek, notices: [], serveNotice: fallbackNotice(BONUS_NAME, deepseek.name), fellBack: true, bonus: false, ...(uncapped ? { uncapped: true as const } : {}) };
      }
      return gptRefusal("bonus_used_up", bonusRefusalMessage("used_up", timeLeft(now, weekEnd(now))));
    }
    return {
      kind: "serve",
      model: BONUS_MODEL,
      meter: { kind: "bonus", model: BONUS_MODEL, limit: config.gpt6BonusWeeklyUsd, cachedTokenWeight: weight },
      view: undefined,
      notices: [],
      fellBack: false,
      bonus: true,
      maxOutputTokens: config.gpt6BonusMaxOutputTokens,
    };
  }
  const week = { share: state.cacheShare ?? null, realUsed: state.costTokensUsed };
  const decision = decide({ plan, capacity: state, requested: requested.id, counted: state.counted, budgetDrawnUnits: state.budgetDrawnUnits, fallback: state.fallback, deepseekAvailable: input.deepseekAvailable, config, extra: state.extra, week, now, ...(uncapped ? { uncappedDeepseek: true } : {}), budgetExemptUnits: exempt.budgetUnits, deepseekExemptCounted: exempt.counted });
  if (decision.kind === "refuse") return decision;
  const servedDeepseekUncapped = uncapped && decision.model === DEEPSEEK_MODEL;
  const budget = config.planBudgetOn === false ? undefined : withExemptBudget(capacityBudgetMeter(state, config, state.extra, now), exempt.budgetUnits);
  const built = tokenMeter(decision.meter, weight, budget, capacityCostCeiling(state, config, now), exempt.counted);
  const meter = servedDeepseekUncapped && test !== undefined
    ? { ...built, test: { guardUsd: test.guardUsd }, ...(built.cost ? { cost: { ...built.cost, mode: "observe" as const } } : {}) }
    : built;
  return {
    kind: "serve",
    model: decision.model,
    meter,
    view: decision.meter,
    notices: [],
    ...(decision.fallbackNotice ? { serveNotice: decision.fallbackNotice } : {}),
    fellBack: decision.fellBack,
    bonus: false,
    ...(servedDeepseekUncapped ? { uncapped: true as const } : {}),
  };
}

/**
 * When the reservation found the meter full after all (requests in parallel): the next answer
 * for the same request with that meter counted as used up: DeepSeek in its place, or the refusal.
 */
export function afterMeterFull(input: { plan: Plan; state: PlanState; served: PlanServe; deepseekAvailable: boolean; config: PlanRouteConfig; now: number }): PlanServe | PlanRefuse {
  const { plan, state, served, config, now } = input;
  const test = deepseekTestState({ plan, on: config.deepseekUncappedTest === true, latchGuardUsd: state.deepseekTestLatchGuardUsd ?? 0, spendUsd: state.deepseekTestSpendUsd ?? 0 });
  const uncapped = test?.uncapped === true;
  const exempt = deepseekTestExempt(state);
  if (served.uncapped) return served;
  if (served.bonus) {
    return { kind: "refuse", status: 402, code: "gpt_limit", message: bonusRefusalMessage("used_up", timeLeft(now, weekEnd(now))), details: { family: "gpt6", reason: "bonus_used_up", plan, alternative: DEEPSEEK_MODEL, resetsAt: new Date(weekEnd(now)).toISOString() } };
  }
  const counted = { ...state.counted, [served.model]: Number.MAX_SAFE_INTEGER };
  if (served.model !== DEEPSEEK_MODEL) {
    const decision = decide({ plan, capacity: state, requested: served.model, counted, budgetDrawnUnits: state.budgetDrawnUnits, fallback: state.fallback, deepseekAvailable: input.deepseekAvailable, config, extra: state.extra, week: { share: state.cacheShare ?? null, realUsed: state.costTokensUsed }, now, ...(uncapped ? { uncappedDeepseek: true } : {}), budgetExemptUnits: exempt.budgetUnits, deepseekExemptCounted: exempt.counted });
    if (decision.kind === "serve") {
      const servedUncapped = uncapped && decision.model === DEEPSEEK_MODEL;
      const budget = config.planBudgetOn === false ? undefined : withExemptBudget(capacityBudgetMeter(state, config, state.extra, now), exempt.budgetUnits);
      const built = tokenMeter(decision.meter, config.cachedTokenWeight, budget, capacityCostCeiling(state, config, now), exempt.counted);
      const meter = servedUncapped && test !== undefined
        ? { ...built, test: { guardUsd: test.guardUsd }, ...(built.cost ? { cost: { ...built.cost, mode: "observe" as const } } : {}) }
        : built;
      return { kind: "serve", model: decision.model, meter, view: decision.meter, notices: [], ...(decision.fallbackNotice ? { serveNotice: decision.fallbackNotice } : {}), fellBack: true, bonus: false, ...(servedUncapped ? { uncapped: true as const } : {}) };
    }
    return decision;
  }
  const adjustedCount = exempt.counted > 0 ? { ...state.counted, [DEEPSEEK_MODEL]: Math.max(0, (state.counted[DEEPSEEK_MODEL] ?? 0) - exempt.counted) } : state.counted;
  const adjustedDrawn = state.budgetDrawnUnits !== undefined && exempt.budgetUnits > 0 ? Math.max(0, state.budgetDrawnUnits - exempt.budgetUnits * BUDGET_UNITS) : state.budgetDrawnUnits;
  const view = served.view ?? capacityMeterFor(state, DEEPSEEK_MODEL, adjustedCount[DEEPSEEK_MODEL] ?? 0, config, state.extra, now)!;
  // The shared budget was the thing that ran out (the per-model cap fills with it): say so.
  const budget = capacityBudget(state, config, state.extra, now);
  if (budget !== undefined && config.planBudgetOn !== false && planBudgetUsed(plan, adjustedCount, config, adjustedDrawn) >= budget.countedUnits) {
    return budgetRefusal(plan, { ...view, counted: Math.max(view.counted, view.limit) }, planBudgetUsed(plan, adjustedCount, config, adjustedDrawn), budget, now, config, state.fallback, adjustedCount, adjustedDrawn, state.extra, { share: state.cacheShare ?? null, realUsed: state.costTokensUsed }, state);
  }
  return limitRefusal(plan, { ...view, counted: Math.max(view.counted, view.limit) }, now, config, state.fallback, adjustedCount, adjustedDrawn, state.extra, { share: state.cacheShare ?? null, realUsed: state.costTokensUsed }, state);
}

/** The 80% warning for the meter that serves, when it is due (whether it was shown this week is the caller's to claim). */
export function dueWarning(served: PlanServe): string | undefined {
  return served.uncapped ? undefined : served.view ? warningFor(served.view) : undefined;
}

/** The model a Claude Code (/anthropic) request asks for: an open-model id it names exactly (DeepSeek, or Kimi K3.1 Pro, whose family is "deepseek"), else DeepSeek V4.1 Flash; never GPT-6. The plan decides whether Kimi serves. */
export function anthropicModelFor(named: unknown): FreeModel {
  const model = modelById(named);
  if (model && model.family === "deepseek") return model;
  return modelById(DEEPSEEK_MODEL)!;
}
