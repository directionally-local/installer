/**
 * ENG-1227 bridge to Mateo's ENG-1226 outbox (`analytics_outbox` in the Directory DO).
 * The table and its drain/sender are Mateo's (ENG-1226, one canary with this); until his PR
 * lands, this module is replaced by his exported `analyticsEnqueue`/`analyticsOutboxAvailable`.
 * Same contract as posted in ENG-1226 comment 8c6b46ca:
 *   analyticsEnqueue(sql, { source, event, distinctId, tsMs, props, recordId })
 *   -> INSERT OR IGNORE on the row uuid (uuid = recordId when already a uuid v5 of `source:…`).
 */

const ROW_NAMESPACE = "d3f2c1a0-6b5e-4f8a-9c7d-2e1b0a9d8c77";

/** UUIDv5 (SHA-1) of `name` in the usage event namespace; the outbox's uuid for a record key. */
export function analyticsUuid(name: string): string {
  const ns = ROW_NAMESPACE.replace(/-/g, "");
  const data = new TextEncoder().encode(name);
  const bytes = new Uint8Array(16 + data.length);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(ns.slice(i * 2, i * 2 + 2), 16);
  bytes.set(data, 16);
  // synchronous SHA-1 via a fixed implementation below (no WebCrypto sync digest in Workers)
  const hash = sha1(bytes);
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Minimal synchronous SHA-1 (FIPS 180-4), bytes in, 20-byte digest out. */
export function sha1(message: Uint8Array): Uint8Array {
  const len = message.length;
  const words: number[] = [];
  for (let i = 0; i < len; i++) words[i >> 2] = ((words[i >> 2] ?? 0) | (message[i]! << (24 - (i % 4) * 8))) >>> 0;
  words[len >> 2] = ((words[len >> 2] ?? 0) | (0x80 << (24 - (len % 4) * 8))) >>> 0;
  const bitLen = len * 8;
  while (words.length % 16 !== 14) words.push(0);
  words.push(Math.floor(bitLen / 0x100000000) >>> 0, bitLen >>> 0);
  let [h0, h1, h2, h3, h4] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  for (let block = 0; block < words.length; block += 16) {
    const w = words.slice(block, block + 16);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = ((x << 1) | (x >>> 31)) >>> 0;
    }
    let [a, b, c, d, e] = [h0!, h1!, h2!, h3!, h4!];
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]!) | 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0! + a) >>> 0;
    h1 = (h1! + b) >>> 0;
    h2 = (h2! + c) >>> 0;
    h3 = (h3! + d) >>> 0;
    h4 = (h4! + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  view.setUint32(0, h0!);
  view.setUint32(4, h1!);
  view.setUint32(8, h2!);
  view.setUint32(12, h3!);
  view.setUint32(16, h4!);
  return out;
}

export interface AnalyticsOutboxRow {
  source: "req" | "stripe" | "day" | "fraud";
  event: string;
  distinctId: string;
  tsMs: number;
  props: Record<string, unknown>;
  /** `req:<request id>` or `day:<acct>:<date>`: the record key the uuid is derived from. */
  recordId: string;
}

interface Sql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> };
}

/** Whether the ENG-1226 `analytics_outbox` table exists in this Directory database yet. */
export function analyticsOutboxAvailable(sql: Sql): boolean {
  return (
    sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'analytics_outbox'").toArray().length > 0
  );
}

/**
 * ENG-1226 contract: caller passes the already-computed UUIDv5 (recordId in its `<source>:<...>`
 * form); returns the row's uuid. Never touches the network.
 */
export function analyticsEnqueue(
  sql: Sql,
  row: { source: string; event: string; distinctId: string; tsMs: number; props: Record<string, unknown>; recordId: string; uuid?: string },
): string {
  const uuid = row.uuid ?? analyticsUuid(row.recordId);
  sql.exec(
    `INSERT OR IGNORE INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms, attempts, next_try_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    uuid,
    row.source,
    row.event,
    row.distinctId,
    row.tsMs,
    JSON.stringify(row.props),
    row.tsMs,
  );
  return uuid;
}
