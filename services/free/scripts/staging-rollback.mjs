#!/usr/bin/env node
// ENG-999: automatic rollback of a failed plain staging deploy.
//
//   node services/free/scripts/staging-rollback.mjs --config=PATH --state-file=PATH --record
//   node services/free/scripts/staging-rollback.mjs --config=PATH --state-file=PATH [--rollback] [--no-slack]
//
// --record reads the live staging version (`wrangler deployments status --json`) and writes
// { stagingPreviousVersionId, recordedAt } to the state file before the plain deploy. It fails
// closed when the status cannot be read; a first-ever deploy records null.
//
// --rollback (the default) reads the state file and the live deployment. If the live version is
// still the recorded previous version it does nothing. If the recorded previous id is null it
// fails loudly (roll back by hand). Otherwise it runs
// `wrangler versions deploy <previous>@100% -y --message "staging rollback"`, and on success
// posts to #product-eng unless --no-slack. Slack failures are logged, not fatal.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { ASH_MENTION, parseDeploymentVersions, readStateFile, rollbackCommand } from "./canary.mjs";

function present(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function boolOption(value) {
  if (typeof value === "boolean") return value;
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

function firstLine(value, max = 140) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function parseArgs(argv) {
  const args = {
    config: "services/free/.wrangler.staging.jsonc",
    stateFile: undefined,
    record: false,
    rollback: false,
    noSlack: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--record") args.record = true;
    else if (arg === "--rollback") args.rollback = true;
    else if (arg === "--no-slack") args.noSlack = true;
    else if (arg.startsWith("--config=")) args.config = arg.slice("--config=".length);
    else if (arg.startsWith("--state-file=")) args.stateFile = arg.slice("--state-file=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (args.record && args.rollback) throw new Error("choose one of --record or --rollback");
  return args;
}

export function readConfig(env = process.env, args = parseArgs([])) {
  return {
    config: args.config,
    wrangler: present(env.WRANGLER) ? String(env.WRANGLER).trim() : "wrangler@4.156.2",
    stateFile: args.stateFile || String(env.STAGING_ROLLBACK_STATE_FILE ?? "").trim(),
    slackWebhook: String(env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL ?? "").trim(),
    noSlack: args.noSlack || boolOption(env.STAGING_ROLLBACK_NO_SLACK),
    accountId: String(env.CLOUDFLARE_ACCOUNT_ID ?? "").trim(),
    apiToken: String(env.CLOUDFLARE_API_TOKEN ?? "").trim(),
  };
}

function defaultExec(args, { env = process.env } = {}) {
  const result = spawnSync("npx", args, { encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

function wranglerArgs(config, rest) {
  return ["--yes", config.wrangler, ...rest, "-c", config.config];
}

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

function liveVersions(raw) {
  const live = parseDeploymentVersions(raw).filter((v) => v.percentage > 0);
  return [...new Map(live.map((v) => [v.versionId, v])).values()];
}

function runUrlFromEnv(env = process.env) {
  return env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined;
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

/** Record the live staging version before a plain deploy. */
export async function recordStagingBaseline(config, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const d = { exec: deps.exec ?? defaultExec };
  if (!present(config.stateFile)) {
    log("staging rollback: no state file configured; cannot record the staging baseline");
    return { ok: false, error: "no state file configured" };
  }
  const status = await readDeploymentStatus(config, d);
  if (!status.ok) {
    log(`staging rollback: FAILED to read the deployment status (${status.error}); refusing to record a baseline`);
    return { ok: false, error: status.error };
  }
  const live = liveVersions(status.raw);
  let previousVersionId = null;
  if (live.length === 0) {
    log("staging rollback: the deployment status names no live version (first-ever deploy); recording null");
  } else {
    let best = live[0];
    for (const candidate of live) if (candidate.percentage > best.percentage) best = candidate;
    previousVersionId = best.versionId;
  }
  const state = { stagingPreviousVersionId: previousVersionId, recordedAt: new Date().toISOString() };
  try {
    writeFileSync(config.stateFile, JSON.stringify(state, null, 2));
  } catch (error) {
    log(`staging rollback: could not write state file ${config.stateFile}: ${firstLine(error?.message || String(error))}`);
    return { ok: false, error: error?.message || String(error) };
  }
  log(`staging rollback: recorded staging baseline ${previousVersionId ?? "none"} in ${config.stateFile}`);
  return { ok: true, previousVersionId };
}

/** Roll staging back to the recorded previous version after a failed plain deploy. */
export async function runStagingRollback(config, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const d = { exec: deps.exec ?? defaultExec };
  const env = deps.env ?? process.env;
  const state = readStateFile(config.stateFile);
  if (!Object.prototype.hasOwnProperty.call(state, "stagingPreviousVersionId")) {
    log("staging rollback: no staging baseline recorded; nothing to do");
    return { ok: true, rolledBack: false };
  }
  const status = await readDeploymentStatus(config, d);
  if (!status.ok) {
    log(`staging rollback: FAILED to read the deployment status (${status.error}); cannot tell which version is live, check the Worker by hand`);
    return { ok: false, rolledBack: false, error: status.error };
  }
  const live = liveVersions(status.raw);
  const liveSummary = live.length > 0 ? live.map((v) => `${v.versionId}@${v.percentage}%`).join(", ") : "none";
  const previous = state.stagingPreviousVersionId;
  if (present(previous) && live.length === 1 && live[0].versionId === previous && live[0].percentage >= 100) {
    log(`staging rollback: the previous version is the only one live (${liveSummary}); nothing to do`);
    return { ok: true, rolledBack: false };
  }
  if (!present(previous)) {
    log(`staging rollback: live ${liveSummary} is not the previous version, but the state file has no previous version id; roll back by hand`);
    return { ok: false, rolledBack: false };
  }
  const command = rollbackCommand(config, previous);
  log(`staging rollback: live ${liveSummary} is not the previous version ${previous}; putting ${previous}@100% back`);
  log(`staging rollback: command: ${command}`);
  let rolledBack = false;
  try {
    const result = await d.exec([
      "--yes",
      config.wrangler,
      "versions",
      "deploy",
      `${previous}@100%`,
      "-y",
      "-c",
      config.config,
      "--message",
      "staging rollback",
    ]);
    if (result.code === 0) {
      rolledBack = true;
      log(`staging rollback: rolled back to ${previous}@100%`);
    } else {
      log(`staging rollback: ROLLBACK COMMAND FAILED (exit ${result.code}): ${firstLine(`${result.stderr || ""} ${result.stdout || ""}`, 300)}`);
      log(`staging rollback: run it by hand: ${command}`);
    }
  } catch (error) {
    log(`staging rollback: ROLLBACK COMMAND FAILED: ${error?.message || String(error)}`);
    log(`staging rollback: run it by hand: ${command}`);
  }
  if (!rolledBack) return { ok: false, rolledBack: false };
  if (!config.noSlack) {
    const runUrl = runUrlFromEnv(env);
    const text = `${ASH_MENTION} staging (api-staging.dl.new / STAGING) was rolled back automatically from the failed version (${liveSummary}) to \`${previous}@100%\`. The staging deploy job failed after deploying a new version; the cleanup step ran \`wrangler versions deploy ${previous}@100% -y --message "staging rollback"\` and restored the previous version.${runUrl ? ` Run: ${runUrl}` : ""}`;
    const posted = await postSlack(config.slackWebhook, text, fetchImpl);
    if (!posted.posted) log(`staging rollback: Slack post failed: ${posted.error}`);
    else log("staging rollback: Slack rollback post sent to #product-eng");
  }
  return { ok: true, rolledBack: true };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`staging rollback: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/staging-rollback.mjs --config=PATH --state-file=PATH --record");
    console.log("       node services/free/scripts/staging-rollback.mjs --config=PATH --state-file=PATH [--rollback] [--no-slack]");
    console.log("See the header of services/free/scripts/staging-rollback.mjs for the steps and the env vars.");
    return;
  }
  let config;
  try {
    config = readConfig(process.env, args);
  } catch (error) {
    console.error(`staging rollback: ${error.message}`);
    process.exit(2);
  }
  const result = args.record ? await recordStagingBaseline(config) : await runStagingRollback(config);
  if (!result.ok) process.exit(1);
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`staging rollback: ${firstLine(error?.message || String(error))}`);
    process.exit(1);
  });
}
