import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEEPSEEK,
  ULTRAFAST,
  EXPECTED_FAST_PLANS,
  EXPECTED_PLANS,
  PROD_HOSTS,
  REQUIRED_PROBE_TARGETS,
  hostOf,
  isProdHost,
  parseArgs,
  planCatalogErrors,
  planModelIds,
  probeFreshnessErrors,
  readConfig,
  runSmoke,
  stagingGuardErrors,
  waitForFreshProbes,
} from "../scripts/smoke.mjs";

/**
 * ENG-405: the smoke suite script's pure checks and its run against a fake dl.new. Each fake
 * endpoint asserts what the script asked for (auth headers, no writes on prod) and returns the
 * real shape from services/free.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 12, 30, 0);

function validCatalog() {
  const plan = (p: (typeof EXPECTED_PLANS)[number]) => ({
    id: p.id,
    name: p.name,
    priceUsd: p.priceUsd,
    budget: { realUnits: p.budgetRealUnits, countedUnits: Math.round(p.budgetRealUnits * 0.0641), rates: { ...p.rates } },
    models: Object.entries(p.models).map(([model, realTokensPerWeek]) => ({ model, realTokensPerWeek, countedTokensPerWeek: Math.round(realTokensPerWeek * 0.0641) })),
    promoPriceUsd: null,
  });
  const fast = (p: (typeof EXPECTED_FAST_PLANS)[number]) => ({
    id: p.id,
    name: p.name,
    budget: { realUnits: p.budgetRealUnits, countedUnits: Math.round(p.budgetRealUnits * 0.0641), rates: { deepseek: 1 } },
    models: Object.entries(p.models).map(([model, realTokensPerWeek]) => ({ model, realTokensPerWeek })),
  });
  return {
    plans: EXPECTED_PLANS.map(plan),
    fastPlans: EXPECTED_FAST_PLANS.map(fast),
    mix: { cached: 0.955, fresh: 0.038, output: 0.007, label: "95.5% caching applied", cachedTokenWeight: 0.02, countedFactor: 0.0641 },
    resets: "Mon 00:00 UTC",
  };
}

function validProbes(now: number) {
  const day = Math.floor(now / DAY_MS);
  const hour = Math.floor((now % DAY_MS) / HOUR_MS);
  return {
    now,
    fromDay: day - 1,
    toDay: day,
    targets: REQUIRED_PROBE_TARGETS.map((id) => ({ id, name: id, probes: 1, ok: 1 })),
    days: [{ day, hours: Object.fromEntries(REQUIRED_PROBE_TARGETS.map((id) => [id, [{ hour, probes: 1, ok: 1 }]])) }],
  };
}

const SIGNIN_HTML = "<!doctype html><title>Sign in · dl.new</title><button>GitHub</button><button>Google</button>";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** A fake dl.new whose endpoints pass the smoke suite, recording each request. */
function fakeSite(overrides: { failModel?: string; fallbackModel?: string; fastPlan?: string; configStatus?: number; failPlanModel?: string; fallbackPlanModel?: string } = {}) {
  const calls: Recorded[] = [];
  const fetchImpl = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: url.pathname + url.search, method: init.method ?? "GET", headers, body });
    const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });
    if (url.pathname === "/health") return json({ ok: true, mode: "live", build: "abc123" }, 200, { "cache-control": "no-store" });
    if (url.pathname === "/v1/plans") return json(validCatalog());
    if (url.pathname === "/signin") return new Response(SIGNIN_HTML, { status: 200, headers: { "content-type": "text/html" } });
    if (url.pathname === "/v1/health/uptime") {
      if (headers.authorization !== "Bearer status-key-123") return json({ error: { code: "unauthorized", message: "bad key" } }, 401);
      return json(validProbes(NOW), 200, { "cache-control": "no-store" });
    }
    if (url.pathname === "/v1/me") return json({ plan: "pro" });
    if (url.pathname === "/v1/usage") return json({ plan: overrides.fastPlan ?? "fast60" });
    if (url.pathname === "/v1/chat/completions") {
      const model = body?.model;
      if (model === overrides.failModel) return json({ error: { code: "upstream_unavailable", message: "model down" } }, 503);
      if (model === overrides.failPlanModel && body?.max_tokens === 1) return json({ error: { code: "upstream_unavailable", message: "model down" } }, 503);
      if (model === overrides.fallbackPlanModel && body?.max_tokens === 1) return json({ choices: [{ message: { content: "" } }] }, 200, { "x-dl-fallback": DEEPSEEK });
      return json({ choices: [{ message: { content: "ok" } }] }, 200, model === overrides.fallbackModel ? { "x-dl-fallback": DEEPSEEK } : {});
    }
    if (url.pathname === "/admin/session") {
      if (body?.refresh_token !== "refresh-token-123") return json({ error: { code: "invalid_grant", message: "bad refresh" } }, 401);
      return json({ access_token: "admin-jwt-123", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/v1/admin/config") {
      if (headers.authorization !== "Bearer admin-jwt-123" && headers.authorization !== "Bearer direct-admin-456") return json({ error: { code: "invalid_token", message: "Admins only: sign in at /admin." } }, 401);
      return json({ effective: { freePlan: "on", planTokens: {} }, paused: false, overrides: [], ownerAlerts: { emailBinding: true } }, overrides.configStatus ?? 200);
    }
    if (url.pathname === "/web/checkout/plan") {
      return json({ url: `https://checkout.stripe.com/c/pay/${String(body?.plan)}`, sessionId: "cs_test_abc123", trial: false, seats: 1 });
    }
    return json({ error: { code: "not_found", message: url.pathname } }, 404);
  };
  const cfg = readConfig(
    {
      SMOKE_API_BASE: "https://api.smoke.test",
      SMOKE_SITE_URL: "https://smoke.test",
      SMOKE_API_KEY: "sk_secret_key_123",
      SMOKE_FAST_API_KEY: "sk_fast_secret_456",
      SMOKE_ADMIN_REFRESH_TOKEN: "refresh-token-123",
      SMOKE_STATUS_READ_KEY: "status-key-123",
    },
    parseArgs([]),
  );
  return { calls, fetchImpl, cfg };
}

describe("planCatalogErrors: /v1/plans against the decisions log", () => {
  it("accepts the decisions-log catalogue", () => {
    assert.deepEqual(planCatalogErrors(validCatalog()), []);
  });

  it("catches a changed price, allowance, rate, missing model, retired Fast plan and mix label", () => {
    const wrongPrice = validCatalog();
    wrongPrice.plans[1]!.priceUsd = 8;
    assert.match(planCatalogErrors(wrongPrice).join("\n"), /plan starter: priceUsd is 8, expected 7/);

    const wrongTokens = validCatalog();
    wrongTokens.plans[2]!.models.find((m) => m.model === "tencent/hy4-flash")!.realTokensPerWeek = 400_000_000;
    assert.match(planCatalogErrors(wrongTokens).join("\n"), /plan plus: tencent\/hy4-flash is 400000000 real tokens\/week, expected 450000000/);

    const missingKimi = validCatalog();
    missingKimi.plans[3]!.models = missingKimi.plans[3]!.models.filter((m) => m.model !== "moonshotai/kimi-k3.1-pro");
    assert.match(planCatalogErrors(missingKimi).join("\n"), /plan max: missing model moonshotai\/kimi-k3.1-pro/);

    const wrongRate = validCatalog();
    wrongRate.plans[1]!.budget.rates.glm = 3;
    assert.match(planCatalogErrors(wrongRate).join("\n"), /plan starter: rate glm is 3, expected 3\.33/);

    const fast20 = validCatalog() as any;
    fast20.fastPlans.unshift({ id: "fast20", name: "Fast $20", budget: { realUnits: 40_000_000, rates: { deepseek: 1 } }, models: [{ model: DEEPSEEK, realTokensPerWeek: 40_000_000 }] });
    assert.match(planCatalogErrors(fast20).join("\n"), /fastPlans is fast20,fast60,fast129,fast500/);

    const standardOnFast = validCatalog();
    standardOnFast.fastPlans[0]!.models = [{ model: DEEPSEEK, realTokensPerWeek: 120_000_000 }];
    const standardOnFastErrors = planCatalogErrors(standardOnFast).join("\n");
    assert.match(standardOnFastErrors, /fast plan fast60: missing model deepseek\/deepseek-v4\.1-flash-ultrafast/);
    assert.match(standardOnFastErrors, /fast plan fast60: unexpected model deepseek\/deepseek-v4\.1-flash-1214/);

    const oldLabel = validCatalog();
    oldLabel.mix.label = "(95.5% caching applied)";
    assert.match(planCatalogErrors(oldLabel).join("\n"), /mix\.label/);
  });
});

describe("probeFreshnessErrors: uptime probes fresh for every target", () => {
  it("accepts a probe in the current hour for every target", () => {
    assert.deepEqual(probeFreshnessErrors(validProbes(NOW), NOW), []);
  });

  it("accepts a probe from the previous hour at the hour boundary", () => {
    const probes = validProbes(NOW);
    for (const id of REQUIRED_PROBE_TARGETS) probes.days[0]!.hours[id] = [{ hour: Math.floor((NOW % DAY_MS) / HOUR_MS) - 1, probes: 1, ok: 1 }];
    assert.deepEqual(probeFreshnessErrors(probes, NOW), []);
  });

  it("rejects stale probes, a probe slot with no ok answer, and a missing target", () => {
    const stale = validProbes(NOW);
    for (const id of REQUIRED_PROBE_TARGETS) stale.days[0]!.hours[id] = [{ hour: Math.floor((NOW % DAY_MS) / HOUR_MS) - 2, probes: 1, ok: 1 }];
    assert.match(probeFreshnessErrors(stale, NOW).join("\n"), /latest probe is 2h old \(max 1h\)/);

    const failing = validProbes(NOW);
    failing.days[0]!.hours.kimi = [{ hour: Math.floor((NOW % DAY_MS) / HOUR_MS), probes: 3, ok: 0 }];
    assert.match(probeFreshnessErrors(failing, NOW).join("\n"), /target kimi: latest probe slot has 0 ok of 3/);

    const missing = validProbes(NOW);
    missing.targets = missing.targets.filter((t) => t.id !== "hy4");
    assert.match(probeFreshnessErrors(missing, NOW).join("\n"), /target hy4: no probes recorded/);
  });
});

describe("runSmoke: full suite against a fake dl.new", () => {
  it("passes every check on prod (read-only: no checkout call) and never echoes credentials", async () => {
    const { calls, fetchImpl, cfg } = fakeSite();
    const result = await runSmoke(cfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(result.checks.length, 15, "10 checks + one 1-token probe per model id in /v1/plans (5)");
    assert.deepEqual(result.skipped.map((s) => s.name), ["checkout-test-mode"]);
    assert.equal(calls.some((c) => c.url.startsWith("/web/checkout/plan")), false, "no Checkout Session on prod");
    const chatCalls = calls.filter((c) => c.url === "/v1/chat/completions");
    const fullCalls = chatCalls.filter((c) => c.body?.max_tokens === 256);
    const oneTokenCalls = chatCalls.filter((c) => c.body?.max_tokens === 1);
    const fullModels = fullCalls.map((c) => c.body?.model);
    assert.equal(fullModels.filter((m) => m === ULTRAFAST).length, 1, "models:fast must call ULTRAFAST");
    assert.equal(fullModels.filter((m) => m === DEEPSEEK).length, 1, "models:deepseek must call DEEPSEEK");
    assert.equal(fullCalls.length, 5, "ENG-766: reasoning models need room before content");
    // Every model id /v1/plans lists gets a 1-token request (ENG-802), Fast ids with the Fast key.
    assert.deepEqual(oneTokenCalls.map((c) => c.body?.model).sort(), [DEEPSEEK, ULTRAFAST, "moonshotai/kimi-k3.1-pro", "tencent/hy4-flash", "z-ai/glm-5.3-flash"].sort());
    for (const call of oneTokenCalls) {
      const expectedKey = call.body?.model === ULTRAFAST ? "Bearer sk_fast_secret_456" : "Bearer sk_secret_key_123";
      assert.equal(call.headers.authorization, expectedKey, call.body?.model);
    }
    assert.equal(result.checks.find((c) => c.name === `models:plan:${DEEPSEEK}`)?.ok, true);
    assert.equal(result.checks.find((c) => c.name === `models:plan:${ULTRAFAST}`)?.ok, true);
    assert.equal(calls.some((c) => c.url === "/v1/admin/config" && c.headers.authorization === "Bearer admin-jwt-123"), true);
    for (const secret of ["sk_secret_key_123", "sk_fast_secret_456", "refresh-token-123", "status-key-123", "admin-jwt-123"]) {
      assert.equal(JSON.stringify(result).includes(secret), false, secret);
    }
  });

  it("checks the actual Fast tier from usage, not the coarse free/pro me response", async () => {
    const site = fakeSite();
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.checks.find((c) => c.name === "models:fast")?.ok, true);
    assert.ok(site.calls.some((call) => call.url === "/v1/usage"));
    assert.equal(site.calls.some((call) => call.url === "/v1/me"), false);
  });

  it("fails a model that is down, falls back, or when the Fast key is not on a Fast plan", async () => {
    const downSite = fakeSite({ failModel: "tencent/hy4-flash" });
    const down = await runSmoke(downSite.cfg, { fetchImpl: downSite.fetchImpl, now: NOW });
    assert.equal(down.ok, false);
    assert.match(down.checks.find((c) => c.name === "models:hy4")!.detail, /503/);

    const site = fakeSite({ fallbackModel: "z-ai/glm-5.3-flash" });
    const fellBack = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(fellBack.ok, false);
    assert.match(fellBack.checks.find((c) => c.name === "models:glm")!.detail, /fell back to deepseek/);

    const notFast = fakeSite({ fastPlan: "plus" });
    const wrongPlan = await runSmoke(notFast.cfg, { fetchImpl: notFast.fetchImpl, now: NOW });
    assert.equal(wrongPlan.ok, false);
    assert.match(wrongPlan.checks.find((c) => c.name === "models:fast")!.detail, /expected a Fast plan/);
  });

  it("fails the 1-token probe of a plan model id that is dead or falls back (ENG-802)", async () => {
    const dead = fakeSite({ failPlanModel: DEEPSEEK });
    const deadResult = await runSmoke(dead.cfg, { fetchImpl: dead.fetchImpl, now: NOW });
    assert.equal(deadResult.ok, false);
    const check = deadResult.checks.find((c) => c.name === `models:plan:${DEEPSEEK}`)!;
    assert.equal(check.ok, false);
    assert.match(check.detail, /503/);
    assert.equal(deadResult.checks.find((c) => c.name === "models:deepseek")?.ok, true, "the 256-token check still passed; the 1-token probe caught it");

    const fellBack = fakeSite({ fallbackPlanModel: ULTRAFAST });
    const fallbackResult = await runSmoke(fellBack.cfg, { fetchImpl: fellBack.fetchImpl, now: NOW });
    assert.equal(fallbackResult.ok, false);
    assert.match(fallbackResult.checks.find((c) => c.name === `models:plan:${ULTRAFAST}`)!.detail, /fell back to deepseek/);

    // A renamed id listed in /v1/plans gets probed too, whatever it is.
    const renamed = fakeSite();
    const renamedFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/plans") {
        const body = validCatalog();
        const renamedEntry = structuredClone(body);
        renamedEntry.plans[0]!.models = renamedEntry.plans[0]!.models.map((m: any) => ({ ...m, model: "deepseek/deepseek-v4.1-flash-9999" }));
        return new Response(JSON.stringify(renamedEntry), { status: 200, headers: { "content-type": "application/json" } });
      }
      return renamed.fetchImpl(input, init);
    };
    const renamedResult = await runSmoke(renamed.cfg, { fetchImpl: renamedFetch, now: NOW });
    assert.equal(renamedResult.ok, false, "a renamed id fails the plans check");
    assert.equal(renamedResult.checks.some((c) => c.name === "models:plan:deepseek/deepseek-v4.1-flash-9999" && c.ok), true, "the renamed id is probed and answers in the fake");
  });

  it("fails admin config when the refresh token is rejected or the config does not read", async () => {
    const site = fakeSite();
    const bad = { ...site.cfg, adminRefreshToken: "wrong-token" };
    const result = await runSmoke(bad, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.match(result.checks.find((c) => c.name === "admin-config")!.detail, /POST \/admin\/session 401/);

    const direct = { ...site.cfg, adminRefreshToken: "", adminToken: "direct-admin-456" };
    const directResult = await runSmoke(direct, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(directResult.checks.find((c) => c.name === "admin-config")!.ok, true);
  });

  it("fails site-health when /health is cached or the build is dev / not the expected sha", async () => {
    const cachedFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true, mode: "live", build: "abc123" }), { status: 200, headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } });
      return fakeSite().fetchImpl(input, init);
    };
    const result = await runSmoke(fakeSite().cfg, { fetchImpl: cachedFetch, now: NOW });
    assert.match(result.checks.find((c) => c.name === "site-health")!.detail, /expected no-store/);

    const devFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true, mode: "live", build: "dev" }), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      return fakeSite().fetchImpl(input, init);
    };
    const dev = await runSmoke(fakeSite().cfg, { fetchImpl: devFetch, now: NOW });
    assert.match(dev.checks.find((c) => c.name === "site-health")!.detail, /build is dev/);

    const expected = await runSmoke({ ...fakeSite().cfg, expectBuild: "other-sha" }, { fetchImpl: fakeSite().fetchImpl, now: NOW });
    assert.match(expected.checks.find((c) => c.name === "site-health")!.detail, /expected other-sha/);
  });
});

describe("runSmoke: staging-only Checkout Session check", () => {
  it("creates a test-mode Checkout Session only with --staging", async () => {
    const { calls, fetchImpl, cfg } = fakeSite();
    const result = await runSmoke({ ...cfg, staging: true }, { fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    const checkout = calls.find((c) => c.url === "/web/checkout/plan");
    assert.ok(checkout, "checkout session was not requested");
    assert.equal(checkout!.method, "POST");
    assert.equal(checkout!.body.plan, "lite");
    assert.equal(checkout!.headers.origin, "https://smoke.test");
    assert.match(result.checks.find((c) => c.name === "checkout-test-mode")!.detail, /cs_test_abc123/);
  });

  it("refuses to run staging mode against a prod API or site host, before any request", async () => {
    // The default --staging run: no --api-base/--site-url means the prod defaults.
    const defaults = readConfig({}, parseArgs(["--staging"]));
    assert.equal(defaults.apiBase, "https://api.dl.new");
    assert.equal(defaults.siteUrl, "https://dl.new");
    let requests = 0;
    const countingFetch = async (input: any, init: any = {}) => {
      requests++;
      return fakeSite().fetchImpl(input, init);
    };
    const refused = await runSmoke(defaults, { fetchImpl: countingFetch, now: NOW });
    assert.equal(refused.ok, false);
    assert.equal(requests, 0, "no request may leave when staging mode is refused");
    assert.deepEqual(refused.checks.map((c) => c.name), ["staging-guard"]);
    assert.match(refused.checks[0]!.detail, /prod API host api\.dl\.new/);
    assert.match(refused.checks[0]!.detail, /prod site host dl\.new/);

    // Only the API prod host is enough to refuse.
    const apiOnly = { ...defaults, apiBase: "https://api.dl.new", siteUrl: "https://staging.dl.new" };
    assert.match(stagingGuardErrors(apiOnly).join("; "), /prod API host api\.dl\.new/);
    assert.equal(stagingGuardErrors(apiOnly).some((e) => e.includes("site host")), false);
    requests = 0;
    const refusedApi = await runSmoke(apiOnly, { fetchImpl: countingFetch, now: NOW });
    assert.equal(refusedApi.ok, false);
    assert.equal(requests, 0);

    // Only the site prod host is enough to refuse.
    const siteOnly = { ...defaults, apiBase: "https://api-staging.dl.new", siteUrl: "https://dl.new" };
    assert.match(stagingGuardErrors(siteOnly).join("; "), /prod site host dl\.new/);
    requests = 0;
    const refusedSite = await runSmoke(siteOnly, { fetchImpl: countingFetch, now: NOW });
    assert.equal(refusedSite.ok, false);
    assert.equal(requests, 0);

    // Both staging hosts pass the guard.
    assert.deepEqual(stagingGuardErrors({ ...defaults, apiBase: "https://api-staging.dl.new", siteUrl: "https://staging.dl.new" }), []);
    // SMOKE_STAGING=1 with prod defaults is refused too.
    const envStaging = readConfig({ SMOKE_STAGING: "1" }, parseArgs([]));
    assert.equal(envStaging.staging, true);
    assert.match(stagingGuardErrors(envStaging).join("; "), /prod API host/);
  });

  it("isProdHost matches prod hosts only, not staging subdomains", () => {
    assert.deepEqual(PROD_HOSTS.includes("api.dl.new") && PROD_HOSTS.includes("dl.new"), true);
    for (const url of ["https://api.dl.new/v1", "https://dl.new", "https://www.dl.new/health", "https://free.directionallylocal.com", "https://DL.NEW.", "https://directionallylocal.com"]) {
      assert.equal(isProdHost(url), true, url);
    }
    for (const url of ["https://api-staging.dl.new", "https://staging.dl.new", "https://smoke.test", "https://api.dl.new.evil.example", "not a url"]) {
      assert.equal(isProdHost(url), false, url);
    }
    assert.equal(hostOf("https://api-staging.dl.new/x"), "api-staging.dl.new");
  });

  it("fails the checkout check when Stripe answers with a live session", async () => {
    const liveFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/web/checkout/plan") return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/x", sessionId: "cs_live_xyz" }), { status: 200, headers: { "content-type": "application/json" } });
      return fakeSite().fetchImpl(input, init);
    };
    const result = await runSmoke({ ...fakeSite().cfg, staging: true }, { fetchImpl: liveFetch, now: NOW });
    assert.equal(result.ok, false);
    assert.match(result.checks.find((c) => c.name === "checkout-test-mode")!.detail, /not test mode/);
  });

  it("skips the checkout check with a loud WARNING while the staging Worker has no Stripe secrets (ENG-802)", async () => {
    const noStripeFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/web/checkout/plan") {
        return new Response(JSON.stringify({ error: { code: "billing_unavailable", message: "Paying isn't open yet. Try again soon." } }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return fakeSite().fetchImpl(input, init);
    };
    const result = await runSmoke({ ...fakeSite().cfg, staging: true }, { fetchImpl: noStripeFetch, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(result.checks.some((c) => c.name === "checkout-test-mode"), false, "no placeholder PASS left in checks");
    const skip = result.skipped.find((s) => s.name === "checkout-test-mode")!;
    assert.match(skip.detail, /^WARNING: .*no test-mode Stripe secrets \(billing_unavailable\)/);

    // Once the staging Stripe secret is set (SMOKE_STRIPE_TEST_KEY present), billing_unavailable
    // is a real failure, not a skip (same rule as SMOKE_FAST_API_KEY).
    const stripeOn = { ...fakeSite().cfg, staging: true, stripeTestKey: "sk_test_present" };
    const hard = await runSmoke(stripeOn, { fetchImpl: noStripeFetch, now: NOW });
    assert.equal(hard.ok, false);
    assert.match(hard.checks.find((c) => c.name === "checkout-test-mode")!.detail, /503 billing_unavailable|503 Paying isn't open yet/);
    assert.equal(hard.skipped.some((s) => s.name === "checkout-test-mode"), false);

    // Any other refusal (not the missing-secrets code) still fails the check.
    const otherError = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/web/checkout/plan") {
        return new Response(JSON.stringify({ error: { code: "upstream_unavailable", message: "Stripe down" } }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return fakeSite().fetchImpl(input, init);
    };
    const failed = await runSmoke({ ...fakeSite().cfg, staging: true }, { fetchImpl: otherError, now: NOW });
    assert.equal(failed.ok, false);
    assert.match(failed.checks.find((c) => c.name === "checkout-test-mode")!.detail, /503 Stripe down/);
  });
});

describe("readConfig and CLI args", () => {
  it("reads credentials from *_FILE paths and keeps defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "dl-smoke-test-"));
    try {
      const keyFile = join(dir, "key");
      writeFileSync(keyFile, "file-key-value\n");
      const cfg = readConfig({ SMOKE_API_KEY_FILE: keyFile }, parseArgs([]));
      assert.equal(cfg.apiKey, "file-key-value");
      assert.equal(cfg.apiBase, "https://api.dl.new");
      assert.equal(cfg.siteUrl, "https://dl.new");
      assert.equal(cfg.staging, false);
      assert.equal(cfg.probeMaxAgeHours, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses --staging, --json, --api-base, --site-url and rejects unknown flags", () => {
    assert.deepEqual(parseArgs(["--staging", "--json", "--api-base=https://api-staging.dl.new", "--site-url=https://staging.dl.new"]), {
      staging: true,
      json: true,
      help: false,
      apiBase: "https://api-staging.dl.new",
      siteUrl: "https://staging.dl.new",
      waitProbes: 0,
    });
    assert.equal(parseArgs(["--wait-probes=420"]).waitProbes, 420);
    assert.equal(readConfig({}, parseArgs(["--wait-probes=420"])).waitProbesSeconds, 420);
    assert.throws(() => parseArgs(["--wait-probes=soon"]), /--wait-probes/);
    assert.throws(() => parseArgs(["--wait-probes=-1"]), /--wait-probes/);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  });
});

describe("planModelIds: every model id /v1/plans lists", () => {
  it("collects each unique id once, marking Fast-plan ids", () => {
    assert.deepEqual(planModelIds(validCatalog()), [
      { model: DEEPSEEK, fast: false },
      { model: "tencent/hy4-flash", fast: false },
      { model: "z-ai/glm-5.3-flash", fast: false },
      { model: "moonshotai/kimi-k3.1-pro", fast: false },
      { model: ULTRAFAST, fast: true },
    ]);
    assert.deepEqual(planModelIds(undefined), []);
    assert.deepEqual(planModelIds({ plans: [{ models: [{ model: "a" }, { model: "a" }] }], fastPlans: [{ models: [{ model: "a" }, { model: "b" }] }] }), [
      { model: "a", fast: true },
      { model: "b", fast: true },
    ]);
  });
});

describe("waitForFreshProbes: wait for a fresh staging Worker's first status probes", () => {
  it("polls until the probes are fresh, then returns true", async () => {
    let t = NOW;
    let calls = 0;
    const fetchImpl = async (input: any) => {
      const url = new URL(String(input));
      calls++;
      if (url.pathname === "/v1/health/uptime" && calls < 3) {
        // Two poll rounds before the first probe slot exists.
        return new Response(JSON.stringify({ targets: REQUIRED_PROBE_TARGETS.map((id) => ({ id, name: id, probes: 0, ok: 0 })), days: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(validProbes(t)), { status: 200, headers: { "content-type": "application/json" } });
    };
    const ok = await waitForFreshProbes(
      { ...readConfig({ SMOKE_STATUS_READ_KEY: "k" }, parseArgs([])), apiBase: "https://api-staging.dl.new", waitProbesSeconds: 60 },
      { fetchImpl, clock: () => t, sleep: async (ms: number) => { t += ms; }, maxMs: 60_000 },
    );
    assert.equal(ok, true);
    assert.equal(calls, 3);
  });

  it("gives up at the deadline and reports false", async () => {
    let t = NOW;
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({ targets: [], days: [] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const ok = await waitForFreshProbes(
      { ...readConfig({ SMOKE_STATUS_READ_KEY: "k" }, parseArgs([])), apiBase: "https://api-staging.dl.new", waitProbesSeconds: 30 },
      { fetchImpl, clock: () => t, sleep: async (ms: number) => { t += ms; }, maxMs: 30_000 },
    );
    assert.equal(ok, false);
    assert.equal(calls, 3, "polled at 0s, 15s and 30s");
  });

  it("does nothing without a status read key or a wait", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response("{}", { status: 200 }); };
    assert.equal(await waitForFreshProbes({ ...readConfig({}, parseArgs([])), waitProbesSeconds: 60 }, { fetchImpl }), false);
    assert.equal(await waitForFreshProbes({ ...readConfig({ SMOKE_STATUS_READ_KEY: "k" }, parseArgs([])), waitProbesSeconds: 0 }, { fetchImpl }), false);
    assert.equal(calls, 0);
  });
});

describe("runSmoke: staging-only admin read and prod Fast skip (ENG-802)", () => {
  it("skips the admin-config check on prod when no admin credential is set (no prod admin read)", async () => {
    const { calls, fetchImpl, cfg } = fakeSite();
    const prodCfg = { ...cfg, adminToken: "", adminRefreshToken: "" };
    const result = await runSmoke(prodCfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(calls.some((c) => c.url === "/v1/admin/config" || c.url === "/admin/session"), false, "no admin request on prod");
    assert.equal(result.checks.some((c) => c.name === "admin-config"), false);
    assert.equal(result.skipped.find((s) => s.name === "admin-config")?.detail.includes("staging only"), true);

    // With a credential set, prod still checks it (so a future prod admin credential is used).
    const withAdmin = await runSmoke(cfg, { fetchImpl, now: NOW });
    assert.equal(withAdmin.checks.some((c) => c.name === "admin-config" && c.ok), true);
  });

  it("still requires the admin-config check on staging", async () => {
    const { fetchImpl, cfg } = fakeSite();
    const stagingCfg = { ...cfg, staging: true, adminToken: "", adminRefreshToken: "" };
    const result = await runSmoke(stagingCfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.match(result.checks.find((c) => c.name === "admin-config")!.detail, /missing SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN/);
  });

  it("skips the Fast checks on prod with a loud warning while SMOKE_FAST_API_KEY is absent", async () => {
    const { calls, fetchImpl, cfg } = fakeSite();
    const prodCfg = { ...cfg, fastApiKey: "" };
    const result = await runSmoke(prodCfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(result.checks.some((c) => c.name === "models:fast"), false);
    assert.equal(result.checks.some((c) => c.name === `models:plan:${ULTRAFAST}`), false);
    const warnings = result.skipped.filter((s) => s.detail.startsWith("WARNING"));
    assert.deepEqual(warnings.map((s) => s.name).sort(), [`models:plan:${ULTRAFAST}`, "models:fast"].sort());
    assert.equal(warnings.every((s) => /SMOKE_FAST_API_KEY is not set/.test(s.detail)), true);
    assert.equal(calls.some((c) => c.url === "/v1/me"), false, "no Fast key to check /v1/me with");
    assert.equal(calls.some((c) => c.url === "/v1/chat/completions" && c.body?.model === ULTRAFAST), false);
    // The other plan-model ids are still probed.
    assert.equal(result.checks.some((c) => c.name === `models:plan:${DEEPSEEK}` && c.ok), true);

    // Once the secret exists the Fast checks run again and fail loudly when something is wrong.
    const notFast = fakeSite({ fastPlan: "plus" });
    const wrongPlan = await runSmoke(notFast.cfg, { fetchImpl: notFast.fetchImpl, now: NOW });
    assert.equal(wrongPlan.ok, false);
    assert.match(wrongPlan.checks.find((c) => c.name === "models:fast")!.detail, /expected a Fast plan/);
  });

  it("still requires SMOKE_FAST_API_KEY on staging", async () => {
    const { fetchImpl, cfg } = fakeSite({ fastPlan: "plus" });
    const stagingCfg = { ...cfg, staging: true, fastApiKey: "" };
    const result = await runSmoke(stagingCfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.match(result.checks.find((c) => c.name === "models:fast")!.detail, /missing SMOKE_FAST_API_KEY/);
    assert.match(result.checks.find((c) => c.name === `models:plan:${ULTRAFAST}`)!.detail, /missing SMOKE_FAST_API_KEY/);
  });
});
