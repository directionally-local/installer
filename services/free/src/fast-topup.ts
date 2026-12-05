/**
 * Fast top-up packs (config.ts `offers.fastTopup`): pure helpers for the pack a buyer picks, the
 * counted tokens it grants at the plan mix, and the copy the at-cap message shows. The packs are
 * real tokens for a price; what is granted is counted tokens at the plan mix, scoped to DeepSeek.
 */

import type { FastTopupPack } from "./config.js";
import { DEEPSEEK_MODEL } from "./models.js";
import { PLANS } from "./plan-prices.js";
import { approxTokens, countedLimit, FAST_PLANS, planLimitFor, type FastPlan, type PlanSettingsConfig } from "./plans.js";

/** The pack with exactly `tokens`, or undefined. */
export function fastTopupPack(packs: readonly FastTopupPack[], tokens: unknown): FastTopupPack | undefined {
  return packs.find((pack) => pack.tokens === tokens);
}

/** The counted tokens a pack grants at `cachedTokenWeight` (the plan mix). */
export function fastPackCounted(pack: FastTopupPack, cachedTokenWeight: number): number {
  return countedLimit(pack.tokens, cachedTokenWeight);
}

/** The pack with the fewest tokens, or undefined without packs. */
export function smallestPack(packs: readonly FastTopupPack[]): FastTopupPack | undefined {
  return packs.reduce<FastTopupPack | undefined>((smallest, pack) => (smallest === undefined || pack.tokens < smallest.tokens ? pack : smallest), undefined);
}

/** Tokens without the estimate's tilde: 40M -> "40M". */
export function exactTokens(tokens: number): string {
  return approxTokens(tokens).replace(/^~/, "");
}

/** "$6", "$12.50": dollars and cents, never rounded to whole dollars (app.ts usdLabel's rule). */
export function dollars(usd: number): string {
  const cents = Math.round(usd * 100);
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/**
 * The next Fast plan after `plan` with a bigger DeepSeek real-token limit, and its price; undefined
 * at the top.
 */
export function nextFastPlan(plan: FastPlan, config: PlanSettingsConfig & { cachedTokenWeight: number }): { plan: FastPlan; realTokens: number; priceUsd: number } | undefined {
  const mine = planLimitFor(plan, DEEPSEEK_MODEL, config)?.realTokens ?? 0;
  for (const next of FAST_PLANS.slice(FAST_PLANS.indexOf(plan) + 1)) {
    const limit = planLimitFor(next, DEEPSEEK_MODEL, config);
    if (limit && limit.realTokens > mine) return { plan: next, realTokens: limit.realTokens, priceUsd: PLANS[next].priceUsd };
  }
  return undefined;
}
