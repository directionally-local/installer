/**
 * ENG-1227 (ENG-1222 B): the analytics `request` and `usage_day` event payloads for PostHog
 * (dl-brain shared/analytics-events.md), built from fields the request row, the supplier ledger
 * (supplier_cost_daily) and `person_daily` already hold. Pure JSON payloads: no PII, no content,
 * no IP. The outbox (ENG-1226, Mateo) writes and ships them; this module never touches the
 * network and never reads the Directory's reporting tables beyond the one day of `person_daily`
 * rows the daily caller passes in.
 */

import { DAY_MS } from "./week.js";

/** What kind of account an event came from (shared/analytics-events.md): views exclude internal/test, nothing dropped. */
export type AccountType = "real" | "internal" | "test";

/** The `request` event's record id for the outbox: the bare request row id, uuid UUIDv5("req:<id>"). */
export function requestAnalyticsRecordId(requestId: number): string {
  return String(requestId);
}

/** The `usage_day` event's record id for the outbox: `<acct id>:<yyyy-mm-dd>`, uuid UUIDv5("day:<acct>:<date>"). */
export function usageDayAnalyticsRecordId(accountId: string, date: string): string {
  return `${accountId}:${date}`;
}

/** yyyy-mm-dd (UTC) of a UTC day number (`Math.floor(ms / DAY_MS)`). */
export function utcDayString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** ENG-1288: first UTC day the scheduled usage_day job covers (2027-01-01); the one-off backfill accepts days up to and including it (ENG-1292 re-emits 2027-01-01). */
export const USAGE_DAY_SCHEDULED_FROM_DAY = Math.floor(Date.UTC(2027, 0, 1) / DAY_MS);

/**
 * usage_day's representative instant inside its UTC day: 12:00 UTC (the day's midpoint), which
 * keeps the event inside its UTC day regardless of any timestamp shift. NOT 23:59:59.999Z: a
 * timestamp at the day's last millisecond sits on a day boundary, so any positive shift (or a
 * clock-skew correction) pushes it into the next UTC day — the wrong day for day-bucketed views
 * and the daily count check, and Sunday events would fall into the next Mon-Sun week. The outbox
 * drain no longer sends a batch-level `sent_at` (ENG-1288), so PostHog keeps timestamps as sent.
 */
export function usageDayTimestampMs(day: string): number {
  return Date.parse(`${day}T12:00:00Z`);
}

/**
 * ENG-1292: the 2027-01-01 usage_day events were sent before the ENG-1288 timestamp fix, so
 * PostHog stored them at 2027-01-02T00:00:00.xZ (clock-skew shifted from 23:59:59.999Z). PostHog
 * de-duplicates by uuid + event + distinct_id + UTC date of the timestamp, so a corrected
 * re-emit of those events must keep a timestamp on 2 Jan to replace the stored copy. Every other
 * day re-emits with its own timestamp.
 */
export function usageDayReemitTsMs(day: string, defaultTsMs: number): number {
  return day === "2027-01-01" ? Date.parse("2027-01-02T00:00:00Z") : defaultTsMs;
}

/** One outbox-bound analytics event: the payload the outbox stores and ships to PostHog. */
export interface UsageAnalyticsEvent {
  event: "request" | "usage_day" | "usage_day_cost";
  /** `acct_…` account id; never an email or login. The outbox row uuid is UUIDv5("<source>:<record id>") (ENG-1226). */
  distinctId: string;
  /** When it happened, epoch ms (the request time; for usage_day, the day's midpoint, 12:00 UTC). */
  tsMs: number;
  props: Record<string, unknown>;
}

/** USD → integer nano-USD (1 USD = 1e9 nano-USD), never negative, rounded. */
export function usdToNano(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * 1e9);
}

/** What the `request` event builder needs: the request row's fields and the resolved supplier/billing facts. */
export interface RequestAnalyticsInput {
  at: number;
  accountId: string;
  accountType: AccountType;
  model: string;
  provider: string;
  planTier: string;
  speedTier: string;
  agent: string;
  status: string;
  errorCode: string | null;
  /** Prompt tokens total (cached included, as the meter counts them). */
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  countedTokens: number;
  /** What the provider charged us for this request (supplier ledger figure), USD. */
  supplierUsd: number;
  /** What the same tokens cost at the provider's list prices, USD (attemptListPrices). */
  listUsd: number;
  /** The upstream provider's HTTP status for the attempt, when it answered. */
  upstreamStatus: number | null;
  /** The request drew on prepaid provider credit or a top-up pack, not a plan allowance. */
  creditFunded: boolean;
  latencyMs: number | null;
  ttftMs: number | null;
}

const nonNegInt = (value: number): number => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/** Integer USD → integer nano-USD, never negative. */
function usdNano(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * 1e9);
}

/** The `request` event: one per model request; no content, no IP, no login. */
export function requestAnalyticsEvent(input: RequestAnalyticsInput): UsageAnalyticsEvent {
  const cached = Math.min(nonNegInt(input.cachedTokens), nonNegInt(input.promptTokens));
  const fresh = Math.max(0, nonNegInt(input.promptTokens) - cached);
  const out = nonNegInt(input.completionTokens);
  // Exactly the shared/analytics-events.md fields for `request`; no extras.
  const props: Record<string, unknown> = {
    model: input.model,
    provider: input.provider,
    plan_tier: input.planTier,
    speed_tier: input.speedTier,
    agent: input.agent,
    status: input.status,
    error_code: input.errorCode,
    tokens_in_fresh: fresh,
    tokens_in_cached: cached,
    tokens_out: out,
    tokens_counted: nonNegInt(input.countedTokens),
    cost_list_nano: usdNano(input.listUsd),
    cost_billed_nano: usdNano(input.supplierUsd),
    credit_funded: input.creditFunded,
    latency_ms: input.latencyMs,
    ttft_ms: input.ttftMs,
    account_type: input.accountType,
  };
  return { event: "request", distinctId: input.accountId, tsMs: input.at, props };
}

/** One account's UTC day from `person_daily`, as the usage_day builder needs it. */
export interface UsageDayRow {
  accountId: string;
  accountType: AccountType;
  day: string;
  requests: number;
  errors: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  countedTokens: number;
  /** The day's supplier cost (supplier ledger): OpenRouter cash plus the recorded supplier credit, USD. */
  costBilledUsd: number;
  /** The day's cost at the providers' list rates, before invoiced discounts (the request-side cost_list_nano sum, `providerListPrices`), USD. */
  costListUsd: number;
  /** The day's supplier cost paid from provider credits (request_finance supplier_credit_usd), USD. */
  costCreditUsd: number;
  /** The account's plan tier on that day (from the day's last request or the account's plan); null unknown. */
  planTier: string | null;
  /** Per-model real tokens and cost, already grouped. */
  byModel: Array<{ model: string; tokensReal: number; costUsd: number }>;
}

/** The `usage_day` event: one per account per UTC day, the daily record of truth for the count check. */
export function usageDayAnalyticsEvent(row: UsageDayRow): UsageAnalyticsEvent {
  const tokensReal = nonNegInt(row.promptTokens) + nonNegInt(row.completionTokens);
  const byModel: Record<string, { tokens_real: number; cost_nano: number }> = {};
  for (const entry of row.byModel) byModel[entry.model] = { tokens_real: nonNegInt(entry.tokensReal), cost_nano: usdNano(entry.costUsd) };
  // Exactly the shared/analytics-events.md fields for `usage_day`; by_model is a JSON string.
  const props: Record<string, unknown> = {
    date: row.day,
    requests: nonNegInt(row.requests),
    tokens_real: tokensReal,
    tokens_counted: nonNegInt(row.countedTokens),
    cost_list_nano: usdNano(row.costListUsd),
    cost_billed_nano: usdNano(row.costBilledUsd),
    cost_credit_nano: usdNano(row.costCreditUsd),
    by_model: JSON.stringify(byModel),
    plan_tier: row.planTier,
    account_type: row.accountType,
  };
  return { event: "usage_day", distinctId: row.accountId, tsMs: usageDayTimestampMs(row.day), props };
}

/** The `usage_day_cost` event's record id for the outbox: `<acct id>:<yyyy-mm-dd>`, uuid UUIDv5("day_cost:<acct>:<date>"). */
export function usageDayCostAnalyticsRecordId(accountId: string, date: string): string {
  return `${accountId}:${date}`;
}

/** What the `usage_day_cost` builder needs (ENG-1292): the day's corrected cost figures for one account. */
export interface UsageDayCostRow {
  accountId: string;
  accountType: AccountType;
  day: string;
  /** The day's cost at the providers' list rates before invoiced discounts (providerListPrices), USD. */
  costListUsd: number;
  /** The day's supplier cost (supplier ledger: OpenRouter cash, every other provider its recorded supplier credit), USD. */
  costBilledUsd: number;
  /** The part of the supplier cost paid from provider credits (non-OpenRouter supplier_credit_usd), USD. */
  costCreditUsd: number;
}

/**
 * The `usage_day_cost` companion event (ENG-1292): the corrected cost fields of one account's
 * UTC day, for the days whose `usage_day` events were sent before the cost fix (18 Nov 2026–1 Jan
 * 2027). Same tsMs as `usage_day` (12:00 UTC of the day) and the same deterministic id pattern
 * (`day_cost:<acct>:<date>`). Carries only the cost fields and the account type.
 */
export function usageDayCostAnalyticsEvent(row: UsageDayCostRow): UsageAnalyticsEvent {
  const props: Record<string, unknown> = {
    date: row.day,
    cost_list_nano: usdNano(row.costListUsd),
    cost_billed_nano: usdNano(row.costBilledUsd),
    cost_credit_nano: usdNano(row.costCreditUsd),
    account_type: row.accountType,
  };
  return { event: "usage_day_cost", distinctId: row.accountId, tsMs: usageDayTimestampMs(row.day), props };
}

/** One UTC day's usage_day_cost enqueue result, for reconciliation. */
export interface UsageDayCostEnqueueSummary {
  day: string;
  accounts: number;
  enqueued: number;
  requests: number;
  tokensReal: number;
  tokensCounted: number;
  costListNano: number;
  costBilledNano: number;
  costCreditNano: number;
}

export type UsageDayCostBackfillResult =
  | ({ ok: true; personRows: number; personRequests: number; financeRows: number } & UsageDayCostEnqueueSummary)
  | { ok: false; error: "day_out_of_range" | "day_not_closed" }
  | { ok: false; error: "rate_limited"; retryAfterMs: number }
  | { ok: false; error: "cost_coverage_missing"; day: string; personRows: number; personRequests: number; financeRows: number };

/** One UTC day's usage_day enqueue result (ENG-1227/ENG-1288), for reconciliation. */
export interface UsageDayEnqueueSummary {
  day: string;
  /**
   * Qualifying accounts processed (distinct github_id; an account's is_admin=0 and is_admin=1
   * rows are summed into one event, ENG-1290). Equals the number of usage_day events enqueued.
   */
  accounts: number;
  /** New outbox rows inserted, plus rows updated in place by a backfill re-emit (ENG-1292); an unchanged re-run counts 0. */
  enqueued: number;
  requests: number;
  tokensReal: number;
  tokensCounted: number;
  costListNano: number;
  costBilledNano: number;
  costCreditNano: number;
}

export type UsageDayBackfillResult =
  | ({ ok: true; personRows: number; personRequests: number; financeRows: number } & UsageDayEnqueueSummary)
  | { ok: false; error: "day_out_of_range" | "day_not_closed" }
  | { ok: false; error: "rate_limited"; retryAfterMs: number }
  | { ok: false; error: "cost_coverage_missing"; day: string; personRows: number; personRequests: number; financeRows: number };

/** ENG-1227: the usage_day job's time window: the 10-minute tick at 00:10 UTC (the PROBE_CRON
 * "5-59/10 * * * *" fires at 00:15; accept 00:10-00:20 so a late tick still runs). */
export const USAGE_DAY_JOB_START_MS = 10 * 60_000;
export const USAGE_DAY_JOB_END_MS = 20 * 60_000;

/** The UTC day number the usage_day job is due for at `at`, or null when this tick is not in the window. */
export function usageDayDueDay(at: number): number | null {
  const date = new Date(at);
  const sinceMidnight = date.getUTCHours() * 3_600_000 + date.getUTCMinutes() * 60_000 + date.getUTCSeconds() * 1000;
  if (sinceMidnight < USAGE_DAY_JOB_START_MS || sinceMidnight >= USAGE_DAY_JOB_END_MS) return null;
  return Math.floor(at / DAY_MS) - 1; // yesterday (UTC)
}
