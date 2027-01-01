import { accountIdOf } from "./accounts.js";
import { DAY_MS } from "./week.js";

/**
 * ENG-1277: bounded per-account token totals over whole UTC days, and the top N accounts by
 * real tokens (prompt + completion), straight from the retained `person_daily` rollup.
 *
 * Built for the weekly provider/account breakdown while `adminReportsOff` is on: SQL aggregates
 * only inside the Directory (one small RPC, no raw request log, no account-object fanout), and
 * the endpoint is deliberately not listed in HEAVY_ADMIN_REPORT_READS. Bounds: at most
 * ACCOUNT_TOKENS_MAX_DAYS whole UTC days and at most ACCOUNT_TOKENS_MAX_ROWS source rows; the
 * row count stops early at cap + 1 so an oversized window is refused before any aggregate runs.
 *
 * Population: every person_daily row (both is_admin variants, internal/synthetic/blocked
 * accounts included), with two totals kept apart: `allRows` (every row) and `nonAdmin`
 * (is_admin = 0 only: the rows rollupUsageSummary sums for the stats feed, internal and
 * synthetic still included). Neither total is forced to equal the feed's number.
 */

/** Only the SELECT/cursor surface needed by this bounded read. */
interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export const ACCOUNT_TOKENS_MAX_DAYS = 7;
export const ACCOUNT_TOKENS_MAX_ROWS = 100_000;
export const ACCOUNT_TOKENS_DEFAULT_LIMIT = 5;
export const ACCOUNT_TOKENS_MAX_LIMIT = 50;

export type AccountTokensInput = {
  since: number;
  until: number;
  dayFrom: number;
  dayUntil: number;
  limit: number;
};

const dateOfDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

/**
 * Parses ?since=<epoch ms>&until=<epoch ms>[&limit=N]. No other or duplicate parameter is
 * accepted. `since` must sit on a UTC day boundary; `until` must be > since and <= now, and may
 * fall inside a UTC day only when that day is today's in-progress UTC day. A historical sub-day
 * cutoff is rejected because person_daily is daily: the read never pretends sub-day precision.
 * The half-open window is [since, ceil-to-UTC-day of until), i.e. whole UTC days only.
 */
export function parseAccountTokens(params: URLSearchParams, now: number): AccountTokensInput | undefined {
  for (const key of params.keys()) {
    if (!["since", "until", "limit"].includes(key) || params.getAll(key).length !== 1) return undefined;
  }
  const sinceRaw = params.get("since");
  const untilRaw = params.get("until");
  if (sinceRaw === null || untilRaw === null) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(sinceRaw) || !/^(0|[1-9]\d*)$/.test(untilRaw) || /\s/.test(sinceRaw + untilRaw)) return undefined;
  const since = Number(sinceRaw);
  const until = Number(untilRaw);
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until)) return undefined;
  if (since < 0 || until <= since || until > now) return undefined;
  if (since % DAY_MS !== 0) return undefined;
  const dayFrom = since / DAY_MS;
  const dayUntil = Math.floor((until - 1) / DAY_MS) + 1;
  const today = Math.floor(now / DAY_MS);
  if (until % DAY_MS !== 0 && dayUntil - 1 < today) return undefined;
  const days = dayUntil - dayFrom;
  if (days < 1 || days > ACCOUNT_TOKENS_MAX_DAYS) return undefined;
  let limit = ACCOUNT_TOKENS_DEFAULT_LIMIT;
  const limitRaw = params.get("limit");
  if (limitRaw !== null) {
    if (!/^(0|[1-9]\d*)$/.test(limitRaw) || /\s/.test(limitRaw)) return undefined;
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > ACCOUNT_TOKENS_MAX_LIMIT) return undefined;
  }
  return { since, until, dayFrom, dayUntil, limit };
}

// Every query ranges over the day-leading person_daily primary key. The count stops at cap + 1.
// Thresholds: ACCOUNT_TOKENS_MAX_ROWS + 1 is bound, never interpolated, so the SQL text is fixed.
export const ACCOUNT_TOKENS_ROWS_SQL = "SELECT COUNT(*) AS n FROM (SELECT 1 FROM person_daily WHERE day >= ? AND day < ? LIMIT ?)";
export const ACCOUNT_TOKENS_TOTALS_SQL = `SELECT COUNT(DISTINCT github_id) AS accounts, COALESCE(SUM(requests), 0) AS requests,
   COALESCE(SUM(prompt_tokens), 0) AS promptTokens, COALESCE(SUM(completion_tokens), 0) AS completionTokens,
   COUNT(DISTINCT CASE WHEN is_admin = 0 THEN github_id END) AS nonAdminAccounts,
   COALESCE(SUM(CASE WHEN is_admin = 0 THEN requests ELSE 0 END), 0) AS nonAdminRequests,
   COALESCE(SUM(CASE WHEN is_admin = 0 THEN prompt_tokens ELSE 0 END), 0) AS nonAdminPromptTokens,
   COALESCE(SUM(CASE WHEN is_admin = 0 THEN completion_tokens ELSE 0 END), 0) AS nonAdminCompletionTokens
 FROM person_daily WHERE day >= ? AND day < ?`;
export const ACCOUNT_TOKENS_TOP_SQL = `SELECT github_id AS githubId, SUM(requests) AS requests,
   SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens, MAX(is_admin) AS isAdminRow
 FROM person_daily WHERE day >= ? AND day < ?
 GROUP BY github_id ORDER BY SUM(prompt_tokens + completion_tokens) DESC, github_id ASC LIMIT ?`;
export const ACCOUNT_TOKENS_PEOPLE_SQL = `SELECT github_id AS githubId, login, status, admitted_via AS admittedVia FROM people WHERE github_id IN (SELECT value FROM json_each(?)) LIMIT ${ACCOUNT_TOKENS_MAX_LIMIT}`;
export const ACCOUNT_TOKENS_INTERNAL_SQL = `SELECT account FROM internal_accounts WHERE account IN (SELECT value FROM json_each(?)) LIMIT ${ACCOUNT_TOKENS_MAX_LIMIT}`;

type TotalsRow = {
  accounts: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  nonAdminAccounts: number;
  nonAdminRequests: number;
  nonAdminPromptTokens: number;
  nonAdminCompletionTokens: number;
};
type TopRow = { githubId: number; requests: number; promptTokens: number; completionTokens: number; isAdminRow: number };
type PersonRow = { githubId: number; login: string; status: string; admittedVia: string };

/**
 * SELECT-only read: window row cap, two totals (every row / is_admin = 0), top N accounts over
 * every row, and one bounded people/internal label lookup for just those N accounts. A failed
 * query throws; the caller never sees zero as evidence of a failure.
 */
export function readAccountTokens(sql: Sql, input: AccountTokensInput, adminIds: readonly number[], now: number) {
  const windowRows = sql.exec<{ n: number }>(ACCOUNT_TOKENS_ROWS_SQL, input.dayFrom, input.dayUntil, ACCOUNT_TOKENS_MAX_ROWS + 1).toArray()[0]?.n ?? 0;
  if (windowRows > ACCOUNT_TOKENS_MAX_ROWS) return { error: "window_too_large" } as const;
  const totals = sql.exec<TotalsRow>(ACCOUNT_TOKENS_TOTALS_SQL, input.dayFrom, input.dayUntil).toArray()[0];
  const topRows = sql.exec<TopRow>(ACCOUNT_TOKENS_TOP_SQL, input.dayFrom, input.dayUntil, input.limit).toArray();
  const people = new Map<number, PersonRow>();
  const internal = new Set<number>();
  if (topRows.length > 0) {
    const ids = JSON.stringify(topRows.map((row) => row.githubId));
    for (const row of sql.exec<PersonRow>(ACCOUNT_TOKENS_PEOPLE_SQL, ids).toArray()) people.set(row.githubId, row);
    for (const row of sql.exec<{ account: number }>(ACCOUNT_TOKENS_INTERNAL_SQL, ids).toArray()) internal.add(row.account);
  }
  const adminSet = new Set<number>(adminIds);
  const allRealTokens = (totals?.promptTokens ?? 0) + (totals?.completionTokens ?? 0);
  const nonAdminRealTokens = (totals?.nonAdminPromptTokens ?? 0) + (totals?.nonAdminCompletionTokens ?? 0);
  const top = topRows.map((row, index) => {
    const person = people.get(row.githubId);
    const labels: string[] = [];
    if (adminSet.has(row.githubId) || row.isAdminRow === 1 || person?.admittedVia === "admin") labels.push("admin");
    if (person?.status === "blocked") labels.push("blocked");
    if (internal.has(row.githubId)) labels.push("internal_service");
    if ((person?.login ?? "").endsWith("@synthetic.dl.new")) labels.push("synthetic");
    if (!person) labels.push("unlisted");
    labels.sort();
    const realTokens = row.promptTokens + row.completionTokens;
    return {
      rank: index + 1,
      accountId: accountIdOf(row.githubId),
      login: person?.login ?? null,
      labels,
      requests: row.requests,
      promptTokens: row.promptTokens,
      completionTokens: row.completionTokens,
      realTokens,
      shareOfAllRealTokens: allRealTokens > 0 ? round(realTokens / allRealTokens, 4) : 0,
    };
  });
  return {
    source: "person_daily" as const,
    basis: "retained_daily_rollup" as const,
    granularity: "utc_day" as const,
    definition: "real_tokens_prompt_plus_completion" as const,
    since: input.since,
    until: input.until,
    sinceIso: new Date(input.since).toISOString(),
    untilIso: new Date(input.until).toISOString(),
    fetchedAt: new Date(now).toISOString(),
    fromDate: dateOfDay(input.dayFrom),
    toDate: dateOfDay(input.dayUntil - 1),
    days: input.dayUntil - input.dayFrom,
    rowCap: ACCOUNT_TOKENS_MAX_ROWS,
    windowRows,
    totals: {
      allRows: {
        accounts: totals?.accounts ?? 0,
        requests: totals?.requests ?? 0,
        promptTokens: totals?.promptTokens ?? 0,
        completionTokens: totals?.completionTokens ?? 0,
        realTokens: allRealTokens,
      },
      nonAdmin: {
        accounts: totals?.nonAdminAccounts ?? 0,
        requests: totals?.nonAdminRequests ?? 0,
        promptTokens: totals?.nonAdminPromptTokens ?? 0,
        completionTokens: totals?.nonAdminCompletionTokens ?? 0,
        realTokens: nonAdminRealTokens,
      },
    },
    topLimit: input.limit,
    top,
  };
}
