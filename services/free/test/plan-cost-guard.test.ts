import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, adminSignIn, completion, createService, luminalUsage, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig } from "../src/config.js";
import { PLAN_COST_DEFAULTS, countedLimit, planBudgetMeter, planCostCeiling, planLimits, usdPerMillionReal, type Plan } from "../src/plans.js";
import { PAID_VARS } from "./paid-fixtures.js";
import type { ReserveMeter } from "../src/account-object.js";

/**
 * ENG-317 v2: the weekly real-token guard on the standard plans. The counted-token budgets, the
 * budget rates and every user-facing token number stay as they are; a per-account weekly
 * accumulator of the real DeepSeek tokens (prompt + completion) of each settled request stops a
 * plan's DeepSeek requests only when that week's real tokens reach the plan's fixed cap. The cap
 * is a real-token count, so it is identical for every cache profile and every upstream. The
 * plan-mix dollar cost is recorded for the admin margin view only, never the gate.
 */

const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "openai-test-key", LUMINAL_API_KEY: "luminal-test-key", OPENRELAY_API_KEY: "openrelay-test-key", OPENRELAY_STATUS: "on" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...KEYS, ...vars });

/** The serving upstreams' credit prices (models.ts): DeepInfra's DeepSeek and Luminal's. */
const DEEPINFRA = { input: 0.2, cached: 0.006, output: 0.6 };
const LUMINAL = { input: 0.1425, cached: 0.0029, output: 0.57 };
const LIMITS = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };

/**
 * One request at a pathological 98.4% cache: 20M real tokens, 98.4% cached, 0.9% fresh, 0.7%
 * output. Counted 713,600.
 */
const PER_REQUEST = { promptTokens: 19_860_000, completionTokens: 140_000, cachedTokens: 19_680_000, costUsd: undefined };
const PER_REQUEST_COUNTED = 713_600;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model = MODEL) => service.request("POST", "/v1/chat/completions", { token, body: { model, messages: [{ role: "user", content: "hello" }] } });

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

/** Makes an account a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "lite" | "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** A standard plan's reservation meter, with the plan's shared budget and its real-token guard. */
function planMeter(plan: "starter" | "plus" | "max", cfg: ReturnType<typeof config>, model = MODEL) {
  const limit = planLimits(plan, cfg).find((entry) => entry.model === model)!;
  return {
    kind: "tokens" as const,
    model,
    limit: limit.countedTokens,
    cachedTokenWeight: cfg.cachedTokenWeight,
    budget: planBudgetMeter(plan, cfg),
    cost: planCostCeiling(plan, cfg),
  };
}

/** A Max model's reservation meter, with the plan's shared budget and its real-token guard. */
function maxMeter(cfg: ReturnType<typeof config>, model = MODEL) {
  return planMeter("max", cfg, model);
}

async function reserve(account: any, service: Service, meter: ReserveMeter, prices: { input: number; cached: number; output: number }, provider: "deepinfra" | "luminal", promptEstimate = 20_000_000, model = MODEL) {
  return account.reserve({ pool: "deepseek", promptEstimate, requestedMaxTokens: 0, limits: LIMITS, now: service.clock.now, provider, model, meter, creditPrices: prices });
}

async function settle(account: any, service: Service, reservationId: string, usage = PER_REQUEST, charged = PER_REQUEST_COUNTED, prices = DEEPINFRA, reportedUsd?: number) {
  return account.settle({
    reservationId,
    charged,
    costUsd: 0,
    rawTokens: usage.promptTokens + usage.completionTokens,
    usage,
    meter: { tool: "autopilot", failover: false, bonus: false },
    limits: LIMITS,
    now: service.clock.now,
    credit: { ...(reportedUsd !== undefined ? { reportedUsd } : {}), prices },
  });
}

/** Reserves and settles one request at a time until the account refuses one. */
async function runUntilRefused(account: any, service: Service, meter: ReturnType<typeof maxMeter>, prices: { input: number; cached: number; output: number }, provider: "deepinfra" | "luminal") {
  let admitted = 0;
  for (let i = 0; i < 300; i++) {
    const reserved = await reserve(account, service, meter, prices, provider);
    if (!reserved.ok) return { admitted, refused: reserved };
    await settle(account, service, reserved.reservationId, PER_REQUEST, PER_REQUEST_COUNTED, prices);
    admitted++;
  }
  throw new Error("never refused");
}

describe("ENG-317: the weekly real-token guard's numbers", () => {
  it("defaults to 120M / 343M / 1.03B real DeepSeek tokens a week", () => {
    assert.deepEqual([PLAN_COST_DEFAULTS["planCost.starter"], PLAN_COST_DEFAULTS["planCost.plus"], PLAN_COST_DEFAULTS["planCost.max"]], [120_000_000, 343_000_000, 1_030_000_000]);
    const cfg = config();
    assert.equal(planCostCeiling("starter", cfg)!.limitRealTokens, 120_000_000);
    assert.equal(planCostCeiling("plus", cfg)!.limitRealTokens, 343_000_000);
    assert.equal(planCostCeiling("max", cfg)!.limitRealTokens, 1_030_000_000);
    assert.equal(planCostCeiling("max", cfg)!.mode, "observe");
  });

  it("is runtime-settable through PLAN_COST_* and PLAN_COST_GUARD", () => {
    const cfg = config({ PLAN_COST_STARTER: "1000", PLAN_COST_PLUS: "2000", PLAN_COST_MAX: "3000", PLAN_COST_GUARD: "enforce" });
    assert.equal(planCostCeiling("starter", cfg)!.limitRealTokens, 1000);
    assert.equal(planCostCeiling("plus", cfg)!.limitRealTokens, 2000);
    assert.equal(planCostCeiling("max", cfg)!.limitRealTokens, 3000);
    assert.equal(planCostCeiling("max", cfg)!.mode, "enforce");
  });

  it("has no ceiling for the Fast line, the team tiers, the Free plan, a zero cap or mode off", () => {
    const cfg = config();
    assert.equal(planCostCeiling("fast60", cfg), undefined);
    // A team tier is a Plan like a standard one, but its caps are its own per-model meters: the
    // cost guard's config has no team entries, so a team account must never be refused by it.
    assert.equal(planCostCeiling("team", cfg), undefined);
    assert.equal(planCostCeiling("team_plus", cfg), undefined);
    assert.equal(planCostCeiling("team_max", cfg), undefined);
    assert.equal(planCostCeiling("free" as unknown as Plan, cfg), undefined);
    assert.equal(planCostCeiling("max", config({ PLAN_COST_GUARD: "off" })), undefined);
    assert.equal(planCostCeiling("max", config({ PLAN_COST_MAX: "0" })), undefined);
  });

  it("keeps the counted-token budgets and the user-facing numbers exactly as they were", () => {
    const cfg = config();
    assert.equal(countedLimit(1_000_000_000, cfg.cachedTokenWeight), 64_100_000);
    assert.equal(planLimits("max", cfg).find((entry) => entry.model === MODEL)!.realTokens, 1_000_000_000);
  });
});

describe("ENG-317: the guard through the Account object", () => {
  it("leaves a 95.5%-cache Max week alone: 1B real tokens are under the 1.03B cap", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config();
    const meter = maxMeter(cfg);
    const usage = { promptTokens: 993_000_000, completionTokens: 7_000_000, cachedTokens: 955_000_000, costUsd: undefined };
    const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 1_000_000_000);
    assert.equal(reserved.ok, true);
    await settle(account, service, reserved.reservationId, usage, 64_100_000, DEEPINFRA);
    const state = await account.planState(service.clock.now, [MODEL]);
    assert.equal(state.costTokensUsed, 1_000_000_000);
    // Priced at the serving upstream's credit prices (DeepInfra here), at the 95.5% plan mix.
    const perMillion = usdPerMillionReal(DEEPINFRA);
    assert.ok(Math.abs(state.costUsdUsed - (1_000_000_000 / 1_000_000) * perMillion) < 1e-9, String(state.costUsdUsed));
    // The counted cap (64.1M) binds before the real-token cap: the next DeepSeek request is
    // refused by the token meter, not by the cost guard.
    const next = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(next.ok, false);
    assert.equal(next.code, "plan_limit");
    assert.equal(next.cost, undefined);
  });

  it("refuses by the token meter, not the cost guard, when both are over", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const meter = maxMeter(cfg);
    // A 95.5%-cache week: 1B real tokens, counted just under the 64.1M cap.
    const first = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 1_000_000_000);
    assert.equal(first.ok, true);
    await settle(account, service, first.reservationId, { promptTokens: 993_000_000, completionTokens: 7_000_000, cachedTokens: 955_000_000, costUsd: undefined }, 63_000_000, DEEPINFRA);
    let state = await account.planState(service.clock.now, [MODEL]);
    assert.equal(state.costTokensUsed, 1_000_000_000);
    // 1B real is under the 1.03B cap, so a 40M-prompt request with nothing in flight is admitted
    // (the counted meter still has 1.1M of room) and pushes the week's settled real tokens to 1.04B.
    const second = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 40_000_000);
    assert.equal(second.ok, true);
    await settle(account, service, second.reservationId, { promptTokens: 39_700_000, completionTokens: 300_000, cachedTokens: 38_200_000, costUsd: undefined }, 1_100_000, DEEPINFRA);
    state = await account.planState(service.clock.now, [MODEL]);
    assert.equal(state.costTokensUsed, 1_040_000_000);
    assert.equal(state.counted[MODEL], 64_100_000);
    // Both guards now fail: the counted meter is at its 64.1M cap and the week's real tokens are
    // past 1.03B. The counted/budget guard is the lower one, so it is the reason: not cost.
    const refused = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "plan_limit");
    assert.notEqual(refused.cost, true);
    assert.equal(refused.cost, undefined);
  });

  it("stops a 98.4%-cache Max week at 1.03B real tokens, with cost: true", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const { admitted, refused } = await runUntilRefused(account, service, maxMeter(cfg), DEEPINFRA, "deepinfra");
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "plan_limit");
    assert.equal(refused.cost, true);
    // 52 x 20M = 1.04B: the 52nd crosses the cap because a request with nothing in flight goes
    // through while any of the cap is left.
    assert.equal(admitted, 52);
    const state = await account.planState(service.clock.now, [MODEL]);
    assert.ok(state.costTokensUsed >= 1_030_000_000, String(state.costTokensUsed));
    assert.ok(state.costTokensUsed <= 1_030_000_000 + 20_000_000, String(state.costTokensUsed));
    // The counted-token cap is untouched: the guard, not the token meter, stopped it.
    assert.ok(state.counted[MODEL]! < 64_100_000, String(state.counted[MODEL]));
  });

  it("holds in-flight requests' real tokens against the cap", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    // A non-binding counted meter and no shared budget, so the real-token cost guard is the
    // guard that refuses: the counted meter holds each reservation's full prompt estimate.
    const meter: ReserveMeter = { kind: "tokens", model: MODEL, limit: 10_000_000_000, cachedTokenWeight: cfg.cachedTokenWeight, cost: planCostCeiling("max", cfg) };
    // Three 300M-prompt reservations fit under 1.03B (900M); the fourth (1.2B) does not while
    // the others are in flight.
    for (let i = 0; i < 3; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 300_000_000);
      assert.equal(reserved.ok, true, `reservation ${i + 1}`);
    }
    const fourth = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 300_000_000);
    assert.equal(fourth.ok, false);
    assert.equal(fourth.code, "plan_limit");
    assert.equal(fourth.cost, true);
  });

  it("observe serves the request it would have stopped and counts it", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "observe" });
    const meter = maxMeter(cfg);
    for (let i = 0; i < 52; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
      assert.equal(reserved.ok, true);
      await settle(account, service, reserved.reservationId);
    }
    const before = await account.planState(service.clock.now, [MODEL]);
    assert.ok(before.costTokensUsed >= 1_030_000_000, String(before.costTokensUsed));
    // The request the guard would have stopped is served, and counted as a would-stop.
    const next = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(next.ok, true);
    const counts = await account.costGuard(service.clock.now);
    assert.deepEqual(counts.map((row: any) => [row.plan, row.wouldStop, row.stops]), [["max", 1, 0]]);
  });

  it("admits the same number of real tokens on a cheaper route", async () => {
    const { service } = await world();
    await subscribe(service, "max", 100);
    await service.signIn({ id: 101, login: "bob" });
    await subscribe(service, "max", 101);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const deep = await runUntilRefused(service.account(100), service, maxMeter(cfg), DEEPINFRA, "deepinfra");
    const luminal = await runUntilRefused(service.account(101), service, maxMeter(cfg), LUMINAL, "luminal");
    assert.equal(luminal.admitted, deep.admitted);
    assert.equal(deep.admitted, 52);
  });

  it("records the settled real tokens and the plan-mix cost, not the reported charge", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config();
    const meter = maxMeter(cfg);
    const first = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(first.ok, true);
    // A reported charge does not move the plan-mix record: the admin margin view prices the
    // week's real tokens at the 95.5% plan mix, whatever the provider charged.
    await settle(account, service, first.reservationId, PER_REQUEST, PER_REQUEST_COUNTED, DEEPINFRA, 0.5);
    const state = await account.planState(service.clock.now, [MODEL]);
    assert.equal(state.costTokensUsed, 20_000_000);
    const perMillion = usdPerMillionReal(DEEPINFRA);
    assert.ok(Math.abs(state.costUsdUsed - (20_000_000 / 1_000_000) * perMillion) < 1e-9, String(state.costUsdUsed));
  });

  it("enforces the real-token ceiling in enforce mode for starter, plus and max", async () => {
    const vars = { PLAN_COST_GUARD: "enforce", PLAN_COST_STARTER: "40000000", PLAN_COST_PLUS: "40000000", PLAN_COST_MAX: "40000000" };
    const cfg = config(vars);
    for (const [plan, cap, githubId] of [["starter", 120_000_000, 100], ["plus", 343_000_000, 101], ["max", 1_030_000_000, 102]] as const) {
      // The default cap is the plan's own; the test overrides all three to 40M so two 20M requests
      // reach it and the third is refused.
      assert.equal(planCostCeiling(plan, config())!.limitRealTokens, cap, plan);
      assert.equal(planCostCeiling(plan, cfg)!.limitRealTokens, 40_000_000, plan);
      const { service } = await world(vars);
      if (githubId !== 100) await service.signIn({ id: githubId, login: `user${githubId}` });
      await subscribe(service, plan, githubId);
      const account = service.account(githubId);
      const meter = planMeter(plan, cfg);
      let admitted = 0;
      let refused: any;
      for (let i = 0; i < 10; i++) {
        const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
        if (!reserved.ok) {
          refused = reserved;
          break;
        }
        await settle(account, service, reserved.reservationId);
        admitted++;
      }
      assert.ok(refused, `${plan} was never refused`);
      assert.equal(refused.ok, false, plan);
      assert.equal(refused.code, "plan_limit", plan);
      assert.equal(refused.cost, true, plan);
      // 20M real tokens per request: two admitted (40M), the third crosses the 40M cap.
      assert.equal(admitted, 2, plan);
      const counts = await account.costGuard(service.clock.now);
      const row = counts.find((entry: any) => entry.plan === plan);
      assert.ok(row, `${plan} row missing: ${JSON.stringify(counts)}`);
      assert.ok(row.stops >= 1, `${plan} stops: ${row.stops}`);
    }
  });

  it("a zero-cached continuation still counts its reported real tokens against the guard (no cache-failure rule applied yet)", async () => {
    const vars = { PLAN_COST_GUARD: "enforce", PLAN_COST_MAX: "1000000" };
    const { service } = await world(vars);
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config(vars);
    const meter = maxMeter(cfg);
    const first = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(first.ok, true);
    // A continuation with zero cached tokens: 600k prompt + 10k completion = 610k real tokens,
    // charged 600,000 - 0 + 10,000 + 0 = 610,000.
    const usage = { promptTokens: 600_000, completionTokens: 10_000, cachedTokens: 0, costUsd: undefined };
    await settle(account, service, first.reservationId, usage, 610_000, DEEPINFRA);
    const state = await account.planState(service.clock.now, [MODEL]);
    assert.equal(state.costTokensUsed, 600_000 + 10_000);
    // 610k is under the 1M cap, so the next request is still admitted: the guard does not cut the
    // week on the cache miss alone, and the reservation leaves the accounting unchanged.
    const second = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(second.ok, true);
    const after = await account.planState(service.clock.now, [MODEL]);
    assert.equal(after.costTokensUsed, 610_000);
  });
});

describe("ENG-317: the guard through the API", () => {
  it("refuses past a tiny Max cap with the cost message, and tries no fallback", async () => {
    const { service, token } = await world({ PLAN_COST_GUARD: "enforce", PLAN_COST_MAX: "1000" });
    await subscribe(service, "max");
    // One heavy-cache request: 4M prompt, 3.8M cached, 10 out. That is 4,000,010 real tokens,
    // far past the 1,000-token cap.
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10, 3_800_000)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const used = (await service.account(100).planState(service.clock.now, [MODEL])).costTokensUsed;
    assert.ok(used >= 1000, String(used));
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    // apiError flattens the refusal's details into `error`, so the reason is `error.reason`.
    assert.equal(error.reason, "cost");
    assert.equal(error.realLimit, 1000);
    assert.match(error.message, /^You've used this week's ~1K DeepSeek tokens on Max\. Resets Mon 00:00 UTC/);
    // No fallback: the cost refusal is the answer, and no other model was tried.
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.equal(service.calls.deepinfra.length, 0);
  });

  it("serves a DeepSeek token grant past the cap, and counts no stop", async () => {
    const { service } = await world({ PLAN_COST_GUARD: "enforce" });
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const meter = maxMeter(cfg);
    // Seed the week's real tokens above the cap, one settled request at a time (no refusal).
    for (let i = 0; i < 52; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
      assert.equal(reserved.ok, true);
      await settle(account, service, reserved.reservationId);
    }
    const before = await account.planState(service.clock.now, [MODEL]);
    assert.ok(before.costTokensUsed >= 1_030_000_000, String(before.costTokensUsed));
    // An admin's DeepSeek grant: a top-up reservation carries the request past the cap.
    await account.grantTopup({ id: "grant:eng317-topup", tokens: 30_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * DAY, model: MODEL });
    const served = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(served.ok, true);
    assert.equal(served.source, "topup");
    // The grant served it, so enforce refused nothing: no stop for max (no row at all, since
    // nothing was recorded).
    const counts = await account.costGuard(service.clock.now);
    const max = counts.find((row: any) => row.plan === "max");
    assert.equal(max?.stops ?? 0, 0, JSON.stringify(counts));
    assert.equal(max?.wouldStop ?? 0, 0, JSON.stringify(counts));
  });
});

describe("ENG-317: the guard on the admin views", () => {
  it("shows the guard mode and the three plan caps on /v1/admin/spend", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });
    const admin = await adminSignIn(service.request);
    const spend = (await (await service.request("GET", "/v1/admin/spend", { headers: { cookie: admin } })).json()) as Record<string, any>;
    assert.equal(spend.costGuard, "observe");
    assert.deepEqual(spend.plans.map((row: any) => [row.plan, row.capRealTokens]), [["lite", 25_000_000], ["starter", 120_000_000], ["plus", 343_000_000], ["max", 1_030_000_000]]);
    for (const row of spend.plans) {
      assert.ok(row.usdPerWeek > 0 && row.usdPerMonth > 0, JSON.stringify(row));
      assert.equal(row.usdPerMonth, row.usdPerWeek * (52 / 12));
    }
  });

  it("shows a person's real-token guard on /admin/people/:id/plan", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });
    const admin = await adminSignIn(service.request);
    await service.signIn({ id: 100, login: "alice" });
    await subscribe(service, "max");
    const response = await service.request("GET", "/admin/people/100/plan", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.cost.guardMode, "observe");
    assert.equal(body.cost.limitRealTokens, 1_030_000_000);
    assert.equal(body.cost.usedTokens, 0);
    assert.equal(body.cost.usedUsd, 0);
    assert.equal(body.cost.usedShare, 0);
    assert.equal(body.cost.wouldStops, 0);
    assert.equal(body.cost.stops, 0);
    // The diagnostic reservation meter carries the cap too.
    assert.equal(body.deepseek.reservation.meter.cost.limitRealTokens, 1_030_000_000);
  });
});

describe("ENG-631: the guard's per-plan mode", () => {
  it("gives one plan its own mode and leaves the others' ceilings exactly as they are", () => {
    const base = config();
    const lite = { ...base, planCostGuardByPlan: { lite: "enforce" as const } };
    // Lite enforces at its own 25M real cap while the global mode stays "observe".
    assert.deepEqual(planCostCeiling("lite", base), { limitRealTokens: 25_000_000, mode: "observe", plan: "lite" });
    assert.deepEqual(planCostCeiling("lite", lite), { limitRealTokens: 25_000_000, mode: "enforce", plan: "lite" });
    // The other three plans' decisions are byte-identical to today's.
    for (const plan of ["starter", "plus", "max"] as const) assert.deepEqual(planCostCeiling(plan, lite), planCostCeiling(plan, base), plan);
    // A per-plan "off" drops only that plan's ceiling; the global "off" still silences the rest.
    const plusOff = { ...base, planCostGuardByPlan: { plus: "off" as const } };
    assert.equal(planCostCeiling("plus", plusOff), undefined);
    assert.equal(planCostCeiling("max", plusOff)?.mode, "observe");
    // A per-plan entry still wins over a global "off": the switch is the plan's, not the other way round.
    const globalOff = { ...config({ PLAN_COST_GUARD: "off" }), planCostGuardByPlan: { lite: "enforce" as const } };
    assert.equal(planCostCeiling("max", globalOff), undefined);
    assert.equal(planCostCeiling("lite", globalOff)?.mode, "enforce");
    // The cap itself is untouched: a per-plan mode never changes a limit.
    assert.equal(planCostCeiling("lite", lite)!.limitRealTokens, planCostCeiling("lite", base)!.limitRealTokens);
  });

  it("stops a Lite week at 25M real whatever the cache share, and only once Lite enforces", async () => {
    const { service, token } = await world();
    // A ~99.9%-cached request: 8M real tokens, 7,990,010 prompt+completion, 169,810 counted.
    service.setLuminal(() => completion(luminalUsage(8_000_000, 10, 7_990_000)));
    const liteChat = async (who: string) => {
      const response = await chat(service, who);
      if (response.ok) await service.settle();
      return response;
    };
    // Today (no override): the counted meter binds, so the week runs to ~80M real, not 25M.
    const bob = (await service.signIn({ id: 101, login: "bob" })).access_token;
    await subscribe(service, "lite", 101);
    for (let i = 0; i < 10; i++) assert.equal((await liteChat(bob)).status, 200, `bob request ${i + 1}`);
    const bobState = await service.account(101).planState(service.clock.now, [MODEL]);
    assert.equal(bobState.costTokensUsed, 80_000_100);
    // 80M real is over 3x the 25M the plan advertises: the counted meter (1,602,500) was the guard
    // that bound, not the real-token cap.
    assert.ok(bobState.costTokensUsed > 3 * 25_000_000);
    const bobRefused = await liteChat(bob);
    assert.equal(bobRefused.status, 402);
    // The counted budget is the reason today, not the real-token cap the plan advertises.
    assert.equal((await errorOf(bobRefused)).reason, "budget");
    const bobAfter = await service.account(101).planState(service.clock.now, [MODEL]);
    assert.equal(bobAfter.costTokensUsed, 80_000_100, "nothing more was served");

    // Lite enforces: the same request profile now stops at its 25M real cap.
    const lite = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { planCostGuardByPlan: { lite: "enforce" } } });
    assert.equal(lite.status, 200, await lite.clone().text());
    await subscribe(service, "lite", 100);
    for (let i = 0; i < 4; i++) assert.equal((await liteChat(token)).status, 200, `alice request ${i + 1}`);
    const aliceState = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(aliceState.costTokensUsed, 32_000_040);
    assert.ok(aliceState.counted[MODEL]! < 1_602_500, "the counted meter was never the binding guard");
    const callsBefore = service.calls.luminal.length;
    const refused = await liteChat(token);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    assert.equal(error.reason, "cost");
    assert.equal(error.plan, "lite");
    assert.equal(error.model, MODEL);
    assert.equal(error.realLimit, 25_000_000);
    assert.match(error.message, /^You've used this week's ~25M DeepSeek tokens on Lite\. Resets Mon 00:00 UTC/);
    // No fallback: the cost refusal is the answer.
    assert.equal(service.calls.luminal.length, callsBefore);
    // The admin views read the per-plan mode.
    const admin = await adminCookie(service);
    const view = (await (await service.request("GET", "/admin/people/100/plan", { headers: { cookie: admin } })).json()) as Record<string, any>;
    assert.equal(view.cost.guardMode, "enforce");
    const spend = (await (await service.request("GET", "/v1/admin/spend", { headers: { cookie: admin } })).json()) as Record<string, any>;
    assert.deepEqual(spend.costGuardByPlan, { lite: "enforce" });
    assert.equal(spend.costGuard, "observe", "the global mode is untouched");
  });

  it("leaves a Max week in observe serving past its cap while Lite enforces", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const cfg = { ...config({ PLAN_COST_GUARD: "observe" }), planCostGuardByPlan: { lite: "enforce" as const } };
    const account = service.account(100);
    const meter = maxMeter(cfg);
    for (let i = 0; i < 52; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
      assert.equal(reserved.ok, true, `reservation ${i + 1}`);
      await settle(account, service, reserved.reservationId);
    }
    // Past 1.03B real: still served, still a would-stop — the Lite override does not reach Max.
    const next = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(next.ok, true);
    const counts = await account.costGuard(service.clock.now);
    assert.deepEqual(counts.map((row: any) => [row.plan, row.wouldStop, row.stops]), [["max", 1, 0]]);
  });
});
