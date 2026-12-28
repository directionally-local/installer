import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { countedLimit } from "../src/plans.js";
import { autoTopupNotice, FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { adminCookie } from "./admin-web.js";

/**
 * Path E (ENG-104): when a Free account hits its week's cap, top it up automatically (+50M real
 * tokens at the plan mix, once per account ever, 7-day expiry) and serve the request, instead of
 * refusing. It is the admin's token grant (grant.ts, ENG-95) under a fixed id, so a retry or a
 * later cap hit grants nothing more. Never a blocked or suspended account; a zero DeepSeek budget
 * still refuses (ENG-52). Both the amount and the switch are runtime settings, off by default.
 */

const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
// One request of luminalUsage(4000, 10, 3800) counts 200 x 1 + 3800 x 0.02 + 10 = 286.
// A 5,000 real-token week (95.5% caching applied) is 321 counted: the 3rd request is over.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };
// A bigger request, 580 counted (luminalUsage(4000, 10, 3500): 500 x 1 + 3500 x 0.02 + 10). A
// 1,000-counted week (15,601 real tokens) fits two under it; the third is over. A top-up of 580
// counted (9,048 real) is exactly one request's charge, so one served request spends it to zero.
const BIG_USAGE = luminalUsage(4_000, 10, 3_500);
const WIDE = { FREE_PLAN_WEEKLY_REAL_TOKENS: "15601" };
const BIG_TOPUP = 9_048;
const DEFAULT_TOPUP = countedLimit(50_000_000, 0.02); // 3,205,000 counted

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

async function admin(service: Service): Promise<string> {
  return (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

type GithubUser = { id: number; login: string; email?: string };

async function freeAccount(service: Service, user: GithubUser) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  const account = parseAccountId(body.account?.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { token: body.token as string, key: ((await made.json()) as { key: string }).key, account };
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

async function content(response: Response): Promise<string> {
  return ((await response.json()) as any).choices[0].message.content as string;
}

const personView = async (service: Service, token: string, githubId: number) =>
  (await (await service.request("GET", `/admin/people/${githubId}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;

// Build a Free account past its week: two requests each count 286, and the week's 321 counted
// cap is crossed. They must be settled between requests (the in-flight estimate otherwise holds).
async function pastTheWeek(service: Service, user: GithubUser) {
  await setConfig(service, { freePlan: "on" });
  const { key, account } = await freeAccount(service, user);
  assert.equal((await chat(service, key)).status, 200);
  await service.settle();
  assert.equal((await chat(service, key)).status, 200);
  await service.settle();
  return { key, account };
}

describe("the automatic top-up: settings", () => {
  it("is off by default, +50M real tokens, and both are runtime settings", () => {
    assert.equal(FREE_PLAN_DEFAULTS.autoTopupOn, false);
    assert.equal(FREE_PLAN_DEFAULTS.autoTopupRealTokens, 50_000_000);
    assert.deepEqual(parseSettingsUpdate({ autoTopupOn: true, autoTopupRealTokens: 50_000_000 }), {
      changes: [
        { key: "autoTopupOn", value: true },
        { key: "autoTopupRealTokens", value: 50_000_000 },
      ],
    });
    assert.ok("error" in parseSettingsUpdate({ autoTopupOn: "yes" }));
    // The notice names the configured amount, not a fixed "+50M".
    assert.equal(autoTopupNotice(50_000_000), "You hit this week's limit, so here's +50M tokens on us. Keep going.");
    assert.equal(autoTopupNotice(12_000_000), "You hit this week's limit, so here's +12M tokens on us. Keep going.");
  });
});

describe("the automatic top-up: the first cap hit", () => {
  it("tops the account up once, serves the request and shows the notice", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    const { key, account } = await pastTheWeek(service, { id: 8801, login: "burner", email: "burner@example.com" });
    assert.equal((await personView(service, adminToken, account)).allowance.topups.tokensLeft, 0, "nothing granted before the cap");

    await setConfig(service, { autoTopupOn: true });
    const served = await chat(service, key);
    assert.equal(served.status, 200, await served.clone().text());
    // ENG-1136: the notice is in x-dl-notice only; the answer is the provider's own.
    assert.equal(served.headers.get("x-dl-notice"), autoTopupNotice(50_000_000));
    assert.equal(await content(served), "hi");
    await service.settle();

    const view = await personView(service, adminToken, account);
    assert.equal(view.tokenGrants.length, 1, JSON.stringify(view.tokenGrants));
    assert.equal(view.tokenGrants[0].id, `grant:auto-cap-${account}`);
    assert.equal(view.tokenGrants[0].model, MODEL, "scoped to DeepSeek, never Kimi");
    assert.equal(view.tokenGrants[0].tokens, DEFAULT_TOPUP);
    assert.equal(view.tokenGrants[0].left, DEFAULT_TOPUP - 286);
    assert.ok(Date.parse(view.tokenGrants[0].expiresAt) > service.clock.now + 6 * 86_400_000, "about seven days");
    // The funnel: one topup_granted row, under the grant's id (a retry adds nothing).
    const funnel = (await (await service.request("GET", "/admin/funnel?since=0", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.deepEqual(funnel.events.topup_granted, { count: 1, accounts: 1 });
  });
});

describe("the automatic top-up: once per account, ever", () => {
  it("after the top-up runs out, the same cap hit is the normal refusal, with no second grant", async () => {
    const service = await world(WIDE);
    service.setLuminal(() => completion(BIG_USAGE));
    const adminToken = await admin(service);
    await setConfig(service, { freePlan: "on" });
    const { key, account } = await freeAccount(service, { id: 8802, login: "spent", email: "spent@example.com" });
    // Two requests under the week's cap, each counting 580.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    // The amount and the switch as runtime settings: a top-up of exactly one request's charge.
    await setConfig(service, { autoTopupOn: true, autoTopupRealTokens: BIG_TOPUP });

    const served = await chat(service, key);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.equal((await personView(service, adminToken, account)).allowance.topups.tokensLeft, 0, "the top-up is spent to zero");

    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "free_plan_limit");
    // Nothing was granted again: a second top-up of one request would have served it.
    assert.equal((await personView(service, adminToken, account)).tokenGrants.length, 0);
  });

  it("never tops a blocked account up", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    const { key, account } = await pastTheWeek(service, { id: 8803, login: "blocked", email: "blocked@example.com" });
    await setConfig(service, { autoTopupOn: true });
    assert.equal((await service.request("POST", `/admin/people/${account}/block`, { headers: { cookie: await adminCookie(service) } })).status, 200);

    const refused = await chat(service, key);
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as any).error.code, "blocked");
    const view = await personView(service, adminToken, account);
    assert.equal(view.tokenGrants.length, 0);
    assert.equal(view.allowance.topups.tokensLeft, 0);
  });

  it("does nothing while the switch is off (the default): the cap is the normal refusal", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    const { key, account } = await pastTheWeek(service, { id: 8804, login: "offswitch", email: "offswitch@example.com" });

    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "free_plan_limit");
    assert.equal((await personView(service, adminToken, account)).tokenGrants.length, 0);
  });

  it("ENG-913: with the switch explicitly off (the live setting since 22 Dec), a Free account at its cap gets the plain weekly refusal: no grant, no top-up notice, no topup_granted funnel row", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    const { key, account } = await pastTheWeek(service, { id: 8805, login: "switchoff", email: "switchoff@example.com" });
    await setConfig(service, { autoTopupOn: false });

    const refused = await chat(service, key);
    assert.equal(refused.status, 402, await refused.clone().text());
    const body = (await refused.json()) as any;
    assert.equal(body.error.code, "free_plan_limit");
    // The refusal names the reset, not a top-up, and describes Free as paused until the reset.
    assert.match(body.error.message, /Your Free week is used up/);
    assert.match(body.error.message, /Your week resets Mon 00:00 UTC/);
    assert.doesNotMatch(body.error.message, /on us|tokens on us|\+50M/i);
    assert.equal(typeof body.error.upgrade, "object");
    // Nothing was granted and no auto top-up event was recorded.
    const view = await personView(service, adminToken, account);
    assert.equal(view.tokenGrants.length, 0);
    assert.equal(view.allowance.topups.tokensLeft, 0);
    const funnel = (await (await service.request("GET", "/admin/funnel?since=0", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.deepEqual(funnel.events.topup_granted, { count: 0, accounts: 0 }, "no topup_granted row");
  });
});
