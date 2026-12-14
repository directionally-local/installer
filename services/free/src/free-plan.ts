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

import { approxTokens, countedLimit, PLAN_MIX_LABEL, WEEKS_PER_MONTH, type PlanSettingsConfig } from "./plans.js";
import { DEEPSEEK_MODEL } from "./models.js";
import { PLANS } from "./plan-prices.js";
import { weekEnd, weekStart } from "./week.js";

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
  /** The most referral rewards one referrer gets (default 10). */
  referralRewardMax: number;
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
  referralRewardMax: 10,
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
};

/** The share of the week's cap that sends the 80% notice and email. */
export const FREE_PLAN_WARN_SHARE = 0.8;
export const FREE_PLAN_URL = "https://dl.new";
/** The one-click upgrade to Plus the Free limit refusal points at. */
export const FREE_PLAN_UPGRADE_URL = "https://dl.new/upgrade?plan=plus";
/** dl.new's plan page, where the cap-hit line points for the Starter upgrade. */
export const FREE_PLAN_PRICING_URL = "https://dl.new/pricing";
const CACHING = `(${PLAN_MIX_LABEL})`;
/** Below this cache share, the cap-hit line explains in plain words why the week went fast (ENG-490). */
export const FREE_PLAN_LOW_CACHE_SHARE = 0.8;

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
 * The invite line: "invite a friend: <link>. you both get 100M tokens." With `days`, the reward's
 * expiry is named too: "… you both get 100M tokens, valid for 30 days." (ENG-479's CLI and /usage
 * lines say it; the Free limit message keeps the shorter form.)
 */
export function referralInviteLine(link: string, realTokens: number, days?: number): string {
  return `invite a friend: ${link}. you both get ${exact(realTokens)} tokens${days === undefined ? "" : `, valid for ${days} days`}.`;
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

// ─── Copy ────────────────────────────────────────────────────────────────────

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

/** The refusal JSON's upgrade line: "Plus $20/mo, ~150M/week (95.5% caching applied)". */
export function plusLine(config: Pick<PlanSettingsConfig, "planTokens.plus.deepseek">): string {
  return `Plus $${PLANS.plus.priceUsd}/mo, ${approxTokens(config["planTokens.plus.deepseek"])}/week ${CACHING}`;
}

/** The plan page's one no-card option: "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub." */
export function freePlanLine(config: Pick<FreePlanSettingsConfig, "freePlanWeeklyRealTokens">): string {
  return `Start free (no card) — ${exact(config.freePlanWeeklyRealTokens)} tokens/week ${CACHING}. Sign in with GitHub.`;
}

/** "Free plan: 81% of this week used (~8.1M of 10M at 95.5% caching), ~1.9M left until Mon 00:00 UTC. Upgrade at https://dl.new: Starter ..." */
export function freePlanWarning(input: { counted: number; limit: number; realLimit: number; config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek"> }): string {
  const share = Math.min(99, Math.max(80, Math.floor((input.counted / Math.max(1, input.limit)) * 100)));
  const used = freePlanRealUsed(input.counted, input.limit, input.realLimit);
  return `Free plan: ${share}% of this week used (${approxTokens(used)} of ${exact(input.realLimit)} at 95.5% caching), ${approxTokens(Math.max(0, input.realLimit - used))} left until Mon 00:00 UTC. ${upgradeLine(input.config)}`;
}

/**
 * 402 free_plan_limit (ENG-490): the user's own week as they actually ran it, never the plan-mix
 * re-expression ("10M of 10M") that read wrong next to /cost. The line names their real tokens and,
 * when their cache share is below ~80%, their own cache % with a plain reason the week went fast.
 * With `realUsed` unknown (an old caller), it keeps the plan-mix line. The referral invite line is
 * appended when the reward is on and this person has a link (ENG-99).
 */
export function freePlanLimitMessage(input: {
  counted: number;
  limit: number;
  realLimit: number;
  /** The user's own real tokens processed this week (prompt with cached, plus output). */
  realUsed?: number;
  /** The user's own cache share this week (0..1); below FREE_PLAN_LOW_CACHE_SHARE it explains why. */
  cachedShare?: number | null;
  config: Pick<PlanSettingsConfig, "planTokens.plus.deepseek" | "planTokens.starter.deepseek">;
  referralLine?: string;
}): string {
  if (input.realUsed === undefined) {
    // Backward compatible: a caller with no meter row keeps the plan-mix line.
    const used = freePlanRealUsed(input.counted, input.limit, input.realLimit);
    const plusOffer = `Plus is $${PLANS.plus.priceUsd}/mo and takes you to ${approxTokens(input.config["planTokens.plus.deepseek"])}/week: ${FREE_PLAN_UPGRADE_URL}`;
    const base = `You've used ${exact(used)} of your ${exact(input.realLimit)} Free tokens this week ${CACHING}. They reset Mon 00:00 UTC. ${plusOffer}`;
    return input.referralLine ? `${base} ${input.referralLine}` : base;
  }
  const share = typeof input.cachedShare === "number" && Number.isFinite(input.cachedShare) ? input.cachedShare : undefined;
  const low = share !== undefined && share < FREE_PLAN_LOW_CACHE_SHARE;
  const cached = share === undefined ? "" : `, ${cacheShareText(share)} cached${low ? " (most sessions are ~96%, so tokens go faster)" : ""}`;
  const starter = `Starter $${PLANS.starter.priceUsd} gives ${realTokensText(input.config["planTokens.starter.deepseek"])} real tokens/week at the same 95.5% caching: ${FREE_PLAN_PRICING_URL}`;
  const base = `You've used your Free week: ${realTokensText(input.realUsed)} real tokens${cached}. Your week resets Mon 00:00 UTC. ${starter}`;
  return input.referralLine ? `${base} ${input.referralLine}` : base;
}

/** 402 free_capacity_full: the global weekly cap is reached. */
export function freeCapacityFullMessage(config: Pick<PlanSettingsConfig, "planTokens.starter.deepseek">): string {
  return `Free capacity is full this week. It opens again Mon 00:00 UTC. Starter is $${PLANS.starter.priceUsd}/mo: ${upgradeLine(config)}`;
}

/** Any other model on Free: "Kimi K3.1 isn't on the Free plan. Now using DeepSeek V4.1 Flash." */
export function notOnFreeNotice(name: string): string {
  return `${name} isn't on the Free plan. Now using DeepSeek V4.1 Flash.`;
}

export const FREE_PLAN_NOT_ELIGIBLE_MESSAGE = "Free needs a GitHub account older than 90 days. Pick a plan at dl.new to start.";
export const FREE_PLAN_EMAIL_USED_MESSAGE = "This email already has a dl.new account. Sign in with it, or pick a plan at dl.new.";

/** Why a Free plan sign-up was refused: below the bar or too young ("not_eligible"), the email taken ("used"). */
export type FreePlanRefusal = "not_eligible" | "used";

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
    model: "DeepSeek V4.1 Flash",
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
  const percent = limit > 0 ? Math.min(100, Math.floor((input.counted / limit) * 100)) : 100;
  return {
    plan: "free",
    name: "Free",
    model: "DeepSeek V4.1 Flash",
    state,
    tokensPerWeek: realLimit,
    usedAtMix: used,
    leftAtMix: Math.max(0, realLimit - used),
    /** The user's own real tokens processed this week (prompt with cached, plus output): what /usage shows. */
    realUsed: own.realUsed,
    /** The user's own cache share (0..1), or null when nothing was prompted: why a low-cache week runs out early. */
    cachingShare: own.cachedShare,
    countedLimit: limit,
    countedUsed: input.counted,
    percent,
    label: CACHING,
    weekStart: new Date(weekStart(input.now)).toISOString(),
    resetsAt: new Date(weekEnd(input.now)).toISOString(),
    line:
      state === "off"
        ? `The Free plan is paused. Pick a plan at ${FREE_PLAN_URL} to keep going.`
        : state === "used_up"
          ? freePlanLimitMessage({ counted: input.counted, limit, realLimit, realUsed: own.realUsed, cachedShare: own.cachedShare, config })
          : `Free plan: ${approxTokens(used)} of ${exact(realLimit)} tokens this week ${CACHING}. Resets Mon 00:00 UTC.${state === "warning" ? ` ${upgradeLine(config)}` : ""}`,
    upgrade: { url: FREE_PLAN_URL, line: starterLine(config) },
  };
}

/** free_80 / free_100 email values (user-emails.ts): {share} {used} {tokens} {left} {upgrade}. */
export function freePlanEmailValues(input: { counted: number; config: FreePlanSettingsConfig & PlanSettingsConfig & { cachedTokenWeight: number } }): Record<"share" | "used" | "tokens" | "left" | "upgrade", string> {
  const limit = freePlanCountedLimit(input.config);
  const realLimit = input.config.freePlanWeeklyRealTokens;
  const used = freePlanRealUsed(input.counted, limit, realLimit);
  return {
    share: String(Math.min(100, Math.max(80, Math.floor((input.counted / Math.max(1, limit)) * 100)))),
    used: approxTokens(used),
    tokens: exact(realLimit),
    left: approxTokens(Math.max(0, realLimit - used)),
    upgrade: starterLine(input.config),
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
];

export function insertFreePlan(sql: FreePlanSql, input: { account: number; githubId: number; emailNorm: string; now: number }): void {
  sql.exec("INSERT OR IGNORE INTO free_plans (account, github_id, email_norm, started_at) VALUES (?, ?, ?, ?)", input.account, input.githubId, input.emailNorm, input.now);
}

/** One Free request's cost, for the global weekly cap. */
export function noteFreePlanSpend(sql: FreePlanSql, input: { at: number; usd: number; counted: number }): void {
  sql.exec(
    `INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, ?, 1)
     ON CONFLICT (week_start) DO UPDATE SET usd = usd + excluded.usd, counted = counted + excluded.counted, requests = requests + 1`,
    weekStart(input.at),
    Math.max(0, input.usd),
    Math.max(0, Math.round(input.counted)),
  );
}

export function freePlanWeek(sql: FreePlanSql, now: number): { usd: number; counted: number; requests: number; accounts: number } {
  const row = sql.exec<{ usd: number; counted: number; requests: number }>("SELECT usd, counted, requests FROM free_plan_spend WHERE week_start = ?", weekStart(now)).toArray()[0];
  const accounts = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM free_plans").toArray()[0]?.n ?? 0;
  return { usd: row?.usd ?? 0, counted: row?.counted ?? 0, requests: row?.requests ?? 0, accounts };
}

/** Whether the week's global cap is reached. */
export function capacityFull(spentUsd: number, config: Pick<FreePlanSettingsConfig, "freePlanWeeklyUsdCap">): boolean {
  return spentUsd >= config.freePlanWeeklyUsdCap;
}
