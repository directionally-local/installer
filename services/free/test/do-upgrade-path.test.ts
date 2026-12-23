import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { createService, FakeState } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { accountObjectName } from "../src/accounts.js";

const { DirectoryObject } = await import("../src/directory-object.js");
const { AccountObject } = await import("../src/account-object.js");
const { AuthObject } = await import("../src/auth-object.js");

/**
 * ENG-999 part 2: catches schema/migration ordering bugs on existing Durable Object databases.
 * A fresh database in tests can hide a constructor that creates an index on a column only added
 * by a later migration (the 22 Dec staging incident, ENG-988). This test builds each DO database
 * from the checked-in baseline schema, runs the current constructor over it, and compares the
 * upgraded schema with a fresh database. Refresh the baseline with
 * services/free/test/do-schema-snapshot-generate.ts when a release ships or an old upgrade is
 * intentionally dropped.
 */

type ClassName = "directory" | "account" | "auth";

interface Baseline {
  capturedAt: string;
  ref: string;
  classes: Record<ClassName, string[]>;
}

const here = dirname(fileURLToPath(import.meta.url));
const baseline = JSON.parse(readFileSync(join(here, "fixtures", "do-schema-baseline.json"), "utf8")) as Baseline;
const CLASSES: ClassName[] = ["directory", "account", "auth"];

function userTables(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (
    db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>
  )
    .map((row) => row.name)
    .sort();
}

function indexNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function schemaDiff(upgraded: DatabaseSync, fresh: DatabaseSync): string[] {
  const diffs: string[] = [];
  const upgradedTables = new Set(userTables(upgraded));
  const freshTables = new Set(userTables(fresh));
  for (const table of freshTables) if (!upgradedTables.has(table)) diffs.push(`missing table ${table}`);
  for (const table of upgradedTables) if (!freshTables.has(table)) diffs.push(`extra table ${table}`);
  for (const table of [...freshTables].filter((name) => upgradedTables.has(name)).sort()) {
    const upgradedColumns = new Set(columnsOf(upgraded, table));
    const freshColumns = new Set(columnsOf(fresh, table));
    for (const column of freshColumns) if (!upgradedColumns.has(column)) diffs.push(`missing column ${table}.${column}`);
    for (const column of upgradedColumns) if (!freshColumns.has(column)) diffs.push(`extra column ${table}.${column}`);
  }
  const upgradedIndexes = new Set(indexNames(upgraded));
  const freshIndexes = new Set(indexNames(fresh));
  for (const index of freshIndexes) if (!upgradedIndexes.has(index)) diffs.push(`missing index ${index}`);
  for (const index of upgradedIndexes) if (!freshIndexes.has(index)) diffs.push(`extra index ${index}`);
  return diffs;
}

async function freshDatabase(cls: ClassName): Promise<DatabaseSync> {
  if (cls === "directory") {
    const service = await createService();
    service.directory();
    const entry = service.namespaces.DIRECTORY!.instances.get("directory")!;
    await entry.state.settle();
    return entry.state.db;
  }
  const service = await createService({ ...PAID_VARS }, { userEmail: true, email: true });
  if (cls === "account") {
    service.account(1);
    const entry = service.namespaces.ACCOUNT!.instances.get(accountObjectName(1))!;
    await entry.state.settle();
    return entry.state.db;
  }
  service.namespaces.AUTH!.getByName("auth");
  const entry = service.namespaces.AUTH!.instances.get("auth")!;
  await entry.state.settle();
  return entry.state.db;
}

async function upgradedDatabase(cls: ClassName): Promise<DatabaseSync> {
  const service = cls === "directory" ? await createService() : await createService({ ...PAID_VARS }, { userEmail: true, email: true });
  const state = new FakeState(cls);
  for (const sql of baseline.classes[cls]) state.db.exec(sql);
  const env = service.env as never;
  let object: unknown;
  assert.doesNotThrow(() => {
    object =
      cls === "directory"
        ? new DirectoryObject(state as never, env)
        : cls === "account"
          ? new AccountObject(state as never, env)
          : new AuthObject(state as never, env);
  }, `${cls} constructor threw on the baseline database`);
  assert.ok(object, `${cls} constructor did not return an object`);
  await assert.doesNotReject(() => state.settle(), `${cls} constructor migration rejected on the baseline database`);
  return state.db;
}

describe("DO upgrade path", () => {
  it("baseline has all three classes with schemas", () => {
    for (const cls of CLASSES) {
      const statements = baseline.classes[cls];
      assert.ok(Array.isArray(statements), `baseline is missing ${cls}`);
      const creates = statements.filter((sql) => /^\s*CREATE\b/i.test(sql));
      assert.ok(creates.length > 3, `${cls} baseline has only ${creates.length} CREATE statements`);
    }
  });

  for (const cls of CLASSES) {
    it(`upgrades a ${cls} database from the baseline to the current schema`, async () => {
      const upgraded = await upgradedDatabase(cls);
      const fresh = await freshDatabase(cls);
      const diff = schemaDiff(upgraded, fresh);
      assert.deepEqual(diff, [], `${cls} upgrade schema differs from a fresh database:\n${diff.join("\n")}`);
    });
  }
});
