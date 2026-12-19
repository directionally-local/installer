import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REQUIRED_CI_VARS, REQUIRED_WORKER_SECRETS, ciPreflightErrors, parseArgs as parsePreflightArgs, workerSecretErrors } from "../scripts/preflight.mjs";
import { STAGING_NAME, STAGING_ROUTES, STAGING_SITE_URL, STAGING_STATUS_PROBE_ORIGIN, parseArgs as parseStagingArgs, stagingConfig, stagingConfigErrors } from "../scripts/staging-config.mjs";

/**
 * ENG-405 step 2: the deploy preflight (CI secrets + Worker secrets), the staging config derived
 * from prod's, and the deploy-free workflow's structure (staging before prod, approval gate on
 * prod, rollback on a failed prod smoke).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const PROD_CONFIG_PATH = join(REPO, "services", "free", "wrangler.cloudflare.jsonc");
const WORKFLOW_PATH = join(REPO, ".github", "workflows", "deploy-free.yml");

const FULL_CI_ENV: Record<string, string> = {
  CLOUDFLARE_API_TOKEN: "cf-token-value",
  CLOUDFLARE_ACCOUNT_ID: "account-id-value",
  SMOKE_API_KEY: "smoke-key-value",
  SMOKE_FAST_API_KEY: "smoke-fast-key-value",
  SMOKE_ADMIN_REFRESH_TOKEN: "admin-refresh-value",
  SMOKE_STATUS_READ_KEY: "status-read-value",
  PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.example/product-eng",
};

describe("preflight --ci", () => {
  it("passes when every required CI secret/var is present", () => {
    assert.deepEqual(ciPreflightErrors(FULL_CI_ENV), []);
    assert.equal(REQUIRED_CI_VARS.includes("CLOUDFLARE_API_TOKEN"), true);
    assert.equal(REQUIRED_CI_VARS.includes("SMOKE_STATUS_READ_KEY"), true);
    assert.equal(REQUIRED_CI_VARS.includes("PRODUCT_ENG_WEBHOOK_URL"), true);
  });

  it("reports a missing PRODUCT_ENG_WEBHOOK_URL (the canary rollback post needs it)", () => {
    assert.deepEqual(ciPreflightErrors({ ...FULL_CI_ENV, PRODUCT_ENG_WEBHOOK_URL: "" }), ["PRODUCT_ENG_WEBHOOK_URL"]);
    assert.deepEqual(ciPreflightErrors({ ...FULL_CI_ENV, PRODUCT_ENG_WEBHOOK_URL: undefined }), ["PRODUCT_ENG_WEBHOOK_URL"]);
  });

  it("names every missing secret and treats empty/whitespace as missing", () => {
    const errors = ciPreflightErrors({ ...FULL_CI_ENV, SMOKE_API_KEY: "", SMOKE_STATUS_READ_KEY: "   ", CLOUDFLARE_ACCOUNT_ID: undefined });
    assert.deepEqual(errors.sort(), ["CLOUDFLARE_ACCOUNT_ID", "SMOKE_API_KEY", "SMOKE_STATUS_READ_KEY"]);
  });

  it("accepts either SMOKE_ADMIN_REFRESH_TOKEN or SMOKE_ADMIN_TOKEN, and reports the pair when both are missing", () => {
    const withoutRefresh = { ...FULL_CI_ENV, SMOKE_ADMIN_REFRESH_TOKEN: undefined, SMOKE_ADMIN_TOKEN: "admin-bearer" };
    assert.deepEqual(ciPreflightErrors(withoutRefresh), []);
    const neither = { ...FULL_CI_ENV, SMOKE_ADMIN_REFRESH_TOKEN: "", SMOKE_ADMIN_TOKEN: "" };
    assert.deepEqual(ciPreflightErrors(neither), ["SMOKE_ADMIN_REFRESH_TOKEN or SMOKE_ADMIN_TOKEN"]);
  });

  it("reports names only, never values", () => {
    const errors = ciPreflightErrors({ ...FULL_CI_ENV, SMOKE_API_KEY: "" });
    assert.deepEqual(errors, ["SMOKE_API_KEY"]);
    for (const value of Object.values(FULL_CI_ENV)) assert.equal(errors.join(" ").includes(value), false);
  });
});

describe("preflight --worker", () => {
  it("passes when the Worker lists every required secret (wrangler secret list JSON shape)", () => {
    const listed = REQUIRED_WORKER_SECRETS.map((name) => ({ name, type: "secret_text" }));
    listed.push({ name: "SOME_OTHER_SECRET", type: "secret_text" });
    assert.deepEqual(workerSecretErrors(listed), []);
  });

  it("reports the missing Worker secrets (STATUS_PROBE_KEY / STATUS_READ_KEY were both missing once)", () => {
    assert.deepEqual(workerSecretErrors([{ name: "ALERT_EMAIL_TO" }]), ["STATUS_PROBE_KEY", "STATUS_READ_KEY"]);
    assert.deepEqual(workerSecretErrors([{ name: "STATUS_PROBE_KEY" }, { name: "STATUS_READ_KEY" }]), ["ALERT_EMAIL_TO"]);
    assert.deepEqual(workerSecretErrors([]), [...REQUIRED_WORKER_SECRETS]);
    assert.deepEqual(workerSecretErrors("not an array"), [...REQUIRED_WORKER_SECRETS]);
  });

  it("parses CLI flags and requires exactly one mode", () => {
    assert.deepEqual(parsePreflightArgs(["--ci"]), { ci: true, worker: false, config: "services/free/wrangler.cloudflare.jsonc", help: false });
    assert.deepEqual(parsePreflightArgs(["--worker", "--config=services/free/.wrangler.staging.jsonc"]), {
      ci: false,
      worker: true,
      config: "services/free/.wrangler.staging.jsonc",
      help: false,
    });
    assert.deepEqual(parsePreflightArgs(["--help"]).help, true);
    assert.throws(() => parsePreflightArgs([]), /exactly one/);
    assert.throws(() => parsePreflightArgs(["--ci", "--worker"]), /exactly one/);
    assert.throws(() => parsePreflightArgs(["--nope"]), /unknown argument/);
  });
});

describe("staging config derived from prod", () => {
  const prod = JSON.parse(readFileSync(PROD_CONFIG_PATH, "utf8"));

  it("differs from prod only in name, routes, SITE_BASE_URL and STATUS_PROBE_ORIGIN", () => {
    const before = JSON.stringify(prod);
    const staging = stagingConfig(prod);
    assert.equal(JSON.stringify(prod), before, "stagingConfig must not mutate the prod config");
    assert.equal(staging.name, STAGING_NAME);
    assert.equal(staging.name, "directionallylocal-free-staging");
    assert.deepEqual(staging.routes, STAGING_ROUTES);
    assert.equal(staging.vars.SITE_BASE_URL, STAGING_SITE_URL);
    assert.equal(staging.vars.STATUS_PROBE_ORIGIN, STAGING_STATUS_PROBE_ORIGIN);
    assert.equal(staging.vars.STATUS_PROBE_ORIGIN, "https://api-staging.dl.new", "staging status probes must not call the prod API");
    assert.equal(staging.workers_dev, false);
    for (const key of ["main", "compatibility_date", "send_email", "triggers", "durable_objects", "migrations", "observability"]) {
      assert.deepEqual(staging[key], prod[key], key);
    }
    const prodVars = { ...prod.vars, SITE_BASE_URL: STAGING_SITE_URL, STATUS_PROBE_ORIGIN: STAGING_STATUS_PROBE_ORIGIN };
    assert.deepEqual(staging.vars, prodVars);
  });

  it("never claims a prod custom domain", () => {
    const staging = stagingConfig(prod);
    for (const route of staging.routes) {
      assert.equal(Boolean(route.custom_domain), false);
      assert.equal(String(route.pattern).includes("api.dl.new"), false);
      assert.equal(String(route.pattern).includes("directionallylocal.com"), false);
    }
    assert.match(staging.routes[0].pattern, /^api-staging\.dl\.new\//);
    assert.equal(staging.routes.some((route: { pattern: string; zone_name?: string }) => route.pattern === "api-staging.dl.new/health" && route.zone_name === "dl.new"), true, "staging routes /health for the canary probe");
    assert.deepEqual(stagingConfigErrors(staging), []);
  });

  it("stagingConfigErrors catches a leaked prod route, wrong name or wrong site URL", () => {
    const good = stagingConfig(prod);
    assert.match(stagingConfigErrors({ ...good, routes: [{ pattern: "api.dl.new/v1/*", zone_name: "dl.new" }] }).join("; "), /routes are/);
    assert.match(stagingConfigErrors({ ...good, routes: [{ pattern: "api-staging.dl.new/v1/*", zone_name: "dl.new" }, { pattern: "admin.directionallylocal.com", custom_domain: true }] }).join("; "), /prod custom domains/);
    assert.match(stagingConfigErrors({ ...good, name: "directionallylocal-free" }).join("; "), /name is/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, SITE_BASE_URL: "https://dl.new" } }).join("; "), /SITE_BASE_URL/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, STATUS_PROBE_ORIGIN: "https://api.dl.new" } }).join("; "), /STATUS_PROBE_ORIGIN/);
    assert.match(stagingConfigErrors({ ...good, workers_dev: true }).join("; "), /workers_dev/);
  });

  it("parses CLI flags", () => {
    assert.deepEqual(parseStagingArgs(["--prod=a.json", "--out=b.json"]).prod, "a.json");
    assert.deepEqual(parseStagingArgs(["--out=b.json"]).out, "b.json");
    assert.throws(() => parseStagingArgs(["--nope"]), /unknown argument/);
  });
});

describe("deploy-free workflow", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  const stagingAt = workflow.indexOf("  staging:");
  const prodAt = workflow.indexOf("  prod:");

  it("runs only after CI is green on main, behind the FREE_CI_DEPLOY switch", () => {
    assert.match(workflow, /workflow_run:/);
    assert.match(workflow, /workflows: \[CI\]/);
    assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/);
    assert.match(workflow, /vars\.FREE_CI_DEPLOY == 'true'/);
  });

  it("preflights CI secrets and Worker secrets in both jobs", () => {
    assert.equal(workflow.split("preflight.mjs --ci").length - 1, 2, "one --ci preflight in staging and one in prod");
    assert.equal(workflow.split("preflight.mjs --worker").length - 1, 2, "one --worker preflight in staging and one in prod");
    for (const name of ["SMOKE_API_KEY", "SMOKE_FAST_API_KEY", "SMOKE_ADMIN_REFRESH_TOKEN", "SMOKE_STATUS_READ_KEY", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PRODUCT_ENG_WEBHOOK_URL"]) {
      assert.match(workflow, new RegExp(`secrets\\.${name}`), name);
    }
  });

  it("deploys staging, then smokes staging against the staging hosts before prod", () => {
    assert.ok(stagingAt > 0 && prodAt > stagingAt, "staging job precedes prod job");
    const stagingJob = workflow.slice(stagingAt, prodAt);
    assert.match(stagingJob, /staging-config\.mjs/);
    assert.ok(stagingJob.indexOf("deploy -c \"$STAGING_CONFIG\"") < stagingJob.indexOf("smoke.mjs --staging"), "staging smoke runs after the staging deploy");
    assert.match(stagingJob, /smoke\.mjs --staging --api-base=https:\/\/api-staging\.dl\.new --site-url=https:\/\/staging\.dl\.new/);
    assert.match(workflow, /needs: \[changes, staging\]/);
  });

  it("gates prod on the production environment (one-click approval) and rolls back when prod smoke fails", () => {
    const prodJob = workflow.slice(prodAt);
    assert.match(prodJob, /environment: production/);
    assert.ok(prodJob.indexOf("deploy -c \"$PROD_CONFIG\"") < prodJob.indexOf("smoke.mjs"), "prod smoke runs after the prod deploy");
    assert.match(prodJob, /if: failure\(\) && steps\.deploy\.outcome == 'success'/);
    assert.match(prodJob, /rollback -c "\$PROD_CONFIG" --yes/);
    assert.ok(prodJob.indexOf("smoke.mjs") < prodJob.indexOf("rollback -c"), "rollback step comes after the prod smoke");
  });

  it("can be proven green by a manual dispatch before FREE_CI_DEPLOY is set, without touching prod (ENG-802)", () => {
    // The changes job allows a manual dispatch even while the rollout switch is off.
    assert.match(workflow, /\(vars\.FREE_CI_DEPLOY == 'true' \|\| github\.event_name == 'workflow_dispatch'\)/);
    // While the switch is off, a manual dispatch skips the prod job; workflow_run only runs with the switch on.
    const prodJob = workflow.slice(prodAt);
    assert.match(prodJob, /if: needs\.changes\.outputs\.run == 'true' && \(vars\.FREE_CI_DEPLOY == 'true' \|\| github\.event_name != 'workflow_dispatch'\)/);
  });

  it("mints admin tokens, then seeds staging's settings from prod before the staging smoke (ENG-802)", () => {
    const stagingJob = workflow.slice(stagingAt, prodAt);
    const mintAt = stagingJob.indexOf("mint-admin-token.mjs");
    const preflightAt = stagingJob.indexOf("preflight.mjs --ci");
    const deployAt = stagingJob.indexOf("deploy -c \"$STAGING_CONFIG\"");
    const workerPreflightAt = stagingJob.indexOf("preflight.mjs --worker");
    const seedAt = stagingJob.indexOf("seed-staging-config.mjs");
    const smokeAt = stagingJob.indexOf("smoke.mjs --staging");
    assert.ok(mintAt > 0 && mintAt < preflightAt, "the staging admin token is minted before the CI preflight checks it");
    assert.ok(seedAt > workerPreflightAt && seedAt < smokeAt, "the seed runs after the Worker preflight and before the staging smoke");
    assert.ok(deployAt < seedAt);
    assert.match(stagingJob, /seed-staging-config\.mjs --prod-url=https:\/\/free\.directionallylocal\.com --staging-url=https:\/\/api-staging\.dl\.new/);
    assert.match(stagingJob, /secrets\.PROD_ADMIN_REFRESH_TOKEN/);
    assert.match(stagingJob, /secrets\.STAGING_ADMIN_SIGNING_KEY/);
    assert.match(stagingJob, /secrets\.PROD_ADMIN_SIGNING_KEY/);
    assert.match(stagingJob, /smoke\.mjs --staging --api-base=https:\/\/api-staging\.dl\.new --site-url=https:\/\/staging\.dl\.new --wait-probes=420/);
    // The minted SMOKE_ADMIN_TOKEN flows from $GITHUB_ENV; a step-level env: line would blank it.
    assert.equal(stagingJob.includes("SMOKE_ADMIN_TOKEN: ${{ secrets.SMOKE_ADMIN_TOKEN }}"), false);
    // The prod job mints its admin token too (a no-op when the environment uses SMOKE_ADMIN_REFRESH_TOKEN).
    assert.match(workflow.slice(prodAt), /mint-admin-token\.mjs --key-env=ADMIN_SIGNING_KEY --id-env=ADMIN_GITHUB_ID --login-env=ADMIN_LOGIN --out=SMOKE_ADMIN_TOKEN/);
  });
});
