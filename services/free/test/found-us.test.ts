import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { NOW, createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { channelOf, clueOf } from "../src/found-us.js";
import { renderFoundUsTile } from "../src/live-dashboard-page.js";
import { resolveLiveRange } from "../src/live-stats.js";

/** GET /admin/found-us and its /live tile: the clues of sign-ups that carried no campaign tag. */

const DAY = 86_400_000;

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

interface Seed { touch?: Record<string, string>; source?: string; heard?: string; text?: string; status?: string; at?: number }

function person(db: DatabaseSync, id: number, seed: Seed = {}): void {
  db.prepare(
    "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, first_touch, signup_source, heard_from, heard_from_text) VALUES (?, ?, ?, ?, 'web', ?, ?, ?, ?)",
  ).run(id, `acct_${id}`, seed.status ?? "active", seed.at ?? NOW - DAY, seed.touch ? JSON.stringify(seed.touch) : null, seed.source ?? null, seed.heard ?? null, seed.text ?? null);
}

function tryKey(db: DatabaseSync, id: string, account: number, referrer: string | null, utmSource: string | null, at: number): void {
  db.prepare(
    "INSERT INTO try_keys (id, key_hash, hint, device_id, tool, ip_net, created_at, expires_at, claimed_by, claimed_at, referrer, utm_source) VALUES (?, ?, 'x', ?, 'dl', 'net', ?, ?, ?, ?, ?, ?)",
  ).run(id, `hash_${id}`, `device_${id}`, at, at + DAY, account, at, referrer, utmSource);
}

async function world(): Promise<{ service: Service; db: DatabaseSync; get: (query?: string) => Promise<Record<string, any>> }> {
  const service = await createService({});
  const db = dbOf(service);
  const cookie = await adminCookie(service);
  const get = async (query = "") => {
    const response = await service.request("GET", `/admin/found-us${query}`, { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as Record<string, any>;
  };
  return { service, db, get };
}

describe("admin: how sign-ups found us", () => {
  it("counts each untagged sign-up once, by the clues it left", async () => {
    const { service, db, get } = await world();
    person(db, 101, { touch: { source: "blog", campaign: "launch", ref: "" }, heard: "x" }); // tagged: left out below
    person(db, 102, { source: "www.google.com", heard: "youtube" }); // both, and they disagree
    person(db, 103, { source: "t.co", heard: "x" }); // both, and they agree
    person(db, 104, { source: "old.reddit.com" }); // site only
    person(db, 105, { touch: { source: "", campaign: "", ref: "news.ycombinator.com" }, source: "direct" }); // site only, from the touch
    person(db, 106, { source: "direct", heard: "other", text: "acct_106 at secret-meetup" }); // answer only
    person(db, 107, { source: "direct", heard: "skipped" }); // nothing
    person(db, 108); // nothing
    person(db, 109, { source: "t.co", status: "blocked" }); // never counted
    person(db, 110, { source: "t.co", at: NOW - 8 * DAY }); // before the default 7 days

    const body = await get();
    assert.equal(body.signUps, 8);
    assert.equal(body.tagged, 1);
    assert.deepEqual(body.untagged, { signUps: 7, siteOnly: 2, answerOnly: 1, both: 2, noClue: 2 });
    assert.deepEqual(body.question, { answered: 3, skipped: 1, noAnswer: 3 });
    assert.equal(body.agree, 1);
    const channels = Object.fromEntries(body.channels.map((row: any) => [row.channel, [row.cameFrom, row.said]]));
    assert.deepEqual(channels, { x: [1, 1], search: [1, 0], youtube: [0, 1], reddit: [1, 0], hackernews: [1, 0], other: [0, 1] });
    assert.deepEqual(body.sites.find((row: any) => row.site === "google.com"), { site: "google.com", channel: "search", signUps: 1 });
    assert.doesNotMatch(JSON.stringify(body), /acct_|secret-meetup/, "never an identity or a free-text answer");

    const window = `from=${new Date(NOW - 7 * DAY).toISOString()}&to=${new Date(NOW).toISOString()}`;
    const campaigns = (await (await service.request("GET", `/admin/campaigns?${window}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
    assert.equal(campaigns.unknown.signUps, body.untagged.signUps, "the same sign-ups the campaign readout calls unknown");
  });

  it("falls back to the first claimed try key with a clue, only when the sign-up has none", async () => {
    const { db, get } = await world();
    person(db, 201, { source: "direct" });
    tryKey(db, "a", 201, null, "home", NOW - 3 * DAY); // an install page, not a clue
    tryKey(db, "b", 201, "youtube.com", "home", NOW - 2 * DAY);
    tryKey(db, "c", 201, "reddit.com", null, NOW - DAY);
    person(db, 202, { source: "github.com" });
    tryKey(db, "d", 202, "reddit.com", null, NOW - DAY);
    const body = await get();
    assert.deepEqual(body.sites.map((row: any) => row.site).sort(), ["github.com", "youtube.com"]);
  });

  it("refuses a non-admin, a write and a bad window", async () => {
    const service = await createService({});
    assert.equal((await service.request("GET", "/admin/found-us")).status, 401);
    const cookie = await adminCookie(service);
    assert.equal((await service.request("POST", "/admin/found-us", { headers: { cookie }, body: {} })).status, 405);
    assert.equal((await service.request("GET", "/admin/found-us?from=nope", { headers: { cookie } })).status, 400);
  });
});

describe("found-us clues", () => {
  it("maps sites to the sign-up question's answers", async () => {
    const { HEARD_FROM } = await import("../src/paid-web.js"); // after the harness: it stubs cloudflare: imports
    const cases: Record<string, string> = {
      "chatgpt.com": "ai", "gemini.google.com": "ai", "google.com.sg": "search", "google.de": "search", "bing.com": "search", "mail.google.com": "other",
      "x.com": "x", twitter: "x", "m.youtube.com": "youtube", "gist.github.com": "github", invite: "friend", "notreddit.com": "other", "dev.to": "other",
    };
    for (const [clue, channel] of Object.entries(cases)) assert.equal(channelOf(clue), channel, clue);
    for (const channel of Object.values(cases)) assert.ok((HEARD_FROM as readonly string[]).includes(channel), channel);
  });

  it("ignores placeholders and our own, sign-in and payment pages", () => {
    for (const raw of [null, "", "direct", "home", "api.dl.new", "www.directionallylocal.com", "accounts.google.com", "checkout.stripe.com"]) assert.equal(clueOf(raw), undefined, String(raw));
    assert.equal(clueOf(" WWW.Reddit.com "), "reddit.com");
  });
});

describe("the How they found us tile", () => {
  const range = resolveLiveRange({ range: "7d", now: NOW });
  const empty = { signUps: 0, tagged: 0, untagged: { signUps: 0, siteOnly: 0, answerOnly: 0, both: 0, noClue: 0 }, question: { answered: 0, skipped: 0, noAnswer: 0 }, agree: 0, channels: [], sites: [] };

  it("shows the share with a clue, both columns, and escapes site names", () => {
    const html = renderFoundUsTile(
      { ok: true, fetchedAt: NOW, data: { ...empty, signUps: 5, tagged: 1, untagged: { signUps: 4, siteOnly: 1, answerOnly: 1, both: 1, noClue: 1 }, question: { answered: 2, skipped: 0, noAnswer: 2 }, agree: 1, channels: [{ channel: "x", cameFrom: 2, said: 1 }], sites: [{ site: "<b>", channel: "other", signUps: 1 }] } },
      { range },
    );
    assert.match(html, /<b class="big">75%<\/b>/);
    assert.match(html, /3 of 4 sign-ups with no tag \(5 sign-ups in all\)/);
    assert.match(html, /<td class="l">X \/ Twitter<\/td><td>2<\/td><td>1<\/td>/);
    assert.match(html, /agree for 1 of 1/);
    assert.match(html, /&lt;b&gt; 1/);
  });

  it("says so when there is nothing to show, and shows a failed source as an error", () => {
    assert.match(renderFoundUsTile({ ok: true, fetchedAt: NOW, data: empty }, { range }), /No sign-ups without a campaign tag/);
    assert.match(renderFoundUsTile({ ok: false, fetchedAt: NOW, error: "boom" }, { range }), /boom/);
  });
});
