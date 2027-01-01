import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { anyTouchesDeploy, decideDeploy, durableObjectMethods, lastDeployedSourceSha, pathTouchesDeploy } from "../scripts/deploy-target.mjs";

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

  it("forces migrations true when a Durable Object RPC method changed, and for unknown DO methods (ENG-1148)", () => {
    const base = { eventName: "workflow_run", head, tip: head, headParent: parent, changed: ["services/free/src/directory-object.ts"], migrationsChanged: false };
    const doChanged = decideDeploy({ ...base, doMethodsChanged: true });
    assert.equal(doChanged.migrations, true);
    assert.match(doChanged.log.join("\n"), /migrations: Durable Object methods changed between base and target; forcing full deploy/);
    const doUnknown = decideDeploy({ ...base, doMethodsChanged: null });
    assert.equal(doUnknown.migrations, true);
    assert.match(doUnknown.log.join("\n"), /migrations: unknown whether Durable Object methods changed/);
    const doUnchanged = decideDeploy({ ...base, doMethodsChanged: false });
    assert.equal(doUnchanged.migrations, false);
    const omitted = decideDeploy(base);
    assert.equal(omitted.migrations, false, "an omitted doMethodsChanged keeps the pre-ENG-1148 behaviour");
  });

  it("uses the last deployed source as the base instead of HEAD^1 on dispatch and workflow_run (ENG-1280)", () => {
    const deployed = "3333333333333333333333333333333333333333";
    const dispatch = decideDeploy({
      eventName: "workflow_dispatch",
      head,
      headParent: parent,
      deployedBase: deployed,
      migrationsChanged: false,
    });
    assert.equal(dispatch.base, deployed);
    assert.match(dispatch.log.join("\n"), new RegExp(`deploy base: ${deployed} \\(source of the last successful production deploy\\)`));

    // The current commit is docs-only, but an earlier pending commit (since the last deploy)
    // touched deploy paths: the workflow_run must still deploy.
    const pending = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: head,
      headParent: parent,
      changed: ["docs/guide.md"],
      deployedBase: deployed,
      pendingChanged: ["services/free/src/directory-object.ts", "docs/guide.md"],
      migrationsChanged: false,
    });
    assert.equal(pending.run, true, "pending deploy changes since the last deploy still trigger the run");
    assert.equal(pending.base, deployed);
    assert.equal(pending.target, head);

    // Same for the moved-non-deploy path, where the target is the tip.
    const moved = decideDeploy({
      eventName: "workflow_run",
      head,
      tip,
      headParent: parent,
      headIsAncestor: true,
      newerChanged: ["docs/guide.md"],
      changed: ["docs/guide.md"],
      deployedBase: deployed,
      pendingChanged: ["services/free/src/app.ts", "docs/guide.md"],
      migrationsChanged: false,
    });
    assert.equal(moved.run, true);
    assert.equal(moved.target, tip);
    assert.equal(moved.base, deployed);

    // Nothing deploy-related since the last deploy: skip cleanly.
    const nothing = decideDeploy({
      eventName: "workflow_run",
      head,
      tip: head,
      headParent: parent,
      changed: ["docs/guide.md"],
      deployedBase: deployed,
      pendingChanged: ["docs/guide.md"],
      migrationsChanged: false,
    });
    assert.equal(nothing.run, false);
  });

  it("forces the full deploy when the last deployed base lookup failed (ENG-1280)", () => {
    const decision = decideDeploy({
      eventName: "workflow_dispatch",
      head,
      headParent: parent,
      migrationsChanged: false,
      deployedBaseUnknown: true,
    });
    assert.equal(decision.migrations, true);
    assert.match(decision.log.join("\n"), /migrations: last deployed base could not be resolved; forcing full deploy/);
  });
});

describe("Durable Object method detection (ENG-1148)", () => {
  const doSource = (body: string): string => `import { DurableObject } from "cloudflare:workers";\n\nexport class ThingObject extends DurableObject {\n${body}\n}\n\nexport function helper(): void {}\n`;

  it("collects public async and sync methods at class-body depth, skipping constructor/private/static/accessors/comments", () => {
    const src = doSource(`  #cache = new Map<string, number>();
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    const s = "async fakeInString(";
  }
  /** doc */
  async alpha(x: number, y = 1): Promise<void> {
    // async fakeInComment(
    const inner = { nested() { return 1; } };
    [1].map(function local() { return 2; });
    return;
  }
  // async fakeAtClassDepth() {}
  beta(input: { a: string; b?: number }): { ok: boolean } {
    return { ok: true };
  }
  static gamma(): void {}
  get value(): number { return 1; }
  set value(v: number) {}
  #hidden(): void {}`);
    assert.deepEqual(Object.keys(durableObjectMethods(src, "ThingObject") ?? {}), ["alpha", "beta"]);
    assert.equal(durableObjectMethods(src, "MissingObject"), null, "a missing class is unknown");
    assert.equal(durableObjectMethods("export class ThingObject {\n  async a() {\n  }\n", "ThingObject"), null, "an unbalanced class body is unknown");
  });

  it("captures a multi-line parameter list and return type, and ignores a body-only edit", () => {
    const src = doSource(`  async multi(
    a: string,
    b: { c: number },
  ): Promise<{ ok: boolean; n: number }> {
    return { ok: true, n: 1 };
  }`);
    const methods = durableObjectMethods(src, "ThingObject");
    assert.ok(methods);
    assert.deepEqual(Object.keys(methods), ["multi"]);
    assert.match(methods.multi ?? "", /^multi\( a: string, b: \{ c: number \}, \): Promise</);
    const bodyEdit = doSource(`  async multi(
    a: string,
    b: { c: number },
  ): Promise<{ ok: boolean; n: number }> {
    const renamed = 2;
    return { ok: true, n: renamed };
  }`);
    assert.equal(durableObjectMethods(bodyEdit, "ThingObject")?.multi, methods.multi, "a method-body edit is not a signature change");
    const sigEdit = doSource(`  async multi(
    a: string,
    b: { c: number; d: number },
  ): Promise<{ ok: boolean; n: number }> {
    return { ok: true, n: 1 };
  }`);
    assert.notEqual(durableObjectMethods(sigEdit, "ThingObject")?.multi, methods.multi, "a parameter type change is a signature change");
  });

  it("parses the real DO classes in services/free/src (the ENG-1148 DirectoryObject methods are found)", () => {
    const repo = join(HERE, "..", "..", "..");
    const config = JSON.parse(readFileSync(join(repo, "services", "free", "wrangler.cloudflare.jsonc"), "utf8"));
    const names = (config.durable_objects.bindings as Array<{ class_name: string }>).map((b) => b.class_name);
    assert.ok(names.includes("DirectoryObject"));
    for (const name of names) {
      // A new DO class (ENG-1131 VitalsObject) may be uncommitted when this runs locally: read the
      // working tree's files (tracked + untracked, not ignored) instead of HEAD's tree.
      const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "services/free/src"], { cwd: repo, encoding: "utf8" }).split(/\r?\n/);
      const hit = files.find((file) => file.endsWith(".ts") && new RegExp(`^export class ${name}\\b`, "m").test(readFileSync(join(repo, file), "utf8")));
      assert.ok(hit, `${name} is declared in services/free/src`);
      const methods = durableObjectMethods(readFileSync(join(repo, hit), "utf8"), name);
      assert.ok(methods && Object.keys(methods).length > 0, `${name} has public RPC methods`);
      if (name === "DirectoryObject") {
        assert.ok("backfillSupplierCostDaily" in methods, "backfillSupplierCostDaily found");
        assert.ok("freePlanDailyRange" in methods, "freePlanDailyRange found");
      }
    }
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

const WRANGLER_CONFIG = JSON.stringify({
  name: "test-free",
  durable_objects: { bindings: [{ name: "DIRECTORY", class_name: "DirectoryObject" }, { name: "OTHER", class_name: "OtherObject" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["DirectoryObject", "OtherObject"] }],
}, null, 2);

const DIRECTORY_SOURCE = (methods: string): string => `import { DurableObject } from "cloudflare:workers";\n\nexport class DirectoryObject extends DurableObject {\n  constructor(ctx: DurableObjectState, env: unknown) {\n    super(ctx, env);\n  }\n\n${methods}\n}\n`;

const OTHER_SOURCE = `import { DurableObject } from "cloudflare:workers";\n\nexport class OtherObject extends DurableObject {\n  async ping(): Promise<string> {\n    return "pong";\n  }\n}\n`;

/** Commit the wrangler config + DO sources as the base commit, push it, and return its sha. */
function commitDoBase(work: string, methods: string): string {
  commitFile(work, "services/free/wrangler.cloudflare.jsonc", WRANGLER_CONFIG, "chore: base config");
  commitFile(work, "services/free/src/directory-object.ts", DIRECTORY_SOURCE(methods), "chore: base directory object");
  commitFile(work, "services/free/src/other-object.ts", OTHER_SOURCE, "chore: base other object");
  git(work, ["push", "-u", "origin", "main"]);
  return git(work, ["rev-parse", "HEAD"]);
}

const BASE_METHODS = `  async exportData(): Promise<{ tables: Record<string, unknown> }> {\n    return { tables: {} };\n  }\n\n  async customerSupplierCost(input: { since: number; until: number }): Promise<{ rows: number[] }> {\n    return { rows: [input.since] };\n  }\n`;

describe("deploy-target CLI integration: Durable Object RPC methods (ENG-1148)", () => {
  it("forces migrations=true when a commit adds a method to a bound DO class, logging the class and the method", () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      commitFile(
        work,
        "services/free/src/directory-object.ts",
        DIRECTORY_SOURCE(`${BASE_METHODS}\n  async backfillSupplierCostDaily(now: number, limit = 1): Promise<{ done: boolean }> {\n    return { done: true };\n  }\n`),
        "feat(free): new DO method (ENG-1148)",
      );
      git(work, ["push", "origin", "main"]);
      const { stdout, outputs } = runScript(work, join(root, "do-add-output.txt"));
      assert.equal(outputs.run, "true");
      assert.equal(outputs.migrations, "true");
      assert.match(stdout, /DO methods changed: DirectoryObject added backfillSupplierCostDaily/);
      assert.match(stdout, /migrations: Durable Object methods changed between base and target; forcing full deploy/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces migrations=true when a commit changes a method's parameters or return type", () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      commitFile(
        work,
        "services/free/src/directory-object.ts",
        DIRECTORY_SOURCE(`${BASE_METHODS}\n`).replace("input: { since: number; until: number }", "input: { since: number; until: number; githubId?: number }"),
        "feat(free): widen customerSupplierCost input (ENG-1148)",
      );
      git(work, ["push", "origin", "main"]);
      const { stdout, outputs } = runScript(work, join(root, "do-param-output.txt"));
      assert.equal(outputs.migrations, "true");
      assert.match(stdout, /DO methods changed: DirectoryObject changed customerSupplierCost/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does NOT force migrations=true for a non-DO file, a comment inside a method, or a renamed local variable", () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      commitFile(work, "services/free/src/app.ts", "export const x = 1;\n", "feat(free): non-DO file");
      git(work, ["push", "origin", "main"]);
      const nonDo = runScript(work, join(root, "non-do-output.txt"));
      assert.equal(nonDo.outputs.run, "true");
      assert.equal(nonDo.outputs.migrations, "false", "a non-DO file that does not change DO methods is a split deploy");

      const bodyEdit = DIRECTORY_SOURCE(`  async exportData(): Promise<{ tables: Record<string, unknown> }> {
    // async fakeInComment(shouldNotCount: string): Promise<void>
    const unusedName = 1;
    const renamed = unusedName + 1;
    return { tables: {} };
  }

  async customerSupplierCost(input: { since: number; until: number }): Promise<{ rows: number[] }> {
    const unused = input.since;
    const alsoRenamed = unused;
    return { rows: [alsoRenamed] };
  }
`);
      commitFile(work, "services/free/src/directory-object.ts", bodyEdit, "chore(free): comments and local renames inside method bodies");
      git(work, ["push", "origin", "main"]);
      const bodyRun = runScript(work, join(root, "body-only-output.txt"));
      assert.equal(bodyRun.outputs.run, "true");
      assert.equal(bodyRun.outputs.migrations, "false", "a comment or a renamed local inside a method body is not a method change");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces migrations=true for a removed method and for a method added to another bound DO class", () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      commitFile(work, "services/free/src/other-object.ts", OTHER_SOURCE.replace(`  async ping(): Promise<string> {\n    return "pong";\n  }\n`, `  async ping(): Promise<string> {\n    return "pong";\n  }\n\n  async newThing(a: number): Promise<void> {}\n`), "feat(free): new method on OtherObject");
      git(work, ["push", "origin", "main"]);
      const added = runScript(work, join(root, "other-add-output.txt"));
      assert.equal(added.outputs.migrations, "true");
      assert.match(added.stdout, /DO methods changed: OtherObject added newThing/);

      commitFile(work, "services/free/src/other-object.ts", OTHER_SOURCE.replace(`  async ping(): Promise<string> {\n    return "pong";\n  }\n`, ""), "feat(free): remove every method from OtherObject");
      git(work, ["push", "origin", "main"]);
      const removed = runScript(work, join(root, "other-remove-output.txt"));
      assert.equal(removed.outputs.migrations, "true");
      assert.match(removed.stdout, /DO methods changed: OtherObject removed newThing, ping/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats an unknown DO method state as changed: a bound class missing from services/free/src forces migrations=true", () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      commitFile(work, "services/free/src/app.ts", "export const x = 1;\n", "feat(free): non-DO file");
      git(work, ["push", "origin", "main"]);
      // Drop OtherObject's source from the target: the bound class can no longer be found.
      git(work, ["rm", "-q", "services/free/src/other-object.ts"]);
      git(work, ["commit", "-m", "chore(free): delete other object source"]);
      git(work, ["push", "origin", "main"]);
      const { outputs, stdout } = runScript(work, join(root, "unknown-do-output.txt"));
      assert.equal(outputs.migrations, "true");
      assert.match(stdout, /migrations: unknown whether Durable Object methods changed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Run the script asynchronously (the Promise lets the in-process GitHub API stub answer requests). */
function runScriptAsync(cwd: string, outFile: string, { eventName = "workflow_run", fullDeploy = "", extraEnv = {} as Record<string, string> } = {}): Promise<{ stdout: string; outputs: Record<string, string> }> {
  const env: Record<string, string | undefined> = { ...process.env, GITHUB_EVENT_NAME: eventName, FULL_DEPLOY_INPUT: fullDeploy, GITHUB_OUTPUT: outFile };
  delete env.GITHUB_TOKEN;
  delete env.GITHUB_REPOSITORY;
  delete env.GITHUB_API_URL;
  delete env.GITHUB_RUN_ID;
  Object.assign(env, extraEnv);
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [SCRIPT], { cwd, encoding: "utf8", env }, (error, stdout, stderr) => {
      if (error) reject(new Error(`deploy-target exited ${error.code}: ${stderr || stdout}`));
      else resolve({ stdout, outputs: parseOutputs(outFile) });
    });
  });
}

/** Local GitHub Actions API stub serving successful deploy-free runs and their jobs. */
async function withGithubApiStub(
  fixture: { runs: Array<{ id: number; head_sha: string }>; jobs: Record<string, Array<{ name: string; conclusion: string }>>; failRuns?: boolean },
  fn: (apiBase: string, requests: Array<{ path: string; authorization: string }>) => Promise<void>,
): Promise<void> {
  const requests: Array<{ path: string; authorization: string }> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    requests.push({ path: url.pathname, authorization: String(req.headers.authorization || "") });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/repos/test/installer/actions/workflows/deploy-free.yml/runs") {
      if (fixture.failRuns) return send(500, { message: "stub failure" });
      return send(200, { workflow_runs: fixture.runs });
    }
    const match = /^\/repos\/test\/installer\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname);
    if (match) return send(200, { jobs: fixture.jobs[match[1] ?? ""] ?? [] });
    send(404, { message: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("deploy-target CLI integration: last deployed base (ENG-1280)", () => {
  it("finds a DO method change in an earlier pending commit on manual dispatch (1 Jan #1273 incident)", async () => {
    const { root, work } = setupRepo();
    try {
      const deployed = commitDoBase(work, BASE_METHODS);
      // #1273-like: adds a DirectoryObject RPC method.
      commitFile(
        work,
        "services/free/src/directory-object.ts",
        DIRECTORY_SOURCE(`${BASE_METHODS}\n  async accountTokenTotals(input: { since: number }, adminIds: readonly number[], now: number): Promise<{ rows: number }> {\n    return { rows: [input.since, adminIds.length, now] };\n  }\n`),
        "feat(free): bounded account token totals (#1273)",
      );
      git(work, ["push", "origin", "main"]);
      // #1274-like: a non-DO change on top, so HEAD^1..HEAD no longer sees the DO change.
      const tip = commitFile(work, "services/free/src/app.ts", "export const x = 1;\n", "feat(free): one-off seed route (#1274)");
      git(work, ["push", "origin", "main"]);

      await withGithubApiStub(
        {
          runs: [
            // A newer successful staging-only dispatch: no prod job, must be ignored.
            { id: 9003, head_sha: tip },
            // The actual last production deploy.
            { id: 9002, head_sha: deployed },
          ],
          jobs: {
            "9003": [{ name: "changes", conclusion: "success" }, { name: "staging", conclusion: "success" }],
            "9002": [{ name: "changes", conclusion: "success" }, { name: "staging", conclusion: "success" }, { name: "prod", conclusion: "success" }],
          },
        },
        async (apiBase, requests) => {
          const env = { GITHUB_TOKEN: "test-token", GITHUB_REPOSITORY: "test/installer", GITHUB_API_URL: apiBase, GITHUB_RUN_ID: "9999" };
          const dispatch = await runScriptAsync(work, join(root, "dispatch-stub.txt"), { eventName: "workflow_dispatch", extraEnv: env });
          assert.equal(dispatch.outputs.run, "true");
          assert.equal(dispatch.outputs.migrations, "true", "the DO method in #1273 forces the full deploy");
          assert.equal(dispatch.outputs.target, tip);
          assert.match(dispatch.stdout, /DO methods changed: DirectoryObject added accountTokenTotals/);
          assert.match(dispatch.stdout, new RegExp(`deploy base: ${deployed} \\(source of the last successful production deploy\\)`));
          assert.ok(requests.some((r) => r.authorization === "Bearer test-token"), "the lookup sends the Actions token");
          assert.ok(requests.some((r) => r.path.endsWith("/9003/jobs")), "the staging-only run is checked for a prod job");

          const workflowRun = await runScriptAsync(work, join(root, "workflow-run-stub.txt"), { eventName: "workflow_run", extraEnv: env });
          assert.equal(workflowRun.outputs.run, "true");
          assert.equal(workflowRun.outputs.migrations, "true");
          assert.equal(workflowRun.outputs.target, tip);
          assert.match(workflowRun.stdout, /DO methods changed: DirectoryObject added accountTokenTotals/);

          // Without the lookup (no token, as in the old code path) HEAD^1 misses the earlier DO change.
          const legacy = await runScriptAsync(work, join(root, "dispatch-legacy.txt"), { eventName: "workflow_dispatch" });
          assert.equal(legacy.outputs.run, "true");
          assert.equal(legacy.outputs.migrations, "false", "reproduces the miss when only HEAD^1 is compared");
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces the full deploy when the lookup finds no successful production deploy", async () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      const tip = commitFile(work, "services/free/src/app.ts", "export const x = 1;\n", "feat(free): non-DO file");
      git(work, ["push", "origin", "main"]);
      // Successful staging runs do not establish a production baseline; neither does empty history.
      for (const runs of [[], [{ id: 9003, head_sha: tip }]]) {
        await withGithubApiStub({ runs, jobs: { "9003": [{ name: "staging", conclusion: "success" }] } }, async (apiBase) => {
          const env = { GITHUB_TOKEN: "test-token", GITHUB_REPOSITORY: "test/installer", GITHUB_API_URL: apiBase };
          for (const eventName of ["workflow_dispatch", "workflow_run"]) {
            const result = await runScriptAsync(work, join(root, `no-prod-${runs.length}-${eventName}.txt`), { eventName, extraEnv: env });
            assert.equal(result.outputs.run, "true");
            assert.equal(result.outputs.target, tip);
            assert.equal(result.outputs.migrations, "true", "unchanged DO signatures must not allow an unknown prod baseline to split");
            assert.match(result.stdout, /no successful production deploy found.*forcing the full deploy/);
          }
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces the full deploy when the last deployed commit is not an ancestor of the target", async () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      git(work, ["checkout", "-q", "-b", "previous-prod"]);
      const deployed = commitFile(work, "services/free/src/previous.ts", "export const previous = 1;\n", "feat(free): previous prod branch");
      git(work, ["checkout", "-q", "main"]);
      const tip = commitFile(work, "services/free/src/app.ts", "export const x = 1;\n", "feat(free): divergent target");
      git(work, ["push", "origin", "main"]);
      await withGithubApiStub({ runs: [{ id: 9002, head_sha: deployed }], jobs: { "9002": [{ name: "prod", conclusion: "success" }] } }, async (apiBase) => {
        const env = { GITHUB_TOKEN: "test-token", GITHUB_REPOSITORY: "test/installer", GITHUB_API_URL: apiBase };
        for (const eventName of ["workflow_dispatch", "workflow_run"]) {
          const result = await runScriptAsync(work, join(root, `divergent-prod-${eventName}.txt`), { eventName, extraEnv: env });
          assert.equal(result.outputs.run, "true");
          assert.equal(result.outputs.target, tip);
          assert.equal(result.outputs.migrations, "true", "unchanged DO signatures must not allow a divergent prod baseline to split");
          assert.match(result.stdout, /last deployed source .* is not an ancestor of .*forcing the full deploy/);
          assert.doesNotMatch(result.stdout, /keeping HEAD\^1 as base/);
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails safe to the full deploy when the last deployed base lookup fails", async () => {
    const { root, work } = setupRepo();
    try {
      commitDoBase(work, BASE_METHODS);
      commitFile(work, "services/free/src/app.ts", "export const x = 1;\n", "feat(free): non-DO file");
      git(work, ["push", "origin", "main"]);
      await withGithubApiStub({ runs: [], jobs: {}, failRuns: true }, async (apiBase) => {
        const env = { GITHUB_TOKEN: "test-token", GITHUB_REPOSITORY: "test/installer", GITHUB_API_URL: apiBase };
        const result = await runScriptAsync(work, join(root, "lookup-fail.txt"), { eventName: "workflow_dispatch", extraEnv: env });
        assert.equal(result.outputs.run, "true");
        assert.equal(result.outputs.migrations, "true");
        assert.match(result.stdout, /could not resolve the last deployed source from GitHub Actions/);
        assert.match(result.stdout, /migrations: last deployed base could not be resolved; forcing full deploy/);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("lastDeployedSourceSha (ENG-1280)", () => {
  it("is not attempted without GITHUB_TOKEN or GITHUB_REPOSITORY", async () => {
    const missing = await lastDeployedSourceSha({ env: {}, fetchImpl: (async () => { throw new Error("should not be called"); }) as typeof fetch });
    assert.deepEqual(missing, { sha: null, runId: null, attempted: false, error: null });
  });
});
