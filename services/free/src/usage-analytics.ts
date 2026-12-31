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

/** A fixed namespace for the usage event uuids (any constant works; never change it). */
const USAGE_NAMESPACE = "d3f2c1a0-6b5e-4f8a-9c7d-2e1b0a9d8c77";

/**
 * RFC 4122 UUIDv5 (SHA-1) of `name` in `namespace`. Self-contained (like stripe-analytics.ts)
 * so this change does not depend on another track's module; the outbox takes `record_id` as
 * the row uuid verbatim (ENG-1226).
 */
export async function usageUuidV5(namespace: string, name: string): Promise<string> {
  const ns = namespace.replace(/-/g, "");
  const data = new TextEncoder().encode(name);
  const bytes = new Uint8Array(16 + data.length);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(ns.slice(i * 2, i * 2 + 2), 16);
  bytes.set(data, 16);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The `request` event's record id / uuid: `req:<request row id>`. */
export function requestAnalyticsUuid(requestId: number): Promise<string> {
  return usageUuidV5(USAGE_NAMESPACE, `req:${requestId}`);
}

/** The `usage_day` event's record id / uuid: `day:<acct id>:<yyyy-mm-dd>`. */
export function usageDayAnalyticsUuid(accountId: string, date: string): Promise<string> {
  return usageUuidV5(USAGE_NAMESPACE, `day:${accountId}:${date}`);
}

/** yyyy-mm-dd (UTC) of a UTC day number (`Math.floor(ms / DAY_MS)`). */
export function utcDayString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** One outbox-bound analytics event: the payload the outbox stores and ships to PostHog. */
export interface UsageAnalyticsEvent {
  event: "request" | "usage_day";
  /** Deterministic uuid (UUIDv5 of `req:<id>` / `day:<acct>:<date>`), the dedupe key. */
  uuid: string;
  /** `acct_…` account id; never an email or login. */
  distinctId: string;
  /** When it happened, epoch ms (the request time; for usage_day, the day's end, 00:00 UTC next day). */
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
  /** Deterministic uuid (requestAnalyticsUuid). */
  uuid: string;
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
  return { event: "request", uuid: input.uuid, distinctId: input.accountId, tsMs: input.at, props };
}

/** One account's UTC day from `person_daily`, as the usage_day builder needs it. */
export interface UsageDayRow {
  uuid: string;
  accountId: string;
  accountType: AccountType;
  day: string;
  requests: number;
  errors: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  countedTokens: number;
  /** The day's supplier cost at billed rates (supplier ledger), USD. */
  costBilledUsd: number;
  /** The day's cost at list rates, USD (the request-side cost_list_nano sum). */
  costListUsd: number;
  /** The day's allowance charge (requests.cost_usd), USD. */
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
  return { event: "usage_day", uuid: row.uuid, distinctId: row.accountId, tsMs: Date.parse(`${row.day}T23:59:59.999Z`), props };
}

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
