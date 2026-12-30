/**
 * What a paid plan does with one request (plans.ts has the numbers): serve the requested model
 * on its own meter, fall back to DeepSeek when the model is used up (unless the person turned
 * that off), or refuse with a clear limit error. Also the 80% warning, the end of free tokens,
 * and how a notice reaches the tool: only in the `x-dl-notice` header, never in the answer body
 * (ENG-1136).
 */

import { DEEPSEEK_ALIAS_MODEL, DEEPSEEK_MODEL, HY4_ALIAS_MODEL, HY4_MODEL, ULTRAFAST_MODEL, modelById } from "./models.js";
import { allowanceTokens, approxTokens, budgetRate, capacityBudget, capacityGrants, capacityLimitFor, capacityLimits, countedFactor, countedLimit, isBudgetModel, isFastPlan, isPaidPlan, planForModel, planModelRates, planSharesBudget, BUDGET_MODELS, PLAN_MODEL_KEYS, PLAN_MODEL_RATES, BUDGET_UNITS, displayName, planBudgetUsed, planLimitFor, planLimits, planName, seatsForPlan, upgradeFor, withSeats, PLAN_MIX, PLAN_MIX_LABEL, type BudgetModelKey, type Plan, type PlanCapacity, type PlanExtra, type PlanLimitsConfig } from "./plans.js";
import { timeLeft, weekEnd } from "./week.js";
import { PLANS, PLAN_GUIDE_URL, capacityAllowanceText, planAllowanceText, rateDisplay, rateName } from "./plan-prices.js";

/**
 * How a standard plan's one weekly budget is explained wherever a share of it is shown (the budget
 * refusal, the 80% warning): DeepSeek, Hy4 and GLM draw from it together at their rates, so each
 * model's own bar can stay under 100% while the budget is spent. Kimi K3.1 is outside it (ENG-310).
 */
export const SHARED_BUDGET_HINT = `DeepSeek, Hy4.1 and GLM share it (a GLM token costs 3.33 times a DeepSeek one, a Hy4.1 token less), so one model can use it all while another stays under 100%. Kimi is separate.`;

/** Where the upgrade line points (shown without the scheme). */
export const UPGRADE_URL = "https://dl.new/upgrade";
const UPGRADE_SHOWN = "dl.new/upgrade";
/** The share of a model's weekly limit that warns, in the tool and by email. */
export const WARN_SHARE = 0.8;
/** How the weekly reset is written in every plan line. */
export const RESET_LABEL = "Mon 00:00 UTC";

// ─── The end of free tokens ──────────────────────────────────────────────────

/** Default `freeEndsAt`: Tue 8 Dec 2026 00:00 UTC. */
export const FREE_ENDS_AT = Date.UTC(2026, 11, 8);
export const FREE_ENDED_MESSAGE = "You don't have an active plan. Pick a plan at dl.new/pricing to keep going.";
/** The refusal's code (402). */
export const FREE_ENDED_CODE = "plan_required";

/** Whether a non-paying, non-admin account is past the end of free tokens. */
export function freeEnded(freeEndsAt: number | undefined, now: number): boolean {
  return freeEndsAt !== undefined && now >= freeEndsAt;
}

/** Whether free tokens have ended for this account: past `freeEndsAt` and not on the `freeForever` list. */
export function freeEndedFor(config: { freeEndsAt: number | undefined; freeForever: readonly number[] }, githubId: number, now: number): boolean {
  return freeEnded(config.freeEndsAt, now) && !config.freeForever.includes(githubId);
}

// ─── Copy ────────────────────────────────────────────────────────────────────

/** "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash." */
export function fallbackNotice(fromName: string, toName: string): string {
  return `${fromName} used up until ${RESET_LABEL}, now using ${toName}.`;
}

/** How a refusal points at a model that still has room, for any agent: "switch your model to <id>". */
export function switchHint(modelId: string): string {
  return `switch your model to ${modelId}`;
}

/** "DeepSeek V4.1 Flash: 80% used (~50M of ~62M at 95.5% caching). ~12M left until Mon 00:00 UTC." */
export function warningNotice(name: string, usedReal: number, limitReal: number): string {
  const share = Math.min(99, Math.max(80, Math.floor((usedReal / Math.max(1, limitReal)) * 100)));
  return `${name}: ${share}% used (${approxTokens(usedReal)} of ${approxTokens(limitReal)} at 95.5% caching). ${approxTokens(Math.max(0, limitReal - usedReal))} left until ${RESET_LABEL}.`;
}

/**
 * This week's own caching, for the copy that explains why a paid week ended early (ENG-490,
 * Sina's rule of 15 Dec): the cache share and the real tokens the week actually processed.
 */
export interface OwnWeek {
  /** Cached share of this week's prompt tokens (0..1), or null with no prompt tokens. */
  share: number | null;
  /** This week's real tokens processed (prompt with cached, plus output). */
  realUsed: number;
}

/** Real tokens without a tilde: "24.1M", "1.6M", "32.1K", "1B". */
function realText(tokens: number): string {
  const v = Math.max(0, tokens);
  if (v <= 0) return "0";
  const [div, unit] = v >= 1e9 ? [1e9, "B"] : v >= 1e6 ? [1e6, "M"] : v >= 1e3 ? [1e3, "K"] : [1, ""];
  if (!unit) return String(Math.round(v));
  const x = v / div;
  const s = x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
  return (s.includes(".") ? s.replace(/\.?0+$/, "") : s) + unit;
}

/** A cache share as a person reads it: 0.595 → "59.5%", 0.98 → "98%". */
function cacheText(share: number): string {
  const pct = Math.round(Math.min(1, Math.max(0, share)) * 1000) / 10;
  return `${pct}%`;
}

/** ENG-1212: the short name of a budget model in the per-model split ("DeepSeek", "Hy4.1", "GLM"). */
const BUDGET_SHORT_NAMES: Readonly<Record<BudgetModelKey, string>> = {
  deepseek: "DeepSeek",
  hy4: "Hy4.1",
  glm: "GLM",
};

/** ENG-1212: the hidden alias ids a week's meters can still hold, per budget model id. */
const ALIAS_KEYS: Readonly<Record<string, string>> = {
  [DEEPSEEK_MODEL]: DEEPSEEK_ALIAS_MODEL,
  [HY4_MODEL]: HY4_ALIAS_MODEL,
};

/** One budget model's share of this week's shared budget (ENG-1212). */
export interface BudgetModelSpend {
  /** The model id (PLAN_MODEL_KEYS[key]). */
  model: string;
  /** The short name the split writes: "DeepSeek", "Hy4.1", "GLM". */
  name: string;
  /** Real tokens spent on this model this week (the week's own real tokens, or the plan mix). */
  realTokens: number;
  /** Its share of the shared budget (0..1): realTokens x rate / budget.realUnits. */
  share: number;
}

/**
 * ENG-1212: this week's shared-budget use split by model, in the fixed order DeepSeek, Hy4, GLM
 * (BUDGET_MODELS), for the budget models the plan includes (PLAN_MODELS[plan] keys that spend the
 * budget; Kimi is outside it, ENG-310). Every budget model the plan includes is returned, even at
 * 0, so the caller can see what was unused. `counted` is this week's counted tokens per model id
 * (the countedUsed of the week's meters); real tokens are counted / countedFactor, the same rule
 * as `usedReal` (the budget is enforced in counted tokens at the plan mix, so the split is exact
 * in the currency the budget is spent in). The budget spend is real x the model's rate
 * (PLAN_MODEL_RATES), share = spend / budget.realUnits.
 */
export function budgetModelSplit(
  plan: Plan,
  counted: Readonly<Record<string, number>>,
  budget: { realUnits: number },
  config: PlanLimitsConfig,
): BudgetModelSpend[] {
  const factor = countedFactor(config.cachedTokenWeight);
  // The plan's own budget models (PLAN_MODELS[plan] keys that spend the budget), in the fixed
  // order DeepSeek, Hy4, GLM. A Fast plan's one model is the Ultra Fast entry, not a budget model.
  const included = new Set<string>(planModelRates(plan).map((entry) => entry.model));
  const keys = BUDGET_MODELS.filter((key) => included.has(PLAN_MODEL_KEYS[key]));
  return keys.map((key) => {
    const model = PLAN_MODEL_KEYS[key];
    // The week's meters can still hold an old alias key (1017, hy4-flash): the alias counts on
    // the model it resolves to, as it does in the meters.
    const raw = Math.max(0, (counted[model] ?? 0) + (counted[ALIAS_KEYS[model] ?? ""] ?? 0));
    const realTokens = factor > 0 ? raw / factor : 0;
    const spend = realTokens * PLAN_MODEL_RATES[key];
    const share = budget.realUnits > 0 ? spend / budget.realUnits : 0;
    return { model, name: BUDGET_SHORT_NAMES[key], realTokens, share };
  });
}

/** "DeepSeek ~4.48M, Hy4.1 ~133M" (ENG-1212): each model that spent something, "~<real>" like the week's own figure. */
function splitTokensText(split: readonly BudgetModelSpend[]): string {
  return split.filter((spend) => spend.realTokens > 0).map((spend) => `${spend.name} ~${realText(spend.realTokens)}`).join(", ");
}

/**
 * ENG-1212: the first sentence of the shared-budget refusal on a plan whose budget more than one
 * model draws on (planSharesBudget): who spent it, then the shared budget's share and each
 * spending model's share of it. Only the models that spent something are named; a model at 0 adds
 * nothing to read. A model's share is the real tokens it spent at its rate over the budget, in
 * whole percents. The counted draw at the plan mix can read a few units past the drawn budget, so
 * when the shares would add to more than the budget's own percentage (and only then) they are
 * scaled down to it in proportion to what each model spent, which keeps a model whose own tokens
 * exceed the budget (133M Hy4.1 tokens at 0.667 = 1.33x a 66.7M budget) from being shown over
 * 100%. On a drawn week they are the plain shares ("DeepSeek 55%, Hy4.1 43%" of 97%). The
 * tokens are the counted draw at the plan mix (counted / countedFactor), the currency the budget
 * is enforced in. The ENG-1212 case: 1.17M counted DeepSeek = 18.25M real and 5.59M counted
 * Hy4.1 = 87.2M real, the week's realUsed being 137M at 95.5% cache; the refusal reads "DeepSeek
 * ~18.3M, Hy4.1 ~87.2M (shared weekly budget: 100% used; DeepSeek 24%, Hy4.1 76%)". No plan figure:
 *
 *   Your Starter weekly budget is used up: DeepSeek ~4.48M, Hy4.1 ~133M (shared weekly budget: 100% used; DeepSeek 7%, Hy4.1 93%). Your week resets Mon 00:00 UTC.
 */
function sharedBudgetFirstSentence(plan: Plan, split: readonly BudgetModelSpend[], budgetSharePct: number): string {
  const spending = split.filter((spend) => spend.realTokens > 0);
  const total = spending.reduce((sum, spend) => sum + spend.share, 0);
  const plain = spending.map((spend) => Math.max(1, Math.round(spend.share * 100)));
  const over = plain.reduce((sum, value) => sum + value, 0) > budgetSharePct;
  const target = Math.min(budgetSharePct, Math.round(total * 100));
  // Largest-remainder rounding of each model's part of the target, fixed order on a tie; a
  // spending model shows at least 1%.
  const exact = spending.map((spend) => (over && total > 0 ? (spend.share / total) * target : spend.share * 100));
  const shares = over ? exact.map((value) => Math.floor(value + 1e-9)) : plain;
  let left = target - shares.reduce((sum, value) => sum + value, 0);
  const order = exact.map((value, index) => ({ index, rem: value - Math.floor(value + 1e-9) })).sort((a, b) => b.rem - a.rem || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    shares[index]! += 1;
    left -= 1;
  }
  // A spending model at 0% takes a point from the largest share (never under 1%).
  for (let index = 0; index < shares.length; index += 1) {
    if (target <= 0 || shares[index]! > 0) continue;
    const donor = shares.indexOf(Math.max(...shares));
    if (donor < 0 || shares[donor]! <= 1) break;
    shares[donor]! -= 1;
    shares[index]! += 1;
  }
  // Plain shares that round past the budget's own 100% (1% each on a tiny draw) are pulled back.
  let excess = shares.reduce((sum, value) => sum + value, 0) - budgetSharePct;
  while (excess > 0) {
    const largest = shares.indexOf(Math.max(...shares));
    if (largest < 0 || shares[largest]! <= 1) break;
    shares[largest]! -= 1;
    excess -= 1;
  }
  const shareText = spending.map((spend, index) => `${spend.name} ${shares[index]}%`).join(", ");
  return `Your ${planName(plan)} weekly budget is used up: ${splitTokensText(spending)} (shared weekly budget: ${budgetSharePct}% used; ${shareText}). Your week resets ${RESET_LABEL}.`;
}

/** ENG-1212: the split appended to the at/above-mix budget message on a shared plan: " Spent: DeepSeek ~1000M." Undefined when nothing was counted (an older caller). */
function splitSentence(split: readonly BudgetModelSpend[]): string | undefined {
  const text = splitTokensText(split);
  return text ? ` Spent: ${text}.` : undefined;
}

/**
 * The low-cache explanation (ENG-490, Sina 15 Dec): a paid week at a cache share below the plan mix
 * ends early. Say their own numbers, say caching is why, then where the fix is — and no plan figure
 * at all below the mix (Sina, 15 Dec 10:08: quoting a plan's weekly figure there prices a bad deal
 * as if it were normal), and no upgrade offer:
 *
 *   Your Plus week is used up: 24.1M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC.
 *   At this cache rate the same work costs about 7x more tokens.
 *   How to fix it, with worked examples: https://dl.new/caching
 *
 * The multiplier is how much dearer their counted-per-real is than the plan mix's, so it is true at
 * any share (95.5% is ~1.0x, 59.5% ~7x, 50% ~10x) and never names the week's figure. Undefined at
 * or above the mix, or without the week's numbers.
 */
function lowCacheNote(week: OwnWeek | undefined, plan: Plan, config: PlanLimitsConfig, sharedFirst?: string): string | undefined {
  // The same threshold as the Free copy (free-plan.ts belowPlanMix): a 95.5%-cached week is the
  // mix, and at or above it the plan's own figure is true and the copy is unchanged.
  if (!week || week.share === null || !Number.isFinite(week.share)) return undefined;
  if (week.share >= PLAN_MIX.cached) return undefined;
  if (!(week.realUsed > 0)) return undefined;
  // Counted tokens per real token: a cached prompt token counts `cachedTokenWeight`, a fresh or
  // output one counts 1. The plan mix is the baseline the week is measured against.
  const weigh = (share: number): number => share * config.cachedTokenWeight + (1 - share);
  const mixRate = weigh(PLAN_MIX.cached);
  const weekRate = weigh(week.share);
  const ratio = mixRate > 0 ? weekRate / mixRate : 1;
  const times = ratio >= 1.5 ? `${Math.round(ratio)}x` : `${(Math.round(ratio * 10) / 10).toFixed(1)}x`;
  // ENG-1212: on a shared-budget plan the first sentence names the shared weekly budget and the
  // per-model split of what spent it; a one-model plan (Lite, Fast) keeps its own sentence.
  const first = sharedFirst ?? `Your ${planName(plan)} week is used up: ${realText(week.realUsed)} real tokens, ${cacheText(week.share)} cached. Your week resets Mon 00:00 UTC.`;
  const why = ` At this cache rate the same work costs about ${times} more tokens.`;
  return `${first}${why} How to fix it, with worked examples: ${PLAN_GUIDE_URL}`;
}

/**
 * The 100% error. On a standard plan with the one budget on (`safetyCap`), a model's cap is a
 * ceiling inside that budget, not an allowance of its own: "Hy4.1 Flash safety cap reached for this
 * week (inside your one weekly budget). Resets Mon 00:00 UTC (in 4d 12h). Your other models draw
 * on the same weekly budget." The week is not over, so the other models still serve. On the Fast
 * line the model IS the plan's allowance: "DeepSeek V4.1 Flash weekly limit reached, resumes Mon
 * 00:00 UTC (in 4d 12h)." Either way, the upgrade line follows when a bigger plan has more. No
 * upgrade line on the top plan, and none on a below-mix cache week (`suppressUpgrade`, ENG-490):
 * quoting a bigger plan's token figure there is what Sina ruled out on 15 Dec.
 */
export function limitMessage(name: string, now: number, upgrade: { plan: Plan; realTokens: number } | undefined, safetyCap = false, available?: string, suppressUpgrade = false): string {
  const reset = `${RESET_LABEL} (in ${timeLeft(now, weekEnd(now))})`;
  const base = safetyCap
    ? `${name} safety cap reached for this week (inside your one weekly budget). Resets ${reset}.`
    : `${name} weekly limit reached, resumes ${reset}.`;
  const next = available ? ` ${available}.` : "";
  if (suppressUpgrade) return `${base}${next}`;
  return `${base}${next}${upgrade ? ` Upgrade to ${planName(upgrade.plan)} for ${approxTokens(upgrade.realTokens)}/week: ${UPGRADE_SHOWN}` : ""}`;
}

/** A model the plan doesn't include. */
export function notInPlanMessage(name: string, plan: Plan, included: readonly string[], upgrade: Plan | undefined): string {
  const list = included.join(" and ");
  const base = `${name} isn't in your ${planName(plan)} plan, which includes ${list}.`;
  return upgrade ? `${base} Upgrade to ${planName(upgrade)} to use it: ${UPGRADE_SHOWN}` : base;
}

// ─── The decision ────────────────────────────────────────────────────────────

/** A model's meter right now. */
export interface ModelMeter {
  model: string;
  name: string;
  /** Counted tokens this week. */
  counted: number;
  /** The plan's counted limit. */
  limit: number;
  /** The same in real tokens at the plan mix, for copy. */
  realLimit: number;
}

export type PlanDecision =
  | {
      kind: "serve";
      /** The model that serves (the requested one, or DeepSeek as the fallback). */
      model: string;
      /** Its meter: what the reservation is held to. */
      meter: ModelMeter;
      /** The fallback's notice, when DeepSeek serves in place of the requested model. */
      fallbackNotice?: string;
      /** The model fell back (failover in the request log). */
      fellBack: boolean;
    }
  | { kind: "refuse"; status: 402; code: "plan_limit" | "provider_limit"; message: string; details: Record<string, unknown> };

export type PlanDecisionConfig = PlanLimitsConfig & { planBudgetOn?: boolean };

/**
 * What the rest of the plan still has this week when `except` hit its cap, as one sentence the
 * refusal carries: "Kimi K3.1 still has ~1.2M left: switch your model to
 * moonshotai/kimi-k3.1-pro". The first model in the plan's own order with room wins, so Kimi
 * comes before the budget models it isn't part of (ENG-310). A budget model only has what its own
 * cap leaves AND what the shared budget leaves at its rate, whichever is smaller (ENG-369), so a
 * budget nearly spent never promises the model's whole cap. Undefined when nothing else has room:
 * the refusal then stands on its own, never claiming there is a way left when there isn't.
 */
export function stillAvailableLine(plan: Plan, counted: Readonly<Record<string, number>>, config: PlanDecisionConfig, except: string, drawn?: number, extra?: PlanExtra, now: number = Date.now()): string | undefined {
  return capacityStillAvailableLine({ tier: plan }, counted, config, except, drawn, extra, now);
}

/** ENG-753: the same line across a capacity's summed limits and shared budget. */
export function capacityStillAvailableLine(capacity: PlanCapacity, counted: Readonly<Record<string, number>>, config: PlanDecisionConfig, except: string, drawn?: number, extra?: PlanExtra, now: number = Date.now()): string | undefined {
  const budget = capacityBudget(capacity, config, extra, now);
  const budgetOn = config.planBudgetOn !== false && budget !== undefined;
  const budgetPlan = capacityGrants(capacity).find((grant) => !isFastPlan(grant.tier))?.tier;
  const budgetLeft = budgetOn && budget !== undefined && budgetPlan !== undefined && isPaidPlan(budgetPlan) ? budget.countedUnits - planBudgetUsed(budgetPlan, counted, config, drawn) : budgetOn && budget !== undefined ? budget.countedUnits - planBudgetUsed("starter", counted, config, drawn) : 0;
  const factor = countedFactor(config.cachedTokenWeight);
  for (const limit of capacityLimits(capacity, config, extra, now)) {
    if (limit.model === except || limit.countedTokens <= 0) continue;
    const used = counted[limit.model] ?? 0;
    if (used >= limit.countedTokens) continue;
    let leftCounted = limit.countedTokens - used;
    const rate = budgetRate(limit.model)?.rate;
    if (budgetOn && rate !== undefined) {
      // The shared budget has the final say on a budget model (ENG-369).
      if (budgetLeft <= 0) continue;
      leftCounted = Math.min(leftCounted, budgetLeft / rate);
    }
    const left = factor > 0 ? Math.round(leftCounted / factor) : 0;
    if (left <= 0) continue;
    return `${limit.name} still has ${approxTokens(left)} left: ${switchHint(limit.model)}`;
  }
  return undefined;
}

/** A model's meter on a plan, from this week's counted tokens; undefined when the plan doesn't include it. */
export function meterFor(plan: Plan, modelId: string, counted: number, config: PlanDecisionConfig, extra?: PlanExtra, now: number = Date.now()): ModelMeter | undefined {
  return capacityMeterFor({ tier: plan }, modelId, counted, config, extra, now);
}

/** ENG-753: a model's summed meter across a capacity's grants; undefined when no grant includes it. */
export function capacityMeterFor(capacity: PlanCapacity, modelId: string, counted: number, config: PlanDecisionConfig, extra?: PlanExtra, now: number = Date.now()): ModelMeter | undefined {
  const limit = capacityLimitFor(capacityForRequest(capacity, modelId), modelId, config, extra, now);
  if (!limit) return undefined;
  return { model: modelId, name: limit.name, counted, limit: limit.countedTokens, realLimit: limit.realTokens };
}

/**
 * ENG-753: the capacity a request may draw on. The Ultra Fast id is served only by Fast grants
 * (a Fast-only account's old DeepSeek id is rewritten by the caller); every other model by the
 * Standard grants, and Fast grants carry no Standard model ids, so the same summed capacity works
 * for both lines. A Fast-only request never falls back to a Standard plan's DeepSeek allowance.
 */
function capacityForRequest(capacity: PlanCapacity, requested: string): PlanCapacity {
  if (requested !== ULTRAFAST_MODEL) return capacity;
  const fast = capacityGrants(capacity).filter((grant) => isFastPlan(grant.tier));
  return fast.length > 0 ? { tier: "none", plans: fast } : { tier: "none" };
}

/** The config copy (scaled to the plan's seats) for plan-name copy, never for the summed math. */
function copyConfigFor(capacity: PlanCapacity, plan: Plan, config: PlanLimitsConfig): PlanLimitsConfig {
  return withSeats(config, seatsForPlan(capacity, plan));
}

/**
 * The plan's answer for a request for `requested` (a model the service serves; GPT-6 is handled
 * by gpt6-bonus.ts before this). `counted` is this week's counted tokens per model.
 */
export function decide(input: {
  plan: Plan;
  /** ENG-753: the account's summed capacity (all grants). Omitted: the single `plan` at one seat. */
  capacity?: PlanCapacity;
  requested: string;
  counted: Readonly<Record<string, number>>;
  /** This week's budget units actually drawn (ENG-428); undefined: computed from `counted` (none drawn yet). */
  budgetDrawnUnits?: number;
  fallback: boolean;
  /** Whether DeepSeek can serve right now (its provider has credit). */
  deepseekAvailable: boolean;
  config: PlanDecisionConfig;
  /** This week's pro-rata upgrade extra (ENG-416), when the account upgraded within the period. */
  extra?: PlanExtra;
  /** ENG-514: experimental DeepSeek is uncapped for this account (Plus/Max test, guard not hit). */
  uncappedDeepseek?: boolean;
  /** Budget used (counted units) that experimental DeepSeek drew: the effective meter leaves it out. */
  budgetExemptUnits?: number;
  /** ENG-1119: counted tokens of experimental DeepSeek served uncapped this week, left out of DeepSeek's own meter. */
  deepseekExemptCounted?: number;
  /** This week's own cache share and real tokens, for the below-mix copy (ENG-490). */
  week?: OwnWeek;
  now: number;
}): PlanDecision {
  const { plan: requestedPlan, requested, config, now } = input;
  const fullCapacity: PlanCapacity = input.capacity ?? { tier: requestedPlan };
  // The Ultra Fast id draws only on Fast grants; Standard requests draw on Standard grants (and
  // the summed capacity keeps the two lines apart).
  const capacity = capacityForRequest(fullCapacity, requested);
  // ENG-753: the plan that owns the requested meter (the Fast line's plan for Ultra Fast, the
  // Standard line's for every other model); the caller's plan is only the fallback.
  const plan = planForModel(fullCapacity, requested) ?? requestedPlan;
  const model = modelById(requested);
  const name = model ? displayName(model) : requested;
  const resetsAt = new Date(weekEnd(now)).toISOString();
  const exempt = Math.max(0, input.budgetExemptUnits ?? 0);
  const exemptCounted = Math.max(0, input.deepseekExemptCounted ?? 0);
  const countedFor = (modelId: string): number => {
    const raw = input.counted[modelId] ?? 0;
    return modelId === DEEPSEEK_MODEL ? Math.max(0, raw - exemptCounted) : raw;
  };
  const counted = exemptCounted > 0 ? { ...input.counted, [DEEPSEEK_MODEL]: countedFor(DEEPSEEK_MODEL) } : input.counted;
  const drawn = input.budgetDrawnUnits !== undefined && exempt > 0 ? Math.max(0, input.budgetDrawnUnits - exempt * BUDGET_UNITS) : input.budgetDrawnUnits;
  const meter = capacityMeterFor(capacity, requested, countedFor(requested), config, input.extra, now);
  if (!meter) {
    const included = includedNames(fullCapacity, config, input.extra, now);
    const upgrade = upgradeFor(plan, requested, copyConfigFor(fullCapacity, plan, config), now)?.plan;
    return {
      kind: "refuse",
      status: 402,
      code: "provider_limit",
      message: notInPlanMessage(name, plan, included, upgrade),
      details: { reason: "not_in_plan", plan, model: requested, alternative: DEEPSEEK_MODEL, resetsAt: null, ...(upgrade ? { upgradeUrl: UPGRADE_URL, upgradePlan: upgrade } : {}) },
    };
  }
  // ENG-514: while the Plus/Max test admits this account uncapped, an experimental DeepSeek
  // request is never refused by its own meter or by the shared budget (Hy4 and GLM still are).
  if (input.uncappedDeepseek === true && requested === DEEPSEEK_MODEL) {
    return { kind: "serve", model: requested, meter, fellBack: false };
  }
  // The plan's one weekly budget (plans.ts planBudget): DeepSeek, Hy4 and GLM spend from it at
  // their rates, so a person can mix them but never draw every model's whole allowance. Checked
  // first, so the week ends on the budget's message whatever was drawn last. On unless the owner
  // turns it off (planBudgetOn). Kimi K3.1 is outside it (ENG-310): its own weekly allowance,
  // gated only by its own meter, and never refused by the budget. ENG-753: the budget is summed
  // across the account's Standard grants.
  const budgetOn = config.planBudgetOn !== false && capacityBudget(capacity, config, input.extra, now) !== undefined;
  const budgetSpent = () => {
    if (!budgetOn) return undefined;
    const budget = capacityBudget(capacity, config, input.extra, now);
    if (budget === undefined) return undefined;
    const used = planBudgetUsed(plan, counted, config, drawn);
    return used >= budget.countedUnits ? { budget, used } : undefined;
  };
  if (isBudgetModel(requested)) {
    const spent = budgetSpent();
    if (spent) return budgetRefusal(plan, meter, spent.used, spent.budget, now, config, input.fallback, counted, drawn, input.extra, input.week, fullCapacity);
  }
  if (meter.counted < meter.limit) return { kind: "serve", model: requested, meter, fellBack: false };
  // Used up: DeepSeek in its place when the person allows it and DeepSeek has room. DeepSeek
  // spends the budget, so a fallback from Kimi still needs the budget to have room.
  if (input.fallback && requested !== DEEPSEEK_MODEL && input.deepseekAvailable) {
    const deepseek = capacityMeterFor(capacity, DEEPSEEK_MODEL, countedFor(DEEPSEEK_MODEL), config, input.extra, now);
    if (deepseek) {
      if (input.uncappedDeepseek === true) {
        return { kind: "serve", model: DEEPSEEK_MODEL, meter: deepseek, fallbackNotice: fallbackNotice(name, deepseek.name), fellBack: true };
      }
      const spent = budgetSpent();
      if (spent) return budgetRefusal(plan, deepseek, spent.used, spent.budget, now, config, input.fallback, counted, drawn, input.extra, input.week, fullCapacity);
      if (deepseek.counted < deepseek.limit) {
        return { kind: "serve", model: DEEPSEEK_MODEL, meter: deepseek, fallbackNotice: fallbackNotice(name, deepseek.name), fellBack: true };
      }
    }
  }
  return limitRefusal(plan, meter, now, config, input.fallback, counted, drawn, input.extra, input.week, fullCapacity);
}

/**
 * The refusal for a plan whose shared weekly budget is spent, with the plan's allowances. The
 * allowances come from planAllowanceText(plan, config) - the same words as dl.new/pricing and
 * every other surface - so the message names only the models this plan includes.
 */
export function budgetMessage(usedReal: number, limitReal: number, now: number, plan: Plan, config: PlanDecisionConfig, upgrade?: { plan: Plan; realTokens: number; model: string }, available?: string, extra?: PlanExtra, lowCache?: string, allowance?: string, split?: readonly BudgetModelSpend[]): string {
  // ENG-490: a below-mix cache week gets its own numbers and no bigger plan's figure.
  if (lowCache) return `${lowCache}${available ? ` ${available}.` : ""}`;
  const share = limitReal > 0 ? Math.min(100, Math.max(0, Math.round((usedReal / limitReal) * 100))) : 100;
  // The explanation comes before the terms so the numbers read first (ENG-428): the share, the
  // allowances, then why one model's bar can sit under 100% while this refuses.
  // The shared-budget explanation only fits a plan whose budget more than one model draws on. On
  // Lite (DeepSeek only, ENG-454) it would name models the plan doesn't include.
  const hint = planSharesBudget(plan) ? ` ${SHARED_BUDGET_HINT}` : "";
  // ENG-1212: on a shared plan the at/above-mix message names the per-model split of what spent
  // the budget, right after the share.
  const spent = (planSharesBudget(plan) && split ? splitSentence(split) : undefined) ?? "";
  const base = `Weekly budget used: ${share}%.${spent} ${allowance ?? planAllowanceText(plan, config, extra, now)}.${hint} Resets ${RESET_LABEL} (in ${timeLeft(now, weekEnd(now))}).`;
  const next = available ? ` ${available}.` : "";
  return `${base}${next}${upgrade ? ` Upgrade to ${planName(upgrade.plan)} for ${allowanceTokens(upgrade.realTokens)} ${rateName(upgrade.model)} a week: ${UPGRADE_SHOWN}` : ""}`;
}

export function budgetRefusal(
  plan: Plan,
  meter: ModelMeter,
  usedUnits: number,
  budget: { realUnits: number; countedUnits: number; rates: Readonly<Record<string, number>> },
  now: number,
  config: PlanDecisionConfig,
  fallback = true,
  counted?: Readonly<Record<string, number>>,
  drawn?: number,
  extra?: PlanExtra,
  week?: OwnWeek,
  capacity?: PlanCapacity,
): Extract<PlanDecision, { kind: "refuse" }> {
  const capacityValue: PlanCapacity = capacity ?? { tier: plan };
  const copyConfig = copyConfigFor(capacityValue, plan, config);
  const upgrade = upgradeFor(plan, meter.model, copyConfig, now);
  const usedReal = usedUnits / countedFactor(config.cachedTokenWeight);
  const available = counted ? capacityStillAvailableLine(capacityValue, counted, config, meter.model, drawn, extra, now) : undefined;
  // ENG-1212: on a plan whose budget more than one model draws on, the refusal names the shared
  // weekly budget and the per-model split of what spent it (each model's counted tokens at the
  // plan mix, the currency the budget is spent in). Without the week's meters (an older caller),
  // no split: the message is the plain budget one. A one-model plan (Lite, Fast) keeps its own
  // message byte for byte.
  const budgetSharePct = budget.realUnits > 0 ? Math.min(100, Math.max(0, Math.round((usedReal / budget.realUnits) * 100))) : 100;
  const split = planSharesBudget(plan) && counted ? budgetModelSplit(plan, counted, budget, config) : undefined;
  const sharedFirst = split && split.some((spend) => spend.realTokens > 0) ? sharedBudgetFirstSentence(plan, split, budgetSharePct) : undefined;
  const lowCache = lowCacheNote(week, plan, config, sharedFirst);
  // ENG-753: the allowance sentence is the account's summed capacity, not one plan's.
  const allowance = capacityAllowanceText(capacityValue, config, extra, now);
  return {
    kind: "refuse",
    status: 402,
    code: "plan_limit",
    message: budgetMessage(usedReal, budget.realUnits, now, plan, copyConfig, upgrade ? { plan: upgrade.plan, realTokens: upgrade.limit.realTokens, model: meter.model } : undefined, available, extra, lowCache, allowance, split),
    details: {
      plan,
      model: meter.model,
      reason: "budget",
      resetsAt: new Date(weekEnd(now)).toISOString(),
      retryAfterSeconds: Math.max(1, Math.ceil((weekEnd(now) - now) / 1000)),
      budgetUsedUnits: Math.round(usedUnits),
      budgetLimitUnits: budget.countedUnits,
      rates: Object.fromEntries(Object.entries(budget.rates).map(([key, rate]) => [key, rateDisplay(rate)])),
      fallback,
      ...(upgrade ? { upgradeUrl: UPGRADE_URL, upgradePlan: upgrade.plan } : {}),
    },
  };
}

/** The 100% refusal for a meter, with the upgrade line when a bigger plan has more of the model. */
export function limitRefusal(plan: Plan, meter: ModelMeter, now: number, config: PlanDecisionConfig, fallback = true, counted?: Readonly<Record<string, number>>, drawn?: number, extra?: PlanExtra, week?: OwnWeek, capacity?: PlanCapacity): Extract<PlanDecision, { kind: "refuse" }> {
  const capacityValue: PlanCapacity = capacity ?? { tier: plan };
  const copyConfig = copyConfigFor(capacityValue, plan, config);
  const upgrade = upgradeFor(plan, meter.model, copyConfig, now);
  const resetsAt = new Date(weekEnd(now)).toISOString();
  // On a standard plan with the budget on, a budget model's cap is a safety net inside the budget,
  // not an allowance of its own (the Fast line's single model is the plan's whole allowance).
  // Kimi's cap IS its own weekly allowance (ENG-310), so it reads as a weekly limit.
  const safetyCap = config.planBudgetOn !== false && !isFastPlan(plan) && isBudgetModel(meter.model);
  const available = counted ? capacityStillAvailableLine(capacityValue, counted, config, meter.model, drawn, extra, now) : undefined;
  // ENG-490: only a budget model's week is explained by caching (Kimi's is its own allowance).
  // On a plan with the one budget the week is the budget's, even when a model's safety cap fired
  // first: its size and the week's draw are the budget's, at the user's own counted-per-real.
  const onBudget = config.planBudgetOn !== false && !isFastPlan(plan);
  // ENG-490 (Sina, 15 Dec): on a below-mix week the same three sentences replace the refusal, but
  // only where the week really is over — the Fast line, whose one model is the whole week. A safety
  // cap inside the shared budget is not the week ending, so that one keeps its own line and just
  // drops the upgrade figure (and, on a below-mix week, any plan figure with it).
  // ENG-751: the Fast line's Ultra Fast entry is its whole week like a budget model (its id isn't
  // a budget model, so the plan's line says so).
  const belowMixWeek = (isBudgetModel(meter.model) || isFastPlan(plan)) && week !== undefined && week.share !== null && Number.isFinite(week.share) && week.share < PLAN_MIX.cached;
  const weekOver = belowMixWeek && !safetyCap && !onBudget ? lowCacheNote(week, plan, config) : undefined;
  return {
    kind: "refuse",
    status: 402,
    code: "plan_limit",
    message: weekOver ?? limitMessage(meter.name, now, upgrade ? { plan: upgrade.plan, realTokens: upgrade.limit.realTokens } : undefined, safetyCap, available, belowMixWeek),
    details: {
      plan,
      model: meter.model,
      resetsAt,
      retryAfterSeconds: Math.max(1, Math.ceil((weekEnd(now) - now) / 1000)),
      countedUsed: meter.counted,
      countedLimit: meter.limit,
      fallback,
      ...(upgrade ? { upgradeUrl: UPGRADE_URL, upgradePlan: upgrade.plan } : {}),
    },
  };
}

function includedNames(capacity: PlanCapacity, config: PlanDecisionConfig, extra?: PlanExtra, now: number = Date.now()): string[] {
  return capacityLimits(capacity, config, extra, now).map((limit) => limit.name);
}

/** Real tokens a counted amount stands for at the plan mix. */
export function realFromCounted(counted: number, cachedTokenWeight: number): number {
  return counted / countedFactor(cachedTokenWeight);
}

/**
 * The 80% warning for a meter, when it is at or past WARN_SHARE (and not used up): its text, in
 * real tokens at the plan mix. Undefined below it. Whether it was shown already this week is the
 * caller's (AccountObject.claimPlanNotice).
 */
export function warningFor(meter: ModelMeter): string | undefined {
  if (meter.limit <= 0 || meter.counted < meter.limit * WARN_SHARE || meter.counted >= meter.limit) return undefined;
  const usedReal = (meter.counted / meter.limit) * meter.realLimit;
  return warningNotice(meter.name, usedReal, meter.realLimit);
}

/**
 * The values the plan_80 email fills in (user-emails.ts): the share of the meter used, the
 * percentage only, never a token count.
 */
export function warningEmailValues(meter: ModelMeter): { share: string } {
  return {
    share: String(Math.min(99, Math.max(80, Math.floor((meter.counted / Math.max(1, meter.limit)) * 100)))),
  };
}

export { PLAN_MIX_LABEL, timeLeft };

// ─── Showing a notice in the tool ────────────────────────────────────────────

/** How a notice starts (the admin notice and CLI lines still read it as the service's). */
export const NOTICE_PREFIX = "[dl.new] ";

/**
 * The response carrying `notices` out of band: `x-dl-notice` (printable ASCII, the notices joined)
 * for clients that read headers. The body is passed through untouched: dl never writes into the
 * model's answer (ENG-1136, a buyer cancelled over an "[dl.new] invite a friend" line inside one).
 * Error answers and a notice-less call are passed through as they are.
 */
export async function withNotices(response: Response, notices: readonly string[], _model?: string): Promise<Response> {
  if (notices.length === 0 || response.status !== 200) return response;
  const headers = new Headers(response.headers);
  headers.set("x-dl-notice", notices.join(" ").replace(/[^\x20-\x7e]/g, ""));
  headers.delete("content-length");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
