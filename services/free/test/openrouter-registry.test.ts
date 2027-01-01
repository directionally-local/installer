import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, MODEL, NOW, sse, usage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, onUpstream, ULTRAFAST_MODEL } from "../src/models.js";
import { openRouterCharge, openRouterPayload, providerKey, providerModels, providerSettings, providerSpec } from "../src/providers.js";
import { applyOverrides, parseSettingsUpdate, readOverrides } from "../src/runtime-config.js";
import { probeOnce, probeRequest, probeTargets } from "../src/probes.js";
import { measureKey, type ModelMeasure } from "../src/provider-store.js";
import { adminCookie } from "./admin-web.js";

const { routeServing } = await import("../src/app.js");
const BASE = { OPENROUTER_API_KEY: "sk_test_dummy", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "sk_test_dummy" };
const ENABLED = { OPENROUTER_STATUS: "on", OPENROUTER_CREDIT_USD: "100", OPENROUTER_WEEKLY_CREDIT_USD: "10" };
const EXISTING = { OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, DEEPINFRA_API_KEY: "sk_test_dummy", DEEPINFRA_STATUS: "on" };
// ENG-1223: no host pin; zdr + data_collection "deny" keep every model on a zero-retention host.
const PIN = { data_collection: "deny", allow_fallbacks: false, zdr: true };
const ALLOWED = { OPENROUTER_ALLOWLIST: "100" };
const model = modelById(MODEL)!;
const registryModel = onUpstream(model, "openrouter");
const spend = { usedUsd: {}, weekUsd: {} };
const gate = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: spend };
const failed = () => new Response("unavailable", { status: 503 });
let ips = 0;
const chat = (service: Service, token: string, body: Record<string, unknown> = {}) => service.request("POST", "/v1/chat/completions", { token, ip: `10.81.6.${++ips}`, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });
function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}
async function member(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "sk_test_dummy", ...ENABLED, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  service.setLuminal(failed);
  return { service, token };
}
function streamed(cost: number): Response {
  return sse([
    JSON.stringify({ choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] }),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    JSON.stringify({ choices: [], usage: usage(1000, 50, 200, cost) }),
  ], { split: true });
}

describe("OpenRouter registry settings and privacy", () => {
  it("is registered for Standard DeepSeek, GLM 5.3 Flash and Hy4.1 Flash, paused and zero-budget by default, reusing the runtime key", () => {
    const config = readFreeConfig(BASE);
    assert.equal(providerSpec("openrouter").kind, "registry");
    assert.equal(providerSpec("openrouter").keyEnv, "OPENROUTER_API_KEY");
    assert.equal(providerSpec("openrouter").allowlistedOnly, true);
    assert.equal(providerSpec("openrouter").hidden, true);
    assert.equal(providerKey(config, "openrouter"), BASE.OPENROUTER_API_KEY);
    assert.deepEqual(providerModels("openrouter").map((entry) => entry.id), [MODEL, "z-ai/glm-5.3-flash", "tencent/hy4.1-flash"]);
    const settings = providerSettings(config, "openrouter");
    assert.equal(settings.status, "paused");
    assert.equal(settings.creditUsd, 0);
    assert.equal(settings.weeklyCreditUsd, 0);
    assert.equal(settings.plans, "all");
    assert.equal(settings.optIn, false);
    assert.deepEqual(settings.models, [MODEL, "z-ai/glm-5.3-flash", "tencent/hy4.1-flash"]);
    assert.deepEqual(routeServing(model, gate, config, 100)?.backups ?? [], []);
    assert.equal(probeTargets(config, spend, NOW).some((entry) => entry.provider.id === "openrouter"), false);
  });

  it("reads env and live runtime settings, including resets", async () => {
    const config = readFreeConfig({ ...BASE, ...ENABLED });
    assert.equal(providerSettings(config, "openrouter").creditUsd, 100);
    const update = { "providerStatus.openrouter": "on", "providerCredit.openrouter": 75, "providerWeeklyCredit.openrouter": 3, "providerModels.openrouter": [MODEL], "providerAllowlist.openrouter": [100] };
    assert.ok("changes" in parseSettingsUpdate(update));
    const overrides = readOverrides(Object.entries(update).map(([key, value]) => ({ key: `override:${key}`, value: JSON.stringify(value) })));
    const live = applyOverrides(readFreeConfig(BASE), overrides);
    assert.equal(providerSettings(live, "openrouter").creditUsd, 75);
    assert.equal(providerSettings(live, "openrouter").weeklyCreditUsd, 3);
    assert.ok("changes" in parseSettingsUpdate({ "providerStatus.openrouter": null }));
    const { service, token } = await member({ OPENROUTER_STATUS: "paused" });
    const admin = await adminCookie(service);
    assert.equal((await chat(service, token)).status, 503);
    assert.equal(service.calls.openRouter.length, 0);
    const response = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: update });
    assert.equal(response.status, 200, await response.text());
    assert.equal((await chat(service, token)).status, 200);
    assert.equal(service.calls.openRouter.length, 1);
  });

  it("pins privacy without a host pin and omits all client identifiers, metadata and routing fields", () => {
    for (const stream of [false, true]) {
      const payload = openRouterPayload({ messages: [{ role: "user", content: "hello" }], user: "client", metadata: { user_id: "client" }, session_id: "session", safety_identifier: "safe", prompt_cache_key: "cache", provider: { only: ["other"], zdr: false }, models: ["other"], route: "fallback", max_completion_tokens: 99 }, { model: registryModel, maxTokens: 20, stream });
      assert.equal(payload.model, "deepseek/deepseek-v4.1-flash-1214");
      assert.deepEqual(payload.provider, PIN);
      assert.equal(payload.max_tokens, 20);
      assert.equal(payload.stream, stream);
      assert.deepEqual(payload.usage, { include: true });
      for (const key of ["user", "metadata", "session_id", "safety_identifier", "prompt_cache_key", "models", "route", "max_completion_tokens"]) assert.equal(Object.hasOwn(payload, key), false, key);
    }
  });

  it("rejects routing/privacy overrides without sending an OpenRouter request or charging", async () => {
    for (const field of ["provider", "route", "models", "transforms", "allow_fallbacks", "data_collection", "zdr"]) {
      const { service, token } = await member(ALLOWED);
      const response = await chat(service, token, { [field]: field === "provider" ? { only: ["other"], zdr: false } : false });
      assert.equal(response.status, 400, field);
      assert.equal(service.calls.openRouter.length, 0);
      const row = db(service).prepare("SELECT charged_tokens, credit_usd FROM requests WHERE upstream = 'openrouter'").get();
      assert.deepEqual({ ...row }, { charged_tokens: 0, credit_usd: 0 });
    }
  });

  it("probes use the same privacy pin, no identifiers, and obey paused/credit/weekly gates", async () => {
    const config = readFreeConfig({ ...BASE, ...ENABLED });
    const target = probeTargets(config, spend, NOW).find((entry) => entry.provider.id === "openrouter")!;
    assert.ok(target);
    const request = probeRequest(config, target);
    assert.deepEqual(request.body.provider, PIN);
    assert.equal(request.body.model, registryModel.upstreamModel);
    assert.equal(Object.hasOwn(request.body, "user"), false);
    assert.equal(Object.hasOwn(request.body, "metadata"), false);
    for (const vars of [{ OPENROUTER_STATUS: "paused" }, { OPENROUTER_CREDIT_USD: "0" }, { OPENROUTER_WEEKLY_CREDIT_USD: "0" }]) {
      const blocked = readFreeConfig({ ...BASE, ...ENABLED, ...vars });
      assert.equal(probeTargets(blocked, spend, NOW).some((entry) => entry.provider.id === "openrouter"), false);
      let fetched = false;
      const skipped = await probeOnce(async () => { fetched = true; return streamed(0); }, blocked, target, () => NOW);
      assert.equal(fetched, false);
      assert.equal(skipped.error, "provider_unavailable");
    }
    const outcome = await probeOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.provider, PIN);
      assert.equal(body.user, undefined);
      return streamed(0);
    }, config, target, () => NOW);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.costUsd, 0);
    const paid = await probeOnce(async () => streamed(0.125), config, target, () => NOW);
    assert.equal(paid.ok, true);
    assert.equal(paid.costUsd, 0.125);
  });

  it("accepts actual zero cost but rejects invalid reported charges", () => {
    assert.equal(openRouterCharge({ usage: { cost: 0 } }), 0);
    assert.equal(openRouterCharge({ usage: { cost: 0.125 } }), 0.125);
    for (const cost of [-1, "0.1", null, Infinity, NaN]) assert.equal(openRouterCharge({ usage: { cost } }), undefined);
  });
});

describe("OpenRouter last-resort ranking", () => {
  const measure = (tps: number): ModelMeasure => ({ tokensPerSecond: tps, ttftMs: 1, successRate24h: 1, measuredAt: NOW, sampleCount: 30, source: "traffic" });
  // ENG-1223: OpenRouter is an allowlistedOnly pilot. A caller NOT on `providerAllowlist.openrouter`
  // keeps the old last-resort ranking; an allowlisted caller may get it (ENG-1198 ranks a ready
  // allowlisted pilot ahead of the firstChoicePercent split).
  for (const performance of [false, true]) for (const team of [false, true]) {
    it(`stays last for a non-allowlisted caller with performance=${performance}, team=${team}, fastest measurement and active hysteresis`, () => {
      const config = readFreeConfig({ ...BASE, ...ENABLED, ...EXISTING, PERFORMANCE_ROUTING: String(performance) });
      const measures = { [measureKey(MODEL, "openrouter", "luminal")]: measure(10000), [measureKey(MODEL, "luminal", "luminal")]: measure(100), [measureKey(MODEL, "openrelay", "luminal")]: measure(120), [measureKey(MODEL, "deepinfra", "luminal")]: measure(150) };
      const served = routeServing(model, { ...gate, performance: { measures, active: { [MODEL]: "openrouter" } } }, config, 200, false, ["luminal", "openrelay", "deepinfra", "openrouter"], team)!;
      const order = [served.provider, ...(served.backups ?? [])];
      assert.equal(order.includes("openrouter"), false, "not on the allowlist: never routed");
      assert.deepEqual(new Set(order), new Set(["luminal", "openrelay", "deepinfra"]));
      assert.equal(order.filter((id) => id === "openrouter").length, 0);
    });
  }

  it("stays behind an enabled Relace with measured routing both off and on, for a non-allowlisted caller", () => {
    for (const performance of [false, true]) {
      const config = readFreeConfig({ ...BASE, ...ENABLED, ...EXISTING,
        RELACE_API_KEY: "rl_test", RELACE_STATUS: "on", RELACE_MODELS: MODEL,
        RELACE_CREDIT_USD: "100", RELACE_WEEKLY_CREDIT_USD: "10",
        PERFORMANCE_ROUTING: String(performance),
      });
      const served = routeServing(model, gate, config, 200)!;
      const order = [served.provider, ...(served.backups ?? [])];
      assert.equal(order.includes("openrouter"), false);
      assert.deepEqual(new Set(order), new Set(["luminal", "openrelay", "deepinfra", "relace"]));
    }
  });

  it("is used alone only when all existing upstreams are unavailable and it has credit", () => {
    const config = readFreeConfig({ ...BASE, ...ENABLED, ...ALLOWED, LUMINAL_CREDIT_USD: "0" });
    const served = routeServing(model, gate, config, 100)!;
    assert.equal(served.provider, "openrouter");
    assert.equal(served.model.upstreamModel, registryModel.upstreamModel);
    for (const providerSpend of [{ usedUsd: { openrouter: 100 }, weekUsd: {} }, { usedUsd: {}, weekUsd: { openrouter: 10 } }]) {
      assert.equal(routeServing(model, { ...gate, providerSpend }, config, 100), undefined);
    }
  });

  it("does not bypass registry credit gating through the implicit legacy path when Luminal has no key", () => {
    const config = readFreeConfig({ ...BASE, ...ENABLED, ...ALLOWED, LUMINAL_API_KEY: "" });
    assert.equal(routeServing(model, gate, config, 100)?.model.upstreamModel, registryModel.upstreamModel);
    assert.equal(routeServing(model, { ...gate, providerSpend: { usedUsd: { openrouter: 100 }, weekUsd: {} } }, config, 100), undefined);
  });

  it("never adds OpenRouter to Ultra Fast or the standard id on a Fast route", () => {
    for (const vars of [{ FIREWORKS_API_KEY: "" }, { FIREWORKS_API_KEY: "sk_test_dummy", FIREWORKS_STATUS: "paused" }]) {
      const config = readFreeConfig({ ...BASE, ...ENABLED, ...ALLOWED, ...vars, LUMINAL_API_KEY: "", LUMINAL_CREDIT_USD: "0" });
      assert.equal(routeServing(modelById(ULTRAFAST_MODEL)!, gate, config, 100, true), undefined);
      // ENG-1223: for an allowlisted caller on the Standard route OpenRouter is a first choice now.
      assert.equal(routeServing(model, gate, config, 100, false)?.provider, "openrouter", "Standard route: allowlisted pilot");
      // A non-allowlisted caller (200) never sees it, on any route.
      assert.equal(routeServing(model, gate, config, 200, true), undefined);
      assert.equal(routeServing(model, gate, config, 200, false), undefined);
    }
    const config = readFreeConfig({ ...BASE, ...ENABLED, ...ALLOWED, FIREWORKS_API_KEY: "sk_test_dummy" });
    for (const requested of [modelById(ULTRAFAST_MODEL)!, model]) {
      const served = routeServing(requested, gate, config, 100, true)!;
      assert.equal(served.provider, "fireworks");
      assert.equal([served.provider, ...(served.backups ?? [])].includes("openrouter"), false);
    }
  });

  it("keeps an enabled registry unavailable without its API key", async () => {
    const config = readFreeConfig({ ...BASE, ...ENABLED, ...ALLOWED, OPENROUTER_API_KEY: "", LUMINAL_API_KEY: "" });
    assert.equal(routeServing(model, gate, config, 100), undefined);
    assert.equal(probeTargets(config, spend, NOW).some((entry) => entry.provider.id === "openrouter"), false);
    const { service, token } = await member({ OPENROUTER_API_KEY: "", LUMINAL_API_KEY: "" });
    assert.equal((await chat(service, token)).status, 503);
    assert.equal(service.calls.openRouter.length, 0);
  });

  it("keeps the explicit legacy route and implicit no-Luminal-key route", () => {
    for (const vars of [{ PRIMARY_UPSTREAM: "openrouter" }, { LUMINAL_API_KEY: "" }]) {
      const served = routeServing(model, gate, readFreeConfig({ ...BASE, ...vars }), 100)!;
      assert.equal(served.provider, "openrouter");
      assert.equal(served.model.upstreamModel, model.upstreamModel);
    }
  });

  it("is never a failover target for a non-allowlisted caller", async () => {
    const { service, token } = await member({ ...EXISTING });
    const order: string[] = [];
    service.setLuminal(() => { order.push("luminal"); return failed(); });
    service.setOpenRelay(() => { order.push("openrelay"); return failed(); });
    service.setDeepInfra(() => { order.push("deepinfra"); return failed(); });
    service.setOpenRouter(() => { order.push("openrouter"); return completion(usage(100, 10)); });
    assert.equal((await chat(service, token)).status, 503);
    assert.deepEqual(new Set(order), new Set(["luminal", "openrelay", "deepinfra"]));
    assert.equal(order.includes("openrouter"), false);
  });
});

describe("OpenRouter cash accounting", () => {
  for (const stream of [false, true]) for (const cost of [0, 0.125]) {
    it(`records actual cash ${cost}, streaming=${stream}, in requests, ledger and weekly credit`, async () => {
      const { service, token } = await member(ALLOWED);
      service.setOpenRouter(() => stream ? streamed(cost) : completion(usage(1000, 50, 200, cost)));
      const response = await chat(service, token, { stream, user: "client", metadata: { user_id: "client" }, session_id: "client-session", safety_identifier: "client-safe", prompt_cache_key: "client-cache" });
      assert.equal(response.status, 200, stream ? undefined : await response.clone().text());
      await response.text();
      const sent = service.calls.openRouter[0]!;
      assert.deepEqual(sent.body.provider, PIN);
      assert.equal(sent.body.model, registryModel.upstreamModel);
      assert.equal(sent.headers.authorization, `Bearer ${service.env.OPENROUTER_API_KEY}`);
      for (const key of ["user", "metadata", "session_id", "safety_identifier", "prompt_cache_key"]) assert.equal(Object.hasOwn(sent.body, key), false, key);
      await service.settle();
      const sql = db(service);
      const row = sql.prepare("SELECT credit_usd, cost_usd, cached_tokens FROM requests WHERE upstream = 'openrouter'").get();
      assert.deepEqual({ ...row }, { credit_usd: cost, cost_usd: cost, cached_tokens: 200 });
      const ledger = sql.prepare("SELECT actual_usd, reported_usd, shadow_usd, incremental_usd FROM provider_attempts WHERE provider = 'openrouter'").get();
      assert.deepEqual({ ...ledger }, { actual_usd: cost, reported_usd: cost, shadow_usd: cost, incremental_usd: 0 });
      const weekly = sql.prepare("SELECT SUM(credit_usd) AS usd FROM provider_credit_weeks WHERE provider = 'openrouter'").get() as { usd: number | null };
      assert.equal(weekly.usd ?? 0, cost);
      assert.equal(service.calls.openRouter.length, 1);
    });
  }

  for (const stream of [false, true]) for (const cost of [0, 0.125]) {
    it(`never sends try-key cash ${cost}, streaming=${stream}, to the allowlisted pilot`, async () => {
      // ENG-1223: try keys have no GitHub account (no person id), so the allowlisted OpenRouter pilot
      // never serves them; with no other upstream they get 503, never an OpenRouter call.
      const service = await createService({ ...BASE, ...ENABLED, ...ALLOWED, TRY_KEY_ON: "true", LUMINAL_API_KEY: "" });
      const issued = await service.request("POST", "/v1/try-keys", { body: { deviceId: "device-eng816-test" } });
      assert.equal(issued.status, 200, await issued.clone().text());
      const { key } = await issued.json() as { key: string; keyId: string };
      service.setOpenRouter(() => stream ? streamed(cost) : completion(usage(1000, 50, 200, cost)));
      const response = await chat(service, key, { stream });
      assert.equal(response.status, 503);
      await response.text();
      await service.settle();
      assert.equal(service.calls.openRouter.length, 0);
    });
  }

  it("charges the weekly credit cap and does not fall through to legacy once exhausted", async () => {
    const { service, token } = await member({ ...ALLOWED, OPENROUTER_WEEKLY_CREDIT_USD: "0.1" });
    service.setOpenRouter(() => completion(usage(1000, 50, 0, 0.125)));
    assert.equal((await chat(service, token)).status, 200);
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS).
    service.clock.now += 2_000;
    assert.equal((await chat(service, token)).status, 503);
    assert.equal(service.calls.openRouter.length, 1);
  });

  it("does not double-count registry cash toward spend milestones", async () => {
    const { service, token } = await member(ALLOWED);
    service.setOpenRouter(() => completion(usage(1000, 50, 0, 30)));
    assert.equal((await chat(service, token)).status, 200);
    const row = db(service).prepare("SELECT COUNT(*) AS count FROM alerts_sent WHERE key LIKE 'spend-milestone:%'").get() as { count: number };
    assert.equal(row.count, 0, "$30 cash plus its registry credit entry must not trigger the $50 milestone");
  });

  it("legacy OpenRouter cash does not become registry credit", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "openrouter" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await chat(service, token)).status, 200);
    const row = db(service).prepare("SELECT credit_usd, cost_usd FROM requests WHERE upstream = 'openrouter'").get();
    assert.deepEqual({ ...row }, { credit_usd: 0, cost_usd: 0.001 });
    assert.equal(service.calls.openRouter[0]!.body.model, MODEL);
    assert.equal((service.calls.openRouter[0]!.body.provider as Record<string, unknown>).allow_fallbacks, true);
  });
});



