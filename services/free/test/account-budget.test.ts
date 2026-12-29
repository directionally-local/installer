import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, completion, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, FakeStripe, PAGE_STATE, PAID_VARS, githubRoundTrip, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { planBudgetMeter, planBudgetUsed } from "../src/plans.js";
import { DEEPSEEK_MODEL } from "../src/models.js";
import { planBudgetView } from "../src/plan-usage.js";
import { PLAN_METER_MODELS } from "../src/plan-route.js";
import { readFreeConfig } from "../src/config.js";

/**
 * ENG-444: `/web/account`'s `budget` is the shared weekly budget as the plan meter enforces it
 * (planBudgetUsed / capacityBudgetMeter), so /usage displays the service's number instead of
 * re-deriving it from `limits` (Σ countedUsed × rate).
 */

const DAY = 86_400_000;
const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test" };
const GLM_KEYS = { ...KEYS, DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "on", OPENRELAY_API_KEY: "or_test", OPENRELAY_STATUS: "on" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...KEYS, ...vars });

let ips = 0;
const ip = () => `10.44.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...vars });
  await service.signIn({ id: 100, login: "alice" });
  return service;
}

/**
 * Makes account 100 a paying subscriber on `tier`: the subscription row carries the tier too, so
 * the billing mirror /web/account reads (`plan.id`, `plan.status`) has it (setPlanTier alone is
 * only the meter's meta and leaves `billing().tier` null).
 */
async function subscribe(service: Service, tier: "lite" | "starter" | "plus" | "max" | "fast20", githubId = 100, extra: { trial?: { trialing: boolean; trialEnd: number | null } } = {}): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier, ...extra });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** A dl.new web session for `user` (the /web/* routes' caller). */
async function webSession(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function accountView(service: Service, web: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/web/account", { token: web, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

async function apiKey(service: Service, web: string): Promise<string> {
  const made = await service.request("POST", "/web/api-keys", { token: web, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return ((await made.json()) as { key: string }).key;
}

const chat = (service: Service, token: string, model: string, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), headers, body: { model, messages: [{ role: "user", content: "hello" }] } });

const rateLimited = () => Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "3" } });

describe("ENG-444: /web/account budget", () => {
  it("sends the shared budget for Starter, Plus and Max, matching planBudgetUsed / planBudgetMeter", async () => {
    const expectedUnits: Record<string, number> = { starter: 4_273_333, plus: 19_230_000, max: 64_100_000 };
    const expectedModels: Record<string, string[]> = {
      starter: [MODEL, HY4, GLM],
      plus: [MODEL, KIMI, HY4, GLM],
      max: [MODEL, KIMI, HY4, GLM],
    };
    for (const plan of ["starter", "plus", "max"] as const) {
      const service = await world();
      await subscribe(service, plan);
      const web = await webSession(service, { id: 100, login: "alice" });
      const key = await apiKey(service, web);
      service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
      const response = await chat(service, key, MODEL);
      assert.equal(response.status, 200, await response.clone().text());
      const me = await accountView(service, web);
      const cfg = config();
      const units = planBudgetMeter(plan, cfg).units;
      assert.equal(units, expectedUnits[plan], `${plan} limitUnits`);
      // The request was counted 286 tokens (200 fresh + 76 cached + 10 output).
      assert.equal(me.limits.find((l: any) => l.model === MODEL).countedUsed, 286);
      assert.ok(me.budget, `${plan} has a budget`);
      assert.deepEqual(me.budget, {
        usedUnits: 286,
        limitUnits: units,
        usedShare: 286 / units,
        spent: Math.round(286 / 0.0641),
      });
      const st = await service.account(100).planState(service.clock.now, PLAN_METER_MODELS);
      assert.equal(me.budget.usedUnits, Math.round(planBudgetUsed(plan, st.counted, cfg, st.budgetDrawnUnits)));
      assert.equal(me.budget.spent, Math.round(me.budget.usedUnits / 0.0641));
      assert.equal(me.budget.usedShare, me.budget.usedUnits / me.budget.limitUnits);
      // Existing fields are unchanged.
      assert.ok(Array.isArray(me.limits));
      assert.deepEqual(me.limits.map((l: any) => l.model), expectedModels[plan]);
      assert.equal(me.limits[0].countedUsed, 286);
      assert.equal(me.plan.id, plan);
    }
  });

  it("charges the budget at the requested model's rate: GLM asked, DeepSeek's fallback serves", async () => {
    const service = await world(GLM_KEYS);
    await subscribe(service, "plus");
    const web = await webSession(service, { id: 100, login: "alice" });
    const key = await apiKey(service, web);
    service.setDeepInfra(rateLimited);
    service.setOpenRelay(rateLimited);
    service.setLuminal(() => completion(luminalUsage(30_000, 0)));
    const response = await chat(service, key, GLM);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("x-dl-fallback"), MODEL, "DeepSeek answered, not the GLM asked for");
    const me = await accountView(service, web);
    // The DeepSeek meter row records the model that answered...
    assert.equal(me.limits.find((l: any) => l.model === MODEL).countedUsed, 30_000);
    // ...but the budget draws at the GLM rate the person asked for: 30,000 x 10/3 = 100,000.
    assert.equal(me.budget.usedUnits, 100_000);
    assert.equal(me.budget.limitUnits, 19_230_000);
    assert.equal(me.budget.usedShare, 100_000 / 19_230_000);
    assert.equal(me.budget.spent, Math.round(100_000 / 0.0641));
  });

  it("budget is null when there is nothing to show", async () => {
    // (a) an account with no paid plan.
    const noPlan = await world();
    const noPlanWeb = await webSession(noPlan, { id: 100, login: "alice" });
    const noPlanMe = await accountView(noPlan, noPlanWeb);
    assert.equal(noPlanMe.budget, null);

    // (a2) a Lite plan: one model (DeepSeek only), so no shared budget (ENG-882).
    const lite = await world();
    await subscribe(lite, "lite");
    const liteWeb = await webSession(lite, { id: 100, login: "alice" });
    const liteMe = await accountView(lite, liteWeb);
    assert.equal(liteMe.plan.id, "lite");
    assert.equal(liteMe.budget, null);

    // (b) a Fast-only plan.
    const fast = await world();
    await subscribe(fast, "fast20");
    const fastWeb = await webSession(fast, { id: 100, login: "alice" });
    const fastMe = await accountView(fast, fastWeb);
    assert.equal(fastMe.plan.id, "fast20");
    assert.equal(fastMe.budget, null);

    // (c) a card trialing plan.
    const trialing = await world();
    await subscribe(trialing, "plus", 100, { trial: { trialing: true, trialEnd: trialing.clock.now + 30 * DAY } });
    const trialingWeb = await webSession(trialing, { id: 100, login: "alice" });
    const trialingMe = await accountView(trialing, trialingWeb);
    assert.equal(trialingMe.plan.trialing, true, "the plan is still in its trial");
    assert.equal(trialingMe.budget, null);
  });

  it("planBudgetView: null when budgetOn is false or a trial is shown; shows while DeepSeek is uncapped", () => {
    const cfg = config();
    const state = {
      tier: "plus" as const,
      seats: 1,
      plans: [{ tier: "plus" as const, seats: 1 }],
      paidSince: 1,
      fallback: true,
      counted: {},
      bonusUsd: 0,
      trial: null,
      converting: false,
      freePlan: false,
      lapseStart: null,
      costTokensUsed: 0,
      costUsdUsed: 0,
      deepseekTestSpendUsd: 0,
      deepseekGuardLatched: false,
      deepseekTestLatchGuardUsd: 0,
      deepseekTestBudgetUnits: 0,
      deepseekTestCounted: 0,
    };
    assert.deepEqual(planBudgetView({ state, config: cfg }), { usedUnits: 0, limitUnits: 19_230_000, usedShare: 0, spent: 0 });
    assert.equal(planBudgetView({ state, config: cfg, budgetOn: false }), null);
    assert.equal(planBudgetView({ state, config: cfg, trial: true }), null);
    assert.deepEqual(planBudgetView({ state, config: cfg, uncapped: true }), { usedUnits: 0, limitUnits: 19_230_000, usedShare: 0, spent: 0 });
    assert.equal(planBudgetView({ state: { ...state, tier: "none", plans: [] }, config: cfg }), null);
    // Lite is a one-model plan (planSharesBudget false): not a shared budget.
    const lite = { ...state, tier: "lite" as const, plans: [{ tier: "lite" as const, seats: 1 }] };
    assert.equal(planBudgetView({ state: lite, config: cfg }), null);

    // ENG-1119: once capped, the exempt uncapped units are subtracted from the enforced counted budget.
    const cappedState = {
      ...state,
      counted: { [DEEPSEEK_MODEL]: 6_100_000 },
      budgetDrawnUnits: 6_100_000_000,
      deepseekTestBudgetUnits: 4_000_000_000,
      costTokensUsed: 60_000_000,
    };
    assert.deepEqual(planBudgetView({ state: cappedState, config: cfg }), {
      usedUnits: 2_100_000,
      limitUnits: 19_230_000,
      usedShare: Math.min(1, 2_100_000 / 19_230_000),
      spent: Math.round(2_100_000 / 0.0641),
    });
    // While uncapped the bar reads the week's real tokens used (60M * 0.0641).
    assert.deepEqual(planBudgetView({ state: cappedState, config: cfg, uncapped: true }), {
      usedUnits: 3_846_000,
      limitUnits: 19_230_000,
      usedShare: 0.2,
      spent: 60_000_000,
    });
    // An earlier week keeps no exemption.
    assert.deepEqual(planBudgetView({ state: cappedState, config: cfg, currentWeek: false }), {
      usedUnits: 6_100_000,
      limitUnits: 19_230_000,
      usedShare: Math.min(1, 6_100_000 / 19_230_000),
      spent: Math.round(6_100_000 / 0.0641),
    });
  });
});
