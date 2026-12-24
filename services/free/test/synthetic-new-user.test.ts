import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_MODEL,
  classifyPlans,
  accountNumberFromToken,
  dailyEmail,
  dailyInternalName,
  extractCode,
  generateEmail,
  nextState,
  parseArgs,
  runCheck,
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
  chatStatus?: number;
  chatBody?: any;
  internalStatus?: number;
  existingChatStatus?: number;
  existingChatBody?: any;
  revokeStatus?: number;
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
    if (url.pathname === "/web/api-keys") {
      if (headers.authorization !== `Bearer ${webToken}`) return json({ error: { code: "unauthorized", message: "bad session" } }, 401);
      if (overrides.keyStatus !== undefined) return json(overrides.keyBody ?? {}, overrides.keyStatus);
      if (overrides.keyBody !== undefined) return json(overrides.keyBody, 201);
      return json({ key: issuedKey, id: "key_test_dummy" }, 201);
    }
    if (url.pathname === "/v1/chat/completions") {
      if (headers.authorization !== `Bearer ${issuedKey}`) return json({ error: { code: "unauthorized", message: "bad key" } }, 401);
      if (overrides.chatStatus !== undefined) return json(overrides.chatBody ?? {}, overrides.chatStatus);
      if (overrides.chatBody !== undefined) return json(overrides.chatBody, 200);
      return json({ choices: [{ message: { content: "" } }] });
    }
    if (url.pathname.startsWith("/web/api-keys/") && (init.method ?? "GET") === "DELETE") {
      if (headers.authorization !== `Bearer ${webToken}`) return json({ error: { code: "unauthorized", message: "bad session" } }, 401);
      if (overrides.revokeStatus !== undefined) return json({ error: { code: "boom", message: "revoke failed" } }, overrides.revokeStatus);
      return json({ revoked: true });
    }
    if (url.pathname === `/admin/people/${accountNumber}/internal`) {
      if (headers.authorization !== `Bearer ${ADMIN}`) return json({ error: { code: "unauthorized", message: "bad admin" } }, 401);
      if (overrides.internalStatus !== undefined) return json({ error: { code: "boom", message: "internal failed" } }, overrides.internalStatus);
      return json({ ok: true });
    }
    return json({ error: { code: "not_found", message: "no route" } }, 404);
  };
  return { calls, fetchImpl, issuedKey, webToken, code, accountId, accountNumber, keyId: "key_test_dummy" };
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

  it("dailyEmail is stable within a UTC day, changes at UTC midnight, and has the documented format", () => {
    const dayStart = Date.UTC(2026, 11, 22);
    const expected = `synthetic-${dayStart.toString(36)}-daily@synthetic.dl.new`;
    assert.equal(dailyEmail(NOW), expected);
    assert.equal(dailyEmail(dayStart), expected);
    assert.equal(dailyEmail(dayStart + 15 * 60 * 1000), expected);
    assert.equal(dailyEmail(dayStart + 86_400_000 - 1), expected);
    assert.match(expected, /^synthetic-[0-9a-z]+-daily@synthetic\.dl\.new$/);
    assert.ok(!expected.includes("+"));
    assert.notEqual(dailyEmail(dayStart + 86_400_000), expected);
    assert.equal(dailyEmail(NOW, "example.test"), `synthetic-${dayStart.toString(36)}-daily@example.test`);
  });

  it("dailyInternalName is stable per UTC day and matches the documented format", () => {
    const dayStart = Date.UTC(2026, 11, 22);
    const expected = `synthetic-new-user-${dayStart.toString(36)}`;
    assert.equal(dailyInternalName(NOW), expected);
    assert.equal(dailyInternalName(dayStart), expected);
    assert.equal(dailyInternalName(dayStart + 15 * 60 * 1000), expected);
    assert.equal(dailyInternalName(dayStart + 86_400_000 - 1), expected);
    assert.match(expected, /^synthetic-new-user-[0-9a-z]+$/);
    assert.notEqual(dailyInternalName(dayStart + 86_400_000), expected);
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
  it("happy path: plans -> login-code -> verify -> api-key -> chat -> internal, in order", async () => {
    const fake = fakeApi();
    const result = await runCheck(baseOptions(fake));
    assert.equal(result.ok, true);
    assert.equal(result.poolFull, false);
    assert.equal(result.existingAccount, "skipped");
    assert.deepEqual(fake.calls.map((c) => `${c.method} ${c.url}`), [
      "GET /web/plans",
      "POST /admin/e2e/login-code",
      "POST /web/auth/email/verify",
      "POST /web/api-keys",
      "POST /v1/chat/completions",
      `DELETE /web/api-keys/${fake.keyId}`,
      `POST /admin/people/${fake.accountNumber}/internal`,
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
    assert.equal(fake.calls[6]!.headers.authorization, `Bearer ${ADMIN}`);
    assert.match(fake.calls[6]!.body.name, /^synthetic-new-user-[0-9a-z]+$/);
    for (const secret of [fake.issuedKey, fake.webToken, fake.code, ADMIN]) {
      assert.ok(!result.detail.includes(secret), `detail leaked ${secret}`);
    }
  });

  it("plans-available path signs in with the passed email and flags internal with the day-stable name", async () => {
    const fake = fakeApi();
    const reusable = dailyEmail(NOW);
    const result = await runCheck(baseOptions(fake, { email: reusable }));
    assert.equal(result.ok, true);
    assert.deepEqual(fake.calls[1]!.body, { email: reusable });
    assert.deepEqual(fake.calls[2]!.body, { email: reusable, code: fake.code });
    const internal = fake.calls.find((c) => c.url.endsWith("/internal"));
    assert.ok(internal);
    assert.deepEqual(internal!.body, { name: dailyInternalName(NOW) });
  });

  it("pool_full path signs in with freshEmail when provided and creates no key or chat", async () => {
    const fake = fakeApi({ available: false, capacityFull: true, verifyStatus: 403, verifyBody: { error: { code: "free_plan_unavailable", reason: "capacity_full" } } });
    const reusable = dailyEmail(NOW);
    const fresh = generateEmail(NOW, "a1b2c3");
    const result = await runCheck(baseOptions(fake, { email: reusable, freshEmail: fresh }));
    assert.equal(result.ok, true);
    assert.equal(result.poolFull, true);
    assert.deepEqual(fake.calls[1]!.body, { email: fresh });
    assert.deepEqual(fake.calls[2]!.body, { email: fresh, code: fake.code });
    assert.notEqual(fresh, reusable);
    assert.ok(!fake.calls.some((c) => c.url === "/web/api-keys" || c.url === "/v1/chat/completions"));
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

  it("internal-flag 500 does not fail the run and logs a warning", async () => {
    const warnings: string[] = [];
    const fake = fakeApi({ internalStatus: 500 });
    const result = await runCheck(baseOptions(fake, { log: (m: string) => warnings.push(m) }));
    assert.equal(result.ok, true);
    assert.ok(warnings.some((w) => w.includes("internal")));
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

  it("existing-account check succeeds when verify 200 and chat 200", async () => {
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
    assert.equal(calls.filter((c) => c.url === "/v1/chat/completions").length, 2);
    assert.equal(calls.filter((c) => c.url.endsWith("/internal")).length, 1);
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

  it("two runOnce runs 15 minutes apart on the same UTC day reuse the daily email and internal name", async () => {
    const dir = tempDir();
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const fake = fakeApi();
      const run = (now: number) => runOnce({
        apiBase: API, siteUrl: SITE, adminToken: ADMIN, freshEmail: generateEmail(now, "a1b2c3"), timeoutMs: 5000,
        fetchImpl: fake.fetchImpl, now, stateFile, logFile, log: () => {},
      });
      const r1 = await run(NOW);
      const r2 = await run(NOW + 15 * 60 * 1000);
      assert.equal(r1.exitCode, 0);
      assert.equal(r2.exitCode, 0);
      const logins = fake.calls.filter((c) => c.url === "/admin/e2e/login-code");
      const verifies = fake.calls.filter((c) => c.url === "/web/auth/email/verify");
      const internals = fake.calls.filter((c) => c.url.endsWith("/internal"));
      assert.equal(logins.length, 2);
      assert.equal(verifies.length, 2);
      assert.equal(internals.length, 2);
      const expectedEmail = dailyEmail(NOW);
      for (const call of logins) assert.deepEqual(call.body, { email: expectedEmail });
      for (const call of verifies) assert.equal(call.body.email, expectedEmail);
      for (const call of internals) assert.deepEqual(call.body, { name: dailyInternalName(NOW) });
      for (const call of [...logins, ...verifies]) {
        assert.ok(!/^synthetic-[0-9a-z]+-[0-9a-f]{6}@/.test(call.body.email), `per-run address used: ${call.body.email}`);
      }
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

  it("--json run twice on the same UTC day reuses the same daily address", async () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-new-user-cli-"));
    try {
      const stateFile = join(dir, "state.json");
      const logFile = join(dir, "runs.jsonl");
      const fake = fakeApi();
      const run = async (now: number) => {
        const out: string[] = [];
        const code = await runCli(
          [`--api-base=${API}`, `--site-url=${SITE}`, `--state-file=${stateFile}`, `--log-file=${logFile}`, "--json"],
          { SYNTHETIC_ADMIN_TOKEN: ADMIN },
          { stdout: (l: string) => out.push(l), stderr: () => {} },
          { fetchImpl: fake.fetchImpl, now },
        );
        assert.equal(code, 0);
        return JSON.parse(out[out.length - 1]!);
      };
      const s1 = await run(NOW);
      const s2 = await run(NOW + 15 * 60 * 1000);
      assert.equal(s1.ok, true);
      assert.equal(s2.ok, true);
      const logins = fake.calls.filter((c) => c.url === "/admin/e2e/login-code");
      assert.equal(logins.length, 2);
      assert.deepEqual(logins[0]!.body, { email: dailyEmail(NOW) });
      assert.deepEqual(logins[1]!.body, { email: dailyEmail(NOW) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
      assert.ok(!out.join("\n").includes(fake.issuedKey));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
