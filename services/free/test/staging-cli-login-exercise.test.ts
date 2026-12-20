import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveEmail,
  extractEmailCode,
  maskKey,
  parseArgs,
  parseCliLoginCode,
  readExerciseConfig,
  runExercise,
  runLoginUpgradingCliCheck,
  runReleasedCliCheck,
  startLoginUpgradingStub,
} from "../scripts/staging-cli-login-exercise.mjs";

/**
 * ENG-908: the staging CLI login exercise script. A stateful in-memory fake staging backend
 * models the candidate cli-login behaviour: collision-safe key names, one approval -> one key,
 * cap 10, concurrent poll single-winner, 409 key_limit_reached at cap, and 503 login_upgrading.
 */

const ADMIN_TOKEN = "admin_test_token";
const REFRESH_TOKEN = "refresh_test_token";

interface FakeKey {
  id: string;
  name: string;
  key: string;
  revoked: boolean;
}

interface FakeAccount {
  accountId: string;
  email: string;
  paid: boolean;
  sessionToken: string;
  keys: FakeKey[];
}

interface FakeLogin {
  loginId: string;
  userCode: string;
  deviceName: string;
  tool: string;
  approved: boolean;
  decided: boolean;
  consumed: boolean;
  approvedAccount: string | null;
}

interface FakeOptions {
  capRefusalCode?: "key_limit_reached" | "key_name_taken";
  duplicateIssuance?: boolean;
}

function createFakeStaging(options: FakeOptions = {}) {
  const accountsByEmail = new Map<string, FakeAccount>();
  const accountsByToken = new Map<string, FakeAccount>();
  const accountsByKey = new Map<string, { account: FakeAccount; key: FakeKey }>();
  const codesByEmail = new Map<string, string>();
  const loginsById = new Map<string, FakeLogin>();
  const loginsByCode = new Map<string, FakeLogin>();
  let accountSeq = 0;
  let keySeq = 0;
  let loginSeq = 0;
  let codeSeq = 0;
  const allSecrets: string[] = [];

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

  const activeKeys = (account: FakeAccount) => account.keys.filter((key) => !key.revoked);
  const capOf = (account: FakeAccount) => (account.paid ? 10 : 5);

  const fetchImpl = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init.method ?? "GET";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const bearer = String(headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const isAdmin = bearer === ADMIN_TOKEN;
    const sessionAccount = accountsByToken.get(bearer);

    if (method === "POST" && path === "/admin/session") {
      if (body?.refresh_token !== REFRESH_TOKEN) return json({ error: { code: "unauthorized", message: "bad refresh token" } }, 401);
      return json({ access_token: ADMIN_TOKEN });
    }
    if (method === "POST" && path === "/web/auth/email/start") {
      const email = String(body?.email ?? "");
      if (!email.includes("@")) return json({ error: { code: "invalid_email", message: "bad email" } }, 400);
      const code = String(100000 + (codeSeq++ % 900000));
      codesByEmail.set(email, code);
      allSecrets.push(code);
      return json({ sent: true });
    }
    if (method === "GET" && path === "/v1/admin/email-capture") {
      if (!isAdmin) return json({ error: { code: "unauthorized", message: "admin only" } }, 401);
      const to = url.searchParams.get("to") ?? "";
      const code = codesByEmail.get(to);
      if (!code) return json({ error: { code: "not_found", message: "no captured email" } }, 404);
      return json({
        email: to,
        to,
        subject: "Your dl.new code",
        text: `Your dl.new sign-in code: ${code}`,
        capturedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    }
    if (method === "POST" && path === "/web/auth/email/verify") {
      const email = String(body?.email ?? "");
      const code = String(body?.code ?? "");
      if (codesByEmail.get(email) !== code) return json({ error: { code: "invalid_code", message: "bad code" } }, 400);
      let account = accountsByEmail.get(email);
      let created = false;
      if (!account) {
        accountSeq++;
        account = {
          accountId: `acct_${accountSeq}`,
          email,
          paid: false,
          sessionToken: `sess_${accountSeq}_${"t".repeat(16)}`,
          keys: [],
        };
        accountsByEmail.set(email, account);
        accountsByToken.set(account.sessionToken, account);
        allSecrets.push(account.sessionToken);
        created = true;
      }
      return json({ token: account.sessionToken, account: { accountId: account.accountId }, created });
    }
    if (method === "POST" && path === "/admin/e2e/plan") {
      if (!isAdmin) return json({ error: { code: "unauthorized", message: "admin only" } }, 401);
      const account = accountsByEmail.get(String(body?.email ?? ""));
      if (!account) return json({ error: { code: "no_account", message: "no account" } }, 404);
      account.paid = true;
      return json({ account: { accountId: account.accountId, plan: body?.plan } });
    }
    if (method === "POST" && path === "/web/api-keys") {
      if (!sessionAccount) return json({ error: { code: "unauthorized", message: "sign in first" } }, 401);
      const active = activeKeys(sessionAccount);
      if (active.length >= capOf(sessionAccount)) return json({ error: { code: "key_limit_reached", message: "key cap reached" } }, 409);
      const name = String(body?.name ?? "");
      if (active.some((key) => key.name === name)) return json({ error: { code: "key_name_taken", message: "name taken" } }, 409);
      keySeq++;
      const made: FakeKey = { id: `key_${keySeq}`, name, key: `dl_sk_test_${keySeq}_${"k".repeat(12)}`, revoked: false };
      sessionAccount.keys.push(made);
      accountsByKey.set(made.key, { account: sessionAccount, key: made });
      allSecrets.push(made.key);
      return json({ key: made.key, id: made.id, name: made.name }, 201);
    }
    if (method === "GET" && path === "/web/api-keys") {
      if (!sessionAccount) return json({ error: { code: "unauthorized", message: "sign in first" } }, 401);
      return json({
        keys: activeKeys(sessionAccount).map((key) => ({ id: key.id, name: key.name })),
        max: capOf(sessionAccount),
        maxToolKeys: 5,
      });
    }
    const deleteMatch = /^\/web\/api-keys\/([^/]+)$/.exec(path);
    if (method === "DELETE" && deleteMatch) {
      if (!sessionAccount) return json({ error: { code: "unauthorized", message: "sign in first" } }, 401);
      const found = sessionAccount.keys.find((key) => key.id === deleteMatch[1]);
      if (!found) return json({ error: { code: "key_not_found", message: "no key" } }, 404);
      found.revoked = true;
      return json({ id: found.id, revoked: true });
    }
    if (method === "GET" && path === "/v1/me") {
      const entry = accountsByKey.get(bearer);
      if (!entry || entry.key.revoked) return json({ error: { code: "invalid_key", message: "bad key" } }, 401);
      return json({ plan: "starter" });
    }
    if (method === "POST" && path === "/v1/cli-login/start") {
      loginSeq++;
      const login: FakeLogin = {
        loginId: `login_${loginSeq}_${"x".repeat(20)}`,
        userCode: `CODE-${String(1000 + loginSeq)}`,
        deviceName: String(body?.deviceName ?? ""),
        tool: String(body?.tool ?? "claude-code"),
        approved: false,
        decided: false,
        consumed: false,
        approvedAccount: null,
      };
      loginsById.set(login.loginId, login);
      loginsByCode.set(login.userCode, login);
      allSecrets.push(login.loginId, login.userCode);
      return json({
        loginId: login.loginId,
        userCode: login.userCode,
        verificationUri: `https://staging.dl.new/cli-login?code=${login.userCode}`,
        interval: 1,
        expiresIn: 60,
      });
    }
    const approveMatch = /^\/web\/cli-login\/([^/]+)\/approve$/.exec(path);
    if (method === "POST" && approveMatch) {
      if (!sessionAccount) return json({ error: { code: "unauthorized", message: "sign in first" } }, 401);
      const login = loginsByCode.get(decodeURIComponent(approveMatch[1] ?? ""));
      if (!login) return json({ error: { code: "cli_login_not_found", message: "unknown code" } }, 404);
      if (login.decided) return json({ error: { code: "cli_login_decided", message: "already answered" } }, 409);
      login.decided = true;
      login.approved = true;
      login.approvedAccount = sessionAccount.accountId;
      return json({ status: "approved" });
    }
    if (method === "POST" && path === "/v1/cli-login/poll") {
      const login = loginsById.get(String(body?.loginId ?? ""));
      if (!login) return json({ error: { code: "expired_token", message: "unknown login" } }, 410);
      if (login.consumed && !options.duplicateIssuance) return json({ error: { code: "expired_token", message: "already consumed" } }, 410);
      if (!login.approved) return json({ error: { code: "authorization_pending", message: "waiting" } }, 428);
      const account = [...accountsByEmail.values()].find((candidate) => candidate.accountId === login.approvedAccount);
      if (!account) return json({ error: { code: "expired_token", message: "no account" } }, 410);
      const active = activeKeys(account);
      if (active.length >= capOf(account)) {
        return json({ error: { code: options.capRefusalCode ?? "key_limit_reached", message: "key cap reached" } }, 409);
      }
      const base = `dl on ${login.deviceName}`.slice(0, 56);
      let name = base;
      let suffix = 2;
      while (active.some((key) => key.name === name)) {
        name = `${base} (${suffix})`;
        suffix++;
      }
      keySeq++;
      const made: FakeKey = { id: `key_${keySeq}`, name, key: `dl_sk_test_${keySeq}_${"k".repeat(12)}`, revoked: false };
      account.keys.push(made);
      accountsByKey.set(made.key, { account, key: made });
      allSecrets.push(made.key);
      if (!options.duplicateIssuance) login.consumed = true;
      return json({ key: made.key, keyId: made.id, accountId: account.accountId, plan: "starter", baseUrl: "https://api-staging.dl.new" });
    }
    return json({ error: { code: "not_found", message: `${method} ${path}` } }, 404);
  };

  return {
    fetchImpl,
    accountsByEmail,
    loginsById,
    secrets: () => [...allSecrets],
  };
}

async function startFakeServer(fetchImpl: (input: any, init?: any) => Promise<Response>) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
    const response = await fetchImpl(`http://127.0.0.1${req.url}`, { method: req.method, headers, body });
    const text = await response.text();
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" });
    res.end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function tempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("staging-cli-login-exercise config", () => {
  it("defaults to staging hosts and a disposable staging.dl.new email", () => {
    const config = readExerciseConfig({}, {});
    assert.equal(config.apiBase, "https://api-staging.dl.new");
    assert.equal(config.siteUrl, "https://staging.dl.new");
    assert.equal(config.deviceName, "staging-exercise");
    assert.deepEqual(config.cliCmd, ["dl"]);
    assert.equal(config.noCli, false);
    assert.equal(config.phase, "main");
    assert.match(config.email, /^exercise-[a-z0-9]+@staging\.dl\.new$/);
    assert.ok(!config.email.includes("+"));
  });

  it("derives unique, plus-free disposable emails that normalize to distinct inboxes", () => {
    const normalize = (email: string) => {
      const [local = "", domain = ""] = email.toLowerCase().split("@");
      return `${local.split("+")[0]}@${domain}`;
    };
    const config = readExerciseConfig({}, {});
    const cap = deriveEmail(config.email, "cap");
    const cli = deriveEmail(config.email, "cli");
    for (const email of [config.email, cap, cli]) {
      assert.ok(!email.includes("+"), `${email} must not contain +`);
      assert.match(email, /^[a-z0-9-]+@staging\.dl\.new$/);
    }
    assert.match(cap, /^exercise-[a-z0-9]+-cap-[a-z0-9]+@staging\.dl\.new$/);
    assert.match(cli, /^exercise-[a-z0-9]+-cli-[a-z0-9]+@staging\.dl\.new$/);
    assert.equal(new Set([config.email, cap, cli].map(normalize)).size, 3);
    const legacy = deriveEmail("exercise+legacy@staging.dl.new", "cap");
    assert.ok(!legacy.includes("+"));
    assert.match(legacy, /^exercise-cap-[a-z0-9]+@staging\.dl\.new$/);
  });

  it("refuses prod API and site hosts", () => {
    assert.throws(() => readExerciseConfig({}, { apiBase: "https://api.dl.new" }), /prod API host/);
    assert.throws(() => readExerciseConfig({}, { siteUrl: "https://dl.new" }), /prod site host/);
    assert.throws(() => readExerciseConfig({}, { apiBase: "https://api.dl.new", siteUrl: "https://dl.new" }), /prod/);
    assert.throws(() => readExerciseConfig({}, { apiBase: "https://directionallylocal.com" }), /prod API host/);
  });

  it("reads admin credentials from env and *_FILE", () => {
    const dir = tempDir("dl-exercise-config-");
    try {
      const tokenFile = join(dir, "admin-token");
      const refreshFile = join(dir, "refresh-token");
      writeFileSync(tokenFile, "file_admin_token\n");
      writeFileSync(refreshFile, "file_refresh_token\n");
      assert.equal(readExerciseConfig({ SMOKE_ADMIN_TOKEN: "env_admin_token" }, {}).adminToken, "env_admin_token");
      assert.equal(readExerciseConfig({ SMOKE_ADMIN_TOKEN_FILE: tokenFile }, {}).adminToken, "file_admin_token");
      assert.equal(readExerciseConfig({ SMOKE_ADMIN_REFRESH_TOKEN: "env_refresh" }, {}).adminRefreshToken, "env_refresh");
      assert.equal(readExerciseConfig({ SMOKE_ADMIN_REFRESH_TOKEN_FILE: refreshFile }, {}).adminRefreshToken, "file_refresh_token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses args and validates step D flags", () => {
    const args = parseArgs(["--no-cli", "--json", "--cli-cmd=node /tmp/fake.mjs", "--device-name=box", "--email=a@staging.dl.new"]);
    assert.equal(args.noCli, true);
    assert.equal(args.json, true);
    assert.equal(args.cliCmd, "node /tmp/fake.mjs");
    const config = readExerciseConfig({}, args);
    assert.deepEqual(config.cliCmd, ["node", "/tmp/fake.mjs"]);
    assert.equal(config.deviceName, "box");
    assert.equal(config.email, "a@staging.dl.new");
    assert.throws(() => readExerciseConfig({}, { phase: "poll-step-d", stateFile: "/tmp/state.json" }), /--expect/);
    assert.throws(() => readExerciseConfig({}, { phase: "prepare-step-d" }), /--state-file/);
    assert.throws(() => readExerciseConfig({}, { phase: "bogus" }), /--phase/);
  });
});

describe("staging-cli-login-exercise helpers", () => {
  it("masks keys and extracts email codes and CLI user codes", () => {
    assert.equal(maskKey("dl_sk_abcdefghijklmnop"), "dl_sk_…mnop");
    assert.equal(extractEmailCode("Your dl.new sign-in code: 123456"), "123456");
    assert.equal(extractEmailCode("no code here"), null);
    assert.equal(parseCliLoginCode("    Code   ABCD-EFGH   (check it matches the page)"), "ABCD-EFGH");
    assert.equal(parseCliLoginCode("Open https://staging.dl.new/cli-login?code=WXYZ-1234"), "WXYZ-1234");
    assert.equal(parseCliLoginCode("nothing"), null);
  });

  it("starts the login_upgrading stub server with the expected start and poll answers", async () => {
    const stub = await startLoginUpgradingStub();
    try {
      const start = await fetch(`${stub.url}/v1/cli-login/start`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(start.status, 200);
      const started = (await start.json()) as any;
      assert.equal(started.loginId, "L".repeat(32));
      assert.equal(started.userCode, "STUB-1234");
      assert.equal(started.verificationUri, `${stub.url}/cli-login?code=STUB-1234`);
      assert.equal(started.interval, 1);
      assert.equal(started.expiresIn, 60);
      const poll = await fetch(`${stub.url}/v1/cli-login/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ loginId: started.loginId }) });
      assert.equal(poll.status, 503);
      const body = (await poll.json()) as any;
      assert.equal(body.error.code, "login_upgrading");
      assert.equal(body.error.retryable, true);
      assert.match(body.error.message, /temporarily unavailable/);
    } finally {
      await stub.close();
    }
  });
});

describe("staging-cli-login-exercise main phase", () => {
  it("passes every main check against a candidate staging backend and never leaks secrets", async () => {
    const fake = createFakeStaging();
    const config = readExerciseConfig({ SMOKE_ADMIN_TOKEN: ADMIN_TOKEN }, { email: "exercise+main@staging.dl.new", noCli: true });
    const result = await runExercise(config, { fetchImpl: fake.fetchImpl });
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.results.map((entry) => entry.name),
      ["setup", "cycles-more-than-five", "revoked-name-reuse", "unrelated-key-untouched", "one-approval-one-issuance", "concurrent-polls", "genuine-cap-error"],
    );
    assert.ok(result.results.every((entry) => entry.ok), JSON.stringify(result.results));
    assert.ok(result.skipped.some((entry) => entry.name === "cli-login-upgrading"));
    assert.ok(result.skipped.some((entry) => entry.name === "cli-repeated-login"));
    const serialized = JSON.stringify(result);
    assert.ok(!/dl_sk_[A-Za-z0-9_-]{5,}/.test(serialized), "result JSON contains a full dl_sk_ key");
    for (const secret of fake.secrets()) {
      assert.ok(!serialized.includes(secret), `result JSON leaked a secret starting ${secret.slice(0, 6)}`);
    }
  });

  it("fails genuine-cap-error when the cap refusal is key_name_taken instead of key_limit_reached", async () => {
    const fake = createFakeStaging({ capRefusalCode: "key_name_taken" });
    const config = readExerciseConfig({ SMOKE_ADMIN_TOKEN: ADMIN_TOKEN }, { email: "exercise+capfail@staging.dl.new", noCli: true });
    const result = await runExercise(config, { fetchImpl: fake.fetchImpl });
    assert.equal(result.ok, false);
    const cap = result.results.find((entry) => entry.name === "genuine-cap-error");
    assert.ok(cap, "genuine-cap-error result missing");
    assert.equal(cap.ok, false);
    assert.match(cap.detail, /key_name_taken/);
  });

  it("fails one-approval and concurrent checks when a second poll issues a fresh key", async () => {
    const fake = createFakeStaging({ duplicateIssuance: true });
    const config = readExerciseConfig({ SMOKE_ADMIN_TOKEN: ADMIN_TOKEN }, { email: "exercise+dup@staging.dl.new", noCli: true });
    const result = await runExercise(config, { fetchImpl: fake.fetchImpl });
    assert.equal(result.ok, false);
    const one = result.results.find((entry) => entry.name === "one-approval-one-issuance");
    const concurrent = result.results.find((entry) => entry.name === "concurrent-polls");
    assert.ok(one && one.ok === false, "one-approval-one-issuance should fail");
    assert.ok(concurrent && concurrent.ok === false, "concurrent-polls should fail");
  });

  it("exchanges a refresh token at POST /admin/session", async () => {
    const fake = createFakeStaging();
    const config = readExerciseConfig({ SMOKE_ADMIN_REFRESH_TOKEN: REFRESH_TOKEN }, { email: "exercise+refresh@staging.dl.new", noCli: true });
    const result = await runExercise(config, { fetchImpl: fake.fetchImpl });
    assert.equal(result.ok, true);
  });
});

describe("staging-cli-login-exercise step D phases", () => {
  it("prepare-step-d writes a 0600 state file without polling, and poll-step-d finishes with one key", async () => {
    const fake = createFakeStaging();
    const dir = tempDir("dl-exercise-stepd-");
    const stateFile = join(dir, "state.json");
    try {
      const prepareConfig = readExerciseConfig(
        { SMOKE_ADMIN_TOKEN: ADMIN_TOKEN },
        { email: "exercise+stepd@staging.dl.new", phase: "prepare-step-d", stateFile },
      );
      const prepared = await runExercise(prepareConfig, { fetchImpl: fake.fetchImpl });
      assert.equal(prepared.ok, true, JSON.stringify(prepared.results));
      assert.ok(existsSync(stateFile));
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      assert.equal(state.apiBase, "https://api-staging.dl.new");
      assert.equal(state.email, "exercise+stepd@staging.dl.new");
      assert.ok(typeof state.loginId === "string" && state.loginId.length > 0);
      assert.ok(typeof state.userCode === "string" && state.userCode.length > 0);
      assert.ok(typeof state.sessionToken === "string" && state.sessionToken.length > 0);
      assert.deepEqual(state.keyIdsBefore, []);
      const login = fake.loginsById.get(state.loginId);
      assert.ok(login && login.approved === true && login.consumed === false, "prepare-step-d must approve but not poll");
      assert.ok(!JSON.stringify(prepared).includes(state.sessionToken), "prepare result leaked the session token");

      const pollConfig = readExerciseConfig({}, { phase: "poll-step-d", stateFile, expect: "key" });
      const polled = await runExercise(pollConfig, { fetchImpl: fake.fetchImpl });
      assert.equal(polled.ok, true, JSON.stringify(polled.results));
      assert.match(polled.results[0]?.detail ?? "", /active keys 1 == 1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("poll-step-d --expect=expired asserts 410 expired_token and unchanged active key count", async () => {
    const fake = createFakeStaging();
    const dir = tempDir("dl-exercise-stepd-exp-");
    const stateFile = join(dir, "state.json");
    try {
      const email = "exercise+expired@staging.dl.new";
      const start = await fake.fetchImpl("https://api-staging.dl.new/web/auth/email/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
      assert.equal(start.status, 200);
      const capture = await fake.fetchImpl(`https://api-staging.dl.new/v1/admin/email-capture?to=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      const captured = (await capture.json()) as any;
      const code = extractEmailCode(captured.text);
      assert.ok(code);
      const verify = await fake.fetchImpl("https://api-staging.dl.new/web/auth/email/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, code }) });
      const verified = (await verify.json()) as any;
      assert.equal(verify.status, 200);
      const plan = await fake.fetchImpl("https://api-staging.dl.new/admin/e2e/plan", { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ email, plan: "starter" }) });
      assert.equal(plan.status, 200);
      const made = await fake.fetchImpl("https://api-staging.dl.new/web/api-keys", { method: "POST", headers: { authorization: `Bearer ${verified.token}`, "content-type": "application/json" }, body: JSON.stringify({ name: "existing-key" }) });
      assert.equal(made.status, 201);
      const madeBody = (await made.json()) as any;
      writeFileSync(
        stateFile,
        JSON.stringify({
          apiBase: "https://api-staging.dl.new",
          siteUrl: "https://staging.dl.new",
          email,
          loginId: "login_unknown_00000000000000000000",
          userCode: "CODE-9999",
          accountId: verified.account.accountId,
          sessionToken: verified.token,
          keyIdsBefore: [madeBody.id],
        }),
        { mode: 0o600 },
      );
      chmodSync(stateFile, 0o600);
      const config = readExerciseConfig({}, { phase: "poll-step-d", stateFile, expect: "expired" });
      const result = await runExercise(config, { fetchImpl: fake.fetchImpl });
      assert.equal(result.ok, true, JSON.stringify(result.results));
      assert.match(result.results[0]?.detail ?? "", /410 expired_token/);
      assert.match(result.results[0]?.detail ?? "", /active keys 1 == 1/);
      const listed = await fake.fetchImpl("https://api-staging.dl.new/web/api-keys", { headers: { authorization: `Bearer ${verified.token}` } });
      const listedBody = (await listed.json()) as any;
      assert.equal(listedBody.keys.length, 1, "expired poll must not add a key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("staging-cli-login-exercise released CLI checks", () => {
  it("runLoginUpgradingCliCheck passes with a fake CLI that reports login_upgrading", async () => {
    const dir = tempDir("dl-exercise-fakecli-");
    try {
      const scriptPath = join(dir, "fake-cli.mjs");
      writeFileSync(
        scriptPath,
        [
          "const service = process.env.DL_SERVICE_URL;",
          "const start = await fetch(service + '/v1/cli-login/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });",
          "const started = await start.json();",
          "const poll = await fetch(service + '/v1/cli-login/poll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loginId: started.loginId }) });",
          "const body = await poll.json();",
          `if (poll.status === 503) { console.error("  ✗ The sign-in didn't finish: " + body.error.message); process.exit(1); }`,
          "process.exit(0);",
        ].join("\n"),
      );
      const config = readExerciseConfig({}, { cliCmd: `node ${scriptPath}`, email: "exercise+upgrading@staging.dl.new" });
      const result = await runLoginUpgradingCliCheck(config, { spawnImpl: spawn });
      assert.equal(result.ok, true, result.detail);
      assert.match(result.detail, /login_upgrading/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runLoginUpgradingCliCheck fails when the CLI exits 0 without the message", async () => {
    const dir = tempDir("dl-exercise-fakecli-bad-");
    try {
      const scriptPath = join(dir, "fake-cli.mjs");
      writeFileSync(scriptPath, "process.exit(0);\n");
      const config = readExerciseConfig({}, { cliCmd: `node ${scriptPath}`, email: "exercise+upgrading-bad@staging.dl.new" });
      const result = await runLoginUpgradingCliCheck(config, { spawnImpl: spawn });
      assert.equal(result.ok, false);
      assert.match(result.detail, /exit code 0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runReleasedCliCheck completes 7 logout -> login cycles with a fake CLI", async () => {
    const fake = createFakeStaging();
    const server = await startFakeServer(fake.fetchImpl);
    const dir = tempDir("dl-exercise-released-");
    try {
      const scriptPath = join(dir, "fake-cli.mjs");
      writeFileSync(
        scriptPath,
        [
          "import { mkdirSync, rmSync, writeFileSync } from 'node:fs';",
          "import { dirname, join } from 'node:path';",
          "const service = process.env.DL_SERVICE_URL;",
          "const configHome = process.env.XDG_CONFIG_HOME || join(process.env.HOME, '.config');",
          "const keyPath = join(configHome, 'directionallylocal', 'dl-key.json');",
          "const cmd = process.argv[2];",
          "if (cmd === 'logout') { rmSync(keyPath, { force: true }); process.exit(0); }",
          "if (cmd !== 'login') process.exit(2);",
          "const startRes = await fetch(service + '/v1/cli-login/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'dl', deviceName: 'staging-exercise' }) });",
          "const started = await startRes.json();",
          "console.log('    Code   ' + started.userCode + '   (check it matches the page)');",
          "console.log('Open ' + started.verificationUri);",
          "for (;;) {",
          "  await new Promise((resolve) => setTimeout(resolve, 25));",
          "  const pollRes = await fetch(service + '/v1/cli-login/poll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loginId: started.loginId }) });",
          "  const body = await pollRes.json();",
          "  if (pollRes.status === 200) {",
          "    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });",
          "    writeFileSync(keyPath, JSON.stringify({ version: 1, key: body.key, keyId: body.keyId }, null, 2) + '\\n', { mode: 0o600 });",
          "    process.exit(0);",
          "  }",
          "  if (pollRes.status === 428) continue;",
          `  console.error("  ✗ The sign-in didn't finish: " + (body.error?.message || 'error'));`,
          "  process.exit(1);",
          "}",
        ].join("\n"),
      );
      const email = "exercise+released@staging.dl.new";
      const config = readExerciseConfig(
        { SMOKE_ADMIN_TOKEN: ADMIN_TOKEN },
        { apiBase: server.url, siteUrl: server.url, email, deviceName: "staging-exercise", cliCmd: `node ${scriptPath}` },
      );
      // Sign in the third disposable identity through the fake backend.
      const start = await fake.fetchImpl(`${server.url}/web/auth/email/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
      assert.equal(start.status, 200);
      const capture = await fake.fetchImpl(`${server.url}/v1/admin/email-capture?to=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      const captured = (await capture.json()) as any;
      const code = extractEmailCode(captured.text);
      assert.ok(code);
      const verify = await fake.fetchImpl(`${server.url}/web/auth/email/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, code }) });
      const verified = (await verify.json()) as any;
      assert.equal(verify.status, 200);
      const plan = await fake.fetchImpl(`${server.url}/admin/e2e/plan`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ email, plan: "starter" }) });
      assert.equal(plan.status, 200);

      const result = await runReleasedCliCheck(config, { fetchImpl: fake.fetchImpl, spawnImpl: spawn, sessionToken: verified.token });
      assert.equal(result.ok, true, result.detail);
      assert.match(result.detail, /7 CLI cycles/);
      assert.match(result.detail, /7 distinct keyIds/);
      const listed = await fake.fetchImpl(`${server.url}/web/api-keys`, { headers: { authorization: `Bearer ${verified.token}` } });
      const listedBody = (await listed.json()) as any;
      assert.equal(listedBody.keys.length, 7);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
