import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allowServerKeys, authorize, completion, createService, finishGitHub, luminalUsage, MODEL, submitDetails, usage, type Service, type Tokens } from "./harness.js";
import { referralInviteLine } from "../src/free-plan.js";
import { DAY_MS } from "../src/week.js";
import { adminCookie } from "./admin-web.js";
import { DL, PAID_VARS, PAGE_STATE, githubRoundTrip, lastCode } from "./paid-fixtures.js";

/**
 * ENG-479: the existing personal referral link, made visible. POST /v1/invite/shown answers
 * {show:true, line, link} at most once per account in 7 days, and only when the reward is on, the
 * account has a code and it made a request in the last day (the session that just ended did work).
 * The line and the link come from the config (referralRewardRealTokens, referralLinkBase), never a
 * hardcoded amount.
 */

const OLD = "2015-01-01T00:00:00Z";
const REWARD = 100_000_000;

type Request = Service["request"];
const from = (service: Service, ip: string): Request => (method, path, options = {}) => service.request(method, path, { ...options, ip });

let keys = 0;

/** Device sign-in from one network, optionally with a referral code, then a server key (from referral-reward.test.ts). */
async function signUp(service: Service, who: { id: number; login: string; ip?: string; referral?: string }): Promise<{ token: string; access: string }> {
  const { ip, referral, ...user } = who;
  const request = from(service, ip ?? `198.51.100.${user.id % 250}`);
  const issued = (await (await request("POST", "/v1/device/code", { body: referral ? { referral_code: referral } : {} })).json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request, issued.user_code);
  let page = (await finishGitHub(request, { createdAt: OLD, ...user }, state, cookie)).page;
  if (page.includes('action="/device/details"')) ({ page } = await submitDetails(request, page));
  const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
  assert.equal(token.status, 200, `${user.login}: ${page}`);
  const tokens = (await token.json()) as Tokens;
  allowServerKeys(service, user.id);
  const key = await request("POST", "/v1/keys", { token: tokens.access_token, body: { name: `invite-${user.id}-${++keys}` } });
  assert.equal(key.status, 201, await key.clone().text());
  return { token: ((await key.json()) as { key: string }).key, access: tokens.access_token };
}

async function openService(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENROUTER_API_KEY: "k", GLOBAL_WEEKLY_USD_CAP: "250", GLOBAL_TOTAL_USD_CAP: "1000", ...vars });
  service.setOpenRouter(() => completion(usage(10, 10)));
  const admin = await adminCookie(service);
  return { service, admin };
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

const invite = (service: Service, key: string) => service.request("POST", "/v1/invite/shown", { token: key });

/** The Directory's SQL, for asserting the funnel row's props exactly. */
type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>> } };
const directoryDb = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;

const inviteRows = (service: Service) => directoryDb(service).prepare("SELECT id, event, account, props FROM funnel_events WHERE event = 'invite_shown'").all();

describe("ENG-479: the invite line at the end of a session", () => {
  it("shows the person's own link once, with the configured amount", async () => {
    const { service } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    const { token } = await signUp(service, { id: 9401, login: "invitee", ip: "198.51.100.101" });
    assert.equal((await chat(service, token)).status, 200);

    const response = await invite(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { show: boolean; line?: string; link?: string };
    assert.equal(body.show, true);
    assert.match(body.line!, /https:\/\/dl\.new\/r\//);
    assert.equal(body.line, referralInviteLine(body.link!, REWARD, 30));
    assert.match(body.line!, /100M tokens/);
    // ENG-479's line names the reward's expiry; the amount and expiry both come from config/code.
    assert.match(body.line!, /valid for 30 days/);
    assert.equal(body.link, "https://dl.new/r/invitee");
  });

  it("answers show:false on a second ask right after (the 7-day throttle)", async () => {
    const { service } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    const { token } = await signUp(service, { id: 9402, login: "throttled", ip: "198.51.100.102" });
    assert.equal((await chat(service, token)).status, 200);
    assert.equal(((await (await invite(service, token)).json()) as { show: boolean }).show, true);
    const second = await invite(service, token);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { show: false });
  });

  it("answers show:false and writes no row while the reward is off", async () => {
    const { service } = await openService();
    const { token } = await signUp(service, { id: 9403, login: "off", ip: "198.51.100.103" });
    assert.equal((await chat(service, token)).status, 200);
    const response = await invite(service, token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { show: false });
    assert.equal(inviteRows(service).length, 0);
  });

  it("writes one invite_shown row with surface only, never the key or the link", async () => {
    const { service, admin } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    const { token } = await signUp(service, { id: 9404, login: "row", ip: "198.51.100.104" });
    assert.equal((await chat(service, token)).status, 200);
    const shown = (await (await invite(service, token)).json()) as { show: boolean; link: string };
    assert.equal(shown.show, true);
    // The row is stamped at exactly now: step past it for the default window.
    service.clock.now += 1;

    const response = await service.request("GET", "/admin/funnel?since=0", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const report = (await response.json()) as any;
    assert.equal(report.events.invite_shown.count, 1);
    assert.equal(report.events.invite_shown.accounts, 1);

    const rows = inviteRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.account, 9404);
    assert.deepEqual(JSON.parse(String(rows[0]!.props)), { surface: "cli" });
    const raw = JSON.stringify(rows);
    assert.ok(!raw.includes(token), "the key is never in the row");
    assert.ok(!raw.includes(shown.link), "the link is never in the row");
  });

  it("throttles on 7 days: true at 6 days back, false in the future, and shown again after 8 days", async () => {
    const { service } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    const { token } = await signUp(service, { id: 9405, login: "weekly", ip: "198.51.100.105" });
    assert.equal((await chat(service, token)).status, 200);
    assert.equal(((await (await invite(service, token)).json()) as { show: boolean }).show, true);
    const now = service.clock.now;
    assert.equal(await service.directory().inviteShownSince(9405, now - 6 * DAY_MS, "cli"), true);
    assert.equal(await service.directory().inviteShownSince(9405, now + 1, "cli"), false);

    // Past the week, with a fresh request, the line is offered again.
    service.clock.now = now + 8 * DAY_MS;
    assert.equal((await chat(service, token)).status, 200);
    const again = (await (await invite(service, token)).json()) as { show: boolean };
    assert.equal(again.show, true);
  });

  it("answers on a harness key too: the free tier's `dl claude` runs on one", async () => {
    const { service } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    const { token, access } = await signUp(service, { id: 9406, login: "harness", ip: "198.51.100.106" });
    assert.equal((await chat(service, token)).status, 200);
    const mintResponse = await service.request("POST", "/v1/harness-keys", { token: access, body: { harness: "claude-code" } });
    assert.equal(mintResponse.status, 201, await mintResponse.clone().text());
    const minted = (await mintResponse.json()) as { key: string };
    const response = await invite(service, minted.key);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { show: boolean; link?: string };
    assert.equal(body.show, true);
    assert.equal(body.link, "https://dl.new/r/harness");
  });
});

describe("ENG-699: dl invite and the /invite page surfaces", () => {
  it("surface cli-invite shows the line with no request and no 7-day throttle, and logs its own surface", async () => {
    const { service } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    const { token } = await signUp(service, { id: 9410, login: "explicit", ip: "198.51.100.110" });
    // No chat request yet: the explicit `dl invite` does not need one.
    const ask = () => service.request("POST", "/v1/invite/shown", { token, body: { surface: "cli-invite" } });
    const first = (await (await ask()).json()) as { show: boolean; line?: string; link?: string };
    assert.equal(first.show, true);
    assert.equal(first.link, "https://dl.new/r/explicit");
    assert.equal(first.line, referralInviteLine(first.link!, REWARD, 30));
    const second = (await (await ask()).json()) as { show: boolean };
    assert.equal(second.show, true, "no 7-day throttle on the explicit ask");
    const rows = inviteRows(service);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.deepEqual(JSON.parse(String(row.props)), { surface: "cli-invite" });

    // The after-session line ("cli") is not blocked by the explicit ask's rows, and still waits for a request.
    assert.deepEqual(await (await invite(service, token)).json(), { show: false });
    assert.equal((await chat(service, token)).status, 200);
    assert.equal(((await (await invite(service, token)).json()) as { show: boolean }).show, true);
    assert.deepEqual(JSON.parse(String(inviteRows(service).at(-1)!.props)), { surface: "cli" });
  });

  it("surface cli-invite writes no row and answers show:false while the reward is off", async () => {
    const { service } = await openService();
    const { token } = await signUp(service, { id: 9411, login: "explicitoff", ip: "198.51.100.111" });
    const response = await service.request("POST", "/v1/invite/shown", { token, body: { surface: "cli-invite" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { show: false });
    assert.equal(inviteRows(service).length, 0);
  });

  it("the web /invite page counts its own surface; no body stays usage", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false", OPENROUTER_API_KEY: "k", GLOBAL_WEEKLY_USD_CAP: "250", GLOBAL_TOTAL_USD_CAP: "1000", REFERRAL_REWARD_REAL_TOKENS: String(REWARD) }, { userEmail: true, email: true });
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const fragment = await githubRoundTrip(service, { id: 9412, login: "webinvite", email: "webinvite@example.com", createdAt: OLD }, "https://dl.new/signin");
    assert.match(fragment, /^signin=/);
    const session = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL });
    assert.equal(session.status, 200, await session.clone().text());
    const token = ((await session.json()) as { token: string }).token;
    const page = await service.request("POST", "/web/invite/shown", { token, body: { surface: "invite" }, headers: DL });
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), { ok: true });
    const usagePage = await service.request("POST", "/web/invite/shown", { token, headers: DL });
    assert.equal(usagePage.status, 200);
    const surfaces = inviteRows(service).map((row) => JSON.parse(String(row.props)).surface);
    assert.deepEqual(surfaces, ["invite", "usage"]);
  });
});

describe("ENG-172: the referral page's joined friends, credit earned and named landing", () => {
  it("lists friends who joined with the code, their reward status and the real tokens earned", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false", OPENROUTER_API_KEY: "k", GLOBAL_WEEKLY_USD_CAP: "250", GLOBAL_TOTAL_USD_CAP: "1000", REFERRAL_REWARD_REAL_TOKENS: String(REWARD) }, { userEmail: true, email: true });
    service.setOpenRouter(() => completion(usage(10, 10)));
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    const fragment = await githubRoundTrip(service, { id: 9420, login: "pagealice", email: "pagealice@example.com", createdAt: OLD }, "https://dl.new/signin");
    assert.match(fragment, /^signin=/);
    const session = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL });
    assert.equal(session.status, 200, await session.clone().text());
    const token = ((await session.json()) as { token: string }).token;
    const referral = async () => ((await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as { referral: Record<string, any> }).referral;
    // Before any friend joins: the link and line, an empty list and no credit yet.
    const start = await referral();
    assert.equal(start.link, "https://dl.new/r/pagealice");
    assert.deepEqual(start.joined, []);
    assert.equal(start.earnedRealTokens, 0);

    const friend = await signUp(service, { id: 9421, login: "pagepal", ip: "198.51.100.121", referral: "pagealice" });
    const joined = await referral();
    assert.equal(joined.joined.length, 1);
    assert.equal(joined.joined[0].login, "pagepal");
    assert.equal(joined.joined[0].rewarded, false, "the reward waits for the friend's activation (ENG-1147)");
    assert.equal(joined.joined[0].pending, true, "shown as pending on /usage until the bar is met");
    assert.equal(joined.pendingRewards, 1);
    assert.ok(!Number.isNaN(Date.parse(joined.joined[0].joinedAt)));
    assert.equal(joined.earnedRealTokens, 0);

    // ENG-1147: a light first request does not pay; two UTC days of >= 1M real tokens do.
    assert.equal((await chat(service, friend.token)).status, 200);
    const light = await referral();
    assert.equal(light.joined[0].rewarded, false);
    assert.equal(light.joined[0].pending, true);
    service.setLuminal(() => completion(luminalUsage(600_000, 400_000)));
    assert.equal((await chat(service, friend.token)).status, 200);
    await service.settle();
    service.clock.now += 86_400_000;
    assert.equal((await chat(service, friend.token)).status, 200);
    await service.settle();
    const credited = await referral();
    assert.equal(credited.joined[0].rewarded, true);
    assert.equal(credited.joined[0].pending, false);
    assert.equal(credited.pendingRewards, 0);
    assert.equal(credited.earnedRealTokens, REWARD);
  });

  it("an email pilot sign-up's referral link is neutral and leaks no part of the address", async () => {
    const email = "private.person@example.com";
    const service = await createService({ ...PAID_VARS, PILOT_SIGNUP: "1", PILOT_EMAILS: email, OPENROUTER_API_KEY: "k", GLOBAL_WEEKLY_USD_CAP: "250", GLOBAL_TOTAL_USD_CAP: "1000", REFERRAL_REWARD_REAL_TOKENS: String(REWARD) }, { userEmail: true });
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email }, headers: DL })).status, 200);
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email, code: lastCode(service, email) }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    const body = (await verify.json()) as { token: string; account: { accountId: string } };
    const account = await service.request("GET", "/web/account", { token: body.token, headers: DL });
    assert.equal(account.status, 200, await account.clone().text());
    const link = ((await account.json()) as { referral: { link: string } }).referral.link;
    assert.ok(link.startsWith("https://dl.new/r/"), link);
    const code = link.slice("https://dl.new/r/".length).toLowerCase();
    for (const part of ["private", "person", "example", "com"]) assert.ok(!code.includes(part), `${link} leaks ${part}`);
    const base36 = body.account.accountId.slice("acct_".length);
    assert.equal(link, `https://dl.new/r/dl-${base36}`);
    assert.match(link, /\/r\/dl-[a-z0-9]+(-[a-z0-9]+)?$/);
    assert.notEqual(link, `https://dl.new/r/privatepersonexamplecom-${base36}`);
  });

  it("the public lookup names the referrer and the reward terms only while the reward is on", async () => {
    const { service } = await openService({ REFERRAL_REWARD_REAL_TOKENS: String(REWARD) });
    await signUp(service, { id: 9430, login: "lookupref", ip: "198.51.100.130" });
    const lookup = await service.request("GET", "/v1/referrals/lookupref");
    assert.equal(lookup.status, 200);
    const body = (await lookup.json()) as Record<string, unknown>;
    assert.equal(body.valid, true);
    assert.equal(body.login, "lookupref");
    assert.equal(body.rewardLine, "you both get 100M tokens, valid for 30 days.");
    assert.equal((await service.request("GET", "/v1/referrals/nobodyhere")).status, 404);

    const { service: off } = await openService();
    await signUp(off, { id: 9431, login: "lookupoff", ip: "198.51.100.131" });
    const noReward = (await (await off.request("GET", "/v1/referrals/lookupoff")).json()) as Record<string, unknown>;
    assert.equal(noReward.valid, true);
    assert.equal(noReward.rewardLine, undefined);
  });
});
