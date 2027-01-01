import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEEPSEEK,
  GLM,
  HY4,
  KIMI,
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
  stagingTargetErrors,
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
    // ENG-982: the Free plan offer /v1/plans carries while the freePlan switch is on.
    freePlan: { enabled: true, available: true, capacityFull: false },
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
const ISSUED_KEY_ID = "key123abc456";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** A fake dl.new whose endpoints pass the smoke suite, recording each request. */
function fakeSite(overrides: { failModel?: string; fallbackModel?: string; fastPlan?: string; configStatus?: number; failPlanModel?: string; failPlanStatus?: number; transientPlanModel?: string; fallbackPlanModel?: string; captureStatus?: number; captureText?: string; pollStatus?: number; revokeStatus?: number; missingStatusTarget?: string; emptyProviderTarget?: string; statusUptimeStatus?: number; freePlanAvailable?: boolean; freePlanMissing?: boolean; freePlanStatus?: number; freePlanChatStatus?: number; freePlanChatCode?: string; freePlanChatMessage?: string; freePlanChatFallback?: string; freePlanChatEmptyChoices?: boolean } = {}) {
  const calls: Recorded[] = [];
  const transientSeen = new Set<string>();
  const issuedKey = "dl_sk_test_000000000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const webSessionToken = "web-session-token-789";
  const isAdmin = (h: Record<string, string>) => h.authorization === "Bearer admin-jwt-123" || h.authorization === "Bearer direct-admin-456";
  let startedEmail = "";
  let cfg: ReturnType<typeof readConfig>;
  const fetchImpl = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: url.pathname + url.search, method: init.method ?? "GET", headers, body });
    const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });
    if (url.pathname === "/health") return json({ ok: true, mode: "live", build: "abc123" }, 200, { "cache-control": "no-store" });
    if (url.pathname === "/v1/plans") {
      if (overrides.freePlanStatus !== undefined) return json({ error: { code: "unavailable", message: "plans unavailable" } }, overrides.freePlanStatus);
      const catalog = validCatalog();
      if (overrides.freePlanMissing) delete (catalog as any).freePlan;
      else if (overrides.freePlanAvailable !== undefined) catalog.freePlan = { ...catalog.freePlan, available: overrides.freePlanAvailable, capacityFull: !overrides.freePlanAvailable };
      return json(catalog);
    }
    if (url.pathname === "/signin") return new Response(SIGNIN_HTML, { status: 200, headers: { "content-type": "text/html" } });
    if (url.pathname === "/v1/health/uptime") {
      if (headers.authorization !== "Bearer status-key-123") return json({ error: { code: "unauthorized", message: "bad key" } }, 401);
      return json(validProbes(NOW), 200, { "cache-control": "no-store" });
    }
    if (url.pathname === "/v1/me") return json({ plan: "pro" });
    if (url.pathname === "/v1/usage") return json({ plan: overrides.fastPlan ?? "fast60" });
    if (url.pathname === "/v1/chat/completions") {
      const model = body?.model;
      // ENG-982: the Free probe key's 1-token chat probe (free-plan:deepseek).
      if (headers.authorization === `Bearer ${cfg.freeApiKey}` && body?.max_tokens === 1) {
        if (overrides.freePlanChatStatus !== undefined) {
          return json({ error: { code: overrides.freePlanChatCode ?? "free_capacity_full", message: overrides.freePlanChatMessage ?? "The Free plan is full this week." } }, overrides.freePlanChatStatus);
        }
        if (overrides.freePlanChatFallback) return json({ choices: [{ message: { content: "" } }] }, 200, { "x-dl-fallback": overrides.freePlanChatFallback });
        if (overrides.freePlanChatEmptyChoices) return json({ choices: [] }, 200);
        return json({ choices: [{ message: { content: "" } }] }, 200);
      }
      if (model === overrides.failModel) return json({ error: { code: "upstream_unavailable", message: "model down" } }, 503);
      if (model === overrides.transientPlanModel && body?.max_tokens === 1) {
        const key = `openai:${model}`;
        if (!transientSeen.has(key)) {
          transientSeen.add(key);
          return json({ error: { code: "upstream_unavailable", message: "model down" } }, 503);
        }
      }
      if (model === overrides.failPlanModel && body?.max_tokens === 1) return json({ error: { code: "upstream_unavailable", message: "model down" } }, overrides.failPlanStatus ?? 503);
      if (model === overrides.fallbackPlanModel && body?.max_tokens === 1) return json({ choices: [{ message: { content: "" } }] }, 200, { "x-dl-fallback": DEEPSEEK });
      return json({ choices: [{ message: { content: "ok" } }] }, 200, model === overrides.fallbackModel ? { "x-dl-fallback": DEEPSEEK } : {});
    }
    if (url.pathname === "/anthropic/v1/messages") {
      if (headers["x-api-key"] !== cfg.apiKey && headers["x-api-key"] !== cfg.fastApiKey) {
        return json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401);
      }
      if (headers["anthropic-version"] !== "2023-06-01") {
        return json({ type: "error", error: { type: "invalid_request_error", message: "anthropic-version required" } }, 400);
      }
      const model = body?.model;
      if (model === overrides.failModel) return json({ type: "error", error: { type: "api_error", message: "model down" } }, 503);
      if (model === overrides.transientPlanModel && body?.max_tokens === 1) {
        const key = `anthropic:${model}`;
        if (!transientSeen.has(key)) {
          transientSeen.add(key);
          return json({ type: "error", error: { type: "upstream_unavailable", message: "model down" } }, 503);
        }
      }
      if (model === overrides.failPlanModel && body?.max_tokens === 1) return json({ type: "error", error: { type: "api_error", message: "model down" } }, overrides.failPlanStatus ?? 503);
      if (model === overrides.fallbackPlanModel && body?.max_tokens === 1) {
        return json({ type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }, 200, { "x-dl-fallback": DEEPSEEK });
      }
      return json(
        { type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: body.max_tokens > 1 ? "ok" : "" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
        200,
        model === overrides.fallbackModel ? { "x-dl-fallback": DEEPSEEK } : {},
      );
    }
    if (url.pathname === "/admin/session") {
      if (body?.refresh_token !== "refresh-token-123") return json({ error: { code: "invalid_grant", message: "bad refresh" } }, 401);
      return json({ access_token: "admin-jwt-123", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/v1/admin/config") {
      if (headers.authorization !== "Bearer admin-jwt-123" && headers.authorization !== "Bearer direct-admin-456") return json({ error: { code: "invalid_token", message: "Admins only: sign in at /admin." } }, 401);
      return json({ effective: { freePlan: "on", planTokens: {} }, paused: false, overrides: [], ownerAlerts: { emailBinding: true } }, overrides.configStatus ?? 200);
    }
    if (url.pathname === "/v1/admin/status/uptime") {
      if (!isAdmin(headers)) return json({ error: { code: "invalid_token", message: "Admins only: sign in at /admin." } }, 401);
      if (overrides.statusUptimeStatus !== undefined) return json({ error: { code: "unavailable", message: "status unavailable" } }, overrides.statusUptimeStatus);
      return json({
        now: NOW,
        targets: REQUIRED_PROBE_TARGETS.filter((id) => id !== overrides.missingStatusTarget).map((id) => ({
          id,
          name: id,
          probes: 0,
          ok: 0,
          fast: id === "fast-deepseek",
          modelId: id,
          provider: overrides.emptyProviderTarget === id ? "" : "luminal",
        })),
        days: [],
      });
    }
    if (url.pathname === "/web/checkout/plan") {
      return json({ url: `https://checkout.stripe.com/c/pay/${String(body?.plan)}`, sessionId: "cs_test_abc123", trial: false, seats: 1 });
    }
    if (url.pathname === "/web/auth/email/start") {
      startedEmail = String(body?.email ?? "");
      return json({ sent: true });
    }
    if (url.pathname === "/v1/admin/email-capture") {
      if (!isAdmin(headers)) return json({ error: { code: "invalid_token", message: "Admins only" } }, 401);
      if (overrides.captureStatus !== undefined) return json({ error: { code: "not_found", message: "no captured email" } }, overrides.captureStatus);
      const to = url.searchParams.get("to") ?? "";
      if (!startedEmail || to !== startedEmail) return json({ error: { code: "not_found", message: "no captured email" } }, 404);
      return json({
        email: startedEmail,
        to,
        subject: "Your dl.new code",
        text: overrides.captureText ?? "Your dl.new sign-in code:\n\n    123456\n\nIt works for 10 minutes.",
        capturedAt: "2026-12-17T12:30:00.000Z",
        expiresAt: "2026-12-17T12:40:00.000Z",
      });
    }
    if (url.pathname === "/web/auth/email/verify") {
      if (body?.code !== "123456" || !startedEmail || body?.email !== startedEmail) return json({ error: { code: "invalid_code", message: "That code is not valid." } }, 400);
      return json({ token: webSessionToken, created: true, account: { accountId: "acct_test" } });
    }
    if (url.pathname === "/admin/e2e/plan") {
      if (!isAdmin(headers)) return json({ error: { code: "invalid_token", message: "Admins only" } }, 401);
      return json({ account: {} });
    }
    if (url.pathname === "/v1/cli-login/start") {
      return json({ loginId: "L".repeat(32), userCode: "SMOK-1234", verificationUri: "https://smoke.test/cli-login?code=SMOK-1234", interval: 2, expiresIn: 600 });
    }
    if (url.pathname === "/web/cli-login/SMOK-1234/approve") {
      if (headers.authorization !== `Bearer ${webSessionToken}`) return json({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
      return json({ status: "approved" });
    }
    if (url.pathname === "/v1/cli-login/poll") {
      if (overrides.pollStatus !== undefined) return json({ error: { code: "login_failed", message: "login was not approved" } }, overrides.pollStatus);
      return json({ key: issuedKey, keyId: ISSUED_KEY_ID, accountId: "acct_test", plan: "starter", baseUrl: "https://api.smoke.test", anthropicBaseUrl: "https://api.smoke.test/anthropic" });
    }
    if (url.pathname.startsWith("/web/api-keys/")) {
      if ((init.method ?? "GET") !== "DELETE") return json({ error: { code: "method_not_allowed", message: "DELETE only" } }, 405);
      if (headers.authorization !== `Bearer ${webSessionToken}`) return json({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
      if (overrides.revokeStatus !== undefined) return json({ error: { code: "revoke_failed", message: "could not revoke" } }, overrides.revokeStatus);
      const id = url.pathname.slice("/web/api-keys/".length);
      if (id !== ISSUED_KEY_ID) return json({ error: { code: "not_found", message: "no such key" } }, 404);
      return json({ id, revoked: true });
    }
    return json({ error: { code: "not_found", message: url.pathname } }, 404);
  };
  cfg = readConfig(
    {
      SMOKE_API_BASE: "https://api.smoke.test",
      SMOKE_SITE_URL: "https://smoke.test",
      SMOKE_API_KEY: "sk_secret_key_123",
      SMOKE_FAST_API_KEY: "sk_fast_secret_456",
      SMOKE_FREE_API_KEY: "sk_free_secret_789",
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
    wrongTokens.plans[2]!.models.find((m) => m.model === "tencent/hy4.1-flash")!.realTokensPerWeek = 400_000_000;
    assert.match(planCatalogErrors(wrongTokens).join("\n"), /plan plus: tencent\/hy4.1-flash is 400000000 real tokens\/week, expected 450000000/);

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

  it("accepts a doubled catalogue while a holidayBoost is active (ENG-1020)", () => {
    const boosted = validCatalog() as any;
    for (const plan of [...boosted.plans, ...boosted.fastPlans]) {
      plan.budget.realUnits *= 2;
      for (const model of plan.models) model.realTokensPerWeek *= 2;
    }
    boosted.holidayBoost = { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" };
    assert.deepEqual(planCatalogErrors(boosted), []);
  });

  it("reports a plan left at 1x while a holidayBoost is active, showing the scaled expected number", () => {
    const boosted = validCatalog() as any;
    for (const plan of [...boosted.plans, ...boosted.fastPlans]) {
      plan.budget.realUnits *= 2;
      for (const model of plan.models) model.realTokensPerWeek *= 2;
    }
    boosted.holidayBoost = { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" };
    boosted.plans[0].budget.realUnits = 25_000_000;
    const errors = planCatalogErrors(boosted).join("\n");
    assert.match(errors, /plan lite: budget\.realUnits is 25000000, expected 50000000/);
    assert.equal(planCatalogErrors(boosted).length, 1);
  });

  it("reports a model left at 1x while a holidayBoost is active, showing the scaled expected number", () => {
    const boosted = validCatalog() as any;
    for (const plan of [...boosted.plans, ...boosted.fastPlans]) {
      plan.budget.realUnits *= 2;
      for (const model of plan.models) model.realTokensPerWeek *= 2;
    }
    boosted.holidayBoost = { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" };
    boosted.plans[2].models.find((m: any) => m.model === "tencent/hy4.1-flash").realTokensPerWeek = 400_000_000;
    assert.match(planCatalogErrors(boosted).join("\n"), /plan plus: tencent\/hy4.1-flash is 400000000 real tokens\/week, expected 900000000/);
  });

  it("rejects a malformed holidayBoost and still reports the rest of the catalogue at 1x", () => {
    const withBoost = (holidayBoost: unknown) => {
      const body = validCatalog() as any;
      body.holidayBoost = holidayBoost;
      return body;
    };
    for (const bad of [
      { multiplier: 1, endsAt: "2027-01-01T16:00:00.000Z" },
      { multiplier: "2", endsAt: "2027-01-01T16:00:00.000Z" },
      { multiplier: 2 },
      { multiplier: 2, endsAt: "not-a-date" },
    ]) {
      const errors = planCatalogErrors(withBoost(bad));
      assert.equal(errors.length, 1, `expected one error for ${JSON.stringify(bad)}, got ${JSON.stringify(errors)}`);
      assert.match(errors[0]!, /holidayBoost/);
    }

    const notObject = planCatalogErrors(withBoost("2x"));
    assert.equal(notObject.length, 1);
    assert.match(notObject[0]!, /holidayBoost/);

    for (const bad of [null, [], { multiplier: 10.1, endsAt: "2027-01-01T16:00:00.000Z" }, { multiplier: Number.NaN, endsAt: "2027-01-01T16:00:00.000Z" }, { multiplier: Number.POSITIVE_INFINITY, endsAt: "2027-01-01T16:00:00.000Z" }, { multiplier: 2, endsAt: 123 }]) {
      const errors = planCatalogErrors(withBoost(bad));
      assert.equal(errors.length, 1, `expected one error for ${JSON.stringify(bad)}, got ${JSON.stringify(errors)}`);
      assert.match(errors[0]!, /holidayBoost/);
    }

    const atMax = validCatalog() as any;
    for (const plan of [...atMax.plans, ...atMax.fastPlans]) {
      plan.budget.realUnits *= 10;
      for (const model of plan.models) model.realTokensPerWeek *= 10;
    }
    atMax.holidayBoost = { multiplier: 10, endsAt: "2027-01-01T16:00:00.000Z" };
    assert.deepEqual(planCatalogErrors(atMax), []);

    const badAndWrong = withBoost({ multiplier: 1, endsAt: "2027-01-01T16:00:00.000Z" }) as any;
    badAndWrong.plans[0].budget.realUnits = 1;
    const both = planCatalogErrors(badAndWrong).join("\n");
    assert.match(both, /holidayBoost\.multiplier/);
    assert.match(both, /plan lite: budget\.realUnits is 1, expected 25000000/);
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

describe("stagingTargetErrors: every required status target has a serving provider (ENG-918)", () => {
  const readyBody = () => ({ targets: REQUIRED_PROBE_TARGETS.map((id) => ({ id, name: id, provider: "luminal" })) });

  it("accepts every required target with a serving provider", () => {
    assert.deepEqual(stagingTargetErrors(readyBody()), []);
  });

  it("names a target absent from the staging targets (the dropped DeepSeek case)", () => {
    const body = readyBody();
    body.targets = body.targets.filter((t: any) => t.id !== "deepseek");
    assert.match(stagingTargetErrors(body).join("\n"), /target deepseek: not in the staging status targets/);
  });

  it("names a target whose provider is empty (only a historical row, no serving provider)", () => {
    const body = readyBody();
    body.targets.find((t: any) => t.id === "kimi")!.provider = "";
    assert.match(stagingTargetErrors(body).join("\n"), /target kimi: no serving provider on the staging Worker/);
  });

  it("rejects a malformed body", () => {
    assert.match(stagingTargetErrors({}).join("\n"), /no targets array/);
    assert.match(stagingTargetErrors(null).join("\n"), /no targets array/);
  });
});

describe("runSmoke: staging status-target readiness fails fast (ENG-918)", () => {
  it("fails before waiting for probes when a required target has no serving provider", async () => {
    const site = fakeSite({ missingStatusTarget: "deepseek" });
    let sleeps = 0;
    const result = await runSmoke({ ...site.cfg, staging: true, waitProbesSeconds: 600 }, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => { sleeps += 1; } });
    assert.equal(result.ok, false);
    assert.equal(sleeps, 0, "must not wait out --wait-probes when a target is already known to be missing");
    assert.deepEqual(result.checks.map((c) => c.name), ["status-targets"]);
    assert.equal(result.checks[0]!.ok, false);
    assert.match(result.checks[0]!.detail, /target deepseek: not in the staging status targets/);
    assert.equal(site.calls.some((c) => c.url === "/v1/admin/status/uptime?days=1"), true);
    assert.equal(site.calls.some((c) => c.url === "/web/checkout/plan" || c.url === "/v1/chat/completions"), false, "stops before the rest of the smoke traffic");
  });

  it("names a target whose provider is empty", async () => {
    const site = fakeSite({ emptyProviderTarget: "hy4" });
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks.map((c) => c.name), ["status-targets"]);
    assert.match(result.checks[0]!.detail, /target hy4: no serving provider on the staging Worker/);
  });

  it("passes with every required target served and records the check", async () => {
    const site = fakeSite();
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    const check = result.checks.find((c) => c.name === "status-targets")!;
    assert.equal(check.ok, true);
    assert.match(check.detail, /5 required targets have a serving provider/);
  });

  it("records it as skipped (not a silent pass) when no admin credential is set; admin-config still fails", async () => {
    const site = fakeSite();
    const result = await runSmoke({ ...site.cfg, staging: true, adminToken: "", adminRefreshToken: "" }, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.checks.some((c) => c.name === "status-targets"), false);
    assert.ok(result.skipped.some((s) => s.name === "status-targets"));
    assert.match(result.checks.find((c) => c.name === "admin-config")!.detail, /missing SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_REFRESH_TOKEN/);
  });
});

describe("runSmoke: full suite against a fake dl.new", () => {
  it("passes every check on prod (read-only: no checkout call) and never echoes credentials", async () => {
    const { calls, fetchImpl, cfg } = fakeSite();
    const result = await runSmoke(cfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(result.checks.length, 23, "10 checks + 10 plan probes (5 ids x 2 routes) + models:anthropic:content + free-plan:available + free-plan:deepseek");
    assert.deepEqual(result.skipped.map((s) => s.name), ["checkout-test-mode"]);
    assert.equal(calls.some((c) => c.url.startsWith("/web/checkout/plan")), false, "no Checkout Session on prod");
    for (const path of ["/web/auth/email/start", "/web/auth/email/verify", "/v1/admin/email-capture", "/admin/e2e/plan", "/v1/cli-login/start", "/v1/cli-login/poll"]) {
      assert.equal(calls.some((c) => c.url.startsWith(path)), false, `prod must not call ${path}`);
    }
    assert.equal(calls.some((c) => c.url.startsWith("/web/cli-login/")), false, "prod must not approve a CLI login");
    const chatCalls = calls.filter((c) => c.url === "/v1/chat/completions");
    const fullCalls = chatCalls.filter((c) => c.body?.max_tokens === 256);
    // The Free probe key's own 1-token chat probe (free-plan:deepseek, ENG-982) is not a plan-model probe.
    const oneTokenCalls = chatCalls.filter((c) => c.body?.max_tokens === 1 && c.headers.authorization !== "Bearer sk_free_secret_789");
    const anthropicCalls = calls.filter((c) => c.url === "/anthropic/v1/messages");
    const anthropicOneTokenCalls = anthropicCalls.filter((c) => c.body?.max_tokens === 1);
    const anthropicContentCalls = anthropicCalls.filter((c) => c.body?.max_tokens === 256);
    const fullModels = fullCalls.map((c) => c.body?.model);
    assert.equal(fullModels.filter((m) => m === ULTRAFAST).length, 1, "models:fast must call ULTRAFAST");
    assert.equal(fullModels.filter((m) => m === DEEPSEEK).length, 1, "models:deepseek must call DEEPSEEK");
    assert.equal(fullCalls.length, 6, "ENG-766: reasoning models need room before content; ENG-1106: the GLM plan probe also uses 256");
    // Every model id /v1/plans lists gets a 1-token request on both routes (ENG-802/ENG-828), Fast ids with the Fast key.
    // GLM is the exception: its plan probes use 256 tokens on both routes (ENG-1106).
    assert.deepEqual(oneTokenCalls.map((c) => c.body?.model).sort(), [DEEPSEEK, ULTRAFAST, "moonshotai/kimi-k3.1-pro", "tencent/hy4.1-flash"].sort());
    assert.deepEqual(anthropicOneTokenCalls.map((c) => c.body?.model).sort(), [DEEPSEEK, ULTRAFAST, "moonshotai/kimi-k3.1-pro", "tencent/hy4.1-flash"].sort());
    assert.equal(anthropicContentCalls.length, 2, "models:anthropic:content calls DEEPSEEK with 256 tokens, and the ENG-1106 GLM plan probe uses 256");
    assert.equal(anthropicContentCalls.filter((c) => c.body?.model === DEEPSEEK).length, 1);
    assert.equal(anthropicContentCalls.filter((c) => c.body?.model === GLM).length, 1);
    for (const call of anthropicCalls) {
      assert.equal(call.headers["anthropic-version"], "2023-06-01");
      assert.equal(call.headers["x-api-key"], call.body?.model === ULTRAFAST ? cfg.fastApiKey : cfg.apiKey, call.body?.model);
    }
    for (const call of oneTokenCalls) {
      const expectedKey = call.body?.model === ULTRAFAST ? "Bearer sk_fast_secret_456" : "Bearer sk_secret_key_123";
      assert.equal(call.headers.authorization, expectedKey, call.body?.model);
    }
    assert.equal(result.checks.find((c) => c.name === `models:plan:openai:${DEEPSEEK}`)?.ok, true);
    assert.equal(result.checks.find((c) => c.name === `models:plan:anthropic:${DEEPSEEK}`)?.ok, true);
    assert.equal(result.checks.find((c) => c.name === `models:plan:openai:${ULTRAFAST}`)?.ok, true);
    assert.equal(result.checks.find((c) => c.name === `models:plan:anthropic:${ULTRAFAST}`)?.ok, true);
    // ENG-1106: GLM plan probes use max_tokens 256 on both routes and pass.
    for (const route of ["openai", "anthropic"]) {
      const check = result.checks.find((c) => c.name === `models:plan:${route}:${GLM}`)!;
      assert.equal(check.ok, true);
      assert.equal(check.model, GLM);
      assert.equal(check.route, route);
      assert.equal(check.status, 200);
    }
    assert.equal(chatCalls.filter((c) => c.body?.model === GLM && c.body?.max_tokens === 256).length, 2, "models:glm plus the ENG-1106 GLM plan probe on the OpenAI route");
    assert.equal(anthropicCalls.filter((c) => c.body?.model === GLM && c.body?.max_tokens === 256).length, 1, "the ENG-1106 GLM plan probe on the Anthropic route");
    assert.equal(chatCalls.some((c) => c.body?.model === GLM && c.body?.max_tokens === 1), false);
    assert.equal(anthropicCalls.some((c) => c.body?.model === GLM && c.body?.max_tokens === 1), false);
    const planChecks = result.checks.filter((c) => c.name.startsWith("models:plan:"));
    assert.equal(planChecks.length, 10, "5 plan model ids x 2 routes");
    for (const check of planChecks) {
      assert.equal(typeof check.model, "string");
      assert.ok(check.route === "openai" || check.route === "anthropic");
      assert.equal(check.status, 200);
      assert.equal(typeof check.latency_ms === "number" && Number.isInteger(check.latency_ms) && check.latency_ms >= 0, true);
      assert.match(check.detail, new RegExp(`route=${check.route} status=200 latency=${check.latency_ms}ms`));
    }
    const anthropicContent = result.checks.find((c) => c.name === "models:anthropic:content")!;
    assert.equal(anthropicContent.ok, true);
    assert.equal(anthropicContent.model, DEEPSEEK);
    assert.equal(anthropicContent.route, "anthropic");
    assert.equal(anthropicContent.status, 200);
    assert.equal(typeof anthropicContent.latency_ms === "number" && Number.isInteger(anthropicContent.latency_ms) && anthropicContent.latency_ms >= 0, true);
    assert.match(anthropicContent.detail, /route=anthropic status=200 latency=/);
    assert.ok(anthropicContent.detail.includes(`${DEEPSEEK} route=anthropic status=200 latency=${anthropicContent.latency_ms}ms`));
    assert.equal(calls.some((c) => c.url === "/v1/admin/config" && c.headers.authorization === "Bearer admin-jwt-123"), true);
    for (const secret of ["sk_secret_key_123", "sk_fast_secret_456", "sk_free_secret_789", "refresh-token-123", "status-key-123", "admin-jwt-123"]) {
      assert.equal(JSON.stringify(result).includes(secret), false, secret);
    }
    for (const secret of [cfg.apiKey, cfg.fastApiKey, cfg.freeApiKey]) {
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

  it("fails a model that is down or when the Fast key is not on a Fast plan; a provider fallback is a WARNING (ENG-1275)", async () => {
    const downSite = fakeSite({ failModel: "tencent/hy4.1-flash" });
    const down = await runSmoke(downSite.cfg, { fetchImpl: downSite.fetchImpl, now: NOW });
    assert.equal(down.ok, false);
    assert.match(down.checks.find((c) => c.name === "models:hy4")!.detail, /503/);

    const site = fakeSite({ fallbackModel: "z-ai/glm-5.3-flash" });
    const fellBack = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(fellBack.ok, true, "a provider fallback does not fail the smoke");
    assert.equal(fellBack.checks.some((c) => c.name === "models:glm"), false);
    const warning = fellBack.skipped.find((s) => s.name === "models:glm")!;
    assert.ok(warning);
    assert.match(warning.detail, /^WARNING: .*fell back to deepseek.*x-dl-fallback/);

    const notFast = fakeSite({ fastPlan: "plus" });
    const wrongPlan = await runSmoke(notFast.cfg, { fetchImpl: notFast.fetchImpl, now: NOW });
    assert.equal(wrongPlan.ok, false);
    assert.match(wrongPlan.checks.find((c) => c.name === "models:fast")!.detail, /expected a Fast plan/);
  });

  it("fails the 1-token probe of a plan model id that is dead or falls back on both routes (ENG-802/ENG-828)", async () => {
    const dead = fakeSite({ failPlanModel: DEEPSEEK });
    const deadResult = await runSmoke(dead.cfg, { fetchImpl: dead.fetchImpl, now: NOW });
    assert.equal(deadResult.ok, false);
    for (const route of ["openai", "anthropic"]) {
      const check = deadResult.checks.find((c) => c.name === `models:plan:${route}:${DEEPSEEK}`)!;
      assert.equal(check.ok, false);
      assert.equal(check.model, DEEPSEEK);
      assert.equal(check.route, route);
      assert.equal(check.status, 503);
      assert.equal(typeof check.latency_ms === "number" && check.latency_ms >= 0, true);
      assert.match(check.detail, /503/);
      assert.match(check.detail, new RegExp(`route=${route} status=503 latency=`));
    }
    assert.equal(deadResult.checks.find((c) => c.name === "models:deepseek")?.ok, true, "the 256-token check still passed; the 1-token probe caught it");

    const fellBack = fakeSite({ fallbackPlanModel: ULTRAFAST });
    const fallbackResult = await runSmoke(fellBack.cfg, { fetchImpl: fellBack.fetchImpl, now: NOW });
    assert.equal(fallbackResult.ok, true, "ENG-1275: a provider fallback on a plan probe is a WARNING, not a failed check");
    for (const route of ["openai", "anthropic"]) {
      const name = `models:plan:${route}:${ULTRAFAST}`;
      assert.equal(fallbackResult.checks.some((c) => c.name === name), false, `${name} is not recorded as a pass/fail check`);
      const warning = fallbackResult.skipped.find((s) => s.name === name)!;
      assert.ok(warning, `${name} is reported as a WARNING`);
      assert.match(warning.detail, /^WARNING: .*fell back to deepseek.*x-dl-fallback/);
      assert.match(warning.detail, new RegExp(`route=${route} status=200 latency=`));
    }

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
    for (const route of ["openai", "anthropic"]) {
      assert.equal(renamedResult.checks.some((c) => c.name === `models:plan:${route}:deepseek/deepseek-v4.1-flash-9999` && c.ok), true, `the renamed id is probed on ${route} and answers in the fake`);
    }
  });

  it("reports structured fields for models:anthropic:content failures (missing key, empty content, thrown request)", async () => {
    const site = fakeSite();
    const missing = await runSmoke({ ...site.cfg, apiKey: "" }, { fetchImpl: site.fetchImpl, now: NOW });
    const missingCheck = missing.checks.find((c) => c.name === "models:anthropic:content")!;
    assert.equal(missingCheck.ok, false);
    assert.equal(missingCheck.model, DEEPSEEK);
    assert.equal(missingCheck.route, "anthropic");
    assert.equal(missingCheck.status, 0);
    assert.equal(typeof missingCheck.latency_ms === "number" && missingCheck.latency_ms >= 0, true);
    assert.match(missingCheck.detail, /route=anthropic status=0 latency=/);
    assert.match(missingCheck.detail, /missing SMOKE_API_KEY/);

    const emptyFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (url.pathname === "/anthropic/v1/messages" && body?.max_tokens === 256) {
        return new Response(JSON.stringify({ type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "" }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return site.fetchImpl(input, init);
    };
    const empty = await runSmoke(site.cfg, { fetchImpl: emptyFetch, now: NOW });
    const emptyCheck = empty.checks.find((c) => c.name === "models:anthropic:content")!;
    assert.equal(emptyCheck.ok, false);
    assert.equal(emptyCheck.model, DEEPSEEK);
    assert.equal(emptyCheck.route, "anthropic");
    assert.equal(emptyCheck.status, 200);
    assert.equal(typeof emptyCheck.latency_ms === "number" && emptyCheck.latency_ms >= 0, true);
    assert.match(emptyCheck.detail, /route=anthropic status=200 latency=/);
    assert.match(emptyCheck.detail, /200 but empty content/);

    const throwFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (url.pathname === "/anthropic/v1/messages" && body?.max_tokens === 256) throw new Error("socket hang up");
      return site.fetchImpl(input, init);
    };
    const thrown = await runSmoke(site.cfg, { fetchImpl: throwFetch, now: NOW });
    const thrownCheck = thrown.checks.find((c) => c.name === "models:anthropic:content")!;
    assert.equal(thrownCheck.ok, false);
    assert.equal(thrownCheck.model, DEEPSEEK);
    assert.equal(thrownCheck.route, "anthropic");
    assert.equal(thrownCheck.status, 0);
    assert.equal(typeof thrownCheck.latency_ms === "number" && thrownCheck.latency_ms >= 0, true);
    assert.match(thrownCheck.detail, /route=anthropic status=0 latency=/);
    assert.match(thrownCheck.detail, /socket hang up/);
  });

  it("fails a plan model id when the Anthropic route is down or falls back, or its provider is gone on both routes (ENG-828)", async () => {
    const anthropicDown = fakeSite({ failModel: KIMI });
    const downResult = await runSmoke(anthropicDown.cfg, { fetchImpl: anthropicDown.fetchImpl, now: NOW });
    assert.equal(downResult.ok, false);
    const downCheck = downResult.checks.find((c) => c.name === `models:plan:anthropic:${KIMI}`)!;
    assert.equal(downCheck.ok, false);
    assert.equal(downCheck.model, KIMI);
    assert.equal(downCheck.route, "anthropic");
    assert.equal(downCheck.status, 503);
    assert.match(downCheck.detail, /503/);
    assert.ok(downCheck.detail.includes(KIMI));

    const anthropicFallback = fakeSite({ fallbackModel: HY4 });
    const fallbackResult = await runSmoke(anthropicFallback.cfg, { fetchImpl: anthropicFallback.fetchImpl, now: NOW });
    assert.equal(fallbackResult.ok, true, "ENG-1275: a provider fallback is a WARNING");
    const fallbackWarning = fallbackResult.skipped.find((s) => s.name === `models:plan:anthropic:${HY4}`)!;
    assert.ok(fallbackWarning);
    assert.match(fallbackWarning.detail, /^WARNING: .*fell back to deepseek.*x-dl-fallback/);

    // Removing a model's provider fails both routes and names the model.
    const providerGone = fakeSite({ failModel: "tencent/hy4.1-flash" });
    const goneResult = await runSmoke(providerGone.cfg, { fetchImpl: providerGone.fetchImpl, now: NOW });
    assert.equal(goneResult.ok, false);
    for (const route of ["openai", "anthropic"]) {
      const check = goneResult.checks.find((c) => c.name === `models:plan:${route}:tencent/hy4.1-flash`)!;
      assert.equal(check.ok, false);
      assert.equal(check.status, 503);
      assert.ok(check.detail.includes("tencent/hy4.1-flash"));
    }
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
    const site = fakeSite();
    const liveFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/web/checkout/plan") return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/x", sessionId: "cs_live_xyz" }), { status: 200, headers: { "content-type": "application/json" } });
      return site.fetchImpl(input, init);
    };
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: liveFetch, now: NOW });
    assert.equal(result.ok, false);
    assert.match(result.checks.find((c) => c.name === "checkout-test-mode")!.detail, /not test mode/);
  });

  it("skips the checkout check with a loud WARNING while the staging Worker has no Stripe secrets (ENG-802)", async () => {
    const site = fakeSite();
    const noStripeFetch = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/web/checkout/plan") {
        return new Response(JSON.stringify({ error: { code: "billing_unavailable", message: "Paying isn't open yet. Try again soon." } }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return site.fetchImpl(input, init);
    };
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: noStripeFetch, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(result.checks.some((c) => c.name === "checkout-test-mode"), false, "no placeholder PASS left in checks");
    const skip = result.skipped.find((s) => s.name === "checkout-test-mode")!;
    assert.match(skip.detail, /^WARNING: .*no test-mode Stripe secrets \(billing_unavailable\)/);

    // Once the staging Stripe secret is set (SMOKE_STRIPE_TEST_KEY present), billing_unavailable
    // is a real failure, not a skip (same rule as SMOKE_FAST_API_KEY).
    const stripeOn = { ...site.cfg, staging: true, stripeTestKey: "sk_test_present" };
    const hard = await runSmoke(stripeOn, { fetchImpl: noStripeFetch, now: NOW });
    assert.equal(hard.ok, false);
    assert.match(hard.checks.find((c) => c.name === "checkout-test-mode")!.detail, /503 billing_unavailable|503 Paying isn't open yet/);
    assert.equal(hard.skipped.some((s) => s.name === "checkout-test-mode"), false);

    // Any other refusal (not the missing-secrets code) still fails the check.
    const otherSite = fakeSite();
    const otherError = async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/web/checkout/plan") {
        return new Response(JSON.stringify({ error: { code: "upstream_unavailable", message: "Stripe down" } }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return otherSite.fetchImpl(input, init);
    };
    const failed = await runSmoke({ ...otherSite.cfg, staging: true }, { fetchImpl: otherError, now: NOW });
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
      { model: "tencent/hy4.1-flash", fast: false },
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
    assert.equal(result.checks.some((c) => c.name === `models:plan:openai:${ULTRAFAST}`), false);
    assert.equal(result.checks.some((c) => c.name === `models:plan:anthropic:${ULTRAFAST}`), false);
    const warnings = result.skipped.filter((s) => s.detail.startsWith("WARNING"));
    assert.deepEqual(warnings.map((s) => s.name).sort(), [`models:plan:openai:${ULTRAFAST}`, `models:plan:anthropic:${ULTRAFAST}`, "models:fast"].sort());
    assert.equal(warnings.every((s) => /SMOKE_FAST_API_KEY is not set/.test(s.detail)), true);
    assert.equal(calls.some((c) => c.url === "/v1/me"), false, "no Fast key to check /v1/me with");
    assert.equal(calls.some((c) => c.url === "/v1/chat/completions" && c.body?.model === ULTRAFAST), false);
    assert.equal(calls.some((c) => c.url === "/anthropic/v1/messages" && c.body?.model === ULTRAFAST), false);
    // The other plan-model ids are still probed on both routes.
    assert.equal(result.checks.some((c) => c.name === `models:plan:openai:${DEEPSEEK}` && c.ok), true);
    assert.equal(result.checks.some((c) => c.name === `models:plan:anthropic:${DEEPSEEK}` && c.ok), true);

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
    for (const route of ["openai", "anthropic"]) {
      const check = result.checks.find((c) => c.name === `models:plan:${route}:${ULTRAFAST}`)!;
      assert.equal(check.ok, false);
      assert.equal(check.status, 0);
      assert.equal(check.latency_ms, 0);
      assert.match(check.detail, /missing SMOKE_FAST_API_KEY/);
    }
  });

  it("ENG-954: missing-key checks report latency_ms 0 even when the clock moves", async () => {
    const { fetchImpl, cfg } = fakeSite({ fastPlan: "plus" });
    const stagingCfg = { ...cfg, staging: true, fastApiKey: "", apiKey: "" };
    let tick = 1000;
    const result = await runSmoke(stagingCfg, { fetchImpl, now: NOW, clock: () => (tick += 7) });
    assert.equal(result.ok, false);
    for (const route of ["openai", "anthropic"]) {
      const check = result.checks.find((c) => c.name === `models:plan:${route}:${ULTRAFAST}`)!;
      assert.equal(check.latency_ms, 0, `models:plan:${route} missing-key latency`);
      assert.match(check.detail, /missing SMOKE_FAST_API_KEY/);
    }
    const content = result.checks.find((c) => c.name === "models:anthropic:content")!;
    assert.equal(content.latency_ms, 0, "models:anthropic:content missing-key latency");
    assert.match(content.detail, /missing SMOKE_API_KEY/);
  });
});

describe("runSmoke: staging-only disposable sign-in email capture and CLI login (ENG-908)", () => {
  const ISSUED_KEY = "dl_sk_test_000000000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const WEB_TOKEN = "web-session-token-789";
  const LOGIN_ID = "L".repeat(32);

  it("runs both new checks on staging and passes against the fake", async () => {
    const site = fakeSite();
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    const capture = result.checks.find((c) => c.name === "email-capture-signin")!;
    assert.equal(capture.ok, true);
    assert.equal(capture.detail, "captured sign-in email, code accepted, web session issued");
    const cli = result.checks.find((c) => c.name === "cli-login-issue")!;
    assert.equal(cli.ok, true);
    assert.equal(cli.detail, "email-code sign-in approved; disposable dl key issued, accepted and revoked");

    const start = site.calls.find((c) => c.url === "/web/auth/email/start")!;
    assert.equal(start.method, "POST");
    assert.equal(start.headers.origin, "https://smoke.test");
    // ENG-936: a unique local part with no "+" tag, so each run's normalized address (which
    // strips "+...") is its own and does not share the sign-in rate-limit buckets.
    assert.match(start.body.email, /^smoke-[a-z0-9]+@staging\.dl\.new$/);
    assert.equal(start.body.email.split("@")[0]!.includes("+"), false);
    const captureCall = site.calls.find((c) => c.url.startsWith("/v1/admin/email-capture?to="))!;
    assert.equal(captureCall.headers.authorization, "Bearer admin-jwt-123");
    assert.equal(captureCall.url, `/v1/admin/email-capture?to=${encodeURIComponent(start.body.email)}`);
    const verify = site.calls.find((c) => c.url === "/web/auth/email/verify")!;
    assert.equal(verify.body.email, start.body.email);
    assert.equal(verify.body.code, "123456");
    const plan = site.calls.find((c) => c.url === "/admin/e2e/plan")!;
    assert.equal(plan.headers.authorization, "Bearer admin-jwt-123");
    assert.deepEqual(plan.body, { email: start.body.email, plan: "starter" });
    const cliStart = site.calls.find((c) => c.url === "/v1/cli-login/start")!;
    assert.equal(cliStart.body.tool, "dl");
    assert.match(cliStart.body.deviceName, /^staging-smoke-[a-z0-9]+$/);
    assert.equal(cliStart.body.deviceName.length <= 64, true);
    const approve = site.calls.find((c) => c.url === "/web/cli-login/SMOK-1234/approve")!;
    assert.equal(approve.headers.authorization, `Bearer ${WEB_TOKEN}`);
    const poll = site.calls.find((c) => c.url === "/v1/cli-login/poll")!;
    assert.deepEqual(poll.body, { loginId: LOGIN_ID });
    const me = site.calls.find((c) => c.url === "/v1/me")!;
    assert.equal(me.headers.authorization, `Bearer ${ISSUED_KEY}`);
    const revoke = site.calls.find((c) => c.url === `/web/api-keys/${ISSUED_KEY_ID}`)!;
    assert.equal(revoke.method, "DELETE");
    assert.equal(revoke.headers.authorization, `Bearer ${WEB_TOKEN}`);
    assert.equal(site.calls.indexOf(revoke) > site.calls.indexOf(me), true);
  });

  it("fails email-capture-signin when the capture read is 404 or has no 6-digit code, and cli-login-issue without a session", async () => {
    const missing = fakeSite({ captureStatus: 404 });
    const missingResult = await runSmoke({ ...missing.cfg, staging: true }, { fetchImpl: missing.fetchImpl, now: NOW });
    assert.equal(missingResult.ok, false);
    const missingCapture = missingResult.checks.find((c) => c.name === "email-capture-signin")!;
    assert.equal(missingCapture.ok, false);
    assert.match(missingCapture.detail, /GET \/v1\/admin\/email-capture 404/);
    const missingCli = missingResult.checks.find((c) => c.name === "cli-login-issue")!;
    assert.equal(missingCli.ok, false);
    assert.equal(missingCli.detail, "no disposable web session (email-capture-signin failed)");
    assert.equal(missing.calls.some((c) => c.url === "/admin/e2e/plan" || c.url === "/v1/cli-login/start"), false);

    const noCode = fakeSite({ captureText: "Your dl.new sign-in code is missing." });
    const noCodeResult = await runSmoke({ ...noCode.cfg, staging: true }, { fetchImpl: noCode.fetchImpl, now: NOW });
    assert.equal(noCodeResult.ok, false);
    const noCodeCapture = noCodeResult.checks.find((c) => c.name === "email-capture-signin")!;
    assert.equal(noCodeCapture.ok, false);
    assert.match(noCodeCapture.detail, /no 6-digit code/);
    const noCodeCli = noCodeResult.checks.find((c) => c.name === "cli-login-issue")!;
    assert.equal(noCodeCli.ok, false);
    assert.equal(noCodeCli.detail, "no disposable web session (email-capture-signin failed)");
    for (const result of [missingResult, noCodeResult]) {
      const serialized = JSON.stringify(result);
      for (const secret of [WEB_TOKEN, "123456", ISSUED_KEY, LOGIN_ID]) assert.equal(serialized.includes(secret), false, secret);
    }
  });

  it("fails cli-login-issue with status and error only when poll fails", async () => {
    const site = fakeSite({ pollStatus: 503 });
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.checks.find((c) => c.name === "email-capture-signin")!.ok, true);
    const cli = result.checks.find((c) => c.name === "cli-login-issue")!;
    assert.equal(cli.ok, false);
    assert.match(cli.detail, /^POST \/v1\/cli-login\/poll 503/);
    assert.match(cli.detail, /login_failed/);
    const serialized = JSON.stringify(result);
    for (const secret of [WEB_TOKEN, "123456", ISSUED_KEY, LOGIN_ID]) assert.equal(serialized.includes(secret), false, secret);
  });

  it("fails cli-login-issue with status and error only when revoke fails", async () => {
    const site = fakeSite({ revokeStatus: 500 });
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.checks.find((c) => c.name === "email-capture-signin")!.ok, true);
    const cli = result.checks.find((c) => c.name === "cli-login-issue")!;
    assert.equal(cli.ok, false);
    assert.match(cli.detail, /^DELETE \/web\/api-keys\/:keyId 500/);
    assert.match(cli.detail, /revoke_failed/);
    assert.equal(cli.detail.includes(ISSUED_KEY_ID), false);
    const serialized = JSON.stringify(result);
    for (const secret of [WEB_TOKEN, "123456", ISSUED_KEY, LOGIN_ID, ISSUED_KEY_ID]) assert.equal(serialized.includes(secret), false, secret);
  });

  it("never includes the web session token, disposable code or issued key in the result JSON", async () => {
    const site = fakeSite();
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW });
    const serialized = JSON.stringify(result);
    for (const secret of [WEB_TOKEN, "123456", ISSUED_KEY, LOGIN_ID, "SMOK-1234", ISSUED_KEY_ID]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
  });
});

describe("runSmoke: Free-plan checks (ENG-982)", () => {
  it("passes free-plan:available and free-plan:deepseek with SMOKE_FREE_API_KEY, using the Free key and DEEPSEEK with max_tokens 1", async () => {
    const site = fakeSite();
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    const available = result.checks.find((c) => c.name === "free-plan:available")!;
    assert.equal(available.ok, true);
    assert.equal(available.detail, "freePlan.available=true");
    const deepseek = result.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.equal(deepseek.ok, true);
    assert.match(deepseek.detail, /200/);
    const freeCall = site.calls.find((c) => c.url === "/v1/chat/completions" && c.headers.authorization === "Bearer sk_free_secret_789")!;
    assert.ok(freeCall, "free-plan:deepseek must call /v1/chat/completions with the Free key");
    assert.equal(freeCall.method, "POST");
    assert.equal(freeCall.headers["content-type"], "application/json");
    assert.equal(freeCall.body.model, DEEPSEEK);
    assert.equal(freeCall.body.max_tokens, 1);
    assert.deepEqual(freeCall.body.messages, [{ role: "user", content: "Reply with the single word: ok" }]);
    // The Free probe key is never used for the paid plan-model probes.
    assert.equal(site.calls.some((c) => c.url === "/v1/chat/completions" && c.body?.max_tokens === 256 && c.headers.authorization === "Bearer sk_free_secret_789"), false);
  });

  it("fails free-plan:available on staging when freePlan.available is false, and skips it with a WARNING on prod while the run stays ok", async () => {
    const stagingSite = fakeSite({ freePlanAvailable: false });
    const staging = await runSmoke({ ...stagingSite.cfg, staging: true }, { fetchImpl: stagingSite.fetchImpl, now: NOW });
    assert.equal(staging.ok, false);
    const stagingCheck = staging.checks.find((c) => c.name === "free-plan:available")!;
    assert.equal(stagingCheck.ok, false);
    assert.match(stagingCheck.detail, /freePlan\.available=false \(capacity full this week\)/);

    const prodSite = fakeSite({ freePlanAvailable: false });
    const prod = await runSmoke(prodSite.cfg, { fetchImpl: prodSite.fetchImpl, now: NOW });
    assert.equal(prod.ok, true, JSON.stringify(prod.checks, null, 2));
    assert.equal(prod.checks.some((c) => c.name === "free-plan:available"), false);
    const skip = prod.skipped.find((s) => s.name === "free-plan:available")!;
    assert.ok(skip, "prod freePlan.available=false must be a skipped entry");
    assert.equal(skip.detail.startsWith("WARNING"), true);
    assert.match(skip.detail, /capacity full this week/);
  });

  it("fails free-plan:available when freePlan is missing, available is not a boolean, or /v1/plans is not 200", async () => {
    for (const overrides of [{ freePlanMissing: true }, { freePlanStatus: 503 }]) {
      const site = fakeSite(overrides);
      const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW });
      assert.equal(result.ok, false, JSON.stringify(overrides));
      assert.equal(result.checks.find((c) => c.name === "free-plan:available")!.ok, false, JSON.stringify(overrides));
    }
    const nonBoolean = fakeSite();
    const fetchImpl = async (input: any, init: any = {}) => {
      const response = await nonBoolean.fetchImpl(input, init);
      if (new URL(String(input)).pathname !== "/v1/plans") return response;
      const body = await response.json();
      body.freePlan.available = "yes";
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const result = await runSmoke(nonBoolean.cfg, { fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.name === "free-plan:available")!;
    assert.equal(check.ok, false);
    assert.match(check.detail, /freePlan\.available is "yes", expected a boolean/);
  });

  it("fails free-plan:deepseek with the status and error code on a 402 free_capacity_full (no retry)", async () => {
    const site = fakeSite({ freePlanChatStatus: 402, freePlanChatCode: "free_capacity_full", freePlanChatMessage: "The Free plan is full this week." });
    let sleeps = 0;
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => { sleeps += 1; } });
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.equal(check.ok, false);
    assert.match(check.detail, /402/);
    assert.match(check.detail, /free_capacity_full/);
    assert.match(check.detail, /The Free plan is full this week\./);
    assert.equal(sleeps, 0, "a 4xx fails immediately, no retry");
    assert.equal(site.calls.filter((c) => c.url === "/v1/chat/completions" && c.headers.authorization === "Bearer sk_free_secret_789").length, 1);
  });

  it("records free-plan:deepseek ok on prod when freePlan.available is false and the chat returns 402 free_capacity_full", async () => {
    const site = fakeSite({ freePlanAvailable: false, freePlanChatStatus: 402, freePlanChatCode: "free_capacity_full", freePlanChatMessage: "The Free plan is full this week." });
    let sleeps = 0;
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => { sleeps += 1; } });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    const check = result.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.equal(check.ok, true, check.detail);
    assert.match(check.detail, /402/);
    assert.match(check.detail, /free_capacity_full/);
    assert.match(check.detail, /capacity full this week/);
    assert.equal(sleeps, 0, "a 402 free_capacity_full is not retried");
    // free-plan:available keeps its prod WARNING skip.
    assert.equal(result.checks.some((c) => c.name === "free-plan:available"), false);
    assert.ok(result.skipped.find((s) => s.name === "free-plan:available"));
  });

  it("fails free-plan:deepseek on prod when freePlan.available is false but the 402 has a different error code", async () => {
    const site = fakeSite({ freePlanAvailable: false, freePlanChatStatus: 402, freePlanChatCode: "free_plan_limit", freePlanChatMessage: "limit reached" });
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.equal(check.ok, false, check.detail);
    assert.match(check.detail, /402/);
    assert.match(check.detail, /free_plan_limit/);
  });

  it("fails free-plan:deepseek on staging when freePlan.available is false and the chat returns 402 free_capacity_full", async () => {
    const site = fakeSite({ freePlanAvailable: false, freePlanChatStatus: 402, freePlanChatCode: "free_capacity_full", freePlanChatMessage: "The Free plan is full this week." });
    const result = await runSmoke({ ...site.cfg, staging: true }, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.equal(check.ok, false, check.detail);
    assert.match(check.detail, /402/);
    assert.match(check.detail, /free_capacity_full/);
  });

  it("fails free-plan:deepseek on a 4xx or a 200 with no choices; a 200 with x-dl-fallback is a WARNING (ENG-1275)", async () => {
    for (const overrides of [{ freePlanChatStatus: 403, freePlanChatCode: "forbidden", freePlanChatMessage: "not allowed" }, { freePlanChatEmptyChoices: true }]) {
      const site = fakeSite(overrides);
      const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
      assert.equal(result.ok, false, JSON.stringify(overrides));
      const check = result.checks.find((c) => c.name === "free-plan:deepseek")!;
      assert.equal(check.ok, false, JSON.stringify(overrides));
      if (overrides.freePlanChatStatus) assert.match(check.detail, /403 forbidden/);
      if (overrides.freePlanChatEmptyChoices) assert.match(check.detail, /no choices/);
    }
    const fallbackSite = fakeSite({ freePlanChatFallback: DEEPSEEK });
    const fallbackResult = await runSmoke(fallbackSite.cfg, { fetchImpl: fallbackSite.fetchImpl, now: NOW, sleep: async () => {} });
    assert.equal(fallbackResult.ok, false, "a fallback on the DeepSeek probe fails the smoke");
    const fallbackCheck = fallbackResult.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.ok(fallbackCheck, "free-plan:deepseek is recorded as a failed check");
    assert.equal(fallbackCheck.ok, false);
    assert.equal(fallbackCheck.model, DEEPSEEK);
    assert.match(fallbackCheck.detail, /x-dl-fallback/);
    assert.match(fallbackCheck.detail, /DeepSeek probe fell back/);
    assert.equal(fallbackResult.skipped.some((s) => s.name === "free-plan:deepseek"), false);
    assert.equal(
      fallbackSite.calls.filter((c) => c.url === "/v1/chat/completions" && c.body?.max_tokens === 1 && c.body?.model === DEEPSEEK && c.headers.authorization === `Bearer ${fallbackSite.cfg.freeApiKey}`).length,
      1,
      "no retry on a fallback",
    );
  });

  it("skips free-plan:deepseek on prod with a WARNING while SMOKE_FREE_API_KEY is absent, and still reads freePlan.available", async () => {
    const site = fakeSite();
    const prodCfg = { ...site.cfg, freeApiKey: "" };
    const result = await runSmoke(prodCfg, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.equal(result.checks.some((c) => c.name === "free-plan:deepseek"), false);
    assert.equal(result.checks.find((c) => c.name === "free-plan:available")?.ok, true);
    const skip = result.skipped.find((s) => s.name === "free-plan:deepseek")!;
    assert.ok(skip);
    assert.equal(skip.detail, "WARNING: SMOKE_FREE_API_KEY is not set; the Free plan probe is skipped on prod (ENG-982)");
    assert.equal(site.calls.some((c) => c.url === "/v1/chat/completions" && c.body?.max_tokens === 1 && c.body?.model === DEEPSEEK && c.headers.authorization === "Bearer "), false);
  });

  it("still requires SMOKE_FREE_API_KEY on staging", async () => {
    const site = fakeSite();
    const stagingCfg = { ...site.cfg, staging: true, freeApiKey: "" };
    const result = await runSmoke(stagingCfg, { fetchImpl: site.fetchImpl, now: NOW });
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.name === "free-plan:deepseek")!;
    assert.equal(check.ok, false);
    assert.equal(check.detail, "missing SMOKE_FREE_API_KEY (or SMOKE_FREE_API_KEY_FILE)");
    assert.equal(result.skipped.some((s) => s.name === "free-plan:deepseek"), false);
  });
});

describe("runSmoke: plan-model probe retries (ENG-878)", () => {
  // The plan-model probes use SMOKE_API_KEY / SMOKE_FAST_API_KEY; the Free probe key's own
  // free-plan:deepseek call (ENG-982) is not a plan-model probe.
  const planCalls = (calls: Recorded[], route: "openai" | "anthropic", model: string) =>
    calls.filter((c) => c.url === (route === "openai" ? "/v1/chat/completions" : "/anthropic/v1/messages") && c.body?.model === model && c.body?.max_tokens === 1 && c.headers.authorization !== "Bearer sk_free_secret_789");

  for (const route of ["openai", "anthropic"] as const) {
    it(`retries a transient 503 once on the ${route} route and reports retried 1x`, async () => {
      const site = fakeSite({ transientPlanModel: DEEPSEEK });
      const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
      const check = result.checks.find((c) => c.name === `models:plan:${route}:${DEEPSEEK}`)!;
      assert.equal(check.ok, true, check.detail);
      assert.equal(check.status, 200);
      assert.equal(check.retried, 1);
      assert.match(check.detail, /retried 1x$/);
      assert.equal(planCalls(site.calls, route, DEEPSEEK).length, 2);
    });
  }

  it("fails after 3 attempts on a persistent 503 and reports retried 2x", async () => {
    const site = fakeSite({ failPlanModel: DEEPSEEK });
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
    for (const route of ["openai", "anthropic"] as const) {
      const check = result.checks.find((c) => c.name === `models:plan:${route}:${DEEPSEEK}`)!;
      assert.equal(check.ok, false);
      assert.equal(check.status, 503);
      assert.equal(check.retried, 2);
      assert.match(check.detail, /503/);
      assert.match(check.detail, /retried 2x$/);
      assert.equal(planCalls(site.calls, route, DEEPSEEK).length, 3);
    }
  });

  it("does not retry a 4xx response", async () => {
    const site = fakeSite({ failPlanModel: DEEPSEEK, failPlanStatus: 400 });
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
    for (const route of ["openai", "anthropic"] as const) {
      const check = result.checks.find((c) => c.name === `models:plan:${route}:${DEEPSEEK}`)!;
      assert.equal(check.ok, false);
      assert.equal(check.status, 400);
      assert.equal(check.retried, undefined);
      assert.equal(check.detail.includes("retried"), false);
      assert.equal(planCalls(site.calls, route, DEEPSEEK).length, 1);
    }
  });

  it("does not retry a 200 with x-dl-fallback on the DeepSeek probe and fails the smoke (ENG-1275)", async () => {
    const site = fakeSite({ fallbackPlanModel: DEEPSEEK });
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
    assert.equal(result.ok, false, "a fallback on the DeepSeek probe fails the smoke");
    for (const route of ["openai", "anthropic"] as const) {
      const name = `models:plan:${route}:${DEEPSEEK}`;
      const check = result.checks.find((c) => c.name === name)!;
      assert.ok(check, `${name} is recorded as a failed check`);
      assert.equal(check.ok, false);
      assert.equal(check.model, DEEPSEEK);
      assert.equal(check.route, route);
      assert.equal(check.status, 200);
      assert.equal(typeof check.latency_ms === "number" && check.latency_ms >= 0, true);
      assert.match(check.detail, /x-dl-fallback/);
      assert.match(check.detail, /DeepSeek probe fell back/);
      assert.equal(result.skipped.some((s) => s.name === name), false, `${name} is not left as a WARNING`);
      assert.equal(planCalls(site.calls, route, DEEPSEEK).length, 1, "no retry on a fallback");
    }
  });

  it("fails the smoke when two or more distinct models fall back in one run (ENG-1275)", async () => {
    const site = fakeSite({ fallbackModel: GLM, fallbackPlanModel: ULTRAFAST });
    const result = await runSmoke(site.cfg, { fetchImpl: site.fetchImpl, now: NOW, sleep: async () => {} });
    assert.equal(result.ok, false);
    const names = [
      "models:glm",
      `models:plan:openai:${GLM}`,
      `models:plan:anthropic:${GLM}`,
      `models:plan:openai:${ULTRAFAST}`,
      `models:plan:anthropic:${ULTRAFAST}`,
    ];
    for (const name of names) {
      const check = result.checks.find((c) => c.name === name)!;
      assert.ok(check, `${name} is recorded as a failed check`);
      assert.equal(check.ok, false);
      assert.match(check.detail, /2 distinct models fell back in one smoke run/);
      assert.ok(check.detail.includes(GLM) && check.detail.includes(ULTRAFAST));
      assert.equal(result.skipped.some((s) => s.name === name), false, `${name} is not left as a WARNING`);
    }
    assert.equal(result.checks.find((c) => c.name === "models:deepseek")?.ok, true, "a non-fallback check still passes");
  });
});
