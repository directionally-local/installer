/**
 * ENG-1226 (analytics outbox): the durable half of analytics v1 (shared/analytics-events.md).
 *
 * A product write and its analytics event commit in one SQLite transaction:
 *
 *   sql.exec("BEGIN")  ... (or whatever transaction the caller already holds) ...
 *   analyticsEnqueue(sql, { source: "req", recordId: "123", event: "request", distinctId, tsMs, props })
 *   sql.exec("COMMIT")
 *
 * The enqueue only inserts a row (INSERT OR IGNORE on the deterministic uuid): never the network,
 * so nothing on the request path waits on PostHog. The Directory's alarm drains the outbox in
 * batches: one POST /batch to PostHog, then the R2 copy, then the ack. A failure backs off the
 * whole batch; rows are kept >= 14 days after ack and then deleted.
 *
 * The Directory (directory-object.ts) runs the schema with its other SCHEMA statements, holds
 * the `alarm()` that calls drainAnalyticsOutbox() every 30s while rows are unacked, and exposes
 * analyticsOutboxCron() for the 10-minute cron tick (drain + the daily count+sum check).
 * analyticsEnqueue(sql, ...) is the call Kai, Sofia and Rhea make inside their own writes; the
 * same `sql` handle, same transaction, never the network.
 */
import type { SqlStorage } from "cloudflare:workers";
import type { Env } from "./app.js";

export const ANALYTICS_OUTBOX_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS analytics_outbox (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid        TEXT NOT NULL UNIQUE,
  source      TEXT NOT NULL,
  event       TEXT NOT NULL,
  distinct_id TEXT NOT NULL,
  ts_ms       INTEGER NOT NULL,
  props       TEXT NOT NULL,
  created_ms  INTEGER NOT NULL,
  acked_ms    INTEGER,
  r2_ms       INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_try_ms INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
)`,
  "CREATE INDEX IF NOT EXISTS analytics_outbox_due ON analytics_outbox (acked_ms, next_try_ms)",
  "CREATE INDEX IF NOT EXISTS analytics_outbox_r2 ON analytics_outbox (r2_ms, seq)",
  "CREATE INDEX IF NOT EXISTS analytics_outbox_acked ON analytics_outbox (acked_ms)",
  "CREATE INDEX IF NOT EXISTS analytics_outbox_ts ON analytics_outbox (ts_ms)",
  `CREATE TABLE IF NOT EXISTS analytics_r2_objects (
  key    TEXT NOT NULL,
  day    TEXT NOT NULL,
  source TEXT NOT NULL,
  count  INTEGER NOT NULL,
  sums   TEXT NOT NULL,
  PRIMARY KEY (key, day, source)
)`,
  "CREATE INDEX IF NOT EXISTS analytics_r2_objects_day ON analytics_r2_objects (day)",
];

/** UUIDv5 namespace for the outbox ids (UUIDv5 over "<source>:<record id>"). */
export const ANALYTICS_UUID_NAMESPACE = "25a4e1f4-d0d1-5b5c-b838-deaf13060ad3";

/** Rows acked more than this long ago are deleted by the drain. */
export const ANALYTICS_KEEP_AFTER_ACK_MS = 14 * 24 * 60 * 60 * 1000;

/** Kept forever: the bucket dl-analytics-raw has no lifecycle delete rule (ENG-1259). */
export const ANALYTICS_R2_KEEP_DAYS = Number.POSITIVE_INFINITY;

/** Rows per drain request. */
export const ANALYTICS_BATCH_SIZE = 200;

/** Backoff after a failed drain: 30s, 60s, 2m, 4m, 8m, 15m, capped at 15 minutes. */
export const ANALYTICS_BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000];

/** The fetch shape the outbox and the daily check use (the Worker's global fetch). */
export type AnalyticsFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Alarm cadence when there is nothing due yet. */
export const ANALYTICS_ALARM_MS = 30_000;

/** PostHog ingestion host and path (capture v1, US cloud; project 857154 is on the US host). */
export const POSTHOG_BATCH_URL = "https://us.i.posthog.com/batch/";

/** Sources, per shared/analytics-events.md. */
export type AnalyticsSource = "req" | "stripe" | "day" | "fraud" | "account";

export interface AnalyticsEnqueueArgs {
  /** Hash to uuid = UUIDv5("<source>:<recordId>"). */
  recordId?: string;
  /** Precomputed uuid (Sofia's stripeEvent returns v5 of stripe:<object id>:<event type>); used verbatim, never rehashed. */
  uuid?: string;
  source: AnalyticsSource;
  event: string;
  distinctId: string;
  /** When it happened (ms). */
  tsMs: number;
  props: Record<string, unknown>;
  /** Now (ms), for created_ms; default Date.now(). */
  nowMs?: number;
}

/** The SqlStorage surface (cloudflare:workers and the test harness's node:sqlite wrapper alike). */
export type SqlLike = Pick<SqlStorage, "exec">;

// ---------------------------------------------------------------------------------------------
// UUIDv5 (RFC 4122, SHA-1 name-based). Small and dependency-free; the output is checked against
// python's uuid.uuid5 in the tests.
// ---------------------------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** SHA-1 of the concatenated bytes (RFC 3174), synchronous, dependency-free. */
function sha1(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const padded = new Uint8Array(((data.length + 8 + 63) >> 6) << 6);
  padded.set(data, 0);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLen >>> 0, false);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Uint32Array(80);
  const rotl = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0;
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    let [a, b, c, d, e] = h as [number, number, number, number, number];
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const t = (rotl(a, 5) + f + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = t;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  h.forEach((value, i) => ov.setUint32(i * 4, value, false));
  return out;
}

/** UUIDv5 of `name` under a namespace (default: the outbox's). Synchronous and pure. */
export function uuidv5(name: string, namespace: string = ANALYTICS_UUID_NAMESPACE): string {
  const ns = uuidToBytes(namespace);
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(ns.length + nameBytes.length);
  input.set(ns, 0);
  input.set(nameBytes, ns.length);
  const digest = sha1(input).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50; // version 5
  digest[8] = (digest[8]! & 0x3f) | 0x80; // RFC 4122 variant
  return bytesToUuid(digest);
}

// ---------------------------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------------------------

/** The row uuid for an enqueue: a precomputed `uuid`, or UUIDv5 of "<source>:<recordId>". */
export function analyticsEventUuid(args: Pick<AnalyticsEnqueueArgs, "uuid" | "recordId" | "source">): string {
  if (args.uuid !== undefined) {
    if (!isUuid(args.uuid)) throw new Error("analytics_enqueue: invalid uuid");
    return args.uuid;
  }
  if (args.recordId === undefined || args.recordId === "") throw new Error("analytics_enqueue: recordId or uuid required");
  return uuidv5(`${args.source}:${args.recordId}`);
}

/**
 * Writes the outbox row in the caller's transaction. `sql` is the same handle as the product
 * write (Directory this.ctx.storage.sql). Returns { uuid, inserted }: inserted=false when the
 * uuid was already there (a retry or a double enqueue), never an error, never a second row.
 * Throws only on a malformed call (bad uuid, missing event/distinctId) - the caller's
 * transaction then rolls back, which is the safe outcome for its product write.
 */
export function analyticsEnqueue(sql: SqlLike, args: AnalyticsEnqueueArgs): { uuid: string; inserted: boolean } {
  const uuid = analyticsEventUuid(args);
  if (!args.event || !args.distinctId) throw new Error("analytics_enqueue: event and distinctId required");
  if (!Number.isFinite(args.tsMs)) throw new Error("analytics_enqueue: tsMs required");
  if (args.distinctId.includes("@")) throw new Error("analytics_enqueue: distinctId must not be an email");
  const props = args.props && typeof args.props === "object" ? args.props : {};
  const now = args.nowMs ?? Date.now();
  const rows = sql
    .exec<{ seq: number }>(
      `INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(uuid) DO NOTHING RETURNING seq`,
      uuid,
      args.source,
      args.event,
      args.distinctId,
      Math.round(args.tsMs),
      JSON.stringify(props),
      Math.round(now),
    )
    .toArray();
  return { uuid, inserted: rows.length > 0 };
}

// ---------------------------------------------------------------------------------------------
// Drain
// ---------------------------------------------------------------------------------------------

export interface OutboxRow {
  seq: number;
  uuid: string;
  source: string;
  event: string;
  distinct_id: string;
  ts_ms: number;
  props: string;
  created_ms: number;
  acked_ms: number | null;
  r2_ms: number | null;
  attempts: number;
  next_try_ms: number;
  last_error: string | null;
}

export interface OutboxStore {
  /** Due unacked rows, oldest first, capped at limit. */
  due(limit: number, at?: number): OutboxRow[];
  /** Unacked rows whose R2 copy is not written yet (crash between PostHog accept and R2), oldest first. */
  r2Pending(limit: number): OutboxRow[];
  /** Old rows acked and R2-copied beyond the keep window, by seq (never a row whose R2 copy is missing). */
  ackedBefore(ms: number, limit: number): OutboxRow[];
  /** Whether an unacked row is waiting (to arm the alarm after a failed drain). */
  hasUnacked(): boolean;
  /** Whether any row still needs work: unacked, or acked without its R2 copy (ENG-1259). */
  hasPending(): boolean;
  markR2(uuids: string[], at: number): void;
  markAcked(uuids: string[], at: number): void;
  markFailed(uuids: string[], at: number, attempts: Array<{ uuid: string; attempts: number }>, error: string): void;
  deleteAcked(seqs: number[]): void;
  /**
   * The ledger for the daily check: per source and event, count + summed fields of rows acked in
   * [fromMs, toMs], windowed by event time (ts_ms). sums are the CHECK_SUM_FIELDS fields only,
   * computed in SQL; day rows bucket by props.date when days is given.
   */
  ledger(fromMs: number, toMs: number, days?: { from: string; to: string }): Array<{ source: string; event: string; count: number; sums: Record<string, number> }>;
  /** Records the R2 objects written by the drain (one running row per (key, day, source), ENG-1266). */
  recordR2Objects(entries: R2ObjectSummary[]): void;
}

/** SQLite-backed store over the Directory's handle. Every method is one small indexed query. */
export function sqlOutboxStore(sql: SqlLike): OutboxStore {
  const row = (r: OutboxRow) => r;
  return {
    due(limit, at = Date.now()) {
      return sql
        .exec<OutboxRow>(
          `SELECT * FROM analytics_outbox WHERE acked_ms IS NULL AND next_try_ms <= ? ORDER BY seq LIMIT ?`,
          at,
          limit,
        )
        .toArray()
        .map(row);
    },
    hasUnacked() {
      return sql.exec("SELECT 1 AS x FROM analytics_outbox WHERE acked_ms IS NULL LIMIT 1").toArray().length > 0;
    },
    hasPending() {
      return sql.exec("SELECT 1 AS x FROM analytics_outbox WHERE acked_ms IS NULL OR r2_ms IS NULL LIMIT 1").toArray().length > 0;
    },
    r2Pending(limit) {
      return sql
        .exec<OutboxRow>(
          `SELECT * FROM analytics_outbox WHERE acked_ms IS NOT NULL AND r2_ms IS NULL ORDER BY seq LIMIT ?`,
          limit,
        )
        .toArray()
        .map(row);
    },
    ackedBefore(ms, limit) {
      // Never prune a row whose R2 copy is missing (ENG-1259): the archive is the durable record.
      return sql
        .exec<OutboxRow>(
          `SELECT * FROM analytics_outbox WHERE acked_ms IS NOT NULL AND r2_ms IS NOT NULL AND acked_ms <= ? ORDER BY seq LIMIT ?`,
          ms,
          limit,
        )
        .toArray()
        .map(row);
    },
    markR2(uuids, at) {
      for (const uuid of uuids) sql.exec("UPDATE analytics_outbox SET r2_ms = ? WHERE uuid = ? AND r2_ms IS NULL", at, uuid);
    },
    markAcked(uuids, at) {
      for (const uuid of uuids) sql.exec("UPDATE analytics_outbox SET acked_ms = ?, next_try_ms = 0, last_error = NULL WHERE uuid = ?", at, uuid);
    },
    markFailed(uuids, at, attempts, error) {
      const byUuid = new Map(attempts.map((a) => [a.uuid, a.attempts]));
      const message = error.slice(0, 500);
      // One backoff for the whole batch (its most-tried row's): the rows stay in order and come
      // back together, so a retry is one batch again, not rows trickling out one per alarm.
      const maxAttempts = Math.max(1, ...attempts.map((a) => a.attempts));
      const delay = ANALYTICS_BACKOFF_MS[Math.min(maxAttempts - 1, ANALYTICS_BACKOFF_MS.length - 1)] ?? ANALYTICS_BACKOFF_MS[0]!;
      for (const uuid of uuids) {
        // A fresh failure counts from the last failure, not from a first attempt hours ago: a row
        // that failed before but just got retried and failed again is at attempt 2.
        sql.exec("UPDATE analytics_outbox SET attempts = ?, next_try_ms = ?, last_error = ? WHERE uuid = ?", byUuid.get(uuid) ?? 1, at + delay, message, uuid);
      }
    },
    deleteAcked(seqs) {
      if (seqs.length === 0) return;
      sql.exec("DELETE FROM analytics_outbox WHERE seq IN (SELECT value FROM json_each(?))", JSON.stringify(seqs));
    },
    ledger(fromMs, toMs, days) {
      // Sums over the JSON props of acked rows in the window, computed in SQL (ENG-1285): the
      // fields the daily check compares (shared/analytics-events.md): money in cents/nano-USD,
      // tokens as integers. A field absent from a row's props contributes 0 (a stripe refund has
      // no cost, a request has no amount). No json_group_array: a full day is ~96k rows and the
      // aggregated JSON was ~40 MB, which threw.
      const sumExprs = CHECK_SUM_FIELDS.map(
        (f) => `SUM(CASE WHEN json_type(props, '$.${f}') IN ('integer','real') THEN json_extract(props, '$.${f}') ELSE 0 END) AS ${f}`,
      ).join(", ");
      type LedgerRow = { source: string; event: string; n: number } & Record<string, unknown>;
      const mapRow = (row: LedgerRow) => {
        const sums: Record<string, number> = {};
        for (const f of CHECK_SUM_FIELDS) sums[f] = Number(row[f]) || 0;
        return { source: row.source, event: row.event, count: Number(row.n), sums };
      };
      const other = sql
        .exec<LedgerRow>(
          `SELECT source, event, COUNT(*) AS n, ${sumExprs}
             FROM analytics_outbox WHERE acked_ms IS NOT NULL AND source != 'day' AND ts_ms >= ? AND ts_ms < ?
            GROUP BY source, event ORDER BY source, event`,
          fromMs,
          toMs,
        )
        .toArray()
        .map(mapRow);
      // Day rows bucket by props.date (the UTC day the event describes), not ts_ms: the
      // 2027-01-01 usage_day events were sent before the ENG-1288 timestamp fix and sit in
      // PostHog's 2 Jan window, and the ENG-1292 backfill re-emits them with ts_ms 2027-01-02.
      const dayRows = days
        ? sql
            .exec<LedgerRow>(
              `SELECT source, event, COUNT(*) AS n, ${sumExprs}
                 FROM analytics_outbox WHERE acked_ms IS NOT NULL AND source = 'day' AND ts_ms >= ? AND ts_ms < ?
                  AND COALESCE(json_extract(props, '$.date'), date(ts_ms / 1000, 'unixepoch')) >= ?
                  AND COALESCE(json_extract(props, '$.date'), date(ts_ms / 1000, 'unixepoch')) < ?
                GROUP BY source, event ORDER BY source, event`,
              fromMs,
              toMs + 86_400_000,
              days.from,
              days.to,
            )
            .toArray()
            .map(mapRow)
        : sql
            .exec<LedgerRow>(
              `SELECT source, event, COUNT(*) AS n, ${sumExprs}
                 FROM analytics_outbox WHERE acked_ms IS NOT NULL AND source = 'day' AND ts_ms >= ? AND ts_ms < ?
                GROUP BY source, event ORDER BY source, event`,
              fromMs,
              toMs,
            )
            .toArray()
            .map(mapRow);
      return [...other, ...dayRows];
    },
    recordR2Objects(entries) {
      const keys = new Set(entries.map((entry) => entry.key));
      for (const key of keys) sql.exec("DELETE FROM analytics_r2_objects WHERE key = ?", key);
      for (const entry of entries) {
        sql.exec(
          "INSERT INTO analytics_r2_objects (key, day, source, count, sums) VALUES (?, ?, ?, ?, ?)",
          entry.key,
          entry.day,
          entry.source,
          entry.count,
          JSON.stringify(entry.sums),
        );
      }
    },
  };
}

/** The PostHog capture-v1 event for an outbox row. Backfill rows carry historical_migration. */
export function posthogEventFor(row: Pick<OutboxRow, "uuid" | "event" | "distinct_id" | "ts_ms" | "props">) {
  let properties: Record<string, unknown>;
  try {
    properties = JSON.parse(row.props) as Record<string, unknown>;
  } catch {
    properties = {};
  }
  // Backfill rows carry historical_migration (shared/analytics-events.md); PostHog takes it at
  // the top level of the capture-v1 event (and the property is not duplicated into properties).
  const backfill = properties.historical_migration === true;
  const { historical_migration: _hm, ...rest } = properties;
  // GeoIP only: `$geoip_disable` stops PostHog adding a server-side IP lookup and its geo fields
  // (Ash, 1 Jan: no IP on any event); `$ip` is left out so PostHog never sees our address even
  // before the project's "Discard client IP data" setting is turned on.
  const { $ip: _ip, ...withoutIp } = rest;
  return {
    event: row.event,
    uuid: row.uuid,
    distinct_id: row.distinct_id,
    timestamp: new Date(row.ts_ms).toISOString(),
    properties: { ...withoutIp, $lib: "dl-analytics-outbox", $geoip_disable: true },
    ...(backfill ? { historical_migration: true } : {}),
  };
}

/**
 * The subset of the R2 bucket binding the outbox uses (the repo ships no R2 types; the real
 * binding satisfies this shape).
 */
export interface AnalyticsBucket {
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text?(): Promise<string> } | null>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string; size: number }>; truncated: boolean; cursor?: string }>;
}

// ---------------------------------------------------------------------------------------------
// R2 archive format (ENG-1259): vendor-neutral NDJSON.gz in our own schema, kept forever.
// ---------------------------------------------------------------------------------------------

/** Sources the daily count+sum check compares (funnel rows are archived separately, ENG-1259). */
export const ANALYTICS_CHECK_SOURCES = ["req", "stripe", "day", "fraud", "account", "funnel"] as const;

/** One running row per written R2 object, per check day and source (ENG-1266). */
export interface R2ObjectSummary {
  key: string;
  day: string;
  source: string;
  count: number;
  sums: Record<string, number>;
}

/** One NDJSON line in the raw archive. Field order is the line schema. */
export interface AnalyticsR2Record {
  uuid: string;
  event: string;
  source: string;
  distinct_id: string;
  ts_ms: number;
  props: Record<string, unknown>;
}

/** The UTC day (YYYY-MM-DD) of an event time. */
export function utcDayOf(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/** The UTC days covered by a check range: from inclusive, to exclusive, both YYYY-MM-DD. */
export function checkDays(range: CheckRange): { from: string; to: string } {
  const from = utcDayOf(range.fromMs);
  const last = utcDayOf(Math.max(range.fromMs, range.toMs - 1));
  const to = utcDayOf(Date.parse(`${last}T00:00:00Z`) + 86_400_000);
  return { from, to };
}

/**
 * The day a row is bucketed under in the daily check: usage_day rows use props.date (the UTC day
 * the event describes), every other source uses its event time.
 */
export function checkDayOf(source: string, tsMs: number, props: Record<string, unknown>): string {
  if (source === "day" && typeof props.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(props.date)) return props.date;
  return utcDayOf(tsMs);
}

/** Outbox props for the archive: parsed JSON object, every "$" key dropped (never PostHog-only fields). */
export function r2RecordProps(rawProps: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawProps);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key.startsWith("$")) continue;
    out[key] = value;
  }
  return out;
}

/** The archive record for one outbox row: our schema only, never PostHog-only fields. */
export function outboxR2Record(row: Pick<OutboxRow, "uuid" | "event" | "source" | "distinct_id" | "ts_ms" | "props">): AnalyticsR2Record {
  return {
    uuid: row.uuid,
    event: row.event,
    source: row.source,
    distinct_id: row.distinct_id,
    ts_ms: row.ts_ms,
    props: r2RecordProps(row.props),
  };
}

/** Deterministic batch id over the sorted row uuids, so a retry overwrites the same object. */
export function outboxR2BatchName(rows: Array<Pick<OutboxRow, "uuid">>): string {
  return uuidv5("r2-batch:" + rows.map((r) => r.uuid).sort().join(":"));
}

/** The archive key: events/dt=<UTC day>/source=<source>/<batch>.ndjson.gz. */
export function outboxR2Key(dt: string, source: string, batch: string): string {
  return `events/dt=${dt}/source=${source}/${batch}.ndjson.gz`;
}

/** NDJSON: one JSON object per line, trailing newline; empty input is "". */
export function ndjsonLines(records: AnalyticsR2Record[]): string {
  if (records.length === 0) return "";
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

/** gzip via CompressionStream (Workers and Node 22 both have it; no node built-ins). */
export async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Response(text).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** gunzip via DecompressionStream. */
export async function gunzipText(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(input);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Response(stream).text();
}

/**
 * Writes the rows to R2 as NDJSON.gz, split by (UTC day, source) and sorted by uuid. The key is
 * deterministic, so a retry overwrites the same object (no duplicates). Never throws.
 */
export async function writeOutboxR2(bucket: AnalyticsBucket, rows: OutboxRow[]): Promise<{ ok: true; keys: string[]; objects: R2ObjectSummary[] } | { ok: false; error: string }> {
  try {
    const groups = new Map<string, OutboxRow[]>();
    for (const row of rows) {
      const groupKey = `${utcDayOf(row.ts_ms)}\u0000${row.source}`;
      const list = groups.get(groupKey) ?? [];
      list.push(row);
      groups.set(groupKey, list);
    }
    const keys: string[] = [];
    const objects: R2ObjectSummary[] = [];
    for (const group of groups.values()) {
      group.sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
      const source = group[0]!.source;
      const key = outboxR2Key(utcDayOf(group[0]!.ts_ms), source, outboxR2BatchName(group));
      const bytes = await gzipText(ndjsonLines(group.map(outboxR2Record)));
      await bucket.put(key, bytes, { httpMetadata: { contentType: "application/gzip" } });
      keys.push(key);
      // One running row per (key, check day, source): usage_day rows split by props.date.
      const byDay = new Map<string, { count: number; sums: Record<string, number> }>();
      for (const row of group) {
        let parsedProps: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.props);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedProps = parsed as Record<string, unknown>;
        } catch {
          parsedProps = {};
        }
        const day = checkDayOf(source, row.ts_ms, parsedProps);
        const agg = byDay.get(day) ?? { count: 0, sums: {} };
        agg.count += 1;
        for (const [k, v] of Object.entries(sumsOf(parsedProps))) agg.sums[k] = (agg.sums[k] ?? 0) + v;
        byDay.set(day, agg);
      }
      for (const [day, agg] of byDay) objects.push({ key, day, source, count: agg.count, sums: agg.sums });
    }
    return { ok: true, keys, objects };
  } catch (error) {
    const name = error instanceof Error ? error.name : "error";
    console.error("analytics outbox: R2 write failed", name);
    return { ok: false, error: name };
  }
}

export interface DrainDeps {
  store: OutboxStore;
  /** Ingest token (Worker secret POSTHOG_TOKEN). Unset: the drain does nothing and arms no alarm. */
  token: string | undefined;
  /** R2 bucket binding (env.ANALYTICS_R2). Required for the ack (ENG-1259): no ack unless PostHog AND R2 both have the row. */
  bucket: AnalyticsBucket | undefined;
  /** fetch for the PostHog POST. */
  fetch: AnalyticsFetch;
  now: () => number;
  limit?: number;
}

export interface DrainResult {
  sent: number;
  r2: number;
  deleted: number;
  failed: boolean;
  backoffMs?: number;
}

function backoffFor(attempts: Array<{ uuid: string; attempts: number }>): number {
  const maxAttempts = Math.max(...attempts.map((a) => a.attempts));
  return ANALYTICS_BACKOFF_MS[Math.min(Math.max(0, maxAttempts - 1), ANALYTICS_BACKOFF_MS.length - 1)]!;
}

/**
 * One drain pass: due unacked rows -> POSTHOG_TOKEN's /batch -> R2 copy -> ack (R2 is required:
 * no ack unless both have the row); then the R2 retry pass for rows that were accepted but not
 * copied; then prune rows acked + R2-copied > 14 days ago.
 */
export async function analyticsOutboxDrain(deps: DrainDeps): Promise<DrainResult> {
  const { store, token, bucket, fetch: fetcher, now } = deps;
  const at = now();
  const limit = deps.limit ?? ANALYTICS_BATCH_SIZE;
  const result: DrainResult = { sent: 0, r2: 0, deleted: 0, failed: false };
  if (!token) return result;

  // 1. Due unacked rows.
  const dueRows = store.due(limit, at);
  if (dueRows.length > 0) {
    const payload = dueRows.map((row) => posthogEventFor(row));
    const response = await fetcher(POSTHOG_BATCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "dl-analytics-outbox/1" },
      // ENG-1288: no batch-level sent_at. Event timestamps are authoritative (when it happened);
      // PostHog's legacy capture would otherwise compare sent_at with its receive time and
      // clock-skew-adjust every event's timestamp by (received_at - sent_at), the transit delay,
      // pushing events near midnight into the next UTC day. Without sent_at PostHog keeps each
      // event's own timestamp as sent.
      body: JSON.stringify({ api_key: token, batch: payload }),
      signal: AbortSignal.timeout(10_000),
    }).catch((error: unknown) => ({ ok: false, status: 0, text: async () => String(error) }) as unknown as Response);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const message = `posthog ${response.status}: ${text.slice(0, 300)}`;
      const attempts = dueRows.map((r) => ({ uuid: r.uuid, attempts: r.attempts + 1 }));
      store.markFailed(dueRows.map((r) => r.uuid), at, attempts, message);
      result.failed = true;
      result.backoffMs = backoffFor(attempts);
      return result;
    }
    // PostHog accepted the batch. R2 MUST succeed before ack (ENG-1259): no ack unless both
    // stores have the row. A failure backs the whole batch off; PostHog dedupes by uuid and the
    // deterministic R2 key overwrites, so a retry duplicates nothing.
    if (!bucket) {
      const attempts = dueRows.map((r) => ({ uuid: r.uuid, attempts: r.attempts + 1 }));
      store.markFailed(dueRows.map((r) => r.uuid), at, attempts, "r2: ANALYTICS_R2 binding missing");
      result.failed = true;
      result.backoffMs = backoffFor(attempts);
      return result;
    }
    const r2 = await writeOutboxR2(bucket, dueRows);
    if (!r2.ok) {
      const attempts = dueRows.map((r) => ({ uuid: r.uuid, attempts: r.attempts + 1 }));
      store.markFailed(dueRows.map((r) => r.uuid), at, attempts, `r2: ${r2.error}`);
      result.failed = true;
      result.backoffMs = backoffFor(attempts);
      return result;
    }
    store.recordR2Objects(r2.objects);
    const uuids = dueRows.map((r) => r.uuid);
    store.markR2(uuids, at);
    store.markAcked(uuids, at);
    result.r2 += dueRows.length;
    result.sent = dueRows.length;
  }

  // 2. Rows accepted by PostHog whose R2 copy is still missing (a crash or R2 error on the
  //    previous pass). They are not re-sent to PostHog; copy them in the archive format.
  if (bucket) {
    const pending = store.r2Pending(limit);
    if (pending.length > 0) {
      const r2 = await writeOutboxR2(bucket, pending);
      if (r2.ok) {
        store.recordR2Objects(r2.objects);
        store.markR2(pending.map((r) => r.uuid), now());
        result.r2 += pending.length;
      }
    }
  }

  // 3. Prune rows acked + R2-copied longer than the keep window ago.
  const old = store.ackedBefore(at - ANALYTICS_KEEP_AFTER_ACK_MS, 500);
  if (old.length > 0) {
    store.deleteAcked(old.map((r) => r.seq));
    result.deleted = old.length;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Daily count + sum check (posts to #product-eng only when ledger, PostHog and R2 disagree)
// ---------------------------------------------------------------------------------------------

export interface CheckRange {
  fromMs: number;
  toMs: number;
  fromIso: string;
  toIso: string;
}

export function yesterdayUtc(now: number): CheckRange {
  const end = Math.floor(now / 86_400_000) * 86_400_000;
  const start = end - 86_400_000;
  return { fromMs: start, toMs: end, fromIso: new Date(start).toISOString(), toIso: new Date(end).toISOString() };
}

/** The numeric money + token fields the daily count+sum check compares (shared/analytics-events.md). */
export const CHECK_SUM_FIELDS = [
  "tokens_in_fresh",
  "tokens_in_cached",
  "tokens_out",
  "tokens_counted",
  "tokens_real",
  "cost_list_nano",
  "cost_billed_nano",
  "cost_credit_nano",
  "amount_cents",
  "list_cents",
  "proration_cents",
] as const;

/** Event name -> outbox source (the schema's sources are req | stripe | day | fraud | account). */
export function sourceOfEvent(event: string): string {
  if (event === "request") return "req";
  if (event === "usage_day") return "day";
  if (event === "fraud_level_changed") return "fraud";
  if (event === "block_changed") return "account";
  if (event.startsWith("stripe_")) return "stripe";
  return "other";
}

/** R2 objects written by the drain are immutable: the batch key is a fresh uuid per batch. */
function sameSums(a: Record<string, number>, b: Record<string, number>): boolean {
  return CHECK_SUM_FIELDS.every((f) => Math.abs((a[f] ?? 0) - (b[f] ?? 0)) < 0.5);
}

function sumsOf(props: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const field of CHECK_SUM_FIELDS) if (typeof props[field] === "number" && Number.isFinite(props[field] as number)) out[field] = props[field] as number;
  return out;
}

function fmtSums(sums: Record<string, number>): string {
  const parts = CHECK_SUM_FIELDS.filter((f) => (sums[f] ?? 0) !== 0).map((f) => `${f}=${Math.round(sums[f] ?? 0)}`);
  return parts.length ? parts.join(",") : "0";
}

/** What one count+sum check saw per source, for the post text. */
export interface CheckView {
  ledger: { count: number; sums: Record<string, number> };
  posthog: { count: number; sums: Record<string, number> };
  r2: { count: number; sums: Record<string, number> } | null;
}

/** Runs the daily count+sum check over [range.fromMs, range.toMs) and posts only on mismatch. */
export async function runAnalyticsOutboxCheck(args: {
  store: OutboxStore;
  /** The PostHog side per source (query API, HogQL), or null when the key is unset. */
  posthog: ((source: string, range: CheckRange) => Promise<{ count: number; sums: Record<string, number> } | null>) | null;
  /**
   * The same number of events per source as the ledger, summed by field, from a second store
   * (the R2 copy): the R2 side of the check. Null/undefined = R2 not configured (not compared,
   * shown as "not checked"). The cron builds this from the bucket's batch objects.
   */
  r2Side?: (ledger: Record<string, { count: number; sums: Record<string, number> }>) => Promise<Record<string, { count: number; sums: Record<string, number> }> | null>;
  range: CheckRange;
  post: (text: string) => Promise<boolean>;
  /** Funnel rows are archived separately (funnel_events -> R2); their ledger count is added to the funnel source. */
  funnelLedger?: { count: number; sums: Record<string, number> };
}): Promise<{ posted: boolean; checks: Record<string, CheckView> }> {
  const { store, range, post } = args;
  const sources = ANALYTICS_CHECK_SOURCES;
  // The ledger side is per source and event; sum every event in the source together.
  const ledgerAll = store.ledger(range.fromMs, range.toMs, checkDays(range));
  const checks: Record<string, CheckView> = {};
  for (const source of sources) checks[source] = { ledger: { count: 0, sums: {} }, posthog: { count: 0, sums: {} }, r2: null };
  for (const group of ledgerAll) {
    const v = checks[group.source] ?? (checks[group.source] = { ledger: { count: 0, sums: {} }, posthog: { count: 0, sums: {} }, r2: null });
    v.ledger.count += group.count;
    for (const [k, val] of Object.entries(group.sums)) v.ledger.sums[k] = (v.ledger.sums[k] ?? 0) + val;
  }
  if (args.funnelLedger && args.funnelLedger.count > 0) {
    const v = checks.funnel!;
    v.ledger.count += args.funnelLedger.count;
    for (const [k, val] of Object.entries(args.funnelLedger.sums)) v.ledger.sums[k] = (v.ledger.sums[k] ?? 0) + val;
  }

  // PostHog: the same window and the same per-source definition (sourceOfEvent). A failed query
  // leaves that source's posthog side null (checked=false): the post says so, never silently ok.
  const posthogQuery = args.posthog;
  const posthogChecked: Record<string, boolean> = {};
  for (const source of sources) {
    if (!posthogQuery) {
      posthogChecked[source] = false;
      continue;
    }
    const res = await posthogQuery(source, range);
    if (res === null) {
      posthogChecked[source] = false;
      continue;
    }
    posthogChecked[source] = true;
    checks[source]!.posthog = res;
  }

  // R2: the second store's side, folded per source by the caller (null = not checked).
  if (args.r2Side) {
    let folded: Record<string, { count: number; sums: Record<string, number> }> | null = null;
    try {
      const ledgerSide: Record<string, { count: number; sums: Record<string, number> }> = {};
      for (const source of sources) ledgerSide[source] = checks[source]!.ledger;
      folded = await args.r2Side(ledgerSide);
    } catch (error) {
      console.error("analytics outbox check: R2 read failed", error instanceof Error ? error.name : "error");
      folded = null;
    }
    if (folded) for (const source of sources) checks[source]!.r2 = folded[source] ?? { count: 0, sums: {} };
  }

  // Only sources with ledger rows are checked: an event that never reached the ledger is not
  // this outbox's (the ledger is our record of what was written); each source that wrote a row
  // must have it in PostHog and R2, count and sums equal. A source whose PostHog query failed is
  // a mismatch (never silently ok).
  const bad: typeof sources[number][] = [];
  for (const source of sources) {
    const v = checks[source]!;
    if (v.ledger.count === 0) continue;
    if (!posthogChecked[source]) {
      bad.push(source);
      continue;
    }
    if (v.r2 === null) {
      // R2 not configured or unreadable: not compared (the line says "R2 not checked"); the
      // ledger-vs-PostHog count and sum still has to match.
      if (v.ledger.count !== v.posthog.count || !sameSums(v.ledger.sums, v.posthog.sums)) bad.push(source);
      continue;
    }
    if (v.ledger.count !== v.posthog.count || !sameSums(v.ledger.sums, v.posthog.sums)) bad.push(source);
    else if (v.r2.count !== v.posthog.count || !sameSums(v.r2.sums, v.posthog.sums)) bad.push(source);
  }
  if (bad.length === 0) return { posted: false, checks };
  const lines = bad.map((source) => {
    const v = checks[source]!;
    const ph = posthogChecked[source] ? `${v.posthog.count}` : "not checked";
    
    const r2v = v.r2 === null ? "not checked" : `${v.r2.count}`;
    return `- ${source}: ledger ${v.ledger.count}, PostHog ${ph}, R2 ${r2v}; sums ledger ${fmtSums(v.ledger.sums)} / PostHog ${fmtSums(v.posthog.sums)}${v.r2 !== null ? ` / R2 ${fmtSums(v.r2.sums)}` : ""}`;
  });
  const text = `analytics outbox daily count+sum check mismatch, ${range.fromIso} to ${range.toIso}:\n${lines.join("\n")}`;
  const posted = await post(text);
  return { posted, checks };
}

/**
 * The PostHog side of the check: a HogQL query for one source (req | stripe | day | fraud | account) over
 * the window, outbox events only. The ingestion token (POSTHOG_TOKEN) is write-only, so this
 * needs a read key: POSTHOG_API_KEY + POSTHOG_PROJECT_ID (857154) when set; otherwise an
 * account-level read key POSTHOG_QUERY_TOKEN + POSTHOG_ACCOUNT_ID via /api/organizations/...
 * or the project's (see posthogQueryEndpoint). Returns null when nothing is configured or the
 * query fails (the check then reports that source as not checked, never as ok).
 */
export function posthogSourceQuery(env: { POSTHOG_API_KEY?: string; POSTHOG_PROJECT_ID?: string; POSTHOG_QUERY_URL?: string }, fetcher: AnalyticsFetch) {
  const key = env.POSTHOG_API_KEY;
  const project = env.POSTHOG_PROJECT_ID;
  if (!key || !project) return null;
  const url = env.POSTHOG_QUERY_URL || `https://us.posthog.com/api/projects/${encodeURIComponent(String(project))}/query/`;
  const sums = CHECK_SUM_FIELDS.map((f) => `sum(toFloat64OrZero(toString(properties.${f}))) AS ${f}`).join(", ");
  return async (source: string, range: CheckRange): Promise<{ count: number; sums: Record<string, number> } | null> => {
    const sourceCond =
      source === "req"
        ? "event = 'request'"
        : source === "day"
          ? "event = 'usage_day'"
          : source === "fraud"
            ? "event = 'fraud_level_changed'"
            : source === "account"
              ? "event = 'block_changed'"
              : source === "funnel"
                ? "event LIKE 'funnel_%'"
                : "event LIKE 'stripe_%'";
    // Funnel events are mirrored server-side (no $lib outbox marker); the other sources are outbox-only.
    const libCond = source === "funnel" ? "" : "properties.$lib = 'dl-analytics-outbox' AND ";
    // usage_day rows bucket by properties.date (the UTC day the event describes), not by the
    // PostHog timestamp: the 2027-01-01 events were sent before the ENG-1288 timestamp fix and
    // sit in PostHog's 2 Jan window, and the ENG-1292 backfill re-emits them with ts_ms 2 Jan.
    // The timestamp bound only narrows the scan to the day and the next day; the date filter
    // is what buckets.
    const days = checkDays(range);
    const query =
      source === "day"
        ? `SELECT count() AS n, ${sums} FROM events WHERE timestamp >= '${range.fromIso}' AND timestamp < '${new Date(range.toMs + 86_400_000).toISOString()}' AND properties.$lib = 'dl-analytics-outbox' AND event = 'usage_day' AND toString(properties.date) >= '${days.from}' AND toString(properties.date) < '${days.to}'`
        : `SELECT count() AS n, ${sums} FROM events WHERE timestamp >= '${range.fromIso}' AND timestamp < '${range.toIso}' AND ${libCond}${sourceCond}`;
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        console.error("analytics outbox check: PostHog query failed", res.status);
        return null;
      }
      const body = (await res.json()) as { results?: unknown[][] };
      const row = body.results?.[0] ?? [];
      const sumsOut: Record<string, number> = {};
      CHECK_SUM_FIELDS.forEach((f, i) => {
        sumsOut[f] = Number(row[i + 1]) || 0;
      });
      return { count: Number(row[0]) || 0, sums: sumsOut };
    } catch (error) {
      console.error("analytics outbox check: PostHog query error", error instanceof Error ? error.name : "error");
      return null;
    }
  };
}

/**
 * The 10-minute cron's call into the Directory (ENG-1226): one drain plus, once per UTC day,
 * the count+sum check (posts through `post` only on mismatch). The Directory method holds the
 * state; this keeps app.ts's Env import out of directory-object.ts.
 */
export async function analyticsOutboxCronFor(
  env: Pick<Env, "DIRECTORY" | "POSTHOG_API_KEY" | "POSTHOG_PROJECT_ID" | "POSTHOG_HOST">,
  fetcher: AnalyticsFetch,
  post: (text: string) => Promise<boolean>,
  at: number,
): Promise<void> {
  if (!env.DIRECTORY) return;
  const stub = env.DIRECTORY.getByName("directory") as unknown as {
    analyticsOutboxCron?: (fetcher: AnalyticsFetch, post: (text: string) => Promise<boolean>, posthog: { key?: string; project?: string; host?: string; queryFetch?: AnalyticsFetch }, at?: number, funnelPaceMs?: number) => Promise<void>;
  };
  if (typeof stub.analyticsOutboxCron !== "function") return;
  await stub.analyticsOutboxCron(fetcher, post, { key: env.POSTHOG_API_KEY, project: env.POSTHOG_PROJECT_ID ?? "857154", host: env.POSTHOG_HOST }, at);
}

/**
 * The R2 side of the check: the per-object rows recorded when each object is written (ENG-1266),
 * read from analytics_r2_objects for the UTC days covered by [fromMs, toMs). No R2 list/GET
 * anymore (that was ~770 GETs/day against the 1000-subrequest limit). Null when the read fails
 * (the check then reports R2 as not checked rather than as ok).
 */
export async function readR2SideForCheck(sql: SqlLike, range: CheckRange): Promise<Record<string, { count: number; sums: Record<string, number> }> | null> {
  try {
    const out: Record<string, { count: number; sums: Record<string, number> }> = {};
    for (const source of ANALYTICS_CHECK_SOURCES) out[source] = { count: 0, sums: {} };
    const days = checkDays(range);
    const rows = sql
      .exec<{ source: string; count: number; sums: string }>(
        "SELECT source, count, sums FROM analytics_r2_objects WHERE day >= ? AND day < ?",
        days.from,
        days.to,
      )
      .toArray();
    for (const row of rows) {
      const target = out[row.source];
      if (!target) continue;
      target.count += Number(row.count) || 0;
      let parsed: Record<string, unknown> = {};
      try {
        const p = JSON.parse(row.sums);
        if (p && typeof p === "object" && !Array.isArray(p)) parsed = p as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      for (const [k, v] of Object.entries(sumsOf(parsed))) target.sums[k] = (target.sums[k] ?? 0) + v;
    }
    return out;
  } catch (error) {
    const name = error instanceof Error ? error.name : "error";
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
    console.error("analytics outbox check: R2 read failed", `${name}: ${message}`);
    return null;
  }
}

/**
 * ENG-1266: one-time seed of the R2-side running rows from outbox rows already copied to R2
 * before analytics_r2_objects existed. One synthetic row per (check day, source): day rows by
 * props.date, every other source by event time. Idempotent (INSERT OR REPLACE on the synthetic key).
 */
export function seedAnalyticsR2Objects(sql: SqlLike): void {
  const sums = CHECK_SUM_FIELDS.map(
    (f) => `'${f}', SUM(CASE WHEN json_type(props, '$.${f}') IN ('integer','real') THEN json_extract(props, '$.${f}') ELSE 0 END)`,
  ).join(", ");
  sql.exec(
    `INSERT OR REPLACE INTO analytics_r2_objects (key, day, source, count, sums)
     SELECT 'legacy:' || day || ':' || source, day, source, COUNT(*), json_object(${sums})
       FROM (SELECT source,
                    CASE WHEN source = 'day' THEN COALESCE(json_extract(props, '$.date'), date(ts_ms / 1000, 'unixepoch')) ELSE date(ts_ms / 1000, 'unixepoch') END AS day,
                    props
               FROM analytics_outbox WHERE acked_ms IS NOT NULL AND r2_ms IS NOT NULL)
      GROUP BY day, source`,
  );
}
