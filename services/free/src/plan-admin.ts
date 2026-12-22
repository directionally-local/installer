/**
 * Admin: one account's plan meters, and what the next DeepSeek request would get
 * (`GET /admin/people/:githubId/plan`). Read-only.
 *
 * Why it exists: the numbers a customer's own plan page draws live in the Account Durable Object
 * alone, and no admin route could read them, so a report like ENG-428 (a customer refused, while
 * the usage view disagreed with the refusal) could not be looked at from our side. This route
 * shows the per-model meters and the shared budget as the plan page reads them, what the plan
 * route answers for DeepSeek, whether a grant would carry a refused request, and the reservation's
 * two walls (the model's counted tokens, the shared budget), so the refusal and the counters can
 * be compared in one read.
 */
import { account, directory, modelAvailable, type Ctx, type Runtime } from "./app.js";
import type { FreeConfig } from "./config.js";
import { apiError, json } from "./errors.js";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL, modelById } from "./models.js";
import { capacityBudget, capacityBudgetMeter, capacityCostCeiling, capacityCounted, capacityLimits, countedFactor, planBudgetUsed, planForModel, standardPlanOf, type Plan } from "./plans.js";
import { PLAN_METER_MODELS, planRoute, tokenMeter } from "./plan-route.js";

export async function adminPersonPlan(c: Ctx, githubId: number, config: FreeConfig, gate: Runtime, now: number): Promise<Response> {
  const person = await directory(c).getPerson(githubId);
  if (!person) return apiError(404, "not_found", "No such person.");
  const accountObject = account(c, githubId);
  // The same effective config the person's own requests are metered with (ENG-331: a listed
  // account is on per-model caps instead of the shared budget until its moment).
  const until = config.planStackedUntil[String(githubId)];
  const stacked = until !== undefined && now < until;
  const state = await accountObject.planState(now, PLAN_METER_MODELS, config);
  // ENG-745/ENG-753: each grant's allowances, budget and caps scale with its own seats (the
  // capacity functions do it from the base config).
  const planConfig = config;
  const meters = await accountObject.meters(now);
  const counted = state.counted;
  const plan = state.tier === "none" ? null : state.tier;
  // ENG-751/ENG-753: every grant's summed limits (one bar per model).
  const limits = plan === null ? [] : capacityLimits(state, planConfig, state.extra, now);
  // The Standard-line grants carry the shared budget and the real-token guard.
  const standardPlan: Plan | undefined = standardPlanOf(state);
  const budgetOn = standardPlan !== undefined && config.planBudgetOn !== false && !stacked;
  const budget = standardPlan === undefined ? null : capacityBudget(state, planConfig, state.extra, now) ?? null;
  const budgetUsed = standardPlan === undefined ? 0 : planBudgetUsed(standardPlan, counted, planConfig, state.budgetDrawnUnits ?? undefined);
  // What the next request for DeepSeek gets: the Standard entry when the account has it, else the
  // Ultra Fast entry (a Fast-only account), with its own plan and transition-week count.
  const standardDeepseek = limits.some((entry) => entry.model === DEEPSEEK_MODEL);
  const routeModel = standardDeepseek ? modelById(DEEPSEEK_MODEL)! : modelById(ULTRAFAST_MODEL)!;
  const routePlan: Plan | undefined = plan === null ? undefined : (planForModel(state, routeModel.id) ?? plan);
  const routeState = routeModel.id === ULTRAFAST_MODEL && standardPlan === undefined
    ? { ...state, counted: { ...state.counted, [ULTRAFAST_MODEL]: capacityCounted(state, ULTRAFAST_MODEL, state.counted) } }
    : state;
  const routed = plan === null || routePlan === undefined || stacked
    ? null
    : await planRoute({ plan: routePlan, state: routeState, requested: routeModel, agent: undefined, config: planConfig, deepseekAvailable: modelAvailable(routeModel, config, gate), gate, grantBonus: (projection) => directory(c).gpt6BonusGrant(githubId, projection), now });
  const limit = plan === null ? undefined : limits.find((entry) => entry.model === routeModel.id);
  const routeUsed = capacityCounted(state, routeModel.id, counted);
  const ceiling = standardPlan === undefined ? undefined : capacityCostCeiling(state, planConfig, now);
  const guard = plan === null ? [] : await accountObject.costGuard(now);
  const mine = guard.find((row) => row.plan === plan);
  const reservation = limit === undefined
    ? null
    : {
        model: limit.model,
        countedUsed: routeUsed,
        countedLimit: limit.countedTokens,
        usedShare: limit.countedTokens > 0 ? Math.min(1, routeUsed / limit.countedTokens) : null,
        // The meter the request path hands the reservation, budget and real-token guard included (or not).
        meter: tokenMeter(
          { model: limit.model, name: limit.name, counted: routeUsed, limit: limit.countedTokens, realLimit: limit.realTokens },
          config.cachedTokenWeight,
          budgetOn && standardPlan !== undefined ? capacityBudgetMeter(state, planConfig, state.extra, now) : undefined,
          standardPlan !== undefined ? capacityCostCeiling(state, planConfig, now) : undefined,
        ),
      };
  return json({
    githubId,
    login: person.login,
    plan,
    seats: state.seats,
    stackedUntil: stacked ? new Date(until).toISOString() : null,
    budgetOn,
    // ENG-317: the plan's weekly real-token guard: its fixed cap, this week's real DeepSeek tokens
    // and their plan-mix dollar cost, and what the guard did (observe's would-stops, enforce's stops).
    cost: {
      // ENG-631: the mode this plan is actually held to (a per-plan override wins).
      guardMode: ceiling?.mode ?? config.planCostGuard,
      limitRealTokens: ceiling?.limitRealTokens ?? null,
      usedTokens: state.costTokensUsed,
      usedUsd: state.costUsdUsed,
      usedShare: ceiling && ceiling.limitRealTokens > 0 ? Math.min(1, state.costTokensUsed / ceiling.limitRealTokens) : null,
      wouldStops: mine?.wouldStop ?? 0,
      stops: mine?.stops ?? 0,
    },
    // ENG-992: this week's provider-side cache health per serving provider (counts only): continuations
    // that reported cached tokens 0 are provider cache-miss signals; a failover loses the cache by design.
    cacheHealth: await accountObject.cacheHealth(now),
    budget: budget && {
      countedUsed: budgetUsed,
      countedLimit: budget.countedUnits,
      usedShare: budget.countedUnits > 0 ? budgetUsed / budget.countedUnits : null,
      realLimit: budget.realUnits,
      usedReal: budgetUsed / countedFactor(config.cachedTokenWeight),
      rates: budget.rates,
    },
    models: limits.map((entry) => {
      const row = meters.models.find((meter) => meter.model === entry.model);
      const used = Math.max(0, capacityCounted(state, entry.model, counted) - (row?.trialCounted ?? 0));
      return {
        model: entry.model,
        name: entry.name,
        countedUsed: used,
        countedLimit: entry.countedTokens,
        realLimit: entry.realTokens,
        share: entry.countedTokens > 0 ? Math.min(1, used / entry.countedTokens) : null,
        // What the customer's own page would draw for this model: counted over the meter, as real
        // tokens at the plan mix. On a plan with a shared budget this is not the week's spend: the
        // budget can be spent while this row still reads part full (and sits above 100% once a
        // grant served past the meter, ENG-428).
        page: {
          usedAtPlanMix: entry.countedTokens > 0 ? Math.round((used / entry.countedTokens) * entry.realTokens) : 0,
          state: used >= entry.countedTokens ? "used_up" : used >= entry.countedTokens * 0.8 ? "warning" : "ok",
          countedThisWeek: row?.counted ?? 0,
          prompt: row?.prompt ?? 0,
          cached: row?.cached ?? 0,
          output: row?.output ?? 0,
          requests: row?.requests ?? 0,
        },
      };
    }),
    grants: (await accountObject.tokenGrants(now)).map((grant) => ({ id: grant.id, model: grant.model, tokens: grant.tokens, used: grant.used, left: grant.left, expiresAt: new Date(grant.expiresAt).toISOString() })),
    // ENG-726: tokens/used are counted units like grants; history includes spent and expired rows.
    grantHistory: (await accountObject.tokenGrantHistory(now)).map((row) => ({ id: row.id, model: row.model, tokens: row.tokens, used: row.used, createdAt: new Date(row.createdAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(), status: row.status })),
    // The plan route's own answer for DeepSeek, then what the request path does with it: a
    // refusal a grant can still carry (it comes off the grant, never the plan's week), and the
    // reservation's walls for a served request.
    deepseek: await (async (): Promise<Record<string, unknown> | null> => {
      if (routed === null) return null;
      const grantLeft = await accountObject.grantTokensLeft(now);
      // The grant rule the request path applies after a refusal: a grant with tokens left carries
      // DeepSeek (it comes off the grant, never the plan's week).
      if (routed.kind === "serve") return { kind: "serve", model: routed.model, fellBack: routed.fellBack, reservation };
      // A refusal a grant still carries (the request path's rule): it comes off the grant, so the
      // request is served once, off the grant, and refused after it only when it runs out.
      const carried = grantLeft > 0;
      return {
        kind: "refuse",
        status: routed.status,
        code: routed.code,
        message: routed.message,
        details: routed.details,
        grantLeft,
        carries: carried,
        summary: carried ? `the plan's budget is spent; the request is carried by the grant (${Math.round(grantLeft / countedFactor(config.cachedTokenWeight))} real tokens left)` : "refused: weekly budget spent, no grant left",
      };
    })(),
  });
}
