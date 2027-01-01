#!/usr/bin/env node
// ENG-803 (ENG-801 part B): the services/free canary deploy. Works for the prod and staging configs.
//
//   node services/free/scripts/canary.mjs --config=services/free/wrangler.cloudflare.jsonc [--api-base=https://api.dl.new]
//        [--health-base=https://free.directionallylocal.com] [--migrations-changed[=true|false]]
//        [--site-url=URL] [--state-file=PATH] [--skip-smoke] [--no-slack] [--bootstrap]
//   node services/free/scripts/canary.mjs --config=... --cleanup --state-file=PATH
//
// What it does:
//   1. Reads the current deployment's version id (`wrangler deployments status --json`). A split
//      deploy then runs `wrangler versions upload` for the new version; a full/migration deploy
//      runs `wrangler deploy` (ENG-1207: Cloudflare refuses `versions upload` while a Durable
//      Object migration is pending; `wrangler deploy` applies it and goes live at 100%). Prints
//      the old version id and the rollback command at the top of the log. If the status cannot be
//      read (non-zero exit such as 403, a thrown exec or non-JSON output) the run aborts before
//      uploading or moving traffic: an unknown current state has no rollback target. A first-ever
//      deploy with no current version must pass `--bootstrap` explicitly (otherwise it aborts too).
//   2. Split deploy (default): `wrangler versions deploy <new>@5% <current>@95% -y`.
//   3. Gate for 10 min (CANARY_GATE_SECONDS, 600):
//      - every 30s (CANARY_PROBE_INTERVAL_SECONDS), forced probes on the new version with
//        `Cloudflare-Workers-Version-Overrides: <script>="<new>"`: GET /health, GET /v1/plans,
//        a 1-token chat request on every model id /v1/plans lists, one 1-token
//        POST /anthropic/v1/messages request, and the Free-plan probe (ENG-982): GET /v1/plans
//        `freePlan.available` (staging fails on false; prod records ok with a capacity-full
//        detail while the weekly Free pool is full) plus one 1-token chat request on the Free
//        probe key (SMOKE_FREE_API_KEY; staging fails when it is missing, prod notes a warning
//        and skips only the chat part). /health is probed on the host that actually routes
//        it to the Worker (prod: the free.directionallylocal.com custom domain; api.dl.new only
//        routes /v1/* and /anthropic/*), derived from the wrangler config's routes;
//      - every 2 min (CANARY_TRAFFIC_INTERVAL_SECONDS), a Cloudflare GraphQL
//        workersInvocationsAdaptive query (scriptName + scriptVersion) comparing the new version
//        with the current one: exceptions (scriptThrewException / status=exception) and 5xx.
//   4. Fail if any forced probe fails twice in a row; or the new version has any exception while
//      the current has 0; or (once both versions have >= 200 requests in the window,
//      CANARY_MIN_REQUESTS) its exception rate or 5xx rate is higher than the current version's.
//      The request counts are logged either way. The traffic check fails closed: a split gate
//      fails when no GraphQL poll succeeded in the window, or when 2 polls in a row failed (a
//      token that cannot read analytics never promotes). Forced probes are tagged
//      `user-agent: dl-canary-probe`; the healthy probe requests sent to the new version are
//      subtracted from its request count before rates are compared.
//   5. Fail -> `wrangler versions deploy <current>@100% -y`, post to #product-eng (the Slack
//      webhook secret, mentioning Ash) with the version ids, the check that failed and the
//      numbers, and exit 1. Pass -> `<new>@100%`, run the existing smoke suite (smoke.mjs); a
//      smoke failure rolls back the same way. A failed upload also posts (nothing moved).
//      ENG-977: after promote to 100% (never during the 5% split, where the old version has no
//      handler for a brand-new route) the wrangler config's zone routes are diffed against the
//      zone's Workers routes via the Cloudflare API: missing patterns are created, routes removed
//      from the config or pointing at another script only warn, and it is a no-op when unchanged.
//      A route-sync failure rolls back like a smoke failure.
//   6. If the diff touches `migrations` in the wrangler config, or the commit carries a
//      `Deploy: full` trailer, or the dispatch input `full_deploy` is set (--migrations-changed)
//      a split cannot be used (Durable Objects code can't run two versions safely across a
//      migration or a new DO method): full deploy at 100% with `wrangler deploy` (uploads and
//      applies any pending DO migration in one step, ENG-1207), forced probes for 5 min
//      (CANARY_FULL_GATE_SECONDS, 300), same rollback (`versions deploy <old>@100%`). A
//      `--bootstrap` first deploy with no current deployment also takes this path.
//   7. A cancelled or timed-out job (SIGTERM/SIGINT) rolls back to `<current>@100%` and posts.
//      `--cleanup` is the workflow's last-resort step: it reads the live deployment status and,
//      for any state phase short of `done` where the live version is not the old id recorded in
//      `--state-file` (including a split, or the new version alone at 100% after an interrupted
//      full or promoted run), puts the old id back at 100%. An unreadable status fails (exit 1).
//   8. Durable Object version skew (ENG-958): services/free sets
//      `durable_objects.code_update_strategy: { mode: "immediate" }` so a deploy resets DO code
//      immediately instead of deferring up to 300s. The canary also runs a skew warm-up before the
//      gate (CANARY_SKEW_GRACE_SECONDS, 90; CANARY_WARMUP_INTERVAL_SECONDS, 10): forced probes
//      repeat until every probe passes or the grace window ends, and failures inside that window
//      are not counted. After a split promote it runs the same warm-up once before the smoke suite
//      so smoke does not race the DO reset.
//   9. ENG-1275: pending migrations and truthful rollbacks. Before moving traffic the canary
//      compares the target wrangler config's DO `migrations` with those of the LIVE deployment's
//      source code (versions API + `git show <sha>:services/free/wrangler.cloudflare.jsonc`; a
//      secret-change version resolves through the previous deployment). Any migration the live
//      code does not have makes the run FORWARD-FIX ONLY: it takes the full path and never
//      attempts `versions deploy <old>@100%` (Cloudflare refuses to deploy a version that predates
//      an applied migration). After EVERY rollback attempt (or skip) the live deployment is read
//      back and the Slack post states what is actually live: ROLLED BACK only when the previous
//      version is verified the only one at 100%, ROLLBACK FAILED with the live version otherwise,
//      and FORWARD-FIX ONLY when the rollback was not possible.
//
// Credentials (never printed):
//   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   wrangler + Workers analytics (GraphQL)
//   SMOKE_API_KEY | SMOKE_API_KEY_FILE            standard plan/tool key for the model probes
//   SMOKE_FAST_API_KEY | ..._FILE                 key on a Fast plan for the Fast model ids
//   SMOKE_FREE_API_KEY | ..._FILE                 key on the Free plan for the free-plan probe (ENG-982)
//   SMOKE_CLAUDE_KEY | ..._FILE                   optional; the /anthropic probe key (defaults to SMOKE_API_KEY)
//   PRODUCT_ENG_WEBHOOK_URL                       Slack incoming webhook for the #product-eng post
//   plus the SMOKE_* credentials smoke.mjs needs (passed through to it)

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Ash's Slack id in #product-eng. */
export const ASH_MENTION = "<@U0CM8BFKG85>";

/** User-Agent on every forced probe, so probe traffic is identifiable in Cloudflare analytics. */
export const PROBE_USER_AGENT = "dl-canary-probe";

/** User-Agent on the Directory DO drain/warm checks (ENG-1180). */
export const DO_CHECK_USER_AGENT = "dl-canary-do-check";

/** Both versions must have at least this many requests in the window before rates are compared. */
export const DEFAULT_MIN_REQUESTS = 200;

export const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export const TRAFFIC_QUERY = `query CanaryTraffic($account: String!, $script: String!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 1000, filter: { scriptName: $script, datetime_geq: $from, datetime_leq: $to }) {
        sum { requests errors }
        dimensions { scriptVersion status httpResponseStatus }
      }
    }
  }
}`;

const HERE = dirname(fileURLToPath(import.meta.url));
const SMOKE_SCRIPT = join(HERE, "smoke.mjs");

function present(value) {
  return typeof value === "string" && value.trim().length > 0;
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

function numberOption(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function boolOption(value) {
  if (typeof value === "boolean") return value;
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

/** The lowercased hostname of a URL (trailing dot stripped), or "" when it is not a URL. */
function hostOf(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

export function parseArgs(argv) {
  const args = {
    config: "services/free/wrangler.cloudflare.jsonc",
    apiBase: undefined,
    healthBase: undefined,
    siteUrl: undefined,
    migrationsChanged: false,
    gateSeconds: undefined,
    fullGateSeconds: undefined,
    probeIntervalSeconds: undefined,
    trafficIntervalSeconds: undefined,
    skewGraceSeconds: undefined,
    warmupIntervalSeconds: undefined,
    doDrainSeconds: undefined,
    doWarmSeconds: undefined,
    minRequests: undefined,
    skipSmoke: false,
    noSlack: false,
    cleanup: false,
    bootstrap: false,
    stateFile: undefined,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--migrations-changed") args.migrationsChanged = true;
    else if (arg.startsWith("--migrations-changed=")) args.migrationsChanged = boolOption(arg.slice("--migrations-changed=".length));
    else if (arg === "--skip-smoke") args.skipSmoke = true;
    else if (arg === "--no-slack") args.noSlack = true;
    else if (arg === "--bootstrap") args.bootstrap = true;
    else if (arg.startsWith("--bootstrap=")) args.bootstrap = boolOption(arg.slice("--bootstrap=".length));
    else if (arg === "--cleanup") args.cleanup = true;
    else if (arg.startsWith("--state-file=")) args.stateFile = arg.slice("--state-file=".length);
    else if (arg.startsWith("--config=")) args.config = arg.slice("--config=".length);
    else if (arg.startsWith("--api-base=")) args.apiBase = arg.slice("--api-base=".length);
    else if (arg.startsWith("--health-base=")) args.healthBase = arg.slice("--health-base=".length);
    else if (arg.startsWith("--site-url=")) args.siteUrl = arg.slice("--site-url=".length);
    else if (arg.startsWith("--gate-seconds=")) args.gateSeconds = arg.slice("--gate-seconds=".length);
    else if (arg.startsWith("--full-gate-seconds=")) args.fullGateSeconds = arg.slice("--full-gate-seconds=".length);
    else if (arg.startsWith("--probe-interval-seconds=")) args.probeIntervalSeconds = arg.slice("--probe-interval-seconds=".length);
    else if (arg.startsWith("--traffic-interval-seconds=")) args.trafficIntervalSeconds = arg.slice("--traffic-interval-seconds=".length);
    else if (arg.startsWith("--skew-grace-seconds=")) args.skewGraceSeconds = arg.slice("--skew-grace-seconds=".length);
    else if (arg.startsWith("--warmup-interval-seconds=")) args.warmupIntervalSeconds = arg.slice("--warmup-interval-seconds=".length);
    else if (arg.startsWith("--do-drain-seconds=")) args.doDrainSeconds = arg.slice("--do-drain-seconds=".length);
    else if (arg.startsWith("--do-warm-seconds=")) args.doWarmSeconds = arg.slice("--do-warm-seconds=".length);
    else if (arg.startsWith("--min-requests=")) args.minRequests = arg.slice("--min-requests=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** The API base the Worker answers on, derived from the wrangler routes. */
export function deriveApiBase(wranglerConfig) {
  const routes = Array.isArray(wranglerConfig?.routes) ? wranglerConfig.routes : [];
  for (const route of routes) {
    const pattern = String(route?.pattern ?? "");
    if (pattern.startsWith("api-staging.dl.new/")) return "https://api-staging.dl.new";
    if (pattern.startsWith("api.dl.new/")) return "https://api.dl.new";
  }
  return undefined;
}

/**
 * The base URL whose `/health` reaches the Worker, derived from the wrangler routes: a
 * `custom_domain` route (prod: free.directionallylocal.com, then admin.directionallylocal.com),
 * or a zone route whose path is `/health` or `/*` (staging: api-staging.dl.new/health).
 * api.dl.new does NOT route /health (it 301s to dl.new), so apiBase is not usable for it.
 */
export function deriveHealthBase(wranglerConfig) {
  const routes = Array.isArray(wranglerConfig?.routes) ? wranglerConfig.routes : [];
  const customHosts = [];
  for (const route of routes) {
    const pattern = String(route?.pattern ?? "").trim();
    if (!pattern) continue;
    if (route?.custom_domain) {
      const host = pattern.toLowerCase().replace(/\/.*$/, "");
      if (host) customHosts.push(host);
      continue;
    }
    const routeZone = typeof route?.zone_name === "string" ? route.zone_name.trim().toLowerCase() : "";
    const routePattern = pattern.toLowerCase();
    // ENG-1171: only dl.new's own API routes are health candidates in zone dl.new (staging's
    // api-staging.dl.new/health included). The Cloudflare for SaaS CNAME target fallback.dl.new/*
    // and a customer host dl-api.<their-domain>/* only carry proxied custom-hostname traffic:
    // they are not a health base for this Worker.
    if (routeZone === "dl.new" && !routePattern.startsWith("api.dl.new/") && !routePattern.startsWith("api-staging.dl.new/")) continue;
    const match = /^([^/]+)(\/.*)?$/.exec(pattern);
    if (!match) continue;
    const host = match[1].toLowerCase();
    const path = match[2] ?? "";
    if (host && (path === "/health" || path === "/*" || path === "/" || path === "")) return `https://${host}`;
  }
  if (customHosts.length > 0) {
    if (customHosts.includes("free.directionallylocal.com")) return "https://free.directionallylocal.com";
    if (customHosts.includes("admin.directionallylocal.com")) return "https://admin.directionallylocal.com";
    return `https://${customHosts[0]}`;
  }
  return undefined;
}

/**
 * ENG-977: the zone routes declared in a wrangler config (routes with zone_name or zone_id and
 * no custom_domain). Custom domains are not Workers zone routes (`/zones/<id>/workers/routes`).
 * Returns [{ pattern, zoneId, zoneName }].
 */
export function zoneRoutesFromConfig(wranglerConfig) {
  const routes = Array.isArray(wranglerConfig?.routes) ? wranglerConfig.routes : [];
  const out = [];
  for (const route of routes) {
    if (!route || typeof route !== "object" || route.custom_domain) continue;
    const pattern = typeof route.pattern === "string" ? route.pattern.trim() : "";
    if (!pattern) continue;
    const zoneId = typeof route.zone_id === "string" ? route.zone_id.trim() : "";
    const zoneName = typeof route.zone_name === "string" ? route.zone_name.trim() : "";
    if (!zoneId && !zoneName) continue;
    out.push({ pattern, zoneId, zoneName });
  }
  return out;
}

/**
 * ENG-977: diff one zone's configured route patterns against the zone's existing Workers routes
 * (`GET /zones/<id>/workers/routes`). Missing patterns are created; a pattern already assigned
 * to another script is a conflict (left untouched); routes assigned to this Worker that are no
 * longer in the config are reported as removed (warned, never deleted).
 */
export function planZoneRouteSync(configuredPatterns, existingRoutes, scriptName) {
  const configured = [];
  const seen = new Set();
  for (const value of Array.isArray(configuredPatterns) ? configuredPatterns : []) {
    const pattern = typeof value === "string" ? value.trim() : "";
    if (!pattern || seen.has(pattern)) continue;
    seen.add(pattern);
    configured.push(pattern);
  }
  const existing = [];
  for (const route of Array.isArray(existingRoutes) ? existingRoutes : []) {
    if (!route || typeof route !== "object") continue;
    const pattern = typeof route.pattern === "string" ? route.pattern.trim() : "";
    if (!pattern) continue;
    existing.push({ pattern, script: route.script == null ? "" : String(route.script) });
  }
  const existingByPattern = new Map();
  for (const route of existing) if (!existingByPattern.has(route.pattern)) existingByPattern.set(route.pattern, route);
  const configuredSet = new Set(configured);
  const create = [];
  const unchanged = [];
  const conflicts = [];
  for (const pattern of configured) {
    const match = existingByPattern.get(pattern);
    if (!match) create.push(pattern);
    else if (match.script === scriptName) unchanged.push(pattern);
    else conflicts.push({ pattern, script: match.script });
  }
  const removed = [];
  const ignored = [];
  const seenRemoved = new Set();
  for (const route of existing) {
    if (configuredSet.has(route.pattern)) continue;
    if (route.script === scriptName) {
      if (!seenRemoved.has(route.pattern)) {
        seenRemoved.add(route.pattern);
        removed.push(route.pattern);
      }
    } else if (!ignored.includes(route.pattern)) {
      ignored.push(route.pattern);
    }
  }
  return { create, unchanged, conflicts, removed, ignored };
}

function cloudflareApiError(label, response) {
  const detail = response?.body?.errors?.[0]?.message
    ? `: ${firstLine(response.body.errors[0].message, 160)}`
    : response?.text
      ? `: ${firstLine(response.text, 120)}`
      : "";
  return `${label} answered ${response?.status ?? 0}${detail}`;
}

async function resolveCloudflareZoneId(zoneName, { apiToken, fetchImpl }) {
  const url = `${CLOUDFLARE_API_BASE}/zones?name=${encodeURIComponent(zoneName)}&per_page=50`;
  const response = await fetchJson(fetchImpl, url, { headers: { authorization: `Bearer ${apiToken}`, accept: "application/json" } }, 20_000);
  if (response.error) throw new Error(`could not resolve Cloudflare zone ${zoneName}: ${firstLine(response.error)}`);
  if (response.status !== 200 || !response.body || response.body.success === false) {
    throw new Error(cloudflareApiError(`Cloudflare zone lookup for ${zoneName}`, response));
  }
  const result = Array.isArray(response.body.result) ? response.body.result : [];
  const zone = result.find((entry) => entry && typeof entry.id === "string" && entry.id);
  if (!zone) throw new Error(`Cloudflare zone ${zoneName} was not found`);
  if (zone.name && String(zone.name).toLowerCase() !== zoneName.toLowerCase()) {
    throw new Error(`Cloudflare zone lookup for ${zoneName} returned ${zone.name}`);
  }
  return zone.id;
}

async function listCloudflareWorkerRoutes(zoneId, { apiToken, fetchImpl }) {
  const routes = [];
  for (let page = 1; page <= 20; page += 1) {
    const url = `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/workers/routes?per_page=100&page=${page}`;
    const response = await fetchJson(fetchImpl, url, { headers: { authorization: `Bearer ${apiToken}`, accept: "application/json" } }, 20_000);
    if (response.error) throw new Error(`could not list Workers routes for zone ${zoneId}: ${firstLine(response.error)}`);
    if (response.status !== 200 || !response.body || response.body.success === false || !Array.isArray(response.body.result)) {
      throw new Error(cloudflareApiError(`Cloudflare Workers routes list for zone ${zoneId}`, response));
    }
    for (const route of response.body.result) {
      if (!route || typeof route !== "object") continue;
      const pattern = typeof route.pattern === "string" ? route.pattern.trim() : "";
      if (!pattern) continue;
      routes.push({ pattern, script: route.script == null ? "" : String(route.script) });
    }
    const totalPages = Number(response.body.result_info?.total_pages ?? 1);
    if (!Number.isFinite(totalPages) || totalPages <= page) break;
  }
  return routes;
}

async function createCloudflareWorkerRoute(zoneId, pattern, scriptName, { apiToken, fetchImpl }) {
  const url = `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/workers/routes`;
  const response = await fetchJson(
    fetchImpl,
    url,
    {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ pattern, script: scriptName }),
    },
    20_000,
  );
  if (response.error) throw new Error(`could not create Workers route ${pattern}: ${firstLine(response.error)}`);
  if (response.status !== 200 || !response.body || response.body.success === false) {
    throw new Error(cloudflareApiError(`Cloudflare Workers route create for ${pattern}`, response));
  }
  return response.body.result ?? null;
}

/**
 * ENG-977: create the wrangler config's missing zone routes in their Cloudflare zones after the
 * new version is at 100%. Idempotent (a no-op when routes are unchanged) and never deletes or
 * modifies an existing route: conflicts and routes removed from the config only produce warnings.
 * Never throws; returns { ok, created, unchanged, conflicts, removed, warnings, error? }.
 */
export async function syncWorkerRoutes({ config, fetchImpl = fetch, log = () => {} }) {
  const result = { ok: true, created: [], unchanged: [], conflicts: [], removed: [], warnings: [] };
  const configured = zoneRoutesFromConfig(config?.wranglerConfig);
  if (configured.length === 0) {
    log("canary: no zone routes in the wrangler config; route sync skipped");
    return result;
  }
  const apiToken = String(config?.apiToken ?? "").trim();
  if (!apiToken) return { ...result, ok: false, error: "CLOUDFLARE_API_TOKEN is not set; cannot sync Workers routes" };
  const scriptName = String(config?.scriptName ?? "").trim();
  if (!scriptName) return { ...result, ok: false, error: "the wrangler config has no Worker name; cannot sync Workers routes" };

  const groups = new Map();
  for (const route of configured) {
    const key = route.zoneId ? `id:${route.zoneId}` : `name:${route.zoneName}`;
    const group = groups.get(key) ?? { zoneId: route.zoneId, zoneName: route.zoneName, patterns: [] };
    if (!group.patterns.includes(route.pattern)) group.patterns.push(route.pattern);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    let zoneId = group.zoneId;
    try {
      if (!zoneId) zoneId = await resolveCloudflareZoneId(group.zoneName, { apiToken, fetchImpl });
      const existing = await listCloudflareWorkerRoutes(zoneId, { apiToken, fetchImpl });
      const plan = planZoneRouteSync(group.patterns, existing, scriptName);
      for (const conflict of plan.conflicts) {
        const warning = `route ${conflict.pattern} exists for script ${conflict.script || "(none)"}, not ${scriptName}`;
        result.warnings.push(warning);
        log(`canary: WARNING: Workers route ${conflict.pattern} exists for script ${conflict.script || "(none)"}, not ${scriptName}; leaving it untouched`);
      }
      for (const pattern of plan.removed) {
        const warning = `route ${pattern} is assigned to ${scriptName} but is no longer in the wrangler config`;
        result.warnings.push(warning);
        log(`canary: WARNING: Workers route ${pattern} is assigned to ${scriptName} but is no longer in the wrangler config; not deleting it`);
      }
      result.unchanged.push(...plan.unchanged);
      result.conflicts.push(...plan.conflicts);
      result.removed.push(...plan.removed);
      let createdInZone = 0;
      for (const pattern of plan.create) {
        await createCloudflareWorkerRoute(zoneId, pattern, scriptName, { apiToken, fetchImpl });
        result.created.push(pattern);
        createdInZone += 1;
        log(`canary: created Workers route ${pattern} -> ${scriptName} (zone ${zoneId})`);
      }
      log(`canary: Workers routes in sync for zone ${zoneId}: ${plan.unchanged.length} unchanged, ${createdInZone} created, ${plan.removed.length} removed, ${plan.conflicts.length} conflicts`);
    } catch (error) {
      const message = firstLine(error?.message || String(error), 300);
      log(`canary: route sync failed for zone ${group.zoneName || group.zoneId}: ${message}`);
      return { ...result, ok: false, error: message };
    }
  }
  return result;
}

/** The canary configuration from env + argv (reads the wrangler config for name/routes). */
export function readConfig(env = process.env, args = parseArgs([])) {
  const wranglerConfig = JSON.parse(readFileSync(args.config, "utf8"));
  if (!wranglerConfig || typeof wranglerConfig !== "object") throw new Error(`${args.config} is not a JSON object`);
  const scriptName = wranglerConfig.name;
  if (!present(scriptName)) throw new Error(`${args.config} has no name`);
  const apiBase = args.apiBase || env.CANARY_API_BASE || deriveApiBase(wranglerConfig) || "https://api.dl.new";
  const healthBase = args.healthBase || env.CANARY_HEALTH_BASE || deriveHealthBase(wranglerConfig) || apiBase;
  const staging = /-staging$/.test(scriptName) || hostOf(apiBase).includes("staging");
  const siteUrl = args.siteUrl || env.CANARY_SITE_URL || (staging ? "https://staging.dl.new" : "https://dl.new");
  const apiKey = credential(env, "SMOKE_API_KEY");
  const claudeKey = credential(env, "SMOKE_CLAUDE_KEY") || apiKey;
  const migrationsChanged = args.migrationsChanged || boolOption(env.CANARY_MIGRATIONS_CHANGED);
  return {
    config: args.config,
    scriptName,
    wranglerConfig,
    staging,
    environment: staging ? "staging" : "prod",
    apiBase,
    healthBase,
    siteUrl,
    migrationsChanged,
    wrangler: present(env.WRANGLER) ? String(env.WRANGLER).trim() : "wrangler@4.156.2",
    gateSeconds: numberOption(args.gateSeconds ?? env.CANARY_GATE_SECONDS, 600),
    fullGateSeconds: numberOption(args.fullGateSeconds ?? env.CANARY_FULL_GATE_SECONDS, 300),
    probeIntervalSeconds: numberOption(args.probeIntervalSeconds ?? env.CANARY_PROBE_INTERVAL_SECONDS, 30),
    trafficIntervalSeconds: numberOption(args.trafficIntervalSeconds ?? env.CANARY_TRAFFIC_INTERVAL_SECONDS, 120),
    skewGraceSeconds: numberOption(args.skewGraceSeconds ?? env.CANARY_SKEW_GRACE_SECONDS, 90),
    warmupIntervalSeconds: numberOption(args.warmupIntervalSeconds ?? env.CANARY_WARMUP_INTERVAL_SECONDS, 10),
    doDrainSeconds: numberOption(args.doDrainSeconds ?? env.CANARY_DO_DRAIN_SECONDS, 20),
    doWarmSeconds: numberOption(args.doWarmSeconds ?? env.CANARY_DO_WARM_SECONDS, 60),
    doCheckIntervalMs: numberOption(env.CANARY_DO_CHECK_INTERVAL_MS, 1000),
    doDrainMaxLatencyMs: numberOption(env.CANARY_DO_DRAIN_MAX_LATENCY_MS, 1000),
    minRequests: numberOption(args.minRequests ?? env.CANARY_MIN_REQUESTS, DEFAULT_MIN_REQUESTS),
    probeTimeoutMs: numberOption(env.CANARY_PROBE_TIMEOUT_MS, 30_000),
    // ENG-1182: wait for the status probes to be fresh before the post-promote smoke. A promoted
    // version can add a status target (or restart its probe) that the 5-minute status cron has
    // not written yet; without the wait the prod smoke fails on "no probes recorded" and the
    // deploy rolls back. Matches the staging smoke job's --wait-probes=420.
    smokeWaitProbesSeconds: numberOption(args.smokeWaitProbesSeconds ?? env.CANARY_SMOKE_WAIT_PROBES_SECONDS, 420),
    skipSmoke: args.skipSmoke || boolOption(env.CANARY_SKIP_SMOKE),
    noSlack: args.noSlack || boolOption(env.CANARY_NO_SLACK),
    cleanup: Boolean(args.cleanup),
    bootstrap: Boolean(args.bootstrap) || boolOption(env.CANARY_BOOTSTRAP),
    stateFile: args.stateFile || String(env.CANARY_STATE_FILE ?? "").trim(),
    accountId: String(env.CLOUDFLARE_ACCOUNT_ID ?? "").trim(),
    apiToken: String(env.CLOUDFLARE_API_TOKEN ?? "").trim(),
    apiKey,
    fastApiKey: credential(env, "SMOKE_FAST_API_KEY"),
    freeApiKey: credential(env, "SMOKE_FREE_API_KEY"),
    claudeKey,
    slackWebhook: String(env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL ?? "").trim(),
    githubToken: String(env.GITHUB_TOKEN ?? "").trim(),
    githubRepository: String(env.GITHUB_REPOSITORY ?? "").trim(),
    githubApiUrl: String(env.GITHUB_API_URL || "https://api.github.com").trim().replace(/\/+$/, ""),
  };
}

/** The header that forces a request onto one Worker version. */
export function versionOverrideHeader(scriptName, versionId) {
  return { "Cloudflare-Workers-Version-Overrides": `${scriptName}="${versionId}"` };
}

/** Every model id /v1/plans lists, with the key kind its probe needs (standard wins if listed in both). */
export function modelProbesFromPlans(body) {
  const probes = [];
  const seen = new Map();
  const add = (model, keyKind) => {
    if (!present(model)) return;
    const existing = seen.get(model);
    if (existing) {
      if (keyKind === "standard") existing.keyKind = "standard";
      return;
    }
    const entry = { model, keyKind };
    seen.set(model, entry);
    probes.push(entry);
  };
  for (const plan of Array.isArray(body?.plans) ? body.plans : []) {
    for (const entry of Array.isArray(plan?.models) ? plan.models : []) add(entry?.model, "standard");
  }
  for (const plan of Array.isArray(body?.fastPlans) ? body.fastPlans : []) {
    for (const entry of Array.isArray(plan?.models) ? plan.models : []) add(entry?.model, "fast");
  }
  return probes;
}

/** Every version in a `wrangler deployments status --json` answer: [{ versionId, percentage }]. */
export function parseDeploymentVersions(json) {
  const out = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (Array.isArray(node.versions)) {
      for (const v of node.versions) {
        const id = v?.version_id ?? v?.versionId ?? v?.id;
        if (typeof id === "string" && id) out.push({ versionId: id, percentage: Number.isFinite(Number(v?.percentage)) ? Number(v.percentage) : 0 });
      }
    }
    for (const key of ["deployments", "deployment", "result"]) visit(node[key], depth + 1);
  };
  visit(json, 0);
  return out;
}

/** The current version id from `wrangler deployments status --json` (null when there is none). */
export function parseDeploymentStatus(json) {
  const candidates = parseDeploymentVersions(json);
  if (candidates.length === 0) {
    const single = json?.version_id ?? json?.versionId ?? json?.id;
    if (typeof single === "string" && single) return { versionId: single, percentage: 100 };
    return null;
  }
  let best = candidates[0];
  for (const candidate of candidates) if (candidate.percentage > best.percentage) best = candidate;
  return best;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The new version id from `wrangler versions upload` output. */
export function parseUploadedVersionId(output) {
  const text = String(output ?? "");
  const labelled = new RegExp(`Version ID:\\s*(${UUID})`, "i").exec(text);
  if (labelled) return labelled[1];
  const loose = new RegExp(`version[^\\n]*?(${UUID})`, "i").exec(text);
  return loose ? loose[1] : null;
}

/** Version entries from `wrangler versions list --json`. */
export function parseVersionList(json) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.versions) ? json.versions : [];
  const entries = [];
  for (const v of list) {
    const id = v?.id ?? v?.version_id ?? v?.versionId;
    if (typeof id !== "string" || !id) continue;
    entries.push({
      id,
      createdOn: String(v?.metadata?.created_on ?? v?.created_on ?? v?.createdOn ?? ""),
      message: String(v?.annotations?.["workers/message"] ?? ""),
      triggeredBy: String(v?.annotations?.["workers/triggered_by"] ?? ""),
    });
  }
  return entries;
}

/** Wrangler's source label for a deployment/version (getVersionSource/formatSource/formatTrigger). */
export function deploymentSourceLabel(input) {
  const node = input && typeof input === "object" ? input : {};
  const annotations = node.annotations && typeof node.annotations === "object" ? node.annotations : {};
  const triggeredBy = present(node.triggeredBy) ? node.triggeredBy : present(annotations["workers/triggered_by"]) ? annotations["workers/triggered_by"] : "";
  if (present(triggeredBy)) {
    if (triggeredBy === "upload") return "Upload";
    if (triggeredBy === "secret") return "Secret Change";
    if (triggeredBy === "rollback") return "Rollback";
    if (triggeredBy === "promotion") return "Promotion";
    return `Unknown (${triggeredBy})`;
  }
  const source = present(node.source) ? node.source : "";
  if (present(source)) {
    if (source === "api") return "API";
    if (source === "dash") return "Dashboard";
    if (source === "wrangler") return "Wrangler";
    if (source === "terraform") return "Terraform";
    return `Other (${source})`;
  }
  return "Unknown";
}

/** Provenance fields from a `wrangler deployments status --json` answer. */
export function parseDeploymentProvenance(json) {
  const node = json && typeof json === "object" && !Array.isArray(json) ? json : {};
  const annotations = node.annotations && typeof node.annotations === "object" ? node.annotations : {};
  const status = parseDeploymentStatus(json);
  return {
    deploymentId: typeof node.id === "string" ? node.id : "",
    source: typeof node.source === "string" ? node.source : "",
    triggeredBy: typeof annotations["workers/triggered_by"] === "string" ? annotations["workers/triggered_by"] : "",
    message: typeof annotations["workers/message"] === "string" ? annotations["workers/message"] : "",
    createdOn: typeof node.created_on === "string" ? node.created_on : "",
    versionId: status?.versionId ?? null,
  };
}

/**
 * Build the `wrangler versions upload --message` string. New messages carry the workflow run id
 * and attempt so provenance can look up the exact run and job execution window; legacy messages
 * stay `canary <sha> <iso>`. Total length is kept within 100 characters.
 */
export function buildCanaryUploadMessage({ sha, runId, runAttempt, now } = {}) {
  const iso = new Date(now).toISOString();
  const shaText = String(sha ?? "");
  const runIdText = runId === undefined || runId === null ? "" : String(runId).trim();
  const attemptText = runAttempt === undefined || runAttempt === null ? "" : String(runAttempt).trim();
  const runPart = runIdText ? ` run=${runIdText}${attemptText ? ` attempt=${attemptText}` : ""}` : "";
  const tail = `${runPart} ${iso}`;
  let message = `canary ${shaText}${tail}`;
  if (message.length > 100) {
    const maxSha = Math.max(0, 100 - "canary ".length - tail.length);
    message = `canary ${shaText.slice(0, maxSha)}${tail}`;
    if (message.length > 100) message = message.slice(0, 100);
  }
  return message;
}

/**
 * Resolve the checked-out source sha for the canary upload message. Never falls back to
 * GITHUB_SHA for workflow_run events: there GITHUB_SHA is the workflow metadata sha (the
 * default-branch tip), not the ref actions/checkout checked out.
 */
export function resolveCanarySourceSha(deps, env) {
  const d = deps && typeof deps === "object" ? deps : {};
  const e = env && typeof env === "object" ? env : {};
  if (present(d.sha)) return String(d.sha).trim();
  if (present(e.CANARY_SOURCE_SHA)) return String(e.CANARY_SOURCE_SHA).trim();
  if (e.GITHUB_EVENT_NAME === "workflow_run") {
    if (!present(e.GITHUB_EVENT_PATH)) return "";
    try {
      const event = JSON.parse(readFileSync(e.GITHUB_EVENT_PATH, "utf8"));
      const headSha = event?.workflow_run?.head_sha;
      return present(headSha) ? String(headSha).trim() : "";
    } catch {
      return "";
    }
  }
  return present(e.GITHUB_SHA) ? String(e.GITHUB_SHA).trim() : "";
}

/** Parse a canary upload message into { sha, runId, runAttempt }, or null. */
export function parseCanaryUploadProvenance(message) {
  if (typeof message !== "string") return null;
  const trimmed = message.trim();
  const match = /^canary\s+([0-9a-f]{7,40})(?:\s|$)/.exec(trimmed);
  if (!match) return null;
  const rest = trimmed.slice(match[0].length);
  const runMatch = /(?:^|\s)run=(\d+)(?=\s|$)/.exec(rest);
  const attemptMatch = /(?:^|\s)attempt=(\d+)(?=\s|$)/.exec(rest);
  return {
    sha: match[1],
    runId: runMatch ? runMatch[1] : null,
    runAttempt: attemptMatch ? Number(attemptMatch[1]) : null,
  };
}

/** The sha from a canary upload message (`canary <sha> ...`), or null. */
export function parseCanaryUploadMessage(message) {
  return parseCanaryUploadProvenance(message)?.sha ?? null;
}

// ---------------------------------------------------------------------------------------------
// ENG-1275: pending Durable Object migrations and truthful rollbacks.
//
// A deploy that applies a new Durable Object migration (`migrations` entries added in the target
// wrangler config) cannot be rolled back: once `wrangler deploy` has applied the migration,
// Cloudflare refuses `versions deploy <previous>@100%` with "Invalid deployment: The version ...
// cannot be deployed because it has a resour[ce] ...". On 1 Jan 2027 (run 53100088610, migration
// v6 FraudLevelObject) the smoke failed, the rollback was refused, and the canary still posted
// ROLLED BACK. So before deploying, the canary compares the target config's migrations with the
// migrations in the wrangler config at the LIVE deployment's source sha (read from the Cloudflare
// versions API; a secret change copies the previous deployment's code). Any pending migration
// marks the run forward-fix only: no rollback is attempted. After every rollback (attempted or
// skipped) the live deployment is read back and the Slack post states what is actually live.
// ---------------------------------------------------------------------------------------------

/** The committed wrangler config read at a version's source sha (staging's derived config has the same migrations). */
export const WRANGLER_CONFIG_COMMITTED_PATH = "services/free/wrangler.cloudflare.jsonc";

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

/** Migration entries in `targetMigrations` that `liveMigrations` does not already contain. */
export function pendingMigrations(liveMigrations, targetMigrations) {
  const live = Array.isArray(liveMigrations) ? liveMigrations : [];
  const target = Array.isArray(targetMigrations) ? targetMigrations : [];
  const liveKeys = new Set(live.map((entry) => canonicalJson(entry)));
  return target.filter((entry) => !liveKeys.has(canonicalJson(entry)));
}

async function cloudflareApiGet(config, path, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${CLOUDFLARE_API_BASE}${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.apiToken}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return { ok: false, error: `Cloudflare API request failed: ${firstLine(error?.message || String(error), 120)}` };
  }
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!response.ok || !body || body.success === false) {
    const message = body?.errors?.[0]?.message ? firstLine(body.errors[0].message, 140) : firstLine(text, 120);
    return { ok: false, error: `Cloudflare API ${response.status}${message ? `: ${message}` : ""}` };
  }
  return { ok: true, body };
}

const SCRIPT_PATH = (config) => `/accounts/${encodeURIComponent(config.accountId)}/workers/scripts/${encodeURIComponent(config.scriptName)}`;

async function versionAnnotations(config, versionId, fetchImpl) {
  const detail = await cloudflareApiGet(config, `${SCRIPT_PATH(config)}/versions/${encodeURIComponent(versionId)}`, fetchImpl);
  if (!detail.ok) return { ok: false, error: detail.error };
  const annotations = detail.body?.result?.annotations && typeof detail.body.result.annotations === "object" ? detail.body.result.annotations : {};
  const message = typeof annotations["workers/message"] === "string" ? annotations["workers/message"] : "";
  const triggeredBy = typeof annotations["workers/triggered_by"] === "string" ? annotations["workers/triggered_by"] : "";
  return { ok: true, sha: parseCanaryUploadMessage(message), triggeredBy, message };
}

/**
 * The source sha of the code the live version runs. Normally the version message carries it
 * (`canary <sha> ...`). A secret change (`wrangler secret put`) uploads a new version with the
 * SAME code and no message, so walk the deployment history back and take the version that
 * carried the previous deployment's traffic (highest percentage).
 */
async function liveCodeVersion(config, currentVersionId, fetchImpl) {
  const direct = await versionAnnotations(config, currentVersionId, fetchImpl);
  if (!direct.ok) return { ok: false, error: direct.error };
  if (direct.sha) return { ok: true, sha: direct.sha, versionId: currentVersionId };
  const list = await cloudflareApiGet(config, `${SCRIPT_PATH(config)}/deployments?per_page=10`, fetchImpl);
  if (!list.ok) {
    return { ok: false, error: `version ${currentVersionId} has no source sha (${direct.triggeredBy || "no trigger"}) and reading the deployments failed: ${list.error}` };
  }
  const deployments = Array.isArray(list.body?.result?.deployments) ? list.body.result.deployments : [];
  const currentIndex = deployments.findIndex((entry) => Array.isArray(entry?.versions) && entry.versions.some((v) => v?.version_id === currentVersionId));
  if (currentIndex < 0) return { ok: false, error: `version ${currentVersionId} has no source sha and is not among the newest deployments` };
  for (let i = currentIndex + 1; i < deployments.length && i <= currentIndex + 5; i++) {
    const versions = Array.isArray(deployments[i]?.versions) ? deployments[i].versions : [];
    const top = [...versions].sort((a, b) => Number(b?.percentage ?? 0) - Number(a?.percentage ?? 0))[0];
    if (!top?.version_id) continue;
    const older = await versionAnnotations(config, top.version_id, fetchImpl);
    if (older.ok && older.sha) return { ok: true, sha: older.sha, versionId: top.version_id, via: `the deployment before ${currentVersionId} (${top.version_id})` };
  }
  return { ok: false, error: `version ${currentVersionId} has no source sha and no earlier deployed version carries one` };
}

function defaultGitShow(rev, path, deps) {
  try {
    const result = spawnSync("git", ["show", `${rev}:${path}`], { cwd: deps.cwd ?? process.cwd(), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    if (result.status !== 0 || typeof result.stdout !== "string" || !result.stdout.trim()) return null;
    return result.stdout;
  } catch {
    return null;
  }
}

/**
 * ENG-1275: does this deploy apply a Durable Object migration the live deployment's code does
 * not have? Returns { known, blocked, tags, liveCodeSha, ... }. Never throws: when unknown it
 * returns known:false, blocked:false (a normal rollback is still attempted and then verified by
 * reading the live deployment back).
 */
export async function resolvePendingMigrations({ config, currentVersionId, deps = {}, log = () => {} } = {}) {
  if (!present(currentVersionId)) return { known: false, blocked: false, tags: [], reason: "no current deployment" };
  if (!present(config.accountId) || !present(config.apiToken)) {
    return { known: false, blocked: false, tags: [], reason: "CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN not set" };
  }
  let wranglerConfig = config.wranglerConfig;
  try {
    if (!wranglerConfig && present(config.config)) wranglerConfig = JSON.parse(readFileSync(config.config, "utf8"));
  } catch (error) {
    return { known: false, blocked: false, tags: [], reason: `could not read ${config.config}: ${firstLine(error?.message || String(error), 120)}` };
  }
  const effective = { ...config, scriptName: config.scriptName ?? wranglerConfig?.name };
  if (!present(effective.scriptName)) return { known: false, blocked: false, tags: [], reason: "no Worker name in the wrangler config" };
  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const live = await liveCodeVersion(effective, currentVersionId, fetchImpl);
    if (!live.ok) return { known: false, blocked: false, tags: [], reason: live.error };
    const gitShow = typeof deps.gitShow === "function" ? deps.gitShow : (rev, path) => defaultGitShow(rev, path, deps);
    let raw = null;
    try {
      raw = gitShow(live.sha, WRANGLER_CONFIG_COMMITTED_PATH);
    } catch {
      raw = null;
    }
    if (typeof raw !== "string" || !raw.trim()) {
      return { known: false, blocked: false, tags: [], liveCodeSha: live.sha, reason: `the wrangler config at live source sha ${live.sha} is not in the local git history (checkout needs full history)` };
    }
    let liveConfig;
    try {
      liveConfig = JSON.parse(raw);
    } catch {
      return { known: false, blocked: false, tags: [], liveCodeSha: live.sha, reason: `the wrangler config at live source sha ${live.sha} is not valid JSON` };
    }
    const liveMigrations = Array.isArray(liveConfig?.migrations) ? liveConfig.migrations : [];
    const targetMigrations = Array.isArray(wranglerConfig?.migrations) ? wranglerConfig.migrations : [];
    const pending = pendingMigrations(liveMigrations, targetMigrations);
    const tags = pending.map((entry) => (entry && typeof entry.tag === "string" && entry.tag ? entry.tag : "(untagged)"));
    log(
      `canary: migrations: live version ${currentVersionId} (source ${live.sha}${live.via ? `, via ${live.via}` : ""}) has ${liveMigrations.length} migration(s); target has ${targetMigrations.length}${pending.length > 0 ? `; NEW pending: ${tags.join(", ")}` : "; none pending"}`,
    );
    return {
      known: true,
      blocked: pending.length > 0,
      tags,
      liveCodeSha: live.sha,
      liveVersionId: currentVersionId,
      liveMigrationCount: liveMigrations.length,
      targetMigrationCount: targetMigrations.length,
    };
  } catch (error) {
    return { known: false, blocked: false, tags: [], reason: firstLine(error?.message || String(error), 200) };
  }
}

/**
 * True when a deploy-free.yml run's head_sha matches and its execution window covers createdOn.
 * The window starts at run_started_at, not created_at: created_at includes queue time, so a later
 * queued run must not match an earlier deployment.
 */
export function matchesDeployFreeRun(run, sha, createdOn) {
  if (!run || typeof run !== "object") return false;
  if (!present(sha) || !present(run.head_sha)) return false;
  if (String(run.head_sha).toLowerCase() !== String(sha).toLowerCase()) return false;
  if (!present(run.run_started_at)) return false;
  const created = Date.parse(String(createdOn ?? ""));
  const start = Date.parse(String(run.run_started_at ?? ""));
  const end = Date.parse(String(run.updated_at ?? ""));
  if (!Number.isFinite(created) || !Number.isFinite(start) || !Number.isFinite(end)) return false;
  return created >= start && created <= end;
}

/**
 * True when a deploy-free.yml job's execution window covers createdOn. A null completed_at means
 * the job is still running (no upper bound). When runAttempt is given the job's run_attempt must
 * match it.
 */
export function matchesDeployFreeJob(job, createdOn, runAttempt = null) {
  if (!job || typeof job !== "object") return false;
  if (runAttempt !== null && runAttempt !== undefined) {
    if (Number(job.run_attempt) !== Number(runAttempt)) return false;
  }
  if (!present(job.started_at)) return false;
  const created = Date.parse(String(createdOn ?? ""));
  const start = Date.parse(String(job.started_at ?? ""));
  if (!Number.isFinite(created) || !Number.isFinite(start)) return false;
  let end = Infinity;
  if (job.completed_at !== null && job.completed_at !== undefined) {
    end = Date.parse(String(job.completed_at));
    if (!Number.isFinite(end)) return false;
  }
  return created >= start && created <= end;
}

/** The newest version in the list that is not `excludeId` (the upload fallback). */
export function pickNewVersionId(entries, excludeId) {
  const candidates = entries.filter((entry) => entry.id !== excludeId);
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => b.createdOn.localeCompare(a.createdOn));
  return sorted[0].id;
}

/** The rollback command printed at the top of the log. */
export function rollbackCommand(config, currentVersionId) {
  return `npx --yes ${config.wrangler} versions deploy ${currentVersionId}@100% -y -c ${config.config}`;
}

/** True when a Cloudflare Workers analytics status means the script threw. */
export function isExceptionStatus(status) {
  return typeof status === "string" && /exception/i.test(status);
}

/**
 * ENG-959: right after `wrangler versions upload`, the split `wrangler versions deploy` can fail
 * with Cloudflare API error 100146 ("The requested Worker version could not be found") while the
 * new version is still propagating. True only for that transient error.
 */
export function isTransientVersionNotFound(error) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : error?.message;
  if (typeof message !== "string") return false;
  return message.includes("100146") || /worker version could not be found/i.test(message);
}

/**
 * Sum `workersInvocationsAdaptive` rows per scriptVersion: requests, exceptions and 5xx.
 * Returns an object keyed by version id (every id in `versionIds` is present, zero-filled).
 */
export function summarizeTraffic(rows, versionIds = []) {
  const out = {};
  for (const id of versionIds) if (present(id)) out[id] = { requests: 0, exceptions: 0, serverErrors: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = row?.dimensions?.scriptVersion;
    if (!present(id)) continue;
    if (!out[id]) out[id] = { requests: 0, exceptions: 0, serverErrors: 0 };
    const requests = Number(row?.sum?.requests ?? 0);
    const status = row?.dimensions?.status;
    const httpStatus = Number(row?.dimensions?.httpResponseStatus ?? 0);
    if (!Number.isFinite(requests) || requests <= 0) continue;
    out[id].requests += requests;
    if (isExceptionStatus(status)) out[id].exceptions += requests;
    // 5xx: the HTTP status Cloudflare logged, or its own "serverError" status when no code was recorded.
    if ((httpStatus >= 500 && httpStatus <= 599) || status === "serverError") out[id].serverErrors += requests;
  }
  return out;
}

function normalizeTraffic(value) {
  const requests = Number(value?.requests ?? 0);
  const exceptions = Number(value?.exceptions ?? 0);
  const serverErrors = Number(value?.serverErrors ?? 0);
  return {
    requests: Number.isFinite(requests) && requests > 0 ? requests : 0,
    exceptions: Number.isFinite(exceptions) && exceptions > 0 ? exceptions : 0,
    serverErrors: Number.isFinite(serverErrors) && serverErrors > 0 ? serverErrors : 0,
  };
}

function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

function pct(value) {
  return `${(value * 100).toFixed(2)}%`;
}

function trafficLine(newTraffic, currentTraffic) {
  const n = normalizeTraffic(newTraffic);
  const c = normalizeTraffic(currentTraffic);
  return `traffic: new ${n.requests} req, ${n.exceptions} exceptions, ${n.serverErrors} 5xx; current ${c.requests} req, ${c.exceptions} exceptions, ${c.serverErrors} 5xx`;
}

function countsLine(info) {
  const base = trafficLine(info.newTraffic, info.currentTraffic);
  const probeOk = Math.max(0, Number(info.probeRequestsOk) || 0);
  return probeOk > 0 ? `${base} (new includes ${probeOk} healthy canary probe requests, excluded from the rate comparison)` : base;
}

/**
 * The canary decision function.
 *
 * Input:
 *   probes: [{ name, consecutiveFailures, lastDetail? }]   per-probe consecutive failure counts
 *   newTraffic / currentTraffic: { requests, exceptions, serverErrors }   in the gate window
 *   minRequests: both versions need at least this many requests before rates are compared
 *   compareTraffic: false for a full deploy (no split, nothing to compare against)
 *   trafficChecks: { polls, failures, consecutiveFailures, lastError? }   GraphQL poll outcomes
 *   probeRequestsOk: healthy forced-probe requests sent to the new version (excluded from its
 *                    request count before rates are compared; failures stay in the numerator)
 *   final: true at the end of the gate window (enables the "no poll succeeded" rule)
 * Output: { ok, failures: [{ check, detail }], notes: [string] }
 *
 * Rules:
 *   - any forced probe failing twice in a row -> fail
 *   - split gate, traffic check fails closed: 2 GraphQL polls in a row failed -> fail; at the end
 *     of the window, no poll ran or no poll succeeded -> fail
 *   - new version has any exception while current has 0 -> fail (any sample size)
 *   - once both versions have >= minRequests requests (new version's healthy probes excluded):
 *     new exception rate > current -> fail; new 5xx rate > current -> fail
 *   - the counts are always reported in notes, even when the rate comparison is skipped
 */
export function evaluateGate({
  probes = [],
  newTraffic,
  currentTraffic,
  minRequests = DEFAULT_MIN_REQUESTS,
  compareTraffic = true,
  trafficChecks,
  probeRequestsOk = 0,
  final = true,
} = {}) {
  const failures = [];
  const notes = [];
  const rawNew = normalizeTraffic(newTraffic);
  const c = normalizeTraffic(currentTraffic);
  const probeOk = Math.max(0, Number(probeRequestsOk) || 0);
  const n = { ...rawNew, requests: Math.max(0, rawNew.requests - probeOk) };

  for (const probe of Array.isArray(probes) ? probes : []) {
    const consecutive = Number(probe?.consecutiveFailures ?? 0);
    if (consecutive >= 2) {
      const last = probe?.lastDetail ? ` (last: ${probe.lastDetail})` : "";
      failures.push({ check: `probe:${probe.name}`, detail: `${probe.name} failed ${consecutive} times in a row${last}` });
    }
  }

  notes.push(`${trafficLine(n, c)}${probeOk > 0 ? ` (new raw ${rawNew.requests} req incl. ${probeOk} healthy canary probe requests excluded)` : ""}`);

  if (!compareTraffic) {
    notes.push("traffic comparison skipped (no split: full deploy)");
    return { ok: failures.length === 0, failures, notes };
  }

  const checks = trafficChecks && typeof trafficChecks === "object" ? trafficChecks : null;
  const polls = Math.max(0, Number(checks?.polls ?? 0));
  const pollFailures = Math.max(0, Number(checks?.failures ?? 0));
  const consecutivePollFailures = Math.max(0, Number(checks?.consecutiveFailures ?? 0));
  const lastError = checks?.lastError ? ` (last: ${checks.lastError})` : "";
  if (consecutivePollFailures >= 2) {
    failures.push({ check: "traffic-check", detail: `${consecutivePollFailures} traffic checks in a row failed${lastError}` });
  } else if (final && polls === 0) {
    failures.push({ check: "traffic-check", detail: `no traffic check ran in the gate window${lastError}` });
  } else if (final && pollFailures >= polls) {
    failures.push({ check: "traffic-check", detail: `no traffic check succeeded (${pollFailures}/${polls} polls failed)${lastError}` });
  }

  if (n.exceptions > 0 && c.exceptions === 0) {
    failures.push({ check: "exceptions", detail: `new version has ${n.exceptions} exception(s) while current has 0` });
  }

  if (n.requests >= minRequests && c.requests >= minRequests) {
    const newExcRate = rate(n.exceptions, n.requests);
    const curExcRate = rate(c.exceptions, c.requests);
    if (newExcRate > curExcRate) {
      failures.push({
        check: "exception-rate",
        detail: `exception rate ${pct(newExcRate)} (${n.exceptions}/${n.requests}) is higher than current ${pct(curExcRate)} (${c.exceptions}/${c.requests})`,
      });
    }
    const new5xxRate = rate(n.serverErrors, n.requests);
    const cur5xxRate = rate(c.serverErrors, c.requests);
    if (new5xxRate > cur5xxRate) {
      failures.push({
        check: "5xx-rate",
        detail: `5xx rate ${pct(new5xxRate)} (${n.serverErrors}/${n.requests}) is higher than current ${pct(cur5xxRate)} (${c.serverErrors}/${c.requests})`,
      });
    }
  } else {
    notes.push(`rate comparison skipped until both versions have >= ${minRequests} requests (new ${n.requests}, current ${c.requests})`);
  }

  return { ok: failures.length === 0, failures, notes };
}

/** The #product-eng Slack message for a canary outcome (promoted, rolled back, cancelled or upload failed). */
export function buildSlackText(info) {
  const envLabel = info.environment ?? "prod";
  const newId = info.newVersionId ?? "unknown";
  const currentId = info.currentVersionId ?? "none";
  const counts = countsLine(info);
  if (info.outcome === "promoted") {
    const gate = info.mode === "split" ? `after a clean ${Math.round(info.gateSeconds / 60)}-minute 5% gate` : `after a clean ${Math.round(info.gateSeconds / 60)}-minute forced-probe gate (full deploy)`;
    const routeWarnings = Array.isArray(info.routeWarnings) ? info.routeWarnings.filter((line) => present(line)) : [];
    const routeNote = routeWarnings.length > 0 ? ` Route sync: ${routeWarnings.join("; ")}.` : "";
    const smokeWarnings = Array.isArray(info.smokeWarnings) ? info.smokeWarnings.filter((line) => present(line)) : [];
    const smokeNote = smokeWarnings.length > 0 ? ` Smoke warnings: ${smokeWarnings.join("; ")}.` : "";
    return `services/free canary promoted (${envLabel}): \`${newId}\` is at 100% ${gate}. Previous version \`${currentId}\`. ${counts}.${routeNote}${smokeNote}${info.runUrl ? ` Run: ${info.runUrl}` : ""}`;
  }
  if (info.outcome === "upload_failed") {
    const lines = [`${ASH_MENTION} services/free canary FAILED TO UPLOAD (${envLabel}): no traffic moved; the Worker stays on \`${currentId}\`@100%.`];
    if (info.summary) lines.push(info.summary);
    for (const failure of info.failures ?? []) lines.push(`- ${failure.check}: ${failure.detail}`);
    if (info.runUrl) lines.push(`Run: ${info.runUrl}`);
    return lines.join("\n");
  }
  // ENG-1275: the failure post states what is ACTUALLY live (read back from Cloudflare), never an
  // assumed rollback. rollbackOutcome: "verified" | "failed" | "forward_fix_only"; when absent a
  // caller that does not pass it keeps the historical wording.
  const kind = info.rollbackOutcome === "forward_fix_only" || info.forwardFixOnly === true ? "forward_fix_only" : info.rollbackOutcome === "failed" ? "failed" : "verified";
  const liveText = present(info.liveSummary) ? info.liveSummary : null;
  const tags = Array.isArray(info.migrationTags) ? info.migrationTags.filter((tag) => present(tag)) : [];
  const cancelled = info.outcome === "cancelled";
  let headline;
  if (kind === "forward_fix_only") {
    const action = cancelled ? "CANCELLED" : "FAILED";
    const migrationText = tags.length > 0 ? tags.map((tag) => `\`${tag}\``).join(", ") : "a migration the live code does not have";
    const liveIsPrevious = liveText === `${currentId}@100%`;
    const liveTail = liveIsPrevious
      ? `Live is \`${liveText}\` (the previous version, unchanged); no rollback was needed.`
      : `Live is \`${liveText ?? "unknown"}\`; roll forward with a fix.`;
    headline = `${ASH_MENTION} services/free canary ${action} (${envLabel}) — FORWARD-FIX ONLY: \`${newId}\` applies migration(s) ${migrationText}${info.liveCodeSha ? ` (live code \`${String(info.liveCodeSha).slice(0, 12)}\`)` : ""}; Cloudflare cannot deploy \`${currentId}@100%\` across them, so no rollback was attempted. ${liveTail}`;
  } else if (kind === "failed") {
    const action = cancelled ? "CANCELLED" : "ROLLBACK FAILED";
    headline = `${ASH_MENTION} services/free canary ${action} (${envLabel}): \`${newId}\` failed and the rollback to \`${currentId}@100%\` did not take effect. Live is \`${liveText ?? "unknown"}\`${info.liveReadOk === false ? " (the live deployment could not be read back)" : ""}; forward fix required.`;
  } else if (cancelled) {
    headline = `${ASH_MENTION} services/free canary CANCELLED (${envLabel}): the job was stopped mid-canary; traffic is back on \`${currentId}@100%\`.${liveText ? ` (live verified: \`${liveText}\`)` : ""}`;
  } else {
    headline = `${ASH_MENTION} services/free canary ROLLED BACK (${envLabel}): \`${newId}\` failed and traffic is back on \`${currentId}@100%\`.${liveText ? ` (live verified: \`${liveText}\`)` : ""}`;
  }
  const lines = [headline];
  if (cancelled && info.newVersionId) lines.push(`New version \`${newId}\` was not promoted.`);
  if (info.summary) lines.push(info.summary);
  for (const failure of info.failures ?? []) lines.push(`- ${failure.check}: ${failure.detail}`);
  if (!cancelled) lines.push(counts);
  if (info.rollback) lines.push(`${kind === "forward_fix_only" ? "Rollback command (not run)" : "Rollback"}: \`${info.rollback}\``);
  if (info.runUrl) lines.push(`Run: ${info.runUrl}`);
  return lines.join("\n");
}

async function postSlack(webhookUrl, text, fetchImpl = fetch) {
  if (!present(webhookUrl)) return { posted: false, error: "no Slack webhook configured" };
  try {
    const response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { posted: false, error: `Slack webhook answered ${response.status}` };
    return { posted: true };
  } catch (error) {
    return { posted: false, error: error?.message || String(error) };
  }
}

/** Query the Workers analytics GraphQL API for invocation rows since `from`. */
export async function queryTraffic({ accountId, apiToken, scriptName, from, to, fetchImpl = fetch }) {
  if (!present(accountId) || !present(apiToken)) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed for the traffic check");
  const response = await fetchImpl(GRAPHQL_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      query: TRAFFIC_QUERY,
      variables: { account: accountId, script: scriptName, from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) throw new Error(`GraphQL answered ${response.status}`);
  if (!body) throw new Error("GraphQL answer is not JSON");
  if (Array.isArray(body.errors) && body.errors.length > 0) throw new Error(`GraphQL error: ${body.errors[0]?.message ?? "unknown"}`);
  const rows = body?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (!Array.isArray(rows)) throw new Error("GraphQL answer has no workersInvocationsAdaptive rows");
  return rows;
}

async function fetchJson(fetchImpl, url, init, timeoutMs) {
  try {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, headers: response.headers, body, text, error: undefined };
  } catch (error) {
    const message = error?.name === "TimeoutError" ? `timed out after ${timeoutMs}ms` : error?.message || String(error);
    return { status: 0, headers: new Headers(), body: undefined, text: "", error: message };
  }
}

function firstLine(value, max = 140) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * One forced-probe round on the new version: /health, /v1/plans, a 1-token chat request on every
 * model id /v1/plans lists, one /anthropic/v1/messages 1-token request, and the Free-plan probe
 * (ENG-982: /v1/plans freePlan.available + one 1-token chat request on SMOKE_FREE_API_KEY).
 * Returns { results: [{ name, ok, detail }], modelList, notes }.
 */
export async function runProbeRound({ config, versionId, modelList = [], fetchImpl = fetch }) {
  const override = versionOverrideHeader(config.scriptName, versionId);
  const base = String(config.apiBase).replace(/\/+$/, "");
  const healthBase = String(config.healthBase || config.apiBase).replace(/\/+$/, "");
  const timeoutMs = config.probeTimeoutMs;
  const results = [];
  const notes = [];
  const record = (name, ok, detail) => results.push({ name, ok, detail });

  const [health, plans] = await Promise.all([
    fetchJson(fetchImpl, `${healthBase}/health`, { headers: { ...override, "cache-control": "no-cache", "user-agent": PROBE_USER_AGENT } }, timeoutMs),
    fetchJson(fetchImpl, `${base}/v1/plans`, { headers: { ...override, "cache-control": "no-cache", "user-agent": PROBE_USER_AGENT } }, timeoutMs),
  ]);

  if (health.status === 200 && health.body && health.body.ok === true) record("health", true, `GET /health 200 (${healthBase})`);
  else if (health.status === 200) record("health", false, `GET /health 200 but body ok is not true: ${firstLine(health.text, 80)}`);
  else record("health", false, health.error ? `GET /health ${firstLine(health.error)}` : `GET /health ${health.status} ${firstLine(health.text, 80)}`);

  const plansOk = plans.status === 200 && plans.body && typeof plans.body === "object" && Array.isArray(plans.body.plans) && Array.isArray(plans.body.fastPlans);
  if (plansOk) record("plans", true, `GET /v1/plans 200 (${plans.body.plans.length} plans, ${plans.body.fastPlans.length} fast)`);
  else record("plans", false, plans.error ? `GET /v1/plans ${firstLine(plans.error)}` : `GET /v1/plans ${plans.status} ${firstLine(plans.text, 80)}`);

  const models = plansOk ? modelProbesFromPlans(plans.body) : modelList;

  const tasks = models.map(async ({ model, keyKind }) => {
    const name = `model:${model}`;
    // ENG-802: on prod the capped Fast test account is pending, so a missing SMOKE_FAST_API_KEY
    // skips the Fast model probes with a warning instead of failing; staging still requires it.
    if (keyKind === "fast" && !config.staging && !present(config.fastApiKey)) {
      notes.push(`WARNING: SMOKE_FAST_API_KEY is not set; the Fast model id ${model} is not probed on prod (ENG-802)`);
      return null;
    }
    const key = keyKind === "fast" ? config.fastApiKey : config.apiKey;
    if (!present(key)) return { name, ok: false, detail: `missing ${keyKind === "fast" ? "SMOKE_FAST_API_KEY" : "SMOKE_API_KEY"}` };
    const { status, headers, body, text, error } = await fetchJson(
      fetchImpl,
      `${base}/v1/chat/completions`,
      {
        method: "POST",
        headers: { ...override, authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": PROBE_USER_AGENT },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
      },
      timeoutMs,
    );
    if (status !== 200) {
      const message = body?.error?.message ? `${body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
      return { name, ok: false, detail: error ? `${model}: ${firstLine(error)}` : `${model}: ${status} ${message}` };
    }
    if (!Array.isArray(body?.choices) || body.choices.length === 0) return { name, ok: false, detail: `${model}: 200 but no choices in the body` };
    const fallback = headers.get("x-dl-fallback");
    if (fallback) return { name, ok: false, detail: `${model}: fell back to ${fallback} (x-dl-fallback)` };
    return { name, ok: true, detail: `${model}: 200` };
  });

  tasks.push(
    (async () => {
      const name = "anthropic";
      if (!present(config.claudeKey)) return { name, ok: false, detail: "missing SMOKE_API_KEY (or SMOKE_CLAUDE_KEY)" };
      const { status, body, text, error } = await fetchJson(
        fetchImpl,
        `${base}/anthropic/v1/messages`,
        {
          method: "POST",
          headers: { ...override, "x-api-key": config.claudeKey, "anthropic-version": "2023-06-01", "content-type": "application/json", "user-agent": PROBE_USER_AGENT },
          body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
        },
        timeoutMs,
      );
      if (status !== 200) {
        const message = body?.error?.message ? `${body.error.type || body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
        return { name, ok: false, detail: error ? `POST /anthropic/v1/messages ${firstLine(error)}` : `POST /anthropic/v1/messages ${status} ${message}` };
      }
      if (!Array.isArray(body?.content)) return { name, ok: false, detail: "POST /anthropic/v1/messages 200 but no content in the body" };
      return { name, ok: true, detail: "POST /anthropic/v1/messages 200" };
    })(),
  );

  tasks.push(
    (async () => {
      // ENG-982: the Free-plan probe. Staging fails on freePlan.available === false or a missing
      // SMOKE_FREE_API_KEY; prod treats available=false as ok (the weekly Free pool can be full)
      // and a missing key as a notes warning that skips only the chat part.
      const name = "free-plan";
      const freePlan = plans.body?.freePlan;
      if (plans.status !== 200) return { name, ok: false, detail: plans.error ? `GET /v1/plans ${firstLine(plans.error)}` : `GET /v1/plans ${plans.status} ${firstLine(plans.text, 80)}` };
      if (!freePlan || typeof freePlan !== "object") return { name, ok: false, detail: "GET /v1/plans 200 but no freePlan object" };
      if (typeof freePlan.available !== "boolean") return { name, ok: false, detail: `freePlan.available is ${JSON.stringify(freePlan.available)}, expected a boolean` };
      if (freePlan.available === false && config.staging) return { name, ok: false, detail: "freePlan.available=false (capacity full this week)" };
      if (!present(config.freeApiKey)) {
        if (config.staging) return { name, ok: false, detail: "missing SMOKE_FREE_API_KEY" };
        notes.push("WARNING: SMOKE_FREE_API_KEY is not set; the Free plan chat probe is skipped on prod (ENG-982)");
        return { name, ok: true, detail: freePlan.available === false ? "freePlan.available=false (capacity full this week); chat probe skipped (no SMOKE_FREE_API_KEY)" : "freePlan.available=true; chat probe skipped (no SMOKE_FREE_API_KEY)" };
      }
      const model = "deepseek/deepseek-v4.1-flash-1214";
      const { status, headers, body, text, error } = await fetchJson(
        fetchImpl,
        `${base}/v1/chat/completions`,
        {
          method: "POST",
          headers: { ...override, authorization: `Bearer ${config.freeApiKey}`, "content-type": "application/json", "user-agent": PROBE_USER_AGENT },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
        },
        timeoutMs,
      );
      if (status !== 200) {
        // ENG-982: on prod, when /v1/plans already said freePlan.available=false, a 402
        // free_capacity_full is the expected refusal (the weekly Free pool is full), not a failure.
        if (!config.staging && freePlan.available === false && status === 402 && body?.error?.code === "free_capacity_full") {
          return { name, ok: true, detail: `${model}: 402 free_capacity_full (capacity full this week; matches freePlan.available=false)` };
        }
        const message = body?.error?.message ? `${body.error.code || "error"}: ${firstLine(body.error.message, 100)}` : firstLine(text, 100);
        return { name, ok: false, detail: error ? `${model}: ${firstLine(error)}` : `${model}: ${status} ${message}` };
      }
      if (!Array.isArray(body?.choices) || body.choices.length === 0) return { name, ok: false, detail: `${model}: 200 but no choices in the body` };
      const fallback = headers.get("x-dl-fallback");
      if (fallback) return { name, ok: false, detail: `${model}: fell back to ${fallback} (x-dl-fallback)` };
      return { name, ok: true, detail: freePlan.available === false ? `${model}: 200; freePlan.available=false (capacity full this week)` : `${model}: 200` };
    })(),
  );

  results.push(...(await Promise.all(tasks)).filter(Boolean));
  return { results, modelList: models, notes };
}

/**
 * ENG-958: skew warm-up. Runs forced-probe rounds against the new version immediately, then
 * sleeps intervalMs between rounds, until a round has ALL probes ok (passed=true) or graceMs has
 * elapsed since the first round (passed=false). Failures during the warm-up are never counted and
 * never fail the gate. Returns { passed, rounds, modelList, lastRound, elapsedMs, cancelled }.
 */
export async function runSkewWarmup({ config, versionId, modelList = [], deps, log = () => {}, label = "warmup", graceMs, intervalMs }) {
  const d = deps && typeof deps === "object" ? deps : {};
  const now = typeof d.now === "function" ? d.now : () => Date.now();
  const sleep = typeof d.sleep === "function" ? d.sleep : defaultSleep;
  const fetchImpl = d.fetchImpl ?? fetch;
  const isCancelled = () => typeof d.isCancelled === "function" && d.isCancelled();
  const grace = Number(graceMs);
  if (!(grace > 0)) return { passed: false, rounds: 0, modelList, skipped: true };
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) >= 0 ? Number(intervalMs) : 0;
  const startedAt = now();
  let rounds = 0;
  let currentModelList = modelList;
  let lastRound = null;
  const loggedNotes = new Set();
  for (;;) {
    if (isCancelled()) return { passed: false, cancelled: true, rounds, modelList: currentModelList, lastRound };
    const { results, modelList: nextModels, notes = [] } = await runProbeRound({ config, versionId, modelList: currentModelList, fetchImpl });
    currentModelList = nextModels;
    rounds += 1;
    lastRound = results;
    const elapsed = now() - startedAt;
    for (const note of notes) {
      if (loggedNotes.has(note)) continue;
      loggedNotes.add(note);
      log(`[${label} t=${Math.round(elapsed / 1000)}s] ${note}`);
    }
    const failed = results.filter((result) => !result.ok);
    log(`[${label} t=${Math.round(elapsed / 1000)}s] ${results.length - failed.length}/${results.length} ok${failed.length ? `; failed: ${failed.map((r) => `${r.name} (${r.detail})`).join("; ")} (skew grace: failures during the first ${grace / 1000}s after deploy are not counted)` : ""}`);
    if (failed.length === 0) return { passed: true, rounds, modelList: currentModelList, lastRound, elapsedMs: elapsed, cancelled: false };
    if (isCancelled()) return { passed: false, cancelled: true, rounds, modelList: currentModelList, lastRound };
    if (elapsed >= grace) return { passed: false, rounds, modelList: currentModelList, lastRound, elapsedMs: elapsed, cancelled: false };
    await sleep(interval);
    if (isCancelled()) return { passed: false, cancelled: true, rounds, modelList: currentModelList, lastRound };
  }
}

function directoryPlansOk(response) {
  return response.status === 200 && Array.isArray(response.body?.plans) && Array.isArray(response.body?.fastPlans);
}

/**
 * ENG-1180: wait until the live Directory Durable Object answers a light /v1/plans call quickly
 * (drained) before a traffic switch. Sequential single requests, no version override header, so
 * they hit the live deployment. Never throws. Returns { ok, attempts, elapsedMs, cancelled?, skipped? }.
 */
export async function runDirectoryDrain({ config, deps, log = () => {}, label = "do drain", graceMs, intervalMs, maxLatencyMs, requiredOk = 2 }) {
  const d = deps && typeof deps === "object" ? deps : {};
  const now = typeof d.now === "function" ? d.now : () => Date.now();
  const sleep = typeof d.sleep === "function" ? d.sleep : defaultSleep;
  const fetchImpl = d.fetchImpl ?? fetch;
  const isCancelled = () => typeof d.isCancelled === "function" && d.isCancelled();
  const grace = Number(graceMs);
  if (!(grace > 0)) return { ok: false, skipped: true, attempts: 0 };
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) >= 0 ? Number(intervalMs) : 0;
  const maxLatency = Number.isFinite(Number(maxLatencyMs)) && Number(maxLatencyMs) >= 0 ? Number(maxLatencyMs) : 1000;
  const required = Number.isFinite(Number(requiredOk)) && Number(requiredOk) >= 1 ? Math.floor(Number(requiredOk)) : 2;
  const url = `${String(config.apiBase).replace(/\/+$/, "")}/v1/plans`;
  const headers = { "user-agent": DO_CHECK_USER_AGENT, "cache-control": "no-cache" };
  const startedAt = now();
  let attempts = 0;
  let consecutive = 0;
  for (;;) {
    if (isCancelled()) return { ok: false, attempts, elapsedMs: now() - startedAt, cancelled: true };
    const before = now();
    const response = await fetchJson(fetchImpl, url, { method: "GET", headers }, config.probeTimeoutMs);
    const latencyMs = now() - before;
    attempts += 1;
    const okFast = directoryPlansOk(response) && latencyMs <= maxLatency;
    consecutive = okFast ? consecutive + 1 : 0;
    const elapsed = now() - startedAt;
    const detail = response.error ? response.error : `status ${response.status}`;
    log(`[${label} t=${Math.round(elapsed / 1000)}s] GET /v1/plans ${detail} in ${latencyMs}ms (${okFast ? "ok-fast" : "not ok-fast"}, ${consecutive}/${required} consecutive)`);
    if (consecutive >= required) {
      log(`[${label} t=${Math.round(elapsed / 1000)}s] drain ok after ${attempts} attempt(s) in ${Math.round(elapsed / 1000)}s`);
      return { ok: true, attempts, elapsedMs: elapsed };
    }
    if (isCancelled()) return { ok: false, attempts, elapsedMs: elapsed, cancelled: true };
    if (elapsed >= grace) {
      log(`[${label} t=${Math.round(elapsed / 1000)}s] drain did not complete in ${Math.round(elapsed / 1000)}s (${attempts} attempt(s))`);
      return { ok: false, attempts, elapsedMs: elapsed };
    }
    await sleep(interval);
    if (isCancelled()) return { ok: false, attempts, elapsedMs: now() - startedAt, cancelled: true };
  }
}

/**
 * ENG-1180: right after a traffic switch, send one light /v1/plans call at a time to the version
 * just switched to (forced-version header) until it answers, absorbing the Directory DO cold
 * start. Never throws. Returns { ok, attempts, elapsedMs, cancelled?, skipped? }.
 */
export async function runDirectoryWarm({ config, versionId, deps, log = () => {}, label = "do warm", graceMs, intervalMs }) {
  const d = deps && typeof deps === "object" ? deps : {};
  const now = typeof d.now === "function" ? d.now : () => Date.now();
  const sleep = typeof d.sleep === "function" ? d.sleep : defaultSleep;
  const fetchImpl = d.fetchImpl ?? fetch;
  const isCancelled = () => typeof d.isCancelled === "function" && d.isCancelled();
  const grace = Number(graceMs);
  if (!(grace > 0)) return { ok: false, skipped: true, attempts: 0 };
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) >= 0 ? Number(intervalMs) : 0;
  const url = `${String(config.apiBase).replace(/\/+$/, "")}/v1/plans`;
  const headers = { "user-agent": DO_CHECK_USER_AGENT, "cache-control": "no-cache", ...versionOverrideHeader(config.scriptName, versionId) };
  const startedAt = now();
  let attempts = 0;
  for (;;) {
    if (isCancelled()) return { ok: false, attempts, elapsedMs: now() - startedAt, cancelled: true };
    const before = now();
    const response = await fetchJson(fetchImpl, url, { method: "GET", headers }, config.probeTimeoutMs);
    const latencyMs = now() - before;
    attempts += 1;
    const ok = directoryPlansOk(response);
    const elapsed = now() - startedAt;
    const detail = response.error ? response.error : `status ${response.status}`;
    log(`[${label} t=${Math.round(elapsed / 1000)}s] GET /v1/plans ${detail} in ${latencyMs}ms (${ok ? "ok" : "not ok"})`);
    if (ok) {
      log(`[${label} t=${Math.round(elapsed / 1000)}s] warm ok after ${attempts} attempt(s) in ${Math.round(elapsed / 1000)}s (call ${latencyMs}ms)`);
      return { ok: true, attempts, elapsedMs: elapsed };
    }
    if (isCancelled()) return { ok: false, attempts, elapsedMs: elapsed, cancelled: true };
    if (elapsed >= grace) {
      log(`[${label} t=${Math.round(elapsed / 1000)}s] warm did not complete in ${Math.round(elapsed / 1000)}s (${attempts} attempt(s))`);
      return { ok: false, attempts, elapsedMs: elapsed };
    }
    await sleep(interval);
    if (isCancelled()) return { ok: false, attempts, elapsedMs: now() - startedAt, cancelled: true };
  }
}

function logDirectoryResult(log, label, result) {
  const seconds = Math.round((result.elapsedMs ?? 0) / 1000);
  if (result.skipped) log(`canary: ${label} skipped`);
  else if (result.cancelled) log(`canary: ${label} cancelled after ${seconds}s (${result.attempts} attempts)`);
  else if (result.ok) log(`canary: ${label} ok after ${seconds}s (${result.attempts} attempts)`);
  else log(`canary: ${label} did not complete in ${seconds}s (${result.attempts} attempts)`);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultExec(args, { env = process.env } = {}) {
  const result = spawnSync("npx", args, { encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

function wranglerArgs(config, rest) {
  return ["--yes", config.wrangler, ...rest, "-c", config.config];
}

function commandError(label, result) {
  const output = firstLine(`${result.stderr || ""} ${result.stdout || ""}`, 400);
  return new Error(`${label} failed (exit ${result.code})${result.error ? `: ${result.error.message}` : ""}${output ? `: ${output}` : ""}`);
}

async function runWrangler(config, rest, deps, label) {
  const result = await deps.exec(wranglerArgs(config, rest));
  if (result.code !== 0) throw commandError(label, result);
  return result;
}

/**
 * ENG-959: the split `versions deploy` right after `versions upload` can hit Cloudflare error
 * 100146 ("The requested Worker version could not be found") while the new version propagates.
 * Retry only that transient error, up to 3 attempts total, waiting 400ms then 800ms. Any other
 * error stops immediately and rethrows the original error. A cancellation request stops further
 * retries and rethrows the last error so the existing catch path (rollback + notify) still runs.
 */
async function runSplitDeployWithRetry(config, rest, deps, label, log) {
  const delays = [400, 800];
  const maxAttempts = delays.length + 1;
  const sleep = deps.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runWrangler(config, rest, deps, label);
    } catch (error) {
      if (!isTransientVersionNotFound(error) || attempt >= maxAttempts) throw error;
      if (deps.isCancelled?.()) throw error;
      const delay = delays[attempt - 1];
      log(`canary: split deploy hit transient 100146 (attempt ${attempt}/${maxAttempts}), retrying in ${delay}ms`);
      await sleep(delay);
      if (deps.isCancelled?.()) throw error;
    }
  }
}

/**
 * `wrangler deployments status --json`, fail closed: an exec that throws, a non-zero exit (for
 * example a 403 token) or output that is not JSON is an UNREADABLE state, never "no deployment".
 * Returns { ok: true, raw } or { ok: false, error }.
 */
async function readDeploymentStatus(config, deps) {
  let result;
  try {
    result = await deps.exec(wranglerArgs(config, ["deployments", "status", "--json"]));
  } catch (error) {
    return { ok: false, error: `wrangler deployments status threw: ${error?.message || String(error)}` };
  }
  if (!result || result.code !== 0) {
    const code = result?.code ?? 1;
    const output = firstLine(`${result?.stderr || ""} ${result?.stdout || ""}`, 200);
    return { ok: false, error: `wrangler deployments status exited ${code}${output ? `: ${output}` : ""}` };
  }
  try {
    return { ok: true, raw: JSON.parse(result.stdout) };
  } catch {
    return { ok: false, error: `wrangler deployments status answer is not JSON: ${firstLine(result.stdout, 120) || "(empty output)"}` };
  }
}

/**
 * Reads the current version id. Unknown or unreadable state ABORTS (ok: false): the run would
 * otherwise move traffic with no rollback target. The only way past it is the explicit
 * `--bootstrap` flag (CANARY_BOOTSTRAP), for a first-ever deploy that has no current version.
 * Returns { ok: true, versionId: string | null } or { ok: false, error }.
 */
async function readCurrentVersion(config, deps, log) {
  const status = await readDeploymentStatus(config, deps);
  if (!status.ok) {
    if (config.bootstrap) {
      log(`canary: BOOTSTRAP: could not read the current deployment (${status.error}); continuing with no rollback target because --bootstrap is set`);
      return { ok: true, versionId: null };
    }
    log(`canary: could not read the current deployment: ${status.error}`);
    return { ok: false, error: status.error };
  }
  const parsed = parseDeploymentStatus(status.raw);
  if (!parsed || !present(parsed.versionId)) {
    if (config.bootstrap) {
      log("canary: BOOTSTRAP: deployments status shows no current deployment; continuing with no rollback target because --bootstrap is set");
      return { ok: true, versionId: null };
    }
    const error = "wrangler deployments status shows no current deployment (pass --bootstrap for a first deploy)";
    log(`canary: ${error}`);
    return { ok: false, error };
  }
  return { ok: true, versionId: parsed.versionId, raw: status.raw };
}

/** The version message both the upload and the migration deploy carry (sha, run, attempt, time). */
function canaryVersionMessage(deps, log, verb) {
  const env = deps.env ?? process.env;
  const sourceSha = resolveCanarySourceSha(deps, env);
  const metadataSha = present(env.GITHUB_SHA) ? String(env.GITHUB_SHA).trim() : "";
  const runId = present(env.GITHUB_RUN_ID) ? String(env.GITHUB_RUN_ID).trim() : "";
  const runAttempt = present(env.GITHUB_RUN_ATTEMPT) ? String(env.GITHUB_RUN_ATTEMPT).trim() : "";
  const message = buildCanaryUploadMessage({ sha: sourceSha, runId, runAttempt, now: deps.now() });
  const differs = sourceSha && metadataSha && sourceSha.toLowerCase() !== metadataSha.toLowerCase();
  log(`canary: ${verb} with message "${message}" (source sha ${sourceSha || "(none)"}, workflow metadata sha ${metadataSha || "(none)"}, run ${runId || "(none)"}, attempt ${runAttempt || "(none)"}${differs ? "; workflow metadata sha differs from source sha" : ""})`);
  return message;
}

/** The new version id from a command's output, else the newest version in wrangler versions list --json. */
async function versionIdFromOutputOrList(output, config, currentVersionId, deps, log) {
  let newId = parseUploadedVersionId(output);
  if (!newId) {
    log("canary: version id not in the output; reading wrangler versions list --json");
    const listed = await runWrangler(config, ["versions", "list", "--json"], deps, "wrangler versions list");
    try {
      newId = pickNewVersionId(parseVersionList(JSON.parse(listed.stdout)), currentVersionId);
    } catch {
      newId = null;
    }
  }
  if (!newId) throw new Error("could not determine the uploaded version id");
  return newId;
}

async function uploadVersion(config, currentVersionId, deps, log) {
  const message = canaryVersionMessage(deps, log, "uploading version");
  const result = await runWrangler(config, ["versions", "upload", "--message", message], deps, "wrangler versions upload");
  return versionIdFromOutputOrList(`${result.stdout}\n${result.stderr}`, config, currentVersionId, deps, log);
}

/**
 * ENG-1207: the version for a full (migration) deploy. `wrangler deploy` uploads the new code and
 * applies any pending Durable Object migration in one step (Cloudflare refuses `versions upload`
 * while a migration is pending: "Durable Object migrations must be applied with `wrangler
 * deploy`"), then puts it live at 100%. The forced-probe gate, the rollback (`versions deploy
 * <old>@100%`) and the Slack posts are the same as any full deploy. Returns the new version id,
 * read from the deploy output or else the newest entry in versions list --json.
 */
async function deployVersionWithMigration(config, currentVersionId, deps, log) {
  const message = canaryVersionMessage(deps, log, "deploying version (wrangler deploy, applies migrations)");
  const result = await runWrangler(config, ["deploy", "--message", message], deps, "wrangler deploy");
  const newId = await versionIdFromOutputOrList(`${result.stdout}\n${result.stderr}`, config, currentVersionId, deps, log);
  log(`canary: wrangler deploy applied any pending migrations and put version ${newId} live at 100%`);
  return newId;
}

function runSmokeStep(config, deps, log) {
  if (deps.runSmoke) return deps.runSmoke(config);
  const args = [SMOKE_SCRIPT];
  if (config.staging) args.push("--staging", `--api-base=${config.apiBase}`, `--site-url=${config.siteUrl}`);
  else {
    if (config.apiBase !== "https://api.dl.new") args.push(`--api-base=${config.apiBase}`);
    if (config.siteUrl !== "https://dl.new") args.push(`--site-url=${config.siteUrl}`);
    if ((config.smokeWaitProbesSeconds ?? 0) > 0) args.push(`--wait-probes=${config.smokeWaitProbesSeconds}`);
  }
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env: process.env, maxBuffer: 32 * 1024 * 1024 });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  if (output.trim()) log(output.trimEnd());
  // ENG-1275: smoke prints `WARN <name>: WARNING: ...` for provider-side signals (a model that
  // fell back to another model via x-dl-fallback). Surface them in the promoted Slack post.
  const warnings = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^WARN\s/.test(line))
    .map((line) => line.replace(/^WARN\s+/, ""));
  return {
    ok: result.status === 0,
    detail: result.status === 0 ? "smoke passed" : `smoke exited ${result.status ?? "signal"}`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * The canary gate: forced probes on the new version every probeInterval, traffic comparison every
 * trafficInterval, decided by evaluateGate. Resolves when the gate window ends (ok true) or a
 * check fails (ok false). Never throws for a probe failure; a failed GraphQL query is logged and
 * retried at the next traffic check.
 */
export async function runGate({ config, mode, currentVersionId, newVersionId, deps, log = () => {} }) {
  const now = deps.now;
  const gateMs = (mode === "split" ? config.gateSeconds : config.fullGateSeconds) * 1000;
  const probeMs = config.probeIntervalSeconds * 1000;
  const trafficMs = config.trafficIntervalSeconds * 1000;
  const deployStartedAt = now();
  let startedAt = deployStartedAt;
  const probeState = new Map();
  let modelList = [];
  let newTraffic = { requests: 0, exceptions: 0, serverErrors: 0 };
  let currentTraffic = { requests: 0, exceptions: 0, serverErrors: 0 };
  let nextTrafficAt = trafficMs;
  let trafficPolls = 0;
  let trafficPollFailures = 0;
  let trafficConsecutiveFailures = 0;
  let lastTrafficError = "";
  let probeRounds = 0;
  let probeOkRequests = 0;
  let probeRequestsSent = 0;
  let warmupRounds = 0;
  let warmupPassed = false;
  const loggedProbeNotes = new Set();

  const record = (name, ok, detail) => {
    const prev = probeState.get(name) ?? { name, consecutiveFailures: 0, lastDetail: "" };
    if (ok) {
      prev.consecutiveFailures = 0;
      prev.lastDetail = detail;
    } else {
      prev.consecutiveFailures += 1;
      prev.lastDetail = detail;
    }
    probeState.set(name, prev);
  };

  const trafficChecks = () => ({ polls: trafficPolls, failures: trafficPollFailures, consecutiveFailures: trafficConsecutiveFailures, lastError: lastTrafficError });

  const refreshTraffic = async (elapsed) => {
    if (mode !== "split") return;
    trafficPolls += 1;
    try {
      const rows = await queryTraffic({
        accountId: config.accountId,
        apiToken: config.apiToken,
        scriptName: config.scriptName,
        from: startedAt - 5000,
        to: now(),
        fetchImpl: deps.fetchImpl,
      });
      const summary = summarizeTraffic(rows, [newVersionId, currentVersionId]);
      newTraffic = summary[newVersionId] ?? { requests: 0, exceptions: 0, serverErrors: 0 };
      currentTraffic = summary[currentVersionId] ?? { requests: 0, exceptions: 0, serverErrors: 0 };
      trafficConsecutiveFailures = 0;
      lastTrafficError = "";
      log(`[traffic t=${Math.round(elapsed / 1000)}s] ${trafficLine(newTraffic, currentTraffic)}`);
    } catch (error) {
      trafficPollFailures += 1;
      trafficConsecutiveFailures += 1;
      lastTrafficError = firstLine(error?.message || String(error));
      log(`[traffic t=${Math.round(elapsed / 1000)}s] GraphQL check failed (${trafficConsecutiveFailures} in a row): ${lastTrafficError}`);
    }
  };

  const decide = (final) =>
    evaluateGate({
      probes: [...probeState.values()],
      newTraffic,
      currentTraffic,
      minRequests: config.minRequests,
      compareTraffic: mode === "split",
      trafficChecks: trafficChecks(),
      probeRequestsOk: probeOkRequests,
      final,
    });

  const isCancelled = () => typeof deps.isCancelled === "function" && deps.isCancelled();

  const cancelledResult = (elapsed) => {
    const signal = typeof deps.cancelSignal === "function" ? deps.cancelSignal() : "";
    return {
      ok: false,
      cancelled: true,
      failures: [{ check: "cancelled", detail: `received ${signal || "a cancel signal"}` }],
      notes: [],
      probes: [...probeState.values()],
      newTraffic,
      currentTraffic,
      probeRounds,
      trafficPolls,
      trafficPollFailures,
      probeOkRequests,
      probeRequestsSent,
      warmupRounds,
      warmupPassed,
      elapsedMs: elapsed,
    };
  };

  const resultFor = (decision, elapsed) => {
    for (const note of decision.notes) log(`[gate t=${Math.round(elapsed / 1000)}s] ${note}`);
    return {
      ok: decision.ok,
      failures: decision.failures,
      notes: decision.notes,
      probes: [...probeState.values()],
      newTraffic,
      currentTraffic,
      probeRounds,
      trafficPolls,
      trafficPollFailures,
      probeOkRequests,
      probeRequestsSent,
      warmupRounds,
      warmupPassed,
      elapsedMs: elapsed,
    };
  };

  let round = 0;
  if (config.skewGraceSeconds > 0) {
    const warmup = await runSkewWarmup({
      config,
      versionId: newVersionId,
      modelList,
      deps,
      log,
      label: "warmup",
      graceMs: config.skewGraceSeconds * 1000,
      intervalMs: config.warmupIntervalSeconds * 1000,
    });
    warmupRounds = warmup.rounds;
    warmupPassed = Boolean(warmup.passed);
    if (warmup.cancelled) return cancelledResult(now() - deployStartedAt);
    modelList = warmup.modelList ?? modelList;
    log(`[warmup] ${warmup.passed ? "passed" : "did not pass"} after ${warmup.rounds} round(s) in ${Math.round((warmup.elapsedMs ?? 0) / 1000)}s; starting the gate`);
    if (warmup.passed && Array.isArray(warmup.lastRound)) {
      for (const result of warmup.lastRound) record(result.name, result.ok, result.detail);
      probeRounds = 1;
      probeRequestsSent += warmup.lastRound.length;
      probeOkRequests += warmup.lastRound.filter((result) => result.ok).length;
      const failedNow = warmup.lastRound.filter((result) => !result.ok);
      log(`[probe t=0s] ${warmup.lastRound.length - failedNow.length}/${warmup.lastRound.length} ok${failedNow.length ? `; failed: ${failedNow.map((r) => `${r.name} (${r.detail})`).join("; ")}` : ""}`);
      round = 1;
    }
  }
  startedAt = now();
  for (;;) {
    if (isCancelled()) return cancelledResult(now() - deployStartedAt);
    const target = startedAt + round * probeMs;
    if (target - startedAt >= gateMs) break;
    const wait = target - now();
    if (wait > 0) await deps.sleep(wait);
    if (isCancelled()) return cancelledResult(now() - deployStartedAt);

    const { results, modelList: nextModels, notes: probeNotes = [] } = await runProbeRound({ config, versionId: newVersionId, modelList, fetchImpl: deps.fetchImpl });
    modelList = nextModels;
    for (const result of results) record(result.name, result.ok, result.detail);
    probeRounds += 1;
    probeRequestsSent += results.length;
    probeOkRequests += results.filter((result) => result.ok).length;
    if (isCancelled()) return cancelledResult(now() - deployStartedAt);
    const elapsed = now() - startedAt;
    for (const note of probeNotes) {
      if (loggedProbeNotes.has(note)) continue;
      loggedProbeNotes.add(note);
      log(`[probe t=${Math.round(elapsed / 1000)}s] ${note}`);
    }
    const failedNow = results.filter((result) => !result.ok);
    log(`[probe t=${Math.round(elapsed / 1000)}s] ${results.length - failedNow.length}/${results.length} ok${failedNow.length ? `; failed: ${failedNow.map((r) => `${r.name} (${r.detail})`).join("; ")}` : ""}`);

    if (mode === "split" && elapsed >= nextTrafficAt) {
      await refreshTraffic(elapsed);
      nextTrafficAt += trafficMs;
      if (isCancelled()) return cancelledResult(now() - deployStartedAt);
    }

    const decision = decide(false);
    if (!decision.ok) return resultFor(decision, now() - deployStartedAt);
    round += 1;
  }

  const remaining = startedAt + gateMs - now();
  if (remaining > 0) await deps.sleep(remaining);
  if (isCancelled()) return cancelledResult(now() - deployStartedAt);
  const elapsed = now() - startedAt;
  if (mode === "split") await refreshTraffic(elapsed);
  if (isCancelled()) return cancelledResult(now() - deployStartedAt);
  return resultFor(decide(true), now() - deployStartedAt);
}

function runUrlFromEnv(env = process.env) {
  return env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined;
}

/** Write the canary state file (best effort) so `--cleanup` knows the previous version id. */
function writeStateFile(config, state, log) {
  if (!present(config.stateFile)) return;
  try {
    writeFileSync(config.stateFile, JSON.stringify(state, null, 2));
  } catch (error) {
    log(`canary: could not write state file ${config.stateFile}: ${firstLine(error?.message || String(error))}`);
  }
}

async function readVersionListForProvenance(config, deps) {
  let result;
  try {
    result = await deps.exec(wranglerArgs(config, ["versions", "list", "--json"]));
  } catch (error) {
    return { ok: false, error: `wrangler versions list threw: ${error?.message || String(error)}` };
  }
  if (!result || result.code !== 0) {
    const code = result?.code ?? 1;
    const output = firstLine(`${result?.stderr || ""} ${result?.stdout || ""}`, 200);
    return { ok: false, error: `wrangler versions list exited ${code}${output ? `: ${output}` : ""}` };
  }
  try {
    return { ok: true, entries: parseVersionList(JSON.parse(result.stdout)) };
  } catch {
    return { ok: false, error: `wrangler versions list answer is not JSON: ${firstLine(result.stdout, 120) || "(empty output)"}` };
  }
}

function githubHeaders(config) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (present(config.githubToken)) headers.Authorization = `Bearer ${config.githubToken}`;
  return headers;
}

function githubBase(config) {
  return String(config.githubApiUrl || "https://api.github.com").replace(/\/+$/, "");
}

async function fetchDeployFreeRuns(config, sha, fetchImpl) {
  if (!present(config.githubRepository)) return { ok: false, error: "GITHUB_REPOSITORY is not set" };
  const base = githubBase(config);
  const filter = present(sha) ? `head_sha=${encodeURIComponent(sha)}&` : "";
  const url = `${base}/repos/${config.githubRepository}/actions/workflows/deploy-free.yml/runs?${filter}per_page=100`;
  const response = await fetchJson(fetchImpl, url, { headers: githubHeaders(config) }, 20_000);
  if (response.error) return { ok: false, error: `GitHub Actions request failed: ${response.error}` };
  if (response.status !== 200) return { ok: false, error: `GitHub Actions answered ${response.status}${response.text ? `: ${firstLine(response.text, 120)}` : ""}` };
  const runs = response.body?.workflow_runs;
  if (!Array.isArray(runs)) return { ok: false, error: "GitHub Actions answer has no workflow_runs" };
  return { ok: true, runs };
}

async function fetchRunById(config, runId, fetchImpl) {
  if (!present(config.githubRepository)) return { ok: false, error: "GITHUB_REPOSITORY is not set" };
  const base = githubBase(config);
  const url = `${base}/repos/${config.githubRepository}/actions/runs/${encodeURIComponent(String(runId))}`;
  const response = await fetchJson(fetchImpl, url, { headers: githubHeaders(config) }, 20_000);
  if (response.error) return { ok: false, error: `GitHub Actions request failed: ${response.error}` };
  if (response.status !== 200) return { ok: false, error: `GitHub Actions answered ${response.status}${response.text ? `: ${firstLine(response.text, 120)}` : ""}` };
  const run = response.body;
  if (!run || typeof run !== "object" || Array.isArray(run)) return { ok: false, error: "GitHub Actions answer is not a run object" };
  return { ok: true, run };
}

async function fetchRunJobs(config, runId, fetchImpl) {
  if (!present(config.githubRepository)) return { ok: false, error: "GITHUB_REPOSITORY is not set" };
  const base = githubBase(config);
  const url = `${base}/repos/${config.githubRepository}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100&filter=all`;
  const response = await fetchJson(fetchImpl, url, { headers: githubHeaders(config) }, 20_000);
  if (response.error) return { ok: false, error: `GitHub Actions request failed: ${response.error}` };
  if (response.status !== 200) return { ok: false, error: `GitHub Actions answered ${response.status}${response.text ? `: ${firstLine(response.text, 120)}` : ""}` };
  const jobs = response.body?.jobs;
  if (!Array.isArray(jobs)) return { ok: false, error: "GitHub Actions answer has no jobs" };
  return { ok: true, jobs };
}

/**
 * ENG-909: prod-only deployment-source check. Logs the current deployment's Source label and
 * alerts in #product-eng only for an `Unknown (deployment)` source that matches no
 * deploy-free.yml workflow run. Never throws into the canary flow.
 */
async function checkDeploymentProvenance({ config, currentVersionId, raw, deps, log }) {
  const provenance = parseDeploymentProvenance(raw);
  const label = deploymentSourceLabel(provenance);
  const depId = provenance.deploymentId || "(unknown)";
  const createdOn = provenance.createdOn || "(unknown)";
  log(`canary: current deployment ${depId}: Source ${label}, version ${currentVersionId}, created ${createdOn}`);
  if (label === "Secret Change") {
    log(`canary: current deployment is an expected Secret Change (source ${provenance.source || "(none)"}, triggered_by ${provenance.triggeredBy || "(none)"}, version ${currentVersionId}, created ${createdOn}); no alert`);
    return;
  }
  if (label !== "Unknown (deployment)") return;

  let reason = "";
  let sha = null;
  let runUrls = [];
  const listed = await readVersionListForProvenance(config, deps);
  if (!listed.ok) {
    reason = `could not read the current version's upload message: ${listed.error}`;
  } else {
    const entry = listed.entries.find((candidate) => candidate.id === currentVersionId);
    const message = entry?.message ?? "";
    const parsed = parseCanaryUploadProvenance(message);
    sha = parsed?.sha ?? null;
    const isCanaryRollback = /^canary (?:cleanup )?rollback\b/.test(provenance.message.trim());
    const entryCreatedOn = typeof entry?.createdOn === "string" ? entry.createdOn.trim() : "";
    const matchCreatedOn = isCanaryRollback && entryCreatedOn ? entryCreatedOn : provenance.createdOn;
    if (!entry) reason = `version ${currentVersionId} was not found in wrangler versions list`;
    else if (!sha) reason = `the current version's upload message is not a canary message: ${firstLine(message, 120) || "(empty)"}`;
    else if (parsed.runId) {
      const runId = parsed.runId;
      const runAttempt = parsed.runAttempt;
      const runResult = await fetchRunById(config, runId, deps.fetchImpl);
      if (!runResult.ok) {
        reason = `could not query deploy-free.yml run ${runId}: ${runResult.error}`;
      } else {
        const run = runResult.run;
        if (present(run.html_url)) runUrls = [run.html_url];
        const runHeadSha = present(run.head_sha) ? String(run.head_sha) : "";
        const differs = runHeadSha && runHeadSha.toLowerCase() !== sha.toLowerCase();
        log(`canary: deploy-free.yml run ${runId} head_sha ${runHeadSha || "(none)"}${differs ? ` (differs from source sha ${sha}; workflow_run metadata sha)` : ""}`);
        if (String(run.id ?? "") !== String(runId)) {
          reason = `deploy-free.yml run ${runId} lookup returned run ${run.id ?? "(unknown)"}`;
        } else if (
          !String(run.path || "").endsWith(".github/workflows/deploy-free.yml") ||
          String(run.repository?.full_name || "").toLowerCase() !== String(config.githubRepository || "").toLowerCase()
        ) {
          reason = `deploy-free.yml run ${runId} is not a deploy-free.yml run for ${config.githubRepository} (path ${run.path || "(none)"}, repository ${run.repository?.full_name || "(none)"})`;
        } else {
          const jobsResult = await fetchRunJobs(config, runId, deps.fetchImpl);
          if (!jobsResult.ok) {
            reason = `could not query deploy-free.yml run ${runId} jobs: ${jobsResult.error}`;
          } else {
            const job = jobsResult.jobs.find((candidate) => matchesDeployFreeJob(candidate, matchCreatedOn, runAttempt));
            if (job) {
              if (isCanaryRollback) {
                log(`canary: current deployment ${depId} is a canary rollback of version ${currentVersionId} uploaded by deploy-free.yml run ${run.id ?? runId} job ${job.name ?? "(unknown)"}${job.html_url ? ` (${job.html_url})` : ""} at ${matchCreatedOn}; no alert`);
              } else {
                log(`canary: current deployment matches deploy-free.yml run ${run.id ?? runId} job ${job.name ?? "(unknown)"}${job.html_url ? ` (${job.html_url})` : ""} for source sha ${sha}`);
              }
              return;
            }
            reason = `no job execution window covers deployment created_on ${matchCreatedOn || "(unknown)"} for deploy-free.yml run ${runId} (queue time is not counted)`;
          }
        }
      }
    } else {
      const gh = await fetchDeployFreeRuns(config, sha, deps.fetchImpl);
      if (!gh.ok) {
        reason = `could not query deploy-free.yml runs: ${gh.error}`;
      } else {
        runUrls = gh.runs
          .filter((run) => present(run?.head_sha) && String(run.head_sha).toLowerCase() === sha.toLowerCase() && present(run?.html_url))
          .map((run) => run.html_url);
        const match = gh.runs.find((run) => matchesDeployFreeRun(run, sha, matchCreatedOn));
        if (match) {
          if (isCanaryRollback) {
            log(`canary: current deployment ${depId} is a canary rollback of version ${currentVersionId} uploaded by deploy-free.yml run ${match.id ?? "(unknown id)"}${match.html_url ? ` (${match.html_url})` : ""} at ${matchCreatedOn}; no alert`);
          } else {
            log(`canary: current deployment matches deploy-free.yml run ${match.id ?? "(unknown id)"}${match.html_url ? ` (${match.html_url})` : ""} for sha ${sha}`);
          }
          return;
        }
        // Legacy fallback: only handles messages without a run id; can be removed once the live version carries a run id.
        const unfiltered = await fetchDeployFreeRuns(config, null, deps.fetchImpl);
        if (!unfiltered.ok) {
          reason = `no deploy-free.yml run for sha ${sha} covers deployment created_on ${matchCreatedOn || "(unknown)"}; unfiltered run list failed: ${unfiltered.error}`;
        } else {
          const windowMatches = unfiltered.runs.filter((run) => matchesDeployFreeRun(run, run?.head_sha, matchCreatedOn));
          if (windowMatches.length === 1) {
            const windowMatch = windowMatches[0];
            if (isCanaryRollback) {
              log(`canary: current deployment ${depId} is a canary rollback of version ${currentVersionId} uploaded by deploy-free.yml run ${windowMatch.id ?? "(unknown id)"}${windowMatch.html_url ? ` (${windowMatch.html_url})` : ""} at ${matchCreatedOn} by execution window (head_sha ${windowMatch.head_sha} differs from source sha ${sha}); no alert`);
            } else {
              log(`canary: current deployment matches deploy-free.yml run ${windowMatch.id ?? "(unknown id)"}${windowMatch.html_url ? ` (${windowMatch.html_url})` : ""} by execution window (head_sha ${windowMatch.head_sha} differs from source sha ${sha})`);
            }
            return;
          }
          reason = `no deploy-free.yml run for sha ${sha} covers deployment created_on ${matchCreatedOn || "(unknown)"}${windowMatches.length > 1 ? ` (${windowMatches.length} runs matched by execution window)` : ""}`;
        }
      }
    }
  }

  const lines = [
    `${ASH_MENTION} services/free canary deployment provenance alert (${config.environment}): current deployment \`${depId}\` has Source \`${label}\` and no matching deploy-free.yml run.`,
    `Previous version: \`${currentVersionId}\``,
    `Deployment created: ${provenance.createdOn || "(unknown)"}`,
    `Deployment id: ${depId}`,
    `Reason: ${reason}`,
  ];
  if (runUrls.length > 0) lines.push(`Runs for sha ${sha}: ${runUrls.join(", ")}`);
  const text = lines.join("\n");
  if (config.noSlack) return;
  const posted = await postSlack(config.slackWebhook, text, deps.fetchImpl);
  if (!posted.posted) log(`canary: Slack post failed: ${posted.error}`);
  else log("canary: Slack provenance alert post sent to #product-eng");
}

/** Read the canary state file ({} when missing or unreadable). */
export function readStateFile(stateFile) {
  if (!present(stateFile)) return {};
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Run the whole canary: read current -> upload -> split/full -> gate -> promote + smoke or
 * rollback + Slack post. `deps` is injectable for tests (exec, fetchImpl, sleep, now, runSmoke,
 * log, sha, onCancelReady).
 */
export async function runCanary(config, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const d = {
    exec: deps.exec ?? defaultExec,
    fetchImpl,
    sleep: deps.sleep ?? defaultSleep,
    now,
    runSmoke: deps.runSmoke,
    sha: deps.sha,
    env: deps.env ?? process.env,
    gitShow: deps.gitShow,
    cwd: deps.cwd,
  };
  const runUrl = runUrlFromEnv(d.env);
  const state = { currentVersionId: null, newVersionId: null, phase: "starting", updatedAt: new Date(now()).toISOString() };
  const saveState = (patch) => {
    Object.assign(state, patch, { updatedAt: new Date(now()).toISOString() });
    writeStateFile(config, state, log);
  };

  const current = await readCurrentVersion(config, d, log);
  if (!current.ok) {
    log(`canary: ABORTING before uploading a version: the current deployment could not be read (${current.error})`);
    return { ok: false, stage: "status", error: current.error, currentVersionId: null, newVersionId: null };
  }
  const currentVersionId = current.versionId;
  saveState({ currentVersionId, phase: "current-read" });
  log(`canary: worker ${config.scriptName} (${config.environment}), config ${config.config}, api ${config.apiBase}`);
  log(`canary: old version id: ${currentVersionId ?? "(none)"}`);
  if (currentVersionId) log(`canary: rollback command: ${rollbackCommand(config, currentVersionId)}`);
  if (!config.staging && currentVersionId && current.raw !== undefined) {
    try {
      await checkDeploymentProvenance({ config, currentVersionId, raw: current.raw, deps: d, log });
    } catch (error) {
      log(`canary: WARNING: deployment provenance check failed: ${firstLine(error?.message || String(error))}`);
    }
  }

  // ENG-1275: a deploy that applies a migration the live version's code does not have cannot roll
  // back (Cloudflare refuses `versions deploy <previous>@100%` across it). Detect it BEFORE moving
  // traffic so a failed gate or smoke never attempts an impossible rollback.
  const migrationCheck = currentVersionId
    ? await resolvePendingMigrations({ config, currentVersionId, deps: d, log })
    : { known: false, blocked: false, tags: [], reason: "no current deployment" };
  const forwardFixOnly = migrationCheck.blocked === true;
  if (currentVersionId) {
    if (migrationCheck.known) {
      if (forwardFixOnly) {
        log(`canary: FORWARD-FIX ONLY: the target adds migration(s) ${migrationCheck.tags.join(", ")} the live code (${migrationCheck.liveCodeSha}) does not have; Cloudflare refuses to deploy ${currentVersionId}@100% after the migration is applied, so this run will not attempt a rollback. If the deploy fails, the new version stays live and needs a forward fix.`);
      }
    } else {
      log(`canary: pending-migration check unknown (${migrationCheck.reason}); any rollback will be verified by reading the live deployment back`);
    }
    saveState({
      migrationCheck: {
        known: migrationCheck.known,
        blocked: forwardFixOnly,
        tags: migrationCheck.tags ?? [],
        liveCodeSha: migrationCheck.liveCodeSha,
        reason: migrationCheck.reason,
      },
      forwardFixOnly,
    });
  }

  let newVersionId = null;
  let mode = config.migrationsChanged || forwardFixOnly || !currentVersionId ? "full" : "split";
  if (forwardFixOnly && !config.migrationsChanged) log(`canary: pending migration(s) ${migrationCheck.tags.join(", ")} force the full deploy path (no split)`);
  let gateSeconds = mode === "split" ? config.gateSeconds : config.fullGateSeconds;

  const notifySlack = async (outcome, { summary, failures = [], newTraffic, currentTraffic, rollback, rollbackOutcome, liveSummary, liveReadOk, probeRequestsOk, routeWarnings, smokeWarnings } = {}) => {
    if (config.noSlack) return;
    const text = buildSlackText({
      outcome,
      environment: config.environment,
      mode,
      gateSeconds,
      currentVersionId,
      newVersionId,
      failures,
      summary,
      newTraffic,
      currentTraffic,
      rollback,
      rollbackOutcome,
      liveSummary,
      liveReadOk,
      migrationTags: migrationCheck.tags ?? [],
      liveCodeSha: migrationCheck.liveCodeSha,
      runUrl,
      probeRequestsOk,
      routeWarnings,
      smokeWarnings,
    });
    const posted = await postSlack(config.slackWebhook, text, fetchImpl);
    if (!posted.posted) log(`canary: Slack post failed: ${posted.error}`);
    else log(`canary: Slack ${outcome} post sent to #product-eng`);
  };
  const notifyRollback = (info = {}) => notifySlack("rolled_back", info);

  /** Flattens a doRollback result into the fields buildSlackText reads. */
  const rollbackFields = (rollback) => {
    if (!rollback || typeof rollback !== "object") return rollback ? { rollback } : {};
    return {
      rollback: rollback.command ?? null,
      rollbackOutcome: rollback.forwardFixOnly ? "forward_fix_only" : rollback.verified ? "verified" : "failed",
      liveSummary: rollback.liveSummary,
      liveReadOk: rollback.liveReadOk,
    };
  };

  /** Reads `wrangler deployments status --json` back so every post states what is actually live. */
  const readLiveBack = async () => {
    const status = await readDeploymentStatus(config, d);
    if (!status.ok) {
      log(`canary: could not read the live deployment back (${status.error})`);
      return { readOk: false, summary: "unknown", versions: [] };
    }
    const live = parseDeploymentVersions(status.raw).filter((v) => v.percentage > 0);
    const versions = [...new Map(live.map((v) => [v.versionId, v])).values()];
    const summary = versions.length > 0 ? versions.map((v) => `${v.versionId}@${v.percentage}%`).join(", ") : "none";
    log(`canary: live deployment read back: ${summary}`);
    return { readOk: true, summary, versions };
  };

  /** A one-line summary suffix that matches the rollback result (never claims a rollback that did not happen). */
  const rollbackNote = (base, fields) =>
    fields.rollbackOutcome === "forward_fix_only"
      ? `${base} Rollback was not attempted: the deploy applies a pending migration (forward-fix only).`
      : fields.rollbackOutcome === "failed"
        ? `${base} The automatic rollback did not take effect.`
        : `${base} The deploy was rolled back automatically.`;

  const doRollback = async (reason) => {
    if (!currentVersionId) {
      log(`canary: no previous version to roll back to (${reason})`);
      return null;
    }
    const command = rollbackCommand(config, currentVersionId);
    if (forwardFixOnly) {
      log(`canary: NOT attempting rollback (${reason}): forward-fix only — the target applies migration(s) ${migrationCheck.tags.join(", ")} the live code ${migrationCheck.liveCodeSha} does not have, so Cloudflare would refuse ${currentVersionId}@100%`);
      const live = await readLiveBack();
      saveState({ phase: "forward_fix_only", liveSummary: live.summary });
      return { attempted: false, forwardFixOnly: true, command, verified: false, liveSummary: live.summary, liveReadOk: live.readOk };
    }
    saveState({ phase: "rolling_back" });
    log(`canary: rolling back to ${currentVersionId}@100%: ${command}`);
    let commandOk = false;
    let commandError = "";
    try {
      const result = await d.exec(wranglerArgs(config, ["versions", "deploy", `${currentVersionId}@100%`, "-y", "--message", `canary rollback: ${reason}`.slice(0, 120)]));
      if (result.code === 0) commandOk = true;
      else {
        commandError = firstLine(`${result.stderr || ""} ${result.stdout || ""}`, 300);
        log(`canary: ROLLBACK COMMAND FAILED (exit ${result.code}): ${commandError}`);
        log(`canary: run it by hand: ${command}`);
      }
    } catch (error) {
      commandError = firstLine(error?.message || String(error), 300);
      log(`canary: ROLLBACK COMMAND FAILED: ${commandError}`);
      log(`canary: run it by hand: ${command}`);
    }
    // ENG-1275: never assume the rollback took effect — read the live deployment back.
    const live = await readLiveBack();
    const liveOldOnly = live.readOk && live.versions.length === 1 && live.versions[0].versionId === currentVersionId && live.versions[0].percentage >= 100;
    if (commandOk && liveOldOnly) {
      log(`canary: rolled back to ${currentVersionId}@100% (live verified: ${live.summary})`);
      saveState({ phase: "rolled_back", liveSummary: live.summary });
    } else if (!commandOk && liveOldOnly) {
      log(`canary: the rollback command failed, but the live deployment reads back as ${live.summary} (previous version is live)`);
      saveState({ phase: "rolled_back", liveSummary: live.summary });
    } else if (commandOk) {
      log(`canary: ROLLBACK NOT CONFIRMED: the rollback command succeeded but the live deployment reads back as ${live.summary}, expected ${currentVersionId}@100%`);
      saveState({ phase: "rollback_unverified", liveSummary: live.summary });
    } else {
      saveState({ phase: "rollback_failed", liveSummary: live.summary });
    }
    return {
      attempted: true,
      forwardFixOnly: false,
      command,
      commandOk,
      commandError,
      verified: liveOldOnly,
      liveSummary: live.summary,
      liveReadOk: live.readOk,
    };
  };

  // ENG-803 review: a cancelled or timed-out job (SIGTERM/SIGINT) must not leave the split live.
  const cancel = { requested: false, signal: "", promise: null };
  const cancelRun = (signalName) => {
    if (cancel.promise) return cancel.promise;
    cancel.requested = true;
    cancel.signal = String(signalName || "signal");
    cancel.promise = (async () => {
      log(`canary: received ${cancel.signal}; ${forwardFixOnly ? "not rolling back (forward-fix only)" : `rolling back to ${currentVersionId ?? "(none)"}@100%`}`);
      const rollback = currentVersionId ? await doRollback(`cancelled (${cancel.signal})`) : null;
      const fields = rollbackFields(rollback);
      const base = `The job was cancelled (${cancel.signal}) during the canary.`;
      await notifySlack("cancelled", {
        summary: fields.rollbackOutcome === "forward_fix_only"
          ? `${base} Rollback was not attempted: the deploy applies a pending migration (forward-fix only).`
          : fields.rollbackOutcome === "failed"
            ? `${base} The automatic rollback did not take effect.`
            : `${base} The previous version was put back.`,
        failures: [{ check: "cancelled", detail: `received ${cancel.signal}` }],
        ...fields,
      });
    })();
    return cancel.promise;
  };
  if (typeof deps.onCancelReady === "function") deps.onCancelReady(cancelRun);
  d.isCancelled = () => cancel.requested;
  d.cancelSignal = () => cancel.signal;

  const drainDirectory = async (label) => {
    if (!(config.doDrainSeconds > 0)) return null;
    const result = await runDirectoryDrain({
      config,
      deps: { ...d, isCancelled: d.isCancelled },
      log,
      label,
      graceMs: config.doDrainSeconds * 1000,
      intervalMs: config.doCheckIntervalMs,
      maxLatencyMs: config.doDrainMaxLatencyMs,
    });
    logDirectoryResult(log, label, result);
    return result;
  };
  const warmDirectory = async (label) => {
    if (!(config.doWarmSeconds > 0)) return null;
    const result = await runDirectoryWarm({
      config,
      versionId: newVersionId,
      deps: { ...d, isCancelled: d.isCancelled },
      log,
      label,
      graceMs: config.doWarmSeconds * 1000,
      intervalMs: config.doCheckIntervalMs,
    });
    logDirectoryResult(log, label, result);
    return result;
  };

  // A split deploy uploads a version first (versions upload, then 5% split). A full deploy
  // (migrations changed, Deploy: full, full_deploy, or a bootstrap) goes live at 100% with
  // `wrangler deploy` in one step: Cloudflare refuses `versions upload` while a Durable Object
  // migration is pending (ENG-1207).
  if (mode === "split") {
    try {
      newVersionId = await uploadVersion(config, currentVersionId, d, log);
      log(`canary: uploaded new version id: ${newVersionId}`);
      saveState({ newVersionId, phase: "uploaded" });
    } catch (error) {
      const message = error?.message || String(error);
      log(`canary: upload failed: ${message}`);
      await notifySlack("upload_failed", {
        summary: "`wrangler versions upload` failed before any traffic moved (for example a Durable Object migration Cloudflare refuses to upload).",
        failures: [{ check: "upload", detail: firstLine(message, 300) }],
      });
      return { ok: false, stage: "upload", error: message, currentVersionId, newVersionId: null };
    }
    if (cancel.requested) {
      await cancelRun(cancel.signal);
      return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
    }
  }

  try {
    if (mode === "split") {
      if (currentVersionId) {
        await drainDirectory("pre-split drain");
        if (cancel.requested) {
          await cancelRun(cancel.signal);
          return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
        }
      }
      log(`canary: split deploy ${newVersionId}@5% ${currentVersionId}@95% (gate ${config.gateSeconds}s)`);
      await runSplitDeployWithRetry(config, ["versions", "deploy", `${newVersionId}@5%`, `${currentVersionId}@95%`, "-y", "--message", "canary 5% split"], d, "wrangler versions deploy (split)", log);
      log(`canary: split live; rollback command if needed: ${rollbackCommand(config, currentVersionId)}`);
      await warmDirectory("post-split warm");
      if (cancel.requested) {
        await cancelRun(cancel.signal);
        return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
      }
    } else {
      if (currentVersionId) {
        await drainDirectory("pre-full drain");
        if (cancel.requested) {
          await cancelRun(cancel.signal);
          return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
        }
      }
      const why = config.migrationsChanged ? "full deploy override (migrations changed / Deploy: full / full_deploy)" : "bootstrap (no current deployment)";
      log(`canary: full deploy (${why}; no split) with wrangler deploy (applies any pending Durable Object migration), forced-probe gate ${config.fullGateSeconds}s`);
      newVersionId = await deployVersionWithMigration(config, currentVersionId, d, log);
      log(`canary: deployed new version id: ${newVersionId}`);
      saveState({ newVersionId, phase: "deployed" });
      await warmDirectory("post-full warm");
      if (cancel.requested) {
        await cancelRun(cancel.signal);
        return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
      }
    }
    saveState({ phase: "deployed" });
  } catch (error) {
    log(`canary: deploy failed: ${error?.message || String(error)}`);
    // ENG-959: if the retry loop stopped because a cancel was requested, the cancel handler already
    // rolled back and posted; never send a second rollback or a misleading "ROLLED BACK" notice.
    if (cancel.requested) {
      await cancelRun(cancel.signal);
      return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
    }
    const rollback = await doRollback("deploy command failed");
    const fields = rollbackFields(rollback);
    await notifyRollback({
      summary: rollbackNote(`The ${mode === "split" ? "split" : "full"} deploy command failed before the gate started.`, fields),
      failures: [{ check: "deploy", detail: firstLine(error?.message || String(error), 300) }],
      ...fields,
    });
    return { ok: false, stage: "deploy", currentVersionId, newVersionId };
  }
  if (cancel.requested) {
    await cancelRun(cancel.signal);
    return { ok: false, stage: "cancelled", currentVersionId, newVersionId };
  }

  const gate = await runGate({ config, mode, currentVersionId, newVersionId, deps: d, log });
  if (gate.cancelled) {
    await cancelRun(cancel.signal || "signal");
    return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
  }
  if (!gate.ok) {
    log(`canary: GATE FAILED after ${Math.round(gate.elapsedMs / 1000)}s: ${gate.failures.map((f) => `${f.check}: ${f.detail}`).join("; ")}`);
    const rollback = await doRollback("canary gate failed");
    const fields = rollbackFields(rollback);
    await notifyRollback({
      summary: rollbackNote(`The ${mode === "split" ? `${Math.round(config.gateSeconds / 60)}-minute 5% gate` : `${Math.round(config.fullGateSeconds / 60)}-minute forced-probe gate (full deploy)`} failed.`, fields),
      failures: gate.failures,
      newTraffic: gate.newTraffic,
      currentTraffic: gate.currentTraffic,
      ...fields,
      probeRequestsOk: gate.probeOkRequests,
    });
    return { ok: false, stage: "gate", failures: gate.failures, currentVersionId, newVersionId, gate };
  }
  log(`canary: gate passed after ${Math.round(gate.elapsedMs / 1000)}s (${gate.probeRounds} probe rounds, ${gate.trafficPolls} traffic checks, ${gate.probeOkRequests} healthy probe requests excluded from the new version's count)`);

  if (cancel.requested) {
    await cancelRun(cancel.signal);
    return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
  }
  if (mode === "split") {
    await drainDirectory("pre-promote drain");
    if (cancel.requested) {
      await cancelRun(cancel.signal);
      return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
    }
    log(`canary: promoting ${newVersionId}@100%`);
    try {
      await runWrangler(config, ["versions", "deploy", `${newVersionId}@100%`, "-y", "--message", "canary promote 100%"], d, "wrangler versions deploy (promote)");
      saveState({ phase: "promoted" });
    } catch (error) {
      log(`canary: promote failed: ${error?.message || String(error)}`);
      const rollback = await doRollback("promote failed");
      const fields = rollbackFields(rollback);
      await notifyRollback({
        summary: rollbackNote("The gate passed but the promote to 100% failed.", fields),
        failures: [{ check: "promote", detail: firstLine(error?.message || String(error), 300) }],
        newTraffic: gate.newTraffic,
        currentTraffic: gate.currentTraffic,
        ...fields,
        probeRequestsOk: gate.probeOkRequests,
      });
      return { ok: false, stage: "promote", currentVersionId, newVersionId, gate };
    }
    await warmDirectory("post-promote warm");
    if (cancel.requested) {
      await cancelRun(cancel.signal);
      return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
    }
  } else {
    saveState({ phase: "promoted" });
  }
  if (mode === "split" && config.skewGraceSeconds > 0) {
    const warmup = await runSkewWarmup({
      config,
      versionId: newVersionId,
      modelList: [],
      deps: d,
      log,
      label: "promote warmup",
      graceMs: config.skewGraceSeconds * 1000,
      intervalMs: config.warmupIntervalSeconds * 1000,
    });
    log(`canary: promote warm-up ${warmup.cancelled ? "cancelled" : warmup.passed ? "passed" : "did not pass"} after ${warmup.rounds} round(s) in ${Math.round((warmup.elapsedMs ?? 0) / 1000)}s`);
  }
  if (cancel.requested) {
    await cancelRun(cancel.signal);
    return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
  }

  // ENG-977: `wrangler versions upload` + `versions deploy` does not create new zone routes from
  // the wrangler config (staging's plain `wrangler deploy` does). Sync them now that the new
  // version is at 100% — never during the 5% split, where the old version has no handler for a
  // brand-new route. Missing patterns are created; removed routes only warn.
  log("canary: syncing Workers routes from the wrangler config");
  const routes = await syncWorkerRoutes({ config, fetchImpl: d.fetchImpl, log });
  if (!routes.ok) {
    log(`canary: ROUTE SYNC FAILED: ${routes.error}`);
    const rollback = await doRollback("route sync failed after promotion");
    const fields = rollbackFields(rollback);
    await notifyRollback({
      summary: rollbackNote(`The canary passed and \`${newVersionId}\` was promoted to 100%, then syncing the Workers routes from the wrangler config failed (${routes.error}).`, fields),
      failures: [{ check: "routes", detail: firstLine(routes.error, 300) }],
      newTraffic: gate.newTraffic,
      currentTraffic: gate.currentTraffic,
      ...fields,
      probeRequestsOk: gate.probeOkRequests,
    });
    return { ok: false, stage: "routes", currentVersionId, newVersionId, gate };
  }
  if (cancel.requested) {
    await cancelRun(cancel.signal);
    return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
  }

  let smokeWarnings = [];
  if (!config.skipSmoke) {
    log("canary: running the post-deploy smoke suite");
    const smoke = runSmokeStep(config, d, log);
    if (cancel.requested) {
      await cancelRun(cancel.signal);
      return { ok: false, stage: "cancelled", currentVersionId, newVersionId, gate };
    }
    if (!smoke.ok) {
      log(`canary: SMOKE FAILED: ${smoke.detail}`);
      const rollback = await doRollback("smoke failed after promotion");
      const fields = rollbackFields(rollback);
      await notifyRollback({
        summary: rollbackNote(`The canary passed and \`${newVersionId}\` was promoted to 100%, then the post-deploy smoke suite failed (${smoke.detail}).`, fields),
        failures: [{ check: "smoke", detail: smoke.detail }],
        newTraffic: gate.newTraffic,
        currentTraffic: gate.currentTraffic,
        ...fields,
        probeRequestsOk: gate.probeOkRequests,
      });
      return { ok: false, stage: "smoke", currentVersionId, newVersionId, gate };
    }
    smokeWarnings = Array.isArray(smoke.warnings) ? smoke.warnings : [];
    if (smokeWarnings.length > 0) log(`canary: smoke passed with ${smokeWarnings.length} warning(s) (provider-side, not a deploy failure): ${smokeWarnings.join("; ")}`);
    else log("canary: smoke passed");
  }

  await notifySlack("promoted", { newTraffic: gate.newTraffic, currentTraffic: gate.currentTraffic, probeRequestsOk: gate.probeOkRequests, routeWarnings: routes.warnings, smokeWarnings });
  saveState({ phase: "done" });
  log(`canary: DONE ${newVersionId} at 100% (previous ${currentVersionId ?? "none"})`);
  return { ok: true, stage: "done", mode, currentVersionId, newVersionId, gate };
}

/**
 * Last-resort cleanup (the workflow step `if: cancelled() || failure()`): reads the live
 * deployment and, for any canary state phase short of `done` where the live version is not the
 * previous version recorded in the state file (a split left behind, or the new version alone at
 * 100% after an interrupted full or promoted run), puts the previous version back at 100%.
 * An unreadable status fails (ok: false) instead of reporting nothing to do. Posts to
 * #product-eng when it had to roll back and the canary had not already done so.
 */
export async function runCleanup(config, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const d = { exec: deps.exec ?? defaultExec, fetchImpl, log };
  const runUrl = runUrlFromEnv();
  const state = readStateFile(config.stateFile);
  const status = await readDeploymentStatus(config, d);
  if (!status.ok) {
    log(`canary cleanup: FAILED to read the deployment status (${status.error}); cannot tell which version is live, check the Worker by hand`);
    return { ok: false, rolledBack: false };
  }
  const live = parseDeploymentVersions(status.raw).filter((v) => v.percentage > 0);
  const unique = [...new Map(live.map((v) => [v.versionId, v])).values()];
  const liveSummary = unique.length > 0 ? unique.map((v) => `${v.versionId}@${v.percentage}%`).join(", ") : "none";
  if (state.phase === "done") {
    log(`canary cleanup: the canary finished (phase done; live ${liveSummary}); nothing to do`);
    return { ok: true, rolledBack: false };
  }
  const canaryStarted = present(state.currentVersionId) || present(state.newVersionId) || present(state.phase);
  if (!canaryStarted) {
    log(`canary cleanup: no canary state file (the job failed before the canary started; live ${liveSummary}); nothing to do`);
    return { ok: true, rolledBack: false };
  }
  if (unique.length === 0) {
    log("canary cleanup: the deployment status names no live version; cannot tell which version is live, check the Worker by hand");
    return { ok: false, rolledBack: false };
  }
  const target = state.currentVersionId;
  if (present(target) && unique.length === 1 && unique[0].versionId === target && unique[0].percentage >= 100) {
    log(`canary cleanup: the previous version is the only one live (${liveSummary}); nothing to do`);
    return { ok: true, rolledBack: false };
  }
  if (!present(target)) {
    log(`canary cleanup: live ${liveSummary} is not the previous version, but the state file has no previous version id; roll back by hand`);
    return { ok: false, rolledBack: false };
  }
  if (state.forwardFixOnly === true) {
    const tags = Array.isArray(state.migrationCheck?.tags) ? state.migrationCheck.tags.filter((tag) => present(tag)) : [];
    log(`canary cleanup: FORWARD-FIX ONLY — the run applies pending migration(s) ${tags.length > 0 ? tags.join(", ") : "(see the canary log)"}; NOT attempting a rollback to ${target}@100%. Live is ${liveSummary}; roll forward with a fix`);
    if (!config.noSlack && state.phase !== "forward_fix_only") {
      const text = buildSlackText({
        outcome: "rolled_back",
        environment: config.environment,
        mode: "split",
        gateSeconds: config.gateSeconds,
        currentVersionId: target,
        newVersionId: state.newVersionId ?? null,
        failures: [{ check: "cleanup", detail: "the job ended (cancelled, timed out or failed) before the canary finished while another version was live" }],
        summary: "The canary job did not finish; the cleanup step could not roll back because the deploy applies a pending Durable Object migration.",
        rollback: rollbackCommand(config, target),
        rollbackOutcome: "forward_fix_only",
        liveSummary,
        migrationTags: tags,
        liveCodeSha: state.migrationCheck?.liveCodeSha,
        runUrl,
      });
      const posted = await postSlack(config.slackWebhook, text, fetchImpl);
      if (!posted.posted) log(`canary cleanup: Slack post failed: ${posted.error}`);
      else log("canary cleanup: Slack forward-fix post sent to #product-eng");
    }
    return { ok: false, rolledBack: false, forwardFixOnly: true };
  }
  log(`canary cleanup: live ${liveSummary} (phase ${state.phase ?? "unknown"}) is not the previous version ${target}; putting ${target}@100% back`);
  const command = rollbackCommand(config, target);
  log(`canary cleanup: command: ${command}`);
  let rolledBack = false;
  let afterSummary = null;
  try {
    const result = await d.exec(wranglerArgs(config, ["versions", "deploy", `${target}@100%`, "-y", "--message", "canary cleanup rollback"]));
    if (result.code === 0) log(`canary cleanup: rollback command succeeded; reading the live deployment back`);
    else {
      log(`canary cleanup: ROLLBACK COMMAND FAILED (exit ${result.code}): ${firstLine(`${result.stderr || ""} ${result.stdout || ""}`, 300)}`);
      log(`canary cleanup: run it by hand: ${command}`);
    }
  } catch (error) {
    log(`canary cleanup: ROLLBACK COMMAND FAILED: ${error?.message || String(error)}`);
    log(`canary cleanup: run it by hand: ${command}`);
  }
  // ENG-1275: read the live deployment back; never report ROLLED BACK unless the previous version is the only one live.
  const after = await readDeploymentStatus(config, d);
  if (!after.ok) {
    log(`canary cleanup: could not read the live deployment back after the rollback attempt (${after.error}); not claiming a rollback`);
  } else {
    const afterLive = parseDeploymentVersions(after.raw).filter((v) => v.percentage > 0);
    const afterUnique = [...new Map(afterLive.map((v) => [v.versionId, v])).values()];
    afterSummary = afterUnique.length > 0 ? afterUnique.map((v) => `${v.versionId}@${v.percentage}%`).join(", ") : "none";
    rolledBack = afterUnique.length === 1 && afterUnique[0].versionId === target && afterUnique[0].percentage >= 100;
    if (rolledBack) log(`canary cleanup: rolled back to ${target}@100% (live verified: ${afterSummary})`);
    else log(`canary cleanup: ROLLBACK NOT CONFIRMED: live reads back as ${afterSummary}, expected ${target}@100%`);
  }
  if (rolledBack && !config.noSlack && state.phase !== "rolled_back") {
    const text = buildSlackText({
      outcome: "rolled_back",
      environment: config.environment,
      mode: "split",
      gateSeconds: config.gateSeconds,
      currentVersionId: target,
      newVersionId: state.newVersionId ?? null,
      failures: [{ check: "cleanup", detail: "the job ended (cancelled, timed out or failed) before the canary finished while another version was live" }],
      summary: "The canary job did not finish; the cleanup step put the previous version back at 100%.",
      rollback: command,
      rollbackOutcome: "verified",
      liveSummary: afterSummary,
      runUrl,
    });
    const posted = await postSlack(config.slackWebhook, text, fetchImpl);
    if (!posted.posted) log(`canary cleanup: Slack post failed: ${posted.error}`);
    else log("canary cleanup: Slack rollback post sent to #product-eng");
  }
  if (!rolledBack && !config.noSlack && state.phase !== "rollback_failed" && state.phase !== "rollback_unverified") {
    const text = buildSlackText({
      outcome: "rolled_back",
      environment: config.environment,
      mode: "split",
      gateSeconds: config.gateSeconds,
      currentVersionId: target,
      newVersionId: state.newVersionId ?? null,
      failures: [{ check: "cleanup", detail: "the job ended (cancelled, timed out or failed) before the canary finished while another version was live" }],
      summary: "The canary job did not finish; the automatic rollback did not take effect.",
      rollback: command,
      rollbackOutcome: "failed",
      liveSummary: afterSummary ?? "unknown",
      liveReadOk: after.ok,
      runUrl,
    });
    const posted = await postSlack(config.slackWebhook, text, fetchImpl);
    if (!posted.posted) log(`canary cleanup: Slack post failed: ${posted.error}`);
    else log("canary cleanup: Slack rollback-failed post sent to #product-eng");
  }
  return { ok: rolledBack, rolledBack };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`canary: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/canary.mjs --config=PATH [--api-base=URL] [--health-base=URL] [--migrations-changed] [--site-url=URL] [--state-file=PATH] [--skip-smoke] [--no-slack] [--bootstrap]");
    console.log("       node services/free/scripts/canary.mjs --config=PATH --cleanup --state-file=PATH");
    console.log("See the header of services/free/scripts/canary.mjs for the steps, the gate and the env vars.");
    return;
  }
  let config;
  try {
    config = readConfig(process.env, args);
  } catch (error) {
    console.error(`canary: ${error.message}`);
    process.exit(2);
  }
  if (args.cleanup) {
    const result = await runCleanup(config);
    if (!result.ok) process.exit(1);
    return;
  }
  let cancelRun = null;
  let stopping = false;
  const onSignal = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`canary: received ${signal}; rolling back and exiting`);
    const done = typeof cancelRun === "function" ? Promise.resolve(cancelRun(signal)).catch((error) => console.error(`canary: cancel handler failed: ${error?.message || String(error)}`)) : Promise.resolve();
    done.finally(() => process.exit(1));
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
  const result = await runCanary(config, { onCancelReady: (fn) => { cancelRun = fn; } });
  if (!result.ok) process.exit(1);
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`canary: ${firstLine(error?.message || String(error))}`);
    process.exit(1);
  });
}
