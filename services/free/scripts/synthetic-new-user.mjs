#!/usr/bin/env node
// ENG-981: the synthetic new-user health check for dl.new's Free plan. One run walks the real
// new-user journey (allowlisted sign-in -> tool key -> tiny DeepSeek request) and reads
// GET /web/plans freePlan.available, so capacity/admission/key/auth/routing refusals show up
// within 15 minutes. A systemd timer runs it on dl-test; it posts to Slack only on a
// green->red transition (one alert) and on red->green (one recovery).
//
//   node services/free/scripts/synthetic-new-user.mjs [--api-base=URL] [--site-url=URL]
//     [--email-domain=DOMAIN] [--existing-email=ADDR] [--state-file=PATH] [--log-file=PATH]
//     [--webhook-file=PATH] [--dry-run] [--json]
//
// ENG-1115: each run also deletes the monitor's own @synthetic.dl.new accounts older than 3 days
// via POST /admin/synthetic-accounts/cleanup, keeping SYNTHETIC_EXISTING_EMAIL (best effort).
//
// Never prints the admin credential, sign-in code, web session token, tool key or webhook URL.

import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

// Production routes /web/* and /admin/* on free.directionallylocal.com (api.dl.new only proxies /v1/* and /anthropic/*).
export const DEFAULT_API_BASE = "https://free.directionallylocal.com";
export const DEFAULT_SITE_URL = "https://dl.new";
export const DEFAULT_EMAIL_DOMAIN = "synthetic.dl.new";
export const DEFAULT_STATE_FILE = "/var/lib/dl-synthetic-new-user/state.json";
export const DEFAULT_LOG_FILE = "/var/lib/dl-synthetic-new-user/runs.jsonl";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const CHAT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
// ENG-1064: POST /admin/session is limited to 10/h per IP, so the monitor caches its 1-hour admin
// access token between timer runs and exchanges only when it is within 120 s of expiry.
export const ADMIN_TOKEN_REFRESH_MARGIN_MS = 120_000;

const USAGE = "Usage: node services/free/scripts/synthetic-new-user.mjs [--api-base=URL] [--site-url=URL] [--email-domain=DOMAIN] [--existing-email=ADDR] [--state-file=PATH] [--log-file=PATH] [--webhook-file=PATH] [--dry-run] [--json]";

/** Parse argv for the CLI. Only the flags this script owns. */
export function parseArgs(argv) {
  const args = {
    apiBase: undefined,
    siteUrl: undefined,
    emailDomain: undefined,
    existingEmail: undefined,
    stateFile: undefined,
    logFile: undefined,
    webhookFile: undefined,
    dryRun: false,
    json: false,
    help: false,
  };
  const value = (arg, name) => {
    const v = arg.slice(name.length + 1);
    if (!v) throw new Error(`${name} requires a value`);
    return v;
  };
  for (const arg of argv) {
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--api-base=")) args.apiBase = value(arg, "--api-base");
    else if (arg.startsWith("--site-url=")) args.siteUrl = value(arg, "--site-url");
    else if (arg.startsWith("--email-domain=")) args.emailDomain = value(arg, "--email-domain");
    else if (arg.startsWith("--existing-email=")) args.existingEmail = value(arg, "--existing-email");
    else if (arg.startsWith("--state-file=")) args.stateFile = value(arg, "--state-file");
    else if (arg.startsWith("--log-file=")) args.logFile = value(arg, "--log-file");
    else if (arg.startsWith("--webhook-file=")) args.webhookFile = value(arg, "--webhook-file");
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** A fresh throwaway email: synthetic-<base36 timestamp>-<6 hex>@<domain>. Never uses "+". */
export function generateEmail(nowMs, randHex, domain = DEFAULT_EMAIL_DOMAIN) {
  const hex = randHex === undefined ? randomBytes(3).toString("hex") : String(randHex).toLowerCase();
  return `synthetic-${Math.floor(nowMs).toString(36)}-${hex}@${domain}`;
}

/** Collapse whitespace, redact obvious secrets and truncate a detail string. */
export function safeDetail(value, max = 200) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/dl_sk_[A-Za-z0-9_-]+/g, "dl_sk_***")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .slice(0, max);
}

/**
 * The numeric account number from a web session JWT's `sub` claim (the admin people routes key on
 * it), or null when the token is not a JWT with a positive integer `sub`. Never logs the token.
 */
export function accountNumberFromToken(token) {
  try {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
    const sub = typeof payload?.sub === "string" || typeof payload?.sub === "number" ? Number(payload.sub) : NaN;
    return Number.isSafeInteger(sub) && sub > 0 ? sub : null;
  } catch {
    return null;
  }
}

/** The sign-in code from a /admin/e2e/login-code response body, or "". */
export function extractCode(body) {
  return typeof body?.code === "string" ? body.code.trim() : "";
}

/** Classify GET /web/plans: freePlan must be an object with a boolean available. */
export function classifyPlans(status, body) {
  if (status !== 200) return { ok: false, available: false, capacityFull: false, detail: `GET /web/plans ${status}` };
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, available: false, capacityFull: false, detail: "GET /web/plans 200 but body is not a JSON object" };
  }
  const freePlan = body.freePlan;
  if (!freePlan || typeof freePlan !== "object" || typeof freePlan.available !== "boolean") {
    return { ok: false, available: false, capacityFull: false, detail: "freePlan missing from /web/plans" };
  }
  return {
    ok: true,
    available: freePlan.available,
    capacityFull: freePlan.capacityFull === true,
    detail: freePlan.available ? "free plan available" : "free plan pool full",
  };
}

/**
 * Pure state machine. Transitions on result.ok:
 *   green -> fail: alert, status red, since/lastAlertAt = now
 *   red -> fail: no alert, consecutiveFailures++
 *   red -> ok: recovery, status green, consecutiveFailures = 0
 *   green -> ok: no action
 */
export function nextState(prevState, result, now) {
  const prev = prevState && (prevState.status === "red" || prevState.status === "green")
    ? prevState
    : { status: "green", since: now, consecutiveFailures: 0 };
  const prevStatus = prev.status;
  const failures = Number.isFinite(prev.consecutiveFailures) ? prev.consecutiveFailures : 0;
  const base = {
    status: prevStatus,
    since: Number.isFinite(prev.since) ? prev.since : now,
    lastRunAt: now,
    consecutiveFailures: failures,
  };
  if (prev.lastOkAt !== undefined) base.lastOkAt = prev.lastOkAt;
  if (prev.lastFailureAt !== undefined) base.lastFailureAt = prev.lastFailureAt;
  if (prev.lastAlertAt !== undefined) base.lastAlertAt = prev.lastAlertAt;

  if (result.ok) {
    const state = { ...base, status: "green", lastOkAt: now, consecutiveFailures: 0 };
    if (prevStatus === "red") return { state, action: "recovery" };
    return { state, action: "none" };
  }
  const state = { ...base, status: "red", lastFailureAt: now, consecutiveFailures: failures + 1 };
  if (prevStatus === "green") {
    state.since = now;
    state.lastAlertAt = now;
    return { state, action: "alert" };
  }
  return { state, action: "none" };
}

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, "")}${path}`;
}

function errorSummary(body, text) {
  const err = body?.error;
  const code = typeof err?.code === "string" ? err.code : "";
  const reason = typeof err?.reason === "string" ? err.reason : "";
  const message = typeof err?.message === "string" ? err.message : typeof err === "string" ? err : text;
  const parts = [code, reason, message].filter(Boolean).join(": ");
  return safeDetail(parts, 200);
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

// ENG-1050: admin calls share one admin GitHub account, so a busy script can get a 429
// rate_limited. Retry those with backoff (honouring Retry-After) within a 90 s budget.
const ADMIN_RETRY_BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];
const ADMIN_RETRY_BUDGET_MS = 90_000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryAfterMs(response) {
  const raw = response.headers?.get?.("retry-after");
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

async function fetchAdminJson(fetchImpl, url, init, timeoutMs, { sleep = defaultSleep } = {}) {
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const result = await fetchJson(fetchImpl, url, init, timeoutMs);
    if (result.response.status !== 429 || result.body?.error?.code !== "rate_limited") return result;
    const backoff = ADMIN_RETRY_BACKOFF_MS[Math.min(attempt, ADMIN_RETRY_BACKOFF_MS.length - 1)];
    const wait = Math.max(retryAfterMs(result.response), backoff);
    if (waited + wait > ADMIN_RETRY_BUDGET_MS) return result;
    waited += wait;
    await sleep(wait);
  }
}

function failureDetail(error, timeoutMs) {
  if (error?.name === "TimeoutError") return `timed out after ${timeoutMs}ms`;
  return safeDetail(error?.message || String(error));
}

/**
 * Run the synthetic new-user check against a fake or real fetch. Never throws for a check
 * failure; returns { ok, detail, poolFull, existingAccount }.
 */
export async function runCheck(options) {
  const {
    apiBase,
    siteUrl,
    adminToken = "",
    email,
    existingEmail = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
    now = Date.now(),
    log = () => {},
    sleep = defaultSleep,
  } = options;
  const jsonHeaders = { "content-type": "application/json" };

  // 1. GET /web/plans (no auth).
  let plansRes;
  try {
    plansRes = await fetchJson(fetchImpl, joinUrl(apiBase, "/web/plans"), { headers: { accept: "application/json" } }, timeoutMs);
  } catch (error) {
    return { ok: false, detail: `GET /web/plans failed: ${failureDetail(error, timeoutMs)}`, poolFull: false, existingAccount: "skipped" };
  }
  const plans = classifyPlans(plansRes.response.status, plansRes.body);
  if (!plans.ok) return { ok: false, detail: plans.detail, poolFull: false, existingAccount: "skipped" };

  // 2a + 2b: admin login-code then email verify. Returns { ok, verify } or { ok: false, detail }.
  const signIn = async (address) => {
    if (!adminToken) {
      return { ok: false, detail: "missing admin credential (SYNTHETIC_ADMIN_TOKEN or SYNTHETIC_ADMIN_REFRESH_TOKEN)" };
    }
    let login;
    try {
      login = await fetchAdminJson(
        fetchImpl,
        joinUrl(apiBase, "/admin/e2e/login-code"),
        { method: "POST", headers: { authorization: `Bearer ${adminToken}`, ...jsonHeaders }, body: JSON.stringify({ email: address }) },
        timeoutMs,
        { sleep },
      );
    } catch (error) {
      return { ok: false, detail: `POST /admin/e2e/login-code failed: ${failureDetail(error, timeoutMs)}` };
    }
    if (login.response.status !== 200) {
      return { ok: false, detail: `POST /admin/e2e/login-code ${login.response.status} ${errorSummary(login.body, login.text)}`.trim() };
    }
    const code = extractCode(login.body);
    if (!code) return { ok: false, detail: "POST /admin/e2e/login-code 200 but no code" };
    let verify;
    try {
      verify = await fetchJson(
        fetchImpl,
        joinUrl(apiBase, "/web/auth/email/verify"),
        { method: "POST", headers: { origin: siteUrl, ...jsonHeaders }, body: JSON.stringify({ email: address, code }) },
        timeoutMs,
      );
    } catch (error) {
      return { ok: false, detail: `POST /web/auth/email/verify failed: ${failureDetail(error, timeoutMs)}` };
    }
    return { ok: true, verify };
  };

  // 2c + 2d: create one tool key with the web session, then make the tiny chat request.
  const createKeyAndChat = async (sessionToken) => {
    const keyName = "synthetic-new-user";
    const createKey = () =>
      fetchJson(
        fetchImpl,
        joinUrl(apiBase, "/web/api-keys"),
        { method: "POST", headers: { authorization: `Bearer ${sessionToken}`, ...jsonHeaders }, body: JSON.stringify({ name: keyName }) },
        timeoutMs,
      );
    let keyRes;
    try {
      keyRes = await createKey();
    } catch (error) {
      return { ok: false, detail: `POST /web/api-keys failed: ${failureDetail(error, timeoutMs)}` };
    }
    // ENG-1172: key names are unique per account. A previous run whose DELETE failed leaves a
    // "synthetic-new-user" key behind, so every later run gets 409 key_name_taken. Delete the
    // stale key(s) with that exact name and retry the create once.
    if (keyRes.response.status === 409 && keyRes.body?.error?.code === "key_name_taken") {
      let listRes;
      try {
        listRes = await fetchJson(fetchImpl, joinUrl(apiBase, "/web/api-keys"), { headers: { authorization: `Bearer ${sessionToken}`, accept: "application/json" } }, timeoutMs);
      } catch (error) {
        return { ok: false, detail: `GET /web/api-keys failed: ${failureDetail(error, timeoutMs)}` };
      }
      if (listRes.response.status !== 200) {
        return { ok: false, detail: `GET /web/api-keys ${listRes.response.status} ${errorSummary(listRes.body, listRes.text)}`.trim() };
      }
      const keys = Array.isArray(listRes.body?.keys) ? listRes.body.keys : [];
      const stale = keys.filter((k) => k && k.name === keyName && typeof k.id === "string" && k.id);
      for (const staleKey of stale) {
        let del;
        try {
          del = await fetchJson(fetchImpl, joinUrl(apiBase, `/web/api-keys/${encodeURIComponent(staleKey.id)}`), { method: "DELETE", headers: { authorization: `Bearer ${sessionToken}` } }, timeoutMs);
        } catch (error) {
          return { ok: false, detail: `DELETE /web/api-keys/:id failed: ${failureDetail(error, timeoutMs)}` };
        }
        if (del.response.status < 200 || del.response.status >= 300) {
          return { ok: false, detail: `DELETE /web/api-keys/:id ${del.response.status} ${errorSummary(del.body, del.text)}`.trim() };
        }
      }
      if (stale.length > 0) log(`cleanup: deleted ${stale.length} stale synthetic-new-user key(s)`);
      try {
        keyRes = await createKey();
      } catch (error) {
        return { ok: false, detail: `POST /web/api-keys failed: ${failureDetail(error, timeoutMs)}` };
      }
    }
    if (keyRes.response.status !== 200 && keyRes.response.status !== 201) {
      return { ok: false, detail: `POST /web/api-keys ${keyRes.response.status} ${errorSummary(keyRes.body, keyRes.text)}`.trim() };
    }
    const key = keyRes.body?.key;
    const keyId = keyRes.body?.id;
    if (typeof key !== "string" || !key.startsWith("dl_sk_")) return { ok: false, detail: "POST /web/api-keys 200 but no dl_sk_ key" };
    if (typeof keyId !== "string" || !keyId) return { ok: false, detail: "POST /web/api-keys 200 but no key id" };

    let outcome;
    try {
      // ENG-1172: retry the chat POST once on HTTP 5xx (one retry only; 4xx and 200 are not retried).
      for (let attempt = 0; attempt < 2; attempt++) {
        const chat = await fetchJson(
          fetchImpl,
          joinUrl(apiBase, "/v1/chat/completions"),
          {
            method: "POST",
            headers: { authorization: `Bearer ${key}`, ...jsonHeaders },
            body: JSON.stringify({ model: CHAT_MODEL, messages: [{ role: "user", content: "Say OK." }], max_tokens: 1, stream: false }),
          },
          timeoutMs,
        );
        if (chat.response.status >= 500 && chat.response.status < 600 && attempt === 0) continue;
        if (chat.response.status !== 200) {
          outcome = { ok: false, detail: `POST /v1/chat/completions ${chat.response.status} ${errorSummary(chat.body, chat.text)}`.trim() };
        } else if (!chat.body || typeof chat.body !== "object" || Array.isArray(chat.body)) {
          outcome = { ok: false, detail: "POST /v1/chat/completions 200 but body is not a JSON object" };
        } else if ("error" in chat.body) {
          outcome = { ok: false, detail: `POST /v1/chat/completions 200 but body has error: ${safeDetail(chat.body.error?.code || chat.body.error?.message || "error")}` };
        } else {
          outcome = { ok: true, keyId };
        }
        break;
      }
    } catch (error) {
      outcome = { ok: false, detail: `POST /v1/chat/completions failed: ${failureDetail(error, timeoutMs)}` };
    } finally {
      // Revoke the key after the request (best effort): a run leaves no live key behind, and the
      // optional existing-account check cannot fill that account's key slots. Runs even if the
      // chat step throws.
      try {
        const revoke = await fetchJson(fetchImpl, joinUrl(apiBase, `/web/api-keys/${encodeURIComponent(keyId)}`), { method: "DELETE", headers: { authorization: `Bearer ${sessionToken}` } }, timeoutMs);
        if (revoke.response.status < 200 || revoke.response.status >= 300) {
          log(`warning: DELETE /web/api-keys/:id ${revoke.response.status}; key not revoked`);
        }
      } catch (error) {
        log(`warning: DELETE /web/api-keys/:id failed: ${failureDetail(error, timeoutMs)}; key not revoked`);
      }
    }
    return outcome;
  };

  // One account check: sign in, create a key, make the tiny chat request (key revoked after).
  const checkAccount = async (address) => {
    const signed = await signIn(address);
    if (!signed.ok) return { ok: false, detail: signed.detail };
    const verify = signed.verify;
    if (verify.response.status !== 200) {
      return { ok: false, detail: `POST /web/auth/email/verify ${verify.response.status} ${errorSummary(verify.body, verify.text)}`.trim() };
    }
    const token = verify.body?.token;
    if (typeof token !== "string" || !token) {
      return { ok: false, detail: "POST /web/auth/email/verify 200 but no web session token" };
    }
    return createKeyAndChat(token);
  };
  const existingLabel = (detail) => `existing-account check failed: ${detail}`;

  let fresh;
  // Existing-account check result: available-branch reuse runs on the same one account.
  let existingAccount = "skipped";
  if (plans.available) {
    // Reuse one test account (the existing account) instead of minting a fresh throwaway account
    // every run: creating one per run left ~96 @synthetic.dl.new accounts a day on live.
    const account = existingEmail || email;
    const checked = await checkAccount(account);
    if (existingEmail) {
      existingAccount = checked.ok ? "ok" : "failed";
      return checked.ok
        ? { ok: true, detail: "account sign-in, key, chat ok", poolFull: false, existingAccount }
        : { ok: false, detail: existingLabel(checked.detail), poolFull: false, existingAccount };
    }
    return checked.ok
      ? { ok: true, detail: "account sign-in, key, chat ok", poolFull: false, existingAccount }
      : { ok: false, detail: checked.detail, poolFull: false, existingAccount };
  }
  // Pool full: a brand-new sign-up must be refused at verify before any account/key exists.
  const signed = await signIn(email);
  if (!signed.ok) {
    fresh = { ok: false, detail: signed.detail, poolFull: true };
  } else {
    const verify = signed.verify;
    const code = verify.body?.error?.code;
    const reason = verify.body?.error?.reason;
    if (verify.response.status === 403 && code === "free_plan_unavailable" && reason === "capacity_full") {
      fresh = { ok: true, detail: "pool_full: new sign-up refused capacity_full as expected (no account or key created)", poolFull: true };
    } else {
      fresh = {
        ok: false,
        detail: `pool_full: expected POST /web/auth/email/verify 403 free_plan_unavailable/capacity_full, got ${verify.response.status} ${errorSummary(verify.body, verify.text)}`.trim(),
        poolFull: true,
      };
    }
  }

  // Existing-account check on a pool-full run (never flagged internal: a real Free account under the meter).
  let existingDetail = "";
  if (existingEmail) {
    const checked = await checkAccount(existingEmail);
    existingAccount = checked.ok ? "ok" : "failed";
    if (!checked.ok) existingDetail = existingLabel(checked.detail);
  }

  if (!fresh.ok) return { ok: false, detail: fresh.detail, poolFull: fresh.poolFull, existingAccount };
  if (existingAccount === "failed") return { ok: false, detail: existingDetail, poolFull: fresh.poolFull, existingAccount };
  return { ok: true, detail: fresh.detail, poolFull: fresh.poolFull, existingAccount };
}

/**
 * ENG-1115: best-effort cleanup of the monitor's own @synthetic.dl.new accounts older than 3 days
 * via POST /admin/synthetic-accounts/cleanup. Never throws; returns { skipped, eligible, deleted,
 * failed }.
 */
export async function runCleanup(options) {
  const {
    apiBase,
    adminToken = "",
    existingEmail = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
    log = () => {},
    sleep = defaultSleep,
    maxCalls = 4,
    limit = 25,
  } = options;
  if (!adminToken) return { skipped: true, eligible: 0, deleted: 0, failed: 0 };
  let eligible = 0;
  let olderThanDays = 3;
  let deleted = 0;
  let failed = 0;
  // Accounts that failed earlier in this run are excluded from the next call, so they cannot
  // take up a batch slot again; they are retried on the next run.
  const failedAccounts = [];
  for (let call = 0; call < maxCalls; call++) {
    let result;
    try {
      result = await fetchAdminJson(
        fetchImpl,
        joinUrl(apiBase, "/admin/synthetic-accounts/cleanup"),
        {
          method: "POST",
          headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
          body: JSON.stringify({ keepEmails: existingEmail ? [existingEmail] : [], limit, exclude: failedAccounts }),
        },
        timeoutMs,
        { sleep },
      );
    } catch (error) {
      log(`warning: synthetic account cleanup failed: ${failureDetail(error, timeoutMs)}`);
      break;
    }
    if (result.response.status !== 200) {
      log(`warning: synthetic account cleanup ${result.response.status} ${errorSummary(result.body, result.text)}`.trim());
      break;
    }
    const body = result.body ?? {};
    if (call === 0 && Number.isFinite(body.eligible)) eligible = body.eligible;
    if (call === 0 && Number.isFinite(body.olderThanDays)) olderThanDays = body.olderThanDays;
    if (Number.isFinite(body.deleted)) deleted += body.deleted;
    const failures = Array.isArray(body.failures) ? body.failures : [];
    failed += failures.length;
    for (const failure of failures) {
      if (failure && Number.isSafeInteger(failure.account)) failedAccounts.push(failure.account);
    }
    if (failures.length > 0) log(`warning: synthetic account cleanup failed to delete ${failures.length} account(s)`);
    const remaining = Number.isFinite(body.remaining) ? body.remaining : 0;
    if (remaining <= 0) break;
  }
  if (deleted > 0) log(`cleanup: deleted ${deleted} synthetic account(s) older than ${olderThanDays} days`);
  return { skipped: false, eligible, deleted, failed };
}

function defaultState(now) {
  return { status: "green", since: now, consecutiveFailures: 0 };
}

function loadState(stateFile, now) {
  if (!stateFile) return defaultState(now);
  let raw;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch {
    return defaultState(now);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || (parsed.status !== "green" && parsed.status !== "red")) return defaultState(now);
    return {
      status: parsed.status,
      since: Number.isFinite(parsed.since) ? parsed.since : now,
      lastRunAt: Number.isFinite(parsed.lastRunAt) ? parsed.lastRunAt : undefined,
      lastOkAt: Number.isFinite(parsed.lastOkAt) ? parsed.lastOkAt : undefined,
      lastFailureAt: Number.isFinite(parsed.lastFailureAt) ? parsed.lastFailureAt : undefined,
      lastAlertAt: Number.isFinite(parsed.lastAlertAt) ? parsed.lastAlertAt : undefined,
      consecutiveFailures: Number.isFinite(parsed.consecutiveFailures) ? parsed.consecutiveFailures : 0,
    };
  } catch {
    return defaultState(now);
  }
}

function saveState(stateFile, state) {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, stateFile);
}

function appendLog(logFile, entry) {
  if (!logFile) return;
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** A cached admin access token that is still valid (more than 120 s left), or "". Never logs it. */
export function readAdminTokenCache(cacheFile, now = Date.now()) {
  if (!cacheFile) return "";
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (
      typeof cached?.accessToken === "string" &&
      cached.accessToken &&
      Number.isFinite(cached.expiresAt) &&
      cached.expiresAt > now + ADMIN_TOKEN_REFRESH_MARGIN_MS
    ) {
      return cached.accessToken;
    }
  } catch {}
  return "";
}

/** Save an admin access token with its expiry (now + expires_in), mode 0600. Never logs it. */
export function writeAdminTokenCache(cacheFile, accessToken, expiresIn, now = Date.now()) {
  const seconds = Number(expiresIn);
  if (!cacheFile || typeof accessToken !== "string" || !accessToken) return;
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ accessToken, expiresAt: now + seconds * 1000 })}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, cacheFile);
  } catch {}
}

/** Shared admin session kept fresh by adm.py (ENG-1100): {access_token, expires_at (unix seconds)}. Never logs it. */
export function readAdminSessionToken(sessionFile, now = Date.now()) {
  if (!sessionFile) return "";
  try {
    const session = JSON.parse(readFileSync(sessionFile, "utf8"));
    if (
      typeof session?.access_token === "string" &&
      session.access_token &&
      Number.isFinite(session.expires_at) &&
      session.expires_at > now / 1000 + ADMIN_TOKEN_REFRESH_MARGIN_MS / 1000
    ) {
      return session.access_token;
    }
  } catch {}
  return "";
}

const warnedNoWebhook = new Set();

/**
 * One full run: load state -> runCheck -> nextState -> Slack post on a transition -> save state
 * -> append one JSON log line. A failed Slack post leaves the previous state so the next run
 * retries the transition.
 */
export async function runOnce(options) {
  const {
    apiBase,
    siteUrl,
    adminToken = "",
    adminRefreshToken = "",
    adminTokenCacheFile = "",
    adminSessionFile = "",
    email,
    emailDomain = DEFAULT_EMAIL_DOMAIN,
    existingEmail = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
    postImpl,
    now = Date.now(),
    stateFile,
    logFile,
    webhookUrl = "",
    log = (message) => console.error(message),
    sleep = defaultSleep,
  } = options;
  const started = Date.now();
  const prev = loadState(stateFile, now);

  let token = adminToken;
  let result;
  if (!token && adminRefreshToken) token = readAdminTokenCache(adminTokenCacheFile, now);
  // ENG-1100: prefer the shared admin session adm.py keeps fresh (no own refresh token on dl-test).
  if (!token && adminSessionFile) token = readAdminSessionToken(adminSessionFile, now);
  if (!token && adminRefreshToken) {
    try {
      const session = await fetchAdminJson(
        fetchImpl,
        joinUrl(apiBase, "/admin/session"),
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: adminRefreshToken }) },
        timeoutMs,
        { sleep },
      );
      if (session.response.status === 200 && typeof session.body?.access_token === "string" && session.body.access_token) {
        token = session.body.access_token;
        writeAdminTokenCache(adminTokenCacheFile, token, session.body.expires_in, now);
      } else {
        result = { ok: false, detail: `POST /admin/session ${session.response.status} ${errorSummary(session.body, session.text)}`.trim(), poolFull: false, existingAccount: "skipped" };
      }
    } catch (error) {
      result = { ok: false, detail: `POST /admin/session failed: ${failureDetail(error, timeoutMs)}`, poolFull: false, existingAccount: "skipped" };
    }
  }
  if (!result) {
    // `email` is only the fresh candidate for the pool-full refusal branch; the available branch
    // reuses one account (SYNTHETIC_EXISTING_EMAIL, or a fixed fallback address) so runs stop
    // minting a new @synthetic.dl.new account every 15 minutes.
    const address = email || generateEmail(now, undefined, emailDomain);
    const reuseEmail = existingEmail || `synthetic-reuse@${emailDomain}`;
    result = await runCheck({ apiBase, siteUrl, adminToken: token, email: address, existingEmail: reuseEmail, timeoutMs, fetchImpl, now, log, sleep });
  }

  const transition = nextState(prev, result, now);
  let savedState = transition.state;
  let alerted = "none";
  const iso = new Date(now).toISOString();

  if (transition.action !== "none") {
    if (!webhookUrl) {
      if (!warnedNoWebhook.has(stateFile ?? "")) {
        warnedNoWebhook.add(stateFile ?? "");
        log("warning: no Slack webhook configured; skipping transition post");
      }
    } else {
      const text = transition.action === "alert"
        ? `synthetic-new-user FAIL: ${result.detail} (at ${iso})`
        : `synthetic-new-user OK again: ${result.detail} (recovered ${iso})`;
      const poster = postImpl ?? fetchImpl;
      let posted = false;
      try {
        const response = await poster(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        posted = response.status >= 200 && response.status < 300;
        if (!posted) log(`warning: Slack webhook post failed with status ${response.status}; keeping previous state to retry the transition`);
      } catch (error) {
        log(`warning: Slack webhook post failed: ${failureDetail(error, timeoutMs)}; keeping previous state to retry the transition`);
      }
      if (posted) alerted = transition.action;
      else savedState = prev;
    }
  }

  saveState(stateFile, savedState);
  const cleanup = await runCleanup({ apiBase, adminToken: token, existingEmail, timeoutMs, fetchImpl, log, sleep });
  const durationMs = Math.max(0, Date.now() - started);
  appendLog(logFile, {
    at: iso,
    ok: result.ok,
    detail: result.detail,
    durationMs,
    poolFull: result.poolFull,
    existingAccount: result.existingAccount,
    cleanup,
  });
  return { result, prev, next: savedState, action: alerted, exitCode: result.ok ? 0 : 1, durationMs, cleanup };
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

function readWebhook(env, args) {
  const file = args.webhookFile || String(env.SYNTHETIC_SLACK_WEBHOOK_FILE ?? "").trim();
  if (file) {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }
  return String(env.SYNTHETIC_SLACK_WEBHOOK_URL ?? "").trim();
}

/** The synthetic-new-user configuration from env + argv. */
export function readConfig(env = process.env, args = parseArgs([])) {
  const timeout = Number(env.SYNTHETIC_TIMEOUT_MS);
  const stateFile = args.stateFile || String(env.SYNTHETIC_STATE_FILE ?? "").trim() || DEFAULT_STATE_FILE;
  return {
    apiBase: args.apiBase || String(env.SYNTHETIC_API_BASE ?? "").trim() || DEFAULT_API_BASE,
    siteUrl: args.siteUrl || String(env.SYNTHETIC_SITE_URL ?? "").trim() || DEFAULT_SITE_URL,
    emailDomain: args.emailDomain || String(env.SYNTHETIC_EMAIL_DOMAIN ?? "").trim() || DEFAULT_EMAIL_DOMAIN,
    existingEmail: args.existingEmail || String(env.SYNTHETIC_EXISTING_EMAIL ?? "").trim(),
    stateFile,
    logFile: args.logFile || String(env.SYNTHETIC_LOG_FILE ?? "").trim() || DEFAULT_LOG_FILE,
    webhookFile: args.webhookFile || String(env.SYNTHETIC_SLACK_WEBHOOK_FILE ?? "").trim(),
    webhookUrl: readWebhook(env, args),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    adminToken: credential(env, "SYNTHETIC_ADMIN_TOKEN") || credential(env, "SMOKE_ADMIN_TOKEN"),
    adminRefreshToken: credential(env, "SYNTHETIC_ADMIN_REFRESH_TOKEN"),
    adminTokenCacheFile: String(env.SYNTHETIC_ADMIN_TOKEN_CACHE_FILE ?? "").trim() || join(dirname(stateFile), "admin-session.json"),
    adminSessionFile: String(env.SYNTHETIC_ADMIN_SESSION_FILE ?? "").trim(),
    dryRun: args.dryRun,
    json: args.json,
  };
}

/** CLI entry point, injectable for tests. Returns the process exit code. */
export async function runCli(argv, env = process.env, io = {}, deps = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr(`synthetic-new-user: ${error.message}`);
    return 2;
  }
  if (args.help) {
    stdout(USAGE);
    return 0;
  }
  const config = readConfig(env, args);
  if (config.dryRun) {
    stdout("synthetic-new-user dry run:");
    stdout(`  apiBase: ${config.apiBase}`);
    stdout(`  siteUrl: ${config.siteUrl}`);
    stdout(`  emailDomain: ${config.emailDomain}`);
    stdout(`  stateFile: ${config.stateFile}`);
    stdout(`  logFile: ${config.logFile}`);
    stdout(`  webhook: ${config.webhookUrl ? "configured" : "not configured"}`);
    stdout(`  existingEmail: ${config.existingEmail ? "configured" : "not configured"}`);
    stdout(`  adminCredential: ${config.adminToken || config.adminRefreshToken || config.adminSessionFile ? "configured" : "not configured"}`);
    return 0;
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now();
  const log = (message) => stderr(message);
  try {
    const outcome = await runOnce({
      apiBase: config.apiBase,
      siteUrl: config.siteUrl,
      adminToken: config.adminToken,
      adminRefreshToken: config.adminRefreshToken,
      adminTokenCacheFile: config.adminTokenCacheFile,
      adminSessionFile: config.adminSessionFile,
      email: generateEmail(now, undefined, config.emailDomain),
      emailDomain: config.emailDomain,
      existingEmail: config.existingEmail,
      timeoutMs: config.timeoutMs,
      fetchImpl,
      now,
      stateFile: config.stateFile,
      logFile: config.logFile,
      webhookUrl: config.webhookUrl,
      log,
      sleep: deps.sleep,
    });
    if (config.json) {
      stdout(JSON.stringify({
        ok: outcome.result.ok,
        detail: outcome.result.detail,
        status: outcome.next.status,
        poolFull: outcome.result.poolFull,
        alerted: outcome.action,
        durationMs: outcome.durationMs,
        cleanup: outcome.cleanup,
      }));
    } else {
      stdout(`synthetic-new-user: ${outcome.result.ok ? "OK" : "FAIL"} ${outcome.result.detail} (status ${outcome.next.status})`);
    }
    return outcome.exitCode;
  } catch (error) {
    stderr(`synthetic-new-user: ${safeDetail(error?.message || String(error))}`);
    return 1;
  }
}

// Only run the CLI when executed directly (the tests import this module).
const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exit(code);
  }).catch((error) => {
    console.error(`synthetic-new-user: ${safeDetail(error?.message || String(error))}`);
    process.exit(1);
  });
}
