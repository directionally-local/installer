/**
 * ENG-807: the one-time move of the Standard DeepSeek model id from 1017 to 1214 in stored rows,
 * which MERGES instead of renaming. During the ENG-785 deploy new Workers talked to old Durable
 * Objects for ~5 minutes: the old objects wrote 1214-keyed rows beside the 1017 ones, so a plain
 * `UPDATE t SET model = 1214 WHERE model = 1017` collided on the primary key and threw from
 * blockConcurrencyWhile (upstream_last_ok in the Directory, model_usage in Account).
 *
 * Every table whose key includes the model id is merged here: counters are summed onto the 1214
 * row, state tables keep whichever row has the newer timestamp, and the 1017 rows are dropped.
 * Tables keyed by an id alone are a plain rename. Every step is idempotent, so a run that fails
 * partway (or an account that already committed the v1 marker before the rollback) can be retried
 * safely. The v2 marker records completion, but legacy rows written during rollback trigger
 * another merge on construction.
 */
import type { MeterSql } from "./plan-meter.js";
import { DEEPSEEK_ALIAS_MODEL, DEEPSEEK_MODEL, HY4_ALIAS_MODEL, HY4_MODEL } from "./models.js";

/** Records completion; never exempts residual legacy rows from a later merge. */
export const MODEL_ID_1214_V2 = "model_id_1214_v2";
/** ENG-1185: completion marker for the Hy4 Flash -> Hy4.1 Flash stored-row merge. */
export const MODEL_ID_HY4_V1 = "model_id_hy4_v1";

export interface ModelIdMigration {
  oldId: string;
  newId: string;
  /** Meta (Account) / settings (Directory) key set to '1' once the merge completed. */
  marker: string;
  /** Runtime-setting alias key fragment whose stored overrides move to their canonical setting. */
  aliasKeyNeedle?: string;
}

/** Every model-id move applied on Account and Directory construction, in order. */
export const MODEL_ID_MIGRATIONS: readonly ModelIdMigration[] = [
  { oldId: DEEPSEEK_ALIAS_MODEL, newId: DEEPSEEK_MODEL, marker: MODEL_ID_1214_V2, aliasKeyNeedle: "deepseek-v4.1-flash-1017" },
  { oldId: HY4_ALIAS_MODEL, newId: HY4_MODEL, marker: MODEL_ID_HY4_V1 },
];

/** All stored model columns touched by the Account migration, including grants and reservations. */
export const ACCOUNT_MODEL_COLUMNS = [
  ["model_usage", "model"], ["model_usage_daily", "model"],
  ["topup_usage", "model"], ["topup_usage_daily", "model"],
  ["budget_usage", "model"], ["reservations", "model"], ["topups", "model"],
  ["lapse_usage", "model"], ["lapse_usage_daily", "model"],
] as const;

/** Includes plain-id logs and asked_model: any old-code write must trigger reconciliation. */
export const DIRECTORY_MODEL_COLUMNS = [
  ["requests", "model"], ["requests", "asked_model"], ["provider_probes", "model"],
  ["use_descriptions", "model"], ["moderation_decisions", "model"], ["provider_attempts", "model"],
  ["upstream_model_daily", "model"], ["burn_daily", "model"], ["provider_refusals_daily", "model"],
  ["upstream_failure_minutes", "model"], ["user_error_minutes", "model"],
  ["upstream_last_ok", "model"], ["auto_pause", "model"], ["auto_pause_lift", "model"],
  ["performance_routing", "model"], ["poor_model_alert", "model"], ["user_error_notices", "model"],
  ["request_finance", "model"], ["allocator_decisions", "model"], ["conversation_provider", "model"],
  ["conversation_switches", "model"], ["tier_speed_routing", "model"], ["tier_speed_order", "model"],
  ["selector_shadow_state", "model"], ["selector_shadow_choice", "model"], ["selector_shadow_log", "model"],
  ["upstream_failure_observations", "model"], ["supplier_cost_daily", "model"],
] as const;

/** Identifiers come only from the static schema lists above; absent older columns are skipped. */
export function hasStoredModelId(sql: MeterSql, columns: readonly (readonly [string, string])[], oldId: string): boolean {
  return columns.some(([table, column]) => columnsOf(sql, table).includes(column)
    && sql.exec(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`, oldId).toArray().length > 0);
}

/** Non-model-column keys migrated by DirectoryObject must also invalidate the completion marker. */
export function hasLegacyDirectoryKeys(sql: MeterSql, oldId: string, overrideKeys: readonly string[]): boolean {
  if (sql.exec("SELECT 1 FROM share_weeks WHERE share LIKE ? LIMIT 1", `%:${oldId}`).toArray().length > 0) return true;
  if (sql.exec("SELECT 1 FROM settings WHERE key LIKE ? LIMIT 1", `cooldown:%:${oldId}`).toArray().length > 0) return true;
  return overrideKeys.some((key) => sql.exec("SELECT 1 FROM settings WHERE key = ? LIMIT 1", `override:${key}`).toArray().length > 0);
}

function columnsOf(sql: MeterSql, table: string): string[] {
  return sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((column) => column.name);
}

function hasColumns(sql: MeterSql, table: string, needed: readonly string[]): boolean {
  const columns = columnsOf(sql, table);
  return columns.includes("model") && needed.every((column) => columns.includes(column));
}

/**
 * Merges a table keyed by (`keyColumns`, model): rows for `oldId` are inserted onto `newId`,
 * summing `sums` on a conflict, then the `oldId` rows are deleted. A table without the expected
 * columns is skipped (older schemas).
 */
export function mergeModelRows(sql: MeterSql, table: string, keyColumns: readonly string[], sums: readonly string[], oldId: string, newId: string, carry: readonly string[] = []): void {
  if (!hasColumns(sql, table, [...keyColumns, ...sums, ...carry])) return;
  const columns = [...keyColumns, "model", ...carry, ...sums];
  const conflict = [...keyColumns, "model"].join(", ");
  const updates = sums.map((column) => `${column} = ${column} + excluded.${column}`).join(", ");
  const select = [...keyColumns, "?", ...carry, ...sums].join(", ");
  sql.exec(
    `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${select} FROM ${table} WHERE model = ? ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`,
    newId,
    oldId,
  );
  sql.exec(`DELETE FROM ${table} WHERE model = ?`, oldId);
}

/**
 * Merges a state table keyed by (`keyColumns`, model) where one row wins by its timestamp: the
 * newer `atColumn` stays (the old row replaces the new row's values when it is newer), and the
 * `oldId` rows are then gone. `copyColumns` are the other columns a newer old row carries over.
 */
export function mergeNewerAt(
  sql: MeterSql,
  table: string,
  keyColumns: readonly string[],
  atColumn: string,
  copyColumns: readonly string[],
  oldId: string,
  newId: string,
): void {
  if (!hasColumns(sql, table, [...keyColumns, atColumn, ...copyColumns])) return;
  const where = [...keyColumns.map((column) => `${column} = ?`), "model = ?"].join(" AND ");
  const oldRows = sql.exec<Record<string, unknown>>(`SELECT * FROM ${table} WHERE model = ?`, oldId).toArray();
  for (const row of oldRows) {
    const keys = keyColumns.map((column) => row[column]);
    const existing = sql.exec<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${where}`, ...keys, newId).toArray()[0];
    if (!existing) {
      sql.exec(`UPDATE ${table} SET model = ? WHERE ${where}`, newId, ...keys, oldId);
      continue;
    }
    if (Number(row[atColumn]) > Number(existing[atColumn])) {
      const carried = [atColumn, ...copyColumns];
      sql.exec(`UPDATE ${table} SET ${carried.map((column) => `${column} = ?`).join(", ")} WHERE ${where}`, ...carried.map((column) => row[column]), ...keys, newId);
    }
    sql.exec(`DELETE FROM ${table} WHERE ${where}`, ...keys, oldId);
  }
}

/**
 * A model-keyed log with no unique key (`user_error_notices`): keeps the rows of whichever id has
 * the newer timestamp and drops the other side's rows.
 */
export function keepNewerAtRows(sql: MeterSql, table: string, atColumn: string, oldId: string, newId: string): void {
  if (!hasColumns(sql, table, [atColumn])) return;
  const maxOf = (id: string) => sql.exec<{ at: number | null }>(`SELECT MAX(${atColumn}) AS at FROM ${table} WHERE model = ?`, id).toArray()[0]?.at;
  const oldMax = maxOf(oldId);
  if (oldMax === null || oldMax === undefined) return;
  const newMax = maxOf(newId);
  if (newMax === null || newMax === undefined || Number(oldMax) > Number(newMax)) {
    sql.exec(`DELETE FROM ${table} WHERE model = ?`, newId);
    sql.exec(`UPDATE ${table} SET model = ? WHERE model = ?`, newId, oldId);
  } else {
    sql.exec(`DELETE FROM ${table} WHERE model = ?`, oldId);
  }
}

/** A table keyed by an id alone (requests, probes, ledgers): a plain rename of the model column. */
export function renameModelRows(sql: MeterSql, table: string, column: string, oldId: string, newId: string): void {
  if (!columnsOf(sql, table).includes(column)) return;
  sql.exec(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, newId, oldId);
}

/**
 * The AccountObject's stored meters (model-keyed) and plain-id rows (reservations, topups): merges
 * the 1017 rows into 1214, summing counters, so no week's usage, top-up or grant is lost or hidden.
 */
export function migrateAccountModelId(sql: MeterSql, oldId: string, newId: string): void {
  mergeModelRows(sql, "model_usage", ["week_start"], ["counted", "prompt", "cached", "output", "requests", "failovers", "cost_usd", "trial_counted"], oldId, newId);
  mergeModelRows(sql, "model_usage_daily", ["day"], ["counted", "prompt", "cached", "output"], oldId, newId);
  mergeModelRows(sql, "topup_usage", ["week_start"], ["counted", "prompt", "cached", "output", "requests", "failovers"], oldId, newId);
  mergeModelRows(sql, "topup_usage_daily", ["day"], ["counted", "prompt", "cached", "output"], oldId, newId);
  mergeModelRows(sql, "budget_usage", ["week_start"], ["units"], oldId, newId);
  mergeModelRows(sql, "lapse_usage", ["lapse_start", "week_start"], ["counted", "prompt", "cached", "output", "requests", "failovers", "cost_usd", "trial_counted"], oldId, newId);
  mergeModelRows(sql, "lapse_usage_daily", ["lapse_start", "day"], ["counted", "prompt", "cached", "output"], oldId, newId);
  renameModelRows(sql, "reservations", "model", oldId, newId);
  renameModelRows(sql, "topups", "model", oldId, newId);
}

/**
 * The DirectoryObject's stored rows that name a model: plain-id logs rename, counters sum onto
 * the new id's row, state keeps the newer timestamp, share/cooldown/override keys move over.
 */
export function migrateDirectoryModelId(
  sql: MeterSql,
  oldId: string,
  newId: string,
  overrideKeys: ReadonlyArray<readonly [string, string]> = [],
): void {
  // Tables keyed by an id alone: a plain rename.
  for (const [table, column] of [
    ["requests", "model"], ["requests", "asked_model"], ["provider_probes", "model"],
    ["use_descriptions", "model"], ["moderation_decisions", "model"], ["provider_attempts", "model"],
    ["request_finance", "model"], ["allocator_decisions", "model"], ["conversation_provider", "model"],
    ["conversation_switches", "model"], ["selector_shadow_log", "model"],
  ] as const) renameModelRows(sql, table, column, oldId, newId);
  // Counters keyed with the model: summed onto the new row.
  mergeModelRows(sql, "upstream_model_daily", ["day", "upstream"], ["requests", "errors", "prompt_tokens", "cached_tokens", "completion_tokens", "credit_usd"], oldId, newId);
  mergeModelRows(sql, "burn_daily", ["day", "github_id", "provider"], ["requests", "prompt_tokens", "cached_tokens", "completion_tokens", "cost_usd"], oldId, newId, ["is_admin"]);
  mergeModelRows(sql, "provider_refusals_daily", ["day", "upstream", "status", "reason", "github_id"], ["n"], oldId, newId);
  mergeModelRows(sql, "upstream_failure_minutes", ["minute", "upstream"], ["requests", "failures"], oldId, newId);
  mergeModelRows(sql, "upstream_failure_observations", ["minute", "upstream"], ["timeouts", "content_timeouts", "provider_failures"], oldId, newId);
  mergeModelRows(sql, "supplier_cost_daily", ["day", "github_id", "is_admin", "upstream"], ["requests", "usd", "attempts", "attempts_usd"], oldId, newId);
  mergeModelRows(sql, "user_error_minutes", ["minute"], ["requests", "failures"], oldId, newId);
  // State keyed with the model: the newer timestamp stays.
  mergeNewerAt(sql, "upstream_last_ok", ["upstream"], "at", [], oldId, newId);
  mergeNewerAt(sql, "auto_pause", ["upstream"], "at", ["queue_id"], oldId, newId);
  mergeNewerAt(sql, "auto_pause_lift", ["upstream"], "lifted_at", [], oldId, newId);
  mergeNewerAt(sql, "performance_routing", [], "evaluated_at", ["active", "pending", "streak"], oldId, newId);
  mergeNewerAt(sql, "poor_model_alert", [], "at", [], oldId, newId);
  mergeNewerAt(sql, "tier_speed_routing", ["tier", "provider"], "evaluated_at", ["below", "streak", "tokens_per_second", "source", "samples", "measured_at"], oldId, newId);
  mergeNewerAt(sql, "tier_speed_order", ["tier"], "evaluated_at", ["first_choice", "backups"], oldId, newId);
  mergeNewerAt(sql, "selector_shadow_state", ["tier", "provider"], "evaluated_at", ["below", "streak", "tokens_per_second", "quality", "evidence_window", "source", "samples"], oldId, newId);
  mergeNewerAt(sql, "selector_shadow_choice", ["tier"], "updated_at", ["first_choice", "challenger", "streak", "switches", "dwell_holds", "evaluations", "since"], oldId, newId);
  keepNewerAtRows(sql, "user_error_notices", "at", oldId, newId);
  // share_weeks.share is "<provider>:<model id>": merge the week's totals onto the new share.
  const suffix = `:${oldId}`;
  for (const row of sql.exec<{ week_start: number; share: string; credit_usd: number; user_usd: number }>("SELECT week_start, share, credit_usd, user_usd FROM share_weeks WHERE share LIKE ?", `%${suffix}`).toArray()) {
    if (!row.share.endsWith(suffix)) continue;
    const newShare = row.share.slice(0, -suffix.length) + `:${newId}`;
    const exists = sql.exec("SELECT 1 FROM share_weeks WHERE week_start = ? AND share = ?", row.week_start, newShare).toArray().length > 0;
    if (exists) sql.exec("UPDATE share_weeks SET credit_usd = credit_usd + ?, user_usd = user_usd + ? WHERE week_start = ? AND share = ?", row.credit_usd, row.user_usd, row.week_start, newShare);
    else sql.exec("INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (?, ?, ?, ?)", row.week_start, newShare, row.credit_usd, row.user_usd);
    sql.exec("DELETE FROM share_weeks WHERE week_start = ? AND share = ?", row.week_start, row.share);
  }
  // Cooldown keys in settings: "cooldown:<provider>:<model id>"; keep the later time when both exist.
  for (const row of sql.exec<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE ?", `cooldown:%${suffix}`).toArray()) {
    if (!row.key.endsWith(suffix)) continue;
    const newKey = row.key.slice(0, -oldId.length) + newId;
    const existing = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", newKey).toArray()[0];
    if (existing) {
      sql.exec("UPDATE settings SET value = ? WHERE key = ?", String(Math.max(Number(existing.value) || 0, Number(row.value) || 0)), newKey);
      sql.exec("DELETE FROM settings WHERE key = ?", row.key);
    } else {
      sql.exec("UPDATE settings SET key = ? WHERE key = ?", newKey, row.key);
    }
  }
  // Stored overrides under the old setting names move to the canonical names.
  for (const [alias, canonical] of overrideKeys) {
    const oldKey = `override:${alias}`;
    const newKey = `override:${canonical}`;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", oldKey).toArray().length === 0) continue;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", newKey).toArray().length > 0) sql.exec("DELETE FROM settings WHERE key = ?", oldKey);
    else sql.exec("UPDATE settings SET key = ? WHERE key = ?", newKey, oldKey);
  }
}
