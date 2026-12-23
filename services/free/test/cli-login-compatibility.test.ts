import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, MODEL, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { formatApiKey, parseAccountId } from "../src/accounts.js";
import { randomToken, sha256Hex } from "../../shared/src/auth.js";
import { CLI_LOGIN_INTERVAL_S, PAID_AUTH_SCHEMA, prunePaidAuth } from "../src/paid-auth.js";

/** Frozen compatibility adapters from PR base 5e36d566ac283fa56a866a2931eb1e6b6341c10e.
 * Legacy Auth poll and Account issuance retain the base's SQL/await behavior. The private #row
 * read is bridged through SQL, and best-effort funnel telemetry is omitted. Legacy Worker poll
 * retains consume-on-poll + five-name retry control flow; the unchanged explicit-name HTTP
 * key API supplies eligibility/response formatting. This is NOT a full old Worker runtime or
 * a staging/production proof. Keeping these adapters frozen makes protocol regressions visible.
 */
async function legacyAuthPoll(auth: any, input: { loginId: string; now: number }): Promise<any> {
  const sql = auth.ctx.storage.sql;
  const hash = await sha256Hex(input.loginId);
  const row = sql.exec("SELECT * FROM cli_logins WHERE login_hash = ?", hash).toArray()[0];
  if (!row || row.expires_at <= input.now) return { status: "expired" };
  if (row.status === "denied") {
    sql.exec("DELETE FROM cli_logins WHERE login_hash = ?", hash);
    return { status: "denied" };
  }
  if (row.status === "approved" && row.account !== null) {
    sql.exec("DELETE FROM cli_logins WHERE login_hash = ?", hash);
    const tryClaim = row.try_key_hash === null ? null : row.try_claim === "claimed" ? "claimed" : "refused";
    return { status: "approved", account: row.account, tool: row.tool, deviceName: row.device_name, tryClaim };
  }
  const tooSoon = row.last_poll_at !== null && input.now - row.last_poll_at < CLI_LOGIN_INTERVAL_S * 1000 - 250;
  sql.exec("UPDATE cli_logins SET last_poll_at = ? WHERE login_hash = ?", input.now, hash);
  return { status: tooSoon ? "slow_down" : "pending" };
}

async function legacyAccountCreate(person: any, input: any): Promise<any> {
  const sql = person.ctx.storage.sql;
  const row = sql.exec("SELECT * FROM account LIMIT 1").toArray()[0];
  if (!row) return { ok: false, code: "not_invited" };
  if (row.status === "blocked") return { ok: false, code: "blocked" };
  if (row.status === "suspended") return { ok: false, code: "suspended" };
  const kind = input.kind ?? "server";
  const max = input.max ?? 5;
  if ((await person.keyCount(kind)) >= max) return { ok: false, code: "key_limit_reached", max };
  if (sql.exec("SELECT 1 FROM server_keys WHERE name = ?", input.name).toArray().length > 0) return { ok: false, code: "key_name_taken" };
  const id = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const secret = randomToken();
  const format = input.format ?? "dlk";
  const hint = format === "dl_sk" ? secret.slice(-4) : null;
  sql.exec("INSERT INTO server_keys (id, name, key_hash, created_at, kind, format, hint) VALUES (?, ?, ?, ?, ?, ?, ?)", id, input.name, await sha256Hex(secret), input.now, kind, format, hint);
  const key = format === "dl_sk" ? formatApiKey(row.github_id, id, secret) : `dlk_${row.github_id}_${id}_${secret}`;
  return { ok: true, key, view: { id, name: input.name, kind, createdAt: input.now, lastUsedAt: null, lastTool: null, format, hint } };
}

async function legacyWorkerPoll(service: Service, auth: any, token: string, start: Started): Promise<Response> {
  const polled = await auth.pollCliLogin({ loginId: start.loginId, now: service.clock.now });
  if (polled.status !== "approved") return new Response(JSON.stringify(polled), { status: polled.status === "expired" ? 410 : 429 });
  const toolName = polled.tool === "claude-code" ? "dl claude" : polled.tool === "dl" ? "dl" : `dl ${polled.tool}`;
  const base = `${toolName}${polled.deviceName ? ` on ${polled.deviceName}` : ""}`.slice(0, 56);
  let made: Response | undefined;
  for (let attempt = 1; attempt <= 5; attempt++) {
    made = await service.request("POST", "/web/api-keys", { token, body: { name: attempt === 1 ? base : `${base} (${attempt})` } });
    if (made.status !== 409 || await errorCode(made.clone()) !== "key_name_taken") break;
  }
  if (!made || made.status !== 201) return made!;
  return new Response(await made.text(), { status: 200 });
}

type Started = { loginId: string; userCode: string };
async function world() {
  const service = await createService(PAID_VARS, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  const purchase = await buy(service, stripe, "starter", "compat@example.com");
  const signedIn = await emailSignIn(service, "compat@example.com", purchase.id);
  const account = parseAccountId(signedIn.account.accountId)!;
  const person = service.account(account);
  const auth = service.namespaces.AUTH!.getByName("auth") as any;
  return { service, token: signedIn.token, person, auth };
}
async function approve(service: Service, token: string): Promise<Started> {
  const response = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "fixture-box" } });
  assert.equal(response.status, 200);
  const start = await response.json() as Started;
  assert.equal((await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token })).status, 200);
  return start;
}
const poll = (service: Service, start: Started) => service.request("POST", "/v1/cli-login/poll", { body: { loginId: start.loginId } });
const count = (auth: any, table: string) => auth.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0].n as number;

function useOldAuth(auth: any) {
  // Actual absence, not an old method returning a modern capability result. Removing the new
  // table also proves this path does not accidentally depend on the additive schema.
  auth.claimCliLogin = undefined;
  auth.finishCliLogin = undefined;
  auth.pollCliLogin = (input: { loginId: string; now: number }) => legacyAuthPoll(auth, input);
  auth.ctx.storage.sql.exec("DROP TABLE cli_login_issuance");
}
function useOldAccount(person: any) {
  person.cliKeyIssuanceVersion = undefined;
  person.createCliKey = undefined;
  person.createKey = (input: unknown) => legacyAccountCreate(person, input);
}

describe("CLI login mixed-version compatibility", () => {
  for (const worker of ["old", "new"] as const) for (const authVersion of ["old", "new"] as const) for (const accountVersion of ["old", "new"] as const) {
    it(`${worker} Worker / ${authVersion} Auth / ${accountVersion} Account: old flow works or new flow refuses before issuance`, async () => {
      const { service, token, person, auth } = await world();
      const occupied = await person.createKey({ name: "dl on fixture-box", now: service.clock.now, kind: "tool", format: "dl_sk", max: 10 });
      assert.ok(occupied.ok);
      const start = await approve(service, token);
      const restoreAuth = { claim: auth.claimCliLogin.bind(auth), finish: auth.finishCliLogin.bind(auth), poll: auth.pollCliLogin.bind(auth) };
      const restoreAccount = { version: person.cliKeyIssuanceVersion.bind(person), create: person.createCliKey.bind(person), key: person.createKey.bind(person) };
      if (authVersion === "old") useOldAuth(auth);
      if (accountVersion === "old") useOldAccount(person);
      const response = worker === "old" ? await legacyWorkerPoll(service, auth, token, start) : await poll(service, start);
      const gated = worker === "new" && (authVersion === "old" || accountVersion === "old");
      assert.equal(response.status, gated ? 503 : 200);
      assert.equal(await person.keyCount("tool"), gated ? 1 : 2);
      if (gated) {
        assert.equal(await errorCode(response), "login_upgrading");
        assert.equal(count(auth, "cli_logins"), 1, "the same approved bearer remains usable, no key created");
        // Finish the simulated version transition, then retry this exact approval.
        if (authVersion === "old") {
          for (const ddl of PAID_AUTH_SCHEMA.filter((statement) => statement.includes("CREATE TABLE IF NOT EXISTS cli_login_issuance"))) auth.ctx.storage.sql.exec(ddl);
          auth.claimCliLogin = restoreAuth.claim;
          auth.finishCliLogin = restoreAuth.finish;
          auth.pollCliLogin = restoreAuth.poll;
        }
        person.cliKeyIssuanceVersion = restoreAccount.version;
        person.createCliKey = restoreAccount.create;
        person.createKey = restoreAccount.key;
        assert.equal((await poll(service, start)).status, 200);
      }
      assert.equal(await person.keyCount("tool"), 2);
      assert.equal(count(auth, "cli_logins"), 0);
      if (authVersion === "new" || gated) assert.equal(count(auth, "cli_login_issuance"), 0);
      assert.equal((await service.request("POST", "/v1/chat/completions", { token: occupied.key, headers: { "user-agent": "opencode/1.2" }, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } })).status, 200);
    });
  }

  it("old Worker cap refusal on new Auth consumes once, never leaves a claim stuck", async () => {
    const { service, token, person, auth } = await world();
    for (let index = 0; index < 100; index++) assert.ok((await person.createKey({ name: `cap-${index}`, now: service.clock.now, kind: "tool", max: 100 })).ok);
    const start = await approve(service, token);
    const response = await legacyWorkerPoll(service, auth, token, start);
    assert.equal(await errorCode(response), "key_limit_reached");
    assert.equal(count(auth, "cli_logins"), 0);
    assert.equal(count(auth, "cli_login_issuance"), 0);
    assert.equal((await auth.pollCliLogin({ loginId: start.loginId, now: service.clock.now })).status, "expired");
    assert.equal(await person.keyCount("tool"), 100);
  });

  it("legacy Auth reads a persisted new claim as expired after rollback, never pending or approved", async () => {
    const { service, token, person, auth } = await world();
    const start = await approve(service, token);
    const input = { loginId: start.loginId, now: service.clock.now };
    assert.equal((await auth.claimCliLogin(input)).status, "approved");
    assert.equal(count(auth, "cli_logins"), 0);
    assert.equal(count(auth, "cli_login_issuance"), 1);
    // Repeated old-code polls over this exact persisted database see no legacy row.
    for (let repeat = 0; repeat < 3; repeat++) assert.equal((await legacyAuthPoll(auth, input)).status, "expired");
    assert.equal((await auth.pollCliLogin(input)).status, "expired", "new Auth preserves the old Worker contract too");
    assert.equal((await auth.claimCliLogin(input)).status, "slow_down", "only the new protocol can observe in-flight work");
    assert.equal(await person.keyCount("tool"), 0);
    service.clock.now += 11 * 60_000;
    prunePaidAuth(auth.ctx.storage.sql, service.clock.now);
    assert.equal(count(auth, "cli_login_issuance"), 0);
  });

  it("known no-key recovery restores a legacy-readable approval during rollback", async () => {
    const { service, token, person, auth } = await world();
    const start = await approve(service, token);
    const claim = await auth.claimCliLogin({ loginId: start.loginId, now: service.clock.now });
    assert.equal(claim.status, "approved");
    await auth.finishCliLogin({ loginId: start.loginId, claimId: claim.claimId, retry: true });
    assert.equal(count(auth, "cli_logins"), 1);
    assert.equal(count(auth, "cli_login_issuance"), 0);
    useOldAuth(auth);
    assert.equal((await legacyWorkerPoll(service, auth, token, start)).status, 200);
    assert.equal(await person.keyCount("tool"), 1);
    assert.equal((await legacyAuthPoll(auth, { loginId: start.loginId, now: service.clock.now })).status, "expired");
  });

  it("does not downgrade issuance if Account rolls back after capability negotiation", async () => {
    const { service, token, person, auth } = await world();
    const start = await approve(service, token);
    person.cliKeyIssuanceVersion = async () => {
      person.createCliKey = undefined;
      return 1;
    };
    await assert.rejects(poll(service, start), /createCliKey/);
    assert.equal(await person.keyCount("tool"), 0);
    assert.equal(count(auth, "cli_logins"), 0, "an ambiguous version/RPC race fails closed");
    assert.equal(count(auth, "cli_login_issuance"), 0);
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
  });

  it("legacy user-code collision during recovery rolls back the move, never overwrites another login", async () => {
    const { service, token, person, auth } = await world();
    const start = await approve(service, token);
    const claim = await auth.claimCliLogin({ loginId: start.loginId, now: service.clock.now });
    assert.equal(claim.status, "approved");
    const otherHash = await sha256Hex(randomToken());
    // An old Auth does not know the claim table when reserving its next user code.
    auth.ctx.storage.sql.exec("INSERT INTO cli_logins (login_hash, user_code, tool, device_name, status, account, created_at, expires_at, last_poll_at, try_key_hash, try_claim) SELECT ?, user_code, tool, device_name, 'pending', NULL, created_at, expires_at, last_poll_at, try_key_hash, try_claim FROM cli_login_issuance", otherHash);
    await assert.rejects(auth.finishCliLogin({ loginId: start.loginId, claimId: claim.claimId, retry: true }), /UNIQUE/);
    assert.equal(count(auth, "cli_logins"), 1);
    assert.equal(count(auth, "cli_login_issuance"), 1, "transaction rolls back, leaving original claim guarded");
    assert.equal(auth.ctx.storage.sql.exec("SELECT login_hash FROM cli_logins").toArray()[0].login_hash, otherHash);
    assert.equal((await legacyAuthPoll(auth, { loginId: start.loginId, now: service.clock.now })).status, "expired");
    assert.equal(await person.keyCount("tool"), 0);
  });

  it("stale completion cannot release or consume a newer claim for the same login", async () => {
    const { service, token, person, auth } = await world();
    const start = await approve(service, token);
    const input = { loginId: start.loginId, now: service.clock.now };
    const first = await auth.claimCliLogin(input);
    assert.equal(first.status, "approved");
    await auth.finishCliLogin({ loginId: start.loginId, claimId: first.claimId, retry: true });
    const second = await auth.claimCliLogin(input);
    assert.equal(second.status, "approved");
    assert.notEqual(first.claimId, second.claimId);
    await auth.finishCliLogin({ loginId: start.loginId, claimId: first.claimId, retry: true });
    await auth.finishCliLogin({ loginId: start.loginId, claimId: first.claimId, retry: false });
    assert.equal(count(auth, "cli_logins"), 0);
    assert.equal(count(auth, "cli_login_issuance"), 1);
    assert.equal(auth.ctx.storage.sql.exec("SELECT claim_id FROM cli_login_issuance").toArray()[0].claim_id, second.claimId);
    assert.equal((await auth.claimCliLogin(input)).status, "slow_down");
    await auth.finishCliLogin({ loginId: start.loginId, claimId: second.claimId, retry: false });
    assert.equal((await auth.claimCliLogin(input)).status, "expired");
    assert.equal(await person.keyCount("tool"), 0);
  });

  it("only one old/new protocol poll may consume the same approval", async () => {
    const { service, token, person, auth } = await world();
    const start = await approve(service, token);
    const input = { loginId: start.loginId, now: service.clock.now };
    const results = await Promise.all([auth.claimCliLogin(input), auth.pollCliLogin(input), auth.claimCliLogin(input), auth.pollCliLogin(input)]);
    assert.equal(results.filter((result: { status: string }) => result.status === "approved").length, 1);
    assert.equal(await person.keyCount("tool"), 0);
    assert.equal(count(auth, "cli_logins"), 0);
    assert.ok(count(auth, "cli_login_issuance") <= 1);
  });
});
