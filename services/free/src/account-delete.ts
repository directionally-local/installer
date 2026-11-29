import type { Sql } from "./dashboard-data.js";

/**
 * Deleting an account (POST /admin/people/:id/delete, ENG-69): the rows a Durable Object's SQLite
 * holds about one account number. Every table is looked at, not a list kept by hand, so a table
 * added later is covered: a row goes when its `github_id` or `account` column is the account
 * number, or a paid checkout's `claimed_by` is. Tables that only count (refusals, funnels, spend
 * per week) hold no account number and stay. Cloudflare's own tables (`_cf_…`) are left alone.
 */

/** The columns that name an account: `people.github_id`, the request log's, `identities.account`… */
export const ACCOUNT_COLUMNS = ["github_id", "account", "claimed_by"] as const;

/** Every table of this object's SQLite, without SQLite's and Cloudflare's own. */
export function userTables(sql: Sql): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name")
    .toArray()
    .map((row) => row.name);
}

/** Deletes one account's rows from every table here; returns how many went per table (only tables that had some). */
export function deleteAccountRows(sql: Sql, account: number): Record<string, number> {
  const deleted: Record<string, number> = {};
  for (const table of userTables(sql)) {
    const columns = new Set(sql.exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table).toArray().map((column) => column.name));
    const where = ACCOUNT_COLUMNS.filter((column) => columns.has(column));
    if (where.length === 0) continue;
    const condition = where.map((column) => `"${column}" = ?`).join(" OR ");
    const bindings = where.map(() => account);
    const count = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${condition}`, ...bindings).toArray()[0]?.n ?? 0;
    if (count === 0) continue;
    sql.exec(`DELETE FROM "${table}" WHERE ${condition}`, ...bindings);
    deleted[table] = count;
  }
  return deleted;
}
