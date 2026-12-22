import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, FakeState } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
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

  it("starts AuthObject on a pre-ENG-988 database and claims a CLI login", async () => {
    const { AuthObject } = await import("../src/auth-object.js");
    const service = await createService(PAID_VARS, { userEmail: true, email: true });
    const stripe = new FakeStripe(service);
    const purchase = await buy(service, stripe, "starter", "migrate@example.com");
    const signedIn = await emailSignIn(service, "migrate@example.com", purchase.id);
    const started = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "fixture-box" } });
    assert.equal(started.status, 200);
    const start = (await started.json()) as { loginId: string; userCode: string };
    assert.equal((await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token: signedIn.token })).status, 200);

    // An AuthObject database created before ENG-988: no visitor_id on either CLI login table.
    const entry = service.namespaces.AUTH!.instances.get("auth") as { state: FakeState; object: unknown };
    const db = (entry.state as unknown as { db: DatabaseSync }).db;
    db.exec("ALTER TABLE cli_login_issuance DROP COLUMN visitor_id; ALTER TABLE cli_logins DROP COLUMN visitor_id");
    // The deploy starts the new AuthObject on that database (the constructor runs the migration).
    entry.object = new AuthObject(entry.state as never, service.env as never);
    for (const table of ["cli_logins", "cli_login_issuance"]) {
      assert.ok(columnsOf(entry.state.storage.sql, table).includes("visitor_id"), `${table}.visitor_id should be added on startup`);
    }
    // Claiming the approved login (the poll that answered 503 login_upgrading on staging) issues a key.
    const polled = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: start.loginId } });
    assert.equal(polled.status, 200, await polled.clone().text());
    assert.match((await polled.json() as { key: string }).key, /^dl_sk_/);
  });
});
