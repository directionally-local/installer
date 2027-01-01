import { accountIdOf, parseAccountId } from "./accounts.js";
import { parseUtcDay } from "./funnel-r2.js";
import { DAY_MS } from "./week.js";

/** Only the SELECT/cursor surface needed by this bounded read. */
interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export type RequestDaysInput = {
  from: string;
  to: string;
  fromDay: number;
  toDay: number;
} & ({ account: number; subscription?: never } | { subscription: string; account?: never });

/** One selector, no duplicate/extra parameters, and at most 31 of the last 35 completed UTC days. */
export function parseRequestDays(params: URLSearchParams, now: number): RequestDaysInput | undefined {
  for (const key of params.keys()) {
    if (!["account", "subscription", "from", "to"].includes(key) || params.getAll(key).length !== 1) return undefined;
  }
  if (params.has("account") === params.has("subscription")) return undefined;
  const from = parseUtcDay(params.get("from") ?? "");
  const to = parseUtcDay(params.get("to") ?? "");
  if (!from || !to || from.day.length !== 10 || to.day.length !== 10) return undefined;
  const fromDay = from.startMs / DAY_MS;
  const toDay = to.startMs / DAY_MS;
  const today = Math.floor(now / DAY_MS);
  if (fromDay >= toDay || toDay - fromDay > 31 || toDay > today || fromDay < today - 35) return undefined;
  const bounds = { from: from.day, to: to.day, fromDay, toDay };
  if (params.has("account")) {
    const account = parseAccountId(params.get("account"));
    if (account === undefined || accountIdOf(account) !== params.get("account")) return undefined;
    return { ...bounds, account };
  }
  const subscription = params.get("subscription")!;
  if (!/^sub_[A-Za-z0-9]{1,255}$/.test(subscription) || subscription !== subscription.trim()) return undefined;
  return { ...bounds, subscription };
}

// Existing indexes: person_daily_person(github_id, day), paid_checkouts_subscription(subscription_id).
export const REQUEST_DAYS_SQL = "SELECT day, requests FROM person_daily WHERE github_id = ? AND day >= ? AND day < ? ORDER BY day LIMIT 63";
export const REQUEST_DAYS_COVERAGE_SQL = "SELECT MIN(day) AS day FROM person_daily";
export const REQUEST_DAYS_SUBSCRIPTION_SQL = "SELECT DISTINCT claimed_by FROM paid_checkouts WHERE subscription_id = ? AND claimed_by IS NOT NULL LIMIT 2";

/** No getPerson/personDetail: those paths can write. Retained rollup coverage proves absent days are zero. */
export function readRequestDays(sql: Sql, input: RequestDaysInput, now: number) {
  let account = input.account;
  if (account === undefined) {
    const claims = sql.exec<{ claimed_by: number }>(REQUEST_DAYS_SUBSCRIPTION_SQL, input.subscription).toArray();
    if (claims.length > 1) return { error: "ambiguous_subscription" } as const;
    account = claims[0]?.claimed_by;
  }
  if (account === undefined) return { error: "not_found" } as const;
  const person = sql.exec<{ github_id: number; admitted_at: number }>("SELECT github_id, admitted_at FROM people WHERE github_id = ?", account).toArray()[0];
  if (!person) return { error: "not_found" } as const;
  const admittedDay = Math.floor(person.admitted_at / DAY_MS);
  // person_daily is transactionally upserted with requests, backfilled and never pruned.
  // Its day-first primary key makes this global coverage lookup cheap.
  const coverageDay = sql.exec<{ day: number | null }>(REQUEST_DAYS_COVERAGE_SQL).toArray()[0]?.day ?? null;
  const observed = new Map<number, number>();
  for (const row of sql.exec<{ day: number; requests: number }>(REQUEST_DAYS_SQL, account, input.fromDay, input.toDay).toArray()) {
    observed.set(row.day, (observed.get(row.day) ?? 0) + row.requests);
  }
  const days: Array<{ date: string; requests: number | null; status: "observed" | "before_account" | "unknown" }> = [];
  let knownRequests = 0;
  let unknownDays = 0;
  for (let day = input.fromDay; day < input.toDay; day++) {
    // Actual rows win even when admission metadata is later than observed activity.
    const requests = observed.get(day) ?? (coverageDay !== null && day >= coverageDay ? 0 : null);
    const status = requests === null ? "unknown" : !observed.has(day) && day < admittedDay ? "before_account" : "observed";
    if (requests === null) unknownDays++;
    else knownRequests += requests;
    days.push({ date: new Date(day * DAY_MS).toISOString().slice(0, 10), requests, status });
  }
  return {
    source: "person_daily" as const,
    accountId: accountIdOf(account),
    from: input.from,
    to: input.to,
    fetchedAt: new Date(now).toISOString(),
    definition: "request_attempts" as const,
    coverage: "retained_daily_rollup" as const,
    coverageFrom: coverageDay === null ? null : new Date(coverageDay * DAY_MS).toISOString().slice(0, 10),
    admittedAt: new Date(person.admitted_at).toISOString(),
    days,
    knownRequests,
    unknownDays,
  };
}
