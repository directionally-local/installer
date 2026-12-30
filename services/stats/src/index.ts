import { maybeAlert, type AlertEnv } from "./alert.js";

export { ALERT_INTERVAL_MS, maybeAlert, sendAlert } from "./alert.js";
export type { AlertEnv, EmailBinding, StatsKv } from "./alert.js";

/**
 * The stats feed Worker (ENG-406): serves the stats feed snapshot at
 * https://api.dl.new/stats.json (plus /stats.md and /stats/users.csv) from Cloudflare KV,
 * with a write endpoint and an hourly staleness check that emails alerts@dl.new.
 */

export interface Env extends AlertEnv {
  STATS_READ_KEY?: string;
  STATS_WRITE_KEY?: string;
}

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_AGE_MS = 6 * 3600 * 1000;
export const HISTORY_TTL_SECONDS = 30 * 24 * 3600;

interface Artifact {
  base: string;
  contentType: string;
}

const ARTIFACTS: Record<string, Artifact> = {
  "/stats.json": { base: "latest", contentType: "application/json; charset=utf-8" },
  "/stats.md": { base: "latest-md", contentType: "text/markdown; charset=utf-8" },
  "/stats/users.csv": { base: "latest-users-csv", contentType: "text/csv; charset=utf-8" },
};

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/** Constant-time string compare: XOR over char codes, length check first. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function unauthorized(): Response {
  return jsonResponse({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
}

/** Checks `Authorization: Bearer <token>` against the required secret. */
function authorize(request: Request, secret: string | undefined): Response | undefined {
  if (!secret) return jsonResponse({ error: "not-configured" }, 503);
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return unauthorized();
  const token = header.slice("Bearer ".length).trim();
  if (token === "" || !constantTimeEqual(token, secret)) return unauthorized();
  return undefined;
}

function generatedAtFromJson(value: string): string | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const generatedAt = (parsed as Record<string, unknown>).generatedAt;
      if (typeof generatedAt === "string") return generatedAt;
    }
  } catch {
    /* invalid JSON has no generatedAt */
  }
  return undefined;
}

function staleResponse(raw: string | undefined, reason?: string): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-feed-stale": "1",
  };
  if (raw !== undefined) headers["x-generated-at"] = raw;
  if (reason !== undefined) headers["x-feed-stale-reason"] = reason;
  const body = reason === undefined ? { error: "stale" } : { error: "stale", reason };
  return new Response(JSON.stringify(body), { status: 503, headers });
}

/**
 * ENG-1131 (30 Dec, Ash review 02:16Z): 503 only when the snapshot's usage section is not
 * fresh — null/missing, or its own generatedAt unparseable or older than MAX_AGE_MS — even
 * when the top-level generatedAt (stamped at run start) is recent. A routine partial run
 * (errors from the ENG-1133 people/plan_week timeouts, reportsOffSkipped, or a non-usage
 * section with a stale stamp) is NOT a reason to refuse the feed: those stay 200 and are
 * surfaced by feedPartialParts() in the x-feed-partial header instead.
 * Returns the reason, or undefined when the usage section is fresh.
 */
export function feedStaleReason(value: string, now: number): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return "invalid-json";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "invalid-json";
  const record = parsed as Record<string, unknown>;
  const usage = record.usage;
  if (usage === null || usage === undefined || typeof usage !== "object" || Array.isArray(usage)) {
    return "usage-stale";
  }
  const usageStamp = (usage as Record<string, unknown>).generatedAt;
  if (typeof usageStamp !== "string") return "usage-stale";
  const usageMs = Date.parse(usageStamp);
  if (!Number.isFinite(usageMs) || now - usageMs > MAX_AGE_MS) return "usage-stale";
  return undefined;
}

/**
 * Named gaps in an otherwise-servable snapshot: sources the run skipped (reportsOffSkipped),
 * sources that failed (errors keys), and non-usage sections whose own generatedAt is older
 * than MAX_AGE_MS. Empty when the snapshot is whole. Callers put this in `x-feed-partial` so
 * readers can say which section is missing instead of quoting a gap as live data.
 */
export function feedPartialParts(value: string, now: number): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  const parts = new Set<string>();
  const skipped = record.reportsOffSkipped;
  if (Array.isArray(skipped)) for (const name of skipped) if (typeof name === "string") parts.add(name);
  const errors = record.errors;
  if (errors !== null && typeof errors === "object" && !Array.isArray(errors)) {
    for (const name of Object.keys(errors as object)) parts.add(name);
  }
  for (const [section, body] of Object.entries(record)) {
    if (section === "usage") continue;
    if (body === null || typeof body !== "object" || Array.isArray(body)) continue;
    const stamp = (body as Record<string, unknown>).generatedAt;
    if (typeof stamp !== "string") continue;
    const ms = Date.parse(stamp);
    if (!Number.isFinite(ms) || now - ms > MAX_AGE_MS) parts.add(section);
  }
  return [...parts].sort();
}

async function getArtifact(env: Env, artifact: Artifact, path: string, now: number): Promise<Response> {
  const { value, metadata } = await env.STATS_KV.getWithMetadata(artifact.base);
  if (value == null || value === "") {
    return jsonResponse({ error: "no-feed" }, 503, { "cache-control": "no-store" });
  }
  let raw: string | undefined;
  const metaGeneratedAt = metadata?.generatedAt;
  if (typeof metaGeneratedAt === "string") raw = metaGeneratedAt;
  else if (path === "/stats.json") raw = generatedAtFromJson(value);

  const parsedMs = raw === undefined ? NaN : Date.parse(raw);
  if (raw === undefined || Number.isNaN(parsedMs)) return staleResponse(raw);
  if (now - parsedMs > MAX_AGE_MS) return staleResponse(raw);
  // ENG-1131: only /stats.json is the stored snapshot JSON; md and csv are separate plain-text
  // artifacts with their own top-level generatedAt, so they keep the age-only contract.
  const headers: Record<string, string> = {
    "content-type": artifact.contentType,
    "cache-control": "no-store",
    "x-generated-at": raw,
  };
  if (path === "/stats.json") {
    const reason = feedStaleReason(value, now);
    if (reason !== undefined) return staleResponse(raw, reason);
    const partial = feedPartialParts(value, now);
    if (partial.length > 0) headers["x-feed-partial"] = partial.join(",");
  }

  return new Response(value, { status: 200, headers });
}

async function putArtifact(request: Request, env: Env, artifact: Artifact, path: string): Promise<Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > MAX_BYTES) return jsonResponse({ error: "too-large" }, 413);
  }
  const body = await request.text();
  const bytes = new TextEncoder().encode(body).length;
  if (bytes > MAX_BYTES) return jsonResponse({ error: "too-large" }, 413);

  let generatedAt: string;
  if (path === "/stats.json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return jsonResponse({ error: "invalid-feed" }, 400);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "invalid-feed" }, 400);
    }
    const candidate = (parsed as Record<string, unknown>).generatedAt;
    if (typeof candidate !== "string" || !Number.isFinite(Date.parse(candidate))) {
      return jsonResponse({ error: "invalid-feed" }, 400);
    }
    generatedAt = candidate;
  } else {
    const header = request.headers.get("x-generated-at");
    if (header === null || !Number.isFinite(Date.parse(header))) {
      return jsonResponse({ error: "missing-generated-at" }, 400);
    }
    generatedAt = header;
  }

  const hour = new Date(generatedAt).toISOString().slice(0, 13);
  const historyKey = `${artifact.base}:${hour}`;
  await env.STATS_KV.put(artifact.base, body, { metadata: { generatedAt } });
  await env.STATS_KV.put(historyKey, body, { metadata: { generatedAt }, expirationTtl: HISTORY_TTL_SECONDS });
  return jsonResponse({ ok: true, key: historyKey, generatedAt, bytes }, 200);
}

async function postAlert(request: Request, env: Env, now: number): Promise<Response> {
  const body = await request.text();
  let raw: string;
  let parsed: unknown;
  let isJson = true;
  try {
    parsed = JSON.parse(body);
  } catch {
    isJson = false;
    parsed = undefined;
  }
  if (isJson && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const candidate = (parsed as Record<string, unknown>).message;
    if (typeof candidate !== "string") return jsonResponse({ error: "invalid-message" }, 400);
    raw = candidate;
  } else {
    raw = body;
  }
  const message = raw.replace(/[\r\n]+/g, " ").trim().slice(0, 300);
  if (message === "") return jsonResponse({ error: "invalid-message" }, 400);
  const sent = await maybeAlert(env, `stats feed: ${message}`, now);
  return jsonResponse({ ok: true, sent }, 200);
}

export async function handleFetch(request: Request, env: Env, now: number): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/stats/alert") {
    if (request.method !== "POST") return jsonResponse({ error: "method-not-allowed" }, 405, { allow: "POST" });
    const denied = authorize(request, env.STATS_WRITE_KEY);
    if (denied) return denied;
    return postAlert(request, env, now);
  }
  const artifact = ARTIFACTS[path];
  if (!artifact) return jsonResponse({ error: "not-found" }, 404);
  if (request.method !== "GET" && request.method !== "PUT") {
    return jsonResponse({ error: "method-not-allowed" }, 405, { allow: "GET, PUT" });
  }
  if (request.method === "GET") {
    const denied = authorize(request, env.STATS_READ_KEY);
    if (denied) return denied;
    return getArtifact(env, artifact, path, now);
  }
  const denied = authorize(request, env.STATS_WRITE_KEY);
  if (denied) return denied;
  return putArtifact(request, env, artifact, path);
}

/** Hourly staleness check. Never throws; returns true when an alert was sent. */
export async function runScheduled(env: Env, now: number): Promise<boolean> {
  try {
    const { value, metadata } = await env.STATS_KV.getWithMetadata("latest");
    if (value == null || value === "") {
      return await maybeAlert(env, "stats feed has no snapshot", now);
    }
    let raw: string | undefined;
    const metaGeneratedAt = metadata?.generatedAt;
    if (typeof metaGeneratedAt === "string") raw = metaGeneratedAt;
    else raw = generatedAtFromJson(value);
    if (raw === undefined) return await maybeAlert(env, "stats feed has no valid generatedAt", now);
    const parsedMs = Date.parse(raw);
    if (Number.isNaN(parsedMs)) return await maybeAlert(env, "stats feed has no valid generatedAt", now);
    const age = now - parsedMs;
    if (age > MAX_AGE_MS) {
      const hours = (age / 3600000).toFixed(1);
      return await maybeAlert(env, `stats feed stale: generatedAt ${raw} (${hours}h old)`, now);
    }
    const reason = feedStaleReason(value, now);
    if (reason !== undefined) {
      return await maybeAlert(env, `stats feed not servable (503): ${reason}, generatedAt ${raw}`, now);
    }
    return false;
  } catch (error) {
    console.error("stats scheduled: failed", error instanceof Error ? error.message : String(error));
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx?: unknown): Promise<Response> {
    return handleFetch(request, env, Date.now());
  },
  async scheduled(_controller: unknown, env: Env, _ctx?: unknown): Promise<void> {
    await runScheduled(env, Date.now());
  },
};
