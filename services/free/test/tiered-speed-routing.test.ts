import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, MODEL, type Service } from "./harness.js";
import { ConfigError, readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { measureKey, modelMeasures, recentMeasures, type SpeedMeasure } from "../src/provider-store.js";
import { type ProviderId, type ProviderSpend } from "../src/providers.js";
import { applyOverrides, parseSettingsUpdate, readOverrides } from "../src/runtime-config.js";
import {
  nextTierProviderState,
  SPEED_TIERS,
  speedTierFor,
  TIER_MEASURE_WINDOW_MAX_MS,
  TIER_MEASURE_WINDOW_MIN_MS,
  tieredSpeedRules,
  tierMeasureAboveFloor,
  tierOrder,
  tierStateKey,
  tierTtftQualifies,
  ultraFastStatus,
  type SpeedTier,
  type TieredProviderState,
  type TieredRoutingView,
  type TieredSpeedRules,
} from "../src/tiered-speed-routing.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-904: tiered minimum-speed routing for Standard DeepSeek 1214. `tieredSpeedRouting` off
 * (the default) keeps today's routing byte for byte; on, the first choice is per caller tier
 * (internal 300 tok/s, paid 200 with target 300+, free 60 with prepaid providers first) from
 * recent measured speed, with 2-evaluation hysteresis, emergency backups for below-floor or
 * unmeasured providers, and the shadow order recorded in the Directory object.
 */

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { avoidRelaceFirstForCopilot, RELACE_COPILOT_MAX_PROMPT_TOKENS, routeServing, withoutCooledDown } = await import("../src/app.js");

const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const ULTRAFAST = "deepseek/deepseek-v4.1-flash-ultrafast";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "lum-test" };
const ALL_ON = {
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "di-test",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "re-test",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "in-test",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "fw-test",
};
const TIERED_ON = { ...BASE_ENV, ...ALL_ON, TIERED_SPEED_ROUTING: "true" };
const deepseek = modelById(MODEL)!;
const NO_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {} };
const DAY = 86_400_000;
// The ENG-901 numbers, 20 Dec: Inferact 395, Relace 252-331, DeepInfra 144, Open Relay 75.
const ENG901 = { inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 };

function speed(tps: number, extra: Partial<SpeedMeasure> = {}): SpeedMeasure {
  return { tokensPerSecond: tps, ttftMs: 200, sampleCount: 12, source: "traffic", measuredAt: 1_760_000_000_000, windowMs: 2_700_000, ...extra };
}

function measuresOf(entries: Record<string, number>): Record<string, SpeedMeasure> {
  const out: Record<string, SpeedMeasure> = {};
  for (const [provider, tps] of Object.entries(entries)) out[measureKey(MODEL, provider, "luminal")] = speed(tps);
  return out;
}

function statesOf(tier: SpeedTier, entries: Record<string, { below: boolean; streak?: number }>): Record<string, TieredProviderState> {
  const out: Record<string, TieredProviderState> = {};
  for (const [provider, state] of Object.entries(entries)) out[tierStateKey(MODEL, tier, provider)] = { below: state.below, streak: state.streak ?? 0 };
  return out;
}

type Gate = {
  creditUsedUsd: number;
  openaiCreditUsedUsd: number;
  providerSpend: ProviderSpend;
  cooledDown?: readonly string[];
  tiered?: TieredRoutingView;
};

function gateWith(tiered: TieredRoutingView | undefined, providerSpend: ProviderSpend = NO_SPEND, cooledDown?: readonly string[]): Gate {
  return { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend, ...(cooledDown ? { cooledDown } : {}), ...(tiered ? { tiered } : {}) };
}

function route(config: ReturnType<typeof readFreeConfig>, gate: Gate, tier?: SpeedTier, personId = 100) {
  const served = routeServing(deepseek, gate, config, personId, false, undefined, false, undefined, tier);
  return served ? { provider: served.provider, backups: served.backups ?? [] } : undefined;
}

// ENG-1164: routeServing with the caller's client and estimated prompt size (the existing route
// helper passes neither).
function routeFor(config: ReturnType<typeof readFreeConfig>, gate: Gate, tier: SpeedTier | undefined, client: string | undefined, promptTokens: number | undefined, personId = 100) {
  const served = routeServing(deepseek, gate, config, personId, false, undefined, false, promptTokens, tier, null, client);
  return served ? { provider: served.provider, backups: served.backups ?? [], emergency: served.emergency ?? [] } : undefined;
}

describe("Tiered speed routing: settings", () => {
  it("flag off by default, env and admin override, invalid values refused", () => {
    assert.equal(readFreeConfig(BASE_ENV).tieredSpeedRouting, false);
    assert.equal(readFreeConfig(TIERED_ON).tieredSpeedRouting, true);
    assert.equal(readFreeConfig({ ...BASE_ENV, TIERED_SPEED_ROUTING: "false" }).tieredSpeedRouting, false);
    assert.throws(() => readFreeConfig({ ...BASE_ENV, TIERED_SPEED_ROUTING: "maybe" }), ConfigError);
    assert.deepEqual(parseSettingsUpdate({ tieredSpeedRouting: true }), { changes: [{ key: "tieredSpeedRouting", value: true }] });
    assert.deepEqual(parseSettingsUpdate({ tieredSpeedRouting: null }), { changes: [{ key: "tieredSpeedRouting", value: undefined }] });
    for (const bad of ["true", 1, "yes", {}]) assert.ok("error" in parseSettingsUpdate({ tieredSpeedRouting: bad }), JSON.stringify(bad));
    const config = readFreeConfig(BASE_ENV);
    assert.equal(applyOverrides(config, readOverrides([{ key: "override:tieredSpeedRouting", value: "true" }])).tieredSpeedRouting, true);
    assert.deepEqual(readOverrides([{ key: "override:tieredSpeedRouting", value: '"yes"' }]), {});
  });

  it("defaults match the 20 Dec decision: 300 / 200 (target 300) / 60, priorities, exclusions, 5 min, 2 evals, 1200 / 800", () => {
    const rules = tieredSpeedRules(readFreeConfig(BASE_ENV));
    assert.deepEqual(rules.minTokensPerSecond, { internal: 300, paid: 200, free: 60 });
    assert.deepEqual(rules.targetTokensPerSecond, { internal: 300, paid: 300, free: 60 });
    assert.deepEqual(rules.priority, { internal: ["inferact", "relace"], paid: ["inferact", "relace"], free: ["openrelay", "deepinfra"] });
    assert.deepEqual(rules.excludeFromFirstFree, ["inferact", "relace", "fireworks"]);
    assert.equal(rules.evaluationIntervalMs, 300_000);
    assert.equal(rules.switchEvaluations, 2);
    assert.equal(rules.measureWindowMs, 45 * 60_000);
    assert.equal(rules.ultraTargetTps, 1200);
    assert.equal(rules.ultraFloorTps, 800);
  });

  it("reads thresholds, priorities and exclusions from env and admin settings; validates provider lists", () => {
    const fromEnv = readFreeConfig({
      ...BASE_ENV,
      TIER_MIN_TOKENS_PER_SECOND_INTERNAL: "250",
      TIER_TARGET_TOKENS_PER_SECOND_PAID: "350",
      TIER_PRIORITY_PAID: "relace,inferact",
      TIER_EXCLUDE_FROM_FIRST_FREE: "none",
      TIER_EVALUATION_INTERVAL_MS: "600000",
      TIER_SWITCH_EVALUATIONS: "3",
    });
    const rules = tieredSpeedRules(fromEnv);
    assert.equal(rules.minTokensPerSecond.internal, 250);
    assert.equal(rules.targetTokensPerSecond.paid, 350);
    assert.deepEqual(rules.priority.paid, ["relace", "inferact"]);
    assert.deepEqual(rules.excludeFromFirstFree, []);
    assert.equal(rules.evaluationIntervalMs, 600_000);
    assert.equal(rules.switchEvaluations, 3);
    assert.throws(() => readFreeConfig({ ...BASE_ENV, TIER_PRIORITY_PAID: "notaprovider" }), ConfigError);
    assert.deepEqual(parseSettingsUpdate({ "tierPriority.paid": ["relace", "inferact"] }), { changes: [{ key: "tierPriority.paid", value: ["relace", "inferact"] }] });
    assert.ok("error" in parseSettingsUpdate({ "tierPriority.paid": ["bogus"] }));
    assert.ok("error" in parseSettingsUpdate({ "tierMinTokensPerSecond.paid": "fast" }));
    // The measure window is clamped to 30-60 minutes.
    assert.equal(tieredSpeedRules({ ...BASE_ENV, tierMeasureWindowMs: 60_000 }).measureWindowMs, TIER_MEASURE_WINDOW_MIN_MS);
    assert.equal(tieredSpeedRules({ ...BASE_ENV, tierMeasureWindowMs: 10 * 60 * 60_000 }).measureWindowMs, TIER_MEASURE_WINDOW_MAX_MS);
  });
});

describe("Tiered speed routing: tiers and hysteresis", () => {
  it("classifies callers: unmetered (admin or internal service account) internal, active paid paid, trials and everyone else free", () => {
    assert.equal(speedTierFor({ unmetered: true, paidPlan: false }), "internal");
    assert.equal(speedTierFor({ unmetered: true, paidPlan: true }), "internal");
    assert.equal(speedTierFor({ unmetered: false, paidPlan: true }), "paid");
    assert.equal(speedTierFor({ unmetered: false, paidPlan: true, trial: true }), "free");
    assert.equal(speedTierFor({ unmetered: false, paidPlan: false }), "free");
    assert.deepEqual([...SPEED_TIERS], ["internal", "paid", "free"]);
  });

  it("hysteresis: a single below sample does not demote; demotes after 2 evals; recovers after 2 evals; no measure counts as below", () => {
    // Starting healthy: one below sample keeps it up with streak 1.
    const one = nextTierProviderState({ below: false, streak: 0 }, false, 2);
    assert.deepEqual(one, { below: false, streak: 1 });
    // Second consecutive below: demoted.
    const two = nextTierProviderState(one, false, 2);
    assert.deepEqual(two, { below: true, streak: 0 });
    // Staying below keeps it demoted.
    assert.deepEqual(nextTierProviderState(two, false, 2), { below: true, streak: 0 });
    // A single above sample does not recover it.
    const up = nextTierProviderState(two, true, 2);
    assert.deepEqual(up, { below: true, streak: 1 });
    // Second consecutive above: recovered.
    assert.deepEqual(nextTierProviderState(up, true, 2), { below: false, streak: 0 });
    // A recovery streak broken by a below sample resets.
    assert.deepEqual(nextTierProviderState(up, false, 2), { below: true, streak: 0 });
    // A healthy provider's slow sample streak resets when a good sample comes back.
    assert.deepEqual(nextTierProviderState(one, true, 2), { below: false, streak: 0 });
    // No measure: above=false, counted toward demotion like below threshold.
    assert.deepEqual(nextTierProviderState({ below: false, streak: 1 }, false, 2), { below: true, streak: 0 });
    // switchEvaluations = 1 demotes/recovers at once.
    assert.deepEqual(nextTierProviderState({ below: false, streak: 0 }, false, 1), { below: true, streak: 0 });
    assert.deepEqual(nextTierProviderState({ below: true, streak: 0 }, true, 1), { below: false, streak: 0 });
  });

  it("ultraFastStatus flags below the 1200 target and 800 floor", () => {
    assert.deepEqual(ultraFastStatus(1071, { ultraTargetTps: 1200, ultraFloorTps: 800 }), { tokensPerSecond: 1071, targetTps: 1200, floorTps: 800, belowFloor: false, belowTarget: true });
    assert.equal(ultraFastStatus(700, { ultraTargetTps: 1200, ultraFloorTps: 800 }).belowFloor, true);
    assert.equal(ultraFastStatus(null, { ultraTargetTps: 1200, ultraFloorTps: 800 }).belowFloor, false);
  });
});

describe("Tiered speed routing: ordering", () => {
  const rules = tieredSpeedRules(readFreeConfig(BASE_ENV));
  const order = (tier: SpeedTier, measures: Record<string, number>, states: Record<string, TieredProviderState> = {}, ready: readonly ProviderId[] = ["relace", "inferact", "deepinfra", "openrelay"]) =>
    tierOrder({ modelId: MODEL, ownProvider: "luminal", tier, rules, ready, measures: measuresOf(measures), states });

  it("internal: excludes Relace when its recent median is under 300 and picks Inferact; below-floor providers are emergency backups", () => {
    const states = {
      ...statesOf("internal", { inferact: { below: false }, relace: { below: true }, deepinfra: { below: true }, openrelay: { below: true } }),
    };
    const result = order("internal", ENG901, states);
    assert.equal(result.first, "inferact");
    assert.deepEqual(result.qualifying, ["inferact"]);
    // Emergency backups keep the fastest measured below-floor providers first (never removed).
    assert.deepEqual(result.backups, ["relace", "deepinfra", "openrelay"]);
    assert.deepEqual(result.status, { relace: "emergency", inferact: "first", deepinfra: "emergency", openrelay: "emergency" });
  });

  it("paid: band before priority — a provider at 300+ beats a preferred one in the 200-300 band; priority breaks ties inside a band", () => {
    // Relace at 320 (target band) is first even though Inferact is the preferred priority and 250
    // is in the 200-300 band; inside the floor band priority puts Inferact before unlisted DeepInfra.
    const bandFirst = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready: ["inferact", "relace", "deepinfra"],
      measures: measuresOf({ inferact: 250, relace: 320, deepinfra: 280 }),
      states: statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false } }),
    });
    assert.equal(bandFirst.first, "relace");
    assert.deepEqual(bandFirst.qualifying, ["relace", "inferact", "deepinfra"]);
    // Same target band: priority breaks the tie, so Inferact (priority 0) is ahead of faster Relace.
    const sameBand = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready: ["inferact", "relace"],
      measures: measuresOf({ inferact: 320, relace: 350 }),
      states: statesOf("paid", { inferact: { below: false }, relace: { below: false } }),
    });
    assert.equal(sameBand.first, "inferact");
    assert.deepEqual(sameBand.qualifying, ["inferact", "relace"]);
    // Without a priority preference, target band before floor band, then speed.
    const plain = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "paid", rules: { ...rules, priority: { ...rules.priority, paid: [] } }, ready: ["relace", "inferact", "deepinfra"], measures: measuresOf({ relace: 280, inferact: 320, deepinfra: 250 }), states: statesOf("paid", { relace: { below: false }, inferact: { below: false }, deepinfra: { below: false } }) });
    assert.equal(plain.first, "inferact");
    assert.deepEqual(plain.backups, ["relace", "deepinfra"]);
    // Default paid priority: Inferact first (≥300), Relace second (200-300), below-floor DeepInfra and Open Relay as emergency backups.
    const paid = order("paid", ENG901, statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }));
    assert.equal(paid.first, "inferact");
    assert.deepEqual(paid.qualifying, ["inferact", "relace"]);
    assert.deepEqual(paid.backups, ["relace", "deepinfra", "openrelay"]);
    assert.equal(paid.status.relace, "backup");
    assert.equal(paid.status.deepinfra, "emergency");
  });

  it("ENG-1038: paid backups are ordered by first-token p90, not only tok/s; other tiers unchanged", () => {
    const rules = tieredSpeedRules({});
    const ready: ProviderId[] = ["inferact", "relace", "deepinfra", "openrelay"];
    const measures = {
      [measureKey(MODEL, "inferact", "luminal")]: speed(395, { ttftP90Ms: 1200 }),
      [measureKey(MODEL, "relace", "luminal")]: speed(320, { ttftP90Ms: 2800 }),
      [measureKey(MODEL, "deepinfra", "luminal")]: speed(160, { ttftP90Ms: 700 }),
      [measureKey(MODEL, "openrelay", "luminal")]: speed(75, { ttftP90Ms: 1500 }),
    };
    const paid = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready,
      measures,
      states: statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } }),
    });
    assert.equal(paid.first, "inferact");
    assert.deepEqual(paid.backups, ["deepinfra", "openrelay", "relace"]);

    // Qualifying backups stay before emergency (below-floor) ones: Relace stays first even though
    // DeepInfra's p90 is lower; the emergency measured ones keep their p90 order.
    const below = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready,
      measures,
      states: statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }),
    });
    assert.equal(below.first, "inferact");
    assert.deepEqual(below.backups, ["relace", "deepinfra", "openrelay"]);

    const internal = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "internal",
      rules,
      ready,
      measures,
      states: statesOf("internal", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } }),
    });
    assert.equal(internal.first, "inferact");
    assert.deepEqual(internal.backups, ["relace", "deepinfra", "openrelay"]);

    // A candidate without ttftP90Ms sorts after ones with it.
    const noP90 = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready,
      measures: { ...measures, [measureKey(MODEL, "relace", "luminal")]: speed(320, {}) },
      states: statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } }),
    });
    assert.deepEqual(noP90.backups, ["deepinfra", "openrelay", "relace"]);
  });

  it("free: picks Open Relay over faster cash providers, DeepInfra second, and never spends cash while a prepaid provider qualifies", () => {
    const states = statesOf("free", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } });
    // Cash providers are faster (395, 260) but excluded for free: Open Relay (prepaid, priority 0) first.
    const free = order("free", { inferact: 500, relace: 400, deepinfra: 140, openrelay: 75 }, states, ["inferact", "relace", "deepinfra", "openrelay"]);
    assert.equal(free.first, "openrelay");
    assert.deepEqual(free.qualifying, ["openrelay", "deepinfra"]);
    // Cash providers stay ready as emergency backups only.
    assert.deepEqual(free.backups, ["deepinfra", "inferact", "relace"]);
    assert.equal(free.status.inferact, "emergency");
    assert.equal(free.status.deepinfra, "backup");
    // DeepInfra faster than Open Relay: priority still puts Open Relay first; with no priority, speed ranks them.
    const noPriority = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "free", rules: { ...rules, priority: { ...rules.priority, free: [] } }, ready: ["openrelay", "deepinfra"], measures: measuresOf({ openrelay: 75, deepinfra: 140 }), states });
    assert.equal(noPriority.first, "deepinfra");
    // No prepaid provider qualifies (both below the floor): a cash provider may serve first.
    const below = order("free", { inferact: 395, relace: 260, deepinfra: 40, openrelay: 40 }, statesOf("free", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }), ["openrelay", "deepinfra", "relace", "inferact"]);
    assert.equal(below.first, "inferact");
    assert.deepEqual(below.backups, ["relace", "openrelay", "deepinfra"]);
  });

  it("all below threshold falls back to the fastest measured emergency backup (no empty first choice), never removing providers", () => {
    const allBelow = order("paid", { inferact: 120, relace: 180, deepinfra: 140, openrelay: 75 }, statesOf("paid", { inferact: { below: true }, relace: { below: true }, deepinfra: { below: true }, openrelay: { below: true } }));
    assert.equal(allBelow.first, "relace");
    assert.deepEqual(allBelow.backups, ["deepinfra", "inferact", "openrelay"]);
    assert.deepEqual(allBelow.qualifying, []);
  });

  it("no valid measure is never first: unmeasured providers are backups only; with nothing measured no first choice is made", () => {
    // One qualifying measured provider: every unmeasured one is behind it, whatever the priority.
    const mixed = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "paid", rules, ready: ["inferact", "relace", "deepinfra"], measures: measuresOf({ relace: 260 }), states: statesOf("paid", { inferact: { below: true }, relace: { below: false }, deepinfra: { below: false } }) });
    assert.equal(mixed.first, "relace");
    assert.deepEqual(mixed.backups, ["inferact", "deepinfra"]);
    assert.equal(mixed.status.deepinfra, "unmeasured");
    // Nothing measured: tierOrder leaves first undefined (the caller's usual provider decides).
    const none = order("paid", {}, statesOf("paid", {}));
    assert.equal(none.first, undefined);
    assert.deepEqual(none.backups, []);
  });

  it("hysteresis flag, not a single slow sample, decides eligibility: a provider with below false stays qualifying", () => {
    const states = statesOf("internal", { relace: { below: false, streak: 1 }, inferact: { below: false }, deepinfra: { below: true }, openrelay: { below: true } });
    const result = order("internal", { inferact: 395, relace: 252, deepinfra: 140, openrelay: 75 }, states);
    assert.equal(result.first, "inferact");
    assert.deepEqual(result.qualifying, ["inferact", "relace"]);
    assert.equal(result.status.relace, "backup");
  });
});

describe("Tiered speed routing: routeServing", () => {
  it("flag off: today's routing byte for byte, measures and states ignored", () => {
    const env = { ...BASE_ENV, ...ALL_ON, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "50" };
    const config = applyOverrides(readFreeConfig(env), { "percent.force.openrelay.deepseek-v4.1-flash-1214": true });
    const tiered: TieredRoutingView = { measures: measuresOf({ inferact: 500, relace: 400, deepinfra: 30, openrelay: 20 }), states: statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }) };
    for (const id of [1, 2, 3, 4, 5, 7, 11, 42, 100, 250]) {
      const withView = route(config, gateWith(tiered), "paid", id);
      const plain = route(config, gateWith(undefined), "paid", id);
      assert.deepEqual(withView, plain);
    }
  });

  it("paid, internal and free get their own first choice and ordered backups, then the existing backups (Luminal, OpenRouter)", () => {
    const config = readFreeConfig({ ...TIERED_ON, OPENROUTER_STATUS: "on", OPENROUTER_MODELS: MODEL, OPENROUTER_CREDIT_USD: "10", OPENROUTER_WEEKLY_CREDIT_USD: "10" });
    const view: TieredRoutingView = {
      measures: measuresOf(ENG901),
      states: {
        ...statesOf("internal", { inferact: { below: false }, relace: { below: true }, deepinfra: { below: true }, openrelay: { below: true } }),
        ...statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }),
        ...statesOf("free", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } }),
      },
    };
    const gate = gateWith(view);
    // ENG-1223: OpenRouter is an allowlistedOnly pilot: a caller not on its allowlist never gets it.
    // Internal and paid both pick Inferact, Relace next (qualifying for paid, emergency for internal), then DeepInfra, Open Relay, Luminal.
    assert.deepEqual(route(config, gate, "internal"), { provider: "inferact", backups: ["relace", "deepinfra", "openrelay", "luminal"] });
    assert.deepEqual(route(config, gate, "paid"), { provider: "inferact", backups: ["relace", "deepinfra", "openrelay", "luminal"] });
    // Free: Open Relay first, DeepInfra, then the cash providers as emergency backups only.
    assert.deepEqual(route(config, gate, "free"), { provider: "openrelay", backups: ["deepinfra", "inferact", "relace", "luminal"] });
    // Unknown tier defaults to free (no paid routing without a known paying caller).
    assert.deepEqual(route(config, gate), { provider: "openrelay", backups: ["deepinfra", "inferact", "relace", "luminal"] });
    // With the allowlist set (an allowlisted caller is person 100 here) the pilot is a ready
    // first-choice upstream, so tiered routing is off for them and OpenRouter is first (ENG-1198).
    const allowed = readFreeConfig({ ...TIERED_ON, OPENROUTER_STATUS: "on", OPENROUTER_MODELS: MODEL, OPENROUTER_CREDIT_USD: "10", OPENROUTER_WEEKLY_CREDIT_USD: "10", OPENROUTER_ALLOWLIST: "100" });
    assert.equal(route(allowed, gate, "paid")?.provider, "openrouter");
  });

  it("paid picks Relace when Inferact is below its floor or unmeasured; free picks DeepInfra when Open Relay is paused", () => {
    const config = readFreeConfig(TIERED_ON);
    const view: TieredRoutingView = {
      measures: measuresOf({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }),
      states: statesOf("paid", { inferact: { below: true }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }),
    };
    assert.equal(route(config, gateWith(view), "paid")!.provider, "relace");
    const noOpenRelay = readFreeConfig({ ...TIERED_ON, OPENRELAY_STATUS: "paused" });
    const freeView: TieredRoutingView = {
      measures: measuresOf({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }),
      states: statesOf("free", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } }),
    };
    assert.equal(route(noOpenRelay, gateWith(freeView), "free")!.provider, "deepinfra");
  });

  it("keeps the safety rules: pause, credit, weekly budget, per-model weekly share, cooldown failover and Fast/allowlist gating", () => {
    const base = readFreeConfig(TIERED_ON);
    const view: TieredRoutingView = {
      measures: measuresOf(ENG901),
      states: {
        ...statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }),
        ...statesOf("free", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: false } }),
      },
    };
    // Paused inferact: not ready at all, Relace is first for paid.
    const paused = readFreeConfig({ ...TIERED_ON, INFERACT_STATUS: "paused" });
    assert.equal(route(paused, gateWith(view), "paid")!.provider, "relace");
    // Out of credit: not ready.
    const broke = gateWith(view, { usedUsd: { inferact: 100 }, weekUsd: {} });
    assert.equal(route(base, broke, "paid")!.provider, "relace");
    // Weekly budget used: not ready.
    const spentWeek = gateWith(view, { usedUsd: {}, weekUsd: { inferact: 100 } });
    assert.equal(route(base, spentWeek, "paid")!.provider, "relace");
    // DeepSeek's own weekly share of Relace used up: not ready either; with Inferact paused too,
    // all remaining providers are below floor and the fastest measured emergency backup serves.
    const shareConfig = applyOverrides(readFreeConfig({ ...TIERED_ON, INFERACT_STATUS: "paused" }), { "modelWeeklyCredit.relace.deepseek-v4.1-flash-1214": 10 });
    const spentShare = gateWith(view, { usedUsd: {}, weekUsd: {}, modelWeekUsd: { [`relace:${MODEL}`]: 10 } });
    assert.equal(route(shareConfig, spentShare, "paid")!.provider, "deepinfra");
    // Cooldown on the chosen first choice skips it to the next backup (withoutCooledDown, as servingModel applies it).
    const served = routeServing(deepseek, gateWith(view), base, 100, false, undefined, false, undefined, "paid")!;
    const cooled = withoutCooledDown(deepseek, served, [`inferact:${MODEL}`])!;
    assert.equal(cooled.provider, "relace");
    assert.equal(cooled.backups?.includes("inferact"), false);
    // Fast plan still gets Fireworks first regardless of tier measures.
    const fast = routeServing(deepseek, gateWith(view), readFreeConfig({ ...TIERED_ON, FIREWORKS_ALLOWLIST: "123" }), 123, true, undefined, false, undefined, "paid")!;
    assert.equal(fast.provider, "fireworks");
    // An allowlisted pilot (not Fast) keeps today's gated route: Fireworks first.
    const pilot = routeServing(deepseek, gateWith(view), readFreeConfig({ ...TIERED_ON, FIREWORKS_ALLOWLIST: "123" }), 123, false, undefined, false, undefined, "paid")!;
    assert.equal(pilot.provider, "fireworks");
  });

  it("team route is unchanged with tiered routing on", () => {
    const config = readFreeConfig(TIERED_ON);
    const view: TieredRoutingView = { measures: measuresOf(ENG901), states: statesOf("paid", { inferact: { below: false } }) };
    const served = routeServing(deepseek, gateWith(view), config, 100, false, undefined, true, undefined, "paid")!;
    assert.equal(served.provider, "luminal");
  });
});

describe("Tiered speed routing: TTFT floor gates (ENG-966)", () => {
  const rules = (overrides: Partial<Pick<TieredSpeedRules, "maxTtftMs" | "ttftBaselineRatioPercent">> = {}) => ({
    maxTtftMs: { internal: 0, paid: 0, free: 0 },
    ttftBaselineRatioPercent: 0,
    ...overrides,
  });
  const measure = (extra: Partial<SpeedMeasure> = {}): SpeedMeasure => speed(300, { ttftMs: 1000, ttftSource: "traffic", baselineTtftMs: null, baselineTtftSamples: 0, ...extra });

  it("absolute cap: fails only when ttftMs exceeds maxTtftMs[tier]; 0 disables; missing measure or TTFT passes", () => {
    const capped = rules({ maxTtftMs: { internal: 5000, paid: 5000, free: 5000 } });
    assert.equal(tierTtftQualifies("paid", capped, measure({ ttftMs: 5000 })), true);
    assert.equal(tierTtftQualifies("paid", capped, measure({ ttftMs: 5001 })), false);
    assert.equal(tierTtftQualifies("paid", capped, undefined), true);
    assert.equal(tierTtftQualifies("paid", capped, measure({ ttftMs: null })), true);
    assert.equal(tierTtftQualifies("paid", rules(), measure({ ttftMs: 999_999 })), true);
  });

  it("relative baseline ratio: exactly 2x passes, over 2x fails; ignored for probe TTFT or fewer than 20 baseline samples", () => {
    const relative = rules({ ttftBaselineRatioPercent: 200 });
    const base = { baselineTtftMs: 2000, baselineTtftSamples: 20 };
    assert.equal(tierTtftQualifies("paid", relative, measure({ ttftMs: 4000, ...base })), true);
    assert.equal(tierTtftQualifies("paid", relative, measure({ ttftMs: 4001, ...base })), false);
    assert.equal(tierTtftQualifies("paid", relative, measure({ ttftMs: 9000, ttftSource: "probes", ...base })), true);
    assert.equal(tierTtftQualifies("paid", relative, measure({ ttftMs: 9000, baselineTtftMs: 2000, baselineTtftSamples: 19 })), true);
    assert.equal(tierTtftQualifies("paid", relative, measure({ ttftMs: 9000, baselineTtftMs: null, baselineTtftSamples: 25 })), true);
    assert.equal(tierTtftQualifies("paid", rules(), measure({ ttftMs: 9000, ...base })), true);
  });

  it("tierMeasureAboveFloor requires a non-failing measure, positive finite tok/s at or above the floor, and TTFT qualifying", () => {
    const full = tieredSpeedRules(readFreeConfig(BASE_ENV));
    assert.equal(tierMeasureAboveFloor("paid", full, measure({ tokensPerSecond: 200 })), true);
    assert.equal(tierMeasureAboveFloor("paid", full, measure({ tokensPerSecond: 199.9 })), false);
    assert.equal(tierMeasureAboveFloor("paid", full, measure({ tokensPerSecond: 0 })), false);
    assert.equal(tierMeasureAboveFloor("paid", full, measure({ tokensPerSecond: Number.NaN })), false);
    assert.equal(tierMeasureAboveFloor("paid", full, measure({ failing: true })), false);
    assert.equal(tierMeasureAboveFloor("paid", full, undefined), false);
    const capped = { ...full, maxTtftMs: { internal: 0, paid: 5000, free: 0 } };
    assert.equal(tierMeasureAboveFloor("paid", capped, measure({ tokensPerSecond: 300, ttftMs: 5001 })), false);
    assert.equal(tierMeasureAboveFloor("paid", capped, measure({ tokensPerSecond: 300, ttftMs: 5000 })), true);
  });

  it("reads the TTFT thresholds from env: TIER_MAX_TTFT_MS_PAID and TIER_TTFT_BASELINE_RATIO_PERCENT", () => {
    const rulesFromEnv = tieredSpeedRules(readFreeConfig({ ...BASE_ENV, TIER_MAX_TTFT_MS_PAID: "5000", TIER_TTFT_BASELINE_RATIO_PERCENT: "200" }));
    assert.deepEqual(rulesFromEnv.maxTtftMs, { internal: 4000, paid: 5000, free: 10000 });
    assert.equal(rulesFromEnv.ttftBaselineRatioPercent, 200);
    const plainDefaults = tieredSpeedRules(readFreeConfig(BASE_ENV));
    assert.deepEqual(plainDefaults.maxTtftMs, { internal: 4000, paid: 6000, free: 10000 });
    assert.equal(plainDefaults.ttftBaselineRatioPercent, 200);
    assert.equal(tierTtftQualifies("paid", rulesFromEnv, measure({ ttftMs: 5001 })), false);
    assert.equal(tierTtftQualifies("paid", rulesFromEnv, measure({ ttftMs: 4001, baselineTtftMs: 2000, baselineTtftSamples: 20 })), false);
  });
});

// ─── Recent measures (provider-store.ts) ─────────────────────────────────────

type Sql = Parameters<typeof recentMeasures>[0];
function sqlOf(db: DatabaseSync): Sql {
  return { exec: (query: string, ...params: unknown[]) => ({ toArray: () => (params.length > 0 ? db.prepare(query).all(...(params as never[])) : db.prepare(query).all()) as never[] }) } as unknown as Sql;
}

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function insertRequest(db: DatabaseSync, rows: { at: number; provider: string; completion?: number; ttft?: number | null; latency?: number | null; error?: number; status?: string; model?: string; admin?: boolean }[]): void {
  const insert = db.prepare(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_error)
     VALUES (100, ?, ?, ?, 1000, ?, 0, ?, 0.001, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) insert.run(row.admin === true ? 1 : 0, row.at, row.model ?? MODEL, row.completion ?? 30, row.completion ?? 30, row.status ?? "ok", row.latency === undefined ? 1000 : row.latency, row.provider, row.ttft === undefined ? 200 : row.ttft, row.error ?? 0);
}

describe("Tiered speed routing: recent measures", () => {
  it("uses the recent traffic median when 10+ completed requests with completion >= 20 fall in the window", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    // 30 tokens in 800 ms generation = 37.5 tok/s; 10 rows.
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 200, latency: 1000 })));
    // Short streams (< 20 tokens) and old rows outside the window are left out.
    insertRequest(db, Array.from({ length: 5 }, (_, i) => ({ at: now - 50_000 + i * 1000, provider: "deepinfra", completion: 10, ttft: 100, latency: 10_000 })));
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 120 * 60_000 + i * 1000, provider: "deepinfra", completion: 500, ttft: 100, latency: 1000 })));
    const measures = recentMeasures(sqlOf(db), now, 45 * 60_000);
    const key = measureKey(MODEL, "deepinfra", "luminal");
    const measure = measures.get(key)!;
    assert.equal(measure.source, "traffic");
    assert.equal(measure.sampleCount, 10);
    assert.equal(measure.tokensPerSecond, 37.5);
    assert.equal(measure.ttftMs, 200);
    assert.equal(measure.windowMs, 45 * 60_000);
  });

  it("ENG-1038: computes first-token p90 from recent traffic and probes", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    insertRequest(
      db,
      // latency 2000 keeps every row completed (latency > ttft) so the traffic branch applies.
      Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", completion: 30, latency: 2000, ttft: (i + 1) * 100 })),
    );
    const traffic = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(traffic.ttftMs, 550);
    assert.equal(traffic.ttftP90Ms, 900);

    db.prepare("DELETE FROM requests").run();
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    for (const [ttft, tps] of [[300, 100], [400, 140], [500, 160]] as const) insertProbe.run(now - 5 * 60_000, "deepinfra", MODEL, 1, ttft, tps, 40);
    const probes = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(probes.source, "probes");
    assert.equal(probes.ttftP90Ms, 500);
  });

  it("falls back to 3+ probes when traffic is thin, first in the window, then in the last 24h; no measure with neither", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    // Only 9 recent traffic rows: too thin for a traffic measure.
    insertRequest(db, Array.from({ length: 9 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 200, latency: 1000 })));
    // 3 fresh probes in the window.
    for (const tps of [100, 140, 160]) insertProbe.run(now - 5 * 60_000, "deepinfra", MODEL, 1, 300, tps, 40);
    const window = recentMeasures(sqlOf(db), now, 45 * 60_000);
    const fresh = window.get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(fresh.source, "probes");
    assert.equal(fresh.sampleCount, 3);
    assert.equal(fresh.tokensPerSecond, 140);
    // ENG-966: 9 traffic rows are too few for traffic speed, but their TTFT (200) beats the probe TTFT (300).
    assert.equal(fresh.ttftMs, 200);
    assert.equal(fresh.ttftSource, "traffic");
    assert.equal(fresh.trafficTtftSamples, 9);
    // With only 2 traffic rows, TTFT stays from the probes.
    db.prepare("DELETE FROM requests").run();
    insertRequest(db, Array.from({ length: 2 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 200, latency: 1000 })));
    const thin = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(thin.source, "probes");
    assert.equal(thin.sampleCount, 3);
    assert.equal(thin.ttftMs, 300);
    assert.equal(thin.ttftSource, "probes");
    assert.equal(thin.trafficTtftSamples, 2);
    // Probes older than the window but inside 24h still measure (thin traffic fallback).
    db.prepare("DELETE FROM provider_probes").run();
    for (const tps of [150, 170, 190]) insertProbe.run(now - 3 * 60 * 60_000, "openrelay", MODEL, 1, 400, tps, 40);
    const stale = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "openrelay", "luminal"))!;
    assert.equal(stale.source, "probes");
    assert.equal(stale.tokensPerSecond, 170);
    // Failed probes do not count; 2 ok probes is too few for a measure.
    db.prepare("DELETE FROM provider_probes").run();
    for (const tps of [150, 170]) insertProbe.run(now - 60_000, "relace", MODEL, 1, 400, tps, 40);
    insertProbe.run(now - 60_000, "relace", MODEL, 0, null, null, null);
    assert.equal(recentMeasures(sqlOf(db), now, 45 * 60_000).has(measureKey(MODEL, "relace", "luminal")), false);
  });

  it("ENG-966: prefers traffic TTFT over probe TTFT when 3+ successful traffic rows exist, even while speed comes from probes", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    for (const tps of [348, 348, 348]) insertProbe.run(now - 5 * 60_000, "inferact", MODEL, 1, 729, tps, 50);
    insertRequest(db, [4800, 5000, 5200, 19000].map((ttft, i) => ({ at: now - 60_000 + i * 1000, provider: "inferact", completion: 30, ttft, latency: 20_000 })));
    const measure = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "inferact", "luminal"))!;
    assert.equal(measure.source, "probes");
    assert.equal(measure.tokensPerSecond, 348);
    assert.equal(measure.ttftMs, 5100);
    assert.equal(measure.ttftSource, "traffic");
    assert.equal(measure.trafficTtftSamples, 4);
    assert.equal(measure.sampleCount, 3);
  });

  it("ENG-966: computes the 24h baseline TTFT median only with 20+ successful traffic samples", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    for (const tps of [300, 310, 320]) insertProbe.run(now - 5 * 60_000, "inferact", MODEL, 1, 500, tps, 50);
    insertRequest(db, Array.from({ length: 25 }, (_, i) => ({ at: now - 3 * 3_600_000 + i * 1000, provider: "inferact", completion: 30, ttft: 2000, latency: 3000 })));
    const withBaseline = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "inferact", "luminal"))!;
    assert.equal(withBaseline.baselineTtftMs, 2000);
    assert.equal(withBaseline.baselineTtftSamples, 25);
    // Fewer than 20 baseline samples: no baseline median.
    db.prepare("DELETE FROM requests").run();
    insertRequest(db, Array.from({ length: 19 }, (_, i) => ({ at: now - 3 * 3_600_000 + i * 1000, provider: "inferact", completion: 30, ttft: 2000, latency: 3000 })));
    const withoutBaseline = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "inferact", "luminal"))!;
    assert.equal(withoutBaseline.baselineTtftMs, null);
    assert.equal(withoutBaseline.baselineTtftSamples, 19);
  });

  it("ENG-939: no 24h probe fallback when the recent window has failed attempts", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    insertRequest(db, Array.from({ length: 12 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "inferact", error: 1, status: "upstream_error", completion: 0 })));
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    for (const tps of [380, 395, 410]) insertProbe.run(now - 3 * 60 * 60_000, "inferact", MODEL, 1, 200, tps, 50);
    for (const tps of [70, 75, 80]) insertProbe.run(now - 3 * 60 * 60_000, "openrelay", MODEL, 1, 300, tps, 50);
    const measures = recentMeasures(sqlOf(db), now, 45 * 60_000);
    assert.equal(measures.has(measureKey(MODEL, "inferact", "luminal")), false);
    assert.equal(measures.has(measureKey(MODEL, "openrelay", "luminal")), true);
  });

  it("ENG-939: failing flag on failures/successes and on a failure rate over 20% with 10+ attempts", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    // relace: 10 failed requests + 3 good probes in the window -> 10/13 = 77% > 20% with 13 >= 10 attempts.
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "relace", error: 1, status: "upstream_error", completion: 0 })));
    for (const tps of [250, 260, 270]) insertProbe.run(now - 5 * 60_000, "relace", MODEL, 1, 200, tps, 50);
    // deepinfra: 10 completed good requests + 3 failed probes -> 3/13 = 23% > 20%.
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 200, latency: 1000 })));
    for (let i = 0; i < 3; i++) insertProbe.run(now - 5 * 60_000, "deepinfra", MODEL, 0, null, null, null);
    // openrelay: 10 completed good requests + 1 failed probe -> 1/11 = 9%.
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "openrelay", completion: 30, ttft: 200, latency: 1000 })));
    insertProbe.run(now - 5 * 60_000, "openrelay", MODEL, 0, null, null, null);
    const measures = recentMeasures(sqlOf(db), now, 45 * 60_000);
    const relace = measures.get(measureKey(MODEL, "relace", "luminal"))!;
    assert.equal(relace.source, "probes");
    assert.equal(relace.failing, true);
    assert.equal(relace.recentAttempts, 13);
    assert.equal(relace.recentFailures, 10);
    const deepinfra = measures.get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(deepinfra.source, "traffic");
    assert.equal(deepinfra.failing, true);
    assert.equal(deepinfra.recentAttempts, 13);
    assert.equal(deepinfra.recentFailures, 3);
    const openrelay = measures.get(measureKey(MODEL, "openrelay", "luminal"))!;
    assert.equal(openrelay.source, "traffic");
    assert.equal(openrelay.failing, false);
    assert.equal(openrelay.recentAttempts, 11);
    assert.equal(openrelay.recentFailures, 1);
  });
});

describe("ENG-1115: speed measures exclude admin and internal-account traffic", () => {
  it("recentMeasures ignores is_admin=1 rows in the window and the 24h TTFT baseline", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    // 10 external completed rows: 30 tokens in 800 ms = 37.5 tok/s, TTFT 200.
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 200, latency: 1000 })));
    // 12 admin/internal rows, newer and slower: must not count in samples, TTFT, attempts or baseline.
    insertRequest(db, Array.from({ length: 12 }, (_, i) => ({ at: now - 30_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 900, latency: 5000, admin: true })));
    insertRequest(db, Array.from({ length: 25 }, (_, i) => ({ at: now - 3 * 3_600_000 + i * 1000, provider: "deepinfra", completion: 30, ttft: 9000, latency: 20_000, admin: true })));
    const measure = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(measure.source, "traffic");
    assert.equal(measure.sampleCount, 10);
    assert.equal(measure.tokensPerSecond, 37.5);
    assert.equal(measure.ttftMs, 200);
    assert.equal(measure.trafficTtftSamples, 10);
    assert.equal(measure.recentAttempts, 10);
    assert.equal(measure.recentFailures, 0);
    assert.equal(measure.failing, false);
    assert.equal(measure.baselineTtftSamples, 0);
    assert.equal(measure.baselineTtftMs, null);
  });

  it("recentMeasures: admin rows alone never measure traffic and admin failures never fail an upstream", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    for (const tps of [100, 140, 160]) insertProbe.run(now - 5 * 60_000, "deepinfra", MODEL, 1, 300, tps, 40);
    // Only admin traffic in the window: the measure comes from the probes, with no traffic attempts.
    insertRequest(db, Array.from({ length: 12 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "deepinfra", error: 1, status: "upstream_error", completion: 0, admin: true })));
    const fromProbes = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "deepinfra", "luminal"))!;
    assert.equal(fromProbes.source, "probes");
    assert.equal(fromProbes.recentAttempts, 3);
    assert.equal(fromProbes.recentFailures, 0);
    assert.equal(fromProbes.failing, false);
    assert.equal(fromProbes.trafficTtftSamples, 0);
    // 10 good external rows + 12 admin failures: only the external rows count.
    db.prepare("DELETE FROM requests").run();
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "relace", completion: 30, ttft: 200, latency: 1000 })));
    insertRequest(db, Array.from({ length: 12 }, (_, i) => ({ at: now - 50_000 + i * 1000, provider: "relace", error: 1, status: "upstream_error", completion: 0, admin: true })));
    const relace = recentMeasures(sqlOf(db), now, 45 * 60_000).get(measureKey(MODEL, "relace", "luminal"))!;
    assert.equal(relace.source, "traffic");
    assert.equal(relace.recentAttempts, 10);
    assert.equal(relace.recentFailures, 0);
    assert.equal(relace.failing, false);
  });

  it("modelMeasures (24h /v1/providers) ignores is_admin=1 rows", async () => {
    const service = await createService(BASE_ENV);
    const db = dbOf(service);
    db.prepare("DELETE FROM requests").run();
    db.prepare("DELETE FROM provider_probes").run();
    const now = service.clock.now;
    insertRequest(db, Array.from({ length: 25 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "luminal", completion: 30, ttft: 5000, latency: 6000, admin: true })));
    assert.equal(modelMeasures(sqlOf(db), now).get(MODEL), undefined);
    insertRequest(db, Array.from({ length: 20 }, (_, i) => ({ at: now - 120_000 + i * 1000, provider: "luminal", completion: 30, ttft: 300, latency: 1300 })));
    const measure = modelMeasures(sqlOf(db), now).get(MODEL)!;
    assert.equal(measure.source, "traffic");
    assert.equal(measure.sampleCount, 20);
    assert.equal(measure.ttftMs, 300);
    assert.equal(measure.successRate24h, 1);
  });
});

// ─── End to end through the Directory object and the service ─────────────────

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

const EVAL_STEP = 300_000 + 1_000;
const advance = (service: Service) => {
  service.clock.now += EVAL_STEP;
};

let ips = 0;
const chat = async (service: Service, githubId: number, login: string, content = "hello") => {
  const token = (await service.signIn({ id: githubId, login })).access_token;
  return service.request("POST", "/v1/chat/completions", { token, ip: `10.94.${Math.floor(++ips / 250) % 250}.${ips % 250}`, body: { model: MODEL, messages: [{ role: "user", content }] } });
};

// ENG-815 cache-aware routing: tiers default to a 25% switch-speed margin so small speed gains
// never move the tier's first choice. Set the margin to 0 to keep the ENG-904 floor behaviour.
const PAID_ENV_NO_MARGIN = { OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", TIERED_SPEED_ROUTING: "true", ...ALL_ON, LUMINAL_CREDIT_USD: "0", TIER_SWITCH_SPEED_MARGIN_PERCENT: "0" };

async function worldNoMargin(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ ...PAID_ENV_NO_MARGIN, ...vars });
  const admin = await adminCookie(service);
  return { service, admin };
}

let newChats = 0;
const newChat = (service: Service, githubId: number, login: string) => chat(service, githubId, login, `conversation-${++newChats}`);

const PAID_ENV = { OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", TIERED_SPEED_ROUTING: "true", ...ALL_ON, LUMINAL_CREDIT_USD: "0" };

async function tieredWorld(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ ...PAID_ENV, ...vars });
  const admin = await adminCookie(service);
  return { service, admin };
}

async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

function lastUpstream(service: Service): string {
  return (dbOf(service).prepare("SELECT upstream FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>).upstream;
}

function tierRow(service: Service, tier: string, provider: string): Record<string, any> {
  return dbOf(service).prepare("SELECT below, streak, tokens_per_second, source, samples, evaluated_at FROM tier_speed_routing WHERE model = ? AND tier = ? AND provider = ?").get(MODEL, tier, provider) as Record<string, any>;
}

function orderRow(service: Service, tier: string): Record<string, any> {
  return dbOf(service).prepare("SELECT first_choice, backups, evaluated_at FROM tier_speed_order WHERE model = ? AND tier = ?").get(MODEL, tier) as Record<string, any>;
}

describe("Tiered speed routing: Directory evaluation (integration)", () => {
  it("routes each tier by its own floor, records the Inferact → Relace → DeepInfra shadow order, and exposes it on /admin/providers", async () => {
    const { service, admin } = await tieredWorld();
    // ENG-901 numbers from probes: Inferact 395, Relace 260, DeepInfra 140, Open Relay 75.
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));
    // Free caller (bob): Open Relay first, prepaid first.
    const free = await chat(service, 101, "bob");
    assert.equal(free.status, 200, await free.clone().text());
    assert.equal(lastUpstream(service), "openrelay");
    // Paid caller (alice on Starter): Inferact first.
    await subscribe(service, "starter", 100);
    const paid = await chat(service, 100, "alice");
    assert.equal(paid.status, 200, await paid.clone().text());
    assert.equal(lastUpstream(service), "inferact");
    // Internal caller (owner, an admin): Inferact first.
    const internal = await chat(service, ADMIN_ID, "owner");
    assert.equal(internal.status, 200, await internal.clone().text());
    assert.equal(lastUpstream(service), "inferact");

    // First evaluation: Relace is below the internal floor (260 < 300): streak 1, not yet demoted.
    assert.deepEqual({ below: tierRow(service, "internal", "relace").below, streak: tierRow(service, "internal", "relace").streak }, { below: 0, streak: 1 });
    // Paid: Relace (260) is in the 200-300 band, above the paid floor: never flagged.
    assert.deepEqual({ below: tierRow(service, "paid", "relace").below, streak: tierRow(service, "paid", "relace").streak }, { below: 0, streak: 0 });
    // DeepInfra (140) is below both floors: its streak counts.
    assert.equal(tierRow(service, "internal", "deepinfra").streak, 1);
    // Free: Open Relay (75 >= 60) is at the free floor.
    assert.deepEqual({ below: tierRow(service, "free", "openrelay").below, streak: tierRow(service, "free", "openrelay").streak }, { below: 0, streak: 0 });

    // Second evaluation: Relace demoted for internal (2 consecutive below the 300 floor).
    advance(service);
    assert.equal((await chat(service, ADMIN_ID, "owner")).status, 200);
    assert.deepEqual({ below: tierRow(service, "internal", "relace").below, streak: tierRow(service, "internal", "relace").streak }, { below: 1, streak: 0 });
    assert.equal(tierRow(service, "paid", "relace").below, 0);
    assert.equal(lastUpstream(service), "inferact");

    // Shadow order per tier (Sina's acceptance): Inferact → Relace → DeepInfra.
    assert.deepEqual({ first: orderRow(service, "paid").first_choice, backups: JSON.parse(orderRow(service, "paid").backups) }, { first: "inferact", backups: ["relace", "deepinfra", "openrelay"] });
    assert.deepEqual({ first: orderRow(service, "internal").first_choice, backups: JSON.parse(orderRow(service, "internal").backups) }, { first: "inferact", backups: ["relace", "deepinfra", "openrelay"] });
    assert.deepEqual({ first: orderRow(service, "free").first_choice, backups: JSON.parse(orderRow(service, "free").backups).slice(0, 3) }, { first: "openrelay", backups: ["deepinfra", "inferact", "relace"] });

    // /admin/providers shows the rules, per-tier candidates, states, chosen order and Ultra Fast monitoring.
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as {
      routing: {
        tiered: {
          enabled: boolean;
          rules: Record<string, any>;
          models: Array<{ id: string; tiers: Array<{ tier: string; minTokensPerSecond: number; targetTokensPerSecond: number; firstChoice: string | null; backups: string[]; evaluatedAt: string | null; current: { firstChoice: string | null; backups: string[] }; candidates: Array<Record<string, any>> }> }>;
          ultraFast: Record<string, any>;
        };
      };
    };
    const tiered = view.routing.tiered;
    assert.equal(tiered.enabled, true);
    assert.equal(tiered.rules.minTokensPerSecond.internal, 300);
    assert.equal(tiered.rules.minTokensPerSecond.paid, 200);
    assert.equal(tiered.rules.minTokensPerSecond.free, 60);
    assert.equal(tiered.rules.targetTokensPerSecond.paid, 300);
    assert.equal(tiered.rules.evaluationIntervalMs, 300_000);
    assert.equal(tiered.rules.switchEvaluations, 2);
    assert.equal(tiered.rules.ultraTargetTps, 1200);
    assert.equal(tiered.rules.ultraFloorTps, 800);
    const model = tiered.models.find((entry) => entry.id === MODEL)!;
    assert.deepEqual(model.tiers.map((tier) => tier.tier), ["internal", "paid", "free"]);
    const internalTier = model.tiers.find((tier) => tier.tier === "internal")!;
    assert.equal(internalTier.firstChoice, "inferact");
    assert.deepEqual(internalTier.backups, ["relace", "deepinfra", "openrelay"]);
    assert.equal(internalTier.minTokensPerSecond, 300);
    assert.ok(internalTier.evaluatedAt);
    const relace = internalTier.candidates.find((candidate) => candidate.provider === "relace")!;
    assert.deepEqual({ tokensPerSecond: relace.tokensPerSecond, source: relace.source, sampleCount: relace.sampleCount, band: relace.band, below: relace.below, role: relace.role }, { tokensPerSecond: 260, source: "probes", sampleCount: 3, band: "below", below: true, role: "emergency" });
    const paidTier = model.tiers.find((tier) => tier.tier === "paid")!;
    const paidRelace = paidTier.candidates.find((candidate) => candidate.provider === "relace")!;
    assert.deepEqual({ band: paidRelace.band, below: paidRelace.below, role: paidRelace.role }, { band: "min", below: false, role: "backup" });
    const freeTier = model.tiers.find((tier) => tier.tier === "free")!;
    const freeInferact = freeTier.candidates.find((candidate) => candidate.provider === "inferact")!;
    assert.deepEqual({ band: freeInferact.band, excluded: freeInferact.excluded, role: freeInferact.role }, { band: "target", excluded: true, role: "emergency" });
    assert.equal(freeTier.firstChoice, "openrelay");
    // Ultra Fast: measured from probes/requests, flagged against the 800 floor / 1200 target.
    assert.equal(tiered.ultraFast.model, ULTRAFAST);
    assert.equal(tiered.ultraFast.floorTps, 800);
    assert.equal(tiered.ultraFast.targetTps, 1200);
    assert.equal(tiered.ultraFast.belowFloor, false);
  });

  it("hysteresis end to end: one slow evaluation does not flip the first choice; demote after 2, recover after 2; traffic in the window overrides probes", async () => {
    const { service } = await worldNoMargin();
    await subscribe(service, "plus", 100);
    // Inferact fast (350), Relace just under the internal 300 floor (280), paid: both qualify.
    const start = service.clock.now;
    setProbes(service, [...probeSet({ inferact: 350, relace: 280, deepinfra: 140, openrelay: 75 }, start)]);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 0 });

    // One slow evaluation for Inferact (120 tok/s): not demoted yet (streak 1), still first choice.
    advance(service);
    setProbes(service, probeSet({ inferact: 120, relace: 280, deepinfra: 140, openrelay: 75 }, service.clock.now));
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 1 });
    assert.equal(lastUpstream(service), "inferact");
    assert.equal(orderRow(service, "paid").first_choice, "inferact");

    // Second consecutive slow evaluation: Inferact is demoted; Relace (280, above the paid floor) takes over.
    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 0 });
    assert.equal(lastUpstream(service), "relace");
    assert.equal(orderRow(service, "paid").first_choice, "relace");

    // Inferact recovers (350): one good evaluation is not enough; it returns after the second.
    advance(service);
    setProbes(service, probeSet({ inferact: 350, relace: 280, deepinfra: 140, openrelay: 75 }, service.clock.now));
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 1 });
    assert.equal(lastUpstream(service), "relace");
    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 0 });
    assert.equal(lastUpstream(service), "inferact");

    // Real traffic in the recent window replaces the probes: 10 Relace requests at 320 and Inferact at 150 demote Inferact.
    const db = dbOf(service);
    const now = service.clock.now;
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 30_000 + i * 100, provider: "inferact", completion: 320, ttft: 200, latency: 1200 })));
    // 320 tokens in 1000 ms = 320 tok/s.
    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    const row = tierRow(service, "paid", "inferact");
    assert.equal(row.source, "traffic");
    assert.equal(row.samples, 10);
    assert.equal(row.tokens_per_second, 320);
  });

  it("ENG-939: all failing in the window plus good 24h probes = demoted after 2 evaluations", async () => {
    const { service } = await worldNoMargin();
    await subscribe(service, "plus", 100);
    setProbes(service, probeSet({ inferact: 395, relace: 260 }, service.clock.now));
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 0 });

    // Inferact's good probes are 2h old (outside 45 min, inside 24h); 12 failed requests in the window.
    setProbes(service, [
      ...probeSet({ inferact: 395 }, service.clock.now - 2 * 3_600_000),
      ...probeSet({ relace: 260 }, service.clock.now),
    ]);
    const db = dbOf(service);
    const now = service.clock.now;
    insertRequest(db, Array.from({ length: 12 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "inferact", error: 1, status: "upstream_error", completion: 0 })));

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 1 });
    assert.equal(lastUpstream(service), "relace");

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 0 });
    assert.equal(lastUpstream(service), "relace");
    assert.equal(orderRow(service, "paid").first_choice, "relace");
  });

  it("ENG-939: a failing provider with plenty of completed traffic is demoted after 2 evaluations and recovers after 2 good checks", async () => {
    const { service } = await worldNoMargin();
    await subscribe(service, "plus", 100);
    setProbes(service, probeSet({ inferact: 395, relace: 260 }, service.clock.now));
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.equal(lastUpstream(service), "inferact");

    const db = dbOf(service);
    const now = service.clock.now;
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "inferact", completion: 320, ttft: 200, latency: 1200 })));
    insertRequest(db, Array.from({ length: 5 }, (_, i) => ({ at: now - 50_000 + i * 1000, provider: "inferact", error: 1, status: "upstream_error", completion: 0 })));

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 1 });
    assert.equal(lastUpstream(service), "inferact");

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 0 });
    assert.equal(lastUpstream(service), "relace");
    assert.equal(orderRow(service, "paid").first_choice, "relace");

    // Recovery: clear the failed traffic and add 10 fresh good requests at 350 tok/s.
    db.prepare("DELETE FROM requests WHERE upstream = 'inferact'").run();
    const recoveryNow = service.clock.now;
    insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: recoveryNow - 60_000 + i * 1000, provider: "inferact", completion: 350, ttft: 200, latency: 1200 })));
    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 1 });
    assert.equal(lastUpstream(service), "relace");
    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 0 });
    assert.equal(lastUpstream(service), "inferact");
  });

  it("ENG-966: an absolute TTFT cap demotes a provider whose traffic TTFT exceeds it even while speed comes from probes", async () => {
    const { service, admin } = await worldNoMargin({ TIER_MAX_TTFT_MS_PAID: "5000" });
    await subscribe(service, "plus", 100);
    setProbes(service, probeSet({ inferact: 395, relace: 260 }, service.clock.now));
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 0 });

    // 4 recent Inferact traffic rows with TTFT 9000 ms: too few for traffic speed, but enough for traffic TTFT.
    const db = dbOf(service);
    const now = service.clock.now;
    insertRequest(db, Array.from({ length: 4 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "inferact", completion: 30, ttft: 9000, latency: 9100 })));

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 1 });
    assert.equal(lastUpstream(service), "inferact");

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 0 });
    assert.equal(lastUpstream(service), "relace");
    assert.equal(orderRow(service, "paid").first_choice, "relace");

    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as {
      routing: { tiered: { models: Array<{ id: string; tiers: Array<{ tier: string; candidates: Array<Record<string, any>> }> }> } };
    };
    const paidTier = view.routing.tiered.models.find((entry) => entry.id === MODEL)!.tiers.find((tier) => tier.tier === "paid")!;
    const inferact = paidTier.candidates.find((candidate) => candidate.provider === "inferact")!;
    assert.deepEqual({ ttftMs: inferact.ttftMs, ttftSource: inferact.ttftSource, ttftOk: inferact.ttftOk, band: inferact.band }, { ttftMs: 9000, ttftSource: "traffic", ttftOk: false, band: "below" });
  });

  it("ENG-966: a relative baseline TTFT ratio demotes a provider whose traffic TTFT exceeds 2x its 24h baseline", async () => {
    const { service } = await worldNoMargin({ TIER_MAX_TTFT_MS_PAID: "0", TIER_TTFT_BASELINE_RATIO_PERCENT: "200" });
    await subscribe(service, "plus", 100);
    setProbes(service, probeSet({ inferact: 395, relace: 260 }, service.clock.now));
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.equal(lastUpstream(service), "inferact");

    const db = dbOf(service);
    const now = service.clock.now;
    // 25 baseline rows 3h ago (outside the 45 min recent window, inside 24h): baseline TTFT 2000 ms.
    insertRequest(db, Array.from({ length: 25 }, (_, i) => ({ at: now - 3 * 3_600_000 + i * 1000, provider: "inferact", completion: 30, ttft: 2000, latency: 3000 })));
    // 4 recent rows with TTFT 5200 ms: 2.6x the baseline, over the 200% ratio.
    insertRequest(db, Array.from({ length: 4 }, (_, i) => ({ at: now - 60_000 + i * 1000, provider: "inferact", completion: 30, ttft: 5200, latency: 5300 })));

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 0, streak: 1 });
    assert.equal(lastUpstream(service), "inferact");

    advance(service);
    assert.equal((await newChat(service, 100, "alice")).status, 200);
    assert.deepEqual({ below: tierRow(service, "paid", "inferact").below, streak: tierRow(service, "paid", "inferact").streak }, { below: 1, streak: 0 });
    assert.equal(lastUpstream(service), "relace");
    assert.equal(orderRow(service, "paid").first_choice, "relace");
  });

  it("Ultra Fast monitoring: rolling median against the 800 floor with 2-evaluation hysteresis, so one slow evaluation does not flag it", async () => {
    const { service, admin } = await tieredWorld();
    const db = dbOf(service);
    // 10 ultra-fast requests: 300 tokens in 500 ms = 600 tok/s (below the 800 floor).
    const seedUltra = (completion: number, ttft = 100, latency = 600) => {
      db.prepare("DELETE FROM requests WHERE model = ?").run(ULTRAFAST);
      insertRequest(db, Array.from({ length: 10 }, (_, i) => ({ at: service.clock.now - 60_000 + i * 1000, provider: "fireworks", model: ULTRAFAST, completion, ttft, latency })));
    };
    seedUltra(300);
    // Evaluation 1 at 600 tok/s: below the floor, streak 1, not flagged yet.
    assert.equal((await chat(service, 101, "bob")).status, 200);
    let ultra = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as { routing: { tiered: { ultraFast: Record<string, any> } } };
    assert.equal(ultra.routing.tiered.ultraFast.tokensPerSecond, 600);
    assert.equal(ultra.routing.tiered.ultraFast.belowTarget, true);
    assert.equal(ultra.routing.tiered.ultraFast.belowFloor, false);
    // Evaluation 2 at 600: flagged below the 800 floor (2 consecutive evaluations).
    advance(service);
    assert.equal((await chat(service, 101, "bob")).status, 200);
    ultra = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as { routing: { tiered: { ultraFast: Record<string, any> } } };
    assert.equal(ultra.routing.tiered.ultraFast.belowFloor, true);
    // Back above the floor (450 tokens in 500 ms = 900 tok/s): one evaluation does not clear the flag, the second does.
    seedUltra(450);
    advance(service);
    assert.equal((await chat(service, 101, "bob")).status, 200);
    ultra = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as { routing: { tiered: { ultraFast: Record<string, any> } } };
    assert.equal(ultra.routing.tiered.ultraFast.tokensPerSecond, 900);
    assert.equal(ultra.routing.tiered.ultraFast.belowFloor, true);
    advance(service);
    assert.equal((await chat(service, 101, "bob")).status, 200);
    ultra = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as { routing: { tiered: { ultraFast: Record<string, any> } } };
    assert.equal(ultra.routing.tiered.ultraFast.belowFloor, false);
  });

  it("fails over a too-long prompt from the tier's first choice to the next in its order", async () => {
    const { service } = await tieredWorld();
    // Free: Open Relay first (75), DeepInfra second (140, prepaid). Open Relay rejects a too-long
    // prompt (400 context_length_exceeded) -> DeepInfra, not Luminal.
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));
    service.setOpenRelay(() => Response.json({ error: { message: "prompt too long", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 }));
    const response = await chat(service, 101, "bob");
    assert.equal(response.status, 200, await response.clone().text());
    const rows = (dbOf(service).prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>).filter((row) => row.upstream !== "");
    assert.deepEqual(rows.map((entry) => [entry.upstream, entry.status]), [["openrelay", "upstream_context"], ["deepinfra", "ok"]]);
    assert.equal(service.calls.luminal.length, 0);
    assert.equal(service.calls.inferact.length, 0);
  });
});

describe("ENG-1164: large GitHub Copilot prompts skip Relace as the first choice", () => {
  // Paid tier with Inferact below its floor: Relace (260) is the first choice, DeepInfra (140) is only
  // below the target band (not below floor, so it is a qualifying backup), Open Relay (75) is below
  // floor (emergency), and Luminal is the model's own provider.
  const relaceFirstView: TieredRoutingView = {
    measures: measuresOf({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }),
    states: statesOf("paid", { inferact: { below: true }, relace: { below: false }, deepinfra: { below: false }, openrelay: { below: true } }),
  };

  it("the cutoff constant is 31,000 tokens", () => {
    assert.equal(RELACE_COPILOT_MAX_PROMPT_TOKENS, 31_000);
  });

  it("copilot above the cutoff starts on the next non-Relace provider and keeps Relace as a backup", () => {
    const config = readFreeConfig(TIERED_ON);
    const gate = gateWith(relaceFirstView);
    // Sanity: without the client or prompt size, Relace is first.
    assert.equal(routeFor(config, gate, "paid", undefined, undefined)!.provider, "relace");
    const served = routeFor(config, gate, "paid", "tool:copilot", 31_001)!;
    assert.equal(served.provider, "deepinfra");
    assert.equal(served.backups[0], "relace", "Relace stays the first failover backup");
    assert.ok(!served.emergency.includes("relace"), "a qualifying provider is a backup, not an emergency one");
    assert.ok(!served.emergency.includes("deepinfra"), "the new first choice is not an emergency backup");
  });

  it("copilot at or below the cutoff stays on Relace", () => {
    const config = readFreeConfig(TIERED_ON);
    const gate = gateWith(relaceFirstView);
    assert.equal(routeFor(config, gate, "paid", "tool:copilot", 30_999)!.provider, "relace");
    assert.equal(routeFor(config, gate, "paid", "tool:copilot", 31_000)!.provider, "relace");
  });

  it("only tool:copilot is affected: other clients and no client stay on Relace for a huge prompt", () => {
    const config = readFreeConfig(TIERED_ON);
    const gate = gateWith(relaceFirstView);
    assert.equal(routeFor(config, gate, "paid", "tool:openai-sdk", 500_000)!.provider, "relace");
    assert.equal(routeFor(config, gate, "paid", undefined, 500_000)!.provider, "relace");
    assert.equal(routeFor(config, gate, "paid", "tool:claude-code", 500_000)!.provider, "relace");
  });

  it("avoidRelaceFirstForCopilot: copilot + large prompt moves off Relace, keeps Relace as a backup", () => {
    const serving = { provider: "relace", backups: ["deepinfra", "openrelay", "luminal"], emergency: ["openrelay", "luminal"], fallback: false };
    const moved = avoidRelaceFirstForCopilot(serving, "tool:copilot", 31_001);
    assert.equal(moved.provider, "deepinfra");
    assert.deepEqual(moved.backups, ["relace", "openrelay", "luminal"]);
    assert.deepEqual(moved.emergency, ["openrelay", "luminal"]);
    assert.equal(moved.fallback, false);
    // The input is not mutated.
    assert.equal(serving.provider, "relace");
    assert.deepEqual(serving.backups, ["deepinfra", "openrelay", "luminal"]);
  });

  it("avoidRelaceFirstForCopilot: Relace with no other provider stays first", () => {
    const alone = { provider: "relace", fallback: false };
    assert.deepEqual(avoidRelaceFirstForCopilot(alone, "tool:copilot", 500_000), alone);
    const onlyEmpty = { provider: "relace", backups: [], emergency: [], fallback: false };
    assert.deepEqual(avoidRelaceFirstForCopilot(onlyEmpty, "tool:copilot", 500_000), onlyEmpty);
  });

  it("avoidRelaceFirstForCopilot: non-copilot, missing prompt size and at/below cutoff are unchanged", () => {
    const serving = { provider: "relace", backups: ["deepinfra", "openrelay"], fallback: false };
    assert.deepEqual(avoidRelaceFirstForCopilot(serving, "tool:openai-sdk", 500_000), serving);
    assert.deepEqual(avoidRelaceFirstForCopilot(serving, undefined, 500_000), serving);
    assert.deepEqual(avoidRelaceFirstForCopilot(serving, "tool:copilot", undefined), serving);
    assert.deepEqual(avoidRelaceFirstForCopilot(serving, "tool:copilot", 31_000), serving);
    assert.deepEqual(avoidRelaceFirstForCopilot(serving, "tool:copilot", 30_999), serving);
    assert.equal(avoidRelaceFirstForCopilot(serving, "tool:copilot", 31_001).provider, "deepinfra");
  });

  it("avoidRelaceFirstForCopilot: a non-Relace first choice keeps Relace in the failover list unchanged", () => {
    const serving = { provider: "inferact", backups: ["relace", "deepinfra"], emergency: ["relace"], fallback: false };
    const kept = avoidRelaceFirstForCopilot(serving, "tool:copilot", 31_001);
    assert.equal(kept.provider, "inferact");
    assert.deepEqual(kept.backups, ["relace", "deepinfra"]);
    assert.deepEqual(kept.emergency, ["relace"]);
    const noRelace = { provider: "inferact", backups: ["deepinfra"], fallback: false };
    assert.deepEqual(avoidRelaceFirstForCopilot(noRelace, "tool:copilot", 31_001), noRelace);
  });
});
