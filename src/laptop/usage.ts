import { readFile } from "node:fs/promises";
import { palette } from "../ui.js";
import { readDlKey, type DlKey } from "./dl-key.js";
import { autopilotConfigFile, formatLocalTime, formatTokens, formatUsd, FREE_TIER_PROVIDER } from "./free-tier.js";

/**
 * `dl usage`: this week at dl.new, in the person's own terminal: their plan, each model's tokens
 * used and left, the GPT-6 bonus, top-ups and when the week resets. It reads the service
 * (GET /v1/me and GET /v1/usage, the same data the dashboard shows) and never computes a quota
 * of its own, so the numbers always match https://dl.new/account.
 *
 * Whose week: dl's own sign-in (a dl key from `dl login`) when there is one, else Autopilot's
 * free tier sign-in (~/.config/autopilot/config.json), the same account `dl` and `dl claude` use.
 * The key is only sent to the service; it is never printed.
 *
 * Real tokens are what people see ("19.6M of 300M"); the service enforces counted tokens
 * (cached input at 2%), and the two convert at the plan mix ("95.5% caching applied"). A paid
 * plan's rows come from /v1/usage (its per-model bars); a Free account's from /v1/me's pools.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface UsageDeps {
  env?: Env;
  /** dl's own sign-in (dl-key.ts); read from dl's config unless replaced. */
  dlKey?: () => Promise<DlKey | undefined>;
  fetch?: Fetch;
  timeoutMs?: number;
  now?: number;
  /** Whether stdout is a terminal (colour); the real stdout unless replaced. */
  terminal?: boolean;
}

/** One model's week: real tokens at the plan mix, as the service reports them. */
export interface UsageModel {
  name: string;
  used: number;
  /** The weekly limit; null when the service sends none (a model outside the plan). */
  limit: number | null;
  left: number | null;
}

export interface UsageView {
  login: string;
  /** "Free", "dl Pro", "Starter", "Plus" or "Max". */
  plan: string;
  models: UsageModel[];
  /** The GPT-6 launch bonus: what is left of this week's dollars and the weekly figure. */
  bonus?: { leftUsd: number; weeklyUsd: number };
  topupTokensLeft?: number;
  topupUsdLeft?: number;
  /** When the week's allowance comes back (ISO time). */
  resetsAt?: string;
}

export const USAGE_USAGE = `  Usage: dl usage [--json]

  dl usage        this week's tokens used and left for each model, your plan, the GPT-6 bonus
                  and when the week resets (the same numbers as https://dl.new/account)
  dl usage --json the same as JSON

  Not signed in? Run dl login.
`;

const REQUEST_TIMEOUT_MS = 5_000;
/** The label column of `dl usage`'s lines: model names and "GPT-6 bonus" line their numbers up. */
const LABEL_WIDTH = 12;

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** A pool's customer-facing name; anything unknown is shown as the service names it. */
function poolLabel(pool: string): string {
  switch (pool) {
    case "deepseek":
      return "DeepSeek";
    case "kimi":
      return "Kimi";
    case "luna":
      return "GPT-6 Luna";
    case "sol":
      return "GPT-6 Sol";
    case "astra":
      return "Astra";
    default:
      return pool;
  }
}

/** The service's origin from a saved base URL: no trailing slash, no /v1. */
function origin(raw: string): string {
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** The saved credential: dl's own key, else Autopilot's free tier sign-in. */
async function credentials(deps: UsageDeps, env: Env, now: number): Promise<{ origin: string; token: string } | undefined> {
  const key = await (deps.dlKey ?? (() => readDlKey(env)))();
  if (key?.key) return { origin: origin(key.baseUrl), token: key.key };
  // Autopilot's saved sign-in (or the pre-rename kimiflare config): its token, when not expired.
  try {
    const saved = JSON.parse(await readFile(autopilotConfigFile(env), "utf8")) as { providers?: Record<string, { apiKey?: unknown; expiresAt?: unknown; baseUrl?: unknown }> };
    const dl = saved.providers?.[FREE_TIER_PROVIDER];
    const token = typeof dl?.apiKey === "string" ? dl.apiKey.trim() : "";
    const expiresAt = typeof dl?.expiresAt === "number" ? dl.expiresAt : undefined;
    if (!token || (expiresAt !== undefined && expiresAt <= now)) return undefined;
    const base = str(dl?.baseUrl) ?? "https://free.directionallylocal.com";
    return { origin: origin(base), token };
  } catch {
    return undefined;
  }
}

/**
 * `dl usage [--json]`. Exit codes: 0 shown, 1 not signed in / the key was refused / the service
 * couldn't be read, 2 a bad argument.
 */
export async function usageCommand(args: string[], io: { out: (text: string) => void; err: (text: string) => void }, deps: UsageDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  if (args.includes("--help") || args.includes("-h")) {
    io.out(USAGE_USAGE);
    return 0;
  }
  if (args.some((arg) => arg !== "--json")) {
    io.err(USAGE_USAGE);
    return 2;
  }
  const json = args.includes("--json");
  const now = deps.now ?? Date.now();
  const found = await credentials(deps, env, now);
  if (!found) {
    io.err("  Not signed in. Run `dl login` to sign in to dl.new.\n");
    return 1;
  }
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const get = (path: string) =>
    call(`${found.origin}${path}`, {
      headers: { accept: "application/json", authorization: `Bearer ${found.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  // /v1/usage is optional: an older service doesn't send it, and /v1/me alone still answers.
  const [meAnswer, usageAnswer] = await Promise.all([get("/v1/me?week=1").then((response) => ({ response }), (error: unknown) => ({ error })), get("/v1/usage").then((response) => ({ response }), () => undefined)]);
  if ("error" in meAnswer) {
    io.err("  Could not reach dl.new to read your usage. Check your connection and try again.\n");
    return 1;
  }
  const meResponse = meAnswer.response;
  if (meResponse.status === 401 || meResponse.status === 403) {
    io.err("  Your dl key was not accepted (expired or revoked). Run `dl login` to sign in again.\n");
    return 1;
  }
  if (!meResponse.ok) {
    io.err(`  Could not read your usage from dl.new (HTTP ${meResponse.status}).\n`);
    return 1;
  }
  const me = rec(await meResponse.json().catch(() => undefined));
  const usage = usageAnswer && usageAnswer.response.ok ? rec(await usageAnswer.response.json().catch(() => undefined)) : {};
  const view = usageView(me, usage);
  const color = palette(!env.NO_COLOR && env.TERM !== "dumb" && (deps.terminal ?? process.stdout.isTTY === true));
  io.out(json ? `${JSON.stringify(view, null, 2)}\n` : usageText(view, { now, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, color }));
  return 0;
}

/** The view from the service's two answers; every field optional, nothing thrown. */
export function usageView(me: Rec, usage: Rec): UsageView {
  const login = str(me.login) ?? "your account";
  const tier = str(usage.plan);
  const plan = tier === "starter" ? "Starter" : tier === "plus" ? "Plus" : tier === "max" ? "Max" : str(me.plan) === "pro" ? "dl Pro" : "Free";
  // A paid plan's bars (real tokens at the plan mix); then a Free account's pools; then the
  // older service's single `week` figure. The first that yields any row wins.
  const rows: UsageModel[] = [];
  for (const entry of Array.isArray(usage.models) ? usage.models : []) {
    const model = rec(entry);
    const limit = num(model.realLimit);
    if (limit === undefined || limit <= 0) continue;
    const used = num(model.usedAtPlanMix) ?? 0;
    rows.push({ name: str(model.name) ?? str(model.model) ?? "model", used: Math.min(used, limit), limit, left: Math.max(0, limit - used) });
  }
  if (rows.length === 0) {
    for (const [pool, entry] of Object.entries(rec(me.pools))) {
      const view = rec(entry);
      const limit = num(view.realTokensPerWeek);
      if (limit === undefined || limit <= 0) continue;
      const used = num(view.realUsedThisWeek) ?? 0;
      rows.push({ name: poolLabel(pool), used: Math.min(used, limit), limit, left: Math.max(0, limit - used) });
    }
  }
  if (rows.length === 0) {
    const week = rec(me.week);
    const limit = num(week.tokensPerWeek);
    const used = num(week.usedAtMix);
    if (limit !== undefined && limit > 0 && used !== undefined) rows.push({ name: "DeepSeek", used: Math.min(used, limit), limit, left: Math.max(0, limit - used) });
  }
  const bonusBody = rec(usage.bonus);
  const weeklyUsd = num(bonusBody.weeklyUsd);
  const bonusLeft = num(bonusBody.leftUsd);
  const bonus = bonusBody.enabled === true && bonusBody.granted === true && weeklyUsd !== undefined && weeklyUsd > 0 && bonusLeft !== undefined ? { leftUsd: bonusLeft, weeklyUsd } : undefined;
  const topupTokensLeft = num(me.topupTokensLeft);
  const topupUsdLeft = num(me.topupUsdLeft);
  const resetsAt = resetsAtOf(usage, me);
  return {
    login,
    plan,
    models: rows,
    ...(bonus ? { bonus } : {}),
    ...(topupTokensLeft !== undefined && topupTokensLeft > 0 ? { topupTokensLeft } : {}),
    ...(topupUsdLeft !== undefined && topupUsdLeft > 0 ? { topupUsdLeft } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** The week's end: /v1/usage's, else any pool's, else /v1/me `week`'s; only a parseable time. */
function resetsAtOf(usage: Rec, me: Rec): string | undefined {
  const candidates = [usage.resetsAt, ...Object.values(rec(me.pools)).map((pool) => rec(pool).resetsAt), rec(me.week).resetsAt];
  for (const value of candidates) {
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
  }
  return undefined;
}

/**
 * What `dl usage` prints:
 *
 *   @sina · Plus
 *
 *   DeepSeek  19.6M of 300M used · 280.4M left this week
 *   Kimi      300k of 1.5M used · 1.2M left this week
 *   GPT-6 bonus  $7.60 of $10 left this week
 *
 *   resets Mon 09:00 (your time)
 *   Real tokens at the plan mix (95.5% caching applied) · https://dl.new/account
 */
export function usageText(view: UsageView, options: { now?: number; timeZone?: string; color?: ReturnType<typeof palette> } = {}): string {
  const color = options.color;
  const lines = [`  ${color ? color.bold(`@${view.login} · ${view.plan}`) : `@${view.login} · ${view.plan}`}`, ""];
  // One label column, wide enough for "GPT-6 bonus"; a longer model name ("DeepSeek V4.1 Flash")
  // runs on with a single space rather than pushing its numbers out of line.
  const label = (name: string) => (name.length < LABEL_WIDTH ? name.padEnd(LABEL_WIDTH) : `${name} `);
  for (const model of view.models) {
    if (model.limit === null || model.left === null) lines.push(`  ${label(model.name)}${formatTokens(model.used)} used this week`);
    else if (model.left === 0) lines.push(`  ${label(model.name)}${formatTokens(model.used)} of ${formatTokens(model.limit)} used · used up`);
    else lines.push(`  ${label(model.name)}${formatTokens(model.used)} of ${formatTokens(model.limit)} used · ${formatTokens(model.left)} left this week`);
  }
  if (view.bonus) lines.push(`  ${label("GPT-6 bonus")}${formatUsd(view.bonus.leftUsd)} of ${formatUsd(view.bonus.weeklyUsd)} left this week`);
  if (view.topupTokensLeft !== undefined) lines.push(`  ${label("Top-up")}${formatTokens(view.topupTokensLeft)} tokens left`);
  if (view.topupUsdLeft !== undefined) lines.push(`  ${label("Top-up")}${formatUsd(view.topupUsdLeft)} credit left`);
  if (view.resetsAt) {
    lines.push("", `  resets ${formatLocalTime(Date.parse(view.resetsAt), { now: options.now, timeZone: options.timeZone })} (your time)`);
  }
  const footer = "  Real tokens at the plan mix (95.5% caching applied) · https://dl.new/account";
  lines.push(color ? color.dim(footer) : footer);
  return `${lines.join("\n")}\n`;
}
