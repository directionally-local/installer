import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

/**
 * ENG-1068: the release workflow can publish npm packages, release bundles and deploy the
 * install site. Every job that can do any of that runs only from main, in a protected
 * environment, without install scripts, and never overwrites an existing release asset.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOW = join(HERE, "..", ".github", "workflows", "release.yml");

interface Step {
  uses?: string;
  run?: string;
}

interface Job {
  if?: string;
  environment?: string;
  steps?: Step[];
}

const wf = parseYaml(readFileSync(WORKFLOW, "utf8")) as { jobs?: Record<string, Job> };
const jobs: Record<string, Job> = wf.jobs ?? {};
const MAIN = "github.ref == 'refs/heads/main'";
const PRIVILEGED = ["release-please", "publish", "bundle", "publish-bundles", "publish-bundles-r2", "deploy-site"];

function job(name: string): Job {
  const j = jobs[name];
  assert.ok(j, `job ${name} exists`);
  return j;
}

function runs(name: string): string {
  return (job(name).steps ?? []).map((s) => String(s.run ?? "")).join("\n");
}

describe("release workflow hardening (ENG-1068)", () => {
  for (const name of PRIVILEGED) {
    it(`${name} only runs from main`, () => {
      const j = job(name);
      assert.ok(String(j.if ?? "").includes(MAIN), `${name}: if must require ${MAIN}`);
      if (name !== "release-please" && name !== "publish-bundles-r2") {
        assert.match(
          String(j.if ?? ""),
          /needs\.release-please\.outputs\.release_created == 'true' \|\| github\.event_name == 'workflow_dispatch'/,
          name,
        );
      }
    });
  }

  it("publish, bundle and publish-bundles use the npm environment; deploy and R2 use cloudflare", () => {
    assert.equal(job("publish").environment, "npm");
    assert.equal(job("bundle").environment, "npm");
    assert.equal(job("publish-bundles").environment, "npm");
    assert.equal(job("publish-bundles-r2").environment, "cloudflare");
    assert.equal(job("deploy-site").environment, "cloudflare");
  });

  it("npm ci never runs install scripts; the publish build steps are explicit", () => {
    for (const [name, j] of Object.entries(jobs)) {
      for (const step of j.steps ?? []) {
        for (const line of String(step.run ?? "").split("\n")) {
          if (/\bnpm ci\b/.test(line)) assert.match(line, /npm ci --ignore-scripts\b/, `${name}: ${line.trim()}`);
        }
      }
    }
    for (const cmd of ["npm run typecheck", "npm test", "npm run build"]) {
      assert.ok(runs("publish").includes(cmd), `publish runs ${cmd}`);
    }
    assert.match(runs("publish"), /npm ci --ignore-scripts/);
    assert.match(runs("deploy-site"), /npm ci --ignore-scripts/);
  });

  it("never overwrites release assets (no --clobber)", () => {
    for (const [name, j] of Object.entries(jobs)) {
      for (const step of j.steps ?? []) assert.doesNotMatch(String(step.run ?? ""), /--clobber/, name);
    }
    const upload = runs("publish-bundles");
    assert.match(upload, /gh release upload "v\$VERSION" bundles\/\*\.tar\.gz -R/);
    assert.match(upload, /gh release upload "v\$VERSION" bundles\/dl-bundles\.txt -R/);
  });

  it("every action is pinned to a full commit SHA", () => {
    for (const [name, j] of Object.entries(jobs)) {
      for (const step of j.steps ?? []) {
        if (!step.uses) continue;
        assert.match(String(step.uses), /^[^@\s]+@[0-9a-f]{40}$/, `${name}: ${step.uses}`);
      }
    }
  });
});
