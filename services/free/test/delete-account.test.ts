import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, allowServerKeys, completion, createInvite, createService, errorCode, MODEL, usage, type Service } from "./harness.js";

/**
 * POST /admin/people/:id/delete {confirm: "<login>"} (ENG-69): an admin deletes an account. Every
 * session and key stops working, the Account object is emptied, the Directory and Auth rows with
 * its number go, the config log no longer names it, and one anonymised audit line is kept.
 */

const remove = (service: Service, token: string, id: number, body: unknown) => service.request("POST", `/admin/people/${id}/delete`, { token, body });

type Namespace = { instances: Map<string, { state: { db: DatabaseSync } }> };
const dbOf = (service: Service, binding: string, name: string) => (service.namespaces[binding] as unknown as Namespace).instances.get(name)!.state.db;

/** Rows naming account `id` in any table of one object's database. */
function rowsFor(db: DatabaseSync, id: number): Record<string, number> {
  const found: Record<string, number> = {};
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name } of tables) {
    const columns = (db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all() as { name: string }[]).map((column) => column.name);
    const where = ["github_id", "account", "claimed_by"].filter((column) => columns.includes(column));
    if (where.length === 0) continue;
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE ${where.map((column) => `"${column}" = ?`).join(" OR ")}`).get(...where.map(() => id)) as { n: number };
    if (n > 0) found[name] = n;
  }
  return found;
}

async function world() {
  const service = await createService();
  const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const alice = await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service, admin) });
  await service.signIn({ id: 101, login: "bob" }, { invite: await createInvite(service, admin) });
  return { service, admin, alice };
}

describe("deleting an account", () => {
  it("revokes every token and key, deletes its rows everywhere, and keeps one anonymised audit line", async () => {
    const { service, admin, alice } = await world();
    service.setOpenRouter(() => completion(usage(300, 20, 100, 0.002)));
    assert.equal((await service.request("POST", "/v1/chat/completions", { token: alice.access_token, body: { model: MODEL, messages: [] } })).status, 200);
    await service.settle();
    allowServerKeys(service, 100);
    const key = ((await (await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "box" } })).json()) as { key: string }).key;
    assert.ok(key);
    assert.equal((await service.request("POST", "/admin/people/100/level", { token: admin, body: { level: "basic" } })).status, 200);
    dbOf(service, "DIRECTORY", "directory").prepare("INSERT INTO customers (customer_id, github_id) VALUES ('cus_dir', 100)").run();
    dbOf(service, "ACCOUNT", "gh:100").prepare("INSERT INTO billing (k, customer_id) VALUES (1, 'cus_acct') ON CONFLICT(k) DO UPDATE SET customer_id = excluded.customer_id").run();
    assert.ok(Object.keys(rowsFor(dbOf(service, "DIRECTORY", "directory"), 100)).length > 3);

    const response = await remove(service, admin, 100, { confirm: "Alice" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { deleted: boolean; auditHash: string; serverKeys: number; stripeCustomerIds: string[]; rows: { directory: Record<string, number> } };
    assert.equal(body.deleted, true);
    assert.equal(body.serverKeys, 1);
    assert.deepEqual(body.stripeCustomerIds.sort(), ["cus_acct", "cus_dir"]);
    assert.equal(body.rows.directory.people, 1);
    assert.match(body.auditHash, /^[0-9a-f]{32}$/);

    // Nothing in the Directory or Auth names the account; the Account object is empty.
    assert.deepEqual(rowsFor(dbOf(service, "DIRECTORY", "directory"), 100), {});
    assert.deepEqual(rowsFor(dbOf(service, "AUTH", "auth"), 100), {});
    const account = dbOf(service, "ACCOUNT", "gh:100");
    for (const table of ["account", "server_keys", "billing", "pool_usage", "model_usage"]) {
      assert.equal((account.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
    }
    assert.equal(await service.account(100).keyCount("server"), 0);
    // The other account is untouched.
    assert.ok(await service.directory().getPerson(101));

    // Old access token, refresh token and key are all refused.
    assert.notEqual((await service.request("GET", "/v1/me", { token: alice.access_token })).status, 200);
    assert.notEqual((await service.request("GET", "/v1/me", { token: key })).status, 200);
    assert.notEqual((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: alice.refresh_token } })).status, 200);
    assert.equal((await service.request("GET", "/admin/people/100", { token: admin })).status, 404);

    // The config log keeps who deleted it and when, but never the id or the login.
    const config = (await (await service.request("GET", "/admin/config", { token: admin })).json()) as { log: { key: string; changedByLogin: string; changedAt: unknown }[] };
    const audit = config.log.find((row) => row.key === `account_deleted:${body.auditHash}`);
    assert.ok(audit, JSON.stringify(config.log.map((row) => row.key)));
    assert.equal(audit.changedByLogin, "owner");
    assert.ok(config.log.some((row) => row.key === `person_level:deleted:${body.auditHash}`));
    assert.ok(!config.log.some((row) => row.key.includes(":100:") || row.key.includes("alice")), JSON.stringify(config.log.map((row) => row.key)));
  });

  it("lets the person sign up again from scratch", async () => {
    const { service, admin } = await world();
    assert.equal((await remove(service, admin, 100, { confirm: "alice" })).status, 200);
    const again = await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service, admin) });
    assert.equal((await service.request("GET", "/v1/me", { token: again.access_token })).status, 200);
    assert.equal((await service.request("GET", "/admin/people/100", { token: admin })).status, 200);
  });

  it("refuses an admin's account, a missing or wrong confirmation, a non-admin and an unknown person", async () => {
    const { service, admin, alice } = await world();
    const self = await remove(service, admin, ADMIN_ID, { confirm: "owner" });
    assert.equal(self.status, 409);
    assert.equal(await errorCode(self), "is_admin");
    for (const body of [{}, { confirm: "bob" }, { confirm: 100 }]) {
      const response = await remove(service, admin, 100, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_request");
    }
    assert.equal((await remove(service, alice.access_token, 101, { confirm: "bob" })).status, 403);
    assert.equal((await remove(service, admin, 999, { confirm: "nobody" })).status, 404);
    // Nothing was deleted by any of those.
    assert.ok(await service.directory().getPerson(100));
    assert.ok(await service.directory().getPerson(ADMIN_ID));
  });
});
