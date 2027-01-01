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
import { ASH_MENTION, parseDeploymentVersions, readStateFile, resolvePendingMigrations, rollbackCommand } from "./canary.mjs";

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

/** Post a staging rollback message to #product-eng unless --no-slack, appending the run URL. */
async function postSlackMessage(config, { fetchImpl, env, log }, text) {
  if (config.noSlack) return;
  const runUrl = runUrlFromEnv(env);
  const posted = await postSlack(config.slackWebhook, `${text}${runUrl ? ` Run: ${runUrl}` : ""}`, fetchImpl);
  if (!posted.posted) log(`staging rollback: Slack post failed: ${posted.error}`);
  else log("staging rollback: Slack post sent to #product-eng");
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
  // ENG-1275: a plain deploy that applies a new DO migration cannot be rolled back to the
  // recorded previous version (Cloudflare refuses it). Record that at baseline time so the
  // cleanup step does not attempt an impossible rollback.
  let migrationCheck = { known: false, blocked: false, tags: [], reason: "no live staging version" };
  if (present(previousVersionId)) {
    migrationCheck = await resolvePendingMigrations({
      config,
      currentVersionId: previousVersionId,
      deps: { fetchImpl: deps.fetchImpl ?? fetch, gitShow: deps.gitShow, cwd: deps.cwd },
      log,
    });
    if (!migrationCheck.known) log(`staging rollback: pending-migration check unknown (${migrationCheck.reason}); any rollback will be verified by reading the live deployment back`);
    else if (migrationCheck.blocked) {
      log(`staging rollback: FORWARD-FIX ONLY: this deploy adds migration(s) ${migrationCheck.tags.join(", ")} the live code (${migrationCheck.liveCodeSha}) does not have; a failed staging deploy will not be rolled back`);
    }
  }
  const state = {
    stagingPreviousVersionId: previousVersionId,
    recordedAt: new Date().toISOString(),
    forwardFixOnly: migrationCheck.blocked === true,
    ...(migrationCheck.known
      ? { migrationCheck: { known: true, blocked: migrationCheck.blocked, tags: migrationCheck.tags, liveCodeSha: migrationCheck.liveCodeSha } }
      : {}),
  };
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
    if (state.forwardFixOnly === true) {
      const tags = Array.isArray(state.migrationCheck?.tags) ? state.migrationCheck.tags.filter((tag) => present(tag)) : [];
      const tagsText = tags.length > 0 ? tags.join(", ") : "a migration the live code does not have";
      await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING): FORWARD-FIX ONLY — the deploy applies pending migration(s) ${tagsText} the live code does not have, so no rollback is attempted. The live deployment could not be read back; check staging by hand and roll forward with a fix.`);
    } else {
      await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING): ROLLBACK FAILED — the live deployment could not be read back; a failed staging deploy may be live. Check staging by hand.`);
    }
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
    await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING): ROLLBACK FAILED — live is \`${liveSummary}\`, and the state file has no previous version id; roll back by hand.`);
    return { ok: false, rolledBack: false };
  }
  if (state.forwardFixOnly === true) {
    const tags = Array.isArray(state.migrationCheck?.tags) ? state.migrationCheck.tags.filter((tag) => present(tag)) : [];
    const tagsText = tags.length > 0 ? tags.join(", ") : "a migration the live code does not have";
    log(`staging rollback: FORWARD-FIX ONLY — this deploy adds pending migration(s) ${tags.length > 0 ? tags.join(", ") : "(see the record step log)"}; NOT attempting a rollback to ${previous}@100%. Live is ${liveSummary}; roll forward with a fix`);
    await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING): FORWARD-FIX ONLY — the deploy applies pending migration(s) ${tagsText} the live code does not have, so a rollback to \`${previous}@100%\` was not attempted (Cloudflare cannot deploy it across the migration). Live is \`${liveSummary}\`; roll forward with a fix.`);
    return { ok: false, rolledBack: false, forwardFixOnly: true };
  }
  const command = rollbackCommand(config, previous);
  log(`staging rollback: live ${liveSummary} is not the previous version ${previous}; putting ${previous}@100% back`);
  log(`staging rollback: command: ${command}`);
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
    if (result.code === 0) log("staging rollback: rollback command succeeded; reading the live deployment back");
    else {
      log(`staging rollback: ROLLBACK COMMAND FAILED (exit ${result.code}): ${firstLine(`${result.stderr || ""} ${result.stdout || ""}`, 300)}`);
      log(`staging rollback: run it by hand: ${command}`);
    }
  } catch (error) {
    log(`staging rollback: ROLLBACK COMMAND FAILED: ${error?.message || String(error)}`);
    log(`staging rollback: run it by hand: ${command}`);
  }
  // ENG-1275: read the live deployment back; never report a rollback that did not take effect.
  const after = await readDeploymentStatus(config, d);
  if (!after.ok) {
    log(`staging rollback: could not read the live deployment back after the rollback attempt (${after.error}); not claiming a rollback`);
    await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING): ROLLBACK FAILED — the rollback to \`${previous}@100%\` did not take effect. Live is \`unknown\` (the live deployment could not be read back); forward fix required or restore by hand.`);
    return { ok: false, rolledBack: false };
  }
  const afterLive = liveVersions(after.raw);
  const afterSummary = afterLive.length > 0 ? afterLive.map((v) => `${v.versionId}@${v.percentage}%`).join(", ") : "none";
  const rolledBack = afterLive.length === 1 && afterLive[0].versionId === previous && afterLive[0].percentage >= 100;
  if (!rolledBack) {
    log(`staging rollback: ROLLBACK NOT CONFIRMED: live reads back as ${afterSummary}, expected ${previous}@100%`);
    await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING): ROLLBACK FAILED — the rollback to \`${previous}@100%\` did not take effect. Live is \`${afterSummary}\`; forward fix required or restore by hand.`);
    return { ok: false, rolledBack: false, liveSummary: afterSummary };
  }
  log(`staging rollback: rolled back to ${previous}@100% (live verified: ${afterSummary})`);
  await postSlackMessage(config, { fetchImpl, env, log }, `${ASH_MENTION} staging (api-staging.dl.new / STAGING) was rolled back automatically from the failed version (${liveSummary}) to \`${previous}@100%\` (live verified: \`${afterSummary}\`). The staging deploy job failed after deploying a new version; the cleanup step ran \`wrangler versions deploy ${previous}@100% -y --message "staging rollback"\` and restored the previous version.`);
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
