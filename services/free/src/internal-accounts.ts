/**
 * Internal service accounts: accounts dl itself uses (a hosted product's service key, an internal
 * agent), not tied to any GitHub, Google or Stripe customer.
 *
 *   POST /admin/internal-accounts {name}  → makes the account and its one key (admins only)
 *
 * The call is idempotent by name: the first one creates the account (a dl.new account number,
 * accounts.ts, with a people row admitted by an admin at Full) and one tool key (`dl_sk_`, works on
 * /v1 and /anthropic) and returns the key once (201). Later calls with the same name return the
 * account and the key's hint, never the key (200); if a first call stopped before the key was
 * made, the next one makes it. The key is never logged: the config log gets the name and the
 * account number only.
 *
 * What makes an account internal is its row in the Directory's `internal_accounts` (keyed by
 * `account`, not `github_id`, so a person delete never sweeps it), mirrored in its Account
 * object's meta (`internal`). An internal account:
 * - has no weekly cap: no free or paid plan meter, no weekly token pools or dollar budgets, no
 *   trial, no queue, no allocator, no per-person provider rations (`Limits.unmetered`), and its
 *   tool key ignores the free tier's tool key switch (as a paying account's does);
 * - is served like an admin's requests in the spend figures (they count as admin spend, so they
 *   never use up the free tier's global weekly cap), and is not refused as an account-pooling
 *   router (it is a hosted service by design);
 * - still meets every other guard: rate limits, moderation, the GPT-6 trust gate and security
 *   checks, the provider credit, the kill switch;
 * - is refused by `POST /admin/people/:id/reset` and `/delete` (409 internal_account) before any
 *   Stripe or data work, and its Account object and Directory refuse the purge themselves.
 */

import type { Sql } from "./dashboard-data.js";

export const INTERNAL_ACCOUNT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS internal_accounts (
     account    INTEGER PRIMARY KEY,
     name       TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     created_by INTEGER NOT NULL
   )`,
];

/** The error code reset and delete answer for an internal account. */
export const INTERNAL_ACCOUNT_CODE = "internal_account";
export const INTERNAL_ACCOUNT_MESSAGE = "This is an internal service account: it can't be reset or deleted here.";

/** The longest name an internal account may have. */
export const INTERNAL_NAME_MAX = 64;

/** A name as given, trimmed; undefined when it isn't one (empty, too long, control characters). */
export function internalAccountName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  if (name.length === 0 || name.length > INTERNAL_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) return undefined;
  return name;
}

/** Thrown by the Account and Directory objects when asked to purge an internal account. */
export class InternalAccountError extends Error {
  constructor(account: number) {
    super(`Account ${account} is an internal service account: refusing to delete it.`);
    this.name = "InternalAccountError";
  }
}

/** Which of `accounts` are internal (an empty list for none). */
export function internalAmong(sql: Sql, accounts: readonly number[]): number[] {
  if (accounts.length === 0) return [];
  return sql
    .exec<{ account: number }>("SELECT account FROM internal_accounts WHERE account IN (SELECT value FROM json_each(?))", JSON.stringify(accounts))
    .toArray()
    .map((row) => row.account);
}

export function internalByName(sql: Sql, name: string): { account: number; name: string; createdAt: number } | undefined {
  const row = sql.exec<{ account: number; name: string; created_at: number }>("SELECT account, name, created_at FROM internal_accounts WHERE name = ?", name).toArray()[0];
  return row ? { account: row.account, name: row.name, createdAt: row.created_at } : undefined;
}
