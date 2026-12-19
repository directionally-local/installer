import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASH_MENTION,
  buildSlackText,
  deriveApiBase,
  deriveHealthBase,
  evaluateGate,
  isExceptionStatus,
  modelProbesFromPlans,
  parseArgs,
  parseDeploymentStatus,
  parseUploadedVersionId,
  parseVersionList,
  pickNewVersionId,
  readConfig,
  rollbackCommand,
  runCanary,
  runProbeRound,
  summarizeTraffic,
  versionOverrideHeader,
} from "../scripts/canary.mjs";
import { stagingConfig } from "../scripts/staging-config.mjs";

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
  PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.test/services/eng",
  WRANGLER: "wrangler@4.156.2",
};

const zero = { requests: 0, exceptions: 0, serverErrors: 0 };

describe("evaluateGate: pass/fail table", () => {
  it("passes a clean window with no probes failing and no traffic", () => {
    const decision = evaluateGate({ probes: [], newTraffic: zero, currentTraffic: zero });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.failures, []);
    assert.match(decision.notes.join(" "), /traffic: new 0 req/);
  });

  it("passes when both versions have adequate traffic and the new version is clean", () => {
    const decision = evaluateGate({
      probes: [{ name: "health", consecutiveFailures: 0 }, { name: "plans", consecutiveFailures: 0 }],
      newTraffic: { requests: 300, exceptions: 0, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 2, serverErrors: 3 },
    });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.failures, []);
  });

  it("passes when the new version's exception and 5xx rates are lower or equal", () => {
    const lower = evaluateGate({
      newTraffic: { requests: 300, exceptions: 1, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 5, serverErrors: 2 },
    });
    assert.equal(lower.ok, true, lower.failures.map((f) => f.detail).join("; "));
    const equal5xx = evaluateGate({
      newTraffic: { requests: 300, exceptions: 0, serverErrors: 5 },
      currentTraffic: { requests: 600, exceptions: 0, serverErrors: 10 },
    });
    assert.equal(equal5xx.ok, true, "equal 5xx rates are not higher");
  });

  it("passes when a probe failed once (only two in a row fail)", () => {
    const decision = evaluateGate({ probes: [{ name: "plans", consecutiveFailures: 1, lastDetail: "GET /v1/plans 500" }], newTraffic: zero, currentTraffic: zero });
    assert.equal(decision.ok, true);
  });

  it("fails when any forced probe failed twice in a row", () => {
    const decision = evaluateGate({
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
    const lowSample = evaluateGate({
      newTraffic: { requests: 40, exceptions: 1, serverErrors: 0 },
      currentTraffic: { requests: 50, exceptions: 0, serverErrors: 0 },
    });
    assert.equal(lowSample.ok, false);
    assert.equal(lowSample.failures.some((f) => f.check === "exceptions"), true);
    assert.match(lowSample.notes.join(" "), /rate comparison skipped until both versions have >= 200 requests/);

    const adequate = evaluateGate({
      newTraffic: { requests: 300, exceptions: 1, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 0, serverErrors: 0 },
    });
    assert.equal(adequate.ok, false);
    assert.equal(adequate.failures.some((f) => f.check === "exceptions"), true);
  });

  it("fails on a higher exception rate once both versions have >= 200 requests", () => {
    const decision = evaluateGate({
      newTraffic: { requests: 300, exceptions: 5, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 5, serverErrors: 0 },
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.failures.some((f) => f.check === "exception-rate"), true);
    assert.equal(decision.failures.some((f) => f.check === "exceptions"), false, "current has exceptions too, so only the rate rule applies");
  });

  it("fails on a higher 5xx rate once both versions have >= 200 requests", () => {
    const decision = evaluateGate({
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
    const decision = evaluateGate({
      newTraffic: { requests: 10, exceptions: 3, serverErrors: 5 },
      currentTraffic: { requests: 50, exceptions: 1, serverErrors: 0 },
    });
    assert.equal(decision.ok, true, decision.failures.map((f) => f.detail).join("; "));
    assert.match(decision.notes.join(" "), /new 10 req, 3 exceptions, 5 5xx; current 50 req, 1 exceptions, 0 5xx/);
    assert.match(decision.notes.join(" "), /rate comparison skipped/);
  });

  it("compares rates at exactly 200 requests, not at 199", () => {
    const at199 = evaluateGate({
      newTraffic: { requests: 199, exceptions: 2, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 1, serverErrors: 0 },
    });
    assert.equal(at199.ok, true, "199 requests on the new version is still a low sample");
    const at200 = evaluateGate({
      newTraffic: { requests: 200, exceptions: 2, serverErrors: 0 },
      currentTraffic: { requests: 400, exceptions: 1, serverErrors: 0 },
    });
    assert.equal(at200.ok, false);
    assert.equal(at200.failures.some((f) => f.check === "exception-rate"), true);
  });

  it("skips the traffic comparison entirely for a full deploy (migrations changed)", () => {
    const decision = evaluateGate({
      probes: [{ name: "plans", consecutiveFailures: 0 }],
      newTraffic: { requests: 300, exceptions: 10, serverErrors: 50 },
      currentTraffic: zero,
      compareTraffic: false,
    });
    assert.equal(decision.ok, true);
    assert.match(decision.notes.join(" "), /traffic comparison skipped \(no split: full deploy\)/);
  });

  it("reports several failures at once (probe + exception rule)", () => {
    const decision = evaluateGate({
      probes: [{ name: "anthropic", consecutiveFailures: 2, lastDetail: "POST /anthropic/v1/messages 500" }],
      newTraffic: { requests: 250, exceptions: 2, serverErrors: 0 },
      currentTraffic: { requests: 300, exceptions: 0, serverErrors: 0 },
    });
    assert.equal(decision.ok, false);
    assert.deepEqual(decision.failures.map((f) => f.check).sort(), ["exception-rate", "exceptions", "probe:anthropic"]);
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
    assert.equal(staging.healthBase, "https://api-staging.dl.new", "no /health route yet: falls back to the API base");
  });

  it("derives the /health base from the routes: the custom domain on prod, a /health route on staging", () => {
    const prod = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));
    assert.equal(deriveHealthBase(prod), "https://free.directionallylocal.com", "api.dl.new does not route /health");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "api-staging.dl.new/v1/*", zone_name: "dl.new" }, { pattern: "api-staging.dl.new/health", zone_name: "dl.new" }] }), "https://api-staging.dl.new");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "admin.directionallylocal.com", custom_domain: true }, { pattern: "free.directionallylocal.com", custom_domain: true }] }), "https://free.directionallylocal.com");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "only.example.com", custom_domain: true }] }), "https://only.example.com");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "worker.example.com/*", zone_name: "example.com" }] }), "https://worker.example.com");
    assert.equal(deriveHealthBase({ routes: [{ pattern: "api.dl.new/v1/*", zone_name: "dl.new" }] }), undefined);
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
    assert.equal(config.migrationsChanged, false);
    assert.equal(config.claudeKey, BASE_ENV.SMOKE_API_KEY, "the Anthropic probe defaults to SMOKE_API_KEY");

    const flagged = parseArgs(["--config=a.json", "--migrations-changed=true", "--gate-seconds=5", "--no-slack", "--skip-smoke"]);
    assert.equal(flagged.config, "a.json");
    assert.equal(flagged.migrationsChanged, true);
    assert.equal(flagged.gateSeconds, "5");
    assert.equal(flagged.noSlack, true);
    assert.equal(flagged.skipSmoke, true);
    assert.equal(parseArgs(["--migrations-changed"]).migrationsChanged, true);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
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
});

function probeConfig(overrides: Record<string, string> = {}) {
  return readConfig({ ...BASE_ENV, ...overrides }, parseArgs([`--config=${PROD_CONFIG}`]));
}

function plansBody() {
  return {
    plans: [
      { id: "lite", models: [{ model: "deepseek/deepseek-v4.1-flash-1214" }] },
      { id: "plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214" }, { model: "moonshotai/kimi-k3.1-pro" }] },
    ],
    fastPlans: [{ id: "fast60", models: [{ model: "deepseek/deepseek-v4.1-flash-ultrafast" }] }],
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
    ]);
    assert.equal(modelList.length, 3);
    assert.equal(seen[0]!.url, "https://free.directionallylocal.com/health", "/health is probed on the custom domain that routes it to the Worker");
    assert.match(results.find((r) => r.name === "health")!.detail, /^GET \/health 200/);
    for (const request of seen) {
      assert.equal(request.headers["Cloudflare-Workers-Version-Overrides"], `directionallylocal-free="${NEW}"`, `${request.url} carries the version override`);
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

describe("runCanary (fake wrangler, fetch and clock)", () => {
  function makeExec(options: { status?: unknown; uploadOutput?: string; listOutput?: unknown; deployFails?: boolean } = {}) {
    const calls: string[][] = [];
    const status = options.status ?? { versions: [{ version_id: OLD, percentage: 100 }] };
    const uploadOutput = options.uploadOutput ?? `Uploaded directionallylocal-free (1 sec)\nWorker Version ID: ${NEW}\n`;
    const listOutput = options.listOutput ?? [{ id: NEW, metadata: { created_on: "2026-12-19T06:00:02Z" } }, { id: OLD, metadata: { created_on: "2026-12-18T10:00:00Z" } }];
    const exec = async (args: string[]) => {
      calls.push(args);
      if (args.includes("deployments") && args.includes("status")) return { code: 0, stdout: JSON.stringify(status), stderr: "" };
      if (args.includes("versions") && args.includes("upload")) return { code: 0, stdout: uploadOutput, stderr: "" };
      if (args.includes("versions") && args.includes("list")) return { code: 0, stdout: JSON.stringify(listOutput), stderr: "" };
      if (args.includes("versions") && args.includes("deploy")) {
        if (options.deployFails) return { code: 1, stdout: "", stderr: "deploy exploded" };
        return { code: 0, stdout: "deployed", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    return { exec, calls };
  }

  function makeFetch(options: { plansStatus?: number; chatStatus?: number; trafficRows?: unknown[]; onSlack?: (text: string) => void; onGraphql?: () => void } = {}) {
    const trafficRows = options.trafficRows ?? [
      { dimensions: { scriptVersion: NEW, status: "success", httpResponseStatus: 200 }, sum: { requests: 100, errors: 0 } },
      { dimensions: { scriptVersion: OLD, status: "success", httpResponseStatus: 200 }, sum: { requests: 500, errors: 0 } },
    ];
    return async (url: string | URL, init: any = {}) => {
      const href = String(url);
      if (href.startsWith("https://hooks.slack.test/")) {
        options.onSlack?.(JSON.parse(init.body).text);
        return new Response("ok", { status: 200 });
      }
      if (href === "https://free.directionallylocal.com/health") return new Response(JSON.stringify({ ok: true, service: "free", version: "0.1.0" }), { status: 200 });
      if (href === "https://api.dl.new/v1/plans") {
        const status = options.plansStatus ?? 200;
        return status === 200 ? new Response(JSON.stringify(plansBody()), { status }) : new Response("exploded", { status });
      }
      if (href === "https://api.dl.new/v1/chat/completions") {
        const status = options.chatStatus ?? 200;
        return status === 200 ? new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status }) : new Response("bad", { status });
      }
      if (href === "https://api.dl.new/anthropic/v1/messages") return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }] }), { status: 200 });
      if (href === "https://api.cloudflare.com/client/v4/graphql") {
        options.onGraphql?.();
        return new Response(JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: trafficRows }] } }, errors: null }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    };
  }

  function makeClock() {
    let t = 1_700_000_000_000;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  }

  const fastArgs = [`--config=${PROD_CONFIG}`, "--gate-seconds=2", "--probe-interval-seconds=1", "--traffic-interval-seconds=1", "--min-requests=1"];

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
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 1, "a full deploy needs no promote step");
    assert.ok(deploys[0]!.includes(`${NEW}@100%`));
    assert.equal(deploys[0]!.some((arg) => arg.includes("@5%")), false);
    assert.equal(graphqlCalls, 0, "no traffic comparison without a split");
    assert.equal(result.gate!.probeRounds, 3, "probes at 0s, 1s, 2s for the 3s gate");
    assert.equal(smokeCalls, 1);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /full deploy/);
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

  it("a Worker with no current deployment takes the full-deploy path", async () => {
    const config = readConfig(BASE_ENV, parseArgs([`--config=${PROD_CONFIG}`, "--full-gate-seconds=1", "--probe-interval-seconds=1"]));
    const noDeploy = async (args: string[]) => {
      if (args.includes("deployments") && args.includes("status")) return { code: 1, stdout: "", stderr: "no deployments" };
      if (args.includes("versions") && args.includes("upload")) return { code: 0, stdout: `Worker Version ID: ${NEW}`, stderr: "" };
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
    const deploys = calls.filter((args) => args.includes("versions") && args.includes("deploy"));
    assert.equal(deploys.length, 1);
    assert.ok(deploys[0]!.includes(`${NEW}@100%`));
  });
});
