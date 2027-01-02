/**
 * ENG-1259: raw funnel archive in R2 (dl-analytics-raw), vendor-neutral NDJSON.gz in our own
 * schema, kept forever. One object per page of a UTC day: events/dt=<day>/source=funnel/<first>-<last>.ndjson.gz.
 * The daily cron archives yesterday; the admin route pages a day on demand (<=1 page/s, off-peak).
 */

import { distinctId, eventName, sanitizeFunnelProps, uuidV5, type FunnelRow } from "./funnel-posthog.js";
import { gzipText, ndjsonLines, type AnalyticsBucket, type AnalyticsR2Record } from "./analytics-outbox.js";
import { r2DayRows, mirrorableFunnelCount, type FunnelBackfillRow } from "./funnel-events.js";

/** The part of Durable Object SQL storage used here (same as funnel-events.ts). */
interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export const FUNNEL_ARCHIVE_PAGE_SIZE = 500;
/** <=1 page/s on the Directory DO. */
export const FUNNEL_ARCHIVE_PACE_MS = 1100;
/** Server-side floor between admin page requests. */
export const FUNNEL_R2_MIN_INTERVAL_MS = 1000;
export const FUNNEL_BACKFILL_FIRST_UTC_HOUR = 0;
export const FUNNEL_BACKFILL_LAST_UTC_HOUR = 6;

/** True inside the off-peak window [00:00, 06:00) UTC. */
export function isFunnelBackfillOffPeak(at: number): boolean {
  const hour = new Date(at).getUTCHours();
  return hour >= FUNNEL_BACKFILL_FIRST_UTC_HOUR && hour < FUNNEL_BACKFILL_LAST_UTC_HOUR;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Strict YYYY-MM-DD UTC calendar day; undefined for a malformed or impossible date (2027-02-31). */
export function parseUtcDay(day: string): { day: string; startMs: number; endMs: number } | undefined {
  if (typeof day !== "string") return undefined;
  const match = DAY_RE.exec(day);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const startMs = Date.UTC(year, month - 1, date);
  const d = new Date(startMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== date) return undefined;
  return { day, startMs, endMs: startMs + 86_400_000 };
}

/** The archive key for one page of funnel rows. */
export function funnelR2Key(day: string, firstRowid: number, lastRowid: number): string {
  return `events/dt=${day}/source=funnel/${firstRowid}-${lastRowid}.ndjson.gz`;
}

/**
 * The archive record for one funnel row: our schema only (no $lib, no $geoip_disable, no
 * historical_migration). Undefined when the row has no distinct_id (cannot be attached to a person).
 */
export function funnelR2Record(row: FunnelRow): AnalyticsR2Record | undefined {
  const distinct = distinctId(row);
  if (distinct === undefined) return undefined;
  const props: Record<string, unknown> = { ...sanitizeFunnelProps(row.props) };
  if (row.install) props.install = row.install;
  if (row.visitor) props.visitor = row.visitor;
  return {
    uuid: uuidV5(`funnel:${row.id}`),
    event: eventName(row.event),
    source: "funnel",
    distinct_id: distinct,
    ts_ms: row.at,
    props,
  };
}

export interface FunnelR2PageResult {
  day: string;
  rows: number;
  events: number;
  skippedNoId: number;
  written: number;
  key: string | null;
  next: { afterAt: number; afterRowid: number } | null;
  done: boolean;
}

export type FunnelR2AdminResult =
  | ({ ok: true } & FunnelR2PageResult)
  | { ok: false; error: "rate_limited"; retryAfterMs: number }
  | { ok: false; error: "r2_unavailable" }
  | { ok: false; error: "invalid_day" };

/** Archives one page of a UTC day's funnel rows. Throws on an invalid day or an R2 put error. */
export async function funnelR2Page(args: { sql: Sql; bucket: AnalyticsBucket; day: string; after?: { afterAt?: number; afterRowid?: number }; limit?: number }): Promise<FunnelR2PageResult> {
  const parsed = parseUtcDay(args.day);
  if (!parsed) throw new Error("funnelR2Page: invalid day");
  const limit = Math.max(1, Math.min(FUNNEL_ARCHIVE_PAGE_SIZE, Math.floor(args.limit ?? FUNNEL_ARCHIVE_PAGE_SIZE)));
  const rows: FunnelBackfillRow[] = r2DayRows(args.sql, parsed.startMs, parsed.endMs, args.after ?? {}, limit);
  if (rows.length === 0) return { day: args.day, rows: 0, events: 0, skippedNoId: 0, written: 0, key: null, next: null, done: true };
  const records: AnalyticsR2Record[] = [];
  let skippedNoId = 0;
  for (const row of rows) {
    const record = funnelR2Record(row);
    if (!record) {
      skippedNoId += 1;
      continue;
    }
    records.push(record);
  }
  let key: string | null = null;
  let written = 0;
  if (records.length > 0) {
    key = funnelR2Key(args.day, rows[0]!.rowid, rows[rows.length - 1]!.rowid);
    await args.bucket.put(key, await gzipText(ndjsonLines(records)), { httpMetadata: { contentType: "application/gzip" } });
    written = 1;
    args.sql.exec("DELETE FROM analytics_r2_objects WHERE key = ?", key);
    args.sql.exec(
      "INSERT INTO analytics_r2_objects (key, day, source, count, sums) VALUES (?, ?, ?, ?, ?)",
      key,
      args.day,
      "funnel",
      records.length,
      "{}",
    );
  }
  const last = rows[rows.length - 1]!;
  return {
    day: args.day,
    rows: rows.length,
    events: records.length,
    skippedNoId,
    written,
    key,
    next: { afterAt: last.at, afterRowid: last.rowid },
    done: rows.length < limit,
  };
}

/** Archives a whole UTC day page by page, pacing between pages (never before the first). */
export async function archiveFunnelDay(args: {
  sql: Sql;
  bucket: AnalyticsBucket;
  day: string;
  after?: { afterAt?: number; afterRowid?: number };
  limit?: number;
  paceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onPage?: (p: FunnelR2PageResult) => void;
}): Promise<{ day: string; pages: number; rows: number; events: number; skippedNoId: number; written: number; keys: string[] }> {
  const paceMs = args.paceMs ?? FUNNEL_ARCHIVE_PACE_MS;
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const stats = { day: args.day, pages: 0, rows: 0, events: 0, skippedNoId: 0, written: 0, keys: [] as string[] };
  let after = args.after;
  for (;;) {
    if (stats.pages > 0 && paceMs > 0) await sleep(paceMs);
    const page = await funnelR2Page({ sql: args.sql, bucket: args.bucket, day: args.day, ...(after ? { after } : {}), ...(args.limit !== undefined ? { limit: args.limit } : {}) });
    stats.pages += 1;
    stats.rows += page.rows;
    stats.events += page.events;
    stats.skippedNoId += page.skippedNoId;
    stats.written += page.written;
    if (page.key) stats.keys.push(page.key);
    args.onPage?.(page);
    if (page.done || !page.next) break;
    after = page.next;
  }
  return stats;
}

/** The funnel ledger for the daily check: mirrorable rows in [fromMs, toMs); no settled sum fields. */
export function funnelLedger(sql: Sql, fromMs: number, toMs: number): { count: number; sums: Record<string, number> } {
  return { count: mirrorableFunnelCount(sql, fromMs, toMs), sums: {} };
}
