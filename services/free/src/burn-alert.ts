/**
 * ENG-986: per-account hourly burn-rate alert. A runaway or leaked account is flagged before its
 * weekly cap, not when it hits it. One pass over the Directory's request log on the 10-minute
 * cron (PROBE_CRON): every non-admin account whose rolling last hour is at least
 * `minHourTokens` real tokens is read, and flagged when either rule holds:
 *
 *   week_budget  the hour is at least `minHourWeekShare` of the account's weekly budget
 *                (50% by default): half a week's allowance gone in one hour.
 *   baseline     the last hour AND the hour before it are each at least `baselineMultiple`
 *                times (3x by default) the account's own 7-day hourly median (over the hours it
 *                was using, at least BURN_BASELINE_MIN_ACTIVE_HOURS of them): a step up from
 *                its own normal pace, held two hours running.
 *
 * Real tokens are prompt_tokens + completion_tokens (cached input included), the unit dl.new's
 * plans and copy use. A normal heavy user at a steady pace trips neither; a maxed user burning
 * their week at their usual pace is the norm, and the baseline is their own.
 *
 * The alert names the account (login, GitHub id, plan), the hour's real and counted tokens,
 * provider cost and requests, the week's share, and the API key that did most of the hour when
 * a key did. One alert per account per UTC day (alerts_sent mark `burn:<githubId>:<UTC day>`);
 * no block and no pause: blocking stays Sina's call. Pure functions over Directory readings
 * (DirectoryObject.burnAccounts) and AccountObject burnInfo; app.ts sends the alert.
 */

import { dollars, percentOf, type Alert } from "./alerts.js";
import { isoDay } from "./week.js";

export const BURN_HOUR_MS = 60 * 60_000;
export const BURN_BASELINE_DAYS = 7;
/** The fewest hours with usage in the baseline window a median is trusted from. */
export const BURN_BASELINE_MIN_ACTIVE_HOURS = 6;

export interface BurnThresholds {
  /** One hour at this share of the account's weekly budget (real tokens) flags it; 0 turns the rule off. */
  minHourWeekShare: number;
  /** Two hours running at this multiple of the 7-day hourly median flag the account; 0 turns the rule off. */
  baselineMultiple: number;
  /** Real tokens the last hour must reach for either rule; below it nothing flags. */
  minHourTokens: number;
}

export const BURN_DEFAULT_THRESHOLDS: BurnThresholds = {
  minHourWeekShare: 0.5,
  baselineMultiple: 3,
  minHourTokens: 10_000_000,
};

/** One account's tokens, provider cost and requests in a window (DirectoryObject.burnAccounts). */
export interface BurnWindow {
  realTokens: number;
  countedTokens: number;
  /** Provider cost: credit used on credit providers, cash on OpenRouter. */
  costUsd: number;
  requests: number;
}

/** One candidate account as the Directory reads it at `now`. */
export interface BurnReading {
  githubId: number;
  login: string;
  /** The rolling hour [now - 1h, now). */
  hour: BurnWindow;
  /** The hour before: [now - 2h, now - 1h). */
  prior: BurnWindow;
  /** Real tokens of each of the UTC-hour buckets with usage over [now - 2h - 7d, now - 2h), oldest first. */
  baselineHours: number[];
  /** The key that did most of the hour's real tokens, when any key did. */
  topKey?: { id: string; tokens: number };
}

/** What the account's own AccountObject knows about its plan (AccountObject.burnInfo). */
export interface BurnPlan {
  /** "free", "none", or the plan tier ("lite", "starter", "plus", "max", "fast20", team tier...). */
  plan: string;
  /** Human label: "Free", "Lite", "Starter", "Plus", "Max", "Fast $60", "Plus ×2", ... */
  label: string;
  /** This week's real tokens on the plan meter (prompt + output). */
  weekRealTokens: number;
  /** The account's weekly budget in real tokens; 0 when it has none. */
  weeklyBudgetTokens: number;
  /** Where the top key came from: "dl_sk" (has a hint), "dlk" or another; undefined when unknown. */
  topKeyHint?: string | null;
}

export interface BurnAccount extends BurnReading {
  plan: BurnPlan;
}

export interface BurnFlag {
  githubId: number;
  login: string;
  plan: string;
  rule: "week_budget" | "baseline";
  hour: BurnWindow;
  priorRealTokens: number;
  weekShare: number | null;
  weeklyBudgetTokens: number;
  baselineMedian: number | null;
  baselineActiveHours: number;
  topKey?: { id: string; hint: string | null; share: number };
  line: string;
}

/** Real tokens as the alert writes them: "1.2B", "24.5M", "850K", "120". */
export function burnTokens(value: number): string {
  const whole = Math.max(0, Math.round(value));
  if (whole >= 1_000_000_000) return `${Math.round((whole / 1_000_000_000) * 100) / 100}B`;
  if (whole >= 1_000_000) return `${Math.round((whole / 1_000_000) * 10) / 10}M`;
  if (whole >= 1_000) return `${Math.round(whole / 1_000)}K`;
  return String(whole);
}

/** The median of hourly totals; 0 for an empty list. */
export function hourlyMedian(hours: readonly number[]): number {
  const values = hours.filter((value) => value > 0).sort((a, b) => a - b);
  if (values.length === 0) return 0;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** A key as the alert names it: the dl_sk hint when there is one (dl_sk_…a1b2), else its id. */
export function keyName(key: { id: string; hint: string | null }): string {
  return key.hint ? `dl_sk_…${key.hint}` : `key ${key.id}`;
}

/**
 * The accounts burning abnormally at `now`. `alreadyAlerted` is true for an account already
 * alerted on this UTC day (the caller's mark); it is not flagged again.
 */
export function burnFlags(now: number, accounts: readonly BurnAccount[], thresholds: BurnThresholds, alreadyAlerted: (githubId: number) => boolean): BurnFlag[] {
  const flags: BurnFlag[] = [];
  const shareOn = thresholds.minHourWeekShare > 0;
  const baselineOn = thresholds.baselineMultiple > 0;
  for (const account of accounts) {
    if (alreadyAlerted(account.githubId)) continue;
    const hourTokens = account.hour.realTokens;
    if (!(hourTokens > 0) || hourTokens < thresholds.minHourTokens) continue;
    const budget = account.plan.weeklyBudgetTokens;
    const weekShare = budget > 0 ? hourTokens / budget : null;
    const overBudget = shareOn && weekShare !== null && weekShare >= thresholds.minHourWeekShare - 1e-9;
    const activeHours = account.baselineHours.filter((value) => value > 0).length;
    const median = hourlyMedian(account.baselineHours);
    const baselineHit =
      baselineOn &&
      activeHours >= BURN_BASELINE_MIN_ACTIVE_HOURS &&
      median > 0 &&
      hourTokens >= thresholds.baselineMultiple * median &&
      account.prior.realTokens >= thresholds.baselineMultiple * median;
    if (!overBudget && !baselineHit) continue;
    const rule: BurnFlag["rule"] = overBudget ? "week_budget" : "baseline";
    const topKey = account.topKey && account.topKey.tokens > 0 ? { id: account.topKey.id, hint: account.plan.topKeyHint ?? null, share: Math.min(1, account.topKey.tokens / hourTokens) } : undefined;
    const parts: string[] = [
      `${burnTokens(hourTokens)} real tokens in the last hour (${burnTokens(account.hour.countedTokens)} counted, ${dollars(account.hour.costUsd)} provider cost, ${account.hour.requests} request${account.hour.requests === 1 ? "" : "s"})`,
    ];
    if (rule === "week_budget" && weekShare !== null) parts.push(`${percentOf(weekShare)} of its ${burnTokens(budget)} weekly budget in one hour`);
    if (rule === "baseline") parts.push(`${burnTokens(account.prior.realTokens)} the hour before, against its 7-day hourly median of ${burnTokens(median)} (${Math.round((Math.min(hourTokens, account.prior.realTokens) / median) * 10) / 10}x or more for two hours running)`);
    if (rule === "week_budget" && weekShare !== null && account.plan.weekRealTokens > 0) parts.push(`${burnTokens(account.plan.weekRealTokens)} used this week (${percentOf(Math.min(0.99, account.plan.weekRealTokens / budget))} of it)`);
    if (rule === "baseline" && weekShare !== null) parts.push(`${percentOf(weekShare)} of its ${burnTokens(budget)} weekly budget in that hour (${burnTokens(account.plan.weekRealTokens)} used this week)`);
    if (topKey) parts.push(`${keyName(topKey)} did ${percentOf(topKey.share)} of the hour`);
    const line = `${account.login} (${account.githubId}, ${account.plan.label}): ${parts.join("; ")}`;
    flags.push({
      githubId: account.githubId,
      login: account.login,
      plan: account.plan.label,
      rule,
      hour: account.hour,
      priorRealTokens: account.prior.realTokens,
      weekShare,
      weeklyBudgetTokens: budget,
      baselineMedian: baselineOn ? median : null,
      baselineActiveHours: activeHours,
      ...(topKey ? { topKey } : {}),
      line,
    });
  }
  return flags;
}

/** The email and Slack text for the accounts flagged today. */
export function burnAlert(flags: readonly BurnFlag[]): Alert {
  const first = flags[0]!;
  const names = flags.length === 1 ? `@${first.login}` : `@${first.login} +${flags.length - 1} more`;
  return {
    subject: `dl free tier: burn alert: ${names} burned abnormally fast in one hour`,
    text: [
      "dl free tier: burn-rate alert (ENG-986). No account was blocked or paused: blocking stays a manual call.",
      "",
      ...flags.map((flag) => `- ${flag.line}`),
    ].join("\n"),
    footer: "Sent at most once per account per UTC day. Settings: burnAlert, burnAlertMinHourWeekShare, burnAlertBaselineMultiple, burnAlertMinHourTokens. Counts and dollars only.",
  };
}

/** The UTC day string used in the Directory's de-duplication mark. */
export function burnDay(now: number): string {
  return isoDay(now);
}

/** The Directory's alerts_sent key for an account alerted at `now` (one per UTC day). */
export function burnMarkKey(githubId: number, now: number): string {
  return `burn:${githubId}:${burnDay(now)}`;
}
