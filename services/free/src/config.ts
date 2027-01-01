/**
 * The free tier's configuration, read from `env` only. Secrets (the OpenRouter key, the
 * GitHub OAuth app, the token signing key) are required; the knobs have defaults that match
 * the owner's decisions in installer#78.
 */

import { ALLOCATOR_MODES, type AllocatorMode } from "./allocator.js";
import { detectionRulesFrom, type DetectionRules, type DetectionRulesStatus, type ThresholdKey } from "./detection-rules.js";
import { DEFAULT_WEB_API_URL, DEFAULT_WEB_SIGNUP_URL } from "./web-signup.js";
import { invalidProviderStatusMessage, isFirstChoicePercent, isProviderId, isRegistryModelList, PROVIDER_PLANS, PROVIDER_STATUSES, REGISTRY_DEFAULTS, type ProviderId, type ProviderPlans, type ProviderStatus, type RegistrySettingsConfig } from "./providers.js";
import { canonicalModelId } from "./models.js";
import { cleanDomainList } from "./checkout-guards.js";
import { FULL_PRECISION, isProviderSlugList, isQuantizationList, splitList, type DataCollection, type Quantization } from "./routing.js";

import { PLAN_COST_DEFAULTS, PLAN_COST_ENV, PLAN_DEFAULTS, PLAN_SETTING_ENV, type HolidayBoostConfig, type PlanCostKey, type PlanSettingsConfig, type StandardPlan } from "./plans.js";
import { GPT6_BONUS_DEFAULTS, type Gpt6BonusSettingsConfig } from "./gpt6-bonus.js";
import { FREE_ENDS_AT } from "./plan-limits.js";
import { PROMO_DEFAULTS, REFUND_WINDOW_HOURS, type PromoSettingsConfig } from "./plan-prices.js";
import { MAX_TRIAL_DAYS, TRIAL_DEFAULTS, type TrialSettingsConfig } from "./trials.js";
import { FREE_PLAN_DEFAULTS, FREE_PLAN_MODES, type FreePlanMode, type FreePlanSettingsConfig } from "./free-plan.js";
import { BROADCAST_EMAIL_PROVIDERS, EMAIL_BUDGET_DEFAULTS, type BroadcastEmailProvider, type EmailBudgetSettingsConfig } from "./email-budget.js";
import { isTopupPack, TOPUP_PACK_DEFAULTS, type TopupPack } from "./topup-pack.js";
import { teamTiersFrom, type TeamTiersConfig } from "./team-plans.js";
import { TRY_KEY_DEFAULTS, isInternalDeviceEntry, parseIpRules, type TryKeySettingsConfig } from "./try-key.js";

export class ConfigError extends Error {}

export interface FreeConfig extends RegistrySettingsConfig, PlanSettingsConfig, Gpt6BonusSettingsConfig, EmailBudgetSettingsConfig, PromoSettingsConfig, TrialSettingsConfig, FreePlanSettingsConfig, TryKeySettingsConfig {
  /** Paid plans on (PAID_PLANS, default off until launch; also a runtime setting): see plans.ts. */
  paidPlans: boolean;
  /**
   * dl.new's refund window (REFUND_WINDOW_HOURS, default 24; also a runtime setting): a full refund
   * of the first payment within this many hours of it, if no plan model's weekly limit is reached.
   */
  refundWindowHours: number;
  /** The plan Checkout requires the terms consent with the withdrawal waiver (CHECKOUT_TERMS_CONSENT, default on; also a runtime setting). */
  checkoutTermsConsent: boolean;
  /**
   * The DeepSeek top-up packs on sale (TOPUP_PACKS, a JSON array; ENG-366): each {id, usd,
   * realDeepseekTokens, days}. The default is the $20 ds-1b pack. Adding the $5 pack is a config
   * change; an empty list turns the pack off.
   */
  topupPacks: readonly TopupPack[];
  /** The team tiers' prices and per-seat weekly allowances (ENG-189), from TEAM_TIERS. */
  teamTiers: TeamTiersConfig;
  /**
   * When free tokens end for non-paying accounts (FREE_ENDS_AT, default Tue 8 Dec 2026 00:00 UTC;
   * Unix ms here; also a runtime setting): after it their requests get 402 plan_required. Paying
   * accounts and admins are unaffected. Undefined ("none"): free tokens never end.
   */
  freeEndsAt: number | undefined;
  /**
   * GitHub ids exempt from the end of free tokens (FREE_FOREVER, comma-separated; also a runtime
   * setting; default none): past `freeEndsAt` they keep their free allowance and level as before.
   * Moderation, caps, suspensions and blocks still apply.
   */
  freeForever: readonly number[];
  /**
   * Invite-only pilot sign-up (PILOT_SIGNUP, default off; also a runtime setting): a listed email
   * signs in with Google or an email code and gets a Free account, with no plan picker or card.
   */
  pilotSignup: boolean;
  /** The addresses the pilot sign-up lets in (PILOT_EMAILS, comma-separated; an entry starting with "@" matches that domain). */
  pilotEmails: string[];
  /**
   * End-to-end tests' addresses (E2E_ALLOWLIST, comma-separated): `POST /admin/e2e/login-code` and
   * `/admin/e2e/plan` answer for these only, and 404 for everything while the list is empty. An
   * entry starting with "@" matches that domain, like PILOT_EMAILS.
   */
  e2eAllowlist: string[];
  /**
   * Staging-only capture of sign-in code emails (SIGNIN_EMAIL_CAPTURE): configured only when
   * SITE_BASE_URL is exactly https://staging.dl.new.
   */
  signinEmailCapture: boolean;
  /** Optional: without it the service never calls OpenRouter (Luminal serves, or nothing does). */
  openRouterApiKey: string | undefined;
  githubClientId: string;
  githubClientSecret: string;
  /**
   * "Continue with Google" on dl.new (google.ts): the OAuth client's id and secret
   * (GOOGLE_CLIENT_ID, secret GOOGLE_CLIENT_SECRET). Both or it's off: /web/auth/google is a 404
   * and /web/plans says `signIn.google: false`, so the pages hide the button.
   */
  google: { clientId: string; clientSecret: string } | undefined;
  tokenSigningKey: string;
  /** GitHub numeric ids that may call the admin endpoints and skip the invite step. */
  adminGithubIds: ReadonlySet<number>;
  weeklyTokens: number;
  /**
   * The new-user trial's cutoff (TRIAL_CUTOFF, an ISO time or Unix ms; Unix ms here). Accounts
   * admitted at or after it get a one-time trial of `trialTokens` instead of the weekly free
   * allowance forever; accounts admitted before it keep the weekly free allowance (grandfathered).
   * Admins are never on trial. Undefined (the default): no trial for anyone.
   */
  trialCutoff: number | undefined;
  /** The one-time trial's tokens (TRIAL_TOKENS), counted as prompt (cached included) plus completion. */
  trialTokens: number;
  /**
   * Non-admin people at most while admission is invite-only. With open admission there is no
   * cap: the queue keeps spend inside the weekly budget instead (see queue.ts).
   */
  maxActiveUsers: number;
  /** USD across everyone but admins, this week. Undefined means no weekly stop. */
  globalWeeklyUsdCap: number | undefined;
  /** USD across everyone but admins, for the whole experiment. Undefined means no total stop. */
  globalTotalUsdCap: number | undefined;
  /**
   * A Full person's weekly GPT-6 budget (every GPT-6 model): their GPT-6 week ends at a pool's
   * tokens or at this much real cost, whichever comes first. DeepSeek has its own budget,
   * `deepseekWeeklyUsdCap`: it is much cheaper per token, so there is far more of it.
   */
  perPersonWeeklyUsdCap: number | undefined;
  /**
   * A Full person's weekly DeepSeek budget (DEEPSEEK_WEEKLY_USD_CAP). DeepSeek has no token cap,
   * so this is its only per-person limit. A personal cap (an admin's grant) applies to GPT-6;
   * DeepSeek then gets the larger of the personal cap and this.
   */
  deepseekWeeklyUsdCap: number | undefined;
  /**
   * The personal weekly dollar cap an admin's grant gives (GRANT_WEEKLY_USD_CAP): the Tools tab's
   * "Give free tokens", POST /admin/grant and granting a /request. A grant never lowers a higher
   * personal cap. Undefined or 0: a grant only sets Full, with no personal cap.
   */
  grantWeeklyUsdCap: number | undefined;
  /** GitHub accounts younger than this need an invite code even when admission is open. */
  minGithubAccountAgeDays: number;
  /** Full access needs an account at least this old (FULL_MIN_ACCOUNT_AGE_DAYS). */
  fullMinAccountAgeDays: number;
  /** ... and at least this many public repositories (FULL_MIN_PUBLIC_REPOS) ... */
  fullMinPublicRepos: number;
  /** ... or this many contributions in the last year (FULL_MIN_CONTRIBUTIONS). */
  fullMinContributions: number;
  /**
   * Additional account signals for Full (admission.ts `levelChecks`); the real values are set
   * in the private admin settings. Full needs the public bar and at least one fewer than this
   * many signals (HUMAN_SIGNALS_NEEDED); without the public bar, no number of them gives Full.
   */
  humanSignalsNeeded: number;
  /** Weeks with a contribution in the last year (MIN_ACTIVE_WEEKS). */
  minActiveWeeks: number;
  /** Age of the oldest owned non-fork repository (MIN_REPO_AGE_DAYS). */
  minRepoAgeDays: number;
  /** Accounts followed plus repositories starred (MIN_SOCIAL). */
  minSocial: number;
  /** Followers (MIN_FOLLOWERS). */
  minFollowers: number;
  /** Days either side of an account's creation that count as one batch (BATCH_WINDOW_DAYS). */
  batchWindowDays: number;
  /** Signed-up accounts in that window that make a batch, for accounts younger than the public bar's age; 0 turns it off (BATCH_SIZE). */
  batchSize: number;
  /**
   * Scales the batch threshold with sign-up volume: a creation window needs this many times the
   * average window's peers (and never fewer than `batchSize`); 0 keeps the fixed `batchSize`
   * (BATCH_DENSITY_FACTOR; admission.ts batchThreshold).
   */
  batchDensityFactor: number;
  /** A Starter account's weekly tokens (STARTER_WEEKLY_TOKENS), of every model. 0: no free tokens. */
  starterWeeklyTokens: number;
  /** A Starter account's weekly dollar cap (STARTER_WEEKLY_USD_CAP); undefined: tokens only. */
  starterWeeklyUsdCap: number | undefined;
  /** A Starter account's weekly DeepSeek budget (STARTER_DEEPSEEK_WEEKLY_USD_CAP); `starterWeeklyUsdCap` is its GPT-6 one. */
  starterDeepseekWeeklyUsdCap: number | undefined;
  /** The basic level (admission.ts BasicRule) needs an account at least this old (BASIC_MIN_ACCOUNT_AGE_DAYS). */
  basicMinAccountAgeDays: number;
  /** A basic account's weekly tokens, of every model (BASIC_WEEKLY_TOKENS); 0 turns the level off. */
  basicWeeklyTokens: number;
  /** A basic account's weekly dollar cap (BASIC_WEEKLY_USD_CAP); undefined: tokens only. */
  basicWeeklyUsdCap: number | undefined;
  /** A basic account's weekly DeepSeek budget (BASIC_DEEPSEEK_WEEKLY_USD_CAP); `basicWeeklyUsdCap` is its GPT-6 one. */
  basicDeepseekWeeklyUsdCap: number | undefined;
  /** New sign-ins one network gets a day before the rest are Starter (NETWORK_SIGNUPS_PER_DAY). */
  networkSignupsPerDay: number;
  /** Inboxes (`name@domain`) and domains (`@domain`) that can't sign up (BLOCKED_EMAILS, comma-separated). */
  blockedEmails: string[];
  /** ENG-1135: throwaway email domains refused at Checkout (CHECKOUT_BLOCKED_DOMAINS, comma-separated bare hostnames). */
  checkoutBlockedDomains: string[];
  /** New accounts a day from one company or custom email domain; public providers are exempt (DOMAIN_SIGNUPS_PER_DAY). */
  domainSignupsPerDay: number;
  /**
   * Past `domainSignupsPerDay`, refuse the sign-up (the old rule) instead of placing a new account
   * below Full at Starter, like the network limit does (DOMAIN_LIMIT_REFUSE; default off).
   */
  domainLimitRefuse: boolean;
  /**
   * Open admission: GitHub accounts at least `minGithubAccountAgeDays` old get in without an
   * invite code (still within `maxActiveUsers`). Off by default: invite-only for everyone.
   */
  openAdmission: boolean;
  /**
   * ENG-281: a paid plan's DeepSeek, Hy4 and GLM share one weekly budget at fixed rates
   * (DeepSeek 1x, Hy4 0.667x, GLM 3.33x), instead of each model's allowance stacking. The
   * budget's size is the planBudget setting, not the DeepSeek allowance (ENG-334). Kimi K3.1 is
   * outside it, its own weekly allowance (ENG-310). On by default; off restores the per-model
   * allowances only (the ENG-287 launch behaviour) without a release.
   */
  planBudgetOn: boolean;
  /** ENG-1012: time-boxed multiplier on paid plans' weekly caps (runtime setting, default off/null). */
  holidayBoost: HolidayBoostConfig | null;
  /**
   * ENG-317: the weekly real-token guard on the standard plans. "off" (no guard), "observe" (serve
   * and count the requests it would have stopped; the default) or "enforce" (refuse them). The
   * cap itself is planCost.<plan>, real DeepSeek tokens a week.
   */
  planCostGuard: CostGuardMode;
  /**
   * ENG-631: a standard plan's own guard mode, overriding planCostGuard for that plan only. Empty
   * by default, so every plan keeps the global mode. Set via /admin/config, e.g.
   * {"lite": "enforce"}: Lite then refuses at planCost.lite whatever the cache share, and the
   * other plans are untouched.
   */
  planCostGuardByPlan: Partial<Record<StandardPlan, CostGuardMode>>;
  /** ENG-514: the Plus/Max no-weekly-DeepSeek-cap test, on/off (runtime setting; default off). */
  deepseekUncappedTest: boolean;
  /**
   * ENG-331: accounts (numeric id as a string) that get per-model weekly caps instead of the
   * shared budget until their moment (Unix ms). Set via /admin/config; empty by default.
   */
  planStackedUntil: Record<string, number>;
  /**
   * New accounts need some real GitHub activity to get in without an invite code: at least one
   * public repository, or at least one contribution in the last year. Accounts without either
   * are treated like accounts that are too new. If GitHub can't answer, the check passes.
   */
  requireGithubActivity: boolean;
  /** Kept for compatibility: false sets the cached-token weight to 0 unless CACHED_TOKEN_WEIGHT is set. */
  countCachedTokens: boolean;
  /**
   * How much one cached prompt token counts against the weekly token allowance, relative to
   * an uncached one. The USD caps always use the real reported cost.
   */
  cachedTokenWeight: number;
  /**
   * OpenRouter hosts to try first, as provider slugs (OPENROUTER_PROVIDER_ORDER, comma-separated).
   * Empty (the default) means no pinned host: the cheapest host that passes the filters first.
   */
  openRouterProviderOrder: readonly string[];
  /** Hosts allowed by precision (OPENROUTER_QUANTIZATIONS). Default: native FP8 and wider. Empty means no filter. */
  openRouterQuantizations: readonly Quantization[];
  /** `deny` (default) keeps only hosts that neither train on nor store prompts (OPENROUTER_DATA_COLLECTION). */
  openRouterDataCollection: DataCollection;
  /**
   * How long an OpenRouter host that just failed a request is skipped, in minutes
   * (OPENROUTER_HOST_COOLDOWN_MINUTES). 0 turns host avoidance off.
   */
  openRouterHostCooldownMinutes: number;
  /**
   * The queue starts when this week's free spend reaches this share of the weekly cap
   * (QUEUE_THRESHOLD, 0 to 1). Each Monday, the queue is admitted up to the same share.
   */
  queueThreshold: number;
  /** Places a queued person moves up for each referred friend who became weekly active (QUEUE_REFERRAL_PLACES). */
  queueReferralPlaces: number;
  /** Tokens a week each side of an active referral gets (REFERRAL_BONUS_TOKENS). */
  referralBonusTokens: number;
  /** The most referral bonus one person gets a week (REFERRAL_BONUS_CAP). */
  referralBonusCap: number;
  /** Referral links are this plus the code (REFERRAL_LINK_BASE). */
  referralLinkBase: string;
  /** What the paid plans are, for `/v1/me` and the 402 refusals. */
  offers: Offers;
  /** Where spend and health alerts go (ALERT_WEBHOOK_URL): Discord, Slack or Telegram. */
  alertWebhookUrl: string | undefined;
  /** ALERT_WEBHOOK_KIND: auto (from the URL), discord, slack or telegram. */
  alertWebhookKind: AlertKind;
  /** Where alert email goes (ALERT_EMAIL_TO); needs the ALERT_EMAIL send_email binding. */
  alertEmailTo: string | undefined;
  /** An extra address feedback email also goes to (FEEDBACK_EMAIL_TO); ALERT_EMAIL_TO always gets it. */
  feedbackEmailTo: string | undefined;
  /** The alert email's sender (ALERT_EMAIL_FROM), on a zone with Email Routing on. */
  alertEmailFrom: string;
  /** Telegram's chat id (ALERT_TELEGRAM_CHAT_ID), unless the URL carries `chat_id`. */
  alertTelegramChatId: string | undefined;
  /** Stripe billing (stripe.ts). Without the secret key, the billing endpoints answer 503 billing_unavailable. */
  stripe: StripeConfig;
  /**
   * Pro's weekly open-models (DeepSeek) budget as a multiple of a Full free account's
   * (`deepseekWeeklyUsdCap`): PRO_OPEN_MODELS_MULTIPLIER, default 4; also a runtime setting.
   * Pro buys more open models only: its GPT-6 budget is the free plan's (GPT-6 stays for
   * trusted accounts, and paying is not a trust signal; gpt6-trust.ts).
   */
  proOpenModelsMultiplier: number;
  /**
   * Which provider serves chat requests first (PRIMARY_UPSTREAM): "openai" (the default),
   * "luminal" or "openrouter". A model's own provider always wins: this only decides what
   * happens when the model's provider has no key. OpenAI failures fall back to DeepSeek on
   * Luminal (see models.ts `fallback`); Luminal failures go back to the client as transient.
   */
  primaryUpstream: PrimaryUpstream;
  /** OpenAI's API key (OPENAI_API_KEY, a secret). Never logged. */
  openaiApiKey: string | undefined;
  /** Seconds to wait for OpenAI's response headers before falling back (OPENAI_FIRST_BYTE_TIMEOUT_SECONDS). */
  openaiFirstByteTimeoutSeconds: number;
  /** Prepaid OpenAI credit, USD (OPENAI_CREDIT_USD). At or past it, OpenAI-served usage falls back. */
  openaiCreditUsd: number;
  /** Free OpenAI credit a week the queue protects (OPENAI_WEEKLY_CREDIT_USD); undefined: no weekly budget. */
  openaiWeeklyCreditUsd: number | undefined;
  /** Luminal's API key (LUMINAL_API_KEY, a secret). Never logged. */
  luminalApiKey: string | undefined;
  /** Seconds to wait for Luminal's response headers before answering a transient 503 (LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS). */
  luminalFirstByteTimeoutSeconds: number;
  /** Luminal list prices, USD per million tokens (LUMINAL_PRICE_INPUT, _CACHED, _OUTPUT). Luminal reports no cost. */
  luminalPrices: Prices;
  /**
   * The OpenRouter prices we were billed for the same model, USD per million tokens (OPENROUTER_PRICE_INPUT,
   * _CACHED, _OUTPUT). A Luminal request counts against the per-person dollar allowance at
   * these prices, so the allowance means the same whichever upstream served.
   */
  openRouterPrices: Prices;
  /** Prepaid Luminal credit, USD (LUMINAL_CREDIT_USD). At or past it, Luminal-served usage pauses. */
  luminalCreditUsd: number;
  /** Free Luminal credit a week the queue protects (LUMINAL_WEEKLY_CREDIT_USD); undefined: no weekly credit budget. */
  luminalWeeklyCreditUsd: number | undefined;
  /**
   * Open Relay's API key (OPENRELAY_API_KEY, a secret, `or_…`). Never logged. Its other settings
   * are the registry ones (`providerCredit.openrelay` and the like, providers.ts).
   */
  openrelayApiKey: string | undefined;
  /** Seconds to wait for Open Relay's response headers on a streaming request before a transient 503 (OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS). */
  openrelayFirstByteTimeoutSeconds: number;
  /** Seconds to wait for Open Relay's response headers on a non-streaming request (OPENRELAY_NON_STREAM_TIMEOUT_SECONDS). */
  openrelayNonStreamTimeoutSeconds: number;
  /**
   * DeepInfra's API key (DEEPINFRA_API_KEY, a secret). Never logged. Its other settings are the
   * registry ones (`providerCredit.deepinfra` and the like, providers.ts).
   */
  deepinfraApiKey: string | undefined;
  /** Seconds to wait for DeepInfra's response headers on a streaming request before a transient 503 (DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS). */
  deepinfraFirstByteTimeoutSeconds: number;
  /** Seconds to wait for DeepInfra's response headers on a non-streaming request (DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS). */
  deepinfraNonStreamTimeoutSeconds: number;
  /**
   * Relace's API key (RELACE_API_KEY, a secret). Never logged. Its other settings are the
   * registry ones (`providerCredit.relace` and the like, providers.ts).
   */
  relaceApiKey: string | undefined;
  /** Seconds to wait for Relace's response headers on a streaming request before a transient 503 (RELACE_FIRST_BYTE_TIMEOUT_SECONDS). */
  relaceFirstByteTimeoutSeconds: number;
  /** Seconds to wait for Relace's response headers on a non-streaming request (RELACE_NON_STREAM_TIMEOUT_SECONDS). */
  relaceNonStreamTimeoutSeconds: number;
  /**
   * Inferact's API key (INFERACT_API_KEY, a secret). Never logged. Its other settings are the
   * registry ones (`providerCredit.inferact` and the like, providers.ts).
   */
  inferactApiKey: string | undefined;
  /** Seconds to wait for Inferact response headers on a streaming request before trying the next upstream (INFERACT_FIRST_BYTE_TIMEOUT_SECONDS). */
  inferactFirstByteTimeoutSeconds: number;
  /** Seconds to wait for Inferact response headers on a non-streaming request (INFERACT_NON_STREAM_TIMEOUT_SECONDS). */
  inferactNonStreamTimeoutSeconds: number;
  /**
   * Fireworks' API key (FIREWORKS_API_KEY, a secret), for the per-person Ultra-fast pilot (ENG-266).
   * Never logged. Its other settings are the registry ones (`providerAllowlist.fireworks` and the like).
   */
  fireworksApiKey: string | undefined;
  /** Seconds to wait for Fireworks' response headers before a transient 503 (FIREWORKS_FIRST_BYTE_TIMEOUT_SECONDS). */
  fireworksFirstByteTimeoutSeconds: number;
  /**
   * Autoloops' API key (AUTOLOOPS_API_KEY, a secret). Never logged. Its other settings are the
   * registry ones (`providerCredit.autoloops` and the like, providers.ts).
   */
  autoloopsApiKey: string | undefined;
  /** Seconds to wait for Autoloops' response headers before a transient 503 (AUTOLOOPS_FIRST_BYTE_TIMEOUT_SECONDS). */
  autoloopsFirstByteTimeoutSeconds: number;
  /**
   * Seconds a streamed response may go without stream progress after its 200 SSE headers before
   * the router cancels the stalled upstream (STREAM_IDLE_TIMEOUT_SECONDS, default 60).
   */
  streamIdleTimeoutSeconds: number;
  /**
   * Seconds from stream start (200 SSE headers received) to visible assistant content or
   * finish/end when the head was passed through without visible content
   * (STREAM_VISIBLE_TIMEOUT_SECONDS, default 600; 0 disables it). A high safety net only:
   * reasoning streams that make progress are bounded by the idle timeout instead.
   */
  streamVisibleTimeoutSeconds: number;
  /** The speed probes (SPEED_PROBES, default on; also a runtime setting): one tiny request per model every 10 minutes (probes.ts). */
  speedProbes: boolean;
  /** Where the status probe POSTs /v1/chat/completions (STATUS_PROBE_ORIGIN; default "" = https://api.dl.new, the public path). */
  statusProbeOrigin: string;
  /** The key one of the admins' API tokens for the status probe (STATUS_PROBE_KEY, a secret; default "" = probes run nothing). */
  statusProbeKey: string;
  /** The site's read key for GET /v1/health/uptime (STATUS_READ_KEY, a secret; default "" = the endpoint is off). */
  statusReadKey: string;
  /** The kill switch from `env`; the admin endpoint has its own, and either one pauses. */
  paused: boolean;
  /** The public origin for links, when the request's own origin isn't it (behind a proxy). */
  publicUrl: string | undefined;
  /**
   * dl.new's web sign-up page (WEB_SIGNUP_URL, an https URL; default https://dl.new/start): the
   * only page a web sign-in returns to and Pro checkout comes back to, and its origin the only one
   * the /web/* endpoints answer CORS for (web-signup.ts).
   */
  webSignupUrl: string;
  /**
   * api.dl.new's key page (WEB_API_URL, an https URL; default https://api.dl.new/): a web sign-in
   * may return there too, and /web/* answers CORS for its origin as well. Its origin also serves
   * the API (Cloudflare routes api.dl.new/v1/* and /anthropic/* to this Worker), so links the
   * service makes never use it (see `base`).
   */
  webApiUrl: string;
  /**
   * ENG-1171: customers' own API hostnames (CUSTOM_API_HOSTS, comma-separated hostnames; also a
   * runtime setting), e.g. api.example.com delivered by Cloudflare for SaaS in the dl.new zone, so
   * every path on them reaches this Worker. Each one serves only /v1/* and /anthropic/* (anything
   * else is 404 `not_found`), and links built on a request there use the service's own API origin
   * (`new URL(webApiUrl).origin`), never the customer's domain. Empty by default.
   */
  customApiHosts: string[];
  /**
   * Resend's API key (RESEND_API_KEY, a secret) for emails to users: every email when the
   * USER_EMAIL binding (Cloudflare Email Service) is absent, and every email to a user beside the
   * binding too (so opens and clicks can be tracked there), whatever `broadcastEmailProvider`
   * says; broadcasts follow that setting. With neither provider, none are sent. Never logged.
   */
  resendApiKey: string | undefined;
  /**
   * Where broadcasts go when both the USER_EMAIL binding and RESEND_API_KEY exist
   * (BROADCAST_EMAIL_PROVIDER, default "resend"; also a runtime setting): "resend" sends
   * broadcasts through Resend, against `resendBulkDailyMax` and not the binding's budget;
   * "cloudflare" keeps them on the binding. Emails to a user take Resend whenever the key is set,
   * and codes and other security mail always use the binding (user-email-send.ts userEmailRoute).
   */
  broadcastEmailProvider: BroadcastEmailProvider;
  /** The sender of emails to users (EMAIL_FROM), name and address. */
  emailFrom: string;
  /** Where replies to them go (EMAIL_REPLY_TO). */
  emailReplyTo: string;
  /** Emails to users on or off (USER_EMAILS, default on); also a runtime setting. Needs the USER_EMAIL binding or `resendApiKey`. */
  userEmails: boolean;
  /** Send them to admins too (USER_EMAILS_TO_ADMINS), for testing. Off by default. */
  userEmailsToAdmins: boolean;
  /**
   * The Monday "tokens reset" email (weekly_reset, user-email-send.ts) on or off
   * (WEEKLY_RESET_EMAIL, default on); also a runtime setting. `userEmails` off stops it too.
   */
  weeklyResetEmail: boolean;
  /**
   * Nicole's day-0 tips email (tips_d0, user-email-send.ts) on or off (ONBOARDING_TIPS, default
   * off); also a runtime setting. Goes to new dl.new accounts an hour in; `userEmails` off stops
   * it too.
   */
  onboardingTips: boolean;
  /**
   * Experiment A1: the +30 minute "no first request" nudge email (nudge_30, user-email-send.ts) on
   * or off (ONBOARDING_NUDGE, default off); also a runtime setting. `userEmails` off stops it too.
   */
  onboardingNudge: boolean;
  /**
   * ENG-951: the automatic activation nudge email (nudge_d1, user-email-send.ts) to dl.new
   * accounts with no first request 24 to 48 hours after sign-up, once per account; on or off
   * (ONBOARDING_NUDGE_D1, default off); also a runtime setting. `userEmails` off stops it too.
   * Nothing goes until the text and list have Sina's OK.
   */
  onboardingNudgeD1: boolean;
  /**
   * Experiment A1: when the nudge experiment started (NUDGE_EXPERIMENT_STARTS_AT, Unix ms); 0 means
   * never started, so nothing is sent. Accounts admitted before it are never nudged.
   */
  nudgeExperimentStartsAt: number;
  /**
   * Experiment C1: the low-cache warning email (c1_low_cache, c1.ts) on or off (LOW_CACHE_WARNING,
   * default off); also a runtime setting. Off until Sina approves Nicole's copy. `userEmails` off
   * stops it too.
   */
  lowCacheWarning: boolean;
  /**
   * ENG-1180: refuse switch for the heavy admin report reads (app.ts admin()/adminWeb()). While on,
   * GET /admin/metrics, /admin/providers, /admin/funnel, /admin/provider-report.json, /admin/requests,
   * /admin/people, /admin/queries and the /admin dashboard/CSV views answer 503 admin_reports_off
   * before touching the Directory DO. Control (/admin/config, /admin/session, emails, grants, paid,
   * teams) stays up.
   */
  adminReportsOff: boolean;
  /**
   * ENG-1003: the three transactional renewal emails for dl.new plan subscriptions
   * (renewal_payment_failed, renewal_downgrade_soon, renewal_paid; renewal-emails.ts) on or off
   * (RENEWAL_EMAILS, default off); also a runtime setting. Off until Sina approves the copy via
   * Valerie. `userEmails` off stops them too.
   */
  renewalEmails: boolean;
  /**
   * ENG-1213: auto-refund a charge when Stripe raises an actionable early fraud warning
   * (radar.early_fraud_warning; efw-refund.ts) on or off (EFW_AUTO_REFUND, default on); also a
   * runtime setting. Off keeps the log and Slacks and does not refund or cancel.
   */
  efwAutoRefund: boolean;
  /** ENG-1256: observe by default; only "on" may release an existing payment-review hold. */
  paymentReviewAuto: "off" | "shadow" | "on";
  /**
   * ENG-1228: write the live stripe_* analytics rows from the billing webhook (analytics outbox;
   * stripe-analytics.ts) on or off (STRIPE_ANALYTICS_LIVE, default off); also a runtime setting.
   * Off until the code is at 100%, then switched on once: the config-log time is the cutover.
   */
  stripeAnalyticsLive: boolean;
  /**
   * Whether a trusted proxy in front sets `x-forwarded-for` (TRUST_X_FORWARDED_FOR, default off).
   * Off, only `cf-connecting-ip` names the client; on, without it, the header's last address (the
   * one the proxy saw) does. Without such a proxy the client writes the header itself, so every
   * per-network limit would be keyed on a value it chose.
   */
  trustForwardedFor: boolean;
  /**
   * Free tokens only with dl's session events (DL_ONLY, default off); also a runtime setting.
   * On: a free-plan account that sends chat requests but no session events is refused (app.ts).
   * Off (the default): free tokens work in any coding agent, not only Autopilot.
   */
  dlOnly: boolean;
  /**
   * Free tokens in other coding agents launched by dl (`dl claude`, `dl opencode`), ALLOW_OTHER_HARNESSES,
   * default on; also a runtime setting. Off: their requests get 403 `harness_not_allowed`.
   */
  allowOtherHarnesses: boolean;
  /**
   * The share (0 to 1) of a person's weekly free allowance, trial included, that other coding
   * agents (`dl claude`, `dl opencode`, API keys for other tools) may use: their requests are held to the allowance
   * scaled by it, counted against everything the week has used. Pro is exempt. OTHER_HARNESS_SHARE, default 1
   * (every agent gets the full allowance, the same as Autopilot); also a runtime setting.
   */
  otherHarnessShare: number;
  /**
   * API keys for any tool (TOOL_KEYS, default on); also a runtime setting. A tool key is a `dlk_`
   * key of kind "tool" (`dl api-key`, POST /v1/keys {kind: "tool"}) that an account in good
   * standing (not blocked or suspended, with free tokens) pastes into any OpenAI- or
   * Anthropic-compatible tool. Its requests are never refused as dl_only; GPT-6 stays in
   * Autopilot, `otherHarnessShare` applies, and every other guard does too. Off: no new tool
   * keys (403 tool_keys_off) and existing ones are refused the same way (not deleted).
   */
  toolKeys: boolean;
  /** Tool keys per account (TOOL_KEYS_MAX, default 3); also a runtime setting. 0 allows none. */
  toolKeysMax: number;
  /** Chat requests a minute one tool key may make (TOOL_KEY_REQUESTS_PER_MINUTE, default 30), under the per-person limit; also a runtime setting. */
  toolKeyRequestsPerMinute: number;
  /**
   * Whether dl Pro is offered to anyone new (PRO_OFFERED, default on); also a runtime setting.
   * Off: `offers` leaves Pro out (the top-up stays), free users' refusals stop naming Pro, and a
   * new Pro checkout is refused (403 pro_not_offered). Existing subscribers keep their plan, their
   * Pro wording and the billing portal.
   */
  proOffered: boolean;
  /**
   * A short automated description of what each session is about, with a safety label
   * (use-description.ts), USE_DESCRIPTIONS, default on; also a runtime setting.
   */
  useDescriptions: boolean;
  /** Description calls a UTC day across everyone (USE_DESCRIPTION_DAILY_CAP, default 2000); also a runtime setting. */
  useDescriptionDailyCap: number;
  /**
   * Whole UTC days of the raw request log and session events the Directory keeps (RAW_LOG_KEEP_DAYS,
   * default 35; 31 to 400, never "everything"); older rows are pruned in small batches every 10 minutes. Every
   * all-time number reads rollups, so pruning changes none of them. Also a runtime setting.
   */
  rawLogKeepDays: number;
  /**
   * Security work is served by DeepSeek only, never GPT-6 (security-route.ts):
   * SECURITY_OFF_GPT6, default on; also a runtime setting.
   */
  securityOffGpt6: boolean;
  /**
   * The GPT-6 pre-send checks (presend-guard.ts), GPT6_PRESEND_GUARD: "enforce" (the default: every
   * non-admin GPT-6 request's new content is checked before it is sent, and anything flagged,
   * failed or late isn't sent) or "off". Also a runtime setting.
   */
  gpt6PresendGuard: GuardMode;
  /** How long each pre-send check may take, in ms (GPT6_GUARD_TIMEOUT_MS, default 4000); past it, the request isn't sent. */
  gpt6GuardTimeoutMs: number;
  /**
   * The GPT-6 trust gate (gpt6-trust.ts), GPT6_TRUSTED_WEEKLY_USD_CAP: 0 (the default) changes
   * nothing; above 0, GPT-6 is served only to trusted people, a free-plan one with this weekly
   * GPT-6 budget (a personal cap an admin set still wins). Also a runtime setting.
   */
  gpt6TrustedWeeklyUsdCap: number;
  /**
   * Which coding agents get GPT-6 (OpenAI's models), GPT6_CLIENTS: "autopilot" (the default: only
   * Autopilot, our own app, through a sign-in token or server key; another agent dl launches with a
   * harness key, `dl claude`, `dl opencode`, `dl pi`, `dl t3` and `dl proxy`, gets 402
   * provider_limit, reason "autopilot_only", pointing at DeepSeek) or "all" (every agent, for when
   * OpenAI approves giving other agents access). Admins are never held to it. Also a runtime setting.
   */
  gpt6Clients: Gpt6Clients;
  /**
   * Automated moderation review of high-risk labels (moderation.ts), MODERATION: "enforce" (the
   * default: a confident "block" verdict blocks the person), "shadow" (decides and emails, never
   * blocks) or "off" (no review: the owner gets today's high-risk email). Also a runtime setting.
   */
  moderation: ModerationMode;
  /** The lowest confidence (0 to 1) a "block" verdict needs to block (MODERATION_BLOCK_CONFIDENCE, default 0.85). */
  moderationBlockConfidence: number;
  /** GitHub ids or logins moderation never blocks (MODERATION_ALLOWLIST, comma-separated; logins lowercased). */
  moderationAllowlist: readonly string[];
  /** Minutes before the same person is reviewed again for the same category (MODERATION_COOLDOWN_MINUTES, default 60). */
  moderationCooldownMinutes: number;
  /** Reviews a UTC day across everyone (MODERATION_DAILY_CAP, default 300); past it, the plain high-risk email. */
  moderationDailyCap: number;
  /** The token allocator (allocator.ts), ALLOCATOR: "on" (the default) or "off". Also a runtime setting. */
  allocator: AllocatorMode;
  /** Every account's weekly start grant while the allocator is on (ALLOCATOR_START_TOKENS, default 1,000,000). */
  allocatorStartTokens: number;
  /** The share of the week's allowance (0 to 1) that starts a decision (ALLOCATOR_TRIGGER_SHARE, default 0.8). */
  allocatorTriggerShare: number;
  /** Milliseconds to wait for the allocator's answer (ALLOCATOR_TIMEOUT_MS, default 5000). */
  allocatorTimeoutMs: number;
  /** The one-time weekly grace when the allocator is down, as a share of the allowance (ALLOCATOR_GRACE_SHARE, default 0.2). */
  allocatorGraceShare: number;
  /**
   * The owner's email about access requests (/request in dl), ACCESS_REQUEST_ALERTS: "each" (one
   * per request, the default), "daily" (counted in the daily digest instead) or "off". Also a
   * runtime setting.
   */
  accessRequestAlerts: AccessRequestAlerts;
  /**
   * The owner's email about "Don't have GitHub?" clicks and answers (no-github.ts),
   * NO_GITHUB_ALERTS: "each" (the default), "daily" (in the daily digest) or "off". Also a runtime setting.
   */
  noGithubAlerts: AccessRequestAlerts;
  /**
   * With accessRequestAlerts "each", the most access-request emails a UTC day
   * (ACCESS_REQUEST_EMAILS_PER_DAY, default 20); past it the day's requests are counted in the
   * daily digest instead, so a burst can't bury the budget alerts. Also a runtime setting.
   */
  accessRequestEmailsPerDay: number;
  /**
   * Runway alerts (runway.ts, RUNWAY_ALERTS, default on): an email when this week's pace runs
   * past the global weekly cap, a provider's credit runs out within `runwayAlertDays` at the
   * last day's burn, or the global total cap is within `runwayTotalCapShare` of its end. Each
   * at most once a UTC day. Also runtime settings.
   */
  runwayAlerts: boolean;
  /** Days of credit left (at the last 24 hours' burn) below which a provider is reported (RUNWAY_ALERT_DAYS, default 7); 0 turns it off. */
  runwayAlertDays: number;
  /** The share of the global total cap left at which it is reported (RUNWAY_TOTAL_CAP_SHARE, 0 to 1, default 0.1); 0 turns it off. */
  runwayTotalCapShare: number;
  /**
   * ENG-986: the per-account hourly burn-rate alert (burn-alert.ts, BURN_ALERT, default on): one
   * internal alert when an account's rolling hour passes `burnAlertMinHourWeekShare` of its weekly
   * budget or runs at `burnAlertBaselineMultiple` times its 7-day hourly median for two hours.
   * Also runtime settings.
   */
  burnAlert: boolean;
  /** One hour at this share of an account's weekly budget flags it (BURN_ALERT_MIN_HOUR_WEEK_SHARE, 0 to 1, default 0.5); 0 turns that rule off. */
  burnAlertMinHourWeekShare: number;
  /** Two hours running at this multiple of an account's 7-day hourly median flag it (BURN_ALERT_BASELINE_MULTIPLE, default 3); 0 turns that rule off. */
  burnAlertBaselineMultiple: number;
  /** Real tokens the last hour must reach for the burn alert's baseline rule (BURN_ALERT_MIN_HOUR_TOKENS, default 10000000); also the floor for the budget rule. */
  burnAlertMinHourTokens: number;
  /**
   * ENG-1023: post the key-safety "new network" alert to #product-eng (KEY_SAFETY_ALERTS, default
   * off since 23 Dec: the posts spammed the channel). Off, the alert is still detected and its
   * daily dedupe row claimed, only the Slack post is skipped. Also a runtime setting.
   */
  keySafetyAlerts: boolean;
  /**
   * ENG-1204: the 2-minute dl-test heartbeat watcher posts #product-eng alerts on silence or
   * failing checks (HEARTBEAT_WATCH, default on). Staging sets it off so its cron never posts
   * real alerts; POST /admin/heartbeat/check still runs on demand. Also a runtime setting.
   */
  heartbeatWatch: boolean;
  /**
   * The anti-abuse rules (detection-rules.ts): the DETECTION_RULES secret's over the public
   * defaults. Its thresholds are already folded into the settings above.
   */
  detection: DetectionRules;
  /** Where `detection` came from, with counts only: what /admin/config shows. */
  detectionStatus: DetectionRulesStatus;
}

export type AccessRequestAlerts = "each" | "daily" | "off";
export type ModerationMode = "off" | "shadow" | "enforce";
export type GuardMode = "off" | "enforce";
export type Gpt6Clients = "autopilot" | "all";
/**
 * ENG-317: what the weekly real-token guard does. "off": no guard at all; "observe": serve and
 * count the requests it would have stopped; "enforce": refuse them.
 */
export type CostGuardMode = "off" | "observe" | "enforce";
export const GPT6_CLIENTS: readonly Gpt6Clients[] = ["autopilot", "all"];
export const GUARD_MODES: readonly GuardMode[] = ["off", "enforce"];
export const MODERATION_MODES: readonly ModerationMode[] = ["off", "shadow", "enforce"];
export const COST_GUARD_MODES: readonly CostGuardMode[] = ["off", "observe", "enforce"];

/** A GitHub login or numeric id, as moderationAllowlist holds it (lowercased). */
export function isAllowlistEntry(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value.trim());
}

/** ENG-1171: what a custom API hostname may look like (DNS name of at most 253 characters). */
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** ENG-1171: one hostname for CUSTOM_API_HOSTS: letters, digits, dots and hyphens, no empty labels, hostname length. */
export function isCustomApiHost(value: unknown): value is string {
  return typeof value === "string" && HOSTNAME.test(value);
}

/** ENG-1171: the comma-separated CUSTOM_API_HOSTS: trimmed, lowercased, deduplicated, bad entries ignored. */
export function parseCustomApiHosts(value: unknown): string[] {
  const entries = (typeof value === "string" ? value : "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return [...new Set(entries.filter((entry) => isCustomApiHost(entry)))];
}
export const ACCESS_REQUEST_ALERT_MODES: readonly AccessRequestAlerts[] = ["each", "daily", "off"];

/** Who served a request: a provider (providers.ts), or OpenRouter, the old upstream. */
export type Upstream = ProviderId | "openrouter";
/** The upstreams PRIMARY_UPSTREAM can name. A registry provider never serves by default. */
export type PrimaryUpstream = "openai" | "luminal" | "openrouter";
export const UPSTREAMS: readonly PrimaryUpstream[] = ["openai", "luminal", "openrouter"];

/** USD per million tokens. Cached is the price of a cached prompt token; reasoning is billed as output. */
export interface Prices {
  input: number;
  cached: number;
  output: number;
}

export type AlertKind = "auto" | "discord" | "slack" | "telegram";

export interface Offers {
  /** `valueLine`: one short sentence a client shows next to the price (PRO_VALUE_LINE). */
  pro: { priceUsdMonthly: number; tokensPerWeek: number; valueLine: string };
  /**
   * Top-ups add usage dollars: `quantity` units of `unitPriceUsd` (from `minQuantity` to
   * `maxQuantity`), each adding `usageMultiplier` times its price, valid `validDays`.
   * `legacyTokens`: what a checkout started under the old token top-up still grants.
   */
  topup: { unitPriceUsd: number; minQuantity: number; maxQuantity: number; usageMultiplier: number; validDays: number; legacyTokens: number };
}

export interface StripeConfig {
  secretKey: string | undefined;
  webhookSecret: string | undefined;
  priceTopup: string | undefined;
  /**
   * dl.new's plans (plan-prices.ts), monthly Prices made in Stripe by the owner:
   * STRIPE_PRICE_LITE (ENG-454), STRIPE_PRICE_STARTER, STRIPE_PRICE_PLUS, STRIPE_PRICE_MAX, and
   * the Fast line's STRIPE_PRICE_FAST20, STRIPE_PRICE_FAST60, STRIPE_PRICE_FAST129 (ENG-274),
   * STRIPE_PRICE_FAST500 (ENG-346).
   */
  prices?: { lite?: string; starter?: string; plus?: string; max?: string; fast20?: string; fast60?: string; fast129?: string; fast500?: string };
  successUrl: string;
  cancelUrl: string;
  portalReturnUrl: string;
}

export const DEFAULTS = {
  weeklyTokens: 50_000_000,
  trialTokens: 10_000_000,
  maxActiveUsers: 50,
  countCachedTokens: true,
  globalWeeklyUsdCap: 2000,
  globalTotalUsdCap: 7000,
  /**
   * Two weekly dollar budgets per person. GPT-6 (every GPT-6 model) is the tighter one; DeepSeek
   * is much cheaper per token for us and fast, so its budget is several times larger.
   */
  perPersonWeeklyUsdCap: 2,
  deepseekWeeklyUsdCap: 8,
  grantWeeklyUsdCap: 20,
  minGithubAccountAgeDays: 30,
  fullMinAccountAgeDays: 90,
  fullMinPublicRepos: 3,
  fullMinContributions: 50,
  // The farm-detection thresholds below are generic public starting values; production sets its
  // own in the DETECTION_RULES secret's `thresholds` (detection-rules.ts) or in /admin/config.
  humanSignalsNeeded: 2,
  minActiveWeeks: 4,
  minRepoAgeDays: 90,
  minSocial: 5,
  minFollowers: 1,
  batchWindowDays: 2,
  batchSize: 10,
  batchDensityFactor: 3,
  // Publicly there is only Free and Pro: by default basic and Starter get exactly Full's weekly
  // tokens and dollar budgets (the settings can still differ later).
  starterWeeklyTokens: 50_000_000,
  starterWeeklyUsdCap: 2,
  starterDeepseekWeeklyUsdCap: 8,
  basicMinAccountAgeDays: 180,
  basicWeeklyTokens: 50_000_000,
  basicWeeklyUsdCap: 2,
  basicDeepseekWeeklyUsdCap: 8,
  networkSignupsPerDay: 3,
  blockedEmails: [],
  checkoutBlockedDomains: [],
  customApiHosts: [] as string[],
  pilotSignup: false,
  pilotEmails: [] as string[],
  e2eAllowlist: [] as string[],
  signinEmailCapture: false,
  domainSignupsPerDay: 10,
  domainLimitRefuse: false,
  openAdmission: false,
  planBudgetOn: true,
  planCostGuard: "observe" as CostGuardMode,
  // ENG-631: no per-plan override by default — every plan runs the global mode above.
  planCostGuardByPlan: {} as Partial<Record<StandardPlan, CostGuardMode>>,
  deepseekUncappedTest: false,
  planStackedUntil: {} as Record<string, number>,
  holidayBoost: null as HolidayBoostConfig | null,
  requireGithubActivity: true,
  dlOnly: false,
  allowOtherHarnesses: true,
  otherHarnessShare: 1,
  toolKeys: true,
  toolKeysMax: 3,
  toolKeyRequestsPerMinute: 30,
  proOffered: true,
  accessRequestAlerts: "each" as AccessRequestAlerts,
  noGithubAlerts: "each" as AccessRequestAlerts,
  accessRequestEmailsPerDay: 20,
  runwayAlerts: true,
  runwayAlertDays: 7,
  runwayTotalCapShare: 0.1,
  burnAlert: true,
  burnAlertMinHourWeekShare: 0.5,
  burnAlertBaselineMultiple: 3,
  burnAlertMinHourTokens: 10_000_000,
  keySafetyAlerts: false,
  heartbeatWatch: true,
  useDescriptions: true,
  useDescriptionDailyCap: 2000,
  rawLogKeepDays: 35,
  securityOffGpt6: true,
  gpt6PresendGuard: "enforce" as GuardMode,
  gpt6GuardTimeoutMs: 4000,
  gpt6TrustedWeeklyUsdCap: 0,
  gpt6Clients: "autopilot" as Gpt6Clients,
  moderation: "enforce" as ModerationMode,
  moderationBlockConfidence: 0.85,
  moderationAllowlist: [] as string[],
  moderationCooldownMinutes: 60,
  moderationDailyCap: 300,
  allocator: "on" as AllocatorMode,
  allocatorStartTokens: 1_000_000,
  allocatorTriggerShare: 0.8,
  allocatorTimeoutMs: 5_000,
  allocatorGraceShare: 0.2,
  /**
   * OpenRouter's cache-read price over its input price for deepseek/deepseek-v4.1-flash-1017,
   * from https://openrouter.ai/api/v1/models on 2026-11-03: input $0.30/M, cache read
   * $0.006/M (and $0.15/M vs $0.003/M in its off-peak windows), so 0.02 at every hour.
   *
   * These are list prices. The host a request lands on bills its own prices, and their ratio
   * can be very different: one cheap host lists $0.035/M input and $0.006/M cache read (about
   * 0.17). After a week of real traffic, recheck the weight against what was actually billed
   * (`requests.cost_usd` against cached and uncached tokens), and change it with
   * `POST /admin/config {"cachedTokenWeight": ...}` if needed.
   */
  cachedTokenWeight: 0.02,
  openRouterProviderOrder: [] as readonly string[],
  openRouterQuantizations: FULL_PRECISION,
  openRouterDataCollection: "deny" as DataCollection,
  openRouterHostCooldownMinutes: 10,
  queueThreshold: 0.8,
  queueReferralPlaces: 25,
  referralBonusTokens: 10_000_000,
  referralBonusCap: 50_000_000,
  referralLinkBase: "https://dl.new/r/",
  /** Dollars and cents: $7 a month (dl Pro phase 1). Checkout prices it inline (stripe.ts), so no Stripe Price is needed. */
  proPriceUsdMonthly: 7,
  /**
   * Pro's weekly tokens sit well above what its weekly dollar ceiling buys on the default model,
   * so the dollar ceiling is the limit that binds, on cheap and expensive models alike.
   */
  proTokensPerWeek: 300_000_000,
  proOpenModelsMultiplier: 4,
  proValueLine: "Higher limits and early access to new models.",
  /** Top-ups: $1 units, 2 to 20 of them; each $1 adds $1.25 of usage, for 90 days. */
  topupUnitPriceUsd: 1,
  topupMinQuantity: 2,
  topupMaxQuantity: 20,
  topupUsageMultiplier: 1.25,
  topupValidDays: 90,
  /** The old token top-up ($3 for 50M tokens): checkouts started before dollar top-ups still get what they paid for. */
  topupLegacyTokens: 50_000_000,
  alertEmailFrom: "alerts@dl.new",
  billingSuccessUrl: "https://dl.new/billing/success",
  billingCancelUrl: "https://dl.new/billing/cancel",
  billingPortalReturnUrl: "https://dl.new/billing",
  primaryUpstream: "openai" as PrimaryUpstream,
  openaiFirstByteTimeoutSeconds: 30,
  streamIdleTimeoutSeconds: 60,
  streamVisibleTimeoutSeconds: 600,
  openaiCreditUsd: 5000,
  openaiWeeklyCreditUsd: 2000,
  // ENG-351: Luminal's slow tail (a 30 s first-byte wait hung users). 12 s is the floor of the
  // rule "Luminal p99 time-to-first-byte on successful requests + 3 s, kept between 12 and 15":
  // the live value is raised to p99+3 (12–15) via LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS once the
  // p99 in the upstreams health CSV says so. Other providers keep their own timeouts.
  // ENG-511: that rule was written when Luminal served everything. It is now the last upstream,
  // so it only sees the prompts nothing else takes, and its prefill on those is 10-40 s:
  // luminalFirstByteTimeoutForPrompt extends this floor for them.
  luminalFirstByteTimeoutSeconds: 12,
  // ENG-817: streaming first-byte timeouts for the four standard providers. Measured on
  // /admin/requests, 21 Dec 03:00-05:00 UTC (3,266 rows): streaming headers p99 Inferact 3.8 s,
  // Open Relay 4.3 s, DeepInfra 5.5 s (n=153 streams, under 300), Relace too thin to measure.
  // Rule: p99 + margin, kept at 12 s; DeepInfra stays at 20 s until at least 300 streams are
  // measured, then tighten.
  openrelayFirstByteTimeoutSeconds: 12,
  deepinfraFirstByteTimeoutSeconds: 20,
  relaceFirstByteTimeoutSeconds: 12,
  inferactFirstByteTimeoutSeconds: 12,
  // ENG-817: non-stream requests buffer the whole reply before headers, so they get their own
  // per-provider timeout from the measured non-stream p99 + margin (same window, 3,266 rows):
  // Open Relay p99 68.0 s (n=112 ok, max 68.3 s) -> 90 s; DeepInfra p99 2.46 s (n=138, max
  // 7.6 s) -> 12 s floor; Relace n=3, max 650 ms -> 12 s floor; Inferact p99 13.0 s (n=284 ok,
  // max 21.8 s) -> 20 s.
  openrelayNonStreamTimeoutSeconds: 90,
  deepinfraNonStreamTimeoutSeconds: 12,
  relaceNonStreamTimeoutSeconds: 12,
  inferactNonStreamTimeoutSeconds: 20,
  /** https://luminal.com/pricing, 2026-11-04. */
  luminalPrices: { input: 0.1425, cached: 0.0029, output: 0.57 } as Prices,
  /**
   * What OpenRouter actually billed us: the prices of the cheapest full-precision host that
   * served the free tier (Morph), as listed by OpenRouter's endpoints API
   * (https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1017/endpoints) on
   * 2026-11-04, and matched by a real billed request. So a person's week ends where it did
   * before Luminal. Recheck against `requests.cost_usd` of OpenRouter rows if hosts change.
   */
  openRouterPrices: { input: 0.035, cached: 0.006, output: 0.315 } as Prices,
  luminalCreditUsd: 2000,
  luminalWeeklyCreditUsd: 250,
  emailFrom: "sina <sina@directionallylocal.com>",
  emailReplyTo: "contact@directionallylocal.com",
} as const;

/**
 * ENG-511: how long to wait for Luminal's first byte on a prompt this big, on top of the base
 * timeout. Luminal's prefill is the cost, and it is now the upstream of last resort, so it only
 * receives the biggest prompts: measured against it on 10 Dec 2026, the first token came at 3.2 s
 * for 10k real prompt tokens, 10.3 s at 50k, 28.3 s at 200k and 39.4 s at 400k, against a 12 s
 * timeout that then failed 55 of 56 real requests. That is about 1 s per 8k prompt tokens above a
 * small prompt, so this asks for that much and the result is capped. The margin over the measured
 * times is deliberate: a timeout is a hard failure for a request no other upstream takes, and a
 * slow success still serves the person.
 *
 * `promptEstimate` is quota.ts estimatePromptTokens: bytes / 2, roughly twice the real token
 * count, so it is halved here before the rate applies.
 */
export interface PromptTimeoutOptions {
  maxSeconds: number;
  cachedShare?: number | null;
}

/**
 * ENG-1038: the first-byte wait for a prompt of this size, given how much of it the provider's
 * prompt cache is expected to hold. Only the uncached part pays prefill: a conversation whose
 * last serve was 95% cached waits the base timeout for a prompt that would otherwise be cold.
 */
export function firstByteTimeoutForPrompt(baseSeconds: number, promptEstimate: number, options: PromptTimeoutOptions): number {
  const realTokens = Math.max(0, promptEstimate) / 2;
  const share = Math.min(1, Math.max(0, options.cachedShare ?? 0));
  const uncached = realTokens * (1 - share);
  const above = Math.max(0, uncached - SMALL_PROMPT_TOKENS) / TOKENS_PER_EXTRA_SECOND;
  return Math.min(options.maxSeconds, Math.max(baseSeconds, baseSeconds + above));
}

export function luminalFirstByteTimeoutForPrompt(baseSeconds: number, promptEstimate: number): number {
  return firstByteTimeoutForPrompt(baseSeconds, promptEstimate, { maxSeconds: LUMINAL_TIMEOUT_MAX_SECONDS });
}

// ENG-1038: Inferact streaming first-byte p99 ~3.8 s -> base 5 s; same 8k-token small-prompt
// allowance and 8k-tokens/s prefill rate as Luminal; capped at 40 s for paid (Ash's call 23 Dec:
// a 900k cold paid prompt waits up to ~40 s on Inferact rather than failing at 12 s into a cold
// multi-hop chain).
export const PAID_FIRST_BYTE_BASE_SECONDS = 5;
export const PAID_FIRST_BYTE_MAX_SECONDS = 40;

export function paidFirstByteTimeoutForPrompt(promptEstimate: number, cachedShare?: number | null, floorSeconds: number = PAID_FIRST_BYTE_BASE_SECONDS): number {
  return firstByteTimeoutForPrompt(floorSeconds, promptEstimate, { maxSeconds: PAID_FIRST_BYTE_MAX_SECONDS, cachedShare });
}

// ENG-1101: on the free and internal tiers the streaming first-byte and first-content waits
// grow with the prompt the same way the paid tier's do (ENG-1038), on top of the provider's own
// streaming first-byte timeout and capped at the same 40 s. Measured 24 Dec 2026 on 300k-860k
// token prompts: cold prefill takes ~10-12 s on Open Relay (cut at the fixed 12 s), ~7-12 s on
// Inferact and 30-45 s on Relace, so the fixed 12 s limit produced 122 timeouts in 26 min on
// 23 Dec and ~350 in 13 h on 24 Dec. Small prompts (<= 8k uncached real tokens) keep the base timeout.
export const STANDARD_FIRST_BYTE_MAX_SECONDS = 40;

export function standardFirstByteTimeoutForPrompt(baseSeconds: number, promptEstimate: number, cachedShare?: number | null): number {
  return firstByteTimeoutForPrompt(baseSeconds, promptEstimate, { maxSeconds: STANDARD_FIRST_BYTE_MAX_SECONDS, cachedShare });
}

/** A prompt this big or smaller waits only the base timeout (ENG-511). */
export const SMALL_PROMPT_TOKENS = 8_000;
/** Prompt tokens per extra second of wait (ENG-511, from Luminal's measured prefill). */
export const TOKENS_PER_EXTRA_SECOND = 8_000;
/** The longest Luminal wait any prompt gets, so a stuck Luminal still gives up inside a minute (ENG-511). */
export const LUMINAL_TIMEOUT_MAX_SECONDS = 60;

/** The longest first-byte wait for Luminal, in seconds. */
export const MAX_FIRST_BYTE_TIMEOUT_SECONDS = 300;

/** The longest host cooldown, in minutes: a day. */
export const MAX_HOST_COOLDOWN_MINUTES = 1440;

export function readFreeConfig(env: Record<string, unknown>): FreeConfig {
  const signingKey = required(env, "TOKEN_SIGNING_KEY");
  if (new TextEncoder().encode(signingKey).length < 32) throw new ConfigError("TOKEN_SIGNING_KEY must be at least 32 bytes.");
  const detection = detectionRulesFrom(joinedSecret(env, "DETECTION_RULES"));
  // A farm-detection threshold: its env var, else the secret's value, else the public default.
  const threshold = (key: ThresholdKey, name: string) => whole(env[name], detection.rules.thresholds[key] ?? DEFAULTS[key], name);
  return {
    openRouterApiKey: text(env.OPENROUTER_API_KEY),
    githubClientId: required(env, "GITHUB_CLIENT_ID"),
    githubClientSecret: required(env, "GITHUB_CLIENT_SECRET"),
    google: googleClient(env),
    tokenSigningKey: signingKey,
    adminGithubIds: githubIds(text(env.ADMIN_GITHUB_IDS)),
    weeklyTokens: whole(env.WEEKLY_TOKENS, DEFAULTS.weeklyTokens, "WEEKLY_TOKENS"),
    trialCutoff: instant(env.TRIAL_CUTOFF, "TRIAL_CUTOFF"),
    trialTokens: whole(env.TRIAL_TOKENS, DEFAULTS.trialTokens, "TRIAL_TOKENS"),
    maxActiveUsers: whole(env.MAX_ACTIVE_USERS, DEFAULTS.maxActiveUsers, "MAX_ACTIVE_USERS"),
    globalWeeklyUsdCap: usd(env.GLOBAL_WEEKLY_USD_CAP, DEFAULTS.globalWeeklyUsdCap, "GLOBAL_WEEKLY_USD_CAP"),
    globalTotalUsdCap: usd(env.GLOBAL_TOTAL_USD_CAP, DEFAULTS.globalTotalUsdCap, "GLOBAL_TOTAL_USD_CAP"),
    perPersonWeeklyUsdCap: usd(env.PER_PERSON_WEEKLY_USD_CAP, DEFAULTS.perPersonWeeklyUsdCap, "PER_PERSON_WEEKLY_USD_CAP"),
    deepseekWeeklyUsdCap: usd(env.DEEPSEEK_WEEKLY_USD_CAP, DEFAULTS.deepseekWeeklyUsdCap, "DEEPSEEK_WEEKLY_USD_CAP"),
    grantWeeklyUsdCap: usd(env.GRANT_WEEKLY_USD_CAP, DEFAULTS.grantWeeklyUsdCap, "GRANT_WEEKLY_USD_CAP"),
    minGithubAccountAgeDays: whole(env.MIN_GITHUB_ACCOUNT_AGE_DAYS, DEFAULTS.minGithubAccountAgeDays, "MIN_GITHUB_ACCOUNT_AGE_DAYS"),
    fullMinAccountAgeDays: whole(env.FULL_MIN_ACCOUNT_AGE_DAYS, DEFAULTS.fullMinAccountAgeDays, "FULL_MIN_ACCOUNT_AGE_DAYS"),
    fullMinPublicRepos: whole(env.FULL_MIN_PUBLIC_REPOS, DEFAULTS.fullMinPublicRepos, "FULL_MIN_PUBLIC_REPOS"),
    fullMinContributions: whole(env.FULL_MIN_CONTRIBUTIONS, DEFAULTS.fullMinContributions, "FULL_MIN_CONTRIBUTIONS"),
    humanSignalsNeeded: threshold("humanSignalsNeeded", "HUMAN_SIGNALS_NEEDED"),
    minActiveWeeks: threshold("minActiveWeeks", "MIN_ACTIVE_WEEKS"),
    minRepoAgeDays: threshold("minRepoAgeDays", "MIN_REPO_AGE_DAYS"),
    minSocial: threshold("minSocial", "MIN_SOCIAL"),
    minFollowers: threshold("minFollowers", "MIN_FOLLOWERS"),
    batchWindowDays: threshold("batchWindowDays", "BATCH_WINDOW_DAYS"),
    batchSize: threshold("batchSize", "BATCH_SIZE"),
    batchDensityFactor: threshold("batchDensityFactor", "BATCH_DENSITY_FACTOR"),
    starterWeeklyTokens: whole(env.STARTER_WEEKLY_TOKENS, DEFAULTS.starterWeeklyTokens, "STARTER_WEEKLY_TOKENS"),
    starterWeeklyUsdCap: usd(env.STARTER_WEEKLY_USD_CAP, DEFAULTS.starterWeeklyUsdCap, "STARTER_WEEKLY_USD_CAP"),
    starterDeepseekWeeklyUsdCap: usd(env.STARTER_DEEPSEEK_WEEKLY_USD_CAP, DEFAULTS.starterDeepseekWeeklyUsdCap, "STARTER_DEEPSEEK_WEEKLY_USD_CAP"),
    basicMinAccountAgeDays: threshold("basicMinAccountAgeDays", "BASIC_MIN_ACCOUNT_AGE_DAYS"),
    basicWeeklyTokens: whole(env.BASIC_WEEKLY_TOKENS, DEFAULTS.basicWeeklyTokens, "BASIC_WEEKLY_TOKENS"),
    basicWeeklyUsdCap: usd(env.BASIC_WEEKLY_USD_CAP, DEFAULTS.basicWeeklyUsdCap, "BASIC_WEEKLY_USD_CAP"),
    basicDeepseekWeeklyUsdCap: usd(env.BASIC_DEEPSEEK_WEEKLY_USD_CAP, DEFAULTS.basicDeepseekWeeklyUsdCap, "BASIC_DEEPSEEK_WEEKLY_USD_CAP"),
    networkSignupsPerDay: whole(env.NETWORK_SIGNUPS_PER_DAY, DEFAULTS.networkSignupsPerDay, "NETWORK_SIGNUPS_PER_DAY"),
    blockedEmails: env.BLOCKED_EMAILS === undefined ? [...DEFAULTS.blockedEmails] : String(env.BLOCKED_EMAILS).split(",").map((v) => v.trim()).filter(Boolean),
    checkoutBlockedDomains: env.CHECKOUT_BLOCKED_DOMAINS === undefined ? [...DEFAULTS.checkoutBlockedDomains] : cleanDomainList(String(env.CHECKOUT_BLOCKED_DOMAINS).split(",")),
    domainSignupsPerDay: threshold("domainSignupsPerDay", "DOMAIN_SIGNUPS_PER_DAY"),
    domainLimitRefuse: flag(env.DOMAIN_LIMIT_REFUSE, DEFAULTS.domainLimitRefuse, "DOMAIN_LIMIT_REFUSE"),
    openAdmission: flag(env.OPEN_ADMISSION, DEFAULTS.openAdmission, "OPEN_ADMISSION"),
    planBudgetOn: flag(env.PLAN_BUDGET_ON, DEFAULTS.planBudgetOn, "PLAN_BUDGET_ON"),
    planCostGuard: costGuardMode(env.PLAN_COST_GUARD),
    // ENG-631: per-plan override, runtime only (/admin/config); nothing in the environment sets it.
    planCostGuardByPlan: {} as Partial<Record<StandardPlan, CostGuardMode>>,
    deepseekUncappedTest: flag(env.DEEPSEEK_UNCAPPED_TEST, DEFAULTS.deepseekUncappedTest, "DEEPSEEK_UNCAPPED_TEST"),
    planStackedUntil: stackedUntil(env.PLAN_STACKED_UNTIL),
    holidayBoost: null,
    requireGithubActivity: flag(env.REQUIRE_GITHUB_ACTIVITY, DEFAULTS.requireGithubActivity, "REQUIRE_GITHUB_ACTIVITY"),
    countCachedTokens: flag(env.COUNT_CACHED_TOKENS, DEFAULTS.countCachedTokens, "COUNT_CACHED_TOKENS"),
    cachedTokenWeight: cachedWeight(env),
    openRouterProviderOrder: providerOrder(env.OPENROUTER_PROVIDER_ORDER),
    openRouterQuantizations: quantizations(env.OPENROUTER_QUANTIZATIONS),
    openRouterDataCollection: dataCollection(env.OPENROUTER_DATA_COLLECTION),
    openRouterHostCooldownMinutes: hostCooldown(env.OPENROUTER_HOST_COOLDOWN_MINUTES),
    queueThreshold: share(env.QUEUE_THRESHOLD, DEFAULTS.queueThreshold, "QUEUE_THRESHOLD"),
    queueReferralPlaces: whole(env.QUEUE_REFERRAL_PLACES, DEFAULTS.queueReferralPlaces, "QUEUE_REFERRAL_PLACES"),
    referralBonusTokens: whole(env.REFERRAL_BONUS_TOKENS, DEFAULTS.referralBonusTokens, "REFERRAL_BONUS_TOKENS"),
    referralBonusCap: whole(env.REFERRAL_BONUS_CAP, DEFAULTS.referralBonusCap, "REFERRAL_BONUS_CAP"),
    referralLinkBase: text(env.REFERRAL_LINK_BASE) ?? DEFAULTS.referralLinkBase,
    offers: {
      pro: {
        priceUsdMonthly: price(env.PRO_PRICE_USD_MONTHLY, DEFAULTS.proPriceUsdMonthly, "PRO_PRICE_USD_MONTHLY"),
        tokensPerWeek: whole(env.PRO_TOKENS_PER_WEEK, DEFAULTS.proTokensPerWeek, "PRO_TOKENS_PER_WEEK"),
        valueLine: valueLine(env.PRO_VALUE_LINE),
      },
      topup: {
        unitPriceUsd: price(env.TOPUP_UNIT_PRICE_USD, DEFAULTS.topupUnitPriceUsd, "TOPUP_UNIT_PRICE_USD"),
        ...quantities(env),
        usageMultiplier: multiplier(env.TOPUP_USAGE_MULTIPLIER),
        validDays: whole(env.TOPUP_VALID_DAYS, DEFAULTS.topupValidDays, "TOPUP_VALID_DAYS"),
        legacyTokens: whole(env.TOPUP_TOKENS, DEFAULTS.topupLegacyTokens, "TOPUP_TOKENS"),
      },
    },
    alertWebhookUrl: webhookUrl(env.ALERT_WEBHOOK_URL),
    alertWebhookKind: alertKind(env.ALERT_WEBHOOK_KIND),
    alertTelegramChatId: text(env.ALERT_TELEGRAM_CHAT_ID),
    alertEmailTo: emailAddress(env.ALERT_EMAIL_TO, "ALERT_EMAIL_TO"),
    feedbackEmailTo: emailAddress(env.FEEDBACK_EMAIL_TO, "FEEDBACK_EMAIL_TO"),
    alertEmailFrom: emailAddress(env.ALERT_EMAIL_FROM, "ALERT_EMAIL_FROM") ?? DEFAULTS.alertEmailFrom,
    stripe: {
      secretKey: text(env.STRIPE_SECRET_KEY),
      webhookSecret: text(env.STRIPE_WEBHOOK_SECRET),
      priceTopup: stripeId(env.STRIPE_PRICE_TOPUP, "price_", "STRIPE_PRICE_TOPUP"),
      prices: planPrices(env),
      successUrl: httpsUrl(env.BILLING_SUCCESS_URL, "BILLING_SUCCESS_URL") ?? DEFAULTS.billingSuccessUrl,
      cancelUrl: httpsUrl(env.BILLING_CANCEL_URL, "BILLING_CANCEL_URL") ?? DEFAULTS.billingCancelUrl,
      portalReturnUrl: httpsUrl(env.BILLING_PORTAL_RETURN_URL, "BILLING_PORTAL_RETURN_URL") ?? DEFAULTS.billingPortalReturnUrl,
    },
    proOpenModelsMultiplier: proMultiplier(env.PRO_OPEN_MODELS_MULTIPLIER),
    primaryUpstream: upstream(env.PRIMARY_UPSTREAM),
    openaiApiKey: text(env.OPENAI_API_KEY),
    openaiFirstByteTimeoutSeconds: timeoutSeconds(env.OPENAI_FIRST_BYTE_TIMEOUT_SECONDS, DEFAULTS.openaiFirstByteTimeoutSeconds, "OPENAI_FIRST_BYTE_TIMEOUT_SECONDS"),
    openaiCreditUsd: amount(env.OPENAI_CREDIT_USD, DEFAULTS.openaiCreditUsd, "OPENAI_CREDIT_USD"),
    openaiWeeklyCreditUsd: usd(env.OPENAI_WEEKLY_CREDIT_USD, DEFAULTS.openaiWeeklyCreditUsd, "OPENAI_WEEKLY_CREDIT_USD"),
    luminalApiKey: text(env.LUMINAL_API_KEY),
    luminalFirstByteTimeoutSeconds: timeoutSeconds(env.LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS, DEFAULTS.luminalFirstByteTimeoutSeconds, "LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS"),
    luminalPrices: prices(env, "LUMINAL_PRICE", DEFAULTS.luminalPrices),
    openRouterPrices: prices(env, "OPENROUTER_PRICE", DEFAULTS.openRouterPrices),
    luminalCreditUsd: amount(env.LUMINAL_CREDIT_USD, DEFAULTS.luminalCreditUsd, "LUMINAL_CREDIT_USD"),
    luminalWeeklyCreditUsd: usd(env.LUMINAL_WEEKLY_CREDIT_USD, DEFAULTS.luminalWeeklyCreditUsd, "LUMINAL_WEEKLY_CREDIT_USD"),
    openrelayApiKey: text(env.OPENRELAY_API_KEY),
    // ENG-817: streaming first-byte timeouts (see DEFAULTS). Non-stream requests use the
    // separate *_NON_STREAM_TIMEOUT_SECONDS settings below.
    openrelayFirstByteTimeoutSeconds: timeoutSeconds(env.OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS, DEFAULTS.openrelayFirstByteTimeoutSeconds, "OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS"),
    openrelayNonStreamTimeoutSeconds: timeoutSeconds(env.OPENRELAY_NON_STREAM_TIMEOUT_SECONDS, DEFAULTS.openrelayNonStreamTimeoutSeconds, "OPENRELAY_NON_STREAM_TIMEOUT_SECONDS"),
    deepinfraApiKey: text(env.DEEPINFRA_API_KEY),
    deepinfraFirstByteTimeoutSeconds: timeoutSeconds(env.DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS, DEFAULTS.deepinfraFirstByteTimeoutSeconds, "DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS"),
    deepinfraNonStreamTimeoutSeconds: timeoutSeconds(env.DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS, DEFAULTS.deepinfraNonStreamTimeoutSeconds, "DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS"),
    relaceApiKey: text(env.RELACE_API_KEY),
    relaceFirstByteTimeoutSeconds: timeoutSeconds(env.RELACE_FIRST_BYTE_TIMEOUT_SECONDS, DEFAULTS.relaceFirstByteTimeoutSeconds, "RELACE_FIRST_BYTE_TIMEOUT_SECONDS"),
    relaceNonStreamTimeoutSeconds: timeoutSeconds(env.RELACE_NON_STREAM_TIMEOUT_SECONDS, DEFAULTS.relaceNonStreamTimeoutSeconds, "RELACE_NON_STREAM_TIMEOUT_SECONDS"),
    inferactApiKey: text(env.INFERACT_API_KEY),
    inferactFirstByteTimeoutSeconds: timeoutSeconds(env.INFERACT_FIRST_BYTE_TIMEOUT_SECONDS, DEFAULTS.inferactFirstByteTimeoutSeconds, "INFERACT_FIRST_BYTE_TIMEOUT_SECONDS"),
    inferactNonStreamTimeoutSeconds: timeoutSeconds(env.INFERACT_NON_STREAM_TIMEOUT_SECONDS, DEFAULTS.inferactNonStreamTimeoutSeconds, "INFERACT_NON_STREAM_TIMEOUT_SECONDS"),
    fireworksApiKey: text(env.FIREWORKS_API_KEY),
    fireworksFirstByteTimeoutSeconds: timeoutSeconds(env.FIREWORKS_FIRST_BYTE_TIMEOUT_SECONDS, 30, "FIREWORKS_FIRST_BYTE_TIMEOUT_SECONDS"),
    autoloopsApiKey: text(env.AUTOLOOPS_API_KEY),
    autoloopsFirstByteTimeoutSeconds: timeoutSeconds(env.AUTOLOOPS_FIRST_BYTE_TIMEOUT_SECONDS, 30, "AUTOLOOPS_FIRST_BYTE_TIMEOUT_SECONDS"),
    streamIdleTimeoutSeconds: streamTimeoutSeconds(env.STREAM_IDLE_TIMEOUT_SECONDS, DEFAULTS.streamIdleTimeoutSeconds, "STREAM_IDLE_TIMEOUT_SECONDS"),
    streamVisibleTimeoutSeconds: streamTimeoutSeconds(env.STREAM_VISIBLE_TIMEOUT_SECONDS, DEFAULTS.streamVisibleTimeoutSeconds, "STREAM_VISIBLE_TIMEOUT_SECONDS"),
    speedProbes: flag(env.SPEED_PROBES, true, "SPEED_PROBES"),
    statusProbeOrigin: text(env.STATUS_PROBE_ORIGIN)?.replace(/\/+$/, "") ?? "",
    statusProbeKey: text(env.STATUS_PROBE_KEY) ?? "",
    statusReadKey: text(env.STATUS_READ_KEY) ?? "",
    ...registrySettings(env),
    ...planSettings(env),
    // The daily email budget (email-budget.ts): the provider's quota is unknown, so conservative.
    userEmailsDailyMax: whole(env.USER_EMAILS_DAILY_MAX, EMAIL_BUDGET_DEFAULTS.userEmailsDailyMax, "USER_EMAILS_DAILY_MAX"),
    userEmailsTransactionalReserve: whole(env.USER_EMAILS_TRANSACTIONAL_RESERVE, EMAIL_BUDGET_DEFAULTS.userEmailsTransactionalReserve, "USER_EMAILS_TRANSACTIONAL_RESERVE"),
    emailCodesDailyMax: whole(env.EMAIL_CODES_DAILY_MAX, EMAIL_BUDGET_DEFAULTS.emailCodesDailyMax, "EMAIL_CODES_DAILY_MAX"),
    resendBulkDailyMax: whole(env.RESEND_BULK_DAILY_MAX, EMAIL_BUDGET_DEFAULTS.resendBulkDailyMax, "RESEND_BULK_DAILY_MAX"),
    paidPlans: flag(env.PAID_PLANS, false, "PAID_PLANS"),
    topupPacks: topupPackList(env.TOPUP_PACKS),
    teamTiers: teamTiersFrom(env.TEAM_TIERS),
    refundWindowHours: whole(env.REFUND_WINDOW_HOURS, REFUND_WINDOW_HOURS, "REFUND_WINDOW_HOURS"),
    checkoutTermsConsent: flag(env.CHECKOUT_TERMS_CONSENT, true, "CHECKOUT_TERMS_CONSENT"),
    freeEndsAt: env.FREE_ENDS_AT === undefined ? FREE_ENDS_AT : instant(env.FREE_ENDS_AT, "FREE_ENDS_AT"),
    freeForever: [...githubIds(text(env.FREE_FOREVER), "FREE_FOREVER")],
    promoCouponId: env.PROMO_COUPON_ID === undefined ? PROMO_DEFAULTS.promoCouponId : couponId(env.PROMO_COUPON_ID),
    promoStartsAt: env.PROMO_STARTS_AT === undefined ? PROMO_DEFAULTS.promoStartsAt : instant(env.PROMO_STARTS_AT, "PROMO_STARTS_AT"),
    promoEndsAt: env.PROMO_ENDS_AT === undefined ? PROMO_DEFAULTS.promoEndsAt : instant(env.PROMO_ENDS_AT, "PROMO_ENDS_AT"),
    promoPercentOff: percentOff(env.PROMO_PERCENT_OFF),
    promoLabel: text(env.PROMO_LABEL) ?? PROMO_DEFAULTS.promoLabel,
    // dl.new's free trials (trials.ts): card trials on every plan, no-card trials after GitHub.
    cardTrial: flag(env.CARD_TRIAL, TRIAL_DEFAULTS.cardTrial, "CARD_TRIAL"),
    cardTrialTokens: whole(env.CARD_TRIAL_TOKENS, TRIAL_DEFAULTS.cardTrialTokens, "CARD_TRIAL_TOKENS"),
    cardTrialDays: trialDays(env.CARD_TRIAL_DAYS),
    trialBudgetUsd: amount(env.TRIAL_BUDGET_USD, TRIAL_DEFAULTS.trialBudgetUsd, "TRIAL_BUDGET_USD"),
    noCardTrial: flag(env.NO_CARD_TRIAL, TRIAL_DEFAULTS.noCardTrial, "NO_CARD_TRIAL"),
    noCardTrialTokens: whole(env.NO_CARD_TRIAL_TOKENS, TRIAL_DEFAULTS.noCardTrialTokens, "NO_CARD_TRIAL_TOKENS"),
    noCardTrialBudgetUsd: amount(env.NO_CARD_TRIAL_BUDGET_USD, TRIAL_DEFAULTS.noCardTrialBudgetUsd, "NO_CARD_TRIAL_BUDGET_USD"),
    trialUsdPerMillionCounted: amount(env.TRIAL_USD_PER_MILLION_COUNTED, TRIAL_DEFAULTS.trialUsdPerMillionCounted, "TRIAL_USD_PER_MILLION_COUNTED"),
    // dl.new's Free plan (free-plan.ts): off until the owner turns it on.
    freePlan: freePlanMode(env.FREE_PLAN),
    freePlanWeeklyRealTokens: whole(env.FREE_PLAN_WEEKLY_REAL_TOKENS, FREE_PLAN_DEFAULTS.freePlanWeeklyRealTokens, "FREE_PLAN_WEEKLY_REAL_TOKENS"),
    "freePlanTokens.hy4": whole(env.FREE_PLAN_TOKENS_HY4, FREE_PLAN_DEFAULTS["freePlanTokens.hy4"], "FREE_PLAN_TOKENS_HY4"),
    "freePlanTokens.glm": whole(env.FREE_PLAN_TOKENS_GLM, FREE_PLAN_DEFAULTS["freePlanTokens.glm"], "FREE_PLAN_TOKENS_GLM"),
    freePlanWeeklyUsdCap: amount(env.FREE_PLAN_WEEKLY_USD_CAP, FREE_PLAN_DEFAULTS.freePlanWeeklyUsdCap, "FREE_PLAN_WEEKLY_USD_CAP"),
    freeGrantWeeklyUsdCap: amount(env.FREE_GRANT_WEEKLY_USD_CAP, FREE_PLAN_DEFAULTS.freeGrantWeeklyUsdCap, "FREE_GRANT_WEEKLY_USD_CAP"),
    freePlanMinAccountAgeDays: whole(env.FREE_PLAN_MIN_ACCOUNT_AGE_DAYS, FREE_PLAN_DEFAULTS.freePlanMinAccountAgeDays, "FREE_PLAN_MIN_ACCOUNT_AGE_DAYS"),
    freePlanAllowlist: freePlanAllowlist(env.FREE_PLAN_ALLOWLIST),
    freePlanDeviceSignIn: flag(env.FREE_PLAN_DEVICE_SIGN_IN, FREE_PLAN_DEFAULTS.freePlanDeviceSignIn, "FREE_PLAN_DEVICE_SIGN_IN"),
    pilotSignup: flag(env.PILOT_SIGNUP, DEFAULTS.pilotSignup, "PILOT_SIGNUP"),
    pilotEmails: pilotEmails(env.PILOT_EMAILS),
    e2eAllowlist: pilotEmails(env.E2E_ALLOWLIST),
    signinEmailCapture: signinEmailCapture(env),
    autoTopupOn: flag(env.AUTO_TOPUP, FREE_PLAN_DEFAULTS.autoTopupOn, "AUTO_TOPUP"),
    autoTopupRealTokens: whole(env.AUTO_TOPUP_REAL_TOKENS, FREE_PLAN_DEFAULTS.autoTopupRealTokens, "AUTO_TOPUP_REAL_TOKENS"),
    referralRewardRealTokens: whole(env.REFERRAL_REWARD_REAL_TOKENS, FREE_PLAN_DEFAULTS.referralRewardRealTokens, "REFERRAL_REWARD_REAL_TOKENS"),
    referralRewardMax: whole(env.REFERRAL_REWARD_MAX, FREE_PLAN_DEFAULTS.referralRewardMax, "REFERRAL_REWARD_MAX"),
    referralMonthsMax: whole(env.REFERRAL_MONTHS_MAX, FREE_PLAN_DEFAULTS.referralMonthsMax, "REFERRAL_MONTHS_MAX"),
    referralInviterOnPromoPath: flag(env.REFERRAL_INVITER_ON_PROMO_PATH, FREE_PLAN_DEFAULTS.referralInviterOnPromoPath, "REFERRAL_INVITER_ON_PROMO_PATH"),
    // Try dl with no sign-in (ENG-706): off until the owner flips tryKeyOn.
    tryKeyOn: flag(env.TRY_KEY_ON, TRY_KEY_DEFAULTS.tryKeyOn, "TRY_KEY_ON"),
    tryKeyRealTokens: whole(env.TRY_KEY_REAL_TOKENS, TRY_KEY_DEFAULTS.tryKeyRealTokens, "TRY_KEY_REAL_TOKENS"),
    tryKeyHours: whole(env.TRY_KEY_HOURS, TRY_KEY_DEFAULTS.tryKeyHours, "TRY_KEY_HOURS"),
    tryKeyDailyUsd: amount(env.TRY_KEY_DAILY_USD, TRY_KEY_DEFAULTS.tryKeyDailyUsd, "TRY_KEY_DAILY_USD"),
    tryKeyPerIp: whole(env.TRY_KEY_PER_IP, TRY_KEY_DEFAULTS.tryKeyPerIp, "TRY_KEY_PER_IP"),
    tryKeyPerDevice: whole(env.TRY_KEY_PER_DEVICE, TRY_KEY_DEFAULTS.tryKeyPerDevice, "TRY_KEY_PER_DEVICE"),
    tryKeyBlockedIps: tryKeyBlockedIps(env.TRY_KEY_BLOCKED_IPS, "TRY_KEY_BLOCKED_IPS"),
    tryKeyInternalDevices: tryKeyInternalDevices(env.TRY_KEY_INTERNAL_DEVICES, "TRY_KEY_INTERNAL_DEVICES"),
    paused: flag(env.PAUSED, false, "PAUSED"),
    publicUrl: text(env.PUBLIC_URL)?.replace(/\/+$/, ""),
    webSignupUrl: webSignupUrl(env.WEB_SIGNUP_URL),
    webApiUrl: webSignupUrl(env.WEB_API_URL, "WEB_API_URL", DEFAULT_WEB_API_URL),
    customApiHosts: parseCustomApiHosts(env.CUSTOM_API_HOSTS),
    resendApiKey: text(env.RESEND_API_KEY),
    broadcastEmailProvider: broadcastEmailProvider(env.BROADCAST_EMAIL_PROVIDER),
    emailFrom: sender(env.EMAIL_FROM) ?? DEFAULTS.emailFrom,
    emailReplyTo: emailAddress(env.EMAIL_REPLY_TO, "EMAIL_REPLY_TO") ?? DEFAULTS.emailReplyTo,
    userEmails: flag(env.USER_EMAILS, true, "USER_EMAILS"),
    userEmailsToAdmins: flag(env.USER_EMAILS_TO_ADMINS, false, "USER_EMAILS_TO_ADMINS"),
    weeklyResetEmail: flag(env.WEEKLY_RESET_EMAIL, true, "WEEKLY_RESET_EMAIL"),
    onboardingTips: flag(env.ONBOARDING_TIPS, false, "ONBOARDING_TIPS"),
    onboardingNudge: flag(env.ONBOARDING_NUDGE, false, "ONBOARDING_NUDGE"),
    onboardingNudgeD1: flag(env.ONBOARDING_NUDGE_D1, false, "ONBOARDING_NUDGE_D1"),
    nudgeExperimentStartsAt: env.NUDGE_EXPERIMENT_STARTS_AT === undefined ? 0 : instant(env.NUDGE_EXPERIMENT_STARTS_AT, "NUDGE_EXPERIMENT_STARTS_AT") ?? 0,
    lowCacheWarning: flag(env.LOW_CACHE_WARNING, false, "LOW_CACHE_WARNING"),
    adminReportsOff: flag(env.ADMIN_REPORTS_OFF, false, "ADMIN_REPORTS_OFF"),
    renewalEmails: flag(env.RENEWAL_EMAILS, false, "RENEWAL_EMAILS"),
    efwAutoRefund: flag(env.EFW_AUTO_REFUND, true, "EFW_AUTO_REFUND"),
    stripeAnalyticsLive: flag(env.STRIPE_ANALYTICS_LIVE, false, "STRIPE_ANALYTICS_LIVE"),
    paymentReviewAuto: paymentReviewAuto(env.PAYMENT_REVIEW_AUTO),
    trustForwardedFor: flag(env.TRUST_X_FORWARDED_FOR, false, "TRUST_X_FORWARDED_FOR"),
    dlOnly: flag(env.DL_ONLY, DEFAULTS.dlOnly, "DL_ONLY"),
    allowOtherHarnesses: flag(env.ALLOW_OTHER_HARNESSES, DEFAULTS.allowOtherHarnesses, "ALLOW_OTHER_HARNESSES"),
    otherHarnessShare: share(env.OTHER_HARNESS_SHARE, DEFAULTS.otherHarnessShare, "OTHER_HARNESS_SHARE"),
    toolKeys: flag(env.TOOL_KEYS, DEFAULTS.toolKeys, "TOOL_KEYS"),
    toolKeysMax: whole(env.TOOL_KEYS_MAX, DEFAULTS.toolKeysMax, "TOOL_KEYS_MAX"),
    toolKeyRequestsPerMinute: whole(env.TOOL_KEY_REQUESTS_PER_MINUTE, DEFAULTS.toolKeyRequestsPerMinute, "TOOL_KEY_REQUESTS_PER_MINUTE"),
    proOffered: flag(env.PRO_OFFERED, DEFAULTS.proOffered, "PRO_OFFERED"),
    accessRequestAlerts: accessRequestAlerts(env.ACCESS_REQUEST_ALERTS),
    noGithubAlerts: alertMode(env.NO_GITHUB_ALERTS, DEFAULTS.noGithubAlerts, "NO_GITHUB_ALERTS"),
    accessRequestEmailsPerDay: whole(env.ACCESS_REQUEST_EMAILS_PER_DAY, DEFAULTS.accessRequestEmailsPerDay, "ACCESS_REQUEST_EMAILS_PER_DAY"),
    runwayAlerts: flag(env.RUNWAY_ALERTS, DEFAULTS.runwayAlerts, "RUNWAY_ALERTS"),
    runwayAlertDays: whole(env.RUNWAY_ALERT_DAYS, DEFAULTS.runwayAlertDays, "RUNWAY_ALERT_DAYS"),
    runwayTotalCapShare: share(env.RUNWAY_TOTAL_CAP_SHARE, DEFAULTS.runwayTotalCapShare, "RUNWAY_TOTAL_CAP_SHARE"),
    burnAlert: flag(env.BURN_ALERT, DEFAULTS.burnAlert, "BURN_ALERT"),
    burnAlertMinHourWeekShare: share(env.BURN_ALERT_MIN_HOUR_WEEK_SHARE, DEFAULTS.burnAlertMinHourWeekShare, "BURN_ALERT_MIN_HOUR_WEEK_SHARE"),
    burnAlertBaselineMultiple: whole(env.BURN_ALERT_BASELINE_MULTIPLE, DEFAULTS.burnAlertBaselineMultiple, "BURN_ALERT_BASELINE_MULTIPLE"),
    burnAlertMinHourTokens: whole(env.BURN_ALERT_MIN_HOUR_TOKENS, DEFAULTS.burnAlertMinHourTokens, "BURN_ALERT_MIN_HOUR_TOKENS"),
    keySafetyAlerts: flag(env.KEY_SAFETY_ALERTS, DEFAULTS.keySafetyAlerts, "KEY_SAFETY_ALERTS"),
    heartbeatWatch: flag(env.HEARTBEAT_WATCH, DEFAULTS.heartbeatWatch, "HEARTBEAT_WATCH"),
    useDescriptions: flag(env.USE_DESCRIPTIONS, DEFAULTS.useDescriptions, "USE_DESCRIPTIONS"),
    useDescriptionDailyCap: whole(env.USE_DESCRIPTION_DAILY_CAP, DEFAULTS.useDescriptionDailyCap, "USE_DESCRIPTION_DAILY_CAP"),
    rawLogKeepDays: keepDays(env.RAW_LOG_KEEP_DAYS),
    securityOffGpt6: flag(env.SECURITY_OFF_GPT6, DEFAULTS.securityOffGpt6, "SECURITY_OFF_GPT6"),
    gpt6PresendGuard: guardMode(env.GPT6_PRESEND_GUARD),
    gpt6GuardTimeoutMs: whole(env.GPT6_GUARD_TIMEOUT_MS, DEFAULTS.gpt6GuardTimeoutMs, "GPT6_GUARD_TIMEOUT_MS"),
    gpt6TrustedWeeklyUsdCap: amount(env.GPT6_TRUSTED_WEEKLY_USD_CAP, DEFAULTS.gpt6TrustedWeeklyUsdCap, "GPT6_TRUSTED_WEEKLY_USD_CAP"),
    gpt6Clients: gpt6Clients(env.GPT6_CLIENTS),
    moderation: moderationMode(env.MODERATION),
    moderationBlockConfidence: share(env.MODERATION_BLOCK_CONFIDENCE, DEFAULTS.moderationBlockConfidence, "MODERATION_BLOCK_CONFIDENCE"),
    moderationAllowlist: moderationAllowlist(env.MODERATION_ALLOWLIST),
    moderationCooldownMinutes: whole(env.MODERATION_COOLDOWN_MINUTES, DEFAULTS.moderationCooldownMinutes, "MODERATION_COOLDOWN_MINUTES"),
    moderationDailyCap: whole(env.MODERATION_DAILY_CAP, DEFAULTS.moderationDailyCap, "MODERATION_DAILY_CAP"),
    allocator: allocatorMode(env.ALLOCATOR),
    allocatorStartTokens: whole(env.ALLOCATOR_START_TOKENS, DEFAULTS.allocatorStartTokens, "ALLOCATOR_START_TOKENS"),
    allocatorTriggerShare: share(env.ALLOCATOR_TRIGGER_SHARE, DEFAULTS.allocatorTriggerShare, "ALLOCATOR_TRIGGER_SHARE"),
    allocatorTimeoutMs: whole(env.ALLOCATOR_TIMEOUT_MS, DEFAULTS.allocatorTimeoutMs, "ALLOCATOR_TIMEOUT_MS"),
    allocatorGraceShare: share(env.ALLOCATOR_GRACE_SHARE, DEFAULTS.allocatorGraceShare, "ALLOCATOR_GRACE_SHARE"),
    detection: detection.rules,
    detectionStatus: detection.status,
  };
}

/** The paid plans' limits (plans.ts) and the GPT-6 launch bonus (gpt6-bonus.ts) from env, else their defaults. */
function planSettings(env: Record<string, unknown>): PlanSettingsConfig & Gpt6BonusSettingsConfig {
  const plans = {} as Record<Exclude<keyof PlanSettingsConfig, PlanCostKey>, number>;
  for (const [key, name] of Object.entries(PLAN_SETTING_ENV) as Array<[Exclude<keyof PlanSettingsConfig, PlanCostKey>, string]>) plans[key] = whole(env[name], PLAN_DEFAULTS[key], name);
  const b = GPT6_BONUS_DEFAULTS;
  return {
    ...plans,
    // ENG-317: the weekly real-token caps, parsed apart from the whole() loop (real tokens, not
    // dollars: the guard counts prompt + completion tokens).
    "planCost.lite": whole(env[PLAN_COST_ENV["planCost.lite"]], PLAN_COST_DEFAULTS["planCost.lite"], PLAN_COST_ENV["planCost.lite"]),
    "planCost.starter": whole(env[PLAN_COST_ENV["planCost.starter"]], PLAN_COST_DEFAULTS["planCost.starter"], PLAN_COST_ENV["planCost.starter"]),
    "planCost.plus": whole(env[PLAN_COST_ENV["planCost.plus"]], PLAN_COST_DEFAULTS["planCost.plus"], PLAN_COST_ENV["planCost.plus"]),
    "planCost.max": whole(env[PLAN_COST_ENV["planCost.max"]], PLAN_COST_DEFAULTS["planCost.max"], PLAN_COST_ENV["planCost.max"]),
    gpt6Bonus: flag(env.GPT6_BONUS, b.gpt6Bonus, "GPT6_BONUS"),
    gpt6BonusWeeklyUsd: amount(env.GPT6_BONUS_WEEKLY_USD, b.gpt6BonusWeeklyUsd, "GPT6_BONUS_WEEKLY_USD"),
    gpt6BonusEndsAt: env.GPT6_BONUS_ENDS_AT === undefined ? b.gpt6BonusEndsAt : instant(env.GPT6_BONUS_ENDS_AT, "GPT6_BONUS_ENDS_AT"),
    gpt6BonusDelayHours: whole(env.GPT6_BONUS_DELAY_HOURS, b.gpt6BonusDelayHours, "GPT6_BONUS_DELAY_HOURS"),
    gpt6BonusMaxOutputTokens: whole(env.GPT6_BONUS_MAX_OUTPUT_TOKENS, b.gpt6BonusMaxOutputTokens, "GPT6_BONUS_MAX_OUTPUT_TOKENS"),
    gpt6BonusRunRateUsdPerWeek: env.GPT6_BONUS_RUN_RATE_USD_PER_WEEK === undefined ? undefined : usd(env.GPT6_BONUS_RUN_RATE_USD_PER_WEEK, 0, "GPT6_BONUS_RUN_RATE_USD_PER_WEEK"),
  };
}

/** The registry providers' settings from env (REGISTRY_ENV), else their defaults. */
function registrySettings(env: Record<string, unknown>): RegistrySettingsConfig {
  const d = REGISTRY_DEFAULTS;
  const list = (name: string, fallback: readonly string[], valid: (value: readonly unknown[]) => boolean, rule: string): readonly string[] => {
    const raw = text(env[name]);
    if (raw === undefined) return fallback;
    const parts = raw.toLowerCase() === "none" ? [] : raw.split(",").map((part) => part.trim()).filter(Boolean);
    // ENG-785: the old Standard DeepSeek id is a hidden alias of the 1214 model.
    const normalized = parts.map((part) => canonicalModelId(part));
    if (!valid(normalized)) throw new ConfigError(`${name} must be ${rule} (got "${raw}").`);
    return normalized;
  };
  const status = (name: string, fallback: ProviderStatus): ProviderStatus => {
    const raw = text(env[name])?.toLowerCase();
    if (raw === undefined) return fallback;
    if (!(PROVIDER_STATUSES as readonly string[]).includes(raw)) {
      console.warn(invalidProviderStatusMessage(name, raw));
      return "paused";
    }
    return raw as ProviderStatus;
  };
  const plans = (name: string, fallback: ProviderPlans): ProviderPlans => {
    const raw = text(env[name])?.toLowerCase();
    if (raw === undefined) return fallback;
    if (!(PROVIDER_PLANS as readonly string[]).includes(raw)) throw new ConfigError(`${name} must be "pro" or "all" (got "${raw}").`);
    return raw as ProviderPlans;
  };
  const share = (name: string, fallback: number): number => {
    const raw = text(env[name]);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!isFirstChoicePercent(value)) throw new ConfigError(`${name} must be a whole percent, 0 to 100 (got "${raw}").`);
    return value;
  };
  const idList = (name: string, fallback: readonly number[]): readonly number[] => {
    const raw = text(env[name]);
    if (raw === undefined) return fallback;
    const parts = raw.toLowerCase() === "none" ? [] : raw.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);
    const ids = [...new Set(parts.map((part) => Number(part)))];
    if (!ids.every((id) => Number.isSafeInteger(id) && id > 0)) throw new ConfigError(`${name} must be numeric GitHub ids (got "${raw}").`);
    return ids;
  };
  const providers = (name: string, fallback: readonly string[]): readonly string[] => {
    const raw = text(env[name]);
    if (raw === undefined) return fallback;
    const parts = raw.toLowerCase() === "none" ? [] : raw.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);
    if (!parts.every((part) => isProviderId(part))) throw new ConfigError(`${name} must be a comma-separated list of provider ids (got "${raw}").`);
    return [...new Set(parts)];
  };
  return {
    "providerStatus.openrouter": status("OPENROUTER_STATUS", d["providerStatus.openrouter"]),
    "providerCredit.openrouter": amount(env.OPENROUTER_CREDIT_USD, d["providerCredit.openrouter"], "OPENROUTER_CREDIT_USD"),
    "providerWeeklyCredit.openrouter": usd(env.OPENROUTER_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.openrouter"]!, "OPENROUTER_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.openrouter": usd(env.OPENROUTER_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.openrouter"]!, "OPENROUTER_PERSON_WEEKLY_USD"),
    "providerOptIn.openrouter": flag(env.OPENROUTER_OPT_IN, d["providerOptIn.openrouter"], "OPENROUTER_OPT_IN"),
    "providerPlans.openrouter": plans("OPENROUTER_PLANS", d["providerPlans.openrouter"]),
    "providerModels.openrouter": list("OPENROUTER_MODELS", d["providerModels.openrouter"], isRegistryModelList, "a comma-separated list of OpenRouter model ids"),
    "providerAllowlist.openrouter": idList("OPENROUTER_ALLOWLIST", d["providerAllowlist.openrouter"]),
    "providerAllowlistOnly.openrouter": flag(env.OPENROUTER_ALLOWLIST_ONLY, d["providerAllowlistOnly.openrouter"], "OPENROUTER_ALLOWLIST_ONLY"),
    performanceRouting: flag(env.PERFORMANCE_ROUTING, d.performanceRouting, "PERFORMANCE_ROUTING"),
    tieredSpeedRouting: flag(env.TIERED_SPEED_ROUTING, d.tieredSpeedRouting, "TIERED_SPEED_ROUTING"),
    "tierMinTokensPerSecond.internal": whole(env.TIER_MIN_TOKENS_PER_SECOND_INTERNAL, d["tierMinTokensPerSecond.internal"], "TIER_MIN_TOKENS_PER_SECOND_INTERNAL"),
    "tierMinTokensPerSecond.paid": whole(env.TIER_MIN_TOKENS_PER_SECOND_PAID, d["tierMinTokensPerSecond.paid"], "TIER_MIN_TOKENS_PER_SECOND_PAID"),
    "tierMinTokensPerSecond.free": whole(env.TIER_MIN_TOKENS_PER_SECOND_FREE, d["tierMinTokensPerSecond.free"], "TIER_MIN_TOKENS_PER_SECOND_FREE"),
    "tierTargetTokensPerSecond.paid": whole(env.TIER_TARGET_TOKENS_PER_SECOND_PAID, d["tierTargetTokensPerSecond.paid"], "TIER_TARGET_TOKENS_PER_SECOND_PAID"),
    "tierPriority.internal": providers("TIER_PRIORITY_INTERNAL", d["tierPriority.internal"]),
    "tierPriority.paid": providers("TIER_PRIORITY_PAID", d["tierPriority.paid"]),
    "tierPriority.free": providers("TIER_PRIORITY_FREE", d["tierPriority.free"]),
    "tierExcludeFromFirst.free": providers("TIER_EXCLUDE_FROM_FIRST_FREE", d["tierExcludeFromFirst.free"]),
    tierEvaluationIntervalMs: whole(env.TIER_EVALUATION_INTERVAL_MS, d.tierEvaluationIntervalMs, "TIER_EVALUATION_INTERVAL_MS"),
    tierSwitchEvaluations: whole(env.TIER_SWITCH_EVALUATIONS, d.tierSwitchEvaluations, "TIER_SWITCH_EVALUATIONS"),
    tierSwitchSpeedMarginPercent: whole(env.TIER_SWITCH_SPEED_MARGIN_PERCENT, d.tierSwitchSpeedMarginPercent, "TIER_SWITCH_SPEED_MARGIN_PERCENT"),
    tierMeasureWindowMs: whole(env.TIER_MEASURE_WINDOW_MS, d.tierMeasureWindowMs, "TIER_MEASURE_WINDOW_MS"),
    "tierMaxTtftMs.internal": whole(env.TIER_MAX_TTFT_MS_INTERNAL, d["tierMaxTtftMs.internal"], "TIER_MAX_TTFT_MS_INTERNAL"),
    "tierMaxTtftMs.paid": whole(env.TIER_MAX_TTFT_MS_PAID, d["tierMaxTtftMs.paid"], "TIER_MAX_TTFT_MS_PAID"),
    "tierMaxTtftMs.free": whole(env.TIER_MAX_TTFT_MS_FREE, d["tierMaxTtftMs.free"], "TIER_MAX_TTFT_MS_FREE"),
    tierTtftBaselineRatioPercent: whole(env.TIER_TTFT_BASELINE_RATIO_PERCENT, d.tierTtftBaselineRatioPercent, "TIER_TTFT_BASELINE_RATIO_PERCENT"),
    ultraTargetTps: whole(env.ULTRA_TARGET_TPS, d.ultraTargetTps, "ULTRA_TARGET_TPS"),
    ultraFloorTps: whole(env.ULTRA_FLOOR_TPS, d.ultraFloorTps, "ULTRA_FLOOR_TPS"),
    adaptiveSelectorShadow: flag(env.ADAPTIVE_SELECTOR_SHADOW, d.adaptiveSelectorShadow, "ADAPTIVE_SELECTOR_SHADOW"),
    alwaysStreamUpstream: flag(env.ALWAYS_STREAM_UPSTREAM, d.alwaysStreamUpstream, "ALWAYS_STREAM_UPSTREAM"),
    selectorUsePerAttempt: flag(env.SELECTOR_USE_PER_ATTEMPT, d.selectorUsePerAttempt, "SELECTOR_USE_PER_ATTEMPT"),
    selectorRecentWindowMs: whole(env.SELECTOR_RECENT_WINDOW_MS, d.selectorRecentWindowMs, "SELECTOR_RECENT_WINDOW_MS"),
    selectorBaselineWindowMs: whole(env.SELECTOR_BASELINE_WINDOW_MS, d.selectorBaselineWindowMs, "SELECTOR_BASELINE_WINDOW_MS"),
    selectorMinRecentSamples: whole(env.SELECTOR_MIN_RECENT_SAMPLES, d.selectorMinRecentSamples, "SELECTOR_MIN_RECENT_SAMPLES"),
    selectorMinBaselineSamples: whole(env.SELECTOR_MIN_BASELINE_SAMPLES, d.selectorMinBaselineSamples, "SELECTOR_MIN_BASELINE_SAMPLES"),
    selectorMinSuccessPercent: whole(env.SELECTOR_MIN_SUCCESS_PERCENT, d.selectorMinSuccessPercent, "SELECTOR_MIN_SUCCESS_PERCENT"),
    selectorMinReliabilityAttempts: whole(env.SELECTOR_MIN_RELIABILITY_ATTEMPTS, d.selectorMinReliabilityAttempts, "SELECTOR_MIN_RELIABILITY_ATTEMPTS"),
    selectorMaxSampleAgeMs: whole(env.SELECTOR_MAX_SAMPLE_AGE_MS, d.selectorMaxSampleAgeMs, "SELECTOR_MAX_SAMPLE_AGE_MS"),
    selectorEvaluationIntervalMs: whole(env.SELECTOR_EVALUATION_INTERVAL_MS, d.selectorEvaluationIntervalMs, "SELECTOR_EVALUATION_INTERVAL_MS"),
    selectorDwellEvaluations: whole(env.SELECTOR_DWELL_EVALUATIONS, d.selectorDwellEvaluations, "SELECTOR_DWELL_EVALUATIONS"),
    "modelPersonWeeklyUsd.glm-5.3-flash": usd(env.GLM_5_3_FLASH_PERSON_WEEKLY_USD, d["modelPersonWeeklyUsd.glm-5.3-flash"]!, "GLM_5_3_FLASH_PERSON_WEEKLY_USD"),
    "modelPersonWeeklyUsd.kimi-k3.1-pro": usd(env.KIMI_PERSON_WEEKLY_USD, d["modelPersonWeeklyUsd.kimi-k3.1-pro"]!, "KIMI_PERSON_WEEKLY_USD"),
    "providerStatus.openrelay": status("OPENRELAY_STATUS", d["providerStatus.openrelay"]),
    "providerCredit.openrelay": amount(env.OPENRELAY_CREDIT_USD, d["providerCredit.openrelay"], "OPENRELAY_CREDIT_USD"),
    "providerWeeklyCredit.openrelay": usd(env.OPENRELAY_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.openrelay"]!, "OPENRELAY_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.openrelay": usd(env.OPENRELAY_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.openrelay"]!, "OPENRELAY_PERSON_WEEKLY_USD"),
    "providerOptIn.openrelay": flag(env.OPENRELAY_OPT_IN, d["providerOptIn.openrelay"], "OPENRELAY_OPT_IN"),
    "providerPlans.openrelay": plans("OPENRELAY_PLANS", d["providerPlans.openrelay"]),
    "providerModels.openrelay": list("OPENRELAY_MODELS", d["providerModels.openrelay"], isRegistryModelList, "a comma-separated list of Open Relay model ids"),
    "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214": usd(env.OPENRELAY_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH, d["modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214"]!, "OPENRELAY_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH"),
    "modelWeeklyCredit.openrelay.kimi-k3.1-pro": usd(env.OPENRELAY_WEEKLY_CREDIT_KIMI_K3_1_PRO, d["modelWeeklyCredit.openrelay.kimi-k3.1-pro"]!, "OPENRELAY_WEEKLY_CREDIT_KIMI_K3_1_PRO"),
    "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": share("OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH", d["firstChoicePercent.openrelay.deepseek-v4.1-flash-1214"]),
    "luminalShortPromptPercent.deepseek-v4.1-flash-1214": share("LUMINAL_SHORT_PROMPT_PERCENT_DEEPSEEK_V4_1_FLASH", d["luminalShortPromptPercent.deepseek-v4.1-flash-1214"]),
    // ENG-385: the canary cap's force is a runtime setting only (no env name).
    "percent.force.openrelay.deepseek-v4.1-flash-1214": d["percent.force.openrelay.deepseek-v4.1-flash-1214"],
    "providerStatus.deepinfra": status("DEEPINFRA_STATUS", d["providerStatus.deepinfra"]),
    "providerCredit.deepinfra": amount(env.DEEPINFRA_CREDIT_USD, d["providerCredit.deepinfra"], "DEEPINFRA_CREDIT_USD"),
    "providerWeeklyCredit.deepinfra": usd(env.DEEPINFRA_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.deepinfra"]!, "DEEPINFRA_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.deepinfra": usd(env.DEEPINFRA_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.deepinfra"]!, "DEEPINFRA_PERSON_WEEKLY_USD"),
    "providerOptIn.deepinfra": flag(env.DEEPINFRA_OPT_IN, d["providerOptIn.deepinfra"], "DEEPINFRA_OPT_IN"),
    "providerPlans.deepinfra": plans("DEEPINFRA_PLANS", d["providerPlans.deepinfra"]),
    "providerModels.deepinfra": list("DEEPINFRA_MODELS", d["providerModels.deepinfra"], isRegistryModelList, "a comma-separated list of DeepInfra model ids"),
    "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214": usd(env.DEEPINFRA_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH, d["modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214"]!, "DEEPINFRA_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH"),
    "modelWeeklyCredit.deepinfra.kimi-k3.1-pro": usd(env.DEEPINFRA_WEEKLY_CREDIT_KIMI_K3_1_PRO, d["modelWeeklyCredit.deepinfra.kimi-k3.1-pro"]!, "DEEPINFRA_WEEKLY_CREDIT_KIMI_K3_1_PRO"),
    "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": share("DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH", d["firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214"]),
    "percent.force.deepinfra.deepseek-v4.1-flash-1214": d["percent.force.deepinfra.deepseek-v4.1-flash-1214"],
    "firstChoicePercent.deepinfra.kimi-k3.1-pro": share("DEEPINFRA_FIRST_CHOICE_PERCENT_KIMI_K3_1_PRO", d["firstChoicePercent.deepinfra.kimi-k3.1-pro"]),
    "percent.force.deepinfra.kimi-k3.1-pro": d["percent.force.deepinfra.kimi-k3.1-pro"],
    "providerStatus.relace": status("RELACE_STATUS", d["providerStatus.relace"]),
    "providerCredit.relace": amount(env.RELACE_CREDIT_USD, d["providerCredit.relace"], "RELACE_CREDIT_USD"),
    "providerWeeklyCredit.relace": usd(env.RELACE_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.relace"]!, "RELACE_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.relace": usd(env.RELACE_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.relace"]!, "RELACE_PERSON_WEEKLY_USD"),
    "providerOptIn.relace": flag(env.RELACE_OPT_IN, d["providerOptIn.relace"], "RELACE_OPT_IN"),
    "providerPlans.relace": plans("RELACE_PLANS", d["providerPlans.relace"]),
    "providerModels.relace": list("RELACE_MODELS", d["providerModels.relace"], isRegistryModelList, "a comma-separated list of Relace model ids"),
    "modelWeeklyCredit.relace.deepseek-v4.1-flash-1214": usd(env.RELACE_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH, d["modelWeeklyCredit.relace.deepseek-v4.1-flash-1214"]!, "RELACE_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH"),
    "firstChoicePercent.relace.deepseek-v4.1-flash-1214": share("RELACE_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH", d["firstChoicePercent.relace.deepseek-v4.1-flash-1214"]),
    "percent.force.relace.deepseek-v4.1-flash-1214": d["percent.force.relace.deepseek-v4.1-flash-1214"],
    "providerStatus.inferact": status("INFERACT_STATUS", d["providerStatus.inferact"]),
    "providerCredit.inferact": amount(env.INFERACT_CREDIT_USD, d["providerCredit.inferact"], "INFERACT_CREDIT_USD"),
    "providerWeeklyCredit.inferact": usd(env.INFERACT_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.inferact"]!, "INFERACT_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.inferact": usd(env.INFERACT_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.inferact"]!, "INFERACT_PERSON_WEEKLY_USD"),
    "providerOptIn.inferact": flag(env.INFERACT_OPT_IN, d["providerOptIn.inferact"], "INFERACT_OPT_IN"),
    "providerPlans.inferact": plans("INFERACT_PLANS", d["providerPlans.inferact"]),
    "providerModels.inferact": list("INFERACT_MODELS", d["providerModels.inferact"], isRegistryModelList, "a comma-separated list of Inferact model ids"),
    "modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214": usd(env.INFERACT_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH, d["modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214"]!, "INFERACT_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH"),
    "firstChoicePercent.inferact.deepseek-v4.1-flash-1214": share("INFERACT_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH", d["firstChoicePercent.inferact.deepseek-v4.1-flash-1214"]),
    "percent.force.inferact.deepseek-v4.1-flash-1214": d["percent.force.inferact.deepseek-v4.1-flash-1214"],
    "providerStatus.fireworks": status("FIREWORKS_STATUS", d["providerStatus.fireworks"]),
    "providerCredit.fireworks": amount(env.FIREWORKS_CREDIT_USD, d["providerCredit.fireworks"], "FIREWORKS_CREDIT_USD"),
    "providerWeeklyCredit.fireworks": usd(env.FIREWORKS_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.fireworks"]!, "FIREWORKS_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.fireworks": usd(env.FIREWORKS_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.fireworks"]!, "FIREWORKS_PERSON_WEEKLY_USD"),
    "providerOptIn.fireworks": flag(env.FIREWORKS_OPT_IN, d["providerOptIn.fireworks"], "FIREWORKS_OPT_IN"),
    "providerPlans.fireworks": plans("FIREWORKS_PLANS", d["providerPlans.fireworks"]),
    "providerModels.fireworks": list("FIREWORKS_MODELS", d["providerModels.fireworks"], isRegistryModelList, "a comma-separated list of Fireworks model ids"),
    "providerLowBalance.fireworks": amount(env.FIREWORKS_LOW_BALANCE_USD, d["providerLowBalance.fireworks"], "FIREWORKS_LOW_BALANCE_USD"),
    "providerAllowlist.fireworks": idList("FIREWORKS_ALLOWLIST", d["providerAllowlist.fireworks"]),
    "providerStatus.autoloops": status("AUTOLOOPS_STATUS", d["providerStatus.autoloops"]),
    "providerCredit.autoloops": amount(env.AUTOLOOPS_CREDIT_USD, d["providerCredit.autoloops"], "AUTOLOOPS_CREDIT_USD"),
    "providerWeeklyCredit.autoloops": usd(env.AUTOLOOPS_WEEKLY_CREDIT_USD, d["providerWeeklyCredit.autoloops"]!, "AUTOLOOPS_WEEKLY_CREDIT_USD"),
    "providerPersonWeeklyUsd.autoloops": usd(env.AUTOLOOPS_PERSON_WEEKLY_USD, d["providerPersonWeeklyUsd.autoloops"]!, "AUTOLOOPS_PERSON_WEEKLY_USD"),
    "providerOptIn.autoloops": flag(env.AUTOLOOPS_OPT_IN, d["providerOptIn.autoloops"], "AUTOLOOPS_OPT_IN"),
    "providerPlans.autoloops": plans("AUTOLOOPS_PLANS", d["providerPlans.autoloops"]),
    "providerModels.autoloops": list("AUTOLOOPS_MODELS", d["providerModels.autoloops"], isRegistryModelList, "a comma-separated list of Autoloops model ids"),
    "providerAllowlist.autoloops": idList("AUTOLOOPS_ALLOWLIST", d["providerAllowlist.autoloops"]),
    "modelWeeklyCredit.autoloops.deepseek-v4.1-flash-1017": usd(env.AUTOLOOPS_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH, d["modelWeeklyCredit.autoloops.deepseek-v4.1-flash-1017"]!, "AUTOLOOPS_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH"),
    "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214": share("AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH", d["firstChoicePercent.autoloops.deepseek-v4.1-flash-1214"]),
    "percent.force.autoloops.deepseek-v4.1-flash-1214": d["percent.force.autoloops.deepseek-v4.1-flash-1214"],
    "firstChoicePercent.autoloops.deepseek-v4.1-flash-1017": share("AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH", d["firstChoicePercent.autoloops.deepseek-v4.1-flash-1017"]),
    "percent.force.autoloops.deepseek-v4.1-flash-1017": d["percent.force.autoloops.deepseek-v4.1-flash-1017"],
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * A secret that may be split into parts: Cloudflare caps one secret at about 5 KB, so a longer
 * value is stored as NAME, NAME_2, NAME_3, ... and joined here in order (up to NAME_9). NAME
 * alone, unsplit, still works.
 */
export function joinedSecret(env: Record<string, unknown>, name: string): string | undefined {
  const first = env[name];
  if (typeof first !== "string") return first === undefined ? undefined : String(first);
  let joined = first;
  for (let part = 2; part <= 9; part++) {
    const next = env[`${name}_${part}`];
    if (typeof next !== "string") break;
    joined += next;
  }
  return joined;
}

function googleClient(env: Record<string, unknown>): { clientId: string; clientSecret: string } | undefined {
  const clientId = text(env.GOOGLE_CLIENT_ID);
  const clientSecret = text(env.GOOGLE_CLIENT_SECRET);
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

function required(env: Record<string, unknown>, name: string): string {
  const value = text(env[name]);
  if (!value) throw new ConfigError(`${name} is required.`);
  return value;
}

/**
 * The fewest and most days of raw log RAW_LOG_KEEP_DAYS may keep. The fewest: the longest window
 * read from the raw log is 30 days (the Health view, the allocator's history), plus a day. The
 * most: a little over a year. There is no "keep everything".
 */
export const RAW_LOG_MIN_KEEP_DAYS = 31;
export const RAW_LOG_MAX_KEEP_DAYS = 400;

/** RAW_LOG_MIN_KEEP_DAYS to RAW_LOG_MAX_KEEP_DAYS. */
export function isKeepDays(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= RAW_LOG_MIN_KEEP_DAYS && value <= RAW_LOG_MAX_KEEP_DAYS;
}

/**
 * A keep setting written before the cap (0 once meant "keep everything", and up to 3650 was
 * allowed) as the days kept now: RAW_LOG_MAX_KEEP_DAYS. Never a silent "forever".
 */
export function legacyKeepDays(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && (value === 0 || value > RAW_LOG_MAX_KEEP_DAYS) ? RAW_LOG_MAX_KEEP_DAYS : undefined;
}

function keepDays(value: unknown): number {
  const days = whole(value, DEFAULTS.rawLogKeepDays, "RAW_LOG_KEEP_DAYS");
  if (isKeepDays(days)) return days;
  const capped = legacyKeepDays(days);
  if (capped === undefined) throw new ConfigError(`RAW_LOG_KEEP_DAYS must be ${RAW_LOG_MIN_KEEP_DAYS} to ${RAW_LOG_MAX_KEEP_DAYS} (got "${days}").`);
  if (!warnedKeepDays) console.warn(`RAW_LOG_KEEP_DAYS=${days} is no longer allowed (there is no "keep everything"); keeping ${capped} days.`);
  warnedKeepDays = true;
  return capped;
}

/** The config is read on every request; the capped-setting warning is logged once per isolate. */
let warnedKeepDays = false;

function whole(value: unknown, fallback: number, name: string): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw.replace(/_/g, ""));
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new ConfigError(`${name} must be a whole number (got "${raw}").`);
  return parsed;
}

/**
 * A moment as Unix ms, from an ISO time ("2026-11-20T00:00:00Z") or Unix ms. Undefined when unset
 * or "none"/"off".
 */
export function parseInstant(value: unknown): number | undefined | "invalid" {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : "invalid";
  if (typeof value !== "string") return "invalid";
  const raw = value.trim();
  if (raw === "" || ["none", "off"].includes(raw.toLowerCase())) return undefined;
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : "invalid";
  }
  // A date and a time with its zone, so nobody gets a cutoff in the server's local time.
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(raw)) return "invalid";
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : "invalid";
}

/**
 * ENG-331: accounts that get per-model weekly caps until a moment, from PLAN_STACKED_UNTIL (a JSON
 * object of numeric account id to an ISO time or Unix ms). Malformed input is ignored.
 */
function stackedUntil(value: unknown): Record<string, number> {
  const raw = text(value);
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, number> = {};
  for (const [key, at] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[1-9][0-9]*$/.test(key) || String(Number(key)) !== key) continue;
    const ms = parseInstant(at);
    if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) out[key] = ms;
  }
  return out;
}

function instant(value: unknown, name: string): number | undefined {
  const parsed = parseInstant(text(value));
  if (parsed === "invalid") throw new ConfigError(`${name} must be an ISO time like 2026-11-20T00:00:00Z, Unix ms, or "none" (got "${String(value)}").`);
  return parsed;
}

/** A share from 0 to 1. */
function share(value: unknown, fallback: number, name: string): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) throw new ConfigError(`${name} must be a number from 0 to 1 (got "${raw}").`);
  return parsed;
}

/** A number of dollars, always set. */
function amount(value: unknown, fallback: number, name: string): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new ConfigError(`${name} must be a number of dollars (got "${raw}").`);
  return parsed;
}

/** A price in dollars and cents ("3.99", "10"): never more than two decimals, so it shows exactly. */
function price(value: unknown, fallback: number, name: string): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new ConfigError(`${name} must be dollars and cents, e.g. "3.99" (got "${raw}").`);
  return Number(raw);
}

/** TOPUP_MIN_QUANTITY and TOPUP_MAX_QUANTITY: 1 to 100 units, the minimum no more than the maximum. */
function quantities(env: Record<string, unknown>): { minQuantity: number; maxQuantity: number } {
  const minQuantity = whole(env.TOPUP_MIN_QUANTITY, DEFAULTS.topupMinQuantity, "TOPUP_MIN_QUANTITY");
  const maxQuantity = whole(env.TOPUP_MAX_QUANTITY, DEFAULTS.topupMaxQuantity, "TOPUP_MAX_QUANTITY");
  if (minQuantity < 1 || maxQuantity > 100 || minQuantity > maxQuantity) {
    throw new ConfigError(`TOPUP_MIN_QUANTITY and TOPUP_MAX_QUANTITY must be 1 to 100 with the minimum no more than the maximum (got ${minQuantity} and ${maxQuantity}).`);
  }
  return { minQuantity, maxQuantity };
}

/** TOPUP_USAGE_MULTIPLIER: usage dollars per dollar paid, 0.5 to 5. */
function multiplier(value: unknown): number {
  const raw = text(value);
  if (raw === undefined) return DEFAULTS.topupUsageMultiplier;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 5) throw new ConfigError(`TOPUP_USAGE_MULTIPLIER must be a number from 0.5 to 5 (got "${raw}").`);
  return parsed;
}

/** PRO_OPEN_MODELS_MULTIPLIER: a number from 1 to 100 (default 4). */
function proMultiplier(value: unknown): number {
  const raw = text(value);
  if (raw === undefined) return DEFAULTS.proOpenModelsMultiplier;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < PRO_MULTIPLIER_MIN || parsed > PRO_MULTIPLIER_MAX) {
    throw new ConfigError(`PRO_OPEN_MODELS_MULTIPLIER must be a number from ${PRO_MULTIPLIER_MIN} to ${PRO_MULTIPLIER_MAX} (got "${raw}").`);
  }
  return parsed;
}

export const PRO_MULTIPLIER_MIN = 1;
export const PRO_MULTIPLIER_MAX = 100;

/** PRO_VALUE_LINE: one short sentence, at most 80 characters. */
function valueLine(value: unknown): string {
  const raw = text(value);
  if (raw === undefined) return DEFAULTS.proValueLine;
  if (raw.length > 80 || /[\r\n]/.test(raw)) throw new ConfigError(`PRO_VALUE_LINE must be one line of at most 80 characters (got "${raw}").`);
  return raw;
}

/** The plans' Stripe Price ids; a missing one leaves that plan unavailable. */
function planPrices(env: Record<string, unknown>): NonNullable<StripeConfig["prices"]> {
  const prices: NonNullable<StripeConfig["prices"]> = {};
  for (const [plan, name] of [
    ["lite", "STRIPE_PRICE_LITE"],
    ["starter", "STRIPE_PRICE_STARTER"],
    ["plus", "STRIPE_PRICE_PLUS"],
    ["max", "STRIPE_PRICE_MAX"],
    ["fast20", "STRIPE_PRICE_FAST20"],
    ["fast60", "STRIPE_PRICE_FAST60"],
    ["fast129", "STRIPE_PRICE_FAST129"],
    ["fast500", "STRIPE_PRICE_FAST500"],
  ] as const) {
    const id = stripeId(env[name], "price_", name);
    if (id) prices[plan] = id;
  }
  return prices;
}

function stripeId(value: unknown, prefix: string, name: string): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  if (!raw.startsWith(prefix) || !/^[A-Za-z0-9_]+$/.test(raw)) throw new ConfigError(`${name} must be a Stripe id starting with ${prefix} (got "${raw}").`);
  return raw;
}

/** WEB_SIGNUP_URL (or WEB_API_URL): an https URL with a path and nothing after it (no query, no fragment). */
function webSignupUrl(value: unknown, name = "WEB_SIGNUP_URL", fallback = DEFAULT_WEB_SIGNUP_URL): string {
  const raw = httpsUrl(value, name);
  if (raw === undefined) return fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an https URL.`);
  }
  if (url.search || url.hash || url.username || url.password || url.href !== raw) throw new ConfigError(`${name} must be a plain https URL like ${fallback}.`);
  return raw;
}

function httpsUrl(value: unknown, name: string): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  if (!/^https:\/\/\S+$/.test(raw)) throw new ConfigError(`${name} must be an https URL.`);
  return raw;
}

function webhookUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("ALERT_WEBHOOK_URL must be an https URL.");
  }
  if (url.protocol !== "https:") throw new ConfigError("ALERT_WEBHOOK_URL must be an https URL.");
  return raw;
}

function emailAddress(value: unknown, name: string): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  if (!/^[^\s@<>"(),;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(raw)) throw new ConfigError(`${name} must be one email address (got "${raw}").`);
  return raw;
}

/** "name <address>" or a bare address, one line. */
function sender(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  if (!/^([^<>\r\n"]*<[^\s@<>"(),;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}>|[^\s@<>"(),;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/.test(raw)) {
    throw new ConfigError(`EMAIL_FROM must be "name <address>" or one email address (got "${raw}").`);
  }
  return raw;
}

function alertKind(value: unknown): AlertKind {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return "auto";
  if (raw === "auto" || raw === "discord" || raw === "slack" || raw === "telegram") return raw;
  throw new ConfigError(`ALERT_WEBHOOK_KIND must be auto, discord, slack or telegram (got "${raw}").`);
}

/** Dollars. `none` (or `off`) turns the cap off; unset means the default. */
function usd(value: unknown, fallback: number, name: string): number | undefined {
  const raw = text(value);
  if (raw === undefined) return fallback;
  if (["none", "off"].includes(raw.toLowerCase())) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new ConfigError(`${name} must be a number of dollars or "none" (got "${raw}").`);
  return parsed;
}

/** CACHED_TOKEN_WEIGHT (0 to 1) when set; otherwise 0 when COUNT_CACHED_TOKENS is false, else the default. */
function cachedWeight(env: Record<string, unknown>): number {
  const raw = text(env.CACHED_TOKEN_WEIGHT);
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) throw new ConfigError(`CACHED_TOKEN_WEIGHT must be a number from 0 to 1 (got "${raw}").`);
    return parsed;
  }
  return flag(env.COUNT_CACHED_TOKENS, DEFAULTS.countCachedTokens, "COUNT_CACHED_TOKENS") ? DEFAULTS.cachedTokenWeight : 0;
}

/** Unset or empty (or "none") means no pinned host. */
function providerOrder(value: unknown): readonly string[] {
  const slugs = splitList(value) ?? DEFAULTS.openRouterProviderOrder;
  if (!isProviderSlugList(slugs)) throw new ConfigError(`OPENROUTER_PROVIDER_ORDER must be up to 10 comma-separated provider slugs, e.g. "deepinfra,novita" (got "${String(value)}").`);
  return slugs;
}

/** Unset means native precision and wider; empty (or "none") means no precision filter. */
function quantizations(value: unknown): readonly Quantization[] {
  const levels = splitList(value) ?? DEFAULTS.openRouterQuantizations;
  if (!isQuantizationList(levels)) throw new ConfigError(`OPENROUTER_QUANTIZATIONS must be comma-separated OpenRouter quantization levels, e.g. "fp8,bf16" (got "${String(value)}").`);
  return levels;
}

function dataCollection(value: unknown): DataCollection {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.openRouterDataCollection;
  if (raw === "allow" || raw === "deny") return raw;
  throw new ConfigError(`OPENROUTER_DATA_COLLECTION must be "deny" or "allow" (got "${raw}").`);
}

function hostCooldown(value: unknown): number {
  const minutes = whole(value, DEFAULTS.openRouterHostCooldownMinutes, "OPENROUTER_HOST_COOLDOWN_MINUTES");
  if (minutes > MAX_HOST_COOLDOWN_MINUTES) throw new ConfigError(`OPENROUTER_HOST_COOLDOWN_MINUTES must be 0 to ${MAX_HOST_COOLDOWN_MINUTES} (got "${minutes}").`);
  return minutes;
}

function alertMode(value: unknown, fallback: AccessRequestAlerts, name: string): AccessRequestAlerts {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return fallback;
  if ((ACCESS_REQUEST_ALERT_MODES as readonly string[]).includes(raw)) return raw as AccessRequestAlerts;
  throw new ConfigError(`${name} must be "each", "daily" or "off" (got "${raw}").`);
}

function paymentReviewAuto(value: unknown): FreeConfig["paymentReviewAuto"] {
  const raw = text(value)?.toLowerCase() ?? "shadow";
  if (raw === "off" || raw === "shadow" || raw === "on") return raw;
  throw new ConfigError('PAYMENT_REVIEW_AUTO must be "off", "shadow" or "on".');
}

function guardMode(value: unknown): GuardMode {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.gpt6PresendGuard;
  if ((GUARD_MODES as readonly string[]).includes(raw)) return raw as GuardMode;
  throw new ConfigError(`GPT6_PRESEND_GUARD must be "off" or "enforce" (got "${raw}").`);
}

function gpt6Clients(value: unknown): Gpt6Clients {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.gpt6Clients;
  if ((GPT6_CLIENTS as readonly string[]).includes(raw)) return raw as Gpt6Clients;
  throw new ConfigError(`GPT6_CLIENTS must be "autopilot" or "all" (got "${raw}").`);
}

function accessRequestAlerts(value: unknown): AccessRequestAlerts {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.accessRequestAlerts;
  if ((ACCESS_REQUEST_ALERT_MODES as readonly string[]).includes(raw)) return raw as AccessRequestAlerts;
  throw new ConfigError(`ACCESS_REQUEST_ALERTS must be "each", "daily" or "off" (got "${raw}").`);
}

function moderationMode(value: unknown): ModerationMode {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.moderation;
  if ((MODERATION_MODES as readonly string[]).includes(raw)) return raw as ModerationMode;
  throw new ConfigError(`MODERATION must be "off", "shadow" or "enforce" (got "${raw}").`);
}

function broadcastEmailProvider(value: unknown): BroadcastEmailProvider {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return "resend";
  if ((BROADCAST_EMAIL_PROVIDERS as readonly string[]).includes(raw)) return raw as BroadcastEmailProvider;
  throw new ConfigError(`BROADCAST_EMAIL_PROVIDER must be "resend" or "cloudflare" (got "${raw}").`);
}

function freePlanMode(value: unknown): FreePlanMode {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return FREE_PLAN_DEFAULTS.freePlan;
  if ((FREE_PLAN_MODES as readonly string[]).includes(raw)) return raw as FreePlanMode;
  throw new ConfigError(`FREE_PLAN must be "on" or "off" (got "${raw}").`);
}

/** Comma-separated addresses the pilot sign-up lets in (PILOT_EMAILS); an entry starting with "@" matches that domain. */
function pilotEmails(value: unknown): string[] {
  return (text(value) ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
}

function allocatorMode(value: unknown): AllocatorMode {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.allocator;
  if ((ALLOCATOR_MODES as readonly string[]).includes(raw)) return raw as AllocatorMode;
  throw new ConfigError(`ALLOCATOR must be "on" or "off" (got "${raw}").`);
}

/** ENG-317: the weekly real-token guard's mode (PLAN_COST_GUARD), "observe" by default. */
function costGuardMode(value: unknown): CostGuardMode {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.planCostGuard;
  if ((COST_GUARD_MODES as readonly string[]).includes(raw)) return raw as CostGuardMode;
  throw new ConfigError(`PLAN_COST_GUARD must be "off", "observe" or "enforce" (got "${raw}").`);
}

/** Comma-separated GitHub logins or ids, trimmed and lowercased; throws a ConfigError naming `name` on a bad entry. */
function peopleList(value: unknown, name: string): readonly string[] {
  const entries = (text(value) ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const entry of entries) if (!isAllowlistEntry(entry)) throw new ConfigError(`${name} must be comma-separated GitHub logins or ids (got "${entry}").`);
  return entries.map((entry) => entry.toLowerCase());
}

function moderationAllowlist(value: unknown): readonly string[] {
  return peopleList(value, "MODERATION_ALLOWLIST");
}

/** GitHub logins or ids let onto Free without the level/age check (ENG-132). */
function freePlanAllowlist(value: unknown): readonly string[] {
  return peopleList(value, "FREE_PLAN_ALLOWLIST");
}

/** Networks refused the free try (TRY_KEY_BLOCKED_IPS): comma-separated IPv4 addresses or CIDR prefixes. */
function tryKeyBlockedIps(value: unknown, name: string): readonly string[] {
  const entries = (text(value) ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  try {
    return parseIpRules(entries);
  } catch (error) {
    throw new ConfigError(`${name}: ${error instanceof Error ? error.message : "bad list"}`);
  }
}

/** Our own try-key test devices (TRY_KEY_INTERNAL_DEVICES, ENG-723): comma-separated device ids or names. */
function tryKeyInternalDevices(value: unknown, name: string): readonly string[] {
  const entries = (text(value) ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const entry of entries) {
    if (!isInternalDeviceEntry(entry)) throw new ConfigError(`${name}: "${entry}" isn't a device id or name (letters, digits, ".", "_" or "-", 1 to 64 characters).`);
  }
  return [...new Set(entries.map((entry) => entry.toLowerCase()))];
}

/**
 * The DeepSeek top-up packs (ENG-366), from TOPUP_PACKS: a JSON array of {id, usd,
 * realDeepseekTokens, days, perWeek?}. Unset: the default ds-1b pack. An empty array sells none.
 * `perWeek` is optional (one pack a week when unset); isTopupPack validates it.
 */
function topupPackList(value: unknown): readonly TopupPack[] {
  const raw = text(value);
  if (raw === undefined) return TOPUP_PACK_DEFAULTS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError("TOPUP_PACKS isn't valid JSON.");
  }
  if (!Array.isArray(parsed) || !parsed.every(isTopupPack)) throw new ConfigError("TOPUP_PACKS must be a JSON array of {id, usd, realDeepseekTokens, days, perWeek?}, all whole and positive.");
  if (new Set(parsed.map((pack: TopupPack) => pack.id)).size !== parsed.length) throw new ConfigError("TOPUP_PACKS has duplicate ids.");
  return parsed;
}

function upstream(value: unknown): PrimaryUpstream {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return DEFAULTS.primaryUpstream;
  if ((UPSTREAMS as readonly string[]).includes(raw)) return raw as PrimaryUpstream;
  throw new ConfigError(`PRIMARY_UPSTREAM must be "openai", "luminal" or "openrouter" (got "${raw}").`);
}

function timeoutSeconds(value: unknown, fallback: number, name: string): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_FIRST_BYTE_TIMEOUT_SECONDS) {
    throw new ConfigError(`${name} must be more than 0 and at most ${MAX_FIRST_BYTE_TIMEOUT_SECONDS} (got "${raw}").`);
  }
  return parsed;
}

/** Stream idle/visible timeouts: 0 disables the timer, fractions are allowed for tests. */
const MAX_STREAM_TIMEOUT_SECONDS = 3600;
function streamTimeoutSeconds(value: unknown, fallback: number, name: string): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_STREAM_TIMEOUT_SECONDS) {
    throw new ConfigError(`${name} must be from 0 to ${MAX_STREAM_TIMEOUT_SECONDS} seconds (0 disables it) (got "${raw}").`);
  }
  return parsed;
}

/** `<prefix>_INPUT`, `<prefix>_CACHED` and `<prefix>_OUTPUT`, in USD per million tokens. */
function prices(env: Record<string, unknown>, prefix: string, fallback: Prices): Prices {
  return {
    input: amount(env[`${prefix}_INPUT`], fallback.input, `${prefix}_INPUT`),
    cached: amount(env[`${prefix}_CACHED`], fallback.cached, `${prefix}_CACHED`),
    output: amount(env[`${prefix}_OUTPUT`], fallback.output, `${prefix}_OUTPUT`),
  };
}

const STAGING_SIGNIN_CAPTURE_SITE = "https://staging.dl.new";

function signinEmailCapture(env: Record<string, unknown>): boolean {
  if (!flag(env.SIGNIN_EMAIL_CAPTURE, false, "SIGNIN_EMAIL_CAPTURE")) return false;
  const site = (text(env.SITE_BASE_URL) ?? "").replace(/\/+$/, "");
  if (site !== STAGING_SIGNIN_CAPTURE_SITE) throw new ConfigError(`SIGNIN_EMAIL_CAPTURE is staging-only and needs SITE_BASE_URL=${STAGING_SIGNIN_CAPTURE_SITE} (got "${site || "unset"}").`);
  return true;
}

function flag(value: unknown, fallback: boolean, name: string): boolean {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new ConfigError(`${name} must be true or false (got "${raw}").`);
}

function githubIds(raw: string | undefined, name = "ADMIN_GITHUB_IDS"): ReadonlySet<number> {
  const ids = new Set<number>();
  for (const part of (raw ?? "").split(/[\s,]+/)) {
    if (!part) continue;
    const id = Number(part);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ConfigError(`${name} must be numeric GitHub ids (got "${part}").`);
    ids.add(id);
  }
  return ids;
}

/** A Stripe coupon id (PROMO_COUPON_ID); "none" or "off" turns the launch offer off. */
export const COUPON_ID = /^[A-Za-z0-9_-]{1,64}$/;
function couponId(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined || ["none", "off"].includes(raw.toLowerCase())) return undefined;
  if (!COUPON_ID.test(raw)) throw new ConfigError(`PROMO_COUPON_ID must be a Stripe coupon id (letters, digits, - and _) or "none" (got "${raw}").`);
  return raw;
}

/** CARD_TRIAL_DAYS: whole days, 1 to MAX_TRIAL_DAYS (Stripe's trial_period_days). */
function trialDays(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return TRIAL_DEFAULTS.cardTrialDays;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TRIAL_DAYS) throw new ConfigError(`CARD_TRIAL_DAYS must be a whole number from 1 to ${MAX_TRIAL_DAYS} (got "${String(raw)}").`);
  return parsed;
}

/** PROMO_PERCENT_OFF: a whole percent, 1 to 100. */
function percentOff(value: unknown): number {
  const raw = text(value);
  if (raw === undefined) return PROMO_DEFAULTS.promoPercentOff;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) throw new ConfigError(`PROMO_PERCENT_OFF must be a whole number from 1 to 100 (got "${raw}").`);
  return parsed;
}
