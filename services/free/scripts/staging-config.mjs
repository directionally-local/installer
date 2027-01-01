#!/usr/bin/env node
// ENG-405: derive the staging Worker's wrangler config from prod's, so the two can never drift.
// One source of truth: services/free/wrangler.cloudflare.jsonc. The staging copy differs only in
// what must differ:
//   - name: directionallylocal-free-staging (its own Worker, Durable Objects and data)
//   - routes: only api-staging.dl.new (no prod custom domains: admin/free.directionallylocal.com);
//     /health is its own route because the canary's forced /health probe needs it on the API host
//     (api.dl.new/health is a 301 to dl.new; prod's /health lives on free.directionallylocal.com)
//   - SITE_BASE_URL: https://staging.dl.new
//   - STATUS_PROBE_ORIGIN: https://api-staging.dl.new (the status probes call the service's own
//     public API; without this staging's probes would call api.dl.new, the production API)
//   - r2_buckets: ANALYTICS_R2 is rewritten to the staging bucket so staging events never land in
//     the prod archive (dl-analytics-raw)
// Everything else (main, compatibility_date, vars, migrations, crons, bindings) stays identical.
//
//   node services/free/scripts/staging-config.mjs [--prod=PATH] [--out=PATH]
//
// The output defaults to services/free/.wrangler.staging.jsonc (gitignored, written next to the
// prod config so `main: "src/index.ts"` resolves the same way).

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const STAGING_NAME = "directionallylocal-free-staging";
export const STAGING_SITE_URL = "https://staging.dl.new";
export const STAGING_STATUS_PROBE_ORIGIN = "https://api-staging.dl.new";
export const STAGING_SIGNIN_EMAIL_CAPTURE = "true";
/** ENG-1204: staging's 2-minute dl-test heartbeat watcher stays off (its cron must never post real #product-eng alerts); POST /admin/heartbeat/check runs on demand. */
export const STAGING_HEARTBEAT_WATCH = "false";
export const STAGING_TEST_EMAIL_ALLOWLIST = "@staging.dl.new";
/** ENG-1259: staging's own raw analytics archive, never the prod bucket. */
export const STAGING_ANALYTICS_R2_BUCKET = "dl-analytics-raw-staging";
export const STAGING_ROUTES = [
  { pattern: "api-staging.dl.new/v1/*", zone_name: "dl.new" },
  { pattern: "api-staging.dl.new/anthropic/*", zone_name: "dl.new" },
  // ENG-970: the hosted MCP endpoint, mirroring prod's api.dl.new/mcp route.
  { pattern: "api-staging.dl.new/mcp", zone_name: "dl.new" },
  { pattern: "api-staging.dl.new/health", zone_name: "dl.new" },
  // The seed timer and smoke bootstrap use the Worker's authenticated admin/web APIs.
  { pattern: "api-staging.dl.new/admin/*", zone_name: "dl.new" },
  { pattern: "api-staging.dl.new/web/*", zone_name: "dl.new" },
];

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROD_CONFIG = join(HERE, "..", "wrangler.cloudflare.jsonc");
export const DEFAULT_OUT = join(HERE, "..", ".wrangler.staging.jsonc");

/** The staging config derived from the prod config object. Does not mutate `prod`. */
export function stagingConfig(prod) {
  if (!prod || typeof prod !== "object") throw new Error("prod config is not an object");
  if (!prod.name) throw new Error("prod config has no name");
  if (!prod.vars || typeof prod.vars !== "object") throw new Error("prod config has no vars");
  const out = structuredClone(prod);
  out.name = STAGING_NAME;
  out.routes = STAGING_ROUTES.map((route) => ({ ...route }));
  // Staging-only test identity and sign-in email capture; prod must never carry these
  // (config.ts refuses SIGNIN_EMAIL_CAPTURE outside SITE_BASE_URL https://staging.dl.new).
  out.vars = {
    ...out.vars,
    SITE_BASE_URL: STAGING_SITE_URL,
    STATUS_PROBE_ORIGIN: STAGING_STATUS_PROBE_ORIGIN,
    SIGNIN_EMAIL_CAPTURE: STAGING_SIGNIN_EMAIL_CAPTURE,
    HEARTBEAT_WATCH: STAGING_HEARTBEAT_WATCH,
    PILOT_SIGNUP: "1",
    PILOT_EMAILS: STAGING_TEST_EMAIL_ALLOWLIST,
    E2E_ALLOWLIST: STAGING_TEST_EMAIL_ALLOWLIST,
  };
  if (Array.isArray(out.r2_buckets)) {
    out.r2_buckets = out.r2_buckets.map((bucket) => (bucket && bucket.binding === "ANALYTICS_R2" ? { ...bucket, bucket_name: STAGING_ANALYTICS_R2_BUCKET } : bucket));
  }
  out.workers_dev = false;
  return out;
}

/** Problems with a derived staging config (empty = ok). Used by the workflow's dry-run and tests. */
export function stagingConfigErrors(config) {
  const errors = [];
  if (!config || typeof config !== "object") return ["staging config is not an object"];
  if (config.name !== STAGING_NAME) errors.push(`name is ${JSON.stringify(config.name)}, expected ${JSON.stringify(STAGING_NAME)}`);
  if (config.vars?.SITE_BASE_URL !== STAGING_SITE_URL) errors.push(`vars.SITE_BASE_URL is ${JSON.stringify(config.vars?.SITE_BASE_URL)}, expected ${JSON.stringify(STAGING_SITE_URL)}`);
  if (config.vars?.STATUS_PROBE_ORIGIN !== STAGING_STATUS_PROBE_ORIGIN) errors.push(`vars.STATUS_PROBE_ORIGIN is ${JSON.stringify(config.vars?.STATUS_PROBE_ORIGIN)}, expected ${JSON.stringify(STAGING_STATUS_PROBE_ORIGIN)}`);
  if (config.vars?.SIGNIN_EMAIL_CAPTURE !== STAGING_SIGNIN_EMAIL_CAPTURE) errors.push(`vars.SIGNIN_EMAIL_CAPTURE is ${JSON.stringify(config.vars?.SIGNIN_EMAIL_CAPTURE)}, expected ${JSON.stringify(STAGING_SIGNIN_EMAIL_CAPTURE)}`);
  if (config.vars?.HEARTBEAT_WATCH !== STAGING_HEARTBEAT_WATCH) errors.push(`vars.HEARTBEAT_WATCH is ${JSON.stringify(config.vars?.HEARTBEAT_WATCH)}, expected ${JSON.stringify(STAGING_HEARTBEAT_WATCH)}`);
  if (config.vars?.PILOT_SIGNUP !== "1") errors.push(`vars.PILOT_SIGNUP is ${JSON.stringify(config.vars?.PILOT_SIGNUP)}, expected "1"`);
  if (config.vars?.PILOT_EMAILS !== STAGING_TEST_EMAIL_ALLOWLIST) errors.push(`vars.PILOT_EMAILS is ${JSON.stringify(config.vars?.PILOT_EMAILS)}, expected ${JSON.stringify(STAGING_TEST_EMAIL_ALLOWLIST)}`);
  if (config.vars?.E2E_ALLOWLIST !== STAGING_TEST_EMAIL_ALLOWLIST) errors.push(`vars.E2E_ALLOWLIST is ${JSON.stringify(config.vars?.E2E_ALLOWLIST)}, expected ${JSON.stringify(STAGING_TEST_EMAIL_ALLOWLIST)}`);
  const routes = Array.isArray(config.routes) ? config.routes : [];
  if (JSON.stringify(routes) !== JSON.stringify(STAGING_ROUTES)) errors.push(`routes are ${JSON.stringify(routes)}, expected only ${JSON.stringify(STAGING_ROUTES)}`);
  const custom = routes.filter((route) => route && route.custom_domain);
  if (custom.length > 0) errors.push(`staging must not claim prod custom domains: ${custom.map((route) => route.pattern).join(", ")}`);
  const r2 = Array.isArray(config.r2_buckets) ? config.r2_buckets : [];
  const analyticsR2 = r2.find((bucket) => bucket && bucket.binding === "ANALYTICS_R2");
  if (!analyticsR2) errors.push("r2_buckets has no ANALYTICS_R2 binding");
  else if (analyticsR2.bucket_name !== STAGING_ANALYTICS_R2_BUCKET) errors.push(`ANALYTICS_R2 bucket is ${JSON.stringify(analyticsR2.bucket_name)}, expected ${JSON.stringify(STAGING_ANALYTICS_R2_BUCKET)}`);
  if (config.workers_dev !== false) errors.push("workers_dev must be false");
  return errors;
}

export function parseArgs(argv) {
  const args = { prod: DEFAULT_PROD_CONFIG, out: DEFAULT_OUT, help: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--prod=")) args.prod = arg.slice("--prod=".length);
    else if (arg.startsWith("--out=")) args.out = arg.slice("--out=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`staging-config: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/staging-config.mjs [--prod=PATH] [--out=PATH]");
    return;
  }
  const prod = JSON.parse(readFileSync(args.prod, "utf8"));
  const config = stagingConfig(prod);
  const errors = stagingConfigErrors(config);
  if (errors.length > 0) {
    console.error(`staging-config: refusing to write an invalid staging config: ${errors.join("; ")}`);
    process.exit(1);
  }
  writeFileSync(args.out, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`staging config written: ${args.out} (${config.name}, ${config.routes.map((route) => route.pattern).join(", ")})`);
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main();
}
