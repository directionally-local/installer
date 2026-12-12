import { sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import { sgtDate } from "../../shared/src/backup-codec.js";
import { exportResponse, type ExportHeader, type ExportObject } from "../../shared/src/do-export.js";
import { json, problem } from "../../shared/src/problem.js";
import type { Env } from "./index.js";
import { AUDIT_DAYS_INSTANCE, INDEX_GAPS_INSTANCE } from "./index-object.js";

/**
 * The name service's export endpoint (ENG-574): `POST /admin/export/durable-objects` streams
 * every Durable Object's tables as gzipped NDJSON, one line per object, so the nightly backup
 * puller can encrypt and upload it. Nothing is buffered: the response streams as it reads.
 * Audit days are the day index plus the last 90 calendar days, so days written before the
 * index existed are not missed.
 *
 * The route is bearer-token only (`DL_EXPORT_TOKEN`, a Worker secret) and fails closed when the
 * secret is unset. `RateLimiterObject` is excluded on purpose: it holds nonces and rate-limit
 * buckets, which are throwaway and not user data.
 */

export const EXPORT_PATH = "/admin/export/durable-objects";
/** Five exports a minute, 300 an hour, per client IP. */
export const EXPORT_RATE_LIMIT = { capacity: 5, perHour: 300 };
/** The index is sharded by `shardOf` into this many objects, `index-0` … `index-15`. */
export const INDEX_SHARDS = 16;
/** Calendar days of audit always exported, on top of whatever the day index lists. */
export const AUDIT_DAYS = 90;

const PAGE_SIZE = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function exportDurableObjects(request: Request, env: Env, ip: string, now: number): Promise<Response> {
  const token = env.DL_EXPORT_TOKEN;
  if (typeof token !== "string" || token.length === 0) return refusal(401, "unauthorized", { "www-authenticate": "Bearer" });
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !timingSafeEqual(match[1]!, token)) return refusal(401, "unauthorized", { "www-authenticate": "Bearer" });
  if (request.method !== "POST") return refusal(405, "method_not_allowed", { allow: "POST" });

  const key = "export:ip:h" + (await sha256Hex(ip)).slice(0, 32);
  const outcome = await env.RATE_LIMITER.getByName(key).spend(key, EXPORT_RATE_LIMIT, 1, now);
  if (!outcome.allowed) return refusal(429, "rate_limited", { "retry-after": String(outcome.retryAfterSeconds) });

  // Every name comes from the index shards, paginated 200 at a time.
  const names = new Set<string>();
  try {
    for (let shard = 0; shard < INDEX_SHARDS; shard++) {
      const object = env.INDEX_OBJECT.getByName(`index-${shard}`);
      let cursor: string | undefined;
      for (;;) {
        const page = await object.list(cursor, PAGE_SIZE);
        for (const entry of page.entries) names.add(entry.name);
        if (!page.cursor) break;
        cursor = page.cursor;
      }
    }
  } catch {
    return problem(500, "enumerate_failed", "Export failed", "Could not read the index shards.");
  }

  // Names whose shard update failed are still exported: the name object is the source of truth.
  let gaps: string[] = [];
  try {
    gaps = (await env.INDEX_OBJECT.getByName(INDEX_GAPS_INSTANCE).listGaps()).filter((name) => !names.has(name));
  } catch {
    gaps = [];
  }
  let days: string[] = [];
  try {
    days = await env.INDEX_OBJECT.getByName(AUDIT_DAYS_INSTANCE).listDays();
  } catch {
    days = [];
  }
  // The audit-days index only learns a day when something is appended to it after this deploy.
  // Cover the last 90 calendar days as well, so days written before the index existed are not
  // missed. An empty day is still a real (empty) audit table, not a hole in the backup.
  {
    const seen = new Set(days);
    for (let offset = 0; offset < AUDIT_DAYS; offset++) seen.add(new Date(now - offset * DAY_MS).toISOString().slice(0, 10));
    days = [...seen].sort();
  }

  const allNames = [...names, ...gaps];
  const exportHeader: ExportHeader = {
    type: "header",
    version: 2,
    service: "name",
    exportedAt: new Date(now).toISOString(),
    sgtDate: sgtDate(now),
    counts: {
      names: allNames.length,
      index: INDEX_SHARDS,
      audit: days.length,
      objects: INDEX_SHARDS + allNames.length + days.length,
    },
    excluded: [{ class: "RateLimiterObject", reason: "nonces and rate-limit buckets; no user data" }],
    ...(gaps.length > 0 ? { indexGaps: gaps } : {}),
  };

  return exportResponse(exportHeader, async function* (): AsyncGenerator<ExportObject> {
    for (let shard = 0; shard < INDEX_SHARDS; shard++) {
      const name = `index-${shard}`;
      yield { type: "object", kind: "index", name, tables: (await env.INDEX_OBJECT.getByName(name).exportData()).tables };
    }
    for (const name of allNames) {
      yield { type: "object", kind: "name", name, tables: (await env.NAME_OBJECT.getByName(name).exportData()).tables };
    }
    for (const day of days) {
      const name = `audit-${day}`;
      yield { type: "object", kind: "audit", name, tables: (await env.AUDIT.getByName(name).exportData()).tables };
    }
  });
}

/** A refusal: `{error}` as JSON, never cached. */
function refusal(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json({ error: code }, status, headers);
}
