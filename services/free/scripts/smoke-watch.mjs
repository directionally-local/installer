#!/usr/bin/env node
// ENG-828 prod smoke watch. Runs on dl-test from dl-smoke-prod.timer every 15 minutes against
// prod (read-only) using smoke.mjs. Posts to #product-eng ONLY when a run first fails and when
// it recovers, deduped via a state file; a failed Slack post is retried on the next run (both
// the failure alert and the recovery message). Prints every check with its id/route/status/latency
// to stdout/journald. Never prints credentials. Forced-failure test mode must be safe: it requires
// --thread-ts so a forced test can never post as a real top-level alert, and it prefixes every
// message with "TEST (not real): " and never mentions anyone. The test flag is persisted in the
// state file (state.test) so a recovery run after a forced-failure test stays test-prefixed and
// mention-free even without --force-fail-for-test.
//
//   node services/free/scripts/smoke-watch.mjs [--state-file=PATH] [--channel=ID] [--thread-ts=TS]
//     [--slack-token-file=PATH] [--force-fail-for-test] [--json]
//
// Env:
//   SMOKE_WATCH_STATE_FILE (default /var/lib/dl-smoke-prod/state.json)
//   SMOKE_WATCH_CHANNEL (default #product-eng C0CN7NFBH96)
//   SMOKE_WATCH_THREAD_TS (optional thread to post into)
//   SMOKE_WATCH_SLACK_TOKEN | SMOKE_WATCH_SLACK_TOKEN_FILE (never printed)
//   plus every SMOKE_* variable smoke.mjs reads.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs, readConfig, runSmoke } from "./smoke.mjs";

/** Defaults for the prod smoke watch (channel is #product-eng). */
export const WATCH_DEFAULTS = {
  channel: "C0CN7NFBH96",
  stateFile: "/var/lib/dl-smoke-prod/state.json",
  threadTs: "",
  ashMention: "<@U0CM8BFKG85>",
};

const MAX_MESSAGE_CHARS = 3500;

function firstLine(value, max = 160) {
  const line = String(value ?? "").split(/\r?\n/)[0] ?? "";
  return line.length > max ? line.slice(0, max) : line;
}

function defaultState() {
  return { ok: null, failing: [], lastRun: null, lastOk: null, alerted: false, alertedAt: null, downSince: null, test: false };
}

function normalizeState(state) {
  const base = defaultState();
  if (!state || typeof state !== "object" || Array.isArray(state)) return base;
  return {
    ok: typeof state.ok === "boolean" ? state.ok : null,
    failing: Array.isArray(state.failing) ? state.failing.filter((name) => typeof name === "string") : [],
    lastRun: typeof state.lastRun === "string" ? state.lastRun : null,
    lastOk: typeof state.lastOk === "string" ? state.lastOk : null,
    alerted: state.alerted === true,
    alertedAt: typeof state.alertedAt === "string" ? state.alertedAt : null,
    downSince: typeof state.downSince === "string" ? state.downSince : null,
    test: state.test === true,
  };
}

/** Parse argv for the watch CLI. Only the flags this script owns. */
export function parseWatchArgs(argv) {
  const args = {
    stateFile: undefined,
    channel: undefined,
    threadTs: undefined,
    slackTokenFile: undefined,
    forceFailForTest: false,
    json: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--force-fail-for-test") args.forceFailForTest = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--state-file=")) args.stateFile = arg.slice("--state-file=".length);
    else if (arg.startsWith("--channel=")) args.channel = arg.slice("--channel=".length);
    else if (arg.startsWith("--thread-ts=")) args.threadTs = arg.slice("--thread-ts=".length);
    else if (arg.startsWith("--slack-token-file=")) args.slackTokenFile = arg.slice("--slack-token-file=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (args.forceFailForTest && !args.threadTs) {
    throw new Error("--force-fail-for-test requires --thread-ts (a forced test must never post as a real top-level alert)");
  }
  return args;
}

/** The watch configuration from env + argv. The Slack token stays in memory and is never logged. */
export function readWatchConfig(env = process.env, args = parseWatchArgs([])) {
  const stateFile = args.stateFile || env.SMOKE_WATCH_STATE_FILE || WATCH_DEFAULTS.stateFile;
  const channel = args.channel || env.SMOKE_WATCH_CHANNEL || WATCH_DEFAULTS.channel;
  const threadTs = args.threadTs || env.SMOKE_WATCH_THREAD_TS || "";
  const slackTokenFile = args.slackTokenFile || env.SMOKE_WATCH_SLACK_TOKEN_FILE || "";
  let slackToken = String(env.SMOKE_WATCH_SLACK_TOKEN ?? "").trim();
  if (!slackToken && slackTokenFile) {
    try {
      slackToken = readFileSync(slackTokenFile, "utf8").trim();
    } catch {
      slackToken = "";
    }
  }
  return {
    stateFile,
    channel,
    threadTs,
    slackTokenFile,
    slackToken,
    forceFailForTest: args.forceFailForTest === true,
    prefix: args.forceFailForTest === true ? "TEST (not real): " : "",
    smoke: readConfig(env, parseArgs([])),
  };
}

/** A Slack chat.postMessage poster. Returns true only when Slack accepted the message; never logs the token. */
export function defaultSlackPoster({ token, fetchImpl = fetch }) {
  return async (text, { channel, threadTs }) => {
    try {
      const response = await fetchImpl("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel, text, unfurl_links: false, ...(threadTs ? { thread_ts: threadTs } : {}) }),
        signal: AbortSignal.timeout(15_000),
      });
      let body;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      return response.ok === true && body?.ok === true;
    } catch {
      return false;
    }
  };
}

/** Read the watch state file. Missing or corrupt files fall back to the default state. */
export function readState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return normalizeState(parsed);
  } catch {
    return defaultState();
  }
}

/** Write the watch state atomically (mkdir -p, temp file, rename). Throws on failure. */
export function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // the temp file may not exist
    }
    throw error;
  }
}

/** Human check lines, matching smoke.mjs: PASS|FAIL for checks, WARN|SKIP for skipped. */
export function formatCheckLines(result) {
  const lines = [];
  for (const check of Array.isArray(result?.checks) ? result.checks : []) {
    lines.push(`${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`);
  }
  for (const skip of Array.isArray(result?.skipped) ? result.skipped : []) {
    lines.push(`${String(skip.detail).startsWith("WARNING") ? "WARN" : "SKIP"} ${skip.name}: ${skip.detail}`);
  }
  return lines;
}

function capText(text, max = MAX_MESSAGE_CHARS) {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

async function postMessage(poster, text, config) {
  try {
    return (await poster(text, { channel: config.channel, threadTs: config.threadTs || undefined })) === true;
  } catch {
    return false;
  }
}

/**
 * Run the smoke suite once and apply the failure/recovery transition. Returns the smoke result,
 * the computed ok flag, the next state and the messages attempted (with posted true/false).
 */
export async function runWatch({ config, state, runSmokeImpl = runSmoke, fetchImpl = fetch, now = Date.now, clock, slack } = {}) {
  const prev = normalizeState(state);
  const nowMs = now();
  const iso = new Date(nowMs).toISOString();

  let result;
  try {
    result = await runSmokeImpl(config.smoke, { fetchImpl, now: nowMs, clock });
  } catch (error) {
    result = {
      ok: false,
      checks: [{ name: "smoke-watch:run", ok: false, detail: firstLine(error?.message || String(error), 160) }],
      skipped: [],
    };
  }
  if (!result || typeof result !== "object") {
    result = { ok: false, checks: [{ name: "smoke-watch:run", ok: false, detail: "smoke run returned no result" }], skipped: [] };
  }
  if (!Array.isArray(result.checks)) result = { ...result, checks: [] };
  if (!Array.isArray(result.skipped)) result = { ...result, skipped: [] };

  if (config.forceFailForTest) {
    result = {
      ...result,
      checks: [...result.checks, { name: "test:forced", ok: false, detail: "forced failure for acceptance test (ENG-828)" }],
    };
  }

  const ok = result.ok === true && result.checks.length > 0 && result.checks.every((check) => check.ok);
  const passed = result.checks.filter((check) => check.ok).length;
  const failed = result.checks.length - passed;
  const failing = result.checks.filter((check) => !check.ok).map((check) => `\`${check.name}\`: ${check.detail}`);

  const testMode = config.forceFailForTest === true || prev.test === true;
  const prefix = testMode ? "TEST (not real): " : (config.prefix || "");

  const next = {
    ...prev,
    ok,
    failing: result.checks.filter((check) => !check.ok).map((check) => check.name),
    lastRun: iso,
    lastOk: ok ? iso : prev.lastOk,
    test: false,
  };

  const messages = [];
  const poster = typeof slack === "function" ? slack : defaultSlackPoster({ token: config.slackToken });

  if (!ok) {
    next.test = testMode;
    if (!prev.alerted) {
      const mention = !testMode && prefix === "" ? `${WATCH_DEFAULTS.ashMention} ` : "";
      const header = `${prefix}${mention}prod smoke FAILING at ${iso}: ${failed} failed, ${passed} passed.`;
      const text = capText([header, ...failing.map((line) => `- ${line}`)].join("\n"));
      const posted = await postMessage(poster, text, config);
      messages.push({ kind: "failure", text, posted });
      if (posted) {
        next.alerted = true;
        next.alertedAt = iso;
        next.downSince = prev.downSince || iso;
      }
    }
  } else if (ok && prev.alerted) {
    const downSince = prev.downSince || iso;
    const downSinceMs = Date.parse(downSince);
    const downMinutes = Number.isFinite(downSinceMs) ? Math.max(0, Math.round((nowMs - downSinceMs) / 60_000)) : 0;
    const text = `${prefix}prod smoke recovered at ${iso}: all ${result.checks.length} checks passed (was failing ${downMinutes}m since ${downSince}).`;
    const posted = await postMessage(poster, text, config);
    messages.push({ kind: "recovery", text, posted });
    if (posted) {
      next.alerted = false;
      next.alertedAt = null;
      next.downSince = null;
      next.test = false;
    } else {
      next.test = testMode;
    }
  }

  return { result, ok, state: next, messages };
}

async function main() {
  let args;
  try {
    args = parseWatchArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`smoke-watch: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/smoke-watch.mjs [--state-file=PATH] [--channel=ID] [--thread-ts=TS] [--slack-token-file=PATH] [--force-fail-for-test] [--json]");
    console.log("See the header of services/free/scripts/smoke-watch.mjs for the env vars and behavior.");
    return;
  }
  const config = readWatchConfig(process.env, args);
  const state = readState(config.stateFile);
  const watch = await runWatch({ config, state });
  const passed = watch.result.checks.filter((check) => check.ok).length;
  const failed = watch.result.checks.length - passed;
  if (args.json) {
    console.log(JSON.stringify({ ok: watch.ok, checks: watch.result.checks, skipped: watch.result.skipped, state: watch.state, messages: watch.messages }, null, 2));
  } else {
    for (const line of formatCheckLines(watch.result)) console.log(line);
    console.log(`smoke-watch: ${watch.ok ? "ok" : "FAIL"} ${passed} passed, ${failed} failed, posted ${watch.messages.length} message(s)`);
  }
  let exitCode = 0;
  if (watch.messages.some((message) => message.posted !== true)) exitCode = 1;
  try {
    writeState(config.stateFile, watch.state);
  } catch (error) {
    console.error(`smoke-watch: failed to write state: ${firstLine(error?.message || String(error))}`);
    exitCode = 1;
  }
  if (exitCode !== 0) process.exit(exitCode);
}

// Only run the CLI when executed directly (the tests import this module).
const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`smoke-watch: ${firstLine(error?.message || String(error))}`);
    process.exit(1);
  });
}
