import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { parseAccountId } from "../src/accounts.js";
import { countedLimit } from "../src/plans.js";
import { DEEPSEEK_TEST_ENDED_LINE, DEEPSEEK_TEST_GUARD_LINE, DEEPSEEK_TEST_UNCAPPED_LINE, deepseekTestEffective, deepseekTestState } from "../src/deepseek-test.js";
import { WEEK_MS, weekStart } from "../src/week.js";

/**
 * ENG-514: the 4-week Plus/Max no-weekly-DeepSeek-cap test. Dark behind DEEPSEEK_UNCAPPED_TEST
 * (default off). While on and eligible, an experimental DeepSeek request is admitted without the
 * DeepSeek per-model cap and without drawing the shared converted budget; Hy4 and GLM keep their
 * own caps and their full budget. A per-account weekly guard in actual provider dollars ($9 Plus,
 * $28 Max) latches the account back onto the shadow meter for the rest of the UTC week.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4-flash";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy", OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on" };
const DAY = 86_400_000;
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...KEYS, ...vars });

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  // ENG-514 slice 2: uncapped admission needs the explicit Monday activation.
  if (vars.DEEPSEEK_UNCAPPED_TEST === "true") await service.activateStopLoss();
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

describe("ENG-514: the test state", () => {
  it("gives Plus $9 and Max $28, uncapped until the guard or a latch", () => {
    assert.deepEqual(deepseekTestState({ plan: "plus", on: true, latchGuardUsd: 0, spendUsd: 0 }), { plan: "plus", guardUsd: 9, uncapped: true });
    assert.equal(deepseekTestState({ plan: "plus", on: true, latchGuardUsd: 0, spendUsd: 9 })!.uncapped, false);
    assert.equal(deepseekTestState({ plan: "plus", on: true, latchGuardUsd: 9, spendUsd: 0 })!.uncapped, false);
    assert.equal(deepseekTestState({ plan: "max", on: true, latchGuardUsd: 9, spendUsd: 12 })!.uncapped, true);
    assert.equal(deepseekTestState({ plan: "starter", on: true, latchGuardUsd: 0, spendUsd: 0 }), undefined);
    assert.equal(deepseekTestState({ plan: "plus", on: false, latchGuardUsd: 0, spendUsd: 0 }), undefined);
    assert.equal(deepseekTestState({ plan: "max", on: true, latchGuardUsd: 0, spendUsd: 0 })!.guardUsd, 28);
  });

  it("is off by default and on through DEEPSEEK_UNCAPPED_TEST", () => {
    assert.equal(config().deepseekUncappedTest, false);
    assert.equal(config({ DEEPSEEK_UNCAPPED_TEST: "true" }).deepseekUncappedTest, true);
  });
});

describe("ENG-514: the setting off leaves the shadow cap in charge", () => {
  it("refuses the request after the DeepSeek counted cap is exceeded", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
  });
});

describe("ENG-514: the setting on admits experimental DeepSeek", () => {
  it("serves the same oversized request on Plus and Max; Starter still refuses", async () => {
    // Plus: 27.64M counted, over Plus's 19.23M cap.
    {
      const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
      await subscribe(service, "plus");
      service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
      const first = await chat(service, token);
      assert.equal(first.status, 200, `plus: ${await first.clone().text()}`);
      await service.settle();
      const second = await chat(service, token);
      assert.equal(second.status, 200, `plus: ${await second.clone().text()}`);
      await service.settle();
    }
    // Max: 72.3M counted, over Max's 64.1M cap; ~$12.8 of provider cost, under the $28 guard.
    {
      const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
      await subscribe(service, "max");
      service.setLuminal(() => completion(luminalUsage(1_050_000_000, 5_000_000, 1_002_750_000)));
      const first = await chat(service, token);
      assert.equal(first.status, 200, `max: ${await first.clone().text()}`);
      await service.settle();
      const second = await chat(service, token);
      assert.equal(second.status, 200, `max: ${await second.clone().text()}`);
      await service.settle();
    }
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "starter");
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    assert.equal((await errorOf(refused)).code, "plan_limit");
  });

  it("leaves Hy4's shared budget untouched by experimental DeepSeek", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true", DEEPINFRA_API_KEY: "sk_test_dummy", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    // 40.5M counted (over the 19.23M Plus budget in shadow terms) but only ~$6.6 of provider cost.
    service.setLuminal(() => completion(luminalUsage(600_000_000, 2_000_000, 573_000_000)));
    const deep = await chat(service, token);
    assert.equal(deep.status, 200, await deep.clone().text());
    await service.settle();
    service.setDeepInfra(() => completion(luminalUsage(1_000_000, 100)));
    const hy4 = await chat(service, token, HY4);
    assert.equal(hy4.status, 200, await hy4.clone().text());
    await service.settle();
    const state = await service.account(100).planState(service.clock.now, [MODEL, HY4]);
    assert.ok(state.deepseekTestBudgetUnits > 0, String(state.deepseekTestBudgetUnits));
    assert.ok((state.budgetDrawnUnits ?? 0) > countedLimit(300_000_000, 0.02), String(state.budgetDrawnUnits));
  });

  it("the guard hit latches the account back onto the shadow meter", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    // 15.9M counted (under the 19.23M cap) but ~$9.06 of provider cost: the guard is reached.
    service.setLuminal(() => completion(luminalUsage(100, 15_900_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    let state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.deepseekGuardLatched, true);
    assert.ok(state.deepseekTestSpendUsd >= 9, String(state.deepseekTestSpendUsd));
    // The shadow meter still has room, so the next request is served, but not uncapped: it draws
    // the shadow meter and pushes the week past the Plus cap.
    service.setLuminal(() => completion(luminalUsage(1_000, 3_500_000, 0)));
    const small = await chat(service, token);
    assert.equal(small.status, 200, await small.clone().text());
    await service.settle();
    state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.deepseekGuardLatched, true);
    // The shadow cap now binds: the oversized request is refused.
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    assert.ok(error.message.startsWith(DEEPSEEK_TEST_GUARD_LINE), error.message);
  });

  it("resumes uncapped when a Plus account upgrades to Max with spend under $28", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(100, 15_900_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekGuardLatched, true);
    assert.equal(await service.account(100).setPlanTier("max"), true);
    // ~$9.06 is under Max's $28 guard: uncapped again even though the Plus guard latched.
    service.setLuminal(() => completion(luminalUsage(1_050_000_000, 5_000_000, 1_002_750_000)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
  });

  it("keeps the week's spend across a plan change", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "max");
    // ~$12 of provider cost, counted 21.1M (under Max's 64.1M cap).
    service.setLuminal(() => completion(luminalUsage(100, 21_100_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const before = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.ok(before.deepseekTestSpendUsd >= 12, String(before.deepseekTestSpendUsd));
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    const after = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(after.tier, "plus");
    assert.equal(after.deepseekTestSpendUsd, before.deepseekTestSpendUsd);
    // $12 is past Plus's $9 guard, so the account is capped again: the next request is refused.
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    assert.equal((await errorOf(refused)).code, "plan_limit");
  });

  it("resets the guard the next UTC week", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(100, 15_900_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekGuardLatched, true);
    // The Monday after NOW (a Wednesday): a fresh UTC week.
    service.clock.now = Date.UTC(2026, 10, 16);
    const fresh = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.deepseekGuardLatched, false);
    assert.equal(state.deepseekTestSpendUsd, 0);
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const served = await chat(service, fresh);
    assert.equal(served.status, 200, await served.clone().text());
  });

  it("still enforces Hy4's own cap during the test: a capped Hy4 request falls back to DeepSeek", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true", PLAN_TOKENS_PLUS_HY4: "1", DEEPINFRA_API_KEY: "sk_test_dummy", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    service.setDeepInfra(() => completion(luminalUsage(1_000_000, 100)));
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    assert.equal(service.calls.deepinfra.length, 0);
    assert.equal(service.calls.luminal.length, 1);
  });

  it("falls back from Kimi to DeepSeek without calling Open Relay", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true", PLAN_TOKENS_PLUS_KIMI: "1" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const response = await chat(service, token, KIMI);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    assert.equal(service.calls.openrelay.length, 0);
    assert.equal(service.calls.luminal.length, 1);
  });
});

describe("ENG-514: a latched coordinator refuses in the 'this test has ended' line", () => {
  it("serves the first request, then refuses with the ended line after a rollback", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    // 27.64M counted (past the 19.23M Plus cap) but ~$6.6 of provider cost: under the $9 guard.
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    await service.stopLoss().rollback({ reason: "manual test", now: service.clock.now });
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    assert.ok(error.message.startsWith(DEEPSEEK_TEST_ENDED_LINE), error.message);
  });
});

// ─── ENG-514: the effective state on /usage and /account, and no pack while uncapped ───────────

/** A dl.new web account (the /web/* routes' caller) that bought `tier` through Checkout. */
async function webPaid(vars: Record<string, string>, tier: "starter" | "plus" | "max") {
  const service = await createService({ ...PAID_VARS, ...KEYS, ...vars }, { userEmail: true, email: true });
  // ENG-514 slice 2: uncapped admission needs the explicit Monday activation.
  if (vars.DEEPSEEK_UNCAPPED_TEST === "true") await service.activateStopLoss();
  const stripe = new FakeStripe(service);
  const session = await buy(service, stripe, tier, "alice@example.com");
  const signedIn = await emailSignIn(service, "alice@example.com", session.id);
  assert.ok(parseAccountId(signedIn.account.accountId) !== undefined, JSON.stringify(signedIn.account));
  return { service, token: signedIn.token };
}

const view = async (service: Service, route: string, token: string): Promise<Record<string, any>> => {
  const response = await service.request("GET", route, { token, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
};

describe("ENG-514: the effective state while uncapped", () => {
  it("the account view drops DeepSeek's bar and packs and says uncapped; Starter keeps both", async () => {
    const { service, token } = await webPaid({ DEEPSEEK_UNCAPPED_TEST: "true" }, "plus");
    const account = await view(service, "/web/account", token);
    assert.deepEqual(account.deepseekCapState, {
      state: "uncapped",
      plan: "plus",
      guardUsd: 9,
      guardLatched: false,
      reason: null,
      testEndsAt: new Date(weekStart(service.clock.now) + 4 * 7 * 86_400_000).toISOString(),
      resetsAt: new Date(weekStart(service.clock.now) + WEEK_MS).toISOString(),
      notice: DEEPSEEK_TEST_UNCAPPED_LINE,
    });
    assert.equal((account.limits ?? []).some((bar: any) => bar.model === MODEL), false, "no DeepSeek bar while uncapped");
    assert.deepEqual(account.topupPacks, [], "no pack on sale while uncapped");

    // The setting off: the bar and the pack are back, and no state is claimed.
    {
      const off = await webPaid({}, "plus");
      const plain = await view(off.service, "/web/account", off.token);
      assert.equal(plain.deepseekCapState, null);
      assert.equal((plain.limits ?? []).some((bar: any) => bar.model === MODEL), true);
      assert.equal(plain.topupPacks.length, 1);
    }
    // Starter is not eligible for the test, whatever the setting.
    {
      const starter = await webPaid({ DEEPSEEK_UNCAPPED_TEST: "true" }, "starter");
      const small = await view(starter.service, "/web/account", starter.token);
      assert.equal(small.deepseekCapState, null);
      assert.equal((small.limits ?? []).some((bar: any) => bar.model === MODEL), true);
      assert.equal(small.topupPacks.length, 1);
    }
  });

  it("the usage page's current week has no DeepSeek limit while uncapped, and the state", async () => {
    const { service, token } = await webPaid({ DEEPSEEK_UNCAPPED_TEST: "true" }, "max");
    const usage = await view(service, "/web/usage", token);
    assert.deepEqual(usage.deepseekCapState, {
      state: "uncapped",
      plan: "max",
      guardUsd: 28,
      guardLatched: false,
      reason: null,
      testEndsAt: new Date(weekStart(service.clock.now) + 4 * 7 * 86_400_000).toISOString(),
      resetsAt: new Date(weekStart(service.clock.now) + WEEK_MS).toISOString(),
      notice: DEEPSEEK_TEST_UNCAPPED_LINE,
    });
    assert.equal(usage.models.find((model: any) => model.model === MODEL).limit, null, "the DeepSeek row carries no limit");
  });

  it("refuses a DeepSeek pack while uncapped: 403 pack_not_available, reason uncapped_test", async () => {
    const { service, token } = await webPaid({ DEEPSEEK_UNCAPPED_TEST: "true" }, "plus");
    const response = await service.request("POST", "/web/topup/checkout", { token, body: { pack: "ds-1b" }, headers: DL });
    assert.equal(response.status, 403, await response.clone().text());
    const error = await errorOf(response);
    assert.equal(error.code, "pack_not_available");
    assert.equal(error.reason, "uncapped_test");
    assert.equal(error.message, "deepseek packs are off during the test: you're not capped, so a pack would buy nothing. they're back if the test ends or your account goes back to the standard cap.");
  });

});

describe("ENG-514: the effective state needs the coordinator", () => {
  const NOW = Date.UTC(2026, 11, 2, 12);
  const base = { plan: "plus" as const, on: true, latchGuardUsd: 0, spendUsd: 0, now: NOW };

  it("reads capped until the coordinator is activated", () => {
    const inactive = deepseekTestEffective(base);
    assert.equal(inactive?.uncapped, false);
    assert.equal(inactive?.reason, "inactive");
  });

  it("reads uncapped inside the activated window, capped when tripped or ended", () => {
    const coordinator = { activatedAt: NOW - 1_000, endsAt: NOW + 1_000, tripped: false, tripReason: null };
    const live = deepseekTestEffective({ ...base, coordinator });
    assert.equal(live?.uncapped, true);
    assert.equal(live?.reason, null);
    assert.equal(live?.endsAt, NOW + 1_000);
    const tripped = deepseekTestEffective({ ...base, coordinator: { ...coordinator, tripped: true, tripReason: "cap" } });
    assert.equal(tripped?.uncapped, false);
    assert.equal(tripped?.reason, "stop_loss");
    const ended = deepseekTestEffective({ ...base, now: NOW + 2_000, coordinator });
    assert.equal(ended?.uncapped, false);
    assert.equal(ended?.reason, "ended");
  });

  it("reads capped when the account guard is hit", () => {
    const coordinator = { activatedAt: NOW - 1_000, endsAt: NOW + 1_000, tripped: false, tripReason: null };
    const guarded = deepseekTestEffective({ ...base, spendUsd: 9, coordinator });
    assert.equal(guarded?.uncapped, false);
    assert.equal(guarded?.reason, "guard");
  });

  it("the account page reads capped until activation, with the bar and packs back", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, DEEPSEEK_UNCAPPED_TEST: "true" }, { userEmail: true, email: true });
    const stripe = new FakeStripe(service);
    const session = await buy(service, stripe, "plus", "alice@example.com");
    const signedIn = await emailSignIn(service, "alice@example.com", session.id);
    const account = await view(service, "/web/account", signedIn.token);
    assert.equal(account.deepseekCapState.state, "capped");
    assert.equal(account.deepseekCapState.reason, "inactive");
    assert.equal((account.limits ?? []).some((bar: any) => bar.model === MODEL), true, "the bar is back while capped");
    assert.equal(account.topupPacks.length, 1);
  });
});

describe("ENG-514: /v1/usage exposes the state and drops the DeepSeek bar", () => {
  it("is uncapped with a null DeepSeek limit when activated", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    const usage = await view(service, "/v1/usage", token);
    assert.equal(usage.deepseekCapState.state, "uncapped");
    assert.equal(usage.deepseekCapState.guardLatched, false);
    assert.equal(usage.deepseekCapState.notice, DEEPSEEK_TEST_UNCAPPED_LINE);
    const row = usage.models.find((model: any) => model.model === MODEL);
    assert.equal(row.realLimit, null);
    assert.equal(row.countedLimit, null);
  });
});

describe("ENG-514: the coordinator is never asked with the flag off", () => {
  it("leaves the STOPLOSS namespace untouched on account, usage, /v1/usage and pack checkout", async () => {
    const { service, token } = await webPaid({}, "plus");
    await view(service, "/web/account", token);
    await view(service, "/web/usage", token);
    await service.request("GET", "/v1/usage", { token, headers: DL });
    await service.request("POST", "/web/topup/checkout", { token, body: { pack: "ds-1b" }, headers: DL });
    assert.equal(service.namespaces.STOPLOSS!.instances.size, 0, "the flag off never calls the coordinator");
  });
});
