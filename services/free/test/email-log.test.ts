import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import { normaliseAddress, normaliseMessageId, parseEmailLogEntry } from "../src/email-log.js";

const DAY = 86_400_000;
const TOKEN = "test-email-log-token";

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: "alice@example.com",
    subject: "hello",
    purpose: "welcome",
    sender: "sina@directionallylocal.com",
    ts: NOW,
    messageId: "<MSG-1@example.com>",
    source: "send_email",
    agent: null,
    ...overrides,
  };
}

async function postEntries(s: Service, entries: unknown[], token: string | null = TOKEN): Promise<Response> {
  return s.request("POST", "/email-log", { ...(token !== null ? { token } : {}), body: { entries } });
}

async function getLog(s: Service, query = "", token: string | null = TOKEN): Promise<Response> {
  return s.request("GET", `/email-log${query}`, { ...(token !== null ? { token } : {}) });
}

async function getAdminLog(s: Service, cookie: string, query = ""): Promise<Response> {
  return s.request("GET", `/admin/emails/log${query}`, { headers: { cookie } });
}

describe("email log helpers", () => {
  it("normalises addresses and message ids", () => {
    assert.equal(normaliseAddress("  Alice@Example.COM "), "alice@example.com");
    assert.equal(normaliseMessageId(" <ABC@Example.COM> "), "abc@example.com");
  });

  it("validates entries", () => {
    const ok = parseEmailLogEntry(entry({ address: " Alice@Example.com ", purpose: " Broadcast.ABC ", messageId: "<M1@X>", agent: "claude" }));
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.value.address, "alice@example.com");
      assert.equal(ok.value.purpose, "broadcast.abc");
      assert.equal(ok.value.messageId, "m1@x");
      assert.equal(ok.value.agent, "claude");
    }
    assert.equal(parseEmailLogEntry(entry({ address: "nope" })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ sender: "nope" })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ subject: "" })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ subject: "x".repeat(301) })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ purpose: "   " })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ purpose: "x".repeat(81) })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ ts: 0 })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ ts: 1.5 })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ messageId: "<>" })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ source: "other" })).ok, false);
    assert.equal(parseEmailLogEntry(entry({ agent: "x".repeat(41) })).ok, false);
  });

  it("accepts a skipReason, normalises it, and rejects empty or too-long values", () => {
    const ok = parseEmailLogEntry(entry({ skipReason: "  Admin_Refund  " }));
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.value.skipReason, "admin_refund");
    const absent = parseEmailLogEntry(entry());
    assert.equal(absent.ok, true);
    if (absent.ok) assert.equal(absent.value.skipReason, undefined);
    const nulled = parseEmailLogEntry(entry({ skipReason: null }));
    assert.equal(nulled.ok, true);
    if (nulled.ok) assert.equal(nulled.value.skipReason, undefined);
    const empty = parseEmailLogEntry(entry({ skipReason: "   " }));
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.message, "skipReason must be 1 to 80 characters.");
    const long = parseEmailLogEntry(entry({ skipReason: "x".repeat(81) }));
    assert.equal(long.ok, false);
    if (!long.ok) assert.equal(long.message, "skipReason must be 1 to 80 characters.");
  });
});

describe("machine email log route", () => {
  it("returns 503 when EMAIL_LOG_TOKEN is unset", async () => {
    const s = await createService({}, { userEmail: true });
    const response = await postEntries(s, [entry()], "anything");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "email_log_unconfigured" });
    assert.equal((await getLog(s, "", "anything")).status, 503);
  });

  it("requires the bearer token", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    assert.equal((await postEntries(s, [entry()], null)).status, 401);
    assert.equal((await postEntries(s, [entry()], "wrong")).status, 401);
    assert.equal((await getLog(s, "", null)).status, 401);
    assert.equal((await getLog(s, "", "wrong")).status, 401);
    assert.equal((await s.request("GET", "/email-log/check?address=alice@example.com&purpose=welcome", { token: "wrong" })).status, 401);
  });

  it("writes entries, dedupes on message_id + address, and rejects invalid entries", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    const first = await postEntries(s, [
      entry({ address: " Alice@Example.com ", messageId: "<A@X>", purpose: " Welcome ", sender: " Sina@DirectionallyLocal.com " }),
      entry({ address: "bob@example.com", messageId: "<B@X>" }),
    ]);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { inserted: 2 });
    const again = await postEntries(s, [entry({ address: "alice@example.com", messageId: "<a@x>" })]);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { inserted: 0 });
    const rows = await s.directory().listEmailLog({});
    assert.equal(rows.length, 2);
    const alice = rows.find((row: { address: string }) => row.address === "alice@example.com");
    assert.equal(alice.messageId, "a@x");
    assert.equal(alice.purpose, "welcome");
    assert.equal(alice.sender, "sina@directionallylocal.com");
    assert.equal(alice.source, "send_email");
    assert.equal(alice.agent, null);
    const bad = await postEntries(s, [entry({ address: "not-an-email" })]);
    assert.equal(bad.status, 400);
    const body = (await bad.json()) as { error: string };
    assert.match(body.error, /address/);
    assert.equal((await postEntries(s, [])).status, 400);
    assert.equal((await postEntries(s, Array.from({ length: 501 }, (_, i) => entry({ messageId: `<m${i}@x>` })))).status, 400);
    assert.equal((await s.directory().listEmailLog({})).length, 2);
  });

  it("lists newest first and filters by date range, sender, address, purpose and limit", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    const base = Date.parse("2026-11-01T12:00:00Z");
    const seeded = [
      entry({ address: "alice@example.com", sender: "sina@directionallylocal.com", purpose: "welcome", ts: base, messageId: "<m1@x>" }),
      entry({ address: "bob@example.com", sender: "nicole@directionallylocal.com", purpose: "broadcast.abc", ts: base + DAY, messageId: "<m2@x>" }),
      entry({ address: "alice@example.com", sender: "sina@directionallylocal.com", purpose: "broadcast.abc", ts: base + 2 * DAY, messageId: "<m3@x>" }),
      entry({ address: "carol@example.com", sender: "sina@directionallylocal.com", purpose: "welcome", ts: base + 3 * DAY, messageId: "<m4@x>" }),
    ];
    const posted = await postEntries(s, seeded);
    assert.equal(posted.status, 200);
    assert.deepEqual(await posted.json(), { inserted: 4 });

    const all = (await (await getLog(s)).json()) as { entries: Array<{ address: string; messageId: string }> };
    assert.deepEqual(all.entries.map((row) => row.messageId), ["m4@x", "m3@x", "m2@x", "m1@x"]);

    const dayRange = (await (await getLog(s, "?from=2026-11-02&to=2026-11-03")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(dayRange.entries.map((row) => row.messageId), ["m3@x", "m2@x"]);

    const oneDay = (await (await getLog(s, "?from=2026-11-01&to=2026-11-01")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(oneDay.entries.map((row) => row.messageId), ["m1@x"]);

    const iso = (await (await getLog(s, "?from=2026-11-02T12:00:00Z&to=2026-11-03T12:00:00Z")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(iso.entries.map((row) => row.messageId), ["m3@x", "m2@x"]);

    const bySender = (await (await getLog(s, "?sender=nicole@directionallylocal.com")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(bySender.entries.map((row) => row.messageId), ["m2@x"]);

    const byAddress = (await (await getLog(s, "?address=ALICE@EXAMPLE.COM")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(byAddress.entries.map((row) => row.messageId), ["m3@x", "m1@x"]);

    const byPurpose = (await (await getLog(s, "?purpose=broadcast.abc")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(byPurpose.entries.map((row) => row.messageId), ["m3@x", "m2@x"]);

    const limited = (await (await getLog(s, "?limit=2")).json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(limited.entries.map((row) => row.messageId), ["m4@x", "m3@x"]);

    assert.equal((await getLog(s, "?limit=0")).status, 400);
    assert.equal((await getLog(s, "?limit=501")).status, 400);
    assert.equal((await getLog(s, "?from=not-a-date")).status, 400);
  });

  it("checks an address and purpose within a window", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    s.clock.now = NOW;
    const seeded = [
      entry({ address: "alice@example.com", purpose: "broadcast.abc", ts: NOW - 2 * DAY, messageId: "<r1@x>" }),
      entry({ address: "alice@example.com", purpose: "broadcast.abc", ts: NOW - 20 * DAY, messageId: "<r2@x>" }),
      entry({ address: "alice@example.com", purpose: "welcome", ts: NOW - DAY, messageId: "<r3@x>" }),
      entry({ address: "bob@example.com", purpose: "broadcast.abc", ts: NOW - DAY, messageId: "<r4@x>" }),
    ];
    assert.equal((await postEntries(s, seeded)).status, 200);

    const found = await s.request("GET", "/email-log/check?address=alice@example.com&purpose=broadcast.abc", { token: TOKEN });
    assert.equal(found.status, 200);
    const foundBody = (await found.json()) as { address: string; purpose: string; days: number; found: boolean; count: number; lastTs: number | null; entries: Array<{ messageId: string }> };
    assert.equal(foundBody.address, "alice@example.com");
    assert.equal(foundBody.purpose, "broadcast.abc");
    assert.equal(foundBody.days, 14);
    assert.equal(foundBody.found, true);
    assert.equal(foundBody.count, 1);
    assert.equal(foundBody.lastTs, NOW - 2 * DAY);
    assert.deepEqual(foundBody.entries.map((row) => row.messageId), ["r1@x"]);

    const wider = (await (await s.request("GET", "/email-log/check?address=alice@example.com&purpose=broadcast.abc&days=30", { token: TOKEN })).json()) as { found: boolean; count: number; lastTs: number | null; entries: Array<{ messageId: string }> };
    assert.equal(wider.found, true);
    assert.equal(wider.count, 2);
    assert.equal(wider.lastTs, NOW - 2 * DAY);
    assert.deepEqual(wider.entries.map((row) => row.messageId), ["r1@x", "r2@x"]);

    const older = (await (await s.request("GET", "/email-log/check?address=alice@example.com&purpose=broadcast.abc&days=1", { token: TOKEN })).json()) as { found: boolean; count: number; lastTs: number | null; entries: unknown[] };
    assert.deepEqual([older.found, older.count, older.lastTs, older.entries.length], [false, 0, null, 0]);

    const otherPurpose = (await (await s.request("GET", "/email-log/check?address=alice@example.com&purpose=other", { token: TOKEN })).json()) as { found: boolean; count: number };
    assert.deepEqual([otherPurpose.found, otherPurpose.count], [false, 0]);

    const otherAddress = (await (await s.request("GET", "/email-log/check?address=carol@example.com&purpose=broadcast.abc", { token: TOKEN })).json()) as { found: boolean; count: number };
    assert.deepEqual([otherAddress.found, otherAddress.count], [false, 0]);

    assert.equal((await s.request("GET", "/email-log/check?purpose=broadcast.abc", { token: TOKEN })).status, 400);
    assert.equal((await s.request("GET", "/email-log/check?address=alice@example.com", { token: TOKEN })).status, 400);
    assert.equal((await s.request("GET", "/email-log/check?address=alice@example.com&purpose=broadcast.abc&days=0", { token: TOKEN })).status, 400);
    assert.equal((await s.request("GET", "/email-log/check?address=alice@example.com&purpose=broadcast.abc&days=91", { token: TOKEN })).status, 400);
  });

  it("returns a skipped row from listEmailLog with its skipReason, and check ignores it", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    s.clock.now = NOW;
    const posted = await postEntries(s, [entry({ address: "alice@example.com", purpose: "cancel_why", ts: NOW - 1000, messageId: "<skip@x>", skipReason: "Admin_Refund" })]);
    assert.equal(posted.status, 200);
    const rows = await s.directory().listEmailLog({ purpose: "cancel_why" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skipReason, "admin_refund");
    const check = await s.request("GET", "/email-log/check?address=alice@example.com&purpose=cancel_why", { token: TOKEN });
    assert.equal(check.status, 200);
    const body = (await check.json()) as { found: boolean; count: number; entries: unknown[] };
    assert.equal(body.found, false);
    assert.equal(body.count, 0);
    assert.equal(body.entries.length, 0);
  });

  it("caps check entries at 20 while counting all matches", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    s.clock.now = NOW;
    const seeded = Array.from({ length: 25 }, (_, i) => entry({ address: "alice@example.com", purpose: "broadcast.abc", ts: NOW - i * 1000, messageId: `<c${i}@x>` }));
    assert.equal((await postEntries(s, seeded)).status, 200);
    const response = await s.request("GET", "/email-log/check?address=alice@example.com&purpose=broadcast.abc", { token: TOKEN });
    const body = (await response.json()) as { count: number; lastTs: number | null; entries: Array<{ messageId: string }> };
    assert.equal(body.count, 25);
    assert.equal(body.lastTs, NOW);
    assert.equal(body.entries.length, 20);
    assert.equal(body.entries[0]!.messageId, "c0@x");
    assert.equal(body.entries[19]!.messageId, "c19@x");
  });
});

describe("admin email log read", () => {
  it("requires an admin session and applies the same filters", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    const base = Date.parse("2026-11-01T12:00:00Z");
    assert.equal((await postEntries(s, [
      entry({ address: "alice@example.com", sender: "sina@directionallylocal.com", purpose: "welcome", ts: base, messageId: "<a1@x>" }),
      entry({ address: "bob@example.com", sender: "nicole@directionallylocal.com", purpose: "broadcast.abc", ts: base + DAY, messageId: "<a2@x>" }),
    ])).status, 200);

    assert.equal((await s.request("GET", "/admin/emails/log")).status, 401);
    const cookie = await adminCookie(s);
    const all = await getAdminLog(s, cookie);
    assert.equal(all.status, 200);
    const allBody = (await all.json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(allBody.entries.map((row) => row.messageId), ["a2@x", "a1@x"]);

    const filtered = await getAdminLog(s, cookie, "?address=alice@example.com&purpose=welcome&limit=1");
    assert.equal(filtered.status, 200);
    const filteredBody = (await filtered.json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(filteredBody.entries.map((row) => row.messageId), ["a1@x"]);

    const bySender = await getAdminLog(s, cookie, "?sender=nicole@directionallylocal.com");
    const bySenderBody = (await bySender.json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(bySenderBody.entries.map((row) => row.messageId), ["a2@x"]);

    const byDate = await getAdminLog(s, cookie, "?from=2026-11-01&to=2026-11-01");
    const byDateBody = (await byDate.json()) as { entries: Array<{ messageId: string }> };
    assert.deepEqual(byDateBody.entries.map((row) => row.messageId), ["a1@x"]);

    assert.equal((await getAdminLog(s, cookie, "?limit=0")).status, 400);
  });
});

describe("broadcast email log", () => {
  const COPY = { subject: "a quick check-in", text: "hey,\n\nhow is dl going? reply to sina@directionallylocal.com or see https://dl.new/Docs.\n\nsina" };

  async function admit(s: Service, githubId: number, login: string, at: number, email: string | null = `${login}@example.com`): Promise<void> {
    const result = await s.directory().admit({
      githubId,
      login,
      isAdmin: githubId === ADMIN_ID,
      inviteCode: undefined,
      clientDeviceId: null,
      accountTooNew: false,
      openAdmission: true,
      inviteOnly: false,
      maxActive: 50,
      policy: policyOf(readFreeConfig(s.env)),
      now: at,
    });
    assert.equal(result.ok, true);
    if (email) await s.directory().setEmail(githubId, email, false, at);
  }

  async function setup(): Promise<{ s: Service; admin: string }> {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    await s.signIn({ id: ADMIN_ID, login: "owner" });
    const actor = { githubId: ADMIN_ID, login: "owner", now: NOW };
    await admit(s, 500, "gail", Date.parse("2026-10-20T10:00:00Z"));
    await admit(s, 501, "hal", Date.parse("2026-10-25T10:00:00Z"));
    await s.directory().setLevel(501, "starter", actor);
    await admit(s, 502, "iris", Date.parse("2026-11-01T10:00:00Z"));
    await admit(s, 503, "jon", Date.parse("2026-10-21T10:00:00Z"));
    await s.directory().setPersonStatus(503, "blocked");
    await admit(s, 504, "kai", Date.parse("2026-10-22T10:00:00Z"));
    await s.directory().setEmailStop(504);
    await admit(s, 505, "lou", Date.parse("2026-10-23T10:00:00Z"), null);
    s.clock.now = NOW + DAY;
    return { s, admin: await adminCookie(s) };
  }

  async function broadcast(s: Service, admin: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
    const response = await s.request("POST", "/admin/emails/broadcast", { headers: { cookie: admin }, body });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  it("logs one row per sent broadcast email, with no duplicates on retry and nothing on dry run", async () => {
    const { s, admin } = await setup();
    s.setUserEmail((message) => ({ messageId: `<MSG-${String(message.to)}>` }));
    const dry = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.count, 3);
    assert.deepEqual(await s.directory().listEmailLog({}), [], "dry run logs nothing");

    const before = s.calls.userEmail.length;
    const first = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.equal(first.status, 200);
    assert.equal(first.body.sent, 3);
    const id = first.body.id as string;
    const rows = await s.directory().listEmailLog({ purpose: `broadcast.${id}` });
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row: { address: string }) => row.address).sort(), ["gail@example.com", "hal@example.com", "iris@example.com"]);
    for (const row of rows) {
      assert.equal(row.purpose, `broadcast.${id}`);
      assert.equal(row.source, "broadcast");
      assert.equal(row.subject, COPY.subject);
      assert.equal(row.sender, "sina@directionallylocal.com");
      assert.equal(row.agent, null);
      assert.equal(row.ts, s.clock.now);
      assert.equal(row.messageId, `msg-${row.address}`);
    }
    const sent = s.calls.userEmail.slice(before).map((message) => String(message.to)).sort();
    assert.deepEqual(sent, ["gail@example.com", "hal@example.com", "iris@example.com"]);

    const again = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.equal(again.status, 200);
    assert.equal(again.body.sent, 0);
    const after = await s.directory().listEmailLog({ purpose: `broadcast.${id}` });
    assert.equal(after.length, 3, "a retried broadcast inserts no duplicate rows");
  });

  it("a log write failure never changes the broadcast response", async () => {
    const { s, admin } = await setup();
    const dir = s.directory();
    const original = dir.logEmailEntries;
    dir.logEmailEntries = async () => {
      throw new Error("log down");
    };
    try {
      const result = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
      assert.equal(result.status, 200);
      assert.equal(result.body.sent, 3);
      assert.equal(result.body.failed, 0);
    } finally {
      dir.logEmailEntries = original;
    }
  });
});
