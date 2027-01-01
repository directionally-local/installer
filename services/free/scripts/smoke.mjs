#!/usr/bin/env node
// ENG-405: the dl.new smoke suite. Runs after a staging deploy and right after a prod deploy, and
// by hand against prod (read-only). One JSON/plain-text report, exit 1 on any failed check.
//
//   node services/free/scripts/smoke.mjs [--staging] [--json]
//
// Checks:
//   - site /health: 200, ok, mode live, a real build id, cache-control no-store (never cached),
//     and the build matches SMOKE_EXPECT_BUILD when set.
//   - status probes are fresh: GET /v1/health/uptime?days=2 has a probe for every model target in
//     the last SMOKE_PROBE_MAX_AGE_HOURS (default 1) and a recent probe answered ok.
//   - --staging only (ENG-918): before waiting for probes, GET /v1/admin/status/uptime?days=1 with
//     the admin bearer checks every required target still has a serving provider on this Worker
//     (a routing switch to a provider whose key/setting is missing from staging drops the target,
//     which otherwise only shows up as stale probes after the wait).
//   - GET /v1/plans matches the decisions log (checked 18 Dec 2026): Lite $3/25M, Starter $7,
//     Plus $20, Max $60, the shared-budget rates (1 / 0.667 / 3.33) and the Fast line
//     ($60/120M, $129/260M, $500/1B, listing Ultra Fast per ENG-751).
//   - the sign-in page loads (200, the sign-in title and the GitHub/Google buttons).
//   - every plan model answers through api.*: DeepSeek, Kimi, Hy4, GLM with SMOKE_API_KEY and
//     Ultra Fast with SMOKE_FAST_API_KEY (checked to be on a Fast plan), each without an
//     x-dl-fallback header (ENG-1275: a 200 served by a fallback model is a provider-side
//     WARNING, not a failed check — except a fallback on the DeepSeek probe itself or two or
//     more distinct models falling back in one smoke run, which fail the smoke).
//   - every model id /v1/plans lists answers a 1-token request on BOTH routes: OpenAI
//     (POST /v1/chat/completions) and Anthropic (POST /anthropic/v1/messages), with max_tokens: 1
//     (GLM uses max_tokens: 256, ENG-1106), 200 and no x-dl-fallback (empty content is expected at
//     1 token), so a renamed or dead id
//     fails here before it reaches prod (ENG-802/ENG-828). Fast-plan ids use SMOKE_FAST_API_KEY,
//     the rest SMOKE_API_KEY. Each plan-probe check reports model, route, status and latency_ms
//     (detail: "<model> route=<route> status=<status> latency=<latency_ms>ms"). A transient
//     failure on a plan-model probe (HTTP status >= 500, error code/type upstream_unavailable, or
//     a thrown fetch) is retried up to 2 times (3 attempts total, 250ms then 500ms backoff);
//     4xx responses and invalid 200 bodies fail immediately. A 200 with x-dl-fallback is a
//     provider-side WARNING (ENG-1275), never a failed check — unless the DeepSeek probe itself
//     fell back or two or more distinct models fell back in one smoke run, which fail the smoke.
//     Retried checks append " retried <N>x" to the detail and report retried (ENG-878).
//   - one Anthropic-route content check (models:anthropic:content): POST /anthropic/v1/messages
//     with DEEPSEEK and max_tokens: 256 (enough for reasoning models to return content, ENG-764),
//     200, no x-dl-fallback (a fallback 200 is a WARNING unless the DeepSeek probe fell back or
//     two or more distinct models fell back in one smoke run, which fail the smoke), and at least
//     one non-empty text block in content. Reports model, route, status and latency_ms like the
//     plan probes (detail: "<model> route=anthropic status=<status> latency=<latency_ms>ms" plus
//     any failure reason).
//   - --wait-probes=SECONDS waits before the checks until the status probes are fresh (a fresh
//     staging Worker gets its first probes from the 5-minute cron trigger).
//   - admin config reads: GET /v1/admin/config with an admin bearer (SMOKE_ADMIN_TOKEN) or a
//     refresh token exchanged at POST /admin/session (SMOKE_ADMIN_REFRESH_TOKEN). Required on
//     staging; on prod (read-only, no prod admin credential in CI) the check is skipped when no
//     admin credential is set.
//   - Fast-plan checks (models:fast and the 1-token probes of a Fast-plan model id on both
//     routes) need SMOKE_FAST_API_KEY. Staging requires it; on prod both route probes are skipped
//     with a WARNING while the secret is absent (the capped Fast test account is pending), and
//     run as soon as it is set.
//   - Free-plan checks (ENG-982): free-plan:available reads `freePlan.available` from GET
//     /v1/plans (staging requires true; on prod `available === false` is a WARNING skip because
//     the global weekly Free pool legitimately fills during the week, while a missing freePlan,
//     a non-boolean or a non-200 fails). free-plan:deepseek sends a 1-token chat completion on
//     DEEPSEEK with SMOKE_FREE_API_KEY (200, non-empty choices; an x-dl-fallback 200 is a
//     provider-side WARNING, ENG-1275, unless the DeepSeek probe fell back or two or more
//     distinct models fell back in one smoke run, which fail the smoke; any 4xx including 402
//     free_capacity_full fails at once).
//     Staging requires SMOKE_FREE_API_KEY; on prod a missing key skips the chat probe with a
//     WARNING (the freePlan.available read still runs).
//   - --staging only: POST /web/checkout/plan creates a Stripe TEST-mode Checkout Session
//     (cs_test_...). Staging mode refuses to run when the API or site host is a prod host
//     (api.dl.new, dl.new, ...), so it can never write to prod; prod is read-only in this script.
//     While the staging Worker has no test-mode Stripe secrets (billing_unavailable), the check
//     is skipped with a WARNING instead of failing (ENG-802) — but only while
//     SMOKE_STRIPE_TEST_KEY is unset. Once that staging secret is set, billing_unavailable and
//     every other failure fail the check hard, the same rule as SMOKE_FAST_API_KEY.
//   - --staging only (ENG-908): disposable-identity sign-in email capture. POST
//     /web/auth/email/start for a fresh smoke-<unique>@staging.dl.new address (no "+" tag:
//     normalizeEmail strips it, so every run would share one address's rate-limit bucket,
//     ENG-936), read the captured
//     6-digit code from GET /v1/admin/email-capture?to=<email>, verify it at
//     POST /web/auth/email/verify and get a web session. Never prints the code or token.
//   - --staging only (ENG-908): CLI login issue. Give the disposable account a Starter plan
//     (POST /admin/e2e/plan), start a CLI login (POST /v1/cli-login/start) with a unique
//     per-run deviceName, approve it with the disposable web session
//     (POST /web/cli-login/:userCode/approve), poll it (POST /v1/cli-login/poll) for a dl_sk_
//     key, check GET /v1/me accepts the key and revoke the key
//     (DELETE /web/api-keys/:keyId). Never prints the key, keyId, token, code or loginId.
//
// Credentials (never printed; a *_FILE path is read instead of the env value; secrets stay on
// dl-test):
//   SMOKE_API_KEY | SMOKE_API_KEY_FILE                standard plan/account key (DeepSeek, Kimi, Hy4, GLM)
//   SMOKE_FAST_API_KEY | SMOKE_FAST_API_KEY_FILE      key on a Fast plan (Ultra Fast DeepSeek)
//   SMOKE_FREE_API_KEY | SMOKE_FREE_API_KEY_FILE      key on the Free plan (free-plan:deepseek, ENG-982)
//   SMOKE_STRIPE_TEST_KEY | ..._FILE                  staging only: set once staging's Stripe test
//                                                     secrets exist; then checkout must pass hard
//   SMOKE_ADMIN_TOKEN | SMOKE_ADMIN_TOKEN_FILE        admin bearer JWT (typ admin)
//   SMOKE_ADMIN_REFRESH_TOKEN | ..._FILE              admin CLI refresh token for POST /admin/session
//   SMOKE_STATUS_READ_KEY | ..._FILE                  STATUS_READ_KEY bearer for /v1/health/uptime
//   SMOKE_API_BASE (default https://api.dl.new), SMOKE_SITE_URL (default https://dl.new)
//   SMOKE_EXPECT_BUILD (optional), SMOKE_PROBE_MAX_AGE_HOURS (default 1), SMOKE_TIMEOUT_MS (default 60000)

import { readFileSync } from "node:fs";

export const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
export const ULTRAFAST = "deepseek/deepseek-v4.1-flash-ultrafast";
export const KIMI = "moonshotai/kimi-k3.1-pro";
export const HY4 = "tencent/hy4.1-flash";
export const GLM = "z-ai/glm-5.3-flash";

/** The decisions log's plan table (company/context.md + company/decisions.md, checked 18 Dec 2026; the Fast line lists Ultra Fast per ENG-751). */
export const EXPECTED_PLANS = [
  { id: "lite", name: "Lite", priceUsd: 3, budgetRealUnits: 25_000_000, rates: { deepseek: 1 }, models: { [DEEPSEEK]: 25_000_000 } },
  {
    id: "starter",
    name: "Starter",
    priceUsd: 7,
    budgetRealUnits: 66_666_667,
    rates: { deepseek: 1, hy4: 0.667, glm: 3.33 },
    models: { [DEEPSEEK]: 62_000_000, [HY4]: 100_000_000, [GLM]: 20_000_000 },
  },
  {
    id: "plus",
    name: "Plus",
    priceUsd: 20,
    budgetRealUnits: 300_000_000,
    rates: { deepseek: 1, hy4: 0.667, glm: 3.33 },
    models: { [DEEPSEEK]: 300_000_000, [KIMI]: 1_500_000, [HY4]: 450_000_000, [GLM]: 90_000_000 },
  },
  {
    id: "max",
    name: "Max",
    priceUsd: 60,
    budgetRealUnits: 1_000_000_000,
    rates: { deepseek: 1, hy4: 0.667, glm: 3.33 },
    models: { [DEEPSEEK]: 1_000_000_000, [KIMI]: 4_000_000, [HY4]: 1_500_000_000, [GLM]: 300_000_000 },
  },
];

/** The Fast line still sold (ENG-346): fast20 is retired from the public catalogue. */
export const EXPECTED_FAST_PLANS = [
  { id: "fast60", name: "Fast $60", budgetRealUnits: 120_000_000, models: { [ULTRAFAST]: 120_000_000 } },
  { id: "fast129", name: "Fast $129", budgetRealUnits: 260_000_000, models: { [ULTRAFAST]: 260_000_000 } },
  { id: "fast500", name: "Fast $500", budgetRealUnits: 1_000_000_000, models: { [ULTRAFAST]: 1_000_000_000 } },
];

export const REQUIRED_PROBE_TARGETS = ["deepseek", "fast-deepseek", "kimi", "glm", "hy4"];

const HOUR_MS = 3_600_000;

/**
 * Compare the public /v1/plans answer with the decisions log. Returns a list of problems (empty = ok).
 * While a holidayBoost is active (ENG-1012), every plan's budget.realUnits and every model's
 * realTokensPerWeek scale by holidayBoost.multiplier; priceUsd and budget.rates do not.
 */
export function planCatalogErrors(body) {
  const errors = [];
  if (!body || typeof body !== "object") return ["response is not a JSON object"];
  if (!Array.isArray(body.plans)) errors.push("plans is not an array");
  if (!Array.isArray(body.fastPlans)) errors.push("fastPlans is not an array");
  if (errors.length) return errors;
  const mix = body.mix || {};
  if (mix.label !== "95.5% caching applied") errors.push(`mix.label is ${JSON.stringify(mix.label)}, expected "95.5% caching applied"`);
  if (mix.cachedTokenWeight !== 0.02) errors.push(`mix.cachedTokenWeight is ${JSON.stringify(mix.cachedTokenWeight)}, expected 0.02`);
  if (body.resets !== "Mon 00:00 UTC") errors.push(`resets is ${JSON.stringify(body.resets)}, expected "Mon 00:00 UTC"`);

  // ENG-1020: a holiday boost scales paid plan caps. Absent -> 1 (the plain catalogue). Present but
  // malformed -> report it and keep checking at 1x so the remaining errors are still reported.
  let multiplier = 1;
  if (body.holidayBoost !== undefined) {
    const boost = body.holidayBoost;
    if (!boost || typeof boost !== "object" || Array.isArray(boost)) {
      errors.push(`holidayBoost is ${JSON.stringify(boost)}, expected an object with multiplier and endsAt`);
    } else {
      const multiplierOk = typeof boost.multiplier === "number" && Number.isFinite(boost.multiplier) && boost.multiplier > 1 && boost.multiplier <= 10;
      if (!multiplierOk) errors.push(`holidayBoost.multiplier is ${JSON.stringify(boost.multiplier)}, expected a number between 1 and 10`);
      const endsAtOk = typeof boost.endsAt === "string" && !Number.isNaN(Date.parse(boost.endsAt));
      if (!endsAtOk) errors.push(`holidayBoost.endsAt is ${JSON.stringify(boost.endsAt)}, expected an ISO date`);
      if (multiplierOk && endsAtOk) multiplier = boost.multiplier;
    }
  }

  const checkModels = (label, actual, expected) => {
    const got = new Map((Array.isArray(actual) ? actual : []).map((m) => [m && m.model, m && m.realTokensPerWeek]));
    for (const [model, tokens] of Object.entries(expected)) {
      const want = tokens * multiplier;
      if (!got.has(model)) errors.push(`${label}: missing model ${model}`);
      else if (got.get(model) !== want) errors.push(`${label}: ${model} is ${got.get(model)} real tokens/week, expected ${want}`);
    }
    for (const model of got.keys()) {
      if (!(model in expected)) errors.push(`${label}: unexpected model ${model}`);
    }
  };
  const checkRates = (label, actual, expected) => {
    const keys = Object.keys(expected);
    for (const key of keys) {
      const value = actual && typeof actual === "object" ? actual[key] : undefined;
      if (typeof value !== "number" || Math.abs(value - expected[key]) > 0.001) {
        errors.push(`${label}: rate ${key} is ${JSON.stringify(value)}, expected ${Number(expected[key].toPrecision(3))}`);
      }
    }
  };

  const plans = body.plans;
  if (plans.map((p) => p && p.id).join(",") !== EXPECTED_PLANS.map((p) => p.id).join(",")) {
    errors.push(`plan order is ${plans.map((p) => p && p.id).join(",")}, expected ${EXPECTED_PLANS.map((p) => p.id).join(",")}`);
  }
  for (const expected of EXPECTED_PLANS) {
    const plan = plans.find((p) => p && p.id === expected.id);
    if (!plan) continue;
    const label = `plan ${expected.id}`;
    if (plan.name !== expected.name) errors.push(`${label}: name is ${JSON.stringify(plan.name)}, expected ${JSON.stringify(expected.name)}`);
    if (plan.priceUsd !== expected.priceUsd) errors.push(`${label}: priceUsd is ${JSON.stringify(plan.priceUsd)}, expected ${expected.priceUsd}`);
    const budget = plan.budget || {};
    const wantBudget = expected.budgetRealUnits * multiplier;
    if (budget.realUnits !== wantBudget) errors.push(`${label}: budget.realUnits is ${JSON.stringify(budget.realUnits)}, expected ${wantBudget}`);
    checkRates(label, budget.rates, expected.rates);
    checkModels(label, plan.models, expected.models);
  }

  const fast = body.fastPlans;
  if (fast.map((p) => p && p.id).join(",") !== EXPECTED_FAST_PLANS.map((p) => p.id).join(",")) {
    errors.push(`fastPlans is ${fast.map((p) => p && p.id).join(",")}, expected ${EXPECTED_FAST_PLANS.map((p) => p.id).join(",")}`);
  }
  for (const expected of EXPECTED_FAST_PLANS) {
    const plan = fast.find((p) => p && p.id === expected.id);
    if (!plan) continue;
    const label = `fast plan ${expected.id}`;
    if (plan.name !== expected.name) errors.push(`${label}: name is ${JSON.stringify(plan.name)}, expected ${JSON.stringify(expected.name)}`);
    const budget = plan.budget || {};
    const wantBudget = expected.budgetRealUnits * multiplier;
    if (budget.realUnits !== wantBudget) errors.push(`${label}: budget.realUnits is ${JSON.stringify(budget.realUnits)}, expected ${wantBudget}`);
    checkModels(label, plan.models, expected.models);
  }
  return errors;
}

/**
 * Check the status probes in GET /v1/health/uptime?days=N: every required target has probes,
 * a fresh probe slot (within maxAgeHours of `now`), and at least one ok answer in its latest slot
 * present. Returns problems (empty = ok).
 */
export function probeFreshnessErrors(body, now, maxAgeHours = 1) {
  const errors = [];
  if (!body || typeof body !== "object") return ["response is not a JSON object"];
  if (!Array.isArray(body.targets)) errors.push("targets is not an array");
  if (!Array.isArray(body.days)) errors.push("days is not an array");
  if (errors.length) return errors;
  const nowHour = Math.floor(now / HOUR_MS);
  for (const id of REQUIRED_PROBE_TARGETS) {
    const summary = body.targets.find((t) => t && t.id === id);
    if (!summary || !(summary.probes > 0)) {
      errors.push(`target ${id}: no probes recorded`);
      continue;
    }
    // Across the returned days, the latest hour bucket for this target.
    let latest = null;
    for (const day of body.days) {
      if (!day || !day.hours || !Array.isArray(day.hours[id])) continue;
      for (const row of day.hours[id]) {
        if (!row || !(row.probes > 0)) continue;
        const absHour = Number(day.day) * 24 + Number(row.hour);
        if (!Number.isFinite(absHour)) continue;
        if (latest === null || absHour > latest.absHour) latest = { absHour, probes: row.probes, ok: row.ok };
      }
    }
    if (!latest) {
      errors.push(`target ${id}: probes summary has ${summary.probes} but no hour rows (days) exist`);
      continue;
    }
    const ageHours = nowHour - latest.absHour;
    if (ageHours > maxAgeHours) errors.push(`target ${id}: latest probe is ${ageHours}h old (max ${maxAgeHours}h)`);
    if (!(latest.ok > 0)) errors.push(`target ${id}: latest probe slot has 0 ok of ${latest.probes}`);
  }
  return errors;
}

/**
 * ENG-918: the other half of the status-probes check, from the staging admin read
 * GET /v1/admin/status/uptime (admin bearer). The public uptime body never names a provider, so a
 * required target that has no serving provider on this Worker (e.g. a routing switch to a provider
 * whose key is missing from staging) looks exactly like a target that is merely between probes:
 * it is absent from `targets`, gets no probes, and smoke only notices once the last probe crosses
 * the max-age. This fails fast with the reason instead of waiting out wait-probes. Returns
 * problems (empty = ok). `body.targets[].provider` is "" for a target with no serving provider
 * (and for a target named only from history, not from today's config).
 */
export function stagingTargetErrors(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.targets)) return ["admin status/uptime response has no targets array"];
  const errors = [];
  for (const id of REQUIRED_PROBE_TARGETS) {
    const row = body.targets.find((t) => t && t.id === id);
    if (!row) errors.push(`target ${id}: not in the staging status targets (no serving provider for it on this Worker: a provider key or setting is missing)`);
    else if (typeof row.provider !== "string" || row.provider === "") errors.push(`target ${id}: no serving provider on the staging Worker (a provider key or setting is missing)`);
  }
  return errors;
}

function statusLine(status) {
  return String(status);
}

function firstLine(value, max = 160) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, "")}${path}`;
}

/** Hosts that serve production: staging mode refuses any run whose API or site is one of these. */
export const PROD_HOSTS = ["dl.new", "www.dl.new", "api.dl.new", "directionallylocal.com", "www.directionallylocal.com", "free.directionallylocal.com", "admin.directionallylocal.com"];

/** The lowercased hostname of a URL (trailing dot stripped), or "" when it is not a URL. */
export function hostOf(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

/** True when `value` is a URL on a production host. */
export function isProdHost(value) {
  return PROD_HOSTS.includes(hostOf(value));
}

/** Why staging mode may not run against this config (empty = ok). Refuses prod API or site hosts. */
export function stagingGuardErrors(config) {
  if (!config?.staging) return [];
  const errors = [];
  if (isProdHost(config.apiBase)) errors.push(`staging mode refuses the prod API host ${hostOf(config.apiBase)}; pass --api-base=https://api-staging.dl.new`);
  if (isProdHost(config.siteUrl)) errors.push(`staging mode refuses the prod site host ${hostOf(config.siteUrl)}; pass --site-url=https://staging.dl.new`);
  return errors;
}

/** Parse argv for the CLI. Only the flags this script owns. */
export function parseArgs(argv) {
  const args = { staging: false, json: false, help: false, apiBase: undefined, siteUrl: undefined, waitProbes: 0 };
  for (const arg of argv) {
    if (arg === "--staging") args.staging = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--api-base=")) args.apiBase = arg.slice("--api-base=".length);
    else if (arg.startsWith("--site-url=")) args.siteUrl = arg.slice("--site-url=".length);
    else if (arg.startsWith("--wait-probes=")) {
      const seconds = Number(arg.slice("--wait-probes=".length));
      if (!Number.isFinite(seconds) || seconds < 0) throw new Error("--wait-probes must be a number of seconds (0 or more)");
      args.waitProbes = seconds;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** Every model id /v1/plans lists, in order: [{ model, fast }] (fast: listed on a Fast plan). */
export function planModelIds(catalog) {
  const byModel = new Map();
  const add = (entry, fast) => {
    if (!entry || typeof entry.model !== "string" || entry.model === "") return;
    const existing = byModel.get(entry.model);
    if (existing === undefined) byModel.set(entry.model, { model: entry.model, fast });
    else if (fast) existing.fast = true;
  };
  for (const plan of Array.isArray(catalog?.plans) ? catalog.plans : []) {
    for (const entry of Array.isArray(plan?.models) ? plan.models : []) add(entry, false);
  }
  for (const plan of Array.isArray(catalog?.fastPlans) ? catalog.fastPlans : []) {
    for (const entry of Array.isArray(plan?.models) ? plan.models : []) add(entry, true);
  }
  return [...byModel.values()];
}

/**
 * Poll GET /v1/health/uptime?days=2 until the status probes are fresh for every target, or
 * `maxMs` elapses. Never throws; the status-probes check reports the final state.
 */
export async function waitForFreshProbes(config, { fetchImpl = fetch, clock = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), maxMs = config.waitProbesSeconds * 1000 } = {}) {
  if (!config.statusReadKey || !(maxMs > 0)) return false;
  const deadline = clock() + maxMs;
  for (;;) {
    try {
      const { response, body } = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/health/uptime?days=2"), { headers: { authorization: `Bearer ${config.statusReadKey}`, "cache-control": "no-cache" } }, config.timeoutMs);
      if (response.status === 200 && probeFreshnessErrors(body, clock(), config.probeMaxAgeHours).length === 0) return true;
    } catch {
      // a not-yet-reachable Worker or a timeout: keep polling until the deadline
    }
    const left = deadline - clock();
    if (left <= 0) return false;
    await sleep(Math.min(15_000, left));
  }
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

/** The smoke configuration from env + argv. */
export function readConfig(env = process.env, args = parseArgs([])) {
  return {
    apiBase: args.apiBase || env.SMOKE_API_BASE || "https://api.dl.new",
    siteUrl: args.siteUrl || env.SMOKE_SITE_URL || "https://dl.new",
    staging: args.staging || env.SMOKE_STAGING === "1",
    expectBuild: String(env.SMOKE_EXPECT_BUILD ?? "").trim(),
    probeMaxAgeHours: Number.isFinite(Number(env.SMOKE_PROBE_MAX_AGE_HOURS)) && Number(env.SMOKE_PROBE_MAX_AGE_HOURS) > 0 ? Number(env.SMOKE_PROBE_MAX_AGE_HOURS) : 1,
    timeoutMs: Number.isFinite(Number(env.SMOKE_TIMEOUT_MS)) && Number(env.SMOKE_TIMEOUT_MS) > 0 ? Number(env.SMOKE_TIMEOUT_MS) : 60_000,
    waitProbesSeconds: Number.isFinite(args.waitProbes) && args.waitProbes > 0 ? args.waitProbes : 0,
    apiKey: credential(env, "SMOKE_API_KEY"),
    fastApiKey: credential(env, "SMOKE_FAST_API_KEY"),
    freeApiKey: credential(env, "SMOKE_FREE_API_KEY"),
    adminToken: credential(env, "SMOKE_ADMIN_TOKEN"),
    adminRefreshToken: credential(env, "SMOKE_ADMIN_REFRESH_TOKEN"),
    statusReadKey: credential(env, "SMOKE_STATUS_READ_KEY"),
    stripeTestKey: credential(env, "SMOKE_STRIPE_TEST_KEY"),
  };
}

/** ENG-1067: Cloudflare Access service-token headers for gated hosts (staging), when set in CI. */
function accessHeaders(env = process.env) {
  const id = String(env.CF_ACCESS_CLIENT_ID ?? "").trim();
  const sec = String(env.CF_ACCESS_CLIENT_SECRET ?? "").trim();
  return id && sec ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": sec } : {};
}

async function fetchJson(fetchImpl, url, init, timeoutMs) {
  init = { ...init, headers: { ...(init?.headers || {}), ...accessHeaders() } };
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

/**
 * Run every check and return { ok, checks: [{ name, ok, detail }], skipped: [{ name, detail }] }.
 * `fetchImpl` is injectable for tests; `now` is injectable for the probe freshness check.
 */
export async function runSmoke(config, { fetchImpl = fetch, now = Date.now(), clock = () => Date.now(), sleep } = {}) {
  // Staging mode writes (the test-mode Checkout Session), so refuse before any request when the
  // API or site is production. This is the default --staging run: both default hosts are prod.
  if (config.staging) {
    const guardErrors = stagingGuardErrors(config);
    if (guardErrors.length) return { ok: false, checks: [{ name: "staging-guard", ok: false, detail: guardErrors.join("; ") }], skipped: [] };
  }
  const sleepFn = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const checks = [];
  const skipped = [];
  const fallbacks = [];
  const record = (name, ok, detail, extra = {}) => {
    checks.push({ name, ok, detail, ...extra });
    return ok;
  };
  const guard = async (name, fn) => {
    try {
      const { ok, detail, warn, ...extra } = await fn();
      // ENG-1275: a provider-side signal (x-dl-fallback 200) is a WARNING in `skipped`, never a
      // failed check: it does not fail the smoke and does not trigger a deploy rollback. A fallback
      // on the DeepSeek probe itself, or two or more distinct models falling back in one run, is
      // evaluated after all checks and fails the smoke.
      if (warn === true) {
        skipped.push({ name, detail: `WARNING: ${detail}` });
        fallbacks.push({ name, model: extra.model, detail, extra });
        return true;
      }
      return record(name, ok, detail, extra);
    } catch (error) {
      const message = error?.name === "TimeoutError" ? `timed out after ${config.timeoutMs}ms` : firstLine(error?.message || String(error));
      return record(name, false, message);
    }
  };
  // Resolve the admin bearer once for reuse by admin-config, the staging status-target check and
  // the staging-only checks.
  let resolvedAdminToken = "";
  let adminTokenPromise;
  const adminTokenForChecks = () => {
    if (resolvedAdminToken) return Promise.resolve(resolvedAdminToken);
    if (!adminTokenPromise) {
      adminTokenPromise = (async () => {
        if (config.adminToken) {
          resolvedAdminToken = config.adminToken;
          return resolvedAdminToken;
        }
        if (!config.adminRefreshToken) return "";
        const session = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/admin/session"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: config.adminRefreshToken }) }, config.timeoutMs);
        if (session.response.status !== 200 || typeof session.body?.access_token !== "string" || !session.body.access_token) {
          throw new Error(`POST /admin/session ${statusLine(session.response.status)} ${firstLine(session.body?.error?.message || session.text, 100)}`);
        }
        resolvedAdminToken = session.body.access_token;
        return resolvedAdminToken;
      })();
    }
    return adminTokenPromise;
  };
  let disposableSession = null;

  // ENG-918: on staging, before waiting for fresh probes, check that every required status target
  // has a serving provider on this Worker (GET /v1/admin/status/uptime names the provider). A
  // routing switch to a provider whose key is missing from staging drops the target silently;
  // failing here gives the reason at once instead of waiting out wait-probes to report it stale,
  // and stops the run without sending the rest of the smoke traffic.
  if (config.staging) {
    let noAdminCredential = false;
    const statusTargetsOk = await guard("status-targets", async () => {
      const token = await adminTokenForChecks();
      if (!token) {
        noAdminCredential = true;
        return { ok: true, detail: "no admin credential set" };
      }
      const { response, body, text } = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/admin/status/uptime?days=1"), { headers: { authorization: `Bearer ${token}`, "cache-control": "no-cache" } }, config.timeoutMs);
      if (response.status !== 200) return { ok: false, detail: `GET /v1/admin/status/uptime ${statusLine(response.status)} ${firstLine(text, 100)}` };
      const problems = stagingTargetErrors(body);
      if (problems.length) return { ok: false, detail: problems.join("; ") };
      return { ok: true, detail: `${REQUIRED_PROBE_TARGETS.length} required targets have a serving provider` };
    });
    if (noAdminCredential) {
      // The guard recorded a placeholder PASS; move it to skipped like checkout-test-mode below.
      // admin-config still fails the run without an admin credential.
      const placeholder = checks.pop();
      if (placeholder?.name !== "status-targets") throw new Error("status-targets placeholder missing");
      skipped.push({ name: "status-targets", detail: "no admin credential set: the staging status-target check is skipped (admin-config fails without one)" });
    } else if (!statusTargetsOk) {
      return { ok: false, checks, skipped };
    }
  }
  if (config.waitProbesSeconds > 0) await waitForFreshProbes(config, { fetchImpl, clock, ...(sleep ? { sleep } : {}) });

  // 1. Site /health: fresh (never cached), live mode, a real build id.
  await guard("site-health", async () => {
    const { response, text, body } = await fetchJson(fetchImpl, joinUrl(config.siteUrl, "/health"), { headers: { "cache-control": "no-cache" } }, config.timeoutMs);
    const problems = [];
    if (response.status !== 200) problems.push(`GET /health ${statusLine(response.status)}`);
    if (!body) problems.push("body is not JSON");
    else {
      if (body.ok !== true) problems.push(`ok is ${JSON.stringify(body.ok)}`);
      if (body.mode !== "live") problems.push(`mode is ${JSON.stringify(body.mode)}`);
      if (typeof body.build !== "string" || !body.build) problems.push("build id is missing");
      else if (body.build === "dev") problems.push("build is dev (deploy did not stamp BUILD_ID)");
      else if (config.expectBuild && body.build !== config.expectBuild) problems.push(`build is ${body.build}, expected ${config.expectBuild}`);
    }
    const cache = String(response.headers.get("cache-control") || "").toLowerCase();
    if (!cache.includes("no-store")) problems.push(`cache-control is ${JSON.stringify(response.headers.get("cache-control"))}, expected no-store`);
    return problems.length ? { ok: false, detail: problems.join("; ") + (text ? ` (${firstLine(text, 80)})` : "") } : { ok: true, detail: `build ${body.build}, no-store` };
  });

  // 2. Status probes are fresh for every target (what the status page's uptime reads).
  await guard("status-probes", async () => {
    if (!config.statusReadKey) return { ok: false, detail: "missing SMOKE_STATUS_READ_KEY (or SMOKE_STATUS_READ_KEY_FILE)" };
    const { response, body, text } = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/health/uptime?days=2"), { headers: { authorization: `Bearer ${config.statusReadKey}`, "cache-control": "no-cache" } }, config.timeoutMs);
    if (response.status !== 200) return { ok: false, detail: `GET /v1/health/uptime ${statusLine(response.status)} ${firstLine(text, 100)}` };
    const problems = probeFreshnessErrors(body, now, config.probeMaxAgeHours);
    if (problems.length) return { ok: false, detail: problems.join("; ") };
    return { ok: true, detail: `${REQUIRED_PROBE_TARGETS.length} targets probed within ${config.probeMaxAgeHours}h` };
  });

  // 3. /v1/plans matches the decisions log.
  let catalog;
  let plansResponse = null;
  await guard("plans", async () => {
    const { response, body, text } = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/plans"), {}, config.timeoutMs);
    plansResponse = { status: response.status, body, text };
    if (response.status !== 200) return { ok: false, detail: `GET /v1/plans ${statusLine(response.status)} ${firstLine(text, 100)}` };
    if (body && typeof body === "object") catalog = body;
    const problems = planCatalogErrors(body);
    if (problems.length) return { ok: false, detail: problems.join("; ") };
    const standard = body.plans.map((p) => `${p.id} $${p.priceUsd}`).join(", ");
    const fast = body.fastPlans.map((p) => `${p.name} ${p.models[0]?.realTokensPerWeek}`).join(", ");
    return { ok: true, detail: `${standard}; fast: ${fast}` };
  });

  // 4. The sign-in page loads.
  await guard("signin-page", async () => {
    const response = await fetchImpl(joinUrl(config.siteUrl, "/signin"), {
      headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (dl.new smoke check)", "cache-control": "no-cache" },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const html = await response.text();
    const problems = [];
    if (response.status !== 200) problems.push(`GET /signin ${statusLine(response.status)}`);
    if (!/<title>[^<]*Sign in/i.test(html)) problems.push("no Sign in title");
    if (!/GitHub/i.test(html)) problems.push("no GitHub sign-in button");
    if (!/Google/i.test(html)) problems.push("no Google sign-in button");
    if (problems.length) return { ok: false, detail: problems.join("; ") };
    return { ok: true, detail: "200, Sign in page with GitHub/Google" };
  });

  // 5. Every plan model answers through api.* (and did not fall back).
  const chat = async (key, model) => {
    const { response, body, text } = await fetchJson(
      fetchImpl,
      joinUrl(config.apiBase, "/v1/chat/completions"),
      // ENG-766: reasoning models spend tokens before content; 8 left deepseek/kimi/glm empty.
      { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 256, messages: [{ role: "user", content: "Reply with the single word: ok" }] }) },
      config.timeoutMs,
    );
    const content = body?.choices?.[0]?.message?.content;
    const fallback = response.headers.get("x-dl-fallback");
    if (response.status !== 200) {
      const error = body?.error?.message ? `${body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
      return { ok: false, detail: `${model}: ${statusLine(response.status)} ${error}` };
    }
    if (typeof content !== "string" || !content.trim()) return { ok: false, detail: `${model}: 200 but empty content` };
    if (fallback) return { warn: true, model, detail: `${model}: fell back to ${fallback} (x-dl-fallback); provider-side fallback, not a deploy failure` };
    return { ok: true, detail: `${model}: 200` };
  };
  for (const [name, model] of [
    ["models:deepseek", DEEPSEEK],
    ["models:kimi", KIMI],
    ["models:hy4", HY4],
    ["models:glm", GLM],
  ]) {
    await guard(name, async () => {
      if (!config.apiKey) return { ok: false, detail: "missing SMOKE_API_KEY (or SMOKE_API_KEY_FILE)" };
      return chat(config.apiKey, model);
    });
  }
  // ENG-802: on prod the capped Fast test account is pending, so a missing SMOKE_FAST_API_KEY
  // skips the Fast checks with a loud warning instead of failing; once the secret is set they run.
  const skipFastOnProd = !config.staging && !config.fastApiKey;
  if (skipFastOnProd) {
    skipped.push({ name: "models:fast", detail: "WARNING: SMOKE_FAST_API_KEY is not set; the Ultra Fast check is skipped on prod until the capped Fast test account exists (ENG-802)" });
  } else {
    await guard("models:fast", async () => {
      if (!config.fastApiKey) return { ok: false, detail: "missing SMOKE_FAST_API_KEY (or SMOKE_FAST_API_KEY_FILE)" };
      // /v1/me deliberately reports only free/pro; /v1/usage exposes the actual paid tier.
      const usage = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/usage"), { headers: { authorization: `Bearer ${config.fastApiKey}` } }, config.timeoutMs);
      if (usage.response.status !== 200) return { ok: false, detail: `GET /v1/usage ${statusLine(usage.response.status)} ${firstLine(usage.text, 100)}` };
      const plan = String(usage.body?.plan ?? "");
      if (!plan.startsWith("fast")) return { ok: false, detail: `SMOKE_FAST_API_KEY is on plan ${JSON.stringify(plan)}, expected a Fast plan` };
      const answer = await chat(config.fastApiKey, ULTRAFAST);
      return answer.ok ? { ok: true, detail: `ultra fast (${plan}) ${ULTRAFAST}: 200` } : answer;
    });
  }
  // Keep DeepSeek-standalone check ordering clear: the Fast check is its own check above.

  // 5b. Every model id /v1/plans lists answers a 1-token request on both the OpenAI and Anthropic
  // routes: a renamed or dead id fails here before it reaches prod (ENG-802/ENG-828).
  const planModels = planModelIds(catalog);
  if (planModels.length === 0) {
    await guard("models:plan-ids", async () => ({ ok: false, detail: "no model ids in /v1/plans (the plans check above failed)" }));
  } else {
    for (const { model, fast } of planModels) {
      for (const route of ["openai", "anthropic"]) {
        const name = `models:plan:${route}:${model}`;
        if (fast && skipFastOnProd) {
          skipped.push({ name, detail: `WARNING: SMOKE_FAST_API_KEY is not set; the Fast model id ${model} is not probed on prod (${route} route) (ENG-802)` });
          continue;
        }
        await guard(name, async () => {
          const key = fast ? config.fastApiKey : config.apiKey;
          let status = 0;
          let latency = 0;
          let retries = 0;
          const detailBase = () => `${model} route=${route} status=${status} latency=${latency}ms`;
          const result = (ok, suffix = "") => ({
            ok,
            detail: `${detailBase()}${suffix ? ` ${suffix}` : ""}${retries > 0 ? ` retried ${retries}x` : ""}`,
            model,
            route,
            status,
            latency_ms: latency,
            ...(retries > 0 ? { retried: retries } : {}),
          });
          if (!key) {
            // ENG-954: no request is made, so the latency is 0 (never a clock-dependent rounding).
            return result(false, `missing ${fast ? "SMOKE_FAST_API_KEY" : "SMOKE_API_KEY"}`);
          }
          // ENG-1106: DeepInfra GLM intermittently answers 200 with an empty body at 1 token
          // (upstream_empty -> 503 upstream_unavailable), rolling back healthy deploys. Give GLM the
          // same reasoning-model room as ENG-766; every other plan model stays at 1 token.
          const maxTokens = model === GLM ? 256 : 1;
          const init = route === "openai"
            ? { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: "Reply with the single word: ok" }] }) }
            : { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: "Reply with the single word: ok" }] }) };
          const url = joinUrl(config.apiBase, route === "openai" ? "/v1/chat/completions" : "/anthropic/v1/messages");
          const maxRetries = 2;
          for (let attempt = 0; ; attempt++) {
            const started = clock();
            let transient = false;
            let failure = "";
            try {
              const { response, body, text } = await fetchJson(
                fetchImpl,
                url,
                // 1 token (256 for GLM, ENG-1106): no content is expected (reasoning models spend
                // tokens before content); this proves the id routes and answers without falling back.
                init,
                config.timeoutMs,
              );
              status = response.status;
              latency = Math.max(0, Math.round(clock() - started));
              const fallback = response.headers.get("x-dl-fallback");
              if (status !== 200) {
                const error = body?.error?.message ? `${body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
                failure = error;
                const errorCode = body?.error?.code ?? body?.error?.type;
                // ENG-878: retry only transient upstream failures; 4xx is a real routing/auth bug.
                transient = status >= 500 || (status < 400 && errorCode === "upstream_unavailable");
              } else if (fallback) {
                // ENG-1275: provider-side fallback (the model's own provider failed and the router
                // served another model) is a WARNING, not a code regression or rollback trigger.
                return { ...result(true, `fell back to ${fallback} (x-dl-fallback); provider-side fallback, not a deploy failure`), warn: true };
              } else {
                const validBody = route === "openai" ? Array.isArray(body?.choices) && body.choices.length > 0 : Array.isArray(body?.content);
                if (!validBody) return result(false, route === "openai" ? "response has no choices" : "response has no content array");
                return result(true);
              }
            } catch (error) {
              latency = Math.max(0, Math.round(clock() - started));
              status = 0;
              failure = error?.name === "TimeoutError" ? `timed out after ${config.timeoutMs}ms` : firstLine(error?.message || String(error));
              transient = true;
            }
            if (!transient || attempt >= maxRetries) return result(false, failure);
            retries++;
            await sleepFn(250 * 2 ** attempt);
          }
        });
      }
    }
  }

  // 5c. Anthropic-route content check: DEEPSEEK answers with a non-empty text block (ENG-764/ENG-828).
  await guard("models:anthropic:content", async () => {
    const started = clock();
    let status = 0;
    let latency = 0;
    const detailBase = () => `${DEEPSEEK} route=anthropic status=${status} latency=${latency}ms`;
    const result = (ok, suffix = "") => ({ ok, detail: suffix ? `${detailBase()} ${suffix}` : detailBase(), model: DEEPSEEK, route: "anthropic", status, latency_ms: latency });
    if (!config.apiKey) {
      // ENG-954: no request is made, so the latency is 0 (never a clock-dependent rounding).
      return result(false, "missing SMOKE_API_KEY (or SMOKE_API_KEY_FILE)");
    }
    try {
      const { response, body, text } = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/anthropic/v1/messages"),
        { method: "POST", headers: { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: DEEPSEEK, max_tokens: 256, messages: [{ role: "user", content: "Reply with the single word: ok" }] }) },
        config.timeoutMs,
      );
      status = response.status;
      latency = Math.max(0, Math.round(clock() - started));
      const fallback = response.headers.get("x-dl-fallback");
      if (status !== 200) {
        const error = body?.error?.message ? `${body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
        return result(false, error);
      }
      if (fallback) return { ...result(true, `fell back to ${fallback} (x-dl-fallback); provider-side fallback, not a deploy failure`), warn: true };
      const hasText = Array.isArray(body?.content) && body.content.some((block) => block && block.type === "text" && typeof block.text === "string" && block.text.trim() !== "");
      if (!hasText) return result(false, "200 but empty content");
      return result(true);
    } catch (error) {
      latency = Math.max(0, Math.round(clock() - started));
      const message = error?.name === "TimeoutError" ? `timed out after ${config.timeoutMs}ms` : firstLine(error?.message || String(error));
      return result(false, message);
    }
  });

  // 5d. Free-plan checks (ENG-982): the Free plan offer on /v1/plans and a 1-token completion on
  // the Free probe key. A Free-plan-only breakage (capacity refusal 402, admission, refusal copy,
  // broken freePlan.available) fails here instead of never failing a probe.
  let freePlanFullOnProd = false;
  await guard("free-plan:available", async () => {
    if (!plansResponse) return { ok: false, detail: "GET /v1/plans was not fetched" };
    if (plansResponse.status !== 200) return { ok: false, detail: `GET /v1/plans ${statusLine(plansResponse.status)} ${firstLine(plansResponse.text, 100)}` };
    const freePlan = plansResponse.body?.freePlan;
    if (!freePlan || typeof freePlan !== "object") return { ok: false, detail: "GET /v1/plans 200 but no freePlan object" };
    if (typeof freePlan.available !== "boolean") return { ok: false, detail: `freePlan.available is ${JSON.stringify(freePlan.available)}, expected a boolean` };
    if (freePlan.available === true) return { ok: true, detail: "freePlan.available=true" };
    // Prod's global weekly pool legitimately fills during the week: a WARNING skip, not a failure.
    if (!config.staging) {
      freePlanFullOnProd = true;
      return { ok: true, detail: "freePlan.available=false (capacity full this week)" };
    }
    return { ok: false, detail: "freePlan.available=false (capacity full this week)" };
  });
  if (freePlanFullOnProd) {
    // The guard recorded a placeholder PASS; replace it with a loud WARNING skip.
    const placeholder = checks.pop();
    if (placeholder?.name !== "free-plan:available") throw new Error("free-plan:available placeholder missing");
    skipped.push({ name: "free-plan:available", detail: "WARNING: freePlan.available=false (capacity full this week); the Free plan is full on prod, not a failure (ENG-982)" });
  }
  const skipFreeOnProd = !config.staging && !config.freeApiKey;
  if (skipFreeOnProd) {
    skipped.push({ name: "free-plan:deepseek", detail: "WARNING: SMOKE_FREE_API_KEY is not set; the Free plan probe is skipped on prod (ENG-982)" });
  } else await guard("free-plan:deepseek", async () => {
    if (!config.freeApiKey) return { ok: false, detail: "missing SMOKE_FREE_API_KEY (or SMOKE_FREE_API_KEY_FILE)" };
    const init = { method: "POST", headers: { authorization: `Bearer ${config.freeApiKey}`, "content-type": "application/json" }, body: JSON.stringify({ model: DEEPSEEK, max_tokens: 1, messages: [{ role: "user", content: "Reply with the single word: ok" }] }) };
    const url = joinUrl(config.apiBase, "/v1/chat/completions");
    const maxRetries = 2;
    let retries = 0;
    for (let attempt = 0; ; attempt++) {
      let transient = false;
      let failure = "";
      try {
        const { response, body, text } = await fetchJson(fetchImpl, url, init, config.timeoutMs);
        const status = response.status;
        const fallback = response.headers.get("x-dl-fallback");
        if (status !== 200) {
          // ENG-982: on prod, when /v1/plans already said freePlan.available=false, a 402
          // free_capacity_full is the expected refusal (the weekly Free pool is full), not a failure.
          if (!config.staging && freePlanFullOnProd && status === 402 && body?.error?.code === "free_capacity_full") {
            return { ok: true, detail: `${DEEPSEEK}: 402 free_capacity_full (capacity full this week; matches freePlan.available=false)` };
          }
          const error = body?.error?.message ? `${body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
          failure = `${DEEPSEEK}: ${statusLine(status)} ${error}`;
          // 4xx (incl. 402 free_capacity_full) is a real Free-plan breakage: fail at once.
          transient = status >= 500;
        } else if (fallback) {
          return { warn: true, model: DEEPSEEK, detail: `${DEEPSEEK}: fell back to ${fallback} (x-dl-fallback); provider-side fallback, not a deploy failure` };
        } else if (!Array.isArray(body?.choices) || body.choices.length === 0) {
          return { ok: false, detail: `${DEEPSEEK}: 200 but response has no choices` };
        } else {
          return { ok: true, detail: `${DEEPSEEK}: 200${retries > 0 ? ` retried ${retries}x` : ""}` };
        }
      } catch (error) {
        failure = `${DEEPSEEK}: ${error?.name === "TimeoutError" ? `timed out after ${config.timeoutMs}ms` : firstLine(error?.message || String(error))}`;
        transient = true;
      }
      if (!transient || attempt >= maxRetries) return { ok: false, detail: `${failure}${retries > 0 ? ` retried ${retries}x` : ""}` };
      retries++;
      await sleepFn(250 * 2 ** attempt);
    }
  });

  // 6. Admin config reads. Staging requires it; on prod (no prod admin credential in CI) it is
  // skipped when no admin credential is set.
  if (!config.staging && !config.adminToken && !config.adminRefreshToken) {
    skipped.push({ name: "admin-config", detail: "prod read-only smoke: no admin credential set; admin config is checked on staging only" });
  } else await guard("admin-config", async () => {
    const token = await adminTokenForChecks();
    if (!token) return { ok: false, detail: "missing SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN (or their *_FILE paths)" };
    const { response, body, text } = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/admin/config"), { headers: { authorization: `Bearer ${token}` } }, config.timeoutMs);
    if (response.status !== 200) return { ok: false, detail: `GET /v1/admin/config ${statusLine(response.status)} ${firstLine(body?.error?.message || text, 100)}` };
    if (!body || typeof body.effective !== "object" || body.effective === null) return { ok: false, detail: "response has no effective settings object" };
    if (typeof body.paused !== "boolean") return { ok: false, detail: `paused is ${JSON.stringify(body.paused)}` };
    const overrides = Array.isArray(body.overrides) ? body.overrides.length : 0;
    return { ok: true, detail: `${Object.keys(body.effective).length} effective settings, paused=${body.paused}, ${overrides} override(s)` };
  });

  // 6b. Staging only (ENG-908): disposable-identity sign-in email capture and CLI login issue.
  // Prod smoke is read-only and never calls these endpoints.
  if (config.staging) {
    await guard("email-capture-signin", async () => {
      // ENG-936: no "+" tag. normalizeEmail strips "+..." from the local part, so smoke+<unique>
      // all normalized to smoke@staging.dl.new and shared one sign-in rate-limit bucket (3/hour,
      // 10/day): after a few staging runs every smoke got 429 for hours and the deploy stopped.
      const email = `smoke-${Math.floor(now).toString(36)}${Math.random().toString(36).slice(2, 8)}@staging.dl.new`;
      const start = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/web/auth/email/start"),
        { method: "POST", headers: { origin: config.siteUrl, "content-type": "application/json" }, body: JSON.stringify({ email }) },
        config.timeoutMs,
      );
      if (start.response.status !== 200) {
        return { ok: false, detail: `POST /web/auth/email/start ${statusLine(start.response.status)} ${firstLine(start.body?.error?.message || "", 100)}`.trim() };
      }
      if (start.body?.sent !== true) return { ok: false, detail: `POST /web/auth/email/start 200 sent is ${JSON.stringify(start.body?.sent)}` };
      const adminToken = await adminTokenForChecks();
      if (!adminToken) return { ok: false, detail: "missing SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN (or their *_FILE paths)" };
      const capture = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, `/v1/admin/email-capture?to=${encodeURIComponent(email)}`),
        { headers: { authorization: `Bearer ${adminToken}` } },
        config.timeoutMs,
      );
      if (capture.response.status !== 200) {
        return { ok: false, detail: `GET /v1/admin/email-capture ${statusLine(capture.response.status)} ${firstLine(capture.body?.error?.message || "", 100)}`.trim() };
      }
      const match = /\b(\d{6})\b/.exec(String(capture.body?.text ?? ""));
      if (!match) return { ok: false, detail: "captured sign-in email has no 6-digit code" };
      const verify = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/web/auth/email/verify"),
        { method: "POST", headers: { origin: config.siteUrl, "content-type": "application/json" }, body: JSON.stringify({ email, code: match[1] }) },
        config.timeoutMs,
      );
      if (verify.response.status !== 200) {
        return { ok: false, detail: `POST /web/auth/email/verify ${statusLine(verify.response.status)} ${firstLine(verify.body?.error?.message || "", 100)}`.trim() };
      }
      if (typeof verify.body?.token !== "string" || !verify.body.token) return { ok: false, detail: "POST /web/auth/email/verify 200 but no web session token" };
      disposableSession = { email, token: verify.body.token };
      return { ok: true, detail: "captured sign-in email, code accepted, web session issued" };
    });

    await guard("cli-login-issue", async () => {
      if (!disposableSession) return { ok: false, detail: "no disposable web session (email-capture-signin failed)" };
      const adminToken = await adminTokenForChecks();
      if (!adminToken) return { ok: false, detail: "missing SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN (or their *_FILE paths)" };
      const plan = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/admin/e2e/plan"),
        { method: "POST", headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ email: disposableSession.email, plan: "starter" }) },
        config.timeoutMs,
      );
      if (plan.response.status !== 200) {
        return { ok: false, detail: `POST /admin/e2e/plan ${statusLine(plan.response.status)} ${firstLine(plan.body?.error?.message || "", 100)}`.trim() };
      }
      const deviceName = `staging-smoke-${Math.floor(now).toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 64);
      const start = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/v1/cli-login/start"),
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "dl", deviceName }) },
        config.timeoutMs,
      );
      if (start.response.status !== 200) {
        return { ok: false, detail: `POST /v1/cli-login/start ${statusLine(start.response.status)} ${firstLine(start.body?.error?.message || "", 100)}`.trim() };
      }
      const loginId = start.body?.loginId;
      const userCode = start.body?.userCode;
      if (typeof loginId !== "string" || !loginId || typeof userCode !== "string" || !userCode) {
        return { ok: false, detail: "POST /v1/cli-login/start 200 but loginId/userCode missing" };
      }
      const approve = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, `/web/cli-login/${encodeURIComponent(userCode)}/approve`),
        { method: "POST", headers: { authorization: `Bearer ${disposableSession.token}` } },
        config.timeoutMs,
      );
      if (approve.response.status !== 200) {
        return { ok: false, detail: `POST /web/cli-login/:userCode/approve ${statusLine(approve.response.status)} ${firstLine(approve.body?.error?.message || "", 100)}`.trim() };
      }
      const poll = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/v1/cli-login/poll"),
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ loginId }) },
        config.timeoutMs,
      );
      if (poll.response.status !== 200) {
        const error = poll.body?.error?.message ? `${poll.body.error.code || "error"}: ${firstLine(poll.body.error.message, 100)}` : "";
        return { ok: false, detail: `POST /v1/cli-login/poll ${statusLine(poll.response.status)}${error ? ` ${error}` : ""}` };
      }
      const key = poll.body?.key;
      if (typeof key !== "string" || !key.startsWith("dl_sk_")) return { ok: false, detail: "POST /v1/cli-login/poll 200 but no dl_sk_ key" };
      const keyId = poll.body?.keyId;
      if (typeof keyId !== "string" || !keyId) return { ok: false, detail: "POST /v1/cli-login/poll 200 but no keyId" };
      const me = await fetchJson(fetchImpl, joinUrl(config.apiBase, "/v1/me"), { headers: { authorization: `Bearer ${key}` } }, config.timeoutMs);
      if (me.response.status !== 200) {
        return { ok: false, detail: `GET /v1/me ${statusLine(me.response.status)} ${firstLine(me.body?.error?.message || "", 100)}`.trim() };
      }
      const revoke = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, `/web/api-keys/${encodeURIComponent(keyId)}`),
        { method: "DELETE", headers: { authorization: `Bearer ${disposableSession.token}` } },
        config.timeoutMs,
      );
      if (revoke.response.status !== 200) {
        const code = revoke.body?.error?.code;
        return { ok: false, detail: `DELETE /web/api-keys/:keyId ${statusLine(revoke.response.status)}${typeof code === "string" && code ? ` ${code}` : ""}` };
      }
      if (revoke.body?.revoked !== true) {
        return { ok: false, detail: `DELETE /web/api-keys/:keyId 200 but revoked is ${JSON.stringify(revoke.body?.revoked)}` };
      }
      return { ok: true, detail: "email-code sign-in approved; disposable dl key issued, accepted and revoked" };
    });
  }

  // 7. Staging only: a Stripe test-mode Checkout Session is created (never against prod).
  // ENG-802: while the staging Worker has no test-mode Stripe secrets (STRIPE_SECRET_KEY / the
  // test prices not set yet), /web/checkout/plan answers 503 billing_unavailable: skip the check
  // with a loud WARNING instead of failing the smoke — but only while SMOKE_STRIPE_TEST_KEY is
  // unset. Once that staging secret is set, staging Stripe is on and every failure (including
  // billing_unavailable) fails the check hard, the same rule as SMOKE_FAST_API_KEY.
  if (config.staging) {
    let stripeMissing = false;
    await guard("checkout-test-mode", async () => {
      const { response, body, text } = await fetchJson(
        fetchImpl,
        joinUrl(config.apiBase, "/web/checkout/plan"),
        { method: "POST", headers: { origin: config.siteUrl, "content-type": "application/json" }, body: JSON.stringify({ plan: "lite" }) },
        config.timeoutMs,
      );
      if (response.status === 503 && body?.error?.code === "billing_unavailable" && config.stripeTestKey === "") {
        stripeMissing = true;
        return { ok: true, detail: "billing_unavailable" };
      }
      if (response.status !== 200) return { ok: false, detail: `POST /web/checkout/plan ${statusLine(response.status)} ${firstLine(body?.error?.message || text, 100)}` };
      const sessionId = String(body?.sessionId ?? "");
      const url = String(body?.url ?? "");
      if (!sessionId.startsWith("cs_test_")) return { ok: false, detail: `sessionId ${JSON.stringify(sessionId.slice(0, 16))} is not test mode (expected cs_test_...)` };
      if (!/^https:\/\/checkout\.stripe\.com\//.test(url)) return { ok: false, detail: `checkout url is not Stripe Checkout (${firstLine(url, 80)})` };
      return { ok: true, detail: `test-mode Checkout Session ${sessionId.slice(0, 16)}…` };
    });
    if (stripeMissing) {
      // The guard recorded a placeholder PASS; replace it with a loud WARNING skip.
      const placeholder = checks.pop();
      if (placeholder?.name !== "checkout-test-mode") throw new Error("checkout-test-mode placeholder missing");
      skipped.push({
        name: "checkout-test-mode",
        detail: "WARNING: the staging Worker has no test-mode Stripe secrets (billing_unavailable); the Checkout Session check is skipped until STRIPE_SECRET_KEY and the test-mode prices are set (ENG-802)",
      });
    }
  } else {
    skipped.push({ name: "checkout-test-mode", detail: "read-only prod mode; pass --staging to create a test-mode Checkout Session" });
  }

  // ENG-1275: a single provider-side fallback is a WARNING, but a fallback on the DeepSeek probe
  // itself or two or more distinct models falling back in one smoke run fails the smoke.
  const fallbackModels = [...new Set(fallbacks.map((f) => f.model).filter((model) => typeof model === "string" && model.length > 0))];
  const deepseekFallback = fallbacks.some((f) => f.model === DEEPSEEK);
  if (deepseekFallback || fallbackModels.length >= 2) {
    const reason = deepseekFallback ? "DeepSeek probe fell back" : `${fallbackModels.length} distinct models fell back in one smoke run (${fallbackModels.join(", ")})`;
    for (const fallback of fallbacks) {
      const index = skipped.findIndex((s) => s.name === fallback.name && String(s.detail).startsWith("WARNING:"));
      if (index >= 0) skipped.splice(index, 1);
      const { model, route, status, latency_ms, retried } = fallback.extra;
      checks.push({
        name: fallback.name,
        ok: false,
        detail: `${fallback.detail}; ${reason}`,
        ...(model !== undefined ? { model } : {}),
        ...(route !== undefined ? { route } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(latency_ms !== undefined ? { latency_ms } : {}),
        ...(retried !== undefined ? { retried } : {}),
      });
    }
  }
  return { ok: checks.length > 0 && checks.every((c) => c.ok), checks, skipped };
}

function printHuman(config, result) {
  console.log(`smoke: api ${config.apiBase}, site ${config.siteUrl}${config.staging ? " (staging)" : " (read-only prod)"}`);
  for (const check of result.checks) console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`);
  for (const skip of result.skipped) console.log(`${String(skip.detail).startsWith("WARNING") ? "WARN" : "SKIP"} ${skip.name}: ${skip.detail}`);
  const passed = result.checks.filter((c) => c.ok).length;
  const failed = result.checks.length - passed;
  const warnings = result.skipped.filter((s) => String(s.detail).startsWith("WARNING")).length;
  console.log(`smoke: ${passed} passed, ${failed} failed${warnings > 0 ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`smoke: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/smoke.mjs [--staging] [--json] [--api-base=URL] [--site-url=URL] [--wait-probes=SECONDS]");
    console.log("See the header of services/free/scripts/smoke.mjs for the env vars and checks.");
    return;
  }
  const config = readConfig(process.env, args);
  const result = await runSmoke(config);
  if (args.json) console.log(JSON.stringify({ ok: result.ok, checks: result.checks, skipped: result.skipped }, null, 2));
  else printHuman(config, result);
  if (!result.ok) process.exit(1);
}

// Only run the CLI when executed directly (the tests import this module).
const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`smoke: ${firstLine(error?.message || String(error))}`);
    process.exit(1);
  });
}
