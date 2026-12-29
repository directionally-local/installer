import type { Sql } from "./dashboard-data.js";
import { accountIdOf } from "./accounts.js";
import { isPaidPlanTierName } from "./plans.js";
import { DAY_MS } from "./week.js";

interface CostRow {
  day: number; upstream: string; model: string; paid: number; plan_tier: string | null; requests: number; ok: number; errors: number;
  prompt_tokens: number; cached_tokens: number; completion_tokens: number; credit_usd: number;
  zero_credit_token_rows: number;
}

interface AccountRow {
  github_id: number; requests: number; ok: number; errors: number;
  prompt_tokens: number; cached_tokens: number; completion_tokens: number; credit_usd: number;
  zero_credit_token_rows: number;
}

interface Totals {
  requests: number; ok: number; errors: number; promptTokens: number; cachedTokens: number;
  completionTokens: number; creditUsd: number; zeroCreditTokenRows: number;
}

const EMPTY_TOTALS: Totals = {
  requests: 0, ok: 0, errors: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, creditUsd: 0, zeroCreditTokenRows: 0,
};

function addTotals(sum: Totals, row: Omit<Totals, "creditUsd"> & { creditUsd: number }): Totals {
  return {
    requests: sum.requests + row.requests, ok: sum.ok + row.ok, errors: sum.errors + row.errors,
    promptTokens: sum.promptTokens + row.promptTokens, cachedTokens: sum.cachedTokens + row.cachedTokens,
    completionTokens: sum.completionTokens + row.completionTokens, creditUsd: sum.creditUsd + row.creditUsd,
    zeroCreditTokenRows: sum.zeroCreditTokenRows + row.zeroCreditTokenRows,
  };
}

/** Recorded supplier ledger, NOT a vendor invoice. Never reads allowance cost_usd or weekly model:* bookkeeping. */
export function customerSupplierCost(sql: Sql, input: { since: number; until: number; adminIds: number[]; by?: "account" }) {
  const excluded = JSON.stringify(input.adminIds);
  const customer = `is_admin = 0
    AND github_id NOT IN (SELECT account FROM internal_accounts)
    AND github_id NOT IN (SELECT value FROM json_each(?))`;
  const rows = sql.exec<CostRow>(
    `SELECT CAST(at / ${DAY_MS} AS INTEGER) AS day, upstream, model, paid, plan_tier, COUNT(*) AS requests,
      SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
      SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
      SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens,
      SUM(completion_tokens) AS completion_tokens, SUM(credit_usd) AS credit_usd,
      SUM(CASE WHEN credit_usd = 0 AND prompt_tokens + completion_tokens > 0 THEN 1 ELSE 0 END) AS zero_credit_token_rows
     FROM requests WHERE at >= ? AND at < ? AND ${customer}
      AND LOWER(upstream) != 'openai' AND LOWER(model) NOT LIKE 'openai/%'
      AND upstream NOT LIKE 'model:%'
     GROUP BY day, upstream, model, paid, plan_tier ORDER BY day, upstream, model, paid, plan_tier`,
    input.since, input.until, excluded,
  ).toArray().map((row) => ({
    day: new Date(row.day * DAY_MS).toISOString().slice(0, 10), upstream: row.upstream, model: row.model,
    paid: row.paid !== 0,
    planTier: row.plan_tier,
    requests: row.requests, ok: row.ok, errors: row.errors, promptTokens: row.prompt_tokens,
    cachedTokens: row.cached_tokens, completionTokens: row.completion_tokens,
    creditUsd: row.credit_usd, zeroCreditTokenRows: row.zero_credit_token_rows,
  }));
  const totals = rows.reduce(addTotals, EMPTY_TOTALS);
  // ENG-1195: whether the account pays follows its plan tier at request time, not the old paid
  // flag (which tracked the reservation path). Rows without a plan_tier keep the paid flag.
  const paying = (row: { paid: boolean; planTier: string | null }): boolean => (row.planTier !== null ? isPaidPlanTierName(row.planTier) : row.paid);
  const byPaid = {
    free: rows.filter((row) => !paying(row)).reduce(addTotals, EMPTY_TOTALS),
    paid: rows.filter((row) => paying(row)).reduce(addTotals, EMPTY_TOTALS),
  };
  // Per-account rows expose only the public `acct_<base36>` id, never logins, emails or names.
  const accounts = input.by !== "account" ? undefined : sql.exec<AccountRow>(
    `SELECT github_id, COUNT(*) AS requests,
      SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
      SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
      SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens,
      SUM(completion_tokens) AS completion_tokens, SUM(credit_usd) AS credit_usd,
      SUM(CASE WHEN credit_usd = 0 AND prompt_tokens + completion_tokens > 0 THEN 1 ELSE 0 END) AS zero_credit_token_rows
     FROM requests WHERE at >= ? AND at < ? AND ${customer}
      AND LOWER(upstream) != 'openai' AND LOWER(model) NOT LIKE 'openai/%'
      AND upstream NOT LIKE 'model:%'
     GROUP BY github_id ORDER BY credit_usd DESC, requests DESC, github_id ASC`,
    input.since, input.until, excluded,
  ).toArray().map((row) => ({
    accountId: accountIdOf(row.github_id), requests: row.requests, ok: row.ok, errors: row.errors,
    promptTokens: row.prompt_tokens, cachedTokens: row.cached_tokens, completionTokens: row.completion_tokens,
    creditUsd: row.credit_usd, zeroCreditTokenRows: row.zero_credit_token_rows,
  }));
  const oldest = sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM requests").toArray()[0]?.at ?? null;
  // Compare whole UTC days on both sides, even for a partial-day requested window. OpenAI is
  // intentionally included on BOTH sides here: person_daily has no provider/model dimension.
  const firstDay = Math.floor(input.since / DAY_MS);
  const endDay = Math.ceil(input.until / DAY_MS);
  const raw = new Map(sql.exec<{ day: number; n: number }>(
    `SELECT CAST(at / ${DAY_MS} AS INTEGER) AS day, COUNT(*) AS n FROM requests
     WHERE at >= ? AND at < ? AND ${customer} GROUP BY day`,
    firstDay * DAY_MS, endDay * DAY_MS, excluded,
  ).toArray().map((r) => [r.day, r.n]));
  const rolled = new Map(sql.exec<{ day: number; n: number }>(
    `SELECT day, SUM(requests) AS n FROM person_daily WHERE day >= ? AND day < ? AND ${customer} GROUP BY day`,
    firstDay, endDay, excluded,
  ).toArray().map((r) => [r.day, r.n]));
  const days = [];
  for (let day = firstDay; day < endDay; day++) {
    const rawRequests = raw.get(day) ?? 0;
    const rollupRequests = rolled.get(day) ?? 0;
    days.push({ day: new Date(day * DAY_MS).toISOString().slice(0, 10), rawRequests, rollupRequests,
      missingRequests: Math.max(0, rollupRequests - rawRequests) });
  }
  return {
    since: new Date(input.since).toISOString(), until: new Date(input.until).toISOString(),
    source: "requests.credit_usd", basis: "recorded_supplier_ledger_not_vendor_invoice",
    rows, totals, byPaid,
    ...(accounts === undefined ? {} : { accounts }),
    coverage: {
      earliestRetainedRequestAt: oldest === null ? null : new Date(oldest).toISOString(),
      daysWithoutCustomerRows: days.filter((d) => d.rawRequests === 0).map((d) => d.day),
      daysWithMissingRawRequests: days.filter((d) => d.missingRequests > 0),
      comparison: "Whole UTC days; customer request counts including OpenAI on both sides. A no-row day is not proof of missing data; matching counts do not verify credit pricing or historical credit capture.",
      rollups: "person_daily retains customer counts/tokens but allowance cost, not supplier charge. upstream_model_daily includes staff; provider_person_weeks lacks day/model joint detail. Neither reconstructs this report exactly.",
      archives: "not_inspected_by_this_endpoint", reconstructed: false,
    },
  };
}
