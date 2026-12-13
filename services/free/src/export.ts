import type { Ctx } from "./app.js";
import { accountObjectName } from "./accounts.js";
import { sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import { sgtDate } from "../../shared/src/backup-codec.js";
import { exportResponse, type ExportHeader, type ExportObject } from "../../shared/src/do-export.js";
import { json } from "../../shared/src/problem.js";

/**
 * The free service's export endpoint (ENG-574): `POST /admin/export/durable-objects` streams
 * every Durable Object's tables as gzipped NDJSON, one line per object, so the nightly backup
 * puller can seal and upload it. Nothing is buffered: the response streams as it reads.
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

  return exportResponse(exportHeader, async function* (): AsyncGenerator<ExportObject> {
    // The Directory one table per call: no single table can sink the whole object's export, and
    // the raw telemetry is never read (its tables are listed in the header's `excluded`).
    const directoryTables: Record<string, unknown[]> = {};
    for (const table of await directory.exportTableNames()) {
      directoryTables[table] = (await directory.exportTableData(table)).rows;
    }
    yield { type: "object", kind: "directory", name: "directory", tables: directoryTables };
    for (const id of ids) {
      const name = accountObjectName(id);
      yield { type: "object", kind: "account", name, tables: (await c.env.ACCOUNT.getByName(name).exportData()).tables };
    }
    yield { type: "object", kind: "auth", name: "auth", tables: (await c.env.AUTH.getByName("auth").exportData()).tables };
    yield { type: "object", kind: "status", name: "status", tables: (await c.env.STATUS.getByName("status").exportData()).tables };
  });
}

/** A refusal: `{error}` as JSON, never cached. */
function refusal(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json({ error: code }, status, headers);
}
