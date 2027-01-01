import { ALLOCATOR_MODES } from "./allocator.js";
import { ACCESS_REQUEST_ALERT_MODES, COST_GUARD_MODES, COUPON_ID, GPT6_CLIENTS, GUARD_MODES, isAllowlistEntry, isCustomApiHost, MAX_FIRST_BYTE_TIMEOUT_SECONDS, isKeepDays, legacyKeepDays, MAX_HOST_COOLDOWN_MINUTES, MODERATION_MODES, RAW_LOG_MAX_KEEP_DAYS, RAW_LOG_MIN_KEEP_DAYS, PRO_MULTIPLIER_MAX, PRO_MULTIPLIER_MIN, UPSTREAMS, parseInstant, type FreeConfig } from "./config.js";
import { isEmailBlocklistEntry } from "./email-guard.js";
import { cleanDomainList, isCheckoutBlockedDomain } from "./checkout-guards.js";
import { BROADCAST_EMAIL_PROVIDERS } from "./email-budget.js";
import { MAX_TRIAL_DAYS } from "./trials.js";
import { FREE_PLAN_MODES } from "./free-plan.js";
import { isFirstChoicePercent, isProviderId, isRegistryModelList, PROVIDER_PLANS, PROVIDER_STATUSES } from "./providers.js";
import { isProviderSlugList, isQuantizationList } from "./routing.js";
import { isTopupPack } from "./topup-pack.js";
import { STANDARD_PLANS, type StandardPlan } from "./plans.js";
import { isInternalDeviceEntry, isIpRule } from "./try-key.js";
import { canonicalModelId } from "./models.js";

/**
 * Settings the owner can change while the service runs, without a release. Each one starts
 * from its `env` value; an admin override stored in the Directory object wins until it is
 * cleared again. Overrides are kept as JSON in the Directory's `settings` table under
 * `override:<name>`, and every change is logged with who made it and when.
 *
 *   GET  /admin/config   effective values, the env values, the overrides and the change log
 *   POST /admin/config   {name: value, ...}; `null` clears an override (back to env).
 *                        USD caps also take "none" (no cap at all).
 */

export const RUNTIME_SETTINGS = {
  /** Tokens per person per week. */
  weeklyTokens: { kind: "tokens", env: "WEEKLY_TOKENS" },
  /**
   * The new-user trial's cutoff: accounts admitted at or after it get a one-time trial
   * (`trialTokens`) instead of the weekly free allowance. An ISO time or Unix ms; "none" turns the
   * trial off. Unset: no trial for anyone.
   */
  trialCutoff: { kind: "instant", env: "TRIAL_CUTOFF" },
  /** The one-time trial's tokens (prompt with cached, plus completion), every free model together. */
  trialTokens: { kind: "tokens", env: "TRIAL_TOKENS" },
  /** A Full person's weekly GPT-6 budget, USD (real reported cost, every GPT-6 model). */
  perPersonWeeklyUsdCap: { kind: "usd", env: "PER_PERSON_WEEKLY_USD_CAP" },
  /** A Full person's weekly DeepSeek budget, USD (DeepSeek has no token cap). */
  deepseekWeeklyUsdCap: { kind: "usd", env: "DEEPSEEK_WEEKLY_USD_CAP" },
  /** The personal weekly USD cap an admin's grant gives (never lowers a higher one); 0 or "none": a grant sets only the level. */
  grantWeeklyUsdCap: { kind: "usd", env: "GRANT_WEEKLY_USD_CAP" },
  /** USD across everyone but admins, per week. */
  globalWeeklyUsdCap: { kind: "usd", env: "GLOBAL_WEEKLY_USD_CAP" },
  /** USD across everyone but admins, in total. */
  globalTotalUsdCap: { kind: "usd", env: "GLOBAL_TOTAL_USD_CAP" },
  /** Active non-admin people at most, while admission is invite-only. */
  maxActiveUsers: { kind: "count", env: "MAX_ACTIVE_USERS" },
  /** Accounts old enough get in without an invite. */
  openAdmission: { kind: "flag", env: "OPEN_ADMISSION" },
  /** ENG-281: paid plans' models share one weekly budget at fixed rates (off: per-model allowances only). */
  planBudgetOn: { kind: "flag", env: "PLAN_BUDGET_ON" },
  /** Lite's weekly budget in real tokens, DeepSeek only (default 25M, ENG-454). */
  "planBudget.lite": { kind: "tokens", env: "PLAN_BUDGET_LITE" },
  /** Starter's shared weekly budget in real tokens, DeepSeek/Hy4/GLM together (default 66.7M). */
  "planBudget.starter": { kind: "tokens", env: "PLAN_BUDGET_STARTER" },
  /** Plus's shared weekly budget in real tokens, DeepSeek/Hy4/GLM together (default 300M). */
  "planBudget.plus": { kind: "tokens", env: "PLAN_BUDGET_PLUS" },
  /** Max's shared weekly budget in real tokens, DeepSeek/Hy4/GLM together (default 1B). */
  "planBudget.max": { kind: "tokens", env: "PLAN_BUDGET_MAX" },
  /** ENG-317/ENG-454: Lite's weekly DeepSeek cap in REAL tokens (default 25M); 0 for no cap. */
  "planCost.lite": { kind: "tokens", env: "PLAN_COST_LITE" },
  /** ENG-317: Starter's weekly DeepSeek cap in REAL tokens (default 120M); 0 for no cap. */
  "planCost.starter": { kind: "tokens", env: "PLAN_COST_STARTER" },
  /** ENG-317: Plus's weekly DeepSeek cap in REAL tokens (default 343M); 0 for no cap. */
  "planCost.plus": { kind: "tokens", env: "PLAN_COST_PLUS" },
  /** ENG-317: Max's weekly DeepSeek cap in REAL tokens (default 1.03B); 0 for no cap. */
  "planCost.max": { kind: "tokens", env: "PLAN_COST_MAX" },
  /** ENG-317: the weekly real-token guard: "off", "observe" (serve and count would-stops; the default) or "enforce" (refuse). */
  planCostGuard: { kind: "costGuardMode", env: "PLAN_COST_GUARD" },
  /**
   * ENG-631: a standard plan's own guard mode, overriding planCostGuard for that plan only, e.g.
   * {"lite": "enforce"}. Empty by default: every plan keeps the global mode. Set here, not from env.
   */
  planCostGuardByPlan: { kind: "guardModeByPlan" },
  /** ENG-514: the Plus/Max no-weekly-DeepSeek-cap test (default off). */
  deepseekUncappedTest: { kind: "flag", env: "DEEPSEEK_UNCAPPED_TEST" },
  /**
   * ENG-331: accounts (numeric id as a string) that get per-model weekly caps instead of the
   * shared budget until their moment (Unix ms). Set here, not from env.
   */
  planStackedUntil: { kind: "accountInstants" },
  /** ENG-1012: paid plans' weekly caps multiplied by `multiplier` inside [startAt, endAt) (Unix ms, start inclusive, end exclusive), e.g. {"startAt":"2026-12-24T16:00:00Z","endAt":"2027-01-01T16:00:00Z","multiplier":2}; null clears (off). */
  holidayBoost: { kind: "holidayBoost" },
  /** Full access needs an account at least this many days old. */
  fullMinAccountAgeDays: { kind: "count", env: "FULL_MIN_ACCOUNT_AGE_DAYS" },
  /** ... and at least this many public repositories ... */
  fullMinPublicRepos: { kind: "count", env: "FULL_MIN_PUBLIC_REPOS" },
  /** ... or this many contributions in the last year. */
  fullMinContributions: { kind: "count", env: "FULL_MIN_CONTRIBUTIONS" },
  /** Additional account signals for Full (admission.ts levelChecks): with the public bar, one fewer than this is needed; never Full without it. */
  humanSignalsNeeded: { kind: "count", env: "HUMAN_SIGNALS_NEEDED" },
  /** ... weeks with a contribution in the last year ... */
  minActiveWeeks: { kind: "count", env: "MIN_ACTIVE_WEEKS" },
  /** ... days since the oldest owned non-fork repository was created ... */
  minRepoAgeDays: { kind: "count", env: "MIN_REPO_AGE_DAYS" },
  /** ... accounts followed plus repositories starred ... */
  minSocial: { kind: "count", env: "MIN_SOCIAL" },
  /** ... and followers. */
  minFollowers: { kind: "count", env: "MIN_FOLLOWERS" },
  /** Days either side of an account's creation day that count as one creation batch. */
  batchWindowDays: { kind: "count", env: "BATCH_WINDOW_DAYS" },
  /** Signed-up accounts in that window that make a batch (with 0 followers: Starter); 0 turns it off. */
  batchSize: { kind: "count", env: "BATCH_SIZE" },
  /** The batch threshold grows to this many times the average window's peers (never below batchSize); 0: fixed batchSize. */
  batchDensityFactor: { kind: "count", env: "BATCH_DENSITY_FACTOR" },
  /** A Starter account's weekly tokens, every model; 0 for none. Batch-flagged accounts get none either way. */
  starterWeeklyTokens: { kind: "tokens", env: "STARTER_WEEKLY_TOKENS" },
  /** A Starter account's weekly GPT-6 budget, USD. */
  starterWeeklyUsdCap: { kind: "usd", env: "STARTER_WEEKLY_USD_CAP" },
  /** A Starter account's weekly DeepSeek budget, USD. */
  starterDeepseekWeeklyUsdCap: { kind: "usd", env: "STARTER_DEEPSEEK_WEEKLY_USD_CAP" },
  /** Below the public bar, accounts at least this many days old and not in a creation batch are basic. */
  basicMinAccountAgeDays: { kind: "count", env: "BASIC_MIN_ACCOUNT_AGE_DAYS" },
  /** A basic account's weekly tokens, every model; 0 turns the basic level off (Starter instead). */
  basicWeeklyTokens: { kind: "tokens", env: "BASIC_WEEKLY_TOKENS" },
  /** A basic account's weekly GPT-6 budget, USD. */
  basicWeeklyUsdCap: { kind: "usd", env: "BASIC_WEEKLY_USD_CAP" },
  /** A basic account's weekly DeepSeek budget, USD. */
  basicDeepseekWeeklyUsdCap: { kind: "usd", env: "BASIC_DEEPSEEK_WEEKLY_USD_CAP" },
  /** Pro's weekly open-models (DeepSeek) budget as a multiple of a Full free account's, 1 to 100 (default 4). */
  proOpenModelsMultiplier: { kind: "multiplier", env: "PRO_OPEN_MODELS_MULTIPLIER" },
  /** New sign-ins one network gets a day before the rest are Starter. */
  networkSignupsPerDay: { kind: "count", env: "NETWORK_SIGNUPS_PER_DAY" },
  /** Inboxes and domains that can't sign up for the free tier. */
  blockedEmails: { kind: "emails", env: "BLOCKED_EMAILS" },
  /** ENG-1135: throwaway email domains refused at Checkout (bare hostnames, e.g. ["kryzenteam.com"]). */
  checkoutBlockedDomains: { kind: "domains", env: "CHECKOUT_BLOCKED_DOMAINS" },
  /** ENG-1171: customers' own API hostnames (e.g. api.example.com); each serves only /v1/* and /anthropic/*. */
  customApiHosts: { kind: "hosts", env: "CUSTOM_API_HOSTS" },
  /** New accounts a day from one company or custom email domain. */
  domainSignupsPerDay: { kind: "count", env: "DOMAIN_SIGNUPS_PER_DAY" },
  /** Past domainSignupsPerDay, refuse the sign-up instead of placing a new account below Full at Starter. */
  domainLimitRefuse: { kind: "flag", env: "DOMAIN_LIMIT_REFUSE" },
  /** New accounts need a public repo or a contribution in the last year to skip the invite. */
  requireGithubActivity: { kind: "flag", env: "REQUIRE_GITHUB_ACTIVITY" },
  /** Cached prompt tokens' weight against the token allowance, 0 to 1. */
  cachedTokenWeight: { kind: "weight", env: "CACHED_TOKEN_WEIGHT" },
  /** OpenRouter hosts to try first; [] for none (cheapest first). */
  openRouterProviderOrder: { kind: "slugs", env: "OPENROUTER_PROVIDER_ORDER" },
  /** OpenRouter precision filter; [] for none. */
  openRouterQuantizations: { kind: "quantizations", env: "OPENROUTER_QUANTIZATIONS" },
  /** "deny" or "allow". */
  openRouterDataCollection: { kind: "dataCollection", env: "OPENROUTER_DATA_COLLECTION" },
  /** Minutes a host that failed a request is skipped; 0 turns it off. */
  openRouterHostCooldownMinutes: { kind: "minutes", env: "OPENROUTER_HOST_COOLDOWN_MINUTES" },
  /** Share of the weekly cap at which new sign-ups are queued, 0 to 1. */
  queueThreshold: { kind: "weight", env: "QUEUE_THRESHOLD" },
  /** Places a queued person moves up per referred friend who became weekly active. */
  queueReferralPlaces: { kind: "count", env: "QUEUE_REFERRAL_PLACES" },
  /** Tokens a week for each side of an active referral. */
  referralBonusTokens: { kind: "tokens", env: "REFERRAL_BONUS_TOKENS" },
  /** The most referral bonus tokens one person gets a week. */
  referralBonusCap: { kind: "tokens", env: "REFERRAL_BONUS_CAP" },
  /** "openai", "luminal" or "openrouter": which provider serves by default. */
  primaryUpstream: { kind: "upstream", env: "PRIMARY_UPSTREAM" },
  /** Prepaid OpenAI credit, USD; raise it after a top-up. */
  openaiCreditUsd: { kind: "amount", env: "OPENAI_CREDIT_USD" },
  /** Free OpenAI credit a week the queue protects, USD; "none" for no weekly credit budget. */
  openaiWeeklyCreditUsd: { kind: "usd", env: "OPENAI_WEEKLY_CREDIT_USD" },
  /** Seconds to wait for OpenAI's first byte before falling back. */
  openaiFirstByteTimeoutSeconds: { kind: "seconds", env: "OPENAI_FIRST_BYTE_TIMEOUT_SECONDS" },
  /** Prepaid Luminal credit, USD; raise it after a top-up. */
  luminalCreditUsd: { kind: "amount", env: "LUMINAL_CREDIT_USD" },
  /** Free Luminal credit a week the queue protects, USD; "none" for no weekly credit budget. */
  luminalWeeklyCreditUsd: { kind: "usd", env: "LUMINAL_WEEKLY_CREDIT_USD" },
  /** Seconds to wait for Luminal's first byte before a transient 503. */
  luminalFirstByteTimeoutSeconds: { kind: "seconds", env: "LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS" },
  // Registry providers (providers.ts): `provider<Setting>.<id>`. OpenAI's and Luminal's credit
  // settings keep their names above; `providerCredit.openai` and the like are aliases (ALIASES).
  /** One person's weekly GLM 5.3 Flash spend at most, USD, on every plan, across its upstreams; past it DeepSeek serves them until Monday. "none" for no cap. */
  "modelPersonWeeklyUsd.glm-5.3-flash": { kind: "usd", env: "GLM_5_3_FLASH_PERSON_WEEKLY_USD" },
  /** One person's weekly Kimi K3.1 Pro spend at most, USD, on every plan, across its upstreams; "none" for no cap. */
  "modelPersonWeeklyUsd.kimi-k3.1-pro": { kind: "usd", env: "KIMI_PERSON_WEEKLY_USD" },
  /** Open Relay "on" or "paused" (the default: it isn't GLM 5.3 Flash's backup until the owner turns it on). */
  "providerStatus.openrelay": { kind: "providerStatus", env: "OPENRELAY_STATUS" },
  /** Prepaid Open Relay credit, USD (the key's own spend cap is the hard stop). At 80% one alert; at 100% DeepSeek serves instead. */
  "providerCredit.openrelay": { kind: "amount", env: "OPENRELAY_CREDIT_USD" },
  /** The most Open Relay credit everyone but admins may use a week, USD; past it DeepSeek serves until Monday. "none" for no weekly budget. */
  "providerWeeklyCredit.openrelay": { kind: "usd", env: "OPENRELAY_WEEKLY_CREDIT_USD" },
  /** One person's weekly Open Relay spend at most, USD, on every plan, on its models without a cap of their own (GLM 5.3 Flash has modelPersonWeeklyUsd.glm-5.3-flash, Kimi K3.1 Pro modelPersonWeeklyUsd.kimi-k3.1-pro). "none" for no cap. */
  "providerPersonWeeklyUsd.openrelay": { kind: "usd", env: "OPENRELAY_PERSON_WEEKLY_USD" },
  /** Open Relay opt-in (default false: GLM 5.3 Flash is listed for everyone). */
  "providerOptIn.openrelay": { kind: "flag", env: "OPENRELAY_OPT_IN" },
  /** Who gets Open Relay's models: "all" (the default) or "pro". */
  "providerPlans.openrelay": { kind: "providerPlans", env: "OPENRELAY_PLANS" },
  /**
   * The Open Relay models that are on, by id; [] for none. Kimi K3.1 Pro (moonshotai/kimi-k3.1-pro)
   * listed here is served by Open Relay, with DeepInfra as its backup; DeepSeek
   * (deepseek/deepseek-v4.1-flash-1214) by Open Relay first only for the people in its
   * `firstChoicePercent` split, and by it as Luminal's backup for everyone else.
   */
  "providerModels.openrelay": { kind: "models", env: "OPENRELAY_MODELS" },
  /** ENG-785: 1214. The most of Open Relay's weekly budget DeepSeek may use (everyone but admins), USD; past it Luminal serves DeepSeek. "none": no share of its own. */
  "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214": { kind: "usd", env: "OPENRELAY_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH" },
  /** The most of Open Relay's weekly budget Kimi K3.1 Pro may use (everyone but admins), USD; past it DeepInfra serves Kimi. "none": no share of its own. */
  "modelWeeklyCredit.openrelay.kimi-k3.1-pro": { kind: "usd", env: "OPENRELAY_WEEKLY_CREDIT_KIMI_K3_1_PRO" },
  /**
   * ENG-785: 1214. The share of people, a whole percent 0 to 100, served DeepSeek by Open Relay first; everyone
   * else gets Luminal first, and each is the other's backup. Sticky: a person's place in the split
   * is a hash of their id, so they stay on one upstream. Needs DeepSeek in `providerModels.openrelay`
   * and Open Relay on; past Open Relay's credit, its week or DeepSeek's share of it, Luminal serves
   * everyone. 0 (the default): nobody goes to Open Relay first. Kimi's routing doesn't read it.
   */
  "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": { kind: "firstChoicePercent", env: "OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /**
   * ENG-709/ENG-785: 1214. The share of people, a whole percent 0 to 100, served DeepSeek by Luminal first when
   * the estimated real prompt is under 50k tokens; long prompts keep the normal routing. Sticky
   * like the other splits. 0 (the default): nobody goes to Luminal first by this rule.
   */
  "luminalShortPromptPercent.deepseek-v4.1-flash-1214": { kind: "firstChoicePercent", env: "LUMINAL_SHORT_PROMPT_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /** ENG-385/ENG-785: 1214. Force Open Relay's DeepSeek share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.openrelay.deepseek-v4.1-flash-1214": { kind: "percentForce" },
  /**
   * ENG-781: performance-based routing for Standard DeepSeek (default false). On: the best
   * measured ready first-choice upstream (reliability then speed, with hysteresis) is first for
   * every caller instead of the `firstChoicePercent` splits; the rest are backups in score order.
   */
  performanceRouting: { kind: "flag", env: "PERFORMANCE_ROUTING" },
  /**
   * ENG-904: tiered minimum-speed routing for Standard DeepSeek (default false). On: the first
   * choice is per caller tier (internal, paid, free) from each upstream's recent median speed
   * against the tier's floor, with 2-evaluation hysteresis; below-floor or unmeasured providers
   * are emergency backups. Off: today's routing applies byte for byte.
   */
  tieredSpeedRouting: { kind: "flag", env: "TIERED_SPEED_ROUTING" },
  /** ENG-904: minimum recent median tok/s for internal callers (admins and internal service accounts). */
  "tierMinTokensPerSecond.internal": { kind: "count", env: "TIER_MIN_TOKENS_PER_SECOND_INTERNAL" },
  /** ENG-904: minimum recent median tok/s for paying callers on an active paid plan. */
  "tierMinTokensPerSecond.paid": { kind: "count", env: "TIER_MIN_TOKENS_PER_SECOND_PAID" },
  /** ENG-904: minimum recent median tok/s for free callers. */
  "tierMinTokensPerSecond.free": { kind: "count", env: "TIER_MIN_TOKENS_PER_SECOND_FREE" },
  /** ENG-904: the paid tier's target speed (tok/s): providers at or above it rank before the rest of the tier's qualifiers. */
  "tierTargetTokensPerSecond.paid": { kind: "count", env: "TIER_TARGET_TOKENS_PER_SECOND_PAID" },
  /** ENG-904: preferred first-choice providers for internal callers, in order. */
  "tierPriority.internal": { kind: "providers", env: "TIER_PRIORITY_INTERNAL" },
  /** ENG-904: preferred first-choice providers for paying callers, in order. */
  "tierPriority.paid": { kind: "providers", env: "TIER_PRIORITY_PAID" },
  /** ENG-904: preferred first-choice providers for free callers, in order. */
  "tierPriority.free": { kind: "providers", env: "TIER_PRIORITY_FREE" },
  /** ENG-904: providers never used as a first choice for free callers while a non-excluded provider qualifies (cash providers). */
  "tierExcludeFromFirst.free": { kind: "providers", env: "TIER_EXCLUDE_FROM_FIRST_FREE" },
  /** ENG-904: how often (ms) the tier speed state is evaluated and the ranked order recorded (default 300000). */
  tierEvaluationIntervalMs: { kind: "count", env: "TIER_EVALUATION_INTERVAL_MS" },
  /** ENG-904: consecutive evaluations above/below the floor needed to recover or demote a provider (default 2). */
  tierSwitchEvaluations: { kind: "count", env: "TIER_SWITCH_EVALUATIONS" },
  /** ENG-815: percent tok/s a challenger must beat the tier's current first choice by before the first choice moves (default 25; 0 disables the margin). */
  tierSwitchSpeedMarginPercent: { kind: "count", env: "TIER_SWITCH_SPEED_MARGIN_PERCENT" },
  /** ENG-904: recent-traffic window (ms) for the tier speed measure, 30 to 60 minutes (default 2700000); clamped to that range. */
  tierMeasureWindowMs: { kind: "count", env: "TIER_MEASURE_WINDOW_MS" },
  /** ENG-966: absolute TTFT cap (ms) for internal callers; 0 = off. */
  "tierMaxTtftMs.internal": { kind: "count", env: "TIER_MAX_TTFT_MS_INTERNAL" },
  /** ENG-966: absolute TTFT cap (ms) for paying callers; 0 = off. */
  "tierMaxTtftMs.paid": { kind: "count", env: "TIER_MAX_TTFT_MS_PAID" },
  /** ENG-966: absolute TTFT cap (ms) for free callers; 0 = off. */
  "tierMaxTtftMs.free": { kind: "count", env: "TIER_MAX_TTFT_MS_FREE" },
  /** ENG-966: percent of the 24h baseline TTFT a traffic-measured TTFT may reach before the provider is below floor; 0 = off. */
  tierTtftBaselineRatioPercent: { kind: "count", env: "TIER_TTFT_BASELINE_RATIO_PERCENT" },
  /** ENG-904: Ultra Fast measured speed target (tok/s, default 1200); monitoring only in this slice. */
  ultraTargetTps: { kind: "count", env: "ULTRA_TARGET_TPS" },
  /** ENG-904: Ultra Fast measured speed floor (tok/s, default 800); below it is flagged in admin, routing unchanged. */
  ultraFloorTps: { kind: "count", env: "ULTRA_FLOOR_TPS" },
  /** ENG-815: adaptive routing selector in shadow mode (default false): computes and logs decisions, never changes routing. */
  adaptiveSelectorShadow: { kind: "flag", env: "ADAPTIVE_SELECTOR_SHADOW" },
  /** ENG-1036: always stream from the provider (`stream: true`), buffering server-side for non-stream clients, and bound the wait for first visible content by the first-byte timeout (default false). */
  alwaysStreamUpstream: { kind: "flag", env: "ALWAYS_STREAM_UPSTREAM" },
  /** ENG-815: read the selector's upstream metrics from the per-attempt timings (default false = approximate legacy adapter). */
  selectorUsePerAttempt: { kind: "flag", env: "SELECTOR_USE_PER_ATTEMPT" },
  /** ENG-815: recent window (ms) for the selector's speed evidence (default 300000). */
  selectorRecentWindowMs: { kind: "count", env: "SELECTOR_RECENT_WINDOW_MS" },
  /** ENG-815: baseline window (ms) for the selector's speed evidence and reliability (default 1800000). */
  selectorBaselineWindowMs: { kind: "count", env: "SELECTOR_BASELINE_WINDOW_MS" },
  /** ENG-815: minimum speed samples in the recent window before traffic/probes measure speed (default 3). */
  selectorMinRecentSamples: { kind: "count", env: "SELECTOR_MIN_RECENT_SAMPLES" },
  /** ENG-815: minimum speed samples in the baseline window before traffic/probes measure speed (default 3). */
  selectorMinBaselineSamples: { kind: "count", env: "SELECTOR_MIN_BASELINE_SAMPLES" },
  /** ENG-815: minimum baseline success percent for a provider to be reliable (default 80). */
  selectorMinSuccessPercent: { kind: "count", env: "SELECTOR_MIN_SUCCESS_PERCENT" },
  /** ENG-815: minimum baseline traffic attempts before reliability is computed from traffic (default 5). */
  selectorMinReliabilityAttempts: { kind: "count", env: "SELECTOR_MIN_RELIABILITY_ATTEMPTS" },
  /** ENG-815: a sample older than this (ms) is stale and not usable as speed evidence (default 1800000). */
  selectorMaxSampleAgeMs: { kind: "count", env: "SELECTOR_MAX_SAMPLE_AGE_MS" },
  /** ENG-815: how often (ms) the shadow selector evaluates and logs (default 60000). */
  selectorEvaluationIntervalMs: { kind: "count", env: "SELECTOR_EVALUATION_INTERVAL_MS" },
  /** ENG-815 dwell: consecutive evaluations a challenger must lead before paid/internal first choice switches (default 5; 0/1 = no dwell; free unchanged). */
  selectorDwellEvaluations: { kind: "count", env: "SELECTOR_DWELL_EVALUATIONS" },
  /** DeepInfra "on" or "paused" (the default: nobody is served by it until the owner turns it on). */
  "providerStatus.deepinfra": { kind: "providerStatus", env: "DEEPINFRA_STATUS" },
  /** Prepaid DeepInfra credit, USD ($1,000 of promo credit by default). At 80% one alert; at 100% the model's next upstream serves. */
  "providerCredit.deepinfra": { kind: "amount", env: "DEEPINFRA_CREDIT_USD" },
  /** The most DeepInfra credit everyone but admins may use a week, USD; past it the next upstream serves until Monday. "none" for no weekly budget. */
  "providerWeeklyCredit.deepinfra": { kind: "usd", env: "DEEPINFRA_WEEKLY_CREDIT_USD" },
  /** One person's weekly DeepInfra spend at most, USD, on every plan. "none" for no cap. */
  "providerPersonWeeklyUsd.deepinfra": { kind: "usd", env: "DEEPINFRA_PERSON_WEEKLY_USD" },
  /** DeepInfra opt-in (default false: its models are DeepSeek's and Kimi's second upstream, not a pick of their own). */
  "providerOptIn.deepinfra": { kind: "flag", env: "DEEPINFRA_OPT_IN" },
  /** Who gets DeepInfra: "all" (the default) or "pro". */
  "providerPlans.deepinfra": { kind: "providerPlans", env: "DEEPINFRA_PLANS" },
  /** The DeepInfra models that are on, by id; [] for none. Both are on by default (DeepSeek and Kimi as their second upstream, after Open Relay). */
  "providerModels.deepinfra": { kind: "models", env: "DEEPINFRA_MODELS" },
  /** ENG-785: 1214. The most of DeepInfra's weekly budget DeepSeek may use (everyone but admins), USD; past it Luminal serves. "none": no share of its own. */
  "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214": { kind: "usd", env: "DEEPINFRA_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH" },
  /** The most of DeepInfra's weekly budget Kimi K3.1 Pro may use (everyone but admins), USD; past it Kimi's own limits apply. "none": no share of its own. */
  "modelWeeklyCredit.deepinfra.kimi-k3.1-pro": { kind: "usd", env: "DEEPINFRA_WEEKLY_CREDIT_KIMI_K3_1_PRO" },
  /**
   * ENG-785: 1214. The share of people, a whole percent 0 to 100, served DeepSeek by DeepInfra first (after Open
   * Relay, before Luminal). Sticky like Open Relay's split. 0 (the default): nobody goes to
   * DeepInfra first.
   */
  "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": { kind: "firstChoicePercent", env: "DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /** ENG-385/ENG-785: 1214. Force DeepInfra's DeepSeek share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.deepinfra.deepseek-v4.1-flash-1214": { kind: "percentForce" },
  /** Unused for Kimi K3.1 Pro now that DeepInfra is its backup upstream, not a first choice; kept so existing config keeps validating. 0 (the default): nobody. */
  "firstChoicePercent.deepinfra.kimi-k3.1-pro": { kind: "firstChoicePercent", env: "DEEPINFRA_FIRST_CHOICE_PERCENT_KIMI_K3_1_PRO" },
  /** ENG-385: force DeepInfra's Kimi share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.deepinfra.kimi-k3.1-pro": { kind: "percentForce" },
  /** Relace "on" or "paused" (the default: registered but off, so it receives no traffic). */
  "providerStatus.relace": { kind: "providerStatus", env: "RELACE_STATUS" },
  /** Prepaid Relace credit, USD (set in live config). At 80% one alert; at 100% the model's next upstream serves. */
  "providerCredit.relace": { kind: "amount", env: "RELACE_CREDIT_USD" },
  /** The most Relace credit everyone but admins may use a week, USD; past it the next upstream serves until Monday. "none" for no weekly budget. */
  "providerWeeklyCredit.relace": { kind: "usd", env: "RELACE_WEEKLY_CREDIT_USD" },
  /** One person's weekly Relace spend at most, USD, on every plan. "none" for no cap. */
  "providerPersonWeeklyUsd.relace": { kind: "usd", env: "RELACE_PERSON_WEEKLY_USD" },
  /** Relace opt-in (default false: it is a first-choice upstream, not a pick of its own). */
  "providerOptIn.relace": { kind: "flag", env: "RELACE_OPT_IN" },
  /** Who gets Relace: "all" (the default) or "pro". */
  "providerPlans.relace": { kind: "providerPlans", env: "RELACE_PLANS" },
  /** The Relace models that are on, by id; [] (the default) for none. Its only model is a first-choice upstream of DeepSeek. */
  "providerModels.relace": { kind: "models", env: "RELACE_MODELS" },
  /** ENG-819: 1214. The most of Relace's weekly budget DeepSeek may use (everyone but admins), USD; past it Luminal serves. "none": no share of its own. */
  "modelWeeklyCredit.relace.deepseek-v4.1-flash-1214": { kind: "usd", env: "RELACE_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH" },
  /**
   * ENG-819: 1214. The share of people, a whole percent 0 to 100, served DeepSeek by Relace first (after Open
   * Relay and DeepInfra, before Luminal). Sticky like the others. 0 (the default): nobody goes to
   * Relace first.
   */
  "firstChoicePercent.relace.deepseek-v4.1-flash-1214": { kind: "firstChoicePercent", env: "RELACE_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /** ENG-819: 1214. Force Relace's DeepSeek share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.relace.deepseek-v4.1-flash-1214": { kind: "percentForce" },
  /** Inferact "on" or "paused" (the default: registered but off, so it receives no traffic). */
  "providerStatus.inferact": { kind: "providerStatus", env: "INFERACT_STATUS" },
  /** Prepaid Inferact credit, USD (set in live config). At 80% one alert; at 100% the model's next upstream serves. */
  "providerCredit.inferact": { kind: "amount", env: "INFERACT_CREDIT_USD" },
  /** The most Inferact credit everyone but admins may use a week, USD; past it the next upstream serves until Monday. "none" for no weekly budget. */
  "providerWeeklyCredit.inferact": { kind: "usd", env: "INFERACT_WEEKLY_CREDIT_USD" },
  /** One person's weekly Inferact spend at most, USD, on every plan. "none" for no cap. */
  "providerPersonWeeklyUsd.inferact": { kind: "usd", env: "INFERACT_PERSON_WEEKLY_USD" },
  /** Inferact opt-in (default false: it is a first-choice upstream, not a pick of its own). */
  "providerOptIn.inferact": { kind: "flag", env: "INFERACT_OPT_IN" },
  /** Who gets Inferact: "all" (the default) or "pro". */
  "providerPlans.inferact": { kind: "providerPlans", env: "INFERACT_PLANS" },
  /** The Inferact models that are on, by id; [] (the default) for none. Its only model is a first-choice upstream of DeepSeek. */
  "providerModels.inferact": { kind: "models", env: "INFERACT_MODELS" },
  /** ENG-824: 1214. The most of Inferact's weekly budget DeepSeek may use (everyone but admins), USD; past it Luminal serves. "none": no share of its own. */
  "modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214": { kind: "usd", env: "INFERACT_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH" },
  /**
   * ENG-824: 1214. The share of people, a whole percent 0 to 100, served DeepSeek by Inferact first (after Open
   * Relay, DeepInfra and Relace, before Luminal). Sticky like the others. 0 (the default): nobody goes to
   * Inferact first.
   */
  "firstChoicePercent.inferact.deepseek-v4.1-flash-1214": { kind: "firstChoicePercent", env: "INFERACT_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /** ENG-824: 1214. Force Inferact's DeepSeek share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.inferact.deepseek-v4.1-flash-1214": { kind: "percentForce" },
  /** Fireworks "on" or "paused" (ENG-266): a per-person Ultra-fast pilot. On, but it serves only `providerAllowlist.fireworks`. */
  "providerStatus.fireworks": { kind: "providerStatus", env: "FIREWORKS_STATUS" },
  /** Prepaid Fireworks credit, USD (default $100,000: the pilot is billed monthly at cost, so the credit is only a stop). */
  "providerCredit.fireworks": { kind: "amount", env: "FIREWORKS_CREDIT_USD" },
  /** The most Fireworks credit everyone but admins may use a week, USD; "none" (the default) for no weekly budget. */
  "providerWeeklyCredit.fireworks": { kind: "usd", env: "FIREWORKS_WEEKLY_CREDIT_USD" },
  /** One person's weekly Fireworks spend at most, USD; "none" (the default) for no per-person cap. */
  "providerPersonWeeklyUsd.fireworks": { kind: "usd", env: "FIREWORKS_PERSON_WEEKLY_USD" },
  /** Fireworks opt-in (default false: it is reached by allowlist, not by picking one of its models). */
  "providerOptIn.fireworks": { kind: "flag", env: "FIREWORKS_OPT_IN" },
  /** Who gets Fireworks: "pro" (the default; the allowlist still gates it) or "all". */
  "providerPlans.fireworks": { kind: "providerPlans", env: "FIREWORKS_PLANS" },
  /** The Fireworks models that are on, by id; [] for none. Default: DeepSeek V4.1 Flash Ultra-fast (the pilot) and Hy4.1 Flash (its second upstream). */
  "providerModels.fireworks": { kind: "models", env: "FIREWORKS_MODELS" },
  /** The balance under which Fireworks' low-balance alert posts to #product-eng (ENG-604), USD; 0 turns it off. */
  "providerLowBalance.fireworks": { kind: "amount", env: "FIREWORKS_LOW_BALANCE_USD" },
  /** The account numbers (personId) the Fireworks Ultra-fast pilot serves, and only they; [] (the default) serves nobody. */
  "providerAllowlist.fireworks": { kind: "githubIds", env: "FIREWORKS_ALLOWLIST" },
  /** OpenRouter registry "on" or "paused" (the default); independent of the explicit legacy route. */
  "providerStatus.openrouter": { kind: "providerStatus", env: "OPENROUTER_STATUS" },
  "providerCredit.openrouter": { kind: "amount", env: "OPENROUTER_CREDIT_USD" },
  "providerWeeklyCredit.openrouter": { kind: "usd", env: "OPENROUTER_WEEKLY_CREDIT_USD" },
  "providerPersonWeeklyUsd.openrouter": { kind: "usd", env: "OPENROUTER_PERSON_WEEKLY_USD" },
  "providerOptIn.openrouter": { kind: "flag", env: "OPENROUTER_OPT_IN" },
  "providerPlans.openrouter": { kind: "providerPlans", env: "OPENROUTER_PLANS" },
  "providerModels.openrouter": { kind: "models", env: "OPENROUTER_MODELS" },
  /** ENG-1223: the account numbers (personId) the OpenRouter per-person pilot serves, and only they; [] (the default) serves nobody. */
  "providerAllowlist.openrouter": { kind: "githubIds", env: "OPENROUTER_ALLOWLIST" },
  /**
   * ENG-1223: whether OpenRouter is restricted to its pilot allowlist (default true).
   * False: unlisted callers may use it as the last resort for Standard DeepSeek, GLM and Hy4,
   * subject to status, credit and budgets. Listed callers keep pilot routing with either value;
   * the allowlist is kept, and tiered/performance selection for unlisted callers is unchanged.
   */
  "providerAllowlistOnly.openrouter": { kind: "flag", env: "OPENROUTER_ALLOWLIST_ONLY" },
  /** Autoloops "on" or "paused" (the default: registered but off, so it receives no traffic). */
  "providerStatus.autoloops": { kind: "providerStatus", env: "AUTOLOOPS_STATUS" },
  /** Prepaid Autoloops credit, USD (set in live config). At 80% one alert; at 100% the model's next upstream serves. */
  "providerCredit.autoloops": { kind: "amount", env: "AUTOLOOPS_CREDIT_USD" },
  /** The most Autoloops credit everyone but admins may use a week, USD; past it the next upstream serves until Monday. "none" for no weekly budget. */
  "providerWeeklyCredit.autoloops": { kind: "usd", env: "AUTOLOOPS_WEEKLY_CREDIT_USD" },
  /** Existing per-person Autoloops cap setting, USD; NOT enforced on the first-choice upstream path. */
  "providerPersonWeeklyUsd.autoloops": { kind: "usd", env: "AUTOLOOPS_PERSON_WEEKLY_USD" },
  /** Autoloops opt-in (default false: it is a first-choice upstream, not a pick of its own). */
  "providerOptIn.autoloops": { kind: "flag", env: "AUTOLOOPS_OPT_IN" },
  /** Who gets Autoloops: "all" (the default) or "pro". */
  "providerPlans.autoloops": { kind: "providerPlans", env: "AUTOLOOPS_PLANS" },
  /** The Autoloops models that are on, by id; [] (the default) for none. */
  "providerModels.autoloops": { kind: "models", env: "AUTOLOOPS_MODELS" },
  /** ENG-1152 rollout gate: nonempty retains pilot-only eligibility on all paths; [] explicitly opens everyone. */
  "providerAllowlist.autoloops": { kind: "githubIds", env: "AUTOLOOPS_ALLOWLIST" },
  /** ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot). The most of Autoloops' weekly budget DeepSeek may use (everyone but admins), USD; past it Luminal serves. "none": no share of its own. */
  "modelWeeklyCredit.autoloops.deepseek-v4.1-flash-1017": { kind: "usd", env: "AUTOLOOPS_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH" },
  /**
   * ENG-1152: the share of people, a whole percent 0 to 100, served DeepSeek by Autoloops first
   * (after Fireworks, Open Relay and DeepInfra, before Luminal). Sticky like the others. 0 (the
   * default): nobody goes to Autoloops first.
   */
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214": { kind: "firstChoicePercent", env: "AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /** ENG-1152: ENG-385: force Autoloops' DeepSeek share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.autoloops.deepseek-v4.1-flash-1214": { kind: "percentForce" },
  /** ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot). */
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1017": { kind: "firstChoicePercent", env: "AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH" },
  /** ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot). */
  "percent.force.autoloops.deepseek-v4.1-flash-1017": { kind: "percentForce" },
  /** The speed probes (probes.ts): one tiny request per model every 10 minutes; false stops them. */
  speedProbes: { kind: "flag", env: "SPEED_PROBES" },
  /** Emails to users (user-emails.ts) on or off; they also need the USER_EMAIL binding or RESEND_API_KEY. */
  userEmails: { kind: "flag", env: "USER_EMAILS" },
  /** The Monday "tokens reset" emails on or off: weekly_reset (free tokens) and plan_reset (paying, after freeEndsAt); userEmails off stops them too. */
  weeklyResetEmail: { kind: "flag", env: "WEEKLY_RESET_EMAIL" },
  /** Nicole's day-0 tips email to new dl.new accounts an hour in (tips_d0); off until switched on. userEmails off stops it too. */
  onboardingTips: { kind: "flag", env: "ONBOARDING_TIPS" },
  /** Experiment A1: the +30 minute "no first request" nudge email (nudge_30); off until switched on. userEmails off stops it too. */
  onboardingNudge: { kind: "flag", env: "ONBOARDING_NUDGE" },
  /** ENG-951: the activation nudge (nudge_d1) to sign-ups with no request 24 to 48 hours in; off until its copy is approved and it is switched on. userEmails off stops it too. */
  onboardingNudgeD1: { kind: "flag", env: "ONBOARDING_NUDGE_D1" },
  /** Experiment A1: when the nudge experiment started (Unix ms); accounts admitted before it are never nudged. 0 (the default): never started. */
  nudgeExperimentStartsAt: { kind: "instant", env: "NUDGE_EXPERIMENT_STARTS_AT" },
  /** Experiment C1: the low-cache warning email (c1_low_cache); off until Sina approves the copy. userEmails off stops it too. */
  lowCacheWarning: { kind: "flag", env: "LOW_CACHE_WARNING" },
  /** ENG-1180: refuse switch for the heavy admin report reads (app.ts admin()/adminWeb()). While on, GET /admin/metrics, /admin/providers, /admin/funnel, /admin/provider-report.json, /admin/requests, /admin/people, /admin/queries and the /admin dashboard/CSV views answer 503 admin_reports_off before touching the Directory DO. Control (/admin/config, /admin/session, emails, grants, paid, teams) stays up. */
  adminReportsOff: { kind: "flag", env: "ADMIN_REPORTS_OFF" },
  /** ENG-1003: the three transactional renewal emails (renewal_payment_failed, renewal_downgrade_soon, renewal_paid); off until Sina approves the copy via Valerie. userEmails off stops them too. */
  renewalEmails: { kind: "flag", env: "RENEWAL_EMAILS" },
  /** ENG-1213: auto-refund a charge on an actionable Stripe early fraud warning and cancel its subscription; off = log + Slack only (efw-refund.ts). */
  efwAutoRefund: { kind: "flag", env: "EFW_AUTO_REFUND" },
  /** ENG-1228: the live stripe_* analytics rows from the webhook (analytics outbox); off by default. Switch it on once the new code is at 100%, and the config-log time is the backfill cutover (live rows start then; the backfill takes objects created strictly before it). */
  stripeAnalyticsLive: { kind: "flag", env: "STRIPE_ANALYTICS_LIVE" },
  paymentReviewAuto: { kind: "paymentReviewAuto", env: "PAYMENT_REVIEW_AUTO" },
  /** Emails to users a UTC day at most, every kind but codes (email-budget.ts; default 1500). */
  userEmailsDailyMax: { kind: "count", env: "USER_EMAILS_DAILY_MAX" },
  /** Of userEmailsDailyMax, kept for transactional mail (claim, paid welcome, plan_80): bulk and lifecycle mail stop short of it (default 100). */
  userEmailsTransactionalReserve: { kind: "count", env: "USER_EMAILS_TRANSACTIONAL_RESERVE" },
  /** Sign-in and email-change codes a UTC day at most, outside userEmailsDailyMax (default 300). */
  emailCodesDailyMax: { kind: "count", env: "EMAIL_CODES_DAILY_MAX" },
  /** Where broadcasts go when RESEND_API_KEY is set beside the USER_EMAIL binding: "resend" (default) or "cloudflare". User emails go through Resend either way (transactional ones still count as transactional); codes stay on the binding. */
  broadcastEmailProvider: { kind: "emailProvider", env: "BROADCAST_EMAIL_PROVIDER" },
  /** Bulk mail through Resend a UTC day at most, outside the binding's userEmailsDailyMax (default 2000). */
  resendBulkDailyMax: { kind: "count", env: "RESEND_BULK_DAILY_MAX" },
  /** Free tokens only with dl session events (default off): chat requests without them are refused (app.ts). */
  dlOnly: { kind: "flag", env: "DL_ONLY" },
  /** Free tokens in other coding agents launched by dl (`dl claude`); false refuses them (harness_not_allowed). */
  allowOtherHarnesses: { kind: "flag", env: "ALLOW_OTHER_HARNESSES" },
  /** The share of the weekly free allowance (and the trial) other coding agents may use, 0 to 1 (Pro is exempt). */
  otherHarnessShare: { kind: "weight", env: "OTHER_HARNESS_SHARE" },
  /** API keys for any tool (`dl api-key`, POST /v1/keys {kind: "tool"}); false refuses new and existing ones (tool_keys_off). */
  toolKeys: { kind: "flag", env: "TOOL_KEYS" },
  /** Tool keys per account; 0 allows none. */
  toolKeysMax: { kind: "count", env: "TOOL_KEYS_MAX" },
  /** Chat requests a minute one tool key may make (the per-person limit still applies). */
  toolKeyRequestsPerMinute: { kind: "count", env: "TOOL_KEY_REQUESTS_PER_MINUTE" },
  /** dl Pro offered to new subscribers; false hides it (offers, refusals, checkout) while existing subscribers keep it. */
  proOffered: { kind: "flag", env: "PRO_OFFERED" },
  /** The owner's email about access requests: "each" (one per request), "daily" (in the daily digest) or "off". */
  accessRequestAlerts: { kind: "alertMode", env: "ACCESS_REQUEST_ALERTS" },
  /** The owner's email about "Don't have GitHub?" clicks and answers: "each", "daily" (in the daily digest) or "off". */
  noGithubAlerts: { kind: "alertMode", env: "NO_GITHUB_ALERTS" },
  /** With accessRequestAlerts "each": access-request emails a UTC day at most; the rest are counted in the daily digest. */
  accessRequestEmailsPerDay: { kind: "count", env: "ACCESS_REQUEST_EMAILS_PER_DAY" },
  /** Runway alerts (runway.ts): weekly pace past the global weekly cap, provider credit running out, global total cap nearly used. */
  runwayAlerts: { kind: "flag", env: "RUNWAY_ALERTS" },
  /** A provider is reported when its credit lasts fewer than this many days at the last 24 hours' burn; 0 turns that check off. */
  runwayAlertDays: { kind: "count", env: "RUNWAY_ALERT_DAYS" },
  /** The global total cap is reported when this share of it, or less, is left (0 to 1); 0 turns that check off. */
  runwayTotalCapShare: { kind: "weight", env: "RUNWAY_TOTAL_CAP_SHARE" },
  /** ENG-986: per-account hourly burn-rate alert (burn-alert.ts); false turns it off. */
  burnAlert: { kind: "flag", env: "BURN_ALERT" },
  /** One hour at this share of an account's weekly budget flags it (0 to 1); 0 turns the budget rule off. */
  burnAlertMinHourWeekShare: { kind: "weight", env: "BURN_ALERT_MIN_HOUR_WEEK_SHARE" },
  /** Two hours running at this multiple of an account's own 7-day hourly median flag it; 0 turns the baseline rule off. */
  burnAlertBaselineMultiple: { kind: "count", env: "BURN_ALERT_BASELINE_MULTIPLE" },
  /** Real tokens the last hour must reach for the baseline rule; the floor for both rules. */
  burnAlertMinHourTokens: { kind: "count", env: "BURN_ALERT_MIN_HOUR_TOKENS" },
  /** ENG-1023: post key-safety "new network" alerts to #product-eng; false (default) skips the Slack post. */
  keySafetyAlerts: { kind: "flag", env: "KEY_SAFETY_ALERTS" },
  /** ENG-1204: the 2-minute dl-test heartbeat watcher posts #product-eng alerts; false (staging) turns the cron off. */
  heartbeatWatch: { kind: "flag", env: "HEARTBEAT_WATCH" },
  /** A short automated description and safety label per session (use-description.ts); false turns it off. */
  useDescriptions: { kind: "flag", env: "USE_DESCRIPTIONS" },
  /** Description calls a UTC day across everyone; 0 stops them. */
  useDescriptionDailyCap: { kind: "count", env: "USE_DESCRIPTION_DAILY_CAP" },
  /** Whole UTC days of raw request log and session events kept (rollups keep every all-time number); 31 to 400. */
  rawLogKeepDays: { kind: "keepDays", env: "RAW_LOG_KEEP_DAYS" },
  /** Security work (by its use description or the request's own words) served by DeepSeek only, never GPT-6 (security-route.ts); false turns it off. */
  securityOffGpt6: { kind: "flag", env: "SECURITY_OFF_GPT6" },
  /** GPT-6 pre-send checks (presend-guard.ts): "enforce" or "off". */
  gpt6PresendGuard: { kind: "guardMode", env: "GPT6_PRESEND_GUARD" },
  /** How long each pre-send check may take, in ms; past it the request isn't sent. */
  gpt6GuardTimeoutMs: { kind: "count", env: "GPT6_GUARD_TIMEOUT_MS" },
  /** A trusted free-plan person's weekly GPT-6 budget, USD (gpt6-trust.ts); 0 turns the trust gate off. */
  gpt6TrustedWeeklyUsdCap: { kind: "amount", env: "GPT6_TRUSTED_WEEKLY_USD_CAP" },
  /** Which coding agents get GPT-6: "autopilot" (Autopilot only, per the model provider's approval; other agents get DeepSeek) or "all". */
  gpt6Clients: { kind: "gpt6Clients", env: "GPT6_CLIENTS" },
  /** Automated moderation review of high-risk labels (moderation.ts): "enforce", "shadow" (never blocks) or "off" (the plain high-risk email). */
  moderation: { kind: "moderationMode", env: "MODERATION" },
  /** The lowest confidence, 0 to 1, a "block" verdict needs to block in "enforce" mode. */
  moderationBlockConfidence: { kind: "weight", env: "MODERATION_BLOCK_CONFIDENCE" },
  /** GitHub logins or ids moderation never blocks (it still reviews and emails). */
  moderationAllowlist: { kind: "people", env: "MODERATION_ALLOWLIST" },
  /** Minutes before the same person is reviewed again for a label of the same category. */
  moderationCooldownMinutes: { kind: "count", env: "MODERATION_COOLDOWN_MINUTES" },
  /** Reviews a UTC day across everyone; past it, the plain high-risk email; 0 stops reviews. */
  moderationDailyCap: { kind: "count", env: "MODERATION_DAILY_CAP" },
  // Paid plans (plans.ts): each plan's weekly limit per model in REAL tokens at the plan mix
  // (95.5% cached, 3.8% fresh, 0.7% output); enforced in counted tokens (x 0.0641 at
  // cachedTokenWeight 0.02). 0 takes the model out of the plan.
  /**
   * Paid plans on: paying accounts are held to their plan's per-model limits, with the fallback,
   * the 80% warning and the GPT-6 launch bonus. Off (the default until launch): subscriptions get
   * dl Pro's old rules.
   */
  paidPlans: { kind: "flag", env: "PAID_PLANS" },
  /** dl.new's refund window: hours after the first payment (default 24); a reached weekly limit also ends it. */
  refundWindowHours: { kind: "count", env: "REFUND_WINDOW_HOURS" },
  /**
   * The plan Checkout requires the terms consent with the EU/UK withdrawal waiver (default on).
   * Turned off by itself, with a warning, when Stripe refuses it (no terms URL in the account's
   * public details); set it in the Stripe Dashboard, then back on with POST /admin/config.
   */
  checkoutTermsConsent: { kind: "flag", env: "CHECKOUT_TERMS_CONSENT" },
  /**
   * The DeepSeek top-up packs on sale (ENG-366): a JSON array of {id, usd, realDeepseekTokens,
   * days, perWeek?}; [] sells none. Unset: the env/default pack (ds-1b, $20, 1B real, 90 days).
   * ENG-471: `perWeek` caps how many packs an account may buy a week; absent means one.
   */
  topupPacks: { kind: "packs" },
  /** Lite's DeepSeek V4.1 Flash a week (default 25M, ENG-454). */
  "planTokens.lite.deepseek": { kind: "tokens", env: "PLAN_TOKENS_LITE_DEEPSEEK" },
  /** Starter's DeepSeek V4.1 Flash a week (default 62M). */
  "planTokens.starter.deepseek": { kind: "tokens", env: "PLAN_TOKENS_STARTER_DEEPSEEK" },
  /** Starter's Hy4.1 Flash a week (default 100M, ENG-287). */
  "planTokens.starter.hy4": { kind: "tokens", env: "PLAN_TOKENS_STARTER_HY4" },
  /** Starter's GLM 5.3 Flash a week (default 20M, ENG-287). */
  "planTokens.starter.glm": { kind: "tokens", env: "PLAN_TOKENS_STARTER_GLM" },
  /** Plus's DeepSeek V4.1 Flash a week (default 150M). */
  "planTokens.plus.deepseek": { kind: "tokens", env: "PLAN_TOKENS_PLUS_DEEPSEEK" },
  /** Plus's Kimi K3.1 a week (default 1.5M). */
  "planTokens.plus.kimi": { kind: "tokens", env: "PLAN_TOKENS_PLUS_KIMI" },
  /** Plus's Hy4.1 Flash a week (default 450M, ENG-287). */
  "planTokens.plus.hy4": { kind: "tokens", env: "PLAN_TOKENS_PLUS_HY4" },
  /** Plus's GLM 5.3 Flash a week (default 90M, ENG-287). */
  "planTokens.plus.glm": { kind: "tokens", env: "PLAN_TOKENS_PLUS_GLM" },
  /** Max's DeepSeek V4.1 Flash a week (default 450M). */
  "planTokens.max.deepseek": { kind: "tokens", env: "PLAN_TOKENS_MAX_DEEPSEEK" },
  /** Max's Kimi K3.1 a week (default 4M). */
  "planTokens.max.kimi": { kind: "tokens", env: "PLAN_TOKENS_MAX_KIMI" },
  /** Max's Hy4.1 Flash a week (default 1.5B, ENG-287). */
  "planTokens.max.hy4": { kind: "tokens", env: "PLAN_TOKENS_MAX_HY4" },
  /** Max's GLM 5.3 Flash a week (default 300M, ENG-287). */
  "planTokens.max.glm": { kind: "tokens", env: "PLAN_TOKENS_MAX_GLM" },
  /** Fast $20's DeepSeek V4.1 Flash a week on the Ultra-fast route (default 40M, ENG-274). */
  "planTokens.fast20.deepseek": { kind: "tokens", env: "PLAN_TOKENS_FAST20_DEEPSEEK" },
  /** Fast $60's DeepSeek V4.1 Flash a week (default 120M). */
  "planTokens.fast60.deepseek": { kind: "tokens", env: "PLAN_TOKENS_FAST60_DEEPSEEK" },
  /** Fast $129's DeepSeek V4.1 Flash a week (default 260M). */
  "planTokens.fast129.deepseek": { kind: "tokens", env: "PLAN_TOKENS_FAST129_DEEPSEEK" },
  /** Fast $500's DeepSeek V4.1 Flash a week (default 1B, ENG-346). */
  "planTokens.fast500.deepseek": { kind: "tokens", env: "PLAN_TOKENS_FAST500_DEEPSEEK" },
  /** When free tokens end for non-paying accounts (default 2026-12-08T00:00:00Z); "none": never. */
  freeEndsAt: { kind: "instant", env: "FREE_ENDS_AT" },
  /** GitHub ids that keep their free allowance past freeEndsAt (default none); moderation, caps and blocks still apply. */
  freeForever: { kind: "githubIds", env: "FREE_FOREVER" },
  /**
   * The launch offer (plan-prices.ts): the Stripe coupon plan Checkouts started inside
   * [promoStartsAt, promoEndsAt) get, applied automatically (default "dlnew-bf-2026"; "none" turns
   * the offer off). A missing promoEndsAt ("none") means no end. Turned off by itself, with an
   * alert, when Stripe refuses the coupon.
   */
  promoCouponId: { kind: "couponId", env: "PROMO_COUPON_ID" },
  /** The offer's start, inclusive (default 2026-11-27T00:00:00Z). */
  promoStartsAt: { kind: "instant", env: "PROMO_STARTS_AT" },
  /** The offer's end, exclusive (default 2026-12-13T07:59:59Z); "none" means no end. */
  promoEndsAt: { kind: "instant", env: "PROMO_ENDS_AT" },
  /** The percent the pages and the welcome email show (default 50); the coupon decides what Stripe takes off. */
  promoPercentOff: { kind: "percent", env: "PROMO_PERCENT_OFF" },
  /** The cards' line (default "first month, ends Sat 12 Dec PT"). */
  promoLabel: { kind: "label", env: "PROMO_LABEL" },
  /** Card trials on every plan's Checkout (trials.ts): $0 now, the first cardTrialTokens free; default on. */
  cardTrial: { kind: "flag", env: "CARD_TRIAL" },
  /** Real tokens (95.5% caching applied) a card trial includes (default 20M; enforced as counted, x0.0641). */
  cardTrialTokens: { kind: "tokens", env: "CARD_TRIAL_TOKENS" },
  /** Days until the plan starts anyway (default 30): Stripe's trial_period_days on new Checkouts. */
  cardTrialDays: { kind: "trialDays", env: "CARD_TRIAL_DAYS" },
  /** Card trials' global budget, USD (default 300): spent plus the projected rest of active trials. */
  trialBudgetUsd: { kind: "amount", env: "TRIAL_BUDGET_USD" },
  /** No-card trials after a GitHub sign-in (default on). */
  noCardTrial: { kind: "flag", env: "NO_CARD_TRIAL" },
  /** Real tokens (95.5% caching applied) a no-card trial includes (default 10M; enforced as counted), one time. */
  noCardTrialTokens: { kind: "tokens", env: "NO_CARD_TRIAL_TOKENS" },
  /** No-card trials' global budget, USD (default 200). */
  noCardTrialBudgetUsd: { kind: "amount", env: "NO_CARD_TRIAL_BUDGET_USD" },
  /** USD per million counted trial tokens for the projection until trials have used 20M counted (default 0.30). */
  trialUsdPerMillionCounted: { kind: "amount", env: "TRIAL_USD_PER_MILLION_COUNTED" },
  /** dl.new's Free plan (free-plan.ts): "on" offers it and makes a Free account at a new GitHub sign-in; default "off". */
  freePlan: { kind: "freePlanMode", env: "FREE_PLAN" },
  /** Real tokens a week (95.5% caching applied) of DeepSeek V4.1 Flash on Free (default 10M; enforced as counted). */
  freePlanWeeklyRealTokens: { kind: "tokens", env: "FREE_PLAN_WEEKLY_REAL_TOKENS" },
  /** Free's Hy4.1 Flash a week (default 16M; enforced as counted; ENG-287). */
  "freePlanTokens.hy4": { kind: "tokens", env: "FREE_PLAN_TOKENS_HY4" },
  /** Free's GLM 5.3 Flash a week (default 3M; ENG-287). */
  "freePlanTokens.glm": { kind: "tokens", env: "FREE_PLAN_TOKENS_GLM" },
  /** What every Free account together may cost a week, USD (default 150); past it new Free requests are refused. */
  freePlanWeeklyUsdCap: { kind: "amount", env: "FREE_PLAN_WEEKLY_USD_CAP" },
  /** The personal weekly DeepSeek spend cap a token grant raises a Free winner to, USD (default 20; 0 = off; ENG-546). */
  freeGrantWeeklyUsdCap: { kind: "amount", env: "FREE_GRANT_WEEKLY_USD_CAP" },
  /** A GitHub account at least this many days old gets the Free plan (default 90). */
  freePlanMinAccountAgeDays: { kind: "count", env: "FREE_PLAN_MIN_ACCOUNT_AGE_DAYS" },
  /** GitHub logins or ids that skip the Free plan's level/age check (the batch, network, email and domain checks still apply; ENG-132). */
  freePlanAllowlist: { kind: "people", env: "FREE_PLAN_ALLOWLIST" },
  /** The Free plan from the terminal: a new GitHub sign-in at /device makes a Free account instead of sending people to the plan step (ENG-152; default off). */
  freePlanDeviceSignIn: { kind: "flag", env: "FREE_PLAN_DEVICE_SIGN_IN" },
  /** Invite-only pilot sign-up (default off; needs FREE_PLAN on, since pilot accounts are Free-plan accounts and chat refuses free_ended when the Free switch is off): a listed email signs in with Google or an email code and gets a Free account, with no plan picker or card. */
  pilotSignup: { kind: "flag", env: "PILOT_SIGNUP" },
  /** The addresses the pilot sign-up lets in (comma-separated; an entry starting with "@" matches that domain); [] for none. */
  pilotEmails: { kind: "emails", env: "PILOT_EMAILS" },
  /** End-to-end tests only (ENG-480): the addresses /admin/e2e/* answers for; [] for none, and then those routes 404. */
  e2eAllowlist: { kind: "emails", env: "E2E_ALLOWLIST" },
  /** An automatic top-up when a Free account hits its week's cap, once per account, ever (default off). */
  autoTopupOn: { kind: "flag", env: "AUTO_TOPUP" },
  /** Real tokens (95.5% caching applied) the automatic top-up gives, once per account (default 50M; enforced as counted). */
  autoTopupRealTokens: { kind: "tokens", env: "AUTO_TOPUP_REAL_TOKENS" },
  /** Real tokens (95.5% caching applied) a referral gives each side, once (default 0 = off; enforced as counted; ENG-99). */
  referralRewardRealTokens: { kind: "tokens", env: "REFERRAL_REWARD_REAL_TOKENS" },
  /** The most referral rewards one referrer gets (default 3). */
  referralRewardMax: { kind: "count", env: "REFERRAL_REWARD_MAX" },
  /** Referral free months (ENG-695): a referred person's first paid invoice gives them their 2nd month and the inviter 1 month free, at most this many paid referrals per inviter (default 3). */
  referralMonthsMax: { kind: "count", env: "REFERRAL_MONTHS_MAX" },
  /** Whether the inviter earns a free month when a referred buyer takes the 50%-off promo path (ENG-932; default false). */
  referralInviterOnPromoPath: { kind: "flag", env: "REFERRAL_INVITER_ON_PROMO_PATH" },
  /** Try dl with no sign-in (ENG-706): POST /v1/try-keys issues unclaimed keys and try keys serve; default off. */
  tryKeyOn: { kind: "flag", env: "TRY_KEY_ON" },
  /** Real tokens (95.5% caching applied) one unclaimed try key may use in total (default 1M; enforced as counted too). */
  tryKeyRealTokens: { kind: "tokens", env: "TRY_KEY_REAL_TOKENS" },
  /** Hours an unclaimed try key lives from issue (default 24). */
  tryKeyHours: { kind: "count", env: "TRY_KEY_HOURS" },
  /** Provider cost, USD, across every unclaimed try key in one UTC day (default 20). */
  tryKeyDailyUsd: { kind: "amount", env: "TRY_KEY_DAILY_USD" },
  /** Unclaimed try keys one network (IP prefix) may be issued in a rolling 24h (default 5). */
  tryKeyPerIp: { kind: "count", env: "TRY_KEY_PER_IP" },
  /** Unclaimed try keys one device id may be issued in a rolling 24h (default 2). */
  tryKeyPerDevice: { kind: "count", env: "TRY_KEY_PER_DEVICE" },
  /** Networks refused the free try, on top of the built-in datacenter check: IPv4 addresses or CIDR prefixes (default none). */
  tryKeyBlockedIps: { kind: "cidrs", env: "TRY_KEY_BLOCKED_IPS" },
  /** Try-key device ids or names that are our own test checks (default none): counted apart from real users on GET /admin/try-keys?since=&until= (ENG-723). */
  tryKeyInternalDevices: { kind: "labels", env: "TRY_KEY_INTERNAL_DEVICES" },
  /** The GPT-6 launch bonus for paying accounts (gpt6-bonus.ts); default off. */
  gpt6Bonus: { kind: "flag", env: "GPT6_BONUS" },
  /** The bonus a paying account gets a week, USD of GPT-6.1 Sol usage (default 2). */
  gpt6BonusWeeklyUsd: { kind: "amount", env: "GPT6_BONUS_WEEKLY_USD" },
  /** When the bonus ends for everyone (default 2027-02-01T00:00:00Z, i.e. through 31 Jan). */
  gpt6BonusEndsAt: { kind: "instant", env: "GPT6_BONUS_ENDS_AT" },
  /** Hours after the first payment before the bonus starts (default 0). */
  gpt6BonusDelayHours: { kind: "count", env: "GPT6_BONUS_DELAY_HOURS" },
  /** The most output tokens one bonus request may ask for (default 16384). */
  gpt6BonusMaxOutputTokens: { kind: "tokens", env: "GPT6_BONUS_MAX_OUTPUT_TOKENS" },
  /** Projected Autopilot GPT-6 spend a week for the bonus grant check, USD; "none": this week's measured OpenAI run rate. */
  gpt6BonusRunRateUsdPerWeek: { kind: "usd", env: "GPT6_BONUS_RUN_RATE_USD_PER_WEEK" },
  /** The token allocator (allocator.ts): "on" or "off". */
  allocator: { kind: "allocatorMode", env: "ALLOCATOR" },
  /** Every account's weekly start grant while the allocator is on; never lowers a higher allowance. */
  allocatorStartTokens: { kind: "tokens", env: "ALLOCATOR_START_TOKENS" },
  /** The share of the week's allowance, 0 to 1, that starts an allocator decision. */
  allocatorTriggerShare: { kind: "weight", env: "ALLOCATOR_TRIGGER_SHARE" },
  /** Milliseconds to wait for the allocator's answer. */
  allocatorTimeoutMs: { kind: "count", env: "ALLOCATOR_TIMEOUT_MS" },
  /** The one-time weekly grace, as a share of the allowance, when the allocator is down or failed. */
  allocatorGraceShare: { kind: "weight", env: "ALLOCATOR_GRACE_SHARE" },
  /**
   * ENG-802: when the dl-test timer last pushed prod's settings to the staging Worker (Unix ms;
   * staging only). The CI staging job refuses to smoke a Worker whose marker is older than 15
   * minutes. Never copied from prod.
   */
  stagingSeededAt: { kind: "instant" },
} as const;

export type RuntimeKey = keyof typeof RUNTIME_SETTINGS;
type Setting = (typeof RUNTIME_SETTINGS)[RuntimeKey];
type Kind = Setting["kind"];

/** A stored override: a number, a boolean, null for "no cap" (USD caps only), a list, a word or an object. */
export type OverrideValue = number | boolean | null | string | string[] | number[] | Record<string, number> | Record<string, string> | Array<Record<string, number | string>>;

/**
 * Other names for settings: the generic provider names of OpenAI's and Luminal's credit settings.
 * An update under an alias changes the setting it names; the admin view shows both.
 */
export const ALIASES: Readonly<Record<string, RuntimeKey>> = {
  "providerCredit.openai": "openaiCreditUsd",
  "providerWeeklyCredit.openai": "openaiWeeklyCreditUsd",
  "providerCredit.luminal": "luminalCreditUsd",
  "providerWeeklyCredit.luminal": "luminalWeeklyCreditUsd",
  // ENG-785: the old 1017-named DeepSeek settings, kept so admin updates and stored overrides
  // under the old names still apply to the 1214 settings.
  "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017": "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214",
  "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017": "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214",
  "percent.force.openrelay.deepseek-v4.1-flash-1017": "percent.force.openrelay.deepseek-v4.1-flash-1214",
  "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1017": "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214",
  "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1017": "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214",
  "percent.force.deepinfra.deepseek-v4.1-flash-1017": "percent.force.deepinfra.deepseek-v4.1-flash-1214",
  "luminalShortPromptPercent.deepseek-v4.1-flash-1017": "luminalShortPromptPercent.deepseek-v4.1-flash-1214",
  // ENG-1152: Autoloops is an ordinary first-choice upstream now, so its 1017-named share and
  // force keys apply to the 1214 settings the routing reads.
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1017": "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214",
  "percent.force.autoloops.deepseek-v4.1-flash-1017": "percent.force.autoloops.deepseek-v4.1-flash-1214",
};
export type Overrides = Partial<Record<RuntimeKey, OverrideValue>>;

/** One change: `value` undefined clears the override. */
export interface SettingChange {
  key: RuntimeKey;
  value: OverrideValue | undefined;
}

const MAX_TOKENS = 10_000_000_000;
const MAX_COUNT = 1_000_000;
const MAX_USD = 1_000_000;

export function isRuntimeKey(key: string): key is RuntimeKey {
  return Object.prototype.hasOwnProperty.call(RUNTIME_SETTINGS, key);
}

/** The value for `kind`, or "invalid". Accepts what the admin API takes. */
export function validateValue(setting: Pick<Setting, "kind">, value: unknown): OverrideValue | "invalid" {
  switch (setting.kind) {
    case "tokens":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKENS ? value : "invalid";
    case "count":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT ? value : "invalid";
    case "keepDays":
      return isKeepDays(value) ? value : "invalid";
    case "usd":
      if (value === null || (typeof value === "string" && ["none", "off"].includes(value.toLowerCase()))) return null;
      return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_USD ? value : "invalid";
    case "flag":
      return typeof value === "boolean" ? value : "invalid";
    case "paymentReviewAuto":
      return value === "off" || value === "shadow" || value === "on" ? value : "invalid";
    case "weight":
      return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : "invalid";
    case "packs":
      return Array.isArray(value) && value.every(isTopupPack) && new Set(value.map((pack) => (pack as { id: string }).id)).size === value.length ? (value as unknown as Array<Record<string, number | string>>) : "invalid";
    case "emails":
      return Array.isArray(value) && value.length <= 500 && value.every(isEmailBlocklistEntry) ? value.map((v) => v.trim().toLowerCase()) : "invalid";
    case "domains":
      return Array.isArray(value) && value.length <= 500 && value.every(isCheckoutBlockedDomain) ? cleanDomainList(value) : "invalid";
    case "hosts":
      return Array.isArray(value) && value.length <= 500 && value.every((entry) => typeof entry === "string" && entry === entry.trim().toLowerCase() && isCustomApiHost(entry)) ? [...new Set(value)] : "invalid";
    case "slugs":
      return Array.isArray(value) && isProviderSlugList(value) ? value.map((slug) => slug.toLowerCase()) : "invalid";
    case "quantizations":
      return Array.isArray(value) && isQuantizationList(value) ? [...value] : "invalid";
    case "dataCollection":
      return value === "allow" || value === "deny" ? value : "invalid";
    case "minutes":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_HOST_COOLDOWN_MINUTES ? value : "invalid";
    case "upstream":
      return typeof value === "string" && (UPSTREAMS as readonly string[]).includes(value) ? value : "invalid";
    case "amount":
      return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_USD ? value : "invalid";
    case "cidrs":
      if (!Array.isArray(value) || value.length > 500) return "invalid";
      return value.every((entry) => typeof entry === "string" && isIpRule(entry)) ? value.map((entry) => (entry as string).trim()) : "invalid";
    case "labels":
      if (!Array.isArray(value) || value.length > 500) return "invalid";
      return value.every((entry) => isInternalDeviceEntry(entry)) ? [...new Set(value.map((entry) => (entry as string).trim().toLowerCase()))] : "invalid";
    case "multiplier":
      return typeof value === "number" && Number.isFinite(value) && value >= PRO_MULTIPLIER_MIN && value <= PRO_MULTIPLIER_MAX ? value : "invalid";
    case "seconds":
      return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_FIRST_BYTE_TIMEOUT_SECONDS ? value : "invalid";
    case "alertMode":
      return typeof value === "string" && (ACCESS_REQUEST_ALERT_MODES as readonly string[]).includes(value) ? value : "invalid";
    case "guardMode":
      return typeof value === "string" && (GUARD_MODES as readonly string[]).includes(value) ? value : "invalid";
    case "gpt6Clients":
      return typeof value === "string" && (GPT6_CLIENTS as readonly string[]).includes(value) ? value : "invalid";
    case "moderationMode":
      return typeof value === "string" && (MODERATION_MODES as readonly string[]).includes(value) ? value : "invalid";
    case "emailProvider":
      return typeof value === "string" && (BROADCAST_EMAIL_PROVIDERS as readonly string[]).includes(value) ? value : "invalid";
    case "freePlanMode":
      return typeof value === "string" && (FREE_PLAN_MODES as readonly string[]).includes(value) ? value : "invalid";
    case "allocatorMode":
      return typeof value === "string" && (ALLOCATOR_MODES as readonly string[]).includes(value) ? value : "invalid";
    case "costGuardMode":
      return typeof value === "string" && (COST_GUARD_MODES as readonly string[]).includes(value) ? value : "invalid";
    case "guardModeByPlan": {
      // ENG-631: a plain object of standard plan to mode, e.g. {"lite": "enforce"}; any other plan
      // or mode is rejected rather than silently stored.
      if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
      const out: Record<string, string> = {};
      for (const [plan, mode] of Object.entries(value as Record<string, unknown>)) {
        if (!(STANDARD_PLANS as readonly string[]).includes(plan)) return "invalid";
        if (typeof mode !== "string" || !(COST_GUARD_MODES as readonly string[]).includes(mode)) return "invalid";
        out[plan as StandardPlan] = mode;
      }
      return out;
    }
    case "people":
      return Array.isArray(value) && value.length <= 500 && value.every(isAllowlistEntry) ? value.map((v) => v.trim().toLowerCase()) : "invalid";
    case "providerStatus":
      return typeof value === "string" && (PROVIDER_STATUSES as readonly string[]).includes(value) ? value : "invalid";
    case "providerPlans":
      return typeof value === "string" && (PROVIDER_PLANS as readonly string[]).includes(value) ? value : "invalid";
    case "models": {
      if (!Array.isArray(value)) return "invalid";
      // ENG-785: the old Standard DeepSeek id is a hidden alias of the 1214 model.
      const normalized = value.map((entry) => (typeof entry === "string" ? canonicalModelId(entry) : entry));
      return isRegistryModelList(normalized) ? normalized : "invalid";
    }
    case "providers": {
      if (!Array.isArray(value) || value.length > 50) return "invalid";
      const ids = value.map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : entry));
      return ids.every((entry) => typeof entry === "string" && isProviderId(entry)) ? [...new Set(ids as string[])] : "invalid";
    }
    case "githubIds": {
      if (!Array.isArray(value) || value.length > 500) return "invalid";
      const ids = value.map((v) => (typeof v === "string" && /^\d{1,16}$/.test(v.trim()) ? Number(v.trim()) : v));
      return ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0) ? [...new Set(ids as number[])] : "invalid";
    }
    case "couponId":
      if (value === null || (typeof value === "string" && ["none", "off"].includes(value.toLowerCase()))) return null;
      return typeof value === "string" && COUPON_ID.test(value) ? value : "invalid";
    case "firstChoicePercent":
      return isFirstChoicePercent(value) ? value : "invalid";
    case "percentForce":
      if (value === null || value === false || (typeof value === "string" && ["false", "off", "none", ""].includes(value.toLowerCase()))) return null;
      if (value === true || (typeof value === "string" && value.toLowerCase() === "true")) return true;
      return "invalid";
    case "percent":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 100 ? value : "invalid";
    case "trialDays":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_TRIAL_DAYS ? value : "invalid";
    case "label":
      return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 80 ? value.trim() : "invalid";
    case "instant": {
      // Stored as Unix ms; "none" (null) turns it off whatever the env says.
      const parsed = parseInstant(value);
      return parsed === "invalid" ? "invalid" : (parsed ?? null);
    }
    case "accountInstants": {
      // A plain object of numeric account id to a moment (Unix ms), e.g. {"1158749342438678": "2027-01-05T19:33:00Z"}.
      if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
      const out: Record<string, number> = {};
      for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
        if (!/^[1-9][0-9]*$/.test(key) || String(Number(key)) !== key) return "invalid";
        const ms = parseInstant(at);
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "invalid";
        out[key] = ms;
      }
      return out;
    }
    case "holidayBoost": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (keys.length !== 3 || !keys.includes("startAt") || !keys.includes("endAt") || !keys.includes("multiplier")) return "invalid";
      const startAt = parseInstant(obj.startAt);
      const endAt = parseInstant(obj.endAt);
      if (typeof startAt !== "number" || !Number.isFinite(startAt)) return "invalid";
      if (typeof endAt !== "number" || !Number.isFinite(endAt)) return "invalid";
      const multiplier = obj.multiplier;
      if (typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier < 1 || multiplier > 10) return "invalid";
      if (!(endAt > startAt)) return "invalid";
      return { startAt, endAt, multiplier };
    }
  }
}

const RULES: Record<Kind, string> = {
  tokens: `a whole number of tokens, 0 to ${MAX_TOKENS}`,
  count: `a whole number, 0 to ${MAX_COUNT}`,
  keepDays: `a whole number of days, ${RAW_LOG_MIN_KEEP_DAYS} to ${RAW_LOG_MAX_KEEP_DAYS}`,
  usd: `a number of dollars, 0 to ${MAX_USD}, or "none" for no cap`,
  flag: "true or false",
  paymentReviewAuto: '"off", "shadow" or "on"',
  packs: "a JSON array of {id, usd, realDeepseekTokens, days} with unique ids, or [] for none",
  weight: "a number from 0 to 1",
  emails: 'a list of up to 500 inboxes or domains, e.g. ["name@gmail.com", "@example.com"], or [] for none',
  domains: 'a list of up to 500 bare hostnames, e.g. ["kryzenteam.com"], or [] for none',
  hosts: 'a list of up to 500 lowercased hostnames (letters, digits, "." and "-"), e.g. ["api.example.com"], or [] for none',
  slugs: 'a list of up to 10 OpenRouter provider slugs, e.g. ["deepinfra", "novita"], or [] for none',
  quantizations: 'a list of OpenRouter quantization levels, e.g. ["fp8", "bf16"], or [] for no filter',
  dataCollection: '"deny" or "allow"',
  minutes: `a whole number of minutes, 0 to ${MAX_HOST_COOLDOWN_MINUTES} (0 turns it off)`,
  upstream: '"openai", "luminal" or "openrouter"',
  amount: `a number of dollars, 0 to ${MAX_USD}`,
  cidrs: 'a list of up to 500 IPv4 addresses or CIDR prefixes, e.g. ["203.0.113.0/24"], or [] for none',
  labels: 'a list of up to 500 short labels (letters, digits, ".", "_" or "-"), e.g. ["kai-warp-check"], or [] for none',
  multiplier: `a number from ${PRO_MULTIPLIER_MIN} to ${PRO_MULTIPLIER_MAX}`,
  seconds: `a number of seconds, more than 0 and at most ${MAX_FIRST_BYTE_TIMEOUT_SECONDS}`,
  alertMode: '"each", "daily" or "off"',
  guardMode: '"enforce" or "off"',
  gpt6Clients: '"autopilot" (GPT-6 in Autopilot only) or "all" (every coding agent)',
  moderationMode: '"enforce", "shadow" or "off"',
  allocatorMode: '"on" or "off"',
  costGuardMode: '"off", "observe" or "enforce"',
  guardModeByPlan: 'an object of plan to mode, e.g. {"lite": "enforce"}, or {} for the global mode on every plan',
  freePlanMode: '"on" or "off"',
  emailProvider: '"resend" or "cloudflare"',
  people: 'a list of up to 500 GitHub logins or numeric ids, e.g. ["octocat", "12345"], or [] for none',
  providerStatus: '"on" or "paused"',
  providerPlans: '"pro" (dl Pro and admins only) or "all"',
  models: 'a list of the provider\'s model ids, e.g. ["moonshotai/kimi-k3.1-pro"], or [] for none',
  providers: 'a list of provider ids, e.g. ["inferact", "relace"], or [] for none',
  githubIds: 'a list of up to 500 numeric GitHub ids, e.g. [12345, 67890], or [] for none',
  couponId: 'a Stripe coupon id (letters, digits, - and _), or "none" to turn the offer off',
  percent: 'a whole percent, 1 to 100',
  firstChoicePercent: "a whole percent, 0 to 100 (the share of people served by that provider first)",
  percentForce: "true to force a share above the 10% canary cap, or null to clear the force",
  trialDays: `a whole number of days, 1 to ${MAX_TRIAL_DAYS}`,
  label: 'a line of text, 1 to 80 characters',
  instant: 'an ISO time with its zone, e.g. "2026-11-20T00:00:00Z", Unix ms, or "none" to turn it off',
  accountInstants: 'an object of numeric account ids to an ISO time or Unix ms, e.g. {"1158749342438678": "2027-01-05T19:33:00Z"}',
  holidayBoost: 'an object {"startAt": ISO time, "endAt": ISO time, "multiplier": 1-10}, e.g. {"startAt": "2026-12-24T16:00:00Z", "endAt": "2027-01-01T16:00:00Z", "multiplier": 2}, or null to clear',
};

/**
 * Parses an admin update body. `null` clears an override; anything else must be valid for its
 * setting. Unknown names are refused so a typo can't silently do nothing.
 */
export function parseSettingsUpdate(body: Record<string, unknown>): { changes: SettingChange[] } | { error: string } {
  const entries = Object.entries(body);
  if (entries.length === 0) return { error: `Send one or more of ${Object.keys(RUNTIME_SETTINGS).join(", ")}.` };
  const changes: SettingChange[] = [];
  for (const [name, raw] of entries) {
    const key = ALIASES[name] ?? name;
    if (!isRuntimeKey(key)) return { error: `"${key}" isn't a runtime setting. Use ${Object.keys(RUNTIME_SETTINGS).join(", ")}.` };
    if (raw === null) {
      changes.push({ key, value: undefined });
      continue;
    }
    const kind = RUNTIME_SETTINGS[key].kind;
    const value = validateValue(RUNTIME_SETTINGS[key], raw);
    if (value === "invalid") return { error: `${key} must be ${RULES[kind]} (or null to go back to the env value).` };
    changes.push({ key, value });
  }
  return { changes };
}

/** Overrides read back from storage; anything that no longer validates is ignored. */
export function readOverrides(stored: Array<{ key: string; value: string }>): Overrides {
  const out: Overrides = {};
  for (const row of stored) {
    if (!row.key.startsWith("override:")) continue;
    const storedKey = row.key.slice("override:".length);
    // ENG-785: a stored override under an old alias applies to its canonical setting.
    const key = ALIASES[storedKey] ?? storedKey;
    if (!isRuntimeKey(key)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      continue;
    }
    const value = validateValue(RUNTIME_SETTINGS[key], parsed);
    if (value !== "invalid") out[key] = value;
    // A keep override stored before the cap (0, "keep everything", or over the most) keeps the most.
    else if (RUNTIME_SETTINGS[key].kind === "keepDays" && legacyKeepDays(parsed) !== undefined) out[key] = legacyKeepDays(parsed)!;
  }
  return out;
}

/** The config with overrides applied. */
export function applyOverrides<T extends Partial<FreeConfig>>(config: T, overrides: Overrides): T {
  const next: T = { ...config };
  for (const [key, value] of Object.entries(overrides) as Array<[RuntimeKey, OverrideValue]>) {
    if (!(key in config)) continue;
    switch (RUNTIME_SETTINGS[key].kind) {
      case "usd":
      case "instant":
      case "couponId":
        (next as unknown as Record<string, unknown>)[key] = value === null ? undefined : value;
        break;
      case "holidayBoost":
        (next as unknown as Record<string, unknown>)[key] = value;
        break;
      case "models":
        (next as unknown as Record<string, unknown>)[key] = Array.isArray(value)
          ? value.map((entry) => (typeof entry === "string" ? canonicalModelId(entry) : entry))
          : value;
        break;
      default:
        (next as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

/** The runtime settings of a config, as the admin API shows them (no secrets). */
export function settingsView(config: FreeConfig): Record<RuntimeKey, OverrideValue> {
  const out = {} as Record<RuntimeKey, OverrideValue>;
  const read = (key: RuntimeKey): OverrideValue => {
    const value = (config as unknown as Record<string, unknown>)[key];
    if (value === undefined) return null;
    if (Array.isArray(value)) return [...value] as OverrideValue;
    if (typeof value === "object" && value !== null) return { ...(value as Record<string, number>) };
    return value as OverrideValue;
  };
  for (const key of Object.keys(RUNTIME_SETTINGS) as RuntimeKey[]) out[key] = read(key);
  for (const [alias, key] of Object.entries(ALIASES)) (out as Record<string, OverrideValue>)[alias] = read(key);
  return out;
}
