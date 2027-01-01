/**
 * ENG-904: tiered minimum-speed routing for Standard DeepSeek 1214. The pure half: the per-tier
 * rules read from runtime config, the callers' tiers, the demotion/recovery hysteresis and the
 * ranked order a tier comes out with. No I/O, so it is unit-testable; the Directory object
 * evaluates and stores the per-(model, tier, provider) state (provider-store.ts
 * tier_speed_routing / tier_speed_order) and routeServing (app.ts) applies the order per request.
 *
 * Tiers (Sina, 20 Dec 13:43 SGT):
 *   internal  admins and internal service accounts (`unmetered`): floor 300 tok/s
 *   paid      an active paid plan (trials count as free): floor 200 tok/s, target 300+
 *   free      everyone else: floor 60 tok/s, prepaid providers first, never cash on free
 *             while a prepaid provider qualifies
 *
 * Order among ready first-choice upstreams:
 *   1. qualifying = a valid recent measure and not flagged below the tier floor;
 *   2. providers at or above the tier target (paid 300+) before the ones only at the floor
 *      (paid 200-300), then the tier's `tierPriority` order inside the same band, then faster
 *      measured speed, then configured order;
 *   3. for free, providers in `tierExcludeFromFirst.free` (cash providers) only qualify when no
 *      other provider qualifies;
 *   4. everything else ready is an emergency backup, never removed: below-floor or excluded
 *      measured providers fastest first, then unmeasured ones in configured order.
 *
 * Hysteresis: a provider is flagged `below` only after `tierSwitchEvaluations` consecutive
 * evaluations below its tier floor (or without a valid measure), and returns to first choice
 * only after `tierSwitchEvaluations` consecutive evaluations at or above the floor, so one slow
 * sample never flaps the route and loses prompt cache.
 */

import type { FreeModel } from "./models.js";
import { measureKey, TTFT_BASELINE_MIN_SAMPLES, type SpeedMeasure } from "./provider-store.js";
import { isProviderId, isRegistryProvider, providerSpec, REGISTRY_DEFAULTS, type ProviderId, type RegistrySettingsConfig } from "./providers.js";

export type SpeedTier = "internal" | "paid" | "free";
export const SPEED_TIERS: readonly SpeedTier[] = ["internal", "paid", "free"];

export const TIER_MEASURE_WINDOW_MIN_MS = 30 * 60_000;
export const TIER_MEASURE_WINDOW_MAX_MS = 60 * 60_000;
/** ENG-904: the Ultra Fast target/floor the admin view flags against (updated 20 Dec 14:25 SGT: 1200 / 800). */
export const ULTRA_TARGET_TPS = 1200;
export const ULTRA_FLOOR_TPS = 800;

/**
 * The tiered rules resolved from runtime settings, with defaults. ENG-966: the floor gate also
 * checks TTFT against an optional absolute cap per tier and an optional ratio of the 24h
 * baseline TTFT (default thresholds 4000/6000/10000 ms and 200% baseline ratio; 0 turns them off).
 */
export interface TieredSpeedRules {
  minTokensPerSecond: Record<SpeedTier, number>;
  targetTokensPerSecond: Record<SpeedTier, number>;
  priority: Record<SpeedTier, readonly string[]>;
  excludeFromFirstFree: readonly string[];
  evaluationIntervalMs: number;
  switchEvaluations: number;
  /** ENG-815: percent tok/s a challenger must beat the current first choice by before it moves (default 25). */
  switchSpeedMarginPercent: number;
  measureWindowMs: number;
  /** ENG-966: absolute TTFT cap (ms) per tier; 0 = off. */
  maxTtftMs: Record<SpeedTier, number>;
  /** ENG-966: percent of the 24h baseline TTFT a traffic-measured TTFT may reach before the provider is below floor; 0 = off. */
  ttftBaselineRatioPercent: number;
  ultraTargetTps: number;
  ultraFloorTps: number;
}

/** The tiered rules from a config (or a partial policy): missing or invalid values fall back to REGISTRY_DEFAULTS. */
export function tieredSpeedRules(config: Partial<RegistrySettingsConfig>): TieredSpeedRules {
  const d = REGISTRY_DEFAULTS;
  const raw = config as Record<string, unknown>;
  const num = (key: keyof RegistrySettingsConfig, fallback: number, min = 0): number => {
    const value = raw[key];
    return typeof value === "number" && Number.isFinite(value) && value >= min ? value : fallback;
  };
  const list = (key: keyof RegistrySettingsConfig, fallback: readonly string[]): readonly string[] => {
    const value = raw[key];
    if (!Array.isArray(value)) return fallback;
    return value.filter((entry): entry is string => typeof entry === "string" && isProviderId(entry));
  };
  const min = {
    internal: num("tierMinTokensPerSecond.internal", d["tierMinTokensPerSecond.internal"]),
    paid: num("tierMinTokensPerSecond.paid", d["tierMinTokensPerSecond.paid"]),
    free: num("tierMinTokensPerSecond.free", d["tierMinTokensPerSecond.free"]),
  };
  const targetPaid = num("tierTargetTokensPerSecond.paid", d["tierTargetTokensPerSecond.paid"]);
  const maxTtft = {
    internal: num("tierMaxTtftMs.internal", d["tierMaxTtftMs.internal"]),
    paid: num("tierMaxTtftMs.paid", d["tierMaxTtftMs.paid"]),
    free: num("tierMaxTtftMs.free", d["tierMaxTtftMs.free"]),
  };
  const windowRaw = Math.round(num("tierMeasureWindowMs", d.tierMeasureWindowMs, 1));
  const evaluationRaw = Math.round(num("tierEvaluationIntervalMs", d.tierEvaluationIntervalMs, 1));
  const switchRaw = Math.round(num("tierSwitchEvaluations", d.tierSwitchEvaluations, 1));
  return {
    minTokensPerSecond: min,
    // Only the paid tier has a target above its floor; the other tiers rank one band.
    targetTokensPerSecond: { internal: min.internal, paid: targetPaid, free: min.free },
    priority: {
      internal: list("tierPriority.internal", d["tierPriority.internal"]),
      paid: list("tierPriority.paid", d["tierPriority.paid"]),
      free: list("tierPriority.free", d["tierPriority.free"]),
    },
    excludeFromFirstFree: list("tierExcludeFromFirst.free", d["tierExcludeFromFirst.free"]),
    evaluationIntervalMs: evaluationRaw,
    switchEvaluations: switchRaw,
    switchSpeedMarginPercent: num("tierSwitchSpeedMarginPercent", d.tierSwitchSpeedMarginPercent),
    measureWindowMs: Math.min(TIER_MEASURE_WINDOW_MAX_MS, Math.max(TIER_MEASURE_WINDOW_MIN_MS, windowRaw)),
    maxTtftMs: maxTtft,
    ttftBaselineRatioPercent: num("tierTtftBaselineRatioPercent", d.tierTtftBaselineRatioPercent),
    ultraTargetTps: num("ultraTargetTps", d.ultraTargetTps),
    ultraFloorTps: num("ultraFloorTps", d.ultraFloorTps),
  };
}

/**
 * ENG-940: the speed floors shown on /pricing (GET /v1/speed, and `speed` on GET /v1/plans and
 * /web/plans), read from the live tiered-routing rules: the minimum tok/s the router keeps per
 * plan tier and the targets above it. Never a measured median: speeds fluctuate and the router
 * enforces a floor per plan. `basis` tells a cached copy apart from the earlier measured payload.
 */
export interface PublicSpeed {
  basis: "routing-floor";
  /** Minimum tok/s the router requires per plan tier; Free and paid are both null unless both are positive and paid > free. */
  min: {
    free: number | null;
    paid: number | null;
  };
  /** Paid plans' target above the floor (the "usually 300+" line); null when the paid floor is unset. */
  target: {
    paid: number | null;
  };
  /** Ultra Fast route's target (the "up to 1,200 tok/s" line). */
  ultraTargetTps: number | null;
}

/**
 * ENG-940: the public speed floors from the routing rules. Pure, so the Directory object can
 * cache it and the Worker can compute the same answer itself when a freshly deployed Worker
 * talks to a Directory instance still running the previous version (which has no publicSpeed
 * method yet, so the RPC throws for about a minute after every deploy).
 */
export function publicSpeedFromPolicy(policy: Partial<RegistrySettingsConfig>): PublicSpeed {
  const rules = tieredSpeedRules(policy);
  const tok = (value: number | undefined): number | null => (typeof value === "number" && Number.isFinite(value) && Math.floor(value) > 0 ? Math.floor(value) : null);
  let free = tok(rules.minTokensPerSecond.free);
  let paid = tok(rules.minTokensPerSecond.paid);
  if (free === null || paid === null || paid <= free) {
    free = null;
    paid = null;
  }
  return {
    basis: "routing-floor",
    min: { free, paid },
    target: { paid: paid === null ? null : tok(rules.targetTokensPerSecond.paid) },
    ultraTargetTps: tok(rules.ultraTargetTps),
  };
}

/** The tiered view the Directory object hands the request runtime when `tieredSpeedRouting` is on. */
export interface TieredRoutingView {
  /** Recent-window speed measures by `measureKey` (provider-store.ts recentMeasures). */
  measures: Readonly<Record<string, SpeedMeasure>>;
  /** Per (model, tier, provider) state by `tierStateKey`. */
  states: Readonly<Record<string, TieredProviderState>>;
  /** ENG-815: the stored tier order (`${modelId}|${tier}`): the held first choice (switch margin applied) and backups. */
  orders?: Readonly<Record<string, { firstChoice: string | null; backups: readonly string[] }>>;
}

/** One upstream's persisted tier state. */
export interface TieredProviderState {
  /** Flagged below the tier floor (or without a valid measure) after the demotion hysteresis. */
  below: boolean;
  /** Consecutive evaluations that disagreed with `below`. */
  streak: number;
}

/** The key of one (model, tier, provider) state in `TieredRoutingView.states` and the Directory table ("ultra" for the Ultra Fast monitoring flag). */
export function tierStateKey(modelId: string, tier: SpeedTier | "ultra", provider: string): string {
  return `${modelId}|${tier}|${provider}`;
}

/** The caller's speed tier: internal (admin or internal service account), paid (active paid plan, not a trial), else free. */
export function speedTierFor(input: { unmetered: boolean; paidPlan: boolean; trial?: boolean }): SpeedTier {
  if (input.unmetered) return "internal";
  return input.paidPlan && input.trial !== true ? "paid" : "free";
}

/**
 * One evaluation's hysteresis step for one provider: `above` is whether it has a valid measure
 * at or above its tier floor. Demotes (`below: true`) after `switchEvaluations` consecutive
 * above=false evaluations; recovers (`below: false`) after `switchEvaluations` consecutive
 * above=true ones. A streak resets when the observation agrees with the current state.
 */
export function nextTierProviderState(prev: TieredProviderState | undefined, above: boolean, switchEvaluations: number): TieredProviderState {
  const n = Math.max(1, Math.round(switchEvaluations));
  const below = prev?.below === true;
  const streak = Math.max(0, prev?.streak ?? 0);
  if (above) {
    if (!below) return { below: false, streak: 0 };
    const next = streak + 1;
    return next >= n ? { below: false, streak: 0 } : { below: true, streak: next };
  }
  if (below) return { below: true, streak: 0 };
  const next = streak + 1;
  return next >= n ? { below: true, streak: 0 } : { below: false, streak: next };
}

/**
 * ENG-966: whether a measure's TTFT passes a tier's TTFT gates: the absolute cap
 * (maxTtftMs[tier], 0 = off) and the relative baseline ratio (ttftBaselineRatioPercent, 0 = off;
 * only for traffic-sourced TTFT with enough baseline samples). Missing measure or TTFT passes.
 */
export function tierTtftQualifies(
  tier: SpeedTier,
  rules: Pick<TieredSpeedRules, "maxTtftMs" | "ttftBaselineRatioPercent">,
  measure: Pick<SpeedMeasure, "ttftMs" | "ttftSource" | "baselineTtftMs" | "baselineTtftSamples"> | undefined,
): boolean {
  if (!measure || measure.ttftMs === null || measure.ttftMs === undefined) return true;
  const max = rules.maxTtftMs[tier];
  if (max > 0 && measure.ttftMs > max) return false;
  const ratio = rules.ttftBaselineRatioPercent;
  if (
    ratio > 0 &&
    measure.ttftSource === "traffic" &&
    typeof measure.baselineTtftMs === "number" &&
    measure.baselineTtftMs > 0 &&
    (measure.baselineTtftSamples ?? 0) >= TTFT_BASELINE_MIN_SAMPLES &&
    measure.ttftMs * 100 > measure.baselineTtftMs * ratio
  ) {
    return false;
  }
  return true;
}

/** ENG-966: whether a measure is at or above a tier's floor: not failing, positive finite tok/s at or above the floor, and TTFT qualifies. */
export function tierMeasureAboveFloor(tier: SpeedTier, rules: TieredSpeedRules, measure: SpeedMeasure | undefined): boolean {
  if (!measure || measure.failing === true) return false;
  const tps = measure.tokensPerSecond;
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0 || tps < rules.minTokensPerSecond[tier]) return false;
  return tierTtftQualifies(tier, rules, measure);
}

/** One ready first-choice upstream as the tier order sees it. */
export interface TierCandidate {
  provider: ProviderId;
  /** Its configured order in the model's `firstChoice`. */
  order: number;
  /** Position in the tier's priority list, or null when not listed. */
  priority: number | null;
  measure: SpeedMeasure | undefined;
  tokensPerSecond: number | null;
  /** The persisted below-floor flag (hysteresis held). */
  below: boolean;
  /** Excluded from free first choice (cash provider); only used when no other provider qualifies. */
  excluded: boolean;
  /** 0 at or above the tier target, 1 below it (still at the floor when qualifying). */
  band: 0 | 1;
}

/** The order one tier comes out with. */
export interface TierOrder {
  candidates: TierCandidate[];
  /** Providers that may be first choice, best first. */
  qualifying: ProviderId[];
  /** Ready providers that are emergency backups only: measured below-floor/excluded fastest first, then unmeasured in configured order. */
  emergency: ProviderId[];
  /** Chosen first choice, or undefined when nothing had a valid measure (the caller keeps its usual route). */
  first: ProviderId | undefined;
  /** Ordered backups after `first` (the other qualifiers, then emergency backups). */
  backups: ProviderId[];
  /** The providers that would be chosen / backed up at each status, for admin visibility. */
  status: Record<string, "first" | "backup" | "emergency" | "unmeasured">;
}

/**
 * Compare two qualifying candidates: the target band (paid 300+) before the floor band (200-300)
 * first, then the tier's priority order inside the same band, then measured speed, then
 * configured order. Band before priority: a paid caller gets a provider at 300+ before any in
 * the 200-300 band; priority only breaks ties inside one band.
 */
function compareQualifying(a: TierCandidate, b: TierCandidate): number {
  if (a.band !== b.band) return a.band - b.band;
  const pa = a.priority ?? Number.POSITIVE_INFINITY;
  const pb = b.priority ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  if ((b.tokensPerSecond ?? 0) !== (a.tokensPerSecond ?? 0)) return (b.tokensPerSecond ?? 0) - (a.tokensPerSecond ?? 0);
  return a.order - b.order;
}

/** Emergency backups: measured ones fastest first (priority, band, order break ties), then unmeasured in configured order. */
function compareEmergency(a: TierCandidate, b: TierCandidate): number {
  const am = a.tokensPerSecond !== null;
  const bm = b.tokensPerSecond !== null;
  if (am !== bm) return am ? -1 : 1;
  if (am && bm) {
    if ((b.tokensPerSecond ?? 0) !== (a.tokensPerSecond ?? 0)) return (b.tokensPerSecond ?? 0) - (a.tokensPerSecond ?? 0);
    const pa = a.priority ?? Number.POSITIVE_INFINITY;
    const pb = b.priority ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    if (a.band !== b.band) return a.band - b.band;
  }
  return a.order - b.order;
}

/**
 * The first choice and ordered backups for one tier. `ready` are the ready first-choice
 * upstreams in configured order (firstChoiceUpstreams for a request; usable providers for the
 * Directory's shadow evaluation), never including the model's own provider or backups.
 */
export function tierOrder(input: {
  modelId: string;
  ownProvider: string;
  tier: SpeedTier;
  rules: TieredSpeedRules;
  ready: readonly ProviderId[];
  measures: Readonly<Record<string, SpeedMeasure>> | ReadonlyMap<string, SpeedMeasure>;
  states: Readonly<Record<string, TieredProviderState>> | ReadonlyMap<string, TieredProviderState>;
  /** ENG-815: the tier's current stored first choice; kept first unless a challenger beats it by the switch margin. */
  incumbent?: string | null;
  /** ENG-815: the provider a conversation last succeeded on; kept first while it is ready and not below its floor. */
  affinity?: string | null;
}): TierOrder {
  const { modelId, ownProvider, tier, rules } = input;
  const target = rules.targetTokensPerSecond[tier];
  const priorityList = rules.priority[tier];
  const excludedSet = new Set(tier === "free" ? rules.excludeFromFirstFree : []);
  const measureOf = (key: string): SpeedMeasure | undefined =>
    input.measures instanceof Map ? input.measures.get(key) : (input.measures as Readonly<Record<string, SpeedMeasure>>)[key];
  const stateOf = (key: string): TieredProviderState | undefined =>
    input.states instanceof Map ? input.states.get(key) : (input.states as Readonly<Record<string, TieredProviderState>>)[key];

  const candidates: TierCandidate[] = input.ready.map((provider, order) => {
    const measure = measureOf(measureKey(modelId, provider, ownProvider));
    const tps = measure && typeof measure.tokensPerSecond === "number" && Number.isFinite(measure.tokensPerSecond) && measure.tokensPerSecond > 0 ? measure.tokensPerSecond : null;
    const state = stateOf(tierStateKey(modelId, tier, provider));
    const priorityIndex = priorityList.indexOf(provider);
    return {
      provider,
      order,
      priority: priorityIndex >= 0 ? priorityIndex : null,
      measure: tps !== null ? measure : undefined,
      tokensPerSecond: tps,
      below: state?.below === true,
      excluded: excludedSet.has(provider),
      band: tps !== null && tps >= target ? 0 : 1,
    };
  });

  // A valid measure and not flagged below the floor. Unmeasured or below-floor providers are
  // never first choice while any of these exists.
  const eligible = candidates.filter((candidate) => candidate.tokensPerSecond !== null && !candidate.below);
  const nonExcluded = eligible.filter((candidate) => !candidate.excluded);
  const excluded = eligible.filter((candidate) => candidate.excluded);
  // Free never spends cash while a prepaid (non-excluded) provider qualifies; only when none does
  // can an excluded provider still be chosen first.
  const qualifyingCandidates = [...(nonExcluded.length > 0 ? nonExcluded : excluded)].sort(compareQualifying);
  const qualifyingSet = new Set(qualifyingCandidates.map((candidate) => candidate.provider));

  // ENG-815 cache-aware routing: a conversation stays on the provider that last served it while
  // that provider is ready and not flagged below its tier floor — a better rank alone never
  // moves it. Free keeps its prepaid-first rule: an excluded cash provider does not hold a
  // conversation while a non-excluded provider qualifies.
  const affinityCandidate =
    typeof input.affinity === "string" && input.affinity.length > 0
      ? candidates.find((candidate) => candidate.provider === input.affinity && !candidate.below && !(candidate.excluded && nonExcluded.length > 0))
      : undefined;
  const affinitySet = affinityCandidate ? new Set<string>([affinityCandidate.provider]) : undefined;

  const emergencyMeasured = candidates
    .filter((candidate) => !qualifyingSet.has(candidate.provider) && !affinitySet?.has(candidate.provider) && candidate.tokensPerSecond !== null)
    .sort(compareEmergency)
    .map((candidate) => candidate.provider);
  const emergencyUnmeasured = candidates
    .filter((candidate) => !qualifyingSet.has(candidate.provider) && !affinitySet?.has(candidate.provider) && candidate.tokensPerSecond === null)
    .sort((a, b) => a.order - b.order)
    .map((candidate) => candidate.provider);
  const emergency = [...emergencyMeasured, ...emergencyUnmeasured];

  // ENG-1038: paid backups ranked by first-token p90, not only tok/s, within each group
  // (qualifying backups stay before emergency ones).
  const sortPaidBackups = (list: readonly ProviderId[]): ProviderId[] => {
    if (tier !== "paid" || list.length < 2) return [...list];
    const byProvider = new Map<ProviderId, TierCandidate>(candidates.map((candidate) => [candidate.provider, candidate]));
    const p90Of = (candidate: TierCandidate | undefined): number | null => {
      const p90 = candidate?.measure?.ttftP90Ms;
      return typeof p90 === "number" && Number.isFinite(p90) && p90 > 0 ? p90 : null;
    };
    return [...list].sort((a, b) => {
      const ca = byProvider.get(a);
      const cb = byProvider.get(b);
      const pa = p90Of(ca);
      const pb = p90Of(cb);
      if (pa !== null && pb !== null && pa !== pb) return pa - pb;
      if (pa !== null && pb === null) return -1;
      if (pa === null && pb !== null) return 1;
      const ta = ca?.tokensPerSecond ?? 0;
      const tb = cb?.tokensPerSecond ?? 0;
      if (tb !== ta) return tb - ta;
      return (ca?.order ?? 0) - (cb?.order ?? 0);
    });
  };

  let first: ProviderId | undefined;
  let backups: ProviderId[];
  let qualifying: ProviderId[];
  if (affinityCandidate) {
    first = affinityCandidate.provider;
    qualifying = [first, ...qualifyingCandidates.filter((candidate) => candidate.provider !== first).map((candidate) => candidate.provider)];
    backups = [...sortPaidBackups(qualifying.slice(1)), ...sortPaidBackups(emergency)];
  } else if (qualifyingCandidates.length > 0) {
    let chosen = qualifyingCandidates[0]!;
    // ENG-815 switch margin: the current first choice stays first unless the challenger is at
    // least `switchSpeedMarginPercent` faster (or the incumbent is no longer qualifying below).
    const margin = Math.max(0, rules.switchSpeedMarginPercent);
    if (typeof input.incumbent === "string" && input.incumbent.length > 0 && chosen.provider !== input.incumbent) {
      const incumbent = qualifyingCandidates.find((candidate) => candidate.provider === input.incumbent);
      if (incumbent && (incumbent.tokensPerSecond ?? 0) > 0) {
        const needed = (incumbent.tokensPerSecond ?? 0) * (1 + margin / 100);
        if ((chosen.tokensPerSecond ?? 0) < needed) chosen = incumbent;
      }
    }
    first = chosen.provider;
    qualifying = [chosen, ...qualifyingCandidates.filter((candidate) => candidate !== chosen)].map((candidate) => candidate.provider);
    backups = [...sortPaidBackups(qualifyingCandidates.filter((candidate) => candidate !== chosen).map((candidate) => candidate.provider)), ...sortPaidBackups(emergency)];
  } else if (emergencyMeasured.length > 0) {
    // Everything is below threshold or excluded: still serve, the best measured emergency backup
    // first, never a 503 while a measured upstream can serve.
    first = emergencyMeasured[0]!;
    qualifying = [];
    backups = [...sortPaidBackups(emergencyMeasured.slice(1)), ...sortPaidBackups(emergencyUnmeasured)];
  } else {
    // No valid measure at all: no first-choice upstream is chosen here (the caller's usual route
    // decides); they stay as backups.
    first = undefined;
    qualifying = [];
    backups = [];
  }

  const status: Record<string, "first" | "backup" | "emergency" | "unmeasured"> = {};
  for (const candidate of candidates) {
    if (candidate.provider === first) status[candidate.provider] = "first";
    else if (qualifyingSet.has(candidate.provider)) status[candidate.provider] = "backup";
    else if (candidate.tokensPerSecond === null) status[candidate.provider] = "unmeasured";
    else status[candidate.provider] = "emergency";
  }
  return { candidates, qualifying, emergency, first, backups, status };
}

/** The first-choice providers the tiered router ranks for a model (registry providers in `firstChoice`, never allowlisted pilots like Fireworks or the OpenRouter pilot). */
export function tierFirstChoiceProviders(model: FreeModel): Array<{ provider: ProviderId; order: number }> {
  const out: Array<{ provider: ProviderId; order: number }> = [];
  (model.firstChoice ?? []).forEach((upstream, order) => {
    if (!isRegistryProvider(upstream.provider)) return;
    if (providerSpec(upstream.provider).allowlistedOnly === true) return;
    if (!isProviderId(upstream.provider)) return;
    out.push({ provider: upstream.provider, order });
  });
  return out;
}

/** Ultra Fast monitoring (ENG-904): measured median against the target and floor. */
export function ultraFastStatus(tokensPerSecond: number | null | undefined, rules: Pick<TieredSpeedRules, "ultraTargetTps" | "ultraFloorTps">): { tokensPerSecond: number | null; targetTps: number; floorTps: number; belowFloor: boolean; belowTarget: boolean } {
  const tps = typeof tokensPerSecond === "number" && Number.isFinite(tokensPerSecond) ? tokensPerSecond : null;
  return {
    tokensPerSecond: tps,
    targetTps: rules.ultraTargetTps,
    floorTps: rules.ultraFloorTps,
    belowFloor: tps !== null && tps < rules.ultraFloorTps,
    belowTarget: tps !== null && tps < rules.ultraTargetTps,
  };
}

/** Whether a tier's rules use `provider` as preferred (listed in its priority list). */
export function tierPreferred(rules: TieredSpeedRules, tier: SpeedTier, provider: string): boolean {
  return rules.priority[tier].includes(provider);
}
