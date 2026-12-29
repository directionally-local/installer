import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { budgetRate, planBudgetMeter } from "../src/plans.js";
import { deepseekTestExemptCounted } from "../src/deepseek-test.js";

/**
 * ENG-567: the review fixes still open on the merged #769 (the ENG-514 uncapped-DeepSeek test).
 * Each case notes what #769 did instead, so a regression fails here for the same reason.
 */

const HY4 = "tencent/hy4.1-flash";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy" };
const DAY = 86_400_000;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  // ENG-514 slice 2: uncapped admission needs the explicit Monday activation.
  if (vars.DEEPSEEK_UNCAPPED_TEST === "true") await service.activateStopLoss();
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model = MODEL) =>
  service.request("POST", "/v1/chat/completions", { token, body: { model, messages: [{ role: "user", content: "hello" }] } });

async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

function ledger(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT * FROM provider_attempts ORDER BY id").all() as Array<Record<string, any>>;
}

describe("ENG-567: the experimental-DeepSeek exemption uses one unit everywhere", () => {
  it("a Hy4 request served by DeepSeek exempts counted x Hy4's budget rate, in both paths", async () => {
    // #769: meter rebuilds added raw counted tokens while decide subtracted counted x rate.
    const plus = readFreeConfig({ ...BASE, ...KEYS, PAID_PLANS: "true" });
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true", PLAN_TOKENS_PLUS_HY4: "1", DEEPINFRA_API_KEY: "sk_test_dummy", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    service.setDeepInfra(() => completion(luminalUsage(1_000, 100)));
    service.setLuminal(() => completion(luminalUsage(10_000, 2_000, 8_000)));
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    assert.equal(service.calls.deepinfra.length, 0, "Hy4's 1-token cap falls back to DeepSeek");
    const state = await service.account(100).planState(service.clock.now, [MODEL, HY4]);
    assert.ok(state.deepseekTestCounted > 0, String(state.deepseekTestCounted));
    assert.ok(state.deepseekTestBudgetUnits > 0, String(state.deepseekTestBudgetUnits));
    const rate = budgetRate(HY4)!.rate;
    const exempt = deepseekTestExemptCounted(state.deepseekTestBudgetUnits);
    assert.ok(Math.abs(exempt - state.deepseekTestCounted * rate) < 0.001, `exempt ${exempt} vs ${state.deepseekTestCounted * rate}`);
    // The rebuilt meter and the decide path agree on the same exemption.
    const units = planBudgetMeter("plus", plus).units;
    assert.ok(Math.abs(units + exempt - (units + state.deepseekTestCounted * rate)) < 0.001);
  });

  it("with the feature off the same path books no exemption", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_HY4: "1", DEEPINFRA_API_KEY: "sk_test_dummy", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(10_000, 2_000, 8_000)));
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const state = await service.account(100).planState(service.clock.now, [MODEL, HY4]);
    assert.equal(state.deepseekTestBudgetUnits, 0);
    assert.equal(state.deepseekTestCounted, 0);
  });
});

describe("ENG-567: the grant fallback path carries the test state", () => {
  it("serves uncapped from a grant without spending it", async () => {
    // #769: the meter built here had no test marker, so the account was treated as capped.
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true", PLAN_TOKENS_PLUS_HY4: "1", DEEPINFRA_API_KEY: "sk_test_dummy", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    await service.account(100).setPlanFallback(false);
    await service.account(100).grantTopup({ id: "grant:t", tokens: 10_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * DAY, model: MODEL });
    service.setLuminal(() => completion(luminalUsage(10_000, 2_000, 8_000)));
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const state = await service.account(100).planState(service.clock.now, [MODEL, HY4]);
    assert.ok(state.deepseekTestSpendUsd > 0, String(state.deepseekTestSpendUsd));
    assert.equal(state.deepseekGuardLatched, false);
    assert.equal(await service.account(100).grantTokensLeft(service.clock.now, { packs: false }), 10_000_000, "the grant was not spent");
    const rows = ledger(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.uncapped, 1);
  });

  it("a latched account still serves from its pack, booking no new test spend", async () => {
    // #769 behavior, kept: a pack carries a capped account past its cap.
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    await service.account(100).grantTopup({ id: "pack:t", tokens: 100_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * DAY, model: MODEL });
    // 20M output: over Plus's 19.23M counted cap and $11.40 of provider cost, so it latches.
    service.setLuminal(() => completion(luminalUsage(100, 20_000_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const latched = await service.account(100).planState(service.clock.now, [MODEL, HY4]);
    assert.equal(latched.deepseekGuardLatched, true);
    const before = latched.deepseekTestSpendUsd;
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const second = await chat(service, token);
    assert.equal(second.status, 200, await second.clone().text());
    await service.settle();
    const after = await service.account(100).planState(service.clock.now, [MODEL, HY4]);
    assert.equal(after.deepseekTestSpendUsd, before, "no new uncapped spend for a capped, pack-served request");
  });
});

describe("ENG-567: missing usage is never free", () => {
  it("a 200 with no usage books a prompt estimate to the guard", async () => {
    // #769: providerUsd was 0 without reported usage, so no-usage 200s never counted.
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(undefined));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.ok(state.deepseekTestSpendUsd > 0, String(state.deepseekTestSpendUsd));
    const rows = ledger(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.estimated, 1);
    assert.ok(rows[0]!.actual_usd > 0);
  });

  it("with the feature off the same response books nothing", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    service.setLuminal(() => completion(undefined));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.deepseekTestSpendUsd, 0);
  });
});

describe("ENG-567: the latch clears at the week rollover and stale spend cannot re-latch it", () => {
  it("starts the next UTC week uncapped at zero spend", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(100, 20_000_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekGuardLatched, true);
    // The Monday after NOW (a Wednesday), 00:00 UTC.
    service.clock.now = Date.UTC(2026, 10, 16);
    const fresh = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.deepseekGuardLatched, false);
    assert.equal(state.deepseekTestSpendUsd, 0);
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const served = await chat(service, fresh);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.ok((await service.account(100).planState(service.clock.now, [MODEL])).deepseekTestSpendUsd > 0);
  });
});
