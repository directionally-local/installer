import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { measureKey } from "../src/provider-store.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import {
  APPROXIMATE_QUALITY_NOTE,
  PER_ATTEMPT_QUALITY_NOTE,
  buildApproximateSelectorMetrics,
  buildPerAttemptSelectorMetrics,
  buildSelectorCosts,
  compareSelectorWithOrder,
  evaluateSelectorTier,
  selectorEvidence,
  selectorMeasureKey,
  selectorRules,
  type SelectorCandidate,
  type SelectorCost,
  type SelectorDwellState,
  type SelectorMetricsView,
  type SelectorProbeRow,
  type SelectorAttemptRow,
  type SelectorRequestRow,
  type SelectorRules,
  type SelectorUpstreamMetrics,
  type SelectorWindowStats,
} from "../src/routing-selector.js";
import { SPEED_TIERS, type SpeedTier } from "../src/tiered-speed-routing.js";

/**
 * ENG-815: one-minute adaptive routing selector in shadow mode for Standard DeepSeek. Pure
 * decision tests plus Directory/service integration: shadow only, never changes routing.
 */

const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "sk_test_dummy" };
const ALL_ON = {
  OPENRELAY_API_KEY: "sk_test_dummy",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "sk_test_dummy",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "sk_test_dummy",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "sk_test_dummy",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "sk_test_dummy",
};
const PAID_ENV = { OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", TIERED_SPEED_ROUTING: "true", ...ALL_ON, LUMINAL_CREDIT_USD: "0" };
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function stats(tps: number | null, extra: Partial<SelectorWindowStats> = {}): SelectorWindowStats {
  return {
    trafficAttempts: tps === null ? 0 : 10,
    trafficFailures: 0,
    trafficSpeedSamples: tps === null ? 0 : 3,
    trafficTokensPerSecond: tps,
    trafficTtftMs: tps === null ? null : 200,
    trafficNewestAt: tps === null ? null : NOW - 1000,
    okProbes: 0,
    probeFailures: 0,
    probeTokensPerSecond: null,
    probeTtftMs: null,
    probeNewestAt: null,
    ...extra,
  };
}

interface MetricEntry {
  tps: number | null;
  cost?: number | null;
  basis?: "provider_billed" | "none";
  recent?: Partial<SelectorWindowStats>;
  baseline?: Partial<SelectorWindowStats>;
}

function metricsFor(entries: Record<string, MetricEntry>, now = NOW): SelectorMetricsView {
  const upstreams: Record<string, SelectorUpstreamMetrics> = {};
  const costs: Record<string, SelectorCost> = {};
  for (const [provider, entry] of Object.entries(entries)) {
    const key = selectorMeasureKey(MODEL, provider, "luminal");
    upstreams[key] = {
      model: MODEL,
      provider,
      quality: "approximate",
      recent: stats(entry.tps, entry.recent),
      baseline: stats(entry.tps, entry.baseline),
    };
    if (entry.cost !== undefined || entry.basis !== undefined) {
      costs[key] = {
        perMillionRealUsd: entry.cost ?? null,
        basis: entry.basis ?? (entry.cost != null ? "provider_billed" : "none"),
        listEstimatePerMillionRealUsd: null,
        realTokens: 2_000_000,
        windowMs: DAY,
      };
    }
  }
  return {
    quality: "approximate",
    note: APPROXIMATE_QUALITY_NOTE,
    now,
    recentWindowMs: 300_000,
    baselineWindowMs: 1_800_000,
    upstreams,
    costs,
  };
}

function candidates(...providers: string[]): SelectorCandidate[] {
  return providers.map((provider, order) => ({ provider: provider as SelectorCandidate["provider"], usable: true, order }));
}

const rules = selectorRules(readFreeConfig(BASE_ENV));

describe("Routing selector: rules", () => {
  it("defaults and overrides from config partials, with clamps", () => {
    const defaults = selectorRules(readFreeConfig(BASE_ENV));
    assert.equal(defaults.recentWindowMs, 300_000);
    assert.equal(defaults.baselineWindowMs, 1_800_000);
    assert.equal(defaults.minRecentSamples, 3);
    assert.equal(defaults.minBaselineSamples, 3);
    assert.equal(defaults.minSuccessPercent, 80);
    assert.equal(defaults.minReliabilityAttempts, 5);
    assert.equal(defaults.maxSampleAgeMs, 1_800_000);
    assert.equal(defaults.evaluationIntervalMs, 60_000);
    assert.equal(defaults.switchEvaluations, 2);
    assert.deepEqual(defaults.minTokensPerSecond, { internal: 300, paid: 200, free: 60 });
    assert.deepEqual(defaults.targetTokensPerSecond, { internal: 300, paid: 300, free: 60 });
    assert.deepEqual(defaults.excludeFromFirstFree, ["inferact", "relace", "fireworks"]);

    const overridden = selectorRules(
      readFreeConfig({
        ...BASE_ENV,
        SELECTOR_RECENT_WINDOW_MS: "120000",
        SELECTOR_BASELINE_WINDOW_MS: "600000",
        SELECTOR_MIN_RECENT_SAMPLES: "2",
        SELECTOR_MIN_BASELINE_SAMPLES: "4",
        SELECTOR_MIN_SUCCESS_PERCENT: "90",
        SELECTOR_MIN_RELIABILITY_ATTEMPTS: "6",
        SELECTOR_MAX_SAMPLE_AGE_MS: "900000",
        SELECTOR_EVALUATION_INTERVAL_MS: "30000",
      }),
    );
    assert.equal(overridden.recentWindowMs, 120_000);
    assert.equal(overridden.baselineWindowMs, 600_000);
    assert.equal(overridden.minRecentSamples, 2);
    assert.equal(overridden.minBaselineSamples, 4);
    assert.equal(overridden.minSuccessPercent, 90);
    assert.equal(overridden.minReliabilityAttempts, 6);
    assert.equal(overridden.maxSampleAgeMs, 900_000);
    assert.equal(overridden.evaluationIntervalMs, 30_000);

    // Recent window clamps to [1, baselineWindowMs]; baseline clamps to >= 60000.
    const clamped = selectorRules({ selectorRecentWindowMs: 9_999_999, selectorBaselineWindowMs: 600_000 } as Partial<ReturnType<typeof readFreeConfig>>);
    assert.equal(clamped.recentWindowMs, 600_000);
    assert.equal(clamped.baselineWindowMs, 600_000);
    const tinyBaseline = selectorRules({ selectorBaselineWindowMs: 1000 } as Partial<ReturnType<typeof readFreeConfig>>);
    assert.equal(tinyBaseline.baselineWindowMs, 60_000);
    assert.equal(tinyBaseline.recentWindowMs, 60_000);
  });
});

describe("Routing selector: paid tier ordering", () => {
  it("target band before min band; cheaper provider_billed cost first inside a band; unknown cost after known", () => {
    const metrics = metricsFor({
      inferact: { tps: 890, cost: 0.0066 },
      relace: { tps: 370, cost: 0.003 },
      openrelay: { tps: 220, cost: 0.001 },
    });
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace", "openrelay"),
      metrics,
    });
    assert.equal(decision.first, "relace");
    assert.deepEqual(decision.backups, ["inferact", "openrelay"]);
    assert.ok(decision.reasons.includes("cost"));
    assert.equal(decision.candidates.find((c) => c.provider === "relace")!.role, "first");
    assert.equal(decision.candidates.find((c) => c.provider === "inferact")!.role, "backup");
    assert.equal(decision.candidates.find((c) => c.provider === "openrelay")!.band, "min");

    // Unknown cost (basis none) ranks after a known provider_billed cost even when faster.
    const unknown = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: metricsFor({
        inferact: { tps: 900, cost: null, basis: "none" },
        relace: { tps: 350, cost: 0.004 },
      }),
    });
    assert.equal(unknown.first, "relace");
    assert.equal(unknown.candidates.find((c) => c.provider === "inferact")!.costBasis, "none");
  });

  it("speed breaks equal-cost ties; priority then order break remaining ties", () => {
    const speedTie = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: metricsFor({
        inferact: { tps: 400, cost: 0.005 },
        relace: { tps: 500, cost: 0.005 },
      }),
    });
    assert.equal(speedTie.first, "relace");
    assert.ok(speedTie.reasons.includes("speed"));

    const priorityTie = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("relace", "inferact"),
      metrics: metricsFor({
        relace: { tps: 400, cost: 0.005 },
        inferact: { tps: 400, cost: 0.005 },
      }),
    });
    assert.equal(priorityTie.first, "inferact");
    assert.ok(priorityTie.reasons.includes("priority"));

    const orderTie = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("deepinfra", "openrelay"),
      metrics: metricsFor({
        deepinfra: { tps: 400, cost: 0.005 },
        openrelay: { tps: 400, cost: 0.005 },
      }),
    });
    assert.equal(orderTie.first, "deepinfra");
    assert.ok(orderTie.reasons.includes("order"));
  });
});

describe("Routing selector: cost never lifts an under-floor provider", () => {
  it("below-floor cheapest provider is not first; qualified provider wins; below provider is an emergency backup", () => {
    const metrics = metricsFor({
      openrelay: { tps: 150, cost: 0.001 },
      inferact: { tps: 250, cost: 0.005 },
      relace: { tps: 220, cost: 0.004 },
    });
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("openrelay", "inferact", "relace"),
      metrics,
      previousStates: { openrelay: { below: true, streak: 0 } },
    });
    // Both qualified providers clear the paid floor in the same band; the cheaper billed cost wins (relace 0.004 < inferact 0.005) even though inferact is faster.
    assert.equal(decision.first, "relace");
    assert.deepEqual(decision.backups, ["inferact", "openrelay"]);
    assert.ok(decision.reasons.includes("cost"));
    const openrelay = decision.candidates.find((c) => c.provider === "openrelay")!;
    assert.equal(openrelay.band, "below");
    assert.equal(openrelay.role, "emergency");
    assert.equal(openrelay.reason, "below_floor");
    assert.ok(decision.reasons.includes("below_floor:openrelay"));
  });

  it("with only below-floor providers, the best measured emergency is first", () => {
    const metrics = metricsFor({
      openrelay: { tps: 150, cost: 0.001 },
      inferact: { tps: 180, cost: 0.005 },
    });
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("openrelay", "inferact"),
      metrics,
      previousStates: { openrelay: { below: true, streak: 0 }, inferact: { below: true, streak: 0 } },
    });
    assert.equal(decision.first, "inferact");
    assert.deepEqual(decision.backups, ["openrelay"]);
    assert.ok(decision.reasons.includes("emergency_fallback"));
  });
});

describe("Routing selector: hysteresis", () => {
  it("first below-floor evaluation does not demote; second demotes; recovery takes two above evaluations", () => {
    const slow = metricsFor({
      inferact: { tps: 100 },
      relace: { tps: 400 },
    });
    const first = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: slow,
    });
    assert.deepEqual(first.states.inferact, { below: false, streak: 1 });
    assert.equal(first.candidates.find((c) => c.provider === "inferact")!.below, false);
    assert.equal(first.first, "relace");

    const second = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: slow,
      previousStates: first.states,
    });
    assert.deepEqual(second.states.inferact, { below: true, streak: 0 });
    const demoted = second.candidates.find((c) => c.provider === "inferact")!;
    assert.equal(demoted.role, "emergency");
    assert.equal(second.first, "relace");

    const fast = metricsFor({ inferact: { tps: 400 }, relace: { tps: 400 } });
    const upOne = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: fast,
      previousStates: second.states,
    });
    assert.deepEqual(upOne.states.inferact, { below: true, streak: 1 });
    const upTwo = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: fast,
      previousStates: upOne.states,
    });
    assert.deepEqual(upTwo.states.inferact, { below: false, streak: 0 });
  });

  it("a single slow sample among >= 3 recent samples does not drop the median under the floor", () => {
    const requests: SelectorRequestRow[] = [
      { at: NOW - 60_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 500 },
      { at: NOW - 50_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 500 },
      { at: NOW - 40_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 5200, completionTokens: 500 },
    ];
    const metrics = buildApproximateSelectorMetrics({ now: NOW, rules, requests, probes: [] });
    const evidence = selectorEvidence(metrics.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")], NOW, rules);
    assert.equal(evidence.tokensPerSecond, 500);
    assert.equal(evidence.samples, 3);
    const decision = evaluateSelectorTier({ modelId: MODEL, tier: "paid", rules, candidates: candidates("inferact"), metrics });
    assert.equal(decision.candidates[0]!.band, "target");
    assert.equal(decision.first, "inferact");
  });
});

describe("Routing selector: windows and staleness", () => {
  it("recent 5-min window beats the 30-min baseline; thin recent falls back to baseline", () => {
    const recentWins = metricsFor({
      inferact: { tps: 100, recent: { trafficSpeedSamples: 3, trafficTokensPerSecond: 100 }, baseline: { trafficSpeedSamples: 6, trafficTokensPerSecond: 500 } },
    });
    const recentEvidence = selectorEvidence(recentWins.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")], NOW, rules);
    assert.equal(recentEvidence.window, "recent");
    assert.equal(recentEvidence.tokensPerSecond, 100);

    const thinRecent = metricsFor({
      inferact: { tps: 100, recent: { trafficSpeedSamples: 2, trafficTokensPerSecond: 100 }, baseline: { trafficSpeedSamples: 3, trafficTokensPerSecond: 500 } },
    });
    const baselineEvidence = selectorEvidence(thinRecent.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")], NOW, rules);
    assert.equal(baselineEvidence.window, "baseline");
    assert.equal(baselineEvidence.tokensPerSecond, 500);
  });

  it("stale baseline is returned with stale true, not fresh, unmeasured and not first", () => {
    const staleAt = NOW - 2_000_000;
    const metrics = metricsFor({
      inferact: {
        tps: 500,
        recent: { trafficSpeedSamples: 0, trafficTokensPerSecond: null, trafficNewestAt: null },
        baseline: { trafficSpeedSamples: 3, trafficTokensPerSecond: 500, trafficNewestAt: staleAt },
      },
      relace: { tps: 300 },
    });
    const evidence = selectorEvidence(metrics.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")], NOW, rules);
    assert.equal(evidence.stale, true);
    assert.equal(evidence.tokensPerSecond, 500);
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics,
    });
    const inferact = decision.candidates.find((c) => c.provider === "inferact")!;
    assert.equal(inferact.band, "unmeasured");
    assert.equal(inferact.role, "unmeasured");
    assert.equal(inferact.reason, "stale_measure");
    assert.equal(decision.first, "relace");
    assert.ok(decision.reasons.includes("unmeasured:inferact"));
  });
});

describe("Routing selector: reliability gate", () => {
  it("baseline traffic 10 attempts 4 failures is unreliable; 10 attempts 1 failure is reliable", () => {
    const unreliable = metricsFor({
      inferact: { tps: 400, baseline: { trafficAttempts: 10, trafficFailures: 4 } },
      relace: { tps: 300, baseline: { trafficAttempts: 10, trafficFailures: 1 } },
    });
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: unreliable,
    });
    const inferact = decision.candidates.find((c) => c.provider === "inferact")!;
    assert.equal(inferact.evidence.successRate, 0.6);
    assert.equal(inferact.band, "unreliable");
    assert.equal(inferact.role, "emergency");
    assert.equal(inferact.reason, "unreliable");
    assert.equal(decision.first, "relace");
    assert.ok(decision.reasons.includes("unreliable:inferact"));

    const reliable = metricsFor({
      inferact: { tps: 400, baseline: { trafficAttempts: 10, trafficFailures: 1 } },
      relace: { tps: 300, baseline: { trafficAttempts: 10, trafficFailures: 1 } },
    });
    const ok = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: reliable,
    });
    assert.equal(ok.candidates.find((c) => c.provider === "inferact")!.evidence.successRate, 0.9);
    assert.equal(ok.candidates.find((c) => c.provider === "inferact")!.band, "target");
    assert.equal(ok.first, "inferact");
  });
});

describe("Routing selector: free tier", () => {
  it("cash provider never first while a prepaid provider qualifies; only cash may be first; nothing usable gives undefined", () => {
    const metrics = metricsFor({
      inferact: { tps: 500, cost: 0.001 },
      openrelay: { tps: 100, cost: 0.01 },
    });
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "free",
      rules,
      candidates: candidates("inferact", "openrelay"),
      metrics,
    });
    assert.equal(decision.first, "openrelay");
    const inferact = decision.candidates.find((c) => c.provider === "inferact")!;
    assert.equal(inferact.excluded, true);
    assert.equal(inferact.role, "emergency");
    assert.equal(inferact.reason, "excluded_free");
    assert.ok(decision.reasons.includes("excluded_free:inferact"));

    const onlyCash = evaluateSelectorTier({
      modelId: MODEL,
      tier: "free",
      rules,
      candidates: candidates("inferact"),
      metrics,
    });
    assert.equal(onlyCash.first, "inferact");
    assert.equal(onlyCash.candidates[0]!.role, "first");

    const nothing = evaluateSelectorTier({
      modelId: MODEL,
      tier: "free",
      rules,
      candidates: [{ provider: "inferact", usable: false, order: 0 }],
      metrics: metricsFor({}),
    });
    assert.equal(nothing.first, undefined);
    assert.deepEqual(nothing.backups, []);
    assert.equal(nothing.candidates[0]!.role, "unavailable");
    assert.equal(nothing.candidates[0]!.reason, "not_ready");
  });
});

describe("Routing selector: approximate metrics and costs", () => {
  it("builds recent vs baseline stats from requests and probes, skips abandoned and unknown providers", () => {
    const requests: SelectorRequestRow[] = [
      // Recent: 100 tok/s (100 tokens / 1s generation).
      { at: NOW - 60_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 100 },
      { at: NOW - 50_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 100 },
      { at: NOW - 40_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 100 },
      // Recent failure and short stream: attempts/failures counted, not speed samples.
      { at: NOW - 30_000, model: MODEL, upstream: "inferact", status: "upstream_error", upstreamError: true, ttftMs: null, latencyMs: null, completionTokens: 0 },
      { at: NOW - 20_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 10 },
      // Abandoned row is skipped entirely.
      { at: NOW - 10_000, model: MODEL, upstream: "inferact", status: "abandoned", ttftMs: 200, latencyMs: 1200, completionTokens: 100 },
      // Baseline-only: 500 tok/s (200 tokens / 0.4s generation).
      { at: NOW - 600_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 600, completionTokens: 200 },
      { at: NOW - 590_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 600, completionTokens: 200 },
      { at: NOW - 580_000, model: MODEL, upstream: "inferact", status: "ok", ttftMs: 200, latencyMs: 600, completionTokens: 200 },
      // Unknown provider is skipped.
      { at: NOW - 50_000, model: MODEL, upstream: "unknown", status: "ok", ttftMs: 200, latencyMs: 1200, completionTokens: 100 },
    ];
    const probes: SelectorProbeRow[] = [
      { at: NOW - 50_000, provider: "relace", model: MODEL, ok: true, ttftMs: 200, tokensPerSecond: 250 },
      { at: NOW - 40_000, provider: "relace", model: MODEL, ok: true, ttftMs: 200, tokensPerSecond: 250 },
      { at: NOW - 30_000, provider: "relace", model: MODEL, ok: true, ttftMs: 200, tokensPerSecond: 250 },
      { at: NOW - 20_000, provider: "relace", model: MODEL, ok: false, ttftMs: null, tokensPerSecond: null },
    ];
    const metrics = buildApproximateSelectorMetrics({ now: NOW, rules, requests, probes });
    assert.equal(metrics.quality, "approximate");
    assert.equal(metrics.note, APPROXIMATE_QUALITY_NOTE);
    assert.equal(metrics.now, NOW);
    assert.equal(metrics.recentWindowMs, 300_000);
    assert.equal(metrics.baselineWindowMs, 1_800_000);
    assert.equal(metrics.upstreams[selectorMeasureKey(MODEL, "unknown", "luminal")], undefined);
    assert.equal(metrics.upstreams[selectorMeasureKey(MODEL, "deepinfra", "luminal")], undefined);

    const inferact = metrics.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")]!;
    assert.equal(inferact.quality, "approximate");
    assert.equal(inferact.recent.trafficAttempts, 5);
    assert.equal(inferact.recent.trafficFailures, 1);
    assert.equal(inferact.recent.trafficSpeedSamples, 3);
    assert.equal(inferact.recent.trafficTokensPerSecond, 100);
    assert.equal(inferact.recent.trafficNewestAt, NOW - 40_000);
    assert.equal(inferact.baseline.trafficAttempts, 8);
    assert.equal(inferact.baseline.trafficFailures, 1);
    assert.equal(inferact.baseline.trafficSpeedSamples, 6);
    assert.equal(inferact.baseline.trafficTokensPerSecond, 300);

    const relace = metrics.upstreams[selectorMeasureKey(MODEL, "relace", "luminal")]!;
    assert.equal(relace.recent.okProbes, 3);
    assert.equal(relace.recent.probeFailures, 1);
    assert.equal(relace.recent.probeTokensPerSecond, 250);
    assert.equal(relace.recent.probeTtftMs, 200);
    const evidence = selectorEvidence(relace, NOW, rules);
    assert.equal(evidence.source, "probes");
    assert.equal(evidence.tokensPerSecond, 250);
    assert.equal(evidence.samples, 3);
  });

  it("buildSelectorCosts uses provider_billed only with enough billed real tokens; list estimate is diagnostic only", () => {
    const costs = buildSelectorCosts({
      now: NOW,
      windowMs: DAY,
      rows: [
        { provider: "inferact", model: MODEL, billedUsd: 6, billedRealTokens: 1_000_000, listUsd: 10, realTokens: 2_000_000 },
        { provider: "relace", model: MODEL, billedUsd: 6, billedRealTokens: 500_000, listUsd: 10, realTokens: 2_000_000 },
        { provider: "openrelay", model: MODEL, billedUsd: null, billedRealTokens: 2_000_000, listUsd: 10, realTokens: 2_000_000 },
        { provider: "deepinfra", model: "unknown/model", billedUsd: 6, billedRealTokens: 2_000_000, listUsd: 10, realTokens: 2_000_000 },
      ],
    });
    const inferact = costs[measureKey(MODEL, "inferact", "luminal")]!;
    assert.equal(inferact.perMillionRealUsd, 6);
    assert.equal(inferact.basis, "provider_billed");
    assert.equal(inferact.listEstimatePerMillionRealUsd, 5);
    assert.equal(inferact.realTokens, 1_000_000);
    assert.equal(inferact.windowMs, DAY);

    const relace = costs[measureKey(MODEL, "relace", "luminal")]!;
    assert.equal(relace.perMillionRealUsd, null);
    assert.equal(relace.basis, "none");
    assert.equal(relace.listEstimatePerMillionRealUsd, 5);

    const openrelay = costs[measureKey(MODEL, "openrelay", "luminal")]!;
    assert.equal(openrelay.perMillionRealUsd, null);
    assert.equal(openrelay.basis, "none");
    assert.equal(openrelay.listEstimatePerMillionRealUsd, 5);

    assert.equal(costs[measureKey("unknown/model", "deepinfra", "luminal")], undefined);
  });
});

describe("Routing selector: first-choice dwell (Ash, 21 Dec 18:51)", () => {
  it("a challenger must lead for 5 consecutive evals before paid/internal first choice switches", () => {
    const metrics = metricsFor({ inferact: { tps: 400 }, relace: { tps: 900 } });
    let previous: SelectorDwellState = { first: "inferact", challenger: null, streak: 0 };
    for (let i = 1; i <= 4; i++) {
      const decision = evaluateSelectorTier({ modelId: MODEL, tier: "paid", rules, candidates: candidates("inferact", "relace"), metrics, previousChoice: previous });
      assert.equal(decision.first, "inferact");
      assert.equal(decision.dwell.held, true);
      assert.equal(decision.dwell.streak, i);
      assert.equal(decision.dwell.challenger, "relace");
      assert.deepEqual(decision.backups, ["relace"]);
      assert.ok(decision.reasons.includes(`dwell_hold:relace:${i}/5`));
      assert.deepEqual(decision.choice, { first: "inferact", challenger: "relace", streak: i });
      previous = decision.choice;
    }
    const switched = evaluateSelectorTier({ modelId: MODEL, tier: "paid", rules, candidates: candidates("inferact", "relace"), metrics, previousChoice: previous });
    assert.equal(switched.first, "relace");
    assert.equal(switched.dwell.held, false);
    assert.equal(switched.dwell.switched, true);
    assert.equal(switched.dwell.via, "dwell");
    assert.ok(switched.reasons.includes("dwell_switch:relace"));
    assert.deepEqual(switched.choice, { first: "relace", challenger: null, streak: 0 });
    // Internal follows the same dwell rule.
    const internal = evaluateSelectorTier({ modelId: MODEL, tier: "internal", rules, candidates: candidates("inferact", "relace"), metrics, previousChoice: { first: "inferact", challenger: null, streak: 0 } });
    assert.equal(internal.first, "inferact");
    assert.equal(internal.dwell.held, true);
  });

  it("the challenger streak resets when the incumbent leads again", () => {
    const first = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: metricsFor({ inferact: { tps: 400 }, relace: { tps: 900 } }),
      previousChoice: { first: "inferact", challenger: null, streak: 0 },
    });
    assert.deepEqual(first.choice, { first: "inferact", challenger: "relace", streak: 1 });
    const back = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: metricsFor({ inferact: { tps: 900 }, relace: { tps: 400 } }),
      previousChoice: first.choice,
    });
    assert.equal(back.first, "inferact");
    assert.equal(back.dwell.via, "same");
    assert.deepEqual(back.choice, { first: "inferact", challenger: null, streak: 0 });
  });

  it("an incumbent demoted by the existing hysteresis streak switches at once, without waiting for dwell", () => {
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: metricsFor({ inferact: { tps: 100 }, relace: { tps: 400 } }),
      previousStates: { inferact: { below: false, streak: 1 } },
      previousChoice: { first: "inferact", challenger: null, streak: 0 },
    });
    assert.equal(decision.states.inferact!.below, true);
    assert.equal(decision.first, "relace");
    assert.equal(decision.dwell.switched, true);
    assert.equal(decision.dwell.via, "demoted");
    assert.deepEqual(decision.choice, { first: "relace", challenger: null, streak: 0 });
  });

  it("free stays as it is: no dwell, a better-ranked provider is first immediately", () => {
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "free",
      rules,
      candidates: candidates("openrelay", "deepinfra"),
      metrics: metricsFor({ openrelay: { tps: 100, cost: 0.015 }, deepinfra: { tps: 900, cost: 0.005 } }),
      previousChoice: { first: "openrelay", challenger: null, streak: 0 },
    });
    assert.equal(decision.first, "deepinfra");
    assert.equal(decision.dwell.held, false);
    assert.equal(decision.dwell.via, "free");
    assert.deepEqual(decision.choice, { first: "deepinfra", challenger: null, streak: 0 });
  });

  it("the first evaluation with no previous choice elects the raw first choice and is not counted as a switch", () => {
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics: metricsFor({ inferact: { tps: 900 }, relace: { tps: 400 } }),
    });
    assert.equal(decision.first, "inferact");
    assert.equal(decision.dwell.switched, false);
    assert.deepEqual(decision.choice, { first: "inferact", challenger: null, streak: 0 });
  });
});

describe("Routing selector: comparison", () => {
  it("same decision has no diff; different first or backups are flagged with reasons", () => {
    const metrics = metricsFor({
      inferact: { tps: 400, cost: 0.004 },
      relace: { tps: 300, cost: 0.005 },
    });
    const decision = evaluateSelectorTier({
      modelId: MODEL,
      tier: "paid",
      rules,
      candidates: candidates("inferact", "relace"),
      metrics,
    });
    const same = compareSelectorWithOrder(decision, { first: decision.first, backups: decision.backups });
    assert.equal(same.differs, false);
    assert.equal(same.firstDiffers, false);
    assert.equal(same.backupsDiffer, false);
    assert.deepEqual(same.reasons, []);

    const differentFirst = compareSelectorWithOrder(decision, { first: "relace", backups: decision.backups });
    assert.equal(differentFirst.differs, true);
    assert.equal(differentFirst.firstDiffers, true);
    assert.ok(differentFirst.reasons.includes("first:inferact!=relace"));
    assert.ok(differentFirst.reasons.includes("cost"));

    const differentBackups = compareSelectorWithOrder(decision, { first: decision.first, backups: ["openrelay"] });
    assert.equal(differentBackups.differs, true);
    assert.equal(differentBackups.backupsDiffer, true);
    assert.ok(differentBackups.reasons.includes("backups_differ"));
  });
});

describe("Routing selector: per-attempt adapter (ENG-862 #973 columns)", () => {
  it("derives upstream TTFB, TTFT and generation-only speed from per-attempt timings and labels quality per_attempt", () => {
    const attempts: SelectorAttemptRow[] = [
      // 100 ms to headers, 300 ms to first content, 1000 ms of visible generation for 500 tokens = 500 tok/s
      { at: NOW - 35_000, model: MODEL, upstream: "inferact", status: "ok", completionTokens: 500, attemptStartMs: 0, headersMs: 100, firstContentMs: 300, lastContentMs: 1300 },
      // 100 ms to headers, 400 ms to first content, 1000 ms of visible generation for 500 tokens = 500 tok/s
      { at: NOW - 30_000, model: MODEL, upstream: "inferact", status: "ok", completionTokens: 500, attemptStartMs: 1000, headersMs: 1100, firstContentMs: 1400, lastContentMs: 2400 },
      // 150 ms to headers, 500 ms to first content, 1000 ms of visible generation for 600 tokens = 600 tok/s
      { at: NOW - 25_000, model: MODEL, upstream: "inferact", status: "ok", completionTokens: 600, attemptStartMs: 2000, headersMs: 2150, firstContentMs: 2500, lastContentMs: 3500 },
      { at: NOW - 20_000, model: MODEL, upstream: "inferact", status: "ok", completionTokens: 12, attemptStartMs: 3000, headersMs: 3050, firstContentMs: 3100, lastContentMs: 5000 }, // < 100 tokens: TTFT counts, no speed sample
      { at: NOW - 15_000, model: MODEL, upstream: "inferact", status: "upstream_error", upstreamError: true, completionTokens: 0, attemptStartMs: 4000, headersMs: null, firstContentMs: null, lastContentMs: null },
      { at: NOW - 10_000, model: MODEL, upstream: "inferact", status: "ok", completionTokens: 500, attemptStartMs: null, headersMs: null, firstContentMs: null, lastContentMs: null }, // old row: skipped
    ];
    const metrics = buildPerAttemptSelectorMetrics({ now: NOW, rules, attempts, probes: [] });
    assert.equal(metrics.quality, "per_attempt");
    assert.equal(metrics.note, PER_ATTEMPT_QUALITY_NOTE);
    const m = metrics.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")]!;
    assert.equal(m.quality, "per_attempt");
    assert.equal(m.recent.trafficAttempts, 5);
    assert.equal(m.recent.trafficFailures, 1);
    assert.equal(m.recent.trafficSpeedSamples, 3);
    assert.equal(m.recent.trafficTokensPerSecond, 500); // median of 500, 500 and 600
    assert.equal(m.recent.trafficTtftMs, 350); // median of 300, 400, 500 and 100 (the small 12-token row still has a TTFT)
    assert.equal(m.recent.trafficTtfbMs, 100); // median of 100, 100, 150 and 50
    const evidence = selectorEvidence(m, NOW, rules);
    assert.equal(evidence.ttftMs, 350);
    assert.equal(evidence.ttfbMs, 100);
    assert.equal(evidence.successRate, 0.8); // 5 attempts, 1 failure
    assert.equal(evidence.tokensPerSecond, 500);
  });

  it("generation-only speed samples need at least 100 completion tokens", () => {
    const row = (completionTokens: number, offset: number): SelectorAttemptRow => ({
      at: NOW - offset,
      model: MODEL,
      upstream: "inferact",
      status: "ok",
      completionTokens,
      attemptStartMs: 1000,
      headersMs: 1100,
      firstContentMs: 1200,
      lastContentMs: 2200,
    });
    const short = buildPerAttemptSelectorMetrics({ now: NOW, rules, attempts: [row(99, 40_000), row(99, 30_000), row(99, 20_000)], probes: [] });
    const shortStats = short.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")]!.recent;
    assert.equal(shortStats.trafficSpeedSamples, 0);
    assert.equal(shortStats.trafficTokensPerSecond, null);
    assert.equal(shortStats.trafficAttempts, 3);
    assert.equal(shortStats.trafficTtftMs, 200);

    const enough = buildPerAttemptSelectorMetrics({ now: NOW, rules, attempts: [row(100, 40_000), row(100, 30_000), row(100, 20_000)], probes: [] });
    const enoughStats = enough.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")]!.recent;
    assert.equal(enoughStats.trafficSpeedSamples, 3);
    assert.equal(enoughStats.trafficTokensPerSecond, 100);
  });

  it("per-attempt reliability uses the same 80% gate and falls back to probes when traffic is thin", () => {
    const attempts: SelectorAttemptRow[] = Array.from({ length: 10 }, (_, i) => ({
      at: NOW - 20_000 - i,
      model: MODEL,
      upstream: "inferact",
      status: i < 3 ? "upstream_error" : "ok",
      upstreamError: i < 3,
      completionTokens: 100,
      attemptStartMs: 1000,
      headersMs: 1100,
      firstContentMs: 1200,
      lastContentMs: 1400,
    }));
    const goodRelace: SelectorAttemptRow[] = Array.from({ length: 10 }, (_, i) => ({
      at: NOW - 30_000 - i,
      model: MODEL,
      upstream: "relace",
      status: "ok",
      completionTokens: 100,
      attemptStartMs: 1000,
      headersMs: 1100,
      firstContentMs: 1200,
      lastContentMs: 1400,
    }));
    const metrics = buildPerAttemptSelectorMetrics({ now: NOW, rules, attempts: [...attempts, ...goodRelace], probes: [] });
    const evidence = selectorEvidence(metrics.upstreams[selectorMeasureKey(MODEL, "inferact", "luminal")], NOW, rules);
    assert.equal(evidence.successRate, 0.7);
    const decision = evaluateSelectorTier({ modelId: MODEL, tier: "paid", rules, candidates: candidates("inferact", "relace"), metrics });
    const inferact = decision.candidates.find((c) => c.provider === "inferact")!;
    assert.equal(inferact.band, "unreliable");
    assert.equal(inferact.role, "emergency");
    assert.equal(inferact.reason, "unreliable");
    assert.equal(decision.first, "relace");

    // Thin traffic: probes still measure a per-attempt view (no per-attempt rows at all).
    const probeOnly = buildPerAttemptSelectorMetrics({
      now: NOW,
      rules,
      attempts: [],
      probes: [0, 1, 2].map((i) => ({ at: NOW - 60_000 - i * 1000, provider: "deepinfra", model: MODEL, ok: true, ttftMs: 300, tokensPerSecond: 280 })),
    });
    const probeEvidence = selectorEvidence(probeOnly.upstreams[selectorMeasureKey(MODEL, "deepinfra", "luminal")], NOW, rules);
    assert.equal(probeOnly.quality, "per_attempt");
    assert.equal(probeEvidence.source, "probes");
    assert.equal(probeEvidence.tokensPerSecond, 280);
  });
});

// ─── Service integration ─────────────────────────────────────────────────────

type Sql = Parameters<typeof measureKey>[0] extends never ? never : { exec: (query: string, ...params: unknown[]) => { toArray: () => never[] } };
function sqlOf(db: DatabaseSync): Sql {
  return { exec: (query: string, ...params: unknown[]) => ({ toArray: () => (params.length > 0 ? db.prepare(query).all(...(params as never[])) : db.prepare(query).all()) as never[] }) } as unknown as Sql;
}

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function setProbes(service: Service, rows: Array<{ provider: string; tps: number; ttft?: number; ok?: boolean; at?: number; model?: string }>): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)");
  for (const row of rows) insert.run(row.at ?? service.clock.now, row.provider, row.model ?? MODEL, row.ok === false ? 0 : 1, row.ttft ?? 200, row.tps, 50, row.ok === false ? "http_503" : null);
}

function probeSet(entries: Record<string, number>, at: number, perProvider = 3): Array<{ provider: string; tps: number; at: number }> {
  const rows: Array<{ provider: string; tps: number; at: number }> = [];
  for (const [provider, tps] of Object.entries(entries)) for (let i = 0; i < perProvider; i++) rows.push({ provider, tps, at: at - i * 60_000 });
  return rows;
}

let ips = 0;
const chat = async (service: Service, githubId: number, login: string) => {
  const token = (await service.signIn({ id: githubId, login })).access_token;
  return service.request("POST", "/v1/chat/completions", { token, ip: `10.95.${Math.floor(++ips / 250) % 250}.${ips % 250}`, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
};

function lastUpstream(service: Service): string {
  return (dbOf(service).prepare("SELECT upstream FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>).upstream;
}

function shadowLogCount(service: Service): number {
  return (dbOf(service).prepare("SELECT COUNT(*) AS n FROM selector_shadow_log").get() as { n: number }).n;
}

describe("Routing selector: Directory shadow integration", () => {
  it("shadow off writes no selector rows and /admin/routing-shadow reports disabled", async () => {
    const service = await createService(PAID_ENV);
    const admin = await adminCookie(service);
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));
    const response = await chat(service, 101, "bob");
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(shadowLogCount(service), 0);
    assert.equal((dbOf(service).prepare("SELECT COUNT(*) AS n FROM selector_shadow_state").get() as { n: number }).n, 0);
    const view = (await (await service.request("GET", "/v1/admin/routing-shadow", { headers: { cookie: admin } })).json()) as {
      enabled: boolean;
      quality: string;
      recent: unknown[];
      latest: unknown[];
    };
    assert.equal(view.enabled, false);
    assert.equal(view.quality, "approximate");
    assert.deepEqual(view.recent, []);
    assert.deepEqual(view.latest, []);
  });

  it("shadow on logs decisions for internal/paid/free, never changes routing, throttles and re-evaluates", async () => {
    const shadowEnv = { ...PAID_ENV, ADAPTIVE_SELECTOR_SHADOW: "true" };
    const off = await createService(PAID_ENV);
    const on = await createService(shadowEnv);
    const admin = await adminCookie(on);
    setProbes(off, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, off.clock.now));
    setProbes(on, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, on.clock.now));

    const offResponse = await chat(off, 101, "bob");
    const onResponse = await chat(on, 101, "bob");
    assert.equal(offResponse.status, 200, await offResponse.clone().text());
    assert.equal(onResponse.status, 200, await onResponse.clone().text());
    // Shadow never routes: the served upstream is identical with the selector on or off.
    assert.equal(lastUpstream(on), lastUpstream(off));
    assert.equal(lastUpstream(on), "openrelay");

    assert.equal(shadowLogCount(on), 3);
    const view = (await (await on.request("GET", "/v1/admin/routing-shadow", { headers: { cookie: admin } })).json()) as {
      enabled: boolean;
      quality: string;
      note: string;
      rules: Record<string, any>;
      recent: Array<{
        at: string;
        model: string;
        tier: string;
        quality: string;
        approximate: boolean;
        firstChoice: string | null;
        backups: string[];
        tieredFirstChoice: string | null;
        tieredBackups: string[];
        differs: boolean;
        reasons: string[];
        candidates: unknown;
        recentWindowMs: number;
        baselineWindowMs: number;
      }>;
      latest: Array<{ model: string; tier: string }>;
    };
    assert.equal(view.enabled, true);
    assert.equal(view.quality, "approximate");
    assert.equal(view.note, APPROXIMATE_QUALITY_NOTE);
    assert.equal(view.rules.recentWindowMs, 300_000);
    assert.equal(view.rules.baselineWindowMs, 1_800_000);
    assert.equal(view.rules.evaluationIntervalMs, 60_000);
    assert.equal(view.recent.length, 3);
    assert.deepEqual(view.recent.map((row) => row.tier).sort(), ["free", "internal", "paid"]);
    for (const row of view.recent) {
      assert.equal(row.model, DEEPSEEK);
      assert.equal(row.quality, "approximate");
      assert.equal(row.approximate, true);
      assert.ok(Array.isArray(row.candidates));
      assert.ok(row.tieredFirstChoice === null || typeof row.tieredFirstChoice === "string");
      assert.equal(typeof row.differs, "boolean");
      assert.ok(Array.isArray(row.backups));
      assert.ok(Array.isArray(row.tieredBackups));
      assert.ok(Array.isArray(row.reasons));
      assert.ok(!Number.isNaN(Date.parse(row.at)));
      assert.equal(row.recentWindowMs, 300_000);
      assert.equal(row.baselineWindowMs, 1_800_000);
    }
    assert.equal(view.latest.length, 3);

    // A second request within selectorEvaluationIntervalMs does not add rows.
    const again = await chat(on, 101, "bob");
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(shadowLogCount(on), 3);

    // After the evaluation interval, a second evaluation logs again and updates state rows.
    const before = (dbOf(on).prepare("SELECT evaluated_at FROM selector_shadow_state WHERE model = ? AND tier = 'paid' AND provider = 'inferact'").get(MODEL) as { evaluated_at: number }).evaluated_at;
    on.clock.now += 60_000 + 1_000;
    const later = await chat(on, 101, "bob");
    assert.equal(later.status, 200, await later.clone().text());
    assert.equal(shadowLogCount(on), 6);
    const after = (dbOf(on).prepare("SELECT evaluated_at FROM selector_shadow_state WHERE model = ? AND tier = 'paid' AND provider = 'inferact'").get(MODEL) as { evaluated_at: number }).evaluated_at;
    assert.ok(after > before);
  });

  it("selectorUsePerAttempt switches the shadow to the per-attempt adapter without changing routing", async () => {
    const env = { ...PAID_ENV, ADAPTIVE_SELECTOR_SHADOW: "true", SELECTOR_USE_PER_ATTEMPT: "true" };
    const service = await createService(env);
    const admin = await adminCookie(service);
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));
    const response = await chat(service, 101, "bob");
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(lastUpstream(service), "openrelay");
    const view = (await (await service.request("GET", "/v1/admin/routing-shadow", { headers: { cookie: admin } })).json()) as {
      quality: string;
      note: string;
      recent: Array<{ quality: string; approximate: boolean }>;
    };
    assert.equal(view.quality, "per_attempt");
    assert.equal(view.note, PER_ATTEMPT_QUALITY_NOTE);
    assert.equal(view.recent.length, 3);
    for (const row of view.recent) {
      assert.equal(row.quality, "per_attempt");
      assert.equal(row.approximate, false);
    }
  });

  it("enabled reflects the runtime override, not only the env flag", async () => {
    const service = await createService(PAID_ENV);
    const admin = await adminCookie(service);
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));
    const set = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { adaptiveSelectorShadow: true } });
    assert.equal(set.status, 200, await set.clone().text());
    const response = await chat(service, 101, "bob");
    assert.equal(response.status, 200, await response.clone().text());
    const view = (await (await service.request("GET", "/v1/admin/routing-shadow", { headers: { cookie: admin } })).json()) as {
      enabled: boolean;
      recent: unknown[];
    };
    assert.equal(view.enabled, true);
    assert.equal(view.recent.length, 3);
  });

  it("dwell summary counts evaluations and keeps the first choice per tier", async () => {
    const service = await createService({ ...PAID_ENV, ADAPTIVE_SELECTOR_SHADOW: "true" });
    const admin = await adminCookie(service);
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));
    const first = await chat(service, 101, "bob");
    assert.equal(first.status, 200, await first.clone().text());
    service.clock.now += 61_000;
    const second = await chat(service, 101, "bob");
    assert.equal(second.status, 200, await second.clone().text());
    const view = (await (await service.request("GET", "/v1/admin/routing-shadow", { headers: { cookie: admin } })).json()) as {
      rules: { dwellEvaluations: number };
      summary: Array<{ tier: string; firstChoice: string | null; challenger: string | null; streak: number; switches: number; dwellHolds: number; evaluations: number; since: string; updatedAt: string }>;
    };
    assert.equal(view.rules.dwellEvaluations, 5);
    assert.equal(view.summary.length, 3);
    const byTier = Object.fromEntries(view.summary.map((row) => [row.tier, row]));
    for (const tier of ["internal", "paid", "free"]) {
      assert.equal(byTier[tier]!.evaluations, 2);
      assert.equal(byTier[tier]!.switches, 0);
      assert.ok(byTier[tier]!.firstChoice !== null);
      assert.ok(!Number.isNaN(Date.parse(byTier[tier]!.since!)));
    }
  });

  it("non-admin GET /admin/routing-shadow is rejected", async () => {
    const service = await createService(PAID_ENV);
    const response = await service.request("GET", "/v1/admin/routing-shadow");
    assert.ok([401, 403].includes(response.status), `expected 401/403, got ${response.status}`);
  });
});

describe("Routing selector: runtime config", () => {
  it("parseSettingsUpdate accepts the shadow flag and selector counts; invalid values are refused", () => {
    const parsed = parseSettingsUpdate({
      adaptiveSelectorShadow: true,
      selectorUsePerAttempt: true,
      selectorRecentWindowMs: 120_000,
      selectorBaselineWindowMs: 600_000,
      selectorMinRecentSamples: 2,
      selectorMinBaselineSamples: 4,
      selectorMinSuccessPercent: 90,
      selectorMinReliabilityAttempts: 6,
      selectorMaxSampleAgeMs: 900_000,
      selectorEvaluationIntervalMs: 30_000,
      selectorDwellEvaluations: 7,
    });
    assert.ok("changes" in parsed);
    if (!("changes" in parsed)) return;
    const byKey = Object.fromEntries(parsed.changes.map((change) => [change.key, change.value]));
    assert.equal(byKey.adaptiveSelectorShadow, true);
    assert.equal(byKey.selectorUsePerAttempt, true);
    assert.equal(byKey.selectorRecentWindowMs, 120_000);
    assert.equal(byKey.selectorBaselineWindowMs, 600_000);
    assert.equal(byKey.selectorMinRecentSamples, 2);
    assert.equal(byKey.selectorMinBaselineSamples, 4);
    assert.equal(byKey.selectorMinSuccessPercent, 90);
    assert.equal(byKey.selectorMinReliabilityAttempts, 6);
    assert.equal(byKey.selectorMaxSampleAgeMs, 900_000);
    assert.equal(byKey.selectorEvaluationIntervalMs, 30_000);
    assert.equal(byKey.selectorDwellEvaluations, 7);

    const invalid = parseSettingsUpdate({ selectorRecentWindowMs: -1 });
    assert.ok("error" in invalid);

    const config = readFreeConfig(BASE_ENV);
    assert.equal(config.adaptiveSelectorShadow, false);
    assert.equal(config.selectorUsePerAttempt, false);
    assert.equal(config.selectorRecentWindowMs, 300_000);
    assert.equal(config.selectorBaselineWindowMs, 1_800_000);
    assert.equal(config.selectorMinRecentSamples, 3);
    assert.equal(config.selectorMinBaselineSamples, 3);
    assert.equal(config.selectorMinSuccessPercent, 80);
    assert.equal(config.selectorMinReliabilityAttempts, 5);
    assert.equal(config.selectorMaxSampleAgeMs, 1_800_000);
    assert.equal(config.selectorEvaluationIntervalMs, 60_000);
    assert.equal(config.selectorDwellEvaluations, 5);
  });
});
