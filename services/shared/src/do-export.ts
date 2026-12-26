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
export const RAW_TELEMETRY_TABLES = ["requests", "upstream_timings", "events", "provider_attempts"] as const;

/** Whether a table is raw telemetry (the four above and every `host_*` counter). */
export function isRawTelemetryTable(name: string): boolean {
  return (RAW_TELEMETRY_TABLES as readonly string[]).includes(name) || name.startsWith("host_");
}

/** Derived caches rebuilt from the source tables: never in a user-data backup. supplier_cost_daily (ENG-1148) is an admin financial rollup rather than a cache; it is kept out of the user-data backup for the same reason (content-free, rebuilt from the raw log on prune). */
export const DERIVED_CACHE_TABLES = ["dashboard_csv_cache", "supplier_cost_daily"] as const;

/** Whether a table is a derived cache (rebuilt by the 10-minute tick). */
export function isDerivedCacheTable(name: string): boolean {
  return (DERIVED_CACHE_TABLES as readonly string[]).includes(name);
}

/** Whether a table stays out of the user-data export (raw telemetry or a derived cache). */
export function isExcludedFromExport(name: string): boolean {
  return isRawTelemetryTable(name) || isDerivedCacheTable(name);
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

export const EXPORT_PAGE_ROWS = 1000;
export const EXPORT_PAGE_BYTES = 2 * 1024 * 1024;

export interface ExportPageLimits {
  maxRows?: number;
  maxBytes?: number;
}

/** Cursor for one table page: rowid for ordinary tables, primary key values for WITHOUT ROWID tables. */
export type ExportCursor = { rowid: number } | { pk: unknown[] };

export interface ExportPage {
  rows: unknown[];
  next: ExportCursor | null;
  bytes: number;
}

const textEncoder = new TextEncoder();

function rowBytes(row: unknown): number {
  return textEncoder.encode(JSON.stringify(row)).length + 1;
}

function pageLimits(limits: ExportPageLimits | undefined): { maxRows: number; maxBytes: number } {
  return {
    maxRows: Math.max(1, Math.floor(limits?.maxRows ?? EXPORT_PAGE_ROWS)),
    maxBytes: Math.max(1, Math.floor(limits?.maxBytes ?? EXPORT_PAGE_BYTES)),
  };
}

function tableColumns(sql: SqlStorage, table: string): Array<{ name: string; pk: number }> {
  const escaped = table.replace(/'/g, "''");
  return sql
    .exec<{ name: string; pk: number }>(`SELECT name, pk FROM pragma_table_info('${escaped}') ORDER BY cid`)
    .toArray()
    .map((row) => ({ name: row.name, pk: row.pk }));
}

function isWithoutRowid(sql: SqlStorage, table: string): boolean {
  const row = sql
    .exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", table)
    .toArray()[0];
  return /WITHOUT\s+ROWID/i.test(row?.sql ?? "");
}

function isRowidCursor(cursor: ExportCursor): cursor is { rowid: number } {
  return (
    typeof cursor === "object" &&
    cursor !== null &&
    "rowid" in cursor &&
    typeof (cursor as { rowid?: unknown }).rowid === "number" &&
    !("pk" in cursor)
  );
}

function isPkCursor(cursor: ExportCursor, length: number): cursor is { pk: unknown[] } {
  return (
    typeof cursor === "object" &&
    cursor !== null &&
    "pk" in cursor &&
    Array.isArray((cursor as { pk?: unknown }).pk) &&
    (cursor as { pk: unknown[] }).pk.length === length &&
    !("rowid" in cursor)
  );
}

/** One page of a table's rows, read-only, with keyset paging. */
export function exportTablePage(
  sql: SqlStorage,
  table: string,
  cursor?: ExportCursor | null,
  limits?: ExportPageLimits,
): ExportPage {
  const { maxRows, maxBytes } = pageLimits(limits);
  const columns = tableColumns(sql, table);
  const withoutRowid = isWithoutRowid(sql, table);

  if (withoutRowid) {
    const pkColumns = columns
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    if (pkColumns.length === 0) {
      if (cursor != null) throw new Error("bad_export_cursor");
      const rows = exportTable(sql, table);
      let bytes = 0;
      for (const row of rows) bytes += rowBytes(row);
      return { rows, next: null, bytes };
    }
    if (cursor != null && !isPkCursor(cursor, pkColumns.length)) {
      throw new Error("bad_export_cursor");
    }
    const quotedColumns = columns.map((column) => quote(column.name)).join(", ");
    const orderBy = pkColumns.map((name) => quote(name)).join(", ");
    let where = "";
    const bindings: unknown[] = [];
    if (cursor != null) {
      const pk = (cursor as { pk: unknown[] }).pk;
      if (pkColumns.length === 1) {
        where = ` WHERE ${quote(pkColumns[0]!)} > ?`;
      } else {
        where = ` WHERE (${pkColumns.map((name) => quote(name)).join(", ")}) > (${pkColumns.map(() => "?").join(", ")})`;
      }
      bindings.push(...pk);
    }
    bindings.push(maxRows + 1);
    const fetched = sql
      .exec<Record<string, unknown>>(
        `SELECT ${quotedColumns} FROM ${quote(table)}${where} ORDER BY ${orderBy} LIMIT ?`,
        ...bindings,
      )
      .toArray()
      .map((row) => ({ ...row }));
    const rows: unknown[] = [];
    let bytes = 0;
    let hasMore = false;
    for (const row of fetched) {
      const size = rowBytes(row);
      if (rows.length > 0 && (rows.length >= maxRows || bytes + size > maxBytes)) {
        hasMore = true;
        break;
      }
      rows.push(row);
      bytes += size;
    }
    let next: ExportCursor | null = null;
    if (hasMore) {
      const last = rows[rows.length - 1] as Record<string, unknown>;
      next = { pk: pkColumns.map((name) => last[name]) };
    }
    return { rows, next, bytes };
  }

  if (cursor != null && !isRowidCursor(cursor)) {
    throw new Error("bad_export_cursor");
  }
  const columnNames = columns.map((column) => column.name);
  let alias = "__export_rowid";
  while (columnNames.includes(alias)) alias += "_";
  const quotedColumns = columnNames.map((name) => quote(name)).join(", ");
  const selectColumns = quotedColumns.length > 0 ? `rowid AS ${quote(alias)}, ${quotedColumns}` : `rowid AS ${quote(alias)}`;
  const where = cursor != null ? " WHERE rowid > ?" : "";
  const bindings: unknown[] = cursor != null ? [(cursor as { rowid: number }).rowid, maxRows + 1] : [maxRows + 1];
  const fetched = sql
    .exec<Record<string, unknown>>(
      `SELECT ${selectColumns} FROM ${quote(table)}${where} ORDER BY rowid LIMIT ?`,
      ...bindings,
    )
    .toArray();
  const rows: unknown[] = [];
  let bytes = 0;
  let hasMore = false;
  let lastRowid: number | null = null;
  for (const raw of fetched) {
    const rowid = raw[alias] as number;
    const row: Record<string, unknown> = { ...raw };
    delete row[alias];
    const size = rowBytes(row);
    if (rows.length > 0 && (rows.length >= maxRows || bytes + size > maxBytes)) {
      hasMore = true;
      break;
    }
    rows.push(row);
    bytes += size;
    lastRowid = rowid;
  }
  const next: ExportCursor | null = hasMore && lastRowid !== null ? { rowid: lastRowid } : null;
  return { rows, next, bytes };
}

export type ExportChunkCursor = { table: string; cursor: ExportCursor | null };

export interface ExportChunkEntry {
  table: string;
  rows: unknown[];
}

export interface ExportChunk {
  tables: string[];
  entries: ExportChunkEntry[];
  next: ExportChunkCursor | null;
}

/** A chunk of a multi-table export, walking tables in order with per-table keyset cursors. */
export function buildExportChunk(
  sql: SqlStorage,
  tables: readonly string[],
  cursor?: ExportChunkCursor | null,
  limits?: ExportPageLimits,
): ExportChunk {
  const { maxRows, maxBytes } = pageLimits(limits);
  let tableIndex: number;
  let tableCursor: ExportCursor | null;
  if (cursor == null) {
    tableIndex = 0;
    tableCursor = null;
  } else {
    tableIndex = tables.indexOf(cursor.table);
    if (tableIndex === -1) throw new Error("table_not_exportable");
    tableCursor = cursor.cursor;
  }

  const entries: ExportChunkEntry[] = [];
  let totalRows = 0;
  let bytes = 0;
  let next: ExportChunkCursor | null = null;

  while (tableIndex < tables.length) {
    if (entries.length > 0 && (totalRows >= maxRows || bytes >= maxBytes)) {
      next = { table: tables[tableIndex]!, cursor: tableCursor };
      break;
    }
    const table = tables[tableIndex]!;
    const page = exportTablePage(sql, table, tableCursor, {
      maxRows: Math.max(1, maxRows - totalRows),
      maxBytes: Math.max(1, maxBytes - bytes),
    });
    entries.push({ table, rows: page.rows });
    totalRows += page.rows.length;
    bytes += page.bytes;
    if (page.next !== null) {
      next = { table, cursor: page.next };
      break;
    }
    tableIndex++;
    tableCursor = null;
  }

  return { tables: [...tables], entries, next };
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
export function exportResponse(header: ExportHeader, objects: () => AsyncGenerator<ExportObject | string>): Response {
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
      if (typeof next.value === "string") {
        controller.enqueue(encoder.encode(next.value));
      } else {
        controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
      }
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
