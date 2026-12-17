/**
 * ENG-720: the live business dashboard's read-only counts.
 *
 * Two reads over the Directory's SQLite: the funnel for today, the last 7 days and the last 28
 * days (installs, sign-ups, first requests, paid), and the referral links used in the last 28
 * days (outcomes and the top codes by sign-ups). Counts only: no login, GitHub id or email is
 * returned. Internal service accounts, admin ids and explicit exclusions drop out on read, the
 * same way funnelReport and campaignReadout leave them out.
 */
import { cacheShare } from "./c1.js";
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

/** ENG-738: the person_daily exclusion rules shared by the Retention tab's reads. */
const PERSON_DAILY_EXCLUSION = `d.is_admin = 0
  AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = d.github_id)
  AND NOT EXISTS (SELECT 1 FROM people pb WHERE pb.github_id = d.github_id AND pb.status = 'blocked')
  AND d.github_id NOT IN (SELECT value FROM json_each(?))
  AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = d.github_id AND lower(p.login) IN (SELECT lower(value) FROM json_each(?)))`;

/** ENG-739: burn_daily rows use the same exclusion rules as person_daily (alias d). */
const BURN_DAILY_EXCLUSION = PERSON_DAILY_EXCLUSION;

export interface LiveActivityPoint {
  /** UTC day start epoch ms. */
  at: number;
  /** YYYY-MM-DD (UTC). */
  day: string;
  /** Distinct counted accounts active that day. */
  dau: number;
  /** Distinct counted accounts active on any day in [day-6 days, day] inclusive (trailing 7 days). */
  wau: number;
  /** Distinct counted accounts active on any day in [day-29 days, day] inclusive (trailing 30 days). */
  mau: number;
}

export interface LiveActivityStats {
  from: number;
  to: number;
  /** YYYY-MM-DD (UTC) of the earliest day with a counted active account in person_daily (all time), or null if none. */
  historyStart: string | null;
  /** Ascending UTC days covering the range [from, to), starting at historyStart when it is later than the first day. */
  points: LiveActivityPoint[];
}

/** ENG-738: DAU / WAU / MAU per UTC day over [from, to), with trailing windows not clipped by from. */
export function liveActivityStats(sql: LiveSql, input: { from: number; to: number } & LiveExclusions): LiveActivityStats {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const { from, to } = input;

  const historyRow = sql
    .exec<{ day: number | null }>(
      `SELECT MIN(d.day) AS day
         FROM person_daily d
        WHERE d.requests > d.errors
          AND ${PERSON_DAILY_EXCLUSION}`,
      excludeAccounts,
      excludeLogins,
    )
    .toArray()[0];
  const historyDay = historyRow?.day ?? null;
  const historyStart = historyDay === null ? null : bucketDay(historyDay * DAY_MS);

  const points: LiveActivityPoint[] = [];
  if (historyDay !== null && to > from) {
    const firstDay = Math.floor(from / DAY_MS);
    const lastDay = Math.floor((to - 1) / DAY_MS);
    const startDay = Math.max(firstDay, historyDay);
    if (startDay <= lastDay) {
      const rows = sql
        .exec<{ day: number; dau: number; wau: number; mau: number }>(
          `WITH RECURSIVE days(day) AS (
             SELECT ? UNION ALL SELECT day + 1 FROM days WHERE day < ?
           ),
           active AS (
             SELECT DISTINCT d.day AS day, d.github_id AS github_id
               FROM person_daily d
              WHERE d.day >= ? AND d.day <= ?
                AND d.requests > d.errors
                AND ${PERSON_DAILY_EXCLUSION}
           )
           SELECT days.day AS day,
                  (SELECT COUNT(DISTINCT a.github_id) FROM active a WHERE a.day = days.day) AS dau,
                  (SELECT COUNT(DISTINCT a.github_id) FROM active a WHERE a.day BETWEEN days.day - 6 AND days.day) AS wau,
                  (SELECT COUNT(DISTINCT a.github_id) FROM active a WHERE a.day BETWEEN days.day - 29 AND days.day) AS mau
             FROM days
            ORDER BY days.day`,
          startDay,
          lastDay,
          startDay - 29,
          lastDay,
          excludeAccounts,
          excludeLogins,
        )
        .toArray();
      for (const row of rows) {
        points.push({
          at: row.day * DAY_MS,
          day: bucketDay(row.day * DAY_MS),
          dau: row.dau,
          wau: row.wau,
          mau: row.mau,
        });
      }
    }
  }

  return { from, to, historyStart, points };
}

export interface LiveCohortRow {
  /** YYYY-MM-DD of the Monday 00:00 UTC start of the sign-up week. */
  week: string;
  /** Monday 00:00 UTC epoch ms (same as weekStart). */
  at: number;
  /** Distinct counted accounts admitted in that whole Mon–Sun UTC week (cohorts are selected by week start in [from, to)). */
  size: number;
  /** Index k = week k since sign-up (week 0 = the sign-up week itself). Length = LiveCohortStats.weeks. */
  active: Array<number | null>;
  /** active / size as a percentage rounded to 1 decimal; null when active is null. */
  retention: Array<number | null>;
}

export interface LiveCohortStats {
  from: number;
  to: number;
  /** Number of week columns: max over cohorts of completed weeks (0..), at least 1 when cohorts exist, 0 when none. */
  weeks: number;
  /** Ascending by week. */
  cohorts: LiveCohortRow[];
}

/** ENG-738: weekly sign-up cohort retention over [from, to), with partial weeks left null. Cohorts are selected by sign-up week start (Monday 00:00 UTC) in [from, to); each row counts its whole Mon–Sun UTC week. */
export function liveCohortStats(sql: LiveSql, input: { from: number; to: number; now: number } & LiveExclusions): LiveCohortStats {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const { from, to, now } = input;
  const weekExpr = `CAST((p.admitted_at - 4 * ${DAY_MS}) / ${WEEK_MS} AS INTEGER) * ${WEEK_MS} + 4 * ${DAY_MS}`;
  const cohortFilter = `${weekExpr} >= ? AND ${weekExpr} < ?
    AND p.status != 'blocked'
    AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
    AND p.github_id NOT IN (SELECT value FROM json_each(?))
    AND lower(p.login) NOT IN (SELECT lower(value) FROM json_each(?))`;

  const sizeRows = sql
    .exec<{ week: number; size: number }>(
      `SELECT ${weekExpr} AS week, COUNT(DISTINCT p.github_id) AS size
         FROM people p
        WHERE ${cohortFilter}
        GROUP BY ${weekExpr}
        ORDER BY week`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
    )
    .toArray();
  if (sizeRows.length === 0) return { from, to, weeks: 0, cohorts: [] };

  const completedByWeek = new Map<number, number>();
  let weeks = 1;
  for (const row of sizeRows) {
    const completed = Math.max(0, Math.floor((now - row.week) / WEEK_MS));
    completedByWeek.set(row.week, completed);
    if (completed > weeks) weeks = completed;
  }

  const firstWeek = sizeRows[0]?.week ?? 0;
  const lastWeek = sizeRows[sizeRows.length - 1]?.week ?? firstWeek;
  const minDay = Math.floor(firstWeek / DAY_MS);
  const maxDayExclusive = Math.floor(lastWeek / DAY_MS) + 7 * weeks;
  const activeRows = sql
    .exec<{ week: number; k: number; active: number }>(
      `WITH members AS (
         SELECT p.github_id AS github_id, ${weekExpr} AS week
           FROM people p
          WHERE ${cohortFilter}
       ),
       active AS (
         SELECT DISTINCT d.github_id AS github_id, d.day AS day
           FROM person_daily d
          WHERE d.day >= ? AND d.day < ?
            AND d.requests > d.errors
            AND ${PERSON_DAILY_EXCLUSION}
       )
       SELECT m.week AS week,
              CAST((a.day - CAST(m.week / ${DAY_MS} AS INTEGER)) / 7 AS INTEGER) AS k,
              COUNT(DISTINCT m.github_id) AS active
         FROM members m
         JOIN active a ON a.github_id = m.github_id
        WHERE a.day >= CAST(m.week / ${DAY_MS} AS INTEGER)
        GROUP BY m.week, k`,
      from,
      to,
      excludeAccounts,
      excludeLogins,
      minDay,
      maxDayExclusive,
      excludeAccounts,
      excludeLogins,
    )
    .toArray();
  const activeByWeek = new Map<number, Map<number, number>>();
  for (const row of activeRows) {
    let counts = activeByWeek.get(row.week);
    if (!counts) {
      counts = new Map();
      activeByWeek.set(row.week, counts);
    }
    counts.set(row.k, row.active);
  }

  const cohorts: LiveCohortRow[] = sizeRows.map((row) => {
    const completed = completedByWeek.get(row.week) ?? 0;
    const counts = activeByWeek.get(row.week);
    const active: Array<number | null> = [];
    const retention: Array<number | null> = [];
    for (let k = 0; k < weeks; k++) {
      if (k < completed) {
        const n = counts?.get(k) ?? 0;
        active.push(n);
        retention.push(row.size > 0 ? Math.round((n / row.size) * 1000) / 10 : 0);
      } else {
        active.push(null);
        retention.push(null);
      }
    }
    return { week: bucketDay(row.week), at: row.week, size: row.size, active, retention };
  });

  return { from, to, weeks, cohorts };
}

// ─── ENG-739: Token burn and Cache tabs ──────────────────────────────────────

export interface LiveBurnBucket {
  /** Bucket start epoch ms (UTC day start or Monday 00:00 UTC). */
  at: number;
  /** YYYY-MM-DD of the bucket start (UTC). */
  day: string;
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  /** prompt - cached. */
  freshTokens: number;
  /** prompt + completion (REAL tokens). */
  totalTokens: number;
}

export interface LiveBurnGroup {
  /** Model id, or provider/upstream id. */
  key: string;
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  freshTokens: number;
  totalTokens: number;
  /** Total real tokens per bucket, aligned with LiveBurnStats.buckets (zero-filled). */
  series: number[];
}

export interface LiveBurnStats {
  from: number;
  to: number;
  bucket: LiveBucket;
  /** YYYY-MM-DD (UTC) of the earliest burn_daily day with a counted row (all time), or null when none. */
  historyStart: string | null;
  totals: { requests: number; promptTokens: number; cachedTokens: number; completionTokens: number; freshTokens: number; totalTokens: number };
  buckets: LiveBurnBucket[];
  /** Sorted totalTokens desc, then key asc. */
  byModel: LiveBurnGroup[];
  /** Sorted totalTokens desc, then key asc. */
  byProvider: LiveBurnGroup[];
}

export interface LiveCacheTotals {
  promptTokens: number;
  cachedTokens: number;
  freshTokens: number;
  completionTokens: number;
  /** cached / prompt tokens, 0..1; null when promptTokens = 0 (cacheShare). */
  cacheShare: number | null;
}

export interface LiveCachePoint extends LiveCacheTotals {
  at: number;
  day: string;
}

export interface LiveCacheGroup extends LiveCacheTotals {
  key: string;
}

export interface LiveCacheStats {
  from: number;
  to: number;
  bucket: LiveBucket;
  historyStart: string | null;
  totals: LiveCacheTotals;
  buckets: LiveCachePoint[];
  /** Sorted promptTokens desc, then key asc. */
  byModel: LiveCacheGroup[];
  /** Sorted promptTokens desc, then key asc. */
  byProvider: LiveCacheGroup[];
}

interface BurnAggregate {
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
}

interface BurnRow extends BurnAggregate {
  bucket: number;
  model: string;
  provider: string;
}

interface BurnRange {
  historyStart: string | null;
  buckets: Array<{ at: number; day: string }>;
  rows: BurnRow[];
}

function zeroAggregate(): BurnAggregate {
  return { requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
}

function addAggregate(target: BurnAggregate, row: BurnAggregate): void {
  target.requests += row.requests;
  target.promptTokens += row.promptTokens;
  target.cachedTokens += row.cachedTokens;
  target.completionTokens += row.completionTokens;
}

/** The shared range, history, bucket and SQL aggregation for the Token burn and Cache reads. */
function burnRange(sql: LiveSql, input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions): BurnRange {
  const excludeAccounts = JSON.stringify(input.excludeAccounts ?? []);
  const excludeLogins = JSON.stringify(input.excludeLogins ?? []);
  const { from, to, bucket } = input;

  const historyRow = sql
    .exec<{ day: number | null }>(
      `SELECT MIN(d.day) AS day
         FROM burn_daily d
        WHERE ${BURN_DAILY_EXCLUSION}`,
      excludeAccounts,
      excludeLogins,
    )
    .toArray()[0];
  const historyDay = historyRow?.day ?? null;
  const historyStart = historyDay === null ? null : bucketDay(historyDay * DAY_MS);
  const firstDay = Math.floor(from / DAY_MS);
  const lastDay = Math.floor((to - 1) / DAY_MS);
  if (historyDay === null || to <= from || historyDay > lastDay) {
    return { historyStart, buckets: [], rows: [] };
  }

  const startAt = bucketStart(Math.max(firstDay, historyDay) * DAY_MS, bucket);
  const lastAt = bucketStart(lastDay * DAY_MS, bucket);
  const step = bucket === "week" ? WEEK_MS : DAY_MS;
  const buckets: Array<{ at: number; day: string }> = [];
  for (let at = startAt; at <= lastAt; at += step) buckets.push({ at, day: bucketDay(at) });

  const bucketExpr = bucket === "week" ? `CAST((d.day - 4) / 7 AS INTEGER) * 7 + 4` : "d.day";
  const rows = sql
    .exec<BurnRow>(
      `SELECT ${bucketExpr} AS bucket, d.model AS model, d.provider AS provider,
              SUM(d.requests) AS requests, SUM(d.prompt_tokens) AS promptTokens,
              SUM(d.cached_tokens) AS cachedTokens, SUM(d.completion_tokens) AS completionTokens
         FROM burn_daily d
        WHERE d.day >= ? AND d.day <= ?
          AND ${BURN_DAILY_EXCLUSION}
        GROUP BY 1, 2, 3`,
      firstDay,
      lastDay,
      excludeAccounts,
      excludeLogins,
    )
    .toArray();
  return { historyStart, buckets, rows };
}

function byKeyDesc<T extends { key: string }>(a: T, b: T, value: (item: T) => number): number {
  const diff = value(b) - value(a);
  if (diff !== 0) return diff;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** ENG-739: token burn per bucket, model and provider over [from, to). */
export function liveBurnStats(sql: LiveSql, input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions): LiveBurnStats {
  const { from, to, bucket } = input;
  const range = burnRange(sql, input);
  const indexByAt = new Map(range.buckets.map((b, index) => [b.at, index]));
  const totals = zeroAggregate();
  const bucketTotals = new Map<number, BurnAggregate>();
  const modelTotals = new Map<string, BurnAggregate>();
  const providerTotals = new Map<string, BurnAggregate>();
  const modelSeries = new Map<string, number[]>();
  const providerSeries = new Map<string, number[]>();

  for (const row of range.rows) {
    addAggregate(totals, row);
    let model = modelTotals.get(row.model);
    if (!model) {
      model = zeroAggregate();
      modelTotals.set(row.model, model);
    }
    addAggregate(model, row);
    let provider = providerTotals.get(row.provider);
    if (!provider) {
      provider = zeroAggregate();
      providerTotals.set(row.provider, provider);
    }
    addAggregate(provider, row);

    const at = row.bucket * DAY_MS;
    const index = indexByAt.get(at);
    if (index === undefined) continue;
    let bucketAggregate = bucketTotals.get(at);
    if (!bucketAggregate) {
      bucketAggregate = zeroAggregate();
      bucketTotals.set(at, bucketAggregate);
    }
    addAggregate(bucketAggregate, row);
    const tokens = row.promptTokens + row.completionTokens;
    let modelPoints = modelSeries.get(row.model);
    if (!modelPoints) {
      modelPoints = new Array<number>(range.buckets.length).fill(0);
      modelSeries.set(row.model, modelPoints);
    }
    modelPoints[index] = (modelPoints[index] ?? 0) + tokens;
    let providerPoints = providerSeries.get(row.provider);
    if (!providerPoints) {
      providerPoints = new Array<number>(range.buckets.length).fill(0);
      providerSeries.set(row.provider, providerPoints);
    }
    providerPoints[index] = (providerPoints[index] ?? 0) + tokens;
  }

  const buckets: LiveBurnBucket[] = range.buckets.map((b) => {
    const aggregate = bucketTotals.get(b.at) ?? zeroAggregate();
    return {
      at: b.at,
      day: b.day,
      requests: aggregate.requests,
      promptTokens: aggregate.promptTokens,
      cachedTokens: aggregate.cachedTokens,
      completionTokens: aggregate.completionTokens,
      freshTokens: aggregate.promptTokens - aggregate.cachedTokens,
      totalTokens: aggregate.promptTokens + aggregate.completionTokens,
    };
  });

  const group = (key: string, aggregate: BurnAggregate, series: number[]): LiveBurnGroup => ({
    key,
    requests: aggregate.requests,
    promptTokens: aggregate.promptTokens,
    cachedTokens: aggregate.cachedTokens,
    completionTokens: aggregate.completionTokens,
    freshTokens: aggregate.promptTokens - aggregate.cachedTokens,
    totalTokens: aggregate.promptTokens + aggregate.completionTokens,
    series,
  });

  const byModel = [...modelTotals.entries()]
    .map(([key, aggregate]) => group(key, aggregate, modelSeries.get(key) ?? new Array<number>(range.buckets.length).fill(0)))
    .sort((a, b) => byKeyDesc(a, b, (item) => item.totalTokens));
  const byProvider = [...providerTotals.entries()]
    .map(([key, aggregate]) => group(key, aggregate, providerSeries.get(key) ?? new Array<number>(range.buckets.length).fill(0)))
    .sort((a, b) => byKeyDesc(a, b, (item) => item.totalTokens));

  return {
    from,
    to,
    bucket,
    historyStart: range.historyStart,
    totals: {
      requests: totals.requests,
      promptTokens: totals.promptTokens,
      cachedTokens: totals.cachedTokens,
      completionTokens: totals.completionTokens,
      freshTokens: totals.promptTokens - totals.cachedTokens,
      totalTokens: totals.promptTokens + totals.completionTokens,
    },
    buckets,
    byModel,
    byProvider,
  };
}

/** ENG-739: cache share and cached/fresh volumes per bucket, model and provider over [from, to). */
export function liveCacheStats(sql: LiveSql, input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions): LiveCacheStats {
  const { from, to, bucket } = input;
  const range = burnRange(sql, input);
  const indexByAt = new Map(range.buckets.map((b, index) => [b.at, index]));
  const totals = zeroAggregate();
  const bucketTotals = new Map<number, BurnAggregate>();
  const modelTotals = new Map<string, BurnAggregate>();
  const providerTotals = new Map<string, BurnAggregate>();

  for (const row of range.rows) {
    addAggregate(totals, row);
    let model = modelTotals.get(row.model);
    if (!model) {
      model = zeroAggregate();
      modelTotals.set(row.model, model);
    }
    addAggregate(model, row);
    let provider = providerTotals.get(row.provider);
    if (!provider) {
      provider = zeroAggregate();
      providerTotals.set(row.provider, provider);
    }
    addAggregate(provider, row);

    const at = row.bucket * DAY_MS;
    if (!indexByAt.has(at)) continue;
    let bucketAggregate = bucketTotals.get(at);
    if (!bucketAggregate) {
      bucketAggregate = zeroAggregate();
      bucketTotals.set(at, bucketAggregate);
    }
    addAggregate(bucketAggregate, row);
  }

  const cacheTotals = (aggregate: BurnAggregate): LiveCacheTotals => ({
    promptTokens: aggregate.promptTokens,
    cachedTokens: aggregate.cachedTokens,
    freshTokens: aggregate.promptTokens - aggregate.cachedTokens,
    completionTokens: aggregate.completionTokens,
    cacheShare: cacheShare(aggregate.promptTokens, aggregate.cachedTokens),
  });

  const buckets: LiveCachePoint[] = range.buckets.map((b) => ({
    at: b.at,
    day: b.day,
    ...cacheTotals(bucketTotals.get(b.at) ?? zeroAggregate()),
  }));
  const byModel = [...modelTotals.entries()]
    .map(([key, aggregate]) => ({ key, ...cacheTotals(aggregate) }))
    .sort((a, b) => byKeyDesc(a, b, (item) => item.promptTokens));
  const byProvider = [...providerTotals.entries()]
    .map(([key, aggregate]) => ({ key, ...cacheTotals(aggregate) }))
    .sort((a, b) => byKeyDesc(a, b, (item) => item.promptTokens));

  return {
    from,
    to,
    bucket,
    historyStart: range.historyStart,
    totals: cacheTotals(totals),
    buckets,
    byModel,
    byProvider,
  };
}
