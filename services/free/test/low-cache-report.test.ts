import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFreeConfig } from "../src/config.js";
import { policyOf } from "../src/queue.js";
import { weekStart } from "../src/week.js";
import { ADMIN_ID, MODEL, createService, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-490: GET /admin/low-cache/report, how the week's c1_low_cache emails did. Read-only: it
 * reads user_emails and the request log and writes nothing.
 */

const DAY = 86_400_000;
/** Wednesday 16 Dec 2026, 01:00 UTC: the send. */
const RUN = Date.parse("2026-12-16T01:00:00Z");
const WEEK = weekStart(RUN);

const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const VARS = { TOKEN_SIGNING_KEY: BASE.TOKEN_SIGNING_KEY, OPENROUTER_API_KEY: BASE.OPENROUTER_API_KEY, GITHUB_CLIENT_ID: BASE.GITHUB_CLIENT_ID, ...PAID_VARS, PAID_PLANS: "true", RESEND_API_KEY: "sk_test_dummy", FREE_PLAN: "on", SPEED_PROBES: "false", LOW_CACHE_WARNING: "true" };

async function world(): Promise<Service> {
  const service = await createService(VARS);
  service.clock.now = RUN;
  return service;
}

/** An account admitted straight through the Directory, with an email. */
async function person(s: Service, githubId: number, at = RUN - 3 * DAY): Promise<void> {
  const result = await s.directory().admit({
    githubId,
    login: `gh${githubId}`,
    isAdmin: githubId === ADMIN_ID,
    inviteCode: undefined,
    clientDeviceId: null,
    accountTooNew: false,
    openAdmission: true,
    inviteOnly: false,
    maxActive: 500,
    policy: policyOf(readFreeConfig(s.env)),
    now: at,
  });
  assert.equal(result.ok, true);
  await s.directory().setEmail(githubId, `u${githubId}@example.com`, false, at);
  await s.account(githubId).activate({ githubId, login: `gh${githubId}`, isAdmin: githubId === ADMIN_ID, now: at });
}

/** One request in the log: prompt tokens, of which `cached` came from the cache. */
async function usage(s: Service, githubId: number, at: number, prompt: number, cached: number): Promise<void> {
  await s.directory().recordRequest({ githubId, isAdmin: githubId === ADMIN_ID, at, model: MODEL, promptTokens: prompt, completionTokens: 0, cachedTokens: cached, chargedTokens: prompt, costUsd: 0, status: "ok", latencyMs: 1 });
}

/** A sent c1_low_cache row for this week, as the daily run leaves it. */
function sent(s: Service, githubId: number, at = RUN): void {
  s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare(
    "INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, 'c1_low_cache', ?, 'sent', 1, ?, ?, ?)",
  ).run(githubId, String(WEEK), Math.floor(at / DAY), at, at);
}

/** `count` requests at `share` cache, one an hour, from `from` onwards. */
async function requests(s: Service, githubId: number, from: number, count: number, share: number, prompt = 100_000): Promise<void> {
  for (let i = 0; i < count; i++) await usage(s, githubId, from + i * 3_600_000, prompt, Math.round(prompt * share));
}

interface Report {
  week: string;
  sends: number;
  accounts: Array<{ githubId: number; sentAt: string; beforeShare: number | null; after10Share: number | null; after20Share: number | null; weekShareAtSend: number | null; weekEndShare: number | null; improved: boolean; endedBelow90: boolean; endedBelow80: boolean }>;
  summary: { sends: number; improvedAtLeast10Pct: number; endedBelow90: number; endedBelow80: number; noRequestsAfter: number };
}

async function report(s: Service, query = ""): Promise<Report> {
  const response = await s.request("GET", `/admin/low-cache/report${query}`, { headers: { cookie: await adminCookie(s) } });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Report;
}

describe("GET /admin/low-cache/report (ENG-490)", () => {
  it("reports an account that improves after the email, one that doesn't, and one with no requests after", async () => {
    const s = await world();
    const improved = 5000;
    const flat = 5001;
    const silent = 5002;
    for (const id of [improved, flat, silent]) await person(s, id);
    // Before the send: 10 requests at 60% (improved) and 55% (flat).
    await requests(s, improved, RUN - 12 * 3_600_000, 10, 0.6);
    await requests(s, flat, RUN - 12 * 3_600_000, 10, 0.55);
    // After the send: 20 requests at 95% (improved, and big enough that the week ends above
    // 90%) and 55% (flat); none for silent.
    await requests(s, improved, RUN + 3_600_000, 20, 0.95, 1_000_000);
    await requests(s, flat, RUN + 3_600_000, 20, 0.55);
    for (const id of [improved, flat, silent]) sent(s, id);

    const body = await report(s);

    assert.equal(body.week, new Date(WEEK).toISOString());
    assert.equal(body.sends, 3);
    assert.deepEqual(body.accounts.map((account) => account.githubId).sort(), [improved, flat, silent].sort());

    const up = body.accounts.find((account) => account.githubId === improved)!;
    assert.equal(up.beforeShare, 0.6);
    assert.equal(up.after10Share, 0.95);
    assert.equal(up.after20Share, 0.95);
    assert.equal(up.improved, true);
    // 1M prompt at 0.60 before, 20M at 0.95 after: the week ends at 0.9333.
    assert.equal(up.weekShareAtSend, 0.6);
    assert.equal(up.weekEndShare, 0.9333);
    assert.equal(up.endedBelow90, false);
    assert.equal(up.endedBelow80, false);
    assert.equal(up.sentAt, new Date(RUN).toISOString());

    const same = body.accounts.find((account) => account.githubId === flat)!;
    assert.equal(same.beforeShare, 0.55);
    assert.equal(same.after10Share, 0.55);
    assert.equal(same.improved, false);
    assert.equal(same.endedBelow90, true);
    assert.equal(same.endedBelow80, true);

    const none = body.accounts.find((account) => account.githubId === silent)!;
    assert.equal(none.after10Share, null);
    assert.equal(none.after20Share, null);
    assert.equal(none.improved, false);
    assert.equal(none.weekEndShare, null);

    assert.deepEqual(body.summary, { sends: 3, improvedAtLeast10Pct: 1, endedBelow90: 1, endedBelow80: 1, noRequestsAfter: 1 });
  });

  it("counts only the 10 requests before the send and the first 10 and 20 after it", async () => {
    const s = await world();
    const id = 5100;
    await person(s, id);
    // 15 before at 0.20, then 10 at 0.80: the 10 most recent before the send are the 0.80 ones.
    await requests(s, id, RUN - 30 * 3_600_000, 15, 0.2);
    await requests(s, id, RUN - 12 * 3_600_000, 10, 0.8);
    // 25 after: the first 10 at 0.95, the next 15 at 0.50.
    await requests(s, id, RUN + 3_600_000, 10, 0.95);
    await requests(s, id, RUN + 11 * 3_600_000, 15, 0.5);
    sent(s, id);

    const body = await report(s);
    const account = body.accounts[0]!;
    assert.equal(account.beforeShare, 0.8, "the 10 most recent before the send");
    assert.equal(account.after10Share, 0.95, "the first 10 after");
    // 10 at 0.95 and 10 at 0.50: 0.725.
    assert.equal(account.after20Share, 0.725);
    assert.equal(account.improved, true);
    // The week to the send: 15 at 0.20 and 10 at 0.80 = 0.44.
    assert.equal(account.weekShareAtSend, 0.44);
    // The week to its end: 15 at 0.20, 10 at 0.80, 10 at 0.95, 15 at 0.50 = 0.56.
    assert.equal(account.weekEndShare, 0.56);
    assert.equal(account.endedBelow90, true);
    assert.equal(account.endedBelow80, true);
  });

  it("returns sends 0 and empty arrays for a week with no sends", async () => {
    const s = await world();
    const id = 5200;
    await person(s, id);
    await requests(s, id, RUN - 3_600_000, 3, 0.5);

    const body = await report(s, "?week=2026-11-30");

    assert.equal(body.week, new Date(Date.parse("2026-11-30T00:00:00Z")).toISOString());
    assert.equal(body.sends, 0);
    assert.deepEqual(body.accounts, []);
    assert.deepEqual(body.summary, { sends: 0, improvedAtLeast10Pct: 0, endedBelow90: 0, endedBelow80: 0, noRequestsAfter: 0 });
  });

  it("is admin only and rejects a week that isn't a date", async () => {
    const s = await world();
    const refused = await s.request("GET", "/admin/low-cache/report");
    assert.notEqual(refused.status, 200, "admin only");
    const bad = await s.request("GET", "/admin/low-cache/report?week=not-a-date", { headers: { cookie: await adminCookie(s) } });
    assert.equal(bad.status, 400);
  });

  it("writes nothing", async () => {
    const s = await world();
    const id = 5300;
    await person(s, id);
    await requests(s, id, RUN - 3_600_000, 3, 0.5);
    sent(s, id);
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    const before = db.prepare("SELECT COUNT(*) AS n FROM user_emails").get() as { n: number };
    const requestsBefore = db.prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number };

    await report(s);

    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_emails").get() as { n: number }).n, before.n);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number }).n, requestsBefore.n);
  });
});
