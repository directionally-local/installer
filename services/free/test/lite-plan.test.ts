import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES } from "./paid-fixtures.js";
import { PLAN_DEFAULTS, PLAN_MODEL_RATES, countedLimit, planBudget, planLimitFor, planLimits, planName, upgradeFor } from "../src/plans.js";
import { planAllowanceText, planDescription } from "../src/plan-prices.js";
import { planCatalog, planUsageView } from "../src/plan-usage.js";
import { GPT6_BONUS_DEFAULTS } from "../src/gpt6-bonus.js";
import { budgetMessage, decide } from "../src/plan-limits.js";
import { planRoute } from "../src/plan-route.js";
import { modelById } from "../src/models.js";

// paid-web.ts loads cloudflare:workers, so import it after the harness has set up the resolver.
const { welcomeValues } = await import("../src/paid-web.js");

/**
 * ENG-454 slice 1: the Lite plan ($3/month, 25M real DeepSeek tokens a week, DeepSeek only).
 * The money decision is company/decisions.md 2026-12-12 (Sina: "i approve $3 for 25m, go for it").
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const config = { ...PLAN_DEFAULTS, ...GPT6_BONUS_DEFAULTS, cachedTokenWeight: 0.02, paidPlans: true };
const NOW = Date.parse("2026-12-12T09:00:00Z");

describe("Lite plan: the numbers (ENG-454)", () => {
  it("gives 25M real DeepSeek a week, enforced at the 95.5% mix (25M x 0.0641 = 1,602,500 counted)", () => {
    assert.equal(PLAN_DEFAULTS["planTokens.lite.deepseek"], 25_000_000);
    assert.equal(PLAN_DEFAULTS["planBudget.lite"], 25_000_000);
    assert.equal(countedLimit(25_000_000, 0.02), 1_602_500);
    const limits = planLimits("lite", config);
    assert.deepEqual(limits.map((limit) => [limit.model, limit.realTokens, limit.countedTokens]), [[MODEL, 25_000_000, 1_602_500]]);
    assert.deepEqual(planBudget("lite", config), { realUnits: 25_000_000, countedUnits: 1_602_500, rates: PLAN_MODEL_RATES });
  });

  it("is DeepSeek only: no Kimi, Hy4 or GLM is in the plan", () => {
    assert.equal(planLimitFor("lite", KIMI, config), undefined);
    assert.equal(planLimitFor("lite", HY4, config), undefined);
    assert.equal(planLimitFor("lite", GLM, config), undefined);
    assert.equal(planName("lite"), "Lite");
  });

  it("sits below Starter on the standard line, so an upgrade points up", () => {
    assert.equal(upgradeFor("lite", MODEL, config)?.plan, "starter");
    // A model Lite doesn't carry points at the first standard plan that does (Kimi is Plus and up).
    assert.equal(upgradeFor("lite", KIMI, config)?.plan, "plus");
  });

  it("writes its allowance as one figure, not a shared budget", () => {
    assert.equal(planAllowanceText("lite", config), "25M DeepSeek a week");
    assert.equal(planDescription(planLimits("lite", config)), "DeepSeek V4.1 Flash 1214 ~25M/week (95.5% caching applied). Weekly limit resets Mon 00:00 UTC.");
    const entry = planCatalog(config, { fullyClaimed: false }, NOW).plans.find((plan) => plan.id === "lite");
    assert.ok(entry);
    assert.deepEqual(entry!.models.map((model) => model.model), [MODEL]);
    assert.match(entry!.models[0]!.text, /~25M\/week \(95\.5% caching applied\)$/);
  });

  it("ENG-985: /v1/usage budgetRates names the rates of the budget models the account's Standard grants include", () => {
    const usage = (state: Record<string, unknown>) =>
      planUsageView({ state: state as any, meters: { models: [], weekStart: NOW, days: [], tools: [], bonusUsd: 0 } as any, config, bonus: { granted: false, fullyClaimed: false }, now: NOW });
    // Plus: DeepSeek, Hy4 and GLM count in the shared budget; Kimi never does
    assert.deepEqual(usage({ tier: "plus", seats: 1 }).budgetRates, { [MODEL]: "1x", [HY4]: "0.667x", [GLM]: "3.33x" });
    // Lite: a one-model plan, no shared budget (planSharesBudget false), so no rates
    assert.deepEqual(usage({ tier: "lite", seats: 1 }).budgetRates, {});
    // Fast-only: no shared budget at all
    assert.deepEqual(usage({ tier: "fast20", seats: 1 }).budgetRates, {});
    // Free: none
    assert.deepEqual(usage({ tier: "none", seats: 1 }).budgetRates, {});
  });

  it("ENG-985: a kept Standard plan still gets its bars when the active plan is Fast (mid-week switch)", () => {
    const kept = planUsageView({
      state: { tier: "fast20", seats: 1, kept: { tier: "plus", until: NOW + 86_400_000 }, plans: [{ tier: "fast20", seats: 1 }, { tier: "plus", seats: 1, kept: true, until: NOW + 86_400_000 }], counted: {} } as any,
      meters: { models: [], weekStart: NOW, days: [], tools: [], bonusUsd: 0 } as any,
      config,
      bonus: { granted: false, fullyClaimed: false },
      now: NOW,
    });
    // the kept Standard grant's models, then the Fast grant's ultrafast entry
    assert.deepEqual(kept.models.map((model: any) => model.model), [MODEL, KIMI, HY4, GLM, "deepseek/deepseek-v4.1-flash-ultrafast"]);
    assert.deepEqual(Object.keys(kept.budgetRates).sort(), [MODEL, HY4, GLM].sort());
  });
});

describe("Lite plan: model admission refuses without a silent fallback (ENG-454)", () => {
  for (const [name, requested, upgrade] of [["Kimi", KIMI, "plus"], ["Hy4", HY4, "starter"], ["GLM", GLM, "starter"]] as const) {
    it(`refuses ${name} with the plan menu and offers the upgrade`, () => {
      const decision = decide({ plan: "lite", requested, counted: {}, fallback: true, deepseekAvailable: true, config, now: NOW });
      assert.equal(decision.kind, "refuse", name);
      if (decision.kind !== "refuse") return;
      assert.equal(decision.details.reason, "not_in_plan");
      assert.equal(decision.details.plan, "lite");
      assert.equal(decision.details.upgradePlan, upgrade);
      assert.match(decision.message, /isn't in your Lite plan/);
    });
  }

  it("serves DeepSeek with the whole 25M still available", () => {
    const decision = decide({ plan: "lite", requested: MODEL, counted: {}, fallback: true, deepseekAvailable: true, config, now: NOW });
    assert.equal(decision.kind, "serve");
    if (decision.kind !== "serve") return;
    assert.equal(decision.model, MODEL);
    assert.equal(decision.meter.limit, 1_602_500);
  });

  it("refuses DeepSeek once the 25M real budget is spent, naming only the Lite allowance", () => {
    const decision = decide({ plan: "lite", requested: MODEL, counted: { [MODEL]: 1_602_500 }, fallback: true, deepseekAvailable: true, config, now: NOW });
    assert.equal(decision.kind, "refuse");
    if (decision.kind !== "refuse") return;
    assert.match(decision.message, /25M DeepSeek a week/);
    assert.doesNotMatch(decision.message, /Hy4|GLM|Kimi|shared|share it/, "a DeepSeek-only plan never names other models");
    // The Starter/Plus/Max budget refusal keeps its shared-budget explanation.
    assert.match(budgetMessage(66_666_667, 66_666_667, NOW, "starter", config), /DeepSeek, Hy4\.1 and GLM share it/);
    assert.doesNotMatch(budgetMessage(25_000_000, 25_000_000, NOW, "lite", config), /Hy4|GLM|Kimi|share it/);
  });
});

describe("Lite plan: no GPT-6 launch bonus (ENG-454)", () => {
  it("refuses the GPT-6 model on a Lite plan instead of granting the bonus", async () => {
    const granted: string[] = [];
    const route = await planRoute({
      plan: "lite",
      state: { tier: "lite", fallback: true } as any,
      requested: modelById("gpt-6.1-sol")!,
      agent: undefined,
      config: { ...config, gpt6Bonus: true, gpt6PresendGuard: "enforce", openaiCreditUsd: 5000, planCostGuard: "observe", gpt6BonusWeeklyUsd: 2, gpt6BonusDelayHours: 0, gpt6BonusEndsAt: undefined, gpt6BonusMaxOutputTokens: 4000, gpt6BonusRunRateUsdPerWeek: undefined } as any,
      deepseekAvailable: true,
      gate: { openaiCreditUsedUsd: 0, openaiWeekCreditUsd: 2000 },
      grantBonus: async () => {
        granted.push("called");
        return { granted: true };
      },
      now: NOW,
    });
    assert.equal(route.kind, "refuse");
    if (route.kind !== "refuse") return;
    assert.match(route.message, /isn't included in Lite/);
    assert.deepEqual(granted, [], "never grants a bonus on Lite");
    // The usage view doesn't advertise a bonus the plan can't use.
    const usage = planUsageView({
      state: { tier: "lite", fallback: true } as any,
      meters: { models: [], weekStart: NOW, days: [], tools: [], bonusUsd: 0 } as any,
      config,
      bonus: { granted: true, fullyClaimed: false },
      now: NOW,
    });
    assert.equal(usage.bonus.enabled, false);
    // ENG-882: Lite's one DeepSeek allowance is its own meter, not a shared budget.
    assert.equal(usage.budget, null);
  });
});

describe("Lite plan: buying it end to end (ENG-454)", () => {
  it("Checkout → webhook → a $3 Lite account, DeepSeek served, the welcome line names Lite and 25M", async () => {
    const service = await createService({ ...PAID_VARS, DL_ONLY: "false", CARD_TRIAL: "false" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    const stripe = new FakeStripe(service);
    const session = await buy(service, stripe, "lite", "lite@example.com");
    assert.equal(session.price, PRICES.lite);
    assert.equal(session.coupon, null, "no launch coupon on Lite");
    assert.equal(session.amount_total, 300);
    const signedIn = await emailSignIn(service, "lite@example.com", session.id);
    await service.settle();
    // The paid account is on Lite, with one DeepSeek bar at 25M.
    const me = (await (await service.request("GET", "/web/account", { token: signedIn.token, headers: DL })).json()) as any;
    assert.match(me.plan.description, /^DeepSeek V4\.1 Flash 1214 ~25M\/week \(95\.5% caching applied\)/);
    assert.deepEqual(me.limits.map((bar: any) => [bar.model, bar.tokensPerWeek]), [[MODEL, 25_000_000]]);
    // The welcome copy names Lite and 25M, and offers no launch bonus.
    const welcome = welcomeValues("lite", config, false);
    assert.equal(welcome.plan, "dl.new Lite");
    assert.equal(welcome.limits, "25M DeepSeek a week (95.5% caching applied)");
    assert.equal(welcome.bonus, "");
    assert.equal(welcome.promo, "");
  });
});

describe("Lite plan: /v1/plans (ENG-454)", () => {
  it("returns Lite at $3 with only DeepSeek, and no launch-offer price", async () => {
    const service = await createService({ ...PAID_VARS, DL_ONLY: "false" });
    service.clock.now = NOW;
    const response = await service.request("GET", "/v1/plans");
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    const lite = body.plans.find((plan: any) => plan.id === "lite");
    assert.ok(lite, JSON.stringify(body.plans.map((plan: any) => plan.id)));
    assert.equal(lite.priceUsd, 3);
    assert.equal(lite.promoPriceUsd, null, "Lite never gets the launch offer");
    assert.deepEqual(lite.models.map((model: any) => model.model), [MODEL]);
    assert.equal(lite.models[0].realTokensPerWeek, 25_000_000);
  });
});
