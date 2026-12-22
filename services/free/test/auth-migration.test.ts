import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { migrateCliLoginTryKey } from "../src/paid-auth.js";

const NEW_COLUMNS = ["try_key_hash", "try_claim", "install_id", "visitor_id"] as const;

function columnsOf(sql: any, table: string): string[] {
  return sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((column: { name: string }) => column.name);
}

describe("migrateCliLoginTryKey", () => {
  it("adds the new columns to both cli_logins and cli_login_issuance, and is idempotent", async () => {
    const service = await createService({ ...PAID_VARS }, { userEmail: true, email: true });
    const auth = service.namespaces.AUTH!.getByName("auth") as any;
    const sql = auth.ctx.storage.sql;

    // Simulate an AuthObject database created before the new columns existed.
    for (const table of ["cli_logins", "cli_login_issuance"]) {
      const existing = columnsOf(sql, table);
      for (const column of NEW_COLUMNS) {
        if (existing.includes(column)) sql.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
      const afterDrop = columnsOf(sql, table);
      for (const column of NEW_COLUMNS) assert.ok(!afterDrop.includes(column), `${table}.${column} should be gone before migration`);
    }

    migrateCliLoginTryKey(sql);

    for (const table of ["cli_logins", "cli_login_issuance"]) {
      const columns = columnsOf(sql, table);
      for (const column of NEW_COLUMNS) assert.ok(columns.includes(column), `${table}.${column} should exist after migration`);
    }

    // The poll query must not throw against the migrated issuance table.
    assert.doesNotThrow(() =>
      sql.exec(
        "SELECT login_hash, user_code, tool, device_name, status, account, created_at, expires_at, last_poll_at, try_key_hash, try_claim, visitor_id FROM cli_login_issuance LIMIT 1",
      ),
    );

    // Running the migration again is a no-op.
    assert.doesNotThrow(() => migrateCliLoginTryKey(sql));
    for (const table of ["cli_logins", "cli_login_issuance"]) {
      const columns = columnsOf(sql, table);
      for (const column of NEW_COLUMNS) assert.ok(columns.includes(column), `${table}.${column} should still exist after second migration`);
    }
  });
});
