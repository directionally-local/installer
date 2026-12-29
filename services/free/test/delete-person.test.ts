import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountObjectName } from "../src/accounts.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { ADMIN_ID, adminSignIn, completion, createInvite, createService, errorCode, MODEL, usage, type Service, type Tokens } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined } };

async function setup(): Promise<{ service: Service; admin: string; alice: Tokens; key: string }> {
  const service = await createService();
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  const admin = await adminCookie(service);
  const alice = await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service), deviceId: "device-alice" });
  await service.request("POST", "/admin/people/100/level", { headers: { cookie: await adminCookie(service) }, body: { level: "full" } });
  const { key } = (await (await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "box" } })).json()) as { key: string };
  service.setOpenRouter(() => completion(usage(100, 10)));
  assert.equal((await chat(service, alice.access_token)).status, 200);
  await service.settle();
  return { service, admin, alice, key };
}

const me = (service: Service, token: string) => service.request("GET", "/v1/me", { token });
const refresh = (service: Service, refreshToken: string) => service.request("POST", "/v1/token/refresh", { body: { refresh_token: refreshToken } });
const chat = (service: Service, token: string) => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [] } });
const del = (service: Service, cookie: string, githubId: number, body: unknown) => service.request("POST", `/admin/people/${githubId}/delete`, { headers: { cookie }, body });
const db = (service: Service, namespace: string, name: string) => (service.namespaces[namespace]!.instances.get(name) as { state: { db: Db } }).state.db;

/** Every table of a database with a `github_id` column, and its rows for `githubId`. */
function personRows(database: Db, githubId: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { name } of database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'").all() as Array<{ name: string }>) {
    if (database.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'github_id'").all(name).length === 0) continue;
    const n = (database.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE github_id = ?`).get(githubId) as { n: number }).n;
    if (n > 0) out[name] = n;
  }
  return out;
}

describe("POST /admin/people/:githubId/delete", () => {
  it("needs the person's login to confirm, and an admin", async () => {
    const { service, admin, alice } = await setup();
    assert.equal((await del(service, `__Host-dl_admin=${alice.access_token}`, 100, { confirmLogin: "alice" })).status, 401, "ENG-410: a person's session is not an admin one");
    const missing = await del(service, admin, 100, {});
    assert.equal(missing.status, 400);
    assert.equal(await errorCode(missing), "invalid_request");
    const wrong = await del(service, admin, 100, { confirmLogin: "alicia" });
    assert.equal(wrong.status, 400);
    assert.equal(await errorCode(wrong), "login_mismatch");
    assert.equal((await del(service, admin, 999, { confirmLogin: "nobody" })).status, 404);
    // Nothing was touched: the person, their session and their key still work.
    assert.equal((await me(service, alice.access_token)).status, 200);
    assert.ok(personRows(db(service, "DIRECTORY", "directory"), 100).people === 1);
  });

  it("refuses an admin", async () => {
    const { service, admin } = await setup();
    const response = await del(service, admin, ADMIN_ID, { confirmLogin: "owner" });
    assert.equal(response.status, 409);
    assert.equal(await errorCode(response), "is_admin");
    assert.equal((await me(service, await adminSignIn(service.request))).status, 401, "ENG-410: a dashboard session is not a /v1 token");
  });

  it("refuses an active or past-due Stripe subscription, but not a complimentary plan", async () => {
    const { service, admin, alice } = await setup();
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 30 * 86_400_000, eventAt: 1 });
    const active = await del(service, admin, 100, { confirmLogin: "alice" });
    assert.equal(active.status, 409);
    assert.equal(await errorCode(active), "active_subscription");
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "past_due", periodEnd: null, eventAt: 2 });
    assert.equal(await errorCode(await del(service, admin, 100, { confirmLogin: "alice" })), "active_subscription");
    // The Directory's mirror alone is enough to refuse.
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "canceled", periodEnd: null, eventAt: 3 });
    await service.directory().mirrorSubscription({ githubId: 100, state: "active", periodEnd: null, eventAt: 3 });
    assert.equal(await errorCode(await del(service, admin, 100, { confirmLogin: "alice" })), "active_subscription");
    assert.equal((await me(service, alice.access_token)).status, 200);
    await service.directory().mirrorSubscription({ githubId: 100, state: "canceled", periodEnd: null, eventAt: 4 });
    // A complimentary plan is no Stripe money.
    const plan = await service.request("POST", "/admin/people/100/plan", { headers: { cookie: await adminCookie(service) }, body: { plan: "starter", until: "2026-12-31" } });
    assert.equal(plan.status, 200);
    assert.equal((await del(service, admin, 100, { confirmLogin: "alice" })).status, 200);
  });

  it("deletes every row and object state of the person; their sessions and keys stop at once", async () => {
    const { service, admin, alice, key } = await setup();
    const directoryDb = db(service, "DIRECTORY", "directory");
    assert.ok(Object.keys(personRows(directoryDb, 100)).length > 3, "the setup left rows to delete");
    directoryDb.prepare("INSERT INTO payments (id, github_id, kind, amount_cents, at) VALUES ('in_1', 100, 'plan', 900, 1)").all();
    directoryDb.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (200, 100, 'X', 1, 'counted')").all();

    const response = await del(service, admin, 100, { confirmLogin: "@ALICE" });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { deleted: boolean; githubId: number; login: string; removed: Record<string, number> };
    assert.equal(body.deleted, true);
    assert.equal(body.githubId, 100);
    assert.equal(body.login, "alice");
    assert.equal(body.removed["directory.people"], 1);
    assert.equal(body.removed["directory.devices"], 1);
    assert.equal(body.removed["directory.referrals_unlinked"], 1);
    assert.ok(body.removed["directory.requests"]! >= 1);
    assert.equal(body.removed["account.account"], 1);
    assert.equal(body.removed["account.server_keys"], 1);
    assert.ok(body.removed["auth.refresh_tokens"]! >= 1);

    // Sessions and keys: refused at once.
    assert.equal(await errorCode(await me(service, alice.access_token)), "invalid_token");
    assert.equal(await errorCode(await refresh(service, alice.refresh_token)), "invalid_grant");
    assert.equal(await errorCode(await chat(service, key)), "invalid_key");

    // Directory: nothing keyed to them but the money records; a referral they gave stays without them.
    assert.deepEqual(personRows(directoryDb, 100), { payments: 1 });
    assert.equal(directoryDb.prepare("SELECT COUNT(*) AS n FROM identities WHERE account = 100 OR subject = '100'").get()!.n, 0);
    assert.equal(directoryDb.prepare("SELECT referrer_id FROM referrals WHERE referred_id = 200").get()!.referrer_id, null);
    // The invite they used stays used.
    assert.equal(directoryDb.prepare("SELECT COUNT(*) AS n FROM invites WHERE used_by = 100").get()!.n, 1);
    // The audit line: who deleted whom.
    const log = directoryDb.prepare("SELECT key, changed_by, changed_by_login FROM config_log WHERE key LIKE 'person_delete:%'").all().map((row) => ({ ...row }));
    assert.deepEqual(log, [{ key: "person_delete:100:alice", changed_by: ADMIN_ID, changed_by_login: "owner" }]);

    // The account object keeps only its session revocations.
    const accountDb = db(service, "ACCOUNT", "gh:100");
    for (const { name } of accountDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'").all() as Array<{ name: string }>) {
      const n = (accountDb.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n;
      if (name === "revoked_sessions") assert.ok(n >= 1);
      else if (name === "meta") assert.deepEqual(accountDb.prepare("SELECT key FROM meta").all().map((row) => row.key), ["not_before"]);
      else assert.equal(n, 0, `${name} is empty`);
    }
    // Sign-in: no refresh tokens or device codes left.
    const authDb = db(service, "AUTH", "auth");
    assert.equal(authDb.prepare("SELECT COUNT(*) AS n FROM refresh_tokens WHERE github_id = 100").get()!.n, 0);
    assert.equal(authDb.prepare("SELECT COUNT(*) AS n FROM device_codes WHERE github_id = 100").get()!.n, 0);

    assert.equal((await del(service, admin, 100, { confirmLogin: "alice" })).status, 404, "gone");
  });

  it("deletes the dl.new account a GitHub identity points at", async () => {
    const { service, admin } = await setup();
    const { account } = (await service.directory().startFreePlan({ githubId: 500, login: "dave", email: "dave@example.com", emailNorm: "dave@example.com", config: FREE_PLAN_DEFAULTS, now: service.clock.now })) as { account: number };
    assert.ok(account >= 2 ** 50);
    await (service.namespaces.ACCOUNT!.getByName(accountObjectName(account)) as { activate(input: unknown): Promise<void> }).activate({ githubId: account, login: "acct", isAdmin: false, now: service.clock.now });
    const response = await del(service, admin, 500, { confirmLogin: "dave" });
    assert.equal(response.status, 200);
    const removed = ((await response.json()) as { removed: Record<string, number> }).removed;
    assert.equal(removed["directory.people"], 1);
    assert.equal(removed["directory.identities"], 1);
    assert.equal(removed["directory.free_plans"], 1);
    assert.equal(removed["account.account"], 1);
    const directoryDb = db(service, "DIRECTORY", "directory");
    assert.deepEqual(personRows(directoryDb, account), {});
    assert.deepEqual(personRows(directoryDb, 500), {});
    assert.equal((await service.directory().resolveIdentity("github", "500", service.clock.now)) ?? null, null);
  });

  it("a sign-in afterwards is a brand-new person", async () => {
    const { service, admin } = await setup();
    const before = (await (await service.request("GET", "/admin/people/100", { headers: { cookie: await adminCookie(service) } })).json()) as { admittedAt: string };
    service.clock.now += 3_600_000;
    // The dashboard session from setup expired with the clock; sign in again.
    const fresh = await adminCookie(service);
    assert.equal((await del(service, fresh, 100, { confirmLogin: "alice" })).status, 200);

    // Their device is free again: someone else may sign up on it (device_taken before).
    await service.signIn({ id: 300, login: "carol" }, { invite: await createInvite(service), deviceId: "device-alice" });

    // Invite-only admission asks again, as for anyone new (an existing person would just sign in).
    await assert.rejects(service.signIn({ id: 100, login: "alice" }, { deviceId: "device-alice-2" }), /needs an invite/);
    const again = await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service), deviceId: "device-alice-2" });
    assert.equal((await me(service, again.access_token)).status, 200);
    const after = (await (await service.request("GET", "/admin/people/100", { headers: { cookie: await adminCookie(service) } })).json()) as { admittedAt: string; level: string; serverKeys: number; allowance: { usedThisWeek: number } };
    assert.notEqual(after.admittedAt, before.admittedAt);
    assert.equal(after.admittedAt, new Date(service.clock.now).toISOString());
    assert.equal(after.serverKeys, 0);
    assert.equal(after.allowance.usedThisWeek, 0);
    const directoryDb = db(service, "DIRECTORY", "directory");
    assert.equal(directoryDb.prepare("SELECT COUNT(*) AS n FROM user_emails WHERE github_id = 100").get()!.n, 0);
    assert.equal(directoryDb.prepare("SELECT COUNT(*) AS n FROM requests WHERE github_id = 100").get()!.n, 0);
  });

  for (const action of ["delete", "reset"] as const) {
    it(`${action}: removes their agent picks, agent usage and agent requests; another person's and anonymous ones stay`, async () => {
      const { service, admin, alice, key } = await setup();
      const bob = await service.signIn({ id: 200, login: "bob" }, { invite: await createInvite(service), deviceId: "device-bob" });
      const pick = (token: string, agent: string) => service.request("POST", "/v1/agent-pick", { token, body: { agent, firstRun: true, found: ["claude-code", "opencode"], dlVersion: "0.50.0" } });
      const ask = (body: Record<string, unknown>, token?: string) => service.request("POST", "/v1/agent-request", { body, ip: "203.0.113.9", ...(token ? { token } : {}) });
      assert.equal((await pick(key, "claude-code")).status, 202);
      assert.equal((await pick(alice.access_token, "opencode")).status, 202);
      assert.equal((await pick(bob.access_token, "pi")).status, 202);
      assert.equal((await ask({ name: "Aider" }, alice.access_token)).status, 200);
      assert.equal((await ask({ name: "Goose" }, key)).status, 200);
      assert.equal((await ask({ name: "Zed" }, bob.access_token)).status, 200);
      assert.equal((await ask({ name: "Cline" })).status, 200);
      await service.settle();

      const directoryDb = db(service, "DIRECTORY", "directory");
      const rows = (githubId: number) => {
        const all = personRows(directoryDb, githubId);
        return Object.fromEntries(["agent_pick_people", "agent_picks", "agent_daily", "agent_requests"].map((table) => [table, all[table] ?? 0]));
      };
      assert.deepEqual(rows(100), { agent_pick_people: 1, agent_picks: 2, agent_daily: 1, agent_requests: 2 }, "the setup left agent rows to delete");
      assert.deepEqual(rows(200), { agent_pick_people: 1, agent_picks: 1, agent_daily: 0, agent_requests: 1 });
      const agents = async () => {
        const report = (await (await service.request("GET", "/admin/agents?days=30", { headers: { cookie: await adminCookie(service) } })).json()) as { agents: Array<{ agent: string; pickers: number }>; found: { reported: number } };
        return { pickers: Object.fromEntries(report.agents.filter((r) => r.pickers > 0).map((r) => [r.agent, r.pickers])), reported: report.found.reported };
      };
      assert.deepEqual(await agents(), { pickers: { "claude-code": 1, opencode: 1, pi: 1 }, reported: 2 });

      const response = await service.request("POST", `/admin/people/100/${action}`, { headers: { cookie: await adminCookie(service) }, body: { confirmLogin: "alice" } });
      assert.equal(response.status, 200, await response.clone().text());
      const removed = ((await response.json()) as { removed: Record<string, number> }).removed;
      assert.equal(removed["directory.agent_pick_people"], 1);
      assert.equal(removed["directory.agent_picks"], 2);
      assert.equal(removed["directory.agent_daily"], 1);
      assert.equal(removed["directory.agent_requests"], 2);

      assert.deepEqual(rows(100), { agent_pick_people: 0, agent_picks: 0, agent_daily: 0, agent_requests: 0 });
      assert.equal(directoryDb.prepare("SELECT COUNT(*) AS n FROM agent_requests WHERE login = 'alice'").get()!.n, 0);
      // Bob's rows and the anonymous request stay; the admin counts are read from the rows, so alice drops out.
      assert.deepEqual(rows(200), { agent_pick_people: 1, agent_picks: 1, agent_daily: 0, agent_requests: 1 });
      const left = (await (await service.request("GET", "/admin/agent-requests", { headers: { cookie: await adminCookie(service) } })).json()) as { total: number; requests: Array<{ name: string; login: string | null }> };
      assert.deepEqual(left.requests.map((r) => [r.name, r.login]).sort(), [["Cline", null], ["Zed", "bob"]]);
      assert.equal(left.total, 2);
      assert.deepEqual(await agents(), { pickers: { pi: 1 }, reported: 1 });
    });
  }
});

