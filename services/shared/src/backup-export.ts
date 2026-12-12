/**
 * The export endpoint both services serve to the dl-test backup puller (ENG-574, layer 3 of
 * ENG-565). Nothing in the Workers touches S3: a systemd timer on dl-test pulls this endpoint,
 * encrypts the bytes with the DLBK1 codec (`backup-codec.ts`) and uploads the result.
 *
 * Wire format: a *gzipped* JSON stream (NDJSON), one line per Durable Object, flushed as it is
 * produced so nothing is ever held in memory:
 *
 *   1. one header line   {"type":"header","version":1,"service":…,"exportedAt":…,"sgtDate":…,
 *                         "counts":{"<kind>":n,…,"objects":N},
 *                         "excluded":[{"class":…,"reason":…}],
 *                         "indexGaps":[…]?}
 *                         — `counts` is exact and known before the first object line;
 *                         `excluded` says what the service deliberately leaves out, and
 *                         `indexGaps` (name service) lists names its index could not confirm
 *   2. object lines      {"type":"object","kind":…,"name":…,"tables":{ "<table>": [rows] }}
 *
 * There is no footer and no cursor. Truncation is caught by gzip itself: an interrupted stream is
 * an incomplete member and fails to decompress, so the puller's "decompresses, every line parses,
 * the object lines match the header's counts" check is enough.
 *
 * The body is `application/gzip` with NO `Content-Encoding`, so clients receive the gzip bytes
 * rather than having them transparently decompressed and must not compress again.
 */

import { timingSafeEqual } from "./auth.js";
import { json } from "./problem.js";
import type { TableDump } from "./do-export.js";

/** The path on both services. */
export const EXPORT_PATH = "/admin/export/durable-objects";
export const EXPORT_VERSION = 1;

export interface ExportHeaderLine {
  type: "header";
  version: typeof EXPORT_VERSION;
  service: "free" | "name";
  exportedAt: string;
  sgtDate: string;
  /** One key per object kind, plus `objects`. */
  counts: Record<string, number>;
  /** Classes the service deliberately does not export, and why. */
  excluded: Array<{ class: string; reason: string }>;
  /** Name service: names the index could not confirm. Exported, not dropped. */
  indexGaps?: string[];
}

export interface ExportObjectLine {
  type: "object";
  kind: string;
  name: string;
  tables: TableDump;
}

/** One Durable Object to export. `load` runs only when the stream reaches it. */
export interface ExportItem {
  kind: string;
  name: string;
  load: () => Promise<TableDump>;
}

export interface ExportPlan {
  service: "free" | "name";
  exportedAt: string;
  sgtDate: string;
  /** Count per kind; `objects` is added from `items.length`. */
  counts: Record<string, number>;
  excluded: Array<{ class: string; reason: string }>;
  indexGaps?: string[];
  items: readonly ExportItem[];
}

/** `DL_EXPORT_TOKEN`, read from the Worker env. Never logged. */
export function exportToken(env: Record<string, unknown>): string | undefined {
  const value = env.DL_EXPORT_TOKEN;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The refusal for a request that may not export, or `undefined` when it may. Without
 * `DL_EXPORT_TOKEN` the route does not exist (404), so a Worker deployed before the secret is set
 * cannot be pulled blind; anything else that is not the bearer is a 401.
 */
export function exportRefusal(request: Request, token: string | undefined): Response | undefined {
  if (!token) return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !timingSafeEqual(match[1]!, token)) return json({ error: "unauthorized" }, 401);
  return undefined;
}

/** A non-2xx answer with no bytes of export sent: the puller treats the night as failed. */
export function exportFailed(stage: string): Response {
  return json({ error: "export_failed", reason: stage }, 503);
}

/**
 * The gzipped NDJSON response: the header, then one line per item, one Durable Object export at a
 * time. A read that throws after the stream starts leaves an incomplete gzip member, which is the
 * puller's failure signal.
 */
export function exportResponse(plan: ExportPlan): Response {
  const encoder = new TextEncoder();
  const header: ExportHeaderLine = {
    type: "header",
    version: EXPORT_VERSION,
    service: plan.service,
    exportedAt: plan.exportedAt,
    sgtDate: plan.sgtDate,
    counts: { ...plan.counts, objects: plan.items.length },
    excluded: plan.excluded,
    ...(plan.indexGaps && plan.indexGaps.length > 0 ? { indexGaps: plan.indexGaps } : {}),
  };

  let wroteHeader = false;
  let position = 0;
  const plain = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!wroteHeader) {
          wroteHeader = true;
          controller.enqueue(encoder.encode(`${JSON.stringify(header)}\n`));
          return;
        }
        const item = plan.items[position++];
        if (!item) {
          controller.close();
          return;
        }
        const tables = await item.load();
        controller.enqueue(encoder.encode(`${JSON.stringify({ type: "object", kind: item.kind, name: item.name, tables } satisfies ExportObjectLine)}\n`));
      } catch (error) {
        console.error("export: stream failed", error instanceof Error ? error.name : "error");
        controller.error(error);
      }
    },
  });

  const compressed = (plain as ReadableStream<BufferSource>).pipeThrough(new CompressionStream("gzip"));
  return new Response(compressed, {
    headers: { "content-type": "application/gzip", "cache-control": "no-store" },
  });
}
