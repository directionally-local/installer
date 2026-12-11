import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, errorCode, luminalUsage, MODEL, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { accountObjectName, API_KEY_PREFIX, isPaidAccountNumber, parseApiKey } from "../src/accounts.js";
import { InternalAccountError, internalAmong } from "../src/internal-accounts.js";
import type { Sql } from "../src/dashboard-data.js";
import { adminCookie } from "./admin-web.js";

/**
 * Internal service accounts (internal-accounts.ts): POST /admin/internal-accounts makes one, with
 * one tool key, idempotent by name; it has no weekly cap; reset and delete refuse it.
 */

type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined } };

const NAME = "team-app (internal)";
const ZED = { "user-agent": "Zed/0.200" };
/** Small weekly caps, so an ordinary account runs out after one big request. */
const TIGHT = { DEEPSEEK_WEEKLY_USD_CAP: "0.01", PER_PERSON_WEEKLY_USD_CAP: "0.01", WEEKLY_TOKENS: "1000" };

interface Made {
  created: boolean;
  account: { githubId: number; accountId: string; login: string; name: string };
  key: string | null;
  keys?: Array<{ id: string; kind: string; name: string }>;
  keyInfo?: { id: string; kind: string };
}

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test", ...vars });
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  const admin = await adminCookie(service);
  return { service, admin };
}

const make = async (service: Service, token: string, body: unknown) => service.request("POST", "/admin/internal-accounts", token.startsWith("__Host-dl_admin=") ? { headers: { cookie: token }, body } : { token, body });

async function internal(service: Service, admin: string): Promise<Made & { key: string }> {
  const response = await make(service, admin, { name: NAME });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()) as Made & { key: string };
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, headers: ZED, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
const anthropic = (service: Service, key: string) =>
  service.request("POST", "/anthropic/v1/messages", {
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", ...ZED },
    body: { model: "claude-sonnet-4-5", max_tokens: 100, messages: [{ role: "user", content: "hello" }] },
  });
/** The Account object by account number (the harness's `account()` is for GitHub-numbered ones). */
const accountOf = (service: Service, account: number): any => service.namespaces.ACCOUNT!.getByName(accountObjectName(account));
const db = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;
/** The Directory's SQL, as internalAmong takes it. */
const directorySql = (service: Service): Sql => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { storage: { sql: Sql } } }).state.storage.sql;

describe("POST /admin/internal-accounts", () => {
  it("is for admins only, and needs a name", async () => {
    const { service, admin } = await world();
    const alice = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await make(service, alice, { name: NAME })).status, 401, "a person's token is never an admin one (ENG-410)");
    for (const body of [{}, { name: "" }, { name: "   " }, { name: "x".repeat(65) }, { name: "a\nb" }, { name: 7 }]) {
      const response = await make(service, admin, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_request");
    }
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM internal_accounts").get()!.n, 0);
  });

  it("makes an account tied to nothing, with one tool key shown once; again by name, the same account and no key", async () => {
    const { service, admin } = await world();
    const first = await internal(service, admin);
    assert.equal(first.created, true);
    assert.equal(first.account.name, NAME);
    assert.ok(isPaidAccountNumber(first.account.githubId));
    assert.ok(first.key.startsWith(API_KEY_PREFIX));
    assert.equal(parseApiKey(first.key)?.account, first.account.githubId);
    assert.equal(first.keyInfo?.kind, "tool");
    // No GitHub, Google or email identity, no Stripe customer, no email.
    const directory = db(service);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM identities WHERE account = ?").get(first.account.githubId)!.n, 0);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM customers WHERE github_id = ?").get(first.account.githubId)!.n, 0);
    const person = directory.prepare("SELECT login, status, admitted_via, level, email FROM people WHERE github_id = ?").get(first.account.githubId)!;
    assert.deepEqual({ ...person }, { login: first.account.login, status: "active", admitted_via: "admin", level: "full", email: null });
    // The key is in no log.
    const logged = JSON.stringify(directory.prepare("SELECT * FROM config_log").all());
    assert.ok(logged.includes(NAME));
    assert.ok(!logged.includes(parseApiKey(first.key)!.secret));

    const again = await make(service, admin, { name: `  ${NAME} ` });
    assert.equal(again.status, 200);
    const second = (await again.json()) as Made;
    assert.equal(second.created, false);
    assert.equal(second.key, null);
    assert.equal(second.account.githubId, first.account.githubId);
    assert.deepEqual(second.keys?.map((key) => [key.id, key.kind]), [[first.keyInfo!.id, "tool"]]);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM internal_accounts").get()!.n, 1);
    assert.equal(await accountOf(service, first.account.githubId).keyCount("tool"), 1);
    assert.equal(await accountOf(service, first.account.githubId).keyCount("server"), 0);
    // Another name is another account.
    const other = await internal(service, admin).catch(() => undefined);
    assert.equal(other, undefined);
    const third = (await (await make(service, admin, { name: "internal agent" })).json()) as Made;
    assert.notEqual(third.account.githubId, first.account.githubId);
  });

  it("makes the key on a later call if the first stopped before it", async () => {
    const { service, admin } = await world();
    const first = await internal(service, admin);
    await accountOf(service, first.account.githubId).revokeAllKeys();
    const response = await make(service, admin, { name: NAME });
    assert.equal(response.status, 201);
    const again = (await response.json()) as Made;
    assert.equal(again.created, false);
    assert.equal(again.account.githubId, first.account.githubId);
    assert.ok(again.key?.startsWith(API_KEY_PREFIX));
  });
});

describe("POST /admin/people/:githubId/internal", () => {
  const flag = (service: Service, githubId: number, body: unknown, cookie: string) =>
    service.request("POST", `/admin/people/${githubId}/internal`, { headers: { cookie }, body });

  it("is for admins only, needs a person that exists and a valid name", async () => {
    const { service, admin } = await world();
    const alice = (await service.signIn({ id: 4242, login: "tester" })).access_token;
    assert.equal((await service.request("POST", "/admin/people/4242/internal", { token: alice, body: { name: "our test account" } })).status, 401, "a person's token is never an admin one (ENG-410)");

    const unknown = await flag(service, 9999, { name: "our test account" }, admin);
    assert.equal(unknown.status, 404);
    assert.equal(await errorCode(unknown), "not_found");

    for (const body of [{}, { name: "" }, { name: "   " }, { name: "x".repeat(65) }, { name: "a\nb" }, { name: 7 }]) {
      const response = await flag(service, 4242, body, admin);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_request");
    }
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM internal_accounts").get()!.n, 0);
  });

  it("flags an account that already exists, and the same name again is the same row", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 4242, login: "tester" });
    const first = await flag(service, 4242, { name: "our test account" }, admin);
    assert.equal(first.status, 201, await first.clone().text());
    const body = (await first.json()) as { githubId: number; login: string; name: string; createdAt: string; created: boolean; marked: boolean };
    assert.equal(body.githubId, 4242);
    assert.equal(body.login, "tester");
    assert.equal(body.name, "our test account");
    assert.equal(body.created, true);
    assert.equal(body.marked, true);
    assert.deepEqual(db(service).prepare("SELECT account, name FROM internal_accounts").all().map((row) => ({ ...row })), [{ account: 4242, name: "our test account" }]);
    assert.deepEqual(internalAmong(directorySql(service), [4242]), [4242]);
    assert.ok(JSON.stringify(db(service).prepare("SELECT * FROM config_log").all()).includes("our test account"));
    assert.equal(await accountOf(service, 4242).internalName(), "our test account");

    const again = await flag(service, 4242, { name: "our test account" }, admin);
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { created: boolean }).created, false);
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM internal_accounts").get()!.n, 1);
  });

  it("refuses a name another internal account already has, and leaves the second account unflagged", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 4242, login: "tester" });
    await service.signIn({ id: 4243, login: "other" });
    assert.equal((await flag(service, 4242, { name: "shared name" }, admin)).status, 201);

    const taken = await flag(service, 4243, { name: "shared name" }, admin);
    assert.equal(taken.status, 409);
    assert.equal(await errorCode(taken), "name_taken");
    assert.deepEqual(internalAmong(directorySql(service), [4243]), []);
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM internal_accounts WHERE account = ?").get(4243)!.n, 0);
  });
});

describe("an internal account's key", () => {
  it("works on /v1 and /anthropic, even with the tool keys switch off", async () => {
    const { service, admin } = await world();
    const { key } = await internal(service, admin);
    const v1 = await chat(service, key);
    assert.equal(v1.status, 200, await v1.clone().text());
    const messages = await anthropic(service, key);
    assert.equal(messages.status, 200, await messages.clone().text());
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { toolKeys: false } })).status, 200);
    assert.equal((await chat(service, key)).status, 200);
  });

  it("has no weekly cap where an ordinary account's runs out", async () => {
    const { service, admin } = await world(TIGHT);
    service.setLuminal(() => completion(luminalUsage(1_000_000, 5_000)));
    // An ordinary account with a tool key: one big request, then the week's cap.
    const alice = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const made = await service.request("POST", "/v1/keys", { token: alice, body: { name: "zed", kind: "tool" } });
    assert.equal(made.status, 201, await made.clone().text());
    const aliceKey = ((await made.json()) as { key: string }).key;
    assert.equal((await chat(service, aliceKey)).status, 200);
    await service.settle();
    assert.equal((await chat(service, aliceKey)).status, 402);

    const { key, account } = await internal(service, admin);
    for (let round = 0; round < 5; round++) {
      const response = await chat(service, key);
      assert.equal(response.status, 200, `round ${round}: ${await response.clone().text()}`);
      assert.equal((await anthropic(service, key)).status, 200, `round ${round}`);
      await service.settle();
    }
    // Usage is still counted, and as admin spend: never the free tier's caps.
    const requests = db(service).prepare("SELECT COUNT(*) AS n, SUM(is_admin) AS admin FROM requests WHERE github_id = ?").get(account.githubId)!;
    assert.deepEqual({ ...requests }, { n: 10, admin: 10 });
  });

  it("has no weekly cap with paid plans and the Free plan on", async () => {
    const { service, admin } = await world({ ...PAID_VARS, ...TIGHT, FREE_PLAN: "on" });
    service.setLuminal(() => completion(luminalUsage(1_000_000, 5_000)));
    const { key } = await internal(service, admin);
    for (let round = 0; round < 3; round++) {
      const response = await chat(service, key);
      assert.equal(response.status, 200, `round ${round}: ${await response.clone().text()}`);
      await service.settle();
    }
  });

  it("an ordinary account's key is unchanged: a dl.new account without a plan is still refused", async () => {
    const { service } = await world();
    // The same kind of account number, not internal: refused as before (plan_required).
    const account = 2 ** 50 + 12345;
    await accountOf(service, account).activate({ githubId: account, login: "acct_x", isAdmin: false, now: service.clock.now });
    const created = await accountOf(service, account).createKey({ name: "k", now: service.clock.now, kind: "tool", format: "dl_sk" });
    const response = await chat(service, created.key);
    assert.equal(response.status, 402);
    assert.equal(await errorCode(response), "plan_required");
  });
});

describe("an internal account's rate limit", () => {
  it("skips the per-key limit and has a higher per-account limit than a person's 60 a minute", async () => {
    const { service, admin } = await world();
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { toolKeyRequestsPerMinute: 2 } })).status, 200);
    const { key } = await internal(service, admin);
    for (let i = 0; i < 70; i++) assert.equal((await chat(service, key)).status, 200, `request ${i + 1}`);
  });

  it("an ordinary tool key is still held by toolKeyRequestsPerMinute", async () => {
    const { service, admin } = await world();
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { toolKeyRequestsPerMinute: 2 } })).status, 200);
    const alice = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const made = await service.request("POST", "/v1/keys", { token: alice, body: { name: "zed", kind: "tool" } });
    assert.equal(made.status, 201, await made.clone().text());
    const { key } = (await made.json()) as { key: string };
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 429);
  });
});

describe("internalAmong", () => {
  it("binds the whole id list as one JSON parameter, so 150 ids work", async () => {
    const { service } = await world();
    const sql = directorySql(service);
    const internal = 2 ** 50 + 777;
    sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", internal, "many ids", service.clock.now, ADMIN_ID);
    const ids = Array.from({ length: 150 }, (_, i) => 2 ** 50 + 1000 + i);
    ids[73] = internal;
    assert.deepEqual(internalAmong(sql, ids), [internal]);
  });
});

describe("reset and delete refuse an internal account", () => {
  for (const action of ["reset", "delete"] as const) {
    it(`POST /admin/people/:id/${action}: 409 internal_account, before any Stripe or data work`, async () => {
      const { service, admin } = await world(PAID_VARS);
      const { key, account } = await internal(service, admin);
      assert.equal((await chat(service, key)).status, 200);
      await service.settle();
      const stripeCalls = service.calls.stripe.length;
      const response = await service.request("POST", `/admin/people/${account.githubId}/${action}`, { headers: { cookie: await adminCookie(service) }, body: { confirmLogin: account.login } });
      assert.equal(response.status, 409);
      const body = (await response.json()) as { error: { code: string; message: string; accounts: number[] } };
      assert.equal(body.error.code, "internal_account");
      assert.deepEqual(body.error.accounts, [account.githubId]);
      assert.equal(service.calls.stripe.length, stripeCalls);
      // Everything is still there: the person, the internal mark, the key.
      const directory = db(service);
      assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(account.githubId)!.n, 1);
      assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM internal_accounts WHERE account = ?").get(account.githubId)!.n, 1);
      assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM config_log WHERE key LIKE 'person_%'").get()!.n, 0);
      assert.equal((await chat(service, key)).status, 200);
    });
  }

  it("the Directory and the Account object refuse the purge themselves", async () => {
    const { service, admin } = await world();
    const { key, account } = await internal(service, admin);
    const actor = { githubId: ADMIN_ID, login: "owner", now: service.clock.now };
    await assert.rejects(service.directory().deletePerson({ githubId: account.githubId, accounts: [account.githubId], login: account.login, audit: {}, actor }), InternalAccountError);
    await assert.rejects(accountOf(service, account.githubId).purge({ sids: [], until: service.clock.now, notBefore: 0 }), InternalAccountError);
    assert.equal((await chat(service, key)).status, 200);
  });

  it("an ordinary person is still deleted", async () => {
    const { service, admin } = await world();
    await internal(service, admin);
    await service.signIn({ id: 100, login: "alice" });
    const response = await service.request("POST", "/admin/people/100/delete", { headers: { cookie: await adminCookie(service) }, body: { confirmLogin: "alice" } });
    assert.equal(response.status, 200, await response.clone().text());
  });
});
