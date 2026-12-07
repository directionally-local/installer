import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, allowServerKeys, createInvite, createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

const DL_ONLY = "Your dl sign-in works inside dl only. To use free tokens in another tool, make an API key for it: run dl api-key. Or use your own API key in that tool.";
const HOUR = 3600_000;

/** dlOnly is off by default (free tokens work in any agent); these tests switch it on (DL_ONLY). */
async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; refreshToken: string; adminToken: string }> {
  const service = await createService({ DL_ONLY: "true", ...vars });
  const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const tokens = await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) });
  return { service, token: tokens.access_token, refreshToken: tokens.refresh_token, adminToken };
}

/** A day later, as Autopilot would: a fresh access token (they last an hour). */
async function nextDay(service: Service, refreshToken: string, hours: number): Promise<string> {
  service.clock.now += hours * HOUR;
  const response = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: refreshToken } });
  assert.equal(response.status, 200);
  return ((await response.json()) as { access_token: string }).access_token;
}

const chat = (service: Service, token: string) => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

/** `n` chat requests, a second apart (under the per-minute limit); the statuses. */
async function chats(service: Service, token: string, n: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let index = 0; index < n; index++) {
    statuses.push((await chat(service, token)).status);
    service.clock.now += 1000;
  }
  return statuses;
}

let eventId = 0;
/** What Autopilot sends while the free tier is its provider. */
const sendEvent = (service: Service, token: string, sessionId = "s-1", type = "session.start") =>
  service.request("POST", "/v1/events", { token, body: { events: [{ id: `e${++eventId}`, type, sessionId, at: new Date(service.clock.now).toISOString() }] } });

async function errorOf(response: Response): Promise<{ code: string; message: string }> {
  return ((await response.json()) as { error: { code: string; message: string } }).error;
}

describe("free tokens inside dl only", () => {
  it("is off by default: an account with no session events keeps getting free tokens", async () => {
    const service = await createService();
    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
    assert.deepEqual(await chats(service, token, 25), Array(25).fill(200));
  });

  it("refuses an account with no session events after 20 requests, with dl_only", async () => {
    const { service, token, refreshToken } = await member();
    assert.deepEqual(await chats(service, token, 20), Array(20).fill(200));
    const refused = await chat(service, token);
    assert.equal(refused.status, 403);
    assert.deepEqual(await errorOf(refused), { code: "dl_only", message: DL_ONLY });
    assert.ok(refused.headers.get("x-dl-tokens-remaining"), "quota headers as on other refusals");
    const calls = service.calls.openai.length + service.calls.luminal.length + service.calls.openRouter.length;
    assert.equal((await chat(service, token)).status, 403);
    assert.equal(service.calls.openai.length + service.calls.luminal.length + service.calls.openRouter.length, calls, "nothing goes upstream");

    // The grace is used up, not renewed: a week later, still refused.
    assert.equal((await errorOf(await chat(service, await nextDay(service, refreshToken, 24 * 7)))).code, "dl_only");
  });

  it("never lets an account with no session events use free tokens day after day under the threshold", async () => {
    const { service, token: first, refreshToken } = await member();
    assert.deepEqual(await chats(service, first, 15), Array(15).fill(200));
    const token = await nextDay(service, refreshToken, 25);
    // 15 yesterday and 5 today: the twentieth request without a session event is the last.
    assert.deepEqual(await chats(service, token, 5), Array(5).fill(200));
    const refused = await chat(service, token);
    assert.equal(refused.status, 403);
    assert.equal((await errorOf(refused)).code, "dl_only");
  });

  it("doesn't count an event with no session id as a dl session", async () => {
    const { service, token } = await member();
    const sent = await service.request("POST", "/v1/events", { token, body: { events: [{ id: "x1", type: "error", at: new Date(service.clock.now).toISOString() }] } });
    assert.equal(sent.status, 202);
    assert.deepEqual(await chats(service, token, 20), Array(20).fill(200));
    assert.equal((await errorOf(await chat(service, token))).code, "dl_only");
  });

  it("serves an account with a recent session event, and gives a new session the same grace after a long break", async () => {
    const { service, token: first, refreshToken } = await member();
    assert.equal((await sendEvent(service, first, "s-1")).status, 202);
    assert.deepEqual(await chats(service, first, 30), Array(30).fill(200));
    // Back three days later: yesterday's requests are covered, the new session's first ones get the grace.
    const token = await nextDay(service, refreshToken, 72);
    assert.deepEqual(await chats(service, token, 3), Array(3).fill(200));
    assert.equal((await sendEvent(service, token, "s-2")).status, 202);
    assert.deepEqual(await chats(service, token, 30), Array(30).fill(200));
  });

  it("never refuses an account that sends session events, even when the first requests come before them", async () => {
    const { service, token: first, refreshToken } = await member();
    assert.deepEqual(await chats(service, first, 5), Array(5).fill(200));
    assert.equal((await sendEvent(service, first)).status, 202);
    assert.deepEqual(await chats(service, first, 40), Array(40).fill(200));
    // An event from more than a day ago doesn't count for today.
    const token = await nextDay(service, refreshToken, 25);
    assert.deepEqual(await chats(service, token, 20), Array(20).fill(200));
    assert.equal(await errorOf(await chat(service, token)).then((error) => error.code), "dl_only");
    await sendEvent(service, token, "s-2");
    assert.equal((await chat(service, token)).status, 200);
  });

  it("leaves admins out", async () => {
    const { service, adminToken } = await member();
    assert.deepEqual(await chats(service, adminToken, 25), Array(25).fill(200));
  });

  it("leaves server keys (dl's server mode) out, and doesn't count their requests", async () => {
    const { service, token } = await member();
    allowServerKeys(service, 100);
    const { key } = (await (await service.request("POST", "/v1/keys", { token, body: { name: "box" } })).json()) as { key: string };
    assert.deepEqual(await chats(service, key, 25), Array(25).fill(200));
    // The same person on a laptop: the server's requests don't push the sign-in token over.
    assert.deepEqual(await chats(service, token, 19), Array(19).fill(200));
    assert.equal((await chat(service, key)).status, 200);
  });

  it("leaves paid usage out: Pro, and top-ups once the free tokens are refused", async () => {
    const pro = await member();
    await pro.service.account(100).applySubscription({ subscriptionId: "sub_1", state: "active", periodEnd: pro.service.clock.now + 30 * 24 * HOUR, eventAt: 1 });
    assert.deepEqual(await chats(pro.service, pro.token, 25), Array(25).fill(200));

    const { service, token } = await member();
    await chats(service, token, 20);
    assert.equal((await errorOf(await chat(service, token))).code, "dl_only");
    await service.account(100).grantTopup({ id: "t1", tokens: 1_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * 24 * HOUR });
    assert.equal((await chat(service, token)).status, 200, "a top-up is paid usage");
  });

  it("is off when the runtime setting dlOnly is false, and on again without a deploy", async () => {
    const { service, token, adminToken } = await member();
    await chats(service, token, 20);
    assert.equal((await chat(service, token)).status, 403);
    const off = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { dlOnly: false } });
    assert.equal(off.status, 200);
    assert.equal((await chat(service, token)).status, 200);
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { dlOnly: null } });
    assert.equal((await errorOf(await chat(service, token))).code, "dl_only");
  });

  it("is off with DL_ONLY=false in the env", async () => {
    const { service, token } = await member({ DL_ONLY: "false" });
    assert.deepEqual(await chats(service, token, 25), Array(25).fill(200));
  });
});

describe("dl sessions for admins", () => {
  it("shows dl sessions this week per person in the people API", async () => {
    const { service, token, adminToken } = await member();
    await chats(service, token, 3);
    await sendEvent(service, token, "s-1");
    await sendEvent(service, token, "s-1", "turn.end");
    await sendEvent(service, token, "s-2");
    const { people } = (await (await service.request("GET", "/v1/admin/people", { headers: { cookie: await adminCookie(service) } })).json()) as { people: Array<{ login: string; dlSessionsThisWeek: number }> };
    assert.equal(people.find((person) => person.login === "alice")?.dlSessionsThisWeek, 2);
    assert.equal(people.find((person) => person.login === "owner")?.dlSessionsThisWeek, 0);

  });
});
