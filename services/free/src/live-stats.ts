/**
 * ENG-720: the live business dashboard's read-only counts.
 *
 * Two reads over the Directory's SQLite: the funnel for today, the last 7 days and the last 28
 * days (installs, sign-ups, first requests, paid), and the referral links used in the last 28
 * days (outcomes and the top codes by sign-ups). Counts only: no login, GitHub id or email is
 * returned. Internal service accounts, admin ids and explicit exclusions drop out on read, the
 * same way funnelReport and campaignReadout leave them out.
 */
import { DAY_MS } from "./week.js";

export interface LiveSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export interface LiveExclusions {
  /** Account numbers to leave out (admin ids and explicit acct_ ids). */
  excludeAccounts?: readonly number[];
  /** Logins to leave out (compared lowercased). */
  excludeLogins?: readonly string[];
}

export interface LiveFunnelWindow {
  from: number;
  to: number;
  /** funnel_events install_finished rows (anonymous: account is usually null). */
  installs: number;
  /** Distinct accounts with account_created. */
  signUps: number;
  /** Distinct accounts with first_request. */
  firstRequests: number;
  /** Distinct accounts with paid. */
  paid: number;
}

export interface LiveFunnelStats {
  today: LiveFunnelWindow;
  last7d: LiveFunnelWindow;
  last28d: LiveFunnelWindow;
}

/** The account rules shared by both reads: internal accounts, blocked, explicit ids and excluded logins. */
const FUNNEL_EXCLUSION = `NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)
  AND (f.account IS NULL OR (
    NOT EXISTS (SELECT 1 FROM people pb WHERE pb.github_id = f.account AND pb.status = 'blocked')
    AND f.account NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = f.account AND lower(p.login) IN (SELECT lower(value) FROM json_each(?)))
  ))`;

function funnelWindow(sql: LiveSql, from: number, to: number, excludeAccounts: string, excludeLogins: string): LiveFunnelWindow {
  const row = sql
    .exec<{ installs: number; signUps: number; firstRequests: number; paid: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN f.event = 'install_finished' THEN 1 ELSE 0 END), 0) AS installs,
         COUNT(DISTINCT CASE WHEN f.event = 'account_created' THEN f.account END) AS signUps,
         COUNT(DISTINCT CASE WHEN f.event = 'first_request' THEN f.account END) AS firstRequests,
         COUNT(DISTINCT CASE WHEN f.event = 'paid' THEN f.account END) AS paid
       FROM funnel_events f
       WHERE f.at >= ? AND f.at <= ?
         AND f.event IN ('install_finished', 'account_created', 'first_request', 'paid')
         AND ${FUNNEL_EXCLUSION}`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
    )
    .toArray()[0];
  return {
    from,
    to,
    installs: row?.installs ?? 0,
    signUps: row?.signUps ?? 0,
    firstRequests: row?.firstRequests ?? 0,
    paid: row?.paid ?? 0,
  };
}

/** Funnel counts for today (UTC), the last 7 days and the last 28 days, ending at `now`. */
export function liveFunnelStats(sql: LiveSql, input: { now: number } & LiveExclusions): LiveFunnelStats {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const now = input.now;
  const todayFrom = Math.floor(now / DAY_MS) * DAY_MS;
  return {
    today: funnelWindow(sql, todayFrom, now, excludeAccounts, excludeLogins),
    last7d: funnelWindow(sql, now - 7 * DAY_MS, now, excludeAccounts, excludeLogins),
    last28d: funnelWindow(sql, now - 28 * DAY_MS, now, excludeAccounts, excludeLogins),
  };
}

export interface LiveReferralCode {
  code: string;
  signUps: number;
  paid: number;
}

export interface LiveReferrals {
  from: number;
  to: number;
  linksUsed: number;
  signUps: number;
  paidSignUps: number;
  outcomes: { ok: number; self: number; unknownCode: number; sameNetwork: number; other: number };
  /** Top 25 codes by signUps desc, then paid desc, then code asc. */
  codes: LiveReferralCode[];
  /** Distinct codes in the window that are not listed in `codes` (0 when all fit). */
  moreCodes: number;
}

/** A referral row survives unless its referred person is blocked, internal or excluded. */
const REFERRAL_EXCLUSION = `(p.github_id IS NULL OR (
  p.status != 'blocked'
  AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
  AND p.github_id NOT IN (SELECT value FROM json_each(?))
  AND lower(p.login) NOT IN (SELECT lower(value) FROM json_each(?))
))`;

/** Referral links used in [now - 28 days, now): outcomes and the top 25 codes by sign-ups. */
export function liveReferralStats(sql: LiveSql, input: { now: number } & LiveExclusions): LiveReferrals {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const to = input.now;
  const from = to - 28 * DAY_MS;

  const outcomes = { ok: 0, self: 0, unknownCode: 0, sameNetwork: 0, other: 0 };
  for (const row of sql
    .exec<{ outcome: string; n: number }>(
      `SELECT r.outcome AS outcome, COUNT(*) AS n
         FROM referrals r
         LEFT JOIN people p ON p.github_id = r.referred_id
        WHERE r.at >= ? AND r.at < ? AND ${REFERRAL_EXCLUSION}
        GROUP BY r.outcome`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
    )
    .toArray()) {
    if (row.outcome === "ok") outcomes.ok += row.n;
    else if (row.outcome === "self") outcomes.self += row.n;
    else if (row.outcome === "unknown_code") outcomes.unknownCode += row.n;
    else if (row.outcome === "same_network") outcomes.sameNetwork += row.n;
    else outcomes.other += row.n;
  }
  const linksUsed = outcomes.ok + outcomes.self + outcomes.unknownCode + outcomes.sameNetwork + outcomes.other;

  const allCodes = sql
    .exec<LiveReferralCode>(
      `SELECT r.code AS code, COUNT(*) AS signUps,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM payments pay WHERE pay.github_id = r.referred_id AND pay.amount_cents > 0) THEN 1 ELSE 0 END) AS paid
         FROM referrals r
         LEFT JOIN people p ON p.github_id = r.referred_id
        WHERE r.at >= ? AND r.at < ? AND r.outcome = 'ok' AND ${REFERRAL_EXCLUSION}
        GROUP BY r.code
        ORDER BY signUps DESC, paid DESC, r.code ASC`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
    )
    .toArray();
  const codes = allCodes.slice(0, 25).map((row) => ({ code: row.code, signUps: row.signUps, paid: row.paid }));
  return {
    from,
    to,
    linksUsed,
    signUps: outcomes.ok,
    paidSignUps: allCodes.reduce((sum, row) => sum + row.paid, 0),
    outcomes,
    codes,
    moreCodes: allCodes.length - codes.length,
  };
}
