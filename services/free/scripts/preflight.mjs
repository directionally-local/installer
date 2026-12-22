#!/usr/bin/env node
// ENG-405: deploy preflight for services/free. Fails loudly, before any deploy, when something
// the deploy or the smoke suite needs is missing. Prints names only, never values.
//
//   node services/free/scripts/preflight.mjs --ci [--allow-no-admin]
//   node services/free/scripts/preflight.mjs --worker [--config services/free/wrangler.cloudflare.jsonc]
//
// --ci      checks the GitHub Actions secrets/vars the deploy-free workflow passes to the deploy
//           and smoke steps (each GitHub environment, staging and production, carries its own
//           values): Cloudflare credentials, the SMOKE_* credentials and the #product-eng Slack
//           webhook (PRODUCT_ENG_WEBHOOK_URL: the canary's rollback post). One admin credential
//           (SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN) is required unless --allow-no-admin
//           (the prod job: the prod smoke does no admin read for now, ENG-802).
// --worker  checks the deployed Worker has its required secrets (wrangler secret list): a missing
//           secret on a fresh Worker or after an explicit delete fails here, not hours later
//           (STATUS_PROBE_KEY and STATUS_READ_KEY were both missing silently once; ALERT_EMAIL_TO
//           silences every owner money alert).

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

/** Secrets/vars the CI deploy workflow reads from the GitHub environment (staging or production). */
export const REQUIRED_CI_VARS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "SMOKE_API_KEY", "SMOKE_FAST_API_KEY", "SMOKE_FREE_API_KEY", "SMOKE_STATUS_READ_KEY", "PRODUCT_ENG_WEBHOOK_URL"];

/** CI vars that are optional on prod (--allow-no-admin): no prod Fast test grant (ENG-802); the Free probe key warns while absent (ENG-982). */
export const PROD_OPTIONAL_CI_VARS = ["SMOKE_FAST_API_KEY", "SMOKE_FREE_API_KEY"];

/** One-of groups: the smoke suite accepts either an admin bearer or an admin refresh token. */
export const REQUIRED_CI_ONE_OF = [["SMOKE_ADMIN_REFRESH_TOKEN", "SMOKE_ADMIN_TOKEN"]];

/** Secrets the Worker itself must have. Missing ALERT_EMAIL_TO silences every owner alert. */
export const REQUIRED_WORKER_SECRETS = ["ALERT_EMAIL_TO", "STATUS_PROBE_KEY", "STATUS_READ_KEY"];

const WRANGLER = "wrangler@4.156.2";
const DEFAULT_CONFIG = "services/free/wrangler.cloudflare.jsonc";

function present(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** Names of CI secrets/vars that are missing from `env` (empty or whitespace counts as missing). */
export function ciPreflightErrors(env = {}, { allowNoAdmin = false } = {}) {
  const missing = [];
  for (const name of REQUIRED_CI_VARS) {
    if (allowNoAdmin && PROD_OPTIONAL_CI_VARS.includes(name)) continue;
    if (!present(env[name])) missing.push(name);
  }
  if (!allowNoAdmin) {
    for (const group of REQUIRED_CI_ONE_OF) {
      if (!group.some((name) => present(env[name]))) missing.push(group.join(" or "));
    }
  }
  return missing;
}

/** Names of optional CI vars missing on prod (only when allowNoAdmin is true). */
export function ciPreflightWarnings(env = {}, { allowNoAdmin = false } = {}) {
  if (!allowNoAdmin) return [];
  return PROD_OPTIONAL_CI_VARS.filter((name) => !present(env[name]));
}

/** Names of required Worker secrets missing from a `wrangler secret list --format json` answer. */
export function workerSecretErrors(secrets, required = REQUIRED_WORKER_SECRETS) {
  const names = new Set();
  for (const entry of Array.isArray(secrets) ? secrets : []) {
    if (typeof entry === "string") names.add(entry);
    else if (entry && typeof entry.name === "string") names.add(entry.name);
  }
  return required.filter((name) => !names.has(name));
}

export function parseArgs(argv) {
  const args = { ci: false, worker: false, config: DEFAULT_CONFIG, help: false, allowNoAdmin: false };
  for (const arg of argv) {
    if (arg === "--ci") args.ci = true;
    else if (arg === "--worker") args.worker = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--allow-no-admin") args.allowNoAdmin = true;
    else if (arg.startsWith("--config=")) args.config = arg.slice("--config=".length);
    else if (arg === "--config") throw new Error("pass --config=PATH");
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.help && args.ci === args.worker) throw new Error("pass exactly one of --ci or --worker");
  return args;
}

function fail(title, lines) {
  console.error(`\nPREFLIGHT FAILED (services/free): ${title}\n`);
  for (const line of lines) console.error(`  ${line}`);
  console.error("");
  process.exit(1);
}

function listWorkerSecrets(config) {
  const raw = execFileSync("npx", ["--yes", WRANGLER, "secret", "list", "-c", config, "--format", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return JSON.parse(raw);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`preflight: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/preflight.mjs --ci [--allow-no-admin] | --worker [--config=PATH]");
    return;
  }

  if (args.ci) {
    const missing = ciPreflightErrors(process.env, { allowNoAdmin: args.allowNoAdmin });
    if (missing.length > 0) {
      fail("missing CI secrets/vars in this GitHub environment", [
        ...missing.map((name) => `missing: ${name}`),
        "Set them on the GitHub environment (staging or production) or as repo secrets; this preflight prints names only.",
      ]);
    }
    for (const name of ciPreflightWarnings(process.env, { allowNoAdmin: args.allowNoAdmin })) {
      console.log(`preflight warning: ${name} is not set; the Ultra Fast check is skipped on prod (ENG-802)`);
    }
    const requiredVars = args.allowNoAdmin ? REQUIRED_CI_VARS.filter((name) => !PROD_OPTIONAL_CI_VARS.includes(name)) : REQUIRED_CI_VARS;
    console.log(`preflight ok: ${requiredVars.length} CI vars present${args.allowNoAdmin ? " (admin credential not required)" : ", admin credential present"}.`);
    return;
  }

  if (!existsSync(args.config)) fail("config not found", [`no such config: ${args.config}`]);
  let secrets;
  try {
    secrets = listWorkerSecrets(args.config);
  } catch (error) {
    fail("could not list the Worker's secrets (wrangler)", [`config: ${args.config}`, `error: ${error instanceof Error ? error.message : String(error)}`]);
  }
  const missing = workerSecretErrors(secrets);
  if (missing.length > 0) {
    fail("the Worker is missing required secret(s)", [
      `missing: ${missing.join(", ")}`,
      `Set them with: npx --yes ${WRANGLER} secret put <NAME> -c ${args.config}`,
    ]);
  }
  console.log(`preflight ok: ${REQUIRED_WORKER_SECRETS.join(", ")} present on the Worker (${args.config}).`);
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main();
}
