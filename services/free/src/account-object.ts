import { DurableObject, type DurableObjectNamespace, type DurableObjectState } from "cloudflare:workers";
import { buildExportChunk, exportTables, tableNames, type ExportChunk, type ExportChunkCursor, type ExportPageLimits, type TableDump } from "../../shared/src/do-export.js";
import { randomToken, sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import type { DirectoryObject, RequestRecord } from "./directory-object.js";
import type { Policy } from "./queue.js";
import type { Alert, ServingContext } from "./alerts.js";
import { DEEPSEEK_MODEL, DEFAULT_MODEL, FAMILIES, POOLS, POOL_TOKENS, RATE_VERSION, ULTRAFAST_MODEL, attemptListPrices, canonicalModelId, creditPrices, familyOfPool, modelById, type Family, type Pool } from "./models.js";
import type { ProviderAttempt } from "./provider-ledger.js";
import type { StopLossObject } from "./stop-loss-object.js";
import type { CostGuardMode, FreeConfig, Upstream } from "./config.js";
import type { Level } from "./admission.js";
import {
  DEEPSEEK_MAX_OUTPUT_TOKENS,
  ESTIMATE_OUTPUT_TOKENS,
  FALLBACK_USD_PER_MILLION_TOKENS,
  MAX_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  MIN_PROMPT_TOKENS_FOR_CACHED_SHARE,
  chargedTokens,
  costAtPrices,
  costAtPricesOrFallback,
  estimateCostUsd,
  estimatedUsage,
  planReservation,
  realisticPromptTokens,
  type TokenPrices,
  type Usage,
} from "./quota.js";
import { DAY_MS, weekEnd, weekStart } from "./week.js";
import { formatApiKey, formatAutopilotKey, formatManagementKey } from "./accounts.js";
import { isPlanId, type PlanId } from "./plan-prices.js";
import { ACCOUNT_MODEL_COLUMNS, hasStoredModelId, MODEL_ID_MIGRATIONS, migrateAccountModelId } from "./model-id-migration.js";
import { countedDirectory } from "./directory-rpc.js";
import { InternalAccountError, SYNTHETIC_ACCOUNT_NAME } from "./internal-accounts.js";
import { META, METER_SCHEMA, addPlanCost, backfillBudgetUsage, bonusUsdThisWeek, budgetUsageUnits, cacheHealthThisWeek, cacheSignal, claimFreeNotice, claimGrantNotice, claimNotice, costGuardCounts, countedThisWeek, creditMeter, expectedCounted, grantNoticeDue, inFlightOn, keyUsageThisWeek, lapseCountedThisWeek, lapseMeterSnapshot, markGrantNoticePending, meterSnapshot, migrateMeters, planCostThisWeek, priorConversationCache, pruneMeters, readMeta, recordCacheHealth, recordConversationCache, recordCostGuard, recordKeyUsage, recordLapseMeter, recordMeter, recordTopupMeter, refreshGrantNoticeFlag, tierOf, weekCacheShare, writeMeta, type CacheSignal, type MeterSnapshot } from "./plan-meter.js";
import { DEEPSEEK_TEST_SCHEMA, addDeepseekTestSpend, addDeepseekTestUsage, clearDeepseekTestLatch, deepseekTestLatchGuard, deepseekTestLatched, deepseekTestSpendThisWeek, deepseekTestUsageThisWeek, latchDeepseekTest } from "./deepseek-test.js";
import {
  ACCOUNT_TRIAL_SCHEMA,
  addTrialUsage,
  claimTrialConversion,
  claimTrialWarning,
  endAccountTrial,
  readAccountTrial,
  releaseTrialConversion,
  startAccountTrial,
  trialConverting,
  type TrialEndReason,
  type TrialKind,
  type TrialMeter,
} from "./trials.js";
import { BUDGET_UNITS, budgetRate, capacityBudget, capacityLimits, highestPlanOf, isFastPlan, isPaidPlan, isTeamTier, normalizeSeats, PLAN_CACHED_SHARE, planName, STANDARD_PLANS, usdPerMillionReal, withSeats, type PaidPlan, type Plan as BillingPlan, type PlanExtra, type PlanGrant, type PlanSettingsConfig, type PlanTier, type TeamTier } from "./plans.js";
import { PLAN_EXTRA_SCHEMA, planExtraFor, readPlanExtra, recordPlanUpgrade } from "./plan-extra.js";
import { KEY_SAFETY_SCHEMA, claimKeySafetyAlert, keySafetyAlert, recordKeyNetwork } from "./key-safety.js";
import { ACCOUNT_NOTICE_SCHEMA, accountNoticeDue, claimAccountNotice, setAccountNotice, stopAccountNotice } from "./personal-notice.js";
import { planUsageView } from "./plan-usage.js";
import { freePlanCountedLimit } from "./free-plan.js";
import { DISCONNECT_STAGES } from "./attempt-progress.js";

/**
 * One person's allowance: `getByName("gh:<githubId>")`. The single serialization point for
 * reserve and settle, so two concurrent requests can't both spend the last tokens. The week
 * rolls over lazily on the first call after Monday 00:00 UTC; no timer is needed for that.
 * The alarm only settles reservations whose request never came back (a crash or a dropped
 * connection), charging the person nothing (see sweep).
 */

/** The request row a settle writes (directory-object.ts RequestRecord), minus what the settle itself computes: the token columns, the cost, and whether a paid source paid it. */
export type SettleRecord = Omit<RequestRecord, "promptTokens" | "completionTokens" | "cachedTokens" | "chargedTokens" | "costUsd" | "paid">;

/** A request that ended without usage (AccountObject.settle): what it was charged as, if anything, and its realistic prompt alone. */
export interface NoUsageEstimate {
  /** The estimate charged; undefined when no output was streamed (nothing charged). */
  usage: Usage | undefined;
  /** The realistic prompt with the person's cached share and no output: the provider credit's estimate for a request cancelled before output. */
  prompt: Usage;
}

/** A top-up row as stored (the snake_case columns), the whole row a grant's revoke deletes and its restore puts back. */
export interface TopupRow {
  id: string;
  tokens: number;
  used: number;
  created_at: number;
  expires_at: number;
  usd: number | null;
  used_usd: number;
  model: string | null;
}

export const RESERVATION_TTL_MS = 30 * 60_000;
/** Pro stays on this long past the paid period's end, so a renewal webhook that runs late doesn't cut anyone off. A subscription set to end at its period end gets none of it (#plan, ENG-470). */
export const PRO_GRACE_MS = 3 * 86_400_000;
/**
 * ENG-872 (Sina, 22 Dec 15:05): a failed renewal keeps the paid plan for 3 days (PRO_GRACE_MS),
 * then the account is put on the Free plan while Stripe keeps retrying (Smart Retries, 8 attempts
 * over 2 weeks). This is the full Stripe retry window: past it the plan ends even if Stripe has
 * not yet marked the subscription unpaid/canceled.
 */
export const RETRY_WINDOW_MS = 14 * 86_400_000;
/** Server keys per account. */
export const MAX_SERVER_KEYS = 5;
/** Management keys per account (ENG-970): they manage API keys over /mcp, never serve inference. */
export const MAX_MANAGEMENT_KEYS = 2;
/**
 * What a `dlk_` key is for. "server": dl's server mode (Autopilot on a server; by grant, see
 * app.ts serverKeysAllowed). "tool": an API key the person pastes into any OpenAI- or
 * Anthropic-compatible tool (Cursor, Cline, Zed, Aider…), for any account in good standing;
 * served like another coding agent (GPT-6 stays in Autopilot, the other agents' share applies).
 * Both live in `server_keys` and look the same; the kind is stored, never read from the key.
 */
export const KEY_KINDS = ["server", "tool", "management"] as const;
export type KeyKind = (typeof KEY_KINDS)[number];
/** `last_used_at` is written at most this often per key. */
const KEY_TOUCH_MS = 60_000;

/** `dlk_<githubId>_<id>_<secret>`: the GitHub id routes to this object; only the secret's hash is stored. */
const SERVER_KEY = /^dlk_([1-9][0-9]{0,15})_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

/** A stored kind; anything unknown reads as a tool key, the narrower of the two. */
function keyKind(value: string): KeyKind {
  return value === "server" ? "server" : value === "management" ? "management" : "tool";
}

export function parseServerKey(key: string): { githubId: number; id: string; secret: string } | undefined {
  const match = SERVER_KEY.exec(key);
  if (!match) return undefined;
  const githubId = Number(match[1]);
  return Number.isSafeInteger(githubId) ? { githubId, id: match[2]!, secret: match[3]! } : undefined;
}

/**
 * Harness keys: what dl hands another coding agent it launches (`dl claude`: Claude Code,
 * `dl opencode`: OpenCode, `dl pi`: Pi). `dlh_<githubId>_<id>_<secret>`, minted from a
 * sign-in's access token for one dl session, bound to that sign-in session (signing out ends it),
 * and short-lived: it expires HARNESS_KEY_TTL_MS after it was made or last refreshed. dl refreshes
 * it while the agent runs and revokes it when it exits, so it never outlives dl by much.
 */
const HARNESS_KEY = /^dlh_([1-9][0-9]{0,15})_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;
export const HARNESS_KEY_TTL_MS = 15 * 60_000;
/** Live harness keys per account: one per running `dl claude` or `dl opencode`. */
export const MAX_HARNESS_KEYS = 10;
/** The coding agents other than Autopilot dl can launch on free tokens. */
export const HARNESSES = ["claude-code", "opencode", "pi", "codex", "grok", "cline"] as const;
export type Harness = (typeof HARNESSES)[number];

export function parseHarnessKey(key: string): { githubId: number; id: string; secret: string } | undefined {
  const match = HARNESS_KEY.exec(key);
  if (!match) return undefined;
  const githubId = Number(match[1]);
  return Number.isSafeInteger(githubId) ? { githubId, id: match[2]!, secret: match[3]! } : undefined;
}

/**
 * Autopilot keys (`dl_ak_`, accounts.ts): what dl hands the Autopilot it launches in place of the
 * person's dl key, so its requests count as Autopilot (GPT-6, the paid plans' launch bonus). Minted
 * from a dl key (`parent`: that key's id) or a sign-in (`sid`), short-lived like a harness key:
 * AUTOPILOT_KEY_TTL_MS after it was made or last refreshed. Only the dl key or sign-in that made
 * it can refresh it, never the key itself, so a copy dies within the TTL once dl stops refreshing.
 * Revoking the parent dl key, or signing that session out, ends it at once.
 */
export const AUTOPILOT_KEY_TTL_MS = 15 * 60_000;
/** Live Autopilot keys per account: one per running Autopilot that dl launched. */
export const MAX_AUTOPILOT_KEYS = 16;

export type CreateAutopilotKeyResult =
  | { ok: true; id: string; key: string; expiresAt: number }
  | { ok: false; code: "not_invited" | "suspended" | "blocked" | "autopilot_key_limit" };

export type CreateHarnessKeyResult =
  | { ok: true; id: string; key: string; expiresAt: number }
  | { ok: false; code: "not_invited" | "suspended" | "blocked" | "harness_key_limit" };

export interface ServerKeyView {
  id: string;
  name: string;
  kind: KeyKind;
  /** Unix ms. */
  createdAt: number;
  /** Unix ms, to the minute; null when never used. */
  lastUsedAt: number | null;
  /** A tool key's last tool (tool-keys.ts toolName, a short name); null for a server key or one never used. */
  lastTool: string | null;
  /** "dl_sk" for dl.new's API keys; "dlk" for the others. */
  format: KeyFormat;
  /** The secret's last four characters (dl_sk and dl_mk keys), for "dl_sk_…a1b2"; null otherwise. */
  hint: string | null;
  /** ENG-942: this key's weekly real-token limit; null when unset. */
  weeklyLimit: number | null;
}

export type CreateKeyResult =
  | { ok: true; key: string; view: ServerKeyView }
  | { ok: false; code: "not_invited" | "suspended" | "blocked" | "key_limit_reached" | "key_name_taken"; max?: number };

export interface AccountEnv {
  DIRECTORY?: DurableObjectNamespace<DirectoryObject>;
  /** ENG-514: the global stop-loss coordinator for the uncapped-DeepSeek test. */
  STOPLOSS?: DurableObjectNamespace<StopLossObject>;
}

/** "blocked": an admin blocked the account for abuse (stronger than a suspension: no refresh, no sign-in). */
export type AccountStatus = "active" | "suspended" | "blocked";

export type Plan = "free" | "pro";
/**
 * Where a request is paid from: the weekly allowance (free or Pro), the old token top-ups
 * ("topup"), or dollar top-ups ("credit": usage dollars, charged at the dollar caps' cost).
 */
export type Source = "weekly" | "topup" | "credit";

/** One weekly token allowance: what a model's tokens come from. Null tokens: no token cap (DeepSeek). */
export interface PoolAllowance {
  tokensPerWeek: number | null;
  usedThisWeek: number;
  reserved: number;
  remaining: number | null;
}

/** One weekly dollar budget: every GPT-6 model shares one, DeepSeek has its own. */
export interface FamilyBudget {
  /** USD a week, or null for no cap. */
  usdPerWeek: number | null;
  /** Settled this week (in-flight estimates not included). */
  spentUsd: number;
  /**
   * Every token processed this week on this budget's models, counted the normal way: prompt
   * tokens (cached included) plus completion tokens, whatever paid for them. Not the weighted
   * count the token allowances are charged.
   */
  tokensThisWeek: number;
}

/**
 * A new account's one-time trial (see `Limits.trialTokens`): tokens counted the normal way
 * (prompt with cached, plus completion), every free model together, for the account's lifetime.
 * Only free weekly usage counts: Pro and top-ups don't use the trial.
 */
export interface TrialState {
  tokens: number;
  /** Settled free tokens since the trial started counting. */
  used: number;
  /** Held by free requests in flight. */
  reserved: number;
  /** What a new free request may still use: tokens less used and reserved, at least 0. */
  remaining: number;
  /** Used up: less than a minimal answer is left, in-flight requests aside. */
  ended: boolean;
}

export interface Allowance {
  exists: boolean;
  plan: Plan;
  /** Unexpired top-up tokens (the old token top-ups, and an admin's token grant) not yet used or held. */
  topupTokensLeft: number;
  /** When the soonest-expiring token top-up with tokens left expires (Unix ms), or null. */
  topupTokensExpiresAt: number | null;
  /** Unexpired top-up usage dollars not yet spent or held by requests in flight. */
  topupUsdLeft: number;
  /** When the soonest-expiring dollar top-up with usage left expires (Unix ms), or null. */
  topupUsdExpiresAt: number | null;
  /** Pro's paid period end (Unix ms), or null. */
  proPeriodEnd: number | null;
  proCancelAtPeriodEnd: boolean;
  status: AccountStatus | null;
  isAdmin: boolean;
  /** The asked pool's tokens; null tokensPerWeek and remaining: no token cap (its budget is the limit). */
  tokensPerWeek: number | null;
  usedThisWeek: number;
  reserved: number;
  /** 0 once the pool's tokens or its family's dollar budget are used up. */
  remaining: number | null;
  /** The asked pool's family: the budget `usdPerWeek` and `spentUsdThisWeek` describe. */
  family: Family;
  /** That family's weekly dollar budget in USD, or null for none. */
  usdPerWeek: number | null;
  spentUsdThisWeek: number;
  /** Unix ms. */
  resetsAt: number;
  /** Every pool's allowance, so a client can show what each model has left. */
  pools: Record<Pool, PoolAllowance>;
  /** Both weekly dollar budgets. */
  budgets: Record<Family, FamilyBudget>;
  /** The one-time trial, for an account on trial (whatever its plan); null for everyone else. */
  trial: TrialState | null;
}

/**
 * A paid plan's meter for one request (plans.ts, gpt6-bonus.ts): the request is held to it
 * instead of the weekly pools and dollar budgets. "tokens": the model's counted tokens this week
 * against `limit`; "bonus": the GPT-6 launch bonus's dollars this week against `limit`.
 */
export interface ReserveMeter {
  /** "trial": a free trial's counted tokens (trials.ts), for its lifetime, against `limit`. */
  kind: "tokens" | "bonus" | "trial";
  /** The model the meter is for (the one that serves). */
  model: string;
  limit: number;
  /** Cached-token weight, for the in-flight estimate. */
  cachedTokenWeight: number;
  /**
   * The plan's one weekly budget (plans.ts, ENG-281): counted units, and each budget model's rate
   * in them. DeepSeek, Hy4 and GLM spend from it, so the per-model meters above can't be drawn
   * one after another in the same week; a model without a rate (Kimi K3.1, ENG-310) ignores it.
   * Left out for a trial, the bonus, or the Fast line.
   */
  budget?: { units: number; rates: Readonly<Record<string, number>> };
  /**
   * ENG-317: the plan's weekly real-token guard on DeepSeek. The request is refused (enforce) or
   * counted as a would-stop (observe) once the week's settled real DeepSeek tokens reach
   * `limitRealTokens`. Only a token meter on the DeepSeek model carries it: Kimi, Hy4 and GLM are
   * gated by their own meters and the shared budget.
   */
  cost?: { limitRealTokens: number; mode: CostGuardMode; plan: string };
  /**
   * ENG-514: this is an experimental DeepSeek reservation admitted under the Plus/Max test.
   * The Account object rechecks the week's provider spend against `guardUsd` before admitting it,
   * and latches the account once the guard is reached: the latch ends the uncapped path for the rest
   * of the UTC week, and usage already served uncapped stays exempt from the plan's meters (ENG-1119).
   */
  test?: { guardUsd: number };
  /**
   * ENG-1119: counted tokens of this meter's model served uncapped under the ENG-514 test this
   * week; left out of the meter's used count so ending the uncapped path never applies them
   * retroactively.
   */
  exemptCounted?: number;
  /**
   * ENG-872: served under the Free lapse of a failed renewal being retried (its start, Unix ms):
   * the meter is the lapse counter (its own Free allowance, fresh at the lapse), never the paid
   * week, and its settle writes only the lapse meter (no model_usage/budget_usage/plan_cost_usage).
   */
  lapseStart?: number;
}

/** An account's plan state (plans.ts): its tier, since when it pays, and the fallback setting. */
export interface PlanState {
  tier: PlanTier;
  /**
   * ENG-751: a plan kept from a mid-period Standard↔Fast switch, usable until `until` (Unix ms):
   * the account has both plans' capacity while it holds (per-subscription kept_tier / kept_until).
   */
  kept?: { tier: PaidPlan; until: number };
  /** ENG-745: the highest active subscription's seat quantity (1 for a single membership). */
  seats: number;
  /**
   * ENG-753: every plan grant the account holds now: one per active/past_due subscription (each
   * with its own seats) plus any kept plan still inside its until. Entitlements sum these.
   */
  plans: PlanGrant[];
  /** When the account was first seen paying (Unix ms); null when not paying. */
  paidSince: number | null;
  /** Whether a model at its limit falls back to DeepSeek (the default) rather than refusing. */
  fallback: boolean;
  /** Counted tokens this week per model asked about. */
  counted: Record<string, number>;
  /** GPT-6 launch bonus dollars spent this week. */
  bonusUsd: number;
  /** The account's free trial (trials.ts), or null: a card trial while its subscription is trialing, a no-card one until used. */
  trial: TrialMeter | null;
  /** A card trial's conversion (Stripe ending the trial) is under way right now. */
  converting: boolean;
  /** The account is on dl.new's Free plan (free-plan.ts): no card, DeepSeek only, a weekly cap. */
  freePlan: boolean;
  /**
   * ENG-872: the start (Unix ms) of the Free lapse when the account is on Free because a failed
   * renewal is being retried past its 3-day grace; null otherwise. While set, `counted` and the
   * usage views read the lapse meter (its own Free allowance), never the paid week's meter.
   */
  lapseStart: number | null;
  /**
   * This week's shared budget actually drawn, in budget units (ENG-428): each request at the rate
   * of the model the person asked for. Undefined before the first draw of the week (before
   * budget_usage shipped, or a week with nothing drawn yet): the budget is then computed from the
   * per-model meters as before.
   */
  budgetDrawnUnits?: number;
  /**
   * This week's pro-rata upgrade extra (ENG-416), or undefined: the share of a bigger plan's extra
   * allowance an upgrade within the billing period unlocked for the rest of the week.
   */
  extra?: PlanExtra;
  /** The active team seat (ENG-189): the team, its tier and when the seat ends (undefined: no end while it holds). */
  team?: { id: string; tier: TeamTier; until: number | null };
  /** This week's settled real DeepSeek tokens (ENG-317): what the real-token guard reads. */
  costTokensUsed: number;
  /**
   * This week's cache share over every model (ENG-490): cached prompt tokens ÷ prompt tokens, or
   * null when the week has no prompt tokens. The paid plan copy explains an early finish with it.
   */
  cacheShare?: number | null;
  /** This week's plan-mix dollar cost of those tokens (ENG-317): the admin margin view only. */
  costUsdUsed: number;
  /** ENG-514: this week's settled actual DeepSeek provider cost under the test (USD). */
  deepseekTestSpendUsd: number;
  /** ENG-514: the per-account guard latched for this UTC week (back on the shadow meter). */
  deepseekGuardLatched: boolean;
  /** ENG-514: the guard the account latched at this UTC week (USD); 0 when not latched. */
  deepseekTestLatchGuardUsd: number;
  /** ENG-514: shared-budget units (x1000) that experimental DeepSeek drew this week. */
  deepseekTestBudgetUnits: number;
  /** ENG-514: counted tokens served by experimental DeepSeek this week (the recheck's rate-1 draw). */
  deepseekTestCounted: number;
}

export type ReserveResult =
  | { ok: true; reservationId: string; amount: number; maxTokens: number; source: Source; paid: boolean; allowance: Allowance; /** ENG-514 slice 2: the global stop-loss reservation this attempt was admitted under. */ stopLoss?: { id: string; estimateUsd: number }; /** A personal notice is due (personal-notice.ts). */ noticeDue?: true; /** ENG-719: a one-time admin-grant notice may be due; read the cheap meta flag. */ grantNoticeDue?: true }
  /** A paid plan's meter (ReserveMeter) has no room left for this request. */
  | { ok: false; code: "plan_limit"; meter: ReserveMeter; used: number; allowance: Allowance; /** The plan's weekly real-token cap stopped it (ENG-317). */ cost?: true }
  /** ENG-942: this API key reached its own weekly real-token limit. */
  | { ok: false; code: "key_limit"; keyId: string; limit: number; used: number; allowance: Allowance }
  | { ok: false; code: "not_invited" | "suspended" | "blocked"; allowance: Allowance }
  /** A trial account on the free plan used its trial, with no top-up left: Pro or a top-up from here. */
  | { ok: false; code: "trial_ended"; allowance: Allowance; trial: TrialState }
  | {
      ok: false;
      code: "quota_exceeded";
      reason: "tokens" | "spend";
      allowance: Allowance;
      /** The refused request's family, and whether DeepSeek still has weekly room for this person (it never does for a DeepSeek request). */
      family: Family;
      deepseekLeft: boolean;
    };

/** Caps a call applies; per-person overrides set by an admin win over these. */
export interface Limits {
  weeklyTokens: number;
  /** The GPT-6 weekly dollar budget (every GPT-6 model); undefined for none. A personal cap replaces it. */
  weeklyUsd: number | undefined;
  /**
   * The DeepSeek weekly dollar budget; null for none, left out: the same as `weeklyUsd`. With a
   * personal cap it is the larger of the two.
   */
  deepseekWeeklyUsd?: number | null;
  /**
   * This week's referral bonus, added on top of the weekly tokens (default or grant). The USD
   * allowance grows in the same proportion, so the bonus isn't cut short by the dollar cap.
   */
  bonusTokens?: number;
  /** Pro's weekly tokens. */
  proTokensPerWeek?: number;
  /**
   * Pro's DeepSeek (open models) budget; null for none, left out: the plan's own DeepSeek budget.
   * Pro has no GPT-6 budget of its own: it gets the free plan's (`weeklyUsd`), so paying never
   * unlocks GPT-6.
   */
  proDeepseekUsdPerWeek?: number | null;
  /**
   * Free tokens are unavailable to a free-plan person for now (queued, or a global cap reached):
   * their requests can use top-ups only. Pro is unaffected.
   */
  freeBlocked?: boolean;
  /**
   * "basic" and "starter" put every GPT-6 pool at `levelTokens` (Sol and Astra at most their own
   * fixed grants): every model, a smaller allowance. DeepSeek has no token cap, except 0 when
   * `levelTokens` is 0. The dollar cap for the level comes in
   * `weeklyUsd`. Pro is unaffected.
   */
  level?: Level;
  /** A basic or Starter account's weekly tokens (BASIC_WEEKLY_TOKENS or STARTER_WEEKLY_TOKENS; 0 for a batch-flagged Starter). */
  levelTokens?: number;
  /**
   * The account is on the new-user trial (admitted at or after the trial cutoff, not an admin):
   * its free usage is also held to these tokens for its lifetime, on top of the weekly rules.
   * Undefined: grandfathered (or the trial is off), the weekly allowance alone.
   */
  trialTokens?: number;
  /**
   * Requests from another coding agent launched by dl (`dl claude`) see only this share (0 to 1)
   * of the weekly allowance: every token pool, both dollar budgets and the trial are scaled by it,
   * while what the week (and the trial) has used is counted in full. So such requests stop once the
   * account as a whole has used the share; Autopilot's own requests keep the rest. Undefined: 1.
   * Top-ups and Pro are not scaled: a Pro subscriber gets the whole Pro allowance.
   */
  harnessShare?: number;
  /**
   * An internal service account (internal-accounts.ts): no weekly cap at all. Every token pool and
   * both dollar budgets are unlimited (null) and there is no trial; usage is still counted.
   */
  unmetered?: boolean;
}

/** Meta key marking an internal service account (internal-accounts.ts); its value is the account's name. */
const INTERNAL_META = "internal_account";

export interface BillingState {
  customerId: string | null;
  subscriptionId: string | null;
  proState: "none" | "active" | "past_due" | "canceled";
  periodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  /** dl.new's plan (plan-prices.ts) the subscription is on; null for dl Pro's inline price, or none. */
  tier: PlanId | null;
  /** The last invoice failed and Stripe is retrying (a dl.new plan keeps working meanwhile). */
  paymentFailed: boolean;
  /** The subscription's first invoice and when it was paid (Unix ms): the refund window. */
  firstInvoiceId: string | null;
  firstPaidAt: number | null;
  /** When the first payment was refunded (Unix ms), or null. */
  refundedAt: number | null;
  /** Stripe says the subscription is in its free trial (trials.ts): the plan hasn't started yet. */
  trialing: boolean;
  /** Stripe's trial_end (Unix ms) while trialing, else null. */
  trialEnd: number | null;
  /** ENG-745: the subscription's seat quantity (Stripe item quantity), at least 1. */
  seats: number;
  /**
   * ENG-751: the plan a Standard↔Fast switch left behind, kept until `keptUntil` (Unix ms): the
   * end of the period already paid. Both plans' capacity is usable while it holds. Null when none.
   */
  keptTier: PlanId | null;
  keptUntil: number | null;
}

/** One row of the subscriptions table (ENG-753). */
interface SubscriptionRow {
  rid: number;
  subscription_id: string;
  tier: string | null;
  state: string;
  period_end: number | null;
  cancel_at_period_end: number;
  seats: number | null;
  payment_failed: number;
  trialing: number | null;
  trial_end: number | null;
  kept_tier: string | null;
  kept_until: number | null;
  kept_seats: number | null;
  customer_id: string | null;
  /** ENG-1130: a higher tier Stripe's subscription is on but whose upgrade invoice is not paid yet. */
  pending_tier: string | null;
  created_at: number;
  state_at: number;
}

/** ENG-753: one subscription row as the account pages and admin views read it. */
export interface SubscriptionState {
  subscriptionId: string;
  tier: PlanId | null;
  state: "active" | "past_due" | "canceled";
  periodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  seats: number;
  paymentFailed: boolean;
  trialing: boolean;
  trialEnd: number | null;
  keptTier: PlanId | null;
  keptUntil: number | null;
  keptSeats: number | null;
  /** ENG-1130: the higher tier Stripe moved the subscription to, held until its upgrade invoice is paid. */
  pendingTier: PlanId | null;
  /** The Stripe customer this subscription belongs to (null when unknown, e.g. an old row). */
  customerId: string | null;
  createdAt: number;
  stateAt: number;
  /** ENG-1135: held for payment review at the first paid invoice (the plan grant is off). */
  reviewHeld: boolean;
}

/** The account's own settings on dl.new (docs/web-api-paid.md). */
export interface AccountSettings {
  /** At a model's weekly limit, move to DeepSeek while it has allowance (default on); off: a limit error. */
  fallback: boolean;
}

/** What `server_keys.format` says a key looks like: `dlk_<githubId>_…`, dl.new's `dl_sk_<account>_…`, or a management key `dl_mk_<account>_…`. */
export type KeyFormat = "dlk" | "dl_sk" | "dl_mk";

interface AccountRow {
  github_id: number;
  login: string;
  status: AccountStatus;
  is_admin: number;
  weekly_tokens: number | null;
  weekly_usd: number | null;
  week_start: number;
  used: number;
  /** This week's settled cost, both families. */
  cost_used: number;
  /** ... of which DeepSeek's. GPT-6's is the rest. */
  cost_used_deepseek: number;
  /** All-time free tokens (prompt with cached, plus completion) from the weekly allowance on the free plan: the trial's count. */
  trial_used: number;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS account (
     github_id     INTEGER PRIMARY KEY,
     login         TEXT NOT NULL,
     status        TEXT NOT NULL,
     is_admin      INTEGER NOT NULL,
     weekly_tokens INTEGER,
     weekly_usd    REAL,
     week_start    INTEGER NOT NULL,
     used          INTEGER NOT NULL,
     cost_used     REAL NOT NULL,
     created_at    INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS server_keys (
     id           TEXT PRIMARY KEY,
     name         TEXT NOT NULL UNIQUE,
     key_hash     TEXT NOT NULL,
     created_at   INTEGER NOT NULL,
     last_used_at INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS harness_keys (
     id         TEXT PRIMARY KEY,
     harness    TEXT NOT NULL,
     key_hash   TEXT NOT NULL,
     sid        TEXT,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS autopilot_keys (
     id         TEXT PRIMARY KEY,
     key_hash   TEXT NOT NULL,
     parent     TEXT,
     sid        TEXT,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS revoked_sessions (
     sid        TEXT PRIMARY KEY,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
     sid        TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS meta (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  // ENG-1135: subscriptions held for payment review at their first paid invoice. A held
  // subscription grants no plan (the account stays on Free) until Sina releases it.
  `CREATE TABLE IF NOT EXISTS payment_review_hold (
     subscription_id TEXT PRIMARY KEY,
     held            INTEGER NOT NULL DEFAULT 1,
     at              INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS reservations (
     id         TEXT PRIMARY KEY,
     amount     INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  // Stripe: the customer, the Pro subscription's state as the webhooks last said (state_at is
  // the newest event's Unix seconds, so an older event arriving late can't undo a newer one).
  `CREATE TABLE IF NOT EXISTS billing (
     k                    INTEGER PRIMARY KEY CHECK (k = 1),
     customer_id          TEXT,
     subscription_id      TEXT,
     pro_state            TEXT NOT NULL DEFAULT 'none',
     period_end           INTEGER,
     cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
     state_at             INTEGER NOT NULL DEFAULT 0
   )`,
  // Per pool per week: the tokens each model's allowance has spent. The account's `used` stays
  // the total, for the dollar cap and the dashboards.
  `CREATE TABLE IF NOT EXISTS pool_usage (
     week_start INTEGER NOT NULL,
     pool       TEXT NOT NULL,
     used       INTEGER NOT NULL,
     PRIMARY KEY (week_start, pool)
   ) WITHOUT ROWID`,
  // Per budget per week: every token processed (prompt with cached, plus completion), for display.
  `CREATE TABLE IF NOT EXISTS family_tokens (
     week_start INTEGER NOT NULL,
     family     TEXT NOT NULL,
     tokens     INTEGER NOT NULL,
     PRIMARY KEY (week_start, family)
   ) WITHOUT ROWID`,
  // Top-ups: tokens bought once, used after the weekly allowance runs out, until they expire.
  `CREATE TABLE IF NOT EXISTS topups (
     id         TEXT PRIMARY KEY,
     tokens     INTEGER NOT NULL,
     used       INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  // ENG-706 follow-up: try keys whose usage this account already took over (one row per key, so
  // a retried carry adds nothing twice).
  `CREATE TABLE IF NOT EXISTS try_carries (
     try_key_id TEXT PRIMARY KEY,
     at         INTEGER NOT NULL
   ) WITHOUT ROWID`,
  // ENG-753: every paid Stripe subscription on the account. billing stays the derived mirror of
  // the primary (oldest active/past_due) row so every single-row reader keeps working.
  `CREATE TABLE IF NOT EXISTS subscriptions (
     subscription_id      TEXT PRIMARY KEY,
     tier                 TEXT,
     state                TEXT NOT NULL DEFAULT 'none',
     period_end           INTEGER,
     cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
     seats                INTEGER NOT NULL DEFAULT 1,
     payment_failed       INTEGER NOT NULL DEFAULT 0,
     trialing             INTEGER NOT NULL DEFAULT 0,
     trial_end            INTEGER,
     kept_tier            TEXT,
     kept_until           INTEGER,
     kept_seats           INTEGER,
     customer_id          TEXT,
     pending_tier         TEXT,
     created_at           INTEGER NOT NULL DEFAULT 0,
     state_at             INTEGER NOT NULL DEFAULT 0
   )`,
];

/** ENG-1164: a finite non-negative floored integer, else null (invalid progress values are ignored). */
function progressInt(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export class AccountObject extends DurableObject<AccountEnv> {
  constructor(ctx: DurableObjectState, env: AccountEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
      for (const statement of KEY_SAFETY_SCHEMA) this.ctx.storage.sql.exec(statement);
      for (const statement of METER_SCHEMA) this.ctx.storage.sql.exec(statement);
      for (const statement of DEEPSEEK_TEST_SCHEMA) this.ctx.storage.sql.exec(statement);
      // The week's pro-rata upgrade extra (ENG-416): one row per week, reset with the plan budget.
      for (const statement of PLAN_EXTRA_SCHEMA) this.ctx.storage.sql.exec(statement);
      const extraColumns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('plan_extra')").toArray().map((column) => column.name);
      if (!extraColumns.includes("subscription_id")) this.ctx.storage.sql.exec("ALTER TABLE plan_extra ADD COLUMN subscription_id TEXT");
      migrateMeters(this.ctx.storage.sql);
      // Weeks recorded before budget_usage shipped read as planBudgetUsed computed them (ENG-428).
      backfillBudgetUsage(this.ctx.storage.sql);
      for (const statement of ACCOUNT_TRIAL_SCHEMA) this.ctx.storage.sql.exec(statement);
      for (const statement of ACCOUNT_NOTICE_SCHEMA) this.ctx.storage.sql.exec(statement);
      // Reservations made before billing were all against the weekly allowance, unpaid.
      const columns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('reservations')").toArray().map((column) => column.name);
      if (!columns.includes("source")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN source TEXT NOT NULL DEFAULT 'weekly'");
      if (!columns.includes("paid")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN paid INTEGER NOT NULL DEFAULT 0");
      // Reservations made before pools were all against the one model's allowance.
      if (!columns.includes("pool")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN pool TEXT NOT NULL DEFAULT 'luna'");
      // What an abandoned reservation is recorded and charged as: the provider and model that
      // were serving it, and the prompt's estimated size. Null on reservations made before.
      if (!columns.includes("provider")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN provider TEXT");
      if (!columns.includes("model")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN model TEXT");
      if (!columns.includes("prompt_estimate")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN prompt_estimate INTEGER");
      // The reservation's estimated cost in USD, held against the dollar cap while it is in
      // flight. Null on reservations made before (they count as nothing).
      if (!columns.includes("cost_estimate")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN cost_estimate REAL");
      // ENG-317: the reservation's real DeepSeek tokens, held against the plan's weekly cap while
      // it is in flight. 0 on reservations made before (they count as nothing).
      if (!columns.includes("cost_tokens")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN cost_tokens REAL NOT NULL DEFAULT 0");
      // ENG-514: admitted under the Plus/Max uncapped test, and the guard it was admitted with.
      if (!columns.includes("uncapped")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN uncapped INTEGER NOT NULL DEFAULT 0");
      if (!columns.includes("test_guard")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN test_guard REAL");
      // ENG-514 slice 2: the global stop-loss reservation this attempt was admitted under.
      if (!columns.includes("stop_loss_id")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN stop_loss_id TEXT");
      // ENG-514 slice 2: the plan's normal DeepSeek counted-token cap at admission, for the
      // stop-loss's incremental split (spend past the cap).
      if (!columns.includes("shadow_cap_counted")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN shadow_cap_counted INTEGER");
      // ENG-942: the API key that made the reservation, for its in-flight key-limit check.
      if (!columns.includes("key_id")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN key_id TEXT");
      // ENG-872: the Free lapse's start (Unix ms) when this reservation was admitted under the
      // lapse; null otherwise. Settle records it in the lapse meter and nowhere in the paid week.
      if (!columns.includes("lapse_start")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN lapse_start INTEGER");
      // ENG-1164: progress reported by the serving Worker while a request is in flight, so the
      // alarm sweep can record elapsed time, the stage at disconnect and the attempt timings on
      // the abandoned row it writes. Null on reservations made before (and on settled ones).
      if (!columns.includes("stage")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN stage TEXT");
      if (!columns.includes("last_seen_at")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN last_seen_at INTEGER");
      if (!columns.includes("attempt_index")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN attempt_index INTEGER");
      if (!columns.includes("attempt_start_ms")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN attempt_start_ms INTEGER");
      if (!columns.includes("headers_ms")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN headers_ms INTEGER");
      if (!columns.includes("first_content_ms")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN first_content_ms INTEGER");
      if (!columns.includes("last_content_ms")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN last_content_ms INTEGER");
      if (!columns.includes("attempt_end_ms")) this.ctx.storage.sql.exec("ALTER TABLE reservations ADD COLUMN attempt_end_ms INTEGER");
      // Dollar top-ups: `usd` is the usage dollars bought (null on a token top-up), `used_usd` what is spent.
      const topupColumns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('topups')").toArray().map((column) => column.name);
      if (!topupColumns.includes("usd")) this.ctx.storage.sql.exec("ALTER TABLE topups ADD COLUMN usd REAL");
      if (!topupColumns.includes("used_usd")) this.ctx.storage.sql.exec("ALTER TABLE topups ADD COLUMN used_usd REAL NOT NULL DEFAULT 0");
      // A top-up scoped to one model (an admin's token grant, ENG-95) only serves that model.
      // Kimi shares the DeepSeek family but costs about 27x more, so a grant must never pay it.
      // Null on the old top-ups, which were bought for any model.
      if (!topupColumns.includes("model")) this.ctx.storage.sql.exec("ALTER TABLE topups ADD COLUMN model TEXT");
      // A grant row (ENG-436) is sold in real tokens, stored as their counted room; the flag says so.
      if (!topupColumns.includes("real")) this.ctx.storage.sql.exec("ALTER TABLE topups ADD COLUMN real INTEGER NOT NULL DEFAULT 0");
      // Two weekly dollar budgets: DeepSeek's spend is kept apart; cost_used stays the total.
      // Spend from before this column counts as GPT-6's for the rest of that week.
      const accountColumns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('account')").toArray().map((column) => column.name);
      if (!accountColumns.includes("cost_used_deepseek")) this.ctx.storage.sql.exec("ALTER TABLE account ADD COLUMN cost_used_deepseek REAL NOT NULL DEFAULT 0");
      // The trial's count: free tokens (unpaid weekly usage) for the account's lifetime. It starts
      // at 0 for accounts from before it; only trial accounts (admitted at or after the cutoff) are held to it.
      // Key kinds (KEY_KINDS): every key made before them was a server key.
      const keyColumns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('server_keys')").toArray().map((column) => column.name);
      if (!keyColumns.includes("kind")) this.ctx.storage.sql.exec("ALTER TABLE server_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'server'");
      // The tool a tool key was last used from (a short name only, never a header as sent).
      if (!keyColumns.includes("last_tool")) this.ctx.storage.sql.exec("ALTER TABLE server_keys ADD COLUMN last_tool TEXT");
      // ENG-942: an optional weekly real-token limit per API key.
      if (!keyColumns.includes("weekly_limit")) this.ctx.storage.sql.exec("ALTER TABLE server_keys ADD COLUMN weekly_limit INTEGER");
      if (!accountColumns.includes("trial_used")) this.ctx.storage.sql.exec("ALTER TABLE account ADD COLUMN trial_used INTEGER NOT NULL DEFAULT 0");
      // Prompt and cached tokens the providers reported for this person, all time: their cached
      // share, which a request that ended without usage is estimated with. 0 for accounts from before.
      if (!accountColumns.includes("prompt_seen")) this.ctx.storage.sql.exec("ALTER TABLE account ADD COLUMN prompt_seen INTEGER NOT NULL DEFAULT 0");
      if (!accountColumns.includes("cached_seen")) this.ctx.storage.sql.exec("ALTER TABLE account ADD COLUMN cached_seen INTEGER NOT NULL DEFAULT 0");
      // dl.new's plans (docs/web-api-paid.md): the tier, a failed renewal, the first payment and its refund.
      const billingColumns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('billing')").toArray().map((column) => column.name);
      for (const [column, definition] of [["tier", "TEXT"], ["payment_failed", "INTEGER NOT NULL DEFAULT 0"], ["first_invoice_id", "TEXT"], ["first_paid_at", "INTEGER"], ["refunded_at", "INTEGER"], ["trialing", "INTEGER NOT NULL DEFAULT 0"], ["trial_end", "INTEGER"], ["seats", "INTEGER NOT NULL DEFAULT 1"], ["kept_tier", "TEXT"], ["kept_until", "INTEGER"]] as const) {
        if (!billingColumns.includes(column)) this.ctx.storage.sql.exec(`ALTER TABLE billing ADD COLUMN ${column} ${definition}`);
      }
      const subscriptionColumns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('subscriptions')").toArray().map((column) => column.name);
      if (!subscriptionColumns.includes("customer_id")) this.ctx.storage.sql.exec("ALTER TABLE subscriptions ADD COLUMN customer_id TEXT");
      // ENG-1130: the higher tier Stripe moved the subscription to but whose upgrade invoice isn't paid yet.
      if (!subscriptionColumns.includes("pending_tier")) this.ctx.storage.sql.exec("ALTER TABLE subscriptions ADD COLUMN pending_tier TEXT");
      // ENG-753: move a single-row billing state into subscriptions (idempotent: only while the
      // table has no rows), including ENG-751's kept plan on that subscription.
      this.#migrateSubscriptions();
      // dl.new's API keys (dl_sk_) live with the others; every key before them was a dlk_ key.
      if (!keyColumns.includes("format")) this.ctx.storage.sql.exec("ALTER TABLE server_keys ADD COLUMN format TEXT NOT NULL DEFAULT 'dlk'");
      if (!keyColumns.includes("hint")) this.ctx.storage.sql.exec("ALTER TABLE server_keys ADD COLUMN hint TEXT");
      // ENG-785/ENG-807: one-time move of the Standard DeepSeek model id from 1017 to 1214 in
      // every stored meter, reservation and top-up, so no week's usage or budget resets. It
      // merges rather than renames (both ids can hold rows for one key, see
      // model-id-migration.ts), and a failure never takes the object down: it is logged and
      // retried on the next call.
      this.#migrateModelId();
    });
  }

  /**
   * ENG-807/ENG-1185: the account half of the model-id merges (model-id-migration.ts): 1017 ->
   * 1214 for Standard DeepSeek, tencent/hy4-flash -> tencent/hy4.1-flash for Hy4.1 Flash. On the
   * first constructor before this shipped, rows may sit under both ids for one (week_start, model)
   * or (day, model) key, and a plain rename collided on the primary key and threw from
   * blockConcurrencyWhile. A failure here is logged and retried later (`#modelIdMigrationDue`),
   * never thrown: one bad row must not take every request down.
   */
  #migrateModelId(): void {
    const sql = this.ctx.storage.sql;
    try {
      for (const migration of MODEL_ID_MIGRATIONS) {
        // Rollback/deploy skew can write legacy rows after a previous successful merge.
        if (readMeta(sql, migration.marker) === "1" && !hasStoredModelId(sql, ACCOUNT_MODEL_COLUMNS, migration.oldId)) continue;
        this.ctx.storage.transactionSync(() => {
          migrateAccountModelId(sql, migration.oldId, migration.newId);
          writeMeta(sql, migration.marker, "1");
        });
      }
    } catch (error) {
      this.#modelIdMigrationDue = true;
      console.error("model id migration failed", error instanceof Error ? `${error.name}: ${error.message}` : "error");
    }
  }

  /** ENG-807: whether a failed 1017 → 1214 merge still has to be retried on this call. */
  #modelIdMigrationDue = false;

  /** Retries the merge after a constructor failure, once per call (never throws). */
  #retryModelIdMigration(): void {
    if (!this.#modelIdMigrationDue) return;
    this.#modelIdMigrationDue = false;
    this.#migrateModelId();
  }

  /** Creates the account on admission, or refreshes the login. A suspension stays. */

  /** Every table's rows, for the export (ENG-574). Read-only. */
  async exportData(): Promise<{ tables: TableDump }> {
    return { tables: exportTables(this.ctx.storage.sql) };
  }

  /**
   * One chunk of this object's tables, for the export (ENG-691): rows paged so no single RPC
   * return can grow past Cloudflare's 32 MiB limit. Read-only.
   */
  async exportChunk(cursor: ExportChunkCursor | null = null, limits: ExportPageLimits = {}): Promise<ExportChunk> {
    return buildExportChunk(this.ctx.storage.sql, tableNames(this.ctx.storage.sql), cursor, limits);
  }


  async activate(input: { githubId: number; login: string; isAdmin: boolean; now: number }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO account (github_id, login, status, is_admin, weekly_tokens, weekly_usd, week_start, used, cost_used, created_at)
       VALUES (?, ?, 'active', ?, NULL, NULL, ?, 0, 0, ?)
       ON CONFLICT(github_id) DO UPDATE SET login = excluded.login, is_admin = excluded.is_admin`,
      input.githubId,
      input.login,
      input.isAdmin ? 1 : 0,
      weekStart(input.now),
      input.now,
    );
  }

  /** The allowance for one pool (default: the shared Luna/DeepSeek one), with every pool's detail. */
  async allowance(now: number, limits: Limits, pool: Pool = "luna"): Promise<Allowance> {
    return this.#allowance(this.#current(now), now, limits, pool);
  }

  /**
   * Token top-up tokens this person can still spend: unexpired, unused, less what requests in
   * flight hold. 0 when there is none (an admin's grant is a top-up too). One SELECT pair, for the
   * Free plan's limits to let a granted account through without a full allowance.
   */
  async grantTokensLeft(now: number, options: { packs?: boolean } = {}): Promise<number> {
    return this.#topupRoom(DEEPSEEK_MODEL, now, options.packs !== false);
  }

  /**
   * Holds tokens for one request. The token cap is exact (the reservation covers the worst
   * case): the in-flight counted hold is the prompt estimated at the account's cached share (the
   * plan mix when unknown) plus the reserved output maxTokens. The dollar cap is the request's
   * family's budget (GPT-6 or DeepSeek): it counts what that family settled plus the estimated
   * cost of every weekly reservation of that family still in flight (`estimateCostUsd`): a
   * request whose estimate doesn't fit next to those is refused, so parallel requests can't run
   * past the cap together. A request with nothing else in flight still goes through while any
   * of the cap is left, so the week ends at the cap rather than an estimate short of it: the
   * overshoot is at most that one request. Settling or sweeping a reservation deletes it, which
   * releases its estimate.
   */
  async reserve(input: {
    pool?: Pool;
    promptEstimate: number;
    requestedMaxTokens: number | undefined;
    limits: Limits;
    now: number;
    /** The provider and model serving the request, for the record if it is abandoned. */
    provider?: Upstream;
    model?: string;
    /** A paid plan's meter: replaces the weekly pools, dollar budgets and top-ups for this request. */
    meter?: ReserveMeter;
    /**
     * ENG-317: the serving upstream's credit prices, for the plan-mix USD record the admin margin
     * view reads. The model object's own prices would be the wrong upstream's.
     */
    creditPrices?: TokenPrices;
    /** ENG-514 slice 2: the global stop-loss reservation this attempt was admitted under. */
    stopLossId?: string;
    /** ENG-514 slice 2: the plan's normal DeepSeek counted-token cap, for the incremental split. */
    shadowCapCounted?: number;
    /** ENG-942: the API key making the request, for its weekly real-token limit. */
    keyId?: string;
  }): Promise<ReserveResult> {
    // ENG-807: a 1017 → 1214 merge that failed at construction is retried here, never thrown.
    this.#retryModelIdMigration();
    // ENG-785: the old Standard DeepSeek id is a hidden alias of the 1214 model.
    const normalized = input.model !== undefined ? { ...input, model: canonicalModelId(input.model) } : input;
    const result = await this.#reserve(normalized);
    if (!result.ok) return result;
    // A personal notice due today (personal-notice.ts) rides on the reservation the request makes
    // anyway: only then does the request path call claimPersonalNotice. ENG-719: the admin-grant
    // notice rides the same way, behind a cheap meta flag so the request path skips the RPC when
    // no grant is pending.
    const extra: { noticeDue?: true; grantNoticeDue?: true } = {};
    if (accountNoticeDue(this.ctx.storage.sql, input.now)) extra.noticeDue = true;
    if (grantNoticeDue(this.ctx.storage.sql, input.now)) extra.grantNoticeDue = true;
    return extra.noticeDue || extra.grantNoticeDue ? { ...result, ...extra } : result;
  }

  async #reserve(input: Parameters<AccountObject["reserve"]>[0]): Promise<ReserveResult> {
    const pool = input.pool ?? "luna";
    const row = this.#current(input.now);
    const before = this.#allowance(row, input.now, input.limits, pool);
    if (!row) return { ok: false, code: "not_invited", allowance: before };
    if (row.status === "blocked") return { ok: false, code: "blocked", allowance: before };
    if (row.status === "suspended") return { ok: false, code: "suspended", allowance: before };
    // ENG-942: a key's own weekly real-token limit, checked before any source (allowance, plan
    // meter, top-up, credit) so it applies to every path and refuses only that key.
    if (input.keyId !== undefined) {
      const keyRow = this.ctx.storage.sql.exec<{ weekly_limit: number | null }>("SELECT weekly_limit FROM server_keys WHERE id = ?", input.keyId).toArray()[0];
      if (keyRow && keyRow.weekly_limit !== null) {
        const limit = keyRow.weekly_limit;
        const used = keyUsageThisWeek(this.ctx.storage.sql, input.now)[input.keyId]?.real ?? 0;
        // The limit is in real tokens, so each in-flight hold is its realistic prompt estimate
        // (what a request without usage is charged, ENG-412) plus its reserved output maxTokens:
        // parallel requests cannot slip past the key on output alone, and the prompt is not
        // counted twice over at the 2-bytes-per-token reservation estimate.
        const keyFlight = this.ctx.storage.sql.exec<{ prompt_estimate: number | null; amount: number }>("SELECT prompt_estimate, amount FROM reservations WHERE key_id = ? AND expires_at > ?", input.keyId, input.now).toArray();
        const km = modelById(input.model ?? DEFAULT_MODEL);
        const kcap = km?.family === "deepseek" ? Math.min(km.maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;
        const kmax = Math.max(0, Math.min(kcap, input.requestedMaxTokens !== undefined && input.requestedMaxTokens > 0 ? Math.floor(input.requestedMaxTokens) : kcap));
        const inFlightHold = keyFlight.reduce((sum, flightRow) => {
          const maxTokens = Math.max(0, flightRow.amount - Math.max(0, flightRow.prompt_estimate ?? 0));
          return sum + realisticPromptTokens(flightRow.prompt_estimate ?? 0) + maxTokens;
        }, 0);
        const own = realisticPromptTokens(input.promptEstimate) + kmax;
        if (used >= limit || (keyFlight.length > 0 && used + inFlightHold + own > limit)) {
          return { ok: false, code: "key_limit", keyId: input.keyId, limit, used, allowance: before };
        }
      }
    }
    if (input.meter) return this.#reserveOnMeter(row, before, pool, input as typeof input & { meter: ReserveMeter });
    // The weekly allowance first (free or Pro), then top-ups.
    const family = familyOfPool(pool);
    const spendReached = before.usdPerWeek !== null && before.spentUsdThisWeek >= before.usdPerWeek;
    // On the free plan, a trial account's weekly room is also held to what its trial has left.
    const trial = before.plan === "free" ? before.trial : null;
    const weeklyRoom = spendReached || (before.plan === "free" && input.limits.freeBlocked) ? 0 : Math.min(before.remaining ?? Number.MAX_SAFE_INTEGER, trial ? trial.remaining : Number.MAX_SAFE_INTEGER);
    const model = modelById(input.model ?? DEFAULT_MODEL);
    const estimate = (maxTokens: number) =>
      model ? estimateCostUsd(input.promptEstimate, maxTokens, model.prices) : ((Math.max(0, input.promptEstimate) + maxTokens) * FALLBACK_USD_PER_MILLION_TOKENS) / 1_000_000;
    let source: Source = "weekly";
    const outputCap = model?.family === "deepseek" ? Math.min(model.maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;
    let plan = planReservation(input.promptEstimate, input.requestedMaxTokens, weeklyRoom, outputCap);
    let spendFull = false;
    if (plan && before.usdPerWeek !== null) {
      const inFlight = this.#inFlight("weekly", family);
      spendFull = inFlight.count > 0 && before.spentUsdThisWeek + inFlight.usd + estimate(plan.maxTokens) > before.usdPerWeek;
      if (spendFull) plan = undefined;
    }
    // ENG-52: a family budget of exactly zero means that family is off on this path, not spent. A
    // positive cap that is used up keeps today's behavior: a top-up or credit may still serve it.
    const familyOff = before.budgets[family].usdPerWeek !== null && before.budgets[family].usdPerWeek <= 0;
    if (!plan && !familyOff) {
      // Token top-ups next. A scoped one (an admin's grant) serves only its model; the old
      // unscoped ones serve any model. Neither serves a family that is off (above).
      source = "topup";
      plan = planReservation(input.promptEstimate, input.requestedMaxTokens, this.#topupRoom(input.model ?? DEFAULT_MODEL, input.now), outputCap);
    }
    if (!plan && !familyOff) {
      // Dollar top-ups last, held like the dollar caps: what is spent plus the estimates in flight.
      // With nothing else in flight a request goes through while any of the balance is left.
      const credit = this.#creditLeft(input.now);
      const inFlight = this.#inFlight("credit");
      const wanted = planReservation(input.promptEstimate, input.requestedMaxTokens, Number.MAX_SAFE_INTEGER, outputCap);
      if (wanted && credit > 0 && (inFlight.count === 0 || inFlight.usd + estimate(wanted.maxTokens) <= credit)) {
        source = "credit";
        plan = wanted;
      }
    }
    if (!plan) {
      // The trial is what stops it: it is the same for every model, so no other model can help.
      if (trial && !input.limits.freeBlocked && !planReservation(input.promptEstimate, input.requestedMaxTokens, trial.remaining, outputCap)) {
        return { ok: false, code: "trial_ended", allowance: before, trial };
      }
      // Whether DeepSeek's week still has room, so a GPT-6 refusal can point there instead of a dead end.
      const deepseek = family === "gpt6" && !(before.plan === "free" && input.limits.freeBlocked) ? this.#allowance(row, input.now, input.limits, "deepseek") : undefined;
      const deepseekLeft = deepseek !== undefined && (deepseek.remaining === null || deepseek.remaining > 0);
      return { ok: false, code: "quota_exceeded", reason: spendReached || spendFull ? "spend" : "tokens", allowance: before, family, deepseekLeft };
    }
    const paid = source !== "weekly" || before.plan === "pro";
    const reservationId = crypto.randomUUID();
    const expiresAt = input.now + RESERVATION_TTL_MS;
    this.ctx.storage.sql.exec(
      "INSERT INTO reservations (id, amount, created_at, expires_at, source, paid, pool, provider, model, prompt_estimate, cost_estimate, stop_loss_id, shadow_cap_counted, key_id, stage, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL)",
      reservationId,
      plan.amount,
      input.now,
      expiresAt,
      source,
      paid ? 1 : 0,
      pool,
      input.provider ?? null,
      input.model ?? null,
      Math.max(0, Math.round(input.promptEstimate)),
      estimate(plan.maxTokens),
      input.stopLossId ?? null,
      input.shadowCapCounted ?? null,
      input.keyId ?? null,
    );
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > expiresAt) await this.ctx.storage.setAlarm(expiresAt);
    return { ok: true, reservationId, amount: plan.amount, maxTokens: plan.maxTokens, source, paid, allowance: this.#allowance(row, input.now, input.limits, pool) };
  }

  /**
   * A request held to a paid plan's meter. With nothing else in flight on the model it goes
   * through while any of the limit is left (the week ends at the limit, overshooting by at most
   * that one request, like the dollar caps); with others in flight, only when their counted
   * holds (each reservation's prompt estimated at the account's cached share, the plan mix when
   * unknown, plus its reserved output maxTokens) plus its own still fit. The output cap is the
   * model's own, never clamped by a pool.
   */
  async #reserveOnMeter(
    row: AccountRow,
    before: Allowance,
    pool: Pool,
    input: { promptEstimate: number; requestedMaxTokens: number | undefined; now: number; provider?: Upstream; model?: string; meter: ReserveMeter; limits: Limits; stopLossId?: string; shadowCapCounted?: number; keyId?: string },
  ): Promise<ReserveResult> {
    const { meter } = input;
    const sql = this.ctx.storage.sql;
    // ENG-514: an experimental DeepSeek reservation is admitted only while the account is still
    // uncapped and under its weekly provider-dollar guard. Once the guard is reached the account
    // is latched back onto the shadow meter for the rest of the UTC week.
    let uncappedDeepseek = false;
    if (meter.test !== undefined && meter.kind === "tokens" && (input.model ?? meter.model) === DEEPSEEK_MODEL) {
      const latchGuard = deepseekTestLatchGuard(sql, input.now);
      const latchedForPlan = latchGuard > 0 && meter.test.guardUsd <= latchGuard;
      if (!latchedForPlan) {
        if (deepseekTestSpendThisWeek(sql, input.now) < meter.test.guardUsd) uncappedDeepseek = true;
        else latchDeepseekTest(sql, input.now, meter.test.guardUsd);
      }
    }
    const model = modelById(input.model ?? meter.model);
    // ENG-872: a request served under the Free lapse is held to (and recorded in) the lapse meter
    // alone; its in-flight reservations are separate from the plan week's.
    const lapseStart = meter.lapseStart ?? null;
    const share = this.#cachedShareOrUndefined(row.github_id);
    // ENG-1119: a capped DeepSeek reservation (post-latch, or any standard account) leaves out
    // uncapped-test attempts still in flight: they never draw the plan meter.
    const flight = inFlightOn(sql, meter.model, share, meter.cachedTokenWeight, lapseStart, meter.kind === "tokens" && !uncappedDeepseek);
    const outputCap = model?.family === "deepseek" ? Math.min(model.maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;
    const plan = planReservation(input.promptEstimate, input.requestedMaxTokens, Number.MAX_SAFE_INTEGER, outputCap)!;
    const cost = model ? estimateCostUsd(input.promptEstimate, plan.maxTokens, model.prices) : ((Math.max(0, input.promptEstimate) + plan.maxTokens) * FALLBACK_USD_PER_MILLION_TOKENS) / 1_000_000;
    const rawUsed = meter.kind === "bonus" ? bonusUsdThisWeek(sql, input.now) : meter.kind === "trial" ? (readAccountTrial(sql, input.now)?.counted ?? Number.MAX_SAFE_INTEGER) : lapseStart !== null ? lapseCountedThisWeek(sql, lapseStart, meter.model, input.now) : countedThisWeek(sql, meter.model, input.now);
    const exemptCounted = meter.kind === "tokens" && lapseStart === null && meter.model === DEEPSEEK_MODEL ? Math.max(0, meter.exemptCounted ?? 0) : 0;
    const used = Math.max(0, rawUsed - exemptCounted);
    const inFlight = meter.kind === "bonus" ? flight.usd : flight.counted;
    const own = meter.kind === "bonus" ? cost : expectedCounted(input.promptEstimate, share ?? PLAN_CACHED_SHARE, meter.cachedTokenWeight) + plan.maxTokens;
    // The plan's one weekly budget (ENG-281): everything this person drew this week, at each
    // model's rate, against one cap. Nothing in flight on the model: it goes through while any
    // of the budget is left (the one-request overshoot the per-model caps also allow); else only
    // when its own draw still fits. Only the models with a rate spend it: Kimi K3.1 is outside
    // the budget (ENG-310), so a Kimi reservation is held to its own meter alone and never
    // reserves against, or is refused by, the budget.
    const budget = meter.budget !== undefined && Object.hasOwn(meter.budget.rates, meter.model) ? meter.budget : undefined;
    // ENG-1119: the settled draw comes from budget_usage (drawn at the asked model's rate, the same
    // basis its units and the exempt units are in), else from the served counted rows.
    const budgetDrawn = budgetUsageUnits(sql, input.now);
    const drawn = budget === undefined ? 0 : budgetDrawn !== undefined ? budgetDrawn / BUDGET_UNITS : Object.entries(budget.rates).reduce((sum, [budgetModel, rate]) => sum + countedThisWeek(sql, budgetModel, input.now) * rate, 0);
    const ownDrawn = own * (budget?.rates[meter.model] ?? 1);
    const budgetFits = budget === undefined || (flight.count === 0 ? drawn < budget.units : drawn + ownDrawn <= budget.units);
    // The plan's weekly real-token guard (ENG-317): the week's settled real DeepSeek tokens, plus
    // every weekly reservation in flight and this request's own estimate, against the plan's fixed
    // cap. It applies only to the served model: a reservation whose served model is DeepSeek counts
    // and can be refused; Kimi, Hy4 and GLM are gated by their own meters and the shared budget.
    const servingModel = input.model ?? meter.model;
    const costGuard = meter.kind === "tokens" && servingModel === DEEPSEEK_MODEL ? meter.cost : undefined;
    const guardMode = uncappedDeepseek ? "observe" : costGuard?.mode;
    const usedCostTokens = planCostThisWeek(sql, input.now).realTokens;
    const planFlight = sql.exec<{ n: number; tokens: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(cost_tokens),0) AS tokens FROM reservations WHERE source = 'weekly' AND lapse_start IS NULL").toArray()[0]!;
    const ownCostTokens = costGuard === undefined ? 0 : Math.max(0, input.promptEstimate) + Math.min(Math.max(0, plan.maxTokens), ESTIMATE_OUTPUT_TOKENS);
    const costOver = costGuard !== undefined && (usedCostTokens >= costGuard.limitRealTokens || (planFlight.n > 0 && usedCostTokens + planFlight.tokens + ownCostTokens > costGuard.limitRealTokens));
    // The counted meter and the shared budget are the lower guards: a request they refuse is
    // refused by them, whatever the real-token guard would also say. Only a request they would
    // admit can be refused for cost, so the cost guard is never the reason for a refusal the
    // counted/budget guard already makes.
    const meterFits = uncappedDeepseek || (used < meter.limit && (flight.count === 0 || used + inFlight + own <= meter.limit) && budgetFits);
    // Observe never refuses, so a would-stop is counted as soon as the week is over the cap, but
    // only where the cost guard is the binding reason: a request the counted meter already refuses
    // is not a would-stop. Enforce counts a stop only where it actually refuses (below), never for
    // a request a grant or a top-up then serves.
    if (costOver && guardMode === "observe" && meterFits) recordCostGuard(sql, input.now, costGuard.plan, false);
    const costFits = !costOver || guardMode === "observe";
    const fits = meterFits && costFits;
    const expiresAt = input.now + RESERVATION_TTL_MS;
    if (!fits) {
      // The plan's meter is full (the Free plan's week, a paid plan's model). An admin's token
      // grant still serves, charged to the top-up, not to the plan's week: a burner is never
      // stopped by a limit an admin has already decided to lift. The DeepSeek model only (a
      // grant is counted at DeepSeek's plan mix; Kimi shares its family but costs ~27x more), and
      // only for a token meter: a trial's own programme and the GPT-6 bonus's dollars are
      // decided elsewhere.
      const family = familyOfPool(pool);
      const serving = input.model ?? meter.model;
      const familyOff = before.budgets[family].usdPerWeek !== null && before.budgets[family].usdPerWeek <= 0;
      const topup = serving === DEEPSEEK_MODEL && !familyOff && meter.kind === "tokens" ? planReservation(input.promptEstimate, input.requestedMaxTokens, this.#topupRoom(DEEPSEEK_MODEL, input.now), outputCap) : undefined;
      if (!topup) {
        // The plan's week reached its real-token cap (ENG-317): say so, so the caller refuses with
        // the cost message instead of retrying or falling back. This is the only place enforce
        // refuses for cost, so it is the only place a stop is counted.
        if (costOver && meterFits && costGuard !== undefined && guardMode === "enforce") {
          recordCostGuard(sql, input.now, costGuard.plan, true);
          return { ok: false, code: "plan_limit", meter, used, allowance: before, cost: true };
        }
        return { ok: false, code: "plan_limit", meter, used, allowance: before };
      }
      const topupId = crypto.randomUUID();
      // Its own estimate at the grant's smaller output cap (the row's cost_estimate is not read
      // for top-ups, but the reservation should describe itself as it is).
      const topupCost = model ? estimateCostUsd(input.promptEstimate, topup.maxTokens, model.prices) : ((Math.max(0, input.promptEstimate) + topup.maxTokens) * FALLBACK_USD_PER_MILLION_TOKENS) / 1_000_000;
      sql.exec(
        "INSERT INTO reservations (id, amount, created_at, expires_at, source, paid, pool, provider, model, prompt_estimate, cost_estimate, cost_tokens, uncapped, test_guard, stop_loss_id, shadow_cap_counted, key_id, stage, last_seen_at) VALUES (?, ?, ?, ?, 'topup', 1, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, NULL, ?, 'reserved', NULL)",
        topupId,
        topup.amount,
        input.now,
        expiresAt,
        pool,
        input.provider ?? null,
        input.model ?? meter.model,
        Math.max(0, Math.round(input.promptEstimate)),
        topupCost,
        input.keyId ?? null,
      );
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > expiresAt) await this.ctx.storage.setAlarm(expiresAt);
      return { ok: true, reservationId: topupId, amount: topup.amount, maxTokens: topup.maxTokens, source: "topup", paid: true, allowance: this.#allowance(row, input.now, input.limits, pool) };
    }
    const reservationId = crypto.randomUUID();
    sql.exec(
      "INSERT INTO reservations (id, amount, created_at, expires_at, source, paid, pool, provider, model, prompt_estimate, cost_estimate, cost_tokens, uncapped, test_guard, stop_loss_id, shadow_cap_counted, key_id, lapse_start, stage, last_seen_at) VALUES (?, ?, ?, ?, 'weekly', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL)",
      reservationId,
      plan.amount,
      input.now,
      expiresAt,
      pool,
      input.provider ?? null,
      input.model ?? meter.model,
      Math.max(0, Math.round(input.promptEstimate)),
      cost,
      // cost_estimate is the dollar cap's in-flight estimate (unchanged); cost_tokens is the real
      // DeepSeek tokens the weekly real-token guard holds while this request is in flight (ENG-317).
      ownCostTokens,
      uncappedDeepseek ? 1 : 0,
      uncappedDeepseek ? meter.test!.guardUsd : null,
      input.stopLossId ?? null,
      input.shadowCapCounted ?? null,
      input.keyId ?? null,
      lapseStart,
    );
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > expiresAt) await this.ctx.storage.setAlarm(expiresAt);
    return { ok: true, reservationId, amount: plan.amount, maxTokens: plan.maxTokens, source: "weekly", paid: true, allowance: before };
  }

  // ─── Paid plans (plans.ts, plan-meter.ts) ─────────────────────────────────

  /**
   * The plan state and this week's meters for `models`. The tier is the subscription's plan
   * while it is on (`paidPlan`: billing's tier, set by the webhooks and the claim), else the one
   * `setPlanTier` stored, else Starter (dl Pro from before the three plans, open question 4);
   * "none" when not paying. The fallback setting is meta `plan_fallback` (`settings()`).
   * The first call that sees the account paying records when (the bonus's wait counts from it).
   * `config` (the live plan settings) lets the week's pro-rata upgrade extra (ENG-416) be
   * computed; without it the state carries no extra (the tier alone is enough for callers that
   * only need the plan).
   */
  async planState(now: number, models: readonly string[] = [], config?: PlanSettingsConfig & { cachedTokenWeight: number }): Promise<PlanState> {
    const sql = this.ctx.storage.sql;
    this.#current(now);
    const paying = this.#row() !== undefined && this.#plan(now) === "pro";
    // A team seat (ENG-189) is set by hand, not by billing: while it holds, its tier is the plan.
    const team = this.#teamSeat(now);
    // ENG-753: one grant per active/past_due subscription (each with its own seats) plus every
    // kept plan still inside its until. Expired/superseded kept plans are cleared on their row.
    const built = this.#planGrants(now, paying, team);
    if (built.cleared) this.#recomputeBillingMirror();
    const activeGrants = built.grants.filter((grant) => grant.kept !== true);
    const highest = highestPlanOf(activeGrants);
    const tier = team !== undefined ? team.tier : highest !== undefined ? highest : tierOf(paying, (await this.paidPlan(now)) ?? readMeta(sql, META.tier));
    // ENG-745: seats come from the highest active plan's grant; a team seat is per seat by its
    // tier alone, and a non-paying account has no seats.
    const topGrant = highest !== undefined ? activeGrants.find((grant) => grant.tier === highest) : undefined;
    const seats = team !== undefined ? 1 : topGrant !== undefined ? topGrant.seats : paying && tier !== "none" ? this.#billing().seats : 1;
    let paidSince: number | null = null;
    if (paying) {
      const stored = Number(readMeta(sql, META.paidSince));
      if (Number.isSafeInteger(stored) && stored > 0) paidSince = stored;
      else {
        paidSince = now;
        writeMeta(sql, META.paidSince, String(now));
      }
    }
    // ENG-872: during a Free lapse the counters are the lapse meter's (its own Free allowance),
    // never the paid week's; the paid week's meter stays the pre-lapse paid usage only.
    const lapseStart = this.#lapseStart(now);
    const counted: Record<string, number> = {};
    for (const model of models) counted[model] = lapseStart !== null ? lapseCountedThisWeek(sql, lapseStart, model, now) : countedThisWeek(sql, model, now);
    // ENG-753: the week's pro-rata extra belongs to the subscription that upgraded: computed for
    // that grant's tier and seats, so it survives when another plan is higher and applies to its
    // grant only (no subscription id on an old row: the target tier at the top seats).
    let extra: PlanExtra | undefined;
    if (config !== undefined && tier !== "none") {
      const extraRow = readPlanExtra(sql, now);
      if (extraRow !== undefined) {
        const upgraded = extraRow.subscription_id !== null ? built.grants.find((grant) => grant.subscriptionId === extraRow.subscription_id && grant.kept !== true) : undefined;
        const extraTier = upgraded !== undefined ? upgraded.tier : isPaidPlan(extraRow.target_tier) ? extraRow.target_tier : undefined;
        if (extraTier !== undefined && extraTier !== "none") extra = planExtraFor(extraRow, extraTier, withSeats(config, upgraded !== undefined ? upgraded.seats : seats));
      }
    }
    // ENG-751: a plan kept from a mid-period Standard↔Fast switch (none while not paying, or past
    // its end); a team seat holds its own single tier, so no kept plan then.
    const kept = team === undefined ? built.kept : undefined;
    return { tier, seats, plans: built.grants, paidSince, fallback: readMeta(sql, META.fallback) !== "off", counted, bonusUsd: bonusUsdThisWeek(sql, now), trial: this.#trialMeter(now, tier), converting: trialConverting(sql, now), freePlan: this.#onFreePlan() || this.#packOnEndedPlan(now) || lapseStart !== null, lapseStart, budgetDrawnUnits: budgetUsageUnits(sql, now), costTokensUsed: planCostThisWeek(sql, now).realTokens, cacheShare: weekCacheShare(sql, now), costUsdUsed: planCostThisWeek(sql, now).usd, deepseekTestSpendUsd: deepseekTestSpendThisWeek(sql, now), deepseekGuardLatched: deepseekTestLatched(sql, now), deepseekTestLatchGuardUsd: deepseekTestLatchGuard(sql, now), deepseekTestBudgetUnits: deepseekTestUsageThisWeek(sql, now).units, deepseekTestCounted: deepseekTestUsageThisWeek(sql, now).counted, ...(extra ? { extra } : {}), ...(team ? { team } : {}), ...(kept ? { kept } : {}) };
  }

  /** ENG-753: every subscription row, oldest first (rowid breaks a same-second tie). */
  #subscriptionRows(): SubscriptionRow[] {
    return this.ctx.storage.sql.exec<SubscriptionRow>("SELECT rowid AS rid, * FROM subscriptions ORDER BY created_at ASC, rid ASC").toArray();
  }

  /**
   * ENG-872: whether a past_due subscription that is still inside its retry window is in the
   * 3-day grace (plan on), or past it (account on Free while Stripe retries). A subscription
   * ending at its period end gets no grace, and one past RETRY_WINDOW_MS is over, so neither is
   * a dunning lapse.
   */
  #pastDuePhase(row: SubscriptionRow, now: number, firstPaidAt: number | null, trialKind: string | undefined): "grace" | "retrying" | "over" {
    const eligible = row.tier !== null && row.state === "past_due" && (firstPaidAt !== null || trialKind !== "card");
    if (!eligible) return "over";
    // A subscription set to end at its period end renews nothing (ENG-470): 0 grace, no retries.
    if (row.cancel_at_period_end === 1) return "over";
    if (row.period_end === null) return "grace";
    if (now < row.period_end + PRO_GRACE_MS) return "grace";
    if (now < row.period_end + RETRY_WINDOW_MS) return "retrying";
    return "over";
  }

  /** Whether one subscription row is paying now (same rules as the old single-row #plan). */
  #rowOn(row: SubscriptionRow, now: number, firstPaidAt: number | null, trialKind: string | undefined): boolean {
    // ENG-1135: a subscription held for payment review grants no plan (the account stays on Free).
    if (this.#reviewHeld(row.subscription_id)) return false;
    if (row.state === "active") {
      const grace = row.cancel_at_period_end === 1 ? 0 : PRO_GRACE_MS;
      return row.period_end === null || now < row.period_end + grace;
    }
    // ENG-872: past_due keeps the plan for the first 3 days only; after that the account is on
    // Free (see #pastDuePhase) while Stripe keeps retrying.
    return this.#pastDuePhase(row, now, firstPaidAt, trialKind) === "grace";
  }

  /**
   * ENG-872: the start (Unix ms) of the account's Free lapse while Stripe retries a failed
   * renewal — the retrying subscription's 3-day grace end — or null when not lapsed. The lapse
   * meter is keyed by it, so a new lapse always starts its Free allowance fresh.
   */
  #lapseStart(now: number): number | null {
    // ENG-872: the lapse is account-level. While any subscription row is on (including its own
    // grace) or a team seat holds, the account is paid, never on the Free lapse: another
    // subscription retrying past its grace must not turn a paying account's meters into the
    // lapse counter.
    if (this.#teamSeat(now) !== undefined) return null;
    const rows = this.#subscriptionRows();
    if (rows.length > 0) {
      const firstPaidAt = this.#billing().firstPaidAt;
      const trialKind = readAccountTrial(this.ctx.storage.sql, now)?.kind;
      if (rows.some((row) => this.#rowOn(row, now, firstPaidAt, trialKind))) return null;
      let start: number | null = null;
      for (const row of rows) {
        if (this.#pastDuePhase(row, now, firstPaidAt, trialKind) !== "retrying" || row.period_end === null) continue;
        const at = row.period_end + PRO_GRACE_MS;
        if (start === null || at < start) start = at;
      }
      return start;
    }
    const billing = this.#billing();
    const pastDueEligible = billing.tier !== null && billing.proState === "past_due" && (billing.firstPaidAt !== null || readAccountTrial(this.ctx.storage.sql, now)?.kind !== "card");
    if (!pastDueEligible || billing.cancelAtPeriodEnd || billing.periodEnd === null) return null;
    const start = billing.periodEnd + PRO_GRACE_MS;
    return now >= start && now < billing.periodEnd + RETRY_WINDOW_MS ? start : null;
  }

  /** ENG-872: the account has lapsed to the Free plan while Stripe retries a failed renewal. */
  #lapsedToFree(now: number): boolean {
    return this.#lapseStart(now) !== null;
  }

  /** ENG-1003: whether a past_due subscription holds the paid plan right now (the ENG-872 grace, same rule as #rowOn): false for a card trial whose first charge failed. */
  async pastDueGraceHolds(subscriptionId: string, now: number): Promise<boolean> {
    const row = this.#subscriptionRows().find((r) => r.subscription_id === subscriptionId);
    if (row === undefined) return false;
    return this.#rowOn(row, now, this.#billing().firstPaidAt, readAccountTrial(this.ctx.storage.sql, now)?.kind);
  }

  /**
   * ENG-1003: the day-2 renewal downgrade notice: when a failed renewal (a past_due row) will
   * lapse the account to Free within the next 24 hours — the last on row's grace ends — and no
   * other row or team seat keeps the paid plan on. Returns the grace end (Unix ms), the
   * past_due subscription it comes from and the highest on tier; null when there is no such
   * lapse. This is the ENG-872 3-day grace (PRO_GRACE_MS) the downgrade email is keyed on.
   */
  async renewalDowngradeNotice(now: number): Promise<{ subscriptionId: string; downgradeAt: number; tier: PlanId | null } | null> {
    if (this.#teamSeat(now) !== undefined) return null;
    const rows = this.#subscriptionRows();
    if (rows.length === 0) return null;
    const firstPaidAt = this.#billing().firstPaidAt;
    const trialKind = readAccountTrial(this.ctx.storage.sql, now)?.kind;
    let dunningId: string | null = null;
    let downgradeAt: number | null = null;
    const onTiers: PaidPlan[] = [];
    for (const row of rows) {
      if (row.state === "past_due" && row.tier !== null && (firstPaidAt !== null || trialKind !== "card") && row.cancel_at_period_end !== 1) dunningId = row.subscription_id;
      if (!this.#rowOn(row, now, firstPaidAt, trialKind)) continue;
      if (isPaidPlan(row.tier)) onTiers.push(row.tier);
      const grace = row.state === "active" && row.cancel_at_period_end === 1 ? 0 : PRO_GRACE_MS;
      const end = row.period_end === null ? null : row.period_end + grace;
      if (end !== null && (downgradeAt === null || end > downgradeAt)) downgradeAt = end;
    }
    if (dunningId === null || downgradeAt === null) return null;
    if (now < downgradeAt - DAY_MS || now >= downgradeAt) return null;
    const highest = highestPlanOf(onTiers.map((tier) => ({ tier, seats: 1 })));
    return { subscriptionId: dunningId, downgradeAt, tier: isPaidPlan(highest) ? highest : null };
  }

  /**
   * ENG-753: the plan grants from the subscription rows. Every active/past_due subscription makes
   * one grant (scaled by its own seats); a kept plan inside its kept_until adds a second. Expired,
   * superseded or inactive-row kept plans are cleared (cleared tells planState to refresh billing).
   */
  #planGrants(now: number, paying: boolean, team: { id: string; tier: TeamTier; until: number | null } | undefined): { grants: PlanGrant[]; kept?: { tier: PaidPlan; until: number }; cleared: boolean } {
    const sql = this.ctx.storage.sql;
    if (team !== undefined) return { grants: [{ tier: team.tier, seats: 1 }], cleared: false };
    const rows = this.#subscriptionRows();
    if (rows.length === 0) return { grants: [], cleared: false };
    const firstPaidAt = this.#billing().firstPaidAt;
    const trialKind = readAccountTrial(sql, now)?.kind;
    const stored = readMeta(sql, META.tier);
    const fallbackTier: PaidPlan = isPaidPlan(stored) ? stored : "starter";
    const grants: PlanGrant[] = [];
    let kept: { tier: PaidPlan; until: number } | undefined;
    let cleared = false;
    const clearKept = (subscriptionId: string) => {
      sql.exec("UPDATE subscriptions SET kept_tier = NULL, kept_until = NULL, kept_seats = NULL WHERE subscription_id = ?", subscriptionId);
      cleared = true;
    };
    for (const row of rows) {
      const on = paying && this.#rowOn(row, now, firstPaidAt, trialKind);
      if (!on) {
        if (row.kept_tier !== null || row.kept_until !== null || row.kept_seats !== null) clearKept(row.subscription_id);
        continue;
      }
      const tier: PaidPlan = isPaidPlan(row.tier) ? row.tier : fallbackTier;
      const seats = normalizeSeats(row.seats);
      grants.push({ tier, seats, subscriptionId: row.subscription_id });
      if (isPaidPlan(row.kept_tier) && typeof row.kept_until === "number" && Number.isSafeInteger(row.kept_until)) {
        if (now >= row.kept_until || row.kept_tier === tier) {
          clearKept(row.subscription_id);
        } else {
          const keptSeats = typeof row.kept_seats === "number" && Number.isFinite(row.kept_seats) && row.kept_seats >= 1 ? Math.trunc(row.kept_seats) : seats;
          grants.push({ tier: row.kept_tier, seats: keptSeats, subscriptionId: row.subscription_id, kept: true, until: row.kept_until });
          if (kept === undefined) kept = { tier: row.kept_tier, until: row.kept_until };
        }
      }
    }
    return { grants, ...(kept ? { kept } : {}), cleared };
  }

  /** ENG-753: moves a single-row billing state into subscriptions once (only while the table is empty). */
  #migrateSubscriptions(): void {
    const sql = this.ctx.storage.sql;
    const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM subscriptions").toArray()[0]?.n ?? 0;
    if (count > 0) return;
    const row = sql.exec<{
      subscription_id: string | null;
      pro_state: string;
      period_end: number | null;
      cancel_at_period_end: number;
      state_at: number;
      tier: string | null;
      payment_failed: number | null;
      trialing: number | null;
      trial_end: number | null;
      seats: number | null;
      kept_tier: string | null;
      kept_until: number | null;
      customer_id: string | null;
    }>("SELECT * FROM billing WHERE k = 1").toArray()[0];
    if (!row?.subscription_id) return;
    const seats = normalizeSeats(row.seats ?? 1);
    sql.exec(
      `INSERT INTO subscriptions (subscription_id, tier, state, period_end, cancel_at_period_end, seats, payment_failed, trialing, trial_end, kept_tier, kept_until, kept_seats, customer_id, created_at, state_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      row.subscription_id,
      row.tier,
      row.pro_state,
      row.period_end,
      row.cancel_at_period_end ? 1 : 0,
      seats,
      row.payment_failed ? 1 : 0,
      row.trialing ? 1 : 0,
      row.trial_end,
      isPaidPlan(row.kept_tier) ? row.kept_tier : null,
      typeof row.kept_until === "number" && Number.isSafeInteger(row.kept_until) ? row.kept_until : null,
      seats,
      row.customer_id ?? null,
      row.state_at ?? 0,
    );
  }

  /**
   * ENG-753: recomputes billing's subscription fields as a mirror of the primary subscription:
   * the oldest active/past_due row (lowest created_at), else the most recently canceled row (the
   * ended-plan state as before). Account-level fields (customer, first invoice, refunded_at) stay.
   */
  #recomputeBillingMirror(): void {
    const sql = this.ctx.storage.sql;
    const rows = this.#subscriptionRows();
    // ENG-1135: a subscription held for payment review is not a paying plan: it stays out of the
    // billing mirror (single-row readers see no plan / a canceled one) until it is released.
    const unheld = rows.filter((row) => !this.#reviewHeld(row.subscription_id));
    const active = unheld.filter((row) => row.state === "active" || row.state === "past_due");
    const primary = active[0] ?? [...unheld].sort((a, b) => b.state_at - a.state_at || b.rid - a.rid)[0];
    if (primary === undefined) {
      sql.exec(
        `INSERT INTO billing (k, subscription_id, pro_state, period_end, cancel_at_period_end, tier, seats, kept_tier, kept_until, trialing, trial_end, payment_failed, state_at)
         VALUES (1, NULL, 'none', NULL, 0, NULL, 1, NULL, NULL, 0, NULL, 0, 0)
         ON CONFLICT(k) DO UPDATE SET subscription_id = NULL, pro_state = 'none', period_end = NULL, cancel_at_period_end = 0, tier = NULL, seats = 1, kept_tier = NULL, kept_until = NULL, trialing = 0, trial_end = NULL, payment_failed = 0, state_at = 0`,
      );
      return;
    }
    sql.exec(
      `INSERT INTO billing (k, subscription_id, pro_state, period_end, cancel_at_period_end, tier, seats, kept_tier, kept_until, trialing, trial_end, payment_failed, state_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET subscription_id = excluded.subscription_id, pro_state = excluded.pro_state, period_end = excluded.period_end,
         cancel_at_period_end = excluded.cancel_at_period_end, tier = excluded.tier, seats = excluded.seats, kept_tier = excluded.kept_tier,
         kept_until = excluded.kept_until, trialing = excluded.trialing, trial_end = excluded.trial_end, payment_failed = excluded.payment_failed,
         state_at = excluded.state_at`,
      primary.subscription_id,
      primary.state,
      primary.period_end,
      primary.cancel_at_period_end ? 1 : 0,
      primary.tier,
      normalizeSeats(primary.seats),
      isPaidPlan(primary.kept_tier) ? primary.kept_tier : null,
      typeof primary.kept_until === "number" && Number.isSafeInteger(primary.kept_until) ? primary.kept_until : null,
      primary.trialing ? 1 : 0,
      primary.trial_end,
      primary.payment_failed ? 1 : 0,
      primary.state_at,
    );
  }

  /** Whether this account number has ever signed in (an empty object is not an account). */
  async exists(): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM account LIMIT 1").toArray().length > 0;
  }

  /**
   * The account's active team seat (ENG-189), or undefined: meta `team_tier` when it names a team
   * tier. A `team_until` at or before `now` ends the seat (its meta is cleared) and the account
   * falls back to its own plan. The id is "" when the seat has none.
   */
  #teamSeat(now: number): { id: string; tier: TeamTier; until: number | null } | undefined {
    const sql = this.ctx.storage.sql;
    const stored = readMeta(sql, META.teamTier);
    if (!isTeamTier(stored)) return undefined;
    const untilRaw = readMeta(sql, META.teamUntil);
    const until = untilRaw !== undefined && Number.isSafeInteger(Number(untilRaw)) ? Number(untilRaw) : null;
    if (until !== null && now >= until) {
      writeMeta(sql, META.teamId, undefined);
      writeMeta(sql, META.teamTier, undefined);
      writeMeta(sql, META.teamUntil, undefined);
      return undefined;
    }
    return { id: readMeta(sql, META.teamId) ?? "", tier: stored, until };
  }

  /**
   * The free trial requests are held to: a card trial only while the subscription is on (its
   * tier) and Stripe still says trialing; a no-card trial while the account has no plan.
   */
  #trialMeter(now: number, tier: PlanTier): TrialMeter | null {
    const trial = readAccountTrial(this.ctx.storage.sql, now);
    if (!trial) return null;
    if (trial.kind === "card") return tier !== "none" && this.#billing().trialing ? trial : trial.active ? { ...trial, active: false } : trial;
    // A plan replaces a no-card trial.
    return tier === "none" ? trial : null;
  }

  // ─── Free trials (trials.ts) ──────────────────────────────────────────────

  /** Starts the account's trial (idempotent for the same card subscription). True when it started now. */
  async startTrial(input: { kind: TrialKind; limit: number; realLimit: number; startedAt: number; endsAt: number | null; plan?: string | null; subscriptionId?: string | null; promoCoupon?: string | null }): Promise<boolean> {
    return startAccountTrial(this.ctx.storage.sql, input);
  }

  /** The trial as stored (whatever the plan), or null. */
  async trial(now: number): Promise<TrialMeter | null> {
    return readAccountTrial(this.ctx.storage.sql, now);
  }

  /** Ends the open trial; true when this call ended it. */
  async endTrial(input: { reason: TrialEndReason; at: number; subscriptionId?: string }): Promise<boolean> {
    return endAccountTrial(this.ctx.storage.sql, input);
  }

  /** The 80% notice, once per trial. */
  async claimTrialWarning(): Promise<boolean> {
    return claimTrialWarning(this.ctx.storage.sql);
  }

  /** One caller at a time ends a used card trial in Stripe. */
  async claimTrialConversion(now: number): Promise<boolean> {
    return claimTrialConversion(this.ctx.storage.sql, now);
  }

  /** Lets the next caller try again; `declinedAt`: Stripe declined the first real charge then. */
  async releaseTrialConversion(declinedAt?: number): Promise<void> {
    releaseTrialConversion(this.ctx.storage.sql, declinedAt);
  }

  /**
   * Whether the account may use its keys now without a plan: an open no-card trial (trials.ts)
   * or the Free plan (free-plan.ts). ENG-872: a paid account in its Free lapse (a failed renewal
   * Stripe is still retrying, past the 3-day grace) counts as on Free here too, so CLI sign-in
   * approval, key creation and key listing treat it as Free.
   */
  async trialAccess(now: number): Promise<boolean> {
    return this.#noCardTrialOpen(now) || this.#onFreePlan() || this.#lapsedToFree(now);
  }

  /** ENG-872: whether the account is on the Free plan because a failed renewal is being retried (past the 3-day grace). */
  async lapsedFree(now: number): Promise<boolean> {
    return this.#lapsedToFree(now);
  }

  /** Puts the account on dl.new's Free plan (free-plan.ts); true when this call did. */
  async startFreePlan(now: number): Promise<boolean> {
    return this.#startFreePlan(now);
  }

  /** The Free plan's one write, shared by startFreePlan and endTeamSeat (ENG-189). */
  #startFreePlan(now: number): boolean {
    if (this.#onFreePlan()) return false;
    writeMeta(this.ctx.storage.sql, META.freePlan, String(now));
    return true;
  }

  /**
   * Puts this account on a team tier (ENG-189, admin manual set-up): its own meters now enforce
   * the team's per-seat limits. Clears any end date, so the seat holds until it is ended.
   */
  async setTeamSeat(input: { teamId: string; tier: TeamTier }): Promise<void> {
    const sql = this.ctx.storage.sql;
    writeMeta(sql, META.teamId, input.teamId);
    writeMeta(sql, META.teamTier, input.tier);
    writeMeta(sql, META.teamUntil, undefined);
  }

  /**
   * Ends the seat at `until` (the next weekly reset): the tier holds until then, then the account
   * is on dl.new's Free plan (ENG-189). The Free plan's start is written now, as startFreePlan does.
   */
  async endTeamSeat(input: { now: number; until: number }): Promise<void> {
    writeMeta(this.ctx.storage.sql, META.teamUntil, String(input.until));
    this.#startFreePlan(input.now);
  }

  /** Whether the account is on the Free plan (whatever the switch says; chat checks the switch). */
  async freePlan(): Promise<boolean> {
    return this.#onFreePlan();
  }

  #onFreePlan(): boolean {
    return readMeta(this.ctx.storage.sql, META.freePlan) !== undefined;
  }

  #noCardTrialOpen(now: number): boolean {
    const trial = readAccountTrial(this.ctx.storage.sql, now);
    return trial !== null && trial.kind === "nocard" && trial.active;
  }

  /** Part A's hook: the paid plan the subscription is on (from its Stripe price). Undefined clears it. */
  async setPlanTier(tier: string | undefined): Promise<boolean> {
    if (tier !== undefined && !isPaidPlan(tier)) return false;
    writeMeta(this.ctx.storage.sql, META.tier, tier);
    return true;
  }

  /** The person's setting: fall back to DeepSeek at a model's limit (true, the default) or refuse. */
  async setPlanFallback(on: boolean): Promise<void> {
    writeMeta(this.ctx.storage.sql, META.fallback, on ? undefined : "off");
  }

  /** Sets the person's personal notice (personal-notice.ts): the line shown, until `expiresAt`. */
  async setPersonalNotice(input: { token: string; line: string; expiresAt: number }): Promise<void> {
    setAccountNotice(this.ctx.storage.sql, input);
  }

  /** Stops the personal notice with `token` (its link opened, or claimed); null removes any notice. */
  async stopPersonalNotice(token: string | null): Promise<void> {
    stopAccountNotice(this.ctx.storage.sql, token);
  }

  /** Takes today's showing of the personal notice: its line and token when due, else undefined. */
  async claimPersonalNotice(now: number): Promise<{ token: string; line: string } | undefined> {
    return claimAccountNotice(this.ctx.storage.sql, now);
  }

  /** Claims a once-a-week notice (the 80% warning per model): true only the first time this week. */
  async claimPlanNotice(key: string, now: number): Promise<boolean> {
    return claimNotice(this.ctx.storage.sql, key, now);
  }

  /** ENG-719: claims a one-time in-tool grant notice: true only the first time ever for this grant id. */
  async claimGrantNotice(grantId: string, now: number): Promise<boolean> {
    const claimed = claimGrantNotice(this.ctx.storage.sql, grantId, now);
    refreshGrantNoticeFlag(this.ctx.storage.sql, now);
    return claimed;
  }

  /** ENG-719: clears the pending-grant flag once the request path has settled the notice. */
  async settleGrantNotice(now: number): Promise<void> {
    refreshGrantNoticeFlag(this.ctx.storage.sql, now);
  }

  /** ENG-702: claims one of the Free plan's weekly prompt emails (free_80 warning, free_100 cap) atomically. */
  async claimFreeNotice(notice: "free_80" | "free_100", now: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => claimFreeNotice(this.ctx.storage.sql, notice, now));
  }

  /**
   * This week's per-model, per-day and per-tool meters, and the bonus dollars (dashboard). `at`:
   * a time in an earlier week (kept: this week and the four before it) for that week's instead.
   */
  async meters(now: number, at = now): Promise<MeterSnapshot> {
    this.#retryModelIdMigration();
    pruneMeters(this.ctx.storage.sql, now);
    // ENG-872: while lapsed (and for any time at or after the lapse started), the snapshot is the
    // lapse meter: Free's own allowance, never the paid week's usage.
    const lapseStart = this.#lapseStart(now);
    const when = Math.min(at, now);
    if (lapseStart !== null && when >= lapseStart) return lapseMeterSnapshot(this.ctx.storage.sql, lapseStart, when);
    return meterSnapshot(this.ctx.storage.sql, when);
  }

  /**
   * ENG-706: a try key claimed by this account adds its usage to this week's meters, so the Free
   * week really starts where the try's 1M ended. Once per key id (`try_carries`, so a retried
   * carry adds nothing twice); the rows below are that key's usage, not the account's, so a claim
   * never changes the account's cache share. `week` is not used for the placement: everything
   * lands in the current week (`now`), per the frozen contract (Ash, 16 Dec: carry-over goes into
   * the current week). Returns whether this call moved anything (false when the key was already
   * carried, or has no usage).
   */
  async carryTryUsage(input: { keyId: string; counted: number; prompt: number; cached: number; output: number; now: number }): Promise<boolean> {
    const counted = Math.max(0, Math.round(input.counted));
    if (counted <= 0 && input.prompt <= 0 && input.output <= 0) return false;
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      if (sql.exec("SELECT 1 FROM try_carries WHERE try_key_id = ?", input.keyId).toArray().length > 0) return false;
      sql.exec("INSERT INTO try_carries (try_key_id, at) VALUES (?, ?)", input.keyId, input.now);
      recordMeter(sql, {
        model: DEEPSEEK_MODEL,
        counted,
        usage: { promptTokens: Math.max(0, input.prompt), cachedTokens: Math.max(0, Math.min(input.cached, input.prompt)), completionTokens: Math.max(0, input.output), costUsd: undefined },
        costUsd: 0,
        tool: "autopilot",
        failover: false,
        bonus: false,
        budget: undefined,
        now: input.now,
      });
      // The week's allowance counters too (what a quota header reads), as if the requests had been
      // made on this account: the raw tokens, no dollar spend of its own.
      this.#addTokens("luna", Math.max(0, input.prompt) + Math.max(0, input.output), input.now);
      addPlanCost(sql, input.now, Math.max(0, input.prompt) + Math.max(0, input.output), 0);
      return true;
    });
  }

  /** This week's real-token guard counts, per plan (ENG-317): what observe would have stopped and what enforce did. */
  async costGuard(now: number): Promise<Array<{ weekStart: number; plan: string; wouldStop: number; stops: number; lastAt: number | null }>> {
    return costGuardCounts(this.ctx.storage.sql, now);
  }

  /** ENG-992: this week's cache-health counts per serving provider (cold/hit/miss/failover). */
  async cacheHealth(now: number): Promise<{ weekStart: string; providers: Array<{ provider: string; requests: number; cold: number; hit: number; miss: number; failover: number }> }> {
    return { weekStart: new Date(weekStart(now)).toISOString(), providers: cacheHealthThisWeek(this.ctx.storage.sql, now) };
  }

  /**
   * Replaces a reservation with what was really used. `charged` undefined means the provider
   * reported no usage: the request is charged an estimate (`noUsage`), never the reservation.
   * With no output streamed, nothing is charged unless the client cancelled after the provider's
   * headers (`billPrompt`), which charges the same realistic prompt at the person's cached share
   * as the provider credit (estimate.prompt); a request that failed before any output is still
   * charged nothing. With output, the existing fully-fresh estimatedUsage applies: a realistic
   * prompt billed fully fresh plus the output streamed, at the model's list prices (quota.ts
   * estimatedUsage). The provider credit keeps the realistic prompt at the person's share. A
   * reservation the alarm already settled is not charged twice.
   */
  async settle(input: {
    reservationId: string;
    charged: number | undefined;
    costUsd: number | undefined;
    /** Tokens processed (prompt with cached, plus completion); undefined: `charged`. */
    rawTokens?: number;
    /** The usage the provider reported, when it did: kept for the person's cached share. */
    usage?: Usage;
    /**
     * ENG-895: provider-side usage for the attempt ledger when the person is charged nothing
     * (a failed 2xx attempt). The person and meters still record 0 charged; the ledger keeps
     * the provider's tokens and cost.
     */
    providerUsage?: Usage;
    /** Whether `providerUsage` is an estimate (the provider reported no usage). */
    providerUsageEstimated?: boolean;
    /**
     * With `charged` undefined: what was streamed, the serving model's prices (undefined: none
     * known) and the cached-token weight. `billPrompt` (ENG-1074): the client cancelled after the
     * provider's headers, so with no output the realistic prompt at the person's cached share is
     * charged (estimate.prompt), the same estimate the provider credit records.
     */
    noUsage?: { outputTokens: number; prices: TokenPrices | undefined; cachedTokenWeight: number; billPrompt?: boolean };
    /**
     * For the per-model meters (plan-meter.ts): the client, whether a backup or fallback served,
     * whether the GPT-6 bonus paid, whether a free trial paid it, and (ENG-872) the Free lapse
     * start it was served under: a lapse request goes to the lapse meter only.
     */
    meter?: { tool: string; failover: boolean; bonus: boolean; trial?: boolean; lapseStart?: number };
    /**
     * The model the person asked for, when it draws the shared budget (ENG-428): the budget is
     * recorded at its rate, not the rate of the fallback that served. Undefined: no budget draw.
     */
    budgetModel?: string;
    limits: Limits;
    now: number;
    /**
     * The request row to log with this charge, written from here (ENG-142): the charge and its
     * record are one call, so a caller that goes away between two calls can't leave the person
     * counted for a request the usage stats never see.
     */
    record?: SettleRecord;
    /** With `record`: the effective settings and serving state its alerts are computed with (directory.recordRequest). */
    policy?: Policy;
    serving?: ServingContext;
    /** ENG-883: the API key's network changed at verifyKey for this request (key-safety.ts). */
    keyNetworkChanged?: boolean;
    /**
     * With `record`: what the caller knows about the provider's credit: a charge the provider
     * reported, a failed upstream, and the serving model's credit prices (provider-specific: the
     * model object served to the caller carries them, a lookup by id would not).
     */
    credit?: { cash?: boolean; reportedUsd?: number; upstreamError?: boolean; chargeNothing?: boolean; prices: TokenPrices };
  }): Promise<{ charged: number; costUsd: number; paid: boolean; allowance: Allowance; estimate?: NoUsageEstimate; trial?: TrialMeter | null; alerts?: Alert[] }> {
    const reservation = this.ctx.storage.sql
      .exec<{ amount: number; source: Source; paid: number; pool: Pool; model: string | null; prompt_estimate: number | null; uncapped: number | null; test_guard: number | null; shadow_cap_counted: number | null; key_id: string | null; lapse_start: number | null }>(
        "SELECT amount, source, paid, pool, model, prompt_estimate, uncapped, test_guard, shadow_cap_counted, key_id, lapse_start FROM reservations WHERE id = ?",
        input.reservationId,
      )
      .toArray()[0];
    const row = this.#current(input.now);
    const planTier = this.#planTierName(input.now);
    if (!reservation || !row) {
      // A reservation the alarm already settled: nothing more is charged, but the attempt is still
      // logged (the record is what the drift ticket is about, so it is written on every path).
      const alerts = await this.#writeRecord(input, input.usage, 0, 0, false, undefined, planTier);
      return { charged: 0, costUsd: 0, paid: false, allowance: this.#allowance(row, input.now, input.limits), ...(alerts !== undefined ? { alerts } : {}) };
    }
    let charged = input.charged;
    let costUsd = input.costUsd;
    let rawTokens = input.rawTokens;
    let estimate: NoUsageEstimate | undefined;
    if (charged === undefined) {
      const prices = input.noUsage ? input.noUsage.prices : modelById(reservation.model ?? "")?.prices;
      estimate = this.#estimate(row, reservation.prompt_estimate ?? 0, input.noUsage?.outputTokens ?? 0, input.noUsage?.billPrompt === true);
      charged = estimate.usage ? chargedTokens(estimate.usage, input.noUsage?.cachedTokenWeight ?? 0) : 0;
      costUsd = estimate.usage ? costAtPricesOrFallback(estimate.usage, prices) : 0;
      rawTokens = estimate.usage ? estimate.usage.promptTokens + estimate.usage.completionTokens : 0;
    }
    const budgetModel = input.budgetModel !== undefined ? canonicalModelId(input.budgetModel) : undefined;
    const finalCharged = charged;
    const finalCost = costUsd ?? 0;
    const finalRaw = rawTokens ?? finalCharged;
    // ENG-317: the real tokens this request settled at, and their plan-mix dollar cost (the admin
    // margin view only; the gate counts the tokens). Priced at the 95.5% plan mix whatever the
    // request's real cache, at the serving upstream's credit prices.
    const realTokens = input.usage ? input.usage.promptTokens + input.usage.completionTokens : estimate?.usage ? estimate.usage.promptTokens + estimate.usage.completionTokens : estimate?.prompt ? estimate.prompt.promptTokens + estimate.prompt.completionTokens : 0;
    const planUsd = input.credit ? (usdPerMillionReal(input.credit.prices) * realTokens) / 1_000_000 : 0;
    // ENG-514: the actual provider cost of an experimental DeepSeek attempt, at the serving
    // upstream's credit prices, for the per-account weekly dollar guard.
    const providerUsage = input.providerUsage ?? input.usage ?? estimate?.usage ?? estimate?.prompt ?? (reservation.prompt_estimate ? this.#estimate(row, reservation.prompt_estimate, 0).prompt : undefined);
    const providerPrices = input.credit?.prices ?? (reservation.model ? modelById(reservation.model)?.prices : undefined);
    const providerUsd = reservation.uncapped === 1 && reservation.model === DEEPSEEK_MODEL && providerUsage && providerPrices
      ? (input.credit?.reportedUsd ?? costAtPrices(providerUsage, providerPrices))
      : 0;
    let settledCacheSignal: CacheSignal | undefined;
    this.ctx.storage.transactionSync(() => {
      this.#charge(row.github_id, input.reservationId, reservation.source, reservation.pool, finalCharged, finalCost, input.now, reservation.model);
      this.#addTokens(reservation.pool, finalRaw, input.now);
      // ENG-942: every settled request with a key id counts its real tokens against that key's week.
      if (reservation.key_id !== null) recordKeyUsage(this.ctx.storage.sql, reservation.key_id, input.now, finalRaw, finalCharged);
      if (reservation.source === "weekly" && reservation.paid !== 1) this.#addTrial(row.github_id, finalRaw);
      // A grant paid (a top-up reservation on a plan's meter): it comes off the grant, never the
      // plan's week, so it is not recorded to the meter (nor to a trial's count).
      if (input.meter && reservation.model && reservation.source !== "topup") {
        const meterRecord = {
          model: reservation.model,
          counted: finalCharged,
          usage: input.usage ?? estimate?.usage,
          costUsd: finalCost,
          tool: input.meter.tool,
          failover: input.meter.failover,
          bonus: input.meter.bonus,
          ...(input.meter.trial ? { trial: true } : {}),
          budget: budgetRate(budgetModel),
          now: input.now,
        };
        // ENG-872: a request admitted under the Free lapse goes to the lapse meter alone: the paid
        // week's meter (model_usage, budget_usage) stays the pre-lapse paid usage only.
        if (reservation.lapse_start !== null) recordLapseMeter(this.ctx.storage.sql, reservation.lapse_start, meterRecord);
        else recordMeter(this.ctx.storage.sql, meterRecord);
      }
      if (input.meter && reservation.model && reservation.source === "topup") {
        recordTopupMeter(this.ctx.storage.sql, {
          model: reservation.model,
          counted: finalCharged,
          usage: input.usage ?? estimate?.usage,
          costUsd: finalCost,
          tool: input.meter.tool,
          failover: input.meter.failover,
          bonus: input.meter.bonus,
          budget: budgetRate(budgetModel),
          now: input.now,
        });
      }
      if (reservation.uncapped === 1 && reservation.model === DEEPSEEK_MODEL) {
        const rate = budgetModel !== undefined ? (budgetRate(budgetModel)?.rate ?? 1) : 1;
        addDeepseekTestUsage(this.ctx.storage.sql, input.now, finalCharged, finalCharged * rate * BUDGET_UNITS);
        addDeepseekTestSpend(this.ctx.storage.sql, input.now, providerUsd);
        // Latch as soon as the week's provider spend reaches the guard the reservation carried.
        const guard = reservation.test_guard;
        if (guard !== null && deepseekTestSpendThisWeek(this.ctx.storage.sql, input.now) >= guard) latchDeepseekTest(this.ctx.storage.sql, input.now, guard);
      }
      // A free trial's meter: its counted tokens for the trial's lifetime (trials.ts).
      if (input.meter?.trial) {
        const usage = input.usage ?? estimate?.usage;
        addTrialUsage(this.ctx.storage.sql, { counted: finalCharged, prompt: usage?.promptTokens ?? 0, cached: usage?.cachedTokens ?? 0, output: usage?.completionTokens ?? 0, costUsd: finalCost });
      }
      // The plan's week's real DeepSeek tokens (ENG-317): the gate's accumulator, and the plan-mix
      // dollar cost the admin margin view reads. A grant's top-up is not the plan's week, and
      // neither is a request served under the Free lapse (ENG-872).
      if (input.credit && reservation.source === "weekly" && reservation.model === DEEPSEEK_MODEL && reservation.lapse_start === null && (realTokens > 0 || planUsd > 0)) addPlanCost(this.ctx.storage.sql, input.now, realTokens, planUsd);
      if (input.usage && input.usage.promptTokens > 0) {
        this.ctx.storage.sql.exec(
          "UPDATE account SET prompt_seen = prompt_seen + ?, cached_seen = cached_seen + ? WHERE github_id = ?",
          input.usage.promptTokens,
          Math.min(input.usage.cachedTokens, input.usage.promptTokens),
          row.github_id,
        );
      }
      // ENG-992: provider-side cache health on a settled paid-plan DeepSeek request. Counts only,
      // never content; no accounting change (the guard still counts the reported real tokens).
      if (reservation.model === DEEPSEEK_MODEL && reservation.source === "weekly" && reservation.uncapped !== 1 && input.record?.status === "ok" && input.record.conversation && input.usage) {
        const planTier = this.#plan(input.now);
        const tier = tierOf(planTier === "pro", readMeta(this.ctx.storage.sql, META.tier));
        if ((STANDARD_PLANS as readonly string[]).includes(tier)) {
          const provider = input.record.upstream ?? "openrouter";
          const prev = priorConversationCache(this.ctx.storage.sql, input.record.conversation.key, input.now);
          const signal = cacheSignal(prev, { promptTokens: input.usage.promptTokens, cachedTokens: input.usage.cachedTokens, failover: input.meter?.failover === true });
          recordCacheHealth(this.ctx.storage.sql, input.now, provider, signal);
          recordConversationCache(this.ctx.storage.sql, input.now, input.record.conversation.key, provider, input.usage.promptTokens, input.usage.cachedTokens, input.record.at ?? input.now);
          settledCacheSignal = signal;
        }
      }
    });
    // ENG-514: one ledger row per provider attempt. Only the first settlement of a reservation
    // writes it (a repeat finds no reservation and returns above), and only when the caller named
    // the serving upstream's prices: a direct unit settle with no provider isn't an attempt.
    let providerAttempt: ProviderAttempt | undefined;
    if (input.record && input.credit) {
      const prices = input.credit.prices;
      // A failed attempt that charged nothing still read the prompt: cost that prompt-only
      // estimate, never assume the attempt was free.
      const ledgerUsage = input.providerUsage ?? input.usage ?? estimate?.usage ?? estimate?.prompt ?? (reservation.prompt_estimate ? this.#estimate(row, reservation.prompt_estimate, 0).prompt : undefined);
      const actualUsd = input.credit.cash && input.credit.reportedUsd !== undefined
        ? input.credit.reportedUsd
        : ledgerUsage ? costAtPrices(ledgerUsage, prices) : 0;
      // ENG-514 slice 2 (Sina's B): incremental is the spend past the account's normal weekly
      // DeepSeek cap, split pro rata by counted tokens. Under the cap the attempt is shadow;
      // over it the whole attempt is incremental; a crossing attempt splits. Never negative.
      const capCounted = reservation.shadow_cap_counted ?? 0;
      const ledgerCounted = Math.max(0, finalCharged > 0 ? finalCharged : ledgerUsage ? chargedTokens(ledgerUsage, input.noUsage?.cachedTokenWeight ?? 0) : 0);
      const afterCounted = countedThisWeek(this.ctx.storage.sql, DEEPSEEK_MODEL, input.now);
      const beforeCounted = Math.max(0, afterCounted - finalCharged);
      // No stored cap (an uncapped attempt without one): nothing is covered, so the whole attempt counts.
const underCounted = capCounted > 0 ? Math.max(0, Math.min(beforeCounted + ledgerCounted, capCounted) - Math.min(beforeCounted, capCounted)) : 0;
      const incrementalUsd = reservation.uncapped === 1 && ledgerCounted > 0 ? Math.max(0, (actualUsd * (ledgerCounted - underCounted)) / ledgerCounted) : 0;
      const shadowUsd = Math.max(0, actualUsd - incrementalUsd);
      const record = input.record;
      providerAttempt = {
        at: record.at,
        githubId: record.githubId,
        isAdmin: record.isAdmin,
        // ENG-1199: the attempt's plan is the same tier as requests.plan_tier (ENG-1195), not the
        // legacy tierOf(META.tier) that was never written in prod and read 'starter' for everyone.
        plan: planTier === "none" ? "free" : planTier,
        model: reservation.model ?? record.model,
        provider: record.upstream ?? "openrouter",
        promptTokens: ledgerUsage?.promptTokens ?? 0,
        cachedTokens: ledgerUsage?.cachedTokens ?? 0,
        completionTokens: ledgerUsage?.completionTokens ?? 0,
        rateVersion: RATE_VERSION,
        actualUsd,
        reportedUsd: input.credit.reportedUsd ?? null,
        shadowUsd,
        incrementalUsd,
        status: record.status,
        estimated: input.providerUsage !== undefined ? (input.providerUsageEstimated ? 1 : 0) : input.usage === undefined ? 1 : 0,
        uncapped: reservation.uncapped === 1 ? 1 : 0,
        internal: readMeta(this.ctx.storage.sql, INTERNAL_META) !== undefined ? 1 : 0,
        weekStart: weekStart(record.at),
      };
    }
    // ENG-986: the request row names the API key that made it (from its reservation), for the burn alert.
    const recordForWrite = input.record
      ? { ...input.record, ...(reservation.key_id !== null ? { keyId: reservation.key_id } : {}), ...(providerAttempt ? { providerAttempt } : {}), ...(settledCacheSignal ? { cacheSignal: settledCacheSignal } : {}) }
      : undefined;
    let alerts = await this.#writeRecord(
      recordForWrite ? { ...input, record: recordForWrite } : input,
      input.usage ?? estimate?.usage,
      finalCharged,
      finalCost,
      reservation.paid === 1,
      estimate,
      planTier,
    );
    // ENG-883: the API key's new-network internal alert, merged with any the Directory returned;
    // never replaces them. One alert per key per UTC day.
    if (reservation.key_id !== null && input.keyNetworkChanged === true) {
      const safety = this.#keySafetyAlert(reservation.key_id, reservation.pool, row, input.now, input.limits);
      if (safety) alerts = [...(alerts ?? []), safety];
    }
    return {
      charged: finalCharged,
      costUsd: finalCost,
      paid: reservation.paid === 1,
      allowance: this.#allowance(this.#current(input.now), input.now, input.limits, reservation.pool),
      ...(estimate ? { estimate } : {}),
      ...(alerts !== undefined ? { alerts } : {}),
      // The trial after this request: the caller starts a used card trial's plan (trials.ts).
      ...(input.meter?.trial ? { trial: readAccountTrial(this.ctx.storage.sql, input.now) } : {}),
      ...(providerAttempt
        ? { ledger: { actualUsd: providerAttempt.actualUsd, shadowUsd: providerAttempt.shadowUsd, incrementalUsd: providerAttempt.incrementalUsd, estimated: providerAttempt.estimated, uncapped: providerAttempt.uncapped } }
        : {}),
    };
  }

  /** The account's plan as the alert names it ("Free", "Starter", "Plus"…, or "none"). */
  #planLabel(now: number): string {
    if (this.#plan(now) === "pro") {
      const tier = this.#billing().tier;
      return isPaidPlan(tier) ? planName(tier) : "Pro";
    }
    return this.#onFreePlan() ? "Free" : "none";
  }

  /**
   * ENG-1195: the plan tier stored as plan_tier on each request: the account's plan at the time.
   * A team seat's tier; a paying plan's tier, the highest plan on when several subscriptions are
   * ("fast" for any Fast plan, "pro" for a legacy Pro account); "trial" for a card trial;
   * "comp" for a complimentary plan from the admin tools; "free" on dl.new's Free plan (including
   * the ENG-872 lapse and an ended plan's pack); "none" otherwise. Trial and comp are not paying
   * (isPaidPlanTierName) so finance sees each as its own cost bucket.
   */
  #planTierName(now: number): string {
    const team = this.#teamSeat(now);
    if (team !== undefined) return team.tier;
    if (this.#plan(now) === "pro") {
      const rows = this.#subscriptionRows();
      if (rows.length > 0) {
        const firstPaidAt = this.#billing().firstPaidAt;
        const trialKind = readAccountTrial(this.ctx.storage.sql, now)?.kind;
        const stored = readMeta(this.ctx.storage.sql, META.tier);
        const fallback: PaidPlan = isPaidPlan(stored) ? stored : "starter";
        const grants: PlanGrant[] = [];
        let trial = false;
        let comp = false;
        for (const row of rows) {
          if (!this.#rowOn(row, now, firstPaidAt, trialKind)) continue;
          if (row.subscription_id.startsWith("complimentary_")) {
            // ENG-26: a complimentary plan from the admin tools (no Stripe subscription) is not paying.
            comp = true;
            continue;
          }
          // ENG-1195: a trialing subscription (Stripe status trialing) is a trial, not a paying plan.
          if (row.trialing === 1) {
            trial = true;
            continue;
          }
          grants.push({ tier: isPaidPlan(row.tier) ? row.tier : fallback, seats: normalizeSeats(row.seats) });
        }
        // ENG-753: the highest paying plan among the subscriptions that are on right now (the
        // planState rule), not the primary subscription's.
        const highest = highestPlanOf(grants);
        const plan = highest !== undefined && isPaidPlan(highest) ? highest : undefined;
        if (plan !== undefined) return isFastPlan(plan) ? "fast" : plan;
        if (comp) return "comp";
        if (trial) return "trial";
        // An on subscription with no tier recorded (a legacy single-row account): legacy Pro.
        return "pro";
      }
      // No subscription rows (the pre-ENG-753 single-row account): billing is the only record.
      if (this.#billing().subscriptionId?.startsWith("complimentary_")) return "comp";
      if (this.#billing().trialing) return "trial";
      const stored = this.#billing().tier ?? readMeta(this.ctx.storage.sql, META.tier);
      if (isPaidPlan(stored)) return isFastPlan(stored) ? "fast" : stored;
      return "pro";
    }
    return this.#onFreePlan() || this.#lapsedToFree(now) || this.#packOnEndedPlan(now) ? "free" : "none";
  }

  /**
   * ENG-883: the new-network alert for the request's API key, or undefined when the key already
   * had its one alert this UTC day. The day's key_safety_alerts row is claimed with INSERT OR
   * IGNORE, so concurrent settles emit at most one alert a day. Never throws: an alert must not
   * fail the request that triggered it.
   */
  #keySafetyAlert(keyId: string, pool: Pool, row: AccountRow, now: number, limits: Limits): Alert | undefined {
    try {
      const sql = this.ctx.storage.sql;
      const key = sql.exec<{ name: string; hint: string | null; format: string; kind: string }>("SELECT name, hint, format, kind FROM server_keys WHERE id = ?", keyId).toArray()[0];
      if (!key) return undefined;
      // Only the call that inserted the day's row alerts.
      if (!claimKeySafetyAlert(sql, keyId, now)) return undefined;
      const allowance = this.#allowance(row, now, limits, pool);
      const weekReal = keyUsageThisWeek(sql, now)[keyId]?.real ?? 0;
      return keySafetyAlert(["new_network"], {
        account: row.github_id,
        login: row.login,
        key: { id: keyId, name: key.name, hint: key.hint, kind: keyKind(key.kind) === "server" ? "server" : "tool" },
        plan: this.#planLabel(now),
        weekReal,
        ...(allowance.tokensPerWeek !== null && allowance.tokensPerWeek > 0 ? { weekLimit: allowance.tokensPerWeek } : {}),
      });
    } catch (error) {
      console.error("key safety alert failed", error instanceof Error ? error.name : "error");
      return undefined;
    }
  }

  /**
   * Logs the request row for a settle, from inside the settle call (ENG-142): the token columns are
   * the ones this call charged, and the provider's credit is estimated here from the usage (or, for
   * a request that never answered, its realistic prompt). The Directory's own alerts are returned
   * for the caller to deliver.
   */
  async #writeRecord(
    input: { record?: SettleRecord; policy?: Policy; serving?: ServingContext; usage?: Usage; credit?: { cash?: boolean; reportedUsd?: number; upstreamError?: boolean; chargeNothing?: boolean; prices: TokenPrices } },
    counted: Usage | undefined,
    chargedTokensNow: number,
    costUsdNow: number,
    paid: boolean,
    estimate: NoUsageEstimate | undefined,
    planTier: string,
  ): Promise<Alert[] | undefined> {
    if (!input.record || !this.env.DIRECTORY) return undefined;
    const recordedAt = input.record.at;
    const upstream = input.record.upstream;
    const creditUsd =
      input.credit === undefined
        ? 0
        : input.credit.chargeNothing || (upstream === "openrouter" && !input.credit.cash)
          ? 0
          : input.credit.reportedUsd !== undefined
            ? input.credit.reportedUsd
            : input.usage
              ? costAtPrices(input.usage, input.credit.prices)
              : upstream === "openrelay"
                ? 0
                : estimate?.usage
                  ? costAtPrices(estimate.usage, input.credit.prices)
                  : !input.credit.upstreamError && estimate
                    ? costAtPrices(estimate.prompt, input.credit.prices)
                    : 0;
    return countedDirectory(this.env.DIRECTORY.getByName("directory"), () => "account-object", () => recordedAt, []).recordRequest(
      {
        ...input.record,
        promptTokens: counted?.promptTokens ?? 0,
        completionTokens: counted?.completionTokens ?? 0,
        cachedTokens: counted?.cachedTokens ?? 0,
        chargedTokens: chargedTokensNow,
        costUsd: costUsdNow,
        creditUsd,
        ...(paid ? { paid: true } : {}),
        planTier,
      },
      input.policy,
      input.serving,
    );
  }

  /** The person's cached share, or undefined until enough has been reported to tell. */
  #cachedShareOrUndefined(githubId: number): number | undefined {
    const seen = this.ctx.storage.sql.exec<{ prompt_seen: number; cached_seen: number }>("SELECT prompt_seen, cached_seen FROM account WHERE github_id = ?", githubId).toArray()[0];
    if (!seen || seen.prompt_seen < MIN_PROMPT_TOKENS_FOR_CACHED_SHARE) return undefined;
    return Math.min(1, seen.cached_seen / seen.prompt_seen);
  }

  /**
   * A request without usage: the estimate charged, and the realistic prompt alone, for the
   * provider's credit on a request that never answered (cancelled, abandoned). With no output
   * streamed nothing is charged unless the client cancelled after the provider's headers
   * (`billPrompt`), which charges the same realistic prompt at the person's cached share as the
   * provider credit (estimate.prompt); a request that failed before any output is still charged
   * nothing. With output, the existing fully-fresh estimatedUsage applies. The prompt is at the
   * person's known share, uncached until it is known, since the provider's books are better over
   * than under.
   */
  #estimate(row: { github_id: number }, promptEstimate: number, outputTokens: number, billPrompt = false): NoUsageEstimate {
    const creditShare = this.#cachedShareOrUndefined(row.github_id) ?? 0;
    const promptTokens = realisticPromptTokens(promptEstimate);
    const prompt: Usage = { promptTokens, completionTokens: 0, cachedTokens: Math.floor(promptTokens * creditShare), costUsd: undefined };
    const usage = outputTokens > 0 ? estimatedUsage(promptEstimate, outputTokens, 0) : billPrompt ? prompt : undefined;
    return { usage, prompt };
  }

  /** Replaces a reservation with its charge: to the week's counters, or to top-ups, earliest expiry first. */
  #charge(githubId: number, reservationId: string, source: Source, pool: Pool, charged: number, costUsd: number, now: number, model: string | null = null): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM reservations WHERE id = ?", reservationId);
    if (source === "weekly") {
      this.#addWeekly(githubId, pool, charged, costUsd, now);
      return;
    }
    if (source === "credit") {
      // Usage dollars from dollar top-ups, earliest expiry first; any cost past the last one goes
      // on the week (tokens in proportion), like an overshoot past token top-ups.
      let leftUsd = costUsd;
      for (const topup of sql.exec<{ id: string; usd: number; used_usd: number }>("SELECT id, usd, used_usd FROM topups WHERE usd IS NOT NULL AND expires_at > ? AND used_usd < usd ORDER BY expires_at, id", now).toArray()) {
        if (leftUsd <= 0) break;
        const take = Math.min(leftUsd, topup.usd - topup.used_usd);
        sql.exec("UPDATE topups SET used_usd = used_usd + ? WHERE id = ?", take, topup.id);
        leftUsd -= take;
      }
      if (leftUsd > 1e-12) {
        const tokens = costUsd > 0 ? Math.round((charged * leftUsd) / costUsd) : 0;
        this.#addWeekly(githubId, pool, tokens, leftUsd, now);
      }
      return;
    }
    let left = charged;
    // ENG-651: the draw follows the room the reservation came from: an ended plan's admin grants
    // are not drawn (they serve no longer), its pack is.
    const grantFilter = this.#grantFilter(now);
    for (const topup of sql.exec<{ id: string; tokens: number; used: number }>(`SELECT id, tokens, used FROM topups WHERE expires_at > ? AND used < tokens AND (model IS NULL OR model = ?)${grantFilter} ORDER BY expires_at, id`, now, model).toArray()) {
      if (left <= 0) break;
      const take = Math.min(left, topup.tokens - topup.used);
      sql.exec("UPDATE topups SET used = used + ? WHERE id = ?", take, topup.id);
      left -= take;
    }
    // Usage past the last top-up (an overshoot the reservation didn't foresee) goes on the week,
    // tokens and its share of the cost, so top-ups never buy more than their tokens: the excess
    // counts against the weekly token and dollar caps like any other weekly use.
    if (left > 0) {
      const overshootUsd = charged > 0 ? (costUsd * left) / charged : 0;
      this.#addWeekly(githubId, pool, left, overshootUsd, now);
    }
  }

  /** Adds tokens processed to this week's count for the pool's budget. */
  #addTokens(pool: Pool, tokens: number, now: number): void {
    if (tokens <= 0) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO family_tokens (week_start, family, tokens) VALUES (?, ?, ?) ON CONFLICT(week_start, family) DO UPDATE SET tokens = tokens + excluded.tokens",
      weekStart(now),
      familyOfPool(pool),
      Math.round(tokens),
    );
  }

  /** Adds free tokens to the all-time count a trial is held to. */
  #addTrial(githubId: number, tokens: number): void {
    if (tokens <= 0) return;
    this.ctx.storage.sql.exec("UPDATE account SET trial_used = trial_used + ? WHERE github_id = ?", Math.round(tokens), githubId);
  }

  /** The per-account guard fights this week, with their times and the spend they latched at. */
  async deepseekTestEvents(): Promise<Array<{ at: number; type: string; spendUsd: number }>> {
    return this.ctx.storage.sql
      .exec<{ at: number; type: string; spend_usd: number }>("SELECT at, type, spend_usd FROM deepseek_test_events ORDER BY id DESC LIMIT 20")
      .toArray()
      .map((row) => ({ at: row.at, type: row.type, spendUsd: row.spend_usd }));
  }

  /**
   * Admin: starts this week over for this person: tokens and dollars of both budgets back to 0
   * (requests in flight still settle). Top-ups, plan and personal caps are kept. False with no account.
   */
  async resetWeek(now: number): Promise<boolean> {
    const row = this.#current(now);
    if (!row) return false;
    const start = weekStart(now);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE account SET used = 0, cost_used = 0, cost_used_deepseek = 0 WHERE github_id = ?", row.github_id);
      this.ctx.storage.sql.exec("DELETE FROM pool_usage WHERE week_start = ?", start);
      this.ctx.storage.sql.exec("DELETE FROM family_tokens WHERE week_start = ?", start);
      // ENG-317: the week's real DeepSeek tokens and the guard's counts start over too.
      this.ctx.storage.sql.exec("DELETE FROM plan_cost_usage WHERE week_start = ?", start);
      this.ctx.storage.sql.exec("DELETE FROM cost_guard WHERE week_start = ?", start);
      // ENG-514: the experimental DeepSeek test's spend and usage start over with the week.
      this.ctx.storage.sql.exec("DELETE FROM deepseek_test_spend WHERE week_start = ?", start);
      this.ctx.storage.sql.exec("DELETE FROM deepseek_test_usage WHERE week_start = ?", start);
      clearDeepseekTestLatch(this.ctx.storage.sql);
    });
    return true;
  }

  /**
   * Admin: starts this week's paid-plan meter over for this person (ENG-1119): the per-model
   * meters, the shared budget, the day, tool and key meters, this week's real-token guard counts,
   * notices and cache health go back to 0, and the legacy weekly counters with them (requests in
   * flight still settle). The plan, top-ups, bonus and grants are kept, and so are the ENG-514
   * DeepSeek test's spend and guard latch: an account the guard latched stays on the normal plan
   * for the rest of the week instead of returning to the uncapped path. The week's exempt uncapped
   * usage counters (deepseek_test_usage) are cleared with the meters they exempt (ENG-1119), so
   * the fresh week is not given extra room. Undefined with no account.
   */
  async resetPlanWeek(now: number): Promise<{ weekStart: number; cleared: Record<string, number> } | undefined> {
    const row = this.#current(now);
    if (!row) return undefined;
    const start = weekStart(now);
    const end = weekEnd(now);
    const cleared = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const counts: Record<string, number> = {};
      const del = (table: string, where: string, ...bindings: unknown[]): void => {
        const removed = sql.exec(`DELETE FROM ${table} WHERE ${where} RETURNING 1`, ...bindings).toArray().length;
        if (removed > 0) counts[table] = removed;
      };
      sql.exec("UPDATE account SET used = 0, cost_used = 0, cost_used_deepseek = 0 WHERE github_id = ?", row.github_id);
      del("pool_usage", "week_start = ?", start);
      del("family_tokens", "week_start = ?", start);
      del("model_usage", "week_start = ?", start);
      del("model_usage_daily", "day >= ? AND day < ?", start, end);
      del("tool_usage", "week_start = ?", start);
      del("budget_usage", "week_start = ?", start);
      del("key_usage", "week_start = ?", start);
      del("plan_cost_usage", "week_start = ?", start);
      del("cost_guard", "week_start = ?", start);
      del("deepseek_test_usage", "week_start = ?", start);
      del("plan_notices", "week_start = ?", start);
      del("cache_health", "week_start = ?", start);
      del("conversation_cache", "week_start = ?", start);
      return counts;
    });
    return { weekStart: start, cleared };
  }

  /** Adds tokens and dollars to this week's counters: the total, the pool's tokens and, for DeepSeek, its own dollars. */
  #addWeekly(githubId: number, pool: Pool, tokens: number, usd: number, now: number): void {
    const sql = this.ctx.storage.sql;
    const deepseekUsd = familyOfPool(pool) === "deepseek" ? usd : 0;
    sql.exec("UPDATE account SET used = used + ?, cost_used = cost_used + ?, cost_used_deepseek = cost_used_deepseek + ? WHERE github_id = ?", tokens, usd, deepseekUsd, githubId);
    sql.exec(
      "INSERT INTO pool_usage (week_start, pool, used) VALUES (?, ?, ?) ON CONFLICT(week_start, pool) DO UPDATE SET used = used + excluded.used",
      weekStart(now),
      pool,
      tokens,
    );
  }

  // ─── Billing ──────────────────────────────────────────────────────────────

  #billing(): BillingState & { stateAt: number } {
    const row = this.ctx.storage.sql
      .exec<{
        customer_id: string | null;
        subscription_id: string | null;
        pro_state: BillingState["proState"];
        period_end: number | null;
        cancel_at_period_end: number;
        state_at: number;
        tier: string | null;
        payment_failed: number;
        first_invoice_id: string | null;
        first_paid_at: number | null;
        refunded_at: number | null;
        trialing: number | null;
        trial_end: number | null;
        seats: number | null;
        kept_tier: string | null;
        kept_until: number | null;
      }>("SELECT * FROM billing WHERE k = 1")
      .toArray()[0];
    return {
      customerId: row?.customer_id ?? null,
      subscriptionId: row?.subscription_id ?? null,
      proState: row?.pro_state ?? "none",
      periodEnd: row?.period_end ?? null,
      cancelAtPeriodEnd: row?.cancel_at_period_end === 1,
      tier: isPlanId(row?.tier) ? row.tier : null,
      paymentFailed: row?.payment_failed === 1,
      firstInvoiceId: row?.first_invoice_id ?? null,
      firstPaidAt: row?.first_paid_at ?? null,
      refundedAt: row?.refunded_at ?? null,
      trialing: row?.trialing === 1,
      trialEnd: row?.trialing === 1 ? (row?.trial_end ?? null) : null,
      seats: normalizeSeats(row?.seats ?? 1),
      keptTier: isPaidPlan(row?.kept_tier) ? row!.kept_tier : null,
      keptUntil: typeof row?.kept_until === "number" && Number.isSafeInteger(row.kept_until) ? row.kept_until : null,
      stateAt: row?.state_at ?? 0,
    };
  }

  /**
   * ENG-651: whether a plan that has ended still has a prepaid pack with room. A pack is value the
   * customer paid for, so it keeps serving to its own expiry after the subscription ends (#818
   * stops the plan itself at the period end); the account is then treated as on the Free plan (the
   * Free week first, the pack after it). No pack, no Free: an account with no plan is refused as
   * before. A plan that is on, past due and retrying, or a team seat is not affected.
   */
  #packOnEndedPlan(now: number): boolean {
    if (!this.#grantsEnded(now)) return false;
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM topups WHERE id LIKE 'pack:%' AND tokens > 0 AND expires_at > ? AND used < tokens", now).toArray()[0]!.n > 0;
  }

  /**
   * ENG-651: a plan that has ended takes its admin grants with it (a grant is allowance we gave,
   * not value the customer paid for), while a pack bought on the plan keeps serving to its expiry.
   * True while billing still names a tier but the plan is off: a cancellation at its period end, or
   * a renewal that failed and Stripe has ended.
   */
  #grantsEnded(now: number): boolean {
    return this.#billing().tier !== null && this.#plan(now) !== "pro";
  }

  /** ENG-651: the SQL that keeps an ended plan's admin grants out of a top-up draw (a pack still serves; the Free plan's own automatic top-up is not an admin grant). */
  #grantFilter(now: number): string {
    return this.#grantsEnded(now) ? " AND (id NOT LIKE 'grant:%' OR id LIKE 'grant:auto-cap-%')" : "";
  }

  /**
   * Pro while the subscription is active and its paid period (plus a grace) hasn't ended. A
   * dl.new plan (a tier) also stays on while past due: Stripe's retries decide when it ends.
   */
  #plan(now: number): Plan {
    // ENG-753: any active/past_due subscription row that is still inside its own period keeps the
    // account paying; the billing row mirrors the primary one, so the single-row rule stays below.
    const rows = this.#subscriptionRows();
    if (rows.length > 0) {
      const firstPaidAt = this.#billing().firstPaidAt;
      const trialKind = readAccountTrial(this.ctx.storage.sql, now)?.kind;
      return rows.some((row) => this.#rowOn(row, now, firstPaidAt, trialKind)) ? "pro" : "free";
    }
    const billing = this.#billing();
    // Past due keeps a plan on during its 3-day grace (ENG-872), but only once something was
    // paid: a card trial whose first real charge failed never gets the plan (trials.ts).
    const pastDueOn = billing.tier !== null && billing.proState === "past_due" && (billing.firstPaidAt !== null || readAccountTrial(this.ctx.storage.sql, now)?.kind !== "card");
    const on = billing.proState === "active" || pastDueOn;
    // The grace is for a renewal whose webhook runs late. A subscription set to end at its period
    // end (a Customer Portal cancellation: cancel_at_period_end or cancel_at) renews nothing, so
    // it stops at the period end the customer paid for (ENG-470): no free days at the plan's
    // allowance after it, whatever webhook lands or doesn't. ENG-872: past the grace, a past_due
    // subscription stays off the plan too (the account is on Free while Stripe retries).
    const grace = billing.proState === "active" && billing.cancelAtPeriodEnd ? 0 : PRO_GRACE_MS;
    return on && (billing.periodEnd === null || now < billing.periodEnd + grace) ? "pro" : "free";
  }

  /** dl.new's plan now: the highest active subscription's tier while it is on (see #plan), else null. */
  async paidPlan(now: number): Promise<PlanId | null> {
    const rows = this.#subscriptionRows();
    if (rows.length > 0) {
      const firstPaidAt = this.#billing().firstPaidAt;
      const trialKind = readAccountTrial(this.ctx.storage.sql, now)?.kind;
      const grants: PlanGrant[] = [];
      for (const row of rows) {
        if (!this.#rowOn(row, now, firstPaidAt, trialKind)) continue;
        if (isPlanId(row.tier)) grants.push({ tier: row.tier, seats: normalizeSeats(row.seats) });
      }
      const highest = highestPlanOf(grants);
      return highest !== undefined && isPlanId(highest) ? highest : null;
    }
    const billing = this.#billing();
    return billing.tier !== null && this.#plan(now) === "pro" ? billing.tier : null;
  }

  /**
   * The plan's tier, set at once after an upgrade (the webhook that follows confirms it). The
   * upgrade is recorded here too, so the week's pro-rata extra (ENG-416) is in place before the
   * webhook arrives; the webhook's own record is idempotent.
   */
  async setTier(tier: PlanId, now: number, subscriptionId?: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const rows = this.#subscriptionRows();
    if (rows.length > 0) {
      const active = rows.filter((row) => row.state === "active" || row.state === "past_due");
      const target =
        (subscriptionId !== undefined ? rows.find((row) => row.subscription_id === subscriptionId) : undefined) ??
        active[0] ??
        [...rows].sort((a, b) => b.state_at - a.state_at || b.rid - a.rid)[0];
      if (target !== undefined) {
        const wasPaying = target.state === "active" || target.state === "past_due";
        const from = tierOf(wasPaying, target.tier ?? readMeta(sql, META.tier));
        sql.exec("UPDATE subscriptions SET tier = ?, pending_tier = NULL WHERE subscription_id = ?", tier, target.subscription_id);
        if (wasPaying && from !== tier) {
          recordPlanUpgrade(sql, { from, to: tier, now, periodEnd: target.period_end, subscriptionId: target.subscription_id });
        }
        this.#recomputeBillingMirror();
        return;
      }
    }
    const current = this.#billing();
    const wasPaying = current.proState === "active" || current.proState === "past_due";
    const from = tierOf(wasPaying, current.tier ?? readMeta(sql, META.tier));
    sql.exec("INSERT INTO billing (k, tier) VALUES (1, ?) ON CONFLICT(k) DO UPDATE SET tier = excluded.tier", tier);
    if (wasPaying && from !== tier) {
      recordPlanUpgrade(sql, { from, to: tier, now, periodEnd: current.periodEnd });
    }
  }

  /** ENG-745: records a subscription's seat quantity at once (the webhook confirms it). */
  async setSeats(seats: number, subscriptionId?: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const rows = this.#subscriptionRows();
    if (rows.length > 0) {
      const active = rows.filter((row) => row.state === "active" || row.state === "past_due");
      const target =
        (subscriptionId !== undefined ? rows.find((row) => row.subscription_id === subscriptionId) : undefined) ??
        active[0] ??
        [...rows].sort((a, b) => b.state_at - a.state_at || b.rid - a.rid)[0];
      if (target !== undefined) {
        sql.exec("UPDATE subscriptions SET seats = ? WHERE subscription_id = ?", normalizeSeats(seats), target.subscription_id);
        this.#recomputeBillingMirror();
        return;
      }
    }
    sql.exec("INSERT INTO billing (k, seats) VALUES (1, ?) ON CONFLICT(k) DO UPDATE SET seats = excluded.seats", normalizeSeats(seats));
  }

  /** The subscription's first paid invoice, once: it starts the refund window. */
  async noteFirstPayment(input: { invoiceId: string; at: number }): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO billing (k, first_invoice_id, first_paid_at) VALUES (1, ?, ?) ON CONFLICT(k) DO UPDATE SET first_invoice_id = COALESCE(first_invoice_id, excluded.first_invoice_id), first_paid_at = COALESCE(first_paid_at, excluded.first_paid_at)",
      input.invoiceId,
      input.at,
    );
  }

  /** ENG-1054: whether the #support notice for this key was sent (keys: new:<sessionId>, followup:<sessionId>). */
  async paidNoticeSent(key: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM meta WHERE key = ?", `support-paid:${key}`).toArray().length > 0;
  }

  /** ENG-1054: marks the #support notice for this key sent; true the first time (once per Checkout). */
  async markPaidNotice(key: string, now: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING RETURNING key", `support-paid:${key}`, String(now)).toArray().length > 0;
  }

  async markRefunded(at: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO billing (k, refunded_at) VALUES (1, ?) ON CONFLICT(k) DO UPDATE SET refunded_at = excluded.refunded_at", at);
  }

  /** The person's settings. `fallback` is the one store `planState` reads (meta `plan_fallback`, "off" = off). */
  async settings(): Promise<AccountSettings> {
    return { fallback: readMeta(this.ctx.storage.sql, META.fallback) !== "off" };
  }

  async setSettings(input: Partial<AccountSettings>): Promise<AccountSettings> {
    if (input.fallback !== undefined) await this.setPlanFallback(input.fallback);
    return this.settings();
  }

  /** "pro" or "free" now (see #plan). */
  async plan(now: number): Promise<Plan> {
    return this.#plan(now);
  }

  async billing(): Promise<BillingState> {
    const { stateAt: _stateAt, ...state } = this.#billing();
    return state;
  }

  /** ENG-753: every subscription row on the account (active, past_due and canceled), oldest first. */
  async listSubscriptions(): Promise<SubscriptionState[]> {
    const rows = this.#subscriptionRows();
    const stored = readMeta(this.ctx.storage.sql, META.tier);
    const fallback: PlanId = isPlanId(stored) ? stored : "starter";
    return rows.map((row) => {
      const active = row.state === "active" || row.state === "past_due";
      return {
        subscriptionId: row.subscription_id,
        tier: isPlanId(row.tier) ? row.tier : active ? fallback : null,
        state: row.state === "active" || row.state === "past_due" ? row.state : "canceled",
        periodEnd: row.period_end,
        cancelAtPeriodEnd: row.cancel_at_period_end === 1,
        seats: normalizeSeats(row.seats),
        paymentFailed: row.payment_failed === 1,
        trialing: row.trialing === 1,
        trialEnd: row.trialing === 1 ? row.trial_end : null,
        keptTier: isPaidPlan(row.kept_tier) ? row.kept_tier : null,
        keptUntil: typeof row.kept_until === "number" && Number.isSafeInteger(row.kept_until) ? row.kept_until : null,
        keptSeats: typeof row.kept_seats === "number" && Number.isFinite(row.kept_seats) && row.kept_seats >= 1 ? Math.trunc(row.kept_seats) : null,
        pendingTier: isPaidPlan(row.pending_tier) ? row.pending_tier : null,
        customerId: row.customer_id ?? null,
        createdAt: row.created_at,
        stateAt: row.state_at,
        reviewHeld: this.#reviewHeld(row.subscription_id),
      };
    });
  }

  /**
   * ENG-753: the account-level state for the Directory's mirror: active if any subscription is
   * active (else past_due), and the latest period end among them; canceled when none is on.
   */
  async subscriptionSummary(): Promise<{ state: "active" | "past_due" | "canceled"; periodEnd: number | null }> {
    const rows = this.#subscriptionRows();
    const on = rows.filter((row) => row.state === "active" || row.state === "past_due");
    if (on.length > 0) {
      const periodEnds = on.map((row) => row.period_end).filter((value): value is number => typeof value === "number");
      return {
        state: on.some((row) => row.state === "active") ? "active" : "past_due",
        periodEnd: periodEnds.length > 0 ? Math.max(...periodEnds) : null,
      };
    }
    if (rows.length === 0) return { state: "canceled", periodEnd: null };
    const latest = [...rows].sort((a, b) => b.state_at - a.state_at || b.rid - a.rid)[0]!;
    return { state: "canceled", periodEnd: latest.period_end };
  }

  async setCustomer(customerId: string): Promise<void> {
    // ENG-753: the account keeps its first Stripe customer; a second subscription on another
    // customer (a signed-out Checkout) records its own on its row instead.
    this.ctx.storage.sql.exec("INSERT INTO billing (k, customer_id) VALUES (1, ?) ON CONFLICT(k) DO UPDATE SET customer_id = COALESCE(billing.customer_id, excluded.customer_id)", customerId);
  }

  /**
   * Applies a subscription state from a webhook or claim, keyed on its own subscription row
   * (ENG-753). Ignored when an event newer than this one was applied to that row already. A
   * late event for an old subscription only touches its row and cannot clobber another active
   * subscription; billing is recomputed as the primary row's mirror afterwards.
   */
  async applySubscription(input: {
    subscriptionId: string;
    state: "active" | "past_due" | "canceled";
    periodEnd: number | null | undefined;
    /** Stripe's cancel_at_period_end; undefined keeps the stored one (false for a new subscription). */
    cancelAtPeriodEnd?: boolean;
    customerId?: string;
    eventAt: number;
    /** dl.new's plan; undefined keeps the one stored. Clears any pending tier (the plan is confirmed). */
    tier?: PlanId;
    /**
     * ENG-1130: Stripe's subscription has moved to this higher-priced tier, but its upgrade invoice
     * isn't paid yet. The stored tier stays as it is until the paid invoice confirms the tier.
     */
    pendingTier?: PlanId | null;
    /** The last invoice failed (true) or was paid (false); undefined keeps it. */
    paymentFailed?: boolean;
    /** Stripe's status is trialing (with its trial_end, Unix ms), or not; undefined keeps it. */
    trial?: { trialing: boolean; trialEnd: number | null };
    /** ENG-745: the subscription's seat quantity; undefined keeps it on the same subscription, 1 on a new one. */
    seats?: number;
    /** ENG-1135: the payment-review hold on this subscription (true holds the plan grant); undefined keeps it. */
    reviewHeld?: boolean;
  }): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const rows = this.#subscriptionRows();
    const existing = rows.find((row) => row.subscription_id === input.subscriptionId);
    const stale = existing !== undefined && input.eventAt < existing.state_at;
    // ENG-1130: a paid invoice for an upgrade that a newer customer.subscription.updated recorded
    // as pending still grants the tier. It only grants the tier (the newer state fields stay).
    const paidPending =
      stale &&
      existing !== undefined &&
      input.tier !== undefined &&
      existing.pending_tier === input.tier &&
      (existing.state === "active" || existing.state === "past_due");
    if (stale && !paidPending) return false;
    // The plan before this event on THIS subscription, for the week's pro-rata upgrade extra
    // (ENG-416) and the kept plan (ENG-751): a new subscription or one that wasn't paying before
    // is a new plan, not an upgrade, and gets the whole allowance.
    const wasPaying = existing !== undefined && (existing.state === "active" || existing.state === "past_due");
    const from = existing !== undefined ? tierOf(wasPaying, existing.tier ?? readMeta(sql, META.tier)) : undefined;
    const nextTier = input.tier ?? existing?.tier ?? null;
    const nextState = paidPending ? existing!.state : input.state;
    const nextSeats = paidPending ? normalizeSeats(existing!.seats) : input.seats !== undefined ? normalizeSeats(input.seats) : existing !== undefined ? normalizeSeats(existing.seats) : 1;
    const nextPeriodEnd = paidPending ? existing!.period_end : (input.periodEnd ?? existing?.period_end ?? null);
    const nextCancel = paidPending ? existing!.cancel_at_period_end === 1 : (input.cancelAtPeriodEnd ?? (existing !== undefined ? existing.cancel_at_period_end === 1 : false));
    const nextPaymentFailed = paidPending ? existing!.payment_failed : input.paymentFailed !== undefined ? (input.paymentFailed ? 1 : 0) : (existing?.payment_failed ?? 0);
    const nextTrialing = paidPending ? existing!.trialing : input.trial !== undefined ? (input.trial.trialing ? 1 : 0) : (existing?.trialing ?? 0);
    const nextTrialEnd = paidPending ? existing!.trial_end : input.trial !== undefined ? (input.trial.trialing ? input.trial.trialEnd : null) : (existing?.trial_end ?? null);
    const nextStateAt = paidPending ? existing!.state_at : input.eventAt;
    const createdAt = existing?.created_at ?? input.eventAt * 1000;
    const nextCustomer = existing?.customer_id ?? input.customerId ?? null;
    let nextPending: PlanId | null = existing !== undefined && isPaidPlan(existing.pending_tier) ? existing.pending_tier : null;
    if (input.pendingTier !== undefined) nextPending = input.pendingTier;
    // A confirmed tier ends any pending upgrade; an event without one keeps it (until cancel).
    if (input.tier !== undefined) nextPending = null;
    let keptTier: PaidPlan | null = existing !== undefined && isPaidPlan(existing.kept_tier) ? existing.kept_tier : null;
    let keptUntil: number | null = existing !== undefined && typeof existing.kept_until === "number" && Number.isSafeInteger(existing.kept_until) ? existing.kept_until : null;
    let keptSeats: number | null = existing !== undefined && typeof existing.kept_seats === "number" && Number.isFinite(existing.kept_seats) && existing.kept_seats >= 1 ? Math.trunc(existing.kept_seats) : null;
    if (input.tier !== undefined) {
      // An upgrade within the billing period unlocks only its pro-rated share of the bigger
      // plan's extra allowance for the rest of the week (ENG-416). The event's own time orders
      // the week, so a delayed webhook still lands in the week it happened.
      if (nextState === "active" && wasPaying && from !== undefined && from !== input.tier) {
        const periodEnd = nextPeriodEnd ?? existing?.period_end;
        recordPlanUpgrade(sql, { from, to: input.tier, now: input.eventAt * 1000, periodEnd, subscriptionId: input.subscriptionId });
        // ENG-751: a switch across the Standard/Fast line keeps the plan being left until the end
        // of the period already paid, on this subscription's own row.
        if (isPaidPlan(from)) {
          if (isFastPlan(from) !== isFastPlan(input.tier)) {
            const until = nextPeriodEnd ?? existing?.period_end;
            if (typeof until === "number" && Number.isFinite(until) && until > input.eventAt * 1000) {
              keptTier = from;
              keptUntil = Math.floor(until);
              keptSeats = existing !== undefined ? normalizeSeats(existing.seats) : nextSeats;
            }
          } else if (keptTier !== null && isFastPlan(keptTier) === isFastPlan(input.tier)) {
            // A same-line change leaves the other line's kept plan alone and clears one on its own
            // line (the subscription is back on it).
            keptTier = null;
            keptUntil = null;
            keptSeats = null;
          }
        }
      }
    }
    // A subscription that ended keeps nothing (and no upgrade stays pending).
    if (nextState === "canceled") {
      keptTier = null;
      keptUntil = null;
      keptSeats = null;
      nextPending = null;
    }
    sql.exec(
      `INSERT INTO subscriptions (subscription_id, tier, state, period_end, cancel_at_period_end, seats, payment_failed, trialing, trial_end, kept_tier, kept_until, kept_seats, customer_id, pending_tier, created_at, state_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id) DO UPDATE SET tier = excluded.tier, state = excluded.state, period_end = excluded.period_end,
         cancel_at_period_end = excluded.cancel_at_period_end, seats = excluded.seats, payment_failed = excluded.payment_failed,
         trialing = excluded.trialing, trial_end = excluded.trial_end, kept_tier = excluded.kept_tier,
         kept_until = excluded.kept_until, kept_seats = excluded.kept_seats, customer_id = COALESCE(subscriptions.customer_id, excluded.customer_id),
         pending_tier = excluded.pending_tier, state_at = excluded.state_at`,
      input.subscriptionId,
      nextTier,
      nextState,
      nextPeriodEnd,
      nextCancel ? 1 : 0,
      nextSeats,
      nextPaymentFailed,
      nextTrialing,
      nextTrialEnd,
      keptTier,
      keptUntil,
      keptSeats,
      nextCustomer,
      nextPending,
      createdAt,
      nextStateAt,
    );
    // ENG-1135: the caller (the webhook) checked this payment for the plan grant.
    if (input.reviewHeld !== undefined) this.#reviewHeldSet(input.subscriptionId, input.reviewHeld);
    if (input.customerId !== undefined) {
      sql.exec("INSERT INTO billing (k, customer_id) VALUES (1, ?) ON CONFLICT(k) DO UPDATE SET customer_id = COALESCE(billing.customer_id, excluded.customer_id)", input.customerId);
    }
    this.#recomputeBillingMirror();
    return true;
  }

  /**
   * ENG-1135: whether a subscription is held for payment review (its plan grant is off until
   * Sina releases it). Stored in this object's own payment_review_hold table, so the hold
   * survives eviction and redeploys; the synchronous plan readers read it from there.
   */
  #reviewHeld(subscriptionId: string): boolean {
    return this.ctx.storage.sql.exec<{ held: number }>("SELECT held FROM payment_review_hold WHERE subscription_id = ?", subscriptionId).toArray()[0]?.held === 1;
  }

  /** Records (held) or clears the payment-review hold; the billing mirror follows. Idempotent. */
  #reviewHeldSet(subscriptionId: string, held: boolean, at = Date.now()): void {
    if (held) {
      this.ctx.storage.sql.exec("INSERT INTO payment_review_hold (subscription_id, held, at) VALUES (?, 1, ?) ON CONFLICT(subscription_id) DO UPDATE SET held = 1, at = excluded.at", subscriptionId, at);
    } else {
      this.ctx.storage.sql.exec("DELETE FROM payment_review_hold WHERE subscription_id = ?", subscriptionId);
    }
  }

  /** ENG-1135: the RPC the claim, the webhook and the admin release call to record or clear a hold. */
  async applyReviewHold(subscriptionId: string, held: boolean, at?: number): Promise<void> {
    this.#reviewHeldSet(subscriptionId, held, at);
    this.#recomputeBillingMirror();
  }

  /**
   * Admin (ENG-751): sets the plan an account keeps until `until` (Unix ms), e.g. a manual
   * migration or make-good, or clears it with tier null. Written on the primary subscription row
   * (or `subscriptionId`) and mirrored onto billing when that row is primary.
   */
  async setKeptPlan(input: { tier: PaidPlan | null; until: number | null; subscriptionId?: string }): Promise<void> {
    const sql = this.ctx.storage.sql;
    const rows = this.#subscriptionRows();
    if (rows.length > 0) {
      const active = rows.filter((row) => row.state === "active" || row.state === "past_due");
      const target =
        (input.subscriptionId !== undefined ? rows.find((row) => row.subscription_id === input.subscriptionId) : undefined) ??
        active[0] ??
        [...rows].sort((a, b) => b.state_at - a.state_at || b.rid - a.rid)[0];
      if (target !== undefined) {
        if (input.tier === null) {
          sql.exec("UPDATE subscriptions SET kept_tier = NULL, kept_until = NULL, kept_seats = NULL WHERE subscription_id = ?", target.subscription_id);
        } else {
          sql.exec(
            "UPDATE subscriptions SET kept_tier = ?, kept_until = ?, kept_seats = ? WHERE subscription_id = ?",
            input.tier,
            input.until,
            normalizeSeats(target.seats),
            target.subscription_id,
          );
        }
        this.#recomputeBillingMirror();
        return;
      }
    }
    sql.exec(
      "INSERT INTO billing (k, kept_tier, kept_until) VALUES (1, ?, ?) ON CONFLICT(k) DO UPDATE SET kept_tier = excluded.kept_tier, kept_until = excluded.kept_until",
      input.tier,
      input.tier === null ? null : input.until,
    );
  }

  /** Adds a dollar top-up (usage dollars) once per id (the Checkout Session). False when it was already added. */
  async grantCredit(input: { id: string; usd: number; createdAt: number; expiresAt: number }): Promise<boolean> {
    return (
      this.ctx.storage.sql
        .exec(
          "INSERT INTO topups (id, tokens, used, created_at, expires_at, usd, used_usd) VALUES (?, 0, 0, ?, ?, ?, 0) ON CONFLICT(id) DO NOTHING RETURNING id",
          input.id,
          input.createdAt,
          input.expiresAt,
          input.usd,
        )
        .toArray().length > 0
    );
  }

  /**
   * Adds a token top-up once per id (the old Checkout product, an admin's token grant), and answers
   * what is left. `real` (a grant, ENG-436): `tokens` are REAL tokens, stored as their counted room
   * (real × countedPerReal) so a request charges what it costs: 1B real is ~1B real, not 64.1M.
   */
  async grantTopup(input: {
    id: string;
    tokens: number;
    createdAt: number;
    expiresAt: number;
    model?: string;
    real?: { countedPerReal: number };
  }): Promise<{ created: boolean; tokens: number; used: number; expiresAt: number }> {
    const stored = input.real ? Math.round(input.tokens * input.real.countedPerReal) : input.tokens;
    // ENG-785: the old Standard DeepSeek id is a hidden alias of the 1214 model.
    const model = input.model !== undefined ? canonicalModelId(input.model) : undefined;
    const created =
      this.ctx.storage.sql
        .exec("INSERT INTO topups (id, tokens, used, created_at, expires_at, model, real) VALUES (?, ?, 0, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id", input.id, stored, input.createdAt, input.expiresAt, model ?? null, input.real ? 1 : 0)
        .toArray().length > 0;
    if (created && input.id.startsWith("grant:") && !input.id.startsWith("grant:auto-cap-")) markGrantNoticePending(this.ctx.storage.sql);
    const row = this.ctx.storage.sql.exec<{ tokens: number; used: number; expires_at: number }>("SELECT tokens, used, expires_at FROM topups WHERE id = ?", input.id).toArray()[0];
    return { created, tokens: row?.tokens ?? stored, used: row?.used ?? 0, expiresAt: row?.expires_at ?? input.expiresAt };
  }

  /**
   * Adds a DeepSeek top-up pack's tokens once per Checkout Session (ENG-366): a token top-up
   * scoped to DeepSeek, id `pack:<session>`, so a retried or replayed webhook grants nothing new
   * and answers with what was granted the first time. Each session is its own row; the checkout
   * routes cap how many an account may buy in a week (packsPerWeek, ENG-471).
   */
  async buyPack(input: { sessionId: string; tokens: number; createdAt: number; expiresAt: number; weekLimit?: { since: number; perWeek: number } }): Promise<{ created: boolean; tokens: number; used: number; expiresAt: number; refused?: "week_limit" }> {
    const id = `pack:${input.sessionId}`;
    // Idempotency first: a replayed webhook for a paid session stays granted, never refused.
    const existing = this.ctx.storage.sql.exec<{ tokens: number; used: number; expires_at: number }>("SELECT tokens, used, expires_at FROM topups WHERE id = ?", id).toArray()[0];
    if (existing) return { created: false, tokens: existing.tokens, used: existing.used, expiresAt: existing.expires_at };
    // ENG-874: the weekly ceiling is enforced here, atomically with the insert (no await between
    // the count and the insert), so two paid Checkout Sessions in one week cannot both grant.
    if (input.weekLimit) {
      const granted = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM topups WHERE id LIKE 'pack:%' AND created_at >= ?", input.weekLimit.since).toArray()[0]?.n ?? 0;
      if (granted >= input.weekLimit.perWeek) return { created: false, refused: "week_limit", tokens: 0, used: 0, expiresAt: input.expiresAt };
    }
    return this.grantTopup({ id, tokens: input.tokens, createdAt: input.createdAt, expiresAt: input.expiresAt, model: DEEPSEEK_MODEL });
  }

  /**
   * Removes one admin token grant by its full id (`grant:` + the id the grant route was given),
   * the admin's undo for a mistaken grant (ENG-141). Grants only: the id must start with `grant:`,
   * and the row must be one the grant route made (no dollars, tokens to spend), so a paid dollar
   * top-up can never match. Any other id (an old paid top-up, a referral or claim row) is left
   * alone and answers null. Returns the whole deleted row, or null when there is no such grant.
   * In-flight holds are left to release on their own; nothing else (sessions, keys, usage) is touched.
   */
  async revokeGrant(id: string): Promise<TopupRow | null> {
    if (!id.startsWith("grant:")) return null;
    const row = this.ctx.storage.sql
      .exec<TopupRow>("DELETE FROM topups WHERE id = ? AND usd IS NULL AND tokens > 0 RETURNING id, tokens, used, created_at, expires_at, usd, used_usd, model", id)
      .toArray()[0];
    return row ?? null;
  }

  /**
   * Puts a grant `revokeGrant` deleted back exactly as it was (ENG-141): the route restores it when
   * the audit line cannot be written, so a grant is never removed without one. Every column comes
   * back; an id already there again is left as it is.
   */
  async restoreGrant(row: TopupRow): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO topups (id, tokens, used, created_at, expires_at, usd, used_usd, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      row.id,
      row.tokens,
      row.used,
      row.created_at,
      row.expires_at,
      row.usd,
      row.used_usd,
      row.model,
    );
    if (row.id.startsWith("grant:") && !row.id.startsWith("grant:auto-cap-")) markGrantNoticePending(this.ctx.storage.sql);
  }

  /** The DeepSeek top-up packs still spendable at `now` (ENG-366): each with its counted left and expiry, oldest first. */
  async packsActive(now: number): Promise<Array<{ id: string; tokens: number; used: number; left: number; createdAt: number; expiresAt: number }>> {
    return this.ctx.storage.sql
      .exec<{ id: string; tokens: number; used: number; created_at: number; expires_at: number }>(
        "SELECT id, tokens, used, created_at, expires_at FROM topups WHERE id LIKE 'pack:%' AND tokens > 0 AND expires_at > ? AND used < tokens ORDER BY expires_at, id",
        now,
      )
      .toArray()
      .map((row) => ({ id: row.id, tokens: row.tokens, used: row.used, left: Math.max(0, row.tokens - row.used), createdAt: row.created_at, expiresAt: row.expires_at }));
  }

  /**
   * How many DeepSeek top-up packs this account was granted at or after `since` (ENG-471): the
   * week's ceiling counts pack rows by their `created_at`, which buyPack/grantTopup write.
   */
  async packsGrantedSince(since: number): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM topups WHERE id LIKE 'pack:%' AND created_at >= ?", since).toArray()[0]?.n ?? 0;
  }

  /** The token top-ups (and grants) with tokens left, for the admin's view of one person. */
  async tokenGrants(now: number): Promise<Array<{ id: string; model: string | null; tokens: number; used: number; left: number; createdAt: number; expiresAt: number }>> {
    return this.ctx.storage.sql
      .exec<{ id: string; model: string | null; tokens: number; used: number; created_at: number; expires_at: number }>(
        "SELECT id, model, tokens, used, created_at, expires_at FROM topups WHERE tokens > 0 AND expires_at > ? AND used < tokens ORDER BY expires_at, id",
        now,
      )
      .toArray()
      .map((row) => ({ id: row.id, model: row.model, tokens: row.tokens, used: row.used, left: Math.max(0, row.tokens - row.used), createdAt: row.created_at, expiresAt: row.expires_at }));
  }

  /**
   * ENG-726: every token top-up and grant row for the admin's view of one person, including
   * spent and expired rows, each with its status at `now`.
   */
  async tokenGrantHistory(now: number): Promise<Array<{ id: string; model: string | null; tokens: number; used: number; createdAt: number; expiresAt: number; status: "spent" | "expired" | "active" }>> {
    return this.ctx.storage.sql
      .exec<{ id: string; model: string | null; tokens: number; used: number; created_at: number; expires_at: number }>(
        "SELECT id, model, tokens, used, created_at, expires_at FROM topups WHERE tokens > 0 ORDER BY created_at, id",
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        model: row.model,
        tokens: row.tokens,
        used: row.used,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        status: row.used >= row.tokens ? "spent" : row.expires_at <= now ? "expired" : "active",
      }));
  }

  /**
   * ENG-172: the counted tokens granted to this account as a referral reward for friends who
   * joined (`ref-<friendId>` rows), all-time, including rows now spent or expired. Never the
   * account's own welcome grant (`ref-welcome-<ownId>`): both sides get one, but the /invite page
   * shows what the referrer has earned. The caller converts counted to real tokens.
   */
  async referralRewardEarned(): Promise<number> {
    const row = this.ctx.storage.sql
      .exec<{ tokens: number | null }>("SELECT SUM(tokens) AS tokens FROM topups WHERE id GLOB 'ref-[0-9]*' AND tokens > 0")
      .toArray()[0];
    return row?.tokens ?? 0;
  }

  /**
   * Token top-up tokens `model` may spend at `now`: a scoped one (an admin's grant) serves only
   * that model, in-flight holds taken off. `model` null: just the old unscoped top-ups, for a
   * family whose budget is zero (off), which a grant never serves (ENG-52).
   */
  #topupRoom(model: string | null, now: number, includePacks = true): number {
    const sql = this.ctx.storage.sql;
    // DeepSeek top-up packs (ENG-366) are DeepSeek requests' only: `includePacks` false leaves
    // them out, so a Kimi refusal is never served on DeepSeek from a pack (they are not grants).
    const packFilter = includePacks ? "" : " AND id NOT LIKE 'pack:%'";
    // ENG-651: once the plan has ended, an admin grant serves no longer; a pack bought on the plan
    // still does (this is the room the Free plan's serving path draws the pack from).
    const grantFilter = this.#grantFilter(now);
    const left = (
      model === null
        ? sql.exec<{ left: number | null }>(`SELECT SUM(tokens - used) AS left FROM topups WHERE tokens > 0 AND model IS NULL${packFilter}${grantFilter} AND expires_at > ? AND used < tokens`, now)
        : sql.exec<{ left: number | null }>(`SELECT SUM(tokens - used) AS left FROM topups WHERE tokens > 0 AND (model IS NULL OR model = ?)${packFilter}${grantFilter} AND expires_at > ? AND used < tokens`, model, now)
    ).toArray()[0]?.left ?? 0;
    const reserved = (
      model === null
        ? sql.exec<{ total: number | null }>("SELECT SUM(amount) AS total FROM reservations WHERE source = 'topup' AND model IS NULL").toArray()[0]?.total ?? 0
        : sql.exec<{ total: number | null }>("SELECT SUM(amount) AS total FROM reservations WHERE source = 'topup' AND model = ?", model).toArray()[0]?.total ?? 0
    );
    return Math.max(0, left - reserved);
  }

  async setStatus(status: AccountStatus): Promise<boolean> {
    const row = this.#row();
    if (!row) return false;
    this.ctx.storage.sql.exec("UPDATE account SET status = ? WHERE github_id = ?", status, row.github_id);
    return true;
  }

  /**
   * Admin: per-person weekly caps (null = back to the default; undefined = unchanged) and
   * optionally this week's counters.
   */
  async setGrant(input: {
    tokensPerWeek: number | null | undefined;
    usdPerWeek: number | null | undefined;
    usedThisWeek: number | undefined;
    /** GPT-6's spend this week (the budget the older fields describe). */
    spentUsdThisWeek: number | undefined;
    /** DeepSeek's spend this week. */
    deepseekSpentUsdThisWeek?: number | undefined;
    limits: Limits;
    now: number;
  }): Promise<Allowance | undefined> {
    const row = this.#current(input.now);
    if (!row) return undefined;
    const sql = this.ctx.storage.sql;
    if (input.tokensPerWeek !== undefined) sql.exec("UPDATE account SET weekly_tokens = ? WHERE github_id = ?", input.tokensPerWeek, row.github_id);
    if (input.usdPerWeek !== undefined) sql.exec("UPDATE account SET weekly_usd = ? WHERE github_id = ?", input.usdPerWeek, row.github_id);
    if (input.usedThisWeek !== undefined) {
      sql.exec("UPDATE account SET used = ? WHERE github_id = ?", input.usedThisWeek, row.github_id);
      // The Luna pool is the one the weekly grant covers, so its counter is what the admin set.
      sql.exec(
        "INSERT INTO pool_usage (week_start, pool, used) VALUES (?, 'luna', ?) ON CONFLICT(week_start, pool) DO UPDATE SET used = excluded.used",
        weekStart(input.now),
        input.usedThisWeek,
      );
    }
    // cost_used is the total: setting one family's spend keeps the other's.
    if (input.deepseekSpentUsdThisWeek !== undefined) {
      sql.exec("UPDATE account SET cost_used = MAX(0, cost_used - cost_used_deepseek) + ?, cost_used_deepseek = ? WHERE github_id = ?", input.deepseekSpentUsdThisWeek, input.deepseekSpentUsdThisWeek, row.github_id);
    }
    if (input.spentUsdThisWeek !== undefined) sql.exec("UPDATE account SET cost_used = cost_used_deepseek + ? WHERE github_id = ?", input.spentUsdThisWeek, row.github_id);
    return this.#allowance(this.#current(input.now), input.now, input.limits);
  }

  /**
   * Admin credit: gives back `countedTokens` of this week's usage on one model, for tokens charged
   * by an upstream fault. Every meter the model's requests were charged to goes down by up to that
   * much, floored at 0: the plan's per-model meter (paid plans and the Free plan), and the free
   * tier's weekly counters (the pool's tokens, the family's tokens and, at the model's output
   * price, its dollars). Undefined with no account.
   */
  async creditTokens(input: { model: string; countedTokens: number; now: number }): Promise<
    { planCounted: number; poolTokens: number; familyTokens: number; usd: number } | undefined
  > {
    const row = this.#current(input.now);
    if (!row) return undefined;
    const model = modelById(input.model);
    if (!model) return undefined;
    const sql = this.ctx.storage.sql;
    const start = weekStart(input.now);
    const tokens = Math.max(0, Math.round(input.countedTokens));
    const family = familyOfPool(model.pool);
    return this.ctx.storage.transactionSync(() => {
      const planCounted = creditMeter(sql, model.id, tokens, input.now);
      const pool = sql.exec<{ used: number }>("SELECT used FROM pool_usage WHERE week_start = ? AND pool = ?", start, model.pool).toArray()[0]?.used ?? 0;
      const poolTokens = Math.min(tokens, Math.max(0, pool));
      if (poolTokens > 0) {
        sql.exec("UPDATE pool_usage SET used = used - ? WHERE week_start = ? AND pool = ?", poolTokens, start, model.pool);
        sql.exec("UPDATE account SET used = MAX(0, used - ?) WHERE github_id = ?", poolTokens, row.github_id);
      }
      const familyRow = sql.exec<{ tokens: number }>("SELECT tokens FROM family_tokens WHERE week_start = ? AND family = ?", start, family).toArray()[0]?.tokens ?? 0;
      const familyTokens = Math.min(tokens, Math.max(0, familyRow));
      if (familyTokens > 0) sql.exec("UPDATE family_tokens SET tokens = tokens - ? WHERE week_start = ? AND family = ?", familyTokens, start, family);
      const fresh = this.#row()!;
      const spent = family === "deepseek" ? fresh.cost_used_deepseek : Math.max(0, fresh.cost_used - fresh.cost_used_deepseek);
      const usd = Math.min(Math.max(0, spent), (tokens * model.prices.output) / 1_000_000);
      if (usd > 0) {
        if (family === "deepseek") sql.exec("UPDATE account SET cost_used = MAX(0, cost_used - ?), cost_used_deepseek = MAX(0, cost_used_deepseek - ?) WHERE github_id = ?", usd, usd, row.github_id);
        else sql.exec("UPDATE account SET cost_used = MAX(0, cost_used - ?) WHERE github_id = ?", usd, row.github_id);
      }
      return { planCounted, poolTokens, familyTokens, usd };
    });
  }

  /**
   * Admin grant: raises the personal weekly dollar cap to `usd`, never lowering a higher one
   * already set. Returns the personal cap now in place, or undefined for no account.
   */
  async raiseUsdCap(usd: number): Promise<number | undefined> {
    const row = this.#row();
    if (!row) return undefined;
    if (row.weekly_usd !== null && row.weekly_usd >= usd) return row.weekly_usd;
    this.ctx.storage.sql.exec("UPDATE account SET weekly_usd = ? WHERE github_id = ?", usd, row.github_id);
    return usd;
  }

  // ─── Sessions and server keys ─────────────────────────────────────────────

  /**
   * Stops access tokens of these sign-in sessions (refresh-token families) from working before
   * they expire. `until` is when the last of them would have expired anyway. `notBefore`
   * (Unix seconds) also stops older access tokens that carry no session id.
   */
  async revokeSessions(input: { sids: string[]; until: number; notBefore?: number; now: number }): Promise<void> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM revoked_sessions WHERE expires_at <= ?", input.now);
      for (const sid of input.sids) {
        sql.exec("INSERT INTO revoked_sessions (sid, expires_at) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)", sid, input.until);
        // Harness keys minted from that sign-in end with it (they can outlive the record above).
        sql.exec("DELETE FROM harness_keys WHERE sid = ?", sid);
        sql.exec("DELETE FROM autopilot_keys WHERE sid = ?", sid);
        // A revoked dl.new web session is no longer live.
        sql.exec("DELETE FROM web_sessions WHERE sid = ?", sid);
      }
      if (input.notBefore !== undefined) sql.exec("DELETE FROM harness_keys WHERE sid IS NULL");
      if (input.notBefore !== undefined) sql.exec("DELETE FROM autopilot_keys WHERE sid IS NULL AND parent IS NULL");
      if (input.notBefore !== undefined) {
        sql.exec("INSERT INTO meta (key, value) VALUES ('not_before', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(input.notBefore));
      }
    });
  }

  /** Records a dl.new web session (its JWT's session id) so it can be listed and revoked. */
  async recordWebSession(sid: string, now: number, expiresAt: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM web_sessions WHERE expires_at <= ?", now);
    sql.exec("INSERT INTO web_sessions (sid, created_at, expires_at) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)", sid, now, expiresAt);
  }

  /** The live dl.new web session ids of the account (expired ones are not listed). */
  async webSessionSids(now: number): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ sid: string }>("SELECT sid FROM web_sessions WHERE expires_at > ?", now).toArray().map((row) => row.sid);
  }

  /**
   * Deletes everything the account holds (`POST /admin/people/:githubId/delete`): the account row,
   * every key, usage, meters, billing, trial, top-ups, settings and notices. Only the session
   * revocations stay (`revoked_sessions` and meta's `not_before`), with `sids` and `notBefore`
   * added, so access tokens issued before stop working at once and a new sign-in starts clean.
   * Returns rows removed per table. An internal service account is refused (InternalAccountError)
   * unless `synthetic` is true and its internal name has the synthetic new-user monitor's
   * synthetic-new-user-<base36> format (ENG-1115; app.ts and the Directory check the rest).
   */
  async purge(input: { sids: string[]; until: number; notBefore: number; synthetic?: boolean }): Promise<Record<string, number>> {
    const sql = this.ctx.storage.sql;
    // An internal service account (internal-accounts.ts) is never purged, except the synthetic
    // new-user monitor's own accounts (ENG-1115): app.ts and the Directory check the email
    // identity, age and keepEmails; this last line only sees the internal name, so it accepts
    // nothing but the monitor's synthetic-new-user-<base36> format.
    const internalName = readMeta(sql, INTERNAL_META);
    if (internalName !== undefined && !(input.synthetic === true && SYNTHETIC_ACCOUNT_NAME.test(internalName))) {
      throw new InternalAccountError(this.#row()?.github_id ?? 0);
    }
    const removed = this.ctx.storage.transactionSync(() => {
      const removed: Record<string, number> = {};
      const tables = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' ORDER BY name")
        .toArray()
        .map((row) => row.name);
      for (const table of tables) {
        if (table === "revoked_sessions") continue;
        const n = sql.exec(`DELETE FROM "${table}"${table === "meta" ? " WHERE key != 'not_before'" : ""} RETURNING 1`).toArray().length;
        if (n > 0) removed[table] = n;
      }
      for (const sid of input.sids) {
        sql.exec("INSERT INTO revoked_sessions (sid, expires_at) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)", sid, input.until);
      }
      sql.exec(
        "INSERT INTO meta (key, value) VALUES ('not_before', ?) ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)",
        String(input.notBefore),
      );
      return removed;
    });
    await this.ctx.storage.deleteAlarm();
    return removed;
  }

  /** Whether an access token from session `sid`, issued at `iat` (Unix seconds), still counts. */
  async sessionAllowed(sid: string | undefined, iat: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (sid !== undefined) {
      if (sql.exec("SELECT 1 FROM revoked_sessions WHERE sid = ?", sid).toArray().length > 0) return false;
      // A live dl.new web session (recorded when issued) counts until it is revoked or expires.
      if (sql.exec("SELECT 1 FROM web_sessions WHERE sid = ?", sid).toArray().length > 0) return true;
    }
    const row = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'not_before'").toArray()[0];
    const notBefore = Number(row?.value ?? "0");
    return sid === undefined ? iat > notBefore : iat >= notBefore;
  }

  /**
   * Marks the account an internal service account (internal-accounts.ts; the Directory's
   * `internal_accounts` is the record): its keys skip the tool key switch and `purge` refuses it.
   * False when the account doesn't exist (activate it first).
   */
  async markInternal(name: string): Promise<boolean> {
    if (!this.#row()) return false;
    writeMeta(this.ctx.storage.sql, INTERNAL_META, name);
    return true;
  }

  /** The internal service account's name, or null for every other account. */
  async internalName(): Promise<string | null> {
    return readMeta(this.ctx.storage.sql, INTERNAL_META) ?? null;
  }

  /** Read-only capability check before a Worker attempts versioned CLI issuance. */
  async cliKeyIssuanceVersion(): Promise<number> {
    return 1;
  }

  /** Distinct RPC: an old DO cannot silently ignore CLI name allocation as an unknown option. */
  async createCliKey(input: { name: string; now: number; max: number }): Promise<CreateKeyResult> {
    return this.createKey({ name: input.name, now: input.now, max: input.max, kind: "tool", format: "dl_sk", autoName: true });
  }

  /**
   * Creates a named key of one kind (a server key unless said). The secret is returned here once;
   * only its hash is kept. `max`: that kind's keys per account (MAX_SERVER_KEYS for server keys).
   */
  async createKey(input: { name: string; now: number; kind?: KeyKind; max?: number; format?: KeyFormat; weeklyLimit?: number | null; autoName?: boolean }): Promise<CreateKeyResult> {
    const kind = input.kind ?? "server";
    const max = input.max ?? MAX_SERVER_KEYS;
    const sql = this.ctx.storage.sql;
    const id = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const secret = randomToken();
    const hash = await sha256Hex(secret);
    const format = input.format ?? "dlk";
    const hint = format !== "dlk" ? secret.slice(-4) : null;
    const weeklyLimit = input.weeklyLimit ?? null;
    // No await between checking the account/cap/name and inserting: concurrent RPCs must not
    // exceed the cap or race a name's UNIQUE constraint while hashing a fresh secret.
    const allocated = this.ctx.storage.transactionSync(() => {
      const row = this.#row();
      if (!row) return { ok: false, code: "not_invited" } as const;
      if (row.status === "blocked") return { ok: false, code: "blocked" } as const;
      if (row.status === "suspended") return { ok: false, code: "suspended" } as const;
      const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM server_keys WHERE kind = ?", kind).toArray()[0]?.n ?? 0;
      if (count >= max) return { ok: false, code: "key_limit_reached", max } as const;
      let name = input.name;
      if (input.autoName) {
        // Names are labels, never key identity. At most N stored names can occupy the first
        // N+1 candidates, including names owned by the other key kind. Revocation deletes rows.
        const names = new Set(sql.exec<{ name: string }>("SELECT name FROM server_keys").toArray().map((key) => key.name));
        for (let suffix = 2; names.has(name); suffix++) {
          const tail = ` (${suffix})`;
          name = `${input.name.slice(0, 64 - tail.length)}${tail}`;
        }
      } else if (sql.exec("SELECT 1 FROM server_keys WHERE name = ?", name).toArray().length > 0) {
        return { ok: false, code: "key_name_taken" } as const;
      }
      sql.exec("INSERT INTO server_keys (id, name, key_hash, created_at, kind, format, hint, weekly_limit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, name, hash, input.now, kind, format, hint, weeklyLimit);
      return { ok: true, row, name } as const;
    });
    if (!allocated.ok) return allocated;
    const { row, name } = allocated;
    // The funnel row (funnel-events.ts). app.ts createKey writes the same id after this call; INSERT OR IGNORE keeps it one row.
    // A lost count never costs the person a key they can't see again.
    try {
      if (this.env.DIRECTORY) await countedDirectory(this.env.DIRECTORY.getByName("directory"), () => "account-object", () => input.now, []).funnelEvent({ id: `key:${row.github_id}:${id}`, at: input.now, event: "key_created", account: row.github_id, props: { via: kind } });
    } catch (error) {
      console.error("funnel: key_created write failed", error instanceof Error ? error.name : "error");
    }
    const key = format === "dl_sk" ? formatApiKey(row.github_id, id, secret) : format === "dl_mk" ? formatManagementKey(row.github_id, id, secret) : `dlk_${row.github_id}_${id}_${secret}`;
    return { ok: true, key, view: { id, name, kind, createdAt: input.now, lastUsedAt: null, lastTool: null, format, hint, weeklyLimit } };
  }

  async listKeys(): Promise<ServerKeyView[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; name: string; kind: string; created_at: number; last_used_at: number | null; last_tool: string | null; format: string; hint: string | null; weekly_limit: number | null }>(
        "SELECT id, name, kind, created_at, last_used_at, last_tool, format, hint, weekly_limit FROM server_keys ORDER BY created_at, id",
      )
      .toArray()
      .map((key) => {
        const kind = keyKind(key.kind);
        const format: KeyFormat = key.format === "dl_sk" ? "dl_sk" : key.format === "dl_mk" ? "dl_mk" : "dlk";
        return { id: key.id, name: key.name, kind, createdAt: key.created_at, lastUsedAt: key.last_used_at, lastTool: kind === "tool" ? key.last_tool : null, format, hint: key.hint, weeklyLimit: key.weekly_limit };
      });
  }

  /** ENG-942: sets or clears one key's weekly real-token limit; undefined when no such key. */
  async setKeyWeeklyLimit(id: string, weeklyLimit: number | null, kind?: KeyKind): Promise<ServerKeyView | undefined> {
    const sql = this.ctx.storage.sql;
    const found = (kind === undefined ? sql.exec("SELECT 1 FROM server_keys WHERE id = ?", id) : sql.exec("SELECT 1 FROM server_keys WHERE id = ? AND kind = ?", id, kind)).toArray().length > 0;
    if (!found) return undefined;
    if (kind === undefined) sql.exec("UPDATE server_keys SET weekly_limit = ? WHERE id = ?", weeklyLimit, id);
    else sql.exec("UPDATE server_keys SET weekly_limit = ? WHERE id = ? AND kind = ?", weeklyLimit, id, kind);
    return (await this.listKeys()).find((key) => key.id === id);
  }

  /** ENG-942: this week's real and counted tokens and request count per key id. */
  async keyUsageThisWeek(now: number): Promise<Record<string, { real: number; counted: number; requests: number }>> {
    return keyUsageThisWeek(this.ctx.storage.sql, now);
  }

  /** The allowance and the key counts in one call, for the admin people list (one RPC per person, not two). */
  async adminSummary(now: number, limits: Limits): Promise<{ allowance: Allowance; serverKeys: number; toolKeys: number }> {
    return { allowance: this.#allowance(this.#current(now), now, limits), serverKeys: await this.keyCount("server"), toolKeys: await this.keyCount("tool") };
  }

  /** ENG-986: the last four characters a dl_sk_ key's masked name shows (dl_sk_…a1b2), or null. */
  async keyHint(id: string): Promise<string | null> {
    const row = this.ctx.storage.sql.exec<{ hint: string | null }>("SELECT hint FROM server_keys WHERE id = ?", id).toArray()[0];
    return row?.hint ?? null;
  }

  /**
   * ENG-986: what the Directory's burn-rate pass needs of this account: its plan label, this
   * week's real tokens on the plan meter (prompt + output) and the weekly budget in real tokens
   * it is held to (0 when it has none: no plan). Read-only; counts only.
   */
  async burnInfo(now: number, config: FreeConfig): Promise<{ plan: string; label: string; weekRealTokens: number; weeklyBudgetTokens: number }> {
    const state = await this.planState(now, [], config);
    const week = this.ctx.storage.sql.exec<{ real: number | null }>("SELECT SUM(prompt + output) AS real FROM model_usage WHERE week_start = ?", weekStart(now)).toArray()[0]?.real ?? 0;
    if (state.tier !== "none") {
      const grants = state.plans.filter((grant) => grant.tier !== "none");
      const label = grants.length > 0 ? grants.map((grant) => `${planName(grant.tier as BillingPlan)}${grant.seats > 1 ? ` ×${grant.seats}` : ""}`).join(" + ") : planName(state.tier);
      const standard = capacityBudget(state, config, state.extra, now)?.realUnits ?? 0;
      const fast = capacityLimits(state, config, state.extra, now).find((limit) => limit.model === ULTRAFAST_MODEL)?.realTokens ?? 0;
      return { plan: state.tier, label, weekRealTokens: week, weeklyBudgetTokens: standard + fast };
    }
    if (state.freePlan) return { plan: "free", label: "Free", weekRealTokens: week, weeklyBudgetTokens: config.freePlanWeeklyRealTokens };
    return { plan: "none", label: "no plan", weekRealTokens: week, weeklyBudgetTokens: 0 };
  }


  /**
   * ENG-477: one person's plan and this week's use, for the stats feed: the plan id ("free" for
   * dl.new's Free plan, else the paid/team tier, "none" when there is none), the real tokens
   * (prompt + output) the meter settled this week, its request count, and whether they reached a
   * weekly cap (Free: DeepSeek's own weekly cap; a plan: any model at its limit).
   */
  async weekUsageSummary(now: number, config: FreeConfig): Promise<{ plan: string; realTokens: number; requests: number; capped: boolean }> {
    const state = await this.planState(now);
    const meters = await this.meters(now);
    const view = planUsageView({ state, meters, config, bonus: { granted: false, fullyClaimed: false }, now });
    const deepseek = view.models.find((row) => row.model === DEEPSEEK_MODEL);
    const capped = state.freePlan ? (deepseek?.countedUsed ?? 0) >= freePlanCountedLimit(config) : view.models.some((row) => row.usedShare !== null && row.usedShare !== undefined && row.usedShare >= 1);
    return { plan: state.freePlan ? "free" : state.tier, realTokens: view.totals.realTokens, requests: view.totals.requests, capped };
  }

  /**
   * ENG-727: one read-only snapshot for the admin named queries (GET /admin/queries): this week's
   * plan, real tokens and requests, whether it hit a cap, and the active token grants (packs left
   * out). Counts only, no content.
   */
  async querySnapshot(now: number, config: FreeConfig): Promise<{ plan: string; realTokens: number; requests: number; capped: boolean; grants: Array<{ id: string; tokens: number; used: number; left: number; expiresAt: number }> }> {
    const usage = await this.weekUsageSummary(now, config);
    // Only grants (topup-pack.ts bonusKinds): admin grants, claim bonuses and referrals. Packs are
    // purchases and legacy bare-id rows are old dollar top-ups, not grants.
    const grants = (await this.tokenGrants(now))
      .filter((grant) => grant.id.startsWith("grant:") || grant.id.startsWith("claim:") || grant.id.startsWith("ref-"))
      .map((grant) => ({
        // ENG-234: a notice claim's id is `claim:<43-char bearer token>`; never return the token.
        id: grant.id.startsWith("claim:") ? `claim:${grant.id.slice("claim:".length, "claim:".length + 8)}` : grant.id,
        tokens: grant.tokens,
        used: grant.used,
        left: grant.left,
        expiresAt: grant.expiresAt,
      }));
    return { ...usage, grants };
  }

  /** How many keys of one kind (server keys unless said) the account has. */
  async keyCount(kind: KeyKind = "server"): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM server_keys WHERE kind = ?", kind).toArray()[0]?.n ?? 0;
  }

  /** Deletes one key (only of `kind` when given); false when there is no such key. */
  async revokeKey(id: string, kind?: KeyKind): Promise<boolean> {
    const found = (kind === undefined ? this.ctx.storage.sql.exec("SELECT 1 FROM server_keys WHERE id = ?", id) : this.ctx.storage.sql.exec("SELECT 1 FROM server_keys WHERE id = ? AND kind = ?", id, kind)).toArray().length > 0;
    if (found) {
      this.ctx.storage.sql.exec("DELETE FROM server_keys WHERE id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM key_usage WHERE key_id = ?", id);
      // ENG-883: a new key starts with a clean network and alert-day history.
      this.ctx.storage.sql.exec("DELETE FROM key_networks WHERE key_id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM key_safety_alerts WHERE alert_key LIKE ?", `key-alert:${id}:%`);
      // The Autopilot keys it minted end with it.
      this.ctx.storage.sql.exec("DELETE FROM autopilot_keys WHERE parent = ?", id);
    }
    return found;
  }

  /** Deletes every key, server and tool (and every harness and Autopilot key); returns how many there were. */
  async revokeAllKeys(): Promise<number> {
    const count = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM server_keys").toArray()[0]?.n ?? 0;
    this.ctx.storage.sql.exec("DELETE FROM server_keys");
    this.ctx.storage.sql.exec("DELETE FROM key_usage");
    this.ctx.storage.sql.exec("DELETE FROM key_networks");
    this.ctx.storage.sql.exec("DELETE FROM key_safety_alerts");
    this.ctx.storage.sql.exec("DELETE FROM harness_keys");
    this.ctx.storage.sql.exec("DELETE FROM autopilot_keys");
    return count;
  }

  /**
   * Mints an Autopilot key (see AUTOPILOT_KEY_TTL_MS) for one Autopilot dl launches: from the dl
   * key `parent` (its id) or the sign-in session `sid`. The secret is returned here once.
   */
  async createAutopilotKey(input: { parent?: string; sid?: string; now: number }): Promise<CreateAutopilotKeyResult> {
    const row = this.#row();
    if (!row) return { ok: false, code: "not_invited" };
    if (row.status === "blocked") return { ok: false, code: "blocked" };
    if (row.status === "suspended") return { ok: false, code: "suspended" };
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM autopilot_keys WHERE expires_at <= ?", input.now);
    const live = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM autopilot_keys").toArray()[0]?.n ?? 0;
    if (live >= MAX_AUTOPILOT_KEYS) return { ok: false, code: "autopilot_key_limit" };
    const id = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const secret = randomToken();
    const expiresAt = input.now + AUTOPILOT_KEY_TTL_MS;
    sql.exec(
      "INSERT INTO autopilot_keys (id, key_hash, parent, sid, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      await sha256Hex(secret),
      input.parent ?? null,
      input.parent === undefined ? (input.sid ?? null) : null,
      input.now,
      expiresAt,
    );
    return { ok: true, id, key: formatAutopilotKey(row.github_id, id, secret), expiresAt };
  }

  /**
   * Pushes a live Autopilot key's expiry out again; undefined when it is unknown, expired, or (with
   * `parent`) was minted by another dl key. A refresh never revives an expired key.
   */
  async refreshAutopilotKey(id: string, now: number, parent?: string): Promise<number | undefined> {
    const sql = this.ctx.storage.sql;
    const found = sql.exec<{ expires_at: number; parent: string | null }>("SELECT expires_at, parent FROM autopilot_keys WHERE id = ?", id).toArray()[0];
    if (!found || found.expires_at <= now) return undefined;
    if (parent !== undefined && found.parent !== parent) return undefined;
    const expiresAt = now + AUTOPILOT_KEY_TTL_MS;
    sql.exec("UPDATE autopilot_keys SET expires_at = ? WHERE id = ?", expiresAt, id);
    return expiresAt;
  }

  /** Deletes one Autopilot key (with `parent`, only one that dl key minted); false when there was none. */
  async revokeAutopilotKey(id: string, parent?: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const found = sql.exec<{ parent: string | null }>("SELECT parent FROM autopilot_keys WHERE id = ?", id).toArray()[0];
    if (!found || (parent !== undefined && found.parent !== parent)) return false;
    sql.exec("DELETE FROM autopilot_keys WHERE id = ?", id);
    return true;
  }

  /**
   * The account behind a live Autopilot key; undefined when the key is unknown, wrong, expired,
   * its dl key was revoked, or its sign-in session was signed out.
   */
  async verifyAutopilotKey(id: string, secret: string, now: number): Promise<{ githubId: number; login: string; parent?: string; sid?: string } | undefined> {
    const row = this.#row();
    const sql = this.ctx.storage.sql;
    const key = sql.exec<{ key_hash: string; parent: string | null; sid: string | null; expires_at: number }>("SELECT key_hash, parent, sid, expires_at FROM autopilot_keys WHERE id = ?", id).toArray()[0];
    if (!row || !key || key.expires_at <= now || !timingSafeEqual(await sha256Hex(secret), key.key_hash)) return undefined;
    if (key.parent !== null && sql.exec("SELECT 1 FROM server_keys WHERE id = ?", key.parent).toArray().length === 0) return undefined;
    if (key.sid !== null && sql.exec("SELECT 1 FROM revoked_sessions WHERE sid = ?", key.sid).toArray().length > 0) return undefined;
    return { githubId: row.github_id, login: row.login, ...(key.parent !== null ? { parent: key.parent } : {}), ...(key.sid !== null ? { sid: key.sid } : {}) };
  }

  /** Mints a harness key for one dl session (see HARNESS_KEY). The secret is returned here once. */
  async createHarnessKey(input: { harness: Harness; sid: string | undefined; now: number }): Promise<CreateHarnessKeyResult> {
    const row = this.#row();
    if (!row) return { ok: false, code: "not_invited" };
    if (row.status === "blocked") return { ok: false, code: "blocked" };
    if (row.status === "suspended") return { ok: false, code: "suspended" };
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM harness_keys WHERE expires_at <= ?", input.now);
    const live = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM harness_keys").toArray()[0]?.n ?? 0;
    if (live >= MAX_HARNESS_KEYS) return { ok: false, code: "harness_key_limit" };
    const id = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const secret = randomToken();
    const expiresAt = input.now + HARNESS_KEY_TTL_MS;
    sql.exec("INSERT INTO harness_keys (id, harness, key_hash, sid, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", id, input.harness, await sha256Hex(secret), input.sid ?? null, input.now, expiresAt);
    return { ok: true, id, key: `dlh_${row.github_id}_${id}_${secret}`, expiresAt };
  }

  /** Pushes a live harness key's expiry out again; undefined when it is unknown or expired. */
  async refreshHarnessKey(id: string, now: number): Promise<number | undefined> {
    const sql = this.ctx.storage.sql;
    const found = sql.exec<{ expires_at: number }>("SELECT expires_at FROM harness_keys WHERE id = ?", id).toArray()[0];
    if (!found || found.expires_at <= now) return undefined;
    const expiresAt = now + HARNESS_KEY_TTL_MS;
    sql.exec("UPDATE harness_keys SET expires_at = ? WHERE id = ?", expiresAt, id);
    return expiresAt;
  }

  /** Deletes one harness key; false when there was none. */
  async revokeHarnessKey(id: string): Promise<boolean> {
    const found = this.ctx.storage.sql.exec("SELECT 1 FROM harness_keys WHERE id = ?", id).toArray().length > 0;
    if (found) this.ctx.storage.sql.exec("DELETE FROM harness_keys WHERE id = ?", id);
    return found;
  }

  /**
   * The account behind a live harness key, its harness and the sign-in session it was minted
   * from; undefined when the key is unknown, wrong, expired, or its sign-in session was revoked.
   */
  async verifyHarnessKey(id: string, secret: string, now: number): Promise<{ githubId: number; login: string; harness: Harness; sid?: string } | undefined> {
    const row = this.#row();
    const key = this.ctx.storage.sql
      .exec<{ key_hash: string; harness: string; sid: string | null; expires_at: number }>("SELECT key_hash, harness, sid, expires_at FROM harness_keys WHERE id = ?", id)
      .toArray()[0];
    if (!row || !key || key.expires_at <= now || !timingSafeEqual(await sha256Hex(secret), key.key_hash)) return undefined;
    if (!(HARNESSES as readonly string[]).includes(key.harness)) return undefined;
    if (key.sid !== null && this.ctx.storage.sql.exec("SELECT 1 FROM revoked_sessions WHERE sid = ?", key.sid).toArray().length > 0) return undefined;
    return { githubId: row.github_id, login: row.login, harness: key.harness as Harness, ...(key.sid !== null ? { sid: key.sid } : {}) };
  }

  /**
   * The account behind a key and the key's kind, or undefined when the key is unknown or revoked.
   * `tool`: the tool the request came from (tool-keys.ts toolName), kept on a tool key as its last tool.
   */
  async verifyKey(id: string, secret: string, now: number, tool?: string, options?: { netHash?: string }): Promise<{ githubId: number; login: string; kind: KeyKind; paid: boolean; networkChanged?: boolean } | undefined> {
    const row = this.#row();
    const key = this.ctx.storage.sql
      .exec<{ key_hash: string; kind: string; last_used_at: number | null; last_tool: string | null }>("SELECT key_hash, kind, last_used_at, last_tool FROM server_keys WHERE id = ?", id)
      .toArray()[0];
    if (!row || !key || !timingSafeEqual(await sha256Hex(secret), key.key_hash)) return undefined;
    const kind = keyKind(key.kind);
    // ENG-970: a management key only authenticates on /mcp (verifyManagementKey), never as a
    // serving key, whatever prefix a caller sends it under.
    if (kind === "management") return undefined;
    const lastTool = kind === "tool" && tool !== undefined ? tool.slice(0, 32) : key.last_tool;
    if (key.last_used_at === null || now - key.last_used_at >= KEY_TOUCH_MS) {
      this.ctx.storage.sql.exec("UPDATE server_keys SET last_used_at = ?, last_tool = ? WHERE id = ?", now, lastTool, id);
    } else if (lastTool !== key.last_tool) {
      this.ctx.storage.sql.exec("UPDATE server_keys SET last_tool = ? WHERE id = ?", lastTool, id);
    }
    // ENG-883: record the keyed network hash; a change from the key's last network returns true
    // (the first use only records it). Atomic inside one transaction, so concurrent requests see one change.
    let networkChanged = false;
    if (options?.netHash) {
      this.ctx.storage.transactionSync(() => {
        networkChanged = recordKeyNetwork(this.ctx.storage.sql, id, options.netHash!, now);
      });
    }
    // `paid`: a dl.new plan is on (its keys skip the free tier's tool key switch).
    // An open no-card trial's keys too (trials.ts), and the Free plan's: dl.new accounts without a paid plan.
    // ENG-872: a paid account in its Free lapse too (it is on Free while Stripe retries: its keys
    // must not meet the free tier's switch either).
    // An internal service account's keys too (internal-accounts.ts): they skip the switch like a paying account's.
    return {
      githubId: row.github_id,
      login: row.login,
      kind,
      paid: (this.#billing().tier !== null && this.#plan(now) === "pro") || this.#noCardTrialOpen(now) || this.#onFreePlan() || this.#lapsedToFree(now) || readMeta(this.ctx.storage.sql, INTERNAL_META) !== undefined,
      ...(networkChanged ? { networkChanged: true } : {}),
    };
  }

  /**
   * ENG-970: the account behind a management key (`dl_mk_`), or undefined when the key is
   * unknown, revoked, or not a management key. Updates last_used_at at most once a minute.
   */
  async verifyManagementKey(id: string, secret: string, now: number): Promise<{ githubId: number; login: string; status: AccountStatus } | undefined> {
    const row = this.#row();
    const key = this.ctx.storage.sql
      .exec<{ key_hash: string; kind: string; last_used_at: number | null }>("SELECT key_hash, kind, last_used_at FROM server_keys WHERE id = ?", id)
      .toArray()[0];
    if (!row || !key || keyKind(key.kind) !== "management" || !timingSafeEqual(await sha256Hex(secret), key.key_hash)) return undefined;
    if (key.last_used_at === null || now - key.last_used_at >= KEY_TOUCH_MS) {
      this.ctx.storage.sql.exec("UPDATE server_keys SET last_used_at = ? WHERE id = ?", now, id);
    }
    return { githubId: row.github_id, login: row.login, status: row.status };
  }

  /**
   * Settles reservations that outlived any request, and logs them as abandoned. That happens
   * when the caller hangs up before the upstream answers: Workers stops the handler there, so
   * it never settles. Nothing reached the person, so they are charged nothing; the upstream
   * most likely read the prompt, so the provider's credit is recorded a realistic estimate of it.
   * The record names the provider that was serving it.
   */
  async alarm(): Promise<void> {
    await this.sweep(Date.now());
  }

  /**
   * ENG-1164: the serving Worker's progress report for an in-flight reservation, so the alarm
   * sweep can record elapsed time, the stage at disconnect and the attempt timings on the
   * abandoned row it writes. A report for a reservation already settled or swept is ignored;
   * invalid values are ignored, never thrown.
   */
  async noteProgress(input: { reservationId: string; at: number; stage?: string; attemptIndex?: number; attemptStartMs?: number; headersMs?: number; firstContentMs?: number; lastContentMs?: number; attemptEndMs?: number }): Promise<void> {
    const sql = this.ctx.storage.sql;
    const existing = sql.exec<{ id: string }>("SELECT id FROM reservations WHERE id = ?", input.reservationId).toArray()[0];
    if (!existing) return;
    const stage = typeof input.stage === "string" && (DISCONNECT_STAGES as readonly string[]).includes(input.stage) ? input.stage : null;
    const at = progressInt(input.at);
    const attemptIndex = progressInt(input.attemptIndex);
    const attemptStartMs = progressInt(input.attemptStartMs);
    const headersMs = progressInt(input.headersMs);
    const firstContentMs = progressInt(input.firstContentMs);
    const lastContentMs = progressInt(input.lastContentMs);
    const attemptEndMs = progressInt(input.attemptEndMs);
    sql.exec(
      `UPDATE reservations
          SET stage = COALESCE(?, stage),
              last_seen_at = CASE WHEN ? IS NOT NULL AND (last_seen_at IS NULL OR last_seen_at < ?) THEN ? ELSE last_seen_at END,
              attempt_index = COALESCE(?, attempt_index),
              attempt_start_ms = COALESCE(?, attempt_start_ms),
              headers_ms = COALESCE(?, headers_ms),
              first_content_ms = COALESCE(?, first_content_ms),
              last_content_ms = COALESCE(?, last_content_ms),
              attempt_end_ms = COALESCE(?, attempt_end_ms)
        WHERE id = ?`,
      stage,
      at,
      at,
      at,
      attemptIndex,
      attemptStartMs,
      headersMs,
      firstContentMs,
      lastContentMs,
      attemptEndMs,
      input.reservationId,
    );
  }

  async sweep(now: number): Promise<number> {
    const row = this.#current(now);
    const stale = this.ctx.storage.sql
      .exec<{ id: string; amount: number; created_at: number; source: Source; paid: number; pool: Pool; provider: Upstream | null; model: string | null; prompt_estimate: number | null; uncapped: number | null; stop_loss_id: string | null; shadow_cap_counted: number | null; key_id: string | null; lapse_start: number | null; stage: string | null; last_seen_at: number | null; attempt_index: number | null; attempt_start_ms: number | null; headers_ms: number | null; first_content_ms: number | null; last_content_ms: number | null; attempt_end_ms: number | null }>(
        "SELECT id, amount, created_at, source, paid, pool, provider, model, prompt_estimate, uncapped, stop_loss_id, shadow_cap_counted, key_id, lapse_start, stage, last_seen_at, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms FROM reservations WHERE expires_at <= ?",
        now,
      )
      .toArray();
    for (const reservation of stale) {
      const model = modelById(reservation.model ?? DEFAULT_MODEL);
      // Nothing reached the person, so nothing is charged to them. The upstream most likely read
      // the prompt, so the provider's credit is recorded a realistic prompt at its prices (Open
      // Relay doesn't bill a request it didn't finish).
      const prompt = row ? this.#estimate(row, reservation.prompt_estimate ?? 0, 0).prompt : undefined;
      // Reservations made before the provider was kept were all served on Luminal or OpenAI
      // (OpenRouter served nothing by then): never record them as OpenRouter cash.
      const provider: Upstream = reservation.provider ?? (model?.provider === "openai" ? "openai" : "luminal");
      const creditUsd = provider !== "openrouter" && provider !== "openrelay" && model && prompt ? costAtPrices(prompt, creditPrices(model)) : 0;
      this.ctx.storage.transactionSync(() => {
        if (row) this.#charge(row.github_id, reservation.id, reservation.source, reservation.pool, 0, 0, now, reservation.model);
        else this.ctx.storage.sql.exec("DELETE FROM reservations WHERE id = ?", reservation.id);
        // The plan's week's real DeepSeek tokens (ENG-317), like settle: an abandoned weekly request
        // still read the prompt, so its real tokens and plan-mix cost are recorded. A top-up is not
        // the plan's week, and neither is a request admitted under the Free lapse (ENG-872).
        if (reservation.source === "weekly" && reservation.model === DEEPSEEK_MODEL && reservation.lapse_start === null) {
          const real = Math.max(0, reservation.prompt_estimate ?? 0);
          const usd = model ? (usdPerMillionReal(creditPrices(model)) * real) / 1_000_000 : 0;
          if (real > 0 || usd > 0) addPlanCost(this.ctx.storage.sql, now, real, usd);
        }
      });
      if (row && this.env.DIRECTORY) {
        // ENG-514: an abandoned reservation is still a provider attempt: the prompt it read is
        // costed at the serving upstream's list prices, with the plan-mix shadow beside it.
        const planTier = this.#planTierName(now);
        const prices = model ? attemptListPrices(model, provider) : undefined;
        const realTokens = prompt ? prompt.promptTokens + prompt.completionTokens : 0;
        const actualUsd = prompt && prices ? costAtPrices(prompt, prices) : 0;
        // ENG-514 slice 2: the same cap split as settle — spend past the normal weekly cap.
        const capCounted = reservation.shadow_cap_counted ?? 0;
        const ledgerCounted = prompt?.promptTokens ?? 0;
        const beforeCounted = countedThisWeek(this.ctx.storage.sql, DEEPSEEK_MODEL, now);
        // No stored cap (an uncapped attempt without one): nothing is covered, so the whole attempt counts.
const underCounted = capCounted > 0 ? Math.max(0, Math.min(beforeCounted + ledgerCounted, capCounted) - Math.min(beforeCounted, capCounted)) : 0;
        const incrementalUsd = reservation.uncapped === 1 && ledgerCounted > 0 ? Math.max(0, (actualUsd * (ledgerCounted - underCounted)) / ledgerCounted) : 0;
        const shadowUsd = Math.max(0, actualUsd - incrementalUsd);
        const providerAttempt: ProviderAttempt = {
          at: reservation.created_at,
          githubId: row.github_id,
          isAdmin: row.is_admin === 1,
          // ENG-1199: the same tier as requests.plan_tier below.
          plan: planTier === "none" ? "free" : planTier,
          model: model?.id ?? DEFAULT_MODEL,
          provider,
          promptTokens: prompt?.promptTokens ?? 0,
          cachedTokens: prompt?.cachedTokens ?? 0,
          completionTokens: prompt?.completionTokens ?? 0,
          rateVersion: RATE_VERSION,
          actualUsd,
          reportedUsd: null,
          shadowUsd,
          incrementalUsd,
          status: "abandoned",
          estimated: 1,
          uncapped: reservation.uncapped === 1 ? 1 : 0,
          internal: readMeta(this.ctx.storage.sql, INTERNAL_META) !== undefined ? 1 : 0,
          weekStart: weekStart(reservation.created_at),
        };
        await countedDirectory(this.env.DIRECTORY.getByName("directory"), () => "account-object", () => reservation.created_at, []).recordRequest({
          githubId: row.github_id,
          isAdmin: row.is_admin === 1,
          at: reservation.created_at,
          model: model?.id ?? DEFAULT_MODEL,
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          chargedTokens: 0,
          costUsd: 0,
          status: "abandoned",
          latencyMs: null,
          upstream: provider,
          creditUsd,
          ...(reservation.stage !== null ? { disconnectStage: reservation.stage } : {}),
          ...(reservation.last_seen_at !== null ? { disconnectElapsedMs: Math.max(0, reservation.last_seen_at - reservation.created_at) } : {}),
          ...(reservation.attempt_index !== null ? { attemptIndex: reservation.attempt_index } : {}),
          ...(reservation.attempt_start_ms !== null ? { attemptStartMs: reservation.attempt_start_ms } : {}),
          ...(reservation.headers_ms !== null ? { headersMs: reservation.headers_ms } : {}),
          ...(reservation.first_content_ms !== null ? { firstContentMs: reservation.first_content_ms } : {}),
          ...(reservation.last_content_ms !== null ? { lastContentMs: reservation.last_content_ms } : {}),
          ...(reservation.attempt_end_ms !== null ? { attemptEndMs: reservation.attempt_end_ms } : {}),
          ...(reservation.key_id !== null ? { keyId: reservation.key_id } : {}),
          ...(reservation.paid === 1 ? { paid: true } : {}),
          // ENG-1195: an abandoned reservation is still a request row: the account's plan tier
          // now, like settle() (a Free plan's aborted stream was landing in the paid bucket).
          planTier,
          family: familyOfPool(reservation.pool),
          providerAttempt,
        });
        // ENG-514 slice 2: an abandoned uncapped attempt still settles the global stop-loss once.
        if (reservation.stop_loss_id !== null && reservation.uncapped === 1 && this.env.STOPLOSS) {
          await this.env.STOPLOSS.getByName("deepseek-test")
            .settle({ id: reservation.stop_loss_id, incrementalUsd: providerAttempt.incrementalUsd, weekStart: weekStart(reservation.created_at), now })
            .catch((error: unknown) => console.error("stop-loss settle failed", error instanceof Error ? error.name : "error"));
        }
      }
    }
    const next = this.ctx.storage.sql.exec<{ next: number | null }>("SELECT MIN(expires_at) AS next FROM reservations").toArray()[0]?.next;
    if (next === null || next === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
    return stale.length;
  }

  /**
   * Reservations in flight from one source and their estimated cost: weekly ones count toward
   * their family's weekly dollar budget (`family`), "credit" ones toward the dollar top-up balance.
   */
  #inFlight(source: Source, family?: Family): { count: number; usd: number } {
    const sql = this.ctx.storage.sql;
    const row = (
      family === undefined
        ? sql.exec<{ n: number; usd: number | null }>("SELECT COUNT(*) AS n, SUM(cost_estimate) AS usd FROM reservations WHERE source = ?", source)
        : sql.exec<{ n: number; usd: number | null }>(
            "SELECT COUNT(*) AS n, SUM(cost_estimate) AS usd FROM reservations WHERE source = ? AND (pool = 'deepseek') = ?",
            source,
            family === "deepseek" ? 1 : 0,
          )
    ).toArray()[0];
    return { count: row?.n ?? 0, usd: row?.usd ?? 0 };
  }

  /** Unexpired dollar top-up usage not yet spent (in-flight estimates not taken off). */
  #creditLeft(now: number): number {
    return this.ctx.storage.sql.exec<{ left: number | null }>("SELECT SUM(usd - used_usd) AS left FROM topups WHERE usd IS NOT NULL AND expires_at > ?", now).toArray()[0]?.left ?? 0;
  }

  #row(): AccountRow | undefined {
    return this.ctx.storage.sql.exec<AccountRow>("SELECT * FROM account LIMIT 1").toArray()[0];
  }

  /** The account with the week rolled forward to `now`. */
  #current(now: number): AccountRow | undefined {
    const row = this.#row();
    if (!row) return undefined;
    const start = weekStart(now);
    if (row.week_start < start) {
      this.ctx.storage.sql.exec("UPDATE account SET week_start = ?, used = 0, cost_used = 0, cost_used_deepseek = 0 WHERE github_id = ?", start, row.github_id);
      this.ctx.storage.sql.exec("DELETE FROM pool_usage WHERE week_start < ?", start);
      this.ctx.storage.sql.exec("DELETE FROM family_tokens WHERE week_start < ?", start);
      return { ...row, week_start: start, used: 0, cost_used: 0, cost_used_deepseek: 0 };
    }
    return row;
  }

  #allowance(row: AccountRow | undefined, now: number, limits: Limits, pool: Pool = "luna"): Allowance {
    const sql = this.ctx.storage.sql;
    const reservedBy = (source: Source) => sql.exec<{ total: number | null }>("SELECT SUM(amount) AS total FROM reservations WHERE source = ?", source).toArray()[0]?.total ?? 0;
    const plan = row ? this.#plan(now) : "free";
    const billing = this.#billing();
    // ENG-651: what top-ups may still serve after a plan has ended: its pack, never its admin grants.
    const grantFilter = billing.tier !== null && plan !== "pro" ? " AND (id NOT LIKE 'grant:%' OR id LIKE 'grant:auto-cap-%')" : "";
    const topups = sql.exec<{ left: number | null }>(`SELECT SUM(tokens - used) AS left FROM topups WHERE expires_at > ?${grantFilter}`, now).toArray()[0]?.left ?? 0;
    const topupTokensLeft = Math.max(0, topups - reservedBy("topup"));
    const topupTokensExpiresAt =
      sql.exec<{ at: number | null }>(`SELECT MIN(expires_at) AS at FROM topups WHERE tokens > 0 AND expires_at > ? AND used < tokens${grantFilter}`, now).toArray()[0]?.at ?? null;
    const topupUsdLeft = Math.max(0, Math.round((this.#creditLeft(now) - this.#inFlight("credit").usd) * 1e6) / 1e6);
    const topupUsdExpiresAt =
      sql.exec<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM topups WHERE usd IS NOT NULL AND expires_at > ? AND used_usd < usd", now).toArray()[0]?.at ?? null;
    const pro = plan === "pro";
    // Pro replaces the free allowance (no referral bonus: that is free tokens); grants apply to free.
    const bonus = pro ? 0 : Math.max(0, limits.bonusTokens ?? 0);
    // Pro is exempt: a subscriber gets the whole Pro allowance in other coding agents too.
    const share = pro || limits.harnessShare === undefined ? 1 : Math.min(1, Math.max(0, limits.harnessShare));
    const unscaled = this.#pools(row, now, limits, plan, bonus);
    // An internal service account (limits.unmetered): every pool and budget unlimited, usage still counted.
    const pools = limits.unmetered ? unlimitedPools(unscaled) : scalePools(unscaled, share);
    const mine = pools[pool];
    const family = familyOfPool(pool);
    const scaled = scaleBudgets(this.#budgets(row, now, limits, pro, bonus, unscaled.luna.tokensPerWeek), share);
    const budgets = limits.unmetered ? unlimitedBudgets(scaled) : scaled;
    const { usdPerWeek, spentUsd: spent } = budgets[family];
    // A zero budget means the family is off, not spent: it must not zero the account's remaining
    // (GPT-6's per-person cap is 0 while free accounts still have DeepSeek room). reserve() still
    // refuses that family's own requests.
    const spendLeft = usdPerWeek === null || usdPerWeek <= 0 || spent < usdPerWeek;
    const trial = limits.unmetered ? null : scaleTrial(this.#trial(row, limits), share);
    // On the free plan the trial is a limit like the week's: `remaining` is the smaller of the two.
    const own = row && spendLeft ? mine.remaining : 0;
    const remaining = trial && plan === "free" && own !== 0 ? Math.min(own ?? Number.MAX_SAFE_INTEGER, trial.remaining) : own;
    return {
      exists: row !== undefined,
      plan,
      topupTokensLeft,
      topupTokensExpiresAt,
      topupUsdLeft,
      topupUsdExpiresAt,
      proPeriodEnd: billing.periodEnd,
      proCancelAtPeriodEnd: billing.cancelAtPeriodEnd,
      status: row?.status ?? null,
      isAdmin: row?.is_admin === 1,
      tokensPerWeek: mine.tokensPerWeek,
      usedThisWeek: mine.usedThisWeek,
      reserved: mine.reserved,
      remaining,
      family,
      usdPerWeek,
      spentUsdThisWeek: spent,
      resetsAt: weekEnd(now),
      pools,
      budgets,
      trial,
    };
  }

  /** The trial's state for an account on trial; null for everyone else (grandfathered, admins, the trial off). */
  #trial(row: AccountRow | undefined, limits: Limits): TrialState | null {
    if (!row || limits.trialTokens === undefined || row.is_admin === 1) return null;
    const tokens = Math.max(0, limits.trialTokens);
    const used = row.trial_used ?? 0;
    const reserved =
      this.ctx.storage.sql.exec<{ total: number | null }>("SELECT SUM(amount) AS total FROM reservations WHERE source = 'weekly' AND paid = 0").toArray()[0]?.total ?? 0;
    return { tokens, used, reserved, remaining: Math.max(0, tokens - used - reserved), ended: tokens - used < MIN_OUTPUT_TOKENS };
  }

  /**
   * Both weekly dollar budgets. GPT-6's is the level's cap (the same on Pro), replaced by a personal cap
   * when an admin set one, and grown by the referral bonus in the same proportion as the Luna
   * pool. DeepSeek's is its own level's (or Pro's larger) budget; a personal cap gives it the larger of
   * the personal cap and that budget, so a grant never leaves DeepSeek below the level.
   */
  #budgets(row: AccountRow | undefined, now: number, limits: Limits, pro: boolean, bonus: number, lunaTokens: number | null): Record<Family, FamilyBudget> {
    const personal = pro ? null : (row?.weekly_usd ?? null);
    // GPT-6 on Pro is exactly what the free plan gets (a personal cap included): Pro buys more
    // open models, never GPT-6.
    const gptBase = (row?.weekly_usd ?? null) ?? limits.weeklyUsd ?? null;
    const gpt6 = gptBase !== null && bonus > 0 && lunaTokens !== null && lunaTokens > bonus ? Math.round(gptBase * (lunaTokens / (lunaTokens - bonus)) * 1e6) / 1e6 : gptBase;
    const levelDeepseek = pro
      ? limits.proDeepseekUsdPerWeek === undefined
        ? limits.deepseekWeeklyUsd === undefined
          ? (limits.weeklyUsd ?? null)
          : limits.deepseekWeeklyUsd
        : limits.proDeepseekUsdPerWeek
      : limits.deepseekWeeklyUsd === undefined
        ? (limits.weeklyUsd ?? null)
        : limits.deepseekWeeklyUsd;
    const deepseek = levelDeepseek === null ? null : personal === null ? levelDeepseek : Math.max(personal, levelDeepseek);
    const total = row?.cost_used ?? 0;
    const deepseekSpent = row?.cost_used_deepseek ?? 0;
    const round = (usd: number) => Math.round(usd * 1e6) / 1e6;
    const tokens = new Map(
      this.ctx.storage.sql.exec<{ family: string; tokens: number }>("SELECT family, tokens FROM family_tokens WHERE week_start = ?", weekStart(now)).toArray().map((r) => [r.family, r.tokens]),
    );
    const out = {} as Record<Family, FamilyBudget>;
    for (const family of FAMILIES) {
      const tokensThisWeek = row ? (tokens.get(family) ?? 0) : 0;
      out[family] =
        family === "gpt6"
          ? { usdPerWeek: gpt6, spentUsd: round(Math.max(0, total - deepseekSpent)), tokensThisWeek }
          : { usdPerWeek: deepseek, spentUsd: round(deepseekSpent), tokensThisWeek };
    }
    return out;
  }

  /**
   * Every pool's allowance this week. The Luna pool is the one the weekly grant and the
   * referral bonus apply to (it is the free tier's default model); Sol and Astra keep their
   * own fixed grants. Pro's weekly tokens replace the Luna grant, as before. DeepSeek has no
   * token cap (null) on Full: its dollar budget is its limit. Basic and Starter get their level's
   * weekly tokens on DeepSeek as well (0 for a batch-flagged Starter account).
   */
  #pools(row: AccountRow | undefined, now: number, limits: Limits, plan: Plan, bonus: number): Record<Pool, PoolAllowance> {
    const sql = this.ctx.storage.sql;
    const start = weekStart(now);
    const out = {} as Record<Pool, PoolAllowance>;
    for (const pool of POOLS) {
      const used = sql.exec<{ used: number }>("SELECT used FROM pool_usage WHERE week_start = ? AND pool = ?", start, pool).toArray()[0]?.used ?? 0;
      const reserved = sql.exec<{ total: number | null }>("SELECT SUM(amount) AS total FROM reservations WHERE pool = ? AND source = 'weekly'", pool).toArray()[0]?.total ?? 0;
      // A basic or Starter account gets every model on its level's smaller allowance: each pool
      // at the level's tokens, Sol and Astra no more than their own grants. Pro replaces the
      // level, as it replaces the free allowance.
      const limited = (limits.level === "starter" || limits.level === "basic") && plan !== "pro";
      const levelTokens = Math.max(0, limits.levelTokens ?? 0);
      const fixed = POOL_TOKENS[pool];
      if (fixed === null) {
        // Full: no token cap (the dollar budget is the limit). Basic and Starter: their level's
        // weekly tokens, so the three levels get 3 different allowances on DeepSeek too.
        const tokensPerWeek = limited ? levelTokens : null;
        out[pool] = { tokensPerWeek, usedThisWeek: used, reserved, remaining: tokensPerWeek === null ? null : Math.max(0, tokensPerWeek - used - reserved) };
        continue;
      }
      const base =
        pool === "luna"
          ? plan === "pro"
            ? (limits.proTokensPerWeek ?? limits.weeklyTokens)
            : limited
              ? levelTokens
              : (row?.weekly_tokens ?? limits.weeklyTokens)
          : limited
            ? Math.min(fixed, levelTokens)
            : fixed;
      // The referral bonus is for Full only, as it was before the smaller levels had every model.
      const tokensPerWeek = pool === "luna" && !limited ? base + bonus : base;
      out[pool] = { tokensPerWeek, usedThisWeek: used, reserved, remaining: Math.max(0, tokensPerWeek - used - reserved) };
    }
    return out;
  }
}

/** `harnessShare` (see Limits): each token pool's weekly tokens scaled, what is used counted in full. */
function scalePools(pools: Record<Pool, PoolAllowance>, share: number): Record<Pool, PoolAllowance> {
  if (share === 1) return pools;
  const out = {} as Record<Pool, PoolAllowance>;
  for (const pool of POOLS) {
    const p = pools[pool];
    const tokensPerWeek = p.tokensPerWeek === null ? null : Math.floor(p.tokensPerWeek * share);
    out[pool] = { ...p, tokensPerWeek, remaining: tokensPerWeek === null ? null : Math.max(0, tokensPerWeek - p.usedThisWeek - p.reserved) };
  }
  return out;
}

/** `unmetered` (see Limits): every token pool without a weekly cap, what is used and reserved kept. */
function unlimitedPools(pools: Record<Pool, PoolAllowance>): Record<Pool, PoolAllowance> {
  const out = {} as Record<Pool, PoolAllowance>;
  for (const pool of POOLS) out[pool] = { ...pools[pool], tokensPerWeek: null, remaining: null };
  return out;
}

/** `unmetered`: both weekly dollar budgets without a cap (null), what is spent kept. */
function unlimitedBudgets(budgets: Record<Family, FamilyBudget>): Record<Family, FamilyBudget> {
  const out = {} as Record<Family, FamilyBudget>;
  for (const family of FAMILIES) out[family] = { ...budgets[family], usdPerWeek: null };
  return out;
}

/** `harnessShare`: both weekly dollar budgets scaled; null (no cap) stays null. */
function scaleBudgets(budgets: Record<Family, FamilyBudget>, share: number): Record<Family, FamilyBudget> {
  if (share === 1) return budgets;
  const out = {} as Record<Family, FamilyBudget>;
  for (const family of FAMILIES) {
    const b = budgets[family];
    out[family] = { ...b, usdPerWeek: b.usdPerWeek === null ? null : Math.round(b.usdPerWeek * share * 1e6) / 1e6 };
  }
  return out;
}

/** `harnessShare`: the trial's tokens scaled, what it has used counted in full. */
function scaleTrial(trial: TrialState | null, share: number): TrialState | null {
  if (!trial || share === 1) return trial;
  const tokens = Math.floor(trial.tokens * share);
  return { ...trial, tokens, remaining: Math.max(0, tokens - trial.used - trial.reserved), ended: tokens - trial.used < MIN_OUTPUT_TOKENS };
}
