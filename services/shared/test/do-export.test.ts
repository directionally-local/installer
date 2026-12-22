import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import {
  buildExportChunk,
  exportResponse,
  exportTablePage,
  exportTables,
  isDerivedCacheTable,
  isExcludedFromExport,
  isRawTelemetryTable,
  type ExportChunkCursor,
  type ExportCursor,
  type ExportHeader,
  type ExportObject,
} from "../src/do-export.js";

/** ENG-574: the Durable Object table dump, its _cf_ guard, and the streamed export response. */

/** A node:sqlite stand-in for `ctx.storage.sql`, as the services' own tests use. */
function fakeSql(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings.map((value) => (value === undefined ? null : value)) as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, rowsRead: rows.length };
    },
  };
}

describe("export exclusions", () => {
  it("classifies raw telemetry and derived caches as excluded, user data as kept", () => {
    assert.equal(isRawTelemetryTable("provider_attempts"), true);
    assert.equal(isDerivedCacheTable("dashboard_csv_cache"), true);
    for (const table of ["provider_attempts", "dashboard_csv_cache", "requests", "host_daily"]) {
      assert.equal(isExcludedFromExport(table), true, table);
    }
    for (const table of ["funnel_events", "people"]) {
      assert.equal(isExcludedFromExport(table), false, table);
    }
  });
});

describe("exportTables", () => {
  it("skips workerd's _cf_ tables and sqlite's own tables", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, login TEXT)");
    db.exec("CREATE TABLE _cf_METADATA (key TEXT, value TEXT)");
    db.exec("INSERT INTO people VALUES (1, 'alice')");
    db.exec("INSERT INTO _cf_METADATA VALUES ('internal', 'x')");

    const dump = exportTables(fakeSql(db) as never);
    assert.deepEqual(Object.keys(dump), ["people"]);
    assert.deepEqual(dump.people, [{ id: 1, login: "alice" }]);
  });
});

describe("exportResponse", () => {
  const header: ExportHeader = {
    type: "header",
    version: 2,
    service: "free",
    exportedAt: "2026-12-12T00:20:00.000Z",
    sgtDate: "2026-12-12",
    counts: { people: 2, objects: 2 },
    excluded: [{ class: "RateLimiterObject", reason: "transient rate-limit buckets and nonces; no user data" }],
  };

  it("is gzipped NDJSON: the header first, then one line per object", async () => {
    async function* objects(): AsyncGenerator<ExportObject> {
      yield { type: "object", kind: "directory", name: "directory", tables: { people: [] } };
      yield { type: "object", kind: "account", name: "gh:1", tables: { account: [{}] } };
    }

    const response = exportResponse(header, objects);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/gzip");
    assert.equal(response.headers.get("cache-control"), "no-store");

    const body = new Uint8Array(await response.arrayBuffer());
    assert.equal(body[0], 0x1f);
    assert.equal(body[1], 0x8b);
    const parsed = gunzipSync(Buffer.from(body))
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
    assert.deepEqual(parsed, [header, { type: "object", kind: "directory", name: "directory", tables: { people: [] } }, { type: "object", kind: "account", name: "gh:1", tables: { account: [{}] } }]);
  });

  it("streams in order without dropping lines", async () => {
    async function* objects(): AsyncGenerator<ExportObject> {
      for (let index = 0; index < 3; index++) yield { type: "object", kind: "account", name: `gh:${index}`, tables: {} };
    }
    const body = new Uint8Array(await exportResponse(header, objects).arrayBuffer());
    const lines = gunzipSync(Buffer.from(body)).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name?: string });
    assert.deepEqual(lines.slice(1).map((line) => line.name), ["gh:0", "gh:1", "gh:2"]);
  });

  it("accepts raw string fragments verbatim", async () => {
    const object: ExportObject = { type: "object", kind: "account", name: "gh:1", tables: { account: [{ id: 1 }] } };
    async function* asObject(): AsyncGenerator<ExportObject> {
      yield object;
    }
    const line = `${JSON.stringify(object)}\n`;
    async function* asFragments(): AsyncGenerator<ExportObject | string> {
      yield line.slice(0, 10);
      yield line.slice(10, 25);
      yield line.slice(25);
    }
    const expected = gunzipSync(Buffer.from(new Uint8Array(await exportResponse(header, asObject).arrayBuffer()))).toString("utf8");
    const actual = gunzipSync(Buffer.from(new Uint8Array(await exportResponse(header, asFragments).arrayBuffer()))).toString("utf8");
    assert.equal(actual, expected);
    assert.deepEqual(
      actual.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown),
      [header, object],
    );
  });
});

describe("exportTablePage", () => {
  it("pages a rowid table with maxRows 2 without loss or duplicates", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, login TEXT)");
    for (let index = 1; index <= 5; index++) db.prepare("INSERT INTO people VALUES (?, ?)").run(index, `user${index}`);
    const sql = fakeSql(db) as never;

    const seen: unknown[] = [];
    let cursor: ExportCursor | null = null;
    let pages = 0;
    while (true) {
      const page = exportTablePage(sql, "people", cursor, { maxRows: 2 });
      pages++;
      seen.push(...page.rows);
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.equal(pages, 3);
    assert.deepEqual(seen, [
      { id: 1, login: "user1" },
      { id: 2, login: "user2" },
      { id: 3, login: "user3" },
      { id: 4, login: "user4" },
      { id: 5, login: "user5" },
    ]);

    const first = exportTablePage(sql, "people", null, { maxRows: 2 });
    assert.deepEqual(first.next, { rowid: 2 });
    const second = exportTablePage(sql, "people", first.next, { maxRows: 2 });
    assert.deepEqual(second.rows, [{ id: 3, login: "user3" }, { id: 4, login: "user4" }]);
    assert.deepEqual(second.next, { rowid: 4 });
  });

  it("caps pages by bytes and returns an oversized row alone", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload TEXT)");
    db.exec("INSERT INTO blobs VALUES (1, 'a')");
    db.prepare("INSERT INTO blobs VALUES (2, ?)").run("x".repeat(500));
    db.exec("INSERT INTO blobs VALUES (3, 'b')");
    const sql = fakeSql(db) as never;

    const maxBytes = 20;
    const seen: unknown[] = [];
    let cursor: ExportCursor | null = null;
    let oversizedPages = 0;
    while (true) {
      const page = exportTablePage(sql, "blobs", cursor, { maxBytes });
      assert.equal(page.rows.length, 1);
      const row = page.rows[0] as { id: number; payload: string };
      if (row.id === 2) {
        oversizedPages++;
        assert.ok(page.bytes > maxBytes);
      }
      seen.push(...page.rows);
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.equal(oversizedPages, 1);
    assert.deepEqual(seen.map((row) => (row as { id: number }).id), [1, 2, 3]);
  });

  it("pages a WITHOUT ROWID table with a composite primary key", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE kv (k TEXT, n INTEGER, v TEXT, PRIMARY KEY (k, n)) WITHOUT ROWID");
    db.exec("INSERT INTO kv VALUES ('b', 2, 'b2')");
    db.exec("INSERT INTO kv VALUES ('a', 2, 'a2')");
    db.exec("INSERT INTO kv VALUES ('a', 1, 'a1')");
    db.exec("INSERT INTO kv VALUES ('b', 1, 'b1')");
    db.exec("INSERT INTO kv VALUES ('c', 1, 'c1')");
    const sql = fakeSql(db) as never;

    const seen: unknown[] = [];
    let cursor: ExportCursor | null = null;
    let pages = 0;
    while (true) {
      const page = exportTablePage(sql, "kv", cursor, { maxRows: 2 });
      pages++;
      seen.push(...page.rows);
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.equal(pages, 3);
    assert.deepEqual(seen, [
      { k: "a", n: 1, v: "a1" },
      { k: "a", n: 2, v: "a2" },
      { k: "b", n: 1, v: "b1" },
      { k: "b", n: 2, v: "b2" },
      { k: "c", n: 1, v: "c1" },
    ]);

    const first = exportTablePage(sql, "kv", null, { maxRows: 2 });
    assert.deepEqual(first.next, { pk: ["a", 2] });
    const second = exportTablePage(sql, "kv", first.next, { maxRows: 2 });
    assert.deepEqual(second.rows, [{ k: "b", n: 1, v: "b1" }, { k: "b", n: 2, v: "b2" }]);
    assert.deepEqual(second.next, { pk: ["b", 2] });
  });

  it("pages a WITHOUT ROWID table with a single-column primary key", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE tags (name TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID");
    db.exec("INSERT INTO tags VALUES ('z', '1')");
    db.exec("INSERT INTO tags VALUES ('a', '2')");
    db.exec("INSERT INTO tags VALUES ('m', '3')");
    const sql = fakeSql(db) as never;

    const seen: unknown[] = [];
    let cursor: ExportCursor | null = null;
    while (true) {
      const page = exportTablePage(sql, "tags", cursor, { maxRows: 2 });
      seen.push(...page.rows);
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.deepEqual(seen, [
      { name: "a", v: "2" },
      { name: "m", v: "3" },
      { name: "z", v: "1" },
    ]);

    const first = exportTablePage(sql, "tags", null, { maxRows: 2 });
    assert.deepEqual(first.next, { pk: ["m"] });
  });

  it("returns an empty page for a zero-row table", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE empty (id INTEGER PRIMARY KEY, v TEXT)");
    const sql = fakeSql(db) as never;
    const page = exportTablePage(sql, "empty");
    assert.deepEqual(page, { rows: [], next: null, bytes: 0 });
  });
});

describe("buildExportChunk", () => {
  it("walks several tables with small row and byte limits and matches exportTables", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE alpha (id INTEGER PRIMARY KEY, v TEXT)");
    db.exec("CREATE TABLE empty (id INTEGER PRIMARY KEY, v TEXT)");
    db.exec("CREATE TABLE beta (k TEXT, n INTEGER, v TEXT, PRIMARY KEY (k, n)) WITHOUT ROWID");
    db.exec("INSERT INTO alpha VALUES (1, 'a')");
    db.exec("INSERT INTO alpha VALUES (2, 'bb')");
    db.exec("INSERT INTO alpha VALUES (3, 'ccc')");
    db.exec("INSERT INTO beta VALUES ('x', 1, 'one')");
    db.exec("INSERT INTO beta VALUES ('x', 2, 'two')");
    db.exec("INSERT INTO beta VALUES ('y', 1, 'three')");
    db.prepare("INSERT INTO beta VALUES ('z', 1, ?)").run("x".repeat(100));
    const sql = fakeSql(db) as never;

    const tables = ["alpha", "empty", "beta"];
    const full = exportTables(sql);
    const maxRows = 2;
    const maxBytes = 45;
    const encoder = new TextEncoder();
    const collected: Record<string, unknown[]> = {};
    let cursor: ExportChunkCursor | null = null;
    let chunks = 0;

    while (true) {
      const chunk = buildExportChunk(sql, tables, cursor, { maxRows, maxBytes });
      chunks++;
      assert.deepEqual(chunk.tables, tables);
      let chunkRows = 0;
      let chunkBytes = 0;
      let lastRowSize = 0;
      for (const entry of chunk.entries) {
        collected[entry.table] ??= [];
        collected[entry.table]!.push(...entry.rows);
        chunkRows += entry.rows.length;
        for (const row of entry.rows) {
          lastRowSize = encoder.encode(JSON.stringify(row)).length + 1;
          chunkBytes += lastRowSize;
        }
      }
      assert.ok(chunkRows <= maxRows);
      if (chunkBytes > maxBytes) assert.ok(chunkBytes - lastRowSize <= maxBytes);
      if (chunk.next === null) break;
      cursor = chunk.next;
      assert.ok(chunks < 100);
    }

    assert.ok(chunks > 1);
    assert.deepEqual(Object.keys(collected).sort(), Object.keys(full).sort());
    for (const table of tables) assert.deepEqual(collected[table], full[table]);
    assert.ok(Object.prototype.hasOwnProperty.call(collected, "empty"));
    assert.deepEqual(collected.empty, []);
  });

  it("rejects unknown tables and cursors that do not match the table shape", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, login TEXT)");
    db.exec("CREATE TABLE kv (k TEXT, n INTEGER, v TEXT, PRIMARY KEY (k, n)) WITHOUT ROWID");
    db.exec("INSERT INTO people VALUES (1, 'alice')");
    db.exec("INSERT INTO kv VALUES ('a', 1, 'x')");
    const sql = fakeSql(db) as never;

    assert.throws(() => buildExportChunk(sql, ["people"], { table: "missing", cursor: null }), /table_not_exportable/);
    assert.throws(() => buildExportChunk(sql, ["people"], { table: "people", cursor: { pk: [1] } }), /bad_export_cursor/);
    assert.throws(() => buildExportChunk(sql, ["kv"], { table: "kv", cursor: { rowid: 1 } }), /bad_export_cursor/);
    assert.throws(() => buildExportChunk(sql, ["kv"], { table: "kv", cursor: { pk: ["a"] } }), /bad_export_cursor/);
    assert.throws(() => exportTablePage(sql, "people", { pk: [1] }), /bad_export_cursor/);
    assert.throws(() => exportTablePage(sql, "kv", { rowid: 1 }), /bad_export_cursor/);
  });
});
