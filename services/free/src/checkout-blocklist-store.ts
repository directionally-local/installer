/**
 * ENG-1135: the storage behind the Checkout blocklist (checkout-blocklist.ts): each key's recent
 * failed payments (a sliding 1h window) and its block end (Unix ms, 0 when not blocked). One small
 * SQLite table in the directory Durable Object, so a block survives deploys and restarts.
 */

import type { Sql } from "./dashboard-data.js";

export const CHECKOUT_BLOCKLIST_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS checkout_failures (
     key           TEXT PRIMARY KEY,
     fails         TEXT NOT NULL,
     blocked_until INTEGER NOT NULL
   )`,
];

export interface CheckoutFailRow {
  key: string;
  /** JSON array of Unix ms times of the failed payments inside the window. */
  fails: string;
  /** Unix ms the block ends, or 0. */
  blocked_until: number;
}

export function checkoutFailRow(sql: Sql, key: string): CheckoutFailRow | undefined {
  return sql.exec<CheckoutFailRow>("SELECT key, fails, blocked_until FROM checkout_failures WHERE key = ?", key).toArray()[0];
}

export function putCheckoutFail(sql: Sql, row: { key: string; fails: number[]; blockedUntil: number }): void {
  sql.exec(
    "INSERT INTO checkout_failures (key, fails, blocked_until) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, blocked_until = excluded.blocked_until",
    row.key,
    JSON.stringify(row.fails),
    row.blockedUntil,
  );
}

/** Keys blocked right now (their block ends after `now`). */
export function checkoutFailsBlocked(sql: Sql, now: number): Array<{ key: string; blockedUntil: number }> {
  return sql
    .exec<{ key: string; blocked_until: number }>("SELECT key, blocked_until FROM checkout_failures WHERE blocked_until > ? ORDER BY blocked_until DESC", now)
    .toArray()
    .map((row) => ({ key: row.key, blockedUntil: row.blocked_until }));
}

/** When a row's newest failure is (Unix ms), or 0 for none. */
export function lastCheckoutFail(row: Pick<CheckoutFailRow, "fails">): number {
  try {
    const times = JSON.parse(row.fails) as unknown;
    return Array.isArray(times) ? Math.max(0, ...times.filter((t): t is number => typeof t === "number")) : 0;
  } catch {
    return 0;
  }
}

/** The failure times of `row` inside the window ending at `now` (bad JSON counts as none). */
export function recentCheckoutFails(row: Pick<CheckoutFailRow, "fails"> | undefined, now: number, windowMs: number): number[] {
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.fails) as unknown;
    return Array.isArray(parsed) ? parsed.filter((t): t is number => typeof t === "number" && t > now - windowMs) : [];
  } catch {
    return [];
  }
}

/** Drops rows whose block has ended and whose last failure is before `keepSince` (a bounded table). */
export function pruneCheckoutFails(sql: Sql, keepSince: number, now: number): void {
  const stale = sql.exec<CheckoutFailRow>("SELECT key, fails, blocked_until FROM checkout_failures WHERE blocked_until <= ?", now).toArray().filter((row) => lastCheckoutFail(row) < keepSince);
  for (const row of stale) sql.exec("DELETE FROM checkout_failures WHERE key = ?", row.key);
}
