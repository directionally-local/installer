import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, MODEL, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserSignIn, dlKeyOrSignIn, forgetDlKey, readDlKey } from "../../../src/laptop/dl-key.js";

type Started = { loginId: string; userCode: string };
type Issued = { key: string; keyId: string };

/** An account on a paid plan holds this many API keys (app.ts PAID_KEYS_MAX). */
const PAID_KEYS_MAX = 100;

async function world() {
  const service = await createService(PAID_VARS, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  const purchase = await buy(service, stripe, "starter", "login@example.com");
  const signedIn = await emailSignIn(service, "login@example.com", purchase.id);
  const account = parseAccountId(signedIn.account.accountId)!;
  return { service, token: signedIn.token, person: service.account(account) };
}

async function approved(service: Service, token: string, deviceName = "fixture-box"): Promise<Started> {
  const response = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName } });
  assert.equal(response.status, 200);
  const started = await response.json() as Started;
  const consent = await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token });
  assert.equal(consent.status, 200);
  return started;
}

const poll = (service: Service, started: Started) => service.request("POST", "/v1/cli-login/poll", { body: { loginId: started.loginId } });
async function issued(service: Service, started: Started): Promise<Issued> {
  const response = await poll(service, started);
  assert.equal(response.status, 200);
  const result = await response.json() as Issued;
  assert.match(result.key, /^dl_sk_/);
  return result;
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", {
  token: key, headers: { "user-agent": "opencode/1.2" }, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] },
});

describe("CLI login issuance", () => {
  it("supports more than five same-device logins without changing the paid key cap", async () => {
    const { service, token, person } = await world();
    const keys: Issued[] = [];
    for (let cycle = 0; cycle < 8; cycle++) keys.push(await issued(service, await approved(service, token)));
    assert.equal(new Set(keys.map((key) => key.keyId)).size, 8);
    assert.equal(new Set(keys.map((key) => key.key)).size, 8);
    const stored = await person.listKeys();
    assert.equal(stored.length, 8);
    assert.ok(stored.some((key: { name: string }) => key.name === "dl on fixture-box (8)"));
    assert.ok(stored.every((key: object) => !("key" in key)));
    assert.equal((await chat(service, keys[0]!.key)).status, 200, "older unrelated sessions still work");
  });

  it("reuses a revoked name, keeps unrelated keys and invalidates only the revoked key", async () => {
    const { service, token, person } = await world();
    const unrelated = await issued(service, await approved(service, token, "other-box"));
    for (let cycle = 0; cycle < 8; cycle++) {
      const key = await issued(service, await approved(service, token));
      assert.equal((await person.listKeys()).find((row: { id: string }) => row.id === key.keyId).name, "dl on fixture-box");
      assert.equal((await service.request("DELETE", `/web/api-keys/${key.keyId}`, { token })).status, 200);
      assert.equal(person.ctx.storage.sql.exec("SELECT 1 FROM server_keys WHERE id = ?", key.keyId).toArray().length, 0);
      assert.equal((await chat(service, key.key)).status, 401);
    }
    assert.equal(await person.keyCount("tool"), 1);
    assert.equal((await chat(service, unrelated.key)).status, 200);
  });

  it("allocates around both server and tool names, and retains explicit-name rejection", async () => {
    const { service, token, person } = await world();
    assert.equal((await person.createKey({ name: "dl on fixture-box", now: service.clock.now, kind: "server" })).ok, true);
    assert.equal((await person.createKey({ name: "dl on fixture-box (2)", now: service.clock.now, kind: "tool" })).ok, true);
    const key = await issued(service, await approved(service, token));
    assert.equal((await person.listKeys()).find((row: { id: string }) => row.id === key.keyId).name, "dl on fixture-box (3)");
    const duplicate = await service.request("POST", "/web/api-keys", { token, body: { name: "dl on fixture-box" } });
    assert.equal(await errorCode(duplicate), "key_name_taken");
    assert.equal((await person.listKeys()).length, 3);
  });

  it("serializes concurrent same-name account inserts and enforces the cap atomically", async () => {
    const { service, person } = await world();
    const input = { name: "parallel", now: service.clock.now, kind: "tool" as const, max: 3, format: "dl_sk" as const };
    const results = await Promise.all(Array.from({ length: 8 }, () => person.createKey({ ...input, autoName: true })));
    assert.equal(results.filter((result: { ok: boolean }) => result.ok).length, 3);
    assert.ok(results.filter((result: { ok: boolean }) => !result.ok).every((result: { code: string }) => result.code === "key_limit_reached"));
    assert.equal(await person.keyCount("tool"), 3);
    assert.equal(new Set((await person.listKeys()).map((key: { name: string }) => key.name)).size, 3);
  });

  it("returns a duplicate result rather than SQL failure for concurrent explicit names", async () => {
    const { service, person } = await world();
    const results = await Promise.all(Array.from({ length: 3 }, () => person.createKey({ name: "explicit", now: service.clock.now, kind: "tool", max: 10 })));
    assert.equal(results.filter((result: { ok: boolean }) => result.ok).length, 1);
    assert.ok(results.filter((result: { ok: boolean }) => !result.ok).every((result: { code: string }) => result.code === "key_name_taken"));
  });

  it("issues distinct keys for concurrent same-device logins", async () => {
    const { service, token, person } = await world();
    const starts = await Promise.all(Array.from({ length: 6 }, () => approved(service, token)));
    const keys = await Promise.all(starts.map((start) => issued(service, start)));
    assert.equal(new Set(keys.map((key) => key.keyId)).size, 6);
    assert.equal(new Set((await person.listKeys()).map((key: { name: string }) => key.name)).size, 6);
  });

  it("hands one approval to at most one concurrent poll, and never accepts a second browser decision", async () => {
    const { service, token, person } = await world();
    const start = await approved(service, token);
    const decisions = await Promise.all(["approve", "deny"].map((decision) => service.request("POST", `/web/cli-login/${start.userCode}/${decision}`, { token })));
    for (const response of decisions) assert.equal(await errorCode(response), "cli_login_decided");
    const responses = await Promise.all(Array.from({ length: 5 }, () => poll(service, start)));
    assert.equal(responses.filter((response) => response.status === 200).length, 1);
    for (const response of responses.filter((response) => response.status !== 200)) {
      assert.ok(["slow_down", "expired_token"].includes(await errorCode(response)));
    }
    assert.equal(await person.keyCount("tool"), 1);
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
  });

  it("accepts only one of two concurrent browser approvals", async () => {
    const { service, token, person } = await world();
    const response = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl" } });
    const start = await response.json() as Started;
    const approvals = await Promise.all(Array.from({ length: 2 }, () => service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token })));
    assert.deepEqual(approvals.map((approval) => approval.status).sort(), [200, 409]);
    await issued(service, start);
    assert.equal(await person.keyCount("tool"), 1);
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
  });

  it("preserves approval on a real cap refusal, so retry after revocation works", async () => {
    const { service, token, person } = await world();
    for (let index = 0; index < PAID_KEYS_MAX; index++) {
      const response = await service.request("POST", "/web/api-keys", { token, body: { name: `existing-${index}` } });
      assert.equal(response.status, 201);
    }
    const start = await approved(service, token);
    const refused = await poll(service, start);
    assert.equal(refused.status, 409);
    assert.equal(await errorCode(refused), "key_limit_reached");
    assert.equal(await person.keyCount("tool"), PAID_KEYS_MAX);
    assert.equal(await errorCode(await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token })), "cli_login_decided");
    const [old] = await person.listKeys();
    await person.revokeKey(old.id, "tool");
    await issued(service, start);
    assert.equal(await person.keyCount("tool"), PAID_KEYS_MAX);
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
  });

  it("does not consume approval when response metadata fails before any issuance", async () => {
    const { service, token, person } = await world();
    const start = await approved(service, token);
    const directory = service.namespaces.DIRECTORY!.getByName("directory") as { identities: (...args: unknown[]) => Promise<unknown> };
    const original = directory.identities.bind(directory);
    directory.identities = async () => { throw new Error("fixture metadata unavailable"); };
    await assert.rejects(poll(service, start), /fixture metadata unavailable/);
    assert.equal(await person.keyCount("tool"), 0);
    directory.identities = original;
    await issued(service, start);
    assert.equal(await person.keyCount("tool"), 1);
  });

  it("fails closed after an unknown issuance outcome, without recovering a secret or minting twice", async () => {
    const { service, token, person } = await world();
    const start = await approved(service, token);
    const original = person.createKey.bind(person);
    person.createKey = async (input: unknown) => {
      await original(input);
      throw new Error("fixture RPC response lost");
    };
    await assert.rejects(poll(service, start), /fixture RPC response lost/);
    person.createKey = original;
    assert.equal(await person.keyCount("tool"), 1);
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
    assert.equal(await person.keyCount("tool"), 1);
  });

  it("preserves approval when key eligibility preflight fails before the account RPC", async () => {
    const { service, token, person } = await world();
    const start = await approved(service, token);
    const original = person.paidPlan.bind(person);
    let calls = 0;
    person.paidPlan = async (now: number) => {
      if (++calls === 2) throw new Error("fixture preflight unavailable");
      return original(now);
    };
    await assert.rejects(poll(service, start), /fixture preflight unavailable/);
    person.paidPlan = original;
    assert.equal(await person.keyCount("tool"), 0);
    await issued(service, start);
    assert.equal(await person.keyCount("tool"), 1);
  });

  it("returns the only secret even if consent cleanup fails, and never issues again", async () => {
    const { service, token, person } = await world();
    const start = await approved(service, token);
    const auth = service.namespaces.AUTH!.getByName("auth") as { finishCliLogin: (...args: unknown[]) => Promise<void> };
    const original = auth.finishCliLogin.bind(auth);
    auth.finishCliLogin = async () => { throw new Error("fixture cleanup unavailable"); };
    const key = await issued(service, start);
    auth.finishCliLogin = original;
    assert.equal((await chat(service, key.key)).status, 200);
    assert.equal(await errorCode(await poll(service, start)), "slow_down");
    assert.equal(await person.keyCount("tool"), 1);
    const view = await service.request("GET", `/web/cli-login/${start.userCode}`, { token });
    assert.equal((await view.json() as { status: string }).status, "approved", "internal issuing status is not a new browser API state");
    assert.equal(await errorCode(await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token })), "cli_login_decided");
    service.clock.now += 11 * 60_000;
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
    assert.equal(await person.keyCount("tool"), 1);
  });

  it("does not lose an issued secret to funnel telemetry failure", async () => {
    const { service, token, person } = await world();
    const start = await approved(service, token);
    const directory = service.namespaces.DIRECTORY!.getByName("directory") as { funnelEvent: (...args: unknown[]) => Promise<unknown> };
    const original = directory.funnelEvent.bind(directory);
    directory.funnelEvent = async () => { throw new Error("fixture funnel unavailable"); };
    const key = await issued(service, start);
    directory.funnelEvent = original;
    assert.equal((await chat(service, key.key)).status, 200);
    assert.equal(await person.keyCount("tool"), 1);
    assert.equal(await errorCode(await poll(service, start)), "expired_token");
  });

  it("does not allow explicit-key callers to enable automatic names in request JSON", async () => {
    const { service, token, person } = await world();
    const make = () => service.request("POST", "/web/api-keys", { token, body: { name: "explicit", autoName: true, cliIssuance: true } });
    assert.equal((await make()).status, 201);
    assert.equal(await errorCode(await make()), "key_name_taken");
    assert.equal(await person.keyCount("tool"), 1);
  });

  it("round-trips logout, browser sign-in, 0600 persistence and a mock launch across eight cycles", async (t) => {
    const { service, token, person } = await world();
    const home = await mkdtemp(join(tmpdir(), "cli-issuance-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, XDG_CONFIG_HOME: home };
    const path = join(home, "directionallylocal", "dl-key.json");
    const output: string[] = [];
    const io = { out: (text: string) => output.push(text), err: (text: string) => output.push(text) };
    const bridge = async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      const response = await service.request("POST", route, { body: JSON.parse(String(init.body)) });
      if (route.endsWith("/start")) {
        const start = await response.clone().json() as Started;
        assert.equal((await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token })).status, 200);
      }
      return response;
    };
    const ids = new Set<string>();
    for (let cycle = 0; cycle < 8; cycle++) {
      await forgetDlKey(env, path);
      assert.equal(await readDlKey(env, path), undefined);
      const key = await browserSignIn(io, {
        env, path, deviceName: "fixture-box", headless: true, image: null, intro: false, spin: false,
        fetch: bridge, now: () => service.clock.now, sleep: async (ms) => { service.clock.now += ms; },
      });
      assert.ok(key);
      assert.ok(key.keyId);
      ids.add(key.keyId);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      const saved = await readDlKey(env, path);
      assert.ok(saved?.key === key.key, "fresh key persisted intact");
      const launch = await dlKeyOrSignIn(io, { env, path, interactive: false, fetch: async () => assert.fail("saved-key launch must not log in again") });
      assert.ok(launch);
      assert.equal((await chat(service, launch.key)).status, 200);
      assert.ok(output.every((line) => !line.includes(key.key)), "sign-in never prints a raw key");
    }
    assert.equal(ids.size, 8);
    assert.equal(await person.keyCount("tool"), 8, "logout does not silently revoke another working key");
  });

  it("keeps long device labels within 64 characters under collisions", async () => {
    const { service, token, person } = await world();
    for (let cycle = 0; cycle < 7; cycle++) await issued(service, await approved(service, token, "x".repeat(60)));
    const names = (await person.listKeys()).map((key: { name: string }) => key.name);
    assert.equal(new Set(names).size, 7);
    assert.ok(names.every((name: string) => name.length <= 64));
  });
});
