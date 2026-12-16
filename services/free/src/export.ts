import type { Ctx } from "./app.js";
import { accountObjectName } from "./accounts.js";
import { sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import { sgtDate } from "../../shared/src/backup-codec.js";
import { exportResponse, type ExportChunk, type ExportChunkCursor, type ExportHeader, type ExportPageLimits } from "../../shared/src/do-export.js";
import { json } from "../../shared/src/problem.js";

/**
 * The free service's export endpoint (ENG-574, chunked by ENG-691): `POST /admin/export/durable-objects`
 * streams every Durable Object's tables as gzipped NDJSON, one line per object, so the nightly backup
 * puller can seal and upload it. Nothing is buffered: the response streams as it reads, and every
 * Durable Object RPC returns at most a bounded page (well under Cloudflare's 32 MiB RPC limit).
 *
 * The route is bearer-token only (`DL_EXPORT_TOKEN`, a Worker secret) and fails closed when the
 * secret is unset. `RateLimiterObject` is excluded on purpose: it holds throwaway token buckets
 * and nonces, never user data, and restoring stale buckets would only cause spurious rate limits.
 */

export const EXPORT_PATH = "/admin/export/durable-objects";
/** Five exports a minute, 300 an hour, per client IP. */
export const EXPORT_RATE_LIMIT = { capacity: 5, perHour: 300 };

export async function exportDurableObjects(c: Ctx): Promise<Response> {
  const token = c.env.DL_EXPORT_TOKEN;
  if (typeof token !== "string" || token.length === 0) return refusal(401, "unauthorized", { "www-authenticate": "Bearer" });
  const header = c.request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !timingSafeEqual(match[1]!, token)) return refusal(401, "unauthorized", { "www-authenticate": "Bearer" });
  if (c.request.method !== "POST") return refusal(405, "method_not_allowed", { allow: "POST" });

  const key = "export:ip:h" + (await sha256Hex(c.ipNet)).slice(0, 32);
  const outcome = await c.env.RATE_LIMITER.getByName(key).spend(key, EXPORT_RATE_LIMIT, 1, c.now());
  if (!outcome.allowed) return refusal(429, "rate_limited", { "retry-after": String(outcome.retryAfterSeconds) });

  const directory = c.env.DIRECTORY.getByName("directory");
  let ids: number[];
  try {
    ids = await directory.backupAccountIds();
  } catch {
    return refusal(500, "enumerate_failed");
  }

  // The raw telemetry tables are left out (pruned logs, not user data) and named in the header.
  const excludedTables = await directory.exportExcludedTables();
  const exportHeader: ExportHeader = {
    type: "header",
    version: 2,
    service: "free",
    exportedAt: new Date(c.now()).toISOString(),
    sgtDate: sgtDate(c.now()),
    counts: { people: ids.length, accounts: ids.length, objects: ids.length + 3 },
    excluded: [
      { class: "RateLimiterObject", reason: "transient rate-limit buckets and nonces; no user data" },
      ...excludedTables.map((table) => ({ class: `table:${table}`, reason: "raw telemetry, pruned at 35 days" })),
    ],
  };

  return exportResponse(exportHeader, async function* (): AsyncGenerator<string> {
    // Every object (and the Directory, whose raw telemetry stays out) streams table rows page by
    // page: no single RPC return and no single buffered string carries a whole big table.
    yield* streamExportObject("directory", "directory", directory);
    for (const id of ids) {
      const name = accountObjectName(id);
      yield* streamExportObject("account", name, c.env.ACCOUNT.getByName(name));
    }
    yield* streamExportObject("auth", "auth", c.env.AUTH.getByName("auth"));
    yield* streamExportObject("status", "status", c.env.STATUS.getByName("status"));
  });
}

/** A Durable Object that hands out its tables in bounded chunks (ENG-691). */
export interface ChunkedExportSource {
  exportChunk(cursor: ExportChunkCursor | null, limits: ExportPageLimits): Promise<ExportChunk>;
}

/**
 * Serializes one object as raw JSON fragments, in the exact shape `JSON.stringify({ type: "object",
 * kind, name, tables })` produced before: `{"type":"object","kind":…,"name":…,"tables":{…}}` plus a
 * trailing newline. Rows arrive chunk by chunk from `source.exportChunk`, so the Worker never holds
 * a whole table (or a whole big object line) in memory, and the wire format is unchanged.
 */
export async function* streamExportObject(kind: string, name: string, source: ChunkedExportSource, limits: ExportPageLimits = {}): AsyncGenerator<string> {
  yield `{"type":"object","kind":${JSON.stringify(kind)},"name":${JSON.stringify(name)},"tables":{`;
  let cursor: ExportChunkCursor | null = null;
  let currentTable: string | null = null;
  let rowsInTable = 0;
  let tablesOpened = 0;
  for (;;) {
    const chunk = await source.exportChunk(cursor, limits);
    for (const entry of chunk.entries) {
      if (entry.table !== currentTable) {
        if (currentTable !== null) yield "]";
        yield `${tablesOpened > 0 ? "," : ""}${JSON.stringify(entry.table)}:[`;
        tablesOpened++;
        currentTable = entry.table;
        rowsInTable = 0;
      }
      for (const row of entry.rows) {
        yield `${rowsInTable > 0 ? "," : ""}${JSON.stringify(row)}`;
        rowsInTable++;
      }
    }
    if (chunk.next === null) break;
    cursor = chunk.next;
  }
  if (currentTable !== null) yield "]";
  yield "}}\n";
}

/** A refusal: `{error}` as JSON, never cached. */
function refusal(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json({ error: code }, status, headers);
}
