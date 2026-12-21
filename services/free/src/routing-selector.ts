/**
 * ENG-815: one-minute adaptive routing selector in shadow mode for Standard DeepSeek. The pure
 * half: rules, evidence, cost ranking, hysteresis and the decision a tier would come out with.
 * No I/O, so it is unit-testable; the Directory object evaluates it and logs the decision
 * (provider-store.ts selector_shadow_state / selector_shadow_log) without ever feeding routing.
 *
 * Everything read here is labelled measurement quality "approximate" for now: traffic speed is
 * completion_tokens / (latency_ms - ttft_ms) from response-wide timings, not per-attempt upstream
 * attribution. A per-attempt adapter replaces it later.
 */

import { modelById } from "./models.js";
import { PROVIDER_IDS, REGISTRY_DEFAULTS, type ProviderId, type RegistrySettingsConfig } from "./providers.js";
import { nextTierProviderState, tieredSpeedRules, type SpeedTier } from "./tiered-speed-routing.js";

export type SelectorMeasurementQuality = "approximate" | "per_attempt";

export interface SelectorRules {
  minTokensPerSecond: Record<SpeedTier, number>;
  targetTokensPerSecond: Record<SpeedTier, number>;
  priority: Record<SpeedTier, readonly string[]>;
  excludeFromFirstFree: readonly string[];
  switchEvaluations: number;
  recentWindowMs: number;
  baselineWindowMs: number;
  minRecentSamples: number;
  minBaselineSamples: number;
  minSuccessPercent: number;
  minReliabilityAttempts: number;
  maxSampleAgeMs: number;
  evaluationIntervalMs: number;
  /** Ash, 21 Dec 18:51: a challenger must hold the lead this many consecutive evals before first choice switches (paid/internal; free unchanged). */
  dwellEvaluations: number;
}

/** The selector rules from a config (or a partial policy): missing or invalid values fall back to REGISTRY_DEFAULTS. */
export function selectorRules(config: Partial<RegistrySettingsConfig>): SelectorRules {
  const base = tieredSpeedRules(config);
  const d = REGISTRY_DEFAULTS;
  const raw = config as Record<string, unknown>;
  const num = (key: keyof RegistrySettingsConfig, fallback: number, min = 0): number => {
    const value = raw[key];
    return typeof value === "number" && Number.isFinite(value) && value >= min ? value : fallback;
  };
  const baselineRaw = Math.round(num("selectorBaselineWindowMs", d.selectorBaselineWindowMs, 1));
  const baselineWindowMs = Math.max(60_000, baselineRaw);
  const recentRaw = Math.round(num("selectorRecentWindowMs", d.selectorRecentWindowMs, 1));
  const recentWindowMs = Math.min(baselineWindowMs, Math.max(1, recentRaw));
  return {
    minTokensPerSecond: base.minTokensPerSecond,
    targetTokensPerSecond: base.targetTokensPerSecond,
    priority: base.priority,
    excludeFromFirstFree: base.excludeFromFirstFree,
    switchEvaluations: base.switchEvaluations,
    recentWindowMs,
    baselineWindowMs,
    minRecentSamples: Math.round(num("selectorMinRecentSamples", d.selectorMinRecentSamples, 1)),
    minBaselineSamples: Math.round(num("selectorMinBaselineSamples", d.selectorMinBaselineSamples, 1)),
    minSuccessPercent: num("selectorMinSuccessPercent", d.selectorMinSuccessPercent, 0),
    minReliabilityAttempts: Math.round(num("selectorMinReliabilityAttempts", d.selectorMinReliabilityAttempts, 1)),
    maxSampleAgeMs: Math.round(num("selectorMaxSampleAgeMs", d.selectorMaxSampleAgeMs, 1)),
    evaluationIntervalMs: Math.round(num("selectorEvaluationIntervalMs", d.selectorEvaluationIntervalMs, 1)),
    dwellEvaluations: Math.round(num("selectorDwellEvaluations", d.selectorDwellEvaluations, 0)),
  };
}

export interface SelectorWindowStats {
  trafficAttempts: number;
  trafficFailures: number;
  trafficSpeedSamples: number;
  trafficTokensPerSecond: number | null;
  trafficTtftMs: number | null;
  /** Per-attempt adapter only: median upstream time to first byte (headers_ms - attempt_start_ms). */
  trafficTtfbMs?: number | null;
  trafficNewestAt: number | null;
  okProbes: number;
  probeFailures: number;
  probeTokensPerSecond: number | null;
  probeTtftMs: number | null;
  probeNewestAt: number | null;
}

export interface SelectorUpstreamMetrics {
  model: string;
  provider: string;
  quality: SelectorMeasurementQuality;
  recent: SelectorWindowStats;
  baseline: SelectorWindowStats;
  /** Provider-feedback recovery gate (Mateo, ENG-862); passed through, not computed here. */
  recovery?: { eligible: boolean; trafficCeiling?: number };
}

export interface SelectorCost {
  perMillionRealUsd: number | null;
  basis: "provider_billed" | "none";
  listEstimatePerMillionRealUsd: number | null;
  realTokens: number;
  windowMs: number;
}

export interface SelectorMetricsView {
  quality: SelectorMeasurementQuality;
  note: string;
  now: number;
  recentWindowMs: number;
  baselineWindowMs: number;
  upstreams: Record<string, SelectorUpstreamMetrics>;
  costs: Record<string, SelectorCost>;
}

export interface SelectorEvidence {
  tokensPerSecond: number | null;
  ttftMs: number | null;
  /** Per-attempt adapter only: upstream TTFB; null for approximate data. */
  ttfbMs?: number | null;
  samples: number;
  source: "traffic" | "probes" | "none";
  window: "recent" | "baseline" | "none";
  newestSampleAt: number | null;
  stale: boolean;
  successRate: number | null;
  attempts: number;
  failures: number;
}

function roundTo(value: number | null, digits: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Same key as provider-store.ts measureKey; local to avoid a runtime import cycle. */
export function selectorMeasureKey(modelId: string, provider: string, ownProvider: string): string {
  return provider === ownProvider ? modelId : `${modelId}@${provider}`;
}

export function selectorEvidence(metrics: SelectorUpstreamMetrics | undefined, now: number, rules: SelectorRules): SelectorEvidence {
  const empty: SelectorEvidence = {
    tokensPerSecond: null,
    ttftMs: null,
    ttfbMs: null,
    samples: 0,
    source: "none",
    window: "none",
    newestSampleAt: null,
    stale: false,
    successRate: null,
    attempts: 0,
    failures: 0,
  };
  if (!metrics) return empty;
  const baseline = metrics.baseline;
  let attempts = 0;
  let failures = 0;
  if (baseline.trafficAttempts >= rules.minReliabilityAttempts) {
    attempts = baseline.trafficAttempts;
    failures = baseline.trafficFailures;
  } else if (baseline.okProbes + baseline.probeFailures >= rules.minRecentSamples) {
    attempts = baseline.okProbes + baseline.probeFailures;
    failures = baseline.probeFailures;
  }
  const successRate = attempts > 0 ? round4(1 - failures / attempts) : null;

  const pick = (
    window: SelectorWindowStats,
    threshold: number,
  ): { tokensPerSecond: number; ttftMs: number | null; ttfbMs: number | null; samples: number; source: "traffic" | "probes"; newestSampleAt: number | null } | null => {
    if (window.trafficSpeedSamples >= threshold && window.trafficTokensPerSecond !== null) {
      return { tokensPerSecond: window.trafficTokensPerSecond, ttftMs: window.trafficTtftMs, ttfbMs: window.trafficTtfbMs ?? null, samples: window.trafficSpeedSamples, source: "traffic", newestSampleAt: window.trafficNewestAt };
    }
    if (window.okProbes >= threshold && window.probeTokensPerSecond !== null) {
      return { tokensPerSecond: window.probeTokensPerSecond, ttftMs: window.probeTtftMs, ttfbMs: null, samples: window.okProbes, source: "probes", newestSampleAt: window.probeNewestAt };
    }
    return null;
  };
  const recent = pick(metrics.recent, rules.minRecentSamples);
  const chosen = recent ?? pick(metrics.baseline, rules.minBaselineSamples);
  if (!chosen) return { ...empty, successRate, attempts, failures };
  const stale = chosen.newestSampleAt !== null && now - chosen.newestSampleAt > rules.maxSampleAgeMs;
  return {
    tokensPerSecond: chosen.tokensPerSecond,
    ttftMs: chosen.ttftMs,
    ttfbMs: chosen.ttfbMs,
    samples: chosen.samples,
    source: chosen.source,
    window: recent ? "recent" : "baseline",
    newestSampleAt: chosen.newestSampleAt,
    stale,
    successRate,
    attempts,
    failures,
  };
}

export interface SelectorState {
  below: boolean;
  streak: number;
}

export interface SelectorCandidate {
  provider: ProviderId;
  usable: boolean;
  order: number;
}

export interface SelectorDecisionCandidate {
  provider: ProviderId;
  usable: boolean;
  order: number;
  evidence: SelectorEvidence;
  quality: SelectorMeasurementQuality;
  costPerMillionRealUsd: number | null;
  costBasis: "provider_billed" | "none";
  band: "target" | "min" | "below" | "unmeasured" | "unreliable";
  excluded: boolean;
  below: boolean;
  streak: number;
  role: "first" | "backup" | "emergency" | "unmeasured" | "unavailable";
  reason: string;
}

export interface SelectorDecision {
  modelId: string;
  tier: SpeedTier;
  quality: SelectorMeasurementQuality;
  first: ProviderId | undefined;
  backups: ProviderId[];
  candidates: SelectorDecisionCandidate[];
  states: Record<string, SelectorState>;
  reasons: string[];
  /** First-choice dwell state after this evaluation. */
  choice: SelectorDwellState;
  dwell: SelectorDwellOutcome;
}

/** ENG-815 dwell: the current first choice and a challenger's consecutive-lead streak. */
export interface SelectorDwellState {
  first: string | null;
  challenger: string | null;
  streak: number;
}

export interface SelectorDwellOutcome {
  /** True when the challenger led but the incumbent was held (dwell). */
  held: boolean;
  /** True when first choice changed from the previous evaluation. */
  switched: boolean;
  challenger: string | null;
  streak: number;
  required: number;
  /** "dwell" | "demoted" | "no_incumbent" | "same" | "free" | null */
  via: string | null;
}

interface WorkingCandidate extends SelectorDecisionCandidate {
  priorityIndex: number | null;
  costKnown: boolean;
}

function bandRank(band: SelectorDecisionCandidate["band"]): number {
  if (band === "target") return 0;
  if (band === "min") return 1;
  return 2;
}

function compareQualified(a: WorkingCandidate, b: WorkingCandidate): number {
  const bandDiff = bandRank(a.band) - bandRank(b.band);
  if (bandDiff !== 0) return bandDiff;
  if (a.costKnown !== b.costKnown) return a.costKnown ? -1 : 1;
  if (a.costKnown && b.costKnown && a.costPerMillionRealUsd !== b.costPerMillionRealUsd) {
    return (a.costPerMillionRealUsd ?? 0) - (b.costPerMillionRealUsd ?? 0);
  }
  const at = a.evidence.tokensPerSecond ?? 0;
  const bt = b.evidence.tokensPerSecond ?? 0;
  if (at !== bt) return bt - at;
  const pa = a.priorityIndex ?? Number.POSITIVE_INFINITY;
  const pb = b.priorityIndex ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  return a.order - b.order;
}

function compareEmergencyMeasured(a: WorkingCandidate, b: WorkingCandidate): number {
  const at = a.evidence.tokensPerSecond ?? 0;
  const bt = b.evidence.tokensPerSecond ?? 0;
  if (at !== bt) return bt - at;
  const pa = a.priorityIndex ?? Number.POSITIVE_INFINITY;
  const pb = b.priorityIndex ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  return a.order - b.order;
}

function costKey(candidate: WorkingCandidate): number | null {
  return candidate.costBasis === "provider_billed" && candidate.costPerMillionRealUsd !== null ? candidate.costPerMillionRealUsd : null;
}

function decidingReason(first: WorkingCandidate, second: WorkingCandidate | undefined): string {
  if (!second) return "only_qualified";
  if (first.band !== second.band) return "target_band";
  const ca = costKey(first);
  const cb = costKey(second);
  if (ca !== cb) return "cost";
  if (first.evidence.tokensPerSecond !== second.evidence.tokensPerSecond) return "speed";
  const pa = first.priorityIndex ?? Number.POSITIVE_INFINITY;
  const pb = second.priorityIndex ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return "priority";
  return "order";
}

export function evaluateSelectorTier(input: {
  modelId: string;
  tier: SpeedTier;
  rules: SelectorRules;
  candidates: readonly SelectorCandidate[];
  metrics: SelectorMetricsView;
  previousStates?: Readonly<Record<string, SelectorState>>;
  previousChoice?: SelectorDwellState;
}): SelectorDecision {
  const { modelId, tier, rules, metrics } = input;
  const ownProvider = modelById(modelId)?.provider ?? "";
  const priorityList = rules.priority[tier];
  const minTps = rules.minTokensPerSecond[tier];
  const targetTps = rules.targetTokensPerSecond[tier];

  const working: WorkingCandidate[] = input.candidates.map((candidate) => {
    const key = selectorMeasureKey(modelId, candidate.provider, ownProvider);
    const evidence = selectorEvidence(metrics.upstreams[key], metrics.now, rules);
    const reliable = evidence.successRate === null || evidence.successRate * 100 >= rules.minSuccessPercent;
    const fresh = evidence.tokensPerSecond !== null && !evidence.stale;
    const above = fresh && reliable && evidence.tokensPerSecond! >= minTps;
    const next = nextTierProviderState(input.previousStates?.[candidate.provider], above, rules.switchEvaluations);
    const below = next.below;
    const streak = next.streak;
    let band: SelectorDecisionCandidate["band"];
    if (!fresh) band = "unmeasured";
    else if (!reliable) band = "unreliable";
    else if (evidence.tokensPerSecond! >= targetTps) band = "target";
    else if (evidence.tokensPerSecond! >= minTps) band = "min";
    else band = "below";
    const excluded = tier === "free" && rules.excludeFromFirstFree.includes(candidate.provider);
    const cost = metrics.costs[key];
    const costPerMillionRealUsd = cost?.perMillionRealUsd ?? null;
    const costBasis = cost?.basis ?? "none";
    const priorityIndex = priorityList.indexOf(candidate.provider);
    return {
      provider: candidate.provider,
      usable: candidate.usable,
      order: candidate.order,
      evidence,
      quality: metrics.quality,
      costPerMillionRealUsd,
      costBasis,
      band,
      excluded,
      below,
      streak,
      role: "unavailable",
      reason: "",
      priorityIndex: priorityIndex >= 0 ? priorityIndex : null,
      costKnown: costBasis === "provider_billed" && costPerMillionRealUsd !== null,
    };
  });

  const eligible = working.filter((candidate) => candidate.usable && candidate.evidence.tokensPerSecond !== null && !candidate.evidence.stale && candidate.band !== "unreliable" && !candidate.below);
  let qualifyingPool: WorkingCandidate[];
  if (tier === "free") {
    const nonExcluded = eligible.filter((candidate) => !candidate.excluded);
    qualifyingPool = nonExcluded.length > 0 ? nonExcluded : eligible;
  } else {
    qualifyingPool = eligible;
  }
  qualifyingPool = [...qualifyingPool].sort(compareQualified);
  const qualifyingSet = new Set(qualifyingPool.map((candidate) => candidate.provider));

  const emergencyMeasured = working
    .filter((candidate) => candidate.usable && !qualifyingSet.has(candidate.provider) && candidate.evidence.tokensPerSecond !== null && !candidate.evidence.stale)
    .sort(compareEmergencyMeasured);
  const emergencyUnmeasured = working
    .filter((candidate) => candidate.usable && !qualifyingSet.has(candidate.provider) && (candidate.evidence.tokensPerSecond === null || candidate.evidence.stale))
    .sort((a, b) => a.order - b.order);

  const rawFirst: ProviderId | undefined = qualifyingPool.length > 0 ? qualifyingPool[0]!.provider : emergencyMeasured.length > 0 ? emergencyMeasured[0]!.provider : undefined;
  // Ash, 21 Dec 18:51 dwell rule: paid/internal keep the incumbent first choice until a
  // challenger has led on N consecutive evaluations; an incumbent that drops out of the
  // qualifying pool (demoted by the existing hysteresis streak, unreliable, unavailable or
  // unmeasured) is replaced at once. Free is unchanged (no dwell).
  const previous = input.previousChoice;
  const required = rules.dwellEvaluations;
  const dwellApplies = tier !== "free" && required > 1;
  let first: ProviderId | undefined = rawFirst;
  let dwell: SelectorDwellOutcome = { held: false, switched: false, challenger: null, streak: 0, required, via: null };
  let choice: SelectorDwellState = { first: rawFirst ?? null, challenger: null, streak: 0 };
  if (!dwellApplies) {
    dwell.via = tier === "free" ? "free" : null;
  } else if (previous === undefined || previous.first === null) {
    dwell.switched = previous !== undefined && previous.first !== rawFirst;
    dwell.via = "no_incumbent";
  } else if (previous.first === rawFirst) {
    dwell.via = "same";
  } else if (!qualifyingSet.has(previous.first as ProviderId)) {
    // Demoted by the existing hysteresis streak, or no longer usable/reliable/measured: switch at once.
    dwell.switched = true;
    dwell.via = "demoted";
  } else if (rawFirst !== undefined) {
    const streak = previous.challenger === rawFirst ? previous.streak + 1 : 1;
    dwell.challenger = rawFirst;
    dwell.streak = streak;
    dwell.via = "dwell";
    if (streak >= required) {
      dwell.switched = true;
    } else {
      first = previous.first as ProviderId;
      dwell.held = true;
      choice = { first: first, challenger: rawFirst, streak };
    }
  }
  if (!dwell.held) choice = { first: first ?? null, challenger: null, streak: 0 };

  const backups: ProviderId[] = [];
  for (const candidate of [...qualifyingPool, ...emergencyMeasured, ...emergencyUnmeasured]) {
    if (candidate.provider === first) continue;
    if (!backups.includes(candidate.provider)) backups.push(candidate.provider);
  }

  const reasons: string[] = [];
  let firstReason = "";
  if (first !== undefined) {
    if (qualifyingSet.has(first)) {
      const firstCand = qualifyingPool.find((candidate) => candidate.provider === first)!;
      const secondCand = qualifyingPool.find((candidate) => candidate.provider !== first);
      const deciding = decidingReason(firstCand, secondCand);
      reasons.push(deciding);
      firstReason = deciding === "only_qualified" ? "qualified" : `first_${deciding}`;
    } else {
      reasons.push("emergency_fallback");
      firstReason = "emergency_fallback";
    }
  }
  if (dwell.held && dwell.challenger !== null) reasons.push(`dwell_hold:${dwell.challenger}:${dwell.streak}/${required}`);
  if (dwell.switched && dwell.via === "dwell" && dwell.challenger !== null) reasons.push(`dwell_switch:${dwell.challenger}`);

  for (const candidate of working) {
    if (candidate.provider === first) {
      candidate.role = "first";
      candidate.reason = firstReason;
    } else if (qualifyingSet.has(candidate.provider)) {
      candidate.role = "backup";
      candidate.reason = "qualified";
    } else if (!candidate.usable) {
      candidate.role = "unavailable";
      candidate.reason = "not_ready";
    } else if (candidate.evidence.tokensPerSecond !== null && !candidate.evidence.stale) {
      candidate.role = "emergency";
      if (candidate.band === "unreliable") candidate.reason = "unreliable";
      else if (candidate.below) candidate.reason = "below_floor";
      else if (candidate.excluded) candidate.reason = "excluded_free";
      else candidate.reason = "emergency";
    } else {
      candidate.role = "unmeasured";
      candidate.reason = candidate.evidence.stale ? "stale_measure" : "unmeasured";
    }
    if (candidate.below) reasons.push(`below_floor:${candidate.provider}`);
    if (candidate.band === "unreliable") reasons.push(`unreliable:${candidate.provider}`);
    if (candidate.excluded && !qualifyingSet.has(candidate.provider)) reasons.push(`excluded_free:${candidate.provider}`);
    if (candidate.evidence.tokensPerSecond === null || candidate.evidence.stale) reasons.push(`unmeasured:${candidate.provider}`);
  }

  const states: Record<string, SelectorState> = {};
  for (const candidate of working) states[candidate.provider] = { below: candidate.below, streak: candidate.streak };

  const candidates: SelectorDecisionCandidate[] = working.map((candidate) => ({
    provider: candidate.provider,
    usable: candidate.usable,
    order: candidate.order,
    evidence: candidate.evidence,
    quality: candidate.quality,
    costPerMillionRealUsd: candidate.costPerMillionRealUsd,
    costBasis: candidate.costBasis,
    band: candidate.band,
    excluded: candidate.excluded,
    below: candidate.below,
    streak: candidate.streak,
    role: candidate.role,
    reason: candidate.reason,
  }));

  return {
    modelId,
    tier,
    quality: metrics.quality,
    first,
    backups,
    candidates,
    states,
    reasons,
    choice,
    dwell,
  };
}

export interface SelectorComparison {
  differs: boolean;
  firstDiffers: boolean;
  backupsDiffer: boolean;
  reasons: string[];
}

export function compareSelectorWithOrder(
  decision: SelectorDecision,
  current: { first: string | null | undefined; backups: readonly string[] },
): SelectorComparison {
  const selectorFirst = decision.first ?? null;
  const currentFirst = current.first ?? null;
  const firstDiffers = selectorFirst !== currentFirst;
  const backupsDiffer =
    decision.backups.length !== current.backups.length || decision.backups.some((provider, index) => provider !== current.backups[index]);
  const differs = firstDiffers || backupsDiffer;
  const reasons: string[] = [];
  if (firstDiffers) reasons.push(`first:${selectorFirst ?? "none"}!=${currentFirst ?? "none"}`);
  if (backupsDiffer) reasons.push("backups_differ");
  if (differs) {
    const relevant = new Set(["cost", "speed", "priority", "order", "target_band", "emergency_fallback", "only_qualified"]);
    for (const reason of decision.reasons) {
      if (relevant.has(reason)) reasons.push(reason);
    }
    const firstCandidate = decision.candidates.find((candidate) => candidate.provider === decision.first);
    if (firstCandidate) reasons.push(`selector_first_role:${firstCandidate.role}`);
  }
  return { differs, firstDiffers, backupsDiffer, reasons };
}

export interface SelectorRequestRow {
  at: number;
  model: string;
  upstream: string;
  status: string;
  upstreamError?: boolean;
  ttftMs: number | null;
  latencyMs: number | null;
  completionTokens: number;
}

export interface SelectorProbeRow {
  at: number;
  provider: string;
  model: string;
  ok: boolean;
  ttftMs: number | null;
  tokensPerSecond: number | null;
}

export const APPROXIMATE_QUALITY_NOTE =
  "approximate: traffic speed = completion_tokens/(latency_ms-ttft_ms) from response-wide timings (includes settlement and failover span), not per-attempt upstream attribution";

function emptyWindowStats(): SelectorWindowStats {
  return {
    trafficAttempts: 0,
    trafficFailures: 0,
    trafficSpeedSamples: 0,
    trafficTokensPerSecond: null,
    trafficTtftMs: null,
    trafficTtfbMs: null,
    trafficNewestAt: null,
    okProbes: 0,
    probeFailures: 0,
    probeTokensPerSecond: null,
    probeTtftMs: null,
    probeNewestAt: null,
  };
}

function windowStats(requests: readonly SelectorRequestRow[], probes: readonly SelectorProbeRow[]): SelectorWindowStats {
  const stats = emptyWindowStats();
  const speeds: number[] = [];
  const ttfts: number[] = [];
  for (const row of requests) {
    if (row.status === "abandoned") continue;
    stats.trafficAttempts += 1;
    const failed = row.status !== "ok" || row.upstreamError === true;
    if (failed) stats.trafficFailures += 1;
    if (row.status === "ok" && row.ttftMs !== null) ttfts.push(row.ttftMs);
    if (
      row.status === "ok" &&
      row.upstreamError !== true &&
      row.ttftMs !== null &&
      row.latencyMs !== null &&
      row.latencyMs > row.ttftMs &&
      row.completionTokens >= 20
    ) {
      stats.trafficSpeedSamples += 1;
      speeds.push((row.completionTokens * 1000) / (row.latencyMs - row.ttftMs));
      if (stats.trafficNewestAt === null || row.at > stats.trafficNewestAt) stats.trafficNewestAt = row.at;
    }
  }
  stats.trafficTokensPerSecond = roundTo(median(speeds), 1);
  stats.trafficTtftMs = roundTo(median(ttfts), 0);

  const probeSpeeds: number[] = [];
  const probeTtfts: number[] = [];
  for (const row of probes) {
    if (row.ok === false) {
      stats.probeFailures += 1;
      continue;
    }
    if (row.ok !== true) continue;
    if (row.ttftMs !== null) probeTtfts.push(row.ttftMs);
    if (row.tokensPerSecond !== null && Number.isFinite(row.tokensPerSecond) && row.tokensPerSecond > 0) {
      stats.okProbes += 1;
      probeSpeeds.push(row.tokensPerSecond);
      if (stats.probeNewestAt === null || row.at > stats.probeNewestAt) stats.probeNewestAt = row.at;
    }
  }
  stats.probeTokensPerSecond = roundTo(median(probeSpeeds), 1);
  stats.probeTtftMs = roundTo(median(probeTtfts), 0);
  return stats;
}

export function buildApproximateSelectorMetrics(input: {
  now: number;
  rules: SelectorRules;
  requests: readonly SelectorRequestRow[];
  probes: readonly SelectorProbeRow[];
  costs?: Readonly<Record<string, SelectorCost>>;
}): SelectorMetricsView {
  const { now, rules } = input;
  const requestsByKey = new Map<string, SelectorRequestRow[]>();
  const probesByKey = new Map<string, SelectorProbeRow[]>();
  const meta = new Map<string, { model: string; provider: string }>();

  for (const row of input.requests) {
    if (row.status === "abandoned") continue;
    const model = modelById(row.model);
    if (!model) continue;
    if (!(PROVIDER_IDS as readonly string[]).includes(row.upstream)) continue;
    const key = selectorMeasureKey(model.id, row.upstream, model.provider);
    meta.set(key, { model: model.id, provider: row.upstream });
    const list = requestsByKey.get(key);
    if (list) list.push(row);
    else requestsByKey.set(key, [row]);
  }
  for (const row of input.probes) {
    const model = modelById(row.model);
    if (!model) continue;
    if (!(PROVIDER_IDS as readonly string[]).includes(row.provider)) continue;
    const key = selectorMeasureKey(model.id, row.provider, model.provider);
    meta.set(key, { model: model.id, provider: row.provider });
    const list = probesByKey.get(key);
    if (list) list.push(row);
    else probesByKey.set(key, [row]);
  }

  const upstreams: Record<string, SelectorUpstreamMetrics> = {};
  const keys = new Set([...requestsByKey.keys(), ...probesByKey.keys()]);
  for (const key of keys) {
    const info = meta.get(key)!;
    const requests = requestsByKey.get(key) ?? [];
    const probes = probesByKey.get(key) ?? [];
    const inWindow = (at: number, windowMs: number) => at >= now - windowMs && at <= now;
    const baselineRequests = requests.filter((row) => inWindow(row.at, rules.baselineWindowMs));
    const baselineProbes = probes.filter((row) => inWindow(row.at, rules.baselineWindowMs));
    const recentRequests = requests.filter((row) => inWindow(row.at, rules.recentWindowMs));
    const recentProbes = probes.filter((row) => inWindow(row.at, rules.recentWindowMs));
    upstreams[key] = {
      model: info.model,
      provider: info.provider,
      quality: "approximate",
      recent: windowStats(recentRequests, recentProbes),
      baseline: windowStats(baselineRequests, baselineProbes),
    };
  }

  return {
    quality: "approximate",
    note: APPROXIMATE_QUALITY_NOTE,
    now,
    recentWindowMs: rules.recentWindowMs,
    baselineWindowMs: rules.baselineWindowMs,
    upstreams,
    costs: input.costs ?? {},
  };
}

export interface SelectorCostInput {
  provider: string;
  model: string;
  billedUsd: number | null;
  billedRealTokens: number;
  listUsd: number | null;
  realTokens: number;
}

export function buildSelectorCosts(input: {
  now: number;
  windowMs: number;
  rows: readonly SelectorCostInput[];
  minRealTokens?: number;
}): Record<string, SelectorCost> {
  const minRealTokens = input.minRealTokens ?? 1_000_000;
  const groups = new Map<string, { provider: string; model: string; billedUsd: number | null; billedRealTokens: number; listUsd: number | null; realTokens: number }>();
  for (const row of input.rows) {
    const model = modelById(row.model);
    if (!model) continue;
    const key = selectorMeasureKey(model.id, row.provider, model.provider);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        provider: row.provider,
        model: model.id,
        billedUsd: row.billedUsd,
        billedRealTokens: row.billedRealTokens,
        listUsd: row.listUsd,
        realTokens: row.realTokens,
      });
    } else {
      if (row.billedUsd !== null) existing.billedUsd = (existing.billedUsd ?? 0) + row.billedUsd;
      existing.billedRealTokens += row.billedRealTokens;
      if (row.listUsd !== null) existing.listUsd = (existing.listUsd ?? 0) + row.listUsd;
      existing.realTokens += row.realTokens;
    }
  }
  const out: Record<string, SelectorCost> = {};
  for (const [key, group] of groups) {
    const billedPerMillion =
      group.billedUsd !== null && group.billedRealTokens >= minRealTokens
        ? round6((group.billedUsd / group.billedRealTokens) * 1_000_000)
        : null;
    const listEstimate =
      group.listUsd !== null && group.realTokens >= minRealTokens
        ? round6((group.listUsd / group.realTokens) * 1_000_000)
        : null;
    out[key] = {
      perMillionRealUsd: billedPerMillion,
      basis: billedPerMillion !== null ? "provider_billed" : "none",
      listEstimatePerMillionRealUsd: listEstimate,
      realTokens: group.billedRealTokens,
      windowMs: input.windowMs,
    };
  }
  return out;
}

export const PER_ATTEMPT_QUALITY_NOTE =
  "per_attempt: upstream TTFB = headers_ms - attempt_start_ms, TTFT = first_content_ms - attempt_start_ms, generation-only speed = completion_tokens/(last_content_ms - first_content_ms) for attempts of at least 100 completion tokens; Worker queue and route overhead excluded";

/** ENG-815: per-attempt generation-only speed needs at least this many completion tokens (short
 * outputs make the first-to-last-content span a burst, not a steady decode rate). */
export const PER_ATTEMPT_SPEED_MIN_TOKENS = 100;

/** ENG-815 Tuesday adapter input: one request-attempt row with per-attempt timings (ENG-862 #973). */
export interface SelectorAttemptRow {
  at: number;
  model: string;
  upstream: string;
  status: string;
  upstreamError?: boolean;
  completionTokens: number;
  attemptStartMs: number | null;
  headersMs: number | null;
  firstContentMs: number | null;
  lastContentMs: number | null;
}

function attemptWindowStats(attempts: readonly SelectorAttemptRow[], probes: readonly SelectorProbeRow[]): SelectorWindowStats {
  const stats = emptyWindowStats();
  const speeds: number[] = [];
  const ttfts: number[] = [];
  const ttfbs: number[] = [];
  for (const row of attempts) {
    if (row.attemptStartMs === null) continue;
    stats.trafficAttempts += 1;
    const failed = row.status !== "ok" || row.upstreamError === true;
    if (failed) {
      stats.trafficFailures += 1;
      continue;
    }
    if (row.headersMs !== null && row.headersMs >= row.attemptStartMs) ttfbs.push(row.headersMs - row.attemptStartMs);
    if (row.firstContentMs !== null && row.firstContentMs >= row.attemptStartMs) ttfts.push(row.firstContentMs - row.attemptStartMs);
    if (
      row.completionTokens >= PER_ATTEMPT_SPEED_MIN_TOKENS &&
      row.firstContentMs !== null &&
      row.lastContentMs !== null &&
      row.lastContentMs > row.firstContentMs
    ) {
      stats.trafficSpeedSamples += 1;
      speeds.push((row.completionTokens * 1000) / (row.lastContentMs - row.firstContentMs));
      if (stats.trafficNewestAt === null || row.at > stats.trafficNewestAt) stats.trafficNewestAt = row.at;
    }
  }
  stats.trafficTokensPerSecond = roundTo(median(speeds), 1);
  stats.trafficTtftMs = roundTo(median(ttfts), 0);
  stats.trafficTtfbMs = roundTo(median(ttfbs), 0);
  const probeSpeeds: number[] = [];
  const probeTtfts: number[] = [];
  for (const row of probes) {
    if (row.ok === false) {
      stats.probeFailures += 1;
      continue;
    }
    if (row.ok !== true) continue;
    if (row.ttftMs !== null) probeTtfts.push(row.ttftMs);
    if (row.tokensPerSecond !== null && Number.isFinite(row.tokensPerSecond) && row.tokensPerSecond > 0) {
      stats.okProbes += 1;
      probeSpeeds.push(row.tokensPerSecond);
      if (stats.probeNewestAt === null || row.at > stats.probeNewestAt) stats.probeNewestAt = row.at;
    }
  }
  stats.probeTokensPerSecond = roundTo(median(probeSpeeds), 1);
  stats.probeTtftMs = roundTo(median(probeTtfts), 0);
  return stats;
}

/**
 * ENG-815 Tuesday adapter: per-attempt upstream-only metrics from the #973 per-attempt timings.
 * Rows without attempt_start_ms are skipped (older rows; never approximated here). Same view
 * shape as buildApproximateSelectorMetrics so the selector policy does not change.
 */
export function buildPerAttemptSelectorMetrics(input: {
  now: number;
  rules: SelectorRules;
  attempts: readonly SelectorAttemptRow[];
  probes: readonly SelectorProbeRow[];
  costs?: Readonly<Record<string, SelectorCost>>;
}): SelectorMetricsView {
  const { now, rules } = input;
  const attemptsByKey = new Map<string, SelectorAttemptRow[]>();
  const probesByKey = new Map<string, SelectorProbeRow[]>();
  const meta = new Map<string, { model: string; provider: string }>();
  for (const row of input.attempts) {
    if (row.status === "abandoned" || row.attemptStartMs === null) continue;
    const model = modelById(row.model);
    if (!model) continue;
    if (!(PROVIDER_IDS as readonly string[]).includes(row.upstream)) continue;
    const key = selectorMeasureKey(model.id, row.upstream, model.provider);
    meta.set(key, { model: model.id, provider: row.upstream });
    const list = attemptsByKey.get(key);
    if (list) list.push(row);
    else attemptsByKey.set(key, [row]);
  }
  for (const row of input.probes) {
    const model = modelById(row.model);
    if (!model) continue;
    if (!(PROVIDER_IDS as readonly string[]).includes(row.provider)) continue;
    const key = selectorMeasureKey(model.id, row.provider, model.provider);
    meta.set(key, { model: model.id, provider: row.provider });
    const list = probesByKey.get(key);
    if (list) list.push(row);
    else probesByKey.set(key, [row]);
  }
  const upstreams: Record<string, SelectorUpstreamMetrics> = {};
  for (const key of new Set([...attemptsByKey.keys(), ...probesByKey.keys()])) {
    const info = meta.get(key)!;
    const attempts = attemptsByKey.get(key) ?? [];
    const probes = probesByKey.get(key) ?? [];
    const inWindow = (at: number, windowMs: number) => at >= now - windowMs && at <= now;
    upstreams[key] = {
      model: info.model,
      provider: info.provider,
      quality: "per_attempt",
      recent: attemptWindowStats(attempts.filter((row) => inWindow(row.at, rules.recentWindowMs)), probes.filter((row) => inWindow(row.at, rules.recentWindowMs))),
      baseline: attemptWindowStats(attempts.filter((row) => inWindow(row.at, rules.baselineWindowMs)), probes.filter((row) => inWindow(row.at, rules.baselineWindowMs))),
    };
  }
  return {
    quality: "per_attempt",
    note: PER_ATTEMPT_QUALITY_NOTE,
    now,
    recentWindowMs: rules.recentWindowMs,
    baselineWindowMs: rules.baselineWindowMs,
    upstreams,
    costs: input.costs ?? {},
  };
}
