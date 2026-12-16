import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";

const DAY = 86_400_000;
const TOKEN = "test-email-log-token";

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

function dbOf(s: Service): { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } {
  s.directory();
  return (s.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
}

function seedUserEmail(
  s: Service,
  row: { githubId: number; kind: string; period?: string; status: string; claimedAt: number; sentAt?: number | null },
): void {
  const day = Math.floor(row.claimedAt / DAY);
  dbOf(s)
    .prepare("INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)")
    .run(row.githubId, row.kind, row.period ?? "", row.status, day, row.claimedAt, row.sentAt === undefined ? row.claimedAt : row.sentAt);
}

function logEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: "alice@example.com",
    subject: "hello",
    purpose: "welcome",
    sender: "sina@directionallylocal.com",
    ts: NOW - DAY,
    messageId: `<MSG-${Math.random()}@example.com>`,
    source: "send_email",
    agent: null,
    ...overrides,
  };
}

async function postEntries(s: Service, entries: unknown[]): Promise<Response> {
  return s.request("POST", "/email-log", { token: TOKEN, body: { entries } });
}

describe("email stop timestamp", () => {
  it("records email_stop_at from the now argument, keeps the first time, and returns false for unknown people", async () => {
    const s = await createService({}, { userEmail: true });
    await admit(s, 600, "nina", NOW - 30 * DAY);

    assert.equal(await s.directory().setEmailStop(600, 1_000), true);
    let person = await s.directory().getPerson(600);
    assert.equal(person.email_stop, 1);
    assert.equal(person.email_stop_at, 1_000);

    assert.equal(await s.directory().setEmailStop(600, 2_000), true);
    person = await s.directory().getPerson(600);
    assert.equal(person.email_stop, 1);
    assert.equal(person.email_stop_at, 1_000, "a repeat call keeps the first timestamp");

    assert.equal(await s.directory().setEmailStop(999, 3_000), false);
  });
});

describe("admin email stats route", () => {
  it("requires an admin session", async () => {
    const s = await createService({}, { userEmail: true });
    assert.equal((await s.request("GET", "/admin/emails/stats")).status, 401);
    const cookie = await adminCookie(s);
    const response = await s.request("GET", "/admin/emails/stats", { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { now: number; days: number; since: number; weekStart: number };
    assert.equal(body.now, NOW);
    assert.equal(body.days, 7);
    assert.equal(body.since, NOW - 7 * DAY);
    assert.equal(body.weekStart, Date.parse("2026-11-02T00:00:00.000Z"));
  });

  it("counts unsubscribes all-time, this week, dated and the earliest timestamp", async () => {
    const s = await createService({}, { userEmail: true });
    s.clock.now = NOW;
    await admit(s, 600, "nina", NOW - 30 * DAY);
    await admit(s, 601, "omar", NOW - 30 * DAY);
    await admit(s, 602, "pia", NOW - 30 * DAY);
    await admit(s, 603, "quin", NOW - 30 * DAY);

    const thisWeek = NOW - 2 * DAY; // Monday 12:00 UTC, inside the current UTC week
    const beforeWeek = NOW - 10 * DAY;
    await s.directory().setEmailStop(600, thisWeek);
    await s.directory().setEmailStop(601, beforeWeek);
    // An older stop with no recorded timestamp: counted all-time, not dated or this week.
    dbOf(s).prepare("UPDATE people SET email_stop = 1, email_stop_at = NULL WHERE github_id = ?").run(602);

    const cookie = await adminCookie(s);
    const response = await s.request("GET", "/admin/emails/stats", { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      unsubscribed: { allTime: number; thisWeek: number; dated: number; earliestAt: number | null };
    };
    assert.deepEqual(body.unsubscribed, { allTime: 3, thisWeek: 1, dated: 2, earliestAt: beforeWeek });
  });

  it("counts email volume by recipient and group without returning addresses", async () => {
    const s = await createService({ EMAIL_LOG_TOKEN: TOKEN }, { userEmail: true });
    s.clock.now = NOW;
    await admit(s, 700, "alice", NOW - 30 * DAY, "alice@example.com");
    await admit(s, 701, "bob", NOW - 30 * DAY, "bob@example.com");
    await admit(s, 702, "carol", NOW - 30 * DAY, "carol@example.com");
    await admit(s, 703, "dave", NOW - 30 * DAY, "dave@example.com");

    // Automated sends inside the 7-day window.
    seedUserEmail(s, { githubId: 700, kind: "welcome_free", status: "sent", claimedAt: NOW - DAY });
    seedUserEmail(s, { githubId: 700, kind: "free_80", period: "in", status: "sent", claimedAt: NOW - 2 * DAY });
    seedUserEmail(s, { githubId: 700, kind: "free_100", status: "sent", claimedAt: NOW - 3 * DAY });
    seedUserEmail(s, { githubId: 700, kind: "free_tip", status: "sent", claimedAt: NOW - 4 * DAY });
    seedUserEmail(s, { githubId: 700, kind: "broadcast", period: "b1", status: "sent", claimedAt: NOW - 5 * DAY });
    seedUserEmail(s, { githubId: 701, kind: "welcome_free", status: "sent", claimedAt: NOW - DAY });
    seedUserEmail(s, { githubId: 701, kind: "broadcast", period: "b1", status: "sent", claimedAt: NOW - 2 * DAY });
    seedUserEmail(s, { githubId: 702, kind: "free_80", status: "sent", claimedAt: NOW - DAY });
    seedUserEmail(s, { githubId: 703, kind: "free_80", status: "sent", claimedAt: NOW - DAY });
    seedUserEmail(s, { githubId: 703, kind: "welcome_free", status: "sent", claimedAt: NOW - DAY, sentAt: null });
    // Outside the window, pending and failed rows are ignored.
    seedUserEmail(s, { githubId: 700, kind: "free_80", period: "out", status: "sent", claimedAt: NOW - 10 * DAY });
    seedUserEmail(s, { githubId: 701, kind: "free_100", status: "pending", claimedAt: NOW - DAY, sentAt: null });
    seedUserEmail(s, { githubId: 702, kind: "free_100", status: "failed", claimedAt: NOW - DAY, sentAt: null });

    // Manual log rows: broadcast source is excluded; send_email rows merge with automated sends.
    const posted = await postEntries(s, [
      logEntry({ address: "alice@example.com", purpose: "welcome", ts: NOW - DAY, messageId: "<m1@x>" }),
      logEntry({ address: "alice@example.com", purpose: "followup", ts: NOW - 2 * DAY, messageId: "<m2@x>" }),
      logEntry({ address: "alice@example.com", purpose: "tips1", ts: NOW - 3 * DAY, messageId: "<m3@x>" }),
      logEntry({ address: "alice@example.com", purpose: "tips2", ts: NOW - 4 * DAY, messageId: "<m4@x>" }),
      logEntry({ address: "alice@example.com", purpose: "tips3", ts: NOW - 5 * DAY, messageId: "<m5@x>" }),
      logEntry({ address: "bob@example.com", purpose: "welcome", ts: NOW - DAY, messageId: "<m6@x>" }),
      logEntry({ address: "bob@example.com", purpose: "tips1", ts: NOW - 2 * DAY, messageId: "<m7@x>" }),
      logEntry({ address: "bob@example.com", purpose: "tips2", ts: NOW - 3 * DAY, messageId: "<m8@x>" }),
      logEntry({ address: "erin@example.com", purpose: "welcome", ts: NOW - DAY, messageId: "<m9@x>" }),
      logEntry({ address: "alice@example.com", purpose: "broadcast.b1", ts: NOW - DAY, messageId: "<m10@x>", source: "broadcast" }),
      logEntry({ address: "alice@example.com", purpose: "old", ts: NOW - 10 * DAY, messageId: "<m11@x>" }),
    ]);
    assert.equal(posted.status, 200);
    assert.deepEqual(await posted.json(), { inserted: 11 });

    const cookie = await adminCookie(s);
    const response = await s.request("GET", "/admin/emails/stats", { headers: { cookie } });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes("@"), false, "the response contains no email addresses");
    const body = JSON.parse(text) as {
      now: number;
      days: number;
      since: number;
      weekStart: number;
      volume: {
        emailsSent: number;
        recipients: number;
        recipients5plus: number;
        recipients10plus: number;
        byGroup: Array<{ group: string; emails: number; recipients: number }>;
      };
    };
    assert.equal(body.now, NOW);
    assert.equal(body.days, 7);
    assert.equal(body.since, NOW - 7 * DAY);
    assert.equal(body.weekStart, Date.parse("2026-11-02T00:00:00.000Z"));
    assert.deepEqual(body.volume, {
      emailsSent: 19,
      recipients: 5,
      recipients5plus: 2,
      recipients10plus: 1,
      byGroup: [
        { group: "free_80", emails: 3, recipients: 3 },
        { group: "welcome", emails: 3, recipients: 3 },
        { group: "welcome_free", emails: 3, recipients: 3 },
        { group: "broadcast.b1", emails: 2, recipients: 2 },
        { group: "tips1", emails: 2, recipients: 2 },
        { group: "tips2", emails: 2, recipients: 2 },
        { group: "followup", emails: 1, recipients: 1 },
        { group: "free_100", emails: 1, recipients: 1 },
        { group: "free_tip", emails: 1, recipients: 1 },
        { group: "tips3", emails: 1, recipients: 1 },
      ],
    });

    const oneDay = await s.request("GET", "/admin/emails/stats?days=1", { headers: { cookie } });
    assert.equal(oneDay.status, 200);
    const oneDayBody = (await oneDay.json()) as { days: number; since: number; volume: typeof body.volume };
    assert.equal(oneDayBody.days, 1);
    assert.equal(oneDayBody.since, NOW - DAY);
    assert.deepEqual(oneDayBody.volume, {
      emailsSent: 8,
      recipients: 5,
      recipients5plus: 0,
      recipients10plus: 0,
      byGroup: [
        { group: "welcome", emails: 3, recipients: 3 },
        { group: "welcome_free", emails: 3, recipients: 3 },
        { group: "free_80", emails: 2, recipients: 2 },
      ],
    });

    for (const bad of ["0", "91", "abc"]) {
      const responseBad = await s.request("GET", `/admin/emails/stats?days=${bad}`, { headers: { cookie } });
      assert.equal(responseBad.status, 400);
      assert.deepEqual(await responseBad.json(), { error: "days must be an integer from 1 to 90." });
    }
  });
});
