import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { liveFunnelStats, liveReferralStats, type LiveSql } from "../src/live-stats.js";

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

function person(db: DatabaseSync, id: number, login: string, status = "active"): void {
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, 'web')").run(id, login, status, NOW - 30 * DAY);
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
