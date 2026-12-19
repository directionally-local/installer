import { readFile } from "node:fs/promises";
import { palette } from "../ui.js";
import { readDlKey, type DlKey } from "./dl-key.js";
import { autopilotConfigFile, formatLocalTime, formatTokens, formatUsd, FREE_TIER_PROVIDER, serviceOrigin } from "./free-tier.js";

/**
 * `dl usage`: this week at dl.new, in the person's own terminal: their plan, each model's tokens
 * used and left, the GPT-6 bonus, top-ups and when the week resets.
 *
 * The two service answers it renders, as they send them:
 *  - `GET /v1/usage`: a paid plan's per-model bars (`realLimit`, `usedAtPlanMix`), the GPT-6 bonus
 *    and the reset time. A Free account's rows there carry no bar, so they are not shown.
 *  - `GET /v1/me?week=1`: the Free plan's week (`week`: tokens, used, left), the shared free pool's
 *    state (`queue`, and the zeroed `allowance.remaining`) and top-ups.
 *
 * Nothing is computed here: no `Math.min`, no `limit - used`, no `used ?? 0`. What the service
 * sends is printed as it sends it, and a number it does not send is shown as "unknown". That is
 * the point of the command: the figures match https://dl.new/account because they are its figures.
 *
 * Whose week: dl's own sign-in (a dl key from `dl login`) when there is one, else Autopilot's
 * free tier sign-in (~/.config/autopilot/config.json), the same account `dl` and `dl claude` use.
 * The key is only sent to the service; it is never printed.
 *
 * Real tokens are what people see ("19.6M of 300M"); the service enforces counted tokens (cached
 * input at 2%), and the two convert at the plan mix ("95.5% caching applied").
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

/**
 * One model's week, exactly as the service reports it (real tokens at the plan mix). A null is a
 * number the service did not send: it is shown as unknown, never guessed.
 */
export interface UsageModel {
  name: string;
  used: number | null;
  limit: number | null;
  /** Left this week, only where the service states it (`/v1/me` `week.leftAtMix`); never derived. */
  left: number | null;
}

/** The shared Free pool being full: their own week is untouched but no request is served. */
export interface UsageCapacityFull {
  /** When it opens again (ISO time). */
  reopensAt?: string;
  /** Their place in the line, when the service gives one (1 is next). */
  position?: number;
  /** How many people are waiting. */
  waiting?: number;
  /** Their own week's allowance, as the service states it. */
  left?: number;
  limit?: number;
}

/** One bonus as /v1/me sends it (ENG-121, ENG-719): real tokens left, never counted units. */
export interface UsageBonus {
  kind?: string;
  label: string;
  realTokensLeft: number;
  expiresAt: string;
  model?: string | null;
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
  /** ENG-719: each bonus in real tokens (grants, packs, claims, referrals), in the service's order. */
  bonuses?: UsageBonus[];
  /** When the week's allowance comes back (ISO time). */
  resetsAt?: string;
  /** Present only while the shared Free pool is full. */
  capacityFull?: UsageCapacityFull;
  /** ENG-514: the service's line for the DeepSeek test state (no cap / guard hit), shown where the DeepSeek row would be. */
  notice?: string;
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

/** A plan as people see it, from the service's own name for it ("none" is the Free plan). */
function planLabel(value: unknown): string | undefined {
  switch (value) {
    case "none":
    case "free":
      return "Free";
    case "starter":
      return "Starter";
    case "plus":
      return "Plus";
    case "max":
      return "Max";
    case "pro":
      return "dl Pro";
    default:
      return undefined;
  }
}

/** The service's origin from a saved base URL: no trailing slash, no /v1. */
function origin(raw: string): string {
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** The saved credential: dl's own key, else Autopilot's free tier sign-in. Shared with `dl invite`. */
export async function credentials(deps: UsageDeps, env: Env, now: number): Promise<{ origin: string; token: string } | undefined> {
  const key = await (deps.dlKey ?? (() => readDlKey(env)))();
  if (key?.key) return { origin: origin(key.baseUrl), token: key.key };
  // Autopilot's saved sign-in (or the pre-rename kimiflare config): its token, when not expired.
  // The origin is chosen exactly as free-tier.ts chooses it (`AUTOPILOT_DL_FREE_URL` first), so
  // `dl usage` can never read a different service than `dl status` and `dl` itself connect to.
  try {
    const saved = JSON.parse(await readFile(autopilotConfigFile(env), "utf8")) as { providers?: Record<string, { apiKey?: unknown; expiresAt?: unknown; baseUrl?: unknown }> };
    const dl = saved.providers?.[FREE_TIER_PROVIDER];
    const token = typeof dl?.apiKey === "string" ? dl.apiKey.trim() : "";
    const expiresAt = typeof dl?.expiresAt === "number" ? dl.expiresAt : undefined;
    if (!token || (expiresAt !== undefined && expiresAt <= now)) return undefined;
    const base = serviceOrigin(env, dl?.baseUrl);
    return base ? { origin: base, token } : undefined;
  } catch {
    return undefined;
  }
}

/** `{error: {code}}` from a refusal body, when there is one. */
const errorCode = (body: unknown): string | undefined => str(rec(rec(body).error).code);

/**
 * `dl usage [--json]`. Exit codes: 0 shown, 1 not signed in / the key was refused / the account
 * has no dl.new access / the service couldn't be read, 2 a bad argument.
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
  if (meResponse.status === 401) {
    io.err("  Your dl key was not accepted (expired or revoked). Run `dl login` to sign in again.\n");
    return 1;
  }
  let me: Rec = {};
  let refused: { status: number; code?: string } | undefined;
  if (meResponse.ok) {
    me = rec(await meResponse.json().catch(() => undefined));
  } else {
    refused = { status: meResponse.status, code: errorCode(await meResponse.json().catch(() => undefined)) };
  }
  const usage = usageAnswer && usageAnswer.response.ok ? rec(await usageAnswer.response.json().catch(() => undefined)) : {};
  const view = usageView(me, usage);
  if (refused) {
    // A paid account can have no Free-tier row (403 not_invited) and still have /v1/usage: when
    // the service did send figures, show them rather than the refusal.
    if (view.models.length === 0 && view.bonus === undefined) {
      if (refused.code === "not_invited") {
        io.err("  This account isn't on the free tier, so dl.new has no usage to show. Pick a plan at https://dl.new/pricing.\n");
      } else {
        io.err(`  Could not read your usage from dl.new (HTTP ${refused.status}${refused.code ? ` ${refused.code}` : ""}).\n`);
      }
      return 1;
    }
  }
  const color = palette(!env.NO_COLOR && env.TERM !== "dumb" && (deps.terminal ?? process.stdout.isTTY === true));
  io.out(json ? `${JSON.stringify(view, null, 2)}\n` : usageText(view, { now, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, color }));
  return 0;
}

/** The view from the service's two answers; every field optional, nothing thrown, nothing derived. */
export function usageView(me: Rec, usage: Rec): UsageView {
  const login = str(me.login) ?? "your account";
  const tier = str(usage.plan) ?? str(me.plan);
  const plan = planLabel(usage.plan) ?? planLabel(me.plan) ?? "your account";
  const freePlan = tier === "none" || tier === "free";
  const week = rec(me.week);
  const weekLimit = num(week.tokensPerWeek);
  const weekUsed = num(week.usedAtMix);
  const weekLeft = num(week.leftAtMix);

  // A paid plan's bars, as /v1/usage sends them. A Free account's rows there carry no limit and no
  // bar (its allowance is /v1/me's), so rows with neither number are left out.
  const rows: UsageModel[] = [];
  for (const entry of Array.isArray(usage.models) ? usage.models : []) {
    const model = rec(entry);
    const limit = num(model.realLimit);
    const used = num(model.usedAtPlanMix);
    if (limit === undefined && used === undefined) continue;
    rows.push({ name: str(model.name) ?? str(model.model) ?? "model", used: used ?? null, limit: limit ?? null, left: null });
  }
  // The Free plan's own week, from /v1/me: the service's used, limit and left, as they are.
  if (rows.length === 0 && (weekLimit !== undefined || weekUsed !== undefined || weekLeft !== undefined)) {
    rows.push({ name: "DeepSeek", used: weekUsed ?? null, limit: weekLimit ?? null, left: weekLeft ?? null });
  }
  // An older service that sends neither: its token pools (on the old free tier, Luna's was the week).
  if (rows.length === 0) {
    for (const [pool, entry] of Object.entries(rec(me.pools))) {
      const view = rec(entry);
      const limit = num(view.realTokensPerWeek);
      const used = num(view.realUsedThisWeek);
      if (limit === undefined && used === undefined) continue;
      rows.push({ name: poolLabel(pool), used: used ?? null, limit: limit ?? null, left: null });
    }
  }

  const bonusBody = rec(usage.bonus);
  const weeklyUsd = num(bonusBody.weeklyUsd);
  const bonusLeft = num(bonusBody.leftUsd);
  const bonus = bonusBody.enabled === true && bonusBody.granted === true && weeklyUsd !== undefined && weeklyUsd > 0 && bonusLeft !== undefined ? { leftUsd: bonusLeft, weeklyUsd } : undefined;
  const topupTokensLeft = num(me.topupTokensLeft);
  const topupUsdLeft = num(me.topupUsdLeft);
  // ENG-719: only when the service sends a bonuses array (an old service sends none, and its
  // counted topupTokensLeft line stays as it was). Each row is validated; bad rows are dropped.
  const bonuses = Array.isArray(me.bonuses)
    ? me.bonuses.flatMap((entry) => {
        const row = rec(entry);
        const label = str(row.label);
        const realTokensLeft = num(row.realTokensLeft);
        const expiresAt = typeof row.expiresAt === "string" && Number.isFinite(Date.parse(row.expiresAt)) ? row.expiresAt : undefined;
        if (label === undefined || realTokensLeft === undefined || expiresAt === undefined) return [];
        const kind = str(row.kind);
        const model = typeof row.model === "string" ? row.model : row.model === null ? null : undefined;
        return [{ ...(kind ? { kind } : {}), label, realTokensLeft, expiresAt, ...(model !== undefined ? { model } : {}) }];
      })
    : undefined;
  const resetsAt = resetsAtOf(usage, me);
  const notice = str(rec(usage.deepseekCapState).notice);

  // The shared Free pool is full: the service says so with a queue place, or by reporting nothing
  // left in any of the shared pools while their own week still has room. A pool used up on its
  // own (one they were smashing) is not that: every pool must be empty for this to be the shared cap.
  const queue = rec(me.queue);
  const queued = me.queue !== null && typeof me.queue === "object";
  const remaining = Object.values(rec(me.pools))
    .map((pool) => num(rec(pool).remaining))
    .filter((value): value is number => value !== undefined);
  const sharedEmpty = remaining.length > 0 && remaining.every((value) => value === 0) && weekLeft !== undefined && weekLeft > 0;
  const position = num(queue.position);
  const waiting = num(queue.waiting);
  const capacityFull: UsageCapacityFull | undefined = freePlan && (queued || sharedEmpty)
    ? {
        ...(resetsAt ? { reopensAt: resetsAt } : {}),
        ...(position !== undefined && position > 0 ? { position } : {}),
        ...(waiting !== undefined && waiting > 0 ? { waiting } : {}),
        ...(weekLeft !== undefined && weekLeft > 0 ? { left: weekLeft } : {}),
        ...(weekLimit !== undefined && weekLimit > 0 ? { limit: weekLimit } : {}),
      }
    : undefined;

  return {
    login,
    plan,
    models: rows,
    ...(bonus ? { bonus } : {}),
    ...(bonuses === undefined && topupTokensLeft !== undefined && topupTokensLeft > 0 ? { topupTokensLeft } : {}),
    ...(topupUsdLeft !== undefined && topupUsdLeft > 0 ? { topupUsdLeft } : {}),
    ...(bonuses !== undefined ? { bonuses } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(capacityFull ? { capacityFull } : {}),
    ...(notice ? { notice } : {}),
  };
}

/** Real tokens for a bonus: 1B, 1.5B, 500M, 250M, 12.3k, 500. Never counted units. */
function formatRealTokens(n: number): string {
  if (n >= 1_000_000_000) {
    const tenths = Math.floor(n / 100_000_000);
    return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}B`;
  }
  return formatTokens(n);
}

/** A bonus's expiry as "14 Mar" (UTC). */
function formatBonusDate(expiresAt: string): string {
  return new Date(expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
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
 *   DeepSeek  295M of 300M used
 *   Kimi      300k of 1.5M used
 *   GPT-6 bonus  $7.60 of $10 left this week
 *
 *   resets Mon 09:00 (your time)
 *   Real tokens at the plan mix (95.5% caching applied) · https://dl.new/account
 *
 * A Free week, while the shared pool is full:
 *
 *   @sina · Free
 *
 *   DeepSeek  3.2M of 10M used
 *   Free capacity is full this week. It opens again Mon 08:00 (your time).
 *   You're #3 in line (1,204 waiting). Your own allowance is untouched: 6.8M of 10M left this week.
 */
export function usageText(view: UsageView, options: { now?: number; timeZone?: string; color?: ReturnType<typeof palette> } = {}): string {
  const color = options.color;
  const lines = [`  ${color ? color.bold(`@${view.login} · ${view.plan}`) : `@${view.login} · ${view.plan}`}`, ""];
  if (view.notice) lines.push(`  ${view.notice}`);
  // One label column, wide enough for "GPT-6 bonus"; a longer model name ("DeepSeek V4.1 Flash 1214")
  // runs on with a single space rather than pushing its numbers out of line.
  const label = (name: string) => (name.length < LABEL_WIDTH ? name.padEnd(LABEL_WIDTH) : `${name} `);
  for (const model of view.models) {
    if (model.limit === null) {
      // No weekly cap (the service sent none): the used figure alone, or nothing known.
      lines.push(`  ${label(model.name)}${model.used === null ? "used unknown" : `${formatTokens(model.used)} used this week`}`);
      continue;
    }
    const used = model.used === null ? `${formatTokens(model.limit)} limit · used unknown` : `${formatTokens(model.used)} of ${formatTokens(model.limit)} used`;
    // Left is printed only where the service states it, and not while a full shared pool is the
    // thing blocking: the capacity line below says what is left of their own week instead.
    const tail = view.capacityFull || model.left === null ? "" : model.left > 0 ? ` · ${formatTokens(model.left)} left this week` : " · used up";
    lines.push(`  ${label(model.name)}${used}${tail}`);
  }
  if (view.bonus) lines.push(`  ${label("GPT-6 bonus")}${formatUsd(view.bonus.leftUsd)} of ${formatUsd(view.bonus.weeklyUsd)} left this week`);
  if (view.bonuses !== undefined) {
    // ENG-719: one line per bonus in real tokens, in the service's order. The old counted
    // topupTokensLeft line is skipped whenever the service sends bonuses (it is counted units).
    for (const bonus of view.bonuses) {
      lines.push(`  ${label(bonus.label)}${formatRealTokens(bonus.realTokensLeft)} left · expires ${formatBonusDate(bonus.expiresAt)}`);
    }
  } else if (view.topupTokensLeft !== undefined) {
    lines.push(`  ${label("Top-up")}${formatTokens(view.topupTokensLeft)} tokens left`);
  }
  if (view.topupUsdLeft !== undefined) lines.push(`  ${label("Top-up")}${formatUsd(view.topupUsdLeft)} credit left`);
  if (view.capacityFull) {
    const full = view.capacityFull;
    const opens = full.reopensAt ? ` It opens again ${formatLocalTime(Date.parse(full.reopensAt), { now: options.now, timeZone: options.timeZone })} (your time).` : "";
    lines.push(`  Free capacity is full this week.${opens}`);
    const place = full.position !== undefined ? `You're #${full.position} in line${full.waiting !== undefined ? ` (${full.waiting} waiting)` : ""}. ` : "";
    const own = full.left !== undefined && full.limit !== undefined ? `Your own allowance is untouched: ${formatTokens(full.left)} of ${formatTokens(full.limit)} left this week.` : "Your own allowance is untouched.";
    lines.push(`  ${place}${own}`);
  } else if (view.resetsAt) {
    lines.push("", `  resets ${formatLocalTime(Date.parse(view.resetsAt), { now: options.now, timeZone: options.timeZone })} (your time)`);
  }
  const footer = "  Real tokens at the plan mix (95.5% caching applied) · https://dl.new/account";
  lines.push(color ? color.dim(footer) : footer);
  return `${lines.join("\n")}\n`;
}
