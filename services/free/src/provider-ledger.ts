/**
 * The global provider-attempt ledger (ENG-514): one row per provider attempt, not per user
 * request. A retry, a failover or a fallback is its own attempt and its own row; a failed,
 * cancelled or abandoned attempt is a billable provider attempt and is costed too, never
 * assumed free.
 *
 * A row holds the account, plan, model and provider, the tokens, the models.ts rate version,
 * the actual cost at list rate before promo credits, the shadow cost the same attempt carries
 * under the normal plan meter, and their difference (incremental). `estimated` is 1 when the
 * provider reported no usage and an estimate was booked.
 */

import type { MeterSql } from "./plan-meter.js";

export const PROVIDER_LEDGER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS provider_attempts (
     id                INTEGER PRIMARY KEY AUTOINCREMENT,
     at                INTEGER NOT NULL,
     github_id         INTEGER NOT NULL,
     is_admin          INTEGER NOT NULL,
     plan              TEXT NOT NULL,
     model             TEXT NOT NULL,
     provider          TEXT NOT NULL,
     prompt_tokens     INTEGER NOT NULL,
     cached_tokens     INTEGER NOT NULL,
     completion_tokens INTEGER NOT NULL,
     rate_version      TEXT NOT NULL,
     actual_usd        REAL NOT NULL,
     reported_usd      REAL,
     shadow_usd        REAL NOT NULL,
     incremental_usd   REAL NOT NULL,
     status            TEXT NOT NULL,
     estimated         INTEGER NOT NULL,
     uncapped          INTEGER NOT NULL,
     internal          INTEGER NOT NULL,
     week_start        INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS provider_attempts_at ON provider_attempts (at)`,
  `CREATE INDEX IF NOT EXISTS provider_attempts_person ON provider_attempts (github_id, at)`,
  `CREATE INDEX IF NOT EXISTS provider_attempts_week ON provider_attempts (week_start)`,
];

/** One provider attempt, as the ledger stores it (camelCase; `id` is the table's own). */
export interface ProviderAttempt {
  at: number;
  githubId: number;
  isAdmin: boolean;
  plan: string;
  model: string;
  provider: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  rateVersion: string;
  actualUsd: number;
  reportedUsd: number | null;
  shadowUsd: number;
  incrementalUsd: number;
  status: string;
  estimated: number;
  uncapped: number;
  /** The ENG-566 internal-service-account flag (not the admin flag): admin reports split on it. */
  internal: number;
  weekStart: number;
}

/** Writes one attempt's row. One INSERT: a settle that runs twice never reaches here twice. */
export function recordProviderAttempt(sql: MeterSql, attempt: ProviderAttempt): void {
  sql.exec(
    `INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    attempt.at,
    attempt.githubId,
    attempt.isAdmin ? 1 : 0,
    attempt.plan,
    attempt.model,
    attempt.provider,
    attempt.promptTokens,
    attempt.cachedTokens,
    attempt.completionTokens,
    attempt.rateVersion,
    attempt.actualUsd,
    attempt.reportedUsd,
    attempt.shadowUsd,
    attempt.incrementalUsd,
    attempt.status,
    attempt.estimated,
    attempt.uncapped,
    attempt.internal ? 1 : 0,
    attempt.weekStart,
  );
}
