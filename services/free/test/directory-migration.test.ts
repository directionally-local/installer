import { it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService } from "./harness.js";

const { DirectoryObject } = await import("../src/directory-object.js");

/**
 * ENG-988: the Directory must open over a database made by the previous version, whose
 * funnel_events / people / try_keys tables have no visitor column yet. The constructor adds the
 * columns (ADDED_COLUMNS) and then the indexes; an index on `visitor` in FUNNEL_EVENT_SCHEMA ran
 * before that and threw "no such column: visitor" on every existing database (staging, 22 Dec).
 */
it("opens a Directory database from before the visitor columns and adds them", async () => {
  const service = await createService();
  service.directory();
  const { state } = service.namespaces.DIRECTORY!.instances.get("directory")!;
  const db = (state as unknown as { db: DatabaseSync }).db;
  // Turn the fresh database back into the previous version's: no visitor columns or indexes.
  db.exec("DROP INDEX IF EXISTS funnel_events_visitor");
  db.exec("ALTER TABLE funnel_events DROP COLUMN visitor");
  db.exec("DROP INDEX IF EXISTS people_visitor_id");
  db.exec("ALTER TABLE people DROP COLUMN visitor_id");
  db.exec("ALTER TABLE try_keys DROP COLUMN visitor_id");
  const columns = (table: string) => (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((row) => row.name);
  assert.ok(!columns("funnel_events").includes("visitor"));
  assert.ok(!columns("people").includes("visitor_id"));
  assert.ok(!columns("try_keys").includes("visitor_id"));

  assert.doesNotThrow(() => new DirectoryObject(state as never, service.env as never));
  assert.ok(columns("funnel_events").includes("visitor"), "the constructor adds funnel_events.visitor");
  assert.ok(columns("people").includes("visitor_id"));
  assert.ok(columns("try_keys").includes("visitor_id"));
  const indexes = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(indexes().includes("funnel_events_visitor"));
  assert.ok(indexes().includes("people_visitor_id"));
});
