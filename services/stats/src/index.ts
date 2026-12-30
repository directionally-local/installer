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

/** What the feed Worker needs from a /stats.json body: its timestamp and how much it skipped. */
interface FeedSummary {
  generatedAt?: string;
  /** Length of a top-level `reportsOffSkipped` array; 0 when absent or not an array. */
  reportsOffSkipped: number;
}

function summarizeJson(value: string): FeedSummary {
  const summary: FeedSummary = { reportsOffSkipped: 0 };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const generatedAt = record.generatedAt;
      if (typeof generatedAt === "string") summary.generatedAt = generatedAt;
      const skipped = record.reportsOffSkipped;
      if (Array.isArray(skipped)) summary.reportsOffSkipped = skipped.length;
    }
  } catch {
    /* invalid JSON has no generatedAt and no skipped reads */
  }
  return summary;
}

/**
 * The 503 for a feed that must not be served. `partial` marks a snapshot the job published
 * with heavy reads skipped (ENG-1180): fresh `generatedAt`, but `usage` and friends are null.
 */
function staleResponse(raw: string | undefined, partial = false): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-feed-stale": "1",
  };
  if (partial) headers["x-feed-partial"] = "1";
  if (raw !== undefined) headers["x-generated-at"] = raw;
  return new Response(JSON.stringify({ error: "stale" }), { status: 503, headers });
}

async function getArtifact(env: Env, artifact: Artifact, path: string, now: number): Promise<Response> {
  const { value, metadata } = await env.STATS_KV.getWithMetadata(artifact.base);
  if (value == null || value === "") {
    return jsonResponse({ error: "no-feed" }, 503, { "cache-control": "no-store" });
  }
  // Only /stats.json carries reportsOffSkipped; /stats.md and /stats/users.csv are served as-is.
  const summary = path === "/stats.json" ? summarizeJson(value) : undefined;
  let raw: string | undefined;
  const metaGeneratedAt = metadata?.generatedAt;
  if (typeof metaGeneratedAt === "string") raw = metaGeneratedAt;
  else if (summary !== undefined) raw = summary.generatedAt;

  const partial = summary !== undefined && summary.reportsOffSkipped > 0;
  const parsedMs = raw === undefined ? NaN : Date.parse(raw);
  if (raw === undefined || Number.isNaN(parsedMs)) return staleResponse(raw, partial);
  if (now - parsedMs > MAX_AGE_MS) return staleResponse(raw, partial);
  // A partial snapshot is never served, however fresh: agents would quote null usage as real data.
  if (partial) return staleResponse(raw, true);

  return new Response(value, {
    status: 200,
    headers: {
      "content-type": artifact.contentType,
      "cache-control": "no-store",
      "x-generated-at": raw,
    },
  });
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
    const summary = summarizeJson(value);
    let raw: string | undefined;
    const metaGeneratedAt = metadata?.generatedAt;
    if (typeof metaGeneratedAt === "string") raw = metaGeneratedAt;
    else raw = summary.generatedAt;
    if (raw === undefined) return await maybeAlert(env, "stats feed has no valid generatedAt", now);
    const parsedMs = Date.parse(raw);
    if (Number.isNaN(parsedMs)) return await maybeAlert(env, "stats feed has no valid generatedAt", now);
    const age = now - parsedMs;
    if (age > MAX_AGE_MS) {
      const hours = (age / 3600000).toFixed(1);
      return await maybeAlert(env, `stats feed stale: generatedAt ${raw} (${hours}h old)`, now);
    }
    // Fresh but partial (ENG-1180): the feed is 503 for readers, so alert on it like staleness.
    if (summary.reportsOffSkipped > 0) {
      return await maybeAlert(
        env,
        `stats feed partial: generatedAt ${raw} (reportsOffSkipped: ${summary.reportsOffSkipped} reads skipped)`,
        now,
      );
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
