#!/usr/bin/env node
// ENG-802: copy prod's runtime settings (the admin overrides from GET /admin/config) to the
// staging Worker before every staging smoke, so staging runs with the settings prod runs with.
// A renamed or retired setting then breaks staging, not prod.
//
// Only the admin override values are copied (product and routing settings). Env vars and Worker
// secrets are never read or sent, and anything secret-like or per-user is dropped:
//   - per-user / account-keyed settings: allowlists of GitHub logins or ids, account-id maps,
//     email lists, IP rules, internal device labels
//   - live Stripe object ids (the promo coupon lives in the live Stripe account)
//   - prod's provider pause state (`providerStatus.* = paused`): staging keeps its own providers on (ENG-1182)
//   - any setting whose name looks like a secret (defense in depth; none of today's do)
//
// Staging overrides that prod does not have (or that were stripped) are cleared, so staging
// mirrors prod exactly. Null values (e.g. a USD cap of "none") are sent as "none", because
// POST /admin/config reads null as "clear the override".
//
//   node services/free/scripts/seed-staging-config.mjs [--prod-url=URL] [--staging-url=URL]
//                                                       [--dry-run] [--json]
//   node services/free/scripts/seed-staging-config.mjs --check [--staging-url=URL] [--max-age-seconds=900]
//
// The copy runs on dl-test from a timer every 5 minutes (tools/staging-seed.mjs), so no prod admin
// credential ever enters CI. After copying, the timer stamps staging's `stagingSeededAt` override;
// CI runs `--check`, which fails when that marker is missing or older than 15 minutes, so a stale
// staging Worker is never smoked as if it mirrored prod.
//
// Credentials (never printed; a *_FILE path is read instead of the env value):
//   PROD_ADMIN_TOKEN | PROD_ADMIN_REFRESH_TOKEN                prod admin bearer, or a refresh token
//                                                              exchanged at POST /admin/session
//   STAGING_ADMIN_TOKEN | STAGING_ADMIN_REFRESH_TOKEN | SMOKE_ADMIN_TOKEN
//                                                              staging admin bearer (or refresh token)
//
// The prod URL defaults to https://free.directionallylocal.com (where prod /admin is served) and
// staging to https://api-staging.dl.new. The script refuses a staging URL on a production host.

import { readFileSync } from "node:fs";
import { isProdHost } from "./smoke.mjs";

export const DEFAULT_PROD_URL = "https://free.directionallylocal.com";
export const DEFAULT_STAGING_URL = "https://api-staging.dl.new";
/** The staging-only marker override the timer stamps and the CI freshness check reads. */
export const STAGING_SEEDED_KEY = "stagingSeededAt";
export const DEFAULT_MAX_AGE_SECONDS = 900;

/**
 * Settings dropped by name, with why. All of these carry per-user data (account ids, GitHub
 * logins/ids, emails, IP addresses, device labels) or a live-account Stripe object id.
 */
export const STRIP_KEYS = {
  // account ids -> Unix ms (per-user)
  planStackedUntil: "account ids",
  // GitHub account id allowlists
  freeForever: "account ids",
  providerAllowlist: "account ids",
  // GitHub login / id allowlists
  moderationAllowlist: "account allowlist",
  freePlanAllowlist: "account allowlist",
  // ENG-1171: a customer's own API hostname list (prod-only; staging has no Cloudflare for SaaS hostnames)
  customApiHosts: "customer hostnames",
  // email address lists
  blockedEmails: "emails",
  pilotEmails: "emails",
  e2eAllowlist: "emails",
  // staging enables its own pilot test identity from env; prod override must not overwrite it
  pilotSignup: "staging test identity",
  // IP rules
  tryKeyBlockedIps: "ip rules",
  // internal device labels
  tryKeyInternalDevices: "device labels",
  // live-mode Stripe coupon (staging has its own test-mode Stripe)
  promoCouponId: "live Stripe object id",
  // the staging-only freshness marker: never copied from prod (only the timer stamps it)
  stagingSeededAt: "staging marker",
};

/** Prefix rules for settings keyed per user/provider (e.g. providerAllowlist.fireworks). */
export const STRIP_PREFIXES = [["providerAllowlist.", "account ids"]];

/**
 * ENG-1182: staging must always have a serving provider for standard DeepSeek, and prod's
 * provider pause state is prod's own (an auto-pause on an error rate, or an owner toggling a
 * provider off, is not a setting staging should inherit): a paused prod provider left staging
 * with no DeepSeek provider and made the status-targets smoke fail. Every `providerStatus.*`
 * set to "paused" in prod is NOT copied to staging and is cleared there (staging's own env
 * default applies, i.e. the provider is on unless staging was deliberately set otherwise).
 */
export function providerStatusPauseReason(key, value) {
  return key.startsWith("providerStatus.") && value === "paused" ? "prod provider pause state (ENG-1182)" : undefined;
}

/** Defense in depth: a setting whose name looks like a secret is never copied (case-insensitive). */
export const STRIP_PATTERNS = [
  ["secret", "secret-like name"],
  ["password", "secret-like name"],
  ["credential", "secret-like name"],
  ["webhook", "secret-like name"],
  ["api[_-]?key", "secret-like name"],
  ["private", "secret-like name"],
  ["bearer", "secret-like name"],
  ["allowlist", "allowlist"],
];

/** Why `key` is never copied to staging, or undefined when it may be. */
export function stripReason(key) {
  if (typeof key !== "string" || key.length === 0) return "invalid key";
  if (Object.prototype.hasOwnProperty.call(STRIP_KEYS, key)) return STRIP_KEYS[key];
  for (const [prefix, reason] of STRIP_PREFIXES) {
    if (key.startsWith(prefix)) return reason;
  }
  for (const [pattern, reason] of STRIP_PATTERNS) {
    if (new RegExp(pattern, "i").test(key)) return reason;
  }
  return undefined;
}

/**
 * The old setting names the service still accepts as aliases of a canonical setting
 * (services/free/src/runtime-config.ts ALIASES). Kept in step with it: staging must compare
 * overrides by canonical name, so a prod override posted under an old alias is not mistaken for
 * a stale staging setting and cleared.
 */
export const ALIASES = {
  "providerCredit.openai": "openaiCreditUsd",
  "providerWeeklyCredit.openai": "openaiWeeklyCreditUsd",
  "providerCredit.luminal": "luminalCreditUsd",
  "providerWeeklyCredit.luminal": "luminalWeeklyCreditUsd",
  "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017": "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214",
  "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017": "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214",
  "percent.force.openrelay.deepseek-v4.1-flash-1017": "percent.force.openrelay.deepseek-v4.1-flash-1214",
  "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1017": "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214",
  "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1017": "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214",
  "percent.force.deepinfra.deepseek-v4.1-flash-1017": "percent.force.deepinfra.deepseek-v4.1-flash-1214",
  "luminalShortPromptPercent.deepseek-v4.1-flash-1017": "luminalShortPromptPercent.deepseek-v4.1-flash-1214",
};

/** The canonical name of a setting (old aliases resolve to their canonical setting). */
export function canonicalKey(key) {
  return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : key;
}

/**
 * Split prod's overrides into what may be copied and what is dropped. Values are prepared for
 * POST /admin/config: a stored null (a USD cap of "none", a cleared instant or force) becomes
 * "none", which the endpoint stores as null; null itself would clear the override instead.
 */
export function seedPlan(prodOverrides) {
  const kept = {};
  const stripped = [];
  const entries = prodOverrides && typeof prodOverrides === "object" && !Array.isArray(prodOverrides) ? Object.entries(prodOverrides) : [];
  for (const [key, value] of entries) {
    const reason = stripReason(key) ?? providerStatusPauseReason(key, value);
    if (reason) {
      stripped.push({ key, reason });
      continue;
    }
    kept[key] = value === null ? "none" : value;
  }
  return { kept, stripped };
}

/**
 * Staging overrides to clear: every key whose canonical name is not among the kept prod settings.
 * (Aliases count as their canonical setting on both sides.)
 */
export function staleOverrideKeys(stagingOverrides, keptKeys) {
  const keep = new Set([...keptKeys].map(canonicalKey));
  const stale = [];
  const entries = stagingOverrides && typeof stagingOverrides === "object" && !Array.isArray(stagingOverrides) ? Object.keys(stagingOverrides) : [];
  for (const key of entries) {
    // The freshness marker is staging-only: the timer stamps it, never the copy, never cleared.
    if (key === STAGING_SEEDED_KEY) continue;
    if (!keep.has(canonicalKey(key))) stale.push(key);
  }
  return stale;
}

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

export function parseArgs(argv) {
  const args = { prodUrl: DEFAULT_PROD_URL, stagingUrl: DEFAULT_STAGING_URL, dryRun: false, json: false, help: false, check: false, maxAgeSeconds: DEFAULT_MAX_AGE_SECONDS };
  for (const arg of argv) {
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--check") args.check = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--prod-url=")) args.prodUrl = arg.slice("--prod-url=".length);
    else if (arg.startsWith("--staging-url=")) args.stagingUrl = arg.slice("--staging-url=".length);
    else if (arg.startsWith("--max-age-seconds=")) {
      const seconds = Number(arg.slice("--max-age-seconds=".length));
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--max-age-seconds must be a positive number");
      args.maxAgeSeconds = seconds;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** Refuse to seed a production host (staging mode only). Empty = ok. */
export function guardErrors({ prodUrl, stagingUrl }) {
  const errors = [];
  if (!prodUrl || !stagingUrl) return ["both --prod-url and --staging-url are required"];
  if (isProdHost(stagingUrl)) errors.push(`refusing to seed a production host as staging: ${stagingUrl}`);
  if (prodUrl.replace(/\/+$/, "") === stagingUrl.replace(/\/+$/, "")) errors.push("prod and staging URLs are the same");
  return errors;
}

/** ENG-1067: Cloudflare Access service-token headers for gated hosts (staging), when set in CI. */
function accessHeaders(env = process.env) {
  const id = String(env.CF_ACCESS_CLIENT_ID ?? "").trim();
  const sec = String(env.CF_ACCESS_CLIENT_SECRET ?? "").trim();
  return id && sec ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": sec } : {};
}

async function fetchJson(fetchImpl, url, init = {}) {
  init = { ...init, headers: { ...(init?.headers || {}), ...accessHeaders() } };
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { response, text, body };
}

/** A bearer token for `baseUrl`: the token itself, or a refresh token exchanged at /admin/session. */
export async function adminBearer(fetchImpl, baseUrl, { token, refreshToken }) {
  if (token) return token;
  if (!refreshToken) return "";
  const { response, body, text } = await fetchJson(fetchImpl, `${baseUrl.replace(/\/+$/, "")}/admin/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (response.status !== 200 || typeof body?.access_token !== "string" || !body.access_token) {
    throw new Error(`POST ${baseUrl}/admin/session ${response.status}: ${body?.error?.message ?? text.slice(0, 120)}`);
  }
  return body.access_token;
}

async function getConfig(fetchImpl, baseUrl, bearer) {
  const { response, body, text } = await fetchJson(fetchImpl, `${baseUrl.replace(/\/+$/, "")}/admin/config`, { headers: { authorization: `Bearer ${bearer}` } });
  if (response.status !== 200 || !body || typeof body !== "object") {
    throw new Error(`GET ${baseUrl}/admin/config ${response.status}: ${body?.error?.message ?? text.slice(0, 120)}`);
  }
  return body;
}

async function postConfig(fetchImpl, baseUrl, bearer, settings) {
  const { response, body, text } = await fetchJson(fetchImpl, `${baseUrl.replace(/\/+$/, "")}/admin/config`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(settings),
  });
  return { response, body, text };
}

/** The setting name an error message names, when it is one we can drop (`"x" isn't a runtime setting` / `x must be ...`). */
export function namedSetting(errorText) {
  const text = String(errorText ?? "");
  let match = /^"([^"]+)" isn't a runtime setting/.exec(text);
  if (match) return match[1];
  match = /^([A-Za-z0-9_.-]+) must be /.exec(text);
  return match ? match[1] : undefined;
}

/**
 * Copy prod's overrides to staging. Returns a summary:
 * { prodOverrides, copied, copiedKeys, stripped: [{key, reason}], skipped: [{key, error}], cleared, clearedKeys, stampedAt }
 *
 * `prodConfig` lets the dl-test timer pass the prod /admin/config answer it read with the existing
 * admin session, so no prod admin credential is needed here. `stamp` (default true) posts the
 * stagingSeededAt marker the CI freshness check reads.
 */
export async function seedStaging({ prodUrl, stagingUrl, prod, staging, prodConfig: givenProdConfig, fetchImpl = fetch, dryRun = false, stamp = true, now = Date.now() }) {
  const guard = guardErrors({ prodUrl, stagingUrl });
  if (guard.length > 0) throw new Error(guard.join("; "));
  const stagingBearer = await adminBearer(fetchImpl, stagingUrl, staging);
  if (!stagingBearer) throw new Error("no staging admin credential (STAGING_ADMIN_TOKEN, SMOKE_ADMIN_TOKEN or STAGING_ADMIN_REFRESH_TOKEN)");

  let prodConfig = givenProdConfig;
  if (!prodConfig) {
    const prodBearer = await adminBearer(fetchImpl, prodUrl, prod);
    if (!prodBearer) throw new Error("no prod admin credential (PROD_ADMIN_TOKEN or PROD_ADMIN_REFRESH_TOKEN)");
    prodConfig = await getConfig(fetchImpl, prodUrl, prodBearer);
  }
  const { kept, stripped } = seedPlan(prodConfig.overrides);
  let stagingConfig = { overrides: {} };
  try {
    stagingConfig = await getConfig(fetchImpl, stagingUrl, stagingBearer);
  } catch (error) {
    // A fresh staging Worker has no overrides; anything else is a real error.
    if (!dryRun) throw error;
  }
  const stale = staleOverrideKeys(stagingConfig.overrides, Object.keys(kept));

  const summary = {
    prodOverrides: Object.keys(prodConfig.overrides ?? {}).length,
    copied: Object.keys(kept).length,
    copiedKeys: Object.keys(kept),
    stripped,
    skipped: [],
    cleared: stale.length,
    clearedKeys: stale,
    stampedAt: null,
    dryRun,
  };
  if (dryRun) return summary;

  // POST the kept settings; if the staging code does not know a setting (or rejects its value),
  // drop just that one and retry rather than failing the whole mirror.
  let pending = { ...kept };
  for (let attempt = 0; attempt <= 20 && Object.keys(pending).length > 0; attempt++) {
    const { response, body, text } = await postConfig(fetchImpl, stagingUrl, stagingBearer, pending);
    if (response.status === 200) break;
    const message = String(body?.error?.message ?? text ?? "");
    const bad = namedSetting(message);
    if (response.status === 400 && bad && bad in pending) {
      summary.skipped.push({ key: bad, error: message });
      delete pending[bad];
      continue;
    }
    throw new Error(`POST ${stagingUrl}/admin/config ${response.status}: ${message.slice(0, 200)}`);
  }
  summary.copied = Object.keys(pending).length;

  // Clear staging overrides prod does not have (including any that were stripped).
  const stillStale = stale.filter((key) => key in (stagingConfig.overrides ?? {}));
  if (stillStale.length > 0) {
    const clearBody = Object.fromEntries(stillStale.map((key) => [key, null]));
    const { response, body, text } = await postConfig(fetchImpl, stagingUrl, stagingBearer, clearBody);
    if (response.status !== 200) {
      throw new Error(`POST ${stagingUrl}/admin/config (clear ${stillStale.length}) ${response.status}: ${body?.error?.message ?? text.slice(0, 160)}`);
    }
  }

  if (stamp) {
    const at = new Date(now).toISOString();
    const { response, body, text } = await postConfig(fetchImpl, stagingUrl, stagingBearer, { [STAGING_SEEDED_KEY]: at });
    if (response.status !== 200) {
      throw new Error(`POST ${stagingUrl}/admin/config (stamp ${STAGING_SEEDED_KEY}) ${response.status}: ${body?.error?.message ?? text.slice(0, 160)}`);
    }
    summary.stampedAt = at;
  }
  return summary;
}

/**
 * The CI freshness check: GET staging /admin/config and require its stagingSeededAt override to be
 * present and at most `maxAgeSeconds` old. Returns { ok, problems, seededAt, ageSeconds, maxAgeSeconds }.
 */
export async function checkStagingSeed({ stagingUrl, staging, fetchImpl = fetch, now = Date.now(), maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS }) {
  const problems = [];
  const stagingBearer = await adminBearer(fetchImpl, stagingUrl, staging);
  if (!stagingBearer) throw new Error("no staging admin credential (STAGING_ADMIN_TOKEN, SMOKE_ADMIN_TOKEN or STAGING_ADMIN_REFRESH_TOKEN)");
  const config = await getConfig(fetchImpl, stagingUrl, stagingBearer);
  const raw = config.overrides?.[STAGING_SEEDED_KEY];
  let seededAt;
  if (typeof raw === "number" && Number.isFinite(raw)) seededAt = raw;
  else if (typeof raw === "string" && Number.isFinite(Date.parse(raw))) seededAt = Date.parse(raw);
  if (seededAt === undefined) {
    problems.push(`staging has no ${STAGING_SEEDED_KEY} marker; the dl-test seed timer (tools/staging-seed.mjs) has not seeded it`);
    return { ok: false, problems, seededAt: null, ageSeconds: null, maxAgeSeconds };
  }
  const ageMs = now - seededAt;
  const ageSeconds = Math.round(ageMs / 1000);
  if (ageMs < -60_000) problems.push(`${STAGING_SEEDED_KEY} is in the future (${new Date(seededAt).toISOString()})`);
  else if (ageMs > maxAgeSeconds * 1000) problems.push(`${STAGING_SEEDED_KEY} is ${ageSeconds}s old, more than ${maxAgeSeconds}s: staging's settings may not match prod`);
  return { ok: problems.length === 0, problems, seededAt: new Date(seededAt).toISOString(), ageSeconds, maxAgeSeconds };
}

function printHuman(summary) {
  console.log(
    `seed: prod has ${summary.prodOverrides} override(s); copied ${summary.copied} setting(s), stripped ${summary.stripped.length} (0 secrets), skipped ${summary.skipped.length}, cleared ${summary.cleared} stale staging override(s)${summary.stampedAt ? `, stamped ${STAGING_SEEDED_KEY}=${summary.stampedAt}` : ""}${summary.dryRun ? " [dry run]" : ""}`,
  );
  if (summary.stripped.length > 0) console.log(`seed: stripped (never copied): ${summary.stripped.map((s) => `${s.key} [${s.reason}]`).join(", ")}`);
  if (summary.skipped.length > 0) console.log(`seed: skipped (refused by staging): ${summary.skipped.map((s) => `${s.key} [${s.error}]`).join(", ")}`);
}

function printCheck(result) {
  if (result.ok) console.log(`seed check: ${STAGING_SEEDED_KEY} ${result.seededAt} (${result.ageSeconds}s old, max ${result.maxAgeSeconds}s): ok`);
  else console.log(`seed check FAILED: ${result.problems.join("; ")}`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`seed: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/seed-staging-config.mjs [--prod-url=URL] [--staging-url=URL] [--dry-run] [--json]");
    console.log("       node services/free/scripts/seed-staging-config.mjs --check [--staging-url=URL] [--max-age-seconds=900]");
    console.log("See the header of services/free/scripts/seed-staging-config.mjs for the env vars.");
    return;
  }
  const env = process.env;
  const prod = {
    token: credential(env, "PROD_ADMIN_TOKEN"),
    refreshToken: credential(env, "PROD_ADMIN_REFRESH_TOKEN"),
  };
  const staging = {
    token: credential(env, "STAGING_ADMIN_TOKEN") || credential(env, "SMOKE_ADMIN_TOKEN"),
    refreshToken: credential(env, "STAGING_ADMIN_REFRESH_TOKEN"),
  };
  try {
    if (args.check) {
      const result = await checkStagingSeed({ stagingUrl: args.stagingUrl, staging, maxAgeSeconds: args.maxAgeSeconds });
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else printCheck(result);
      if (!result.ok) process.exit(1);
      return;
    }
    const summary = await seedStaging({ prodUrl: args.prodUrl, stagingUrl: args.stagingUrl, prod, staging, dryRun: args.dryRun });
    if (args.json) console.log(JSON.stringify(summary, null, 2));
    else printHuman(summary);
  } catch (error) {
    console.error(`seed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main();
}
