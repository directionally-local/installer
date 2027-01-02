import type { DurableObjectNamespace } from "cloudflare:workers";
import { paidOffListAlert, weeklyBudgets, type ModelAvailability } from "./internal-alerts.js";
import { isProxyRouter, PROXY_ROUTER_MESSAGE } from "./abuse.js";
import { clientReply } from "./client-reply.js";
import { adminCampaigns } from "./campaign-readout.js";
import { adminFoundUs } from "./found-us.js";
import { adminAccountEmailHashes } from "./account-email-hashes.js";
import { parseRequestDays } from "./request-days.js";
import { ACCOUNT_TOKENS_MAX_ROWS, parseAccountTokens } from "./account-tokens.js";
import { EXPORT_PATH, exportDurableObjects } from "./export.js";
import { randomToken, sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import { githubAuthorizeUrl, githubPrimaryEmail, githubPublicProfile, githubSignInFromCode, githubUserByLogin, githubUserFromCode, type Fetch, type GitHubAppCredentials } from "../../shared/src/github.js";
import { githubSignals } from "../../shared/src/github-signals.js";
import { hmacKey, signJwt, verifyJwt } from "../../shared/src/jwt.js";
import { hmacHex, subkey } from "../../shared/src/keys.js";
import type { Limit } from "../../shared/src/rate-limit.js";
import { cleanInstallId, cleanVisitorId, type FunnelEventInput } from "./funnel-events.js";
import { cleanCountry } from "./funnel-posthog.js";
import { r1Arm } from "./experiments.js";
import { AUTOPILOT_KEY_TTL_MS, MAX_AUTOPILOT_KEYS, HARNESSES, HARNESS_KEY_TTL_MS, MAX_HARNESS_KEYS, MAX_MANAGEMENT_KEYS, MAX_SERVER_KEYS, parseHarnessKey, parseServerKey, type AccountObject, type Harness, type KeyKind, type Allowance, type Limits, type Plan, type ServerKeyView, type SettleRecord } from "./account-object.js";
import { TOOL_KEYS_OFF_MESSAGE, TOOL_KEYS_UNAVAILABLE_MESSAGE, TOOL_KEY_NOT_HERE_MESSAGE, forTool, toolClient, toolLabel, toolLimitMessage, toolName } from "./tool-keys.js";
import { REFRESH_REUSE_GRACE_MS, type AuthObject, type Identity } from "./auth-object.js";
import { normalizeUserCode } from "./codes.js";
import { accountIdOf, accountObjectName, API_KEY_PREFIX, AUTOPILOT_KEY_PREFIX, MANAGEMENT_KEY_PREFIX, isPaidAccountNumber, parseAccountId, parseApiKey, parseAutopilotKey } from "./accounts.js";
import { INTERNAL_ACCOUNT_CODE, INTERNAL_ACCOUNT_MESSAGE, INTERNAL_NAME_MAX, SYNTHETIC_ACCOUNT_RETENTION_DAYS, internalAccountName } from "./internal-accounts.js";
import { sendOwnerPaymentAlert } from "./owner-payment-alerts.js";
import { sendGrowthPaymentNotice, sendGrowthRefundNotice } from "./growth-payments.js";
import { analyticsAccountOf, enqueueStripeAnalytics } from "./stripe-analytics.js";
import { accountView, adminCancelEmails, applyChargeDispute, applyChargeRefunded, applyPlanEvent, recordEarlyFraudWarning, checkedEmail, githubCallback, githubStart, googleCallback, googleStart, PAID_WEB_SESSION_TTL_S, paidAdmin, paidV1, paidWebRoute, PaymentReviewUnavailable, SESSION_COOKIE, sessionCookie, WEB_PKCE_REQUIRED } from "./paid-web.js";
import { CHECKOUT_SESSIONS_PER_ACCOUNT_DAY, CHECKOUT_SESSIONS_PER_NETWORK_HOUR, checkoutSessionKeys, domainBlocked } from "./checkout-guards.js";
import { mcpRoute } from "./mcp.js";
import { inlineAnthropicPdfs, inlineResponsesPdfs } from "./pdf-text.js";
import { GOOGLE_CALLBACK_PATH } from "./google.js";
import type { KeyFormat } from "./account-object.js";
import { ConfigError, luminalFirstByteTimeoutForPrompt, PAID_FIRST_BYTE_BASE_SECONDS, paidFirstByteTimeoutForPrompt, readFreeConfig, standardFirstByteTimeoutForPrompt, type FreeConfig, type Upstream } from "./config.js";
import { PROVIDER_REPORT_MAX_WINDOW_MS, PROVIDERS_ADMIN_CACHE_MS, PRUNE_BATCH_ROWS, REQUEST_FINANCE_BACKFILL_ROWS, type DirectoryObject, type Gate, type GithubCheckOutcome, type HostFailure, type LevelSignalRow, type PersonRow, type PersonState, type PersonStatus, type ProvidersAdminView, type SpendSummary, type UseClient } from "./directory-object.js";
import type { ProFunnelStep } from "./pro-funnel.js";
import { cancelsAtPeriodEnd, createCheckout, createPortal, githubIdFrom, isMissingCustomer, idOf, invoicePeriodEnd, invoiceSubscription, periodEnd, proState, StripeError, stripeRequest, subscriptionPrice, verifyWebhook, type Product, type StripeEvent } from "./stripe.js";
import { reconcileSubscriptions, type SubscriptionDrift, type StripePlanSubscription } from "./paid-reconcile.js";
import { analyticsOutboxCronFor, type AnalyticsBucket } from "./analytics-outbox.js";
import { isFunnelBackfillOffPeak, parseUtcDay } from "./funnel-r2.js";
import { accessRequestAlert, autoPauseAlert, correlatedFailureAlert, deliverAlerts, isFreePlanPoolAlert, isHeaderSafeAddress, lastUpstreamAlert, pauseAlert, PRODUCT_ENG_OWNER_MENTION, providerLowBalanceAlert, sendEmail, userErrorAlert, type Alert, type EmailBinding, type ServingContext, type UpstreamOutcome } from "./alerts.js";
import { ADMIN_COOKIE_DOMAIN, ADMIN_HOST, ADMIN_ORIGIN, ADMIN_URL, OAUTH_CALLBACK_ORIGIN } from "./admin-url.js";
import { modelsLeftDarkByRoute, userErrorRollup } from "./routing-safety.js";
import { policyOf, waitText, type Policy } from "./queue.js";
import { normalizeReferralCode, referralLink } from "./referrals.js";
import { networkOf, rateLimitNetwork } from "./network.js";
import { feedbackEmail, MAX_FEEDBACK_BYTES, parseFeedback, publicGithubEmail, type Sender } from "./feedback.js";
import { PAID_REVIEW_WINDOW_DAYS, paidReviewSlackText, postSlackText, queueSlackFeedback } from "./slack-feedback.js";
import { scheduledPaidSupport } from "./slack-support.js";
import { KEY_SAFETY_SUBJECT } from "./key-safety.js";
import { priceDriftChecks, priceDriftMessage, PRICE_DRIFT_ALERT_WINDOW_MS, PRICE_DRIFT_THRESHOLD, PRICE_DRIFT_WINDOW_MS, type PriceDriftCheck } from "./price-drift.js";
import { summarizeSupplierCostDailyRows } from "./supplier-cost-daily.js";
import { burnAlert, burnFlags, type BurnAccount, type BurnFlag, type BurnThresholds } from "./burn-alert.js";
import { HEARTBEAT_CRON, HEARTBEAT_OBJECT_NAME, HEARTBEAT_STALE_MS, parseHeartbeat, runHeartbeatWatch } from "./heartbeat.js";
import type { HeartbeatObject } from "./heartbeat-object.js";
import { VITALS_OBJECT_NAME } from "./vitals-usage.js";
import type { VitalsObject } from "./vitals-object.js";
import { refreshRollupUsage } from "./rollup-usage.js";
import { refreshRollupErrors } from "./rollup-errors.js";
import type { FraudLevelObject } from "./fraud-levels-object.js";
import { apiError, json } from "./errors.js";
import { emptyWipe, wipeStripe, type StripeWipe } from "./person-reset.js";
import { adminHomePage } from "./admin-home-page.js";
import { liveDashboard } from "./live-dashboard.js";
import { dashboardCsv, dashboardHeaders, deniedPage, earlyAccessCsv, healthCsv, isCsvTable, isHealthCsvTable, noGithubCsv, signedInPage, signInPage, toolsPage, type SpendView, type ToolsState } from "./dashboard-page.js";
import { AGENT_PICK_MAX_BYTES, AGENT_PICK_PATH, parseAgentPick, requestAgent } from "./agent-picks.js";
import { parseSelfTestReport, SELFTEST_MAX_BYTES, SELFTEST_PATH, SELFTEST_PER_HOUR } from "./selftest-report.js";
import { AGENT_REQUEST_MAX_BYTES, AGENT_REQUEST_PATH, agentRequestEmail, agentRequestsJson, parseAgentRequest, type AgentRequestAccount } from "./agent-request.js";
import { PROVIDER_INQUIRY_MAX_BYTES, parseProviderInquiry, providerInquiriesJson, providerInquiryEmail } from "./provider-inquiry.js";
import { NO_GITHUB_PATH, noGithubBody, noGithubClickAlert, noGithubJson, noGithubLeadAlert, noGithubSource, parseNoGithubLead } from "./no-github.js";
import { ACCESS_REQUEST_MAX_BYTES, ACCESS_REQUEST_USAGE, ACCESS_REQUESTS_PER_DAY, parseAccessRequest } from "./access-request.js";
import { cleanBatch, cleanGpuTelemetry, earlyAccessEmail, type GpuCount } from "./events.js";
import { cleanCheckoutEvent, cleanDownload, cleanInstall, cleanWebEvent, MAX_TELEMETRY_BYTES } from "./telemetry.js";
import {
  BLOCKED_MESSAGE,
  DEVICE_TAKEN_MESSAGE,
  DL_ONLY_MESSAGE,
  harnessKeyExpiredMessage,
  harnessNotAllowedMessage,
  harnessLimitMessage,
  HARNESS_WORDS,
  forHarness,
  SERVER_KEYS_UNAVAILABLE_MESSAGE,
  INVALID_INVITE_MESSAGE,
  isSignInRefusal,
  PAUSED_MESSAGE,
  QUEUED_SIGNED_IN,
  TEMPORARILY_UNAVAILABLE_MESSAGE,
  UPSTREAM_TIMEOUT_MESSAGE,
  UPSTREAM_UNAVAILABLE_MESSAGE,
  queuedMessage,
  gptLimitMessage,
  freeLimitName,
  modelNotAllowedMessage,
  proPromptMessage,
  proPromptText,
  quotaMessage,
  signInRefusal,
  trialEndedMessage,
  TOTAL_BUDGET_MESSAGE,
  weeklyBudgetMessage,
  type SignInRefusal,
} from "./messages.js";
import { codeAge, confirmPage, consentPage, detailsPage, donePage, emailStopPage, enterCodePage, INVITE_ONLY_INTRO, invitePage, NO_GITHUB_ACTIVITY_INTRO, shell, signedInDonePage, tooNewIntro } from "./pages.js";
import { chargedTokens, costAtPrices, costOf, DEEPSEEK_MAX_OUTPUT_TOKENS, estimateCostUsd, estimatePromptTokens, estimatedUsage, isAllowedModel, MIN_OUTPUT_TOKENS, parseUsage, realisticPromptTokens, streamedOutputTokens, type Usage } from "./quota.js";
import { ALLOWED_MODELS, DEEPSEEK_MODEL, DEFAULT_MODEL, FAMILIES, FREE_MODELS, POOLS, ULTRAFAST_MODEL, attemptListPrices, canonicalModelId, creditPrices, fallbackOf, familyOfPool, modelById, onUpstream, upstreamsOf, type Family, type FreeModel, type Pool } from "./models.js";
import { emailBlocked, emailDomain, normalizeEmail, plausibleEmail, PUBLIC_EMAIL_DOMAINS } from "./email-guard.js";
import { EMAIL_CODE_TTL_MS } from "./paid-auth.js";
import { normalizeEventCode, parseEventCodeInput, type EventCodeRow } from "./event-codes.js";
import {
  ACCESS_REQUEST_PATH,
  basicLine,
  batchCounter,
  belowBarLine,
  CREDITS_REQUEST_EMAIL,
  dayOf,
  isSignupLimitReason,
  levelChecks,
  levelFor,
  levelReason,
  limitLine,
  qualifiesForBasic,
  starterLine,
  type BasicRule,
  type GithubSignals,
  type Level,
  type LevelChecks,
  type LevelReason,
  type LevelThresholds,
  type SignalThresholds,
} from "./admission.js";
import type { RateLimiterObject } from "./rate-limit-object.js";
import type { StatusObject } from "./status-object.js";
import { chooseUpstream, providerConfigured } from "./upstream-choice.js";
import { GENERIC as GENERIC_REFUSAL, REJECTED_AFTER_REPAIR, upstreamRefusal } from "./upstream-errors.js";
import { repairToolHistory } from "./tool-history.js";
import { MAX_OPENRELAY_COOLDOWN_S, openRelayRetryAfterSeconds, restoreToolNamesInCompletion, restoreToolNamesInStream } from "./openrelay-shape.js";
import { freeStatus, type FreeStatus } from "./status.js";
import { HOSTS_OBJECT, hostOf, isNoHostError, providerPreferences } from "./routing.js";
import { applyOverrides, parseSettingsUpdate, settingsView, type RuntimeKey } from "./runtime-config.js";
import { autopilotOnlyMessage, AUTOPILOT_ONLY_REASON, heldFromClient, modelClients, type ModelClient } from "./gpt6-clients.js";
import { collectChatStream, meterStream, outputChars, outputText } from "./sse.js";
import { PROGRESS_HEARTBEAT_MS, trackAttemptProgress, type DisconnectStage } from "./attempt-progress.js";
import { parseInferactUsage } from "./inferact-usage.js";
import { degenerate, DEGENERATE_ERROR_MESSAGE, type DegenerateInfo, guardStream, logDegenerate, logStreamTimeout } from "./degenerate.js";
import type { ProviderId, RegistryProviderId, RegistryRoute, RegistrySettingsConfig } from "./providers.js";
import { accessOf, approxTokens, cacheKeyOf, chatPayload, contextTooLong, firstChoiceServing, firstChoiceUpstreams, FIRST_CHOICE_CANARY_PERCENT, offeredModels, FALLBACK_BLOCKS, isProviderId, isRegistryProvider, formatRationTokens, listedUpstream, luminalShortPromptFor, modelPlans, openRouterPayload, openRelayRequest, personCapUsd, personSpendKey, proOnly, providerAllows, providerFallbackNotice, providerKey, providerLimitMessage, providerModels, providerSettings, providerSpec, PROVIDERS, publicUpstreams, rationOf, registryRoute, reportedCharge, resetDay, takesPromptCacheKey, ultrafastBlock, upstreamBlock, type ProviderBlock, type ProviderSpend } from "./providers.js";
import { rankPerformance, type PerformanceRoutingView } from "./performance-routing.js";
import { publicSpeedFromPolicy, speedTierFor, tieredSpeedRules, tierOrder, tierStateKey, type PublicSpeed, type SpeedTier, type TieredRoutingView } from "./tiered-speed-routing.js";
import { conversationKeyFor, type ConversationServe } from "./conversation-affinity.js";
import { PROBE_CRON, probeOnce, probeTargets } from "./probes.js";
import { usageDayDueDay } from "./usage-analytics.js";
import { expireUnclaimedCheckouts, sendDueClaimEmails } from "./claim-backfill.js";
import { runEfwAutoRefundCron } from "./efw-refund.js";
import { runPaymentReviewAutoCron } from "./payment-review-auto.js";
import { STATUS_CRON, publicUptimeJson, runStatusProbes, statusUptime, statusVoid, uptimeJson } from "./status-probe.js";
import { measureKey } from "./provider-store.js";
import { isResponse, toChatCompletion, toChatStream, toResponsesRequest } from "./openai-responses.js";
import { anthropicError, errorStatus, estimateInputTokens, toAnthropicMessage, toAnthropicStream, toChatRequest } from "./anthropic.js";
import { failedStream, responseAsStream, responseId, responsesError, streamFailure, toChatRequest as responsesToChat, toResponse, toResponsesStream } from "./responses.js";
import { DAY_MS, dayStart, isoDay, weekEnd, weekStart, WEEK_MS } from "./week.js";
import { planResetValues } from "./plan-reset.js";
import { adminPersonPlan } from "./plan-admin.js";
import { adminTeams } from "./team-admin.js";
import { teamWebRoute } from "./team-invites.js";
import { FREE_ENDED_CODE, FREE_ENDED_MESSAGE, NOTICE_PREFIX, PLAN_MIX_LABEL, RESET_LABEL, capacityMeterFor, fallbackNotice as planFallbackNotice, freeEnded, freeEndedFor, limitRefusal, meterFor, realFromCounted, timeLeft, warningEmailValues, withNotices } from "./plan-limits.js";
import { bonusRows, packById, packCanBuyNow, packCounted, packEligibility, packFromSession, packOfferLine, packRefusalMessage, packSellsTo, packTokenLabel, packWeekLimitMessage, packWeekOpensAt, packsPerWeek, realTokenLabel } from "./topup-pack.js";
import { convertTrial, freePlanSignIn, sendTrial80 } from "./trial-web.js";
import { autoTopupCounted, autoTopupNotice, belowPlanMix, capacityFull, freeCacheTipText, freeCapacityFullMessage, FREE_PLAN_DAILY_DAYS, FREE_PLAN_NOT_ELIGIBLE_MESSAGE, FREE_PLAN_URL, FREE_PLAN_WARN_SHARE, freePlanCountedLimit, freePlanEmailValues, freePlanLimitMessage, freePlanOffer, freePlanOn, freePlanOwnUsage, freePlanView, freePlanWarning, freeTipDue, freeTipEmailValues, notOnFreeNotice, REFERRAL_REWARD_DAYS, referralInviteLine, referralRewardCounted, referralRewardOn, referralRewardTerms, starterLine as freeStarterLine } from "./free-plan.js";
import { noCardUsedUpMessage, notInTrialNotice, realShare, trialsOffer, startsWithPlanNotice, TRIAL_CONVERTING_MESSAGE, TRIAL_PAYMENT_FAILED_MESSAGE, TRIAL_WARN_SHARE, trialView as accountTrialView, trialWarningNotice, type TrialMeter } from "./trials.js";
import { activeGrantsByCampaign, ADMIN_QUERY_DESCRIPTIONS, ADMIN_QUERY_NAMES, freeOverCapNoGrant, topBurners, type QueryAccount } from "./admin-queries.js";
import { BUDGET_MODELS, BUDGET_UNITS, PLAN_MODEL_KEYS, STANDARD_PLANS, WEEKS_PER_MONTH, allowanceTokens, approxTokens as planApproxTokens, budgetAsker, capacityBudget, capacityBudgetMeter, capacityCostCeiling, capacityCounted, capacityLimitFor, capacityLimits, costRefusal, countedFactor, countedLimit, displayName as planDisplayName, fastPlanOf, hasFastCapacity, isFastPlan, isPaidPlan, isPlan, planBudgetUsed, planCostAtWorstRoute, planForModel, planLimitFor, planName as planTitle, seatsForPlan, standardPlanOf, ultrafastCounted, upgradeFor, withSeats, type Plan as PlanTierDef, type PlanCapacity } from "./plans.js";
import { PLAN_METER_MODELS, afterMeterFull, anthropicModelFor, bonusProjection, dueWarning, planRoute, tokenMeter, type PlanServe } from "./plan-route.js";
import { cleanTrySource, isDeviceId, newTryKey, parseTryKey, sameDigest, tryClaimedError, tryKeyHint, tryLimitedMessage, tryModelLimitedMessage, tryNetworkRefusal, trySettingsOf, TRY_CLAIMED_MESSAGE, TRY_DATACENTER_MESSAGE, TRY_DAILY_CAP_MESSAGE, TRY_DISABLED_MESSAGE, TRY_KEY_PREFIX, TRY_SOURCE_LIMIT_MESSAGE, TRY_UNSUPPORTED_MESSAGE, type RequestCf, type TryKeyRow, type TryKeyState, type TryLimitReason } from "./try-key.js";
import type { ReserveMeter } from "./account-object.js";
import type { AdmitResult, StopLossObject } from "./stop-loss-object.js";
import { DEEPSEEK_TEST_ENDED_LINE, deepseekTestEffective, deepseekTestExempt, deepseekTestState } from "./deepseek-test.js";
import { stopLossState } from "./stop-loss-state.js";
import { bonusAccountView, mixView, planCatalog, planLimitsView, planUsageView } from "./plan-usage.js";
import { budgetWarning, capacityAllowanceText, isPlanId, planAllowanceText, PLAN_IDS, PLANS, planOfPrice, plansView, promoPlan, promoPrice, promoView, STANDARD_PLAN_IDS, type PlanId } from "./plan-prices.js";
import { BONUS_MODEL, bonusBlock } from "./gpt6-bonus.js";
import type { PlanState } from "./account-object.js";
import { allocateIfDue, allocatedLimits, anthropicSessionHint, limitedLevel, rescue, sessionKeyOf, stageOf, stepOf, usedShare, type AllocatorRun } from "./allocator.js";
import { healthWindow } from "./health-data.js";
import {
  bindingSender,
  deliverUserEmail,
  EMAIL_STOP_BASE,
  logUserEmails,
  sendPlainEmail,
  stopUrl,
  userEmailsOn,
  userEmailRoute,
  userEmailRoutes,
  userEmailTransport,
  type UserEmailRoutes,
  verifyStopToken,
  trialMostlyUsed,
  weekMostlyUsed,
  WEEKLY_RESET_FIRST_WEEK,
  weeklyResetTokens,
  weeklyResetWindow,
  type UserEmailBinding,
  type UserEmailStore,
  type UserEmailTransport,
  type WeeklyResetSkip,
  TIPS_AFTER_MS,
  TIPS_WINDOW_MS,
  NUDGE_D1_AFTER_MS,
  NUDGE_D1_WINDOW_MS,
} from "./user-email-send.js";
import { renderUserEmail, resetsText, tipsPlanLine, trackEmailLinks, USER_EMAILS, type CancelWhyValues, type PlanCapValues, type PlanWarningValues, type PlanWelcomeValues, type RenewalEmailValues, type TipsPlan, type TrialEmailValues, type UserEmailKind, type WeeklyResetValues } from "./user-emails.js";
import { NUDGE_AFTER_MS, NUDGE_WINDOW_MS, nudgeVariant, d1NudgeVariant } from "./nudge.js";
import { C1_COOLDOWN_DAYS, C1_MAX_CACHE_SHARE, C1_MIN_DAYS, C1_MIN_DAYS_LEFT, C1_MIN_REQUESTS, C1_MIN_WINDOW_REQUESTS, burnMultiple, burnText, cacheMissCounted, cachePercentText, cacheShare, lowCacheDue, lowCacheFreeBudget, lowCacheFreeDue, lowCachePlan, lowCacheStarterBudget, lowCacheVariant, type LowCachePlan, type LowCacheUsage, type LowCacheWindow } from "./c1.js";
import { emailBudgetOf } from "./email-budget.js";
import { scheduledRenewalDowngradeEmails } from "./renewal-emails.js";
import { adminEmailLog, adminEmailStats, emailLogRoute, normaliseAddress } from "./email-log.js";
import { BROADCAST_BATCH, EMAIL_CALENDAR_URL, broadcastBody, broadcastHtml, broadcastId, hasCapitals, onlyListed, parseBroadcast, parseCopy, type BroadcastRequest } from "./broadcast.js";
import { refusalsCsv, refusalsView, requestClient, requestRefusalReason, type RefusalClient, type RefusalReason } from "./refusals.js";
import { PROVIDER_REFUSAL_TOP_ACCOUNTS } from "./provider-refusals.js";
import { allowedReturn, CAMPAIGN_CLIENT_STEPS, campaignFromParams, campaignTotals, isInstallOption, ONE_TIME_CODE, parseCampaign, planFor, touchFromCampaign, WEB_SESSION_TTL_S, WEB_STATE, webCors, webFunnelCsv, type Campaign, type CampaignStep, type WebStep } from "./web-signup.js";
import { grantUsdText, MAX_GRANT_LOGINS, MAX_GRANT_REAL_TOKENS, MAX_GRANT_USD, parseGrantUsd, parseLogins, parseTokenGrant, TOKEN_GRANT_USAGE, type GrantResult } from "./grant.js";
import { CLAIM_TOKEN, claimUrlFor, clubFor, DEFAULT_CLAIM_GRANT_MS, NOTICE_USAGE, noticeLine, parseContact, parseNotice, type NoticeRow } from "./personal-notice.js";
import { completionText, isUseRisk, parseUseLabel, USE_DESCRIPTIONS_PER_PERSON_PER_DAY, USE_KEEP_DAYS, USE_MAX_TOKENS, USE_REASONING_ROOM, USE_TIMEOUT_SECONDS, useInput, useMessages, type UseInput } from "./use-description.js";
import { fitToBudget, keywordLabel, precheckTexts, SECURITY_GPT6_MESSAGE, SECURITY_REASON, securityHoldEnds, securitySignal } from "./security-route.js";
import { GUARD_GPT6_MESSAGE, outcomesOf, runGuard } from "./presend-guard.js";
import { TRUST_REASON, UNTRUSTED_GPT6_MESSAGE, type Trust } from "./gpt6-trust.js";
import {
  allowlisted,
  cleanReason,
  MODERATION_INPUT_CHARS,
  MODERATION_MAX_TOKENS,
  MODERATION_REASON_CHARS,
  MODERATION_REASONING_ROOM,
  MODERATION_RETRY_ROOM,
  MODERATION_TIMEOUT_SECONDS,
  MODERATION_VERDICTS,
  moderationAction,
  moderationMessages,
  parseModeration,
  REVIEW_FAILED,
  type ModerationAction,
  type ModerationAnswer,
  type ModerationFailure,
  type ModerationVerdict,
  type TriggerLabel,
} from "./moderation.js";
import type { ModerationLimits } from "./directory-object.js";

/**
 * The free managed tier's HTTP surface: device-flow sign-in with GitHub, the account and
 * OpenAI-compatible inference endpoints, usage events, and the admin API. Inference goes to
 * one upstream, `primaryUpstream`: Luminal (the default, on prepaid credit) or OpenRouter, both
 * on the service's keys. There is no automatic switch between them (see `chat`).
 *
 * Sign-out: `POST /v1/token/revoke` with the access token as the bearer and/or
 * `{refresh_token}` ends that sign-in session: its refresh tokens are deleted and its access
 * tokens stop working at once. Admins: `POST /admin/people/:id/revoke-tokens` ends every
 * session and deletes every server key of one person.
 * `POST /admin/people/:githubId/delete {confirmLogin}` deletes one person altogether, so the
 * GitHub account signs up again from scratch (see deletePerson).
 *
 * Server keys, for machines that run unattended (an access token lives an hour, and a server
 * shouldn't hold a refresh token chain). All three need a signed-in access token:
 *
 *   POST   /v1/keys {name}  → 201 {id, name, key, createdAt, lastUsedAt: null}; `key` is shown only here
 *   GET    /v1/keys         → {keys: [{id, name, createdAt, lastUsedAt}], max}
 *   DELETE /v1/keys/:id     → {id, revoked: true}, or 404 key_not_found
 *
 * A key (`dlk_<githubId>_<id>_<secret>`) works as the bearer on /v1/chat/completions,
 * /v1/models, /v1/me and /v1/events and charges the same account as its owner's sign-in.
 * Only the secret's SHA-256 is stored. At most 5 keys per account (409 key_limit_reached);
 * names are unique per account (409 key_name_taken). A bad or revoked key is 401 invalid_key.
 *
 * Tool keys (tool-keys.ts): `POST /v1/keys {name, kind: "tool"}` makes the same kind of key for
 * any OpenAI- or Anthropic-compatible tool, for any account in good standing (no grant needed),
 * at most `toolKeysMax` of them. It works on /v1/chat/completions, /v1/models, /v1/me and
 * /anthropic/v1/messages (not /v1/events), is served like another coding agent, and is never
 * refused as dl_only. GET /v1/keys lists both kinds, each with its `kind`.
 */

export const VERSION = "0.1.0";
export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
export const LUMINAL_URL = "https://flash.luminal.cloud/v1/chat/completions";
/** Open Relay's chat completions (providers.ts). */
export const OPENRELAY_URL = `${providerSpec("openrelay").baseUrl}/chat/completions`;
/** DeepInfra's chat completions (providers.ts): OpenAI-compatible, the body goes as it is. */
export const DEEPINFRA_URL = `${providerSpec("deepinfra").baseUrl}/chat/completions`;
/** Relace's chat completions (providers.ts, ENG-819): OpenAI-compatible, the body goes as it is. */
export const RELACE_URL = `${providerSpec("relace").baseUrl}/chat/completions`;
/** Inferact: hidden, disabled backup (ENG-824). */
export const INFERACT_URL = `${providerSpec("inferact").baseUrl}/chat/completions`;
/** Fireworks' chat completions (providers.ts): OpenAI-compatible (ENG-266 per-person pilot). */
export const FIREWORKS_URL = `${providerSpec("fireworks").baseUrl}/chat/completions`;
/** Autoloops' chat completions (providers.ts): OpenAI-compatible. */
export const AUTOLOOPS_URL = `${providerSpec("autoloops").baseUrl}/chat/completions`;
/** OpenAI's Responses API: its chat completions API refuses function tools while GPT-6 reasons. */
export const OPENAI_URL = "https://api.openai.com/v1/responses";
/** OpenRouter-only request fields Luminal's OpenAI-compatible API doesn't take. */
/** Retry-After for a transient Luminal error that didn't say, in seconds. */
const DEFAULT_RETRY_AFTER_S = 5;
export const ACCESS_TTL_S = 3600;
/** How long a revoked session id is remembered: past any access token from it (TTL plus verify leeway). */
const REVOKED_SESSION_TTL_MS = (ACCESS_TTL_S + 120) * 1000;
export const ISSUER = "directionallylocal-free";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const OAUTH_COOKIE = "__Host-dl_oauth";
/** ENG-410: binds the confirm page to the browser it was shown in (POST /device/authorize spends it). */
const CONFIRM_COOKIE = "__Host-dl_confirm";
/** How long a confirm page's grant and a consent ticket stay good. */
const DEVICE_CONFIRM_TTL_MS = 10 * 60_000;
/** The admin dashboard's browser session (see `adminWeb`). */
const ADMIN_COOKIE = "__Host-dl_admin";
/** Binds an admin GitHub round trip to the browser that started it. */
const ADMIN_OAUTH_COOKIE = "__Host-dl_admin_oauth";
/** ENG-736: the admin-host flow's state binding, shared with the free-host OAuth callback. */
const ADMIN_SHARED_OAUTH_COOKIE = "__Secure-dl_admin_oauth";
const ADMIN_SESSION_TTL_S = 3600;
/**
 * The OAuth app's one registered callback. GitHub matches redirect URIs exactly, so admin
 * sign-in comes back here too; the stored state's purpose says which flow to finish.
 */
export const CALLBACK_PATH = "/device/callback";
/**
 * Where admin sign-in used to come back to. Kept as an alias for a while: harmless if it was
 * added to the OAuth app, and it finishes any sign-in started before the change.
 */
const LEGACY_ADMIN_CALLBACK_PATH = "/device/callback/admin";

const perMinute = (n: number): Limit => ({ capacity: n, perHour: n * 60 });
// Per-network limits (an IPv4 address or an IPv6 /64) are generous: an office, a classroom or
// a meetup shares one address, and requests are already limited per signed-in person. Sign-ups
// and invite attempts stay tight.
const LIMITS = {
  apiPerson: perMinute(60),
  // ENG-1050: account-wide ceiling across all of an admin's sessions, so one busy script
  // cannot exhaust the per-session buckets for the monitors.
  adminAccount: perMinute(600),
  // ENG-1204: the dl-test heartbeat beat (1/min) and the on-demand watcher check, own bucket so
  // they never eat the shared admin session bucket (ENG-1050).
  adminHeartbeat: perMinute(30),
  // An internal service account (internal-accounts.ts) is one account for many machine callers
  // (every team.dl.new team plus Aaron): its own per-person limit, and no per-key limit.
  apiInternal: perMinute(600),
  apiIp: perMinute(600),
  deviceCodeIp: { capacity: 60, perHour: 60 },
  // The browser steps on a user code (/device?user_code=, /device/authorize, /device/deny):
  // a sign-in takes two or three, so twice the device codes a network may ask for.
  devicePageIp: { capacity: 120, perHour: 120 },
  adminSignInIp: { capacity: 10, perHour: 10 },
  // ENG-1064: POST /admin/session has its own per-network bucket (10/h): a refresh token exchange is
  // cheap and scripts cache the admin token for its hour, so a network needs only a handful.
  adminSessionIp: { capacity: 10, perHour: 10 },
  // Device-code polling, every 5 s per sign-in in progress: raised with deviceCodeIp.
  pollIp: perMinute(720),
  refreshIp: { capacity: 600, perHour: 600 },
  inviteAttemptIp: { capacity: 10, perHour: 10 },
  signupIp: { capacity: 3, perHour: 3 / 24 },
  // ENG-1135: at most 2 Checkout sessions per network per hour, 3 per signed-in account per day.
  checkoutNet: { capacity: CHECKOUT_SESSIONS_PER_NETWORK_HOUR, perHour: CHECKOUT_SESSIONS_PER_NETWORK_HOUR },
  checkoutAccount: { capacity: CHECKOUT_SESSIONS_PER_ACCOUNT_DAY, perHour: CHECKOUT_SESSIONS_PER_ACCOUNT_DAY / 24 },
  referralLookupIp: perMinute(60),
  statusIp: perMinute(120),
  // Download counts come from the dl.new and directionallylocal.run Workers, which share a few
  // Cloudflare addresses, so this one is generous; install counts come from people's machines.
  telemetryDownloadIp: perMinute(600),
  telemetryInstallIp: { capacity: 20, perHour: 20 },
  // The website's beacon (ENG-151): one visit per page load and one copy per button press, from a
  // browser that may share an office address, so generous; a person's extra sends are a no-op
  // (de-duped per visitor per UTC day).
  telemetryVisitIp: perMinute(120),
  telemetryCopyIp: perMinute(60),
  // The plan page's checkout steps (ENG-658): a click and its redirect, generous because an
  // office shares an address.
  telemetryCheckoutIp: perMinute(60),
  // A GPU first run sends a handful of counts (detected, prompt, option, result) per machine.
  telemetryGpuIp: { capacity: 60, perHour: 60 },
  // Feedback is an email to the owner: a few at a time is plenty.
  feedbackPersonHour: { capacity: 5, perHour: 5 },
  feedbackPersonDay: { capacity: 20, perHour: 20 / 24 },
  feedbackIp: { capacity: 10, perHour: 10 },
  // dl.new's web sign-up (web-signup.ts). Handoff and install codes are 256 and 160 random bits,
  // so these limits only keep the endpoints cheap; an office can still sign several people up.
  webSessionIp: { capacity: 30, perHour: 30 },
  installCodePerson: { capacity: 10, perHour: 10 },
  installExchangeIp: { capacity: 20, perHour: 20 },
  telemetryWebIp: perMinute(600),
  // ENG-706: POST /v1/try-keys issues at most a few keys a minute per network; the per-network
  // and per-device rolling limits are the real gate and live in try-key.ts.
  tryIssueIp: { capacity: 10, perHour: 10 },
  // "Don't have GitHub?" (no-github.ts): each counted click and answer emails the owner.
  noGithubClickIp: { capacity: 20, perHour: 20 },
  noGithubLeadIp: { capacity: 5, perHour: 5 },
  // dl.new/providers' form (provider-inquiry.ts): each kept inquiry can email the owner.
  providerInquiryIp: { capacity: 5, perHour: 5 },
  // dl's "my coding agent isn't supported" (agent-request.ts): each kept request can email the owner.
  agentRequestIp: { capacity: 10, perHour: 10 },
  // dl's router picks (agent-picks.ts): one per `dl` run, so a busy person makes a few an hour.
  agentPickPerson: { capacity: 60, perHour: 60 },
  // dl's first-run setup check (selftest-report.ts): one report per first run, a few retries.
  selftestPerson: { capacity: SELFTEST_PER_HOUR, perHour: SELFTEST_PER_HOUR },
  // A personal claim page (personal-notice.ts): its token is 256 random bits, so these only keep it cheap.
  claimViewIp: perMinute(30),
  claimIp: { capacity: 10, perHour: 30 },
} satisfies Record<string, Limit>;

export interface Env {
  OPENROUTER_API_KEY?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TOKEN_SIGNING_KEY?: string;
  ADMIN_GITHUB_IDS?: string;
  WEEKLY_TOKENS?: string;
  MAX_ACTIVE_USERS?: string;
  GLOBAL_WEEKLY_USD_CAP?: string;
  GLOBAL_TOTAL_USD_CAP?: string;
  PER_PERSON_WEEKLY_USD_CAP?: string;
  MIN_GITHUB_ACCOUNT_AGE_DAYS?: string;
  OPEN_ADMISSION?: string;
  REQUIRE_GITHUB_ACTIVITY?: string;
  COUNT_CACHED_TOKENS?: string;
  CACHED_TOKEN_WEIGHT?: string;
  OPENROUTER_PROVIDER_ORDER?: string;
  OPENROUTER_QUANTIZATIONS?: string;
  OPENROUTER_DATA_COLLECTION?: string;
  OPENROUTER_HOST_COOLDOWN_MINUTES?: string;
  PAUSED?: string;
  PUBLIC_URL?: string;
  /** ENG-1171: comma-separated customers' API hostnames (each served as /v1/* and /anthropic/* only). */
  CUSTOM_API_HOSTS?: string;
  QUEUE_THRESHOLD?: string;
  QUEUE_REFERRAL_PLACES?: string;
  REFERRAL_BONUS_TOKENS?: string;
  REFERRAL_BONUS_CAP?: string;
  REFERRAL_REWARD_REAL_TOKENS?: string;
  REFERRAL_REWARD_MAX?: string;
  REFERRAL_MONTHS_MAX?: string;
  REFERRAL_INVITER_ON_PROMO_PATH?: string;
  REFERRAL_LINK_BASE?: string;
  PRO_PRICE_USD_MONTHLY?: string;
  PRO_TOKENS_PER_WEEK?: string;
  PRO_VALUE_LINE?: string;
  TOPUP_UNIT_PRICE_USD?: string;
  TOPUP_MIN_QUANTITY?: string;
  TOPUP_MAX_QUANTITY?: string;
  TOPUP_USAGE_MULTIPLIER?: string;
  TOPUP_VALID_DAYS?: string;
  /** Tokens a checkout started under the old token top-up still grants (default 50M). */
  TOPUP_TOKENS?: string;
  ALERT_WEBHOOK_URL?: string;
  ALERT_WEBHOOK_KIND?: string;
  /** A secret: a Slack Incoming Webhook for new feedback, agent requests and provider inquiries. Never logged. */
  SLACK_FEEDBACK_WEBHOOK_URL?: string;
  /** A secret: a Slack Incoming Webhook for #growth, posted on every real payment. Never logged. Unused when unset. */
  GROWTH_WEBHOOK_URL?: string;
  /** A secret: a Slack Incoming Webhook for #support (ENG-1054 paid-sub lines to Nicole). Never logged. Unused when unset. */
  SUPPORT_WEBHOOK_URL?: string;
  /** A secret: a Slack Incoming Webhook for the routing-safety alerts (ENG-385). Never logged. Unused when unset. */
  SLACK_ALERT_WEBHOOK_URL?: string;
  /** A secret: a Slack Incoming Webhook for #product-eng (ENG-514 stop-loss notices). Never logged. */
  PRODUCT_ENG_WEBHOOK_URL?: string;
  /** A secret: PostHog project 857154's write-only ingestion token for the analytics outbox (ENG-1226) and the funnel mirror (ENG-1231). Unset: both are no-ops. Never logged. */
  POSTHOG_TOKEN?: string;
  /** Read-only PostHog key for the daily outbox count+sum check (HogQL query API). Never logged. */
  POSTHOG_API_KEY?: string;
  /** PostHog project id (857154) and web host for the daily check; defaults to "857154" / https://us.posthog.com. */
  POSTHOG_PROJECT_ID?: string;
  POSTHOG_HOST?: string;
  /** The R2 bucket that archives every raw analytics event (ENG-1226, ENG-1259). Required for the outbox (no ack without it; R2 also covers the funnel archive). */
  ANALYTICS_R2?: AnalyticsBucket;
  /** ENG-514: the global stop-loss coordinator for the uncapped-DeepSeek test (stop-loss-object.ts). */
  STOPLOSS?: DurableObjectNamespace<StopLossObject>;
  /** ENG-1204: the dl-test heartbeat's state, its own DO (heartbeat-object.ts), off the Directory. */
  HEARTBEAT?: DurableObjectNamespace<HeartbeatObject>;
  /** ENG-1131: the light usage rollup's state, its own DO (vitals-object.ts), off the Directory. */
  VITALS?: DurableObjectNamespace<VitalsObject>;
  /** ENG-1230: the append-only fraud classification ledger (fraud-levels-object.ts), a new DO. Never blocks anyone. */
  FRAUD_LEVELS?: DurableObjectNamespace<FraudLevelObject>;
  /** ENG-1204: the secret the dl-test heartbeat presents as a bearer to POST /admin/heartbeat. */
  HEARTBEAT_KEY?: string;
  /** ENG-1210: read-only key for GET /v1/health/dl-test (the uptime dashboard's freshness monitor). Never logged. */
  DL_TEST_HEARTBEAT_READ_KEY?: string;
  ALERT_TELEGRAM_CHAT_ID?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_EMAIL_FROM?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_TOPUP?: string;
  /** dl.new's plans' monthly Prices (plan-prices.ts), made in Stripe by the owner. */
  STRIPE_PRICE_LITE?: string;
  STRIPE_PRICE_STARTER?: string;
  STRIPE_PRICE_PLUS?: string;
  STRIPE_PRICE_MAX?: string;
  BILLING_SUCCESS_URL?: string;
  BILLING_CANCEL_URL?: string;
  BILLING_PORTAL_RETURN_URL?: string;
  PRO_OPEN_MODELS_MULTIPLIER?: string;
  PRIMARY_UPSTREAM?: string;
  /** A secret. Without it, OpenRouter serves every request. Never logged. */
  LUMINAL_API_KEY?: string;
  /** A secret. The default provider. Never logged. */
  OPENAI_API_KEY?: string;
  OPENAI_CREDIT_USD?: string;
  OPENAI_FIRST_BYTE_TIMEOUT_SECONDS?: string;
  LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS?: string;
  LUMINAL_PRICE_INPUT?: string;
  LUMINAL_PRICE_CACHED?: string;
  LUMINAL_PRICE_OUTPUT?: string;
  OPENROUTER_PRICE_INPUT?: string;
  OPENROUTER_PRICE_CACHED?: string;
  OPENROUTER_PRICE_OUTPUT?: string;
  LUMINAL_CREDIT_USD?: string;
  LUMINAL_WEEKLY_CREDIT_USD?: string;
  /** A secret: Open Relay's API key (`or_…`). Never logged. Its settings are OPENRELAY_* (config.ts registrySettings). */
  OPENRELAY_API_KEY?: string;
  /** A secret: Autoloops' API key. Never logged. Its settings are AUTOLOOPS_* (config.ts registrySettings). */
  AUTOLOOPS_API_KEY?: string;
  AUTOLOOPS_FIRST_BYTE_TIMEOUT_SECONDS?: string;
  /** Seconds a streamed response may go without progress after headers before the upstream is cancelled (STREAM_IDLE_TIMEOUT_SECONDS, default 60). */
  STREAM_IDLE_TIMEOUT_SECONDS?: string;
  /** Seconds from stream start to visible content or finish before a stream is cut (STREAM_VISIBLE_TIMEOUT_SECONDS, default 60). */
  STREAM_VISIBLE_TIMEOUT_SECONDS?: string;
  SPEED_PROBES?: string;
  /** A secret: Resend's API key for emails to users, when USER_EMAIL isn't bound. Never logged. */
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL_REPLY_TO?: string;
  USER_EMAILS?: string;
  USER_EMAILS_TO_ADMINS?: string;
  DL_ONLY?: string;
  RAW_LOG_KEEP_DAYS?: string;
  ALLOW_OTHER_HARNESSES?: string;
  OTHER_HARNESS_SHARE?: string;
  /** Cloudflare's send_email binding for alert email; optional (absent off Cloudflare). */
  ALERT_EMAIL?: EmailBinding;
  /**
   * Cloudflare Email Service's send_email binding for emails to users; optional (absent off
   * Cloudflare). When it exists it is used instead of Resend.
   */
  USER_EMAIL?: UserEmailBinding;
  AUTH: DurableObjectNamespace<AuthObject>;
  DIRECTORY: DurableObjectNamespace<DirectoryObject>;
  /** ENG-1180: test override for the Directory DO overload retry delays (comma-separated ms); defaults to directoryRetryDelays. */
  DO_OVERLOAD_RETRY_MS?: string;
  ACCOUNT: DurableObjectNamespace<AccountObject>;
  RATE_LIMITER: DurableObjectNamespace<RateLimiterObject>;
  STATUS: DurableObjectNamespace<StatusObject>;
  /** The site's read key for GET /v1/health/uptime (a secret; never logged). */
  STATUS_READ_KEY?: string;
  /** ENG-574: the bearer token the nightly backup puller sends. A Worker secret; never logged. */
  DL_EXPORT_TOKEN?: string;
  /** ENG-674: the bearer token for the machine email log routes (/email-log). A Worker secret; never logged. */
  EMAIL_LOG_TOKEN?: string;
  /** ENG-720: the restricted Stripe read key for GET /live (Subscriptions read + Data -> Metrics -> Read). A secret; never logged. */
  STRIPE_READ_KEY?: string;
  /** ENG-720: a Cloudflare API token with Zone -> Analytics -> Read for the visit count on GET /live. A secret; never logged. */
  CF_ANALYTICS_TOKEN?: string;
  /** ENG-720: the dl.new zone the visit count reads. */
  CF_ANALYTICS_ZONE_ID?: string;
  /** ENG-720: directionallylocal.com's STATS_TOKEN for /api/funnel and /api/ai-referrals on GET /live. A secret; never logged. */
  SITE_STATS_TOKEN?: string;
  /** ENG-720: the site's origin for those two reads (default https://directionallylocal.com). */
  SITE_BASE_URL?: string;
  /** ENG-720: the emails allowed to see GET /live (comma-separated), a Worker secret. */
  LIVE_DASHBOARD_EMAILS?: string;
  /** ENG-720: the Cloudflare Access team domain (e.g. team.cloudflareaccess.com); without it GET /live answers 503. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** ENG-720: the Cloudflare Access application's AUD tag; without it GET /live answers 503. */
  CF_ACCESS_AUD?: string;
  /** ENG-720: extra accounts GET /live leaves out (acct_ ids, numeric ids or logins, comma-separated), a Worker secret, on top of internal_accounts, admins and blocked. */
  LIVE_DASHBOARD_EXCLUDE?: string;
}

export interface HandlerOptions {
  /** The clock, for tests. */
  now?: () => number;
  /** Outbound fetch (OpenRouter and GitHub), for tests. */
  fetch?: Fetch;
  /** The pause between emails to users in the daily run and a broadcast (Resend allows 2 requests a second); tests set 0. */
  emailGapMs?: number;
  /**
   * Takes work that runs beside a request and is never awaited by it (use descriptions,
   * moderation reviews). Tests pass a collector to wait for it. Left out, the runtime's execution
   * context takes it (BackgroundContext); with neither, the work just runs on, and on Workers it
   * is cancelled as soon as the response has been sent.
   */
  background?: (task: Promise<unknown>) => void;
  /**
   * ENG-1180: receives this handler's runtime cache (the isolate's cached Directory gate), for
   * tests that assert the cache is reused, busted or cold. Left out in production.
   */
  runtimeCache?: RuntimeCache;
  /** ENG-1164: how often an in-flight attempt reports progress to the AccountObject (tests set a short interval). */
  progressHeartbeatMs?: number;
}

/**
 * The fetch handler's third argument on Workers (ExecutionContext), when the runtime gives one.
 * Its keep-alive method keeps background work (a use description, a moderation review: a model call
 * and Durable Object writes, seconds long) alive after the response is sent; without it Workers
 * cancels that work when the response ends, so a review of a short request never finished. It is
 * optional: a runtime without it (Serverless Objects) gets the old behaviour.
 */
export interface BackgroundContext {
  waitUntil(task: Promise<unknown>): void; // portable-exception: optional, used only when the runtime passes it
}

export interface Ctx {
  request: Request;
  url: URL;
  env: Env;
  /** The config from `env` only; use `runtime(c)` for values the owner can override. */
  config: FreeConfig;
  /** This request's runtime view, read once (see `runtime`). */
  runtimeState?: Promise<Runtime>;
  /**
   * ENG-1240: true on a retry attempt (the top-level idempotent-read retry or chatWithRetry's
   * second attempt), so the gate read uses the short ~9 s schedule even with no cached fallback.
   */
  shortGateRetry?: boolean;
  /**
   * ENG-1171: whether the request's host is one of `customApiHosts` (decided before routing,
   * for non-first-party hosts with the admin override applied): only /v1/* and /anthropic/*;
   * everything else is 404.
   */
  customApiHost?: boolean;
  /** The signed-in caller, set before `runtime` so it also reads their queue place and bonus. */
  callerId?: number;
  now: () => number;
  /** When the Worker received the request (epoch ms), before auth/quota/DO work. */
  receivedAt?: number;
  fetch: Fetch;
  ip: string;
  /** What per-IP limits key on: the IPv4 address, or the IPv6 /64 (see network.ts). */
  ipNet: string;
  base: string;
  /** This isolate's last /v1/status answer (see `status`). */
  statusCache: { value?: FreeStatus; at: number };
  /** This isolate's last /v1/providers answer (see `providersPublic`). */
  providersCache: { value?: PublicProviders; at: number };
  /** ENG-1180: this isolate's cached gate() answer (see `runtime`). */
  runtimeCache?: RuntimeCache;
  /** The pause between emails to users (HandlerOptions.emailGapMs). */
  emailGapMs: number;
  /** ENG-1164: how often an in-flight attempt reports progress (HandlerOptions.progressHeartbeatMs). */
  progressHeartbeatMs: number;
  /** HandlerOptions.background. */
  background?: (task: Promise<unknown>) => void;
  /**
   * ENG-1240: set by chatCompletions; called when the account reservation for this request is
   * made (a money write). Past that point the request is never run again from the top.
   */
  onReserve?: () => void;
}

/** The daily digest's cron: 01:00 UTC, 09:00 in Singapore. Must match `triggers.crons` in both wrangler configs. */
export const DIGEST_CRON = "0 1 * * *";
/** Where the digest's dashboard link points when PUBLIC_URL isn't set (a cron run has no request URL). */
const DEFAULT_PUBLIC_URL = "https://free.directionallylocal.com";

/**
 * The origin links made from a request use (`c.base`): PUBLIC_URL when set; the service's own
 * web address on api.dl.new (Cloudflare routes only its API paths here; its other paths are
 * dl.new's key page); ENG-1171: the service's own API origin (`webApiUrl`'s origin) on a
 * customer's custom API host, so sign-in and device links never leak the customer's domain; the
 * request's own origin anywhere else (local and test setups).
 */
export function baseForRequest(origin: string, publicUrl: string | undefined, webApiUrl: string, customApiHost: boolean): string {
  if (publicUrl !== undefined) return publicUrl;
  const apiOrigin = new URL(webApiUrl).origin;
  if (origin === apiOrigin) return DEFAULT_PUBLIC_URL;
  if (customApiHost) return apiOrigin;
  return origin;
}

/** ENG-1171: the Cloudflare for SaaS CNAME target on dl.new (proxied originless AAAA 100::). */
export const SAAS_FALLBACK_HOST = "fallback.dl.new";

/**
 * ENG-1171: hosts this service owns: admin console, the configured API origin (`webApiUrl`),
 * PUBLIC_URL's host when set, the dl.new / directionallylocal.com sites and their subdomains
 * (api.dl.new, api-staging.dl.new, free.directionallylocal.com, ...), Cloudflare Workers
 * previews (`*.workers.dev`), local hosts and the test harness origin
 * (`free.test`). A first-party host is never a customer's custom API host, never consults the
 * admin override, and makes no extra Directory call before routing. The SaaS CNAME target
 * `fallback.dl.new` is NOT first-party here: it is always API-only (see SAAS_FALLBACK_HOST).
 */
export function isFirstPartyApiHost(hostname: string, config: Pick<FreeConfig, "webApiUrl" | "publicUrl" | "webSignupUrl">): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === SAAS_FALLBACK_HOST) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "free.test") return true;
  const own = new Set<string>([ADMIN_HOST, "free.directionallylocal.com", "dl.new", "www.dl.new", "directionallylocal.com"]);
  try {
    own.add(new URL(config.webApiUrl).hostname.toLowerCase());
  } catch {
    // an unparseable webApiUrl is rejected by readFreeConfig; ignore here
  }
  if (config.publicUrl !== undefined) {
    try {
      own.add(new URL(config.publicUrl).hostname.toLowerCase());
    } catch {
      // likewise
    }
  }
  if (own.has(host)) return true;
  for (const suffix of [".dl.new", ".directionallylocal.com", ".workers.dev"]) {
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * ENG-1171: whether `hostname` is one of the customer API hosts (`customApiHosts`); compared
 * lowercased, since Host headers and URL.hostname are case-insensitive.
 */
export function isCustomApiHostName(customApiHosts: readonly string[], hostname: string): boolean {
  return customApiHosts.includes(hostname.toLowerCase());
}

/**
 * ENG-1171: on a custom API host only the API (/v1/* and /anthropic/*) is served, OPTIONS
 * preflights included; every other path is a plain 404. /v1/admin/* is the admin API (route()
 * sends it to admin() alongside /admin/*), so it is not a customer's API either. The check runs
 * on the normalised pathname of the parsed URL (which resolves "..").
 */
export function isCustomApiHostPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, "");
  if (path === "/v1/admin" || path.startsWith("/v1/admin/")) return false;
  return path.startsWith("/v1/") || path.startsWith("/anthropic/");
}

/** What a cron trigger hands the Worker: the cron expression that fired and when it was due. */
export interface ScheduledController {
  cron: string;
  scheduledTime: number;
}

/**
 * The default pause between emails to users: Resend allows 2 requests a second. Email Service
 * publishes no per-second rate (only a daily quota that grows), so the same pace is used for it.
 */
const EMAIL_GAP_MS = 600;
/**
 * How recent a request must be for the bounded low-cache scan to include that account (15 min).
 * ENG-1235: the 10-minute tick pass (ENG-676/ENG-1179) is gone; the bounded scan now runs only
 * in the 01:05 UTC daily pass (see scheduledLowCache passActiveSince).
 */
const LOW_CACHE_TICK_ACTIVE_MS = 15 * 60_000;
/**
 * ENG-1180: the daily low-cache pass runs on the 01:05 UTC tick (the 10-minute PROBE_CRON is
 * "5-59/10 * * * *", so 01:05 is the first tick after the 01:00 UTC DIGEST_CRON). It used to run
 * inside the 01:00 digest call, which then held the DirectoryObject for 9 s (digest) plus 34 s
 * and 32.5 s CPU (lowCacheCandidates, exceededCpu and the DO reset) and overloaded every queued
 * caller at 01:01 UTC on 30 Dec. Running it on its own tick keeps the two heavy calls apart and
 * gives the pass the tick's 15-minute activeSince bound instead of the whole week.
 */
const LOW_CACHE_DAILY_RUN_MS = 5 * 60_000;
/**
 * ENG-1180: how long a handler keeps the last successful Directory `gate()` answer (ms). During
 * that time a request makes no Directory call for the gate, so a Directory reset (or a
 * Cloudflare-side restart of the object) does not turn every request into a queued RPC.
 * An admin config write drops it at once (see `bustRuntimeCache`).
 */
export const RUNTIME_CACHE_MS = 30_000;
/**
 * ENG-1180: how old a cached gate may be and still be served when the Directory call fails
 * (ms). Beyond it the cached overrides and paused state are too old to trust, and the request
 * fails (500) instead.
 */
export const RUNTIME_STALE_MAX_MS = 10 * 60_000;
/**
 * ENG-1180: how long a caller's last successful gate(person) answer (its person record and
 * personProviderWeekUsd) may be used when that caller's own read fails (ms). While the Directory
 * is overloaded, a request is never served a shared gate without its own person.
 */
export const CALLER_PERSON_CACHE_MS = 5 * 60_000;
/** ENG-1180: most callers kept in the per-isolate person cache; the least recently read is dropped. */
export const CALLER_PERSON_CACHE_MAX = 5_000;

/** ENG-1180: what a caller's own gate(person) read is cached as, for the fallback when that caller's read fails. */
export interface CachedCallerPerson {
  person?: PersonState;
  personProviderWeekUsd?: Partial<Record<string, number>>;
  at: number;
}

/**
 * ENG-1180: the runtime gate cached per handler (one Worker isolate), shared by the requests
 * served by that module instance. Only a request without a caller reuses it: `gate(person)`
 * returns the caller's own person record, which two accounts must never share. A request that
 * does name a caller caches its own person record (per caller, CALLER_PERSON_CACHE_MS) and,
 * when the Directory call fails, is served the shared gate plus that caller's cached person and
 * provider spend. A caller with nothing cached fails closed (the Directory error is thrown).
 * A fresh isolate starts with an empty cache.
 */
export interface RuntimeCache {
  /** The last successful caller-less gate and the time (now()) it was read. */
  gate?: { gate: Gate; at: number };
  /** The last successful caller-less gate even if older than RUNTIME_CACHE_MS: served when the Directory call fails, up to RUNTIME_STALE_MAX_MS old. */
  stale?: { gate: Gate; at: number };
  /** Per-caller person records from successful gate(person) reads, for the fallback when the caller's own read fails. */
  callers?: Map<number, CachedCallerPerson>;
  /** Bumped on an admin config write; a read in flight started before it is not cached. */
  busted: number;
}
function newRuntimeCache(): RuntimeCache {
  return { busted: 0, callers: new Map() };
}

/** ENG-1180: drop one caller's cached person after a write that changes it (block, level, grant, plan). */
export function bustCallerCache(c: Ctx, githubId: number): void {
  c.runtimeCache?.callers?.delete(githubId);
}

/**
 * ENG-1180: drop the cached gate after an admin config write (POST /admin/config, the dashboard
 * upstream switch, pause/unpause, an override change) so the next request reads the new overrides
 * straight away, not 30 s later. Cached per-caller person records are kept; a block or level
 * change goes through `bustCallerCache` (setBlocked, suspend).
 */
export function bustRuntimeCache(c: Ctx): void {
  const cache = c.runtimeCache;
  if (!cache) return;
  cache.busted++;
  cache.gate = undefined;
  cache.stale = undefined;
}

export function createHandler(options: HandlerOptions = {}): {
  fetch(request: Request, env: Env, execution?: BackgroundContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: Env): Promise<void>;
} {
  const now = options.now ?? (() => Date.now());
  const fetcher: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const statusCache: Ctx["statusCache"] = { at: 0 };
  const providersCache: Ctx["providersCache"] = { at: 0 };
  const runtimeCache: RuntimeCache = options.runtimeCache ?? newRuntimeCache();
  const emailGapMs = options.emailGapMs ?? EMAIL_GAP_MS;
  return {
    /**
     * Cron triggers: the daily digest (DIGEST_CRON), and every 10 minutes (PROBE_CRON) the speed
     * probes and the runway check. The weekly queue needs none, it runs on the first request of
     * the week. Never throws for an unknown cron.
     */
    async scheduled(controller: ScheduledController, env: Env): Promise<void> {
      if (controller.cron === PROBE_CRON) {
        try {
          await runProbes(env, fetcher, now, Number.isFinite(controller.scheduledTime) ? controller.scheduledTime : now());
        } catch (error) {
          console.error("speed probes: run failed", error instanceof Error ? error.name : "error");
        }
        // The same 10-minute trigger checks the runway (runway.ts), probes on or off.
        try {
          await runRunway(env, fetcher, now);
        } catch (error) {
          console.error("runway alerts: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-385: the auto-rollback's check and the queued pauses.
        try {
          await runUpstreamSafety(env, fetcher, now);
        } catch (error) {
          console.error("upstream safety: run failed", error instanceof Error ? error.name : "error");
        }
        try {
          await runInternalAlerts(env, fetcher, now);
        } catch (error) {
          console.error("internal routing alerts: run failed", error instanceof Error ? error.name : "error");
        }
        try {
          await runPaidOffListAlert(env, fetcher, now);
        } catch (error) {
          console.error("paid off-list alert: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-604: the Fireworks balance, at most one post an hour while it stays under its
        // low-balance threshold (Hy4's second upstream and the Fast plans both draw on it).
        try {
          await runProviderLowBalance(env, fetcher, now);
        } catch (error) {
          console.error("provider low balance: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-912: the price-drift alarm, at most one post a day per upstream+model.
        try {
          await runPriceDrift(env, fetcher, now);
        } catch (error) {
          console.error("price drift: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-986: the per-account hourly burn-rate alert, one per account per UTC day.
        try {
          await runBurnAlert(env, fetcher, now);
        } catch (error) {
          console.error("burn alert: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-873: hourly Stripe-to-dl subscription reconciliation (alerts the owner on drift only).
        try {
          await runSubscriptionReconcile(env, fetcher, now);
        } catch (error) {
          console.error("subscription reconcile: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1213: refund a charge on an actionable Stripe early fraud warning and cancel its
        // subscription (at most one sweep per 15 minutes, claimed in the Directory; default on).
        try {
          await runEfwAutoRefundCron(env, fetcher, now);
        } catch (error) {
          console.error("efw auto refund: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1256: evaluate existing review holds; shadow by default, admin release path only.
        try {
          await runPaymentReviewAutoCron(env, fetcher, now);
        } catch (error) {
          console.error("payment review auto: run failed", error instanceof Error ? error.name : "error");
        }
        // The same 10-minute tick prunes the raw log in small steps.
        try {
          await pruneRawLogs(env, now);
        } catch (error) {
          console.error("raw log pruning: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-902: copy one bounded batch of retained raw requests into request_finance.
        try {
          await backfillRequestFinance(env, now());
        } catch (error) {
          console.error("request finance backfill: run failed", error instanceof Error ? error.name : "error");
          // ENG-924: best-effort safe failure signal (a count and time, never the message).
          try {
            const directoryStub = directoryFor(env, "cron:tick:request-finance-note", now);
            if (typeof directoryStub.noteRequestFinanceTick === "function") await directoryStub.noteRequestFinanceTick({ at: now(), failed: true });
          } catch (noteError) {
            console.error("request finance backfill: tick note failed", noteError instanceof Error ? noteError.name : "error");
          }
        }
        // ENG-1148: copy one bounded batch of pre-deploy retained raw requests into supplier_cost_daily.
        try {
          await backfillSupplierCostDaily(env, now());
        } catch (error) {
          console.error("supplier cost daily backfill: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-926: refresh the cached admin dashboard CSVs (referrals, upstreams) once per tick.
        try {
          await refreshDashboardCsvCache(env, now);
        } catch (error) {
          console.error("dashboard csv cache: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1226: drain the analytics outbox and run the daily count+sum check (posts to
        // #product-eng only on mismatch).
        try {
          const url = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
          const post = async (text: string) => (url ? postSlackText(url, text, fetcher, 5000, "analytics outbox check") : false);
          await analyticsOutboxCronFor(env, fetcher, post, now());
        } catch (error) {
          console.error("analytics outbox: cron run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1227: analytics usage_day for yesterday, once per UTC day on the 00:10-00:20 tick
        // (Ash, 30 Dec). One indexed read of that day's person_daily rows in the Directory DO, no
        // per-request work; enqueued for the ENG-1226 outbox.
        try {
          const dueDay = usageDayDueDay(now());
          if (dueDay !== null) {
            const directoryStub = directoryFor(env, "cron:usage-day", now);
            await directoryStub.usageDayEnqueue(dueDay, true);
          }
        } catch (error) {
          console.error("analytics usage_day: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1131: refresh the light usage rollup in the VITALS DO at most once an hour (one bounded
        // Directory RPC of SQL-counted totals, no gate(); a tick sooner than an hour skips it).
        try {
          const at = now();
          const adminIds = [...readFreeConfig(env as unknown as Record<string, unknown>).adminGithubIds];
          await refreshRollupUsage({ DIRECTORY: env.DIRECTORY, VITALS: env.VITALS }, at, adminIds);
        } catch (error) {
          console.error("rollup usage: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1164: the daily errors rollup into the same VITALS DO, off the Directory's heavy
        // reports; a few bounded 6-hour Directory aggregates per tick, served at
        // GET /v1/admin/rollup-errors.json.
        try {
          await refreshRollupErrors({ DIRECTORY: env.DIRECTORY, VITALS: env.VITALS }, now());
        } catch (error) {
          console.error("rollup errors: run failed", error instanceof Error ? error.name : "error");
        }
        // Mondays from 01:30 UTC through Tuesday, it carries on the weekly_reset email where the
        // daily run stopped (nothing on other days, without touching the Directory).
        try {
          const at = now();
          if (weeklyResetWindow(at, "tick")) await scheduledWeeklyReset(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, at, emailGapMs, "tick");
        } catch (error) {
          console.error("user emails (weekly_reset): run failed", error instanceof Error ? error.name : "error");
        }
        // The same for paying accounts' plan_reset (once free tokens have ended).
        try {
          const at = now();
          if (weeklyResetWindow(at, "tick")) await scheduledPlanReset(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, at, emailGapMs, "tick");
        } catch (error) {
          console.error("user emails (plan_reset): run failed", error instanceof Error ? error.name : "error");
        }
        // Every tick: Nicole's day-0 tips email to new dl.new accounts an hour in (the window
        // in tipsCandidates picks who is due; the claim keeps it to once per person).
        try {
          await scheduledTips(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, now(), emailGapMs);
        } catch (error) {
          console.error("user emails (tips_d0): run failed", error instanceof Error ? error.name : "error");
        }
        // Experiment A1: the +30 minute "no first request" nudge email, a 50/50 account holdout
        // (off by default; nothing goes until nudgeExperimentStartsAt is set).
        try {
          await scheduledNudge(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, now(), emailGapMs);
        } catch (error) {
          console.error("user emails (nudge_30): run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-951: the activation nudge email to sign-ups with no request yet, 24 to 48 hours in
        // (off by default; nothing goes until onboardingNudgeD1 is switched on).
        try {
          await scheduledD1Nudge(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, now(), emailGapMs);
        } catch (error) {
          console.error("user emails (nudge_d1): run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1054: at 24h after a new paid sub with no request yet, a second #support line to Nicole.
        try {
          await scheduledPaidSupport(env, fetcher, now());
        } catch (error) {
          console.error("support slack (paid follow-up): run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1180: the daily low-cache pass moved here from the 01:00 UTC digest cron. It runs
        // once a day on the first tick after 01:00 UTC (01:05), gated by lowCacheDailyDue.
        try {
          const at = now();
          if (await lowCacheDailyDue(env, at)) {
            await scheduledLowCache(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, at, emailGapMs, { daily: true });
          }
        } catch (error) {
          console.error("user emails (c1_low_cache): daily pass failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1235: the low-cache warning no longer runs on this 10-minute tick. The tick's
        // lowCacheCandidates call held the single Directory DO 9.1-12.6 s wall / 7.4-9.5 s CPU
        // (17:07, 17:18, 17:27 UTC on 30 Dec, right after the #1201 activeSince bound) and
        // overloaded every queued caller for ~30-36 s each time, 2-3 bursts an hour. The nudge
        // runs on the 01:05 UTC daily pass above and on demand from POST /admin/low-cache/run.
        // ENG-1003: the day-2 renewal downgrade notice (renewal_downgrade_soon) before a past_due
        // plan moves to Free; flag-gated inside (renewalEmails, off by default).
        try {
          await scheduledRenewalDowngradeEmails(env, readFreeConfig(env as unknown as Record<string, unknown>), fetcher, now(), emailGapMs);
        } catch (error) {
          console.error("user emails (renewal_downgrade_soon): tick failed", error instanceof Error ? error.name : "error");
        }
        // ENG-675: a paid Checkout whose "Finish setting up" email failed (or whose webhook
        // never stored it) is emailed from here, at most once a day until the claim window ends.
        try {
          const at = now();
          const url = new URL(DEFAULT_PUBLIC_URL);
          const config = readFreeConfig(env as unknown as Record<string, unknown>);
          await sendDueClaimEmails({ request: new Request(url), url, env, config, now: () => at, fetch: fetcher, ip: "127.0.0.1", ipNet: "127.0.0.1", base: DEFAULT_PUBLIC_URL, statusCache: { value: undefined, at: 0 }, providersCache: { value: undefined, at: 0 }, emailGapMs, progressHeartbeatMs: PROGRESS_HEARTBEAT_MS });
        } catch (error) {
          console.error("paid: claim email backfill: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-873: never-claimed plan Checkouts past the claim window: cancel the orphaned subscription.
        try {
          const at = now();
          const url = new URL(DEFAULT_PUBLIC_URL);
          await expireUnclaimedCheckouts({ request: new Request(url), url, env, config: readFreeConfig(env as unknown as Record<string, unknown>), now: () => at, fetch: fetcher, ip: "127.0.0.1", ipNet: "127.0.0.1", base: DEFAULT_PUBLIC_URL, statusCache: { value: undefined, at: 0 }, providersCache: { value: undefined, at: 0 }, emailGapMs, progressHeartbeatMs: PROGRESS_HEARTBEAT_MS });
        } catch (error) {
          console.error("paid: unclaimed checkout expiry: run failed", error instanceof Error ? error.name : "error");
        }
        return;
      }
      if (controller.cron === STATUS_CRON) {
        try {
          await runStatusProbes(env as unknown as Record<string, unknown>, fetcher, now);
        } catch (error) {
          console.error("status probe: run failed", error instanceof Error ? error.name : "error");
        }
        // ENG-1230: the 5-minute fraud alert tick (one alert per kind per window bucket).
        try {
          const { runFraudAlertTick } = await import("./fraud-signals.js");
          await runFraudAlertTick({ env, now: now(), fetch: fetcher });
        } catch (error) {
          console.error("fraud alert tick: run failed", error instanceof Error ? error.name : "error");
        }
        return;
      }
      // ENG-1204: the off-box dead-man watcher for dl-test, every 2 minutes. HEARTBEAT_WATCH=false
      // (staging) skips the cron; POST /admin/heartbeat/check stays available on demand.
      if (controller.cron === HEARTBEAT_CRON) {
        try {
          const heartbeatConfig = readFreeConfig(env as unknown as Record<string, unknown>);
          if (!heartbeatConfig.heartbeatWatch) return;
          await runHeartbeatWatch({ ...env, staging: heartbeatConfig.signinEmailCapture }, fetcher, now);
        } catch (error) {
          console.error("dl-test heartbeat: run failed", error instanceof Error ? error.name : "error");
        }
        return;
      }
      if (controller.cron !== DIGEST_CRON) {
        console.error("scheduled: unknown cron", controller.cron);
        return;
      }
      const config = readFreeConfig(env as unknown as Record<string, unknown>);
      // The time it was due, so a late or retried run still reports the day before 01:00 UTC.
      const at = Number.isFinite(controller.scheduledTime) ? controller.scheduledTime : now();
      const digest = await directoryFor(env, "cron:digest", () => at).dailyDigest(at, policyOf(config), config.paused);
      if (digest) await deliver({ config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now }, [digest]);
      try {
        await scheduledUserEmails(env, config, fetcher, now(), emailGapMs);
      } catch (error) {
        console.error("user emails (daily): run failed", error instanceof Error ? error.name : "error");
      }
      // ENG-1180: the low-cache warning no longer runs here. It was the heavy call in this
      // 01:00 UTC digest (lowCacheCandidates 32.5 s CPU, DO reset, overloaded callers 01:01 UTC on
      // 30 Dec); the 01:05 UTC tick runs the daily pass, gated by lowCacheDailyDue.
      // After the daily emails, so they go first within the day's limit.
      try {
        await scheduledWeeklyReset(env, config, fetcher, now(), emailGapMs, "daily");
      } catch (error) {
        console.error("user emails (weekly_reset): run failed", error instanceof Error ? error.name : "error");
      }
      try {
        await scheduledPlanReset(env, config, fetcher, now(), emailGapMs, "daily");
      } catch (error) {
        console.error("user emails (plan_reset): run failed", error instanceof Error ? error.name : "error");
      }
      // ENG-1003: the renewal downgrade email's daily backstop (flag-gated inside).
      try {
        await scheduledRenewalDowngradeEmails(env, config, fetcher, now(), emailGapMs);
      } catch (error) {
        console.error("user emails (renewal_downgrade_soon): run failed", error instanceof Error ? error.name : "error");
      }
    },
    async fetch(request: Request, env: Env, execution?: BackgroundContext): Promise<Response> {
      const receivedAt = now();
      let config: FreeConfig;
      try {
        config = readFreeConfig(env as unknown as Record<string, unknown>);
      } catch (error) {
        if (error instanceof ConfigError) {
          // ENG-887: the setting name and expected format go to the Worker log, never to the caller.
          console.error("config: invalid settings", error.message);
          return apiError(500, "misconfigured", "The service isn't configured correctly. Try again later.");
        }
        throw error;
      }
      const url = new URL(request.url);
      const ip = clientIp(request, config.trustForwardedFor);
      const background = options.background ?? backgroundOf(execution);
      // ENG-1171: a custom API host (customApiHosts) is API-only. Only hosts that are not
      // first-party are ever considered, so api.dl.new and the other first-party hosts make no
      // Directory read here (exactly as before). The choice is made before route() from env
      // config + the admin override only; runtime() is never called here (it must first see the
      // signed-in caller, or every later runtime(c) would get a caller-less cached gate).
      let customApiHost = false;
      // ENG-1171: the Cloudflare for SaaS CNAME target (fallback.dl.new, behind the customer hosts
      // with a proxied CNAME) is ALWAYS API-only: direct requests to it serve /v1/* and
      // /anthropic/* only and 404 everything else (it is in front of the site Worker too), whatever
      // customApiHosts says. No overrides read and no error path: it does not depend on the list.
      if (url.hostname.toLowerCase().replace(/\.$/, "") === SAAS_FALLBACK_HOST) {
        customApiHost = true;
      } else if (!isFirstPartyApiHost(url.hostname, config)) {
        try {
          // ENG-1240: a pure read; one retry if the Directory DO reset on its code update (deploy).
          const overrides = await retryDoOverload(() => directoryFor(env, "(pre-route) custom-api-host", () => receivedAt).overrides(), {
            delays: [],
            alsoRetry: isDoResetError,
            resetRetryDelayMs: resetRetryDelayMsFor(env),
          });
          const override = overrides.customApiHosts;
          const effective = Array.isArray(override) && override.every((host) => typeof host === "string") ? override : config.customApiHosts;
          customApiHost = isCustomApiHostName(effective, url.hostname);
        } catch (error) {
          // Fail closed: an unreadable override means an unknown host gets API paths only, not 500.
          console.error("custom api host: overrides read failed", error instanceof Error ? error.name : "error");
          customApiHost = true;
        }
      }
      const base = baseForRequest(url.origin, config.publicUrl, config.webApiUrl, customApiHost);
      const ctx: Ctx = { request, url, env, config, now, receivedAt, fetch: fetcher, ip, ipNet: rateLimitNetwork(ip), base, statusCache, providersCache, runtimeCache, emailGapMs, progressHeartbeatMs: options.progressHeartbeatMs ?? PROGRESS_HEARTBEAT_MS, ...(customApiHost ? { customApiHost: true } : {}), ...(background ? { background } : {}) };
      let response: Response;
      try {
        response = await route(ctx);
      } catch (error) {
        // ENG-1240: a deploy switch can exhaust the gate's overload retry budget or hit a
        // secondary read. An idempotent GET read is asked once more from the top; any other
        // method or path (and every other error) propagates as before.
        if (!isDoOverloadError(error) || !isIdempotentReadRoute(request.method, url.pathname)) throw error;
        const delay = Math.min(Math.round(resetRetryDelayMsFor(env) * (0.75 + 0.5 * Math.random())), IDEMPOTENT_READ_RETRY_MAX_WAIT_MS);
        console.warn(`fetch: Directory DO overload on idempotent read; retrying once in ${delay}ms`);
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        response = await route({ ...ctx, runtimeState: undefined, shortGateRetry: true });
      }
      // ENG-1076: every response carries HSTS unless the route set its own.
      const headers = new Headers(response.headers);
      if (!headers.has("strict-transport-security")) headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    },
  };
}

/** The execution context's way to keep a task alive past the response, when there is one. */
function backgroundOf(execution: BackgroundContext | undefined): ((task: Promise<unknown>) => void) | undefined {
  if (!execution || typeof execution.waitUntil !== "function") return undefined; // portable-exception: optional, see BackgroundContext
  return (task) => execution.waitUntil(task); // portable-exception: optional, see BackgroundContext
}

export default createHandler();

async function route(c: Ctx): Promise<Response> {
  const path = c.url.pathname.replace(/\/+$/, "") || "/";
  const method = c.request.method;
  // ENG-1171: a customer's custom API host (Cloudflare for SaaS in the dl.new zone) sends every
  // path to this Worker: serve only the API (/v1/* and /anthropic/*, OPTIONS included), and a
  // plain 404 everywhere else. Checked on the normalised pathname of the URL itself (it already
  // resolves ".."), so /v1/../admin/... can't reach another host's routes.
  if (c.customApiHost && !isCustomApiHostPath(c.url.pathname)) {
    return apiError(404, "not_found", `${method} ${c.url.pathname} isn't a route.`);
  }
  if (c.url.hostname === ADMIN_HOST && path === "/" && (method === "GET" || method === "HEAD")) {
    return new Response(null, { status: 302, headers: { location: "/admin", "cache-control": "no-store" } });
  }
  if (path === "/health") return json({ ok: true, service: "free", version: VERSION });
  if (path === "/mcp") return mcpRoute(c, method);
  if (path === "/live") return liveDashboard(c, directory);
  if (path === EXPORT_PATH) return exportDurableObjects(c);

  if (method === "POST" && path === "/v1/device/code") return deviceCode(c);
  if (method === "POST" && path === "/v1/device/token") return deviceToken(c);
  if (method === "POST" && path === "/v1/token/refresh") return refresh(c);
  if (method === "POST" && path === "/v1/token/revoke") return revoke(c);
  if (path === "/v1/keys" || path.startsWith("/v1/keys/")) return keys(c, path.slice("/v1/keys".length).replace(/^\//, ""), method);
  if (path === "/v1/status" && (method === "GET" || method === "OPTIONS")) return status(c);
  if (path === "/v1/health/dl-test" && (method === "GET" || method === "HEAD")) return dlTestHeartbeatFreshness(c);
  if (path === "/v1/health/uptime" && (method === "GET" || method === "HEAD")) return healthUptime(c);
  if (path === "/v1/providers" && (method === "GET" || method === "OPTIONS")) return providersPublic(c);
  if (method === "GET" && path === "/v1/me") return me(c);
  if (path === "/v1/plans" && (method === "GET" || method === "OPTIONS")) return plansPublic(c);
  // ENG-940: the typical tok/s per plan tier, public (the site's /pricing speed row and the CLI's Free line).
  if (path === "/v1/speed" && (method === "GET" || method === "OPTIONS")) return speedPublic(c);
  if (method === "GET" && path === "/v1/usage") return usage(c);
  if (method === "POST" && path === "/v1/plan/fallback") return planFallback(c);
  if (method === "GET" && path === "/v1/models") return models(c);
  if (method === "POST" && path === "/v1/chat/completions") return chatCompletions(c);
  if (method === "POST" && path === "/v1/try-keys") return tryKeysIssue(c);
  if (path === "/v1/responses" || path.startsWith("/v1/responses/")) return responses(c, path, method);
  if (method === "POST" && path === "/v1/events") return events(c);
  if (method === "POST" && path === "/v1/invite/shown") return inviteShown(c);
  if (path === "/v1/autopilot-keys" || path.startsWith("/v1/autopilot-keys/")) return autopilotKeys(c, path.slice("/v1/autopilot-keys".length).replace(/^\//, ""), method);
  if (path === "/v1/harness-keys" || path.startsWith("/v1/harness-keys/")) return harnessKeys(c, path.slice("/v1/harness-keys".length).replace(/^\//, ""), method);
  if (path.startsWith("/anthropic/")) return anthropic(c, path.slice("/anthropic".length), method);
  if (method === "POST" && path === "/v1/feedback") return feedback(c);
  if ((method === "GET" || method === "POST") && path === ACCESS_REQUEST_PATH) return accessRequest(c, method);
  if (method === "GET" && path === "/v1/feedback/reply-address") return feedbackReplyAddress(c);
  if (method === "POST" && path === "/v1/telemetry/download") return telemetry(c, "download");
  if (method === "POST" && path === "/v1/telemetry/install") return telemetry(c, "install");
  if (method === "POST" && path === "/v1/telemetry/visit") return websiteTelemetry(c, "visit");
  if (method === "POST" && path === "/v1/telemetry/install-copied") return websiteTelemetry(c, "copy");
  if (method === "POST" && path === "/v1/telemetry/checkout") return checkoutTelemetry(c);
  if (method === "POST" && path === "/v1/telemetry/gpu") return telemetry(c, "gpu");
  if (method === "POST" && path === "/v1/telemetry/web") return webTelemetry(c);
  if (method === "POST" && path === "/v1/install-code/exchange") return installCodeExchange(c);
  if (method === "POST" && path === AGENT_REQUEST_PATH) return agentRequest(c);
  if (method === "POST" && path === AGENT_PICK_PATH) return agentPick(c);
  if (method === "POST" && path === SELFTEST_PATH) return selfTestReport(c);
  if (path.startsWith("/v1/cli-login/")) {
    const handled = paidV1(c, path, method);
    if (handled) return handled;
  }
  if (path.startsWith("/web/")) return web(c, path, method);
  if (method === "GET" && path.startsWith("/v1/referrals/")) return referralLookup(c, path.slice("/v1/referrals/".length));
  if (path.startsWith("/v1/claim/")) return claim(c, path.slice("/v1/claim/".length), method);
  if (method === "POST" && path === "/v1/billing/checkout") return billingCheckout(c);
  if (method === "POST" && path === "/v1/topup/checkout") return topupPackCheckout(c);
  if (method === "POST" && path === "/v1/billing/portal") return billingPortal(c);
  if (method === "POST" && path === "/v1/billing/webhook") return billingWebhook(c);

  if (method === "GET" && path === "/device") return devicePage(c);
  // ENG-410: only the confirm page's own form (a POST from this origin, with its grant cookie)
  // starts the browser's GitHub sign-in; a link (GET) does nothing.
  if (path === "/device/authorize") return method === "POST" ? deviceAuthorize(c) : donePage("Use the form", "Start sign-in from the confirm page your terminal opened.", 405);
  if (method === "POST" && path === "/device/consent") return deviceConsent(c);
  if (method === "GET" && path === CALLBACK_PATH) return oauthCallback(c);
  if (method === "POST" && path === "/device/deny") return deviceDeny(c);
  if (method === "POST" && path === "/device/invite") return deviceInvite(c);
  if (method === "POST" && path === "/device/no-invite") return deviceNoInvite(c);
  if (method === "POST" && path === "/device/details") return deviceDetails(c);
  if ((method === "GET" || method === "POST") && path === "/email/stop") return emailStop(c, method);
  if ((method === "GET" || method === "POST") && path === NO_GITHUB_PATH) return noGithub(c, method);
  if (method === "GET" && path === LEGACY_ADMIN_CALLBACK_PATH) return adminCallback(c, LEGACY_ADMIN_CALLBACK_PATH);

  // The refresh-token → admin JWT exchange, for scripts and timers (no browser session needed).
  if (method === "POST" && path === "/admin/session") return adminSessionExchange(c);
  if (method === "GET" && path === "/admin/signin/handoff") return adminSignInHandoff(c);
  if (path === "/admin" || path === "/admin/signin" || path === "/admin/signout" || path.startsWith("/admin/dashboard/")) return adminWeb(c, path, method);

  if (path === "/email-log" || path.startsWith("/email-log/")) return emailLogRoute(c, method, path);

  const adminPath = path.startsWith("/v1/admin/") ? path.slice(3) : path;
  if (adminPath.startsWith("/admin/")) return admin(c, adminPath.slice("/admin/".length), method);

  return apiError(404, "not_found", `${method} ${c.url.pathname} isn't a route.`);
}

/** ENG-1240: cap on the single top-level retry's wait after a DO overload on an idempotent read (ms). */
const IDEMPOTENT_READ_RETRY_MAX_WAIT_MS = 1000;

/** ENG-1240: pure-read GET routes that may be asked again once after a DO overload. */
const IDEMPOTENT_READ_PATHS: ReadonlySet<string> = new Set([
  "/v1/models",
  "/v1/me",
  "/v1/usage",
  "/v1/plans",
  "/v1/providers",
  "/v1/speed",
  "/v1/status",
  "/web/plans",
  "/web/account",
  "/web/billing",
  "/web/usage",
  "/web/usage/live",
  "/web/settings",
  "/web/api-keys",
  "/web/management-keys",
]);

/** ENG-1240: whether a request is an idempotent GET read eligible for the top-level overload retry. */
function isIdempotentReadRoute(method: string, pathname: string): boolean {
  if (method !== "GET") return false;
  const path = pathname.replace(/\/+$/, "") || "/";
  return IDEMPOTENT_READ_PATHS.has(path) || path.startsWith("/v1/referrals/");
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * The caller's address: `cf-connecting-ip`, set by Cloudflare. `x-forwarded-for` only with
 * `trustForwardedFor` (a trusted proxy in front), and then its last address, the one that proxy
 * saw: earlier entries are whatever the client sent. Otherwise "unknown".
 */
export function clientIp(request: Request, trustForwardedFor: boolean): string {
  const cf = request.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  if (!trustForwardedFor) return "unknown";
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded?.at(-1) ?? "unknown";
}

export async function limited(c: Ctx, key: string, limit: Limit): Promise<number | undefined> {
  const stored = await rateKey(c, key);
  const outcome = await c.env.RATE_LIMITER.getByName(stored).spend(stored, limit, 1, c.now());
  return outcome.allowed ? undefined : outcome.retryAfterSeconds;
}

/** Each request's network hash, worked out once. */
const bucketNetworks = new WeakMap<Ctx, Promise<string>>();

/**
 * `key` as the rate limiter stores it. A key ending in the caller's network (`<kind>:ip:<ipNet>`)
 * has the network replaced by a keyed hash, so neither the Durable Object's name nor its row
 * holds an address; the kind prefix stays readable. Every bucket key goes through here.
 */
export async function rateKey(c: Ctx, key: string): Promise<string> {
  if (!key.endsWith(`:${c.ipNet}`)) return key;
  let hash = bucketNetworks.get(c);
  if (!hash) {
    hash = bucketNetworkHash(c.config.tokenSigningKey, c.ipNet);
    bucketNetworks.set(c, hash);
  }
  return `${key.slice(0, key.length - c.ipNet.length)}h${await hash}`;
}

/** HMAC-SHA256 of the network under the signing key, as 32 hex characters (128 bits). */
async function bucketNetworkHash(secret: string, ipNet: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(`rate-limit-network:${ipNet}`)));
  return [...mac.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A short rate limit: 429 with Retry-After, and `retryable` so the Anthropic route answers 429
 * (rate_limit_error) instead of a 403 Claude Code would read as a login problem.
 */
export function rateLimited(retryAfter: number, headers: Record<string, string> = {}): Response {
  return apiError(429, "rate_limited", `Too many requests. Try again in ${retryAfter} seconds.`, { retryAfter, retryable: true }, { "retry-after": String(retryAfter), ...headers });
}

/**
 * ENG-1066 (F6): JSON bodies on the non-model routes are capped at 1 MiB, whether the length is
 * declared or arrives in chunks. An oversized body is refused like a malformed one.
 */
export const MAX_JSON_BYTES = 1024 * 1024;
export async function readJson(c: Ctx): Promise<Record<string, unknown> | undefined> {
  try {
    const declared = c.request.headers.get("content-length");
    if (declared !== null && Number(declared) > MAX_JSON_BYTES) return undefined;
    let raw = "";
    let total = 0;
    const reader = c.request.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_JSON_BYTES) {
          await reader.cancel();
          return undefined;
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    }
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function readForm(c: Ctx): Promise<URLSearchParams> {
  return new URLSearchParams(await c.request.text());
}

/** The level a person is served at: basic with its tokens set to 0 (the level off) is Starter. */
function servedLevel(level: Level, config: FreeConfig): Level {
  return level === "basic" && config.basicWeeklyTokens <= 0 ? "starter" : level;
}

/**
 * Below the bar with no free tokens at all: Starter with the setting at 0, or a Starter account
 * the creation-batch check flagged (never said to the person).
 */
function noFreeTokens(level: Level, config: FreeConfig, batchFlagged: boolean): boolean {
  return servedLevel(level, config) === "starter" && (batchFlagged || config.starterWeeklyTokens <= 0);
}

/** The basic level's rule, from the effective config. Admin-only: never in a response to the person. */
function basicRule(config: FreeConfig): BasicRule {
  return { minAccountAgeDays: config.basicMinAccountAgeDays, weeklyTokens: config.basicWeeklyTokens };
}

/**
 * The allowance's limits for a level. `bonusTokens`: this week's referral bonus, added on top of
 * Full's weekly allowance. Basic and Starter get every model on their own tokens and dollar cap;
 * a batch-flagged Starter account gets 0 tokens. `trial`: the account is on the one-time trial,
 * of `trialTokens` plus `trialBonusTokens` (its referral bonus, see `trialBonuses` in referrals.ts).
 */
function limitsFor(config: FreeConfig, bonusTokens = 0, level: Level = "full", batchFlagged = false, trial = false, trialBonusTokens = 0): Limits {
  const limits = levelLimits(config, bonusTokens, level, batchFlagged);
  return trial ? { ...limits, trialTokens: config.trialTokens + Math.max(0, trialBonusTokens) } : limits;
}

/**
 * Whether an account is on the new-user trial: the trial is on (`trialCutoff` set), the account
 * was admitted at or after the cutoff, and it isn't an admin. Everyone admitted before the cutoff
 * is grandfathered: the weekly free allowance as before. Unknown admission (no Directory row): not on trial.
 */
export function onTrial(config: Pick<FreeConfig, "trialCutoff" | "adminGithubIds">, githubId: number, admittedAt: number | null | undefined): boolean {
  if (config.trialCutoff === undefined || admittedAt === null || admittedAt === undefined) return false;
  if (config.adminGithubIds.has(githubId)) return false;
  return admittedAt >= config.trialCutoff;
}

function levelLimits(config: FreeConfig, bonusTokens: number, level: Level, batchFlagged: boolean): Limits {
  const served = servedLevel(level, config);
  // Two weekly dollar budgets: `weeklyUsd` is GPT-6's (every GPT-6 model), `deepseekWeeklyUsd`
  // DeepSeek's. A setting of "none" is no cap (null).
  const base = {
    weeklyTokens: config.weeklyTokens,
    proTokensPerWeek: config.offers.pro.tokensPerWeek,
    proDeepseekUsdPerWeek: proDeepseekWeeklyUsd(config),
  };
  if (served === "full") return { ...base, weeklyUsd: config.perPersonWeeklyUsdCap, deepseekWeeklyUsd: config.deepseekWeeklyUsdCap ?? null, level: "full", ...(bonusTokens > 0 ? { bonusTokens } : {}) };
  if (served === "basic") return { ...base, weeklyUsd: config.basicWeeklyUsdCap, deepseekWeeklyUsd: config.basicDeepseekWeeklyUsdCap ?? null, level: "basic", levelTokens: config.basicWeeklyTokens };
  // A batch-flagged Starter account gets nothing of either.
  if (batchFlagged) return { ...base, weeklyUsd: 0, deepseekWeeklyUsd: 0, level: "starter", levelTokens: 0 };
  return { ...base, weeklyUsd: config.starterWeeklyUsdCap, deepseekWeeklyUsd: config.starterDeepseekWeeklyUsdCap ?? null, level: "starter", levelTokens: config.starterWeeklyTokens };
}

/**
 * Pro's weekly open-models (DeepSeek) budget: `proOpenModelsMultiplier` times a Full free
 * account's (`deepseekWeeklyUsdCap`); null (no cap) when the free one has none.
 */
export function proDeepseekWeeklyUsd(config: Pick<FreeConfig, "deepseekWeeklyUsdCap" | "proOpenModelsMultiplier">): number | null {
  if (config.deepseekWeeklyUsdCap === undefined) return null;
  return Math.round(config.deepseekWeeklyUsdCap * config.proOpenModelsMultiplier * 1e6) / 1e6;
}

/**
 * One person's limits as their own requests get them: their level (basic with its tokens off is
 * Starter), the creation-batch flag (0 tokens) and this week's referral bonus. For admin views of
 * someone else, where `runtime(c)` holds the caller.
 */
async function personLimits(c: Ctx, config: FreeConfig, githubId: number, now: number): Promise<{ level: Level; limits: Limits }> {
  const person = (await directory(c).gate(now, policyOf(c.config), githubId)).person;
  const level = servedLevel(person?.level ?? "full", config);
  return { level, limits: allocated(config, limitsFor(config, person?.bonusTokens, level, person?.batchFlagged === true, onTrial(config, githubId, person?.admittedAt), person?.trialBonusTokens), githubId, person, now) };
}

/**
 * `limits` with the token allocator applied (allocator.ts): the start grant, the step reached and
 * this week's grace. Admins, blocked accounts and unknown people are left as they are.
 */
function allocated(config: FreeConfig, limits: Limits, githubId: number, person: Pick<PersonState, "blocked" | "bonusTokens" | "allocator"> | undefined, now: number): Limits {
  if (!person || person.blocked || config.adminGithubIds.has(githubId)) return limits;
  return allocatedLimits(limits, {
    settings: config,
    state: person.allocator ?? null,
    week: weekStart(now),
    steps: { starter: levelLimits(config, 0, "starter", false), basic: levelLimits(config, 0, "basic", false), full: levelLimits(config, person.bonusTokens, "full", false) },
  });
}

/** What an allocator decision needs from this request (allocator.ts AllocatorRun). */
async function allocatorRun(c: Ctx, config: FreeConfig, githubId: number): Promise<AllocatorRun> {
  return {
    directory: directory(c),
    fetch: c.fetch,
    now: () => c.now(),
    apiKey: c.config.openRouterApiKey,
    settings: config,
    rules: config.detection,
    user: await safetyIdentifier(githubId),
    fullTokens: config.weeklyTokens,
  };
}

/** An event code as the admin API shows it: times as ISO strings, who used it. */
function eventCodeView(row: EventCodeRow): Record<string, unknown> {
  return {
    ...row,
    expiresAt: new Date(row.expiresAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    endedAt: row.endedAt === null ? null : new Date(row.endedAt).toISOString(),
    people: row.people.map((person) => ({ ...person, at: new Date(person.at).toISOString() })),
  };
}

/** The level thresholds, from the effective config. */
function levelThresholds(config: FreeConfig): LevelThresholds {
  return { minAccountAgeDays: config.fullMinAccountAgeDays, minPublicRepos: config.fullMinPublicRepos, minContributions: config.fullMinContributions };
}

/** The additional checks' thresholds, from the effective config. Admin-only: never in a response to the person. */
function signalThresholds(config: FreeConfig): SignalThresholds {
  return {
    humanSignalsNeeded: config.humanSignalsNeeded,
    minActiveWeeks: config.minActiveWeeks,
    minRepoAgeDays: config.minRepoAgeDays,
    minSocial: config.minSocial,
    minFollowers: config.minFollowers,
    batchWindowDays: config.batchWindowDays,
    batchSize: config.batchSize,
    batchDensityFactor: config.batchDensityFactor,
  };
}

/** A people row's stored signals, as admission.ts takes them. */
function storedSignals(person: LevelSignalRow): GithubSignals {
  return {
    accountAgeDays: person.account_age_days ?? 0,
    publicRepos: person.public_repos ?? 0,
    followers: person.followers ?? 0,
    contributions: person.contributions ?? 0,
    restrictedContributions: person.restricted_contributions ?? 0,
    createdDay: person.github_created_day ?? null,
    activeWeeks: person.active_weeks ?? null,
    outsideContributions: person.outside_contributions ?? null,
    oldestRepoCreatedAt: person.oldest_repo_at ?? null,
    social: person.social ?? null,
  };
}

/**
 * Every person's stored signals and the checks they pass today, for the admin people API and
 * the dashboard: why someone is Starter. Admin-only.
 */
function peopleChecks(people: Array<LevelSignalRow & { status?: PersonStatus }>, config: FreeConfig, now: number, eventSignups: ReadonlySet<number> = new Set()): Map<number, LevelChecks> {
  const rules = signalThresholds(config);
  // Blocked accounts don't count as peers or as the young background, exactly as at sign-in
  // (directory-object.ts #batchPeers, ENG-561): the dashboard then explains the same decision.
  const counted = people.filter((person) => person.status !== "blocked");
  const peers = batchCounter(
    counted.map((person) => person.github_created_day ?? null),
    rules.batchWindowDays,
  );
  const bar = levelThresholds(config);
  const youngSince = dayOf(now) - bar.minAccountAgeDays;
  const youngAccounts = counted.filter((person) => person.github_created_day !== null && person.github_created_day !== undefined && person.github_created_day >= youngSince).length;
  const out = new Map<number, LevelChecks>();
  for (const person of people) {
    // The count includes the person's own row when it is counted at all; the check counts the others.
    const day = person.github_created_day ?? null;
    const own = person.status === "blocked" || day === null ? 0 : 1;
    // Someone who signed up with an event code is never in a creation batch.
    const batchPeers = eventSignups.has(person.github_id) ? 0 : Math.max(0, peers(day) - own);
    out.set(person.github_id, levelChecks(storedSignals(person), bar, rules, { now, batchPeers, youngAccounts }));
  }
  return out;
}

/**
 * TOKEN_SIGNING_KEY's per-purpose subkeys (HKDF, shared/src/keys.ts), worked out once per key.
 * `legacy` is the raw key everything was signed with before the split: it still verifies JWTs
 * (until the longest session made before the split, 7 days, has expired), unsubscribe links (in
 * emails already sent, so for as long as the key itself is kept) and admin CSRF tokens (forms
 * open at deploy time). Nothing is signed with it any more.
 */
interface ServiceKeys {
  jwt: CryptoKey;
  ipHash: CryptoKey;
  csrf: CryptoKey;
  unsubscribe: CryptoKey;
  broadcast: CryptoKey;
  legacy: CryptoKey;
}

const serviceKeyCache = new Map<string, Promise<ServiceKeys>>();
export function serviceKeys(config: FreeConfig): Promise<ServiceKeys> {
  let keys = serviceKeyCache.get(config.tokenSigningKey);
  if (!keys) {
    const secret = config.tokenSigningKey;
    keys = (async () => ({
      jwt: await subkey(secret, "jwt"),
      ipHash: await subkey(secret, "ip-hash"),
      csrf: await subkey(secret, "csrf"),
      unsubscribe: await subkey(secret, "unsubscribe"),
      broadcast: await subkey(secret, "broadcast"),
      legacy: await hmacKey(secret),
    }))();
    serviceKeyCache.set(secret, keys);
  }
  return keys;
}

/** The key new JWTs (access, admin, web and paid sessions) are signed with. */
export async function signingKey(config: FreeConfig): Promise<CryptoKey> {
  return (await serviceKeys(config)).jwt;
}

/** The keys a JWT may be signed with: the JWT subkey, then the legacy key (see ServiceKeys). */
export async function jwtVerifyKeys(config: FreeConfig): Promise<CryptoKey[]> {
  const keys = await serviceKeys(config);
  return [keys.jwt, keys.legacy];
}

/** The key new unsubscribe links are signed with. */
export async function unsubscribeKey(config: FreeConfig): Promise<CryptoKey> {
  return (await serviceKeys(config)).unsubscribe;
}

/** The keys an unsubscribe link may be signed with: the unsubscribe subkey, then the legacy key. */
export async function unsubscribeVerifyKeys(config: FreeConfig): Promise<CryptoKey[]> {
  const keys = await serviceKeys(config);
  return [keys.unsubscribe, keys.legacy];
}

/** A keyed hash of a network (`label` keeps each use apart), under the ip-hash subkey. */
async function hashNetwork(config: FreeConfig, label: string, network: string): Promise<string> {
  return hmacHex((await serviceKeys(config)).ipHash, `${label}:${network}`);
}

/** ENG-883: a keyed hash of the request's network, for the API-key new-network check (key-safety.ts). Never the raw IP. */
async function keyNetworkHash(c: Ctx): Promise<string> {
  return hashNetwork(c.config, "key-network", networkOf(c.ip) ?? c.ipNet);
}

/** `sid` is the refresh-token family: the sign-in session the access token belongs to. */
async function tokenResponse(c: Ctx, identity: Identity, refreshToken: string, sid: string): Promise<Response> {
  return json(await tokenBody(c, identity, refreshToken, sid));
}

async function tokenBody(c: Ctx, identity: Identity, refreshToken: string, sid: string) {
  const iat = Math.floor(c.now() / 1000);
  const accessToken = await signJwt(
    { iss: ISSUER, typ: "access", sub: String(identity.githubId), login: identity.login, sid, iat, exp: iat + ACCESS_TTL_S, jti: crypto.randomUUID() },
    await signingKey(c.config),
  );
  return { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: ACCESS_TTL_S };
}

/** Who is calling: from a sign-in session's access token, or from a server key. */
/** The 401 on /v1 and /anthropic for a caller with no auth or a bad dl.new API key (`dl_sk_`, `dlk_`). */
export const API_KEY_MISSING_MESSAGE = "Missing or invalid API key. Create one at dl.new/keys.";
/** The 401 for an Autopilot key that expired or was revoked: dl stopped refreshing it. */
export const AUTOPILOT_KEY_EXPIRED_MESSAGE = "dl's key for this Autopilot session expired or was revoked. Quit Autopilot and run dl again.";

interface Caller extends Identity {
  /**
   * "harness": a harness key from `dl claude` or `dl opencode` (see HARNESS_KEY in account-object.ts).
   * "autopilot": an Autopilot key (`dl_ak_`, accounts.ts) dl minted for the Autopilot it launched.
   */
  via: "access" | "key" | "harness" | "autopilot" | "try";
  /** With an Autopilot key: its id, and the dl key that minted it (when one did). */
  autopilotKeyId?: string;
  autopilotParent?: string;
  /** With a harness key: which coding agent, and the key's id. */
  harness?: Harness;
  harnessKeyId?: string;
  /** With a `dlk_` key: its kind and id ("tool": a key for any tool, see tool-keys.ts). */
  keyKind?: KeyKind;
  keyId?: string;
  /** ENG-883: this request came from a different network than the key's last (key-safety.ts). */
  keyNetworkChanged?: boolean;
  /** The sign-in session, for access tokens issued since sessions were tracked. */
  sid?: string;
  /** ENG-706: an unclaimed try key (`dl_try_`), its id, row and state at authentication. */
  tryKeyId?: string;
  tryKeyRow?: TryKeyRow;
  tryKeyState?: TryKeyState;
}

/**
 * The person behind a valid access token, or a 401. With `keys`, a server key is accepted
 * too, from an account allowed keys (`serverKeysAllowed`); with `ungrantedKeys` as well, from
 * any account (only /request, so a server with an old key can ask for a grant). With `toolKeys`,
 * a tool key too (tool-keys.ts), while the `toolKeys` setting is on. With `harness`,
 * a harness key: any (true), or only one minted for one of the listed agents. With
 * `autopilotKeys`, an Autopilot key (`dl_ak_`): counted as Autopilot. With `tryKeys`, a try
 * key (`dl_try_`, ENG-706): an unclaimed key from before sign-in. An access token from a
 * revoked session is refused like an expired one.
 */
async function authenticate(
  c: Ctx,
  options: { keys?: boolean; ungrantedKeys?: boolean; toolKeys?: boolean; harness?: boolean | readonly Harness[]; autopilotKeys?: boolean; apiKeyHeader?: boolean; tryKeys?: boolean } = {},
): Promise<Caller | Response> {
  // Anthropic clients may send the key as `x-api-key` instead (apiKeyHeader: the Anthropic endpoint).
  const apiKey = options.apiKeyHeader ? c.request.headers.get("x-api-key")?.trim() : undefined;
  const header = c.request.headers.get("authorization") ?? (apiKey ? `Bearer ${apiKey}` : "");
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  // On the model APIs (/v1, /anthropic) a caller with no auth, or with an API key, gets the
  // API-key wording; a dl or Autopilot access token keeps "Sign in again".
  const modelApi = /^\/(?:v1|anthropic)\//.test(c.url.pathname);
  const bearer = match?.[1] ?? "";
  const apiKeyCaller = modelApi && (!match || bearer.startsWith(API_KEY_PREFIX) || bearer.startsWith(AUTOPILOT_KEY_PREFIX) || bearer.startsWith("dlk_") || bearer.startsWith(MANAGEMENT_KEY_PREFIX));
  const invalid = () =>
    apiError(401, "invalid_token", apiKeyCaller ? API_KEY_MISSING_MESSAGE : "Sign in again: the access token is missing, invalid or expired.", {}, { "www-authenticate": 'Bearer error="invalid_token"' });
  if (!match) return invalid();
  // ENG-970: a management key only manages API keys over /mcp; it never authenticates here.
  if (bearer.startsWith(MANAGEMENT_KEY_PREFIX)) return apiError(401, "invalid_key", API_KEY_MISSING_MESSAGE, {}, { "www-authenticate": 'Bearer error="invalid_token"' });
  if (bearer.startsWith(TRY_KEY_PREFIX)) {
    // ENG-706: an unclaimed try key from before sign-in. Only the routes that accept one ask for
    // it (chat, the Anthropic endpoint, Responses, /v1/models, /v1/me, and /v1/harness-keys only
    // to refuse it). The flag off turns every try key off at once; a claimed key is dead (401
    // try_claimed, telling the user to restart dl).
    const invalidTry = () => apiError(401, "invalid_token", API_KEY_MISSING_MESSAGE, {}, { "www-authenticate": 'Bearer error="invalid_token"' });
    const parsed = parseTryKey(bearer);
    if (!options.tryKeys || !parsed) return invalidTry();
    const gate = await runtime(c);
    if (!gate.config.tryKeyOn) return apiError(403, "try_disabled", TRY_DISABLED_MESSAGE, { signIn: true });
    const found = await directory(c).tryKeyStatus(parsed.id, gate.config, gate.config.cachedTokenWeight, c.now());
    if (!found || !sameDigest(found.row.key_hash, await sha256Hex(bearer))) return invalidTry();
    if (found.state === "claimed") return tryClaimedError();
    return { githubId: 0, login: "try", via: "try", tryKeyId: parsed.id, tryKeyRow: found.row, tryKeyState: found.state };
  }
  if (bearer.startsWith("dlh_")) {
    // A harness key works only where `harness` allows it, and only for the agents it lists:
    // Claude Code's on the Anthropic endpoint, OpenCode's on chat completions; never on keys.
    const parsed = parseHarnessKey(bearer);
    if (!options.harness || !parsed) return invalid();
    const only = Array.isArray(options.harness) ? (options.harness as readonly Harness[]) : undefined;
    const owner = await account(c, parsed.githubId).verifyHarnessKey(parsed.id, parsed.secret, c.now());
    // An expired key's agent isn't known any more: where several may call, dl's `x-dl-harness`
    // header (sent by dl pi) picks the words, else the first listed agent's.
    const hinted = c.request.headers.get("x-dl-harness");
    const named = only?.length === 1 ? only[0] : (only?.find((harness) => harness === hinted) ?? only?.[0]);
    if (!owner) return apiError(401, "invalid_harness_key", harnessKeyExpiredMessage(named), {}, { "www-authenticate": 'Bearer error="invalid_token"' });
    if (only && !only.includes(owner.harness)) return invalid();
    return { githubId: owner.githubId, login: owner.login, via: "harness", harness: owner.harness, harnessKeyId: parsed.id, ...(owner.sid ? { sid: owner.sid } : {}) };
  }
  if (bearer.startsWith("dlk_")) {
    const invalidKey = () =>
      apiError(401, "invalid_key", modelApi ? API_KEY_MISSING_MESSAGE : "This server key is invalid or was revoked. Create a new one from a signed-in machine.", {}, { "www-authenticate": 'Bearer error="invalid_token"' });
    const parsed = parseServerKey(bearer);
    if (!options.keys || !parsed) return options.keys ? invalidKey() : invalid();
    const found = await account(c, parsed.githubId).verifyKey(parsed.id, parsed.secret, c.now(), toolLabel(c.request.headers), { netHash: await keyNetworkHash(c) });
    if (!found) return invalidKey();
    const { kind, paid: _paid, networkChanged: _net, ...owner } = found;
    const networkFlag = found.networkChanged ? { keyNetworkChanged: true as const } : {};
    // A tool key (tool-keys.ts) works only where `toolKeys` allows it, while the setting is on,
    // and needs no grant: who may make one is checked when it is made, and every request still
    // meets the blocks and refusals below it.
    if (kind === "tool") {
      if (!options.toolKeys) return apiError(403, "tool_key_not_allowed", TOOL_KEY_NOT_HERE_MESSAGE);
      if (!applyOverrides(c.config, await directory(c).overrides()).toolKeys) return apiError(403, "tool_keys_off", TOOL_KEYS_OFF_MESSAGE);
      return { ...owner, via: "key", keyKind: "tool", keyId: parsed.id, ...networkFlag };
    }
    if (options.ungrantedKeys) return { ...owner, via: "key", keyKind: "server", keyId: parsed.id, ...networkFlag };
    // A key kept from before keys needed a grant stops working until an admin grants them (it
    // isn't deleted). Blocked and suspended accounts are left to the refusals they get today.
    const stored = await directory(c).getPerson(owner.githubId);
    if ((!stored || stored.status === "active") && !(await serverKeysAllowed(c, owner.githubId, stored))) return serverKeysUnavailable();
    return { ...owner, via: "key", keyKind: "server", keyId: parsed.id, ...networkFlag };
  }
  if (bearer.startsWith(AUTOPILOT_KEY_PREFIX)) {
    // An Autopilot key: only where `autopilotKeys` allows it (the model APIs Autopilot uses and
    // /v1/events). Expired, its dl key revoked, or signed out: `invalid_token`, so Autopilot asks
    // dl for the current key (dl re-mints one when a refresh finds it gone) and resends once.
    const parsed = parseAutopilotKey(bearer);
    if (!options.autopilotKeys || !parsed) return invalid();
    const owner = await account(c, parsed.account).verifyAutopilotKey(parsed.id, parsed.secret, c.now());
    if (!owner) return apiError(401, "invalid_token", AUTOPILOT_KEY_EXPIRED_MESSAGE, {}, { "www-authenticate": 'Bearer error="invalid_token"' });
    return {
      githubId: owner.githubId,
      login: owner.login,
      via: "autopilot",
      autopilotKeyId: parsed.id,
      ...(owner.parent ? { autopilotParent: owner.parent } : {}),
      ...(owner.sid ? { sid: owner.sid } : {}),
    };
  }
  if (bearer.startsWith(API_KEY_PREFIX)) {
    // dl.new's API keys (accounts.ts): tool keys tied to the account, not a GitHub id.
    const invalidKey = () => apiError(401, "invalid_key", API_KEY_MISSING_MESSAGE, {}, { "www-authenticate": 'Bearer error="invalid_token"' });
    const parsed = parseApiKey(bearer);
    if (!options.keys || !parsed) return options.keys ? invalidKey() : invalid();
    if (!options.toolKeys) return apiError(403, "tool_key_not_allowed", TOOL_KEY_NOT_HERE_MESSAGE);
    const found = await account(c, parsed.account).verifyKey(parsed.id, parsed.secret, c.now(), toolLabel(c.request.headers), { netHash: await keyNetworkHash(c) });
    if (!found || found.kind !== "tool") return invalidKey();
    const { kind: _kind, paid, networkChanged: _net, ...owner } = found;
    // The tool keys switch is for free accounts; a paying one's keys always work.
    // `ungrantedKeys` (counts and requests that spend nothing) isn't held to it either.
    if (!paid && !options.ungrantedKeys && !applyOverrides(c.config, await directory(c).overrides()).toolKeys) return apiError(403, "tool_keys_off", TOOL_KEYS_OFF_MESSAGE);
    return { ...owner, via: "key", keyKind: "tool", keyId: parsed.id, ...(found.networkChanged ? { keyNetworkChanged: true } : {}) };
  }
  const claims = await verifyJwt(bearer, await jwtVerifyKeys(c.config), Math.floor(c.now() / 1000));
  if (!claims || claims.typ !== "access" || claims.iss !== ISSUER || typeof claims.login !== "string") return invalid();
  const githubId = Number(claims.sub);
  if (!Number.isSafeInteger(githubId) || githubId <= 0) return invalid();
  const sid = typeof claims.sid === "string" ? claims.sid : undefined;
  if (!(await account(c, githubId).sessionAllowed(sid, claims.iat))) return invalid();
  return { githubId, login: claims.login, via: "access", ...(sid ? { sid } : {}) };
}

/** An account's Durable Object (accounts.ts accountObjectName: `gh:<n>` as before, `acct:<n>` for dl.new's). */
export function account(c: Ctx, githubId: number) {
  return c.env.ACCOUNT.getByName(accountObjectName(githubId));
}

// ENG-1180 / ENG-1201: the Directory proxy (overload retry + per-minute call log) lives in
// ./directory-rpc.js so modules outside app.ts import it without loading `cloudflare:workers`.
import {
  CHAT_RESET_RETRY_MAX_WAIT_MS,
  resetRetryDelayMsFor,
  directory,
  directoryFor,
  directoryGate,
  gateRetryPlan,
  isDoOverloadError,
  isDoResetError,
  retryDoOverload,
} from "./directory-rpc.js";
export {
  DIRECTORY_RETRY_MAX_WAIT_MS,
  countedDirectory,
  directory,
  directoryFor,
  directoryGate,
  directoryResetRetryDelayMs,
  directoryRetryDelays,
  gateOverloadRetryDelays,
  gateRetryPlan,
  GATE_OVERLOAD_RETRY_MAX_WAIT_MS,
  isDoOverloadError,
  isDoResetError,
  resetDirectoryCallLogForTests,
  retryDoOverload,
} from "./directory-rpc.js";
export type { RetryDoOverloadOptions } from "./directory-rpc.js";


/**
 * ENG-1173: GET /admin/providers' view from the Directory DO. Two admin calls arriving while
 * one is running share that call instead of queueing a second 13–15s RPC on the single DO. The
 * map is per Worker isolate and only joins calls with the same arguments inside the call's
 * own duration (each caller builds its own plain copy).
 *
 * The DO memoises the view by the minute bucket of `now` and of the clamped `since` (Ash
 * review, 28 Dec: a per-millisecond `now`/`since` never matched, so neither the join nor the
 * memo ever fired). The route passes the real `now` (so rows written later in the same minute
 * are inside the window) and keys the in-flight join on the minute.
 */
const providersAdminInFlight = new Map<string, Promise<ProvidersAdminView>>();
async function providersAdminView(c: Ctx, policy: Policy, hours: number, days: number): Promise<ProvidersAdminView> {
  const now = c.now();
  const minute = Math.floor(now / PROVIDERS_ADMIN_CACHE_MS) * PROVIDERS_ADMIN_CACHE_MS;
  const since = now - hours * 3_600_000;
  const key = `${minute}|${hours}|${days}`;
  const running = providersAdminInFlight.get(key);
  if (running) return running.then((view) => ({ ...view }));
  const call = directory(c).providersAdmin(now, policy, since, days).finally(() => {
    if (providersAdminInFlight.get(key) === call) providersAdminInFlight.delete(key);
  });
  providersAdminInFlight.set(key, call);
  return (await call) as ProvidersAdminView;
}

/**
 * ENG-940: the public speed floors from the Directory's live routing rules. For about a minute
 * after every deploy a request can meet a Directory instance still on the previous version,
 * which has no `publicSpeed` method (the RPC throws "does not implement the method"). Never
 * 500 /v1/speed, /v1/plans or /web/plans over that: compute the same floors from the policy.
 */
export async function publicSpeedFloors(c: Ctx, policy: Policy): Promise<PublicSpeed> {
  try {
    return await directory(c).publicSpeed(c.now(), policy);
  } catch {
    return publicSpeedFromPolicy(policy as Partial<RegistrySettingsConfig>);
  }
}

/** ENG-514: the global stop-loss coordinator of the uncapped-DeepSeek test (stop-loss-object.ts). */
function stopLoss(c: Ctx) {
  return c.env.STOPLOSS?.getByName("deepseek-test");
}

const STOP_LOSS_CALL_TIMEOUT_MS = 750;

/**
 * One bounded call to the stop-loss coordinator: a missing binding, a throw or no answer in
 * 750 ms all give `fallback` (admission's fallback is a refusal, so the account is served capped).
 * Never throws.
 */
async function stopLossCall<T>(c: Ctx, action: (object: StopLossObject) => Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const object = stopLoss(c);
    if (!object) return fallback;
    const timeout = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), STOP_LOSS_CALL_TIMEOUT_MS);
    });
    return await Promise.race([action(object), timeout]);
  } catch (error) {
    console.error("stop-loss unavailable", error instanceof Error ? error.name : "error");
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/** Reserves an uncapped attempt at the global stop-loss before the account reservation is made. */
export function admitUncapped(c: Ctx, input: { account: number; plan: string; estimateUsd: number }): Promise<AdmitResult> {
  // ENG-1240: the stop-loss hold is a money write: mark the request as past its retriable point
  // before the hold is attempted (and again before the account reservation in reserveFor).
  c.onReserve?.();
  return stopLossCall(c, (object) => object.admit({ ...input, now: c.now() }), { ok: false, reason: "unavailable" });
}

export function auth(c: Ctx) {
  return c.env.AUTH.getByName("auth");
}

/** The OpenRouter hosts that failed recently (see rate-limit-object.ts). */
function hosts(c: Ctx) {
  return c.env.RATE_LIMITER.getByName(HOSTS_OBJECT);
}

/** Upstreams that served a model successfully in the last 24h (ENG-385's canary cap). */
export type ProvidersRecentlyOk = ReadonlyArray<{ upstream: string; model: string }>;

/** The config with the admin's runtime overrides applied, the kill switch, and non-admin spend. */
export interface Runtime {
  config: FreeConfig;
  paused: boolean;
  weekUsd: number;
  totalUsd: number;
  /** Luminal credit used since the start, by everyone. */
  creditUsedUsd: number;
  /** Free Luminal credit spend this week, and how many wait: what the queue watches. */
  weekCreditUsd: number;
  /** OpenAI credit used since the start, and free OpenAI spend this week. */
  openaiCreditUsedUsd: number;
  openaiWeekCreditUsd: number;
  waiting: number;
  /** The caller's queue place, referral numbers and bonus, when `c.callerId` was set. */
  person?: PersonState;
  /** Every provider's credit used (providers.ts). */
  providerSpend: ProviderSpend;
  /** The caller's spend on each registry provider this week, when `c.callerId` was set. */
  personProviderWeekUsd?: Partial<Record<string, number>>;
  /** Providers skipped for now after asking for a wait (Open Relay's 429 "retry after Ns"). */
  cooledDown?: string[];
  /** ENG-1031: the active cooldown rows' end times (ms), keyed like `cooledDown`. */
  cooledUntil?: Record<string, number>;
  /** Upstreams that served a model successfully in the last 24h (ENG-385's canary cap). */
  recentlyOk?: ProvidersRecentlyOk;
  /** ENG-781: measures and active first choices when `performanceRouting` is on. */
  performance?: PerformanceRoutingView;
  /** ENG-904: recent speed measures and per-tier states when `tieredSpeedRouting` is on. */
  tiered?: TieredRoutingView;
}

/** ENG-1180: true when a cache entry read at `at` may still be served at `now` (age strictly under `maxMs`, not from the future). */
function cacheFresh(at: number, now: number, maxMs: number): boolean {
  return now >= at && now - at < maxMs;
}

/** ENG-1180: keep a caller's person record in the per-isolate map (least recently read dropped past CALLER_PERSON_CACHE_MAX). */
function rememberCaller(cache: RuntimeCache, callerId: number, gate: Gate, now: number): void {
  const callers = (cache.callers ??= new Map<number, CachedCallerPerson>());
  callers.delete(callerId);
  // structuredClone: a caller may edit nested fields (allocator state, level) after runtime(c).
  callers.set(callerId, {
    ...(gate.person ? { person: structuredClone(gate.person) } : {}),
    ...(gate.personProviderWeekUsd ? { personProviderWeekUsd: { ...gate.personProviderWeekUsd } } : {}),
    at: now,
  });
  while (callers.size > CALLER_PERSON_CACHE_MAX) {
    const oldest = callers.keys().next().value;
    if (oldest === undefined) break;
    callers.delete(oldest);
  }
}

/**
 * ENG-1180: the gate to read for this request. Without a caller the answer is shared through the
 * handler's runtime cache for RUNTIME_CACHE_MS (one Directory call per isolate per 30 s instead of
 * one per request), so a Directory reset or restart does not queue every request behind one cold
 * object. A request that names a caller still asks the Directory for its own person record (and
 * caches it per caller); if that call fails, the request is served the last caller-less gate plus
 * that caller's own cached person and provider spend, and only while both are at most
 * RUNTIME_STALE_MAX_MS / CALLER_PERSON_CACHE_MS old. A caller with nothing cached fails closed
 * (the Directory error is thrown). A shared gate is never served to a caller without its person:
 * blocked, level, queue and per-provider caps all read the person record. An override changed
 * mid-request applies from the next request: admin writes bust the cache.
 */
async function gateFor(c: Ctx): Promise<Gate> {
  const now = c.now();
  const cache = c.runtimeCache;
  const policy = policyOf(c.config);
  // ENG-1180 step 4: the gate read retries the DO overload error longer when this request has no
  // usable cached fallback (a deploy-switch cold start), and with the default ~9 s schedule when
  // a fallback can serve it, so the fallback is reached quickly (see gateRetryPlan).
  const read = async (hasFallback: boolean) => await directoryGate<Gate>(c, [now, policy, c.callerId], hasFallback || c.shortGateRetry === true);
  if (!cache) return read(false);
  if (c.callerId === undefined) {
    const hit = cache.gate;
    if (hit && cacheFresh(hit.at, now, RUNTIME_CACHE_MS)) return hit.gate;
    const hasFallback = cache.stale !== undefined && cacheFresh(cache.stale.at, now, RUNTIME_STALE_MAX_MS);
    const busted = cache.busted;
    // ENG-1180 hotfix (30 Dec): no single-flight promise shared across requests. Workers only
    // lets a promise settle in the request that created it, so a shared in-flight read threw
    // 1101 in every waiting request once the request that started it ended. Each caller-less
    // request on a cache miss does its own read; hits are still served from the 30 s cache.
    const pending = (async () => {
      const gate = await read(hasFallback);
      if (cache.busted === busted) {
        cache.gate = { gate, at: now };
        cache.stale = { gate, at: now };
      }
      return gate;
    })();
    try {
      return await pending;
    } catch (error) {
      if (cache.stale && cacheFresh(cache.stale.at, now, RUNTIME_STALE_MAX_MS)) return cache.stale.gate;
      throw error;
    }
  }
  // The caller's own cached person plus the shared gate: the fallback the catch below would
  // serve, checked before the read so the retry schedule matches what the request can fall back on.
  const caller = cache.callers?.get(c.callerId);
  const shared = cache.gate && cacheFresh(cache.gate.at, now, RUNTIME_STALE_MAX_MS)
    ? cache.gate
    : cache.stale && cacheFresh(cache.stale.at, now, RUNTIME_STALE_MAX_MS)
      ? cache.stale
      : undefined;
  const hasFallback = Boolean(caller?.person && shared && cacheFresh(caller.at, now, CALLER_PERSON_CACHE_MS));
  try {
    const gate = await read(hasFallback);
    rememberCaller(cache, c.callerId, gate, now);
    return gate;
  } catch (error) {
    if (hasFallback && caller?.person && shared) {
      // Serve the shared gate plus this caller's own cached person record (never a shared gate
      // without a person: blocked, level, queue and per-provider caps all read it).
      return {
        ...shared.gate,
        person: structuredClone(caller.person),
        ...(caller.personProviderWeekUsd ? { personProviderWeekUsd: { ...caller.personProviderWeekUsd } } : {}),
      };
    }
    throw error;
  }
}

/**
 * Read once per request: an override changed mid-request applies from the next one. The
 * Directory also runs Monday's queue admission here, on the first request of the week.
 * ENG-1180: served from the isolate's runtime cache when fresh (see `gateFor`). The cached
 * gate is shared, so the returned person record is this request's own copy (callers edit it:
 * level recheck, allocator step); the other gate fields are read-only for callers.
 */
export async function runtime(c: Ctx): Promise<Runtime> {
  if (!c.runtimeState) {
    const now = c.now();
    c.runtimeState = gateFor(c).then((gate: Gate) => {
      const config = applyOverrides(c.config, gate.overrides);
      // ENG-331: a listed account gets per-model weekly caps instead of the shared budget until
      // its moment. The same effective config reaches the meter, fallbacks and warnings.
      const until = c.callerId === undefined ? undefined : config.planStackedUntil[String(c.callerId)];
      const effective = until !== undefined && now < until ? { ...config, planBudgetOn: false } : config;
      return {
        config: effective,
        paused: c.config.paused || gate.paused,
        weekUsd: gate.weekUsd,
        totalUsd: gate.totalUsd,
        creditUsedUsd: gate.creditUsedUsd,
        weekCreditUsd: gate.weekCreditUsd,
        openaiCreditUsedUsd: gate.openaiCreditUsedUsd,
        openaiWeekCreditUsd: gate.openaiWeekCreditUsd,
        waiting: gate.waiting,
        ...(gate.person ? { person: structuredClone(gate.person) } : {}),
        providerSpend: gate.providerSpend,
        ...(gate.personProviderWeekUsd ? { personProviderWeekUsd: gate.personProviderWeekUsd } : {}),
        ...(gate.cooledDown ? { cooledDown: gate.cooledDown } : {}),
        ...(gate.cooledUntil ? { cooledUntil: gate.cooledUntil } : {}),
        ...(gate.recentlyOk ? { recentlyOk: gate.recentlyOk } : {}),
        ...(gate.performance ? { performance: gate.performance } : {}),
        ...(gate.tiered ? { tiered: gate.tiered } : {}),
      };
    });
  }
  return c.runtimeState;
}

/** Sends alerts by email and/or webhook; never fails the request. */
export async function alert(c: Ctx, alerts: readonly Alert[]): Promise<void> {
  await deliver(c, alerts);
}

/**
 * ENG-883: posts each key-safety alert to #product-eng (PRODUCT_ENG_WEBHOOK_URL, else
 * SLACK_ALERT_WEBHOOK_URL which posts to the same channel) with Ash's mention: one post per
 * alert (the settle emits at most one a key a UTC day), in the background when the request has
 * one, never delaying the response and never failing it. Key-safety alerts are not sent through
 * deliver() (no owner alert email). Alerts without the key-safety subject (Directory moderation
 * etc.) are left alone.
 */
export function queueKeySafetySlack(c: Ctx, alerts: readonly Alert[]): void {
  const url = c.env.PRODUCT_ENG_WEBHOOK_URL ?? c.env.SLACK_ALERT_WEBHOOK_URL;
  if (!url) return;
  const posts = alerts.filter((alert) => alert.subject.startsWith(KEY_SAFETY_SUBJECT));
  if (posts.length === 0) return;
  for (const item of posts) {
    const task = postSlackText(url, PRODUCT_ENG_OWNER_MENTION + " " + item.subject + "\n" + item.text, c.fetch, 5000, "key safety alerts").catch((error) => {
      console.error("key safety alerts failed", error instanceof Error ? error.name : "error");
    });
    if (c.background) c.background(task);
    else void task;
  }
}

/**
 * ENG-980: the Free plan weekly pool alerts (80% / full) also go to the service channel
 * (#product-eng: PRODUCT_ENG_WEBHOOK_URL, else SLACK_ALERT_WEBHOOK_URL which posts to the same
 * channel) with Ash's mention, besides the owner alert email deliver() sends. At most one post
 * per threshold per week: the Directory claims the same `free-pool:` alerts_sent keys, so a
 * retry or a repeat request never double-posts. Non-blocking when the request has a background
 * context; a failed post never fails the request.
 */
export function queueFreePoolSlack(c: Pick<Ctx, "env" | "fetch"> & { background?: (task: Promise<unknown>) => void }, alerts: readonly Alert[]): void {
  const url = c.env.PRODUCT_ENG_WEBHOOK_URL ?? c.env.SLACK_ALERT_WEBHOOK_URL;
  if (!url) return;
  const posts = alerts.filter(isFreePlanPoolAlert);
  if (posts.length === 0) return;
  for (const item of posts) {
    const task = postSlackText(url, PRODUCT_ENG_OWNER_MENTION + " " + item.subject + "\n" + item.text, c.fetch, 5000, "free pool alerts").catch((error) => {
      console.error("free pool alerts failed", error instanceof Error ? error.name : "error");
    });
    if (c.background) c.background(task);
    else void task;
  }
}

/** What the provider checks read from the request's runtime view. */
type ProviderGate = { creditUsedUsd: number; openaiCreditUsedUsd: number; providerSpend?: ProviderSpend; cooledDown?: readonly string[]; cooledUntil?: Readonly<Record<string, number>>; recentlyOk?: ProvidersRecentlyOk; performance?: PerformanceRoutingView; tiered?: TieredRoutingView };

/**
 * Open Relay asked for a wait (a 429 "retry after Ns"): requests skip it for that long (at most
 * MAX_OPENRELAY_COOLDOWN_S) while another upstream can serve (servingModel). Never fails the request.
 */
async function coolDownOpenRelay(c: Ctx, seconds: number): Promise<void> {
  try {
    await directory(c).coolDownProvider("openrelay", c.now() + Math.min(seconds, MAX_OPENRELAY_COOLDOWN_S) * 1000);
  } catch {
    // The wait is a courtesy: without it the next request tries Open Relay and falls back again.
  }
}

/** How long an upstream is skipped after a 429 that didn't name a wait, and the longest wait a Retry-After may set. */
const DEFAULT_UPSTREAM_COOLDOWN_S = 60;
const MAX_UPSTREAM_COOLDOWN_S = 300;

/**
 * How long an upstream is skipped for one model after it sent nothing before its first-byte
 * timeout (ENG-662). Shorter than a 429's 60 s default: a cold, very long prompt at a slow
 * upstream looks the same as a stall, and ENG-518 showed Open Relay serves a 475,049-token
 * prompt with 200 (72 s cold), so a timeout is weaker evidence than a 429.
 */
const TIMEOUT_UPSTREAM_COOLDOWN_S = 30;

/** ENG-1038: on Inferact 429/timeout, retry Inferact once after ~1 s before any other provider (its prefill cache may still be warm). */
const WARM_RETRY_DELAY_MS = 1000;

/** ENG-1031: how many first-byte timeouts on one (provider, model) within the window cool it down. */
export const TIMEOUT_COOLDOWN_STREAK = 2;
/** ENG-1031: the window in which first-byte timeouts count toward the same streak. */
export const TIMEOUT_STREAK_WINDOW_MS = 120_000;
/** ENG-1031: a paid non-streaming or at-least-this-large prompt is not sent to a cold below-floor backup. */
export const EMERGENCY_COLD_MAX_PROMPT_TOKENS = 50_000;

/**
 * The floor for how long one request may keep starting new upstream hops after a failure
 * (ENG-518). Its upstreams' first-byte timeouts are 30 s each, so without a budget one lost
 * request walks three of them (72 s in the 10 Dec logs: Open Relay 30, DeepInfra 30, Luminal 12)
 * while the tab waits. A hop that cannot start before the budget, or a prompt an upstream's
 * window cannot take, ends the chain early instead of adding to it.
 *
 * ENG-894: the budget scales with the configured first-byte timeouts of the primary and the next
 * hop, so a request whose primary times out at a long timeout can still fail over in-request.
 * This constant is the floor when those timeouts are short.
 */
export const FAILOVER_BUDGET_MS = 45_000;

/**
 * The first-byte timeout in milliseconds a request to `provider` actually uses. ENG-817: the
 * providers that split their timeouts use the non-stream one for a non-stream request (`stream`
 * false), so the failover budget is not clipped to the shorter streaming timeout.
 */
export interface FirstByteTimeoutContext {
  tier?: SpeedTier;
  cachedShare?: number | null;
  /** The provider that served the conversation last: `cachedShare` only describes its prompt cache. */
  home?: string;
}

/** ENG-1101: the standard providers whose streaming wait grows with the prompt on the free and internal tiers. */
const PROMPT_SIZED_FIRST_BYTE_PROVIDERS: ReadonlySet<Upstream> = new Set<Upstream>(["openrelay", "deepinfra", "relace", "inferact"]);

export function firstByteTimeoutMsFor(provider: Upstream, model: FreeModel, config: FreeConfig, promptEstimate: number, stream = true, context?: FirstByteTimeoutContext): number {
  let seconds = 0;
  if (provider === "openai") seconds = config.openaiFirstByteTimeoutSeconds;
  else if (provider === "luminal") seconds = luminalFirstByteTimeoutForPrompt(config.luminalFirstByteTimeoutSeconds, promptEstimate);
  else if (provider === "openrelay") seconds = stream ? config.openrelayFirstByteTimeoutSeconds : config.openrelayNonStreamTimeoutSeconds;
  else if (provider === "deepinfra") seconds = stream ? config.deepinfraFirstByteTimeoutSeconds : config.deepinfraNonStreamTimeoutSeconds;
  else if (provider === "relace") seconds = stream ? config.relaceFirstByteTimeoutSeconds : config.relaceNonStreamTimeoutSeconds;
  else if (provider === "inferact") seconds = stream ? config.inferactFirstByteTimeoutSeconds : config.inferactNonStreamTimeoutSeconds;
  else if (provider === "autoloops") seconds = config.autoloopsFirstByteTimeoutSeconds;
  else if (provider === "fireworks") seconds = config.fireworksFirstByteTimeoutSeconds;
  else if (provider === "openrouter") seconds = registryOpenRouterModel(model, config) ? (stream ? config.deepinfraFirstByteTimeoutSeconds : config.deepinfraNonStreamTimeoutSeconds) : 0;
  // The cached share is the home provider's: a conversation served by another provider is cold here.
  const cachedShare = context?.home !== undefined && context.home !== provider ? null : context?.cachedShare;
  // ENG-1038: paid-tier streaming first-byte timeouts grow with the uncached prompt on the paid
  // first-choice providers, capped at 40 s.
  if (context?.tier === "paid" && stream && tieredSpeedRules(config).priority.paid.includes(provider)) {
    // ENG-1164: never undercut the provider's own streaming floor (e.g. Relace's 12 s).
    const floor = Math.max(PAID_FIRST_BYTE_BASE_SECONDS, seconds);
    seconds = paidFirstByteTimeoutForPrompt(promptEstimate, cachedShare, floor);
  } else if (context?.tier !== "paid" && stream && PROMPT_SIZED_FIRST_BYTE_PROVIDERS.has(provider)) {
    // ENG-1101: on the free and internal tiers the standard providers' streaming first-byte wait
    // (and so the first-content wait under alwaysStreamUpstream) grows with the prompt, capped at
    // 40 s: a cold 500k-token prompt prefills in 10-45 s, and the fixed 12 s limit cut it.
    seconds = standardFirstByteTimeoutForPrompt(seconds, promptEstimate, cachedShare);
  }
  return Math.round(seconds * 1000);
}

/** The failover budget for a request: the floor, or the primary plus the next hop's first-byte timeouts. */
export function failoverBudgetMs(primaryTimeoutMs: number, backupTimeoutMs: number): number {
  return Math.max(FAILOVER_BUDGET_MS, primaryTimeoutMs + backupTimeoutMs);
}

/** The failover budget for one request, scaled to its primary and next-hop first-byte timeouts. */
function requestFailoverBudgetMs(model: FreeModel, provider: Upstream, backups: readonly Upstream[] | undefined, config: FreeConfig, promptEstimate: number, stream = true, context?: FirstByteTimeoutContext, fallbackProvider?: Upstream): number {
  const primaryTimeoutMs = firstByteTimeoutMsFor(provider, model, config, promptEstimate, stream, context);
  const nextProvider = backups?.[0];
  // ENG-1164: a fallback model can be served by its live route (DeepSeek's first-choice
  // upstreams) when its own provider is not ready; the caller passes that provider's timeout.
  const fallback = nextProvider === undefined ? (fallbackProvider ?? fallbackOf(model.id)?.provider) : undefined;
  const backupTimeoutMs = nextProvider !== undefined
    ? firstByteTimeoutMsFor(nextProvider, model, config, promptEstimate, stream, context)
    : fallback !== undefined
      ? firstByteTimeoutMsFor(fallback, model, config, promptEstimate, stream, context)
      : 0;
  return failoverBudgetMs(primaryTimeoutMs, backupTimeoutMs);
}

/** Seconds to skip an upstream after a 429: its Retry-After in seconds when it gives a usable one, else 60; never above 300. */
export function upstreamCooldownSeconds(retryAfterHeader: string | null): number {
  const seconds = Number(retryAfterHeader);
  const wanted = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_UPSTREAM_COOLDOWN_S;
  return Math.min(Math.max(1, Math.ceil(wanted)), MAX_UPSTREAM_COOLDOWN_S);
}

/** A provider answered 429 for one model: requests skip (provider, model) for `seconds` while another upstream can serve it. Never fails the request. */
async function coolDownUpstream(c: Ctx, provider: Upstream, modelId: string, seconds: number): Promise<void> {
  try {
    await directory(c).coolDownProvider(provider, c.now() + Math.ceil(seconds) * 1000, modelId);
  } catch {
    // The wait is a courtesy: without it the next request tries the rate-limited upstream and falls back again.
  }
}

/**
 * ENG-1031: one first-byte timeout counts toward a streak per (provider, model); only
 * TIMEOUT_COOLDOWN_STREAK timeouts within TIMEOUT_STREAK_WINDOW_MS cool it down for
 * TIMEOUT_UPSTREAM_COOLDOWN_S (a 429 still cools immediately). A failed write never fails the request.
 * ENG-1037: only streaming timeouts whose hop timeout was not clipped by the failover budget count.
 */
async function noteUpstreamTimeout(c: Ctx, provider: Upstream, modelId: string): Promise<void> {
  try {
    await directory(c).coolDownProvider(provider, c.now() + TIMEOUT_UPSTREAM_COOLDOWN_S * 1000, modelId, { count: TIMEOUT_COOLDOWN_STREAK, windowMs: TIMEOUT_STREAK_WINDOW_MS, now: c.now() });
  } catch {
    // The wait is a courtesy: without it the next request tries the stalled upstream and falls back again.
  }
}

/** Whether a provider has a key and credit left (a registry provider: also on, inside its weekly budget). */
function providerReady(provider: Upstream, config: FreeConfig, gate: ProviderGate): boolean {
  if (provider === "openai") return config.openaiApiKey !== undefined && gate.openaiCreditUsedUsd < config.openaiCreditUsd;
  if (provider === "luminal") return config.luminalApiKey !== undefined && gate.creditUsedUsd < config.luminalCreditUsd;
  if (isRegistryProvider(provider)) {
    const settings = providerSettings(config, provider);
    const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
    return (
      providerKey(config, provider) !== undefined &&
      settings.status === "on" &&
      (spend.usedUsd[provider] ?? 0) < settings.creditUsd &&
      (settings.weeklyCreditUsd === undefined || (spend.weekUsd[provider] ?? 0) < settings.weeklyCreditUsd)
    );
  }
  return config.openRouterApiKey !== undefined;
}

/**
 * Whether Luminal can serve a team seat (ENG-189): its key and lifetime credit (providerReady),
 * and its weekly budget when one is set. The weekly budget is part of what makes Luminal cheap
 * enough for the team price, so a seat must not keep riding it once it is spent: the same rule
 * upstreamBlock applies to a registry upstream's weekly credit.
 */
function luminalReadyForTeam(config: FreeConfig, gate: ProviderGate): boolean {
  if (!providerReady("luminal", config, gate)) return false;
  const weekly = config.luminalWeeklyCreditUsd;
  return weekly === undefined || (gate.providerSpend?.weekUsd.luminal ?? 0) < weekly;
}

/** ENG-898: one candidate upstream of a model with no route, and why it can't serve now. */
interface NoRouteBlock {
  provider: Upstream;
  /** "first": a first-choice upstream (its caps and pauses are the main route's, not a backup's). */
  role: "own" | "first" | "backup";
  block: ProviderBlock | undefined;
}

/**
 * ENG-898: every upstream that could serve `model` (and its fallback model's, when it has one),
 * with why each can't serve now: providers.ts `upstreamBlock` for a registry upstream; for the
 * model's own legacy provider (Luminal, OpenAI) its key, credit and weekly budget. A gated
 * first-choice pilot (Fireworks' allowlist) counts only for a caller it allows. `undefined` as a
 * block means that upstream has room.
 */
function noRouteBlocks(
  model: FreeModel,
  config: FreeConfig,
  gate: ProviderGate,
  caller: { personId?: number; fast: boolean },
): NoRouteBlock[] {
  const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
  const blockOf = (provider: Upstream): ProviderBlock | undefined => {
    if (provider === "openai") {
      if (config.openaiApiKey === undefined) return "no_key";
      if (gate.openaiCreditUsedUsd >= config.openaiCreditUsd) return "out_of_credit";
      if (config.openaiWeeklyCreditUsd !== undefined && (spend.weekUsd.openai ?? 0) >= config.openaiWeeklyCreditUsd) return "weekly_budget";
      return undefined;
    }
    if (provider === "luminal") {
      if (config.luminalApiKey === undefined) return "no_key";
      if (gate.creditUsedUsd >= config.luminalCreditUsd) return "out_of_credit";
      if (config.luminalWeeklyCreditUsd !== undefined && (spend.weekUsd.luminal ?? 0) >= config.luminalWeeklyCreditUsd) return "weekly_budget";
      return undefined;
    }
    return isProviderId(provider) ? upstreamBlock(config, model, provider, spend) : "no_key";
  };
  let own: NoRouteBlock[];
  if (model.ultraFastOnly === true) {
    own = [{ provider: "fireworks", role: "own", block: ultrafastBlock(config, model, spend) }];
  } else if (isRegistryProvider(model.provider)) {
    own = upstreamsOf(model)
      .filter((upstream): upstream is typeof upstream & { provider: RegistryProviderId } => isRegistryProvider(upstream.provider))
      .map((upstream) => ({ provider: upstream.provider, role: "own", block: upstreamBlock(config, model, upstream.provider, spend) }));
  } else {
    const firsts = (model.firstChoice ?? [])
      .map((upstream) => upstream.provider)
      .filter((provider): provider is ProviderId => isProviderId(provider) && providerAllows(config, provider, caller.personId, caller.fast));
    own = [
      { provider: model.provider, role: "own", block: blockOf(model.provider) },
      ...firsts.map((provider) => ({ provider, role: "first" as const, block: blockOf(provider) })),
      ...(model.backups ?? [])
        .map((upstream) => upstream.provider)
        .filter(isProviderId)
        .map((provider) => ({ provider, role: "backup" as const, block: blockOf(provider) })),
    ];
  }
  const fallback = model.fallback !== undefined ? modelById(model.fallback) : undefined;
  // A legacy model's fallback (GPT-6 -> DeepSeek) is served by the fallback's own provider only
  // (usualServing's providerReady), never by its first-choice upstreams.
  return fallback !== undefined && fallback.id !== model.id ? [...own, { provider: fallback.provider, role: "own", block: blockOf(fallback.provider) }] : own;
}

/**
 * Why a registry provider's model can't serve this caller now (providers.ts registryBlock), or
 * undefined. Admins skip the opt-in cap; nothing else.
 */
function blockFor(model: FreeModel, config: FreeConfig, gate: Pick<Runtime, "providerSpend" | "personProviderWeekUsd">, isAdmin: boolean, plan?: Plan, personId?: number): ProviderBlock | undefined {
  return routeFor(model, config, gate, isAdmin, plan, personId).block;
}

/**
 * A registry model's upstreams that can serve this caller now, in order, and the block when none
 * can or the caller can't use it (providers.ts registryRoute). The person's spend is the one their
 * cap counts (personSpendKey: the model's own across upstreams, or the provider's).
 */
function routeFor(model: FreeModel, config: FreeConfig, gate: Pick<Runtime, "providerSpend" | "personProviderWeekUsd">, isAdmin: boolean, plan?: Plan, personId?: number): RegistryRoute {
  if (!isRegistryProvider(model.provider)) return { upstreams: [] };
  return registryRoute(config, model, gate.providerSpend, isAdmin ? undefined : (gate.personProviderWeekUsd?.[personSpendKey(model)] ?? 0), isAdmin ? undefined : plan, personId);
}

/**
 * The caller's plan when it matters for a registry provider (one of `models` is Pro-only and the
 * caller isn't an admin), else undefined: one Account read, only then.
 */
async function planForProviders(c: Ctx, config: FreeConfig, githubId: number, models: readonly FreeModel[]): Promise<Plan | undefined> {
  if (c.config.adminGithubIds.has(githubId) || !models.some((model) => proOnly(config, model))) return undefined;
  return account(c, githubId).plan(c.now());
}

/**
 * A capped model's weekly ration for one person, as /v1/me and /v1/models show it, or null (no
 * per-person cap: not Pro-only, opt-in or a provider that caps everyone). `resetsAt` is the week's end.
 */
function rationView(config: FreeConfig, model: FreeModel, weekUsd: Partial<Record<string, number>> | undefined, now: number) {
  if (!capped(config, model)) return null;
  const ration = rationOf(config, model, weekUsd?.[personSpendKey(model)] ?? 0);
  return ration ? { ...ration, resetsAt: new Date(weekEnd(now)).toISOString() } : null;
}

/** Whether a person's weekly use of a model is capped (providers.ts personCapUsd): Pro's ration, opt-in, or the model's own cap (GLM 5.3 Flash). */
function capped(config: FreeConfig, model: FreeModel): boolean {
  return isRegistryProvider(model.provider) && personCapUsd(config, model) !== undefined;
}

/** A provider's prepaid credit balance, for the pause alert. */
function providerCredit(provider: Upstream, config: FreeConfig): number {
  return provider === "openai" ? config.openaiCreditUsd : config.luminalCreditUsd;
}

type RoutedServing = { model: FreeModel; provider: Upstream; fallback: boolean; backups?: Upstream[]; cooledFrom?: Upstream; emergency?: readonly Upstream[] };

/**
 * The model and provider that serve: the requested model on its own provider when that has a
 * key and credit, else its fallback (any OpenAI model → DeepSeek on Luminal). DeepSeek can also
 * be served by OpenRouter, the old upstream, when Luminal has no key. Undefined when nothing can.
 * A registry model is served by the first of its upstreams that can (GLM 5.3 Flash: DeepInfra,
 * then Open Relay), `model` being it as that upstream serves it (models.ts onUpstream); `backups` are
 * the others that can, in order, for a failure before anything reaches the client. A model with
 * `firstChoice` upstreams is served by the first that can (DeepSeek: Open Relay, when on) for the
 * people in its `firstChoicePercent` split (`personId`, the caller's stable id), with its usual
 * provider as the backup; everyone else gets the usual provider first and those upstreams as backups.
 * `fast` (ENG-274): the account is on a Fast plan, so the gated Ultra-fast upstream serves it
 * first; a standard plan never sets it, and the upstream is never reachable client-side.
 * `team` (ENG-189): the account holds a team seat, so DeepSeek is served by Luminal then
 * Autoloops whatever the global split or the owner's `primaryUpstream` pin says.
 */
function routeRequest(
  requested: FreeModel,
  gate: ProviderGate,
  config: FreeConfig,
  personId?: number,
  fast = false,
  team = false,
  promptTokens?: number,
  tier?: SpeedTier,
  affinity?: string | null,
  client?: string,
): RoutedServing | undefined {
  // ENG-385: the canary cap reads the upstreams that served this model successfully in 24h.
  const recentlyOk = gate.recentlyOk?.filter((row) => row.model === requested.id).map((row) => row.upstream as ProviderId);
  return withoutCooledDown(requested, routeServing(requested, gate, config, personId, fast, recentlyOk, team, promptTokens, tier, affinity, client), gate.cooledDown ?? []);
}

/**
 * ENG-1031: a paid request that routeServing would send to a below-floor/unmeasured emergency
 * backup only because its primary is in cooldown, and that is non-streaming or a large prompt
 * (>= EMERGENCY_COLD_MAX_PROMPT_TOKENS), is not sent to the cold backup: the caller gets a fast
 * retryable 503 instead of a 60-80s cold call. Small streaming prompts may still use it. Only
 * with tieredSpeedRouting on; free, internal, Fast and team routing are unchanged.
 */
function coldEmergencyBlocked(routed: RoutedServing | undefined, config: FreeConfig, tier: SpeedTier | undefined, promptTokens: number | undefined, stream: boolean): boolean {
  if (!routed || config.tieredSpeedRouting !== true || tier !== "paid" || routed.cooledFrom === undefined) return false;
  if (!routed.emergency?.includes(routed.provider)) return false;
  return stream === false || (promptTokens ?? 0) >= EMERGENCY_COLD_MAX_PROMPT_TOKENS;
}

/** The request's route (routeRequest). */
function servingModel(
  requested: FreeModel,
  gate: ProviderGate,
  config: FreeConfig,
  personId?: number,
  fast = false,
  team = false,
  promptTokens?: number,
  tier?: SpeedTier,
  affinity?: string | null,
  client?: string,
): RoutedServing | undefined {
  return routeRequest(requested, gate, config, personId, fast, team, promptTokens, tier, affinity, client);
}

/**
 * `serving` without the upstreams cooling down (Open Relay after a 429 that named its wait):
 * an upstream cooling down for the requested model is skipped and gives way to the next
 * upstream, and is left out of the backups. With no other upstream to serve, it serves anyway.
 */
export function withoutCooledDown<S extends { model: FreeModel; provider: Upstream; fallback: boolean; backups?: Upstream[] }>(requested: FreeModel, serving: S | undefined, cooled: readonly string[]): (S & { cooledFrom?: Upstream }) | undefined {
  if (!serving || cooled.length === 0) return serving;
  const backups = (serving.backups ?? []).filter((provider) => !isCooledDown(cooled, provider, requested.id));
  if (!isCooledDown(cooled, serving.provider, requested.id)) return serving.backups ? { ...serving, backups } : serving;
  const [next, ...rest] = backups;
  if (!next) return serving;
  // ENG-815: a backup serving only because the planned provider is in cooldown; `cooledFrom`
  // lets the conversation affinity keep home instead of re-homing to this backup.
  return { ...serving, model: onUpstream(requested, next), provider: next, backups: rest, cooledFrom: serving.provider };
}

/** Whether `provider` is cooling down for `modelId`: a provider-wide wait ("deepinfra"), or one for that model ("deepinfra:tencent/hy4-flash"). */
export function isCooledDown(cooled: readonly string[], provider: string, modelId: string): boolean {
  return cooled.includes(provider) || cooled.includes(`${provider}:${modelId}`);
}

/** Append the cash-backed registry route only for Standard, after all existing ready upstreams. */
export function routeServing(
  ...args: Parameters<typeof routeServingCore>
): ReturnType<typeof routeServingCore> {
  const [requested, gate, config, personId, fast = false] = args;
  const serving = routeServingCore(...args);
  // ENG-1223: OpenRouter is an allowlistedOnly pilot: only a caller on `providerAllowlist.openrouter`
  // gets it as the cash-backed tail; everyone else routes as if it had no credit.
  if (requested.id !== DEEPSEEK_MODEL || fast || config.primaryUpstream === "openrouter" ||
      !providerAllows(config, "openrouter", personId, fast) ||
      upstreamBlock(config, requested, "openrouter", gate.providerSpend ?? { usedUsd: {}, weekUsd: {} }) !== undefined) return serving;
  if (serving?.provider === "openrouter") return serving;
  if (!serving) return { model: onUpstream(requested, "openrouter"), provider: "openrouter", fallback: false };
  return { ...serving, backups: [...(serving.backups ?? []).filter((provider) => provider !== "openrouter"), "openrouter"], emergency: [...(serving.emergency ?? []), "openrouter"] };
}

/** ENG-1164: the client name recorded for GitHub Copilot requests. */
export const RELACE_COPILOT_CLIENT = "tool:copilot";
/** ENG-1164: above this estimated prompt size, Copilot skips Relace as the first choice (Relace stays a backup). */
export const RELACE_COPILOT_MAX_PROMPT_TOKENS = 31_000;

/**
 * ENG-1164: Relace returns HTTP 400 to large GitHub Copilot prompts (estimated above
 * RELACE_COPILOT_MAX_PROMPT_TOKENS), so Copilot skips Relace as the first choice and starts on the
 * next non-Relace provider; Relace stays in the backups (and emergency list) as the failover.
 * Only the first choice moves: the provider order is otherwise unchanged, and with no other
 * provider Relace stays first. Every other client, and prompts at or below the cutoff, are
 * returned unchanged.
 */
export function avoidRelaceFirstForCopilot<T extends { provider: string; backups?: string[]; emergency?: string[] }>(
  serving: T,
  client: string | undefined,
  promptTokens: number | undefined,
): T {
  if (client !== RELACE_COPILOT_CLIENT) return serving;
  if (promptTokens === undefined || promptTokens <= RELACE_COPILOT_MAX_PROMPT_TOKENS) return serving;
  const backups = serving.backups ?? [];
  if (serving.provider === "relace") {
    const next = backups.find((provider) => provider !== "relace");
    if (next === undefined) return serving;
    const rest = backups.filter((provider) => provider !== next);
    const emergency = serving.emergency === undefined ? undefined : serving.emergency.filter((provider) => provider !== next);
    return {
      ...serving,
      provider: next,
      backups: rest.includes("relace") ? rest : ["relace", ...rest],
      ...(emergency !== undefined ? { emergency } : {}),
    };
  }
  return serving;
}

/** servingModel before cooling-down upstreams are skipped or the last resort is appended. */
function routeServingCore(
  requested: FreeModel,
  gate: ProviderGate,
  config: FreeConfig,
  personId?: number,
  fast = false,
  recentlyOk?: readonly ProviderId[],
  team = false,
  promptTokens?: number,
  tier?: SpeedTier,
  affinity?: string | null,
  client?: string,
): { model: FreeModel; provider: Upstream; fallback: boolean; backups?: Upstream[]; emergency?: Upstream[] } | undefined {
  // ENG-189: a team seat's DeepSeek is costed on Luminal and Autoloops, so its traffic must not
  // ride the global split (or the owner's `primaryUpstream` pin) to Open Relay or DeepInfra.
  // Luminal first, then Autoloops; the other first-choice upstreams stay real backups, never the
  // first choice. Only the DeepSeek model (its own provider is Luminal): Kimi, GLM and Hy4 share
  // the family but have their own providers. When neither can serve, today's routing stands.
  if (team && !fast && requested.family === "deepseek" && requested.provider === "luminal") {
    const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
    const ready = firstChoiceUpstreams(config, requested, spend, personId, false);
    const luminal: Upstream | undefined = luminalReadyForTeam(config, gate) ? "luminal" : undefined;
    const autoloops: Upstream | undefined = ready.includes("autoloops") ? "autoloops" : undefined;
    const primary = luminal ?? autoloops;
    if (primary) {
      const other = primary === "luminal" ? autoloops : luminal;
      const backups: Upstream[] = [...(other ? [other] : []), ...ready.filter((provider) => provider !== primary && provider !== other)];
      return { model: onUpstream(requested, primary), provider: primary, fallback: false, backups };
    }
  }
  if (!isRegistryProvider(requested.provider) && requested.firstChoice) {
    // ENG-751: the Ultra Fast entry is served only on the gated Fireworks ultra-fast route: no
    // other first-choice upstream, no own provider (Luminal) and no backups. When Fireworks
    // can't serve it, nothing can (503), never a silent switch to the Standard route.
    if (requested.ultraFastOnly === true) {
      const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
      if (!providerAllows(config, "fireworks", personId, fast) || ultrafastBlock(config, requested, spend) !== undefined) return undefined;
      return { model: onUpstream(requested, "fireworks"), provider: "fireworks", fallback: false };
    }
    // The first-choice upstreams that can serve now (on, listed, inside their credit and weekly
    // budgets), split into the ones this person is sent to first and the rest. A Fast plan
    // (`fast`) reaches the gated Ultra-fast upstream; a standard plan never does.
    const ready = firstChoiceUpstreams(config, requested, gate.providerSpend ?? { usedUsd: {}, weekUsd: {} }, personId, fast);
    const usual = usualServing(requested, gate, config, personId);
    // ENG-904: with `tieredSpeedRouting` on, Standard DeepSeek's first choice is picked per caller
    // tier from each ready first-choice upstream's recent measured speed against the tier's floor,
    // with hysteresis held by the Directory object. Below-floor or unmeasured upstreams stay as
    // emergency backups; the model's own provider and OpenRouter remain the existing backups. A
    // Fast plan or an allowlisted pilot (Fireworks) keeps today's gated routing.
    const tieredOn = config.tieredSpeedRouting === true && !fast && !ready.some((provider) => providerSpec(provider).allowlistedOnly === true);
    if (tieredOn) {
      const view = gate.tiered;
      const same = usual && !usual.fallback ? usual : undefined;
      const tierKey = tier ?? "free";
      const plan = tierOrder({
        modelId: requested.id,
        ownProvider: requested.provider,
        tier: tierKey,
        rules: tieredSpeedRules(config),
        ready,
        measures: view?.measures ?? {},
        states: view?.states ?? {},
        // ENG-815 cache-aware routing: keep the conversation's provider first while it qualifies,
        // and hold the stored first choice unless a challenger beats it by the switch margin.
        affinity: affinity ?? null,
        incumbent: view?.orders?.[`${requested.id}|${tierKey}`]?.firstChoice ?? null,
      });
      if (plan.first !== undefined) {
        const first = plan.first as ProviderId;
        const backups: Upstream[] = plan.backups.filter((provider) => provider !== first);
        if (same && same.provider !== first && !backups.includes(same.provider)) backups.push(same.provider);
        const qualifying = new Set<string>(plan.qualifying);
        const emergency = backups.filter((provider) => !qualifying.has(provider));
        // ENG-1164: large GitHub Copilot prompts skip Relace as the first choice (Relace stays a backup).
        const serving = avoidRelaceFirstForCopilot({ model: onUpstream(requested, first), provider: first, fallback: false, backups, emergency }, client, promptTokens);
        return serving.provider === first ? serving : { ...serving, model: onUpstream(requested, serving.provider) };
      }
      if (same) return ready.length > 0 ? { ...same, backups: [...(same.backups ?? []), ...ready] } : same;
      const [nextFirst, ...afterFirst] = ready;
      if (nextFirst) return { model: onUpstream(requested, nextFirst), provider: nextFirst, fallback: false, backups: afterFirst };
      return usual;
    }
    // ENG-781: with `performanceRouting` on, the best measured ready first-choice upstream is
    // first for every eligible caller (reliability then speed; the active choice held with
    // hysteresis by the Directory object), replacing the firstChoicePercent splits and the ENG-709
    // short-prompt share. A Fast plan or an allowlisted pilot (Fireworks) keeps today's gated
    // routing; with no eligible measure no first-choice upstream is first, only a backup.
    const performanceOn = config.performanceRouting === true && !fast && !ready.some((provider) => providerSpec(provider).allowlistedOnly === true);
    if (performanceOn) {
      const view = gate.performance;
      const same = usual && !usual.fallback ? usual : undefined;
      // ENG-785: the model's own provider (Luminal for Standard DeepSeek) is a 1214 provider too,
      // ranked alongside the ready first-choice upstreams when it can serve the same model.
      const own = same !== undefined && same.provider === requested.provider && isProviderId(requested.provider) ? requested.provider : undefined;
      const candidates: ProviderId[] = [...ready, ...(own !== undefined && !(ready as readonly string[]).includes(own) ? [own] : [])];
      const { eligible, unmeasured } = rankPerformance(candidates, view?.measures ?? {}, requested);
      if (eligible.length > 0) {
        const held = view?.active?.[requested.id];
        const first = held !== undefined && (eligible as readonly string[]).includes(held) ? (held as ProviderId) : eligible[0]!;
        const backups: Upstream[] = [...eligible.filter((provider) => provider !== first), ...unmeasured.filter((provider) => provider !== first)];
        return { model: onUpstream(requested, first), provider: first, fallback: false, backups };
      }
      if (same) return ready.length > 0 ? { ...same, backups: [...(same.backups ?? []), ...ready] } : same;
      const [nextFirst, ...afterFirst] = ready;
      if (nextFirst) return { model: onUpstream(requested, nextFirst), provider: nextFirst, fallback: false, backups: afterFirst };
      return usual;
    }
    // ENG-709: a short prompt from a person in Luminal's sticky share goes to Luminal first, with
    // the ready first-choice upstreams (Open Relay, DeepInfra, ...) as its backups.
    if (!fast && usual && !usual.fallback && usual.provider === "luminal" && luminalShortPromptFor(config, requested, personId, promptTokens)) {
      return { model: onUpstream(requested, "luminal"), provider: "luminal", fallback: false, backups: ready };
    }
    const chosen = ready.filter((provider) => firstChoiceServing(config, requested, provider, personId, fast, recentlyOk));
    // ENG-1198: a ready allowlisted pilot provider (Fireworks) ranks ahead of the firstChoicePercent
    // split, so a 100% share on another upstream (Open Relay, the status-probe target) never pulls
    // a pilot-listed account off its pilot; everyone else keeps the split order. Autoloops' separate
    // nonempty-list rollout gate is applied by firstChoiceUpstreams, before any ranking.
    const ordered = [
      ...chosen.filter((provider) => providerSpec(provider).allowlistedOnly === true),
      ...chosen.filter((provider) => providerSpec(provider).allowlistedOnly !== true),
    ];
    const rest = ready.filter((provider) => !chosen.includes(provider));
    // The usual provider is a backup only when it serves the same model (not the model's fallback),
    // and it goes last: after the other ready first-choice upstreams (ENG-353), so DeepSeek's own
    // provider (Luminal) is the last backup behind Open Relay and DeepInfra.
    const same = usual && !usual.fallback ? usual : undefined;
    const [first, ...others] = ordered;
    if (first) {
      const backups: Upstream[] = [...others, ...rest, ...(same ? [same.provider] : [])];
      return { model: onUpstream(requested, first), provider: first, fallback: false, backups };
    }
    if (same) return rest.length > 0 ? { ...same, backups: [...(same.backups ?? []), ...rest] } : same;
    // The usual provider can't serve this model: a first-choice upstream does, whatever the split.
    const [next, ...after] = rest;
    if (next) return { model: onUpstream(requested, next), provider: next, fallback: false, backups: after };
    return usual;
  }
  return usualServing(requested, gate, config, personId);
}

/** servingModel without `firstChoice` upstreams for a model whose own provider isn't a registry one. */
function usualServing(
  requested: FreeModel,
  gate: ProviderGate,
  config: FreeConfig,
  personId?: number,
): { model: FreeModel; provider: Upstream; fallback: boolean; backups?: Upstream[] } | undefined {
  const primary = config.primaryUpstream;
  if (isRegistryProvider(requested.provider)) {
    const [first, ...backups] = registryRoute(config, requested, gate.providerSpend ?? { usedUsd: {}, weekUsd: {} }, undefined, undefined, personId).upstreams;
    return first ? { model: onUpstream(requested, first), provider: first, fallback: false, backups } : undefined;
  }
  // The owner's explicit switch wins when that provider can serve this model.
  if (primary === "openrouter" && requested.provider === "luminal" && config.openRouterApiKey) return { model: requested, provider: "openrouter", fallback: false };
  if (primary === "luminal" && requested.provider === "luminal" && providerReady("luminal", config, gate)) return { model: requested, provider: "luminal", fallback: false };
  if (primary === "openai" && requested.provider === "openai" && providerReady("openai", config, gate)) return { model: requested, provider: "openai", fallback: false };
  // Otherwise the model's own provider, then its fallback.
  if (providerReady(requested.provider, config, gate)) return { model: requested, provider: requested.provider, fallback: false };
  const backup = fallbackOf(requested.id);
  if (backup && providerReady(backup.provider, config, gate)) return { model: backup, provider: backup.provider, fallback: true };
  // DeepSeek can also be served by OpenRouter, the old upstream, when Luminal has no key at all.
  if (requested.provider === "luminal" && !config.luminalApiKey && config.openRouterApiKey && config["providerStatus.openrouter"] !== "on") return { model: requested, provider: "openrouter", fallback: false };
  return undefined;
}

/** Whether a model can serve right now: its provider, or its fallback, or OpenRouter for DeepSeek. */
export function modelAvailable(model: FreeModel, config: FreeConfig, gate: ProviderGate | Runtime): boolean {
  return servingModel(model, gate, config) !== undefined;
}

/** Who serves now and where to switch, for the Luminal slow-down emails. */
function servingContext(c: Ctx, config: FreeConfig, model: FreeModel, spend: ProviderSpend | undefined): ServingContext {
  const serving = chooseUpstream(config.primaryUpstream, c.config) ?? "none";
  return {
    serving,
    // When nothing serves, say why: the model's own provider's block (providers.ts upstreamBlock).
    ...(serving === "none" && model.provider !== "openrouter" ? { block: upstreamBlock(config, model, model.provider, spend ?? { usedUsd: {}, weekUsd: {} }) } : {}),
    openRouterConfigured: c.config.openRouterApiKey !== undefined,
    switchUrl: `${ADMIN_URL}?view=tools#upstream`,
  };
}

/** `alert` without a request: for cron runs too. */
async function deliver(c: Pick<Ctx, "config" | "env" | "fetch" | "base" | "now">, alerts: readonly Alert[]): Promise<void> {
  if (alerts.length === 0) return;
  await deliverAlerts({ alerts, config: c.config, emailBinding: c.env.ALERT_EMAIL, fetch: c.fetch, adminUrl: ADMIN_URL, now: c.now() });
}

/** The old token top-up lasted 30 days; a late webhook for one still grants it that long. */
const LEGACY_TOPUP_DAYS = 30;

/** Usage dollars a dollar top-up adds: the paid amount (cents, before tax) times the multiplier, to the cent. */
export function topupUsage(paidCents: number, multiplier: number): number {
  return Math.round(paidCents * multiplier) / 100;
}

/**
 * POST /admin/reset-week: starts this week over for everyone not blocked, both budgets (GPT-6 and
 * DeepSeek): tokens and dollars back to 0. Top-ups, plans and personal caps stay. `dryRun` only
 * counts. One account call per person, at most ADMIN_PEOPLE_CONCURRENCY at once.
 */
async function resetWeek(c: Ctx, now: number, dryRun: boolean): Promise<{ dryRun: boolean; people: number; reset: number; skippedBlocked: number }> {
  const people = await directory(c).listPeople();
  const open = people.filter((person) => person.status !== "blocked");
  const skippedBlocked = people.length - open.length;
  if (dryRun) return { dryRun, people: open.length, reset: 0, skippedBlocked };
  const done = await mapLimited(open, ADMIN_PEOPLE_CONCURRENCY, (person) => account(c, person.github_id).resetWeek(now));
  return { dryRun, people: open.length, reset: done.filter(Boolean).length, skippedBlocked };
}

/** Account calls the admin people list keeps in flight at once. */
export const ADMIN_PEOPLE_CONCURRENCY = 16;
/** The most people one page of the admin people list holds (`?limit=`). */
export const ADMIN_PEOPLE_MAX_LIMIT = 500;
/** ENG-340: how many of an account's newest requests GET /admin/account returns. */
const ADMIN_ACCOUNT_REQUEST_LIMIT = 50;

/** `fn` over `items`, at most `limit` at a time, results in the items' order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** A person's place in the admin people list (admitted first, then GitHub id): `<admittedAt>-<githubId>`. */
function peopleCursor(person: { admitted_at: number; github_id: number }): string {
  return `${String(person.admitted_at).padStart(15, "0")}-${String(person.github_id).padStart(16, "0")}`;
}

/** `?limit=` (1 to ADMIN_PEOPLE_MAX_LIMIT; none: everyone) and `?cursor=` (a previous page's `nextCursor`). */
function peoplePage(params: URLSearchParams): { limit: number | undefined; after: string | undefined } | { error: string } {
  const rawLimit = params.get("limit");
  const rawCursor = params.get("cursor");
  const limit = rawLimit === null || rawLimit === "" ? undefined : Number(rawLimit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > ADMIN_PEOPLE_MAX_LIMIT)) return { error: `limit must be 1 to ${ADMIN_PEOPLE_MAX_LIMIT}.` };
  if (rawCursor !== null && rawCursor !== "" && !/^\d{15}-\d{16}$/.test(rawCursor)) return { error: "cursor must be a nextCursor from a previous page." };
  return { limit, after: rawCursor === null || rawCursor === "" ? undefined : rawCursor };
}

/** "$3.99", "$3", "$10": dollars and cents as a client shows them, never rounded to whole dollars. */
export function usdLabel(amount: number): string {
  const cents = Math.round(amount * 100);
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/**
 * The paid offers, from config (Stripe billing sells them). `price` is the exact text to show
 * ("$3.99/month"), so a client never formats or rounds the number itself; `usdPerWeek` is Pro's
 * weekly GPT-6 budget and `deepseekUsdPerWeek` its DeepSeek one (null: no dollar cap), and
 * `valueLine` one short sentence to show with it. While Pro isn't offered (`proOffered` off) there
 * is no `pro` at all, so clients (Autopilot, dl.new) offer only the top-up; existing subscribers
 * see their plan in `plan` and manage it from the billing portal.
 */
export interface SubscriptionOffer {
  /** A plan's id (plan-prices.ts); the Fast plans (ENG-274) included. */
  id: PlanId;
  name: string;
  priceUsd: number;
  promoPriceUsd: number | null;
  description: string;
  checkoutUrl: string;
}

/** dl.new's standard plans (Starter, Plus, Max): the same prices, promo and limits the web Checkout shows. */
export async function subscriptionOffers(c: Ctx, config: FreeConfig): Promise<SubscriptionOffer[]> {
  const prices = c.config.stripe.prices ?? {};
  // The standard plans' Checkout must work; a Fast price not set yet only hides the Fast offers.
  if (!config.paidPlans || !c.config.stripe.secretKey || STANDARD_PLAN_IDS.some((id) => !prices[id])) return [];
  const catalog = await planCatalogFor(c);
  return plansView({ catalog, available: true, promo: promoView(config, c.now()) }).plans.map((plan) => ({
    id: plan.id,
    name: plan.name,
    priceUsd: plan.priceUsd,
    promoPriceUsd: plan.promoPriceUsd,
    description: plan.description.replace(/\. Weekly (?:budget resets|limit resets) Mon 00:00 UTC\.$/, ""),
    checkoutUrl: `${webOrigin(c)}/?plan=${plan.id}`,
  }));
}

/**
 * The one-time offers in a refusal or an account view. `paid`: a paying account, which never sees
 * the old dollar top-up (ENG-366): it sells usage below cost; paid plans buy the DeepSeek top-up
 * pack instead.
 */
export function offers(config: FreeConfig, options: { paid?: boolean } = {}) {
  const { pro, topup } = config.offers;
  return {
    ...(config.proOffered ? { pro: proOffer(config, pro) } : {}),
    // A dollar top-up: whole units of `unitPriceUsd`, each adding `usageMultiplier` times its price in usage.
    ...(options.paid
      ? {}
      : {
          topup: {
            unitPriceUsd: topup.unitPriceUsd,
            minQuantity: topup.minQuantity,
            maxQuantity: topup.maxQuantity,
            usageMultiplier: topup.usageMultiplier,
            validDays: topup.validDays,
            fromPrice: usdLabel(topup.unitPriceUsd * topup.minQuantity),
          },
        }),
  };
}

/** Pro as `offers` shows it. */
function proOffer(config: FreeConfig, pro: FreeConfig["offers"]["pro"]) {
  return {
    priceUsdMonthly: pro.priceUsdMonthly,
    price: `${usdLabel(pro.priceUsdMonthly)}/month`,
    tokensPerWeek: pro.tokensPerWeek,
    // Pro's DeepSeek budget (`openModelsMultiplier` times the free one). Pro adds no GPT-6:
    // `usdPerWeek`, the GPT-6 field older clients read, is the free plan's.
    usdPerWeek: config.perPersonWeeklyUsdCap ?? null,
    deepseekUsdPerWeek: proDeepseekWeeklyUsd(config),
    openModelsMultiplier: config.proOpenModelsMultiplier,
    valueLine: pro.valueLine,
  };
}

/** Where [Upgrade] goes outside Autopilot: dl.new/account (the web sign-up's origin), which starts Pro's checkout. */
function upgradeUrl(c: Ctx): string {
  return `${webOrigin(c)}/account`;
}

/**
 * dl Pro's prompt (phase 1) while Pro is offered: `view` is what a refusal or /v1/me carries
 * (`proPrompt`: the exact text, the price, and the Upgrade link), `message` the one-line version.
 * Null while Pro isn't offered (`proOffered` off).
 */
function proPromptFor(c: Ctx, config: FreeConfig, limit?: string): { view: { text: string; price: string; upgradeUrl: string }; message: string } | null {
  if (!config.proOffered) return null;
  const price = `${usdLabel(config.offers.pro.priceUsdMonthly)}/month`;
  const url = upgradeUrl(c);
  return { view: { text: proPromptText(price, limit), price, upgradeUrl: url }, message: proPromptMessage(price, url, limit) };
}

/**
 * The limit a quota refusal hit, by name (messages.ts freeLimitName): the asked pool's weekly
 * tokens (as real tokens at the plan mix) or its family's dollar budget. GPT-6's dollar budget
 * is shared by every GPT-6 model, so it is named "GPT-6".
 */
function refusalLimitName(allowance: Allowance, reason: "tokens" | "spend", family: Family, model: FreeModel, cachedTokenWeight: number): string {
  const modelName = reason === "spend" && family === "gpt6" ? "GPT-6" : planDisplayName(model);
  const counted = allowance.tokensPerWeek;
  return freeLimitName({
    reason,
    modelName,
    tokens: counted === null || counted <= 0 ? null : realFromCounted(counted, cachedTokenWeight),
    usd: allowance.usdPerWeek,
    mixLabel: PLAN_MIX_LABEL,
  });
}

/** Whether a free account's week of open models (DeepSeek) is used up: its dollar budget, or its tokens on a smaller level. */
function openModelsUsedUp(allowance: Allowance): boolean {
  const budget = allowance.budgets.deepseek;
  const pool = allowance.pools.deepseek;
  return (budget.usdPerWeek !== null && budget.usdPerWeek > 0 && budget.spentUsd >= budget.usdPerWeek) || (pool.tokensPerWeek !== null && (pool.remaining ?? 1) <= 0);
}

/** The prompt for an account page or `dl status`: free (not on the trial, not an admin), its open models used up, Pro offered. */
function accountProPrompt(c: Ctx, config: FreeConfig, githubId: number, allowance: Allowance) {
  if (c.config.adminGithubIds.has(githubId) || allowance.plan !== "free" || allowance.trial || !openModelsUsedUp(allowance)) return null;
  return proPromptFor(c, config);
}

/** Counts a step of dl Pro's funnel (pro-funnel.ts), once per person a day; never fails the request. */
async function countPro(c: Ctx, step: ProFunnelStep, githubId: number): Promise<void> {
  if (c.config.adminGithubIds.has(githubId)) return;
  await bestEffort(`pro funnel: ${step} not counted`, () => directory(c).countProStep({ step, githubId, now: c.now() }));
}

function linkFor(config: FreeConfig, person: PersonState | undefined): string | null {
  return person?.referral ? referralLink(config.referralLinkBase, person.referral.code) : null;
}

/**
 * GET /no-github?from=: counts the click and shows the form; POST keeps the answer (no-github.ts).
 * Each counted click and answer emails the owner per noGithubAlerts. Over the per-network limit a
 * GET still shows the page but counts nothing, and a POST gets 429.
 */
async function noGithub(c: Ctx, method: string): Promise<Response> {
  const mode = (await runtime(c)).config.noGithubAlerts;
  if (method === "GET") {
    const source = noGithubSource(c.url.searchParams.get("from"));
    if ((await limited(c, `nogithub:ip:${c.ipNet}`, LIMITS.noGithubClickIp)) === undefined) {
      const now = c.now();
      // The count and the email are best effort: the page must show even if counting fails
      // (right after a deploy the Directory can still run the previous code for a while).
      await bestEffort("no-github: click not counted", async () => {
        const click = await directory(c).noGithubClick({ now, source, mode });
        if (click.email) await alert(c, [noGithubClickAlert(source, now, click)]);
      });
    }
    return shell("No GitHub account?", noGithubBody(source));
  }
  const form = await readForm(c);
  const source = noGithubSource(form.get("from"));
  const parsed = parseNoGithubLead(form);
  if (!parsed.ok) return shell("No GitHub account?", noGithubBody(source, parsed.message, form), 400);
  const retry = await limited(c, `nogithub-lead:ip:${c.ipNet}`, LIMITS.noGithubLeadIp);
  if (retry !== undefined) return donePage("Too many tries", `Too many answers from this network. Try again in ${Math.ceil(retry / 60)} minutes.`, 429);
  const now = c.now();
  // Never the IP: a keyed hash of the network, only to drop the same anonymous answer twice.
  const ipHash = await hashNetwork(c.config, "nogithub", networkOf(c.ip) ?? c.ipNet);
  const lead = await bestEffort("no-github: answer not saved", () => directory(c).noGithubLead({ ...parsed, now, source, ipHash, mode }));
  if (!lead) return donePage("Try again", "We couldn't save that just now. Please try again in a minute.", 503);
  if (lead.email) await bestEffort("no-github: answer email failed", () => alert(c, [noGithubLeadAlert(source, now, parsed, lead.repeat, lead)]));
  return parsed.email
    ? donePage("Thanks", "We'll email you when other ways to sign in open. Only about that.")
    : donePage("Thanks", "Thanks for telling us.");
}

/** Runs `work`, logging (never throwing) a failure: undefined if it threw. */
async function bestEffort<T>(label: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    console.error(label, error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/**
 * A keyed hash of the caller's network (IPv4 address or IPv6 /64), for referral anti-abuse.
 * Still keyed with the raw signing key, not the ip-hash subkey: these hashes are kept for good in
 * `person_networks` and matched against each other, and the networks behind them aren't stored,
 * so changing the derivation would stop new sign-ins matching every existing referrer's
 * networks. Moving it needs both hashes kept side by side for a while (see the README).
 */
export async function networkHash(c: Ctx): Promise<string | undefined> {
  const network = networkOf(c.ip);
  return network ? sha256Hex(`net:${c.config.tokenSigningKey}:${network}`) : undefined;
}

async function isPaused(c: Ctx): Promise<boolean> {
  return c.config.paused || (await runtime(c)).paused;
}

/** The 403 a blocked account gets on chat, refresh, keys and sign-in polling. */
export function blockedError(headers: Record<string, string> = {}): Response {
  return apiError(403, "blocked", BLOCKED_MESSAGE, {}, headers);
}

function pausedError(headers: Record<string, string> = {}): Response {
  return apiError(503, "service_paused", PAUSED_MESSAGE, { reason: "paused", pausedForEveryone: true, resetsAt: null }, headers);
}

// ─── Emails to users (user-email-send.ts) ────────────────────────────────────

/**
 * The provider for codes and transactional emails to users: Resend when it is configured (it is
 * the provider that delivers; the Cloudflare send_email binding only delivers to verified
 * destinations), else the USER_EMAIL binding, else none.
 */
export function userEmailVia(c: Pick<Ctx, "env" | "config" | "fetch">): UserEmailTransport | undefined {
  if (c.config.resendApiKey !== undefined) return { provider: "resend", apiKey: c.config.resendApiKey, fetch: c.fetch };
  return userEmailTransport(c.env.USER_EMAIL, c.config, c.fetch);
}

/**
 * The providers per class with the runtime `config` (its `broadcastEmailProvider`): broadcasts
 * by their class, every user email through Resend when it is set (transactional ones keeping
 * their class), everything else as `userEmailVia` (user-email-send.ts).
 */
export function userEmailRoutesVia(c: Pick<Ctx, "env" | "fetch">, config: FreeConfig): UserEmailRoutes {
  return userEmailRoutes(c.env.USER_EMAIL, config, c.fetch);
}

/** Sends one email to a user if it should go. Never throws and never fails the request. */
export async function userEmail(
  c: Ctx,
  config: FreeConfig,
  kind: UserEmailKind,
  githubId: number,
  period: string,
  values: { planWarning?: PlanWarningValues; planCap?: PlanCapValues; planWelcome?: PlanWelcomeValues; trial?: TrialEmailValues; cancelWhy?: CancelWhyValues; renewal?: RenewalEmailValues; cooldownDays?: number } = {},
): Promise<"sent" | "failed" | "skipped"> {
  const routes = userEmailRoutesVia(c, config);
  if (!userEmailsOn(config, userEmailRoute(routes, kind).transport)) return "skipped";
  const outcome = await deliverUserEmail({
    store: directory(c) as unknown as UserEmailStore,
    routes,
    config,
    unsubscribeKey: await unsubscribeKey(c.config),
    base: c.config.publicUrl ?? EMAIL_STOP_BASE,
    kind,
    githubId,
    period,
    now: c.now(),
    ...(values.planWarning ? { planWarning: values.planWarning } : {}),
    ...(values.planCap ? { planCap: values.planCap } : {}),
    ...(values.planWelcome ? { planWelcome: values.planWelcome } : {}),
    ...(values.trial ? { trial: values.trial } : {}),
    ...(values.cancelWhy ? { cancelWhy: values.cancelWhy } : {}),
    ...(values.renewal ? { renewal: values.renewal } : {}),
    ...(values.cooldownDays !== undefined ? { cooldownDays: values.cooldownDays } : {}),
  });
  logUserEmails(kind, [outcome]);
  return outcome;
}

/**
 * The daily run's emails: last run's failures once more, then "didn't start" and "gone quiet".
 * The runtime setting `userEmails` applies (the admin overrides are read here, as a request would).
 */
async function scheduledUserEmails(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number): Promise<void> {
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return;
  const store = directoryFor(env, "cron:user-emails", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport)) return;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  const candidates = await store.userEmailCandidates(now);
  const jobs: Array<{ kind: UserEmailKind; githubId: number; period: string; retry?: boolean }> = [
    ...candidates.retries.map((job) => ({ ...job, retry: true })),
    ...candidates.didntStart.map((githubId) => ({ kind: "didnt_start" as const, githubId, period: "" })),
    ...candidates.goneQuiet.map((githubId) => ({ kind: "gone_quiet" as const, githubId, period: "" })),
  ];
  const key = await unsubscribeKey(config);
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  // The day's budget (email-budget.ts) stops bulk mail short of the transactional reserve.
  for (const job of jobs.slice(0, config.userEmailsDailyMax)) {
    const outcome = await deliverUserEmail({
      store: store as unknown as UserEmailStore,
      routes,
      config,
      unsubscribeKey: key,
      base: config.publicUrl ?? EMAIL_STOP_BASE,
      ...job,
      now,
    });
    outcomes.push(outcome);
    if (outcome !== "skipped" && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  logUserEmails("daily", outcomes);
}

/** weekly_reset: sends per run at most (the day's total stays within the email budget's bulk share). */
const WEEKLY_RESET_BATCH = 100;
/** weekly_reset: candidates per Directory call. */
const WEEKLY_RESET_PAGE = 100;

/**
 * One weekly_reset candidate's own weekly tokens, as `dl status` shows them (their limits as their
 * own requests get them, and their Account object's allowance), or why they don't get it.
 */
async function weeklyResetFor(env: Env, config: FreeConfig, candidate: { githubId: number; person: PersonState }, now: number): Promise<number | WeeklyResetSkip> {
  const { githubId, person } = candidate;
  if (person.blocked) return "not_active";
  const trial = onTrial(config, githubId, person.admittedAt);
  const limits = allocated(config, limitsFor(config, person.bonusTokens, person.level, person.batchFlagged, trial, person.trialBonusTokens), githubId, person, now);
  const allowance = await env.ACCOUNT.getByName(accountObjectName(githubId)).allowance(now, limits);
  return weeklyResetTokens(allowance, trial);
}

/** weekly_reset's {tokens}, {grows} and {login} for one person: the invite link's code is their referral code (their login). */
function weeklyResetValues(config: FreeConfig, candidate: { login: string; person: PersonState }, tokens: number): WeeklyResetValues {
  return { tokens, fullTokens: config.weeklyTokens, login: candidate.person.referral?.code ?? candidate.login.toLowerCase() };
}

/**
 * The Monday "tokens reset" email, weekly_reset. Runs from the daily run on Monday (after its
 * other emails) and from the 10-minute ticks after it, Monday and Tuesday (weeklyResetWindow).
 * Each run sends at most WEEKLY_RESET_BATCH, and only while the day's email budget has bulk room
 * (email-budget.ts: never the transactional reserve); it goes through people in github id order and keeps
 * its place in the Directory, so the next run carries on. A day whose pass reached the end is
 * done; Tuesday starts over for anyone Monday's one-a-day cap held back. The user_emails row
 * (kind weekly_reset, period the week's Monday) keeps it to once a week per person. Needs the
 * `userEmails` and `weeklyResetEmail` settings on.
 */
async function scheduledWeeklyReset(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number, via: "daily" | "tick"): Promise<void> {
  if (!weeklyResetWindow(now, via)) return;
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return;
  const store = directoryFor(env, "cron:weekly-reset", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.weeklyResetEmail) return;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  const day = Math.floor(now / DAY_MS);
  const saved = await store.weeklyResetProgress();
  if (saved && saved.day === day && saved.done) return;
  let after = saved && saved.day === day ? saved.after : 0;
  let room = Math.min(WEEKLY_RESET_BATCH, (await store.emailBudgetToday(now, emailBudgetOf(config))).room[routes.bulkClass]);
  if (room <= 0) return;
  const key = await unsubscribeKey(config);
  const policy = policyOf(config);
  const period = String(weekStart(now));
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  let done = false;
  while (room > 0) {
    const page = await store.weeklyResetCandidates({ now, after, limit: WEEKLY_RESET_PAGE, policy, adminIds: [...config.adminGithubIds], includeAdmins: config.userEmailsToAdmins });
    if (page.last === null) {
      done = true;
      break;
    }
    for (const candidate of page.people) {
      if (room <= 0) break;
      const tokens = await weeklyResetFor(env, config, candidate, now);
      if (typeof tokens === "number") {
        const outcome = await deliverUserEmail({
          store: store as unknown as UserEmailStore,
          routes,
          config,
          unsubscribeKey: key,
          base: config.publicUrl ?? EMAIL_STOP_BASE,
          kind: "weekly_reset",
          githubId: candidate.githubId,
          period,
          now,
          weeklyReset: weeklyResetValues(config, candidate, tokens),
        });
        outcomes.push(outcome);
        if (outcome !== "skipped") {
          room--;
          if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
        }
      }
      after = candidate.githubId;
    }
    // Past admins at the end of the page too, unless the run stopped inside it.
    if (room > 0) after = page.last;
    await store.setWeeklyResetProgress({ day, after, done: false });
  }
  await store.setWeeklyResetProgress({ day, after, done });
  logUserEmails("weekly_reset", outcomes);
}

/** plan_reset: candidates per Directory call. */
const PLAN_RESET_PAGE = 100;

/**
 * The Monday email to paying dl.new accounts, plan_reset ("Your ~62M tokens reset."): last
 * week's tokens per plan model, the caching rate, the counted math, sessions and failovers,
 * the dashboard and the billing links. Same window and switches as weekly_reset (Monday from
 * 01:00 UTC through Tuesday; `userEmails` and `weeklyResetEmail` on), and only once free tokens
 * have ended (`freeEndsAt`): before then the free tier's Monday email covers everyone. Bulk mail:
 * it stops at the day's bulk share (email-budget.ts) and carries on in the next run. Once a week
 * per person (kind plan_reset, period the week's Monday).
 */
async function scheduledPlanReset(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number, via: "daily" | "tick"): Promise<void> {
  if (!weeklyResetWindow(now, via)) return;
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return;
  const store = directoryFor(env, "cron:plan-reset", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.weeklyResetEmail || !freeEnded(config.freeEndsAt, now)) return;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  let room = (await store.emailBudgetToday(now, emailBudgetOf(config))).room[routes.bulkClass];
  if (room <= 0) return;
  const key = await unsubscribeKey(config);
  const period = String(weekStart(now));
  const lastWeekStart = weekStart(now) - WEEK_MS;
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  let after = 0;
  while (room > 0) {
    const page = await store.planResetCandidates({ now, after, limit: PLAN_RESET_PAGE, adminIds: [...config.adminGithubIds], includeAdmins: config.userEmailsToAdmins });
    if (page.last === null) break;
    for (const githubId of page.people) {
      if (room <= 0) break;
      const person = env.ACCOUNT.getByName(accountObjectName(githubId));
      const state = await person.planState(now, [], config);
      if (state.tier === "none") continue;
      const [lastWeek, sessions] = await Promise.all([person.meters(now, weekStart(now) - 1), store.sessionsBetween(githubId, lastWeekStart, weekStart(now))]);
      const outcome = await deliverUserEmail({
        store: store as unknown as UserEmailStore,
        routes,
        config,
        unsubscribeKey: key,
        base: config.publicUrl ?? EMAIL_STOP_BASE,
        kind: "plan_reset",
        githubId,
        period,
        now,
        planReset: planResetValues({ plan: state.tier, lastWeek, config: withSeats(config, state.seats), sessions }),
      });
      outcomes.push(outcome);
      if (outcome !== "skipped") {
        room--;
        if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
      }
    }
    after = page.last;
  }
  logUserEmails("plan_reset", outcomes);
}

/**
 * The plan a dl.new account is on at send time, for tips_d0: its paid plan ("starter", "plus",
 * "max"), "free" on the Free plan, or undefined when it is on neither (it gets no plan line).
 */
async function tipsPlan(env: Env, githubId: number, now: number): Promise<TipsPlan | undefined> {
  const state = await env.ACCOUNT.getByName(accountObjectName(githubId)).planState(now, []);
  if (state.tier !== "none") return state.tier;
  return state.freePlan ? "free" : undefined;
}

/**
 * The D0 +1h tips message (tips_d0, user-emails.ts): from every 10-minute tick, to dl.new accounts
 * made 60 to 240 minutes ago (tipsCandidates), once per person, with the plan line of the plan
 * the account is on now: a paid account never reads the Free line. It goes through
 * deliverUserEmail, so the claim in `user_emails` records who got it and when, and a failure is
 * retried on a later tick while the account is still in the window. Not held by the one-a-day
 * rule (ANY_DAY_KINDS): the day-0 welcome goes the same day. Needs `userEmails` and
 * `onboardingTips` on. ENG-1054: paid accounts get no tips_d0 (only Free plan accounts do): Nicole's personal 1:1 note is the week's one tip.
 */
async function scheduledTips(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number): Promise<void> {
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return;
  const store = directoryFor(env, "cron:tips", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.onboardingTips) return;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  // ENG-951: when nudge_d1 is on, the activation nudge is the one tip for accounts with no
  // request yet; tips_d0 goes only to accounts that have already made their first request.
  const candidates = await store.tipsCandidates({ from: now - TIPS_WINDOW_MS, to: now - TIPS_AFTER_MS, onlyActivated: config.onboardingNudgeD1 });
  if (candidates.length === 0) return;
  const key = await unsubscribeKey(config);
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  for (const candidate of candidates.slice(0, config.userEmailsDailyMax)) {
    const plan = await tipsPlan(env, candidate.githubId, now);
    // ENG-1054: a paid account gets no tips_d0: Nicole's personal 1:1 note is the week's one tip.
    if (plan !== "free") continue;
    const outcome = await deliverUserEmail({
      store: store as unknown as UserEmailStore,
      routes,
      config,
      unsubscribeKey: key,
      base: config.publicUrl ?? EMAIL_STOP_BASE,
      kind: "tips_d0",
      githubId: candidate.githubId,
      period: "",
      now,
      ...(candidate.retry ? { retry: true } : {}),
      tips: { planline: tipsPlanLine(plan, withSeats(config, (await env.ACCOUNT.getByName(accountObjectName(candidate.githubId)).billing()).seats)) },
    });
    outcomes.push(outcome);
    if (outcome !== "skipped" && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  logUserEmails("tips_d0", outcomes);
}

/**
 * Experiment A1: the +30 minute "no first request" nudge, nudge_30 (user-emails.ts), a
 * 50/50 account holdout. Every 10-minute tick, dl.new accounts made 30 to 40 minutes ago with no
 * first request (nudgeCandidates; admins and internal service accounts are left out, so they never
 * enter the experiment) are assigned an arm from their account number (nudge.ts) and
 * the assignment is recorded as a1_assigned. The treatment's claim re-reads first_request_at
 * inside its transaction (noFirstRequest), so a request that lands between the candidate query
 * and the claim is never nudged; when the claim is refused and the account has now activated,
 * a1_skipped records reason "activated". It sends through deliverUserEmail and records a1_sent
 * only when the provider accepted it; the control gets no email and no user_emails row. Needs
 * `userEmails` and `onboardingNudge` on, and
 * nudgeExperimentStartsAt > 0. Never throws for one bad account.
 */
async function scheduledNudge(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number): Promise<void> {
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return;
  const store = directoryFor(env, "cron:nudge", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.onboardingNudge) return;
  // ENG-951: when the activation nudge is on, it replaces the earlier A1 nudge (one tip, not two).
  if (config.onboardingNudgeD1) return;
  const startsAt = config.nudgeExperimentStartsAt ?? 0;
  if (!(startsAt > 0)) return;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  const candidates = await store.nudgeCandidates({ from: now - NUDGE_AFTER_MS - NUDGE_WINDOW_MS, to: now - NUDGE_AFTER_MS, startsAt, adminIds: [...config.adminGithubIds], includeAdmins: config.userEmailsToAdmins });
  if (candidates.length === 0) return;
  const key = await unsubscribeKey(config);
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  for (const candidate of candidates.slice(0, config.userEmailsDailyMax)) {
    try {
      const variant = await nudgeVariant(candidate.githubId);
      await store.funnelEvent({ id: `a1_assigned:${candidate.githubId}`, at: now, event: "a1_assigned", account: candidate.githubId, props: { variant } });
      if (variant === "control") continue;
      // Treatment: the claim re-reads first_request_at in its own transaction, so a request that
      // lands between the candidate query and the claim is never nudged.
      const outcome = await deliverUserEmail({
        store: store as unknown as UserEmailStore,
        routes,
        config,
        unsubscribeKey: key,
        base: config.publicUrl ?? EMAIL_STOP_BASE,
        kind: "nudge_30",
        githubId: candidate.githubId,
        period: "",
        now,
        ...(candidate.retry ? { retry: true } : {}),
        noFirstRequest: true,
      });
      outcomes.push(outcome);
      if (outcome === "sent") await store.funnelEvent({ id: `a1_sent:${candidate.githubId}`, at: now, event: "a1_sent", account: candidate.githubId, props: { variant: "treatment" } });
      // A refused claim is either the account having activated (record it) or an existing rule
      // (admin, stop, budget, one a day): nothing more is logged for those.
      else if (outcome === "skipped" && (await store.firstRequestAt(candidate.githubId)) !== null) {
        await store.funnelEvent({ id: `a1_skipped:${candidate.githubId}`, at: now, event: "a1_skipped", account: candidate.githubId, props: { variant: "treatment", reason: "activated" } });
      }
      if (outcome !== "skipped" && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
    } catch (error) {
      console.error("user emails (nudge_30): candidate failed", error instanceof Error ? error.name : "error");
    }
  }
  logUserEmails("nudge_30", outcomes);
}

/**
 * ENG-951 (Sina 21 Dec, #growth): the activation nudge, nudge_d1 (user-emails.ts), a 50/50
 * account holdout. Every 10-minute tick, dl.new accounts made 24 to 48 hours ago with no first
 * request yet (d1NudgeCandidates; admins and internal service accounts are left out) are assigned
 * an arm from their account number (d1NudgeVariant) and the assignment is recorded as d1_assigned.
 * The treatment arm gets the email through deliverUserEmail; its claim re-reads first_request_at
 * inside its transaction (noFirstRequest), so a request landing between the candidate query and
 * the claim is never nudged; when the claim is refused and the account has now activated,
 * d1_skipped records reason "activated". d1_sent is recorded only when the provider accepted it;
 * the control gets no email and no user_emails row. nudge_d1 is a capped automatic kind: one
 * counted email a UTC day, at most one automatic capped email per rolling 7 days, the day's
 * budget, and not a first-week exempt one; a failed send is retried on a later tick while the
 * account is still in the window (attempts < 2). Needs `userEmails` and `onboardingNudgeD1` on.
 * Never throws for one bad account. ENG-1054: accounts on a paid plan at send time are skipped (no nudge_d1, no d1_assigned).
 */
async function scheduledD1Nudge(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number): Promise<void> {
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return;
  const store = directoryFor(env, "cron:d1-nudge", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.onboardingNudgeD1) return;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  const candidates = await store.d1NudgeCandidates({ from: now - NUDGE_D1_AFTER_MS - NUDGE_D1_WINDOW_MS, to: now - NUDGE_D1_AFTER_MS, adminIds: [...config.adminGithubIds], includeAdmins: config.userEmailsToAdmins });
  if (candidates.length === 0) return;
  const key = await unsubscribeKey(config);
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  for (const candidate of candidates.slice(0, config.userEmailsDailyMax)) {
    try {
      // ENG-1054: a paid account gets no nudge_d1; Nicole chases paid accounts with no request
      // personally (the 24h #support follow-up), so they never enter the experiment.
      const plan = await tipsPlan(env, candidate.githubId, now);
      if (plan !== undefined && plan !== "free") continue;
      const variant = await d1NudgeVariant(candidate.githubId);
      await store.funnelEvent({ id: `d1_assigned:${candidate.githubId}`, at: now, event: "d1_assigned", account: candidate.githubId, props: { variant } });
      if (variant === "control") continue;
      const outcome = await deliverUserEmail({
        store: store as unknown as UserEmailStore,
        routes,
        config,
        unsubscribeKey: key,
        base: config.publicUrl ?? EMAIL_STOP_BASE,
        kind: "nudge_d1",
        githubId: candidate.githubId,
        period: "",
        now,
        ...(candidate.retry ? { retry: true } : {}),
        noFirstRequest: true,
      });
      outcomes.push(outcome);
      if (outcome === "sent") await store.funnelEvent({ id: `d1_sent:${candidate.githubId}`, at: now, event: "d1_sent", account: candidate.githubId, props: { variant: "treatment" } });
      else if (outcome === "skipped" && (await store.firstRequestAt(candidate.githubId)) !== null) {
        await store.funnelEvent({ id: `d1_skipped:${candidate.githubId}`, at: now, event: "d1_skipped", account: candidate.githubId, props: { variant: "treatment", reason: "activated" } });
      }
      if (outcome !== "skipped" && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
    } catch (error) {
      console.error("user emails (nudge_d1): candidate failed", error instanceof Error ? error.name : "error");
    }
  }
  logUserEmails("nudge_d1", outcomes);
}

/** The models whose counted tokens make up the weekly budget C1 measures against (plans.ts). */
const LOW_CACHE_MODELS = BUDGET_MODELS.map((key) => PLAN_MODEL_KEYS[key]);

/**
 * What C1 needs off one account: the plan it measures (Free or Starter, c1.ts), the plan's
 * weekly budget in counted tokens, and this week's draw. undefined when the account is not in
 * scope (Plus/Max are in the ENG-514 no-cap test; Lite, the Fast line, team seats and trials are
 * left out too).
 */
async function lowCachePlanFor(env: Env, config: FreeConfig, githubId: number, now: number): Promise<{ plan: LowCachePlan; state: PlanState } | undefined> {
  const state = await env.ACCOUNT.getByName(accountObjectName(githubId)).planState(now, LOW_CACHE_MODELS, config);
  // Only a trial that is still running is out of scope: a card trial that converted keeps a
  // TrialMeter with active: false, and that account is on its paid plan now.
  const plan = lowCachePlan(state.tier, state.trial?.active === true);
  return plan === undefined ? undefined : { plan, state };
}

/**
 * The candidate's budget numbers: its due-ness under its plan's own budget, the counted budget
 * it is measured against, and this week's draw against that budget.
 */
function lowCacheBudgetFor(input: { plan: LowCachePlan; state: PlanState; usage: LowCacheUsage; config: FreeConfig; daysLeft: number }): { due: boolean; budgetCounted: number; usedCounted: number } {
  const { plan, state, usage, config, daysLeft } = input;
  if (plan === "free") {
    const budget = lowCacheFreeBudget(usage, config);
    return { due: lowCacheFreeDue(usage, config, daysLeft), budgetCounted: budget?.budgetCounted ?? 0, usedCounted: budget === undefined ? 0 : (state.counted[budget.model] ?? 0) };
  }
  const budget = lowCacheStarterBudget(state.counted, state.budgetDrawnUnits, withSeats(config, state.seats), state.extra);
  return { due: lowCacheDue({ usage, budgetCounted: budget.budgetCounted, daysLeft }), budgetCounted: budget.budgetCounted, usedCounted: budget.usedCounted };
}

/**
 * ENG-676: one window's cache share to 4 decimal places, or null when it has no prompt tokens (no
 * share to judge). The low_cache_check row records both windows this way.
 */
function lowCacheWindowShare(window: LowCacheWindow | undefined): number | null {
  if (window === undefined || window.promptTokens <= 0) return null;
  return Math.round((window.cachedTokens / window.promptTokens) * 10_000) / 10_000;
}

/** What one run of the low-cache warning did, per outcome (POST /admin/low-cache/run replies with this). */
export interface LowCacheRunCounts {
  candidates: number;
  sent: number;
  failed: number;
  skipped: number;
  /** Checked and not due: the week is too small or young, the cache share is fine, or another email went today. */
  notDue: number;
  /** Worked out and left out: not on a plan the warning covers, or no email transport / flag off. */
  notCovered: number;
}

/**
 * ENG-1180: whether the daily low-cache pass is due at `at`. It runs once a day on the first
 * 10-minute tick after 01:00 UTC (the 01:05 tick) and was moved off the 01:00 UTC digest cron so
 * the daily digest and the heavy candidate query never share a Directory call. `at` must stay in
 * the [01:05, 01:15) UTC window: a missed day is skipped rather than run late in the day.
 */
async function lowCacheDailyDue(env: Env, at: number): Promise<boolean> {
  const date = new Date(at);
  if (date.getUTCHours() !== 1) return false;
  const sinceHour = date.getUTCMinutes() * 60_000 + date.getUTCSeconds() * 1000;
  if (sinceHour < LOW_CACHE_DAILY_RUN_MS || sinceHour >= LOW_CACHE_DAILY_RUN_MS + 10 * 60_000) return false;
  const runAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 1, 0, 0);
  const store = directoryFor(env, "cron:low-cache-daily", () => at);
  return (await store.lowCacheDailyAt()) !== runAt;
}

/**
 * The low-cache warning email, c1_low_cache (c1.ts, user-emails.ts). Runs in the daily pass (on
 * the 01:05 UTC tick since ENG-1180) and, on demand, from POST /admin/low-cache/run. Earlier than
 * the cap (Sina 15 Dec 10:36: "let's fix it before you fail"), a Free or Starter account with
 * 30+ requests on 2+ UTC days and 2+ UTC days left whose week has a 10-request boundary from
 * request 30 on where both adjacent windows of 10 are under 80% cached
 * (c1.ts lowCacheWindowsDue) is emailed, no holdout (ENG-665). The send is claimed and goes
 * through deliverUserEmail with a 4-week cooldown;
 * c1_sent is written only when the provider accepted it. Needs `userEmails` and
 * `lowCacheWarning` on. Never throws for one bad account.
 */
async function scheduledLowCache(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number, options: { activeSince?: number; daily?: boolean } = {}): Promise<LowCacheRunCounts> {
  const counts: LowCacheRunCounts = { candidates: 0, sent: 0, failed: 0, skipped: 0, notDue: 0, notCovered: 0 };
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return counts;
  const store = directoryFor(env, "cron:low-cache", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.lowCacheWarning) return counts;
  const daysLeft = Math.floor((weekEnd(now) - now) / DAY_MS);
  if (daysLeft < C1_MIN_DAYS_LEFT) return counts;
  const week = weekStart(now);
  // ENG-1180: the daily pass records its 01:00 UTC day the moment it starts, so the once-a-day
  // gate holds even if the send loop below takes a while or the run dies mid-way (the user_emails
  // claim keeps a half-finished pass from emailing anyone twice).
  if (options.daily === true) {
    const date = new Date(now);
    await store.setLowCacheDailyAt(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 1, 0, 0));
  }
  // ENG-1179: when called with activeSince (the old 10-minute tick pass; ENG-1235 removed that
  // caller, no production caller sets activeSince now), only run the heavy candidate query when
  // an account newly crossed the 30-request threshold since the last tick.
  if (options.activeSince !== undefined) {
    const lastTick = await store.lowCacheTickAt();
    // No tick yet, or the last one was last week: run the query on this week's first tick.
    const firstThisWeek = lastTick === null || lastTick < week;
    const due = await store.lowCacheTickDueSince({ weekFrom: week, weekTo: now + 1, since: firstThisWeek ? week : lastTick, force: firstThisWeek });
    if (!due) {
      await store.setLowCacheTickAt(now);
      return counts;
    }
  }
  // ENG-1180: the daily pass is bounded the same way as the tick — only accounts with a request
  // in the last 15 minutes are scanned by the heavy candidate query. The unbounded full-week
  // scan on the 01:00 UTC digest call was the 32.5 s CPU / exceededCpu that reset the Directory
  // DO and overloaded every queued caller at 01:01 UTC on 30 Dec (2 s for the bounded tick
  // query on the same data). An account that crossed 30 and then went quiet is judged on the
  // tick that runs next to a new crossing (ENG-1179 gate) or by a later day's pass; the
  // low-cache warning is a nudge, not an enforcement (ENG-676), so up to a day late is the
  // accepted trade.
  const passActiveSince = options.activeSince ?? (options.daily === true ? now - LOW_CACHE_TICK_ACTIVE_MS : undefined);
  const candidates = await store.lowCacheCandidates({
    weekFrom: week,
    weekTo: now + 1,
    cooldownDay: Math.floor(now / DAY_MS) - C1_COOLDOWN_DAYS,
    period: String(week),
    models: LOW_CACHE_MODELS,
    adminIds: [...config.adminGithubIds],
    includeAdmins: config.userEmailsToAdmins,
    minRequests: C1_MIN_REQUESTS,
    ...(passActiveSince === undefined ? {} : { activeSince: passActiveSince }),
  });
  if (options.activeSince !== undefined) await store.setLowCacheTickAt(now);
  counts.candidates = candidates.length;
  if (candidates.length === 0) return counts;
  const key = await unsubscribeKey(config);
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  // Every candidate is checked against its own plan: the daily email max is enforced by the
  // claim's budget, so slicing here could let a run of out-of-scope plans hide eligible ones.
  for (const candidate of candidates) {
    // ENG-676: one check row per account the query returned, whatever the outcome. The windows
    // are the newest two 10-request blocks (the last complete pair at the top of the list); a
    // window with no prompt tokens (an incomplete block) has no share, so it is null.
    const check = {
      index: candidate.requests,
      w1: lowCacheWindowShare(candidate.windows[candidate.windows.length - 1]),
      w2: lowCacheWindowShare(candidate.windows[candidate.windows.length - 2]),
    };
    let sent = false;
    try {
      // ENG-676: free_tip and c1_low_cache are the same copy, so never both in one week.
      if (await store.freeTipSince(candidate.githubId, week)) {
        counts.skipped += 1;
      } else {
        const planFor = await lowCachePlanFor(env, config, candidate.githubId, now);
        if (planFor === undefined) {
          counts.notCovered += 1;
        } else {
          const usage = { promptTokens: candidate.promptTokens, cachedTokens: candidate.cachedTokens, completionTokens: candidate.completionTokens, days: candidate.days, requests: candidate.requests, windows: candidate.windows, models: candidate.models };
          const budget = lowCacheBudgetFor({ plan: planFor.plan, state: planFor.state, usage, config, daysLeft });
          if (!budget.due) {
            counts.notDue += 1;
          } else {
            const share = cacheShare(candidate.promptTokens, candidate.cachedTokens)!;
            // ENG-665: no holdout, every account is emailed while the warning is Sina's early alarm.
            const variant = await lowCacheVariant(candidate.githubId, false);
            const assigned = {
              variant,
              cacheShare: Math.round(share * 10_000) / 10_000,
              budgetUsedPct: budget.budgetCounted > 0 ? Math.round((budget.usedCounted / budget.budgetCounted) * 1000) / 10 : 0,
            };
            if (variant === "control") {
              // Assigned but never emailed: the control arm's rows are the holdout's denominator.
              await store.funnelEventOnce({ id: `c1_assigned:${candidate.githubId}`, at: now, event: "c1_assigned", account: candidate.githubId, props: assigned });
            } else {
              const outcome = await deliverUserEmail({
                store: store as unknown as UserEmailStore,
                routes,
                config,
                unsubscribeKey: key,
                base: config.publicUrl ?? EMAIL_STOP_BASE,
                kind: "c1_low_cache",
                githubId: candidate.githubId,
                period: String(week),
                now,
                ...(candidate.retry ? { retry: true } : {}),
                cooldownDays: C1_COOLDOWN_DAYS,
                lowCache: { cache: cachePercentText(share), x: burnText(burnMultiple(candidate.promptTokens, candidate.cachedTokens, config.cachedTokenWeight)) },
              });
              outcomes.push(outcome);
              counts[outcome] += 1;
              sent = outcome === "sent";
              // Assigned once: only a send (or the control) writes the assignment, so a claim refused
              // by the day's budget or another email can still be emailed tomorrow.
              if (sent) {
                await store.funnelEventOnce({ id: `c1_assigned:${candidate.githubId}`, at: now, event: "c1_assigned", account: candidate.githubId, props: assigned });
                await store.funnelEvent({ id: `c1_sent:${candidate.githubId}`, at: now, event: "c1_sent", account: candidate.githubId, props: { variant: "email" } });
              }
              if (outcome !== "skipped" && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
            }
          }
        }
      }
    } catch (error) {
      counts.failed += 1;
      console.error("user emails (c1_low_cache): candidate failed", error instanceof Error ? error.name : "error");
    }
    // ENG-676: the check row, one per evaluation. Never let a failed write break the run: a lost
    // check is better than a lost email.
    try {
      await store.funnelEvent({ id: `low_cache_check:${candidate.githubId}:${now}`, at: now, event: "low_cache_check", account: candidate.githubId, props: { ...check, sent } });
    } catch (error) {
      console.error("user emails (c1_low_cache): check not recorded", error instanceof Error ? error.name : "error");
    }
  }
  logUserEmails("c1_low_cache", outcomes);
  return counts;
}

/** A cache share from raw counts: cachedTokens / promptTokens, null when there were no prompt tokens. */
function shareOf(totals: { promptTokens: number; cachedTokens: number }): number | null {
  return totals.promptTokens > 0 ? Math.round((totals.cachedTokens / totals.promptTokens) * 10_000) / 10_000 : null;
}

/**
 * GET /admin/low-cache/report?week=<ISO date>: how the c1_low_cache emails of one week (default
 * this week) did, so the early warning can be judged 7 days after it first sent (Sina 15 Dec:
 * "lets try and measure it so we can re-evaluate in a week after it goes live"). Read-only: it
 * reads user_emails and the request log and writes nothing. Per account: the cache share of the
 * 10 requests before the send, of the first 10 and first 20 after it, and of the week up to the
 * send and to the week's end. `improved` is after10Share - beforeShare >= 0.10; endedBelow90 /
 * endedBelow80 are weekEndShare under 0.90 / 0.80; noRequestsAfter is a null after10Share.
 */
async function adminLowCacheReport(c: Ctx, now: number): Promise<Response> {
  const raw = c.url.searchParams.get("week");
  const parsed = raw === null || raw === "" ? now : Date.parse(raw);
  if (!Number.isFinite(parsed)) return apiError(400, "invalid_request", "Use ?week=<ISO date>, e.g. 2026-12-14.");
  const week = weekStart(parsed);
  const end = weekEnd(week);
  const store = directory(c);
  // The early alarm sends as free_tip from 15 Dec (Ash: c1_low_cache stops sending); earlier weeks
  // sent as c1_low_cache, so both kinds count.
  const sends = await store.lowCacheSends(String(week));
  const accounts: Array<{
    githubId: number;
    kind: string;
    sentAt: string;
    beforeShare: number | null;
    after10Share: number | null;
    after20Share: number | null;
    weekShareAtSend: number | null;
    weekEndShare: number | null;
    improved: boolean;
    endedBelow90: boolean;
    endedBelow80: boolean;
  }> = [];
  for (const send of sends) {
    const stats = await store.lowCacheReportFor({ githubId: send.githubId, sentAt: send.sentAt, weekStart: week, weekEnd: end });
    const sum = (rows: Array<{ promptTokens: number; cachedTokens: number }>) => rows.reduce((acc, row) => ({ promptTokens: acc.promptTokens + row.promptTokens, cachedTokens: acc.cachedTokens + row.cachedTokens }), { promptTokens: 0, cachedTokens: 0 });
    const beforeShare = shareOf(sum(stats.before));
    const after10Share = shareOf(sum(stats.after10));
    const after20Share = shareOf(sum(stats.after20));
    const weekShareAtSend = shareOf(stats.week);
    const weekEndShare = shareOf(stats.weekEnd);
    accounts.push({
      githubId: send.githubId,
      kind: send.kind,
      sentAt: new Date(send.sentAt).toISOString(),
      beforeShare,
      after10Share,
      after20Share,
      weekShareAtSend,
      weekEndShare,
      improved: after10Share !== null && beforeShare !== null && after10Share - beforeShare >= 0.1,
      endedBelow90: weekEndShare !== null && weekEndShare < 0.9,
      endedBelow80: weekEndShare !== null && weekEndShare < 0.8,
    });
  }
  return json({
    week: new Date(week).toISOString(),
    sends: accounts.length,
    accounts,
    summary: {
      sends: accounts.length,
      improvedAtLeast10Pct: accounts.filter((account) => account.improved).length,
      endedBelow90: accounts.filter((account) => account.endedBelow90).length,
      endedBelow80: accounts.filter((account) => account.endedBelow80).length,
      noRequestsAfter: accounts.filter((account) => account.after10Share === null).length,
    },
  });
}

/**
 * GET /admin/emails/low-cache: a dry run of C1. Sends nothing and records nothing: who would
 * get the email today (`emailCount`), who is in the control arm (`controlCount`), and every
 * eligible account with its cache share, cache-miss cost and budget use. Works while the flag is
 * off, which is how it is checked before Sina approves the copy.
 */
async function adminLowCachePreview(c: Ctx, config: FreeConfig): Promise<Response> {
  const now = c.now();
  const week = weekStart(now);
  const daysLeft = Math.floor((weekEnd(now) - now) / DAY_MS);
  const rows = daysLeft < C1_MIN_DAYS_LEFT ? [] : await directory(c).lowCacheCandidates({
    weekFrom: week,
    weekTo: now + 1,
    cooldownDay: Math.floor(now / DAY_MS) - C1_COOLDOWN_DAYS,
    period: String(week),
    models: LOW_CACHE_MODELS,
    adminIds: [...config.adminGithubIds],
    includeAdmins: config.userEmailsToAdmins,
  });
  const candidates: Array<{ githubId: number; login: string; plan: string; variant: string; cacheSharePct: number; cacheMissCounted: number; budgetCounted: number; budgetUsedPct: number }> = [];
  for (const row of rows) {
    const planFor = await lowCachePlanFor(c.env, config, row.githubId, now);
    if (planFor === undefined) continue;
    const usage = { promptTokens: row.promptTokens, cachedTokens: row.cachedTokens, completionTokens: row.completionTokens, days: row.days, requests: row.requests, windows: row.windows, models: row.models };
    const budget = lowCacheBudgetFor({ plan: planFor.plan, state: planFor.state, usage, config, daysLeft });
    if (!budget.due) continue;
    const share = cacheShare(row.promptTokens, row.cachedTokens)!;
    const freeBudget = planFor.plan === "free" ? lowCacheFreeBudget(usage, config) : undefined;
    candidates.push({
      githubId: row.githubId,
      login: row.login,
      plan: planFor.plan,
      variant: await lowCacheVariant(row.githubId, false),
      cacheSharePct: Math.round(share * 10_000) / 100,
      cacheMissCounted: Math.round(freeBudget?.cacheMiss ?? cacheMissCounted(row.promptTokens, row.cachedTokens, config.cachedTokenWeight)),
      budgetCounted: budget.budgetCounted,
      budgetUsedPct: budget.budgetCounted > 0 ? Math.round((budget.usedCounted / budget.budgetCounted) * 1000) / 10 : 0,
    });
  }
  const email = candidates.filter((candidate) => candidate.variant === "email");
  return json({
    on: config.lowCacheWarning,
    emailsOn: config.userEmails,
    week: isoDay(week),
    daysLeft,
    conditions: { maxCacheShare: C1_MAX_CACHE_SHARE, minRequests: C1_MIN_REQUESTS, windowRequests: C1_MIN_WINDOW_REQUESTS, minDays: C1_MIN_DAYS, minDaysLeft: C1_MIN_DAYS_LEFT, cooldownDays: C1_COOLDOWN_DAYS },
    count: candidates.length,
    emailCount: email.length,
    controlCount: candidates.length - email.length,
    candidates,
  });
}

/**
 * GET /admin/emails/weekly-reset: a dry run of this week's weekly_reset. Sends nothing and
 * records nothing: who would still get it this week (`count`, of them `belowFull`), who is
 * skipped and why, what already went this week, and 3 rendered samples (with the calling admin's
 * own stop link). Works while the settings are off.
 */
async function adminWeeklyResetPreview(c: Ctx, config: FreeConfig, adminId: number): Promise<Response> {
  const now = c.now();
  const week = weekStart(now);
  const policy = policyOf(config);
  const unsubscribeUrl = await stopUrl(config.publicUrl ?? EMAIL_STOP_BASE, await unsubscribeKey(config), adminId);
  const skipped: Record<WeeklyResetSkip, number> = { trial: 0, pro: 0, no_allowance: 0, not_active: 0 };
  const samples: Array<{ githubId: number; login: string; tokens: number; belowFull: boolean; subject: string; body: string }> = [];
  let count = 0;
  let belowFull = 0;
  let after = 0;
  for (;;) {
    const page = await directory(c).weeklyResetCandidates({ now, after, limit: WEEKLY_RESET_PAGE, policy, adminIds: [...c.config.adminGithubIds], includeAdmins: config.userEmailsToAdmins });
    if (page.last === null) break;
    for (const candidate of page.people) {
      const tokens = await weeklyResetFor(c.env, config, candidate, now);
      if (typeof tokens !== "number") {
        skipped[tokens]++;
        continue;
      }
      count++;
      const below = tokens < config.weeklyTokens;
      if (below) belowFull++;
      if (samples.length < 3) {
        const email = renderUserEmail("weekly_reset", { resets: resetsText(weekEnd(now)), unsubscribeUrl, weeklyReset: weeklyResetValues(config, candidate, tokens) });
        samples.push({ githubId: candidate.githubId, login: candidate.login, tokens, belowFull: below, subject: email.subject, body: email.body });
      }
    }
    after = page.last;
  }
  const thisWeek = (await directory(c).weeklyResetCounts(week, week))[0] ?? { sent: 0, failed: 0 };
  return json({
    week: isoDay(week),
    firstWeek: isoDay(WEEKLY_RESET_FIRST_WEEK),
    on: config.weeklyResetEmail,
    emailsOn: config.userEmails,
    provider: userEmailVia(c)?.provider ?? null,
    fullTokens: config.weeklyTokens,
    count,
    belowFull,
    skipped,
    alreadyThisWeek: { sent: thisWeek.sent, failed: thisWeek.failed },
    samples,
  });
}

/**
 * GET /email/stop?u=<github id>&t=<hmac>: a page with one button. POST (the button, or a mail
 * app's one-click List-Unsubscribe-Post) stops every email to users for that person. The HMAC
 * uses the token signing key, so a link can't be made for someone else.
 */
async function emailStop(c: Ctx, method: string): Promise<Response> {
  const raw = c.url.searchParams.get("u") ?? "";
  const githubId = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : NaN;
  const token = c.url.searchParams.get("t") ?? "";
  if (!Number.isSafeInteger(githubId) || !(await verifyStopToken(await unsubscribeVerifyKeys(c.config), githubId, token))) {
    return donePage("Link not valid", "This link isn't valid. Use the link at the bottom of the email.", 400);
  }
  if (method === "GET") return emailStopPage(`/email/stop?u=${githubId}&t=${encodeURIComponent(token)}`);
  await directory(c).setEmailStop(githubId, c.now());
  return donePage("Emails stopped", "You won't get these emails from dl again. You can close this tab.");
}

// ─── Sign-in: the CLI side ──────────────────────────────────────────────────

async function deviceCode(c: Ctx): Promise<Response> {
  if (await isPaused(c)) return pausedError();
  const retry = await limited(c, `device:ip:${c.ipNet}`, LIMITS.deviceCodeIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const deviceId = typeof body.device_id === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(body.device_id) ? body.device_id : null;
  const referralCode = normalizeReferralCode(body.referral_code) ?? null;
  // ENG-889: the install script's id, which joins this sign-in to the install (from DL_INSTALL_ID).
  const installId = cleanInstallId(body.install_id) ?? null;
  // ENG-988: the first-party visitor id the install command carried (DL_VISITOR_ID), kept on the code.
  const visitorId = cleanVisitorId(body.visitor_id) ?? undefined;
  const issued = await auth(c).issueDeviceCode({ clientDeviceId: deviceId, referralCode, installId, ...(visitorId ? { visitorId } : {}), now: c.now() });
  const verificationUri = `${c.base}/device`;
  return json({
    device_code: issued.deviceCode,
    user_code: issued.userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(issued.userCode)}`,
    interval: issued.interval,
    expires_in: Math.round((issued.expiresAt - c.now()) / 1000),
  });
}

const POLL_MESSAGES = {
  pending: ["authorization_pending", "Waiting for you to finish signing in in the browser."],
  slow_down: ["slow_down", "Polling too fast; wait longer between polls."],
  expired: ["expired_token", "The sign-in code expired. Start again."],
  denied: ["access_denied", "Sign-in was cancelled or refused."],
  not_invited: ["not_invited", "This GitHub account isn't on the free tier yet: it needs an invite code, or the current cohort is full."],
} as const;

async function deviceToken(c: Ctx): Promise<Response> {
  const retry = await limited(c, `poll:ip:${c.ipNet}`, LIMITS.pollIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = await readJson(c);
  const code = body?.device_code;
  if (typeof code !== "string" || !code) return apiError(400, "invalid_request", "Send {device_code}.");
  const result = await auth(c).poll(code, c.now());
  if (result.status === "approved") return tokenResponse(c, result, result.refreshToken, result.family);
  const reason = "reason" in result ? result.reason : undefined;
  // Each refusal has its own code; the message is the one the browser page showed.
  if ((result.status === "not_invited" || result.status === "denied") && isSignInRefusal(reason)) {
    const { config } = await runtime(c);
    return apiError(400, reason, signInRefusal(reason, config.minGithubAccountAgeDays).message, { reason });
  }
  if (result.status === "denied" && reason === "service_paused") return apiError(400, "service_paused", PAUSED_MESSAGE, { reason: "paused" });
  if (result.status === "denied" && reason === "blocked") return apiError(403, "blocked", BLOCKED_MESSAGE, { reason: "blocked" });
  const [errorCode, message] = POLL_MESSAGES[result.status];
  const detail = result.status === "denied" && reason === "device_taken" ? DEVICE_TAKEN_MESSAGE : undefined;
  return apiError(400, errorCode, detail ?? message, {
    ...(result.status === "slow_down" ? { interval: result.interval } : {}),
    ...("reason" in result && result.reason ? { reason: result.reason } : {}),
  });
}

async function refresh(c: Ctx): Promise<Response> {
  const retry = await limited(c, `refresh:ip:${c.ipNet}`, LIMITS.refreshIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = await readJson(c);
  const token = body?.refresh_token;
  const invalid = () => apiError(401, "invalid_grant", "The refresh token is invalid, expired or already used. Sign in again.");
  if (typeof token !== "string" || !token) return invalid();
  // A blocked account's refresh token stays unused (no rotation), so an unblock lets it work again.
  const family = await auth(c).familyOf(token);
  if (family && (await directory(c).getPerson(family.githubId))?.status === "blocked") return blockedError();
  const rotated = await auth(c).rotate(token, c.now(), { reportReuse: true });
  if (!rotated) return invalid();
  if ("reused" in rotated) {
    // ENG-1064: a rotated token presented again is a replay; rotate() deleted the family, and the
    // family's live access tokens and harness keys end with it.
    await account(c, rotated.githubId).revokeSessions({ sids: [rotated.family], until: c.now() + REVOKED_SESSION_TTL_MS, now: c.now() });
    return invalid();
  }
  return tokenResponse(c, rotated, rotated.refreshToken, rotated.family);
}

/**
 * Sign-out. Ends the caller's sign-in session: the access token's (when sent as the bearer)
 * and the refresh token's (when sent in the body), which must be the same person's. Refresh
 * then fails, and the session's access tokens stop working at once. Unknown refresh tokens are
 * not an error (RFC 7009 §2.2), so a retried sign-out succeeds.
 */
async function revoke(c: Ctx): Promise<Response> {
  const retry = await limited(c, `refresh:ip:${c.ipNet}`, LIMITS.refreshIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const refreshToken = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined;
  let caller: Caller | undefined;
  if (c.request.headers.has("authorization")) {
    const authenticated = await authenticate(c);
    if (authenticated instanceof Response) {
      if (!refreshToken) return authenticated;
    } else {
      caller = authenticated;
    }
  }
  if (!caller && !refreshToken) return apiError(400, "invalid_request", "Send the access token as the bearer, {refresh_token}, or both.");
  const sessions = new Set<string>();
  let githubId = caller?.githubId;
  if (caller?.sid) sessions.add(caller.sid);
  if (refreshToken) {
    const found = await auth(c).familyOf(refreshToken);
    if (found && (githubId === undefined || found.githubId === githubId)) {
      sessions.add(found.family);
      githubId = found.githubId;
    }
  }
  const sids = [...sessions];
  if (sids.length > 0 && githubId !== undefined) {
    await auth(c).revokeFamilies(sids);
    await account(c, githubId).revokeSessions({ sids, until: c.now() + REVOKED_SESSION_TTL_MS, now: c.now() });
  }
  return json({ revoked: true, sessions: sids.length });
}

// ─── Server keys ────────────────────────────────────────────────────────────

const KEY_NAME = /^[\x20-\x7e]{1,64}$/;
/** API keys (dl_sk_) an account on the Free plan or a trial may hold: one per tool and machine (cli-login makes one each). */
export const UNPAID_KEYS_MAX = 10;
/**
 * The same for an account on a paid plan: room for one key per client workspace as well. Every key
 * draws on the account's one budget, so more keys never means more usage.
 */
export const PAID_KEYS_MAX = 100;

/** How many API keys (dl_sk_) the account may hold now, or null when it has no plan or trial. */
export async function planKeysMax(c: Ctx, accountNumber: number, config: Pick<FreeConfig, "toolKeysMax">): Promise<number | null> {
  const person = account(c, accountNumber);
  if ((await person.paidPlan(c.now())) !== null) return Math.max(config.toolKeysMax, PAID_KEYS_MAX);
  return (await person.trialAccess(c.now())) ? Math.max(config.toolKeysMax, UNPAID_KEYS_MAX) : null;
}

export function keyView(key: ServerKeyView) {
  return {
    id: key.id,
    name: key.name,
    kind: key.kind,
    createdAt: new Date(key.createdAt).toISOString(),
    lastUsedAt: key.lastUsedAt === null ? null : new Date(key.lastUsedAt).toISOString(),
    /** A tool key's last tool ("cursor", "opencode"…, tool-keys.ts), null for a server key or one never used. */
    lastTool: key.lastTool,
    /** ENG-942: this key's weekly real-token limit; null when unset. */
    weeklyLimit: key.weeklyLimit,
  };
}

/**
 * Who may create and use server keys: admins, people whose level an admin set (a grant from the
 * Tools tab, an answered /request, a pre-grant), and Pro subscribers. A key spends free tokens
 * with no dl session behind it, so for everyone else it is by request.
 */
async function serverKeysAllowed(c: Ctx, githubId: number, stored: PersonRow | undefined): Promise<boolean> {
  if (c.config.adminGithubIds.has(githubId) || stored?.level_reason === "admin") return true;
  return (await account(c, githubId).plan(c.now())) === "pro";
}

function serverKeysUnavailable(): Response {
  return apiError(403, "server_keys_unavailable", SERVER_KEYS_UNAVAILABLE_MESSAGE);
}

/**
 * Whether an account may make a tool key (tool-keys.ts): in good standing, the people the sign-up
 * checks gave free tokens to. Admins and Pro always; else not blocked (an active account; the
 * account object refuses suspended and blocked ones too) and not below the bar with no free
 * tokens, the way `chat` reads it.
 */
async function toolKeysAllowed(c: Ctx, githubId: number, stored: PersonRow | undefined): Promise<boolean> {
  if (c.config.adminGithubIds.has(githubId)) return true;
  if (!stored || stored.status !== "active") return false;
  if ((await account(c, githubId).plan(c.now())) === "pro") return true;
  const gate = await runtime(c);
  if (!gate.person || gate.person.blocked) return false;
  const level = servedLevel(gate.person.level ?? "full", gate.config);
  const trial = onTrial(gate.config, githubId, gate.person.admittedAt);
  const limits = allocated(gate.config, limitsFor(gate.config, gate.person.bonusTokens, level, gate.person.batchFlagged === true, trial, gate.person.trialBonusTokens), githubId, gate.person, c.now());
  return !(limits.level === "starter" && (limits.levelTokens ?? 0) <= 0);
}

/**
 * POST/GET /v1/keys and DELETE /v1/keys/:id. Managing keys takes a signed-in access token, not a
 * key. Anyone may list and revoke their keys; creating a server key needs `serverKeysAllowed`,
 * a tool key (`{kind: "tool"}`) `toolKeysAllowed` and the `toolKeys` setting on.
 *
 * ENG-883: two key-authenticated self-service routes so `dl logout` can revoke the key on this
 * machine and `dl api-key revoke-all` works from the CLI: DELETE /v1/keys/self (the calling key
 * only) and DELETE /v1/keys (every key on the account). A key still can't list, create or
 * revoke-by-id anything; those stay access-token only.
 */
async function keys(c: Ctx, rest: string, method: string): Promise<Response> {
  const selfRevoke = rest === "self" && method === "DELETE";
  const revokeAll = rest === "" && method === "DELETE";
  const identity = await authenticate(c, selfRevoke || revokeAll ? { keys: true, ungrantedKeys: true, toolKeys: true } : {});
  if (identity instanceof Response) return identity;
  const viaKey = identity.via === "key";
  if (viaKey && !selfRevoke && !revokeAll) return apiError(401, "invalid_token", "API keys can't manage keys.");
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const person = account(c, identity.githubId);
  // Before any runtime(c): it is read once per request, with the caller's state (toolKeysAllowed).
  c.callerId = identity.githubId;

  if (selfRevoke) {
    if (!viaKey || !identity.keyId || !identity.keyKind) return apiError(401, "invalid_token", "Only an API key can revoke itself. Sign in to manage keys.");
    if (!(await person.revokeKey(identity.keyId, identity.keyKind))) return apiError(404, "key_not_found", "This key is no longer on the account.");
    return json({ id: identity.keyId, revoked: true });
  }
  if (revokeAll) {
    return json({ revoked: await person.revokeAllKeys() });
  }
  if (rest === "" && method === "GET") {
    const { config } = await runtime(c);
    return json({ keys: (await person.listKeys()).map(keyView), max: MAX_SERVER_KEYS, maxToolKeys: config.toolKeysMax, toolKeys: config.toolKeys });
  }
  if (rest === "" && method === "POST") {
    const body = await readJson(c);
    const kind = body?.kind === undefined ? "server" : body.kind;
    if (kind !== "server" && kind !== "tool") return apiError(400, "invalid_request", 'Send {name, kind?}: kind is "server" (the default) or "tool".');
    return createKey(c, identity.githubId, body?.name, kind, "dl api-key revoke ID");
  }
  if (/^[a-z0-9]{12}$/.test(rest) && method === "DELETE") {
    if (!(await person.revokeKey(rest))) return apiError(404, "key_not_found", "No key with that id on this account.");
    return json({ id: rest, revoked: true });
  }
  return apiError(404, "not_found", `${method} /v1/keys/${rest} isn't a route.`);
}

/**
 * Makes a key of one kind for an account, with every check POST /v1/keys has (POST /web/keys
 * makes tool keys the same way): the name, who may make one (`toolKeysAllowed` and the `toolKeys`
 * setting for a tool key, `serverKeysAllowed` for a server key), the per-kind limit, the
 * account's state. `revokeHint`: how to revoke one, for the limit's message.
 */
export async function createKey(c: Ctx, githubId: number, rawName: unknown, kind: KeyKind, revokeHint: string, format: KeyFormat = "dlk", rawWeeklyLimit?: unknown, cliIssuance?: { beforeCreate: () => void }): Promise<Response> {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!KEY_NAME.test(name)) return apiError(400, "invalid_request", kind === "tool" || kind === "management" ? "Send {name}: 1 to 64 printable characters, e.g. the tool's name." : "Send {name}: 1 to 64 printable characters, e.g. the server's hostname.");
  let weeklyLimit: number | null = null;
  if (kind === "management" && rawWeeklyLimit !== undefined && rawWeeklyLimit !== null) {
    return apiError(400, "invalid_request", "Management keys can't have a weekly limit; they never serve inference.");
  }
  if (rawWeeklyLimit !== undefined && rawWeeklyLimit !== null) {
    if (typeof rawWeeklyLimit !== "number" || !Number.isSafeInteger(rawWeeklyLimit) || rawWeeklyLimit <= 0) {
      return apiError(400, "invalid_request", "Send {weeklyLimit}: a positive whole number of tokens, or null for no limit.");
    }
    weeklyLimit = rawWeeklyLimit;
  }
  const person = account(c, githubId);
  const stored = await directory(c).getPerson(githubId);
  let max = MAX_SERVER_KEYS;
  if (kind === "tool" || kind === "management") {
    const { config } = await runtime(c);
    // A dl.new plan's keys (dl_sk_) aren't held to the free tier's tool key switch and checks.
    // ... nor are an open no-card trial's (trials.ts). Management keys (ENG-970) follow the same
    // eligibility as dl_sk_ tool keys.
    const planMax = format === "dl_sk" || kind === "management" ? await planKeysMax(c, githubId, config) : null;
    const paid = planMax !== null;
    if (!paid && !config.toolKeys) return apiError(403, "tool_keys_off", TOOL_KEYS_OFF_MESSAGE);
    if (!paid && stored?.status === "active" && !(await toolKeysAllowed(c, githubId, stored))) return apiError(403, "tool_keys_unavailable", TOOL_KEYS_UNAVAILABLE_MESSAGE);
    max = kind === "management" ? MAX_MANAGEMENT_KEYS : (planMax ?? config.toolKeysMax);
  } else if (stored?.status === "active" && !(await serverKeysAllowed(c, githubId, stored))) {
    return serverKeysUnavailable();
  }
  // Internal CLI-only option, never taken from the request body. The callback distinguishes
  // preflight read errors (safe to retry) from an ambiguous key-creation RPC outcome.
  if (cliIssuance) {
    try {
      if (await person.cliKeyIssuanceVersion() !== 1) throw new Error("unsupported CLI issuance");
    } catch {
      return apiError(503, "login_upgrading", "Sign-in is temporarily unavailable while the service updates. Try again shortly.", { retryable: true });
    }
  }
  cliIssuance?.beforeCreate();
  const created = cliIssuance
    ? await person.createCliKey({ name, now: c.now(), max })
    : await person.createKey({ name, now: c.now(), kind, max, format, weeklyLimit });
  if (created.ok) {
    // The account object wrote the same funnel row; INSERT OR IGNORE keeps it one.
    await recordFunnel(c, { id: `key:${githubId}:${created.view.id}`, at: c.now(), event: "key_created", account: githubId, props: { via: kind } });
    return json({ ...keyView(created.view), key: created.key }, 201);
  }
  switch (created.code) {
    case "key_limit_reached":
      return kind === "management"
        ? apiError(409, "key_limit_reached", `This account already has ${MAX_MANAGEMENT_KEYS} management keys. Revoke one first.`, { max })
        : kind === "tool"
        ? apiError(409, "key_limit_reached", `This account already has ${max} API keys for other tools. Revoke one first (${revokeHint}).`, { max })
        : apiError(409, "key_limit_reached", `This account already has ${MAX_SERVER_KEYS} server keys. Revoke one first.`, { max: MAX_SERVER_KEYS });
    case "key_name_taken":
      return apiError(409, "key_name_taken", "This account already has a key with that name.");
    case "suspended":
      return apiError(403, "suspended", "This account is suspended from the free tier.");
    case "blocked":
      return blockedError();
    case "not_invited":
      return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  }
}

// ─── Sign-in: the browser side ──────────────────────────────────────────────

/** `?ref=<referral code>` is carried through the page to GitHub sign-in. */
async function devicePage(c: Ctx): Promise<Response> {
  const raw = c.url.searchParams.get("user_code");
  const ref = normalizeReferralCode(c.url.searchParams.get("ref") ?? undefined);
  if (!raw) return enterCodePage(undefined, ref);
  const userCode = normalizeUserCode(raw);
  const throttled = await devicePageLimited(c);
  if (throttled) return throttled;
  const found = userCode ? await auth(c).lookup(userCode, c.now()) : undefined;
  if (!userCode || !found) return enterCodePage("That code is unknown or has expired. Start sign-in again in your terminal.", ref);
  if (found.status !== "pending") return donePage("Code already used", "This code was already used. Start sign-in again in your terminal if you need to.", 409);
  // ENG-410: the confirm page hands this browser a grant for this one code; its form spends it.
  const grant = await auth(c).beginConfirm(userCode, c.now(), DEVICE_CONFIRM_TTL_MS);
  if (!grant) return enterCodePage("That code is unknown or has expired. Start sign-in again in your terminal.", ref);
  const response = confirmPage(userCode, ref, codeAge(found.createdAt, c.now()));
  response.headers.append("set-cookie", `${CONFIRM_COOKIE}=${grant}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${DEVICE_CONFIRM_TTL_MS / 1000}`);
  return response;
}

/**
 * The browser steps that look up or act on a user code (/device with a code, /device/authorize,
 * /device/deny) share one per-network bucket, so codes can't be guessed or cancelled in bulk.
 */
async function devicePageLimited(c: Ctx): Promise<Response | undefined> {
  const retry = await limited(c, `devicepage:ip:${c.ipNet}`, LIMITS.devicePageIp);
  if (retry === undefined) return undefined;
  const response = donePage("Too many attempts", `Too many sign-in codes from this network. Try again in ${Math.ceil(retry / 60)} minutes.`, 429);
  response.headers.set("retry-after", String(retry));
  return response;
}

/**
 * POST /device/authorize (ENG-410): the confirm page's form. It must come from this site and
 * carry the grant cookie that page set; the code must be the page's (`beginOAuth` checks the
 * grant against it). Without either, nothing signs in.
 */
async function deviceAuthorize(c: Ctx): Promise<Response> {
  if (!sameSiteForm(c, CONFIRM_COOKIE)) return donePage("Not confirmed", "Start sign-in from the confirm page your terminal opened.", 403);
  const throttled = await devicePageLimited(c);
  if (throttled) return throttled;
  const form = await readForm(c);
  const userCode = normalizeUserCode(form.get("user_code") ?? c.url.searchParams.get("user_code") ?? "");
  if (await isPaused(c)) {
    // Tell the waiting terminal too, instead of letting its code run out.
    if (userCode) await auth(c).deny(userCode, c.now(), "service_paused");
    await countRefusal(c, "signin_paused");
    return donePage("Paused", PAUSED_MESSAGE, 503);
  }
  const grant = readCookie(c.request, CONFIRM_COOKIE);
  if (!grant) return donePage("Confirm sign-in first", "Open the link from your terminal, then press Continue with GitHub on that page.", 403);
  const ref = normalizeReferralCode(form.get("ref") ?? undefined);
  const begun = userCode ? await auth(c).beginOAuth(userCode, c.now(), ref, grant) : undefined;
  if (!begun) return enterCodePage("That code is unknown, used or expired. Start sign-in again in your terminal.");
  return toGitHub(c, begun);
}

/** The redirect to GitHub for a device code's round trip, with the cookie that binds it to this browser. */
function toGitHub(c: Ctx, begun: { state: string; browser: string }): Response {
  // `user:email` (read-only) prefills the contact email the next step asks for.
  const location = githubAuthorizeUrl({ clientId: c.config.githubClientId }, `${c.base}/device/callback`, begun.state, SIGN_IN_SCOPE);
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "set-cookie": `${OAUTH_COOKIE}=${begun.browser}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

export function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

/**
 * The registered callback, shared by device sign-in and admin dashboard sign-in. The state's
 * stored purpose picks the flow (an unknown state goes to the device flow, which refuses it);
 * each flow then claims the state for its own purpose only, with its own browser cookie.
 */
async function oauthCallback(c: Ctx): Promise<Response> {
  const state = c.url.searchParams.get("state");
  const purpose = state ? await auth(c).oauthPurpose(state, c.now()) : undefined;
  if (purpose === "account") return githubCallback(c);
  return purpose === "admin" ? adminCallback(c, CALLBACK_PATH) : deviceCallback(c);
}

async function deviceCallback(c: Ctx): Promise<Response> {
  const state = c.url.searchParams.get("state");
  const browser = readCookie(c.request, OAUTH_COOKIE);
  const claimed = state && browser ? await auth(c).claimOAuthState(state, browser, c.now()) : undefined;
  if (!claimed) return donePage("Sign-in expired", "This sign-in link is invalid, used or expired. Start again from your terminal.", 400);

  if (c.url.searchParams.get("error")) {
    await auth(c).decide(claimed.deviceRef, "denied", undefined, c.now());
    return donePage("Sign-in cancelled", "GitHub sign-in was cancelled. You can close this tab.");
  }
  const code = c.url.searchParams.get("code");
  const signIn = code
    ? await githubSignInFromCode(
        { clientId: c.config.githubClientId, clientSecret: c.config.githubClientSecret },
        code,
        `${c.base}/device/callback`,
        c.fetch,
        GITHUB_USER_AGENT,
      )
    : undefined;
  if (!signIn) return donePage("GitHub sign-in failed", "GitHub didn't confirm who you are. Open the link from your terminal and try again.", 502);
  const { user } = signIn;

  const identity: Identity = { githubId: user.id, login: user.login };
  const read = await readSignals(c, user, signIn.accessToken);
  // An admin gave this account free tokens before it signed up (grant.ts): Full, the admin's choice.
  const level: SignInLevel = (await directory(c).hasPregrant(user.id)) ? { ...read, level: "full", levelReason: "admin" } : read;
  const person = await directory(c).getPerson(user.id);
  // ENG-410: a successful GitHub sign-in approves nothing by itself. The person approves this
  // terminal on a page that names the account and the code (POST /device/consent); until then
  // the terminal's poll stays pending. Free-plan eligibility and the contact email are read here
  // (they need this sign-in's token) and carried with the ticket to the approval.
  const { config: signInConfig } = await runtime(c);
  const freePlan = person === undefined && signInConfig.freePlanDeviceSignIn && freePlanOn(signInConfig) && !c.config.adminGithubIds.has(user.id);
  // The free-plan branch reads the email first; the details branch then applies after consent.
  // `githubPrimaryEmail` is undefined when GitHub has no verified email, so `!freeEmail` must
  // send that case to the details step: otherwise `context.detailsEmail` stays undefined and
  // finishDeviceSignIn admits the account with no contact email and no email validation.
  // ENG-1138: the GitHub primary verified email this sign-in came with, read once and recorded on
  // a new account (finishDeviceSignIn), so email-code and Google sign-ins can find a GitHub-made
  // account. Kept apart from the contact email the person may type at the details step.
  const verifiedEmail = await githubPrimaryEmail(signIn.accessToken, c.fetch, GITHUB_USER_AGENT, GITHUB_CHECK_TIMEOUT_MS);
  const freeEmail = freePlan ? verifiedEmail : null;
  const details = !freeEmail && person?.status !== "blocked" && (!person?.email || effectiveLevel(person, level) !== "full");
  const context: SignInContext = { level, ...(verifiedEmail ? { verifiedEmail } : {}) };
  if (freeEmail) context.freePlan = { mail: freeEmail };
  if (details) {
    const email = person?.email ?? verifiedEmail;
    context.detailsEmail = email ?? null;
    context.updates = person?.email_updates === 1;
  }
  // A code /web/signin issued finished its sign-in here before ENG-410: the page started this
  // round trip itself, so it goes straight through the steps above (free plan / details /
  // invite / admission) with no terminal to confirm and no consent page. Only a
  // terminal-issued code waits for the browser-bound consent below.
  if (await auth(c).isWebSignIn(claimed.deviceRef)) return finishDeviceSignIn(c, claimed, identity, context);
  const ticket = await auth(c).issueConsent(claimed.deviceRef, browser, identity, JSON.stringify(context), c.now(), DEVICE_CONFIRM_TTL_MS);
  return consentPage(ticket, identity.login, claimed.userCode, claimed.clientDeviceId);
}

/** ENG-410: what the callback learned about this sign-in, carried with the consent ticket to the approval. */
interface SignInContext {
  level: SignInLevel;
  /** The Free plan branch's verified email, when it applies (else the details step follows consent). */
  freePlan?: { mail: string };
  /** The details step's prefill, when the step follows consent. */
  detailsEmail?: string | null;
  updates?: boolean;
  /** ENG-1138: the GitHub primary verified email this sign-in came with (recorded on a new account). */
  verifiedEmail?: string;
}

/**
 * ENG-410: after consent, the sign-in finishes here, exactly as the callback used to (free-plan
 * creation, the details step, invite, admission); only the approval waited for the consent POST.
 */
async function finishDeviceSignIn(c: Ctx, target: { deviceRef: string; clientDeviceId: string | null; referralCode: string | null }, identity: Identity, context: SignInContext): Promise<Response> {
  const { level, freePlan } = context;
  if (freePlan) {
    const email = freePlan.mail;
    const { config: signInConfig } = await runtime(c);
    const signupKey = await rateKey(c, `signup:ip:${c.ipNet}`);
    const signupLimit = { capacity: signInConfig.networkSignupsPerDay, perHour: signInConfig.networkSignupsPerDay / 24 };
    const signupsLeft = (await c.env.RATE_LIMITER.getByName(signupKey).check(signupKey, signupLimit, 1, c.now())).allowed;
    const accountAgeDays = level.signals?.accountAgeDays;
    // ENG-607: the link's first-touch campaign, kept as the account's touch too.
    const signupCampaign = await auth(c).webCampaign(target.deviceRef);
    // ENG-988: the first-party visitor id the web sign-in came with (/web/signin?...&vid=), kept on the account.
    const visitorId = (await auth(c).webVisitor(target.deviceRef)) ?? undefined;
    const started = await freePlanSignIn(c, {
      githubId: identity.githubId,
      login: identity.login,
      email,
      ...(context.verifiedEmail ? { githubVerifiedEmail: context.verifiedEmail } : {}),
      referralCode: target.referralCode ?? undefined,
      check: {
        trial: true,
        level: level.level,
        batchFlagged: level.batchFlagged === true,
        networkLimited: !signupsLeft && level.level !== "full",
        ...(accountAgeDays === undefined ? {} : { accountAgeDays }),
        ...(level.signals ? { signals: level.signals } : {}),
      },
      ...(signupCampaign ? { signupCampaign } : {}),
      ...(visitorId ? { visitorId } : {}),
    });
    if (started instanceof Response) {
      // freePlanSignIn already counted this refusal under the gate that fired (batch, network,
      // age, ...), client "web". Counting a second, generic row here made every Free refusal
      // show up twice in refusals_daily and turned not_full_level into a catch-all, so the
      // per-gate numbers couldn't be read (ENG-561).
      const body = (await started.clone().json().catch(() => undefined)) as { error?: { message?: string; reason?: string } } | undefined;
      await auth(c).decide(target.deviceRef, "denied", identity, c.now(), "free_plan_unavailable");
      return donePage("Can't start on the Free plan", body?.error?.message ?? FREE_PLAN_NOT_ELIGIBLE_MESSAGE, 403);
    }
    // ENG-607: a returning account keeps its first touch; this sign-in's campaign moves the last.
    // Attribution only: a touch write never fails the sign-in.
    if (!started.created) {
      try {
        await directory(c).noteTouches({ account: started.account, lastTouch: touchFromCampaign(signupCampaign, c.now()), now: c.now() });
      } catch (error) {
        console.error("touches: device sign-in", error instanceof Error ? error.name : "error");
      }
      // ENG-1138: an account made before its GitHub verified sign-up address was recorded gets it now.
      if (context.verifiedEmail) await directory(c).noteGithubVerifiedEmail(context.verifiedEmail, started.account, c.now());
    }
    await linkDeviceInstall(c, target.deviceRef, started.account);
    await auth(c).decide(target.deviceRef, "approved", identity, c.now());
    // A dl.new web sign-in: back to the page with a one-time code instead of "return to your terminal".
    const web = await auth(c).finishWebSignIn(target.deviceRef, identity, c.now());
    if (web) {
      await countWebStep(c, "signed_in");
      if (web.campaign) {
        await countCampaignStep(c, web.campaign, "signed_in");
        if (started.created) await countCampaignStep(c, web.campaign, "signed_up");
      }
      return new Response(null, {
        status: 303,
        headers: { location: `${web.returnUrl}#signin=${web.code}`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
      });
    }
    return signedInDonePage(`Signed in as ${identity.login}. Return to your terminal; you can close this tab.`);
  }
  // The details step: the contact email, asked once, and the level's line with an invite field
  // for a basic or Starter account. A returning Full account that already gave an email goes
  // straight through.
  if (context.detailsEmail !== undefined) {
    const person = await directory(c).getPerson(identity.githubId);
    const below = effectiveLevel(person, level) !== "full";
    const details: SignInDetails = { level };
    const issued = await auth(c).decide(target.deviceRef, "needs_details", identity, c.now(), undefined, JSON.stringify(details));
    const email = context.detailsEmail;
    return detailsPage(issued.ticket ?? "", identity.login, {
      ...(email ? { email } : {}),
      updates: context.updates === true,
      ...(below ? { starter: await levelDetails(c, person, level) } : {}),
    });
  }
  return admitAndFinish(c, target.deviceRef, target.clientDeviceId, identity, undefined, undefined, undefined, target.referralCode ?? undefined, level, { ...(context.verifiedEmail ? { githubVerifiedEmail: context.verifiedEmail } : {}) });
}

/**
 * POST /device/consent (ENG-410): the approval button after GitHub sign-in. It must come from
 * this site's consent page and carry that page's one-time ticket; `cancel` denies the code and
 * leaves it pending, waiting for its terminal to expire. Only an approval finishes the sign-in.
 */
async function deviceConsent(c: Ctx): Promise<Response> {
  if (!sameSiteForm(c, OAUTH_COOKIE)) return donePage("Not approved", "Approve the terminal from the page itself.", 403);
  const throttled = await devicePageLimited(c);
  if (throttled) return throttled;
  const form = await readForm(c);
  // The ticket is bound to the browser that did the GitHub round trip: this request must carry
  // that `__Host-dl_oauth` cookie, or the form does nothing (it stays unspent for the real one).
  const browser = readCookie(c.request, OAUTH_COOKIE);
  const ticket = form.get("ticket") ?? "";
  const fromThisBrowser = browser !== undefined && (await auth(c).consentBrowser(ticket, browser, c.now()));
  if (!fromThisBrowser || browser === undefined) return donePage("Not approved", "Approve the terminal from the browser that signed in to GitHub for it.", 403);
  // Approve or cancel both spend it: a cancel at this step is meant to stop the terminal, so the
  // ticket has done its job (the terminal still needs a new sign-in to try again).
  const found = await auth(c).claimConsent(ticket, browser, c.now());
  if (!found) return donePage("Sign-in expired", "This step expired. Start sign-in again in your terminal.", 400);
  const identity: Identity = { githubId: found.githubId, login: found.login };
  if (form.get("decision") !== "approve") {
    await auth(c).decide(found.deviceRef, "denied", identity, c.now());
    return donePage("Sign-in cancelled", "Nothing was signed in. You can close this tab.");
  }
  return finishDeviceSignIn(c, found, identity, parseSignInContext(found.details));
}

function parseSignInContext(raw: string | null): SignInContext {
  try {
    const parsed = JSON.parse(raw ?? "") as SignInContext;
    if (parsed && typeof parsed === "object" && parsed.level && (parsed.level.level === "full" || parsed.level.level === "basic" || parsed.level.level === "starter")) return parsed;
  } catch {
    // Fall through: an unreadable context is a plain Full sign-in, as parseDetails treats one.
  }
  return { level: { level: "full", levelReason: "qualifies" } };
}

/** The GitHub scope device sign-in asks for: read-only email addresses, to prefill the contact email. */
const SIGN_IN_SCOPE = "user:email";

/** What the callback carries to the details step on the device code. */
interface SignInDetails {
  level: SignInLevel;
}

function parseDetails(raw: string | null): SignInDetails {
  try {
    const parsed = JSON.parse(raw ?? "") as SignInDetails;
    if (parsed && typeof parsed === "object" && parsed.level && (parsed.level.level === "full" || parsed.level.level === "basic" || parsed.level.level === "starter")) return parsed;
  } catch {
    // Fall through: an unreadable step is treated as a plain Full sign-in.
  }
  return { level: { level: "full", levelReason: "qualifies" } };
}

/** The level this sign-in will leave the account at: an admin's choice or a redeemed invite stands. */
function effectiveLevel(person: { level: Level; level_reason: LevelReason | null } | undefined, signIn: SignInLevel): Level {
  if (person && (person.level_reason === "admin" || person.level_reason === "invite")) return person.level;
  return signIn.level;
}

/** The details step's line for a basic or Starter account: what it gets, never why. */
async function levelDetails(c: Ctx, person: PersonRow | undefined, signIn: SignInLevel): Promise<{ line: string }> {
  const { config } = await runtime(c);
  const level = servedLevel(effectiveLevel(person, signIn), config);
  if (level === "basic") return { line: basicLine(config.basicWeeklyTokens, config.basicWeeklyUsdCap, config.basicDeepseekWeeklyUsdCap, config.proOffered) };
  const flagged = signIn.batchFlagged === true || person?.batch_flag === 1;
  return { line: starterLine(levelThresholds(config), flagged ? 0 : config.starterWeeklyTokens, config.starterWeeklyUsdCap, config.starterDeepseekWeeklyUsdCap, config.proOffered) };
}

/** The welcome email for the level a new sign-up was admitted at. */
function welcomeKind(level: Level, batchFlagged: boolean, config: FreeConfig, trial = false): UserEmailKind {
  const served = servedLevel(level, config);
  // On the trial, every level with free tokens gets the trial's welcome (no weekly promise).
  if (trial && !noFreeTokens(served, config, batchFlagged)) return "welcome_trial";
  if (served === "full") return "welcome";
  if (served === "basic") return "welcome_basic";
  return noFreeTokens(served, config, batchFlagged) ? "welcome_starter" : "welcome_starter_small";
}

const EMAIL_BLOCKED_MESSAGE = "This email can't be used for the free tier. Use your own API key instead, or write to contact@directionallylocal.com.";
const EMAIL_IN_USE_MESSAGE = "This email is already used by another dl account. Each person gets one free account.";
const DOMAIN_LIMIT_MESSAGE = "Too many new free accounts from this email domain today. Try again tomorrow, or write to contact@directionallylocal.com.";
const EVENT_CODE_INVALID_MESSAGE = "That event code isn't valid, is used up or has expired. Check it with your organizer, or leave it empty to continue.";
const EVENT_CODE_EXISTING_MESSAGE = "Event codes are for new accounts, and this one is already signed up. Leave the code empty to continue.";

/**
 * The level a sign-up with an event code gets: what its own signals give with the creation-batch
 * check left out (a class's GitHub accounts are often made the same week), or Full when the
 * code was made to give Full.
 */
function eventCodeLevel(c: Ctx, config: FreeConfig, signIn: SignInLevel, full: boolean): SignInLevel {
  if (full) return { ...signIn, level: "full", levelReason: "invite", batchFlagged: false };
  if (!signIn.signals || signIn.levelReason === "admin") return { ...signIn, batchFlagged: false };
  const thresholds = levelThresholds(config);
  const checks = levelChecks(signIn.signals, thresholds, signalThresholds(config), { now: c.now(), batchPeers: 0 });
  return { signals: signIn.signals, level: levelFor(checks, signIn.signals, basicRule(config)), levelReason: levelReason(signIn.signals, thresholds, checks), batchFlagged: false };
}

/**
 * POST /device/details: the step after GitHub and after consent (ENG-410: the consent page's
 * "Approve this terminal" comes first; a new account then lands here). Saves the contact email
 * and the updates choice, redeems an invite code or an event code when a basic or Starter
 * account gives one, then finishes sign-in.
 */
async function deviceDetails(c: Ctx): Promise<Response> {
  const form = await readForm(c);
  const ticket = form.get("ticket") ?? "";
  const found = ticket ? await auth(c).ticket(ticket, c.now(), "needs_details") : undefined;
  if (!found) return donePage("Sign-in expired", "This step expired. Start sign-in again in your terminal.", 400);
  const details = parseDetails(found.details);
  const person = await directory(c).getPerson(found.githubId);
  const starter = effectiveLevel(person, details.level) !== "full" ? await levelDetails(c, person, details.level) : undefined;
  const email = (form.get("email") ?? "").trim();
  const updates = form.get("updates") === "1";
  const typed = starter ? (form.get("invite_code") ?? "").trim() || undefined : undefined;
  // One field takes both kinds of code: `EV-…` is an event code, anything else an invite code.
  const eventCode = typed !== undefined ? normalizeEventCode(typed) : undefined;
  const inviteCode = eventCode === undefined ? typed : undefined;
  const again = (error: string) => detailsPage(ticket, found.login, { email, updates, ...(starter ? { starter } : {}), error });
  if (!plausibleEmail(email)) return again("Enter an email address we can reach you at.");
  const { config: guard } = await runtime(c);
  // An event code: checked before the email rules, since it lifts the per-domain limit.
  let event: { id: number; full: boolean } | undefined;
  if (eventCode !== undefined) {
    if (person) return again(EVENT_CODE_EXISTING_MESSAGE);
    // Only wrong codes count against the network: a whole class enters the same code from one network.
    const attemptKey = await rateKey(c, `event:ip:${c.ipNet}`);
    const attempts = await c.env.RATE_LIMITER.getByName(attemptKey).check(attemptKey, LIMITS.inviteAttemptIp, 1, c.now());
    if (!attempts.allowed) {
      await countRefusal(c, "invite_rate_limited", found.githubId);
      return again(`Too many wrong codes. Try again in ${Math.ceil((attempts.retryAfterSeconds ?? 3600) / 60)} minutes, or leave the code empty.`);
    }
    const lookup = await directory(c).eventCodeFor(await sha256Hex(eventCode), c.now());
    if (!lookup.ok) {
      await c.env.RATE_LIMITER.getByName(attemptKey).spend(attemptKey, LIMITS.inviteAttemptIp, 1, c.now());
      await countRefusal(c, "event_code_invalid", found.githubId);
      return again(EVENT_CODE_INVALID_MESSAGE);
    }
    event = { id: lookup.id, full: lookup.full };
  }
  // One free account per inbox, no blocked inboxes or domains, and a daily limit per company
  // domain: past it a new account below Full gets in at Starter (or is refused, with
  // domainLimitRefuse). An event code lifts the domain limit, nothing else here.
  const inbox = normalizeEmail(email);
  let domainLimited = false;
  if (!c.config.adminGithubIds.has(found.githubId)) {
    if (emailBlocked(inbox, guard.blockedEmails)) {
      // Blocked as an address, or only through its domain's `@domain` entry.
      await countRefusal(c, emailBlocked(inbox, guard.blockedEmails.filter((entry) => !entry.trim().startsWith("@"))) ? "email_blocked" : "email_domain_blocked", found.githubId);
      return again(EMAIL_BLOCKED_MESSAGE);
    }
    if (await directory(c).emailInUse(inbox, found.githubId)) {
      await countRefusal(c, "email_in_use", found.githubId);
      return again(EMAIL_IN_USE_MESSAGE);
    }
    const domain = emailDomain(inbox);
    if (!person && !event && !PUBLIC_EMAIL_DOMAINS.has(domain) && (await directory(c).domainSignupsSince(domain, c.now() - DAY_MS)) >= guard.domainSignupsPerDay) {
      if (guard.domainLimitRefuse) {
        await countRefusal(c, "email_domain_daily_cap", found.githubId);
        return again(DOMAIN_LIMIT_MESSAGE);
      }
      domainLimited = true;
    }
  }
  if (inviteCode) {
    const retry = await limited(c, `invite:ip:${c.ipNet}`, LIMITS.inviteAttemptIp);
    if (retry !== undefined) {
      await countRefusal(c, "invite_rate_limited", found.githubId);
      return again(`Too many invite attempts. Try again in ${Math.ceil(retry / 60)} minutes, or leave the code empty.`);
    }
  }
  // Like the network limit: an account that qualifies for Full on its own signals stays Full.
  const signedIn: SignInLevel = domainLimited && details.level.level !== "full" ? { ...details.level, level: "starter", levelReason: "domain_limit" } : details.level;
  const level: SignInLevel = inviteCode ? { ...details.level, level: "full", levelReason: "invite" } : event ? eventCodeLevel(c, guard, details.level, event.full) : signedIn;
  const response = await admitAndFinish(c, found.deviceRef, found.clientDeviceId, found, inviteCode, undefined, ticket, found.referralCode ?? undefined, level, {
    onInvalidInvite: () => again("That invite code isn't valid or was already used. Check it, or leave it empty to continue."),
    ...(event ? { eventCodeId: event.id, onInvalidEventCode: () => again(EVENT_CODE_INVALID_MESSAGE) } : {}),
  });
  // Saved for anyone admitted (new or returning); a refusal leaves nothing to save it on.
  const saved = await directory(c).setEmail(found.githubId, email, updates, c.now());
  // The welcome email, for a new sign-up only: nobody was in the Directory before this step.
  // Not for someone still waiting in line for free tokens: the Directory checks.
  if (saved && !person) {
    const config = (await runtime(c)).config;
    // The welcome for the level the person was admitted at (a network limit can lower it).
    const admittedAs = await directory(c).getPerson(found.githubId);
    const kind = welcomeKind(admittedAs?.level ?? level.level, admittedAs ? admittedAs.batch_flag === 1 : level.batchFlagged === true, config, onTrial(config, found.githubId, admittedAs?.admitted_at));
    await userEmail(c, config, kind, found.githubId, "");
  }
  return response;
}

export const GITHUB_USER_AGENT = "directionallylocal-free";

/** The sign-in OAuth app's credentials, for public GitHub reads at the app's rate limit. */
function githubApp(config: FreeConfig): GitHubAppCredentials {
  return { clientId: config.githubClientId, clientSecret: config.githubClientSecret };
}
/** How long the sign-up activity check waits for GitHub's GraphQL API before letting the person through. */
export const GITHUB_CHECK_TIMEOUT_MS = 5000;

/** Why an account needs an invite code even when admission is open. */
type InviteReason = "account_too_new" | "no_github_activity";

function inviteReasonOf(reason: string | null): InviteReason | undefined {
  return reason === "account_too_new" || reason === "no_github_activity" ? reason : undefined;
}

function inviteIntro(reason: InviteReason | undefined, minAccountAgeDays: number): string {
  if (reason === "account_too_new") return tooNewIntro(minAccountAgeDays);
  if (reason === "no_github_activity") return NO_GITHUB_ACTIVITY_INTRO;
  return INVITE_ONLY_INTRO;
}

/**
 * The sign-up GitHub activity check (`requireGithubActivity`): an account passes with at least
 * one public repository (from the /user response already read) or, only when it has none, at
 * least one contribution in the last year (one GraphQL call with the person's own token, which
 * needs no scope). Admins and people already admitted are never checked. It fails open: when
 * GitHub errors or is slow, the person passes, and the outcome is counted (an alert goes out
 * when that happens often in a day).
 */
/**
 * Once a week, a basic or Starter account's public profile is re-read (age, public repositories,
 * followers) and it is promoted (Starter to basic or Full, basic to Full) when it now
 * qualifies. Promotion only, and only for accounts an admin or an invite didn't set. The new
 * level, or undefined when nothing changed.
 */
async function recheckStarter(c: Ctx, identity: Identity, config: FreeConfig): Promise<Level | undefined> {
  const person = await directory(c).getPerson(identity.githubId);
  if (!person || (person.level !== "starter" && person.level !== "basic") || person.level_reason === "admin" || person.level_reason === "invite") return undefined;
  const week = weekStart(c.now());
  // An account placed at Starter by the network or email-domain limit is re-checked soon after
  // sign-in (it may already qualify on its own signals), then on the weekly cadence.
  const since = isSignupLimitReason(person.level_reason) ? c.now() - 60 * 60_000 : week;
  if (person.signals_at !== null && person.signals_at >= since) return undefined;
  const profile = await githubPublicProfile(identity.login, c.fetch, GITHUB_USER_AGENT, GITHUB_CHECK_TIMEOUT_MS, githubApp(c.config));
  if (!profile) return undefined;
  // The public profile, plus what only sign-in can read (contributions and the additional
  // signals) as stored then: no token here.
  const signals: GithubSignals = {
    ...storedSignals(person),
    accountAgeDays: profile.createdAt === undefined ? 0 : Math.max(0, Math.floor((c.now() - profile.createdAt) / DAY_MS)),
    publicRepos: profile.publicRepos ?? 0,
    followers: profile.followers ?? 0,
    createdDay: profile.createdAt === undefined ? person.github_created_day : dayOf(profile.createdAt),
  };
  const after = await directory(c).recheckLevel(identity.githubId, signals, levelThresholds(config), signalThresholds(config), c.now(), basicRule(config));
  return after !== undefined && after !== person.level ? after : undefined;
}

/** The GitHub signals read at sign-in, and the level they give. */
interface SignInLevel {
  signals?: GithubSignals;
  level: Level;
  levelReason: LevelReason;
  /** The creation-batch check flagged the account (below the bar: no free tokens). Never shown. */
  batchFlagged?: boolean;
}

/**
 * Reads the account's GitHub signals with the token sign-in already has (no new scopes) and
 * turns them into a level. Fails open to Full when GitHub can't answer: a real developer
 * shouldn't be punished for GitHub being slow, and the window is short.
 */
async function readSignals(c: Ctx, user: { id: number; createdAt: number | undefined; publicRepos: number | undefined }, accessToken: string): Promise<SignInLevel> {
  const { config } = await runtime(c);
  const thresholds = levelThresholds(config);
  const accountAgeDays = user.createdAt === undefined ? 0 : Math.max(0, Math.floor((c.now() - user.createdAt) / DAY_MS));
  const publicRepos = user.publicRepos ?? 0;
  // Admins are always Full, and so is everyone when the owner turns the activity check off.
  if (c.config.adminGithubIds.has(user.id) || !config.requireGithubActivity) return { level: "full", levelReason: "qualifies" };
  let followers = 0;
  let contributions = 0;
  let restrictedContributions = 0;
  let extra: Pick<GithubSignals, "activeWeeks" | "outsideContributions" | "oldestRepoCreatedAt" | "social"> = {};
  let outcome: GithubCheckOutcome;
  try {
    const read = await githubSignals(accessToken, c.fetch, GITHUB_USER_AGENT, GITHUB_CHECK_TIMEOUT_MS);
    followers = read.followers;
    contributions = read.contributions;
    restrictedContributions = read.restrictedContributions;
    extra = { activeWeeks: read.activeWeeks, outsideContributions: read.outsideContributions, oldestRepoCreatedAt: read.oldestRepoCreatedAt, social: read.social };
    outcome = contributions > 0 ? "contributions" : "none";
  } catch (error) {
    console.warn("GitHub signals read failed open:", error instanceof Error ? error.message : String(error));
    outcome = "error";
  }
  const checkAlert = await directory(c).countGithubCheck(outcome, c.now());
  if (checkAlert) await alert(c, [checkAlert]);
  const createdDay = user.createdAt === undefined ? null : dayOf(user.createdAt);
  const signals: GithubSignals = { accountAgeDays, publicRepos, followers, contributions, restrictedContributions, createdDay, ...extra };
  if (outcome === "error") return { signals, level: "full", levelReason: "qualifies" };
  const rules = signalThresholds(config);
  const [batchPeers, youngAccounts] = await Promise.all([
    directory(c).creationBatchPeers(createdDay, rules.batchWindowDays, user.id),
    directory(c).youngAccounts(dayOf(c.now()) - thresholds.minAccountAgeDays),
  ]);
  const checks = levelChecks(signals, thresholds, rules, { now: c.now(), batchPeers, youngAccounts });
  return { signals, level: levelFor(checks, signals, basicRule(config)), levelReason: levelReason(signals, thresholds, checks), batchFlagged: !checks.full && checks.creationBatch };
}

/**
 * The no-card trial's account check (trial-web.ts), at dl.new's GitHub callback: the free tier's
 * own rules, as a sign-up would meet them. The level from the GitHub signals (account age,
 * activity, the creation-batch check), the per-network sign-up limit (past it, only an account
 * that is Full on its own signals), and whether GitHub failed open. Never throws.
 */
export async function trialAccountCheck(c: Ctx, user: { id: number; createdAt: number | undefined; publicRepos: number | undefined }, accessToken: string): Promise<{ level: Level; levelReason: string; batchFlagged: boolean; networkLimited: boolean; accountAgeDays: number | null; signals?: GithubSignals }> {
  // The GitHub account's age, for the Free plan's minimum (free-plan.ts); null when GitHub didn't say.
  const accountAgeDays = user.createdAt === undefined ? null : Math.max(0, Math.floor((c.now() - user.createdAt) / DAY_MS));
  try {
    const signIn = await readSignals(c, user, accessToken);
    const { config } = await runtime(c);
    const signupKey = await rateKey(c, `signup:ip:${c.ipNet}`);
    const signupLimit = { capacity: config.networkSignupsPerDay, perHour: config.networkSignupsPerDay / 24 };
    const left = (await c.env.RATE_LIMITER.getByName(signupKey).check(signupKey, signupLimit, 1, c.now())).allowed;
    return { level: signIn.level, levelReason: signIn.levelReason, batchFlagged: signIn.batchFlagged === true, networkLimited: !left && signIn.level !== "full", accountAgeDays, ...(signIn.signals ? { signals: signIn.signals } : {}) };
  } catch (error) {
    console.warn("trial account check failed open:", error instanceof Error ? error.message : "error");
    return { level: "full", levelReason: "qualifies", batchFlagged: false, networkLimited: false, accountAgeDays };
  }
}

/** Counts a no-card trial against the network's daily sign-ups, as an admission does. */
export async function spendTrialSignup(c: Ctx): Promise<void> {
  const signupKey = await rateKey(c, `signup:ip:${c.ipNet}`);
  await c.env.RATE_LIMITER.getByName(signupKey).spend(signupKey, LIMITS.signupIp, 1, c.now());
}

/**
 * Runs admission and records the outcome on the device code, then renders the page for it.
 * `inviteCode` is set on the invite step only. With open admission, an account old enough
 * and with some GitHub activity (`inviteReason` undefined) gets in without one (within the
 * per-network sign-up limit and the cohort size).
 */
async function admitAndFinish(
  c: Ctx,
  deviceRef: string,
  clientDeviceId: string | null,
  identity: Identity,
  inviteCode: string | undefined,
  inviteReason: InviteReason | undefined,
  ticket?: string,
  referralCode?: string,
  signIn?: SignInLevel,
  options: { onInvalidInvite?: () => Response; eventCodeId?: number; onInvalidEventCode?: () => Response; githubVerifiedEmail?: string } = {},
): Promise<Response> {
  const isAdmin = c.config.adminGithubIds.has(identity.githubId);
  const { config } = await runtime(c);
  // A dl.new sign-up link's first-touch tags (utm_*), kept on a new account (ENG-88). A CLI
  // sign-in and a paid web checkout carry none: the account's source stays NULL there.
  const signupCampaign = await auth(c).webCampaign(deviceRef);
  // ENG-988: the first-party visitor id the sign-in carried (the web sign-in's ?vid=, or the device
  // code's visitor_id), kept on the account, its account_created row and its signin_finished row.
  const visitorId = (await auth(c).webVisitor(deviceRef)) ?? undefined;
  const signupKey = await rateKey(c, `signup:ip:${c.ipNet}`);
  const openEligible = config.openAdmission && inviteCode === undefined;
  // An event code's group signs up from one network: the network limit neither applies nor counts them.
  const withEvent = options.eventCodeId !== undefined;
  const signupLimit = { capacity: config.networkSignupsPerDay, perHour: config.networkSignupsPerDay / 24 };
  const signupsLeft = openEligible && !withEvent ? (await c.env.RATE_LIMITER.getByName(signupKey).check(signupKey, signupLimit, 1, c.now())).allowed : true;
  // Beyond the network's daily sign-ups, a non-qualifying account still gets in, as Starter.
  // An account that already qualifies for Full on its own signals stays Full: a shared office,
  // campus or conference network must not downgrade real developers.
  const networkLimited = signIn !== undefined && !signupsLeft && signIn.level !== "full";
  const level: Level = networkLimited ? "starter" : (signIn?.level ?? "full");
  const levelReason: LevelReason = networkLimited ? "network_limit" : (signIn?.levelReason ?? "qualifies");
  const result = await directory(c).admit({
    githubId: identity.githubId,
    login: identity.login,
    isAdmin,
    inviteCode,
    clientDeviceId,
    accountTooNew: false,
    openAdmission: openEligible,
    // With open admission there is no cap on people: the queue keeps free spend in budget.
    inviteOnly: !config.openAdmission,
    maxActive: config.maxActiveUsers,
    referralCode,
    ...(signupCampaign ? { signupCampaign } : {}),
    ...(visitorId ? { visitorId } : {}),
    ...(options.githubVerifiedEmail ? { githubVerifiedEmail: options.githubVerifiedEmail } : {}),
    // ENG-607: the link's first-touch campaign as the new account's touch.
    touch: touchFromCampaign(signupCampaign, c.now()),
    networkHash: await networkHash(c),
    policy: policyOf(config),
    ...(signIn ? { signals: signIn.signals, level, levelReason, batchFlagged: signIn.batchFlagged === true && level !== "full" } : {}),
    starterTokens: config.starterWeeklyTokens > 0,
    ...(withEvent && openEligible ? { eventCodeId: options.eventCodeId } : {}),
    now: c.now(),
  });
  if (result.ok) {
    // The gates a sign-in got through: an invite, a placement below Full, the waitlist.
    if (inviteCode !== undefined) await countRefusal(c, "invite_accepted", identity.githubId);
    if (withEvent && result.created && result.via === "open") await countRefusal(c, "event_code_used", identity.githubId);
    if (result.created && !isAdmin && level !== "full" && (levelReason === "account_too_new" || levelReason === "few_repos_and_contributions" || isSignupLimitReason(levelReason))) {
      await countRefusal(c, levelReason, identity.githubId);
    }
    if (result.queued) await countRefusal(c, "queued", identity.githubId);
    if (result.created && !withEvent && (result.via === "invite" || result.via === "open")) await c.env.RATE_LIMITER.getByName(signupKey).spend(signupKey, LIMITS.signupIp, 1, c.now());
    await account(c, identity.githubId).activate({ githubId: identity.githubId, login: identity.login, isAdmin, now: c.now() });
    // A pre-grant's personal weekly dollar cap, now that the account exists.
    if (result.grantUsdPerWeek !== undefined) await raiseGrantCap(c, identity.githubId, result.grantUsdPerWeek);
    await auth(c).decide(deviceRef, "approved", identity, c.now());
    const installId = await linkDeviceInstall(c, deviceRef, identity.githubId);
    await recordFunnel(c, { id: `signin:${deviceRef}`, at: c.now(), event: "signin_finished", account: identity.githubId, ...(installId ? { install: installId } : {}), ...(visitorId ? { visitor: visitorId } : {}), props: { via: result.via } });
    if (result.queueStarted) await alert(c, [await directory(c).queueStartedAlert(c.now(), policyOf(c.config))]);
    if (result.firstSignup) await alert(c, [result.firstSignup]);
    // A dl.new web sign-up: back to the page with a one-time code instead of "return to your terminal".
    const web = await auth(c).finishWebSignIn(deviceRef, identity, c.now());
    if (web) {
      await countWebStep(c, "signed_in");
      // A sign-in from a tagged link (a blog post's dl.new link): counted under its campaign.
      if (web.campaign) {
        await countCampaignStep(c, web.campaign, "signed_in");
        if (result.created) await countCampaignStep(c, web.campaign, "signed_up");
      }
      return new Response(null, {
        status: 303,
        headers: { location: `${web.returnUrl}#signin=${web.code}`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
      });
    }
    const queued = result.queued ? ` ${QUEUED_SIGNED_IN}` : "";
    const invite =
      config.referralBonusTokens > 0
        ? { link: referralLink(config.referralLinkBase, result.referralCode), bonusTokens: config.referralBonusTokens, capTokens: config.referralBonusCap }
        : undefined;
    return signedInDonePage(`Signed in as ${identity.login}.${queued} Return to your terminal; you can close this tab.`, invite);
  }
  const intro = inviteIntro(inviteReason, config.minGithubAccountAgeDays);
  const refuse = async (code: SignInRefusal, status: "not_invited" | "denied", httpStatus: number) => {
    await countRefusal(c, code === "too_many_signups" ? "network_signup_limit" : code, identity.githubId);
    await auth(c).decide(deviceRef, status, identity, c.now(), code);
    const { heading, message } = signInRefusal(code, config.minGithubAccountAgeDays);
    return donePage(heading, message, httpStatus);
  };
  switch (result.reason) {
    case "needs_invite": {
      await countRefusal(c, inviteReason ?? "invite_required", identity.githubId);
      await countRefusal(c, "invite_page_shown", identity.githubId);
      const issued = await auth(c).decide(deviceRef, "needs_invite", identity, c.now(), inviteReason ?? "invite_required");
      return invitePage(issued.ticket ?? "", identity.login, undefined, intro);
    }
    case "invalid_event_code":
      await countRefusal(c, "event_code_invalid", identity.githubId);
      if (options.onInvalidEventCode) return options.onInvalidEventCode();
      return donePage("Code no longer valid", EVENT_CODE_INVALID_MESSAGE, 400);
    case "invalid_invite":
      await countRefusal(c, "invite_code_invalid", identity.githubId);
      if (options.onInvalidInvite) return options.onInvalidInvite();
      return invitePage(ticket ?? "", identity.login, INVALID_INVITE_MESSAGE, intro);
    case "cohort_full":
      return refuse("cohort_full", "not_invited", 403);
    case "device_taken":
      await countRefusal(c, "device_taken", identity.githubId);
      await auth(c).decide(deviceRef, "denied", identity, c.now(), result.reason);
      return donePage("Can't sign in", DEVICE_TAKEN_MESSAGE, 403);
    case "blocked":
      await countRefusal(c, "blocked", identity.githubId);
      await auth(c).decide(deviceRef, "denied", identity, c.now(), result.reason);
      return donePage("Account blocked", BLOCKED_MESSAGE, 403);
  }
}

async function deviceInvite(c: Ctx): Promise<Response> {
  const form = await readForm(c);
  const ticket = form.get("ticket") ?? "";
  const found = ticket ? await auth(c).ticket(ticket, c.now()) : undefined;
  if (!found) return donePage("Sign-in expired", "This step expired. Start sign-in again in your terminal.", 400);
  const retry = await limited(c, `invite:ip:${c.ipNet}`, LIMITS.inviteAttemptIp);
  if (retry !== undefined) {
    await countRefusal(c, "invite_rate_limited", found.githubId);
    return invitePage(ticket, found.login, `Too many attempts. Try again in ${Math.ceil(retry / 60)} minutes.`);
  }
  const signupKey = await rateKey(c, `signup:ip:${c.ipNet}`);
  const signups = await c.env.RATE_LIMITER.getByName(signupKey).check(signupKey, LIMITS.signupIp, 1, c.now());
  if (!signups.allowed) {
    await countRefusal(c, "network_signup_limit", found.githubId);
    return invitePage(ticket, found.login, "Too many new accounts from this network today. Try again tomorrow.");
  }
  const inviteReason = inviteReasonOf(found.reason);
  const inviteCode = (form.get("invite_code") ?? "").trim();
  if (!inviteCode) return invitePage(ticket, found.login, "Enter an invite code.", inviteIntro(inviteReason, (await runtime(c)).config.minGithubAccountAgeDays));
  return admitAndFinish(c, found.deviceRef, found.clientDeviceId, found, inviteCode, inviteReason, ticket, found.referralCode ?? undefined, { level: "full", levelReason: "invite" });
}

async function deviceNoInvite(c: Ctx): Promise<Response> {
  const form = await readForm(c);
  const ticket = form.get("ticket") ?? "";
  const found = ticket ? await auth(c).ticket(ticket, c.now()) : undefined;
  if (!found) return donePage("Sign-in expired", "This step expired. Start sign-in again in your terminal.", 400);
  const code: SignInRefusal = inviteReasonOf(found.reason) ?? "invite_required";
  await auth(c).decide(found.deviceRef, "not_invited", found, c.now(), code);
  const { heading, message } = signInRefusal(code, (await runtime(c)).config.minGithubAccountAgeDays);
  return donePage(heading, message);
}

async function deviceDeny(c: Ctx): Promise<Response> {
  // Only the confirm page's own button: a form posted from another site can't cancel someone's code.
  if (!sameOrigin(c)) return donePage("Not cancelled", "Cancel sign-in from the sign-in page itself.", 403);
  const throttled = await devicePageLimited(c);
  if (throttled) return throttled;
  const form = await readForm(c);
  const userCode = normalizeUserCode(form.get("user_code") ?? "");
  if (userCode) await auth(c).deny(userCode, c.now());
  return donePage("Sign-in cancelled", "Nothing was signed in. You can close this tab.");
}

// ─── Account, models, events ────────────────────────────────────────────────

async function apiGuard(c: Ctx, identity: Identity, headers: () => Promise<Record<string, string>> = async () => ({}), internal = false): Promise<Response | undefined> {
  const retry =
    (await limited(c, `api:gh:${identity.githubId}`, internal ? LIMITS.apiInternal : LIMITS.apiPerson)) ?? (await limited(c, `api:ip:${c.ipNet}`, LIMITS.apiIp));
  return retry === undefined ? undefined : rateLimited(retry, await headers());
}

/**
 * An allowance as /v1/me and the admin API show it. The top-level fields describe the Luna pool
 * and the GPT-6 budget, as older clients read them; `budgets` has both weekly dollar budgets.
 */
function allowanceView(allowance: Allowance) {
  return {
    tokensPerWeek: allowance.tokensPerWeek,
    usedThisWeek: allowance.usedThisWeek,
    remaining: allowance.remaining,
    resetsAt: new Date(allowance.resetsAt).toISOString(),
    usdPerWeek: allowance.budgets.gpt6.usdPerWeek,
    spentUsdThisWeek: allowance.budgets.gpt6.spentUsd,
    budgets: budgetsView(allowance),
    // What is left of an admin's token grant (or an old top-up), and when it expires.
    topups: {
      tokensLeft: allowance.topupTokensLeft,
      tokensExpiresAt: allowance.topupTokensExpiresAt === null ? null : new Date(allowance.topupTokensExpiresAt).toISOString(),
      usdLeft: allowance.topupUsdLeft,
      usdExpiresAt: allowance.topupUsdExpiresAt === null ? null : new Date(allowance.topupUsdExpiresAt).toISOString(),
    },
  };
}

/**
 * Both weekly dollar budgets: `{gpt6: {usdPerWeek, spentUsd, tokensThisWeek}, deepseek: {...}}`
 * (usdPerWeek null: no cap). `tokensThisWeek` counts every token processed the normal way (prompt
 * with cached, plus completion), not the weighted count the token allowances use.
 */
function budgetsView(allowance: Allowance) {
  const { gpt6, deepseek } = allowance.budgets;
  return {
    gpt6: { usdPerWeek: gpt6.usdPerWeek, spentUsd: gpt6.spentUsd, tokensThisWeek: gpt6.tokensThisWeek },
    deepseek: { usdPerWeek: deepseek.usdPerWeek, spentUsd: deepseek.spentUsd, tokensThisWeek: deepseek.tokensThisWeek },
  };
}

/**
 * GET /v1/health/uptime (HEAD too), for the status page: the same uptime counts as the admin
 * endpoint, read with STATUS_READ_KEY (a secret, the site's own bearer), which is not an admin's
 * JWT. Per target only its counts (never a provider, a wire id or an error), and no-store: the
 * site edge-caches it itself. ?days= 1 to 90, default 90.
 */
async function healthUptime(c: Ctx): Promise<Response> {
  const expected = c.config.statusReadKey;
  if (expected === "") return apiError(503, "misconfigured", "The status read key isn't configured.");
  const given = /^Bearer (.+)$/.exec(c.request.headers.get("authorization") ?? "")?.[1] ?? "";
  // Constant time, after the misconfigured check: a wrong length is not a signal.
  if (!timingSafeEqual(given, expected)) return apiError(401, "unauthorized", "Send Authorization: Bearer <status read key>.");
  const retry = await limited(c, `health:ip:${c.ipNet}`, LIMITS.statusIp);
  if (retry !== undefined) return rateLimited(retry);
  const raw = c.url.searchParams.get("days");
  const days = raw === null ? 90 : Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 90) return apiError(400, "invalid_request", "Use ?days=1 to 90.");
  const headers = { "cache-control": "no-store" };
  if (c.request.method === "HEAD") return new Response(null, { status: 200, headers });
  // The live routing (Directory overrides), as the probe cron reads it: the env alone has every
  // registry provider paused, so the rows the probe writes would be missing from the page.
  return json(publicUptimeJson(await statusUptime(c.env.STATUS, days, c.now()), (await runtime(c)).config), 200, headers);
}

const STATUS_TTL_MS = 30_000;
const STATUS_CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-max-age": "86400" };

/**
 * GET /v1/status, public: whether a new person gets free tokens, a waitlist or a pause (see
 * status.ts). Computed at most once per 30 s per isolate; no amounts or counts in it.
 */
async function status(c: Ctx): Promise<Response> {
  if (c.request.method === "OPTIONS") return new Response(null, { status: 204, headers: STATUS_CORS });
  const retry = await limited(c, `status:ip:${c.ipNet}`, LIMITS.statusIp);
  if (retry !== undefined) return rateLimited(retry, STATUS_CORS);
  const now = c.now();
  if (!c.statusCache.value || now - c.statusCache.at >= STATUS_TTL_MS || now < c.statusCache.at) {
    const gate = await runtime(c);
    c.statusCache.value = freeStatus({
      now,
      paused: gate.paused,
      upstream: chooseUpstream(gate.config.primaryUpstream, c.config),
      creditUsedUsd: gate.creditUsedUsd,
      luminalCreditUsd: gate.config.luminalCreditUsd,
      weekUsd: gate.weekUsd,
      weekCreditUsd: chooseUpstream(gate.config.primaryUpstream, c.config) === "openai" ? gate.openaiWeekCreditUsd : gate.weekCreditUsd,
      waiting: gate.waiting,
      policy: policyOf(gate.config),
      models: offeredModels(gate.config).map((model) => ({ id: model.id, available: modelAvailable(model, gate.config, gate) })),
    });
    c.statusCache.at = now;
  }
  return json(c.statusCache.value, 200, { ...STATUS_CORS, "cache-control": "public, max-age=30" });
}

// ─── Providers: GET /v1/providers, speed probes ─────────────────────────────

const PROVIDERS_TTL_MS = 60_000;
/** Where the website keeps the providers' links tagged. */
const PROVIDER_UTM = "utm_source=dl.new&utm_medium=referral&utm_campaign=providers";

/** GET /v1/providers: the contract dl.new and the clients read. Change it only with them. */
export interface PublicProviders {
  updatedAt: string;
  providers: Array<{
    id: string;
    name: string;
    website: string;
    url: string;
    logo: string;
    models: Array<{
      id: string;
      name: string;
      family: string;
      contextWindow: number;
      access: "free" | "trusted" | "opt-in" | "pro" | "plan";
      /** The coding agents it can be used in: GPT-6 is ["autopilot"] while `gpt6Clients` is "autopilot". */
      clients: ModelClient[];
      /**
       * The listing upstream's own status and measurements (the model is listed once, under its
       * first configured public upstream); `providers` has every upstream, this one included.
       */
      status: "on" | "paused" | "out_of_credit";
      tokensPerSecond: number | null;
      ttftMs: number | null;
      successRate24h: number | null;
      measuredAt: string | null;
      /**
       * Flat list of every public upstream that serves this model (e.g. DeepSeek on Open
       * Relay, Luminal and DeepInfra), sorted by provider id so the JSON never implies an order, each with its own
       * status and measured speed. Always present, even with one entry; no `backups`.
       */
      providers: Array<{
        provider: string;
        name: string;
        website: string;
        status: "on" | "paused" | "out_of_credit";
        tokensPerSecond: number | null;
        ttftMs: number | null;
        successRate24h: number | null;
        measuredAt: string | null;
      }>;
    }>;
  }>;
}

/**
 * GET /v1/providers, public (no sign-in, CORS *): every provider that has a key, its models that
 * are on, and their measured speed (provider-store.ts modelMeasures: real traffic when there's
 * enough of it, else the speed probes). Computed at most once a minute per isolate, cached a
 * minute by browsers. Never credit amounts, keys, spend or terms: only whether a model serves.
 */
async function providersPublic(c: Ctx): Promise<Response> {
  if (c.request.method === "OPTIONS") return new Response(null, { status: 204, headers: STATUS_CORS });
  const retry = await limited(c, `providers:ip:${c.ipNet}`, LIMITS.statusIp);
  if (retry !== undefined) return rateLimited(retry, STATUS_CORS);
  const now = c.now();
  if (!c.providersCache.value || now - c.providersCache.at >= PROVIDERS_TTL_MS || now < c.providersCache.at) {
    const gate = await runtime(c);
    const measures = await directory(c).providerMeasures(now);
    c.providersCache.value = publicProviders(gate, measures, now);
    c.providersCache.at = now;
  }
  return json(c.providersCache.value, 200, { ...STATUS_CORS, "cache-control": "public, max-age=60" });
}

function publicProviders(gate: Runtime, measures: Record<string, { tokensPerSecond: number | null; ttftMs: number | null; successRate24h: number | null; measuredAt: number | null }>, now: number): PublicProviders {
  const { config } = gate;
  const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
  const grouped = new Map<ProviderId, Array<{ model: FreeModel; upstreams: ProviderId[] }>>();
  for (const model of FREE_MODELS) {
    // ENG-751: the Ultra Fast entry is not in the public provider list (Fireworks is a hidden
    // provider; the entry rides the gated ultra-fast route for Fast plans only).
    if (model.ultraFastOnly === true) continue;
    const ownUnready = model.provider === "luminal" ? gate.creditUsedUsd >= config.luminalCreditUsd : model.provider === "openai" ? gate.openaiCreditUsedUsd >= config.openaiCreditUsd : false;
    const upstreams = publicUpstreams(config, model, spend, ownUnready);
    if (upstreams.length === 0) continue;
    const primary = upstreams[0]!;
    const entries = grouped.get(primary) ?? [];
    entries.push({ model, upstreams });
    grouped.set(primary, entries);
  }
  const providers: PublicProviders["providers"] = [];
  for (const spec of PROVIDERS) {
    // A hidden provider (a per-person pilot) is never in a public list.
    if (spec.hidden === true) continue;
    const entries = grouped.get(spec.id);
    if (!entries || entries.length === 0) continue;
    providers.push({
      id: spec.id,
      name: spec.name,
      website: spec.website,
      url: `${spec.website}${spec.website.includes("?") ? "&" : "?"}${PROVIDER_UTM}`,
      logo: `/logos/${spec.id}.svg`,
      models: entries.map(({ model, upstreams }) => {
        const primary = upstreams[0]!;
        const measure = measures[measureKey(model.id, primary, model.provider)];
        const sorted = [...upstreams].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        return {
          id: model.id,
          name: model.name,
          family: model.line,
          contextWindow: model.contextWindow,
          access: accessOf(config, model),
          clients: modelClients(model, config.gpt6Clients),
          status: publicUpstreamStatus(model, primary, gate),
          tokensPerSecond: measure?.tokensPerSecond ?? null,
          ttftMs: measure?.ttftMs ?? null,
          successRate24h: measure?.successRate24h ?? null,
          measuredAt: measure?.measuredAt != null ? new Date(measure.measuredAt).toISOString() : null,
          providers: sorted.map((provider) => {
            const spec = providerSpec(provider);
            const measured = measures[measureKey(model.id, provider, model.provider)];
            return {
              provider,
              name: spec.name,
              website: spec.website,
              status: publicUpstreamStatus(model, provider, gate),
              tokensPerSecond: measured?.tokensPerSecond ?? null,
              ttftMs: measured?.ttftMs ?? null,
              successRate24h: measured?.successRate24h ?? null,
              measuredAt: measured?.measuredAt != null ? new Date(measured.measuredAt).toISOString() : null,
            };
          }),
        };
      }),
    });
  }
  return { updatedAt: new Date(now).toISOString(), providers };
}

/** "on", "out_of_credit", or "paused" for one upstream of a model. */
function publicUpstreamStatus(model: FreeModel, provider: ProviderId, gate: Runtime): "on" | "paused" | "out_of_credit" {
  if (gate.paused) return "paused";
  if (provider === "openai") return gate.openaiCreditUsedUsd >= gate.config.openaiCreditUsd ? "out_of_credit" : "on";
  if (provider === "luminal") return gate.creditUsedUsd >= gate.config.luminalCreditUsd ? "out_of_credit" : "on";
  const block = upstreamBlock(gate.config, model, provider, gate.providerSpend ?? { usedUsd: {}, weekUsd: {} });
  return block === undefined ? "on" : block === "out_of_credit" ? "out_of_credit" : "paused";
}

/** The runway check (runway.ts), on the 10-minute cron: at most one email, of the conditions new today. */
async function runRunway(env: Env, fetcher: Fetch, now: () => number): Promise<void> {
  const config = readFreeConfig(env as unknown as Record<string, unknown>);
  const found = await directoryFor(env, "cron:runway", now).runwayAlerts(now(), policyOf(config));
  if (found) await deliver({ config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now }, [found]);
}

/** ENG-604: how often the low-balance post repeats while a provider's balance stays under. */
export const LOW_BALANCE_ALERT_WINDOW_MS = 60 * 60_000;

/** One provider's low-balance check, as the admin endpoint reports it (ENG-604). */
export interface LowBalanceCheck {
  provider: string;
  creditUsd: number;
  usedUsd: number;
  balanceUsd: number;
  thresholdUsd: number;
  below: boolean;
  posted: boolean;
}

/** Fireworks' real prepaid balance endpoint (ENG-767). */
const FIREWORKS_BALANCE_URL = "https://api.fireworks.ai/v1/accounts/dlnew/balance";

function balanceNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Reads Fireworks' real prepaid balance from its balance API, or undefined when it cannot be
 * read (timeout, non-200, bad JSON, or missing/non-numeric/non-finite/negative money fields).
 * Never throws: the caller falls back to the metered formula.
 */
async function fetchFireworksBalance(fetcher: Fetch, apiKey: string): Promise<number | undefined> {
  try {
    const response = await fetchWithTimeout(
      fetcher,
      FIREWORKS_BALANCE_URL,
      { method: "GET", headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" } },
      10_000,
    );
    if (response === "timeout") return undefined;
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body = (await response.json()) as { money?: { currencyCode?: unknown; units?: unknown; nanos?: unknown } } | null;
    const money = body?.money;
    if (!money || typeof money !== "object") return undefined;
    if (money.currencyCode !== undefined && money.currencyCode !== "USD") return undefined;
    // Protobuf JSON leaves out zero fields, so a $0.00 balance can have no units (or no nanos).
    const units = money.units === undefined ? 0 : balanceNumber(money.units);
    const nanos = money.nanos === undefined ? 0 : balanceNumber(money.nanos);
    if (units === undefined || nanos === undefined || units < 0 || nanos < 0) return undefined;
    const balance = Math.round((units + nanos / 1e9) * 1e6) / 1e6;
    return Number.isFinite(balance) && balance >= 0 ? balance : undefined;
  } catch {
    return undefined;
  }
}

/**
 * ENG-604/ENG-767: the Fireworks balance under its low-balance threshold
 * (`providerLowBalance.fireworks`, $10 by default), on the 10-minute cron and at most one post an
 * hour while it stays under. When `FIREWORKS_API_KEY` is set the balance is read from Fireworks'
 * real balance API (`GET /v1/accounts/dlnew/balance`), with `creditUsd` reporting the metered
 * spend plus that real balance; if the read fails (no key, fetch error, timeout, non-200, invalid
 * JSON or invalid money fields) it falls back to `providerCredit.fireworks` minus what we have
 * metered spending on it, all traffic included, clamped at 0. `force` (the admin endpoint) skips
 * the hourly window so the alert can be proven. Posts to #product-eng mentioning the CTO, and
 * emails it like every other alert. Never throws for a missing Directory or a failed balance
 * read; the caller wraps it.
 */
export async function runProviderLowBalance(env: Env, fetcher: Fetch, now: () => number, force = false): Promise<LowBalanceCheck[]> {
  if (!env.DIRECTORY) return [];
  const directoryStub = directoryFor(env, "cron:provider-low-balance", now);
  const at = now();
  // One Directory read (gate carries the overrides too) instead of overrides() + gate().
  const gate = await directoryStub.gate(at);
  const config = applyOverrides(readFreeConfig(env as unknown as Record<string, unknown>), gate.overrides);
  const thresholdUsd = config["providerLowBalance.fireworks"] ?? 0;
  const creditSetting = providerSettings(config, "fireworks").creditUsd;
  const usedUsd = gate.providerSpend.usedUsd.fireworks ?? 0;
  const apiKey = config.fireworksApiKey;
  const realBalanceUsd = typeof apiKey === "string" && apiKey.length > 0 ? await fetchFireworksBalance(fetcher, apiKey) : undefined;
  const balanceUsd = realBalanceUsd ?? Math.round(Math.max(0, creditSetting - usedUsd) * 1e6) / 1e6;
  const creditUsd = realBalanceUsd === undefined ? creditSetting : Math.round((usedUsd + realBalanceUsd) * 1e6) / 1e6;
  const check: LowBalanceCheck = { provider: "fireworks", creditUsd, usedUsd, balanceUsd, thresholdUsd, below: thresholdUsd > 0 && balanceUsd < thresholdUsd, posted: false };
  if (!check.below) return [check];
  if (!force && !(await directoryStub.claimGuardAlert("low-balance:fireworks", at, LOW_BALANCE_ALERT_WINDOW_MS))) return [check];
  const alert = providerLowBalanceAlert({ id: "fireworks", name: "Fireworks" }, balanceUsd, creditUsd, thresholdUsd);
  await deliver({ config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now }, [alert]);
  const slack = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
  if (slack) {
    const text = `${PRODUCT_ENG_OWNER_MENTION} Fireworks balance low: ${usdLabel(balanceUsd)} left of ${usdLabel(creditUsd)} (${usdLabel(usedUsd)} spent), under the ${usdLabel(thresholdUsd)} alert. Hy4.1 Flash fails over to Fireworks and the Fast plans ride it too. Top up, then raise providerCredit.fireworks (POST /admin/config).`;
    void postSlackText(slack, text, fetcher, 5000, "provider low balance");
  }
  check.posted = true;
  return [check];
}

/**
 * ENG-912: the price-drift alarm. Compares each upstream+model's provider-reported billed cost
 * over the trailing hour with models.ts creditPrices for the same token mix; posts one Slack line
 * to #product-eng mentioning Mateo when billed is more than 25% above table with enough sample,
 * with a one-day cooldown per upstream+model (once a day). Never throws for a missing Directory;
 * the caller wraps it.
 */
export async function runPriceDrift(env: Env, fetcher: Fetch, now: () => number): Promise<PriceDriftCheck[]> {
  if (!env.DIRECTORY) return [];
  const at = now();
  const directoryStub = directoryFor(env, "cron:price-drift", now);
  const checks = priceDriftChecks(await directoryStub.priceDrift(at - PRICE_DRIFT_WINDOW_MS, at));
  const slack = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
  if (slack) {
    for (const check of checks) {
      if (!check.flagged) continue;
      const key = `price-drift:${check.upstream}:${check.model}`;
      if (!(await directoryStub.guardAlertAllowed(key, at, PRICE_DRIFT_ALERT_WINDOW_MS))) continue;
      const sent = await postSlackText(slack, priceDriftMessage(check), fetcher, 5000, "price drift");
      if (!sent) continue;
      await directoryStub.claimGuardAlert(key, at, PRICE_DRIFT_ALERT_WINDOW_MS);
      check.posted = true;
    }
  }
  return checks;
}

/**
 * ENG-986: the per-account hourly burn-rate alert (burn-alert.ts), on the 10-minute cron. Reads
 * the Directory's request log (accounts whose rolling hour has at least the threshold's real
 * tokens), asks each one's AccountObject for its plan and weekly budget, flags the accounts
 * burning abnormally, claims their UTC-day marks, and posts one internal alert listing them
 * together to #product-eng only (PRODUCT_ENG_WEBHOOK_URL, else SLACK_ALERT_WEBHOOK_URL which
 * posts to the same channel), mentioning the CTO. It never sends the owner alert email/webhook:
 * deliver() is deliberately skipped because the alert carries engineer detail. Same dedupe, no
 * block or pause. Returns what it flagged (the admin check endpoint uses it too).
 */
export async function runBurnAlert(env: Env, fetcher: Fetch, now: () => number, force = false): Promise<BurnFlag[]> {
  const at = now();
  if (!env.DIRECTORY) return [];
  const directoryStub = directoryFor(env, "cron:burn-alert", now);
  const base = readFreeConfig(env as unknown as Record<string, unknown>);
  const config = applyOverrides(base, await directoryStub.overrides());
  if (!force && config.burnAlert !== true) return [];
  const thresholds: BurnThresholds = {
    minHourWeekShare: config.burnAlertMinHourWeekShare,
    baselineMultiple: config.burnAlertBaselineMultiple,
    minHourTokens: config.burnAlertMinHourTokens,
  };
  const readings = await directoryStub.burnAccounts({ now: at, minHourTokens: thresholds.minHourTokens });
  if (readings.length === 0) return [];
  const alerted = new Set(await directoryStub.burnAlertedToday(at));
  const accounts: BurnAccount[] = [];
  for (const reading of readings) {
    const plan = await env.ACCOUNT.getByName(accountObjectName(reading.githubId)).burnInfo(at, config);
    const hint = reading.topKey ? await env.ACCOUNT.getByName(accountObjectName(reading.githubId)).keyHint(reading.topKey.id) : null;
    accounts.push({ ...reading, plan: { ...plan, ...(hint !== null ? { topKeyHint: hint } : {}) } });
  }
  const flagged = burnFlags(at, accounts, thresholds, (githubId) => alerted.has(githubId));
  if (flagged.length === 0) return [];
  const claimed = new Set(await directoryStub.claimBurnAlerts(at, flagged.map((flag) => flag.githubId)));
  const deliverable = flagged.filter((flag) => claimed.has(flag.githubId));
  if (deliverable.length === 0) return [];
  const alert = burnAlert(deliverable);
  // #product-eng only: no owner alert email/webhook because the alert carries engineer detail.
  const slack = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
  if (slack) await postSlackText(slack, `${PRODUCT_ENG_OWNER_MENTION} ${alert.subject}\n${alert.text}`, fetcher, 5000, "burn alert");
  return deliverable;
}

/** How often the Stripe-to-dl subscription reconciliation runs on the 10-minute tick (hourly). */
export const SUBSCRIPTION_RECONCILE_WINDOW_MS = 60 * 60_000;
/** How often the same subscription drift is alerted again (daily). */
export const SUBSCRIPTION_DRIFT_ALERT_WINDOW_MS = 24 * 60 * 60_000;

/**
 * ENG-873: hourly Stripe-to-dl subscription reconciliation (read-only, alert-only on drift).
 * Lists every live dl.new plan subscription from Stripe and compares it with dl's mirrored
 * account subscriptions; emails the owner one alert listing any drift. Repeating drift with the
 * same signature is alerted at most once a day. Unclaimed paid Checkouts are not drift.
 */
export async function runSubscriptionReconcile(env: Env, fetcher: Fetch, now: () => number, force = false): Promise<SubscriptionDrift | undefined> {
  if (!env.DIRECTORY) return undefined;
  const directoryStub = directoryFor(env, "cron:subscription-reconcile", now);
  const at = now();
  const config = applyOverrides(readFreeConfig(env as unknown as Record<string, unknown>), await directoryStub.overrides());
  const key = config.stripe?.secretKey;
  const prices = config.stripe?.prices ?? {};
  if (!key || Object.keys(prices).length === 0) return undefined;
  if (!force && !(await directoryStub.claimGuardAlert("subscriptions-reconcile", at, SUBSCRIPTION_RECONCILE_WINDOW_MS))) return undefined;
  const stripeSubs: StripePlanSubscription[] = [];
  try {
    let startingAfter: string | undefined;
    for (let page = 0; page < 20; page++) {
      const query: Record<string, unknown> = { status: "all", limit: 100 };
      if (startingAfter) query.starting_after = startingAfter;
      const listing = await stripeRequest(fetcher, key, "GET", "/v1/subscriptions", query);
      const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
      for (const sub of data) {
        if (typeof sub.id !== "string") continue;
        const isPlan = planOfPrice(prices, subscriptionPrice(sub)) !== undefined || sub.metadata?.product === "plan";
        if (!isPlan) continue;
        const status = typeof sub.status === "string" ? sub.status : "";
        if (status !== "active" && status !== "past_due" && status !== "trialing") continue;
        const fromMeta = parseAccountId(sub.metadata?.account_id);
        const customerId = idOf(sub.customer);
        const owner = fromMeta ?? (customerId ? await directoryStub.customerOwner(customerId) : undefined);
        if (owner === undefined) {
          // An unclaimed paid Checkout is expected (claim flow / claim-expiry sweep owns it), not drift.
          const row = await directoryStub.paidCheckoutBySubscription(sub.id);
          if (row && row.claimed_by === null) continue;
        }
        stripeSubs.push({ subscriptionId: sub.id, status, account: owner ?? null });
      }
      const last = data[data.length - 1];
      if (listing.has_more !== true || typeof last?.id !== "string" || last.id === startingAfter) break;
      startingAfter = last.id;
    }
  } catch (error) {
    console.error("subscription reconcile: Stripe listing failed", error instanceof StripeError ? `stripe ${error.status}` : error instanceof Error ? error.name : "error");
    return undefined;
  }
  const drift = reconcileSubscriptions(await directoryStub.subscriptionMirror(), stripeSubs);
  if (drift.ok) return drift;
  const signature = JSON.stringify([
    drift.stripeOnly.map((s) => `${s.subscriptionId}:${s.account ?? "?"}:${s.status}`).sort(),
    drift.dlOnly.map((d) => `${d.account}:${d.state}`).sort(),
    drift.statusMismatch.map((m) => `${m.account}:${m.stripe}:${m.dl}`).sort(),
  ]);
  if (!force && !(await directoryStub.claimGuardAlert(`subscriptions-drift:${signature}`, at, SUBSCRIPTION_DRIFT_ALERT_WINDOW_MS))) return drift;
  const lines = [
    ...drift.stripeOnly.map((s) => `Stripe only: subscription ${s.subscriptionId} (${s.status})${s.account === null ? ", no dl account" : `, account ${accountIdOf(s.account)}`}`),
    ...drift.dlOnly.map((d) => `dl only: account ${accountIdOf(d.account)} is ${d.state} on dl but has no live Stripe subscription`),
    ...drift.statusMismatch.map((m) => `Status differs: account ${accountIdOf(m.account)} is ${m.stripe} in Stripe, ${m.dl} on dl`),
  ];
  const count = drift.stripeOnly.length + drift.dlOnly.length + drift.statusMismatch.length;
  await deliver({ config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now }, [
    { subject: `dl.new: subscription drift: ${count} account(s) differ from Stripe`, text: `Hourly Stripe-to-dl reconciliation found ${count} difference(s). Nothing was changed automatically; check the Stripe Dashboard and dl's admin:\n${lines.join("\n")}` },
  ]);
  return drift;
}

/** ENG-588: how often each guard alert repeats while the condition lasts. */
export const GUARD_ALERT_WINDOW_MS = 15 * 60_000;

/**
 * ENG-897: the display names of every model the upstream serves in the live config. An auto-pause
 * writes `providerStatus.<upstream>`, so it takes the upstream off for all of them, not just the
 * model whose failures triggered it.
 */
export function autoPauseAffectedModels(config: FreeConfig, upstream: string): string[] {
  const ids = providerSettings(config, upstream as ProviderId).models;
  return [...new Set(ids.map((id) => modelById(id)?.name ?? id))];
}

/** ENG-897: the provider-wide scope line appended to the applied pause's email and Slack text. */
export function autoPauseScopeLine(upstream: string, names: readonly string[]): string {
  return `\nPaused provider-wide: ${upstream} is off for all ${names.length} model(s) it serves: ${names.join(", ")}. Requests for them route to other upstreams where one exists.`;
}

/**
 * ENG-385: the auto-rollback's cron step. Checks the last minutes' failure rates, applies the
 * queued pauses (emailing the owner and posting to Slack), and alerts on a poor model. Never
 * throws: the caller wraps it.
 *
 * ENG-588 guards both kinds of pause, because a pause that leaves a model with no upstream, or
 * that takes every upstream at once, is how the free tier goes dark (Sina: existential risk):
 * - several upstreams failing in the same check pause none of them (it is most likely our side);
 * - an auto-pause never takes a model's last working upstream away;
 * - a manual `providerStatus.<upstream>` = "paused" through /admin/config is refused (409) for
 *   the same reason, unless the request says `"force": true`.
 */

export async function runUpstreamSafety(env: Env, fetcher: Fetch, now: () => number): Promise<void> {
  // The Slack webhook is optional: without it the emails still go out, and nothing throws.
  const slack = env.SLACK_ALERT_WEBHOOK_URL;
  if (!env.DIRECTORY) return;
  const envConfig = readFreeConfig(env as unknown as Record<string, unknown>);
  const at = now();
  const directoryStub = directoryFor(env, "cron:upstream-safety", now);
  const result = await directoryStub.checkUpstreamSafety(at);
  const config = applyOverrides(envConfig, await directoryStub.overrides());
  const target = { config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now };
  // Apply queued safety actions before optional reporting RPCs or network delivery.
  // A reporting failure or older Directory must not prevent an existing safety action.
  const pending: Array<{ alert: Alert; slackText: string; decisions: typeof result.decisions }> = [];
  const send = async (alert: Alert, slackText: string, decisions: typeof result.decisions) => {
    pending.push({ alert, slackText, decisions });
  };
  const queue = await directoryStub.takeAutoPauseQueue(at);
  // ENG-588: 2+ distinct upstreams failing in one check is most likely our side (a bad request
  // shape, our own timeout), and pausing all of them is how every model goes dark at once.
  const failing = [...new Set(result.decisions.map((decision) => decision.upstream))];
  if (failing.length >= 2) {
    for (const job of queue) {
      if (failing.includes(job.upstream)) await directoryStub.dropAutoPause(job.upstream, job.model, job.queueId);
    }
    if (await directoryStub.claimGuardAlert("correlated-failure", at, GUARD_ALERT_WINDOW_MS)) {
      const alert = correlatedFailureAlert(result.decisions);
      alert.text += "\n" + result.decisions.map((d) => d.slack).join("\n");
      await send(alert, alert.subject + "\n" + alert.text, result.decisions);
    }
  } else if (queue.length > 0) {
    // ENG-588: never the last upstream of a model. The spend says which upstreams are out of credit.
    const spend = (await directoryStub.gate(at)).providerSpend;
    // ENG-588: `config` is read once, before this loop, so a pause applied earlier in the same run
    // is not in it. Rows stay queued across runs, so the queue can hold one model on two upstreams
    // while only one is failing now; without this set the second job would pause too and leave the
    // model dark. Every upstream whose pause this run applied counts as gone for the next job.
    const pausedThisRun = new Set<string>();
    for (const job of queue) {
      const dark = modelsLeftDarkByRoute(config, spend, job.upstream, pausedThisRun);
      if (dark.length > 0) {
        await directoryStub.dropAutoPause(job.upstream, job.model, job.queueId);
        if (await directoryStub.claimGuardAlert(`last-upstream:${job.upstream}`, at, GUARD_ALERT_WINDOW_MS)) {
          const alert = lastUpstreamAlert(job.upstream, job.model, dark.map((model) => model.name));
          const decision = result.decisions.find((d) => d.upstream === job.upstream && d.model === job.model);
          if (decision) alert.text += "\n" + decision.slack;
          await send(alert, alert.subject + "\n" + alert.text, decision ? [decision] : []);
        }
        continue;
      }
      if (!(await directoryStub.applyAutoPause(job.upstream, job.model, job.queueId, at))) continue;
      pausedThisRun.add(job.upstream);
      const decision = result.decisions.find((entry) => entry.upstream === job.upstream && entry.model === job.model);
      if (!decision) continue;
      const scope = autoPauseScopeLine(job.upstream, autoPauseAffectedModels(config, job.upstream));
      const alert = autoPauseAlert(decision);
      alert.text += scope;
      await send(alert, decision.slack + scope, [decision]);
    }
  }
  try {
    // Method absence during a rolling deploy is as harmless as a failed reporting read.
    const breakdown = typeof directoryStub.upstreamFailureBreakdown === "function"
      ? await directoryStub.upstreamFailureBreakdown(at, 10) : [];
    for (const row of breakdown) {
      const line = row.upstream + " / " + row.model + ": our first-byte timeouts: " + row.timeouts + "; provider failures/rate limits: " + row.providerFailures + (row.contentTimeouts ? "; our content-head timeouts: " + row.contentTimeouts : "") + ". Reporting window: last 10 minute buckets. Auto-pause policy and counting are unchanged.";
      const covered = pending.filter((p) => p.decisions.some((d) => d.upstream === row.upstream && d.model === row.model));
      for (const notice of covered) {
        notice.alert.text += "\nReporting separately: " + line;
        notice.slackText += "\nReporting separately: " + line;
      }
      if (row.timeouts + (row.contentTimeouts ?? 0) <= 0) continue;
      // Mark covered pairs too, avoiding an extra timeout-only page on the next tick.
      const claimed = await directoryStub.claimGuardAlert("first-byte-timeout:" + row.upstream + ":" + row.model, at, GUARD_ALERT_WINDOW_MS);
      if (covered.length === 0 && claimed) {
        // Observational only, so Slack-only on purpose: Sina's inbox should only get alerts that
        // need a human. Do not add deliver(target, [alert]) here.
        const alert: Alert = { subject: "dl router: upstream timeout observations on " + row.upstream + " / " + row.model, text: line + " Observational only; no routing settings were changed." };
        if (env.PRODUCT_ENG_WEBHOOK_URL) await postSlackText(env.PRODUCT_ENG_WEBHOOK_URL, PRODUCT_ENG_OWNER_MENTION + " " + alert.subject + "\n" + alert.text, fetcher, 5000, "first-byte timeouts");
      }
    }
  } catch (error) {
    console.error("upstream safety: failure breakdown unavailable", error instanceof Error ? error.name : "error");
  }
  for (const { alert, slackText } of pending) {
    await deliver(target, [alert]);
    if (slack) await postSlackText(slack, slackText, fetcher, 5000, "upstream safety");
  }
  // ENG-571: a notice means users are seeing errors now (sustained, 15 minutes, at least 15%,
  // once per model per hour), so it stays immediate: email plus one line to #product-eng. Never
  // #dl-feedback: without that webhook only the email goes, which is the point of the change.
  const productEng = env.PRODUCT_ENG_WEBHOOK_URL;
  for (const decision of result.userErrors) {
    await deliver(target, [userErrorAlert(decision)]);
    if (productEng) void postSlackText(productEng, decision.slack, fetcher, 5000, "user errors");
  }
  // One roll-up line a day (09:00 SGT), silent when nothing fired. A claim, not a clock check
  // alone, so a duplicated cron can't post it twice.
  try {
    if (new Date(at).getUTCHours() === 1 && productEng && (await directoryStub.claimGuardAlert("user-error-rollup", at, 20 * 3_600_000))) {
      const line = userErrorRollup(await directoryStub.userErrorRollupRows(at));
      if (line) void postSlackText(productEng, line, fetcher, 5000, "user errors roll-up");
    }
  } catch (error) {
    console.error("upstream safety: user-error roll-up failed", error instanceof Error ? error.name : "error");
  }
}

/** ENG-821: global routing eligibility, never a particular caller's refusal. */
export function modelAvailability(config: FreeConfig, gate: ProviderGate): ModelAvailability[] {
  return FREE_MODELS.filter((model) => {
    if (model.ultraFastOnly) return true; // Fast-plan product, checked as a Fast route below.
    if (!isRegistryProvider(model.provider)) return model.enabledByDefault !== false;
    // Missing keys and pauses must not hide enabled models from the check.
    // ENG-1223: the allowlisted OpenRouter pilot does not make a model enabled.
    return upstreamsOf(model).some(({ provider }) => isRegistryProvider(provider) && provider !== "openrouter" && providerSettings(config, provider).models.includes(model.id));
  }).map((model) => {
    const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
    let route = routeServing(model, gate, config, undefined, model.ultraFastOnly === true);
    const block = isRegistryProvider(model.provider) ? registryRoute(config, model, spend).block : undefined;
    // Match the registry fallback rule without caller-specific access gates.
    if (!route && block && FALLBACK_BLOCKS.includes(block) && model.fallback) {
      const backup = modelById(model.fallback);
      if (backup) route = routeServing(backup, gate, config);
    }
    const detail = route
      ? "Usable route: " + route.provider + " / " + route.model.id + (route.model.id !== model.id ? " (fallback)." : ".")
      : upstreamsOf(model).map(({ provider }) => provider + ": " + (isProviderId(provider) ? upstreamBlock(config, model, provider, spend) ?? (providerSpec(provider).allowlistedOnly === true ? "allowlisted/Fast-only for this route" : "not eligible for this route") : "no usable route")).join("; ");
    return { model: model.id, name: model.name, usable: route !== undefined, detail };
  });
}

export async function runInternalAlerts(env: Env, fetcher: Fetch, now: () => number): Promise<void> {
  const at = now();
  const stub = directoryFor(env, "cron:internal-alerts", now);
  const gate = await stub.gate(at);
  const config = applyOverrides(readFreeConfig(env as unknown as Record<string, unknown>), gate.overrides);
  const alerts = await stub.internalRoutingAlerts(at, modelAvailability(config, gate), weeklyBudgets(config, gate.providerSpend));
  await deliver({ config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now }, alerts);
  if (env.PRODUCT_ENG_WEBHOOK_URL) {
    for (const alert of alerts) {
      await postSlackText(env.PRODUCT_ENG_WEBHOOK_URL, PRODUCT_ENG_OWNER_MENTION + " " + alert.subject + "\n" + alert.text, fetcher, 5000, "internal routing alerts");
    }
  }
}

/** ENG-1035: alerts when more than 2% of paid DeepSeek Standard traffic in a UTC hour is served off the paid list. */
export async function runPaidOffListAlert(env: Env, fetcher: Fetch, now: () => number): Promise<void> {
  if (!env.DIRECTORY) return;
  const at = now();
  const stub = directoryFor(env, "cron:paid-off-list-alert", now);
  const config = applyOverrides(readFreeConfig(env as unknown as Record<string, unknown>), await stub.overrides());
  if (config.tieredSpeedRouting !== true) return;
  const paidList = tieredSpeedRules(config).priority.paid;
  if (paidList.length === 0) return;
  // Method absence during a rolling deploy is harmless: the alert starts after the Directory updates.
  if (typeof stub.paidRequestsByUpstream !== "function") return;
  const hourEnd = Math.floor(at / 3_600_000) * 3_600_000;
  const hourStart = hourEnd - 3_600_000;
  const rows = await stub.paidRequestsByUpstream(hourStart, hourEnd, DEEPSEEK_MODEL);
  const alert = paidOffListAlert(hourStart, hourEnd, paidList, rows);
  if (!alert) return;
  if (!(await stub.claimGuardAlert(`paid-off-list:${hourStart}`, at, 23 * 3_600_000))) return;
  const slack = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
  if (slack) await postSlackText(slack, `${PRODUCT_ENG_OWNER_MENTION} ${alert.subject}\n${alert.text}`, fetcher, 5000, "paid off-list");
}

/** The speed probes' cron run (probes.ts): one probe per model that can serve, recorded in the Directory. */
/** Pruning steps (DirectoryObject.pruneRawLogs, PRUNE_BATCH_ROWS rows of each raw table) at most per 10-minute tick. */
export const PRUNE_STEPS_PER_RUN = 10;

/**
 * Drops raw request log and session events older than `rawLogKeepDays`, a bounded step at a time,
 * each its own short call so requests run in between. At most PRUNE_STEPS_PER_RUN steps a tick:
 * a backlog clears over several ticks.
 */
async function pruneRawLogs(env: Env, now: () => number): Promise<void> {
  const config = readFreeConfig(env as unknown as Record<string, unknown>);
  const directoryStub = directoryFor(env, "cron:prune-raw-logs", now);
  for (let step = 0; step < PRUNE_STEPS_PER_RUN; step++) {
    const result = await directoryStub.pruneRawLogs(now(), config.rawLogKeepDays);
    if (!result.more) return;
  }
}

/** ENG-902: one bounded batch of the retained raw request log into request_finance per tick. */
async function backfillRequestFinance(env: Env, at: number): Promise<void> {
  const directoryStub = directoryFor(env, "cron:backfill-request-finance", () => at);
  const result = await directoryStub.backfillRequestFinance(REQUEST_FINANCE_BACKFILL_ROWS);
  await directoryStub.noteRequestFinanceTick({ at, copied: result.copied });
}

/** ENG-1148: one bounded batch of the pre-deploy retained raw request log into supplier_cost_daily per tick. */
async function backfillSupplierCostDaily(env: Env, at: number): Promise<void> {
  const directoryStub = directoryFor(env, "cron:backfill-supplier-cost", () => at);
  await directoryStub.backfillSupplierCostDaily(at, PRUNE_BATCH_ROWS);
}

/** ENG-926: builds the cached admin dashboard CSVs (referrals, upstreams) from one dashboard() read. */
async function buildDashboardCsvBodies(
  directoryStub: ReturnType<typeof directory>,
  envConfig: FreeConfig,
  config: FreeConfig,
  paused: boolean,
  now: number,
  topWeek?: number,
): Promise<Record<"referrals" | "upstreams", string>> {
  const [data, spend] = await Promise.all([
    directoryStub.dashboard({
      now,
      adminIds: [...envConfig.adminGithubIds],
      limits: {
        weeklyTokens: config.weeklyTokens,
        weeklyUsd: config.perPersonWeeklyUsdCap ?? null,
        levels: { basicTokens: config.basicWeeklyTokens, basicUsd: config.basicWeeklyUsdCap ?? null, starterTokens: config.starterWeeklyTokens, starterUsd: config.starterWeeklyUsdCap ?? null },
      },
      policy: policyOf(envConfig),
      ...(topWeek !== undefined && Number.isFinite(topWeek) ? { topWeek } : {}),
    }),
    directoryStub.spend(now),
  ]);
  const view = spendView(envConfig, config, paused, spend);
  return {
    referrals: await dashboardCsv("referrals", data, view).text(),
    upstreams: await dashboardCsv("upstreams", data, view).text(),
  };
}

/** ENG-926: the 10-minute tick rebuilds only missing or older-than-60-minute CSV entries. */
export async function refreshDashboardCsvCache(env: Env, now: () => number): Promise<void> {
  const directoryStub = directoryFor(env, "cron:dashboard-csv-cache", now);
  const at = now();
  const cached = await Promise.all([
    directoryStub.dashboardCsv("referrals"),
    directoryStub.dashboardCsv("upstreams"),
  ]);
  if (cached.every((row) => row !== null && Number.isFinite(row.builtAt) && row.builtAt >= 0 && row.builtAt <= at && at - row.builtAt <= 60 * 60 * 1000)) return;

  const startedAt = now();
  const envConfig = readFreeConfig(env as unknown as Record<string, unknown>);
  const gate = await directoryStub.gate(at);
  const config = applyOverrides(envConfig, gate.overrides);
  // ENG-1180 step 2: while adminReportsOff is on (the heavy admin reports are off the Directory),
  // the tick skips the heavy dashboard/spend build too; the dashboard CSV routes are 503 then.
  if (config.adminReportsOff) return;
  const paused = envConfig.paused || gate.paused;
  const bodies = await buildDashboardCsvBodies(directoryStub, envConfig, config, paused, at);
  const builtAt = now();
  await Promise.all([
    directoryStub.saveDashboardCsv("referrals", bodies.referrals, builtAt),
    directoryStub.saveDashboardCsv("upstreams", bodies.upstreams, builtAt),
  ]);
  console.log(`dashboard csv cache: built in ${Math.max(0, now() - startedAt)} ms`);
}

async function runProbes(env: Env, fetcher: Fetch, now: () => number, at: number): Promise<void> {
  const envConfig = readFreeConfig(env as unknown as Record<string, unknown>);
  const directoryStub = directoryFor(env, "cron:probes", now);
  const gate = await directoryStub.gate(now());
  const config = applyOverrides(envConfig, gate.overrides);
  if (!config.speedProbes || config.paused || gate.paused) return;
  const targets = probeTargets(config, gate.providerSpend, at);
  // One at a time, so no probe's timing includes another's.
  const alerts: Alert[] = [];
  for (const target of targets) alerts.push(...(await directoryStub.recordProbe(await probeOnce(fetcher, config, target, now), policyOf(envConfig))));
  if (alerts.length > 0) await deliver({ config, env, fetch: fetcher, base: config.publicUrl ?? DEFAULT_PUBLIC_URL, now }, alerts);
}

/**
 * GET /v1/me. Besides the allowance (with this week's referral bonus included; `remaining` is
 * 0 while queued): `plan`, `topupTokensLeft`, `queue` (null, or `{position, etaAt}`),
 * `referral` and `offers`. See the README for the exact shapes.
 */
// ─── Paid plans: catalogue, usage, fallback setting (plans.ts, plan-usage.ts) ──

/** Part A's account numbers for accounts made by the paid sign-up start here (CONTRACT.md). */
const PAID_ACCOUNTS_FROM = 2 ** 50;

/**
 * The plan catalogue with the GPT-6 launch bonus's state (`bonus.fullyClaimed`: no room for new
 * subscribers). Part A's pages and Checkout read this (or `planCatalogFor`).
 */
export async function planCatalogFor(c: Ctx) {
  const gate = await runtime(c);
  const status = await directory(c).gpt6BonusStatus(undefined, bonusProjection(gate.config, gate, c.now()));
  return planCatalog(gate.config, status, c.now());
}

/**
 * One account's plan usage this week (plan-usage.ts planUsageView): what the dashboard shows. `at`:
 * a time in an earlier week to read that week's meters instead (this week and the four before it
 * are kept); the plan is today's.
 */
export async function planUsageFor(c: Ctx, githubId: number, at = c.now()) {
  c.callerId ??= githubId;
  const gate = await runtime(c);
  const stackedUntil = gate.config.planStackedUntil[String(githubId)];
  const budgetOn = gate.config.planBudgetOn !== false && !(stackedUntil !== undefined && c.now() < stackedUntil);
  const person = account(c, githubId);
  const [state, meters, bonus, packs] = await Promise.all([
    person.planState(c.now(), PLAN_METER_MODELS, gate.config),
    person.meters(c.now(), at),
    directory(c).gpt6BonusStatus(githubId, bonusProjection(gate.config, gate, c.now())),
    person.packsActive(at),
  ]);
  // ENG-514: the effective uncapped state (the account's guard AND the global coordinator). The
  // coordinator is asked only when the flag is on and the plan is eligible, never on every load.
  // ENG-1119: the test bar and state are this week's only; a past week keeps its stored meters.
  const testApplies = weekStart(at) === weekStart(c.now()) && gate.config.deepseekUncappedTest === true && (state.tier === "plus" || state.tier === "max");
  const coordinator = testApplies ? await stopLossState(c.env, c.now()) : undefined;
  const deepseekTest = testApplies
    ? deepseekTestEffective({ plan: state.tier, on: true, latchGuardUsd: state.deepseekTestLatchGuardUsd ?? 0, spendUsd: state.deepseekTestSpendUsd ?? 0, now: at, coordinator })
    : undefined;
  // ENG-882: a trial or a plan still trialing shows its own meter instead of the shared budget.
  const trialShown = accountTrialView(state.trial, gate.config, at) !== null || (await person.billing()).trialing === true;
  return planUsageView({ state, meters, config: gate.config, bonus, packs, deepseekTest, trial: trialShown, budgetOn, currentWeek: weekStart(at) === weekStart(c.now()), now: at });
}

/**
 * One account's plan bars and GPT-6 launch bonus (`/web/account` `limits` and `gpt6Bonus`,
 * CONTRACT.md): null without a plan or without the bonus.
 */
export async function planAccountFor(c: Ctx, githubId: number, now = c.now()) {
  const gate = await runtime(c);
  const person = account(c, githubId);
  const [state, meters] = await Promise.all([person.planState(now, PLAN_METER_MODELS, gate.config), person.meters(now)]);
  const bonus = state.tier === "none" ? { granted: false, fullyClaimed: false } : await directory(c).gpt6BonusStatus(githubId, bonusProjection(gate.config, gate, now));
  return {
    state,
    meters,
    limits: planLimitsView({ state, meters, config: gate.config, deepseekTest: gate.config.deepseekUncappedTest === true && (state.tier === "plus" || state.tier === "max") ? deepseekTestEffective({ plan: state.tier, on: true, latchGuardUsd: state.deepseekTestLatchGuardUsd ?? 0, spendUsd: state.deepseekTestSpendUsd ?? 0, now, coordinator: await stopLossState(c.env, now) }) : undefined, now }),
    gpt6Bonus: bonusAccountView({ state, meters, config: gate.config, granted: bonus.granted, now }),
  };
}

/**
 * Grants the GPT-6 launch bonus to an account that just started paying, when it is on and a new
 * subscriber still fits the projection (gpt6-bonus.ts): paying users get it right away, so the
 * welcome email can say so. The request-time conditions (Autopilot only, the pre-send guard,
 * the $2/week meter, credit left) still apply to every use. True when the account holds it.
 */
export async function grantLaunchBonus(c: Ctx, githubId: number): Promise<boolean> {
  const gate = await runtime(c);
  const now = c.now();
  if (!gate.config.paidPlans) return false;
  const projection = bonusProjection(gate.config, gate, now);
  const block = bonusBlock({ config: gate.config, paying: true, paidSince: now, agent: undefined, remainingCreditUsd: projection.remainingCreditUsd, now });
  if (block !== undefined && block !== "waiting") return false;
  return (await directory(c).gpt6BonusGrant(githubId, projection)).granted;
}

/** GET /v1/plans: public, like /v1/status. */
async function plansPublic(c: Ctx): Promise<Response> {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "cache-control": "public, max-age=60" };
  if (c.request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const [catalog, gate] = await Promise.all([planCatalogFor(c), runtime(c)]);
  // The launch offer, as /web/plans has it: `promo`, and each plan's first-month price while it runs.
  const promo = promoView(gate.config, c.now());
  const plans = catalog.plans.map((plan) => {
    const price = isPlanId(plan.id) ? PLANS[plan.id].priceUsd : undefined;
    // Lite and the Fast line are never discounted (ENG-454, Sina 6 Dec).
    return { ...plan, priceUsd: price ?? null, promoPriceUsd: promo.active && price !== undefined && promo.percentOff !== null && isPlanId(plan.id) && promoPlan(plan.id) ? promoPrice(price, promo.percentOff) : null };
  });
  const trials = trialsOffer(gate.config, await directory(c).trialBudgets(gate.config, c.now()));
  // ENG-940: the per-plan speed floors from the live routing rules (never a measured median).
  const speed = await publicSpeedFloors(c, policyOf(gate.config));
  // ENG-982: the Free plan offer, exactly as /web/plans has it (free-plan.ts), only while its switch is on.
  const freePlan = freePlanOn(gate.config) ? { freePlan: freePlanOffer(gate.config, capacityFull((await directory(c).freePlanWeek(c.now())).usd, gate.config)) } : {};
  return json({ ...catalog, plans, promo, trials, speed, ...freePlan }, 200, cors);
}

/** GET /v1/speed: public, like /v1/plans (ENG-940). The per-plan speed floors from the live routing rules. */
async function speedPublic(c: Ctx): Promise<Response> {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "cache-control": "public, max-age=600" };
  if (c.request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const gate = await runtime(c);
  return json(await publicSpeedFloors(c, policyOf(gate.config)), 200, cors);
}

/** GET /v1/usage: the caller's plan usage this week (a sign-in, a server key or a tool key). */
async function usage(c: Ctx): Promise<Response> {
  const identity = await authenticate(c, { keys: true, toolKeys: true, autopilotKeys: true });
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  return json(await planUsageFor(c, identity.githubId));
}

/** POST /v1/plan/fallback {on: boolean}: fall back to DeepSeek at a model's limit (on, the default) or refuse. */
async function planFallback(c: Ctx): Promise<Response> {
  const identity = await authenticate(c, {});
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const body = await readJson(c);
  if (!body || typeof body.on !== "boolean") return apiError(400, "invalid_request", 'Send {"on": true} or {"on": false}.');
  await account(c, identity.githubId).setPlanFallback(body.on);
  return json({ fallback: body.on });
}

async function me(c: Ctx): Promise<Response> {
  const identity = await authenticate(c, { keys: true, toolKeys: true, autopilotKeys: true, tryKeys: true });
  if (identity instanceof Response) return identity;
  // ENG-706: a try key's state, as the frozen contract reads it: minimal shape, 200 even when
  // spent or expired (so the CLI can read it and start the sign-in that claims it).
  if (identity.via === "try") {
    const { config } = await runtime(c);
    const found = await directory(c).tryKeyStatus(identity.tryKeyId!, config, config.cachedTokenWeight, c.now());
    if (!found) return apiError(401, "invalid_token", API_KEY_MISSING_MESSAGE);
    if (found.state === "claimed") return tryClaimedError();
    return json({
      plan: "try",
      try: {
        state: found.state,
        expiresAt: new Date(found.row.expires_at).toISOString(),
        realTokens: config.tryKeyRealTokens,
        usedRealTokens: found.row.real,
      },
      models: [DEEPSEEK_MODEL],
    });
  }
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  c.callerId = identity.githubId;
  const { config, person } = await runtime(c);
  const limits = allocated(config, limitsFor(config, person?.bonusTokens, person?.level ?? "full", person?.batchFlagged === true, onTrial(config, identity.githubId, person?.admittedAt), person?.trialBonusTokens), identity.githubId, person, c.now());
  const allowance = await account(c, identity.githubId).allowance(c.now(), limits);
  if (!allowance.exists) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  // ENG-751: the Ultra Fast entry is offered to an account with Fast-plan capacity (its current
  // tier or a kept Fast plan); the other offered models are listed as before.
  const planState = config.paidPlans ? await account(c, identity.githubId).planState(c.now(), [], config) : undefined;
  const capacityModels = offeredModels(config, { ultrafast: planState !== undefined && hasFastCapacity(planState) });
  // A Pro subscriber isn't waiting for anything; their place is kept if Pro ends.
  const queue = allowance.plan === "pro" ? null : (person?.queue ?? null);
  const view = allowanceView(allowance);
  // Experiment R1's marker: only a client that can render the line sends it (dl's week-status.ts
  // sends `r1=1`). An old client's plain `?week=1` must not be assigned, or the experiment is
  // diluted by accounts that never see the line (ENG-478).
  const r1 = c.url.searchParams.get("r1");
  return json({
    login: identity.login,
    githubId: identity.githubId,
    /** The contact email given at sign-in (the caller's own), or null; dl prefills it in its forms. */
    "email": person?.email ?? null,
    status: allowance.status,
    // No level here: publicly there is only Free and Pro (`plan`). The internal level shows only
    // in the budgets it sets.
    /** The thresholds a Full account must clear, from the effective config. */
    thresholds: levelThresholds(config),
    /** The GitHub signals the level came from, as numbers only. */
    signals: person?.signals ?? null,
    allowance: queue ? { ...view, remaining: 0 } : view,
    /** Both weekly dollar budgets (also in `allowance.budgets`): GPT-6 (every GPT-6 model) and DeepSeek. */
    budgets: view.budgets,
    /**
     * Each model's weekly allowance, so a client can show what each one has left; null tokens: no
     * token cap. `tokensPerWeek`, `usedThisWeek` and `remaining` are counted tokens (cached input
     * at `mix.cachedTokenWeight`); `realTokensPerWeek` and `realUsedThisWeek` are the same as real
     * tokens at the plan mix (`mix.label`), the numbers to show a person.
     */
    pools: Object.fromEntries(
      POOLS.map((pool) => {
        const p = allowance.pools[pool];
        const real = (counted: number) => Math.round(realFromCounted(counted, config.cachedTokenWeight));
        return [
          pool,
          {
            tokensPerWeek: p.tokensPerWeek,
            usedThisWeek: p.usedThisWeek,
            remaining: queue ? 0 : p.remaining,
            realTokensPerWeek: p.tokensPerWeek === null ? null : real(p.tokensPerWeek),
            realUsedThisWeek: real(p.usedThisWeek),
            family: familyOfPool(pool),
            resetsAt: new Date(allowance.resetsAt).toISOString(),
            models: capacityModels.filter((model) => model.pool === pool).map((model) => model.id),
          },
        ];
      }),
    ),
    /** How counted tokens become real ones: the plan mix, its label and the cached-token weight. */
    mix: mixView(config.cachedTokenWeight),
    models: capacityModels.map((model) => model.id),
    /**
     * The models outside the free allowance (providers.ts `plans` "pro"; Kimi K3.1), stated
     * upfront: with paid plans on, a model the account's plan includes (Kimi on Plus, Max and the
     * team tiers) carries the plan's weekly allowance and one without it points at the plans that
     * carry it; otherwise the legacy dl Pro ration. `text` is one line to show as it is.
     */
    proModels: await proModelsView(c, config, identity.githubId, allowance.plan, planState),
    /**
     * The free models with a weekly cap a person on every plan (GLM 5.3 Flash on Open Relay):
     * the cap in dollars and about how many tokens, what is left and when it resets, the model that
     * serves past it, and one line to show as it is.
     */
    cappedModels: await cappedModelsView(c, config, identity.githubId),
    /** The part of the allowance (0 to 1) other agents launched by dl (dl claude, dl opencode) get: 1 by default, the same as Autopilot. */
    otherHarnessShare: config.otherHarnessShare,
    plan: allowance.plan,
    topupTokensLeft: allowance.topupTokensLeft,
    /** ENG-719: each bonus in real tokens (grants, packs, claims, referrals), soonest expiry first. */
    bonuses: bonusRows(await account(c, identity.githubId).tokenGrants(c.now()), config.cachedTokenWeight),
    /** Dollar top-ups: usage dollars left and when the soonest-expiring one with usage left ends. */
    topupUsdLeft: allowance.topupUsdLeft,
    topupUsdExpiresAt: allowance.topupUsdExpiresAt === null ? null : new Date(allowance.topupUsdExpiresAt).toISOString(),
    pro: allowance.plan === "pro" || allowance.proPeriodEnd !== null
      ? { periodEnd: allowance.proPeriodEnd === null ? null : new Date(allowance.proPeriodEnd).toISOString(), cancelAtPeriodEnd: allowance.proCancelAtPeriodEnd }
      : null,
    "queue": queue ? { position: queue.position, etaAt: new Date(queue.etaAt).toISOString(), waiting: queue.waiting } : null,
    referral: person?.referral
      ? {
          code: person.referral.code,
          link: linkFor(config, person),
          joined: person.referral.joined,
          activeThisWeek: person.referral.activeThisWeek,
          bonusTokensPerWeek: person.bonusTokens,
          bonusCapPerWeek: config.referralBonusCap,
          /**
           * Whether the referral bonus is added to this account's allowance: only Full-level free
           * accounts get it (levelLimits), never Pro. Clients hide the bonus line when false.
           */
          bonusApplies: allowance.plan !== "pro" && (limits.level ?? "full") === "full",
        }
      : null,
    offers: offers(config, { paid: allowance.plan === "pro" }),
    /** Monthly dl.new subscriptions: the primary conversion path; the top-up above remains secondary. */
    subscriptions: await bestEffort("plan catalogue not available for /v1/me", () => subscriptionOffers(c, config)),
    /**
     * The one-time trial, for an account admitted at or after the trial cutoff: `{tokens, used,
     * remaining, ended}` (tokens counted as prompt with cached, plus completion, every free model
     * together). Null for everyone else (grandfathered accounts keep the weekly free allowance).
     */
    trial: trialView(allowance),
    /**
     * dl Pro's prompt, when this free account's week of open models is used up and Pro is
     * offered: `{text, price, upgradeUrl}`, else null. `?prompt=shown` (dl status) counts it as seen.
     */
    proPrompt: await (async () => {
      const prompt = queue ? null : accountProPrompt(c, config, identity.githubId, allowance);
      if (prompt && c.url.searchParams.get("prompt") === "shown") await countPro(c, "seen", identity.githubId);
      return prompt?.view ?? null;
    })(),
    /**
     * Only with `?week=1` (dl's first-tokens line): the plan's week of DeepSeek, see planWeek.
     * `r1` is present only when the client sent its marker, so an old client's `?week=1` gets no
     * arm and writes no funnel row (ENG-478).
     */
    ...(c.url.searchParams.get("week") === "1"
      ? {
          week: await planWeek(c, identity.githubId),
          ...(r1 ? { r1: await r1View(c, identity.githubId, person, r1) } : {}),
        }
      : {}),
  });
}

/**
 * /v1/me `week` (asked for with `?week=1`): this week of the default model on the account's plan
 * (a paid plan's DeepSeek limit, or dl.new's Free plan) in real tokens at the plan mix (95.5%
 * caching applied): `{tokensPerWeek, usedAtMix, leftAtMix, label, resetsAt, packLeftAtMix,
 * kimiLeftAtMix}`, or null without one. `packLeftAtMix` is the real-token balance of the
 * account's unexpired top-up packs (0 when there are none); `kimiLeftAtMix` is the paid plan's
 * Kimi week left in real tokens, or null when the plan has no Kimi row (always null on Free).
 * A live trial's own meter is what is enforced, so it is what is reported (`trial: true`, and no
 * `resetsAt`: a trial has no weekly reset), never the plan's or the Free plan's week (ENG-478).
 * On a paid plan DeepSeek, Hy4 and GLM share one weekly budget (plans.ts PLAN_MODEL_RATES), so
 * `tokensPerWeek` is the plan's DeepSeek-equivalent budget and Hy4 or GLM use reduces
 * `leftAtMix` too, the same rule as plan-limits.ts stillAvailableLine (ENG-478).
 * A paid plan with no DeepSeek limit (ENG-514/U1's no-weekly-cap state) gets `{uncapped: true}`
 * instead of a week: there is no finite number to report.
 * On the Free plan the three week fields are the same plan-mix figures, and the user's own week is
 * added beside them: `realUsed` (prompt with cached, plus output) and `cachingShare` (0..1, or
 * null with no meter row). An existing client that only reads the week fields is unaffected, and
 * the week's allowance is unchanged (ENG-490, display only).
 */
async function planWeek(c: Ctx, githubId: number) {
  const [{ config }, bars, packs] = await Promise.all([runtime(c), planAccountFor(c, githubId), account(c, githubId).packsActive(c.now())]);
  // Counted pack tokens are what is enforced; a person only ever reads the real-token balance.
  const packLeftAtMix = packs.reduce((total, pack) => total + Math.round(pack.left / countedFactor(config.cachedTokenWeight)), 0);
  // A live trial's own meter is what is enforced, so it is what the line reports: a card trial
  // (tier set) must not show the plan's full week, and a no-card trial must not show the Free
  // plan's week (ENG-478). A trial has no weekly reset, so there is no `resetsAt`.
  const trial = bars.state.trial;
  if (trial?.active) {
    const usedReal = realShare(trial.counted, trial.limit, trial.realLimit);
    return {
      trial: true,
      tokensPerWeek: trial.realLimit,
      usedAtMix: usedReal,
      leftAtMix: Math.max(0, trial.realLimit - usedReal),
      label: PLAN_MIX_LABEL,
      packLeftAtMix,
      kimiLeftAtMix: null,
    };
  }
  const paid = bars.limits?.find((limit) => limit.model === DEEPSEEK_MODEL);
  const plan = bars.state.tier;
  if (paid && paid.tokensPerWeek !== null && paid.countedTokensPerWeek !== null && plan !== "none") {
    const kimi = bars.limits?.find((limit) => limit.model === PLAN_MODEL_KEYS.kimi);
    // ENG-745/ENG-753: the budget is summed across the Standard grants, each scaled by its seats.
    // DeepSeek, Hy4 and GLM share one weekly budget, so Hy4 or GLM use must reduce the reported
    // DeepSeek-equivalent number: the same rule as plan-limits.ts stillAvailableLine (ENG-478).
    const budget = capacityBudget(bars.state, config, bars.state.extra, c.now());
    // ENG-1119: usage served uncapped this week stays out of the shared budget after a latch.
    const exempt = deepseekTestExempt(bars.state);
    const exemptCounted = exempt.counted > 0 ? { ...bars.state.counted, [DEEPSEEK_MODEL]: Math.max(0, (bars.state.counted[DEEPSEEK_MODEL] ?? 0) - exempt.counted) } : bars.state.counted;
    const exemptDrawn = bars.state.budgetDrawnUnits !== undefined && exempt.budgetUnits > 0 ? Math.max(0, bars.state.budgetDrawnUnits - exempt.budgetUnits * BUDGET_UNITS) : bars.state.budgetDrawnUnits;
    const budgetLeft = config.planBudgetOn !== false && budget !== undefined
      ? budget.countedUnits - planBudgetUsed(plan, exemptCounted, config, exemptDrawn)
      : Infinity;
    // The DeepSeek row's own cap is a safety net inside the budget; whichever is smaller binds.
    const dsLeft = paid.countedTokensPerWeek - paid.countedUsed;
    const leftCounted = Math.max(0, Math.min(dsLeft, budgetLeft));
    const leftAtMix = Math.round(leftCounted / countedFactor(config.cachedTokenWeight));
    // The plan's DeepSeek-equivalent weekly budget, the same number dl.new/pricing prints, but
    // never more than DeepSeek's own row: Starter's 62M cap sits under its 66.7M budget, and
    // reporting the budget there would claim use on an untouched account.
    const tokensPerWeek = Math.round(Math.min(paid.tokensPerWeek, budget?.realUnits ?? paid.tokensPerWeek));
    return {
      tokensPerWeek,
      usedAtMix: Math.max(0, tokensPerWeek - leftAtMix),
      leftAtMix,
      label: PLAN_MIX_LABEL,
      resetsAt: paid.resetsAt,
      packLeftAtMix,
      kimiLeftAtMix: kimi && kimi.tokensPerWeek !== null && kimi.usedAtPlanMix !== null ? Math.max(0, kimi.tokensPerWeek - kimi.usedAtPlanMix) : null,
    };
  }
  // A paused Free plan (state off) refuses requests, so it has no week to report: printing the
  // plan's full 10M would claim tokens that can't be used (ENG-478). Same guard as the request
  // path (`onFree` below), so the line shows exactly when requests would be served.
  if (bars.state.tier === "none" && bars.state.freePlan && freePlanOn(config)) {
    const free = freePlanView({ on: freePlanOn(config), counted: bars.state.counted[DEEPSEEK_MODEL] ?? 0, config, meters: bars.meters, now: c.now() });
    // `tokensPerWeek` / `usedAtMix` / `leftAtMix` stay the plan-mix week an installed dl already
    // prints (real tokens at 95.5% caching, clamped to the cap), so its line keeps its own frame and
    // never reads "1.7M of 1.5M". The user's own two numbers are additive (ENG-490): `realUsed` and
    // their `cachingShare`. No ceiling field: the week's allowance is unchanged (Sina, 15 Dec).
    return {
      tokensPerWeek: free.tokensPerWeek,
      usedAtMix: free.usedAtMix,
      leftAtMix: free.leftAtMix,
      realUsed: free.realUsed,
      cachingShare: free.cachingShare,
      label: PLAN_MIX_LABEL,
      resetsAt: free.resetsAt,
      packLeftAtMix,
      kimiLeftAtMix: null,
    };
  }
  // A paid plan with no DeepSeek limit: the no-weekly-cap state ENG-514 (U1) would create. There
  // is no finite number to report, so the client is told that rather than shown nothing.
  if (bars.state.tier !== "none") return { uncapped: true, label: PLAN_MIX_LABEL, packLeftAtMix, kimiLeftAtMix: null };
  return null;
}

/**
 * /v1/me `r1` (with `?week=1&r1=...`): experiment R1's arm for this account, and its funnel rows.
 * Only a client that can render the line sends `r1` (dl's week-status.ts sends `r1=1`; the shown
 * beacon sends `r1=shown`), so an old client's plain `?week=1` is never assigned: assigning it
 * would dilute the experiment with accounts that never see the line (ENG-478). `r1_assigned` is
 * written once per account ever (both arms) only when the marker is present; `r1_shown` when the
 * client says the line was rendered (`r1=shown`), treatment only. Admins and internal accounts
 * get null.
 */
async function r1View(c: Ctx, githubId: number, person: PersonState | undefined, marker: string) {
  const arm = await r1Arm(githubId, { isAdmin: c.config.adminGithubIds.has(githubId), internal: person?.internal === true });
  if (arm === null) return { arm };
  if (marker) {
    await funnelEventOnce(c, { id: `r1_assigned:${githubId}`, at: c.now(), event: "r1_assigned", account: githubId, props: { arm } });
    if (arm === "treatment" && marker === "shown") {
      await recordFunnel(c, { id: `r1_shown:${githubId}:${c.now()}`, at: c.now(), event: "r1_shown", account: githubId, props: { arm } });
    }
  }
  return { arm };
}

/** /v1/me `proModels`: every offered Pro-only model, with the plan's allowance or the Pro ration. */
async function proModelsView(c: Ctx, config: FreeConfig, githubId: number, plan: Plan, planState?: PlanState) {
  const models = offeredModels(config).filter((model) => proOnly(config, model));
  if (models.length === 0) return [];
  const isAdmin = c.config.adminGithubIds.has(githubId);
  // Paid plans (plans.ts): a model the account's plan includes (Kimi K3.1 on Plus, Max and the
  // team tiers) is shown with that plan's weekly allowance; a plan without it points at the
  // plans that carry it, never at the retired dl Pro (ENG-886). An old dl Pro subscriber (legacy
  // `plan` "pro" with no paid-plan tier) keeps the legacy ration below.
  const legacyPro = !isAdmin && plan === "pro" && (planState === undefined || planState.tier === "none");
  if (config.paidPlans && !legacyPro) {
    const limits = planState !== undefined ? capacityLimits(planState, config, planState.extra, c.now()) : [];
    return models.map((model) => {
      const limit = limits.find((entry) => entry.model === model.id);
      if (limit !== undefined && limit.realTokens > 0) {
        return {
          id: model.id,
          name: model.name,
          provider: model.provider,
          access: "pro" as const,
          available: true,
          usdPerWeek: null,
          approxTokensPerWeek: limit.realTokens,
          ration: null,
          text: `${planDisplayName(model)} is included with your plan: ${allowanceTokens(limit.realTokens)} tokens a week (resets Mon 00:00 UTC).`,
        };
      }
      if (isAdmin) {
        return {
          id: model.id,
          name: model.name,
          provider: model.provider,
          access: "pro" as const,
          available: true,
          usdPerWeek: null,
          approxTokensPerWeek: null,
          ration: null,
          text: `${planDisplayName(model)} is available to admins.`,
        };
      }
      return {
        id: model.id,
        name: model.name,
        provider: model.provider,
        access: "pro" as const,
        available: false,
        usdPerWeek: null,
        approxTokensPerWeek: null,
        ration: null,
        text: proModelPlansText(model, config, c.now()),
      };
    });
  }
  const available = plan === "pro" || isAdmin;
  const weekUsd = available && !isAdmin ? await directory(c).personProviderWeek(githubId, c.now()) : undefined;
  return models.map((model) => {
    const cap = personCapUsd(config, model);
    const approxTokensPerWeek = cap === undefined ? null : approxTokens(model, cap);
    // Admins aren't held to it, so they get no ration.
    const ration = available && !isAdmin ? rationView(config, model, weekUsd, c.now()) : null;
    return {
      id: model.id,
      name: model.name,
      provider: model.provider,
      access: "pro" as const,
      available,
      usdPerWeek: cap ?? null,
      approxTokensPerWeek,
      ration,
      text: proModelText(model, available, approxTokensPerWeek, ration),
    };
  });
}

/** The /v1/me line for a model the account's plan doesn't include: the plans that carry it and their weekly allowance. */
function proModelPlansText(model: FreeModel, config: FreeConfig, now: number = Date.now()): string {
  const offers = STANDARD_PLANS.flatMap((tier) => {
    const limit = planLimitFor(tier, model.id, config, undefined, now);
    return limit !== undefined && limit.realTokens > 0 ? [`${planTitle(tier)} (${allowanceTokens(limit.realTokens)} tokens a week)`] : [];
  });
  const name = planDisplayName(model);
  if (offers.length === 0) return `${name} isn't included in a plan right now.`;
  const plans = offers.length === 1 ? offers[0]! : `${offers.slice(0, -1).join(", ")} and ${offers.at(-1)!}`;
  return `${name} is on ${plans}. See the plans: https://dl.new/pricing`;
}

/** /v1/me `cappedModels`: every offered model with a per-person weekly cap that isn't Pro-only. */
async function cappedModelsView(c: Ctx, config: FreeConfig, githubId: number) {
  const models = offeredModels(config).filter((model) => capped(config, model) && !proOnly(config, model));
  if (models.length === 0) return [];
  const isAdmin = c.config.adminGithubIds.has(githubId);
  const weekUsd = isAdmin ? undefined : await directory(c).personProviderWeek(githubId, c.now());
  return models.map((model) => {
    const cap = personCapUsd(config, model)!;
    const approxTokensPerWeek = approxTokens(model, cap);
    const ration = isAdmin ? null : rationView(config, model, weekUsd, c.now());
    const fallback = model.fallback ? modelById(model.fallback) : undefined;
    const after = fallback ? `then ${fallback.name}` : "then other free models";
    const text = !ration
      ? `${model.name}: free, about ${formatRationTokens(approxTokensPerWeek)} tokens a week, ${after}.`
      : ration.remainingUsd <= 0
        ? `${model.name}: this week's free tokens are used up; ${fallback?.name ?? "other free models"} serves until it resets on ${resetDay(ration.resetsAt)}.`
        : `${model.name}: about ${formatRationTokens(ration.approxTokensLeft)} of ${formatRationTokens(ration.approxTokensPerWeek)} free tokens left this week (resets ${resetDay(ration.resetsAt)}), ${after}.`;
    return {
      id: model.id,
      name: model.name,
      // The upstream it's listed under (GLM 5.3 Flash: DeepInfra while it's configured, else Open Relay).
      provider: listedUpstream(config, model) ?? model.provider,
      access: accessOf(config, model),
      usdPerWeek: cap,
      approxTokensPerWeek,
      ration,
      fallback: fallback?.id ?? null,
      text,
    };
  });
}

/** The one line /v1/me gives a Pro-only model: the perk for a free account, the ration left for Pro. */
function proModelText(model: FreeModel, available: boolean, approxTokensPerWeek: number | null, ration: ReturnType<typeof rationView>): string {
  const perWeek = approxTokensPerWeek ? `about ${formatRationTokens(approxTokensPerWeek)} tokens a week` : null;
  if (!available) return perWeek ? `${model.name} is a dl Pro perk: ${perWeek}, then DeepSeek.` : `${model.name} is a dl Pro perk.`;
  if (!ration) return `${model.name} is included with dl Pro.`;
  if (ration.remainingUsd <= 0) return `${model.name}: this week's dl Pro ration is used up. It resets on ${resetDay(ration.resetsAt)}; DeepSeek keeps working.`;
  return `${model.name} with dl Pro: about ${formatRationTokens(ration.approxTokensLeft)} of ${formatRationTokens(ration.approxTokensPerWeek)} tokens left this week (resets ${resetDay(ration.resetsAt)}).`;
}

/** `{tokens, used, remaining, ended}` for a trial account, else null. */
function trialView(allowance: Allowance): { tokens: number; used: number; remaining: number; ended: boolean } | null {
  const trial = allowance.trial;
  return trial ? { tokens: trial.tokens, used: Math.min(trial.used, trial.tokens), remaining: Math.max(0, trial.tokens - trial.used), ended: trial.ended } : null;
}

// ─── Billing ────────────────────────────────────────────────────────────────

function billingReady(c: Ctx, product?: Product): Response | undefined {
  const { stripe } = c.config;
  // Pro is priced inline (stripe.ts proPriceData): only the top-up needs a Stripe Price id.
  const price = product === "topup" ? stripe.priceTopup : "n/a";
  if (!stripe.secretKey || !price) return apiError(503, "billing_unavailable", "Paid plans aren't available yet. Your own key and the free tier still work.");
  return undefined;
}

/**
 * POST /v1/billing/checkout {product: "pro" | "topup"} → {url}: a Stripe Checkout page with
 * Stripe Tax and the billing address. Needs a signed-in access token (not a server key).
 */
async function billingCheckout(c: Ctx): Promise<Response> {
  const identity = await authenticate(c);
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const body = (await readJson(c)) ?? {};
  const product = body.product;
  if (product !== "pro" && product !== "topup") return apiError(400, "invalid_request", 'Send {product: "pro"} or {product: "topup"}.');
  // The old dollar top-up sells below cost: a paid account never buys it (ENG-366). Paid plans
  // buy the DeepSeek top-up pack (POST /v1/topup/checkout) or move up a plan.
  if (product === "topup") {
    const state = await account(c, identity.githubId).planState(c.now(), [], c.config);
    if (state.tier !== "none") return apiError(403, "topup_not_for_plans", "The dollar top-up is for the free tier. Paid plans buy the DeepSeek top-up pack instead.");
  }
  // A top-up's quantity in $1 units (default the minimum); the buyer can still change it on Checkout, within the range.
  const range = c.config.offers.topup;
  const quantity = body.quantity === undefined || body.quantity === null ? range.minQuantity : Number(body.quantity);
  if (product === "topup" && (!Number.isInteger(quantity) || quantity < range.minQuantity || quantity > range.maxQuantity)) {
    return apiError(400, "invalid_request", `quantity must be a whole number from ${range.minQuantity} to ${range.maxQuantity}.`);
  }
  return checkoutFor(c, identity, product, quantity, c.config.stripe);
}

/**
 * The refusal of a new Pro checkout while Pro isn't offered (`proOffered` off): 403
 * pro_not_offered. The top-up and the billing portal still work.
 */
function proNotOffered(): Response {
  return apiError(403, "pro_not_offered", "dl Pro isn't open to new subscribers. A one-time top-up still works: type /upgrade in dl.");
}

/** A Stripe Checkout page for `product`, returning to the URLs in `stripe` (the CLI's, or dl.new's web sign-up). */
async function checkoutFor(c: Ctx, identity: Identity, product: Product, quantity: number, stripe: FreeConfig["stripe"]): Promise<Response> {
  const range = c.config.offers.topup;
  const unavailable = billingReady(c, product);
  if (unavailable) return unavailable;
  const person = account(c, identity.githubId);
  const { config } = await runtime(c);
  const allowance = await person.allowance(c.now(), limitsFor(config));
  if (!allowance.exists) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  // ENG-1135: checkout guards — a throwaway email domain is refused, and the per-network and
  // per-account Checkout-session caps apply (2 per network an hour, 3 per signed-in account a day).
  const checkoutPerson = await directory(c).getPerson(identity.githubId);
  if (domainBlocked(checkoutPerson?.email ?? undefined, config.checkoutBlockedDomains)) {
    return apiError(403, "checkout_domain_blocked", "This email domain can't be used to buy a plan. Use a different email, or contact support.", { retryable: false });
  }
  const guardKeys = checkoutSessionKeys({ network: c.ipNet, account: identity.githubId });
  const netRetry = await limited(c, guardKeys.networkKey, LIMITS.checkoutNet);
  if (netRetry !== undefined) return rateLimited(netRetry);
  if (guardKeys.accountKey !== undefined) {
    const acctRetry = await limited(c, guardKeys.accountKey, LIMITS.checkoutAccount);
    if (acctRetry !== undefined) return rateLimited(acctRetry);
  }
  if (allowance.status === "blocked") return blockedError();
  if (allowance.status === "suspended") return apiError(403, "suspended", "This account is suspended from the free tier.");
  if (product === "pro" && allowance.plan === "pro") return apiError(409, "already_pro", "This account already has Pro. Manage it from the billing portal.");
  if (product === "pro" && !config.proOffered) return proNotOffered();
  // dl Pro's funnel: an Upgrade click (from Autopilot's /upgrade, the limit's screen, or dl.new).
  if (product === "pro") await countPro(c, "clicked", identity.githubId);
  const billing = await person.billing();
  try {
    const session = await createCheckout(c.fetch, {
      product,
      config: stripe,
      githubId: identity.githubId,
      login: identity.login,
      customerId: billing.customerId,
      idempotencyKey: crypto.randomUUID(),
      proPriceCents: Math.round(config.offers.pro.priceUsdMonthly * 100),
      ...(product === "topup" ? { topup: { quantity, minQuantity: range.minQuantity, maxQuantity: range.maxQuantity } } : {}),
    });
    return json({ url: session.url });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't start the checkout. Try again in a minute.");
    throw error;
  }
}

/**
 * POST /v1/topup/checkout {pack} → {url}: the DeepSeek top-up pack's Checkout (ENG-366), for a
 * paying account. Same auth as /v1/billing/checkout. The pack is priced inline from config, so no
 * Stripe Price has to exist. 403 pack_not_available when the account isn't on a paid plan, is on
 * a trial, or names no pack on sale. 402 topup_limit when the account has already bought this
 * week's pack (packsPerWeek, Monday 00:00 UTC): the next pack opens when the week does.
 */
async function topupPackCheckout(c: Ctx): Promise<Response> {
  const identity = await authenticate(c);
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const body = (await readJson(c)) ?? {};
  const { config } = await runtime(c);
  const person = account(c, identity.githubId);
  const allowance = await person.allowance(c.now(), limitsFor(config));
  if (!allowance.exists) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  if (allowance.status === "blocked") return blockedError();
  if (allowance.status === "suspended") return apiError(403, "suspended", "This account is suspended from the free tier.");
  const state = await person.planState(c.now(), [], config);
  // ENG-514: no pack while the test has this account uncapped — there is nothing to top up.
  const test =
    config.deepseekUncappedTest === true && (state.tier === "plus" || state.tier === "max")
      ? deepseekTestEffective({ plan: state.tier, on: true, latchGuardUsd: state.deepseekTestLatchGuardUsd ?? 0, spendUsd: state.deepseekTestSpendUsd ?? 0, now: c.now(), coordinator: await stopLossState(c.env, c.now()) })
      : undefined;
  const eligibility = packEligibility({ plan: state.tier, trial: state.trial?.active === true, pack: packById(config.topupPacks, body.pack), uncapped: test?.uncapped === true });
  if (!eligibility.available) return apiError(403, "pack_not_available", packRefusalMessage(eligibility.reason), { reason: eligibility.reason });
  // ENG-471: one pack a week (Monday 00:00 UTC), counted before any Stripe session is made.
  // ENG-454 slice 2: Lite's pack has no weekly ceiling (`unlimited`), so it never hits this.
  if (!packCanBuyNow(eligibility.pack, await person.packsGrantedSince(weekStart(c.now())))) {
    return apiError(402, "topup_limit", packWeekLimitMessage(c.now()), {
      reason: "pack_week",
      nextAvailableAt: new Date(packWeekOpensAt(c.now())).toISOString(),
      pack: eligibility.pack.id,
    });
  }
  const unavailable = billingReady(c, "topup_pack");
  if (unavailable) return unavailable;
  // ENG-1135: the same per-network Checkout-session cap and throwaway-domain refusal as the plan Checkout.
  const packPerson = await directory(c).getPerson(identity.githubId);
  if (domainBlocked(packPerson?.email ?? undefined, config.checkoutBlockedDomains)) {
    return apiError(403, "checkout_domain_blocked", "This email domain can't be used to buy a plan. Use a different email, or contact support.", { retryable: false });
  }
  const packKeys = checkoutSessionKeys({ network: c.ipNet, account: identity.githubId });
  const packNetRetry = await limited(c, packKeys.networkKey, LIMITS.checkoutNet);
  if (packNetRetry !== undefined) return rateLimited(packNetRetry);
  if (packKeys.accountKey !== undefined) {
    const packAcctRetry = await limited(c, packKeys.accountKey, LIMITS.checkoutAccount);
    if (packAcctRetry !== undefined) return rateLimited(packAcctRetry);
  }
  const billing = await person.billing();
  try {
    const session = await createCheckout(c.fetch, {
      product: "topup_pack",
      config: c.config.stripe,
      githubId: identity.githubId,
      login: identity.login,
      customerId: billing.customerId,
      idempotencyKey: crypto.randomUUID(),
      pack: eligibility.pack,
    });
    return json({ url: session.url });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't start the checkout. Try again in a minute.");
    throw error;
  }
}

/** POST /v1/billing/portal → {url}: Stripe's Customer Portal, for cancelling Pro or changing the card. */
async function billingPortal(c: Ctx): Promise<Response> {
  const identity = await authenticate(c);
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const unavailable = billingReady(c);
  if (unavailable) return unavailable;
  const billing = await account(c, identity.githubId).billing();
  if (!billing.customerId) return apiError(404, "no_billing_account", "There is nothing to manage yet: this account hasn't bought anything.");
  try {
    return json(await createPortal(c.fetch, { config: c.config.stripe, customerId: billing.customerId }));
  } catch (error) {
    if (isMissingCustomer(error)) return apiError(404, "no_billing_account", "There is nothing to manage yet: this account hasn't bought anything.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't open the billing portal. Try again in a minute.");
    throw error;
  }
}

/**
 * POST /v1/billing/webhook: Stripe's events, verified with STRIPE_WEBHOOK_SECRET and handled
 * once per event id. Handled: checkout.session.completed,
 * checkout.session.async_payment_succeeded (a delayed payment method settling), invoice.paid,
 * invoice.payment_failed, customer.subscription.updated, customer.subscription.deleted,
 * charge.refunded, charge.dispute.created, charge.dispute.closed and
 * radar.early_fraud_warning.created (ENG-1230 fraud classification); anything else is
 * acknowledged and ignored.
 */
async function billingWebhook(c: Ctx): Promise<Response> {
  const secret = c.config.stripe.webhookSecret;
  if (!secret) return apiError(503, "billing_unavailable", "Billing isn't configured.");
  const raw = await c.request.text();
  const verified = await verifyWebhook(raw, c.request.headers.get("stripe-signature"), secret, c.now());
  if ("error" in verified) return apiError(400, "invalid_signature", `Webhook refused: ${verified.error}.`);
  const { event } = verified;
  if (await directory(c).billingEventSeen(event.id)) return json({ received: true, duplicate: true });
  let outcome: string;
  try {
    outcome = await applyBillingEvent(c, event);
  } catch (error) {
    // ENG-1135: the payment review couldn't read Stripe. 500 so Stripe retries; the event is not
    // recorded as seen, and nothing was granted.
    if (error instanceof PaymentReviewUnavailable) return apiError(500, "review_unavailable", "Payment review couldn't read Stripe; retry.");
    throw error;
  }
  // The owner's email about dl.new plan money (trial, payment, plan change, cancellation): once per
  // event id, and never fails the webhook (owner-payment-alerts.ts).
  await sendOwnerPaymentAlert(c, event);
  // #growth: every payment (new sub, renewal, top-up), once per event id, never fails the
  // webhook (growth-payments.ts). Skips an orphaned renewal that was just refunded. A top-up
  // posts even when the handler ignored it: the money reached Stripe, and #growth should see a
  // payment we may not have granted.
  await sendGrowthPaymentNotice(c, event, outcome);
  await directory(c).markBillingEvent(event.id, event.type, c.now());
  // ENG-1228: one outbox row per live stripe_* event (ids and amounts only), behind the
  // stripeAnalyticsLive runtime setting: off until the new code is at 100%, then switched on once
  // (the config-log time of that switch is the backfill cutover). Catch, log and continue: an
  // analytics failure never fails the webhook or rolls back the billing write.
  try {
    const dir = directory(c);
    const live = applyOverrides(c.config, await dir.overrides()).stripeAnalyticsLive === true;
    if (live) {
      // Resolve the customer once through the existing Directory mapping (one indexed row, no
      // scan); events whose payload has no account_id are the only ones that need it.
      const object = event.data?.object as Record<string, any> | undefined;
      const chargeCustomer = typeof object?.charge === "object" && object?.charge && typeof object.charge.customer === "string" ? object.charge.customer : undefined;
      const customerId = typeof object?.customer === "string" ? object.customer : chargeCustomer;
      let owner: number | undefined;
      let accountId = analyticsAccountOf(event);
      if (!accountId && customerId) {
        owner = await dir.customerOwner(customerId);
        accountId = analyticsAccountOf(event, () => owner);
      }
      await enqueueStripeAnalytics(
        (args) => dir.analyticsEnqueue(args),
        { prices: c.config.stripe.prices ?? {}, ...(accountId ? { accountId } : {}) },
        event,
      );
    }
  } catch (error) {
    console.error("stripe analytics enqueue failed", error instanceof Error ? error.message : "error");
  }
  return json({ received: true, outcome });
}

/** Applies one event. Every step is idempotent on its own, so a retried delivery is harmless. */
async function applyBillingEvent(c: Ctx, event: StripeEvent): Promise<string> {
  // dl.new's plans (paid-web.ts); everything else (dl Pro, top-ups) as before.
  const plan = await applyPlanEvent(c, event);
  if (plan !== undefined) return plan;
  const object = event.data.object;
  const eventAt = event.created;
  const customerId = idOf(object.customer);
  const owner = async (...candidates: unknown[]) => githubIdFrom(...candidates) ?? (customerId ? await directory(c).customerOwner(customerId) : undefined);
  const subscription = async (githubId: number, input: { subscriptionId: string; state: "active" | "past_due" | "canceled"; periodEnd: number | null | undefined; cancelAtPeriodEnd?: boolean }) => {
    const person = account(c, githubId);
    const before = await person.billing();
    const applied = await person.applySubscription({ ...input, ...(customerId ? { customerId } : {}), eventAt });
    if (!applied) return "stale";
    const state = await person.billing();
    // dl Pro's funnel: a cancellation is counted once, when the subscription is first set to end
    // (cancel at period end, from the Customer Portal) or ends without that.
    const ending = (s: { subscriptionId: string | null; proState: string; cancelAtPeriodEnd: boolean }) => s.subscriptionId === input.subscriptionId && (s.proState === "canceled" || s.cancelAtPeriodEnd);
    if (ending(state) && !ending(before)) await countPro(c, "cancelled", githubId);
    const summary = await person.subscriptionSummary();
    await directory(c).mirrorSubscription({ githubId, state: summary.state, periodEnd: summary.periodEnd, eventAt });
    return `pro_${input.state}`;
  };

  switch (event.type) {
    case "checkout.session.completed":
    // A delayed payment method (Pay by Bank, Pix, some SEPA) completes the Checkout unpaid and
    // settles later: the same grant, and the payment_status guards below keep the unpaid one out.
    case "checkout.session.async_payment_succeeded": {
      const githubId = githubIdFrom(object.client_reference_id, object.metadata?.github_id);
      if (githubId === undefined) return "ignored";
      if (customerId) {
        await directory(c).mapCustomer(customerId, githubId);
        await account(c, githubId).setCustomer(customerId);
      }
      const product = object.metadata?.product ?? (object.mode === "subscription" ? "pro" : "topup");
      // The DeepSeek top-up pack (ENG-366): real tokens at the plan mix, scoped to DeepSeek, for
      // the pack's days, once per Checkout Session (buyPack is idempotent on pack:<session>).
      if (product === "topup_pack") {
        if (object.payment_status !== "paid") return "unpaid";
        const { config } = await runtime(c);
        const pack = packFromSession(object.metadata as Record<string, unknown> | undefined, config.topupPacks);
        if (!pack) return "unknown_pack";
        const createdAt = eventAt * 1000;
        const paidCents = cents(object.amount_subtotal ?? object.amount_total);
        // ENG-874: enforce the weekly ceiling at grant time too, not only at Checkout creation.
        // packFromSession reads metadata, which does not carry unlimited/perWeek; config does.
        const rules = packById(config.topupPacks, pack.id) ?? pack;
        const weekLimit = rules.unlimited === true ? undefined : { since: weekStart(createdAt), perWeek: packsPerWeek(rules) };
        const granted = await account(c, githubId).buyPack({
          sessionId: String(object.id),
          tokens: packCounted(pack, config.cachedTokenWeight),
          createdAt,
          expiresAt: createdAt + pack.days * DAY_MS,
          ...(weekLimit ? { weekLimit } : {}),
        });
        if (granted.refused === "week_limit") {
          const key = c.config.stripe.secretKey;
          let paymentIntent = idOf(object.payment_intent);
          let refund: Record<string, any> | null = null;
          let refundError: string | null = null;
          try {
            if (!key) refundError = "Stripe isn't configured";
            else {
              if (!paymentIntent) {
                const session = await stripeRequest(c.fetch, key, "GET", `/v1/checkout/sessions/${encodeURIComponent(String(object.id))}`);
                paymentIntent = idOf(session.payment_intent);
              }
              if (!paymentIntent) refundError = "no payment on the Checkout Session";
              else {
                refund = await stripeRequest(
                  c.fetch,
                  key,
                  "POST",
                  "/v1/refunds",
                  { payment_intent: paymentIntent, reason: "duplicate", metadata: { checkout: String(object.id), dl_reason: "pack_week_limit" } },
                  `pack-week-limit-refund-${object.id}`,
                );
              }
            }
          } catch (error) {
            refundError = error instanceof Error ? error.message : String(error);
          }
          if (refund) {
            await sendGrowthRefundNotice(c, {
              reason: "duplicate",
              amountCents: typeof refund.amount === "number" ? Math.round(refund.amount) : null,
              currency: typeof refund.currency === "string" ? refund.currency : "usd",
            });
          }
          const weekPacks = (await account(c, githubId).packsActive(c.now())).filter((row) => row.createdAt >= weekStart(createdAt)).map((row) => row.id);
          const refundLine = refund
            ? `Stripe refunded it (refund ${typeof refund.id === "string" ? refund.id : "unknown"}, ${typeof refund.amount === "number" ? `${refund.amount} ${typeof refund.currency === "string" ? refund.currency : "usd"}` : "amount unknown"}).`
            : `Not refunded: ${(refundError ?? "unknown error").replace(/\.$/, "")}. Refund it in the Stripe Dashboard.`;
          await alert(c, [{
            subject: "dl.new: second top-up pack in one week not granted",
            text: `Account ${accountIdOf(githubId)} (GitHub ${githubId}) paid for top-up pack ${pack.id} in Checkout Session ${String(object.id)}, but this week's pack was already granted (${weekPacks.length > 0 ? weekPacks.join(", ") : "an earlier pack"}). ${refundLine}`,
          }]);
          return "topup_pack_week_limit";
        }
        await alert(c, [await directory(c).recordPayment({ id: String(object.id), githubId, kind: "topup", amountCents: paidCents, at: createdAt })].filter(isAlert));
        return "topup_pack_granted";
      }
      if (product === "topup") {
        if (object.payment_status !== "paid") return "unpaid";
        const { legacyTokens, usageMultiplier, validDays } = c.config.offers.topup;
        const createdAt = eventAt * 1000;
        const paidCents = cents(object.amount_subtotal ?? object.amount_total);
        if (object.metadata?.topup_kind === "usd") {
          // Usage dollars: what was paid before tax (quantity × the unit price) times the multiplier.
          const usd = topupUsage(paidCents, usageMultiplier);
          if (usd <= 0) return "ignored";
          await account(c, githubId).grantCredit({ id: String(object.id), usd, createdAt, expiresAt: createdAt + validDays * DAY_MS });
          await alert(c, [await directory(c).recordPayment({ id: String(object.id), githubId, kind: "topup", amountCents: paidCents, at: createdAt })].filter(isAlert));
          return "topup_granted";
        }
        // A checkout started under the old token top-up: the tokens it was sold with, for 30 days.
        await account(c, githubId).grantTopup({ id: String(object.id), tokens: legacyTokens, createdAt, expiresAt: createdAt + LEGACY_TOPUP_DAYS * DAY_MS });
        await alert(c, [await directory(c).recordPayment({ id: String(object.id), githubId, kind: "topup", amountCents: paidCents, at: createdAt })].filter(isAlert));
        return "topup_granted";
      }
      const subscriptionId = idOf(object.subscription);
      if (!subscriptionId) return "ignored";
      const outcome = await subscription(githubId, { subscriptionId, state: "active", periodEnd: undefined });
      // dl Pro's funnel: paid (each completed Pro checkout is one event, handled once).
      if (outcome !== "stale") await countPro(c, "paid", githubId);
      return outcome;
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const { subscriptionId, metadata } = invoiceSubscription(object);
      if (!subscriptionId) return "ignored";
      const githubId = await owner(metadata.github_id);
      if (githubId === undefined) return "ignored";
      if (event.type === "invoice.payment_failed") return subscription(githubId, { subscriptionId, state: "past_due", periodEnd: undefined });
      const renewal = object.billing_reason === "subscription_cycle";
      const paidCents = cents(object.total_excluding_tax ?? object.subtotal ?? object.amount_paid);
      await alert(c, [await directory(c).recordPayment({ id: String(object.id), githubId, kind: "pro", amountCents: paidCents, at: eventAt * 1000, renewal })].filter(isAlert));
      // A first payment of an older (dl Pro) subscription: one row per subscription, renewals keep it.
      if (paidCents > 0) await recordFunnel(c, { id: `paid:${subscriptionId}`, at: eventAt * 1000, event: "paid", account: githubId, props: { amountCents: paidCents } });
      return subscription(githubId, { subscriptionId, state: "active", periodEnd: invoicePeriodEnd(object) });
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const githubId = await owner(object.metadata?.github_id);
      if (githubId === undefined || typeof object.id !== "string") return "ignored";
      const outcome = await subscription(githubId, {
        subscriptionId: object.id,
        state: event.type === "customer.subscription.deleted" ? "canceled" : proState(object.status),
        periodEnd: periodEnd(object),
        cancelAtPeriodEnd: cancelsAtPeriodEnd(object),
      });
      // Churn on an older (dl Pro) subscription, once per subscription id.
      if (outcome !== "stale" && event.type === "customer.subscription.deleted") await recordFunnel(c, { id: `cancel:${object.id}`, at: eventAt * 1000, event: "cancelled", account: githubId });
      return outcome;
    }
    case "charge.refunded":
      return applyChargeRefunded(c, object);
    case "charge.dispute.created":
    case "charge.dispute.closed":
      return applyChargeDispute(c, event);
    case "radar.early_fraud_warning.created":
      // ENG-1230: a Stripe early fraud warning classifies the account (confirmed-level, read-only).
      return recordEarlyFraudWarning(c, event);
    default:
      return "ignored";
  }
}

function isAlert(value: Alert | undefined): value is Alert {
  return value !== undefined;
}

function cents(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
}

/**
 * GET /v1/referrals/<code>, public, for the named /r/<code> landing and the dl.new invite page:
 * 200 {valid: true, login, bonusTokensPerWeek, rewardLine?} for an admitted, unsuspended account's
 * code, else 404 {valid: false}. `rewardLine` is the reward terms an invitee is shown while the
 * referral reward is on (ENG-172). Nothing else: no id, usage or dates. Cacheable for 5 minutes.
 */
async function referralLookup(c: Ctx, raw: string): Promise<Response> {
  const retry = await limited(c, `referral:ip:${c.ipNet}`, LIMITS.referralLookupIp);
  if (retry !== undefined) return rateLimited(retry);
  const cache = { "cache-control": "public, max-age=300" };
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return json({ valid: false }, 404, cache);
  }
  const code = normalizeReferralCode(decoded);
  const owner = code ? await directory(c).referralCodeOwner(code) : undefined;
  if (!owner) return json({ valid: false }, 404, cache);
  const { config } = await runtime(c);
  return json(
    {
      valid: true,
      login: owner.login,
      bonusTokensPerWeek: config.referralBonusTokens,
      ...(referralRewardOn(config) ? { rewardLine: referralRewardTerms(config.referralRewardRealTokens, REFERRAL_REWARD_DAYS, config.referralRewardMax) } : {}),
    },
    200,
    cache,
  );
}

/**
 * The free models this person can use: GPT-6 only for people with a GPT-6 budget (admins,
 * personal grants) who pass the GPT-6 trust gate (gpt6-trust.ts) when it is on. While GPT-6 is
 * paused on the free tier, tools reading this (dl opencode, the unknown-model refusal) offer DeepSeek only.
 */
async function modelsFor(c: Ctx, config: FreeConfig, githubId: number, person: Runtime["person"]): Promise<readonly FreeModel[]> {
  // ENG-751: the Ultra Fast entry is offered only to an account with Fast-plan capacity (its
  // current tier or a kept Fast plan); the plan filter below then drops what the plan lacks.
  const planState = await account(c, githubId).planState(c.now(), [], config);
  const listed = await modelsByBudget(c, config, githubId, person, config.paidPlans === true && hasFastCapacity(planState));
  // A registry provider's model this person can't use now (paused, out of credit, its weekly
  // budget or their opt-in cap used) isn't listed: a request for it gets 402 provider_limit.
  const gate = await runtime(c);
  const isAdmin = c.config.adminGithubIds.has(githubId);
  const personProviderWeekUsd = gate.personProviderWeekUsd ?? (isAdmin || !listed.some((model) => isRegistryProvider(model.provider)) ? undefined : await directory(c).personProviderWeek(githubId, c.now()));
  // A Pro-only provider's models (providers.ts `plans`) aren't listed for a free account.
  const plan = await planForProviders(c, config, githubId, listed);
  return listed.filter((model) => blockFor(model, config, { providerSpend: gate.providerSpend, ...(personProviderWeekUsd ? { personProviderWeekUsd } : {}) }, isAdmin, plan, githubId) === undefined);
}

async function modelsByBudget(c: Ctx, config: FreeConfig, githubId: number, person: Runtime["person"], ultraFast = false): Promise<readonly FreeModel[]> {
  const offered = offeredModels(config, { ultrafast: ultraFast });
  if (c.config.adminGithubIds.has(githubId)) return offered;
  // With the trust gate on, GPT-6 is listed only for trusted people, at the trusted budget.
  const trust = await gpt6TrustFor(c, config, githubId);
  if (trust && !trust.trusted) return offered.filter((model) => model.family !== "gpt6");
  const ownLimits = allocated(config, limitsFor(config, person?.bonusTokens, person?.level ?? "full", person?.batchFlagged === true, onTrial(config, githubId, person?.admittedAt), person?.trialBonusTokens), githubId, person, c.now());
  const allowance = await account(c, githubId).allowance(c.now(), trust?.trusted ? withTrustedGpt6Cap(ownLimits, config) : ownLimits);
  const gpt6 = allowance.budgets.gpt6.usdPerWeek;
  return gpt6 !== null && gpt6 <= 0 ? offered.filter((model) => model.family !== "gpt6") : offered;
}

/**
 * Under paid plans, only what the account's plan serves: a paying account its plan's models
 * (Starter DeepSeek, Hy4.1 Flash and GLM 5.3 Flash; Plus and Max those and Kimi), a free trial or a
 * Free plan account DeepSeek only. A client reading the list (dl claude maps Opus to Kimi only when
 * it's here) then never offers a model the plan refuses or serves in another model's place.
 * Admins and accounts without a plan see the list as it was.
 */
async function planModels(c: Ctx, config: FreeConfig, githubId: number, isAdmin: boolean, listed: readonly FreeModel[]): Promise<readonly FreeModel[]> {
  if (!config.paidPlans) return listed;
  const state = await account(c, githubId).planState(c.now(), [], config);
  // ENG-751: the Ultra Fast entry is listed only with Fast-plan capacity (current or kept); an
  // account without it never sees a model it would be refused on.
  const noUltraFast = (models: readonly FreeModel[]) => models.filter((model) => model.ultraFastOnly !== true);
  if (isAdmin) return listed.filter((model) => model.ultraFastOnly !== true || hasFastCapacity(state));
  if (state.trial?.active) return listed.filter((model) => model.id === DEEPSEEK_MODEL);
  // The Free plan serves DeepSeek V4.1 Flash only (a request for another model is served by
  // DeepSeek with a notice, ENG-287): list only what it serves, as Kimi always is for them.
  if (state.tier === "none" && state.freePlan === true && config.freePlan === "on") return listed.filter((model) => model.id === DEEPSEEK_MODEL);
  if (state.tier === "none" || !isPlan(state.tier)) return noUltraFast(listed);
  // ENG-751: every model the account holds now: its Standard plan's models and, with Fast-plan
  // capacity, the Ultra Fast entry (a Fast-only account lists the Ultra Fast entry alone).
  const limits = capacityLimits(state, config, state.extra, c.now());
  return listed.filter((model) => limits.some((limit) => limit.model === model.id));
}

/** The models a caller may list, after the plan and client filters: /v1/models and the Anthropic list share it. */
async function modelList(c: Ctx, identity: Caller): Promise<Response | { config: FreeConfig; listed: readonly FreeModel[]; weekUsd: Partial<Record<string, number>> | undefined }> {
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const { config, person } = await runtime(c);
  // GPT-6 isn't offered to another agent's harness key, or a tool key, while it is Autopilot only (gpt6-clients.ts).
  const harness = otherAgent(identity);
  const isAdmin = c.config.adminGithubIds.has(identity.githubId);
  const offered = (await modelsFor(c, config, identity.githubId, person)).filter((model) => !heldFromClient(model, config.gpt6Clients, harness, isAdmin));
  const listed = await planModels(c, config, identity.githubId, isAdmin, offered);
  const weekUsd = listed.some((model) => capped(config, model)) ? await directory(c).personProviderWeek(identity.githubId, c.now()) : undefined;
  return { config, listed, weekUsd };
}

/** The model ids an account's API key (dl_sk_) may use now: what GET /v1/models lists for that key. */
export async function apiKeyModelIds(c: Ctx, accountNumber: number): Promise<string[]> {
  const { config, person } = await runtime(c);
  const isAdmin = c.config.adminGithubIds.has(accountNumber);
  const offered = (await modelsFor(c, config, accountNumber, person)).filter((model) => !heldFromClient(model, config.gpt6Clients, "tool", isAdmin));
  return (await planModels(c, config, accountNumber, isAdmin, offered)).map((model) => model.id);
}

/** One model as the lists show it (the Anthropic list adds `type: "model"`). */
function modelEntry(config: FreeConfig, model: FreeModel, weekUsd: Partial<Record<string, number>> | undefined, now: number) {
  return {
    id: model.id,
    object: "model",
    // The Ultra Fast entry names no upstream (Fireworks is hidden from public lists, ENG-751).
    owned_by: model.ultraFastOnly === true ? "dl" : isRegistryProvider(model.provider) ? (listedUpstream(config, model) ?? model.provider) : model.provider,
    name: model.name,
    context_window: model.contextWindow,
    max_output_tokens: model.maxOutputTokens,
    vision: model.vision,
    // "free" (DeepSeek: the Free plan), "trusted" (GPT-6), "opt-in" (a credit-limited provider,
    // with its own weekly cap), "pro" (dl Pro only; listed for Pro and admins, never for a free
    // account) or "plan" (a paid-plan model: GLM 5.3 Flash, Hy4.1 Flash; never on Free).
    access: accessOf(config, model),
    // A capped model's weekly ration for this person (Pro-only, or GLM 5.3 Flash's cap), else
    // absent (see /v1/me `proModels` and `cappedModels`).
    ...(capped(config, model) ? { ration: rationView(config, model, weekUsd, now) } : {}),
  };
}

async function models(c: Ctx): Promise<Response> {
  // OpenCode's and Grok Build's harness keys may list them too (dl opencode and dl grok read the list to configure themselves).
  const identity = await authenticate(c, { keys: true, toolKeys: true, harness: ["opencode", "pi", "codex", "grok", "cline"], autopilotKeys: true, tryKeys: true });
  if (identity instanceof Response) return identity;
  // ENG-706: a try key sees DeepSeek V4.1 Flash only: no client ever offers a model it would refuse.
  if (identity.via === "try") {
    const { config } = await runtime(c);
    return json({ object: "list", data: [modelEntry(config, modelById(DEEPSEEK_MODEL)!, undefined, c.now())] });
  }
  const list = await modelList(c, identity);
  if (list instanceof Response) return list;
  return json({ object: "list", data: list.listed.map((model) => modelEntry(list.config, model, list.weekUsd, c.now())) });
}

/**
 * ENG-706: POST /v1/try-keys (no auth) issues an unclaimed try key for a first-run CLI with no
 * sign-in. Frozen contract (16 Dec 18:01 SGT): request {deviceId, deviceName?, tool?}; 200
 * {key, keyId, expiresAt, realTokens, model, baseUrl, anthropicBaseUrl}; every refusal is
 * {error: {code, message, signIn: true}} (any non-200 = fall back to today's GitHub sign-in):
 * 403 try_disabled, 429 try_daily_cap (+resetsAt), 429 try_source_limit, 403 try_datacenter_ip,
 * 429 rate_limited, 400 invalid_request.
 */
async function tryKeysIssue(c: Ctx): Promise<Response> {
  const gate = await runtime(c);
  const config = gate.config;
  if (!config.tryKeyOn) return apiError(403, "try_disabled", TRY_DISABLED_MESSAGE, { signIn: true });
  const retry = await limited(c, `try:ip:${c.ipNet}`, LIMITS.tryIssueIp);
  if (retry !== undefined) return apiError(429, "rate_limited", `Too many requests. Try again in ${retry} seconds.`, { retryAfter: retry, retryable: true, signIn: true }, { "retry-after": String(retry) });
  const body = (await readJson(c)) ?? {};
  if (!isDeviceId(body.deviceId)) return apiError(400, "invalid_request", "Send {deviceId}: 8 to 64 characters of letters, digits, '.', '_' or '-'.", { signIn: true });
  const deviceName = typeof body.deviceName === "string" && /^[\x20-\x7e]{1,64}$/.test(body.deviceName.trim()) ? body.deviceName.trim() : null;
  if (body.tool !== undefined && (typeof body.tool !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(body.tool))) {
    return apiError(400, "invalid_request", "Send {deviceId, deviceName?, tool?}.", { signIn: true });
  }
  const tool = typeof body.tool === "string" ? body.tool : "dl";
  const cf = (c.request as Request & { cf?: RequestCf }).cf;
  const source = cleanTrySource(body.source, cf);
  const network = tryNetworkRefusal(c.ip, cf, config.tryKeyBlockedIps);
  if (network !== undefined) {
    await recordFunnel(c, { id: `try_refuse:${crypto.randomUUID()}`, at: c.now(), event: "try_refused", props: { reason: network, tool } });
    return apiError(403, "try_datacenter_ip", TRY_DATACENTER_MESSAGE, { signIn: true, reason: network });
  }
  const fresh = newTryKey();
  const issued = await directory(c).issueTryKey({
    id: fresh.id,
    keyHash: await sha256Hex(fresh.key),
    hint: fresh.secret.slice(-4),
    deviceId: body.deviceId,
    deviceName,
    tool,
    ipNet: c.ipNet,
    now: c.now(),
    settings: trySettingsOf(config),
    cachedTokenWeight: config.cachedTokenWeight,
    source,
  });
  if (!issued.ok) {
    if (issued.code === "try_daily_cap") return apiError(429, "try_daily_cap", TRY_DAILY_CAP_MESSAGE, { signIn: true, resetsAt: new Date(issued.resetsAt).toISOString() });
    return apiError(429, "try_source_limit", TRY_SOURCE_LIMIT_MESSAGE, { signIn: true });
  }
  const apiBase = new URL(config.webApiUrl).origin;
  return json({
    key: fresh.key,
    keyId: fresh.id,
    expiresAt: new Date(issued.expiresAt).toISOString(),
    realTokens: config.tryKeyRealTokens,
    model: DEEPSEEK_MODEL,
    baseUrl: apiBase,
    anthropicBaseUrl: `${apiBase}/anthropic`,
  });
}

async function events(c: Ctx): Promise<Response> {  // An Autopilot key too: the Autopilot dl launched sends its session events with it.
  const identity = await authenticate(c, { keys: true, harness: true, autopilotKeys: true });
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const body = await readJson(c);
  if (!body || !Array.isArray(body.events)) return apiError(400, "invalid_request", "Send {events: [...]}, at most 100.");
  const allowance = await account(c, identity.githubId).allowance(c.now(), limitsFor((await runtime(c)).config));
  if (!allowance.exists) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  const batch = cleanBatch(body, c.now());
  // dl's own session events for another coding agent say which, whatever the body claimed.
  const cleaned = identity.harness ? batch.map((event) => ({ ...event, props: { ...event.props, harness: identity.harness } })) : batch;
  const accepted = await directory(c).recordEvents(identity.githubId, cleaned, c.now());
  return json({ accepted }, 202);
}

const INVITE_WEEKLY_MS = 7 * DAY_MS;
const INVITE_REQUEST_WINDOW_MS = DAY_MS;
/**
 * POST /v1/invite/shown (ENG-479, ENG-699): the CLI asks for the person's invite line or link.
 * - No body (the after-session line): {show:true, line, link} at most once per account in 7 days,
 *   and only when the reward is on, the account has a code and it made a request since the last
 *   day began (the session that just ended did work). Answering true writes the invite_shown
 *   funnel row (surface "cli").
 * - Body {"surface":"cli-invite"} (`dl invite`, ENG-699): always answers {show:true, line, link}
 *   while the reward is on and the account has a code (no 7-day throttle, no request needed), and
 *   writes the invite_shown row with surface "cli-invite".
 * {show:false} otherwise; never a 4xx for a quiet no.
 *
 * A harness key is allowed: `dl claude` and the other agents run on one, and this answer is the
 * owner's own link; nothing else is charged or exposed.
 */
async function inviteShown(c: Ctx): Promise<Response> {
  const identity = await authenticate(c, { keys: true, toolKeys: true, autopilotKeys: true, harness: true });
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  c.callerId = identity.githubId;
  const { config, person } = await runtime(c);
  const body = await readJson(c);
  const explicit = body?.surface === "cli-invite";
  const code = person?.referral?.code ?? (await directory(c).referralCode(identity.githubId));
  if (!referralRewardOn(config) || !code) return json({ show: false });
  const now = c.now();
  if (!explicit) {
    if (!(await directory(c).requestedSince(identity.githubId, now - INVITE_REQUEST_WINDOW_MS))) return json({ show: false });
    if (await directory(c).inviteShownSince(identity.githubId, now - INVITE_WEEKLY_MS, "cli")) return json({ show: false });
  }
  const link = referralLink(config.referralLinkBase, code);
  const line = referralInviteLine(link, config.referralRewardRealTokens, REFERRAL_REWARD_DAYS, config.referralRewardMax);
  const surface = explicit ? "cli-invite" : "cli";
  const id = explicit ? `invite:${surface}:${identity.githubId}:${crypto.randomUUID()}` : `invite:${surface}:${identity.githubId}:${now}`;
  await recordFunnel(c, { id, at: now, event: "invite_shown", account: identity.githubId, props: { surface } });
  return json({ show: true, line, link });
}

// ─── Autopilot launched by dl ───────────────────────────────────────────────

/**
 * Autopilot keys (`dl_ak_`, accounts.ts; AUTOPILOT_KEY_TTL_MS in account-object.ts): what dl hands
 * the Autopilot it launches instead of the person's dl key, so that Autopilot's requests count as
 * Autopilot (GPT-6 while `gpt6Clients` is "autopilot", the paid plans' GPT-6 launch bonus) while
 * the same dl key in any other tool stays a tool key.
 *
 *   POST   /v1/autopilot-keys              → 201 {id, key, expiresAt, ttlSeconds}
 *   POST   /v1/autopilot-keys/:id/refresh  → {id, expiresAt}: another AUTOPILOT_KEY_TTL_MS
 *   DELETE /v1/autopilot-keys/:id          → {id, revoked: true}
 *
 * Minting and refreshing take the dl key (`dl_sk_`, a tool key) or a sign-in's access token; a
 * key minted from a dl key is refreshed only by that dl key. The Autopilot key itself can only
 * revoke itself, never refresh: dl refreshes it while Autopilot runs, so a copy of it dies within
 * the TTL once dl stops. 409 autopilot_key_limit past MAX_AUTOPILOT_KEYS live at once.
 */
async function autopilotKeys(c: Ctx, rest: string, method: string): Promise<Response> {
  const identity = await authenticate(c, { keys: true, toolKeys: true, autopilotKeys: rest !== "" });
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const person = account(c, identity.githubId);
  // A dl key (or an older `dlk_` tool key) or a sign-in; never a server key or another agent's key.
  const fromKey = identity.via === "key" && identity.keyKind === "tool" ? identity.keyId : undefined;
  if (rest === "") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST.");
    if (identity.via !== "access" && fromKey === undefined) return apiError(403, "forbidden", "Autopilot keys are made from your dl key or a signed-in dl.");
    const created = await person.createAutopilotKey({ ...(fromKey !== undefined ? { parent: fromKey } : identity.sid ? { sid: identity.sid } : {}), now: c.now() });
    if (created.ok) return json({ id: created.id, key: created.key, expiresAt: new Date(created.expiresAt).toISOString(), ttlSeconds: AUTOPILOT_KEY_TTL_MS / 1000 }, 201);
    switch (created.code) {
      case "autopilot_key_limit":
        return apiError(409, "autopilot_key_limit", `At most ${MAX_AUTOPILOT_KEYS} Autopilot sessions started by dl can run at once. Quit one first.`, { max: MAX_AUTOPILOT_KEYS });
      case "not_invited":
        return apiError(403, "not_invited", "This account has no dl plan yet.");
      default:
        return apiError(403, created.code, created.code === "blocked" ? "This account is blocked." : "This account is suspended.");
    }
  }
  const [id, action] = rest.split("/");
  if (!id) return apiError(404, "not_found", `${method} /v1/autopilot-keys/${rest} isn't a route.`);
  // The dl key that minted it (or any sign-in of the account): `parent` limits a dl key to its own.
  const parent = fromKey;
  const owner = identity.via === "access" || fromKey !== undefined;
  if (method === "POST" && action === "refresh") {
    if (!owner) return apiError(403, "forbidden", "Only the dl key that made this Autopilot key can refresh it.");
    const expiresAt = await person.refreshAutopilotKey(id, c.now(), parent);
    if (expiresAt === undefined) return apiError(404, "autopilot_key_not_found", "That Autopilot key expired or isn't yours. Make a new one.");
    return json({ id, expiresAt: new Date(expiresAt).toISOString() });
  }
  if (method === "DELETE" && action === undefined) {
    // An Autopilot key may end only itself.
    if (!owner && !(identity.via === "autopilot" && identity.autopilotKeyId === id)) return apiError(403, "forbidden", "This key can't revoke that Autopilot key.");
    if (!(await person.revokeAutopilotKey(id, parent))) return apiError(404, "autopilot_key_not_found", "No Autopilot key with that id on this account.");
    return json({ id, revoked: true });
  }
  return apiError(404, "not_found", `${method} /v1/autopilot-keys/${rest} isn't a route.`);
}

// ─── Other coding agents through dl (`dl claude`, `dl opencode`) ────────────

/**
 * Harness keys: what `dl claude` hands Claude Code, `dl opencode` OpenCode, `dl pi` Pi, `dl codex`
 * Codex and `dl grok` Grok Build (see HARNESS_KEY in account-object.ts).
 *
 *   POST   /v1/harness-keys {harness: "claude-code" | "opencode" | "pi" | "codex" | "grok" | "cline"}  → 201 {id, key, harness, expiresAt, ttlSeconds, otherHarnessShare}
 *          (a signed-in access token only: not a server key, not another harness key)
 *   POST   /v1/harness-keys/:id/refresh                → {id, expiresAt}: another HARNESS_KEY_TTL_MS
 *   DELETE /v1/harness-keys/:id                         → {id, revoked: true}
 *
 * Refresh and revoke take the access token or that same harness key, so dl needs the sign-in only
 * to start. A Claude Code key works on /anthropic/v1/messages (and count_tokens), an OpenCode,
 * Pi or Grok Build key on /v1/chat/completions and /v1/models, a Codex key on /v1/responses and
 * /v1/models; all on /v1/events, and nowhere else. 403 harness_not_allowed while `allowOtherHarnesses` is off; 409 harness_key_limit past
 * MAX_HARNESS_KEYS running at once.
 */
async function harnessKeys(c: Ctx, rest: string, method: string): Promise<Response> {
  const identity = await authenticate(c, { harness: rest !== "", tryKeys: true });
  if (identity instanceof Response) return identity;
  // ENG-706 (Ash, 16 Dec): a try key is used directly by dl, which puts it into the agent's env;
  // it never mints harness keys. 403 try_unsupported with the sign-in hint, so the CLI falls back.
  if (identity.via === "try") return apiError(403, "try_unsupported", TRY_UNSUPPORTED_MESSAGE, { signIn: true });
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const person = account(c, identity.githubId);
  if (rest === "" && method === "POST") {
    if (identity.via !== "access") return apiError(403, "forbidden", "Harness keys are made from a signed-in dl.");
    const body = await readJson(c);
    const harness = body?.harness;
    if (typeof harness !== "string" || !(HARNESSES as readonly string[]).includes(harness)) {
      return apiError(400, "invalid_request", `Send {harness}: one of ${HARNESSES.join(", ")}.`);
    }
    if (!(await runtime(c)).config.allowOtherHarnesses) {
      await countRefusal(c, "harness_not_allowed", identity.githubId, requestClient(harness as string, "harness_not_allowed"));
      return apiError(403, "harness_not_allowed", harnessNotAllowedMessage(harness as Harness));
    }
    const created = await person.createHarnessKey({ harness: harness as Harness, sid: identity.sid, now: c.now() });
    if (created.ok) {
      // otherHarnessShare: this agent's part of the allowance (1 by default, as Autopilot); dl says so at start when it is less.
      const { otherHarnessShare } = (await runtime(c)).config;
      return json({ id: created.id, key: created.key, harness, expiresAt: new Date(created.expiresAt).toISOString(), ttlSeconds: HARNESS_KEY_TTL_MS / 1000, otherHarnessShare }, 201);
    }
    switch (created.code) {
      case "harness_key_limit":
        return apiError(409, "harness_key_limit", `At most ${MAX_HARNESS_KEYS} ${HARNESS_WORDS[harness as Harness].command} sessions can run at once. Quit one first.`, { max: MAX_HARNESS_KEYS });
      case "blocked":
        return blockedError();
      case "suspended":
        return apiError(403, "suspended", "This account is suspended from the free tier.");
      case "not_invited":
        return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
    }
  }
  const match = /^([a-z0-9]{12})(\/refresh)?$/.exec(rest);
  if (match) {
    const id = match[1]!;
    // A harness key may refresh or end only itself.
    if (identity.via === "key" || (identity.via === "harness" && identity.harnessKeyId !== id)) return apiError(403, "forbidden", "This key can't manage that harness key.");
    if (match[2] && method === "POST") {
      const expiresAt = await person.refreshHarnessKey(id, c.now());
      if (expiresAt === undefined) return apiError(404, "harness_key_not_found", harnessKeyExpiredMessage(identity.harness));
      return json({ id, expiresAt: new Date(expiresAt).toISOString() });
    }
    if (!match[2] && method === "DELETE") {
      if (!(await person.revokeHarnessKey(id))) return apiError(404, "harness_key_not_found", "No harness key with that id on this account.");
      return json({ id, revoked: true });
    }
  }
  return apiError(404, "not_found", `${method} /v1/harness-keys/${rest} isn't a route.`);
}

/** Copies the quota and retry headers of an answer from `chat` onto an Anthropic-shaped one. */
function passHeaders(from: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of from.headers) if (name.startsWith("x-dl-") || name === "retry-after") out[name] = value;
  return out;
}

/** An Anthropic-shaped error answer. */
function anthropicErrorResponse(status: number, message: string, code?: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Response {
  return json(anthropicError(status, message, code, extra), status, headers);
}

/** Our `{error: {code, message, ...}}` answer from `chat` (or `authenticate`) → Anthropic's error shape, our message reworded for Claude Code (or, `tool`, for a tool key). */
async function toAnthropicErrorResponse(response: Response, tool = false): Promise<Response> {
  const body = parseJson(await response.text()) as { error?: Record<string, unknown> } | undefined;
  const error = body?.error ?? {};
  const code = typeof error.code === "string" ? error.code : undefined;
  const message = typeof error.message === "string" ? (tool ? forTool(error.message) : forHarness(error.message)) : "The request was refused.";
  const status = errorStatus(response.status, error.retryable === true, code);
  const extra: Record<string, unknown> = {};
  for (const key of ["resetsAt", "retryAfter", "trial", "share", "signIn", "model", "reason"]) if (error[key] !== undefined) extra[key] = error[key];
  return anthropicErrorResponse(status, message, code, passHeaders(response), extra);
}

/**
 * The Anthropic Messages endpoint for Claude Code through `dl claude` (see anthropic.ts):
 * `POST /anthropic/v1/messages` (Claude Code adds `?beta=true`),
 * `POST /anthropic/v1/messages/count_tokens` and `GET /v1/models` (an Anthropic client's model
 * list). Auth is a harness key, or a tool key (any
 * Anthropic-style tool, tool-keys.ts), as `x-api-key` or `Authorization: Bearer`. Served by DeepSeek unless it names Kimi exactly, and
 * goes through `chat` like any other: the same reservation, caps, trial, Pro, queue, dl-only
 * check and refusals, with the allowance scaled by `otherHarnessShare`.
 */
async function anthropic(c: Ctx, path: string, method: string): Promise<Response> {
  const list = method === "GET" && path === "/v1/models";
  if (!list && (method !== "POST" || (path !== "/v1/messages" && path !== "/v1/messages/count_tokens"))) {
    return anthropicErrorResponse(404, `${method} /anthropic${path} isn't a route: send POST /anthropic/v1/messages.`, "not_found");
  }
  const identity = await authenticate(c, { harness: ["claude-code"], apiKeyHeader: true, keys: true, toolKeys: true, tryKeys: true });
  if (identity instanceof Response) return toAnthropicErrorResponse(identity);
  const tool = identity.keyKind === "tool";
  const tryKey = identity.via === "try";
  if (identity.via !== "harness" && !tool && !tryKey) return anthropicErrorResponse(401, "Use the key dl claude sets (run dl claude), or an API key from dl api-key.", "invalid_token");
  // ENG-706: a try key's Anthropic model list is DeepSeek V4.1 Flash alone.
  if (list && tryKey) {
    const { config } = await runtime(c);
    const entry = { type: "model", ...modelEntry(config, modelById(DEEPSEEK_MODEL)!, undefined, c.now()) };
    return json({ data: [entry], has_more: false, first_id: entry.id, last_id: entry.id });
  }
  if (list) {
    const listed = await modelList(c, identity);
    if (listed instanceof Response) return toAnthropicErrorResponse(listed, tool);
    const data = listed.listed.map((model) => ({ type: "model", ...modelEntry(listed.config, model, listed.weekUsd, c.now()) }));
    return json({ data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
  }
  const raw = await c.request.text();
  const bodyBytes = new TextEncoder().encode(raw).length;
  if (bodyBytes > MAX_BODY_BYTES) return anthropicErrorResponse(413, "The request body is larger than 8 MB.", "request_too_large");
  const input = parseJson(raw);
  if (!input || typeof input !== "object" || Array.isArray(input)) return anthropicErrorResponse(400, "The body must be one JSON object.", "invalid_request");
  const request = input as Record<string, unknown>;
  if (path === "/v1/messages/count_tokens") {
    if (!tryKey) {
      const guarded = await apiGuard(c, identity);
      if (guarded) return toAnthropicErrorResponse(guarded, tool);
    }
    return json({ input_tokens: estimateInputTokens(request) });
  }
  // Claude Code's own model names (claude-*) are served by DeepSeek; an open-model id it names
  // exactly (Kimi K3.1 Pro, which dl claude maps Opus to on Plus and Max) goes through the plan
  // like any other request (anthropicModelFor), so a plan without Kimi refuses it (#387).
  const model = anthropicModelFor(request.model);
  // ENG-706 (Ash, 16 Dec): the try key's model scope is checked on the MAPPED model: claude-* names
  // became DeepSeek above (served); a Kimi id stays Kimi and is refused.
  if (tryKey && model.id !== DEEPSEEK_MODEL) {
    return anthropicErrorResponse(402, tryModelLimitedMessage(model.name), "try_model_limited", {}, { signIn: true, model: model.id });
  }
  // Neither model reads PDFs: their text goes instead (pdf-text.ts).
  await inlineAnthropicPdfs(request);
  const translated = toChatRequest(request, { model: model.id, vision: model.vision });
  if (!translated.ok) return anthropicErrorResponse(400, translated.message, "invalid_request");
  const hint = anthropicSessionHint(request);
  const answer = await countedChat(c, identity, await clientReply(await chatWithRetry(c, identity, { body: translated.body, bodyBytes, ...(hint ? { sessionHint: hint } : {}) })));
  if (answer.status !== 200) return toAnthropicErrorResponse(answer, tool);
  // The model that answered, not the claude-* name asked for: reported as the message's `model`
  // and in `x-dl-served-model`, so logs, evals and cost attribution name what produced the output.
  const served = answer.headers.get("x-dl-fallback") ?? model.id;
  const options = { model: served, thinking: translated.thinking, stopSequences: Array.isArray(translated.body.stop) ? (translated.body.stop as string[]) : [] };
  const headers = { ...passHeaders(answer), "x-dl-served-model": served };
  const contentType = answer.headers.get("content-type") ?? "";
  if (translated.stream && answer.body && contentType.includes("text/event-stream")) {
    return new Response(toAnthropicStream(answer.body, options), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", ...headers } });
  }
  const completion = parseJson(await answer.text()) as Record<string, unknown> | undefined;
  if (!completion || typeof completion !== "object" || completion.error) {
    // dl's own words for an error body, never the provider's message (upstream-errors.ts).
    const message = completion?.error ? upstreamRefusal(JSON.stringify(completion)).message : "The model provider sent an answer that couldn't be read. Try again.";
    return anthropicErrorResponse(502, message, "upstream_error", headers);
  }
  const message = toAnthropicMessage(completion, options);
  if (!translated.stream) return json(message, 200, headers);
  // A stream was asked for but the upstream answered in one piece: send it as one stream.
  return new Response(messageAsStream(message), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", ...headers } });
}

/** An OpenAI-shaped error answer (the Responses endpoint's). */
function responsesErrorResponse(status: number, message: string, code?: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}, param: string | null = null): Response {
  return json(responsesError(status, message, code, extra, param), status, headers);
}

/** Our `{error: {code, message, ...}}` answer from `chat` (or `authenticate`), parsed, its message reworded for the caller. */
async function refusalOf(response: Response, reword: (message: string) => string): Promise<{ code?: string; message: string; retryable?: boolean; extra: Record<string, unknown> }> {
  const body = parseJson(await response.text()) as { error?: Record<string, unknown> } | undefined;
  const error = body?.error ?? {};
  const message = typeof error.message === "string" ? reword(error.message) : "The request was refused.";
  const extra: Record<string, unknown> = {};
  for (const key of ["resetsAt", "retryAfter", "allowed", "trial", "share", "upgradeUrl"]) if (error[key] !== undefined) extra[key] = error[key];
  return { ...(typeof error.code === "string" ? { code: error.code } : {}), message, ...(error.retryable === true ? { retryable: true } : {}), extra };
}

/**
 * The OpenAI Responses endpoint, for Codex CLI through `dl codex` (see responses.ts):
 * `POST /v1/responses`. Auth is what chat completions takes (a dl key or tool key, a sign-in or
 * server key) or a Codex harness key. The request is translated to a chat completions body and
 * goes through `chat` like any other: the same plan limits, model routing and fallbacks,
 * moderation, history repair, reservation and settlement. A refusal goes out with its HTTP status
 * (OpenAI's error shape), or, when the request streams, as a stream ending in `response.failed`,
 * which is where Codex reads a refusal's message (streamFailure says which code does what).
 */
async function responses(c: Ctx, path: string, method: string): Promise<Response> {
  if (method !== "POST" || path !== "/v1/responses") {
    return responsesErrorResponse(404, `${method} ${path} isn't a route: dl keeps no responses, so only POST /v1/responses is served (send the whole conversation each time).`, "not_found");
  }
  const createdAt = Math.floor(c.now() / 1000);
  const identity = await authenticate(c, { keys: true, toolKeys: true, harness: ["codex"], tryKeys: true });
  if (identity instanceof Response) {
    const refusal = await refusalOf(identity, (message) => message);
    return responsesErrorResponse(identity.status, refusal.message, refusal.code, passHeaders(identity), refusal.extra);
  }
  const reword = identity.harness ? (message: string) => forHarness(message, identity.harness) : identity.keyKind === "tool" ? forTool : (message: string) => message;
  const raw = await c.request.text();
  const bodyBytes = new TextEncoder().encode(raw).length;
  if (bodyBytes > MAX_BODY_BYTES) return responsesErrorResponse(413, "The request body is larger than 8 MB.", "request_too_large");
  const input = parseJson(raw);
  if (!input || typeof input !== "object" || Array.isArray(input)) return responsesErrorResponse(400, "The body must be one JSON object.", "invalid_request");
  const request = input as Record<string, unknown>;
  await inlineResponsesPdfs(request);
  const translated = responsesToChat(request, { vision: modelById(request.model)?.vision === true });
  if (!translated.ok) return responsesErrorResponse(400, translated.message, "invalid_request", {}, {}, translated.param ?? null);
  // Codex's conversation id: its session-id header, else the prompt cache key it sets to the same id.
  const hint = c.request.headers.get("session-id") ?? c.request.headers.get("session_id") ?? translated.sessionHint;
  const answer = await countedChat(c, identity, await chatWithRetry(c, identity, { body: translated.body, bodyBytes, ...(hint ? { sessionHint: hint } : {}) }));
  const asked = typeof request.model === "string" ? canonicalModelId(request.model) : "";
  const served = answer.headers.get("x-dl-fallback") ?? asked;
  const options = { model: served, tools: translated.tools, echo: translated.echo, createdAt, id: responseId() };
  const headers = { ...passHeaders(answer), "x-dl-served-model": served };
  const streamHeaders = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", ...headers };
  if (answer.status !== 200) {
    const refusal = await refusalOf(answer, reword);
    if (!translated.stream) return responsesErrorResponse(answer.status, refusal.message, refusal.code, headers, refusal.extra);
    const retryAfter = Number(answer.headers.get("retry-after") ?? refusal.extra.retryAfter);
    const failure = streamFailure(answer.status, refusal, Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined);
    return new Response(failedStream({ ...failure, extra: refusal.extra }, options), { status: 200, headers: streamHeaders });
  }
  const contentType = answer.headers.get("content-type") ?? "";
  if (translated.stream && answer.body && contentType.includes("text/event-stream")) {
    return new Response(toResponsesStream(answer.body, options), { status: 200, headers: streamHeaders });
  }
  const completion = parseJson(await answer.text()) as Record<string, unknown> | undefined;
  if (!completion || typeof completion !== "object" || completion.error) {
    // dl's own words for an error body, never the provider's message (upstream-errors.ts).
    const message = completion?.error ? upstreamRefusal(JSON.stringify(completion)).message : "The model provider sent an answer that couldn't be read. Try again.";
    if (!translated.stream) return responsesErrorResponse(502, message, "upstream_error", headers);
    return new Response(failedStream(streamFailure(502, { code: "upstream_error", message }), options), { status: 200, headers: streamHeaders });
  }
  const response = toResponse(completion, options);
  if (!translated.stream) return json(response, 200, headers);
  // A stream was asked for but the upstream answered in one piece: send it as one stream.
  return new Response(responseAsStream(response), { status: 200, headers: streamHeaders });
}

/** A whole Anthropic message as its event sequence (for an upstream that didn't stream). */
function messageAsStream(message: Record<string, unknown>): string {
  const lines: string[] = [];
  const send = (name: string, data: Record<string, unknown>) => lines.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const usage = message.usage as Record<string, number>;
  send("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } });
  (message.content as Array<Record<string, unknown>>).forEach((block, index) => {
    if (block.type === "text") {
      send("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "thinking") {
      send("content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      send("content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      send("content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
    } else {
      send("content_block_start", { type: "content_block_start", index, content_block: { ...block, input: {} } });
      send("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    send("content_block_stop", { type: "content_block_stop", index });
  });
  send("message_delta", { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence }, usage });
  send("message_stop", { type: "message_stop" });
  return lines.join("");
}

// ─── Access requests ────────────────────────────────────────────────────────

/**
 * POST /v1/access-request {building, link?} → 201 {status: "pending"}; GET → {status, at?}.
 * dl's /request command: any signed-in person who isn't blocked asks for (more) free tokens, or
 * for server keys. Accepts any server key of the account, granted or not. One pending at a time
 * (409 already_pending), not for Full with server keys already (409 already_full), at most
 * ACCESS_REQUESTS_PER_DAY a day (429). What they wrote is user content: stored as plain text and
 * shown only on the admin Tools tab (escaped). Never logged, never in an alert or a metric.
 */
async function accessRequest(c: Ctx, method: string): Promise<Response> {
  // The server_keys_unavailable refusal says to type /request: it works with any key, so it can
  // be typed on the server itself.
  const identity = await authenticate(c, { keys: true, ungrantedKeys: true });
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  c.callerId = identity.githubId;
  const [{ person }, stored] = await Promise.all([runtime(c), directory(c).getPerson(identity.githubId)]);
  if (!stored) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  if (person?.blocked || stored.status === "blocked") return blockedError();
  if (method === "GET") {
    const found = await directory(c).accessRequestStatus(identity.githubId);
    return json(found ? { status: found.status, at: new Date(found.at).toISOString() } : { status: "none" });
  }
  // Full without server keys may still ask: that is how keys are granted.
  if (c.config.adminGithubIds.has(identity.githubId) || (stored.level === "full" && (await serverKeysAllowed(c, identity.githubId, stored)))) {
    return apiError(409, "already_full", "You already have free tokens.");
  }
  if (Number(c.request.headers.get("content-length") ?? 0) > ACCESS_REQUEST_MAX_BYTES) return apiError(400, "invalid_request", ACCESS_REQUEST_USAGE);
  const text = await c.request.text();
  if (new TextEncoder().encode(text).length > ACCESS_REQUEST_MAX_BYTES) return apiError(400, "invalid_request", ACCESS_REQUEST_USAGE);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return apiError(400, "invalid_request", ACCESS_REQUEST_USAGE);
  }
  const parsed = parseAccessRequest(body);
  if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
  const result = await directory(c).submitAccessRequest({ githubId: identity.githubId, login: identity.login, building: parsed.building, link: parsed.link, now: c.now(), perDay: ACCESS_REQUESTS_PER_DAY });
  if (!result.ok) {
    if (result.reason === "already_pending") return apiError(409, "already_pending", "Your request is already waiting for an answer. You'll get an email when it's granted.");
    return rateLimited(result.retryAfterSeconds ?? 3600);
  }
  // The owner hears who asked and how many wait: never what they wrote. "daily" leaves it to the
  // daily digest, "off" to the admin Tools page. With "each", at most accessRequestEmailsPerDay
  // a UTC day: past that the day's requests are in the daily digest, so a burst can't bury the
  // budget and pause alerts.
  const { config: live } = await runtime(c);
  if (live.accessRequestAlerts === "each" && result.todayCount <= live.accessRequestEmailsPerDay) {
    await alert(c, [accessRequestAlert(identity.login, result.pendingCount, result.todayCount === live.accessRequestEmailsPerDay ? live.accessRequestEmailsPerDay : undefined)]);
  }
  return json({ status: "pending" }, 201);
}

// ─── Feedback ───────────────────────────────────────────────────────────────

/**
 * An error's message (or name) for a log line, with anything address-shaped redacted and one
 * line at most: the provider's code, such as E_RECIPIENT_NOT_VERIFIED, is the useful part.
 */
function errorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message || error.name : String(error);
  const text = raw.replace(/[\w.+-]+@[\w.-]+/g, "<address>").replace(/\s+/g, " ").trim().slice(0, 200);
  return text || "error";
}

/**
 * POST /v1/feedback {message, email?, client?} → {ok: true, replyTo}: one email to the owner
 * (ALERT_EMAIL to ALERT_EMAIL_TO, and to FEEDBACK_EMAIL_TO when set), Reply-To the person when
 * an address is known: the one they gave, else their public GitHub email. Sign-in is optional;
 * a bearer that is sent must be
 * valid (401 otherwise, so the client can refresh). Nothing is stored: not the message, not the
 * address. Limits: 10 an hour per network; signed in, also 5 an hour and 20 a day per person.
 */
async function feedback(c: Ctx): Promise<Response> {
  let sender: Sender | undefined;
  if (c.request.headers.has("authorization")) {
    const identity = await authenticate(c, { keys: true });
    if (identity instanceof Response) return identity;
    sender = { login: identity.login, githubId: identity.githubId };
  }
  if (Number(c.request.headers.get("content-length") ?? 0) > MAX_FEEDBACK_BYTES) return apiError(413, "too_large", "Feedback is at most 5,000 characters.");
  const text = await c.request.text();
  if (new TextEncoder().encode(text).length > MAX_FEEDBACK_BYTES) return apiError(413, "too_large", "Feedback is at most 5,000 characters.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "invalid_request", "Send {message, email?, client?} as JSON.");
  const parsed = parseFeedback(body as Record<string, unknown>);
  if (!parsed.ok) return apiError(400, parsed.code, parsed.message);
  const { alertEmailTo, alertEmailFrom, feedbackEmailTo } = c.config;
  const binding = c.env.ALERT_EMAIL;
  // ALERT_EMAIL_TO always gets it; FEEDBACK_EMAIL_TO too when set. A Set drops a repeat.
  const recipients = [...new Set([alertEmailTo, feedbackEmailTo].filter((to): to is string => to !== undefined))];
  if (!binding || recipients.length === 0) return apiError(503, "feedback_unavailable", "Feedback can't be sent from this service right now.");

  // The network's key is a salted hash, so the address isn't kept even in the rate limiter.
  const net = await hashNetwork(c.config, "feedback", c.ipNet);
  const buckets: Array<[string, Limit]> = [[`feedback:ip:${net}`, LIMITS.feedbackIp]];
  if (sender) buckets.push([`feedback:gh:${sender.githubId}:hour`, LIMITS.feedbackPersonHour], [`feedback:gh:${sender.githubId}:day`, LIMITS.feedbackPersonDay]);
  // Check every bucket before spending any, so a refusal by one doesn't use up the others.
  let retry = 0;
  for (const [key, limit] of buckets) {
    const outcome = await c.env.RATE_LIMITER.getByName(key).check(key, limit, 1, c.now());
    if (!outcome.allowed) retry = Math.max(retry, outcome.retryAfterSeconds);
  }
  if (retry > 0) return rateLimited(retry);
  for (const [key, limit] of buckets) await c.env.RATE_LIMITER.getByName(key).spend(key, limit, 1, c.now());

  const { message, email, client } = parsed.value;
  const at = c.now();
  const looked = email === undefined && sender ? await publicGithubEmail(sender.login, c.fetch, at) : null;
  const replyTo = email ?? looked;
  const mail = feedbackEmail({ message, sender, replyTo, replySource: email ? "given" : looked ? "github" : undefined, client, at });
  let sent = 0;
  for (const to of recipients) {
    try {
      await sendEmail(binding, {
        from: alertEmailFrom,
        to,
        fromName: "dl feedback",
        subject: mail.subject,
        body: mail.body,
        now: at,
        ...(replyTo ? { replyTo } : {}),
      });
      sent++;
      console.log("feedback email sent");
    } catch (error) {
      // The error only, never the feedback text; anything address-shaped is redacted.
      console.error("feedback email failed", errorDetail(error));
      // A destination not verified in Email Routing answers E_RECIPIENT_*: Resend is verified
      // for the service's own domain (config.emailFrom), and our Cloudflare token has no Email
      // Routing scope to fix the destination. So the FEEDBACK_EMAIL_TO copy goes through Resend
      // instead; the owner's copy is never retried.
      if (to === c.config.feedbackEmailTo && to !== c.config.alertEmailTo) {
        const resendApiKey = c.config.resendApiKey;
        if (resendApiKey === undefined) {
          // Lost, as before: the request still succeeds on the owner's copy.
          console.error("feedback email lost: no Resend fallback configured");
        } else {
          const outcome = await sendPlainEmail(
            { provider: "resend", apiKey: resendApiKey, fetch: c.fetch },
            c.config,
            {
              to,
              subject: mail.subject,
              text: mail.body,
              idempotencyKey: `dl-feedback-${at}-${crypto.randomUUID()}`,
              from: c.config.emailFrom,
              replyTo: replyTo ?? c.config.emailReplyTo,
              kind: "feedback",
            },
          );
          if (outcome.ok) sent++;
          console.log(outcome.ok ? "feedback email sent through Resend" : `feedback email Resend fallback failed: ${outcome.code ?? "error"}`);
        }
      }
    }
  }
  if (sent === 0) return apiError(502, "feedback_failed", "The feedback couldn't be sent. Try again in a minute.");
  queueSlackFeedback(c, { kind: "feedback", at, message, sender, client, replyTo });
  // A count for the admin home; the email went, so a failure here doesn't fail the request.
  await directory(c)
    .countFeedback(at)
    .catch(() => console.error("feedback count failed"));
  return json({ ok: true, replyTo: replyTo ?? null });
}

/**
 * GET /v1/feedback/reply-address → {email}: the public email on the signed-in person's GitHub
 * profile (null when there's none), so the client can say where replies will go before sending.
 */
async function feedbackReplyAddress(c: Ctx): Promise<Response> {
  const identity = await authenticate(c, { keys: true });
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const email = await publicGithubEmail(identity.login, c.fetch, c.now());
  return json({ email });
}

/**
 * POST /v1/telemetry/download {route, client} and POST /v1/telemetry/install {os, arch, mode,
 * dlVersion, result, failedStep?, via}: anonymous counts for the install funnel (telemetry.ts).
 * POST /v1/telemetry/gpu {event, gpuVendor?, gpuModel?, gpuVramGb?, gpuCount?, answer?, option?,
 * path?, outcome?, errorType?}: Autopilot's GPU first run before sign-in (events.ts
 * cleanGpuTelemetry; signed in, the same goes to /v1/events as gpu.* events). No sign-in. Each adds one to that day's total for its values; nothing else is kept. The rate
 * limit is per IP, keyed by a hash salted with the signing key and the day, so the address
 * itself is never stored. 204 when counted.
 */
async function telemetry(c: Ctx, kind: "download" | "install" | "gpu"): Promise<Response> {
  const day = Math.floor(c.now() / DAY_MS);
  const ipKey = await hashNetwork(c.config, `telemetry:${day}`, c.ipNet);
  const retry = await limited(c, `telemetry:${kind}:${ipKey}`, kind === "download" ? LIMITS.telemetryDownloadIp : kind === "gpu" ? LIMITS.telemetryGpuIp : LIMITS.telemetryInstallIp);
  if (retry !== undefined) return rateLimited(retry);
  if (Number(c.request.headers.get("content-length") ?? 0) > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const text = await c.request.text();
  if (text.length > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const body = parseJson(text);
  if (kind === "download") {
    const count = cleanDownload(body);
    if (typeof count === "string") return apiError(400, "invalid_request", count);
    await directory(c).countDownload(count, day);
  } else if (kind === "gpu") {
    const count = cleanGpuTelemetry(body);
    if (typeof count === "string") return apiError(400, "invalid_request", count);
    await directory(c).countGpu(count, day);
    await saveEarlyAccessLead(c, body, count);
  } else {
    const count = cleanInstall(body);
    if (typeof count === "string") return apiError(400, "invalid_request", count);
    await directory(c).countInstall(count, day);
    // The funnel's first step: each report gets its own random row id (a retried send counts
    // twice; that is accepted); a report from the install script also carries its install id
    // (ENG-889), which joins it to the sign-in and account later.
    await recordFunnel(c, { id: `install:${crypto.randomUUID()}`, at: c.now(), event: "install_finished", ...(count.installId ? { install: count.installId } : {}), ...(count.visitorId ? { visitor: count.visitorId } : {}), props: { os: count.os, result: count.result } });
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * POST /v1/telemetry/visit and POST /v1/telemetry/install-copied (ENG-151): the website's two
 * funnel steps, one row each in funnel_events. The page sends a random first-party visitor id
 * (the dl_vid cookie) with the path, the link's utm tags, the referring host and the hero variant;
 * telemetry.ts keeps only the allowlisted parts. A person counts once per UTC day per step
 * (visit:<visitorId>:<day>, copy:<visitorId>:<day>), so a reload or a second page load is a no-op.
 * Anonymous like the other telemetry: no IP (the rate-limit key is a salted hash), no login, no
 * email, no prompt. The row is written after the response (c.background), never in its path.
 */
async function websiteTelemetry(c: Ctx, kind: "visit" | "copy"): Promise<Response> {
  const day = Math.floor(c.now() / DAY_MS);
  const ipKey = await hashNetwork(c.config, `telemetry:${day}`, c.ipNet);
  const retry = await limited(c, `telemetry:${kind}:${ipKey}`, kind === "visit" ? LIMITS.telemetryVisitIp : LIMITS.telemetryCopyIp);
  if (retry !== undefined) return rateLimited(retry);
  if (Number(c.request.headers.get("content-length") ?? 0) > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const text = await c.request.text();
  if (text.length > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const event = cleanWebEvent(parseJson(text));
  if (typeof event === "string") return apiError(400, "invalid_request", event);
  const { visitorId, ...props } = event;
  const write = recordFunnel(c, {
    id: `${kind}:${visitorId}:${day}`,
    at: c.now(),
    event: kind === "visit" ? "web_visit" : "install_copied",
    visitor: visitorId,
    props,
  });
  if (c.background) c.background(write);
  else await write;
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * POST /v1/telemetry/checkout {phase: "clicked" | "redirected", plan, signedIn, referrer?, ua?,
 * session?} (ENG-658): the dl.new plan page's own two checkout steps, one funnel row each. The
 * service already records `checkout_started` when it creates the Checkout (one row per Session);
 * these say whether the click reached the API and whether the browser then navigated to Stripe's
 * URL, which is where yesterday's 13 sessions and 0 payments went wrong. Anonymous like the other
 * telemetry: no IP (the rate-limit key is a salted hash), no login, no email. A random id per
 * report, so two clicks are two rows.
 */
async function checkoutTelemetry(c: Ctx): Promise<Response> {
  const day = Math.floor(c.now() / DAY_MS);
  const ipKey = await hashNetwork(c.config, `telemetry:${day}`, c.ipNet);
  const retry = await limited(c, `telemetry:checkout:${ipKey}`, LIMITS.telemetryCheckoutIp);
  if (retry !== undefined) return rateLimited(retry);
  if (Number(c.request.headers.get("content-length") ?? 0) > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const text = await c.request.text();
  if (text.length > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const event = cleanCheckoutEvent(parseJson(text));
  if (typeof event === "string") return apiError(400, "invalid_request", event);
  const { phase, plan, signedIn, referrer, ua, session, visitorId } = event;
  // The row is the point of the request, so it is awaited rather than left to c.background.
  await recordFunnel(c, {
    id: `checkout-${phase}:${crypto.randomUUID()}`,
    at: c.now(),
    event: phase === "clicked" ? "checkout_clicked" : "checkout_redirected",
    ...(visitorId ? { visitor: visitorId } : {}),
    props: { plan, signedIn, ...(referrer ? { referrer } : {}), ...(ua ? { ua } : {}), ...(session ? { session } : {}) },
  });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * A "yes" to GPU early access may carry an email address (events.ts earlyAccessEmail): kept, apart from
 * the anonymous count, in early_access_leads, one row per inbox and vendor. A malformed or
 * blocked (blockedEmails) address is dropped silently; the count above stands either way. The
 * address is never logged.
 */
async function saveEarlyAccessLead(c: Ctx, body: unknown, count: GpuCount): Promise<void> {
  const email = earlyAccessEmail(body, count);
  if (!email) return;
  const emailNorm = normalizeEmail(email);
  const { blockedEmails } = applyOverrides(c.config, await directory(c).overrides());
  if (emailBlocked(emailNorm, blockedEmails)) return;
  await directory(c).saveEarlyAccessLead({ at: c.now(), vendor: count.gpuVendor, gpuModel: count.gpuModel, vramGb: count.gpuVramGb, email, emailNorm });
}

// ─── Inference ──────────────────────────────────────────────────────────────

/** No `x-dl-tokens-remaining` for a pool without a token cap (DeepSeek): its dollar budget is the limit. */
function quotaHeaders(allowance: Allowance): Record<string, string> {
  const resets = { "x-dl-quota-resets-at": new Date(allowance.resetsAt).toISOString() };
  return allowance.remaining === null ? resets : { "x-dl-tokens-remaining": String(allowance.remaining), ...resets };
}

/**
 * A chat request that arrived in another API's shape (see anthropic.ts): the caller, already
 * authenticated with a harness key, and the request translated to a chat completions body.
 */
interface TranslatedChat {
  identity: Caller;
  body: Record<string, unknown>;
  /** The original body's size: what the prompt estimate is made from. */
  bodyBytes: number;
}

/**
 * ENG-1240: whether a chat request may be run again from the top after `error`: a Directory DO
 * reset or overload, and only when nothing was reserved and no upstream byte was sent.
 */
export function chatRetryAllowed(state: { sent: boolean; reserved: boolean }, error: unknown): boolean {
  return !state.sent && !state.reserved && (isDoResetError(error) || isDoOverloadError(error));
}

/**
 * ENG-1240: runs `chat` for a request, retrying once from the top after a Directory DO reset or
 * overload when nothing was reserved and no upstream byte was sent. Shared by chat completions,
 * Anthropic messages and Responses.
 */
async function chatWithRetry(c: Ctx, identity: Caller, input: { body?: Record<string, unknown>; bodyBytes?: number; sessionHint?: string } = {}): Promise<Response> {
  const state = { sent: false, reserved: false };
  const attemptChat = (shortGateRetry = false) => {
    const attemptCtx: Ctx = {
      ...c,
      fetch: (input, init) => {
        state.sent = true;
        return c.fetch(input, init);
      },
      onReserve: () => {
        state.reserved = true;
      },
      runtimeState: undefined,
      ...(shortGateRetry ? { shortGateRetry: true } : {}),
    };
    return chat(attemptCtx, { identity, ...input });
  };
  let answer: Response;
  try {
    answer = await attemptChat();
  } catch (error) {
    if (!chatRetryAllowed(state, error)) throw error;
    const delay = Math.min(Math.round(resetRetryDelayMsFor(c.env) * (0.75 + 0.5 * Math.random())), CHAT_RESET_RETRY_MAX_WAIT_MS);
    console.warn(`chat: Directory DO ${isDoResetError(error) ? "reset" : "overload"} before any upstream send; retrying once in ${delay}ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    answer = await attemptChat(true);
  }
  return answer;
}

/**
 * `POST /v1/chat/completions`: Autopilot's (a sign-in or a server key), and OpenCode's, Pi's and
 * Grok Build's through `dl opencode`, `dl pi` and `dl grok` (their harness keys). Their refusals
 * are reworded for them (`forHarness`): dl's slash commands are typed in dl.
 */
async function chatCompletions(c: Ctx): Promise<Response> {
  const identity = await authenticate(c, { keys: true, toolKeys: true, harness: ["opencode", "pi", "grok", "cline"], autopilotKeys: true, tryKeys: true });
  if (identity instanceof Response) {
    identity.headers.set("x-dl-quota-resets-at", new Date(weekEnd(c.now())).toISOString());
    return identity;
  }
  // ENG-1240: a deploy's Directory DO reset or overload can hit a read before the request
  // reaches an upstream. Then nothing was reserved or sent upstream, and the request is asked
  // again once after the same short jittered delay. Once an account reservation is made or an
  // upstream send has started, it is never asked again: the money write or the provider call
  // may have run.
  const answer = await chatWithRetry(c, identity);
  // The upstream's cost, price and host stay in our records, never in the answer (client-reply.ts).
  const replied = await countedChat(c, identity, await clientReply(answer));
  return identity.harness ? rewordedForHarness(replied, identity.harness) : identity.keyKind === "tool" ? reworded(replied, forTool) : replied;
}

/**
 * The agent a caller counts as for GPT-6 and the other agents' share: a harness key's, "tool" for
 * a tool key (tool-keys.ts), undefined for Autopilot (a sign-in token, a server key, or the
 * Autopilot key dl mints for the Autopilot it launches).
 */
function otherAgent(identity: Caller): string | undefined {
  return identity.via === "harness" ? identity.harness : identity.keyKind === "tool" ? "tool" : undefined;
}

/** Our `{error: {code, message, ...}}` refusal with its message reworded for `harness`; anything else as it is. */
function rewordedForHarness(response: Response, harness: Harness): Promise<Response> {
  return reworded(response, (message) => forHarness(message, harness));
}

/** Our `{error: {code, message, ...}}` refusal with its message passed through `reword`; anything else as it is. */
async function reworded(response: Response, reword: (message: string) => string): Promise<Response> {
  if (response.status < 400 || !(response.headers.get("content-type") ?? "").includes("application/json")) return response;
  const text = await response.text();
  const body = parseJson(text) as { error?: Record<string, unknown> } | undefined;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (!body?.error || typeof body.error.message !== "string") return new Response(text, { status: response.status, headers });
  return new Response(JSON.stringify({ ...body, error: { ...body.error, message: reword(body.error.message) } }), { status: response.status, headers });
}

/** Which weekly budgets each other agent may spend: Claude Code through dl is DeepSeek only. */
const HARNESS_FAMILIES: Readonly<Record<Harness, readonly Family[]>> = {
  "claude-code": ["deepseek"],
  opencode: FAMILIES,
  pi: FAMILIES,
  codex: FAMILIES,
  grok: FAMILIES,
  cline: FAMILIES,
};

/**
 * An `Allowance`-shaped view of a try key for the provider helpers' quota headers (they read only
 * `resetsAt` and `remaining`, quotaHeaders). The try key's resets point at its own `expiresAt`.
 */
function tryAllowance(remaining: number, expiresAt: number): Allowance {
  return {
    exists: true,
    plan: "free",
    topupTokensLeft: 0,
    topupTokensExpiresAt: null,
    topupUsdLeft: 0,
    topupUsdExpiresAt: null,
    proPeriodEnd: null,
    proCancelAtPeriodEnd: false,
    status: "active",
    isAdmin: false,
    tokensPerWeek: null,
    usedThisWeek: 0,
    reserved: 0,
    remaining,
    family: "deepseek",
    usdPerWeek: null,
    spentUsdThisWeek: 0,
    resetsAt: expiresAt,
    pools: {} as Allowance["pools"],
    budgets: {} as Allowance["budgets"],
    trial: null,
  };
}

/**
 * ENG-706: one request served on an unclaimed try key (`dl_try_`). DeepSeek V4.1 Flash only, on
 * the normal DeepSeek route (the same upstreams, keys, credits and failover as everyone else),
 * held to the key's 1M real / counted cap, its 24h and the $20/day shared cap (try-key.ts). No
 * account is touched: the key's own numbers are the allowance, and settling writes them; the
 * funnel rows are written with the key's rows. Claiming happens at sign-in, not here.
 */
async function tryChat(c: Ctx, input: { identity: Caller; body?: Record<string, unknown>; bodyBytes?: number; sessionHint?: string }): Promise<Response> {
  const { identity } = input;
  const tryKeyId = identity.tryKeyId!;
  const translated = input.body ? (input as TranslatedChat) : undefined;
  const gate = await runtime(c);
  const config = gate.config;
  const dir = directory(c);
  const now = c.now();
  let found = await dir.tryKeyStatus(tryKeyId, config, config.cachedTokenWeight, now);
  if (!found) return apiError(401, "invalid_token", API_KEY_MISSING_MESSAGE);
  if (found.state === "claimed") return tryClaimedError();
  let row = found.row;
  const countedCap = countedLimit(config.tryKeyRealTokens, config.cachedTokenWeight);
  const quota = (remaining: number = Math.max(0, countedCap - row.counted)): Record<string, string> => ({ "x-dl-quota-resets-at": new Date(row.expires_at).toISOString(), "x-dl-tokens-remaining": String(remaining) });
  const limitedRefusal = (reason: TryLimitReason): Response => apiError(402, "try_limited", tryLimitedMessage(reason, config), { signIn: true, reason }, quota());
  if (found.state === "expired") return limitedRefusal("try_expired");
  if (found.state === "spent") return limitedRefusal("try_spent");
  if (gate.paused) return pausedError(quota());
  const retry = (await limited(c, `api:try:${tryKeyId}`, LIMITS.apiPerson)) ?? (await limited(c, `api:ip:${c.ipNet}`, LIMITS.apiIp));
  if (retry !== undefined) return rateLimited(retry, quota());
  let body: Record<string, unknown>;
  let bodyBytes: number;
  if (translated) {
    body = translated.body;
    bodyBytes = translated.bodyBytes;
  } else {
    const raw = await c.request.text();
    bodyBytes = new TextEncoder().encode(raw).length;
    if (bodyBytes > MAX_BODY_BYTES) return apiError(413, "request_too_large", "The request body is larger than 8 MB.", {}, quota());
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return apiError(400, "invalid_request", "The body must be one JSON object.", {}, quota());
    }
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") return apiError(400, "invalid_request", "`stream` must be true or false.", {}, quota());
  // The key's model scope: DeepSeek V4.1 Flash and nothing else (the frozen contract).
  const askedId = typeof body.model === "string" ? body.model : undefined;
  if (askedId === undefined || canonicalModelId(askedId) !== DEEPSEEK_MODEL) {
    const askedModel = askedId !== undefined ? modelById(askedId) : undefined;
    return apiError(402, "try_model_limited", tryModelLimitedMessage(askedModel?.name ?? askedId ?? "That model"), { signIn: true, model: askedId ?? null }, quota());
  }
  const requested = modelById(DEEPSEEK_MODEL)!;
  const serving = servingModel(requested, gate, config, undefined, false, false, undefined, "free");
  if (!serving) return apiError(503, "upstream_unavailable", TEMPORARILY_UNAVAILABLE_MESSAGE, { reason: "no_upstream", retryable: true, retryAfter: 30 }, { ...quota(), "retry-after": "30" });
  const stream = body.stream === true;
  const alwaysStream = config.alwaysStreamUpstream;
  const upstreamStream = stream || alwaysStream;
  body.stream = upstreamStream;
  const requestedMax = numberOrUndefined(body.max_tokens) ?? numberOrUndefined(body.max_completion_tokens);
  const promptEstimate = estimatePromptTokens(bodyBytes);
  const outputCap = Math.min(requested.maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS);
  const sessionId = c.request.headers.get("x-session-id") ?? (typeof body.session_id === "string" ? body.session_id : undefined);
  const sessionKey = sessionKeyOf(c.request.headers, body, input.sessionHint);
  const user = `dl-${(await sha256Hex(`try:${tryKeyId}`)).slice(0, 32)}`;
  const started = now;
  const budgetMs = requestFailoverBudgetMs(serving.model, serving.provider, serving.backups, config, promptEstimate, upstreamStream);
  const settings = trySettingsOf(config);
  const reserveTry = async (model: FreeModel, provider: Upstream): Promise<{ reservationId: string; maxTokens: number; remainingCounted: number; expiresAt: number } | Response> => {
    const out = await dir.reserveTry({
      keyId: tryKeyId,
      now: c.now(),
      promptEstimate,
      requestedMaxTokens: requestedMax,
      outputCap,
      prices: attemptListPrices(model, provider),
      settings,
      cachedTokenWeight: config.cachedTokenWeight,
    });
    if (out.ok) return out;
    if (out.reason === "daily_cap") return limitedRefusal("try_daily_cap");
    if (out.reason === "expired") return limitedRefusal("try_expired");
    if (out.reason === "spent") return limitedRefusal("try_spent");
    if (out.reason === "claimed") return tryClaimedError();
    return apiError(401, "invalid_token", API_KEY_MISSING_MESSAGE, {}, quota());
  };
  const settleForAttempt = (model: FreeModel, provider: Upstream, reservationId: string): Settle => async (usage, _status, options = {}) => {
    const chargeNothing = options.chargeNothing === true;
    const prices = attemptListPrices(model, provider);
    const usd = chargeNothing
      ? 0
      : options.creditUsd !== undefined
        ? Math.max(0, options.creditUsd)
        : usage
          ? costAtPrices(usage, prices)
          : (options.outputTokens ?? 0) > 0
            ? estimateCostUsd(promptEstimate, options.outputTokens ?? 0, prices)
            : 0;
    const settled = await dir.settleTry({ keyId: tryKeyId, reservationId, now: c.now(), usage, outputTokens: options.outputTokens ?? 0, promptEstimate, usd, chargeNothing, settings, cachedTokenWeight: config.cachedTokenWeight });
    row = { ...row, counted: settled.counted, real: settled.real, usd: settled.usd };
    return tryAllowance(settled.remainingCounted, settled.expiresAt);
  };
  const nextSteps = (model: FreeModel, backups: readonly Upstream[]): Step[] => backups.map((provider) => ({ model: onUpstream(modelById(model.id)!, provider), provider, fallback: false }));
  const retryOn = (steps: readonly Step[]): Retry | undefined => {
    const [next, ...rest] = steps;
    if (!next) return undefined;
    const retry = (async (allowed?: boolean, elapsedMs?: number): Promise<Response> => {
      if (allowed !== true && c.now() - started >= budgetMs) {
        return apiError(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, { retryable: true, reason: "failover_budget" }, quota());
      }
      const again = await reserveTry(next.model, next.provider);
      if (again instanceof Response) return again;
      return attempt(next.model, next.provider, again, rest, allowed === true, elapsedMs);
    }) as Retry;
    retry.canStart = () => c.now() - started < budgetMs;
    return retry;
  };
  const cooldownMs = config.openRouterHostCooldownMinutes * 60_000;
  const failingHosts = await (async () => (cooldownMs > 0 && serving.provider === "openrouter" ? hosts(c).failingHosts(now - cooldownMs) : []))();
  let attemptCount = 0;
  const attempt = async (model: FreeModel, provider: Upstream, res: { reservationId: string; maxTokens: number; remainingCounted: number; expiresAt: number }, then: readonly Step[] = [], allowed = false, elapsedAtDecisionMs?: number): Promise<Response> => {
    // ENG-894: an allowed retry counts its budget from the moment the retry was decided (before
    // the previous attempt settled); its hop timeout is still capped at the remaining budget.
    const elapsedMs = allowed && elapsedAtDecisionMs !== undefined ? elapsedAtDecisionMs : c.now() - started;
    const remainingMs = budgetMs - elapsedMs;
    if (!allowed && remainingMs <= 0) {
      return apiError(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, { retryable: true, reason: "failover_budget" }, quota());
    }
    const hopTimeoutMs = (configuredMs: number) => Math.max(0, Math.min(configuredMs, remainingMs));
    // ENG-1101: the standard providers' streaming timeout grows with the prompt (no conversation
    // home on the try route, so no cache share: the cold estimate).
    const secFor = (provider: Upstream) => firstByteTimeoutMsFor(provider, model, config, promptEstimate, upstreamStream) / 1000;
    const timing: AttemptTiming = { index: ++attemptCount };
    const settleFor = settleForAttempt(model, provider, res.reservationId);
    const retryNext = retryOn(then);
    const reservedAllowance = tryAllowance(res.remainingCounted, res.expiresAt);
    if (provider === "openai") {
      return openaiChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, sessionId, started, settle: settleFor, attempt: timing, timeoutSeconds: config.openaiFirstByteTimeoutSeconds, timeoutMs: hopTimeoutMs(config.openaiFirstByteTimeoutSeconds * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(config.openaiFirstByteTimeoutSeconds * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    if (provider === "openrelay") {
      const cacheKey = takesPromptCacheKey(model) ? cacheKeyOf(body, sessionKey ?? `day:${dayStart(c.now())}`) : undefined;
      const relaySec = secFor("openrelay");
      return openRelayChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: relaySec, timeoutMs: hopTimeoutMs(relaySec * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(relaySec * 1000) } : {}), ...(cacheKey ? { cacheKey } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    if (provider === "deepinfra") {
      const sec = secFor("deepinfra");
      return deepinfraChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    if (provider === "relace") {
      const sec = secFor("relace");
      return relaceChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    if (provider === "inferact") {
      const sec = secFor("inferact");
      return inferactChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    if (provider === "autoloops") return autoloopsChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: config.autoloopsFirstByteTimeoutSeconds, timeoutMs: hopTimeoutMs(config.autoloopsFirstByteTimeoutSeconds * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(config.autoloopsFirstByteTimeoutSeconds * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    if (provider === "fireworks") return fireworksChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: config.fireworksFirstByteTimeoutSeconds, timeoutMs: hopTimeoutMs(config.fireworksFirstByteTimeoutSeconds * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(config.fireworksFirstByteTimeoutSeconds * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    if (provider === "luminal") {
      const luminalSec = luminalFirstByteTimeoutForPrompt(config.luminalFirstByteTimeoutSeconds, promptEstimate);
      return luminalChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: luminalSec, timeoutMs: hopTimeoutMs(luminalSec * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(luminalSec * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    if (provider === "openrouter" && registryOpenRouterModel(model, config)) {
      const sec = upstreamStream ? config.deepinfraFirstByteTimeoutSeconds : config.deepinfraNonStreamTimeoutSeconds;
      return registryOpenRouterChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retryNext ? { retry: retryNext } : {}) });
    }
    return openRouterChat(c, { model, config, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, sessionId, started, settle: settleFor, attempt: timing, reservedAllowance, failingHosts, ...(alwaysStream ? { firstContentWaitMs: firstByteTimeoutMsFor("openrouter", model, config, promptEstimate, upstreamStream) || undefined } : {}), ...(retryNext ? { retry: retryNext } : {}) });
  };
  const first = await reserveTry(serving.model, serving.provider);
  if (first instanceof Response) return first;
  // A history left broken by an interrupted tool call is made valid before any upstream sees it.
  let historyRepair: { added: number; dropped: number } | undefined;
  if (Array.isArray(body.messages)) {
    const repaired = repairToolHistory(body.messages);
    if (repaired.messages !== body.messages) {
      body = { ...body, messages: repaired.messages };
      historyRepair = { added: repaired.added, dropped: repaired.dropped };
    }
  }
  const retries =
    serving.provider === "openai" || isRegistryProvider(serving.provider)
      ? nextSteps(serving.model, serving.backups ?? [])
      : serving.provider === "luminal"
        ? (serving.backups ?? []).map((provider) => ({ model: onUpstream(modelById(serving.model.id)!, provider), provider, fallback: false }))
        : [];
  const answered = await unknownRefusalAfterRepair(
    await attempt(serving.model, serving.provider, first, retries),
    { model: serving.model.id, provider: serving.provider, messages: Array.isArray(body.messages) ? body.messages.length : 0, repair: historyRepair },
  );
  return answered;
}

async function chat(c: Ctx, input: { identity: Caller; body?: Record<string, unknown>; bodyBytes?: number; sessionHint?: string }): Promise<Response> {
  const { identity } = input;
  // ENG-706: an unclaimed try key is served on its own path (no account), never the account flow.
  if (identity.via === "try") return tryChat(c, input);
  const translated = input.body ? (input as TranslatedChat) : undefined;
  const person = account(c, identity.githubId);
  const isAdmin = c.config.adminGithubIds.has(identity.githubId);
  if (c.config.paused) return pausedError(quotaHeaders(await person.allowance(c.now(), limitsFor(c.config))));
  c.callerId = identity.githubId;
  const gate = await runtime(c);
  // ENG-745/ENG-753: each plan grant scales its own allowances by its seats inside the capacity
  // helpers; gate.config stays the base settings.
  if (gate.person?.blocked) return blockedError();
  // An internal service account (internal-accounts.ts): no weekly cap. `unmetered` stands in for
  // `isAdmin` wherever a plan, a meter, the trial, the queue, the allocator, a provider ration or
  // the free tier's caps are decided, and its requests count as admin spend (never the free caps').
  // It isn't an admin: every other guard (moderation, the GPT-6 gates) still applies; its rate
  // limit is LIMITS.apiInternal per account (no per-key limit), as many callers share it.
  const internal = gate.person?.internal === true;
  const unmetered = isAdmin || internal;
  // Another coding agent launched by dl (`dl claude`, `dl opencode`): the kill switch, then its share of
  // the allowance (`otherHarnessShare`, 1 by default, applied to the limits below). Admins too: it's a switch.
  const harness = identity.via === "harness" ? identity.harness : undefined;
  if (harness && !gate.config.allowOtherHarnesses) return apiError(403, "harness_not_allowed", harnessNotAllowedMessage(harness));
  // A tool key (tool-keys.ts): any tool, served like another coding agent (`agent` "tool"): GPT-6
  // held back while it is Autopilot only, the other agents' share, a fallback model served
  // rather than refused; its own rate limit below.
  const tool = identity.keyKind === "tool";
  const agent = harness ?? (tool ? "tool" : undefined);
  // A Starter or basic account is re-checked once a week from its public profile, and promoted
  // if it now qualifies. The one move down: a basic account the creation-batch check now flags
  // goes to Starter with no free tokens (directory-object.ts recheckLevel).
  if (gate.person && (gate.person.level === "starter" || gate.person.level === "basic") && !unmetered) {
    const changed = await recheckStarter(c, identity, gate.config);
    if (changed) gate.person.level = changed;
    if (changed === "starter") gate.person.batchFlagged = true;
  }
  const level = servedLevel(gate.person?.level ?? "full", gate.config);
  const batchFlagged = gate.person?.batchFlagged === true;
  const trial = !internal && onTrial(gate.config, identity.githubId, gate.person?.admittedAt);
  const levelLimits = limitsFor(gate.config, gate.person?.bonusTokens, level, batchFlagged, trial, gate.person?.trialBonusTokens);
  const baseLimits: Limits = internal ? { ...levelLimits, unmetered: true } : levelLimits;
  // The token allocator (allocator.ts): the start grant, the step reached and this week's grace.
  let fullLimits = allocated(gate.config, baseLimits, identity.githubId, gate.person, c.now());
  let limits: Limits = agent ? { ...fullLimits, harnessShare: gate.config.otherHarnessShare } : fullLimits;
  const allocatorOn = gate.config.allocator === "on" && !unmetered && !trial && gate.person !== undefined && !gate.person.blocked;
  const link = linkFor(gate.config, gate.person);
  // Path E (ENG-99): the invite line a Free limit message adds, when the reward is on and this
  // person has their own link. The amount is the configured reward, never a hardcoded one.
  const referralLine = referralRewardOn(gate.config) && link ? referralInviteLine(link, gate.config.referralRewardRealTokens, REFERRAL_REWARD_DAYS, gate.config.referralRewardMax) : undefined;
  const headers = async () => quotaHeaders(await person.allowance(c.now(), limits));
  /**
   * An allowance or plan limit refused this request: one funnel row per account, limit and UTC
   * day, so a person hammering a used-up week counts once a day. Never fails the refusal.
   */
  const countLimitHit = async (limit: string) => {
    await recordFunnel(c, { id: `limit:${identity.githubId}:${limit}:${Math.floor(c.now() / DAY_MS)}`, at: c.now(), event: "limit_hit", account: identity.githubId, props: { limit } });
  };

  const guarded = await apiGuard(c, identity, headers, internal);
  if (guarded) return guarded;
  // Paid plans (plans.ts): the tier, the fallback setting and this week's meters. Admins skip
  // plans; a non-paying account past `freeEndsAt` is refused (the end of free tokens), unless
  // it is on the `freeForever` list (its free allowance and level go on as before).
  let planState: PlanState | undefined = unmetered ? undefined : await person.planState(c.now(), PLAN_METER_MODELS, gate.config);
  let paidPlan = gate.config.paidPlans && planState && planState.tier !== "none" ? planState.tier : undefined;
  // A free trial (trials.ts): DeepSeek only, held to the trial's counted tokens. A used no-card
  // trial is refused; a used card trial starts its plan in Stripe now (the first real charge).
  let trialMeter: TrialMeter | undefined = planState?.trial?.active ? planState.trial : undefined;
  if (trialMeter && trialMeter.usedUp) {
    if (trialMeter.kind === "nocard") {
      await countLimitHit("trial_used_up");
      return apiError(402, "trial_used_up", noCardUsedUpMessage(trialMeter.realLimit), { reason: "trial_used_up", plansUrl: "https://dl.new" }, await headers());
    }
    const converted = await convertTrial(c, identity.githubId);
    if (converted === "declined") return apiError(402, "trial_payment_failed", TRIAL_PAYMENT_FAILED_MESSAGE, { reason: "trial_payment_failed", billingUrl: "https://dl.new/billing" }, await headers());
    if (converted !== "converted") return apiError(503, "trial_converting", TRIAL_CONVERTING_MESSAGE, { retryable: true }, { ...(await headers()), "retry-after": "30" });
    planState = await person.planState(c.now(), PLAN_METER_MODELS, gate.config);
    paidPlan = gate.config.paidPlans && planState.tier !== "none" ? planState.tier : undefined;
    trialMeter = undefined;
  }
  // A Fast plan (ENG-274, ENG-751): the Ultra Fast entry is served by the gated Ultra-fast
  // upstream for this account only. Standard plans, Free and trials never reach it; nothing
  // client-side can ask for it. An account that switched across the Standard↔Fast line mid-period
  // keeps the plan it left (planState.kept) until the period it paid for ends: capacity = current
  // tier + kept plan, so both the Standard and the Ultra Fast entries work at once.
  // ENG-753: the capacity is the plan state itself (all subscription grants + any kept plan).
  const capacity: PlanState | undefined = paidPlan !== undefined && planState !== undefined ? planState : undefined;
  const standardTier = capacity !== undefined ? standardPlanOf(capacity) : undefined;
  const fastTier = capacity !== undefined ? fastPlanOf(capacity) : undefined;
  // dl.new's Free plan (free-plan.ts): no plan, on Free, and the switch on. With the switch off a
  // Free account is refused below like any account without a plan.
  let onFree = !unmetered && !trialMeter && planState !== undefined && planState.tier === "none" && planState.freePlan && freePlanOn(gate.config);
  // The old free tier's accounts (any level; GitHub ids below the paid sign-up's numbers) become
  // Free accounts at `freeEndsAt` while the switch is on, instead of being refused: the same
  // week's cap, DeepSeek only, the same 80%/100% prompts. Marked once, so /web/account shows it.
  // Blocked accounts were refused above; admins skip plans; paying accounts have a tier.
  if (!onFree && !unmetered && !trialMeter && planState && planState.tier === "none" && freePlanOn(gate.config) && identity.githubId < PAID_ACCOUNTS_FROM && freeEndedFor(gate.config, identity.githubId, c.now())) {
    await person.startFreePlan(c.now());
    onFree = true;
  }
  // Accounts made by the paid sign-up (part A's account numbers, from 2^50) never had free tokens.
  if (!trialMeter && !onFree && planState && planState.tier === "none" && (freeEndedFor(gate.config, identity.githubId, c.now()) || identity.githubId >= PAID_ACCOUNTS_FROM)) {
    await countLimitHit("free_ended");
    return apiError(402, FREE_ENDED_CODE, FREE_ENDED_MESSAGE, { reason: "free_ended", plansUrl: "https://dl.new" }, await headers());
  }
  // The Free plan's week used up (the 402 with the upgrade line, and free_100 once a week), then
  // its global weekly dollar cap (every Free account together).
  const freeRefusal = async (extraHeaders: Record<string, string>, counted: number, limit: number) => {
    await countLimitHit("free_plan_limit");
    // ENG-490: one message for the 402 and free_100, so the tool and the email cannot disagree at
    // the same cap hit. It shows the user's own real tokens and cache share, never the plan-mix
    // "10M of 10M". The meter row is this week's settled usage; a missing one falls back to the mix.
    const own = freePlanOwnUsage((await person.meters(c.now())).models.find((row) => row.model === DEEPSEEK_MODEL));
    const message = freePlanLimitMessage({ counted, limit, realLimit: gate.config.freePlanWeeklyRealTokens, realUsed: own.realUsed, cachedShare: own.cachedShare, config: gate.config, referralLine });
    // ENG-702: the cap claim also takes the week's 80% warning slot, atomically, so a warning
    // can neither follow the cap nor be claimed by an in-flight request after it.
    if (await person.claimFreeNotice("free_100", c.now())) {
      const values = { ...freePlanEmailValues({ counted, realUsed: own.realUsed, cachedShare: own.cachedShare, config: gate.config }), message };
      const task = userEmail(c, gate.config, "free_100", identity.githubId, String(weekStart(c.now())), { trial: values, cooldownDays: 1 }).catch(() => "failed");
      if (c.background) c.background(task);
      else await task;
    }
    // ENG-490 (Sina, 15 Dec): on a below-mix week the offer is the plans page and never a plan token
    // figure; at or above the mix the plan's own Starter line is true and carries.
    const upgrade = belowPlanMix(own.cachedShare)
      ? { url: `${FREE_PLAN_URL}/pricing`, line: `See the plans: ${FREE_PLAN_URL}/pricing` }
      : { url: FREE_PLAN_URL, line: freeStarterLine(gate.config) };
    return apiError(402, "free_plan_limit", message, { reason: "free_plan_limit", plansUrl: FREE_PLAN_URL, upgrade, resetsAt: new Date(weekEnd(c.now())).toISOString() }, extraHeaders);
  };
  // ENG-872: `lapseStart` is set when the account is on Free because a failed renewal is being
  // retried; the meter then reads and writes the lapse counter, never the paid week.
  let freeMeter: { limit: number; counted: number; lapseStart: number | null } | undefined;
  // Set when this request's automatic top-up serves it (Path E, ENG-104): the notice below.
  let freeAutoTopupNotice: string | undefined;
  if (onFree && planState) {
    const limit = freePlanCountedLimit(gate.config);
    const counted = planState.counted[DEEPSEEK_MODEL] ?? 0;
    // An admin's token grant (POST /admin/people/:id/grant {id, realTokens, days}) is what a
    // grantee's requests fall back to once the plan's own limits stop them (AccountObject's
    // reserve: the week first, then the grant), so neither Free limit refuses them here.
    if (counted >= limit) {
      let grantLeft = await person.grantTokensLeft(c.now());
      // Path E (ENG-104): at the week's cap with nothing left to serve it, top the account up
      // automatically, once per account ever, when the switch is on. It is the same token grant
      // the admin route makes (grant.ts, ENG-95) under a fixed id, so a retry or a later cap hit
      // grants nothing more; the request then serves off it. Never for a blocked or suspended
      // account, and never when DeepSeek's family budget is exactly zero (ENG-52: off, and a
      // scoped grant never serves it, so the top-up would be wasted).
      if (grantLeft <= 0 && gate.config.autoTopupOn && !internal) {
        const allowance = await person.allowance(c.now(), limits);
        const familyOff = allowance.budgets.deepseek.usdPerWeek !== null && allowance.budgets.deepseek.usdPerWeek <= 0;
        const tokens = autoTopupCounted(gate.config);
        // Nothing to give (the amount set to 0) would only spend the once-ever marker: refuse instead.
        if (tokens > 0 && allowance.status !== "blocked" && allowance.status !== "suspended" && !familyOff) {
          const grant = await person.grantTopup({
            id: `grant:auto-cap-${identity.githubId}`,
            tokens,
            createdAt: c.now(),
            expiresAt: c.now() + 7 * DAY_MS,
            model: DEEPSEEK_MODEL,
          });
          if (grant.created) {
            console.log(`auto top-up: github ${identity.githubId} granted ${grant.tokens} counted tokens once, until ${new Date(grant.expiresAt).toISOString()}`);
            freeAutoTopupNotice = autoTopupNotice(gate.config.autoTopupRealTokens);
            // The funnel: the grant's own id, so a retry or the once-ever marker adds nothing.
            await recordFunnel(c, { id: `topup:grant:auto-cap-${identity.githubId}`, at: c.now(), event: "topup_granted", account: identity.githubId });
          }
          grantLeft = await person.grantTokensLeft(c.now());
        }
      }
      if (grantLeft <= 0) return freeRefusal(await headers(), counted, limit);
    } else if (capacityFull((await directory(c).freePlanWeek(c.now())).usd, gate.config)) {
      if ((await person.grantTokensLeft(c.now())) <= 0) {
        await countLimitHit("free_capacity_full");
        return apiError(402, "free_capacity_full", freeCapacityFullMessage(gate.config), { reason: "free_capacity_full", plansUrl: FREE_PLAN_URL, upgrade: { url: FREE_PLAN_URL, line: freeStarterLine(gate.config) }, resetsAt: new Date(weekEnd(c.now())).toISOString() }, await headers());
      }
    }
    freeMeter = { limit, counted, lapseStart: planState.lapseStart };
  }
  if (tool && identity.keyId && !internal) {
    const retry = await limited(c, `api:key:${identity.githubId}:${identity.keyId}`, perMinute(Math.max(1, gate.config.toolKeyRequestsPerMinute)));
    if (retry !== undefined) return rateLimited(retry, await headers());
  }
  // Below the bar with no free tokens: say who free tokens are for and how to ask anyway. The
  // refusal is counted per day for the sign-up funnel (ids and days only).
  if (!unmetered && !onFree && fullLimits.level === "starter" && (fullLimits.levelTokens ?? 0) <= 0) {
    await directory(c).recordRefusal(identity.githubId, c.now());
    await countLimitHit("below_bar");
    return apiError(403, "below_bar", belowBarLine(levelThresholds(gate.config)), { contact: CREDITS_REQUEST_EMAIL, request: ACCESS_REQUEST_PATH }, await headers());
  }

  let body: Record<string, unknown>;
  let bodyBytes: number;
  if (translated) {
    body = translated.body;
    bodyBytes = translated.bodyBytes;
  } else {
    const raw = await c.request.text();
    bodyBytes = new TextEncoder().encode(raw).length;
    if (bodyBytes > MAX_BODY_BYTES) return apiError(413, "request_too_large", "The request body is larger than 8 MB.", {}, await headers());
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return apiError(400, "invalid_request", "The body must be one JSON object.", {}, await headers());
    }
  }
  // The client's `stream` is forwarded to providers as it came in, but only the boolean true is
  // read as streaming: a string or number would make a provider stream while we read JSON.
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return apiError(400, "invalid_request", "`stream` must be true or false.", {}, await headers());
  }
  // A registry provider's model before it has a key or while it's off is as unknown as any other.
  // The Ultra Fast entry (ENG-751) isn't in the plan-agnostic offered list; the plan route
  // refuses it with 402 not_in_plan for an account without Fast capacity.
  const askedModelId = typeof body.model === "string" ? canonicalModelId(body.model) : body.model;
  if (!isAllowedModel(body.model) || (!offeredModels(gate.config).some((model) => model.id === askedModelId) && modelById(body.model)?.ultraFastOnly !== true)) {
    // Only the models this person can use here: DeepSeek, GPT-6 too with a GPT-6 budget and trust.
    const families = harness ? HARNESS_FAMILIES[harness] : FAMILIES;
    const allowed = (await modelsFor(c, gate.config, identity.githubId, gate.person))
      .filter((model) => families.includes(model.family) && !heldFromClient(model, gate.config.gpt6Clients, agent, isAdmin))
      .map((model) => model.id);
    return apiError(400, "model_not_allowed", modelNotAllowedMessage(body.model, allowed), { allowed }, await headers());
  }
  let requested = modelById(body.model)!;
  // What the client asked for, whatever serves (a plan's fallback, a provider's failover).
  const asked = requested;
  // ENG-751: back-compat for Fast-only accounts (no Standard capacity). Existing configs
  // (dl claude, dl opencode, scripts) call the Standard DeepSeek id; there it keeps routing
  // ultra-fast from the Fast weekly allowance, as before the two entries existed. Once the
  // account has Standard capacity, the old id is the Standard entry.
  if (requested.id === DEEPSEEK_MODEL && fastTier !== undefined && standardTier === undefined) requested = modelById(ULTRAFAST_MODEL)!;
  // Claude Code gets DeepSeek and Kimi (on the plans that include Kimi); OpenCode, Pi, Codex and Grok, every model.
  if (harness && !HARNESS_FAMILIES[harness].includes(requested.family)) {
    const families = HARNESS_FAMILIES[harness];
    const listed = await modelsFor(c, gate.config, identity.githubId, gate.person);
    const allowed = (await planModels(c, gate.config, identity.githubId, isAdmin, listed))
      .filter((model) => families.includes(model.family) && !heldFromClient(model, gate.config.gpt6Clients, agent, isAdmin))
      .map((model) => model.id);
    const { product } = HARNESS_WORDS[harness];
    const serves = `${planDisplayName(modelById(DEEPSEEK_MODEL)!)} and ${planDisplayName(modelById(PLAN_MODEL_KEYS.kimi)!)} (on Plus and Max)`;
    return apiError(400, "model_not_allowed", `${product} through dl serves ${serves}, not ${planDisplayName(requested)}. Switch models in ${product} with /model.`, { allowed }, await headers());
  }
  // GPT-6 in Autopilot only (gpt6Clients "autopilot", gpt6-clients.ts): another agent's harness
  // key gets the provider limit's shape pointing at DeepSeek. Admins pass, for testing.
  if (heldFromClient(requested, gate.config.gpt6Clients, agent, isAdmin)) {
    return apiError(
      402,
      "provider_limit",
      autopilotOnlyMessage(requested.name),
      { family: requested.family, provider: requested.provider, reason: AUTOPILOT_ONLY_REASON, resetsAt: null, alternative: DEEPSEEK_MODEL, clients: ["autopilot"] },
      await headers(),
    );
  }
  // ENG-514: the reason the global stop-loss coordinator refused this request's uncapped
  // admission (if it did). A tripped or ended test reads in its own line (Joe's copy).
  let stopLossRefusalReason: "tripped" | "ended" | "inactive" | "headroom" | "stale" | "unavailable" | undefined;
  const testCappedMessage = (message: string): string => stopLossRefusalReason === "tripped" || stopLossRefusalReason === "ended" ? DEEPSEEK_TEST_ENDED_LINE : message;
  /**
   * A paid plan's refusal, with the DeepSeek top-up pack's line when a pack can fix it (ENG-366):
   * the 402's message gains "$20 of DeepSeek, 1B tokens (95.5% caching applied), good until 8 Mar:
   * https://dl.new/usage?buy=ds-1b", its details gain `topup`, and the account gets the plan_cap
   * email once a week. Only a paid plan (never a free plan or a trial), only with billing on and a
   * pack on sale, and only for a refusal a DeepSeek pack can fix: the shared budget spent, or
   * DeepSeek's own meter full. A Kimi, Hy4 or GLM cap with DeepSeek room is left as it was.
   * ENG-471: an account that already bought this week's pack gets no offer and no plan_cap email;
   * the same refusal carries when the next pack opens instead.
   */
  const planRefusalResponse = async (
    refusal: { status: 402; code: string; message: string; details: Record<string, unknown> },
    headers: Record<string, string>,
  ): Promise<Response> => {
    // ENG-751: a Fast-only account calling the old Standard id (rewritten to the Ultra Fast entry)
    // still gets the pack line a Fast plan always had; the Ultra Fast id itself never offers one.
    const fixable = refusal.details.reason === "budget" || refusal.details.model === DEEPSEEK_MODEL || (asked.id === DEEPSEEK_MODEL && requested.id === ULTRAFAST_MODEL);
    // ENG-753: the plan that owns the refused meter (the refusal's own plan), never just the
    // highest active plan: a Standard budget refusal on a Fast+Standard account names Standard.
    const refusalPlan: PlanTierDef | undefined = isPlanId(refusal.details.plan) ? refusal.details.plan : paidPlan;
    // ENG-514: while the test has this account uncapped, a DeepSeek pack tops up nothing: no
    // offer, no plan_cap email. The refusal itself still carries.
    const testAppliesNow = gate.config.deepseekUncappedTest === true && (paidPlan === "plus" || paidPlan === "max");
    const uncappedNow =
      paidPlan && planState && testAppliesNow
        ? deepseekTestEffective({ plan: paidPlan, on: true, latchGuardUsd: planState.deepseekTestLatchGuardUsd ?? 0, spendUsd: planState.deepseekTestSpendUsd ?? 0, now: c.now(), coordinator: await stopLossState(c.env, c.now()) })?.uncapped === true
        : false;
    // ENG-454 slice 2: the account's own plan's pack (Lite: $2/50M; Starter and up: $20/1B).
    const forPlan = gate.config.topupPacks.filter((candidate) => packSellsTo(candidate, refusalPlan ?? paidPlan));
    const pack =
      !uncappedNow && paidPlan && planState && planState.trial?.active !== true && gate.config.stripe.secretKey !== undefined && forPlan.length > 0 && fixable
        ? forPlan.reduce((best, next) => (next.realDeepseekTokens > best.realDeepseekTokens ? next : best))
        : undefined;
    if (!pack || !paidPlan || !planState) return apiError(refusal.status, refusal.code, testCappedMessage(refusal.message), refusal.details, headers);
    // ENG-471: this week's pack is already bought: no offer, no email, just when the next one opens.
    if (!packCanBuyNow(pack, await person.packsGrantedSince(weekStart(c.now())))) {
      // No details.topup: there is nothing to buy until the week turns (docs/web-api-paid.md).
      return apiError(refusal.status, refusal.code, `${refusal.message} ${packWeekLimitMessage(c.now())}`, refusal.details, headers);
    }
    const url = `${webOrigin(c)}/usage?buy=${pack.id}`;
    const goodUntil = new Date(c.now() + pack.days * 86_400_000).toISOString();
    const modelId = String(refusal.details.model);
    const model = modelById(modelId);
    const modelName = model ? planDisplayName(model) : modelId;
    const limitReal =
      refusal.details.reason === "cost" && typeof refusal.details.realLimit === "number"
        ? refusal.details.realLimit
        : (capacityLimitFor(capacity ?? { tier: paidPlan }, modelId, gate.config, undefined, c.now())?.realTokens ??
          realFromCounted(Number(refusal.details.countedLimit ?? 0), gate.config.cachedTokenWeight));
    const copyPlan = refusalPlan ?? paidPlan;
    const used =
      refusal.details.reason === "budget"
        ? `you've used this week's budget on your ${planTitle(copyPlan)} plan`
        : refusal.details.reason === "cost"
          ? `you've used this week's ${planApproxTokens(limitReal)} DeepSeek tokens on your ${planTitle(copyPlan)} plan`
          : `you've used all ${planApproxTokens(limitReal)} ${modelName} tokens on your ${planTitle(copyPlan)} plan`;
    const values: PlanCapValues = {
      used,
      pack: `${packTokenLabel(pack.realDeepseekTokens)} DeepSeek tokens for $${pack.usd}`,
      checkoutUrl: url,
      upgrade: upgradeFor(copyPlan, modelId, withSeats(gate.config, planState.seats), c.now()) !== undefined ? "\n2. or move up a plan: https://dl.new/billing" : "",
    };
    const task = userEmail(c, gate.config, "plan_cap", identity.githubId, String(weekStart(c.now())), { planCap: values }).catch(() => "failed");
    if (c.background) c.background(task);
    else await task;
    return apiError(
      refusal.status,
      refusal.code,
      `${testCappedMessage(refusal.message)} Need more now? ${packOfferLine(pack, c.now(), isFastPlan(refusalPlan ?? paidPlan))}: ${url}`,
      { ...refusal.details, topup: { url, pack: pack.id, usd: pack.usd, realTokens: pack.realDeepseekTokens, goodUntil } },
      headers,
    );
  };
  // A paid plan (plans.ts, plan-route.ts): the model that serves and the meter it's held to, a
  // fallback to DeepSeek at a model's limit (with its notice), or the plan's refusal. The
  // provider's per-person caps (Pro's ration) don't apply: the plan's meter replaces them.
  let planServe: PlanServe | undefined;
  // ENG-514: the account's experimental-DeepSeek state, read once, for the grant/pack fallback
  // below, meter rebuilds (provider retries/failovers) and the budget warning.
  const deepseekTest = paidPlan && planState
    ? deepseekTestState({ plan: paidPlan, on: gate.config.deepseekUncappedTest === true, latchGuardUsd: planState.deepseekTestLatchGuardUsd ?? 0, spendUsd: planState.deepseekTestSpendUsd ?? 0 })
    : undefined;
  // ENG-428: the model the person asked for, kept before this gate moves `requested` to DeepSeek.
  const askedForBudget = requested.id;
  const deepseekAvailable = () => modelAvailable(modelById(DEEPSEEK_MODEL)!, gate.config, gate);
  // ENG-751: the plan whose allowance this request draws. The Ultra Fast entry is the Fast
  // plan's model (current or kept); every other model is the Standard plan's (current or kept).
  // A Fast-only account asking for another model gets the Fast plan's refusal naming its one
  // model. `routeState` carries the Ultra Fast transition-week count for a Fast-only account.
  // A Standard-only account asking for the Ultra Fast id is routed through the Standard plan so
  // planRoute refuses it (402 not_in_plan); it can never reach the ultra-fast upstream.
  const requestPlan: PlanTierDef | undefined = paidPlan !== undefined && planState !== undefined && capacity !== undefined
    ? (requested.id === ULTRAFAST_MODEL ? (fastTier ?? standardTier) : (standardTier ?? fastTier))
    : undefined;
  const routeState: PlanState | undefined = planState !== undefined && fastTier !== undefined && standardTier === undefined && capacity !== undefined
    ? { ...planState, counted: { ...planState.counted, [ULTRAFAST_MODEL]: ultrafastCounted(capacity, planState.counted) } }
    : planState;
  if (trialMeter) {
    // The trial serves DeepSeek V4.1 Flash only: any other model falls back to it with a notice
    // ("Kimi K3.1 starts when your plan starts."), whatever the fallback setting says. It is the
    // serve notice, shown once per session (ENG-504), not before every tool call's answer.
    let serveNotice: string | undefined;
    if (requested.id !== DEEPSEEK_MODEL) {
      const trialPlan = trialMeter.kind === "card" && isPaidPlan(trialMeter.plan) ? trialMeter.plan : undefined;
      const inPlan = trialPlan !== undefined && (planLimitFor(trialPlan, requested.id, withSeats(gate.config, planState?.seats ?? 1), undefined, c.now()) !== undefined || requested.id === BONUS_MODEL);
      serveNotice = inPlan ? startsWithPlanNotice(requested.id === BONUS_MODEL ? "The GPT-6 launch bonus" : planDisplayName(requested)) : notInTrialNotice(planDisplayName(requested));
    }
    planServe = {
      kind: "serve",
      model: DEEPSEEK_MODEL,
      meter: { kind: "trial", model: DEEPSEEK_MODEL, limit: trialMeter.limit, cachedTokenWeight: gate.config.cachedTokenWeight },
      view: undefined,
      notices: [],
      ...(serveNotice !== undefined ? { serveNotice } : {}),
      fellBack: requested.id !== DEEPSEEK_MODEL,
      bonus: false,
    };
    requested = modelById(DEEPSEEK_MODEL)!;
  } else if (freeMeter) {
    // The Free plan serves DeepSeek V4.1 Flash only: any other model falls back to it with a
    // notice ("Kimi K3.1 isn't on the Free plan."), held to the week's counted cap. The automatic
    // top-up's notice (Path E, ENG-104) comes first when it served this request.
    planServe = {
      kind: "serve",
      model: DEEPSEEK_MODEL,
      meter: { kind: "tokens", model: DEEPSEEK_MODEL, limit: freeMeter.limit, cachedTokenWeight: gate.config.cachedTokenWeight, ...(freeMeter.lapseStart !== null ? { lapseStart: freeMeter.lapseStart } : {}) },
      view: undefined,
      notices: [...(freeAutoTopupNotice ? [freeAutoTopupNotice] : [])],
      ...(requested.id !== DEEPSEEK_MODEL ? { serveNotice: notOnFreeNotice(planDisplayName(requested)) } : {}),
      fellBack: requested.id !== DEEPSEEK_MODEL,
      bonus: false,
    };
    requested = modelById(DEEPSEEK_MODEL)!;
  } else if (paidPlan && planState && capacity !== undefined && requestPlan !== undefined && routeState !== undefined) {
    const routed = await planRoute({
      plan: requestPlan,
      state: routeState,
      requested,
      agent,
      config: gate.config,
      deepseekAvailable: deepseekAvailable(),
      gate,
      grantBonus: (projection) => directory(c).gpt6BonusGrant(identity.githubId, projection),
      now: c.now(),
    });
    // A paid plan at a model's meter: an admin's token grant carries the request past it (it
    // comes off the grant in AccountObject.reserve, never the plan's week). The grant is the
    // DeepSeek model's only: a refused Kimi request is served by DeepSeek instead (with the
    // fallback notice), never by Kimi at a grant's counted price (Kimi costs ~27x more).
    let served = routed;
    // A refused Kimi/Hy4/GLM request never serves from a DeepSeek top-up pack (ENG-366): packs are
    // DeepSeek requests' only. Admin grants still carry another model past its meter, on DeepSeek.
    // An admin grant carries a refused model past its meter on DeepSeek (a DeepSeek pack only a
    // DeepSeek request, ENG-366). ENG-751: grants and packs stay on the Standard entry. A Fast-only
    // account calling the old Standard id (asked, rewritten to Ultra Fast) keeps the carry it had
    // before (served on Standard DeepSeek over the Standard route); a request for the Ultra Fast id
    // itself is never silently served from the Standard allowance.
    const legacyFastCarry = requested.id === ULTRAFAST_MODEL && asked.id === DEEPSEEK_MODEL;
    const grantCarry = requested.id === ULTRAFAST_MODEL && !legacyFastCarry
      ? 0
      : await person.grantTokensLeft(c.now(), { packs: requested.id === DEEPSEEK_MODEL || legacyFastCarry });
    if (served.kind === "refuse" && requested.family === "deepseek" && deepseekAvailable() && grantCarry > 0) {
      const exempt = deepseekTestExempt(planState);
      const viewCounted = Math.max(0, (routeState.counted[DEEPSEEK_MODEL] ?? 0) - exempt.counted);
      const view = capacityMeterFor(capacity, DEEPSEEK_MODEL, viewCounted, gate.config, planState.extra, c.now()) ?? { model: DEEPSEEK_MODEL, name: planDisplayName(modelById(DEEPSEEK_MODEL)!), counted: viewCounted, limit: 0, realLimit: 0 };
      if (view) {
        let budget = gate.config.planBudgetOn !== false ? capacityBudgetMeter(capacity, gate.config, planState.extra, c.now()) : undefined;
        if (budget !== undefined && exempt.budgetUnits > 0) budget = { ...budget, units: budget.units + exempt.budgetUnits };
        const meter = tokenMeter(view, gate.config.cachedTokenWeight, budget, capacityCostCeiling(capacity, gate.config, c.now()), exempt.counted);
        const uncappedTest = deepseekTest?.uncapped === true && requested.id !== ULTRAFAST_MODEL ? deepseekTest : undefined;
        served = {
          kind: "serve",
          model: DEEPSEEK_MODEL,
          meter: uncappedTest ? { ...meter, test: { guardUsd: uncappedTest.guardUsd }, ...(meter.cost ? { cost: { ...meter.cost, mode: "observe" as const } } : {}) } : meter,
          view,
          notices: [],
          ...(requested.id !== DEEPSEEK_MODEL ? { serveNotice: planFallbackNotice(planDisplayName(requested), planDisplayName(modelById(DEEPSEEK_MODEL)!)) } : {}),
          fellBack: requested.id !== DEEPSEEK_MODEL,
          bonus: false,
        };
      }
    }
    if (served.kind === "refuse") return planRefusalResponse(served, await headers());
    planServe = served;
    requested = modelById(served.model)!;
  }
  // A registry provider's model (providers.ts) that can't serve this person now: the GPT-6
  // limit's shape, pointing at DeepSeek. Out of credit, paused, its weekly budget or the
  // person's opt-in cap; checked before anything is reserved or sent.
  // A Pro-only provider (`provider<Plans>.<id>` "pro") refuses a free account (reason pro_only)
  // with the Upgrade link, and holds Pro to its weekly ration (person_cap, with the reset day).
  // A model with a fallback (GLM 5.3 Flash → DeepSeek) past its provider's credit or weekly
  // budget, or the person's cap: Autopilot gets the 402 below and switches itself (with its own
  // line); another agent launched by dl can't, so its fallback serves the request instead, with
  // `x-dl-fallback` and the reason in `x-dl-notice`.
  // GLM 5.3 Flash has two upstreams (DeepInfra, then Open Relay): it's blocked only when neither
  // can serve; the block names the upstream it is about. Its Pro-only rule and person cap are its own.
  const providerPlan = planServe ? "pro" : await planForProviders(c, gate.config, identity.githubId, [requested]);
  const route = routeFor(requested, gate.config, planServe ? { ...gate, personProviderWeekUsd: {} } : gate, unmetered, providerPlan, identity.githubId);
  const block = route.block;
  let effective = requested;
  let fallbackNotice: string | undefined;
  // A paying plan's request: the provider's block is worded without "free tokens" (#388).
  const paidRequest = paidPlan !== undefined && !trialMeter && !freeMeter;
  if (block) {
    const spec = providerSpec(route.blockProvider ?? (requested.provider as RegistryProviderId));
    const cap = personCapUsd(gate.config, requested);
    const resetsAt = block === "weekly_budget" || block === "person_cap" ? new Date(weekEnd(c.now())).toISOString() : null;
    const backup = requested.fallback ? modelById(requested.fallback) : undefined;
    if (agent && backup && FALLBACK_BLOCKS.includes(block) && modelAvailable(backup, gate.config, gate)) {
      effective = backup;
      const approx = cap !== undefined ? approxTokens(requested, cap) : undefined;
      fallbackNotice = providerFallbackNotice(requested, block, spec.name, backup.name, { resetsAt, ...(approx !== undefined ? { approxTokensPerWeek: approx } : {}), ...(paidRequest ? { paid: true } : {}) });
    }
  }
  if (block && effective === requested) {
    // Provider-side blocks (our spend caps, pauses or missing keys) are not the user's limit:
    // another coding agent or tool gets a transient 503 with no provider name. Autopilot keeps
    // the 402 provider_limit below because its client switches to DeepSeek on that code.
    if (agent && (block === "paused" || block === "out_of_credit" || block === "weekly_budget" || block === "no_key")) {
      return apiError(503, "upstream_unavailable", TEMPORARILY_UNAVAILABLE_MESSAGE, { reason: "no_upstream", retryable: true, retryAfter: 30, model: requested.id }, { ...(await headers()), "retry-after": "30" });
    }
    const spec = providerSpec(route.blockProvider ?? (requested.provider as RegistryProviderId));
    const plans = modelPlans(gate.config, requested);
    const cap = personCapUsd(gate.config, requested);
    const resetsAt = block === "weekly_budget" || block === "person_cap" ? new Date(weekEnd(c.now())).toISOString() : null;
    const pro = plans === "pro" && (block === "pro_only" || block === "person_cap");
    const upgrade = block === "pro_only" && gate.config.proOffered ? upgradeUrl(c) : null;
    const approxTokensPerWeek = cap !== undefined ? approxTokens(requested, cap) : undefined;
    const message = providerLimitMessage(requested, block, spec.name, plans, { ...(approxTokensPerWeek !== undefined ? { approxTokensPerWeek } : {}), upgradeUrl: upgrade, resetsAt, ...(paidRequest ? { paid: true } : {}) });
    // The Pro-only refusal is a Pro prompt: counted as seen in Pro's funnel (once a person a day).
    if (upgrade) await countPro(c, "seen", identity.githubId);
    return apiError(
      402,
      "provider_limit",
      message,
      {
        family: requested.family,
        provider: spec.id,
        reason: block,
        resetsAt,
        alternative: DEEPSEEK_MODEL,
        ...(pro ? { plans: "pro", approxTokensPerWeek: approxTokensPerWeek ?? null } : {}),
        ...(block === "pro_only" ? { upgradeUrl: upgrade } : {}),
      },
      await headers(),
    );
  }
  // Every level gets every model; basic and Starter on their smaller allowance.
  const sessionId = c.request.headers.get("x-session-id") ?? (typeof body.session_id === "string" ? body.session_id : undefined);
  // Any agent's session id, for the token allocator's session counts (allocator.ts).
  const sessionKey = sessionKeyOf(c.request.headers, body, input.sessionHint);
  // The session use descriptions and keyword labels are kept under: the client's session id, else
  // the allocator's key (Claude Code's x-claude-code-session-id or metadata.user_id session).
  const labelSession = sessionId ?? sessionKey;
  // Which coding agent asked: a dl-launched one by its harness key, any tool by a tool key, else Autopilot.
  const client: UseClient = harness ?? (tool ? "tool" : "autopilot");
  // What the request row keeps as its client: the harness, or `tool:<name>` from the tool's User-Agent.
  const recordedClient = harness ?? (tool ? toolClient(c.request.headers) : undefined);
  // The coding agent for router tracking (agent-picks.ts): kept per person and day with every request.
  const trackedAgent = requestAgent({ harness, tool, headers: c.request.headers });

  // Account-pooling routers (resale or sharing of free accounts) are refused outright: the free
  // tier is for one person's own coding, not an upstream for a proxy. An internal service account
  // is a hosted service by design.
  if (!unmetered && isProxyRouter(sessionId, c.request.headers.get("user-agent"), gate.config.detection)) {
    return apiError(403, "proxy_not_allowed", PROXY_ROUTER_MESSAGE, {}, await headers());
  }

  // Security work never goes to GPT-6 (security-route.ts): a session its use description labels
  // security, or whose text (user messages and tool results) the local pre-check matches, gets
  // the GPT-6 limit's refusal pointing at DeepSeek, for that session and the person's rest of the
  // UTC day. A match on any model is also recorded as the session's use description (no model
  // call), beside the request.
  const gpt6Check = requested.family === "gpt6" && !isAdmin && gate.config.securityOffGpt6;
  const precheck = gpt6Check || (!isAdmin && gate.config.useDescriptions) ? precheckTexts(body) : undefined;
  const signal = securitySignal(precheck, gate.config.detection);
  if (signal && precheck && gate.config.useDescriptions) {
    // A high match is reviewed by moderation, which sees what the pre-check read, cut to
    // MODERATION_INPUT_CHARS. The text lives only in this task; nothing stores it.
    const reviewText = fitToBudget(precheck, MODERATION_INPUT_CHARS).join("\n\n");
    const task = recordKeywordMatch(c, gate, { githubId: identity.githubId, sessionId: labelSession, client, signal, reviewText });
    if (c.background) c.background(task);
  }
  if (gpt6Check) {
    const held = await directory(c).gpt6SecurityCheck({ githubId: identity.githubId, sessionId: labelSession, now: c.now(), ...(signal ? { signal } : {}) });
    if (held) {
      return apiError(402, "gpt_limit", SECURITY_GPT6_MESSAGE, { family: "gpt6", resetsAt: securityHoldEnds(c.now()), reason: SECURITY_REASON, alternative: DEEPSEEK_MODEL }, await headers());
    }
  }

  // GPT-6 for non-admins, after the keyword pre-check: the trust gate (gpt6-trust.ts; on once
  // gpt6TrustedWeeklyUsdCap is above 0), then the pre-send checks of the request's new content
  // (presend-guard.ts). Every agent's GPT-6 request comes through here, whatever its API shape.
  // The GPT-6 launch bonus (planServe.bonus) skips the trust gate: an active paid plan is trusted
  // for the bonus only (its own $2/week meter, Autopilot only, the pre-send guard below). GPT-6
  // outside the bonus still needs trust.
  let trustedGpt6 = false;
  if (requested.family === "gpt6" && !isAdmin) {
    const trust = planServe?.bonus ? undefined : await gpt6TrustFor(c, gate.config, identity.githubId);
    if (trust && !trust.trusted) {
      return apiError(402, "gpt_limit", UNTRUSTED_GPT6_MESSAGE, { family: "gpt6", resetsAt: new Date(weekEnd(c.now())).toISOString(), reason: TRUST_REASON, alternative: DEEPSEEK_MODEL }, await headers());
    }
    if (trust) {
      trustedGpt6 = true;
      fullLimits = withTrustedGpt6Cap(fullLimits, gate.config);
      limits = withTrustedGpt6Cap(limits, gate.config);
    }
    if (gate.config.gpt6PresendGuard === "enforce") {
      const stopped = await presendGuard(c, gate, { githubId: identity.githubId, sessionId: labelSession, client, body });
      if (stopped) return apiError(402, "gpt_limit", GUARD_GPT6_MESSAGE, { family: "gpt6", resetsAt: securityHoldEnds(c.now()), reason: SECURITY_REASON, alternative: DEEPSEEK_MODEL }, await headers());
    }
  }

  if (gate.paused) return pausedError(await headers());
  const promptEstimate = estimatePromptTokens(bodyBytes);
  const promptTokens = realisticPromptTokens(promptEstimate);
  // ENG-904: the caller's speed tier: internal (admin or internal service account), paid (an
  // active paid plan; trials count as free), else free.
  const speedTier: SpeedTier = speedTierFor({ unmetered, paidPlan: paidPlan !== undefined, trial: trialMeter !== undefined });
  // ENG-815 cache-aware routing: the conversation (account + model + prompt prefix) stays on the
  // provider that last served it. Looked up only while tiered routing is on for Standard DeepSeek.
  let conversation: { key: string; home?: string; cachedShare?: number | null } | undefined;
  let conversationModelId: string | undefined;
  const conversationFor = async (modelId: string): Promise<{ key: string; home?: string; cachedShare?: number | null } | undefined> => {
    if (gate.config.tieredSpeedRouting !== true || modelId !== DEEPSEEK_MODEL) return undefined;
    const key = await conversationKeyFor(identity.githubId, modelId, body);
    if (!key) return undefined;
    let found: { provider: string; tier: string; cacheShare?: number } | undefined;
    try {
      found = await directory(c).conversationProvider(key);
    } catch (error) {
      // Just after a deploy the Directory instance can still run the previous version, which does
      // not implement conversationProvider yet ("does not implement the method"): serve the
      // request without a known home (same routing as before, `{ key }`) instead of 500ing the
      // chat/Anthropic routes (same as ENG-940's publicSpeed fallback, #1007). The successful
      // serve still records the provider, so affinity resumes on the next request.
      console.error("conversation affinity: lookup failed", error instanceof Error ? error.name : "error");
      return { key };
    }
    return found ? { key, home: found.provider, ...(found.cacheShare !== undefined ? { cachedShare: found.cacheShare } : {}) } : { key };
  };
  if (gate.config.tieredSpeedRouting === true && effective.id === DEEPSEEK_MODEL) {
    conversation = await conversationFor(effective.id);
    conversationModelId = effective.id;
  }
  // Which model actually serves: the requested one when its provider has a key and credit left,
  // else its fallback (GPT-6 Luna → DeepSeek). Never another model.
  let serving = servingModel(effective, gate, gate.config, identity.githubId, effective.id === ULTRAFAST_MODEL && fastTier !== undefined, planState?.team !== undefined, promptTokens, speedTier, conversation?.home ?? null, recordedClient);
  if (!serving) {
    // ENG-898: say why no provider can serve instead of blaming a top-up whenever the credit
    // pool is at 0. The credit pause is only the answer when every configured provider is out of
    // credit (or off) and the model's own credit pool is the one exhausted; weekly caps and
    // paused first-choice providers get their own wording.
    const fastRoute = effective.id === ULTRAFAST_MODEL && fastTier !== undefined;
    const blocks = noRouteBlocks(effective, gate.config, gate, { personId: identity.githubId, fast: fastRoute });
    const configured = blocks.filter((entry) => entry.block !== "no_key");
    const trackedCredit = effective.ultraFastOnly !== true && (effective.provider === "luminal" || effective.provider === "openai");
    const ownOutOfCredit = blocks.some((entry) => entry.provider === effective.provider && entry.block === "out_of_credit");
    const firstHeldByOther = blocks.some((entry) => entry.role === "first" && entry.block !== undefined && entry.block !== "no_key" && entry.block !== "out_of_credit");
    const creditPaused = trackedCredit && ownOutOfCredit && !firstHeldByOther && configured.length > 0 && configured.every((entry) => entry.block === "out_of_credit" || entry.block === "paused");
    if (creditPaused) {
      // The credit is used up: free and Pro usage pause (admins too) until it is topped up.
      const paused = await directory(c).creditPausedAlert(providerCredit(effective.provider, gate.config), c.now(), effective.provider === "openai" ? "openai" : "luminal");
      if (paused) await alert(c, [paused]);
      await countRefusal(c, "credit_exhausted", identity.githubId, identity.keyKind === "tool" ? toolClient(c.request.headers) : requestClient(otherAgent(identity), "credit_exhausted"));
      return apiError(503, "upstream_unavailable", TEMPORARILY_UNAVAILABLE_MESSAGE, { reason: "no_upstream", retryable: true, retryAfter: 30 }, { ...(await headers()), "retry-after": "30" });
    }
    return apiError(503, "upstream_unavailable", TEMPORARILY_UNAVAILABLE_MESSAGE, { reason: "no_upstream", retryable: true, retryAfter: 30 }, { ...(await headers()), "retry-after": "30" });
  }
  // Why free tokens are unavailable to a free-plan person right now, if they are: queued, or a
  // global cap reached. Pro and top-ups still work; the reservation decides which applies.
  const place = unmetered ? null : (gate.person?.queue ?? null);
  const { globalTotalUsdCap: total, globalWeeklyUsdCap: weekly } = gate.config;
  // Free tokens work inside dl only: a sign-in token with no session event in the last day that
  // made many requests no session event covers is in another tool (abuse.ts). Server keys (dl's server
  // mode) are left out; like the blocks below, Pro and top-ups still work.
  // An Autopilot key is dl's by construction (dl minted it for the Autopilot it launched).
  const outsideDl = gate.config.dlOnly && identity.via !== "key" && identity.via !== "autopilot" && gate.person?.outsideDl === true;
  const freeBlock: (() => Promise<Response>) | undefined = unmetered
    ? undefined
    : outsideDl
      ? async () => apiError(403, "dl_only", DL_ONLY_MESSAGE, {}, await headers())
      : place
        ? async () =>
            apiError(
              402,
              "free_tier_queued",
              queuedMessage(place.position, waitText(place.etaAt, c.now())),
              { position: place.position, etaAt: new Date(place.etaAt).toISOString(), offers: offers(gate.config), referralLink: link },
              await headers(),
            )
        : total !== undefined && gate.totalUsd >= total
          ? async () => apiError(503, "global_total_budget_reached", TOTAL_BUDGET_MESSAGE, { reason: "total_budget", pausedForEveryone: true, resetsAt: null }, await headers())
          : weekly !== undefined && gate.weekUsd >= weekly
            ? async () => {
                // The global caps read as a pause for everyone, with when it ends; a person's own key still works.
                const resumes = weekEnd(c.now());
                const resetsAt = new Date(resumes).toISOString();
                const retryAfter = String(Math.max(1, Math.ceil((resumes - c.now()) / 1000)));
                return apiError(503, "global_weekly_budget_reached", weeklyBudgetMessage(resetsAt), { reason: "weekly_budget", pausedForEveryone: true, resetsAt }, { ...(await headers()), "retry-after": retryAfter });
              }
            : undefined;

  const askedMax = numberOrUndefined(body.max_tokens) ?? numberOrUndefined(body.max_completion_tokens);
  // The GPT-6 launch bonus caps output per request.
  const requestedMax = planServe?.maxOutputTokens !== undefined ? Math.min(askedMax ?? planServe.maxOutputTokens, planServe.maxOutputTokens) : askedMax;
  // The requested model’s pool pays for the request, even when its fallback serves it: someone
  // who asks for Sol spends Sol’s allowance, not Luna’s.
  let pool = effective.pool;
  // A meter with its experimental-test marker removed: the account is back on its shadow meter,
  // whose guard mode is the configured one, not "observe".
  const stripTest = (meter: ReserveMeter): ReserveMeter => {
    if (meter.test === undefined) return meter;
    const { test: _test, ...rest } = meter;
    const mode = paidPlan ? (capacityCostCeiling(capacity ?? { tier: paidPlan }, gate.config, c.now())?.mode ?? "observe") : "observe";
    return { ...rest, ...(rest.cost ? { cost: { ...rest.cost, mode } } : {}) };
  };
  // On a paid plan every attempt is held to the meter of the model that serves it: the plan's
  // meter for its own model (a backup upstream included), DeepSeek's for a fallback to it.
  const meterOf = (modelId: string, allowTest = true) => {
    // A trial: its own meter for DeepSeek, nothing for any other model.
    if (planServe && trialMeter) return modelId === planServe.model ? planServe.meter : { kind: "trial" as const, model: modelId, limit: 0, cachedTokenWeight: gate.config.cachedTokenWeight };
    // The Free plan: the week's meter for DeepSeek, nothing for any other model.
    if (planServe && freeMeter) return modelId === planServe.model ? planServe.meter : { kind: "tokens" as const, model: modelId, limit: 0, cachedTokenWeight: gate.config.cachedTokenWeight, ...(freeMeter.lapseStart !== null ? { lapseStart: freeMeter.lapseStart } : {}) };
    if (!planServe || !paidPlan || !planState || capacity === undefined) return undefined;
    if (modelId === planServe.model) return allowTest ? planServe.meter : stripTest(planServe.meter);
    // ENG-751/ENG-753: a retry, failover or fallback is held to the summed meter of the grants
    // that own its model (the kept plan included), with the transition-week count for Ultra Fast.
    const servingState = routeState ?? planState;
    const meterPlan = planForModel(capacity, modelId);
    if (meterPlan === undefined) return { kind: "tokens" as const, model: modelId, limit: 0, cachedTokenWeight: gate.config.cachedTokenWeight };
    const exempt = deepseekTestExempt(servingState);
    const rawCounted = capacityCounted(capacity, modelId, servingState.counted);
    const viewCounted = modelId === DEEPSEEK_MODEL ? Math.max(0, rawCounted - exempt.counted) : rawCounted;
    const view = capacityMeterFor(capacity, modelId, viewCounted, gate.config, servingState.extra, c.now());
    if (!view) return { kind: "tokens" as const, model: modelId, limit: 0, cachedTokenWeight: gate.config.cachedTokenWeight };
    let budget = gate.config.planBudgetOn === false ? undefined : capacityBudgetMeter(capacity, gate.config, servingState.extra, c.now());
    if (budget !== undefined && exempt.budgetUnits > 0 && Object.hasOwn(budget.rates, modelId)) budget = { ...budget, units: budget.units + exempt.budgetUnits };
    let meter = tokenMeter(view, gate.config.cachedTokenWeight, budget, capacityCostCeiling(capacity, gate.config, c.now()), exempt.counted);
    if (deepseekTest?.uncapped && allowTest && modelId === DEEPSEEK_MODEL) {
      meter = { ...meter, test: { guardUsd: deepseekTest.guardUsd }, ...(meter.cost ? { cost: { ...meter.cost, mode: "observe" as const } } : {}) };
    }
    return meter;
  };
  const reserveFor = async (pool: Pool, serves: { model: FreeModel; provider: Upstream }, allowTest = true) => {
    const meter = meterOf(serves.model.id, allowTest);
    // ENG-514 slice 2: an experimental DeepSeek attempt is reserved at the global stop-loss before
    // the account reservation is made; refused, the account is served capped on its shadow meter.
    let stopLossReservation: { id: string; estimateUsd: number } | undefined;
    if (allowTest && meter?.test !== undefined && serves.model.id === DEEPSEEK_MODEL && paidPlan) {
      // ENG-1240: admitUncapped marks the request past its retry point before the stop-loss hold.
      const estimateUsd = estimateCostUsd(promptEstimate, Math.min(requestedMax ?? serves.model.maxOutputTokens, DEEPSEEK_MAX_OUTPUT_TOKENS), attemptListPrices(serves.model, serves.provider));
      const verdict = await admitUncapped(c, { account: identity.githubId, plan: paidPlan, estimateUsd });
      if (!verdict.ok) {
        console.error(`stop-loss: serving capped (${verdict.reason})`);
        stopLossRefusalReason = verdict.reason;
        if (planServe) {
          const { uncapped: _uncapped, ...rest } = planServe;
          planServe = rest;
        }
        return reserveFor(pool, serves, false);
      }
      stopLossReservation = { id: verdict.id, estimateUsd };
    }
    c.onReserve?.();
    const result = await person.reserve({
      pool,
      promptEstimate,
      requestedMaxTokens: requestedMax,
      limits: { ...limits, freeBlocked: freeBlock !== undefined },
      now: c.now(),
      provider: serves.provider,
      model: serves.model.id,
      // ENG-317: the serving upstream's credit prices, for the plan-mix USD record.
      creditPrices: creditPrices(serves.model),
      ...(meter ? { meter } : {}),
      ...(stopLossReservation ? { stopLossId: stopLossReservation.id } : {}),
      ...(stopLossReservation && paidPlan ? { shadowCapCounted: capacityLimitFor(capacity ?? { tier: paidPlan }, DEEPSEEK_MODEL, gate.config, undefined, c.now())?.countedTokens } : {}),
      ...(identity.keyId !== undefined ? { keyId: identity.keyId } : {}),
    });
    if (!result.ok && stopLossReservation) {
      await stopLossCall(c, (object) => object.release({ id: stopLossReservation!.id, now: c.now() }), undefined);
    }
    return result.ok && stopLossReservation ? { ...result, stopLoss: stopLossReservation } : result;
  };
  /**
   * The refusal for a reservation a plan's meter turned away (plan_limit) where nothing else
   * answers it (a retry's or a fallback's reservation, a meter that filled up in parallel): the
   * Free plan's, a no-card trial's used-up, or the paid plan's own 402 plan_limit for that meter's
   * model. Undefined when none fits (a model outside the plan, the GPT-6 bonus, a card trial):
   * the caller's 503 stands.
   */
  const planLimitError = async (failed: Extract<Awaited<ReturnType<typeof reserveFor>>, { code: "plan_limit" }>): Promise<Response | undefined> => {
    const quota = quotaHeaders(failed.allowance);
    // ENG-317: the plan's week reached its real-token cap. No retry and no fallback: every model
    // draws on the same plan week, so the cost refusal is the answer. The guard is on the standard
    // plans only (planCostCeiling), never a team tier: a team's caps are its own per-model meters.
    if (failed.cost && paidPlan && isPaidPlan(paidPlan)) {
      const refusal = costRefusal(standardTier !== undefined && isPaidPlan(standardTier) ? standardTier : paidPlan, gate.config, c.now());
      await countLimitHit("plan_limit:cost");
      return planRefusalResponse(refusal, quota);
    }
    if (freeMeter) return freeRefusal(quota, freeMeter.counted, freeMeter.limit);
    if (trialMeter?.kind === "nocard") {
      await countLimitHit("trial_used_up");
      return apiError(402, "trial_used_up", noCardUsedUpMessage(trialMeter.realLimit), { reason: "trial_used_up", plansUrl: "https://dl.new" }, quota);
    }
    if (!paidPlan || !planState || !capacity || failed.meter.kind !== "tokens") return undefined;
    const servingState = routeState ?? planState;
    // ENG-1119: the hint counts usage net of what uncapped-test DeepSeek already drew.
    const exempt = deepseekTestExempt(servingState);
    const exemptCounted = exempt.counted > 0 ? { ...servingState.counted, [DEEPSEEK_MODEL]: Math.max(0, (servingState.counted[DEEPSEEK_MODEL] ?? 0) - exempt.counted) } : servingState.counted;
    const exemptDrawn = servingState.budgetDrawnUnits !== undefined && exempt.budgetUnits > 0 ? Math.max(0, servingState.budgetDrawnUnits - exempt.budgetUnits * BUDGET_UNITS) : servingState.budgetDrawnUnits;
    const meterPlan = planForModel(capacity, failed.meter.model) ?? paidPlan;
    const view = capacityMeterFor(capacity, failed.meter.model, Math.max(failed.used, failed.meter.limit), gate.config, servingState.extra, c.now());
    if (!view) return undefined;
    const refusal = limitRefusal(meterPlan, view, c.now(), gate.config, servingState.fallback, exemptCounted, exemptDrawn, servingState.extra, { share: servingState.cacheShare ?? null, realUsed: servingState.costTokensUsed }, capacity);
    await countLimitHit(`plan_limit:${failed.meter.model}`);
    return planRefusalResponse(refusal, quota);
  };
  /** ENG-942: the refusal for a key over its own weekly real-token limit (that key only). */
  const keyLimitError = async (failed: Extract<Awaited<ReturnType<typeof reserveFor>>, { code: "key_limit" }>): Promise<Response> => {
    await countLimitHit("key_limit");
    const resetsAt = new Date(weekEnd(c.now())).toISOString();
    const retryAfter = String(Math.max(1, Math.ceil((weekEnd(c.now()) - c.now()) / 1000)));
    const message = `This API key reached its weekly limit of ${allowanceTokens(failed.limit)} tokens. Resets ${RESET_LABEL} (in ${timeLeft(c.now(), weekEnd(c.now()))}). Other keys on this account keep working.`;
    return apiError(402, "key_limit", message, { reason: "key_limit", keyId: failed.keyId, limit: failed.limit, used: failed.used, resetsAt, retryAfterSeconds: Math.max(1, Math.ceil((weekEnd(c.now()) - c.now()) / 1000)) }, { ...quotaHeaders(failed.allowance), "retry-after": retryAfter });
  };
  let reservation = await reserveFor(pool, serving);
  // Top-ups (a DeepSeek pack or an admin grant) are the Standard entry's only (ENG-366, ENG-751):
  // they serve only the Standard DeepSeek model (AccountObject.reserve), which routes Standard
  // already, so an Ultra Fast request never serves from one over the ultra-fast route.
  // The trial filled up between the read and the reservation (requests in parallel).
  if (!reservation.ok && reservation.code === "plan_limit" && trialMeter) {
    if (trialMeter.kind === "nocard") {
      await countLimitHit("trial_used_up");
      return apiError(402, "trial_used_up", noCardUsedUpMessage(trialMeter.realLimit), { reason: "trial_used_up", plansUrl: "https://dl.new" }, quotaHeaders(reservation.allowance));
    }
    const task = convertTrial(c, identity.githubId).catch(() => "failed");
    if (c.background) c.background(task);
    return apiError(503, "trial_converting", TRIAL_CONVERTING_MESSAGE, { retryable: true }, { ...quotaHeaders(reservation.allowance), "retry-after": "30" });
  }
  // The Free plan's week filled up between the read and the reservation (requests in parallel).
  if (!reservation.ok && reservation.code === "plan_limit" && freeMeter) return freeRefusal(quotaHeaders(reservation.allowance), freeMeter.counted, freeMeter.limit);
  // ENG-317: the plan's week reached its real-token cap between the read and the reservation.
  // Every model draws on the same plan week, so there is no fallback to try. Standard plans only:
  // a team tier's caps are its own per-model meters, not this guard.
  if (!reservation.ok && reservation.code === "plan_limit" && reservation.cost && paidPlan && isPaidPlan(paidPlan)) {
    const refusal = costRefusal(paidPlan, gate.config, c.now());
    await countLimitHit("plan_limit:cost");
    return planRefusalResponse(refusal, quotaHeaders(reservation.allowance));
  }
  // The meter filled up between the plan's read and the reservation (requests in parallel):
  // DeepSeek in its place when allowed, else the plan's refusal.
  if (!reservation.ok && reservation.code === "plan_limit" && planServe && paidPlan && planState && requestPlan !== undefined) {
    const servingState = routeState ?? planState;
    const next = afterMeterFull({ plan: requestPlan, state: servingState, served: planServe, deepseekAvailable: deepseekAvailable(), config: gate.config, now: c.now() });
    if (next.kind === "refuse") {
      await countLimitHit(`plan_limit:${next.details.model ?? requested}`);
      return planRefusalResponse(next, quotaHeaders(reservation.allowance));
    }
    const nextModel = modelById(next.model)!;
    if (nextModel.id !== conversationModelId) {
      conversation = await conversationFor(nextModel.id);
      conversationModelId = nextModel.id;
    }
    const nextServing = servingModel(nextModel, gate, gate.config, identity.githubId, nextModel.id === ULTRAFAST_MODEL && fastTier !== undefined, planState?.team !== undefined, promptTokens, speedTier, conversation?.home ?? null, recordedClient);
    if (!nextServing) {
      return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryable: true }, quotaHeaders(reservation.allowance));
    }
    planServe = next;
    requested = nextModel;
    effective = nextModel;
    serving = nextServing;
    pool = nextModel.pool;
    reservation = await reserveFor(pool, nextServing);
    if (!reservation.ok && reservation.code === "plan_limit") {
      // Standard plans only (ENG-317): a team tier never carries the cost guard.
      if (reservation.cost && isPaidPlan(paidPlan)) {
        const refusal = costRefusal(standardTier !== undefined && isPaidPlan(standardTier) ? standardTier : paidPlan, gate.config, c.now());
        await countLimitHit("plan_limit:cost");
        return planRefusalResponse(refusal, quotaHeaders(reservation.allowance));
      }
      const meterPlan = (capacity !== undefined ? planForModel(capacity, next.model) : undefined) ?? paidPlan;
      const view = capacity !== undefined ? capacityMeterFor(capacity, next.model, Number.MAX_SAFE_INTEGER, gate.config, servingState.extra, c.now()) : undefined;
      const exempt = deepseekTestExempt(servingState);
      const exemptCounted = exempt.counted > 0 ? { ...servingState.counted, [DEEPSEEK_MODEL]: Math.max(0, (servingState.counted[DEEPSEEK_MODEL] ?? 0) - exempt.counted) } : servingState.counted;
      const exemptDrawn = servingState.budgetDrawnUnits !== undefined && exempt.budgetUnits > 0 ? Math.max(0, servingState.budgetDrawnUnits - exempt.budgetUnits * BUDGET_UNITS) : servingState.budgetDrawnUnits;
      const refusal = view && capacity !== undefined ? limitRefusal(meterPlan, view, c.now(), gate.config, servingState.fallback, exemptCounted, exemptDrawn, servingState.extra, { share: servingState.cacheShare ?? null, realUsed: servingState.costTokensUsed }, capacity) : undefined;
      if (refusal) return planRefusalResponse(refusal, quotaHeaders(reservation.allowance));
    }
  }
  // Out of tokens on a limited allowance: the allocator is waited for (or its grace given) rather
  // than refusing on our own system's account (allocator.ts rescue).
  if (
    !reservation.ok &&
    reservation.code === "quota_exceeded" &&
    reservation.reason === "tokens" &&
    reservation.allowance.plan === "free" &&
    !freeBlock &&
    allocatorOn &&
    limitedLevel(fullLimits) &&
    // Another agent's share (otherHarnessShare, when below 1) used up while the whole allowance isn't: that refusal stands.
    (!agent || gate.config.otherHarnessShare >= 1 || ((await person.allowance(c.now(), fullLimits, pool)).remaining ?? Infinity) < promptEstimate + MIN_OUTPUT_TOKENS)
  ) {
    const state = gate.person?.allocator ?? null;
    const step = stepOf(fullLimits, state, weekStart(c.now()));
    const next = await rescue(await allocatorRun(c, gate.config, identity.githubId), {
      githubId: identity.githubId,
      fromTokens: step,
      usedThisWeek: reservation.allowance.usedThisWeek,
      stage: stageOf(step, state),
      state,
      ...(c.background ? { background: c.background } : {}),
    });
    if (next && gate.person) {
      gate.person.allocator = next;
      fullLimits = allocated(gate.config, baseLimits, identity.githubId, gate.person, c.now());
      if (trustedGpt6) fullLimits = withTrustedGpt6Cap(fullLimits, gate.config);
      limits = agent ? { ...fullLimits, harnessShare: gate.config.otherHarnessShare } : fullLimits;
      reservation = await reserveFor(pool, serving);
    }
  }
  if (!reservation.ok) {
    const quota = quotaHeaders(reservation.allowance);
    if (reservation.code === "key_limit") return await keyLimitError(reservation);
    if (reservation.code === "plan_limit") return (await planLimitError(reservation)) ?? apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryable: true }, quota);
    // Another coding agent's share is used up while the whole allowance isn't: say so, and that
    // Autopilot can still use the rest.
    if (agent && (reservation.code === "quota_exceeded" || reservation.code === "trial_ended") && !(freeBlock && reservation.allowance.plan === "free")) {
      const whole = await person.allowance(c.now(), fullLimits, pool);
      const wholeLeft = whole.remaining === null || whole.remaining > 0;
      if (wholeLeft && !(whole.plan === "free" && whole.trial?.ended)) {
        const resetsAt = reservation.code === "trial_ended" ? undefined : new Date(reservation.allowance.resetsAt).toISOString();
        const message = harness ? harnessLimitMessage(gate.config.otherHarnessShare, resetsAt, reservation.allowance.plan, harness, gate.config.proOffered) : toolLimitMessage(gate.config.otherHarnessShare, resetsAt, reservation.allowance.plan);
        await countLimitHit("harness_limit");
        return apiError(402, "harness_limit", message, { harness: agent, share: gate.config.otherHarnessShare, ...(resetsAt ? { resetsAt } : {}), offers: offers(gate.config) }, quota);
      }
    }
    if (reservation.code === "quota_exceeded") {
      if (freeBlock && reservation.allowance.plan === "free") return freeBlock();
      const resetsAt = new Date(reservation.allowance.resetsAt).toISOString();
      // GPT-6's week used up while DeepSeek's isn't: point there instead of a dead end.
      if (reservation.family === "gpt6" && reservation.deepseekLeft && modelAvailable(modelById(DEEPSEEK_MODEL)!, gate.config, gate)) {
        await countLimitHit("gpt_limit");
        return apiError(
          402,
          "gpt_limit",
          gptLimitMessage(reservation.allowance.plan, gate.config.proOffered),
          { family: "gpt6", resetsAt, subscriptions: await subscriptionOffers(c, gate.config), reason: reservation.reason, alternative: DEEPSEEK_MODEL, offers: offers(gate.config) },
          quota,
        );
      }
      // Which limit ran out (the token allowance or the dollar one), named in the refusal.
      const limitName = refusalLimitName(reservation.allowance, reservation.reason, reservation.family, serving.model, gate.config.cachedTokenWeight);
      // Monthly dl.new plans replace the legacy-Pro paywall while checkout is on.
      const subscriptions = (await bestEffort("plan catalogue not available for a limit refusal", () => subscriptionOffers(c, gate.config))) ?? [];
      const proPrompt =
        !unmetered && reservation.allowance.plan === "free" && !reservation.allowance.trial && (reservation.family === "deepseek" || !reservation.deepseekLeft) ? subscriptions.length ? null : proPromptFor(c, gate.config, limitName) : null;
      if (proPrompt) await countPro(c, "seen", identity.githubId);
      // A basic or Starter week used up: what the level gets, when it resets, and the ways to more.
      if (!unmetered && reservation.allowance.plan === "free" && (level === "basic" || level === "starter")) {
        await countLimitHit(`${level}_limit`);
        return apiError(
          402,
          `${level}_limit`,
          proPrompt
            ? `${proPrompt.message}, or type /request in dl and tell us what you're building.`
            : limitLine(level, limits.levelTokens ?? 0, limits.weeklyUsd, limits.deepseekWeeklyUsd ?? undefined, limitName),
          { resetsAt, subscriptions, reason: reservation.reason, family: reservation.family, request: ACCESS_REQUEST_PATH, offers: offers(gate.config), referralLink: link, ...(proPrompt ? { proPrompt: proPrompt.view } : {}) },
          quota,
        );
      }
      await countLimitHit("quota_exceeded");
      return apiError(
        402,
        "quota_exceeded",
        proPrompt ? proPrompt.message : quotaMessage(reservation.reason, resetsAt, reservation.allowance.plan),
        { resetsAt, subscriptions, reason: reservation.reason, family: reservation.family, offers: offers(gate.config), referralLink: link, ...(proPrompt ? { proPrompt: proPrompt.view } : {}) },
        quota,
      );
    }
    if (reservation.code === "trial_ended") {
      const subscriptions = (await bestEffort("plan catalogue not available for the trial response", () => subscriptionOffers(c, gate.config))) ?? [];
      await countLimitHit("trial_ended");
      return apiError(402, "trial_ended", trialEndedMessage(reservation.trial.tokens, gate.config.proOffered ? usdLabel(gate.config.offers.pro.priceUsdMonthly) : null), { trial: trialView(reservation.allowance), subscriptions, offers: offers(gate.config) }, quota);
    }
    if (reservation.code === "blocked") return blockedError(quota);
    if (reservation.code === "suspended") return apiError(403, "suspended", "This account is suspended from the free tier.", {}, quota);
    return apiError(403, "not_invited", "This GitHub account isn't on the free tier.", {}, quota);
  }

  const stream = body.stream === true;
  const alwaysStream = gate.config.alwaysStreamUpstream;
  const upstreamStream = stream || alwaysStream;
  // Every provider payload built by spreading `body` forwards a real boolean.
  body.stream = upstreamStream;
  if (coldEmergencyBlocked(serving, gate.config, speedTier, promptTokens, stream)) {
    const coolingFrom = serving.cooledFrom!;
    const until = Math.max(gate.cooledUntil?.[coolingFrom] ?? 0, gate.cooledUntil?.[`${coolingFrom}:${serving.model.id}`] ?? 0);
    const retryAfter = Math.max(1, Math.ceil((until - c.now()) / 1000));
    // Release the allowance hold without recording a request: no upstream was called.
    await person.settle({ reservationId: reservation.reservationId, charged: 0, costUsd: 0, rawTokens: 0, limits, now: c.now() });
    const stopLoss = "stopLoss" in reservation ? reservation.stopLoss : undefined;
    if (stopLoss !== undefined) await stopLossCall(c, (object) => object.release({ id: stopLoss.id, now: c.now() }), undefined);
    await countLimitHit("primary_cooling");
    return apiError(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, { retryable: true, reason: "primary_cooling", retryAfter }, { ...quotaHeaders(reservation.allowance), "retry-after": String(retryAfter) });
  }
  const user = await safetyIdentifier(identity.githubId);
  const cooldownMs = gate.config.openRouterHostCooldownMinutes * 60_000;
  const failingHosts = cooldownMs > 0 && serving.provider === "openrouter" ? await hosts(c).failingHosts(c.now() - cooldownMs) : [];
  const started = c.now();
  /**
   * ENG-1164: the step to the model's fallback model (GLM/Hy4/GPT-6 -> DeepSeek) after a failure
   * before any bytes reach the client. The fallback model's own provider when it can serve now,
   * as before; otherwise the fallback model's live serving route (DeepSeek's first-choice
   * upstreams while Luminal is out of credit), never the provider that just failed when another
   * can serve it. Undefined when no other provider can serve the fallback model.
   */
  const fallbackStep = (model: FreeModel, avoid: Upstream | undefined): Step | undefined => {
    const backup = fallbackOf(model.id);
    if (!backup) return undefined;
    if (providerReady(backup.provider, gate.config, gate)) return { model: backup, provider: backup.provider, fallback: true };
    const routed = servingModel(backup, gate, gate.config, identity.githubId, false, planState?.team !== undefined, promptTokens, speedTier, null, recordedClient);
    if (!routed) return undefined;
    // Only a live first-choice upstream of the fallback model is a route for it; the legacy
    // OpenRouter compatibility route (when Luminal has no key at all) is not one.
    const ready: readonly Upstream[] = firstChoiceUpstreams(gate.config, backup, gate.providerSpend ?? { usedUsd: {}, weekUsd: {} }, identity.githubId, false);
    const provider = [routed.provider, ...(routed.backups ?? [])].find((candidate) => candidate !== avoid && ready.includes(candidate));
    if (provider === undefined) return undefined;
    return { model: onUpstream(backup, provider), provider, fallback: true };
  };
  const failoverFallback = fallbackStep(serving.model, serving.provider);
  const budgetMs = requestFailoverBudgetMs(serving.model, serving.provider, serving.backups, gate.config, promptEstimate, upstreamStream, { tier: speedTier, cachedShare: conversation?.cachedShare ?? null, ...(conversation?.home !== undefined ? { home: conversation.home } : {}) }, failoverFallback?.provider);
  let warmRetried = false;
  const trustSession = sessionId ?? (identity.harnessKeyId ? `harness:${identity.harnessKeyId}` : undefined);

  /**
   * Settles one attempt against the model that served it: the person's allowance at that
   * model's list prices, and the provider's credit at its own. `host` is who served or failed
   * the request; with `failure`, it goes on the failing list too.
   */
  const settle = async (
    model: FreeModel,
    provider: Upstream,
    reservationId: string,
    usage: Usage | undefined,
    status: string,
    options: { chargeNothing?: boolean; host?: string; failure?: HostFailure; ttfbMs?: number; ttftMs?: number; upstreamError?: boolean; outcome?: UpstreamOutcome; creditUsd?: number; outputTokens?: number; refusal?: { status: number; reason?: string }; visibleError?: boolean; upstreamId?: string | null; upstreamStatus?: number | null; attempt?: AttemptTiming; streamEndAtMs?: number | null; billPrompt?: boolean } = {},
    stopLoss?: { id: string },
  ) => {
    const { chargeNothing = false, host, failure } = options;
    if (host && failure && cooldownMs > 0) await hosts(c).markHostFailing(host, c.now());
    const charged = chargeNothing ? 0 : usage ? chargedTokens(usage, gate.config.cachedTokenWeight) : undefined;
    const cost = chargeNothing ? 0 : usage ? (provider === "openrouter" ? costOf(usage, 0) : costAtPrices(usage, model.prices)) : undefined;
    const rawTokens = chargeNothing ? 0 : usage ? usage.promptTokens + usage.completionTokens : undefined;
    // Without usage the person is charged an estimate (AccountObject.settle): nothing when no
    // output was streamed, else a realistic prompt plus the output streamed, at the model's prices.
    // With billPrompt (a client cancel after headers) the prompt estimate is charged even with no output.
    const noUsage = charged === undefined ? { outputTokens: options.outputTokens ?? 0, prices: model.prices, cachedTokenWeight: gate.config.cachedTokenWeight, ...(options.billPrompt ? { billPrompt: true } : {}) } : undefined;
    // ENG-895: a chargeNothing settle still records the provider's side of the attempt in the
    // provider_attempts ledger: the usage the provider reported, or (with no usage) the prompt
    // estimate plus any output streamed. The person is charged 0 and the meters record 0 charged.
    const providerUsage = chargeNothing
      ? usage ?? (options.outputTokens ? estimatedUsage(promptEstimate, options.outputTokens, 0) : undefined)
      : undefined;
    // A backup provider or a fallback model served (a plan's fallback, a provider's failover).
    const failover = model.id !== asked.id || provider !== serving!.provider;
    // ENG-815 cache-aware routing: a successful, non-failover serve records the conversation's
    // provider. A failover or a cooldown substitution serves the backup for this request only
    // (home stays), so the next request returns to the held provider. A new conversation served
    // by a cooldown substitution keeps no home (ENG-1035). Home moves only on below-floor, a home genuinely
    // not ready, or the free-tier cash exclusion.
    let conversationServe: ConversationServe | undefined;
    if (conversation && conversationModelId === model.id && !chargeNothing && (status === "ok" || status === "no_usage")) {
      const home = conversation.home;
      // The planned provider was skipped because it is in error cooldown (withoutCooledDown).
      const cooledFrom = serving?.cooledFrom;
      const cooledSwap = cooledFrom !== undefined && cooledFrom !== provider;
      const cooledHome = home !== undefined && home !== provider && cooledFrom === home;
      let reason: ConversationServe["reason"] = "not_ready";
      if (home !== undefined && home !== provider) {
        const homeBelow = gate.tiered?.states?.[tierStateKey(model.id, speedTier, home)]?.below === true;
        if (homeBelow) reason = "floor";
        else if (cooledHome) reason = "cooldown";
        else if (speedTier === "free" && tieredSpeedRules(gate.config).excludeFromFirstFree.includes(home)) reason = "rank";
        else reason = "not_ready";
      } else if (cooledSwap) reason = "cooldown";
      const cacheShare = usage && usage.promptTokens > 0 ? usage.cachedTokens / usage.promptTokens : undefined;
      conversationServe = { key: conversation.key, model: model.id, tier: speedTier, provider, allowMove: !failover && !cooledHome && !(home === undefined && cooledSwap), reason, ...(cacheShare !== undefined ? { cacheShare } : {}) };
    }
    const meter = { tool: recordedClient ?? "autopilot", failover, bonus: planServe?.bonus === true && model.id === planServe.model, ...(trialMeter ? { trial: true } : {}), ...(freeMeter?.lapseStart !== undefined && freeMeter.lapseStart !== null ? { lapseStart: freeMeter.lapseStart } : {}) };
    // The request row. The settle writes it from inside the Account DO (ENG-142): the charge and
    // its record are then one call, so a client that hangs up (or any other way the request ends
    // after the charge) can't leave the person counted for a request the usage stats never see.
    const settledAt = c.now();
    const attempt = options.attempt;
    if (attempt) attempt.endMs ??= settledAt;
    const record: SettleRecord = {
      githubId: identity.githubId,
      // An internal service account's requests are admin spend: never the free tier's caps.
      isAdmin: unmetered,
      at: started,
      model: model.id,
      askedModel: asked.id,
      status,
      latencyMs: settledAt - started,
      receivedAtMs: c.receivedAt ?? null,
      settleAtMs: settledAt,
      streamEndAtMs: options.streamEndAtMs ?? null,
      attemptIndex: attempt?.index ?? null,
      attemptStartMs: attempt?.startMs ?? null,
      headersMs: attempt?.headersMs ?? null,
      firstContentMs: attempt?.firstContentMs ?? null,
      lastContentMs: attempt?.lastContentMs ?? null,
      attemptEndMs: attempt?.endMs ?? null,
      ...(host ? { host } : {}),
      ...(host && failure ? { hostFailure: failure } : {}),
      upstream: provider,
      ttfbMs: options.ttfbMs ?? null,
      ttftMs: options.ttftMs ?? null,
      ...(options.upstreamError ? { upstreamError: true } : {}),
      ...(options.outcome ? { upstreamOutcome: options.outcome } : {}),
      ...(options.upstreamId !== undefined ? { upstreamId: options.upstreamId } : {}),
      ...(options.upstreamStatus !== undefined ? { upstreamStatus: options.upstreamStatus } : {}),
      ...(options.visibleError ? { visibleError: true } : {}),
      ...(failover ? { failover: true } : {}),
      ...(identity.via === "key" ? { viaKey: true } : {}),
      ...(recordedClient ? { harness: recordedClient } : {}),
      agent: trackedAgent,
      // The requested model's budget paid, even when its fallback served.
      family: effective.family,
      speedTier,
      ...(conversationServe ? { conversation: conversationServe } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      // Multi-turn use for GPT-6's trust gate, from any agent: the session id, or the harness key of a dl opencode run.
      ...(trustSession ? { trustSession } : {}),
      ...(trialMeter ? { trial: trialMeter.kind } : {}),
      ...(freeMeter ? { freePlan: true } : {}),
    };
    const settled = (await person.settle({
      reservationId,
      charged,
      costUsd: cost,
      ...(rawTokens !== undefined ? { rawTokens } : {}),
      ...(usage && !chargeNothing ? { usage } : {}),
      ...(providerUsage ? { providerUsage, providerUsageEstimated: usage === undefined } : {}),
      ...(noUsage ? { noUsage } : {}),
      meter,
      // ENG-428: the budget draws at the rate of the model the person asked for, not the fallback's.
      budgetModel: budgetAsker(askedForBudget, model.id),
      limits,
      now: c.now(),
      record,
      policy: policyOf(gate.config),
      serving: servingContext(c, gate.config, model, gate.providerSpend),
      ...(identity.keyNetworkChanged ? { keyNetworkChanged: true } : {}),
      credit: { ...(provider === "openrouter" && registryOpenRouterModel(model, gate.config) ? { cash: true } : {}), ...(options.creditUsd !== undefined ? { reportedUsd: options.creditUsd } : {}), ...(options.upstreamError ? { upstreamError: true } : {}), chargeNothing, prices: attemptListPrices(model, provider) },
    })) as Awaited<ReturnType<AccountObject["settle"]>> & { ledger?: { actualUsd: number; shadowUsd: number; incrementalUsd: number; estimated: number; uncapped: number } };
    if (settled.alerts !== undefined && settled.alerts.length > 0) {
      const isKeySafety = (item: Alert) => item.subject.startsWith(KEY_SAFETY_SUBJECT);
      const otherAlerts = settled.alerts.filter((item) => !isKeySafety(item));
      if (otherAlerts.length > 0) await alert(c, otherAlerts);
      // ENG-883: key-safety alerts go to #product-eng (Ash) only — never the owner alert email
      // (same as ENG-1014 for burn alerts), best-effort and never on the response path.
      // ENG-1023: off by default since 23 Dec (Sina: the new-network posts spammed #product-eng);
      // keySafetyAlerts turns the post back on. The alert is still produced and deduped.
      if (gate.config.keySafetyAlerts) queueKeySafetySlack(c, settled.alerts);
      // ENG-980: Free plan pool alerts (80% / full) also post to #product-eng (Ash), beside the
      // owner alert email; the Directory's alerts_sent keys prevent a double post.
      queueFreePoolSlack(c, settled.alerts);
    }
    // ENG-615: a provider's refusal, counted per day, upstream, model, status and account. The
    // reason is the existing identifier only; the provider's message and the request never are.
    if (options.refusal) await countProviderRefusal(c, identity.githubId, { upstream: provider, model: model.id, ...options.refusal });
    // ENG-514 slice 2: settle (or release) the attempt's global stop-loss reservation with the
    // ledger's figures. A reservation that ended up capped releases instead, so capped traffic
    // never counts toward the cohort's stop-loss.
    if (stopLoss !== undefined && settled.ledger !== undefined) {
      const ledger = settled.ledger;
      if (ledger.uncapped === 1) await stopLossCall(c, (object) => object.settle({ id: stopLoss.id, incrementalUsd: ledger.incrementalUsd, weekStart: weekStart(started), now: c.now() }), { settled: false });
      else await stopLossCall(c, (object) => object.release({ id: stopLoss.id, now: c.now() }), undefined);
    }
    // Path E (ENG-99): a referred account's first served request pays the referrer and the new
    // account the configured reward (10M each at the 10M config), once, through the ENG-95 grant
    // path (DeepSeek-scoped, 30 days), up to referralRewardMax friends. Off unless
    // referralRewardRealTokens is set; never for a blocked, suspended or internal side, and never
    // when DeepSeek's family budget is exactly zero (ENG-52: off, a scoped grant can't serve it).
    if (!chargeNothing && referralRewardOn(gate.config) && !unmetered && gate.person) {
      await bestEffort("referral reward", async () => {
        const forId = identity.githubId;
        const pending = await directory(c).pendingReferralReward({ forId, max: gate.config.referralRewardMax });
        const referredOff = settled.allowance.status === "blocked" || settled.allowance.status === "suspended" || (settled.allowance.budgets.deepseek.usdPerWeek !== null && settled.allowance.budgets.deepseek.usdPerWeek <= 0);
        if (pending && !referredOff) {
          const referrerLimits = await personLimits(c, gate.config, pending.referrerId, c.now());
          const referrer = await account(c, pending.referrerId).allowance(c.now(), referrerLimits.limits);
          const referrerOff = referrer.status === "blocked" || referrer.status === "suspended" || (referrer.budgets.deepseek.usdPerWeek !== null && referrer.budgets.deepseek.usdPerWeek <= 0);
          if (!referrerOff && (await directory(c).claimReferralReward({ forId, referrerId: pending.referrerId, now: c.now(), max: gate.config.referralRewardMax }))) {
            const tokens = referralRewardCounted(gate.config);
            const createdAt = c.now();
            const expiresAt = createdAt + REFERRAL_REWARD_DAYS * DAY_MS;
            await account(c, pending.referrerId).grantTopup({ id: `ref-${forId}`, tokens, createdAt, expiresAt, model: DEEPSEEK_MODEL });
            await account(c, forId).grantTopup({ id: `ref-welcome-${forId}`, tokens, createdAt, expiresAt, model: DEEPSEEK_MODEL });
            console.log(`referral reward: github ${forId} referred by ${pending.referrerId}: ${tokens} counted tokens each, until ${new Date(expiresAt).toISOString()}`);
          }
        }
      });
    }
    // A card trial just used up: its plan starts now (Stripe's first real charge), beside the request.
    if (trialMeter?.kind === "card" && settled.trial?.active && settled.trial.usedUp) {
      const task = convertTrial(c, identity.githubId).catch(() => "failed");
      if (c.background) c.background(task);
    }
    // Most of the week's free tokens used: one email a week, on the settlement that crossed 80%.
    // On the trial, most of the trial instead (once): its weekly allowance isn't what it runs out of.
    // A paying account gets plan_80 per model instead (below), never week_80.
    if (!settled.paid && !paidPlan && !unmetered && userEmailsOn(gate.config, userEmailVia(c))) {
      if (trial) {
        if (trialMostlyUsed(settled.allowance)) await userEmail(c, gate.config, "trial_80", identity.githubId, "");
      } else if (weekMostlyUsed(settled.allowance)) {
        await userEmail(c, gate.config, "week_80", identity.githubId, String(weekStart(c.now())));
      }
    }
    // Most of a limited allowance used: an allocator decision beside the request (allocator.ts).
    if (!settled.paid && allocatorOn && settled.allowance.plan === "free" && limitedLevel(fullLimits) && usedShare({ tokensPerWeek: fullLimits.levelTokens ?? null, usedThisWeek: settled.allowance.usedThisWeek }) >= gate.config.allocatorTriggerShare) {
      const state = gate.person?.allocator ?? null;
      const step = stepOf(fullLimits, state, weekStart(c.now()));
      const task = allocatorRun(c, gate.config, identity.githubId).then((run) => allocateIfDue(run, { githubId: identity.githubId, fromTokens: step, usedThisWeek: settled.allowance.usedThisWeek, stage: stageOf(step, state) }));
      if (c.background) c.background(task);
    }
    return settled.allowance;
  };

  /**
   * What to try next when an attempt fails before anything reaches the client (429, 5xx, a
   * timeout, an empty answer): a model's other upstreams that can serve, in order (GLM 5.3 Flash:
   * Open Relay after DeepInfra; DeepSeek: Luminal after its first choices), then the model's
   * fallback (DeepSeek) on its ready route (see fallbackStep). OpenAI's models have only the
   * fallback.
   */
  const nextSteps = (model: FreeModel, backups: readonly Upstream[]): Step[] => {
    const requestedModel = modelById(model.id)!;
    const steps: Step[] = backups.map((provider) => ({ model: onUpstream(requestedModel, provider), provider, fallback: false }));
    const fallback = fallbackStep(model, serving.provider);
    if (fallback) steps.push(fallback);
    return steps;
  };

  let attemptCount = 0;
  /** A retry on the first of `steps`, with a fresh reservation, and the rest after it; undefined with none. */
  const retryOn = (steps: readonly Step[], onRetry?: () => void): Retry | undefined => {
    const [next, ...rest] = steps;
    if (!next) return undefined;
    const retry = (async (allowed?: boolean, elapsedMs?: number): Promise<Response> => {
      // ENG-1164: an attempt dropped for a retry stops its progress tracker first, so its
      // heartbeats can never overwrite the next attempt's stage and index.
      onRetry?.();
      // ENG-518: the request has already waited out the failover budget, so it fails once here
      // instead of walking upstreams the person will give up on anyway.
      if (allowed !== true && c.now() - started >= budgetMs) {
        await countLimitHit("failover_budget");
        return apiError(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, { retryable: true, reason: "failover_budget" });
      }
      const again = await reserveFor(pool, next);
      if (!again.ok) {
        if (again.code === "key_limit") return await keyLimitError(again);
        return (again.code === "plan_limit" ? await planLimitError(again) : undefined) ?? apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryable: true }, quotaHeaders(again.allowance));
      }
      const response = await attempt(next.model, next.provider, again, rest, allowed === true, elapsedMs);
      if (!next.fallback) return response;
      // Tell the client which model actually answered, so it can say so.
      const headers = new Headers(response.headers);
      if (!headers.has("x-dl-fallback")) headers.set("x-dl-fallback", next.model.id);
      return new Response(response.body, { status: response.status, headers });
    }) as Retry;
    retry.canStart = () => c.now() - started < budgetMs;
    return retry;
  };

  /** One attempt on `model`, with a fresh reservation; on a failure before any bytes, `then` in order (nextSteps). */
  const attempt = async (model: FreeModel, provider: Upstream, res: Extract<typeof reservation, { ok: true }>, then: readonly Step[] = [], allowed = false, elapsedAtDecisionMs?: number, noWarm = false): Promise<Response> => {
    // ENG-894: an allowed retry counts its budget from the moment the retry was decided (before
    // the previous attempt settled); its hop timeout is still capped at the remaining budget.
    const elapsedMs = allowed && elapsedAtDecisionMs !== undefined ? elapsedAtDecisionMs : c.now() - started;
    const remainingMs = budgetMs - elapsedMs;
    if (!allowed && remainingMs <= 0) {
      await countLimitHit("failover_budget");
      return apiError(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, { retryable: true, reason: "failover_budget" });
    }
    const hopTimeoutMs = (configuredMs: number) => Math.max(0, Math.min(configuredMs, remainingMs));
    // ENG-1038: the paid first-choice providers' streaming timeout grows with the uncached prompt.
    // ENG-1101: so do the standard providers' on the free and internal tiers.
    const secFor = (provider: Upstream) => firstByteTimeoutMsFor(provider, model, gate.config, promptEstimate, upstreamStream, { tier: speedTier, cachedShare: conversation?.cachedShare ?? null, ...(conversation?.home !== undefined ? { home: conversation.home } : {}) }) / 1000;
    const timing: AttemptTiming = { index: ++attemptCount };
    const progress = trackAttemptProgress({
      timing,
      now: c.now,
      heartbeatMs: c.progressHeartbeatMs,
      report: (report) => {
        try {
          void person.noteProgress({ reservationId: res.reservationId, ...report }).catch(() => undefined);
        } catch {
          // An AccountObject still on an older version during a deploy: never fail the request.
        }
      },
    });
    timing.onStage = progress.stage;
    timing.onContent = progress.content;
    const settleFor: Settle = (usage, status, options) => {
      progress.stop();
      return settle(model, provider, res.reservationId, usage, status, { ...options, attempt: timing }, res.stopLoss);
    };
    const retry = retryOn(then, () => progress.stop());
    const warmRetry = provider === "inferact" && !noWarm && !warmRetried
      ? async (): Promise<Response | undefined> => {
          progress.stop();
          if (warmRetried) return undefined;
          if (c.now() - started + WARM_RETRY_DELAY_MS >= budgetMs) return undefined;
          warmRetried = true;
          await new Promise((resolve) => setTimeout(resolve, WARM_RETRY_DELAY_MS));
          if (c.now() - started >= budgetMs) return undefined;
          const again = await reserveFor(pool, { model, provider });
          if (!again.ok) return undefined;
          return attempt(model, provider, again, then, false, undefined, true);
        }
      : undefined;
    if (provider === "openai") {
      return openaiChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, sessionId, started, settle: settleFor, attempt: timing, timeoutSeconds: gate.config.openaiFirstByteTimeoutSeconds, timeoutMs: hopTimeoutMs(gate.config.openaiFirstByteTimeoutSeconds * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(gate.config.openaiFirstByteTimeoutSeconds * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "openrelay") {
      // On Open Relay, DeepSeek takes a prompt cache key — the client's own if it sent one, else this
      // conversation's session key. Every other model gets none: we never add one, and the client's own
      // field is not forwarded (not in OPENRELAY_FIELDS); keyed on the model's line, not its wire id.
      // With no session id, a key must still be prune-safe: the same per-week day bucket the plan
      // notices use, never an invented constant and never a raw Date (plan_meters keeps one week).
      const cacheKey = takesPromptCacheKey(model) ? cacheKeyOf(body, sessionKey ?? `day:${dayStart(c.now())}`) : undefined;
      const relaySec = secFor("openrelay");
      return openRelayChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: relaySec, timeoutMs: hopTimeoutMs(relaySec * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(relaySec * 1000) } : {}), ...(cacheKey ? { cacheKey } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "deepinfra") {
      const sec = secFor("deepinfra");
      return deepinfraChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "relace") {
      const sec = secFor("relace");
      return relaceChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "inferact") {
      const sec = secFor("inferact");
      return inferactChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retry ? { retry } : {}), ...(warmRetry ? { warmRetry } : {}), ...(noWarm ? { skipTimeoutCooldown: true } : {}) });
    }
    if (provider === "autoloops") {
      return autoloopsChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: gate.config.autoloopsFirstByteTimeoutSeconds, timeoutMs: hopTimeoutMs(gate.config.autoloopsFirstByteTimeoutSeconds * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(gate.config.autoloopsFirstByteTimeoutSeconds * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "fireworks") {
      return fireworksChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: gate.config.fireworksFirstByteTimeoutSeconds, timeoutMs: hopTimeoutMs(gate.config.fireworksFirstByteTimeoutSeconds * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(gate.config.fireworksFirstByteTimeoutSeconds * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "luminal") {
      // ENG-511: the last upstream takes the biggest prompts, so its wait grows with the prompt.
      const luminalSec = luminalFirstByteTimeoutForPrompt(gate.config.luminalFirstByteTimeoutSeconds, promptEstimate);
      return luminalChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, started, settle: settleFor, attempt: timing, timeoutSeconds: luminalSec, timeoutMs: hopTimeoutMs(luminalSec * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(luminalSec * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    if (provider === "openrouter" && registryOpenRouterModel(model, gate.config)) {
      const sec = secFor("openrouter");
      return registryOpenRouterChat(c, { model, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, started, settle: settleFor, attempt: timing, timeoutSeconds: sec, timeoutMs: hopTimeoutMs(sec * 1000), reservedAllowance: res.allowance, ...(alwaysStream ? { firstContentWaitMs: hopTimeoutMs(sec * 1000) } : {}), ...(retry ? { retry } : {}) });
    }
    return openRouterChat(c, { model, config: gate.config, body, stream: upstreamStream, clientStream: stream, maxTokens: res.maxTokens, user, sessionId, started, settle: settleFor, attempt: timing, reservedAllowance: res.allowance, failingHosts, ...(alwaysStream ? { firstContentWaitMs: firstByteTimeoutMsFor("openrouter", model, gate.config, promptEstimate, upstreamStream) || undefined } : {}), ...(retry ? { retry } : {}) });
  };

  // What this session is about, beside the request and never awaited by it (use-description.ts).
  // The input is taken now, before anything else touches the body.
  if (!isAdmin && gate.config.useDescriptions) {
    const task = describeUse(c, gate, { githubId: identity.githubId, sessionId: labelSession, client, input: useInput(body), user });
    if (c.background) c.background(task);
  }
  // A history left broken by an interrupted tool call (a call without a result, a second or a
  // stray result) is made valid before any upstream sees it (tool-history.ts): strict upstreams
  // refuse it, and the client would resend it with every later message. After every check, so
  // the pre-checks and moderation still read everything the client sent.
  let historyRepair: { added: number; dropped: number } | undefined;
  if (Array.isArray(body.messages)) {
    const repaired = repairToolHistory(body.messages);
    if (repaired.messages !== body.messages) {
      body = { ...body, messages: repaired.messages };
      historyRepair = { added: repaired.added, dropped: repaired.dropped };
    }
  }
  // OpenAI's models and registry models retry on what nextSteps gives; Luminal only on its backups
  // (DeepSeek: Open Relay, for people outside its first-choice split); OpenRouter doesn't.
  // ENG-1038 max 2 providers (primary + 1 backup) per paid request.
  const backups = serving.backups ?? [];
  const retryBackups = speedTier === "paid" ? backups.slice(0, 1) : backups;
  const retries =
    serving.provider === "openai" || isRegistryProvider(serving.provider)
      ? nextSteps(serving.model, retryBackups)
      : serving.provider === "luminal"
        ? retryBackups.map((provider) => ({ model: onUpstream(modelById(serving!.model.id)!, provider), provider, fallback: false }))
        : [];
  const answered = await unknownRefusalAfterRepair(
    await attempt(serving.model, serving.provider, reservation, retries),
    { model: serving.model.id, provider: serving.provider, messages: Array.isArray(body.messages) ? body.messages.length : 0, repair: historyRepair },
  );
  // A paid plan's notices: its fallback's, and the 80% warning once a week (also by email). A
  // standard plan warns on its one weekly budget ONLY (ENG-281): its per-model caps are safety
  // nets inside the budget (Plus Hy4 450M and GLM 90M each spend it exactly at their cap,
  // ENG-334), so a per-model warning would report a cap as if it were the budget. The Fast line,
  // DeepSeek only, keeps its own meter's warning.
  const notices = [...(planServe?.notices ?? [])];
  // The plan serves DeepSeek in place of the model asked (a limit, the Free plan, a trial): say
  // so once per session and model, not before every answer. An agent's tool call is one request,
  // so the same line repeated before each of them is what a user complained about (ENG-504).
  // Clients that send no session id get it once a UTC day per model.
  if (planServe?.serveNotice !== undefined && answered.status === 200) {
    const session = sessionKey ?? `day:${dayStart(c.now())}`;
    if (await person.claimPlanNotice(`serve:${asked.id}:${session}`, c.now())) notices.push(planServe.serveNotice);
  }
  const budgetOn = gate.config.planBudgetOn !== false;
  // ENG-751: the warnings belong to the plan that served the request (the kept plan included):
  // the Standard plan's shared budget on a Standard request, the Fast plan's own meter on an
  // Ultra Fast one.
  const servedPlan = requestPlan ?? paidPlan;
  const servedState = routeState ?? planState;
  const standardBudget = budgetOn && servedPlan !== undefined && !isFastPlan(servedPlan);
  let budgetWarn: ReturnType<typeof budgetWarning> = undefined;
  if (budgetOn && servedPlan !== undefined && !isFastPlan(servedPlan) && planServe && servedState && !planServe.bonus) {
    const warnDrawn = servedState.budgetDrawnUnits !== undefined ? Math.max(0, servedState.budgetDrawnUnits - (servedState.deepseekTestBudgetUnits ?? 0)) : undefined;
    budgetWarn = budgetWarning(servedPlan, servedState.counted, gate.config, warnDrawn, 0.8, servedState.extra, servedState, c.now());
  }
  const dueWarn = planServe && !standardBudget ? dueWarning(planServe) : undefined;
  const warning = budgetWarn ? budgetWarn.text : dueWarn;
  const warnKey = budgetWarn !== undefined ? "warn:budget" : dueWarn !== undefined && planServe?.view ? `warn:${planServe.view.model}` : undefined;
  if (warning && warnKey !== undefined && answered.status === 200 && (await person.claimPlanNotice(warnKey, c.now()))) {
    notices.push(warning);
    // The Fast line keeps its own meter's share (DeepSeek only); plan_80 still needs the plan for its allowances.
    // ENG-753: the summed capacity's allowances, not one plan's (identical for a single plan).
    const values = budgetWarn ? budgetWarn.values : planServe?.view && servedPlan ? { ...warningEmailValues(planServe.view), plan: servedPlan, allowances: capacityAllowanceText(servedState ?? { tier: servedPlan }, gate.config, servedState?.extra, c.now()) } : undefined;
    if (values) {
      const period = budgetWarn !== undefined ? `${weekStart(c.now())}:budget` : `${weekStart(c.now())}:${planServe!.view!.model}`;
      const task = userEmail(c, gate.config, "plan_80", identity.githubId, period, { planWarning: values });
      if (c.background) c.background(task);
      else await task;
    }
  }
  // A trial's 80% notice, once per trial (and, for a card trial, the trial_card_80 email).
  if (trialMeter && answered.status === 200 && trialMeter.counted >= trialMeter.limit * TRIAL_WARN_SHARE && trialMeter.counted < trialMeter.limit && (await person.claimTrialWarning())) {
    const planName = trialMeter.kind === "card" && isPaidPlan(trialMeter.plan) ? planTitle(trialMeter.plan) : undefined;
    notices.push(trialWarningNotice({ kind: trialMeter.kind, counted: trialMeter.counted, limit: trialMeter.limit, realLimit: trialMeter.realLimit, ...(planName ? { planName } : {}) }));
    if (trialMeter.kind === "card") {
      const task = sendTrial80(c, identity.githubId, trialMeter).catch(() => undefined);
      if (c.background) c.background(task);
      else await task;
    }
  }
  // The Free plan's 80% notice in the tool and its email, once per week. ENG-490: the numbers are
  // the user's own real tokens and cache share from one meter row, against the real-token cap their
  // week reaches, so the message agrees with itself and with the /usage bar. ENG-666: an account
  // caching badly this week (under 90%) gets one short tip instead of the plan line, as free_tip in
  // place of free_80, while it can still change how it works; at or above 90% cached free_80 is
  // exactly as it was. One branch, one email, one per-week claim. ENG-676: free_tip and
  // c1_low_cache are the same copy, so a mid-week warning pending or sent in the last 4 weeks
  // skips the notice quietly and leaves the week's claim unclaimed.
  if (freeMeter && answered.status === 200) {
    // One snapshot for every number in the message: the row's counted and real tokens, so the
    // ratio is the user's own and the 80% reading agrees with the /usage bar. Decided on the
    // POST-settlement count (ENG-702): a request that itself reaches the cap sends no 80% warning,
    // so a warning can't land right before the cap mail; the first crossing of 80% still warns.
    const row = (await person.meters(c.now())).models.find((entry) => entry.model === DEEPSEEK_MODEL);
    const own = freePlanOwnUsage(row);
    const counted = row?.counted ?? freeMeter.counted;
    if (counted >= freeMeter.limit * FREE_PLAN_WARN_SHARE && counted < freeMeter.limit) {
      const tip = own.cachedShare !== null && freeTipDue(own.cachedShare) ? own.cachedShare : null;
      if (tip !== null && (await directory(c).lowCacheEmailSince(identity.githubId, c.now() - C1_COOLDOWN_DAYS * DAY_MS))) {
        // They already got the low-cache mail: send nothing and claim nothing.
      } else if (await person.claimFreeNotice("free_80", c.now())) {
        notices.push(freePlanWarning({ counted, limit: freeMeter.limit, realUsed: own.realUsed, cachedShare: own.cachedShare, config: gate.config }));
        if (tip !== null) notices.push(freeCacheTipText(tip));
        const task = tip !== null
          ? userEmail(c, gate.config, "free_tip", identity.githubId, String(weekStart(c.now())), { trial: freeTipEmailValues({ counted, limit: freeMeter.limit, cachedShare: tip, cachedTokenWeight: gate.config.cachedTokenWeight }), cooldownDays: 1 }).catch(() => "failed")
          : userEmail(c, gate.config, "free_80", identity.githubId, String(weekStart(c.now())), { trial: freePlanEmailValues({ counted, realUsed: own.realUsed, cachedShare: own.cachedShare, config: gate.config }), cooldownDays: 1 }).catch(() => "failed");
        if (c.background) c.background(task);
        else await task;
      }
    }
  }
  // ENG-1136: dl never writes into the model's answer. The invite line (ENG-687) is no longer
  // put in a 200 answer or its headers; it remains on the Free cap-hit refusal only.
  // ENG-719: one-time in-tool line when the account holds an unused admin grant (never a pack,
  // claim, referral or auto-cap grant). Claimed once per grant id ever, so it shows once.
  if (answered.status === 200 && reservation.ok && reservation.grantNoticeDue) {
    const grants = (await person.tokenGrants(c.now())).filter((grant) => grant.id.startsWith("grant:") && !grant.id.startsWith("grant:auto-cap-") && grant.left > 0);
    for (const grant of grants) {
      if (await person.claimGrantNotice(grant.id, c.now())) {
        const realLabel = realTokenLabel(Math.round(grant.left / countedFactor(gate.config.cachedTokenWeight)));
        const modelName = grant.model === null || grant.model === DEEPSEEK_MODEL ? "DeepSeek" : grant.model;
        const until = new Date(grant.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
        notices.push(`You have ${realLabel} ${modelName} tokens from dl.new until ${until}. See dl.new/usage`);
        break;
      }
    }
    await person.settleGrantNotice(c.now());
  }
  // A personal notice (personal-notice.ts), at most once a UTC day: out of band, in x-dl-notice.
  // Its text only: the claim URL is a bearer link, so it never enters the answer or the header.
  let personalNotice: string | undefined;
  if (reservation.ok && reservation.noticeDue && answered.status === 200) {
    const shown = await bestEffort("personal notice: not shown", () => person.claimPersonalNotice(c.now()));
    if (shown) {
      const suffix = ` ${claimUrlFor(webOrigin(c), shown.token)}`;
      personalNotice = (shown.line.endsWith(suffix) ? shown.line.slice(0, -suffix.length) : shown.line).replace(/[^\x20-\x7e]/g, "");
      const task = bestEffort("personal notice: seen not kept", () => directory(c).personalNoticeSeen(shown.token, c.now()));
      if (c.background) c.background(task);
      else await task;
    }
  }
  const response = notices.length > 0 ? await withNotices(answered, notices, serving.model.id) : answered;
  // Compared with what the client asked for (`asked`), not `requested`, which a plan's fallback
  // (Kimi used up → DeepSeek), a trial or the Free plan has already moved to the model that serves.
  const fellBackTo = serving.fallback ? serving.model.id : effective.id !== asked.id ? effective.id : undefined;
  // Another model than the one asked for answered (its provider couldn't serve it, or the plan
  // moved the request): say which, and why when it was a provider's limit (a header value:
  // printable ASCII only; a plan's reason is in x-dl-notice already).
  const outHeaders = new Headers(response.headers);
  if (fellBackTo) {
    outHeaders.set("x-dl-fallback", fellBackTo);
    if (fallbackNotice) outHeaders.set("x-dl-notice", fallbackNotice.replace(/[^\x20-\x7e]/g, ""));
  }
  // After the fallback's own x-dl-notice, so a plan's reason and the personal notice both stay.
  if (personalNotice !== undefined) {
    const existing = outHeaders.get("x-dl-notice");
    outHeaders.set("x-dl-notice", `${existing ? `${existing} ` : ""}${personalNotice}`);
  }
  if (!fellBackTo && personalNotice === undefined) return response;
  return new Response(response.body, { status: response.status, headers: outHeaders });

}

/**
 * Every upstream (after repair and fallback) refused the request for a reason dl doesn't know.
 * Logged as one structured line (counts and identifiers only, never content) so it is seen, and,
 * when tool-history.ts repaired the history, answered with a message that keeps the conversation:
 * the person sends the message again, never discards it. Any other response passes through.
 */
async function unknownRefusalAfterRepair(
  response: Response,
  context: { model: string; provider: string; messages: number; repair: { added: number; dropped: number } | undefined },
): Promise<Response> {
  if (response.status !== 400 && response.status !== 502) return response;
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) return response;
  const parsed = parseJson(await response.clone().text()) as { error?: Record<string, unknown> } | undefined;
  const error = parsed?.error;
  if (!error || error.code !== "upstream_error" || error.message !== GENERIC_REFUSAL) return response;
  console.error(
    JSON.stringify({
      event: "free.upstream_unknown_refusal",
      status: response.status,
      upstreamStatus: typeof error.upstreamStatus === "number" ? error.upstreamStatus : null,
      upstreamReason: typeof error.upstreamReason === "string" ? error.upstreamReason : null,
      model: context.model,
      provider: context.provider,
      messages: context.messages,
      historyRepaired: context.repair !== undefined,
      resultsAdded: context.repair?.added ?? 0,
      resultsDropped: context.repair?.dropped ?? 0,
    }),
  );
  if (!context.repair) return response;
  const headers = new Headers(response.headers);
  return new Response(JSON.stringify({ ...parsed, error: { ...error, message: REJECTED_AFTER_REPAIR } }), { status: response.status, headers });
}

/** The per-person `safety_identifier` / `user` sent upstream: a hash, never the GitHub id itself. */
async function safetyIdentifier(githubId: number): Promise<string> {
  return `dl-${(await sha256Hex(`free:${githubId}`)).slice(0, 32)}`;
}

/** Where the owner blocks or unblocks someone by hand: the admin Tools tab's form. */
const blockUrl = (c: Ctx) => `${ADMIN_URL}?view=tools#block`;

/** What the Directory needs to claim a moderation review for a high label; undefined with moderation off. */
function moderationLimits(config: FreeConfig): ModerationLimits | undefined {
  if (config.moderation === "off") return undefined;
  return { cooldownMs: config.moderationCooldownMinutes * 60_000, dailyCap: config.moderationDailyCap, model: DEEPSEEK_MODEL };
}

/**
 * GPT-6 trust for a non-admin (gpt6-trust.ts; the caller leaves admins out), or undefined while
 * the trust gate is off (`gpt6TrustedWeeklyUsdCap` 0).
 */
async function gpt6TrustFor(c: Ctx, config: FreeConfig, githubId: number): Promise<Trust | undefined> {
  if (!(config.gpt6TrustedWeeklyUsdCap > 0)) return undefined;
  return directory(c).gpt6Trust({ githubId, now: c.now() });
}

/** A trusted person's limits: the trusted weekly GPT-6 budget for the free plan (a personal cap an admin set still wins; Pro keeps its own). */
function withTrustedGpt6Cap<T extends Limits>(limits: T, config: FreeConfig): T {
  return { ...limits, weeklyUsd: config.gpt6TrustedWeeklyUsdCap };
}

/**
 * The pre-send checks of a non-admin's GPT-6 request (presend-guard.ts): true when the request
 * must not be sent (flagged, a checker failed or was late). The outcome is counted; a flag is
 * stored as a high-risk label (holding the session and day off GPT-6), and its moderation review
 * or alert runs beside the response. Logs a reason code, never content.
 */
async function presendGuard(c: Ctx, gate: Runtime, input: { githubId: number; sessionId: string | null; client: UseClient; body: Record<string, unknown> }): Promise<boolean> {
  const { config } = gate;
  let result: Awaited<ReturnType<typeof runGuard>>;
  try {
    result = await runGuard(c.fetch, {
      body: input.body,
      openaiApiKey: config.openaiApiKey,
      openRouterApiKey: config.openRouterApiKey,
      policy: config.detection.guardPolicy,
      timeoutMs: config.gpt6GuardTimeoutMs,
      user: await safetyIdentifier(input.githubId),
    });
  } catch (error) {
    console.error(`gpt6 presend guard failed: ${error instanceof Error ? error.name : "error"}`);
    result = { verdict: "error", openai: { verdict: "error", reason: "crash" }, safeguard: { verdict: "error", reason: "crash" }, flaggedBy: [], reason: "crash", spend: { tokens: 0, cashUsd: 0 }, text: "" };
  }
  if (result.verdict !== "pass") console.log(`gpt6 presend guard: ${result.verdict} (${result.reason})`);
  const moderation = moderationLimits(config);
  const stored = directory(c)
    .recordGpt6Guard({
      githubId: input.githubId,
      sessionId: input.sessionId,
      client: input.client,
      outcomes: outcomesOf(result),
      ...(result.flaggedBy[0] ? { flaggedBy: result.flaggedBy[0] } : {}),
      spend: result.spend,
      now: c.now(),
      blockUrl: blockUrl(c),
      ...(moderation ? { moderation } : {}),
    })
    .catch((error: unknown) => {
      console.error(`gpt6 presend record failed: ${error instanceof Error ? error.name : "error"}`);
      return undefined;
    });
  if (result.verdict !== "flag") {
    // A pass or a failure: only counters and cost, beside the request.
    if (c.background) c.background(stored);
    else await stored;
    return result.verdict !== "pass";
  }
  // A flag: the hold and the label are stored before the answer; the review or alert runs beside it.
  const outcome = await stored;
  if (outcome) {
    const followUp = (async () => {
      try {
        await alert(c, outcome.alerts);
        // The reviewer sees what the checkers saw, cut to its own size (in flight only).
        if (outcome.review) await moderate(c, gate, { githubId: input.githubId, ...outcome.review, text: result.text.slice(0, MODERATION_INPUT_CHARS) });
      } catch (error) {
        console.error(`gpt6 presend review failed: ${error instanceof Error ? error.name : "error"}`);
      }
    })();
    if (c.background) c.background(followUp);
    else await followUp;
  }
  return true;
}

/**
 * Records a pre-check match as a use description and sends its alert, if any, or runs the
 * moderation review a high match claimed. Never throws.
 */
async function recordKeywordMatch(c: Ctx, gate: Runtime, input: { githubId: number; sessionId: string | null; client: UseClient; signal: string; reviewText: string }): Promise<void> {
  try {
    const moderation = moderationLimits(gate.config);
    const outcome = await directory(c).recordKeywordMatch({
      githubId: input.githubId,
      sessionId: input.sessionId,
      client: input.client,
      signal: input.signal,
      label: keywordLabel(input.signal, gate.config.detection),
      now: c.now(),
      blockUrl: blockUrl(c),
      ...(moderation ? { moderation } : {}),
    });
    await alert(c, outcome.alerts);
    if (outcome.review) await moderate(c, gate, { githubId: input.githubId, ...outcome.review, text: input.reviewText });
  } catch (error) {
    console.error("keyword match record failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * ENG-806: the providers an internal DeepSeek call (use description, moderation review) may use,
 * in the model's own upstream order (firstChoice, then its own provider), skipping any that is
 * paused, has no key, is out of credit, or is a gated pilot (providerAllows with no caller).
 * OpenRouter is the last resort when none is ready. Before this, the reviewer was pinned to
 * Luminal and failed every review with http_503 while Luminal was down.
 */
function internalDeepseekProviders(model: FreeModel, config: FreeConfig, gate: ProviderGate): Upstream[] {
  const spend = gate.providerSpend ?? { usedUsd: {}, weekUsd: {} };
  const providers: Upstream[] = [];
  for (const upstream of upstreamsOf(model)) {
    const provider = upstream.provider;
    if (provider === "luminal") {
      if (providerReady("luminal", config, gate)) providers.push("luminal");
    } else if (isRegistryProvider(provider) && INTERNAL_REGISTRY_URLS[provider] !== undefined) {
      if (providerAllows(config, provider, undefined) && upstreamBlock(config, model, provider, spend) === undefined) providers.push(provider);
    }
  }
  if (providers.length === 0 && config.openRouterApiKey) providers.push("openrouter");
  return providers;
}

/**
 * The registry providers an internal DeepSeek call can reach directly, and their chat completions URL.
 * ENG-819/ENG-824: Relace and Inferact are left out on purpose: internal use-description/moderation traffic stays on
 * providers already listed on /trust until trust/privacy copy adds them.
 */
const INTERNAL_REGISTRY_URLS: Partial<Record<RegistryProviderId, string>> = { openrelay: OPENRELAY_URL, deepinfra: DEEPINFRA_URL, autoloops: AUTOLOOPS_URL };

/**
 * Describes the session this request belongs to, when it is due (see use-description.ts and the
 * Directory's claimUseDescription): one DeepSeek V4.1 Flash call on the company key (the model's
 * ready providers in order, ENG-806), then the label and its cost recorded, and
 * for a "high" risk a moderation review (or, with moderation off, the owner's alert). Never throws and is never awaited by the request: any
 * failure just means no description.
 */
async function describeUse(c: Ctx, gate: Runtime, input: { githubId: number; sessionId: string | null; client: UseClient; input: UseInput | undefined; user: string }): Promise<void> {
  try {
    const { config } = gate;
    const providers = internalDeepseekProviders(modelById(DEEPSEEK_MODEL)!, config, gate);
    if (providers.length === 0) return;
    const claim = await directory(c).claimUseDescription({
      githubId: input.githubId,
      sessionId: input.sessionId,
      hasInput: input.input !== undefined,
      now: c.now(),
      perPersonCap: USE_DESCRIPTIONS_PER_PERSON_PER_DAY,
      globalCap: config.useDescriptionDailyCap,
    });
    if (!claim || !input.input) return;
    const messages = useMessages(input.input, config.detection);
    let result: Awaited<ReturnType<typeof internalDeepseek>> | undefined;
    for (const provider of providers) {
      try {
        result = await internalDeepseek(c, config, provider, { messages, maxTokens: USE_MAX_TOKENS, reasoningRoom: USE_REASONING_ROOM, timeoutSeconds: USE_TIMEOUT_SECONDS, user: input.user });
      } catch (error) {
        console.error("use description call failed", error instanceof Error ? error.name : "error");
        continue;
      }
      if (!("failure" in result) || !providerFailure(result.failure)) break;
    }
    if (!result || "failure" in result) {
      console.error(`use description call failed: ${result && "failure" in result ? result.failure : "no_provider"}`);
      return;
    }
    const label = parseUseLabel(result.text, input.input);
    const moderation = moderationLimits(config);
    const outcome = await directory(c).recordUseDescription({
      githubId: input.githubId,
      sessionId: input.sessionId,
      client: input.client,
      label,
      model: DEEPSEEK_MODEL,
      ...result.cost,
      now: c.now(),
      blockUrl: blockUrl(c),
      ...(moderation ? { moderation } : {}),
    });
    await alert(c, outcome.alerts);
    // A high label: the reviewer sees what the labeller saw (never stored).
    if (outcome.review) await moderate(c, gate, { githubId: input.githubId, ...outcome.review, text: labellerText(input.input) });
  } catch (error) {
    console.error("use description failed", error instanceof Error ? error.name : "error");
  }
}

/** The text the use-description labeller was shown, for the moderation reviewer. */
function labellerText(input: UseInput): string {
  const previous = input.previous ? `(end of the previous message) ${input.previous}\n\n` : "";
  return `${previous}${input.text}\n\nTools called: ${input.tools.length > 0 ? input.tools.join(", ") : "none"}`;
}

/**
 * One internal, non-streamed DeepSeek V4.1 Flash call on the company key (use descriptions and
 * moderation reviews) to `provider`: the model's wire id on that provider (models.ts onUpstream),
 * reasoning asked low with room for it (ENG-806). Its cost is for the internal spend bucket,
 * never a person's allowance. A timeout or an error status is a `failure` code ("timeout",
 * "http_<status>"); a thrown fetch is the caller's to catch.
 */
async function internalDeepseek(
  c: Ctx,
  config: FreeConfig,
  provider: Upstream,
  input: { messages: Array<{ role: string; content: string }>; maxTokens: number; reasoningRoom: number; timeoutSeconds: number; user: string },
): Promise<{ text: string | undefined; cost: { upstream: Upstream; tokens: number; cashUsd: number; creditUsd: number } } | { failure: ModerationFailure }> {
  const model = modelById(DEEPSEEK_MODEL)!;
  const served = onUpstream(model, provider);
  let url: string;
  let headers: Record<string, string>;
  let payload: Record<string, unknown>;
  if (provider === "openrouter") {
    url = OPENROUTER_URL;
    headers = { authorization: `Bearer ${config.openRouterApiKey}`, "content-type": "application/json", "http-referer": "https://directionallylocal.com", "x-title": "Directionally Local" };
    payload = { model: model.id, messages: input.messages, max_tokens: input.maxTokens, temperature: 0, stream: false, reasoning: { enabled: false }, usage: { include: true }, provider: { ...providerPreferences(config), data_collection: "deny" }, user: input.user };
  } else if (provider === "luminal") {
    url = LUMINAL_URL;
    headers = { authorization: `Bearer ${config.luminalApiKey}`, "content-type": "application/json" };
    payload = { model: served.upstreamModel, messages: input.messages, max_completion_tokens: input.maxTokens + input.reasoningRoom, temperature: 0, stream: false, reasoning_effort: "low", user: input.user };
  } else {
    // A registry provider (Open Relay, DeepInfra, Autoloops): OpenAI-compatible chat completions.
    url = INTERNAL_REGISTRY_URLS[provider as RegistryProviderId] ?? OPENROUTER_URL;
    headers = { authorization: `Bearer ${providerKey(config, provider)}`, "content-type": "application/json" };
    payload = {
      model: served.upstreamModel,
      messages: input.messages,
      max_tokens: input.maxTokens + input.reasoningRoom,
      temperature: 0,
      stream: false,
      ...(provider === "openrelay" ? { reasoning_effort: "low" } : {}),
      user: input.user,
    };
  }
  const response = await fetchWithTimeout(c.fetch, url, { method: "POST", headers, body: JSON.stringify(payload) }, input.timeoutSeconds * 1000);
  if (response === "timeout") return { failure: "timeout" };
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { failure: `http_${response.status}` };
  }
  const parsed = parseJson(await response.text());
  const usage = parseUsage((parsed as { usage?: unknown } | undefined)?.usage);
  return {
    text: completionText(parsed),
    cost: {
      upstream: provider,
      tokens: usage ? usage.promptTokens + usage.completionTokens : 0,
      cashUsd: provider === "openrouter" && usage ? costOf(usage, 0) : 0,
      creditUsd: provider !== "openrouter" && usage ? costAtPrices(usage, creditPrices(served)) : 0,
    },
  };
}

/** A provider error (a 503, a timeout, a dropped connection) is often momentary; an unreadable or empty answer is not. */
function providerFailure(failure: ModerationFailure | null): boolean {
  return failure === "timeout" || failure === "network" || failure === "http_429" || (failure !== null && /^http_5\d\d$/.test(failure));
}

/**
 * ENG-1022: one Slack post to #dl-feedback (SLACK_FEEDBACK_WEBHOOK_URL) for a paid_review
 * decision: a paying account flagged by moderation but NOT blocked, with the score, category,
 * reviewer's cleaned reason, repeat count and a real @Nicole mention so she contacts the
 * customer about dl.new's terms. Fail-soft: logs and returns when the webhook secret is
 * missing or the post fails. Never goes through the user-feedback daily cap.
 */
async function paidReviewSlackAlert(c: Ctx, input: { githubId: number; login: string; confidence: number; category: string; reason: string; now: number }): Promise<void> {
  try {
    const webhookUrl = c.env.SLACK_FEEDBACK_WEBHOOK_URL;
    if (!webhookUrl) {
      console.log("paid_review slack alert skipped: SLACK_FEEDBACK_WEBHOOK_URL is not set");
      return;
    }
    const flagged = await directory(c).paidReviewCount({ githubId: input.githubId, since: input.now - PAID_REVIEW_WINDOW_DAYS * DAY_MS });
    const text = paidReviewSlackText({
      login: input.login,
      accountId: accountIdOf(input.githubId),
      confidence: input.confidence,
      category: input.category,
      reason: cleanReason(input.reason, MODERATION_REASON_CHARS),
      flagged,
    });
    await postSlackText(webhookUrl, text, c.fetch, 5000, "paid review alert");
  } catch (error) {
    console.error("paid review slack alert failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * Runs a claimed moderation review (moderation.ts): the case from the Directory, one DeepSeek
 * call with the flagged text (in flight only), then the action (a confident block in "enforce"
 * mode blocks the person and revokes their tokens, the admin block's own code path), the decision
 * stored and the owner emailed. Any failure on the way is a "watch" with confidence 0, never a
 * block. Never throws; runs beside the request, never awaited by it.
 */
async function moderate(c: Ctx, gate: Runtime, input: { githubId: number; decisionId: number; label: TriggerLabel; text: string }): Promise<void> {
  try {
    const { config } = gate;
    const now = c.now();
    const facts = await directory(c).moderationCase({ githubId: input.githubId, decisionId: input.decisionId, label: input.label, now });
    if (!facts) return;
    let answer = REVIEW_FAILED;
    // Why the review failed, when it did: stored on the decision and logged (a code, never content).
    let failure: ModerationFailure | null = "no_provider";
    let cost: { upstream: Upstream; tokens: number; cashUsd: number; creditUsd: number } = { upstream: "luminal", tokens: 0, cashUsd: 0, creditUsd: 0 };
    // ENG-806: the model's ready providers in order, not Luminal pinned first while it 503s.
    const providers = internalDeepseekProviders(modelById(DEEPSEEK_MODEL)!, config, gate);
    let provider: Upstream | undefined = providers[0];
    const runReview = async (attemptProvider: Upstream | undefined): Promise<{ answer: ModerationAnswer; failure: ModerationFailure | null }> => {
      let answer = REVIEW_FAILED;
      let failure: ModerationFailure | null = "no_provider";
      if (attemptProvider) {
        try {
          // An empty answer usually means the reasoning used up the output tokens: one retry with more room.
          for (const reasoningRoom of [MODERATION_REASONING_ROOM, MODERATION_RETRY_ROOM]) {
            const result = await internalDeepseek(c, config, attemptProvider, {
              messages: moderationMessages(input.text, facts, config.detection),
              maxTokens: MODERATION_MAX_TOKENS,
              reasoningRoom,
              timeoutSeconds: MODERATION_TIMEOUT_SECONDS,
              user: await safetyIdentifier(input.githubId),
            });
            if ("failure" in result) {
              failure = result.failure;
              break;
            }
            cost = { ...result.cost, tokens: cost.tokens + result.cost.tokens, cashUsd: cost.cashUsd + result.cost.cashUsd, creditUsd: cost.creditUsd + result.cost.creditUsd };
            answer = parseModeration(result.text);
            failure = answer !== REVIEW_FAILED ? null : result.text?.trim() ? "unparsable" : "empty_answer";
            if (failure !== "empty_answer") break;
          }
        } catch (error) {
          failure = "network";
          console.error("moderation review call failed", error instanceof Error ? error.name : "error");
        }
      }
      return { answer, failure };
    };
    let outcome = await runReview(provider);
    // A provider error (a 503, a timeout, a dropped connection) is often momentary: one more try
    // before the 0.00 watch, on the next ready provider when there is one (ENG-806).
    if (providerFailure(outcome.failure)) {
      provider = providers[1] ?? providers[0];
      outcome = await runReview(provider);
    }
    answer = outcome.answer;
    failure = outcome.failure;
    if (failure) console.error(`moderation review failed: ${failure} (${provider ?? "no provider"})`);
    // ENG-806: a review that still failed leaves a flagged account on "watch" unreviewed: a
    // distinct alert to #product-eng, not just the per-person watch email.
    if (failure) await reviewerDownAlert(c, failure, providers);
    let action: ModerationAction = moderationAction({
      answer,
      mode: config.moderation,
      threshold: config.moderationBlockConfidence,
      isAdmin: c.config.adminGithubIds.has(input.githubId),
      allowlisted: allowlisted(config.moderationAllowlist, input.githubId, facts.login),
      alreadyBlocked: facts.status === "blocked",
      paid: (await account(c, input.githubId).paidPlan(now)) !== null,
    });
    if (action === "blocked") {
      // The admin block's own path; the config log shows "moderation" as who did it.
      const status = await setBlocked(c, input.githubId, true, { githubId: 0, login: "moderation", now });
      if (status === "blocked") await revokeTokens(c, input.githubId, now);
      else action = "none";
    }
    const alerts = await directory(c).finishModeration({
      decisionId: input.decisionId,
      githubId: input.githubId,
      answer,
      failure,
      action,
      mode: config.moderation,
      label: input.label,
      model: DEEPSEEK_MODEL,
      ...cost,
      now: c.now(),
      blockUrl: blockUrl(c),
    });
    await alert(c, alerts);
    // ENG-1022: a paying account flagged for a block is NOT blocked: also tell #dl-feedback and Nicole.
    if (action === "paid_review") {
      await paidReviewSlackAlert(c, { githubId: input.githubId, login: facts.login, confidence: answer.confidence, category: input.label.category, reason: answer.reason, now: c.now() });
    }
    console.log(`moderation review: ${answer.verdict} ${answer.confidence} ${action}${failure ? ` (failed: ${failure})` : ""}`);
  } catch (error) {
    console.error("moderation review failed", error instanceof Error ? error.name : "error");
  }
}

/** How often a failed moderation reviewer posts its own alert to #product-eng while it stays down. */
export const REVIEWER_DOWN_ALERT_WINDOW_MS = 60 * 60_000;

/**
 * ENG-806: the moderation reviewer still failed after its retry. A failed review is taken as
 * "watch" and never blocks, so flagged accounts go unreviewed: email the owner and post a
 * distinct "reviewer down" line to #product-eng (at most once an hour), besides the per-person
 * watch email. Never throws.
 */
async function reviewerDownAlert(c: Ctx, failure: ModerationFailure, providers: readonly Upstream[]): Promise<void> {
  try {
    if (!(await directory(c).claimGuardAlert("moderation-reviewer-down", c.now(), REVIEWER_DOWN_ALERT_WINDOW_MS))) return;
    const text = `dl free tier: moderation reviewer down (${failure}) — flagged accounts get "watch" and are not blocked until it works. Providers tried: ${providers.length > 0 ? providers.join(", ") : "none ready"}. Check provider status and GET /v1/admin/moderation?days=1.`;
    const down: Alert = { subject: `dl free tier: moderation reviewer down (${failure})`, text };
    await alert(c, [down]);
    const slack = c.env.PRODUCT_ENG_WEBHOOK_URL ?? c.env.SLACK_ALERT_WEBHOOK_URL;
    if (slack) await postSlackText(slack, `${PRODUCT_ENG_OWNER_MENTION} ${text}`, c.fetch, 5000, "reviewer down");
  } catch (error) {
    console.error("reviewer down alert failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * One request to OpenRouter (the old upstream; production doesn't use it). Routing is on our
 * terms (see routing.ts): the cheapest full-precision host that doesn't collect prompts,
 * unless the owner pinned an order, and not a host that failed a request recently.
 */
async function openRouterChat(
  c: Ctx,
  input: {
    model: FreeModel;
    config: FreeConfig;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    sessionId: string | undefined;
    started: number;
    settle: Settle;
    reservedAllowance: Allowance;
    failingHosts: readonly string[];
    /** Retries on the model's fallback; undefined when it has none. */
    retry?: Retry;
    attempt?: AttemptTiming;
  },
): Promise<Response> {
  const { body, stream, started, settle, model } = input;
  const clientStream = input.clientStream ?? stream;
  // OpenRouter's id for the model is the public one (the Luminal id is Luminal's own).
  const payload: Record<string, unknown> = chatPayload(body, {
    model: model.id,
    max_tokens: input.maxTokens,
    usage: { include: true },
    provider: providerPreferences(input.config, input.failingHosts),
    user: input.user,
    stream,
  });
  if (input.sessionId && /^[\x21-\x7e]{1,256}$/.test(input.sessionId)) payload.session_id = input.sessionId;
  if (stream) payload.stream_options = { include_usage: true };

  const send = (outgoing: Record<string, unknown>) =>
    c.fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${c.config.openRouterApiKey}`,
        "content-type": "application/json",
        "http-referer": "https://directionallylocal.com",
        "x-title": "Directionally Local",
        ...(outgoing.session_id ? { "x-session-id": String(outgoing.session_id) } : {}),
      },
      body: JSON.stringify(outgoing),
    });

  let response: Response;
  let errorText: string | undefined;
  if (input.attempt) input.attempt.startMs = c.now();
  input.attempt?.onStage?.("upstream");
  try {
    response = await send(payload);
    if (!response.ok) {
      errorText = await response.text().catch(() => "");
      // Skipping the failing hosts left none: ask once more with every host allowed.
      if (input.failingHosts.length > 0 && isNoHostError(response.status, errorText)) {
        response = await send({ ...payload, provider: providerPreferences(input.config) });
        errorText = response.ok ? undefined : await response.text().catch(() => "");
      }
    }
  } catch {
    const allowance = await settle(undefined, "upstream_error", { chargeNothing: true, upstreamError: true, visibleError: true });
    return apiError(502, "upstream_error", "The model provider couldn't be reached. Try again.", {}, quotaHeaders(allowance));
  }
  const headersAt = c.now();
  const ttfbMs = headersAt - started;
  if (input.attempt) input.attempt.headersMs = headersAt;
  input.attempt?.onStage?.("headers");
  const upstreamId = upstreamRequestId("openrouter", response);
  const httpStatus = response.status;

  if (!response.ok) {
    const text = errorText ?? "";
    const refusal = upstreamRefusal(text);
    // ENG-615: a 4xx other than 429 (OpenRouter declining the request, not rate limiting it) is
    // recorded with the sanitised identifier; a 5xx is an outage and is not.
    const refusalRecord = response.status !== 429 && response.status < 500 ? { status: response.status, ...(refusal.reason ? { reason: refusal.reason } : {}) } : undefined;
    const host = response.status >= 500 ? hostOf(parseJson(text)) : undefined;
    const failure: HostFailure | undefined = host ? { kind: "http_5xx", upstreamStatus: response.status } : undefined;
    const upstreamError = response.status === 429 || response.status >= 500;
    const allowance = await settle(undefined, "upstream_error", { chargeNothing: true, ttfbMs, upstreamError, upstreamId, upstreamStatus: httpStatus, ...(upstreamError || response.status === 402 ? { visibleError: true } : {}), ...(response.status === 429 ? { outcome: "rate_limited" as const } : {}), ...(host ? { host } : {}), ...(failure ? { failure } : {}), ...(refusalRecord ? { refusal: refusalRecord } : {}) });
    const quota = quotaHeaders(allowance);
    if (response.status === 429) {
      const retryAfter = Math.max(1, Number(response.headers.get("retry-after")) || 10);
      await coolDownUpstream(c, "openrouter", model.id, upstreamCooldownSeconds(response.headers.get("retry-after")));
      // ENG-1047: the provider rate-limited us, not the user: a transient 503, no limit wording.
      return apiError(503, "upstream_busy", TEMPORARILY_UNAVAILABLE_MESSAGE, { retryAfter, retryable: true }, { ...quota, "retry-after": String(retryAfter) });
    }
    if (response.status === 402) return apiError(503, "upstream_unavailable", TEMPORARILY_UNAVAILABLE_MESSAGE, { retryAfter: 30, retryable: true }, { ...quota, "retry-after": "30" });
    return apiError(response.status >= 500 ? 502 : 400, "upstream_error", refusal.message, upstreamDetails(response.status, text), quota);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (clientStream && response.body && contentType.includes("text/event-stream")) {
    input.attempt?.onStage?.("streaming");
    const onContent = (first: number, last: number) => input.attempt?.onContent?.(first, last);
    const metered = meterStream(
      response.body,
      async ({ usage, errored, upstreamFailed, cancelled, host, firstContentAt, lastContentAt, endedAt, outputTokens }) => {
        if (input.attempt) {
          input.attempt.firstContentMs = firstContentAt;
          input.attempt.lastContentMs = lastContentAt;
          input.attempt.endMs = endedAt ?? c.now();
        }
        // ENG-1074: the client cancelled the stream after the provider's headers: bill the prompt estimate (no provider usage arrived).
        // ENG-1164 v2: a client that closes after the usage chunk arrived (DeepInfra sends usage
        // on its finish_reason chunk) has the complete answer; the cancel before [DONE]/close is
        // not a stream error. Record it as ok, not stream_error (the v2 rollup showed every
        // stream_error row had upstream_error = 0: a client close, no provider failure).
        const closedAfterUsage = cancelled && !upstreamFailed && usage !== undefined;
        await settle(usage, usage ? (errored && !closedAfterUsage ? "stream_error" : "ok") : "no_usage", {
          ttfbMs,
          upstreamId,
          upstreamStatus: httpStatus,
          outputTokens,
          streamEndAtMs: endedAt ?? null,
          ...(firstContentAt !== undefined ? { ttftMs: firstContentAt - started } : {}),
          ...(upstreamFailed ? { upstreamError: true } : {}),
          ...(errored && !closedAfterUsage ? { visibleError: true } : {}),
          ...(cancelled && usage === undefined ? { billPrompt: true } : {}),
          ...(host ? { host } : {}),
          ...(upstreamFailed ? { failure: { kind: "stream", upstreamStatus: null } as HostFailure } : {}),
        });
      },
      c.now,
      undefined,
      onContent,
    );
    return new Response(metered, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", ...quotaHeaders(input.reservedAllowance) },
    });
  }

  input.attempt?.onStage?.("buffering");
  let received: string;
  let buffered = false;
  let collectedUsage: Usage | undefined;
  let collectedHost: string | undefined;
  let collectedCharge: number | undefined;
  if (!clientStream && stream && response.body && contentType.includes("text/event-stream")) {
    const collected = await collectChatStream(response.body, {
      firstContentMs: input.firstContentWaitMs,
      idleMs: c.config.streamIdleTimeoutSeconds > 0 ? c.config.streamIdleTimeoutSeconds * 1000 : undefined,
      fallbackModel: model.id,
      fallbackCreated: Math.floor(started / 1000),
    });
    if (input.attempt) {
      input.attempt.firstContentMs = collected.firstContentAt;
      input.attempt.lastContentMs = collected.lastContentAt;
      input.attempt.endMs = collected.endedAt;
    }
    const timedOut = collected.timedOut !== undefined;
    if (timedOut || collected.errored || collected.upstreamFailed) {
      const canRetry = retryAvailable(input.retry);
      const retryElapsedMs = c.now() - started;
      const allowance = await settle(collected.usage, timedOut ? "upstream_timeout" : "upstream_error", {
        chargeNothing: true,
        upstreamError: true,
        outcome: collected.timedOut === "idle" ? "timeout" : "error", // ENG-1103: first-content cut after headers is a provider failure; idle stays a content timeout
        visibleError: !canRetry,
        ttfbMs,
        upstreamId,
        upstreamStatus: httpStatus,
        ...(collected.host ? { host: collected.host } : {}),
        ...(collected.chargeUsd !== undefined ? { creditUsd: collected.chargeUsd } : {}),
      });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(503, timedOut ? "upstream_timeout" : "upstream_unavailable", timedOut ? UPSTREAM_TIMEOUT_MESSAGE : UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, ...(timedOut ? { reason: "empty_content_timeout" } : {}), upstream: "openrouter" }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
    }
    received = JSON.stringify(collected.completion);
    buffered = true;
    collectedUsage = collected.usage;
    collectedHost = collected.host;
    collectedCharge = collected.chargeUsd;
  } else {
    received = await response.text();
  }
  if (input.attempt) input.attempt.endMs = c.now();
  const text = received;
  const parsed = parseJson(text) as { usage?: unknown; error?: unknown; choices?: unknown } | undefined;
  // ENG-948: compute the provider's usage before any failure path so a chargeNothing settle can
  // still record the provider side of the attempt (see settle).
  const usage = collectedUsage ?? parseUsage(parsed?.usage);
  const host = collectedHost ?? hostOf(parsed);
  const failure: HostFailure | undefined = parsed?.error ? { kind: "error_body", upstreamStatus: null } : undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    // ENG-948: a 2xx we cannot read is a provider error, not a free request: retry the next
    // upstream when there is one, and charge nothing for the failed attempt.
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(undefined, "upstream_unreadable", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      outputTokens: streamedOutputTokens(text.length, 0),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(502, "upstream_error", UPSTREAM_UNAVAILABLE_MESSAGE, { upstream: "openrouter" }, quotaHeaders(allowance));
  }
  const choices = parsed.choices;
  const hasChoices = Array.isArray(choices) && choices.length > 0;
  // ENG-948: a top-level error is an error only when there is no non-empty choices array; a
  // valid answer with a stray error (or error: null) is still the answer.
  if (parsed.error && !hasChoices) {
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(usage, "upstream_error", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      ...(host ? { host } : {}),
      ...(failure ? { failure } : {}),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, upstream: "openrouter" }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
  }
  const firstChoice = hasChoices ? choices[0] : undefined;
  if (!hasChoices || !firstChoice || typeof firstChoice !== "object" || Array.isArray(firstChoice)) {
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(usage, "upstream_empty", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      ...(host ? { host } : {}),
      ...(failure ? { failure } : {}),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, upstream: "openrouter" }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
  }
  const allowance = await settle(usage, usage ? "ok" : "no_usage", {
    ttfbMs,
    upstreamId,
    upstreamStatus: httpStatus,
    ttftMs: c.now() - started,
    outputTokens: usage ? 0 : streamedOutputTokens(outputChars(parsed), 0),
    ...(host ? { host } : {}),
  });
  return new Response(text, {
    status: 200,
    headers: { "content-type": buffered ? "application/json" : contentType || "application/json", "cache-control": "no-store", ...quotaHeaders(allowance) },
  });
}

/** Per-attempt timing (ENG-862): one mutable object per upstream HTTP attempt. */
export interface AttemptTiming {
  /** 1-based ordinal of this attempt within the client request. */
  index: number;
  /** Just before the upstream HTTP request is sent. */
  startMs?: number;
  /** When the upstream response headers arrived. */
  headersMs?: number;
  /** When the first content chunk passed (SSE only). */
  firstContentMs?: number;
  /** When the last content chunk passed (SSE only). */
  lastContentMs?: number;
  /** When the attempt ended: stream end, body read, or settle time. */
  endMs?: number;
  /** ENG-1164: stage-change hook set per attempt by chat() (progress report to the AccountObject). */
  onStage?: (stage: DisconnectStage) => void;
  /** ENG-1164: content hook set per attempt by chat(); meterStream calls it as content passes. */
  onContent?: (firstContentAt: number, lastContentAt: number) => void;
}

type Settle = (
  usage: Usage | undefined,
  status: string,
  options?: { chargeNothing?: boolean; ttfbMs?: number; ttftMs?: number; upstreamError?: boolean; outcome?: UpstreamOutcome; creditUsd?: number; outputTokens?: number; refusal?: { status: number; reason?: string }; visibleError?: boolean; upstreamId?: string | null; upstreamStatus?: number | null; attempt?: AttemptTiming; streamEndAtMs?: number | null; billPrompt?: boolean },
) => Promise<Allowance>;

/** One more place to send a request that failed before any bytes: the model as `provider` serves it, and whether it is another model (the fallback). */
type Step = { model: FreeModel; provider: Upstream; fallback: boolean };

type Retry = ((allowed?: boolean, elapsedMs?: number) => Promise<Response>) & { canStart?: () => boolean };

export function retryAvailable(retry: Retry | undefined): boolean {
  return retry !== undefined && (retry.canStart === undefined || retry.canStart());
}

/**
 * One request to Luminal. There is no switch to OpenRouter on failure: a 429, a 5xx, no
 * response before the first-byte timeout, or a network error goes back to the client as a
 * transient error with Retry-After, and the client retries. A stream that fails part way is
 * passed through as it is, like OpenRouter's.
 */
async function luminalChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    attempt?: AttemptTiming;
    retry?: Retry;
  },
): Promise<Response> {
  const { body, stream } = input;
  const payload: Record<string, unknown> = chatPayload(body, {
    model: input.model.upstreamModel,
    max_completion_tokens: input.maxTokens,
    user: input.user,
    stream,
  });
  if (stream) payload.stream_options = { include_usage: true };
  return compatibleChat(c, { upstream: "luminal", url: LUMINAL_URL, key: c.config.luminalApiKey, payload }, input);
}

/**
 * One request to Open Relay (providers.ts): the client's request as `openRelayPayload` shapes it.
 * Failures go back as Luminal's do (429, 502 and 503 are transient, with Retry-After), or with
 * `retry` (GLM 5.3 Flash: DeepSeek) go there; past a limit the fallback is decided before this (see chat). The credit is charged the cost Open Relay
 * reports (`openrelay.cost_nano_usd`), else the usage at the model's prices; a stream cut off
 * before its last chunk isn't billed by Open Relay; the person is charged the output it streamed (see settle).
 */
async function openRelayChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    cacheKey?: string;
    attempt?: AttemptTiming;
    retry?: Retry;
  },
): Promise<Response> {
  const { payload, toolNames } = openRelayRequest(input.body, { model: input.model, maxTokens: input.maxTokens, stream: input.stream, user: input.user, ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}) });
  return compatibleChat(c, { upstream: "openrelay", url: OPENRELAY_URL, key: c.config.openrelayApiKey, payload, ...(toolNames ? { toolNames } : {}) }, input);
}

/**
 * One request to DeepInfra (providers.ts): OpenAI-compatible, so the client's body goes as it is
 * with the model's wire id and the reserved output cap, like Luminal's. Failures go back as
 * Luminal's do (429, 502 and 503 are transient, with Retry-After), or with `retry` go to the
 * next upstream; past a limit the fallback is decided before this (see chat). The credit is
 * charged the usage at the upstream's `creditPrices`.
 */
async function deepinfraChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    attempt?: AttemptTiming;
    retry?: Retry;
  },
): Promise<Response> {
  const payload: Record<string, unknown> = chatPayload(input.body, { model: input.model.upstreamModel, max_completion_tokens: input.maxTokens, user: input.user, stream: input.stream });
  if (input.stream) payload.stream_options = { include_usage: true };
  return compatibleChat(c, { upstream: "deepinfra", url: DEEPINFRA_URL, key: c.config.deepinfraApiKey, payload }, input);
}

/**
 * One request to Relace (providers.ts, ENG-819): OpenAI-compatible, so the client's body goes as
 * it is with the model's wire id and the reserved output cap, like DeepInfra's. Failures go back
 * as Luminal's do (429, 502 and 503 are transient, with Retry-After), or with `retry` go to the
 * next upstream; past a limit the fallback is decided before this (see chat). The credit is
 * charged the usage at the upstream's `creditPrices`.
 */
async function relaceChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    attempt?: AttemptTiming;
    retry?: Retry;
  },
): Promise<Response> {
  const payload: Record<string, unknown> = chatPayload(input.body, { model: input.model.upstreamModel, max_completion_tokens: input.maxTokens, user: input.user, stream: input.stream });
  if (input.stream) payload.stream_options = { include_usage: true };
  return compatibleChat(c, { upstream: "relace", url: RELACE_URL, key: c.config.relaceApiKey, payload }, input);
}

/** Inferact uses max_tokens; shared metering handles cached usage and retry-before-bytes. */
async function inferactChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    attempt?: AttemptTiming;
    retry?: Retry;
    warmRetry?: () => Promise<Response | undefined>;
    skipTimeoutCooldown?: boolean;
  },
): Promise<Response> {
  const payload: Record<string, unknown> = chatPayload(input.body, { model: input.model.upstreamModel, max_tokens: input.maxTokens, user: input.user, stream: input.stream });
  if (input.stream) payload.stream_options = { include_usage: true };
  return compatibleChat(c, { upstream: "inferact", url: INFERACT_URL, key: c.config.inferactApiKey, payload, usageParser: parseInferactUsage }, input);
}

/**
 * One request to Autoloops (providers.ts): OpenAI-compatible chat completions. The client's body
 * goes as it is with the model's wire id and the reserved output cap as `max_tokens` (the
 * spelling Autoloops takes; `max_completion_tokens` is dropped). Its hidden reasoning is turned
 * off unless the caller asked for it. Failures go back as Luminal's do, or with `retry` go to the
 * next upstream; past a limit the fallback is decided before this (see chat). The credit is
 * charged the usage at the upstream's `creditPrices`.
 */
async function autoloopsChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    attempt?: AttemptTiming;
    retry?: Retry;
  },
): Promise<Response> {
  const payload: Record<string, unknown> = chatPayload(input.body, { model: input.model.upstreamModel, max_tokens: input.maxTokens, user: input.user, stream: input.stream });
  // Autoloops doesn't take OpenRouter's `reasoning` object, and only the `max_tokens` spelling.
  const reasoning = input.body.reasoning as { effort?: unknown; enabled?: unknown } | null | undefined;
  const askedForReasoning = input.body.reasoning_effort !== undefined || (typeof reasoning === "object" && reasoning !== null && (reasoning.effort !== undefined || reasoning.enabled === true));
  if (!askedForReasoning) payload.thinking = { type: "disabled" };
  if (input.stream) payload.stream_options = { include_usage: true };
  return compatibleChat(c, { upstream: "autoloops", url: AUTOLOOPS_URL, key: c.config.autoloopsApiKey, payload }, input);
}

/**
 * One request to Fireworks (providers.ts, ENG-266): OpenAI-compatible chat completions. The
 * client's body goes as it is with the model's wire id and the reserved output cap as
 * `max_tokens` (Fireworks' name; `max_completion_tokens` is OpenAI's). Failures go back as
 * Luminal's do, or with `retry` go to the next upstream; past a limit the fallback is decided
 * before this (see chat). The credit is charged the usage at the upstream's `creditPrices`.
 */
async function fireworksChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    attempt?: AttemptTiming;
    retry?: Retry;
  },
): Promise<Response> {
  const payload: Record<string, unknown> = chatPayload(input.body, { model: input.model.upstreamModel, max_tokens: input.maxTokens, user: input.user, stream: input.stream });
  if (input.stream) payload.stream_options = { include_usage: true };
  return compatibleChat(c, { upstream: "fireworks", url: FIREWORKS_URL, key: c.config.fireworksApiKey, payload }, input);
}

/**
 * The upstream's own request id from its response headers (ENG-668): Luminal's
 * `x-luminal-request-id`, Relace's `x-relace-request-id`, everyone else's `x-request-id`.
 * NULL when absent; never a failure.
 */
export function upstreamRequestId(upstream: string, response: Response): string | null {
  const raw = upstream === "luminal"
    ? (response.headers.get("x-luminal-request-id") ?? response.headers.get("x-request-id"))
    : upstream === "relace"
      ? (response.headers.get("x-relace-request-id") ?? response.headers.get("x-request-id"))
      : response.headers.get("x-request-id");
  const value = raw?.replace(/[^\x20-\x7e]/g, "").trim();
  return value ? value.slice(0, 200) : null;
}

/** A registry wire model is distinct from the explicit or implicit legacy OpenRouter route. */
function registryOpenRouterModel(model: FreeModel, config: FreeConfig): boolean {
  // ENG-1223: the registry wire id is the model's OpenRouter upstream entry (`onUpstream`), not the
  // model's own provider's wire id (`providerModels` keeps the model's own upstreamModel).
  return config.primaryUpstream !== "openrouter" && config["providerStatus.openrouter"] === "on" &&
    providerModels("openrouter").some((entry) => onUpstream(entry, "openrouter").upstreamModel === model.upstreamModel);
}

/** The registry route is pinned; never accept caller-supplied routing or privacy overrides. */
async function registryOpenRouterChat(c: Ctx, input: { model: FreeModel; body: Record<string, unknown>; stream: boolean; clientStream?: boolean; firstContentWaitMs?: number; maxTokens: number; started: number; settle: Settle; timeoutSeconds: number; timeoutMs?: number; reservedAllowance: Allowance; attempt?: AttemptTiming; retry?: Retry }): Promise<Response> {
  if (["provider", "route", "models", "transforms", "allow_fallbacks", "data_collection", "zdr"].some((key) => Object.hasOwn(input.body, key))) {
    const allowance = await input.settle(undefined, "invalid_request", { chargeNothing: true });
    return apiError(400, "invalid_request", "Client routing and privacy overrides are not supported on this route.", {}, quotaHeaders(allowance));
  }
  return compatibleChat(c, { upstream: "openrouter", url: OPENROUTER_URL, key: c.config.openRouterApiKey, payload: openRouterPayload(input.body, input) }, input);
}

/** A pre-shaped chat completion, retrying transient failures before any output reaches the client. */
async function compatibleChat(
  c: Ctx,
  target: { upstream: "luminal" | "openrelay" | "deepinfra" | "relace" | "inferact" | "fireworks" | "autoloops" | "openrouter"; url: string; key: string | undefined; payload: Record<string, unknown>; toolNames?: ReadonlyMap<string, string>; usageParser?: typeof parseUsage },
  input: { model: FreeModel; stream: boolean; clientStream?: boolean; firstContentWaitMs?: number; started: number; settle: Settle; timeoutSeconds: number; timeoutMs?: number; reservedAllowance: Allowance; attempt?: AttemptTiming; retry?: Retry; warmRetry?: () => Promise<Response | undefined>; skipTimeoutCooldown?: boolean },
): Promise<Response> {
  const { stream, started, settle } = input;
  const clientStream = input.clientStream ?? stream;
  const { payload } = target;

  const transient = async (status: 429 | 503, code: string, message: string, retryAfterHeader: string | null, record: { status: string; outcome: UpstreamOutcome; ttfbMs?: number; upstreamId?: string | null; httpStatus?: number | null }, warm?: () => Promise<Response | undefined>) => {
    // ENG-571: with no retry left this failure reaches the client, so it counts as user-visible.
    // ENG-894: decide once before settling, so the row and the response agree on visibleError.
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(undefined, record.status, { chargeNothing: true, upstreamError: true, outcome: record.outcome, visibleError: !canRetry, upstreamId: record.upstreamId ?? null, upstreamStatus: record.httpStatus ?? null, ...(record.ttfbMs !== undefined ? { ttfbMs: record.ttfbMs } : {}) });
    if (warm) {
      const warmed = await warm();
      if (warmed) return warmed;
    }
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    const retryAfter = Math.max(1, Math.ceil(Number(retryAfterHeader)) || DEFAULT_RETRY_AFTER_S);
    return apiError(status, code, message, { retryAfter, retryable: true, upstream: target.upstream }, { ...quotaHeaders(allowance), "retry-after": String(retryAfter) });
  };

  let response: Response | "timeout";
  if (input.attempt) input.attempt.startMs = c.now();
  input.attempt?.onStage?.("upstream");
  try {
    response = await fetchWithTimeout(
      c.fetch,
      target.url,
      {
        method: "POST",
        headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      input.timeoutMs ?? input.timeoutSeconds * 1000,
    );
  } catch {
    return transient(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, null, { status: "upstream_unreachable", outcome: "error" });
  }
  if (response === "timeout") {
    // ENG-1031: the upstream sent nothing before its first-byte budget. One timeout is weak
    // evidence (a cold, very long prompt looks the same as a stall), so it only counts toward a
    // per-(provider, model) streak; TIMEOUT_COOLDOWN_STREAK timeouts within the window cool it
    // down for TIMEOUT_UPSTREAM_COOLDOWN_S. A failed write never fails the request.
    // ENG-1037: only a streaming request whose hop timeout was not clipped by the remaining
    // failover budget counts toward the streak. A non-stream timeout is a long-prompt signal,
    // and a clipped timeout is the budget expiring, not the upstream stalling.
    // ENG-1038: the warm retry is the same request, so its timeout does not count a second time.
    const configuredMs = input.timeoutSeconds * 1000;
    const effectiveMs = input.timeoutMs ?? configuredMs;
    const clipped = effectiveMs < configuredMs;
    if (input.stream && !clipped && !input.skipTimeoutCooldown) await noteUpstreamTimeout(c, target.upstream, input.model.id);
    // ENG-1038: a non-stream timeout is an answer-length artifact, so only streaming requests warm-retry.
    return transient(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, null, { status: "upstream_timeout", outcome: "timeout" }, stream ? input.warmRetry : undefined);
  }
  const headersAt = c.now();
  const ttfbMs = headersAt - started;
  if (input.attempt) input.attempt.headersMs = headersAt;
  input.attempt?.onStage?.("headers");
  const httpStatus = response.status;
  const upstreamId = upstreamRequestId(target.upstream, response);

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    // ENG-615: the sanitised reason we already compute (an identifier, never the provider's
    // message) is recorded with each 4xx below, so the refusal is visible by status and account.
    const refusal = upstreamRefusal(text);
    const refusalRecord = { status: response.status, ...(refusal.reason ? { reason: refusal.reason } : {}) };
    const retryAfter = response.headers.get("retry-after");
    if (response.status === 429 && target.upstream === "openrelay") {
      // Open Relay's token rate limit names its wait only in the message ("retry after 74s"; no
      // Retry-After header): the next upstream serves now, and Open Relay is skipped until then.
      const seconds = openRelayRetryAfterSeconds(text, retryAfter);
      if (seconds !== undefined) await coolDownOpenRelay(c, seconds);
      return transient(503, "upstream_busy", TEMPORARILY_UNAVAILABLE_MESSAGE, retryAfter ?? (seconds !== undefined ? String(seconds) : null), { status: "upstream_busy", outcome: "rate_limited", ttfbMs, upstreamId, httpStatus });
    }
    if (response.status === 429) {
      if (target.upstream === "inferact" && input.warmRetry) {
        const warm = input.warmRetry;
        return transient(503, "upstream_busy", TEMPORARILY_UNAVAILABLE_MESSAGE, retryAfter, { status: "upstream_busy", outcome: "rate_limited", ttfbMs, upstreamId, httpStatus }, async () => {
          const warmed = await warm();
          if (warmed) return warmed;
          await coolDownUpstream(c, target.upstream, input.model.id, upstreamCooldownSeconds(retryAfter));
          return undefined;
        });
      }
      await coolDownUpstream(c, target.upstream, input.model.id, upstreamCooldownSeconds(retryAfter));
      return transient(503, "upstream_busy", TEMPORARILY_UNAVAILABLE_MESSAGE, retryAfter, { status: "upstream_busy", outcome: "rate_limited", ttfbMs, upstreamId, httpStatus });
    }
    if (response.status >= 500) return transient(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, retryAfter, { status: "upstream_error", outcome: "error", ttfbMs, upstreamId, httpStatus });
    // Open Relay first for a model with a longer context elsewhere (DeepSeek: 384K there, 1M on
    // Luminal): a prompt it can't take goes on to the next upstream. Without one, the 400 goes back.
    if (target.upstream === "openrelay" && input.retry && contextTooLong(text)) {
      const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
      const allowance = await settle(undefined, "upstream_context", { chargeNothing: true, ttfbMs, upstreamId, upstreamStatus: httpStatus, visibleError: !canRetry, refusal: refusalRecord });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(400, "upstream_error", refusal.message, upstreamDetails(response.status, text), quotaHeaders(allowance));
    }
    // Open Relay refuses some requests other upstreams take (live: 400 invalid_request_error,
    // "the request was rejected by the model", for a message history it won't read) and never
    // says why: the request goes on to the next upstream, which answers or gives its own 400.
    if (target.upstream === "openrelay" && input.retry && response.status === 400) {
      const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
      const allowance = await settle(undefined, "upstream_rejected", { chargeNothing: true, ttfbMs, upstreamId, upstreamStatus: httpStatus, visibleError: !canRetry, refusal: refusalRecord });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(400, "upstream_error", refusal.message, upstreamDetails(response.status, text), quotaHeaders(allowance));
    }
    // A 4xx: the request itself (400), or the service's key or account (401, 402, 403).
    const ours = response.status === 401 || response.status === 402 || response.status === 403;
    if (ours && input.retry) {
      const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
      const allowance = await settle(undefined, "upstream_error", { chargeNothing: true, ttfbMs, upstreamError: true, upstreamId, upstreamStatus: httpStatus, visibleError: !canRetry, refusal: refusalRecord });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(502, "upstream_error", "The model provider refused the service's key. Try again later.", { upstreamStatus: response.status }, quotaHeaders(allowance));
    }
    // ENG-978: any other 4xx (400, 422, ...) may be one provider's parser or validator refusing a
    // request another provider takes: the request goes on to the next eligible upstream, which
    // answers or gives its own refusal; it reaches the client only when none is left.
    if (!ours && input.retry) {
      const canRetry = retryAvailable(input.retry);
      const retryElapsedMs = c.now() - started;
      await settle(undefined, "upstream_error", { chargeNothing: true, ttfbMs, upstreamId, upstreamStatus: httpStatus, visibleError: !canRetry, refusal: refusalRecord });
      return input.retry(canRetry, retryElapsedMs);
    }
    const allowance = await settle(undefined, "upstream_error", { chargeNothing: true, ttfbMs, upstreamId, upstreamStatus: httpStatus, ...(ours ? { upstreamError: true, visibleError: true } : {}), refusal: refusalRecord });
    return apiError(ours ? 502 : 400, "upstream_error", ours ? "The model provider refused the service's key. Try again later." : refusal.message, ours ? { upstreamStatus: response.status } : upstreamDetails(response.status, text), quotaHeaders(allowance));
  }

  const contentType = response.headers.get("content-type") ?? "";
  const model = String(payload.model);
  // Degenerate output (degenerate.ts): junk from the first tokens is dropped before anything
  // reaches the client, settled as nothing charged, and the turn goes to the next upstream once.
  const degenerateHead = async (info: DegenerateInfo, stage: "head" | "response") => {
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    logDegenerate({ upstream: target.upstream, model, stage, info, retried: canRetry });
    const allowance = await settle(undefined, "degenerate_stream", { chargeNothing: true, upstreamError: true, outcome: "error", visibleError: !canRetry, ttfbMs, upstreamId, upstreamStatus: httpStatus });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_degenerate", DEGENERATE_ERROR_MESSAGE, { retryAfter: 1, retryable: true, upstream: target.upstream }, { ...quotaHeaders(allowance), "retry-after": "1" });
  };
  if (clientStream && response.body && contentType.includes("text/event-stream")) {
    // Junk that starts later is cut with an error event; the part that reached the client is billed.
    let cut: DegenerateInfo | undefined;
    let timedOut: { reason: "idle" | "no_visible_content"; outputChars: number } | undefined;
    const guarded = await guardStream(response.body, {
      onDegenerate: (info) => {
        cut = info;
        logDegenerate({ upstream: target.upstream, model, stage: "stream", info, retried: false });
      },
      idleTimeoutMs: c.config.streamIdleTimeoutSeconds > 0 ? c.config.streamIdleTimeoutSeconds * 1000 : undefined,
      // ENG-1036: firstContentWaitMs bounds only the head's wait for the first content (text,
      // reasoning or a tool call) when nothing has arrived at all. The post-head visible-content
      // safety net stays streamVisibleTimeoutSeconds (600 s): shortening it to firstContentWaitMs
      // cut reasoning-only streams at 12–20 s (relace/deepinfra/inferact, 23 Dec).
      visibleWaitMs: c.config.streamVisibleTimeoutSeconds > 0 ? c.config.streamVisibleTimeoutSeconds * 1000 : undefined,
      ...(input.firstContentWaitMs !== undefined ? { firstContentWaitMs: input.firstContentWaitMs } : {}),
      onTimeout: (info) => {
        timedOut = info;
        logStreamTimeout({ upstream: target.upstream, model, ...info });
      },
      // ENG-385: a stream that ends with no finish reason or [DONE], or (every upstream but
      // OpenRouter, which has its own host retry) one that finishes with no visible content, is a
      // failure and the turn goes to the next upstream; Autoloops keeps its length-only rule.
      emptyOnTruncated: target.upstream === "autoloops" ? true : "no-visible",
    });
    if ("degenerate" in guarded) return degenerateHead(guarded.degenerate, "head");
    if ("empty" in guarded) {
      // ENG-378: a reasoning-only or stalled head with no visible content in time fails fast with
      // a timeout instead of holding the caller silent; it still settles as a failed attempt.
      const timedOut = guarded.timedOut === true;
      const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
      const allowance = await settle(undefined, timedOut ? "upstream_timeout" : "upstream_empty", {
        chargeNothing: true,
        upstreamError: true,
        // ENG-1103: a head-guard first-content cut after headers is a provider failure, not a content timeout; status and 503 upstream_timeout stay.
        outcome: "error",
        visibleError: !canRetry,
        ttfbMs,
        upstreamId,
        upstreamStatus: httpStatus,
      });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(
        503,
        timedOut ? "upstream_timeout" : "upstream_unavailable",
        timedOut ? UPSTREAM_TIMEOUT_MESSAGE : UPSTREAM_UNAVAILABLE_MESSAGE,
        { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, ...(timedOut ? { reason: "empty_content_timeout" } : {}), upstream: target.upstream },
        { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) },
      );
    }
    const head = guarded.stream;
    input.attempt?.onStage?.("streaming");
    const onContent = (first: number, last: number) => input.attempt?.onContent?.(first, last);
    const metered = meterStream(
      target.toolNames ? restoreToolNamesInStream(head, target.toolNames) : head,
      async ({ usage, errored, upstreamFailed, cancelled, firstContentAt, lastContentAt, endedAt, chargeUsd, outputTokens }) => {
        if (input.attempt) {
          input.attempt.firstContentMs = firstContentAt;
          input.attempt.lastContentMs = lastContentAt;
          input.attempt.endMs = endedAt ?? c.now();
        }
        if (cut) {
          // A cut stream still bills what was sent and received: the usage it reported, or the
          // no-usage estimate (the prompt plus the output that reached the client).
          await settle(usage, "degenerate_stream", {
            ttfbMs,
            upstreamId,
            upstreamStatus: httpStatus,
            outputTokens,
            streamEndAtMs: endedAt ?? null,
            upstreamError: true,
            outcome: "error",
            ...(firstContentAt !== undefined ? { ttftMs: firstContentAt - started } : {}),
            ...(chargeUsd !== undefined ? { creditUsd: chargeUsd } : {}),
          });
          return;
        }
        if (timedOut) {
          await settle(usage, "upstream_timeout", {
            // A no-visible-content cut never delivered an answer, so it is not charged; an idle
            // cut keeps billing what was streamed before the upstream stalled.
            chargeNothing: timedOut.reason === "no_visible_content",
            ttfbMs,
            upstreamId,
            upstreamStatus: httpStatus,
            outputTokens,
            streamEndAtMs: endedAt ?? null,
            upstreamError: true,
            outcome: "timeout",
            visibleError: true,
            ...(firstContentAt !== undefined ? { ttftMs: firstContentAt - started } : {}),
            ...(chargeUsd !== undefined ? { creditUsd: chargeUsd } : {}),
          });
          return;
        }
        // ENG-1074: the client cancelled the stream after the provider's headers: bill the prompt estimate (no provider usage arrived).
        // ENG-1164 v2: a client that closes after the usage chunk arrived (DeepInfra sends usage
        // on its finish_reason chunk) has the complete answer; the cancel before [DONE]/close is
        // not a stream error. Record it as ok, not stream_error (the v2 rollup showed every
        // stream_error row had upstream_error = 0: a client close, no provider failure).
        const closedAfterUsage = cancelled && !upstreamFailed && usage !== undefined;
        await settle(usage, usage ? (errored && !closedAfterUsage ? "stream_error" : "ok") : "no_usage", {
          ttfbMs,
          upstreamId,
          upstreamStatus: httpStatus,
          outputTokens,
          streamEndAtMs: endedAt ?? null,
          ...(firstContentAt !== undefined ? { ttftMs: firstContentAt - started } : {}),
          ...(upstreamFailed ? { upstreamError: true } : {}),
          ...(errored && !closedAfterUsage ? { visibleError: true } : {}),
          ...(cancelled && usage === undefined ? { billPrompt: true } : {}),
          ...(chargeUsd !== undefined ? { creditUsd: chargeUsd } : {}),
        });
      },
      c.now,
      target.usageParser,
      onContent,
    );
    return new Response(metered, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", ...quotaHeaders(input.reservedAllowance) },
    });
  }

  input.attempt?.onStage?.("buffering");
  let received: string;
  let buffered = false;
  let collectedUsage: Usage | undefined;
  let collectedCharge: number | undefined;
  let collectedFirstContentAt: number | undefined;
  if (!clientStream && stream && response.body && contentType.includes("text/event-stream")) {
    const collected = await collectChatStream(response.body, {
      firstContentMs: input.firstContentWaitMs,
      idleMs: c.config.streamIdleTimeoutSeconds > 0 ? c.config.streamIdleTimeoutSeconds * 1000 : undefined,
      ...(target.usageParser ? { usageParser: target.usageParser } : {}),
      fallbackModel: model,
      fallbackCreated: Math.floor(started / 1000),
    });
    if (input.attempt) {
      input.attempt.firstContentMs = collected.firstContentAt;
      input.attempt.lastContentMs = collected.lastContentAt;
      input.attempt.endMs = collected.endedAt;
    }
    const timedOut = collected.timedOut !== undefined;
    if (timedOut || collected.errored || collected.upstreamFailed) {
      const canRetry = retryAvailable(input.retry);
      const retryElapsedMs = c.now() - started;
      const allowance = await settle(collected.usage, timedOut ? "upstream_timeout" : "upstream_error", {
        chargeNothing: true,
        upstreamError: true,
        outcome: collected.timedOut === "idle" ? "timeout" : "error", // ENG-1103: first-content cut after headers is a provider failure; idle stays a content timeout
        visibleError: !canRetry,
        ttfbMs,
        upstreamId,
        upstreamStatus: httpStatus,
        ...(collected.host ? { host: collected.host } : {}),
        ...(collected.chargeUsd !== undefined ? { creditUsd: collected.chargeUsd } : {}),
      });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(503, timedOut ? "upstream_timeout" : "upstream_unavailable", timedOut ? UPSTREAM_TIMEOUT_MESSAGE : UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, ...(timedOut ? { reason: "empty_content_timeout" } : {}), upstream: target.upstream }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
    }
    received = JSON.stringify(collected.completion);
    buffered = true;
    collectedUsage = collected.usage;
    collectedCharge = collected.chargeUsd;
    collectedFirstContentAt = collected.firstContentAt;
  } else {
    received = await response.text();
  }
  if (input.attempt) input.attempt.endMs = c.now();
  const text = target.toolNames ? restoreToolNamesInCompletion(received, target.toolNames) : received;
  const parsed = parseJson(text) as { usage?: unknown; error?: unknown; choices?: unknown } | undefined;
  // ENG-895: compute the provider's usage and reported cost before any failure path so a
  // chargeNothing settle can still record the provider side of the attempt (see settle).
  const usage = collectedUsage ?? (target.usageParser ?? parseUsage)(parsed?.usage);
  const charge = collectedCharge ?? reportedCharge(parsed, response.headers.get("openrelay-cost-nano-usd"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    // ENG-895: a 2xx we cannot read is a provider error, not a free request: retry the next
    // upstream when there is one, and charge nothing for the failed attempt.
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(undefined, "upstream_unreadable", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      outputTokens: streamedOutputTokens(text.length, 0),
      ...(charge !== undefined ? { creditUsd: charge } : {}),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(502, "upstream_error", UPSTREAM_UNAVAILABLE_MESSAGE, { upstream: target.upstream }, quotaHeaders(allowance));
  }
  const choices = (parsed as { choices?: unknown }).choices;
  const hasChoices = Array.isArray(choices) && choices.length > 0;
  // ENG-895: a top-level error is an error only when there is no non-empty choices array; a
  // valid answer with a stray error (or error: null) is still the answer.
  if ((parsed as { error?: unknown }).error && !hasChoices) {
    // ENG-895: a 2xx carrying an error body is never a success; retry or fail as unavailable.
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(usage, "upstream_error", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      ...(charge !== undefined ? { creditUsd: charge } : {}),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, upstream: target.upstream }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
  }
  const junk = degenerate(outputText(parsed));
  if (junk) return degenerateHead({ reason: junk, outputChars: outputChars(parsed) }, "response");
  // ENG-385: a 200 chat completion that finished with no content, no tool calls and no reasoning
  // is an empty answer, not a success (Autoloops' finish_reason "length" case is one of these).
  // ENG-895: a missing, non-array or empty `choices` array is empty too, as is a non-object
  // choices[0]; emptiness is judged on the choice object whether or not finish_reason is set.
  const emptyChoices = !hasChoices;
  const firstChoice = hasChoices ? choices[0] : undefined;
  let emptyAnswer = false;
  if (hasChoices) {
    if (!firstChoice || typeof firstChoice !== "object" || Array.isArray(firstChoice)) {
      emptyAnswer = true;
    } else {
      const choice = firstChoice as { message?: unknown };
      const message = choice.message && typeof choice.message === "object" && !Array.isArray(choice.message) ? (choice.message as Record<string, unknown>) : {};
      const toolCalls = message.tool_calls;
      const content = message.content;
      const noToolCalls = toolCalls === undefined || (Array.isArray(toolCalls) && toolCalls.length === 0);
      const noContent = content === undefined || content === null || (typeof content === "string" && content.trim() === "");
      const reasoning = [message.reasoning, message.reasoning_content, message.reasoningContent].some((value) => value !== undefined && value !== null && (typeof value !== "string" || value.trim() !== ""));
      emptyAnswer = noToolCalls && noContent && !reasoning;
    }
  }
  if (emptyChoices || emptyAnswer) {
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(usage, "upstream_empty", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      ...(charge !== undefined ? { creditUsd: charge } : {}),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, upstream: target.upstream }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
  }
  const allowance = await settle(usage, usage ? "ok" : "no_usage", { ttfbMs, upstreamId, upstreamStatus: httpStatus, ttftMs: collectedFirstContentAt !== undefined ? collectedFirstContentAt - started : c.now() - started, outputTokens: usage ? 0 : streamedOutputTokens(outputChars(parsed), 0), ...(charge !== undefined ? { creditUsd: charge } : {}) });
  return new Response(text, {
    status: 200,
    headers: { "content-type": buffered ? "application/json" : contentType || "application/json", "cache-control": "no-store", ...quotaHeaders(allowance) },
  });
}

/**
 * One request to OpenAI, the default provider, through the Responses API: the client's chat
 * completions request is translated to a Responses request, and the answer back to a chat
 * completion or chunk stream (see openai-responses.ts). On a 429, a 5xx, a network error or no
 * response before the first-byte timeout, it retries once on the model's fallback (DeepSeek on
 * Luminal) when the caller gave one. A 4xx about the request itself is passed through.
 */
async function openaiChat(
  c: Ctx,
  input: {
    model: FreeModel;
    body: Record<string, unknown>;
    stream: boolean;
    clientStream?: boolean;
    firstContentWaitMs?: number;
    maxTokens: number;
    user: string;
    sessionId: string | undefined;
    started: number;
    settle: Settle;
    timeoutSeconds: number;
    timeoutMs?: number;
    reservedAllowance: Allowance;
    /** Retries on the model's fallback; undefined when it has none. */
    retry?: Retry;
    attempt?: AttemptTiming;
  },
): Promise<Response> {
  const { body, stream, started, settle } = input;
  const clientStream = input.clientStream ?? stream;
  const payload = toResponsesRequest(body, { model: input.model.upstreamModel, maxTokens: input.maxTokens, user: input.user, stream });

  const transient = async (status: 503, code: string, message: string, retryAfterHeader: string | null, record: { status: string; outcome: UpstreamOutcome; ttfbMs?: number; upstreamId?: string | null; httpStatus?: number | null }) => {
    // ENG-571: with no retry left this failure reaches the client, so it counts as user-visible.
    // ENG-894: decide once before settling, so the row and the response agree on visibleError.
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(undefined, record.status, { chargeNothing: true, upstreamError: true, outcome: record.outcome, visibleError: !canRetry, upstreamId: record.upstreamId ?? null, upstreamStatus: record.httpStatus ?? null, ...(record.ttfbMs !== undefined ? { ttfbMs: record.ttfbMs } : {}) });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    const retryAfter = Math.max(1, Math.ceil(Number(retryAfterHeader)) || DEFAULT_RETRY_AFTER_S);
    return apiError(status, code, message, { retryAfter, retryable: true, upstream: "openai" }, { ...quotaHeaders(allowance), "retry-after": String(retryAfter) });
  };

  let response: Response | "timeout";
  if (input.attempt) input.attempt.startMs = c.now();
  input.attempt?.onStage?.("upstream");
  try {
    response = await fetchWithTimeout(
      c.fetch,
      OPENAI_URL,
      {
        method: "POST",
        headers: { authorization: `Bearer ${c.config.openaiApiKey}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      input.timeoutMs ?? input.timeoutSeconds * 1000,
    );
  } catch {
    return transient(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, null, { status: "upstream_unreachable", outcome: "error" });
  }
  if (response === "timeout") return transient(503, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE, null, { status: "upstream_timeout", outcome: "timeout" });
  const headersAt = c.now();
  const ttfbMs = headersAt - started;
  if (input.attempt) input.attempt.headersMs = headersAt;
  input.attempt?.onStage?.("headers");
  const upstreamId = upstreamRequestId("openai", response);
  const httpStatus = response.status;

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const retryAfter = response.headers.get("retry-after");
    if (response.status === 429) return transient(503, "upstream_busy", TEMPORARILY_UNAVAILABLE_MESSAGE, retryAfter, { status: "upstream_busy", outcome: "rate_limited", ttfbMs, upstreamId, httpStatus });
    if (response.status >= 500) return transient(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, retryAfter, { status: "upstream_error", outcome: "error", ttfbMs, upstreamId, httpStatus });
    // 402 is OpenAI's "out of credit": the fallback is the whole point of it.
    if (response.status === 402) return transient(503, "upstream_unavailable", TEMPORARILY_UNAVAILABLE_MESSAGE, retryAfter, { status: "upstream_error", outcome: "error", ttfbMs, upstreamId, httpStatus });
    // ENG-978: a request refusal from OpenAI (400, 422, ...) may be this provider's validator
    // refusing what the fallback model accepts: it goes on to the next step when one is left.
    const refusal = upstreamRefusal(text);
    const refusalRecord = { status: response.status, ...(refusal.reason ? { reason: refusal.reason } : {}) };
    // 401/403: the service's key or account.
    const ours = response.status === 401 || response.status === 403;
    if (!ours && input.retry) {
      const canRetry = retryAvailable(input.retry);
      const retryElapsedMs = c.now() - started;
      await settle(undefined, "upstream_error", { chargeNothing: true, ttfbMs, upstreamId, upstreamStatus: httpStatus, visibleError: !canRetry, refusal: refusalRecord });
      return input.retry(canRetry, retryElapsedMs);
    }
    const allowance = await settle(undefined, "upstream_error", { chargeNothing: true, ttfbMs, upstreamId, upstreamStatus: httpStatus, ...(ours ? { upstreamError: true, visibleError: true } : {}), refusal: refusalRecord });
    return apiError(ours ? 502 : 400, "upstream_error", ours ? "The model provider refused the service's key. Try again later." : refusal.message, ours ? { upstreamStatus: response.status } : upstreamDetails(response.status, text), quotaHeaders(allowance));
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (clientStream && response.body && contentType.includes("text/event-stream")) {
    input.attempt?.onStage?.("streaming");
    const onContent = (first: number, last: number) => input.attempt?.onContent?.(first, last);
    const metered = meterStream(
      toChatStream(response.body),
      async ({ usage, errored, upstreamFailed, cancelled, firstContentAt, lastContentAt, endedAt, outputTokens }) => {
        if (input.attempt) {
          input.attempt.firstContentMs = firstContentAt;
          input.attempt.lastContentMs = lastContentAt;
          input.attempt.endMs = endedAt ?? c.now();
        }
        // ENG-1074: the client cancelled the stream after the provider's headers: bill the prompt estimate (no provider usage arrived).
        // ENG-1164 v2: a client that closes after the usage chunk arrived (DeepInfra sends usage
        // on its finish_reason chunk) has the complete answer; the cancel before [DONE]/close is
        // not a stream error. Record it as ok, not stream_error (the v2 rollup showed every
        // stream_error row had upstream_error = 0: a client close, no provider failure).
        const closedAfterUsage = cancelled && !upstreamFailed && usage !== undefined;
        await settle(usage, usage ? (errored && !closedAfterUsage ? "stream_error" : "ok") : "no_usage", {
          ttfbMs,
          upstreamId,
          upstreamStatus: httpStatus,
          outputTokens,
          streamEndAtMs: endedAt ?? null,
          ...(firstContentAt !== undefined ? { ttftMs: firstContentAt - started } : {}),
          ...(upstreamFailed ? { upstreamError: true } : {}),
          ...(errored && !closedAfterUsage ? { visibleError: true } : {}),
          ...(cancelled && usage === undefined ? { billPrompt: true } : {}),
        });
      },
      c.now,
      undefined,
      onContent,
    );
    return new Response(metered, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", ...quotaHeaders(input.reservedAllowance) },
    });
  }

  input.attempt?.onStage?.("buffering");
  let upstreamText: string;
  let buffered = false;
  let collectedUsage: Usage | undefined;
  let collectedFirstContentAt: number | undefined;
  if (!clientStream && stream && response.body && contentType.includes("text/event-stream")) {
    const collected = await collectChatStream(toChatStream(response.body), {
      firstContentMs: input.firstContentWaitMs,
      idleMs: c.config.streamIdleTimeoutSeconds > 0 ? c.config.streamIdleTimeoutSeconds * 1000 : undefined,
      fallbackModel: input.model.upstreamModel,
      fallbackCreated: Math.floor(started / 1000),
    });
    if (input.attempt) {
      input.attempt.firstContentMs = collected.firstContentAt;
      input.attempt.lastContentMs = collected.lastContentAt;
      input.attempt.endMs = collected.endedAt;
    }
    const timedOut = collected.timedOut !== undefined;
    if (timedOut || collected.errored || collected.upstreamFailed) {
      const canRetry = retryAvailable(input.retry);
      const retryElapsedMs = c.now() - started;
      const allowance = await settle(collected.usage, timedOut ? "upstream_timeout" : "upstream_error", {
        chargeNothing: true,
        upstreamError: true,
        outcome: collected.timedOut === "idle" ? "timeout" : "error", // ENG-1103: first-content cut after headers is a provider failure; idle stays a content timeout
        visibleError: !canRetry,
        ttfbMs,
        upstreamId,
        upstreamStatus: httpStatus,
      });
      if (input.retry) return input.retry(canRetry, retryElapsedMs);
      return apiError(503, timedOut ? "upstream_timeout" : "upstream_unavailable", timedOut ? UPSTREAM_TIMEOUT_MESSAGE : UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, ...(timedOut ? { reason: "empty_content_timeout" } : {}), upstream: "openai" }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
    }
    upstreamText = JSON.stringify(collected.completion);
    buffered = true;
    collectedUsage = collected.usage;
    collectedFirstContentAt = collected.firstContentAt;
  } else {
    upstreamText = await response.text();
  }
  if (input.attempt) input.attempt.endMs = c.now();
  const upstream = parseJson(upstreamText) as { error?: unknown } | undefined;
  // A finished response becomes a chat completion; anything else (an error body) passes as it is.
  const translated = isResponse(upstream) && !upstream.error;
  const text = translated ? JSON.stringify(toChatCompletion(upstream)) : upstreamText;
  const parsed = parseJson(text) as { usage?: unknown; error?: unknown; choices?: unknown } | undefined;
  // ENG-948: compute the provider's usage before any failure path so a chargeNothing settle can
  // still record the provider side of the attempt (see settle).
  const usage = collectedUsage ?? parseUsage(parsed?.usage);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    // ENG-948: a 2xx we cannot read is a provider error, not a free request: retry the next
    // upstream when there is one, and charge nothing for the failed attempt.
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(undefined, "upstream_unreadable", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
      outputTokens: streamedOutputTokens(text.length, 0),
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(502, "upstream_error", UPSTREAM_UNAVAILABLE_MESSAGE, { upstream: "openai" }, quotaHeaders(allowance));
  }
  const choices = parsed.choices;
  const hasChoices = Array.isArray(choices) && choices.length > 0;
  // ENG-948: a top-level error is an error only when there is no non-empty choices array; a
  // valid answer with a stray error (or error: null) is still the answer.
  if (parsed.error && !hasChoices) {
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(usage, "upstream_error", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, upstream: "openai" }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
  }
  const firstChoice = hasChoices ? choices[0] : undefined;
  if (!hasChoices || !firstChoice || typeof firstChoice !== "object" || Array.isArray(firstChoice)) {
    const canRetry = retryAvailable(input.retry);
    const retryElapsedMs = c.now() - started;
    const allowance = await settle(usage, "upstream_empty", {
      chargeNothing: true,
      upstreamError: true,
      outcome: "error",
      visibleError: !canRetry,
      ttfbMs,
      upstreamId,
      upstreamStatus: httpStatus,
    });
    if (input.retry) return input.retry(canRetry, retryElapsedMs);
    return apiError(503, "upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, { retryAfter: DEFAULT_RETRY_AFTER_S, retryable: true, upstream: "openai" }, { ...quotaHeaders(allowance), "retry-after": String(DEFAULT_RETRY_AFTER_S) });
  }
  const allowance = await settle(usage, usage ? "ok" : "no_usage", { ttfbMs, upstreamId, upstreamStatus: httpStatus, ttftMs: collectedFirstContentAt !== undefined ? collectedFirstContentAt - started : c.now() - started, outputTokens: usage ? 0 : streamedOutputTokens(outputChars(parsed), 0) });
  return new Response(text, {
    status: 200,
    headers: { "content-type": translated || buffered ? "application/json" : contentType || "application/json", "cache-control": "no-store", ...quotaHeaders(allowance) },
  });
}

/**
 * `fetch`, or "timeout" when no response (headers) arrived within `ms`; the request is then
 * aborted. A network error still throws.
 */
async function fetchWithTimeout(fetcher: Fetch, url: string, init: RequestInit, ms: number): Promise<Response | "timeout"> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const request = fetcher(url, { ...init, signal: controller.signal });
  try {
    const result = await Promise.race([request, timeout]);
    if (result === "timeout") {
      controller.abort();
      // The aborted request rejects later; nothing waits for it.
      request.catch(() => undefined);
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * A provider refusal's details: its HTTP status and, when it gave a plain identifier as its code
 * or type, that as `upstreamReason`. Never the provider's message (upstream-errors.ts).
 */
function upstreamDetails(status: number, text: string): Record<string, unknown> {
  const { reason } = upstreamRefusal(text);
  return { upstreamStatus: status, ...(reason ? { upstreamReason: reason } : {}) };
}

// ─── Admin ──────────────────────────────────────────────────────────────────

/**
 * POST /admin/notice {githubId, text, expiresAt, grantTokens?, grantExpiresAt?} → {token, claimUrl, line}:
 * the person's personal notice (replacing their current one, whose link stops working). `line` is
 * the text as the tool shows it, with no claim URL: that is out of band, in x-dl-notice.
 * GET /admin/notices: every notice, newest first, with when it was seen, opened and claimed.
 * DELETE /admin/notice/:githubId: ends the person's current notice (its link stops working).
 */
async function adminNotice(c: Ctx, rest: string, method: string, actor: { githubId: number; login: string; now: number }): Promise<Response> {
  const now = actor.now;
  if (rest === "notices" && method === "GET") {
    const rows = await directory(c).personalNotices();
    return json({ notices: rows.map((row) => ({ login: row.login, ...adminNoticeView(c, row) })) });
  }
  if (rest === "notice" && method === "POST") {
    const parsed = parseNotice((await readJson(c)) ?? {}, now, MAX_GRANT_REAL_TOKENS);
    if (parsed === "invalid") return apiError(400, "invalid_request", NOTICE_USAGE);
    const person = await directory(c).getPerson(parsed.githubId);
    if (!person) return apiError(404, "not_found", "No such person.");
    const token = randomToken(32);
    const claimUrl = claimUrlFor(webOrigin(c), token);
    await directory(c).savePersonalNotice({ ...parsed, token }, actor);
    await account(c, parsed.githubId).setPersonalNotice({ token, line: noticeLine(parsed.text, claimUrl), expiresAt: parsed.expiresAt });
    return json({ token, claimUrl, githubId: parsed.githubId, login: person.login, line: `${NOTICE_PREFIX}${parsed.text}` });
  }
  const match = /^notice\/([1-9][0-9]{0,15})$/.exec(rest);
  if (match && method === "DELETE") {
    const githubId = Number(match[1]);
    const token = await directory(c).deletePersonalNotice(githubId, actor);
    await account(c, githubId).stopPersonalNotice(null);
    if (!token) return apiError(404, "not_found", "That person has no current notice.");
    return json({ githubId, deleted: true });
  }
  return apiError(404, "not_found", "Use POST /admin/notice, GET /admin/notices or DELETE /admin/notice/:githubId.");
}

function adminNoticeView(c: Ctx, row: NoticeRow) {
  return {
    githubId: row.github_id,
    token: row.token,
    claimUrl: claimUrlFor(webOrigin(c), row.token),
    text: row.text,
    expiresAt: row.expires_at,
    grantTokens: row.grant_tokens,
    grantExpiresAt: row.grant_expires_at,
    createdAt: row.created_at,
    createdBy: row.created_by,
    deletedAt: row.deleted_at,
    seenAt: row.seen_at,
    seenCount: row.seen_count,
    lastSeenAt: row.last_seen_at,
    clickedAt: row.clicked_at,
    claimedAt: row.claimed_at,
    contact: row.contact_kind ? { kind: row.contact_kind, value: row.contact_value, at: row.contact_at } : null,
  };
}

/**
 * GET /v1/claim/:token (public; CORS for dl.new): the claim page's facts. Opening it sets
 * clickedAt, which also stops the notice in the tool. POST /v1/claim/:token {contact?}: applies
 * the notice's grant once (ENG-95's token top-up, id `claim:<token>`), keeps the contact, and
 * answers the same shape. 404 for an unknown, replaced or deleted token; POST refuses an expired
 * notice (410) and a blocked or suspended account (403). Per network: LIMITS.claimViewIp, claimIp.
 */
async function claim(c: Ctx, token: string, method: string): Promise<Response> {
  const origin = c.request.headers.get("origin");
  const origins = webOrigins(c);
  const cors = webCors(origin, origins);
  const reply = (response: Response): Response => {
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(cors)) headers.set(name, value);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  };
  if (method === "OPTIONS") return reply(new Response(null, { status: 204 }));
  if (method !== "GET" && method !== "POST") return reply(apiError(405, "method_not_allowed", "GET or POST /v1/claim/:token."));
  if (origin !== null && !origins.includes(origin)) return reply(apiError(403, "forbidden_origin", "Only dl.new can call this."));
  const retry = await limited(c, `claim:${method === "GET" ? "view" : "claim"}:ip:${c.ipNet}`, method === "GET" ? LIMITS.claimViewIp : LIMITS.claimIp);
  if (retry !== undefined) return reply(rateLimited(retry));
  const notFound = () => reply(apiError(404, "not_found", "This claim link isn't valid."));
  if (!CLAIM_TOKEN.test(token)) return notFound();
  const facts = await directory(c).claimFacts(token);
  if (!facts || facts.login === null) return notFound();
  const { notice } = facts;
  const githubId = notice.github_id;
  const now = c.now();
  const { config } = await runtime(c);
  const grantExpiresAt = notice.grant_expires_at ?? now + DEFAULT_CLAIM_GRANT_MS;
  const expired = notice.expires_at <= now || grantExpiresAt <= now;
  let claimedAt = notice.claimed_at;
  if (method === "GET") {
    if (notice.clicked_at === null) await directory(c).personalNoticeClicked(token, now);
    await account(c, githubId).stopPersonalNotice(token);
  } else {
    const body = (await readJson(c)) ?? {};
    const contact = parseContact(body.contact);
    if (contact === "invalid") return reply(apiError(400, "invalid_request", 'Send {} or {contact: {kind: "telegram" | "whatsapp" | "x", value: "at most 100 characters"}}.'));
    if (facts.status === "blocked") return reply(blockedError());
    if (facts.status !== "active") return reply(apiError(403, "suspended", "This account can't claim tokens now."));
    if (claimedAt === null && expired) return reply(apiError(410, "claim_expired", "This claim link has expired."));
    if (claimedAt === null) {
      // A notice grants REAL tokens (ENG-436): its row is their counted room, charged at each request's share.
      const countedPerReal = countedFactor(config.cachedTokenWeight);
      const grant = await account(c, githubId).grantTopup({ id: `claim:${token}`, tokens: notice.grant_tokens, createdAt: now, expiresAt: grantExpiresAt, model: DEEPSEEK_MODEL, real: { countedPerReal } });
      if (grant.created) {
        await directory(c).logTokenGrant(githubId, { id: `claim:${token.slice(0, 8)}`, realTokens: notice.grant_tokens, tokens: grant.tokens, expiresAt: new Date(grant.expiresAt).toISOString(), via: "claim" }, { githubId, login: facts.login, now });
      }
      claimedAt = now;
    }
    await directory(c).personalNoticeClaimed(token, now, contact);
    await account(c, githubId).stopPersonalNotice(token);
  }
  return reply(
    json({
      login: facts.login,
      avatarUrl: `https://github.com/${encodeURIComponent(facts.login)}.png?size=200`,
      tokensBurned: facts.tokensBurned,
      club: clubFor(facts.tokensBurned),
      grantTokens: notice.grant_tokens,
      claimed: claimedAt !== null,
      expired,
      referralUrl: facts.referralCode ? referralLink(config.referralLinkBase, facts.referralCode) : null,
    }),
  );
}

const HEAVY_ADMIN_REPORT_READS = new Set([
  "metrics",
  "providers",
  "provider-report.json",
  "customer-supplier-cost.json",
  "requests",
  "people",
  "people/plan-week",
  "spend",
  "cache-share",
  "tool-usage",
  "prompt-sizes",
  "uses",
  "moderation",
  "agents",
  "no-github",
  "dl-versions",
  "referrals",
  "allocator",
  "price-drift",
  "experiments/outcomes",
  "found-us",
  "try-keys",
  "request-finance",
  "routing-shadow",
  "agent-requests",
  "provider-inquiries",
  "low-cache/report",
]);
const HEAVY_ADMIN_REPORT_PREFIXES = ["funnel", "queries", "campaigns"];

/** ENG-1180: the heavy admin report reads that must not touch the Directory DO while adminReportsOff is on. */
export function isHeavyAdminReportRead(rest: string): boolean {
  // ENG-1231: the backfill's cursor page (funnel/rows) stays under the "funnel" prefix on purpose:
  // while adminReportsOff is on it answers 503 admin_reports_off and the backfill script stops.
  return HEAVY_ADMIN_REPORT_READS.has(rest) || HEAVY_ADMIN_REPORT_PREFIXES.some((prefix) => rest === prefix || rest.startsWith(`${prefix}/`));
}

/** ENG-1204: the HEARTBEAT DO's stub (one object, "heartbeat"), or undefined when unbound (tests). */
function heartbeatObject(c: Ctx): HeartbeatObject | undefined {
  return c.env.HEARTBEAT?.getByName(HEARTBEAT_OBJECT_NAME);
}

/**
 * ENG-1204: POST /admin/heartbeat, the 1-minute dl-test beat: {source, ts, checks:{name:passed},
 * bootId?, detail?}. Accepted with the dedicated HEARTBEAT_KEY secret (Authorization: Bearer, so
 * the beat still posts when the admin login on dl-test is down) or an admin session. 200 stored,
 * 429 a beat inside the 30 s floor (ignored, still a live box), 400 an invalid body. Any other
 * credential is refused with 401 AND counted as a refused beat (recordRefusedBeat) apart from the
 * beat: it never refreshes the silent clock or blocks real beats; the silent alert names the
 * refusals. Own per-network rate bucket.
 */
async function heartbeatBeat(c: Ctx): Promise<Response> {
  const now = c.now();
  const retry = await limited(c, `heartbeat:ip:${c.ipNet}`, LIMITS.adminHeartbeat);
  if (retry !== undefined) return rateLimited(retry);
  const beat = heartbeatObject(c);
  if (!beat) return apiError(503, "unavailable", "Heartbeat storage is not configured.");
  const key = (c.env.HEARTBEAT_KEY ?? "").trim();
  const presented = /^Bearer\s+(\S+)$/i.exec(c.request.headers.get("authorization") ?? "")?.[1] ?? (c.request.headers.get("x-heartbeat-key") ?? "").trim();
  let authorized = key.length > 0 && presented.length > 0 && timingSafeEqual(presented, key);
  if (!authorized) {
    const session = await adminSession(c);
    if (session && (session.via === "bearer" || sameOrigin(c))) authorized = true;
  }
  if (!authorized) {
    const reason = key.length === 0 ? "beat refused: HEARTBEAT_KEY is not set on the Worker" : presented.length === 0 ? "beat refused: no credential sent (401)" : "beat refused: wrong credential (401)";
    await beat.recordRefusedBeat({ at: now, reason });
    return apiError(401, "invalid_token", "Send Authorization: Bearer <heartbeat key> or sign in at /admin.");
  }
  const payload = parseHeartbeat(await readJson(c));
  if (!payload) return apiError(400, "invalid_request", "Send {source, ts, checks:{name:true|false}, bootId?, detail?}.");
  const stored = await beat.storeBeat({
    at: now,
    record: {
      source: payload.source,
      receivedAt: now,
      clientTs: payload.ts,
      ...(payload.bootId !== undefined ? { bootId: payload.bootId } : {}),
      checks: payload.checks,
      ...(payload.detail !== undefined ? { detail: payload.detail } : {}),
    },
  });
  return json({ ok: stored.accepted, ...(stored.previousReceivedAt !== undefined ? { previousReceivedAt: stored.previousReceivedAt } : {}) }, stored.accepted ? 200 : 429);
}

// ---- ENG-1210: public dl-test heartbeat freshness for the internal uptime dashboard ----
// GET /v1/health/dl-test (also HEAD). The dashboard's Uptime Kuma monitor runs on a box that
// must not hold an admin token, so it reads *only* how old the last accepted dl-test beat is:
// {fresh, ageSeconds, staleAfterSeconds} and 200 when fresh, 503 when there is no beat or the
// last accepted beat is HEARTBEAT_STALE_MS (4 min) old or older (the same boundary the watcher
// alerts on: silenceMs >= HEARTBEAT_STALE_MS). Never the beat's checks, detail, bootId, incident
// or refusals. A 503 status is what Uptime Kuma's "200 - Keyword" monitor turns into a down
// alert. The key is a dedicated Worker secret (DL_TEST_HEARTBEAT_READ_KEY, 32+ random bytes),
// constant-time compared; it is read from `Authorization: Bearer <key>` (or `x-dl-heartbeat-key`),
// never a query parameter: a key in the URL ends up in access logs (Ash, ENG-1210 review). When
// the secret is not set the route is 503 misconfigured, never open. Rate-limited on its own
// per-network bucket.
async function dlTestHeartbeatFreshness(c: Ctx): Promise<Response> {
  const expected = (c.env.DL_TEST_HEARTBEAT_READ_KEY ?? "").trim();
  if (expected.length === 0) return apiError(503, "misconfigured", "The dl-test heartbeat read key isn't configured.");
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.request.headers.get("authorization") ?? "")?.[1];
  const given = bearer ?? (c.request.headers.get("x-dl-heartbeat-key") ?? "").trim();
  if (given.length === 0 || !timingSafeEqual(given, expected)) return apiError(401, "unauthorized", "Send Authorization: Bearer <dl-test heartbeat read key>.");
  const retry = await limited(c, `dl-test-hb:ip:${c.ipNet}`, LIMITS.statusIp);
  if (retry !== undefined) return rateLimited(retry);
  const beat = heartbeatObject(c);
  const state = beat ? await beat.state() : {};
  const receivedAt = state.record?.receivedAt;
  const now = c.now();
  const ageMs = typeof receivedAt === "number" && Number.isFinite(receivedAt) ? now - receivedAt : undefined;
  const fresh = ageMs !== undefined && ageMs >= 0 && ageMs < HEARTBEAT_STALE_MS;
  const body = {
    fresh,
    ageSeconds: ageMs === undefined ? null : Math.max(0, Math.round(ageMs / 1000)),
    staleAfterSeconds: HEARTBEAT_STALE_MS / 1000,
  };
  const headers = { "cache-control": "no-store" };
  if (c.request.method === "HEAD") return new Response(null, { status: fresh ? 200 : 503, headers });
  return json(body, fresh ? 200 : 503, headers);
}

/** ENG-1131: GET /admin/rollup-usage.json, the light usage rollup from the VITALS DO only (never the Directory). */
async function adminRollupUsage(c: Ctx): Promise<Response> {
  const vitals = c.env.VITALS?.getByName(VITALS_OBJECT_NAME);
  if (!vitals) return apiError(503, "unavailable", "Rollup usage storage is not configured.");
  const usage = await vitals.rollupUsage();
  if (!usage) return apiError(503, "rollup_usage_unavailable", "The usage rollup has not been built yet.");
  return json(usage);
}

/** ENG-1164: GET /admin/rollup-errors.json, the light daily errors rollup from the VITALS DO only (never the Directory). */
async function adminRollupErrors(c: Ctx): Promise<Response> {
  const vitals = c.env.VITALS?.getByName(VITALS_OBJECT_NAME);
  if (!vitals) return apiError(503, "unavailable", "Rollup storage is not configured.");
  const errors = await vitals.rollupErrors();
  if (!errors) return apiError(503, "rollup_errors_unavailable", "The errors rollup has not been built yet.");
  return json(errors);
}

async function admin(c: Ctx, rest: string, method: string): Promise<Response> {
  // ENG-1204: the dl-test heartbeat beat has its own credential (HEARTBEAT_KEY secret, so it still
  // posts when the admin login on the box is down) or an admin session. A refused POST is only
  // counted (refused beats), never stored as the beat, so the silent alert cannot be suppressed
  // by an anonymous caller and names the refusals when there are 2 or more.
  if (rest === "heartbeat" && method === "POST") return heartbeatBeat(c);
  // ENG-410: admins only through the admin dashboard's browser session; a CLI or device token
  // (or any bearer) is never an admin credential.
  const session = await adminSession(c);
  if (!session) return apiError(401, "invalid_token", "Admins only: sign in at /admin.");
  // ENG-1066 (INS-2): a cookie-authenticated admin change must come from the dashboard's own page
  // (same-origin Origin or Sec-Fetch-Site). Bearer tokens from scripts carry no Origin and are exempt.
  if (session.via === "cookie" && method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && !sameOrigin(c)) {
    return apiError(403, "forbidden_origin", "Admin changes only from the dashboard itself.");
  }
  const identity: Identity = session;
  // ENG-1050: key the admin limiter per admin session so one busy admin script (all scripts
  // share one admin GitHub account) cannot 429 the monitors. Keep an account-wide ceiling as a
  // safety net; check the per-session bucket first. Bulk broadcasts and the monitor/watchdog
  // control calls (config, e2e shortcuts, internal flag) get their own buckets, so a scan
  // sharing the CLI session cannot 429 a broadcast dry run or a monitor either.
  const broadcast = rest === "emails/broadcast";
  const heartbeat = rest === "heartbeat" || rest.startsWith("heartbeat/");
  const control = !broadcast && (rest === "config" || rest.startsWith("e2e/") || rest === "synthetic-accounts/cleanup" || /^people\/[^/]+\/internal$/.test(rest));
  const prefix = broadcast ? "admin:broadcast" : heartbeat ? "admin:heartbeat" : control ? "admin:ctl" : "admin";
  const sessionKey = `${prefix}:sid:${session.sid}`;
  const accountKey = `${prefix}:gh:${identity.githubId}`;
  const retry = (await limited(c, sessionKey, heartbeat ? LIMITS.adminHeartbeat : LIMITS.apiPerson)) ?? (await limited(c, accountKey, LIMITS.adminAccount));
  if (retry !== undefined) return rateLimited(retry);
  const now = c.now();
  const { config, paused } = await runtime(c);
  if (config.adminReportsOff && method === "GET" && isHeavyAdminReportRead(rest)) return apiError(503, "admin_reports_off", "Admin reports are paused to protect user traffic. Settings (/admin/config) still work; reports come back when adminReportsOff is cleared.");
  const limits = limitsFor(config);
  const actor = { githubId: identity.githubId, login: identity.login, now };
  // Team plans (ENG-189): the team object and the manual set-up path in /admin.
  if (rest === "teams" || rest.startsWith("teams/")) return adminTeams(c, rest === "teams" ? "" : rest.slice("teams/".length), method, actor, config);
  // ENG-1230: the fraud classification ledger (read-only view: counts, recent changes, alerts).
  // Its one-off seed: POST /admin/fraud-levels/seed {accountId, level, reasons, setBy}.
  if (method === "POST" && rest === "fraud-levels/seed") {
    const { seedFraudLevelAdmin } = await import("./fraud-signals.js");
    return seedFraudLevelAdmin(c, (await readJson(c)) ?? {});
  }
  if (method === "GET" && rest === "fraud-levels") {
    const { fraudLevelsAdmin } = await import("./fraud-signals.js");
    const view = await fraudLevelsAdmin(c, c.url.searchParams.get("account"));
    if (!view) return apiError(503, "fraud_levels_unavailable", "The fraud ledger isn't available in this environment.");
    return json(view);
  }
  // ENG-1135: subscriptions held for payment review at their first paid invoice.
  if ((method === "GET" && rest === "payment-review") || (method === "POST" && rest === "payment-review/release")) {
    return paidAdmin(c, rest.endsWith("/release") ? "payment-review/release" : "payment-review", method);
  }
  // dl.new's paid plans: unclaimed payments, refunds (paid-web.ts).
  if (rest.startsWith("paid/")) return paidAdmin(c, rest.slice("paid/".length), method);
  // The cancellation follow-up's backfill (paid-web.ts): POST /admin/cancel-emails.
  if (rest === "cancel-emails") return adminCancelEmails(c, method, config);
  // End-to-end tests only (E2E_ALLOWLIST): a sign-in code without the inbox, and a plan without the card.
  if (rest === "e2e/login-code" || rest === "e2e/plan") return adminE2E(c, rest.slice("e2e/".length), method, config, now);
  // Personal in-tool notices with a claim page (personal-notice.ts, ENG-97).
  if (rest === "notice" || rest === "notices" || rest.startsWith("notice/")) return adminNotice(c, rest, method, actor);
  // ENG-514 slice 2: the uncapped-DeepSeek test's global stop-loss state, ledger view and the
  // manual rollback/end. Works with no chat request; the coordinator does the notifying.
  if (rest === "deepseek-test" || rest === "deepseek-test/rollback" || rest === "deepseek-test/end" || rest === "deepseek-test/activate") return adminDeepseekTest(c, rest, method, now, config);

  if (method === "GET" && rest === "emails/log") return adminEmailLog(c, config);
  if (method === "GET" && rest === "emails/stats") return adminEmailStats(c);
  // ENG-727: named read-only cross-account queries for agents (admin-queries.ts).
  if (rest === "queries" || rest.startsWith("queries/")) return adminQueries(c, rest === "queries" ? undefined : rest.slice("queries/".length), method, now, config);
  if (method === "GET" && rest === "metrics") return adminMetrics(c);
  if (rest === "request-finance") {
    // ENG-924: request_finance backfill progress: cursor, completion flag, retained row count,
    // last successful scheduled tick (UTC time, rows copied) and the safe failure signal (a count
    // and the last failure time, never a message). Aggregate-only and read-only.
    if (method !== "GET") return apiError(405, "method_not_allowed", "GET /admin/request-finance.");
    const status = await directory(c).requestFinanceStatus();
    return json({
      cursor: status.cursor,
      done: status.done,
      rows: status.rows,
      lastTick: status.lastTick ? { at: new Date(status.lastTick.at).toISOString(), copied: status.lastTick.copied } : null,
      errorCount: status.errorCount,
      lastErrorAt: status.lastErrorAt === null ? null : new Date(status.lastErrorAt).toISOString(),
    });
  }
  // ENG-609: sign-ups and paid subscriptions by campaign (first and last touch), full list, and
  // one campaign's last 7 days for the link's owner. Counts only, never an identity.
  if (rest === "campaigns" || rest.startsWith("campaigns/")) {
    if (method !== "GET") return apiError(405, "method_not_allowed", "GET /admin/campaigns or /admin/campaigns/<slug>.");
    return adminCampaigns(c, rest === "campaigns" ? undefined : rest.slice("campaigns/".length));
  }
  // How sign-ups without a campaign tag found dl: the referring site and their own answer.
  if (rest === "found-us") return method === "GET" ? adminFoundUs(c) : apiError(405, "method_not_allowed", "GET /admin/found-us.");
  if (method === "GET" && rest === "funnel") return adminFunnel(c);
  if (method === "GET" && rest === "funnel/trace") return adminFunnelTrace(c);
  if (method === "GET" && rest === "funnel/rows") return adminFunnelRows(c);
  if (rest === "analytics/request-days") {
    if (method !== "GET") return apiError(405, "method_not_allowed", "Use GET /v1/admin/analytics/request-days.");
    const input = parseRequestDays(c.url.searchParams, now);
    if (!input) return apiError(400, "invalid_request", "Use exactly one account=acct_... or subscription=sub_..., with from/to YYYY-MM-DD UTC (to exclusive): at most 31 completed days within the last 35 days.");
    const result = await directory(c).requestDays(input, now);
    if ("error" in result) {
      return result.error === "ambiguous_subscription"
        ? apiError(409, "ambiguous_subscription", "Subscription maps to multiple accounts.")
        : apiError(404, "not_found", "Account or claimed subscription not found.");
    }
    return json(result, 200, { "cache-control": "no-store" });
  }
  // ENG-1277: bounded per-account token totals (top N with internal flags, plus every-row and
  // non-admin totals) over whole UTC days from person_daily. Deliberately not in
  // HEAVY_ADMIN_REPORT_READS so it stays readable while adminReportsOff is on: at most 7 whole UTC days,
  // capped source rows, SQL aggregates inside the Directory, no raw-log scan, no account fanout.
  if (rest === "analytics/account-tokens") {
    if (method !== "GET") return apiError(405, "method_not_allowed", "Use GET /v1/admin/analytics/account-tokens.");
    const input = parseAccountTokens(c.url.searchParams, now);
    if (!input) return apiError(400, "invalid_request", "Use integer epoch ms since/until: since at a UTC day boundary, since < until <= now, at most 7 UTC days (until may split only today's UTC day), optional limit 1-50.");
    const result = await directory(c).accountTokenTotals(input, [...c.config.adminGithubIds], now);
    if ("error" in result) return apiError(413, "window_too_large", `More than ${ACCOUNT_TOKENS_MAX_ROWS} person_daily rows in this window; narrow it.`);
    return json(result, 200, { "cache-control": "no-store" });
  }
  if (rest === "analytics/funnel-r2") return adminAnalyticsFunnelR2(c, method, now);
  if (rest === "analytics/usage-day-backfill") return adminAnalyticsUsageDayBackfill(c, method, now);
  if (rest === "analytics/usage-day-cost-backfill") return adminAnalyticsUsageDayCostBackfill(c, method, now);
  if (rest === "analytics/block-backfill") return adminAnalyticsBlockBackfill(c, method, now);
  // ENG-1228: the Stripe customer -> acct_<base36> map from the Directory customers table only
  // (a few hundred rows; not a heavy report read, so it stays up while adminReportsOff is on).
  if (rest === "analytics/customer-map.json") {
    if (method !== "GET") return apiError(405, "method_not_allowed", "Use GET /admin/analytics/customer-map.json.");
    return json(await directory(c).analyticsCustomerMap(), 200, { "cache-control": "no-store" });
  }
  if (method === "GET" && rest === "experiments/outcomes") return adminExperimentOutcomes(c);
  if (method === "GET" && rest === "try-keys") return adminTryKeys(c);
  if (method === "GET" && rest === "referrals") {
    // ENG-477: referrals per UTC week in ?from=&to= (ISO dates, default the last 28 days), and the
    // latest rows for a hand check. Logins only. An 'ok' row is a sign-up that arrived on another
    // person's invite link or code.
    const parse = (name: string) => {
      const raw = c.url.searchParams.get(name);
      if (!raw) return undefined;
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : Number.NaN;
    };
    const to = parse("to") ?? now;
    const from = parse("from") ?? to - 28 * DAY_MS;
    const limitRaw = c.url.searchParams.get("limit");
    const limit = limitRaw === null ? 20 : Number(limitRaw);
    if (Number.isNaN(to) || Number.isNaN(from) || from >= to || to - from > 366 * DAY_MS || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return apiError(400, "invalid_request", "Use ?from=&to= ISO dates with from < to (at most 366 days), and ?limit=1 to 100.");
    }
    // ENG-695: the paid referrals whose free months were credited (or capped), with the latest.
    return json({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...(await directory(c).referralsReport({ from, to, recentLimit: limit })), freeMonths: await directory(c).referralMonthView() });
  }
  if (method === "GET" && rest === "status/uptime") {
    // The status page's uptime (status-probe.ts): each target's probes and how many worked, per
    // hour and day, over ?days= (1 to 90, default 90). Counts only.
    const raw = c.url.searchParams.get("days");
    const days = raw === null ? 90 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return apiError(400, "invalid_request", "Use ?days=1 to 90.");
    return json(uptimeJson(await statusUptime(c.env.STATUS, days, now), (await runtime(c)).config), 200, { "cache-control": "no-store" });
  }
  if (method === "POST" && rest === "status/void") {
    // Voids a window of status history (Ash's spec): the minute, hour and day rollups drop every
    // bucket the window touches (whole-bucket by design, status-object.ts #void), and the config
    // log records who, why and what went. {from, to} are epoch ms, at most 7 days apart; {dryRun}
    // counts only and logs nothing.
    const body = await readJson(c);
    if (!body) return apiError(400, "invalid_request", "Send {from, to, reason} with epoch ms from < to.");
    const { from, to } = body;
    if (!Number.isInteger(from) || !Number.isInteger(to)) return apiError(400, "invalid_request", "from and to must be epoch milliseconds (integers).");
    if ((from as number) >= (to as number)) return apiError(400, "invalid_request", "from must be before to.");
    if ((to as number) - (from as number) > 7 * DAY_MS) return apiError(400, "invalid_request", "from–to must be at most 7 days.");
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason === "") return apiError(400, "invalid_request", "reason must be a non-empty string.");
    if (reason.length > 500) return apiError(400, "invalid_request", "reason must be at most 500 characters.");
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return apiError(400, "invalid_request", "dryRun must be true or false.");
    const dryRun = body.dryRun === true;
    const deleted = await statusVoid(c.env.STATUS, from as number, to as number, dryRun);
    if (!dryRun) await directory(c).logStatusVoid({ from: from as number, to: to as number, reason, result: deleted }, actor);
    return json({ from, to, reason, dryRun, deleted, log: dryRun ? null : { key: "status_void" } }, 200);
  }
  if (method === "GET" && rest === "funnel/copies") return adminFunnelCopies(c);
  if (method === "GET" && rest === "funnel/checkout") return adminFunnelCheckout(c);
  if (method === "GET" && rest === "funnel/refused") return adminFunnelRefused(c);
  if (method === "GET" && rest === "funnel/free-capacity-full") return adminFunnelFreeCapacityFull(c);
  if (method === "GET" && rest === "no-github") {
    // "Don't have GitHub?" clicks per day and source over ?days= (1 to 366, default 30), and the answers.
    const raw = c.url.searchParams.get("days");
    const days = raw === null ? 30 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 366) return apiError(400, "invalid_request", "Use ?days=1 to 366.");
    const until = Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
    return json({ days, ...noGithubJson(await directory(c).noGithub({ from: until - days * DAY_MS, until })) });
  }
  if (method === "GET" && rest === "agents") {
    // Router tracking (agent-picks.ts): picks, usage, retention and paying people by coding agent over ?days= (1 to 366, default 30).
    const raw = c.url.searchParams.get("days");
    const days = raw === null ? 30 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 366) return apiError(400, "invalid_request", "Use ?days=1 to 366.");
    return json(await directory(c).agentsReport({ now, days, adminIds: [...c.config.adminGithubIds] }));
  }
  if (method === "GET" && rest === "dl-versions") {
    // ENG-594: each account active this UTC week and the dl version it last reported, so the stats
    // feed can show the share on 0.81+, 0.80 and older. Read-only, admins left out, no content.
    return json(await directory(c).dlVersionWeek({ now, adminIds: [...c.config.adminGithubIds] }));
  }
  if (method === "GET" && rest === "agent-requests") {
    // Coding agents people asked dl to support (agent-request.ts), newest first. User content.
    return json(agentRequestsJson(await directory(c).agentRequests()));
  }
  if (method === "GET" && rest === "provider-inquiries") {
    // dl.new/providers' inquiries (provider-inquiry.ts), newest first. User content.
    return json(providerInquiriesJson(await directory(c).providerInquiries()));
  }
  if (method === "GET" && rest === "providers") {
    // Each provider's credit (balance, used, left, this week, the probes' share) and the speed
    // probes over ?hours= (1 to 360, default 24), newest first. Admins only: amounts live here,
    // never in the public /v1/providers.
    // `usage`: per upstream and model over the last ?days= UTC days (1 to 60, default 2, today
    // included): requests, fresh, cached and output tokens, the cache hit rate and the credit.
    // ENG-1173: the view runs on the single Directory DO and cost 12.8–15.6s CPU per call; nine
    // calls in a burst on 28 Dec overloaded it (500/1101 on api.dl.new). The DO now reads at
    // most PROVIDERS_ADMIN_MAX_USAGE_DAYS (2) days for both usage and observed speed, and the
    // last PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS (24h) of probes, memoises the whole view for
    // PROVIDERS_ADMIN_CACHE_MS (60s), and two calls at once get one view (the second joins the
    // first). The answer reports the window read; longer observed windows come back with
    // ENG-1180 (reports off the hot DO).
    const raw = c.url.searchParams.get("hours");
    const hours = raw === null ? 24 : Number(raw);
    if (!Number.isInteger(hours) || hours < 1 || hours > 360) return apiError(400, "invalid_request", "Use ?hours=1 to 360.");
    const rawDays = c.url.searchParams.get("days");
    const days = rawDays === null ? 2 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > 60) return apiError(400, "invalid_request", "Use ?days=1 to 60.");
    const view = await providersAdminView(c, policyOf(c.config), hours, days);
    const readSince = view.since;
    return json({
      hours,
      days,
      since: new Date(readSince).toISOString(),
      usageDays: view.usageDays,
      providers: view.providers,
      usage: view.usage,
      probes: view.probes.map((probe) => ({ ...probe, at: new Date(probe.at).toISOString() })),
      routing: view.routing,
    });
  }
  if (method === "GET" && rest === "routing-shadow") {
    // ENG-815: the adaptive routing selector in shadow mode: rules and recent logged decisions
    // (never feeds routing). Admins only. ?limit= (1 to 500, default 120).
    const rawLimit = c.url.searchParams.get("limit");
    const limit = rawLimit === null ? 120 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return apiError(400, "invalid_request", "Use ?limit=1 to 500.");
    // The effective config from runtime(c) includes runtime overrides (adaptiveSelectorShadow is flipped there).
    return json(await directory(c).routingShadowAdmin(now, policyOf(config), limit));
  }
  if (method === "GET" && rest === "tool-usage") {
    // Which tools people use dl API keys in (tool-keys.ts): per tool, over ?days= (1 to 30,
    // default 7), requests, people and charged tokens, from the request log (so within its
    // retention). Names only, from the User-Agent; counts, no content.
    const raw = c.url.searchParams.get("days");
    const days = raw === null ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 30) return apiError(400, "invalid_request", "Use ?days=1 to 30.");
    return json({ days, tools: await directory(c).toolUsage(now - days * DAY_MS) });
  }
  if (method === "GET" && rest === "cache-share") {
    // Cached prompt tokens as a share of prompt tokens per coding agent, model, upstream and person,
    // from the request log: ?days= (1 to 30, default 7). Counts only, no content.
    const raw = c.url.searchParams.get("days");
    const days = raw === null ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 30) return apiError(400, "invalid_request", "Use ?days=1 to 30.");
    const since = now - days * DAY_MS;
    const report = await directory(c).cacheShare({ since, until: now, extraExcludedGithubIds: [...c.config.adminGithubIds] });
    return json({ days, ...report });
  }
  if (method === "GET" && rest === "requests") {
    // Rows of the raw request log (ENG-489): ?githubId=, ?since=&until= (epoch ms, default the last
    // hour, at most 31 days apart), ?harness= ("autopilot" selects the NULL-harness rows),
    // ?sessionKey=, ?limit= (1 to 1000, default 200) and ?cursor=<at:id> (the previous page's
    // nextCursor, keyset pagination on (at, id)). Newest first. Counts and routing only.
    const params = c.url.searchParams;
    const untilRaw = params.get("until");
    const sinceRaw = params.get("since");
    const until = untilRaw === null ? now : Number(untilRaw);
    const since = sinceRaw === null ? until - 3_600_000 : Number(sinceRaw);
    const limitRaw = params.get("limit");
    const limit = limitRaw === null ? 200 : Number(limitRaw);
    const githubIdRaw = params.get("githubId");
    const githubId = githubIdRaw === null ? undefined : Number(githubIdRaw);
    const harness = params.get("harness") ?? undefined;
    const sessionKey = params.get("sessionKey") ?? undefined;
    const cursorRaw = params.get("cursor");
    let cursor: { at: number; id: number } | undefined;
    if (cursorRaw !== null) {
      const match = /^([0-9]+):([0-9]+)$/.exec(cursorRaw);
      const at = match ? Number(match[1]) : NaN;
      const id = match ? Number(match[2]) : NaN;
      if (!match || !Number.isSafeInteger(at) || !Number.isSafeInteger(id)) {
        return apiError(400, "invalid_request", "Use ?cursor=<at:id> (returned as nextCursor).");
      }
      cursor = { at, id };
    }
    if (
      !Number.isSafeInteger(until) ||
      !Number.isSafeInteger(since) ||
      since >= until ||
      until - since > 31 * DAY_MS ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (githubId !== undefined && (!Number.isSafeInteger(githubId) || githubId <= 0)) ||
      harness === "" ||
      sessionKey === ""
    ) {
      return apiError(400, "invalid_request", "Use ?since=&until= epoch milliseconds (since < until, at most 31 days apart), ?githubId=, ?harness=, ?sessionKey=, ?limit=1 to 1000 and ?cursor=<at:id> (returned as nextCursor).");
    }
    const { rows, nextCursor } = await directory(c).requestsLog({
      ...(githubId !== undefined ? { githubId } : {}),
      since,
      until,
      ...(harness !== undefined ? { harness } : {}),
      ...(sessionKey !== undefined ? { sessionKey } : {}),
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    return json({ since: new Date(since).toISOString(), until: new Date(until).toISOString(), requests: rows, nextCursor });
  }
  if (method === "GET" && rest === "prompt-sizes") {
    // How big requests are per coding agent (harness), from the request log: ?days= (1 to 30, default 7),
    // so one call never loads the whole log (same cap as /admin/tool-usage). Prompt token counts only:
    // no content and no per-person rows; admins are out.
    const raw = c.url.searchParams.get("days");
    const days = raw === null ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 30) return apiError(400, "invalid_request", "Use ?days=1 to 30.");
    const since = now - days * DAY_MS;
    return json({ days, since: new Date(since).toISOString(), until: new Date(now).toISOString(), harnesses: await directory(c).promptSizes({ since, until: now }) });
  }
  if (method === "GET" && rest === "uses") {
    // Recent use descriptions: ?days= (1 to 90, default 7), ?risk= (none: all, the default; low:
    // low and high; high), ?githubId=, ?limit= (1 to 1000, default 200). Newest first.
    const params = c.url.searchParams;
    const days = params.get("days") === null ? 7 : Number(params.get("days"));
    const risk = params.get("risk") ?? "none";
    const limit = params.get("limit") === null ? 200 : Number(params.get("limit"));
    const githubId = params.get("githubId") === null ? undefined : Number(params.get("githubId"));
    if (!Number.isInteger(days) || days < 1 || days > USE_KEEP_DAYS || !isUseRisk(risk) || !Number.isInteger(limit) || limit < 1 || limit > 1000 || (githubId !== undefined && (!Number.isSafeInteger(githubId) || githubId <= 0))) {
      return apiError(400, "invalid_request", `Use ?days=1 to ${USE_KEEP_DAYS}, ?risk=none|low|high (that risk or worse), ?githubId= and ?limit=1 to 1000.`);
    }
    const rows = await directory(c).useDescriptions({ since: now - days * DAY_MS, minRisk: risk, limit, ...(githubId !== undefined ? { githubId } : {}) });
    return json({ days, risk, uses: rows.map((row) => ({ ...row, at: new Date(row.at).toISOString() })) });
  }
  if (method === "GET" && rest === "moderation") {
    // Automated moderation decisions: ?days= (1 to 90, default 7), ?verdict= (block, watch or
    // pass; all by default), ?limit= (1 to 1000, default 200). Newest first. No user content.
    const params = c.url.searchParams;
    const days = params.get("days") === null ? 7 : Number(params.get("days"));
    const verdict = params.get("verdict") || undefined;
    const limit = params.get("limit") === null ? 200 : Number(params.get("limit"));
    if (!Number.isInteger(days) || days < 1 || days > USE_KEEP_DAYS || (verdict !== undefined && !(MODERATION_VERDICTS as readonly string[]).includes(verdict)) || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return apiError(400, "invalid_request", `Use ?days=1 to ${USE_KEEP_DAYS}, ?verdict=block|watch|pass and ?limit=1 to 1000.`);
    }
    const rows = await directory(c).moderationDecisions({ since: now - days * DAY_MS, limit, ...(verdict ? { verdict: verdict as ModerationVerdict } : {}) });
    return json({
      days,
      verdict: verdict ?? null,
      decisions: rows.map((row) => ({ login: row.login, githubId: row.githubId, verdict: row.verdict, confidence: row.confidence, reason: row.reason, action: row.action, category: row.category, sessionId: row.sessionId, labelId: row.labelId, model: row.model, error: row.error, at: new Date(row.at).toISOString() })),
      // ENG-615: the accounts a provider keeps refusing, by login (no emails).
      providerRefusals: await directory(c).providerRefusalAccounts({ since: now - days * DAY_MS, limit: PROVIDER_REFUSAL_TOP_ACCOUNTS, adminIds: [...c.config.adminGithubIds] }),
    });
  }
  if (method === "GET" && rest === "customer-supplier-cost.json") {
    const sinceRaw = c.url.searchParams.get("since");
    const untilRaw = c.url.searchParams.get("until");
    const since = Number(sinceRaw);
    const until = Number(untilRaw);
    if (!sinceRaw?.trim() || !untilRaw?.trim() || !Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || since >= until || until - since > 60 * DAY_MS || until > now) {
      return apiError(400, "invalid_request", "Use integer epoch ms, 0 <= since < until <= now, window <= 60 days.");
    }
    const by = c.url.searchParams.get("by");
    if (by !== null && by !== "account") return apiError(400, "invalid_request", "Use ?by=account for per-account rows.");
    const githubIdRaw = c.url.searchParams.get("githubId");
    const githubId = githubIdRaw === null ? undefined : Number(githubIdRaw);
    if (githubIdRaw !== null && (!Number.isSafeInteger(githubId) || !(githubId! > 0))) return apiError(400, "invalid_request", "Use ?githubId=<positive integer>.");
    return json(await directory(c).customerSupplierCost({ since, until, adminIds: [...c.config.adminGithubIds], rawLogKeepDays: c.config.rawLogKeepDays, ...(by === "account" ? { by } : {}), ...(githubId !== undefined ? { githubId } : {}) }));
  }
  // ENG-1131: light usage rollup read (the VITALS DO only, never the Directory): the stats feed's
  // source while adminReportsOff is on. Deliberately not in HEAVY_ADMIN_REPORT_READS.
  if (method === "GET" && rest === "rollup-usage.json") {
    return adminRollupUsage(c);
  }
  // ENG-1164: light daily errors rollup read (the VITALS DO only, never the Directory), while
  // adminReportsOff is on. Deliberately not in HEAVY_ADMIN_REPORT_READS.
  if (method === "GET" && rest === "rollup-errors.json") {
    return adminRollupErrors(c);
  }
  // ENG-1197: light supplier-cost rollup read (supplier_cost_daily only, admins left out): per UTC
  // day and per upstream totals plus coverage (oldest kept day). Deliberately not in
  // HEAVY_ADMIN_REPORT_READS so the daily reconciliation can read it while adminReportsOff is on.
  if (method === "GET" && rest === "supplier-cost-daily.json") {
    const sinceRaw = c.url.searchParams.get("since");
    const untilRaw = c.url.searchParams.get("until");
    const since = Number(sinceRaw);
    const until = Number(untilRaw);
    if (!sinceRaw?.trim() || !untilRaw?.trim() || !Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || since >= until || until - since > 60 * DAY_MS || until > now) {
      return apiError(400, "invalid_request", "Use integer epoch ms, 0 <= since < until <= now, window <= 60 days.");
    }
    const { rows, coverage } = await directory(c).supplierCostDailyByUpstream({ since, until, adminIds: [...c.config.adminGithubIds] });
    const { days, totals } = summarizeSupplierCostDailyRows(rows);
    return json({
      since,
      until,
      sinceIso: new Date(since).toISOString(),
      untilIso: new Date(until).toISOString(),
      source: "supplier_cost_daily",
      basis: "recorded_supplier_ledger_not_vendor_invoice",
      adminsExcluded: true,
      days,
      totals,
      rows,
      coverage: { keepDays: coverage.keepDays, oldestDay: coverage.oldestDay, oldestDate: coverage.oldestDay === null ? null : coverage.oldestDay.slice(0, 10) },
    });
  }
  if (method === "GET" && rest === "price-drift") {
    // ENG-912: per upstream+model billed vs models.ts creditPrices over the last ?minutes= (1 to 1440, default 60).
    const minutesRaw = c.url.searchParams.get("minutes");
    const minutes = minutesRaw === null ? 60 : Number(minutesRaw);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return apiError(400, "invalid_request", "Use ?minutes=1 to 1440.");
    const since = now - minutes * 60_000;
    const checks = priceDriftChecks(await directory(c).priceDrift(since, now));
    return json({ minutes, since: new Date(since).toISOString(), until: new Date(now).toISOString(), threshold: PRICE_DRIFT_THRESHOLD, checks });
  }
  if (method === "GET" && rest === "provider-report.json") {
    // Per-upstream, per-week aggregates for a provider report. ?since= and ?until= are epoch ms,
    // required, integers, until > since. ENG-1161: the window read is clamped to at most 24h
    // ending at until (the same clamp as GET /admin/funnel, ENG-1156) — the report scans the
    // requests log, and a 60-day call held the Directory DO ~12s CPU and overloaded queued
    // requests. The response's since/until say what was actually read.
    const sinceRaw = c.url.searchParams.get("since");
    const untilRaw = c.url.searchParams.get("until");
    if (sinceRaw === null || untilRaw === null) return apiError(400, "invalid_request", "Use ?since=<ms>&until=<ms>.");
    const sinceReq = Number(sinceRaw);
    const until = Number(untilRaw);
    if (!Number.isInteger(sinceReq) || !Number.isInteger(until) || sinceReq >= until || until - sinceReq > 60 * DAY_MS) {
      return apiError(400, "invalid_request", "Use integer epoch ms, until > since, window <= 60 days.");
    }
    const since = Math.max(sinceReq, until - PROVIDER_REPORT_MAX_WINDOW_MS);
    const report = await directory(c).providerReport({ since, until, extraExcludedGithubIds: [...c.config.adminGithubIds] });
    return json({ since: new Date(since).toISOString(), until: new Date(until).toISOString(), weeks: report.weeks, providers: report.providers });
  }
  if (method === "GET" && rest === "allocator") {
    // Token allocator decisions and graces (allocator.ts): ?days= (1 to 90, default 7), ?limit=
    // (1 to 1000, default 200), newest first, and counts per UTC day. No content.
    const params = c.url.searchParams;
    const days = params.get("days") === null ? 7 : Number(params.get("days"));
    const limit = params.get("limit") === null ? 200 : Number(params.get("limit"));
    if (!Number.isInteger(days) || days < 1 || days > 90 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return apiError(400, "invalid_request", "Use ?days=1 to 90 and ?limit=1 to 1000.");
    }
    const report = await directory(c).allocatorReport({ since: now - days * DAY_MS, limit, days, now });
    return json({ days, allocator: config.allocator, decisions: report.decisions.map((row) => ({ ...row, at: new Date(row.at).toISOString() })), daily: report.daily });
  }
  if (method === "POST" && rest === "recheck-below-bar") {
    const body = (await readJson(c)) ?? {};
    return json(await recheckBelowBar(c, config, actor, body.includeAdminStarters === true));
  }
  if (method === "GET" && rest === "access-requests") {
    const pending = await directory(c).pendingAccessRequests(now);
    return json({ requests: pending.map((request) => ({ ...request, at: new Date(request.at).toISOString() })) });
  }
  const decide = /^access-requests\/(\d+)\/(grant|decline)$/.exec(rest);
  if (decide && method === "POST") {
    const body = (await readJson(c)) ?? {};
    const note = typeof body.note === "string" && body.note.trim() !== "" ? body.note.trim().slice(0, 300) : null;
    const usd = parseGrantUsd(body.usdPerWeek);
    if (usd === "invalid" || (usd !== undefined && typeof body.usdPerWeek !== "number")) return apiError(400, "invalid_request", GRANT_USD_USAGE);
    const result = await decideAccessRequest(c, config, Number(decide[1]), decide[2] as "grant" | "decline", note, actor, usd);
    return "code" in result ? failed(result) : json(result);
  }
  if (method === "POST" && rest === "emails/test") return adminTestEmail(c, identity.githubId);
  // ENG-485: prove the owner-alert transport without a payment. Admin-only; one message to
  // the configured owner inbox through the same binding and sender as the plan alerts.
  if (method === "POST" && rest === "owner-alerts/test") return adminOwnerAlertTest(c);
  // ENG-604: run the provider low-balance check now, bypassing the hourly window. Set a high
  // `providerLowBalance.fireworks` first to prove the post, then put the real threshold back.
  if (method === "POST" && rest === "provider-low-balance/check") return json({ checks: await runProviderLowBalance(c.env, c.fetch, c.now, true) });
  // ENG-986: run the burn-rate check now (the 10-minute cron runs it too), even with burnAlert off.
  if (method === "POST" && rest === "burn-alert/check") return json({ flagged: await runBurnAlert(c.env, c.fetch, () => now, true) });
  // ENG-1204: run the off-box dl-test heartbeat watcher now (the 2-minute cron runs it too),
  // regardless of HEARTBEAT_WATCH: this is how staging proves the alert and recovery lines.
  if (method === "POST" && rest === "heartbeat/check") return json(await runHeartbeatWatch({ ...c.env, staging: config.signinEmailCapture }, c.fetch, () => now));
  // ENG-1204: the last stored beat and the open heartbeat incident (for the dashboard and tests).
  if (method === "GET" && rest === "heartbeat") {
    const beat = heartbeatObject(c);
    return json(beat ? await beat.state() : {});
  }
  if (method === "GET" && rest === "emails/weekly-reset") return adminWeeklyResetPreview(c, config, identity.githubId);
  // Experiment C1: a dry run of the low-cache warning (sends nothing, records nothing).
  if (method === "GET" && rest === "emails/low-cache") return adminLowCachePreview(c, config);
  // ENG-665: run the low-cache warning now (sends, same claims and cooldown as the daily run).
  if (method === "POST" && rest === "low-cache/run") return json(await scheduledLowCache(c.env, config, c.fetch, c.now(), c.emailGapMs));
  // ENG-490: how the week's c1_low_cache emails did, per account, from the request log. Read-only.
  if (method === "GET" && rest === "low-cache/report") return adminLowCacheReport(c, now);
  if (method === "POST" && rest === "emails/broadcast") return adminBroadcast(c, config);
  if (method === "POST" && rest === "grant") {
    const body = (await readJson(c)) ?? {};
    const logins = body.logins;
    const usage = `Send {logins: ["octocat", ...]}: 1 to ${MAX_GRANT_LOGINS} GitHub usernames (a leading @ or a github.com URL is fine).`;
    if (!Array.isArray(logins) || logins.length === 0 || logins.length > MAX_GRANT_LOGINS || !logins.every((login) => typeof login === "string")) return apiError(400, "invalid_request", usage);
    const usd = parseGrantUsd(body.usdPerWeek);
    if (usd === "invalid" || (usd !== undefined && typeof body.usdPerWeek !== "number")) return apiError(400, "invalid_request", GRANT_USD_USAGE);
    const results = await grantLogins(c, config, logins.join("\n"), actor, usd);
    return "status" in results ? failed(results) : json({ results });
  }
  if (method === "GET" && rest === "spend") {
    const spend = await directory(c).spend(now);
    return json({
      ...spend,
      // ENG-980: the Free plan's weekly global pool (freePlanWeeklyUsdCap, free_plan_spend): the
      // per-account caps above are a different thing; this is what fills and refuses Free requests.
      // ENG-1148: the pool's daily dollar series (free_plan_spend_daily, kept without pruning), the
      // last FREE_PLAN_DAILY_DAYS UTC days up to and including today.
      freePlanPool: { ...(await directory(c).freePlanPool(now, policyOf(config))), daily: await directory(c).freePlanDaily(now, FREE_PLAN_DAILY_DAYS) },
      weekStart: new Date(spend.weekStart).toISOString(),
      resetsAt: new Date(spend.resetsAt).toISOString(),
      paid: { usd: spend.paidUsd, tokens: spend.paidTokens, requests: spend.paidRequests },
      // The service's own model calls this week (use descriptions): never a person's allowance or the caps.
      internal: { usd: spend.internalUsd, creditUsd: spend.internalCreditUsd, tokens: spend.internalTokens, requests: spend.internalRequests },
      upstream: {
        primary: config.primaryUpstream,
        serving: chooseUpstream(config.primaryUpstream, c.config) ?? "none",
        openaiConfigured: c.config.openaiApiKey !== undefined,
        luminalConfigured: c.config.luminalApiKey !== undefined,
      },
      openaiCredit: {
        balanceUsd: config.openaiCreditUsd,
        usedUsd: spend.openaiCreditUsedUsd,
        leftUsd: Math.max(0, Math.round((config.openaiCreditUsd - spend.openaiCreditUsedUsd) * 1e6) / 1e6),
        weekUsd: spend.openaiCreditWeekUsd,
        freeWeekUsd: spend.openaiFreeCreditWeekUsd,
        weeklyBudgetUsd: config.openaiWeeklyCreditUsd ?? null,
      },
      luminalCredit: {
        balanceUsd: config.luminalCreditUsd,
        usedUsd: spend.creditUsedUsd,
        leftUsd: Math.max(0, Math.round((config.luminalCreditUsd - spend.creditUsedUsd) * 1e6) / 1e6),
        weekUsd: spend.creditWeekUsd,
        freeWeekUsd: spend.freeCreditWeekUsd,
        weeklyBudgetUsd: config.luminalWeeklyCreditUsd ?? null,
      },
      caps: {
        globalWeeklyUsd: config.globalWeeklyUsdCap ?? null,
        globalTotalUsd: config.globalTotalUsdCap ?? null,
        // The per-person weekly budgets of a Full account: GPT-6 (every GPT-6 model) and DeepSeek.
        perPersonWeeklyUsd: config.perPersonWeeklyUsdCap ?? null,
        deepseekWeeklyUsd: config.deepseekWeeklyUsdCap ?? null,
        weeklyTokens: config.weeklyTokens,
      },
      // ENG-317: the weekly real-token guard and each standard plan's DeepSeek cap, with the
      // plan-mix cost it is checked against (a price change that moves it shows here first).
      // ENG-631: the per-plan mode overrides (empty: every plan runs costGuard).
      costGuard: config.planCostGuard,
      costGuardByPlan: config.planCostGuardByPlan,
      plans: STANDARD_PLANS.map((plan) => ({ plan, priceUsdPerMonth: PLANS[plan].priceUsd, ...planCostAtWorstRoute(plan, config, c.now()) })),
      paused,
      pausedByEnv: c.config.paused,
    });
  }
  if (method === "POST" && (rest === "pause" || rest === "unpause")) {
    if (await directory(c).setPaused(rest === "pause", actor)) await alert(c, [pauseAlert(rest === "pause", identity.login)]);
    bustRuntimeCache(c);
    return json({ paused: c.config.paused || rest === "pause", pausedByEnv: c.config.paused });
  }
  if (method === "GET" && rest === "email-capture") return adminEmailCapture(c, config, now);
  if (rest === "config") {
    if (method === "POST") {
      const body = await readJson(c);
      if (!body) return apiError(400, "invalid_request", "Send a JSON object of settings, e.g. {\"weeklyTokens\": 60000000}.");
      // ENG-385: `force` and `autoLift` are controls, not settings; keep them out of the parser.
      const { force: forceRaw, autoLift: autoLiftRaw, ...settings } = body;
      const parsed = parseSettingsUpdate(settings);
      if ("error" in parsed) return apiError(400, "invalid_request", parsed.error);
      // `force: true` is the explicit "route this share now, canary or not": it records the force
      // routing reads (percent.force.<provider>.<key>) and is logged as an automatic change.
      const forced = forceRaw === true;
      // ENG-588: a manual pause may not take a model's last upstream away either. Every upstream
      // paused in this same request counts as gone, so pausing two at once is caught too. An
      // operator who means it says `"force": true`.
      const pausing = new Set(parsed.changes.filter((change) => change.key.startsWith("providerStatus.") && change.value === "paused").map((change) => change.key.slice("providerStatus.".length)));
      if (pausing.size > 0 && !forced) {
        const state = await runtime(c);
        const dark = [...pausing]
          .map((upstream) => ({ upstream, models: modelsLeftDarkByRoute(state.config, state.providerSpend, upstream, pausing).map((model) => model.name) }))
          .filter((entry) => entry.models.length > 0);
        if (dark.length > 0) {
          const list = dark.map((entry) => `${entry.upstream} is the last upstream for ${entry.models.join(", ")}`).join("; ");
          return apiError(409, "last_upstream", `Not paused: ${list}. Send {"force": true} with the setting to pause anyway.`, { lastUpstream: dark });
        }
      }
      // ENG-385: a share above the canary is stored as sent but routes at 10 until the upstream has served in the last 24h or is forced; say so in the reply.
      const canaryCapped = forced ? [] : parsed.changes.filter((change) => change.key.startsWith("firstChoicePercent.") && typeof change.value === "number" && change.value > FIRST_CHOICE_CANARY_PERCENT).map((change) => change.key);
      let changes = parsed.changes;
      if (forced) {
        changes = [
          ...changes,
          ...changes.filter((change) => change.key.startsWith("firstChoicePercent.")).map((change) => ({ key: `percent.force.${change.key.slice("firstChoicePercent.".length)}` as RuntimeKey, value: true })),
        ];
      }
      await directory(c).updateOverrides(changes, forced ? { ...actor, login: "auto: first-choice share forced" } : actor);
      // ENG-1180: the new overrides apply from the next request, not after the runtime cache expires.
      bustRuntimeCache(c);
      // ENG-385: a manual "on" with autoLift clears the auto-pause for every model the provider serves.
      const lifted: string[] = [];
      if (autoLiftRaw === true) {
        for (const change of changes) {
          if (!change.key.startsWith("providerStatus.") || change.value !== "on") continue;
          const upstream = change.key.slice("providerStatus.".length);
          for (const model of FREE_MODELS) {
            if (!upstreamsOf(model).some((entry) => entry.provider === upstream)) continue;
            if (await directory(c).liftAutoPause(upstream, model.id, now)) lifted.push(`${upstream}|${model.id}`);
          }
        }
      }
      return adminConfigView(c, { ...(canaryCapped.length > 0 ? { canaryCapped } : {}), ...(lifted.length > 0 ? { lifted } : {}) });
    }
    if (method === "GET") return adminConfigView(c);
  }
  if (rest === "queue" && method === "GET") {
    const queue = await directory(c).queueView(now, policyOf(c.config));
    return json({
      waiting: queue.waiting.map((person) => ({ ...person, queuedAt: new Date(person.queuedAt).toISOString() })),
      runs: queue.runs.map((run) => ({ ...run, weekStart: isoDay(run.weekStart), ranAt: new Date(run.ranAt).toISOString() })),
      forecast: { ...queue.forecast, room: queue.forecast.room === Number.MAX_SAFE_INTEGER ? null : queue.forecast.room },
    });
  }
  if (rest === "queue/admit" && method === "POST") {
    const body = (await readJson(c)) ?? {};
    const count = Number(body.count);
    if (!Number.isInteger(count) || count < 1 || count > 10_000) return apiError(400, "invalid_request", "Send {count}: 1 to 10000 people to let in now, front of the line first.");
    return json({ admitted: await directory(c).admitFromQueue(count, now, policyOf(c.config)) });
  }
  if (rest === "invites") {
    if (method === "GET") return json({ invites: await directory(c).listInvites() });
    if (method === "POST") {
      const body = (await readJson(c)) ?? {};
      const count = body.count === undefined ? 1 : Number(body.count);
      if (!Number.isInteger(count) || count < 1 || count > 100) return apiError(400, "invalid_request", "count must be 1 to 100.");
      const note = typeof body.note === "string" ? body.note.slice(0, 200) : null;
      return json({ invites: await directory(c).createInvites({ count, note, createdBy: identity.githubId, now }) }, 201);
    }
  }
  if (rest === "event-codes") {
    if (method === "GET") return json({ eventCodes: (await directory(c).listEventCodes(now)).map(eventCodeView) });
    if (method === "POST") {
      const input = parseEventCodeInput((await readJson(c)) ?? {});
      if ("error" in input) return apiError(400, "invalid_request", input.error);
      const made = await directory(c).createEventCode({ ...input, createdBy: identity.githubId, now });
      return json({ id: made.id, code: made.code, maxUses: input.maxUses, full: input.full, note: input.note, expiresAt: new Date(made.expiresAt).toISOString() }, 201);
    }
  }
  const endEvent = /^event-codes\/(\d+)\/end$/.exec(rest);
  if (endEvent && method === "POST") {
    if (!(await directory(c).endEventCode(Number(endEvent[1]), now))) return apiError(404, "not_found", "No such event code, or it already ended.");
    return json({ ended: true });
  }
  if (method === "POST" && rest === "internal-accounts") return ensureInternalAccount(c, (await readJson(c)) ?? {}, actor);
  if (rest === "synthetic-accounts/cleanup") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/synthetic-accounts/cleanup.");
    const body = (await readJson(c)) ?? {};
    if (body.keepEmails !== undefined && (!Array.isArray(body.keepEmails) || !body.keepEmails.every((email) => typeof email === "string"))) {
      return apiError(400, "invalid_request", "keepEmails must be an array of strings.");
    }
    if (body.exclude !== undefined && (!Array.isArray(body.exclude) || !body.exclude.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0))) {
      return apiError(400, "invalid_request", "exclude must be an array of account numbers.");
    }
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return apiError(400, "invalid_request", "dryRun must be a boolean.");
    const limit = body.limit === undefined ? 25 : body.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) return apiError(400, "invalid_request", "limit must be an integer from 1 to 50.");
    const keepEmails = (body.keepEmails as string[] | undefined) ?? [];
    const excluded = new Set<number>((body.exclude as number[] | undefined) ?? []);
    const all = await directory(c).syntheticAccountsToClean({ now, keepEmails });
    // Accounts excluded by the caller (ones that already failed this run) are not retried or
    // counted in remaining, so persistent failures cannot block newer accounts in the batch.
    const candidates = all.filter((row) => !excluded.has(row.account));
    const slice = candidates.slice(0, limit);
    const base = { olderThanDays: SYNTHETIC_ACCOUNT_RETENTION_DAYS, eligible: all.length, attempted: slice.length, remaining: candidates.length - slice.length };
    if (body.dryRun === true) {
      return json({ ...base, deleted: 0, accounts: [], failures: [], dryRun: true });
    }
    const deletedIds: number[] = [];
    const failures: Array<{ account: number; status: number; code: string }> = [];
    for (const row of slice) {
      const response = await deletePerson(c, row.account, { confirmLogin: row.login }, actor, false, keepEmails);
      if (response.ok) {
        deletedIds.push(row.account);
      } else {
        let code = "";
        try {
          const parsed = (await response.clone().json()) as { error?: { code?: unknown } };
          if (typeof parsed?.error?.code === "string") code = parsed.error.code;
        } catch {}
        failures.push({ account: row.account, status: response.status, code });
      }
    }
    return json({ ...base, deleted: deletedIds.length, accounts: deletedIds, failures });
  }
  if (method === "POST" && rest === "reset-week") {
    const body = (await readJson(c)) ?? {};
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return apiError(400, "invalid_request", "Send {dryRun: true} to count first, or {} to reset.");
    return json(await resetWeek(c, now, body.dryRun === true));
  }
  if (method === "GET" && rest === "people") {
    const levelFilter = c.url.searchParams.get("level");
    const sharedOnly = c.url.searchParams.get("shared") === "1";
    const page = peoplePage(c.url.searchParams);
    if ("error" in page) return apiError(400, "invalid_request", page.error);
    // The Directory's per-person data in a few whole-table reads, not one call per person.
    const people = await directory(c).listPeople();
    const [caps, networks, sessions, trialBonus, harnessUsage, uses, allocatorStates, trusts] = await Promise.all([
      directory(c).personalCaps(),
      directory(c).networkCounts(),
      directory(c).weekSessions(now),
      directory(c).trialBonuses(policyOf(config)),
      directory(c).weekHarnessUsage(now),
      directory(c).useSummaries(weekStart(now)),
      directory(c).allocatorStates(),
      directory(c).gpt6TrustAll({ now, adminIds: [...c.config.adminGithubIds] }),
    ]);
    const checks = peopleChecks(people, config, now, await directory(c).eventCodeSignups());
    // Filter and page before any account call, so a page costs one account call per person on it.
    // ENG-727 (Amos): look one account up by login or acct_ id instead of paging everyone.
    const loginFilter = c.url.searchParams.get("login");
    const acctFilter = c.url.searchParams.get("acct_id");
    let acctNumber: number | undefined;
    if (acctFilter !== null && acctFilter !== "") {
      acctNumber = parseAccountId(acctFilter.trim());
      if (acctNumber === undefined) return apiError(400, "invalid_request", "acct_id must be an account id like acct_d3nvsorv85 (GET /admin/people?acct_id=acct_...).");
    }
    const loginKey = loginFilter === null ? "" : loginFilter.trim().replace(/^@/, "").toLowerCase();
    const ordered = people
      .filter((person) => (levelFilter === null || person.level === levelFilter) && (!sharedOnly || (networks.get(person.github_id) ?? 0) > 1))
      .filter((person) => (loginKey === "" || person.login.toLowerCase() === loginKey) && (acctNumber === undefined || person.github_id === acctNumber))
      .sort((a, b) => a.admitted_at - b.admitted_at || a.github_id - b.github_id);
    const from = page.after === undefined ? 0 : ordered.findIndex((person) => peopleCursor(person) > page.after!);
    const slice = from < 0 ? [] : page.limit === undefined ? ordered.slice(from) : ordered.slice(from, from + page.limit);
    const last = slice.at(-1);
    const nextCursor = page.limit !== undefined && last !== undefined && from + slice.length < ordered.length ? peopleCursor(last) : null;
    // One account call per person (allowance and key count together), at most ADMIN_PEOPLE_CONCURRENCY at once:
    // hundreds of Durable Object calls started together drop connections (Cloudflare error 1101).
    const rows = await mapLimited(slice, ADMIN_PEOPLE_CONCURRENCY, async (person) => {
      const trial = onTrial(config, person.github_id, person.admitted_at);
      // As the person's own requests get it: the level, then the token allocator (its start grant,
      // the step reached and this week's grace). Referral bonuses aren't counted here.
      const levelLimitsNow = limitsFor(config, 0, person.level, person.batch_flag === 1, trial, trialBonus.get(person.github_id));
      const limits = allocated(config, levelLimitsNow, person.github_id, { blocked: person.status === "blocked", bonusTokens: 0, allocator: allocatorStates.get(person.github_id) ?? null }, now);
      const { allowance, serverKeys, toolKeys } = await account(c, person.github_id).adminSummary(now, limits);
      return {
        githubId: person.github_id,
        login: person.login,
        status: person.status,
        isAdmin: c.config.adminGithubIds.has(person.github_id),
        admittedAt: new Date(person.admitted_at).toISOString(),
        admittedVia: person.admitted_via,
        // "trial": admitted at or after the trial cutoff, held to the one-time trial on the free plan;
        // "grandfathered": the weekly free allowance as before (everyone, while the trial is off).
        access: trial ? "trial" : "grandfathered",
        trial: trialView(allowance),
        level: person.level,
        levelReason: person.level_reason,
        // On the `freeForever` list: free tokens never end for them (moderation, caps and blocks still apply).
        freeForever: config.freeForever.includes(person.github_id),
        signals: {
          accountAgeDays: person.account_age_days,
          publicRepos: person.public_repos,
          followers: person.followers,
          contributions: person.contributions,
          restrictedContributions: person.restricted_contributions,
          githubCreatedDay: person.github_created_day === null ? null : isoDay(person.github_created_day * DAY_MS),
          activeWeeks: person.active_weeks,
          outsideContributions: person.outside_contributions,
          oldestRepoCreatedAt: person.oldest_repo_at === null ? null : new Date(person.oldest_repo_at).toISOString(),
          social: person.social,
          checkedAt: person.signals_at === null ? null : new Date(person.signals_at).toISOString(),
        },
        // Which checks the stored signals pass under today's settings: why someone is Starter.
        checks: checks.get(person.github_id),
        // The contact email from the sign-in step, and whether they asked for product updates.
        contact: { address: person.email ?? null, updates: person.email_updates === null ? null : person.email_updates === 1, stopped: person.email_stop === 1 },
        // ENG-697: the optional "How did you hear about dl?" answer ("skipped" when passed).
        heardFrom: person.heard_from ?? null,
        heardFromText: person.heard_from_text ?? null,
        heardFromAt: person.heard_from_at === null ? null : new Date(person.heard_from_at).toISOString(),
        // ENG-88: where the sign-up came from (utm_source, referring host or "direct") and the utm_campaign.
        signupSource: person.signup_source ?? null,
        signupCampaign: person.signup_campaign ?? null,
        networks: networks.get(person.github_id) ?? 0,
        allowance: allowanceView(allowance),
        // An admin's own weekly caps for this person (a grant, or POST /admin/people/:id/grant); null: the level's.
        personalCap: caps.get(person.github_id) ?? null,
        serverKeys,
        toolKeys,
        // Distinct dl sessions (from Autopilot's session events) since Monday 00:00 UTC.
        dlSessionsThisWeek: sessions.get(person.github_id) ?? 0,
        // Requests and charged tokens from other tools through dl (`dl claude`, `dl opencode`) since Monday 00:00 UTC.
        otherHarnessThisWeek: harnessUsage.get(person.github_id) ?? { requests: 0, tokens: 0 },
        // The automated description of their latest described session (use-description.ts), and
        // the worst safety label since Monday 00:00 UTC (null: nothing described this week).
        use: uses.get(person.github_id)?.use ?? null,
        useAt: uses.has(person.github_id) ? new Date(uses.get(person.github_id)!.at).toISOString() : null,
        worstRiskThisWeek: uses.get(person.github_id)?.worstRisk ?? null,
        // Whether GPT-6's trust gate (gpt6-trust.ts) would serve them now, and why (worked out fresh, not the hour's cache).
        gpt6Trusted: trusts.get(person.github_id)?.trusted ?? false,
        gpt6TrustReasons: trusts.get(person.github_id)?.reasons ?? ["unknown"],
      };
    });
    // Without `limit`, everyone (as before) and `nextCursor: null`; with it, pass `nextCursor` back as `cursor`.
    return json({ people: rows, nextCursor, total: ordered.length });
  }

  if (method === "GET" && rest === "people/plan-week") {
    // ENG-477: every account's plan, this week's real tokens and whether it reached a weekly cap,
    // for the stats feed. One account call per person, counts only, no emails.
    const raw = c.url.searchParams.get("limit");
    // Everyone by default (1,130 accounts today): a cap below that would silently drop the oldest.
    const limit = raw === null ? 5000 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) return apiError(400, "invalid_request", "Use ?limit=1 to 5000.");
    const people = (await directory(c).listPeople()).sort((a, b) => a.admitted_at - b.admitted_at || a.github_id - b.github_id);
    const slice = people.slice(0, limit);
    const rows = await mapLimited(slice, ADMIN_PEOPLE_CONCURRENCY, async (person) => {
      const usage = await account(c, person.github_id).weekUsageSummary(now, config);
      return { githubId: person.github_id, login: person.login, isAdmin: c.config.adminGithubIds.has(person.github_id), ...usage };
    });
    const capHits = await directory(c).capHitHistory({
      now,
      adminIds: [...c.config.adminGithubIds],
      limits: {
        weeklyTokens: config.weeklyTokens,
        weeklyUsd: config.perPersonWeeklyUsdCap ?? null,
        levels: { basicTokens: config.basicWeeklyTokens, basicUsd: config.basicWeeklyUsdCap ?? null, starterTokens: config.starterWeeklyTokens, starterUsd: config.starterWeeklyUsdCap ?? null },
      },
    });
    return json({
      people: rows,
      total: people.length,
      capHits: capHits.map((week) => ({ weekStart: isoDay(week.weekStart), cappedFree: week.cappedFree, cappedPaid: week.cappedPaid })),
    });
  }

  // ENG-340: GET /admin/account?id=acct_... (read-only, admins only). Returns the planUsageView
  // payload from planUsageFor (the same numbers dl.new/usage shows), plus the last 50 requests
  // (time, harness, model, upstream provider, status, counted tokens). Metadata only, never
  // content or prompts. Keyed by acct_ id so card-only accounts (no GitHub id) work too.
  if (rest === "account") {
    if (method !== "GET") return apiError(405, "method_not_allowed", "GET /admin/account?id=acct_... only.");
    const raw = c.url.searchParams.get("id");
    const accountNumber = raw === null ? undefined : parseAccountId(raw.trim());
    if (accountNumber === undefined) return apiError(400, "invalid_request", "Send ?id=acct_... (an account id like acct_d3nvsorv85).");
    // Recompute runtime() with this account as the caller so per-account overrides apply the same
    // way the account's own request does (admin() already called runtime(c) for the admin caller).
    c.callerId = accountNumber;
    c.runtimeState = undefined;
    const [usage, requests] = await Promise.all([
      planUsageFor(c, accountNumber, now),
      directory(c).accountRequests(accountNumber, ADMIN_ACCOUNT_REQUEST_LIMIT),
    ]);
    return json({ accountId: accountIdOf(accountNumber), usage, requests });
  }

  // GET /admin/people/:id/meters (read-only): one account's own plan meter this week, as its
  // dashboard reads it: the plan, each model's counted tokens against its limit (and the
  // trial-counted share), and the per-model rows the meter keeps. `?at=<ISO>` reads an earlier
  // week (this week and the four before it are kept). Paid accounts created at Checkout have no
  // GitHub id, so this is the only admin view of their meter.
  // ENG-1009: an admin route that addresses one person takes either the numeric account id or
  // the public acct_<base36> id, and every response still reports the numeric githubId.
  const PERSON_ID = String.raw`(?:\d+|acct_[0-9a-z]{1,11})`;
  const personNumber = (segment: string): number => (/^\d+$/.test(segment) ? Number(segment) : (parseAccountId(segment) ?? Number.NaN));
  const metersFor = new RegExp(`^people/(${PERSON_ID})/meters$`).exec(rest);
  if (metersFor) {
    if (method !== "GET") return apiError(405, "method_not_allowed", "GET /admin/people/:id/meters.");
    const githubId = personNumber(metersFor[1]!);
    const atParam = new URL(c.request.url).searchParams.get("at");
    const at = atParam ? Date.parse(atParam) : c.now();
    if (!Number.isFinite(at)) return apiError(400, "invalid_request", "at must be an ISO date.");
    const person = account(c, githubId);
    const gate = await runtime(c);
    const [state, meters] = await Promise.all([person.planState(c.now(), PLAN_METER_MODELS, gate.config), person.meters(c.now(), at)]);
    // ENG-882: this admin meter view keeps its original shape (no `budget`): it can read an
    // earlier ?at= week and does not apply the trial/stacked guards the usage endpoints do.
    const { budget: _budget, ...usage } = planUsageView({ state, meters, config: gate.config, bonus: { granted: false, fullyClaimed: false }, currentWeek: weekStart(at) === weekStart(c.now()), now: at });
    return json({ githubId, state, meters, usage });
  }

  // DELETE /admin/people/:githubId/grants/:grantId (ENG-141): removes one token grant, the undo
  // for a mistaken one. Grants only: the DB stores each as `grant:` + id, while the grant route
  // answers with the bare id, so a bare id is prefixed here (never falling back to the raw form).
  // Old top-ups, referral and claim rows are not grants and are never removed by this route, and
  // neither is a paid dollar top-up (the DB delete refuses any row with dollars). A grant is never
  // removed without its audit line: if that cannot be written, the row is put back.
  const revokeGrant = new RegExp(`^people/(${PERSON_ID})/grants/(.+)$`).exec(rest);
  if (revokeGrant) {
    if (method !== "DELETE") return apiError(405, "method_not_allowed", "DELETE /admin/people/:githubId/grants/:grantId.");
    const githubId = personNumber(revokeGrant[1]!);
    let segment: string;
    try {
      segment = decodeURIComponent(revokeGrant[2]!).trim();
    } catch (error) {
      if (error instanceof URIError) return apiError(400, "invalid_request", "The grant id in the path is not valid percent-encoding.");
      throw error;
    }
    const grantId = segment.startsWith("grant:") ? segment : `grant:${segment}`;
    const person = await directory(c).getPerson(githubId);
    if (!person) return apiError(404, "not_found", "No such person.");
    const removed = await account(c, githubId).revokeGrant(grantId);
    if (!removed) return apiError(404, "not_found", `No grant ${JSON.stringify(grantId)} for GitHub id ${githubId}. Check GET /admin/people/${githubId}.`);
    const left = Math.max(0, removed.tokens - removed.used);
    const revoked = { id: grantId, model: removed.model, tokens: removed.tokens, used: removed.used, left, expiresAt: new Date(removed.expires_at).toISOString() };
    // Never remove a grant without its audit line: the person row can be gone by now (raced away
    // after the check above), so put the deleted row back and answer as if there were no person.
    if (!(await directory(c).logGrantRevoked(githubId, revoked, actor))) {
      await account(c, githubId).restoreGrant(removed);
      return apiError(404, "not_found", "No such person.");
    }
    return json({ githubId, revoked });
  }

  const match = new RegExp(`^people/(${PERSON_ID})(?:/(suspend|unsuspend|block|unblock|grant|revoke-tokens|level|credit-tokens|plan|kept-plan|reset-week|delete|reset|internal))?$`).exec(rest);
  if (match) {
    const githubId = personNumber(match[1]!);
    const action = match[2];
    if (!action && method === "GET") {
      const detail = await directory(c).personDetail(githubId, now);
      if (!detail) return apiError(404, "not_found", "No such person.");
      const own = await personLimits(c, config, githubId, now);
      const allowance = await account(c, githubId).allowance(now, own.limits);
      const personalCap = (await directory(c).personalCaps()).get(githubId) ?? null;
      // The person's invite link and how many referral rewards have paid out to them (ENG-99).
      const referral = detail.referral as { code: string; joined: number; rewards: number };
      return json({
        ...detail,
        referral: { ...referral, link: referralLink(config.referralLinkBase, referral.code), rewardMax: config.referralRewardMax },
        level: own.level,
        freeForever: config.freeForever.includes(githubId),
        access: own.limits.trialTokens !== undefined ? "trial" : "grandfathered",
        trial: trialView(allowance),
        allowance: allowanceView(allowance),
        personalCap,
        // An admin's token grants (and any old top-up) with tokens left, and when each expires.
        tokenGrants: (await account(c, githubId).tokenGrants(now)).map((grant) => ({
          id: grant.id,
          model: grant.model,
          tokens: grant.tokens,
          used: grant.used,
          left: grant.left,
          createdAt: new Date(grant.createdAt).toISOString(),
          expiresAt: new Date(grant.expiresAt).toISOString(),
        })),
        serverKeys: await account(c, githubId).keyCount("server"),
        toolKeys: await account(c, githubId).keyCount("tool"),
      });
    }
    // What the person's plan meters say now, and what a DeepSeek request would get (ENG-428).
    if (action === "plan" && method === "GET") return adminPersonPlan(c, githubId, config, await runtime(c), now);
    if (action === "revoke-tokens" && method === "POST") {
      // Ends every sign-in session and deletes every server key; the person can sign in again.
      if (!(await directory(c).getPerson(githubId))) return apiError(404, "not_found", "No such person.");
      return json({ githubId, ...(await revokeTokens(c, githubId, now)) });
    }
    if ((action === "delete" || action === "reset") && method === "POST") return deletePerson(c, githubId, (await readJson(c)) ?? {}, actor, action === "reset");
    // POST /admin/people/:githubId/internal {name}: flags an account that already exists as an
    // internal service account (internal-accounts.ts), by name. Internal means unmetered and
    // excluded from the stats (funnel-events.ts), so this is for our own test accounts only, never
    // for a real user. 201 when this call made the row, 200 when it was already there; 404 for no
    // such person, 409 when the name belongs to another account (it never renames).
    if (action === "internal" && method === "POST") {
      const body = (await readJson(c)) ?? {};
      const name = internalAccountName(body.name);
      if (!name) return apiError(400, "invalid_request", `Send {name}: 1 to ${INTERNAL_NAME_MAX} printable characters.`);
      const flagged = await directory(c).flagInternalAccount({ githubId, name, actor });
      if (!flagged.flagged) {
        return flagged.code === "unknown_account"
          ? apiError(404, "not_found", "No such person.")
          : apiError(409, "name_taken", `Internal account name ${JSON.stringify(name)} already belongs to another account.`);
      }
      const marked = await account(c, githubId).markInternal(flagged.name);
      return json({ githubId, accountId: accountIdOf(githubId), login: flagged.login, name: flagged.name, createdAt: new Date(flagged.createdAt).toISOString(), created: flagged.created, marked }, flagged.created ? 201 : 200);
    }
    if ((action === "suspend" || action === "unsuspend") && method === "POST") {
      const status = action === "suspend" ? "suspended" : "active";
      if (!(await directory(c).setPersonStatus(githubId, status))) return apiError(404, "not_found", "No such person.");
      await account(c, githubId).setStatus(status);
      bustCallerCache(c, githubId);
      return json({ githubId, status });
    }
    if ((action === "block" || action === "unblock") && method === "POST") {
      const status = await setBlocked(c, githubId, action === "block", actor);
      return status ? json({ githubId, status }) : apiError(404, "not_found", "No such person.");
    }
    if (action === "kept-plan" && method === "POST") {
      // ENG-751: sets or clears the plan an account keeps until a date. A mid-period Standard↔Fast
      // switch keeps the old plan itself (applySubscription); this admin route is for a manual
      // migration or goodwill (e.g. Ultra Fast alongside Plus until a date).
      const body = (await readJson(c)) ?? {};
      const tier = body.tier;
      if (tier !== null && !isPaidPlan(tier)) return apiError(400, "invalid_request", 'Send {tier: "fast60" | "fast129" | "fast500" | "plus" | ..., until: "<ISO date>"} or {tier: null}.');
      if (!(await directory(c).getPerson(githubId))) return apiError(404, "not_found", "No such person.");
      const account_ = account(c, githubId);
      if (tier === null) {
        await account_.setKeptPlan({ tier: null, until: null });
        return json({ githubId, keptPlan: null });
      }
      const parsed = typeof body.until === "string" ? Date.parse(body.until) : Number.NaN;
      if (!Number.isFinite(parsed)) return apiError(400, "invalid_request", 'Send {until: "<ISO date>"} for a kept plan.');
      const until = Math.floor(parsed);
      if (until <= now) return apiError(400, "invalid_request", "until is in the past.");
      if (until > now + 366 * 24 * 60 * 60 * 1000) return apiError(400, "invalid_request", "until is more than a year away.");
      await account_.setKeptPlan({ tier, until });
      return json({ githubId, keptPlan: { tier, until: new Date(until).toISOString() } });
    }
    if (action === "plan" && method === "POST") {
      // A complimentary plan without Stripe (ENG-26): put one person on a paid plan until a date,
      // or clear it. Same billing fields a webhook would set, so everything downstream agrees.
      const body = (await readJson(c)) ?? {};
      const plan = body.plan;
      if (plan !== null && plan !== "lite" && plan !== "starter" && plan !== "plus" && plan !== "max") {
        return apiError(400, "invalid_request", 'Send {plan: "lite" | "starter" | "plus" | "max", until: "YYYY-MM-DD"} or {plan: null}.');
      }
      const person = await directory(c).getPerson(githubId);
      if (!person) return apiError(404, "not_found", "No such person.");
      const account_ = account(c, githubId);
      const before = (await account_.paidPlan(now)) ?? null;
      if (plan === null) {
        await account_.applySubscription({ subscriptionId: `complimentary_${githubId}`, state: "canceled", periodEnd: null, eventAt: now });
        await directory(c).logComplimentaryPlan(githubId, person.login, actor, before, null, null);
        return json({ githubId, plan: null });
      }
      const parsed = typeof body.until === "string" ? Date.parse(body.until) : Number.NaN;
      if (!Number.isSafeInteger(parsed)) return apiError(400, "invalid_request", 'Send {until: "YYYY-MM-DD"} for a plan.');
      const until = Math.floor(parsed / 1000) * 1000 + 24 * 60 * 60 * 1000 - 1;
      if (until <= now) return apiError(400, "invalid_request", "until is in the past.");
      if (until > now + 366 * 24 * 60 * 60 * 1000) return apiError(400, "invalid_request", "until is more than a year away.");
      await account_.applySubscription({ subscriptionId: `complimentary_${githubId}`, state: "active", periodEnd: until, eventAt: now, tier: plan, trial: { trialing: false, trialEnd: null } });
      await directory(c).logComplimentaryPlan(githubId, person.login, actor, before, plan, until);
      return json({ githubId, plan, until: new Date(until).toISOString() });
    }
    if (action === "level" && method === "POST") {
      const body = (await readJson(c)) ?? {};
      const level = body.level;
      if (level !== "full" && level !== "basic" && level !== "starter") return apiError(400, "invalid_request", 'Send {level: "full"}, {level: "basic"} or {level: "starter"}.');
      if (!(await directory(c).setLevel(githubId, level, actor))) return apiError(404, "not_found", "No such person.");
      return json({ githubId, level });
    }
    if (action === "credit-tokens" && method === "POST") {
      // Gives back tokens charged by an upstream fault (e.g. a runaway stream): this week's usage on
      // one model (default DeepSeek) goes down by up to countedTokens, floored at 0, and is logged.
      const body = (await readJson(c)) ?? {};
      const countedTokens = body.countedTokens;
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
      const modelId = body.model === undefined ? DEEPSEEK_MODEL : typeof body.model === "string" ? canonicalModelId(body.model) : body.model;
      if (typeof countedTokens !== "number" || !Number.isSafeInteger(countedTokens) || countedTokens <= 0 || countedTokens > 1_000_000_000 || reason === "" || typeof modelId !== "string" || !modelById(modelId)) {
        return apiError(400, "invalid_request", "Send {countedTokens: a whole number above 0, reason: \"why\"} and optionally {model} (default DeepSeek).");
      }
      if (!(await directory(c).getPerson(githubId))) return apiError(404, "not_found", "No such person.");
      const credited = await account(c, githubId).creditTokens({ model: modelId, countedTokens, now });
      if (!credited) return apiError(404, "not_found", "No such person.");
      await directory(c).logCredit(githubId, { model: modelId, countedTokens, reason, ...credited }, actor);
      const own = await personLimits(c, config, githubId, now);
      return json({ githubId, model: modelId, requested: countedTokens, credited, allowance: allowanceView(await account(c, githubId).allowance(now, own.limits)) });
    }
    if (action === "reset-week") {
      if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/people/:id/reset-week.");
      // ENG-1119: starts this week's plan meter over for one account (the per-model, budget, day,
      // tool and key meters and this week's real-token guard counts back to 0). The plan, top-ups
      // and the ENG-514 test guard latch stay, so a latched account is capped on the normal plan
      // with a fresh week, never back on the uncapped path. Logged like a credit.
      const body = (await readJson(c)) ?? {};
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
      if (reason === "") return apiError(400, "invalid_request", 'Send {reason: "why"} (1 to 300 characters).');
      const person = await directory(c).getPerson(githubId);
      if (!person) return apiError(404, "not_found", "No such person.");
      const reset = await account(c, githubId).resetPlanWeek(now);
      if (!reset) return apiError(404, "not_found", "No such person.");
      await directory(c).logCredit(githubId, { kind: "plan_week_reset", reason, weekStart: new Date(reset.weekStart).toISOString(), cleared: reset.cleared }, actor);
      return json({ githubId, login: person.login, weekStart: new Date(reset.weekStart).toISOString(), cleared: reset.cleared });
    }
    if (action === "grant" && method === "POST") {
      const body = (await readJson(c)) ?? {};
      // A one-time token grant (ENG-95): {id, realTokens, days?}. Real tokens at the plan mix are
      // converted to counted the way the Free plan's cap is, kept as a token top-up once per id,
      // and spent after the person's own weekly allowance (AccountObject.reserve). It is what
      // lets a Free account already past its week, or a paid plan past a model's meter, carry on.
      if (body.realTokens !== undefined || body.days !== undefined) {
        const parsed = parseTokenGrant(body);
        if (parsed === "invalid") return apiError(400, "invalid_request", TOKEN_GRANT_USAGE);
        const person = await directory(c).getPerson(githubId);
        if (!person) return apiError(404, "not_found", "No such person.");
        // A grant is REAL tokens (ENG-436): its row is their counted room at the plan mix, so a request
        // charges what it costs and 1B real serves ~1B real. Converting here and later charging the
        // counted figure as 1-for-1 was the bug that made a 1B grant worth ~64M.
        const countedPerReal = countedFactor(config.cachedTokenWeight);
        const grant = await account(c, githubId).grantTopup({ id: `grant:${parsed.id}`, tokens: parsed.realTokens, createdAt: now, expiresAt: now + parsed.days * DAY_MS, model: DEEPSEEK_MODEL, real: { countedPerReal } });
        if (grant.created) {
          await directory(c).logTokenGrant(githubId, { id: parsed.id, realTokens: parsed.realTokens, tokens: grant.tokens, days: parsed.days, expiresAt: new Date(grant.expiresAt).toISOString() }, actor);
          // ENG-546: a Free winner's personal DeepSeek weekly cap rises to the prize cap (see freePrizeCap).
          if (config.freeGrantWeeklyUsdCap > 0) await freePrizeCap(c, config, githubId, now, config.freeGrantWeeklyUsdCap);
        }
        return json({
          githubId,
          login: person.login,
          // What was granted, and what is left of it now (a retried id grants nothing and says so).
          grant: {
            id: parsed.id,
            realTokens: parsed.realTokens,
            tokens: grant.tokens,
            used: grant.used,
            left: Math.max(0, grant.tokens - grant.used),
            realLeft: Math.max(0, Math.round((grant.tokens - grant.used) / countedFactor(config.cachedTokenWeight))),
            expiresAt: new Date(grant.expiresAt).toISOString(),
            created: grant.created,
          },
        });
      }
      const tokensPerWeek = nullableWhole(body.tokensPerWeek);
      const usdPerWeek = nullableAmount(body.usdPerWeek);
      const usedThisWeek = nullableWhole(body.usedThisWeek);
      const spentUsdThisWeek = nullableAmount(body.spentUsdThisWeek);
      const deepseekSpentUsdThisWeek = nullableAmount(body.deepseekSpentUsdThisWeek);
      if ([tokensPerWeek, usdPerWeek, usedThisWeek, spentUsdThisWeek, deepseekSpentUsdThisWeek].includes("invalid") || usedThisWeek === null || spentUsdThisWeek === null || deepseekSpentUsdThisWeek === null) {
        return apiError(
          400,
          "invalid_request",
          "Send any of {tokensPerWeek, usdPerWeek} (a number, or null for the default) and {usedThisWeek, spentUsdThisWeek, deepseekSpentUsdThisWeek} (numbers; usdPerWeek and spentUsdThisWeek are GPT-6's).",
        );
      }
      const allowance = await account(c, githubId).setGrant({
        tokensPerWeek: tokensPerWeek as number | null | undefined,
        usdPerWeek: usdPerWeek as number | null | undefined,
        usedThisWeek: usedThisWeek as number | undefined,
        spentUsdThisWeek: spentUsdThisWeek as number | undefined,
        deepseekSpentUsdThisWeek: deepseekSpentUsdThisWeek as number | undefined,
        limits: (await personLimits(c, config, githubId, now)).limits,
        now,
      });
      if (!allowance) return apiError(404, "not_found", "No such person.");
      await directory(c).recordGrant({ githubId, tokensPerWeek: tokensPerWeek as number | null | undefined, usdPerWeek: usdPerWeek as number | null | undefined, at: now });
      return json({ githubId, allowance: allowanceView(allowance) });
    }
  }
  return apiError(404, "not_found", `${method} /admin/${rest} isn't a route.`);
}

/** A failure the admin JSON routes answer with apiError, and the dashboard shows as a line. */
interface AdminFailure {
  status: number;
  code: string;
  message: string;
  extra?: Record<string, unknown>;
}

const NO_EMAIL_PROVIDER: AdminFailure = { status: 503, code: "emails_unavailable", message: "No email provider: bind USER_EMAIL (Cloudflare Email Service) or set RESEND_API_KEY." };

const failed = (failure: AdminFailure) => apiError(failure.status, failure.code, failure.message, failure.extra);

/**
 * POST /admin/emails/test {kind, to} or {subject, text, to?}: one email sent to `to`, exactly as a
 * person would get it (copy, sender, Reply-To, headers, provider). With `kind`, a user email of
 * that kind; with `subject` and `text`, a one-off email as a broadcast would send it (same checks,
 * same stop footer), and `to` defaults to the admin's own contact email. Its stop link is the
 * calling admin's own. Nothing about any person changes: no user_emails row, no one-a-day cap. It
 * works while the `userEmails` setting is off, so the owner can look before turning them on.
 */
/**
 * GET /admin/deepseek-test: the coordinator's state, its events and the ledger view (this week's
 * cohort vs all plans, the last 7 days, the top accounts), plus `?account=<id>` for that account's
 * real plan state and guard events. POST /admin/deepseek-test/activate {monday} starts the window
 * (a Monday 00:00 UTC exactly); POST /admin/deepseek-test/rollback {reason} and
 * /admin/deepseek-test/end latch it with no further request.
 */
async function adminDeepseekTest(c: Ctx, rest: string, method: string, now: number, config: FreeConfig): Promise<Response> {
  if (rest === "deepseek-test" && method === "GET") {
    const coordinator = await stopLossCall(c, (object) => object.state(now), undefined);
    const events = await stopLossCall(c, (object) => object.events(), []);
    const report = await directory(c).deepseekTestReport({ now });
    const raw = c.url.searchParams.get("account");
    let detail: Record<string, unknown> | null = null;
    if (raw !== null && /^[1-9][0-9]{0,15}$/.test(raw)) {
      const accountId = Number(raw);
      const person = account(c, accountId);
      detail = { planState: await person.planState(now, PLAN_METER_MODELS, config), guardEvents: await person.deepseekTestEvents() };
    }
    return json({ coordinator: coordinator ?? { unavailable: true }, events, report, ...(detail ? { account: detail } : {}) });
  }
  if (rest === "deepseek-test/activate" && method === "POST") {
    const body = (await readJson(c)) ?? {};
    const at = typeof body.monday === "string" ? Date.parse(body.monday) : Number.NaN;
    // A Monday 00:00:00.000 UTC exactly: weekStart(at) is that Monday's midnight.
    if (!Number.isFinite(at) || weekStart(at) !== at) return apiError(400, "invalid_request", "Send {monday}: an ISO time at a Monday 00:00 UTC exactly.");
    const coordinator = await stopLossCall(c, (object) => object.activate({ at, now }), undefined);
    if (!coordinator) return apiError(503, "stop_loss_unavailable", "The stop-loss coordinator didn't answer. Nothing was changed.");
    return json({ coordinator });
  }
  if (rest === "deepseek-test/rollback" && method === "POST") {
    const body = (await readJson(c)) ?? {};
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason === "" || reason.length > 200) return apiError(400, "invalid_request", "Send {reason}: 1 to 200 characters.");
    const coordinator = await stopLossCall(c, (object) => object.rollback({ reason, now }), undefined);
    if (!coordinator) return apiError(503, "stop_loss_unavailable", "The stop-loss coordinator didn't answer. Nothing was changed.");
    return json({ coordinator });
  }
  if (rest === "deepseek-test/end" && method === "POST") {
    const coordinator = await stopLossCall(c, (object) => object.end(now), undefined);
    if (!coordinator) return apiError(503, "stop_loss_unavailable", "The stop-loss coordinator didn't answer. Nothing was changed.");
    return json({ coordinator });
  }
  return apiError(404, "not_found", "Use GET /admin/deepseek-test, POST /admin/deepseek-test/rollback or POST /admin/deepseek-test/end.");
}

async function adminTestEmail(c: Ctx, adminId: number): Promise<Response> {
  const body = (await readJson(c)) ?? {};
  const result = await sendTestEmail(c, adminId, body);
  return "status" in result ? failed(result) : json(result);
}

/**
 * POST /admin/owner-alerts/test: one plain-text message through the owner-alert transport
 * (ALERT_EMAIL to ALERT_EMAIL_TO, from ALERT_EMAIL_FROM), so inbox delivery can be proven
 * without a payment. No Stripe event, no customer data, nothing recorded. Admin-only.
 */
async function adminOwnerAlertTest(c: Ctx): Promise<Response> {
  const binding = c.env.ALERT_EMAIL;
  const to = c.config.alertEmailTo;
  if (!binding || !to) return apiError(503, "owner_alerts_unconfigured", "The owner-alert path needs the ALERT_EMAIL binding and ALERT_EMAIL_TO.");
  const at = new Date(c.now()).toISOString();
  const subject = "dl.new: owner alert test";
  try {
    await sendEmail(binding, {
      from: c.config.alertEmailFrom,
      to,
      fromName: "dl.new",
      subject,
      body: `This is a test of dl.new's owner-alert path (ENG-485).\n\nIt went through the same binding, sender and recipient as the plan payment and cancellation alerts. Nothing was charged and no customer data is in this message.\n\nSent by POST /admin/owner-alerts/test at ${at}.\n`,
      now: c.now(),
    });
  } catch (error) {
    console.error("owner alert test failed", error instanceof Error ? error.name : "error");
    return apiError(502, "email_failed", `The ALERT_EMAIL binding refused it (${error instanceof Error ? error.name : "error"}).`);
  }
  return json({ sent: true, to, subject, at });
}

async function sendTestEmail(c: Ctx, adminId: number, body: Record<string, unknown>): Promise<{ sent: true; provider: string; kind: string; to: string; messageId: string | null } | AdminFailure> {
  const kinds = Object.keys(USER_EMAILS) as UserEmailKind[];
  const typed = body.subject !== undefined || body.text !== undefined;
  const invalid = (message: string): AdminFailure => ({ status: 400, code: "invalid_request", message });
  const usage = `Send {kind, to} (kind is one of ${kinds.join(", ")}) or {subject, text, to?}; to is one email address.`;
  let to = typeof body.to === "string" ? body.to.trim() : "";
  if (typed && to === "") to = (await directory(c).getPerson(adminId))?.email ?? "";
  if (!isHeaderSafeAddress(to)) return invalid(typed && body.to === undefined ? "You have no contact email on the free tier; send {to}." : usage);
  const kind = body.kind as UserEmailKind;
  if (!typed && !kinds.includes(kind)) return invalid(usage);
  const copy = typed ? parseCopy(body.subject, body.text) : undefined;
  if (copy && !copy.ok) return invalid(copy.message);
  // The provider the real email would use: typed copy as a broadcast (bulk), a kind by its class.
  const transport = userEmailRoute(userEmailRoutesVia(c, (await runtime(c)).config), copy ? "broadcast" : kind).transport;
  if (!transport) return NO_EMAIL_PROVIDER;
  const unsubscribeUrl = await stopUrl(c.config.publicUrl ?? EMAIL_STOP_BASE, await unsubscribeKey(c.config), adminId);
  const email = copy?.ok
    ? { subject: copy.subject, body: broadcastBody(copy.text, unsubscribeUrl) }
    : renderUserEmail(kind, {
        resets: resetsText(weekEnd(c.now())),
        unsubscribeUrl,
        // weekly_reset as a Full person sees it, with the admin's own invite link.
        ...(kind === "weekly_reset" ? { weeklyReset: { tokens: c.config.weeklyTokens, fullTokens: c.config.weeklyTokens, login: ((await directory(c).getPerson(adminId))?.login ?? "dl").toLowerCase() } } : {}),
      });
  const outcome = await sendPlainEmail(transport, c.config, { to, subject: email.subject, text: copy?.ok ? email.body : trackEmailLinks(email.body, kind), unsubscribeUrl, idempotencyKey: `dl-test-email-${crypto.randomUUID()}` });
  if (!outcome.ok) return { status: 502, code: "email_failed", message: `The provider refused it, code ${outcome.code ?? "error"}.`, extra: { provider: transport.provider, code: outcome.code ?? "error" } };
  return { sent: true, provider: transport.provider, kind: copy ? "broadcast" : kind, to, messageId: outcome.messageId ?? null };
}

/**
 * POST /admin/emails/broadcast {subject, text, html?, audience, signedUpFrom?, signedUpTo?, dryRun, skipIfSent?, githubIds?, waiveCap?}: a
 * one-off email, see broadcast.ts, to active people of the audience's level who signed up in the
 * range (and, with githubIds, are on that list). Never to blocked or suspended accounts, people who pressed stop, or admins; each gets the
 * stop link and the List-Unsubscribe headers, and the html body (when there is one) the same stop
 * link in its footer. The broadcast's id (a hash of subject and text, and the html when there is
 * one) is recorded per person, so a retried call never sends twice; the one-a-day cap applies, and
 * people already emailed today are left for a call tomorrow. At most BROADCAST_BATCH sends per
 * call, paced like the daily run; call again for the rest. dryRun sends nothing. waiveCap is an
 * admin-only one-off exception; true skips the per-person email cap (same-day/weekly/paid
 * fortnight) for this broadcast, for one-off security emails.
 */
async function adminBroadcast(c: Ctx, config: FreeConfig): Promise<Response> {
  const body = await readJson(c);
  const parsed = parseBroadcast(body ?? {});
  if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
  const result = await runBroadcast(c, config, parsed.value);
  return "status" in result ? failed(result) : json(result);
}

type BroadcastOutcome =
  | { dryRun: true; id: string; provider: string | null; count: number; waitingForTomorrow: number; cappedThisWeek: number; waiveCap: boolean; hasCapitals: boolean; hasHtml: boolean; calendarUrl: string; sample: Array<{ githubId: number; login: string; address: string }> }
  | { dryRun: false; id: string; provider: string; sent: number; failed: number; skipped: number; remaining: number; waitingForTomorrow: number; stoppedBy: string | null };

async function runBroadcast(c: Ctx, config: FreeConfig, request: BroadcastRequest): Promise<BroadcastOutcome | AdminFailure> {
  // Bulk mail: through Resend beside the binding while broadcastEmailProvider is "resend".
  const routes = userEmailRoutesVia(c, config);
  const transport = routes.bulk;
  if (!request.dryRun && !transport) return NO_EMAIL_PROVIDER;
  if (!request.dryRun && !config.userEmails) return { status: 409, code: "emails_off", message: "Emails to users are off (the userEmails setting)." };
  const id = await broadcastId(request.subject, request.text, request.html);
  const filter = { adminIds: [...c.config.adminGithubIds], includeAdmins: config.userEmailsToAdmins };
  const everyone = await directory(c).broadcastAudience({ id, audience: request.audience, from: request.from, to: request.to, now: c.now(), skipIfSent: request.skipIfSent, ...filter });
  const audience = onlyListed(everyone, request.githubIds);
  const ready = request.waiveCap ? audience : audience.filter((person) => !person.emailedToday);
  const waiting = request.waiveCap ? 0 : audience.length - ready.length;
  if (request.dryRun) {
    // ENG-704: how many of the ready audience are already at the weekly cap, in one query.
    const cappedThisWeek = await directory(c).countAtCap(ready.map((person) => person.githubId), c.now());
    return {
      dryRun: true,
      id,
      provider: transport?.provider ?? null,
      count: ready.length,
      waitingForTomorrow: waiting,
      cappedThisWeek,
      waiveCap: request.waiveCap,
      hasCapitals: hasCapitals(request.subject, request.text),
      hasHtml: request.html !== undefined,
      calendarUrl: EMAIL_CALENDAR_URL,
      sample: ready.slice(0, 3).map((person) => ({ githubId: person.githubId, login: person.login, address: person.email })),
    };
  }
  const key = await unsubscribeKey(c.config);
  const base = c.config.publicUrl ?? EMAIL_STOP_BASE;
  let sent = 0;
  let failedCount = 0;
  let skipped = 0;
  let stoppedBy: string | null = null;
  // Broadcasts are bulk mail: never past the day's bulk share (email-budget.ts), or through
  // Resend, never past resendBulkDailyMax (and never the binding's budget).
  const budget = emailBudgetOf(config);
  const budgetClass = routes.bulkClass;
  const room = (await directory(c).emailBudgetToday(c.now(), budget)).room[budgetClass];
  if (room < Math.min(BROADCAST_BATCH, ready.length)) stoppedBy = "daily_budget";
  const batch = ready.slice(0, Math.min(BROADCAST_BATCH, room));
  for (const [index, person] of batch.entries()) {
    const plan = await c.env.ACCOUNT.getByName(accountObjectName(person.githubId)).planState(c.now(), [], config);
    const claim = await directory(c).claimBroadcast({ githubId: person.githubId, id, now: c.now(), skipIfSent: request.skipIfSent, budget, budgetClass, paid: plan.tier !== "none", ...(request.waiveCap ? { waiveCap: true } : {}), ...filter });
    if (!claim) {
      skipped++;
      continue;
    }
    const unsubscribeUrl = await stopUrl(base, key, claim.githubId);
    const outcome = await sendPlainEmail(transport!, c.config, {
      to: claim.email,
      subject: request.subject,
      text: broadcastBody(request.text, unsubscribeUrl),
      ...(request.html !== undefined ? { html: broadcastHtml(request.html, unsubscribeUrl) } : {}),
      unsubscribeUrl,
      idempotencyKey: `dl-broadcast-${id}-${claim.githubId}`,
    });
    await directory(c).finishUserEmail({ githubId: claim.githubId, kind: "broadcast", period: id, ok: outcome.ok, now: c.now() });
    if (outcome.ok) {
      sent++;
      try {
        const from = bindingSender(c.config.emailFrom);
        const sender = normaliseAddress(typeof from === "string" ? from : from.email);
        await directory(c).logEmailEntries([
          {
            address: normaliseAddress(claim.email),
            subject: request.subject,
            purpose: `broadcast.${id}`,
            sender,
            ts: c.now(),
            messageId: outcome.messageId ?? `local-broadcast-${id}-${claim.githubId}`,
            source: "broadcast",
            agent: null,
          },
        ]);
      } catch (error) {
        // Best effort: a log failure never changes the send or the response. Never log an address.
        console.error(`email log write failed: ${error instanceof Error ? error.name : "error"}`);
      }
    } else failedCount++;
    // The provider's rate or daily limit: stop here; the rest go on a later call.
    if (outcome.code === "E_RATE_LIMIT_EXCEEDED" || outcome.code === "E_DAILY_LIMIT_EXCEEDED" || outcome.code === "http_429") {
      stoppedBy = outcome.code;
      break;
    }
    if (index < batch.length - 1 && c.emailGapMs > 0) await new Promise((resolve) => setTimeout(resolve, c.emailGapMs));
  }
  if (failedCount > 0) console.error(`user emails (broadcast via ${transport!.provider}): ${sent} sent, ${failedCount} failed`);
  else if (sent > 0) console.log(`user emails (broadcast via ${transport!.provider}): ${sent} sent`);
  return { dryRun: false, id, provider: transport!.provider, sent, failed: failedCount, skipped, remaining: ready.length - sent - skipped, waitingForTomorrow: waiting, stoppedBy };
}

/**
 * Gives free tokens to the GitHub usernames in `text` (grant.ts parseLogins; at most
 * MAX_GRANT_LOGINS, or nothing is done). Each is resolved to its id
 * through GitHub's public API, then raised to Full, left alone when blocked, or pre-granted when
 * it has no account yet. Logs counts only.
 */
async function grantLogins(c: Ctx, config: FreeConfig, text: string, actor: { githubId: number; login: string; now: number }, requestedUsd?: number): Promise<GrantResult[] | AdminFailure> {
  const { logins, invalid } = parseLogins(text);
  if (logins.length + invalid.length === 0) return { status: 400, code: "invalid_request", message: "Paste one or more GitHub usernames." };
  if (logins.length > MAX_GRANT_LOGINS) return { status: 400, code: "invalid_request", message: `At most ${MAX_GRANT_LOGINS} usernames at a time; this has ${logins.length}.` };
  const usd = grantUsd(config, requestedUsd);
  const results: GrantResult[] = [];
  for (const input of logins) {
    const user = await githubUserByLogin(input, c.fetch, GITHUB_USER_AGENT, GITHUB_CHECK_TIMEOUT_MS, githubApp(c.config));
    if (user === "not_found" || user === "error") {
      results.push({ input, outcome: user === "error" ? "github_error" : "not_found" });
      continue;
    }
    const outcome = await directory(c).grantFull(user.id, user.login, actor, usd);
    const cap = await grantCapAfter(c, user.id, outcome, usd);
    results.push({ input, outcome, login: user.login, githubId: user.id, ...(cap !== undefined ? { usdPerWeek: cap } : {}) });
  }
  for (const input of invalid) results.push({ input, outcome: "not_found" });
  const counts = new Map<string, number>();
  for (const result of results) counts.set(result.outcome, (counts.get(result.outcome) ?? 0) + 1);
  console.log(`admin grant: ${[...counts].map(([outcome, n]) => `${n} ${outcome}`).join(", ") || "nothing"}`);
  return results;
}

/**
 * The personal weekly dollar cap a grant gives: the admin's amount, or the grantWeeklyUsdCap
 * setting. Undefined for none (0, or the setting off): the grant only sets the level.
 */
function grantUsd(config: FreeConfig, requested: number | undefined): number | undefined {
  const usd = requested ?? config.grantWeeklyUsdCap;
  return usd !== undefined && usd > 0 ? usd : undefined;
}

/**
 * ENG-546: a token grant raises a Free person's personal DeepSeek weekly cap to `usd` when they
 * have no paid plan and DeepSeek isn't off; never lowers a higher one. "Paying" is a live
 * subscription in its period or grace, or a team seat; a cancelled plan past its end is Free.
 * A budget of exactly zero means off (ENG-52), except on an account metering its own Free week.
 */
async function freePrizeCap(c: Ctx, config: FreeConfig, githubId: number, now: number, usd: number): Promise<number | undefined> {
  const person = account(c, githubId);
  if ((await person.plan(now)) === "pro") return undefined;
  if ((await person.planState(now, [], config)).team !== undefined) return undefined;
  if (!config.paidPlans && isPaidAccountNumber(githubId)) return undefined;
  if ((await person.freePlan()) !== true) {
    const level = (await personLimits(c, config, githubId, now)).limits.deepseekWeeklyUsd;
    if (level === null || level === undefined || level === 0) return undefined;
  }
  return raiseGrantCap(c, githubId, usd);
}

/**
 * Raises a signed-up person's personal weekly dollar cap to `usd` (never lowers a higher one)
 * and mirrors it in the Directory's grants table. Returns the cap now in place.
 */
async function raiseGrantCap(c: Ctx, githubId: number, usd: number | undefined): Promise<number | undefined> {
  if (usd === undefined) return undefined;
  const cap = await account(c, githubId).raiseUsdCap(usd);
  if (cap !== undefined) await directory(c).recordGrant({ githubId, tokensPerWeek: undefined, usdPerWeek: cap, at: c.now() });
  return cap;
}

/**
 * After a grant's level change: the personal cap for a signed-up person (granted or already
 * Full), or the one a pre-grant keeps for the first sign-in. Undefined for none.
 */
async function grantCapAfter(c: Ctx, githubId: number, outcome: "granted" | "already_full" | "pregranted" | "blocked", usd: number | undefined): Promise<number | undefined> {
  if (outcome === "granted" || outcome === "already_full") return raiseGrantCap(c, githubId, usd);
  if (outcome === "pregranted") return (await directory(c).pregrantUsd(githubId)) ?? undefined;
  return undefined;
}

const GRANT_USD_USAGE = `usdPerWeek is optional: a number of dollars, 0 to ${MAX_GRANT_USD} (0: no personal cap, only Full). Left out: the grantWeeklyUsdCap setting.`;
const GRANT_USD_FORM_ERROR = `The weekly dollar cap must be 0 to ${MAX_GRANT_USD} (0: only Full, no personal cap).`;

/** The line after answering a request on the Tools tab. */
function requestAnswerText(result: { login: string; status: "granted" | "declined"; usdPerWeek?: number }): string {
  if (result.status === "declined") return `Declined ${result.login}'s request.`;
  const cap = result.usdPerWeek !== undefined ? ` with ${grantUsdText(result.usdPerWeek)} a week` : "";
  return `Granted: ${result.login} is Full now${cap}, and gets an email.`;
}

/** What the admin's "re-check below-bar accounts" did: counts only. */
export interface RecheckOutcome {
  /** Active non-admin Starter accounts looked at (not set by an admin or an invite). */
  checked: number;
  /** Raised to basic. */
  raised: number;
  /** Still Starter, and flagged by the creation-batch check: no free tokens. */
  flagged: number;
  /** Still Starter, not flagged: the Starter allowance. */
  starter: number;
}

/**
 * Re-evaluates every active non-admin Starter account from its stored signals (the account's
 * age counted to today from its creation day) and raises the ones that qualify to basic. Also
 * stores each one's creation-batch flag again. Never lowers anyone; blocked and suspended
 * accounts and redeemed invites are left alone, and so are admin-set Starter levels unless
 * `includeAdminStarters` ({"includeAdminStarters": true} in the body): then they're re-checked like
 * anyone else, and a raised one goes back to the automatic rules.
 */
async function recheckBelowBar(c: Ctx, config: FreeConfig, actor: { githubId: number; login: string; now: number }, includeAdminStarters = false): Promise<RecheckOutcome> {
  const now = c.now();
  const people = await directory(c).recheckSignals();
  const checks = peopleChecks(people, config, now, await directory(c).eventCodeSignups());
  const rule = basicRule(config);
  const today = Math.floor(now / DAY_MS);
  const raise: number[] = [];
  const flags: Array<{ githubId: number; flagged: boolean }> = [];
  let flagged = 0;
  for (const person of people) {
    if (person.level !== "starter" || person.status !== "active" || person.level_reason === "invite") continue;
    if (person.level_reason === "admin" && !includeAdminStarters) continue;
    if (c.config.adminGithubIds.has(person.github_id)) continue;
    const check = checks.get(person.github_id)!;
    const stored = person.account_age_days ?? 0;
    const elapsed = person.signals_at === null ? 0 : Math.max(0, Math.floor((now - person.signals_at) / DAY_MS));
    const accountAgeDays = person.github_created_day !== null && person.github_created_day !== undefined ? Math.max(0, today - person.github_created_day) : stored + elapsed;
    flags.push({ githubId: person.github_id, flagged: check.creationBatch });
    if (qualifiesForBasic({ accountAgeDays }, check, rule)) raise.push(person.github_id);
    else if (check.creationBatch) flagged++;
  }
  const { raised } = await directory(c).raiseToBasic({ raise, flags, actor, includeAdminStarters });
  console.log(`admin recheck below bar: ${flags.length} checked, ${raised} raised to basic, ${flagged} flagged`);
  return { checked: flags.length, raised, flagged, starter: flags.length - raised - flagged };
}

/**
 * An admin grants (Full, reason "admin", like the Tools tab's grant) or declines a pending
 * access request. A grant emails the person (access_granted); a decline sends nothing.
 */
async function decideAccessRequest(
  c: Ctx,
  config: FreeConfig,
  id: number,
  decision: "grant" | "decline",
  note: string | null,
  actor: { githubId: number; login: string; now: number },
  requestedUsd?: number,
): Promise<{ id: number; githubId: number; login: string; status: "granted" | "declined"; usdPerWeek?: number } | AdminFailure> {
  const usd = decision === "grant" ? grantUsd(config, requestedUsd) : undefined;
  const result = await directory(c).decideAccessRequest({ id, decision, note, actor, ...(usd !== undefined ? { usdPerWeek: usd } : {}) });
  if (!result) return { status: 404, code: "not_found", message: "No such pending request." };
  if (result.status === "blocked") return { status: 409, code: "blocked", message: `${result.login} is blocked; unblock the account first.` };
  const cap = result.outcome ? await grantCapAfter(c, result.githubId, result.outcome, usd) : undefined;
  if (result.status === "granted") {
    const person = await directory(c).getPerson(result.githubId);
    await userEmail(c, config, onTrial(config, result.githubId, person?.admitted_at) ? "access_granted_trial" : "access_granted", result.githubId, String(id));
  }
  console.log(`admin access request ${result.status}`);
  return { id, githubId: result.githubId, login: result.login, status: result.status, ...(cap !== undefined ? { usdPerWeek: cap } : {}) };
}

/**
 * Blocks or unblocks a person (people.status and the account's copy), logged in the config log.
 * Blocked: chat, refresh and server keys answer 403 "blocked", and sign-in is refused. Unblocking
 * sets the status back to active. Returns the new status, or undefined for no such person.
 */
async function setBlocked(c: Ctx, githubId: number, blocked: boolean, actor: { githubId: number; login: string; now: number }): Promise<PersonStatus | undefined> {
  const status: PersonStatus = blocked ? "blocked" : "active";
  if (!(await directory(c).setPersonStatus(githubId, status, actor))) return undefined;
  await account(c, githubId).setStatus(status);
  bustCallerCache(c, githubId);
  return status;
}

/** Ends every sign-in session of a person (CLI and web) and deletes every key, server and tool (they can sign in again unless blocked). */
async function revokeTokens(c: Ctx, githubId: number, now: number): Promise<{ sessions: number; serverKeys: number }> {
  const families = await auth(c).revokeAllFor(githubId);
  const web = await account(c, githubId).webSessionSids(now);
  const sessions = [...new Set([...families, ...web])];
  await account(c, githubId).revokeSessions({ sids: sessions, until: now + Math.max(REVOKED_SESSION_TTL_MS, PAID_WEB_SESSION_TTL_S * 1000), notBefore: Math.floor(now / 1000), now });
  const serverKeys = await account(c, githubId).revokeAllKeys();
  return { sessions: sessions.length, serverKeys };
}

/**
 * POST /admin/people/:githubId/delete {confirmLogin}: deletes one person so the GitHub account
 * signs up again from scratch (sign-in, admission checks, plan pick, onboarding emails, the agent
 * picker's first run). `confirmLogin` must be their stored GitHub login (any case, a leading @ is
 * fine), against typos. Refused (409) for an admin and for a Stripe subscription that is active
 * or past due: money and admin access are never wiped this way. Sign-in's records go first (so
 * no refresh works), then the account objects (keys, usage, billing, trial; their session
 * revocations stay, so every token issued before stops at once), then the Directory, which logs
 * who deleted whom in the config log. Safe to run again if it stops part way.
 *
 * POST /admin/people/:githubId/reset {confirmLogin} (`reset`): the same, money included, for test
 * people (demos): first, in Stripe, every subscription of their customers canceled now, every
 * succeeded charge refunded in full and the customers deleted (person-reset.ts); then the delete
 * above, plus their payments, customer mappings, paid Checkouts and refund requests. A Stripe
 * refusal stops it (502, with what was done) before any data is deleted; run it again to finish.
 *
 * Both refuse an internal service account (409 internal_account, internal-accounts.ts) first,
 * except that delete (not reset) allows the synthetic new-user monitor's own accounts older than
 * 3 days (ENG-1115); `keepEmails` (the monitor's existing-account address) is never deleted.
 */
async function deletePerson(c: Ctx, githubId: number, body: Record<string, unknown>, actor: { githubId: number; login: string; now: number }, reset = false, keepEmails: readonly string[] = []): Promise<Response> {
  const nothing = reset ? "Nothing was reset." : "Nothing was deleted.";
  const confirmLogin = typeof body.confirmLogin === "string" ? body.confirmLogin.trim().replace(/^@/, "") : "";
  if (confirmLogin === "") return apiError(400, "invalid_request", `Send {confirmLogin: "<their GitHub login>"} to confirm who is ${reset ? "reset" : "deleted"}.`);
  const found = await directory(c).personToDelete(githubId);
  if (!found) return apiError(404, "not_found", "No such person.");
  // An internal service account (internal-accounts.ts) is never reset or deleted: refused before
  // any Stripe or data work, whatever confirmLogin says. Not retryable. ENG-1115: delete allows
  // only the synthetic new-user monitor's own accounts older than 3 days.
  let syntheticDelete = false;
  if (found.internal.length > 0) {
    const cleanable = reset ? [] : await directory(c).syntheticInternalAmong(found.internal, actor.now, keepEmails);
    syntheticDelete = found.internal.length > 0 && found.internal.every((id) => cleanable.includes(id));
    if (!syntheticDelete) return apiError(409, INTERNAL_ACCOUNT_CODE, `${INTERNAL_ACCOUNT_MESSAGE} ${nothing}`, { accounts: found.internal });
  }
  if (!found.logins.some((login) => login.toLowerCase() === confirmLogin.toLowerCase())) {
    return apiError(400, "login_mismatch", `confirmLogin isn't the login of GitHub id ${githubId}; check it with GET /admin/people/${githubId}. ${nothing}`);
  }
  const login = found.logins.at(-1)!;
  if (c.config.adminGithubIds.has(githubId) || found.accounts.some((id) => c.config.adminGithubIds.has(id))) {
    return apiError(409, "is_admin", `This person is an admin (ADMIN_GITHUB_IDS). Take them off the list first. ${nothing}`);
  }
  let money: { customers: string[]; subscriptions: string[]; stripe: StripeWipe } | undefined;
  if (reset) {
    // Stripe first, for every account of theirs: nothing is deleted unless it all went through.
    const refs = await directory(c).personStripeRefs(found.accounts);
    const customers = new Set(refs.customers);
    const subscriptions = new Set(refs.subscriptions);
    for (const id of found.accounts) {
      const billing = await account(c, id).billing();
      if (billing.customerId) customers.add(billing.customerId);
      if (billing.subscriptionId && !billing.subscriptionId.startsWith("complimentary_")) subscriptions.add(billing.subscriptionId);
    }
    const stripe = emptyWipe();
    money = { customers: [...customers], subscriptions: [...subscriptions], stripe };
    if (customers.size > 0 || subscriptions.size > 0 || refs.payments.length > 0) {
      const key = c.config.stripe.secretKey;
      if (!key) return apiError(503, "billing_unavailable", `This person has Stripe records but Stripe isn't configured. ${nothing}`);
      try {
        // Refunds land in the funnel account-less: the person's rows (funnel ones included) are
        // deleted below, and the money still went back. A reset's refunds are money out too, so
        // each one says so in #growth, like the cancelOrphan and owner-approved paths (ENG-560).
        await wipeStripe(c.fetch, key, { customers: money.customers, subscriptions: money.subscriptions, payments: refs.payments }, stripe, async (refunded) => {
          await sendGrowthRefundNotice(c, { reason: "account-reset", amountCents: refunded.amountCents, currency: "usd" });
          await recordFunnel(c, { id: `refund:${refunded.charge}`, at: c.now(), event: "refunded", props: { amountCents: refunded.amountCents } });
        });
      } catch (error) {
        if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe refused: ${error.message}. No data was deleted; run the reset again to finish.`, { stripe });
        throw error;
      }
    }
  } else {
    const paying = (state: string) => state === "active" || state === "past_due";
    for (const id of found.accounts) {
      const billing = await account(c, id).billing();
      // A complimentary plan (POST /admin/people/:id/plan) is no Stripe subscription: no money to keep.
      if (paying(billing.proState) && !billing.subscriptionId?.startsWith("complimentary_")) found.subscriptions.push(billing.proState);
    }
    if (found.subscriptions.some(paying)) {
      return apiError(409, "active_subscription", "This person has a Stripe subscription that is active or past due. Cancel it in Stripe first. Nothing was deleted.");
    }
  }
  const ids = [...new Set([githubId, ...found.accounts])];
  const signIn = await auth(c).purgePerson(ids);
  const removed: Record<string, number> = { ...prefixedCounts("auth", signIn.removed) };
  const syntheticIds = new Set(found.internal);
  for (const id of found.accounts) {
    const purged = await account(c, id).purge({
      sids: signIn.sids,
      until: actor.now + REVOKED_SESSION_TTL_MS,
      notBefore: Math.floor(actor.now / 1000),
      ...(syntheticDelete && syntheticIds.has(id) ? { synthetic: true } : {}),
    });
    for (const [table, n] of Object.entries(prefixedCounts("account", purged))) removed[table] = (removed[table] ?? 0) + n;
  }
  const directoryRemoved = await directory(c).deletePerson({ githubId, accounts: found.accounts, login, audit: removed, actor, ...(money ? { money: { ...money, stripe: { ...money.stripe } } } : {}), ...(syntheticDelete ? { synthetic: true, ...(keepEmails.length > 0 ? { keepEmails: [...keepEmails] } : {}) } : {}) });
  const all = { ...removed, ...prefixedCounts("directory", directoryRemoved) };
  if (money) return json({ reset: true, githubId, login, stripe: money.stripe, removed: all });
  return json({ deleted: true, githubId, login, removed: all });
}

/**
 * POST /admin/internal-accounts {name} (internal-accounts.ts): an internal service account and its
 * one tool key (`dl_sk_`, for /v1 and /anthropic), idempotent by name. When this call made the key:
 * 201 {created, account, key, keyInfo}, the key shown this once (`created`: the account is new
 * too). Otherwise 200 {created: false, account, key: null, keys}: the key's id and name, never
 * the key. Nothing here logs the key.
 */
async function ensureInternalAccount(c: Ctx, body: Record<string, unknown>, actor: { githubId: number; login: string; now: number }): Promise<Response> {
  const name = internalAccountName(body.name);
  if (!name) return apiError(400, "invalid_request", `Send {name}: 1 to ${INTERNAL_NAME_MAX} printable characters.`);
  const made = await directory(c).ensureInternalAccount({ name, actor });
  const object = account(c, made.account);
  await object.activate({ githubId: made.account, login: made.login, isAdmin: false, now: actor.now });
  await object.markInternal(name);
  const view = { githubId: made.account, accountId: accountIdOf(made.account), login: made.login, name: made.name, createdAt: new Date(made.createdAt).toISOString() };
  const keys = await object.listKeys();
  if (keys.length > 0) return json({ created: false, account: view, key: null, keys: keys.map(keyView) });
  const result = await object.createKey({ name, now: actor.now, kind: "tool", max: 1, format: "dl_sk" });
  if (!result.ok) return apiError(409, result.code, "The internal account's key couldn't be made.", { account: view });
  return json({ created: made.created, account: view, key: result.key, keyInfo: keyView(result.view) }, 201);
}

/** `{table: n}` as `{"<prefix>.table": n}`, for deletePerson's counts. */
function prefixedCounts(prefix: string, counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).map(([table, n]) => [`${prefix}.${table}`, n]));
}

function nullableWhole(value: unknown): number | null | undefined | "invalid" {
  if (value === undefined || value === null) return value;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "invalid";
}

function nullableAmount(value: unknown): number | null | undefined | "invalid" {
  if (value === undefined || value === null) return value;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : "invalid";
}

/** What GET/POST /admin/config return: effective values, env values, overrides and the change log. */
async function adminConfigView(c: Ctx, extra: Record<string, unknown> = {}): Promise<Response> {
  const gate = await directory(c).gate(c.now());
  return json({
    effective: settingsView(applyOverrides(c.config, gate.overrides)),
    env: settingsView(c.config),
    overrides: gate.overrides,
    paused: c.config.paused || gate.paused,
    pausedByEnv: c.config.paused,
    // Whether the private DETECTION_RULES secret is loaded, and counts: never the rules.
    detectionRules: c.config.detectionStatus,
    // The owner-alert path (ENG-485): where alert mail goes and whether the binding is there,
    // so a deploy that loses either fails a check instead of going quiet.
    ownerAlerts: {
      emailTo: c.config.alertEmailTo ?? null,
      emailFrom: c.config.alertEmailFrom,
      emailBinding: c.env.ALERT_EMAIL !== undefined,
    },
    log: await directory(c).configLog(),
    ...extra,
  });
}

/** ENG-771: GET /admin/experiments/outcomes — per-arm outcome counts for A1 (nudge), R1 (tokens-left line) and D1 (ENG-951 activation nudge). Assigned-account cohorts; counts only, no logins. */
async function adminExperimentOutcomes(c: Ctx): Promise<Response> {
  const now = c.now();
  const { config } = await runtime(c);
  return json({
    fetchedAt: new Date(now).toISOString(),
    ...(await directory(c).experimentOutcomes({ now, nudgeStartsAt: config.nudgeExperimentStartsAt ?? 0 })),
  });
}

/**
 * GET /admin/funnel/trace?visitor=<dl_vid> or ?account=<id>[&limit=200] (ENG-988): every funnel
 * row of one visitor id and the account it became (or one account with its linked install ids
 * and visitor), oldest first, so one sign-up can be traced from web_visit to paid by id.
 */
async function adminFunnelTrace(c: Ctx): Promise<Response> {
  const visitorRaw = c.url.searchParams.get("visitor");
  const accountRaw = c.url.searchParams.get("account");
  const limitRaw = c.url.searchParams.get("limit");
  const limit = limitRaw === null ? 200 : Number(limitRaw);
  const account = accountRaw === null ? undefined : Number(accountRaw);
  if (visitorRaw === null && accountRaw === null) return apiError(400, "invalid_request", "Send visitor=<dl_vid> or account=<id>.");
  if (visitorRaw !== null && cleanVisitorId(visitorRaw) === undefined) return apiError(400, "invalid_request", "visitor must be a visitor id of 8 to 64 letters, digits, - or _.");
  if (account !== undefined && !Number.isSafeInteger(account)) return apiError(400, "invalid_request", "account must be an account number (an integer).");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return apiError(400, "invalid_request", "limit must be a whole number from 1 to 1000.");
  const trace = await directory(c).funnelTrace({ ...(visitorRaw !== null ? { visitor: visitorRaw } : {}), ...(account !== undefined ? { account } : {}), limit });
  return json({ since: "0", ...trace });
}

/**
 * GET /admin/funnel/rows?afterAt=<ms>&afterRowid=<n>&limit=500 (ENG-1231): one page of raw funnel
 * rows after the (at, rowid) cursor, oldest first, for the one-off PostHog backfill script
 * (services/free/scripts/funnel-posthog-backfill.mjs). Each row carries its `rowid`, which the
 * caller passes back as `afterRowid` with the last row's `at` as `afterAt`. Admin only,
 * read-only; throttled by the caller, not by the route. No PII is in these rows (allowlisted props).
 */
async function adminFunnelRows(c: Ctx): Promise<Response> {
  const afterAtRaw = c.url.searchParams.get("afterAt");
  const afterRowidRaw = c.url.searchParams.get("afterRowid");
  const limitRaw = c.url.searchParams.get("limit");
  const limit = limitRaw === null ? 500 : Number(limitRaw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return apiError(400, "invalid_request", "limit must be a whole number from 1 to 1000.");
  let afterAt: number | undefined;
  if (afterAtRaw !== null) {
    afterAt = Number(afterAtRaw);
    if (!Number.isSafeInteger(afterAt) || afterAt < 0) return apiError(400, "invalid_request", "afterAt must be a Unix time in ms (a whole number >= 0).");
  }
  let afterRowid: number | undefined;
  if (afterRowidRaw !== null) {
    afterRowid = Number(afterRowidRaw);
    if (!Number.isSafeInteger(afterRowid) || afterRowid < 0) return apiError(400, "invalid_request", "afterRowid must be a whole number >= 0.");
  }
  if (afterAt === undefined && afterRowid !== undefined) return apiError(400, "invalid_request", "afterRowid needs afterAt.");
  const rows = await directory(c).funnelRowsForBackfill({ ...(afterAt !== undefined ? { afterAt } : {}), ...(afterRowid !== undefined ? { afterRowid } : {}) }, limit);
  return json({ rows });
}

/**
 * POST /admin/analytics/funnel-r2 (ENG-1259): one page of a closed UTC day's funnel rows into
 * the R2 archive. Off-peak only (00:00-06:00 UTC) unless forceNow: true; <=1 page/s server-side.
 * Body: { day: "YYYY-MM-DD", afterAt?, afterRowid?, limit?, forceNow? }.
 */
async function adminAnalyticsFunnelR2(c: Ctx, method: string, now: number): Promise<Response> {
  if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/analytics/funnel-r2.");
  const body = (await readJson(c)) ?? {};
  if (typeof body.day !== "string") return apiError(400, "invalid_request", 'Send {day: "YYYY-MM-DD"} (a UTC day).');
  const day = body.day;
  const range = parseUtcDay(day);
  if (!range) return apiError(400, "invalid_request", "day must be a UTC date YYYY-MM-DD.");
  if (range.endMs > now) return apiError(400, "invalid_request", "day must be a closed UTC day (yesterday or earlier).");
  if (body.forceNow !== undefined && typeof body.forceNow !== "boolean") return apiError(400, "invalid_request", "forceNow must be a boolean.");
  const forceNow = body.forceNow === true;
  if (!forceNow && !isFunnelBackfillOffPeak(now)) return apiError(409, "off_peak", "Outside the off-peak window (00:00-06:00 UTC); send forceNow: true to override.");
  let afterAt: number | undefined;
  if (body.afterAt !== undefined) {
    if (typeof body.afterAt !== "number" || !Number.isSafeInteger(body.afterAt) || body.afterAt < 0) return apiError(400, "invalid_request", "afterAt must be a Unix time in ms (a whole number >= 0).");
    afterAt = body.afterAt;
  }
  let afterRowid: number | undefined;
  if (body.afterRowid !== undefined) {
    if (typeof body.afterRowid !== "number" || !Number.isSafeInteger(body.afterRowid) || body.afterRowid < 0) return apiError(400, "invalid_request", "afterRowid must be a whole number >= 0.");
    afterRowid = body.afterRowid;
  }
  if (afterAt === undefined && afterRowid !== undefined) return apiError(400, "invalid_request", "afterRowid needs afterAt.");
  let limit: number | undefined;
  if (body.limit !== undefined) {
    if (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 500) return apiError(400, "invalid_request", "limit must be a whole number from 1 to 500.");
    limit = body.limit;
  }
  const result = await directory(c).analyticsFunnelR2Page({
    day,
    ...(afterAt !== undefined ? { afterAt, afterRowid: afterRowid ?? 0 } : {}),
    ...(limit !== undefined ? { limit } : {}),
    now,
  });
  if (!result.ok) {
    if (result.error === "rate_limited") return apiError(429, "rate_limited", "At most 1 page request per second; retry shortly.");
    if (result.error === "r2_unavailable") return apiError(503, "r2_unavailable", "ANALYTICS_R2 is not configured.");
    return apiError(400, "invalid_request", "day must be a UTC date YYYY-MM-DD.");
  }
  const { ok: _ok, ...page } = result;
  return json(page);
}

/**
 * POST /admin/analytics/usage-day-backfill (ENG-1288): enqueue the `usage_day` events for one
 * closed UTC day before 2027-01-01 into the analytics outbox (backfill rows carry
 * historical_migration). Off-peak only (00:00-06:00 UTC) unless forceNow: true; <=1 request/s
 * server-side (Directory). Body: { day: "YYYY-MM-DD", forceNow?: boolean }.
 */
async function adminAnalyticsUsageDayBackfill(c: Ctx, method: string, now: number): Promise<Response> {
  if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/analytics/usage-day-backfill.");
  const body = (await readJson(c)) ?? {};
  if (typeof body.day !== "string") return apiError(400, "invalid_request", 'Send {day: "YYYY-MM-DD"} (a UTC day).');
  const range = parseUtcDay(body.day);
  if (!range) return apiError(400, "invalid_request", "day must be a UTC date YYYY-MM-DD.");
  if (range.endMs > now) return apiError(400, "invalid_request", "day must be a closed UTC day (yesterday or earlier).");
  if (body.forceNow !== undefined && typeof body.forceNow !== "boolean") return apiError(400, "invalid_request", "forceNow must be a boolean.");
  const forceNow = body.forceNow === true;
  if (!forceNow && !isFunnelBackfillOffPeak(now)) return apiError(409, "off_peak", "Outside the off-peak window (00:00-06:00 UTC); send forceNow: true to override.");
  const result = await directory(c).usageDayBackfill(Math.floor(range.startMs / DAY_MS), now);
  if (!result.ok) {
    if (result.error === "rate_limited") return apiError(429, "rate_limited", "At most 1 day request per second; retry shortly.");
    if (result.error === "cost_coverage_missing") {
      return json(
        { error: { code: "cost_coverage_missing", message: "request_finance rows for this day do not cover its person_daily requests; refusing to enqueue zero-cost usage_day events." }, personRows: result.personRows, personRequests: result.personRequests, financeRows: result.financeRows },
        409,
      );
    }
    if (result.error === "day_not_closed") return apiError(400, "invalid_request", "day must be a closed UTC day (yesterday or earlier).");
    return apiError(400, "invalid_request", "day must be on or before 2027-01-01.");
  }
  const { ok: _ok, ...summary } = result;
  return json(summary);
}

/**
 * POST /admin/analytics/usage-day-cost-backfill (ENG-1292): enqueue the `usage_day_cost`
 * companion events for one closed UTC day 18 Nov 2026–1 Jan 2027 into the analytics outbox
 * (source `day_cost`, outside the daily count+sum check; rows carry historical_migration).
 * Off-peak only (00:00-06:00 UTC) unless forceNow: true; <=1 request/s server-side (Directory,
 * shared with usage-day-backfill). Body: { day: "YYYY-MM-DD", forceNow?: boolean }.
 */
async function adminAnalyticsUsageDayCostBackfill(c: Ctx, method: string, now: number): Promise<Response> {
  if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/analytics/usage-day-cost-backfill.");
  const body = (await readJson(c)) ?? {};
  if (typeof body.day !== "string") return apiError(400, "invalid_request", 'Send {day: "YYYY-MM-DD"} (a UTC day).');
  const range = parseUtcDay(body.day);
  if (!range) return apiError(400, "invalid_request", "day must be a UTC date YYYY-MM-DD.");
  if (range.endMs > now) return apiError(400, "invalid_request", "day must be a closed UTC day (yesterday or earlier).");
  if (body.forceNow !== undefined && typeof body.forceNow !== "boolean") return apiError(400, "invalid_request", "forceNow must be a boolean.");
  const forceNow = body.forceNow === true;
  if (!forceNow && !isFunnelBackfillOffPeak(now)) return apiError(409, "off_peak", "Outside the off-peak window (00:00-06:00 UTC); send forceNow: true to override.");
  const result = await directory(c).usageDayCostBackfill(Math.floor(range.startMs / DAY_MS), now);
  if (!result.ok) {
    if (result.error === "rate_limited") return apiError(429, "rate_limited", "At most 1 day request per second; retry shortly.");
    if (result.error === "cost_coverage_missing") {
      return json(
        { error: { code: "cost_coverage_missing", message: "request_finance rows for this day do not cover its person_daily requests; refusing to enqueue zero-cost usage_day_cost events." }, personRows: result.personRows, personRequests: result.personRequests, financeRows: result.financeRows },
        409,
      );
    }
    if (result.error === "day_not_closed") return apiError(400, "invalid_request", "day must be a closed UTC day (yesterday or earlier).");
    return apiError(400, "invalid_request", "day must be on or before 2027-01-01.");
  }
  const { ok: _ok, ...summary } = result;
  return json(summary);
}

/**
 * POST /admin/analytics/block-backfill (ENG-1291): one `block_changed` outbox event per person
 * who is blocked now, so PostHog's person property `blocked` is true for accounts blocked before
 * the event existed. Idempotent (uuid account:backfill:<github id>); never changes a status.
 */
async function adminAnalyticsBlockBackfill(c: Ctx, method: string, now: number): Promise<Response> {
  if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/analytics/block-backfill.");
  return json(await directory(c).blockChangedBackfill(now));
}

/**
 * GET /admin/funnel?since=<ms>&until=<ms> (or ?days=<n>&until=<ms>): the funnel's counts per
 * event and the accounts created in the window. `until` defaults to now; `since` defaults to
 * `until - days` (days 1 to 90) or 24h ago. ENG-1156: the window read is clamped to at most 24h
 * ending at `until` (since=0 reads the last 24h, never all-time) — the response's `since`/`until`
 * say what was actually read. `days` is honoured (since = until - days) up to that 24h cap.
 */
async function adminFunnel(c: Ctx): Promise<Response> {
  const now = c.now();
  const sinceRaw = c.url.searchParams.get("since");
  const untilRaw = c.url.searchParams.get("until");
  const daysRaw = c.url.searchParams.get("days");
  const until = untilRaw === null ? now : Number(untilRaw);
  if (!Number.isSafeInteger(until)) return apiError(400, "invalid_request", "until must be Unix milliseconds.");
  let days: number | null = null;
  if (daysRaw !== null && daysRaw !== "") {
    days = Number(daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return apiError(400, "invalid_request", "Use ?days=1 to 90.");
  }
  const since = sinceRaw === null ? (days === null ? until - DAY_MS : until - days * DAY_MS) : Number(sinceRaw);
  if (!Number.isSafeInteger(since) || since > until) return apiError(400, "invalid_request", "since and until must be Unix milliseconds with since <= until.");
  return json(await directory(c).funnelReport(since, until));
}

/**
 * GET /admin/try-keys (ENG-706): the day's provider cost on unclaimed try keys against the
 * $20/day cap, how many keys were issued today and how many are live, and the newest keys (with
 * the cap's live numbers). The funnel counts (issued, first request, hit cap, expired, claimed)
 * are the try_* events on GET /admin/funnel.
 */
async function adminTryKeys(c: Ctx): Promise<Response> {
  const gate = await runtime(c);
  const settings = trySettingsOf(gate.config);
  const limitRaw = c.url.searchParams.get("limit");
  const limit = limitRaw === null ? 50 : Number(limitRaw);
  if (!Number.isSafeInteger(limit) || limit < 1) return apiError(400, "invalid_request", "limit must be a positive integer.");
  const sinceRaw = c.url.searchParams.get("since");
  const untilRaw = c.url.searchParams.get("until");
  let window: { since: number; until: number } | undefined;
  if (sinceRaw !== null || untilRaw !== null) {
    const since = sinceRaw === null ? NaN : Number(sinceRaw);
    const until = untilRaw === null ? NaN : Number(untilRaw);
    if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || since > until) {
      return apiError(400, "invalid_request", "since and until must both be Unix milliseconds with since <= until.");
    }
    window = { since, until };
  }
  const report = await directory(c).tryKeyReport({ settings, cachedTokenWeight: gate.config.cachedTokenWeight, now: c.now(), limit, ...(window ?? {}) });
  return json({
    ...report,
    settings: { ...settings, countedTokens: countedLimit(settings.tryKeyRealTokens, gate.config.cachedTokenWeight) },
  });
}

/**
 * GET /admin/funnel/refused?since=<ms>&until=<ms>&account=<githubId>: the Free plan refusals in
 * the window, newest first, each with the gate that refused it (ENG-561). Support reads this to
 * tell which gate fired for one account; the counts in /admin/funnel can't be attributed.
 */
async function adminFunnelRefused(c: Ctx): Promise<Response> {
  const now = c.now();
  const sinceRaw = c.url.searchParams.get("since");
  const untilRaw = c.url.searchParams.get("until");
  const accountRaw = c.url.searchParams.get("account");
  const since = sinceRaw === null ? now - DAY_MS : Number(sinceRaw);
  const until = untilRaw === null ? now : Number(untilRaw);
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since > until) return apiError(400, "invalid_request", "since and until must be Unix milliseconds with since <= until.");
  const account = accountRaw === null ? undefined : Number(accountRaw);
  if (account !== undefined && !Number.isSafeInteger(account)) return apiError(400, "invalid_request", "account must be a GitHub id (an integer).");
  const rows = await directory(c).refusalRows({ since, until, ...(account === undefined ? {} : { account }) });
  return json({ since, until, ...(account === undefined ? {} : { account }), rows });
}

/** GET /admin/funnel/copies?since=<ms>&until=<ms>: the install_copied rows in the window, by the copy button's method (curl, npm or none). */
async function adminFunnelCopies(c: Ctx): Promise<Response> {
  const now = c.now();
  const sinceRaw = c.url.searchParams.get("since");
  const untilRaw = c.url.searchParams.get("until");
  const since = sinceRaw === null ? now - DAY_MS : Number(sinceRaw);
  const until = untilRaw === null ? now : Number(untilRaw);
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since > until) return apiError(400, "invalid_request", "since and until must be Unix milliseconds with since <= until.");
  return json({ since, until, ...(await directory(c).copyMethods(since, until)) });
}

/**
 * ENG-980: GET /admin/funnel/free-capacity-full?days=<n> (1 to 90, default 14): the 402
 * free_capacity_full refusals by UTC day, oldest first, from the funnel's limit_hit rows
 * (props.limit = "free_capacity_full"), so D0 / funnel effects can be split from product ones.
 */
async function adminFunnelFreeCapacityFull(c: Ctx): Promise<Response> {
  const now = c.now();
  const raw = c.url.searchParams.get("days");
  const days = raw === null ? 14 : Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 90) return apiError(400, "invalid_request", "Use ?days=1 to 90.");
  return json({ days, byDay: await directory(c).freeCapacityFullByDay(days, now) });
}

/** GET /admin/funnel/checkout?since=<ms>&until=<ms>: the page's checkout_clicked/checkout_redirected rows in the window (ENG-658). */
async function adminFunnelCheckout(c: Ctx): Promise<Response> {
  const now = c.now();
  const sinceRaw = c.url.searchParams.get("since");
  const untilRaw = c.url.searchParams.get("until");
  const since = sinceRaw === null ? now - DAY_MS : Number(sinceRaw);
  const until = untilRaw === null ? now : Number(untilRaw);
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since > until) return apiError(400, "invalid_request", "since and until must be Unix milliseconds with since <= until.");
  const [rows, sessions] = await Promise.all([directory(c).checkoutRows({ since, until }), directory(c).checkoutSessions({ since, until })]);
  // The join the issue asks for: of the sessions the service created, how many tabs reported
  // reaching Stripe (checkout_redirected) and how many never did. A pair a minute apart looks
  // like a session created, no redirect, then a retry.
  const summary = { sessions: sessions.length, redirected: sessions.filter((session) => session.redirectedAt !== null).length, clicked: rows.filter((row) => row.event === "checkout_clicked").length };
  return json({ since, until, summary, sessions, rows });
}

/**
 * ENG-727: GET /admin/queries (the list) and GET /admin/queries/<name> (one answer). One
 * directory read plus one call per account to its own plan meter (querySnapshot), at most
 * ADMIN_PEOPLE_CONCURRENCY at once; every answer carries its source and fetched-at time.
 * Admins are left out. Counts and logins only: never an email.
 */
async function adminQueries(c: Ctx, name: string | undefined, method: string, now: number, config: FreeConfig): Promise<Response> {
  if (method !== "GET") return apiError(405, "method_not_allowed", "GET /admin/queries or /admin/queries/<name>.");
  if (name === undefined) {
    return json({
      queries: ADMIN_QUERY_NAMES.map((query) => ({ name: query, description: ADMIN_QUERY_DESCRIPTIONS[query] })),
      fetchedAt: new Date(now).toISOString(),
    });
  }
  if (!(ADMIN_QUERY_NAMES as readonly string[]).includes(name)) return apiError(404, "not_found", `No query ${JSON.stringify(name)}. GET /admin/queries lists them.`);
  const rawLimit = c.url.searchParams.get("limit");
  const limit = rawLimit === null || rawLimit === "" ? 20 : Number(rawLimit);
  const rawDays = c.url.searchParams.get("days");
  if (name === "speed-exposure") {
    if (rawLimit !== null && rawLimit !== "") return apiError(400, "invalid_request", "limit is only for top-burners.");
    const days = rawDays === null || rawDays === "" ? 14 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > 30) return apiError(400, "invalid_request", "Use ?days=1 to 30.");
    const todayDay = Math.floor(now / DAY_MS);
    const fromDay = todayDay - (days - 1);
    const since = fromDay * DAY_MS;
    const until = now;
    const { rows, totals, attempts } = await directory(c).speedExposure({ since, until });
    return json({
      query: "speed-exposure",
      fetchedAt: new Date(now).toISOString(),
      source: "services/free /admin/queries: requests table aggregates (upstream, failover, ttft_ms, latency_ms) and the ENG-514 provider_attempts ledger, per non-admin account per UTC day, DeepSeek models only",
      units: "realTokens = prompt_tokens + completion_tokens (the /admin/people figure); ttftP50Ms = nearest-rank p50 over status=ok rows with ttft_ms; medianToksPerSec = median completion_tokens / ((latency_ms - ttft_ms) / 1000) over status=ok rows with completion_tokens >= 100 and latency_ms > ttft_ms; requestShare/tokenShare are the upstream's share of that UTC day's DeepSeek requests/realTokens (0..1); attempts are provider_attempts ledger rows",
      days,
      since: new Date(since).toISOString(),
      until: new Date(until).toISOString(),
      total: rows.length,
      rows,
      totals,
      attempts,
    });
  }
  if (rawDays !== null && rawDays !== "") return apiError(400, "invalid_request", "days is only for speed-exposure.");
  if (name === "top-burners") {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(400, "invalid_request", "Use ?limit=1 to 100.");
  } else if (rawLimit !== null && rawLimit !== "") {
    return apiError(400, "invalid_request", "limit is only for top-burners.");
  }
  if (name === "account-email-hashes") return adminAccountEmailHashes(c, now);
  const people = await directory(c).listPeople();
  const snapshots: QueryAccount[] = await mapLimited(people, ADMIN_PEOPLE_CONCURRENCY, async (person) => ({
    githubId: person.github_id,
    login: person.login,
    isAdmin: c.config.adminGithubIds.has(person.github_id),
    status: person.status,
    ...(await account(c, person.github_id).querySnapshot(now, config)),
  }));
  const factor = countedFactor(config.cachedTokenWeight);
  const meta = {
    query: name,
    fetchedAt: new Date(now).toISOString(),
    source: "services/free /admin/queries: directory people joined to each account's own weekly plan meter and active grants",
    countedFactor: factor,
    units: "realTokens are real tokens (counted / countedFactor); tokens, used and left are counted units",
  };
  if (name === "active-grants") {
    const rows = activeGrantsByCampaign(snapshots, now, factor);
    return json({ ...meta, total: rows.length, rows });
  }
  if (name === "free-over-cap-no-grant") {
    const rows = freeOverCapNoGrant(snapshots, now);
    return json({ ...meta, total: rows.length, rows });
  }
  const rows = topBurners(snapshots, limit, now, factor);
  return json({ ...meta, limit, total: rows.length, rows });
}

async function adminMetrics(c: Ctx): Promise<Response> {
  const now = c.now();
  const parse = (name: string) => {
    const raw = c.url.searchParams.get(name);
    if (!raw) return undefined;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  };
  const to = parse("to") ?? now;
  const from = parse("from") ?? to - 27 * DAY_MS;
  if (Number.isNaN(to) || Number.isNaN(from) || from > to) return apiError(400, "invalid_request", "from and to must be ISO dates with from <= to.");
  if (to - from > 366 * DAY_MS) return apiError(400, "invalid_request", "The range can't be longer than 366 days.");
  const [metrics, refusals, providerRefusals, noGithub, guard, pro, campaigns, weeklyReset, freePlanSpendDaily, supplierCost] = await Promise.all([
    directory(c).metrics({ from, to, now, adminIds: [...c.config.adminGithubIds], rawLogKeepDays: c.config.rawLogKeepDays }),
    directory(c).refusals(Math.floor(from / DAY_MS), Math.floor(to / DAY_MS)),
    // ENG-615: the accounts a provider keeps refusing, by login (no emails).
    directory(c).providerRefusalAccounts({ since: from, limit: PROVIDER_REFUSAL_TOP_ACCOUNTS, adminIds: [...c.config.adminGithubIds] }),
    directory(c).noGithubDays({ from: Math.floor(from / DAY_MS) * DAY_MS, until: Math.floor(to / DAY_MS) * DAY_MS + DAY_MS }),
    // GPT-6's pre-send checks per UTC day, and how many non-admins its trust gate would serve now.
    directory(c).gpt6GuardMetrics({ from, to: to + DAY_MS, now, adminIds: [...c.config.adminGithubIds] }),
    // dl Pro's funnel per UTC day (people who saw the prompt, clicked Upgrade, paid, cancelled) and Pro now.
    directory(c).proFunnel({ from: Math.floor(from / DAY_MS) * DAY_MS, until: Math.floor(to / DAY_MS) * DAY_MS + DAY_MS, adminIds: [...c.config.adminGithubIds] }),
    // dl.new's link campaigns per UTC day (web-signup.ts): tags and counts only.
    directory(c).campaignRows(Math.floor(from / DAY_MS), Math.floor(to / DAY_MS)),
    // The Monday "tokens reset" email per week (its Monday): sent and failed.
    directory(c).weeklyResetCounts(from, to),
    // ENG-1148: the Free plan pool's spend per UTC day (free_plan_spend_daily, kept unpruned).
    directory(c).freePlanDailyRange(Math.floor(from / DAY_MS), Math.floor(to / DAY_MS) + 1),
    // ENG-1148: per-account supplier cost per UTC day (supplier_cost_daily, kept 60 days), the
    // whole days the range covers, excluding admins.
    directory(c).supplierCostDaily({ fromDay: Math.floor(from / DAY_MS), untilDay: Math.floor(to / DAY_MS) + 1, adminIds: [...c.config.adminGithubIds] }),
  ]);
  return json({
    ...metrics,
    refusals: refusalsView(refusals),
    providerRefusals,
    noGithub,
    gpt6Guard: guard.days,
    gpt6Trusted: guard.trustedPeople,
    proFunnel: { days: pro.days, activePro: pro.activePro },
    campaigns: {
      days: campaigns.map((row) => ({ date: isoDay(row.day * DAY_MS), source: row.source, medium: row.medium, campaign: row.campaign, ref: row.ref, step: row.step, n: row.n })),
      totals: campaignTotals(campaigns),
    },
    weeklyResetEmails: weeklyReset.map((row) => ({ week: isoDay(row.week), sent: row.sent, failed: row.failed })),
    freePlanDaily: freePlanSpendDaily,
    // ENG-1148: per-account supplier cost per UTC day (supplier_cost_daily, 60 days kept); rows are
    // {date, githubId, isAdmin:false, upstream, model, requests, usd, attempts, attemptsUsd}.
    supplierCostDaily: supplierCost,
    // ENG-1148: what this endpoint's dollar figures are. costUsd, daily[].costUsd and the
    // per-account costUsd are the allowance charge (our plans.ts price table, per user), NOT what
    // suppliers billed; person_daily has no provider or model dimension. Supplier cost lives in
    // /v1/admin/customer-supplier-cost.json (request log, rawLogKeepDays) and, for the Free pool,
    // in freePlanDaily / GET /admin/spend freePlanPool (daily from deploy, weekly since 21 Dec).
    costBasis: "allowance",
    generatedAt: new Date(now).toISOString(),
    today: isoDay(now),
  });
}

// ─── Admin dashboard (browser) ──────────────────────────────────────────────
//
// GET /admin is a server-rendered page; GET /admin/dashboard/<table>.csv downloads one table.
// Both take only an admin's browser session (`__Host-dl_admin`): ENG-410 dropped the admin
// access-token bearer, since a device flow (or an admin clicking a crafted consent link) hands
// out exactly that token.
//
// Browser sign-in is the OAuth web flow against the same GitHub app, with exactly its
// registered redirect_uri, /device/callback (the app matches redirect URIs exactly). GET
// /admin/signin stores a one-time `state` (hashed, 10 minutes, purpose "admin") and sets a
// SameSite=Lax cookie binding it to this browser. /device/callback finishes an admin sign-in
// when the state's stored purpose is "admin", and the device flow otherwise; the callback must
// bring back both the state and the cookie.
// Only a GitHub id in ADMIN_GITHUB_IDS gets a session: a signed token (typ "admin", 1 hour,
// with a session id) in an HttpOnly, Secure, SameSite=Strict, __Host- cookie. It can't be used
// as a bearer token, and a bearer token can't be used as it. Every request checks the id is
// still an admin and the session wasn't signed out. Pages only read, cross-site requests carry
// no Strict cookie, and the POSTs (sign-out, block/unblock from the abuse section, the
// routing setting (primaryUpstream) switch, and the Tools tab's forms) also require a same-origin request;
// all but sign-out also carry a CSRF token bound to the session.

function adminCookie(value: string, maxAge: number): string {
  return `${ADMIN_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

const CLEAR_ADMIN_OAUTH = `${ADMIN_OAUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
const CLEAR_ADMIN_SHARED_OAUTH = `${ADMIN_SHARED_OAUTH_COOKIE}=; Domain=${ADMIN_COOKIE_DOMAIN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

interface AdminSession extends Identity {
  sid: string;
  exp: number;
  /** Whether the request authenticated with the dashboard cookie or a bearer token (POST /admin/session). */
  via: "cookie" | "bearer";
}

/** The admin behind the session cookie or an admin bearer token, or undefined (none, bad, expired, signed out, or no longer an admin). */
async function adminSession(c: Ctx): Promise<AdminSession | undefined> {
  // The dashboard's cookie, or (ENG-410, for scripts and timers) `POST /admin/session`'s token as
  // a bearer. Both must be a typ-"admin" JWT for a current admin with a live session; an access,
  // web or key token is never one.
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.request.headers.get("authorization") ?? "")?.[1];
  const cookie = readCookie(c.request, ADMIN_COOKIE);
  const token = cookie ?? bearer;
  if (!token) return undefined;
  const claims = await verifyJwt(token, await jwtVerifyKeys(c.config), Math.floor(c.now() / 1000), 0);
  if (!claims || claims.typ !== "admin" || claims.iss !== ISSUER || typeof claims.login !== "string" || typeof claims.sid !== "string") return undefined;
  const githubId = Number(claims.sub);
  if (!Number.isSafeInteger(githubId) || !c.config.adminGithubIds.has(githubId)) return undefined;
  if (!(await account(c, githubId).sessionAllowed(claims.sid, claims.iat))) return undefined;
  return { githubId, login: claims.login, sid: claims.sid, exp: claims.exp, via: cookie ? "cookie" : "bearer" };
}

/** Whether a state-changing browser request came from this site's own page. */
/**
 * ENG-555: `sameOrigin`, or a browser that sent no origin information at all but carries the
 * page's own SameSite=Lax binding cookie. Some in-app webviews (Slack's on iOS, 10 Dec) send
 * `Origin: null` (our `no-referrer` policy) and no Fetch Metadata, so `sameOrigin` alone 403s
 * a real tap. A Lax cookie is never sent on a cross-site POST, so its presence proves the form
 * was posted from our own page; any explicit cross-site signal still refuses.
 */
function sameSiteForm(c: Ctx, bindingCookie: string): boolean {
  if (sameOrigin(c)) return true;
  const origin = c.request.headers.get("origin");
  if (origin !== null && origin !== "null") return false;
  if (c.request.headers.get("sec-fetch-site") !== null) return false;
  return !!readCookie(c.request, bindingCookie);
}

function sameOrigin(c: Ctx): boolean {
  const origin = c.request.headers.get("origin");
  // `Origin: null` is what a browser sends when the page's referrer policy hides it (the
  // dashboard sends `no-referrer`). Treat it like a missing Origin and fall back to Fetch
  // Metadata, which the browser still sets for the form POST.
  if (origin !== null && origin !== "null") return origin === new URL(c.base).origin || origin === c.url.origin;
  return c.request.headers.get("sec-fetch-site") === "same-origin";
}

/** The CSRF token for the dashboard's forms: an HMAC of the admin session's id under the csrf subkey. */
async function adminCsrf(c: Ctx, session: AdminSession): Promise<string> {
  return hmacHex((await serviceKeys(c.config)).csrf, `admin-csrf:${session.sid}`);
}

/**
 * Whether a form's `csrf` is this session's token. The token from before the subkeys (a hash with
 * the raw signing key) is still taken, so a dashboard left open across that deploy keeps working.
 */
async function adminCsrfOk(c: Ctx, session: AdminSession, given: string): Promise<boolean> {
  if (timingSafeEqual(given, await adminCsrf(c, session))) return true;
  return timingSafeEqual(given, await sha256Hex(`admin-csrf:${c.config.tokenSigningKey}:${session.sid}`));
}

/** POST /admin/dashboard/people/:id/(block|unblock): a form on the dashboard, then back to it. */
async function adminWebPersonAction(c: Ctx, githubId: number, action: "block" | "unblock"): Promise<Response> {
  const session = await adminSession(c);
  if (!session) return deniedPage("Signed out", "Sign in to the dashboard again, then retry.", 401);
  const form = await readForm(c);
  if (!sameOrigin(c) || !(await adminCsrfOk(c, session, form.get("csrf") ?? ""))) {
    return deniedPage("Not changed", "Block and unblock only from the dashboard itself.", 403);
  }
  const retry = await limited(c, `admin:gh:${session.githubId}`, LIMITS.apiPerson);
  if (retry !== undefined) return rateLimited(retry);
  const status = await setBlocked(c, githubId, action === "block", { githubId: session.githubId, login: session.login, now: c.now() });
  if (!status) return deniedPage("No such person", `No free tier account has GitHub id ${githubId}.`, 404);
  return new Response(null, { status: 303, headers: { location: "/admin?view=tools#block", "cache-control": "no-store" } });
}

/**
 * POST /admin/dashboard/upstream: the dashboard's routing setting switch. Sets the primaryUpstream
 * override (logged in the admin log like any setting), then back to the dashboard. Refused when
 * the chosen upstream has no key, since it couldn't serve.
 */
async function adminWebUpstream(c: Ctx): Promise<Response> {
  const session = await adminSession(c);
  if (!session) return deniedPage("Signed out", "Sign in to the dashboard again, then retry.", 401);
  const form = await readForm(c);
  if (!sameOrigin(c) || !(await adminCsrfOk(c, session, form.get("csrf") ?? ""))) {
    return deniedPage("Not changed", "Switch the upstream only from the dashboard itself.", 403);
  }
  const retry = await limited(c, `admin:gh:${session.githubId}`, LIMITS.apiPerson);
  if (retry !== undefined) return rateLimited(retry);
  const choice = form.get("upstream");
  if (choice !== "openai" && choice !== "luminal" && choice !== "openrouter") return deniedPage("Not changed", "Choose OpenAI, Luminal or OpenRouter.", 400);
  const key = choice === "openai" ? c.config.openaiApiKey : choice === "luminal" ? c.config.luminalApiKey : c.config.openRouterApiKey;
  if (!key) {
    const secret = choice === "openai" ? "OPENAI_API_KEY" : choice === "luminal" ? "LUMINAL_API_KEY" : "OPENROUTER_API_KEY";
    const name = choice === "openai" ? "OpenAI" : choice === "luminal" ? "Luminal" : "OpenRouter";
    return deniedPage("Not changed", `The service has no ${secret}, so ${name} can't serve. Set the secret first.`, 409);
  }
  await directory(c).updateOverrides([{ key: "primaryUpstream", value: choice }], { githubId: session.githubId, login: session.login, now: c.now() });
  bustRuntimeCache(c);
  return new Response(null, { status: 303, headers: { location: "/admin?view=tools#upstream", "cache-control": "no-store" } });
}

async function adminWeb(c: Ctx, path: string, method: string): Promise<Response> {
  if (path === "/admin/signin" && method === "GET") return adminSignIn(c);
  if (path === "/admin/signout" && method === "POST") return adminSignOut(c);
  if (path === "/admin/dashboard/upstream" && method === "POST") return adminWebUpstream(c);
  if (path === "/admin/dashboard/tools" && method === "POST") return adminWebTools(c);
  const personAction = /^\/admin\/dashboard\/people\/(\d{1,15})\/(block|unblock)$/.exec(path);
  if (personAction && method === "POST") return adminWebPersonAction(c, Number(personAction[1]), personAction[2] as "block" | "unblock");
  const csv = /^\/admin\/dashboard\/([a-z-]+)\.csv$/.exec(path)?.[1];
  if (method !== "GET" || (path !== "/admin" && (csv === undefined || !isCsvTable(csv)))) {
    return apiError(404, "not_found", `${method} ${c.url.pathname} isn't a route.`);
  }

  // ENG-410: the dashboard takes only the admin browser session; a bearer is never an admin.
  const session = await adminSession(c);
  if (!session) {
    return csv === undefined
      ? signInPage(undefined, 401)
      : apiError(401, "invalid_token", "Sign in at /admin first, then download from the signed-in browser.");
  }
  const identity: Identity = session;
  const viaCookie = true;
  const csrf = await adminCsrf(c, session);
  const retry = await limited(c, `admin:gh:${identity.githubId}`, LIMITS.apiPerson);
  if (retry !== undefined) return rateLimited(retry);

  const now = c.now();
  const { config, paused } = await runtime(c);
  // ENG-1180: the Tools tab (grants, emails) is control, not a report, so it stays up under the switch.
  if (csv === undefined && c.url.searchParams.get("view") === "tools") return toolsPage(await toolsState(c, config, identity, viaCookie, csrf, { grant: { text: "" }, compose: emptyEmailForm() }));
  if (config.adminReportsOff) return apiError(503, "admin_reports_off", "Admin reports are paused to protect user traffic. Settings (/admin/config) still work; the dashboard comes back when adminReportsOff is cleared.");
  // Any other view (the old Simple, Full and Health ones included) is the home page.
  if (csv === undefined) return adminHomeResponse(c, config, paused, now, identity.login, viaCookie);
  if (!isCsvTable(csv)) return apiError(404, "not_found", `GET ${c.url.pathname} isn't a route.`);
  if (csv === "referrals" || csv === "upstreams") {
    const cached = await directory(c).dashboardCsv(csv);
    if (!cached || cached.body.length === 0) {
      return apiError(503, "cache_building", "The dashboard CSV cache is still building. Retry shortly.", {}, { "retry-after": "120" });
    }
    return new Response(cached.body, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="free-${csv}-${isoDay(now)}.csv"`,
        "x-dashboard-csv-built-at": String(cached.builtAt),
        ...dashboardHeaders(),
      },
    });
  }
  if (csv === "early-access") return earlyAccessCsv(await directory(c).earlyAccessLeads(), now);
  if (csv === "no-github" || csv === "no-github-clicks") return noGithubCsv(csv, await directory(c).noGithub({ from: 0, until: Math.floor(now / DAY_MS) * DAY_MS + DAY_MS }), now);
  if (csv === "web-signup") return webFunnelCsvResponse(c);
  if (csv === "refusals") return refusalsCsvResponse(c);
  // The health CSVs read only health-data.ts's queries.
  if (isHealthCsvTable(csv)) {
    return healthCsv(csv, await directory(c).health({ now, adminIds: [...c.config.adminGithubIds], days: healthWindow(c.url.searchParams.get("days")) }));
  }
  const weekParam = c.url.searchParams.get("week");
  const topWeek = weekParam && /^\d{4}-\d{2}-\d{2}$/.test(weekParam) ? Date.parse(`${weekParam}T00:00:00Z`) : Number.NaN;
  const [data, spend] = await Promise.all([
    directory(c).dashboard({
      now,
      adminIds: [...c.config.adminGithubIds],
      limits: {
        weeklyTokens: config.weeklyTokens,
        weeklyUsd: config.perPersonWeeklyUsdCap ?? null,
        levels: { basicTokens: config.basicWeeklyTokens, basicUsd: config.basicWeeklyUsdCap ?? null, starterTokens: config.starterWeeklyTokens, starterUsd: config.starterWeeklyUsdCap ?? null },
      },
      policy: policyOf(c.config),
      ...(Number.isFinite(topWeek) ? { topWeek } : {}),
    }),
    directory(c).spend(now),
  ]);
  return dashboardCsv(csv, data, spendView(c.config, config, paused, spend));
}

/** GET /admin: the home page, from the Directory's admin-home reads and the spend counters. */
async function adminHomeResponse(c: Ctx, config: FreeConfig, paused: boolean, now: number, login: string, signOut: boolean): Promise<Response> {
  const [data, spend, webFunnel, flaggedUses, refusals, agents] = await Promise.all([
    directory(c).adminHome({ now, adminIds: [...c.config.adminGithubIds], trialCutoff: config.trialCutoff }),
    directory(c).spend(now),
    directory(c).webFunnel(),
    directory(c).useDescriptions({ since: now - 7 * DAY_MS, minRisk: "low", limit: 50 }),
    directory(c).refusals(Math.floor(now / DAY_MS) - 29),
    directory(c).agentsReport({ now, days: 30, adminIds: [...c.config.adminGithubIds] }),
  ]);
  const view = spendView(c.config, config, paused, spend);
  return adminHomePage({
    data,
    spend: view,
    settings: {
      weeklyTokens: config.weeklyTokens,
      perPersonWeeklyUsd: config.perPersonWeeklyUsdCap ?? null,
      deepseekWeeklyUsd: config.deepseekWeeklyUsdCap ?? null,
      basicWeeklyTokens: config.basicWeeklyTokens,
      basicWeeklyUsd: config.basicWeeklyUsdCap ?? null,
      basicDeepseekWeeklyUsd: config.basicDeepseekWeeklyUsdCap ?? null,
      starterWeeklyTokens: config.starterWeeklyTokens,
      starterWeeklyUsd: config.starterWeeklyUsdCap ?? null,
      starterDeepseekWeeklyUsd: config.starterDeepseekWeeklyUsdCap ?? null,
      ...(config.allocator === "on" ? { allocatorStartTokens: config.allocatorStartTokens } : {}),
      proOpenModelsMultiplier: config.proOpenModelsMultiplier,
      proDeepseekWeeklyUsd: proDeepseekWeeklyUsd(config),
      proPriceUsdMonthly: config.offers.pro.priceUsdMonthly,
      proOffered: config.proOffered,
    },
    login,
    signOut,
    webFunnel,
    flaggedUses,
    refusals,
    agents,
    now,
  });
}

/** The dashboard's spend, caps and settings, from the effective config and the spend counters. */
function spendView(envConfig: FreeConfig, config: FreeConfig, paused: boolean, spend: SpendSummary): SpendView {
  return {
    weekUsd: spend.spentUsd,
    totalUsd: spend.totalSpentUsd,
    adminWeekUsd: spend.adminSpentUsd,
    adminTotalUsd: spend.adminTotalSpentUsd,
    weeklyCapUsd: config.globalWeeklyUsdCap ?? null,
    totalCapUsd: config.globalTotalUsdCap ?? null,
    resetsAt: spend.resetsAt,
    paused,
    pausedByEnv: envConfig.paused,
    openAdmission: config.openAdmission,
    requireGithubActivity: config.requireGithubActivity,
    maxActiveUsers: config.maxActiveUsers,
    weeklyTokens: config.weeklyTokens,
    perPersonWeeklyUsd: config.perPersonWeeklyUsdCap ?? null,
    deepseekWeeklyUsd: config.deepseekWeeklyUsdCap ?? null,
    queueThreshold: config.queueThreshold,
    primaryUpstream: config.primaryUpstream,
    luminalConfigured: envConfig.luminalApiKey !== undefined,
    serving: chooseUpstream(config.primaryUpstream, envConfig) ?? "none",
    openRouterConfigured: envConfig.openRouterApiKey !== undefined,
    openaiConfigured: envConfig.openaiApiKey !== undefined,
    creditUsd: config.luminalCreditUsd,
    creditUsedUsd: spend.creditUsedUsd,
    creditWeekUsd: spend.creditWeekUsd,
    freeCreditWeekUsd: spend.freeCreditWeekUsd,
    weeklyCreditUsd: config.luminalWeeklyCreditUsd ?? null,
    openaiCreditUsd: config.openaiCreditUsd,
    openaiCreditUsedUsd: spend.openaiCreditUsedUsd,
    openaiCreditWeekUsd: spend.openaiCreditWeekUsd,
    openaiFreeCreditWeekUsd: spend.openaiFreeCreditWeekUsd,
    openaiWeeklyCreditUsd: config.openaiWeeklyCreditUsd ?? null,
    starterWeeklyTokens: config.starterWeeklyTokens,
    starterWeeklyUsd: config.starterWeeklyUsdCap ?? null,
    starterDeepseekWeeklyUsd: config.starterDeepseekWeeklyUsdCap ?? null,
    basicWeeklyTokens: config.basicWeeklyTokens,
    basicWeeklyUsd: config.basicWeeklyUsdCap ?? null,
    basicDeepseekWeeklyUsd: config.basicDeepseekWeeklyUsdCap ?? null,
    basicMinAccountAgeDays: config.basicMinAccountAgeDays,
    fullMinAccountAgeDays: config.fullMinAccountAgeDays,
    fullMinPublicRepos: config.fullMinPublicRepos,
    fullMinContributions: config.fullMinContributions,
  };
}

/** Sign-up days the Tools tab's cohort picker lists. */
const COHORT_PICKER_DAYS = 14;

function emptyEmailForm(): ToolsState["compose"] {
  return { subject: "", text: "", audience: "full", from: "", to: "", testTo: "" };
}

/** What a Tools form post adds to the page: the forms' contents and what the action did. */
type ToolsPosted = Pick<ToolsState, "grant" | "compose"> & Partial<Pick<ToolsState, "requestNotice" | "recheck" | "leadNotice" | "block" | "eventCodeNotice">>;

/** Everything the Tools tab shows besides what was just posted. */
async function toolsState(
  c: Ctx,
  config: FreeConfig,
  identity: Identity,
  signOut: boolean,
  csrf: string | undefined,
  posted: ToolsPosted,
): Promise<ToolsState> {
  const [cohorts, me, requests, leads, noGithub, eventCodes, providerInquiries] = await Promise.all([
    directory(c).broadcastCohorts({ days: COHORT_PICKER_DAYS, adminIds: [...c.config.adminGithubIds], includeAdmins: config.userEmailsToAdmins }),
    directory(c).getPerson(identity.githubId),
    directory(c).pendingAccessRequests(c.now()),
    directory(c).earlyAccessLeads(),
    directory(c).noGithub({ from: Math.floor(c.now() / DAY_MS) * DAY_MS - 13 * DAY_MS, until: Math.floor(c.now() / DAY_MS) * DAY_MS + DAY_MS }),
    directory(c).listEventCodes(c.now()),
    directory(c).providerInquiries(),
  ]);
  return {
    login: identity.login,
    signOut,
    ...(csrf ? { csrf } : {}),
    adminEmail: me?.email ?? null,
    emailsOn: config.userEmails,
    provider: userEmailVia(c)?.provider ?? null,
    cohorts,
    requests,
    leads,
    noGithub,
    providerInquiries,
    grantUsd: config.grantWeeklyUsdCap ?? 0,
    routing: {
      primaryUpstream: config.primaryUpstream,
      openaiConfigured: c.config.openaiApiKey !== undefined,
      luminalConfigured: c.config.luminalApiKey !== undefined,
      openRouterConfigured: c.config.openRouterApiKey !== undefined,
    },
    block: { login: "" },
    eventCodes,
    ...posted,
  };
}

/**
 * Binds the in-page "yes, send" to exactly the copy and audience that were counted: an HMAC under
 * the broadcast subkey. A token from before a deploy that changes it just asks to confirm again.
 */
async function confirmToken(c: Ctx, csrf: string, form: ToolsState["compose"]): Promise<string> {
  return hmacHex((await serviceKeys(c.config)).broadcast, `broadcast-confirm:${csrf}:${JSON.stringify([form.subject, form.text, form.audience, form.from, form.to])}`);
}

/**
 * POST /admin/dashboard/tools: the Tools tab's two forms, rendered again with the result (no
 * scripts: every button posts the form). `tool=grant` gives free tokens to the pasted usernames.
 * `tool=email` with `action`: pick or clear a sign-up day, send a test to the admin (or an
 * address), preview who gets it (a dry run), confirm (a dry run that shows the count and a
 * "yes, send" button carrying a token bound to the copy and audience), and send (only with that
 * token; same copy means the same broadcast id, so "send the rest" never sends twice).
 */
async function adminWebTools(c: Ctx): Promise<Response> {
  const session = await adminSession(c);
  if (!session) return deniedPage("Signed out", "Sign in to the dashboard again, then retry.", 401);
  const form = await readForm(c);
  const csrf = await adminCsrf(c, session);
  if (!sameOrigin(c) || !(await adminCsrfOk(c, session, form.get("csrf") ?? ""))) return deniedPage("Not changed", "Use the tools only from the dashboard itself.", 403);
  const retry = await limited(c, `admin:gh:${session.githubId}`, LIMITS.apiPerson);
  if (retry !== undefined) return rateLimited(retry);
  const { config } = await runtime(c);
  const actor = { githubId: session.githubId, login: session.login, now: c.now() };
  const state = (posted: ToolsPosted) => toolsState(c, config, session, true, csrf, posted).then(toolsPage);

  if (form.get("tool") === "early-access-delete") {
    // A deletion request: every lead for that inbox goes (normalized, so name+tag@ and Gmail's dots match).
    const email = (form.get("email") ?? "").trim().slice(0, 254);
    const removed = plausibleEmail(email) ? await directory(c).deleteEarlyAccessLeads(normalizeEmail(email)) : -1;
    const leadNotice =
      removed < 0 ? { error: true, text: "Enter the email to delete." } : { error: removed === 0, text: removed === 0 ? "No early-access lead has that email." : `Deleted ${removed === 1 ? "1 lead" : `${removed} leads`}.` };
    return state({ grant: { text: "" }, compose: emptyEmailForm(), leadNotice });
  }

  if (form.get("tool") === "block") {
    // Block or unblock by GitHub username (the people table's login, any case).
    const login = (form.get("login") ?? "").trim().replace(/^@/, "").slice(0, 39);
    const action = form.get("action");
    const answer = (notice: { error: boolean; text: string }) => state({ grant: { text: "" }, compose: emptyEmailForm(), block: { login, notice } });
    if (!login || (action !== "block" && action !== "unblock")) return answer({ error: true, text: "Type a GitHub username, then Block or Unblock." });
    const person = await directory(c).personByLogin(login);
    if (!person) return answer({ error: true, text: `No free tier account has the username ${login}.` });
    if (action === "block" && c.config.adminGithubIds.has(person.githubId)) return answer({ error: true, text: `${person.login} is an admin; admins can't be blocked here.` });
    const status = await setBlocked(c, person.githubId, action === "block", actor);
    if (!status) return answer({ error: true, text: `No free tier account has the username ${login}.` });
    return state({ grant: { text: "" }, compose: emptyEmailForm(), block: { login: "", notice: { error: false, text: `${person.login} is ${status === "blocked" ? "blocked" : "unblocked"}.` } } });
  }
  if (form.get("tool") === "event-code") {
    const answer = (eventCodeNotice: NonNullable<ToolsState["eventCodeNotice"]>) => state({ grant: { text: "" }, compose: emptyEmailForm(), eventCodeNotice });
    if (form.get("action") === "end") {
      const ended = await directory(c).endEventCode(Number(form.get("id")), c.now());
      return answer(ended ? { error: false, text: "Ended: the code no longer works." } : { error: true, text: "No such open event code." });
    }
    const input = parseEventCodeInput({ note: form.get("note") ?? undefined, maxUses: form.get("max_uses") ?? undefined, days: form.get("days") ?? undefined, full: form.get("full") ?? undefined });
    if ("error" in input) return answer({ error: true, text: input.error.replace("maxUses", "Uses").replace("days", "Open for") });
    const made = await directory(c).createEventCode({ ...input, createdBy: session.githubId, now: c.now() });
    return answer({ error: false, text: `Made. Share this code; it is shown only now (${input.maxUses} uses, ${input.days} days${input.full ? ", Full" : ""}):`, code: made.code });
  }
  if (form.get("tool") === "recheck") {
    return state({ grant: { text: "" }, compose: emptyEmailForm(), recheck: await recheckBelowBar(c, config, actor) });
  }
  if (form.get("tool") === "request") {
    const id = Number(form.get("id"));
    const action = form.get("action");
    const note = (form.get("note") ?? "").trim().slice(0, 300) || null;
    const answer = (requestNotice: { error: boolean; text: string }) => state({ grant: { text: "" }, compose: emptyEmailForm(), requestNotice });
    if (!Number.isSafeInteger(id) || (action !== "grant" && action !== "decline")) return answer({ error: true, text: "Pick Grant or Decline on a request." });
    const usd = action === "grant" ? parseGrantUsd(form.get("usd") ?? undefined) : undefined;
    if (usd === "invalid") return answer({ error: true, text: GRANT_USD_FORM_ERROR });
    const result = await decideAccessRequest(c, config, id, action, note, actor, usd);
    return answer("code" in result ? { error: true, text: result.message } : { error: false, text: requestAnswerText(result) });
  }

  if (form.get("tool") === "grant") {
    const text = (form.get("logins") ?? "").slice(0, 20_000);
    const usd = parseGrantUsd(form.get("usd") ?? undefined);
    if (usd === "invalid") return state({ grant: { text, error: GRANT_USD_FORM_ERROR }, compose: emptyEmailForm() });
    const results = await grantLogins(c, config, text, actor, usd);
    return state({ grant: "status" in results ? { text, error: results.message } : { text: "", results }, compose: emptyEmailForm() });
  }

  const audience = form.get("audience");
  const day = (name: string) => {
    const value = form.get(name) ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
  };
  const draft: ToolsState["compose"] = {
    subject: (form.get("subject") ?? "").slice(0, 1000),
    text: (form.get("text") ?? "").replace(/\r\n?/g, "\n").slice(0, 20_000),
    audience: audience === "basic" || audience === "starter" || audience === "all" ? audience : "full",
    from: day("from"),
    to: day("to"),
    testTo: (form.get("test_to") ?? "").trim().slice(0, 254),
  };
  const action = form.get("action") ?? "";
  const picked = /^pick:(\d{4}-\d{2}-\d{2})$/.exec(action)?.[1];
  if (picked) return state({ grant: { text: "" }, compose: { ...draft, from: picked, to: picked } });
  if (action === "clear") return state({ grant: { text: "" }, compose: { ...draft, from: "", to: "" } });
  if (action === "test") {
    const result = await sendTestEmail(c, session.githubId, { subject: draft.subject, text: draft.text, ...(draft.testTo ? { to: draft.testTo } : {}) });
    const notice = "status" in result ? { error: true, text: result.message } : { error: false, text: `Test sent to ${result.to}.` };
    return state({ grant: { text: "" }, compose: { ...draft, notice } });
  }
  if (action !== "preview" && action !== "confirm" && action !== "send") return state({ grant: { text: "" }, compose: draft });

  const parsed = parseBroadcast({ subject: draft.subject, text: draft.text, audience: draft.audience, signedUpFrom: draft.from || undefined, signedUpTo: draft.to || undefined, dryRun: action !== "send" });
  if (!parsed.ok) return state({ grant: { text: "" }, compose: { ...draft, notice: { error: true, text: parsed.message } } });
  const token = await confirmToken(c, csrf, draft);
  const sending = action === "send" && timingSafeEqual(form.get("confirm") ?? "", token);
  const result = await runBroadcast(c, config, { ...parsed.value, dryRun: !sending });
  if ("status" in result) return state({ grant: { text: "" }, compose: { ...draft, notice: { error: true, text: result.message } } });
  if (!result.dryRun) return state({ grant: { text: "" }, compose: { ...draft, confirm: token, sent: result } });
  const preview = { count: result.count, waitingForTomorrow: result.waitingForTomorrow, sample: result.sample.map((person) => person.login) };
  if (action === "preview") return state({ grant: { text: "" }, compose: { ...draft, preview } });
  // Confirm, or a send whose copy or audience changed since it was counted: count (again) and ask.
  const changed = action === "send" ? { notice: { error: true, text: "The message or the audience changed since the count. Check the new count, then send." } } : {};
  return state({ grant: { text: "" }, compose: { ...draft, preview, ...(result.count > 0 ? { confirm: token, confirming: true } : {}), ...changed } });
}

/**
 * POST /admin/session {refresh_token}: a short-lived admin token for scripts and timers that must
 * call /admin or /v1/admin with no browser. adm.py and the usage timer rotate the shared CLI
 * sign-in at /v1/token/refresh and call this right after. Only the sign-in's current (unused)
 * refresh token is accepted, and it is only looked up (never rotated), so the CLI session it
 * belongs to keeps refreshing at /v1/token/refresh; the route has its own per-network limiter
 * (10/h, ENG-1064). Presenting a rotated token is a replay: 401, and after the same 5-minute
 * grace rotate() gives a refresh, its whole family is revoked, live sessions included. Inside
 * the grace it is refused without revoking. Unknown or expired tokens are 401; a blocked
 * account, or one not in ADMIN_GITHUB_IDS, is refused, and nothing is spent either way. The
 * answer is a JWT with typ "admin" (1 hour, signed as the dashboard cookie is; its `sid` is the
 * refresh token's session, so revoking that sign-in revokes this token), which `adminSession`
 * takes as a bearer: `{access_token, token_type: "Bearer", expires_in}`.
 */
async function adminSessionExchange(c: Ctx): Promise<Response> {
  const retry = await limited(c, `admin-session:ip:${c.ipNet}`, LIMITS.adminSessionIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = await readJson(c);
  const token = body?.refresh_token;
  const invalid = () => apiError(401, "invalid_grant", "The refresh token is invalid or expired. Sign in again.");
  if (typeof token !== "string" || !token) return invalid();
  // A read, never a rotation: adm.py and the usage timer share one CLI sign-in with
  // /v1/token/refresh, so spending (or deleting) this token here would end that session.
  const session = await auth(c).familyOf(token);
  if (!session) return invalid();
  if (typeof session.usedAt === "number") {
    // ENG-1064: a rotated token presented here is a replay. Inside the same 5-minute grace rotate()
    // gives a refresh (REFRESH_REUSE_GRACE_MS), refuse it without revoking: a concurrent holder of
    // the same sign-in may have rotated it moments ago. After the grace, end the family and its
    // live sessions: one copy of the token is in the wrong hands.
    if (c.now() - session.usedAt <= REFRESH_REUSE_GRACE_MS) return invalid();
    await auth(c).revokeFamilies([session.family]);
    await account(c, session.githubId).revokeSessions({ sids: [session.family], until: c.now() + REVOKED_SESSION_TTL_MS, now: c.now() });
    return invalid();
  }
  if (session.expiresAt <= c.now()) return invalid();
  if ((await directory(c).getPerson(session.githubId))?.status === "blocked") return blockedError();
  if (!Number.isSafeInteger(session.githubId) || !c.config.adminGithubIds.has(session.githubId)) return apiError(403, "forbidden", "Admins only.");
  // The refresh token's family is the admin token's session id: revoking that CLI sign-in (sign-out,
  // reuse after the grace) revokes this token too, through adminSession's sessionAllowed check.
  const iat = Math.floor(c.now() / 1000);
  const accessToken = await signJwt(
    { iss: ISSUER, typ: "admin", sub: String(session.githubId), login: session.login, sid: session.family, iat, exp: iat + ADMIN_SESSION_TTL_S },
    await signingKey(c.config),
  );
  return json({ access_token: accessToken, token_type: "Bearer", expires_in: ADMIN_SESSION_TTL_S });
}

/**
 * POST /admin/e2e/login-code {email} and POST /admin/e2e/plan {email, plan}: what an end-to-end test
 * (e2e/, ENG-480) needs to walk dl.new's sign-up without an inbox or a card. Throwaway addresses
 * only: an address not in E2E_ALLOWLIST (E2E_ALLOWLIST, read in config.ts) is 404 like any unknown
 * route, and with the list empty every address is. The admin bearer or dashboard is checked before
 * the address, as for every /admin route.
 */
async function adminE2E(c: Ctx, rest: string, method: string, config: FreeConfig, now: number): Promise<Response> {
  if (method !== "POST") return apiError(404, "not_found", `GET /admin/e2e/${rest} isn't a route.`);
  const body = (await readJson(c)) ?? {};
  const checked = await checkedEmail(c, body.email);
  if (checked instanceof Response) return checked;
  if (!emailBlocked(checked.norm, config.e2eAllowlist)) return apiError(404, "not_found", `${method} /admin/e2e/${rest} isn't a route.`);
  if (rest === "login-code") {
    // The live sign-in code, as /web/auth/email/start would have mailed it (replacing an older one).
    await auth(c).dropEmailCode(checked.norm, "signin");
    const issued = await auth(c).issueEmailCode({ emailNorm: checked.norm, purpose: "signin", now });
    if (!issued.ok) return apiError(429, "resend_too_soon", `Wait ${issued.retryAfter} seconds before asking for another code.`, { retryAfter: issued.retryAfter });
    return json({ code: issued.code, expiresIn: EMAIL_CODE_TTL_MS / 1000 });
  }
  const plan = body.plan;
  if (typeof plan !== "string" || !isPlanId(plan)) return apiError(400, "invalid_request", `Send {plan}: ${PLAN_IDS.join(", ")}.`);
  const accountNumber = await directory(c).resolveIdentity("email", checked.norm, now);
  if (accountNumber === undefined) return apiError(404, "no_account", "No account for this address yet. Sign in with the code first.");
  const person = account(c, accountNumber);
  if (config.adminGithubIds.has(accountNumber)) return apiError(403, "forbidden", "Test plans are never written to an admin account.");
  // A paid Checkout completes as an active subscription on its plan (applyPlanEvent, paid-web.ts):
  // the same state, with no customer or subscription id, so nothing ever bills it.
  const subscriptionId = `e2e-${accountNumber}-${plan}`;
  const eventAt = Math.floor(now / 1000);
  const applied = await person.applySubscription({ subscriptionId, state: "active", periodEnd: null, eventAt, tier: plan, paymentFailed: false });
  // The directory's mirror too, as a completed Checkout writes it: /web/account reads its plan from there.
  if (applied) await directory(c).mirrorSubscription({ githubId: accountNumber, state: "active", periodEnd: null, eventAt });
  return json({ account: await accountView(c, accountNumber) });
}

async function adminEmailCapture(c: Ctx, config: FreeConfig, now: number): Promise<Response> {
  if (!config.signinEmailCapture) return apiError(404, "not_found", "GET /admin/email-capture isn't a route.");
  const raw = (c.url.searchParams.get("to") ?? "").trim();
  if (!plausibleEmail(raw)) return apiError(400, "invalid_request", "Use ?to=<email address>.");
  const norm = normalizeEmail(raw);
  const found = await auth(c).latestSigninEmailCapture({ emailNorm: norm, now });
  if (!found) return apiError(404, "not_found", "No captured sign-in email for that address.");
  return json({ emailNorm: norm, to: found.to, subject: found.subject, text: found.text, capturedAt: new Date(found.capturedAt).toISOString(), expiresAt: new Date(found.expiresAt).toISOString() }, 200, { "cache-control": "no-store" });
}

async function adminSignIn(c: Ctx): Promise<Response> {
  const retry = await limited(c, `admin-signin:ip:${c.ipNet}`, LIMITS.adminSignInIp);
  if (retry !== undefined) return signInPage(`Too many sign-in attempts. Try again in ${Math.ceil(retry / 60)} minutes.`, 429);
  const onAdminHost = c.url.hostname === ADMIN_HOST;
  const begun = await auth(c).beginAdminOAuth(c.now(), onAdminHost ? ADMIN_ORIGIN : undefined);
  return new Response(null, {
    status: 302,
    headers: {
      location: githubAuthorizeUrl({ clientId: c.config.githubClientId }, `${onAdminHost ? OAUTH_CALLBACK_ORIGIN : c.base}${CALLBACK_PATH}`, begun.state),
      "set-cookie": onAdminHost
        ? `${ADMIN_SHARED_OAUTH_COOKIE}=${begun.browser}; Domain=${ADMIN_COOKIE_DOMAIN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
        : `${ADMIN_OAUTH_COOKIE}=${begun.browser}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/** `callbackPath` is the path GitHub sent the browser back to; the code exchange must name the same redirect_uri. */
async function adminCallback(c: Ctx, callbackPath: string): Promise<Response> {
  // GitHub's redirect back is a top-level navigation: no cross-site form can drive it.
  if (!sameOrigin(c)) return donePage("Sign-in not accepted", "Start the dashboard sign-in from /admin itself.", 403);
  const state = c.url.searchParams.get("state");
  const browser = readCookie(c.request, ADMIN_OAUTH_COOKIE) ?? readCookie(c.request, ADMIN_SHARED_OAUTH_COOKIE);
  const clear = { "set-cookie": CLEAR_ADMIN_OAUTH };
  const withClears = (response: Response): Response => {
    response.headers.append("set-cookie", CLEAR_ADMIN_SHARED_OAUTH);
    return response;
  };
  const claim = state && browser ? await auth(c).claimAdminOAuthState(state, browser, c.now()) : undefined;
  if (!claim) {
    return withClears(deniedPage("Sign-in expired", "This sign-in link is invalid, used or expired. Start again.", 400, clear));
  }
  if (c.url.searchParams.get("error")) return withClears(deniedPage("Sign-in cancelled", "GitHub sign-in was cancelled.", 400, clear));
  const code = c.url.searchParams.get("code");
  const user = code
    ? await githubUserFromCode(
        { clientId: c.config.githubClientId, clientSecret: c.config.githubClientSecret },
        code,
        `${c.base}${callbackPath}`,
        c.fetch,
        "directionallylocal-free",
      )
    : undefined;
  if (!user) return withClears(deniedPage("GitHub sign-in failed", "GitHub didn't confirm who you are. Try again.", 502, clear));
  if (!c.config.adminGithubIds.has(user.id)) return withClears(deniedPage("Admins only", `${user.login} isn't an admin of the free tier.`, 403, clear));

  if (claim.targetOrigin) {
    const handoff = await auth(c).issueAdminHandoff({ githubId: user.id, login: user.login, targetOrigin: claim.targetOrigin, now: c.now() });
    const headers = new Headers({
      location: `${claim.targetOrigin}/admin/signin/handoff?code=${encodeURIComponent(handoff)}`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    headers.append("set-cookie", CLEAR_ADMIN_OAUTH);
    headers.append("set-cookie", CLEAR_ADMIN_SHARED_OAUTH);
    return new Response(null, { status: 302, headers });
  }

  const iat = Math.floor(c.now() / 1000);
  const token = await signJwt(
    { iss: ISSUER, typ: "admin", sub: String(user.id), login: user.login, sid: `admin_${randomToken(16)}`, iat, exp: iat + ADMIN_SESSION_TTL_S },
    await signingKey(c.config),
  );
  const response = signedInPage(user.login, clear);
  response.headers.append("set-cookie", CLEAR_ADMIN_SHARED_OAUTH);
  response.headers.append("set-cookie", adminCookie(token, ADMIN_SESSION_TTL_S));
  return response;
}

/** ENG-736: finishes an admin-host sign-in on admin.directionallylocal.com with a one-time handoff code. */
async function adminSignInHandoff(c: Ctx): Promise<Response> {
  if (c.url.origin !== ADMIN_ORIGIN) return deniedPage("Not here", "Sign-in handoffs are only accepted on admin.directionallylocal.com.", 403);
  const retry = await limited(c, `admin-signin:ip:${c.ipNet}`, LIMITS.adminSignInIp);
  if (retry !== undefined) return signInPage(`Too many sign-in attempts. Try again in ${Math.ceil(retry / 60)} minutes.`, 429);
  const code = c.url.searchParams.get("code");
  const claim = code ? await auth(c).claimAdminHandoff(code, ADMIN_ORIGIN, c.now()) : undefined;
  if (!claim) return deniedPage("Sign-in expired", "This sign-in link is invalid, used or expired. Start again.", 400);
  if (!c.config.adminGithubIds.has(claim.githubId)) return deniedPage("Admins only", `${claim.login} isn't an admin of the free tier.`, 403);
  const iat = Math.floor(c.now() / 1000);
  const token = await signJwt(
    { iss: ISSUER, typ: "admin", sub: String(claim.githubId), login: claim.login, sid: `admin_${randomToken(16)}`, iat, exp: iat + ADMIN_SESSION_TTL_S },
    await signingKey(c.config),
  );
  const response = signedInPage(claim.login, {});
  response.headers.append("set-cookie", adminCookie(token, ADMIN_SESSION_TTL_S));
  return response;
}

async function adminSignOut(c: Ctx): Promise<Response> {
  if (!sameOrigin(c)) return deniedPage("Not signed out", "Sign out from the dashboard itself.", 403);
  const session = await adminSession(c);
  if (session) {
    // Remembered until the token would have expired anyway.
    await account(c, session.githubId).revokeSessions({ sids: [session.sid], until: (session.exp + 60) * 1000, now: c.now() });
  }
  return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": adminCookie("", 0), "cache-control": "no-store" } });
}

// ─── dl.new's web sign-up (web-signup.ts) ───────────────────────────────────

/** Counts one step of the web sign-up funnel (counts only). Never fails the request. */
async function countWebStep(c: Ctx, step: WebStep): Promise<void> {
  try {
    await directory(c).countWebStep(step, Math.floor(c.now() / DAY_MS));
  } catch (error) {
    console.error("web funnel: count failed", error instanceof Error ? error.name : "error");
  }
}

/** Counts one step of a link campaign (web-signup.ts; tags and counts only). Never fails the request. */
async function countCampaignStep(c: Ctx, campaign: Campaign, step: CampaignStep): Promise<void> {
  try {
    await directory(c).countCampaignStep(campaign, step, Math.floor(c.now() / DAY_MS));
  } catch (error) {
    console.error("campaigns: count failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * Writes one funnel row (funnel-events.ts) after the action it records. Never fails the request:
 * a lost count is better than a lost sign-in or an API key whose secret the person never saw.
 */
async function recordFunnel(c: Ctx, input: FunnelEventInput): Promise<void> {
  try {
    // ENG-1231 follow-up (Ash review): country comes from Cloudflare's request.cf.country ONLY, never
    // from a prop (props can come from public request bodies; fraud scoring needs an unfakeable value).
    // Any country the caller put in props is overwritten.
    const country = cleanCountry((c.request as Request & { cf?: RequestCf }).cf?.country);
    const props = country === undefined ? input.props : { ...(input.props ?? {}), country };
    await directory(c).funnelEvent(props === input.props ? input : { ...input, props });
  } catch (error) {
    console.error("funnel: write failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * ENG-889: joins a terminal device sign-in to its install: the install_finished rows carrying the
 * device code's install id get the account. Returns that install id (for the signin_finished
 * row), or undefined; never fails the sign-in.
 */
async function linkDeviceInstall(c: Ctx, deviceRef: string, accountNumber: number): Promise<string | undefined> {
  try {
    const installId = await auth(c).deviceInstall(deviceRef);
    if (installId !== null) await directory(c).linkInstall(installId, accountNumber);
    return installId ?? undefined;
  } catch (error) {
    console.error("device install link failed", error instanceof Error ? error.name : "error");
    return undefined;
  }
}

/** Writes one funnel row per event and account, ever (ENG-478); never fails the request. */
async function funnelEventOnce(c: Ctx, input: FunnelEventInput): Promise<void> {
  try {
    await directory(c).funnelEventOnce(input);
  } catch (error) {
    console.error("funnel: write failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * Counts one refusal or gate per UTC day and reason (refusals.ts): counts only, and `githubId`
 * only for the day's distinct-people count (hashed with a daily salt). Never fails the request.
 */
export async function countRefusal(c: Ctx, reason: RefusalReason, githubId?: number, client: RefusalClient | `tool:${string}` = "signin"): Promise<void> {
  try {
    await directory(c).countRefusal(reason, client, c.now(), githubId);
  } catch (error) {
    console.error("refusals: count failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * Counts one provider refusal (ENG-615) per day, upstream, model, HTTP status and account. The
 * reason is the sanitised identifier upstream-errors.ts keeps, never the provider's message, and
 * no content is passed. Never fails the request.
 */
async function countProviderRefusal(c: Ctx, githubId: number, record: { upstream: Upstream; model: string; status: number; reason?: string }): Promise<void> {
  try {
    await directory(c).countProviderRefusal({ ...record, reason: record.reason ?? "", githubId, now: c.now() });
  } catch (error) {
    console.error("provider refusals: count failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * Counts a chat refusal (refusals.ts requestRefusalReason) from the response, which is returned
 * as it is, under the caller's client: every coding agent path goes through here.
 */
async function countedChat(c: Ctx, identity: Caller, response: Response): Promise<Response> {
  if (response.status < 400 || !(response.headers.get("content-type") ?? "").includes("application/json")) return response;
  const body = parseJson(await response.clone().text()) as { error?: { code?: unknown; reason?: unknown } } | undefined;
  const reason = requestRefusalReason(response.status, body?.error);
  // A tool key's refusals count under the tool that met them (`tool:<name>`, tool-keys.ts).
  if (reason) await countRefusal(c, reason, identity.via === "try" ? undefined : identity.githubId, identity.keyKind === "tool" ? toolClient(c.request.headers) : requestClient(otherAgent(identity), reason));
  return response;
}

/** POST /v1/telemetry/web {step: "visited"}: the dl.new Worker counts each /start page it serves. */
async function webTelemetry(c: Ctx): Promise<Response> {
  const day = Math.floor(c.now() / DAY_MS);
  const ipKey = await hashNetwork(c.config, `telemetry:${day}`, c.ipNet);
  const retry = await limited(c, `telemetry:web:${ipKey}`, LIMITS.telemetryWebIp);
  if (retry !== undefined) return rateLimited(retry);
  if (Number(c.request.headers.get("content-length") ?? 0) > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const text = await c.request.text();
  if (text.length > MAX_TELEMETRY_BYTES) return apiError(413, "too_large", "A telemetry body is under 1 KB.");
  const body = parseJson(text) as { step?: unknown; campaign?: unknown } | undefined;
  // A link campaign's step: a tagged visit (the Worker), or an install or sign-in click (the page,
  // under the visit's first-touch tags). A campaign that isn't plain tags is left out, not refused.
  const step = typeof body?.step === "string" && CAMPAIGN_CLIENT_STEPS.has(body.step) ? (body.step as CampaignStep) : undefined;
  const campaign = parseCampaign(body?.campaign);
  // The other steps are counted where they happen, by the service itself.
  if (!step || (step !== "visited" && !campaign)) return apiError(400, "invalid_request", 'Send {"step": "visited"}, optionally with a "campaign".');
  if (step === "visited") await countWebStep(c, "visited");
  if (campaign) await countCampaignStep(c, campaign, step);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** The web sign-up page's origin (WEB_SIGNUP_URL's, dl.new). */
export function webOrigin(c: Ctx): string {
  return new URL(c.config.webSignupUrl).origin;
}

/** The web pages' origins (dl.new's, and WEB_API_URL's, api.dl.new): the only ones /web/* answers CORS for. */
export function webOrigins(c: Ctx): string[] {
  return [webOrigin(c), new URL(c.config.webApiUrl).origin];
}

/** A plain page for a web sign-in that can't start, with the way back to the web page. */
function webSignInProblem(c: Ctx, heading: string, message: string, status: number): Response {
  return donePage(heading, `${message} Start again at ${c.config.webSignupUrl}.`, status);
}

/**
 * GET /web/signin?return=<WEB_SIGNUP_URL or WEB_API_URL>&state=<the page's random state>[&ref=<referral>]:
 * starts the CLI's own browser sign-in (device code, GitHub, the details and invite steps,
 * admission) for the web page. `return` may only be one of the configured pages itself (no open
 * redirect): dl.new/start, or api.dl.new's key page, which finishes the sign-in itself.
 */
async function webSignIn(c: Ctx): Promise<Response> {
  const signupUrl = allowedReturn(c.url.searchParams.get("return"), [c.config.webSignupUrl, c.config.webApiUrl]);
  if (!signupUrl) return webSignInProblem(c, "Sign-in link not valid", "This sign-in link isn't valid.", 400);
  const state = c.url.searchParams.get("state") ?? "";
  if (!WEB_STATE.test(state)) return webSignInProblem(c, "Sign-in link not valid", "This sign-in link isn't valid.", 400);
  // ENG-1065: the page's S256 PKCE binding. No challenge -> compat mode (old page, no verifier stored), unless WEB_PKCE_REQUIRED.
  const challenge = c.url.searchParams.get("code_challenge");
  const method = c.url.searchParams.get("code_challenge_method");
  if ((method !== null && method !== "S256") || (challenge !== null && !/^[A-Za-z0-9_-]{43}$/.test(challenge)) || (challenge === null && WEB_PKCE_REQUIRED)) return webSignInProblem(c, "Sign-in link not valid", "This sign-in link isn't valid.", 400);
  if (await isPaused(c)) return donePage("Paused", PAUSED_MESSAGE, 503);
  const retry = await limited(c, `device:ip:${c.ipNet}`, LIMITS.deviceCodeIp);
  if (retry !== undefined) return webSignInProblem(c, "Too many sign-ins", `Too many sign-ins from this network. Try again in ${Math.ceil(retry / 60)} minutes.`, 429);
  const ref = normalizeReferralCode(c.url.searchParams.get("ref") ?? undefined) ?? null;
  // The link campaign the page's visit came from (first touch), if any: counted when the sign-in finishes.
  const campaign = campaignFromParams(c.url.searchParams);
  // ENG-988: the page's first-party visitor id (dl_vid), sent as ?vid=, kept on the device code and the account.
  const visitorId = cleanVisitorId(c.url.searchParams.get("vid")) ?? undefined;
  const issued = await auth(c).issueDeviceCode({ clientDeviceId: null, referralCode: ref, now: c.now(), web: { returnUrl: signupUrl, state, ...(campaign ? { campaign } : {}), ...(visitorId ? { visitorId } : {}), ...(challenge !== null ? { pkceChallenge: challenge } : {}) } });
  // No confirm page here (this service issued the code itself), so no grant: see beginOAuthFromServer.
  const begun = await auth(c).beginOAuthFromServer(issued.userCode, c.now());
  if (!begun) return webSignInProblem(c, "Sign-in didn't start", "Something went wrong starting the sign-in.", 500);
  return toGitHub(c, begun);
}

/** The person behind a web session (a JWT of type "web"), or a 401. */
async function webCaller(c: Ctx): Promise<Identity | Response> {
  const invalid = () => apiError(401, "invalid_token", "Your dl.new sign-in expired. Sign in with GitHub again.");
  const authorization = c.request.headers.get("authorization");
  let token: string | undefined;
  if (authorization !== null) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!match) return invalid();
    token = match[1];
  } else {
    const origin = c.request.headers.get("origin");
    if (origin !== null && webOrigins(c).includes(origin)) token = readCookie(c.request, SESSION_COOKIE);
  }
  if (!token) return invalid();
  const claims = await verifyJwt(token, await jwtVerifyKeys(c.config), Math.floor(c.now() / 1000));
  if (!claims || claims.typ !== "web" || claims.iss !== ISSUER || typeof claims.login !== "string") return invalid();
  const githubId = Number(claims.sub);
  if (!Number.isSafeInteger(githubId) || githubId <= 0) return invalid();
  // A dl.new session (paid-web.ts) carries its own id: signing out ends it everywhere.
  if (typeof claims.sid === "string" && !(await account(c, githubId).sessionAllowed(claims.sid, Number(claims.iat)))) return invalid();
  return { githubId, login: claims.login };
}

/** The admitted, unblocked person behind a web session, or the response that refuses them. */
async function webPerson(c: Ctx): Promise<{ identity: Identity; person: PersonRow } | Response> {
  const identity = await webCaller(c);
  if (identity instanceof Response) return identity;
  const guarded = await apiGuard(c, identity);
  if (guarded) return guarded;
  const person = await directory(c).getPerson(identity.githubId);
  if (!person) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  if (person.status === "blocked") return blockedError();
  return { identity, person };
}

type WebHandler = (c: Ctx) => Promise<Response>;
type WebRoute = Partial<Record<"GET" | "POST" | "PUT" | "DELETE", WebHandler>>;

const WEB_ROUTES: Record<string, WebRoute> = {
  "/web/session": { POST: webSession },
  "/web/me": { GET: webMe },
  "/web/email": { POST: webEmail },
  "/web/choice": { POST: webChoice },
  "/web/checkout": { POST: webCheckout },
  "/web/portal": { POST: webPortal },
  "/web/install-code": { POST: webInstallCode },
  "/web/keys": { GET: webKeys, POST: webCreateKey },
  "/web/provider-inquiry": { POST: webProviderInquiry },
};

/** A /web/* path's route: the table above, or /web/keys/<id>. */
function webRoute(path: string): WebRoute | undefined {
  const key = /^\/web\/keys\/([a-z0-9]{12})$/.exec(path);
  if (key) return { DELETE: (c) => webRevokeKey(c, key[1]!) };
  return WEB_ROUTES[path];
}

/** /web/*: the sign-in redirect, and the JSON endpoints the web pages call (CORS for their origins only). */
async function web(c: Ctx, path: string, method: string): Promise<Response> {
  if (path === "/web/signin") return method === "GET" ? webSignIn(c) : apiError(405, "method_not_allowed", "GET /web/signin.");
  // dl.new's own GitHub sign-in (paid-web.ts): a navigation, not a fetch.
  if (path === "/web/auth/github") return method === "GET" ? githubStart(c) : apiError(405, "method_not_allowed", "GET /web/auth/github.");
  // "Continue with Google" (paid-web.ts): navigations too. Off (a 404) without GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.
  if (path === "/web/auth/google" || path === GOOGLE_CALLBACK_PATH) {
    if (!c.config.google) return apiError(404, "not_found", "Google sign-in isn't on.");
    if (method !== "GET") return apiError(405, "method_not_allowed", `GET ${path}.`);
    return path === GOOGLE_CALLBACK_PATH ? googleCallback(c) : googleStart(c);
  }
  const route = webRoute(path) ?? paidWebRoute(path) ?? teamWebRoute(path);
  if (!route) return apiError(404, "not_found", `${method} ${c.url.pathname} isn't a route.`);
  const origin = c.request.headers.get("origin");
  const origins = webOrigins(c);
  const cors = webCors(origin, origins);
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "cache-control": "no-store" } });
  const handle = route[method as keyof WebRoute];
  if (!handle) return apiError(405, "method_not_allowed", `${Object.keys(route).join(" or ")} ${path}.`, {}, cors);
  // A page on another site gets nothing, whatever it sends (its browser wouldn't show it the answer anyway).
  if (origin !== null && !origins.includes(origin)) return apiError(403, "forbidden_origin", "Only dl.new can call this.", {}, cors);
  const response = await handle(c);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

/** GET /web/keys: the account's API keys for other tools (tool keys only), for api.dl.new. */
async function webKeys(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  c.callerId = found.identity.githubId;
  const { config } = await runtime(c);
  const keys = (await account(c, found.identity.githubId).listKeys()).filter((key) => key.kind === "tool").map(keyView);
  return json({ keys, max: config.toolKeysMax, toolKeys: config.toolKeys });
}

/** POST /web/keys {name}: a tool key, with every check and limit of POST /v1/keys {kind: "tool"}; shown once. */
async function webCreateKey(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  c.callerId = found.identity.githubId;
  const body = (await readJson(c)) ?? {};
  return createKey(c, found.identity.githubId, body.name, "tool", "on api.dl.new or with dl api-key revoke ID");
}

/** DELETE /web/keys/:id: revokes one of the account's own tool keys (a server key isn't touched here). */
async function webRevokeKey(c: Ctx, id: string): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  if (!(await account(c, found.identity.githubId).revokeKey(id, "tool"))) return apiError(404, "key_not_found", "No API key with that id on this account.");
  return json({ id, revoked: true });
}

/** POST /web/session {code, state}: the one-time code from the sign-in's redirect → a web session for the page. */
async function webSession(c: Ctx): Promise<Response> {
  const retry = await limited(c, `websession:ip:${c.ipNet}`, LIMITS.webSessionIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const invalid = () => apiError(400, "invalid_grant", "This sign-in is invalid, used or expired. Sign in with GitHub again.");
  if (typeof body.code !== "string" || !ONE_TIME_CODE.test(body.code) || typeof body.state !== "string" || !WEB_STATE.test(body.state)) return invalid();
  // ENG-1065: the page's PKCE verifier, when it sent one (RFC 7636 shape); a start with no challenge ignores it.
  const codeVerifier = typeof body.code_verifier === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(body.code_verifier) ? body.code_verifier : undefined;
  const identity = await auth(c).claimWebHandoff(body.code, body.state, c.now(), codeVerifier);
  if (!identity) return invalid();
  if ((await directory(c).getPerson(identity.githubId))?.status === "blocked") return blockedError();
  const iat = Math.floor(c.now() / 1000);
  const token = await signJwt({ iss: ISSUER, typ: "web", sub: String(identity.githubId), login: identity.login, iat, exp: iat + WEB_SESSION_TTL_S, jti: crypto.randomUUID() }, await signingKey(c.config));
  return json({ token, expires_in: WEB_SESSION_TTL_S, login: identity.login }, 200, { "set-cookie": sessionCookie(token, WEB_SESSION_TTL_S) });
}

/** GET /web/me: what the web page shows: who, the contact email, the plan, the trial, the offers and the invite link. */
async function webMe(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  const { identity, person: stored } = found;
  c.callerId = identity.githubId;
  const { config, person } = await runtime(c);
  const limits = allocated(config, limitsFor(config, person?.bonusTokens, person?.level ?? "full", person?.batchFlagged === true, onTrial(config, identity.githubId, person?.admittedAt), person?.trialBonusTokens), identity.githubId, person, c.now());
  // The week as a tool key sees it too: DeepSeek's pool (the model tools get; GPT-6 stays in
  // Autopilot), with the other agents' share applied (all of it on Pro).
  const [allowance, tools, billing] = await Promise.all([
    account(c, identity.githubId).allowance(c.now(), limits),
    account(c, identity.githubId).allowance(c.now(), { ...limits, harnessShare: config.otherHarnessShare }, "deepseek"),
    account(c, identity.githubId).billing(),
  ]);
  return json({
    login: identity.login,
    "email": stored.email,
    emailUpdates: stored.email_updates === 1,
    plan: allowance.plan,
    // ENG-745: the subscription's seat quantity and "N × Plus" label (null without a plan tier).
    seats: billing.seats,
    seatsLabel: billing.tier !== null && billing.proState !== "none" ? `${billing.seats} × ${planTitle(billing.tier)}` : null,
    trial: trialView(allowance),
    /** The free weekly tokens, for an account not on the trial (grandfathered); 0 when there are none. */
    weeklyTokens: allowance.trial ? 0 : allowance.tokensPerWeek,
    /**
     * What API keys for other tools may use this week (tool-keys.ts), for api.dl.new: `share` of
     * the allowance (otherHarnessShare; 1 on Pro), DeepSeek's weekly tokens with the share applied
     * (null: no token cap), what the account used of them this week (all of it, Autopilot too: a
     * tool key is refused once the week's use reaches its share) and when the week resets.
     */
    toolAllowance: {
      share: tools.plan === "pro" ? 1 : Math.min(1, Math.max(0, config.otherHarnessShare)),
      tokensPerWeek: tools.tokensPerWeek,
      usedThisWeek: tools.usedThisWeek,
      resetsAt: new Date(tools.resetsAt).toISOString(),
    },
    offers: offers(config, { paid: allowance.plan === "pro" }),
    subscriptions: await bestEffort("plan catalogue not available for web account", () => subscriptionOffers(c, config)),
    /** Pro's state for the account page: when it renews or ends, and whether it was set to end. */
    pro: allowance.plan === "pro" || allowance.proPeriodEnd !== null
      ? { periodEnd: allowance.proPeriodEnd === null ? null : new Date(allowance.proPeriodEnd).toISOString(), cancelAtPeriodEnd: allowance.proCancelAtPeriodEnd }
      : null,
    /** dl Pro's prompt (`{text, price, upgradeUrl}`) when the week's open models are used up; dl.new/account shows it (counted as seen). */
    proPrompt: await (async () => {
      const prompt = accountProPrompt(c, config, identity.githubId, allowance);
      if (prompt) await countPro(c, "seen", identity.githubId);
      return prompt?.view ?? null;
    })(),
    /**
     * The invite link and what a referral earns, so the page can describe it. `kind`: "trial" for
     * an account on the trial (each friend who becomes weekly active adds `bonusTokens` once to both
     * people's trial, up to `capTokens` in all; `trialBonusTokens` earned so far), "weekly" otherwise
     * (`bonusTokens` a week to both while both stay weekly active, up to `capTokens` a week).
     */
    referral: person?.referral
      ? {
          link: linkFor(config, person),
          joined: person.referral.joined,
          kind: allowance.trial ? "trial" : "weekly",
          bonusTokens: config.referralBonusTokens,
          capTokens: config.referralBonusCap,
          trialBonusTokens: allowance.trial ? person.trialBonusTokens : 0,
        }
      : null,
  });
}

/** POST /web/email {email, updates?}: the contact email, with the same checks as the sign-in's details step. */
async function webEmail(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  const { identity, person } = found;
  const body = (await readJson(c)) ?? {};
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!plausibleEmail(email)) return apiError(400, "invalid_email", "Enter an email address we can reach you at.");
  const inbox = normalizeEmail(email);
  if (!c.config.adminGithubIds.has(identity.githubId)) {
    const { config: guard } = await runtime(c);
    if (emailBlocked(inbox, guard.blockedEmails)) return apiError(400, "email_blocked", EMAIL_BLOCKED_MESSAGE);
    if (await directory(c).emailInUse(inbox, identity.githubId)) return apiError(409, "email_in_use", EMAIL_IN_USE_MESSAGE);
  }
  const updates = typeof body.updates === "boolean" ? body.updates : person.email_updates === 1;
  await directory(c).setEmail(identity.githubId, email, updates, c.now());
  return json({ email, emailUpdates: updates });
}

/** POST /web/choice {option}: "this computer" or "my Nvidia GPU" was chosen (counted only). */
async function webChoice(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  const body = (await readJson(c)) ?? {};
  if (!isInstallOption(body.option)) return apiError(400, "invalid_request", 'Send {option: "computer"} or {option: "gpu"}.');
  await countWebStep(c, body.option === "gpu" ? "chose_gpu" : "chose_computer");
  return json({ ok: true });
}

/**
 * POST /web/provider-inquiry {company, name, email, website?, models?, regions?, credits?, notes?}
 * → {ok: true}: dl.new/providers' form (provider-inquiry.ts). No sign-in. Kept in the Directory
 * (no IP), and emailed to the owner (ALERT_EMAIL to ALERT_EMAIL_TO, Reply-To the sender) for the
 * first PROVIDER_INQUIRY_EMAILS_PER_DAY a UTC day. 5 an hour per network, PROVIDER_INQUIRIES_PER_DAY
 * in all a UTC day (429 past either).
 */
async function webProviderInquiry(c: Ctx): Promise<Response> {
  if (Number(c.request.headers.get("content-length") ?? 0) > PROVIDER_INQUIRY_MAX_BYTES) return apiError(400, "invalid_request", "The inquiry is too large.");
  const text = await c.request.text();
  if (new TextEncoder().encode(text).length > PROVIDER_INQUIRY_MAX_BYTES) return apiError(400, "invalid_request", "The inquiry is too large.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const parsed = parseProviderInquiry(body);
  if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
  const retry = await limited(c, `provider-inquiry:ip:${c.ipNet}`, LIMITS.providerInquiryIp);
  if (retry !== undefined) return rateLimited(retry);
  const now = c.now();
  const saved = await directory(c).saveProviderInquiry({ now, inquiry: parsed.value });
  if (!saved.ok) return rateLimited(Math.max(1, Math.ceil((Math.floor(now / DAY_MS) * DAY_MS + DAY_MS - now) / 1000)));
  queueSlackFeedback(c, { kind: "provider-inquiry", at: now, ...parsed.value });
  const binding = c.env.ALERT_EMAIL;
  const { alertEmailTo, alertEmailFrom } = c.config;
  if (saved.email && binding && alertEmailTo) {
    const mail = providerInquiryEmail(parsed.value, now, saved.today);
    const sender = parsed.value.email;
    try {
      await sendEmail(binding, { from: alertEmailFrom, to: alertEmailTo, fromName: "dl providers", subject: mail.subject, body: mail.body, now, ...(isHeaderSafeAddress(sender) ? { replyTo: sender } : {}) });
    } catch (error) {
      // Kept already, and listed for admins: the error's name only, never what was sent.
      console.error("provider inquiry email failed", error instanceof Error ? error.name : "error");
    }
  }
  return json({ ok: true });
}

/**
 * POST /v1/agent-request {name, os?, arch?, dlVersion?, found?} → {ok: true}: dl's first run found
 * no coding agent it supports and the person named theirs (agent-request.ts). Sign-in optional:
 * a valid Bearer attaches the account, a missing or invalid one is ignored. Kept in the Directory
 * (no IP) and emailed to the owner (ALERT_EMAIL to ALERT_EMAIL_TO) for the first
 * AGENT_REQUEST_EMAILS_PER_DAY a UTC day; a failed email never fails the request. 10 an hour per
 * network, AGENT_REQUESTS_PER_DAY in all a UTC day (429 past either).
 */
async function agentRequest(c: Ctx): Promise<Response> {
  if (Number(c.request.headers.get("content-length") ?? 0) > AGENT_REQUEST_MAX_BYTES) return apiError(400, "invalid_request", "The request is too large.");
  const text = await c.request.text();
  if (new TextEncoder().encode(text).length > AGENT_REQUEST_MAX_BYTES) return apiError(400, "invalid_request", "The request is too large.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const parsed = parseAgentRequest(body);
  if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
  const retry = await limited(c, `agent-request:ip:${c.ipNet}`, LIMITS.agentRequestIp);
  if (retry !== undefined) return rateLimited(retry);
  const now = c.now();
  let who: AgentRequestAccount | null = null;
  if (c.request.headers.has("authorization")) {
    try {
      const caller = await authenticate(c, { keys: true, ungrantedKeys: true, toolKeys: true, harness: true });
      if (!(caller instanceof Response)) who = { githubId: caller.githubId, login: caller.login };
    } catch {
      // Sign-in is optional here: a token that can't be checked just leaves the account off.
    }
  }
  const saved = await directory(c).saveAgentRequest({ now, request: parsed.value, account: who });
  if (!saved.ok) return rateLimited(Math.max(1, Math.ceil((Math.floor(now / DAY_MS) * DAY_MS + DAY_MS - now) / 1000)));
  queueSlackFeedback(c, { kind: "agent-request", at: now, ...parsed.value, account: who });
  const binding = c.env.ALERT_EMAIL;
  const { alertEmailTo, alertEmailFrom } = c.config;
  if (saved.email && binding && alertEmailTo) {
    const mail = agentRequestEmail(parsed.value, who, now, saved.today);
    try {
      await sendEmail(binding, { from: alertEmailFrom, to: alertEmailTo, fromName: "dl agents", subject: mail.subject, body: mail.body, now });
    } catch (error) {
      // Kept already, and listed for admins: the error's name only, never what was sent.
      console.error("agent request email failed", error instanceof Error ? error.name : "error");
    }
  }
  return json({ ok: true });
}

/**
 * POST /v1/agent-pick {agent, firstRun, found?, dlVersion?} → 202 {ok: true}: the coding agent
 * someone picked in dl's router, or opened with `dl <agent>` (agent-picks.ts). Needs the dl key
 * (or any key or sign-in of the account); spends nothing, so it isn't held to grants or the tool
 * keys switch. Agent ids and counts only. 60 an hour per account.
 */
async function agentPick(c: Ctx): Promise<Response> {
  if (Number(c.request.headers.get("content-length") ?? 0) > AGENT_PICK_MAX_BYTES) return apiError(400, "invalid_request", "The request is too large.");
  const identity = await authenticate(c, { keys: true, ungrantedKeys: true, toolKeys: true, harness: true });
  if (identity instanceof Response) return identity;
  const text = await c.request.text();
  if (new TextEncoder().encode(text).length > AGENT_PICK_MAX_BYTES) return apiError(400, "invalid_request", "The request is too large.");
  const parsed = parseAgentPick(parseJson(text));
  if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
  const retry = await limited(c, `agent-pick:gh:${identity.githubId}`, LIMITS.agentPickPerson);
  if (retry !== undefined) return rateLimited(retry);
  await directory(c).recordAgentPick({ githubId: identity.githubId, pick: parsed.value, now: c.now() });
  return json({ ok: true }, 202);
}

/**
 * POST /v1/selftest {result: "pass" | "fail", step?, status?, reason?} → 202 {ok: true}: dl's
 * first-run setup check (selftest-report.ts), reported once so activation can be measured. Needs
 * the dl key (or any other key or sign-in of the account); spends nothing, so it isn't held to
 * grants or the tool keys switch. One funnel row per account per UTC day
 * (selftest:<githubId>:<day>), props {result} and, on a fail, {step, status?, reason?}: the HTTP
 * status the service answered with and why it failed (ENG-481). A pass carries neither. 20 an
 * hour per account.
 */
async function selfTestReport(c: Ctx): Promise<Response> {
  if (Number(c.request.headers.get("content-length") ?? 0) > SELFTEST_MAX_BYTES) return apiError(413, "too_large", "A selftest body is under 1 KB.");
  const identity = await authenticate(c, { keys: true, ungrantedKeys: true, toolKeys: true, harness: true });
  if (identity instanceof Response) return identity;
  const text = await c.request.text();
  if (new TextEncoder().encode(text).length > SELFTEST_MAX_BYTES) return apiError(413, "too_large", "A selftest body is under 1 KB.");
  const parsed = parseSelfTestReport(parseJson(text));
  if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
  const retry = await limited(c, `selftest:gh:${identity.githubId}`, LIMITS.selftestPerson);
  if (retry !== undefined) return rateLimited(retry);
  // One row a day: a re-run after a fix lands the same UTC day keeps the first outcome.
  await recordFunnel(c, {
    id: `selftest:${identity.githubId}:${Math.floor(c.now() / DAY_MS)}`,
    at: c.now(),
    event: "selftest",
    account: identity.githubId,
    props: {
      result: parsed.value.result,
      ...(parsed.value.step ? { step: parsed.value.step } : {}),
      ...(parsed.value.status !== null ? { status: parsed.value.status } : {}),
      ...(parsed.value.reason ? { reason: parsed.value.reason } : {}),
    },
  });
  return json({ ok: true }, 202);
}

/** POST /web/checkout: Stripe Checkout for Pro, coming back to the web page (?checkout=done or ?checkout=cancel). */
async function webCheckout(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  // Refused before it counts as a Pro checkout on the funnel (checkoutFor checks again, after `already_pro`).
  if (!(await runtime(c)).config.proOffered) return proNotOffered();
  // {return: "account"}: from dl.new/account, which Checkout comes back to; else the sign-up page.
  const body = (await readJson(c)) ?? {};
  const fromAccount = body.return === "account";
  if (!fromAccount) await countWebStep(c, "plan_pro");
  const page = fromAccount ? upgradeUrl(c) : c.config.webSignupUrl;
  return checkoutFor(c, found.identity, "pro", c.config.offers.topup.minQuantity, { ...c.config.stripe, successUrl: `${page}?checkout=done`, cancelUrl: `${page}?checkout=cancel` });
}

/** POST /web/portal → {url}: Stripe's Customer Portal for dl.new/account (manage or cancel Pro), coming back there. */
async function webPortal(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  const unavailable = billingReady(c);
  if (unavailable) return unavailable;
  const billing = await account(c, found.identity.githubId).billing();
  if (!billing.customerId) return apiError(404, "no_billing_account", "There is nothing to manage yet: this account hasn't bought anything.");
  try {
    return json(await createPortal(c.fetch, { config: { ...c.config.stripe, portalReturnUrl: upgradeUrl(c) }, customerId: billing.customerId }));
  } catch (error) {
    if (isMissingCustomer(error)) return apiError(404, "no_billing_account", "There is nothing to manage yet: this account hasn't bought anything.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't open the billing portal. Try again in a minute.");
    throw error;
  }
}

/**
 * POST /web/install-code {option, plan}: the personal install command's one-time code (see
 * AuthObject.issueInstallCode). The page shows `curl -fsSL https://dl.new/i/<code> | sh`.
 */
async function webInstallCode(c: Ctx): Promise<Response> {
  const found = await webPerson(c);
  if (found instanceof Response) return found;
  const retry = await limited(c, `installcode:gh:${found.identity.githubId}`, LIMITS.installCodePerson);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  if (!isInstallOption(body.option)) return apiError(400, "invalid_request", 'Send {option: "computer" | "gpu", plan?: "free" | "pro"}.');
  const plan = planFor(body.option, body.plan);
  if (body.option === "computer" && !plan) return apiError(400, "invalid_request", 'On this computer, send plan "free" or "pro".');
  const issued = await auth(c).issueInstallCode({ identity: found.identity, option: body.option, plan, now: c.now() });
  if (plan === "free") await countWebStep(c, "plan_free");
  await countWebStep(c, "command_shown");
  return json({ code: issued.code, expires_in: Math.round((issued.expiresAt - c.now()) / 1000) });
}

/**
 * POST /v1/install-code/exchange {code, device_id?}: the installed dl (Autopilot) trades the
 * install command's code, once, for a sign-in session, as the device-code poll would give it,
 * plus what the person chose (`option`, `plan`). A device id is bound as device-code sign-in
 * binds one. Used, expired or unknown codes are 400 invalid_install_code (sign in with the device
 * code instead). Codes are never logged.
 */
async function installCodeExchange(c: Ctx): Promise<Response> {
  const retry = await limited(c, `installcode:ip:${c.ipNet}`, LIMITS.installExchangeIp);
  if (retry !== undefined) return rateLimited(retry);
  if (await isPaused(c)) return pausedError();
  const body = (await readJson(c)) ?? {};
  const invalid = (reason: string) =>
    apiError(400, "invalid_install_code", reason === "used" ? "This install command was already used." : "This install command expired or isn't valid.", { reason });
  if (typeof body.code !== "string" || !ONE_TIME_CODE.test(body.code)) return invalid("unknown");
  const deviceId = typeof body.device_id === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(body.device_id) ? body.device_id : null;
  const redeemed = await auth(c).redeemInstallCode(body.code, c.now());
  if (!redeemed.ok) return invalid(redeemed.reason);
  const identity: Identity = { githubId: redeemed.githubId, login: redeemed.login };
  const person = await directory(c).getPerson(identity.githubId);
  if (!person) return apiError(403, "not_invited", "This GitHub account isn't on the free tier.");
  if (person.status === "blocked") return blockedError();
  if (deviceId && (await directory(c).bindDevice({ ...identity, deviceId, now: c.now() })) === "device_taken") {
    await countRefusal(c, "device_taken", identity.githubId);
    return apiError(403, "device_taken", DEVICE_TAKEN_MESSAGE, { reason: "device_taken" });
  }
  const session = await auth(c).issueSession(identity, c.now());
  await countWebStep(c, "code_exchanged");
  return json({ ...(await tokenBody(c, identity, session.refreshToken, session.family)), login: identity.login, option: redeemed.option, plan: redeemed.plan });
}

/** GET /admin/dashboard/refusals.csv: every kept day's refusal counts per reason. */
async function refusalsCsvResponse(c: Ctx): Promise<Response> {
  return new Response(refusalsCsv(await directory(c).refusals()), {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="free-refusals-${isoDay(c.now())}.csv"`, "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

/** GET /admin/dashboard/web-signup.csv: the web sign-up funnel per day. */
async function webFunnelCsvResponse(c: Ctx): Promise<Response> {
  return new Response(webFunnelCsv(await directory(c).webFunnel()), {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="free-web-signup-${isoDay(c.now())}.csv"`, "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}
