/**
 * ENG-1164: the light daily errors rollup, stored in the off-Directory VITALS Durable Object
 * (vitals-object.ts) like the usage rollup (vitals-usage.ts) and served on its own light route,
 * GET /v1/admin/rollup-errors.json, while adminReportsOff is on and /admin/requests answers 503.
 *
 * One UTC day x status x provider x model, built by the 10-minute tick from a few bounded
 * Directory reads (rollupErrorsChunk: SQL aggregates over one 6-hour slice of `requests`, never
 * the whole log in one call). Pure types and constants: no cloudflare:workers import, so tests
 * and the writer can use it directly.
 *
 * Per non-ok request row (attempt), one of three buckets:
 *   recovered    the same request (same github_id and `at`, which every attempt of one request
 *                shares) also wrote a status = 'ok' row: a later attempt or failover served it.
 *   final        it is the LAST row of a request that never wrote an ok row: the attempt whose
 *                error (or cancel) the client saw. Exactly one per user-visible failed request.
 *   superseded   an earlier failed attempt of a request that also ended in a final failure.
 * Each non-ok row is in exactly one bucket, so recovered + final + superseded = errors, the same
 * `errors` the usage rollup reports from person_daily. Admins (is_admin = 1) are left out, as in
 * the usage rollup's usage sums.
 */

import { DAY_MS, isoDay } from "./week.js";

export const ERRORS_ROLLUP_VERSION = 2;

/**
 * UTC days in the window: today plus the 7 days before it. On a Monday that covers today and the
 * whole previous week (e.g. Mon 4 Jan: 28 Dec through 4 Jan), matching the week read.
 */
export const ERRORS_ROLLUP_DAYS = 8;

/** One Directory RPC reads a 6-hour slice (4 per UTC day), keeping every call far under 250 ms CPU. */
export const ERRORS_CHUNK_MS = 6 * 3_600_000;
export const ERRORS_CHUNKS_PER_DAY = DAY_MS / ERRORS_CHUNK_MS;

/**
 * A past UTC day is settled this long after its end: a request's rows all carry the request's
 * start time `at`, so a slow failover started before midnight can still land its row just after
 * midnight. Until the day is settled it is recomputed like today.
 */
export const ERRORS_DAY_SETTLE_MS = 2 * 3_600_000;

/** Missing past days backfilled per tick (newest first), so a fresh deploy covers the window in a few ticks. */
export const ERRORS_BACKFILL_DAYS_PER_TICK = 2;

/** The tick is every 10 minutes; a run is skipped when the last save is younger than this. */
export const ERRORS_REFRESH_INTERVAL_MS = 5 * 60_000;

/** One status x provider x model bucket of failed attempts. */
export interface ErrorsRollupCombo {
  status: string;
  provider: string;
  model: string;
  /** Failed attempts whose request also wrote a status = 'ok' row (served by a later attempt/failover). */
  recovered: number;
  /** Failed attempts that were the last row of a request with no ok row (the user-visible failure). */
  final: number;
  /** Earlier failed attempts of a request that also ended in a final failure. */
  superseded: number;
  /**
   * Failed rows of this combo with upstream_error = 1 (the provider failed: error frame, dropped
   * stream, refusal, timeout); the rest have upstream_error = 0 (usually a client cancel/close,
   * e.g. the client stopped at finish_reason). ENG-1164 v2.
   */
  upstreamErrors: number;
}

/** One UTC day of the errors rollup. date is yyyy-mm-dd (UTC). */
export interface ErrorsRollupDay {
  date: string;
  /** true once the day's end is ERRORS_DAY_SETTLE_MS in the past (no more rows can land on it). */
  settled: boolean;
  /** When this day last read its Directory chunks. */
  updatedAt: string;
  /** Non-admin request rows of the day (all statuses), the same `requests` the usage rollup counts. */
  requests: number;
  /** Non-admin rows with status != 'ok' (the usage rollup's `errors`). */
  errors: number;
  /** Failed attempts recovered by a later ok attempt of the same request. */
  recovered: number;
  /** Earlier failed attempts of requests that did not end ok (see superseded above). */
  superseded: number;
  /** Failed requests: distinct requests that never wrote an ok row (= sum of combos[].final). */
  finalRequests: number;
  /** Failed attempts by status, provider and model, sorted by status, provider, model. */
  combos: ErrorsRollupCombo[];
}

export interface RollupErrors {
  source: "rollup";
  version: number;
  generatedAt: string;
  /** Start of the oldest UTC day in the window. */
  from: string;
  to: string;
  /**
   * Computed days in the window, oldest first. A day missing from this list has not been read
   * yet (the backfill fills missing past days newest first, a couple per tick).
   */
  days: ErrorsRollupDay[];
  definitions: {
    request: string;
    recovered: string;
    final: string;
    superseded: string;
    /** ENG-1164 v2: failed rows of the combo with upstream_error = 1 (provider failure); the rest are client cancels or closes (upstream_error = 0). */
    upstreamError: string;
  };
}

/** One chunk result from the Directory (rollupErrorsChunk): aggregates for [from, until). */
export interface ErrorsRollupChunk {
  from: number;
  until: number;
  requests: number;
  errors: number;
  combos: ErrorsRollupCombo[];
}

/** The window's first and last UTC day numbers (day = floor(epoch ms / DAY_MS)). */
export function errorsWindow(now: number): { today: number; firstDay: number; lastDay: number } {
  const today = Math.floor(now / DAY_MS);
  return { today, firstDay: today - (ERRORS_ROLLUP_DAYS - 1), lastDay: today };
}

/** True when a UTC day can no longer receive rows (its end plus the settle window is past). */
export function errorsDaySettled(now: number, day: number): boolean {
  return (day + 1) * DAY_MS + ERRORS_DAY_SETTLE_MS <= now;
}

/** The UTC day label for a day number. */
export function errorsDayDate(day: number): string {
  return isoDay(day * DAY_MS);
}
