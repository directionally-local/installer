/**
 * ENG-574: the name service's export endpoint (`POST /admin/export/durable-objects`), which the
 * dl-test puller reads every night. The format is `services/shared/src/backup-export.ts`; the
 * encryption and the S3 upload happen on dl-test, never here.
 *
 * Exported: every index shard (`INDEX_OBJECT`, 16 of them), every name (`NAME_OBJECT`) and the
 * last 90 days of the audit log (`AUDIT`, one object per day). Excluded on purpose:
 * `RateLimiterObject` holds nonces and rate-limit buckets, which are throwaway and not user data.
 *
 * Read-only: one SELECT per table per object, no writes and no serving-path changes.
 */

import type { DurableObjectNamespace } from "cloudflare:workers";
import { exportFailed, exportPage, exportRefusal, exportToken, parseExportCursor, type ExportItem, type ExportPlan } from "../../shared/src/backup-export.js";
import { sgtDate } from "../../shared/src/backup-codec.js";
import type { TableDump } from "../../shared/src/do-export.js";
import { json } from "../../shared/src/problem.js";
import type { AuditObject } from "./audit-object.js";
import type { IndexObject } from "./index-object.js";
import type { NameObject } from "./name-object.js";

export interface NameExportEnv extends Record<string, unknown> {
  NAME_OBJECT: DurableObjectNamespace<NameObject>;
  INDEX_OBJECT: DurableObjectNamespace<IndexObject>;
  AUDIT: DurableObjectNamespace<AuditObject>;
  /** ENG-574: the bearer token the dl-test puller sends. A Worker secret; never logged. */
  DL_EXPORT_TOKEN?: string;
}

/**
 * The document `/__restore` takes for this service. The puller's file is NDJSON, not this; the
 * restore tool reassembles the document from the object lines before posting it.
 */
export interface NameBackupDocument {
  version: 1;
  service: "name";
  exportedAt: string;
  sgtDate: string;
  counts: { names: number };
  /** Keyed by `index-<n>`. */
  index: Record<string, TableDump>;
  /** Keyed by the name. */
  names: Record<string, TableDump>;
  /** Keyed by `YYYY-MM-DD`: that day's audit table. */
  audit: Record<string, TableDump>;
}

export const INDEX_SHARDS = 16;
export const AUDIT_DAYS = 90;

export async function exportName(request: Request, env: NameExportEnv, url: URL, now: number): Promise<Response> {
  const refused = exportRefusal(request, exportToken(env));
  if (refused) return refused;
  const cursor = parseExportCursor(url.searchParams.get("cursor"));
  if (cursor === null) return json({ error: "invalid_cursor" }, 400);

  // Every name comes from the index shards (16 by shardOf), paginated 200 at a time.
  const names = new Set<string>();
  try {
    for (let shard = 0; shard < INDEX_SHARDS; shard++) {
      const object = env.INDEX_OBJECT.getByName(`index-${shard}`);
      let next: string | undefined;
      for (;;) {
        const page = await object.list(next, 200);
        for (const entry of page.entries) names.add(entry.name);
        if (!page.cursor) break;
        next = page.cursor;
      }
    }
  } catch {
    return exportFailed("enumerate");
  }

  const namesList = [...names];
  // Audit days by date arithmetic from the run's UTC day (audit-<YYYY-MM-DD> is UTC-keyed).
  const days = Array.from({ length: AUDIT_DAYS }, (_, daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10));

  const items: ExportItem[] = [
    ...Array.from({ length: INDEX_SHARDS }, (_, shard): ExportItem => {
      const name = `index-${shard}`;
      return { kind: "index", name, load: async () => (await env.INDEX_OBJECT.getByName(name).exportData()).tables };
    }),
    ...namesList.map((name): ExportItem => ({ kind: "name", name, load: async () => (await env.NAME_OBJECT.getByName(name).exportData()).tables })),
    ...days.map((day): ExportItem => ({ kind: "audit", name: day, load: async () => (await env.AUDIT.getByName(`audit-${day}`).exportData()).tables })),
  ];

  const plan: ExportPlan = {
    service: "name",
    exportedAt: new Date(now).toISOString(),
    sgtDate: sgtDate(now),
    counts: { index: INDEX_SHARDS, name: namesList.length, audit: days.length },
    excluded: [{ class: "RateLimiterObject", reason: "nonces and rate-limit buckets, not user data" }],
    items,
  };
  return exportPage(plan, cursor ?? 0);
}
