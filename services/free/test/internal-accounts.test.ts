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

type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined; run(...args: unknown[]): unknown } };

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

describe("ENG-1115 synthetic new-user account cleanup", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let seq = 0;

  /** An internal account whose Directory rows look like the synthetic monitor's (old, @synthetic.dl.new). */
  async function syntheticInternal(
    service: Service,
    admin: string,
    opts: { email?: string; admittedAt?: number; internalName?: string | null } = {},
  ): Promise<Made & { key: string; accountNumber: number; email: string; admittedAt: number; internalName: string | null }> {
    const base = `base-${++seq}`;
    const response = await make(service, admin, { name: base });
    assert.equal(response.status, 201, await response.clone().text());
    const made = (await response.json()) as Made & { key: string };
    const account = made.account.githubId;
    const email = opts.email ?? `synthetic-${account}@synthetic.dl.new`;
    const admittedAt = opts.admittedAt ?? service.clock.now - 8 * DAY;
    const internalName = opts.internalName === undefined ? `synthetic-new-user-t${account.toString(36)}` : opts.internalName;
    const directory = db(service);
    directory.prepare("UPDATE people SET admitted_at = ?, email = ?, email_norm = ? WHERE github_id = ?").run(admittedAt, email, email.trim().toLowerCase(), account);
    directory.prepare("INSERT INTO identities (kind, subject, account, label, created_at) VALUES ('email', ?, ?, NULL, ?)").run(email.trim().toLowerCase(), account, admittedAt);
    if (internalName === null) {
      directory.prepare("DELETE FROM internal_accounts WHERE account = ?").run(account);
    } else {
      directory.prepare("UPDATE internal_accounts SET name = ?, created_at = ? WHERE account = ?").run(internalName, admittedAt, account);
      await accountOf(service, account).markInternal(internalName);
    }
    return { ...made, accountNumber: account, email, admittedAt, internalName };
  }

  const cleanup = (service: Service, cookie: string, body: unknown = {}) =>
    service.request("POST", "/admin/synthetic-accounts/cleanup", { headers: { cookie }, body });

  it("deletes an eligible old synthetic account, its internal row and its Account object", async () => {
    const { service, admin } = await world();
    const made = await syntheticInternal(service, admin);
    assert.equal((await chat(service, made.key)).status, 200);
    const response = await cleanup(service, admin);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { olderThanDays: number; eligible: number; attempted: number; deleted: number; remaining: number; accounts: number[]; failures: unknown[] };
    assert.equal(body.olderThanDays, 3);
    assert.equal(body.eligible, 1);
    assert.equal(body.attempted, 1);
    assert.equal(body.deleted, 1);
    assert.equal(body.remaining, 0);
    assert.deepEqual(body.accounts, [made.accountNumber]);
    assert.deepEqual(body.failures, []);
    const directory = db(service);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(made.accountNumber)!.n, 0);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM internal_accounts WHERE account = ?").get(made.accountNumber)!.n, 0);
    assert.notEqual((await chat(service, made.key)).status, 200);
  });

  it("is for admins only and validates the body", async () => {
    const { service, admin } = await world();
    const alice = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await service.request("POST", "/admin/synthetic-accounts/cleanup", { token: alice, body: {} })).status, 401);
    assert.equal((await service.request("GET", "/admin/synthetic-accounts/cleanup", { headers: { cookie: admin } })).status, 405);
    for (const body of [{ keepEmails: "x" }, { keepEmails: [1] }, { exclude: "x" }, { exclude: [0] }, { exclude: [1.5] }, { exclude: ["1"] }, { dryRun: "yes" }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: "25" }]) {
      const response = await cleanup(service, admin, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_request");
    }
  });

  it("dryRun deletes nothing; keepEmails keeps the existing address; a fresh account is not eligible", async () => {
    const { service, admin } = await world();
    const old = await syntheticInternal(service, admin);
    const dry = await cleanup(service, admin, { dryRun: true });
    assert.equal(dry.status, 200);
    const dryBody = (await dry.json()) as { eligible: number; attempted: number; deleted: number; remaining: number; accounts: number[]; dryRun: boolean };
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.eligible, 1);
    assert.equal(dryBody.attempted, 1);
    assert.equal(dryBody.deleted, 0);
    assert.equal(dryBody.remaining, 0);
    assert.deepEqual(dryBody.accounts, []);
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(old.accountNumber)!.n, 1);

    const kept = await cleanup(service, admin, { keepEmails: [`  ${old.email.toUpperCase()}  `] });
    assert.equal(kept.status, 200);
    assert.equal(((await kept.json()) as { eligible: number }).eligible, 0);

    const fresh = await syntheticInternal(service, admin, { admittedAt: service.clock.now - 2 * DAY });
    const freshCleanup = await cleanup(service, admin, { keepEmails: [old.email] });
    assert.equal(freshCleanup.status, 200);
    const freshBody = (await freshCleanup.json()) as { eligible: number; deleted: number };
    assert.equal(freshBody.eligible, 0);
    assert.equal(freshBody.deleted, 0);
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(fresh.accountNumber)!.n, 1);

    // 3-day retention: 2 days stays, 4 days is cleaned. The base world() may already hold an
    // eligible account, so look only at the boundary account in the returned list.
    const boundary = await syntheticInternal(service, admin, { admittedAt: service.clock.now - 4 * DAY });
    const boundaryCleanup = await cleanup(service, admin, { keepEmails: [old.email] });
    assert.equal(boundaryCleanup.status, 200);
    const boundaryBody = (await boundaryCleanup.json()) as { deleted: number; olderThanDays: number; accounts: number[] };
    assert.equal(boundaryBody.olderThanDays, 3);
    assert.ok(boundaryBody.accounts.includes(boundary.accountNumber));
    assert.ok(boundaryBody.deleted >= 1);
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(boundary.accountNumber)!.n, 0);
  });

  it("never returns a normal internal account, and delete still refuses it", async () => {
    const { service, admin } = await world();
    const normal = await internal(service, admin);
    const directory = db(service);
    const old = service.clock.now - 8 * DAY;
    const email = `synthetic-${normal.account.githubId}@synthetic.dl.new`;
    directory.prepare("UPDATE people SET admitted_at = ?, email = ?, email_norm = ? WHERE github_id = ?").run(old, email, email, normal.account.githubId);
    directory.prepare("INSERT INTO identities (kind, subject, account, label, created_at) VALUES ('email', ?, ?, NULL, ?)").run(email, normal.account.githubId, old);
    directory.prepare("UPDATE internal_accounts SET created_at = ? WHERE account = ?").run(old, normal.account.githubId);
    const response = await cleanup(service, admin);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { eligible: number }).eligible, 0);
    const refused = await service.request("POST", `/admin/people/${normal.account.githubId}/delete`, { headers: { cookie: admin }, body: { confirmLogin: normal.account.login } });
    assert.equal(refused.status, 409);
    assert.equal(await errorCode(refused), "internal_account");
    // Even with synthetic: true, the Directory and Account object refuse a non-synthetic internal account.
    const actor = { githubId: ADMIN_ID, login: "owner", now: service.clock.now };
    await assert.rejects(service.directory().deletePerson({ githubId: normal.account.githubId, accounts: [normal.account.githubId], login: normal.account.login, audit: {}, actor, synthetic: true }), InternalAccountError);
    await assert.rejects(accountOf(service, normal.account.githubId).purge({ sids: [], until: service.clock.now, notBefore: 0, synthetic: true }), InternalAccountError);
  });

  it("an unflagged person with an old @synthetic.dl.new identity is eligible; a github identity or other email is not", async () => {
    const { service, admin } = await world();
    // Unflagged: sign in, then replace the GitHub identity with an email identity.
    await service.signIn({ id: 4242, login: "tester" });
    const directory = db(service);
    const old = service.clock.now - 8 * DAY;
    const email = "synthetic-4242@synthetic.dl.new";
    directory.prepare("DELETE FROM identities WHERE account = ?").run(4242);
    directory.prepare("UPDATE people SET admitted_at = ?, email = ?, email_norm = ? WHERE github_id = ?").run(old, email, email, 4242);
    directory.prepare("INSERT INTO identities (kind, subject, account, label, created_at) VALUES ('email', ?, ?, NULL, ?)").run(email, 4242, old);
    const response = await cleanup(service, admin);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { eligible: number; deleted: number; accounts: number[] };
    assert.equal(body.eligible, 1);
    assert.equal(body.deleted, 1);
    assert.deepEqual(body.accounts, [4242]);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(4242)!.n, 0);

    // A github identity on an otherwise synthetic account: not eligible.
    const withGithub = await syntheticInternal(service, admin);
    directory.prepare("INSERT INTO identities (kind, subject, account, label, created_at) VALUES ('github', ?, ?, NULL, ?)").run("999999", withGithub.accountNumber, old);
    // A non-synthetic email: not eligible.
    const otherEmail = await syntheticInternal(service, admin, { email: "someone@example.com" });
    const second = await cleanup(service, admin);
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as { eligible: number }).eligible, 0);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(withGithub.accountNumber)!.n, 1);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(otherEmail.accountNumber)!.n, 1);
  });

  it("exclude skips accounts in the batch and remaining counts only un-attempted candidates", async () => {
    const { service, admin } = await world();
    const made = [await syntheticInternal(service, admin), await syntheticInternal(service, admin), await syntheticInternal(service, admin)];
    const oldest = made.slice().sort((a, b) => a.admittedAt - b.admittedAt || a.accountNumber - b.accountNumber)[0]!;
    const first = await cleanup(service, admin, { limit: 1, exclude: [oldest.accountNumber] });
    const firstBody = (await first.json()) as { eligible: number; attempted: number; deleted: number; remaining: number; accounts: number[] };
    assert.equal(firstBody.eligible, 3);
    assert.equal(firstBody.attempted, 1);
    assert.equal(firstBody.deleted, 1);
    assert.equal(firstBody.remaining, 1);
    assert.ok(!firstBody.accounts.includes(oldest.accountNumber));
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(oldest.accountNumber)!.n, 1);
  });

  it("only synthetic-new-user-<base36> internal names qualify", async () => {
    const { service, admin } = await world();
    const odd = await syntheticInternal(service, admin, { internalName: "synthetic-new-user-not-a-timestamp" });
    const response = await cleanup(service, admin);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { eligible: number }).eligible, 0);
    // The Directory re-check honors keepEmails too: deletePerson with synthetic: true refuses a kept email.
    const kept = await syntheticInternal(service, admin);
    const actor = { githubId: ADMIN_ID, login: "owner", now: service.clock.now };
    await assert.rejects(
      service.directory().deletePerson({ githubId: kept.accountNumber, accounts: [kept.accountNumber], login: kept.account.login, audit: {}, actor, synthetic: true, keepEmails: [kept.email.toUpperCase()] }),
      InternalAccountError,
    );
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(odd.accountNumber)!.n, 1);
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(kept.accountNumber)!.n, 1);
  });

  it("limit caps the slice and reports remaining", async () => {
    const { service, admin } = await world();
    const made = [await syntheticInternal(service, admin), await syntheticInternal(service, admin), await syntheticInternal(service, admin)];
    const first = await cleanup(service, admin, { limit: 2 });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { eligible: number; attempted: number; deleted: number; remaining: number; accounts: number[] };
    assert.equal(firstBody.eligible, 3);
    assert.equal(firstBody.attempted, 2);
    assert.equal(firstBody.deleted, 2);
    assert.equal(firstBody.remaining, 1);
    assert.equal(firstBody.accounts.length, 2);
    const second = await cleanup(service, admin, { limit: 2 });
    const secondBody = (await second.json()) as { eligible: number; attempted: number; deleted: number; remaining: number };
    assert.equal(secondBody.eligible, 1);
    assert.equal(secondBody.attempted, 1);
    assert.equal(secondBody.deleted, 1);
    assert.equal(secondBody.remaining, 0);
    const directory = db(service);
    for (const account of made) assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(account.accountNumber)!.n, 0);
  });

  it("reset still refuses a synthetic internal account; delete works for an old one and refuses a fresh one", async () => {
    const { service, admin } = await world();
    const old = await syntheticInternal(service, admin);
    const fresh = await syntheticInternal(service, admin, { admittedAt: service.clock.now - 1 * DAY });
    const reset = await service.request("POST", `/admin/people/${old.accountNumber}/reset`, { headers: { cookie: admin }, body: { confirmLogin: old.account.login } });
    assert.equal(reset.status, 409);
    assert.equal(await errorCode(reset), "internal_account");
    assert.equal(db(service).prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(old.accountNumber)!.n, 1);

    const freshDelete = await service.request("POST", `/admin/people/${fresh.accountNumber}/delete`, { headers: { cookie: admin }, body: { confirmLogin: fresh.account.login } });
    assert.equal(freshDelete.status, 409);
    assert.equal(await errorCode(freshDelete), "internal_account");

    const deleted = await service.request("POST", `/admin/people/${old.accountNumber}/delete`, { headers: { cookie: admin }, body: { confirmLogin: old.account.login } });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    const directory = db(service);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM people WHERE github_id = ?").get(old.accountNumber)!.n, 0);
    assert.equal(directory.prepare("SELECT COUNT(*) AS n FROM internal_accounts WHERE account = ?").get(old.accountNumber)!.n, 0);
    assert.notEqual((await chat(service, old.key)).status, 200);
  });
});
