/**
 * Routing safety (ENG-385): the auto-rollback's pure half. The canary cap's constant lives in
 * providers.ts (FIRST_CHOICE_CANARY_PERCENT); this module holds the failure counts, the
 * pause/alert decisions and the schema, with no I/O, so it is unit-testable.
 *
 * A request is attributed to the upstream that served it (attribute = 1). Legacy rows without an
 * attribution (attribute = 0) count to every upstream of the model, an estimate. A failure is an
 * upstream error, a timeout, an error or a rate limit; a stream_error with upstreamError = 0 is
 * not (the content was clamped, not the upstream failing).
 *
 * ENG-897: decisions are keyed by (upstream, model), but applying one writes the provider-wide
 * `providerStatus.<upstream>` = "paused", so the alert subject/text/slack say provider-wide and
 * the applied alert names every model the upstream serves. Counting 429s/timeouts as failures is
 * the current policy owned by ENG-821; this wording/scope change does not alter thresholds or
 * counting.
 */

import { FREE_MODELS, modelById, upstreamsOf } from "./models.js";
import { routeCallers, routeUsable, type ProviderConfig, type ProviderKeys, type ProviderSpend } from "./providers.js";

/** One upstream, one model: pause it when more than this share of its requests failed… */
export const AUTO_PAUSE_FAILURE_RATE = 0.2;
/** …with at least this many requests in the window. */
export const AUTO_PAUSE_MIN_REQUESTS = 20;
/** The window the upstream's failure rate is read over. */
export const AUTO_PAUSE_WINDOW_MS = 120_000;
/** A model's user-visible error rate that is an incident, not a wobble… */
export const USER_ERROR_NOTICE_RATE = 0.15;
/** …sustained over this window. */
export const USER_ERROR_WINDOW_MS = 900_000;
/** …with at least this many served requests. */
export const USER_ERROR_MIN_REQUESTS = 20;
/** At most one notice per model per hour. */
export const USER_ERROR_NOTICE_THROTTLE_MS = 3_600_000;

/** One request row as the counts read it: who served it, and whether the upstream failed. */
export interface UpstreamFailureRow {
  at: number;
  upstream: string;
  model: string;
  /** 1: the row names the upstream that served it; 0: legacy, no attribution (counts to every upstream). */
  attribute: number;
  upstreamError: number;
  upstreamOutcome: string;
  status: string;
}

export interface FailureCounts {
  requests: number;
  failures: number;
}

/** Whether a request's upstream failed it (the auto-rollback's definition). */
export function isUpstreamFailure(record: { upstreamError?: number | boolean; upstreamOutcome?: string; status?: string }): boolean {
  if (record.upstreamError === 1 || record.upstreamError === true) return true;
  return record.upstreamOutcome === "timeout" || record.upstreamOutcome === "error" || record.upstreamOutcome === "rate_limited";
}

function bump(map: Map<string, FailureCounts>, key: string, failed: boolean): void {
  const counts = map.get(key) ?? { requests: 0, failures: 0 };
  counts.requests += 1;
  if (failed) counts.failures += 1;
  map.set(key, counts);
}

/** Requests and failures per `${upstream}|${model}` since `since`; legacy rows count to every upstream. */
export function upstreamFailureCounts(rows: readonly UpstreamFailureRow[], since: number): Map<string, FailureCounts> {
  const out = new Map<string, FailureCounts>();
  for (const row of rows) {
    if (row.at < since || row.status === "abandoned") continue;
    const failed = isUpstreamFailure(row);
    if (row.attribute === 1) {
      bump(out, `${row.upstream}|${row.model}`, failed);
      continue;
    }
    const model = modelById(row.model);
    if (!model) continue;
    for (const upstream of upstreamsOf(model)) bump(out, `${upstream.provider}|${row.model}`, failed);
  }
  return out;
}

export interface AutoPauseDecision {
  upstream: string;
  model: string;
  requests: number;
  failures: number;
  rate: number;
  subject: string;
  text: string;
  slack: string;
}

/** A model whose user-visible error rate is worth a notice (ENG-571). */
export interface UserErrorDecision {
  model: string;
  requests: number;
  failures: number;
  rate: number;
  subject: string;
  text: string;
  slack: string;
}

/** "12.5%": the rate to one decimal. */
function percent(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

/**
 * Which upstreams to pause, from the counts. ENG-897: the decision is keyed by (upstream, model),
 * but the applied pause is provider-wide, so the wording states that scope.
 */
export function autoPauseDecisions(entryCounts: ReadonlyMap<string, FailureCounts>): AutoPauseDecision[] {
  const decisions: AutoPauseDecision[] = [];
  for (const [key, counts] of entryCounts) {
    if (counts.requests < AUTO_PAUSE_MIN_REQUESTS) continue;
    const rate = counts.failures / counts.requests;
    if (!(rate > AUTO_PAUSE_FAILURE_RATE)) continue;
    const split = key.indexOf("|");
    const upstream = key.slice(0, split);
    const model = key.slice(split + 1);
    const first = `dl free tier: ${upstream} failed ${counts.failures} of ${counts.requests} requests for ${model} in the last 2 minutes (${percent(rate)}).`;
    decisions.push({
      upstream,
      model,
      requests: counts.requests,
      failures: counts.failures,
      rate,
      subject: `dl free tier: auto-paused ${upstream} (provider-wide) after ${model} failures`,
      text: `${first} It is paused provider-wide now (auto: error rate): requests for every model ${upstream} serves go to their other upstreams.`,
      slack: `${first} ${upstream} is paused provider-wide (all models) for now.`,
    });
  }
  return decisions;
}

/**
 * ENG-571: the models whose users are seeing errors. A request the router served after a failover
 * is not an error; only a request where the client got an error counts, so the counts read here
 * are served requests and client-visible failures, not upstream failures.
 */
export function userErrorDecisions(counts: ReadonlyMap<string, FailureCounts>): UserErrorDecision[] {
  const decisions: UserErrorDecision[] = [];
  for (const [model, entry] of counts) {
    if (entry.requests < USER_ERROR_MIN_REQUESTS) continue;
    const rate = entry.failures / entry.requests;
    if (!(rate > USER_ERROR_NOTICE_RATE)) continue;
    decisions.push({
      model,
      requests: entry.requests,
      failures: entry.failures,
      rate,
      subject: `dl free tier: ${model} failing for users (${percent(rate)})`,
      text: `dl free tier: ${model} failed ${entry.failures} of ${entry.requests} user requests in the last 15 minutes (${percent(rate)}). Requests the router retried on another upstream are not counted.`,
      slack: `dl free tier: ${model} failing for users (${percent(rate)}) — ${entry.failures} of ${entry.requests} requests in the last 15 minutes`,
    });
  }
  return decisions;
}

/** The day's notices as one line for the daily roll-up; "" when there were none. */
export function userErrorRollup(rows: ReadonlyArray<{ model: string; notices: number; worstRate: number }>): string {
  if (rows.length === 0) return "";
  const total = rows.reduce((sum, row) => sum + row.notices, 0);
  const parts = rows.map((row) => `${row.model} ${row.notices} (worst ${percent(row.worstRate)})`);
  return `dl free tier: ${total} user-error notices in the last 24h — ${parts.join(", ")}`;
}

/**
 * ENG-588 / ENG-880: the models a pause of `upstream` would leave with no usable upstream for at
 * least one protected caller class that could use it before (Free, Standard paid, Fast, and an
 * allowlisted caller when an allowlist is set). Route-aware: a provider only Fast plans or an
 * allowlist can reach (Fireworks for Standard DeepSeek) is not a Standard fallback, while a
 * genuinely ungated backup (Fireworks for Hy4.1 Flash) counts. `alsoPaused` holds other providers
 * paused in the same request or run, treated as gone too. Empty means the pause takes no class's
 * last route away (it does not promise the remaining routes are healthy).
 */
export function modelsLeftDarkByRoute(
  config: ProviderConfig & ProviderKeys,
  spend: ProviderSpend,
  upstream: string,
  alsoPaused: ReadonlySet<string> = new Set(),
): Array<{ id: string; name: string }> {
  const callers = routeCallers(config);
  const out: Array<{ id: string; name: string }> = [];
  for (const model of FREE_MODELS) {
    const providers = upstreamsOf(model).map((entry) => entry.provider as string);
    if (!providers.includes(upstream)) continue;
    const losesLast = callers.some(
      (caller) =>
        routeUsable(config, model, upstream, spend, caller) &&
        !providers.some((provider) => provider !== upstream && !alsoPaused.has(provider) && routeUsable(config, model, provider, spend, caller)),
    );
    if (losesLast) out.push({ id: model.id, name: model.name });
  }
  return out;
}

/** The auto-rollback's tables (directory-object.ts runs them at start-up). */
export const ROUTING_SAFETY_SCHEMA = [
  // Requests and failures per upstream, model and minute: the 2- and 5-minute windows.
  `CREATE TABLE IF NOT EXISTS upstream_failure_minutes (
     minute   INTEGER NOT NULL,
     upstream TEXT NOT NULL,
     model    TEXT NOT NULL,
     requests INTEGER NOT NULL,
     failures INTEGER NOT NULL,
     PRIMARY KEY (minute, upstream, model)
   ) WITHOUT ROWID`,
  // ENG-821: additive observations, separate from the unchanged auto-pause counters.
  // Minute first in the primary key bounds cron reads without scanning raw requests.
  `CREATE TABLE IF NOT EXISTS upstream_failure_observations (
     minute INTEGER NOT NULL,
     upstream TEXT NOT NULL,
     model TEXT NOT NULL,
     timeouts INTEGER NOT NULL,
     content_timeouts INTEGER NOT NULL,
     provider_failures INTEGER NOT NULL,
     PRIMARY KEY (minute, upstream, model)
   ) WITHOUT ROWID`,
  // The last time an upstream served a model successfully: the canary cap's 24h exemption.
  `CREATE TABLE IF NOT EXISTS upstream_last_ok (
     upstream TEXT NOT NULL,
     model    TEXT NOT NULL,
     at       INTEGER NOT NULL,
     PRIMARY KEY (upstream, model)
   ) WITHOUT ROWID`,
  // Pauses decided by the check, waiting for the cron step to apply them.
  `CREATE TABLE IF NOT EXISTS auto_pause (
     upstream TEXT NOT NULL,
     model    TEXT NOT NULL,
     at       INTEGER NOT NULL,
     queue_id INTEGER NOT NULL,
     PRIMARY KEY (upstream, model)
   ) WITHOUT ROWID`,
  // A manual lift of an auto-pause (admin config with autoLift).
  `CREATE TABLE IF NOT EXISTS auto_pause_lift (
     upstream  TEXT NOT NULL,
     model     TEXT NOT NULL,
     lifted_at INTEGER NOT NULL,
     PRIMARY KEY (upstream, model)
   ) WITHOUT ROWID`,
  // The last poor-model alert per model: at most one notice per model per hour.
  `CREATE TABLE IF NOT EXISTS poor_model_alert (
     model TEXT NOT NULL PRIMARY KEY,
     at    INTEGER NOT NULL
   )`,
  // ENG-571: the 15-minute user-visible signal: one bump per served request, one per
  // client-visible error. Admin and abandoned rows never count.
  `CREATE TABLE IF NOT EXISTS user_error_minutes (
     minute   INTEGER NOT NULL,
     model    TEXT NOT NULL,
     requests INTEGER NOT NULL,
     failures INTEGER NOT NULL,
     PRIMARY KEY (minute, model)
   ) WITHOUT ROWID`,
  // One row per notice sent, for the daily roll-up.
  `CREATE TABLE IF NOT EXISTS user_error_notices (
     model    TEXT NOT NULL,
     at       INTEGER NOT NULL,
     requests INTEGER NOT NULL,
     failures INTEGER NOT NULL,
     rate     REAL NOT NULL
   )`,
  // ENG-588: the last time each guard alert went out (last upstream, correlated failures), so a
  // failure that lasts isn't emailed every minute. One row per guard, not per occurrence.
  `CREATE TABLE IF NOT EXISTS guard_alerts (
     key TEXT NOT NULL PRIMARY KEY,
     at  INTEGER NOT NULL
   )`,
];
