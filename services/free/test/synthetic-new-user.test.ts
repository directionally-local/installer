import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_MODEL,
  classifyPlans,
  accountNumberFromToken,
  extractCode,
  generateEmail,
  nextState,
  parseArgs,
  runCheck,
  runCleanup,
  runCli,
  runOnce,
  safeDetail,
} from "../scripts/synthetic-new-user.mjs";

/**
 * ENG-981: the synthetic new-user health check. Each fake endpoint asserts what the script
 * asked for (auth headers, origin header, bodies) and returns the real shape from services/free.
 */

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const API = "https://api.test.dl.new";
const SITE = "https://site.test.dl.new";
const ADMIN = "admin-token-dummy";
const WEBHOOK = "https://hooks.test.invalid/services/T000/B000/XXXX";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

interface FakeOptions {
  available?: boolean;
  capacityFull?: boolean;
  plansStatus?: number;
  plansBody?: any;
  loginStatus?: number;
  loginResponses?: Array<{ status: number; body?: any; headers?: Record<string, string> }>;
  loginRateLimitedForever?: boolean;
  verifyStatus?: number;
  verifyBody?: any;
  keyStatus?: number;
  keyBody?: any;
  keyResponses?: Array<{ status: number; body?: any }>;
  listKeysStatus?: number;
  listKeysBody?: any;
  listKeys?: Array<{ id: string; name: string }>;
  deleteKeyStatus?: number;
  deleteKeyBody?: any;
  chatStatus?: number;
  chatBody?: any;
  chatResponses?: Array<{ status: number; body?: any }>;
  chatThrows?: boolean;
  internalStatus?: number;
  existingChatStatus?: number;
  existingChatBody?: any;
  revokeStatus?: number;
  cleanupStatus?: number;
  cleanupResponses?: Array<{ status: number; body?: any; headers?: Record<string, string> }>;
}

function fakeApi(overrides: FakeOptions = {}) {
  const calls: Recorded[] = [];
  const issuedKey = "dl_sk_test_dummy_key_123";
  // A web session JWT whose `sub` is the numeric account number the admin people routes key on.
  const accountNumber = 1125899906842625;
  const webToken = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ typ: "web", sub: String(accountNumber) })).replace(/=+$/, "")}.sig`;
  const accountId = "acct_test_dummy";
  const code = "123456";
  const fetchImpl = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: url.pathname + url.search, method: init.method ?? "GET", headers, body });
    const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extraHeaders } });

    if (url.pathname === "/web/plans") {
      if (overrides.plansStatus !== undefined) return json(overrides.plansBody ?? {}, overrides.plansStatus);
      if (overrides.plansBody !== undefined) return json(overrides.plansBody, 200);
      return json({ freePlan: { available: overrides.available ?? true, capacityFull: overrides.capacityFull ?? false } });
    }
    if (url.pathname === "/admin/session") {
      if (body?.refresh_token !== "refresh-dummy") return json({ error: { code: "invalid_grant", message: "bad refresh" } }, 401);
      return json({ access_token: ADMIN, token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/admin/e2e/login-code") {
      if (headers.authorization !== `Bearer ${ADMIN}`) return json({ error: { code: "unauthorized", message: "bad admin" } }, 401);
      if (overrides.loginRateLimitedForever) return json({ error: { code: "rate_limited", message: "Too many requests." } }, 429, { "retry-after": "1" });
      if (overrides.loginResponses && overrides.loginResponses.length > 0) {
        const next = overrides.loginResponses.shift()!;
        return json(next.body ?? {}, next.status, next.headers);
      }
      if (overrides.loginStatus !== undefined) return json({ error: { code: "login_failed", message: "nope" } }, overrides.loginStatus);
      return json({ code });
    }
    if (url.pathname === "/web/auth/email/verify") {
      if (headers.origin !== SITE) return json({ error: { code: "bad_origin", message: "origin" } }, 403);
      if (overrides.verifyStatus !== undefined) return json(overrides.verifyBody ?? {}, overrides.verifyStatus);
      if (overrides.verifyBody !== undefined) return json(overrides.verifyBody, 200);
      if (body?.code !== code) return json({ error: { code: "invalid_code", message: "bad code" } }, 400);
      return json({ token: webToken, account: { accountId } });
    }
    if (url.pathname === "/web/api-keys" && (init.method ?? "GET") === "GET") {
      if (headers.authorization !== `Bearer ${webToken}`) return json({ error: { code: "unauthorized", message: "bad session" } }, 401);
      if (overrides.listKeysStatus !== undefined) return json(overrides.listKeysBody ?? {}, overrides.listKeysStatus);
      if (overrides.listKeysBody !== undefined) return json(overrides.listKeysBody, 200);
      return json({ keys: overrides.listKeys ?? [], max: 10 });
    }
    if (url.pathname === "/web/api-keys") {
      if (headers.authorization !== `Bearer ${webToken}`) return json({ error: { code: "unauthorized", message: "bad session" } }, 401);
      if (overrides.keyResponses && overrides.keyResponses.length > 0) {
        const next = overrides.keyResponses.shift()!;
        return json(next.body ?? {}, next.status);
      }
      if (overrides.keyStatus !== undefined) return json(overrides.keyBody ?? {}, overrides.keyStatus);
      if (overrides.keyBody !== undefined) return json(overrides.keyBody, 201);
      return json({ key: issuedKey, id: "key_test_dummy" }, 201);
    }
    if (url.pathname === "/v1/chat/completions") {
      if (headers.authorization !== `Bearer ${issuedKey}`) return json({ error: { code: "unauthorized", message: "bad key" } }, 401);
      if (overrides.chatThrows) throw new Error("chat socket exploded");
      if (overrides.chatResponses && overrides.chatResponses.length > 0) {
        const next = overrides.chatResponses.shift()!;
        return json(next.body ?? {}, next.status);
      }
      if (overrides.chatStatus !== undefined) return json(overrides.chatBody ?? {}, overrides.chatStatus);
      if (overrides.chatBody !== undefined) return json(overrides.chatBody, 200);
      return json({ choices: [{ message: { content: "" } }] });
    }
    if (url.pathname.startsWith("/web/api-keys/") && (init.method ?? "GET") === "DELETE") {
      if (headers.authorization !== `Bearer ${webToken}`) return json({ error: { code: "unauthorized", message: "bad session" } }, 401);
      if (overrides.revokeStatus !== undefined) return json({ error: { code: "boom", message: "revoke failed" } }, overrides.revokeStatus);
      if (overrides.deleteKeyStatus !== undefined) return json(overrides.deleteKeyBody ?? { error: { code: "boom", message: "delete failed" } }, overrides.deleteKeyStatus);
      return json({ revoked: true });
    }
    if (url.pathname === `/admin/people/${accountNumber}/internal`) {
      if (headers.authorization !== `Bearer ${ADMIN}`) return json({ error: { code: "unauthorized", message: "bad admin" } }, 401);
      if (overrides.internalStatus !== undefined) return json({ error: { code: "boom", message: "internal failed" } }, overrides.internalStatus);
      return json({ ok: true });
    }
    if (url.pathname === "/admin/synthetic-accounts/cleanup") {
      if (headers.authorization !== `Bearer ${ADMIN}`) return json({ error: { code: "unauthorized", message: "bad admin" } }, 401);
      if (overrides.cleanupResponses && overrides.cleanupResponses.length > 0) {
        const next = overrides.cleanupResponses.shift()!;
        return json(next.body ?? {}, next.status, next.headers);
      }
      if (overrides.cleanupStatus !== undefined) return json({ error: { code: "boom", message: "cleanup failed" } }, overrides.cleanupStatus);
      return json({ olderThanDays: 3, eligible: 0, attempted: 0, deleted: 0, remaining: 0, accounts: [], failures: [] });
    }
    return json({ error: { code: "not_found", message: "no route" } }, 404);
  };
  const cleanupCalls = () => calls.filter((c) => c.url === "/admin/synthetic-accounts/cleanup");
  return { calls, cleanupCalls, fetchImpl, issuedKey, webToken, code, accountId, accountNumber, keyId: "key_test_dummy", keyResponses: overrides.keyResponses ?? [] };
}

function baseOptions(fake: ReturnType<typeof fakeApi>, extra: Record<string, unknown> = {}) {
  return {
    apiBase: API,
    siteUrl: SITE,
    adminToken: ADMIN,
    email: "synthetic-test-abcdef@synthetic.dl.new",
    timeoutMs: 5000,
    fetchImpl: fake.fetchImpl,
    now: NOW,
    ...extra,
  };
}

describe("ENG-981 synthetic new-user: pure helpers", () => {
  it("parseArgs parses every flag and rejects unknown or empty values", () => {
    const args = parseArgs([
      "--api-base=https://a.example",
      "--site-url=https://s.example",
      "--email-domain=example.test",
      "--existing-email=keep@example.test",
      "--state-file=/tmp/state.json",
      "--log-file=/tmp/runs.jsonl",
      "--webhook-file=/tmp/hook",
      "--dry-run",
      "--json",
    ]);
    assert.equal(args.apiBase, "https://a.example");
    assert.equal(args.siteUrl, "https://s.example");
    assert.equal(args.emailDomain, "example.test");
    assert.equal(args.existingEmail, "keep@example.test");
    assert.equal(args.stateFile, "/tmp/state.json");
    assert.equal(args.logFile, "/tmp/runs.jsonl");
    assert.equal(args.webhookFile, "/tmp/hook");
    assert.equal(args.dryRun, true);
    assert.equal(args.json, true);
    assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
    assert.throws(() => parseArgs(["--api-base="]), /requires a value/);
  });

  it("generateEmail has the expected format, no plus tag, and is unique", () => {
    const a = generateEmail(NOW, "a1b2c3");
    assert.equal(a, `synthetic-${Math.floor(NOW).toString(36)}-a1b2c3@synthetic.dl.new`);
    assert.ok(!a.includes("+"));
    assert.match(a, /^synthetic-[0-9a-z]+-[0-9a-f]{6}@synthetic\.dl\.new$/);
    const b = generateEmail(NOW, "d4e5f6", "example.test");
    assert.notEqual(a, b);
    assert.ok(b.endsWith("@example.test"));
    const random = generateEmail(NOW);
    assert.match(random, /^synthetic-[0-9a-z]+-[0-9a-f]{6}@synthetic\.dl\.new$/);
  });

  it("classifyPlans requires freePlan with a boolean available", () => {
    assert.deepEqual(classifyPlans(200, { freePlan: { available: true, capacityFull: false } }), { ok: true, available: true, capacityFull: false, detail: "free plan available" });
    assert.deepEqual(classifyPlans(200, { freePlan: { available: false, capacityFull: true } }), { ok: true, available: false, capacityFull: true, detail: "free plan pool full" });
    const missing = classifyPlans(200, {});
    assert.equal(missing.ok, false);
    assert.equal(missing.detail, "freePlan missing from /web/plans");
    assert.equal(classifyPlans(200, { freePlan: { available: "yes" } }).ok, false);
    assert.equal(classifyPlans(500, {}).ok, false);
  });

  it("extractCode and safeDetail redact secrets", () => {
    assert.equal(extractCode({ code: " 123456 " }), "123456");
    assert.equal(extractCode({}), "");
    const detail = safeDetail("bad dl_sk_test_dummy_key_123 and Bearer abc.def", 200);
    assert.ok(!detail.includes("dl_sk_test_dummy_key_123"));
    assert.ok(!detail.includes("abc.def"));
  });

  it("accountNumberFromToken reads the numeric sub of a web session JWT and rejects junk", () => {
    const payload = btoa(JSON.stringify({ typ: "web", sub: "1125899906842625" })).replace(/=+$/, "");
    assert.equal(accountNumberFromToken(`h.${payload}.s`), 1125899906842625);
    // base64url alphabet (no padding, - and _ instead of + and /)
    const urlSafe = btoa(JSON.stringify({ typ: "web", sub: "42" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    assert.equal(accountNumberFromToken(`h.${urlSafe}.s`), 42);
    assert.equal(accountNumberFromToken("not-a-jwt"), null);
    assert.equal(accountNumberFromToken("h.@@@.s"), null);
    assert.equal(accountNumberFromToken(`h.${btoa(JSON.stringify({ sub: "abc" })).replace(/=+$/, "")}.s`), null);
    assert.equal(accountNumberFromToken(`h.${btoa(JSON.stringify({ sub: "0" })).replace(/=+$/, "")}.s`), null);
    assert.equal(accountNumberFromToken(undefined), null);
  });

  it("nextState transitions only on a status change", () => {
    const green = { status: "green" as const, since: NOW - 1000, consecutiveFailures: 0 };
    const fail = nextState(green, { ok: false }, NOW);
    assert.equal(fail.action, "alert");
    assert.equal(fail.state.status, "red");
    assert.equal(fail.state.since, NOW);
    assert.equal(fail.state.lastAlertAt, NOW);
    assert.equal(fail.state.consecutiveFailures, 1);

    const failAgain = nextState(fail.state, { ok: false }, NOW + 1000);
    assert.equal(failAgain.action, "none");
    assert.equal(failAgain.state.status, "red");
    assert.equal(failAgain.state.since, NOW);
    assert.equal(failAgain.state.consecutiveFailures, 2);

    const recover = nextState(failAgain.state, { ok: true }, NOW + 2000);
    assert.equal(recover.action, "recovery");
    assert.equal(recover.state.status, "green");
    assert.equal(recover.state.consecutiveFailures, 0);
    assert.equal(recover.state.lastOkAt, NOW + 2000);

    const okAgain = nextState(recover.state, { ok: true }, NOW + 3000);
    assert.equal(okAgain.action, "none");
    assert.equal(okAgain.state.status, "green");
  });
});

describe("ENG-981 synthetic new-user: runCheck", () => {
  it("happy path: plans -> login-code -> verify -> api-key -> chat -> revoke, in order", async () => {
    const fake = fakeApi();
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, true);
    assert.equal(result.poolFull, false);
    assert.equal(result.existingAccount, "skipped");
    assert.equal(result.detail, "account sign-in, key, chat ok");
    assert.deepEqual(fake.calls.map((c) => `${c.method} ${c.url}`), [
      "GET /web/plans",
      "POST /admin/e2e/login-code",
      "POST /web/auth/email/verify",
      "POST /web/api-keys",
      "POST /v1/chat/completions",
      `DELETE /web/api-keys/${fake.keyId}`,
    ]);
    assert.equal(fake.calls[0]!.headers.authorization, undefined);
    assert.equal(fake.calls[1]!.headers.authorization, `Bearer ${ADMIN}`);
    assert.deepEqual(fake.calls[1]!.body, { email: "synthetic-test-abcdef@synthetic.dl.new" });
    assert.equal(fake.calls[2]!.headers.origin, SITE);
    assert.deepEqual(fake.calls[2]!.body, { email: "synthetic-test-abcdef@synthetic.dl.new", code: fake.code });
    assert.equal(fake.calls[3]!.headers.authorization, `Bearer ${fake.webToken}`);
    assert.deepEqual(fake.calls[3]!.body, { name: "synthetic-new-user" });
    assert.equal(fake.calls[4]!.headers.authorization, `Bearer ${fake.issuedKey}`);
    assert.deepEqual(fake.calls[4]!.body, { model: CHAT_MODEL, messages: [{ role: "user", content: "Say OK." }], max_tokens: 1, stream: false });
    assert.equal(fake.calls[5]!.headers.authorization, `Bearer ${fake.webToken}`);
    assert.ok(!fake.calls.some((c) => c.url.endsWith("/internal")));
    for (const secret of [fake.issuedKey, fake.webToken, fake.code, ADMIN]) {
      assert.ok(!result.detail.includes(secret), `detail leaked ${secret}`);
    }
  });

  it("pool_full: verify 403 free_plan_unavailable/capacity_full is OK and creates no key", async () => {
    const fake = fakeApi({ available: false, capacityFull: true, verifyStatus: 403, verifyBody: { error: { code: "free_plan_unavailable", reason: "capacity_full" } } });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, true);
    assert.equal(result.poolFull, true);
    assert.equal(result.detail, "pool_full: new sign-up refused capacity_full as expected (no account or key created)");
    assert.deepEqual(fake.calls.map((c) => c.url), ["/web/plans", "/admin/e2e/login-code", "/web/auth/email/verify"]);
  });

  it("pool_full where verify still returns 200 fails", async () => {
    const fake = fakeApi({ available: false, capacityFull: true });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.equal(result.poolFull, true);
    assert.match(result.detail, /pool_full/);
    assert.ok(!fake.calls.some((c) => c.url === "/web/api-keys" || c.url === "/v1/chat/completions"));
  });

  it("first chat non-200 fails with status and error code", async () => {
    const fake = fakeApi({ chatStatus: 402, chatBody: { error: { code: "free_capacity_full", message: "weekly cap" } } });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.match(result.detail, /402/);
    assert.match(result.detail, /free_capacity_full/);
    assert.ok(!result.detail.includes(fake.issuedKey));
  });

  it("login-code or verify failure fails the run", async () => {
    const loginFail = await runCheck(baseOptions(fakeApi({ loginStatus: 500 })));
    assert.equal(loginFail.ok, false);
    assert.match(loginFail.detail, /login-code 500/);
    const verifyFail = await runCheck(baseOptions(fakeApi({ verifyStatus: 400, verifyBody: { error: { code: "invalid_code", message: "bad" } } })));
    assert.equal(verifyFail.ok, false);
    assert.match(verifyFail.detail, /email\/verify 400/);
  });

  it("retries admin 429 rate_limited with Retry-After-aware backoff, then succeeds", async () => {
    const sleeps: number[] = [];
    const fake = fakeApi({
      loginResponses: [
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests." } }, headers: { "retry-after": "5" } },
        { status: 429, body: { error: { code: "rate_limited", message: "Too many requests." } }, headers: { "retry-after": "1" } },
      ],
    });
    const result = await runCheck(baseOptions(fake, { sleep: async (ms: number) => { sleeps.push(ms); } }));
    assert.equal(result.ok, true);
    assert.deepEqual(sleeps, [5000, 4000]);
    assert.equal(fake.calls.filter((c) => c.url === "/admin/e2e/login-code").length, 3);
  });

  it("fails with the last 429 detail after the 90s retry budget when rate_limited never clears", async () => {
    const sleeps: number[] = [];
    const fake = fakeApi({ loginRateLimitedForever: true });
    const result = await runCheck(baseOptions(fake, { sleep: async (ms: number) => { sleeps.push(ms); } }));
    assert.equal(result.ok, false);
    assert.match(result.detail, /429/);
    assert.match(result.detail, /rate_limited/);
    assert.deepEqual(sleeps, [2000, 4000, 8000, 16000, 30000, 30000]);
    assert.ok(sleeps.reduce((a, b) => a + b, 0) <= 90_000);
    assert.equal(fake.calls.filter((c) => c.url === "/admin/e2e/login-code").length, 7);
  });

  it("does not retry 429 resend_too_soon", async () => {
    const sleeps: number[] = [];
    const fake = fakeApi({
      loginResponses: [
        { status: 429, body: { error: { code: "resend_too_soon", message: "Wait 30 seconds before asking for another code." } }, headers: { "retry-after": "30" } },
      ],
    });
    const result = await runCheck(baseOptions(fake, { sleep: async (ms: number) => { sleeps.push(ms); } }));
    assert.equal(result.ok, false);
    assert.deepEqual(sleeps, []);
    assert.match(result.detail, /429/);
    assert.match(result.detail, /resend_too_soon/);
    assert.equal(fake.calls.filter((c) => c.url === "/admin/e2e/login-code").length, 1);
  });

  it("pool available reuses the existing account and creates no new account", async () => {
    const fake = fakeApi();
    const result = await runCheck(baseOptions(fake, { existingEmail: "keep@synthetic.dl.new" }));
    assert.equal(result.ok, true);
    assert.equal(result.existingAccount, "ok");
    assert.equal(result.detail, "account sign-in, key, chat ok");
    assert.deepEqual(fake.calls[1]!.body, { email: "keep@synthetic.dl.new" });
    assert.deepEqual(fake.calls[2]!.body, { email: "keep@synthetic.dl.new", code: fake.code });
    assert.equal(fake.calls.filter((c) => c.url === "/v1/chat/completions").length, 1);
    assert.ok(!fake.calls.some((c) => c.url.endsWith("/internal")));
  });

  it("a failed key revoke does not fail the run and logs a warning", async () => {
    const warnings: string[] = [];
    const fake = fakeApi({ revokeStatus: 500 });
    const result = await runCheck(baseOptions(fake, { log: (m: string) => warnings.push(m) }));
    assert.equal(result.ok, true);
    assert.ok(warnings.some((w) => w.includes("not revoked")));
    assert.ok(fake.calls.some((c) => c.method === "DELETE" && c.url === `/web/api-keys/${fake.keyId}`));
  });

  it("a chat failure still revokes the key", async () => {
    const fake = fakeApi({ chatStatus: 402, chatBody: { error: { code: "free_capacity_full", message: "weekly cap" } } });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.ok(fake.calls.some((c) => c.method === "DELETE" && c.url === `/web/api-keys/${fake.keyId}`));
  });

  it("ENG-1172: create 409 key_name_taken lists keys, deletes only the synthetic-new-user key, retries create once, chats and revokes", async () => {
    const logs: string[] = [];
    const fake = fakeApi({
      keyResponses: [
        { status: 409, body: { error: { code: "key_name_taken", message: "This account already has a key with that name." } } },
      ],
      listKeys: [
        { id: "key_stale_dummy", name: "synthetic-new-user" },
        { id: "key_other_dummy", name: "my-laptop" },
        { id: "key_similar_dummy", name: "synthetic-new-user-2" },
      ],
    });
    // The retried create (after the 409) returns the same dummy key the fake chat handler expects.
    fake.keyResponses.push({ status: 201, body: { key: fake.issuedKey, id: "key_new_dummy" } });
    const result = await runCheck(baseOptions(fake, { log: (m: string) => logs.push(m) }));
    assert.equal(result.ok, true);
    assert.equal(result.detail, "account sign-in, key, chat ok");
    const keyCalls = fake.calls.filter((c) => c.url === "/web/api-keys");
    assert.equal(keyCalls.length, 3);
    assert.equal(keyCalls[0]!.method, "POST");
    assert.equal(keyCalls[1]!.method, "GET");
    assert.equal(keyCalls[2]!.method, "POST");
    assert.deepEqual(keyCalls[2]!.body, { name: "synthetic-new-user" });
    const deletes = fake.calls.filter((c) => c.method === "DELETE");
    assert.deepEqual(deletes.map((c) => c.url), ["/web/api-keys/key_stale_dummy", "/web/api-keys/key_new_dummy"]);
    assert.ok(deletes.every((c) => c.headers.authorization === `Bearer ${fake.webToken}`));
    assert.equal(fake.calls.filter((c) => c.url === "/v1/chat/completions").length, 1);
    assert.ok(logs.some((l) => l.includes("deleted 1 stale synthetic-new-user key")));
    assert.ok(!logs.some((l) => l.includes("key_stale_dummy") || l.includes("key_new_dummy")));
  });

  it("ENG-1172: chat 500 then 200 on retry counts as ok", async () => {
    const fake = fakeApi({
      chatResponses: [
        { status: 500, body: { error: { code: "internal_error", message: "boom" } } },
        { status: 200, body: { choices: [{ message: { content: "" } }] } },
      ],
    });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, true);
    assert.equal(result.detail, "account sign-in, key, chat ok");
    assert.equal(fake.calls.filter((c) => c.url === "/v1/chat/completions").length, 2);
    assert.ok(fake.calls.some((c) => c.method === "DELETE" && c.url === `/web/api-keys/${fake.keyId}`));
  });

  it("ENG-1172: chat 500 twice fails with the second response detail and does not retry a third time", async () => {
    const fake = fakeApi({
      chatResponses: [
        { status: 500, body: { error: { code: "internal_error", message: "first boom" } } },
        { status: 503, body: { error: { code: "upstream_unavailable", message: "second boom" } } },
      ],
    });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.match(result.detail, /503/);
    assert.match(result.detail, /upstream_unavailable/);
    assert.match(result.detail, /second boom/);
    assert.ok(!result.detail.includes("first boom"));
    assert.equal(fake.calls.filter((c) => c.url === "/v1/chat/completions").length, 2);
    assert.ok(fake.calls.some((c) => c.method === "DELETE" && c.url === `/web/api-keys/${fake.keyId}`));
  });

  it("ENG-1172: chat 4xx is not retried", async () => {
    const fake = fakeApi({ chatStatus: 402, chatBody: { error: { code: "free_capacity_full", message: "weekly cap" } } });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.equal(fake.calls.filter((c) => c.url === "/v1/chat/completions").length, 1);
  });

  it("ENG-1172: listing keys fails after 409 -> failure detail, no throw, no retry create", async () => {
    const fake = fakeApi({
      keyResponses: [{ status: 409, body: { error: { code: "key_name_taken", message: "taken" } } }],
      listKeysStatus: 500,
      listKeysBody: { error: { code: "boom", message: "list failed" } },
    });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.match(result.detail, /GET \/web\/api-keys 500/);
    assert.match(result.detail, /list failed/);
    assert.equal(fake.calls.filter((c) => c.url === "/web/api-keys" && c.method === "POST").length, 1);
    assert.ok(!fake.calls.some((c) => c.method === "DELETE"));
  });

  it("ENG-1172: deleting the stale key fails after 409 -> failure detail, no throw, no retry create", async () => {
    const fake = fakeApi({
      keyResponses: [{ status: 409, body: { error: { code: "key_name_taken", message: "taken" } } }],
      listKeys: [{ id: "key_stale_dummy", name: "synthetic-new-user" }],
      deleteKeyStatus: 500,
      deleteKeyBody: { error: { code: "boom", message: "delete failed" } },
    });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.match(result.detail, /DELETE \/web\/api-keys\/:id 500/);
    assert.match(result.detail, /delete failed/);
    assert.equal(fake.calls.filter((c) => c.url === "/web/api-keys" && c.method === "POST").length, 1);
    assert.ok(!fake.calls.some((c) => c.url === "/v1/chat/completions"));
  });

  it("ENG-1172: revoke is attempted even when the chat fetch throws", async () => {
    const fake = fakeApi({ chatThrows: true });
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, false);
    assert.match(result.detail, /POST \/v1\/chat\/completions failed/);
    assert.ok(fake.calls.some((c) => c.method === "DELETE" && c.url === `/web/api-keys/${fake.keyId}`));
  });

  it("existing-account check runs on every run and fails on 402 free_capacity_full", async () => {
    const fetchImpl = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/web/plans") return json({ freePlan: { available: false, capacityFull: true } });
      if (url.pathname === "/admin/e2e/login-code") return json({ code: "654321" });
      if (url.pathname === "/web/auth/email/verify") {
        if (body?.email === "keep@synthetic.dl.new") return json({ token: "tok_existing", account: { accountId: "acct_existing" } });
        return json({ error: { code: "free_plan_unavailable", reason: "capacity_full" } }, 403);
      }
      if (url.pathname === "/web/api-keys") return json({ key: "dl_sk_test_dummy", id: "key_x" }, 201);
      if (url.pathname === "/v1/chat/completions") return json({ error: { code: "free_capacity_full", message: "weekly cap" } }, 402);
      return json({}, 404);
    };
    const result = await runCheck({ apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", existingEmail: "keep@synthetic.dl.new", timeoutMs: 5000, fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.poolFull, true);
    assert.equal(result.existingAccount, "failed");
    assert.match(result.detail, /existing-account/);
    assert.match(result.detail, /402/);
    assert.match(result.detail, /free_capacity_full/);
  });

  it("pool available with an existing email runs one account check and no internal flag", async () => {
    const calls: Recorded[] = [];
    const fetchImpl = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: url.pathname, method: init.method ?? "GET", headers, body });
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/web/plans") return json({ freePlan: { available: true, capacityFull: false } });
      if (url.pathname === "/admin/e2e/login-code") return json({ code: "654321" });
      if (url.pathname === "/web/auth/email/verify") return json({ token: "tok", account: { accountId: "acct_x" } });
      if (url.pathname === "/web/api-keys") return json({ key: "dl_sk_test_dummy", id: "key_x" }, 201);
      if (url.pathname === "/v1/chat/completions") return json({ choices: [] });
      if (url.pathname.endsWith("/internal")) return json({ ok: true });
      return json({}, 404);
    };
    const result = await runCheck({ apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", existingEmail: "keep@synthetic.dl.new", timeoutMs: 5000, fetchImpl, now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.existingAccount, "ok");
    assert.equal(calls.filter((c) => c.url === "/v1/chat/completions").length, 1);
    assert.equal(calls.filter((c) => c.url.endsWith("/internal")).length, 0);
    assert.deepEqual(calls.find((c) => c.url === "/admin/e2e/login-code")!.body, { email: "keep@synthetic.dl.new" });
  });
});

describe("ENG-1064 synthetic new-user: admin token cache", () => {
  it("exchanges once, reuses the cached admin token across runs, and re-exchanges near expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-new-user-cache-"));
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const cacheFile = join(dir, "admin-session.json");
      const fake = fakeApi();
      const exchanges = () => fake.calls.filter((c) => c.url === "/admin/session").length;
      const run = (now: number) =>
        runOnce({
          apiBase: API,
          siteUrl: SITE,
          adminRefreshToken: "refresh-dummy",
          adminTokenCacheFile: cacheFile,
          email: generateEmail(now, "abcdef", "synthetic.dl.new"),
          timeoutMs: 5000,
          fetchImpl: fake.fetchImpl,
          now,
          stateFile,
          logFile,
          webhookUrl: "",
          log: () => {},
        });

      const r1 = await run(NOW);
      assert.equal(r1.result.ok, true);
      assert.equal(exchanges(), 1);
      const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
      assert.equal(cached.accessToken, ADMIN);
      assert.equal(cached.expiresAt, NOW + 3600_000);

      // 15 minutes later the cached token is reused: no second POST /admin/session.
      const r2 = await run(NOW + 15 * 60_000);
      assert.equal(r2.result.ok, true);
      assert.equal(exchanges(), 1);

      // Inside the 120 s refresh margin the monitor exchanges again.
      const r3 = await run(NOW + 3600_000 - 60_000);
      assert.equal(r3.result.ok, true);
      assert.equal(exchanges(), 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ENG-1100 synthetic new-user: shared adm.py admin session", () => {
  it("uses a valid shared admin session file without POSTing /admin/session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-new-user-shared-"));
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const sessionFile = join(dir, "admin-tok.json.session");
      writeFileSync(sessionFile, JSON.stringify({ access_token: ADMIN, expires_at: (NOW + 3600_000) / 1000 }));
      const fake = fakeApi();
      const result = await runOnce({
        apiBase: API,
        siteUrl: SITE,
        adminSessionFile: sessionFile,
        email: generateEmail(NOW, "abcdef", "synthetic.dl.new"),
        timeoutMs: 5000,
        fetchImpl: fake.fetchImpl,
        now: NOW,
        stateFile,
        logFile,
        webhookUrl: "",
        log: () => {},
      });
      assert.equal(result.result.ok, true);
      assert.equal(fake.calls.filter((c) => c.url === "/admin/session").length, 0);
      const login = fake.calls.find((c) => c.url === "/admin/e2e/login-code");
      assert.equal(login?.headers.authorization, `Bearer ${ADMIN}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not use a shared session inside the 120 s refresh margin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-new-user-shared-"));
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const sessionFile = join(dir, "admin-tok.json.session");
      writeFileSync(sessionFile, JSON.stringify({ access_token: ADMIN, expires_at: (NOW + 60_000) / 1000 }));
      const fake = fakeApi();
      const result = await runOnce({
        apiBase: API,
        siteUrl: SITE,
        adminSessionFile: sessionFile,
        email: generateEmail(NOW, "abcdef", "synthetic.dl.new"),
        timeoutMs: 5000,
        fetchImpl: fake.fetchImpl,
        now: NOW,
        stateFile,
        logFile,
        webhookUrl: "",
        log: () => {},
      });
      assert.equal(result.result.ok, false);
      assert.equal(fake.calls.find((c) => c.url === "/admin/e2e/login-code"), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ENG-981 synthetic new-user: runOnce state, alerting and logs", () => {
  function tempDir() {
    return mkdtempSync(join(tmpdir(), "synthetic-new-user-"));
  }

  function webhookFetch(status = 200) {
    const posts: { url: string; body: any }[] = [];
    const fetchImpl = async (input: any, init: any = {}) => {
      posts.push({ url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response("ok", { status });
    };
    return { posts, fetchImpl };
  }

  it("green -> fail posts one alert; red -> fail posts nothing; red -> ok posts one recovery; green -> ok posts nothing", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const hook = webhookFetch(200);
      const fake = fakeApi();
      const run = (ok: boolean, now: number) => runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
        fetchImpl: ok ? fake.fetchImpl : async () => new Response(JSON.stringify({ error: { code: "down" } }), { status: 503 }),
        postImpl: hook.fetchImpl, now, stateFile, logFile, webhookUrl: WEBHOOK, log: () => {},
      });

      const r1 = await run(true, NOW);
      assert.equal(r1.exitCode, 0);
      assert.equal(r1.action, "none");
      assert.equal(hook.posts.length, 0);

      const r2 = await run(false, NOW + 1000);
      assert.equal(r2.exitCode, 1);
      assert.equal(r2.action, "alert");
      assert.equal(hook.posts.length, 1);
      assert.match(hook.posts[0]!.body.text, /^synthetic-new-user FAIL: /);
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).status, "red");

      const r3 = await run(false, NOW + 2000);
      assert.equal(r3.action, "none");
      assert.equal(hook.posts.length, 1);
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).consecutiveFailures, 2);

      const r4 = await run(true, NOW + 3000);
      assert.equal(r4.action, "recovery");
      assert.equal(hook.posts.length, 2);
      assert.match(hook.posts[1]!.body.text, /^synthetic-new-user OK again: /);
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).status, "green");

      const r5 = await run(true, NOW + 4000);
      assert.equal(r5.action, "none");
      assert.equal(hook.posts.length, 2);

      const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines.length, 5);
      for (const line of lines) {
        assert.equal(typeof line.at, "string");
        assert.equal(typeof line.ok, "boolean");
        assert.equal(typeof line.detail, "string");
        assert.equal(typeof line.durationMs, "number");
        assert.ok(!JSON.stringify(line).includes(fake.issuedKey));
        assert.ok(!JSON.stringify(line).includes(fake.webToken));
        assert.ok(!JSON.stringify(line).includes(WEBHOOK));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runOnce reuses one account by default instead of a fresh email every run", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const fake = fakeApi();
      const r = await runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
        fetchImpl: fake.fetchImpl, now: NOW, stateFile, logFile, webhookUrl: "", log: () => {},
      });
      assert.equal(r.exitCode, 0);
      assert.deepEqual(fake.calls[1]!.body, { email: "synthetic-reuse@synthetic.dl.new" });
      assert.ok(!fake.calls.some((c) => c.url.endsWith("/internal")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed webhook post leaves the previous status so the next run retries", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const failing = webhookFetch(500);
      const warnings: string[] = [];
      const r1 = await runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
        fetchImpl: async () => new Response(JSON.stringify({ error: { code: "down" } }), { status: 503 }),
        postImpl: failing.fetchImpl, now: NOW, stateFile, logFile, webhookUrl: WEBHOOK, log: (m: string) => warnings.push(m),
      });
      assert.equal(r1.exitCode, 1);
      assert.equal(r1.action, "none");
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).status, "green");
      assert.ok(warnings.some((w) => w.includes("Slack")));

      const okHook = webhookFetch(200);
      const r2 = await runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
        fetchImpl: async () => new Response(JSON.stringify({ error: { code: "down" } }), { status: 503 }),
        postImpl: okHook.fetchImpl, now: NOW + 1000, stateFile, logFile, webhookUrl: WEBHOOK, log: () => {},
      });
      assert.equal(r2.action, "alert");
      assert.equal(okHook.posts.length, 1);
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).status, "red");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no webhook configured still updates state and logs a warning once", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const warnings: string[] = [];
      const r = await runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
        fetchImpl: async () => new Response(JSON.stringify({ error: { code: "down" } }), { status: 503 }),
        now: NOW, stateFile, logFile, webhookUrl: "", log: (m: string) => warnings.push(m),
      });
      assert.equal(r.exitCode, 1);
      assert.equal(r.action, "none");
      assert.ok(warnings.some((w) => w.includes("no Slack webhook")));
      assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).status, "red");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ENG-1115 synthetic new-user: account cleanup", () => {
  function tempDir() {
    return mkdtempSync(join(tmpdir(), "synthetic-new-user-cleanup-"));
  }

  it("runOnce calls cleanup after the check, keeping the existing email and limit 25", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const fake = fakeApi();
      const existingEmail = "keep@synthetic.dl.new";
      const result = await runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", existingEmail, timeoutMs: 5000,
        fetchImpl: fake.fetchImpl, now: NOW, stateFile, logFile, webhookUrl: "", log: () => {},
      });
      assert.equal(result.result.ok, true);
      const cleanupCalls = fake.cleanupCalls();
      assert.equal(cleanupCalls.length, 1);
      assert.equal(cleanupCalls[0]!.method, "POST");
      assert.equal(cleanupCalls[0]!.headers.authorization, `Bearer ${ADMIN}`);
      assert.deepEqual(cleanupCalls[0]!.body, { keepEmails: [existingEmail], limit: 25, exclude: [] });
      const cleanupIndex = fake.calls.findIndex((c) => c.url === "/admin/synthetic-accounts/cleanup");
      const internalIndex = fake.calls.findIndex((c) => c.url === `/admin/people/${fake.accountNumber}/internal`);
      assert.ok(cleanupIndex > internalIndex, "cleanup runs after the check");
      assert.deepEqual(result.cleanup, { skipped: false, eligible: 0, deleted: 0, failed: 0 });
      const line = JSON.parse(readFileSync(logFile, "utf8").trim());
      assert.deepEqual(line.cleanup, { skipped: false, eligible: 0, deleted: 0, failed: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends keepEmails [] when no existing email is configured", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const fake = fakeApi();
      await runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
        fetchImpl: fake.fetchImpl, now: NOW, stateFile, logFile, webhookUrl: "", log: () => {},
      });
      assert.deepEqual(fake.cleanupCalls()[0]!.body, { keepEmails: [], limit: 25, exclude: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cleanup failure (500 or thrown fetch) leaves the run's ok, exitCode, state and alert unchanged and logs a warning", async () => {
    for (const mode of ["500", "throw"] as const) {
      const dir = tempDir();
      try {
        const stateFile = join(dir, "state.json");
        const logFile = join(dir, "runs.jsonl");
        const warnings: string[] = [];
        const fake = fakeApi({ cleanupStatus: 500 });
        const fetchImpl = mode === "throw"
          ? async (input: any, init: any = {}) => {
              if (String(input).includes("/admin/synthetic-accounts/cleanup")) throw new Error("cleanup network down");
              return fake.fetchImpl(input, init);
            }
          : fake.fetchImpl;
        const result = await runOnce({
          apiBase: API, siteUrl: SITE, adminToken: ADMIN, email: "fresh@synthetic.dl.new", timeoutMs: 5000,
          fetchImpl, now: NOW, stateFile, logFile, webhookUrl: "", log: (m: string) => warnings.push(m),
        });
        assert.equal(result.result.ok, true, mode);
        assert.equal(result.exitCode, 0, mode);
        assert.equal(result.action, "none", mode);
        assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).status, "green", mode);
        assert.ok(warnings.some((w) => w.includes("synthetic account cleanup")), mode);
        assert.deepEqual(result.cleanup, { skipped: false, eligible: 0, deleted: 0, failed: 0 }, mode);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("runCleanup loops while remaining > 0, caps at maxCalls, and skips without an admin token", async () => {
    const fake = fakeApi({
      cleanupResponses: [
        { status: 200, body: { olderThanDays: 3, eligible: 27, attempted: 25, deleted: 25, remaining: 2, accounts: [], failures: [] } },
        // The second call sees only the 2 left; eligible stays the first call's total.
        { status: 200, body: { olderThanDays: 3, eligible: 2, attempted: 2, deleted: 2, remaining: 0, accounts: [], failures: [] } },
      ],
    });
    const logs: string[] = [];
    const result = await runCleanup({ apiBase: API, adminToken: ADMIN, fetchImpl: fake.fetchImpl, log: (m: string) => logs.push(m) });
    assert.deepEqual(result, { skipped: false, eligible: 27, deleted: 27, failed: 0 });
    assert.equal(fake.cleanupCalls().length, 2);
    assert.deepEqual(fake.cleanupCalls()[1]!.body, { keepEmails: [], limit: 25, exclude: [] });
    assert.ok(logs.some((l) => l.includes("cleanup: deleted 27 synthetic account(s) older than 3 days")));

    const capped = fakeApi({
      cleanupResponses: [
        { status: 200, body: { olderThanDays: 3, eligible: 100, attempted: 25, deleted: 25, remaining: 75, accounts: [], failures: [] } },
        { status: 200, body: { olderThanDays: 3, eligible: 100, attempted: 25, deleted: 25, remaining: 50, accounts: [], failures: [] } },
        { status: 200, body: { olderThanDays: 3, eligible: 100, attempted: 25, deleted: 25, remaining: 25, accounts: [], failures: [] } },
      ],
    });
    const cappedResult = await runCleanup({ apiBase: API, adminToken: ADMIN, fetchImpl: capped.fetchImpl, maxCalls: 2 });
    assert.equal(capped.cleanupCalls().length, 2);
    assert.equal(cappedResult.deleted, 50);

    const skipped = fakeApi();
    const skippedResult = await runCleanup({ apiBase: API, adminToken: "", fetchImpl: skipped.fetchImpl });
    assert.deepEqual(skippedResult, { skipped: true, eligible: 0, deleted: 0, failed: 0 });
    assert.equal(skipped.calls.length, 0);
  });

  it("counts failures, logs a warning without throwing, and excludes failed accounts from the next call", async () => {
    const fake = fakeApi({
      cleanupResponses: [
        { status: 200, body: { olderThanDays: 3, eligible: 3, attempted: 2, deleted: 1, remaining: 1, accounts: [1], failures: [{ account: 2, status: 409, code: "internal_account" }] } },
        { status: 200, body: { olderThanDays: 3, eligible: 2, attempted: 1, deleted: 1, remaining: 0, accounts: [3], failures: [] } },
      ],
    });
    const logs: string[] = [];
    const result = await runCleanup({ apiBase: API, adminToken: ADMIN, fetchImpl: fake.fetchImpl, log: (m: string) => logs.push(m) });
    assert.deepEqual(result, { skipped: false, eligible: 3, deleted: 2, failed: 1 });
    assert.equal(fake.cleanupCalls().length, 2);
    assert.deepEqual(fake.cleanupCalls()[1]!.body, { keepEmails: [], limit: 25, exclude: [2] });
    assert.ok(logs.some((l) => l.includes("failed to delete 1 account(s)")));
  });
});

describe("ENG-981 synthetic new-user: CLI", () => {
  it("--dry-run makes no network calls, writes no files and exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-new-user-cli-"));
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const out: string[] = [];
      let called = false;
      const code = await runCli(
        [`--state-file=${stateFile}`, `--log-file=${logFile}`, "--dry-run"],
        { SYNTHETIC_ADMIN_TOKEN: ADMIN, SYNTHETIC_SLACK_WEBHOOK_URL: WEBHOOK },
        { stdout: (l: string) => out.push(l), stderr: (l: string) => out.push(l) },
        { fetchImpl: async () => { called = true; throw new Error("no network"); } },
      );
      assert.equal(code, 0);
      assert.equal(called, false);
      assert.equal(existsSync(stateFile), false);
      assert.equal(existsSync(logFile), false);
      const text = out.join("\n");
      assert.ok(!text.includes(ADMIN));
      assert.ok(!text.includes(WEBHOOK));
      assert.match(text, /webhook: configured/);
      assert.match(text, /adminCredential: configured/);
      // Production serves /web/* and /admin/* on the free host; api.dl.new only proxies /v1/*.
      assert.match(text, /apiBase: https:\/\/free\.directionallylocal\.com/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bad arguments exit 2", async () => {
    const errs: string[] = [];
    const code = await runCli(["--nope"], {}, { stdout: () => {}, stderr: (l: string) => errs.push(l) });
    assert.equal(code, 2);
    assert.ok(errs.some((e) => e.includes("unknown argument")));
  });

  it("--json prints one summary line with no secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-new-user-cli-"));
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const fake = fakeApi();
      const out: string[] = [];
      const code = await runCli(
        [`--api-base=${API}`, `--site-url=${SITE}`, `--state-file=${stateFile}`, `--log-file=${logFile}`, "--json"],
        { SYNTHETIC_ADMIN_TOKEN: ADMIN },
        { stdout: (l: string) => out.push(l), stderr: () => {} },
        { fetchImpl: fake.fetchImpl, now: NOW },
      );
      assert.equal(code, 0);
      const summary = JSON.parse(out[out.length - 1]!);
      assert.equal(summary.ok, true);
      assert.equal(summary.status, "green");
      assert.equal(summary.alerted, "none");
      assert.equal(typeof summary.durationMs, "number");
      assert.deepEqual(summary.cleanup, { skipped: false, eligible: 0, deleted: 0, failed: 0 });
      assert.ok(!out.join("\n").includes(fake.issuedKey));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
