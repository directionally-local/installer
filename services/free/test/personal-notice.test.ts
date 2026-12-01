import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";
import { clubFor, parseContact, parseNotice } from "../src/personal-notice.js";

/**
 * A personal in-tool notice with a claim page (ENG-97): POST /admin/notice for one person, shown
 * as "[dl.new] <text> <claimUrl>" on their next answer at most once a UTC day until it expires,
 * its link is opened or it is claimed; GET/POST /v1/claim/:token for the dl.new claim page.
 */

const DAY = 86_400_000;
const ALICE = 100;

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
  const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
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

async function makeNotice(service: Service, _admin: string, body: Record<string, unknown> = {}) {
  const response = await service.request("POST", "/admin/notice", { token: await asAdmin(service), body: { githubId: ALICE, text: "You crossed 100M tokens, thank you.", expiresAt: service.clock.now + 7 * DAY, ...body } });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { token: string; claimUrl: string };
}

const view = (service: Service, token: string, origin = "https://dl.new") => service.request("GET", `/v1/claim/${token}`, { headers: { origin } });
const claim = (service: Service, token: string, body: Record<string, unknown> = {}) => service.request("POST", `/v1/claim/${token}`, { body, headers: { origin: "https://dl.new" } });
const list = async (service: Service, _admin: string) => ((await (await service.request("GET", "/admin/notices", { token: await asAdmin(service) })).json()) as { notices: Array<Record<string, any>> }).notices;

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
  it("shows once a UTC day (JSON and stream), records seenAt, and stops when the link is opened", async () => {
    const { service, admin } = await world();
    let alice = await later(service, 0);
    const { token, claimUrl } = await makeNotice(service, admin);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(claimUrl, `https://dl.new/claim/${token}`);
    // Only this person sees it.
    const bob = (await service.signIn({ id: 101, login: "bob" })).access_token;
    assert.equal(await answerText(await chat(service, bob)), "hi");
    const first = await chat(service, alice);
    assert.equal(await answerText(first), `[dl.new] You crossed 100M tokens, thank you. ${claimUrl}\n\nhi`);
    await service.settle();
    // Not again the same day.
    assert.equal(await answerText(await chat(service, alice)), "hi");
    let row = (await list(service, admin))[0]!;
    assert.equal(row.seenAt, service.clock.now);
    assert.equal(row.seenCount, 1);
    assert.equal(row.clickedAt, null);
    // The next day, once more, streamed.
    alice = await later(service, DAY);
    assert.equal(await answerText(await chat(service, alice, true)), `[dl.new] You crossed 100M tokens, thank you. ${claimUrl}\n\nhi`);
    await service.settle();
    row = (await list(service, admin))[0]!;
    assert.equal(row.seenCount, 2);
    // Opening the link stops it.
    assert.equal((await view(service, token)).status, 200);
    assert.equal((await list(service, admin))[0]!.clickedAt, service.clock.now);
    alice = await later(service, DAY);
    assert.equal(await answerText(await chat(service, alice)), "hi");
  });

  it("stops at expiry, on a claim, and when deleted; a replaced notice's link is dead", async () => {
    const { service, admin } = await world();
    let alice = await later(service, 0);
    await makeNotice(service, admin, { expiresAt: service.clock.now + DAY + 1000 });
    assert.match(await answerText(await chat(service, alice)), /^\[dl\.new\] /);
    alice = await later(service, 2 * DAY);
    assert.equal(await answerText(await chat(service, alice)), "hi");
    // Claimed: stops.
    const claimed = await makeNotice(service, admin);
    assert.equal((await claim(service, claimed.token)).status, 200);
    assert.equal(await answerText(await chat(service, alice)), "hi");
    // Replaced: the old link is a 404, the new one shows.
    const old = await makeNotice(service, admin);
    const fresh = await makeNotice(service, admin, { text: "Second." });
    assert.equal((await view(service, old.token)).status, 404);
    assert.equal(await answerText(await chat(service, alice)), `[dl.new] Second. ${fresh.claimUrl}\n\nhi`);
    // Deleted: stops, and its link is a 404.
    const deleted = await makeNotice(service, admin);
    assert.equal((await service.request("DELETE", `/admin/notice/${ALICE}`, { token: await asAdmin(service) })).status, 200);
    alice = await later(service, DAY);
    assert.equal(await answerText(await chat(service, alice)), "hi");
    assert.equal((await view(service, deleted.token)).status, 404);
    assert.equal((await claim(service, deleted.token)).status, 404);
    assert.equal((await service.request("DELETE", `/admin/notice/${ALICE}`, { token: await asAdmin(service) })).status, 404);
  });

  it("shows on /anthropic (Claude Code), JSON and stream", async () => {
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
    const json = (await answer.json()) as { content: Array<{ type: string; text?: string }> };
    assert.equal(json.content.map((block) => block.text ?? "").join(""), `[dl.new] You crossed 100M tokens, thank you. ${claimUrl}\n\nhi`);
    key = await mint(await later(service, DAY));
    const text = await (await ask(true)).text();
    const deltas = [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]!) as { delta?: { text?: string } }).map((event) => event.delta?.text ?? "").join("");
    assert.equal(deltas, `[dl.new] You crossed 100M tokens, thank you. ${claimUrl}\n\nhi`);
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
    const person = (await (await service.request("GET", `/admin/people/${ALICE}`, { token: admin })).json()) as Record<string, any>;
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
    assert.equal((await service.request("POST", `/admin/people/${ALICE}/block`, { token: admin })).status, 200);
    assert.equal((await claim(service, fresh.token)).status, 403);
    const person = (await (await service.request("GET", `/admin/people/${ALICE}`, { token: admin })).json()) as Record<string, any>;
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
    assert.equal((await service.request("POST", "/admin/notice", { token: alice, body: { githubId: ALICE, text: "x", expiresAt: service.clock.now + DAY } })).status, 403);
    assert.equal((await service.request("POST", "/admin/notice", { token: admin, body: { githubId: ALICE, text: "x" } })).status, 400);
    assert.equal((await service.request("POST", "/admin/notice", { token: admin, body: { githubId: 999, text: "x", expiresAt: service.clock.now + DAY } })).status, 404);
  });
});
