import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASH_MENTION,
  CLOUDFLARE_API_BASE,
  DO_CHECK_USER_AGENT,
  PROBE_USER_AGENT,
  buildCanaryUploadMessage,
  buildSlackText,
  deploymentSourceLabel,
  deriveApiBase,
  deriveHealthBase,
  evaluateGate,
  isExceptionStatus,
  isTransientVersionNotFound,
  matchesDeployFreeJob,
  matchesDeployFreeRun,
  modelProbesFromPlans,
  parseArgs,
  parseCanaryUploadMessage,
  parseCanaryUploadProvenance,
  parseDeploymentProvenance,
  parseDeploymentStatus,
  parseDeploymentVersions,
  parseUploadedVersionId,
  parseVersionList,
  pendingMigrations,
  pickNewVersionId,
  planZoneRouteSync,
  readConfig,
  readStateFile,
  resolveCanarySourceSha,
  resolvePendingMigrations,
  rollbackCommand,
  runCanary,
  runCleanup,
  runDirectoryDrain,
  runDirectoryWarm,
  runProbeRound,
  summarizeTraffic,
  syncWorkerRoutes,
  versionOverrideHeader,
  zoneRoutesFromConfig,
} from "../scripts/canary.mjs";
import { STAGING_ROUTES, stagingConfig } from "../scripts/staging-config.mjs";

/**
 * ENG-803: the canary gate's decision function, its parsing helpers, the forced-probe round and
 * the run loop (upload -> split -> gate -> promote or rollback + Slack post).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const PROD_CONFIG = join(REPO, "services", "free", "wrangler.cloudflare.jsonc");

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const BASE_ENV: Record<string, string> = {
  CLOUDFLARE_API_TOKEN: "cf-token-value",
  CLOUDFLARE_ACCOUNT_ID: "account-id-value",
  SMOKE_API_KEY: "dl_sk_standard_key",
  SMOKE_FAST_API_KEY: "dl_sk_fast_key",
  SMOKE_FREE_API_KEY: "dl_sk_free_key",
  PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.test/services/eng",
  WRANGLER: "wrangler@4.156.2",
  GITHUB_REPOSITORY: "directionally-local/installer",
};

/** Live `wrangler deployments status --json` shape (20 Dec 2026): triggered_by deployment. */
const LIVE_DEPLOYMENT = {
  id: "82da8535-99a7-4ffd-bb91-f19f5d6d35f1",
  source: "wrangler",
  strategy: "percentage",
  author_email: "ops@example.com",
  annotations: { "workers/message": "canary promote 100%", "workers/triggered_by": "deployment" },
  versions: [{ version_id: "a9fc27a3-bc1d-4f35-8af6-d4f8b26d30f4", percentage: 100 }],
  created_on: "2026-12-20T07:34:43.938502Z",
};

/** Live `wrangler deployments list --json` shape (20 Dec 2026): Secret Change deployment. */
const LIVE_SECRET_DEPLOYMENT = {
  id: "004aa4b9-c588-4cad-bde7-1befe6b0e2ce",
  source: "wrangler",
  strategy: "percentage",
  author_email: "ops@example.com",
  annotations: { "workers/triggered_by": "secret" },
  versions: [{ version_id: "e0f5fd31-39f1-44ba-92b8-2c05c8194c3b", percentage: 100 }],
  created_on: "2026-12-20T05:50:18.594676Z",
};

/** Live `wrangler versions list --json` entry shape (20 Dec 2026). */
const LIVE_VERSION = {
  id: "a9fc27a3-bc1d-4f35-8af6-d4f8b26d30f4",
  number: 499,
  metadata: { created_on: "2026-12-20T07:24:36.881503Z", source: "wrangler", author_email: "ops@example.com", has_preview: false },
  annotations: { "workers/message": "canary 5106cc8ea96b4d8961742f4a4b9342f69d273e11 2026-12-20T07:24:31.950Z", "workers/triggered_by": "version_upload" },
};

const zero = { requests: 0, exceptions: 0, serverErrors: 0 };

/** A healthy split gate's GraphQL poll history (1 poll, no failures). */
const OK_TRAFFIC = { polls: 1, failures: 0, consecutiveFailures: 0 };

/** evaluateGate with a healthy traffic-check history unless the test overrides it. */
function decide(input: Parameters<typeof evaluateGate>[0] = {}) {
  return evaluateGate({ trafficChecks: OK_TRAFFIC, ...input });
}

describe("evaluateGate: pass/fail table", () => {
  it("passes a clean window with no probes failing and no traffic", () => {
    const decision = decide({ probes: [], newTraffic: zero, currentTraffic: zero });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.failures, []);
    assert.match(decision.notes.join(" "), /traffic: new 0 req/);
  });

  it("passes when both versions have adequate traffic and the new version is clean", () => {
    const decision = decide({
      probes: [{ name: "health", consecutiveFailures: 0 }, { name: "plans", consecutiveFailures: 0 }],
      newTraffic: { requests: 300, exceptions: 0, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 2, serverErrors: 3 },
    });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.failures, []);
  });

  it("passes when the new version's exception and 5xx rates are lower or equal", () => {
    const lower = decide({
      newTraffic: { requests: 300, exceptions: 1, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 5, serverErrors: 2 },
    });
    assert.equal(lower.ok, true, lower.failures.map((f) => f.detail).join("; "));
    const equal5xx = decide({
      newTraffic: { requests: 300, exceptions: 0, serverErrors: 5 },
      currentTraffic: { requests: 600, exceptions: 0, serverErrors: 10 },
    });
    assert.equal(equal5xx.ok, true, "equal 5xx rates are not higher");
  });

  it("passes when a probe failed once (only two in a row fail)", () => {
    const decision = decide({ probes: [{ name: "plans", consecutiveFailures: 1, lastDetail: "GET /v1/plans 500" }], newTraffic: zero, currentTraffic: zero });
    assert.equal(decision.ok, true);
  });

  it("fails when any forced probe failed twice in a row", () => {
    const decision = decide({
      probes: [
        { name: "health", consecutiveFailures: 0 },
        { name: "model:deepseek/deepseek-v4.1-flash-1214", consecutiveFailures: 2, lastDetail: "deepseek: 502" },
      ],
      newTraffic: zero,
      currentTraffic: zero,
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.failures.length, 1);
    assert.equal(decision.failures[0]!.check, "probe:model:deepseek/deepseek-v4.1-flash-1214");
    assert.match(decision.failures[0]!.detail, /failed 2 times in a row/);
    assert.match(decision.failures[0]!.detail, /502/);
  });

  it("fails on any exception on the new version while the current version has 0 (even with low samples)", () => {
    const lowSample = decide({
      newTraffic: { requests: 40, exceptions: 1, serverErrors: 0 },
      currentTraffic: { requests: 50, exceptions: 0, serverErrors: 0 },
    });
    assert.equal(lowSample.ok, false);
    assert.equal(lowSample.failures.some((f) => f.check === "exceptions"), true);
    assert.match(lowSample.notes.join(" "), /rate comparison skipped until both versions have >= 200 requests/);

    const adequate = decide({
      newTraffic: { requests: 300, exceptions: 1, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 0, serverErrors: 0 },
    });
    assert.equal(adequate.ok, false);
    assert.equal(adequate.failures.some((f) => f.check === "exceptions"), true);
  });

  it("fails on a higher exception rate once both versions have >= 200 requests", () => {
    const decision = decide({
      newTraffic: { requests: 300, exceptions: 5, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 5, serverErrors: 0 },
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.failures.some((f) => f.check === "exception-rate"), true);
    assert.equal(decision.failures.some((f) => f.check === "exceptions"), false, "current has exceptions too, so only the rate rule applies");
  });

  it("fails on a higher 5xx rate once both versions have >= 200 requests", () => {
    const decision = decide({
      newTraffic: { requests: 300, exceptions: 0, serverErrors: 40 },
      currentTraffic: { requests: 400, exceptions: 0, serverErrors: 40 },
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.failures.length, 1);
    assert.equal(decision.failures[0]!.check, "5xx-rate");
  });

  it("skips the rate comparison (but logs the counts) when either version is under 200 requests", () => {
    // New version: 3 exceptions in 10 requests (30%) and 5 of 10 5xx; current: 1/50 exceptions,
    // 0/50 5xx. Current has exceptions, so the absolute rule does not fire, and both are under
    // 200 requests, so no rate comparison: pass, with the counts in the notes.
    const decision = decide({
      newTraffic: { requests: 10, exceptions: 3, serverErrors: 5 },
      currentTraffic: { requests: 50, exceptions: 1, serverErrors: 0 },
    });
    assert.equal(decision.ok, true, decision.failures.map((f) => f.detail).join("; "));
    assert.match(decision.notes.join(" "), /new 10 req, 3 exceptions, 5 5xx; current 50 req, 1 exceptions, 0 5xx/);
    assert.match(decision.notes.join(" "), /rate comparison skipped/);
  });

  it("compares rates at exactly 200 requests, not at 199", () => {
    const at199 = decide({
      newTraffic: { requests: 199, exceptions: 2, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 1, serverErrors: 0 },
    });
    assert.equal(at199.ok, true, "199 requests on the new version is still a low sample");
    const at200 = decide({
      newTraffic: { requests: 200, exceptions: 2, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 1, serverErrors: 0 },
    });
    assert.equal(at200.ok, false);
    assert.equal(at200.failures.some((f) => f.check === "exception-rate"), true);
  });

  it("skips the traffic comparison entirely for a full deploy (migrations changed)", () => {
    const decision = decide({
      probes: [{ name: "plans", consecutiveFailures: 0 }],
      newTraffic: { requests: 300, exceptions: 10, serverErrors: 50 },
      currentTraffic: zero,
      compareTraffic: false,
    });
    assert.equal(decision.ok, true);
    assert.match(decision.notes.join(" "), /traffic comparison skipped \(no split: full deploy\)/);
  });

  it("reports several failures at once (probe + exception rule)", () => {
    const decision = decide({
      probes: [{ name: "anthropic", consecutiveFailures: 2, lastDetail: "POST /anthropic/v1/messages 500" }],
      newTraffic: { requests: 250, exceptions: 2, serverErrors: 0 },
      currentTraffic: { requests: 300, exceptions: 0, serverErrors: 0 },
    });
    assert.equal(decision.ok, false);
    assert.deepEqual(decision.failures.map((f) => f.check).sort(), ["exception-rate", "exceptions", "probe:anthropic"]);
  });

  it("fails closed when the traffic check never succeeded (e.g. every GraphQL poll 403)", () => {
    // No poll succeeded at all by the end of the window -> fail even with clean probes and traffic.
    const allFailed = decide({ newTraffic: zero, currentTraffic: zero, trafficChecks: { polls: 3, failures: 3, consecutiveFailures: 2, lastError: "GraphQL answered 403" }, final: true });
    assert.equal(allFailed.ok, false);
    assert.equal(allFailed.failures.some((f) => f.check === "traffic-check"), true);
    assert.match(allFailed.failures.find((f) => f.check === "traffic-check")!.detail, /2 traffic checks in a row failed.*403/);

    // One poll only, and it failed: the final decision fails.
    const singleFailed = decide({ newTraffic: zero, currentTraffic: zero, trafficChecks: { polls: 1, failures: 1, consecutiveFailures: 1, lastError: "GraphQL answered 403" }, final: true });
    assert.equal(singleFailed.ok, false);
    assert.match(singleFailed.failures.find((f) => f.check === "traffic-check")!.detail, /no traffic check succeeded \(1\/1 polls failed\)/);

    // No traffic check at all in a split window: fail closed, even when trafficChecks is missing.
    const missing = decide({ newTraffic: zero, currentTraffic: zero, trafficChecks: undefined });
    assert.equal(missing.ok, false);
    assert.match(missing.failures.find((f) => f.check === "traffic-check")!.detail, /no traffic check ran/);

    // Mid-gate, a single failed poll is allowed to recover; zero polls so far is fine.
    const firstFailedMidGate = decide({ newTraffic: zero, currentTraffic: zero, trafficChecks: { polls: 1, failures: 1, consecutiveFailures: 1 }, final: false });
    assert.equal(firstFailedMidGate.ok, true);
    const beforeFirstPoll = decide({ newTraffic: zero, currentTraffic: zero, trafficChecks: { polls: 0, failures: 0, consecutiveFailures: 0 }, final: false });
    assert.equal(beforeFirstPoll.ok, true);

    // A failure followed by a success (consecutive 0) passes.
    const recovered = decide({ newTraffic: zero, currentTraffic: zero, trafficChecks: { polls: 2, failures: 1, consecutiveFailures: 0 }, final: true });
    assert.equal(recovered.ok, true);

    // A full deploy has no traffic check to fail closed on.
    const full = decide({ newTraffic: zero, currentTraffic: zero, compareTraffic: false, trafficChecks: { polls: 0, failures: 0, consecutiveFailures: 0 }, final: true });
    assert.equal(full.ok, true);
  });

  it("excludes healthy canary probe requests from the new version's count before rates", () => {
    // 250 raw new requests, 100 of them healthy probes -> 150 real requests, under the 200 threshold.
    const traffic = { requests: 250, exceptions: 2, serverErrors: 0 };
    const current = { requests: 400, exceptions: 1, serverErrors: 0 };
    const counted = decide({ newTraffic: traffic, currentTraffic: current, probeRequestsOk: 0 });
    assert.equal(counted.ok, false, "without the exclusion 250/2 vs 400/1 compares and fails");
    assert.equal(counted.failures.some((f) => f.check === "exception-rate"), true);
    const excluded = decide({ newTraffic: traffic, currentTraffic: current, probeRequestsOk: 100 });
    assert.equal(excluded.ok, true, "150 real requests is below the 200 threshold");
    assert.match(excluded.notes.join(" "), /new 150 req, 2 exceptions, 0 5xx; current 400 req, 1 exceptions, 0 5xx/);
    assert.match(excluded.notes.join(" "), /new raw 250 req incl\. 100 healthy canary probe requests excluded/);
    assert.match(excluded.notes.join(" "), /rate comparison skipped until both versions have >= 200 requests \(new 150, current 400\)/);
  });

  it("a probe failure is not excluded from the new version's counts", () => {
    // Only healthy probes are subtracted; a new-version exception with current 0 still fails at
    // any sample size, and a failed probe (left in the numerator) cannot be diluted away.
    const decision = decide({ newTraffic: { requests: 100, exceptions: 1, serverErrors: 0 }, currentTraffic: { requests: 100, exceptions: 0, serverErrors: 0 }, probeRequestsOk: 50 });
    assert.equal(decision.ok, false);
    assert.equal(decision.failures.some((f) => f.check === "exceptions"), true);
  });
});

describe("parsing helpers", () => {
  it("reads the current version id from wrangler deployments status --json shapes", () => {
    assert.deepEqual(parseDeploymentStatus({ versions: [{ version_id: OLD, percentage: 100 }] }), { versionId: OLD, percentage: 100 });
    assert.deepEqual(parseDeploymentStatus({ deployments: [{ versions: [{ id: OLD, percentage: 0 }, { id: NEW, percentage: 100 }] }] }), { versionId: NEW, percentage: 100 });
    assert.deepEqual(parseDeploymentStatus({ versions: [{ version_id: OLD, percentage: 95 }, { version_id: NEW, percentage: 5 }] }), { versionId: OLD, percentage: 95 });
    assert.deepEqual(parseDeploymentStatus({ version_id: OLD }), { versionId: OLD, percentage: 100 });
    assert.equal(parseDeploymentStatus({}), null);
    assert.equal(parseDeploymentStatus(null), null);
    assert.deepEqual(parseDeploymentVersions({ versions: [{ version_id: OLD, percentage: 95 }, { version_id: NEW, percentage: 5 }] }), [
      { versionId: OLD, percentage: 95 },
      { versionId: NEW, percentage: 5 },
    ]);
    assert.deepEqual(parseDeploymentVersions({}), []);
  });

  it("reads the new version id from wrangler versions upload output", () => {
    const output = `Total Upload: 1 KiB\nUploaded directionallylocal-free (0.9 sec)\nWorker Version ID: ${NEW}\nVersion Preview URL: https://${NEW}-directionallylocal-free.workers.dev`;
    assert.equal(parseUploadedVersionId(output), NEW);
    assert.equal(parseUploadedVersionId(`Deployed version ${OLD}`), OLD);
    assert.equal(parseUploadedVersionId("nothing here"), null);
  });

  it("falls back to wrangler versions list --json to pick the new version", () => {
    const list = [
      { id: NEW, metadata: { created_on: "2026-12-19T06:00:02Z" } },
      { id: OLD, metadata: { created_on: "2026-12-18T10:00:00Z" } },
    ];
    const entries = parseVersionList(list);
    assert.equal(entries.length, 2);
    assert.equal(pickNewVersionId(entries, OLD), NEW);
    assert.equal(pickNewVersionId(entries, NEW), OLD);
    assert.equal(pickNewVersionId([], OLD), null);
    assert.deepEqual(parseVersionList({ versions: list }).length, 2);
  });

  it("derives the API base from the wrangler routes and the staging config is recognised", () => {
    assert.equal(deriveApiBase(JSON.parse(readFileSync(PROD_CONFIG, "utf8"))), "https://api.dl.new");
    const prod = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
    assert.equal(deriveApiBase(stagingConfig(prod)), "https://api-staging.dl.new");
    assert.equal(deriveApiBase({}), undefined);

    const dir = mkdtempSync(join(tmpdir(), "canary-test-"));
    const stagingPath = join(dir, "wrangler.staging.jsonc");
    writeFileSync(stagingPath, JSON.stringify(stagingConfig(prod)));
    const staging = readConfig(BASE_ENV, parseArgs([`--config=${stagingPath}`]));
    assert.equal(staging.scriptName, "directionallylocal-free-staging");
    assert.equal(staging.environment, "staging");
    assert.equal(staging.staging, true);
    assert.equal(staging.apiBase, "https://api-staging.dl.new");
    assert.equal(staging.siteUrl, "https://staging.dl.new");
    assert.equal(staging.healthBase, "https://api-staging.dl.new", "the staging config routes /health on the API host (ENG-802)");
  });

  it("derives the /health base from the routes: the custom domain on prod, a /health route on staging", () => {
    const prod = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
    assert.equal(deriveHealthBase(prod), "https://free.directionallylocal.com", "api.dl.new does not route /health");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "api-staging.dl.new/v1/*", zone_name: "dl.new" }, { pattern: "api-staging.dl.new/health", zone_name: "dl.new" }] }), "https://api-staging.dl.new");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "admin.directionallylocal.com", custom_domain: true }, { pattern: "free.directionallylocal.com", custom_domain: true }] }), "https://free.directionallylocal.com");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "only.example.com", custom_domain: true }] }), "https://only.example.com");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "worker.example.com/*", zone_name: "example.com" }] }), "https://worker.example.com");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "api.dl.new/v1/*", zone_name: "dl.new" }] }), undefined);
    // ENG-1171: the SaaS CNAME target and a customer host are never health bases in zone dl.new.
    assert.equal(deriveHealthBase({ routes: [{ pattern: "fallback.dl.new/*", zone_name: "dl.new" }, { pattern: "api.dl.new/v1/*", zone_name: "dl.new" }] }), undefined);
    assert.equal(deriveHealthBase({ routes: [{ pattern: "dl-api.senna.works/*", zone_name: "dl.new" }, { pattern: "api.dl.new/v1/*", zone_name: "dl.new" }] }), undefined);
    assert.equal(deriveHealthBase({}), undefined);

    const dir = mkdtempSync(join(tmpdir(), "canary-test-"));
    const stagingPath = join(dir, "wrangler.staging.jsonc");
    const withHealth = stagingConfig(prod);
    withHealth.routes = [...withHealth.routes, { pattern: "api-staging.dl.new/health", zone_name: "dl.new" }];
    writeFileSync(stagingPath, JSON.stringify(withHealth));
    assert.equal(readConfig(BASE_ENV, parseArgs([`--config=${stagingPath}`])).healthBase, "https://api-staging.dl.new");

    const prodConfig = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    assert.equal(prodConfig.healthBase, "https://free.directionallylocal.com");
    assert.equal(readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--health-base=https://other.example"])).healthBase, "https://other.example");
    assert.equal(readConfig({ ...BASE_ENV, CANARY_HEALTH_BASE: "https://env.example" }, parseArgs([`--config=${PROD_CONFIG}`])).healthBase, "https://env.example");
  });

  it("reads the defaults and the CLI flags", () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    assert.equal(config.scriptName, "directionallylocal-free");
    assert.equal(config.environment, "prod");
    assert.equal(config.apiBase, "https://api.dl.new");
    assert.equal(config.gateSeconds, 600);
    assert.equal(config.fullGateSeconds, 300);
    assert.equal(config.probeIntervalSeconds, 30);
    assert.equal(config.trafficIntervalSeconds, 120);
    assert.equal(config.minRequests, 200);
    assert.equal(config.skewGraceSeconds, 90);
    assert.equal(config.warmupIntervalSeconds, 10);
    assert.equal(config.migrationsChanged, false);
    assert.equal(config.smokeWaitProbesSeconds, 420, "ENG-1182: prod smoke waits for fresh status probes");
    assert.equal(readConfig({ ...BASE_ENV, CANARY_SMOKE_WAIT_PROBES_SECONDS: "0" }, parseArgs([`--config=${PROD_CONFIG}`])).smokeWaitProbesSeconds, 0);
    assert.equal(config.bootstrap, false);
    assert.equal(parseArgs(["--bootstrap"]).bootstrap, true);
    assert.equal(readConfig(BASE_ENV, parseArgs(["--bootstrap"])).bootstrap, true);
    assert.equal(readConfig({ ...BASE_ENV, CANARY_BOOTSTRAP: "true" }, parseArgs([])).bootstrap, true);
    assert.equal(config.claudeKey, BASE_ENV.SMOKE_API_KEY, "the Anthropic probe defaults to SMOKE_API_KEY");

    const flagged = parseArgs(["--config=a.json", "--migrations-changed=true", "--gate-seconds=5", "--no-slack", "--skip-smoke"]);
    assert.equal(flagged.config, "a.json");
    assert.equal(flagged.migrationsChanged, true);
    assert.equal(flagged.gateSeconds, "5");
    assert.equal(flagged.noSlack, true);
    assert.equal(flagged.skipSmoke, true);
    assert.equal(parseArgs(["--migrations-changed"]).migrationsChanged, true);
    const skewFlagged = parseArgs([`--config=${PROD_CONFIG}`, "--skew-grace-seconds=5"]);
    assert.equal(skewFlagged.skewGraceSeconds, "5");
    assert.equal(readConfig(BASE_ENV, skewFlagged).skewGraceSeconds, 5);
    assert.equal(readConfig({ ...BASE_ENV, CANARY_SKEW_GRACE_SECONDS: "7" }, parseArgs([`--config=${PROD_CONFIG}`])).skewGraceSeconds, 7);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);

    const cleanup = parseArgs([`--config=${PROD_CONFIG}`, "--cleanup", "--state-file=/tmp/canary-state.json"]);
    assert.equal(cleanup.cleanup, true);
    assert.equal(cleanup.stateFile, "/tmp/canary-state.json");
    const cleanupConfig = readConfig(BASE_ENV, cleanup);
    assert.equal(cleanupConfig.cleanup, true);
    assert.equal(cleanupConfig.stateFile, "/tmp/canary-state.json");
    assert.equal(readConfig({ ...BASE_ENV, CANARY_STATE_FILE: "/tmp/env-state.json" }, parseArgs([`--config=${PROD_CONFIG}`])).stateFile, "/tmp/env-state.json");
  });

  it("sets durable_objects.code_update_strategy to immediate and staging inherits it", () => {
    const prod = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
    assert.deepEqual(prod.durable_objects.code_update_strategy, { mode: "immediate" });
    const staging = stagingConfig(prod);
    assert.deepEqual(staging.durable_objects.code_update_strategy, { mode: "immediate" });
  });

  it("builds the version override header and the rollback command", () => {
    assert.deepEqual(versionOverrideHeader("directionallylocal-free", NEW), { "Cloudflare-Workers-Version-Overrides": `directionallylocal-free="${NEW}"` });
    assert.equal(
      rollbackCommand({ wrangler: "wrangler@4.156.2", config: "services/free/wrangler.cloudflare.jsonc" }, OLD),
      `npx --yes wrangler@4.156.2 versions deploy ${OLD}@100% -y -c services/free/wrangler.cloudflare.jsonc`,
    );
  });

  it("lists every model id /v1/plans lists once, with the key kind its probe needs", () => {
    const body = {
      plans: [
        { id: "lite", models: [{ model: "deepseek/deepseek-v4.1-flash-1214" }] },
        { id: "plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214" }, { model: "moonshotai/kimi-k3.1-pro" }, { model: "shared/model" }] },
      ],
      fastPlans: [{ id: "fast60", models: [{ model: "deepseek/deepseek-v4.1-flash-ultrafast" }, { model: "shared/model" }] }],
    };
    assert.deepEqual(modelProbesFromPlans(body), [
      { model: "deepseek/deepseek-v4.1-flash-1214", keyKind: "standard" },
      { model: "moonshotai/kimi-k3.1-pro", keyKind: "standard" },
      { model: "shared/model", keyKind: "standard" },
      { model: "deepseek/deepseek-v4.1-flash-ultrafast", keyKind: "fast" },
    ]);
    assert.deepEqual(modelProbesFromPlans({}), []);
  });

  it("summarizes workersInvocationsAdaptive rows per version: requests, exceptions, 5xx", () => {
    const rows = [
      { dimensions: { scriptVersion: NEW, status: "success", httpResponseStatus: 200 }, sum: { requests: 100, errors: 0 } },
      { dimensions: { scriptVersion: NEW, status: "scriptThrewException", httpResponseStatus: 500 }, sum: { requests: 3, errors: 3 } },
      { dimensions: { scriptVersion: NEW, status: "success", httpResponseStatus: 503 }, sum: { requests: 2, errors: 0 } },
      { dimensions: { scriptVersion: NEW, status: "clientDisconnected", httpResponseStatus: 0 }, sum: { requests: 5, errors: 0 } },
      { dimensions: { scriptVersion: OLD, status: "success", httpResponseStatus: 200 }, sum: { requests: 500, errors: 0 } },
      { dimensions: { scriptVersion: OLD, status: "exception", httpResponseStatus: 500 }, sum: { requests: 1, errors: 1 } },
      { dimensions: { scriptVersion: OLD, status: "serverError", httpResponseStatus: 0 }, sum: { requests: 4, errors: 4 } },
    ];
    const summary = summarizeTraffic(rows, [NEW, OLD, "33333333-3333-4333-8333-333333333333"]);
    assert.deepEqual(summary[NEW], { requests: 110, exceptions: 3, serverErrors: 5 });
    assert.deepEqual(summary[OLD], { requests: 505, exceptions: 1, serverErrors: 5 }, "serverError counts as 5xx too");
    assert.deepEqual(summary["33333333-3333-4333-8333-333333333333"], zero, "requested version with no rows is zero-filled");
    assert.equal(isExceptionStatus("scriptThrewException"), true);
    assert.equal(isExceptionStatus("exception"), true);
    assert.equal(isExceptionStatus("success"), false);
    assert.equal(isExceptionStatus(undefined), false);
  });
});

describe("deployment provenance helpers (ENG-909)", () => {
  it("maps wrangler source labels from the live JSON fixtures and trigger rules", () => {
    assert.equal(deploymentSourceLabel(LIVE_SECRET_DEPLOYMENT), "Secret Change");
    assert.equal(deploymentSourceLabel(LIVE_DEPLOYMENT), "Unknown (deployment)");
    assert.equal(deploymentSourceLabel({ annotations: { "workers/triggered_by": "rollback" } }), "Rollback");
    assert.equal(deploymentSourceLabel({ annotations: { "workers/triggered_by": "upload" } }), "Upload");
    assert.equal(deploymentSourceLabel({ annotations: { "workers/triggered_by": "promotion" } }), "Promotion");
    assert.equal(deploymentSourceLabel({ source: "wrangler" }), "Wrangler");
    assert.equal(deploymentSourceLabel({ source: "api" }), "API");
    assert.equal(deploymentSourceLabel({ source: "dash" }), "Dashboard");
    assert.equal(deploymentSourceLabel({ source: "terraform" }), "Terraform");
    assert.equal(deploymentSourceLabel({ source: "other" }), "Other (other)");
    assert.equal(deploymentSourceLabel({}), "Unknown");
  });

  it("parses deployment provenance from the live deployment status shape", () => {
    const provenance = parseDeploymentProvenance(LIVE_DEPLOYMENT);
    assert.equal(provenance.deploymentId, LIVE_DEPLOYMENT.id);
    assert.equal(provenance.source, "wrangler");
    assert.equal(provenance.triggeredBy, "deployment");
    assert.equal(provenance.message, "canary promote 100%");
    assert.equal(provenance.createdOn, LIVE_DEPLOYMENT.created_on);
    assert.equal(provenance.versionId, LIVE_DEPLOYMENT.versions[0]!.version_id);
    const secret = parseDeploymentProvenance(LIVE_SECRET_DEPLOYMENT);
    assert.equal(secret.triggeredBy, "secret");
    assert.equal(secret.versionId, LIVE_SECRET_DEPLOYMENT.versions[0]!.version_id);
    const legacy = parseDeploymentProvenance({ versions: [{ version_id: OLD, percentage: 100 }] });
    assert.equal(legacy.source, "");
    assert.equal(legacy.triggeredBy, "");
    assert.equal(legacy.createdOn, "");
    assert.equal(legacy.versionId, OLD);
  });

  it("extracts the sha from a canary upload message and rejects non-canary messages", () => {
    assert.equal(parseCanaryUploadMessage("canary 5106cc8ea96b4d8961742f4a4b9342f69d273e11 2026-12-20T07:24:31.950Z"), "5106cc8ea96b4d8961742f4a4b9342f69d273e11");
    assert.equal(parseCanaryUploadMessage("canary abc1234 2026-12-20T07:24:31.950Z"), "abc1234");
    assert.equal(parseCanaryUploadMessage("canary promote 100%"), null);
    assert.equal(parseCanaryUploadMessage("not a canary message"), null);
    assert.equal(parseCanaryUploadMessage("canary ABCDEF1 2026-12-20T07:24:31.950Z"), null);
    assert.equal(parseCanaryUploadMessage("canary 12345 2026-12-20T07:24:31.950Z"), null);
    assert.equal(parseCanaryUploadMessage(""), null);
    assert.equal(parseCanaryUploadMessage(undefined), null);
  });

  it("matches a deploy-free.yml run only when head_sha matches and created_on is inside the run window", () => {
    const sha = "5106cc8ea96b4d8961742f4a4b9342f69d273e11";
    const run = {
      id: 50594983037,
      head_sha: sha,
      created_at: "2026-12-20T07:10:49Z",
      run_started_at: "2026-12-20T07:10:49Z",
      updated_at: "2026-12-20T07:35:26Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50594983037",
      event: "workflow_run",
      conclusion: "success",
    };
    assert.equal(matchesDeployFreeRun(run, sha, "2026-12-20T07:34:43.938502Z"), true);
    assert.equal(matchesDeployFreeRun(run, sha, "2026-12-20T07:10:49Z"), true, "inclusive start");
    assert.equal(matchesDeployFreeRun(run, sha, "2026-12-20T07:35:26Z"), true, "inclusive end");
    assert.equal(matchesDeployFreeRun(run, sha, "2026-12-20T07:35:27Z"), false);
    assert.equal(matchesDeployFreeRun(run, sha, "2026-12-20T07:10:48Z"), false);
    assert.equal(matchesDeployFreeRun({ ...run, head_sha: "bcafab4aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, sha, "2026-12-20T07:34:43.938502Z"), false);
    assert.equal(matchesDeployFreeRun({ ...run, head_sha: sha.toUpperCase() }, sha, "2026-12-20T07:34:43.938502Z"), true);
    assert.equal(matchesDeployFreeRun({ ...run, run_started_at: "not-a-time" }, sha, "2026-12-20T07:34:43.938502Z"), false);
    assert.equal(matchesDeployFreeRun({ ...run, run_started_at: undefined }, sha, "2026-12-20T07:34:43.938502Z"), false);
    assert.equal(matchesDeployFreeRun({ ...run, updated_at: "" }, sha, "2026-12-20T07:34:43.938502Z"), false);
  });

  it("does not match a queued workflow_run run whose created_at overlaps an earlier deployment", () => {
    const sha = "5106cc8ea96b4d8961742f4a4b9342f69d273e11";
    const createdOn = "2026-12-20T07:34:43.938502Z";
    const queued = {
      id: 50600027918,
      head_sha: sha,
      created_at: "2026-12-20T07:10:49Z",
      run_started_at: "2026-12-20T08:16:50Z",
      updated_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50600027918",
      event: "workflow_run",
    };
    const earlier = {
      id: 50594983037,
      head_sha: sha,
      created_at: "2026-12-20T07:10:49Z",
      run_started_at: "2026-12-20T07:10:49Z",
      updated_at: "2026-12-20T07:35:26Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50594983037",
      event: "workflow_run",
    };
    assert.equal(matchesDeployFreeRun(queued, sha, createdOn), false, "queue time must not count");
    assert.equal(matchesDeployFreeRun(earlier, sha, createdOn), true);
  });

  it("matches a deploy-free.yml job only when its execution window covers createdOn and run_attempt matches", () => {
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-20T08:16:50Z",
      completed_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263/job/1",
    };
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:17:59.470154Z"), true);
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:16:50Z"), true, "inclusive start");
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:18:27Z"), true, "inclusive end");
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:18:28Z"), false);
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:16:49Z"), false);
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:17:59.470154Z", 1), true);
    assert.equal(matchesDeployFreeJob(job, "2026-12-20T08:17:59.470154Z", 2), false);
    assert.equal(matchesDeployFreeJob({ ...job, completed_at: null }, "2026-12-20T09:00:00Z"), true, "null completed_at has no upper bound");
    assert.equal(matchesDeployFreeJob({ ...job, started_at: null }, "2026-12-20T08:17:59.470154Z"), false);
    assert.equal(matchesDeployFreeJob({ ...job, started_at: "not-a-time" }, "2026-12-20T08:17:59.470154Z"), false);
    assert.equal(matchesDeployFreeJob({ ...job, completed_at: "not-a-time" }, "2026-12-20T08:17:59.470154Z"), false);
  });

  it("builds and parses canary upload messages within 100 characters", () => {
    const sha = "5106cc8ea96b4d8961742f4a4b9342f69d273e11";
    const now = Date.parse("2026-12-20T08:17:59.000Z");
    const message = buildCanaryUploadMessage({ sha, runId: "50599794263", runAttempt: "1", now });
    assert.equal(message, "canary 5106cc8ea96b4d8961742f4a4b9342f69d273e11 run=50599794263 attempt=1 2026-12-20T08:17:59.000Z");
    assert.ok(message.length <= 100, `message length ${message.length}`);
    assert.deepEqual(parseCanaryUploadProvenance(message), { sha, runId: "50599794263", runAttempt: 1 });
    assert.equal(parseCanaryUploadMessage(message), sha);
    const noAttempt = buildCanaryUploadMessage({ sha, runId: "50599794263", now });
    assert.equal(noAttempt, "canary 5106cc8ea96b4d8961742f4a4b9342f69d273e11 run=50599794263 2026-12-20T08:17:59.000Z");
    assert.deepEqual(parseCanaryUploadProvenance(noAttempt), { sha, runId: "50599794263", runAttempt: null });
    const legacy = buildCanaryUploadMessage({ sha, now });
    assert.equal(legacy, "canary 5106cc8ea96b4d8961742f4a4b9342f69d273e11 2026-12-20T08:17:59.000Z");
    assert.deepEqual(parseCanaryUploadProvenance(legacy), { sha, runId: null, runAttempt: null });
    const long = buildCanaryUploadMessage({ sha: "a".repeat(40), runId: "9".repeat(20), runAttempt: "9".repeat(10), now });
    assert.ok(long.length <= 100, `long message length ${long.length}`);
    assert.equal(parseCanaryUploadProvenance(long)?.runId, "9".repeat(20));
    assert.equal(parseCanaryUploadProvenance("canary promote 100%"), null);
    assert.equal(parseCanaryUploadProvenance(undefined), null);
  });

  it("resolves the canary source sha without falling back to GITHUB_SHA for workflow_run events", () => {
    assert.equal(resolveCanarySourceSha({ sha: "deps123" }, { CANARY_SOURCE_SHA: "env1234", GITHUB_SHA: "meta123" }), "deps123");
    assert.equal(resolveCanarySourceSha({}, { CANARY_SOURCE_SHA: "env1234", GITHUB_SHA: "meta123" }), "env1234");
    assert.equal(resolveCanarySourceSha({}, { GITHUB_SHA: "meta123" }), "meta123");
    assert.equal(resolveCanarySourceSha({}, {}), "");
    const dir = mkdtempSync(join(tmpdir(), "canary-event-"));
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ workflow_run: { head_sha: "02d9a91" } }));
    assert.equal(
      resolveCanarySourceSha({}, { GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: "0b9126e" }),
      "02d9a91",
    );
    assert.equal(
      resolveCanarySourceSha({}, { GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: join(dir, "missing.json"), GITHUB_SHA: "0b9126e" }),
      "",
      "workflow_run with no event file must not fall back to GITHUB_SHA",
    );
    const noHeadPath = join(dir, "no-head.json");
    writeFileSync(noHeadPath, JSON.stringify({ workflow_run: {} }));
    assert.equal(
      resolveCanarySourceSha({}, { GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: noHeadPath, GITHUB_SHA: "0b9126e" }),
      "",
    );
  });
});

describe("buildSlackText", () => {
  it("rollback text mentions Ash, the ids, the failed check, the numbers and the rollback command", () => {
    const text = buildSlackText({
      outcome: "rolled_back",
      environment: "prod",
      mode: "split",
      gateSeconds: 600,
      currentVersionId: OLD,
      newVersionId: NEW,
      failures: [{ check: "probe:plans", detail: "plans failed 2 times in a row (GET /v1/plans 500)" }],
      summary: "The 10-minute 5% gate failed; the deploy was rolled back automatically.",
      newTraffic: { requests: 12, exceptions: 1, serverErrors: 1 },
      currentTraffic: { requests: 240, exceptions: 0, serverErrors: 0 },
      rollback: `npx --yes wrangler@4.156.2 versions deploy ${OLD}@100% -y -c cfg`,
      runUrl: "https://github.com/directionally-local/installer/actions/runs/1",
    });
    assert.match(text, new RegExp(ASH_MENTION));
    assert.match(text, /ROLLED BACK \(prod\)/);
    assert.ok(text.includes(NEW) && text.includes(OLD));
    assert.match(text, /probe:plans: plans failed 2 times in a row/);
    assert.match(text, /new 12 req, 1 exceptions, 1 5xx; current 240 req, 0 exceptions, 0 5xx/);
    assert.match(text, /actions\/runs\/1/);
  });

  it("promote text has the new id at 100% and does not page Ash", () => {
    const text = buildSlackText({
      outcome: "promoted",
      environment: "prod",
      mode: "split",
      gateSeconds: 600,
      currentVersionId: OLD,
      newVersionId: NEW,
      newTraffic: { requests: 300, exceptions: 0, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 0, serverErrors: 0 },
    });
    assert.match(text, /canary promoted \(prod\)/);
    assert.ok(text.includes(NEW) && text.includes("100%"));
    assert.equal(text.includes(ASH_MENTION), false);
  });

  it("upload failure text mentions Ash, the old version staying at 100% and the error", () => {
    const text = buildSlackText({
      outcome: "upload_failed",
      environment: "prod",
      currentVersionId: OLD,
      newVersionId: null,
      failures: [{ check: "upload", detail: "wrangler versions upload failed (exit 1): migration v4 missing" }],
      summary: "`wrangler versions upload` failed before any traffic moved.",
      runUrl: "https://github.com/directionally-local/installer/actions/runs/2",
    });
    assert.match(text, new RegExp(ASH_MENTION));
    assert.match(text, /FAILED TO UPLOAD \(prod\)/);
    assert.ok(text.includes(OLD) && text.includes("100%"));
    assert.match(text, /upload: wrangler versions upload failed/);
    assert.match(text, /actions\/runs\/2/);
  });

  it("cancelled text mentions Ash, the rollback to the old version and the signal", () => {
    const text = buildSlackText({
      outcome: "cancelled",
      environment: "prod",
      currentVersionId: OLD,
      newVersionId: NEW,
      failures: [{ check: "cancelled", detail: "received SIGTERM" }],
      rollback: `npx --yes wrangler@4.156.2 versions deploy ${OLD}@100% -y -c cfg`,
    });
    assert.match(text, new RegExp(ASH_MENTION));
    assert.match(text, /CANCELLED \(prod\)/);
    assert.ok(text.includes(OLD) && text.includes(NEW));
    assert.match(text, /received SIGTERM/);
    assert.match(text, /Rollback:/);
  });
});

function probeConfig(overrides: Record<string, string> = {}) {
  return readConfig({ ...BASE_ENV, ...overrides }, parseArgs([`--config=${PROD_CONFIG}`]));
}

function stagingProbeConfig(overrides: Record<string, string> = {}) {
  const prod = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "canary-test-"));
  const stagingPath = join(dir, "wrangler.staging.jsonc");
  writeFileSync(stagingPath, JSON.stringify(stagingConfig(prod)));
  return readConfig({ ...BASE_ENV, ...overrides }, parseArgs([`--config=${stagingPath}`]));
}

function plansBody() {
  return {
    plans: [
      { id: "lite", models: [{ model: "deepseek/deepseek-v4.1-flash-1214" }] },
      { id: "plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214" }, { model: "moonshotai/kimi-k3.1-pro" }] },
    ],
    fastPlans: [{ id: "fast60", models: [{ model: "deepseek/deepseek-v4.1-flash-ultrafast" }] }],
    // ENG-982: the Free plan offer /v1/plans carries while the freePlan switch is on.
    freePlan: { enabled: true, available: true, capacityFull: false },
  };
}

describe("runProbeRound", () => {
  it("forces every probe onto the new version and covers /health, /v1/plans, every model id and /anthropic", async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body?: any }> = [];
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      const headers = { ...(init.headers || {}) };
      const body = init.body ? JSON.parse(init.body) : undefined;
      seen.push({ url: href, headers, body });
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const config = probeConfig();
    const { results, modelList } = await runProbeRound({ config, versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    assert.equal(results.every((r) => r.ok), true, JSON.stringify(results));
    assert.deepEqual(results.map((r) => r.name), [
      "health",
      "plans",
      "model:deepseek/deepseek-v4.1-flash-1214",
      "model:moonshotai/kimi-k3.1-pro",
      "model:deepseek/deepseek-v4.1-flash-ultrafast",
      "anthropic",
      "free-plan",
    ]);
    assert.equal(modelList.length, 3);
    assert.equal(seen[0]!.url, "https://free.directionallylocal.com/health", "/health is probed on the custom domain that routes it to the Worker");
    assert.match(results.find((r) => r.name === "health")!.detail, /^GET \/health 200/);
    for (const request of seen) {
      assert.equal(request.headers["Cloudflare-Workers-Version-Overrides"], `directionallylocal-free="${NEW}"`, `${request.url} carries the version override`);
      assert.equal(request.headers["user-agent"], PROBE_USER_AGENT, `${request.url} is tagged as a canary probe`);
    }
    const chat = seen.filter((r) => r.url.endsWith("/v1/chat/completions"));
    assert.equal(chat.find((r) => r.body.model === "moonshotai/kimi-k3.1-pro")!.headers.authorization, `Bearer ${BASE_ENV.SMOKE_API_KEY}`);
    assert.equal(chat.find((r) => r.body.model === "deepseek/deepseek-v4.1-flash-ultrafast")!.headers.authorization, `Bearer ${BASE_ENV.SMOKE_FAST_API_KEY}`);
    for (const request of chat) {
      assert.equal(request.body.max_tokens, 1);
    }
    const anthropic = seen.find((r) => r.url.endsWith("/anthropic/v1/messages"))!;
    assert.equal(anthropic.headers["x-api-key"], BASE_ENV.SMOKE_API_KEY);
    assert.equal(anthropic.headers["anthropic-version"], "2023-06-01");
    assert.equal(anthropic.body.max_tokens, 1);
  });

  it("fails the probe on a non-200, a body without choices, or an x-dl-fallback header", async () => {
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response("boom", { status: 500 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) {
        const model = JSON.parse(init.body).model;
        if (model.includes("kimi")) return new Response("nope", { status: 502 });
        if (model.includes("ultrafast")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "x-dl-fallback": "deepinfra" } });
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ error: { type: "authentication_error", message: "bad key" } }), { status: 401 });
      throw new Error(`unexpected url ${href}`);
    };
    const { results } = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const byName = new Map(results.map((r) => [r.name, r]));
    assert.equal(byName.get("health")!.ok, false);
    assert.equal(byName.get("plans")!.ok, true);
    assert.equal(byName.get("model:deepseek/deepseek-v4.1-flash-1214")!.ok, false, "200 without choices fails");
    assert.match(byName.get("model:moonshotai/kimi-k3.1-pro")!.detail, /502/);
    assert.equal(byName.get("model:deepseek/deepseek-v4.1-flash-ultrafast")!.ok, false, "x-dl-fallback fails");
    assert.match(byName.get("model:deepseek/deepseek-v4.1-flash-ultrafast")!.detail, /fell back to deepinfra/);
    assert.equal(byName.get("anthropic")!.ok, false);
    assert.match(byName.get("anthropic")!.detail, /401/);
  });

  it("fails /health on a 200 whose body does not say ok: true", async () => {
    const fetchImpl = async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: false }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const { results } = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const health = results.find((r) => r.name === "health")!;
    assert.equal(health.ok, false);
    assert.match(health.detail, /body ok is not true/);
  });

  it("skips the fast model probe with a warning note on prod when SMOKE_FAST_API_KEY is unset (ENG-802)", async () => {
    const seen: string[] = [];
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      seen.push(href);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) {
        const model = JSON.parse(init.body).model;
        if (model.includes("ultrafast")) throw new Error("fast model must not be probed on prod without SMOKE_FAST_API_KEY");
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const config = probeConfig({ SMOKE_FAST_API_KEY: "" });
    assert.equal(config.staging, false);
    const { results, notes } = await runProbeRound({ config, versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    assert.equal(results.every((r) => r.ok), true, JSON.stringify(results));
    assert.deepEqual(results.map((r) => r.name), [
      "health",
      "plans",
      "model:deepseek/deepseek-v4.1-flash-1214",
      "model:moonshotai/kimi-k3.1-pro",
      "anthropic",
      "free-plan",
    ]);
    assert.equal(results.some((r) => r.name === "model:deepseek/deepseek-v4.1-flash-ultrafast"), false);
    assert.equal(seen.some((href) => href.endsWith("/v1/chat/completions")), true);
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /SMOKE_FAST_API_KEY is not set/);
    assert.match(notes[0]!, /deepseek\/deepseek-v4\.1-flash-ultrafast/);
  });

  it("still fails the fast model probe on staging when SMOKE_FAST_API_KEY is unset", async () => {
    const fetchImpl = async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const config = stagingProbeConfig({ SMOKE_FAST_API_KEY: "" });
    assert.equal(config.staging, true);
    const { results, notes } = await runProbeRound({ config, versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const fast = results.find((r) => r.name === "model:deepseek/deepseek-v4.1-flash-ultrafast");
    assert.ok(fast, "staging still probes the fast model");
    assert.equal(fast.ok, false);
    assert.equal(fast.detail, "missing SMOKE_FAST_API_KEY");
    assert.deepEqual(notes, []);
  });

  it("probes the Free plan chat with the version override header and PROBE_USER_AGENT on SMOKE_FREE_API_KEY (ENG-982)", async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body?: any }> = [];
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      const headers = { ...(init.headers || {}) };
      const body = init.body ? JSON.parse(init.body) : undefined;
      seen.push({ url: href, headers, body });
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const { results } = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const free = results.find((r) => r.name === "free-plan")!;
    assert.equal(free.ok, true, free.detail);
    const freeCall = seen.find((r) => r.url.endsWith("/v1/chat/completions") && r.headers.authorization === `Bearer ${BASE_ENV.SMOKE_FREE_API_KEY}`)!;
    assert.ok(freeCall, "free-plan must POST /v1/chat/completions with SMOKE_FREE_API_KEY");
    assert.equal(freeCall.headers["Cloudflare-Workers-Version-Overrides"], `directionallylocal-free="${NEW}"`);
    assert.equal(freeCall.headers["user-agent"], PROBE_USER_AGENT);
    assert.equal(freeCall.headers["content-type"], "application/json");
    assert.equal(freeCall.body.model, "deepseek/deepseek-v4.1-flash-1214");
    assert.equal(freeCall.body.max_tokens, 1);
    assert.deepEqual(freeCall.body.messages, [{ role: "user", content: "hi" }]);
  });

  it("fails the free-plan probe on a 402 free_capacity_full with the status and error code (ENG-982)", async () => {
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) {
        if (init.headers?.authorization === `Bearer ${BASE_ENV.SMOKE_FREE_API_KEY}`) {
          return new Response(JSON.stringify({ error: { code: "free_capacity_full", message: "The Free plan is full this week." } }), { status: 402 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const { results } = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const free = results.find((r) => r.name === "free-plan")!;
    assert.equal(free.ok, false);
    assert.match(free.detail, /402/);
    assert.match(free.detail, /free_capacity_full/);
    assert.match(free.detail, /The Free plan is full this week\./);
  });

  it("fails the free-plan probe on a 200 with x-dl-fallback or no choices (ENG-982)", async () => {
    for (const mode of ["fallback", "no-choices"] as const) {
      const fetchImpl = async (url: string | URL, init: any = {}) => {
        const href = String(url);
        if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
        if (href.endsWith("/v1/chat/completions")) {
          if (init.headers?.authorization === `Bearer ${BASE_ENV.SMOKE_FREE_API_KEY}`) {
            if (mode === "fallback") return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "x-dl-fallback": "deepinfra" } });
            return new Response(JSON.stringify({ choices: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
        }
        if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
        throw new Error(`unexpected url ${href}`);
      };
      const { results } = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
      const free = results.find((r) => r.name === "free-plan")!;
      assert.equal(free.ok, false, mode);
      assert.match(free.detail, mode === "fallback" ? /x-dl-fallback/ : /no choices/);
    }
  });

  it("fails the free-plan probe on staging when SMOKE_FREE_API_KEY is unset, and notes a warning on prod (ENG-982)", async () => {
    const fetchImpl = async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(plansBody()), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const staging = await runProbeRound({ config: stagingProbeConfig({ SMOKE_FREE_API_KEY: "" }), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const stagingFree = staging.results.find((r) => r.name === "free-plan")!;
    assert.equal(stagingFree.ok, false);
    assert.equal(stagingFree.detail, "missing SMOKE_FREE_API_KEY");
    assert.deepEqual(staging.notes, []);

    const prod = await runProbeRound({ config: probeConfig({ SMOKE_FREE_API_KEY: "" }), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const prodFree = prod.results.find((r) => r.name === "free-plan")!;
    assert.equal(prodFree.ok, true, prodFree.detail);
    assert.equal(prod.notes.length, 1);
    assert.match(prod.notes[0]!, /SMOKE_FREE_API_KEY is not set/);
  });

  it("fails the free-plan probe on staging when freePlan.available is false, and records ok on prod (ENG-982)", async () => {
    const body = plansBody();
    body.freePlan = { enabled: true, available: false, capacityFull: true };
    const fetchImpl = async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(body), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const staging = await runProbeRound({ config: stagingProbeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const stagingFree = staging.results.find((r) => r.name === "free-plan")!;
    assert.equal(stagingFree.ok, false);
    assert.match(stagingFree.detail, /freePlan\.available=false/);

    const prod = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const prodFree = prod.results.find((r) => r.name === "free-plan")!;
    assert.equal(prodFree.ok, true, prodFree.detail);
    assert.match(prodFree.detail, /capacity full this week/);
  });

  it("records the free-plan probe ok on prod when freePlan.available is false and the chat returns 402 free_capacity_full (ENG-982)", async () => {
    const body = plansBody();
    body.freePlan = { enabled: true, available: false, capacityFull: true };
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(body), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) {
        if (String(init.headers?.authorization || "").includes(String(BASE_ENV.SMOKE_FREE_API_KEY))) {
          return new Response(JSON.stringify({ error: { code: "free_capacity_full", message: "The Free plan is full this week." } }), { status: 402 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const prod = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const prodFree = prod.results.find((r) => r.name === "free-plan")!;
    assert.equal(prodFree.ok, true, prodFree.detail);
    assert.match(prodFree.detail, /402/);
    assert.match(prodFree.detail, /free_capacity_full/);
    assert.match(prodFree.detail, /capacity full this week/);
  });

  it("fails the free-plan probe on prod when freePlan.available is false but the 402 has a different error code (ENG-982)", async () => {
    const body = plansBody();
    body.freePlan = { enabled: true, available: false, capacityFull: true };
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(body), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) {
        if (String(init.headers?.authorization || "").includes(String(BASE_ENV.SMOKE_FREE_API_KEY))) {
          return new Response(JSON.stringify({ error: { code: "free_plan_limit", message: "limit reached" } }), { status: 402 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const prod = await runProbeRound({ config: probeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const prodFree = prod.results.find((r) => r.name === "free-plan")!;
    assert.equal(prodFree.ok, false, prodFree.detail);
    assert.match(prodFree.detail, /402/);
    assert.match(prodFree.detail, /free_plan_limit/);
  });

  it("fails the free-plan probe on staging when freePlan.available is false and the chat returns 402 free_capacity_full (ENG-982)", async () => {
    const body = plansBody();
    body.freePlan = { enabled: true, available: false, capacityFull: true };
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response(JSON.stringify(body), { status: 200 });
      if (href.endsWith("/v1/chat/completions")) {
        if (String(init.headers?.authorization || "").includes(String(BASE_ENV.SMOKE_FREE_API_KEY))) {
          return new Response(JSON.stringify({ error: { code: "free_capacity_full", message: "The Free plan is full this week." } }), { status: 402 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const staging = await runProbeRound({ config: stagingProbeConfig(), versionId: NEW, fetchImpl: fetchImpl as unknown as typeof fetch });
    const stagingFree = staging.results.find((r) => r.name === "free-plan")!;
    assert.equal(stagingFree.ok, false, stagingFree.detail);
    assert.match(stagingFree.detail, /freePlan\.available=false/);
  });

  it("keeps probing the previous model list when /v1/plans fails", async () => {
    const fetchImpl = async (url: string) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (href.endsWith("/v1/plans")) return new Response("exploded", { status: 500 });
      if (href.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      if (href.endsWith("/anthropic/v1/messages")) return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
      throw new Error(`unexpected url ${href}`);
    };
    const previous = [{ model: "deepseek/deepseek-v4.1-flash-1214", keyKind: "standard" as const }];
    const { results } = await runProbeRound({ config: probeConfig(), versionId: NEW, modelList: previous, fetchImpl: fetchImpl as unknown as typeof fetch });
    const byName = new Map(results.map((r) => [r.name, r]));
    assert.equal(byName.get("plans")!.ok, false);
    assert.equal(byName.get("health")!.ok, true);
    assert.equal(byName.get("model:deepseek/deepseek-v4.1-flash-1214")!.ok, true);
  });
});

function makeExec(options: { status?: unknown; statusRawAfterDeploy?: string; uploadOutput?: string; listOutput?: unknown; deployFails?: boolean; uploadFails?: boolean; migrationDeployFails?: boolean; migrationDeployOutput?: string; rollbackFails?: boolean; rollbackSucceedsSilently?: boolean } = {}) {
  const calls: string[][] = [];
  // The fake tracks the live deployment across commands: a successful `versions deploy` or
  // `wrangler deploy` changes what `deployments status` reports next, so rollbacks can be read back.
  let status: unknown = options.status ?? { versions: [{ version_id: OLD, percentage: 100 }] };
  let deployed = false;
  const uploadOutput = options.uploadOutput ?? `Uploaded directionallylocal-free (1 sec)\nWorker Version ID: ${NEW}\n`;
  const listOutput = options.listOutput ?? [{ id: NEW, metadata: { created_on: "2026-12-19T06:00:02Z" } }, { id: OLD, metadata: { created_on: "2026-12-18T10:00:00Z" } }];
  const exec = async (args: string[]) => {
    calls.push(args);
    if (args.includes("deployments") && args.includes("status")) {
      if (deployed && options.statusRawAfterDeploy !== undefined) return { code: 0, stdout: options.statusRawAfterDeploy, stderr: "" };
      return { code: 0, stdout: JSON.stringify(status), stderr: "" };
    }
    if (args.includes("versions") && args.includes("upload")) {
      if (options.uploadFails) return { code: 1, stdout: "", stderr: "migration v4 cannot be skipped" };
      return { code: 0, stdout: uploadOutput, stderr: "" };
    }
    if (args.includes("deploy") && !args.includes("versions")) {
      // ENG-1207: the full/migration deploy (`wrangler deploy`): uploads, applies migrations, live at 100%.
      deployed = true;
      if (options.migrationDeployFails) return { code: 1, stdout: "", stderr: "This Worker has a pending Durable Object migration" };
      status = { versions: [{ version_id: NEW, percentage: 100 }] };
      const out = options.migrationDeployOutput ?? `Uploaded directionallylocal-free (1 sec)\nWorker Version ID: ${NEW}\nDeployed directionallylocal-free triggers\n`;
      return { code: 0, stdout: out, stderr: "" };
    }
    if (args.includes("versions") && args.includes("list")) return { code: 0, stdout: JSON.stringify(listOutput), stderr: "" };
    if (args.includes("versions") && args.includes("deploy")) {
      deployed = true;
      if (options.deployFails) return { code: 1, stdout: "", stderr: "deploy exploded" };
      const assignments = args.map(parseVersionAssignment).filter(Boolean) as Array<{ versionId: string; percentage: number }>;
      const isRollback = assignments.some((a) => a.versionId === OLD && a.percentage === 100);
      if (isRollback && options.rollbackFails) {
        return { code: 1, stdout: "", stderr: `Invalid deployment: The version "${OLD}" cannot be deployed because it has a resource the migration created` };
      }
      if (isRollback && options.rollbackSucceedsSilently) return { code: 0, stdout: "deployed", stderr: "" };
      if (assignments.length > 0) status = { versions: assignments.map((a) => ({ version_id: a.versionId, percentage: a.percentage })) };
      return { code: 0, stdout: "deployed", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

/** `versionId@NN%` argument of `wrangler versions deploy`. */
function parseVersionAssignment(arg: string): { versionId: string; percentage: number } | null {
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@(\d+)%$/.exec(String(arg));
  return match ? { versionId: match[1]!, percentage: Number(match[2]) } : null;
}

function makeFetch(options: { plansStatus?: number | ((call: number) => number); chatStatus?: number; trafficRows?: unknown[]; graphqlStatus?: number; workflowRuns?: unknown[]; workflowRunsUnfiltered?: unknown[]; runById?: Record<string, unknown>; jobsByRunId?: Record<string, unknown[]>; runStatus?: number; jobsStatus?: number; githubStatus?: number; zoneRoutes?: Array<{ id?: string; pattern: string; script: string }>; zoneRoutePages?: Array<Array<{ pattern: string; script: string }>>; zoneLookupStatus?: number; zoneRoutesStatus?: number; routeCreateStatus?: number; versionDetails?: Record<string, unknown>; cfDeployments?: unknown[]; onSlack?: (text: string) => void; onGraphql?: () => void; onGithub?: (url: string, init: any) => void; onRouteCreate?: (body: { pattern: string; script?: string }) => void; onRoutePost?: (url: string, init: any, body: { pattern: string; script?: string }) => void; onRouteEvent?: (event: { method: string; url: string; pattern?: string }) => void } = {}) {
  const trafficRows = options.trafficRows ?? [
    { dimensions: { scriptVersion: NEW, status: "success", httpResponseStatus: 200 }, sum: { requests: 100, errors: 0 } },
    { dimensions: { scriptVersion: OLD, status: "success", httpResponseStatus: 200 }, sum: { requests: 500, errors: 0 } },
  ];
  let plansCalls = 0;
  const prodConfig = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
  const defaultZoneRoutes = [
    ...prodConfig.routes
      .filter((route: any) => route && !route.custom_domain && typeof route.pattern === "string")
      .map((route: any, index: number) => ({ id: `route-prod-${index}`, pattern: route.pattern as string, script: "directionallylocal-free" })),
    ...STAGING_ROUTES.map((route, index) => ({ id: `route-staging-${index}`, pattern: route.pattern, script: "directionallylocal-free-staging" })),
  ];
  const stateRoutes = (options.zoneRoutes ?? defaultZoneRoutes).map((route, index) => ({ id: route.id ?? `route-${index}`, pattern: route.pattern, script: route.script }));
  return async (url: string | URL, init: any = {}) => {
    const href = String(url);
    if (href.startsWith("https://hooks.slack.test/")) {
      options.onSlack?.(JSON.parse(init.body).text);
      return new Response("ok", { status: 200 });
    }
    if (href === "https://free.directionallylocal.com/health") return new Response(JSON.stringify({ ok: true, service: "free", version: "0.1.0" }), { status: 200 });
    if (href === "https://api.dl.new/v1/plans") {
      plansCalls += 1;
      const status = typeof options.plansStatus === "function" ? options.plansStatus(plansCalls) : (options.plansStatus ?? 200);
      return status === 200 ? new Response(JSON.stringify(plansBody()), { status }) : new Response("exploded", { status });
    }
    if (href === "https://api.dl.new/v1/chat/completions") {
      const status = options.chatStatus ?? 200;
      return status === 200 ? new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status }) : new Response("bad", { status });
    }
    if (href === "https://api.dl.new/anthropic/v1/messages") return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }] }), { status: 200 });
    if (href === "https://api.cloudflare.com/client/v4/graphql") {
      options.onGraphql?.();
      if (options.graphqlStatus && options.graphqlStatus !== 200) return new Response("forbidden", { status: options.graphqlStatus });
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: trafficRows }] } }, errors: null }), { status: 200 });
    }
    if (href.startsWith(`${CLOUDFLARE_API_BASE}/accounts/`)) {
      // ENG-1275: Cloudflare versions/deployments API used by the pending-migration check.
      const versionMatch = /\/workers\/scripts\/([^/]+)\/versions\/([^/?]+)/.exec(href);
      if (versionMatch) {
        const detail = options.versionDetails?.[versionMatch[2]!];
        if (detail === undefined) return new Response(JSON.stringify({ success: false, errors: [{ message: "version not found" }], result: null }), { status: 404 });
        return new Response(JSON.stringify({ success: true, errors: [], result: detail }), { status: 200 });
      }
      if (/\/workers\/scripts\/[^/]+\/deployments(\?|$)/.test(href)) {
        return new Response(JSON.stringify({ success: true, errors: [], result: { deployments: options.cfDeployments ?? [] } }), { status: 200 });
      }
    }
    if (href.startsWith(`${CLOUDFLARE_API_BASE}/zones?name=`)) {
      options.onRouteEvent?.({ method: "GET", url: href });
      if (options.zoneLookupStatus && options.zoneLookupStatus !== 200) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "forbidden" }], result: null }), { status: options.zoneLookupStatus });
      }
      const name = decodeURIComponent(/[?&]name=([^&]+)/.exec(href)?.[1] ?? "dl.new");
      return new Response(JSON.stringify({ success: true, errors: [], result: [{ id: "zone-dl-new", name }] }), { status: 200 });
    }
    if (href.startsWith(`${CLOUDFLARE_API_BASE}/zones/`) && href.includes("/workers/routes")) {
      const method = String(init.method ?? "GET").toUpperCase();
      if (method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}"));
        options.onRouteEvent?.({ method, url: href, pattern: body.pattern });
        options.onRoutePost?.(href, init, body);
        if (options.routeCreateStatus && options.routeCreateStatus !== 200) {
          return new Response(JSON.stringify({ success: false, errors: [{ message: "forbidden" }], result: null }), { status: options.routeCreateStatus });
        }
        const created = { id: `route-new-${stateRoutes.length + 1}`, pattern: String(body.pattern), script: String(body.script ?? "") };
        stateRoutes.push(created);
        options.onRouteCreate?.(body);
        return new Response(JSON.stringify({ success: true, errors: [], result: created }), { status: 200 });
      }
      options.onRouteEvent?.({ method, url: href });
      if (options.zoneRoutesStatus && options.zoneRoutesStatus !== 200) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: "forbidden" }], result: null }), { status: options.zoneRoutesStatus });
      }
      const page = Number(/[?&]page=(\d+)/.exec(href)?.[1] ?? 1);
      if (options.zoneRoutePages) {
        const result = options.zoneRoutePages[page - 1] ?? [];
        return new Response(
          JSON.stringify({ success: true, errors: [], result, result_info: { page, per_page: 100, total_pages: options.zoneRoutePages.length } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ success: true, errors: [], result: stateRoutes, result_info: { page: 1, per_page: 100, total_pages: 1 } }),
        { status: 200 },
      );
    }
    if (href.startsWith("https://api.github.com/repos/")) {
      options.onGithub?.(href, init);
      if (options.githubStatus && options.githubStatus !== 200) return new Response("forbidden", { status: options.githubStatus });
      const jobsMatch = /\/actions\/runs\/(\d+)\/jobs(?:\?|$)/.exec(href);
      if (jobsMatch) {
        const status = options.jobsStatus ?? 200;
        if (status !== 200) return new Response("not found", { status });
        const jobs = options.jobsByRunId?.[jobsMatch[1]!] ?? [];
        return new Response(JSON.stringify({ total_count: jobs.length, jobs }), { status: 200 });
      }
      const runMatch = /\/actions\/runs\/(\d+)(?:\?|$)/.exec(href);
      if (runMatch) {
        const status = options.runStatus ?? 200;
        if (status !== 200) return new Response("not found", { status });
        const run = options.runById?.[runMatch[1]!];
        if (!run) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify(run), { status: 200 });
      }
      const runs = href.includes("head_sha=") ? (options.workflowRuns ?? []) : (options.workflowRunsUnfiltered ?? options.workflowRuns ?? []);
      return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
}

function makeClock() {
  let t = 1_700_000_000_000;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

const fastArgs = [`--config=${PROD_CONFIG}`, "--gate-seconds=2", "--probe-interval-seconds=1", "--traffic-interval-seconds=1", "--min-requests=1", "--do-drain-seconds=0", "--do-warm-seconds=0"];

describe("Workers route sync (ENG-977)", () => {
  const prodConfig = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
  const prodZoneRoutes: string[] = prodConfig.routes
    .filter((route: any) => route && !route.custom_domain && typeof route.pattern === "string")
    .map((route: any) => route.pattern as string);

  function prodZoneRoutesExcept(missing: string) {
    return prodZoneRoutes
      .filter((pattern) => pattern !== missing)
      .map((pattern, index) => ({ id: `route-prod-${index}`, pattern, script: "directionallylocal-free" }));
  }

  it("zoneRoutesFromConfig keeps only zone routes, never custom domains, trims and skips incomplete entries", () => {
    const routes = zoneRoutesFromConfig({
      routes: [
        { pattern: "admin.directionallylocal.com", custom_domain: true },
        { pattern: " free.directionallylocal.com ", custom_domain: true },
        { pattern: "api.dl.new/v1/*", zone_name: "dl.new" },
        { pattern: " api.dl.new/mcp ", zone_name: " dl.new " },
        { pattern: "api.dl.new/kimi/*", zone_id: " zone-123 " },
        { pattern: "", zone_name: "dl.new" },
        { pattern: "no-zone.example/*" },
        null,
      ],
    });
    assert.deepEqual(routes, [
      { pattern: "api.dl.new/v1/*", zoneId: "", zoneName: "dl.new" },
      { pattern: "api.dl.new/mcp", zoneId: "", zoneName: "dl.new" },
      { pattern: "api.dl.new/kimi/*", zoneId: "zone-123", zoneName: "" },
    ]);
    assert.deepEqual(zoneRoutesFromConfig({}), []);
    assert.deepEqual(zoneRoutesFromConfig(null as unknown as Record<string, unknown>), []);
  });

  it("planZoneRouteSync: no-op when every configured route already exists for the Worker", () => {
    const existing = prodZoneRoutes.map((pattern) => ({ pattern, script: "directionallylocal-free" }));
    existing.push({ pattern: "api.dl.new/*", script: "dlnew-website" });
    const plan = planZoneRouteSync(prodZoneRoutes, existing, "directionallylocal-free");
    assert.deepEqual(plan.create, []);
    assert.deepEqual([...plan.unchanged].sort(), [...prodZoneRoutes].sort());
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(plan.removed, []);
    assert.deepEqual(plan.ignored, ["api.dl.new/*"]);
  });

  it("planZoneRouteSync: creates a missing route (the ENG-970 api.dl.new/mcp case)", () => {
    const existing = [
      { pattern: "api.dl.new/v1/*", script: "directionallylocal-free" },
      { pattern: "api.dl.new/web/*", script: "directionallylocal-free" },
      { pattern: "api.dl.new/anthropic/*", script: "directionallylocal-free" },
      { pattern: "api.dl.new/*", script: "dlnew-website" },
    ];
    const plan = planZoneRouteSync(prodZoneRoutes, existing, "directionallylocal-free");
    // ENG-1171: prod's config also declares the Cloudflare for SaaS CNAME target and customer host
    // routes; they are created alongside api.dl.new/mcp when missing.
    assert.deepEqual(plan.create, ["api.dl.new/mcp", "fallback.dl.new/*", "dl-api.senna.works/v1/*", "dl-api.senna.works/anthropic/*", "dl-api.senna.works/*"]);
    assert.deepEqual(plan.unchanged, ["api.dl.new/v1/*", "api.dl.new/web/*", "api.dl.new/anthropic/*"]);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(plan.removed, []);
    assert.deepEqual(plan.ignored, ["api.dl.new/*"]);
  });

  it("planZoneRouteSync: a pattern owned by another script is a conflict, never created or modified", () => {
    const existing = [
      ...prodZoneRoutesExcept("api.dl.new/mcp"),
      { pattern: "api.dl.new/mcp", script: "dlnew-website" },
    ];
    const plan = planZoneRouteSync(prodZoneRoutes, existing, "directionallylocal-free");
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.conflicts, [{ pattern: "api.dl.new/mcp", script: "dlnew-website" }]);
  });

  it("planZoneRouteSync: routes of this Worker missing from the config are removed; other scripts are ignored", () => {
    const configured = ["api.dl.new/v1/*", "api.dl.new/mcp"];
    const existing = [
      { pattern: "api.dl.new/v1/*", script: "directionallylocal-free" },
      { pattern: "api.dl.new/mcp", script: "directionallylocal-free" },
      { pattern: "api.dl.new/admin/*", script: "directionallylocal-free" },
      { pattern: "api.dl.new/*", script: "dlnew-website" },
    ];
    const plan = planZoneRouteSync(configured, existing, "directionallylocal-free");
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.unchanged, configured);
    assert.deepEqual(plan.removed, ["api.dl.new/admin/*"]);
    assert.deepEqual(plan.ignored, ["api.dl.new/*"]);
  });

  it("planZoneRouteSync: dedupes and trims configured patterns", () => {
    const plan = planZoneRouteSync(["api.dl.new/mcp", " api.dl.new/mcp ", ""], [], "directionallylocal-free");
    assert.deepEqual(plan.create, ["api.dl.new/mcp"]);
    assert.deepEqual(plan.conflicts, []);
  });

  it("syncWorkerRoutes: no zone routes in the config makes no network request", async () => {
    let calls = 0;
    const result = await syncWorkerRoutes({
      config: {
        scriptName: "directionallylocal-free",
        apiToken: "cf-token-value",
        wranglerConfig: { routes: [{ pattern: "free.directionallylocal.com", custom_domain: true }] },
      },
      fetchImpl: (async () => {
        calls += 1;
        throw new Error("no fetch expected");
      }) as unknown as typeof fetch,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.created, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(calls, 0);
  });

  it("syncWorkerRoutes: creates only the missing pattern for the Worker, leaves existing routes alone, idempotent on re-run", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const existing = prodZoneRoutesExcept("api.dl.new/mcp");
    existing.push({ id: "route-site", pattern: "api.dl.new/*", script: "dlnew-website" } as any);
    const posts: Array<{ url: string; init: any; body: { pattern: string; script?: string } }> = [];
    const fetchImpl = makeFetch({
      zoneRoutes: existing,
      onRoutePost: (url, init, body) => posts.push({ url, init, body }),
    }) as unknown as typeof fetch;
    const first = await syncWorkerRoutes({ config, fetchImpl });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(first.created, ["api.dl.new/mcp"]);
    assert.deepEqual(first.removed, []);
    assert.deepEqual(first.conflicts, []);
    assert.deepEqual(first.warnings, []);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.url, `${CLOUDFLARE_API_BASE}/zones/zone-dl-new/workers/routes`);
    assert.deepEqual(posts[0]!.body, { pattern: "api.dl.new/mcp", script: "directionallylocal-free" });
    assert.equal(posts[0]!.init.headers.authorization, "Bearer cf-token-value");
    const second = await syncWorkerRoutes({ config, fetchImpl });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.deepEqual(second.created, []);
    assert.equal(posts.length, 1, "second run is a no-op: no POST");
  });

  it("syncWorkerRoutes: a zone_id route skips the zone-name lookup", async () => {
    const urls: string[] = [];
    const config = {
      scriptName: "directionallylocal-free",
      apiToken: "cf-token-value",
      wranglerConfig: { routes: [{ pattern: "api.dl.new/x/*", zone_id: "zone-direct" }] },
    };
    const fetchImpl = makeFetch({
      zoneRoutes: [],
      onRouteEvent: (event) => urls.push(`${event.method} ${event.url}`),
    }) as unknown as typeof fetch;
    const result = await syncWorkerRoutes({ config, fetchImpl });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.created, ["api.dl.new/x/*"]);
    assert.equal(urls.some((url) => url.includes("/zones?name=")), false);
    assert.equal(urls.some((url) => url.includes("/zones/zone-direct/workers/routes")), true);
  });

  it("syncWorkerRoutes: removed and conflicting routes only warn (no create, no delete)", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const existing = prodZoneRoutesExcept("api.dl.new/mcp");
    existing.push({ id: "route-other", pattern: "api.dl.new/mcp", script: "other-script" } as any);
    existing.push({ id: "route-old", pattern: "api.dl.new/legacy/*", script: "directionallylocal-free" } as any);
    const posts: unknown[] = [];
    const logs: string[] = [];
    const fetchImpl = makeFetch({ zoneRoutes: existing, onRoutePost: (...args) => posts.push(args) }) as unknown as typeof fetch;
    const result = await syncWorkerRoutes({ config, fetchImpl, log: (line) => logs.push(line) });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.created, []);
    assert.equal(posts.length, 0);
    assert.deepEqual(result.conflicts, [{ pattern: "api.dl.new/mcp", script: "other-script" }]);
    assert.deepEqual(result.removed, ["api.dl.new/legacy/*"]);
    assert.equal(result.warnings.length, 2);
    const joined = logs.join("\n");
    assert.match(joined, /WARNING: Workers route api\.dl\.new\/mcp exists for script other-script, not directionallylocal-free; leaving it untouched/);
    assert.match(joined, /WARNING: Workers route api\.dl\.new\/legacy\/\* is assigned to directionallylocal-free but is no longer in the wrangler config; not deleting it/);
  });

  it("syncWorkerRoutes: follows paginated Workers routes responses", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const fetchImpl = makeFetch({
      zoneRoutePages: [
        [
          { pattern: "api.dl.new/v1/*", script: "directionallylocal-free" },
          { pattern: "api.dl.new/web/*", script: "directionallylocal-free" },
          { pattern: "api.dl.new/anthropic/*", script: "directionallylocal-free" },
        ],
        [
          { pattern: "api.dl.new/mcp", script: "directionallylocal-free" },
          ...prodZoneRoutes.filter((pattern) => pattern.startsWith("fallback.") || pattern.startsWith("dl-api.")).map((pattern) => ({ pattern, script: "directionallylocal-free" })),
        ],
      ],
    }) as unknown as typeof fetch;
    const result = await syncWorkerRoutes({ config, fetchImpl });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.created, []);
    assert.deepEqual([...result.unchanged].sort(), [...prodZoneRoutes].sort());
  });

  it("syncWorkerRoutes: API failures return ok:false with the reason", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const noToken = await syncWorkerRoutes({ config: { ...config, apiToken: "" }, fetchImpl: makeFetch() as unknown as typeof fetch });
    assert.equal(noToken.ok, false);
    assert.match(String(noToken.error), /CLOUDFLARE_API_TOKEN/);

    const lookup = await syncWorkerRoutes({ config, fetchImpl: makeFetch({ zoneLookupStatus: 403 }) as unknown as typeof fetch });
    assert.equal(lookup.ok, false);
    assert.match(String(lookup.error), /zone lookup/i);
    assert.match(String(lookup.error), /403/);

    const listed = await syncWorkerRoutes({ config, fetchImpl: makeFetch({ zoneRoutesStatus: 500 }) as unknown as typeof fetch });
    assert.equal(listed.ok, false);
    assert.match(String(listed.error), /routes list/i);

    const create = await syncWorkerRoutes({
      config,
      fetchImpl: makeFetch({ zoneRoutes: prodZoneRoutesExcept("api.dl.new/mcp"), routeCreateStatus: 403 }) as unknown as typeof fetch,
    });
    assert.equal(create.ok, false);
    assert.match(String(create.error), /api\.dl\.new\/mcp/);
    assert.match(String(create.error), /403/);
    assert.deepEqual(create.created, []);
  });

  it("runCanary: a new wrangler route is created after promote to 100%, never during the split (ENG-977)", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const existing = prodZoneRoutesExcept("api.dl.new/mcp");
    const timeline: string[] = [];
    const { exec, calls } = makeExec();
    const wrappedExec = async (args: string[]) => {
      const result = await exec(args);
      if (args.includes("versions") && args.includes("deploy")) timeline.push(`deploy:${args.filter((arg) => /^[0-9a-f-]{36}@\d+%$/.test(arg)).join(",")}`);
      return result;
    };
    const posts: Array<{ url: string; init: any; body: { pattern: string; script?: string } }> = [];
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec: wrappedExec,
      fetchImpl: makeFetch({
        zoneRoutes: existing,
        onSlack: (text) => slack.push(text),
        onRoutePost: (url, init, body) => {
          posts.push({ url, init, body });
          timeline.push(`route-post:${body.pattern}`);
        },
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.stage, "done");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.body.pattern, "api.dl.new/mcp");
    assert.equal(posts[0]!.body.script, "directionallylocal-free");
    assert.equal(posts[0]!.init.headers.authorization, "Bearer cf-token-value");
    assert.equal(posts.some((post) => post.body.pattern.includes("directionallylocal.com")), false, "custom domains are not zone routes");
    const promoteIndex = timeline.indexOf(`deploy:${NEW}@100%`);
    assert.ok(promoteIndex >= 0, timeline.join(" | "));
    assert.ok(timeline.indexOf("route-post:api.dl.new/mcp") > promoteIndex, timeline.join(" | "));
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.some((args) => args.includes(`${OLD}@100%`)), false, "no rollback");
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
    assert.equal(slack[0]!.includes("Route sync:"), false);
  });

  it("runCanary: unchanged routes are a no-op (zero route POSTs)", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec } = makeExec();
    let posts = 0;
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onRoutePost: () => { posts += 1; }, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(posts, 0);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
    assert.equal(slack[0]!.includes("Route sync:"), false);
  });

  it("runCanary: a route sync failure after promote rolls back to current@100% and posts to #product-eng", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ zoneRoutes: prodZoneRoutesExcept("api.dl.new/mcp"), routeCreateStatus: 403, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => {
        throw new Error("smoke must not run after a failed route sync");
      },
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "routes");
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.ok(deploys.at(-1)!.includes(`${OLD}@100%`), "rolled back to the old version");
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, new RegExp(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /routes:/);
    assert.match(slack[0]!, /api\.dl\.new\/mcp/);
  });

  it("runCanary: removed routes warn in the log and in the promoted Slack post, without failing the deploy", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const existing = prodZoneRoutes.map((pattern, index) => ({ id: `route-prod-${index}`, pattern, script: "directionallylocal-free" }));
    existing.push({ id: "route-old", pattern: "api.dl.new/legacy/*", script: "directionallylocal-free" });
    const { exec } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    let posts = 0;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ zoneRoutes: existing, onRoutePost: () => { posts += 1; }, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(posts, 0);
    assert.match(logs.join("\n"), /WARNING: Workers route api\.dl\.new\/legacy\/\* is assigned to directionallylocal-free but is no longer in the wrangler config; not deleting it/);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
    assert.match(slack[0]!, /Route sync: route api\.dl\.new\/legacy\/\* is assigned to directionallylocal-free but is no longer in the wrangler config\./);
  });
});

describe("runCanary (fake wrangler, fetch and clock)", () => {

  it("good build: splits 5/95, gates, promotes to 100%, runs smoke and posts the promote", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    let smokeCalls = 0;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { smokeCalls += 1; return { ok: true, detail: "smoke passed" }; },
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.stage, "done");
    assert.equal(result.mode, "split");
    assert.equal(result.currentVersionId, OLD);
    assert.equal(result.newVersionId, NEW);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 2);
    assert.ok(deploys[0]!.includes(`${NEW}@5%`) && deploys[0]!.includes(`${OLD}@95%`), "first deploy is the 5/95 split");
    assert.ok(deploys[1]!.includes(`${NEW}@100%`), "second deploy promotes the new version to 100%");
    assert.equal(deploys.some((args) => args.includes(`${OLD}@100%`)), false, "no rollback on a good build");
    assert.equal(smokeCalls, 1);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
    assert.ok(slack[0]!.includes(NEW));
    assert.equal(slack[0]!.includes(ASH_MENTION), false);
  });

  it("build that throws on /v1/plans: rolled back to current@100% after two failed probe rounds, with the Slack post", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ plansStatus: 500, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed gate"); },
      log: () => {},
      sha: "broken1",
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "gate");
    assert.equal(result.failures!.some((f) => f.check === "probe:plans"), true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 2, "split then rollback");
    assert.ok(deploys[0]!.includes(`${NEW}@5%`) && deploys[0]!.includes(`${OLD}@95%`));
    assert.ok(deploys[1]!.includes(`${OLD}@100%`), "rollback puts the current version back at 100%");
    assert.equal(deploys.some((args) => args.includes(`${NEW}@100%`)), false, "never promoted");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.ok(slack[0]!.includes(NEW) && slack[0]!.includes(OLD));
    assert.match(slack[0]!, /probe:plans/);
    assert.match(slack[0]!, /new 100 req, 0 exceptions, 0 5xx; current 500 req, 0 exceptions, 0 5xx/);
  });

  it("probe failures inside the skew grace window are forgiven and the deploy promotes", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--skew-grace-seconds=5", "--warmup-interval-seconds=1", "--probe-interval-seconds=1", "--gate-seconds=2", "--traffic-interval-seconds=1", "--min-requests=1", "--do-drain-seconds=0", "--do-warm-seconds=0"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    let smokeCalls = 0;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ plansStatus: (call) => (call <= 2 ? 500 : 200), onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { smokeCalls += 1; return { ok: true, detail: "smoke passed" }; },
      log: () => {},
      sha: "skew1",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.stage, "done");
    assert.equal(result.gate!.warmupPassed, true);
    assert.ok(result.gate!.warmupRounds >= 3, `warmupRounds ${result.gate!.warmupRounds}`);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.some((args) => args.includes(`${OLD}@100%`)), false, "no rollback deploy");
    assert.ok(deploys.some((args) => args.includes(`${NEW}@100%`)), "promote NEW@100%");
    assert.equal(smokeCalls, 1);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("failures persisting past the skew grace window still fail and roll back", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--skew-grace-seconds=2", "--warmup-interval-seconds=1", "--probe-interval-seconds=1", "--gate-seconds=2", "--traffic-interval-seconds=1", "--min-requests=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ plansStatus: 500, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed gate"); },
      log: () => {},
      sha: "skew2",
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "gate");
    assert.equal(result.failures!.some((f) => f.check === "probe:plans"), true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.ok(deploys.at(-1)!.includes(`${OLD}@100%`), "rollback OLD@100%");
    assert.equal(result.gate!.warmupPassed, false);
  });

  it("exception on the new version while current has none: rolled back on the traffic check", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const trafficRows = [
      { dimensions: { scriptVersion: NEW, status: "scriptThrewException", httpResponseStatus: 500 }, sum: { requests: 3, errors: 3 } },
      { dimensions: { scriptVersion: OLD, status: "success", httpResponseStatus: 200 }, sum: { requests: 500, errors: 0 } },
    ];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ trafficRows, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed gate"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.failures!.some((f) => f.check === "exceptions"), true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.ok(deploys.at(-1)!.includes(`${OLD}@100%`));
    assert.match(slack[0]!, /exceptions: new version has 3 exception\(s\) while current has 0/);
  });

  it("migrations changed: no split, full deploy at 100%, forced probes for the full gate, then promoted", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=3", "--probe-interval-seconds=1", "--traffic-interval-seconds=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    let graphqlCalls = 0;
    let smokeCalls = 0;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text), onGraphql: () => { graphqlCalls += 1; } }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { smokeCalls += 1; return { ok: true, detail: "smoke passed" }; },
      log: () => {},
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, "full");
    // ENG-1207: a full deploy is one `wrangler deploy` (applies the pending DO migration, live at
    // 100%); no versions upload and no versions deploy unless a rollback happens.
    const migrationDeploys = calls.filter((args) => args.includes("deploy") && !args.includes("versions"));
    assert.equal(migrationDeploys.length, 1, "one wrangler deploy applies the migration");
    assert.ok(migrationDeploys[0]!.includes("--message"));
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("upload")), false, "no versions upload while a migration may be pending");
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 0, "no split or promote step after wrangler deploy");
    assert.equal(graphqlCalls, 0, "no traffic comparison without a split");
    assert.equal(result.gate!.probeRounds, 3, "probes at 0s, 1s, 2s for the 3s gate");
    assert.equal(smokeCalls, 1);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /full deploy/);
  });

  // ENG-1207: a full/migration deploy is `wrangler deploy` (applies pending DO migrations); a
  // migration is never uploaded with versions upload (Cloudflare refuses that), and a failed
  // gate or smoke after it rolls back to the old version at 100%.
  it("migrations changed: a failed wrangler deploy posts, rolls back to the old version and runs no smoke", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=1", "--probe-interval-seconds=1"]));
    const { exec, calls } = makeExec({ migrationDeployFails: true });
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed deploy"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "deploy");
    const migrationDeploys = calls.filter((args) => args.includes("deploy") && !args.includes("versions"));
    assert.equal(migrationDeploys.length, 1);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("upload")), false);
    const rollbacks = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`));
    assert.equal(rollbacks.length, 1, "rolled back to the old version at 100%");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /pending Durable Object migration/);
  });

  it("migrations changed: a failed forced-probe gate after wrangler deploy rolls back to current@100%", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=3", "--probe-interval-seconds=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ plansStatus: (call: number) => (call >= 2 ? 503 : 200), onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed gate"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "gate");
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 1, "only the rollback after the migration deploy");
    assert.ok(deploys[0]!.includes(`${OLD}@100%`));
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /ROLLED BACK/);
  });

  it("migrations changed: the new version id falls back to versions list --json when wrangler deploy prints no id", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=1", "--probe-interval-seconds=1"]));
    const { exec, calls } = makeExec({ migrationDeployOutput: "Uploaded, no id printed" });
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.newVersionId, NEW);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("list") && args.includes("--json")), true);
  });

  it("migrations changed: version message carries the canary sha/run so deployment provenance still matches", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=1", "--probe-interval-seconds=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
      env: {},
    });
    const migrationDeploys = calls.filter((args) => args.includes("deploy") && !args.includes("versions"));
    const i = migrationDeploys[0]!.indexOf("--message");
    assert.ok(i >= 0 && /^canary abc1234/.test(migrationDeploys[0]![i + 1]!), "the wrangler deploy carries the canary message");
  });

  it("smoke failure after promotion rolls back to current@100% and posts to #product-eng", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: false, detail: "smoke exited 1" }),
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "smoke");
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 3, "split, promote, rollback");
    assert.ok(deploys[1]!.includes(`${NEW}@100%`));
    assert.ok(deploys[2]!.includes(`${OLD}@100%`));
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /smoke suite failed/);
  });

  it("falls back to versions list --json when the upload output has no version id", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec({ uploadOutput: "Uploaded, no id printed" });
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.newVersionId, NEW);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("list") && args.includes("--json")), true);
  });

  it("a Worker with no current deployment takes the full-deploy path only with the explicit --bootstrap flag", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--full-gate-seconds=1", "--probe-interval-seconds=1", "--bootstrap"]));
    const noDeploy = async (args: string[]) => {
      if (args.includes("deployments") && args.includes("status")) return { code: 1, stdout: "", stderr: "no deployments" };
      if (args.includes("versions") && args.includes("upload")) return { code: 0, stdout: `Worker Version ID: ${NEW}`, stderr: "" };
      if (args.includes("deploy") && !args.includes("versions")) {
        calls.push(args);
        return { code: 0, stdout: `Uploaded directionallylocal-free (1 sec)\nWorker Version ID: ${NEW}\nDeployed triggers\n`, stderr: "" };
      }
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    };
    const calls: string[][] = [];
    const clock = makeClock();
    const result = await runCanary(config, {
      exec: noDeploy,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "first",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, "full");
    assert.equal(result.currentVersionId, null);
    const migrationDeploys = calls.filter((args) => args.includes("deploy") && !args.includes("versions"));
    assert.equal(migrationDeploys.length, 1);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("upload")), false);
  });

  it("deployments status exit non-zero (403) aborts before upload or any traffic move", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) {
        return { code: 1, stdout: "", stderr: "A request to the Cloudflare API failed: Authentication error (403)" };
      }
      throw new Error(`unexpected wrangler call after an unreadable status: ${args.join(" ")}`);
    };
    const slack: string[] = [];
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run when the status is unreadable"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "status");
    assert.match(result.error ?? "", /exited 1.*403/);
    assert.equal(calls.length, 1, "only the status read ran");
    assert.equal(calls.some((args) => args.includes("upload") || args.includes("deploy")), false, "no upload and no deploy");
    assert.equal(slack.length, 0);
  });

  it("deployments status output that is not JSON aborts before upload or any traffic move", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) return { code: 0, stdout: "✘ [ERROR] something went wrong\n", stderr: "" };
      throw new Error(`unexpected wrangler call after a non-JSON status: ${args.join(" ")}`);
    };
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a non-JSON status"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "status");
    assert.match(result.error ?? "", /not JSON/);
    assert.equal(calls.length, 1);
    assert.equal(calls.some((args) => args.includes("upload") || args.includes("deploy")), false);
  });

  it("deployments status read that throws aborts before upload or any traffic move", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) throw new Error("spawnSync npx ENOENT");
      throw new Error(`unexpected wrangler call after a thrown status read: ${args.join(" ")}`);
    };
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a thrown status read"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "status");
    assert.match(result.error ?? "", /threw.*ENOENT/);
    assert.equal(calls.length, 1);
    assert.equal(calls.some((args) => args.includes("upload") || args.includes("deploy")), false);
  });

  it("no current deployment without --bootstrap aborts instead of deploying with no rollback target", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    assert.equal(config.bootstrap, false);
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) return { code: 0, stdout: JSON.stringify({}), stderr: "" };
      throw new Error(`unexpected wrangler call without --bootstrap: ${args.join(" ")}`);
    };
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run without --bootstrap"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "status");
    assert.match(result.error ?? "", /no current deployment.*--bootstrap/);
    assert.equal(calls.length, 1);
    assert.equal(calls.some((args) => args.includes("upload") || args.includes("deploy")), false);
  });

  it("every GraphQL poll 403 (token cannot read analytics): gate fails closed and rolls back", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ graphqlStatus: 403, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed gate"); },
      log: () => {},
    });
    assert.equal(result.ok, false, "probes alone must never promote when the traffic check cannot run");
    assert.equal(result.stage, "gate");
    assert.equal(result.failures!.some((f) => f.check === "traffic-check"), true);
    assert.equal(result.gate!.trafficPolls, 2);
    assert.equal(result.gate!.trafficPollFailures, 2);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.ok(deploys.at(-1)!.includes(`${OLD}@100%`), "rolled back to the current version at 100%");
    assert.equal(deploys.some((args) => args.includes(`${NEW}@100%`)), false, "never promoted");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /traffic-check/);
    assert.match(slack[0]!, /403/);
  });

  it("SIGTERM mid-gate: rolls back to current@100%, posts once and stops the gate", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    let cancelFn: ((signal: string) => Promise<void>) | null = null;
    let triggered = false;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: async (ms: number) => {
        clock.sleep(ms);
        if (!triggered && cancelFn) {
          triggered = true;
          await cancelFn("SIGTERM");
        }
      },
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a cancel"); },
      log: () => {},
      onCancelReady: (fn: (signal: string) => Promise<void>) => { cancelFn = fn; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "cancelled");
    assert.equal(triggered, true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.ok(deploys[0]!.includes(`${NEW}@5%`) && deploys[0]!.includes(`${OLD}@95%`));
    assert.ok(deploys.at(-1)!.includes(`${OLD}@100%`), "the cancel handler puts the current version back at 100%");
    assert.equal(slack.length, 1, "exactly one Slack post on cancel");
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /CANCELLED \(prod\)/);
    assert.match(slack[0]!, /received SIGTERM/);
  });

  it("upload failure posts to #product-eng and leaves traffic where it was", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec({ uploadFails: true });
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed upload"); },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "upload");
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false, "no deploy command on upload failure");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /FAILED TO UPLOAD \(prod\)/);
    assert.ok(slack[0]!.includes(OLD) && slack[0]!.includes("100%"));
    assert.match(slack[0]!, /migration v4 cannot be skipped/);
  });

  it("writes the state file (old id, new id, phase) for the cleanup step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-state-"));
    const statePath = join(dir, "canary-state.json");
    const config = readConfig(BASE_ENV, parseArgs([...fastArgs, `--state-file=${statePath}`]));
    const { exec } = makeExec();
    const clock = makeClock();
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const state = readStateFile(statePath);
    assert.equal(state.currentVersionId, OLD);
    assert.equal(state.newVersionId, NEW);
    assert.equal(state.phase, "done");
  });

  it("prod Secret Change deployment: logs the expected secret change, no alert, no GitHub request", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const status = { ...LIVE_SECRET_DEPLOYMENT, versions: [{ version_id: OLD, percentage: 100 }] };
    const { exec, calls } = makeExec({ status });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    let githubCalls = 0;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text), onGithub: () => { githubCalls += 1; } }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, new RegExp(`canary: current deployment ${LIVE_SECRET_DEPLOYMENT.id}: Source Secret Change, version ${OLD}, created ${LIVE_SECRET_DEPLOYMENT.created_on}`));
    assert.match(joined, /expected Secret Change/);
    assert.equal(githubCalls, 0, "no GitHub API request for a Secret Change");
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("list")), false, "no versions list for a Secret Change");
    assert.equal(slack.length, 1, "only the normal promoted post");
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("prod Unknown (deployment) with a matching deploy-free.yml run: logs the run, no alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sha = "5106cc8ea96b4d8961742f4a4b9342f69d273e11";
    const status = { ...LIVE_DEPLOYMENT, versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": `canary ${sha} 2026-12-20T07:24:31.950Z`, "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    let githubUrl = "";
    const run = {
      id: 50594983037,
      head_sha: sha,
      created_at: "2026-12-20T07:10:49Z",
      run_started_at: "2026-12-20T07:10:49Z",
      updated_at: "2026-12-20T07:35:26Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50594983037",
      event: "workflow_run",
      conclusion: "success",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ workflowRuns: [run], onSlack: (text) => slack.push(text), onGithub: (url) => { githubUrl = url; } }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(logs.join("\n"), /50594983037/);
    assert.match(githubUrl, /actions\/workflows\/deploy-free\.yml\/runs\?head_sha=5106cc8/);
    assert.equal(slack.length, 1, "only the normal promoted post");
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("prod Unknown (deployment) with no matching deploy-free.yml run: posts one alert and still promotes", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sha = "5106cc8ea96b4d8961742f4a4b9342f69d273e11";
    const status = { ...LIVE_DEPLOYMENT, versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": `canary ${sha} 2026-12-20T07:24:31.950Z`, "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ workflowRuns: [], onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.ok(alert.includes(OLD));
    assert.match(alert, /Unknown \(deployment\)/);
    assert.ok(alert.includes(LIVE_DEPLOYMENT.created_on));
    assert.ok(alert.includes(LIVE_DEPLOYMENT.id));
    assert.match(slack.find((text) => !text.includes(ASH_MENTION))!, /canary promoted \(prod\)/);
  });

  it("prod Unknown (deployment) with a queued overlapping run and an earlier matching run: matches the earlier run", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sha = "5106cc8ea96b4d8961742f4a4b9342f69d273e11";
    const status = { ...LIVE_DEPLOYMENT, versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": `canary ${sha} 2026-12-20T07:24:31.950Z`, "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const queued = {
      id: 50600027918,
      head_sha: sha,
      created_at: "2026-12-20T07:10:49Z",
      run_started_at: "2026-12-20T08:16:50Z",
      updated_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50600027918",
      event: "workflow_run",
    };
    const earlier = {
      id: 50594983037,
      head_sha: sha,
      created_at: "2026-12-20T07:10:49Z",
      run_started_at: "2026-12-20T07:10:49Z",
      updated_at: "2026-12-20T07:35:26Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50594983037",
      event: "workflow_run",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ workflowRuns: [queued, earlier], onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(logs.join("\n"), /matches deploy-free\.yml run 50594983037/);
    assert.equal(slack.length, 1, "only the normal promoted post");
  });

  it("prod Unknown (deployment) with a run-id message and differing metadata sha: matches the job execution window, no alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sourceSha = "02d9a91";
    const metadataSha = "0b9126e";
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": `canary ${sourceSha} run=50599794263 attempt=1 2026-12-20T08:17:59.000Z`, "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const githubUrls: string[] = [];
    const run = {
      id: 50599794263,
      head_sha: metadataSha,
      path: ".github/workflows/deploy-free.yml",
      repository: { full_name: "directionally-local/installer" },
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263",
      event: "workflow_run",
    };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-20T08:16:50Z",
      completed_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50599794263": run },
        jobsByRunId: { "50599794263": [job] },
        onSlack: (text) => slack.push(text),
        onGithub: (url) => { githubUrls.push(url); },
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, /matches deploy-free\.yml run 50599794263 job Canary deploy to prod/);
    assert.match(joined, /source sha 02d9a91/);
    assert.match(joined, /head_sha 0b9126e/);
    assert.match(joined, /differs from source sha 02d9a91/);
    assert.equal(slack.length, 1, "only the normal promoted post");
    assert.match(slack[0]!, /canary promoted \(prod\)/);
    assert.equal(githubUrls.length, 2, "only the run and jobs endpoints");
    assert.match(githubUrls[0]!, /\/actions\/runs\/50599794263$/);
    assert.match(githubUrls[1]!, /\/actions\/runs\/50599794263\/jobs\?per_page=100&filter=all$/);
  });

  it("prod Unknown (deployment) with a run-id message whose job window does not cover created_on: posts an alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": "canary 02d9a91 run=50599794263 attempt=1 2026-12-20T08:17:59.000Z", "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const run = { id: 50599794263, head_sha: "0b9126e", path: ".github/workflows/deploy-free.yml", repository: { full_name: "directionally-local/installer" }, html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263" };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-20T08:20:00Z",
      completed_at: null,
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50599794263": run },
        jobsByRunId: { "50599794263": [job] },
        onSlack: (text) => slack.push(text),
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.match(alert, /no job execution window covers deployment created_on/);
    assert.match(alert, /queue time is not counted/);
  });

  it("prod Unknown (deployment) with a run-id message pointing at another workflow's run: posts an alert and still promotes", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": "canary 02d9a91 run=50599794263 attempt=1 2026-12-20T08:17:59.000Z", "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const githubUrls: string[] = [];
    const run = {
      id: 50599794263,
      head_sha: "0b9126e",
      path: ".github/workflows/ci.yml",
      repository: { full_name: "directionally-local/installer" },
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263",
    };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-20T08:16:50Z",
      completed_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50599794263": run },
        jobsByRunId: { "50599794263": [job] },
        onSlack: (text) => slack.push(text),
        onGithub: (url) => { githubUrls.push(url); },
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.match(alert, /is not a deploy-free\.yml run/);
    assert.match(alert, /path \.github\/workflows\/ci\.yml/);
    assert.match(slack.find((text) => !text.includes(ASH_MENTION))!, /canary promoted \(prod\)/);
    assert.equal(githubUrls.length, 1, "jobs endpoint is not queried for another workflow's run");
  });

  it("prod Unknown (deployment) with a run-id message pointing at another repository's run: posts an alert and still promotes", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": "canary 02d9a91 run=50599794263 attempt=1 2026-12-20T08:17:59.000Z", "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const githubUrls: string[] = [];
    const run = {
      id: 50599794263,
      head_sha: "0b9126e",
      path: ".github/workflows/deploy-free.yml",
      repository: { full_name: "other/repo" },
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263",
    };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-20T08:16:50Z",
      completed_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50599794263": run },
        jobsByRunId: { "50599794263": [job] },
        onSlack: (text) => slack.push(text),
        onGithub: (url) => { githubUrls.push(url); },
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.match(alert, /is not a deploy-free\.yml run/);
    assert.match(alert, /repository other\/repo/);
    assert.match(slack.find((text) => !text.includes(ASH_MENTION))!, /canary promoted \(prod\)/);
    assert.equal(githubUrls.length, 1, "jobs endpoint is not queried for another repository's run");
  });

  it("prod Unknown (deployment) with a run-id lookup 404: posts an alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": "canary 02d9a91 run=50599794263 attempt=1 2026-12-20T08:17:59.000Z", "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ runStatus: 404, onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.match(alert, /could not query deploy-free\.yml run 50599794263/);
    assert.match(alert, /404/);
  });

  it("prod Unknown (deployment) with a legacy message and differing metadata sha: matches the earlier run by execution window, no alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const metadataSha = "0b9126e";
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": `canary ${metadataSha} 2026-12-20T08:17:59.000Z`, "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const queued = {
      id: 50600027918,
      head_sha: metadataSha,
      created_at: "2026-12-20T08:05:00Z",
      run_started_at: "2026-12-20T08:18:40Z",
      updated_at: "2026-12-20T08:20:30Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50600027918",
      event: "workflow_run",
    };
    const earlier = {
      id: 50599794263,
      head_sha: "02d9a91",
      created_at: "2026-12-20T08:04:00Z",
      run_started_at: "2026-12-20T08:05:00Z",
      updated_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263",
      event: "workflow_run",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ workflowRuns: [queued], workflowRunsUnfiltered: [queued, earlier], onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, /matches deploy-free\.yml run 50599794263/);
    assert.match(joined, /by execution window/);
    assert.match(joined, /head_sha 02d9a91 differs from source sha 0b9126e/);
    assert.equal(slack.length, 1, "only the normal promoted post");
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("prod Unknown (deployment) with a legacy message and two runs covering created_on: posts one alert naming 2 runs", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const metadataSha = "0b9126e";
    const status = { ...LIVE_DEPLOYMENT, created_on: "2026-12-20T08:17:59.470154Z", versions: [{ version_id: OLD, percentage: 100 }] };
    const listOutput = [{ ...LIVE_VERSION, id: OLD, annotations: { "workers/message": `canary ${metadataSha} 2026-12-20T08:17:59.000Z`, "workers/triggered_by": "version_upload" } }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const queued = {
      id: 50600027918,
      head_sha: metadataSha,
      created_at: "2026-12-20T08:05:00Z",
      run_started_at: "2026-12-20T08:18:40Z",
      updated_at: "2026-12-20T08:20:30Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50600027918",
      event: "workflow_run",
    };
    const earlier = {
      id: 50599794263,
      head_sha: "02d9a91",
      created_at: "2026-12-20T08:04:00Z",
      run_started_at: "2026-12-20T08:05:00Z",
      updated_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794263",
      event: "workflow_run",
    };
    const earlier2 = {
      id: 50599794264,
      head_sha: "02d9a91",
      created_at: "2026-12-20T08:04:00Z",
      run_started_at: "2026-12-20T08:06:00Z",
      updated_at: "2026-12-20T08:18:27Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50599794264",
      event: "workflow_run",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ workflowRuns: [queued], workflowRunsUnfiltered: [queued, earlier, earlier2], onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.match(alert, /Reason: .*2 runs matched by execution window/);
  });

  it("prod canary rollback deployment: matches the version upload time against the run job window, no alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sourceSha = "dbe9498ac01e7c05cb44059b3942eef3b49e46e3";
    const status = {
      ...LIVE_DEPLOYMENT,
      annotations: { "workers/message": "canary rollback: canary gate failed", "workers/triggered_by": "deployment" },
      created_on: "2026-12-21T06:06:25.7515306Z",
      versions: [{ version_id: OLD, percentage: 100 }],
    };
    const listOutput = [{
      ...LIVE_VERSION,
      id: OLD,
      metadata: { ...LIVE_VERSION.metadata, created_on: "2026-12-21T05:59:14.542829Z" },
      annotations: {
        "workers/message": `canary ${sourceSha} run=50737771162 attempt=1 2026-12-21T05:48:20.000Z`,
        "workers/triggered_by": "version_upload",
      },
    }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const run = {
      id: 50737771162,
      head_sha: "7e530b85f81e519b40e8c74c8341a3f9de4c1a70",
      path: ".github/workflows/deploy-free.yml",
      repository: { full_name: "directionally-local/installer" },
      html_url: "https://github.com/directionally-local/installer/actions/runs/50737771162",
      event: "workflow_run",
    };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-21T05:48:20Z",
      completed_at: "2026-12-21T05:59:47Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50737771162/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50737771162": run },
        jobsByRunId: { "50737771162": [job] },
        onSlack: (text) => slack.push(text),
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, /is a canary rollback of version/);
    assert.match(joined, /deploy-free\.yml run 50737771162 job Canary deploy to prod/);
    assert.match(joined, /no alert/);
    assert.equal(slack.length, 1, "only the normal promoted post");
    assert.equal(slack.some((text) => text.includes(ASH_MENTION)), false, "no provenance alert");
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("prod canary cleanup rollback deployment: matches the version upload time against the run job window, no alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sourceSha = "dbe9498ac01e7c05cb44059b3942eef3b49e46e3";
    const status = {
      ...LIVE_DEPLOYMENT,
      annotations: { "workers/message": "canary cleanup rollback", "workers/triggered_by": "deployment" },
      created_on: "2026-12-21T06:10:00.000000Z",
      versions: [{ version_id: OLD, percentage: 100 }],
    };
    const listOutput = [{
      ...LIVE_VERSION,
      id: OLD,
      metadata: { ...LIVE_VERSION.metadata, created_on: "2026-12-21T05:59:14.542829Z" },
      annotations: {
        "workers/message": `canary ${sourceSha} run=50737771162 attempt=1 2026-12-21T05:48:20.000Z`,
        "workers/triggered_by": "version_upload",
      },
    }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const run = {
      id: 50737771162,
      head_sha: "7e530b85f81e519b40e8c74c8341a3f9de4c1a70",
      path: ".github/workflows/deploy-free.yml",
      repository: { full_name: "directionally-local/installer" },
      html_url: "https://github.com/directionally-local/installer/actions/runs/50737771162",
      event: "workflow_run",
    };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-21T05:48:20Z",
      completed_at: "2026-12-21T05:59:47Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50737771162/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50737771162": run },
        jobsByRunId: { "50737771162": [job] },
        onSlack: (text) => slack.push(text),
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, /is a canary rollback of version/);
    assert.match(joined, /deploy-free\.yml run 50737771162 job Canary deploy to prod/);
    assert.match(joined, /no alert/);
    assert.equal(slack.length, 1, "only the normal promoted post");
    assert.equal(slack.some((text) => text.includes(ASH_MENTION)), false, "no provenance alert");
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("prod canary rollback deployment whose version upload time is outside the run job window: posts the provenance alert", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const sourceSha = "dbe9498ac01e7c05cb44059b3942eef3b49e46e3";
    const status = {
      ...LIVE_DEPLOYMENT,
      annotations: { "workers/message": "canary rollback: canary gate failed", "workers/triggered_by": "deployment" },
      created_on: "2026-12-21T06:06:25.7515306Z",
      versions: [{ version_id: OLD, percentage: 100 }],
    };
    const listOutput = [{
      ...LIVE_VERSION,
      id: OLD,
      metadata: { ...LIVE_VERSION.metadata, created_on: "2026-12-21T05:59:14.542829Z" },
      annotations: {
        "workers/message": `canary ${sourceSha} run=50737771162 attempt=1 2026-12-21T05:48:20.000Z`,
        "workers/triggered_by": "version_upload",
      },
    }];
    const { exec } = makeExec({ status, listOutput });
    const clock = makeClock();
    const slack: string[] = [];
    const run = {
      id: 50737771162,
      head_sha: "7e530b85f81e519b40e8c74c8341a3f9de4c1a70",
      path: ".github/workflows/deploy-free.yml",
      repository: { full_name: "directionally-local/installer" },
      html_url: "https://github.com/directionally-local/installer/actions/runs/50737771162",
      event: "workflow_run",
    };
    const job = {
      id: 1,
      name: "Canary deploy to prod",
      run_attempt: 1,
      started_at: "2026-12-21T05:40:00Z",
      completed_at: "2026-12-21T05:50:00Z",
      html_url: "https://github.com/directionally-local/installer/actions/runs/50737771162/job/1",
    };
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({
        runById: { "50737771162": run },
        jobsByRunId: { "50737771162": [job] },
        onSlack: (text) => slack.push(text),
      }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 2, "provenance alert plus the normal promoted post");
    const alert = slack.find((text) => text.includes(ASH_MENTION));
    assert.ok(alert, "provenance alert posted");
    assert.match(alert, /no job execution window covers deployment created_on/);
    assert.match(slack.find((text) => !text.includes(ASH_MENTION))!, /canary promoted \(prod\)/);
  });

  it("upload message uses the checked-out source sha, run id and attempt, not the workflow metadata sha", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const logs: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      env: {
        GITHUB_RUN_ID: "50599794263",
        GITHUB_RUN_ATTEMPT: "1",
        CANARY_SOURCE_SHA: "02d9a91",
        GITHUB_SHA: "0b9126e",
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const upload = calls.find((args) => args.includes("versions") && args.includes("upload"));
    assert.ok(upload, "upload ran");
    const message = upload[upload.indexOf("--message") + 1]!;
    assert.match(message, /^canary 02d9a91 run=50599794263 attempt=1 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(message.includes("0b9126e"), false, "metadata sha must not be in the upload message");
    const joined = logs.join("\n");
    assert.match(joined, /source sha 02d9a91/);
    assert.match(joined, /workflow metadata sha 0b9126e/);
    assert.match(joined, /differs from source sha/);
  });

  // ENG-959: the split `versions deploy` right after `versions upload` can fail with Cloudflare
  // error 100146 ("The requested Worker version could not be found") while the new version propagates.
  const TRANSIENT_100146 = "Cloudflare API error code 100146: The requested Worker version could not be found";

  function makeSplitDeployExec(splitResults: Array<{ code: number; stdout: string; stderr: string }>) {
    const base = makeExec();
    const calls: string[][] = [];
    let splitAttempts = 0;
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("versions") && args.includes("deploy") && args.some((arg) => arg.includes("@5%"))) {
        const result = splitResults[Math.min(splitAttempts, splitResults.length - 1)]!;
        splitAttempts += 1;
        return result;
      }
      return base.exec(args);
    };
    return { exec, calls, splitAttempts: () => splitAttempts };
  }

  it("split deploy retries transient 100146 twice, then succeeds on the 3rd attempt and promotes", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeSplitDeployExec([
      { code: 1, stdout: "", stderr: TRANSIENT_100146 },
      { code: 1, stdout: "", stderr: TRANSIENT_100146 },
      { code: 0, stdout: "deployed", stderr: "" },
    ]);
    const clock = makeClock();
    const start = clock.now();
    const sleeps: number[] = [];
    const logs: string[] = [];
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        await clock.sleep(ms);
      },
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.stage, "done");
    const splitDeploys = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.some((arg) => arg.includes("@5%")));
    assert.equal(splitDeploys.length, 3, "split deploy ran 3 times");
    assert.ok(splitDeploys.every((args) => args.includes(`${NEW}@5%`) && args.includes(`${OLD}@95%`)));
    const promote = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${NEW}@100%`));
    assert.equal(promote.length, 1, "promoted after the gate");
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`)), false, "no rollback");
    assert.deepEqual(sleeps.slice(0, 2), [400, 800], "400ms then 800ms backoff");
    assert.ok(clock.now() - start >= 400 + 800, "elapsed includes the 400+800ms backoff");
    const retryLines = logs.filter((line) => line.includes("split deploy hit transient 100146"));
    assert.equal(retryLines.length, 2);
    assert.match(retryLines[0]!, /attempt 1\/3\)?, retrying in 400ms/);
    assert.match(retryLines[1]!, /attempt 2\/3\)?, retrying in 800ms/);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
  });

  it("split deploy does not retry a non-transient error and takes the existing rollback path", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeSplitDeployExec([{ code: 1, stdout: "", stderr: "Authentication error" }]);
    const clock = makeClock();
    const sleeps: number[] = [];
    const logs: string[] = [];
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        await clock.sleep(ms);
      },
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed deploy"); },
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "deploy");
    const splitDeploys = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.some((arg) => arg.includes("@5%")));
    assert.equal(splitDeploys.length, 1, "no retry on a non-transient error");
    assert.equal(sleeps.includes(400) || sleeps.includes(800), false, "no retry backoff");
    assert.equal(logs.some((line) => line.includes("split deploy hit transient 100146")), false);
    const rollbacks = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`));
    assert.equal(rollbacks.length, 1, "rollback ran once");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /Authentication error/);
  });

  it("split deploy failing with 100146 on all 3 attempts rolls back once and returns stage deploy", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeSplitDeployExec([{ code: 1, stdout: "", stderr: TRANSIENT_100146 }]);
    const clock = makeClock();
    const sleeps: number[] = [];
    const logs: string[] = [];
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        await clock.sleep(ms);
      },
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed deploy"); },
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "deploy");
    const splitDeploys = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.some((arg) => arg.includes("@5%")));
    assert.equal(splitDeploys.length, 3, "3 attempts total");
    assert.deepEqual(sleeps.slice(0, 2), [400, 800]);
    assert.equal(logs.filter((line) => line.includes("split deploy hit transient 100146")).length, 2, "one log line per retry");
    const rollbacks = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`));
    assert.equal(rollbacks.length, 1, "rollback ran once");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /100146/);
  });

  it("a cancellation requested during the first transient failure stops further split deploy retries", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec, calls } = makeSplitDeployExec([{ code: 1, stdout: "", stderr: TRANSIENT_100146 }]);
    const clock = makeClock();
    const slack: string[] = [];
    let cancelFn: ((signal: string) => Promise<void>) | null = null;
    let triggered = false;
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: async (ms: number) => {
        await clock.sleep(ms);
        if (!triggered && cancelFn) {
          triggered = true;
          await cancelFn("SIGTERM");
        }
      },
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a cancel"); },
      log: () => {},
      onCancelReady: (fn: (signal: string) => Promise<void>) => { cancelFn = fn; },
    });
    assert.equal(triggered, true);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "cancelled");
    const splitDeploys = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.some((arg) => arg.includes("@5%")));
    assert.equal(splitDeploys.length, 1, "no retry after cancellation was requested");
    const rollbacks = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`));
    assert.equal(rollbacks.length, 1, "the cancel handler puts the current version back at 100% once");
    assert.equal(slack.length, 1, "exactly one Slack post on cancel");
    assert.match(slack[0]!, /CANCELLED \(prod\)/);
  });
});

describe("isTransientVersionNotFound (ENG-959)", () => {
  it("matches the real Cloudflare 100146 text and the not-found wording, case-insensitively", () => {
    assert.equal(isTransientVersionNotFound(new Error("wrangler versions deploy (split) failed (exit 1): Cloudflare API error code 100146: The requested Worker version could not be found")), true);
    assert.equal(isTransientVersionNotFound(new Error("Cloudflare API error code 100146: something else")), true);
    assert.equal(isTransientVersionNotFound(new Error("The requested WORKER VERSION COULD NOT BE FOUND")), true);
    assert.equal(isTransientVersionNotFound(new Error("worker version could not be found")), true);
  });

  it("rejects non-100146 errors and undefined/plain objects", () => {
    assert.equal(isTransientVersionNotFound(new Error("Authentication error")), false);
    assert.equal(isTransientVersionNotFound(new Error("wrangler versions deploy (split) failed (exit 1): deploy exploded")), false);
    assert.equal(isTransientVersionNotFound(new Error("Cloudflare API error code 10000: Authentication error")), false);
    assert.equal(isTransientVersionNotFound(undefined), false);
    assert.equal(isTransientVersionNotFound(null), false);
    assert.equal(isTransientVersionNotFound({}), false);
    assert.equal(isTransientVersionNotFound({ message: "Authentication error" }), false);
    assert.equal(isTransientVersionNotFound({ code: 100146 }), false);
    assert.equal(isTransientVersionNotFound("Authentication error"), false);
    assert.equal(isTransientVersionNotFound(100146), false);
  });
});

describe("runCleanup (workflow step if: cancelled() || failure())", () => {
  function cleanupConfig(statePath: string) {
    return readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, `--state-file=${statePath}`]));
  }

  function writeState(dir: string, state: Record<string, unknown>) {
    const statePath = join(dir, "canary-state.json");
    writeFileSync(statePath, JSON.stringify(state));
    return statePath;
  }

  it("split left live: puts the previous version back at 100% and posts once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "deployed" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 95 }, { version_id: NEW, percentage: 5 }] } });
    const slack: string[] = [];
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.rolledBack, true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 1);
    assert.ok(deploys[0]!.includes(`${OLD}@100%`));
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /cleanup/);
  });

  it("one version live: nothing to do", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "done" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 100 }] } });
    const slack: string[] = [];
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false);
    assert.equal(slack.length, 0);
  });

  it("does not post again when the signal handler already rolled back and posted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "rolled_back" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 95 }, { version_id: NEW, percentage: 5 }] } });
    const slack: string[] = [];
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.rolledBack, true, "still puts the old version back");
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`)), true);
    assert.equal(slack.length, 0, "no duplicate Slack post");
  });

  it("split live but no previous version id in the state file: fails loudly, no deploy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { phase: "deployed" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 95 }, { version_id: NEW, percentage: 5 }] } });
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false);
  });

  it("interrupted full deploy: the new version alone at 100% while phase is deployed restores the previous version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "deployed" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const slack: string[] = [];
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.ok, true, "the cleanup restored the previous version");
    assert.equal(result.rolledBack, true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 1);
    assert.ok(deploys[0]!.includes(`${OLD}@100%`), "puts the previous version back at 100%");
    assert.equal(slack.length, 1);
    assert.ok(slack[0]!.includes(ASH_MENTION));
    assert.match(slack[0]!, /ROLLED BACK \(prod\)/);
    assert.match(slack[0]!, /cleanup/);
  });

  it("interrupted promoted run: the new version alone at 100% while phase is promoted restores the previous version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "promoted" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.rolledBack, true);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 1);
    assert.ok(deploys[0]!.includes(`${OLD}@100%`));
  });

  it("unreadable deployment status (403) fails ok:false and does not deploy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "deployed" });
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) return { code: 1, stdout: "", stderr: "Authentication error (403)" };
      throw new Error("cleanup must not deploy when the status cannot be read");
    };
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.ok, false, "unreadable status fails the cleanup step");
    assert.equal(result.rolledBack, false);
    assert.equal(calls.length, 1, "only the status read ran");
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false);
  });

  it("non-JSON deployment status fails ok:false and does not deploy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: NEW, phase: "deployed" });
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) return { code: 0, stdout: "not json", stderr: "" };
      throw new Error("cleanup must not deploy on a non-JSON status");
    };
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.length, 1);
  });

  it("job failed before the canary started (no state file): nothing to do", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = join(dir, "canary-state.json");
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 100 }] } });
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false);
  });

  it("phase current-read with the old version still the only one live: nothing to do", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = writeState(dir, { currentVersionId: OLD, newVersionId: null, phase: "current-read" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 100 }] } });
    const result = await runCleanup(cleanupConfig(statePath), {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false);
  });
});

describe("Directory DO drain and warm (ENG-1180)", () => {
  function fakeClock(start = 1_700_000_000_000) {
    let t = start;
    return { now: () => t, sleep: async (ms: number) => { t += ms; }, advance: (ms: number) => { t += ms; } };
  }

  it("drain waits for two consecutive fast 200s, sequentially, without a version override", async () => {
    const config = probeConfig();
    const clock = fakeClock();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    let active = 0;
    let maxActive = 0;
    let call = 0;
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      requests.push({ url: String(url), headers: { ...(init.headers || {}) } });
      call += 1;
      const n = call;
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      if (n === 1) {
        clock.advance(1500);
        return new Response(JSON.stringify(plansBody()), { status: 200 });
      }
      clock.advance(10);
      return new Response(JSON.stringify(plansBody()), { status: 200 });
    };
    const result = await runDirectoryDrain({
      config,
      deps: { now: clock.now, sleep: clock.sleep, fetchImpl: fetchImpl as unknown as typeof fetch },
      graceMs: 5000,
      intervalMs: 100,
      maxLatencyMs: 1000,
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 3);
    assert.equal(maxActive, 1, "requests are strictly sequential");
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.url, "https://api.dl.new/v1/plans");
      assert.equal(request.headers["user-agent"], DO_CHECK_USER_AGENT);
      assert.equal(request.headers["cache-control"], "no-cache");
      assert.equal(request.headers["Cloudflare-Workers-Version-Overrides"], undefined, "drain hits the live deployment");
    }
  });

  it("drain resets the consecutive counter on a slow response", async () => {
    const config = probeConfig();
    const clock = fakeClock();
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      const n = call;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (n === 2) {
        clock.advance(1500);
        return new Response(JSON.stringify(plansBody()), { status: 200 });
      }
      clock.advance(10);
      return new Response(JSON.stringify(plansBody()), { status: 200 });
    };
    const result = await runDirectoryDrain({
      config,
      deps: { now: clock.now, sleep: clock.sleep, fetchImpl: fetchImpl as unknown as typeof fetch },
      graceMs: 5000,
      intervalMs: 100,
      maxLatencyMs: 1000,
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 4, "fast, slow (resets), fast, fast");
  });

  it("drain gives up after graceMs on 500s, slow responses or network errors without throwing", async () => {
    const config = probeConfig();
    for (const mode of ["500", "slow", "throw"] as const) {
      const clock = fakeClock();
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        if (mode === "throw") throw new Error("network down");
        if (mode === "slow") clock.advance(2000);
        return new Response(mode === "500" ? "exploded" : JSON.stringify(plansBody()), { status: mode === "500" ? 500 : 200 });
      };
      const result = await runDirectoryDrain({
        config,
        deps: { now: clock.now, sleep: clock.sleep, fetchImpl: fetchImpl as unknown as typeof fetch },
        graceMs: 3000,
        intervalMs: 1000,
        maxLatencyMs: 1000,
        log: () => {},
      });
      assert.equal(result.ok, false, mode);
      assert.ok(result.attempts >= 1, mode);
      assert.ok(calls >= 1, mode);
      assert.ok((result.elapsedMs ?? 0) >= 3000, `${mode} elapsed ${result.elapsedMs}`);
    }
  });

  it("warm succeeds on the first 200 with plans and fastPlans, forcing the new version", async () => {
    const config = probeConfig();
    const clock = fakeClock();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    let call = 0;
    const fetchImpl = async (url: string | URL, init: any = {}) => {
      requests.push({ url: String(url), headers: { ...(init.headers || {}) } });
      call += 1;
      if (call === 1) return new Response("exploded", { status: 500 });
      return new Response(JSON.stringify(plansBody()), { status: 200 });
    };
    const result = await runDirectoryWarm({
      config,
      versionId: NEW,
      deps: { now: clock.now, sleep: clock.sleep, fetchImpl: fetchImpl as unknown as typeof fetch },
      graceMs: 5000,
      intervalMs: 100,
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 2);
    assert.equal(requests.length, 2);
    const override = versionOverrideHeader(config.scriptName, NEW);
    for (const request of requests) {
      assert.ok(request.url.endsWith("/v1/plans"));
      assert.equal(request.headers["user-agent"], DO_CHECK_USER_AGENT);
      assert.equal(request.headers["Cloudflare-Workers-Version-Overrides"], override["Cloudflare-Workers-Version-Overrides"]);
    }
  });

  it("warm gives up after graceMs on persistent failures and rejects a body without fastPlans", async () => {
    const config = probeConfig();
    const clock = fakeClock();
    const failing = await runDirectoryWarm({
      config,
      versionId: NEW,
      deps: { now: clock.now, sleep: clock.sleep, fetchImpl: (async () => new Response("exploded", { status: 500 })) as unknown as typeof fetch },
      graceMs: 3000,
      intervalMs: 1000,
      log: () => {},
    });
    assert.equal(failing.ok, false);
    assert.ok(failing.attempts >= 1);
    assert.ok((failing.elapsedMs ?? 0) >= 3000);

    const clock2 = fakeClock();
    const noFastPlans = await runDirectoryWarm({
      config,
      versionId: NEW,
      deps: {
        now: clock2.now,
        sleep: clock2.sleep,
        fetchImpl: (async () => new Response(JSON.stringify({ plans: [] }), { status: 200 })) as unknown as typeof fetch,
      },
      graceMs: 1000,
      intervalMs: 1000,
      log: () => {},
    });
    assert.equal(noFastPlans.ok, false, "a 200 without fastPlans is not ok");
  });

  it("0 seconds disables drain and warm without calling fetch", async () => {
    const config = probeConfig();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error("fetch must not be called when disabled");
    };
    const drain = await runDirectoryDrain({
      config,
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      graceMs: 0,
      intervalMs: 1000,
      maxLatencyMs: 1000,
      log: () => {},
    });
    assert.deepEqual(drain, { ok: false, skipped: true, attempts: 0 });
    const warm = await runDirectoryWarm({
      config,
      versionId: NEW,
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch },
      graceMs: 0,
      intervalMs: 1000,
      log: () => {},
    });
    assert.deepEqual(warm, { ok: false, skipped: true, attempts: 0 });
    assert.equal(calls, 0);
  });

  it("cancellation stops drain and warm immediately", async () => {
    const config = probeConfig();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify(plansBody()), { status: 200 });
    };
    const drain = await runDirectoryDrain({
      config,
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch, isCancelled: () => true },
      graceMs: 5000,
      intervalMs: 1000,
      maxLatencyMs: 1000,
      log: () => {},
    });
    assert.equal(drain.cancelled, true);
    assert.equal(drain.ok, false);
    assert.equal(drain.attempts, 0);
    const warm = await runDirectoryWarm({
      config,
      versionId: NEW,
      deps: { fetchImpl: fetchImpl as unknown as typeof fetch, isCancelled: () => true },
      graceMs: 5000,
      intervalMs: 1000,
      log: () => {},
    });
    assert.equal(warm.cancelled, true);
    assert.equal(warm.ok, false);
    assert.equal(warm.attempts, 0);
    assert.equal(calls, 0);
  });

  it("readConfig reads the Directory drain/warm defaults, env overrides and CLI flags", () => {
    const config = probeConfig();
    assert.equal(config.doDrainSeconds, 20);
    assert.equal(config.doWarmSeconds, 60);
    assert.equal(config.doCheckIntervalMs, 1000);
    assert.equal(config.doDrainMaxLatencyMs, 1000);

    const envOverrides = probeConfig({
      CANARY_DO_DRAIN_SECONDS: "5",
      CANARY_DO_WARM_SECONDS: "7",
      CANARY_DO_CHECK_INTERVAL_MS: "250",
      CANARY_DO_DRAIN_MAX_LATENCY_MS: "300",
    });
    assert.equal(envOverrides.doDrainSeconds, 5);
    assert.equal(envOverrides.doWarmSeconds, 7);
    assert.equal(envOverrides.doCheckIntervalMs, 250);
    assert.equal(envOverrides.doDrainMaxLatencyMs, 300);

    const flagged = parseArgs([`--config=${PROD_CONFIG}`, "--do-drain-seconds=3", "--do-warm-seconds=4"]);
    assert.equal(flagged.doDrainSeconds, "3");
    assert.equal(flagged.doWarmSeconds, "4");
    const cli = readConfig({ ...BASE_ENV, CANARY_DO_DRAIN_SECONDS: "5", CANARY_DO_WARM_SECONDS: "7" }, flagged);
    assert.equal(cli.doDrainSeconds, 3, "CLI flag overrides env");
    assert.equal(cli.doWarmSeconds, 4, "CLI flag overrides env");
  });

  it("runCanary drains before and warms after the split and promote switches", async () => {
    const config = readConfig(BASE_ENV, parseArgs([...fastArgs, "--do-drain-seconds=1", "--do-warm-seconds=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const logs: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, /canary: pre-split drain ok after \d+s \(\d+ attempts\)/);
    assert.match(joined, /canary: post-split warm ok after \d+s \(\d+ attempts\)/);
    assert.match(joined, /canary: pre-promote drain ok after \d+s \(\d+ attempts\)/);
    assert.match(joined, /canary: post-promote warm ok after \d+s \(\d+ attempts\)/);
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 2);
  });

  it("runCanary full deploy drains before and warms after the switch", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=1", "--probe-interval-seconds=1", "--traffic-interval-seconds=1", "--do-drain-seconds=1", "--do-warm-seconds=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const logs: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({}) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed" }),
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const joined = logs.join("\n");
    assert.match(joined, /canary: pre-full drain ok after \d+s \(\d+ attempts\)/);
    assert.match(joined, /canary: post-full warm ok after \d+s \(\d+ attempts\)/);
    const deploys = calls.filter((args) => args.includes("deploy") && !args.includes("versions"));
    assert.equal(deploys.length, 1);
  });
});

describe("ENG-1275: pending migrations and truthful rollbacks", () => {
  const PROD_CONFIG_JSON = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
  // The live code predates migration v6: same config as the target minus v6.
  const LIVE_CONFIG = { ...PROD_CONFIG_JSON, migrations: PROD_CONFIG_JSON.migrations.filter((entry: any) => entry.tag !== "v6") };
  const LIVE_SHA = "27b5f357e7ab890bc0fbaa88250d075261667b8b";

  it("pendingMigrations lists target migrations the live code does not already contain", () => {
    const v6 = { tag: "v6", new_sqlite_classes: ["FraudLevelObject"] };
    const v7 = { tag: "v7", new_sqlite_classes: ["NextObject"] };
    assert.deepEqual(pendingMigrations([], [v6]), [v6]);
    assert.deepEqual(pendingMigrations([v6], [v6]), []);
    assert.deepEqual(pendingMigrations([v6], [v6, v7]).map((m: any) => m.tag), ["v7"]);
    assert.deepEqual(pendingMigrations(null, null), []);
  });

  it("resolvePendingMigrations compares the target config with the live version's source config", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const versionDetails = {
      [OLD]: { id: OLD, annotations: { "workers/message": `canary ${LIVE_SHA} run=53098040909 attempt=1 2027-01-01T06:00:00.000Z`, "workers/triggered_by": "upload" } },
    };
    const fetchImpl = makeFetch({ versionDetails }) as unknown as typeof fetch;
    // Live code predates v6 while the target PROD_CONFIG adds it.
    const blocked = await resolvePendingMigrations({ config, currentVersionId: OLD, deps: { fetchImpl, gitShow: () => JSON.stringify(LIVE_CONFIG) } });
    assert.equal(blocked.known, true);
    assert.equal(blocked.blocked, true);
    assert.deepEqual(blocked.tags, ["v6"]);
    assert.equal(blocked.liveCodeSha, LIVE_SHA);

    const liveSame = await resolvePendingMigrations({ config, currentVersionId: OLD, deps: { fetchImpl, gitShow: () => readFileSync(PROD_CONFIG, "utf8") } });
    assert.equal(liveSame.known, true);
    assert.equal(liveSame.blocked, false);
    assert.deepEqual(liveSame.tags, []);
  });

  it("resolvePendingMigrations resolves a secret-change live version through the previous deployment", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const prev = "33333333-3333-4333-8333-333333333333";
    const versionDetails = {
      [OLD]: { id: OLD, annotations: { "workers/triggered_by": "secret" } },
      [prev]: { id: prev, annotations: { "workers/message": `canary ${LIVE_SHA} run=53098040909 attempt=1 2027-01-01T06:00:00.000Z`, "workers/triggered_by": "upload" } },
    };
    const cfDeployments = [
      { id: "dep-2", versions: [{ version_id: OLD, percentage: 100 }] },
      { id: "dep-1", versions: [{ version_id: prev, percentage: 100 }] },
    ];
    const result = await resolvePendingMigrations({
      config,
      currentVersionId: OLD,
      deps: { fetchImpl: makeFetch({ versionDetails, cfDeployments }) as unknown as typeof fetch, gitShow: () => JSON.stringify(LIVE_CONFIG) },
    });
    assert.equal(result.known, true);
    assert.equal(result.blocked, true);
    assert.equal(result.liveCodeSha, LIVE_SHA);
    assert.deepEqual(result.tags, ["v6"]);
  });

  it("resolvePendingMigrations returns unknown (never throws) when the live version or its config cannot be resolved", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`]));
    const noSha = await resolvePendingMigrations({
      config,
      currentVersionId: OLD,
      deps: { fetchImpl: makeFetch({ versionDetails: {} }) as unknown as typeof fetch, gitShow: () => null },
    });
    assert.equal(noSha.known, false);
    assert.equal(noSha.blocked, false);

    const noHistory = await resolvePendingMigrations({
      config,
      currentVersionId: OLD,
      deps: {
        fetchImpl: makeFetch({ versionDetails: { [OLD]: { annotations: { "workers/message": `canary ${LIVE_SHA}`, "workers/triggered_by": "upload" } } } }) as unknown as typeof fetch,
        gitShow: () => null,
      },
    });
    assert.equal(noHistory.known, false);
    assert.equal(noHistory.blocked, false);
    assert.match(String(noHistory.reason), /not in the local git history/);
  });

  it("runCanary forward-fix only: a smoke failure across a pending migration attempts no rollback and posts the real live version", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=1", "--probe-interval-seconds=1"]));
    const { exec, calls } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const fetchImpl = makeFetch({
      versionDetails: { [OLD]: { annotations: { "workers/message": `canary ${LIVE_SHA} run=53098040909 attempt=1 2027-01-01T06:00:00.000Z`, "workers/triggered_by": "upload" } } },
      onSlack: (text) => slack.push(text),
    }) as unknown as typeof fetch;
    const result = await runCanary(config, {
      exec,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: false, detail: "smoke exited 1" }),
      log: (line: string) => logs.push(line),
      gitShow: () => JSON.stringify(LIVE_CONFIG),
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "smoke");
    const rollbacks = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`));
    assert.equal(rollbacks.length, 0, "no rollback attempt across a pending migration");
    const joined = logs.join("\n");
    assert.match(joined, /FORWARD-FIX ONLY: the target adds migration\(s\) v6/);
    assert.match(joined, /NOT attempting rollback/);
    assert.match(joined, /live deployment read back: .*@100%/);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /FORWARD-FIX ONLY/);
    assert.match(slack[0]!, /v6/);
    assert.ok(slack[0]!.includes(`${NEW}@100%`));
    assert.equal(slack[0]!.includes("ROLLED BACK"), false);
  });

  it("runCanary rollback refused by Cloudflare: posts ROLLBACK FAILED with the version that is actually live", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--migrations-changed", "--full-gate-seconds=3", "--probe-interval-seconds=1"]));
    const { exec, calls } = makeExec({ rollbackFails: true });
    const clock = makeClock();
    const slack: string[] = [];
    const logs: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ plansStatus: (call: number) => (call >= 2 ? 503 : 200), onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => { throw new Error("smoke must not run after a failed gate"); },
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "gate");
    const rollbacks = calls.filter((args) => args.includes("versions") && args.includes("deploy") && args.includes(`${OLD}@100%`));
    assert.equal(rollbacks.length, 1, "rollback was attempted (migration detection unknown)");
    const joined = logs.join("\n");
    assert.match(joined, /ROLLBACK COMMAND FAILED/);
    assert.match(joined, /live deployment read back: .*@100%/);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /ROLLBACK FAILED \(prod\)/);
    assert.match(slack[0]!, new RegExp(`Live is \`${NEW}@100%\``));
    assert.match(slack[0]!, /forward fix required/);
    assert.equal(slack[0]!.includes("ROLLED BACK"), false);
  });

  it("runCanary promotes with a smoke provider WARNING in the post", async () => {
    const config = readConfig(BASE_ENV, parseArgs(fastArgs));
    const { exec } = makeExec();
    const clock = makeClock();
    const slack: string[] = [];
    const result = await runCanary(config, {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      sleep: clock.sleep,
      now: clock.now,
      runSmoke: () => ({ ok: true, detail: "smoke passed", warnings: ["models:plan:anthropic:z-ai/glm-5.3-flash: WARNING: z-ai/glm-5.3-flash route=anthropic status=200 latency=3451ms fell back to deepseek/deepseek-v4.1-flash-1214 (x-dl-fallback); provider-side fallback, not a deploy failure"] }),
      log: () => {},
      sha: "abc1234",
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /canary promoted \(prod\)/);
    assert.match(slack[0]!, /Smoke warnings: models:plan:anthropic:z-ai\/glm-5\.3-flash: WARNING: .*x-dl-fallback/);
  });

  it("runCleanup honours forwardFixOnly state: no rollback attempt, reports the real live version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = join(dir, "canary-state.json");
    writeFileSync(statePath, JSON.stringify({ currentVersionId: OLD, newVersionId: NEW, phase: "forward_fix_only", forwardFixOnly: true, migrationCheck: { tags: ["v6"] } }));
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const slack: string[] = [];
    const logs: string[] = [];
    const result = await runCleanup(readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, `--state-file=${statePath}`])), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false);
    assert.equal(slack.length, 0, "the canary already posted in the forward_fix_only phase");
    const joined = logs.join("\n");
    assert.match(joined, /FORWARD-FIX ONLY/);
    assert.match(joined, /NOT attempting a rollback/);
    assert.match(joined, new RegExp(`Live is ${NEW}@100%`));
  });

  it("runCleanup posts FORWARD-FIX ONLY when forwardFixOnly is set and the canary did not post it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = join(dir, "canary-state.json");
    writeFileSync(statePath, JSON.stringify({ currentVersionId: OLD, newVersionId: NEW, phase: "deployed", forwardFixOnly: true, migrationCheck: { tags: ["v6"], liveCodeSha: LIVE_SHA } }));
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const slack: string[] = [];
    const logs: string[] = [];
    const result = await runCleanup(readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, `--state-file=${statePath}`])), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal((result as { forwardFixOnly?: boolean }).forwardFixOnly, true);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false, "no rollback deploy");
    assert.equal(slack.length, 1);
    const text = slack[0]!;
    assert.ok(text.includes(ASH_MENTION));
    assert.match(text, /FORWARD-FIX ONLY/);
    assert.match(text, /v6/);
    assert.ok(text.includes(`Live is \`${NEW}@100%\``));
    assert.equal(text.includes("ROLLED BACK"), false);
  });

  it("runCleanup does not claim ROLLED BACK when the rollback command succeeds but the live version did not change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = join(dir, "canary-state.json");
    writeFileSync(statePath, JSON.stringify({ currentVersionId: OLD, newVersionId: NEW, phase: "deployed" }));
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] }, rollbackSucceedsSilently: true });
    const slack: string[] = [];
    const logs: string[] = [];
    const result = await runCleanup(readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, `--state-file=${statePath}`])), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.rolledBack, false);
    assert.equal(result.ok, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), true);
    assert.match(logs.join("\n"), /ROLLBACK NOT CONFIRMED: live reads back as .*@100%/);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /ROLLBACK FAILED/);
    assert.ok(slack[0]!.includes(`${NEW}@100%`));
  });

  it("runCleanup posts ROLLBACK FAILED with live unknown when the read-back after the rollback attempt fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cleanup-"));
    const statePath = join(dir, "canary-state.json");
    writeFileSync(statePath, JSON.stringify({ currentVersionId: OLD, newVersionId: NEW, phase: "deployed" }));
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] }, statusRawAfterDeploy: "not json" });
    const slack: string[] = [];
    const logs: string[] = [];
    const result = await runCleanup(readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, `--state-file=${statePath}`])), {
      exec,
      fetchImpl: makeFetch({ onSlack: (text) => slack.push(text) }) as unknown as typeof fetch,
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), true);
    assert.match(logs.join("\n"), /could not read the live deployment back/);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /ROLLBACK FAILED/);
    assert.match(slack[0]!, /Live is `unknown`/);
    assert.match(slack[0]!, /could not be read back/);
  });

  it("buildSlackText: forward-fix and rollback-failed wording states the real live version", () => {
    const forward = buildSlackText({
      outcome: "rolled_back",
      environment: "prod",
      mode: "full",
      gateSeconds: 300,
      currentVersionId: OLD,
      newVersionId: NEW,
      failures: [{ check: "smoke", detail: "smoke exited 1" }],
      summary: "The post-deploy smoke suite failed.",
      rollback: "npx wrangler versions deploy OLD@100%",
      rollbackOutcome: "forward_fix_only",
      liveSummary: `${NEW}@100%`,
      migrationTags: ["v6"],
      liveCodeSha: "27b5f357e7ab890bc0fbaa88250d075261667b8b",
      runUrl: "https://github.com/directionally-local/installer/actions/runs/1",
    });
    assert.match(forward, /FORWARD-FIX ONLY/);
    assert.match(forward, /v6/);
    assert.match(forward, new RegExp(`Live is \`${NEW}@100%\``));
    assert.match(forward, /Rollback command \(not run\)/);
    assert.equal(forward.includes("ROLLED BACK"), false);

    const failed = buildSlackText({
      outcome: "rolled_back",
      environment: "prod",
      mode: "full",
      gateSeconds: 300,
      currentVersionId: OLD,
      newVersionId: NEW,
      failures: [{ check: "smoke", detail: "smoke exited 1" }],
      rollbackOutcome: "failed",
      liveSummary: `${NEW}@100%`,
      liveReadOk: true,
    });
    assert.match(failed, /ROLLBACK FAILED \(prod\)/);
    assert.match(failed, new RegExp(`Live is \`${NEW}@100%\``));
    assert.match(failed, /forward fix required/);
    assert.equal(failed.includes("ROLLED BACK"), false);
  });
});
