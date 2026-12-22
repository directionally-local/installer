#!/usr/bin/env node
// ENG-962: resolve and guard the deploy target for services/free before any staging/prod work.
//
// On workflow_run events GITHUB_SHA / run metadata head_sha is the current default-branch tip,
// but event.workflow_run.head_sha is the triggering CI push run's commit, which can be an older,
// superseded main commit when merges land close together. Run 50750845139 checked out 6a0ffea2
// while main had moved to 9fd97e3e, spending staging and a prod canary on old code.
//
// This script runs in the changes job (full history checked out) and decides:
//   - workflow_dispatch: deploy HEAD, always run.
//   - workflow_run: fetch origin/main and compare HEAD with the current main tip.
//       * HEAD == tip: deploy HEAD; run only when the commit touches deploy paths.
//       * HEAD is an ancestor of tip: if newer commits touch deploy paths, skip (their own deploy
//         run covers it); otherwise deploy the tip, counting the event head's own deploy changes.
//       * HEAD is not an ancestor of tip (or ancestry unknown): skip.
//   - A failure to fetch origin/main or determine ancestry is FATAL (exit non-zero): the changes
//     job must not go green while silently dropping the deploy. The "superseded" skip (newer
//     commits touch deploy paths; their own run deploys them) stays green, as does a current-tip
//     commit that touches no deploy paths.
//   - migrations: true when the wrangler config's migrations changed, when the base/config is
//     unknown, or when the full-deploy escape hatch is requested (dispatch input or commit trailer).
//
// Outputs are always written: run=true|false, target=<sha>, migrations=true|false.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

/** Paths whose change can affect the services/free Worker deploy. */
export const DEPLOY_PATH_PATTERN = "^(services/free/|services/shared/|package\\.json$|package-lock\\.json$|tsconfig[^/]*\\.json$|\\.github/workflows/deploy-free\\.yml$)";

const DEPLOY_PATH_RE = new RegExp(DEPLOY_PATH_PATTERN);
const WRANGLER_CONFIG_PATH = "services/free/wrangler.cloudflare.jsonc";
const FULL_DEPLOY_TRAILER_RE = /^deploy:\s*full\s*$/im;

/** True when a repo-relative path is one whose change should trigger a deploy. */
export function pathTouchesDeploy(file) {
  return typeof file === "string" && DEPLOY_PATH_RE.test(file);
}

/** True when any of the given repo-relative paths touches a deploy path. */
export function anyTouchesDeploy(files) {
  return (Array.isArray(files) ? files : []).some(pathTouchesDeploy);
}

/**
 * Pure target decision. Inputs are the event name, the checked-out head, the current main tip,
 * the head's first parent, whether head is an ancestor of tip, and the relevant changed-file lists.
 */
export function chooseTarget({
  eventName = "",
  head,
  tip = null,
  headParent = null,
  headIsAncestor = false,
  newerChanged = [],
  changed = [],
} = {}) {
  if (eventName === "workflow_dispatch") {
    return {
      target: head,
      base: headParent || null,
      run: true,
      skip: false,
      fatal: false,
      reason: "workflow_dispatch",
      log: [`workflow_dispatch: deploying HEAD ${head}`],
    };
  }

  if (!tip) {
    return {
      target: head,
      base: headParent || null,
      run: false,
      skip: true,
      fatal: true,
      reason: "no-tip",
      log: ["could not resolve origin/main; skipping deploy (fatal: the deploy is not silently dropped)"],
    };
  }

  if (head === tip) {
    const base = headParent || null;
    const run = base == null ? true : anyTouchesDeploy(changed);
    return {
      target: head,
      base,
      run,
      skip: false,
      fatal: false,
      reason: "current",
      log: [`main tip is ${tip}; deploying HEAD ${head}`],
    };
  }

  if (headIsAncestor) {
    if (anyTouchesDeploy(newerChanged)) {
      return {
        target: head,
        base: headParent || null,
        run: false,
        skip: true,
        fatal: false,
        reason: "superseded",
        log: [`superseded by ${tip}: newer commits touch deploy paths; their own deploy run covers it`],
      };
    }
    const base = headParent || null;
    const run = base == null ? true : anyTouchesDeploy(changed);
    return {
      target: tip,
      base,
      run,
      skip: false,
      fatal: false,
      reason: "moved-non-deploy",
      log: [`main moved from ${head} to ${tip} without touching deploy paths; deploying ${tip}`],
    };
  }

  return {
    target: head,
    base: headParent || null,
    run: false,
    skip: true,
    fatal: true,
    reason: "not-ancestor",
    log: [`${head} is not an ancestor of ${tip} (or ancestry unknown); skipping deploy (fatal: the deploy is not silently dropped)`],
  };
}

/**
 * Pure full decision: target choice plus the migrations/full-deploy flag. `migrationsChanged` is
 * null when the base or wrangler config is missing/unparseable (unknown => true).
 */
export function decideDeploy({
  eventName = "",
  head,
  tip = null,
  headParent = null,
  headIsAncestor = false,
  newerChanged = [],
  changed = [],
  fullDeployInput = "",
  targetMessage = "",
  migrationsChanged = null,
} = {}) {
  const choice = chooseTarget({ eventName, head, tip, headParent, headIsAncestor, newerChanged, changed });
  const log = [...choice.log];

  if (choice.skip) {
    return {
      run: false,
      target: choice.target,
      migrations: false,
      base: choice.base,
      skip: true,
      fatal: choice.fatal === true,
      reason: choice.reason,
      log,
    };
  }

  let migrations;
  if (choice.base == null || migrationsChanged == null) {
    migrations = true;
    log.push("migrations: unknown (missing base or wrangler config); forcing full deploy");
  } else {
    migrations = migrationsChanged === true;
  }

  if (fullDeployInput === "true") {
    migrations = true;
    log.push("full deploy override: workflow_dispatch full_deploy=true");
  }
  if (FULL_DEPLOY_TRAILER_RE.test(targetMessage || "")) {
    migrations = true;
    log.push("full deploy override: Deploy: full commit trailer");
  }

  return {
    run: choice.run,
    target: choice.target,
    migrations,
    base: choice.base,
    skip: false,
    fatal: false,
    reason: choice.reason,
    log,
  };
}

function git(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const stderr = error && error.stderr ? String(error.stderr).trim() : "";
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
  }
}

function diffNames(cwd, from, to) {
  const out = git(cwd, ["diff", "--name-only", from, to], { allowFailure: true });
  if (!out) return [];
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function isAncestor(cwd, ancestor, descendant) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
    return true;
  } catch (error) {
    if (error && error.status === 1) return false;
    return null;
  }
}

function readWranglerConfig(cwd, rev) {
  try {
    const raw = execFileSync("git", ["show", `${rev}:${WRANGLER_CONFIG_PATH}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeOutputs(decision, env) {
  const lines = [`run=${decision.run}`, `target=${decision.target}`, `migrations=${decision.migrations}`];
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  } else {
    console.log(JSON.stringify({ run: decision.run, target: decision.target, migrations: decision.migrations }));
  }
}

/** Resolve the deploy target in `cwd`, log the decision, and write the GitHub Actions outputs. */
export function runDeployTarget({ cwd = process.cwd(), env = process.env } = {}) {
  const eventName = env.GITHUB_EVENT_NAME || "";
  const fullDeployInput = env.FULL_DEPLOY_INPUT || "";
  const extraLog = [];

  const head = git(cwd, ["rev-parse", "HEAD"]);
  const headParent = git(cwd, ["rev-parse", "-q", "--verify", "HEAD^1^{commit}"], { allowFailure: true }) || null;

  let tip = null;
  let headIsAncestor = false;
  let newerChanged = [];
  let changed = [];

  if (eventName !== "workflow_dispatch") {
    try {
      git(cwd, ["fetch", "--no-tags", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
      tip = git(cwd, ["rev-parse", "refs/remotes/origin/main"], { allowFailure: true }) || null;
    } catch (error) {
      extraLog.push(`could not fetch origin/main: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (tip) {
      const ancestry = isAncestor(cwd, head, tip);
      if (ancestry === null) extraLog.push(`could not determine whether ${head} is an ancestor of ${tip}`);
      headIsAncestor = ancestry === true;
      if (head === tip) {
        changed = headParent ? diffNames(cwd, headParent, head) : [];
      } else if (headIsAncestor) {
        newerChanged = diffNames(cwd, head, tip);
        if (!anyTouchesDeploy(newerChanged)) {
          changed = headParent ? diffNames(cwd, headParent, tip) : [];
        }
      }
    }
  }

  const choice = chooseTarget({ eventName, head, tip, headParent, headIsAncestor, newerChanged, changed });

  let migrationsChanged = null;
  if (!choice.skip && choice.base != null) {
    const prev = readWranglerConfig(cwd, choice.base);
    const cur = readWranglerConfig(cwd, choice.target);
    if (prev && cur) {
      migrationsChanged = JSON.stringify(prev.migrations ?? null) !== JSON.stringify(cur.migrations ?? null);
    }
  }

  // Check the Deploy: full trailer on both the event head and the resolved target: when main moved
  // through non-deploy commits the trailer may sit on the event head, not on the tip.
  const trailerRevs = choice.skip ? [] : [...new Set([head, choice.target])];
  const targetMessage = trailerRevs.map((rev) => git(cwd, ["log", "-1", "--format=%B", rev], { allowFailure: true }) || "").join("\n");

  const decision = decideDeploy({
    eventName,
    head,
    tip,
    headParent,
    headIsAncestor,
    newerChanged,
    changed,
    fullDeployInput,
    targetMessage,
    migrationsChanged,
  });

  for (const line of [...extraLog, ...decision.log]) console.log(line);
  writeOutputs(decision, env);
  return decision;
}

function main() {
  try {
    const decision = runDeployTarget({ cwd: process.cwd(), env: process.env });
    if (decision.fatal) {
      const detail = decision.reason === "no-tip" ? "could not resolve origin/main (fetch failed)" : "could not confirm HEAD is an ancestor of origin/main";
      console.error(`deploy-target: FATAL: ${detail}; failing the changes job so the skipped deploy is visible`);
      process.exit(1);
    }
  } catch (error) {
    console.error(`deploy-target: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main();
}
