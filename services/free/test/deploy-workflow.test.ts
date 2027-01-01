import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROD_OPTIONAL_CI_VARS, REQUIRED_CI_VARS, REQUIRED_WORKER_SECRETS, ciPreflightErrors, ciPreflightWarnings, parseArgs as parsePreflightArgs, workerSecretErrors } from "../scripts/preflight.mjs";
import { STAGING_ANALYTICS_R2_BUCKET, STAGING_HEARTBEAT_WATCH, STAGING_NAME, STAGING_ROUTES, STAGING_SIGNIN_EMAIL_CAPTURE, STAGING_SITE_URL, STAGING_STATUS_PROBE_ORIGIN, STAGING_TEST_EMAIL_ALLOWLIST, parseArgs as parseStagingArgs, stagingConfig, stagingConfigErrors } from "../scripts/staging-config.mjs";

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
  SMOKE_FREE_API_KEY: "smoke-free-key-value",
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

  it("does not require an admin credential with --allow-no-admin (the prod smoke does no admin read)", () => {
    const noAdmin = { ...FULL_CI_ENV, SMOKE_ADMIN_REFRESH_TOKEN: "", SMOKE_ADMIN_TOKEN: "" };
    assert.deepEqual(ciPreflightErrors(noAdmin), ["SMOKE_ADMIN_REFRESH_TOKEN or SMOKE_ADMIN_TOKEN"]);
    assert.deepEqual(ciPreflightErrors(noAdmin, { allowNoAdmin: true }), []);
    assert.deepEqual(ciPreflightErrors({ ...noAdmin, SMOKE_API_KEY: "" }, { allowNoAdmin: true }), ["SMOKE_API_KEY"]);
  });

  it("makes SMOKE_FAST_API_KEY optional on prod (--allow-no-admin) and warns when it is missing (ENG-802)", () => {
    assert.deepEqual(PROD_OPTIONAL_CI_VARS, ["SMOKE_FAST_API_KEY", "SMOKE_FREE_API_KEY"]);
    const prodNoFast = { ...FULL_CI_ENV, SMOKE_FAST_API_KEY: "" };
    assert.deepEqual(ciPreflightErrors(prodNoFast, { allowNoAdmin: true }), []);
    assert.deepEqual(ciPreflightWarnings(prodNoFast, { allowNoAdmin: true }), ["SMOKE_FAST_API_KEY"]);
    assert.deepEqual(ciPreflightWarnings(FULL_CI_ENV, { allowNoAdmin: true }), []);
  });

  it("still requires SMOKE_FAST_API_KEY on staging (plain --ci, allowNoAdmin false)", () => {
    const stagingNoFast = { ...FULL_CI_ENV, SMOKE_FAST_API_KEY: "" };
    assert.deepEqual(ciPreflightErrors(stagingNoFast), ["SMOKE_FAST_API_KEY"]);
    assert.deepEqual(ciPreflightWarnings(stagingNoFast), []);
  });

  it("makes SMOKE_FREE_API_KEY optional on prod (--allow-no-admin) and warns when it is missing (ENG-982)", () => {
    const prodNoFree = { ...FULL_CI_ENV, SMOKE_FREE_API_KEY: "" };
    assert.deepEqual(ciPreflightErrors(prodNoFree, { allowNoAdmin: true }), []);
    assert.deepEqual(ciPreflightWarnings(prodNoFree, { allowNoAdmin: true }), ["SMOKE_FREE_API_KEY"]);
    assert.deepEqual(ciPreflightWarnings(FULL_CI_ENV, { allowNoAdmin: true }), []);
  });

  it("still requires SMOKE_FREE_API_KEY on staging (plain --ci, allowNoAdmin false)", () => {
    const stagingNoFree = { ...FULL_CI_ENV, SMOKE_FREE_API_KEY: "" };
    assert.deepEqual(ciPreflightErrors(stagingNoFree), ["SMOKE_FREE_API_KEY"]);
    assert.deepEqual(ciPreflightWarnings(stagingNoFree), []);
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
    assert.deepEqual(parsePreflightArgs(["--ci"]), { ci: true, worker: false, config: "services/free/wrangler.cloudflare.jsonc", help: false, allowNoAdmin: false });
    assert.equal(parsePreflightArgs(["--ci", "--allow-no-admin"]).allowNoAdmin, true);
    assert.deepEqual(parsePreflightArgs(["--worker", "--config=services/free/.wrangler.staging.jsonc"]), {
      ci: false,
      worker: true,
      config: "services/free/.wrangler.staging.jsonc",
      help: false,
      allowNoAdmin: false,
    });
    assert.deepEqual(parsePreflightArgs(["--help"]).help, true);
    assert.throws(() => parsePreflightArgs([]), /exactly one/);
    assert.throws(() => parsePreflightArgs(["--ci", "--worker"]), /exactly one/);
    assert.throws(() => parsePreflightArgs(["--nope"]), /unknown argument/);
  });
});

describe("staging config derived from prod", () => {
  const prod = JSON.parse(readFileSync(PROD_CONFIG_PATH, "utf8"));

  it("differs from prod only in name, routes, SITE_BASE_URL, STATUS_PROBE_ORIGIN and the staging-only test vars", () => {
    const before = JSON.stringify(prod);
    const staging = stagingConfig(prod);
    assert.equal(JSON.stringify(prod), before, "stagingConfig must not mutate the prod config");
    assert.equal(staging.name, STAGING_NAME);
    assert.equal(staging.name, "directionallylocal-free-staging");
    assert.deepEqual(staging.routes, STAGING_ROUTES);
    assert.equal(staging.vars.SITE_BASE_URL, STAGING_SITE_URL);
    assert.equal(staging.vars.STATUS_PROBE_ORIGIN, STAGING_STATUS_PROBE_ORIGIN);
    assert.equal(staging.vars.STATUS_PROBE_ORIGIN, "https://api-staging.dl.new", "staging status probes must not call the prod API");
    assert.equal(staging.vars.SIGNIN_EMAIL_CAPTURE, STAGING_SIGNIN_EMAIL_CAPTURE);
    assert.equal(staging.vars.SIGNIN_EMAIL_CAPTURE, "true");
    assert.equal(staging.vars.HEARTBEAT_WATCH, STAGING_HEARTBEAT_WATCH);
    assert.equal(staging.vars.HEARTBEAT_WATCH, "false", "ENG-1204: staging's heartbeat cron never posts real alerts");
    assert.equal(staging.vars.PILOT_SIGNUP, "1");
    assert.equal(staging.vars.PILOT_EMAILS, STAGING_TEST_EMAIL_ALLOWLIST);
    assert.equal(staging.vars.PILOT_EMAILS, "@staging.dl.new");
    assert.equal(staging.vars.E2E_ALLOWLIST, STAGING_TEST_EMAIL_ALLOWLIST);
    assert.equal(staging.vars.E2E_ALLOWLIST, "@staging.dl.new");
    assert.equal(staging.workers_dev, false);
    // ENG-1259: staging inherits prod's r2_buckets binding but writes to its own bucket.
    assert.deepEqual(prod.r2_buckets, [{ binding: "ANALYTICS_R2", bucket_name: "dl-analytics-raw" }]);
    assert.deepEqual(staging.r2_buckets, [{ binding: "ANALYTICS_R2", bucket_name: STAGING_ANALYTICS_R2_BUCKET }]);
    assert.equal(staging.r2_buckets[0]?.bucket_name, "dl-analytics-raw-staging");
    for (const key of ["main", "compatibility_date", "send_email", "triggers", "durable_objects", "migrations", "observability"]) {
      assert.deepEqual(staging[key], prod[key], key);
    }
    const prodVars = {
      ...prod.vars,
      SITE_BASE_URL: STAGING_SITE_URL,
      STATUS_PROBE_ORIGIN: STAGING_STATUS_PROBE_ORIGIN,
      SIGNIN_EMAIL_CAPTURE: STAGING_SIGNIN_EMAIL_CAPTURE,
      HEARTBEAT_WATCH: STAGING_HEARTBEAT_WATCH,
      PILOT_SIGNUP: "1",
      PILOT_EMAILS: STAGING_TEST_EMAIL_ALLOWLIST,
      E2E_ALLOWLIST: STAGING_TEST_EMAIL_ALLOWLIST,
    };
    assert.deepEqual(staging.vars, prodVars);
    for (const key of ["SIGNIN_EMAIL_CAPTURE", "HEARTBEAT_WATCH", "PILOT_SIGNUP", "PILOT_EMAILS", "E2E_ALLOWLIST"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(prod.vars, key), false, `prod must not set ${key}`);
    }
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
    assert.equal(staging.routes.some((route: { pattern: string; zone_name?: string }) => route.pattern === "api-staging.dl.new/mcp" && route.zone_name === "dl.new"), true, "staging routes /mcp for the hosted MCP endpoint (ENG-970)");
    assert.deepEqual(stagingConfigErrors(staging), []);
  });

  it("routes the seed and smoke bootstrap APIs to the staging Worker", () => {
    const staging = stagingConfig(prod);
    for (const path of ["admin/*", "web/*"]) {
      assert.ok(staging.routes.some((route: { pattern: string; zone_name?: string }) =>
        route.pattern === `api-staging.dl.new/${path}` && route.zone_name === "dl.new"), path);
    }
  });

  it("stagingConfigErrors catches a leaked prod route, wrong name or wrong site URL", () => {
    const good = stagingConfig(prod);
    assert.match(stagingConfigErrors({ ...good, routes: [{ pattern: "api.dl.new/v1/*", zone_name: "dl.new" }] }).join("; "), /routes are/);
    assert.match(stagingConfigErrors({ ...good, routes: [{ pattern: "api-staging.dl.new/v1/*", zone_name: "dl.new" }, { pattern: "admin.directionallylocal.com", custom_domain: true }] }).join("; "), /prod custom domains/);
    assert.match(stagingConfigErrors({ ...good, name: "directionallylocal-free" }).join("; "), /name is/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, SITE_BASE_URL: "https://dl.new" } }).join("; "), /SITE_BASE_URL/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, STATUS_PROBE_ORIGIN: "https://api.dl.new" } }).join("; "), /STATUS_PROBE_ORIGIN/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, SIGNIN_EMAIL_CAPTURE: "false" } }).join("; "), /SIGNIN_EMAIL_CAPTURE/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, HEARTBEAT_WATCH: "true" } }).join("; "), /HEARTBEAT_WATCH/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, PILOT_SIGNUP: "0" } }).join("; "), /PILOT_SIGNUP/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, PILOT_EMAILS: "@example.com" } }).join("; "), /PILOT_EMAILS/);
    assert.match(stagingConfigErrors({ ...good, vars: { ...good.vars, E2E_ALLOWLIST: "@example.com" } }).join("; "), /E2E_ALLOWLIST/);
    assert.match(stagingConfigErrors({ ...good, workers_dev: true }).join("; "), /workers_dev/);
  });

  it("stagingConfigErrors catches a missing ANALYTICS_R2 binding or the prod bucket name (ENG-1259)", () => {
    const good = stagingConfig(prod);
    assert.match(stagingConfigErrors({ ...good, r2_buckets: [] }).join("; "), /r2_buckets has no ANALYTICS_R2 binding/);
    assert.match(stagingConfigErrors({ ...good, r2_buckets: [{ binding: "OTHER", bucket_name: "x" }] }).join("; "), /r2_buckets has no ANALYTICS_R2 binding/);
    assert.match(
      stagingConfigErrors({ ...good, r2_buckets: [{ binding: "ANALYTICS_R2", bucket_name: "dl-analytics-raw" }] }).join("; "),
      /ANALYTICS_R2 bucket is "dl-analytics-raw", expected "dl-analytics-raw-staging"/,
    );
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
    for (const name of ["SMOKE_API_KEY", "SMOKE_FAST_API_KEY", "SMOKE_FREE_API_KEY", "SMOKE_ADMIN_REFRESH_TOKEN", "SMOKE_STATUS_READ_KEY", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PRODUCT_ENG_WEBHOOK_URL"]) {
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

  it("gates prod on the production environment (no required reviewers) and deploys through the canary", () => {
    const prodJob = workflow.slice(prodAt);
    assert.match(prodJob, /environment: production/);
    assert.match(prodJob, /canary\.mjs --config="\$PROD_CONFIG"/);
    assert.match(prodJob, /PRODUCT_ENG_WEBHOOK_URL: \$\{\{ secrets\.PRODUCT_ENG_WEBHOOK_URL \}\}/);
    assert.match(prodJob, /needs\.changes\.outputs\.migrations == 'true' && '--migrations-changed' \|\| ''/);
    assert.equal(prodJob.includes('deploy -c "$PROD_CONFIG"'), false, "no plain wrangler deploy to prod");
    assert.match(prodJob, /inputs\.staging_only != true/);
  });

  it("computes whether migrations changed and runs the canary on staging behind staging_canary", () => {
    assert.match(workflow, /migrations: \$\{\{ steps\.diff\.outputs\.migrations \}\}/);
    assert.match(workflow, /node services\/free\/scripts\/deploy-target\.mjs/);
    assert.match(workflow, /staging_only:/);
    assert.match(workflow, /staging_canary:/);
    const stagingJob = workflow.slice(stagingAt, prodAt);
    assert.match(stagingJob, /if: inputs\.staging_canary != true/);
    assert.match(stagingJob, /if: inputs\.staging_canary == true/);
    assert.match(stagingJob, /canary\.mjs --config="\$STAGING_CONFIG" --skip-smoke/);
  });

  it("resolves and guards the deploy target before staging/prod work (ENG-962)", () => {
    const changesJob = workflow.slice(workflow.indexOf("  changes:"), stagingAt);
    assert.match(changesJob, /fetch-depth: 0/);
    assert.match(changesJob, /node services\/free\/scripts\/deploy-target\.mjs/);
    assert.match(changesJob, /GITHUB_EVENT_NAME: \$\{\{ github\.event_name \}\}/);
    assert.match(changesJob, /FULL_DEPLOY_INPUT: \$\{\{ inputs\.full_deploy \}\}/);
    assert.match(workflow, /target: \$\{\{ steps\.diff\.outputs\.target \}\}/);
    const targetRef = "ref: ${{ needs.changes.outputs.target || github.event.workflow_run.head_sha || github.sha }}";
    const targetSha = "CANARY_SOURCE_SHA: ${{ needs.changes.outputs.target || github.event.workflow_run.head_sha || github.sha }}";
    const stagingJob = workflow.slice(stagingAt, prodAt);
    const prodJob = workflow.slice(prodAt);
    assert.ok(stagingJob.includes(targetRef), "staging checkout uses the resolved target");
    assert.ok(prodJob.includes(targetRef), "prod checkout uses the resolved target");
    assert.ok(stagingJob.includes(targetSha), "staging canary uses the resolved target");
    assert.ok(prodJob.includes(targetSha), "prod canary uses the resolved target");
    assert.equal(workflow.includes("git diff --name-only HEAD^1 HEAD"), false, "old inline diff is gone");
  });

  it("can be proven green by a manual dispatch before FREE_CI_DEPLOY is set, without touching prod (ENG-802)", () => {
    // The changes job allows a manual dispatch even while the rollout switch is off.
    assert.match(workflow, /\(github\.event_name == 'workflow_dispatch' \|\|\s+\(vars\.FREE_CI_DEPLOY == 'true' && vars\.FREE_CI_DEPLOY_FREEZE != 'true'\)\)/);
    // While the switch is off, a manual dispatch skips the prod job; workflow_run only runs with the switch on.
    // staging_only skips prod too (ENG-803), so the two conditions both sit on the prod `if:`.
    const prodJob = workflow.slice(prodAt);
    assert.match(prodJob, /if: needs\.changes\.outputs\.run == 'true' && inputs\.staging_only != true && \(vars\.FREE_CI_DEPLOY == 'true' \|\| github\.event_name != 'workflow_dispatch'\)/);
  });

  it("skips automatic workflow_run deploys while FREE_CI_DEPLOY_FREEZE is 'true', without blocking a manual dispatch (ENG-1180)", () => {
    const changesJob = workflow.slice(workflow.indexOf("  changes:"), stagingAt);
    assert.match(changesJob, /vars\.FREE_CI_DEPLOY_FREEZE != 'true'/);
    const stagingJob = workflow.slice(stagingAt, prodAt);
    const prodJob = workflow.slice(prodAt);
    assert.equal(stagingJob.includes("FREE_CI_DEPLOY_FREEZE"), false, "the freeze does not block the staging job");
    assert.equal(prodJob.includes("FREE_CI_DEPLOY_FREEZE"), false, "the freeze does not block the prod job");
  });

  it("mints a staging admin token from the staging key, checks the dl-test seed freshness, then smokes staging (ENG-802)", () => {
    const stagingJob = workflow.slice(stagingAt, prodAt);
    const prodJob = workflow.slice(prodAt);
    const mintAt = stagingJob.indexOf("mint-admin-token.mjs");
    const preflightAt = stagingJob.indexOf("preflight.mjs --ci");
    const deployAt = stagingJob.indexOf("deploy -c \"$STAGING_CONFIG\"");
    const workerPreflightAt = stagingJob.indexOf("preflight.mjs --worker");
    const seedCheckAt = stagingJob.indexOf("seed-staging-config.mjs --check");
    const smokeAt = stagingJob.indexOf("smoke.mjs --staging");
    assert.ok(mintAt > 0 && mintAt < preflightAt, "the staging admin token is minted before the CI preflight checks it");
    assert.ok(seedCheckAt > workerPreflightAt && seedCheckAt < smokeAt, "the seed freshness check runs after the Worker preflight and before the staging smoke");
    assert.ok(deployAt < seedCheckAt);
    assert.match(stagingJob, /seed-staging-config\.mjs --check --staging-url=https:\/\/api-staging\.dl\.new --max-age-seconds=900/);
    assert.match(stagingJob, /secrets\.STAGING_ADMIN_SIGNING_KEY/);
    assert.match(stagingJob, /smoke\.mjs --staging --api-base=https:\/\/api-staging\.dl\.new --site-url=https:\/\/staging\.dl\.new --wait-probes=420/);
    // The minted SMOKE_ADMIN_TOKEN flows from $GITHUB_ENV; a step-level env: line would blank it.
    assert.equal(stagingJob.includes("SMOKE_ADMIN_TOKEN: ${{ secrets.SMOKE_ADMIN_TOKEN }}"), false);
  });

  it("never puts a prod signing key or prod admin credential in GitHub; the prod smoke reads no admin config (ENG-802)", () => {
    const stagingJob = workflow.slice(stagingAt, prodAt);
    const prodJob = workflow.slice(prodAt);
    // No prod signing key / prod admin token anywhere.
    for (const forbidden of [/PROD_ADMIN_SIGNING_KEY/, /PROD_ADMIN_GITHUB_ID/, /PROD_ADMIN_LOGIN/, /PROD_ADMIN_TOKEN/, /PROD_ADMIN_REFRESH_TOKEN/, /secrets\.ADMIN_SIGNING_KEY/, /secrets\.ADMIN_GITHUB_ID/, /secrets\.ADMIN_LOGIN/]) {
      assert.equal(forbidden.test(workflow), false, String(forbidden));
    }
    // The prod job has no mint step, no SMOKE_ADMIN_* env and preflights with --allow-no-admin.
    assert.equal(prodJob.includes("mint-admin-token.mjs"), false);
    assert.equal(prodJob.includes("SMOKE_ADMIN_REFRESH_TOKEN"), false);
    assert.equal(prodJob.includes("SMOKE_ADMIN_TOKEN"), false);
    assert.match(prodJob, /preflight\.mjs --ci --allow-no-admin/);
    // The staging job still mints from the staging signing key only.
    assert.match(stagingJob, /mint-admin-token\.mjs --key-env=ADMIN_SIGNING_KEY --id-env=ADMIN_GITHUB_ID --login-env=ADMIN_LOGIN --out=SMOKE_ADMIN_TOKEN/);
    assert.equal(stagingJob.includes("PROD_ADMIN"), false);
  });

  it("records the staging version before a plain deploy and rolls back on failure (ENG-999)", () => {
    const stagingJob = workflow.slice(stagingAt, prodAt);
    const prodJob = workflow.slice(prodAt);
    const deriveAt = stagingJob.indexOf("staging-config.mjs");
    const recordAt = stagingJob.indexOf('staging-rollback.mjs --config="$STAGING_CONFIG" --state-file="$RUNNER_TEMP/staging-rollback.json" --record');
    const deployAt = stagingJob.indexOf('deploy -c "$STAGING_CONFIG"');
    assert.ok(recordAt > 0, "staging job records the baseline");
    assert.ok(deriveAt > 0 && deriveAt < recordAt, "the record step runs after deriving the staging config");
    assert.ok(deployAt > recordAt, "the record step runs before the plain deploy");
    const recordStep = stagingJob.slice(stagingJob.lastIndexOf("- name:", recordAt), recordAt);
    assert.match(recordStep, /if: inputs\.staging_canary != true/);
    assert.match(stagingJob, /staging-rollback\.mjs --config="\$STAGING_CONFIG" --state-file="\$RUNNER_TEMP\/staging-rollback\.json" --rollback/);
    assert.equal(prodJob.includes("staging-rollback.mjs"), false, "prod job does not call staging-rollback.mjs");
  });

  it("has the full-deploy escape hatch (dispatch input and Deploy: full commit trailer) and the cleanup step", () => {
    assert.match(workflow, /full_deploy:/);
    assert.match(workflow, /inputs\.full_deploy/);
    assert.match(workflow, /FULL_DEPLOY_INPUT: \$\{\{ inputs\.full_deploy \}\}/);
    assert.match(workflow, /deploy-target\.mjs/);
    assert.match(workflow, /--state-file="\$RUNNER_TEMP\/canary-state\.json"/);
    assert.match(workflow, /if: cancelled\(\) \|\| failure\(\)/);
    assert.equal(workflow.split("--cleanup --state-file").length - 1, 2, "one cleanup step in staging and one in prod");
    const prodJob = workflow.slice(prodAt);
    assert.match(prodJob, /canary\.mjs --config="\$PROD_CONFIG" --cleanup --state-file="\$RUNNER_TEMP\/canary-state\.json"/);
    assert.match(prodJob, /PRODUCT_ENG_WEBHOOK_URL: \$\{\{ secrets\.PRODUCT_ENG_WEBHOOK_URL \}\}/);
  });
});
