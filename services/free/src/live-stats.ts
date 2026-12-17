/**
 * ENG-720: the live business dashboard's read-only counts.
 *
 * Two reads over the Directory's SQLite: the funnel for today, the last 7 days and the last 28
 * days (installs, sign-ups, first requests, paid), and the referral links used in the last 28
 * days (outcomes and the top codes by sign-ups). Counts only: no login, GitHub id or email is
 * returned. Internal service accounts, admin ids and explicit exclusions drop out on read, the
 * same way funnelReport and campaignReadout leave them out.
 */
import { DAY_MS, WEEK_MS, weekStart } from "./week.js";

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

/** Referral links used in [from, to), defaulting to [now - 28 days, now): outcomes and the top 25 codes by sign-ups. */
export function liveReferralStats(sql: LiveSql, input: { now: number; from?: number; to?: number } & LiveExclusions): LiveReferrals {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const to = input.to ?? input.now;
  const from = input.from ?? to - 28 * DAY_MS;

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

/** ENG-737: SGT (UTC+8, no DST) calendar-day range parsing and range bucketing. */
export const SGT_OFFSET_MS = 8 * 3_600_000;
/** The longest custom From/To range accepted, inclusive of both end days. */
export const MAX_CUSTOM_RANGE_DAYS = 366;

export type LiveRangePreset = "7d" | "28d" | "90d" | "all" | "custom";
export type LiveBucket = "day" | "week";
export type LiveTab = "acquisition" | "retention" | "monetization" | "token-burn" | "cache";

export interface LiveRange {
  preset: LiveRangePreset;
  /** SGT calendar day YYYY-MM-DD, inclusive. */
  fromDay: string;
  /** SGT calendar day YYYY-MM-DD, inclusive. */
  toDay: string;
  /** Epoch ms of 00:00 SGT on fromDay (inclusive). */
  fromMs: number;
  /** Epoch ms of 00:00 SGT on the day after toDay (exclusive). */
  toExclusiveMs: number;
  /** Set when the URL had invalid range parameters and the default 28d window was used instead. */
  warning?: string;
}

function parseDayParts(day: string): { y: number; m: number; d: number } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  // Reject days whose exclusive end (the next day) rolls past year 9999.
  if (new Date(Date.UTC(y, m - 1, d + 1)).getUTCFullYear() > 9999) return undefined;
  return { y, m, d };
}

/** YYYY-MM-DD of ms in UTC+8 (SGT). */
export function sgtDay(ms: number): string {
  return new Date(ms + SGT_OFFSET_MS).toISOString().slice(0, 10);
}

/** Epoch ms of 00:00 SGT (UTC+8) on that calendar day. */
export function sgtDayStartMs(day: string): number {
  const parts = parseDayParts(day);
  if (!parts) throw new Error(`Invalid day: ${day}`);
  return Date.UTC(parts.y, parts.m - 1, parts.d) - SGT_OFFSET_MS;
}

/** Trims and validates a YYYY-MM-DD calendar day; returns the canonical day or undefined. */
export function parseDayParam(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const parts = parseDayParts(trimmed);
  if (!parts) return undefined;
  return `${String(parts.y).padStart(4, "0")}-${String(parts.m).padStart(2, "0")}-${String(parts.d).padStart(2, "0")}`;
}

/** Calendar-day arithmetic on a YYYY-MM-DD string. */
export function addDays(day: string, delta: number): string {
  const parts = parseDayParts(day);
  if (!parts) throw new Error(`Invalid day: ${day}`);
  return new Date(Date.UTC(parts.y, parts.m - 1, parts.d + delta)).toISOString().slice(0, 10);
}

export function resolveLiveRange(input: {
  from?: string | null;
  to?: string | null;
  range?: string | null;
  now: number;
  earliest?: number | null;
}): LiveRange {
  const today = sgtDay(input.now);
  const defaultFrom = addDays(today, -27);
  const build = (preset: LiveRangePreset, fromDay: string, toDay: string, warning?: string): LiveRange => ({
    preset,
    fromDay,
    toDay,
    fromMs: sgtDayStartMs(fromDay),
    toExclusiveMs: sgtDayStartMs(addDays(toDay, 1)),
    ...(warning ? { warning } : {}),
  });

  const hasFrom = typeof input.from === "string" && input.from.length > 0;
  const hasTo = typeof input.to === "string" && input.to.length > 0;
  if (hasFrom || hasTo) {
    const from = parseDayParam(input.from);
    const to = parseDayParam(input.to);
    if (from && to) {
      if (from > to) return build("28d", defaultFrom, today, "From is after To, showing the last 28 days.");
      const days = Math.round((sgtDayStartMs(addDays(to, 1)) - sgtDayStartMs(from)) / DAY_MS);
      if (days > MAX_CUSTOM_RANGE_DAYS) return build("28d", defaultFrom, today, `Ranges are limited to ${MAX_CUSTOM_RANGE_DAYS} days, showing the last 28 days.`);
      return build("custom", from, to);
    }
    return build("28d", defaultFrom, today, "Enter both dates as YYYY-MM-DD, showing the last 28 days.");
  }

  if (input.range === "7d") return build("7d", addDays(today, -6), today);
  if (input.range === "28d") return build("28d", defaultFrom, today);
  if (input.range === "90d") return build("90d", addDays(today, -89), today);
  if (input.range === "all") {
    const earliestDay = input.earliest != null ? sgtDay(input.earliest) : today;
    const fromDay = earliestDay > today ? today : earliestDay;
    return build("all", fromDay, today);
  }
  return build("28d", defaultFrom, today);
}

export function parseLiveBucket(raw: string | null | undefined): LiveBucket {
  return raw === "week" ? "week" : "day";
}

export function parseLiveTab(raw: string | null | undefined): LiveTab {
  if (raw === "retention" || raw === "monetization" || raw === "token-burn" || raw === "cache") return raw;
  return "acquisition";
}

/** UTC bucket start: 00:00 UTC for a day bucket, Monday 00:00 UTC for a week bucket. */
export function bucketStart(ms: number, bucket: LiveBucket): number {
  return bucket === "week" ? weekStart(ms) : Math.floor(ms / DAY_MS) * DAY_MS;
}

/** YYYY-MM-DD of the UTC bucket start day. */
export function bucketDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export interface LiveRangeBucket {
  /** UTC bucket start epoch ms: 00:00 UTC for a day bucket, Monday 00:00 UTC for a week bucket. */
  at: number;
  /** YYYY-MM-DD of the UTC bucket start day. */
  day: string;
  signUps: number;
  paid: number;
}

export interface LiveRangeStats {
  from: number;
  to: number;
  bucket: LiveBucket;
  installs: number;
  signUps: number;
  firstRequests: number;
  paid: number;
  buckets: LiveRangeBucket[];
}

/** Funnel totals and per-bucket sign-ups/paid for the half-open window [from, to). */
export function liveRangeStats(
  sql: LiveSql,
  input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions,
): LiveRangeStats {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const { from, to, bucket } = input;

  const totals = sql
    .exec<{ installs: number; signUps: number; firstRequests: number; paid: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN f.event = 'install_finished' THEN 1 ELSE 0 END), 0) AS installs,
         COUNT(DISTINCT CASE WHEN f.event = 'account_created' THEN f.account END) AS signUps,
         COUNT(DISTINCT CASE WHEN f.event = 'first_request' THEN f.account END) AS firstRequests,
         COUNT(DISTINCT CASE WHEN f.event = 'paid' THEN f.account END) AS paid
       FROM funnel_events f
       WHERE f.at >= ? AND f.at < ?
         AND f.event IN ('install_finished', 'account_created', 'first_request', 'paid')
         AND ${FUNNEL_EXCLUSION}`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
    )
    .toArray()[0];

  const bucketExpr =
    bucket === "week"
      ? `CAST((f.at - 4 * ${DAY_MS}) / ${WEEK_MS} AS INTEGER) * ${WEEK_MS} + 4 * ${DAY_MS}`
      : `CAST(f.at / ${DAY_MS} AS INTEGER) * ${DAY_MS}`;

  const rows = sql
    .exec<{ at: number; signUps: number; paid: number }>(
      `SELECT ${bucketExpr} AS at,
              COUNT(DISTINCT CASE WHEN f.event = 'account_created' THEN f.account END) AS signUps,
              COUNT(DISTINCT CASE WHEN f.event = 'paid' THEN f.account END) AS paid
         FROM funnel_events f
        WHERE f.at >= ? AND f.at < ?
          AND f.event IN ('account_created', 'paid')
          AND ${FUNNEL_EXCLUSION}
        GROUP BY ${bucketExpr}`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
    )
    .toArray();

  const byAt = new Map<number, { signUps: number; paid: number }>();
  for (const row of rows) byAt.set(row.at, { signUps: row.signUps, paid: row.paid });

  const buckets: LiveRangeBucket[] = [];
  if (to > from) {
    const step = bucket === "week" ? WEEK_MS : DAY_MS;
    const last = bucketStart(to - 1, bucket);
    for (let at = bucketStart(from, bucket); at <= last; at += step) {
      const counts = byAt.get(at);
      buckets.push({ at, day: bucketDay(at), signUps: counts?.signUps ?? 0, paid: counts?.paid ?? 0 });
    }
  }

  return {
    from,
    to,
    bucket,
    installs: totals?.installs ?? 0,
    signUps: totals?.signUps ?? 0,
    firstRequests: totals?.firstRequests ?? 0,
    paid: totals?.paid ?? 0,
    buckets,
  };
}
