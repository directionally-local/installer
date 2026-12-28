import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, allowServerKeys, authorize, completion, createService, errorCode, finishGitHub, luminalUsage, MODEL, usage, submitDetails, type Service, type Tokens } from "./harness.js";
import { countedLimit } from "../src/plans.js";
import { parseAccountId } from "../src/accounts.js";
import { FREE_PLAN_DEFAULTS, FREE_SPEED_LINE, freePlanLimitMessage, referralInviteLine, referralRewardCounted, referralRewardOn } from "../src/free-plan.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { isoDay, weekStart } from "../src/week.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * Path E (ENG-99): "give a friend 10M, you get 10M" (the configured reward). A referred account's
 * first request grants the referrer the reward (id `ref-<referredId>`) and the new account the
 * reward (`ref-welcome-<referredId>`), once each, through the ENG-95 grant path (DeepSeek-scoped,
 * 30 days). Off while
 * `referralRewardRealTokens` is 0; capped at `referralRewardMax` per referrer; skipped when either
 * side is blocked, suspended or internal, or when DeepSeek's family budget is exactly zero
 * (ENG-52 stays). The Free limit refusal and the auto top-up notice carry the invite line.
 */

const OLD = "2015-01-01T00:00:00Z";
const REWARD = 10_000_000;
// 10M real at the plan mix (95.5% cached, 3.8% fresh, 0.7% output): 10M x 0.0641 counted.
const REWARD_COUNTED = countedLimit(REWARD, 0.02);

type Request = Service["request"];
const from = (service: Service, ip: string): Request => (method, path, options = {}) => service.request(method, path, { ...options, ip });

let keys = 0;

interface SignUpOptions {
  ip?: string;
  referral?: string;
}

/** Device sign-in from one network, optionally with a referral code, then a server key (from launch.test.ts). */
async function signUp(service: Service, who: { id: number; login: string } & SignUpOptions): Promise<{ token: string }> {
  const { ip, referral, ...user } = who;
  const request = from(service, ip ?? `198.51.100.${user.id % 250}`);
  const body: Record<string, unknown> = {};
  if (referral) body.referral_code = referral;
  const issued = (await (await request("POST", "/v1/device/code", { body })).json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request, issued.user_code);
  let page = (await finishGitHub(request, { createdAt: OLD, ...user }, state, cookie)).page;
  if (page.includes('action="/device/details"')) ({ page } = await submitDetails(request, page));
  const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
  assert.equal(token.status, 200, `${user.login}: ${page}`);
  const tokens = (await token.json()) as Tokens;
  allowServerKeys(service, user.id);
  const key = await request("POST", "/v1/keys", { token: tokens.access_token, body: { name: `ref-${user.id}-${++keys}` } });
  assert.equal(key.status, 201, await key.clone().text());
  return { token: ((await key.json()) as { key: string }).key };
}

async function openService(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENROUTER_API_KEY: "k", GLOBAL_WEEKLY_USD_CAP: "250", GLOBAL_TOTAL_USD_CAP: "1000", ...vars });
  service.setOpenRouter(() => completion(usage(10, 10)));
  const admin = await adminCookie(service);
  return { service, admin };
}

async function setConfig(service: Service, admin: string, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

const grants = async (service: Service, githubId: number) => service.account(githubId).tokenGrants(service.clock.now) as Array<{ id: string; tokens: number; left: number; model: string | null }>;

const adminView = async (service: Service, admin: string, githubId: number) =>
  (await (await service.request("GET", `/admin/people/${githubId}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;

describe("the referral reward: settings and copy", () => {
  it("is off by default, 10M a side and 3 rewards, both runtime settings", () => {
    assert.equal(FREE_PLAN_DEFAULTS.referralRewardRealTokens, 0);
    assert.equal(FREE_PLAN_DEFAULTS.referralRewardMax, 3);
    assert.deepEqual(parseSettingsUpdate({ referralRewardRealTokens: REWARD, referralRewardMax: 3 }), {
      changes: [
        { key: "referralRewardRealTokens", value: REWARD },
        { key: "referralRewardMax", value: 3 },
      ],
    });
    assert.ok("error" in parseSettingsUpdate({ referralRewardRealTokens: -1 }));
    assert.equal(referralRewardOn({ referralRewardRealTokens: 0 }), false);
    assert.equal(referralRewardOn({ referralRewardRealTokens: REWARD }), true);
    assert.equal(referralRewardCounted({ referralRewardRealTokens: REWARD, cachedTokenWeight: 0.02 }), REWARD_COUNTED);
    assert.equal(referralInviteLine("https://dl.new/r/ref", REWARD), "invite a friend: https://dl.new/r/ref. you both get 10M tokens.");
    // The amount is the configured reward, not a hardcoded figure: a 100M config still renders 100M.
    assert.equal(referralInviteLine("https://dl.new/r/ref", 100_000_000), "invite a friend: https://dl.new/r/ref. you both get 100M tokens.");
  });

  it("names the per-friend cap when max is set, and leaves the line unchanged otherwise", () => {
    const link = "https://dl.new/r/ref";
    assert.equal(referralInviteLine(link, 10_000_000, 30, 3), "invite a friend: https://dl.new/r/ref. you both get 10M tokens, valid for 30 days, up to 3 friends.");
    assert.equal(referralInviteLine(link, 10_000_000, 30, 1), "invite a friend: https://dl.new/r/ref. you both get 10M tokens, valid for 30 days, up to 1 friend.");
    assert.equal(referralInviteLine(link, 10_000_000, 30), "invite a friend: https://dl.new/r/ref. you both get 10M tokens, valid for 30 days.");
    assert.equal(referralInviteLine(link, 10_000_000, 30, 0), "invite a friend: https://dl.new/r/ref. you both get 10M tokens, valid for 30 days.");
    assert.equal(referralInviteLine(link, 10_000_000, undefined, 3), "invite a friend: https://dl.new/r/ref. you both get 10M tokens, up to 3 friends.");
  });

  it("adds the invite line to the Free limit message only when given one", () => {
    const config = { "planTokens.starter.deepseek": 62_000_000, cachedTokenWeight: 0.02 } as never;
    const line = referralInviteLine("https://dl.new/r/ref", REWARD);
    // No meter row: the plain line, no plan figure and no guide (there is no share to explain).
    const message = freePlanLimitMessage({ counted: 641_000, limit: 641_000, realLimit: 10_000_000, config });
    assert.equal(message, `Your Free week is used up. Your week resets Mon 00:00 UTC. ${FREE_SPEED_LINE}`);
    assert.ok(!message.includes("invite a friend"));
    const withInvite = freePlanLimitMessage({ counted: 641_000, limit: 641_000, realLimit: 10_000_000, config, referralLine: line });
    assert.ok(withInvite.endsWith(` ${line}`), withInvite);
    assert.ok(withInvite.includes("https://dl.new/r/ref"), withInvite);
  });
});

describe("the referral reward: first request", () => {
  it("grants both sides once on the referred account's first request, and not again", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    await signUp(service, { id: 9001, login: "ref", ip: "198.51.100.1" });
    const referred = await signUp(service, { id: 9002, login: "pal", ip: "198.51.100.2", referral: "ref" });
    // No grants before the friend's first request; the referrer has never requested.
    assert.equal((await grants(service, 9001)).length, 0);
    assert.equal((await grants(service, 9002)).length, 0);

    assert.equal((await chat(service, referred.token)).status, 200);
    const toReferrer = await grants(service, 9001);
    const toReferred = await grants(service, 9002);
    assert.deepEqual(toReferrer.map((grant) => grant.id), ["ref-9002"]);
    assert.deepEqual(toReferred.map((grant) => grant.id), ["ref-welcome-9002"]);
    for (const grant of [...toReferrer, ...toReferred]) {
      assert.equal(grant.tokens, REWARD_COUNTED, "real 100M at the plan mix, counted");
      assert.equal(grant.model, MODEL, "scoped to DeepSeek, never Kimi");
      assert.equal(grant.left, REWARD_COUNTED);
    }

    // A second request grants nothing more.
    assert.equal((await chat(service, referred.token)).status, 200);
    assert.equal((await grants(service, 9001)).length, 1);
    assert.equal((await grants(service, 9002)).length, 1);
    // The admin view shows the link and the rewards earned.
    const view = await adminView(service, admin, 9001);
    assert.equal(view.referral.link, "https://dl.new/r/ref");
    assert.equal(view.referral.joined, 1);
    assert.equal(view.referral.rewards, 1);
  });

  it("pays nothing when the reward is off", async () => {
    const { service } = await openService();
    await signUp(service, { id: 9011, login: "refoff", ip: "198.51.100.11" });
    const pal = await signUp(service, { id: 9012, login: "paloff", ip: "198.51.100.12", referral: "refoff" });
    assert.equal((await chat(service, pal.token)).status, 200);
    assert.equal((await grants(service, 9011)).length, 0);
    assert.equal((await grants(service, 9012)).length, 0);
  });

  it("holds the cap at referralRewardMax rewards per referrer", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD, referralRewardMax: 1 });
    await signUp(service, { id: 9021, login: "capref", ip: "198.51.100.21" });
    const first = await signUp(service, { id: 9022, login: "capfirst", ip: "198.51.100.22", referral: "capref" });
    const second = await signUp(service, { id: 9023, login: "capsecond", ip: "198.51.100.23", referral: "capref" });
    assert.equal((await chat(service, first.token)).status, 200);
    assert.equal((await chat(service, second.token)).status, 200);
    const toReferrer = await grants(service, 9021);
    assert.equal(toReferrer.length, 1, JSON.stringify(toReferrer));
    assert.equal(toReferrer[0]!.id, "ref-9022");
    assert.equal((await grants(service, 9022)).length, 1);
    assert.equal((await grants(service, 9023)).length, 0, "the second friend past the cap pays nothing");
  });

  it("pays nothing when the referrer is blocked", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    await signUp(service, { id: 9031, login: "blockedref", ip: "198.51.100.31" });
    const pal = await signUp(service, { id: 9032, login: "blockedpal", ip: "198.51.100.32", referral: "blockedref" });
    const blocked = await service.request("POST", "/admin/people/9031/block", { headers: { cookie: await adminCookie(service) } });
    assert.equal(blocked.status, 200, await blocked.clone().text());
    assert.equal((await chat(service, pal.token)).status, 200);
    assert.equal((await grants(service, 9031)).length, 0);
    assert.equal((await grants(service, 9032)).length, 0);
  });

  it("reports referrals per UTC week and the latest rows for a hand check (ENG-477)", async () => {
    const { service, admin } = await openService();
    await signUp(service, { id: 7201, login: "alice" });
    await signUp(service, { id: 7202, login: "bob", referral: "alice" });
    await signUp(service, { id: 7203, login: "carol", referral: "carol" });
    // The default window ends at "now", and the rows are stamped at exactly now: step past it.
    service.clock.now += 1;

    const unauth = await service.request("GET", "/admin/referrals");
    assert.equal(unauth.status, 401);

    const response = await service.request("GET", "/admin/referrals", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as any;
    assert.equal(body.totals.ok, 1);
    assert.equal(body.totals.linksUsed, 2);
    assert.equal(body.totals.blocked, 1);
    const week = body.weeks.find((row: any) => row.weekStart === isoDay(weekStart(service.clock.now)));
    assert.ok(week, JSON.stringify(body.weeks));
    assert.equal(week.ok, 1);
    assert.equal(week.self, 1);
    assert.equal(body.recent.length, 2);
    assert.equal(body.recent[0].outcome, "ok");
    assert.equal(body.recent[0].referred, "bob");
    assert.equal(body.recent[0].referrer, "alice");
    const self = body.recent.find((row: any) => row.outcome === "self");
    assert.equal(self.referred, "carol");
  });

  it("records a sign-up whose code is the account's own stored login as self, not a referral (ENG-477)", async () => {
    const { service, admin } = await openService();
    // Account A signs in the direct way: its people row login is its GitHub login, and its code is
    // that login.
    await service.signIn({ id: 9101, login: "owner9101" });
    // A new dl.new account number signs up the web way. Its people row keeps the owner's login,
    // while the sign-in carries the account number as the login and the owner's login as the code:
    // the code is the account's own stored login, not the signing-in label.
    const account = 2 ** 50 + 9102;
    await service.directory().admit({ githubId: account, login: "owner9101", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 100, now: service.clock.now });
    await service.directory().recordFreePlanSignup({ githubId: account, login: `acct_${account.toString(36)}`, code: "owner9101", now: service.clock.now });
    // The default window ends at "now", and the rows are stamped at exactly now: step past it.
    service.clock.now += 1;

    const response = await service.request("GET", "/admin/referrals", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as any;
    const row = body.recent.find((recent: any) => recent.code === "owner9101");
    assert.ok(row, JSON.stringify(body.recent));
    assert.equal(row.outcome, "self");
    // The assertion that matters: no "ok" row is the same person on both sides.
    for (const recent of body.recent.filter((entry: any) => entry.outcome === "ok")) assert.notEqual(recent.referrer, recent.referred);
  });
});

// ─── The Free plan: the invite line in the limit refusal ───────────────────────

const KEYS = { LUMINAL_API_KEY: "lum-test" };
// One request of luminalUsage(4000, 10, 3800) counts 286; a 5,000 real-token week is 321 counted.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };

async function freeWorld(): Promise<{ service: Service; admin: string }> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...SMALL }, { userEmail: true, email: true });
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  const admin = await adminCookie(service);
  return { service, admin };
}

async function freeAccount(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return { key: ((await made.json()) as { key: string }).key };
}

async function pastTheWeek(service: Service, user: { id: number; login: string; email?: string }) {
  const { key } = await freeAccount(service, user);
  assert.equal((await chat(service, key)).status, 200);
  await service.settle();
  assert.equal((await chat(service, key)).status, 200);
  await service.settle();
  return { key };
}

describe("the Free plan: the invite line", () => {
  it("shows the person's own link in the limit refusal when the reward is on", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on", referralRewardRealTokens: REWARD });
    const { key } = await pastTheWeek(service, { id: 9041, login: "invite", email: "invite@example.com" });
    const refused = await chat(service, key);
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(await errorCode(refused.clone()), "free_plan_limit");
    const body = (await refused.json()) as { error: { message: string } };
    assert.match(body.error.message, /invite a friend: https:\/\/dl\.new\/r\/\S+\. you both get 10M tokens, valid for 30 days, up to 3 friends\.$/);
  });

  it("keeps the invite line out of the auto top-up answer, which carries the top-up notice only (ENG-1136)", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on", autoTopupOn: true, referralRewardRealTokens: REWARD });
    const { key } = await pastTheWeek(service, { id: 9043, login: "topup", email: "topup@example.com" });
    const served = await chat(service, key);
    assert.equal(served.status, 200, await served.clone().text());
    // No notice in the answer body any more: the top-up line is in x-dl-notice, and the invite
    // line is not added to it (it stays on the 402 cap refusal).
    const notice = served.headers.get("x-dl-notice") ?? "";
    assert.match(notice, /^You hit this week's limit, so here's \+50M tokens on us\. Keep going\.$/);
    assert.equal(notice.includes("invite a friend"), false, notice);
    const body = (await served.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]!.message.content, "hi");
  });

  it("leaves the line out while the reward is off", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on" });
    const { key } = await pastTheWeek(service, { id: 9042, login: "nolink", email: "nolink@example.com" });
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const body = (await refused.json()) as { error: { message: string } };
    assert.ok(!body.error.message.includes("invite a friend"), body.error.message);
  });
});

// ─── The Free plan: a browser sign-up through an invite link (ENG-111) ────────

/**
 * A Free-plan sign-up in the browser: dl.new's own GitHub sign-in (`/web/auth/github`), the page's
 * session POST, then a server key. `ref` is the invite code the dl_ref cookie carried; `ip` is the
 * network the browser came from (referral anti-abuse keys on it). Free accounts are dl.new accounts
 * (`acct_…`), so everything below addresses them by the number the sign-in returned.
 */
async function webFree(
  service: Service,
  user: { id: number; login: string; email: string },
  options: { ref?: string; ip: string },
): Promise<{ key: string; account: number; body: Record<string, any> }> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin", options);
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL, ip: options.ip });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as Record<string, any>;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL, ip: options.ip });
  assert.equal(made.status, 201, await made.clone().text());
  return { key: ((await made.json()) as { key: string }).key, account: parseAccountId(body.account.accountId)!, body };
}

/**
 * A dl.new account's token grants: its Account object is named `acct:<n>` (accounts.ts), not the
 * harness's default `gh:<n>` (a GitHub id). The referral grants land there.
 */
const freeGrants = async (service: Service, accountNumber: number) =>
  ((service.namespaces as any).ACCOUNT.getByName(`acct:${accountNumber}`).tokenGrants(service.clock.now)) as Promise<Array<{ id: string; tokens: number; model: string | null; left: number }>>;

describe("the Free plan: an invite link in the browser (ENG-111)", () => {
  it("records the invite and pays both sides on the friend's first request; the new link is the GitHub login", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on", referralRewardRealTokens: REWARD });
    const referrer = await webFree(service, { id: 9051, login: "webref", email: "webref@example.com" }, { ip: "198.51.100.51" });
    assert.equal(referrer.body.created, true);
    // No acct… code for a Free account any more: the invite link is the GitHub login.
    const view = await adminView(service, admin, referrer.account);
    assert.equal(view.referral.link, "https://dl.new/r/webref");
    assert.equal(view.referral.joined, 0);

    const friend = await webFree(service, { id: 9052, login: "webpal", email: "webpal@example.com" }, { ref: "webref", ip: "198.51.100.52" });
    assert.equal(friend.body.created, true);
    // The referral row is there at once; the rewards wait for the friend's first request.
    assert.equal((await adminView(service, admin, referrer.account)).referral.joined, 1);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
    assert.equal((await freeGrants(service, friend.account)).length, 0);

    assert.equal((await chat(service, friend.key)).status, 200);
    assert.deepEqual((await freeGrants(service, referrer.account)).map((grant) => grant.id), [`ref-${friend.account}`]);
    assert.deepEqual((await freeGrants(service, friend.account)).map((grant) => grant.id), [`ref-welcome-${friend.account}`]);
    const paid = await adminView(service, admin, referrer.account);
    assert.equal(paid.referral.joined, 1);
    assert.equal(paid.referral.rewards, 1);
  });

  it("ignores an unknown code, a code that isn't one, and a self-referral", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on", referralRewardRealTokens: REWARD });
    const known = await webFree(service, { id: 9061, login: "known", email: "known@example.com" }, { ip: "198.51.100.61" });
    const unknown = await webFree(service, { id: 9062, login: "unk", email: "unk@example.com" }, { ref: "nosuchperson", ip: "198.51.100.62" });
    const invalid = await webFree(service, { id: 9063, login: "inv", email: "inv@example.com" }, { ref: "no_such!", ip: "198.51.100.63" });
    const selfish = await webFree(service, { id: 9064, login: "selfish", email: "selfish@example.com" }, { ref: "selfish", ip: "198.51.100.64" });
    for (const account of [unknown, invalid, selfish]) assert.equal((await chat(service, account.key)).status, 200);
    assert.equal((await adminView(service, admin, known.account)).referral.joined, 0);
    for (const account of [known, unknown, invalid, selfish]) assert.equal((await freeGrants(service, account.account)).length, 0, "nobody was paid");
  });

  it("does nothing when an existing account signs in again with a ref", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on", referralRewardRealTokens: REWARD });
    const referrer = await webFree(service, { id: 9071, login: "againref", email: "againref@example.com" }, { ip: "198.51.100.71" });
    const pal = await webFree(service, { id: 9072, login: "againpal", email: "againpal@example.com" }, { ip: "198.51.100.72" });
    assert.equal(referrer.body.created, true);

    // The same GitHub account signs in a second time, this time through the referrer's link.
    const fragment = await githubRoundTrip(service, { id: 9072, login: "againpal", email: "againpal@example.com" }, "https://dl.new/signin", { ref: "againref", ip: "198.51.100.72" });
    const again = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL, ip: "198.51.100.72" });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(((await again.json()) as { created: boolean }).created, false);
    assert.equal((await adminView(service, admin, referrer.account)).referral.joined, 0);
    assert.equal((await chat(service, pal.key)).status, 200);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
    assert.equal((await freeGrants(service, pal.account)).length, 0);
  });

  it("marks a sign-up from the referrer's network as same_network and pays nothing", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on", referralRewardRealTokens: REWARD });
    const referrer = await webFree(service, { id: 9081, login: "netref", email: "netref@example.com" }, { ip: "198.51.100.81" });
    const pal = await webFree(service, { id: 9082, login: "netpal", email: "netpal@example.com" }, { ref: "netref", ip: "198.51.100.81" });
    assert.equal((await adminView(service, admin, referrer.account)).referral.joined, 0, "the same-network pair never counts");
    assert.equal((await chat(service, pal.key)).status, 200);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
    assert.equal((await freeGrants(service, pal.account)).length, 0);
  });

  it("keeps a Free account's code stable once it exists", async () => {
    const { service, admin } = await freeWorld();
    await setConfig(service, admin, { freePlan: "on" });
    const account = await webFree(service, { id: 9091, login: "stable", email: "stable@example.com" }, { ip: "198.51.100.91" });
    const first = (await adminView(service, admin, account.account)).referral.link;
    const second = (await adminView(service, admin, account.account)).referral.link;
    assert.equal(first, "https://dl.new/r/stable");
    assert.equal(second, first);
  });
});

// ─── The Free plan: a terminal sign-up through an invite link (ENG-792) ──────

/**
 * A Free-plan sign-up from the terminal (ENG-152): the device flow with `freePlanDeviceSignIn`
 * on, a verified GitHub email and an old account. The account is a dl.new one (`acct_…`), so
 * everything below addresses it by the number the Directory resolved, never the GitHub id.
 */
async function deviceFree(
  service: Service,
  user: { id: number; login: string; email: string },
  options: { ref?: string; ip: string },
): Promise<{ account: number; tokens: Tokens }> {
  const request = from(service, options.ip);
  const body: Record<string, unknown> = {};
  if (options.ref) body.referral_code = options.ref;
  const issued = (await (await request("POST", "/v1/device/code", { body })).json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request, issued.user_code);
  const page = (await finishGitHub(request, { createdAt: OLD, ...user }, state, cookie)).page;
  const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
  assert.equal(token.status, 200, `${user.login}: ${page}`);
  const tokens = (await token.json()) as Tokens;
  const account = await service.directory().resolveIdentity("github", String(user.id), service.clock.now);
  if (account === undefined) assert.fail(`${user.login}: no account`);
  return { account, tokens };
}

/** A Free world with the terminal sign-in on and the default 10M week (two chats fit). */
async function freeDeviceWorld(): Promise<{ service: Service; admin: string }> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on", FREE_PLAN_DEVICE_SIGN_IN: "true" }, { userEmail: true, email: true });
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  const admin = await adminCookie(service);
  return { service, admin };
}

/** The referral_rewards rows for one referred account, read from the Directory's own table. */
function rewardRows(service: Service, account: number): unknown[] {
  const db = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } } } }).state.db;
  return db.prepare("SELECT referred_id FROM referral_rewards WHERE referred_id = ?").all(account);
}

describe("the Free plan: a terminal sign-up through an invite link (ENG-792)", () => {
  it("records the invite and pays both sides on the friend's first request, once", async () => {
    const { service, admin } = await freeDeviceWorld();
    await setConfig(service, admin, { freePlan: "on", freePlanDeviceSignIn: true, referralRewardRealTokens: REWARD });
    const referrer = await deviceFree(service, { id: 9201, login: "termref", email: "termref@example.com" }, { ip: "198.51.100.101" });
    const code = await service.directory().referralCode(referrer.account);
    assert.equal(code, "termref", "a Free account's link is its GitHub login");
    const friend = await deviceFree(service, { id: 9202, login: "termpal", email: "termpal@example.com" }, { ref: code, ip: "198.51.100.102" });
    // The referral row is there at once, keyed by the account number, and nothing is paid yet.
    const joined = await service.directory().referralJoined(referrer.account);
    assert.equal(joined.length, 1, JSON.stringify(joined));
    assert.equal(joined[0]!.referredId, friend.account);
    assert.equal(joined[0]!.rewarded, false);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
    assert.equal((await freeGrants(service, friend.account)).length, 0);

    // The friend's first request, through a dl.new key for the same account (the terminal's
    // access token is the GitHub id's, so the account's own key is what chats).
    const web = await webFree(service, { id: 9202, login: "termpal", email: "termpal@example.com" }, { ref: code, ip: "198.51.100.102" });
    assert.equal(web.account, friend.account);
    assert.equal(web.body.created, false, "the repeat sign-in made no second account");
    assert.equal((await service.directory().referralJoined(referrer.account)).length, 1, "and no second referral");
    assert.equal((await chat(service, web.key)).status, 200);
    const toReferrer = await freeGrants(service, referrer.account);
    const toReferred = await freeGrants(service, friend.account);
    assert.deepEqual(toReferrer.map((grant) => grant.id), [`ref-${friend.account}`]);
    assert.deepEqual(toReferred.map((grant) => grant.id), [`ref-welcome-${friend.account}`]);
    for (const grant of [...toReferrer, ...toReferred]) {
      assert.equal(grant.tokens, REWARD_COUNTED, "real 100M at the plan mix, counted");
      assert.equal(grant.model, MODEL, "scoped to DeepSeek");
      assert.equal(grant.left, REWARD_COUNTED);
    }

    // A second request grants nothing more.
    assert.equal((await chat(service, web.key)).status, 200);
    assert.equal((await freeGrants(service, referrer.account)).length, 1);
    assert.equal((await freeGrants(service, friend.account)).length, 1);
    const view = await adminView(service, admin, referrer.account);
    assert.equal(view.referral.joined, 1);
    assert.equal(view.referral.rewards, 1);
  });

  it("ignores a terminal sign-up with no code or an unknown code", async () => {
    const { service, admin } = await freeDeviceWorld();
    await setConfig(service, admin, { freePlan: "on", freePlanDeviceSignIn: true, referralRewardRealTokens: REWARD });
    const referrer = await deviceFree(service, { id: 9211, login: "negref", email: "negref@example.com" }, { ip: "198.51.100.111" });
    const code = await service.directory().referralCode(referrer.account);
    assert.equal(code, "negref");
    const cases = [
      { user: { id: 9212, login: "negpal", email: "negpal@example.com" }, ip: "198.51.100.112", ref: undefined },
      { user: { id: 9213, login: "negunk", email: "negunk@example.com" }, ip: "198.51.100.113", ref: "nosuchperson" },
      { user: { id: 9214, login: "neginv", email: "neginv@example.com" }, ip: "198.51.100.114", ref: "no_such!" },
    ];
    for (const entry of cases) {
      const account = await deviceFree(service, entry.user, { ...(entry.ref ? { ref: entry.ref } : {}), ip: entry.ip });
      const web = await webFree(service, entry.user, { ip: entry.ip });
      assert.equal(web.account, account.account);
      assert.equal((await chat(service, web.key)).status, 200);
      assert.equal((await freeGrants(service, account.account)).length, 0, `${entry.user.login} was paid`);
    }
    assert.equal((await service.directory().referralJoined(referrer.account)).length, 0);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
  });

  it("does not pay a referral row recorded after the first request", async () => {
    const { service, admin } = await freeDeviceWorld();
    await setConfig(service, admin, { freePlan: "on", freePlanDeviceSignIn: true, referralRewardRealTokens: REWARD });
    const referrer = await deviceFree(service, { id: 9221, login: "lateref", email: "lateref@example.com" }, { ip: "198.51.100.121" });
    const code = await service.directory().referralCode(referrer.account);
    assert.equal(code, "lateref");
    const late = await deviceFree(service, { id: 9222, login: "latepal", email: "latepal@example.com" }, { ip: "198.51.100.122" });
    const web = await webFree(service, { id: 9222, login: "latepal", email: "latepal@example.com" }, { ip: "198.51.100.122" });
    // The first request is served with no referral row: nothing is paid.
    assert.equal((await chat(service, web.key)).status, 200);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
    assert.equal((await freeGrants(service, late.account)).length, 0);
    // The row arrives late, after the first request. With requests = 1 it is still eligible...
    await service.directory().recordFreePlanSignup({ githubId: late.account, login: "latepal", code, now: service.clock.now });
    assert.equal((await service.directory().referralJoined(referrer.account)).length, 1);
    assert.deepEqual(await service.directory().pendingReferralReward({ forId: late.account, max: 10 }), { referrerId: referrer.account });
    // ...but the second settled request raises requests to 2, so it must not auto-pay.
    assert.equal((await chat(service, web.key)).status, 200);
    assert.equal(await service.directory().pendingReferralReward({ forId: late.account, max: 10 }), undefined);
    assert.equal((await freeGrants(service, referrer.account)).length, 0);
    assert.equal((await freeGrants(service, late.account)).length, 0);
    assert.equal(rewardRows(service, late.account).length, 0);
    assert.equal((await service.directory().referralJoined(referrer.account))[0]!.rewarded, false);
  });
});
