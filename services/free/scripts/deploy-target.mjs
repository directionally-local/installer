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
//   - Durable Object RPC methods: `migrations` is also true when a Durable Object class (a
//     `durable_objects.bindings` class in the wrangler config) gains, loses or changes a public
//     method signature between base and target (or when that cannot be determined). A split deploy
//     would otherwise run old and new DO code side by side calling each other's methods, which
//     fails with Cloudflare error 1101 (ENG-1148: DirectoryObject.backfillSupplierCostDaily,
//     freePlanDailyRange and a changed customerSupplierCost went out as a 5% split; second time
//     after ENG-340).
//   - ENG-1280: the base is the source sha of the last successful production deploy (from the
//     GitHub Actions API), not HEAD^1. On 1 Jan a manual dispatch of two pending commits compared
//     only HEAD^1..HEAD (#1274) and missed #1273's new DirectoryObject method -> 5% split. If the
//     lookup is attempted and fails, the deploy fails safe to the full path; when no previous
//     production deploy exists (or there is no GitHub token, e.g. local runs) HEAD^1 is used.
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
 * `deployedBase` (ENG-1280) is the source sha of the last successful production deploy, already
 * verified by the caller to be an ancestor of the candidate target; when present it replaces
 * HEAD^1 as the base, and `pendingChanged` is the diff from it to the target.
 */
export function chooseTarget({
  eventName = "",
  head,
  tip = null,
  headParent = null,
  headIsAncestor = false,
  newerChanged = [],
  changed = [],
  deployedBase = null,
  pendingChanged = [],
} = {}) {
  const baseLog = deployedBase ? [`deploy base: ${deployedBase} (source of the last successful production deploy)`] : [];
  if (eventName === "workflow_dispatch") {
    return {
      target: head,
      base: deployedBase || headParent || null,
      run: true,
      skip: false,
      fatal: false,
      reason: "workflow_dispatch",
      log: [`workflow_dispatch: deploying HEAD ${head}`, ...baseLog],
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
    const base = deployedBase || headParent || null;
    const run = base == null ? true : anyTouchesDeploy(deployedBase ? pendingChanged : changed);
    return {
      target: head,
      base,
      run,
      skip: false,
      fatal: false,
      reason: "current",
      log: [`main tip is ${tip}; deploying HEAD ${head}`, ...baseLog],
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
    const base = deployedBase || headParent || null;
    const run = base == null ? true : anyTouchesDeploy(deployedBase ? pendingChanged : changed);
    return {
      target: tip,
      base,
      run,
      skip: false,
      fatal: false,
      reason: "moved-non-deploy",
      log: [`main moved from ${head} to ${tip} without touching deploy paths; deploying ${tip}`, ...baseLog],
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
 * `doMethodsChanged`: true when a Durable Object RPC method signature changed between base and
 * target, null when that is unknown (=> true), undefined when not supplied (=> false).
 */
export function decideDeploy({
  eventName = "",
  head,
  tip = null,
  headParent = null,
  headIsAncestor = false,
  newerChanged = [],
  changed = [],
  deployedBase = null,
  pendingChanged = [],
  deployedBaseUnknown = false,
  fullDeployInput = "",
  targetMessage = "",
  migrationsChanged = null,
  doMethodsChanged,
} = {}) {
  const choice = chooseTarget({ eventName, head, tip, headParent, headIsAncestor, newerChanged, changed, deployedBase, pendingChanged });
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

  // ENG-1280: the last deployed source could not be resolved from the GitHub Actions API.
  if (deployedBaseUnknown === true) {
    migrations = true;
    log.push("migrations: last deployed base could not be resolved; forcing full deploy");
  }

  // ENG-1148: a Durable Object RPC method added, removed or changed also forces the full deploy.
  // Undefined is treated as false so callers that predate this input keep their decision;
  // runDeployTarget always passes the computed value (null when it cannot be determined).
  if (doMethodsChanged === true) {
    migrations = true;
    log.push("migrations: Durable Object methods changed between base and target; forcing full deploy");
  } else if (doMethodsChanged === null) {
    migrations = true;
    log.push("migrations: unknown whether Durable Object methods changed (missing base, wrangler config or DO source); forcing full deploy");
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


// ---------------------------------------------------------------------------------------------
// ENG-1148: Durable Object RPC method detection.
//
// A 5% split runs two versions of the Worker at once; a stub from one version calling a method
// the other version's Durable Object does not have fails with Cloudflare error 1101. So a commit
// that adds, removes or changes the signature of a public method on a DO class must take the
// full-deploy path. The detection feeds the existing `migrations` output (canary --migrations-changed).
//
// Pragmatic scan (no TypeScript compiler at runtime; node:22 only). Heuristic and its limits:
//   * The class is found by the line `export class <Name>`; the body runs from the first `{` at
//     or after that line to where a running `{`/`}` count, on lines with `//`, `/* ... */` and
//     "..." / '...' / `...` literal text stripped, is back to 0. No header or no balance => null
//     (unknown => the caller forces the full deploy).
//   * A method is a line at class-body depth 1 (brace depth 1 at the line start) with the
//     two-space indent shape every DO class in services/free/src uses: `  [async] name[<T>](`.
//     Skipped names: constructor, if, for, while, switch, catch, return, function, super, static,
//     get, set, public, private, protected, readonly, abstract, declare, and anything starting
//     with `#`. `*generator`, `name?(` and properties (`name =`, `name:`) do not match the shape;
//     a bodyless `name(...);` overload records nothing.
//   * The signature is the text from the method name to the `{` that opens the body, with
//     comments and literal contents blanked and whitespace collapsed: the parameter list, type
//     annotations and return type (multi-line lists, `Promise<...>` and object-literal return
//     types included; the scanning skips the parameter list's matching `)` and `{...}` / `<...>`
//     type groups). A method-body edit is never part of it; a renamed/added/removed/reordered
//     parameter or a changed type or return type changes it.
//   * Limits: a member written across lines before its `(` is not a method; a class not exported
//     as `export class <Name>` is unknown; a file that does not parse here is "unknown", never
//     "unchanged". Not detected: changes inside method bodies, class fields, types imported from
//     other files, and a new class not yet bound in wrangler.cloudflare.jsonc.
// ---------------------------------------------------------------------------------------------

const DO_SRC = "services/free/src";
const DO_FULL_DEPLOY_HINT =
  "a 5% split would run old and new Durable Object code side by side and fail with Cloudflare error 1101; " +
  "if the signature change is only type-level and safe for both versions to call, push an empty commit with the 'Deploy: full' trailer (or run workflow_dispatch with full_deploy=true) to force the full path";

const DO_SKIP_NAMES = new Set(["constructor", "if", "for", "while", "switch", "catch", "return", "function", "super", "static", "get", "set", "public", "private", "protected", "readonly", "abstract", "declare"]);
const DO_METHOD_LINE_RE = /^ {2}(?:async\s+)?([A-Za-z_$][\w$]*)[ \t]*(?:<[^>\n]*>[ \t]*)?\(/;

/** Remove comments and literal text from one source line (brace counting only needs the code). */
function stripDoLine(line) {
  return String(line)
    .replace(/\/\*.*?\*\//g, " ")
    .replace(/\/\/.*$/, "")
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
}

/**
 * Public RPC method signatures of a Durable Object class in a TypeScript source string:
 * { [name]: "name(params): returnType" } sorted by name, or null when `export class <className>`
 * is not found or its body does not balance (unknown => the caller forces the full deploy).
 */
export function durableObjectMethods(source, className) {
  if (typeof source !== "string" || typeof className !== "string" || !className) return null;
  const lines = String(source).split("\n").map(stripDoLine);
  const headerRe = new RegExp(`^[ \\t]*export[ \\t]+class[ \\t]+${className.replace(/[$\\.*+?^()|[\]{}]/g, "\\$&")}(?![\\w$])`);
  let i = lines.findIndex((line) => headerRe.test(line));
  if (i < 0) return null;
  while (i < lines.length && !lines[i].includes("{")) i++;
  if (i >= lines.length) return null;
  const methods = new Map();
  let depth = 0;
  let current = null; // { name, text } while a method signature runs (from its name to the body "{")
  for (; i < lines.length; i++) {
    const clean = lines[i];
    if (depth === 1 && !current) {
      const match = DO_METHOD_LINE_RE.exec(clean);
      if (match && !DO_SKIP_NAMES.has(match[1]) && !match[1].startsWith("#")) {
        current = { name: match[1], text: clean.slice(clean.indexOf(match[1])) };
      }
    } else if (current) {
      current.text += ` ${clean}`;
    }
    if (current) {
      let end = null;
      let k = current.text.indexOf("(");
      let paramsEnd = k < 0 ? -1 : matching(current.text, k, "(", ")");
      if (paramsEnd >= 0) end = signatureEnd(current.text, paramsEnd);
      if (end !== null) {
        if (end.kind === "{") methods.set(current.name, current.text.slice(0, end.pos).replace(/\s+/g, " ").trim());
        current = null;
      } else if (current.text.length > 8192) {
        return null; // no body or ";" within a sane signature: unparseable => unknown
      }
    }
    for (const ch of clean) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    if (depth <= 0) break;
  }
  if (current || depth !== 0) return null;
  return Object.fromEntries([...methods].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Index after the bracket matching text[open] (openCh/closeCh are e.g. "(" and ")"), or -1 when unbalanced. */
function matching(text, open, openCh, closeCh) {
  let d = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === openCh) d++;
    else if (text[k] === closeCh) {
      d--;
      if (d === 0) return k + 1;
    }
  }
  return -1;
}

/**
 * Where a method signature ends, from the index just after the parameter list's matching ")":
 * { kind: "{", pos } when the body's "{" starts, { kind: ";", pos } for a bodyless overload
 * signature, or null while the signature continues. Object types `{ ... }`, tuples and generic
 * `<...>` arguments in the return type are skipped. A "{" opens the body after a type-completing
 * token (a name, ">", "}", "]", ")", a literal) and is an object type after ":", "|", "&", ",",
 * "<", "(", "=>", "?" or a type keyword.
 */
function signatureEnd(text, from) {
  const typeOpeners = new Set(["", ":", "|", "&", ",", "<", "(", "=>", "?", "extends", "keyof", "typeof", "readonly", "infer", "new", "asserts", "is"]);
  let i = from;
  let last = ")";
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ";") return { kind: ";", pos: i };
    if (ch === "{") {
      if (typeOpeners.has(last)) {
        const end = matching(text, i, "{", "}");
        if (end < 0) return null;
        i = end;
        last = "}";
        continue;
      }
      return { kind: "{", pos: i };
    }
    if (ch === "<") {
      const end = matching(text, i, "<", ">");
      if (end < 0) return null;
      i = end;
      last = ">";
      continue;
    }
    if (ch === "(" || ch === "[") {
      const end = matching(text, i, ch, ch === "(" ? ")" : "]");
      if (end < 0) return null;
      i = end;
      last = ch === "(" ? ")" : "]";
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
    if (word) {
      last = word[0];
      i += word[0].length;
    } else {
      last = ch;
      i++;
    }
  }
  return null;
}

/**
 * Whether any Durable Object class's public RPC methods changed between baseRev and targetRev
 * (read from git in `cwd`). classNames are the `durable_objects.bindings` class names; the
 * wrangler config is read at targetRev when not passed. Returns null when unknown (missing
 * revision or config, a bound class not found in services/free/src at a revision, a file that
 * cannot be read, or a class body that cannot be parsed) and otherwise { changed, details }
 * whose details read e.g. "DO methods changed: DirectoryObject added backfillSupplierCostDaily".
 * Only the files that differ between the two revisions are read and parsed at both revisions.
 */
export function doMethodsChangedAt(cwd, baseRev, targetRev, classNames) {
  const run = (args) => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return null;
    }
  };
  if (!baseRev || !targetRev) return null;
  if (!Array.isArray(classNames) || classNames.length === 0) {
    const config = readWranglerConfig(cwd, targetRev);
    const bindings = config && config.durable_objects ? config.durable_objects.bindings : null;
    if (!Array.isArray(bindings)) return null;
    classNames = bindings.map((b) => (b && typeof b.class_name === "string" ? b.class_name : "")).filter(Boolean);
    if (classNames.length === 0) return null;
  }
  const diff = run(["diff", "--name-only", baseRev, targetRev, "--", DO_SRC]);
  if (diff === null) return null;
  const changed = new Set(diff.split(/\r?\n/).map((line) => line.trim()).filter((file) => file.startsWith(`${DO_SRC}/`) && file.endsWith(".ts")));
  // The file declaring `export class <Name>` at a revision: one git grep for the src dir; null
  // when the class is absent (git grep exits 1) or git fails (both unknown).
  const findFile = (rev, className) => {
    const pattern = `^[[:space:]]*export[[:space:]]+class[[:space:]]+${className.replace(/[$\\.*+?^()|[\]{}]/g, "\\$&")}([^[:alnum:]_$]|$)`;
    const out = run(["grep", "-l", "-E", "-e", pattern, rev, "--", DO_SRC]);
    if (out === null) return null;
    const file = out.split(/\r?\n/)[0].replace(/^[^:]+:/, "").trim();
    return file ? { file } : null;
  };
  const details = [];
  let anyChanged = false;
  for (const className of [...new Set(classNames)].sort()) {
    const prev = findFile(baseRev, className);
    const cur = findFile(targetRev, className);
    if (!prev || !cur) return null; // a bound class missing from the source at a revision: unknown
    if (prev.file === cur.file && !changed.has(prev.file)) continue; // same file, no diff: same methods
    const prevSrc = run(["show", `${baseRev}:${prev.file}`]);
    const curSrc = run(["show", `${targetRev}:${cur.file}`]);
    if (prevSrc === null || curSrc === null) return null;
    const prevSigs = durableObjectMethods(prevSrc, className);
    const curSigs = durableObjectMethods(curSrc, className);
    if (!prevSigs || !curSigs) return null;
    const added = Object.keys(curSigs).filter((name) => !(name in prevSigs)).sort();
    const removed = Object.keys(prevSigs).filter((name) => !(name in curSigs)).sort();
    const modified = Object.keys(curSigs).filter((name) => name in prevSigs && prevSigs[name] !== curSigs[name]).sort();
    if (added.length + removed.length + modified.length === 0) continue;
    anyChanged = true;
    const parts = [];
    if (added.length) parts.push(`added ${added.join(", ")}`);
    if (removed.length) parts.push(`removed ${removed.join(", ")}`);
    for (const name of modified) parts.push(`changed ${name} (${prevSigs[name]} -> ${curSigs[name]})`);
    details.push(`DO methods changed: ${className} ${parts.join("; ")}`);
  }
  if (!anyChanged) return { changed: false, details: [] };
  details.push(`DO methods changed; forcing full deploy (${DO_FULL_DEPLOY_HINT})`);
  return { changed: true, details };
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

const DEPLOY_WORKFLOW_FILE = "deploy-free.yml";
const GITHUB_API_TIMEOUT_MS = 15000;

/**
 * ENG-1280: the source sha of the last successful production deploy of services/free, from the
 * GitHub Actions API: the newest successful run of deploy-free.yml with a successful `prod` job.
 * Returns { sha, runId, attempted, error }:
 *   - sha is null and attempted false when the lookup cannot run (no GITHUB_TOKEN or
 *     GITHUB_REPOSITORY, e.g. local runs; tested without a token).
 *   - attempted true with sha null means no successful production deploy was found (error null)
 *     or the lookup failed (error set); both cases force the full deploy.
 */
export async function lastDeployedSourceSha({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const token = env.GITHUB_TOKEN || "";
  const repoSlug = env.GITHUB_REPOSITORY || "";
  const api = String(env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  if (!token || !repoSlug.includes("/") || typeof fetchImpl !== "function") {
    return { sha: null, runId: null, attempted: false, error: null };
  }
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "dl-deploy-target",
  };
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(GITHUB_API_TIMEOUT_MS) : undefined;
  const getJson = async (path) => {
    const response = await fetchImpl(`${api}${path}`, { headers, signal });
    if (!response.ok) throw new Error(`GitHub API answered ${response.status} for ${path.split("?")[0]}`);
    return response.json();
  };
  try {
    const currentRunId = String(env.GITHUB_RUN_ID || "");
    const runs = await getJson(`/repos/${repoSlug}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs?branch=main&status=success&per_page=50`);
    const list = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : [];
    for (const run of list) {
      if (!run || !run.id || String(run.id) === currentRunId) continue;
      const sha = typeof run.head_sha === "string" ? run.head_sha.trim() : "";
      if (!sha) continue;
      const jobs = await getJson(`/repos/${repoSlug}/actions/runs/${run.id}/jobs?per_page=100`);
      const jobList = Array.isArray(jobs?.jobs) ? jobs.jobs : [];
      if (jobList.some((job) => job && job.name === "prod" && job.conclusion === "success")) {
        return { sha, runId: run.id, attempted: true, error: null };
      }
    }
    return { sha: null, runId: null, attempted: true, error: null };
  } catch (error) {
    return { sha: null, runId: null, attempted: true, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Resolve the deploy target in `cwd`, log the decision, and write the GitHub Actions outputs. */
export async function runDeployTarget({ cwd = process.cwd(), env = process.env } = {}) {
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

  // ENG-1280: base the change detection on the commit that is actually live in production (the
  // last successful production deploy), not on HEAD^1: several commits can be pending deploy
  // (manual dispatch after skipped/frozen/cancelled auto runs, or a superseded auto run), and
  // HEAD^1..HEAD would miss a DO method change in an earlier pending commit.
  let deployedBase = null;
  let deployedBaseUnknown = false;
  if (eventName === "workflow_dispatch" || eventName === "workflow_run") {
    const lookup = await lastDeployedSourceSha({ env });
    const targetCandidate = eventName === "workflow_dispatch" ? head : tip || head;
    if (lookup.sha) {
      const ancestor = isAncestor(cwd, lookup.sha, targetCandidate);
      if (ancestor === true) {
        deployedBase = lookup.sha;
      } else {
        deployedBaseUnknown = true;
        extraLog.push(`last deployed source ${lookup.sha} (run ${lookup.runId}) is not an ancestor of ${targetCandidate} (or ancestry is unknown); forcing the full deploy`);
      }
    } else if (lookup.attempted) {
      deployedBaseUnknown = true;
      const reason = lookup.error || "no successful production deploy found";
      extraLog.push(`could not resolve the last deployed source from GitHub Actions (${reason}); forcing the full deploy`);
    }
  }
  const pendingChanged = deployedBase && eventName !== "workflow_dispatch" ? diffNames(cwd, deployedBase, tip || head) : [];

  const choice = chooseTarget({ eventName, head, tip, headParent, headIsAncestor, newerChanged, changed, deployedBase, pendingChanged });

  let migrationsChanged = null;
  if (!choice.skip && choice.base != null) {
    const prev = readWranglerConfig(cwd, choice.base);
    const cur = readWranglerConfig(cwd, choice.target);
    if (prev && cur) {
      migrationsChanged = JSON.stringify(prev.migrations ?? null) !== JSON.stringify(cur.migrations ?? null);
    }
  }

  // ENG-1148: a Durable Object RPC method added, removed or changed between base and target.
  // null (unknown: no base, config, class sources or an unparseable class) forces the full deploy.
  let doMethodsChanged = null;
  if (!choice.skip && choice.base != null) {
    const doMethods = doMethodsChangedAt(cwd, choice.base, choice.target);
    doMethodsChanged = doMethods === null ? null : doMethods.changed;
    if (doMethods) extraLog.push(...doMethods.details);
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
    deployedBase,
    pendingChanged,
    deployedBaseUnknown,
    fullDeployInput,
    targetMessage,
    migrationsChanged,
    doMethodsChanged,
  });

  for (const line of [...extraLog, ...decision.log]) console.log(line);
  writeOutputs(decision, env);
  return decision;
}

async function main() {
  try {
    const decision = await runDeployTarget({ cwd: process.cwd(), env: process.env });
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
