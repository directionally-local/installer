/**
 * The Directory's provider tables (directory-object.ts calls these inside its transactions):
 *
 *   provider_credit_weeks   per registry provider per week: all credit used (requests by
 *                           everyone, probes), the part everyone but admins used (what the
 *                           weekly budget counts), the free part, and the probes' part
 *   provider_person_weeks   per registry provider, person and week: their spend, for the
 *                           opt-in cap (ids and dollars only; older weeks are pruned); a model
 *                           with its own cap (models.ts `ownCaps`) is counted under
 *                           "model:<id>" instead, across its upstreams
 *   share_weeks             per budget share and week: all credit used and the part everyone but
 *                           admins used. A share is one model's part of one upstream's credit,
 *                           "<provider>:<model id>" (what `modelWeeklyCredit.<p>.<key>` counts);
 *                           dollars only, read by every request's gate
 *   upstream_model_daily    per UTC day, upstream and model: requests, upstream errors, fresh,
 *                           cached and output tokens and the credit charged (admins included: it
 *                           is the upstream's load), for each upstream's cache hit rate and cost
 *   provider_probes         one row per speed probe (probes.ts): the model, whether it worked,
 *                           time to first token, tokens a second and its cost; 15 days kept
 *   performance_routing     ENG-781: per model with first-choice upstreams, the active first
 *                           choice (held with hysteresis), the pending challenger, its streak
 *                           and when it was last evaluated (DirectoryObject)
 *
 * OpenAI's and Luminal's credit stays in `spend_weeks`, where it always was; `providerSpend`
 * reads both into one view. Counts, times and dollars only: never a prompt or an answer.
 */

import type { Sql } from "./dashboard-data.js";
import { creditPrices, FREE_MODELS, modelById, onUpstream, upstreamsOf, type Provider } from "./models.js";
import { isRegistryProvider, modelSpendKey, personSpendKey, PROVIDER_IDS, type ProviderId, type ProviderSpend } from "./providers.js";
import { DAY_MS, WEEK_MS, weekStart } from "./week.js";
import type { SpeedTier } from "./tiered-speed-routing.js";
import { buildApproximateSelectorMetrics, buildPerAttemptSelectorMetrics, buildSelectorCosts, type SelectorAttemptRow, type SelectorCost, type SelectorCostInput, type SelectorMetricsView, type SelectorProbeRow, type SelectorRequestRow, type SelectorRules } from "./routing-selector.js";

export const PROVIDER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS provider_credit_weeks (
     week_start   INTEGER NOT NULL,
     provider     TEXT NOT NULL,
     credit_usd   REAL NOT NULL DEFAULT 0,
     user_usd     REAL NOT NULL DEFAULT 0,
     free_usd     REAL NOT NULL DEFAULT 0,
     internal_usd REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, provider)
   )`,
  `CREATE TABLE IF NOT EXISTS provider_person_weeks (
     week_start INTEGER NOT NULL,
     provider   TEXT NOT NULL,
     github_id  INTEGER NOT NULL,
     usd        REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, provider, github_id)
   )`,
  `CREATE TABLE IF NOT EXISTS share_weeks (
     week_start INTEGER NOT NULL,
     share      TEXT NOT NULL,
     credit_usd REAL NOT NULL DEFAULT 0,
     user_usd   REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (week_start, share)
   )`,
  `CREATE TABLE IF NOT EXISTS provider_probes (
     id                INTEGER PRIMARY KEY AUTOINCREMENT,
     at                INTEGER NOT NULL,
     provider          TEXT NOT NULL,
     model             TEXT NOT NULL,
     ok                INTEGER NOT NULL,
     ttft_ms           INTEGER,
     tokens_per_second REAL,
     completion_tokens INTEGER,
     cost_usd          REAL NOT NULL DEFAULT 0,
     error             TEXT,
     seller            TEXT,
     reported_ttft_ms  INTEGER,
     reported_tps      REAL
   )`,
  `CREATE INDEX IF NOT EXISTS provider_probes_model_at ON provider_probes (model, at)`,
  `CREATE TABLE IF NOT EXISTS upstream_model_daily (
     day               INTEGER NOT NULL,
     upstream          TEXT NOT NULL,
     model             TEXT NOT NULL,
     requests          INTEGER NOT NULL DEFAULT 0,
     errors            INTEGER NOT NULL DEFAULT 0,
     prompt_tokens     INTEGER NOT NULL DEFAULT 0,
     cached_tokens     INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     credit_usd        REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (day, upstream, model)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS performance_routing (
     model        TEXT NOT NULL PRIMARY KEY,
     active       TEXT,
     pending      TEXT,
     streak       INTEGER NOT NULL DEFAULT 0,
     evaluated_at INTEGER NOT NULL DEFAULT 0
   )`,
  // ENG-904: tiered minimum-speed routing state, per model, caller tier and upstream: whether the
  // upstream is currently flagged below its tier floor (or unmeasured), the consecutive evaluation
  // streak toward flipping that flag, and the measure the last evaluation saw.
  `CREATE TABLE IF NOT EXISTS tier_speed_routing (
     model             TEXT NOT NULL,
     tier              TEXT NOT NULL,
     provider          TEXT NOT NULL,
     below             INTEGER NOT NULL DEFAULT 0,
     streak            INTEGER NOT NULL DEFAULT 0,
     tokens_per_second REAL,
     source            TEXT,
     samples           INTEGER,
     measured_at       INTEGER,
     evaluated_at      INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (model, tier, provider)
   ) WITHOUT ROWID`,
  // ENG-904: the ranked order a tier evaluation came out with (the shadow log): chosen first
  // choice, ordered backups (JSON array) and when it was evaluated, per model and tier.
  `CREATE TABLE IF NOT EXISTS tier_speed_order (
     model        TEXT NOT NULL,
     tier         TEXT NOT NULL,
     first_choice TEXT,
     backups      TEXT NOT NULL DEFAULT '[]',
     evaluated_at INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (model, tier)
   ) WITHOUT ROWID`,
  // ENG-815: adaptive routing selector shadow state, per model, tier and upstream: the hysteresis
  // flag and streak plus the evidence the last shadow evaluation saw. Never read by routing.
  `CREATE TABLE IF NOT EXISTS selector_shadow_state (
     model             TEXT NOT NULL,
     tier              TEXT NOT NULL,
     provider          TEXT NOT NULL,
     below             INTEGER NOT NULL DEFAULT 0,
     streak            INTEGER NOT NULL DEFAULT 0,
     tokens_per_second REAL,
     quality           TEXT,
     evidence_window   TEXT,
     source            TEXT,
     samples           INTEGER,
     evaluated_at      INTEGER NOT NULL,
     PRIMARY KEY (model, tier, provider)
   ) WITHOUT ROWID`,
  // ENG-815: dwell state and lifetime counters per model and tier: the current first choice, the
  // challenger's consecutive-lead streak, how many first-choice switches and dwell holds happened.
  `CREATE TABLE IF NOT EXISTS selector_shadow_choice (
     model        TEXT NOT NULL,
     tier         TEXT NOT NULL,
     first_choice TEXT,
     challenger   TEXT,
     streak       INTEGER NOT NULL DEFAULT 0,
     switches     INTEGER NOT NULL DEFAULT 0,
     dwell_holds  INTEGER NOT NULL DEFAULT 0,
     evaluations  INTEGER NOT NULL DEFAULT 0,
     since        INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     PRIMARY KEY (model, tier)
   ) WITHOUT ROWID`,
  // ENG-815: one row per shadow selector evaluation (model, tier): the selector's decision beside
  // the live tiered order, whether they differ, and the reasons. Write-only; never feeds routing.
  `CREATE TABLE IF NOT EXISTS selector_shadow_log (
     id                 INTEGER PRIMARY KEY AUTOINCREMENT,
     at                 INTEGER NOT NULL,
     model              TEXT NOT NULL,
     tier               TEXT NOT NULL,
     quality            TEXT NOT NULL,
     approximate        INTEGER NOT NULL,
     first_choice       TEXT,
     backups            TEXT NOT NULL,
     tiered_first_choice TEXT,
     tiered_backups     TEXT NOT NULL,
     differs            INTEGER NOT NULL,
     reasons            TEXT NOT NULL,
     candidates         TEXT NOT NULL,
     recent_window_ms   INTEGER NOT NULL,
     baseline_window_ms INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS selector_shadow_log_at ON selector_shadow_log (at)`,
  // ENG-815 cache-aware routing: the provider a conversation (account + model + prompt-prefix
  // hash) last succeeded on. Never stores prompt text: only the opaque hash key and provider.
  `CREATE TABLE IF NOT EXISTS conversation_provider (
     conversation_key TEXT NOT NULL PRIMARY KEY,
     model            TEXT NOT NULL,
     tier             TEXT NOT NULL,
     provider         TEXT NOT NULL,
     cache_share      REAL,
     updated_at       INTEGER NOT NULL
   ) WITHOUT ROWID`,
  // ENG-815 cache-aware routing: one row each time a conversation moved provider, with the
  // reason (error: home unavailable; floor: home below its tier floor; rank: rank/eligibility).
  `CREATE TABLE IF NOT EXISTS conversation_switches (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     at            INTEGER NOT NULL,
     model         TEXT NOT NULL,
     tier          TEXT NOT NULL,
     from_provider TEXT NOT NULL,
     to_provider   TEXT NOT NULL,
     reason        TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS conversation_switches_at ON conversation_switches (at)`,
  `CREATE INDEX IF NOT EXISTS conversation_provider_updated ON conversation_provider (updated_at)`,
  `CREATE TABLE IF NOT EXISTS burn_daily (
     day          INTEGER NOT NULL,
     github_id    INTEGER NOT NULL,
     is_admin     INTEGER NOT NULL,
     model        TEXT NOT NULL,
     provider     TEXT NOT NULL,
     requests     INTEGER NOT NULL DEFAULT 0,
     prompt_tokens     INTEGER NOT NULL DEFAULT 0,
     cached_tokens     INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     cost_usd          REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (day, github_id, model, provider)
   ) WITHOUT ROWID`,
];

/** Probes older than this go. */
export const PROBES_KEEP_MS = 15 * DAY_MS;

/** ENG-815: shadow selector log rows older than this are pruned. */
export const SELECTOR_SHADOW_KEEP_MS = 2 * DAY_MS;

/** ENG-815 cache-aware routing: conversation affinity rows and switches older than this are pruned. */
export const CONVERSATION_KEEP_MS = 30 * DAY_MS;

/** One spend on a registry provider's credit. */
export interface ProviderCharge {
  provider: ProviderId;
  at: number;
  usd: number;
  /** Who spent it: a person's request, or the service's own call (a probe, a use description). */
  githubId?: number;
  isAdmin?: boolean;
  paid?: boolean;
  internal?: boolean;
  /** The model it was for (a request's or a probe's): its spend on this upstream, and with `ownCaps` the person's under "model:<id>". */
  model?: string;
}

/** Adds a charge to a registry provider's week (and the person's, for a request); a no-op for OpenAI and Luminal. */
export function addProviderCharge(sql: Sql, charge: ProviderCharge): void {
  if (!isRegistryProvider(charge.provider) || !(charge.usd > 0)) return;
  const week = weekStart(charge.at);
  const person = charge.internal !== true && charge.githubId !== undefined;
  const user = person && charge.isAdmin !== true;
  const free = user && charge.paid !== true;
  sql.exec(
    `INSERT INTO provider_credit_weeks (week_start, provider, credit_usd, user_usd, free_usd, internal_usd) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (week_start, provider) DO UPDATE SET credit_usd = credit_usd + excluded.credit_usd, user_usd = user_usd + excluded.user_usd,
       free_usd = free_usd + excluded.free_usd, internal_usd = internal_usd + excluded.internal_usd`,
    week,
    charge.provider,
    charge.usd,
    user ? charge.usd : 0,
    free ? charge.usd : 0,
    charge.internal ? charge.usd : 0,
  );
  const model = charge.model !== undefined ? modelById(charge.model) : undefined;
  if (model) {
    sql.exec(
      `INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (?, ?, ?, ?)
       ON CONFLICT (week_start, share) DO UPDATE SET credit_usd = credit_usd + excluded.credit_usd, user_usd = user_usd + excluded.user_usd`,
      week,
      modelSpendKey(charge.provider, model.id),
      charge.usd,
      user ? charge.usd : 0,
    );
  }
  if (user) {
    sql.exec(
      `INSERT INTO provider_person_weeks (week_start, provider, github_id, usd) VALUES (?, ?, ?, ?)
       ON CONFLICT (week_start, provider, github_id) DO UPDATE SET usd = usd + excluded.usd`,
      week,
      model ? personSpendKey(model) : charge.provider,
      charge.githubId!,
      charge.usd,
    );
    sql.exec("DELETE FROM provider_person_weeks WHERE week_start < ?", week - WEEK_MS);
  }
}

/** OpenAI's and Luminal's numbers, as the Directory's spend summary has them. */
export interface LegacySpend {
  openaiCreditUsedUsd: number;
  openaiFreeCreditWeekUsd: number;
  creditUsedUsd: number;
  freeCreditWeekUsd: number;
}

/** Every provider's credit used since the start, and this week by everyone but admins. */
export function providerSpend(sql: Sql, now: number, legacy: LegacySpend): ProviderSpend {
  const usedUsd: ProviderSpend["usedUsd"] = { openai: legacy.openaiCreditUsedUsd, luminal: legacy.creditUsedUsd };
  // OpenAI's and Luminal's weekly budgets have always counted free usage only.
  const weekUsd: ProviderSpend["weekUsd"] = { openai: legacy.openaiFreeCreditWeekUsd, luminal: legacy.freeCreditWeekUsd };
  const week = weekStart(now);
  for (const row of sql
    .exec<{ provider: string; used: number | null; week: number | null }>(
      "SELECT provider, SUM(credit_usd) AS used, SUM(CASE WHEN week_start = ? THEN user_usd ELSE 0 END) AS week FROM provider_credit_weeks GROUP BY provider",
      week,
    )
    .toArray()) {
    if (!isRegistryProvider(row.provider)) continue;
    usedUsd[row.provider] = round(row.used ?? 0);
    weekUsd[row.provider] = round(row.week ?? 0);
  }
  return { usedUsd, weekUsd };
}

/** This week's spend by everyone but admins per model and upstream (`ProviderSpend.modelWeekUsd`), for the per-model weekly shares. */
export function modelWeekSpend(sql: Sql, now: number): Partial<Record<string, number>> {
  const out: Partial<Record<string, number>> = {};
  for (const row of sql.exec<{ share: string; usd: number }>("SELECT share, user_usd AS usd FROM share_weeks WHERE week_start = ?", weekStart(now)).toArray()) {
    out[row.share] = round(row.usd);
  }
  return out;
}

/**
 * One person's spend this week on each registry provider, and under "model:<id>" on each model
 * with its own cap (models.ts `ownCaps`), whichever upstream served it (providers.ts personSpendKey).
 */
export function personProviderWeek(sql: Sql, githubId: number, now: number): Partial<Record<string, number>> {
  const out: Partial<Record<string, number>> = {};
  for (const row of sql.exec<{ provider: string; usd: number }>("SELECT provider, usd FROM provider_person_weeks WHERE week_start = ? AND github_id = ?", weekStart(now), githubId).toArray()) {
    if (isRegistryProvider(row.provider) || row.provider.startsWith("model:")) out[row.provider] = round(row.usd);
  }
  return out;
}

/** This week's spend on each model a registry provider serves: all of it, and everyone's but admins'. */
export function modelWeeks(sql: Sql, provider: ProviderId, now: number): Map<string, { weekUsd: number; userWeekUsd: number }> {
  const out = new Map<string, { weekUsd: number; userWeekUsd: number }>();
  const prefix = modelSpendKey(provider, "");
  for (const row of sql.exec<{ share: string; credit: number; user: number }>("SELECT share, credit_usd AS credit, user_usd AS user FROM share_weeks WHERE week_start = ?", weekStart(now)).toArray()) {
    if (row.share.startsWith(prefix)) out.set(row.share.slice(prefix.length), { weekUsd: round(row.credit), userWeekUsd: round(row.user) });
  }
  return out;
}

/** A registry provider's week, for the admin view: all credit, users' share, free share and probes. */
export function providerWeeks(sql: Sql, provider: ProviderId, now: number): { weekUsd: number; userWeekUsd: number; freeWeekUsd: number; probeWeekUsd: number; probeTotalUsd: number } {
  const row = sql
    .exec<{ credit: number | null; user: number | null; free: number | null; internal: number | null }>(
      "SELECT credit_usd AS credit, user_usd AS user, free_usd AS free, internal_usd AS internal FROM provider_credit_weeks WHERE provider = ? AND week_start = ?",
      provider,
      weekStart(now),
    )
    .toArray()[0];
  const total = sql.exec<{ internal: number | null }>("SELECT SUM(internal_usd) AS internal FROM provider_credit_weeks WHERE provider = ?", provider).toArray()[0];
  return { weekUsd: round(row?.credit ?? 0), userWeekUsd: round(row?.user ?? 0), freeWeekUsd: round(row?.free ?? 0), probeWeekUsd: round(row?.internal ?? 0), probeTotalUsd: round(total?.internal ?? 0) };
}

// ─── Usage per upstream and model ────────────────────────────────────────────

/** One request's tokens and credit on the upstream that served (or failed) it. */
export function addUpstreamModelUsage(
  sql: Sql,
  input: { at: number; upstream: string; model: string; error: boolean; promptTokens: number; cachedTokens: number; completionTokens: number; creditUsd: number },
): void {
  sql.exec(
    `INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT (day, upstream, model) DO UPDATE SET requests = requests + 1, errors = errors + excluded.errors,
       prompt_tokens = prompt_tokens + excluded.prompt_tokens, cached_tokens = cached_tokens + excluded.cached_tokens,
       completion_tokens = completion_tokens + excluded.completion_tokens, credit_usd = credit_usd + excluded.credit_usd`,
    Math.floor(input.at / DAY_MS),
    input.upstream,
    input.model,
    input.error ? 1 : 0,
    Math.max(0, input.promptTokens),
    Math.max(0, Math.min(input.cachedTokens, input.promptTokens)),
    Math.max(0, input.completionTokens),
    Math.max(0, input.creditUsd),
  );
}

/** One request's tokens and credit per person, model and upstream, for the Token burn and Cache tabs. */
export function addBurnDailyUsage(
  sql: Sql,
  input: { at: number; githubId: number; isAdmin: boolean; model: string; provider: string; promptTokens: number; cachedTokens: number; completionTokens: number; costUsd: number },
): void {
  sql.exec(
    `INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
     ON CONFLICT (day, github_id, model, provider) DO UPDATE SET
       is_admin = MAX(is_admin, excluded.is_admin),
       requests = requests + 1,
       prompt_tokens = prompt_tokens + excluded.prompt_tokens,
       cached_tokens = cached_tokens + excluded.cached_tokens,
       completion_tokens = completion_tokens + excluded.completion_tokens,
       cost_usd = cost_usd + excluded.cost_usd`,
    Math.floor(input.at / DAY_MS),
    input.githubId,
    input.isAdmin ? 1 : 0,
    input.model,
    input.provider,
    Math.max(0, input.promptTokens),
    Math.max(0, Math.min(input.cachedTokens, input.promptTokens)),
    Math.max(0, input.completionTokens),
    Math.max(0, input.costUsd),
  );
}

/** One upstream's use for one model over a window, as /admin/providers shows it. */
export interface UpstreamModelUsage {
  upstream: string;
  model: string;
  requests: number;
  errors: number;
  /** Prompt tokens not read from the cache, read from it, and output tokens. */
  freshTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Cached ÷ all prompt tokens, 0 to 1; null with no prompt tokens. */
  cacheHitRate: number | null;
  /** What the upstream's credit was charged (its reported cost where it reports one). */
  creditUsd: number;
  /**
   * The credit split by token kind at the upstream's prices (models.ts creditPrices): an estimate
   * beside `creditUsd`, and what the cache saved against fresh input. Null for an unknown model.
   */
  atPrices: { freshUsd: number; cachedUsd: number; outputUsd: number; cacheSavedUsd: number } | null;
}

/** Use per upstream and model from UTC day `fromDay` on, busiest first. */
export function upstreamModelUsage(sql: Sql, fromDay: number): UpstreamModelUsage[] {
  const rows = sql
    .exec<{ upstream: string; model: string; requests: number; errors: number; prompt: number; cached: number; completion: number; credit: number }>(
      `SELECT upstream, model, SUM(requests) AS requests, SUM(errors) AS errors, SUM(prompt_tokens) AS prompt, SUM(cached_tokens) AS cached,
              SUM(completion_tokens) AS completion, SUM(credit_usd) AS credit
         FROM upstream_model_daily WHERE day >= ? GROUP BY upstream, model ORDER BY requests DESC, upstream, model`,
      fromDay,
    )
    .toArray();
  return rows.map((row) => {
    const fresh = Math.max(0, row.prompt - row.cached);
    const known = modelById(row.model);
    const prices = known ? creditPrices(onUpstream(known, row.upstream as Provider)) : undefined;
    const usd = (tokens: number, perMillion: number) => round((tokens * perMillion) / 1_000_000);
    return {
      upstream: row.upstream,
      model: row.model,
      requests: row.requests,
      errors: row.errors,
      freshTokens: fresh,
      cachedTokens: row.cached,
      outputTokens: row.completion,
      cacheHitRate: row.prompt > 0 ? Math.round((row.cached / row.prompt) * 10_000) / 10_000 : null,
      creditUsd: round(row.credit),
      atPrices: prices
        ? { freshUsd: usd(fresh, prices.input), cachedUsd: usd(row.cached, prices.cached), outputUsd: usd(row.completion, prices.output), cacheSavedUsd: usd(row.cached, Math.max(0, prices.input - prices.cached)) }
        : null,
    };
  });
}

// ─── Speed probes ────────────────────────────────────────────────────────────

export interface ProbeRecord {
  at: number;
  provider: ProviderId;
  model: string;
  ok: boolean;
  ttftMs: number | null;
  tokensPerSecond: number | null;
  completionTokens: number | null;
  costUsd: number;
  /** What went wrong, as a short code ("http_503", "timeout", "no_usage"); never a response body. */
  error: string | null;
}

export function insertProbe(sql: Sql, probe: ProbeRecord): void {
  sql.exec(
    "INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    probe.at,
    probe.provider,
    probe.model,
    probe.ok ? 1 : 0,
    probe.ttftMs,
    probe.tokensPerSecond,
    probe.completionTokens,
    probe.costUsd,
    probe.error,
  );
  sql.exec("DELETE FROM provider_probes WHERE at < ?", probe.at - PROBES_KEEP_MS);
}

export function probeHistory(sql: Sql, since: number, limit = 500): ProbeRecord[] {
  return sql
    .exec<{ at: number; provider: string; model: string; ok: number; ttft_ms: number | null; tokens_per_second: number | null; completion_tokens: number | null; cost_usd: number; error: string | null }>(
      "SELECT at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error FROM provider_probes WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?",
      since,
      limit,
    )
    .toArray()
    .map((row) => ({
      at: row.at,
      provider: row.provider as ProviderId,
      model: row.model,
      ok: row.ok === 1,
      ttftMs: row.ttft_ms,
      tokensPerSecond: row.tokens_per_second,
      completionTokens: row.completion_tokens,
      costUsd: row.cost_usd,
      error: row.error,
    }));
}

/** What /v1/providers shows for one model: measured speed and reliability, or nulls when nothing was measured. */
export interface ModelMeasure {
  tokensPerSecond: number | null;
  ttftMs: number | null;
  successRate24h: number | null;
  measuredAt: number | null;
  /** How many samples the numbers come from: real requests (traffic) or probes. */
  sampleCount: number;
  /** Where the numbers came from: real requests ("traffic") or the 10-minute probes ("probes"). */
  source: "traffic" | "probes";
}

/** Real requests a model needs in 24 hours before its own numbers replace the probes'. */
export const TRAFFIC_MIN_REQUESTS = 20;
/** Streams shorter than this many output tokens say little about speed and are left out of it. */
const SPEED_MIN_TOKENS = 20;
/** The most recent real requests read per model. */
const TRAFFIC_SAMPLE = 500;

/**
 * Per model over the last 24 hours: the median tokens a second and time to first token, and
 * the share of requests that didn't fail upstream. From real traffic when the model had at
 * least TRAFFIC_MIN_REQUESTS (external traffic only: admin and internal-account requests are
 * excluded), else from the probes. `measuredAt` is the last probe or request used.
 */
export function modelMeasures(sql: Sql, now: number): Map<string, ModelMeasure> {
  const since = now - DAY_MS;
  const out = new Map<string, ModelMeasure>();
  for (const model of FREE_MODELS) {
    for (const { provider } of upstreamsOf(model)) {
      if (!(PROVIDER_IDS as readonly string[]).includes(provider)) continue;
      const measure = upstreamMeasure(sql, model.id, provider, since);
      if (measure) out.set(measureKey(model.id, provider, model.provider), measure);
    }
  }
  return out;
}

/**
 * The key of one upstream's measure in `modelMeasures`: the model id for its own provider, and
 * "<id>@<provider>" for a backup upstream (GLM 5.3 Flash on Open Relay: "z-ai/glm-5.3-flash@openrelay").
 */
export function measureKey(modelId: string, provider: string, ownProvider: string): string {
  return provider === ownProvider ? modelId : `${modelId}@${provider}`;
}

/** One upstream's measure of one model: its real traffic when there is enough, else its probes; undefined with neither. */
function upstreamMeasure(sql: Sql, modelId: string, provider: string, since: number): ModelMeasure | undefined {
  const traffic = sql
    .exec<{ at: number; ttft_ms: number | null; latency_ms: number | null; completion_tokens: number; upstream_error: number }>(
      `SELECT at, ttft_ms, latency_ms, completion_tokens, upstream_error FROM requests
       WHERE model = ? AND at >= ? AND upstream = ? AND status != 'abandoned' AND is_admin = 0 ORDER BY at DESC LIMIT ${TRAFFIC_SAMPLE}`,
      modelId,
      since,
      provider,
    )
    .toArray();
  if (traffic.length >= TRAFFIC_MIN_REQUESTS) {
    const speeds = traffic
      .filter((row) => row.upstream_error === 0 && row.ttft_ms !== null && row.latency_ms !== null && row.latency_ms > row.ttft_ms && row.completion_tokens >= SPEED_MIN_TOKENS)
      .map((row) => (row.completion_tokens * 1000) / (row.latency_ms! - row.ttft_ms!));
    const ttfts = traffic.filter((row) => row.upstream_error === 0 && row.ttft_ms !== null).map((row) => row.ttft_ms!);
    return {
      tokensPerSecond: roundTo(median(speeds), 1),
      ttftMs: roundTo(median(ttfts), 0),
      successRate24h: roundTo(traffic.filter((row) => row.upstream_error === 0).length / traffic.length, 4),
      measuredAt: traffic[0]!.at,
      sampleCount: traffic.length,
      source: "traffic",
    };
  }
  const probes = sql
    .exec<{ at: number; ok: number; ttft_ms: number | null; tokens_per_second: number | null }>(
      "SELECT at, ok, ttft_ms, tokens_per_second FROM provider_probes WHERE model = ? AND provider = ? AND at >= ? ORDER BY at DESC",
      modelId,
      provider,
      since,
    )
    .toArray();
  if (probes.length === 0) return undefined;
  const good = probes.filter((row) => row.ok === 1);
  return {
    tokensPerSecond: roundTo(median(good.map((row) => row.tokens_per_second).filter((value): value is number => value !== null)), 1),
    ttftMs: roundTo(median(good.map((row) => row.ttft_ms).filter((value): value is number => value !== null)), 0),
    successRate24h: roundTo(good.length / probes.length, 4),
    measuredAt: probes[0]!.at,
    sampleCount: probes.length,
    source: "probes",
  };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** ENG-1038: nearest-rank percentile of `values` (p in 0..1), or null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(Math.min(1, Math.max(0, p)) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

// ─── ENG-904: recent speed measures for tiered routing ───────────────────────

/** ENG-904: an upstream's recent speed measure: median tok/s over a short recent window. */
export interface SpeedMeasure {
  tokensPerSecond: number;
  ttftMs: number | null;
  /** Completed speed samples the median came from. */
  sampleCount: number;
  source: "traffic" | "probes";
  /** When the newest sample used was taken (Unix ms). */
  measuredAt: number;
  /** The window the measure looked at (ms). */
  windowMs: number;
  /** ENG-939: recent-window attempts and failures (non-abandoned traffic plus probes in the window). */
  recentAttempts?: number;
  recentFailures?: number;
  /** ENG-939: the recent window shows the provider failing (failures with no successes, or a failure rate over RECENT_FAILURE_RATE with at least RECENT_FAILURE_MIN_ATTEMPTS attempts). */
  failing?: boolean;
  /** ENG-966: where ttftMs came from ("traffic" or "probes"), or null when no TTFT was measured. */
  ttftSource?: "traffic" | "probes" | null;
  /** ENG-966: successful traffic TTFT samples in the recent window. */
  trafficTtftSamples?: number;
  /** ENG-966: median TTFT (ms) of successful traffic in the 24h before the recent window, when at least TTFT_BASELINE_MIN_SAMPLES exist. */
  baselineTtftMs?: number | null;
  /** ENG-966: successful traffic TTFT samples in the 24h baseline window. */
  baselineTtftSamples?: number;
  /** ENG-1038: p90 time to first token (ms) over the same TTFT samples; lower is better when picking the next provider. */
  ttftP90Ms?: number | null;
}

/** ENG-904: completed real-traffic requests (completion ≥ 20 tokens) needed in the recent window before traffic measures speed. */
export const RECENT_TRAFFIC_MIN_REQUESTS = 10;
/** ENG-904: ok probes needed in the window before probes measure speed. */
export const RECENT_MIN_PROBES = 3;
/** ENG-966: successful traffic TTFT samples needed in the recent window before traffic TTFT replaces probe TTFT. */
export const RECENT_TRAFFIC_MIN_TTFT_SAMPLES = 3;
/** ENG-966: successful traffic TTFT samples needed in the 24h baseline before the relative TTFT ratio applies. */
export const TTFT_BASELINE_MIN_SAMPLES = 20;
/** ENG-939: attempts needed in the recent window before a failure rate flags the provider as failing. */
export const RECENT_FAILURE_MIN_ATTEMPTS = 10;
/** ENG-939: failure rate over this share of recent attempts flags the provider as failing. */
export const RECENT_FAILURE_RATE = 0.2;

/** Recent measures of every model upstream (ENG-904): see recentUpstreamMeasure. */
export function recentMeasures(sql: Sql, now: number, windowMs: number): Map<string, SpeedMeasure> {
  const out = new Map<string, SpeedMeasure>();
  for (const model of FREE_MODELS) {
    for (const { provider } of upstreamsOf(model)) {
      if (!(PROVIDER_IDS as readonly string[]).includes(provider)) continue;
      const measure = recentUpstreamMeasure(sql, model.id, provider, now, windowMs);
      if (measure) out.set(measureKey(model.id, provider, model.provider), measure);
    }
  }
  return out;
}

/**
 * ENG-904 / ENG-939: one upstream's recent speed over the last `windowMs`. Real traffic when at
 * least RECENT_TRAFFIC_MIN_REQUESTS completed requests (upstream ok, ttft and latency known,
 * completion ≥ SPEED_MIN_TOKENS) fall in the window (external traffic only: admin and
 * internal-account requests are excluded); else its probes when at least
 * RECENT_MIN_PROBES ok probes fall in the window. ENG-939: a window with any attempts (traffic
 * or probes) but no qualifying measure returns undefined instead of falling back to stale 24h
 * probes, and the measure carries the window's recent attempts, failures and `failing` flag.
 * Only a window with no attempts at all (thin traffic) falls back to good probes in the last 24
 * hours. Undefined with neither: never first choice.
 */
function recentUpstreamMeasure(sql: Sql, modelId: string, provider: string, now: number, windowMs: number): SpeedMeasure | undefined {
  const since = now - windowMs;
  const traffic = sql
    .exec<{ at: number; ttft_ms: number | null; latency_ms: number | null; completion_tokens: number; upstream_error: number }>(
      `SELECT at, ttft_ms, latency_ms, completion_tokens, upstream_error FROM requests
       WHERE model = ? AND at >= ? AND upstream = ? AND status != 'abandoned' AND is_admin = 0 ORDER BY at DESC LIMIT ${TRAFFIC_SAMPLE}`,
      modelId,
      since,
      provider,
    )
    .toArray();
  const probeRows = sql
    .exec<{ at: number; ok: number; ttft_ms: number | null; tokens_per_second: number | null }>(
      "SELECT at, ok, ttft_ms, tokens_per_second FROM provider_probes WHERE model = ? AND provider = ? AND at >= ? ORDER BY at DESC",
      modelId,
      provider,
      since,
    )
    .toArray();
  const goodProbes = probeRows.filter((row) => row.ok === 1 && row.tokens_per_second !== null && Number.isFinite(row.tokens_per_second) && row.tokens_per_second > 0);
  const trafficFailures = traffic.filter((row) => row.upstream_error !== 0).length;
  const probeFailures = probeRows.filter((row) => row.ok !== 1).length;
  const attempts = traffic.length + probeRows.length;
  const failures = trafficFailures + probeFailures;
  const successes = attempts - failures;
  const failing = attempts > 0 && ((failures > 0 && successes === 0) || (attempts >= RECENT_FAILURE_MIN_ATTEMPTS && failures / attempts > RECENT_FAILURE_RATE));
  const health = { recentAttempts: attempts, recentFailures: failures, failing };
  // ENG-966: TTFT comes from every successful traffic row, not only completed speed rows.
  const trafficTtfts = traffic.filter((row) => row.upstream_error === 0 && row.ttft_ms !== null).map((row) => row.ttft_ms!);
  const baselineRows = sql
    .exec<{ ttft_ms: number }>(
      `SELECT ttft_ms FROM requests
       WHERE model = ? AND at >= ? AND at < ? AND upstream = ? AND status != 'abandoned' AND upstream_error = 0 AND ttft_ms IS NOT NULL AND is_admin = 0
       ORDER BY at DESC LIMIT 2000`,
      modelId,
      now - DAY_MS,
      since,
      provider,
    )
    .toArray();
  const baselineTtfts = baselineRows.map((row) => row.ttft_ms);
  const baselineTtftSamples = baselineTtfts.length;
  const baselineTtftMs = baselineTtftSamples >= TTFT_BASELINE_MIN_SAMPLES ? roundTo(median(baselineTtfts), 0) : null;
  const completed = traffic.filter((row) => row.upstream_error === 0 && row.ttft_ms !== null && row.latency_ms !== null && row.latency_ms > row.ttft_ms && row.completion_tokens >= SPEED_MIN_TOKENS);
  if (completed.length >= RECENT_TRAFFIC_MIN_REQUESTS) {
    const speeds = completed.map((row) => (row.completion_tokens * 1000) / (row.latency_ms! - row.ttft_ms!));
    const trafficTtftP90Ms = trafficTtfts.length >= RECENT_TRAFFIC_MIN_TTFT_SAMPLES ? roundTo(percentile(trafficTtfts, 0.9), 0) : null;
    return {
      tokensPerSecond: roundTo(median(speeds), 1) ?? 0,
      ttftMs: roundTo(median(trafficTtfts), 0),
      ttftP90Ms: trafficTtftP90Ms,
      ttftSource: "traffic",
      trafficTtftSamples: trafficTtfts.length,
      baselineTtftMs,
      baselineTtftSamples,
      sampleCount: completed.length,
      source: "traffic",
      measuredAt: completed[0]!.at,
      windowMs,
      ...health,
    };
  }
  if (goodProbes.length >= RECENT_MIN_PROBES) {
    const speeds = goodProbes.map((row) => row.tokens_per_second!);
    const probeTtfts = goodProbes.map((row) => row.ttft_ms).filter((value): value is number => value !== null);
    const useTrafficTtft = trafficTtfts.length >= RECENT_TRAFFIC_MIN_TTFT_SAMPLES;
    const ttftMs = useTrafficTtft ? roundTo(median(trafficTtfts), 0) : roundTo(median(probeTtfts), 0);
    const ttftP90Ms = useTrafficTtft
      ? trafficTtfts.length >= RECENT_TRAFFIC_MIN_TTFT_SAMPLES
        ? roundTo(percentile(trafficTtfts, 0.9), 0)
        : null
      : probeTtfts.length >= RECENT_MIN_PROBES
        ? roundTo(percentile(probeTtfts, 0.9), 0)
        : null;
    return {
      tokensPerSecond: roundTo(median(speeds), 1) ?? 0,
      ttftMs,
      ttftP90Ms,
      ttftSource: useTrafficTtft ? "traffic" : ttftMs !== null ? "probes" : null,
      trafficTtftSamples: trafficTtfts.length,
      baselineTtftMs,
      baselineTtftSamples,
      sampleCount: goodProbes.length,
      source: "probes",
      measuredAt: goodProbes[0]!.at,
      windowMs,
      ...health,
    };
  }
  if (attempts > 0) return undefined;
  const staleProbes = sql
    .exec<{ at: number; ok: number; ttft_ms: number | null; tokens_per_second: number | null }>(
      "SELECT at, ok, ttft_ms, tokens_per_second FROM provider_probes WHERE model = ? AND provider = ? AND at >= ? ORDER BY at DESC",
      modelId,
      provider,
      now - DAY_MS,
    )
    .toArray();
  const goodStale = staleProbes.filter((row) => row.ok === 1 && row.tokens_per_second !== null && Number.isFinite(row.tokens_per_second) && row.tokens_per_second > 0);
  if (goodStale.length < RECENT_MIN_PROBES) return undefined;
  const staleSpeeds = goodStale.map((row) => row.tokens_per_second!);
  const staleTtfts = goodStale.map((row) => row.ttft_ms).filter((value): value is number => value !== null);
  const staleTtftMs = roundTo(median(staleTtfts), 0);
  const staleTtftP90Ms = staleTtfts.length >= RECENT_MIN_PROBES ? roundTo(percentile(staleTtfts, 0.9), 0) : null;
  return {
    tokensPerSecond: roundTo(median(staleSpeeds), 1) ?? 0,
    ttftMs: staleTtftMs,
    ttftP90Ms: staleTtftP90Ms,
    ttftSource: staleTtftMs !== null ? "probes" : null,
    trafficTtftSamples: 0,
    baselineTtftMs: null,
    baselineTtftSamples: 0,
    sampleCount: goodStale.length,
    source: "probes",
    measuredAt: goodStale[0]!.at,
    windowMs: DAY_MS,
    recentAttempts: 0,
    recentFailures: 0,
    failing: false,
  };
}

/**
 * ENG-815: approximate selector metrics from the SQL tables: requests and probes over the
 * baseline window, plus provider-billed cost over the last day. Everything is labelled
 * "approximate" (response-wide timings, not per-attempt attribution).
 */
export function selectorMetricsApproximate(sql: Sql, now: number, rules: SelectorRules): SelectorMetricsView {
  const since = now - rules.baselineWindowMs;
  const requestRows = sql
    .exec<{ at: number; model: string; upstream: string; status: string; upstream_error: number; ttft_ms: number | null; latency_ms: number | null; completion_tokens: number }>(
      "SELECT at, model, upstream, status, upstream_error, ttft_ms, latency_ms, completion_tokens FROM requests WHERE at >= ? AND status != 'abandoned' ORDER BY at DESC LIMIT 5000",
      since,
    )
    .toArray();
  const requests: SelectorRequestRow[] = requestRows.map((row) => ({
    at: row.at,
    model: row.model,
    upstream: row.upstream,
    status: row.status,
    upstreamError: row.upstream_error === 1,
    ttftMs: row.ttft_ms,
    latencyMs: row.latency_ms,
    completionTokens: row.completion_tokens,
  }));
  const { probes, costs } = selectorProbesAndCosts(sql, now, rules);
  return buildApproximateSelectorMetrics({ now, rules, requests, probes, costs });
}

function selectorProbesAndCosts(sql: Sql, now: number, rules: SelectorRules): { probes: SelectorProbeRow[]; costs: Record<string, SelectorCost> } {
  const since = now - rules.baselineWindowMs;
  const probeRows = sql
    .exec<{ at: number; provider: string; model: string; ok: number; ttft_ms: number | null; tokens_per_second: number | null }>(
      "SELECT at, provider, model, ok, ttft_ms, tokens_per_second FROM provider_probes WHERE at >= ? ORDER BY at DESC LIMIT 1000",
      since,
    )
    .toArray();
  const probes: SelectorProbeRow[] = probeRows.map((row) => ({
    at: row.at,
    provider: row.provider,
    model: row.model,
    ok: row.ok === 1,
    ttftMs: row.ttft_ms,
    tokensPerSecond: row.tokens_per_second,
  }));
  const costRows = sql
    .exec<{ provider: string; model: string; billed_real: number | null; billed: number | null; real: number | null; list: number | null }>(
      `SELECT provider, model,
              SUM(CASE WHEN reported_usd IS NOT NULL THEN prompt_tokens + completion_tokens ELSE 0 END) AS billed_real,
              SUM(reported_usd) AS billed,
              SUM(prompt_tokens + completion_tokens) AS real,
              SUM(actual_usd) AS list
         FROM provider_attempts WHERE at >= ? AND at < ? GROUP BY provider, model`,
      now - DAY_MS,
      now,
    )
    .toArray();
  const costInputs: SelectorCostInput[] = costRows.map((row) => {
    const billedReal = row.billed_real ?? 0;
    const billed = row.billed ?? null;
    return {
      provider: row.provider,
      model: row.model,
      billedUsd: billedReal > 0 && billed !== null ? billed : null,
      billedRealTokens: billedReal,
      listUsd: row.list ?? null,
      realTokens: row.real ?? 0,
    };
  });
  const costs = buildSelectorCosts({ now, windowMs: DAY_MS, rows: costInputs });
  return { probes, costs };
}

/**
 * ENG-815 Tuesday adapter: per-attempt upstream-only selector metrics (#973 columns:
 * attempt_start_ms / headers_ms / first_content_ms / last_content_ms). Rows without per-attempt
 * timings are skipped; quality is "per_attempt".
 */
export function selectorMetricsPerAttempt(sql: Sql, now: number, rules: SelectorRules): SelectorMetricsView {
  const since = now - rules.baselineWindowMs;
  const rows = sql
    .exec<{ at: number; model: string; upstream: string; status: string; upstream_error: number; completion_tokens: number; attempt_start_ms: number | null; headers_ms: number | null; first_content_ms: number | null; last_content_ms: number | null }>(
      "SELECT at, model, upstream, status, upstream_error, completion_tokens, attempt_start_ms, headers_ms, first_content_ms, last_content_ms FROM requests WHERE at >= ? AND status != 'abandoned' AND attempt_start_ms IS NOT NULL ORDER BY at DESC LIMIT 5000",
      since,
    )
    .toArray();
  const attempts: SelectorAttemptRow[] = rows.map((row) => ({
    at: row.at,
    model: row.model,
    upstream: row.upstream,
    status: row.status,
    upstreamError: row.upstream_error === 1,
    completionTokens: row.completion_tokens,
    attemptStartMs: row.attempt_start_ms,
    headersMs: row.headers_ms,
    firstContentMs: row.first_content_ms,
    lastContentMs: row.last_content_ms,
  }));
  const { probes, costs } = selectorProbesAndCosts(sql, now, rules);
  return buildPerAttemptSelectorMetrics({ now, rules, attempts, probes, costs });
}

/** ENG-914: observed Standard DeepSeek 1214 speed per caller speed tier. */
export interface TierSpeedStat {
  tier: SpeedTier;
  requests: number;
  samples: number;
  medianToksPerSec: number | null;
  ttftP50Ms: number | null;
  upstreams: Array<{ upstream: string; requests: number; samples: number; medianToksPerSec: number | null; ttftP50Ms: number | null }>;
}

/**
 * Completed-request two-middle median in [since, until), shared by Standard and Ultra Fast.
 * A named tier preserves Standard's caller-tier semantics; non-internal excludes admins and
 * internal-tier requests while including legacy NULL tiers. Never falls back to probes.
 */
export function observedSpeedMedian(sql: Sql, input: { since: number; until: number; modelId: string; audience: SpeedTier | "non-internal"; upstream?: string }): { samples: number; medianToksPerSec: number | null } {
  const audienceFilter = input.audience === "non-internal" ? "is_admin = 0 AND speed_tier IS NOT 'internal'" : "speed_tier = ?";
  const upstreamFilter = input.upstream === undefined ? "" : " AND upstream = ?";
  const params = [input.since, input.until, input.modelId, ...(input.audience === "non-internal" ? [] : [input.audience]), ...(input.upstream === undefined ? [] : [input.upstream])];
  const row = sql
    .exec<{ samples: number | null; median_toks_per_sec: number | null }>(
      `SELECT MAX(n) AS samples, AVG(speed) AS median_toks_per_sec FROM (
         SELECT completion_tokens * 1.0 / ((latency_ms - ttft_ms) / 1000.0) AS speed,
           ROW_NUMBER() OVER (ORDER BY completion_tokens * 1.0 / ((latency_ms - ttft_ms) / 1000.0)) AS rn,
           COUNT(*) OVER () AS n
         FROM requests
         WHERE at >= ? AND at < ? AND model = ? AND ${audienceFilter} AND status = 'ok' AND completion_tokens >= 100
           AND latency_ms IS NOT NULL AND ttft_ms IS NOT NULL AND latency_ms > ttft_ms${upstreamFilter}
       ) WHERE rn IN ((n + 1) / 2, (n + 2) / 2)`,
      ...params,
    )
    .toArray()[0];
  return { samples: Number(row?.samples ?? 0), medianToksPerSec: roundTo(row?.median_toks_per_sec ?? null, 1) };
}

/**
 * ENG-914: observed speed per caller speed tier (internal, paid, free) for one model in
 * [since, until). Speed and TTFT use the same definitions as speedExposure in directory-object.ts.
 */
export function observedTierSpeed(sql: Sql, input: { since: number; until: number; modelId: string }): TierSpeedStat[] {
  const tiers: SpeedTier[] = ["internal", "paid", "free"];
  const speedMedian = (tier: SpeedTier, upstream?: string) => observedSpeedMedian(sql, { ...input, audience: tier, upstream });
  const ttftP50 = (tier: SpeedTier, upstream?: string): number | null => {
    const upstreamFilter = upstream === undefined ? "" : " AND upstream = ?";
    const params = [input.since, input.until, input.modelId, tier, ...(upstream === undefined ? [] : [upstream])];
    const row = sql
      .exec<{ ttft_p50_ms: number | null }>(
        `SELECT MAX(ttft_ms) AS ttft_p50_ms FROM (
           SELECT ttft_ms, ROW_NUMBER() OVER (ORDER BY ttft_ms) AS rn, COUNT(*) OVER () AS n
           FROM requests
           WHERE at >= ? AND at < ? AND model = ? AND speed_tier = ? AND status = 'ok' AND ttft_ms IS NOT NULL${upstreamFilter}
         ) WHERE rn = (n + 1) / 2`,
        ...params,
      )
      .toArray()[0];
    return row?.ttft_p50_ms ?? null;
  };
  return tiers.map((tier) => {
    const upstreamRows = sql
      .exec<{ upstream: string; requests: number }>(
        `SELECT upstream, COUNT(*) AS requests FROM requests
         WHERE at >= ? AND at < ? AND model = ? AND speed_tier = ?
         GROUP BY upstream ORDER BY requests DESC, upstream ASC`,
        input.since,
        input.until,
        input.modelId,
        tier,
      )
      .toArray();
    const requests = upstreamRows.reduce((sum, row) => sum + Number(row.requests), 0);
    const overall = speedMedian(tier);
    const upstreams = upstreamRows.map((row) => {
      const speed = speedMedian(tier, row.upstream);
      return {
        upstream: row.upstream,
        requests: Number(row.requests),
        samples: speed.samples,
        medianToksPerSec: speed.medianToksPerSec,
        ttftP50Ms: ttftP50(tier, row.upstream),
      };
    });
    return {
      tier,
      requests,
      samples: overall.samples,
      medianToksPerSec: overall.medianToksPerSec,
      ttftP50Ms: ttftP50(tier),
      upstreams,
    };
  });
}

function roundTo(value: number | null, digits: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
