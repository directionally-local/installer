/**
 * ENG-1230: the SQLite layer of the FraudLevelObject (fraud-levels-object.ts).
 *
 * APPEND-ONLY: every classification is a new row in `fraud_level_changes`; nothing is ever
 * updated or deleted. The current level of an account is its newest row (by id). A reversal is
 * a new row naming the level it came from (`prev_level`), so the full history is the table.
 *
 * No Directory reads, no Directory writes, no blocking: this store only records a level.
 * No PII: account ids (acct_…), Stripe ids and reason codes only.
 */
import type { FraudAlert, FraudLevel } from "./fraud-scorer.js";

/** Longer than the bounded 3-second Slack request, shorter than a cron period. */
export const FRAUD_ALERT_LEASE_MS = 30_000;

export const FRAUD_LEVELS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS fraud_level_pending_alerts (
     key TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     count INTEGER NOT NULL,
     ids TEXT NOT NULL,
     window_start INTEGER NOT NULL,
     window_end INTEGER NOT NULL,
     token TEXT,
     lease_until INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS fraud_level_changes (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     account_id   TEXT NOT NULL,
     level        TEXT NOT NULL,
     prev_level   TEXT NOT NULL,
     reasons      TEXT NOT NULL,
     set_by       TEXT NOT NULL,
     at           INTEGER NOT NULL,
     account_type TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS fraud_level_account ON fraud_level_changes (account_id, id)`,
  `CREATE TABLE IF NOT EXISTS fraud_level_signals (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     kind       TEXT NOT NULL,
     ids        TEXT NOT NULL,
     amount_usd REAL,
     at         INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS fraud_level_signals_kind_at ON fraud_level_signals (kind, at)`,
  `CREATE TABLE IF NOT EXISTS fraud_card_fingerprints (
     fp_hash    TEXT NOT NULL,
     account_id TEXT NOT NULL,
     at         INTEGER NOT NULL,
     PRIMARY KEY (fp_hash, account_id)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS fraud_level_alerts (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     key        TEXT UNIQUE NOT NULL,
     kind       TEXT NOT NULL,
     count      INTEGER NOT NULL,
     ids        TEXT NOT NULL,
     window_start INTEGER NOT NULL,
     window_end   INTEGER NOT NULL,
     posted_at    INTEGER NOT NULL
   )`,
];

export interface FraudLevelChangeRow {
  id: number;
  account_id: string;
  level: FraudLevel;
  prev_level: FraudLevel;
  reasons: string[];
  set_by: string;
  at: number;
  account_type: string | null;
}

/** Minimal exec surface shared by the DO's sql and the tests' fake sql. */
export interface SqlLike {
  exec<T = Record<string, unknown>>(query: string, ...params: unknown[]): Iterable<T>;
}

/** The newest classification of one account, or undefined. */
export function currentFraudLevel(sql: SqlLike, accountId: string): FraudLevelChangeRow | undefined {
  const row = [...sql.exec<Record<string, unknown>>("SELECT id, account_id, level, prev_level, reasons, set_by, at, account_type FROM fraud_level_changes WHERE account_id = ? ORDER BY id DESC LIMIT 1", accountId)][0];
  return row ? hydrate(row) : undefined;
}

/** Every classification of one account, oldest first (the append-only history). */
export function fraudLevelHistory(sql: SqlLike, accountId: string): FraudLevelChangeRow[] {
  return [...sql.exec<Record<string, unknown>>("SELECT id, account_id, level, prev_level, reasons, set_by, at, account_type FROM fraud_level_changes WHERE account_id = ? ORDER BY id ASC", accountId)].map(hydrate);
}

/**
 * Appends a classification row. Returns the new row (with its id). The caller decides the level
 * and passes prev_level = the current level (or legitimate for a new account); a change that
 * repeats the current level with the same reasons is still appended only when the caller asks
 * (append-always is the safe default: every call is a new event, ids are deterministic on the
 * row id so a retried webhook cannot duplicate because the caller checks `fraudLevelEvent`.
 */
export function appendFraudLevel(
  sql: SqlLike,
  input: { accountId: string; level: FraudLevel; prevLevel: FraudLevel; reasons: readonly string[]; setBy: string; at: number; accountType?: string | null },
): FraudLevelChangeRow {
  const result = sql.exec("INSERT INTO fraud_level_changes (account_id, level, prev_level, reasons, set_by, at, account_type) VALUES (?, ?, ?, ?, ?, ?, ?)", input.accountId, input.level, input.prevLevel, JSON.stringify([...new Set(input.reasons)]), input.setBy, input.at, input.accountType ?? null);
  // Workers' DO sql returns the insert's rowid on the exec result; keep a fallback for a shim
  // that does not: read the newest row's id for this account.
  const lastId = Number((result as unknown as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);
  const id = lastId > 0 ? lastId : Number([...sql.exec<{ id: number }>("SELECT MAX(id) AS id FROM fraud_level_changes WHERE account_id = ?", input.accountId)][0]?.id ?? 0);
  return { id, account_id: input.accountId, level: input.level, prev_level: input.prevLevel, reasons: [...new Set(input.reasons)], set_by: input.setBy, at: input.at, account_type: input.accountType ?? null };
}

function hydrate(row: Record<string, unknown>): FraudLevelChangeRow {
  let reasons: string[] = [];
  try {
    const parsed = JSON.parse(String(row.reasons ?? "[]"));
    if (Array.isArray(parsed)) reasons = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    reasons = [];
  }
  return {
    id: Number(row.id),
    account_id: String(row.account_id),
    level: String(row.level) as FraudLevel,
    prev_level: String(row.prev_level) as FraudLevel,
    reasons,
    set_by: String(row.set_by),
    at: Number(row.at),
    account_type: row.account_type === null || row.account_type === undefined ? null : String(row.account_type),
  };
}

/** Persist the original payload before delivery; retries never depend on the signal window. */
export function enqueueFraudAlerts(sql: SqlLike, alerts: readonly FraudAlert[]): void {
  for (const alert of alerts) {
    sql.exec("INSERT OR IGNORE INTO fraud_level_pending_alerts (key, kind, count, ids, window_start, window_end) SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM fraud_level_alerts WHERE key = ?)", alert.key, alert.kind, alert.count, JSON.stringify(alert.ids), alert.windowStart, alert.windowEnd, alert.key);
  }
}

export function pendingFraudAlerts(sql: SqlLike): FraudAlert[] {
  return [...sql.exec<{ key: string; kind: FraudAlert["kind"]; count: number; ids: string; window_start: number; window_end: number }>("SELECT key, kind, count, ids, window_start, window_end FROM fraud_level_pending_alerts ORDER BY window_end, key LIMIT 100")]
    .map((row) => ({ key: row.key, kind: row.kind, count: row.count, ids: JSON.parse(row.ids) as string[], windowStart: row.window_start, windowEnd: row.window_end }));
}

/** Call in a synchronous transaction: cooldown and lease ownership are decided together. */
export function claimFraudAlert(sql: SqlLike, input: { key: string; at: number; cooldownMs: number }): string | null {
  const row = [...sql.exec<{ kind: string; lease_until: number }>("SELECT kind, lease_until FROM fraud_level_pending_alerts WHERE key = ?", input.key)][0];
  if (!row || row.lease_until > input.at) return null;
  if (input.cooldownMs > 0) {
    const last = lastFraudAlertAt(sql, row.kind);
    if (last > 0 && input.at - last < input.cooldownMs) {
      // Successful-delivery cooldown intentionally suppresses this unleased window;
      // failed deliveries without a successful cooldown stay pending for retry.
      sql.exec("DELETE FROM fraud_level_pending_alerts WHERE key = ?", input.key);
      return null;
    }
    // A different window of this kind must not race an in-flight post past the cooldown.
    if ([...sql.exec("SELECT key FROM fraud_level_pending_alerts WHERE kind = ? AND lease_until > ? LIMIT 1", row.kind, input.at)].length > 0) return null;
  }
  const token = crypto.randomUUID();
  sql.exec("UPDATE fraud_level_pending_alerts SET token = ?, lease_until = ? WHERE key = ?", token, input.at + FRAUD_ALERT_LEASE_MS, input.key);
  return token;
}

/** Only a successful delivery by the current, unexpired owner writes posted history. */
export function acknowledgeFraudAlert(sql: SqlLike, input: { key: string; token: string; at: number }): boolean {
  const owned = [...sql.exec("SELECT key FROM fraud_level_pending_alerts WHERE key = ? AND token = ? AND lease_until > ?", input.key, input.token, input.at)].length > 0;
  if (!owned) return false;
  sql.exec("INSERT INTO fraud_level_alerts (key, kind, count, ids, window_start, window_end, posted_at) SELECT key, kind, count, ids, window_start, window_end, ? FROM fraud_level_pending_alerts WHERE key = ? AND token = ?", input.at, input.key, input.token);
  sql.exec("DELETE FROM fraud_level_pending_alerts WHERE key = ? AND token = ?", input.key, input.token);
  return true;
}

/** Retain the payload for retry, but never release a replacement owner's lease. */
export function releaseFraudAlert(sql: SqlLike, input: { key: string; token: string }): void {
  sql.exec("UPDATE fraud_level_pending_alerts SET token = NULL, lease_until = 0 WHERE key = ? AND token = ?", input.key, input.token);
}

/** One signal event for the 5-minute alert windows (failed payment, CVC fail, small first charge, card reuse, suspected). Opaque ids only. Sign-up signals (network burst, GitHub age) are out of scope for this PR. */
export type FraudSignalKind = "failed_payment" | "cvc_fail" | "small_first_charge" | "card_across_accounts" | "suspected" | "failed_attempt_card";

export function recordFraudSignal(sql: SqlLike, input: { kind: FraudSignalKind; ids: readonly string[]; amountUsd?: number | null; at: number }): void {
  sql.exec("INSERT INTO fraud_level_signals (kind, ids, amount_usd, at) VALUES (?, ?, ?, ?)", input.kind, JSON.stringify(input.ids), input.amountUsd ?? null, input.at);
}

/** The signal counts of a window [start, end): one count per alert kind plus the distinct ids. */
export interface FraudWindowCountsResult {
  windowStart: number;
  windowEnd: number;
  failedPayments: number;
  cvcFails: number;
  smallFirstCharges: number;
  cardAcrossAccounts: number;
  newSuspected: number;
  /** Failed attempts per card with no account to count (never the card-used-across-accounts counter). */
  failedAttemptsByCard: number;
  /** Ids per alert kind (only the kind's own rows), so an alert never lists unrelated accounts. */
  idsByKind: Record<"failed_payment_spike" | "cvc_fail_spike" | "small_charge_burst" | "card_across_accounts" | "suspected_jump", string[]>;
}

const ALERT_KIND_OF_SIGNAL: Partial<Record<FraudSignalKind, keyof FraudWindowCountsResult["idsByKind"]>> = {
  failed_payment: "failed_payment_spike",
  cvc_fail: "cvc_fail_spike",
  small_first_charge: "small_charge_burst",
  card_across_accounts: "card_across_accounts",
  suspected: "suspected_jump",
};

export function fraudWindowCounts(sql: SqlLike, start: number, end: number): FraudWindowCountsResult {
  const rows = [...sql.exec<{ kind: string; ids: string }>("SELECT kind, ids FROM fraud_level_signals WHERE at >= ? AND at < ?", start, end)];
  const count = (kind: FraudSignalKind): number => rows.filter((r) => r.kind === kind).length;
  const idsByKind: FraudWindowCountsResult["idsByKind"] = { failed_payment_spike: [], cvc_fail_spike: [], small_charge_burst: [], card_across_accounts: [], suspected_jump: [] };
  for (const r of rows) {
    const alertKind = ALERT_KIND_OF_SIGNAL[r.kind as FraudSignalKind];
    if (!alertKind) continue;
    try {
      for (const id of JSON.parse(r.ids) as unknown[]) if (typeof id === "string" && !idsByKind[alertKind].includes(id) && idsByKind[alertKind].length < 12) idsByKind[alertKind].push(id);
    } catch {
      // skip a malformed row
    }
  }
  return {
    windowStart: start,
    windowEnd: end,
    failedPayments: count("failed_payment"),
    cvcFails: count("cvc_fail"),
    smallFirstCharges: count("small_first_charge"),
    cardAcrossAccounts: count("card_across_accounts"),
    newSuspected: count("suspected"),
    failedAttemptsByCard: count("failed_attempt_card"),
    idsByKind,
  };
}

/** Drops signal rows older than the keep window (called by the 5-minute tick). */
export function pruneFraudSignals(sql: SqlLike, before: number): void {
  sql.exec("DELETE FROM fraud_level_signals WHERE at < ?", before);
}

/**
 * ENG-1230: record that `accountId` paid with a card fingerprint hash (never the raw fingerprint).
 * Returns the distinct accounts now seen on that card (within `windowMs` of `at`), so the caller
 * can flag card reuse across accounts. No Directory read: the ledger counts its own rows.
 */
export function recordCardFingerprint(sql: SqlLike, input: { fpHash: string; accountId: string; at: number; windowMs?: number }): number {
  sql.exec("INSERT OR IGNORE INTO fraud_card_fingerprints (fp_hash, account_id, at) VALUES (?, ?, ?)", input.fpHash, input.accountId, input.at);
  const since = input.at - (input.windowMs ?? 7 * 86_400_000);
  const rows = [...sql.exec<{ n: number }>("SELECT COUNT(DISTINCT account_id) AS n FROM fraud_card_fingerprints WHERE fp_hash = ? AND at >= ?", input.fpHash, since)];
  return Number(rows[0]?.n ?? 0);
}

/** The card fingerprint hash's distinct accounts (most recent first, capped), for the `card_across_accounts` alert ids. */
export function cardFingerprintAccounts(sql: SqlLike, fpHash: string, at: number, windowMs?: number): string[] {
  const since = at - (windowMs ?? 7 * 86_400_000);
  return [...sql.exec<{ account_id: string }>("SELECT DISTINCT account_id FROM fraud_card_fingerprints WHERE fp_hash = ? AND at >= ? ORDER BY account_id LIMIT 12", fpHash, since)].map((r) => r.account_id);
}

/** The most recent classification changes (newest first, capped), for the admin view. */
export function recentFraudChanges(sql: SqlLike, limit = 50): FraudLevelChangeRow[] {
  const n = Math.max(1, Math.min(200, Math.floor(limit)));
  return [...sql.exec<Record<string, unknown>>("SELECT id, account_id, level, prev_level, reasons, set_by, at, account_type FROM fraud_level_changes ORDER BY id DESC LIMIT ?", n)].map(hydrate);
}

/** The most recent alerts posted (newest first), for the admin view. */
export function recentFraudAlerts(sql: SqlLike, limit = 20): Array<{ key: string; kind: string; count: number; window_start: number; window_end: number; posted_at: number }> {
  const n = Math.max(1, Math.min(100, Math.floor(limit)));
  return [...sql.exec<{ key: string; kind: string; count: number; window_start: number; window_end: number; posted_at: number }>("SELECT key, kind, count, window_start, window_end, posted_at FROM fraud_level_alerts ORDER BY posted_at DESC, id DESC LIMIT ?", n)];
}

/** The time the last alert of this kind was posted (0 when never). */
export function lastFraudAlertAt(sql: SqlLike, kind: string): number {
  return Number([...sql.exec<{ at: number | null }>("SELECT MAX(posted_at) AS at FROM fraud_level_alerts WHERE kind = ?", kind)][0]?.at ?? 0);
}

/** How many accounts are currently suspected or confirmed (for the jump alert and the admin view). */
export function countByLevel(sql: SqlLike, level: FraudLevel): number {
  const rows = [...sql.exec<{ account_id: string; level: string }>("SELECT c.account_id, c.level FROM fraud_level_changes c JOIN (SELECT account_id, MAX(id) AS id FROM fraud_level_changes GROUP BY account_id) m ON m.id = c.id")];
  return rows.filter((r) => r.level === level).length;
}
