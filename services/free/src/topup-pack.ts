/**
 * The DeepSeek top-up pack (ENG-366): a paying account whose DeepSeek meter is full this week
 * buys DeepSeek tokens for cash, one Stripe payment each, granted as a DeepSeek-scoped token
 * top-up (AccountObject.buyPack) so it serves past the plan's meter without touching the plan's
 * week. Each lasts its own `days` from purchase, and an account may buy one pack a week (Monday
 * 00:00 UTC, `perWeek` in config): the next pack opens when the week does.
 *
 * Sizes live in config (`topupPacks`, readFreeConfig): adding the $5 pack later is a config
 * change, not code. The pack is for paid dl.new plans only: never a free plan, a trial, or the
 * GPT-6 family. It is DeepSeek only (a Kimi, Hy4 or GLM request never draws from it), and a Fast
 * plan's request paid from a pack goes over the Standard route, never Fireworks (app.ts chat).
 */

import { DEEPSEEK_MODEL } from "./models.js";
import { countedFactor, countedLimit, isPlan, isPaidPlan, LITE_PLAN, PLAN_MIX_LABEL, type Plan, type PlanTier } from "./plans.js";
import { WEEK_MS, weekStart } from "./week.js";

/** One pack as config sells it. */
export interface TopupPack {
  /** Stable id the buyer names at checkout (`ds-1b`); also the Stripe line's and the grant's metadata. */
  id: string;
  /** What it costs, in whole USD. */
  usd: number;
  /** What it grants, in real DeepSeek tokens (counted at the plan mix when it is bought). */
  realDeepseekTokens: number;
  /** How long the tokens last, from the purchase. */
  days: number;
  /** How many packs one account may buy in a week (Monday 00:00 UTC). Unset: one (packsPerWeek). */
  perWeek?: number;
  /**
   * The plans that may buy it (plans.ts). Unset: every paid plan except Lite — Lite has its own
   * pack (ENG-454 slice 2), so a config pack without `plans` is never sold to a Lite account.
   */
  plans?: readonly Plan[];
  /**
   * True: no weekly ceiling — it may be bought any number of times (Lite's $2/50M pack). Unset:
   * `perWeek` applies.
   */
  unlimited?: boolean;
}

/** The $20 pack's plans (ENG-366): every paid plan but Lite, which tops up with `ds-50m` instead. */
const DS_1B_PLANS: readonly Plan[] = ["starter", "plus", "max", "fast20", "fast60", "fast129", "fast500"];

/** The pack on sale unless config says otherwise: the $20 DeepSeek pack Sina priced on 7 Dec. */
export const TOPUP_PACK_DEFAULTS: readonly TopupPack[] = [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90, plans: DS_1B_PLANS }];

/**
 * ENG-454 slice 2's Lite pack: $2 for 50M real DeepSeek, 90 days, any number of times. It is not
 * in the defaults: the live switch is the owner adding it to `topupPacks` (POST /admin/config),
 * `[TOPUP_PACK_DEFAULTS[0], LITE_TOPUP_PACK]`, after Sina's approval. The Stripe price is created
 * inline from `usd` (createCheckout's price_data), so no Stripe Price has to exist first.
 */
export const LITE_TOPUP_PACK: TopupPack = { id: "ds-50m", usd: 2, realDeepseekTokens: 50_000_000, days: 90, plans: [LITE_PLAN], unlimited: true };

/**
 * A pack as config may state it: every field present, whole and positive; the id short and safe.
 * `perWeek` is optional, and when stated it is a positive whole number too.
 */
export function isTopupPack(value: unknown): value is TopupPack {
  if (!value || typeof value !== "object") return false;
  const pack = value as Record<string, unknown>;
  const whole = (field: unknown): field is number => typeof field === "number" && Number.isSafeInteger(field) && field > 0;
  const perWeek = pack.perWeek === undefined || whole(pack.perWeek);
  const plans = pack.plans === undefined || (Array.isArray(pack.plans) && pack.plans.length > 0 && pack.plans.length <= 16 && pack.plans.every((plan) => isPaidPlan(plan)));
  const unlimited = pack.unlimited === undefined || typeof pack.unlimited === "boolean";
  return typeof pack.id === "string" && pack.id.length > 0 && pack.id.length <= 40 && /^[a-z0-9-]+$/.test(pack.id) && whole(pack.usd) && whole(pack.realDeepseekTokens) && whole(pack.days) && perWeek && plans && unlimited;
}

/** How many packs one account may buy in a week: the pack's `perWeek`, or one when config leaves it unset. */
export function packsPerWeek(pack: TopupPack): number {
  return pack.perWeek ?? 1;
}

/**
 * Whether this pack is sold to this plan: Lite has its own pack, and a pack without `plans` is
 * never sold to Lite (ENG-454 slice 2). A team tier buys neither.
 */
export function packSellsTo(pack: TopupPack, plan: PlanTier | null | undefined): boolean {
  if (!isPlan(plan)) return false;
  if (pack.plans) return pack.plans.includes(plan);
  return plan !== LITE_PLAN;
}

/**
 * Whether this account may buy this pack right now given the packs it already bought this week:
 * an unlimited pack (Lite's) never runs out, the others follow `perWeek`.
 */
export function packCanBuyNow(pack: TopupPack, grantedThisWeek: number): boolean {
  return pack.unlimited === true || grantedThisWeek < packsPerWeek(pack);
}

/** When the next pack opens: the next Monday 00:00 UTC after `now` (the week's end). */
export function packWeekOpensAt(now: number): number {
  return weekStart(now) + WEEK_MS;
}

/** The line a refused pack carries: "You've used this week's pack. Your next pack opens Mon 16 Nov 00:00 UTC." */
export function packWeekLimitMessage(now: number): string {
  return `You've used this week's pack. Your next pack opens ${packWeekOpensText(packWeekOpensAt(now))}.`;
}

/** "Mon 16 Nov 00:00 UTC": the week's opening, in UTC. */
function packWeekOpensText(ms: number): string {
  const date = new Date(ms);
  return `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} 00:00 UTC`;
}

/** The pack a checkout names, or undefined when there is no such pack on sale. */
export function packById(packs: readonly TopupPack[], id: unknown): TopupPack | undefined {
  return typeof id === "string" ? packs.find((pack) => pack.id === id) : undefined;
}

/** The pack's counted tokens at this config's mix (1B real = 64.1M counted at the default weight). */
export function packCounted(pack: TopupPack, cachedTokenWeight: number): number {
  return countedLimit(pack.realDeepseekTokens, cachedTokenWeight);
}

/** Why a pack can't be bought: not a paid plan (or a trial), no such pack, the wrong pack for the plan, or no cap to top up. */
export type PackUnavailableReason = "not_paid" | "unknown_pack" | "not_for_plan" | "uncapped_test";

/** Whether this account may buy a pack now, and which one. */
export type PackEligibility = { available: true; pack: TopupPack } | { available: false; reason: PackUnavailableReason };

/**
 * Whether this account may buy a pack now: a paid dl.new plan (Starter, Plus, Max, every Fast
 * plan), never a free plan or a trial, and a pack config still sells. The week's ceiling is
 * separate (packsPerWeek, counted by the checkout routes): this answers only who may buy at all.
 * ENG-514: while the Plus/Max test has this account uncapped, a DeepSeek pack has nothing to
 * top up, so it is refused rather than sold and left unused.
 */
export function packEligibility(input: { plan: PlanTier | undefined; trial: boolean; pack: TopupPack | undefined; uncapped?: boolean }): PackEligibility {
  if (!isPlan(input.plan) || input.trial) return { available: false, reason: "not_paid" };
  if (!input.pack) return { available: false, reason: "unknown_pack" };
  if (!packSellsTo(input.pack, input.plan)) return { available: false, reason: "not_for_plan" };
  if (input.uncapped === true) return { available: false, reason: "uncapped_test" };
  return { available: true, pack: input.pack };
}

/** The 403's message for a refused pack, in the house voice. */
export function packRefusalMessage(reason: PackUnavailableReason): string {
  if (reason === "not_paid") return "The DeepSeek top-up pack is for paid plans. Pick a plan at dl.new to buy one.";
  if (reason === "not_for_plan") return "That top-up pack isn't sold on your plan.";
  if (reason === "uncapped_test") return "deepseek packs are off during the test: you're not capped, so a pack would buy nothing. they're back if the test ends or your account goes back to the standard cap.";
  return "There's no DeepSeek top-up pack with that id.";
}

/** One bonus row as the account page and /v1/me send it (ENG-121, ENG-719): real tokens left. */
export interface BonusRow {
  kind: string;
  label: string;
  realTokensLeft: number;
  expiresAt: string;
  model: string | null;
}

/**
 * ENG-121/ENG-719: what each bonus still holds, one row each, in real tokens at the plan mix.
 * The kinds by id prefix; every other row (a legacy bare id, a dollar top-up) is not a bonus and
 * is skipped. Order is the grants' own (soonest expiry first).
 */
export function bonusRows(
  grants: ReadonlyArray<{ id: string; left: number; expiresAt: number; model: string | null }>,
  cachedTokenWeight: number,
): BonusRow[] {
  const bonusKinds = [
    ["grant:", "grant", "Grant from dl.new"],
    ["pack:", "pack", "Top-up pack"],
    ["claim:", "bonus", "Bonus from dl.new"],
    ["ref-welcome-", "referral_welcome", "Referral welcome bonus"],
    ["ref-", "referral", "Referral reward"],
  ] as const;
  return grants.flatMap((row) => {
    const kind = row.left > 0 ? bonusKinds.find(([prefix]) => row.id.startsWith(prefix)) : undefined;
    return kind === undefined
      ? []
      : [
          {
            kind: kind[1],
            label: kind[2],
            realTokensLeft: Math.round(row.left / countedFactor(cachedTokenWeight)),
            expiresAt: new Date(row.expiresAt).toISOString(),
            model: row.model ?? null,
          },
        ];
  });
}

/** How a pack's token count reads: 1B, 250M, 1.5B. */
export function packTokenLabel(realTokens: number): string {
  if (realTokens % 1_000_000_000 === 0) return `${realTokens / 1_000_000_000}B`;
  if (realTokens % 1_000_000 === 0) return `${realTokens / 1_000_000}M`;
  return String(realTokens);
}

/**
 * ENG-719: how a real token count reads in the in-tool grant notice: 987.7M, 1.5B, 500K.
 * Below 1,000 it is the rounded whole number; otherwise the largest unit (B, M, K) at or below
 * the count, rounded to one decimal with a trailing ".0" trimmed. A rounded 1000 carries up to
 * the next unit (999,999,999 -> "1B", 999,950 -> "1M").
 */
export function realTokenLabel(realTokens: number): string {
  if (realTokens < 1_000) return String(Math.round(realTokens));
  const units: ReadonlyArray<[number, string]> = [
    [1_000_000_000, "B"],
    [1_000_000, "M"],
    [1_000, "K"],
  ];
  let index = units.findIndex(([unit]) => realTokens >= unit);
  if (index < 0) index = units.length - 1;
  let value = Math.round((realTokens / units[index]![0]) * 10) / 10;
  if (value >= 1_000 && index > 0) {
    index -= 1;
    value = Math.round((realTokens / units[index]![0]) * 10) / 10;
  }
  const text = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return `${text}${units[index]![1]}`;
}

/** The line a pack's Stripe product and receipt name: "DeepSeek top-up: 1B tokens, 90 days". */
export function packProductName(pack: TopupPack): string {
  return `DeepSeek top-up: ${packTokenLabel(pack.realDeepseekTokens)} tokens, ${pack.days} days`;
}

/** The month names the pack line's "good until" date uses. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The weekday names the week's opening uses ("Mon 16 Nov 00:00 UTC"). */
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The pack line a paid plan's 402 carries (ENG-366): "$20 of DeepSeek, 1B tokens (95.5% caching
 * applied), good until 8 Mar". Sina's wording, 8 Dec 04:12: the price, what it buys, the caching
 * label, and the day it expires (UTC, `days` from `now`). A Fast plan adds "standard speed, not
 * ultra-fast": a pack's request never goes over the Ultra-fast route (app.ts chat).
 */
export function packOfferLine(pack: TopupPack, now: number, fast: boolean): string {
  const until = new Date(now + pack.days * 86_400_000);
  const line = `$${pack.usd} of DeepSeek, ${packTokenLabel(pack.realDeepseekTokens)} tokens (${PLAN_MIX_LABEL}), good until ${until.getUTCDate()} ${MONTHS[until.getUTCMonth()]}`;
  return fast ? `${line}, standard speed, not ultra-fast` : line;
}

/**
 * The pack a completed Checkout Session sold, read back from its metadata so the grant is what
 * was bought even if config changed in between; config's list when the metadata is missing.
 */
export function packFromSession(metadata: Record<string, unknown> | undefined, packs: readonly TopupPack[]): TopupPack | undefined {
  const whole = (field: unknown): number | undefined => (typeof field === "string" && /^\d{1,15}$/.test(field) && Number(field) > 0 ? Number(field) : undefined);
  const id = typeof metadata?.pack === "string" ? metadata.pack : undefined;
  const usd = whole(metadata?.pack_usd);
  const realDeepseekTokens = whole(metadata?.pack_real_tokens);
  const days = whole(metadata?.pack_days);
  if (id !== undefined && usd !== undefined && realDeepseekTokens !== undefined && days !== undefined) return { id, usd, realDeepseekTokens, days };
  return packById(packs, id);
}

/** The metadata a pack's Checkout Session carries, for the webhook's grant: what was sold, in full. */
export function packMetadata(pack: TopupPack): Record<string, string> {
  return { pack: pack.id, pack_usd: String(pack.usd), pack_real_tokens: String(pack.realDeepseekTokens), pack_days: String(pack.days) };
}

/** The model a pack's tokens serve: DeepSeek's, and no other (AccountObject.buyPack). */
export const PACK_MODEL = DEEPSEEK_MODEL;
