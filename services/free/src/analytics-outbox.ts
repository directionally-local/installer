/**
 * ENG-1226 / ENG-1222 analytics outbox: durable money + usage events (request, usage_day, stripe_*,
 * fraud_level_changed) written to `analytics_outbox` in the SAME SQLite transaction as the product
 * row, then sent to PostHog /batch (capture v1, uuid set) plus an R2 copy by an alarm-driven drain.
 * Schema: dl-brain shared/analytics-events.md. No network on the enqueue path.
 *
 * The uuid is deterministic: UUIDv5 of `<source>:<record id>` (or a precomputed v5 handed in as
 * `recordId`, e.g. the stripe_* builder's `stripe:<object id>:<event name>`). `INSERT OR IGNORE`
 * on the uuid means a retry or a second enqueue can never create a second event.
 */

/** Namespace UUID for the outbox: UUIDv5(NAMESPACE_DNS, "analytics.dl.new"), a fixed constant. */
export const ANALYTICS_OUTBOX_NAMESPACE = "1aca7589-4184-5d35-9ccb-479439c2931a";

/** Alarm-driven drain timing. */
export const ANALYTICS_DRAIN_DELAY_MS = 2_000;
export const ANALYTICS_DRAIN_MAX_DELAY_MS = 60_000;
export const ANALYTICS_DRAIN_RETRY_MS = [10_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000];
/** Keep acked rows at least this long (>= 14 days, the count check reads a day back). */
export const ANALYTICS_KEEP_DAYS = 14;

export type AnalyticsSource = "req" | "stripe" | "day" | "fraud";

export interface AnalyticsEnqueueInput {
  /** `req`, `stripe`, `day`, `fraud`. */
  source: AnalyticsSource;
  /** Event name, e.g. `request`, `stripe_invoice_paid`, `usage_day`, `fraud_level_changed`. */
  event: string;
  /** `acct_<id>`, or `v:<dl_vid>` / `i:<install>` before sign-up. Never an email or name. */
  distinctId: string;
  /** When it happened (epoch ms), not when it was sent. */
  tsMs: number;
  /** JSON-serialisable, PII-free properties (shared/analytics-events.md). */
  props: Record<string, unknown>;
  /**
   * The record id the uuid is derived from (`<request id>`, `<acct>:<date>`, ...). A string that
   * is already a UUID (a v5 computed by the caller, e.g. the stripe_* builder) is used verbatim.
   */
  recordId: string | number;
  /** Set true for one-off history backfill: adds `historical_migration: true` to the PostHog event. */
  historicalMigration?: boolean;
}

export interface AnalyticsOutboxRow {
  seq: number;
  uuid: string;
  source: string;
  event: string;
  distinctId: string;
  tsMs: number;
  props: string;
  createdMs: number;
  historicalMigration: number;
  attempts: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** RFC 4122 name-based UUID (SHA-1). Pure JS so it runs in Workers without node:crypto or awaiting crypto.subtle. */
export function uuidV5(name: string, namespace: string = ANALYTICS_OUTBOX_NAMESPACE): string {
  const ns = new Uint8Array(16);
  const hex = namespace.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("uuidV5: bad namespace");
  for (let i = 0; i < 16; i++) ns[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const nameBytes = new TextEncoder().encode(name);
  const buf = new Uint8Array(16 + nameBytes.length);
  buf.set(ns, 0);
  buf.set(nameBytes, 16);
  const hash = sha1(buf);
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The outbox uuid for an input: a caller-computed UUIDv5 (stripe builder) is kept, anything else is `<source>:<recordId>`. */
export function analyticsOutboxUuid(input: Pick<AnalyticsEnqueueInput, "source" | "recordId">): string {
  const id = String(input.recordId);
  if (UUID_RE.test(id)) return id.toLowerCase();
  return uuidV5(`${input.source}:${id}`);
}

// Minimal SHA-1 over a byte array (FIPS 180-4). Not for security: only namespaced event uuids.
function sha1(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const padded = Math.ceil((data.length + 9) / 64) * 64;
  const msg = new Uint8Array(padded);
  msg.set(data, 0);
  msg[data.length] = 0x80;
  const view = new DataView(msg.buffer);
  const high = Math.floor(bitLen / 0x100000000);
  view.setUint32(padded - 8, high);
  view.setUint32(padded - 4, bitLen >>> 0);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let off = 0; off < padded; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0);
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + (w[i] ?? 0)) >>> 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0); ov.setUint32(4, h1); ov.setUint32(8, h2); ov.setUint32(12, h3); ov.setUint32(16, h4);
  return out;
}

/** The PostHog capture-v1 batch body for outbox rows. `time` is the event timestamp, never send time. */
export function analyticsBatchBody(token: string, rows: readonly AnalyticsOutboxRow[]): { api_key: string; batch: Array<Record<string, unknown>> } {
  return {
    api_key: token,
    batch: rows.map((r) => {
      const properties: Record<string, unknown> = { ...safeJson(r.props), $lib: "dl-analytics-outbox", source: r.source };
      if (r.historicalMigration) properties.historical_migration = true;
      return { event: r.event, uuid: r.uuid, distinct_id: r.distinctId, timestamp: new Date(r.tsMs).toISOString(), properties };
    }),
  };
}

/** The R2 copy of a batch: one JSON line per event, uuid first so a reader can diff by uuid. */
export function analyticsR2Lines(rows: readonly AnalyticsOutboxRow[]): string {
  return rows.map((r) => JSON.stringify({ uuid: r.uuid, source: r.source, event: r.event, distinct_id: r.distinctId, timestamp: new Date(r.tsMs).toISOString(), properties: safeJson(r.props), historical_migration: r.historicalMigration ? true : undefined }) + "\n").join("");
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** person_daily.day is a UTC day number (days since 1970-01-01). */
export function utcDayNumber(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

/** 00:10 UTC of the day after `dayNumber`, as epoch ms: the ENG-1227 usage_day send time for that UTC day. */
export function usageDaySendAt(dayNumber: number): number {
  return (dayNumber + 1) * 86_400_000 + 10 * 60_000;
}
