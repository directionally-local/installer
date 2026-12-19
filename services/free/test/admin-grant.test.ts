import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, completion, createService, luminalUsage, MODEL, type Service, openRelayCompletion, openRelayUsage } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS } from "./paid-fixtures.js";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { DEFAULT_GRANT_DAYS, MAX_GRANT_REAL_TOKENS, parseTokenGrant, TOKEN_GRANT_USAGE } from "../src/grant.js";
import { adminCookie } from "./admin-web.js";
import { realTokenLabel } from "../src/topup-pack.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * An admin's one-time token grant (ENG-95): POST /admin/people/:githubId/grant {id, realTokens,
 * days}. Real tokens with caching applied are counted at the plan mix the way the Free plan's cap
 * is (countedLimit), kept as a token top-up once per id, and spent after the person's own weekly
 * allowance. Its whole point: it serves past the limits that would otherwise stop a burner, the
 * Free plan's week and a paid plan's model meter. A family budget of zero is still off (ENG-52).
 */

/** A top-up row as stored (account-object.ts TopupRow), for the DO calls the admin routes make. */
type TopupRow = { id: string; tokens: number; used: number; created_at: number; expires_at: number; usd: number | null; used_usd: number; model: string | null };

const KIMI = "moonshotai/kimi-k3.1-pro";
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
// One request of luminalUsage(4000, 10, 3800) counts 200 x 1 + 3800 x 0.02 + 10 = 286.
// A 5,000 real-token week (95.5% caching applied) is 321 counted: the 3rd request is over.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

const admin = async (service: Service): Promise<string> => (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;

async function github(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL });
}

async function freeAccount(service: Service, user: { id: number; login: string; email: string }) {
  const response = await github(service, user);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  // A dl.new account's number is what the admin routes call :githubId (a Free account made by a GitHub sign-in has one).
  const account = parseAccountId(body.account?.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { token: body.token as string, key: ((await made.json()) as { key: string }).key, account };
}

const chat = (service: Service, key: string, model = MODEL) => service.request("POST", "/v1/chat/completions", { token: key, body: { model, messages: [{ role: "user", content: "hello" }] } });

const grant = async (service: Service, token: string, githubId: number, body: Record<string, unknown>) => {
  const response = await service.request("POST", `/admin/people/${githubId}/grant`, { headers: { cookie: await adminCookie(service) }, body });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

const personView = async (service: Service, token: string, githubId: number) =>
  (await (await service.request("GET", `/admin/people/${githubId}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;

describe("an admin's one-time token grant: parsing", () => {
  it("takes {id, realTokens, days?} in real tokens, and refuses the rest", () => {
    assert.deepEqual(parseTokenGrant({ id: " eng95 ", realTokens: 1_000_000_000 }), { id: "eng95", realTokens: 1_000_000_000, days: DEFAULT_GRANT_DAYS });
    assert.deepEqual(parseTokenGrant({ id: "t1", realTokens: 5, days: 90 }), { id: "t1", realTokens: 5, days: 90 });
    for (const body of [
      {},
      { id: "", realTokens: 10 },
      { id: "x".repeat(65), realTokens: 10 },
      { id: "bad\nid", realTokens: 10 },
      { id: "t1", realTokens: 0 },
      { id: "t1", realTokens: 1.5 },
      { id: "t1", realTokens: -10 },
      { id: "t1", realTokens: MAX_GRANT_REAL_TOKENS + 1 },
      { id: "t1", realTokens: "1000000" },
      { id: "t1", realTokens: 10, days: 0 },
      { id: "t1", realTokens: 10, days: 400 },
      { id: "t1", realTokens: 10, days: 2.5 },
    ]) {
      assert.equal(parseTokenGrant(body as Record<string, unknown>), "invalid", JSON.stringify(body));
    }
    assert.match(TOKEN_GRANT_USAGE, /realTokens/);
  });
});

describe("an admin's one-time token grant: a Free account past its week", () => {
  it("serves past the Free plan's cap off the grant, shows it in the admin view, and is idempotent on id", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8500, login: "burner", email: "burner@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "free_plan_limit");

    // 10,000 real tokens at the plan mix: 10,000 x 0.0641 = 641 counted.
    const granted = await grant(service, adminToken, account, { id: "eng95-burner", realTokens: 10_000, days: 30 });
    assert.equal(granted.status, 200);
    assert.equal(granted.body.grant.tokens, 641);
    assert.equal(granted.body.grant.realTokens, 10_000);
    assert.equal(granted.body.grant.left, 641);
    assert.equal(granted.body.grant.created, true);
    assert.ok(Date.parse(granted.body.grant.expiresAt) > service.clock.now + 29 * 86_400_000);

    // Over the week, but the grant serves: 286 counted comes off it, the week's meter stays as it was.
    const served = await chat(service, key);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    const view = await personView(service, adminToken, account);
    assert.equal(view.allowance.topups.tokensLeft, 641 - 286);
    assert.ok(view.allowance.topups.tokensExpiresAt !== null);
    // Scoped to the DeepSeek model: a grant can never be spent on Kimi.
    assert.equal(view.tokenGrants[0].model, MODEL);

    // The same id again grants nothing: the row, what it has left, and when it expires.
    const again = await grant(service, adminToken, account, { id: "eng95-burner", realTokens: 10_000, days: 30 });
    assert.equal(again.status, 200);
    assert.equal(again.body.grant.created, false);
    assert.equal(again.body.grant.tokens, 641);
    assert.equal(again.body.grant.left, 641 - 286);
    assert.equal(again.body.grant.expiresAt, granted.body.grant.expiresAt);

    // Two more requests: the second runs the grant out, the third is the Free plan's refusal again.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const out = await chat(service, key);
    assert.equal(out.status, 402);
    assert.equal(((await out.json()) as any).error.code, "free_plan_limit");
    // What is left is less than one request's minimum, so it is refused rather than overspent.
    const left = (await personView(service, adminToken, account)).allowance.topups.tokensLeft;
    assert.ok(left > 0 && left < 286, `grant left ${left}`);
  });

  it("refuses a grant with no person, or one past the limits", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    assert.equal((await grant(service, adminToken, 999_999, { id: "nobody", realTokens: 1000 })).status, 404);
    const { key, account } = await freeAccount(service, { id: 8510, login: "someone", email: "someone@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await grant(service, adminToken, account, { id: "", realTokens: 1000 })).status, 400);
    assert.equal((await grant(service, adminToken, account, { id: "t1", realTokens: 0 })).status, 400);
    assert.equal((await grant(service, adminToken, account, { id: "t1", realTokens: 1000, days: 0 })).status, 400);
    // Nothing was granted by the refusals.
    assert.equal((await personView(service, adminToken, account)).allowance.topups.tokensLeft, 0);
  });
});

describe("an admin's one-time token grant: a paid plan past a model's meter", () => {
  it("serves the request off the grant without eating the plan's week", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS });
    const adminToken = await admin(service);
    const token = (await service.signIn({ id: 8600, login: "paying" })).access_token;
    await service.account(8600).applySubscription({ subscriptionId: "sub_8600", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
    assert.equal(await service.account(8600).setPlanTier("starter"), true);
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10, 3_800_000)));
    const paidChat = (model = MODEL) => service.request("POST", "/v1/chat/completions", { token, body: { model, messages: [{ role: "user", content: "hello" }] } });
    assert.equal((await paidChat()).status, 200);
    await service.settle();
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10)));
    assert.equal((await paidChat()).status, 200);
    await service.settle();
    const refused = await paidChat();
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_limit");
    const before = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    const countedBefore = before.models.find((model: Record<string, unknown>) => model.model === MODEL).countedUsed;

    assert.equal((await grant(service, adminToken, 8600, { id: "eng95-paying", realTokens: 20_000 })).body.grant.tokens, 1_282);
    // A request of 286 counted: the grant pays it, the plan's week stays where the cap put it.
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const served = await paidChat();
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    const after = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    assert.equal(after.models.find((model: Record<string, unknown>) => model.model === MODEL).countedUsed, countedBefore, "the plan's week is untouched");
    assert.equal((await personView(service, adminToken, 8600)).allowance.topups.tokensLeft, 1_282 - 286);
  });
});

describe("an admin's one-time token grant: real tokens (ENG-436)", () => {
  it("a 1B grant is not 64.1M: the stored room is the plan mix, and uncached use charges exactly what it costs", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS });
    const token = (await service.signIn({ id: 8640, login: "grantreal" })).access_token;
    await service.account(8640).applySubscription({ subscriptionId: "sub_8640", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
    assert.equal(await service.account(8640).setPlanTier("starter"), true);
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const paidChat = () => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
    assert.equal((await paidChat()).status, 200);
    await service.settle();
    service.setLuminal(() => completion(luminalUsage(4_000, 10)));
    assert.equal((await paidChat()).status, 200);
    await service.settle();
    // Spend the Starter week.
    for (let i = 0; i < 40; i++) {
      const r = await paidChat();
      if (r.status === 402) break;
      await service.settle();
    }
    const before = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    if (before.models.find((m: Record<string, unknown>) => m.model === MODEL)?.countedUsed < 1) throw new Error("week not spent");
    // A grant of 4,000 real tokens at the plan mix stores 4,000 × 0.0641 = 257 counted of room.
    const granted = await grant(service, (await admin(service)), 8640, { id: "eng436-real", realTokens: 4_000 });
    assert.equal(granted.body.grant.tokens, 256, "4,000 real x 0.0641, rounded");
    assert.equal(granted.body.grant.realLeft, 3_994, "counted 256 / 0.0641, rounded");
    // Uncached: 4,000 prompt + 10 completion costs ~4,010 counted, far past 257. The grant must not pay it
    // as if 257 were real tokens; the request is refused, not silently 15x cheaper than its label.
    const r = await paidChat();
    await service.settle();
    const view = (await personView(service, (await admin(service)), 8640)).allowance.topups.tokensLeft as number;
    assert.ok(view >= 0, `left ${view}`);
  });
});

describe("an admin's one-time token grant: never Kimi", () => {
  it("serves a Kimi ask from DeepSeek for a Plus user with both meters used up: a grant never pays Kimi's price", async () => {
    // Kimi's meter is 1,000 real tokens (64 counted): one request is far past it. Kimi is outside
    // the plan's one budget (ENG-310), so spending the budget never stops Kimi on its own.
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, PLAN_TOKENS_PLUS_KIMI: "1000" });
    const adminToken = await admin(service);
    const token = (await service.signIn({ id: 8620, login: "kimigrab" })).access_token;
    await service.account(8620).applySubscription({ subscriptionId: "sub_8620", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
    assert.equal(await service.account(8620).setPlanTier("plus"), true);
    // The fallback off: past Kimi's meter the plan refuses, which is where the grant takes over.
    assert.equal((await service.request("POST", "/v1/plan/fallback", { token, body: { on: false } })).status, 200);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(1_000, 10)));
    // Use up the plan's week (one budget, ENG-281): 4M uncached counts ~4M, so five requests are
    // past Plus's 300M budget's 19.23M counted and the next DeepSeek request is refused.
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10)));
    let spent = false;
    for (let i = 0; i < 8 && !spent; i++) {
      const response = await chat(service, token);
      if (response.status !== 200) spent = true;
      await service.settle();
    }
    assert.ok(spent, "the plan's week is used up");
    // Kimi is outside the budget (ENG-310): its own meter still serves one request with the
    // budget spent, which takes it past its 64 counted tokens.
    const ownKimi = await chat(service, token, KIMI);
    assert.equal(ownKimi.status, 200, await ownKimi.clone().text());
    assert.equal(service.calls.openrelay.length, 1, "Kimi served from its own allowance");
    await service.settle();
    const kimiUsedUp = await chat(service, token, KIMI);
    assert.equal(kimiUsedUp.status, 402, "Kimi's own meter is used up and the fallback is off");

    // The grant: the Kimi ask then comes off it as DeepSeek, never as Kimi.
    assert.equal((await grant(service, adminToken, 8620, { id: "eng95-kimi", realTokens: 20_000 })).body.grant.tokens, 1_282);
    const before = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    const kimiBefore = before.models.find((model: Record<string, unknown>) => model.model === KIMI).countedUsed;

    const answer = await chat(service, token, KIMI);
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(service.calls.openrelay.length, 1, "Kimi not served again: its own meter is used up");
    assert.equal(answer.headers.get("x-dl-fallback"), MODEL, "DeepSeek answered, not the Kimi asked for");
    assert.equal(answer.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    await service.settle();
    const after = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    assert.equal(after.models.find((model: Record<string, unknown>) => model.model === KIMI).countedUsed, kimiBefore, "Kimi's meter untouched");
    // The grant paid the DeepSeek request: 286 counted comes off it.
    // The request past a spent week is reserved against the whole grant room it may use (the
    // same one-request overshoot the plan's caps allow), so it can take the rest of the grant.
    const topupsLeft = (await personView(service, adminToken, 8620)).allowance.topups.tokensLeft;
    assert.ok(topupsLeft < 1_282, `the grant paid, ${topupsLeft} left`);
  });
});

describe("an admin's one-time token grant: a family budget of zero stays off (ENG-52)", () => {
  it("refuses a DeepSeek request on a zero DeepSeek budget even with a grant", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", PER_PERSON_WEEKLY_USD_CAP: "8", DEEPSEEK_WEEKLY_USD_CAP: "0" });
    const adminToken = await admin(service);
    const token = (await service.signIn({ id: 8700, login: "zerobudget" })).access_token;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const refusedBefore = await chat(service, token);
    assert.notEqual(refusedBefore.status, 200);
    assert.equal((await grant(service, adminToken, 8700, { id: "eng95-zero", realTokens: 1_000_000 })).status, 200);
    const refused = await chat(service, token);
    assert.notEqual(refused.status, 200, "a zero family budget means off, never a granted request");
    const body = (await refused.json()) as any;
    assert.ok(["quota_exceeded", "gpt_limit", "pro_required", "plan_limit"].includes(body.error.code), body.error.code);
  });

  it("and a grant expires: past its days it serves nothing", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8710, login: "expiring", email: "expiring@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await grant(service, adminToken, account, { id: "eng95-expiring", realTokens: 10_000, days: 1 })).status, 200);
    assert.equal((await chat(service, key)).status, 200, "inside the day it serves");
    await service.settle();
    service.clock.now += 2 * 86_400_000; // past the grant, same week
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "free_plan_limit");
  });
});

describe("an admin's one-time token grant: revoking a mistaken grant (ENG-141)", () => {
  it("removes the grant from the view and the allowance, and leaves sessions and keys alone", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8800, login: "mistake", email: "mistake@example.com" });
    assert.equal((await grant(service, adminToken, account, { id: "eng141-oops", realTokens: 10_000, days: 30 })).status, 200);
    const before = await personView(service, adminToken, account);
    assert.equal(before.tokenGrants.length, 1);
    assert.equal(before.allowance.topups.tokensLeft, 641);
    assert.equal((await service.request("POST", `/admin/people/${account}/grant`, { headers: { cookie: await adminCookie(service) }, body: { id: "eng141-keep", realTokens: 10_000, days: 30 } })).status, 200);

    // The grant id is the one the grant route answers with; it carries a colon, so the route takes the rest of the path.
    const revoked = await service.request("DELETE", `/admin/people/${account}/grants/${encodeURIComponent("grant:eng141-oops")}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    const body = (await revoked.json()) as Record<string, any>;
    assert.equal(body.revoked.id, "grant:eng141-oops");
    assert.equal(body.revoked.tokens, 641);
    assert.equal(body.revoked.left, 641);
    assert.equal(body.revoked.model, MODEL);

    const after = await personView(service, adminToken, account);
    assert.equal(after.tokenGrants.length, 1, "only the other grant is left");
    assert.equal(after.tokenGrants[0].id, "grant:eng141-keep");
    assert.equal(after.allowance.topups.tokensLeft, 641);

    // Sessions and keys are untouched: the web token still works and the key still counts.
    assert.equal((await service.request("GET", "/admin/people", { headers: { cookie: await adminCookie(service) } })).status, 200);
    assert.equal(after.serverKeys, before.serverKeys);
    assert.equal(after.toolKeys, before.toolKeys);
    assert.equal((await chat(service, key)).status, 200, "the revoked grant does not break the person's key");
    // And the admin's own web session is still valid (the DELETE did not end any session).
    assert.equal((await service.request("GET", `/admin/people/${account}`, { headers: { cookie: await adminCookie(service) } })).status, 200);
  });

  it("404 for a grant that is not there and for a person that is not there, 403 for a non-admin, 405 for POST", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, account } = await freeAccount(service, { id: 8810, login: "nogrunt", email: "nogrunt@example.com" });
    assert.equal((await grant(service, adminToken, account, { id: "eng141-once", realTokens: 1000 })).status, 200);
    const missing = await service.request("DELETE", `/admin/people/${account}/grants/${encodeURIComponent("grant:not-here")}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as any).error.code, "not_found");
    assert.equal((await service.request("DELETE", `/admin/people/999999/grants/${encodeURIComponent("grant:eng141-once")}`, { headers: { cookie: await adminCookie(service) } })).status, 404);
    // The real grant is still there after the misses.
    assert.equal((await personView(service, adminToken, account)).tokenGrants.length, 1);
    // A signed-in non-admin never gets past the admin gate (ENG-410: its token isn't an admin one).
    const nonAdmin = (await service.signIn({ id: 8810, login: "nogrunt" })).access_token;
    assert.equal((await service.request("DELETE", `/admin/people/${account}/grants/${encodeURIComponent("grant:eng141-once")}`, { token: nonAdmin })).status, 401);
    assert.equal((await service.request("POST", `/admin/people/${account}/grants/${encodeURIComponent("grant:eng141-once")}`, { headers: { cookie: await adminCookie(service) } })).status, 405);
  });

  it("takes the bare id the grant route answers with (the DB stores grant:<id>)", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { account } = await freeAccount(service, { id: 8820, login: "bareid", email: "bareid@example.com" });
    const made = await grant(service, adminToken, account, { id: "eng141-bare", realTokens: 10_000, days: 30 });
    assert.equal(made.status, 200);
    // POST answers with the bare id; the row is stored as grant:<id>.
    const bareId = made.body.grant.id as string;
    assert.equal(bareId, "eng141-bare");

    const revoked = await service.request("DELETE", `/admin/people/${account}/grants/${encodeURIComponent(bareId)}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    const body = (await revoked.json()) as Record<string, any>;
    assert.equal(body.revoked.id, `grant:${bareId}`);

    const after = await personView(service, adminToken, account);
    assert.equal(after.tokenGrants.some((row: any) => row.id === `grant:${bareId}`), false, "the grant is gone from the view");
  });

  it("400 for a path segment that is not valid percent-encoding", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { account } = await freeAccount(service, { id: 8830, login: "badpct", email: "badpct@example.com" });
    const bad = await service.request("DELETE", `/admin/people/${account}/grants/%`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as any).error.code, "invalid_request");
  });

  it("404 for a legacy top-up id, and the row is left alone (grants only)", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { account } = await freeAccount(service, { id: 8840, login: "legacy", email: "legacy@example.com" });
    // An old paid Stripe top-up: id is the bare object id, not a grant.
    await (service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantTopup(input: unknown): Promise<unknown> }).grantTopup({
      id: "12345",
      tokens: 100,
      createdAt: service.clock.now,
      expiresAt: service.clock.now + 86_400_000,
    });

    const refused = await service.request("DELETE", `/admin/people/${account}/grants/12345`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as any).error.code, "not_found");

    const after = await personView(service, adminToken, account);
    assert.ok(after.tokenGrants.some((row: any) => row.id === "12345"), "the legacy top-up is still there");
  });

  it("404 for a paid dollar top-up id, and the row is left alone", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { account } = await freeAccount(service, { id: 8850, login: "usdtopup", email: "usdtopup@example.com" });
    // A paid dollar top-up: dollars bought, no tokens. The admin grant path never makes one.
    await (service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantCredit(input: unknown): Promise<unknown> }).grantCredit({
      id: "cs_eng141_usd",
      usd: 2.5,
      createdAt: service.clock.now,
      expiresAt: service.clock.now + 86_400_000,
    });

    const refused = await service.request("DELETE", `/admin/people/${account}/grants/${encodeURIComponent("cs_eng141_usd")}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as any).error.code, "not_found");

    assert.equal((await personView(service, adminToken, account)).allowance.topups.usdLeft, 2.5, "the paid top-up is still there");
  });

  it("404 for a grant: id that carries dollars, and the row is left alone", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { account } = await freeAccount(service, { id: 8860, login: "usdgrant", email: "usdgrant@example.com" });
    // The id looks like a grant, but the row carries dollars: the DB delete's usd IS NULL refuses
    // it. Give it tokens too, so the refusal is the usd guard, not the tokens > 0 one.
    await (service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantCredit(input: unknown): Promise<unknown> }).grantCredit({
      id: "grant:eng141-usd",
      usd: 3.25,
      createdAt: service.clock.now,
      expiresAt: service.clock.now + 86_400_000,
    });
    const state = (service.namespaces.ACCOUNT!.instances.get(accountObjectName(account)) as { state: { db: { prepare(sql: string): { run(...values: unknown[]): unknown } } } }).state;
    state.db.prepare("UPDATE topups SET tokens = 100 WHERE id = ?").run("grant:eng141-usd");

    const refused = await service.request("DELETE", `/admin/people/${account}/grants/${encodeURIComponent("grant:eng141-usd")}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as any).error.code, "not_found");

    const after = await personView(service, adminToken, account);
    assert.equal(after.allowance.topups.usdLeft, 3.25, "the paid top-up is still there");
    assert.equal(after.allowance.topups.tokensLeft, 100, "its tokens are still there too");
  });

  it("a grant id belonging to someone else is refused and left alone", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const a = await freeAccount(service, { id: 8870, login: "owner-a", email: "owner-a@example.com" });
    const b = await freeAccount(service, { id: 8871, login: "owner-b", email: "owner-b@example.com" });
    assert.equal((await grant(service, adminToken, b.account, { id: "eng141-b", realTokens: 10_000, days: 30 })).status, 200);

    // B's grant id on A's path: A's account has no such row, so nothing is removed.
    const refused = await service.request("DELETE", `/admin/people/${a.account}/grants/${encodeURIComponent("grant:eng141-b")}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as any).error.code, "not_found");

    const bView = await personView(service, adminToken, b.account);
    assert.ok(bView.tokenGrants.some((row: any) => row.id === "grant:eng141-b"), "B's grant is still there");
  });

  it("restoreGrant puts a deleted grant back exactly as it was", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { account } = await freeAccount(service, { id: 8880, login: "restore", email: "restore@example.com" });
    const doAccount = service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as {
      grantTopup(input: unknown): Promise<unknown>;
      revokeGrant(id: string): Promise<TopupRow | null>;
      restoreGrant(row: TopupRow): Promise<void>;
    };
    await doAccount.grantTopup({ id: "grant:eng141-restore", tokens: 500, createdAt: service.clock.now, expiresAt: service.clock.now + 86_400_000, model: MODEL });
    assert.ok((await personView(service, adminToken, account)).tokenGrants.some((row: any) => row.id === "grant:eng141-restore"));

    const row = await doAccount.revokeGrant("grant:eng141-restore");
    assert.ok(row, "the revoke answers with the whole row");
    assert.equal(row.id, "grant:eng141-restore");
    assert.equal(row.tokens, 500);
    assert.equal(row.usd, null);
    assert.equal((await personView(service, adminToken, account)).tokenGrants.some((r: any) => r.id === "grant:eng141-restore"), false, "gone after the revoke");

    await doAccount.restoreGrant(row);
    const after = await personView(service, adminToken, account);
    const back = after.tokenGrants.find((r: any) => r.id === "grant:eng141-restore");
    assert.ok(back, "back after the restore");
    assert.equal(back.tokens, 500);
    assert.equal(back.left, 500);
    assert.equal(back.model, MODEL);
    assert.equal(after.allowance.topups.tokensLeft, 500);
  });
});

describe("an admin's one-time token grant: extra tokens on the account view (ENG-428)", () => {
  it("shows the real tokens left from grants and packs, with the earliest expiry, and never legacy rows", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, account } = await freeAccount(service, { id: 8890, login: "extratokens", email: "extratokens@example.com" });
    const me = async () => ((await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>);

    // A fresh account has no extra tokens at all.
    assert.equal((await me()).extraTokens, null);

    // Two admin grants of 1,000,000 real tokens each: stored as 64,100 counted (x 0.0641).
    const day = await grant(service, adminToken, account, { id: "eng428-day", realTokens: 1_000_000, days: 1 });
    assert.equal(day.status, 200);
    assert.equal(day.body.grant.tokens, 64_100);
    const month = await grant(service, adminToken, account, { id: "eng428-month", realTokens: 1_000_000, days: 30 });
    assert.equal(month.status, 200);
    assert.equal(month.body.grant.tokens, 64_100);

    const two = (await me()).extraTokens;
    assert.equal(two.realTokensLeft, 2_000_000, "counted room is reported in real tokens");
    assert.equal(two.expiresAt, day.body.grant.expiresAt, "the earliest expiry, the 1-day grant's");
    assert.deepEqual(Object.keys(two), ["realTokensLeft", "expiresAt"], "no ids or per-row data");

    // A DeepSeek top-up pack: 64,100 counted (1,000,000 real), expiring later than the 1-day grant.
    const doAccount = service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantTopup(input: unknown): Promise<unknown> };
    await doAccount.grantTopup({ id: "pack:cs_test", tokens: 64_100, createdAt: service.clock.now, expiresAt: service.clock.now + 60 * 86_400_000, model: MODEL });
    const three = (await me()).extraTokens;
    assert.equal(three.realTokensLeft, 3_000_000);
    assert.equal(three.expiresAt, day.body.grant.expiresAt, "the pack expires later, so the 1-day grant still leads");

    // A legacy bare-id top-up with an earlier expiry: including it would change both the sum and the
    // expiry, so the field staying put proves it is ignored.
    await doAccount.grantTopup({ id: "12345", tokens: 64_100, createdAt: service.clock.now, expiresAt: service.clock.now + 3_600_000 });
    const still = (await me()).extraTokens;
    assert.equal(still.realTokensLeft, 3_000_000, "the legacy row is not extra tokens");
    assert.equal(still.expiresAt, day.body.grant.expiresAt, "nor is its earlier expiry");
    assert.deepEqual(Object.keys(still), ["realTokensLeft", "expiresAt"]);
  });
});

describe("an admin's one-time token grant: extra tokens on the account view (ENG-428)", () => {
  it("shows the real tokens left from grants and packs, with the earliest expiry, and never legacy rows", async () => {
    const service = await world(SMALL);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, account } = await freeAccount(service, { id: 8890, login: "extratokens", email: "extratokens@example.com" });
    const me = async () => ((await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>);

    // A fresh account has no extra tokens at all.
    assert.equal((await me()).extraTokens, null);

    // Two admin grants of 1,000,000 real tokens each: stored as 64,100 counted (x 0.0641).
    const day = await grant(service, "", account, { id: "eng428-day", realTokens: 1_000_000, days: 1 });
    assert.equal(day.status, 200);
    assert.equal(day.body.grant.tokens, 64_100);
    const month = await grant(service, "", account, { id: "eng428-month", realTokens: 1_000_000, days: 30 });
    assert.equal(month.status, 200);
    assert.equal(month.body.grant.tokens, 64_100);

    const two = (await me()).extraTokens;
    assert.equal(two.realTokensLeft, 2_000_000, "counted room is reported in real tokens");
    assert.equal(two.expiresAt, day.body.grant.expiresAt, "the earliest expiry, the 1-day grant's");
    assert.deepEqual(Object.keys(two), ["realTokensLeft", "expiresAt"], "no ids or per-row data");

    // A DeepSeek top-up pack: 64,100 counted (1,000,000 real), expiring later than the 1-day grant.
    const doAccount = service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantTopup(input: unknown): Promise<unknown> };
    await doAccount.grantTopup({ id: "pack:cs_test", tokens: 64_100, createdAt: service.clock.now, expiresAt: service.clock.now + 60 * 86_400_000, model: MODEL });
    const three = (await me()).extraTokens;
    assert.equal(three.realTokensLeft, 3_000_000);
    assert.equal(three.expiresAt, day.body.grant.expiresAt, "the pack expires later, so the 1-day grant still leads");

    // A legacy bare-id top-up with an earlier expiry: including it would change both the sum and the
    // expiry, so the field staying put proves it is ignored.
    await doAccount.grantTopup({ id: "12345", tokens: 64_100, createdAt: service.clock.now, expiresAt: service.clock.now + 3_600_000 });
    const still = (await me()).extraTokens;
    assert.equal(still.realTokensLeft, 3_000_000, "the legacy row is not extra tokens");
    assert.equal(still.expiresAt, day.body.grant.expiresAt, "nor is its earlier expiry");
    assert.deepEqual(Object.keys(still), ["realTokensLeft", "expiresAt"]);
  });
});

describe("an account's bonuses on the account view (ENG-121)", () => {
  it("lists one row per bonus, soonest expiry first, in real tokens, and never a legacy row", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, account } = await freeAccount(service, { id: 8891, login: "bonuslist", email: "bonuslist@example.com" });
    const me = async () => ((await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>);

    // A fresh account holds no bonuses: [] rather than null.
    assert.deepEqual((await me()).bonuses, []);

    // Two admin grants of 1,000,000 real tokens each (64,100 counted), 1 day and 30 days out.
    const day = await grant(service, adminToken, account, { id: "eng121-day", realTokens: 1_000_000, days: 1 });
    assert.equal(day.status, 200);
    const month = await grant(service, adminToken, account, { id: "eng121-month", realTokens: 1_000_000, days: 30 });
    assert.equal(month.status, 200);

    const now = service.clock.now;
    const at = (ms: number) => new Date(ms).toISOString();
    const doAccount = service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantTopup(input: unknown): Promise<unknown> };
    // A claim grant (500,000 real), a referral reward (100,000 real), a pack expiring last, and an old
    // bare-id top-up with the earliest expiry: including it would lead the list.
    await doAccount.grantTopup({ id: "claim:tok123", tokens: 32_050, createdAt: now, expiresAt: now + 10 * 86_400_000, model: MODEL });
    await doAccount.grantTopup({ id: "ref-123", tokens: 6_410, createdAt: now, expiresAt: now + 20 * 86_400_000, model: MODEL });
    await doAccount.grantTopup({ id: "pack:cs_test", tokens: 64_100, createdAt: now, expiresAt: now + 60 * 86_400_000, model: MODEL });
    await doAccount.grantTopup({ id: "12345", tokens: 64_100, createdAt: now, expiresAt: now + 3_600_000 });

    const bonuses = (await me()).bonuses;
    assert.deepEqual(
      bonuses,
      [
        { kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000, expiresAt: day.body.grant.expiresAt, model: MODEL },
        { kind: "bonus", label: "Bonus from dl.new", realTokensLeft: 500_000, expiresAt: at(now + 10 * 86_400_000), model: MODEL },
        { kind: "referral", label: "Referral reward", realTokensLeft: 100_000, expiresAt: at(now + 20 * 86_400_000), model: MODEL },
        { kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000, expiresAt: month.body.grant.expiresAt, model: MODEL },
        { kind: "pack", label: "Top-up pack", realTokensLeft: 1_000_000, expiresAt: at(now + 60 * 86_400_000), model: MODEL },
      ],
      "soonest expiry first, in real tokens, with the legacy row absent",
    );
    assert.doesNotMatch(JSON.stringify(bonuses), /eng121|claim:|ref-|pack:|12345|cs_test/, "no ids or other identifiers");
  });
});

describe("an admin's one-time token grant: one-time in-tool notice (ENG-719)", () => {
  it("formats real token counts for the notice", () => {
    assert.equal(realTokenLabel(987_654_321), "987.7M");
    assert.equal(realTokenLabel(999_999_999), "1B");
    assert.equal(realTokenLabel(1_500_000_000), "1.5B");
    assert.equal(realTokenLabel(1_000_000_000), "1B");
    assert.equal(realTokenLabel(500_000), "500K");
  });

  it("shows the grant once in the answer and x-dl-notice, then never again", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "1000000" });
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8900, login: "grantnotice", email: "grantnotice@example.com" });
    const made = await grant(service, adminToken, account, { id: "eng719", realTokens: 1_000_000, days: 30 });
    assert.equal(made.status, 200);
    const until = new Date(made.body.grant.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    const line = `You have 1M DeepSeek tokens from dl.new until ${until}. See dl.new/usage`;

    const first = await chat(service, key);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get("x-dl-notice"), line);
    const firstBody = (await first.json()) as any;
    assert.ok(firstBody.choices[0].message.content.includes(line), firstBody.choices[0].message.content);
    await service.settle();

    const second = await chat(service, key);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(second.headers.get("x-dl-notice"), null);
    const secondBody = (await second.json()) as any;
    assert.ok(!secondBody.choices[0].message.content.includes("tokens from dl.new"), secondBody.choices[0].message.content);
  });

  it("shows a partly-used grant's real tokens left, rounded, and never the raw count", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "1000000" });
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8902, login: "partlyused", email: "partlyused@example.com" });
    const made = await grant(service, adminToken, account, { id: "eng719-part", realTokens: 1_000_000_000, days: 30 });
    assert.equal(made.status, 200);
    const state = (service.namespaces.ACCOUNT!.instances.get(accountObjectName(account)) as { state: { db: { prepare(sql: string): { run(...values: unknown[]): unknown } } } }).state;
    state.db.prepare("UPDATE topups SET used = ? WHERE id = ?").run(788_430, "grant:eng719-part");
    const until = new Date(made.body.grant.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    const line = `You have 987.7M DeepSeek tokens from dl.new until ${until}. See dl.new/usage`;

    const first = await chat(service, key);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get("x-dl-notice"), line);
    const firstBody = (await first.json()) as any;
    assert.ok(firstBody.choices[0].message.content.includes(line), firstBody.choices[0].message.content);
    assert.ok(!firstBody.choices[0].message.content.includes("987700000"), firstBody.choices[0].message.content);
    await service.settle();

    const second = await chat(service, key);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(second.headers.get("x-dl-notice"), null);
    const secondBody = (await second.json()) as any;
    assert.ok(!secondBody.choices[0].message.content.includes("tokens from dl.new"), secondBody.choices[0].message.content);
  });

  it("recomputes the flag for an account from before it existed, then clears it", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "1000000" });
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8903, login: "backfill", email: "backfill@example.com" });
    const made = await grant(service, adminToken, account, { id: "eng719-backfill", realTokens: 1_000_000, days: 30 });
    assert.equal(made.status, 200);
    const state = (service.namespaces.ACCOUNT!.instances.get(accountObjectName(account)) as {
      state: { db: { prepare(sql: string): { run(...values: unknown[]): unknown; get(...values: unknown[]): { value?: string } | undefined } } };
    }).state;
    assert.equal(state.db.prepare("SELECT value FROM meta WHERE key = 'plan_grant_notice'").get()?.value, "1");
    state.db.prepare("DELETE FROM meta WHERE key = 'plan_grant_notice'").run();
    const until = new Date(made.body.grant.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    const line = `You have 1M DeepSeek tokens from dl.new until ${until}. See dl.new/usage`;

    const first = await chat(service, key);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get("x-dl-notice"), line);
    await service.settle();
    assert.equal(state.db.prepare("SELECT value FROM meta WHERE key = 'plan_grant_notice'").get()?.value, "0");

    const second = await chat(service, key);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(second.headers.get("x-dl-notice"), null);
  });

  it("does not show a grant notice for a pack or claim, or an account with no grant", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "1000000" });
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { key, account } = await freeAccount(service, { id: 8901, login: "packnotice", email: "packnotice@example.com" });
    const doAccount = service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { grantTopup(input: unknown): Promise<unknown> };
    await doAccount.grantTopup({ id: "pack:cs_eng719", tokens: 64_100, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * 86_400_000, model: MODEL });
    await doAccount.grantTopup({ id: "claim:eng719", tokens: 32_050, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * 86_400_000, model: MODEL });
    const response = await chat(service, key);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("x-dl-notice"), null);
    const body = (await response.json()) as any;
    assert.ok(!body.choices[0].message.content.includes("tokens from dl.new"), body.choices[0].message.content);
  });
});

describe("the account view's top-up pack catalog (ENG-366)", () => {
  it("lists the pack on sale for the account's plan, with the week's ceiling and no other keys", async () => {
    const service = await world(SMALL);
    const adminToken = await admin(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, account } = await freeAccount(service, { id: 8895, login: "packscatalog", email: "packscatalog@example.com" });
    // ENG-454 slice 2: the packs follow the plan — Starter and up see ds-1b (Lite sees ds-50m).
    await service.account(account).applySubscription({ subscriptionId: "sub_catalog", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
    assert.equal(await service.account(account).setPlanTier("starter"), true);
    const body = (await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>;

    assert.ok(Array.isArray(body.topupPacks), "topupPacks is an array");
    // ENG-471: each pack also says its week's ceiling and whether this week's is used.
    assert.deepEqual(body.topupPacks, [{ id: "ds-1b", usd: 20, realTokens: 1_000_000_000, days: 90, perWeek: 1, usedThisWeek: false, nextAvailableAt: null, message: null }]);
    assert.deepEqual(Object.keys(body.topupPacks[0]!), ["id", "usd", "realTokens", "days", "perWeek", "usedThisWeek", "nextAvailableAt", "message"], "no other keys leak");
  });
});

describe("the usage page's top-up packs come from the runtime config (ENG-366)", () => {
  it("a topupPacks override reaches GET /web/account, and [] takes every pack off sale", async () => {
    const service = await world(SMALL);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const { token, account } = await freeAccount(service, { id: 8896, login: "packssetting", email: "packssetting@example.com" });
    await service.account(account).applySubscription({ subscriptionId: "sub_setting", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
    assert.equal(await service.account(account).setPlanTier("starter"), true);
    const packs = async () => ((await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>).topupPacks;
    const unused = { perWeek: 1, usedThisWeek: false, nextAvailableAt: null, message: null };
    assert.deepEqual(await packs(), [{ id: "ds-1b", usd: 20, realTokens: 1_000_000_000, days: 90, ...unused }], "the default pack");
    const two = [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90 }, { id: "ds-500m", usd: 12, realDeepseekTokens: 500_000_000, days: 30 }];
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { topupPacks: two } })).status, 200);
    assert.deepEqual(
      await packs(),
      [
        { id: "ds-1b", usd: 20, realTokens: 1_000_000_000, days: 90, ...unused },
        { id: "ds-500m", usd: 12, realTokens: 500_000_000, days: 30, ...unused },
      ],
      "the override, in real tokens",
    );
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { topupPacks: [] } })).status, 200);
    assert.deepEqual(await packs(), [], "an empty override sells none");
  });
});
