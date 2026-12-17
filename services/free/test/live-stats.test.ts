import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  addDays,
  bucketDay,
  bucketStart,
  liveActivityStats,
  liveCohortStats,
  liveFunnelStats,
  liveRangeStats,
  liveReferralStats,
  parseDayParam,
  parseLiveBucket,
  parseLiveTab,
  resolveLiveRange,
  sgtDay,
  sgtDayStartMs,
  type LiveSql,
} from "../src/live-stats.js";
import { weekStart } from "../src/week.js";

/**
 * ENG-720: the live business dashboard's read-only counts. Seeded rows in a bare in-memory
 * SQLite, with the minimal tables the two reads touch.
 */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 12); // 2026-12-17 12:00 UTC
const MIDNIGHT = Date.UTC(2026, 11, 17, 0);

function freshDb(): { db: DatabaseSync; sql: LiveSql } {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE funnel_events (
      id      TEXT PRIMARY KEY,
      at      INTEGER NOT NULL,
      event   TEXT NOT NULL,
      account INTEGER,
      props   TEXT
    );
    CREATE TABLE people (
      github_id    INTEGER PRIMARY KEY,
      login        TEXT NOT NULL,
      status       TEXT NOT NULL,
      admitted_at  INTEGER NOT NULL,
      admitted_via TEXT NOT NULL
    );
    CREATE TABLE referrals (
      referred_id INTEGER PRIMARY KEY,
      referrer_id INTEGER,
      code        TEXT NOT NULL,
      at          INTEGER NOT NULL,
      outcome     TEXT NOT NULL
    );
    CREATE TABLE payments (
      id           TEXT PRIMARY KEY,
      github_id    INTEGER NOT NULL,
      kind         TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      at           INTEGER NOT NULL
    );
    CREATE TABLE internal_accounts (
      account    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      created_by INTEGER NOT NULL
    );
    CREATE TABLE person_daily (
      day               INTEGER NOT NULL,
      github_id         INTEGER NOT NULL,
      is_admin          INTEGER NOT NULL,
      requests          INTEGER NOT NULL,
      prompt_tokens     INTEGER NOT NULL,
      cached_tokens     INTEGER NOT NULL,
      completion_tokens INTEGER NOT NULL,
      charged_tokens    INTEGER NOT NULL,
      cost_usd          REAL NOT NULL,
      errors            INTEGER NOT NULL,
      PRIMARY KEY (day, github_id, is_admin)
    ) WITHOUT ROWID;
  `);
  const sql: LiveSql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as T[];
      return { toArray: () => rows };
    },
  };
  return { db, sql };
}

function event(db: DatabaseSync, id: string, at: number, name: string, account: number | null = null): void {
  db.prepare("INSERT INTO funnel_events (id, at, event, account, props) VALUES (?, ?, ?, ?, NULL)").run(id, at, name, account);
}

function person(db: DatabaseSync, id: number, login: string, status = "active", admittedAt = NOW - 30 * DAY): void {
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, 'web')").run(id, login, status, admittedAt);
}

function daily(db: DatabaseSync, day: number, githubId: number, opts: { requests?: number; errors?: number; isAdmin?: number } = {}): void {
  db.prepare(
    `INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors)
     VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, ?)`,
  ).run(day, githubId, opts.isAdmin ?? 0, opts.requests ?? 1, opts.errors ?? 0);
}

function referral(db: DatabaseSync, referredId: number, code: string, outcome: string, at: number): void {
  db.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (?, NULL, ?, ?, ?)").run(referredId, code, at, outcome);
}

function payment(db: DatabaseSync, id: string, githubId: number, amountCents: number, at = NOW - 100 * DAY): void {
  db.prepare("INSERT INTO payments (id, github_id, kind, amount_cents, at) VALUES (?, ?, 'subscription', ?, ?)").run(id, githubId, amountCents, at);
}

function internal(db: DatabaseSync, account: number): void {
  db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, 1)").run(account, `internal-${account}`, NOW - 30 * DAY);
}

describe("live-stats: the funnel windows", () => {
  it("counts today, the last 7 days and the last 28 days with rows at the edges", () => {
    const { db, sql } = freshDb();
    // Today: one anonymous install, one account with two sign-up rows, two paid events.
    event(db, "install-today", NOW - 1_000, "install_finished");
    event(db, "signup-1a", NOW - 1_000, "account_created", 1);
    event(db, "signup-1b", NOW - 2_000, "account_created", 1);
    event(db, "first-1", NOW - 500, "first_request", 1);
    event(db, "paid-1a", NOW - 400, "paid", 1);
    event(db, "paid-1b", NOW - 300, "paid", 1);
    // Just before today's UTC midnight: not today, in the last 7 days.
    event(db, "install-before-midnight", MIDNIGHT - 1, "install_finished");
    // Two days old: in the last 7 days, not today.
    event(db, "signup-2", NOW - 2 * DAY, "account_created", 2);
    event(db, "first-2", NOW - 2 * DAY, "first_request", 2);
    event(db, "paid-2", NOW - 2 * DAY, "paid", 2);
    // Eight days old: only in the last 28 days.
    event(db, "install-8d", NOW - 8 * DAY, "install_finished");
    event(db, "signup-3", NOW - 8 * DAY, "account_created", 3);
    event(db, "first-3", NOW - 8 * DAY, "first_request", 3);
    event(db, "paid-3", NOW - 8 * DAY, "paid", 3);
    // An event outside the four steps is ignored.
    event(db, "visit", NOW - 1_000, "web_visit");

    const stats = liveFunnelStats(sql, { now: NOW });
    assert.deepEqual(stats.today, { from: MIDNIGHT, to: NOW, installs: 1, signUps: 1, firstRequests: 1, paid: 1 });
    assert.deepEqual(stats.last7d, { from: NOW - 7 * DAY, to: NOW, installs: 2, signUps: 2, firstRequests: 2, paid: 2 });
    assert.deepEqual(stats.last28d, { from: NOW - 28 * DAY, to: NOW, installs: 3, signUps: 3, firstRequests: 3, paid: 3 });
  });

  it("leaves out internal, blocked, excluded and excluded-login accounts but keeps anonymous installs", () => {
    const { db, sql } = freshDb();
    internal(db, 900);
    person(db, 902, "BadUser");
    person(db, 904, "blocked-user", "blocked");
    event(db, "internal-signup", NOW - 1_000, "account_created", 900);
    event(db, "excluded-signup", NOW - 1_000, "account_created", 901);
    event(db, "login-signup", NOW - 1_000, "account_created", 902);
    event(db, "blocked-signup", NOW - 1_000, "account_created", 904);
    event(db, "kept-signup", NOW - 1_000, "account_created", 903);
    event(db, "anonymous-install", NOW - 1_000, "install_finished", null);

    const stats = liveFunnelStats(sql, { now: NOW, excludeAccounts: [901], excludeLogins: ["baduser"] });
    assert.deepEqual(stats.today, { from: MIDNIGHT, to: NOW, installs: 1, signUps: 1, firstRequests: 0, paid: 0 });
    assert.equal(stats.last7d.signUps, 1);
    assert.equal(stats.last28d.signUps, 1);
  });
});

describe("live-stats: the referral readout", () => {
  it("counts outcomes, by-code sign-ups and paid, and leaves out blocked, internal and excluded people", () => {
    const { db, sql } = freshDb();
    person(db, 1, "alice");
    person(db, 2, "bob");
    person(db, 3, "carol", "blocked");
    person(db, 4, "dave");
    person(db, 5, "eve");
    person(db, 6, "frank");
    person(db, 8, "grace");
    internal(db, 4);

    // Counted ok rows: 1, 2, 7 (no people row) and 8.
    referral(db, 1, "alpha", "ok", NOW - DAY);
    referral(db, 2, "alpha", "ok", NOW - 2 * DAY);
    referral(db, 7, "alpha", "ok", NOW - 3 * DAY);
    referral(db, 8, "beta", "ok", NOW - 4 * DAY);
    // Excluded ok rows: blocked, internal, excluded account, excluded login.
    referral(db, 3, "alpha", "ok", NOW - DAY);
    referral(db, 4, "alpha", "ok", NOW - DAY);
    referral(db, 5, "alpha", "ok", NOW - DAY);
    referral(db, 6, "alpha", "ok", NOW - DAY);
    // Other outcomes, all with no people row.
    referral(db, 9, "gamma", "self", NOW - DAY);
    referral(db, 10, "gamma", "unknown_code", NOW - DAY);
    referral(db, 11, "gamma", "same_network", NOW - DAY);
    referral(db, 12, "gamma", "weird", NOW - DAY);
    // Outside the 28-day window: before from and at to (the window is [from, to)).
    referral(db, 13, "gamma", "ok", NOW - 28 * DAY - 1);
    referral(db, 14, "gamma", "ok", NOW);

    // Paid means any payments row with amount_cents > 0, at any time.
    payment(db, "pay-1", 1, 500);
    payment(db, "pay-2-zero", 2, 0);
    payment(db, "pay-7", 7, 100);
    payment(db, "pay-8", 8, 200);
    payment(db, "pay-3-blocked", 3, 500);

    const stats = liveReferralStats(sql, { now: NOW, excludeAccounts: [5], excludeLogins: ["FRANK"] });
    assert.equal(stats.from, NOW - 28 * DAY);
    assert.equal(stats.to, NOW);
    assert.deepEqual(stats.outcomes, { ok: 4, self: 1, unknownCode: 1, sameNetwork: 1, other: 1 });
    assert.equal(stats.linksUsed, 8);
    assert.equal(stats.signUps, 4);
    assert.equal(stats.paidSignUps, 3);
    assert.deepEqual(stats.codes, [
      { code: "alpha", signUps: 3, paid: 2 },
      { code: "beta", signUps: 1, paid: 1 },
    ]);
    assert.equal(stats.moreCodes, 0);
  });

  it("sorts by sign-ups, then paid, then code, and cuts the list at 25 with moreCodes", () => {
    const { db, sql } = freshDb();
    // "popular" has two sign-ups; c01..c26 have one each, and c26 has a payment.
    referral(db, 1000, "popular", "ok", NOW - DAY);
    referral(db, 1001, "popular", "ok", NOW - DAY);
    for (let i = 1; i <= 26; i++) {
      const code = `c${String(i).padStart(2, "0")}`;
      referral(db, 2000 + i, code, "ok", NOW - DAY);
    }
    payment(db, "pay-c26", 2026, 300);

    const stats = liveReferralStats(sql, { now: NOW, excludeAccounts: [], excludeLogins: [] });
    assert.equal(stats.codes.length, 25);
    assert.equal(stats.moreCodes, 2);
    assert.equal(stats.paidSignUps, 1);
    assert.deepEqual(stats.codes[0], { code: "popular", signUps: 2, paid: 0 });
    assert.deepEqual(stats.codes[1], { code: "c26", signUps: 1, paid: 1 });
    assert.deepEqual(stats.codes[2], { code: "c01", signUps: 1, paid: 0 });
    assert.deepEqual(stats.codes[24], { code: "c23", signUps: 1, paid: 0 });
  });
});

describe("live-stats: range parsing", () => {
  const NOW_SGT = Date.UTC(2026, 11, 17, 12); // 20:00 SGT on 17 Dec 2026
  const SGT = 8 * 3_600_000;

  it("resolves the default 28d window and presets in SGT calendar days", () => {
    const def = resolveLiveRange({ now: NOW_SGT });
    assert.equal(def.preset, "28d");
    assert.equal(def.fromDay, "2026-11-20");
    assert.equal(def.toDay, "2026-12-17");
    assert.equal(def.fromMs, Date.UTC(2026, 10, 20) - SGT);
    assert.equal(def.toExclusiveMs, Date.UTC(2026, 11, 18) - SGT);
    assert.equal(def.warning, undefined);

    const d7 = resolveLiveRange({ now: NOW_SGT, range: "7d" });
    assert.equal(d7.preset, "7d");
    assert.equal(d7.fromDay, "2026-12-11");
    assert.equal(d7.toDay, "2026-12-17");

    const d90 = resolveLiveRange({ now: NOW_SGT, range: "90d" });
    assert.equal(d90.preset, "90d");
    assert.equal(d90.fromDay, "2026-09-19");
    assert.equal(d90.toDay, "2026-12-17");

    const all = resolveLiveRange({ now: NOW_SGT, range: "all", earliest: Date.UTC(2026, 10, 3, 5) });
    assert.equal(all.preset, "all");
    assert.equal(all.fromDay, "2026-11-03");
    assert.equal(all.toDay, "2026-12-17");

    const allEmpty = resolveLiveRange({ now: NOW_SGT, range: "all", earliest: null });
    assert.equal(allEmpty.preset, "all");
    assert.equal(allEmpty.fromDay, "2026-12-17");
    assert.equal(allEmpty.toDay, "2026-12-17");
  });

  it("accepts a valid custom range and falls back with a warning on invalid input", () => {
    const custom = resolveLiveRange({ now: NOW_SGT, from: "2026-12-01", to: "2026-12-10" });
    assert.equal(custom.preset, "custom");
    assert.equal(custom.fromDay, "2026-12-01");
    assert.equal(custom.toDay, "2026-12-10");
    assert.equal(custom.fromMs, Date.UTC(2026, 11, 1) - SGT);
    assert.equal(custom.toExclusiveMs, Date.UTC(2026, 11, 11) - SGT);
    assert.equal(custom.warning, undefined);

    const badDate = resolveLiveRange({ now: NOW_SGT, from: "2026-02-30", to: "2026-12-10" });
    assert.equal(badDate.preset, "28d");
    assert.equal(badDate.fromDay, "2026-11-20");
    assert.equal(badDate.toDay, "2026-12-17");
    assert.equal(badDate.warning, "Enter both dates as YYYY-MM-DD, showing the last 28 days.");

    const badText = resolveLiveRange({ now: NOW_SGT, from: "abc", to: "2026-12-10" });
    assert.equal(badText.preset, "28d");
    assert.equal(badText.warning, "Enter both dates as YYYY-MM-DD, showing the last 28 days.");

    const onlyFrom = resolveLiveRange({ now: NOW_SGT, from: "2026-12-01" });
    assert.equal(onlyFrom.preset, "28d");
    assert.equal(onlyFrom.warning, "Enter both dates as YYYY-MM-DD, showing the last 28 days.");

    const reversed = resolveLiveRange({ now: NOW_SGT, from: "2026-12-12", to: "2026-12-10" });
    assert.equal(reversed.preset, "28d");
    assert.equal(reversed.fromDay, "2026-11-20");
    assert.equal(reversed.toDay, "2026-12-17");
    assert.equal(reversed.warning, "From is after To, showing the last 28 days.");

    // Year 9999-12-31 has no representable next day: rejected like any invalid date, no throw.
    assert.equal(parseDayParam("9999-12-31"), undefined);
    assert.equal(parseDayParam("9999-12-30"), "9999-12-30");
    const rollover = resolveLiveRange({ now: NOW_SGT, from: "2026-12-01", to: "9999-12-31" });
    assert.equal(rollover.preset, "28d");
    assert.equal(rollover.fromDay, "2026-11-20");
    assert.equal(rollover.toDay, "2026-12-17");
    assert.equal(rollover.warning, "Enter both dates as YYYY-MM-DD, showing the last 28 days.");

    // Custom range cap: 366 days inclusive is accepted, 367 falls back to 28d with a warning.
    const max = resolveLiveRange({ now: NOW_SGT, from: "2025-12-17", to: "2026-12-17" });
    assert.equal(max.preset, "custom");
    assert.equal(max.fromDay, "2025-12-17");
    assert.equal(max.toDay, "2026-12-17");
    assert.equal(max.warning, undefined);
    const over = resolveLiveRange({ now: NOW_SGT, from: "2025-12-16", to: "2026-12-17" });
    assert.equal(over.preset, "28d");
    assert.equal(over.fromDay, "2026-11-20");
    assert.equal(over.toDay, "2026-12-17");
    assert.equal(over.warning, "Ranges are limited to 366 days, showing the last 28 days.");
    const ancient = resolveLiveRange({ now: NOW_SGT, from: "1970-01-01", to: "2026-12-17" });
    assert.equal(ancient.preset, "28d");
    assert.equal(ancient.warning, "Ranges are limited to 366 days, showing the last 28 days.");

    const unknown = resolveLiveRange({ now: NOW_SGT, range: "bogus" });
    assert.equal(unknown.preset, "28d");
    assert.equal(unknown.warning, undefined);
  });

  it("uses the SGT calendar day at the UTC boundary and parses bucket/tab params", () => {
    const boundary = resolveLiveRange({ now: Date.UTC(2026, 11, 17, 16, 0) }); // 00:00 SGT 18 Dec
    assert.equal(boundary.toDay, "2026-12-18");
    assert.equal(boundary.fromDay, "2026-11-21");
    assert.equal(sgtDay(Date.UTC(2026, 11, 17, 15, 59, 59, 999)), "2026-12-17");
    assert.equal(sgtDay(Date.UTC(2026, 11, 17, 16, 0)), "2026-12-18");
    assert.equal(parseDayParam(" 2024-02-29 "), "2024-02-29");
    assert.equal(parseDayParam("2026-02-30"), undefined);
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(sgtDayStartMs("2026-12-17"), Date.UTC(2026, 11, 17) - SGT);

    assert.equal(parseLiveBucket("week"), "week");
    assert.equal(parseLiveBucket("day"), "day");
    assert.equal(parseLiveBucket(null), "day");
    assert.equal(parseLiveBucket("bogus"), "day");
    assert.equal(parseLiveTab("retention"), "retention");
    assert.equal(parseLiveTab("monetization"), "monetization");
    assert.equal(parseLiveTab("token-burn"), "token-burn");
    assert.equal(parseLiveTab("cache"), "cache");
    assert.equal(parseLiveTab("acquisition"), "acquisition");
    assert.equal(parseLiveTab(null), "acquisition");
    assert.equal(parseLiveTab("bogus"), "acquisition");
  });
});

describe("live-stats: range stats", () => {
  it("buckets day counts in UTC, zero-fills gaps and counts distinct accounts", () => {
    const { db, sql } = freshDb();
    const from = Date.UTC(2026, 11, 10);
    const to = Date.UTC(2026, 11, 14);
    // Dec 10 UTC: two distinct sign-ups, one paid; account 1 signs up twice.
    event(db, "s1a", from, "account_created", 1);
    event(db, "s1b", from + 1_000, "account_created", 1);
    event(db, "s2", Date.UTC(2026, 11, 10, 23, 59, 59, 999), "account_created", 2);
    event(db, "p1", from + 2_000, "paid", 1);
    // Dec 11 UTC: the SGT-day boundary at 16:00 UTC stays in the Dec 11 UTC bucket.
    event(db, "s3", Date.UTC(2026, 11, 11, 15, 59, 59, 999), "account_created", 3);
    event(db, "s4", Date.UTC(2026, 11, 11, 16, 0), "account_created", 4);
    event(db, "p4", Date.UTC(2026, 11, 11, 16, 0), "paid", 4);
    // Dec 12: no events (zero-filled).
    // Dec 13: one sign-up at the last millisecond.
    event(db, "s5", Date.UTC(2026, 11, 13, 23, 59, 59, 999), "account_created", 5);
    // At `to` (exclusive) and before `from`: excluded.
    event(db, "s6", to, "account_created", 6);
    event(db, "s7", from - 1, "account_created", 7);
    // Totals: anonymous install and first requests.
    event(db, "install", from + 500, "install_finished", null);
    event(db, "first1", from + 600, "first_request", 1);
    event(db, "first2", Date.UTC(2026, 11, 11, 16, 0), "first_request", 4);

    const stats = liveRangeStats(sql, { from, to, bucket: "day" });
    assert.equal(stats.from, from);
    assert.equal(stats.to, to);
    assert.equal(stats.bucket, "day");
    assert.equal(stats.installs, 1);
    assert.equal(stats.signUps, 5);
    assert.equal(stats.firstRequests, 2);
    assert.equal(stats.paid, 2);
    assert.deepEqual(stats.buckets, [
      { at: Date.UTC(2026, 11, 10), day: "2026-12-10", signUps: 2, paid: 1 },
      { at: Date.UTC(2026, 11, 11), day: "2026-12-11", signUps: 2, paid: 1 },
      { at: Date.UTC(2026, 11, 12), day: "2026-12-12", signUps: 0, paid: 0 },
      { at: Date.UTC(2026, 11, 13), day: "2026-12-13", signUps: 1, paid: 0 },
    ]);
  });

  it("buckets weeks from Monday 00:00 UTC and agrees with weekStart", () => {
    const { db, sql } = freshDb();
    const sunday = Date.UTC(2026, 11, 13, 23, 59, 59, 999);
    const monday = Date.UTC(2026, 11, 14, 0, 0, 0, 0);
    assert.equal(weekStart(monday), monday);
    assert.equal(weekStart(sunday), Date.UTC(2026, 11, 7));
    assert.equal(weekStart(Date.UTC(1970, 0, 5)), Date.UTC(1970, 0, 5));
    event(db, "sun", sunday, "account_created", 1);
    event(db, "mon", monday, "account_created", 2);
    event(db, "mon-paid", monday + 1, "paid", 2);

    const from = Date.UTC(2026, 11, 7);
    const to = Date.UTC(2026, 11, 21);
    const stats = liveRangeStats(sql, { from, to, bucket: "week" });
    assert.equal(stats.bucket, "week");
    assert.deepEqual(stats.buckets, [
      { at: weekStart(sunday), day: "2026-12-07", signUps: 1, paid: 0 },
      { at: weekStart(monday), day: "2026-12-14", signUps: 1, paid: 1 },
    ]);
    assert.equal(stats.buckets[0]?.at, Date.UTC(2026, 11, 7));
    assert.equal(stats.buckets[1]?.at, Date.UTC(2026, 11, 14));
    assert.equal(bucketStart(sunday, "week"), weekStart(sunday));
    assert.equal(bucketStart(monday, "week"), weekStart(monday));
    assert.equal(bucketDay(monday), "2026-12-14");
  });

  it("matches a direct SQL group-by and respects the SGT day boundary", () => {
    const { db, sql } = freshDb();
    const from = Date.UTC(2026, 11, 10);
    const to = Date.UTC(2026, 11, 15);
    // Spread accounts and events over five UTC days.
    for (let d = 0; d < 5; d++) {
      const base = Date.UTC(2026, 11, 10 + d, 3);
      event(db, `signup-${d}-a`, base, "account_created", 100 + d);
      event(db, `signup-${d}-b`, base + 1_000, "account_created", 200 + d);
      if (d % 2 === 0) event(db, `paid-${d}`, base + 2_000, "paid", 100 + d);
      if (d === 2) event(db, `paid-${d}-b`, base + 3_000, "paid", 200 + d);
    }
    // Duplicate sign-up row for an account in the same day.
    event(db, "signup-dup", Date.UTC(2026, 11, 11, 4), "account_created", 100);
    // Excluded rows must not appear in either query.
    internal(db, 900);
    event(db, "internal", Date.UTC(2026, 11, 12, 4), "account_created", 900);

    const expected = db
      .prepare(
        `SELECT CAST(f.at / 86400000 AS INTEGER) * 86400000 AS at,
                COUNT(DISTINCT CASE WHEN f.event = 'account_created' THEN f.account END) AS signUps,
                COUNT(DISTINCT CASE WHEN f.event = 'paid' THEN f.account END) AS paid
           FROM funnel_events f
          WHERE f.at >= ? AND f.at < ?
            AND f.event IN ('account_created', 'paid')
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)
            AND (f.account IS NULL OR (
              NOT EXISTS (SELECT 1 FROM people pb WHERE pb.github_id = f.account AND pb.status = 'blocked')
              AND f.account NOT IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = f.account AND lower(p.login) IN (SELECT lower(value) FROM json_each(?)))
            ))
          GROUP BY 1
          ORDER BY 1`,
      )
      .all(from, to, "[]", "[]") as { at: number; signUps: number; paid: number }[];
    const expectedBuckets = expected.map((row) => ({
      at: row.at,
      day: new Date(row.at).toISOString().slice(0, 10),
      signUps: row.signUps,
      paid: row.paid,
    }));
    assert.equal(expectedBuckets.length, 5);
    assert.deepEqual(liveRangeStats(sql, { from, to, bucket: "day" }).buckets, expectedBuckets);

    // SGT day 2026-12-16 is [2026-12-15T16:00Z, 2026-12-16T16:00Z).
    const range = resolveLiveRange({ now: Date.UTC(2026, 11, 17, 12), from: "2026-12-16", to: "2026-12-16" });
    assert.equal(range.fromMs, Date.UTC(2026, 11, 15, 16));
    assert.equal(range.toExclusiveMs, Date.UTC(2026, 11, 16, 16));
    const { db: db2, sql: sql2 } = freshDb();
    event(db2, "before", Date.UTC(2026, 11, 15, 15, 59, 59, 999), "account_created", 1);
    event(db2, "start", Date.UTC(2026, 11, 15, 16, 0, 0, 0), "account_created", 2);
    event(db2, "end", Date.UTC(2026, 11, 16, 15, 59, 59, 999), "account_created", 3);
    event(db2, "after", Date.UTC(2026, 11, 16, 16, 0, 0, 0), "account_created", 4);
    const sgtStats = liveRangeStats(sql2, { from: range.fromMs, to: range.toExclusiveMs, bucket: "day" });
    assert.equal(sgtStats.signUps, 2);
    assert.deepEqual(sgtStats.buckets, [
      { at: Date.UTC(2026, 11, 15), day: "2026-12-15", signUps: 1, paid: 0 },
      { at: Date.UTC(2026, 11, 16), day: "2026-12-16", signUps: 1, paid: 0 },
    ]);
  });

  it("applies the funnel exclusions to totals and buckets, and honours a range on referrals", () => {
    const { db, sql } = freshDb();
    internal(db, 900);
    person(db, 902, "BadUser");
    person(db, 904, "blocked-user", "blocked");
    const from = Date.UTC(2026, 11, 10);
    const to = Date.UTC(2026, 11, 12);
    const at = Date.UTC(2026, 11, 10, 5);
    event(db, "internal-signup", at, "account_created", 900);
    event(db, "excluded-signup", at, "account_created", 901);
    event(db, "login-signup", at, "account_created", 902);
    event(db, "blocked-signup", at, "account_created", 904);
    event(db, "admin-signup", at, "account_created", 905);
    event(db, "kept-signup", at, "account_created", 903);
    event(db, "kept-paid", at, "paid", 903);
    event(db, "internal-paid", at, "paid", 900);
    event(db, "anonymous-install", at, "install_finished", null);
    event(db, "kept-first", at, "first_request", 903);

    const stats = liveRangeStats(sql, {
      from,
      to,
      bucket: "day",
      excludeAccounts: [901, 905],
      excludeLogins: ["baduser"],
    });
    assert.equal(stats.installs, 1);
    assert.equal(stats.signUps, 1);
    assert.equal(stats.firstRequests, 1);
    assert.equal(stats.paid, 1);
    assert.deepEqual(stats.buckets, [
      { at: Date.UTC(2026, 11, 10), day: "2026-12-10", signUps: 1, paid: 1 },
      { at: Date.UTC(2026, 11, 11), day: "2026-12-11", signUps: 0, paid: 0 },
    ]);

    // Range-limited referrals: an old referral outside `from` is excluded, one inside is included.
    referral(db, 1, "alpha", "ok", NOW - 10 * DAY);
    referral(db, 2, "alpha", "ok", NOW - DAY);
    const refs = liveReferralStats(sql, { now: NOW, from: NOW - 5 * DAY, to: NOW });
    assert.equal(refs.from, NOW - 5 * DAY);
    assert.equal(refs.to, NOW);
    assert.equal(refs.signUps, 1);
    assert.equal(refs.linksUsed, 1);
    assert.deepEqual(refs.codes, [{ code: "alpha", signUps: 1, paid: 0 }]);
  });
});

describe("live-stats: retention activity", () => {
  const BASE = Date.UTC(2026, 0, 1);
  const BASE_DAY = Math.floor(BASE / DAY);

  it("keeps trailing WAU/MAU windows unclipped at the range edges", () => {
    const { db, sql } = freshDb();
    daily(db, BASE_DAY, 1);
    const stats = liveActivityStats(sql, { from: BASE, to: BASE + 32 * DAY });
    assert.equal(stats.historyStart, "2026-01-01");
    assert.equal(stats.points.length, 32);
    const at = (offset: number) => stats.points[offset];
    assert.deepEqual(at(0), { at: BASE, day: "2026-01-01", dau: 1, wau: 1, mau: 1 });
    assert.deepEqual(at(1), { at: BASE + DAY, day: "2026-01-02", dau: 0, wau: 1, mau: 1 });
    assert.deepEqual(at(6), { at: BASE + 6 * DAY, day: "2026-01-07", dau: 0, wau: 1, mau: 1 });
    assert.deepEqual(at(7), { at: BASE + 7 * DAY, day: "2026-01-08", dau: 0, wau: 0, mau: 1 });
    assert.deepEqual(at(8), { at: BASE + 8 * DAY, day: "2026-01-09", dau: 0, wau: 0, mau: 1 });
    assert.deepEqual(at(29), { at: BASE + 29 * DAY, day: "2026-01-30", dau: 0, wau: 0, mau: 1 });
    assert.deepEqual(at(30), { at: BASE + 30 * DAY, day: "2026-01-31", dau: 0, wau: 0, mau: 0 });
    assert.deepEqual(at(31), { at: BASE + 31 * DAY, day: "2026-02-01", dau: 0, wau: 0, mau: 0 });
  });

  it("counts activity before from in the first day's trailing windows", () => {
    const { db, sql } = freshDb();
    daily(db, BASE_DAY - 3, 2);
    daily(db, BASE_DAY - 10, 3);
    const stats = liveActivityStats(sql, { from: BASE, to: BASE + 28 * DAY });
    assert.equal(stats.historyStart, "2025-12-22");
    assert.equal(stats.points.length, 28);
    const at = (offset: number) => stats.points[offset];
    assert.deepEqual(at(0), { at: BASE, day: "2026-01-01", dau: 0, wau: 1, mau: 2 });
    assert.deepEqual(at(4), { at: BASE + 4 * DAY, day: "2026-01-05", dau: 0, wau: 0, mau: 2 });
    assert.deepEqual(at(20), { at: BASE + 20 * DAY, day: "2026-01-21", dau: 0, wau: 0, mau: 1 });
    assert.deepEqual(at(27), { at: BASE + 27 * DAY, day: "2026-01-28", dau: 0, wau: 0, mau: 0 });
  });

  it("counts distinct accounts and ignores errors-only rows", () => {
    const { db, sql } = freshDb();
    daily(db, BASE_DAY, 1);
    daily(db, BASE_DAY + 2, 1);
    daily(db, BASE_DAY, 2, { requests: 2, errors: 2 });
    daily(db, BASE_DAY + 2, 3, { requests: 2, errors: 1 });
    daily(db, BASE_DAY, 4, { requests: 0, errors: 0 });
    const stats = liveActivityStats(sql, { from: BASE, to: BASE + 3 * DAY });
    assert.deepEqual(stats.points, [
      { at: BASE, day: "2026-01-01", dau: 1, wau: 1, mau: 1 },
      { at: BASE + DAY, day: "2026-01-02", dau: 0, wau: 1, mau: 1 },
      { at: BASE + 2 * DAY, day: "2026-01-03", dau: 2, wau: 2, mau: 2 },
    ]);
  });

  it("applies the person_daily exclusions to activity and historyStart", () => {
    const { db, sql } = freshDb();
    internal(db, 11);
    person(db, 12, "blocked-user", "blocked");
    person(db, 14, "BadUser");
    // Excluded activity earlier than the kept activity must not move historyStart.
    daily(db, BASE_DAY - 5, 10, { isAdmin: 1 });
    daily(db, BASE_DAY - 5, 11);
    daily(db, BASE_DAY - 5, 12);
    daily(db, BASE_DAY - 5, 13);
    daily(db, BASE_DAY - 5, 14);
    daily(db, BASE_DAY, 15);
    daily(db, BASE_DAY, 16); // no people row: not blocked, not login-excluded
    const stats = liveActivityStats(sql, {
      from: BASE,
      to: BASE + 2 * DAY,
      excludeAccounts: [13],
      excludeLogins: ["baduser"],
    });
    assert.equal(stats.historyStart, "2026-01-01");
    assert.deepEqual(stats.points, [
      { at: BASE, day: "2026-01-01", dau: 2, wau: 2, mau: 2 },
      { at: BASE + DAY, day: "2026-01-02", dau: 0, wau: 2, mau: 2 },
    ]);
  });

  it("starts points at historyStart and returns null/empty with no activity", () => {
    const empty = freshDb();
    const emptyStats = liveActivityStats(empty.sql, { from: BASE, to: BASE + 5 * DAY });
    assert.equal(emptyStats.historyStart, null);
    assert.deepEqual(emptyStats.points, []);

    const { db, sql } = freshDb();
    daily(db, BASE_DAY, 1, { requests: 1, errors: 1 }); // errors-only: no history
    daily(db, BASE_DAY + 5, 2);
    const stats = liveActivityStats(sql, { from: BASE, to: BASE + 10 * DAY });
    assert.equal(stats.historyStart, "2026-01-06");
    assert.equal(stats.points.length, 5);
    assert.deepEqual(stats.points[0], { at: BASE + 5 * DAY, day: "2026-01-06", dau: 1, wau: 1, mau: 1 });
    assert.deepEqual(stats.points[4], { at: BASE + 9 * DAY, day: "2026-01-10", dau: 0, wau: 1, mau: 1 });
  });

  it("matches direct SQL for every DAU/WAU/MAU point", () => {
    const { db, sql } = freshDb();
    internal(db, 50);
    person(db, 51, "blocked-user", "blocked");
    person(db, 52, "BadUser");
    const excludeAccounts = [53];
    const excludeLogins = ["baduser"];
    daily(db, BASE_DAY, 1);
    daily(db, BASE_DAY + 1, 1);
    daily(db, BASE_DAY + 2, 2);
    daily(db, BASE_DAY + 2, 3, { requests: 3, errors: 1 });
    daily(db, BASE_DAY + 3, 4, { requests: 2, errors: 2 });
    daily(db, BASE_DAY + 4, 1);
    daily(db, BASE_DAY + 4, 2);
    daily(db, BASE_DAY + 5, 3);
    daily(db, BASE_DAY + 6, 4);
    daily(db, BASE_DAY + 7, 1);
    daily(db, BASE_DAY + 8, 2);
    daily(db, BASE_DAY + 9, 3);
    daily(db, BASE_DAY, 50);
    daily(db, BASE_DAY + 1, 51);
    daily(db, BASE_DAY + 2, 52);
    daily(db, BASE_DAY + 3, 53);
    daily(db, BASE_DAY + 4, 54, { isAdmin: 1 });
    const from = BASE;
    const to = BASE + 10 * DAY;
    const stats = liveActivityStats(sql, { from, to, excludeAccounts, excludeLogins });
    const direct = (lo: number, hi: number) =>
      (
        db
          .prepare(
            `SELECT COUNT(DISTINCT d.github_id) AS n
               FROM person_daily d
              WHERE d.day BETWEEN ? AND ?
                AND d.requests > d.errors
                AND d.is_admin = 0
                AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = d.github_id)
                AND NOT EXISTS (SELECT 1 FROM people pb WHERE pb.github_id = d.github_id AND pb.status = 'blocked')
                AND d.github_id NOT IN (SELECT value FROM json_each(?))
                AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = d.github_id AND lower(p.login) IN (SELECT lower(value) FROM json_each(?)))`,
          )
          .get(lo, hi, JSON.stringify(excludeAccounts), JSON.stringify(excludeLogins)) as { n: number }
      ).n;
    const history = db
      .prepare(
        `SELECT MIN(d.day) AS day FROM person_daily d
          WHERE d.requests > d.errors AND d.is_admin = 0
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = d.github_id)
            AND NOT EXISTS (SELECT 1 FROM people pb WHERE pb.github_id = d.github_id AND pb.status = 'blocked')
            AND d.github_id NOT IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = d.github_id AND lower(p.login) IN (SELECT lower(value) FROM json_each(?)))`,
      )
      .get(JSON.stringify(excludeAccounts), JSON.stringify(excludeLogins)) as { day: number };
    assert.equal(stats.historyStart, new Date(history.day * DAY).toISOString().slice(0, 10));
    assert.equal(stats.points.length, 10);
    for (let i = 0; i < 10; i++) {
      const day = BASE_DAY + i;
      assert.deepEqual(stats.points[i], {
        at: day * DAY,
        day: new Date(day * DAY).toISOString().slice(0, 10),
        dau: direct(day, day),
        wau: direct(day - 6, day),
        mau: direct(day - 29, day),
      });
    }
  });
});

describe("live-stats: weekly cohort retention", () => {
  const W = Date.UTC(2026, 10, 30); // Monday 2026-11-30
  const W1 = W + 7 * DAY;
  const W2 = W + 14 * DAY;
  const dayOf = (ms: number) => Math.floor(ms / DAY);

  it("computes cohort sizes, active counts and retention with partial weeks null", () => {
    const { db, sql } = freshDb();
    // Cohort W: 1,2,3,4 kept; 20 blocked, 21 internal, 22 excluded account, 23 excluded login;
    // 24 kept but only admin activity (counts in size, not active).
    person(db, 1, "a1", "active", W + 1_000);
    person(db, 2, "a2", "active", W + 2 * DAY);
    person(db, 3, "a3", "active", W + 3 * DAY);
    person(db, 4, "a4", "active", W + 4 * DAY);
    person(db, 20, "blocked-user", "blocked", W + 1_000);
    person(db, 21, "internal-user", "active", W + 1_000);
    internal(db, 21);
    person(db, 22, "excluded-user", "active", W + 1_000);
    person(db, 23, "BadUser", "active", W + 1_000);
    person(db, 24, "admin-user", "active", W + 1_000);
    // Cohort W+1: 5,6,8 kept.
    person(db, 5, "a5", "active", W1 + 1_000);
    person(db, 6, "a6", "active", W1 + 2 * DAY);
    person(db, 8, "a8", "active", W1 + 3 * DAY);
    // Cohort W+2 (current partial week): 7.
    person(db, 7, "a7", "active", W2 + 1_000);
    // Outside [from, to): before from and at to.
    person(db, 9, "a9", "active", W - DAY);
    person(db, 10, "a10", "active", W + 21 * DAY);

    // Cohort W activity: week 0: 1 (day W), 2 (W+2); week 1: 1 (W+7), 3 (W+10); week 2: 1 (W+14), 4 (W+15).
    daily(db, dayOf(W), 1);
    daily(db, dayOf(W + 2 * DAY), 2);
    daily(db, dayOf(W + 7 * DAY), 1);
    daily(db, dayOf(W + 10 * DAY), 3);
    daily(db, dayOf(W + 14 * DAY), 1);
    daily(db, dayOf(W + 15 * DAY), 4);
    // Excluded activity in week 0 must not count.
    daily(db, dayOf(W), 20);
    daily(db, dayOf(W), 21);
    daily(db, dayOf(W), 22);
    daily(db, dayOf(W), 23);
    daily(db, dayOf(W), 24, { isAdmin: 1 });
    // Cohort W+1 activity: week 0: 5 (W1+1); week 1: 6 (W1+8 = W+15).
    daily(db, dayOf(W1 + DAY), 5);
    daily(db, dayOf(W1 + 8 * DAY), 6);
    // Cohort W+2 activity: week 0: 7 (W2).
    daily(db, dayOf(W2), 7);

    const stats = liveCohortStats(sql, {
      from: W,
      to: W + 21 * DAY,
      now: NOW,
      excludeAccounts: [22],
      excludeLogins: ["baduser"],
    });
    assert.equal(stats.from, W);
    assert.equal(stats.to, W + 21 * DAY);
    assert.equal(stats.weeks, 2);
    assert.deepEqual(stats.cohorts, [
      { week: "2026-11-30", at: W, size: 5, active: [2, 2], retention: [40, 40] },
      { week: "2026-12-07", at: W1, size: 3, active: [1, null], retention: [33.3, null] },
      { week: "2026-12-14", at: W2, size: 1, active: [null, null], retention: [null, null] },
    ]);
  });

  it("matches direct SQL cohort sizes and active counts, including zero-activity weeks", () => {
    const { db, sql } = freshDb();
    person(db, 1, "a1", "active", W + 1_000);
    person(db, 2, "a2", "active", W + 2 * DAY);
    person(db, 3, "a3", "active", W1 + 1_000);
    person(db, 4, "a4", "active", W1 + 2 * DAY);
    daily(db, dayOf(W), 1);
    daily(db, dayOf(W + 8 * DAY), 1);
    daily(db, dayOf(W + 9 * DAY), 2);
    daily(db, dayOf(W1), 3);
    // Account 4 has no activity: completed week 0 is 0, not null.
    const from = W;
    const to = W + 14 * DAY;
    const stats = liveCohortStats(sql, { from, to, now: NOW });
    assert.equal(stats.weeks, 2);
    assert.deepEqual(stats.cohorts, [
      { week: "2026-11-30", at: W, size: 2, active: [1, 2], retention: [50, 100] },
      { week: "2026-12-07", at: W1, size: 2, active: [1, null], retention: [50, null] },
    ]);

    const weekExpr = `CAST((p.admitted_at - 4 * ${DAY}) / ${7 * DAY} AS INTEGER) * ${7 * DAY} + 4 * ${DAY}`;
    const directSizes = db
      .prepare(
        `SELECT ${weekExpr} AS week, COUNT(DISTINCT p.github_id) AS size
           FROM people p
          WHERE ${weekExpr} >= ? AND ${weekExpr} < ? AND p.status != 'blocked'
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
            AND p.github_id NOT IN (SELECT value FROM json_each(?))
            AND lower(p.login) NOT IN (SELECT lower(value) FROM json_each(?))
          GROUP BY ${weekExpr} ORDER BY week`,
      )
      .all(from, to, "[]", "[]") as { week: number; size: number }[];
    const directActive = db
      .prepare(
        `WITH members AS (
           SELECT p.github_id AS github_id, ${weekExpr} AS week
             FROM people p
            WHERE ${weekExpr} >= ? AND ${weekExpr} < ? AND p.status != 'blocked'
              AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
              AND p.github_id NOT IN (SELECT value FROM json_each(?))
              AND lower(p.login) NOT IN (SELECT lower(value) FROM json_each(?))
         ),
         active AS (
           SELECT DISTINCT d.github_id AS github_id, d.day AS day
             FROM person_daily d
            WHERE d.requests > d.errors AND d.is_admin = 0
              AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = d.github_id)
              AND NOT EXISTS (SELECT 1 FROM people pb WHERE pb.github_id = d.github_id AND pb.status = 'blocked')
              AND d.github_id NOT IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = d.github_id AND lower(p.login) IN (SELECT lower(value) FROM json_each(?)))
         )
         SELECT m.week AS week, CAST((a.day - CAST(m.week / ${DAY} AS INTEGER)) / 7 AS INTEGER) AS k,
                COUNT(DISTINCT m.github_id) AS active
           FROM members m JOIN active a ON a.github_id = m.github_id
          WHERE a.day >= CAST(m.week / ${DAY} AS INTEGER)
          GROUP BY m.week, k`,
      )
      .all(from, to, "[]", "[]", "[]", "[]") as { week: number; k: number; active: number }[];
    assert.deepEqual(
      stats.cohorts.map((c) => ({ week: c.at, size: c.size })),
      directSizes.map((row) => ({ week: row.week, size: row.size })),
    );
    for (const row of directActive) {
      const cohort = stats.cohorts.find((c) => c.at === row.week);
      assert.equal(cohort?.active[row.k], row.active);
    }
  });

  it("selects cohorts by sign-up week start, keeping boundary weeks whole and dropping stray earlier weeks", () => {
    const { db, sql } = freshDb();
    // Range like a SGT day range: from Thu 16:00 UTC (Fri 00:00 SGT) to Thu 16:00 UTC three weeks later.
    const from = W + 3 * DAY + 16 * 3_600_000; // 2026-12-03 16:00 UTC (still sign-up week W)
    const to = W1 + 3 * DAY + 16 * 3_600_000; // 2026-12-10 16:00 UTC (still sign-up week W1)
    // Week W is before the range's first week start: sign-ups at/after `from` in week W must not create a stray row.
    person(db, 101, "w-before", "active", W + 1_000);
    person(db, 102, "at-from", "active", from);
    // Sunday 16:00-24:00 UTC (Monday 00:00-08:00 SGT): admitted_at >= from but its week starts at W.
    person(db, 103, "sun-late", "active", W + 6 * DAY + 16.5 * 3_600_000);
    // Week W1 (Monday 2026-12-07 in [from, to)): the whole week counts, including Sunday 23:00 UTC after `to`.
    person(db, 104, "w1-monday", "active", W1);
    person(db, 105, "w1-sunday-late", "active", W1 + 6 * DAY + 23 * 3_600_000);
    // Week W2's Monday is at/after `to`: not a cohort.
    person(db, 106, "w2-after", "active", W2);

    // Activity for the boundary cohort: 104 active in week 0, 105 active in week 0.
    daily(db, dayOf(W1 + 2 * DAY), 104);
    daily(db, dayOf(W1 + 4 * DAY), 105);

    const stats = liveCohortStats(sql, { from, to, now: NOW });
    assert.equal(stats.cohorts.length, 1);
    assert.deepEqual(stats.cohorts, [{ week: "2026-12-07", at: W1, size: 2, active: [2], retention: [100] }]);
    assert.ok(stats.cohorts.every((row) => row.week !== "2026-11-30"), "no stray week before the range");
    assert.ok(stats.cohorts.every((row) => row.week !== "2026-12-14"), "no week starting at/after to");
    // Same SGT-style range with 00:00-SGT-to-UTC offset: the first cohort is the first whole Mon-Sun week.
    const sgtFrom = Date.UTC(2026, 10, 19, 16); // 2026-11-20 00:00 SGT
    const sgtTo = Date.UTC(2026, 11, 17, 16); // 2026-12-18 00:00 SGT
    const def = liveCohortStats(sql, { from: sgtFrom, to: sgtTo, now: NOW });
    assert.deepEqual(def.cohorts.map((row) => row.week), ["2026-11-30", "2026-12-07", "2026-12-14"]);
    assert.deepEqual(def.cohorts.map((row) => row.size), [3, 2, 1]);
  });

  it("returns empty cohorts and zero weeks on an empty database", () => {
    const { sql } = freshDb();
    const stats = liveCohortStats(sql, { from: W, to: W + 14 * DAY, now: NOW });
    assert.deepEqual(stats, { from: W, to: W + 14 * DAY, weeks: 0, cohorts: [] });
  });
});
