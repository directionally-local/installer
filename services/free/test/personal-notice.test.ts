import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, completion, createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { clubFor, parseContact, parseNotice } from "../src/personal-notice.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * A personal in-tool notice with a claim page (ENG-97): POST /admin/notice for one person. The
 * notice is delivered out of band, never in the answer: its text (no claim URL) rides in the
 * response's x-dl-notice header, and the claim link is on the person's dl.new/usage card. At most
 * once a UTC day until it expires, its link is opened or it is claimed; GET/POST /v1/claim/:token
 * for the dl.new claim page, and POST /web/account/notice/claim for the signed-in account page.
 */

const DAY = 86_400_000;
const ALICE = 100;
const NOTICE_TEXT = "You crossed 100M tokens, thank you.";

/** Moves the clock and signs alice in again (an access token lasts less than a day). */
async function later(service: Service, ms: number): Promise<string> {
  service.clock.now += ms;
  return (await service.signIn({ id: ALICE, login: "alice" })).access_token;
}

async function world() {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test" });
  service.setLuminal((body) =>
    body.stream
      ? sse([JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }), JSON.stringify({ id: "c1", choices: [], usage: luminalUsage(1000, 10, 0) })])
      : completion(luminalUsage(1000, 10, 0)),
  );
  const admin = await adminCookie(service);
  const alice = (await service.signIn({ id: ALICE, login: "alice" })).access_token;
  return { service, admin, alice };
}

const chat = (service: Service, token: string, stream = false) =>
  service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...(stream ? { stream: true } : {}) } });

async function answerText(response: Response): Promise<string> {
  assert.equal(response.status, 200);
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("event-stream")) {
    let text = "";
    for (const line of (await response.text()).split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const chunk = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
      text += chunk.choices?.[0]?.delta?.content ?? "";
    }
    return text;
  }
  return ((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content;
}

/** A fresh admin sign-in (the clock moves in these tests; an access token lasts less than a day). */
const asAdmin = async (service: Service) => (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;

async function makeNotice(service: Service, _admin: string, overrides: Record<string, unknown> = {}) {
  const text = typeof overrides.text === "string" ? overrides.text : NOTICE_TEXT;
  const response = await service.request("POST", "/admin/notice", { headers: { cookie: await adminCookie(service) }, body: { githubId: ALICE, text, expiresAt: service.clock.now + 7 * DAY, ...overrides } });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { token: string; claimUrl: string; line: string };
  // The admin's line is the text only: the claim URL is a bearer link, never in an answer.
  assert.equal(body.line, `[dl.new] ${text}`);
  assert.equal(body.line.includes(body.claimUrl), false);
  return body;
}

const view = (service: Service, token: string, origin = "https://dl.new") => service.request("GET", `/v1/claim/${token}`, { headers: { origin } });
const claim = (service: Service, token: string, body: Record<string, unknown> = {}) => service.request("POST", `/v1/claim/${token}`, { body, headers: { origin: "https://dl.new" } });
const list = async (service: Service, _admin: string) => ((await (await service.request("GET", "/admin/notices", { headers: { cookie: await adminCookie(service) } })).json()) as { notices: Array<Record<string, any>> }).notices;

/** A dl.new web session for an existing account (the same GitHub sign-in the pages use). */
async function webSession(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/account");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { token: string; account: Record<string, any> };
}

const personView = async (service: Service, token: string, githubId: number) =>
  (await (await service.request("GET", `/admin/people/${githubId}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;

describe("personal notice: parsing", () => {
  it("takes one line, a future expiry and an optional grant", () => {
    const now = 1_000_000;
    assert.deepEqual(parseNotice({ githubId: 5, text: " hi ", expiresAt: now + 1 }, now, 1e11), { githubId: 5, text: "hi", expiresAt: now + 1, grantTokens: 50_000_000, grantExpiresAt: null });
    for (const body of [{}, { githubId: 5, text: "", expiresAt: now + 1 }, { githubId: 5, text: "a\nb", expiresAt: now + 1 }, { githubId: 5, text: "x", expiresAt: now }, { githubId: 5, text: "x", expiresAt: now + 1, grantTokens: 0 }, { githubId: "5", text: "x", expiresAt: now + 1 }]) {
      assert.equal(parseNotice(body, now, 1e11), "invalid", JSON.stringify(body));
    }
    assert.equal(parseContact(undefined), undefined);
    assert.deepEqual(parseContact({ kind: "x", value: " @a " }), { kind: "x", value: "@a" });
    assert.equal(parseContact({ kind: "email", value: "a" }), "invalid");
    assert.equal(parseContact({ kind: "telegram", value: "a".repeat(101) }), "invalid");
    assert.equal(clubFor(99_999_999), null);
    assert.equal(clubFor(100_000_000), "100M");
    assert.equal(clubFor(600_000_000), "500M");
    assert.equal(clubFor(2_000_000_000), "1B");
  });
});

describe("personal notice in the tool", () => {
  it("rides in x-dl-notice once a UTC day (JSON and stream), records seenAt, and stops when the link is opened", async () => {
    const { service, admin } = await world();
    let alice = await later(service, 0);
    const { token, claimUrl } = await makeNotice(service, admin);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(claimUrl, `https://dl.new/claim/${token}`);
    // Only this person sees it.
    const bob = (await service.signIn({ id: 101, login: "bob" })).access_token;
    const bobAnswer = await chat(service, bob);
    assert.equal(await answerText(bobAnswer), "hi");
    assert.equal(bobAnswer.headers.get("x-dl-notice"), null);
    const first = await chat(service, alice);
    const firstBody = await first.clone().text();
    assert.equal(await answerText(first), "hi");
    assert.equal(firstBody.includes(NOTICE_TEXT), false);
    assert.equal(firstBody.includes(claimUrl), false);
    assert.equal(first.headers.get("x-dl-notice"), NOTICE_TEXT);
    await service.settle();
    // Not again the same day.
    const second = await chat(service, alice);
    assert.equal(await answerText(second), "hi");
    assert.equal(second.headers.get("x-dl-notice"), null);
    let row = (await list(service, admin))[0]!;
    assert.equal(row.seenAt, service.clock.now);
    assert.equal(row.seenCount, 1);
    assert.equal(row.clickedAt, null);
    // The next day, once more, streamed.
    alice = await later(service, DAY);
    const streamed = await chat(service, alice, true);
    const streamedBody = await streamed.clone().text();
    assert.equal(await answerText(streamed), "hi");
    assert.equal(streamedBody.includes(NOTICE_TEXT), false);
    assert.equal(streamedBody.includes(claimUrl), false);
    assert.equal(streamed.headers.get("x-dl-notice"), NOTICE_TEXT);
    await service.settle();
    row = (await list(service, admin))[0]!;
    assert.equal(row.seenCount, 2);
    // Opening the link stops it.
    assert.equal((await view(service, token)).status, 200);
    assert.equal((await list(service, admin))[0]!.clickedAt, service.clock.now);
    alice = await later(service, DAY);
    const stopped = await chat(service, alice);
    assert.equal(await answerText(stopped), "hi");
    assert.equal(stopped.headers.get("x-dl-notice"), null);
  });

  it("stops at expiry, on a claim, and when deleted; a replaced notice's link is dead", async () => {
    const { service, admin } = await world();
    let alice = await later(service, 0);
    await makeNotice(service, admin, { expiresAt: service.clock.now + DAY + 1000 });
    const shown = await chat(service, alice);
    assert.equal(await answerText(shown), "hi");
    assert.equal(shown.headers.get("x-dl-notice"), NOTICE_TEXT);
    alice = await later(service, 2 * DAY);
    const expired = await chat(service, alice);
    assert.equal(await answerText(expired), "hi");
    assert.equal(expired.headers.get("x-dl-notice"), null);
    // Claimed: stops.
    const claimed = await makeNotice(service, admin);
    assert.equal((await claim(service, claimed.token)).status, 200);
    const afterClaim = await chat(service, alice);
    assert.equal(await answerText(afterClaim), "hi");
    assert.equal(afterClaim.headers.get("x-dl-notice"), null);
    // Replaced: the old link is a 404, the new one shows.
    const old = await makeNotice(service, admin);
    await makeNotice(service, admin, { text: "Second." });
    assert.equal((await view(service, old.token)).status, 404);
    const replaced = await chat(service, alice);
    assert.equal(await answerText(replaced), "hi");
    assert.equal(replaced.headers.get("x-dl-notice"), "Second.");
    // Deleted: stops, and its link is a 404.
    const deleted = await makeNotice(service, admin);
    assert.equal((await service.request("DELETE", `/admin/notice/${ALICE}`, { headers: { cookie: await adminCookie(service) } })).status, 200);
    alice = await later(service, DAY);
    const afterDelete = await chat(service, alice);
    assert.equal(await answerText(afterDelete), "hi");
    assert.equal(afterDelete.headers.get("x-dl-notice"), null);
    assert.equal((await view(service, deleted.token)).status, 404);
    assert.equal((await claim(service, deleted.token)).status, 404);
    assert.equal((await service.request("DELETE", `/admin/notice/${ALICE}`, { headers: { cookie: await adminCookie(service) } })).status, 404);
  });

  it("rides in x-dl-notice on /anthropic (Claude Code), JSON and stream", async () => {
    const { service, admin, alice } = await world();
    const mint = async (token: string) => {
      const minted = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
      assert.equal(minted.status, 201);
      return ((await minted.json()) as { key: string }).key;
    };
    let key = await mint(alice);
    const { claimUrl } = await makeNotice(service, admin);
    const ask = (stream: boolean) =>
      service.request("POST", "/anthropic/v1/messages?beta=true", {
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: { model: "claude-sonnet-4-5", max_tokens: 1024, messages: [{ role: "user", content: "hello" }], ...(stream ? { stream: true } : {}) },
      });
    const answer = await ask(false);
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(answer.headers.get("x-dl-notice"), NOTICE_TEXT);
    const json = (await answer.json()) as { content: Array<{ type: string; text?: string }> };
    assert.equal(json.content.map((block) => block.text ?? "").join(""), "hi");
    assert.equal(JSON.stringify(json).includes(claimUrl), false);
    key = await mint(await later(service, DAY));
    const streamed = await ask(true);
    assert.equal(streamed.headers.get("x-dl-notice"), NOTICE_TEXT);
    const text = await streamed.text();
    const deltas = [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]!) as { delta?: { text?: string } }).map((event) => event.delta?.text ?? "").join("");
    assert.equal(deltas, "hi");
    assert.equal(text.includes(claimUrl), false);
  });
});

describe("the claim page's API", () => {
  it("answers the page's facts with CORS for dl.new, and 404 for an unknown token", async () => {
    const { service, admin, alice } = await world();
    assert.equal(await answerText(await chat(service, alice)), "hi");
    await service.settle();
    const { token } = await makeNotice(service, admin, { grantTokens: 20_000_000 });
    const response = await view(service, token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://dl.new");
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.login, "alice");
    assert.equal(body.avatarUrl, "https://github.com/alice.png?size=200");
    assert.equal(body.tokensBurned, 1010);
    assert.equal(body.club, null);
    assert.equal(body.grantTokens, 20_000_000);
    assert.equal(body.claimed, false);
    assert.equal(body.expired, false);
    assert.ok(body.referralUrl === null || typeof body.referralUrl === "string");
    assert.deepEqual(Object.keys(body).sort(), ["avatarUrl", "claimed", "club", "expired", "grantTokens", "login", "referralUrl", "tokensBurned"]);
    const preflight = await service.request("OPTIONS", `/v1/claim/${token}`, { headers: { origin: "https://dl.new" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://dl.new");
    assert.equal((await view(service, "A".repeat(43))).status, 404);
    assert.equal((await view(service, "short")).status, 404);
    assert.equal((await view(service, token, "https://evil.example")).status, 403);
  });

  it("applies the grant once (idempotent) and keeps the contact", async () => {
    const { service, admin } = await world();
    const { token } = await makeNotice(service, admin);
    const first = await claim(service, token, { contact: { kind: "telegram", value: "@alice" } });
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(((await first.json()) as { claimed: boolean }).claimed, true);
    const again = await claim(service, token);
    assert.equal(((await again.json()) as { claimed: boolean }).claimed, true);
    const person = (await (await service.request("GET", `/admin/people/${ALICE}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
    const grants = (person.tokenGrants as Array<{ id: string; tokens: number }>).filter((grant) => grant.id === `claim:${token}`);
    assert.equal(grants.length, 1);
    assert.ok(grants[0]!.tokens > 0);
    const row = (await list(service, admin))[0]!;
    assert.equal(row.claimedAt, service.clock.now);
    assert.deepEqual(row.contact, { kind: "telegram", value: "@alice", at: service.clock.now });
    // A bad contact is refused.
    assert.equal((await claim(service, token, { contact: { kind: "email", value: "a@b.c" } })).status, 400);
  });

  it("refuses an expired notice and a blocked account", async () => {
    const { service, admin } = await world();
    const { token } = await makeNotice(service, admin, { expiresAt: service.clock.now + 1000 });
    service.clock.now += 2000;
    const expired = await view(service, token);
    assert.equal(((await expired.json()) as { expired: boolean }).expired, true);
    assert.equal((await claim(service, token)).status, 410);
    const fresh = await makeNotice(service, admin);
    assert.equal((await service.request("POST", `/admin/people/${ALICE}/block`, { headers: { cookie: await adminCookie(service) } })).status, 200);
    assert.equal((await claim(service, fresh.token)).status, 403);
    const person = (await (await service.request("GET", `/admin/people/${ALICE}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
    assert.equal((person.tokenGrants as Array<{ id: string }>).filter((grant) => grant.id.startsWith("claim:")).length, 0);
  });

  it("is rate limited per network", async () => {
    const { service, admin } = await world();
    const { token } = await makeNotice(service, admin);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await claim(service, token)).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200));
    assert.equal(statuses[10], 429);
  });

  it("needs an admin for the admin routes, and checks the body", async () => {
    const { service, admin, alice } = await world();
    assert.equal((await service.request("POST", "/admin/notice", { token: alice, body: { githubId: ALICE, text: "x", expiresAt: service.clock.now + DAY } })).status, 401, "ENG-410: a device-flow token is never an admin one");
    assert.equal((await service.request("POST", "/admin/notice", { headers: { cookie: await adminCookie(service) }, body: { githubId: ALICE, text: "x" } })).status, 400);
    assert.equal((await service.request("POST", "/admin/notice", { headers: { cookie: await adminCookie(service) }, body: { githubId: 999, text: "x", expiresAt: service.clock.now + DAY } })).status, 404);
  });
});

describe("the account page's notice", () => {
  it("shows the notice and claims its grant once, then it is gone", async () => {
    const { service, admin } = await world();
    await later(service, 0);
    const { token, claimUrl } = await makeNotice(service, admin, { grantTokens: 20_000_000 });
    const session = await webSession(service, { id: ALICE, login: "alice" });
    const account = await service.request("GET", "/web/account", { token: session.token, headers: DL });
    assert.equal(account.status, 200, await account.clone().text());
    const view = (await account.json()) as Record<string, any>;
    assert.deepEqual(view.notice, { text: NOTICE_TEXT, expiresAt: new Date(service.clock.now + 7 * DAY).toISOString(), grantTokens: 20_000_000 });
    assert.equal(JSON.stringify(view).includes(claimUrl), false);

    const before = await personView(service, admin, ALICE);
    assert.equal((before.tokenGrants as Array<{ id: string }>).filter((grant) => grant.id === `claim:${token}`).length, 0);
    const beforeLeft = before.allowance.topups.tokensLeft as number;

    const claimed = await service.request("POST", "/web/account/notice/claim", { token: session.token, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const after = (await claimed.json()) as Record<string, any>;
    assert.equal(after.notice, null);

    const person = await personView(service, admin, ALICE);
    const grants = (person.tokenGrants as Array<{ id: string; tokens: number }>).filter((grant) => grant.id === `claim:${token}`);
    assert.equal(grants.length, 1);
    assert.ok(grants[0]!.tokens > 0);
    assert.equal(person.allowance.topups.tokensLeft, beforeLeft + grants[0]!.tokens);

    const again = await service.request("POST", "/web/account/notice/claim", { token: session.token, headers: DL });
    assert.equal(again.status, 404);
    assert.equal(((await again.json()) as any).error.code, "notice_missing");
    const afterView = (await (await service.request("GET", "/web/account", { token: session.token, headers: DL })).json()) as Record<string, any>;
    assert.equal(afterView.notice, null);
  });
});
