import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, completion, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, FakeStripe, PAGE_STATE, PAID_VARS, githubRoundTrip, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { planBudgetMeter } from "../src/plans.js";
import { readFreeConfig } from "../src/config.js";
import { accountIdOf } from "../src/accounts.js";
import { weekStart } from "../src/week.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-882: the shared weekly budget is on /v1/usage, /web/usage (this week only) and
 * /admin/account as {usedUnits, limitUnits, left, sharePct, usedShare, spent} where `left` and
 * `spent` are real tokens at the plan mix, and is null under the same guards as /web/account
 * plus Lite (a one-model plan is not a shared budget).
 */

const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "sk_test_dummy", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...KEYS, ...vars });

let ips = 0;
const ip = () => `10.45.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...vars });
  await service.signIn({ id: 100, login: "alice" });
  return service;
}

async function subscribe(service: Service, tier: "lite" | "starter" | "plus" | "max" | "fast20", githubId = 100, extra: { trial?: { trialing: boolean; trialEnd: number | null } } = {}): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier, ...extra });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

async function webSession(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function apiKey(service: Service, web: string): Promise<string> {
  const made = await service.request("POST", "/web/api-keys", { token: web, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return ((await made.json()) as { key: string }).key;
}

const chat = (service: Service, token: string, model: string, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), headers, body: { model, messages: [{ role: "user", content: "hello" }] } });

const v1Usage = async (service: Service, key: string): Promise<Record<string, any>> => {
  const response = await service.request("GET", "/v1/usage", { token: key, ip: ip() });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
};

const webUsage = async (service: Service, web: string, query = ""): Promise<Record<string, any>> => {
  const response = await service.request("GET", `/web/usage${query}`, { token: web, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
};

describe("ENG-882: shared weekly budget on usage endpoints", () => {
  it("sends the same budget on /v1/usage, /web/usage and /admin/account for Starter, Plus and Max", async () => {
    const expectedUnits: Record<string, number> = { starter: 4_273_333, plus: 19_230_000, max: 64_100_000 };
    for (const plan of ["starter", "plus", "max"] as const) {
      const service = await world();
      await subscribe(service, plan);
      const web = await webSession(service, { id: 100, login: "alice" });
      const key = await apiKey(service, web);
      service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
      const response = await chat(service, key, MODEL);
      assert.equal(response.status, 200, await response.clone().text());
      const cfg = config();
      const units = planBudgetMeter(plan, cfg).units;
      assert.equal(units, expectedUnits[plan], `${plan} limitUnits`);
      // The request was counted 286 tokens (200 fresh + 76 cached + 10 output).
      const expected = {
        usedUnits: 286,
        limitUnits: units,
        // left is real tokens at the plan mix (countedFactor 0.0641), the same currency as spent.
        left: Math.round((units - 286) / 0.0641),
        sharePct: Math.min(100, Math.floor(1000 * (286 / units)) / 10),
        usedShare: 286 / units,
        spent: Math.round(286 / 0.0641),
      };
      assert.equal(expected.left, ({ starter: 66_662_200, plus: 299_995_538, max: 999_995_538 })[plan], `${plan} left in real tokens`);
      const v1 = await v1Usage(service, key);
      assert.deepEqual(v1.budget, expected, `${plan} /v1/usage budget`);

      const me = (await (await service.request("GET", "/web/account", { token: web, headers: DL })).json()) as Record<string, any>;
      assert.ok(me.budget, `${plan} /web/account budget`);
      assert.equal(me.budget.usedUnits, 286);
      assert.equal(me.budget.limitUnits, units);
      assert.equal(me.budget.spent, expected.spent);
      assert.equal(me.budget.usedShare, expected.usedShare);

      const wu = await webUsage(service, web);
      assert.deepEqual(wu.budget, expected, `${plan} /web/usage budget`);

      const lastWeek = new Date(weekStart(service.clock.now) - 7 * DAY).toISOString().slice(0, 10);
      const past = await webUsage(service, web, `?week=${lastWeek}`);
      assert.equal(past.budget, null, `${plan} /web/usage past week budget`);

      const admin = { headers: { cookie: await adminCookie(service) } };
      const account = await service.request("GET", `/admin/account?id=${accountIdOf(100)}`, admin);
      assert.equal(account.status, 200, await account.clone().text());
      const body = (await account.json()) as Record<string, any>;
      assert.deepEqual(body.usage.budget, expected, `${plan} /admin/account budget`);
    }
  });

  it("budget is null for a free account, Lite and a Fast-only plan", async () => {
    const free = await world();
    const freeWeb = await webSession(free, { id: 100, login: "alice" });
    const freeKey = await apiKey(free, freeWeb);
    assert.equal((await v1Usage(free, freeKey)).budget, null);
    assert.equal((await webUsage(free, freeWeb)).budget, null);

    // Lite is a one-model plan (DeepSeek only): its single allowance is not a shared budget.
    const lite = await world();
    await subscribe(lite, "lite");
    const liteWeb = await webSession(lite, { id: 100, login: "alice" });
    const liteKey = await apiKey(lite, liteWeb);
    assert.equal((await v1Usage(lite, liteKey)).budget, null, "Lite /v1/usage has no shared budget");
    assert.equal((await webUsage(lite, liteWeb)).budget, null, "Lite /web/usage has no shared budget");
    const liteMe = (await (await lite.request("GET", "/web/account", { token: liteWeb, headers: DL })).json()) as Record<string, any>;
    assert.equal(liteMe.plan.id, "lite");
    assert.equal(liteMe.budget, null, "Lite /web/account has no shared budget");
    const liteAdmin = { headers: { cookie: await adminCookie(lite) } };
    const liteAccount = (await (await lite.request("GET", `/admin/account?id=${accountIdOf(100)}`, liteAdmin)).json()) as Record<string, any>;
    assert.equal(liteAccount.usage.budget, null, "Lite /admin/account has no shared budget");

    const fast = await world();
    await subscribe(fast, "fast20");
    const fastWeb = await webSession(fast, { id: 100, login: "alice" });
    const fastKey = await apiKey(fast, fastWeb);
    assert.equal((await v1Usage(fast, fastKey)).budget, null);
    assert.equal((await webUsage(fast, fastWeb)).budget, null);
  });

  it("/admin/people/:id/meters keeps its shape and sends no budget", async () => {
    const service = await world();
    await subscribe(service, "plus");
    const web = await webSession(service, { id: 100, login: "alice" });
    const key = await apiKey(service, web);
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    assert.equal((await chat(service, key, MODEL)).status, 200);
    assert.ok((await v1Usage(service, key)).budget, "the usage endpoint has a budget");

    const admin = { headers: { cookie: await adminCookie(service) } };
    const current = await service.request("GET", "/admin/people/100/meters", admin);
    assert.equal(current.status, 200, await current.clone().text());
    const currentBody = (await current.json()) as Record<string, any>;
    assert.equal("budget" in currentBody.usage, false, "no budget on the admin meter view");

    // An earlier week (?at=) must not show this week's budget either.
    const lastWeek = service.clock.now - 7 * DAY;
    const past = await service.request("GET", `/admin/people/100/meters?at=${encodeURIComponent(new Date(lastWeek).toISOString())}`, admin);
    assert.equal(past.status, 200, await past.clone().text());
    const pastBody = (await past.json()) as Record<string, any>;
    assert.equal("budget" in pastBody.usage, false, "no budget on a past week of the admin meter view");
  });

  it("budget is null for a trialing plan and when the shared budget is off", async () => {
    const trialing = await world();
    await subscribe(trialing, "plus", 100, { trial: { trialing: true, trialEnd: trialing.clock.now + 30 * DAY } });
    const trialingWeb = await webSession(trialing, { id: 100, login: "alice" });
    const trialingKey = await apiKey(trialing, trialingWeb);
    const trialingMe = (await (await trialing.request("GET", "/web/account", { token: trialingWeb, headers: DL })).json()) as Record<string, any>;
    assert.equal(trialingMe.plan.trialing, true, "the plan is still in its trial");
    assert.equal((await v1Usage(trialing, trialingKey)).budget, null);
    assert.equal((await webUsage(trialing, trialingWeb)).budget, null);

    const off = await world({ PLAN_BUDGET_ON: "false" });
    await subscribe(off, "plus");
    const offWeb = await webSession(off, { id: 100, login: "alice" });
    const offKey = await apiKey(off, offWeb);
    assert.equal((await v1Usage(off, offKey)).budget, null);
    assert.equal((await webUsage(off, offWeb)).budget, null);
  });

  it("budget is null for a stacked account and returns once the stacking window ends", async () => {
    const service = await world();
    await subscribe(service, "plus", 100);
    await service.signIn({ id: 101, login: "bob" });
    await subscribe(service, "plus", 101);
    const web100 = await webSession(service, { id: 100, login: "alice" });
    const key100 = await apiKey(service, web100);
    const web101 = await webSession(service, { id: 101, login: "bob" });
    const key101 = await apiKey(service, web101);
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    assert.equal((await chat(service, key100, MODEL)).status, 200);
    assert.equal((await chat(service, key101, MODEL)).status, 200);

    const cookie = await adminCookie(service);
    const stacked = await service.request("POST", "/admin/config", { headers: { cookie }, body: { planStackedUntil: { "100": "2027-01-05T19:33:00Z" } } });
    assert.equal(stacked.status, 200, await stacked.clone().text());
    assert.equal((await v1Usage(service, key100)).budget, null, "stacked account 100 has no shared budget");
    assert.ok((await v1Usage(service, key101)).budget, "unstacked account 101 keeps its shared budget");

    const unstacked = await service.request("POST", "/admin/config", { headers: { cookie }, body: { planStackedUntil: { "100": "2026-01-01T00:00:00Z" } } });
    assert.equal(unstacked.status, 200, await unstacked.clone().text());
    assert.ok((await v1Usage(service, key100)).budget, "account 100 has its shared budget again");
  });
});
