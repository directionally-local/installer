import { readFile } from "node:fs/promises";
import { palette } from "../ui.js";
import { readDlKey, type DlKey } from "./dl-key.js";
import { autopilotConfigFile, formatLocalTime, formatTokens, formatUsd, FREE_TIER_PROVIDER, serviceOrigin } from "./free-tier.js";
import { HY4_ALIAS_MODEL, HY4_MODEL, isHy4Model } from "./plan-models.js";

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
 *
 * ENG-1121: during the ENG-514 no-weekly-DeepSeek-cap test, /v1/usage sends `deepseekCapState`
 * (`state: "uncapped"`, or `state: "capped"` with `guardLatched`/`reason: "guard"` once the
 * fair-use guard latches). The service sends the normal plan bar and `budget` in real tokens
 * used; the CLI never prints the uncapped notice and shows the DeepSeek row in `realTokens`
 * against `realLimit` (falling back to the /v1/plans catalogue allowance when the service sends
 * null limit fields).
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
  /** A model outside the shared budget (Kimi K3.1): its own weekly allowance on top of it. */
  own?: boolean;
  /** A model that draws on the shared weekly budget (DeepSeek, Hy4, GLM on a Standard plan). */
  shared?: boolean;
  used: number | null;
  limit: number | null;
  /**
   * Left this week, only where the service states it: `/v1/me` `week.leftAtMix` for Free, and the
   * shared budget's `left` on the shared-budget rows for a paid plan (ENG-985). Never derived.
   */
  left: number | null;
  /** ENG-993: the weekly real-token guard (ENG-317) on the DeepSeek row of a paid plan, when /v1/usage sends it. */
  costGuard?: UsageCostGuard;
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
  /**
   * ENG-514: the service's line for the DeepSeek test state (guard hit), shown where the DeepSeek
   * row would be. ENG-1121: the uncapped notice is never shown.
   */
  notice?: string;
  /** ENG-985: the shared weekly budget of a Standard paid plan, as /v1/usage sends it (ENG-882). */
  budget?: UsageBudget;
  /** ENG-985: what each budget model counts at in the shared budget ("1x" / "0.667x" / "3.33x"). */
  rates?: UsageRate[];
  /** ENG-745/753: the plans the account holds now (extra copies and kept plans), when /v1/usage lists them. */
  plans?: UsagePlan[];
  /** ENG-416: this week's pro-rata upgrade extra, when /v1/usage says one applies. */
  planExtra?: UsagePlanExtra;
  /** ENG-993: the weekly real-token guard on the plan (ENG-317), when /v1/usage sends it. */
  costGuard?: UsageCostGuard;
  /** ENG-993: the plan mix's cached share (0..1, /v1/usage `mix.cached`), when the service sends it. */
  mixCached?: number;
  /** ENG-1046: the server's holiday boost, from /v1/plans while it is active (paid plans only). */
  holidayBoost?: { multiplier: number; endsAt: string };
}

/**
 * ENG-993: the weekly real-token guard a paid plan's week is held to (ENG-317), as /v1/usage
 * sends it: the cap in real DeepSeek tokens, this week's real tokens and cache share, the mode
 * ("enforce" refuses at the cap; "observe" only counts) and whether the week has reached the cap.
 */
export interface UsageCostGuard {
  plan?: string;
  limitRealTokens: number;
  usedRealTokens: number;
  /** Cached prompt ÷ prompt this week, 0..1; absent when the service sent none (no prompt tokens). */
  cacheShare?: number;
  mode?: string;
  binds?: boolean;
}

/**
 * ENG-985: the shared weekly budget, exactly as /v1/usage sends it: used and limit in whole budget
 * units, what is left in real tokens at the plan mix and the share used as a percentage. Every
 * number is the service's: nothing here is subtracted or rounded again.
 */
export interface UsageBudget {
  usedUnits?: number;
  limitUnits?: number;
  /** Real tokens left at the plan mix. */
  left?: number;
  /** Share of the budget used, 0..100 (what the page shows). */
  sharePct?: number;
  /** The same share as 0..1, the /web/account field's name (ENG-444), when the service sends that instead. */
  usedShare?: number;
  /** Real tokens spent at the plan mix (the /web/account field), when the service sends it. */
  spent?: number;
  /** The budget's size in real tokens at the plan mix (round(limitUnits / countedFactor)), when known. */
  limitReal?: number;
}

/** A budget model's rate as /v1/usage sends it (`planCatalog` `budget.rates`: "1x", "0.667x", "3.33x"). */
export interface UsageRate {
  name: string;
  rate: string;
}

/** One plan the account holds (one per subscription or kept plan; `seats` = copies of the plan, ENG-745/753). */
export interface UsagePlan {
  name: string;
  tier: string;
  /** Copies of this plan on the account (the plan itself + teams): the service's `seats`. */
  copies: number;
  /** Extra copies only (beyond the first), when the service sends them on the row itself (`extraCopies` / `teams`). */
  extraCopies?: number;
  kept?: boolean;
  until?: string;
}

/** The week's pro-rata upgrade extra (ENG-416): the bigger plan's share unlocked. */
export interface UsagePlanExtra {
  plan?: string;
  basePlan?: string;
  /** 0..1 of the upgrade's week unlocked. */
  fraction?: number;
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

/** The models that draw on a Standard plan's one weekly budget (ENG-310 / ENG-394); Kimi is its own allowance. */
const BUDGET_MODELS = ["deepseek/deepseek-v4.1-flash-1017", "tencent/hy4.1-flash", "tencent/hy4-flash", "z-ai/glm-5.3-flash", "deepseek/deepseek-v4.1-flash-1214"] as const;

/**
 * Whether a model id draws on the shared weekly budget (DeepSeek, Hy4, GLM; never Kimi). When the
 * service sends `budgetRates`, that list is the authority: it names exactly the budget models the
 * account's Standard grants include (a Fast-only account's `budgetRates` is empty, so its single
 * DeepSeek row is never labelled "shared budget", and a Lite-only DeepSeek row is its whole plan).
 * Without the list, the known budget models are read from the id.
 */
function isBudgetModel(modelId: string, rates: Rec | undefined): boolean {
  if (rates !== undefined) return Object.keys(rates).some((key) => aliasModel(key) === modelId);
  return (BUDGET_MODELS as readonly string[]).includes(modelId);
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
  // /v1/plans is optional too: it carries the holiday boost only while one is active.
  const [meAnswer, usageAnswer, plansAnswer] = await Promise.all([
    get("/v1/me?week=1").then((response) => ({ response }), (error: unknown) => ({ error })),
    get("/v1/usage").then((response) => ({ response }), () => undefined),
    get("/v1/plans").then((response) => ({ response }), () => undefined),
  ]);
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
  const plans = plansAnswer && plansAnswer.response.ok ? rec(await plansAnswer.response.json().catch(() => undefined)) : {};
  const view = usageView(me, usage, plans);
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

/** The view from the service's answers; every field optional, nothing thrown, nothing derived. */
export function usageView(me: Rec, usage: Rec, plans: Rec = {}): UsageView {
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
  // ENG-985: a paid plan's shared-budget models (DeepSeek, Hy4, GLM) share ONE budget, so their
  // per-model realLimit is only each model's own ceiling inside it. What is left of the shared
  // budget is the budget object's `left` (real tokens at the plan mix, the same currency as these
  // rows), stated on those rows and never computed here. Kimi is its own weekly allowance and is
  // not part of the shared budget, so it is marked "(own weekly allowance)".
  // ENG-1121: the ENG-514 test state, from /v1/usage's deepseekCapState.
  const testState = deepseekTestState(usage);
  const budget = budgetOf(usage, freePlan);
  const rawRates = freePlan ? undefined : budgetRatesOf(usage);
  const rates = ratesOf(usage);
  const rows: UsageModel[] = [];
  for (const entry of Array.isArray(usage.models) ? usage.models : []) {
    const model = rec(entry);
    const id = aliasModel(str(model.model) ?? "");
    let limit = num(model.realLimit);
    let used = num(model.usedAtPlanMix);
    // ENG-1121: on the DeepSeek Standard row during the ENG-514 test, show real tokens used
    // against the plan's real allowance: the service's plan-only usedAtPlanMix (see below), else
    // realTokens; the allowance is realLimit when the service sends it, else the /v1/plans
    // catalogue's realTokensPerWeek for the account's tier. Never derive it from countedUsed,
    // and never subtract to print a left figure.
    if (!freePlan && id === DEEPSEEK_STANDARD_ID && (testState === "uncapped" || testState === "guard")) {
      const realTokens = num(model.realTokens);
      // The new ENG-1119 service sends usedAtPlanMix as the plan-only real-token figure (top-up
      // pack usage excluded), so it is kept when it is no larger than the week's realTokens; an
      // old service sent null while uncapped or the plan-mix restatement (~4.7B) after the guard
      // latched, so never show more real tokens used than realTokens.
      if (realTokens !== undefined && (used === undefined || used > realTokens)) used = realTokens;
      if (limit === undefined) limit = catalogueAllowance(plans, tier, id);
    }
    if (limit === undefined && used === undefined) continue;
    const shared = !freePlan && budget !== undefined && isBudgetModel(id, rawRates);
    const own = !freePlan && id === "moonshotai/kimi-k3.1-pro";
    const name = isHy4Model(id) ? "Hy4.1 Flash" : (str(model.name) ?? str(model.model) ?? "model");
    // ENG-993: the real-token guard on the DeepSeek row, when the service sends it there.
    const rowGuard = !freePlan && id.startsWith("deepseek/") ? rowCostGuardOf(model.costGuard) : undefined;
    rows.push({
      name,
      ...(own ? { own: true } : {}),
      ...(shared ? { shared: true } : {}),
      used: used ?? null,
      limit: limit ?? null,
      ...(shared && budget?.left !== undefined ? { left: budget.left } : { left: null }),
      ...(rowGuard ? { costGuard: rowGuard } : {}),
    });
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
  // ENG-1121: never print the uncapped notice; other notices (guard hit, or an older service's
  // notice with no state field) are printed verbatim as before.
  const notice = testState === "uncapped" ? undefined : str(rec(usage.deepseekCapState).notice);

  // ENG-985: the plans held and the pro-rata upgrade extra, only when the service lists them.
  const heldPlans = plansOf(usage);
  const planExtra = planExtraOf(usage);
  // ENG-993: the weekly real-token guard (ENG-317) as /v1/usage sends it (top-level `costGuard`,
  // or the same object on the DeepSeek row of an older service), and the plan mix it assumes.
  const costGuard = costGuardOf(usage, freePlan);
  const mixCachedRaw = num(rec(usage.mix).cached);
  const mixCached = mixCachedRaw !== undefined && mixCachedRaw > 0 && mixCachedRaw <= 1 ? mixCachedRaw : undefined;
  // ENG-1046: the holiday boost from /v1/plans, only while the service sends a usable one and
  // only for paid plans (the boost doubles paid plans only).
  const boostBody = rec(plans.holidayBoost);
  const boostMultiplier = typeof boostBody.multiplier === "number" && Number.isFinite(boostBody.multiplier) && boostBody.multiplier > 1 ? boostBody.multiplier : undefined;
  const boostEndsAt = typeof boostBody.endsAt === "string" && Number.isFinite(Date.parse(boostBody.endsAt)) ? boostBody.endsAt : undefined;
  const holidayBoost = !freePlan && boostMultiplier !== undefined && boostEndsAt !== undefined ? { multiplier: boostMultiplier, endsAt: boostEndsAt } : undefined;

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
    ...(budget ? { budget } : {}),
    ...(rates ? { rates } : {}),
    ...(heldPlans ? { plans: heldPlans } : {}),
    ...(planExtra ? { planExtra } : {}),
    ...(costGuard ? { costGuard } : {}),
    ...(mixCached !== undefined ? { mixCached } : {}),
    ...(holidayBoost ? { holidayBoost } : {}),
  };
}

/**
 * ENG-993: `/v1/usage` `costGuard` (`{plan, limitRealTokens, usedRealTokens, cacheShare, mode,
 * binds}`), or the same object on a model row's `costGuard`. Undefined when the service sends
 * neither, or when the numbers are unusable (a cap <= 0 or a missing used count): never guessed.
 */
function costGuardOf(usage: Rec, freePlan: boolean): UsageCostGuard | undefined {
  if (freePlan) return undefined;
  const top = costGuardFrom(usage.costGuard);
  if (top) return top;
  // An older service that sends it on the DeepSeek row only: take the first usable one.
  for (const entry of Array.isArray(usage.models) ? usage.models : []) {
    const guard = costGuardFrom(rec(entry).costGuard);
    if (guard) return guard;
  }
  return undefined;
}

function costGuardFrom(value: unknown): UsageCostGuard | undefined {
  const body = rec(value);
  const limit = num(body.limitRealTokens);
  const used = num(body.usedRealTokens);
  if (limit === undefined || limit <= 0 || used === undefined) return undefined;
  const shareRaw = num(body.cacheShare);
  const cacheShare = shareRaw !== undefined && shareRaw <= 1 ? shareRaw : undefined;
  const mode = str(body.mode);
  const plan = planLabel(body.plan) ?? str(body.plan);
  return {
    ...(plan ? { plan } : {}),
    limitRealTokens: limit,
    usedRealTokens: used,
    ...(cacheShare !== undefined ? { cacheShare } : {}),
    ...(mode ? { mode } : {}),
    ...(body.binds === true ? { binds: true } : {}),
  };
}

/** A `costGuard` as a model row may carry it (same fields, no plan): undefined when absent or unusable. */
function rowCostGuardOf(value: unknown): UsageCostGuard | undefined {
  return value === undefined || value === null ? undefined : costGuardFrom(value);
}

/**
 * ENG-993: the weekly real-token guard's row, next to the model rows, in the service's numbers:
 *
 *   deepseek real   212M of 343M ceiling · cache share 97%
 *   deepseek real   275M of 343M ceiling · cache share 96% (the plan assumes 95.5%)
 *   deepseek real   343M of 343M ceiling · cache share 97% · at the ceiling: DeepSeek pauses until the week resets Mon 00:00 UTC
 *
 * The ceiling only binds in a well cached week, so a cache share under the plan's mix is not
 * called out as the cause; it is printed beside the ceiling (and the assumed mix once the week is
 * within 80% of the ceiling) so the two numbers can be read together. The guard counts real
 * tokens (cached input at 2%, fresh input and output at 100%); "pauses" is claimed only when the
 * service says it enforces (`mode: "enforce"`), otherwise the row names the ceiling alone.
 */
function costGuardRow(guard: UsageCostGuard, mixCached: number | undefined, resetsAt: string | undefined, options: { now?: number; timeZone?: string }): string {
  const label = "deepseek real".length < LABEL_WIDTH ? "deepseek real".padEnd(LABEL_WIDTH) : "deepseek real ";
  const parts = [`${formatRealTokens(guard.usedRealTokens)} of ${formatRealTokens(guard.limitRealTokens)} ceiling`];
  const assumed = mixCached !== undefined ? mixCached * 100 : 95.5;
  const atCap = guard.binds === true || guard.usedRealTokens >= guard.limitRealTokens;
  if (guard.cacheShare !== undefined) {
    const share = `cache share ${pctText(guard.cacheShare * 100)}%`;
    // The assumed mix is named only where it could matter: within 80% of the ceiling, where a very
    // well cached week is what would run into it.
    const near = guard.limitRealTokens > 0 && guard.usedRealTokens >= guard.limitRealTokens * 0.8;
    parts.push(atCap || near ? `${share} (the plan assumes ${pctText(assumed)}%)` : share);
  }
  if (atCap && guard.mode === "enforce") {
    const resets = resetsAt ? ` until the week resets ${formatLocalTime(Date.parse(resetsAt), options)} (your time)` : " until the week resets";
    parts.push(`at the ceiling: DeepSeek pauses${resets}`);
  } else if (atCap) {
    parts.push("at the ceiling");
  }
  return `  ${label}${parts.join(" · ")}`;
}

/** A share as the page writes it: 31.4 -> "31.4", 31 -> "31", 31.47 -> "31.5". */
function pctText(pct: number): string {
  const one = Math.round(pct * 10) / 10;
  return Number.isInteger(one) ? String(one) : one.toFixed(1);
}

/** A share 0..1 as a percentage floored to a tenth (the page's `min(100, floor(1000 * share) / 10)`). */
function sharePctOf(share: number): number {
  return Math.min(100, Math.floor(1000 * share) / 10);
}

/**
 * ENG-985: `/v1/usage` `budget` as sent (`{usedUnits, limitUnits, left, sharePct}`; ENG-882), or the
 * `/web/account` field's shape (`{usedUnits, limitUnits, usedShare, spent}`; ENG-444) when the
 * service sends that instead. Undefined when absent, not an object, or missing every number; a
 * Free account's is ignored (its allowance is /v1/me's week).
 */
function budgetOf(usage: Rec, freePlan: boolean): UsageBudget | undefined {
  if (freePlan) return undefined;
  const body = rec(usage.budget);
  if (!Object.keys(body).length) return undefined;
  const usedUnits = num(body.usedUnits);
  const limitUnits = num(body.limitUnits);
  const left = num(body.left);
  const sharePct = num(body.sharePct);
  const usedShare = num(body.usedShare);
  // Real tokens at the plan mix: budget units are counted tokens, and the service's own `mix`
  // says how many counted tokens one real token is (`countedFactor`, 0.0641 at 95.5% caching).
  // Only used when the service didn't send the real figure itself; never invents a factor.
  const factor = num(rec(usage.mix).countedFactor);
  const realOf = (units: number | undefined) => (units !== undefined && factor !== undefined && factor > 0 ? Math.round(units / factor) : undefined);
  const spent = num(body.spent) ?? realOf(usedUnits);
  const limitReal = num(body.limitReal) ?? num(body.limit) ?? realOf(limitUnits);
  const share = sharePct !== undefined ? Math.min(100, sharePct) : usedShare !== undefined ? sharePctOf(usedShare) : undefined;
  if (usedUnits === undefined && limitUnits === undefined && left === undefined && share === undefined && spent === undefined) return undefined;
  return {
    ...(usedUnits !== undefined ? { usedUnits } : {}),
    ...(limitUnits !== undefined && limitUnits > 0 ? { limitUnits } : {}),
    ...(left !== undefined ? { left } : {}),
    ...(share !== undefined ? { sharePct: share } : {}),
    ...(spent !== undefined ? { spent } : {}),
    ...(limitReal !== undefined ? { limitReal } : {}),
  };
}

/** `/v1/usage` `budgetRates` (ENG-985: "{model id: '0.667x'}", as planCatalog's `budget.rates` write them), or undefined when none. */
function ratesOf(usage: Rec): UsageRate[] | undefined {
  const raw = budgetRatesOf(usage);
  if (raw === undefined) return undefined;
  const rows: UsageRate[] = [];
  for (const [model, value] of Object.entries(raw)) {
    const rate = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? rateText(value) : undefined;
    if (rate) rows.push({ name: modelName(model), rate });
  }
  return rows.length ? rows : undefined;
}

/** The raw `budgetRates` object (`{model id: "1x"}`) when the service sends one, else undefined. */
function budgetRatesOf(usage: Rec): Rec | undefined {
  const raw = usage.budgetRates;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Rec;
}

/** A rate as copy writes it: 1 -> "1x", 0.6666.. -> "0.667x", 3.333.. -> "3.33x". */
function rateText(rate: number): string {
  return `${Number(rate.toPrecision(3))}x`;
}

/** The current DeepSeek Standard model id (the hidden -1017 alias resolves to it). */
const DEEPSEEK_STANDARD_ID = "deepseek/deepseek-v4.1-flash-1214";

/**
 * ENG-1121: the ENG-514 DeepSeek test state from /v1/usage's `deepseekCapState`:
 * "uncapped" while the test has no weekly DeepSeek cap, "guard" once the per-account fair-use
 * guard latches (`state: "capped"` with `guardLatched: true` or `reason: "guard"`), and
 * undefined otherwise (including an older service that sends no state).
 */
function deepseekTestState(usage: Rec): "uncapped" | "guard" | undefined {
  const state = rec(usage.deepseekCapState);
  if (state.state === "uncapped") return "uncapped";
  if (state.state === "capped" && (state.guardLatched === true || state.reason === "guard")) return "guard";
  return undefined;
}

/**
 * ENG-1121: the plan catalogue's weekly real-token allowance for a model on the account's tier,
 * from /v1/plans (`plans` or `fastPlans`). Only a finite positive `realTokensPerWeek` is used;
 * undefined when the catalogue is absent or has no matching entry.
 */
function catalogueAllowance(plans: Rec, tier: string | undefined, modelId: string): number | undefined {
  if (!tier) return undefined;
  for (const list of [plans.plans, plans.fastPlans]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const plan = rec(entry);
      if (str(plan.id) !== tier) continue;
      for (const modelEntry of Array.isArray(plan.models) ? plan.models : []) {
        const model = rec(modelEntry);
        if (aliasModel(str(model.model) ?? "") !== modelId) continue;
        const allowance = num(model.realTokensPerWeek);
        if (allowance !== undefined && allowance > 0) return allowance;
      }
    }
  }
  return undefined;
}

/**
 * ENG-785: DeepSeek's old Standard id (…-1017) is a hidden accepted alias of the current one
 * (…-1214); both are the same budget model, so the row matches the service's `budgetRates` key.
 * ENG-1187: Hy4's old id (tencent/hy4-flash) is likewise a hidden accepted alias of
 * tencent/hy4.1-flash.
 */
function aliasModel(modelId: string): string {
  if (modelId === "deepseek/deepseek-v4.1-flash-1017") return DEEPSEEK_STANDARD_ID;
  if (modelId === HY4_ALIAS_MODEL) return HY4_MODEL;
  return modelId;
}

/** A model id as people know it ("tencent/hy4.1-flash" -> "Hy4.1 Flash"); an unknown id as sent. */
function modelName(modelId: string): string {
  if (modelId === "deepseek/deepseek-v4.1-flash-1017" || modelId.startsWith("deepseek/deepseek-v4.1-flash-")) return "DeepSeek V4.1 Flash";
  if (isHy4Model(modelId)) return "Hy4.1 Flash";
  if (modelId === "z-ai/glm-5.3-flash") return "GLM 5.3 Flash";
  if (modelId === "moonshotai/kimi-k3.1-pro") return "Kimi K3.1";
  return modelId;
}

/** `/v1/usage` `plans[]` (ENG-753): the grants the account holds now, one per subscription or kept plan. */
function plansOf(usage: Rec): UsagePlan[] | undefined {
  if (!Array.isArray(usage.plans)) return undefined;
  const rows: UsagePlan[] = [];
  for (const entry of usage.plans) {
    const row = rec(entry);
    const name = str(row.name) ?? planLabel(row.plan) ?? str(row.plan);
    const tier = str(row.plan) ?? str(row.tier) ?? "";
    if (!name) continue;
    const seats = num(row.seats);
    const extraCopies = num(row.extraCopies) ?? num(row.teams);
    const until = typeof row.until === "string" && Number.isFinite(Date.parse(row.until)) ? row.until : undefined;
    rows.push({
      name,
      tier,
      copies: seats !== undefined && seats >= 1 ? Math.floor(seats) : extraCopies !== undefined ? 1 + Math.floor(extraCopies) : 1,
      ...(extraCopies !== undefined ? { extraCopies: Math.floor(extraCopies) } : {}),
      ...(row.kept === true ? { kept: true } : {}),
      ...(until ? { until } : {}),
    });
  }
  return rows.length ? rows : undefined;
}

/** `/v1/usage` `planExtra` (ENG-416): the pro-rata upgrade extra, when one applies this week. */
function planExtraOf(usage: Rec): UsagePlanExtra | undefined {
  const row = rec(usage.planExtra);
  if (!Object.keys(row).length) return undefined;
  const fraction = num(row.fraction);
  const plan = planLabel(row.plan) ?? str(row.plan);
  const basePlan = planLabel(row.basePlan) ?? str(row.basePlan);
  if (fraction === undefined && plan === undefined) return undefined;
  return {
    ...(plan ? { plan } : {}),
    ...(basePlan ? { basePlan } : {}),
    ...(fraction !== undefined ? { fraction: Math.min(1, fraction) } : {}),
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

/** ENG-1046: when the holiday boost ends, in America/Los_Angeles ("Jan 1 7:59am PST"). */
export function boostEndText(endsAtMs: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).formatToParts(new Date(endsAtMs - 1));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("month")} ${part("day")} ${part("hour")}:${part("minute")}${part("dayPeriod").toLowerCase()} ${part("timeZoneName")}`;
}

/**
 * What `dl usage` prints (ENG-985: with the shared weekly budget `/v1/usage` sends, the rows'
 * per-model ceilings are parts of it, Kimi its own allowance, and the plan's copies when it has
 * more than one or a kept plan):
 *
 *   @sina · Plus
 *
 *   Weekly budget: 90% used · 270M of 300M spent · 30M left this week
 *   Budget meter:  17,307,000 of 19,230,000 units (counted)
 *   One weekly budget; each model counts at its rate: DeepSeek V4.1 Flash 1x, Hy4.1 Flash 0.667x, GLM 5.3 Flash 3.33x
 *
 *   DeepSeek    270M of 300M used · shared budget, 30M left
 *   Hy4.1 Flash   0 of 450M used · shared budget, 30M left
 *   GLM 5.3 Flash 0 of 90M used · shared budget, 30M left
 *   Kimi        (own weekly allowance) 300k of 1.5M used
 *   GPT-6 bonus $7.60 of $10 left this week
 *   Your plan: Plus ×2 (1 extra copy)
 *
 *   resets Mon 09:00 (your time)
 *   Real tokens at the plan mix (95.5% caching applied) · https://dl.new/account
 *
 * A Free week, while the shared pool is full (unchanged):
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
  // ENG-1046: the holiday boost sits right under the header while it is active (endsAt is exclusive).
  const now = options.now ?? Date.now();
  if (view.holidayBoost && now < Date.parse(view.holidayBoost.endsAt)) {
    lines.splice(1, 0, `  ${view.holidayBoost.multiplier}x holiday boost · ends ${boostEndText(Date.parse(view.holidayBoost.endsAt))}`);
  }
  if (view.notice) lines.push(`  ${view.notice}`);
  // One label column, wide enough for "GPT-6 bonus"; a longer model name ("DeepSeek V4.1 Flash 1214")
  // runs on with a single space rather than pushing its numbers out of line.
  const label = (name: string) => (name.length < LABEL_WIDTH ? name.padEnd(LABEL_WIDTH) : `${name} `);
  // ENG-985: a paid plan's shared weekly budget leads the block, the same figures and share the
  // /usage page shows: the share used, spent of the budget and what is left in real tokens at the
  // plan mix, then the counted units meter and the models' rates.
  if (view.budget) {
    const budget = view.budget;
    // "Weekly budget: 90% used · 270M of 300M spent · 30M left this week" — the share and the
    // figures as the service states them, at the plan mix. A missing figure is left out, never
    // guessed; the units meter (what is enforced) goes on its own line beside the rates.
    const parts: string[] = [];
    if (budget.sharePct !== undefined) parts.push(`${pctText(budget.sharePct)}% used`);
    if (budget.spent !== undefined && budget.limitReal !== undefined) parts.push(`${formatRealTokens(budget.spent)} of ${formatRealTokens(budget.limitReal)} spent`);
    else if (budget.spent !== undefined) parts.push(`${formatRealTokens(budget.spent)} spent`);
    if (budget.left !== undefined) parts.push(budget.left > 0 ? `${formatRealTokens(budget.left)} left this week` : "used up this week");
    if (parts.length) lines.push(`  Weekly budget: ${parts.join(" · ")}`);
    if (budget.usedUnits !== undefined && budget.limitUnits !== undefined) lines.push(`  Budget meter:  ${budget.usedUnits.toLocaleString("en-US")} of ${budget.limitUnits.toLocaleString("en-US")} units (counted)`);
    if (view.rates && view.rates.length) lines.push(`  One weekly budget; each model counts at its rate: ${view.rates.map((rate) => `${rate.name} ${rate.rate}`).join(", ")}`);
    lines.push("");
  } else if (view.costGuard) {
    // ENG-993: the real-token ceiling can exist on a plan whose budget block is absent (trial
    // week, older service); it rides beside the rows below, after the block's blank line.
    lines.push("");
  }
  // ENG-993: the weekly real-token guard (ENG-317) on the plan's DeepSeek row, when /v1/usage
  // sends it: the ceiling, the week's real tokens and cache share, and when the week pauses.
  // Top-level `costGuard` for the plan's ceiling; a guard only on the DeepSeek row is used when
  // the top-level one is absent.
  const rowGuard = view.models.find((model) => model.costGuard)?.costGuard;
  const guard = view.costGuard ?? rowGuard;
  const guardResets = view.resetsAt;
  if (guard) {
    lines.push(costGuardRow(guard, view.mixCached, guardResets, { now: options.now, timeZone: options.timeZone }));
  }
  for (const model of view.models) {
    const rowLabel = `${label(model.name)}${model.own ? "(own weekly allowance) " : ""}`;
    if (model.limit === null) {
      // No weekly cap (the service sent none): the used figure alone, or nothing known.
      lines.push(`  ${rowLabel}${model.used === null ? "used unknown" : `${formatTokens(model.used)} used this week`}`);
      continue;
    }
    const used = model.used === null ? `${formatTokens(model.limit)} limit · used unknown` : `${formatTokens(model.used)} of ${formatTokens(model.limit)} used`;
    // Left is printed only where the service states it, and not while a full shared pool is the
    // thing blocking: the capacity line below says what is left of their own week instead.
    // ENG-985: a shared-budget model's left is the shared budget's `left` (the same figure on
    // each shared row), labelled as the shared budget so it is never read as a per-model cap.
    const tail = view.capacityFull
      ? ""
      : model.shared
        ? model.left === null
          ? view.budget?.sharePct !== undefined && view.budget.sharePct >= 100 ? " · shared budget, used up" : " · shared budget"
          : model.left > 0 ? ` · shared budget, ${formatRealTokens(model.left)} left` : " · shared budget, used up"
        : model.left === null ? "" : model.left > 0 ? ` · ${formatTokens(model.left)} left this week` : " · used up";
    lines.push(`  ${rowLabel}${used}${tail}`);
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
  // ENG-745/753: the plans held (extra copies and a kept plan) and this week's pro-rata upgrade
  // extra, when /v1/usage lists them. The plan line names each copy, the way the page lists them
  // ("2 × Plus").
  if (view.plans && view.plans.length) {
    const copies = view.plans.reduce((total, plan) => total + plan.copies, 0);
    const hasKept = view.plans.some((plan) => plan.kept);
    // One plan with one copy is the common case and says nothing new: the line is for the copies
    // beyond the first (teams) and a kept plan, never noise on a plain subscription.
    if (copies > 1 || hasKept || view.plans.length > 1) {
      const names = view.plans.map((plan) => `${plan.name}${plan.copies > 1 ? ` ×${plan.copies}` : ""}${plan.kept ? ` (kept${plan.until ? ` until ${formatBonusDate(plan.until)}` : ""})` : ""}`);
      const extras = view.plans.reduce((total, plan) => total + Math.max(0, plan.copies - 1), 0);
      const suffix = extras > 0 ? ` (${extras} extra ${extras === 1 ? "copy" : "copies"})` : "";
      lines.push(`  Your plan: ${names.join(" + ")}${suffix}`);
    }
  }
  if (view.planExtra && (view.planExtra.plan || view.planExtra.fraction !== undefined)) {
    const pct = view.planExtra.fraction !== undefined ? ` ${Math.round(view.planExtra.fraction * 100)}%` : "";
    const what = view.planExtra.plan ? `${view.planExtra.plan} budget active` : "upgrade budget active";
    const from = view.planExtra.basePlan ? ` (upgrade from ${view.planExtra.basePlan})` : "";
    lines.push(`  Pro-rata upgrade:${pct} of ${what} this week${from}`);
  }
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
