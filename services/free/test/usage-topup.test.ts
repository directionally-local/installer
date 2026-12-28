import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";
import { isoDay } from "../src/week.js";

/**
 * ENG-689: GET /web/usage includes requests paid from a bonus grant or top-up pack in its display
 * totals, per-day chart and by-tool table, while the plan meter that drives caps stays unchanged.
 */

const KEYS = {
  OPENAI_API_KEY: "sk_test_dummy",
  LUMINAL_API_KEY: "sk_test_dummy",
  OPENRELAY_API_KEY: "sk_test_dummy",
  OPENRELAY_STATUS: "on",
  DL_ONLY: "false",
  SPEED_PROBES: "false",
};
// One request of luminalUsage(4000, 10, 3800) counts 200 x 1 + 3800 x 0.02 + 10 = 286.
// A 5,000 real-token week (95.5% caching applied) is 321 counted: the 3rd request is over.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

async function github(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

async function freeAccount(service: Service, user: { id: number; login: string; email: string }) {
  const response = await github(service, user);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  const account = parseAccountId(body.account?.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { token: body.token as string, key: ((await made.json()) as { key: string }).key, account };
}

const chat = (service: Service, key: string) =>
  service.request("POST", "/v1/chat/completions", { token: key, headers: { "x-dl-harness": "autopilot" }, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

const grant = async (service: Service, githubId: number, body: Record<string, unknown>) => {
  const response = await service.request("POST", `/admin/people/${githubId}/grant`, { headers: { cookie: await adminCookie(service) }, body });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

describe("GET /web/usage includes grant-paid requests without changing the plan meter", () => {
  it("shows top-up requests in totals, days and tools while caps and plan meters stay plan-only", async () => {
    const service = await world(SMALL);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, key, account } = await freeAccount(service, { id: 8900, login: "topupusage", email: "topupusage@example.com" });

    // Two requests spend the Free plan's week: 572 counted, 8,020 real.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();

    // 10,000 real tokens at the plan mix: 10,000 x 0.0641 = 641 counted.
    const granted = await grant(service, account, { id: "eng689-topup", realTokens: 10_000, days: 30 });
    assert.equal(granted.status, 200);
    assert.equal(granted.body.grant.tokens, 641);

    // One more request is served off the grant (source topup): 286 counted, 4,010 real.
    const served = await chat(service, key);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();

    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    assert.equal(usage.totals.requests, 3);
    assert.equal(usage.totals.realTokens, 12_030);
    assert.equal(usage.totals.countedTokens, 858);
    assert.equal(usage.totals.cachedInput, 11_400);
    assert.equal(usage.totals.freshInput, 600);
    assert.equal(usage.totals.output, 30);

    const today = usage.days.find((day: any) => day.day === isoDay(service.clock.now));
    assert.ok(today, JSON.stringify(usage.days));
    assert.equal(today.realTokens, 12_030);
    assert.equal(today.countedTokens, 858);

    assert.deepEqual(
      usage.tools.map((tool: any) => [tool.tool, tool.requests, tool.realTokens, tool.countedTokens]),
      [["autopilot", 3, 12_030, 858]],
    );

    // The plan meter and cap math are unchanged: only the two plan requests count.
    assert.equal(usage.freePlan.countedUsed, 572);
    assert.equal(usage.freePlan.realUsed, 8_020);
    const deepseek = usage.models.find((model: any) => model.model === MODEL);
    assert.ok(deepseek, JSON.stringify(usage.models));
    assert.equal(deepseek.countedTokens, 572, "the model's bar number stays plan-only");
    assert.equal(deepseek.requests, 3, "the model's display usage includes the grant-paid request");
    assert.equal(deepseek.realTokens, 12_030);

    const meters = (await (await service.request("GET", `/admin/people/${account}/meters`, { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.equal(meters.meters.models[0].counted, 572);
    assert.equal(meters.meters.models[0].prompt, 8_000, "top-up prompt is not in the plan meter");
    assert.deepEqual(
      meters.meters.tools.map((tool: any) => [tool.tool, tool.requests]),
      [["tool:autopilot", 2]],
      "plan tool meter stays plan-only",
    );
    assert.equal(meters.meters.topup.models[0].counted, 286, "the grant-paid request is in the separate display-only meter");
    assert.equal(meters.meters.topup.models[0].prompt, 4_000);
    assert.deepEqual(meters.meters.topup.tools.map((tool: any) => [tool.tool, tool.requests]), [["tool:autopilot", 1]]);

    // One more request runs the grant out; the next is the Free plan's refusal again.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "free_plan_limit");
  });
});
