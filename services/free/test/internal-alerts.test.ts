import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, NOW } from "./harness.js";
import { readFreeConfig, type FreeConfig } from "../src/config.js";
import { FREE_MODELS, modelById } from "../src/models.js";
import { weeklyBudgets, type ModelAvailability } from "../src/internal-alerts.js";
import { modelKey, modelSpendKey, registryRoute, type ProviderSpend } from "../src/providers.js";
import { weekStart, WEEK_MS, DAY_MS } from "../src/week.js";
import { policyOf } from "../src/queue.js";
const { modelAvailability, runInternalAlerts, runUpstreamSafety, routeServing } = await import("../src/app.js");

const glm = FREE_MODELS.find((m) => m.line === "glm")!;
const empty = (): ProviderSpend => ({ usedUsd: {}, weekUsd: {}, modelWeekUsd: {} });
const gate = (spend = empty()) => ({ creditUsedUsd: spend.usedUsd.luminal ?? 0, openaiCreditUsedUsd: spend.usedUsd.openai ?? 0, providerSpend: spend });
function config(): FreeConfig {
  return { ...readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), GITHUB_CLIENT_ID: "test-client", GITHUB_CLIENT_SECRET: "sk_test_dummy" }), openRouterApiKey: undefined, openaiApiKey: undefined, luminalApiKey: undefined,
    openrelayApiKey: "sk_test_dummy", deepinfraApiKey: "sk_test_dummy",
    "providerStatus.openrelay": "on", "providerStatus.deepinfra": "on",
    "providerModels.openrelay": [glm.id], "providerModels.deepinfra": [glm.id],
    "providerCredit.openrelay": 100, "providerCredit.deepinfra": 100,
    "providerWeeklyCredit.openrelay": 10, "providerWeeklyCredit.deepinfra": 10,
  };
}
const view = (c: FreeConfig, spend = empty(), id = glm.id) => modelAvailability(c, gate(spend)).find((m) => m.model === id)!;
function record(upstream: "openrelay" | "luminal" | "openai" | "openrouter" | "fireworks", usd: number, at = NOW) {
  return { githubId: 7, isAdmin: false, at, model: glm.id, promptTokens: 1, completionTokens: 0, cachedTokens: 0, chargedTokens: 1, costUsd: usd, status: "ok", latencyMs: 1, upstream, creditUsd: usd };
}

describe("ENG-821 routing eligibility alerts", () => {
  it("dedupes incidents and recovery, and rearms the next incident", async () => {
    const service = await createService();
    const dir = service.directory();
    const model: ModelAvailability = { model: glm.id, name: glm.name, usable: false, detail: "openrelay: no_key; deepinfra: paused" };
    const send = (usable: boolean) => dir.internalRoutingAlerts(NOW, [{ ...model, usable }], []);
    assert.equal((await send(false)).length, 1);
    assert.deepEqual(await send(false), []);
    const recovered = await send(true);
    assert.equal(recovered.length, 1);
    assert.match(recovered[0]!.subject, /restored/);
    assert.deepEqual(await send(true), []);
    assert.equal((await send(false)).length, 1);
  });

  it("uses real keys, credit, budgets, model shares and pauses; one usable upstream is enough", () => {
    const c = config();
    assert.equal(view(c).usable, true);
    c.openrelayApiKey = undefined;
    assert.equal(view(c).usable, true, "DeepInfra remains usable");
    c.deepinfraApiKey = undefined;
    assert.equal(view(c).usable, false, "missing keys do not hide an enabled model");
    c.deepinfraApiKey = "sk_test_dummy";
    assert.equal(view(c, { usedUsd: { deepinfra: 100 }, weekUsd: {} }).usable, false);
    assert.equal(view(c, { usedUsd: {}, weekUsd: { deepinfra: 10 } }).usable, false);
    const shareKey = "modelWeeklyCredit.deepinfra." + modelKey(glm);
    const withShare = { ...c, [shareKey]: 2 };
    assert.equal(view(withShare, { usedUsd: {}, weekUsd: {}, modelWeekUsd: { [modelSpendKey("deepinfra", glm.id)]: 2 } }).usable, false);
    c["providerStatus.deepinfra"] = "paused";
    assert.equal(view(c).usable, false);
    c["providerStatus.deepinfra"] = "on";
    assert.equal(view(c).usable, true);
  });

  it("does not turn a person's cap or plan refusal into a global outage", () => {
    const c = config();
    assert.equal(registryRoute(c, glm, empty(), 999).block, "person_cap");
    assert.equal(view(c).usable, true);
    c["providerPlans.deepinfra"] = "pro";
    c["providerOptIn.deepinfra"] = true;
    assert.equal(view(c).usable, true);
  });

  it("preserves the actual cross-model fallback and excludes deliberately disabled models", () => {
    const c = config();
    c["providerWeeklyCredit.openrelay"] = 0;
    c["providerWeeklyCredit.deepinfra"] = 0;
    c.luminalApiKey = "sk_test_dummy";
    assert.equal(view(c).usable, true, "budget exhaustion falls back to DeepSeek");
    assert.match(view(c).detail, /fallback/);
    c["providerModels.openrelay"] = [];
    c["providerModels.deepinfra"] = [];
    assert.equal(view(c), undefined);
  });

  it("does not discard a zero-percent first-choice upstream that is still a usable backup", () => {
    const c = config();
    c["providerModels.openrelay"] = [MODEL];
    c["providerModels.deepinfra"] = [];
    assert.equal(routeServing(modelById(MODEL)!, gate(), c)?.provider, "openrelay");
    assert.equal(view(c, empty(), MODEL).usable, true);
  });

  it("checks the Ultra Fast product as its own Fast route, never as Standard Luminal", () => {
    const c = config();
    c.luminalApiKey = "sk_test_dummy";
    const ultra = FREE_MODELS.find((m) => m.ultraFastOnly)!;
    c.fireworksApiKey = undefined;
    assert.equal(view(c, empty(), ultra.id).usable, false);
    c.fireworksApiKey = "sk_test_dummy";
    assert.equal(view(c, empty(), ultra.id).usable, true);
  });

  it("delivers and dedupes the scheduled observations through the real Directory", async () => {
    const service = await createService({ OPENROUTER_API_KEY: "", LUMINAL_API_KEY: "", OPENAI_API_KEY: "", ALERT_WEBHOOK_URL: "https://alerts.test/hook" });
    const fetcher: typeof fetch = async () => new Response("ok");
    // The supplied fetcher observes outgoing alerts without any network request.
    const texts: string[] = [];
    const capture: typeof fetch = async (_input, init) => { texts.push(String(init?.body)); return fetcher(_input, init); };
    await runInternalAlerts(service.env as never, capture, () => NOW);
    assert.ok(texts.some((t) => t.includes("zero usable providers")));
    const count = texts.length;
    await runInternalAlerts(service.env as never, capture, () => NOW + 1);
    assert.equal(texts.length, count);
  });
});

describe("ENG-821 weekly credit alerts", () => {
  it("alerts at 80/100 once, rearms for a cap change and UTC Monday, and ignores unset/zero caps", async () => {
    const service = await createService();
    const dir = service.directory();
    const budget = { key: "openrelay", name: "Open Relay", capUsd: 10, usedUsd: 7.99 };
    const send = (usedUsd: number, capUsd = 10, at = NOW) => dir.internalRoutingAlerts(at, [], [{ ...budget, usedUsd, capUsd }]);
    assert.deepEqual(await send(7.99), []);
    assert.match((await send(8))[0]!.subject, /80%/);
    assert.deepEqual(await send(9), []);
    assert.match((await send(10))[0]!.subject, /100%/);
    assert.deepEqual(await send(20), []);
    assert.match((await send(20, 20))[0]!.subject, /100%/);
    assert.deepEqual(await send(20, 0), []);
    assert.deepEqual(await send(0, 10, weekStart(NOW) + WEEK_MS), []);
    assert.match((await send(8, 10, weekStart(NOW) + WEEK_MS))[0]!.subject, /80%/);
  });

  it("recovers an unavailable model when the actual weekly ledger resets on UTC Monday", async () => {
    const service = await createService();
    const dir = service.directory();
    const c = config();
    c.openrelayApiKey = undefined;
    c["providerWeeklyCredit.deepinfra"] = 10;
    await dir.recordRequest({ ...record("openrelay", 10), upstream: "deepinfra" });
    const before = (await dir.gate(NOW)).providerSpend;
    assert.equal(view(c, before).usable, false);
    assert.equal((await dir.internalRoutingAlerts(NOW, [view(c, before)], [])).length, 1);
    const monday = weekStart(NOW) + WEEK_MS;
    const after = (await dir.gate(monday)).providerSpend;
    assert.equal(view(c, after).usable, true);
    const recovery = await dir.internalRoutingAlerts(monday, [view(c, after)], []);
    assert.equal(recovery.length, 1);
    assert.match(recovery[0]!.subject, /restored/);
    assert.deepEqual(await dir.internalRoutingAlerts(monday, [view(c, after)], []), []);
  });

  it("uses non-admin provider/model spend (including paid), separately from lifetime credit", async () => {
    const service = await createService();
    const dir = service.directory();
    await dir.recordRequest(record("openrelay", 6));
    await dir.recordRequest({ ...record("openrelay", 2), paid: true });
    await dir.recordRequest({ ...record("openrelay", 20), isAdmin: true });
    await dir.recordProbe({ at: NOW, provider: "openrelay", model: glm.id, ok: true, ttftMs: 1, tokensPerSecond: 1, completionTokens: 1, costUsd: 3, error: null });
    const spend = (await dir.gate(NOW)).providerSpend;
    const c = { ...config(), ["modelWeeklyCredit.openrelay." + modelKey(glm)]: 10 };
    const budgets = weeklyBudgets(c, spend).filter((b) => b.key === "openrelay" || b.key === "openrelay:" + modelKey(glm));
    assert.equal(budgets.length, 2);
    assert.ok(budgets.every((b) => b.usedUsd === 8));
    assert.equal(spend.usedUsd.openrelay, 31, "probes count to lifetime credit, not user weekly budgets");
    const alerts = await dir.internalRoutingAlerts(NOW, [], budgets);
    assert.equal(alerts.length, 2);
    assert.ok(alerts.every((a: { subject: string }) => a.subject.includes("80%")));
    assert.deepEqual(await dir.internalRoutingAlerts(NOW, [], budgets), []);
    const next = (await dir.gate(weekStart(NOW) + WEEK_MS)).providerSpend;
    assert.ok(weeklyBudgets(c, next).filter((b) => b.key.startsWith("openrelay")).every((b) => b.usedUsd === 0));
  });
});

describe("ENG-821 timeout reporting and accounting", () => {
  it("names the actual weekly provider in queue alerts, not always Luminal", async () => {
    const service = await createService({ OPENAI_API_KEY: "sk_test_dummy", PRIMARY_UPSTREAM: "openai", OPENAI_WEEKLY_CREDIT_USD: "10" });
    const dir = service.directory();
    await dir.recordRequest(record("openai", 8));
    const alert = await dir.queueStartedAlert(NOW, policyOf(readFreeConfig(service.env)));
    assert.ok(alert.text.includes("weekly OpenAI credit budget"));
    assert.ok(!alert.text.includes("Luminal"));
  });

  it("reports our first-byte timeouts apart from provider failures without changing safety counts", async () => {
    const service = await createService({ ALERT_WEBHOOK_URL: "https://alerts.test/hook" });
    const dir = service.directory();
    for (let i = 0; i < 20; i++) await dir.recordRequest({ ...record("openrelay", 0), model: MODEL, status: i < 5 ? "upstream_timeout" : i < 8 ? "upstream_error" : "ok", upstreamOutcome: i < 5 ? "timeout" : i < 8 ? "error" : "ok", upstreamError: i < 8 });
    const rows = await dir.upstreamFailureBreakdown(NOW);
    assert.deepEqual(rows.map((r: { upstream: string; model: string; timeouts: number; providerFailures: number }) => ({ ...r })), [{ upstream: "openrelay", model: MODEL, timeouts: 5, providerFailures: 3 }]);
    const safety = await dir.checkUpstreamSafety(NOW);
    assert.equal(safety.decisions[0]!.failures, 8, "Kai's existing inclusive failure counting is unchanged");
    const posts: string[] = [];
    await runUpstreamSafety(service.env as never, async (_input, init) => { posts.push(String(init?.body)); return new Response("ok"); }, () => NOW);
    assert.ok(posts.some((p) => p.includes("our first-byte timeouts: 5; provider failures/rate limits: 3")));
  });

  it("includes every provider in daily free credit, not admin or paid credit, with separate balances", async () => {
    const service = await createService();
    const dir = service.directory();
    const yesterday = Math.floor(NOW / DAY_MS) * DAY_MS - DAY_MS + 1000;
    for (const upstream of ["openai", "luminal", "openrelay", "fireworks"] as const) {
      await dir.recordRequest(record(upstream, 2, yesterday));
      await dir.recordRequest({ ...record(upstream, 3, yesterday), isAdmin: true });
      await dir.recordRequest({ ...record(upstream, 4, yesterday), paid: true });
    }
    const digest = await dir.dailyDigest(NOW, policyOf(readFreeConfig(service.env)), false);
    assert.ok(digest);
    assert.ok(digest.text.includes("Free credit spent (all providers): $8"));
    for (const provider of ["OpenAI", "Luminal", "Open Relay", "Fireworks"]) {
      assert.match(digest.text, new RegExp(provider + " free credit spent: \\$2"));
      assert.ok(digest.text.includes(provider + " credit left:"));
    }
    assert.ok(digest.text.includes("Luminal free credit spent: $2 of the $250 weekly Luminal credit budget"));
  });
});
