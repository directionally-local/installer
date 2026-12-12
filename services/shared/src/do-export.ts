/**
 * Whole-Durable-Object table export and import for the nightly backup (ENG-574).
 *
 * The backup reads every table the object has, not a hand-picked list: a backup with holes is
 * not a backup. Table names come from the object's own `sqlite_master`, never from user input,
 * and are quoted before they go into a query. No BLOB columns exist in these services; if one
 * is added later, its bytes survive the round trip as a `Uint8Array` and `JSON.stringify` writes
 * it as an object of byte keys — the encrypt/decrypt and restore paths accept that shape.
 *
 * workerd keeps its own `_cf_METADATA` table on every Durable Object and the SQL authorizer
 * rejects app reads on `_cf_` names, so both queries skip those tables (and `sqlite_*`).
 */

import type { SqlStorage } from "cloudflare:workers";

/** `{ "<table>": [rows] }`, every table in the object. */
export type TableDump = Record<string, unknown[]>;

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** Every table's rows, in `sqlite_master` order. Read-only. */
export function exportTables(sql: SqlStorage): TableDump {
  const tables = sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) != '_cf_' ORDER BY name")
    .toArray()
    .map((row) => row.name);
  const dump: TableDump = {};
  for (const table of tables) {
    dump[table] = sql.exec<Record<string, unknown>>(`SELECT * FROM ${quote(table)}`).toArray().map((row) => ({ ...row }));
  }
  return dump;
}

/**
 * Replaces the object's contents with `dump`: every table the object has and the dump covers is
 * deleted, then its rows inserted, all in one transaction when the caller passes the object's
 * `transactionSync` (Cloudflare has it on `ctx.storage`, not on the SQL handle). Tables the dump
 * does not cover (a newer schema than the backup's) are left alone. Only columns that exist in
 * the current table are written, so a restore from an older schema works.
 *
 * This is the restore path, not the export path: it is only reachable through `/__restore`,
 * which exists only when `RESTORE_TOKEN` is set.
 */
export function importTables(sql: SqlStorage, dump: TableDump, runTransaction?: <T>(callback: () => T) => T): { tables: number; rows: number } {
  let tables = 0;
  let rows = 0;
  const body = (): void => {
    const existing = new Set(
      sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) != '_cf_'")
        .toArray()
        .map((row) => row.name),
    );
    for (const [table, entries] of Object.entries(dump)) {
      if (!existing.has(table)) continue;
      // A dump's empty table still clears the current one, so a restore is exact.
      sql.exec(`DELETE FROM ${quote(table)}`);
      tables++;
      if (!Array.isArray(entries) || entries.length === 0) continue;
      const columns = new Set(
        sql
          .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table.replace(/'/g, "''")}')`)
          .toArray()
          .map((row) => row.name),
      );
      for (const entry of entries) {
        const row = (entry ?? {}) as Record<string, unknown>;
        const names = Object.keys(row).filter((name) => columns.has(name));
        if (names.length === 0) continue;
        const placeholders = names.map(() => "?").join(", ");
        const values = names.map((name) => (row[name] === undefined ? null : row[name]));
        sql.exec(`INSERT INTO ${quote(table)} (${names.map(quote).join(", ")}) VALUES (${placeholders})`, ...values);
        rows++;
      }
    }
  };
  if (runTransaction) runTransaction(body);
  else body();
  return { tables, rows };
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
 * constant memory. The nightly backup puller (`scripts/backup-pull.py` on dl-test) pulls this
 * response, encrypts it with `scripts/backup-crypto.mjs` and uploads the result.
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
