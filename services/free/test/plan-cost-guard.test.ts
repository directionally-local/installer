import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, MODEL, adminSignIn, completion, createService, luminalUsage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { PLAN_COST_DEFAULTS, countedLimit, planBudgetMeter, planCostCeiling, planCostDerivation, planLimits, worstLiveRoute } from "../src/plans.js";
import { creditPrices, modelById } from "../src/models.js";
import { PAID_VARS } from "./paid-fixtures.js";

/**
 * ENG-317: the weekly real-cost guard on the standard plans. The counted-token budgets, the budget
 * rates and every user-facing token number stay as they are; a per-account weekly accumulator of
 * the real provider cost of each settled request stops a plan's requests only when that week's
 * real cost reaches the plan's fixed ceiling. A cheaper route never shrinks a token allowance.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4-flash";
const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...KEYS, ...vars });

/** The serving upstreams' credit prices (models.ts): DeepInfra's DeepSeek and Luminal's. */
const DEEPINFRA = { input: 0.2, cached: 0.0059, output: 0.6 };
const LUMINAL = { input: 0.1425, cached: 0.0029, output: 0.57 };
const LIMITS = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };

/**
 * One request at a pathological 98.4% cache: 20M real tokens, 98.4% cached, 0.9% fresh, 0.7%
 * output. Counted 713,600; at DeepInfra's prices $0.236112.
 */
const PER_REQUEST = { promptTokens: 19_860_000, completionTokens: 140_000, cachedTokens: 19_680_000, costUsd: undefined };
const PER_REQUEST_COUNTED = 713_600;
const PER_REQUEST_COST = 0.236112;

let ips = 0;
const ip = () => `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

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
async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** A Max model's reservation meter, with the plan's shared budget and its real-cost guard. */
function maxMeter(cfg: ReturnType<typeof config>, model = MODEL) {
  const limit = planLimits("max", cfg).find((entry) => entry.model === model)!;
  return {
    kind: "tokens" as const,
    model,
    limit: limit.countedTokens,
    cachedTokenWeight: cfg.cachedTokenWeight,
    budget: planBudgetMeter("max", cfg),
    cost: planCostCeiling("max", cfg),
  };
}

async function reserve(account: any, service: Service, meter: ReturnType<typeof maxMeter>, prices: { input: number; cached: number; output: number }, provider: "deepinfra" | "luminal", promptEstimate = 20_000_000, model = MODEL) {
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

describe("ENG-317: the weekly real-cost guard's numbers", () => {
  it("derives each plan's ceiling from its worst-case week, ceil to the cent", () => {
    const cfg = config();
    for (const plan of ["starter", "plus", "max"] as const) {
      const derived = planCostDerivation(plan, cfg).usdPerWeek;
      const ceiling = PLAN_COST_DEFAULTS[`planCost.${plan}`];
      assert.equal(ceiling, Math.ceil(derived * 100) / 100, `${plan}: ${derived}`);
      assert.ok(derived <= ceiling && ceiling < derived + 0.01, `${plan}: ${derived} -> ${ceiling}`);
    }
    assert.deepEqual([PLAN_COST_DEFAULTS["planCost.starter"], PLAN_COST_DEFAULTS["planCost.plus"], PLAN_COST_DEFAULTS["planCost.max"]], [1.14, 5.72, 18.72]);
    // The dearest live route of each model is what the derivation prices (the table in the ticket).
    assert.ok(Math.abs(worstLiveRoute("deepseek", cfg).usdPerMillionReal - 0.0174345) < 1e-12);
    assert.ok(Math.abs(worstLiveRoute("kimi", cfg).usdPerMillionReal - 0.32015) < 1e-12);
    // Max: 1B DeepSeek at DeepInfra's prices plus Kimi's own 4M.
    const max = planCostDerivation("max", cfg);
    assert.ok(Math.abs(max.usdPerWeek - (17.4345 + 1.2806)) < 1e-9, String(max.usdPerWeek));
  });

  it("keeps the counted-token budgets and the user-facing numbers exactly as they were", () => {
    const cfg = config();
    assert.equal(countedLimit(1_000_000_000, cfg.cachedTokenWeight), 64_100_000);
    assert.equal(planLimits("max", cfg).find((entry) => entry.model === MODEL)!.realTokens, 1_000_000_000);
    assert.equal(planCostCeiling("max", cfg)!.ceilingUsd, 18.72);
    // The Fast line and the Free plan have no ceiling.
    assert.equal(planCostCeiling("fast60", cfg), undefined);
  });
});

describe("ENG-317: the guard through the Account object", () => {
  it("leaves a 95.5%-cache Max week alone: 1B real tokens cost less than the ceiling", async () => {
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
    assert.ok(state.creditUsedUsd < 18.72, String(state.creditUsedUsd));
    assert.ok(Math.abs(state.creditUsedUsd - 17.4345) < 1e-9, String(state.creditUsedUsd));
    // The next request is accepted: Kimi's own allowance is outside the spent budget, and the
    // guard is not over its ceiling.
    const kimi = await reserve(account, service, maxMeter(cfg, KIMI), DEEPINFRA, "deepinfra", 1_000, KIMI);
    assert.equal(kimi.ok, true);
  });

  it("stops a 98.4%-cache Max week at the ceiling, with cost: true", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const { admitted, refused } = await runUntilRefused(account, service, maxMeter(cfg), DEEPINFRA, "deepinfra");
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "plan_limit");
    assert.equal(refused.cost, true);
    const state = await account.planState(service.clock.now, [MODEL]);
    assert.ok(state.creditUsedUsd >= 18.72, String(state.creditUsedUsd));
    // The week ends at the ceiling plus at most the one request that crossed it.
    assert.ok(state.creditUsedUsd <= 18.72 + PER_REQUEST_COST + 1e-9, String(state.creditUsedUsd));
    assert.equal(admitted, 80);
    // The counted-token budget is untouched: the guard, not the token cap, stopped it.
    assert.ok(state.counted[MODEL]! < 64_100_000, String(state.counted[MODEL]));
  });

  it("holds in-flight requests' real cost against the ceiling", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const meter = maxMeter(cfg);
    // Each reservation's own estimate is ~$4.00 (300M prompt at the plan mix's cached share,
    // DeepInfra's prices). Four fit under Max's $18.72 ceiling; the fifth does not while the
    // others are in flight.
    for (let i = 0; i < 4; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 300_000_000);
      assert.equal(reserved.ok, true, `reservation ${i + 1}`);
    }
    const fifth = await reserve(account, service, meter, DEEPINFRA, "deepinfra", 300_000_000);
    assert.equal(fifth.ok, false);
    assert.equal(fifth.code, "plan_limit");
    assert.equal(fifth.cost, true);
  });

  it("concurrent requests cannot both jump the ceiling", async () => {
    const { service } = await world({ PLAN_COST_GUARD: "enforce", PLAN_COST_MAX: "0.001" });
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce", PLAN_COST_MAX: "0.001" });
    const meter = maxMeter(cfg);
    // Nothing settled yet: the week's real cost is 0, under the $0.001 ceiling, so the first
    // request is admitted and its own estimate is held in flight.
    const first = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(first.ok, true);
    // The reservation carries its real-cost estimate, which is what the guard holds in flight.
    const row = account.ctx.storage.sql.exec("SELECT credit_estimate FROM reservations WHERE id = ?", first.reservationId).toArray()[0];
    assert.ok(row.credit_estimate > 0, String(row.credit_estimate));
    // The second request, with the first still in flight, would put the week past the ceiling.
    const second = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(second.ok, false);
    assert.equal(second.code, "plan_limit");
    assert.equal(second.cost, true);
  });

  it("a 95.5%-cache user's concurrent requests are not stopped early", async () => {
    const { service } = await world({ PLAN_COST_GUARD: "enforce" });
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const meter = maxMeter(cfg);
    // One 95.5%-cache request: 900M prompt (859.5M cached) plus 4.2M output. At DeepInfra's
    // prices that is $15.69 of real cost and 61.89M counted: the week is near the ceiling but the
    // counted meter still has room.
    const usage = { promptTokens: 900_000_000, completionTokens: 4_200_000, cachedTokens: 859_500_000, costUsd: undefined };
    const first = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(first.ok, true);
    await settle(account, service, first.reservationId, usage, 61_890_000, DEEPINFRA);
    const state = await account.planState(service.clock.now, [MODEL]);
    assert.ok(Math.abs(state.creditUsedUsd - 15.69105) < 1e-9, String(state.creditUsedUsd));
    assert.ok(state.counted[MODEL]! < 64_100_000, String(state.counted[MODEL]));
    // Two 20M-prompt requests in a row, neither settled: at the person's 95.5% cached share each
    // is ~$0.27 in flight, so both fit under the ceiling. At the whole prompt's input price each
    // would be ~$4 and the second would be refused.
    for (let i = 0; i < 2; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
      assert.equal(reserved.ok, true, `reservation ${i + 1}`);
    }
  });

  it("observe serves the request it would have stopped and counts it", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "observe" });
    const meter = maxMeter(cfg);
    for (let i = 0; i < 80; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
      assert.equal(reserved.ok, true);
      await settle(account, service, reserved.reservationId);
    }
    const before = await account.planState(service.clock.now, [MODEL]);
    assert.ok(before.creditUsedUsd >= 18.72, String(before.creditUsedUsd));
    // The request the guard would have stopped is served, and counted as a would-stop.
    const next = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(next.ok, true);
    const counts = await account.costGuard(service.clock.now);
    assert.deepEqual(counts.map((row: any) => [row.plan, row.wouldStop, row.stops]), [["max", 1, 0]]);
  });

  it("admits at least as many real tokens on a cheaper route", async () => {
    const { service } = await world();
    await subscribe(service, "max", 100);
    await service.signIn({ id: 101, login: "bob" });
    await subscribe(service, "max", 101);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const deep = await runUntilRefused(service.account(100), service, maxMeter(cfg), DEEPINFRA, "deepinfra");
    const luminal = await runUntilRefused(service.account(101), service, maxMeter(cfg), LUMINAL, "luminal");
    assert.ok(luminal.admitted >= deep.admitted, `luminal ${luminal.admitted} < deepinfra ${deep.admitted}`);
    assert.ok(luminal.admitted * 20_000_000 >= deep.admitted * 20_000_000);
  });

  it("records the settled real cost, the reported charge first", async () => {
    const { service } = await world();
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config();
    const meter = maxMeter(cfg);
    const first = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(first.ok, true);
    await settle(account, service, first.reservationId, PER_REQUEST, PER_REQUEST_COUNTED, DEEPINFRA, 0.5);
    assert.equal((await account.planState(service.clock.now, [MODEL])).creditUsedUsd, 0.5);
    // Without a reported charge, the usage at the serving upstream's credit prices.
    const second = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
    assert.equal(second.ok, true);
    await settle(account, service, second.reservationId);
    const used = (await account.planState(service.clock.now, [MODEL])).creditUsedUsd;
    assert.ok(Math.abs(used - (0.5 + PER_REQUEST_COST)) < 1e-9, String(used));
  });
});

describe("ENG-317: the guard through the API", () => {
  it("refuses past a tiny Max ceiling with the cost message, and tries no fallback", async () => {
    const { service, token } = await world({ PLAN_COST_GUARD: "enforce", PLAN_COST_MAX: "0.001" });
    await subscribe(service, "max");
    // One heavy-cache request: 4M prompt, 3.8M cached, 10 out. At DeepSeek's credit prices (the
    // model's, whichever upstream serves) that is ~$0.0624, far past the $0.001 ceiling.
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10, 3_800_000)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const used = (await service.account(100).planState(service.clock.now, [MODEL])).creditUsedUsd;
    assert.ok(used >= 0.001, String(used));
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    // apiError flattens the refusal's details into `error`, so the reason is `error.reason`.
    assert.equal(error.reason, "cost");
    assert.match(error.message, /Weekly limit reached/);
    // No fallback: the cost refusal is the answer, and no other model was tried.
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.liquid.length, 0);
    assert.equal(service.calls.deepinfra.length, 0);
  });

  it("serves a DeepSeek token grant past the ceiling, and counts no stop", async () => {
    const { service } = await world({ PLAN_COST_GUARD: "enforce" });
    await subscribe(service, "max");
    const account = service.account(100);
    const cfg = config({ PLAN_COST_GUARD: "enforce" });
    const meter = maxMeter(cfg);
    // Seed the week's real cost above the ceiling, one settled request at a time (no refusal).
    for (let i = 0; i < 80; i++) {
      const reserved = await reserve(account, service, meter, DEEPINFRA, "deepinfra");
      assert.equal(reserved.ok, true);
      await settle(account, service, reserved.reservationId);
    }
    const before = await account.planState(service.clock.now, [MODEL]);
    assert.ok(before.creditUsedUsd >= 18.72, String(before.creditUsedUsd));
    // An admin's DeepSeek grant: a top-up reservation carries the request past the ceiling.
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
  it("shows the guard mode and the three plan ceilings on /v1/admin/spend", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });
    const admin = await adminSignIn(service.request);
    const spend = (await (await service.request("GET", "/v1/admin/spend", { headers: { cookie: admin } })).json()) as Record<string, any>;
    assert.equal(spend.costGuard, "observe");
    assert.deepEqual(spend.plans.map((row: any) => [row.plan, row.ceilingUsdPerWeek]), [["starter", 1.14], ["plus", 5.72], ["max", 18.72]]);
    for (const row of spend.plans) {
      assert.ok(row.derived.usdPerWeek <= row.ceilingUsdPerWeek && row.ceilingUsdPerWeek < row.derived.usdPerWeek + 0.01, JSON.stringify(row));
      assert.ok(row.ceilingUsdPerMonth > 0 && row.marginAtCeilingUsdPerMonth !== null);
    }
  });

  it("shows a person's cost guard on /admin/people/:id/plan", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });
    const admin = await adminSignIn(service.request);
    await service.signIn({ id: 100, login: "alice" });
    await subscribe(service, "max");
    const response = await service.request("GET", "/admin/people/100/plan", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.cost.guardMode, "observe");
    assert.equal(body.cost.ceilingUsdPerWeek, 18.72);
    assert.equal(body.cost.usedUsd, 0);
    assert.equal(body.cost.usedShare, 0);
    assert.equal(body.cost.wouldStops, 0);
    assert.equal(body.cost.stops, 0);
    // The diagnostic reservation meter carries the ceiling too.
    assert.equal(body.deepseek.reservation.meter.cost.ceilingUsd, 18.72);
  });
});
