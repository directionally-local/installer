/**
 * ENG-781: performance-based provider routing. The pure half: how one upstream's 24-hour measure
 * becomes a score, how the ready first-choice upstreams rank, and when a challenger takes the
 * active first choice (hysteresis). No I/O, so it is unit-testable; the Directory object holds
 * the active choice and the measures live from modelMeasures (provider-store.ts), and
 * routeServing (app.ts) applies the ranking to each request.
 *
 * Ranking: reliability first (successRate24h), then speed. The speed score is the measured
 * tokens a second including the time to first token, over a one-second generation window:
 *
 *   speedScore = tokensPerSecond * 1000 / (1000 + ttftMs)
 *
 * Eligible: a real-traffic measure with at least TRAFFIC_MIN_REQUESTS requests, or a probe
 * measure with at least PERFORMANCE_MIN_PROBES probes, with a success rate and a speed. No
 * eligible measure: never first, only a backup.
 *
 * Switching: the active first choice stays until the top-ranked challenger beats it. A
 * challenger with a strictly higher success rate beats it (reliability comes first); with an
 * equal success rate it must be at least PERFORMANCE_SWITCH_SPEED_MARGIN faster in speed score
 * (15%). A beating challenger becomes active only after PERFORMANCE_SWITCH_EVALS consecutive
 * evaluations (every switch loses prompt cache); if an incumbent can no longer serve or has no
 * usable measure, the top-ranked ready upstream takes over at once.
 */

import type { FreeModel } from "./models.js";
import { TRAFFIC_MIN_REQUESTS, measureKey, type ModelMeasure } from "./provider-store.js";
import { isProviderId, isRegistryProvider, modelSpendKey, modelWeeklyCap, providerSettings, providerSpec, type ProviderConfig, type ProviderId, type ProviderSpend } from "./providers.js";

/** Minimum probe samples for a probe measure to rank an upstream. */
export const PERFORMANCE_MIN_PROBES = 3;
/** A challenger with equal reliability needs this much more speed score to take the active spot (15%). */
export const PERFORMANCE_SWITCH_SPEED_MARGIN = 0.15;
/** Consecutive evaluations a beating challenger must be held before the switch. */
export const PERFORMANCE_SWITCH_EVALS = 2;
/** How often the active choice is re-evaluated (ms); between evaluations it stays put. */
export const PERFORMANCE_EVAL_INTERVAL_MS = 10 * 60_000;
/** How long the Directory object keeps its modelMeasures snapshot in memory (ms). */
export const PERFORMANCE_MEASURE_TTL_MS = 60_000;

/** What the Directory object hands the request runtime when `performanceRouting` is on. */
export interface PerformanceRoutingView {
  /** Upstream measures by `measureKey` (model id for the model's own provider, "<id>@<provider>" otherwise). */
  measures: Readonly<Record<string, ModelMeasure>>;
  /** The active first-choice upstream per model id (what hysteresis holds). */
  active: Readonly<Partial<Record<string, string>>>;
}

/**
 * The speed score of one measure: tokens a second with the first-token wait folded in over a
 * 1-second generation window (`tps * 1000 / (1000 + ttftMs)`), to two decimals; null when there
 * is no usable speed.
 */
export function speedScore(measure: Pick<ModelMeasure, "tokensPerSecond" | "ttftMs">): number | null {
  const tps = measure.tokensPerSecond;
  const ttft = measure.ttftMs;
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return null;
  if (typeof ttft !== "number" || !Number.isFinite(ttft) || ttft < 0) return null;
  return Math.round(((tps * 1000) / (1000 + ttft)) * 100) / 100;
}

/** Whether a measure has enough samples and the numbers to rank an upstream. */
export function performanceEligible(measure: ModelMeasure | undefined): measure is ModelMeasure {
  if (!measure) return false;
  if (measure.successRate24h === null || measure.successRate24h === undefined) return false;
  if (speedScore(measure) === null) return false;
  const samples = measure.sampleCount ?? 0;
  if (measure.source === "traffic") return samples >= TRAFFIC_MIN_REQUESTS;
  if (measure.source === "probes") return samples >= PERFORMANCE_MIN_PROBES;
  return false;
}

/** One measured, eligible upstream with its place in the model's firstChoice order. */
export interface PerformanceCandidate {
  provider: string;
  measure: ModelMeasure;
  order: number;
}

/** Ranking: higher successRate24h first, then higher speedScore, then lower ttftMs, then original order. */
export function comparePerformance(a: PerformanceCandidate, b: PerformanceCandidate): number {
  const sa = a.measure.successRate24h ?? 0;
  const sb = b.measure.successRate24h ?? 0;
  if (sb !== sa) return sb - sa;
  const va = speedScore(a.measure) ?? 0;
  const vb = speedScore(b.measure) ?? 0;
  if (vb !== va) return vb - va;
  const ta = a.measure.ttftMs ?? Number.POSITIVE_INFINITY;
  const tb = b.measure.ttftMs ?? Number.POSITIVE_INFINITY;
  if (tb !== ta) return ta - tb;
  return a.order - b.order;
}

/** One measure from a view's measures (a plain record) or a Map. */
export function performanceMeasure(measures: Readonly<Record<string, ModelMeasure>> | ReadonlyMap<string, ModelMeasure>, key: string): ModelMeasure | undefined {
  return measures instanceof Map ? measures.get(key) : (measures as Readonly<Record<string, ModelMeasure>>)[key];
}

/** Whether one upstream of a model can serve now on its own limits (no key check: the Directory object has no secrets). */
export function performanceUsable(config: ProviderConfig, model: FreeModel, provider: ProviderId, spend: ProviderSpend): boolean {
  const settings = providerSettings(config, provider);
  if (settings.status !== "on" || !settings.models.includes(model.id)) return false;
  if ((spend.usedUsd[provider] ?? 0) >= settings.creditUsd) return false;
  if (settings.weeklyCreditUsd !== undefined && (spend.weekUsd[provider] ?? 0) >= settings.weeklyCreditUsd) return false;
  const share = modelWeeklyCap(config, model, provider);
  if (share !== undefined && (spend.modelWeekUsd?.[modelSpendKey(provider, model.id)] ?? 0) >= share) return false;
  return true;
}

/** The eligible first-choice upstreams of a model, best first: the candidates an evaluation ranks. */
export function performanceCandidates(
  model: FreeModel,
  measures: Readonly<Record<string, ModelMeasure>> | ReadonlyMap<string, ModelMeasure>,
  usable: (provider: ProviderId) => boolean,
): PerformanceCandidate[] {
  const out: PerformanceCandidate[] = [];
  const firstChoice = model.firstChoice ?? [];
  firstChoice.forEach((upstream, order) => {
    const provider = upstream.provider;
    if (!isRegistryProvider(provider) || providerSpec(provider).allowlistedOnly === true) return;
    if (!usable(provider)) return;
    const measure = performanceMeasure(measures, measureKey(model.id, provider, model.provider));
    if (!performanceEligible(measure)) return;
    out.push({ provider, measure, order });
  });
  // ENG-785: the model's own provider (Luminal for Standard DeepSeek) is a 1214 provider too,
  // ranked after the first-choice entries when it isn't a registry provider and isn't gated.
  if (!isRegistryProvider(model.provider) && isProviderId(model.provider) && providerSpec(model.provider).allowlistedOnly !== true && usable(model.provider)) {
    const measure = performanceMeasure(measures, measureKey(model.id, model.provider, model.provider));
    if (performanceEligible(measure)) out.push({ provider: model.provider, measure, order: firstChoice.length });
  }
  return out.sort(comparePerformance);
}

/** The ready first-choice upstreams split: measured and eligible in score order, then the rest in their original order. */
export function rankPerformance(
  ready: readonly ProviderId[],
  measures: Readonly<Record<string, ModelMeasure>> | ReadonlyMap<string, ModelMeasure>,
  model: FreeModel,
): { eligible: ProviderId[]; unmeasured: ProviderId[] } {
  const measured: PerformanceCandidate[] = [];
  const unmeasured: ProviderId[] = [];
  ready.forEach((provider, order) => {
    const measure = performanceMeasure(measures, measureKey(model.id, provider, model.provider));
    if (performanceEligible(measure)) measured.push({ provider, measure, order });
    else unmeasured.push(provider);
  });
  measured.sort(comparePerformance);
  return { eligible: measured.map((entry) => entry.provider as ProviderId), unmeasured };
}

/**
 * Whether `challenger` beats the active first choice: strictly higher success rate (reliability
 * comes first), or the same-or-higher success rate and at least PERFORMANCE_SWITCH_SPEED_MARGIN
 * (15%) higher speed score.
 */
export function challengerBeats(challenger: ModelMeasure, active: ModelMeasure): boolean {
  const cs = challenger.successRate24h;
  const as = active.successRate24h;
  if (cs === null || as === null) return false;
  if (cs > as) return true;
  if (cs < as) return false;
  const c = speedScore(challenger);
  const a = speedScore(active);
  if (c === null || a === null) return false;
  return c + 1e-9 >= a * (1 + PERFORMANCE_SWITCH_SPEED_MARGIN);
}

/** The stored state of one model's active first choice. */
export interface PerformanceState {
  active?: string;
  /** The challenger waiting out its consecutive evaluations, if any. */
  pending?: string;
  streak: number;
}

/**
 * One evaluation of a model's active first choice. `candidates` are the eligible upstreams, best
 * first (performanceCandidates). No candidates: no active choice. An incumbent that is not among
 * them (stopped serving, or lost its measure) gives way to the best at once; otherwise the best
 * challenger must beat it and be held for PERFORMANCE_SWITCH_EVALS consecutive evaluations.
 */
export function evaluatePerformanceRouting(candidates: readonly PerformanceCandidate[], state: PerformanceState): PerformanceState & { switched: boolean } {
  if (candidates.length === 0) return { active: undefined, pending: undefined, streak: 0, switched: state.active !== undefined };
  const best = candidates[0]!;
  const incumbent = state.active === undefined ? undefined : candidates.find((candidate) => candidate.provider === state.active);
  if (!incumbent) return { active: best.provider, pending: undefined, streak: 0, switched: state.active !== best.provider };
  if (best.provider === incumbent.provider) return { active: incumbent.provider, pending: undefined, streak: 0, switched: false };
  if (!challengerBeats(best.measure, incumbent.measure)) return { active: incumbent.provider, pending: undefined, streak: 0, switched: false };
  const streak = state.pending === best.provider ? state.streak + 1 : 1;
  if (streak >= PERFORMANCE_SWITCH_EVALS) return { active: best.provider, pending: undefined, streak: 0, switched: true };
  return { active: incumbent.provider, pending: best.provider, streak, switched: false };
}
