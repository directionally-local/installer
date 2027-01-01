/**
 * ENG-1231: server-side mirror of funnel_events to PostHog (lossy class, shared/analytics-events.md).
 *
 * Every funnel row is written inside the Directory DO (recordFunnelEvent); after the row lands,
 * the DO forwards one `funnel_<event>` capture fire-and-forget (the DO's background hook), plus an
 * `$identify` for the visitor when the row is account_created with a visitor id. Nothing here
 * throws into a caller: a failed or slow send never affects a request.
 *
 * Server-side only: no PostHog JS, no snippet, anywhere. No PII: allowlisted props only, never
 * the login, email, IP, user agent or session.
 */

import { accountIdOf, parseAccountId } from "./accounts.js";
import { VISIT_PATH } from "./telemetry.js";

export const POSTHOG_CAPTURE_URL = "https://us.i.posthog.com/capture/";
export const POSTHOG_BATCH_URL = "https://us.i.posthog.com/batch/";

/** RFC 4122 namespace for our deterministic event ids (fixed, so a retry builds the same uuid). */
export const FUNNEL_UUID_NAMESPACE = "6f1e3a58-6a4c-5d38-9e2b-0c5d7a1f4b10";

/** Props copied from the funnel row's props to the event; everything else is dropped. */
const PROP_ALLOW: Readonly<Record<string, string>> = { utm_source: "utm_source", utm_medium: "utm_medium", utm_campaign: "utm_campaign", utm_content: "utm_content", campaign: "campaign", path: "path", landing_path: "landing_path", agent: "agent", via: "via", level: "level", limit: "limit", plan: "plan", surface: "surface", result: "result", step: "step", status: "status", amountCents: "amountCents", country: "country", hero_variant: "hero_variant", method: "method" };

/** Props that are never sent, even if a future funnel row adds them (PII or noise). */
const PROP_DROP = new Set(["ua", "signedIn", "session", "cacheShare", "budgetUsedPct", "arm", "w1", "w2", "index", "referrer", "email", "login", "ip"]);

/**
 * A coarse Cloudflare country code: a 2-letter code, upper-case. Cloudflare's markers T1 (Tor),
 * T2 and XX are dropped; XK is kept — it is Kosovo, a real code (Ash review).
 */
export function cleanCountry(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return undefined;
  if (code === "T1" || code === "T2" || code === "XX") return undefined;
  return code;
}

export interface FunnelRow {
  id: string;
  at: number;
  event: string;
  account: number | null;
  install: string | null;
  visitor: string | null;
  props: Record<string, unknown> | null;
}

function utf8(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

/** Synchronous SHA-1 (FIPS 180-4), the primitive UUIDv5 is defined on; no node:crypto (Workers has no sync digest). */
export function sha1(bytes: number[]): number[] {
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const len = bytes.length;
  const padded = bytes.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const bitLen = len * 8;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  padded.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff, (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
  const w = new Array<number>(80);
  const rol = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) | 0;
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((padded[j]! << 24) | (padded[j + 1]! << 16) | (padded[j + 2]! << 8) | padded[j + 3]!) | 0;
    }
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = (rol(a, 5) + f + e + k + w[i]!) | 0;
      e = d; d = c; c = rol(b, 30); b = a; a = temp;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out: number[] = [];
  for (const h of [h0, h1, h2, h3, h4]) out.push((h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff);
  return out;
}

function uuid(bytes: number[]): string {
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** UUIDv5: SHA-1 over the namespace bytes then the name, version 5 in byte 6, variant in byte 8. */
export function uuidV5(name: string, namespace: string = FUNNEL_UUID_NAMESPACE): string {
  const ns = namespace.replace(/-/g, "");
  const nsBytes: number[] = [];
  for (let i = 0; i < 32; i += 2) nsBytes.push(parseInt(ns.slice(i, i + 2), 16));
  const digest = sha1([...nsBytes, ...utf8(name)]).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  return uuid(digest);
}

/** The PostHog event name: every funnel event is a 1:1 mirror, prefixed. */
export function eventName(funnelEvent: string): string {
  return `funnel_${funnelEvent}`;
}

export type DistinctSource = { account?: number | null; visitor?: string | null; install?: string | null };

/** distinct_id: account once known, else visitor, else install; undefined when the row has none. */
export function distinctId(row: DistinctSource): string | undefined {
  if (typeof row.account === "number" && Number.isSafeInteger(row.account)) return accountIdOf(row.account);
  if (row.visitor) return `v:${row.visitor}`;
  if (row.install) return `i:${row.install}`;
  return undefined;
}

/**
 * ENG-1231 (Ash review): a path may carry bearer material (claim, invite and try links put a code in
 * the path). Keep only the pathname — no scheme/host, no query string, no fragment — and replace
 * any segment that looks like an id or token with `:id`: 16+ chars of [A-Za-z0-9_-], or a hex run
 * of 8+ (codes, hashes, uuids). Everything else stays readable for the funnel's page views.
 */
export function safePath(raw: string): string {
  let pathname = raw.trim().split(/[?#]/, 1)[0] ?? "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname)) {
    try { pathname = new URL(pathname).pathname; } catch { pathname = "/"; }
  }
  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  return pathname
    .split("/")
    .map((segment) => {
      if (segment === "") return segment;
      if (segment.length >= 16 && /^[A-Za-z0-9_-]+$/.test(segment)) return ":id";
      if (/^[0-9a-fA-F-]{8,}$/.test(segment) && /[0-9]/.test(segment) && (/[a-fA-F]/.test(segment) || segment.includes("-"))) return ":id";
      return segment;
    })
    .join("/");
}

/** Only the allowlisted, non-PII props (shared/analytics-events.md); referrer becomes referrer_host. */
export function sanitizeFunnelProps(props: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!props) return out;
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined) continue;
    if (key === "referrer") {
      if (typeof value !== "string") continue;
      let host = value;
      try { host = new URL(value).hostname; } catch { host = value.replace(/^[a-z]+:\/\//i, "").split(/[/?#]/)[0] ?? ""; }
      host = host.replace(/^www\./i, "");
      if (host) out.referrer_host = host;
      continue;
    }
    if (PROP_DROP.has(key)) continue;
    const mapped = PROP_ALLOW[key];
    if (mapped === undefined) continue;
    if (mapped === "country" && typeof value === "string") {
      // ENG-1231 follow-up: Cloudflare's request.cf.country (2 letters, coarse); anything else is dropped.
      const cc = cleanCountry(value);
      if (cc) out.country = cc;
      continue;
    }
    if ((mapped === "path" || mapped === "landing_path") && typeof value === "string") {
      // Ash review: a path already through the telemetry allowlist (VISIT_PATH: marketing pages,
      // /blog/<slug>, /vs/<slug>) is attribution we want and has no token or query — forwarded as-is.
      if (VISIT_PATH.test(value)) { out[mapped] = value; continue; }
      const clean = safePath(value);
      if (clean) out[mapped] = clean;
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[mapped] = value;
  }
  return out;
}

export interface CaptureEvent {
  uuid: string;
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
}

/**
 * One capture event for a funnel row (historical=true adds historical_migration on the event's
 * properties; the /batch/ sender also sets it at the top level). Undefined when the row has no
 * distinct_id (no account, visitor or install id) — such a row cannot be attached to a person.
 */
export function buildCapture(row: FunnelRow, opts: { historical?: boolean } = {}): CaptureEvent | undefined {
  const distinct = distinctId(row);
  if (distinct === undefined) return undefined;
  const properties: Record<string, unknown> = { ...sanitizeFunnelProps(row.props), $lib: "dl-server", $geoip_disable: true };
  if (row.install) properties.install = row.install;
  if (row.visitor) properties.visitor = row.visitor;
  if (opts.historical) properties.historical_migration = true;
  return {
    uuid: uuidV5(`funnel:${row.id}`),
    event: eventName(row.event),
    distinct_id: distinct,
    timestamp: new Date(row.at).toISOString(),
    properties,
  };
}

/**
 * $identify for a visitor who became an account (account_created with both ids): the anonymous
 * `v:<visitor>` person is stitched to `acct_<id>`. No email, no login, ever.
 */
export function buildIdentify(row: FunnelRow, opts: { historical?: boolean } = {}): CaptureEvent | undefined {
  if (row.event !== "account_created") return undefined;
  if (typeof row.account !== "number" || !Number.isSafeInteger(row.account) || !row.visitor) return undefined;
  const properties: Record<string, unknown> = {
    $anon_distinct_id: `v:${row.visitor}`,
    $set: { signup_at: new Date(row.at).toISOString() },
    $lib: "dl-server",
    // ENG-1231 follow-up: never let PostHog geolocate by the Worker's own address.
    $geoip_disable: true,
  };
  const props = row.props ?? {};
  if (typeof props.utm_source === "string" && props.utm_source) properties.$set_once = { first_touch_channel: props.utm_source };
  if (opts.historical) properties.historical_migration = true;
  return {
    uuid: uuidV5(`funnel:${row.id}:identify`),
    event: "$identify",
    distinct_id: accountIdOf(row.account),
    timestamp: new Date(row.at).toISOString(),
    properties,
  };
}

/** The capture endpoints for one funnel row: the event, and the $identify when applicable. */
export function capturesForRow(row: FunnelRow, opts: { historical?: boolean } = {}): CaptureEvent[] {
  const out: CaptureEvent[] = [];
  const capture = buildCapture(row, opts);
  if (capture) out.push(capture);
  const identify = buildIdentify(row, opts);
  if (identify) out.push(identify);
  return out;
}

/** One NDJSON line from the R2 funnel archive (ENG-1259): our schema, no PostHog-only fields. */
export interface FunnelArchiveRecord {
  uuid: string;
  event: string;
  source?: string;
  distinct_id: string;
  ts_ms: number;
  props?: Record<string, unknown> | null;
}

function validArchiveBase(record: FunnelArchiveRecord): boolean {
  if (!record || typeof record !== "object") return false;
  if (typeof record.uuid !== "string" || record.uuid.length === 0) return false;
  if (typeof record.event !== "string" || record.event.length === 0) return false;
  if (typeof record.distinct_id !== "string" || record.distinct_id.length === 0) return false;
  if (typeof record.ts_ms !== "number" || !Number.isFinite(record.ts_ms) || !Number.isSafeInteger(record.ts_ms) || record.ts_ms < 0) return false;
  // A safe integer can still be outside Date's range (8.64e15 ms); toISOString would throw.
  if (record.ts_ms > 8_640_000_000_000_000) return false;
  return true;
}

/**
 * Rebuild the PostHog capture event for one R2 archive record (ENG-1231 one-off replay). The
 * archive keeps our vendor-neutral schema only, so the PostHog-only fields are added back here:
 * $lib, $geoip_disable and (for a historical replay) historical_migration. Never mutates the
 * record or its props. Undefined when the record cannot be attached to a person or has no time.
 */
export function buildCaptureFromArchive(record: FunnelArchiveRecord, opts: { historical?: boolean } = {}): CaptureEvent | undefined {
  if (!validArchiveBase(record)) return undefined;
  const properties: Record<string, unknown> = { ...(record.props ?? {}), $lib: "dl-server", $geoip_disable: true };
  if (opts.historical) properties.historical_migration = true;
  return {
    uuid: record.uuid,
    event: record.event,
    distinct_id: record.distinct_id,
    timestamp: new Date(record.ts_ms).toISOString(),
    properties,
  };
}

/**
 * Rebuild the $identify for an archived account_created record: the anonymous v:<visitor> person
 * is stitched to the acct_<id> person, exactly like buildIdentify. The archive does not keep the
 * funnel row id, so the original uuid (uuidV5("funnel:<id>:identify")) cannot be rebuilt; derive
 * a deterministic uuid from the capture uuid instead, so replays stay idempotent.
 */
export function buildIdentifyFromArchive(record: FunnelArchiveRecord, opts: { historical?: boolean } = {}): CaptureEvent | undefined {
  if (!validArchiveBase(record)) return undefined;
  if (record.event !== "funnel_account_created") return undefined;
  if (parseAccountId(record.distinct_id) === undefined) return undefined;
  const props = record.props ?? {};
  const visitor = props.visitor;
  if (typeof visitor !== "string" || visitor.length === 0) return undefined;
  const timestamp = new Date(record.ts_ms).toISOString();
  const properties: Record<string, unknown> = {
    $anon_distinct_id: `v:${visitor}`,
    $set: { signup_at: timestamp },
    $lib: "dl-server",
    $geoip_disable: true,
  };
  if (typeof props.utm_source === "string" && props.utm_source) properties.$set_once = { first_touch_channel: props.utm_source };
  if (opts.historical) properties.historical_migration = true;
  return {
    uuid: uuidV5("funnel-archive-identify:" + record.uuid),
    event: "$identify",
    distinct_id: record.distinct_id,
    timestamp,
    properties,
  };
}

export interface ForwardResult {
  ok: boolean;
  status: number;
  sent: number;
}

/**
 * Send a batch to PostHog /batch/ (backfill and tests). Sets historical_migration at the top level
 * of the body as well as on each event (PostHog reads the top-level flag for batches). Never throws.
 */
export async function forwardFunnelRows(token: string, events: CaptureEvent[], opts: { historical?: boolean; fetchImpl?: typeof fetch } = {}): Promise<ForwardResult> {
  if (events.length === 0) return { ok: true, status: 204, sent: 0 };
  const body: Record<string, unknown> = { api_key: token, batch: events };
  if (opts.historical) body.historical_migration = true;
  try {
    const response = await (opts.fetchImpl ?? fetch)(POSTHOG_BATCH_URL, { method: "POST", headers: { "content-type": "application/json", "user-agent": "dl.new-funnel-backfill/1" }, body: JSON.stringify(body) });
    return { ok: response.ok, status: response.status, sent: events.length };
  } catch {
    return { ok: false, status: 0, sent: 0 };
  }
}

/**
 * Fire-and-forget capture of one funnel row (and its $identify) to PostHog /capture/. The DO
 * calls this inside the DO's background hook; every error is swallowed and logged by status only, never the
 * token or the body. Returns a promise that never rejects.
 */
export async function sendCapture(token: string, event: CaptureEvent, fetchImpl?: typeof fetch): Promise<boolean> {
  try {
    // Late-binding global fetch (Workers routing / the test harness swap it on globalThis, not on the import).
    const doFetch = fetchImpl ?? globalThis.fetch;
    const response = await doFetch(POSTHOG_CAPTURE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "dl.new-funnel-forwarder/1" },
      body: JSON.stringify({ api_key: token, ...event }),
    });
    if (!response.ok) console.warn("funnel-posthog: capture answered", response.status);
    return response.ok;
  } catch {
    return false;
  }
}
