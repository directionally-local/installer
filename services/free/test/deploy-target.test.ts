import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { anyTouchesDeploy, decideDeploy, pathTouchesDeploy } from "../scripts/deploy-target.mjs";

/**
 * ENG-962: the deploy target guard. Pure decisions cover the workflow_run cases (superseded,
 * moved main, current tip, non-ancestor), dispatch, migrations and full-deploy overrides; the
 * integration tests run the real script against a temp git repo with a bare origin.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "scripts", "deploy-target.mjs");

describe("deploy target path matching", () => {
  it("matches the deploy paths and nothing else", () => {
    for (const file of [
      "services/free/src/app.ts",
      "services/shared/x.ts",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "tsconfig.build.json",
      ".github/workflows/deploy-free.yml",
    ]) {
      assert.equal(pathTouchesDeploy(file), true, file);
    }
    for (const file of [
      "README.md",
      "docs/guide.md",
      "services/name/src/index.ts",
      "package.json.bak",
      "tsconfig/foo.json",
      ".github/workflows/ci.yml",
    ]) {
      assert.equal(pathTouchesDeploy(file), false, file);
    }
    assert.equal(anyTouchesDeploy(["docs/a.md", "services/free/a.ts"]), true);
    assert.equal(anyTouchesDeploy(["docs/a.md"]), false);
  });
});

describe("deploy target decisions", () => {
  const head = "1111111111111111111111111111111111111111";
  const tip = "2222222222222222222222222222222222222222";
  const parent = "0000000000000000000000000000000000000000";

  it("skips a superseded head when newer commits touch deploy paths (the incident case)", () => {
    const decision = decideDeploy({
      eventName: "workflow_run",
      head,
      tip,
      headParent: parent,
      headIsAncestor: true,
      newerChanged: ["services/free/src/app.ts"],
      changed: ["services/free/src/app.ts"],
      migrationsChanged: false,
    });
    assert.equal(decision.run, false);
    assert.equal(decision.migrations, false);
    assert.equal(decision.target, head);
    assert.equal(decision.skip, true);
    assert.equal(decision.fatal, false);
    assert.match(decision.log.join("\n"), new RegExp(`superseded by ${tip}`));
    assert.match(decision.log.join("\n"), /newer commits touch deploy paths/);
  });

  it("marks a missing origin/main tip (fetch failure) as fatal so the run cannot be green", () => {
    const decision = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: null,
      headParent: parent,
      changed: ["services/free/src/app.ts"],
      migrationsChanged: false,
    });
    assert.equal(decision.run, false);
    assert.equal(decision.skip, true);
    assert.equal(decision.fatal, true);
    assert.equal(decision.reason, "no-tip");
  });

  it("deploys the tip when main moved only through non-deploy paths, counting the event head's deploy changes", () => {
    const decision = decideDeploy({
      eventName: "workflow_run",
      head,
      tip,
      headParent: parent,
      headIsAncestor: true,
      newerChanged: ["docs/guide.md"],
      changed: ["services/free/src/app.ts", "docs/guide.md"],
      migrationsChanged: false,
    });
    assert.equal(decision.run, true);
    assert.equal(decision.target, tip);
    assert.equal(decision.base, parent);
    assert.equal(decision.skip, false);
    assert.match(decision.log.join("\n"), new RegExp(`main moved from ${head} to ${tip} without touching deploy paths`));
  });

  it("skips when the head is not an ancestor of the tip (or ancestry is unknown)", () => {
    const decision = decideDeploy({
      eventName: "workflow_run",
      head,
      tip,
      headParent: parent,
      headIsAncestor: false,
      changed: ["services/free/src/app.ts"],
      migrationsChanged: false,
    });
    assert.equal(decision.run, false);
    assert.equal(decision.migrations, false);
    assert.equal(decision.target, head);
    assert.equal(decision.skip, true);
    assert.equal(decision.fatal, true);
    assert.match(decision.log.join("\n"), /not an ancestor/);
  });

  it("runs on the current tip only when the commit touches deploy paths", () => {
    const deploy = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: head,
      headParent: parent,
      headIsAncestor: true,
      changed: ["services/free/src/app.ts"],
      migrationsChanged: false,
    });
    assert.equal(deploy.run, true);
    assert.equal(deploy.target, head);
    const docs = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: head,
      headParent: parent,
      headIsAncestor: true,
      changed: ["docs/guide.md"],
      migrationsChanged: false,
    });
    assert.equal(docs.run, false);
    assert.equal(docs.target, head);
  });

  it("always runs on workflow_dispatch and uses HEAD^1 as base when present", () => {
    const withParent = decideDeploy({ eventName: "workflow_dispatch", head, headParent: parent, migrationsChanged: false });
    assert.equal(withParent.run, true);
    assert.equal(withParent.target, head);
    assert.equal(withParent.base, parent);
    assert.equal(withParent.migrations, false);
    const root = decideDeploy({ eventName: "workflow_dispatch", head, headParent: null, migrationsChanged: false });
    assert.equal(root.run, true);
    assert.equal(root.base, null);
    assert.equal(root.migrations, true);
  });

  it("sets migrations from the wrangler config diff, and forces true when unknown", () => {
    const unchanged = decideDeploy({ eventName: "workflow_run", head, tip: head, headParent: parent, changed: ["services/free/src/app.ts"], migrationsChanged: false });
    assert.equal(unchanged.migrations, false);
    const changed = decideDeploy({ eventName: "workflow_run", head, tip: head, headParent: parent, changed: ["services/free/src/app.ts"], migrationsChanged: true });
    assert.equal(changed.migrations, true);
    const missingBase = decideDeploy({ eventName: "workflow_run", head, tip: head, headParent: null, changed: ["services/free/src/app.ts"], migrationsChanged: false });
    assert.equal(missingBase.migrations, true);
    const unknown = decideDeploy({ eventName: "workflow_run", head, tip: head, headParent: parent, changed: ["services/free/src/app.ts"], migrationsChanged: null });
    assert.equal(unknown.migrations, true);
  });

  it("forces migrations true for the full_deploy input and the Deploy: full trailer", () => {
    const input = decideDeploy({ eventName: "workflow_dispatch", head, headParent: parent, migrationsChanged: false, fullDeployInput: "true" });
    assert.equal(input.migrations, true);
    assert.match(input.log.join("\n"), /full deploy override: workflow_dispatch full_deploy=true/);
    const trailer = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: head,
      headParent: parent,
      changed: ["services/free/src/app.ts"],
      migrationsChanged: false,
      targetMessage: "feat: x\n\nDeploy: full\n",
    });
    assert.equal(trailer.migrations, true);
    assert.match(trailer.log.join("\n"), /full deploy override: Deploy: full commit trailer/);
    const notTrailer = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: head,
      headParent: parent,
      changed: ["services/free/src/app.ts"],
      migrationsChanged: false,
      targetMessage: "feat: x\n\nDeploy: fullish\n",
    });
    assert.equal(notTrailer.migrations, false);
  });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function setupRepo(): { root: string; work: string; origin: string } {
  const root = mkdtempSync(join(tmpdir(), "deploy-target-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(root, ["init", "--bare", origin]);
  git(root, ["init", work]);
  git(work, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(work, ["config", "user.name", "Test"]);
  git(work, ["config", "user.email", "test@example.com"]);
  git(work, ["remote", "add", "origin", origin]);
  return { root, work, origin };
}

function commitFile(cwd: string, file: string, content: string, message: string): string {
  const full = join(cwd, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function parseOutputs(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function runScript(cwd: string, outFile: string, eventName = "workflow_run", fullDeploy = ""): { stdout: string; outputs: Record<string, string> } {
  const stdout = execFileSync(process.execPath, [SCRIPT], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_NAME: eventName, FULL_DEPLOY_INPUT: fullDeploy, GITHUB_OUTPUT: outFile },
  });
  return { stdout, outputs: parseOutputs(outFile) };
}

function runScriptRaw(cwd: string, outFile: string, eventName = "workflow_run", fullDeploy = ""): { status: number | null; stdout: string; stderr: string; outputs: Record<string, string> } {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_NAME: eventName, FULL_DEPLOY_INPUT: fullDeploy, GITHUB_OUTPUT: outFile },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", outputs: parseOutputs(outFile) };
}

describe("deploy-target CLI integration", () => {
  it("skips a superseded event head when main advanced with another deploy change (incident case)", () => {
    const { root, work } = setupRepo();
    try {
      const oldHead = commitFile(work, "services/free/a.txt", "a\n", "feat: first deploy change");
      git(work, ["push", "-u", "origin", "main"]);
      const tip = commitFile(work, "services/free/b.txt", "b\n", "feat: newer deploy change");
      git(work, ["push", "origin", "main"]);
      git(work, ["checkout", oldHead]);
      const outFile = join(root, "github-output.txt");
      const { stdout, outputs } = runScript(work, outFile);
      assert.equal(outputs.run, "false");
      assert.equal(outputs.migrations, "false");
      assert.equal(outputs.target, oldHead);
      assert.match(stdout, new RegExp(`superseded by ${tip}`));
      assert.match(stdout, /newer commits touch deploy paths/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deploys the tip when main moved only through non-deploy paths, counting the event head's deploy change", () => {
    const { root, work } = setupRepo();
    try {
      commitFile(work, "README.md", "root\n", "chore: root");
      git(work, ["push", "-u", "origin", "main"]);
      const oldHead = commitFile(work, "services/free/a.txt", "a\n", "feat: deploy change\n\nDeploy: full");
      git(work, ["push", "origin", "main"]);
      const tip = commitFile(work, "docs/guide.md", "docs\n", "docs: guide");
      git(work, ["push", "origin", "main"]);
      git(work, ["checkout", oldHead]);
      const outFile = join(root, "github-output.txt");
      const { stdout, outputs } = runScript(work, outFile);
      assert.equal(outputs.run, "true");
      assert.equal(outputs.target, tip);
      assert.equal(outputs.migrations, "true", "Deploy: full trailer on the event head still applies when deploying the tip");
      assert.match(stdout, new RegExp(`main moved from ${oldHead} to ${tip} without touching deploy paths`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs on the current tip when deploy paths changed and skips when only docs changed", () => {
    const { root, work } = setupRepo();
    try {
      commitFile(work, "README.md", "root\n", "chore: root");
      git(work, ["push", "-u", "origin", "main"]);
      const deployHead = commitFile(work, "services/free/a.txt", "a\n", "feat: deploy change");
      git(work, ["push", "origin", "main"]);
      const deployRun = runScript(work, join(root, "deploy-output.txt"));
      assert.equal(deployRun.outputs.run, "true");
      assert.equal(deployRun.outputs.target, deployHead);

      const docsHead = commitFile(work, "docs/guide.md", "docs\n", "docs: guide");
      git(work, ["push", "origin", "main"]);
      const docsRun = runScript(work, join(root, "docs-output.txt"));
      assert.equal(docsRun.outputs.run, "false");
      assert.equal(docsRun.outputs.target, docsHead);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits non-zero when origin/main cannot be fetched (deploy not silently dropped)", () => {
    const { root, work } = setupRepo();
    try {
      commitFile(work, "services/free/a.txt", "a\n", "feat: deploy change");
      git(work, ["push", "-u", "origin", "main"]);
      git(work, ["remote", "set-url", "origin", join(root, "missing-origin.git")]);
      const outFile = join(root, "fetch-fail-output.txt");
      const run = runScriptRaw(work, outFile);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /FATAL: could not resolve origin\/main/);
      assert.equal(run.outputs.run, "false");
      assert.equal(run.outputs.migrations, "false");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits non-zero when HEAD is not an ancestor of origin/main (ancestry cannot be confirmed)", () => {
    const { root, work } = setupRepo();
    try {
      commitFile(work, "services/free/base.txt", "base\n", "chore: base");
      git(work, ["push", "-u", "origin", "main"]);
      git(work, ["checkout", "-q", "-b", "side"]);
      const sideHead = commitFile(work, "services/free/side.txt", "side\n", "feat: side commit not on main");
      const outFile = join(root, "not-ancestor-output.txt");
      const run = runScriptRaw(work, outFile);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /FATAL: could not confirm HEAD is an ancestor of origin\/main/);
      assert.equal(run.outputs.run, "false");
      assert.equal(run.outputs.target, sideHead);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the superseded skip exit 0 (green)", () => {
    const { root, work } = setupRepo();
    try {
      const oldHead = commitFile(work, "services/free/a.txt", "a\n", "feat: first deploy change");
      git(work, ["push", "-u", "origin", "main"]);
      const tip = commitFile(work, "services/free/b.txt", "b\n", "feat: newer deploy change");
      git(work, ["push", "origin", "main"]);
      git(work, ["checkout", oldHead]);
      const outFile = join(root, "superseded-output.txt");
      const run = runScriptRaw(work, outFile);
      assert.equal(run.status, 0);
      assert.equal(run.outputs.run, "false");
      assert.match(run.stdout, new RegExp(`superseded by ${tip}`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
