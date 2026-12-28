/**
 * dl.new's Free plan (owner decision, 26 Nov 2026): no card, GitHub sign-in only, DeepSeek V4.1
 * Flash only, a weekly cap that resets Mon 00:00 UTC. Off until the owner turns it on:
 *
 *   POST /admin/config {"freePlan": "on"}
 *
 * While it is on, /web/plans offers it (`freePlan`), and a GitHub sign-in with no account makes a
 * Free account (after the free tier's account checks and `freePlanMinAccountAgeDays`) instead of
 * the "pick a plan" pending sign-in. Google and email sign-ins still go to pick a plan. While it
 * is off, nothing offers it, nobody new gets it, and an existing Free account is refused like any
 * account without a plan ("Pick a plan at dl.new").
 *
 * The cap is set and shown in REAL tokens with caching applied ("10M tokens/week (95.5% caching
 * applied)") and enforced in COUNTED tokens like the paid plans (plans.ts countedLimit: cached
 * input x cachedTokenWeight + fresh input + output). It uses the plans' own weekly per-model meter
 * (plan-meter.ts model_usage), so it resets with the week and needs no reset job.
 *
 * One global safety: `freePlanWeeklyUsdCap`, what every Free account together may cost us a week
 * (the Directory's `free_plan_spend`). Past it, new Free requests get FREE_CAPACITY_FULL_MESSAGE.
 *
 * Pure functions, the copy and the Directory's SQL; the routes are in app.ts (chat) and
 * paid-web.ts (sign-in, /web/plans, /web/account, /web/usage).
 */

import { allowanceTokens, approxTokens, countedFactor, countedLimit, PLAN_CACHED_SHARE, PLAN_MIX, PLAN_MIX_LABEL, usdPerMillionReal, WEEKS_PER_MONTH, type PlanSettingsConfig } from "./plans.js";
import { creditPrices, DEEPSEEK_MODEL, modelById, upstreamsOf } from "./models.js";
import { PLANS, PLAN_GUIDE_URL } from "./plan-prices.js";
import { DAY_MS, weekEnd, weekStart } from "./week.js";

export const FREE_PLAN_MODES = ["off", "on"] as const;
export type FreePlanMode = (typeof FREE_PLAN_MODES)[number];

export type FreePlanSettingsConfig = {
  /** The master switch (default "off"). */
  freePlan: FreePlanMode;
  /** Real tokens a week (95.5% caching applied) of DeepSeek V4.1 Flash; enforced as counted. Default 10M. */
  freePlanWeeklyRealTokens: number;
  /**
   * The other models the Free plan serves (ENG-287), each with its own weekly cap in real tokens
   * (95.5% caching applied; enforced as counted): Hy4 Flash 16M, GLM 5.3 Flash 3M. DeepSeek
   * stays on `freePlanWeeklyRealTokens`.
   */
  "freePlanTokens.hy4": number;
  "freePlanTokens.glm": number;
  /** What every Free account together may cost a week, USD (default 150). */
  freePlanWeeklyUsdCap: number;
  /**
   * The personal weekly DeepSeek spend cap a token grant raises a Free winner to, USD (default
   * 20; 0 = off): a 1B prize on Free is then spendable in days, not weeks (ENG-546). Never lowers
   * a higher cap, never applies to a paid plan, and never turns a zero budget on (ENG-52).
   */
  freeGrantWeeklyUsdCap: number;
  /** A GitHub account at least this many days old gets the Free plan (default 90). */
  freePlanMinAccountAgeDays: number;
  /** GitHub logins or ids let onto Free without the level/age check (ENG-132); the batch, network, email and domain checks still apply. */
  freePlanAllowlist: readonly string[];
  /**
   * The Free plan from the terminal (ENG-152, default off): a new GitHub sign-in at `/device`
   * makes a Free account then and there, so `dl` is command → GitHub → first request. Off keeps
   * today's steps (sign in, then pick a plan on dl.new). A refusal still falls back to them.
   */
  freePlanDeviceSignIn: boolean;
  /**
   * Top a Free account up automatically when it hits the week's cap, once per account ever
   * (default off). The top-up is the admin's token grant (grant.ts, ENG-95) under a fixed id.
   */
  autoTopupOn: boolean;
  /** Real tokens (95.5% caching applied) the automatic top-up gives, once per account (default 50M). */
  autoTopupRealTokens: number;
  /**
   * Real tokens (95.5% caching applied) a referral gives each side once, when a referred account
   * makes its first request (default 0 = off; ENG-99).
   */
  referralRewardRealTokens: number;
  /** The most referral rewards one referrer gets (default 3). */
  referralRewardMax: number;
  /**
   * Paid referrals that earn free months (ENG-695, GROWTH-265; default 3). When a referred
   * person's FIRST paid plan invoice is taken (amount > 0: $0 invoices and trials never count)
   * and the inviter is an active renewing Standard-plan subscriber, the invitee's next invoice
   * carries their plan's monthly price as a Stripe customer balance credit and the inviter's
   * next invoice one month of their own plan; at most this many per inviter. 0 = off.
   */
  referralMonthsMax: number;
  /**
   * Whether the inviter still earns their free month when a referred buyer takes the 50%-off
   * launch offer instead of the referral path (ENG-932; default false). The invitee never gets
   * month 2 free on the promo path; this only decides the inviter's side.
   */
  referralInviterOnPromoPath: boolean;
};

export const FREE_PLAN_DEFAULTS: FreePlanSettingsConfig = {
  freePlan: "off",
  freePlanWeeklyRealTokens: 10_000_000,
  // ENG-287: each launch model's own Free cap, at about what the 10M DeepSeek cap costs us.
  "freePlanTokens.hy4": 16_000_000,
  "freePlanTokens.glm": 3_000_000,
  freePlanWeeklyUsdCap: 150,
  freeGrantWeeklyUsdCap: 20,
  freePlanMinAccountAgeDays: 90,
  freePlanAllowlist: [] as string[],
  freePlanDeviceSignIn: false,
  autoTopupOn: false,
  autoTopupRealTokens: 50_000_000,
  referralRewardRealTokens: 0,
  referralRewardMax: 3,
  referralMonthsMax: 3,
  referralInviterOnPromoPath: false,
};

export const FREE_PLAN_SETTING_ENV: Readonly<Record<keyof FreePlanSettingsConfig, string>> = {
  freePlan: "FREE_PLAN",
  freePlanWeeklyRealTokens: "FREE_PLAN_WEEKLY_REAL_TOKENS",
  "freePlanTokens.hy4": "FREE_PLAN_TOKENS_HY4",
  "freePlanTokens.glm": "FREE_PLAN_TOKENS_GLM",
  freePlanWeeklyUsdCap: "FREE_PLAN_WEEKLY_USD_CAP",
  freeGrantWeeklyUsdCap: "FREE_GRANT_WEEKLY_USD_CAP",
  freePlanMinAccountAgeDays: "FREE_PLAN_MIN_ACCOUNT_AGE_DAYS",
  freePlanAllowlist: "FREE_PLAN_ALLOWLIST",
  freePlanDeviceSignIn: "FREE_PLAN_DEVICE_SIGN_IN",
  autoTopupOn: "AUTO_TOPUP",
  autoTopupRealTokens: "AUTO_TOPUP_REAL_TOKENS",
  referralRewardRealTokens: "REFERRAL_REWARD_REAL_TOKENS",
  referralRewardMax: "REFERRAL_REWARD_MAX",
  referralMonthsMax: "REFERRAL_MONTHS_MAX",
  referralInviterOnPromoPath: "REFERRAL_INVITER_ON_PROMO_PATH",
};

/** The share of the week's cap that sends the 80% notice and email. */
export const FREE_PLAN_WARN_SHARE = 0.8;
export const FREE_PLAN_URL = "https://dl.new";
const CACHING = `(${PLAN_MIX_LABEL})`;
/**
 * The guide that explains what a low cache rate costs and how to fix it, with worked examples
 * (ENG-490, Sina 15 Dec: "there should be a link to a guide… we want to educate the user"). One
 * constant for every surface (plan-prices.ts PLAN_GUIDE_URL), so Free and paid flip together:
 * dl.new/caching the hour Joe's page is live, dl.new/pricing until then, so nothing links a 404.
 */
export const FREE_PLAN_GUIDE_URL = PLAN_GUIDE_URL;

/**
 * How many times the tokens this week's work cost, against the same work at the plan mix (ENG-490,
 * Sina 15 Dec): the user's counted-per-real over the mix's, 0.4169 over 0.0641 at 59.5% cached, so
 * about 6.5x the tokens. One decimal; never below 1, which is the mix itself.
 */
export function cacheCostMultiple(cachedShare: number, cachedTokenWeight: number): string {
  const multiple = countedPerReal(cachedShare, cachedTokenWeight) / countedFactor(cachedTokenWeight);
  return (Math.round(Math.max(1, multiple) * 10) / 10).toFixed(1);
}

/** The Free plan's other models (ENG-287), by their setting name. Each has its own weekly cap. */
export const FREE_PLAN_MODEL_KEYS = {
  hy4: "tencent/hy4-flash",
  glm: "z-ai/glm-5.3-flash",
} as const;
export type FreePlanModelKey = keyof typeof FREE_PLAN_MODEL_KEYS;

export function freePlanOn(config: Pick<FreePlanSettingsConfig, "freePlan">): boolean {
  return config.freePlan === "on";
}

/** The week's cap as the counted tokens it is enforced at. */
export function freePlanCountedLimit(config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens"> & { cachedTokenWeight: number }): number {
  return countedLimit(config.freePlanWeeklyRealTokens, config.cachedTokenWeight);
}

/**
 * A model's own weekly cap on Free, in real tokens (95.5% caching applied): DeepSeek's is
 * `freePlanWeeklyRealTokens`, the launch models' are `freePlanTokens.<key>` (ENG-287).
 * Undefined for a model the Free plan doesn't serve.
 */
export function freePlanRealTokensFor(config: FreePlanSettingsConfig, modelId: string): number | undefined {
  if (modelId === DEEPSEEK_MODEL) return config.freePlanWeeklyRealTokens;
  for (const [key, id] of Object.entries(FREE_PLAN_MODEL_KEYS) as Array<[FreePlanModelKey, string]>) {
    if (id === modelId) return config[`freePlanTokens.${key}`];
  }
  return undefined;
}

/** A model's cap on Free as the counted tokens it is enforced at; undefined when the plan doesn't serve it. */
export function freePlanCountedLimitFor(config: FreePlanSettingsConfig & { cachedTokenWeight: number }, modelId: string): number | undefined {
  const realTokens = freePlanRealTokensFor(config, modelId);
  return realTokens === undefined ? undefined : countedLimit(realTokens, config.cachedTokenWeight);
}

/** Every model the Free plan serves, DeepSeek first, with its weekly cap (real and counted). */
export function freePlanModelLimits(config: FreePlanSettingsConfig & { cachedTokenWeight: number }): Array<{ model: string; realTokens: number; countedTokens: number }> {
  const entries: Array<{ model: string; realTokens: number }> = [
    { model: DEEPSEEK_MODEL, realTokens: config.freePlanWeeklyRealTokens },
    ...Object.entries(FREE_PLAN_MODEL_KEYS).map(([key, model]) => ({ model, realTokens: config[`freePlanTokens.${key as FreePlanModelKey}`] })),
  ];
  return entries.filter((entry) => entry.realTokens > 0).map((entry) => ({ ...entry, countedTokens: countedLimit(entry.realTokens, config.cachedTokenWeight) }));
}

/** The automatic top-up as the counted tokens it is enforced at (the plan mix, like the week's cap). */
export function autoTopupCounted(config: Pick<FreePlanSettingsConfig, "autoTopupRealTokens"> & { cachedTokenWeight: number }): number {
  return countedLimit(config.autoTopupRealTokens, config.cachedTokenWeight);
}

/**
 * What a Free account sees when the automatic top-up serves the request that hit its cap, in the
 * configured amount (real tokens, shown as the plan numbers are: "50M"). Shown in the tool through
 * withNotices, the same way the 80%/100% lines are.
 */
export function autoTopupNotice(realTokens: number): string {
  return `You hit this week's limit, so here's +${exact(realTokens)} tokens on us. Keep going.`;
}

/** Whether referrals pay out (ENG-99): off while the reward's amount is 0. */
export function referralRewardOn(config: Pick<FreePlanSettingsConfig, "referralRewardRealTokens">): boolean {
  return config.referralRewardRealTokens > 0;
}

/** The referral reward as the counted tokens it is granted at (the plan mix, like a top-up). */
export function referralRewardCounted(config: Pick<FreePlanSettingsConfig, "referralRewardRealTokens"> & { cachedTokenWeight: number }): number {
  return countedLimit(config.referralRewardRealTokens, config.cachedTokenWeight);
}

/** A referral reward's expiry, in days (ENG-99): both sides' tokens are granted for this long. */
export const REFERRAL_REWARD_DAYS = 30;

/**
 * The invite line: "invite a friend: <link>. you both get 10M tokens." (the amount is the
 * configured reward, e.g. 10M at the 10M config, never a hardcoded figure). With `days`, the
 * reward's expiry is named too: "… you both get 10M tokens, valid for 30 days." With a positive
 * `max`, the per-friend cap is named after it: "…, up to 3 friends." Every surface (CLI, /usage,
 * /invite, /r landing, Free limit message) passes REFERRAL_REWARD_DAYS and the cap, so the same
 * reward reads the same way everywhere (Joe, ENG-1150).
 */
export function referralInviteLine(link: string, realTokens: number, days?: number, max?: number): string {
  const cap = max !== undefined && max > 0 ? `, up to ${max} ${max === 1 ? "friend" : "friends"}` : "";
  return `invite a friend: ${link}. you both get ${exact(realTokens)} tokens${days === undefined ? "" : `, valid for ${days} days`}${cap}.`;
}

/**
 * ENG-172: what an invitee is told their side of the reward is (no link), for the named landing:
 * "you both get 10M tokens, valid for 30 days." The amount and days come from the config/code
 * (10M at the 10M config, not a hardcoded figure); a positive `max` adds ", up to 3 friends".
 */
export function referralRewardTerms(realTokens: number, days: number = REFERRAL_REWARD_DAYS, max?: number): string {
  const cap = max !== undefined && max > 0 ? `, up to ${max} ${max === 1 ? "friend" : "friends"}` : "";
  return `you both get ${exact(realTokens)} tokens, valid for ${days} days${cap}.`;
}

/** Counted tokens used as real tokens at the plan mix, scaled to the week's real cap. */
export function freePlanRealUsed(counted: number, limit: number, realLimit: number): number {
  return limit > 0 ? Math.round((Math.min(Math.max(0, counted), limit) / limit) * realLimit) : 0;
}

/** The fields of one meter row (plan-meter.ts MeterSnapshot.models) the Free plan's own-usage line reads. */
export interface FreePlanMeterRow {
  model: string;
  prompt: number;
  cached: number;
  output: number;
  /** The same row's counted tokens (settled): the other half of the user's own counted-per-real. */
  counted?: number;
}

/**
 * The user's own week as they actually ran it (ENG-490): real tokens processed (prompt with cached,
 * plus output) and their own cache share (0..1, null when the row is missing or nothing was
 * prompted). The plan-mix re-expression (`freePlanRealUsed`) is not what a person saw, so the
 * cap-hit line and /usage bar show these instead.
 */
export function freePlanOwnUsage(row: FreePlanMeterRow | undefined): { realUsed: number; cachedShare: number | null } {
  const prompt = Math.max(0, row?.prompt ?? 0);
  const cached = Math.min(prompt, Math.max(0, row?.cached ?? 0));
  const output = Math.max(0, row?.output ?? 0);
  return { realUsed: prompt + output, cachedShare: prompt > 0 ? cached / prompt : null };
}

/** Counted tokens per real token at a cache share: 0.955 → 0.0641, 0.595 → 0.4169. */
export function countedPerReal(cachedShare: number, cachedTokenWeight: number): number {
  const s = Math.min(1, Math.max(0, cachedShare));
  return s * cachedTokenWeight + (1 - s);
}

/**
 * Is the week's cache share below the plan mix the page's figures assume? Then a plan's own token
 * figure is not what this week really buys, and the copy must not quote it (ENG-490, Sina 15 Dec:
 * don't sell a bad deal as if normal): the mix is the page's own 95.5%, and at or above it the
 * plan's own figure is true.
 */
export function belowPlanMix(cachedShare: number | null | undefined): cachedShare is number {
  // Compared at the rounding the copy prints (cacheShareText), so a week that reads "95.5% cached"
  // is inside the page's label and gets no below-mix sentence (ENG-490, Sina 15 Dec).
  return typeof cachedShare === "number" && Number.isFinite(cachedShare) && Math.round(cachedShare * 1000) / 1000 < PLAN_MIX.cached;
}

/**
 * What a plan's nominal real-token allowance is worth at the cache share the person actually ran
 * (ENG-490, Sina 15 Dec: "at this cache rate 300M is about 46M of real work"): the allowance's
 * counted tokens at the plan mix spread at the user's own counted-per-real. Whole tokens; the copy
 * formats it. Below the mix a nominal figure only ever buys less, so it rounds down.
 */
export function realWorkAtShare(allowanceReal: number, cachedShare: number, cachedTokenWeight: number): number {
  return Math.floor((allowanceReal * countedFactor(cachedTokenWeight)) / countedPerReal(cachedShare, cachedTokenWeight));
}

/** Real tokens as dl.new/usage writes them: "1.77M", "9.9M", "62M", "843K" (two decimals under 10M). */
function realTokensText(tokens: number): string {
  const v = Math.max(0, tokens);
  if (v <= 0) return "0";
  const [div, unit] = v >= 1e9 ? [1e9, "B"] : v >= 1e6 ? [1e6, "M"] : v >= 1e3 ? [1e3, "K"] : [1, ""];
  if (!unit) return String(Math.round(v));
  const x = v / div;
  const s = x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
  return (s.includes(".") ? s.replace(/\.?0+$/, "") : s) + unit;
}

/** A cache share as a person reads it: 0.595 → "59.5%", 0.98 → "98%". */
function cacheShareText(share: number): string {
  const r = Math.round(share * 1000) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)}%`;
}

/**
 * The below-mix sentence (ENG-490, Sina 15 Dec), written the right way round: the multiplier is how
 * many times the tokens the week's work cost, not how much work the plan lost. Either tail ends it.
 *
 *   At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. How to fix it, with worked examples: https://dl.new/pricing
 */
function belowMixSentence(cachedShare: number, cachedTokenWeight: number, guide: "url" | "prompt"): string {
  const sentence = `At ${cacheShareText(cachedShare)} cached the work you sent cost about ${cacheCostMultiple(cachedShare, cachedTokenWeight)}x the tokens it would at the usual 96%.`;
  return guide === "url" ? `${sentence} ${FREE_PLAN_GUIDE_URL}` : `${sentence} How to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`;
}

/**
 * The 80% email's one line (ENG-490, Sina 15 Dec): below the mix, the guide and nothing sold; at the
 * mix, the plan's own sentence, which is true there. One template, one value.
 */
export function freeEmailCacheLine(cachedShare: number | null, config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek">): string {
  if (belowPlanMix(cachedShare)) return `how to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`;
  // At or above the mix: the month's real tokens at the person's own cache rate (i.e. at least 62M).
  const month = realWorkAtShare(config["planTokens.starter.deepseek"] * WEEKS_PER_MONTH, cachedShare ?? PLAN_CACHED_SHARE, 0.02);
  return `starter is $${PLANS.starter.priceUsd} a month for ${realTokensText(month)} real tokens at your caching.`;
}

/**
 * free_80's line (ENG-490, Sina 15 Dec: don't sell a bad deal as if normal): no plan figure at the
 * user's own caching on a below-mix week. Below (or with no) share, the guide; at or above the mix,
 * freeEmailCacheLine's Starter line, unchanged.
 */
export function freeEmailTipLine(cachedShare: number | null, config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek">): string {
  if (!belowPlanMix(cachedShare)) return freeEmailCacheLine(cachedShare, config);
  return `how to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`;
}

// ─── Copy ────────────────────────────────────────────────────────────────────

/** The Free vs paid route line (ENG-940): words only, no tok/s numbers. */
export const FREE_SPEED_LINE = "Free runs on the standard route. Paid plans run on the faster route.";

/** Tokens without the tilde: "10M" (a setting is exact). */
function exact(tokens: number): string {
  return approxTokens(tokens).replace(/^~/, "");
}

/** The cheapest plan: "Starter $7/mo, ~269M tokens/month (~62M/week) (95.5% caching applied)". */
export function starterLine(config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek">): string {
  const week = config["planTokens.starter.deepseek"];
  return `Starter $${PLANS.starter.priceUsd}/mo, ${approxTokens(week * WEEKS_PER_MONTH)} tokens/month (${approxTokens(week)}/week) ${CACHING}`;
}

/** The upgrade prompt every Free limit message ends with. */
export function upgradeLine(config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek">): string {
  return `Upgrade at ${FREE_PLAN_URL}: ${starterLine(config)}.`;
}

/** The plan page's one no-card option: "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub." */
export function freePlanLine(config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens">): string {
  return `Start free (no card) — ${exact(config.freePlanWeeklyRealTokens)} tokens/week ${CACHING}. Sign in with GitHub.`;
}

/**
 * The real tokens this week's counted cap buys at a cache share: 641K counted is ~11M real at 96%
 * cached and ~1.5M at 59.5%. With no share known it is the cap at the plan mix (the 10M page
 * figure). What the week really is, beside the bar the service enforces.
 */
export function realCeilingAtShare(countedCap: number, cachedShare: number | null, cachedTokenWeight: number): number {
  if (cachedShare === null || !Number.isFinite(cachedShare)) return countedCap / countedFactor(cachedTokenWeight);
  return countedCap / countedPerReal(cachedShare, cachedTokenWeight);
}

/**
 * Real tokens done and the real tokens the week still holds at the user's own cache share. A single
 * request can carry the week past its cap (it is refused after, not before), so the week never reads
 * as smaller than what the person actually ran.
 */
function weekLeft(input: { limit: number; realUsed: number; cachedShare: number | null; cachedTokenWeight: number }): { ceiling: number; left: number } {
  const ceiling = Math.max(realCeilingAtShare(input.limit, input.cachedShare, input.cachedTokenWeight), input.realUsed);
  return { ceiling, left: Math.max(0, ceiling - input.realUsed) };
}

/**
 * Their real tokens out of what the week holds at their cache rate ("1.21M of ~1.5M"), or just their
 * own figure when a single request already carried them past it — never "8.02K of ~4.7K".
 */
function weekUsedText(realUsed: number, ceiling: number): string {
  const used = realTokensText(realUsed);
  return realUsed >= ceiling ? used : `${used} of ${approxTokens(ceiling)}`;
}

/** ENG-666: the week's cache share under which the 80% notice and email carry the caching tip. */
export const FREE_TIP_MAX_SHARE = 0.9;

/** Whether the Free plan's early caching tip goes out: the week's cache share is below FREE_TIP_MAX_SHARE. */
export function freeTipDue(share: number | null): boolean {
  return share !== null && Number.isFinite(share) && share < FREE_TIP_MAX_SHARE;
}

/** A whole percent, truncated (0.959 never reads as 96%), for the tip's copy. */
function wholePercent(value: number): number {
  return Math.floor(Math.min(1, Math.max(0, value)) * 100);
}

/**
 * ENG-666: the one-line tip added to the Free plan's 80% notice in the tool. Two beats only, in
 * Sina's words (15 Dec 12:4x): the week's own cache share, then the guide, which carries what we
 * recommend. No checklist and no lecture in the message itself. The guide is named literally
 * because he asked for that link by name, and dl.new/caching is live (200, verified 15 Dec).
 */
export const FREE_TIP_GUIDE_URL = "https://dl.new/caching";
export function freeCacheTipText(share: number): string {
  return `Tip: this week ${wholePercent(share)}% of what you sent was cached. Here's a visual guide and what we recommend: ${FREE_TIP_GUIDE_URL}`;
}

/**
 * free_tip's values (user-emails.ts): {share} how much of the week is used as a whole percent, exact
 * at the 80% where it is sent (a big request can carry the week to 100% before it is refused);
 * {cache} the week's cache share as a whole percent. {x} is how much faster than the planned 95.5%
 * mix that share burns tokens, to one decimal: 0.595 → "2.1".
 */
export function freeTipEmailValues(input: { counted: number; limit: number; cachedShare: number; cachedTokenWeight: number }): Record<"share" | "cache" | "x", string> {
  const ratio = countedPerReal(input.cachedShare, input.cachedTokenWeight) / countedFactor(input.cachedTokenWeight);
  return {
    share: String(Math.min(100, Math.max(80, Math.floor((input.counted / Math.max(1, input.limit)) * 100)))),
    cache: String(wholePercent(input.cachedShare)),
    x: (Math.round(ratio * 10) / 10).toFixed(1),
  };
}

/**
 * The 80% notice in the tool (ENG-490, Sina 15 Dec): the share of the week used, their own real
 * tokens out of what the week really holds at their cache rate, and what is left before the reset.
 * No plan token figure: at a below-mix cache rate the same work costs more, and quoting a plan's
 * number here would sell the week as bigger than it is.
 *
 *   Free plan: 84% of this week used (8.4M of ~10M real tokens, 59.5% cached), ~1.6M left until
 *   Mon 00:00 UTC.
 */
export function freePlanWarning(input: {
  counted: number;
  limit: number;
  realUsed: number;
  cachedShare: number | null;
  config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens"> & { cachedTokenWeight: number };
}): string {
  const pct = Math.min(99, Math.max(80, Math.floor((input.counted / Math.max(1, input.limit)) * 100)));
  const share = typeof input.cachedShare === "number" && Number.isFinite(input.cachedShare) ? input.cachedShare : null;
  const cached = share === null ? "" : `, ${cacheShareText(share)} cached`;
  const { ceiling, left } = weekLeft({ limit: input.limit, realUsed: input.realUsed, cachedShare: share, cachedTokenWeight: input.config.cachedTokenWeight });
  const guide = belowPlanMix(share)
    ? ` ${belowMixSentence(share, input.config.cachedTokenWeight, "url")}`
    : "";
  return `Free plan: ${pct}% of this week used (${weekUsedText(input.realUsed, ceiling)} real tokens${cached}), ${approxTokens(left)} left until Mon 00:00 UTC.${guide}`;
}

/**
 * 402 free_plan_limit (ENG-490): the week as the user actually ran it — their own real tokens and
 * cache share — never the plan-mix re-expression ("10M of 10M") that read wrong next to /cost. No
 * allowance changes: the week still ends where it ends, this only says where that was.
 *
 *   Your Free week is used up: 10M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC.
 *
 * No plan token figure and no tip (Sina, 15 Dec: don't sell a bad deal as if normal); the guide
 * sentence lands here when dl.new/caching is live. With `realUsed` unknown or 0 (a missing meter
 * row) it keeps the plan-mix line rather than rendering "0 real tokens". The referral invite line
 * is appended when the reward is on and this person has a link (ENG-99).
 */
export function freePlanLimitMessage(input: {
  counted: number;
  limit: number;
  realLimit?: number;
  /** The user's own real tokens processed this week (prompt with cached, plus output). */
  realUsed?: number;
  /** The user's own cache share this week (0..1). */
  cachedShare?: number | null;
  config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek"> & { cachedTokenWeight: number };
  referralLine?: string;
}): string {
  // ENG-490: a real usage of 0 means a missing meter row, not a user who ran nothing: fall back to
  // the plan-mix line rather than rendering "0 real tokens" at 100% used.
  if (input.realUsed === undefined || !(input.realUsed > 0)) {
    // One line, no upgrade prompt: the figure is the plan mix, not this week (Sina, 15 Dec).
    const base = `Your Free week is used up. Your week resets Mon 00:00 UTC. ${FREE_SPEED_LINE}`;
    return input.referralLine ? `${base} ${input.referralLine}` : base;
  }
  const share = typeof input.cachedShare === "number" && Number.isFinite(input.cachedShare) ? input.cachedShare : null;
  const cached = share === null ? "" : `, ${cacheShareText(share)} cached`;
  // Below the mix, why the week went so fast and where to read how to fix it (Sina, 15 Dec).
  const guide = belowPlanMix(share)
    ? ` ${belowMixSentence(share, input.config.cachedTokenWeight, "prompt")}`
    : "";
  const base = `Your Free week is used up: ${realTokensText(input.realUsed)} real tokens${cached}. Your week resets Mon 00:00 UTC.${guide} ${FREE_SPEED_LINE}`;
  return input.referralLine ? `${base} ${input.referralLine}` : base;
}

/** 402 free_capacity_full: the global weekly cap is reached. */
export function freeCapacityFullMessage(config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek">): string {
  const week = config["planTokens.starter.deepseek"];
  return `Free capacity is full this week. It opens again Mon 00:00 UTC. Upgrade at ${FREE_PLAN_URL}: Starter $${PLANS.starter.priceUsd}/mo, ${approxTokens(week)} tokens/week ${CACHING}.`;
}

/** Any other model on Free: "Kimi K3.1 isn't on the Free plan. Now using DeepSeek V4.1 Flash 1214." */
export function notOnFreeNotice(name: string): string {
  return `${name} isn't on the Free plan. Now using DeepSeek V4.1 Flash 1214.`;
}

export const FREE_PLAN_NOT_ELIGIBLE_MESSAGE = "Free needs a GitHub account older than 90 days. Pick a plan at dl.new to start.";
export const FREE_PLAN_EMAIL_USED_MESSAGE = "This email already has a dl.new account. Sign in with it, or pick a plan at dl.new.";

/** Why a Free plan sign-up was refused: below the bar or too young ("not_eligible"), the email taken ("used"), the week's global pool full ("capacity_full"; ENG-983). */
export type FreePlanRefusal = "not_eligible" | "used" | "capacity_full";

/** The account checks the Free plan adds to the free tier's: the GitHub account's age. */
export function oldEnough(accountAgeDays: number | undefined, config: Pick<FreePlanSettingsConfig, "freePlanMinAccountAgeDays">): boolean {
  return typeof accountAgeDays === "number" && Number.isFinite(accountAgeDays) && accountAgeDays >= config.freePlanMinAccountAgeDays;
}

// ─── What the pages and emails show ──────────────────────────────────────────

/** `/web/plans` `freePlan`: the offer while the switch is on (left out while it is off). */
export function freePlanOffer(config: FreePlanSettingsConfig & PlanSettingsConfig & { cachedTokenWeight: number }, capacityFull: boolean) {
  return {
    enabled: true,
    available: !capacityFull,
    capacityFull,
    tokensPerWeek: config.freePlanWeeklyRealTokens,
    countedTokensPerWeek: freePlanCountedLimit(config),
    model: "DeepSeek V4.1 Flash 1214",
    line: freePlanLine(config),
    label: CACHING,
    signIn: "github",
    upgrade: { url: FREE_PLAN_URL, line: starterLine(config) },
  };
}

/**
 * `/web/account` and `/web/usage` `freePlan`: this week's meter, or null for an account not on Free.
 * `realUsed` and `cachingShare` are the user's own numbers (ENG-490): /usage draws its bar from
 * them, never from the plan-mix `usedAtMix`. `meters` is AccountObject.meters' snapshot; without
 * it (or without a DeepSeek row) the two own-usage fields read 0 / null.
 */
export function freePlanView(input: {
  on: boolean;
  counted: number;
  config: FreePlanSettingsConfig & PlanSettingsConfig & { cachedTokenWeight: number };
  /** This week's per-model meters (plan-meter.ts MeterSnapshot), for the user's own real tokens and cache share. */
  meters?: { models: ReadonlyArray<FreePlanMeterRow> };
  now: number;
}) {
  const { config } = input;
  const limit = freePlanCountedLimit(config);
  const realLimit = config.freePlanWeeklyRealTokens;
  const used = freePlanRealUsed(input.counted, limit, realLimit);
  const own = freePlanOwnUsage(input.meters?.models.find((row) => row.model === DEEPSEEK_MODEL));
  const state = !input.on ? "off" : input.counted >= limit ? "used_up" : input.counted >= limit * FREE_PLAN_WARN_SHARE ? "warning" : "ok";
  // The bar stays the week's counted share: that is the meter the service enforces. The user's own
  // real tokens and cache share sit beside it as text (ENG-490), so a week that ended at 1.77M real
  // reads "1.77M real tokens, 59.5% cached" and never the plan-mix "10M of 10M".
  const percent = limit > 0 ? Math.min(100, Math.floor((input.counted / limit) * 100)) : 100;
  const cachedNote = own.cachedShare === null ? "" : `, ${cacheShareText(own.cachedShare)} cached`;
  // A below-mix week's offer carries no plan token figure at all (ENG-490, Sina 15 Dec).
  const seePlans = belowPlanMix(own.cachedShare);
  // The ok/warning line (ENG-490, Sina 15 Dec): their real tokens out of what this cache rate makes
  // the week, so 4.25M of ~11M at 96% never reads as 4.25M of 10M; each week's share is its own.
  const { ceiling: weekHolds } = weekLeft({ limit, realUsed: own.realUsed, cachedShare: own.cachedShare, cachedTokenWeight: config.cachedTokenWeight });
  // Below the mix, /usage says when it comes back and points at the guide; the figures stay on the
  // bar beside it (Sina, 15 Dec: no plan pitch, no plan token figure on a low-cache week).
  const guide = seePlans && own.cachedShare !== null
    ? ` ${belowMixSentence(own.cachedShare, config.cachedTokenWeight, "url")}`
    : "";
  const okLine = `Free plan: ${weekUsedText(own.realUsed, weekHolds)} real tokens this week${cachedNote}. Resets Mon 00:00 UTC.${guide}`;
  const upgrade = seePlans ? { url: `${FREE_PLAN_URL}/pricing`, line: `See the plans: ${FREE_PLAN_URL}/pricing` } : { url: FREE_PLAN_URL, line: starterLine(config) };
  return {
    plan: "free",
    name: "Free",
    model: "DeepSeek V4.1 Flash 1214",
    state,
    tokensPerWeek: realLimit,
    /** The counted cap minting shows beside the week's own line. */
    countedLimit: limit,
    usedAtMix: used,
    leftAtMix: Math.max(0, realLimit - used),
    /** The user's own real tokens processed this week (prompt with cached, plus output): what /usage shows. */
    realUsed: own.realUsed,
    /** The user's own cache share (0..1), or null when nothing was prompted: what the tip keys off. */
    cachingShare: own.cachedShare,
    countedUsed: input.counted,
    percent,
    label: CACHING,
    weekStart: new Date(weekStart(input.now)).toISOString(),
    resetsAt: new Date(weekEnd(input.now)).toISOString(),
    line:
      state === "off"
        ? `The Free plan is paused. Pick a plan at ${FREE_PLAN_URL} to keep going.`
        : state === "used_up"
          ? `Week resets Mon 00:00 UTC.${guide}`
          : okLine,
    upgrade,
  };
}

/**
 * free_80 / free_100 email values (user-emails.ts), in the user's own real tokens and cache share
 * (ENG-490). `message` is the exact 402 text, so free_100 and the tool agree at the same cap hit.
 *
 * `cachePct` is free_80's whole cache clause, written as freePlanWarning and freePlanLimitMessage
 * write it (", 59.5% cached"), and it is empty when the share is unknown: the clause goes with it,
 * the same way the two messages omit theirs, rather than printing a made-up plan-mix number.
 */
export function freePlanEmailValues(input: {
  counted: number;
  realUsed?: number;
  cachedShare?: number | null;
  config: FreePlanSettingsConfig & PlanSettingsConfig & { cachedTokenWeight: number };
}): Record<"realUsed" | "cachePct" | "tip" | "message", string> {
  const limit = freePlanCountedLimit(input.config);
  const realLimit = input.config.freePlanWeeklyRealTokens;
  const share = typeof input.cachedShare === "number" && Number.isFinite(input.cachedShare) ? input.cachedShare : null;
  const realUsed = input.realUsed !== undefined && input.realUsed > 0 ? input.realUsed : freePlanRealUsed(input.counted, limit, realLimit);
  return {
    realUsed: realTokensText(realUsed),
    cachePct: share === null ? "" : `, ${cacheShareText(share)} cached`,
    tip: freeEmailTipLine(share, input.config),
    message: freePlanLimitMessage({ counted: input.counted, limit, realLimit, realUsed: input.realUsed ?? realUsed, cachedShare: share, config: input.config }),
  };
}

// ─── The Directory's records ─────────────────────────────────────────────────

/** What the helpers need of Durable Object SQL storage. */
export interface FreePlanSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export const FREE_PLAN_SCHEMA = [
  // Every Free account made (one per GitHub account; the email is checked before).
  `CREATE TABLE IF NOT EXISTS free_plans (
     account    INTEGER PRIMARY KEY,
     github_id  INTEGER NOT NULL UNIQUE,
     email_norm TEXT,
     started_at INTEGER NOT NULL
   )`,
  // What Free accounts together cost us per week (OpenRouter's cash, else the provider's credit).
  `CREATE TABLE IF NOT EXISTS free_plan_spend (
     week_start INTEGER PRIMARY KEY,
     usd        REAL NOT NULL DEFAULT 0,
     counted    INTEGER NOT NULL DEFAULT 0,
     requests   INTEGER NOT NULL DEFAULT 0
   )`,
  // ENG-980: the same spend by UTC hour, the last 48 hours only, for the pool's 24-hour burn
  // rate and projected fill time (GET /admin/spend freePlanPool). Pruned on every write.
  `CREATE TABLE IF NOT EXISTS free_plan_spend_hourly (
     hour  INTEGER PRIMARY KEY,
     usd   REAL NOT NULL DEFAULT 0
   )`,
  // ENG-1148: the same spend by UTC day, kept without pruning, so the Free pool's daily dollar
  // series outlives the 48-hour hourly buckets and the 35-day raw request log.
  // GET /admin/spend freePlanPool.daily and /v1/admin/metrics freePlanDaily.
  `CREATE TABLE IF NOT EXISTS free_plan_spend_daily (
     day       INTEGER PRIMARY KEY,
     usd       REAL NOT NULL DEFAULT 0,
     counted   INTEGER NOT NULL DEFAULT 0,
     requests  INTEGER NOT NULL DEFAULT 0
   )`,
  // Referral free months (ENG-695): one row per referred person whose FIRST paid plan invoice was
  // credited, so a retried or replayed webhook credits once (UNIQUE referred_id). The inviter's cap
  // counts these rows (referral_months_referrer).
  `CREATE TABLE IF NOT EXISTS referral_months (
     referred_id INTEGER PRIMARY KEY,
     referrer_id INTEGER NOT NULL,
     invoice_id  TEXT NOT NULL,
     tier        TEXT NOT NULL,
     invitee_cents  INTEGER NOT NULL,
     inviter_cents  INTEGER NOT NULL,
     outcome     TEXT NOT NULL,
     at          INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS referral_months_referrer ON referral_months (referrer_id)`,
];

export function insertFreePlan(sql: FreePlanSql, input: { account: number; githubId: number; emailNorm: string; now: number }): void {
  sql.exec("INSERT OR IGNORE INTO free_plans (account, github_id, email_norm, started_at) VALUES (?, ?, ?, ?)", input.account, input.githubId, input.emailNorm, input.now);
}

/** ENG-980: hourly buckets used by freePlanBurn24h. */
const HOUR_MS = 3_600_000;
/** ENG-980: hours of Free spend the burn window sums: the current UTC hour and the 23 before it. */
const FREE_PLAN_BURN_HOURS = 24;
/** ENG-980: hourly buckets kept (two days), so a late record never lands in a pruned hour. */
const FREE_PLAN_BUCKET_KEEP_HOURS = 48;

/** One Free request's cost, for the global weekly cap. */
export function noteFreePlanSpend(sql: FreePlanSql, input: { at: number; usd: number; counted: number }): void {
  const usd = Math.max(0, input.usd);
  sql.exec(
    `INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, ?, 1)
     ON CONFLICT (week_start) DO UPDATE SET usd = usd + excluded.usd, counted = counted + excluded.counted, requests = requests + 1`,
    weekStart(input.at),
    usd,
    Math.max(0, Math.round(input.counted)),
  );
  // ENG-980: the hourly bucket for the 24h burn rate, pruning buckets older than two days.
  const hour = Math.floor(input.at / HOUR_MS);
  sql.exec(
    `INSERT INTO free_plan_spend_hourly (hour, usd) VALUES (?, ?)
     ON CONFLICT (hour) DO UPDATE SET usd = usd + excluded.usd`,
    hour,
    usd,
  );
  sql.exec("DELETE FROM free_plan_spend_hourly WHERE hour < ?", hour - FREE_PLAN_BUCKET_KEEP_HOURS);
  // ENG-1148: the UTC day's bucket, never pruned.
  sql.exec(
    `INSERT INTO free_plan_spend_daily (day, usd, counted, requests) VALUES (?, ?, ?, 1)
     ON CONFLICT (day) DO UPDATE SET usd = usd + excluded.usd, counted = counted + excluded.counted, requests = requests + 1`,
    Math.floor(input.at / DAY_MS),
    usd,
    Math.max(0, Math.round(input.counted)),
  );
}

/** ENG-1148: how many UTC days of the Free pool's daily series GET /admin/spend and /v1/admin/metrics return. */
export const FREE_PLAN_DAILY_DAYS = 60;

/** ENG-1148: one UTC day of the Free pool's spend (free_plan_spend_daily). */
export interface FreePlanDailySpend {
  /** YYYY-MM-DD (UTC). */
  date: string;
  usd: number;
  countedTokens: number;
  requests: number;
}

/**
 * ENG-1148: the Free pool's spend per UTC day in [fromDay, untilDay) (day numbers, the same as
 * `Math.floor(at / DAY_MS)`), oldest first. Only days with a recorded row are returned; an empty
 * array means no Free spend was recorded in the window (rows start with the first deploy that
 * kept them; earlier days are not reconstructed).
 */
export function freePlanDailySpend(sql: FreePlanSql, fromDay: number, untilDay: number): FreePlanDailySpend[] {
  return sql
    .exec<{ day: number; usd: number; counted: number; requests: number }>(
      "SELECT day, usd, counted, requests FROM free_plan_spend_daily WHERE day >= ? AND day < ? ORDER BY day",
      fromDay,
      untilDay,
    )
    .toArray()
    .map((row) => ({
      date: new Date(row.day * DAY_MS).toISOString().slice(0, 10),
      usd: roundUsd(row.usd),
      countedTokens: Math.max(0, Math.round(row.counted)),
      requests: Math.max(0, Math.round(row.requests)),
    }));
}

/**
 * ENG-984 (Sina, 22 Dec): the worst eligible DeepSeek upstream cost per 1M real tokens at the plan
 * mix. Every admitted Free account holds one seat each week, priced at this worst case, so the
 * shared weekly pool is reserved at issuance and an existing Free account is never refused for
 * pool reasons. Fireworks is skipped: it is the allowlisted Ultra-fast pilot only, never on Free.
 */
export const FREE_PLAN_RESERVE_USD_PER_M: number = (() => {
  const model = modelById(DEEPSEEK_MODEL);
  if (!model) return 0;
  const fallback = usdPerMillionReal(creditPrices(model));
  const eligible = upstreamsOf(model).filter((upstream) => upstream.provider !== "fireworks");
  if (eligible.length === 0) return fallback;
  return Math.max(...eligible.map((upstream) => usdPerMillionReal(upstream.creditPrices ?? creditPrices(model))));
})();

/** One Free seat's reserved worst-case week, USD: the worst eligible upstream at the plan mix. */
export function freePlanSeatReserveUsd(config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens">): number {
  return (FREE_PLAN_RESERVE_USD_PER_M * Math.max(0, config.freePlanWeeklyRealTokens)) / 1_000_000;
}

/**
 * ENG-984: a weekly USD cap below one Free seat's worst-case week refuses every Free sign-in, so
 * config load and admin updates refuse it. Null when the cap fits at least one seat.
 */
export function freePlanCapBelowReserve(config: Pick<FreePlanSettingsConfig, "freePlanWeeklyUsdCap" | "freePlanWeeklyRealTokens">): string | null {
  const reserve = freePlanSeatReserveUsd(config);
  if (config.freePlanWeeklyUsdCap < reserve) {
    return `FREE_PLAN_WEEKLY_USD_CAP ($${config.freePlanWeeklyUsdCap}) is below one Free seat's worst-case week ($${reserve.toFixed(2)}); every Free sign-in would be refused.`;
  }
  return null;
}

export function freePlanWeek(sql: FreePlanSql, now: number, config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens">): { usd: number; counted: number; requests: number; accounts: number; reservedUsd: number; committedUsd: number } {
  const row = sql.exec<{ usd: number; counted: number; requests: number }>("SELECT usd, counted, requests FROM free_plan_spend WHERE week_start = ?", weekStart(now)).toArray()[0];
  const accounts = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM free_plans").toArray()[0]?.n ?? 0;
  const usd = row?.usd ?? 0;
  const reservedUsd = accounts * freePlanSeatReserveUsd(config);
  const committedUsd = Math.max(usd, reservedUsd);
  return { usd, counted: row?.counted ?? 0, requests: row?.requests ?? 0, accounts, reservedUsd, committedUsd };
}

/**
 * ENG-984: the committed USD after admitting one more Free seat (max of the week's actual spend
 * and the seats' reserved worst-case with that seat added). A new sign-in fits while this is
 * under freePlanWeeklyUsdCap (see freePlanNoSeat).
 */
export function freePlanNextSeatUsd(week: Pick<ReturnType<typeof freePlanWeek>, "usd" | "accounts">, config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens">): number {
  return Math.max(week.usd, (week.accounts + 1) * freePlanSeatReserveUsd(config));
}

/**
 * ENG-984: the single seat predicate — whether a new Free sign-in has no seat left in the week's
 * pool (freePlanNextSeatUsd strictly above the cap; a seat that lands exactly on the cap fits).
 * Used by the sign-in early checks, /web/plans capacityFull and the Directory transaction.
 */
export function freePlanNoSeat(week: Pick<ReturnType<typeof freePlanWeek>, "usd" | "accounts">, config: Pick<FreePlanSettingsConfig, "freePlanWeeklyUsdCap" | "freePlanWeeklyRealTokens">): boolean {
  return freePlanNextSeatUsd(week, config) > config.freePlanWeeklyUsdCap;
}

/**
 * Whether the week's global cap is reached (ENG-980 pool view and alerts): at or past the cap.
 * Seat admission uses freePlanNoSeat; both refuse at the cap.
 */
export function capacityFull(spentUsd: number, config: Pick<FreePlanSettingsConfig, "freePlanWeeklyUsdCap">): boolean {
  return spentUsd >= config.freePlanWeeklyUsdCap;
}

// ─── The pool as the owner sees it (ENG-980) ───────────────────────────────

/** ENG-980: the thresholds the owner alert fires at, in order: the 80% notice, then full (100%). */
export const FREE_PLAN_POOL_ALERT_THRESHOLDS = [0.8, 1] as const;

/**
 * ENG-980: the alert-key prefix of the Free plan's weekly pool for the week containing `now`:
 * `free-pool:<weekStart>:`, the same shape as the `spend:week:<weekStart>:` thresholds.
 */
export function freePlanPoolAlertPrefix(now: number): string {
  return `free-pool:${weekStart(now)}:`;
}

/** ENG-980: the burn window the projected fill time uses: Free spend over the last 24 hours. */
export const FREE_PLAN_BURN_WINDOW_MS = 24 * 60 * 60_000;

/** ENG-980: dollars to 6 places, the same rounding SpendSummary uses. */
function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export interface FreePlanPool {
  /**
   * ENG-1148: only on GET /admin/spend's freePlanPool (spread in there): the pool's spend per UTC
   * day, oldest first, at most FREE_PLAN_DAILY_DAYS days. Not part of the Directory's view.
   */
  daily?: FreePlanDailySpend[];
  /** The Free plan switch (freePlan) is on; when off the pool is not offered or spent. */
  enabled: boolean;
  /** This week's Monday 00:00 UTC (ISO) and the next one (the reset). */
  weekStart: string;
  resetsAt: string;
  /** What every Free account together has cost this week, USD (free_plan_spend). */
  spentUsd: number;
  /** The weekly cap as the runtime setting has it (freePlanWeeklyUsdCap), USD. */
  capUsd: number;
  /** What is left of the cap, USD (never below 0). */
  remainingUsd: number;
  /** spentUsd / capUsd, unclamped (0..1 inside the cap; above 1 when the last request overshot it); 1 with cap 0. */
  shareUsed: number;
  /** At or past the cap (capacityFull): new Free requests get 402 free_capacity_full. */
  full: boolean;
  /** This week's counted tokens spent on Free. */
  countedTokens: number;
  /** This week's Free requests. */
  requests: number;
  /** Spend in the last 24 hours, USD: the burn rate, USD per day (FREE_PLAN_BURN_WINDOW_MS). */
  burn24hUsd: number;
  /** When the rest of the cap fills at that burn rate (ISO), or null when it cannot (full, burn 0, or after the Monday reset). */
  projectedFullAt: string | null;
}

/**
 * ENG-980: the Free plan's global weekly pool as GET /admin/spend and the owner alerts read it:
 * this week's spend, the cap (the runtime setting `freePlanWeeklyUsdCap`), the share used, the
 * counted tokens and requests, and the projected fill time at the last 24 hours' burn rate.
 * `projectedFullAt` is an ISO time when the remaining cap would be spent at that rate before the
 * Monday 00:00 UTC reset; null when it cannot be exhausted: already full (100%), no burn in the
 * last 24 hours, or the projection landing at or after the reset (the week resets first). A cap
 * of 0 is already full (capacityFull). Pure; the Directory supplies the SQL reads.
 */
export function freePlanPoolView(input: {
  now: number;
  weekStart: number;
  resetsAt: number;
  usd: number;
  capUsd: number;
  /** `freePlan` is on: the switch is off by default, so an off pool is shown with enabled false. */
  enabled: boolean;
  counted: number;
  requests: number;
  /** Free spend in the last 24 hours, USD (freePlanBurn24h). */
  burn24hUsd: number;
}): FreePlanPool {
  const rawSpent = Math.max(0, input.usd);
  const spent = roundUsd(rawSpent);
  const cap = Math.max(0, input.capUsd);
  const remaining = Math.max(0, cap - rawSpent);
  const full = capacityFull(rawSpent, { freePlanWeeklyUsdCap: cap });
  const burn = roundUsd(Math.max(0, input.burn24hUsd));
  const ratePerMs = burn / FREE_PLAN_BURN_WINDOW_MS;
  const projected = !full && ratePerMs > 0 ? input.now + remaining / ratePerMs : null;
  return {
    enabled: input.enabled,
    weekStart: new Date(input.weekStart).toISOString(),
    resetsAt: new Date(input.resetsAt).toISOString(),
    spentUsd: spent,
    capUsd: cap,
    remainingUsd: roundUsd(remaining),
    shareUsed: cap > 0 ? Math.round((rawSpent / cap) * 1e6) / 1e6 : 1,
    full,
    countedTokens: Math.max(0, Math.round(input.counted)),
    requests: Math.max(0, Math.round(input.requests)),
    burn24hUsd: burn,
    projectedFullAt: projected !== null && projected < input.resetsAt ? new Date(projected).toISOString() : null,
  };
}

/**
 * ENG-980: Free-plan spend in the 24 hours before `now`, USD, from the hourly buckets. Clipped
 * at the week's start: on Monday 00:xx UTC the hours before the reset are last week's spend and
 * must not inflate this week's burn (or pull the projected fill time forward).
 */
export function freePlanBurn24h(sql: FreePlanSql, now: number): number {
  const hour = Math.floor(now / HOUR_MS);
  const first = Math.max(hour - FREE_PLAN_BURN_HOURS + 1, Math.floor(weekStart(now) / HOUR_MS));
  const row = sql.exec<{ usd: number | null }>("SELECT SUM(usd) AS usd FROM free_plan_spend_hourly WHERE hour >= ? AND hour <= ?", first, hour).toArray()[0];
  return row?.usd ?? 0;
}
