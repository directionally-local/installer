import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { exportResponse, exportTables, importTables, type ExportHeader, type ExportObject } from "../src/do-export.js";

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

describe("importTables", () => {
  it("restores app tables and never touches _cf_ tables", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, login TEXT)");
    db.exec("CREATE TABLE _cf_METADATA (key TEXT, value TEXT)");
    db.exec("INSERT INTO people VALUES (1, 'stale')");
    db.exec("INSERT INTO _cf_METADATA VALUES ('internal', 'keep me')");

    importTables(fakeSql(db) as never, { people: [{ id: 2, login: "restored" }] });

    // node:sqlite rows have a null prototype; copy them so deepEqual compares values, not prototypes.
    const people = (db.prepare("SELECT id, login FROM people").all() as Array<Record<string, unknown>>).map((row) => ({ ...row }));
    assert.deepEqual(people, [{ id: 2, login: "restored" }]);
    const internal = (db.prepare("SELECT value FROM _cf_METADATA").all() as Array<Record<string, unknown>>).map((row) => ({ ...row }));
    assert.deepEqual(internal, [{ value: "keep me" }]);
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
});
