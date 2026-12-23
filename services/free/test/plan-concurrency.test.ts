import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { freePlanCountedLimit } from "../src/free-plan.js";

/**
 * ENG-1075: plan-meter concurrency enforcement. Each reservation holds its prompt estimated at
 * the account's cached share (the plan mix when unknown) plus its reserved output maxTokens in
 * flight, so parallel requests cannot run past the weekly counted limit on a cache miss.
 */

const LIMITS = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", LUMINAL_API_KEY: "lum-test", ...vars });
  await service.signIn({ id: 100, login: "alice" });
  return service;
}

async function subscribePlus(service: Service): Promise<void> {
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
}

function gatedLuminal(service: Service, expectedCalls: number) {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  service.setLuminal(async () => {
    calls++;
    await gate;
    return completion(luminalUsage(100, 10));
  });
  return {
    calls: () => calls,
    release: async () => {
      const deadline = Date.now() + 500;
      while (calls < expectedCalls && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 75));
      release();
    },
  };
}

describe("plan-meter concurrency (ENG-1075)", () => {
  it("20 concurrent Free-plan requests at the 2MB-prompt shape are capped by the in-flight holds", async () => {
    const service = await world();
    const account = service.account(100);
    const cfg = readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s", FREE_PLAN: "on" });
    const limit = freePlanCountedLimit(cfg);
    assert.equal(limit, 641_000);
    const meter = { kind: "tokens" as const, model: MODEL, limit, cachedTokenWeight: cfg.cachedTokenWeight };
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        account.reserve({ pool: "deepseek", promptEstimate: 1_000_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL, meter }),
      ),
    );
    // Each in-flight hold is the prompt at the plan mix (a 1M prompt estimate is 500K realistic
    // tokens: 28,752 counted at the mix) plus the reserved output (65,536) = 94,288, so six fit
    // under 641,000 and the seventh does not (was 20 of 20 before ENG-1075).
    const admitted = results.filter((result: any) => result.ok);
    const refused = results.filter((result: any) => !result.ok);
    assert.equal(admitted.length, 6);
    assert.equal(refused.length, 14);
    for (const result of refused) assert.equal(result.code, "plan_limit");
    assert.ok(6 * 94_288 <= limit && 7 * 94_288 > limit, "the cap is the in-flight hold");

    await account.settle({
      reservationId: admitted[0].reservationId,
      charged: 500_100,
      costUsd: 0,
      rawTokens: 500_100,
      usage: { promptTokens: 500_000, completionTokens: 100, cachedTokens: 0, costUsd: undefined },
      meter: { tool: "autopilot", failover: false, bonus: false },
      limits: LIMITS,
      now: service.clock.now,
      credit: { prices: { input: 0.18, cached: 0.004, output: 0.8 } },
    });
    // Release the other five in-flight holds (they end with no usage).
    for (const result of admitted.slice(1)) {
      await account.settle({ reservationId: result.reservationId, charged: 0, costUsd: 0, rawTokens: 0, meter: { tool: "autopilot", failover: false, bonus: false }, limits: LIMITS, now: service.clock.now, credit: { prices: { input: 0.18, cached: 0.004, output: 0.8 } } });
    }

    const next = await account.reserve({ pool: "deepseek", promptEstimate: 1_000_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL, meter });
    assert.equal(next.ok, true);
    const concurrent = await account.reserve({ pool: "deepseek", promptEstimate: 1_000_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL, meter });
    assert.equal(concurrent.ok, false);
    assert.equal(concurrent.code, "plan_limit");
  });

  it("holds the reserved output allowance in flight", async () => {
    const service = await world();
    const account = service.account(100);
    const meter = { kind: "tokens" as const, model: MODEL, limit: 100_000, cachedTokenWeight: 0.02 };
    const first = await account.reserve({ pool: "deepseek", promptEstimate: 40_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL, meter });
    assert.equal(first.ok, true);
    assert.equal(first.amount, 105_536);
    const second = await account.reserve({ pool: "deepseek", promptEstimate: 40_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL, meter });
    assert.equal(second.ok, false);
    assert.equal(second.code, "plan_limit");
  });

  it("6 parallel 150K-token Free requests at week start all pass", async () => {
    const service = await world();
    const account = service.account(100);
    assert.equal(await account.startFreePlan(service.clock.now), true);
    const meter = { kind: "tokens" as const, model: MODEL, limit: 641_000, cachedTokenWeight: 0.02 };
    // Each holds the prompt at the plan mix (a 150K prompt estimate is 75K realistic tokens:
    // 4,313 counted at the mix) + reserved output 65,536 = 69,849; 6 x 69,849 = 419,094 <= 641,000,
    // so all six run in parallel.
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        account.reserve({ pool: "deepseek", promptEstimate: 150_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL, meter }),
      ),
    );
    for (const result of results) assert.equal(result.ok, true);
  });

  it("20 concurrent requests over a small Plus limit serve only the overshoot", async () => {
    const service = await world({ OPENROUTER_API_KEY: "sk-openrouter", PLAN_TOKENS_PLUS_DEEPSEEK: "100000" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await subscribePlus(service);
    const upstream = gatedLuminal(service, 1);
    const pending = Array.from({ length: 20 }, () =>
      service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "x".repeat(200_000) }] } }),
    );
    await upstream.release();
    const responses = await Promise.all(pending);
    const statuses = responses.map((response) => response.status);
    assert.equal(statuses.filter((status) => status === 200).length, 1);
    assert.equal(statuses.filter((status) => status === 402).length, 19);
    assert.equal(upstream.calls(), 1);
  });

  it("five concurrent normal Plus requests all pass", async () => {
    const service = await world({ OPENROUTER_API_KEY: "sk-openrouter" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await subscribePlus(service);
    const upstream = gatedLuminal(service, 5);
    const pending = Array.from({ length: 5 }, () =>
      service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } }),
    );
    await upstream.release();
    const responses = await Promise.all(pending);
    assert.deepEqual(responses.map((response) => response.status), [200, 200, 200, 200, 200]);
    assert.equal(upstream.calls(), 5);
  });
});
