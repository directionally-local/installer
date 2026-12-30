import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-1119: POST /admin/people/:id/reset-week starts this week's paid-plan meter over for one
 * account (per-model, budget, day, tool and key meters, real-token guard counts), keeping its
 * plan, top-ups and the ENG-514 DeepSeek test's spend and guard latch: a latched account is
 * capped on the normal plan with a fresh week, never back on the uncapped path. The week's
 * exempt uncapped-test usage counters are cleared with the meters (ENG-1119).
 */

const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy", OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on" };
const DAY = 86_400_000;

async function world() {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", DEEPSEEK_UNCAPPED_TEST: "true", ...KEYS });
  // ENG-514 slice 2: uncapped admission needs the explicit Monday activation.
  await service.activateStopLoss();
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, cookie: await adminCookie(service) };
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

describe("POST /admin/people/:id/reset-week (ENG-1119)", () => {
  it("zeroes one account's plan meter for this week and keeps the test guard latch", async () => {
    const { service, token, cookie } = await world();
    await subscribe(service, "max");
    // ~$28.5 of provider cost: the $28 Max guard latches the account back onto the shadow meter.
    service.setLuminal(() => completion(luminalUsage(100, 50_000_000, 0)));
    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    let state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.deepseekGuardLatched, true);
    assert.ok(state.counted[MODEL]! > 0);
    // Push the shadow meter past the Max DeepSeek cap: the next request is refused.
    service.setLuminal(() => completion(luminalUsage(100, 100_000_000, 0)));
    const second = await chat(service, token);
    assert.equal(second.status, 200, await second.clone().text());
    await service.settle();
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    assert.equal((await errorOf(refused)).code, "plan_limit");
    state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.ok(state.counted[MODEL]! > 128_200_000, String(state.counted[MODEL]));

    // Reset this week's meter for this account only.
    const response = await service.request("POST", "/admin/people/100/reset-week", { headers: { cookie }, body: { reason: "ENG-1119 test guard latched a paid Max" } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.githubId, 100);
    assert.equal(body.login, "alice");
    assert.ok(body.cleared.model_usage >= 1, JSON.stringify(body.cleared));
    assert.ok(body.cleared.model_usage_daily >= 1, JSON.stringify(body.cleared));
    assert.ok(body.cleared.budget_usage >= 1, JSON.stringify(body.cleared));

    // The week's meter is back at 0, the plan is kept, and the guard is still latched with its spend.
    state = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(state.tier, "max");
    assert.equal(state.counted[MODEL], 0);
    assert.equal(state.budgetDrawnUnits ?? 0, 0);
    assert.equal(state.deepseekGuardLatched, true);
    assert.ok(state.deepseekTestSpendUsd >= 28, String(state.deepseekTestSpendUsd));
    const meters = await service.account(100).meters(service.clock.now);
    assert.deepEqual(meters.models, []);
    assert.deepEqual(meters.days.reduce((sum: number, day: { counted: number }) => sum + day.counted, 0), 0);

    // The admin meters view reads 0 too.
    const view = await service.request("GET", "/admin/people/100/meters", { headers: { cookie } });
    assert.equal(view.status, 200);
    const seen = (await view.json()) as Record<string, any>;
    assert.equal(seen.state.counted[MODEL], 0);
    assert.equal(seen.state.deepseekGuardLatched, true);

    // Served again on the normal Max meter, still latched (not uncapped): the week's exempt
    // uncapped-test counters were cleared with the meters, so the fresh week is a normal week.
    service.setLuminal(() => completion(luminalUsage(1000, 100)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    // The fresh week's Max cap binds again once it is used up; the refusal is the plan's normal
    // one (ENG-1119: the guard latch ended the uncapped path, it is not a guard-line refusal).
    service.setLuminal(() => completion(luminalUsage(100, 130_000_000, 0)));
    const overCap = await chat(service, token);
    assert.equal(overCap.status, 200, await overCap.clone().text());
    await service.settle();
    const refusedAgain = await chat(service, token);
    assert.equal(refusedAgain.status, 402);
    const error = await errorOf(refusedAgain);
    assert.equal(error.code, "plan_limit");
    assert.equal(error.reason, "budget");
    // ENG-1212: Max shares its weekly budget, so the refusal names the shared budget and the split.
    assert.ok(String(error.message).startsWith("Your Max week is used up:"), error.message);
    assert.match(String(error.message), /Shared weekly budget: /, error.message);
  });

  it("leaves other accounts' meters alone and checks its inputs", async () => {
    const { service, token, cookie } = await world();
    await subscribe(service, "max");
    await subscribe(service, "max", 101);
    const bob = (await service.signIn({ id: 101, login: "bob" })).access_token;
    service.setLuminal(() => completion(luminalUsage(1000, 5000)));
    assert.equal((await chat(service, token)).status, 200);
    assert.equal((await chat(service, bob)).status, 200);
    await service.settle();
    const bobBefore = (await service.account(101).planState(service.clock.now, [MODEL])).counted[MODEL];
    assert.ok(bobBefore! > 0);

    const reset = await service.request("POST", "/admin/people/100/reset-week", { headers: { cookie }, body: { reason: "one-off" } });
    assert.equal(reset.status, 200, await reset.clone().text());
    assert.equal((await service.account(101).planState(service.clock.now, [MODEL])).counted[MODEL], bobBefore, "bob's meter is untouched");

    assert.equal((await service.request("POST", "/admin/people/100/reset-week", { headers: { cookie }, body: {} })).status, 400, "reason is required");
    assert.equal((await service.request("GET", "/admin/people/100/reset-week", { headers: { cookie } })).status, 405);
    assert.equal((await service.request("POST", "/admin/people/100/reset-week", { token, body: { reason: "x" } })).status, 401, "admins only");
    assert.equal((await service.request("POST", "/admin/people/999999/reset-week", { headers: { cookie }, body: { reason: "x" } })).status, 404);
  });
});
