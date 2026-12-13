/**
 * Whole-Durable-Object table export for the nightly backup (ENG-574).
 *
 * The backup reads every table the object has, not a hand-picked list: a backup with holes is
 * not a backup. Table names come from the object's own `sqlite_master`, never from user input,
 * and are quoted before they go into a query.
 *
 * workerd keeps its own `_cf_METADATA` table on every Durable Object and the SQL authorizer
 * rejects app reads on `_cf_` names, so the query skips those tables (and `sqlite_*`).
 */

import type { SqlStorage } from "cloudflare:workers";

/** `{ "<table>": [rows] }`, every table in the object. */
export type TableDump = Record<string, unknown[]>;

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** Tables that are raw telemetry, pruned by the raw-log retention: never in a user-data backup. */
export const RAW_TELEMETRY_TABLES = ["requests", "upstream_timings", "events"] as const;

/** Whether a table is raw telemetry (the three above and every `host_*` counter). */
export function isRawTelemetryTable(name: string): boolean {
  return (RAW_TELEMETRY_TABLES as readonly string[]).includes(name) || name.startsWith("host_");
}

/** The object's own table names, in `sqlite_master` order, minus `sqlite_*`, `_cf_*` and `exclude`. */
export function tableNames(sql: SqlStorage, exclude: readonly string[] = []): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) != '_cf_' ORDER BY name")
    .toArray()
    .map((row) => row.name)
    .filter((name) => !exclude.includes(name));
}

/** One table's rows, read-only, with its name quoted. */
export function exportTable(sql: SqlStorage, table: string): unknown[] {
  return sql.exec<Record<string, unknown>>(`SELECT * FROM ${quote(table)}`).toArray().map((row) => ({ ...row }));
}

/** Every table's rows, in `sqlite_master` order (minus `exclude`). Read-only. */
export function exportTables(sql: SqlStorage, exclude: readonly string[] = []): TableDump {
  const dump: TableDump = {};
  for (const table of tableNames(sql, exclude)) dump[table] = exportTable(sql, table);
  return dump;
}

/** The first line of a streamed export: what it is, when it ran, and what it deliberately left out. */
export interface ExportHeader {
  type: "header";
  version: 2;
  service: "free" | "name";
  exportedAt: string;
  sgtDate: string;
  counts: Record<string, number>;
  excluded: Array<{ class: string; reason: string }>;
  indexGaps?: string[];
}

/** One Durable Object in a streamed export. */
export interface ExportObject {
  type: "object";
  kind: string;
  name: string;
  tables: TableDump;
}

/**
 * Streams a whole-service export as gzipped NDJSON: the first line is the header, then one line
 * per Durable Object `{ type: 'object', kind, name, tables }`. `kind` is
 * `directory | account | auth | status` for `services/free` and `index | name | audit` for
 * `services/name`. The header's `excluded` lists the classes deliberately skipped (and why).
 *
 * Nothing is buffered: each `pull()` writes exactly one line, so a large service streams in
 * constant memory. The nightly puller on the backup host pulls this response, encrypts it
 * and uploads the result.
 */
export function exportResponse(header: ExportHeader, objects: () => AsyncGenerator<ExportObject>): Response {
  const iterator = objects();
  const encoder = new TextEncoder();
  let wroteHeader = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!wroteHeader) {
        wroteHeader = true;
        controller.enqueue(encoder.encode(`${JSON.stringify(header)}\n`));
        return;
      }
      const next = await iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
  // The DOM types give CompressionStream a BufferSource writable; the bytes in and out are the
  // same Uint8Array either way, so the pair is narrowed to the stream's chunk type.
  const compressed = stream.pipeThrough(
    new CompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>,
  );
  return new Response(compressed, {
    status: 200,
    headers: { "content-type": "application/gzip", "cache-control": "no-store" },
  });
}
