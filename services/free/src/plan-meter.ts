/**
 * The per-model meters of one account (AccountObject's storage): what each model used this week
 * in counted and real tokens, per day, per tool, how many requests a backup provider or a
 * fallback model served, and the GPT-6 launch bonus's dollars. Plain functions over the Durable
 * Object's SQL so the account object only calls them (no logic of its own here).
 *
 * Weeks are Monday 00:00 UTC (week.ts). Rows older than METER_KEEP_DAYS are pruned as they roll.
 */

import { DAY_MS, dayStart, weekStart } from "./week.js";
import { realisticPromptTokens, type Usage } from "./quota.js";
import { BUDGET_MODELS, BUDGET_UNITS, PLAN_CACHED_SHARE, PLAN_MODEL_KEYS, PLAN_MODEL_RATES, type PlanTier, isPaidPlan } from "./plans.js";

/** What the meters need of `ctx.storage.sql`. */
export interface MeterSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

/** Days of per-day and per-week rows kept: this week and the four before it. */
export const METER_KEEP_DAYS = 35;

export const METER_SCHEMA = [
  // Per model per week. `counted` is what plan limits are enforced on (quota.ts chargedTokens);
  // prompt (cached included), cached and output are the real tokens.
  `CREATE TABLE IF NOT EXISTS model_usage (
     week_start INTEGER NOT NULL,
     model      TEXT NOT NULL,
     counted    INTEGER NOT NULL DEFAULT 0,
     prompt     INTEGER NOT NULL DEFAULT 0,
     cached     INTEGER NOT NULL DEFAULT 0,
     output     INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0,
     failovers  INTEGER NOT NULL DEFAULT 0,
     cost_usd   REAL NOT NULL DEFAULT 0,
     trial_counted INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, model)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS model_usage_daily (
     day     INTEGER NOT NULL,
     model   TEXT NOT NULL,
     counted INTEGER NOT NULL DEFAULT 0,
     prompt  INTEGER NOT NULL DEFAULT 0,
     cached  INTEGER NOT NULL DEFAULT 0,
     output  INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, model)
   ) WITHOUT ROWID`,
  // Per tool per week: "autopilot", "claude-code", "opencode", "pi", "codex", "grok", or "tool:<name>" (tool-keys.ts).
  `CREATE TABLE IF NOT EXISTS tool_usage (
     week_start INTEGER NOT NULL,
     tool       TEXT NOT NULL,
     counted    INTEGER NOT NULL DEFAULT 0,
     real       INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, tool)
   ) WITHOUT ROWID`,
  // Display-only top-up meters (ENG-689): what grants and top-up packs paid, never read by cap math.
  `CREATE TABLE IF NOT EXISTS topup_usage (
     week_start INTEGER NOT NULL,
     model      TEXT NOT NULL,
     counted    INTEGER NOT NULL DEFAULT 0,
     prompt     INTEGER NOT NULL DEFAULT 0,
     cached     INTEGER NOT NULL DEFAULT 0,
     output     INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0,
     failovers  INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, model)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS topup_usage_daily (
     day     INTEGER NOT NULL,
     model   TEXT NOT NULL,
     counted INTEGER NOT NULL DEFAULT 0,
     prompt  INTEGER NOT NULL DEFAULT 0,
     cached  INTEGER NOT NULL DEFAULT 0,
     output  INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, model)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS topup_tool_usage (
     week_start INTEGER NOT NULL,
     tool       TEXT NOT NULL,
     counted    INTEGER NOT NULL DEFAULT 0,
     real       INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, tool)
   ) WITHOUT ROWID`,
  // The shared weekly budget actually drawn, per week and per requested budget model (ENG-428):
  // counted tokens x the model's rate x BUDGET_UNITS, so the rates' fractions stay whole.
  `CREATE TABLE IF NOT EXISTS budget_usage (
     week_start INTEGER NOT NULL,
     model      TEXT NOT NULL,
     units      INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, model)
   ) WITHOUT ROWID`,
  // The GPT-6 launch bonus's dollars per week (gpt6-bonus.ts), apart from every plan meter.
  `CREATE TABLE IF NOT EXISTS bonus_usage (
     week_start INTEGER PRIMARY KEY,
     usd        REAL NOT NULL DEFAULT 0
   )`,
  // Notices shown once per week (the 80% warning per model): claimed here so only one request shows it.
  `CREATE TABLE IF NOT EXISTS plan_notices (
     week_start INTEGER NOT NULL,
     key        TEXT NOT NULL,
     PRIMARY KEY (week_start, key)
   ) WITHOUT ROWID`,
  // ENG-719: one-time in-tool grant notices, claimed once per grant id ever.
  `CREATE TABLE IF NOT EXISTS grant_notices (
     grant_id TEXT PRIMARY KEY,
     shown_at INTEGER NOT NULL
   )`,
  // ENG-317: the week's settled real DeepSeek tokens (the gate) and the plan-mix dollar cost of
  // them (the admin margin view only).
  `CREATE TABLE IF NOT EXISTS plan_cost_usage (
     week_start  INTEGER PRIMARY KEY,
     real_tokens REAL NOT NULL DEFAULT 0,
     usd         REAL NOT NULL DEFAULT 0
   )`,
  // ENG-317: what the real-token guard did this week, per plan: would-stops (observe) and stops (enforce).
  `CREATE TABLE IF NOT EXISTS cost_guard (
     week_start INTEGER NOT NULL,
     plan       TEXT NOT NULL,
     would_stop INTEGER NOT NULL DEFAULT 0,
     stops      INTEGER NOT NULL DEFAULT 0,
     last_at    INTEGER,
     PRIMARY KEY (week_start, plan)
   ) WITHOUT ROWID`,
  // ENG-942: per-key weekly real-token usage (prompt + completion), reset with the account week.
  `CREATE TABLE IF NOT EXISTS key_usage (
     week_start INTEGER NOT NULL,
     key_id     TEXT NOT NULL,
     real       INTEGER NOT NULL DEFAULT 0,
     counted    INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, key_id)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS conversation_cache (
     conversation_key TEXT PRIMARY KEY,
     week_start       INTEGER NOT NULL,
     prompt_tokens    INTEGER NOT NULL,
     cached_tokens    INTEGER NOT NULL,
     provider         TEXT NOT NULL,
     at               INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS cache_health (
     week_start INTEGER NOT NULL,
     provider   TEXT NOT NULL,
     requests   INTEGER NOT NULL DEFAULT 0,
     cold       INTEGER NOT NULL DEFAULT 0,
     hit        INTEGER NOT NULL DEFAULT 0,
     miss       INTEGER NOT NULL DEFAULT 0,
     failover   INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, provider)
   ) WITHOUT ROWID`,
  // ENG-872: a paid account that lapses to Free while Stripe retries its failed renewal is held
  // to the Free plan's weekly cap on its own counter, starting fresh at the lapse, so pre-lapse
  // paid usage never counts against the Free fallback and lapse usage never lands on the paid
  // week (model_usage, budget_usage, plan_cost_usage). Keyed by the lapse's start so a new lapse
  // starts at 0, and by week so it resets with the Free week (Monday 00:00 UTC).
  `CREATE TABLE IF NOT EXISTS lapse_usage (
     lapse_start INTEGER NOT NULL,
     week_start  INTEGER NOT NULL,
     model       TEXT NOT NULL,
     counted     INTEGER NOT NULL DEFAULT 0,
     prompt      INTEGER NOT NULL DEFAULT 0,
     cached      INTEGER NOT NULL DEFAULT 0,
     output      INTEGER NOT NULL DEFAULT 0,
     requests    INTEGER NOT NULL DEFAULT 0,
     failovers   INTEGER NOT NULL DEFAULT 0,
     cost_usd    REAL NOT NULL DEFAULT 0,
     trial_counted INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (lapse_start, week_start, model)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS lapse_usage_daily (
     lapse_start INTEGER NOT NULL,
     day         INTEGER NOT NULL,
     model       TEXT NOT NULL,
     counted     INTEGER NOT NULL DEFAULT 0,
     prompt      INTEGER NOT NULL DEFAULT 0,
     cached      INTEGER NOT NULL DEFAULT 0,
     output      INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (lapse_start, day, model)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS lapse_tool_usage (
     lapse_start INTEGER NOT NULL,
     week_start  INTEGER NOT NULL,
     tool        TEXT NOT NULL,
     counted     INTEGER NOT NULL DEFAULT 0,
     real        INTEGER NOT NULL DEFAULT 0,
     requests    INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (lapse_start, week_start, tool)
   ) WITHOUT ROWID`,
];

/** One settled request, as the meters record it. */
export interface MeterRecord {
  model: string;
  counted: number;
  usage: Usage | undefined;
  costUsd: number;
  /** The client: "autopilot", a harness, or "tool:<name>". */
  tool: string;
  /** A backup provider or a fallback model served it. */
  failover: boolean;
  /** Paid from the GPT-6 launch bonus. */
  bonus: boolean;
  /** Held to a free trial (trials.ts): shown in the week's usage, never counted against the plan's weekly limit. */
  trial?: boolean;
  /**
   * The budget model the person asked for and its rate (ENG-428): the budget is drawn at the
   * requested model's rate, not the fallback's. Undefined when the request isn't a budget model.
   */
  budget: { model: string; rate: number } | undefined;
  now: number;
}

/** Adds `model_usage.trial_counted` to meters made before trials (AccountObject's constructor). */
export function migrateMeters(sql: MeterSql): void {
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('model_usage')").toArray().map((column) => column.name);
  if (!columns.includes("trial_counted")) sql.exec("ALTER TABLE model_usage ADD COLUMN trial_counted INTEGER NOT NULL DEFAULT 0");
}

export function recordMeter(sql: MeterSql, record: MeterRecord): void {
  const week = weekStart(record.now);
  const day = dayStart(record.now);
  const prompt = record.usage?.promptTokens ?? 0;
  const cached = record.usage?.cachedTokens ?? 0;
  const output = record.usage?.completionTokens ?? 0;
  const counted = Math.max(0, Math.round(record.counted));
  sql.exec(
    `INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT (week_start, model) DO UPDATE SET counted = counted + excluded.counted, prompt = prompt + excluded.prompt, cached = cached + excluded.cached,
       output = output + excluded.output, requests = requests + 1, failovers = failovers + excluded.failovers, cost_usd = cost_usd + excluded.cost_usd,
       trial_counted = trial_counted + excluded.trial_counted`,
    week,
    record.model,
    counted,
    prompt,
    cached,
    output,
    record.failover ? 1 : 0,
    Math.max(0, record.costUsd),
    record.trial ? counted : 0,
  );
  sql.exec(
    `INSERT INTO model_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, model) DO UPDATE SET counted = counted + excluded.counted, prompt = prompt + excluded.prompt, cached = cached + excluded.cached, output = output + excluded.output`,
    day,
    record.model,
    counted,
    prompt,
    cached,
    output,
  );
  sql.exec(
    `INSERT INTO tool_usage (week_start, tool, counted, real, requests) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (week_start, tool) DO UPDATE SET counted = counted + excluded.counted, real = real + excluded.real, requests = requests + 1`,
    week,
    record.tool,
    counted,
    prompt + output,
  );
  if (record.budget) {
    sql.exec(
      "INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, ?) ON CONFLICT (week_start, model) DO UPDATE SET units = units + excluded.units",
      week,
      record.budget.model,
      Math.round(counted * record.budget.rate * BUDGET_UNITS),
    );
  }
  if (record.bonus && record.costUsd > 0) {
    sql.exec("INSERT INTO bonus_usage (week_start, usd) VALUES (?, ?) ON CONFLICT (week_start) DO UPDATE SET usd = usd + excluded.usd", week, record.costUsd);
  }
}

/**
 * ENG-872: records a request served under the Free lapse (a failed renewal being retried) in its
 * own lapse meter. Nothing goes into model_usage, budget_usage or plan_cost_usage: the paid
 * week's meters stay the pre-lapse paid usage only, so a later restore resumes the week exactly
 * where it was. `budget` and `bonus` are ignored (a lapse serves Free, not a paid budget).
 */
export function recordLapseMeter(sql: MeterSql, lapseStart: number, record: MeterRecord): void {
  const week = weekStart(record.now);
  const day = dayStart(record.now);
  const prompt = record.usage?.promptTokens ?? 0;
  const cached = record.usage?.cachedTokens ?? 0;
  const output = record.usage?.completionTokens ?? 0;
  const counted = Math.max(0, Math.round(record.counted));
  sql.exec(
    `INSERT INTO lapse_usage (lapse_start, week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0)
     ON CONFLICT (lapse_start, week_start, model) DO UPDATE SET counted = counted + excluded.counted, prompt = prompt + excluded.prompt, cached = cached + excluded.cached,
       output = output + excluded.output, requests = requests + 1, failovers = failovers + excluded.failovers, cost_usd = cost_usd + excluded.cost_usd`,
    lapseStart,
    week,
    record.model,
    counted,
    prompt,
    cached,
    output,
    record.failover ? 1 : 0,
    Math.max(0, record.costUsd),
  );
  sql.exec(
    `INSERT INTO lapse_usage_daily (lapse_start, day, model, counted, prompt, cached, output) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (lapse_start, day, model) DO UPDATE SET counted = counted + excluded.counted, prompt = prompt + excluded.prompt, cached = cached + excluded.cached, output = output + excluded.output`,
    lapseStart,
    day,
    record.model,
    counted,
    prompt,
    cached,
    output,
  );
  sql.exec(
    `INSERT INTO lapse_tool_usage (lapse_start, week_start, tool, counted, real, requests) VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT (lapse_start, week_start, tool) DO UPDATE SET counted = counted + excluded.counted, real = real + excluded.real, requests = requests + 1`,
    lapseStart,
    week,
    record.tool,
    counted,
    prompt + output,
  );
}

/**
 * Records a request paid from a bonus grant or top-up pack (ENG-689) in the display-only top-up
 * meters: the same math and columns as recordMeter's first inserts, never the plan's meters.
 */
export function recordTopupMeter(sql: MeterSql, record: MeterRecord): void {
  const week = weekStart(record.now);
  const day = dayStart(record.now);
  const prompt = record.usage?.promptTokens ?? 0;
  const cached = record.usage?.cachedTokens ?? 0;
  const output = record.usage?.completionTokens ?? 0;
  const counted = Math.max(0, Math.round(record.counted));
  sql.exec(
    `INSERT INTO topup_usage (week_start, model, counted, prompt, cached, output, requests, failovers) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT (week_start, model) DO UPDATE SET counted = counted + excluded.counted, prompt = prompt + excluded.prompt, cached = cached + excluded.cached,
       output = output + excluded.output, requests = requests + 1, failovers = failovers + excluded.failovers`,
    week,
    record.model,
    counted,
    prompt,
    cached,
    output,
    record.failover ? 1 : 0,
  );
  sql.exec(
    `INSERT INTO topup_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, model) DO UPDATE SET counted = counted + excluded.counted, prompt = prompt + excluded.prompt, cached = cached + excluded.cached, output = output + excluded.output`,
    day,
    record.model,
    counted,
    prompt,
    cached,
    output,
  );
  sql.exec(
    `INSERT INTO topup_tool_usage (week_start, tool, counted, real, requests) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (week_start, tool) DO UPDATE SET counted = counted + excluded.counted, real = real + excluded.real, requests = requests + 1`,
    week,
    record.tool,
    counted,
    prompt + output,
  );
}

/** ENG-942: adds one settled request's real and counted tokens to a key's week. */
export function recordKeyUsage(sql: MeterSql, keyId: string, now: number, real: number, counted: number): void {
  sql.exec(
    `INSERT INTO key_usage (week_start, key_id, real, counted, requests) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (week_start, key_id) DO UPDATE SET real = real + excluded.real, counted = counted + excluded.counted, requests = requests + 1`,
    weekStart(now),
    keyId,
    Math.max(0, Math.round(real)),
    Math.max(0, Math.round(counted)),
  );
}

/** ENG-942: this week's real and counted tokens and request count per key id. */
export function keyUsageThisWeek(sql: MeterSql, now: number): Record<string, { real: number; counted: number; requests: number }> {
  const rows = sql.exec<{ key_id: string; real: number; counted: number; requests: number }>("SELECT key_id, real, counted, requests FROM key_usage WHERE week_start = ?", weekStart(now)).toArray();
  const usage: Record<string, { real: number; counted: number; requests: number }> = {};
  for (const row of rows) usage[row.key_id] = { real: row.real, counted: row.counted, requests: row.requests };
  return usage;
}

/** Drops rows older than METER_KEEP_DAYS. */
export function pruneMeters(sql: MeterSql, now: number): void {
  const cutoff = dayStart(now) - METER_KEEP_DAYS * DAY_MS;
  const weekCutoff = weekStart(cutoff);
  sql.exec("DELETE FROM model_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM model_usage_daily WHERE day < ?", cutoff);
  sql.exec("DELETE FROM tool_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM topup_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM topup_usage_daily WHERE day < ?", cutoff);
  sql.exec("DELETE FROM topup_tool_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM budget_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM bonus_usage WHERE week_start < ?", weekCutoff);
  // The week's pro-rata upgrade extra (ENG-416) is week-scoped too: old weeks are dropped.
  sql.exec("DELETE FROM plan_extra WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM plan_cost_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM cost_guard WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM key_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM lapse_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM lapse_usage_daily WHERE day < ?", cutoff);
  sql.exec("DELETE FROM lapse_tool_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM deepseek_test_spend WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM deepseek_test_usage WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM conversation_cache WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM cache_health WHERE week_start < ?", weekCutoff);
  sql.exec("DELETE FROM plan_notices WHERE week_start < ?", weekStart(now));
}

/**
 * Admin credit: takes up to `counted` tokens off this week's counted usage on one model (never
 * below the free trial's share, which the plan's limit leaves out anyway). Real-token columns are
 * left as they were: they record what was processed. Returns the counted tokens taken off.
 */
export function creditMeter(sql: MeterSql, model: string, counted: number, now: number): number {
  const row = sql.exec<{ counted: number; trial_counted: number }>("SELECT counted, trial_counted FROM model_usage WHERE week_start = ? AND model = ?", weekStart(now), model).toArray()[0];
  if (!row) return 0;
  const take = Math.min(Math.max(0, Math.round(counted)), Math.max(0, row.counted - row.trial_counted));
  if (take > 0) sql.exec("UPDATE model_usage SET counted = counted - ? WHERE week_start = ? AND model = ?", take, weekStart(now), model);
  return take;
}

/** Counted tokens this week on one model, held to the plan's limit: a free trial's usage left out. */
export function countedThisWeek(sql: MeterSql, model: string, now: number): number {
  const row = sql.exec<{ counted: number; trial_counted: number }>("SELECT counted, trial_counted FROM model_usage WHERE week_start = ? AND model = ?", weekStart(now), model).toArray()[0];
  return row ? Math.max(0, row.counted - row.trial_counted) : 0;
}

/** ENG-872: counted tokens this week on one model under the current Free lapse (its own counter). */
export function lapseCountedThisWeek(sql: MeterSql, lapseStart: number, model: string, now: number): number {
  const row = sql.exec<{ counted: number }>("SELECT counted FROM lapse_usage WHERE lapse_start = ? AND week_start = ? AND model = ?", lapseStart, weekStart(now), model).toArray()[0];
  return row ? Math.max(0, row.counted) : 0;
}

/**
 * This week's cache share over every model (ENG-490): cached prompt tokens ÷ prompt tokens, the
 * same ratio the account page's `cachingShare` shows. Null with no prompt tokens this week.
 */
export function weekCacheShare(sql: MeterSql, now: number): number | null {
  const row = sql.exec<{ prompt: number | null; cached: number | null }>("SELECT SUM(prompt) AS prompt, SUM(cached) AS cached FROM model_usage WHERE week_start = ?", weekStart(now)).toArray()[0];
  const prompt = row?.prompt ?? 0;
  if (!(prompt > 0)) return null;
  return Math.min(1, Math.max(0, (row?.cached ?? 0) / prompt));
}

/**
 * This week's budget units actually drawn (ENG-428), or undefined when the week has no
 * budget_usage row at all (a week from before the table shipped: the caller computes it).
 */
export function budgetUsageUnits(sql: MeterSql, now: number): number | undefined {
  const rows = sql.exec<{ units: number }>("SELECT units FROM budget_usage WHERE week_start = ?", weekStart(now)).toArray();
  return rows.length === 0 ? undefined : rows.reduce((total, row) => total + row.units, 0);
}

/**
 * Fills budget_usage for weeks recorded before it shipped (ENG-428): each week with model_usage
 * rows but no budget_usage rows gets one row per budget model present, at that model's rate, so
 * an old week reads exactly as planBudgetUsed computed it before (the served model's meter).
 */
export function backfillBudgetUsage(sql: MeterSql): void {
  const weeks = sql.exec<{ week_start: number }>("SELECT DISTINCT week_start FROM model_usage WHERE week_start NOT IN (SELECT week_start FROM budget_usage)").toArray();
  for (const { week_start } of weeks) {
    for (const key of BUDGET_MODELS) {
      const row = sql.exec<{ counted: number; trial_counted: number }>("SELECT counted, trial_counted FROM model_usage WHERE week_start = ? AND model = ?", week_start, PLAN_MODEL_KEYS[key]).toArray()[0];
      if (!row) continue;
      const units = Math.round((row.counted - row.trial_counted) * PLAN_MODEL_RATES[key] * BUDGET_UNITS);
      sql.exec(
        "INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, ?) ON CONFLICT (week_start, model) DO UPDATE SET units = units + excluded.units",
        week_start,
        PLAN_MODEL_KEYS[key],
        units,
      );
    }
  }
}

/** The bonus dollars spent this week. */
export function bonusUsdThisWeek(sql: MeterSql, now: number): number {
  return sql.exec<{ usd: number }>("SELECT usd FROM bonus_usage WHERE week_start = ?", weekStart(now)).toArray()[0]?.usd ?? 0;
}

// ─── The weekly real-token guard (ENG-317) ───────────────────────────────────

/**
 * Adds one settled DeepSeek request to this week's real-token count (the gate) and its plan-mix
 * dollar cost (the admin margin view only). Both are skipped when there is nothing to add.
 */
export function addPlanCost(sql: MeterSql, now: number, realTokens: number, usd: number): void {
  if (!(realTokens > 0) && !(usd > 0)) return;
  sql.exec(
    "INSERT INTO plan_cost_usage (week_start, real_tokens, usd) VALUES (?, ?, ?) ON CONFLICT (week_start) DO UPDATE SET real_tokens = real_tokens + excluded.real_tokens, usd = usd + excluded.usd",
    weekStart(now),
    Math.max(0, realTokens),
    Math.max(0, usd),
  );
}

/** This week's settled real DeepSeek tokens (the gate) and their plan-mix dollar cost (ENG-317). */
export function planCostThisWeek(sql: MeterSql, now: number): { realTokens: number; usd: number } {
  const row = sql.exec<{ real_tokens: number; usd: number }>("SELECT real_tokens, usd FROM plan_cost_usage WHERE week_start = ?", weekStart(now)).toArray()[0];
  return { realTokens: row?.real_tokens ?? 0, usd: row?.usd ?? 0 };
}

/**
 * Records one real-token guard decision (ENG-317): `refused` true is a real stop (enforce), false
 * a would-stop (observe). The week's counts are what the admin views read.
 */
export function recordCostGuard(sql: MeterSql, now: number, plan: string, refused: boolean): void {
  sql.exec(
    `INSERT INTO cost_guard (week_start, plan, would_stop, stops, last_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (week_start, plan) DO UPDATE SET would_stop = would_stop + excluded.would_stop, stops = stops + excluded.stops, last_at = excluded.last_at`,
    weekStart(now),
    plan,
    refused ? 0 : 1,
    refused ? 1 : 0,
    now,
  );
}

/** This week's real-token guard counts, per plan (ENG-317). */
export function costGuardCounts(sql: MeterSql, now: number): Array<{ weekStart: number; plan: string; wouldStop: number; stops: number; lastAt: number | null }> {
  return sql
    .exec<{ week_start: number; plan: string; would_stop: number; stops: number; last_at: number | null }>("SELECT week_start, plan, would_stop, stops, last_at FROM cost_guard WHERE week_start = ? ORDER BY plan", weekStart(now))
    .toArray()
    .map((row) => ({ weekStart: row.week_start, plan: row.plan, wouldStop: row.would_stop, stops: row.stops, lastAt: row.last_at }));
}

/**
 * Requests in flight on one model and what they hold: each reservation holds its prompt at the
 * person's cached share (`cachedShare`, or the plan mix's when unknown: fresh prompt tokens in
 * full, cached prompt tokens at `cachedTokenWeight`) plus its full reserved output maxTokens
 * (the reservation's `amount` less the prompt estimate), so a cache-miss burst overshoots by at
 * most one request per in-flight slot and settle corrects it.
 */
export function inFlightOn(sql: MeterSql, model: string, cachedShare: number | undefined, cachedTokenWeight: number, lapseStart: number | null = null, excludeUncapped = false): { count: number; counted: number; usd: number } {
  // ENG-872: a lapse request is held to the lapse counter alone, a paid/Free request to the plan
  // week alone, so each counts only its own reservations in flight (`lapse_start IS ?`).
  // ENG-1119: a capped standard reservation leaves out still-in-flight uncapped-test attempts
  // (they never draw the plan meter and settle exempt).
  const rows = sql
    .exec<{ prompt_estimate: number | null; amount: number; cost_estimate: number | null }>(
      `SELECT prompt_estimate, amount, cost_estimate FROM reservations WHERE model = ? AND lapse_start IS ?${excludeUncapped ? " AND uncapped = 0" : ""}`,
      model,
      lapseStart,
    )
    .toArray();
  const share = cachedShare ?? PLAN_CACHED_SHARE;
  let counted = 0;
  let usd = 0;
  for (const row of rows) {
    const promptHold = expectedCounted(row.prompt_estimate ?? 0, share, cachedTokenWeight);
    const maxTokens = Math.max(0, row.amount - Math.max(0, row.prompt_estimate ?? 0));
    counted += promptHold + maxTokens;
    usd += row.cost_estimate ?? 0;
  }
  return { count: rows.length, counted, usd };
}

/** What a request with this prompt estimate is expected to count, before output. */
export function expectedCounted(promptEstimate: number, cachedShare: number, cachedTokenWeight: number): number {
  const prompt = realisticPromptTokens(promptEstimate);
  const share = Math.min(1, Math.max(0, cachedShare));
  return Math.ceil(prompt * (1 - share) + prompt * share * Math.min(1, Math.max(0, cachedTokenWeight)));
}

/** ENG-992: below this prompt size (tokens) a zero cached read is not a cache-failure signal. */
export const CACHE_CONTINUATION_MIN_PROMPT = 1024;

/** ENG-992: what one settled DeepSeek request showed about provider-side prompt caching. */
export type CacheSignal = "cold" | "hit" | "miss" | "failover";

export interface ConversationCacheState {
  promptTokens: number;
  cachedTokens: number;
  provider: string;
  at: number;
}

/**
 * ENG-992: the cache signal of one settled request against the conversation's previous request.
 * Pure. `prev` is undefined when the conversation was not seen this week.
 * - no previous request this week, or either prompt below CACHE_CONTINUATION_MIN_PROMPT: "cold"
 *   (the first request of a conversation; must count fully, never a cache failure);
 * - failover (a backup provider or fallback model served the continuation): "failover";
 * - a continuation whose upstream reported cachedTokens 0: "miss" (provider-side cache failure);
 * - otherwise "hit".
 */
export function cacheSignal(prev: ConversationCacheState | undefined, current: { promptTokens: number; cachedTokens: number; failover: boolean }): CacheSignal {
  if (prev === undefined) return "cold";
  if (prev.promptTokens < CACHE_CONTINUATION_MIN_PROMPT || current.promptTokens < CACHE_CONTINUATION_MIN_PROMPT) return "cold";
  if (current.failover) return "failover";
  if (current.cachedTokens === 0) return "miss";
  return "hit";
}

export function priorConversationCache(sql: MeterSql, key: string, now: number): ConversationCacheState | undefined {
  const row = sql
    .exec<{ prompt_tokens: number; cached_tokens: number; provider: string; at: number }>(
      "SELECT prompt_tokens, cached_tokens, provider, at FROM conversation_cache WHERE conversation_key = ? AND week_start = ?",
      key,
      weekStart(now),
    )
    .toArray()[0];
  return row ? { promptTokens: row.prompt_tokens, cachedTokens: row.cached_tokens, provider: row.provider, at: row.at } : undefined;
}

export function recordConversationCache(sql: MeterSql, now: number, key: string, provider: string, promptTokens: number, cachedTokens: number, at: number): void {
  sql.exec(
    `INSERT INTO conversation_cache (conversation_key, week_start, prompt_tokens, cached_tokens, provider, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_key) DO UPDATE SET week_start=excluded.week_start, prompt_tokens=excluded.prompt_tokens, cached_tokens=excluded.cached_tokens, provider=excluded.provider, at=excluded.at`,
    key,
    weekStart(now),
    promptTokens,
    cachedTokens,
    provider,
    at,
  );
}

export function recordCacheHealth(sql: MeterSql, now: number, provider: string, signal: CacheSignal): void {
  sql.exec(
    `INSERT INTO cache_health (week_start, provider, requests, cold, hit, miss, failover) VALUES (?, ?, 1, ?, ?, ?, ?)
     ON CONFLICT(week_start, provider) DO UPDATE SET requests = requests + 1, cold = cold + excluded.cold, hit = hit + excluded.hit, miss = miss + excluded.miss, failover = failover + excluded.failover`,
    weekStart(now),
    provider,
    signal === "cold" ? 1 : 0,
    signal === "hit" ? 1 : 0,
    signal === "miss" ? 1 : 0,
    signal === "failover" ? 1 : 0,
  );
}

export function cacheHealthThisWeek(sql: MeterSql, now: number): Array<{ provider: string; requests: number; cold: number; hit: number; miss: number; failover: number }> {
  return sql
    .exec<{ provider: string; requests: number; cold: number; hit: number; miss: number; failover: number }>(
      "SELECT provider, requests, cold, hit, miss, failover FROM cache_health WHERE week_start = ? ORDER BY provider",
      weekStart(now),
    )
    .toArray()
    .map((row) => ({ provider: row.provider, requests: row.requests, cold: row.cold, hit: row.hit, miss: row.miss, failover: row.failover }));
}

/** ENG-719: claims a one-time in-tool grant notice: true only the first time ever for this grant id. */
export function claimGrantNotice(sql: MeterSql, grantId: string, now: number): boolean {
  return sql.exec("INSERT OR IGNORE INTO grant_notices (grant_id, shown_at) VALUES (?, ?) RETURNING grant_id", grantId, now).toArray().length > 0;
}

/** ENG-719: whether an unclaimed, unexpired admin grant with tokens left exists. */
export function pendingAdminGrantExists(sql: MeterSql, now: number): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM topups t
         WHERE t.id LIKE 'grant:%' AND t.id NOT LIKE 'grant:auto-cap-%' AND t.tokens > 0 AND t.expires_at > ? AND t.used < t.tokens
           AND NOT EXISTS (SELECT 1 FROM grant_notices g WHERE g.grant_id = t.id)
         LIMIT 1`,
        now,
      )
      .toArray().length > 0
  );
}

/**
 * ENG-719: the cheap meta flag the request path reads before any tokenGrants RPC. "0" means no
 * admin-grant notice is pending; "1" means one may be. An account from before the flag existed
 * (undefined) computes it once from the topups and persists the answer.
 */
export function grantNoticeDue(sql: MeterSql, now: number): boolean {
  const flag = readMeta(sql, META.grantNotice);
  if (flag === "0") return false;
  if (flag === "1") return true;
  const pending = pendingAdminGrantExists(sql, now);
  writeMeta(sql, META.grantNotice, pending ? "1" : "0");
  return pending;
}

/** ENG-719: marks that an admin grant was created or restored, so the next request checks for a notice. */
export function markGrantNoticePending(sql: MeterSql): void {
  writeMeta(sql, META.grantNotice, "1");
}

/** ENG-719: clears the flag once no unclaimed admin grant remains. */
export function refreshGrantNoticeFlag(sql: MeterSql, now: number): void {
  if (!pendingAdminGrantExists(sql, now)) writeMeta(sql, META.grantNotice, "0");
}

/** Claims a once-a-week notice: true the first time for this week and key, false after. */
export function claimNotice(sql: MeterSql, key: string, now: number): boolean {
  const week = weekStart(now);
  const existing = sql.exec("SELECT 1 FROM plan_notices WHERE week_start = ? AND key = ?", week, key).toArray();
  if (existing.length > 0) return false;
  sql.exec("INSERT INTO plan_notices (week_start, key) VALUES (?, ?)", week, key);
  return true;
}

/**
 * ENG-702: the Free plan's two weekly prompt emails, claimed as one unit so a cap hit always wins.
 * free_80 is the 80% warning (free_80 or free_tip); free_100 is the week-used-up email. Both live
 * in plan_notices under the week's own keys, "free:80" and "free:100".
 * - "free_80" is refused when the cap was already claimed this week, so a warning can never be
 *   sent in a week whose cap email already went out.
 * - "free_100" also takes the week's "free:80" key, so a warning that has not been claimed by the
 *   time the cap is claimed can never be claimed later (and never lands after the cap).
 * A claimed notice is never released: a skipped warning stays skipped for the week.
 */
export function claimFreeNotice(sql: MeterSql, notice: "free_80" | "free_100", now: number): boolean {
  const week = weekStart(now);
  const has = (key: string) => sql.exec("SELECT 1 FROM plan_notices WHERE week_start = ? AND key = ?", week, key).toArray().length > 0;
  const take = (key: string) => sql.exec("INSERT OR IGNORE INTO plan_notices (week_start, key) VALUES (?, ?)", week, key);
  if (notice === "free_100") {
    if (has("free:100")) return false;
    take("free:100");
    take("free:80");
    return true;
  }
  if (has("free:100") || has("free:80")) return false;
  take("free:80");
  return true;
}

// ─── Plan state (meta) ───────────────────────────────────────────────────────

/** Meta keys the plan state lives under. */
export const META = {
  /** The paid plan a subscription is on ("starter", "plus", "max"); part A sets it from the Stripe price. */
  tier: "plan_tier",
  /** When the account was first seen paying (Unix ms): the bonus's wait counts from it. */
  paidSince: "plan_paid_since",
  /** "off" when the person turned the fallback to DeepSeek off. */
  fallback: "plan_fallback",
  /** When the account started dl.new's Free plan (Unix ms; free-plan.ts). */
  freePlan: "free_plan_since",
  /** The team the account holds a seat on (ENG-189); set by hand, never by billing. */
  teamId: "team_id",
  /** The team tier the seat is on (ENG-189): "team", "team_plus" or "team_max". */
  teamTier: "team_tier",
  /** When the seat ends (Unix ms; ENG-189): the tier holds until then, then the account is on Free. */
  teamUntil: "team_until",
  /** ENG-719: "1" when a one-time admin-grant notice may be due, "0" when none is; absent on older accounts. */
  grantNotice: "plan_grant_notice",
} as const;

export function readMeta(sql: MeterSql, key: string): string | undefined {
  return sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
}

export function writeMeta(sql: MeterSql, key: string, value: string | undefined): void {
  if (value === undefined) sql.exec("DELETE FROM meta WHERE key = ?", key);
  else sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
}

/**
 * The plan tier of an account whose subscription is `paying` (billing active, in its period):
 * the stored tier, else Starter (a subscription from before the three plans: dl Pro at $7, the
 * Starter price). "none" when not paying.
 */
export function tierOf(paying: boolean, stored: string | undefined): PlanTier {
  if (!paying) return "none";
  return isPaidPlan(stored) ? stored : "starter";
}

// ─── What the dashboard reads ────────────────────────────────────────────────

export interface MeterWeekRow {
  model: string;
  counted: number;
  prompt: number;
  cached: number;
  output: number;
  requests: number;
  failovers: number;
  costUsd: number;
  /** Of `counted`, what a free trial used (not held to the plan's limit). */
  trialCounted: number;
}

export interface MeterSnapshot {
  weekStart: number;
  models: MeterWeekRow[];
  /** Counted tokens per UTC day of this week, every model together, and per model. */
  days: Array<{ day: number; counted: number; real: number; byModel: Record<string, number> }>;
  tools: Array<{ tool: string; counted: number; real: number; requests: number }>;
  bonusUsd: number;
  /** Display-only top-up meters (ENG-689): grants and packs paid, never read by cap math. */
  topup: {
    models: MeterWeekRow[];
    days: Array<{ day: number; counted: number; real: number; byModel: Record<string, number> }>;
    tools: Array<{ tool: string; counted: number; real: number; requests: number }>;
  };
}

interface MeterTables {
  /** One of the meter tables (model_usage or lapse_usage), which share these columns. */
  models: string;
  daily: string;
  tools: string;
  /** An extra WHERE condition placed before the week/day filter (e.g. "lapse_start = ?"); empty for none. */
  where?: string;
}

const PLAN_METER_TABLES: MeterTables = { models: "model_usage", daily: "model_usage_daily", tools: "tool_usage" };
const LAPSE_METER_TABLES: MeterTables = { models: "lapse_usage", daily: "lapse_usage_daily", tools: "lapse_tool_usage", where: "lapse_start = ?" };

/** This week's per-model, per-day and per-tool rows from one set of meter tables (plan or lapse). */
function meterRows(sql: MeterSql, now: number, tables: MeterTables, params: readonly unknown[]): Pick<MeterSnapshot, "models" | "days" | "tools"> {
  const week = weekStart(now);
  const and = tables.where !== undefined ? `${tables.where} AND ` : "";
  const models = sql
    .exec<{ model: string; counted: number; prompt: number; cached: number; output: number; requests: number; failovers: number; cost_usd: number; trial_counted: number }>(
      `SELECT model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted FROM ${tables.models} WHERE ${and}week_start = ? ORDER BY model`,
      ...params,
      week,
    )
    .toArray()
    .map((row) => ({ model: row.model, counted: row.counted, prompt: row.prompt, cached: row.cached, output: row.output, requests: row.requests, failovers: row.failovers, costUsd: row.cost_usd, trialCounted: row.trial_counted ?? 0 }));
  const daily = sql
    .exec<{ day: number; model: string; counted: number; prompt: number; output: number }>(`SELECT day, model, counted, prompt, output FROM ${tables.daily} WHERE ${and}day >= ? ORDER BY day`, ...params, week)
    .toArray();
  const days: MeterSnapshot["days"] = [];
  for (let day = week; day < week + 7 * DAY_MS && day <= now; day += DAY_MS) {
    const rows = daily.filter((row) => row.day === day);
    days.push({
      day,
      counted: rows.reduce((sum, row) => sum + row.counted, 0),
      real: rows.reduce((sum, row) => sum + row.prompt + row.output, 0),
      byModel: Object.fromEntries(rows.map((row) => [row.model, row.counted])),
    });
  }
  const tools = sql
    .exec<{ tool: string; counted: number; real: number; requests: number }>(`SELECT tool, counted, real, requests FROM ${tables.tools} WHERE ${and}week_start = ? ORDER BY counted DESC`, ...params, week)
    .toArray()
    .map((row) => ({ tool: row.tool, counted: row.counted, real: row.real, requests: row.requests }));
  return { models, days, tools };
}

/** This week's display-only top-up meters (ENG-689): grants and packs paid, never read by cap math. */
function topupSnapshot(sql: MeterSql, now: number): MeterSnapshot["topup"] {
  const week = weekStart(now);
  const topupModels = sql
    .exec<{ model: string; counted: number; prompt: number; cached: number; output: number; requests: number; failovers: number }>(
      "SELECT model, counted, prompt, cached, output, requests, failovers FROM topup_usage WHERE week_start = ? ORDER BY model",
      week,
    )
    .toArray()
    .map((row) => ({ model: row.model, counted: row.counted, prompt: row.prompt, cached: row.cached, output: row.output, requests: row.requests, failovers: row.failovers, costUsd: 0, trialCounted: 0 }));
  const topupDaily = sql
    .exec<{ day: number; model: string; counted: number; prompt: number; output: number }>("SELECT day, model, counted, prompt, output FROM topup_usage_daily WHERE day >= ? ORDER BY day", week)
    .toArray();
  const topupDays: MeterSnapshot["topup"]["days"] = [];
  for (let day = week; day < week + 7 * DAY_MS && day <= now; day += DAY_MS) {
    const rows = topupDaily.filter((row) => row.day === day);
    topupDays.push({
      day,
      counted: rows.reduce((sum, row) => sum + row.counted, 0),
      real: rows.reduce((sum, row) => sum + row.prompt + row.output, 0),
      byModel: Object.fromEntries(rows.map((row) => [row.model, row.counted])),
    });
  }
  const topupTools = sql
    .exec<{ tool: string; counted: number; real: number; requests: number }>("SELECT tool, counted, real, requests FROM topup_tool_usage WHERE week_start = ? ORDER BY counted DESC", week)
    .toArray()
    .map((row) => ({ tool: row.tool, counted: row.counted, real: row.real, requests: row.requests }));
  return { models: topupModels, days: topupDays, tools: topupTools };
}

export function meterSnapshot(sql: MeterSql, now: number): MeterSnapshot {
  return { weekStart: weekStart(now), ...meterRows(sql, now, PLAN_METER_TABLES, []), bonusUsd: bonusUsdThisWeek(sql, now), topup: topupSnapshot(sql, now) };
}

/** ENG-872: this week's usage under the current Free lapse (its own meter, in the /usage snapshot's shape). */
export function lapseMeterSnapshot(sql: MeterSql, lapseStart: number, now: number): MeterSnapshot {
  return { weekStart: weekStart(now), ...meterRows(sql, now, LAPSE_METER_TABLES, [lapseStart]), bonusUsd: 0, topup: topupSnapshot(sql, now) };
}
