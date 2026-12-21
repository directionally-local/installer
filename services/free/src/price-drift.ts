/**
 * ENG-912: price-drift alarm. Every 10 minutes (the PROBE_CRON tick), per upstream and model over
 * the trailing hour, compare provider-reported billed cost (provider_attempts.reported_usd; today
 * only OpenRouter and Open Relay report one) with what models.ts attemptListPrices says the same
 * fresh/cached/output tokens cost. Attempts without a provider-reported cost (other providers, or
 * missing cost) are skipped, not read as 0; aborted/no-usage estimated charges are excluded. A
 * ratio above 1.25 with enough sample posts one Slack line to #product-eng mentioning Mateo, with
 * a one-day cooldown per upstream+model.
 */

import type { Sql } from "./dashboard-data.js";
import { attemptListPrices, modelById, onUpstream, type Provider } from "./models.js";

export const PRICE_DRIFT_WINDOW_MS = 60 * 60_000;
export const PRICE_DRIFT_THRESHOLD = 0.25;
export const PRICE_DRIFT_MIN_REQUESTS = 10;
export const PRICE_DRIFT_MIN_REAL_TOKENS = 1_000_000;
export const PRICE_DRIFT_ALERT_WINDOW_MS = 24 * 60 * 60_000;
export const PRICE_DRIFT_TYPICAL_MIX = { fresh: 0.038, cached: 0.955, output: 0.007 } as const;
export const MATEO_MENTION = "<@U0CU6TC4JMP>";

export interface PriceDriftRow {
  upstream: string;
  model: string;
  requests: number;
  freshTokens: number;
  cachedTokens: number;
  outputTokens: number;
  billedUsd: number;
  attempts: number;
  reportedAttempts: number;
}

interface AttemptAggregate {
  provider: string;
  model: string;
  requests: number;
  fresh_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  billed_usd: number | null;
}

interface CoverageAggregate {
  provider: string;
  model: string;
  attempts: number;
  reported: number | null;
}

export function priceDriftRows(sql: Sql, since: number, until: number): PriceDriftRow[] {
  const rows = sql
    .exec<AttemptAggregate>(
      `SELECT provider, model, COUNT(*) AS requests,
        SUM(CASE WHEN prompt_tokens > cached_tokens THEN prompt_tokens - cached_tokens ELSE 0 END) AS fresh_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(completion_tokens) AS output_tokens,
        SUM(reported_usd) AS billed_usd
      FROM provider_attempts
      WHERE at >= ? AND at < ? AND reported_usd IS NOT NULL AND (prompt_tokens + completion_tokens) > 0
      GROUP BY provider, model`,
      since,
      until,
    )
    .toArray();
  const attempts = sql
    .exec<CoverageAggregate>(
      `SELECT provider, model, COUNT(*) AS attempts,
        SUM(CASE WHEN reported_usd IS NOT NULL THEN 1 ELSE 0 END) AS reported
      FROM provider_attempts WHERE at >= ? AND at < ? GROUP BY provider, model`,
      since,
      until,
    )
    .toArray();
  const coverage = new Map<string, { attempts: number; reportedAttempts: number }>();
  for (const row of attempts) {
    coverage.set(`${row.provider}\u0000${row.model}`, { attempts: Number(row.attempts) || 0, reportedAttempts: Number(row.reported) || 0 });
  }
  return rows.map((row) => {
    const extra = coverage.get(`${row.provider}\u0000${row.model}`);
    return {
      upstream: row.provider,
      model: row.model,
      requests: Number(row.requests) || 0,
      freshTokens: Number(row.fresh_tokens) || 0,
      cachedTokens: Number(row.cached_tokens) || 0,
      outputTokens: Number(row.output_tokens) || 0,
      billedUsd: Number(row.billed_usd) || 0,
      attempts: extra?.attempts ?? 0,
      reportedAttempts: extra?.reportedAttempts ?? 0,
    };
  });
}

export interface PriceDriftCheck {
  upstream: string;
  model: string;
  requests: number;
  realTokens: number;
  freshTokens: number;
  cachedTokens: number;
  outputTokens: number;
  billedUsd: number;
  tableUsd: number;
  measuredPerMillionUsd: number;
  tablePerMillionUsd: number;
  tableMixPerMillionUsd: number;
  ratio: number;
  driftPercent: number;
  attempts: number;
  reportedAttempts: number;
  enoughSample: boolean;
  flagged: boolean;
  posted?: boolean;
}

const KNOWN_PROVIDERS: readonly Provider[] = ["openai", "luminal", "openrelay", "deepinfra", "relace", "inferact", "fireworks", "openrouter", "autoloops"];

function isKnownProvider(upstream: string): upstream is Provider {
  return (KNOWN_PROVIDERS as readonly string[]).includes(upstream);
}

export function priceDriftChecks(rows: readonly PriceDriftRow[]): PriceDriftCheck[] {
  const checks: PriceDriftCheck[] = [];
  for (const row of rows) {
    const model = modelById(row.model);
    if (!model) continue;
    if (!isKnownProvider(row.upstream)) continue;
    // The same list prices the ledger charges credit_usd at (models.ts attemptListPrices): OpenRouter
    // at the model's own list prices, every other upstream at its creditPrices.
    const prices = attemptListPrices(onUpstream(model, row.upstream), row.upstream);
    const freshTokens = Math.max(0, row.freshTokens);
    const cachedTokens = Math.max(0, row.cachedTokens);
    const outputTokens = Math.max(0, row.outputTokens);
    const realTokens = freshTokens + cachedTokens + outputTokens;
    if (realTokens <= 0) continue;
    const billedUsd = Math.max(0, row.billedUsd);
    const tableUsd = (freshTokens * prices.input + cachedTokens * prices.cached + outputTokens * prices.output) / 1_000_000;
    if (tableUsd <= 0) continue;
    const measuredPerMillionUsd = (billedUsd / realTokens) * 1_000_000;
    const tablePerMillionUsd = (tableUsd / realTokens) * 1_000_000;
    const tableMixPerMillionUsd = prices.input * PRICE_DRIFT_TYPICAL_MIX.fresh + prices.cached * PRICE_DRIFT_TYPICAL_MIX.cached + prices.output * PRICE_DRIFT_TYPICAL_MIX.output;
    const ratio = billedUsd / tableUsd;
    const driftPercent = (ratio - 1) * 100;
    const enoughSample = row.requests >= PRICE_DRIFT_MIN_REQUESTS && realTokens >= PRICE_DRIFT_MIN_REAL_TOKENS;
    const flagged = enoughSample && ratio > 1 + PRICE_DRIFT_THRESHOLD;
    checks.push({
      upstream: row.upstream,
      model: row.model,
      requests: row.requests,
      realTokens,
      freshTokens,
      cachedTokens,
      outputTokens,
      billedUsd,
      tableUsd,
      measuredPerMillionUsd,
      tablePerMillionUsd,
      tableMixPerMillionUsd,
      ratio,
      driftPercent,
      attempts: row.attempts,
      reportedAttempts: row.reportedAttempts,
      enoughSample,
      flagged,
    });
  }
  checks.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.ratio - a.ratio || a.upstream.localeCompare(b.upstream) || a.model.localeCompare(b.model));
  return checks;
}

export function priceDriftMessage(check: PriceDriftCheck, windowMinutes = 60): string {
  const coverage = check.attempts > 0 ? `, provider-reported on ${check.reportedAttempts}/${check.attempts} attempts` : "";
  return `${MATEO_MENTION} price-drift: ${check.upstream} ${check.model} billed $${check.measuredPerMillionUsd.toFixed(4)}/1M real over the last ${windowMinutes} min vs $${check.tablePerMillionUsd.toFixed(4)} table (models.ts creditPrices, same token mix, +${check.driftPercent.toFixed(1)}%); ${check.requests} requests, ${Math.round(check.realTokens / 1e6)}M real tokens${coverage}.`;
}
