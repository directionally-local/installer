#!/usr/bin/env node
// ENG-908: staging CLI login exercise for ENG-849. Runs against staging only (never prod) and
// exercises the staging-only email capture plus the candidate cli-login fixes:
//   - more than five logout -> login cycles on one device name (collision-safe key names)
//   - revoking a key and logging in again on the same device name
//   - an unrelated key is untouched by logins/revocations
//   - one approval issues exactly one key; a second poll is 410 expired_token
//   - five concurrent polls have exactly one winner
//   - a genuine key-cap refusal is 409 key_limit_reached (not key_name_taken) and the approval
//     stays usable after a key is revoked
//   - the released CLI refuses login_upgrading offline (stub server) and completes 7 real
//     logout -> login cycles on a third disposable identity
//
// Usage:
//   node services/free/scripts/staging-cli-login-exercise.mjs [--json] [--no-cli]
//     [--api-base=URL] [--site-url=URL] [--email=ADDR] [--device-name=NAME]
//     [--cli-cmd="dl"] [--state-file=PATH] [--phase=main|prepare-step-d|poll-step-d]
//     [--expect=expired|key]
//
// Admin credential: SMOKE_ADMIN_TOKEN | SMOKE_ADMIN_TOKEN_FILE or
// SMOKE_ADMIN_REFRESH_TOKEN | SMOKE_ADMIN_REFRESH_TOKEN_FILE (exchanged at POST /admin/session).
// Never prints secrets: keys are shown masked (first 6 + … + last 4) or by keyId; tokens, email
// codes, loginId, userCode and full email bodies are never printed.
//
// Step D (staging rollback window):
//   --phase=prepare-step-d --state-file=PATH
//     Signs in with the disposable email, starts and approves ONE login, and writes a 0600 JSON
//     state file { apiBase, siteUrl, email, loginId, userCode, accountId, sessionToken,
//     keyIdsBefore }. It does NOT poll the login. Only the path is reported. This leaves an
//     APPROVED, UNPOLLED login in cli_logins (not a persisted cli_login_issuance claim).
//   --phase=poll-step-d --state-file=PATH --expect=expired|key
//     Reads the state file and polls the saved loginId once.
//     --expect=key expects the approval to be consumed once (by the candidate if re-promoted, or
//     by the baseline legacy Worker if polled during rollback) and asserts 200 with a dl_sk_ key
//     and that GET /web/api-keys lists keyIdsBefore.length + 1 active keys (no second key).
//     --expect=expired expects 410 expired_token and asserts GET /web/api-keys active keys still
//     equals keyIdsBefore.length (no second/no new key).
//   A persisted cli_login_issuance claim only exists while a candidate poll is in flight and
//   cannot be created through the public HTTP API without a test-only route; PR #963's fixture
//   tests cover that state.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostOf, isProdHost } from "./smoke.mjs";

const DEFAULT_API_BASE = "https://api-staging.dl.new";
const DEFAULT_SITE_URL = "https://staging.dl.new";
const DEFAULT_DEVICE_NAME = "staging-exercise";
const DEFAULT_TIMEOUT_MS = 60_000;
const CLI_CYCLES = 7;
const CONCURRENT_POLLS = 5;

function firstLine(value, max = 160) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, "")}${path}`;
}

/** Read a credential from the env value or its *_FILE path (never echoed). */
function credential(env, name) {
  const file = env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }
  return String(env[name] ?? "").trim();
}

function uniqueId() {
  return `${Date.now().toString(36)}${randomUUID().slice(0, 8)}`;
}

/** Mask a key as first 6 + … + last 4 (never the full secret). */
export function maskKey(key) {
  const value = String(key ?? "");
  if (!value) return "";
  if (value.length <= 10) return `${value.slice(0, 2)}…`;
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** Extract the 6-digit sign-in code from a captured email body. */
export function extractEmailCode(text) {
  const body = String(text ?? "");
  const labelled = /(?:code[^0-9]{0,24})(\d{6})/i.exec(body);
  if (labelled) return labelled[1];
  const plain = /\b(\d{6})\b/.exec(body);
  return plain ? plain[1] : null;
}

/** Parse the CLI login user code from stdout (link first, then the Code line). */
export function parseCliLoginCode(output) {
  const text = String(output ?? "");
  const link = /cli-login\?code=([A-Za-z0-9-]{8,9})/.exec(text);
  if (link) return link[1];
  const line = /Code\s+([A-Za-z0-9-]{8,9})/.exec(text);
  return line ? line[1] : null;
}

/** Parse argv for the CLI. Only the flags this script owns. */
export function parseArgs(argv) {
  const args = { json: false, noCli: false, help: false };
  for (const arg of argv) {
    if (arg === "--json") args.json = true;
    else if (arg === "--no-cli") args.noCli = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--api-base=")) args.apiBase = arg.slice("--api-base=".length);
    else if (arg.startsWith("--site-url=")) args.siteUrl = arg.slice("--site-url=".length);
    else if (arg.startsWith("--email=")) args.email = arg.slice("--email=".length);
    else if (arg.startsWith("--device-name=")) args.deviceName = arg.slice("--device-name=".length);
    else if (arg.startsWith("--cli-cmd=")) args.cliCmd = arg.slice("--cli-cmd=".length);
    else if (arg.startsWith("--state-file=")) args.stateFile = arg.slice("--state-file=".length);
    else if (arg.startsWith("--phase=")) args.phase = arg.slice("--phase=".length);
    else if (arg.startsWith("--expect=")) args.expect = arg.slice("--expect=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** The exercise configuration from env + argv. Refuses prod API or site hosts. */
export function readExerciseConfig(env = process.env, args = {}) {
  const parsed = Array.isArray(args) ? parseArgs(args) : (args ?? {});
  const apiBase = String(parsed.apiBase || env.EXERCISE_API_BASE || DEFAULT_API_BASE).trim().replace(/\/+$/, "");
  const siteUrl = String(parsed.siteUrl || env.EXERCISE_SITE_URL || DEFAULT_SITE_URL).trim().replace(/\/+$/, "");
  if (isProdHost(apiBase)) throw new Error(`refusing prod API host ${hostOf(apiBase)}; use ${DEFAULT_API_BASE}`);
  if (isProdHost(siteUrl)) throw new Error(`refusing prod site host ${hostOf(siteUrl)}; use ${DEFAULT_SITE_URL}`);
  const phase = String(parsed.phase || env.EXERCISE_PHASE || "main").trim();
  if (!["main", "prepare-step-d", "poll-step-d"].includes(phase)) throw new Error("--phase must be main, prepare-step-d or poll-step-d");
  const expect = String(parsed.expect || env.EXERCISE_EXPECT || "").trim();
  if (phase === "poll-step-d" && expect !== "expired" && expect !== "key") throw new Error("--phase=poll-step-d needs --expect=expired or --expect=key");
  const stateFile = String(parsed.stateFile || env.EXERCISE_STATE_FILE || "").trim();
  if ((phase === "prepare-step-d" || phase === "poll-step-d") && !stateFile) throw new Error(`--phase=${phase} needs --state-file=PATH`);
  const email = String(parsed.email || env.EXERCISE_EMAIL || `exercise-${uniqueId()}@staging.dl.new`).trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("--email must be an email address");
  const deviceName = String(parsed.deviceName || env.EXERCISE_DEVICE_NAME || DEFAULT_DEVICE_NAME).trim();
  if (!deviceName) throw new Error("--device-name must not be empty");
  const cliCmdRaw = String(parsed.cliCmd || env.EXERCISE_CLI_CMD || "dl").trim();
  const cliCmd = cliCmdRaw.split(/\s+/).filter(Boolean);
  if (cliCmd.length === 0) throw new Error("--cli-cmd must name a command");
  const timeoutMs = Number.isFinite(Number(env.EXERCISE_TIMEOUT_MS)) && Number(env.EXERCISE_TIMEOUT_MS) > 0 ? Number(env.EXERCISE_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  return {
    apiBase,
    siteUrl,
    email,
    deviceName,
    cliCmd,
    noCli: Boolean(parsed.noCli || env.EXERCISE_NO_CLI === "1"),
    stateFile,
    phase,
    expect,
    json: Boolean(parsed.json),
    adminToken: credential(env, "SMOKE_ADMIN_TOKEN"),
    adminRefreshToken: credential(env, "SMOKE_ADMIN_REFRESH_TOKEN"),
    timeoutMs,
  };
}

async function fetchJson(fetchImpl, url, init, timeoutMs) {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { response, text, body };
}

function sanitizeText(text, secrets) {
  let out = String(text ?? "");
  out = out.replace(/dl_sk_[A-Za-z0-9_-]+/g, (match) => maskKey(match));
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4 && !secret.startsWith("dl_sk_")) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

function createRecorder(log) {
  const results = [];
  const skipped = [];
  const secrets = new Set();
  const addSecret = (value) => {
    if (typeof value === "string" && value.length >= 4) secrets.add(value);
  };
  const sanitize = (text) => sanitizeText(text, secrets);
  const record = (name, ok, detail) => {
    const clean = sanitize(detail);
    results.push({ name, ok, detail: clean });
    log(`${ok ? "PASS" : "FAIL"} ${name}: ${clean}`);
    return ok;
  };
  const skip = (name, detail) => {
    const clean = sanitize(detail);
    skipped.push({ name, detail: clean });
    log(`SKIP ${name}: ${clean}`);
  };
  const guard = async (name, fn) => {
    try {
      const { ok, detail } = await fn();
      return record(name, ok, detail);
    } catch (error) {
      const message = error?.name === "TimeoutError" ? "timed out" : firstLine(error?.message || String(error));
      return record(name, false, message);
    }
  };
  const finish = () => ({
    ok: results.length > 0 && results.every((result) => result.ok),
    results: results.map((result) => ({ ...result, detail: sanitize(result.detail) })),
    skipped: skipped.map((entry) => ({ ...entry, detail: sanitize(entry.detail) })),
  });
  return { results, skipped, secrets, addSecret, sanitize, record, skip, guard, finish };
}

export function deriveEmail(email, tag) {
  const value = String(email);
  const at = value.lastIndexOf("@");
  if (at <= 0) return `exercise-${tag}-${uniqueId()}@staging.dl.new`;
  const local = value.slice(0, at);
  const plus = local.indexOf("+");
  const base = plus >= 0 ? local.slice(0, plus) : local;
  return `${base}-${tag}-${uniqueId()}@${value.slice(at + 1)}`;
}

async function resolveAdminToken(config, fetchImpl, rec) {
  if (config.adminToken) {
    rec.addSecret(config.adminToken);
    return config.adminToken;
  }
  if (!config.adminRefreshToken) throw new Error("missing SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN (or their *_FILE paths)");
  rec.addSecret(config.adminRefreshToken);
  const session = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/admin/session"),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: config.adminRefreshToken }) },
    config.timeoutMs,
  );
  if (session.response.status !== 200 || typeof session.body?.access_token !== "string" || !session.body.access_token) {
    throw new Error(`POST /admin/session ${session.response.status} ${firstLine(session.body?.error?.message || session.text, 100)}`);
  }
  rec.addSecret(session.body.access_token);
  return session.body.access_token;
}

async function signInDisposable(config, fetchImpl, adminToken, email, rec) {
  const start = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/web/auth/email/start"),
    { method: "POST", headers: { "content-type": "application/json", origin: config.siteUrl }, body: JSON.stringify({ email }) },
    config.timeoutMs,
  );
  if (start.response.status !== 200) throw new Error(`POST /web/auth/email/start ${start.response.status} ${firstLine(start.body?.error?.message || start.text, 100)}`);
  const capture = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, `/v1/admin/email-capture?to=${encodeURIComponent(email)}`),
    { headers: { authorization: `Bearer ${adminToken}`, "cache-control": "no-cache" } },
    config.timeoutMs,
  );
  if (capture.response.status !== 200) throw new Error(`GET /v1/admin/email-capture ${capture.response.status} ${firstLine(capture.body?.error?.message || capture.text, 100)}`);
  const code = extractEmailCode(capture.body?.text);
  if (!code) throw new Error("no 6-digit code in the captured email");
  rec.addSecret(code);
  const verify = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/web/auth/email/verify"),
    { method: "POST", headers: { "content-type": "application/json", origin: config.siteUrl }, body: JSON.stringify({ email, code }) },
    config.timeoutMs,
  );
  if (verify.response.status !== 200) throw new Error(`POST /web/auth/email/verify ${verify.response.status} ${firstLine(verify.body?.error?.message || verify.text, 100)}`);
  const sessionToken = verify.body?.token;
  const accountId = verify.body?.account?.accountId;
  if (typeof sessionToken !== "string" || !sessionToken) throw new Error("verify response has no token");
  if (accountId === undefined || accountId === null) throw new Error("verify response has no account.accountId");
  rec.addSecret(sessionToken);
  return { sessionToken, accountId, created: verify.body?.created === true };
}

async function setPlan(config, fetchImpl, adminToken, email, plan) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/admin/e2e/plan"),
    { method: "POST", headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ email, plan }) },
    config.timeoutMs,
  );
  if (res.response.status !== 200) throw new Error(`POST /admin/e2e/plan ${res.response.status} ${firstLine(res.body?.error?.message || res.text, 100)}`);
  return res.body;
}

async function createKey(config, fetchImpl, sessionToken, name) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/web/api-keys"),
    { method: "POST", headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json", origin: config.siteUrl }, body: JSON.stringify({ name }) },
    config.timeoutMs,
  );
  if (res.response.status !== 201) throw new Error(`POST /web/api-keys ${res.response.status} ${firstLine(res.body?.error?.message || res.text, 100)}`);
  const key = res.body?.key;
  const id = res.body?.id;
  if (typeof key !== "string" || !key.startsWith("dl_sk_")) throw new Error("POST /web/api-keys did not return a dl_sk_ key");
  if (typeof id !== "string" || !id) throw new Error("POST /web/api-keys did not return an id");
  return { key, id, name };
}

async function listKeys(config, fetchImpl, sessionToken) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/web/api-keys"),
    { headers: { authorization: `Bearer ${sessionToken}`, "cache-control": "no-cache" } },
    config.timeoutMs,
  );
  if (res.response.status !== 200) throw new Error(`GET /web/api-keys ${res.response.status} ${firstLine(res.body?.error?.message || res.text, 100)}`);
  const keys = Array.isArray(res.body?.keys) ? res.body.keys : [];
  const max = Number.isFinite(Number(res.body?.max)) ? Number(res.body.max) : Number.isFinite(Number(res.body?.maxToolKeys)) ? Number(res.body.maxToolKeys) : 10;
  return { keys, max };
}

async function revokeKey(config, fetchImpl, sessionToken, id) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, `/web/api-keys/${encodeURIComponent(id)}`),
    { method: "DELETE", headers: { authorization: `Bearer ${sessionToken}`, origin: config.siteUrl } },
    config.timeoutMs,
  );
  if (res.response.status !== 200 && res.response.status !== 204) throw new Error(`DELETE /web/api-keys/${id} ${res.response.status} ${firstLine(res.body?.error?.message || res.text, 100)}`);
  return res.body;
}

async function meStatus(config, fetchImpl, key) {
  const res = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/me"), { headers: { authorization: `Bearer ${key}` } }, config.timeoutMs);
  return res.response.status;
}

async function startLogin(config, fetchImpl, deviceName) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/v1/cli-login/start"),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "dl", deviceName }) },
    config.timeoutMs,
  );
  if (res.response.status !== 200) throw new Error(`POST /v1/cli-login/start ${res.response.status} ${firstLine(res.body?.error?.message || res.text, 100)}`);
  const loginId = res.body?.loginId;
  const userCode = res.body?.userCode;
  if (typeof loginId !== "string" || !loginId) throw new Error("cli-login start has no loginId");
  if (typeof userCode !== "string" || !userCode) throw new Error("cli-login start has no userCode");
  return { loginId, userCode, verificationUri: res.body?.verificationUri, interval: res.body?.interval, expiresIn: res.body?.expiresIn };
}

async function approveLogin(config, fetchImpl, sessionToken, userCode) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, `/web/cli-login/${encodeURIComponent(userCode)}/approve`),
    { method: "POST", headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json", origin: config.siteUrl }, body: "{}" },
    config.timeoutMs,
  );
  return { status: res.response.status, body: res.body, text: res.text };
}

async function pollLogin(config, fetchImpl, loginId) {
  const res = await fetchJson(
    fetchImpl,
    joinUrl(config.apiBase, "/v1/cli-login/poll"),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ loginId }) },
    config.timeoutMs,
  );
  return { status: res.response.status, body: res.body, text: res.text };
}

async function loginCycleHttp(config, fetchImpl, sessionToken, deviceName, rec) {
  const started = await startLogin(config, fetchImpl, deviceName);
  rec.addSecret(started.loginId);
  rec.addSecret(started.userCode);
  const approved = await approveLogin(config, fetchImpl, sessionToken, started.userCode);
  if (approved.status !== 200) throw new Error(`approve returned ${approved.status} ${firstLine(approved.body?.error?.message || approved.text, 100)}`);
  const polled = await pollLogin(config, fetchImpl, started.loginId);
  if (polled.status !== 200) throw new Error(`poll returned ${polled.status} ${firstLine(polled.body?.error?.message || polled.text, 100)}`);
  const key = polled.body?.key;
  const keyId = polled.body?.keyId;
  if (typeof key !== "string" || !key.startsWith("dl_sk_")) throw new Error("poll did not return a dl_sk_ key");
  if (typeof keyId !== "string" || !keyId) throw new Error("poll did not return a keyId");
  rec.addSecret(key);
  return { ...started, key, keyId };
}

/** Start the offline stub server that answers start 200 and every poll 503 login_upgrading. */
export async function startLoginUpgradingStub() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "POST" && url.pathname === "/v1/cli-login/start") {
      const port = server.address()?.port ?? 0;
      send(200, {
        loginId: "L".repeat(32),
        userCode: "STUB-1234",
        verificationUri: `http://127.0.0.1:${port}/cli-login?code=STUB-1234`,
        interval: 1,
        expiresIn: 60,
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/cli-login/poll") {
      send(503, {
        error: {
          code: "login_upgrading",
          message: "Sign-in is temporarily unavailable while the service updates. Try again shortly.",
          retryable: true,
        },
      });
      return;
    }
    send(404, { error: { code: "not_found", message: "not found" } });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function runCliCommand(config, { spawnImpl = spawn, args, env, timeoutMs }) {
  const [cmd, ...baseArgs] = config.cliCmd;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(cmd, [...baseArgs, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        reject(new Error(`CLI timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
    child.on("close", (exitCode, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: exitCode ?? (signal ? 1 : 0), signal, stdout, stderr });
      }
    });
  });
}

function runCliLoginOnce(config, { fetchImpl, spawnImpl = spawn, sessionToken, env, timeoutMs }) {
  const [cmd, ...baseArgs] = config.cliCmd;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(cmd, [...baseArgs, "login"], { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let approved = false;
    let userCode = null;
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        reject(new Error(`CLI login timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    const fail = (error) => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    };
    const maybeApprove = async () => {
      if (approved) return;
      const found = parseCliLoginCode(stdout);
      if (!found) return;
      approved = true;
      userCode = found;
      try {
        const res = await fetchJson(
          fetchImpl,
          joinUrl(config.apiBase, `/web/cli-login/${encodeURIComponent(found)}/approve`),
          { method: "POST", headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json", origin: config.siteUrl }, body: "{}" },
          config.timeoutMs,
        );
        if (res.response.status !== 200) fail(new Error(`approve returned ${res.response.status}`));
      } catch (error) {
        fail(error);
      }
    };
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
      void maybeApprove();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => fail(error));
    child.on("close", (exitCode, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: exitCode ?? (signal ? 1 : 0), signal, stdout, stderr, userCode });
      }
    });
  });
}

/** Offline check: the released CLI shows the login_upgrading message and writes no key file. */
export async function runLoginUpgradingCliCheck(config, { spawnImpl = spawn, log = () => {}, timeoutMs = config.timeoutMs } = {}) {
  const stub = await startLoginUpgradingStub();
  const tmp = mkdtempSync(join(tmpdir(), "dl-cli-upgrading-"));
  try {
    const env = { ...process.env, DL_SERVICE_URL: stub.url, DL_NO_BROWSER: "1", DL_NO_TELEMETRY: "1", CI: "1", HOME: tmp, XDG_CONFIG_HOME: tmp, NO_COLOR: "1", TERM: "dumb" };
    const result = await runCliCommand(config, { spawnImpl, args: ["login"], env, timeoutMs });
    const combined = `${result.stdout}\n${result.stderr}`;
    const problems = [];
    if (result.exitCode !== 1) problems.push(`exit code ${result.exitCode}, expected 1`);
    if (!combined.includes("The sign-in didn't finish:")) problems.push('missing "The sign-in didn\'t finish:"');
    if (!combined.includes("temporarily unavailable")) problems.push('missing "temporarily unavailable"');
    const keyPath = join(tmp, "directionallylocal", "dl-key.json");
    if (existsSync(keyPath)) problems.push("key file was written");
    if (problems.length) return { ok: false, detail: problems.join("; ") };
    log("cli-login-upgrading: exit 1, login_upgrading message shown, no key file");
    return { ok: true, detail: "exit 1, login_upgrading message shown, no key file" };
  } catch (error) {
    return { ok: false, detail: firstLine(error?.message || String(error)) };
  } finally {
    await stub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Real CLI check: 7 logout -> login cycles on one device name, approving each via the web token. */
export async function runReleasedCliCheck(config, { fetchImpl = fetch, spawnImpl = spawn, sessionToken, log = () => {}, timeoutMs = config.timeoutMs } = {}) {
  const keyIds = new Set();
  const tmp = mkdtempSync(join(tmpdir(), "dl-cli-exercise-"));
  const keyPath = join(tmp, "directionallylocal", "dl-key.json");
  try {
    const env = { ...process.env, DL_SERVICE_URL: config.apiBase, DL_NO_BROWSER: "1", DL_NO_TELEMETRY: "1", CI: "1", HOME: tmp, XDG_CONFIG_HOME: tmp, NO_COLOR: "1", TERM: "dumb" };
    for (let cycle = 1; cycle <= CLI_CYCLES; cycle++) {
      if (existsSync(keyPath)) return { ok: false, detail: `cycle ${cycle}: key file present before login` };
      const result = await runCliLoginOnce(config, { fetchImpl, spawnImpl, sessionToken, env, timeoutMs });
      if (result.exitCode !== 0) return { ok: false, detail: `cycle ${cycle}: CLI exited ${result.exitCode}` };
      if (!existsSync(keyPath)) return { ok: false, detail: `cycle ${cycle}: key file missing` };
      const mode = statSync(keyPath).mode & 0o777;
      if (mode !== 0o600) return { ok: false, detail: `cycle ${cycle}: key file mode ${mode.toString(8)}, expected 600` };
      let saved;
      try {
        saved = JSON.parse(readFileSync(keyPath, "utf8"));
      } catch {
        return { ok: false, detail: `cycle ${cycle}: key file is not JSON` };
      }
      if (typeof saved?.key !== "string" || !saved.key.startsWith("dl_sk_")) return { ok: false, detail: `cycle ${cycle}: saved key is not dl_sk_` };
      if (typeof saved?.keyId !== "string" || !saved.keyId) return { ok: false, detail: `cycle ${cycle}: saved keyId missing` };
      if (keyIds.has(saved.keyId)) return { ok: false, detail: `cycle ${cycle}: duplicate keyId ${saved.keyId}` };
      keyIds.add(saved.keyId);
      if (result.stdout.includes(saved.key) || result.stderr.includes(saved.key)) return { ok: false, detail: `cycle ${cycle}: raw key appeared in CLI output` };
      const logout = await runCliCommand(config, { spawnImpl, args: ["logout"], env, timeoutMs });
      if (logout.exitCode !== 0) return { ok: false, detail: `cycle ${cycle}: logout exited ${logout.exitCode}` };
      if (existsSync(keyPath)) return { ok: false, detail: `cycle ${cycle}: logout left the key file` };
      log(`cli-repeated-login: cycle ${cycle}/${CLI_CYCLES} ok (keyId ${saved.keyId})`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { ok: true, detail: `${CLI_CYCLES} CLI cycles on one temp dir, ${keyIds.size} distinct keyIds, mode 0600, no key in output, logout removed key file` };
}

async function runMain(config, { fetchImpl, spawnImpl, log, now }) {
  const rec = createRecorder(log);
  let adminToken;
  let sessionToken;
  let accountId;
  let unrelatedKey;
  let unrelatedId;
  const setupOk = await rec.guard("setup", async () => {
    adminToken = await resolveAdminToken(config, fetchImpl, rec);
    const signed = await signInDisposable(config, fetchImpl, adminToken, config.email, rec);
    sessionToken = signed.sessionToken;
    accountId = signed.accountId;
    await setPlan(config, fetchImpl, adminToken, config.email, "starter");
    const made = await createKey(config, fetchImpl, sessionToken, "exercise-unrelated");
    unrelatedKey = made.key;
    unrelatedId = made.id;
    rec.addSecret(unrelatedKey);
    return { ok: true, detail: `signed in ${config.email} (account ${accountId}), plan starter, unrelated key ${maskKey(unrelatedKey)} (${unrelatedId})` };
  });
  if (!setupOk) return rec.finish();

  const cycleKeys = [];
  await rec.guard("cycles-more-than-five", async () => {
    for (let i = 1; i <= CLI_CYCLES; i++) {
      const cycle = await loginCycleHttp(config, fetchImpl, sessionToken, config.deviceName, rec);
      cycleKeys.push(cycle);
    }
    const keyIds = new Set(cycleKeys.map((cycle) => cycle.keyId));
    const keys = new Set(cycleKeys.map((cycle) => cycle.key));
    if (keyIds.size !== CLI_CYCLES) return { ok: false, detail: `expected ${CLI_CYCLES} distinct keyIds, got ${keyIds.size}` };
    if (keys.size !== CLI_CYCLES) return { ok: false, detail: `expected ${CLI_CYCLES} distinct keys, got ${keys.size}` };
    const listed = await listKeys(config, fetchImpl, sessionToken);
    const listedIds = new Set(listed.keys.map((key) => key.id));
    const missing = cycleKeys.filter((cycle) => !listedIds.has(cycle.keyId));
    if (missing.length) return { ok: false, detail: `${missing.length} cycle key(s) not listed by GET /web/api-keys` };
    return { ok: true, detail: `${CLI_CYCLES} cycles, ${CLI_CYCLES} distinct keyIds, all listed` };
  });

  await rec.guard("revoked-name-reuse", async () => {
    if (cycleKeys.length === 0) return { ok: false, detail: "no cycle key to revoke (cycles check failed)" };
    const victim = cycleKeys[0];
    await revokeKey(config, fetchImpl, sessionToken, victim.keyId);
    const revokedStatus = await meStatus(config, fetchImpl, victim.key);
    if (revokedStatus !== 401) return { ok: false, detail: `revoked key GET /v1/me returned ${revokedStatus}, expected 401` };
    const relogin = await loginCycleHttp(config, fetchImpl, sessionToken, config.deviceName, rec);
    const oldIds = new Set(cycleKeys.map((cycle) => cycle.keyId));
    if (oldIds.has(relogin.keyId)) return { ok: false, detail: `relogin reused keyId ${relogin.keyId}` };
    if (relogin.key === victim.key) return { ok: false, detail: "relogin reused the revoked key secret" };
    cycleKeys.push(relogin);
    return { ok: true, detail: `revoked ${victim.keyId}, GET /v1/me 401, relogin keyId ${relogin.keyId} is new` };
  });

  await rec.guard("unrelated-key-untouched", async () => {
    const listed = await listKeys(config, fetchImpl, sessionToken);
    if (!listed.keys.some((key) => key.id === unrelatedId)) return { ok: false, detail: `unrelated key ${unrelatedId} is not listed` };
    const status = await meStatus(config, fetchImpl, unrelatedKey);
    if (status !== 200) return { ok: false, detail: `unrelated key GET /v1/me returned ${status}, expected 200` };
    return { ok: true, detail: `unrelated key ${maskKey(unrelatedKey)} (${unrelatedId}) listed and GET /v1/me 200` };
  });

  await rec.guard("one-approval-one-issuance", async () => {
    const before = await listKeys(config, fetchImpl, sessionToken);
    const started = await startLogin(config, fetchImpl, config.deviceName);
    rec.addSecret(started.loginId);
    rec.addSecret(started.userCode);
    const first = await approveLogin(config, fetchImpl, sessionToken, started.userCode);
    if (first.status !== 200) return { ok: false, detail: `first approve returned ${first.status}` };
    const second = await approveLogin(config, fetchImpl, sessionToken, started.userCode);
    if (second.status !== 409 || second.body?.error?.code !== "cli_login_decided") {
      return { ok: false, detail: `second approve returned ${second.status} ${second.body?.error?.code ?? ""}, expected 409 cli_login_decided` };
    }
    const polled = await pollLogin(config, fetchImpl, started.loginId);
    if (polled.status !== 200 || typeof polled.body?.key !== "string" || !polled.body.key.startsWith("dl_sk_")) {
      return { ok: false, detail: `poll returned ${polled.status}, expected 200 dl_sk_ key` };
    }
    rec.addSecret(polled.body.key);
    const again = await pollLogin(config, fetchImpl, started.loginId);
    if (again.status !== 410 || again.body?.error?.code !== "expired_token") {
      return { ok: false, detail: `second poll returned ${again.status} ${again.body?.error?.code ?? ""}, expected 410 expired_token` };
    }
    const after = await listKeys(config, fetchImpl, sessionToken);
    if (after.keys.length !== before.keys.length + 1) {
      return { ok: false, detail: `key list grew by ${after.keys.length - before.keys.length}, expected 1` };
    }
    return { ok: true, detail: "second approve 409 cli_login_decided, second poll 410 expired_token, keys +1" };
  });

  await rec.guard("concurrent-polls", async () => {
    const before = await listKeys(config, fetchImpl, sessionToken);
    const started = await startLogin(config, fetchImpl, config.deviceName);
    rec.addSecret(started.loginId);
    rec.addSecret(started.userCode);
    const approved = await approveLogin(config, fetchImpl, sessionToken, started.userCode);
    if (approved.status !== 200) return { ok: false, detail: `approve returned ${approved.status}` };
    const polls = await Promise.all(Array.from({ length: CONCURRENT_POLLS }, () => pollLogin(config, fetchImpl, started.loginId)));
    const winners = polls.filter((poll) => poll.status === 200 && typeof poll.body?.key === "string" && poll.body.key.startsWith("dl_sk_"));
    for (const winner of winners) rec.addSecret(winner.body.key);
    if (winners.length !== 1) return { ok: false, detail: `expected exactly 1 winning poll, got ${winners.length}` };
    const losers = polls.filter((poll) => poll !== winners[0]);
    const bad = losers.filter((poll) => poll.status !== 410 && poll.status !== 429);
    if (bad.length) return { ok: false, detail: `non-winning polls returned ${bad.map((poll) => poll.status).join(",")}, expected 410 and/or 429` };
    const after = await listKeys(config, fetchImpl, sessionToken);
    if (after.keys.length !== before.keys.length + 1) {
      return { ok: false, detail: `key list grew by ${after.keys.length - before.keys.length}, expected 1` };
    }
    return { ok: true, detail: `1 winner, ${losers.length} non-200 (${[...new Set(losers.map((poll) => poll.status))].join("/")}), keys +1` };
  });

  await rec.guard("genuine-cap-error", async () => {
    const capEmail = deriveEmail(config.email, "cap");
    const capIdentity = await signInDisposable(config, fetchImpl, adminToken, capEmail, rec);
    await setPlan(config, fetchImpl, adminToken, capEmail, "starter");
    const capSession = capIdentity.sessionToken;
    const initial = await listKeys(config, fetchImpl, capSession);
    const cap = initial.max;
    if (!Number.isFinite(cap) || cap <= 0) return { ok: false, detail: `invalid key cap ${cap}` };
    for (let i = initial.keys.length; i < cap; i++) {
      const made = await createKey(config, fetchImpl, capSession, `filler-${i + 1}`);
      rec.addSecret(made.key);
    }
    const filled = await listKeys(config, fetchImpl, capSession);
    if (filled.keys.length !== cap) return { ok: false, detail: `filled to ${filled.keys.length} keys, expected cap ${cap}` };
    const started = await startLogin(config, fetchImpl, config.deviceName);
    rec.addSecret(started.loginId);
    rec.addSecret(started.userCode);
    const approved = await approveLogin(config, fetchImpl, capSession, started.userCode);
    if (approved.status !== 200) return { ok: false, detail: `approve returned ${approved.status}` };
    const refused = await pollLogin(config, fetchImpl, started.loginId);
    const code = refused.body?.error?.code;
    if (refused.status !== 409 || code !== "key_limit_reached") {
      return { ok: false, detail: `cap poll returned ${refused.status} ${code ?? ""}, expected 409 key_limit_reached` };
    }
    const filler = filled.keys.find((key) => typeof key.name === "string" && key.name.startsWith("filler-")) ?? filled.keys[0];
    await revokeKey(config, fetchImpl, capSession, filler.id);
    const retried = await pollLogin(config, fetchImpl, started.loginId);
    if (retried.status !== 200 || typeof retried.body?.key !== "string" || !retried.body.key.startsWith("dl_sk_")) {
      return { ok: false, detail: `retry poll returned ${retried.status}, expected 200 dl_sk_ key` };
    }
    rec.addSecret(retried.body.key);
    const final = await listKeys(config, fetchImpl, capSession);
    if (final.keys.length !== cap) return { ok: false, detail: `final active keys ${final.keys.length}, expected cap ${cap}` };
    return { ok: true, detail: `cap ${cap}: poll 409 key_limit_reached, retry after revoke 200, active keys ${final.keys.length} == cap` };
  });

  if (config.noCli) {
    rec.skip("cli-login-upgrading", "skipped: --no-cli");
    rec.skip("cli-repeated-login", "skipped: --no-cli");
  } else {
    await rec.guard("cli-login-upgrading", async () => runLoginUpgradingCliCheck(config, { spawnImpl, log, timeoutMs: config.timeoutMs }));
    await rec.guard("cli-repeated-login", async () => {
      const cliEmail = deriveEmail(config.email, "cli");
      const cliIdentity = await signInDisposable(config, fetchImpl, adminToken, cliEmail, rec);
      await setPlan(config, fetchImpl, adminToken, cliEmail, "starter");
      return runReleasedCliCheck(config, { fetchImpl, spawnImpl, sessionToken: cliIdentity.sessionToken, log, timeoutMs: config.timeoutMs });
    });
  }
  return rec.finish();
}

async function runPrepareStepD(config, { fetchImpl, log }) {
  const rec = createRecorder(log);
  await rec.guard("prepare-step-d", async () => {
    const adminToken = await resolveAdminToken(config, fetchImpl, rec);
    const signed = await signInDisposable(config, fetchImpl, adminToken, config.email, rec);
    await setPlan(config, fetchImpl, adminToken, config.email, "starter");
    const before = await listKeys(config, fetchImpl, signed.sessionToken);
    const started = await startLogin(config, fetchImpl, config.deviceName);
    rec.addSecret(started.loginId);
    rec.addSecret(started.userCode);
    const approved = await approveLogin(config, fetchImpl, signed.sessionToken, started.userCode);
    if (approved.status !== 200) throw new Error(`approve returned ${approved.status}`);
    const state = {
      apiBase: config.apiBase,
      siteUrl: config.siteUrl,
      email: config.email,
      loginId: started.loginId,
      userCode: started.userCode,
      accountId: signed.accountId,
      sessionToken: signed.sessionToken,
      keyIdsBefore: before.keys.map((key) => key.id),
    };
    mkdirSync(dirname(config.stateFile), { recursive: true, mode: 0o700 });
    writeFileSync(config.stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    chmodSync(config.stateFile, 0o600);
    return { ok: true, detail: `state written to ${config.stateFile} (0600); login approved, not polled (no persisted cli_login_issuance claim)` };
  });
  return rec.finish();
}

async function runPollStepD(config, { fetchImpl, log }) {
  const rec = createRecorder(log);
  await rec.guard("poll-step-d", async () => {
    let state;
    try {
      state = JSON.parse(readFileSync(config.stateFile, "utf8"));
    } catch (error) {
      throw new Error(`cannot read state file ${config.stateFile}: ${firstLine(error?.message || String(error))}`);
    }
    if (!state || typeof state !== "object") throw new Error("state file is not a JSON object");
    if (isProdHost(state.apiBase) || isProdHost(state.siteUrl)) throw new Error("state file names a prod host; refusing");
    rec.addSecret(state.sessionToken);
    rec.addSecret(state.loginId);
    rec.addSecret(state.userCode);
    const scoped = { ...config, apiBase: state.apiBase, siteUrl: state.siteUrl };
    const beforeIds = Array.isArray(state.keyIdsBefore) ? state.keyIdsBefore : [];
    const polled = await pollLogin(scoped, fetchImpl, state.loginId);
    const code = polled.body?.error?.code;
    if (config.expect === "expired") {
      if (polled.status !== 410 || code !== "expired_token") return { ok: false, detail: `poll returned ${polled.status} ${code ?? ""}, expected 410 expired_token` };
      const listed = await listKeys(scoped, fetchImpl, state.sessionToken);
      if (listed.keys.length !== beforeIds.length) {
        return { ok: false, detail: `active keys ${listed.keys.length}, expected ${beforeIds.length} (no second/no new key)` };
      }
      return { ok: true, detail: `poll 410 expired_token (expected expired), active keys ${listed.keys.length} == ${beforeIds.length}` };
    }
    if (polled.status !== 200 || typeof polled.body?.key !== "string" || !polled.body.key.startsWith("dl_sk_")) {
      return { ok: false, detail: `poll returned ${polled.status} ${code ?? ""}, expected 200 dl_sk_ key` };
    }
    rec.addSecret(polled.body.key);
    const keyId = polled.body?.keyId;
    if (typeof keyId === "string" && beforeIds.includes(keyId)) return { ok: false, detail: `poll returned an existing keyId ${keyId}` };
    const listed = await listKeys(scoped, fetchImpl, state.sessionToken);
    if (listed.keys.length !== beforeIds.length + 1) {
      return { ok: false, detail: `active keys ${listed.keys.length}, expected ${beforeIds.length + 1} (no second key)` };
    }
    return { ok: true, detail: `poll 200 key ${maskKey(polled.body.key)} (${keyId ?? "no keyId"}), approval consumed once, active keys ${listed.keys.length} == ${beforeIds.length + 1}` };
  });
  return rec.finish();
}

/**
 * Run the exercise and return { ok, results: [{ name, ok, detail }], skipped: [{ name, detail }] }.
 * fetchImpl, spawnImpl, log and now are injectable for tests.
 */
export async function runExercise(config, { fetchImpl = fetch, spawnImpl = spawn, log = () => {}, now = Date.now } = {}) {
  const guardErrors = [];
  if (isProdHost(config.apiBase)) guardErrors.push(`refusing prod API host ${hostOf(config.apiBase)}`);
  if (isProdHost(config.siteUrl)) guardErrors.push(`refusing prod site host ${hostOf(config.siteUrl)}`);
  if (guardErrors.length) return { ok: false, results: [{ name: "staging-guard", ok: false, detail: guardErrors.join("; ") }], skipped: [] };
  if (config.phase === "prepare-step-d") return runPrepareStepD(config, { fetchImpl, log, now });
  if (config.phase === "poll-step-d") return runPollStepD(config, { fetchImpl, log, now });
  return runMain(config, { fetchImpl, spawnImpl, log, now });
}

function printUsage() {
  console.log("Usage: node services/free/scripts/staging-cli-login-exercise.mjs [--json] [--no-cli]");
  console.log("  [--api-base=URL] [--site-url=URL] [--email=ADDR] [--device-name=NAME] [--cli-cmd=\"dl\"]");
  console.log("  [--state-file=PATH] [--phase=main|prepare-step-d|poll-step-d] [--expect=expired|key]");
  console.log("See the header of services/free/scripts/staging-cli-login-exercise.mjs for details.");
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`staging-cli-login-exercise: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    printUsage();
    return;
  }
  let config;
  try {
    config = readExerciseConfig(process.env, args);
  } catch (error) {
    console.error(`staging-cli-login-exercise: ${error.message}`);
    process.exit(2);
  }
  const result = await runExercise(config);
  if (config.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const entry of result.results) console.log(`${entry.ok ? "PASS" : "FAIL"} ${entry.name}: ${entry.detail}`);
    for (const entry of result.skipped) console.log(`SKIP ${entry.name}: ${entry.detail}`);
    const passed = result.results.filter((entry) => entry.ok).length;
    const failed = result.results.length - passed;
    console.log(`staging-cli-login-exercise: ${passed} passed, ${failed} failed`);
  }
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
