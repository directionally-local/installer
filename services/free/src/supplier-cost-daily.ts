/**
 * ENG-1148: per-account supplier cost per UTC day, kept 60 days.
 *
 * The request log (`requests`) and the provider-attempt ledger (`provider_attempts`) are pruned
 * at `rawLogKeepDays` (35 by default), so per-account provider cost could only be read for those
 * days (customerSupplierCost over the raw log). This rollup keeps, for the last
 * SUPPLIER_COST_KEEP_DAYS UTC days, what each account cost each supplier and model that day:
 *
 *   usd          the recordRequest supplier figure: OpenRouter cash for OpenRouter, else
 *                requests.credit_usd (provider-reported where the provider reports cost,
 *                otherwise our plans.ts credit table). The same number the Free pool
 *                (free_plan_spend) and customerSupplierCost sum, so the parts add up to the pool
 *                and to the raw-log report.
 *   attempts_usd the provider_attempts ledger's actual_usd for the same day and account (ENG-514
 *                attempts, one row per provider attempt), kept beside it; the two come from
 *                different writes and can differ slightly.
 *
 * Written in DirectoryObject.recordRequest (same transaction as the request row) and shown by
 * GET /v1/admin/customer-supplier-cost.json (coverage.kept) and GET /v1/admin/metrics
 * (supplierCostDaily). ENG-1197 adds the light GET /v1/admin/supplier-cost-daily.json, which
 * reads only this table (per UTC day and per upstream) and is not a heavy admin report read.
 * Pure functions and the Directory's SQL, like free-plan.ts.
 *
 * The rows are content-free (account id, day, supplier, model, counts, dollars) and stay in the
 * user-data backup export like request_finance.
 */

export interface SupplierCostSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[]; one(): T };
}

/** ENG-1148: whole UTC days the per-account supplier cost is kept (Sina's ask: at least 60, so the 5M trial readout on 4 Jan can look back a week). */
export const SUPPLIER_COST_KEEP_DAYS = 60;

const DAY_MS = 86_400_000;

export const SUPPLIER_COST_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS supplier_cost_daily (
     day          INTEGER NOT NULL,
     github_id    INTEGER NOT NULL,
     is_admin     INTEGER NOT NULL,
     upstream     TEXT NOT NULL,
     model        TEXT NOT NULL,
     requests     INTEGER NOT NULL DEFAULT 0,
     usd          REAL NOT NULL DEFAULT 0,
     attempts     INTEGER NOT NULL DEFAULT 0,
     attempts_usd REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (day, github_id, is_admin, upstream, model)
   ) WITHOUT ROWID`,
];

/**
 * One request's supplier cost, as recordRequest has it: OpenRouter cash plus requests.credit_usd
 * (exactly one is non-zero; an OpenRouter request billed on credit counts too, as in the pool).
 */
export function recordSupplierCostDaily(
  sql: SupplierCostSql,
  input: { at: number; githubId: number; isAdmin: boolean; upstream: string; model: string; costUsd: number; creditUsd: number | null | undefined },
): void {
  const cash = input.upstream === "openrouter" ? input.costUsd : 0;
  const credit = typeof input.creditUsd === "number" ? input.creditUsd : 0;
  const usd = Math.max(0, cash + credit);
  sql.exec(
    `INSERT INTO supplier_cost_daily (day, github_id, is_admin, upstream, model, requests, usd, attempts, attempts_usd) VALUES (?, ?, ?, ?, ?, 1, ?, 0, 0)
     ON CONFLICT (day, github_id, is_admin, upstream, model) DO UPDATE SET requests = requests + 1, usd = usd + excluded.usd`,
    Math.floor(input.at / DAY_MS),
    input.githubId,
    input.isAdmin ? 1 : 0,
    input.upstream,
    input.model,
    usd,
  );
}

/**
 * The provider-attempt ledger's actual_usd for this request's provider, added beside the request's
 * own row; counted under the same day, account, provider and model as the request's cost (the
 * recordRequest provider), so the two never split into two rows. A separate ledger total per
 * provider and account is provider_person_weeks; this column is provenance only.
 */
export function addSupplierCostDailyAttempt(sql: SupplierCostSql, input: { at: number; githubId: number; isAdmin: boolean; upstream: string; model: string; actualUsd: number }): void {
  const usd = Math.max(0, input.actualUsd);
  if (!(usd > 0)) return;
  sql.exec(
    "UPDATE supplier_cost_daily SET attempts = attempts + 1, attempts_usd = attempts_usd + ? WHERE day = ? AND github_id = ? AND is_admin = ? AND upstream = ? AND model = ?",
    usd,
    Math.floor(input.at / DAY_MS),
    input.githubId,
    input.isAdmin ? 1 : 0,
    input.upstream,
    input.model,
  );
}

/** Drops whole UTC days older than keepDays before now's UTC day; returns how many day rows went. */
export function pruneSupplierCostDaily(sql: SupplierCostSql, now: number, keepDays = SUPPLIER_COST_KEEP_DAYS): number {
  const cutoff = Math.floor(now / DAY_MS) - keepDays;
  return sql.exec("DELETE FROM supplier_cost_daily WHERE day < ? RETURNING 1", cutoff).toArray().length;
}

/** The oldest UTC day that still has a row (epoch ms at 00:00 UTC), or null when the table is empty. */
export function supplierCostDailyOldestDay(sql: SupplierCostSql): number | null {
  const row = sql.exec<{ day: number | null }>("SELECT MIN(day) AS day FROM supplier_cost_daily").toArray()[0];
  return row === undefined || row.day === null ? null : row.day * DAY_MS;
}

/** One row of the kept per-account supplier cost: an account's cost on a UTC day, supplier and model. */
export interface SupplierCostDayRow {
  /** YYYY-MM-DD (UTC day of `day`). */
  day: string;
  githubId: number;
  isAdmin: boolean;
  upstream: string;
  model: string;
  requests: number;
  usd: number;
  attempts: number;
  attemptsUsd: number;
}

/** The filters of the kept-rollup reads: a UTC day range, optionally one account, and the admin ids left out (service accounts included, as in customerSupplierCost). */
export interface SupplierCostFilter {
  fromDay: number;
  untilDay: number;
  githubId?: number;
  excludeAdmins: readonly number[];
}

function supplierCostWhere(input: SupplierCostFilter): { where: string; binds: unknown[] } {
  const where: string[] = ["day >= ?", "day < ?"];
  const binds: unknown[] = [input.fromDay, input.untilDay];
  if (input.githubId !== undefined) {
    where.push("github_id = ?");
    binds.push(input.githubId);
  } else {
    where.push("github_id NOT IN (SELECT value FROM json_each(?))");
    binds.push(JSON.stringify(input.excludeAdmins));
  }
  return { where: where.join(" AND "), binds };
}

/** Rows of supplier_cost_daily in [fromDay, untilDay) (UTC day numbers), oldest first, admins left out unless asked by githubId. */
export function supplierCostDailyRows(sql: SupplierCostSql, input: SupplierCostFilter): SupplierCostDayRow[] {
  const { where, binds } = supplierCostWhere(input);
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  return sql
    .exec<{ day: number; github_id: number; is_admin: number; upstream: string; model: string; requests: number; usd: number; attempts: number; attempts_usd: number }>(
      `SELECT day, github_id, is_admin, upstream, model, requests, usd, attempts, attempts_usd FROM supplier_cost_daily WHERE ${where} ORDER BY day, github_id, upstream, model`,
      ...binds,
    )
    .toArray()
    .map((row) => ({
      day: new Date(row.day * DAY_MS).toISOString().slice(0, 10),
      githubId: row.github_id,
      isAdmin: row.is_admin !== 0,
      upstream: row.upstream,
      model: row.model,
      requests: row.requests,
      usd: round(row.usd),
      attempts: row.attempts,
      attemptsUsd: round(row.attempts_usd),
    }));
}

/** Per UTC day totals of the kept rows (same filters as supplierCostDailyRows), oldest first. */
export function supplierCostDailyTotals(sql: SupplierCostSql, input: SupplierCostFilter): Array<{ date: string; requests: number; usd: number; attempts: number; attemptsUsd: number }> {
  const { where, binds } = supplierCostWhere(input);
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  return sql
    .exec<{ day: number; requests: number | null; usd: number | null; attempts: number | null; attempts_usd: number | null }>(
      `SELECT day, SUM(requests) AS requests, SUM(usd) AS usd, SUM(attempts) AS attempts, SUM(attempts_usd) AS attempts_usd FROM supplier_cost_daily WHERE ${where} GROUP BY day ORDER BY day`,
      ...binds,
    )
    .toArray()
    .map((row) => ({
      date: new Date(row.day * DAY_MS).toISOString().slice(0, 10),
      requests: row.requests ?? 0,
      usd: round(row.usd ?? 0),
      attempts: row.attempts ?? 0,
      attemptsUsd: round(row.attempts_usd ?? 0),
    }));
}

/** ENG-1197: one UTC day and upstream of the kept rollup, summed over accounts (admins left out): the light read's row. */
export interface SupplierCostDailyUpstreamRow {
  /** YYYY-MM-DD (UTC day of `day`). */
  date: string;
  upstream: string;
  requests: number;
  usd: number;
  attempts: number;
  attemptsUsd: number;
}

/** ENG-1197: rows of supplier_cost_daily summed per UTC day and upstream in [fromDay, untilDay) (UTC day numbers), oldest first. */
export function supplierCostDailyUpstreamRows(sql: SupplierCostSql, input: SupplierCostFilter): SupplierCostDailyUpstreamRow[] {
  const { where, binds } = supplierCostWhere(input);
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  return sql
    .exec<{ day: number; upstream: string; requests: number | null; usd: number | null; attempts: number | null; attempts_usd: number | null }>(
      `SELECT day, upstream, SUM(requests) AS requests, SUM(usd) AS usd, SUM(attempts) AS attempts, SUM(attempts_usd) AS attempts_usd FROM supplier_cost_daily WHERE ${where} GROUP BY day, upstream ORDER BY day, upstream`,
      ...binds,
    )
    .toArray()
    .map((row) => ({
      date: new Date(row.day * DAY_MS).toISOString().slice(0, 10),
      upstream: row.upstream,
      requests: row.requests ?? 0,
      usd: round(row.usd ?? 0),
      attempts: row.attempts ?? 0,
      attemptsUsd: round(row.attempts_usd ?? 0),
    }));
}

/** One upstream's totals inside a day or the whole response. */
export interface SupplierCostUpstreamTotal {
  requests: number;
  usd: number;
  attempts: number;
  attemptsUsd: number;
}

/** One UTC day of the light read: the day's total plus the per-upstream split. */
export interface SupplierCostDailyDay {
  date: string;
  requests: number;
  usd: number;
  attempts: number;
  attemptsUsd: number;
  byUpstream: Record<string, SupplierCostUpstreamTotal>;
}

/** ENG-1197: fold the per-day-per-upstream rows into per-day totals with their upstream split and the window totals. Pure. */
export function summarizeSupplierCostDailyRows(rows: readonly SupplierCostDailyUpstreamRow[]): { days: SupplierCostDailyDay[]; totals: SupplierCostUpstreamTotal & { byUpstream: Record<string, SupplierCostUpstreamTotal> } } {
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  const zero = (): SupplierCostUpstreamTotal => ({ requests: 0, usd: 0, attempts: 0, attemptsUsd: 0 });
  const add = (target: SupplierCostUpstreamTotal, row: SupplierCostDailyUpstreamRow) => {
    target.requests += row.requests;
    target.usd += row.usd;
    target.attempts += row.attempts;
    target.attemptsUsd += row.attemptsUsd;
  };
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date) || a.upstream.localeCompare(b.upstream));
  const dayMap = new Map<string, SupplierCostDailyDay>();
  const totals = { ...zero(), byUpstream: {} as Record<string, SupplierCostUpstreamTotal> };
  for (const row of sorted) {
    let day = dayMap.get(row.date);
    if (!day) {
      day = { date: row.date, requests: 0, usd: 0, attempts: 0, attemptsUsd: 0, byUpstream: {} };
      dayMap.set(row.date, day);
    }
    add(day, row);
    const dayUpstream = (day.byUpstream[row.upstream] ??= zero());
    add(dayUpstream, row);
    const totalUpstream = (totals.byUpstream[row.upstream] ??= zero());
    add(totalUpstream, row);
    add(totals, row);
  }
  const roundTotals = (value: SupplierCostUpstreamTotal): SupplierCostUpstreamTotal => ({
    requests: value.requests,
    usd: round(value.usd),
    attempts: value.attempts,
    attemptsUsd: round(value.attemptsUsd),
  });
  const days = [...dayMap.values()].map((day) => ({
    date: day.date,
    requests: day.requests,
    usd: round(day.usd),
    attempts: day.attempts,
    attemptsUsd: round(day.attemptsUsd),
    byUpstream: Object.fromEntries(Object.keys(day.byUpstream).sort().map((upstream) => [upstream, roundTotals(day.byUpstream[upstream]!)])),
  }));
  return {
    days,
    totals: {
      ...roundTotals(totals),
      byUpstream: Object.fromEntries(Object.keys(totals.byUpstream).sort().map((upstream) => [upstream, roundTotals(totals.byUpstream[upstream]!)])),
    },
  };
}
