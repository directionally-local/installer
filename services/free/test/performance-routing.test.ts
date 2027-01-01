import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, MODEL, type Service } from "./harness.js";
import { ConfigError, readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { measureKey, type ModelMeasure } from "../src/provider-store.js";
import { type ProviderSpend } from "../src/providers.js";
import { applyOverrides, parseSettingsUpdate, readOverrides } from "../src/runtime-config.js";
import {
  challengerBeats,
  evaluatePerformanceRouting,
  PERFORMANCE_EVAL_INTERVAL_MS,
  PERFORMANCE_SWITCH_EVALS,
  performanceEligible,
  rankPerformance,
  speedScore,
  type PerformanceCandidate,
  type PerformanceRoutingView,
} from "../src/performance-routing.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-781: performance-based provider routing for Standard DeepSeek. `performanceRouting` off
 * (the default) keeps today's firstChoicePercent routing byte for byte; on, the best measured
 * ready first-choice upstream (reliability first, then speed) is first for every caller, with
 * hysteresis on the active choice held in the Directory object.
 */

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { routeServing } = await import("../src/app.js");

const KIMI = "moonshotai/kimi-k3.1-pro";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "lum-test" };
const ALL_ON = {
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: `${MODEL},${KIMI}`,
  DEEPINFRA_API_KEY: "di-test",
  DEEPINFRA_STATUS: "on",
  AUTOLOOPS_API_KEY: "auto-test",
  AUTOLOOPS_STATUS: "on",
  AUTOLOOPS_MODELS: MODEL,
  AUTOLOOPS_CREDIT_USD: "1000",
  AUTOLOOPS_WEEKLY_CREDIT_USD: "1000",
  FIREWORKS_API_KEY: "fw-test",
};
const PERF_ON = { ...BASE_ENV, ...ALL_ON, PERFORMANCE_ROUTING: "true" };
const deepseek = modelById(MODEL)!;
const NO_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {} };
const ids = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);

interface Measurement {
  provider: string;
  success?: number | null;
  tps?: number | null;
  ttft?: number | null;
  count?: number;
  source?: "traffic" | "probes";
}

function measureOf(entry: Measurement): ModelMeasure {
  return {
    tokensPerSecond: entry.tps === undefined ? 100 : entry.tps,
    ttftMs: entry.ttft === undefined ? 200 : entry.ttft,
    successRate24h: entry.success === undefined ? 1 : entry.success,
    measuredAt: 1_760_000_000_000,
    sampleCount: entry.count ?? 25,
    source: entry.source ?? "traffic",
  };
}

function measuresFor(entries: Measurement[]): Record<string, ModelMeasure> {
  const out: Record<string, ModelMeasure> = {};
  for (const entry of entries) out[measureKey(MODEL, entry.provider, "luminal")] = measureOf(entry);
  return out;
}

type Gate = {
  creditUsedUsd: number;
  openaiCreditUsedUsd: number;
  providerSpend: ProviderSpend;
  recentlyOk?: ReadonlyArray<{ upstream: string; model: string }>;
  performance?: PerformanceRoutingView;
};

function gateWith(measures: Record<string, ModelMeasure>, active: Record<string, string> = {}, providerSpend: ProviderSpend = NO_SPEND): Gate {
  return { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend, performance: { measures, active } };
}

function route(config: ReturnType<typeof readFreeConfig>, gate: Gate, personId?: number, fast = false) {
  const served = routeServing(deepseek, gate, config, personId, fast);
  return served ? { provider: served.provider, backups: served.backups ?? [] } : undefined;
}

describe("Performance routing: settings", () => {
  it("is off by default, reads PERFORMANCE_ROUTING from env, and is a runtime flag", () => {
    assert.equal(readFreeConfig(BASE_ENV).performanceRouting, false);
    assert.equal(readFreeConfig(PERF_ON).performanceRouting, true);
    assert.equal(readFreeConfig({ ...BASE_ENV, PERFORMANCE_ROUTING: "false" }).performanceRouting, false);
    assert.throws(() => readFreeConfig({ ...BASE_ENV, PERFORMANCE_ROUTING: "maybe" }), ConfigError);
    assert.deepEqual(parseSettingsUpdate({ performanceRouting: true }), { changes: [{ key: "performanceRouting", value: true }] });
    assert.deepEqual(parseSettingsUpdate({ performanceRouting: null }), { changes: [{ key: "performanceRouting", value: undefined }] });
    for (const bad of ["true", 1, "yes", {}]) assert.ok("error" in parseSettingsUpdate({ performanceRouting: bad }), JSON.stringify(bad));
    const config = readFreeConfig(BASE_ENV);
    assert.equal(applyOverrides(config, readOverrides([{ key: "override:performanceRouting", value: "true" }])).performanceRouting, true);
    assert.deepEqual(readOverrides([{ key: "override:performanceRouting", value: '"yes"' }]), {});
  });
});

describe("Performance routing: scoring", () => {
  it("speedScore folds time to first token into a 1-second generation window", () => {
    assert.equal(speedScore({ tokensPerSecond: 100, ttftMs: 300 }), 76.92);
    assert.equal(speedScore({ tokensPerSecond: 120, ttftMs: 200 }), 100);
    assert.equal(speedScore({ tokensPerSecond: null, ttftMs: 200 }), null);
    assert.equal(speedScore({ tokensPerSecond: 0, ttftMs: 200 }), null);
    assert.equal(speedScore({ tokensPerSecond: 100, ttftMs: null }), null);
    // Faster tokens and lower time to first token both raise the score.
    assert.ok(speedScore({ tokensPerSecond: 150, ttftMs: 200 })! > speedScore({ tokensPerSecond: 100, ttftMs: 200 })!);
    assert.ok(speedScore({ tokensPerSecond: 100, ttftMs: 100 })! > speedScore({ tokensPerSecond: 100, ttftMs: 500 })!);
  });

  it("needs enough samples: traffic >= 20 requests, probes >= 3, and a success rate and speed", () => {
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", count: 20, source: "traffic" })), true);
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", count: 19, source: "traffic" })), false);
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", count: 3, source: "probes" })), true);
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", count: 2, source: "probes" })), false);
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", tps: null })), false);
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", ttft: null })), false);
    assert.equal(performanceEligible(measureOf({ provider: "deepinfra", success: null })), false);
    assert.equal(performanceEligible(undefined), false);
  });

  it("ranks reliability first, then speed, keeping unmeasured upstreams in their original order", () => {
    const measures = measuresFor([
      { provider: "openrelay", success: 0.95, tps: 300, ttft: 50 }, // fast, less reliable
      { provider: "deepinfra", success: 0.99, tps: 100, ttft: 200 },
      { provider: "luminal", success: 0.99, tps: 150, ttft: 150 },
    ]);
    assert.deepEqual(rankPerformance(["openrelay", "deepinfra", "luminal"], measures, deepseek), {
      eligible: ["luminal", "deepinfra", "openrelay"],
      unmeasured: [],
    });
    // Unmeasured (or under-sampled) upstreams never rank, and stay after the measured ones.
    const partial = measuresFor([
      { provider: "deepinfra", success: 0.99, tps: 100, ttft: 200 },
      { provider: "openrelay", success: 0.99, tps: 999, ttft: 10, count: 2, source: "probes" },
    ]);
    assert.deepEqual(rankPerformance(["openrelay", "deepinfra", "luminal"], partial, deepseek), {
      eligible: ["deepinfra"],
      unmeasured: ["openrelay", "luminal"],
    });
    assert.deepEqual(rankPerformance(["openrelay", "deepinfra", "luminal"], {}, deepseek), { eligible: [], unmeasured: ["openrelay", "deepinfra", "luminal"] });
  });

  it("challengerBeats: reliability first; equal reliability needs at least 15% more speed score", () => {
    const active = measureOf({ provider: "deepinfra", success: 0.99, tps: 100, ttft: 200 }); // speed score 83.33
    // Higher success wins even when slower.
    assert.equal(challengerBeats(measureOf({ provider: "luminal", success: 0.995, tps: 10, ttft: 1000 }), active), true);
    // Lower success never wins, however fast.
    assert.equal(challengerBeats(measureOf({ provider: "luminal", success: 0.98, tps: 999, ttft: 1 }), active), false);
    // Equal success: 14% faster is not enough, 15% is.
    assert.equal(challengerBeats(measureOf({ provider: "luminal", success: 0.99, tps: 114, ttft: 200 }), active), false);
    assert.equal(challengerBeats(measureOf({ provider: "luminal", success: 0.99, tps: 115, ttft: 200 }), active), true);
    assert.equal(challengerBeats(active, active), false);
  });

  it("hysteresis: a beating challenger needs 2 consecutive evaluations; an unready incumbent gives way at once", () => {
    const fast: PerformanceCandidate = { provider: "luminal", order: 0, measure: measureOf({ provider: "luminal", success: 0.99, tps: 200, ttft: 100 }) };
    const slow: PerformanceCandidate = { provider: "deepinfra", order: 1, measure: measureOf({ provider: "deepinfra", success: 0.99, tps: 100, ttft: 200 }) };
    const candidates = [fast, slow];
    // No incumbent yet: the best takes the active spot at once.
    const first = evaluatePerformanceRouting(candidates, { streak: 0 });
    assert.deepEqual([first.active, first.pending, first.streak], ["luminal", undefined, 0]);
    // Incumbent deepinfra, challenger luminal beats it: pending on evaluation 1, switched on evaluation 2.
    const one = evaluatePerformanceRouting(candidates, { active: "deepinfra", streak: 0 });
    assert.deepEqual([one.active, one.pending, one.streak], ["deepinfra", "luminal", 1]);
    const two = evaluatePerformanceRouting(candidates, { active: one.active, pending: one.pending, streak: one.streak });
    assert.deepEqual([two.active, two.pending, two.streak], ["luminal", undefined, 0]);
    assert.equal(PERFORMANCE_SWITCH_EVALS, 2);
    // A challenger that stops beating the incumbent resets the streak.
    const weak: PerformanceCandidate = { ...fast, measure: measureOf({ provider: "luminal", success: 0.99, tps: 110, ttft: 200 }) };
    const reset = evaluatePerformanceRouting([weak, slow], { active: "deepinfra", pending: "luminal", streak: 1 });
    assert.deepEqual([reset.active, reset.pending, reset.streak], ["deepinfra", undefined, 0]);
    // An incumbent that is no longer a candidate (stopped serving or lost its measure) is replaced at once.
    const replaced = evaluatePerformanceRouting([fast], { active: "deepinfra", streak: 0 });
    assert.deepEqual([replaced.active, replaced.pending, replaced.streak], ["luminal", undefined, 0]);
    // No candidates at all: no active first choice.
    const none = evaluatePerformanceRouting([], { active: "deepinfra", streak: 0 });
    assert.deepEqual([none.active, none.pending, none.streak], [undefined, undefined, 0]);
  });
});

describe("Performance routing: routeServing", () => {
  it("flag off: today's firstChoicePercent split, measures ignored", () => {
    const env = { ...BASE_ENV, ...ALL_ON, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "50" };
    const config = applyOverrides(readFreeConfig(env), { "percent.force.openrelay.deepseek-v4.1-flash-1214": true });
    const measures = measuresFor([{ provider: "luminal", success: 1, tps: 500, ttft: 50 }]);
    const plain = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: NO_SPEND };
    const firsts = new Set<string>();
    for (const id of ids(200)) {
      const served = route(config, gateWith(measures), id)!;
      assert.equal(served.provider === "autoloops", false);
      firsts.add(served.provider);
      assert.deepEqual(served, route(config, plain, id));
    }
    assert.deepEqual([...firsts].sort(), ["luminal", "openrelay"]);
  });

  it("flag on: the fastest healthy upstream wins for every eligible caller, backups in score order", () => {
    const config = readFreeConfig(PERF_ON);
    const measures = measuresFor([
      { provider: "openrelay", success: 0.99, tps: 100, ttft: 300 }, // 76.92
      { provider: "deepinfra", success: 0.99, tps: 120, ttft: 200 }, // 100
      { provider: "luminal", success: 0.99, tps: 150, ttft: 150 }, // 130.43
    ]);
    // Luminal (the model's own provider) has the best measured score and is first.
    for (const id of ids(50)) assert.deepEqual(route(config, gateWith(measures), id), { provider: "luminal", backups: ["deepinfra", "openrelay", "autoloops"] });
    // Even a caller without an id (availability checks) gets the same ranking.
    assert.deepEqual(route(config, gateWith(measures)), { provider: "luminal", backups: ["deepinfra", "openrelay", "autoloops"] });
    // The hardcoded share no longer applies: 100% Open Relay still routes to the best measured upstream.
    const split = applyOverrides(readFreeConfig({ ...PERF_ON, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" }), { "percent.force.openrelay.deepseek-v4.1-flash-1214": true });
    assert.equal(route(split, gateWith(measures), 7)!.provider, "luminal");
  });

  it("flag on: Open Relay first with Luminal and DeepInfra as backups in rank order", () => {
    const config = readFreeConfig(PERF_ON);
    const measures = measuresFor([
      { provider: "openrelay", success: 1, tps: 200, ttft: 100 }, // 181.82: best
      { provider: "luminal", success: 1, tps: 100, ttft: 200 }, // 83.33
      { provider: "deepinfra", success: 1, tps: 100, ttft: 400 }, // 71.43
    ]);
    assert.deepEqual(route(config, gateWith(measures), 1), { provider: "openrelay", backups: ["luminal", "deepinfra", "autoloops"] });
    // A different rank order puts DeepInfra ahead of Luminal.
    const swapped = measuresFor([
      { provider: "openrelay", success: 1, tps: 200, ttft: 100 },
      { provider: "luminal", success: 1, tps: 100, ttft: 400 },
      { provider: "deepinfra", success: 1, tps: 100, ttft: 200 },
    ]);
    assert.deepEqual(route(config, gateWith(swapped), 1), { provider: "openrelay", backups: ["deepinfra", "luminal", "autoloops"] });
  });

  it("flag on: a more reliable upstream beats a faster one", () => {
    const config = readFreeConfig(PERF_ON);
    const measures = measuresFor([
      { provider: "openrelay", success: 0.95, tps: 300, ttft: 50 },
      { provider: "deepinfra", success: 0.99, tps: 60, ttft: 300 },
    ]);
    // Luminal is ready but unmeasured: after the measured ones.
    assert.deepEqual(route(config, gateWith(measures), 1), { provider: "deepinfra", backups: ["openrelay", "autoloops", "luminal"] });
  });

  it("flag on: holds the active first choice from the Directory object while the ranking shifts (no flap)", () => {
    const config = readFreeConfig(PERF_ON);
    const measures = measuresFor([
      { provider: "deepinfra", success: 0.99, tps: 100, ttft: 200 }, // 83.33
      { provider: "luminal", success: 0.99, tps: 130, ttft: 100 }, // 118.18
      { provider: "openrelay", success: 0.99, tps: 90, ttft: 300 }, // 69.23
    ]);
    // deepinfra is the held active choice: it stays first; backups are the rest in score order.
    assert.deepEqual(route(config, gateWith(measures, { [MODEL]: "deepinfra" }), 1), { provider: "deepinfra", backups: ["luminal", "openrelay", "autoloops"] });
    // An active choice that lost its measure is never first: the best measured one is.
    assert.deepEqual(route(config, gateWith(measures, { [MODEL]: "fireworks" }), 1), { provider: "luminal", backups: ["deepinfra", "openrelay", "autoloops"] });
  });

  it("flag on: no eligible measure never puts a first-choice upstream first", () => {
    const config = readFreeConfig(PERF_ON);
    // No measure at all: Luminal first, every ready first-choice upstream as backup.
    assert.deepEqual(route(config, gateWith({}), 1), { provider: "luminal", backups: ["openrelay", "deepinfra", "autoloops"] });
    // Under-sampled probes (2) are not eligible either.
    const thin = measuresFor([
      { provider: "openrelay", count: 2, source: "probes", tps: 500, ttft: 50 },
      { provider: "deepinfra", count: 2, source: "probes", tps: 500, ttft: 50 },
      { provider: "luminal", count: 2, source: "probes", tps: 500, ttft: 50 },
    ]);
    assert.deepEqual(route(config, gateWith(thin), 1), { provider: "luminal", backups: ["openrelay", "deepinfra", "autoloops"] });
    // An active choice is not used either when nothing is eligible.
    assert.deepEqual(route(config, gateWith({}, { [MODEL]: "deepinfra" }), 1), { provider: "luminal", backups: ["openrelay", "deepinfra", "autoloops"] });
  });

  it("flag on: keeps credit, pause, weekly and per-model weekly limits", () => {
    const measures = measuresFor([
      { provider: "deepinfra", success: 1, tps: 500, ttft: 100 },
      { provider: "luminal", success: 0.99, tps: 100, ttft: 200 },
    ]);
    // Paused: not ready, never first even with the best measure.
    const paused = readFreeConfig({ ...PERF_ON, DEEPINFRA_STATUS: "paused" });
    assert.deepEqual(route(paused, gateWith(measures, { [MODEL]: "deepinfra" }), 1), { provider: "luminal", backups: ["openrelay", "autoloops"] });
    // Out of credit: not ready; a held active deepinfra gives way to the next.
    const broke: ProviderSpend = { usedUsd: { deepinfra: 1000 }, weekUsd: {} };
    assert.deepEqual(route(readFreeConfig(PERF_ON), gateWith(measures, { [MODEL]: "deepinfra" }, broke), 1), { provider: "luminal", backups: ["openrelay", "autoloops"] });
    // Weekly budget used: not ready.
    const spentWeek: ProviderSpend = { usedUsd: {}, weekUsd: { deepinfra: 25 } };
    assert.deepEqual(route(readFreeConfig(PERF_ON), gateWith(measures, {}, spentWeek), 1), { provider: "luminal", backups: ["openrelay", "autoloops"] });
    // DeepSeek's own weekly share of DeepInfra used up: not ready.
    const spentShare: ProviderSpend = { usedUsd: {}, weekUsd: {}, modelWeekUsd: { [`deepinfra:${MODEL}`]: 10 } };
    const share = applyOverrides(readFreeConfig(PERF_ON), { "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214": 10 });
    assert.deepEqual(route(share, gateWith(measures, {}, spentShare), 1), { provider: "luminal", backups: ["openrelay", "autoloops"] });
  });

  it("flag on: allowlisted pilot and Fast plans keep Fireworks first; other callers rank as usual", () => {
    const env = { ...PERF_ON, FIREWORKS_ALLOWLIST: "123" };
    const on = readFreeConfig(env);
    const off = readFreeConfig({ ...env, PERFORMANCE_ROUTING: "false" });
    const measures = measuresFor([{ provider: "luminal", success: 1, tps: 500, ttft: 50 }]);
    // Fast plan: Fireworks serves first, whatever the measures say.
    const fastOn = route(on, gateWith(measures), 999, true)!;
    assert.equal(fastOn.provider, "fireworks");
    assert.deepEqual(fastOn, route(off, gateWith({}), 999, true));
    // An allowlisted pilot person (not Fast) still starts on Fireworks.
    const pilotOn = route(on, gateWith(measures), 123, false)!;
    assert.equal(pilotOn.provider, "fireworks");
    assert.deepEqual(pilotOn, route(off, gateWith({}), 123, false));
    // Everyone else ranks by performance: Fireworks is not even a backup for them.
    assert.deepEqual(route(on, gateWith(measures), 999, false), { provider: "luminal", backups: ["openrelay", "deepinfra", "autoloops"] });
  });

  it("flag on: keeps cooldown failover and the context-length failover order (Open Relay first, DeepInfra next)", () => {
    const config = readFreeConfig(PERF_ON);
    const measures = measuresFor([
      { provider: "openrelay", success: 1, tps: 200, ttft: 100 }, // 181.82: best
      { provider: "deepinfra", success: 1, tps: 100, ttft: 400 }, // 71.43
      { provider: "luminal", success: 0.9, tps: 100, ttft: 400 },
    ]);
    assert.deepEqual(route(config, gateWith(measures), 1), { provider: "openrelay", backups: ["deepinfra", "luminal", "autoloops"] });
  });
});

// ─── End to end through the Directory object and the service ─────────────────

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function setProbes(service: Service, rows: Array<{ provider: string; tps: number; ttft: number; ok?: boolean }>): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const row of rows) insert.run(service.clock.now, row.provider, MODEL, row.ok === false ? 0 : 1, row.ttft, row.tps, 50, 0, row.ok === false ? "http_503" : null);
}

const EVAL_STEP = PERFORMANCE_EVAL_INTERVAL_MS + 61_000;
const advance = (service: Service) => {
  service.clock.now += EVAL_STEP;
};

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  // No GITHUB_CLIENT_* here: the harness's fake GitHub needs its own client id and secret.
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", PERFORMANCE_ROUTING: "true", ...ALL_ON, ...vars });
  const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  void admin;
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

let calls = 0;
// The tests advance the clock by more than a token's lifetime, so sign in again before each chat.
const chat = async (service: Service, _token: string) => {
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return service.request("POST", "/v1/chat/completions", { token, ip: `10.14.0.${++calls % 250}`, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
};

describe("Performance routing: Directory evaluation (integration)", () => {
  it("selects, holds the active choice across 2 evaluations, switches, demotes on a success drop, and shows it on /admin/providers", async () => {
    const { service, token } = await member();
    // Probes: DeepInfra is faster (83.33 vs 71.43 speed score), both 100% successful.
    setProbes(service, [
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "openrelay", tps: 100, ttft: 400 },
      { provider: "openrelay", tps: 100, ttft: 400 },
      { provider: "openrelay", tps: 100, ttft: 400 },
    ]);
    // Sign-in evaluated once before the probes existed; wait for the next evaluation window.
    advance(service);
    // First request after it: no incumbent yet, so the best measured upstream (DeepInfra) takes over at once.
    assert.equal((await chat(service, token)).status, 200);
    const row = () => dbOf(service).prepare("SELECT active, pending, streak, evaluated_at FROM performance_routing WHERE model = ?").get(MODEL) as Record<string, any>;
    assert.deepEqual({ active: row().active, pending: row().pending, streak: row().streak }, { active: "deepinfra", pending: null, streak: 0 });
    assert.equal((dbOf(service).prepare("SELECT upstream FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>).upstream, "deepinfra");

    // Open Relay becomes much faster (181.82 vs 83.33): evaluation 1 holds DeepInfra, sets the pending challenger.
    advance(service);
    setProbes(service, [
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "openrelay", tps: 200, ttft: 100 },
    ]);
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual({ active: row().active, pending: row().pending, streak: row().streak }, { active: "deepinfra", pending: "openrelay", streak: 1 });
    assert.equal((dbOf(service).prepare("SELECT upstream FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>).upstream, "deepinfra");

    // Evaluation 2 of the same challenger: the switch happens, and this request goes to Open Relay.
    advance(service);
    setProbes(service, [
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "openrelay", tps: 200, ttft: 100 },
    ]);
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual({ active: row().active, pending: row().pending, streak: row().streak }, { active: "openrelay", pending: null, streak: 0 });
    assert.equal((dbOf(service).prepare("SELECT upstream FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>).upstream, "openrelay");

    // Open Relay's success rate drops (1 of 3 probes ok): DeepInfra resumes as best, after 2 evaluations.
    advance(service);
    setProbes(service, [
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "openrelay", tps: 300, ttft: 100, ok: false },
      { provider: "openrelay", tps: 300, ttft: 100, ok: false },
      { provider: "openrelay", tps: 300, ttft: 100 },
    ]);
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual({ active: row().active, pending: row().pending, streak: row().streak }, { active: "openrelay", pending: "deepinfra", streak: 1 });
    advance(service);
    setProbes(service, [
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "deepinfra", tps: 100, ttft: 200 },
      { provider: "openrelay", tps: 300, ttft: 100, ok: false },
      { provider: "openrelay", tps: 300, ttft: 100, ok: false },
      { provider: "openrelay", tps: 300, ttft: 100 },
    ]);
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual({ active: row().active, pending: row().pending, streak: row().streak }, { active: "deepinfra", pending: null, streak: 0 });

    // Flap guard: Open Relay is 9% faster (90.91 vs 83.33) with equal success: never enough to switch.
    for (let evaluation = 0; evaluation < 2; evaluation++) {
      advance(service);
      setProbes(service, [
        { provider: "deepinfra", tps: 100, ttft: 200 },
        { provider: "deepinfra", tps: 100, ttft: 200 },
        { provider: "deepinfra", tps: 100, ttft: 200 },
        { provider: "openrelay", tps: 100, ttft: 100 },
        { provider: "openrelay", tps: 100, ttft: 100 },
        { provider: "openrelay", tps: 100, ttft: 100 },
      ]);
      assert.equal((await chat(service, token)).status, 200);
      assert.deepEqual({ active: row().active, pending: row().pending, streak: row().streak }, { active: "deepinfra", pending: null, streak: 0 });
    }

    // /admin/providers shows the inputs, scores, order and the active first choice.
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: await adminCookie(service) } })).json()) as {
      routing: {
        enabled: boolean;
        rules: Record<string, number>;
        models: Array<{ id: string; active: string; order: string[]; upstreams: Array<Record<string, any>> }>;
      };
    };
    assert.equal(view.routing.enabled, true);
    assert.equal(view.routing.rules.switchEvaluations, 2);
    const model = view.routing.models.find((entry) => entry.id === MODEL)!;
    assert.equal(model.active, "deepinfra");
    // Score order first (Open Relay 90.91, DeepInfra 83.33), then unmeasured upstreams in configured order.
    assert.deepEqual(model.order, ["openrelay", "deepinfra", "fireworks", "relace", "autoloops", "inferact", "openrouter", "luminal"]);
    const deepinfra = model.upstreams.find((upstream) => upstream.provider === "deepinfra")!;
    assert.deepEqual(
      { tokensPerSecond: deepinfra.tokensPerSecond, ttftMs: deepinfra.ttftMs, successRate24h: deepinfra.successRate24h, sampleCount: deepinfra.sampleCount, source: deepinfra.source, speedScore: deepinfra.speedScore, eligible: deepinfra.eligible, usable: deepinfra.usable },
      { tokensPerSecond: 100, ttftMs: 200, successRate24h: 1, sampleCount: 3, source: "probes", speedScore: 83.33, eligible: true, usable: true },
    );
    const luminal = model.upstreams.find((upstream) => upstream.provider === "luminal")!;
    assert.deepEqual({ eligible: luminal.eligible, sampleCount: luminal.sampleCount, speedScore: luminal.speedScore }, { eligible: false, sampleCount: null, speedScore: null });
  });

  it("flag on: Open Relay first fails over a too-long prompt to DeepInfra (next in score order), not Luminal", async () => {
    const { service, token } = await member();
    setProbes(service, [
      { provider: "openrelay", tps: 200, ttft: 100 }, // 181.82: best
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "deepinfra", tps: 100, ttft: 400 }, // 71.43
      { provider: "deepinfra", tps: 100, ttft: 400 },
      { provider: "deepinfra", tps: 100, ttft: 400 },
    ]);
    service.setOpenRelay(() => Response.json({ error: { message: "prompt too long", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 }));
    advance(service);
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    const rows = dbOf(service).prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
    assert.deepEqual(rows.map((entry) => [entry.upstream, entry.status]), [["openrelay", "upstream_context"], ["deepinfra", "ok"]]);
    assert.equal(service.calls.autoloops.length, 0);
    assert.equal(service.calls.luminal.length, 0);
  });

  it("flag on: Open Relay first fails over a too-long prompt to the next ready upstream (Autoloops unmeasured, then Luminal) when DeepInfra is paused", async () => {
    const { service, token } = await member({ DEEPINFRA_STATUS: "paused" });
    setProbes(service, [
      { provider: "openrelay", tps: 200, ttft: 100 }, // 181.82: best
      { provider: "openrelay", tps: 200, ttft: 100 },
      { provider: "openrelay", tps: 200, ttft: 100 },
    ]);
    service.setOpenRelay(() => Response.json({ error: { message: "prompt too long", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 }));
    advance(service);
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    const rows = dbOf(service).prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
    // ENG-1152: Autoloops is an ordinary hidden first-choice upstream now (before Inferact, after
    // Relace in DeepSeek's firstChoice order), so it is the next unmeasured backup after the
    // measured Open Relay, ahead of Luminal.
    assert.deepEqual(rows.map((entry) => [entry.upstream, entry.status]), [["openrelay", "upstream_context"], ["autoloops", "ok"]]);
    assert.equal(service.calls.deepinfra.length, 0);
  });
});
