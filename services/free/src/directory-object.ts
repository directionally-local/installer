import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { analyticsOutboxRun } from "./analytics-outbox-run.js";
import { ANALYTICS_ALARM_MS, ANALYTICS_OUTBOX_SCHEMA, analyticsEnqueue as enqueueAnalyticsOutbox, analyticsOutboxDrain, posthogSourceQuery, readR2SideForCheck, runAnalyticsOutboxCheck, sqlOutboxStore, yesterdayUtc, type AnalyticsBucket, type AnalyticsEnqueueArgs, type AnalyticsFetch, type CheckRange, type SqlLike } from "./analytics-outbox.js";
import type { RollupUsage, RollupUsageDaily, RollupUsageWeekly } from "./vitals-usage.js";
import { ERRORS_CHUNK_MS, type ErrorsRollupChunk, type ErrorsRollupCombo } from "./vitals-errors.js";
import { ACTIVATION_EXPERIMENTS, ACTIVATION_ROLLUP_VERSION, REFERRED_SIGNUPS_START_DAY, type ActivationExperimentDay, type ActivationReferredDay, type ActivationRollupDaily, type RollupActivation } from "./vitals-activation.js";
import { internalAlerts, type ModelAvailability, type WeeklyBudget } from "./internal-alerts.js";
import { buildExportChunk, exportTablePage, isExcludedFromExport, tableNames, type ExportChunk, type ExportChunkCursor, type ExportCursor, type ExportPageLimits } from "../../shared/src/do-export.js";
import { capturesForRow, sendCapture } from "./funnel-posthog.js";
import { archiveFunnelDay, funnelLedger, funnelR2Page, parseUtcDay, FUNNEL_ARCHIVE_PACE_MS, FUNNEL_R2_MIN_INTERVAL_MS, type FunnelR2AdminResult } from "./funnel-r2.js";
import { checkoutRows as readCheckoutRows, checkoutSessions as readCheckoutSessions, cleanVisitorId, countCopyMethods, freeCapacityFullByDay as readFreeCapacityFullByDay, FUNNEL_EVENT_SCHEMA, funnelReport as readFunnelReport, recordFunnelEvent, backfillRows as readBackfillRows, refusalRows as readRefusalRows, traceRows as readTraceRows, type CopyMethodCounts, type FunnelCheckoutRow, type FunnelCheckoutSession, type FunnelBackfillRow, type FunnelEventInput, type FunnelRefusalRow, type FunnelTrace } from "./funnel-events.js";
import { experimentOutcomes as experimentOutcomesReport, type ExperimentOutcomes } from "./experiment-outcomes.js";
import { r1Arm } from "./experiments.js";
import { customerSupplierCost as readCustomerSupplierCost } from "./customer-supplier-cost.js";
import { priceDriftRows, type PriceDriftRow } from "./price-drift.js";
import { AGENT_PICK_SCHEMA, addAgentUsage, agentsReport, dlVersionWeek, foldTopCounts, saveAgentPick, type AgentPick, type AgentsReport, type DlVersionShare } from "./agent-picks.js";
import { AGENT_REQUEST_SCHEMA, listAgentRequests, saveAgentRequest, type AgentRequest, type AgentRequestAccount, type AgentRequestInput } from "./agent-request.js";
import { SLACK_FEEDBACK_SCHEMA, takeSlackPost as takeSlackPostRow } from "./slack-feedback.js";
import { listProviderInquiries, PROVIDER_INQUIRY_SCHEMA, saveProviderInquiry, type ProviderInquiry, type ProviderInquiryInput } from "./provider-inquiry.js";
import { NO_GITHUB_SCHEMA, noGithubDays, noGithubDigestLine, noGithubReport, recordNoGithubClick, saveNoGithubLead, withNoGithubLine, type NoGithubAlerts, type NoGithubDay, type NoGithubReport, type NoGithubSource } from "./no-github.js";
import { normalizeEmail } from "./email-guard.js";
import { sha256Hex } from "../../shared/src/auth.js";
import { newInviteCode, normalizeInviteCode } from "./codes.js";
import { endEventCode, EVENT_CODE_SCHEMA, insertEventCode, listEventCodes, lookupEventCode, newEventCode, signedUpWithEventCode, useEventCode, type EventCodeInput, type EventCodeRow } from "./event-codes.js";
import type { DownloadCount, InstallCount } from "./telemetry.js";
import { CAMPAIGN_KEYS_PER_DAY, CAMPAIGN_OTHER, type Campaign, type CampaignRow, type CampaignStep, type Touch, type WebFunnelRow, type WebStep } from "./web-signup.js";
import { foundUsReport, type FoundUsReport } from "./found-us.js";
import { campaignReadout as readCampaigns, type CampaignReadout, type ReadoutInput } from "./campaign-readout.js";
import { liveActivityStats, liveBurnStats, liveCacheStats, liveCohortStats, liveFunnelStats, liveRangeStats, liveReferralStats, type LiveActivityStats, type LiveBucket, type LiveBurnStats, type LiveCacheStats, type LiveCohortStats, type LiveExclusions, type LiveFunnelStats, type LiveRangeStats, type LiveReferrals } from "./live-stats.js";
import { REFUSALS_KEEP_DAYS, type RefusalRow } from "./refusals.js";
import { PROVIDER_REFUSAL_ACCOUNT_THRESHOLD, PROVIDER_REFUSALS_KEEP_DAYS, type ProviderRefusalAccount, type ProviderRefusalRow } from "./provider-refusals.js";
import { countedRequest, DL_ONLY_MIN_REQUESTS, DL_ONLY_WINDOW_MS, outsideDl } from "./abuse.js";
import { capHitHistory, dailyCohorts, dashboardData, installBreakdown, median, notAdmin, notInternalOrSynthetic, RETENTION_DAYS, signupFunnel, UPSTREAM_NAMES, type CapHitWeek, type DashboardData, type DashboardLimits, type Sql } from "./dashboard-data.js";
import type { CleanEvent, GpuCount } from "./events.js";
import { healthData, type HealthData, type HealthWindow } from "./health-data.js";
import { adminHomeData, type AdminHomeData } from "./admin-home-data.js";
import { CREDIT_THRESHOLDS, providerCreditAlert, flaggedUseAlert, moderationAlert, milestoneCrossed, paymentAlert, spendMilestoneAlert, creditAlert, creditPausedAlert, crossed, dailyDigestAlert, DIGEST_MAX_LOGINS, firstSignupAlert, signupVia, GITHUB_CHECK_ERROR_ALERT, githubCheckErrorAlert, HOST_FAILURE_RATE, HOST_MIN_REQUESTS, HOST_WINDOW_MS, hostFailureAlert, queueStartedAlert, totalSpendAlert, weeklySpendAlert, freePlanPoolAlert, type Alert, type DigestUsage, type ServingContext, type SignupHow, type UpstreamOutcome } from "./alerts.js";
import { RAW_LOG_MAX_KEEP_DAYS, RAW_LOG_MIN_KEEP_DAYS, type Upstream } from "./config.js";
import { DIRECTORY_MODEL_COLUMNS, hasLegacyDirectoryKeys, hasStoredModelId, migrateDirectoryModelId, MODEL_ID_MIGRATIONS } from "./model-id-migration.js";
import { addBurnDailyUsage, addProviderCharge, addUpstreamModelUsage, upstreamModelUsage, insertProbe, measureKey, modelMeasures, modelWeekSpend, modelWeeks, observedSpeedMedian, observedTierSpeed, personProviderWeek, probeHistory, PROVIDER_SCHEMA, providerSpend, providerWeeks, recentMeasures, CONVERSATION_KEEP_MS, SELECTOR_SHADOW_KEEP_MS, selectorMetricsApproximate, selectorMetricsPerAttempt, TRAFFIC_MIN_REQUESTS, type ModelMeasure, type ProbeRecord, type SpeedMeasure, type TierSpeedStat, type UpstreamModelUsage } from "./provider-store.js";
import type { ConversationServe } from "./conversation-affinity.js";
import { firstChoicePercent, isProviderId, isRegistryProvider, modelWeeklyCap, PROVIDERS, providerModels, providerSettings, providerSpec, type ProviderConfig, type ProviderId, type ProviderSpend, type RegistrySettingsConfig } from "./providers.js";
import { comparePerformance, evaluatePerformanceRouting, PERFORMANCE_EVAL_INTERVAL_MS, PERFORMANCE_MEASURE_TTL_MS, PERFORMANCE_MIN_PROBES, PERFORMANCE_SWITCH_EVALS, PERFORMANCE_SWITCH_SPEED_MARGIN, performanceCandidates, performanceEligible, performanceMeasure, performanceUsable, speedScore, type PerformanceRoutingView } from "./performance-routing.js";
import { nextTierProviderState, publicSpeedFromPolicy, SPEED_TIERS, tieredSpeedRules, tierFirstChoiceProviders, tierMeasureAboveFloor, tierOrder, tierStateKey, tierTtftQualifies, ultraFastStatus, type PublicSpeed, type SpeedTier, type TieredProviderState, type TieredRoutingView } from "./tiered-speed-routing.js";
import { APPROXIMATE_QUALITY_NOTE, PER_ATTEMPT_QUALITY_NOTE, compareSelectorWithOrder, evaluateSelectorTier, selectorRules, type SelectorDwellState, type SelectorMeasurementQuality, type SelectorState } from "./routing-selector.js";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL, familyOf, FREE_MODELS, isFirstChoice, modelById, providerListPrices, upstreamsOf, type Family, type Provider } from "./models.js";
import { PROVIDER_LEDGER_SCHEMA, recordProviderAttempt, type ProviderAttempt } from "./provider-ledger.js";
import { SUPPLIER_COST_KEEP_DAYS, SUPPLIER_COST_SCHEMA, addSupplierCostDailyAttempt, pruneSupplierCostDaily, recordSupplierCostDaily, supplierCostDailyOldestDay, supplierCostDailyRows, supplierCostDailyTotals, supplierCostDailyUpstreamRows, type SupplierCostDailyUpstreamRow } from "./supplier-cost-daily.js";
import { requestAnalyticsEvent, requestAnalyticsRecordId, USAGE_DAY_SCHEDULED_FROM_DAY, usageDayAnalyticsEvent, usageDayAnalyticsRecordId, usageDayCostAnalyticsEvent, usageDayCostAnalyticsRecordId, usageDayDueDay, usageDayReemitTsMs, utcDayString, type AccountType, type UsageDayBackfillResult, type UsageDayCostBackfillResult, type UsageDayCostSummary, type UsageDayEnqueueSummary } from "./usage-analytics.js";
import { costAtPrices } from "./quota.js";
import { autoPauseDecisions, isUpstreamFailure, ROUTING_SAFETY_SCHEMA, USER_ERROR_NOTICE_THROTTLE_MS, USER_ERROR_WINDOW_MS, userErrorDecisions, type AutoPauseDecision, type UserErrorDecision } from "./routing-safety.js";
import { creditBudget, creditForecast, creditMode, etaAt, forecast, queueOrder, shouldQueue, type Forecast, type Policy, type Waiting } from "./queue.js";
import { bonuses, codeFor, countingPairs, everActiveFriends, trialBonuses, type Pair, type ReferralOutcome } from "./referrals.js";
import { ALIASES, applyOverrides, readOverrides, type Overrides, type SettingChange } from "./runtime-config.js";
import { ALLOCATOR_MODEL, ALLOCATOR_REASON_CHARS, type AllocatorFacts, type AllocatorOutcome, type AllocatorState, type FinishInput } from "./allocator.js";
import { allocatorCounts, allocatorDaily, allocatorDecisions, allocatorFacts, allocatorGrace, allocatorState, allocatorStates, allocatorStatus, claimAllocation, ensureAllocatorSchema, finishAllocation, type AllocatorCounts, type AllocatorRow } from "./allocator-store.js";
import { levelChecks, levelFor, type BasicRule, type GithubSignals, type Level, type LevelReason, type LevelThresholds, type SignalThresholds } from "./admission.js";
import { DAY_MS, isoDay, WEEK_MS, weekEnd, weekStart } from "./week.js";
import { USE_CHECKPOINTS, USE_KEEP_DAYS, type UseLabel } from "./use-description.js";
import { labelKeepsOffGpt6 } from "./security-route.js";
import { activePro, countProStep, PRO_FUNNEL_SCHEMA, proDigestLine, proFunnelDays, type ProFunnelDay, type ProFunnelStep } from "./pro-funnel.js";
import { countGuard, everyonesTrust, GPT6_GUARD_SCHEMA, guardDays, noteTrustSession, personTrust, TRUST_MIN_TURNS, type Trust } from "./gpt6-trust.js";
import { GUARD_OUTCOMES, type Checker, type GuardOutcome } from "./presend-guard.js";
import { cleanReason, dayIso, MODERATION_HISTORY_DAYS, MODERATION_REASON_CHARS, MODERATION_HISTORY_ROWS, MODERATION_VERDICTS, type ModerationAction, type ModerationAnswer, type ModerationCase, type ModerationVerdict, type TriggerLabel } from "./moderation.js";
import type { BroadcastClaim, UserEmailClaim } from "./user-email-send.js";
import { FREE_TIER_KINDS, WELCOME_KINDS, type UserEmailKind } from "./user-emails.js";
import { runwayAlert, runwayFindings } from "./runway.js";
import { BURN_BASELINE_DAYS, BURN_HOUR_MS, type BurnReading, type BurnWindow } from "./burn-alert.js";
import type { BroadcastAudience } from "./broadcast.js";
import {
  TRY_KEY_SCHEMA,
  tryClaimKey as claimTryKeyRow,
  pendingTryCarries as pendingTryCarriesRows,
  markTryCarried as markTryCarriedRow,
  tryIssueKey as issueTryKeyRow,
  tryKeyById,
  tryKeyReport as readTryKeyReport,
  tryKeyState,
  tryReserve as reserveTryRow,
  trySettle as settleTryRow,
  noteTryExpired as noteTryExpiredRow,
  type TryClaimResult, type TryIssueInput, type TryIssueResult, type TryKeyReport, type TryKeyRow, type TryKeySettingsConfig, type TryKeyState, type PendingTryCarry,
  type TryReserveInput, type TryReserveResult, type TrySettleInput, type TrySettleResult,
} from "./try-key.js";
import {
  claimPaidCheckout,
  clearClaimEmailFailure,
  createPaidAccount,
  emailIdentityTaken,
  firstCheckoutOf,
  identitiesOf,
  linkIdentity,
  listPaidCheckouts,
  listRefundRequests,
  liveRows,
  markCheckoutExpired,
  markClaimEmail,
  markRefunded,
  githubVerifiedEmailUnrecorded,
  noteGithubVerifiedEmail,
  PAID_SCHEMA,
  paidCheckout,
  paidCheckoutBySubscription,
  recordPaidCheckout,
  recordRefundRequest,
  releaseClaimEmail,
  replaceEmailIdentity,
  resolveGoogleIdentity,
  resolveIdentity,
  resolveIdentityByVerifiedEmail,
  unclaimedCheckoutsForEmail,
  verifiedEmailAccount,
  usageRows,
  type PaidCheckoutRow,
  type CheckoutPromo,
  type UsageRow,
} from "./paid-store.js";
import {
  checkoutFailRow,
  checkoutFailsBlocked,
  putCheckoutFail,
  recentCheckoutFails,
  pruneCheckoutFails,
  CHECKOUT_BLOCKLIST_SCHEMA,
} from "./checkout-blocklist-store.js";
import { bindPaymentReviewAccount, listPaymentReview, paymentReviewRow, putPaymentReview, releasePaymentReview, reviewHeld, PAYMENT_REVIEW_SCHEMA, type PaymentReviewRow } from "./payment-review-store.js";
import { accountIdOf, paidLogin, randomAccountNumber, type IdentityKind } from "./accounts.js";
import { readRequestDays, type RequestDaysInput } from "./request-days.js";
import { readAccountTokens, type AccountTokensInput } from "./account-tokens.js";
import { INTERNAL_ACCOUNT_SCHEMA, InternalAccountError, internalAmong, internalByName, syntheticAccounts, type SyntheticAccountRow } from "./internal-accounts.js";
import type { PlanId } from "./plan-prices.js";
import { BONUS_SCHEMA, bonusHolders, canGrantOneMore, grantBonus, type BonusProjectionInput } from "./gpt6-bonus.js";
import { classOfKind, EMAIL_BUDGET_SCHEMA, emailCounts, emailRoom, takeEmailBudget, type EmailBudget, type EmailClass, type EmailCounts } from "./email-budget.js";
import { EMAIL_LOG_SCHEMA, normaliseAddress, parseEmailLogEntry, type EmailLogCheck, type EmailLogFilter, type EmailLogRow } from "./email-log.js";
import { PAID_ACCOUNT_BASE } from "./accounts.js";
import { PERSONAL_NOTICE_SCHEMA, currentNotice, currentNoticeFor, deleteNotice, listNotices, noticeClaimed, noticeClicked, noticeSeen, saveNotice, type ContactKind, type NoticeInput, type NoticeRow } from "./personal-notice.js";
import { FREE_PLAN_POOL_ALERT_THRESHOLDS, FREE_PLAN_SCHEMA, freePlanBurn24h, freePlanDailySpend, freePlanPoolAlertPrefix, freePlanPoolView, freePlanWeek, insertFreePlan, noteFreePlanSpend, type FreePlanDailySpend, type FreePlanPool } from "./free-plan.js";
import { C1_MIN_REQUESTS, C1_MIN_WINDOW_REQUESTS, type LowCacheModelUsage, type LowCacheWindow } from "./c1.js";
import { TEAM_SCHEMA, isTeamTier, type TeamInviteRow, type TeamMemberRow, type TeamRow, type TeamTier } from "./team-plans.js";
import {
  endTrialRow,
  hadOtherCardTrial,
  insertNoCardTrial,
  noteTrialUsage,
  recordCardTrial,
  takeNoCardTrial,
  TRIAL_SCHEMA,
  trialBudgetStatus,
  trialsAdminView,
  type NoCardRefusal,
  type TrialBudgetView,
  type TrialEndReason,
  type TrialKind,
  type TrialSettingsConfig,
} from "./trials.js";

/**
 * Who is in, and what they used. One object (`getByName("directory")`): admissions, invite
 * codes, the one-grant-per-device map, the admin kill switch, the per-request records and
 * session events, the weekly spend, and the metrics computed from them.
 *
 * Per-request records hold counts only: tokens in, cached and out, cost, model, status,
 * latency and time. Never prompt or completion content.
 *
 * A single object is enough for the first cohorts (tens to a few hundred people); the
 * per-person allowance lives in AccountObject, so the hot reserve/settle path doesn't queue
 * here except for one gate read and one record write per request.
 */

export type AdmitResult =
  | {
      ok: true;
      created: boolean;
      via: "existing" | "admin" | "open" | "invite" | "grant";
      queued: boolean;
      queueStarted: boolean;
      referralCode: string;
      /** A pre-grant's personal weekly dollar cap, to set on the account now (via "grant" only). */
      grantUsdPerWeek?: number;
      /** Set once, ever: this was the first person admitted who isn't an admin. */
      firstSignup?: Alert;
    }
  | { ok: false; reason: "needs_invite" | "invalid_invite" | "invalid_event_code" | "cohort_full" | "device_taken" | "blocked" };

/** One logged change to a runtime setting or the kill switch. */
export interface ConfigChange {
  id: number;
  key: string;
  oldValue: unknown;
  newValue: unknown;
  changedBy: number;
  changedByLogin: string;
  changedAt: string;
}

/** One pending access request as the admin Tools tab shows it. `building` and `link` are user content. */
export interface PendingAccessRequest {
  id: number;
  githubId: number;
  login: string;
  at: number;
  building: string;
  link: string | null;
  level: Level | null;
  accountAgeDays: number | null;
  contributions: number | null;
  sessionsThisWeek: number;
  /** An admin's personal weekly dollar cap (the grants table, or a pre-grant's), or null for the level's own. */
  personalUsdPerWeek: number | null;
}

/** "blocked" is an admin's abuse block: no requests, no refresh, no new sign-in. */
export type PersonStatus = "active" | "suspended" | "blocked";

/** What moderation needs to claim a review when a high label is stored (moderation.ts); absent: moderation is off. */
export interface ModerationLimits {
  cooldownMs: number;
  dailyCap: number;
  /** The reviewer's model id, stored on the decision. */
  model: string;
}

/** A stored label's outcome: alerts to send now, and a claimed moderation review to run. */
export interface LabelOutcome {
  alerts: Alert[];
  review?: { decisionId: number; label: TriggerLabel };
}

/** One moderation decision, as GET /admin/moderation lists it. No user content. */
export interface ModerationRow {
  githubId: number;
  login: string | null;
  labelId: number | null;
  sessionId: string | null;
  category: string;
  verdict: string;
  confidence: number;
  /** The reviewer's own words, quoted spans cut out (moderation.ts stripQuotes). */
  reason: string;
  action: string;
  model: string;
  /** Why the review failed (moderation.ts ModerationFailure), or null. */
  error: string | null;
  at: number;
}

export interface PersonRow {
  github_id: number;
  login: string;
  status: PersonStatus;
  admitted_at: number;
  admitted_via: string;
  /** ENG-88: where the sign-up came from (utm_source or the referring host, or "direct") and the utm_campaign; null when none. */
  signup_source: string | null;
  signup_campaign: string | null;
  /** "full", "basic" or "starter" (see admission.ts). */
  level: Level;
  /** Why the level is what it is: qualifies, account_too_new, few_repos_and_contributions, network_limit, domain_limit, invite, admin. */
  level_reason: LevelReason | null;
  /** The GitHub signals last read, as numbers only. Null until the first read. */
  account_age_days: number | null;
  public_repos: number | null;
  followers: number | null;
  contributions: number | null;
  restricted_contributions: number | null;
  /** When the signals were last read (Unix ms). */
  signals_at: number | null;
  /**
   * 1 when the creation-batch check flagged the account at its last sign-in or re-check: below
   * the bar, it then gets no free tokens at all. Admin-only; never shown to the person.
   */
  batch_flag: number;
  /**
   * 1 when the person had free tokens at sign-up (Full, basic, an admin's grant, or Starter with
   * a Starter allowance and no batch flag), 0 when not; null for sign-ups before it was stored.
   * Retention counts only the people who could use dl.
   */
  signup_tokens: number | null;
  /** The UTC day the GitHub account was created (for the creation-batch check); null when unknown. */
  github_created_day: number | null;
  /** Additional account signals (admission.ts levelChecks), numbers only; null until first read. */
  active_weeks: number | null;
  outside_contributions: number | null;
  /** When the oldest owned non-fork repository was created (Unix ms); null for none or unknown. */
  oldest_repo_at: number | null;
  /** Accounts followed plus repositories starred. */
  social: number | null;
  /** The contact email given at sign-in (prefilled from GitHub's primary verified email). */
  email: string | null;
  /** ENG-1138: the GitHub primary verified email (normalized) recorded at a GitHub account's first sign-in on this release (for a GitHub-made account, at its creation); NULL before it was recorded. */
  github_verified_email_norm?: string | null;
  /** 1 when the person ticked "send me dl updates"; 0 when they didn't; null before they were asked. */
  email_updates: number | null;
  /** When the email was last given (Unix ms). */
  email_at: number | null;
  /** 1 once the person pressed stop on an email's unsubscribe link: no more user emails. */
  email_stop: number;
  /** When the person pressed the unsubscribe link (Unix ms); NULL for older stops (not recorded before 2026-12-17) and for subscribed people. */
  email_stop_at: number | null;
  /** ENG-607: the account's first and last touch (web-signup.ts Touch JSON), and when the last was taken. */
  first_touch: string | null;
  last_touch: string | null;
  last_touch_at: number | null;
  /** ENG-697: how the person heard about dl (the optional sign-up question; "skipped" when passed) and its free text. */
  heard_from: string | null;
  heard_from_text: string | null;
  /** When the heard-from answer was given (Unix ms). */
  heard_from_at: number | null;
}

/**
 * ENG-704: the user-email kinds under the per-person frequency cap. Exempt kinds are counted in
 * nothing and keep their own rules. Broadcasts are capped separately: one per rolling week, and
 * one per rolling fortnight for paid accounts.
 */
export const EMAIL_CAPPED_KINDS: readonly (UserEmailKind | "broadcast")[] = [
  "free_80",
  "free_100",
  "free_tip",
  "plan_80",
  "plan_cap",
  "trial_card_80",
  "c1_low_cache",
  "week_80",
  "trial_80",
  "weekly_reset",
  "plan_reset",
  "gone_quiet",
  "didnt_start",
  "nudge_d1",
  "broadcast",
];

/** Answers people wait for and what their plan or trial does next: never capped, never counted. */
export const EMAIL_EXEMPT_KINDS: readonly UserEmailKind[] = ["welcome_paid", "trial_converted", "cancel_why", "access_granted", "access_granted_trial", "renewal_payment_failed", "renewal_downgrade_soon", "renewal_paid"];

/** The welcome and day-0 kinds: exempt only in the first 7 days after sign-up. */
export const EMAIL_FIRST_WEEK_KINDS: readonly UserEmailKind[] = [
  "welcome",
  "welcome_basic",
  "welcome_starter",
  "welcome_starter_small",
  "welcome_trial",
  "welcome_trial_card",
  "welcome_trial_nocard",
  "welcome_free",
  "tips_d0",
  "nudge_30",
];

export function isEmailCapped(kind: string): boolean {
  return (EMAIL_CAPPED_KINDS as readonly string[]).includes(kind);
}

export function isEmailExempt(kind: string, withinFirstWeek: boolean): boolean {
  return (EMAIL_EXEMPT_KINDS as readonly string[]).includes(kind) || (withinFirstWeek && (EMAIL_FIRST_WEEK_KINDS as readonly string[]).includes(kind));
}

const AUTOMATIC_CAPPED_KINDS = EMAIL_CAPPED_KINDS.filter((kind): kind is UserEmailKind => kind !== "broadcast");
const AUTOMATIC_CAPPED_MARKS = AUTOMATIC_CAPPED_KINDS.map(() => "?").join(", ");

export interface EmailCapFacts {
  plannedThisWeek: number;
  automaticThisWeek: number;
  plannedThisFortnight: number;
}

/** ENG-704: one refused send, counted by UTC day and kind. */
function recordEmailCapSkip(sql: Sql, day: number, kind: string): void {
  sql.exec("INSERT INTO email_cap_skips (day, kind, n) VALUES (?, ?, 1) ON CONFLICT (day, kind) DO UPDATE SET n = n + 1", day, kind);
}

/**
 * ENG-704: whether this person already got a counted (non-exempt) email on UTC day `day`.
 * Exempt kinds count for nothing, the same-day rule included: a warning may share a day with
 * welcome_paid or a first-week welcome. Only counted emails (broadcasts and capped kinds) fill
 * a day.
 */
function hasCountedEmailToday(sql: Sql, githubId: number, day: number, withinFirstWeek: boolean): boolean {
  const rows = sql.exec<{ kind: string }>("SELECT kind FROM user_emails WHERE github_id = ? AND day = ? AND status IN ('pending', 'sent')", githubId, day).toArray();
  return rows.some((row) => !isEmailExempt(row.kind, withinFirstWeek));
}

/**
 * ENG-704: the capped emails a person has in the rolling 7-day window and, for broadcasts, the
 * rolling 14-day window, by claimed_at. Exempt kinds and codes are not counted.
 * `excludeBroadcastId` leaves out one broadcast's own row so a retry of the same broadcast is
 * not blocked by itself.
 */
function emailCapFactsSql(sql: Sql, githubId: number, now: number, excludeBroadcastId?: string): EmailCapFacts {
  const weekStartAt = now - 7 * DAY_MS;
  const fortnightStartAt = now - 14 * DAY_MS;
  const exclude = excludeBroadcastId === undefined ? "" : " AND period <> ?";
  const excludeBindings = excludeBroadcastId === undefined ? [] : [excludeBroadcastId];
  const row = sql
    .exec<{ planned_week: number; automatic_week: number; planned_fortnight: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN kind = 'broadcast' AND claimed_at > ?${exclude} THEN 1 ELSE 0 END), 0) AS planned_week,
         COALESCE(SUM(CASE WHEN kind <> 'broadcast' AND claimed_at > ? THEN 1 ELSE 0 END), 0) AS automatic_week,
         COALESCE(SUM(CASE WHEN kind = 'broadcast' AND claimed_at > ?${exclude} THEN 1 ELSE 0 END), 0) AS planned_fortnight
       FROM user_emails
       WHERE github_id = ?
         AND status IN ('pending', 'sent')
         AND claimed_at > ?
         AND (kind = 'broadcast' OR kind IN (${AUTOMATIC_CAPPED_MARKS}))`,
      weekStartAt,
      ...excludeBindings,
      weekStartAt,
      fortnightStartAt,
      ...excludeBindings,
      githubId,
      fortnightStartAt,
      ...AUTOMATIC_CAPPED_KINDS,
    )
    .toArray()[0];
  return {
    plannedThisWeek: Number(row?.planned_week ?? 0),
    automaticThisWeek: Number(row?.automatic_week ?? 0),
    plannedThisFortnight: Number(row?.planned_fortnight ?? 0),
  };
}

export interface RequestRecord {
  githubId: number;
  /** Admin usage is kept apart from the global caps. */
  isAdmin: boolean;
  at: number;
  model: string;
  /** The client's asked model (body.model) when it differs from the one that served (`model`), e.g. a Kimi ask served by DeepSeek. */
  askedModel?: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  chargedTokens: number;
  costUsd: number;
  /** ok | upstream_error | stream_error | abandoned */
  status: string;
  latencyMs: number | null;
  /** The OpenRouter host that served or failed the request, as a slug, when OpenRouter said. */
  host?: string;
  /** Set when the request failed in a way the host is blamed for. */
  hostFailure?: HostFailure;
  /** Paid usage (Pro or a top-up): logged and shown, but not counted against the free caps. */
  paid?: boolean;
  /**
   * ENG-1195: the account's plan tier at request time ("none" | "free" | "lite" | "starter" |
   * "plus" | "max" | "fast" | "pro", a team tier as-is); NULL on rows before the column shipped.
   */
  planTier?: string;
  /**
   * Who served (or failed) the request; "openrouter" when unset. Only OpenRouter's `costUsd`
   * is cash: the global caps count it alone. A Luminal request's `costUsd` is its cost at
   * OpenRouter prices (what the person's dollar allowance was charged), and `creditUsd` is
   * what it took from the Luminal credit.
   */
  upstream?: Upstream;
  /** Luminal credit used, USD (0 for OpenRouter). */
  creditUsd?: number;
  /** Milliseconds to the upstream's response headers, and to the first content chunk. */
  ttfbMs?: number | null;
  ttftMs?: number | null;
  /** The upstream failed the request (429, 5xx, a timeout, a network error or a failed stream). */
  upstreamError?: boolean;
  /**
   * ENG-571: the client was handed this failure — no later attempt served the request. Only set on
   * a final exit (the transient helpers without a retry, a provider refusal of our key, a degenerate
   * or empty answer with no retry left); the user-visible error signal counts these, not attempts.
   */
  visibleError?: boolean;
  /**
   * What the upstream gave, for the slow-down alert: a 429 apart from errors and timeouts.
   * Unset: "error" with `upstreamError`, else "ok".
   */
  upstreamOutcome?: UpstreamOutcome;
  /** The upstream's own request id from its response headers (ENG-668); NULL when it sent none. */
  upstreamId?: string | null;
  /** The upstream's HTTP status when it answered (e.g. 429, 500, 200); NULL on a timeout/network error. */
  upstreamStatus?: number | null;
  /** A backup provider or a fallback model served it (a plan fallback, or a provider failover). */
  failover?: boolean;
  /** Sent with a server key (dlk_, dl's server mode) rather than a sign-in's access token. */
  viaKey?: boolean;
  /** ENG-986: the id of the API key that made the request (never the secret); unset for sign-in tokens. */
  keyId?: string | null;
  /**
   * The coding agent other than Autopilot that sent it, through dl (`dl claude`: "claude-code");
   * unset for Autopilot. Counts only: the admin view's breakdown and the allowance share.
   */
  harness?: string;
  /**
   * The coding agent it counts under for router tracking (agent-picks.ts requestAgent): autopilot,
   * claude-code, opencode, pi, t3, crush, another tool's name, or other. Kept in agent_daily only.
   */
  agent?: string;
  /** The weekly dollar budget it was charged to (the requested model's); unset: the served model's. */
  family?: Family;
  /** ENG-914 the caller's speed tier from speedTierFor. */
  speedTier?: SpeedTier;
  /** ENG-815 cache-aware routing: conversation affinity update from a served request (only set on a successful settle). */
  conversation?: ConversationServe;
  /** Held to a free trial (trials.ts): its counted tokens and cost go to the trial's budget. */
  trial?: TrialKind;
  /** Served on dl.new's Free plan (free-plan.ts): its cost goes to the Free plan's global weekly cap. */
  freePlan?: boolean;
  /** The client's session id, when it sent one (allocator.ts sessionKeyOf): the token allocator's session counts. */
  sessionKey?: string | null;
  /** Its session for GPT-6's trust gate (gpt6-trust.ts): the session id, or "harness:<key id>". Not stored on the row. */
  trustSession?: string;
  /** ENG-514: the provider attempt this record settles, for the global ledger (provider-ledger.ts). */
  providerAttempt?: ProviderAttempt;
  /** ENG-992: provider-side cache signal of this request (set by AccountObject.settle); null/absent for rows before it shipped or requests not checked. */
  cacheSignal?: "cold" | "hit" | "miss" | "failover";
  /** ENG-862: per-attempt timings (ms since epoch); NULL means unobserved, never 0. */
  receivedAtMs?: number | null;
  settleAtMs?: number | null;
  streamEndAtMs?: number | null;
  attemptIndex?: number | null;
  attemptStartMs?: number | null;
  headersMs?: number | null;
  firstContentMs?: number | null;
  lastContentMs?: number | null;
  attemptEndMs?: number | null;
  /** ENG-1164: only on an abandoned row (the handler stopped before settling): the stage the request was in at its last progress report ("reserved" | "upstream" | "headers" | "streaming" | "buffering"). NULL/absent when unobserved. */
  disconnectStage?: string | null;
  /** ENG-1164: milliseconds from `at` (the reservation's created_at) to the last progress report before the handler stopped; NULL/absent when unobserved. */
  disconnectElapsedMs?: number | null;
}

/**
 * A request the host is blamed for: an HTTP 5xx from it, an error body, or a stream that
 * failed before it finished. Counts only, never content.
 */
export interface HostFailure {
  kind: "http_5xx" | "error_body" | "stream";
  /** The upstream HTTP status for `http_5xx`, else null. */
  upstreamStatus: number | null;
}

/** A person's place in the queue for free tokens. */
export interface QueuePlace {
  /** 1 is next. */
  position: number;
  /** Unix ms: the Monday they can expect free tokens. */
  etaAt: number;
  waiting: number;
}

/** What `gate` adds for the caller: queue place, referral numbers and this week's bonus. */
/** The columns `levelSignals` reads. */
export const LEVEL_SIGNAL_COLUMNS = [
  "github_id",
  "login",
  "admitted_at",
  "level",
  "level_reason",
  "account_age_days",
  "public_repos",
  "followers",
  "contributions",
  "restricted_contributions",
  "github_created_day",
  "active_weeks",
  "outside_contributions",
  "oldest_repo_at",
  "social",
] as const;
export type LevelSignalRow = Pick<PersonRow, (typeof LEVEL_SIGNAL_COLUMNS)[number]>;
/** A LevelSignalRow plus what the admin's below-bar re-check needs (not read by the dashboard). */
export type RecheckRow = LevelSignalRow & Pick<PersonRow, "status" | "batch_flag" | "signals_at">;

export interface PersonState {
  /** The contact email given at sign-in; null when none. */
  email: string | null;
  queue: QueuePlace | null;
  bonusTokens: number;
  /**
   * The one-time trial's referral bonus (see `trialBonuses` in referrals.ts): added to the trial's
   * tokens when the person is on the trial; unused for everyone else.
   */
  trialBonusTokens: number;
  referral: { code: string; joined: number; activeThisWeek: number } | null;
  /** An admin blocked this account (people.status "blocked"). */
  blocked: boolean;
  /** "full", "basic" or "starter": what the account may use. */
  level: Level;
  /** Why the level is what it is (qualifies, account_too_new, network_limit, invite, admin). */
  levelReason: LevelReason | null;
  /** The creation-batch check flagged the account: below the bar, no free tokens. Never shown to the person. */
  batchFlagged: boolean;
  /** The GitHub signals last read, as numbers only; null until the first read. */
  signals: {
    accountAgeDays: number | null;
    publicRepos: number | null;
    followers: number | null;
    contributions: number | null;
    restrictedContributions: number | null;
    checkedAt: number | null;
  } | null;
  /**
   * Free tokens used outside dl (see `outsideDl` in abuse.ts): no session event in the last 24
   * hours, and at least DL_ONLY_MIN_REQUESTS free chat requests with a sign-in token that no
   * session event covers (made more than 24 hours after the latest one, or with none ever).
   */
  outsideDl: boolean;
  /** When the person was admitted (people.admitted_at, Unix ms): before the trial cutoff is grandfathered. Null when not in the Directory. */
  admittedAt: number | null;
  /** The token allocator's step and this week's grace (allocator.ts); null when nothing was decided. */
  allocator?: AllocatorState | null;
  /** An internal service account (internal-accounts.ts): no weekly cap. Only present (true) for one. */
  internal?: true;
}

export interface Gate {
  paused: boolean;
  /** Free spend by everyone but admins on every provider (SpendSummary.capWeekUsd, capTotalUsd): what the global caps count. */
  weekUsd: number;
  totalUsd: number;
  /** Luminal credit used by everyone, admins and paid usage included, since the start. */
  creditUsedUsd: number;
  /** Free Luminal credit spend this week (no admins, no paid usage): what the queue watches in credit mode. */
  weekCreditUsd: number;
  /** OpenAI credit used by everyone since the start, and free OpenAI spend this week. */
  openaiCreditUsedUsd: number;
  openaiWeekCreditUsd: number;
  /** People waiting in the queue for free tokens. */
  waiting: number;
  overrides: Overrides;
  person?: PersonState;
  /** Every provider's credit used, since the start and this week (providers.ts). */
  providerSpend: ProviderSpend;
  /** The caller's spend on each registry provider this week, and on each model with its own cap ("model:<id>"), for the per-person caps (with `githubId`). */
  personProviderWeekUsd?: Partial<Record<string, number>>;
  /** Providers skipped for now after naming a wait (Open Relay's 429 "retry after Ns"); absent when none. */
  cooledDown?: string[];
  /** ENG-1031: the active cooldown rows' end times (ms), keyed like `cooledDown` ("provider" or "provider:model"); absent when none. */
  cooledUntil?: Record<string, number>;
  /** Upstreams that served a model successfully in the last 24h (ENG-385's canary cap); absent when none. */
  recentlyOk?: Array<{ upstream: string; model: string }>;
  /** ENG-781: when `performanceRouting` is on, the 24h measures and the active first choice per model; absent when off. */
  performance?: PerformanceRoutingView;
  /** ENG-904: when `tieredSpeedRouting` is on, the recent speed measures and the per-(model, tier, provider) states; absent when off. */
  tiered?: TieredRoutingView;
}

/** ENG-815: what GET /admin/routing-shadow shows about the adaptive selector in shadow mode. */
export interface RoutingShadowAdmin {
  enabled: boolean;
  quality: SelectorMeasurementQuality;
  note: string;
  rules: {
    recentWindowMs: number;
    baselineWindowMs: number;
    evaluationIntervalMs: number;
    switchEvaluations: number;
    dwellEvaluations: number;
    minSuccessPercent: number;
    minTokensPerSecond: Record<SpeedTier, number>;
    targetTokensPerSecond: Record<SpeedTier, number>;
    priority: Record<SpeedTier, readonly string[]>;
    excludeFromFirstFree: readonly string[];
  };
  latest: Array<{
    at: string;
    model: string;
    tier: string;
    quality: string;
    approximate: boolean;
    firstChoice: string | null;
    backups: string[];
    tieredFirstChoice: string | null;
    tieredBackups: string[];
    differs: boolean;
    reasons: string[];
    candidates: unknown;
    recentWindowMs: number;
    baselineWindowMs: number;
  }>;
  recent: Array<{
    at: string;
    model: string;
    tier: string;
    quality: string;
    approximate: boolean;
    firstChoice: string | null;
    backups: string[];
    tieredFirstChoice: string | null;
    tieredBackups: string[];
    differs: boolean;
    reasons: string[];
    candidates: unknown;
    recentWindowMs: number;
    baselineWindowMs: number;
  }>;
  /** ENG-815 dwell counters per model and tier (since the first shadow evaluation on this state). */
  summary: Array<{
    model: string;
    tier: string;
    firstChoice: string | null;
    challenger: string | null;
    streak: number;
    switches: number;
    dwellHolds: number;
    evaluations: number;
    since: string | null;
    updatedAt: string | null;
  }>;
}

/** ENG-781: what GET /admin/providers shows about performance routing: inputs, scores, order and the active first choice. */
export interface PerformanceRoutingAdmin {
  enabled: boolean;
  rules: { evaluationIntervalMs: number; switchSpeedMargin: number; switchEvaluations: number; minTrafficRequests: number; minProbes: number };
  models: Array<{
    id: string;
    name: string;
    active: string | null;
    pending: string | null;
    streak: number;
    evaluatedAt: string | null;
    /** Measured, eligible upstreams in score order, then the unmeasured ones in their configured order. */
    order: string[];
    upstreams: Array<{
      provider: string;
      order: number;
      usable: boolean;
      tokensPerSecond: number | null;
      ttftMs: number | null;
      successRate24h: number | null;
      sampleCount: number | null;
      source: string | null;
      measuredAt: string | null;
      speedScore: number | null;
      eligible: boolean;
    }>;
  }>;
}

/** ENG-904: what GET /admin/providers shows about tiered minimum-speed routing: rules, per-tier candidates, chosen order, state and the shadow log. */
export interface TieredSpeedRoutingAdmin {
  enabled: boolean;
  rules: {
    minTokensPerSecond: Record<SpeedTier, number>;
    targetTokensPerSecond: Record<SpeedTier, number>;
    priority: Record<SpeedTier, readonly string[]>;
    excludeFromFirst: Record<SpeedTier, readonly string[]>;
    evaluationIntervalMs: number;
    switchEvaluations: number;
    switchSpeedMarginPercent: number;
    measureWindowMs: number;
    maxTtftMs: Record<SpeedTier, number>;
    ttftBaselineRatioPercent: number;
    ultraTargetTps: number;
    ultraFloorTps: number;
  };
  models: Array<{
    id: string;
    name: string;
    tiers: Array<{
      tier: SpeedTier;
      minTokensPerSecond: number;
      targetTokensPerSecond: number;
      priority: readonly string[];
      excludeFromFirst: readonly string[];
      /** Chosen first choice from the last evaluation (the stored shadow order). */
      firstChoice: string | null;
      /** Ordered backups from the last evaluation. */
      backups: string[];
      evaluatedAt: string | null;
      /** Live order from the current measures and states: what a request would get right now. */
      current: { firstChoice: string | null; backups: string[] };
      candidates: Array<{
        provider: string;
        order: number;
        usable: boolean;
        tokensPerSecond: number | null;
        ttftMs: number | null;
        ttftSource: string | null;
        baselineTtftMs: number | null;
        ttftOk: boolean;
        sampleCount: number | null;
        source: string | null;
        measuredAt: string | null;
        successRate24h: number | null;
        /** "target" (at/above the tier target), "min" (at/above the floor but under target), "below" (under the floor) or "unmeasured". */
        band: "target" | "min" | "below" | "unmeasured";
        /** Flagged below the tier floor (hysteresis state). */
        below: boolean;
        /** Consecutive evaluations toward flipping `below`. */
        streak: number;
        priority: number | null;
        excluded: boolean;
        /** What the live order would do with it. */
        role: "first" | "backup" | "emergency" | "unmeasured";
      }>;
    }>;
  }>;
  /** ENG-914 observed Standard DeepSeek 1214 speed per caller speed tier. */
  observedSpeed: { model: string; days: number; since: string; until: string; tiers: TierSpeedStat[] };
  /** ENG-815 cache-aware routing: cache hit rate per provider and caller tier over the same window as observedSpeed. */
  cacheHitRate: {
    model: string;
    days: number;
    since: string;
    until: string;
    tiers: Array<{
      tier: SpeedTier;
      providers: Array<{ provider: string; requests: number; promptTokens: number; cachedTokens: number; cacheHitRate: number | null }>;
    }>;
  };
  /**
   * ENG-815 cache-aware routing: requests served away from the conversation's home provider in
   * the same window. `moved` are home changes (not_ready / floor / rank); `homeKept` are
   * cooldown substitutions where the backup served one request and home stayed. `byTransition`
   * gives the from → to provider pairs. Older rows logged as "error" count as "not_ready".
   */
  conversationSwitches: {
    days: number;
    since: string;
    until: string;
    /** All logged events (moved + homeKept). */
    total: number;
    /** Home provider changed (not_ready + floor + rank). */
    moved: number;
    /** Cooldown substitutions that kept home. */
    homeKept: number;
    byReason: Record<"cooldown" | "not_ready" | "floor" | "rank", number>;
    byTier: Record<SpeedTier, Record<"cooldown" | "not_ready" | "floor" | "rank", number>>;
    byTransition: Array<{
      tier: SpeedTier;
      reason: "cooldown" | "not_ready" | "floor" | "rank";
      fromProvider: string;
      toProvider: string;
      count: number;
    }>;
  };
  /** ENG-940 completed non-internal Ultra Fast requests, using the observedSpeed window. */
  observedUltraFast: { model: string; days: number; since: string; until: string; samples: number; medianToksPerSec: number | null };
  /** ENG-904 Ultra Fast monitoring: the measured median and whether it is below the floor/target (routing unchanged). */
  ultraFast: {
    model: string;
    provider: string;
    tokensPerSecond: number | null;
    ttftMs: number | null;
    successRate24h: number | null;
    sampleCount: number | null;
    source: string | null;
    measuredAt: string | null;
    targetTps: number;
    floorTps: number;
    belowFloor: boolean;
    belowTarget: boolean;
  };
}

export type { PublicSpeed } from "./tiered-speed-routing.js";

/** A registry provider's credit for GET /admin/providers: never shown publicly. */
export interface ProviderAdminView {
  id: ProviderId;
  name: string;
  /** "legacy" (OpenAI, Luminal: their own settings) or "registry" (providers.ts). */
  kind: "legacy" | "registry";
  status: string;
  balanceUsd: number;
  usedUsd: number;
  leftUsd: number;
  weeklyBudgetUsd: number | null;
  /** This week: everyone, people but admins (what the weekly budget counts), free usage, and the probes. */
  weekUsd: number | null;
  userWeekUsd: number;
  freeWeekUsd: number | null;
  probeWeekUsd: number | null;
  probeTotalUsd: number | null;
  /**
   * Registry only: the models it serves, as their own upstream ("primary"), as the upstream tried
   * before their own ("first": DeepSeek and Kimi on Open Relay) or as a backup (GLM 5.3 Flash on
   * Open Relay), whether they're on there, this week's spend on each (everyone,
   * and everyone but admins) and the model's weekly share of this provider (`modelWeeklyCredit`).
   */
  models?: Array<{ id: string; name: string; role: "primary" | "first" | "backup"; on: boolean; weekUsd: number; userWeekUsd: number; weeklyShareUsd: number | null; firstChoicePercent?: number }>;
}

/**
 * ENG-1173: the longest `?days=` window and `?hours=` probe window GET /admin/providers reads,
 * and how long its answer is reused. See DirectoryObject.providersAdmin.
 */
export const PROVIDERS_ADMIN_MAX_USAGE_DAYS = 2;
export const PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS = DAY_MS;
export const PROVIDERS_ADMIN_CACHE_MS = 60_000;

/**
 * ENG-1180: how long gate() keeps its read-only sub-results per DirectoryObject instance
 * (Ash, 30 Dec: at most 2 s). See GateMemo and DirectoryObject.gate.
 */
export const GATE_MEMO_TTL_MS = 2_000;

/**
 * A short fingerprint of the policy GET /admin/providers' answer depends on (provider status,
 * credit, model lists, routing rules), so a cached view is only reused while the settings that
 * shape it are unchanged: a settings change shows on the next call, never up to a minute later.
 * Nested objects (`providerModels`, `providerCredit`, `providerStatus`…) are serialised too,
 * with sorted keys, so a change inside one of them is a different fingerprint (Ash review).
 */
function providersAdminPolicyFingerprint(policy: Policy): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const entry = (value as Record<string, unknown>)[key];
        if (entry !== undefined && typeof entry !== "function") out[key] = stable(entry);
      }
      return out;
    }
    return value;
  };
  const record = policy as unknown as Record<string, unknown>;
  const all: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (value === undefined || value === null || typeof value === "function") continue;
    all[key] = stable(value);
  }
  return JSON.stringify(all);
}

/** The tiered-routing inputs providersAdmin reads once a minute (provider-store.ts reads, cached by their readers). */
export type ProvidersAdminTieredDeps = {
  recent: Map<string, SpeedMeasure>;
  day: Map<string, ModelMeasure>;
  spend: ProviderSpend;
};

/** GET /admin/providers' answer (DirectoryObject.providersAdmin), with the window actually read. */
export type ProvidersAdminView = {
  providers: ProviderAdminView[];
  probes: ProbeRecord[];
  usage: UpstreamModelUsage[];
  routing: PerformanceRoutingAdmin & { tiered: TieredSpeedRoutingAdmin };
  /** ENG-1173: the request's window clamped to what was read (since = at least now - 24h). */
  since: number;
  /** ENG-1173: the request's ?days= clamped to 1..PROVIDERS_ADMIN_MAX_USAGE_DAYS. */
  usageDays: number;
};

/** One Monday's admission from the queue. */
export interface QueueRun {
  weekStart: number;
  ranAt: number;
  admitted: number;
  waitingBefore: number;
  avgUsd: number;
  actives: number;
  budgetUsd: number | null;
}

/** One use description as the admin sees it. */
/** The coding agent a use description came from: Autopilot (sign-in token or server key), or one dl launched. */
/** "tool": an API key for any tool (tool-keys.ts). */
export type UseClient = "autopilot" | "opencode" | "claude-code" | "pi" | "codex" | "grok" | "cline" | "tool";

export interface UseRow {
  githubId: number;
  login: string | null;
  sessionId: string | null;
  /** Null for descriptions stored before the client was kept. */
  client: UseClient | null;
  use: string;
  risk: string;
  category: string;
  model: string;
  at: number;
}

function useClientOf(value: string | null): UseClient | null {
  return value === "autopilot" || value === "opencode" || value === "claude-code" || value === "pi" || value === "codex" || value === "grok" || value === "cline" || value === "tool" ? value : null;
}

/**
 * ENG-607: keeps an account's first and last touch. The first write wins (COALESCE), and the last
 * touch only moves forward, so a later sign-in with an older touch changes nothing. Idempotent:
 * writing the same touch twice leaves the row as it was.
 */
function writeTouch(sql: Sql, account: number, touch: Touch | undefined): void {
  if (!touch) return;
  const json = JSON.stringify(touch);
  sql.exec(
    "UPDATE people SET first_touch = COALESCE(first_touch, ?), last_touch = CASE WHEN ? > COALESCE(last_touch_at, -1) THEN ? ELSE last_touch END, last_touch_at = CASE WHEN ? > COALESCE(last_touch_at, -1) THEN ? ELSE last_touch_at END WHERE github_id = ?",
    json,
    touch.at,
    json,
    touch.at,
    touch.at,
    account,
  );
}

export interface SpendSummary {
  /** Paid usage (Pro and top-ups) this week, apart from the free caps. */
  paidUsd: number;
  paidTokens: number;
  paidRequests: number;
  weekStart: number;
  resetsAt: number;
  /** OpenRouter cash by everyone but admins (free usage). Part of what the global caps count: see `capWeekUsd`. */
  spentUsd: number;
  tokens: number;
  requests: number;
  /** Admins and the owner, tracked apart. */
  adminSpentUsd: number;
  adminTokens: number;
  adminRequests: number;
  /** OpenRouter cash by everyone but admins, since the service started. */
  totalSpentUsd: number;
  /**
   * What the global caps count: free usage (everyone but admins, paid usage and the service's
   * own calls left out) on every provider, this week and since the start. OpenRouter cash plus
   * OpenAI, Luminal and every registry provider's credit.
   */
  capWeekUsd: number;
  capTotalUsd: number;
  adminTotalSpentUsd: number;
  /** Luminal credit: used by everyone since the start, everyone this week, and free usage this week. */
  creditUsedUsd: number;
  creditWeekUsd: number;
  freeCreditWeekUsd: number;
  /** OpenAI credit, the same three numbers. */
  openaiCreditUsedUsd: number;
  openaiCreditWeekUsd: number;
  openaiFreeCreditWeekUsd: number;
  /** The service's own model calls this week (use descriptions): cash, Luminal credit, tokens and calls. Never in the caps above. */
  internalUsd: number;
  internalCreditUsd: number;
  internalTokens: number;
  internalRequests: number;
}

/** One GPU early-access lead as the admin sees it. "" for a GPU model not sent, -1 for VRAM not sent. */
export interface EarlyAccessLead {
  at: number;
  vendor: string;
  gpuModel: string;
  vramGb: number;
  email: string;
}

/**
 * Monday 1970-01-05 00:00 UTC, the week anchor, matching weekStart() in week.ts: 4 whole days since
 * the epoch. (The free-tier meter resets Monday 08:00 UTC; this report does not use that reset.)
 */
const PROVIDER_WEEK_ANCHOR_MS = 4 * 86_400_000;
const PROVIDER_WEEK_MS = 7 * 86_400_000;
/**
 * ENG-1161: the longest window GET /admin/provider-report.json reads in one call. A wider window
 * is clamped to the last 24h ending at `until` (the same clamp as GET /admin/funnel, ENG-1156):
 * the report scans the `requests` log (8 passes, ~95k rows/day), and the 3-hourly stats-feed tick
 * asking for 60 days held the Directory DO ~12s CPU and overloaded every queued request.
 */
export const PROVIDER_REPORT_MAX_WINDOW_MS = 86_400_000;

/** Week key for the provider report: the number of weeks since Monday 1970-01-05 00:00 UTC (integer). */
export function weekKeyOf(at: number): number {
  return Math.floor((at - PROVIDER_WEEK_ANCHOR_MS) / PROVIDER_WEEK_MS);
}

/** The Monday UTC date string (YYYY-MM-DD) for a provider week key. */
export function providerWeekStartUtc(weekKey: number): string {
  return new Date(weekKey * PROVIDER_WEEK_MS + PROVIDER_WEEK_ANCHOR_MS).toISOString().slice(0, 10);
}

/** Nearest-rank percentile over a sorted list. */
function nearestRankPercentile(sorted: number[], share: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const rank = Math.max(1, Math.ceil(share * n));
  return sorted[rank - 1] ?? null;
}

/** GET /admin/cache-share: cache share per coding agent, model, upstream, and per person. */
export interface CacheShareFigures {
  requests: number;
  errors: number;
  promptTokens: number;
  cachedTokens: number;
  cachedShare: number | null;
  people: number;
  continuations: number;
  zeroCacheMisses: number;
  failoverRequests: number;
}

export type CacheShare = {
  since: string;
  until: string;
  tools: ({ harness: string } & CacheShareFigures)[];
  models: ({ harness: string; model: string } & CacheShareFigures)[];
  upstreams: ({ harness: string; model: string; upstream: string } & CacheShareFigures)[];
  people: ({ githubId: number; harness: string } & CacheShareFigures)[];
  providers: ({ upstream: string } & CacheShareFigures)[];
};

/** One row of the raw request log (GET /admin/requests): counts and routing only, no content. */
export interface RequestLogRow {
  at: string;
  model: string;
  askedModel: string | null;
  upstream: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  ttftMs: number | null;
  latencyMs: number | null;
  failover: boolean;
  status: string;
  harness: string | null;
  sessionKey: string | null;
  upstreamId: string | null;
  upstreamStatus: number | null;
  receivedAtMs: number | null;
  settleAtMs: number | null;
  streamEndAtMs: number | null;
  attemptIndex: number | null;
  attemptStartMs: number | null;
  headersMs: number | null;
  firstContentMs: number | null;
  lastContentMs: number | null;
  attemptEndMs: number | null;
  disconnectStage: string | null;
  disconnectElapsedMs: number | null;
}

/**
 * ENG-340: one account's newest requests for the admin account view. Counts and metadata only,
 * never content or prompts; newest first.
 */
export interface AccountRequestRow {
  at: string;
  harness: string | null;
  model: string;
  upstream: string;
  status: string;
  upstreamOutcome: string | null;
  upstreamStatus: number | null;
  failover: boolean;
  countedTokens: number;
}

export interface ProviderReport {
  /** ENG-1161: the window actually read (the request's [since, until] clamped to at most 24h ending at `until`). */
  since: number;
  until: number;
  weeks: string[];
  providers: {
    upstream: string;
    totals: {
      requests: number;
      promptTokens: number;
      cachedTokens: number;
      completionTokens: number;
      failoverRequests: number;
      users: number;
      heavy100M: number;
      heavy300M: number;
    };
    weeks: {
      week: string;
      requests: number;
      promptTokens: number;
      cachedTokens: number;
      completionTokens: number;
      failoverRequests: number;
      ttftP50: number | null;
      ttftP95: number | null;
      errorRateLimited: number;
      errorUpstream: number;
      errorTimeout: number;
      medianEstimatedToksPerSec: number | null;
    }[];
    harnesses: {
      week: string;
      harness: string;
      requests: number;
    }[];
    /** Up to 5 failed rows per upstream per week (newest first): ids and timings only, no content. */
    failedSamples: {
      week: string;
      at: number;
      model: string;
      upstreamOutcome: string | null;
      httpStatus: number | null;
      ttftMs: number | null;
      latencyMs: number | null;
      upstreamId: string | null;
    }[];
  }[];
}

/** One non-admin account's DeepSeek provider mix on one UTC day (ENG-774). */
export interface SpeedExposureRow {
  githubId: number;
  login: string | null;
  day: string;
  upstream: string;
  requests: number;
  realTokens: number;
  failovers: number;
  upstreamErrors: number;
  ttftP50Ms: number | null;
  medianToksPerSec: number | null;
}

/** All non-admin accounts' DeepSeek provider mix on one UTC day for one upstream (ENG-774). */
export interface SpeedExposureTotal {
  day: string;
  upstream: string;
  accounts: number;
  requests: number;
  realTokens: number;
  failovers: number;
  upstreamErrors: number;
  ttftP50Ms: number | null;
  medianToksPerSec: number | null;
  requestShare: number | null;
  tokenShare: number | null;
}

/** One account's provider attempts from the ENG-514 ledger on one UTC day. */
export interface SpeedExposureAttempt {
  githubId: number;
  login: string | null;
  day: string;
  upstream: string;
  attempts: number;
}

export interface SpeedExposureData {
  rows: SpeedExposureRow[];
  totals: SpeedExposureTotal[];
  attempts: SpeedExposureAttempt[];
}

/**
 * Who was active on which UTC day, all time: a request (admins' included) or a session event. From
 * the rollups, which outlive the raw log's pruning.
 */
const ACTIVE_DAYS = `(SELECT day, github_id FROM person_daily UNION SELECT day, github_id FROM daily_activity WHERE events > 0)`;
/** Monday 00:00 UTC (Unix ms) of a UTC day number, in SQL: 1970-01-01 was a Thursday. */
const WEEK_OF_DAY = (column: string) => `((${column}) - (((${column}) + 3) % 7)) * ${DAY_MS}`;

const SCHEMA = [
  // "Don't have GitHub?" clicks and answers (no-github.ts).
  ...NO_GITHUB_SCHEMA,
  // Provider inquiries from dl.new/providers (provider-inquiry.ts).
  ...PROVIDER_INQUIRY_SCHEMA,
  // Coding agents people asked dl to support (agent-request.ts).
  ...AGENT_REQUEST_SCHEMA,
  // Counts behind the Slack posts about feedback, agent requests and provider inquiries.
  ...SLACK_FEEDBACK_SCHEMA,
  ...AGENT_PICK_SCHEMA,
  // Personal in-tool notices and their claim pages (personal-notice.ts, ENG-97).
  ...PERSONAL_NOTICE_SCHEMA,
  // Team plans (ENG-189): teams and their seats.
  ...TEAM_SCHEMA,
  `CREATE TABLE IF NOT EXISTS people (
     github_id    INTEGER PRIMARY KEY,
     login        TEXT NOT NULL,
     status       TEXT NOT NULL,
     admitted_at  INTEGER NOT NULL,
     admitted_via TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS invites (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     code_hash  TEXT NOT NULL UNIQUE,
     note       TEXT,
     created_by INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     used_by    INTEGER,
     used_at    INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS devices (
     device_id TEXT PRIMARY KEY,
     github_id INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS settings (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS internal_claims (
     key TEXT PRIMARY KEY,
     at  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS config_log (
     id               INTEGER PRIMARY KEY AUTOINCREMENT,
     key              TEXT NOT NULL,
     old_value        TEXT,
     new_value        TEXT,
     changed_by       INTEGER NOT NULL,
     changed_by_login TEXT NOT NULL,
     changed_at       INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS requests (
     id                INTEGER PRIMARY KEY AUTOINCREMENT,
     github_id         INTEGER NOT NULL,
     is_admin          INTEGER NOT NULL,
     at                INTEGER NOT NULL,
     model             TEXT NOT NULL,
     prompt_tokens     INTEGER NOT NULL,
     completion_tokens INTEGER NOT NULL,
     cached_tokens     INTEGER NOT NULL,
     charged_tokens    INTEGER NOT NULL,
     cost_usd          REAL NOT NULL,
     status            TEXT NOT NULL,
     latency_ms        INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS requests_at ON requests (at)`,
  `CREATE INDEX IF NOT EXISTS requests_person ON requests (github_id, at)`,
  `CREATE TABLE IF NOT EXISTS events (
     github_id   INTEGER NOT NULL,
     id          TEXT NOT NULL,
     type        TEXT NOT NULL,
     session_id  TEXT,
     at          INTEGER NOT NULL,
     props       TEXT NOT NULL,
     received_at INTEGER NOT NULL,
     PRIMARY KEY (github_id, id)
   )`,
  `CREATE INDEX IF NOT EXISTS events_at ON events (at)`,
  `CREATE INDEX IF NOT EXISTS events_type ON events (type, github_id)`,
  // A person's events by when they arrived (the dl-only check, on each chat request), and by session.
  `CREATE INDEX IF NOT EXISTS events_person ON events (github_id, received_at)`,
  `CREATE INDEX IF NOT EXISTS events_session ON events (github_id, session_id)`,
  // The Health view: one event type over a time window (session starts, turns, errors).
  `CREATE INDEX IF NOT EXISTS events_type_at ON events (type, at)`,
  `CREATE TABLE IF NOT EXISTS spend_weeks (
     week_start     INTEGER PRIMARY KEY,
     usd            REAL NOT NULL,
     tokens         INTEGER NOT NULL,
     requests       INTEGER NOT NULL,
     admin_usd      REAL NOT NULL,
     admin_tokens   INTEGER NOT NULL,
     admin_requests INTEGER NOT NULL
   )`,
  // Per person per UTC day, for the admin dashboard: requests (admins' left out), new session
  // events, charged tokens and cost. Counts only, kept up to date with each record below.
  `CREATE TABLE IF NOT EXISTS daily_activity (
     day            INTEGER NOT NULL,
     github_id      INTEGER NOT NULL,
     requests       INTEGER NOT NULL,
     events         INTEGER NOT NULL,
     charged_tokens INTEGER NOT NULL,
     cost_usd       REAL NOT NULL,
     PRIMARY KEY (day, github_id)
   ) WITHOUT ROWID`,
  // A copy of the per-person weekly caps an admin set (the AccountObject enforces them), so the
  // dashboard can tell who reached their own allowance. NULL means the default.
  // Per OpenRouter host per UTC day: requests it served or failed and how many failed, so the
  // dashboard can show error rates by host. Plus one row per host failure. Counts only.
  `CREATE TABLE IF NOT EXISTS host_daily (
     day      INTEGER NOT NULL,
     host     TEXT NOT NULL,
     requests INTEGER NOT NULL,
     failures INTEGER NOT NULL,
     PRIMARY KEY (day, host)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS host_failures (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     at              INTEGER NOT NULL,
     host            TEXT NOT NULL,
     kind            TEXT NOT NULL,
     upstream_status INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS host_failures_at ON host_failures (at)`,
  `CREATE TABLE IF NOT EXISTS grants (
     github_id     INTEGER PRIMARY KEY,
     weekly_tokens INTEGER,
     weekly_usd    REAL
   )`,
  `CREATE INDEX IF NOT EXISTS daily_activity_person ON daily_activity (github_id, day)`,
  // The queue for free tokens (queue.ts): one row per person who waited; admitted_at is set
  // when they got in ("weekly" on a Monday, "admin" by hand).
  `CREATE TABLE IF NOT EXISTS queue (
     github_id    INTEGER PRIMARY KEY,
     queued_at    INTEGER NOT NULL,
     admitted_at  INTEGER,
     admitted_how TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS queue_waiting ON queue (admitted_at, queued_at)`,
  `CREATE TABLE IF NOT EXISTS queue_runs (
     week_start     INTEGER PRIMARY KEY,
     ran_at         INTEGER NOT NULL,
     admitted       INTEGER NOT NULL,
     waiting_before INTEGER NOT NULL,
     avg_usd        REAL NOT NULL,
     actives        INTEGER NOT NULL,
     budget_usd     REAL
   )`,
  // Referrals (referrals.ts): each person's stable code, and who signed up with whose code.
  `CREATE TABLE IF NOT EXISTS referral_codes (
     code       TEXT PRIMARY KEY,
     github_id  INTEGER NOT NULL UNIQUE,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS referrals (
     referred_id INTEGER PRIMARY KEY,
     referrer_id INTEGER,
     code        TEXT NOT NULL,
     at          INTEGER NOT NULL,
     outcome     TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals (referrer_id)`,
  // Referral rewards already paid (ENG-99): one row per referred account, so each friend's first
  // request pays out once, and a referrer's total is capped at `referralRewardMax`.
  `CREATE TABLE IF NOT EXISTS referral_rewards (
     referred_id INTEGER PRIMARY KEY,
     referrer_id INTEGER NOT NULL,
     at          INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS referral_rewards_referrer ON referral_rewards (referrer_id)`,
  // Keyed hashes of the networks each person signed in from, for referral anti-abuse only.
  `CREATE TABLE IF NOT EXISTS person_networks (
     github_id INTEGER NOT NULL,
     net_hash  TEXT NOT NULL,
     first_at  INTEGER NOT NULL,
     PRIMARY KEY (github_id, net_hash)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS person_networks_net ON person_networks (net_hash)`,
  // Sign-ins refused with device_taken: the device already holds another account's grant. For
  // the dashboard's abuse section: when, who tried, the device id and who holds it.
  `CREATE TABLE IF NOT EXISTS device_refusals (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     at        INTEGER NOT NULL,
     github_id INTEGER NOT NULL,
     login     TEXT NOT NULL,
     device_id TEXT NOT NULL,
     holder_id INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS device_refusals_at ON device_refusals (at)`,
  // Per OpenRouter host per minute, for the failure-rate alert; rows older than two hours go.
  `CREATE TABLE IF NOT EXISTS host_minutes (
     minute   INTEGER NOT NULL,
     host     TEXT NOT NULL,
     requests INTEGER NOT NULL,
     failures INTEGER NOT NULL,
     PRIMARY KEY (minute, host)
   ) WITHOUT ROWID`,
  // Alerts already sent, so each fires once (alerts.ts).
  `CREATE TABLE IF NOT EXISTS alerts_sent (
     key TEXT PRIMARY KEY,
     at  INTEGER NOT NULL
   )`,
  // Billing (stripe.ts): webhook events already handled (idempotency), which Stripe customer is
  // whose, payments for the revenue numbers (amounts before tax, in cents), and a copy of each
  // Pro subscription's state for the dashboard (the AccountObject holds the one that counts).
  `CREATE TABLE IF NOT EXISTS billing_events (
     id   TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     at   INTEGER NOT NULL
   )`,
  // Stripe events the owner was emailed about (owner-payment-alerts.ts): one email per event id.
  `CREATE TABLE IF NOT EXISTS owner_payment_alerts (
     event_id TEXT PRIMARY KEY,
     at       INTEGER NOT NULL
   )`,
  // Stripe events a #growth post went out for (growth-payments.ts): one post per event id.
  `CREATE TABLE IF NOT EXISTS growth_payment_notices (
     event_id TEXT PRIMARY KEY,
     at       INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS customers (
     customer_id TEXT PRIMARY KEY,
     github_id   INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS payments (
     id           TEXT PRIMARY KEY,
     github_id    INTEGER NOT NULL,
     kind         TEXT NOT NULL,
     amount_cents INTEGER NOT NULL,
     at           INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS payments_at ON payments (at)`,
  // Per upstream per UTC day, for the dashboard: requests (admins included: it is the upstream's
  // load), upstream errors, prompt and cached tokens, cash (OpenRouter) and credit (Luminal) cost.
  `CREATE TABLE IF NOT EXISTS upstream_daily (
     day           INTEGER NOT NULL,
     upstream      TEXT NOT NULL,
     requests      INTEGER NOT NULL,
     errors        INTEGER NOT NULL,
     prompt_tokens INTEGER NOT NULL,
     cached_tokens INTEGER NOT NULL,
     cash_usd      REAL NOT NULL,
     credit_usd    REAL NOT NULL,
     PRIMARY KEY (day, upstream)
   ) WITHOUT ROWID`,
  // Who each upstream served (admins left out): the first and last UTC day, for the people per
  // upstream on the dashboard (anyone with last_day in a window that runs to today) without
  // reading the request log. One row per person per upstream; ids and days only.
  `CREATE TABLE IF NOT EXISTS upstream_people (
     upstream  TEXT NOT NULL,
     github_id INTEGER NOT NULL,
     first_day INTEGER NOT NULL,
     last_day  INTEGER NOT NULL,
     PRIMARY KEY (upstream, github_id)
   ) WITHOUT ROWID`,
  // Per request with a response: time to the first byte (headers) and to the first content
  // chunk, by upstream, for the median and p90, and whether the request succeeded (`ok`, from
  // its outcome) so a p99 can be taken over successes only (ENG-351). No person, no content;
  // rows older than 15 days go.
  `CREATE TABLE IF NOT EXISTS upstream_timings (
     id       INTEGER PRIMARY KEY AUTOINCREMENT,
     at       INTEGER NOT NULL,
     upstream TEXT NOT NULL,
     ttfb_ms  INTEGER,
     ttft_ms  INTEGER,
     ok       INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS upstream_timings_at ON upstream_timings (at)`,
  // Per Luminal request, for the slow-down alert: when, who (to count people hit, admins
  // included) and the outcome (ok, rate_limited, error, timeout). Rows older than an hour go.
  `CREATE TABLE IF NOT EXISTS luminal_outcomes (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     at        INTEGER NOT NULL,
     github_id INTEGER NOT NULL,
     outcome   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS luminal_outcomes_at ON luminal_outcomes (at)`,
  // The hourly per-minute counts the old Luminal error-rate alert used; the slow-down alert replaced it.
  `DROP TABLE IF EXISTS upstream_minutes`,
  // The install funnel's anonymous counts (telemetry.ts): per UTC day and allowlisted values,
  // how many install scripts were served and how many installs finished. Nothing per person.
  // dl.new's web sign-up funnel (web-signup.ts): per UTC day, how many times each step happened.
  // Counts only: no person, address or code.
  `CREATE TABLE IF NOT EXISTS web_funnel_daily (
     day  INTEGER NOT NULL,
     step TEXT NOT NULL,
     n    INTEGER NOT NULL,
     PRIMARY KEY (day, step)
   ) WITHOUT ROWID`,
  // Link campaigns on dl.new (web-signup.ts CAMPAIGN_STEPS): per UTC day, a link's tags
  // (utm_source, utm_medium, utm_campaign, referring host) and step, how many times. Counts only.
  `CREATE TABLE IF NOT EXISTS web_campaign_daily (
     day      INTEGER NOT NULL,
     source   TEXT NOT NULL,
     medium   TEXT NOT NULL,
     campaign TEXT NOT NULL,
     ref      TEXT NOT NULL,
     step     TEXT NOT NULL,
     n        INTEGER NOT NULL,
     PRIMARY KEY (day, campaign, source, medium, ref, step)
   ) WITHOUT ROWID`,
  // Campaign steps counted at most once (countCampaignStepOnce): `paid:<subscription>`,
  // `trial:<checkout session>`. Stripe ids only, so a retried webhook doesn't count twice.
  `CREATE TABLE IF NOT EXISTS web_campaign_once (
     key TEXT PRIMARY KEY,
     at  INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS download_daily (
     day       INTEGER NOT NULL,
     route     TEXT NOT NULL,
     client    TEXT NOT NULL,
     downloads INTEGER NOT NULL,
     PRIMARY KEY (day, route, client)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS install_daily (
     day         INTEGER NOT NULL,
     os          TEXT NOT NULL,
     arch        TEXT NOT NULL,
     mode        TEXT NOT NULL,
     dl_version  TEXT NOT NULL,
     result      TEXT NOT NULL,
     failed_step TEXT NOT NULL,
     via         TEXT NOT NULL,
     installs    INTEGER NOT NULL,
     PRIMARY KEY (day, os, arch, mode, dl_version, result, failed_step, via)
   ) WITHOUT ROWID`,
  // Autopilot's GPU first run before sign-in (events.ts cleanGpuTelemetry): per UTC day and
  // allowlisted values, how many machines reported each step. "" is a word not sent, -1 a number
  // not sent. Nothing per person, so admins can't be left out (as with installs).
  `CREATE TABLE IF NOT EXISTS gpu_daily (
     day        INTEGER NOT NULL,
     event      TEXT NOT NULL,
     vendor     TEXT NOT NULL,
     model      TEXT NOT NULL,
     vram_gb    INTEGER NOT NULL,
     gpu_count  INTEGER NOT NULL,
     answer     TEXT NOT NULL,
     option     TEXT NOT NULL,
     path       TEXT NOT NULL,
     outcome    TEXT NOT NULL,
     error_type TEXT NOT NULL,
     n          INTEGER NOT NULL,
     PRIMARY KEY (day, event, vendor, model, vram_gb, gpu_count, answer, option, path, outcome, error_type)
   ) WITHOUT ROWID`,
  // GPU early-access leads (POST /v1/telemetry/gpu, early_access with answer yes and an email the
  // person chose to leave): kept apart from gpu_daily, whose counts stay anonymous. One row per
  // inbox (email_norm, email-guard.ts normalizeEmail) and vendor; a repeat keeps the latest
  // address, GPU and time. Only for telling them when support for their GPU is ready; deleted on
  // request (deleteEarlyAccessLeads).
  `CREATE TABLE IF NOT EXISTS early_access_leads (
     id         INTEGER PRIMARY KEY,
     at         INTEGER NOT NULL,
     vendor     TEXT NOT NULL,
     gpu_model  TEXT NOT NULL,
     vram_gb    INTEGER NOT NULL,
     email      TEXT NOT NULL,
     email_norm TEXT NOT NULL,
     UNIQUE (email_norm, vendor)
   )`,
  // Per UTC day, outcomes of the sign-up GitHub activity check's contribution lookup (app.ts):
  // "contributions" passed, "none" sent to the invite step, "error" let through. Counts only.
  `CREATE TABLE IF NOT EXISTS github_checks_daily (
     day     INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     n       INTEGER NOT NULL,
     PRIMARY KEY (day, outcome)
   ) WITHOUT ROWID`,
  // Emails to users (user-email-send.ts): one row per person, kind and period ('' for once
  // ever, the week's Monday for week_80). `status` is pending (claimed, being sent), sent or
  // failed; a failed one is retried once (`attempts` 2 at most). `day` is the UTC day of the
  // latest attempt, for the one-a-day cap. No content, no address.
  `CREATE TABLE IF NOT EXISTS user_emails (
     github_id  INTEGER NOT NULL,
     kind       TEXT NOT NULL,
     period     TEXT NOT NULL,
     status     TEXT NOT NULL,
     attempts   INTEGER NOT NULL,
     day        INTEGER NOT NULL,
     claimed_at INTEGER NOT NULL,
     sent_at    INTEGER,
     PRIMARY KEY (github_id, kind, period)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS user_emails_status ON user_emails (status)`,
  // ENG-704: refused sends by UTC day and kind, counts only: the admin email log's capSkips.
  `CREATE TABLE IF NOT EXISTS email_cap_skips (
     day  INTEGER NOT NULL,
     kind TEXT NOT NULL,
     n    INTEGER NOT NULL,
     PRIMARY KEY (day, kind)
   ) WITHOUT ROWID`,
  // Free tokens an admin gave by GitHub username before the person signed up (grant.ts): one row
  // per GitHub id, used once, at the first sign-up. No email, no content.
  `CREATE TABLE IF NOT EXISTS pregrants (
     github_id  INTEGER PRIMARY KEY,
     login      TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     created_by INTEGER NOT NULL,
     used_at    INTEGER
   )`,
  // Access requests from inside dl (/request, POST /v1/access-request). `building` and `link` are
  // the person's own words: shown only on the admin Tools tab (escaped), never logged, never in
  // an alert, a metric or an export.
  `CREATE TABLE IF NOT EXISTS access_requests (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     github_id   INTEGER NOT NULL,
     login       TEXT NOT NULL,
     at          INTEGER NOT NULL,
     building    TEXT NOT NULL,
     link        TEXT,
     status      TEXT NOT NULL DEFAULT 'pending',
     decided_at  INTEGER,
     decided_by  INTEGER,
     note        TEXT
   )`,
  "CREATE INDEX IF NOT EXISTS access_requests_person ON access_requests (github_id, at)",
  // Days a person was refused free tokens below the bar (a chat request answered below_bar): the
  // sign-up funnel's "refused but opened dl". Ids and days only.
  `CREATE TABLE IF NOT EXISTS refused_days (
     github_id INTEGER NOT NULL,
     day       INTEGER NOT NULL,
     PRIMARY KEY (github_id, day)
   )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
     github_id  INTEGER PRIMARY KEY,
     state      TEXT NOT NULL,
     period_end INTEGER,
     state_at   INTEGER NOT NULL
   )`,
  // Per person, all time, admins included: every request's prompt and completion tokens, its
  // cost at the allowance's prices (cost_usd, free and paid), the count and the latest time.
  // Kept with each request, so the admin home's users table reads one row per person.
  `CREATE TABLE IF NOT EXISTS person_totals (
     github_id         INTEGER PRIMARY KEY,
     prompt_tokens     INTEGER NOT NULL,
     completion_tokens INTEGER NOT NULL,
     cost_usd          REAL NOT NULL,
     requests          INTEGER NOT NULL,
     last_at           INTEGER NOT NULL
   )`,
  // Each personal weekly cap an admin set (the grants table holds only the current one): when it
  // was set, and when and how it ended (replaced by another cap, or removed). set_at is NULL for
  // caps from before this was kept, when no admin log entry dates them.
  `CREATE TABLE IF NOT EXISTS grant_history (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     github_id     INTEGER NOT NULL,
     weekly_usd    REAL,
     weekly_tokens INTEGER,
     set_at        INTEGER,
     ended_at      INTEGER,
     ended_how     TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS grant_history_person ON grant_history (github_id, ended_at)`,
  // Feedback sent (POST /v1/feedback) per UTC day: a count only; the message is emailed, never stored.
  // What people use the service for (use-description.ts): per (person, session) the requests
  // seen and how many descriptions were made, description calls per person per day (the caps),
  // and the descriptions themselves: about 60 characters and two labels, never the prompt.
  `CREATE TABLE IF NOT EXISTS use_sessions (
     github_id   INTEGER NOT NULL,
     session_key TEXT NOT NULL,
     requests    INTEGER NOT NULL,
     described   INTEGER NOT NULL,
     last_at     INTEGER NOT NULL,
     PRIMARY KEY (github_id, session_key)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS use_calls_daily (
     day       INTEGER NOT NULL,
     github_id INTEGER NOT NULL,
     calls     INTEGER NOT NULL,
     PRIMARY KEY (day, github_id)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS use_descriptions (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     github_id  INTEGER NOT NULL,
     session_id TEXT,
     day        INTEGER NOT NULL,
     use        TEXT NOT NULL,
     risk       TEXT NOT NULL,
     category   TEXT NOT NULL,
     model      TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS use_descriptions_at ON use_descriptions (created_at)`,
  `CREATE INDEX IF NOT EXISTS use_descriptions_person ON use_descriptions (github_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS feedback_daily (
     day INTEGER PRIMARY KEY,
     n   INTEGER NOT NULL
   )`,
  // Security work kept off GPT-6 (security-route.ts). A hold per person: "s:<session id>" for a
  // session (until pruned, a week after it was made) or "d:<UTC day>" for the rest of that day;
  // `source` is "label" (its use description) or "precheck:<rule id>". Then the GPT-6 requests
  // refused for it, per UTC day, person and session ("" without one): counts only, never content.
  `CREATE TABLE IF NOT EXISTS gpt6_holds (
     github_id  INTEGER NOT NULL,
     hold_key   TEXT NOT NULL,
     source     TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (github_id, hold_key)
   ) WITHOUT ROWID`,
  // Automated moderation reviews of high-risk labels (moderation.ts): the verdict, category,
  // confidence, the reviewer's short reason in its own words (quoted spans cut out) and what was
  // done. Never the request's text nor the person's words. `signals` once held evidence bullets;
  // it is always '[]' now (emptied once on startup, see #dropModerationQuotes). Kept USE_KEEP_DAYS. A row is written when the review is claimed (as "review failed")
  // and filled in when it ends, so a review that dies half way still counts toward the cooldown
  // and the daily cap.
  `CREATE TABLE IF NOT EXISTS moderation_decisions (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     github_id  INTEGER NOT NULL,
     label_id   INTEGER,
     session_id TEXT,
     category   TEXT NOT NULL,
     verdict    TEXT NOT NULL,
     confidence REAL NOT NULL,
     reason     TEXT NOT NULL,
     signals    TEXT NOT NULL DEFAULT '[]',
     action     TEXT NOT NULL,
     model      TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS moderation_decisions_at ON moderation_decisions (created_at)`,
  `CREATE INDEX IF NOT EXISTS moderation_decisions_person ON moderation_decisions (github_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS security_refusals_daily (
     day         INTEGER NOT NULL,
     github_id   INTEGER NOT NULL,
     session_key TEXT NOT NULL,
     n           INTEGER NOT NULL,
     PRIMARY KEY (day, github_id, session_key)
   ) WITHOUT ROWID`,
  // Every refusal and gate per UTC day, reason and client (refusals.ts): counts only. `people` is the
  // distinct accounts that day, from today's salted hashes (refusal_people, refusal_salts),
  // which are dropped once the day is over. Kept REFUSALS_KEEP_DAYS days.
  `CREATE TABLE IF NOT EXISTS refusals_daily (
     day    INTEGER NOT NULL,
     reason TEXT NOT NULL,
     client TEXT NOT NULL,
     n      INTEGER NOT NULL,
     people INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, reason, client)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS refusal_people (
     day    INTEGER NOT NULL,
     reason TEXT NOT NULL,
     client TEXT NOT NULL,
     hash   TEXT NOT NULL,
     PRIMARY KEY (day, reason, client, hash)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS refusal_salts (
     day  INTEGER PRIMARY KEY,
     salt TEXT NOT NULL
   )`,
  // A provider refusing a request (a 4xx other than 429), per UTC day, upstream, model, status,
  // sanitised reason and account (provider-refusals.ts, ENG-615): counts only. `reason` is the
  // existing identifier, never the provider's message; no content is stored. Kept
  // PROVIDER_REFUSALS_KEEP_DAYS days.
  `CREATE TABLE IF NOT EXISTS provider_refusals_daily (
     day       INTEGER NOT NULL,
     upstream  TEXT NOT NULL,
     model     TEXT NOT NULL,
     status    INTEGER NOT NULL,
     reason    TEXT NOT NULL,
     github_id INTEGER NOT NULL,
     n         INTEGER NOT NULL,
     PRIMARY KEY (day, upstream, model, status, reason, github_id)
   ) WITHOUT ROWID`,
  // Rollups of the raw log (`requests`, `events`), which keeps only RAW_LOG_KEEP_DAYS days
  // (pruneRawLogs): everything that reads further back reads these. Kept with each record and
  // built once from the log (#backfillRawRollups). Counts only.
  // Per UTC day, person and admin flag, admins included: the request log's sums.
  `CREATE TABLE IF NOT EXISTS person_daily (
     day               INTEGER NOT NULL,
     github_id         INTEGER NOT NULL,
     is_admin          INTEGER NOT NULL,
     requests          INTEGER NOT NULL,
     prompt_tokens     INTEGER NOT NULL,
     cached_tokens     INTEGER NOT NULL,
     completion_tokens INTEGER NOT NULL,
     charged_tokens    INTEGER NOT NULL,
     cost_usd          REAL NOT NULL,
     errors            INTEGER NOT NULL,
     PRIMARY KEY (day, github_id, is_admin)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS person_daily_person ON person_daily (github_id, day)`,
  // Per person, all time: what their session events add up to. `session_received_at` is when the
  // latest event with a session id arrived, and `dl_only_carry` the pruned free requests that no
  // session event covered (capped at DL_ONLY_MIN_REQUESTS): the dl-only check's two inputs
  // besides the recent log (abuse.ts outsideDl). `multi_turn` is GPT-6 trust's (gpt6-trust.ts).
  `CREATE TABLE IF NOT EXISTS person_events (
     github_id           INTEGER PRIMARY KEY,
     sessions            INTEGER NOT NULL,
     sessions_started    INTEGER NOT NULL,
     duration_ms         INTEGER NOT NULL,
     turns               INTEGER NOT NULL,
     last_at             INTEGER,
     multi_turn          INTEGER NOT NULL,
     session_received_at INTEGER,
     dl_only_carry       INTEGER NOT NULL
   )`,
  // Per person and event type, all time: how many.
  `CREATE TABLE IF NOT EXISTS person_event_types (
     github_id INTEGER NOT NULL,
     type      TEXT NOT NULL,
     n         INTEGER NOT NULL,
     PRIMARY KEY (github_id, type)
   ) WITHOUT ROWID`,
  // A day's request latency percentiles, worked out from the whole day just before pruning starts on it.
  `CREATE TABLE IF NOT EXISTS latency_daily (
     day INTEGER PRIMARY KEY,
     p50 INTEGER,
     p95 INTEGER
   )`,
  // ENG-902: content-free per-request financial detail, kept beyond the raw log's 35-day pruning.
  // Token cache semantics: cached_tokens is a SUBSET of prompt_tokens (fresh = prompt - cached),
  // and cached_tokens is clamped to [0, prompt_tokens]. This table is content-free: no prompts,
  // source, bodies, secrets, emails, names or logins. It is never pruned by pruneRawLogs (kept
  // independently of rawLogKeepDays) and is included in the nightly non-raw backup export.
  // supplier_credit_usd is the recorded requests.credit_usd value (provider-reported where the
  // provider reports cost, otherwise the configured-rate estimate; NULL when not recorded).
  // Per-request rate-source provenance beyond that marker is not recorded yet (next slice).
  // Retained raw rows are copied in small batches from the periodic 10-minute tick, not at startup.
  `CREATE TABLE IF NOT EXISTS request_finance (
     id                  INTEGER PRIMARY KEY,
     at                  INTEGER NOT NULL,
     account_id          INTEGER NOT NULL,
     is_admin            INTEGER NOT NULL,
     model               TEXT NOT NULL,
     provider            TEXT NOT NULL,
     status              TEXT NOT NULL,
     upstream_outcome    TEXT,
     prompt_tokens       INTEGER NOT NULL,
     cached_tokens       INTEGER NOT NULL,
     completion_tokens   INTEGER NOT NULL,
     charged_tokens      INTEGER NOT NULL,
     charged_usd         REAL NOT NULL,
     supplier_cash_usd   REAL,
     supplier_credit_usd REAL,
     currency            TEXT NOT NULL DEFAULT 'USD',
     rate_provenance     TEXT NOT NULL,
     schema_version      INTEGER NOT NULL DEFAULT 1
   )`,
  `CREATE INDEX IF NOT EXISTS request_finance_at ON request_finance (at)`,
  // ENG-926: cached admin dashboard CSVs (referrals, upstreams), refreshed by the 10-minute tick.
  `CREATE TABLE IF NOT EXISTS dashboard_csv_cache (
     name     TEXT PRIMARY KEY,
     body     TEXT NOT NULL,
     built_at INTEGER NOT NULL
   )`,
];

/** Columns added after their table first shipped: added in place on start. */
const ADDED_COLUMNS: Array<[table: string, column: string, definition: string]> = [
  ["requests", "paid", "INTEGER NOT NULL DEFAULT 0"],
  // ENG-1195: the account's plan tier at request time; add column only (old rows stay NULL).
  ["requests", "plan_tier", "TEXT"],
  // ENG-675: when the claim email last failed, so the backfill retries it after a day.
  ["paid_checkouts", "claim_email_failed_at", "INTEGER"],
  // ENG-873: when the claim-expiry sweep cancelled an unclaimed Checkout's subscription (paid-web.ts).
  ["paid_checkouts", "expired_at", "INTEGER"],
  ["spend_weeks", "paid_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend_weeks", "paid_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["spend_weeks", "paid_requests", "INTEGER NOT NULL DEFAULT 0"],
  ["daily_activity", "paid_cost_usd", "REAL NOT NULL DEFAULT 0"],
  // Upstreams (Luminal and OpenRouter): who served each request, the credit it used, and timing.
  ["requests", "upstream", "TEXT NOT NULL DEFAULT 'openrouter'"],
  ["requests", "credit_usd", "REAL NOT NULL DEFAULT 0"],
  ["requests", "ttfb_ms", "INTEGER"],
  ["requests", "ttft_ms", "INTEGER"],
  ["requests", "upstream_error", "INTEGER NOT NULL DEFAULT 0"],
  ["requests", "upstream_outcome", "TEXT"],
  ["requests", "upstream_id", "TEXT"],
  ["requests", "upstream_status", "INTEGER"],
  // A backup provider or a fallback model served the request (plan fallback, provider failover).
  ["requests", "failover", "INTEGER NOT NULL DEFAULT 0"],
  // The model the client asked for (ENG-509), so asked-vs-served is provable; NULL for older rows.
  ["requests", "asked_model", "TEXT"],
  // ENG-862: per-attempt timings; NULL means unobserved, never 0.
  ["requests", "received_at_ms", "INTEGER"],
  ["requests", "settle_at_ms", "INTEGER"],
  ["requests", "stream_end_at_ms", "INTEGER"],
  ["requests", "attempt_index", "INTEGER"],
  ["requests", "attempt_start_ms", "INTEGER"],
  ["requests", "headers_ms", "INTEGER"],
  ["requests", "first_content_ms", "INTEGER"],
  ["requests", "last_content_ms", "INTEGER"],
  ["requests", "attempt_end_ms", "INTEGER"],
  // ENG-1164: abandoned rows only, NULL when unobserved.
  ["requests", "disconnect_stage", "TEXT"],
  ["requests", "disconnect_elapsed_ms", "INTEGER"],
  // ENG-914 caller speed tier at request time ("internal" | "paid" | "free"); NULL for older rows.
  ["requests", "speed_tier", "TEXT"],
  // ENG-986: the API key that made the request (server_keys.id, never the secret), for the
  // burn-rate alert to name the key. NULL for sign-in tokens and rows from before.
  ["requests", "key_id", "TEXT"],
  // ENG-1038: the last successful serve's cached share of prompt tokens (0-1).
  ["conversation_provider", "cache_share", "REAL"],
  // Whether the request succeeded, for the upstream p99 over successes only (ENG-351). Rows from
  // before this column existed default to 0 and are left out of that p99.
  ["upstream_timings", "ok", "INTEGER NOT NULL DEFAULT 0"],
  ["spend_weeks", "credit_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend_weeks", "free_credit_usd", "REAL NOT NULL DEFAULT 0"],
  // OpenAI's prepaid credit, kept apart from Luminal's.
  ["spend_weeks", "openai_credit_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend_weeks", "openai_free_credit_usd", "REAL NOT NULL DEFAULT 0"],
  // Account levels (admission.ts): the level, why, and the GitHub signals as numbers only.
  ["people", "level", "TEXT NOT NULL DEFAULT 'full'"],
  ["people", "level_reason", "TEXT"],
  ["people", "account_age_days", "INTEGER"],
  ["people", "public_repos", "INTEGER"],
  ["people", "followers", "INTEGER"],
  ["people", "contributions", "INTEGER"],
  ["people", "restricted_contributions", "INTEGER"],
  ["people", "signals_at", "INTEGER"],
  // Additional account signals (admission.ts levelChecks), numbers only, and the GitHub
  // account's creation day for the creation-batch count.
  ["people", "github_created_day", "INTEGER"],
  ["people", "active_weeks", "INTEGER"],
  ["people", "outside_contributions", "INTEGER"],
  ["people", "oldest_repo_at", "INTEGER"],
  ["people", "social", "INTEGER"],
  // When the account's first served request happened (ENG-88: time to first request), and the
  // sign-up link's first-touch tags. Write once; no backfill from the raw request log.
  ["people", "first_request_at", "INTEGER"],
  ["people", "signup_source", "TEXT"],
  ["people", "signup_campaign", "TEXT"],
  // ENG-607: the account's first and last touch (web-signup.ts Touch JSON) and when the last was
  // taken. The flat signup_source/signup_campaign above stay exactly as they are.
  ["people", "first_touch", "TEXT"],
  ["people", "last_touch", "TEXT"],
  ["people", "last_touch_at", "INTEGER"],
  // The contact email from the sign-in step, and whether the person wants product updates.
  ["people", "email", "TEXT"],
  ["people", "email_updates", "INTEGER"],
  ["people", "email_at", "INTEGER"],
  // The inbox the contact email delivers to (email-guard.ts normalizeEmail): one free account each.
  ["people", "email_norm", "TEXT"],
  // Set by the unsubscribe link in emails to users.
  ["people", "email_stop", "INTEGER NOT NULL DEFAULT 0"],
  ["people", "email_stop_at", "INTEGER"],
  // ENG-697: the optional "How did you hear about dl?" answer at sign-up ("skipped" counts as an answer).
  ["people", "heard_from", "TEXT"],
  ["people", "heard_from_text", "TEXT"],
  ["people", "heard_from_at", "INTEGER"],
  ["daily_activity", "credit_usd", "REAL NOT NULL DEFAULT 0"],
  // Requests sent with a server key (dl's server mode): the dl-only check leaves them out.
  ["requests", "via_key", "INTEGER NOT NULL DEFAULT 0"],
  // dl sessions: distinct session ids in a person's events, counted on the day of the first one.
  ["daily_activity", "sessions", "INTEGER NOT NULL DEFAULT 0"],
  // The creation-batch flag (admission.ts levelChecks), and the level at sign-up for retention.
  ["people", "batch_flag", "INTEGER NOT NULL DEFAULT 0"],
  ["people", "signup_tokens", "INTEGER"],
  // A pre-grant's personal weekly dollar cap, set on the account at the first sign-in.
  ["pregrants", "weekly_usd", "REAL"],
  // Completion tokens per upstream per day (filled from the request log once, below).
  ["upstream_daily", "completion_tokens", "INTEGER NOT NULL DEFAULT 0"],
  // Two weekly dollar budgets: the part of `cost_usd` (free cost) that DeepSeek's budget paid.
  ["daily_activity", "deepseek_cost_usd", "REAL NOT NULL DEFAULT 0"],
  // Prompt and completion tokens (free and paid) per person per day, for the admin home's usage chart.
  ["daily_activity", "prompt_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["daily_activity", "completion_tokens", "INTEGER NOT NULL DEFAULT 0"],
  // Requests from another coding agent through dl (`dl claude`): which one ("claude-code"); NULL is Autopilot.
  ["requests", "harness", "TEXT"],
  // ... and per person per day, how many requests and charged tokens came from such agents.
  ["daily_activity", "harness_requests", "INTEGER NOT NULL DEFAULT 0"],
  ["daily_activity", "harness_tokens", "INTEGER NOT NULL DEFAULT 0"],
  // The service's own model calls (use descriptions): never a person's allowance or the free caps.
  // Cash (OpenRouter) here; Luminal credit is also in credit_usd, so the balance stays true.
  ["spend_weeks", "internal_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend_weeks", "internal_credit_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend_weeks", "internal_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["spend_weeks", "internal_requests", "INTEGER NOT NULL DEFAULT 0"],
  // Why a moderation review failed (moderation.ts ModerationFailure): a code, never content; NULL when it worked.
  ["moderation_decisions", "error", "TEXT"],
  // The client's session id (any coding agent that sends one), for the token allocator's session counts.
  ["requests", "session_key", "TEXT"],
  // ENG-992: provider-side cache signal of the request (cold/hit/miss/failover); NULL for rows before it shipped.
  ["requests", "cache_signal", "TEXT"],
  // Which coding agent a use description came from (UseClient); NULL for rows stored before it was kept.
  ["use_descriptions", "client", "TEXT"],
  // Why a dl.new refund request wasn't eligible (paid-web.ts refundRequest); NULL when it was.
  ["refund_requests", "not_eligible", "TEXT"],
  // When a dl.new plan's customer accepted the terms with the withdrawal waiver at Checkout.
  ["paid_checkouts", "terms_accepted_at", "INTEGER"],
  // The launch offer on a dl.new plan Checkout (paid-store.ts CheckoutPromo): the coupon, cents off, percent off.
  ["paid_checkouts", "promo_coupon", "TEXT"],
  ["paid_checkouts", "discount_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["paid_checkouts", "promo_percent_off", "INTEGER"],
  ["paid_checkouts", "trial", "INTEGER NOT NULL DEFAULT 0"],
  ["paid_checkouts", "promo_eligible", "TEXT"],
  // The link campaign a dl.new plan Checkout came from (web-signup.ts Campaign JSON), for its first payment.
  ["paid_checkouts", "campaign", "TEXT"],
  // ENG-745: the seat quantity bought on one subscription (1 for a single membership).
  ["paid_checkouts", "seats", "INTEGER NOT NULL DEFAULT 1"],
  // Error events per person per day (the metrics' errorEvents), so they outlive the raw events.
  ["daily_activity", "error_events", "INTEGER NOT NULL DEFAULT 0"],
  // ENG-706 follow-up: when a claimed try key's usage was moved into the account's week
  // (NULL until then, so a carry that failed after the claim is retried).
  ["try_keys", "carried_at", "INTEGER"],
  // ENG-935: where a try key came from (page referrer, UTM first-touch, coarse client family, country).
  ["try_keys", "utm_source", "TEXT"],
  ["try_keys", "utm_medium", "TEXT"],
  ["try_keys", "utm_campaign", "TEXT"],
  ["try_keys", "utm_content", "TEXT"],
  ["try_keys", "referrer", "TEXT"],
  ["try_keys", "dl_version", "TEXT"],
  ["try_keys", "os", "TEXT"],
  ["try_keys", "country", "TEXT"],
  // ENG-890: when the account's first successful (status ok) request happened; NULL until one.
  ["people", "first_ok_at", "INTEGER"],
  // ENG-889: the install script's random id on funnel rows (install_finished, cli_started).
  ["funnel_events", "install", "TEXT"],
  // ENG-988: the first-party visitor id (dl_vid) on people and funnel rows, and on try keys, so
  // visit → sign-up → install → key → first request → checkout → paid join by one id.
  ["people", "visitor_id", "TEXT"],
  // ENG-1138: the GitHub primary verified email (normalized) of a GitHub sign-in, written once
  // (at creation, or the first GitHub sign-in after this shipped) for cross-method sign-in linking;
  // never changed by contact-email edits.
  ["people", "github_verified_email_norm", "TEXT"],
  // ENG-1138: when that verified sign-up address was recorded (Unix ms); NULL for GitHub accounts
  // made before it was recorded, so an old account's check-on-sign-in runs once.
  ["people", "github_verified_email_at", "INTEGER"],
  ["funnel_events", "visitor", "TEXT"],
  ["try_keys", "visitor_id", "TEXT"],
  // ENG-1295: why a cancel_why email was skipped (refund/fraud/admin cancellation); NULL when sent.
  ["email_log", "skip_reason", "TEXT"],
];

/** Days of `daily_activity` whose DeepSeek cost is filled in from the request log when the column is added. */
const DEEPSEEK_BACKFILL_DAYS = 14;

/** Timings older than this are dropped: the dashboard shows today and this week. */
const TIMINGS_MAX_AGE_MS = 15 * DAY_MS;
/** weekly_reset goes to people with a request in this many days. */
export const WEEKLY_RESET_ACTIVE_DAYS = 28;

/** Set in `settings` once `daily_activity` has been built from the existing log. */
const ROLLUP_READY = "rollup:daily_activity";
/** Set in `settings` once `upstream_daily` (with completion tokens) and `upstream_people` have been built from the existing log. */
const UPSTREAM_ROLLUP_READY = "rollup:upstream_tokens_people";
/** Set in `settings` once `person_totals` has been built from the existing log. */
const PERSON_TOTALS_READY = "rollup:person_totals";
/** Set in `settings` once `grant_history` has been seeded from the grants table. */
const GRANT_HISTORY_READY = "rollup:grant_history";
/** Set in `settings` once the raw log's rollups (`person_daily`, `person_events`, `person_event_types`, `daily_activity.error_events`) have been built. */
const RAW_ROLLUPS_READY = "rollup:raw_log";
/** Set in `settings` once `burn_daily` has been built from the existing request log. */
const BURN_DAILY_READY = "burn_daily:backfilled";
/** ENG-902: set once the retained raw request log has been copied into request_finance. */
const REQUEST_FINANCE_READY = "request_finance:backfilled";
/** ENG-902: last request id copied into request_finance by the batched backfill. */
const REQUEST_FINANCE_CURSOR = "request_finance:backfill_cursor";
/** ENG-924: when the last scheduled request_finance backfill tick succeeded and how many rows it copied. */
const REQUEST_FINANCE_LAST_TICK_AT = "request_finance:last_tick_at";
const REQUEST_FINANCE_LAST_TICK_COPIED = "request_finance:last_tick_copied";
/** ENG-924: how many scheduled backfill ticks failed, and when the last one did (counts only, never a message). */
const REQUEST_FINANCE_TICK_ERRORS = "request_finance:tick_errors";
const REQUEST_FINANCE_LAST_ERROR_AT = "request_finance:last_error_at";
/** Rows of the retained raw request log one batched request_finance backfill call copies at most. */
export const REQUEST_FINANCE_BACKFILL_ROWS = 5000;
/** ENG-1148: first request id counted live by recordSupplierCostDaily (set once, when the table is created). */
const SUPPLIER_COST_LIVE_FROM_ID = "supplier_cost_daily:live_from_id";
/** ENG-1148: last request id copied into supplier_cost_daily by the batched backfill. */
const SUPPLIER_COST_BACKFILL_CURSOR = "supplier_cost_daily:backfill_cursor";
/** ENG-1148: set in settings once the pre-deploy raw log has been copied into supplier_cost_daily. */
const SUPPLIER_COST_BACKFILLED = "supplier_cost_daily:backfilled";
/** Rows of the retained raw request log one batched supplier_cost_daily backfill call copies at most. */
export const SUPPLIER_COST_BACKFILL_ROWS = 2000;
/** Set in `settings` once stored moderation evidence bullets are emptied and quotes cut from stored reasons. */
const MODERATION_NO_QUOTES = "privacy:moderation_no_quotes";
/** Rows of each raw table one `pruneRawLogs` call deletes at most: a short write, so requests queue behind it briefly. */
export const PRUNE_BATCH_ROWS = 2000;

/** What the sign-up GitHub activity check's contribution lookup found (app.ts). */
export type GithubCheckOutcome = "contributions" | "none" | "error";

/** A team row as stored (team-plans.ts TEAM_SCHEMA). */
interface TeamRowRaw {
  id: string;
  owner: number;
  tier: string;
  seats: number;
  created_at: number;
  created_by: number;
  updated_at: number;
}

/** A team seat as stored (team-plans.ts TEAM_SCHEMA). */
interface TeamMemberRowRaw {
  team_id: string;
  account: number;
  seat: number;
  role: string;
  added_at: number;
  removed_at: number | null;
}

/** A stored team row as the camelCase TeamRow (ENG-189). */
function teamRow(row: TeamRowRaw): TeamRow {
  // The tier is validated on the way in (team-admin.ts); a row that names no tier reads as Team.
  return { id: row.id, owner: row.owner, tier: isTeamTier(row.tier) ? row.tier : "team", seats: row.seats, createdAt: row.created_at, createdBy: row.created_by, updatedAt: row.updated_at };
}

/** A stored team seat as the camelCase TeamMemberRow (ENG-189). */
function teamMemberRow(row: TeamMemberRowRaw): TeamMemberRow {
  return { teamId: row.team_id, account: row.account, seat: row.seat, role: row.role === "owner" ? "owner" : "member", addedAt: row.added_at, removedAt: row.removed_at };
}

/** A team invite as stored (team-plans.ts TEAM_SCHEMA). */
interface TeamInviteRowRaw {
  id: string;
  team_id: string;
  email_norm: string;
  token_hash: string;
  invited_by: number;
  created_at: number;
  expires_at: number;
  accepted_at: number | null;
  accepted_account: number | null;
  revoked_at: number | null;
}

/** A stored team invite as the camelCase TeamInviteRow (ENG-189). The token hash is never returned. */
function teamInviteRow(row: TeamInviteRowRaw): TeamInviteRow {
  return { id: row.id, teamId: row.team_id, emailNorm: row.email_norm, invitedBy: row.invited_by, createdAt: row.created_at, expiresAt: row.expires_at, acceptedAt: row.accepted_at, acceptedAccount: row.accepted_account, revokedAt: row.revoked_at };
}

/**
 * ENG-676: the week's 10-request blocks as C1 judges them. `blocks` is one row per block that
 * exists (b = 0 for requests 1-10, 1 for 11-20, ...; n = how many requests it holds); a block
 * short of a full window becomes a zero-token placeholder so the list stays one entry per block
 * index and adjacency means "the next 10 requests".
 */
function lowCacheWindowsOf(blocks: ReadonlyArray<{ b: number; n: number; p: number; c: number }>, window: number): LowCacheWindow[] {
  const sorted = [...blocks].sort((a, z) => a.b - z.b);
  const last = sorted.length > 0 ? sorted[sorted.length - 1]!.b : -1;
  const byBlock = new Map(sorted.map((block) => [block.b, block]));
  const windows: LowCacheWindow[] = [];
  for (let b = 0; b <= last; b++) {
    const block = byBlock.get(b);
    windows.push(block && block.n === window ? { promptTokens: Number(block.p), cachedTokens: Number(block.c) } : { promptTokens: 0, cachedTokens: 0 });
  }
  return windows;
}

/**
 * ENG-1180: read-only gate() sub-results memoised per DirectoryObject instance for
 * GATE_MEMO_TTL_MS (2 s): overrides, spend, provider spend + model week spend, recentlyOk.
 * Never memoised: the caller's person state (per request), cooled-down providers and the
 * pause switch — those are re-read on every call. Overrides are dropped at once when the
 * overrides store is written (#overridesGen, bumped by updateOverrides, setPaused,
 * applyAutoPause and the model-id override migration); spend and recentlyOk rely on the 2 s
 * TTL alone (Ash review, 30 Dec: up to 2 s of spend drift on the global caps is accepted, and
 * dropping on every write would clear the memo on every recordRequest under load).
 */
interface GateMemo {
  overrides?: { gen: number; at: number; value: Overrides };
  spend?: { at: number; value: SpendSummary };
  providerSpend?: { at: number; value: ProviderSpend };
  recentlyOk?: { at: number; value: { recentlyOk?: Array<{ upstream: string; model: string }> } };
}

/** The gate memos, keyed by DirectoryObject instance (not a class field so tests can drop one). */
const gateMemos = new WeakMap<object, GateMemo>();

/**
 * ENG-1180 tests only: drop an instance's gate memo. Tests' `servedRecently` fixture writes
 * upstream_last_ok straight into the storage (not through recordRequest), and the memo of
 * recentlyOk is TTL-only, so a fixture inserting the row after a gate() read must say so.
 */
export function dropGateMemoForTests(dir: object): void {
  gateMemos.delete(dir);
}

/** ENG-1288: server-side floor between admin usage_day backfill requests (<=1 day/s). */
const USAGE_DAY_BACKFILL_MIN_INTERVAL_MS = 1000;

export class DirectoryObject extends DurableObject {
  /** ENG-781: the last modelMeasures read, kept a minute so performance routing doesn't scan traffic on every request. */
  #performanceMeasuresCache?: { at: number; measures: Map<string, ModelMeasure> };
  /** ENG-904: the last recentMeasures read (per window), kept a minute so tiered routing doesn't scan traffic on every request. */
  #recentMeasuresCache?: { at: number; windowMs: number; measures: Map<string, SpeedMeasure> };
  /** ENG-940: the last public speed floors read (GET /v1/speed), kept ten minutes. */
  #publicSpeedCache?: { at: number; value: PublicSpeed };
  /**
   * ENG-1173: the last GET /admin/providers answer, kept PROVIDERS_ADMIN_CACHE_MS so a burst
   * of identical calls runs the queries once, and the policy-independent halves of it (the
   * provider spend and routing views), reused for the same minute.
   */
  #providersAdminCache?: { at: number; since: number; usageDays: number; policyFingerprint: string; view: ProvidersAdminView };
  #providersAdminMinute?: { at: number; policyFingerprint: string; providers: ProviderAdminView[]; routing: PerformanceRoutingAdmin; tieredDeps: ProvidersAdminTieredDeps };
  /** Bumped on every write to the overrides store; a memo overrides entry of an older gen never hits. */
  #overridesGen = 0;
  /** ENG-1226: last in-memory check that armed the outbox drain alarm (at most one storage read per 30s from the request path). */
  #analyticsAlarmCheckAt = 0;
  /** Alarm and cron can interleave while sending; only one may select/archive outbox rows. */
  #analyticsDraining = false;
  /** ENG-1259: last admin funnel R2 page request (server-side <=1 page/s). */
  #funnelR2LastAt = 0;
  /** ENG-1288: last admin usage_day backfill request (server-side <=1 day/s). */
  #usageDayBackfillLastAt = 0;
  /** Per-minute gate memo tally (hit = gate() call served entirely from the memo) for the canary logs. */
  #gateMemoMinute?: number;
  #gateMemoHits = 0;
  #gateMemoMisses = 0;

  /** ENG-1231: the PostHog ingestion token (Worker secret, set by Mateo); unset = no forwarding. */
  #posthogToken: string | undefined;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    const token = (env as { POSTHOG_TOKEN?: unknown } | null)?.POSTHOG_TOKEN;
    this.#posthogToken = typeof token === "string" && token.length > 0 ? token : undefined;
    ctx.blockConcurrencyWhile(async () => this.#startupStep("total", () => {
      this.#startupStep("schema", () => {
        for (const statement of [...SCHEMA, ...GPT6_GUARD_SCHEMA, ...PRO_FUNNEL_SCHEMA, ...FUNNEL_EVENT_SCHEMA, ...PROVIDER_SCHEMA, ...ROUTING_SAFETY_SCHEMA, ...EVENT_CODE_SCHEMA, ...BONUS_SCHEMA, ...PAID_SCHEMA, ...EMAIL_BUDGET_SCHEMA, ...TRIAL_SCHEMA, ...FREE_PLAN_SCHEMA, ...INTERNAL_ACCOUNT_SCHEMA, ...PROVIDER_LEDGER_SCHEMA, ...EMAIL_LOG_SCHEMA, ...TRY_KEY_SCHEMA, ...CHECKOUT_BLOCKLIST_SCHEMA, ...SUPPLIER_COST_SCHEMA, ...PAYMENT_REVIEW_SCHEMA, ...ANALYTICS_OUTBOX_SCHEMA]) this.ctx.storage.sql.exec(statement);
      });
      this.#startupStep("allocator_schema", () => ensureAllocatorSchema(this.ctx.storage.sql));
      const added = new Set<string>();
      this.#startupStep("added_columns", () => {
        for (const [table, column, definition] of ADDED_COLUMNS) {
          const columns = this.ctx.storage.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray();
          if (columns.some((existing) => existing.name === column)) continue;
          this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
          added.add(`${table}.${column}`);
        }
      });
      this.#startupStep("column_backfills", () => {
        // ENG-675: unclaimed Checkouts marked "sent" by the old binding path get one more attempt
        // from the claim-email backfill (the column is new once).
        if (added.has("paid_checkouts.claim_email_failed_at")) {
          this.ctx.storage.sql.exec("UPDATE paid_checkouts SET claim_email_sent_at = NULL WHERE claimed_by IS NULL");
        }
        // ENG-706 follow-up: keys claimed before `carried_at` existed already had their usage moved.
        if (added.has("try_keys.carried_at")) {
          this.ctx.storage.sql.exec("UPDATE try_keys SET carried_at = claimed_at WHERE claimed_by IS NOT NULL AND carried_at IS NULL");
        }
        // ENG-890: accounts that already had an ok request in the raw request log still kept
        // (rawLogKeepDays) get their first_ok_request funnel row and people.first_ok_at once.
        if (added.has("people.first_ok_at")) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO funnel_events (id, at, event, account, props)
             SELECT 'first_ok:' || github_id, MIN(at), 'first_ok_request', github_id, NULL
               FROM requests WHERE status = 'ok' GROUP BY github_id`,
          );
          this.ctx.storage.sql.exec(
            `UPDATE people SET first_ok_at = (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_ok_request' AND f.account = people.github_id)
             WHERE first_ok_at IS NULL AND EXISTS (SELECT 1 FROM funnel_events f WHERE f.event = 'first_ok_request' AND f.account = people.github_id)`,
          );
        }
      });
      this.#startupStep("indexes", () => {
        // ENG-889: the column was just added to older databases above, so its index is made here.
        this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS funnel_events_install ON funnel_events (install)");
        // ENG-988: the visitor id's indexes on old and new databases alike.
        this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS funnel_events_visitor ON funnel_events (visitor)");
        this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS people_visitor_id ON people (visitor_id)");
        // ENG-1138: the column was just added to older databases above, so its index is made here.
        this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS people_github_verified_email ON people (github_verified_email_norm)");
      });
      this.#startupStep("model_ids", () => this.#migrateModelId());
      this.#startupStep("created_day_index", () => this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS people_created_day ON people (github_created_day)"));
      // ENG-88: the first request's time, taken from the same `first_request` funnel rows the
      // service has written since 2 Dec, for accounts whose stored time is still NULL (the
      // funnel rows and the column are one definition; nothing is read from the raw log).
      this.#startupBackfill("first_request_at", "first_request_at_backfilled_v1", () => {
        this.ctx.storage.sql.exec(
          `UPDATE people SET first_request_at = (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_request' AND f.account = people.github_id)
           WHERE first_request_at IS NULL AND EXISTS (SELECT 1 FROM funnel_events f WHERE f.event = 'first_request' AND f.account = people.github_id)`,
        );
      });
      // The creation day for rows read before it was stored: the age in days when the signals
      // were read, counted back from then (exact to the day, give or take one).
      this.#startupBackfill("github_created_day", "github_created_day_backfilled_v1", () => {
        this.ctx.storage.sql.exec(
          `UPDATE people SET github_created_day = signals_at / ${DAY_MS} - account_age_days
           WHERE github_created_day IS NULL AND signals_at IS NOT NULL AND account_age_days IS NOT NULL`,
        );
      });
      // These four backfills already own durable settings markers; reuse them rather than
      // rebuilding derived data from a request log that may since have been pruned.
      const rebuilt = this.#startupStep("daily_activity", () => this.#backfillDailyActivity(), this.#startupDone(ROLLUP_READY));
      this.#startupStep("sessions", () => this.#backfillSessions(), !(rebuilt || added.has("daily_activity.sessions")));
      this.#startupStep("upstreams", () => this.#backfillUpstreams(), this.#startupDone(UPSTREAM_ROLLUP_READY));
      this.#startupStep("deepseek_cost", () => this.#backfillDeepseekCost(), !(rebuilt || added.has("daily_activity.deepseek_cost_usd")));
      this.#startupStep("daily_tokens", () => this.#backfillDailyTokens(), !(rebuilt || added.has("daily_activity.prompt_tokens")));
      this.#startupStep("person_totals", () => this.#backfillPersonTotals(), this.#startupDone(PERSON_TOTALS_READY));
      this.#startupStep("grant_history", () => this.#seedGrantHistory(), this.#startupDone(GRANT_HISTORY_READY));
      this.#startupStep("raw_rollups", () => this.#backfillRawRollups());
      this.#startupStep("burn_daily", () => this.#backfillBurnDaily());
      this.#startupStep("moderation_quotes", () => this.#dropModerationQuotes());
      this.#startupStep("supplier_cost_watermark", () => this.#seedSupplierCostLiveFromId());
    }));
  }

  /** ENG-1240: startup metadata lives in the existing settings key/value table. */
  #startupDone(key: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM settings WHERE key = ?", key).toArray().length > 0;
  }

  /** Only fixed step names, durations and outcomes: never SQL, account data or error text. */
  #startupStep<T>(step: string, action: () => T, skip = false): T | undefined {
    const started = Date.now();
    let outcome = skip ? "skipped" : "ok";
    try {
      return skip ? undefined : action();
    } catch (error) {
      outcome = "error";
      throw error;
    } finally {
      console.info(JSON.stringify({ event: "directory_startup_step", step, durationMs: Date.now() - started, outcome }));
    }
  }

  /** Commit the update and its completion marker together; failures remain retryable. */
  #startupBackfill(step: string, key: string, action: () => void): void {
    this.#startupStep(step, () => this.ctx.storage.transactionSync(() => {
      action();
      this.ctx.storage.sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", key);
    }), this.#startupDone(key));
  }

  /**
   * ENG-1148: the watermark between pre-deploy raw requests (copied by backfillSupplierCostDaily)
   * and live ones (counted by recordSupplierCostDaily in recordRequest). Stored once, the first
   * time the Directory starts with the supplier_cost_daily table: every request id from here on
   * is counted live; ids below it are copied by the backfill.
   */
  #seedSupplierCostLiveFromId(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", SUPPLIER_COST_LIVE_FROM_ID).toArray().length > 0) return;
    const next = sql.exec<{ id: number }>("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM requests").one().id;
    sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", SUPPLIER_COST_LIVE_FROM_ID, String(next));
    // A fresh Directory (no requests yet: a new database, a test) has nothing below the watermark
    // to copy: the backfill is done, so pruning is never held back.
    if (next === 1) sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')", SUPPLIER_COST_BACKFILLED);
  }


  /**
   * The tables the export walks: every table minus raw telemetry (requests, upstream_timings,
   * events, provider_attempts, host_*) and derived caches (dashboard_csv_cache).
   */
  async exportTableNames(): Promise<string[]> {
    return tableNames(this.ctx.storage.sql).filter((name) => !isExcludedFromExport(name));
  }

  /**
   * The raw telemetry (requests, upstream_timings, events, provider_attempts, host_*) and derived
   * cache (dashboard_csv_cache) tables this Directory currently has, for the export header's
   * `excluded`.
   */
  async exportExcludedTables(): Promise<string[]> {
    return tableNames(this.ctx.storage.sql).filter(isExcludedFromExport);
  }

  /**
   * One page of a table's rows, for the export (ENG-574, paged by ENG-691). The name must be a
   * table this object actually has and not an excluded one (raw telemetry or derived cache): the
   * caller never chooses a table the export may not read.
   */
  async exportTableData(table: string, cursor: ExportCursor | null = null, limits: ExportPageLimits = {}): Promise<{ table: string; rows: unknown[]; next: ExportCursor | null }> {
    if (!tableNames(this.ctx.storage.sql).includes(table) || isExcludedFromExport(table)) throw new Error("table_not_exportable");
    const page = exportTablePage(this.ctx.storage.sql, table, cursor, limits);
    return { table, rows: page.rows, next: page.next };
  }

  /**
   * One chunk of the Directory's export: rows paged so no single RPC return can grow past
   * Cloudflare's 32 MiB limit (ENG-691). Raw telemetry and derived caches stay out
   * (exportTableNames filters them).
   */
  async exportChunk(cursor: ExportChunkCursor | null = null, limits: ExportPageLimits = {}): Promise<ExportChunk> {
    return buildExportChunk(this.ctx.storage.sql, await this.exportTableNames(), cursor, limits);
  }


  /**
   * The account numbers the export walks: every person, whether GitHub-numbered (`gh:<id>`) or
   * made on dl.new (`acct:<id>`, accounts.ts). Paid accounts have a `people` row too, so this
   * covers them without guessing.
   */
  async backupAccountIds(): Promise<number[]> {
    return this.ctx.storage.sql.exec<{ github_id: number }>("SELECT github_id FROM people ORDER BY github_id").toArray().map((row) => row.github_id);
  }

  /**
   * Once: no stored row keeps the person's words. Moderation decisions lose their evidence bullets
   * (`signals`, which could quote the request) and have quoted spans cut out of their reasons, as
   * new ones are (moderation.ts cleanReason); the allocator's reasons get the same cut.
   */
  #dropModerationQuotes(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", MODERATION_NO_QUOTES).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec("UPDATE moderation_decisions SET signals = '[]' WHERE signals != '[]'");
      for (const row of sql.exec<{ id: number; reason: string }>("SELECT id, reason FROM moderation_decisions").toArray()) {
        const reason = cleanReason(row.reason, MODERATION_REASON_CHARS) || "(no reason given)";
        if (reason !== row.reason) sql.exec("UPDATE moderation_decisions SET reason = ? WHERE id = ?", reason, row.id);
      }
      for (const row of sql.exec<{ id: number; reason: string }>("SELECT id, reason FROM allocator_decisions WHERE reason != ''").toArray()) {
        const reason = cleanReason(row.reason, ALLOCATOR_REASON_CHARS);
        if (reason !== row.reason) sql.exec("UPDATE allocator_decisions SET reason = ? WHERE id = ?", reason, row.id);
      }
      sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", MODERATION_NO_QUOTES);
    });
  }

  /**
   * ENG-785/ENG-807/ENG-1185: one-time moves of a model id in every stored row that names one
   * (requests, probes, rollups, routing state, shares, cooldowns): 1017 -> 1214 for Standard
   * DeepSeek, tencent/hy4-flash -> tencent/hy4.1-flash for Hy4.1 Flash, so no measure, cap or stat
   * resets. Each MERGES instead of renaming (model-id-migration.ts): counters are summed, state
   * keeps the newer timestamp, and the old rows are dropped. A failure is logged and retried on
   * the next call, never thrown from blockConcurrencyWhile.
   */
  #migrateModelId(): void {
    const sql = this.ctx.storage.sql;
    try {
      for (const migration of MODEL_ID_MIGRATIONS) {
        // A completed migration can acquire legacy rows again during rollback/deploy skew.
        const overrideKeys = Object.entries(ALIASES).filter(([alias]) => migration.aliasKeyNeedle !== undefined && alias.includes(migration.aliasKeyNeedle)) as Array<[string, string]>;
        if (
          sql.exec("SELECT 1 FROM settings WHERE key = ?", migration.marker).toArray().length > 0
          && !hasStoredModelId(sql, DIRECTORY_MODEL_COLUMNS, migration.oldId)
          && !hasLegacyDirectoryKeys(sql, migration.oldId, overrideKeys.map(([alias]) => alias))
        ) continue;
        this.ctx.storage.transactionSync(() => {
          migrateDirectoryModelId(sql, migration.oldId, migration.newId, overrideKeys);
          sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')", migration.marker);
        });
        // ENG-1180: the migration may move override keys; the next gate() must read them again.
        if (overrideKeys.length > 0) this.#overridesWritten();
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

  /**
   * Builds the raw log's rollups from `requests` and `events` once, before any pruning: from then
   * on `recordRequest` and `recordEvents` keep them, and every reader that looks back further than
   * the raw log is kept reads them, so the numbers are the same before and after pruning.
   */
  #backfillRawRollups(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", RAW_ROLLUPS_READY).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM person_daily");
      sql.exec(
        `INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors)
         SELECT at / ${DAY_MS}, github_id, is_admin, COUNT(*), SUM(prompt_tokens), SUM(cached_tokens), SUM(completion_tokens), SUM(charged_tokens), SUM(cost_usd), SUM(status != 'ok')
         FROM requests WHERE true GROUP BY 1, 2, 3`,
      );
      sql.exec(
        `UPDATE daily_activity SET error_events = t.n
         FROM (SELECT at / ${DAY_MS} AS day, github_id, COUNT(*) AS n FROM events WHERE type = 'error' GROUP BY 1, 2) AS t
         WHERE daily_activity.day = t.day AND daily_activity.github_id = t.github_id`,
      );
      sql.exec("DELETE FROM person_event_types");
      sql.exec("INSERT INTO person_event_types (github_id, type, n) SELECT github_id, type, COUNT(*) FROM events WHERE true GROUP BY 1, 2");
      sql.exec("DELETE FROM person_events");
      sql.exec(
        `INSERT INTO person_events (github_id, sessions, sessions_started, duration_ms, turns, last_at, multi_turn, session_received_at, dl_only_carry)
         SELECT github_id, COUNT(DISTINCT session_id), COUNT(DISTINCT CASE WHEN type = 'session.start' THEN session_id END),
                SUM(CASE WHEN type = 'session.end' THEN COALESCE(json_extract(props, '$.durationMs'), 0) ELSE 0 END),
                SUM(CASE WHEN type = 'session.end' THEN COALESCE(json_extract(props, '$.turns'), 0) ELSE 0 END),
                MAX(at), 0, MAX(CASE WHEN session_id IS NOT NULL THEN received_at END), 0
         FROM events WHERE true GROUP BY github_id`,
      );
      // GPT-6 trust's multi-turn use, as gpt6-trust.ts read it from the log.
      sql.exec(
        `UPDATE person_events SET multi_turn = 1 WHERE github_id IN (
           SELECT github_id FROM events WHERE type = 'turn.end' AND session_id IS NOT NULL GROUP BY github_id, session_id HAVING COUNT(*) >= ${TRUST_MIN_TURNS}
           UNION
           SELECT github_id FROM events WHERE type = 'session.end' AND CAST(json_extract(props, '$.turns') AS INTEGER) >= ${TRUST_MIN_TURNS})`,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", RAW_ROLLUPS_READY);
    });
  }

  /**
   * Builds `burn_daily` from the raw request log once, before any pruning: the same fields that
   * feed `upstream_model_daily` (model, upstream, tokens, credit_usd), so the two reconcile.
   * Days older than the kept raw log have no rows.
   */
  #backfillBurnDaily(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", BURN_DAILY_READY).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT OR IGNORE INTO burn_daily (day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd)
         SELECT r.at / ${DAY_MS}, r.github_id, MAX(r.is_admin), r.model, COALESCE(r.upstream, 'openrouter'),
                COUNT(*), SUM(MAX(0, r.prompt_tokens)), SUM(MAX(0, MIN(r.cached_tokens, r.prompt_tokens))), SUM(MAX(0, r.completion_tokens)), SUM(COALESCE(r.credit_usd, 0))
           FROM requests r
          GROUP BY r.at / ${DAY_MS}, r.github_id, r.model, COALESCE(r.upstream, 'openrouter')`,
      );
      sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')", BURN_DAILY_READY);
    });
  }

  /**
   * ENG-902: copies one bounded batch of the retained raw request log into `request_finance`,
   * resuming from the last copied request id. INSERT OR IGNORE on the request id and the cursor
   * update share one transaction, so retries are idempotent and resumable. Called from the
   * periodic tick, never at startup or from pruneRawLogs.
   */
  async backfillRequestFinance(limit = REQUEST_FINANCE_BACKFILL_ROWS): Promise<{ done: boolean; copied: number }> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", REQUEST_FINANCE_READY).toArray().length > 0) return { done: true, copied: 0 };
    const bounded = Math.max(1, Math.min(20000, Math.floor(Number.isFinite(limit) ? limit : REQUEST_FINANCE_BACKFILL_ROWS)));
    return this.ctx.storage.transactionSync(() => {
      const cursorRow = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", REQUEST_FINANCE_CURSOR).toArray()[0];
      const parsed = cursorRow ? Number(cursorRow.value) : 0;
      const cursor = Number.isFinite(parsed) ? parsed : 0;
      const rows = sql.exec<{ id: number }>("SELECT id FROM requests WHERE id > ? ORDER BY id LIMIT ?", cursor, bounded).toArray();
      let copied = 0;
      if (rows.length > 0) {
        const ids = JSON.stringify(rows.map((row) => row.id));
        sql.exec(
          `INSERT OR IGNORE INTO request_finance (id, at, account_id, is_admin, model, provider, status, upstream_outcome, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, charged_usd, supplier_cash_usd, supplier_credit_usd, currency, rate_provenance, schema_version)
           SELECT r.id, r.at, r.github_id, r.is_admin, r.model, COALESCE(r.upstream, 'openrouter'), r.status, r.upstream_outcome,
                  MAX(0, r.prompt_tokens), MAX(0, MIN(r.cached_tokens, r.prompt_tokens)), MAX(0, r.completion_tokens), r.charged_tokens, r.cost_usd,
                  CASE WHEN COALESCE(r.upstream, 'openrouter') = 'openrouter' THEN r.cost_usd ELSE NULL END,
                  CASE WHEN r.credit_usd IS NULL THEN NULL ELSE r.credit_usd END,
                  'USD',
                  CASE WHEN COALESCE(r.upstream, 'openrouter') = 'openrouter' THEN 'openrouter_cash' WHEN r.credit_usd IS NOT NULL THEN 'recorded_credit' ELSE 'unrecorded' END,
                  1
             FROM requests r WHERE r.id IN (SELECT value FROM json_each(?))`,
          ids,
        );
        copied = sql.exec<{ changed: number }>("SELECT changes() AS changed").one().changed;
        const maxId = rows[rows.length - 1]!.id;
        sql.exec(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          REQUEST_FINANCE_CURSOR,
          String(maxId),
        );
      }
      const done = rows.length < bounded;
      if (done) sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')", REQUEST_FINANCE_READY);
      return { done, copied };
    });
  }

  /**
   * ENG-1148: copies one bounded batch of the pre-deploy retained raw request log into
   * supplier_cost_daily, resuming from the last copied request id. Only ids below the live
   * watermark (supplier_cost_daily:live_from_id) and still inside the keep window are copied;
   * ids at or above the watermark are counted live by recordRequest. The cursor update and the
   * rollup writes share one transaction, so retries are idempotent and resumable. Called from
   * the periodic tick, never at startup or from pruneRawLogs.
   */
  async backfillSupplierCostDaily(now: number, limit = SUPPLIER_COST_BACKFILL_ROWS): Promise<{ done: boolean; copied: number }> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", SUPPLIER_COST_BACKFILLED).toArray().length > 0) return { done: true, copied: 0 };
    const bounded = Math.max(1, Math.min(20000, Math.floor(Number.isFinite(limit) ? limit : SUPPLIER_COST_BACKFILL_ROWS)));
    return this.ctx.storage.transactionSync(() => {
      const setting = (key: string): string | undefined => sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value;
      const liveRaw = setting(SUPPLIER_COST_LIVE_FROM_ID);
      const liveParsed = liveRaw === undefined ? Number.NaN : Number(liveRaw);
      const liveFromId = Number.isFinite(liveParsed) ? Math.floor(liveParsed) : 0;
      const cursorRaw = setting(SUPPLIER_COST_BACKFILL_CURSOR);
      const cursorParsed = cursorRaw === undefined ? Number.NaN : Number(cursorRaw);
      const cursor = Number.isFinite(cursorParsed) ? Math.floor(cursorParsed) : 0;
      const keepCutoffMs = (Math.floor(now / DAY_MS) - SUPPLIER_COST_KEEP_DAYS) * DAY_MS;
      const rows = sql
        .exec<{ id: number; at: number; github_id: number; is_admin: number; model: string; cost_usd: number; credit_usd: number | null; upstream: string }>(
          `SELECT id, at, github_id, is_admin, model, cost_usd, credit_usd, COALESCE(upstream, 'openrouter') AS upstream
             FROM requests
            WHERE id < ? AND id > ? AND at >= ?
            ORDER BY id LIMIT ?`,
          liveFromId,
          cursor,
          keepCutoffMs,
          bounded,
        )
        .toArray();
      for (const row of rows) {
        recordSupplierCostDaily(sql, {
          at: row.at,
          githubId: row.github_id,
          isAdmin: row.is_admin !== 0,
          upstream: row.upstream,
          model: row.model,
          costUsd: row.cost_usd,
          creditUsd: row.credit_usd,
        });
      }
      if (rows.length > 0) {
        const maxId = rows[rows.length - 1]!.id;
        sql.exec(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          SUPPLIER_COST_BACKFILL_CURSOR,
          String(maxId),
        );
      }
      const done = rows.length < bounded;
      if (done) sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')", SUPPLIER_COST_BACKFILLED);
      return { done, copied: rows.length };
    });
  }

  /**
   * ENG-924: read-only aggregate status of the request_finance backfill for the admin endpoint.
   * Reads only the backfill settings keys and one COUNT(*) of request_finance: never request rows
   * or account ids. Timestamps are epoch milliseconds; absent or invalid values read as 0/null.
   */
  async requestFinanceStatus(): Promise<{ cursor: number; done: boolean; rows: number; lastTick: { at: number; copied: number } | null; errorCount: number; lastErrorAt: number | null }> {
    const sql = this.ctx.storage.sql;
    const setting = (key: string): string | undefined => sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value;
    const positive = (raw: string | undefined): number | null => {
      const parsed = raw === undefined ? Number.NaN : Number(raw);
      return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
    };
    const cursor = positive(setting(REQUEST_FINANCE_CURSOR)) ?? 0;
    const done = setting(REQUEST_FINANCE_READY) === "1";
    const rows = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM request_finance").one().n;
    const lastTickAt = positive(setting(REQUEST_FINANCE_LAST_TICK_AT));
    const lastTickCopied = positive(setting(REQUEST_FINANCE_LAST_TICK_COPIED)) ?? 0;
    const lastTick = lastTickAt === null ? null : { at: lastTickAt, copied: lastTickCopied };
    const errorCount = positive(setting(REQUEST_FINANCE_TICK_ERRORS)) ?? 0;
    const lastErrorAt = positive(setting(REQUEST_FINANCE_LAST_ERROR_AT));
    return { cursor, done, rows, lastTick, errorCount, lastErrorAt };
  }

  /**
   * ENG-924: records the outcome of one scheduled request_finance backfill tick in the Directory.
   * Only counts and timestamps are stored: a failed tick bumps the error count and its time,
   * never an error message or any request detail.
   */
  async noteRequestFinanceTick(input: { at: number; copied?: number; failed?: boolean }): Promise<void> {
    const at = Math.floor(Number.isFinite(input.at) ? input.at : 0);
    if (!(at > 0)) return;
    const sql = this.ctx.storage.sql;
    const put = (key: string, value: string) => sql.exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
    this.ctx.storage.transactionSync(() => {
      if (input.failed === true) {
        const previousRow = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", REQUEST_FINANCE_TICK_ERRORS).toArray()[0];
        const previous = previousRow ? Number(previousRow.value) : 0;
        const next = (Number.isFinite(previous) && previous > 0 ? Math.floor(previous) : 0) + 1;
        put(REQUEST_FINANCE_TICK_ERRORS, String(next));
        put(REQUEST_FINANCE_LAST_ERROR_AT, String(at));
        return;
      }
      const copied = Math.max(0, Math.floor(Number(input.copied) || 0));
      put(REQUEST_FINANCE_LAST_TICK_AT, String(at));
      put(REQUEST_FINANCE_LAST_TICK_COPIED, String(copied));
    });
  }

  /** ENG-926: one cached admin dashboard CSV body, or null when it hasn't been built yet. */
  async dashboardCsv(name: string): Promise<{ body: string; builtAt: number } | null> {
    const row = this.ctx.storage.sql.exec<{ body: string; built_at: number }>("SELECT body, built_at FROM dashboard_csv_cache WHERE name = ?", name).toArray()[0];
    return row ? { body: row.body, builtAt: row.built_at } : null;
  }

  /** ENG-926: stores one cached admin dashboard CSV body. */
  async saveDashboardCsv(name: string, body: string, builtAt: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO dashboard_csv_cache (name, body, built_at) VALUES (?, ?, ?)", name, body, builtAt);
  }

  /**
   * Builds `upstream_daily` and `upstream_people` from the request log once: completion tokens
   * weren't kept per upstream before, nor were the people, and days before `upstream_daily`
   * existed (all OpenRouter) weren't in it at all. Each request row records the upstream that
   * served it (OpenRouter for rows from before upstreams were recorded, when it served them
   * all), so that is what's used. Every (day, upstream) row is set to the log's sums, the same
   * as `recordRequest` keeps them, so running it again changes nothing.
   */
  #backfillUpstreams(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", UPSTREAM_ROLLUP_READY).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO upstream_daily (day, upstream, requests, errors, prompt_tokens, cached_tokens, completion_tokens, cash_usd, credit_usd)
         SELECT at / ${DAY_MS}, upstream, COUNT(*), SUM(upstream_error), SUM(prompt_tokens), SUM(cached_tokens), SUM(completion_tokens),
                SUM(CASE WHEN upstream = 'openrouter' THEN cost_usd ELSE 0 END), SUM(CASE WHEN upstream = 'openrouter' THEN 0 ELSE credit_usd END)
         FROM requests WHERE true GROUP BY 1, 2
         ON CONFLICT (day, upstream) DO UPDATE SET requests = excluded.requests, errors = excluded.errors,
           prompt_tokens = excluded.prompt_tokens, cached_tokens = excluded.cached_tokens, completion_tokens = excluded.completion_tokens,
           cash_usd = excluded.cash_usd, credit_usd = excluded.credit_usd`,
      );
      sql.exec(
        `INSERT INTO upstream_people (upstream, github_id, first_day, last_day)
         SELECT upstream, github_id, MIN(at) / ${DAY_MS}, MAX(at) / ${DAY_MS} FROM requests WHERE is_admin = 0 GROUP BY 1, 2
         ON CONFLICT (upstream, github_id) DO UPDATE SET
           first_day = MIN(first_day, excluded.first_day), last_day = MAX(last_day, excluded.last_day)`,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", UPSTREAM_ROLLUP_READY);
    });
  }

  /**
   * Fills `daily_activity.deepseek_cost_usd` for the last DEEPSEEK_BACKFILL_DAYS days from the
   * request log (by the model that served), once, when the column is added: enough for this
   * week's and last week's split in the admin views.
   */
  #backfillDeepseekCost(): void {
    const since = Math.floor(Date.now() / DAY_MS) - DEEPSEEK_BACKFILL_DAYS;
    this.ctx.storage.sql.exec(
      `UPDATE daily_activity SET deepseek_cost_usd = (SELECT COALESCE(SUM(r.cost_usd), 0) FROM requests r
         WHERE r.github_id = daily_activity.github_id AND r.at >= daily_activity.day * ${DAY_MS} AND r.at < (daily_activity.day + 1) * ${DAY_MS}
           AND r.is_admin = 0 AND r.paid = 0 AND r.model = ?)
       WHERE day >= ? AND requests > 0`,
      DEEPSEEK_MODEL,
      since,
    );
  }

  /** Builds `daily_activity` from the request log and events once, the first time this code runs. True when it did. */
  #backfillDailyActivity(): boolean {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", ROLLUP_READY).toArray().length > 0) return false;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM daily_activity");
      sql.exec(
        `INSERT INTO daily_activity (day, github_id, requests, events, charged_tokens, cost_usd)
         SELECT at / ${DAY_MS}, github_id, COUNT(*), 0, SUM(CASE WHEN paid = 0 THEN charged_tokens ELSE 0 END),
                SUM(CASE WHEN paid = 0 THEN cost_usd ELSE 0 END) FROM requests WHERE is_admin = 0 GROUP BY 1, 2`,
      );
      sql.exec(
        `UPDATE daily_activity SET paid_cost_usd = (SELECT COALESCE(SUM(r.cost_usd), 0) FROM requests r
           WHERE r.is_admin = 0 AND r.paid = 1 AND r.github_id = daily_activity.github_id AND r.at / ${DAY_MS} = daily_activity.day)
         WHERE EXISTS (SELECT 1 FROM requests r WHERE r.paid = 1 LIMIT 1)`,
      );
      sql.exec(
        `INSERT INTO daily_activity (day, github_id, requests, events, charged_tokens, cost_usd)
         SELECT at / ${DAY_MS}, github_id, 0, COUNT(*), 0, 0 FROM events WHERE true GROUP BY 1, 2
         ON CONFLICT (day, github_id) DO UPDATE SET events = events + excluded.events`,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", ROLLUP_READY);
    });
    return true;
  }

  /** Counts the sessions already in `events` into `daily_activity.sessions`, once, when the column is added. */
  #backfillSessions(): void {
    this.ctx.storage.sql.exec(
      `UPDATE daily_activity SET sessions = (
         SELECT COUNT(*) FROM (SELECT github_id, MIN(at) AS first_at FROM events WHERE session_id IS NOT NULL GROUP BY github_id, session_id) s
         WHERE s.github_id = daily_activity.github_id AND s.first_at / ${DAY_MS} = daily_activity.day)
       WHERE events > 0`,
    );
  }

  /** Fills `daily_activity`'s prompt and completion tokens from the request log (admins left out, as there), once, when the columns are added. */
  #backfillDailyTokens(): void {
    this.ctx.storage.sql.exec(
      `UPDATE daily_activity SET prompt_tokens = t.prompt, completion_tokens = t.completion
       FROM (SELECT at / ${DAY_MS} AS day, github_id, SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion FROM requests WHERE is_admin = 0 GROUP BY 1, 2) AS t
       WHERE daily_activity.day = t.day AND daily_activity.github_id = t.github_id`,
    );
  }

  /** Builds `person_totals` from the request log once; `recordRequest` keeps it from then on. */
  #backfillPersonTotals(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", PERSON_TOTALS_READY).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO person_totals (github_id, prompt_tokens, completion_tokens, cost_usd, requests, last_at)
         SELECT github_id, SUM(prompt_tokens), SUM(completion_tokens), SUM(cost_usd), COUNT(*), MAX(at) FROM requests WHERE true GROUP BY github_id
         ON CONFLICT (github_id) DO UPDATE SET prompt_tokens = excluded.prompt_tokens, completion_tokens = excluded.completion_tokens,
           cost_usd = excluded.cost_usd, requests = excluded.requests, last_at = excluded.last_at`,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", PERSON_TOTALS_READY);
    });
  }

  /**
   * Opens one `grant_history` row per cap already in `grants`, once. Its time is the latest admin
   * log entry that gave the person Full (a grant by username, a pre-grant, or a granted access
   * request), the only ways a cap was set before this was kept; NULL when there is none.
   */
  #seedGrantHistory(): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM settings WHERE key = ?", GRANT_HISTORY_READY).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO grant_history (github_id, weekly_usd, weekly_tokens, set_at)
         SELECT g.github_id, g.weekly_usd, g.weekly_tokens,
                (SELECT MAX(l.changed_at) FROM config_log l
                  WHERE (l.key LIKE 'person_level:' || g.github_id || ':%' AND l.new_value = '"full"')
                     OR l.key LIKE 'pregrant:' || g.github_id || ':%'
                     OR (l.key LIKE 'access_request:' || g.github_id || ':%' AND l.new_value = '"granted"'))
         FROM grants g WHERE NOT EXISTS (SELECT 1 FROM grant_history h WHERE h.github_id = g.github_id AND h.ended_at IS NULL)`,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES (?, '1')", GRANT_HISTORY_READY);
    });
  }

  /** Free tokens and cost go in `charged_tokens` and `cost_usd`; paid cost in `paid_cost_usd`. */
  #addActivity(
    githubId: number,
    at: number,
    change: {
      requests: number;
      events: number;
      chargedTokens: number;
      costUsd: number;
      paidCostUsd?: number;
      creditUsd?: number;
      sessions?: number;
      deepseekCostUsd?: number;
      promptTokens?: number;
      completionTokens?: number;
      harnessRequests?: number;
      harnessTokens?: number;
      errorEvents?: number;
    },
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO daily_activity (day, github_id, requests, events, charged_tokens, cost_usd, paid_cost_usd, credit_usd, sessions, deepseek_cost_usd, prompt_tokens, completion_tokens, harness_requests, harness_tokens, error_events)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, github_id) DO UPDATE SET error_events = error_events + excluded.error_events,
         requests = requests + excluded.requests, events = events + excluded.events, sessions = sessions + excluded.sessions,
         charged_tokens = charged_tokens + excluded.charged_tokens, cost_usd = cost_usd + excluded.cost_usd,
         paid_cost_usd = paid_cost_usd + excluded.paid_cost_usd, credit_usd = credit_usd + excluded.credit_usd,
         deepseek_cost_usd = deepseek_cost_usd + excluded.deepseek_cost_usd,
         prompt_tokens = prompt_tokens + excluded.prompt_tokens, completion_tokens = completion_tokens + excluded.completion_tokens,
         harness_requests = harness_requests + excluded.harness_requests, harness_tokens = harness_tokens + excluded.harness_tokens`,
      Math.floor(at / DAY_MS),
      githubId,
      change.requests,
      change.events,
      change.chargedTokens,
      change.costUsd,
      change.paidCostUsd ?? 0,
      change.creditUsd ?? 0,
      change.sessions ?? 0,
      change.deepseekCostUsd ?? 0,
      change.promptTokens ?? 0,
      change.completionTokens ?? 0,
      change.harnessRequests ?? 0,
      change.harnessTokens ?? 0,
      change.errorEvents ?? 0,
    );
  }

  // ─── Admission ────────────────────────────────────────────────────────────

  /**
   * Admits a GitHub account (one person per numeric GitHub id), atomically: existing people
   * pass; admins pass; everyone else needs room under `maxActive`, and then either open
   * admission with an account old enough, or an unused invite code. A device id already
   * holding a grant for another account is refused (one grant per account and device).
   */
  async admit(input: {
    githubId: number;
    login: string;
    isAdmin: boolean;
    inviteCode: string | undefined;
    clientDeviceId: string | null;
    /**
     * The account needs an invite even with open admission: its GitHub account is younger than
     * the minimum age, or has no public activity (see app.ts).
     */
    accountTooNew: boolean;
    /** Admit accounts that aren't too new without an invite. */
    openAdmission?: boolean;
    /**
     * Admission is invite-only, so `maxActive` applies. With open admission (false here) there
     * is no cap on people; the queue holds free spend inside the budget instead.
     */
    inviteOnly?: boolean;
    maxActive: number;
    /** A referral code the sign-up carried (normalized). */
    referralCode?: string | undefined;
    /**
     * The link campaign a dl.new web sign-up came from (first touch), kept on a new account as
     * `signup_source`/`signup_campaign` (ENG-88). Paid web sign-ups carry none: NULL.
     */
    signupCampaign?: Campaign | undefined;
    /** ENG-607: the sign-in's touch, kept on a new account (first and last touch). */
    touch?: Touch | undefined;
    /** ENG-988: the first-party visitor id (dl_vid) a web sign-in came with, kept on the account. */
    visitorId?: string | undefined;
    /** ENG-1138: the GitHub primary verified email GitHub reported for this sign-in, kept once on the account (at creation, or at the first sign-in after it was recorded). */
    githubVerifiedEmail?: string | undefined;
    /** A keyed hash of the network the sign-in came from (referral anti-abuse). */
    networkHash?: string | undefined;
    /** The effective settings; without them nobody is queued. */
    policy?: Policy;
    /** The GitHub signals read at sign-in, and the level they give. */
    signals?: GithubSignals;
    level?: Level;
    levelReason?: LevelReason;
    /** The creation-batch check flagged the account at this sign-in. */
    batchFlagged?: boolean;
    /** Starter has a weekly allowance right now (STARTER_WEEKLY_TOKENS above 0): for `signup_tokens`. */
    starterTokens?: boolean;
    /**
     * An event code (event-codes.ts) a new open sign-up gave: one use is counted with the sign-up,
     * atomically; a code used up, expired or ended since it was checked refuses the sign-up.
     */
    eventCodeId?: number;
    now: number;
  }): Promise<AdmitResult> {
    const inviteHash = input.inviteCode ? await sha256Hex(normalizeInviteCode(input.inviteCode)) : undefined;
    const sql = this.ctx.storage.sql;
    if (input.policy) this.#runWeeklyQueue(input.now, input.policy);
    return this.ctx.storage.transactionSync((): AdmitResult => {
      if (input.clientDeviceId) {
        const holder = sql.exec<{ github_id: number }>("SELECT github_id FROM devices WHERE device_id = ?", input.clientDeviceId).toArray()[0];
        if (holder && holder.github_id !== input.githubId) {
          sql.exec(
            "INSERT INTO device_refusals (at, github_id, login, device_id, holder_id) VALUES (?, ?, ?, ?, ?)",
            input.now,
            input.githubId,
            input.login,
            input.clientDeviceId,
            holder.github_id,
          );
          return { ok: false, reason: "device_taken" };
        }
      }
      const level = input.level ?? "full";
      const reason = input.levelReason ?? "qualifies";
      const sig = input.signals;
      const levelValues = [level, reason, sig?.accountAgeDays ?? null, sig?.publicRepos ?? null, sig?.followers ?? null, sig?.contributions ?? null, sig?.restrictedContributions ?? null, sig ? input.now : null] as const;
      const visitorId = cleanVisitorId(input.visitorId) ?? null;
      const admitted = (via: "existing" | "admin" | "open" | "invite" | "grant", created: boolean, createdLevel: Level = level): AdmitResult => {
        if (created && visitorId !== null) sql.exec("UPDATE people SET visitor_id = COALESCE(visitor_id, ?) WHERE github_id = ?", visitorId, input.githubId);
        // ENG-1138: the GitHub primary verified email a GitHub account was made with, once; for an
        // account from before it was recorded, its next GitHub sign-in records it.
        if (input.githubVerifiedEmail) noteGithubVerifiedEmail(sql, { account: input.githubId, email: input.githubVerifiedEmail, now: input.now });
        if (created) recordFunnelEvent(sql, { id: `acct:${input.githubId}`, at: input.now, event: "account_created", account: input.githubId, ...(visitorId !== null ? { visitor: visitorId } : {}), props: { via, level: createdLevel } });
        // ENG-1231: mirror the sign-up row to PostHog (and $identify the visitor) fire-and-forget.
        if (created) this._forwardFunnel(`acct:${input.githubId}`);
        // ENG-88: where a new account came from, kept once and never overwritten by a later sign-in.
        if (created && input.signupCampaign) {
          sql.exec(
            "UPDATE people SET signup_source = ?, signup_campaign = ? WHERE github_id = ? AND signup_source IS NULL",
            input.signupCampaign.source,
            input.signupCampaign.campaign,
            input.githubId,
          );
        }
        // ENG-607: the sign-in's touch, on the new account only (a returning account keeps its own).
        if (created) writeTouch(sql, input.githubId, input.touch);
        if (sig) this.#storeExtraSignals(input.githubId, sig);
        // The batch flag follows the rules, except on a level an admin or an invite set: that stands as it is.
        if (sig) sql.exec("UPDATE people SET batch_flag = ? WHERE github_id = ? AND (level_reason IS NULL OR level_reason NOT IN ('admin', 'invite'))", input.batchFlagged ? 1 : 0, input.githubId);
        // Whether the person had free tokens at sign-up, for retention: who could use dl from the start.
        if (created) {
          sql.exec(
            "UPDATE people SET signup_tokens = CASE WHEN level != 'starter' THEN 1 ELSE ? END WHERE github_id = ? AND signup_tokens IS NULL",
            input.starterTokens === true && !input.batchFlagged ? 1 : 0,
            input.githubId,
          );
        }
        if (input.clientDeviceId) sql.exec("INSERT OR IGNORE INTO devices (device_id, github_id) VALUES (?, ?)", input.clientDeviceId, input.githubId);
        const referralCode = this.#ensureCode(input.githubId, input.login, input.now);
        if (created && via !== "admin" && input.referralCode) this.#recordReferral(input.githubId, input.login, input.referralCode, input.now);
        if (input.networkHash) this.#recordNetwork(input.githubId, input.networkHash, input.now);
        let queued = false;
        let queueStarted = false;
        // Open sign-ups wait for free tokens while spend is near the cap or others are waiting.
        // Invited people and admins don't: an invite is the owner's own choice.
        if (created && via === "open" && input.policy) {
          const waiting = this.#waitingCount();
          const spend = this.#spendSync(input.now);
          if (shouldQueue({ weekUsd: spend.capWeekUsd, weekCreditUsd: spend.freeCreditWeekUsd, queueLength: waiting, policy: input.policy })) {
            sql.exec("INSERT OR IGNORE INTO queue (github_id, queued_at) VALUES (?, ?)", input.githubId, input.now);
            queued = true;
            queueStarted = waiting === 0;
          }
        }
        const firstSignup = created && (via === "open" || via === "invite") ? this.#firstSignupAlert(input.githubId, input.login, via, queued, input.policy?.adminIds ?? [], input.now) : undefined;
        return { ok: true, created, via, queued, queueStarted, referralCode, ...(firstSignup ? { firstSignup } : {}) };
      };
      const existing = sql.exec<PersonRow>("SELECT * FROM people WHERE github_id = ?", input.githubId).toArray()[0];
      if (existing) {
        // A blocked account can't sign in again (admins unblock it from the dashboard).
        if (existing.status === "blocked") return { ok: false, reason: "blocked" };
        sql.exec("UPDATE people SET login = ? WHERE github_id = ?", input.login, input.githubId);
        // A Starter account that signs in again with an invite code redeems it for Full. A Full
        // account's code is left unused for someone else.
        let redeemed = false;
        if (inviteHash && existing.level !== "full") {
          const invite = sql.exec<{ id: number; used_by: number | null }>("SELECT id, used_by FROM invites WHERE code_hash = ?", inviteHash).toArray()[0];
          if (!invite || invite.used_by !== null) return { ok: false, reason: "invalid_invite" };
          sql.exec("UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?", input.githubId, input.now, invite.id);
          sql.exec("UPDATE people SET level = 'full', level_reason = 'invite' WHERE github_id = ?", input.githubId);
          redeemed = true;
        }
        if (sig) {
          sql.exec(
            "UPDATE people SET account_age_days = ?, public_repos = ?, followers = ?, contributions = ?, restricted_contributions = ?, signals_at = ? WHERE github_id = ?",
            sig.accountAgeDays,
            sig.publicRepos,
            sig.followers,
            sig.contributions,
            sig.restrictedContributions,
            input.now,
            input.githubId,
          );
          // An admin's own choice of level, and a redeemed invite, stand until an admin changes them.
          if (!redeemed && existing.level_reason !== "admin" && existing.level_reason !== "invite") sql.exec("UPDATE people SET level = ?, level_reason = ? WHERE github_id = ?", level, reason, input.githubId);
        }
        return admitted("existing", false);
      }
      if (input.isAdmin) {
        sql.exec(
          "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, level, level_reason, account_age_days, public_repos, followers, contributions, restricted_contributions, signals_at) VALUES (?, ?, 'active', ?, 'admin', ?, ?, ?, ?, ?, ?, ?, ?)",
          input.githubId,
          input.login,
          input.now,
          ...levelValues,
        );
        return admitted("admin", true);
      }
      // An admin gave this GitHub id free tokens before it signed up: Full, reason "admin", used
      // once. The owner's own choice, like an invite, and it skips the cohort cap and the queue.
      const pregrant = sql.exec<{ github_id: number; weekly_usd: number | null }>("SELECT github_id, weekly_usd FROM pregrants WHERE github_id = ? AND used_at IS NULL", input.githubId).toArray()[0];
      if (pregrant) {
        sql.exec("UPDATE pregrants SET used_at = ? WHERE github_id = ?", input.now, input.githubId);
        sql.exec(
          "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, level, level_reason, account_age_days, public_repos, followers, contributions, restricted_contributions, signals_at) VALUES (?, ?, 'active', ?, 'grant', 'full', 'admin', ?, ?, ?, ?, ?, ?)",
          input.githubId,
          input.login,
          input.now,
          ...levelValues.slice(2),
        );
        const result = admitted("grant", true, "full");
        return result.ok && pregrant.weekly_usd !== null && pregrant.weekly_usd > 0 ? { ...result, grantUsdPerWeek: pregrant.weekly_usd } : result;
      }
      if (input.inviteOnly !== false) {
        const active = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM people WHERE status = 'active' AND admitted_via != 'admin'").toArray()[0]?.n ?? 0;
        if (active >= input.maxActive) return { ok: false, reason: "cohort_full" };
      }
      if (input.openAdmission && !input.accountTooNew) {
        if (input.eventCodeId !== undefined && !useEventCode(sql, { id: input.eventCodeId, githubId: input.githubId, login: input.login, now: input.now })) {
          return { ok: false, reason: "invalid_event_code" };
        }
        sql.exec(
          "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, level, level_reason, account_age_days, public_repos, followers, contributions, restricted_contributions, signals_at) VALUES (?, ?, 'active', ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)",
          input.githubId,
          input.login,
          input.now,
          ...levelValues,
        );
        return admitted("open", true);
      }
      if (!inviteHash) return { ok: false, reason: "needs_invite" };
      const invite = sql.exec<{ id: number; used_by: number | null }>("SELECT id, used_by FROM invites WHERE code_hash = ?", inviteHash).toArray()[0];
      if (!invite || invite.used_by !== null) return { ok: false, reason: "invalid_invite" };
      sql.exec("UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?", input.githubId, input.now, invite.id);
      // An invite is the owner's own choice: it always gives Full, whatever the signals say.
      sql.exec(
        "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, level, level_reason, account_age_days, public_repos, followers, contributions, restricted_contributions, signals_at) VALUES (?, ?, 'active', ?, ?, 'full', 'invite', ?, ?, ?, ?, ?, ?)",
        input.githubId,
        input.login,
        input.now,
        `invite:${invite.id}`,
        sig?.accountAgeDays ?? null,
        sig?.publicRepos ?? null,
        sig?.followers ?? null,
        sig?.contributions ?? null,
        sig?.restrictedContributions ?? null,
        sig ? input.now : null,
      );
      return admitted("invite", true, "full");
    });
  }

  /**
   * The first-user alert, for a person just admitted by open admission or an invite. The key is
   * marked on the first such admission and never again, so it can't send twice; when people
   * were admitted before this alert existed, it is marked without sending.
   */
  #firstSignupAlert(githubId: number, login: string, via: "open" | "invite", queued: boolean, adminIds: readonly number[], now: number): Alert | undefined {
    if (!this.#markAlert("first-signup", now)) return undefined;
    const sql = this.ctx.storage.sql;
    const others =
      sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM people WHERE github_id != ? AND ${notAdmin("github_id")}`, githubId, JSON.stringify([...adminIds])).toArray()[0]?.n ?? 0;
    if (others > 0) return undefined;
    const referral = sql.exec("SELECT 1 FROM referrals WHERE referred_id = ? AND outcome = 'ok'", githubId).toArray().length > 0;
    return firstSignupAlert({ login, how: { via, referral }, at: now, queued });
  }

  // ─── Referrals ────────────────────────────────────────────────────────────

  /** Gives a person their stable referral code, once. */
  #ensureCode(githubId: number, login: string, now: number): string {
    const sql = this.ctx.storage.sql;
    const existing = sql.exec<{ code: string }>("SELECT code FROM referral_codes WHERE github_id = ?", githubId).toArray()[0];
    if (existing) return existing.code;
    const plain = this.#codeLogin(githubId, login).toLowerCase();
    const plainTaken = sql.exec("SELECT 1 FROM referral_codes WHERE code = ?", plain).toArray().length > 0;
    const code = codeFor(plain, githubId, plainTaken);
    sql.exec("INSERT INTO referral_codes (code, github_id, created_at) VALUES (?, ?, ?)", code, githubId, now);
    return code;
  }

  /**
   * The login a new referral code is made from (ENG-111). A Free-plan account's `people.login` is
   * its account id (`acct_<base36>`), so its links read `/r/acct…`; its GitHub login is nicer and
   * is what an invite link should say. Codes already handed out are kept (`#ensureCode`).
   */
  #codeLogin(githubId: number, login: string): string {
    if (!login.startsWith("acct_")) return login;
    const label = this.ctx.storage.sql.exec<{ label: string | null }>("SELECT label FROM identities WHERE kind = 'github' AND account = ?", githubId).toArray()[0]?.label;
    return label && label.trim() !== "" ? label : login;
  }

  /** The person's referral code, when they have one (ENG-479: the /usage page's invite line). */
  async referralCode(githubId: number): Promise<string | undefined> {
    return this.ctx.storage.sql.exec<{ code: string }>("SELECT code FROM referral_codes WHERE github_id = ?", githubId).toArray()[0]?.code;
  }

  #recordReferral(githubId: number, login: string, code: string, now: number): void {
    const sql = this.ctx.storage.sql;
    const owner = sql.exec<{ github_id: number }>("SELECT github_id FROM referral_codes WHERE code = ?", code).toArray()[0]?.github_id;
    // ENG-477: the signing-in login can differ from the account's stored login (a dl.new account
    // number signs in as `acct_…` while its people row keeps the GitHub login), so the code can be
    // the account's own login without matching the signing-in label. Compare both.
    const ownLogin = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", githubId).toArray()[0]?.login;
    let outcome: ReferralOutcome = "ok";
    if (owner === githubId || code === login.toLowerCase() || code === ownLogin?.toLowerCase()) outcome = "self";
    else if (owner === undefined) outcome = "unknown_code";
    sql.exec(
      "INSERT OR IGNORE INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (?, ?, ?, ?, ?)",
      githubId,
      outcome === "ok" ? owner! : null,
      code,
      now,
      outcome,
    );
  }

  /**
   * Remembers a network a person signed in from, and stops any referral between two people
   * seen on the same network (at sign-up or later).
   */
  #recordNetwork(githubId: number, netHash: string, now: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR IGNORE INTO person_networks (github_id, net_hash, first_at) VALUES (?, ?, ?)", githubId, netHash, now);
    sql.exec(
      `UPDATE referrals SET outcome = 'same_network'
       WHERE outcome = 'ok' AND (referred_id = ? OR referrer_id = ?)
         AND EXISTS (SELECT 1 FROM person_networks a JOIN person_networks b ON a.net_hash = b.net_hash
                     WHERE a.github_id = referrals.referred_id AND b.github_id = referrals.referrer_id)`,
      githubId,
      githubId,
    );
  }

  /**
   * A new Free-plan account's sign-up (ENG-111): records the invite code it carried, once, with
   * admission's rules (`#recordReferral`: no self-referral, an unknown code ignored), then its
   * network so the same-network check applies to it too. The caller only calls this when the
   * account was just created; a later sign-in carries no referral.
   */
  async recordFreePlanSignup(input: { githubId: number; login: string; code?: string | undefined; networkHash?: string | undefined; now: number }): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      if (input.code) this.#recordReferral(input.githubId, input.login, input.code, input.now);
      if (input.networkHash) this.#recordNetwork(input.githubId, input.networkHash, input.now);
    });
  }

  /** Counting referral pairs for one person or everyone (`githubId` undefined). */
  #pairs(githubId?: number): Pair[] {
    const sql = this.ctx.storage.sql;
    const rows =
      githubId === undefined
        ? sql.exec<{ referrer_id: number; referred_id: number }>("SELECT referrer_id, referred_id FROM referrals WHERE outcome = 'ok'").toArray()
        : sql
            .exec<{ referrer_id: number; referred_id: number }>(
              "SELECT referrer_id, referred_id FROM referrals WHERE outcome = 'ok' AND (referrer_id = ? OR referred_id = ?)",
              githubId,
              githubId,
            )
            .toArray();
    return rows.map((row) => ({ referrer: row.referrer_id, referred: row.referred_id }));
  }

  /** The public lookup behind `GET /v1/referrals/<code>`: the current login of an admitted, unsuspended account. */
  async referralCodeOwner(code: string): Promise<{ login: string } | undefined> {
    const row = this.ctx.storage.sql
      .exec<{ login: string }>(
        "SELECT p.login AS login FROM referral_codes c JOIN people p ON p.github_id = c.github_id WHERE c.code = ? AND p.status = 'active'",
        code,
      )
      .toArray()[0];
    return row ? { login: row.login } : undefined;
  }

  /**
   * ENG-172: the friends who signed up with `referrerId`'s invite code (`ok` pairs), newest first:
   * their GitHub login, when they joined, and whether the one-time first-request reward has been
   * credited for them. Never an email, account number or network data.
   */
  async referralJoined(referrerId: number): Promise<Array<{ referredId: number; login: string; at: number; rewarded: boolean }>> {
    const rows = this.ctx.storage.sql
      .exec<{ referred_id: number; login: string; at: number; rewarded: number }>(
        `SELECT r.referred_id AS referred_id, p.login AS login, r.at AS at,
                EXISTS(SELECT 1 FROM referral_rewards rr WHERE rr.referred_id = r.referred_id) AS rewarded
           FROM referrals r JOIN people p ON p.github_id = r.referred_id
          WHERE r.referrer_id = ? AND r.outcome = 'ok'
          ORDER BY r.at DESC, r.referred_id DESC`,
        referrerId,
      )
      .toArray();
    return rows.map((row) => ({ referredId: row.referred_id, login: row.login, at: row.at, rewarded: row.rewarded === 1 }));
  }

  /**
   * The referrer a first-request reward would pay right now (ENG-99), without claiming it:
   * `forId` has made no request yet, signed up with an `ok` referral, the referrer is not
   * blocked, suspended or internal (nor is `forId`), and the referrer is under `max` rewards.
   * `undefined` when there is nothing to reward. The caller checks the budgets and then claims
   * with `claimReferralReward`, which is what records it once.
   */
  async pendingReferralReward(input: { forId: number; max: number }): Promise<{ referrerId: number } | undefined> {
    const sql = this.ctx.storage.sql;
    if (input.max <= 0) return undefined;
    // Its first recorded request: the settle writes the request row (and person_totals with it) before
    // the reward is decided (ENG-142), so "no row yet" became "at most this one request".
    if ((sql.exec<{ requests: number }>("SELECT requests FROM person_totals WHERE github_id = ?", input.forId).toArray()[0]?.requests ?? 0) > 1) return undefined;
    if (sql.exec("SELECT 1 FROM referral_rewards WHERE referred_id = ?", input.forId).toArray().length > 0) return undefined;
    const row = sql.exec<{ referrer_id: number }>("SELECT referrer_id FROM referrals WHERE referred_id = ? AND outcome = 'ok' AND referrer_id IS NOT NULL", input.forId).toArray()[0];
    if (!row) return undefined;
    const referrer = sql.exec<{ status: string }>("SELECT status FROM people WHERE github_id = ?", row.referrer_id).toArray()[0];
    if (!referrer || referrer.status === "blocked" || referrer.status === "suspended") return undefined;
    if (internalAmong(sql, [row.referrer_id]).length > 0 || internalAmong(sql, [input.forId]).length > 0) return undefined;
    const rewards = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM referral_rewards WHERE referrer_id = ?", row.referrer_id).toArray()[0]?.n ?? 0;
    return rewards >= input.max ? undefined : { referrerId: row.referrer_id };
  }

  /**
   * Claims the first-request referral reward once (ENG-99): true only for the call that recorded
   * it, so the grant happens once even on a retry. Re-checks the first request and the cap.
   */
  async claimReferralReward(input: { forId: number; referrerId: number; now: number; max: number }): Promise<boolean> {
    if (input.max <= 0) return false;
    let won = false;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if ((sql.exec<{ requests: number }>("SELECT requests FROM person_totals WHERE github_id = ?", input.forId).toArray()[0]?.requests ?? 0) > 1) return;
      const rewards = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM referral_rewards WHERE referrer_id = ?", input.referrerId).toArray()[0]?.n ?? 0;
      if (rewards >= input.max) return;
      won =
        sql
          .exec("INSERT INTO referral_rewards (referred_id, referrer_id, at) VALUES (?, ?, ?) ON CONFLICT(referred_id) DO NOTHING RETURNING referred_id", input.forId, input.referrerId, input.now)
          .toArray().length > 0;
    });
    return won;
  }

  /**
   * ENG-695 (GROWTH-265): records that `referred`'s first paid plan invoice was taken and earns
   * its free months, once. The cap is checked and the row written in one statement. Returns
   * `credited` only for the call that recorded it under the cap: the Stripe credits happen then,
   * after this returned, so a replay neither records nor credits again. `capped` is a paid
   * referral the inviter's `max` left uncredited (no row, it never counts); `already` is a replay
   * or a second invoice for the same person.
   */
  async referralMonthCredit(input: { referred: number; referrer: number; invoiceId: string; tier: string; inviteeCents: number; inviterCents: number; max: number; now: number }): Promise<"credited" | "capped" | "already"> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM referral_months WHERE referred_id = ?", input.referred).toArray().length > 0) return "already";
    return sql
      .exec<{ outcome: string }>(
        `INSERT INTO referral_months (referred_id, referrer_id, invoice_id, tier, invitee_cents, inviter_cents, outcome, at)
         SELECT ?, ?, ?, ?, ?, ?, 'credited', ?
          WHERE ? > 0 AND (SELECT COUNT(*) FROM referral_months WHERE referrer_id = ? AND outcome = 'credited') < ?
         ON CONFLICT(referred_id) DO NOTHING RETURNING outcome`,
        input.referred,
        input.referrer,
        input.invoiceId,
        input.tier,
        input.inviteeCents,
        input.inviterCents,
        input.now,
        input.max,
        input.referrer,
        input.max,
      )
      .toArray()[0]?.outcome === "credited"
      ? "credited"
      : "capped";
  }

  /**
   * ENG-695: how many paid plan payments (amount > 0) this account has under ids other than
   * `except`: 0 until its first one is recorded. A Checkout's claim records its invoice already
   * (claimCheckout), under the Session's id, so both are left out of "earlier".
   */
  async paidPlanPayments(githubId: number, except: readonly string[] = []): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM payments WHERE github_id = ? AND kind = 'pro' AND amount_cents > 0 AND id NOT IN (SELECT value FROM json_each(?))", githubId, JSON.stringify([...except])).toArray()[0]?.n ?? 0;
  }

  /** ENG-695: whether the account is one of our internal service accounts (`internal_accounts`). */
  async isInternalAccount(githubId: number): Promise<boolean> {
    return internalAmong(this.ctx.storage.sql, [githubId]).length > 0;
  }


  /**
   * ENG-695: who invited `referred` (the `ok` outcome only: not a self-referral, an unknown code
   * or the same network) and whether that inviter is internal. Undefined without such a pair.
   * Rows are keyed on the account number, as the people table is.
   */
  async referralInviter(referred: number): Promise<{ referrerId: number; referrerInternal: boolean } | undefined> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ referrer_id: number }>("SELECT referrer_id FROM referrals WHERE referred_id = ? AND outcome = 'ok' AND referrer_id IS NOT NULL", referred).toArray()[0];
    if (!row) return undefined;
    return { referrerId: row.referrer_id, referrerInternal: internalAmong(sql, [row.referrer_id]).length > 0 };
  }

  /** ENG-695 (called from GET /admin/referrals): how many referral free months were credited, the cents each side, and the latest. */
  async referralMonthView(): Promise<{ credited: number; centsInvitee: number; centsInviter: number; recent: Array<{ referred: string | null; referrer: string | null; invoiceId: string; tier: string; inviteeCents: number; inviterCents: number; at: number }> }> {
    const sql = this.ctx.storage.sql;
    const totals = sql.exec<{ credited: number; invitee: number; inviter: number }>(
      `SELECT COUNT(*) AS credited, COALESCE(SUM(invitee_cents), 0) AS invitee, COALESCE(SUM(inviter_cents), 0) AS inviter FROM referral_months`,
    ).toArray()[0];
    const recent = sql
      .exec<{ referred: string | null; referrer: string | null; invoice_id: string; tier: string; invitee_cents: number; inviter_cents: number; at: number }>(
        `SELECT p.login AS referred, q.login AS referrer, m.invoice_id, m.tier, m.invitee_cents, m.inviter_cents, m.at
           FROM referral_months m LEFT JOIN people p ON p.github_id = m.referred_id LEFT JOIN people q ON q.github_id = m.referrer_id
          ORDER BY m.at DESC, m.referred_id DESC LIMIT 20`,
      )
      .toArray();
    return {
      credited: totals?.credited ?? 0,
      centsInvitee: totals?.invitee ?? 0,
      centsInviter: totals?.inviter ?? 0,
      recent: recent.map((row) => ({ referred: row.referred, referrer: row.referrer, invoiceId: row.invoice_id, tier: row.tier, inviteeCents: row.invitee_cents, inviterCents: row.inviter_cents, at: row.at })),
    };
  }

  // ─── The queue ────────────────────────────────────────────────────────────

  #waitingCount(): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM queue WHERE admitted_at IS NULL").toArray()[0]?.n ?? 0;
  }

  /** Everyone waiting, front of the line first. */
  #line(policy: Pick<Policy, "queueReferralPlaces">): Waiting[] {
    const rows = this.ctx.storage.sql.exec<{ github_id: number; queued_at: number }>("SELECT github_id, queued_at FROM queue WHERE admitted_at IS NULL").toArray();
    const friends = everActiveFriends(this.ctx.storage.sql, rows.map((row) => row.github_id));
    return queueOrder(
      rows.map((row) => ({ githubId: row.github_id, queuedAt: row.queued_at, activeFriends: friends.get(row.github_id) ?? 0 })),
      policy.queueReferralPlaces,
    );
  }

  /** Last week's free cost and actives (non-admins with a request), and the forecast from them. */
  #forecast(now: number, policy: Policy): Forecast {
    const thisWeek = weekStart(now) / DAY_MS;
    const admins = JSON.stringify(policy.adminIds);
    const last = this.ctx.storage.sql
      .exec<{ actives: number; usd: number | null; credit: number | null }>(
        `SELECT COUNT(DISTINCT github_id) AS actives, SUM(cost_usd) AS usd, SUM(credit_usd) AS credit FROM daily_activity
         WHERE day >= ? AND day < ? AND requests > 0
           AND github_id NOT IN (SELECT github_id FROM people WHERE admitted_via = 'admin') AND github_id NOT IN (SELECT value FROM json_each(?))`,
        thisWeek - 7,
        thisWeek,
        admins,
      )
      .toArray()[0];
    const spend = this.#spendSync(now);
    // With Luminal serving, the queue protects the credit (see queue.ts).
    if (creditMode(policy)) return creditForecast({ lastWeekCreditUsd: last?.credit ?? 0, lastWeekActives: last?.actives ?? 0, policy, creditUsedUsd: spend.creditUsedUsd });
    return forecast({ lastWeekUsd: last?.usd ?? 0, lastWeekActives: last?.actives ?? 0, policy, totalSpentUsd: spend.capTotalUsd });
  }

  /** Monday's admission, once per week, on the first call of the week (see queue.ts). */
  #runWeeklyQueue(now: number, policy: Policy): void {
    const sql = this.ctx.storage.sql;
    const week = weekStart(now);
    if (sql.exec("SELECT 1 FROM queue_runs WHERE week_start = ?", week).toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      const line = this.#line(policy);
      const plan = this.#forecast(now, policy);
      const admit = line.slice(0, Math.min(line.length, plan.room));
      for (const person of admit) sql.exec("UPDATE queue SET admitted_at = ?, admitted_how = 'weekly' WHERE github_id = ?", now, person.githubId);
      sql.exec(
        "INSERT INTO queue_runs (week_start, ran_at, admitted, waiting_before, avg_usd, actives, budget_usd) VALUES (?, ?, ?, ?, ?, ?, ?)",
        week,
        now,
        admit.length,
        line.length,
        plan.avgUsd,
        plan.actives,
        plan.budgetUsd,
      );
    });
  }

  #place(githubId: number, now: number, policy: Policy): QueuePlace | null {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM queue WHERE github_id = ? AND admitted_at IS NULL", githubId).toArray().length === 0) return null;
    const line = this.#line(policy);
    const position = line.findIndex((person) => person.githubId === githubId) + 1;
    const lastRun = sql.exec<{ admitted: number }>("SELECT admitted FROM queue_runs WHERE admitted > 0 ORDER BY week_start DESC LIMIT 1").toArray()[0];
    const perWeek = lastRun?.admitted ?? Math.min(this.#forecast(now, policy).room, line.length);
    return { position, etaAt: etaAt(position, perWeek, now), waiting: line.length };
  }

  /** Admin: the line, front first. */
  async queueView(now: number, envPolicy: Policy): Promise<{ waiting: Array<{ position: number; githubId: number; login: string | null; queuedAt: number; activeFriends: number }>; runs: QueueRun[]; forecast: Forecast }> {
    const policy = this.#policy(envPolicy);
    this.#runWeeklyQueue(now, policy);
    const logins = new Map(this.ctx.storage.sql.exec<{ github_id: number; login: string }>("SELECT p.github_id, p.login FROM people p JOIN queue q ON q.github_id = p.github_id WHERE q.admitted_at IS NULL").toArray().map((row) => [row.github_id, row.login]));
    return {
      waiting: this.#line(policy).map((person, index) => ({ position: index + 1, githubId: person.githubId, login: logins.get(person.githubId) ?? null, queuedAt: person.queuedAt, activeFriends: person.activeFriends })),
      runs: this.ctx.storage.sql
        .exec<{ week_start: number; ran_at: number; admitted: number; waiting_before: number; avg_usd: number; actives: number; budget_usd: number | null }>("SELECT * FROM queue_runs ORDER BY week_start DESC LIMIT 12")
        .toArray()
        .map((row) => ({ weekStart: row.week_start, ranAt: row.ran_at, admitted: row.admitted, waitingBefore: row.waiting_before, avgUsd: row.avg_usd, actives: row.actives, budgetUsd: row.budget_usd })),
      forecast: this.#forecast(now, policy),
    };
  }

  /** Admin: lets the next `count` people in now (front of the line first). Returns their ids. */
  async admitFromQueue(count: number, now: number, envPolicy: Policy): Promise<number[]> {
    const policy = this.#policy(envPolicy);
    return this.ctx.storage.transactionSync(() => {
      const admit = this.#line(policy).slice(0, count);
      for (const person of admit) this.ctx.storage.sql.exec("UPDATE queue SET admitted_at = ?, admitted_how = 'admin' WHERE github_id = ?", now, person.githubId);
      return admit.map((person) => person.githubId);
    });
  }

  #policy(envPolicy: Policy): Policy {
    return applyOverrides(envPolicy, this.#overrides());
  }

  #personState(githubId: number, now: number, policy: Policy): PersonState {
    const sql = this.ctx.storage.sql;
    const person = sql
      .exec<{
        login: string;
        status: string;
        level: Level;
        level_reason: LevelReason | null;
        account_age_days: number | null;
        public_repos: number | null;
        followers: number | null;
        contributions: number | null;
        restricted_contributions: number | null;
        signals_at: number | null;
        batch_flag: number;
        admitted_at: number;
        email: string | null;
      }>("SELECT login, status, level, level_reason, account_age_days, public_repos, followers, contributions, restricted_contributions, signals_at, batch_flag, admitted_at, email FROM people WHERE github_id = ?", githubId)
      .toArray()[0];
    if (!person) return { email: null, queue: null, bonusTokens: 0, trialBonusTokens: 0, referral: null, blocked: false, level: "full", levelReason: null, batchFlagged: false, signals: null, outsideDl: false, admittedAt: null };
    const code = this.#ensureCode(githubId, person.login, now);
    const counting = countingPairs(sql, this.#pairs(githubId), now);
    const joined = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM referrals WHERE referrer_id = ? AND outcome = 'ok'", githubId).toArray()[0]?.n ?? 0;
    return {
      email: person.email ?? null,
      queue: this.#place(githubId, now, policy),
      bonusTokens: bonuses(counting, policy).get(githubId) ?? 0,
      trialBonusTokens: trialBonuses(sql, policy, [githubId]).get(githubId) ?? 0,
      referral: { code, joined, activeThisWeek: counting.filter((pair) => pair.referrer === githubId).length },
      blocked: person.status === "blocked",
      level: person.level ?? "full",
      levelReason: person.level_reason ?? null,
      batchFlagged: person.batch_flag === 1,
      signals:
        person.signals_at === null
          ? null
          : {
              accountAgeDays: person.account_age_days,
              publicRepos: person.public_repos,
              followers: person.followers,
              contributions: person.contributions,
              restrictedContributions: person.restricted_contributions,
              checkedAt: person.signals_at,
            },
      outsideDl: outsideDl(sql, githubId, now),
      admittedAt: person.admitted_at,
      allocator: allocatorState(sql, githubId),
      ...(internalAmong(sql, [githubId]).length > 0 ? { internal: true as const } : {}),
    };
  }

  async createInvites(input: { count: number; note: string | null; createdBy: number; now: number }): Promise<Array<{ id: number; code: string }>> {
    const out: Array<{ id: number; code: string }> = [];
    for (let index = 0; index < input.count; index++) {
      const code = newInviteCode();
      const row = this.ctx.storage.sql
        .exec<{ id: number }>(
          "INSERT INTO invites (code_hash, note, created_by, created_at) VALUES (?, ?, ?, ?) RETURNING id",
          await sha256Hex(code),
          input.note,
          input.createdBy,
          input.now,
        )
        .toArray()[0]!;
      out.push({ id: row.id, code });
    }
    return out;
  }

  /** A new event code (event-codes.ts): the code itself is returned once and only its hash kept. */
  async createEventCode(input: EventCodeInput & { createdBy: number; now: number }): Promise<{ id: number; code: string; expiresAt: number }> {
    const code = newEventCode();
    const id = insertEventCode(this.ctx.storage.sql, { ...input, codeHash: await sha256Hex(code) });
    return { id, code, expiresAt: input.now + input.days * DAY_MS };
  }

  /** The event code with this hash (of the normalized code) while it can be used, else why not. */
  async eventCodeFor(codeHash: string, now: number): Promise<ReturnType<typeof lookupEventCode>> {
    return lookupEventCode(this.ctx.storage.sql, codeHash, now);
  }

  async listEventCodes(now: number): Promise<EventCodeRow[]> {
    return listEventCodes(this.ctx.storage.sql, now);
  }

  async endEventCode(id: number, now: number): Promise<boolean> {
    return endEventCode(this.ctx.storage.sql, id, now);
  }

  /** GitHub ids that signed up with an event code (the creation-batch check leaves them out). */
  async eventCodeSignups(): Promise<Set<number>> {
    return new Set(this.ctx.storage.sql.exec<{ github_id: number }>("SELECT DISTINCT github_id FROM event_code_uses").toArray().map((row) => row.github_id));
  }

  /** Invites without their codes (only hashes are stored). */
  async listInvites(): Promise<Array<{ id: number; note: string | null; createdAt: number; usedBy: number | null; usedAt: number | null }>> {
    return this.ctx.storage.sql
      .exec<{ id: number; note: string | null; created_at: number; used_by: number | null; used_at: number | null }>("SELECT * FROM invites ORDER BY id")
      .toArray()
      .map((row) => ({ id: row.id, note: row.note, createdAt: row.created_at, usedBy: row.used_by, usedAt: row.used_at }));
  }

  /** dl sessions this week (since Monday 00:00 UTC) per person: new session ids in their events. */
  async weekSessions(now: number): Promise<Map<number, number>> {
    return new Map(
      this.ctx.storage.sql
        .exec<{ github_id: number; n: number }>("SELECT github_id, SUM(sessions) AS n FROM daily_activity WHERE day >= ? GROUP BY github_id", weekStart(now) / DAY_MS)
        .toArray()
        .map((row) => [row.github_id, row.n]),
    );
  }

  /** Requests and charged tokens from other coding agents through dl (`dl claude`) this week, per person who sent any. */
  async weekHarnessUsage(now: number): Promise<Map<number, { requests: number; tokens: number }>> {
    return new Map(
      this.ctx.storage.sql
        .exec<{ github_id: number; requests: number; tokens: number }>(
          "SELECT github_id, SUM(harness_requests) AS requests, SUM(harness_tokens) AS tokens FROM daily_activity WHERE day >= ? GROUP BY github_id HAVING SUM(harness_requests) > 0",
          weekStart(now) / DAY_MS,
        )
        .toArray()
        .map((row) => [row.github_id, { requests: row.requests, tokens: row.tokens }]),
    );
  }

  /** Everyone's level and stored signals, with status and the batch flag: the admin's below-bar re-check. */
  async recheckSignals(): Promise<RecheckRow[]> {
    return this.ctx.storage.sql
      .exec<RecheckRow>(`SELECT ${LEVEL_SIGNAL_COLUMNS.join(", ")}, status, batch_flag, signals_at FROM people ORDER BY admitted_at`)
      .toArray()
      .map((row) => ({ ...row }));
  }

  /**
   * Everyone's level and stored signals (numbers only), oldest sign-up first: the full
   * dashboard's Starter table and its creation-batch counts. Reads only DASHBOARD_COLUMNS.
   */
  async levelSignals(): Promise<LevelSignalRow[]> {
    return this.ctx.storage.sql
      .exec<LevelSignalRow>(`SELECT ${LEVEL_SIGNAL_COLUMNS.join(", ")} FROM people ORDER BY admitted_at`)
      .toArray()
      .map((row) => ({ ...row }));
  }

  async listPeople(): Promise<PersonRow[]> {
    return this.ctx.storage.sql.exec<PersonRow>("SELECT * FROM people ORDER BY admitted_at").toArray().map((row) => ({ ...row }));
  }

  /**
   * ENG-769: every email tied to a dl.new account, any status (free, paid, cancelled, blocked).
   * Plaintext stays in the DO and the admin query hashes it.
   */
  async accountEmailAddresses(): Promise<string[]> {
    const sql = this.ctx.storage.sql;
    // Separate single-table SELECTs: Durable Object SQLite has a low compound-SELECT term limit.
    const queries = [
      "SELECT email AS address FROM people WHERE email IS NOT NULL AND email <> ''",
      "SELECT email_norm AS address FROM people WHERE email_norm IS NOT NULL AND email_norm <> ''",
      "SELECT subject AS address FROM identities WHERE kind = 'email' AND subject IS NOT NULL AND subject <> ''",
      "SELECT label AS address FROM identities WHERE kind = 'email' AND label IS NOT NULL AND label <> ''",
      "SELECT label AS address FROM identities WHERE kind = 'google' AND label IS NOT NULL AND label <> ''",
      "SELECT email_norm AS address FROM free_plans WHERE email_norm IS NOT NULL AND email_norm <> ''",
      "SELECT email_norm AS address FROM trials WHERE email_norm IS NOT NULL AND email_norm <> ''",
      "SELECT email AS address FROM paid_checkouts WHERE email IS NOT NULL AND email <> ''",
    ];
    const addresses: string[] = [];
    for (const query of queries) {
      for (const row of sql.exec<{ address: string | null }>(query).toArray()) {
        if (typeof row.address === "string" && row.address.trim() !== "") addresses.push(row.address);
      }
    }
    return addresses;
  }

  /**
   * Stores the contact email from the sign-in step and the updates choice. Only for a person
   * already admitted; false when there is none. The address is trimmed and kept as given.
   */
  async setEmail(githubId: number, email: string, updates: boolean, now: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM people WHERE github_id = ?", githubId).toArray().length === 0) return false;
    sql.exec(
      "UPDATE people SET email = ?, email_norm = ?, email_updates = ?, email_at = ? WHERE github_id = ?",
      email.trim(),
      normalizeEmail(email),
      updates ? 1 : 0,
      now,
      githubId,
    );
    return true;
  }

  /**
   * ENG-697: stores how the person heard about dl once (the first answer wins, "skipped"
   * included), with its free text and when. False when there is no such account.
   */
  async setHeardFrom(account: number, heardFrom: string, heardFromText: string | null, now: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ heard_from: string | null }>("SELECT heard_from FROM people WHERE github_id = ?", account).toArray()[0];
    if (!row) return false;
    if (row.heard_from === null) sql.exec("UPDATE people SET heard_from = ?, heard_from_text = ?, heard_from_at = ? WHERE github_id = ?", heardFrom, heardFromText, now, account);
    return true;
  }

  /** Whether another account already gave this inbox (normalized) as its contact email. */
  async emailInUse(normalized: string, githubId: number): Promise<boolean> {
    this.#backfillEmailNorm();
    return this.ctx.storage.sql.exec("SELECT 1 FROM people WHERE email_norm = ? AND github_id != ? LIMIT 1", normalized, githubId).toArray().length > 0;
  }

  /** Accounts admitted since `since` whose contact email is on this domain. */
  async domainSignupsSince(domain: string, since: number): Promise<number> {
    this.#backfillEmailNorm();
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM people WHERE email_norm LIKE ? AND admitted_at >= ?", `%@${domain}`, since)
        .toArray()[0]?.n ?? 0
    );
  }

  /** Fills email_norm for people who gave an email before it existed. Cheap once done. */
  #backfillEmailNorm(): void {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<{ github_id: number; email: string }>("SELECT github_id, email FROM people WHERE email IS NOT NULL AND email_norm IS NULL").toArray();
    for (const row of rows) sql.exec("UPDATE people SET email_norm = ? WHERE github_id = ?", normalizeEmail(row.email), row.github_id);
  }

  // ─── Emails to users (user-email-send.ts) ─────────────────────────────────

  /**
   * Reserves one email to a person, or undefined when it mustn't go: no such active person, no
   * email, stop pressed, an admin (unless `includeAdmins`), this kind and period already sent or
   * being sent, a counted (non-exempt) email already sent or being sent today, or (with `retry` only) a failed attempt
   * that may be tried once more. With `noFirstRequest` (the A1 nudge and ENG-951's nudge_d1),
   * also refuses when the person has made a first request, re-read here so a request that lands
   * between the candidate query and the claim can't be nudged. With `cooldownDays` (experiment C1's
   * low-cache warning), it refuses when this kind went to the person in the last that many days.
   * Atomic, so two runs can't both claim it.
   */
  async claimUserEmail(input: { githubId: number; kind: UserEmailKind; period: string; now: number; adminIds: number[]; includeAdmins: boolean; retry?: boolean; dailyLimit?: number; budget?: EmailBudget; budgetClass?: EmailClass; noFirstRequest?: boolean; cooldownDays?: number; allowWhenCapped?: boolean }): Promise<UserEmailClaim | undefined> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    return this.ctx.storage.transactionSync((): UserEmailClaim | undefined => {
      const person = sql
        .exec<{ email: string | null; email_stop: number; status: string; admitted_via: string; first_request_at: number | null; admitted_at: number | null }>(
          "SELECT email, email_stop, status, admitted_via, first_request_at, admitted_at FROM people WHERE github_id = ?",
          input.githubId,
        )
        .toArray()[0];
      if (!person || person.status !== "active" || !person.email || person.email_stop === 1) return undefined;
      // The A1 nudge and ENG-951's nudge_d1: the account must still have no first request,
      // checked in the same transaction as the claim.
      if (input.noFirstRequest && person.first_request_at !== null) return undefined;
      if (!input.includeAdmins && (person.admitted_via === "admin" || input.adminIds.includes(input.githubId))) return undefined;
      // The free tier's lifecycle emails don't apply to accounts made on dl.new (paid sign-up);
      // the plan's own emails (welcome_paid, plan_80, plan_reset) are theirs.
      if (input.githubId >= PAID_ACCOUNT_BASE && FREE_TIER_KINDS.includes(input.kind)) return undefined;
      const existing = sql
        .exec<{ status: string; attempts: number }>("SELECT status, attempts FROM user_emails WHERE github_id = ? AND kind = ? AND period = ?", input.githubId, input.kind, input.period)
        .toArray()[0];
      if (existing && (existing.status !== "failed" || !input.retry || existing.attempts >= 2)) return undefined;
      if (!existing && input.retry) return undefined;
      // Experiment C1: at most one email of this kind per account every `cooldownDays` (4 weeks),
      // re-read here so a run that started before another run's send can't double-send.
      if (input.cooldownDays !== undefined && sql.exec("SELECT 1 FROM user_emails WHERE github_id = ? AND kind = ? AND day >= ? AND status IN ('pending', 'sent') LIMIT 1", input.githubId, input.kind, day - input.cooldownDays).toArray().length > 0) return undefined;
      // Welcome and "didn't start" wait while the person waits in the queue for free tokens.
      if ((WELCOME_KINDS.includes(input.kind) || input.kind === "didnt_start") && sql.exec("SELECT 1 FROM queue WHERE github_id = ? AND admitted_at IS NULL", input.githubId).toArray().length > 0) return undefined;
      // ENG-704: exempt kinds (answers people wait for, and the first week's welcomes/tips) count
      // for nothing, the same-day rule included. Every other kind is capped: at most one counted
      // email a UTC day, and at most one automatic capped email per rolling 7 days.
      const withinFirstWeek = person.admitted_at !== null && input.now - person.admitted_at <= 7 * DAY_MS;
      const exempt = isEmailExempt(input.kind, withinFirstWeek);
      if (!exempt && !input.allowWhenCapped) {
        if (hasCountedEmailToday(sql, input.githubId, day, withinFirstWeek)) {
          recordEmailCapSkip(sql, day, input.kind);
          return undefined;
        }
        if (emailCapFactsSql(sql, input.githubId, input.now).automaticThisWeek >= 1) {
          recordEmailCapSkip(sql, day, input.kind);
          return undefined;
        }
      }
      // `dailyLimit` (the weekly_reset run): at most this many emails to users claimed today, every kind.
      if (input.dailyLimit !== undefined && this.#userEmailsToday(day) >= input.dailyLimit) return undefined;
      // The day's email budget (email-budget.ts): bulk mail never takes the transactional reserve;
      // bulk mail through Resend (budgetClass "resend_bulk") has its own ceiling instead.
      if (input.budget && !takeEmailBudget(sql, input.budgetClass ?? classOfKind(input.kind), day, input.budget)) return undefined;
      sql.exec(
        `INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at) VALUES (?, ?, ?, 'pending', 1, ?, ?)
         ON CONFLICT (github_id, kind, period) DO UPDATE SET status = 'pending', attempts = attempts + 1, day = excluded.day, claimed_at = excluded.claimed_at`,
        input.githubId,
        input.kind,
        input.period,
        day,
        input.now,
      );
      return { githubId: input.githubId, email: person.email, kind: input.kind, period: input.period };
    });
  }

  /** ENG-704: the capped emails this person has in the current rolling windows, for tests. */
  async emailCapFacts(githubId: number, now: number): Promise<EmailCapFacts> {
    return emailCapFactsSql(this.ctx.storage.sql, githubId, now);
  }

  /** ENG-704: today's refused sends by kind, counts only. */
  async emailCapSkips(now: number): Promise<Record<string, number>> {
    const day = Math.floor(now / DAY_MS);
    const out: Record<string, number> = {};
    for (const row of this.ctx.storage.sql.exec<{ kind: string; n: number }>("SELECT kind, n FROM email_cap_skips WHERE day = ?", day).toArray()) out[row.kind] = row.n;
    return out;
  }

  /** ENG-703: unsubscribe counts and email volume since a time, counts only, never addresses. */
  async emailStats(input: { since: number; weekStart: number }): Promise<{
    unsubscribed: { allTime: number; thisWeek: number; dated: number; earliestAt: number | null };
    volume: { emailsSent: number; recipients: number; recipients5plus: number; recipients10plus: number; byGroup: Array<{ group: string; emails: number; recipients: number }> };
  }> {
    const sql = this.ctx.storage.sql;
    const unsub = sql
      .exec<{ all_time: number; this_week: number; dated: number; earliest_at: number | null }>(
        `SELECT COUNT(*) AS all_time,
                COUNT(CASE WHEN email_stop_at >= ? THEN 1 END) AS this_week,
                COUNT(email_stop_at) AS dated,
                MIN(email_stop_at) AS earliest_at
           FROM people
          WHERE email_stop = 1`,
        input.weekStart,
      )
      .toArray()[0];
    const totals = sql
      .exec<{ emails_sent: number; recipients: number }>(
        `WITH sends AS (
           SELECT COALESCE(NULLIF(p.email_norm, ''), NULLIF(p.email, ''), 'github:' || ue.github_id) AS recipient,
                  CASE WHEN ue.kind = 'broadcast' THEN 'broadcast.' || ue.period ELSE ue.kind END AS grp
             FROM user_emails ue
             LEFT JOIN people p ON p.github_id = ue.github_id
            WHERE ue.status = 'sent' AND COALESCE(ue.sent_at, ue.claimed_at) >= ?
           UNION ALL
           SELECT e.address AS recipient, e.purpose AS grp
             FROM email_log e
            WHERE e.ts >= ? AND e.source NOT IN ('broadcast', 'automated')
         )
         SELECT COUNT(*) AS emails_sent, COUNT(DISTINCT recipient) AS recipients FROM sends`,
        input.since,
        input.since,
      )
      .toArray()[0];
    let recipients5plus = 0;
    let recipients10plus = 0;
    for (const row of sql
      .exec<{ recipient: string; n: number }>(
        `WITH sends AS (
           SELECT COALESCE(NULLIF(p.email_norm, ''), NULLIF(p.email, ''), 'github:' || ue.github_id) AS recipient
             FROM user_emails ue
             LEFT JOIN people p ON p.github_id = ue.github_id
            WHERE ue.status = 'sent' AND COALESCE(ue.sent_at, ue.claimed_at) >= ?
           UNION ALL
           SELECT e.address AS recipient
             FROM email_log e
            WHERE e.ts >= ? AND e.source NOT IN ('broadcast', 'automated')
         )
         SELECT recipient, COUNT(*) AS n FROM sends GROUP BY recipient`,
        input.since,
        input.since,
      )
      .toArray()) {
      const n = Number(row.n);
      if (n >= 5) recipients5plus += 1;
      if (n >= 10) recipients10plus += 1;
    }
    const byGroup = sql
      .exec<{ grp: string; emails: number; recipients: number }>(
        `WITH sends AS (
           SELECT COALESCE(NULLIF(p.email_norm, ''), NULLIF(p.email, ''), 'github:' || ue.github_id) AS recipient,
                  CASE WHEN ue.kind = 'broadcast' THEN 'broadcast.' || ue.period ELSE ue.kind END AS grp
             FROM user_emails ue
             LEFT JOIN people p ON p.github_id = ue.github_id
            WHERE ue.status = 'sent' AND COALESCE(ue.sent_at, ue.claimed_at) >= ?
           UNION ALL
           SELECT e.address AS recipient, e.purpose AS grp
             FROM email_log e
            WHERE e.ts >= ? AND e.source NOT IN ('broadcast', 'automated')
         )
         SELECT grp AS grp, COUNT(*) AS emails, COUNT(DISTINCT recipient) AS recipients
           FROM sends
          GROUP BY grp
          ORDER BY emails DESC, grp ASC
          LIMIT 25`,
        input.since,
        input.since,
      )
      .toArray()
      .map((row) => ({ group: row.grp, emails: Number(row.emails), recipients: Number(row.recipients) }));
    return {
      unsubscribed: {
        allTime: Number(unsub?.all_time ?? 0),
        thisWeek: Number(unsub?.this_week ?? 0),
        dated: Number(unsub?.dated ?? 0),
        earliestAt: unsub?.earliest_at === null || unsub?.earliest_at === undefined ? null : Number(unsub.earliest_at),
      },
      volume: {
        emailsSent: Number(totals?.emails_sent ?? 0),
        recipients: Number(totals?.recipients ?? 0),
        recipients5plus,
        recipients10plus,
        byGroup,
      },
    };
  }

  /** ENG-704: how many of these people are already at the weekly cap (2+ capped emails in 7 days). */
  async countAtCap(githubIds: number[], now: number): Promise<number> {
    if (githubIds.length === 0) return 0;
    const row = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (
           SELECT github_id FROM user_emails
            WHERE github_id IN (SELECT value FROM json_each(?))
              AND status IN ('pending', 'sent')
              AND claimed_at > ?
              AND (kind = 'broadcast' OR kind IN (${AUTOMATIC_CAPPED_MARKS}))
            GROUP BY github_id
           HAVING COUNT(*) >= 2
         )`,
        JSON.stringify(githubIds),
        now - 7 * DAY_MS,
        ...AUTOMATIC_CAPPED_KINDS,
      )
      .toArray()[0];
    return Number(row?.n ?? 0);
  }

  /** Marks a claimed email sent, or failed (retried once by the next daily run). */
  async finishUserEmail(input: { githubId: number; kind: UserEmailKind | "broadcast"; period: string; ok: boolean; now: number }): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE user_emails SET status = ?, sent_at = ? WHERE github_id = ? AND kind = ? AND period = ? AND status = 'pending'",
      input.ok ? "sent" : "failed",
      input.ok ? input.now : null,
      input.githubId,
      input.kind,
      input.period,
    );
  }

  /**
   * What the cancellation backfill (paid-web.ts) needs to explain a skip before it asks for the
   * email: whether the account exists and whether it could receive one at all. undefined when
   * there is no such person.
   */
  async personEmailFacts(githubId: number): Promise<{ status: string; hasEmail: boolean; stopped: boolean; admittedVia: string; email: string | null } | undefined> {
    const row = this.ctx.storage.sql
      .exec<{ email: string | null; email_stop: number; status: string; admitted_via: string }>("SELECT email, email_stop, status, admitted_via FROM people WHERE github_id = ?", githubId)
      .toArray()[0];
    if (!row) return undefined;
    return { status: row.status, hasEmail: row.email !== null, stopped: row.email_stop === 1, admittedVia: row.admitted_via, email: row.email };
  }

  /** Whether this kind and period already has a claim (pending or sent): the backfill's dedupe read. */
  async userEmailClaimed(githubId: number, kind: UserEmailKind, period: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM user_emails WHERE github_id = ? AND kind = ? AND period = ? AND status IN ('pending', 'sent') LIMIT 1", githubId, kind, period).toArray().length > 0;
  }

  /**
   * ENG-676: whether a c1_low_cache email to this account is pending or was sent since `since`.
   * The Free plan's 80% notice reads it, so free_tip (the same copy) never follows the mid-week
   * warning. Keyed on the primary key's (github_id, kind) and parameterised, like the claim's own
   * cooldown read.
   */
  async lowCacheEmailSince(githubId: number, since: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM user_emails WHERE github_id = ? AND kind = 'c1_low_cache' AND status IN ('pending', 'sent') AND day >= ? LIMIT 1", githubId, Math.floor(since / DAY_MS)).toArray().length > 0;
  }

  /**
   * ENG-676: whether a free_tip email to this account is pending or was sent since `since` (the
   * week's Monday). The low-cache run reads it, so c1_low_cache never follows free_tip.
   */
  async freeTipSince(githubId: number, since: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM user_emails WHERE github_id = ? AND kind = 'free_tip' AND status IN ('pending', 'sent') AND day >= ? LIMIT 1", githubId, Math.floor(since / DAY_MS)).toArray().length > 0;
  }

  /**
   * The accounts the 10-minute tick may send tips_d0 to: dl.new accounts (account numbers from
   * PAID_ACCOUNT_BASE) made between `from` and `to` (people.admitted_at), active, with an email,
   * not stopped, not an internal service account, and with no tips_d0 row yet or one failed
   * attempt left (`retry`). claimUserEmail checks the rest (admins, one a day, the budget).
   */
  async tipsCandidates(input: { from: number; to: number; onlyActivated?: boolean }): Promise<Array<{ githubId: number; retry: boolean }>> {
    return this.ctx.storage.sql
      .exec<{ github_id: number; email_status: string | null }>(
        `SELECT p.github_id, e.status AS email_status
           FROM people p
           LEFT JOIN user_emails e ON e.github_id = p.github_id AND e.kind = 'tips_d0' AND e.period = ''
          WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
            AND p.github_id >= ?
            AND p.admitted_at > ? AND p.admitted_at <= ?
            AND (? = 0 OR p.first_request_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
            AND (e.status IS NULL OR (e.status = 'failed' AND e.attempts < 2))
          ORDER BY p.github_id`,
        PAID_ACCOUNT_BASE,
        input.from,
        input.to,
        input.onlyActivated ? 1 : 0,
      )
      .toArray()
      .map((row) => ({ githubId: row.github_id, retry: row.email_status === "failed" }));
  }

  /**
   * ENG-951: the accounts the 10-minute tick may send nudge_d1 (the activation nudge) to:
   * dl.new accounts (account numbers from PAID_ACCOUNT_BASE) made between `from` and `to`
   * (people.admitted_at), active, with an email, not stopped, not an internal service account,
   * with no first request yet, with no tips_d0 or nudge_30 row (the earlier tip already went), and
   * with no nudge_d1 row yet or one failed attempt left (`retry`). claimUserEmail re-checks
   * noFirstRequest inside the claim (admins, one a day, the cap, budget).
   */
  async d1NudgeCandidates(input: { from: number; to: number; adminIds: number[]; includeAdmins: boolean }): Promise<Array<{ githubId: number; retry: boolean }>> {
    return this.ctx.storage.sql
      .exec<{ github_id: number; email_status: string | null; admitted_via: string }>(
        `SELECT p.github_id, p.admitted_via, e.status AS email_status
           FROM people p
           LEFT JOIN user_emails e ON e.github_id = p.github_id AND e.kind = 'nudge_d1' AND e.period = ''
          WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
            AND p.github_id >= ?
            AND p.admitted_at > ? AND p.admitted_at <= ?
            AND p.first_request_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
            AND NOT EXISTS (SELECT 1 FROM user_emails t WHERE t.github_id = p.github_id AND t.kind IN ('tips_d0', 'nudge_30') AND t.status IN ('pending', 'sent'))
            AND (e.status IS NULL OR (e.status = 'failed' AND e.attempts < 2))
          ORDER BY p.github_id`,
        PAID_ACCOUNT_BASE,
        input.from,
        input.to,
      )
      .toArray()
      .filter((row) => input.includeAdmins || (row.admitted_via !== "admin" && !input.adminIds.includes(row.github_id)))
      .map((row) => ({ githubId: row.github_id, retry: row.email_status === "failed" }));
  }

  /**
   * Experiment A1's candidates: dl.new accounts (account numbers from PAID_ACCOUNT_BASE) made
   * between 30 and 40 minutes ago (people.admitted_at), active, with an email, not stopped, not an
   * admin (unless `includeAdmins`) or internal service account, admitted at or after the
   * experiment's start, with no first request yet, and with no nudge_30 row yet or one failed
   * attempt left (`retry`). Admins are left out here, not only at the claim, so they never enter
   * the experiment's denominator (a1_assigned). claimUserEmail checks the rest (the budget).
   */
  async nudgeCandidates(input: { from: number; to: number; startsAt: number; adminIds: number[]; includeAdmins: boolean }): Promise<Array<{ githubId: number; retry: boolean }>> {
    return this.ctx.storage.sql
      .exec<{ github_id: number; email_status: string | null; admitted_via: string }>(
        `SELECT p.github_id, p.admitted_via, MAX(e.status) AS email_status
           FROM people p
           LEFT JOIN user_emails e ON e.github_id = p.github_id AND e.kind = 'nudge_30' AND e.period = ''
          WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
            AND p.github_id >= ?
            AND p.admitted_at > ? AND p.admitted_at <= ?
            AND p.admitted_at >= ?
            AND p.first_request_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
            AND (e.status IS NULL OR (e.status = 'failed' AND e.attempts < 2))
          GROUP BY p.github_id
          ORDER BY p.github_id`,
        PAID_ACCOUNT_BASE,
        input.from,
        input.to,
        input.startsAt,
      )
      .toArray()
      .filter((row) => input.includeAdmins || (row.admitted_via !== "admin" && !input.adminIds.includes(row.github_id)))
      .map((row) => ({ githubId: row.github_id, retry: row.email_status === "failed" }));
  }

  /**
   * Experiment C1's candidates (`c1_low_cache`): everyone whose week to date could qualify, from
   * the request log. The eligibility rule itself (30+ requests, 2+ UTC days, 2+ UTC days left, and
   * every 10-request boundary from request 30 on whose two adjacent windows of 10 are both under
   * 80% cached) is applied once, by the caller (c1.ts lowCacheWindowsDue, app.ts
   * scheduledLowCache); this returns the week's totals (the email's {cache} and {x}), the request
   * count, the days, and every complete 10-request block of the week in order (windows; an
   * incomplete block is a zero-token placeholder so adjacency is kept).
   *
   * Active, has an email, not unsubscribed, not an admin (unless `includeAdmins`) and not an
   * internal service account. No C1 email in `cooldownDay` days or since, and never assigned
   * before (`c1_assigned`), so the 50/50 arm is drawn once. A failed attempt this week comes back
   * with `retry` so the claim can try it once more. Admins are left out here, not only at the
   * claim, so they never enter the experiment's denominator.
   */
  async lowCacheCandidates(input: { weekFrom: number; weekTo: number; cooldownDay: number; period: string; models: readonly string[]; adminIds: number[]; includeAdmins: boolean; activeSince?: number; minRequests?: number }): Promise<Array<{ githubId: number; login: string; admittedVia: string; promptTokens: number; cachedTokens: number; completionTokens: number; days: number; requests: number; windows: LowCacheWindow[]; models: LowCacheModelUsage[]; retry: boolean }>> {
    // Free has a weekly cap per model, so the per-model prompt and cached tokens come back too
    // (c1.ts lowCacheFreeDue); the totals cover Starter's one shared budget.
    const perModel = input.models
      .map((_, i) => `,\n                SUM(CASE WHEN r.model = ? THEN r.prompt_tokens ELSE 0 END) AS prompt_${i},\n                SUM(CASE WHEN r.model = ? THEN r.cached_tokens ELSE 0 END) AS cached_${i}`)
      .join("");
    const window = C1_MIN_WINDOW_REQUESTS;
    // ENG-1179: when activeSince is set (the 10-minute tick), the active accounts are found
    // first in a materialized CTE and the ranked scan is driven by them, so the window function
    // only runs over those accounts' rows instead of every request of the week for everyone.
    const activeCte = input.activeSince === undefined ? "WITH " : "WITH active AS MATERIALIZED (SELECT DISTINCT github_id FROM requests WHERE at >= ?),\n         ";
    const rankedFrom = input.activeSince === undefined
      ? "FROM requests r\n            WHERE r.at >= ? AND r.at < ?"
      : "FROM requests r\n            WHERE r.at >= ? AND r.at < ? AND EXISTS (SELECT 1 FROM active a WHERE a.github_id = r.github_id)";
    const having = input.minRequests === undefined ? "HAVING SUM(r.prompt_tokens) > 0" : "HAVING SUM(r.prompt_tokens) > 0 AND COUNT(*) >= ?";
    return this.ctx.storage.sql
      .exec<{ github_id: number; login: string; admitted_via: string; prompt_tokens: number; cached_tokens: number; completion_tokens: number; days: number; requests: number; windows_json: string; retry: number; [key: string]: number | string }>(
        `${activeCte}ranked AS (
           SELECT r.github_id, r.at, r.model, r.prompt_tokens, r.cached_tokens, r.completion_tokens,
                  row_number() OVER (PARTITION BY r.github_id ORDER BY r.at, r.id) AS rn
             ${rankedFrom}
         ),
         blocks AS (
           SELECT github_id, (rn - 1) / ${window} AS block, COUNT(*) AS cnt,
                  SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens
             FROM ranked
            GROUP BY github_id, block
         )
         SELECT p.github_id, p.login, p.admitted_via,
                SUM(r.prompt_tokens) AS prompt_tokens,
                SUM(r.cached_tokens) AS cached_tokens,
                SUM(r.completion_tokens) AS completion_tokens,
                COUNT(*) AS requests,
                COUNT(DISTINCT r.at / ${DAY_MS}) AS days,
                (SELECT json_group_array(json_object('b', b.block, 'n', b.cnt, 'p', b.prompt_tokens, 'c', b.cached_tokens))
                   FROM blocks b WHERE b.github_id = p.github_id) AS windows_json${perModel},
                EXISTS (SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'c1_low_cache' AND e.period = ? AND e.status = 'failed' AND e.attempts < 2) AS retry
           FROM people p
           JOIN ranked r ON r.github_id = p.github_id
          WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
            AND NOT EXISTS (SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'c1_low_cache' AND e.day >= ? AND e.status IN ('pending', 'sent'))
            AND NOT EXISTS (SELECT 1 FROM funnel_events f WHERE f.event = 'c1_assigned' AND f.account = p.github_id)
          GROUP BY p.github_id
         ${having}
          ORDER BY p.github_id`,
        ...(input.activeSince === undefined ? [] : [input.activeSince]),
        input.weekFrom,
        input.weekTo,
        ...input.models.flatMap((model) => [model, model]),
        input.period,
        input.cooldownDay,
        ...(input.minRequests === undefined ? [] : [input.minRequests]),
      )
      .toArray()
      .filter((row) => input.includeAdmins || (row.admitted_via !== "admin" && !input.adminIds.includes(row.github_id)))
      .map((row) => ({
        githubId: row.github_id,
        login: row.login,
        admittedVia: row.admitted_via,
        promptTokens: row.prompt_tokens,
        cachedTokens: row.cached_tokens,
        completionTokens: row.completion_tokens,
        days: row.days,
        requests: row.requests,
        windows: lowCacheWindowsOf(JSON.parse(String(row.windows_json ?? "[]")) as Array<{ b: number; n: number; p: number; c: number }>, window),
        models: input.models.map((model, i) => ({ model, promptTokens: Number(row[`prompt_${i}`]), cachedTokens: Number(row[`cached_${i}`]) })),
        retry: row.retry === 1,
      }));
  }

  /**
   * ENG-1179: whether the 10-minute tick's low-cache answer can have changed since the last tick:
   * at least one account that could become a candidate (active, has an email, not unsubscribed,
   * not internal, no c1_low_cache pending/sent in the last 4 weeks, never c1_assigned) has
   * >= 30 requests in [weekFrom, weekTo) and did NOT have >= 30 in [weekFrom, since) — i.e. it
   * crossed the 30-request threshold since the last tick. The 30-request crossing rule is judged
   * on the tick after it crosses, but the low-cache verdict also depends on cache share, which
   * keeps moving within the week: an account that passed 30 requests with a good cache share and
   * later drops in the same week is no longer re-checked by the 10-minute tick and is only caught
   * by the daily run (01:00 UTC). Up to a day late is the accepted trade (it is a nudge email, not
   * an enforcement); the point of the gate is that the Directory DO is not stalled every 10
   * minutes. Still, to be safe when a tick's run failed or the account was not active at the
   * crossing, also true when `force` is set (the caller passes it when the last tick is not from
   * this week, or the last tick run does not exist). The daily run (no activeSince) stays ungated.
   * One SQL query, no await.
   */
  lowCacheTickDueSince(input: { weekFrom: number; weekTo: number; since: number; force?: boolean }): boolean {
    if (input.force === true) return true;
    const row = this.ctx.storage.sql
      .exec<{ due: number }>(
        `WITH recent AS MATERIALIZED (SELECT DISTINCT github_id FROM requests WHERE at >= ?)
         SELECT EXISTS (
           SELECT 1
             FROM people p
             JOIN (SELECT r.github_id, COUNT(*) AS n FROM requests r WHERE r.at >= ? AND r.at < ? AND r.github_id IN (SELECT github_id FROM recent) GROUP BY r.github_id) w ON w.github_id = p.github_id
            WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
              AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
              AND NOT EXISTS (SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'c1_low_cache' AND e.day >= ? AND e.status IN ('pending', 'sent'))
              AND NOT EXISTS (SELECT 1 FROM funnel_events f WHERE f.event = 'c1_assigned' AND f.account = p.github_id)
              AND w.n >= ?
              AND (SELECT COUNT(*) FROM requests r WHERE r.github_id = p.github_id AND r.at >= ? AND r.at < ?) < ?
         ) AS due`,
        input.since,
        input.weekFrom,
        input.weekTo,
        Math.floor(input.weekTo / DAY_MS) - 28,
        C1_MIN_REQUESTS,
        input.weekFrom,
        input.since,
        C1_MIN_REQUESTS,
      )
      .toArray()[0];
    return row?.due === 1;
  }

  /** ENG-1179: the last time the 10-minute tick ran the low-cache query (ms), or null when never. */
  lowCacheTickAt(): number | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", "low_cache_tick_at")
      .toArray()[0];
    if (row === undefined) return null;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** ENG-1179: records the last time the 10-minute tick ran the low-cache query (ms). */
  setLowCacheTickAt(at: number): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", "low_cache_tick_at", String(at));
  }

  /**
   * ENG-1180: the last UTC day (ms of its 01:00 UTC run) the daily low-cache pass ran, or null when
   * never. The daily pass was moved off the 01:00 UTC cron onto the 10-minute tick after it (see
   * `lowCacheDailyDue` in app.ts) so the daily digest and the heavy candidate query never share
   * one DirectoryObject call; this marker keeps it to one pass a day.
   */
  lowCacheDailyAt(): number | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", "low_cache_daily_at")
      .toArray()[0];
    if (row === undefined) return null;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** ENG-1180: records the 01:00 UTC run the daily low-cache pass ran for. */
  setLowCacheDailyAt(at: number): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", "low_cache_daily_at", String(at));
  }

  /**
   * ENG-666: one account's cache share this week, from the request log: the prompt tokens it was
   * served and how many of those came from the cache. null when the week has no prompt tokens yet
   * (nothing to judge).
   */
  async weekCache(input: { githubId: number; from: number; to: number }): Promise<number | null> {
    const row = this.ctx.storage.sql
      .exec<{ prompt_tokens: number | null; cached_tokens: number | null }>(
        "SELECT SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens FROM requests WHERE github_id = ? AND at >= ? AND at < ?",
        input.githubId,
        input.from,
        input.to,
      )
      .toArray()[0];
    const promptTokens = row?.prompt_tokens ?? 0;
    if (promptTokens <= 0) return null;
    return Math.min(1, Math.max(0, (row?.cached_tokens ?? 0) / promptTokens));
  }

  /**
   * The c1_low_cache emails that went out for one week (user_emails, status 'sent', period the
   * week's start in ms as a string), oldest first. Read-only: the low-cache report's denominator.
   */
  async lowCacheSends(period: string, kinds: readonly string[] = ["c1_low_cache", "free_tip"]): Promise<Array<{ githubId: number; kind: string; sentAt: number }>> {
    if (kinds.length === 0) return [];
    const marks = kinds.map(() => "?").join(", ");
    return this.ctx.storage.sql
      .exec<{ github_id: number; kind: string; sent_at: number | null }>(`SELECT github_id, kind, sent_at FROM user_emails WHERE kind IN (${marks}) AND status = 'sent' AND period = ? ORDER BY sent_at, github_id`, ...kinds, period)
      .toArray()
      .map((row) => ({ githubId: row.github_id, kind: row.kind, sentAt: row.sent_at ?? 0 }));
  }

  /**
   * One account's cache share around its c1_low_cache email, from the request log: the 10 requests
   * before the send (most recent first), the first 10 and first 20 after it, and the week's totals
   * up to the send and to the week's end. Raw counts only; the caller (app.ts) makes the shares.
   */
  async lowCacheReportFor(input: { githubId: number; sentAt: number; weekStart: number; weekEnd: number }): Promise<{
    before: Array<{ promptTokens: number; cachedTokens: number }>;
    after10: Array<{ promptTokens: number; cachedTokens: number }>;
    after20: Array<{ promptTokens: number; cachedTokens: number }>;
    week: { promptTokens: number; cachedTokens: number };
    weekEnd: { promptTokens: number; cachedTokens: number };
  }> {
    const sql = this.ctx.storage.sql;
    const rows = (where: string, order: string, limit: number, ...params: number[]): Array<{ promptTokens: number; cachedTokens: number }> =>
      sql
        .exec<{ prompt_tokens: number; cached_tokens: number }>(`SELECT prompt_tokens, cached_tokens FROM requests WHERE github_id = ? AND ${where} ORDER BY at ${order}, id ${order} LIMIT ${limit}`, input.githubId, ...params)
        .toArray()
        .map((row) => ({ promptTokens: row.prompt_tokens, cachedTokens: row.cached_tokens }));
    const totals = (from: number, to: number): { promptTokens: number; cachedTokens: number } => {
      const row = sql
        .exec<{ prompt_tokens: number | null; cached_tokens: number | null }>("SELECT SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens FROM requests WHERE github_id = ? AND at >= ? AND at < ?", input.githubId, from, to)
        .toArray()[0];
      return { promptTokens: row?.prompt_tokens ?? 0, cachedTokens: row?.cached_tokens ?? 0 };
    };
    return {
      before: rows("at < ?", "DESC", 10, input.sentAt),
      after10: rows("at >= ?", "ASC", 10, input.sentAt),
      after20: rows("at >= ?", "ASC", 20, input.sentAt),
      week: totals(input.weekStart, input.sentAt),
      weekEnd: totals(input.weekStart, input.weekEnd),
    };
  }

  /** The account's first served request (people.first_request_at), or null when it hasn't made one. */
  async firstRequestAt(githubId: number): Promise<number | null> {
    return this.ctx.storage.sql.exec<{ first_request_at: number | null }>("SELECT first_request_at FROM people WHERE github_id = ?", githubId).toArray()[0]?.first_request_at ?? null;
  }

  /**
   * Who the daily run may email: failed sends to try once more (week_80 only within its week),
   * people admitted 24 to 72 hours ago with no request (not still waiting in the queue: they
   * can't use free tokens yet), and people with requests on 2 or more UTC days and none in the
   * last 7. `claimUserEmail` still checks everything else. A claim left pending for an hour
   * (the run died mid-send) counts as a failed attempt first.
   */
  async userEmailCandidates(now: number): Promise<{
    retries: Array<{ githubId: number; kind: UserEmailKind; period: string }>;
    didntStart: number[];
    goneQuiet: number[];
  }> {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE user_emails SET status = 'failed' WHERE status = 'pending' AND claimed_at < ?", now - 3_600_000);
    const week = String(weekStart(now));
    const retries = sql
      .exec<{ github_id: number; kind: UserEmailKind; period: string }>(
        // Broadcasts are retried only by the owner calling the endpoint again.
        // The weekly ones (week_80, weekly_reset) only within their own week; plan_80 and the Free
        // plan's request-time emails (free_80, free_tip, free_100) never: their numbers were that
        // request's, and a retry would repeat the subject with stale or missing values (ENG-702).
        // tips_d0 retries inside its own window in the 10-minute tick (tipsCandidates), where its plan line is rebuilt.
        // nudge_30 too: its window is the 10-minute tick (nudgeCandidates), never the daily run.
        "SELECT github_id, kind, period FROM user_emails WHERE status = 'failed' AND attempts < 2 AND kind NOT IN ('broadcast', 'plan_80', 'free_80', 'free_tip', 'free_100', 'welcome_trial_card', 'welcome_trial_nocard', 'trial_card_80', 'trial_converted', 'tips_d0', 'nudge_30', 'nudge_d1') AND (kind NOT IN ('week_80', 'weekly_reset') OR period = ?) ORDER BY claimed_at",
        week,
      )
      .toArray()
      .map((row) => ({ githubId: row.github_id, kind: row.kind, period: row.period }));
    const ids = (rows: Array<{ github_id: number }>) => rows.map((row) => row.github_id);
    const didntStart = ids(
      sql
        .exec<{ github_id: number }>(
          `SELECT p.github_id FROM people p LEFT JOIN queue q ON q.github_id = p.github_id
           WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
             AND NOT (q.github_id IS NOT NULL AND q.admitted_at IS NULL)
             AND COALESCE(q.admitted_at, p.admitted_at) > ? AND COALESCE(q.admitted_at, p.admitted_at) <= ?
             AND NOT EXISTS (SELECT 1 FROM person_totals r WHERE r.github_id = p.github_id)
             AND p.level IN ('full', 'basic') AND p.github_id < ?
           ORDER BY p.github_id`,
          now - 72 * 3_600_000,
          now - 24 * 3_600_000,
          PAID_ACCOUNT_BASE,
        )
        .toArray(),
    );
    const goneQuiet = ids(
      sql
        .exec<{ github_id: number }>(
          `SELECT p.github_id FROM people p
           JOIN person_totals t ON t.github_id = p.github_id
           JOIN (SELECT github_id, COUNT(DISTINCT day) AS days FROM person_daily GROUP BY github_id) r ON r.github_id = p.github_id
           WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0 AND r.days >= 2 AND t.last_at < ? AND p.github_id < ?
             AND NOT EXISTS (SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'gone_quiet' AND e.claimed_at > ?)
           ORDER BY p.github_id`,
          now - 7 * DAY_MS,
          PAID_ACCOUNT_BASE,
          now - 30 * DAY_MS,
        )
        .toArray(),
    );
    return { retries, didntStart, goneQuiet };
  }

  /** Emails to users claimed on UTC day `day`, every kind and outcome: what the daily limit counts. */
  #userEmailsToday(day: number): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM user_emails WHERE day = ?", day).toArray()[0]?.n ?? 0;
  }

  /** The same, for the weekly_reset run's budget (`now`'s UTC day). */
  async userEmailsClaimedToday(now: number): Promise<number> {
    return this.#userEmailsToday(Math.floor(now / DAY_MS));
  }

  /** Today's email budget (email-budget.ts): sends counted per class, and the room each has left. */
  async emailBudgetToday(now: number, budget: EmailBudget): Promise<{ counts: EmailCounts; room: Record<EmailClass, number> }> {
    const counts = emailCounts(this.ctx.storage.sql, Math.floor(now / DAY_MS));
    return { counts, room: { code: emailRoom("code", counts, budget), transactional: emailRoom("transactional", counts, budget), bulk: emailRoom("bulk", counts, budget), resend_bulk: emailRoom("resend_bulk", counts, budget) } };
  }

  /** Takes one send of a class from today's budget (codes, the claim email): false when there's no room. */
  async takeEmailBudget(input: { emailClass: EmailClass; now: number; budget: EmailBudget }): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => takeEmailBudget(this.ctx.storage.sql, input.emailClass, Math.floor(input.now / DAY_MS), input.budget));
  }

  /**
   * Who may get this week's weekly_reset (user-email-send.ts), github id above `after`, in id
   * order, at most `limit`: active (never blocked), with an email and stop not pressed, not an
   * admin (unless `includeAdmins`), not waiting in the queue, a request in the last 28 days, and
   * no weekly_reset row for this week yet (a failed one is the daily run's retry). Each comes with
   * the state their limits are worked out from, as their own requests get it; the allowance
   * itself (no tokens, the trial, Pro) is checked by the caller against their Account object.
   * `last`: the last id this page looked at (admins included), null when there were none.
   */
  async weeklyResetCandidates(input: { now: number; after: number; limit: number; policy: Policy; adminIds: number[]; includeAdmins: boolean }): Promise<{ people: Array<{ githubId: number; login: string; person: PersonState }>; last: number | null }> {
    const sql = this.ctx.storage.sql;
    const week = String(weekStart(input.now));
    const rows = sql
      .exec<{ github_id: number; login: string; admitted_via: string }>(
        `SELECT p.github_id, p.login, p.admitted_via FROM people p
         JOIN person_totals t ON t.github_id = p.github_id
         LEFT JOIN queue q ON q.github_id = p.github_id
         WHERE p.github_id > ? AND p.github_id < ? AND p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
           AND NOT (q.github_id IS NOT NULL AND q.admitted_at IS NULL)
           AND t.last_at > ?
           AND NOT EXISTS (SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'weekly_reset' AND e.period = ?)
         ORDER BY p.github_id LIMIT ?`,
        input.after,
        PAID_ACCOUNT_BASE,
        input.now - WEEKLY_RESET_ACTIVE_DAYS * DAY_MS,
        week,
        input.limit,
      )
      .toArray();
    const people = rows
      .filter((row) => input.includeAdmins || (row.admitted_via !== "admin" && !input.adminIds.includes(row.github_id)))
      .map((row) => ({ githubId: row.github_id, login: row.login, person: this.#personState(row.github_id, input.now, input.policy) }));
    return { people, last: rows.at(-1)?.github_id ?? null };
  }

  /**
   * Who may get this week's plan_reset (paying dl.new plans), id above `after`, in id order, at
   * most `limit`: a subscription active or past due, active (never blocked), with an email and
   * stop not pressed, not an admin (unless `includeAdmins`), and no plan_reset row this week. The
   * caller checks the plan itself against the Account object. `last`: the last id looked at.
   */
  async planResetCandidates(input: { now: number; after: number; limit: number; adminIds: number[]; includeAdmins: boolean }): Promise<{ people: number[]; last: number | null }> {
    const rows = this.ctx.storage.sql
      .exec<{ github_id: number; admitted_via: string }>(
        `SELECT p.github_id, p.admitted_via FROM people p JOIN subscriptions s ON s.github_id = p.github_id
         WHERE p.github_id > ? AND s.state IN ('active', 'past_due') AND p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
           AND NOT EXISTS (SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'plan_reset' AND e.period = ?)
         ORDER BY p.github_id LIMIT ?`,
        input.after,
        String(weekStart(input.now)),
        input.limit,
      )
      .toArray();
    const people = rows.filter((row) => input.includeAdmins || (row.admitted_via !== "admin" && !input.adminIds.includes(row.github_id))).map((row) => row.github_id);
    return { people, last: rows.at(-1)?.github_id ?? null };
  }

  /** Distinct sessions (any agent's session key) in one account's requests in [from, to). */
  async sessionsBetween(githubId: number, from: number, to: number): Promise<number> {
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(DISTINCT session_key) AS n FROM requests WHERE github_id = ? AND at >= ? AND at < ? AND session_key IS NOT NULL", githubId, from, to)
        .toArray()[0]?.n ?? 0
    );
  }

  /**
   * How far this week's weekly_reset run got: `day` (UTC day number) it last ran, the last github
   * id it went through that day, and whether that day's pass reached the end. Each new day starts
   * over from the first id, so people the one-a-day cap held back get theirs the next day.
   */
  async weeklyResetProgress(): Promise<{ day: number; after: number; done: boolean } | null> {
    const raw = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'weekly_reset_progress'").toArray()[0]?.value;
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { day?: unknown; after?: unknown; done?: unknown };
      return typeof parsed.day === "number" && typeof parsed.after === "number" ? { day: parsed.day, after: parsed.after, done: parsed.done === true } : null;
    } catch {
      return null;
    }
  }

  async setWeeklyResetProgress(progress: { day: number; after: number; done: boolean }): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES ('weekly_reset_progress', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      JSON.stringify({ day: progress.day, after: progress.after, done: progress.done }),
    );
  }

  /** weekly_reset per week (its Monday, Unix ms) from `from` to `to`: sent and failed, counts only. */
  async weeklyResetCounts(from: number, to: number): Promise<Array<{ week: number; sent: number; failed: number }>> {
    return this.ctx.storage.sql
      .exec<{ period: string; sent: number; failed: number }>(
        `SELECT period, SUM(status = 'sent') AS sent, SUM(status = 'failed') AS failed FROM user_emails
         WHERE kind = 'weekly_reset' AND CAST(period AS INTEGER) >= ? AND CAST(period AS INTEGER) <= ?
         GROUP BY period ORDER BY CAST(period AS INTEGER)`,
        weekStart(from),
        to,
      )
      .toArray()
      .map((row) => ({ week: Number(row.period), sent: row.sent ?? 0, failed: row.failed ?? 0 }));
  }

  /**
   * Who a broadcast (broadcast.ts) still goes to: active people (never blocked or suspended) with
   * an email who haven't pressed stop, not admins (unless `includeAdmins`), of the audience's
   * level, signed up (admitted_at) in [from, to), and without this broadcast already sent, being
   * sent, or failed 3 times. `emailedToday`: they had another email today, so the one-a-day cap
   * holds this one until tomorrow.
   */
  async broadcastAudience(input: { id: string; audience: BroadcastAudience; from: number | null; to: number | null; now: number; adminIds: number[]; includeAdmins: boolean; skipIfSent?: string | null }): Promise<Array<{ githubId: number; login: string; email: string; emailedToday: boolean }>> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    return sql
      .exec<{ github_id: number; login: string; email: string; admitted_via: string; today: number }>(
        `SELECT p.github_id, p.login, p.email, p.admitted_via,
                EXISTS (SELECT 1 FROM user_emails t WHERE t.github_id = p.github_id AND t.day = ? AND t.status IN ('pending', 'sent')) AS today
         FROM people p
         WHERE p.status = 'active' AND p.email IS NOT NULL AND p.email_stop = 0
           AND (? = 'all' OR p.level = ?)
           AND (? IS NULL OR p.admitted_at >= ?) AND (? IS NULL OR p.admitted_at < ?)
           AND NOT EXISTS (
             SELECT 1 FROM user_emails e WHERE e.github_id = p.github_id AND e.kind = 'broadcast' AND e.period = ?
               AND (e.status = 'sent' OR (e.status = 'pending' AND e.claimed_at > ?) OR e.attempts >= 3))
           AND (? IS NULL OR NOT EXISTS (
             SELECT 1 FROM user_emails s WHERE s.github_id = p.github_id AND s.kind = 'broadcast' AND s.period = ? AND s.status = 'sent'))
         ORDER BY p.github_id`,
        day,
        input.audience,
        input.audience,
        input.from,
        input.from,
        input.to,
        input.to,
        input.id,
        input.now - 3_600_000,
        input.skipIfSent ?? null,
        input.skipIfSent ?? null,
      )
      .toArray()
      .filter((row) => input.includeAdmins || (row.admitted_via !== "admin" && !input.adminIds.includes(row.github_id)))
      .map((row) => ({ githubId: row.github_id, login: row.login, email: row.email, emailedToday: row.today === 1 }));
  }

  /**
   * Reserves broadcast `id` for one person, like `claimUserEmail`: re-checks that they are
   * active, have an email, haven't pressed stop and had no counted email today, and that this broadcast
   * hasn't gone to them (a failed one may be tried again, 3 attempts in all; a claim left
   * pending for an hour counts as failed). Atomic, so two calls can't both send it. With
   * waiveCap true (admin-only one-off exception), the ENG-704 per-person cap checks (same-day,
   * weekly, paid fortnight) are skipped for this broadcast; everything else still applies.
   */
  async claimBroadcast(input: { githubId: number; id: string; now: number; adminIds: number[]; includeAdmins: boolean; skipIfSent?: string | null; budget?: EmailBudget; budgetClass?: "bulk" | "resend_bulk"; paid?: boolean; waiveCap?: boolean }): Promise<BroadcastClaim | undefined> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    return this.ctx.storage.transactionSync((): BroadcastClaim | undefined => {
      const person = sql
        .exec<{ email: string | null; email_stop: number; status: string; admitted_via: string; admitted_at: number | null }>("SELECT email, email_stop, status, admitted_via, admitted_at FROM people WHERE github_id = ?", input.githubId)
        .toArray()[0];
      if (!person || person.status !== "active" || !person.email || person.email_stop === 1) return undefined;
      if (!input.includeAdmins && (person.admitted_via === "admin" || input.adminIds.includes(input.githubId))) return undefined;
      const existing = sql
        .exec<{ status: string; attempts: number; claimed_at: number }>("SELECT status, attempts, claimed_at FROM user_emails WHERE github_id = ? AND kind = 'broadcast' AND period = ?", input.githubId, input.id)
        .toArray()[0];
      if (existing && (existing.status === "sent" || existing.attempts >= 3 || (existing.status === "pending" && existing.claimed_at > input.now - 3_600_000))) return undefined;
      if (input.skipIfSent && sql.exec("SELECT 1 FROM user_emails WHERE github_id = ? AND kind = 'broadcast' AND period = ? AND status = 'sent' LIMIT 1", input.githubId, input.skipIfSent).toArray().length > 0) return undefined;
      // ENG-704: exempt kinds count for nothing, the same-day rule included; a counted email
      // today (another broadcast or a capped automatic one) holds this one for tomorrow.
      const withinFirstWeek = person.admitted_at !== null && input.now - person.admitted_at <= 7 * DAY_MS;
      if (input.waiveCap !== true) {
        if (hasCountedEmailToday(sql, input.githubId, day, withinFirstWeek)) {
          recordEmailCapSkip(sql, day, "broadcast");
          return undefined;
        }
        // ENG-704: at most one broadcast per person per rolling 7 days, and for paid accounts at
        // most one per rolling fortnight. A retry of this same broadcast id is not blocked by its
        // own row. Caps are checked before the day's budget, so a refused send takes nothing.
        const cap = emailCapFactsSql(sql, input.githubId, input.now, input.id);
        if (cap.plannedThisWeek >= 1) {
          recordEmailCapSkip(sql, day, "broadcast");
          return undefined;
        }
        if (input.paid === true && cap.plannedThisFortnight >= 1) {
          recordEmailCapSkip(sql, day, "broadcast");
          return undefined;
        }
      }
      if (input.budget && !takeEmailBudget(sql, input.budgetClass ?? "bulk", day, input.budget)) return undefined;
      sql.exec(
        `INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at) VALUES (?, 'broadcast', ?, 'pending', 1, ?, ?)
         ON CONFLICT (github_id, kind, period) DO UPDATE SET status = 'pending', attempts = attempts + 1, day = excluded.day, claimed_at = excluded.claimed_at`,
        input.githubId,
        input.id,
        day,
        input.now,
      );
      return { githubId: input.githubId, email: person.email, kind: "broadcast", period: input.id };
    });
  }

  /** The unsubscribe link: no more emails to this person. False when there is no such person. */
  async setEmailStop(githubId: number, now: number = Date.now()): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM people WHERE github_id = ?", githubId).toArray().length === 0) return false;
    sql.exec("UPDATE people SET email_stop = 1, email_stop_at = COALESCE(email_stop_at, ?) WHERE github_id = ?", now, githubId);
    return true;
  }

  async getPerson(githubId: number): Promise<PersonRow | undefined> {
    const row = this.ctx.storage.sql.exec<PersonRow>("SELECT * FROM people WHERE github_id = ?", githubId).toArray()[0];
    return row ? { ...row } : undefined;
  }

  /**
   * ENG-607: records a sign-in's first and last touch on the account, in one transaction. Used
   * both for creation (the first write) and for later sign-ins (the last touch moves forward only).
   */
  async noteTouches(input: { account: number; firstTouch?: Touch; lastTouch?: Touch; now: number }): Promise<void> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      writeTouch(sql, input.account, input.firstTouch);
      writeTouch(sql, input.account, input.lastTouch);
    });
  }

  /**
   * Sets a person's status; false when there is no such person. With `actor`, a change is
   * logged in the config log (key `person_status:<github id>:<login>`), which the dashboard shows.
   * ENG-1291: entering or leaving `blocked` also enqueues a `block_changed` analytics event
   * (source `account`) in the same transaction; it carries `$set: {blocked}` so PostHog's person
   * property tracks the blocked flag the stats feed's not-blocked weekly actives exclude.
   */
  async setPersonStatus(githubId: number, status: PersonStatus, actor?: { githubId: number; login: string; now: number }): Promise<boolean> {
    let enqueued = false;
    const ok = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const found = sql.exec<{ login: string; status: string }>("SELECT login, status FROM people WHERE github_id = ?", githubId).toArray()[0];
      if (!found) return false;
      sql.exec("UPDATE people SET status = ? WHERE github_id = ?", status, githubId);
      let logId = 0;
      if (actor && found.status !== status) logId = this.#log(`person_status:${githubId}:${found.login}`, found.status, status, actor);
      const wasBlocked = found.status === "blocked";
      const isBlocked = status === "blocked";
      if (wasBlocked !== isBlocked) enqueued = this.#enqueueBlockChanged(sql, githubId, wasBlocked, isBlocked, actor, logId);
      return true;
    });
    if (enqueued) this.#armAnalyticsAlarm();
    return ok;
  }

  /**
   * ENG-1291: the `block_changed` analytics event (source `account`) for one person entering or
   * leaving `blocked`. uuid UUIDv5("account:<config_log id>") on the admin path (deterministic);
   * a direct flip with no actor/log row falls back to the person + state + time. Never throws:
   * analytics must not fail the status change. Returns true when a new outbox row was inserted.
   */
  #enqueueBlockChanged(sql: SqlLike, githubId: number, prevBlocked: boolean, blocked: boolean, actor: { githubId: number; login: string; now: number } | undefined, logId: number): boolean {
    try {
      const at = actor?.now ?? Date.now();
      const setBy = actor ? (actor.login === "moderation" ? "moderation" : `human:${actor.login}`) : "system";
      const result = enqueueAnalyticsOutbox(sql, {
        source: "account",
        event: "block_changed",
        distinctId: accountIdOf(githubId),
        tsMs: at,
        props: {
          blocked,
          prev_blocked: prevBlocked,
          set_by: setBy,
          account_type: this.#analyticsAccountType(githubId),
          // PostHog person property (set with $set, shared/analytics-events.md); $ keys are not in the R2 archive.
          $set: { blocked },
        },
        recordId: logId > 0 ? String(logId) : `direct:${githubId}:${blocked ? "blocked" : "active"}:${at}`,
      });
      return result.inserted;
    } catch (error) {
      console.error("block_changed outbox enqueue failed", error instanceof Error ? error.name : "error");
      return false;
    }
  }

  /** ENG-1291: account_type for an analytics event of one account, same rule as usage_day/request. */
  #analyticsAccountType(githubId: number): AccountType {
    try {
      const person = this.ctx.storage.sql
        .exec<{ login: string; internal_name: string | null }>(
          "SELECT p.login AS login, i.name AS internal_name FROM people p LEFT JOIN internal_accounts i ON i.account = p.github_id WHERE p.github_id = ?",
          githubId,
        )
        .toArray()[0];
      if (person && person.internal_name !== null) return "internal";
      if (person && person.login.startsWith("synthetic-new-user-")) return "test";
    } catch {
      // tables missing in this context: keep real.
    }
    return "real";
  }

  /**
   * ENG-1291: one-off backfill of PostHog's `blocked` person property for people blocked before
   * `block_changed` existed: one `block_changed` outbox event per person currently `blocked`
   * (uuid UUIDv5("account:backfill:<github id>"), `$set: {blocked: true}`). Idempotent (a
   * re-run inserts 0) and never changes people.status. Returns how many blocked people there
   * are and how many new outbox rows were inserted.
   */
  blockChangedBackfill(now: number): { accounts: number; enqueued: number } {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE status = 'blocked'").toArray();
    let enqueued = 0;
    for (const row of rows) {
      try {
        const result = enqueueAnalyticsOutbox(sql, {
          source: "account",
          event: "block_changed",
          distinctId: accountIdOf(row.github_id),
          tsMs: now,
          props: {
            blocked: true,
            prev_blocked: false,
            set_by: "backfill",
            account_type: this.#analyticsAccountType(row.github_id),
            $set: { blocked: true },
            backfill: true,
          },
          recordId: `backfill:${row.github_id}`,
        });
        if (result.inserted) enqueued += 1;
      } catch (error) {
        console.error("block_changed backfill enqueue failed", error instanceof Error ? error.name : "error");
      }
    }
    if (enqueued > 0) this.#armAnalyticsAlarm();
    return { accounts: rows.length, enqueued };
  }

  /**
   * Re-reads a person's signals and promotes a Starter account to basic or Full, or a basic one
   * to Full, when they now qualify (admission.ts levelChecks; `signals` carries the stored
   * additional signals). The one move down: a basic account the creation-batch check now flags
   * goes to Starter with the flag (no free tokens), as it would at sign-in. Never overrides an
   * admin's own choice of level or a redeemed invite. The creation-batch flag is stored again for
   * a Starter account. Returns the level after.
   */
  async recheckLevel(githubId: number, signals: GithubSignals, thresholds: LevelThresholds, rules: SignalThresholds, now: number, basic?: BasicRule): Promise<Level | undefined> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<{ level: Level; level_reason: string | null }>("SELECT level, level_reason FROM people WHERE github_id = ?", githubId).toArray()[0];
      if (!row) return undefined;
      sql.exec(
        "UPDATE people SET account_age_days = ?, public_repos = ?, followers = ?, contributions = ?, restricted_contributions = ?, signals_at = ? WHERE github_id = ?",
        signals.accountAgeDays,
        signals.publicRepos,
        signals.followers,
        signals.contributions,
        signals.restrictedContributions,
        now,
        githubId,
      );
      if (signals.createdDay !== undefined && signals.createdDay !== null) sql.exec("UPDATE people SET github_created_day = ? WHERE github_id = ?", signals.createdDay, githubId);
      if (row.level === "full" || row.level_reason === "admin" || row.level_reason === "invite") return row.level;
      // Someone who signed up with an event code is never in a creation batch: a class's accounts are often made the same week.
      const checks = levelChecks(signals, thresholds, rules, {
        now,
        batchPeers: signedUpWithEventCode(sql, githubId) ? 0 : this.#batchPeers(signals.createdDay, rules.batchWindowDays, githubId),
        youngAccounts: this.#youngAccounts(Math.floor(now / DAY_MS) - thresholds.minAccountAgeDays),
      });
      const next = levelFor(checks, signals, basic);
      if (row.level === "starter") sql.exec("UPDATE people SET batch_flag = ? WHERE github_id = ?", checks.creationBatch ? 1 : 0, githubId);
      if (row.level === "basic" && checks.creationBatch && !checks.full) {
        sql.exec("UPDATE people SET level = 'starter', batch_flag = 1 WHERE github_id = ?", githubId);
        return "starter";
      }
      if (next === "full" || (next === "basic" && row.level === "starter")) {
        sql.exec("UPDATE people SET level = ? WHERE github_id = ?", next, githubId);
        if (next === "full") sql.exec("UPDATE people SET level_reason = 'qualifies' WHERE github_id = ?", githubId);
        return next;
      }
      return row.level;
    });
  }

  /**
   * How many people already in the table have a GitHub account created within `windowDays` of
   * `day` (this account left out): the creation-batch count. 0 when the day is unknown.
   *
   * Blocked accounts don't count (ENG-561). A farm's accounts are counted while it signs up —
   * that is the check working — but once they are blocked they are known-bad, and keeping them
   * as peers permanently flags every real person whose GitHub account happens to share the
   * farm's creation dates, whoever signs up months later. Today 151 of the 152 accounts created
   * 1–5 Aug are blocked, and a 129-day-old account with 1 repo was refused for being in that
   * batch; no threshold changed, the blocked farm just stopped counting.
   */
  async creationBatchPeers(day: number | null | undefined, windowDays: number, githubId: number): Promise<number> {
    return this.#batchPeers(day, windowDays, githubId);
  }

  /**
   * People already signed up whose GitHub account was created on or after `sinceDay` (the young
   * accounts the creation-batch threshold scales with, admission.ts batchThreshold).
   */
  async youngAccounts(sinceDay: number): Promise<number> {
    return this.#youngAccounts(sinceDay);
  }

  #youngAccounts(sinceDay: number): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM people WHERE github_created_day >= ?", sinceDay).toArray()[0]?.n ?? 0;
  }

  #batchPeers(day: number | null | undefined, windowDays: number, githubId: number): number {
    if (day === undefined || day === null) return 0;
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM people WHERE github_created_day BETWEEN ? AND ? AND github_id != ? AND status != 'blocked'", day - windowDays, day + windowDays, githubId)
        .toArray()[0]?.n ?? 0
    );
  }

  /** The additional signals and creation day read at sign-in; a value not read keeps the one stored. */
  #storeExtraSignals(githubId: number, sig: GithubSignals): void {
    this.ctx.storage.sql.exec(
      `UPDATE people SET github_created_day = COALESCE(?, github_created_day), active_weeks = COALESCE(?, active_weeks),
         outside_contributions = COALESCE(?, outside_contributions), social = COALESCE(?, social),
         oldest_repo_at = CASE WHEN ? THEN ? ELSE oldest_repo_at END WHERE github_id = ?`,
      sig.createdDay ?? null,
      sig.activeWeeks ?? null,
      sig.outsideContributions ?? null,
      sig.social ?? null,
      // Null is a real answer for the oldest repository (none), so it's stored when the rest was read.
      sig.activeWeeks !== undefined && sig.activeWeeks !== null ? 1 : 0,
      sig.oldestRepoCreatedAt ?? null,
      githubId,
    );
  }

  /** Every person's distinct network count in one query (the admin people list), by GitHub id; people with none are absent. */
  async networkCounts(): Promise<Map<number, number>> {
    const rows = this.ctx.storage.sql.exec<{ github_id: number; n: number }>("SELECT github_id, COUNT(*) AS n FROM person_networks GROUP BY github_id").toArray();
    return new Map(rows.map((row) => [row.github_id, row.n]));
  }

  /** Everyone's one-time trial referral bonus in one query (the admin people list), by GitHub id; people with none are absent. */
  async trialBonuses(policy: Pick<Policy, "referralBonusTokens" | "referralBonusCap">): Promise<Map<number, number>> {
    return trialBonuses(this.ctx.storage.sql, policy);
  }

  /** How many distinct networks this person has signed in from (for the admin page). */
  async networkCount(githubId: number): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM person_networks WHERE github_id = ?", githubId).toArray()[0]?.n ?? 0;
  }

  /** Logs an admin's token credit (POST /admin/people/:id/credit-tokens) in the config log. False for no such person. */
  async logCredit(githubId: number, credit: Record<string, unknown>, actor: { githubId: number; login: string; now: number }): Promise<boolean> {
    const found = this.ctx.storage.sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", githubId).toArray()[0];
    if (!found) return false;
    this.#log(`credit_tokens:${githubId}:${found.login}`, null, credit, actor);
    return true;
  }

  /** Logs an admin's one-time token grant (POST /admin/people/:id/grant {id, realTokens, days}) in the config log. False for no such person. */
  async logTokenGrant(githubId: number, grant: Record<string, unknown>, actor: { githubId: number; login: string; now: number }): Promise<boolean> {
    const found = this.ctx.storage.sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", githubId).toArray()[0];
    if (!found) return false;
    this.#log(`token_grant:${githubId}:${found.login}`, null, grant, actor);
    return true;
  }

  /** Logs an admin's revocation of one token grant (DELETE /admin/people/:id/grants/:grantId) in the config log. False for no such person. */
  async logGrantRevoked(githubId: number, grant: Record<string, unknown>, actor: { githubId: number; login: string; now: number }): Promise<boolean> {
    const found = this.ctx.storage.sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", githubId).toArray()[0];
    if (!found) return false;
    this.#log(`token_grant_revoke:${githubId}:${found.login}`, null, grant, actor);
    return true;
  }

  /** An admin sets a person's level; it stands until they change it again. False for no such person. */
  /**
   * Logs an admin's complimentary plan change for one person (ENG-26). The billing side is applied
   * by the caller; this only records who did it and what changed, in the same config log as levels.
   */
  async logComplimentaryPlan(githubId: number, login: string, actor: { githubId: number; login: string; now: number }, from: string | null, to: string | null, until: number | null): Promise<void> {
    this.#log(`person_plan:${githubId}:${login}`, { plan: from }, { plan: to, until }, actor);
  }

  /**
   * Who `POST /admin/people/:githubId/delete` would delete: the GitHub id's own people row and the
   * account its GitHub identity points at (a dl.new account number, or the GitHub id itself), the
   * logins the admin may confirm with (the people row's, and the GitHub login on the identity),
   * and the Stripe subscription states mirrored here. Undefined when there is neither.
   */
  async personToDelete(githubId: number): Promise<{ accounts: number[]; logins: string[]; subscriptions: string[]; internal: number[] } | undefined> {
    const sql = this.ctx.storage.sql;
    const accounts = new Set<number>();
    const logins: string[] = [];
    const own = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", githubId).toArray()[0];
    if (own) {
      accounts.add(githubId);
      logins.push(own.login);
    }
    const identity = sql.exec<{ account: number; label: string | null }>("SELECT account, label FROM identities WHERE kind = 'github' AND subject = ?", String(githubId)).toArray()[0];
    if (identity) {
      accounts.add(identity.account);
      if (identity.label) logins.push(identity.label);
    }
    if (accounts.size === 0) return undefined;
    const ids = [...accounts];
    const subscriptions = sql
      .exec<{ state: string }>(`SELECT state FROM subscriptions WHERE github_id IN (${ids.map(() => "?").join(", ")})`, ...ids)
      .toArray()
      .map((row) => row.state);
    // Internal service accounts (internal-accounts.ts) among them: the caller refuses those.
    return { accounts: ids, logins, subscriptions, internal: internalAmong(sql, [...new Set([githubId, ...ids])]) };
  }

  /**
   * ENG-1115: the synthetic new-user monitor's accounts old enough to clean (see syntheticAccounts).
   */
  async syntheticAccountsToClean(input: { now: number; keepEmails?: string[]; limit?: number }): Promise<SyntheticAccountRow[]> {
    return syntheticAccounts(this.ctx.storage.sql, input);
  }

  /**
   * ENG-1115: which of `accounts` are flagged internal synthetic monitor accounts old enough to
   * clean (only flagged ones; an unflagged person is not an internal account).
   */
  async syntheticInternalAmong(accounts: readonly number[], now: number, keepEmails: readonly string[] = []): Promise<number[]> {
    return syntheticAccounts(this.ctx.storage.sql, { now, accounts, keepEmails })
      .filter((row) => row.name !== null)
      .map((row) => row.account);
  }

  /**
   * Deletes one person from the Directory (`POST /admin/people/:githubId/delete`), so the GitHub
   * account signs up again as someone new: every row of every table with a `github_id` column for
   * the GitHub id or its accounts (people, devices, queue, referral code, event code uses, user
   * emails, agent picks and agent usage, agent requests they sent signed in, usage rollups, trust,
   * moderation, ...), except the money records in
   * PERSON_DELETE_KEEPS; their identities, Free plan and trial records; the referral they signed
   * up with (a referral they gave stays, without them as referrer) and their per-person alert
   * marks. Invites they used stay used. One config log line records who deleted whom; `audit`
   * (what the account and auth objects removed) goes in it. Returns rows removed per table.
   * An internal service account is refused (InternalAccountError) unless `synthetic` is true and
   * it is one of the synthetic new-user monitor's own accounts old enough to clean, honoring
   * `keepEmails` (ENG-1115).
   */
  async deletePerson(input: {
    githubId: number;
    accounts: number[];
    login: string;
    audit: Record<string, number>;
    actor: { githubId: number; login: string; now: number };
    /**
     * `POST /admin/people/:githubId/reset` (after its Stripe wipe): the money records go too, so
     * nothing is left: PERSON_DELETE_KEEPS, their paid Checkouts and refund requests, and the
     * rows of these Stripe customers and subscriptions (personStripeRefs). Logged as person_reset.
     */
    money?: { customers: string[]; subscriptions: string[]; stripe: Record<string, number> };
    /** ENG-1115: allow deleting the synthetic new-user monitor's own old internal accounts. */
    synthetic?: boolean;
    /** ENG-1115: addresses the synthetic cleanup must keep (the monitor's existing-account email). */
    keepEmails?: string[];
  }): Promise<Record<string, number>> {
    const sql = this.ctx.storage.sql;
    const ids = [...new Set([input.githubId, ...input.accounts])];
    const marks = ids.map(() => "?").join(", ");
    // app.ts refuses an internal service account first; this is the last line, should a caller not.
    const internal = internalAmong(sql, ids);
    if (internal.length > 0) {
      const allowed = input.synthetic === true
        ? syntheticAccounts(sql, { now: input.actor.now, accounts: internal, keepEmails: input.keepEmails }).filter((row) => row.name !== null).map((row) => row.account)
        : [];
      const refused = internal.find((id) => !allowed.includes(id));
      if (refused !== undefined) throw new InternalAccountError(refused);
    }
    return this.ctx.storage.transactionSync(() => {
      const removed: Record<string, number> = {};
      const count = (table: string, n: number) => {
        if (n > 0) removed[table] = (removed[table] ?? 0) + n;
      };
      const remove = (table: string, where: string, ...bindings: unknown[]) => count(table, sql.exec(`DELETE FROM "${table}" WHERE ${where} RETURNING 1`, ...bindings).toArray().length);
      for (const table of personTables(sql)) {
        if (input.money || !PERSON_DELETE_KEEPS.has(table)) remove(table, `github_id IN (${marks})`, ...ids);
      }
      if (input.money) {
        const { customers, subscriptions } = input.money;
        const list = (values: string[]) => (values.length > 0 ? values.map(() => "?").join(", ") : "NULL");
        remove("customers", `customer_id IN (${list(customers)})`, ...customers);
        remove("paid_checkouts", `claimed_by IN (${marks}) OR customer_id IN (${list(customers)}) OR subscription_id IN (${list(subscriptions)})`, ...ids, ...customers, ...subscriptions);
        remove("refund_requests", `account IN (${marks})`, ...ids);
        remove("trials", `id IN (${list(subscriptions)})`, ...subscriptions);
      }
      remove("identities", `account IN (${marks}) OR (kind = 'github' AND subject = ?)`, ...ids, String(input.githubId));
      // The funnel's rows are keyed on the account number, not github_id, so personTables doesn't find them.
      remove("funnel_events", `account IN (${marks})`, ...ids);
      remove("free_plans", `account IN (${marks})`, ...ids);
      remove("trials", `account IN (${marks})`, ...ids);
      // internal_accounts is keyed by account, not github_id, so personTables doesn't find it.
      remove("internal_accounts", `account IN (${marks})`, ...ids);
      remove("referrals", `referred_id IN (${marks})`, ...ids);
      count("referrals_unlinked", sql.exec(`UPDATE referrals SET referrer_id = NULL WHERE referrer_id IN (${marks}) RETURNING 1`, ...ids).toArray().length);
      for (const id of ids) remove("alerts_sent", "key LIKE ?", `use-high:${id}:%`);
      const all = { ...input.audit, ...prefixed("directory", removed) };
      if (input.money) this.#log(`person_reset:${input.githubId}:${input.login}`, { accounts: input.accounts }, { reset: true, stripe: input.money.stripe, removed: all }, input.actor);
      else this.#log(`person_delete:${input.githubId}:${input.login}`, { accounts: input.accounts }, { deleted: true, removed: all }, input.actor);
      return removed;
    });
  }

  /**
   * The Stripe objects a person's accounts are known by here, for the reset's Stripe wipe: the
   * customers mapped to them and on their claimed Checkouts, those Checkouts' subscriptions, and
   * their payment ids (invoices, Checkout Sessions). The account objects' billing adds its own.
   */
  async personStripeRefs(accounts: number[]): Promise<{ customers: string[]; subscriptions: string[]; payments: string[] }> {
    const sql = this.ctx.storage.sql;
    if (accounts.length === 0) return { customers: [], subscriptions: [], payments: [] };
    const marks = accounts.map(() => "?").join(", ");
    const values = (query: string) => [...new Set(sql.exec<{ v: string | null }>(query, ...accounts).toArray().flatMap((row) => (row.v ? [row.v] : [])))];
    return {
      customers: [...new Set([...values(`SELECT customer_id AS v FROM customers WHERE github_id IN (${marks})`), ...values(`SELECT customer_id AS v FROM paid_checkouts WHERE claimed_by IN (${marks})`)])],
      subscriptions: values(`SELECT subscription_id AS v FROM paid_checkouts WHERE claimed_by IN (${marks})`),
      payments: values(`SELECT id AS v FROM payments WHERE github_id IN (${marks})`),
    };
  }

  /**
   * An internal service account (internal-accounts.ts, `POST /admin/internal-accounts`), by name:
   * the one with that name, or a new one: a free dl.new account number (accounts.ts), its people
   * row (active, admitted by an admin, Full, no email, no identity) and its `internal_accounts`
   * row, logged in the config log (name and number only). `created`: made by this call.
   */
  async ensureInternalAccount(input: { name: string; actor: { githubId: number; login: string; now: number } }): Promise<{ account: number; login: string; name: string; createdAt: number; created: boolean }> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const found = internalByName(sql, input.name);
      if (found) {
        const login = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", found.account).toArray()[0]?.login ?? paidLogin(found.account);
        return { ...found, login, created: false };
      }
      let account = randomAccountNumber();
      const taken = (n: number) =>
        sql.exec("SELECT 1 FROM people WHERE github_id = ? UNION ALL SELECT 1 FROM identities WHERE account = ? UNION ALL SELECT 1 FROM internal_accounts WHERE account = ?", n, n, n).toArray().length > 0;
      for (let attempt = 0; taken(account); attempt++) {
        if (attempt > 10) throw new Error("Couldn't find a free account number.");
        account = randomAccountNumber();
      }
      const login = paidLogin(account);
      const now = input.actor.now;
      sql.exec("INSERT INTO people (github_id, login, status, admitted_at, admitted_via, level, level_reason) VALUES (?, ?, 'active', ?, 'admin', 'full', 'admin')", account, login, now);
      sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", account, input.name, now, input.actor.githubId);
      this.#log(`internal_account:${account}:${login}`, null, { name: input.name }, input.actor);
      return { account, login, name: input.name, createdAt: now, created: true };
    });
  }

  /**
   * Flags an account that already exists as an internal service account
   * (`POST /admin/people/:githubId/internal`): the `internal_accounts` row and the config log
   * line, never a new account. An internal account is unmetered and excluded from the stats
   * (funnel-events.ts), so this is only for our own test accounts and never for a real user.
   * Never renames: a name that belongs to another account, or a different name for an account
   * already flagged, is `name_taken`. `created`: the row was made by this call.
   */
  async flagInternalAccount(input: { githubId: number; name: string; actor: { githubId: number; login: string; now: number } }): Promise<
    | { flagged: true; account: number; login: string; name: string; createdAt: number; created: boolean }
    | { flagged: false; code: "unknown_account" | "name_taken" }
  > {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const person = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", input.githubId).toArray()[0];
      if (!person) return { flagged: false as const, code: "unknown_account" as const };
      const existing = sql.exec<{ name: string; created_at: number }>("SELECT name, created_at FROM internal_accounts WHERE account = ?", input.githubId).toArray()[0];
      if (existing) {
        if (existing.name !== input.name) return { flagged: false as const, code: "name_taken" as const };
        return { flagged: true as const, account: input.githubId, login: person.login, name: existing.name, createdAt: existing.created_at, created: false };
      }
      if (internalByName(sql, input.name)) return { flagged: false as const, code: "name_taken" as const };
      const now = input.actor.now;
      sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", input.githubId, input.name, now, input.actor.githubId);
      this.#log(`internal_account:${input.githubId}:${person.login}`, null, { name: input.name, flagged: true }, input.actor);
      return { flagged: true as const, account: input.githubId, login: person.login, name: input.name, createdAt: now, created: true };
    });
  }

  async setLevel(githubId: number, level: Level, actor: { githubId: number; login: string; now: number }): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const found = sql.exec<{ login: string; level: Level }>("SELECT login, level FROM people WHERE github_id = ?", githubId).toArray()[0];
      if (!found) return false;
      sql.exec("UPDATE people SET level = ?, level_reason = 'admin' WHERE github_id = ?", level, githubId);
      if (found.level !== level) this.#log(`person_level:${githubId}:${found.login}`, found.level, level, actor);
      return true;
    });
  }

  /**
   * Gives one GitHub id free tokens (grant.ts), atomically: an existing person is set to Full with
   * reason "admin" (logged like setLevel; a waiting place in the queue is let in), a blocked one is
   * left alone, and an id with no account gets a pre-grant used at its first sign-up.
   */
  async grantFull(githubId: number, login: string, actor: { githubId: number; login: string; now: number }, usdPerWeek?: number): Promise<"granted" | "already_full" | "pregranted" | "blocked"> {
    return this.ctx.storage.transactionSync(() => this.#grantFullSync(githubId, login, actor, usdPerWeek));
  }

  /**
   * `usdPerWeek` (more than 0) is kept on a pre-grant as the personal weekly dollar cap for the
   * first sign-in; a second pre-grant never lowers it. Signed-up people get theirs from the
   * caller (AccountObject.raiseUsdCap).
   */
  #grantFullSync(githubId: number, login: string, actor: { githubId: number; login: string; now: number }, usdPerWeek?: number): "granted" | "already_full" | "pregranted" | "blocked" {
    {
      const sql = this.ctx.storage.sql;
      const found = sql.exec<{ login: string; status: string; level: Level; level_reason: string | null }>("SELECT login, status, level, level_reason FROM people WHERE github_id = ?", githubId).toArray()[0];
      if (!found) {
        const usd = usdPerWeek !== undefined && usdPerWeek > 0 ? usdPerWeek : null;
        sql.exec(
          `INSERT INTO pregrants (github_id, login, created_at, created_by, used_at, weekly_usd) VALUES (?, ?, ?, ?, NULL, ?)
           ON CONFLICT (github_id) DO UPDATE SET login = excluded.login,
             weekly_usd = CASE WHEN pregrants.weekly_usd IS NULL THEN excluded.weekly_usd WHEN excluded.weekly_usd IS NULL THEN pregrants.weekly_usd ELSE MAX(pregrants.weekly_usd, excluded.weekly_usd) END`,
          githubId,
          login,
          actor.now,
          actor.githubId,
          usd,
        );
        this.#log(`pregrant:${githubId}:${login}`, null, "full", actor);
        return "pregranted";
      }
      if (found.status === "blocked") return "blocked";
      sql.exec("UPDATE queue SET admitted_at = ? WHERE github_id = ? AND admitted_at IS NULL", actor.now, githubId);
      // Already Full keeps Full, but as the admin's choice, so a later sign-in can't lower it.
      if (found.level === "full") {
        if (found.level_reason !== "admin") sql.exec("UPDATE people SET level_reason = 'admin' WHERE github_id = ?", githubId);
        return "already_full";
      }
      sql.exec("UPDATE people SET level = 'full', level_reason = 'admin' WHERE github_id = ?", githubId);
      this.#log(`person_level:${githubId}:${found.login}`, found.level, "full", actor);
      return "granted";
    }
  }

  /**
   * The admin's "re-check below-bar accounts": raises these GitHub ids (chosen by the caller from
   * stored signals) to basic, each only while it is still an active Starter account whose level
   * an invite didn't set (nor an admin, unless `includeAdminStarters`), and stores the creation-batch flag of every id in
   * `flags`. Never lowers anyone, never touches blocked accounts. Logged like setLevel.
   */
  async raiseToBasic(input: { raise: number[]; flags: Array<{ githubId: number; flagged: boolean }>; actor: { githubId: number; login: string; now: number }; includeAdminStarters?: boolean }): Promise<{ raised: number }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      for (const flag of input.flags) {
        sql.exec("UPDATE people SET batch_flag = ? WHERE github_id = ? AND level = 'starter' AND status = 'active'", flag.flagged ? 1 : 0, flag.githubId);
      }
      let raised = 0;
      for (const githubId of input.raise) {
        const found = sql
          .exec<{ login: string; level: Level; level_reason: string | null; status: string }>("SELECT login, level, level_reason, status FROM people WHERE github_id = ?", githubId)
          .toArray()[0];
        if (!found || found.status !== "active" || found.level !== "starter" || found.level_reason === "invite") continue;
        if (found.level_reason === "admin" && !input.includeAdminStarters) continue;
        // An admin-set Starter raised here goes back to the automatic rules (no sticky reason).
        if (found.level_reason === "admin") sql.exec("UPDATE people SET level = 'basic', level_reason = NULL, batch_flag = 0 WHERE github_id = ?", githubId);
        else sql.exec("UPDATE people SET level = 'basic', batch_flag = 0 WHERE github_id = ?", githubId);
        this.#log(`person_level:${githubId}:${found.login}`, "starter", "basic", input.actor);
        raised++;
      }
      return { raised };
    });
  }

  // ─── Access requests (/request in dl) ─────────────────────────────────────

  /** The person's newest request, for GET /v1/access-request. */
  async accessRequestStatus(githubId: number): Promise<{ status: "pending" | "granted" | "declined"; at: number } | undefined> {
    const row = this.ctx.storage.sql
      .exec<{ status: "pending" | "granted" | "declined"; at: number; decided_at: number | null }>(
        "SELECT status, at, decided_at FROM access_requests WHERE github_id = ? ORDER BY id DESC LIMIT 1",
        githubId,
      )
      .toArray()[0];
    return row ? { status: row.status, at: row.decided_at ?? row.at } : undefined;
  }

  /**
   * Stores a new request, atomically: refused while one is pending, and past `perDay` requests
   * in the last 24 hours. `pendingCount` is what the owner's alert says.
   */
  /** `todayCount`: access requests from everyone this UTC day, this one included (for the owner's daily email limit). */
  async submitAccessRequest(input: { githubId: number; login: string; building: string; link: string | null; now: number; perDay: number }): Promise<{ ok: true; pendingCount: number; todayCount: number } | { ok: false; reason: "already_pending" | "rate_limited"; retryAfterSeconds?: number }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (sql.exec("SELECT 1 FROM access_requests WHERE github_id = ? AND status = 'pending'", input.githubId).toArray().length > 0) return { ok: false, reason: "already_pending" };
      const recent = sql.exec<{ at: number }>("SELECT at FROM access_requests WHERE github_id = ? AND at > ? ORDER BY at", input.githubId, input.now - DAY_MS).toArray();
      if (recent.length >= input.perDay) {
        const retryAfterSeconds = Math.max(1, Math.ceil((recent[0]!.at + DAY_MS - input.now) / 1000));
        return { ok: false, reason: "rate_limited", retryAfterSeconds };
      }
      sql.exec("INSERT INTO access_requests (github_id, login, at, building, link, status) VALUES (?, ?, ?, ?, ?, 'pending')", input.githubId, input.login, input.now, input.building, input.link);
      const pendingCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM access_requests WHERE status = 'pending'").toArray()[0]?.n ?? 0;
      const dayStart = Math.floor(input.now / DAY_MS) * DAY_MS;
      const todayCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM access_requests WHERE at >= ?", dayStart).toArray()[0]?.n ?? 0;
      return { ok: true, pendingCount, todayCount };
    });
  }

  /**
   * Pending requests, newest first, with what the admin page shows next to each: the current
   * level, the stored account age and contributions, and dl sessions this week (UTC, Monday on).
   */
  async pendingAccessRequests(now: number): Promise<PendingAccessRequest[]> {
    return this.ctx.storage.sql
      .exec<{
        id: number;
        github_id: number;
        login: string;
        at: number;
        building: string;
        link: string | null;
        level: Level | null;
        account_age_days: number | null;
        contributions: number | null;
        sessions: number | null;
        personal_usd: number | null;
      }>(
        `SELECT r.id, r.github_id, COALESCE(p.login, r.login) AS login, r.at, r.building, r.link, p.level, p.account_age_days, p.contributions,
                (SELECT SUM(d.sessions) FROM daily_activity d WHERE d.github_id = r.github_id AND d.day >= ?) AS sessions,
                COALESCE(g.weekly_usd, (SELECT pg.weekly_usd FROM pregrants pg WHERE pg.github_id = r.github_id AND pg.used_at IS NULL)) AS personal_usd
         FROM access_requests r LEFT JOIN people p ON p.github_id = r.github_id LEFT JOIN grants g ON g.github_id = r.github_id
         WHERE r.status = 'pending' ORDER BY r.at DESC, r.id DESC LIMIT 200`,
        weekStart(now) / DAY_MS,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        githubId: row.github_id,
        login: row.login,
        at: row.at,
        building: row.building,
        link: row.link,
        level: row.level,
        accountAgeDays: row.account_age_days,
        contributions: row.contributions,
        sessionsThisWeek: row.sessions ?? 0,
        personalUsdPerWeek: row.personal_usd,
      }));
  }

  /** Every admin-set personal weekly cap (the grants table), by GitHub id. */
  async personalCaps(): Promise<Map<number, { tokensPerWeek: number | null; usdPerWeek: number | null }>> {
    const rows = this.ctx.storage.sql.exec<{ github_id: number; weekly_tokens: number | null; weekly_usd: number | null }>("SELECT github_id, weekly_tokens, weekly_usd FROM grants").toArray();
    return new Map(rows.map((row) => [row.github_id, { tokensPerWeek: row.weekly_tokens, usdPerWeek: row.weekly_usd }]));
  }

  /**
   * An admin's answer to a pending request. Grant sets Full with reason "admin", the same way
   * as the Tools tab's grant (a blocked account is left alone and the request stays pending).
   * Undefined for no such pending request.
   */
  async decideAccessRequest(input: { id: number; decision: "grant" | "decline"; note: string | null; actor: { githubId: number; login: string; now: number }; usdPerWeek?: number }): Promise<
    { githubId: number; login: string; status: "granted" | "declined"; outcome?: "granted" | "already_full" | "pregranted" } | { githubId: number; login: string; status: "blocked" } | undefined
  > {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<{ github_id: number; login: string }>("SELECT github_id, login FROM access_requests WHERE id = ? AND status = 'pending'", input.id).toArray()[0];
      if (!row) return undefined;
      let outcome: "granted" | "already_full" | "pregranted" | undefined;
      if (input.decision === "grant") {
        const granted = this.#grantFullSync(row.github_id, row.login, input.actor, input.usdPerWeek);
        if (granted === "blocked") return { githubId: row.github_id, login: row.login, status: "blocked" as const };
        outcome = granted;
      }
      const status = input.decision === "grant" ? ("granted" as const) : ("declined" as const);
      sql.exec("UPDATE access_requests SET status = ?, decided_at = ?, decided_by = ?, note = ? WHERE id = ?", status, input.actor.now, input.actor.githubId, input.note, input.id);
      this.#log(`access_request:${row.github_id}:${row.login}`, "pending", status, input.actor);
      return { githubId: row.github_id, login: row.login, status, ...(outcome ? { outcome } : {}) };
    });
  }

  /** A chat request was refused below the bar today (the sign-up funnel). Ids and days only. */
  async recordRefusal(githubId: number, now: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO refused_days (github_id, day) VALUES (?, ?)", githubId, Math.floor(now / DAY_MS));
  }

  /** The personal weekly dollar cap an unused pre-grant carries, or null for none. */
  async pregrantUsd(githubId: number): Promise<number | null> {
    return this.ctx.storage.sql.exec<{ weekly_usd: number | null }>("SELECT weekly_usd FROM pregrants WHERE github_id = ? AND used_at IS NULL", githubId).toArray()[0]?.weekly_usd ?? null;
  }

  /** Whether this GitHub id has an unused pre-grant: sign-in then skips the Starter step. */
  async hasPregrant(githubId: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM pregrants WHERE github_id = ? AND used_at IS NULL", githubId).toArray().length > 0;
  }

  /**
   * The broadcast cohort picker: per UTC sign-up day, newest first, how many people a broadcast
   * can reach (active, with an email, not stopped, not admins), Full and Starter. Days with
   * nobody reachable are left out. Counts only.
   */
  async broadcastCohorts(input: { days: number; adminIds: number[]; includeAdmins: boolean }): Promise<Array<{ day: number; full: number; basic: number; starter: number }>> {
    return this.ctx.storage.sql
      .exec<{ day: number; full: number; basic: number; starter: number }>(
        `SELECT (admitted_at / ${DAY_MS}) * ${DAY_MS} AS day, SUM(level = 'full') AS full, SUM(level = 'basic') AS basic, SUM(level = 'starter') AS starter
         FROM people
         WHERE status = 'active' AND email IS NOT NULL AND email_stop = 0
           AND (? = 1 OR (admitted_via != 'admin' AND github_id NOT IN (SELECT value FROM json_each(?))))
         GROUP BY day ORDER BY day DESC LIMIT ?`,
        input.includeAdmins ? 1 : 0,
        JSON.stringify(input.adminIds),
        input.days,
      )
      .toArray()
      .map((row) => ({ day: row.day, full: row.full, basic: row.basic, starter: row.starter }));
  }

  /** The health CSVs' numbers (see health-data.ts). Admins are left out. */
  async health(input: { now: number; adminIds: number[]; days: HealthWindow }): Promise<HealthData> {
    return healthData(this.ctx.storage.sql, input);
  }

  // ─── Kill switch, runtime settings and spend ─────────────────────────────

  /** Sets the admin kill switch; true when it changed. */
  async setPaused(paused: boolean, actor?: { githubId: number; login: string; now: number }): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const before = this.#paused();
      this.ctx.storage.sql.exec("INSERT INTO settings (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", paused ? "1" : "0");
      if (actor && before !== paused) this.#log("paused", before, paused, actor);
      // ENG-1180: a config write drops the memoised overrides at the next gate() (bumps the generation).
      this.#overridesWritten();
      return before !== paused;
    });
  }

  /** The admin overrides of runtime settings (see runtime-config.ts). */
  async overrides(): Promise<Overrides> {
    return this.#overrides();
  }

  /**
   * Applies validated changes to the overrides atomically and logs each one that changed
   * something. Returns the overrides after the change.
   */
  async updateOverrides(changes: SettingChange[], actor: { githubId: number; login: string; now: number }): Promise<Overrides> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const change of changes) {
        const before = this.#overrides()[change.key];
        if (change.value === undefined) {
          if (before === undefined) continue;
          sql.exec("DELETE FROM settings WHERE key = ?", `override:${change.key}`);
        } else {
          if (JSON.stringify(before) === JSON.stringify(change.value)) continue;
          sql.exec(
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            `override:${change.key}`,
            JSON.stringify(change.value),
          );
        }
        this.#log(change.key, before, change.value, actor);
      }
    });
    // ENG-1180: the next gate() reads the overrides again (never the memo from before this write).
    this.#overridesWritten();
    return this.#overrides();
  }

  /**
   * Logs an admin's void of a window of status history (POST /admin/status/void) in the config log:
   * the window, why, and what it deleted. Never a dry run (nothing changed).
   */
  async logStatusVoid(entry: { from: number; to: number; reason: string; result: { minutes: number; hours: number; days: number } }, actor: { githubId: number; login: string; now: number }): Promise<void> {
    this.#log("status_void", undefined, entry, actor);
  }

  /** The most recent changes to runtime settings and the kill switch, newest first. */
  async configLog(limit = 50): Promise<ConfigChange[]> {
    type Row = { id: number; key: string; old_value: string | null; new_value: string | null; changed_by: number; changed_by_login: string; changed_at: number };
    return this.ctx.storage.sql
      .exec<Row>("SELECT * FROM config_log ORDER BY id DESC LIMIT ?", limit)
      .toArray()
      .map((row) => ({
        id: row.id,
        key: row.key,
        oldValue: row.old_value === null ? "(env)" : (JSON.parse(row.old_value) as unknown),
        newValue: row.new_value === null ? "(env)" : (JSON.parse(row.new_value) as unknown),
        changedBy: row.changed_by,
        changedByLogin: row.changed_by_login,
        changedAt: new Date(row.changed_at).toISOString(),
      }));
  }

  /**
   * What a request checks before forwarding: the admin kill switch, the overrides and non-admin
   * spend. With the env settings (`envPolicy`), Monday's queue admission runs first if it hasn't
   * this week; with `githubId` too, the caller's queue place, referral numbers and bonus.
   */
  /**
   * The GPT-6 launch bonus for one paying account (gpt6-bonus.ts): kept when held, granted when
   * one more holder fits the projection under the remaining OpenAI credit, else not.
   */
  async gpt6BonusGrant(githubId: number, projection: Omit<BonusProjectionInput, "holders">): Promise<{ granted: boolean; holders: number; fullyClaimed: boolean }> {
    return this.ctx.storage.transactionSync(() => grantBonus(this.ctx.storage.sql, githubId, projection));
  }

  // ─── Free trials (trials.ts) ───────────────────────────────────────────────

  /** Both trial budgets now: spent, projected, and whether a new trial still fits. */
  async trialBudgets(config: TrialSettingsConfig & { cachedTokenWeight: number }, now: number): Promise<{ card: TrialBudgetView; noCard: TrialBudgetView }> {
    const sql = this.ctx.storage.sql;
    return { card: trialBudgetStatus(sql, "card", config, now), noCard: trialBudgetStatus(sql, "nocard", config, now) };
  }

  /** A card trial Stripe started, once per subscription (the account once it's claimed). */
  async recordCardTrial(input: { subscriptionId: string; plan: string; limit: number; startedAt: number; endsAt: number | null; account?: number }): Promise<void> {
    recordCardTrial(this.ctx.storage.sql, input);
  }

  /** Whether the account had a card trial on another subscription before (one card trial per account). */
  async hadOtherCardTrial(account: number, subscriptionId: string): Promise<boolean> {
    return hadOtherCardTrial(this.ctx.storage.sql, account, subscriptionId);
  }

  /**
   * A no-card trial for a new GitHub sign-in: the account is made and the trial taken in one
   * transaction, only if the GitHub id and the verified email never had one and the budget has
   * room. An identity that has an account already gets `existing` (no trial).
   */
  async startNoCardTrial(input: { githubId: number; login: string; email: string; emailNorm: string; githubVerifiedEmail?: string | undefined; config: TrialSettingsConfig & { cachedTokenWeight: number }; visitorId?: string; now: number }): Promise<{ ok: true; account: number; limit: number } | { ok: false; reason: NoCardRefusal } | { ok: false; reason: "existing"; account: number }> {
    const sql = this.ctx.storage.sql;
    const visitorId = cleanVisitorId(input.visitorId) ?? null;
    return this.ctx.storage.transactionSync(() => {
      const existing = resolveIdentity(sql, "github", String(input.githubId), input.now);
      if (existing !== undefined) {
        return { ok: false as const, reason: "existing" as const, account: existing };
      }
      const taken = takeNoCardTrial(sql, { githubId: input.githubId, emailNorm: input.emailNorm, config: input.config, now: input.now });
      if (!taken.ok) return taken;
      const account = createPaidAccount(sql, { kind: "github", subject: String(input.githubId), label: input.login, email: input.email, now: input.now, login: paidLogin, admittedVia: "web" });
      if (input.githubVerifiedEmail) noteGithubVerifiedEmail(sql, { account, email: input.githubVerifiedEmail, now: input.now });
      insertNoCardTrial(sql, { account, githubId: input.githubId, emailNorm: input.emailNorm, limit: taken.limit, now: input.now });
      if (visitorId !== null) sql.exec("UPDATE people SET visitor_id = COALESCE(visitor_id, ?) WHERE github_id = ?", visitorId, account);
      recordFunnelEvent(sql, { id: `acct:${account}`, at: input.now, event: "account_created", account, ...(visitorId !== null ? { visitor: visitorId } : {}), props: { via: "trial" } });
      return { ok: true as const, account, limit: taken.limit };
    });
  }

  /**
   * Makes a Free plan account (free-plan.ts) for a GitHub sign-in with none, in one step with its
   * record; the existing account when the identity already has one (a race).
   */
  async startFreePlan(input: { githubId: number; login: string; email: string; emailNorm: string; githubVerifiedEmail?: string | undefined; signupCampaign?: Campaign; signupSource?: string; signals?: GithubSignals; touch?: Touch; visitorId?: string; now: number }): Promise<{ account: number; created: boolean }> {
    const sql = this.ctx.storage.sql;
    const visitorId = cleanVisitorId(input.visitorId) ?? null;
    const result = this.ctx.storage.transactionSync(() => {
      const existing = resolveIdentity(sql, "github", String(input.githubId), input.now);
      if (existing !== undefined) {
        return { account: existing, created: false };
      }
      const account = createPaidAccount(sql, { kind: "github", subject: String(input.githubId), label: input.login, email: input.email, now: input.now, login: paidLogin, admittedVia: "web" });
      if (input.githubVerifiedEmail) noteGithubVerifiedEmail(sql, { account, email: input.githubVerifiedEmail, now: input.now });
      if (input.signals) {
        sql.exec(
          "UPDATE people SET account_age_days = ?, public_repos = ?, followers = ?, contributions = ?, restricted_contributions = ?, signals_at = ? WHERE github_id = ?",
          input.signals.accountAgeDays,
          input.signals.publicRepos,
          input.signals.followers,
          input.signals.contributions,
          input.signals.restrictedContributions,
          input.now,
          account,
        );
        this.#storeExtraSignals(account, input.signals);
      }
      // ENG-172: every account gets its invite code at creation, so /invite has a link before /v1/me.
      this.#ensureCode(account, input.login, input.now);
      insertFreePlan(sql, { account, githubId: input.githubId, emailNorm: input.emailNorm, now: input.now });
      // ENG-607: the sign-in's touch, alongside the flat columns below.
      writeTouch(sql, account, input.touch);
      // ENG-477: where the sign-up came from, kept once like the device path does: the link's
      // first-touch tags when it had them, else the page's first-touch source ("direct", or a
      // referring host).
      const signupSource = input.signupCampaign?.source ?? input.signupSource;
      if (signupSource) {
        sql.exec(
          "UPDATE people SET signup_source = ?, signup_campaign = ? WHERE github_id = ? AND signup_source IS NULL",
          signupSource,
          input.signupCampaign?.campaign ?? null,
          account,
        );
      }
      if (visitorId !== null) sql.exec("UPDATE people SET visitor_id = COALESCE(visitor_id, ?) WHERE github_id = ?", visitorId, account);
      recordFunnelEvent(sql, { id: `acct:${account}`, at: input.now, event: "account_created", account, ...(visitorId !== null ? { visitor: visitorId } : {}), props: { via: "free_plan" } });
      return { account, created: true };
    });
    // ENG-1231: mirror the sign-up row to PostHog (and $identify the visitor) after the transaction commits.
    if (result.created) this._forwardFunnel(`acct:${result.account}`);
    return result;
  }

  /**
   * Makes a Free plan account (free-plan.ts) for an allowlisted pilot sign-in of any identity
   * kind, in one step with its record; the existing account when the identity already has one.
   */
  async startPilotPlan(input: { kind: IdentityKind; subject: string; label: string | null; email: string; githubVerifiedEmail?: string | undefined; touch?: Touch; visitorId?: string; now: number }): Promise<{ account: number; created: boolean }> {
    const sql = this.ctx.storage.sql;
    const visitorId = cleanVisitorId(input.visitorId) ?? null;
    return this.ctx.storage.transactionSync(() => {
      const existing = resolveIdentity(sql, input.kind, input.subject, input.now);
      if (existing !== undefined) {
        return { account: existing, created: false };
      }
      const account = createPaidAccount(sql, { kind: input.kind, subject: input.subject, label: input.label, email: input.email, login: paidLogin, now: input.now, admittedVia: "web" });
      if (input.kind === "github" && input.githubVerifiedEmail) noteGithubVerifiedEmail(sql, { account, email: input.githubVerifiedEmail, now: input.now });
      // ENG-172: every account gets its invite code at creation, so /invite has a link before /v1/me.
      this.#ensureCode(account, input.kind === "github" ? (input.label ?? input.email) : `dl-${account.toString(36)}`, input.now);
      insertFreePlan(sql, { account, githubId: account, emailNorm: normalizeEmail(input.email), now: input.now });
      // ENG-607: the sign-in's touch, on the new account.
      writeTouch(sql, account, input.touch);
      if (visitorId !== null) sql.exec("UPDATE people SET visitor_id = COALESCE(visitor_id, ?) WHERE github_id = ?", visitorId, account);
      recordFunnelEvent(sql, { id: `acct:${account}`, at: input.now, event: "account_created", account, ...(visitorId !== null ? { visitor: visitorId } : {}), props: { via: "pilot" } });
      return { account, created: true };
    });
  }

  /** This week's Free plan totals (the global cap's spend) and how many Free accounts there are. */
  async freePlanWeek(now: number): Promise<{ usd: number; counted: number; requests: number; accounts: number }> {
    return freePlanWeek(this.ctx.storage.sql, now);
  }

  /**
   * ENG-1148: the Free pool's spend per UTC day (free_plan_spend_daily): the last `days` days up
   * to and including `now`'s UTC day, oldest first. Days before the table existed have no rows.
   */
  async freePlanDaily(now: number, days: number): Promise<FreePlanDailySpend[]> {
    const today = Math.floor(now / DAY_MS);
    return freePlanDailySpend(this.ctx.storage.sql, today - Math.max(1, days) + 1, today + 1);
  }

  /**
   * ENG-1148: the Free pool's spend per UTC day in the half-open day range [fromDay, untilDay)
   * (whole UTC days, as Math.floor(at / DAY_MS)), oldest first; GET /v1/admin/metrics uses it
   * so the series lines up with the requested `from`..`to`.
   */
  async freePlanDailyRange(fromDay: number, untilDay: number): Promise<FreePlanDailySpend[]> {
    return freePlanDailySpend(this.ctx.storage.sql, fromDay, untilDay);
  }

  /**
   * ENG-980: the Free plan's global weekly pool as GET /admin/spend shows it: this week's
   * free_plan_spend, the effective cap (`freePlanWeeklyUsdCap`, runtime overrides applied), and
   * the projected fill time at the last 24 hours' burn rate. Read-only.
   */
  async freePlanPool(now: number, envPolicy: Policy): Promise<FreePlanPool> {
    const policy = this.#policy(envPolicy);
    const week = freePlanWeek(this.ctx.storage.sql, now);
    return freePlanPoolView({
      now,
      weekStart: weekStart(now),
      resetsAt: weekEnd(now),
      usd: week.usd,
      capUsd: policy.freePlanWeeklyUsdCap ?? 0,
      enabled: policy.freePlan === "on",
      counted: week.counted,
      requests: week.requests,
      burn24hUsd: freePlanBurn24h(this.ctx.storage.sql, now),
    });
  }

  /** Ends a trial in the Directory's record (the budgets stop projecting it). */
  async endTrial(input: { account?: number; subscriptionId?: string; kind: TrialKind; reason: TrialEndReason; at: number }): Promise<void> {
    endTrialRow(this.ctx.storage.sql, input);
  }

  /** GET /admin/trials: both budgets and the latest trials. */
  async trialsAdmin(config: TrialSettingsConfig & { cachedTokenWeight: number }, now: number) {
    return trialsAdminView(this.ctx.storage.sql, config, now);
  }

  /** Whether this account holds the bonus, how many do, and whether a new subscriber would still get it. */
  async gpt6BonusStatus(githubId: number | undefined, projection: Omit<BonusProjectionInput, "holders">): Promise<{ granted: boolean; holders: number; fullyClaimed: boolean }> {
    const sql = this.ctx.storage.sql;
    const holders = bonusHolders(sql);
    const granted = githubId !== undefined && sql.exec("SELECT 1 FROM gpt6_bonus_grants WHERE github_id = ?", githubId).toArray().length > 0;
    return { granted, holders, fullyClaimed: !canGrantOneMore({ ...projection, holders }) };
  }

  /** True the first time this key is claimed (the status probe's alarm is sent at most once a day). */
  async claimProbeAlarm(key: string): Promise<boolean> {
    if (typeof key !== "string" || key === "" || key.length > 80) return false;
    const row = this.ctx.storage.sql.exec("INSERT INTO internal_claims (key, at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING RETURNING key", `probe-alarm:${key}`, Date.now()).toArray();
    return row.length > 0;
  }

  /** ENG-1180: true while `entry` is at most GATE_MEMO_TTL_MS old; a clock that went backwards never hits. */
  #gateMemoFresh(entry: { at: number } | undefined, now: number): entry is { at: number } {
    return entry !== undefined && now >= entry.at && now - entry.at < GATE_MEMO_TTL_MS;
  }

  /** ENG-1180: true when the memoised overrides are from the current overrides generation and fresh. */
  #gateMemoOverridesFresh(entry: { gen: number; at: number } | undefined, now: number): entry is { gen: number; at: number } {
    return entry !== undefined && entry.gen === this.#overridesGen && this.#gateMemoFresh(entry, now);
  }

  /**
   * ENG-1180: an overrides write happened (updateOverrides, setPaused, applyAutoPause, the
   * model-id override migration). Bumps the generation so the next gate() re-reads the
   * overrides at once, the same moment the write lands. Spend and recentlyOk are not touched:
   * they rely on the 2 s TTL (Ash review, 30 Dec).
   */
  #overridesWritten(): void {
    this.#overridesGen++;
  }

  /**
   * ENG-1180: per-minute memo tally for the canary logs: one line per minute one gate ran in.
   * A gate() call counts as a hit when all four sub-results (overrides, spend, providerSpend,
   * recentlyOk) came from the memo, else a miss. Never logs per request.
   */
  #noteGateMemo(now: number, hit: boolean): void {
    try {
      const minute = Math.floor(now / 60_000);
      if (this.#gateMemoMinute === undefined) {
        this.#gateMemoMinute = minute;
      } else if (minute !== this.#gateMemoMinute) {
        this.#flushGateMemoLog(this.#gateMemoMinute);
        this.#gateMemoMinute = minute;
        this.#gateMemoHits = 0;
        this.#gateMemoMisses = 0;
      }
      if (hit) this.#gateMemoHits++;
      else this.#gateMemoMisses++;
    } catch {
      // Tallying must never break a gate call.
    }
  }

  #flushGateMemoLog(minute: number): void {
    const hits = this.#gateMemoHits;
    const misses = this.#gateMemoMisses;
    if (hits + misses === 0) return;
    const stamp = new Date(minute * 60_000).toISOString().slice(0, 16) + "Z";
    console.log(`gate memo ${stamp} calls=${hits + misses} hits=${hits} misses=${misses}`);
  }

  #memoOf(): GateMemo {
    let memo = gateMemos.get(this);
    if (memo === undefined) {
      memo = {};
      gateMemos.set(this, memo);
    }
    return memo;
  }

  async gate(now: number, envPolicy?: Policy, githubId?: number): Promise<Gate> {
    this.#retryModelIdMigration();
    let hit = true;
    let overrides: Overrides;
    const memo = gateMemos.get(this);
    if (this.#gateMemoOverridesFresh(memo?.overrides, now)) overrides = memo.overrides.value;
    else {
      hit = false;
      overrides = this.#overrides();
      this.#memoOf().overrides = { gen: this.#overridesGen, at: now, value: overrides };
    }
    const policy = envPolicy ? applyOverrides(envPolicy, overrides) : undefined;
    if (policy) this.#runWeeklyQueue(now, policy);
    let spend: SpendSummary;
    if (this.#gateMemoFresh(memo?.spend, now)) spend = memo.spend.value;
    else {
      hit = false;
      spend = this.#spendSync(now);
      this.#memoOf().spend = { at: now, value: spend };
    }
    let providerSpendView: ProviderSpend;
    if (this.#gateMemoFresh(memo?.providerSpend, now)) providerSpendView = memo.providerSpend.value;
    else {
      hit = false;
      providerSpendView = { ...providerSpend(this.ctx.storage.sql, now, spend), modelWeekUsd: modelWeekSpend(this.ctx.storage.sql, now) };
      this.#memoOf().providerSpend = { at: now, value: providerSpendView };
    }
    // ENG-781: off by default; on, the active first-choice evaluation runs at most every
    // PERFORMANCE_EVAL_INTERVAL_MS and the measures are read at most once a minute.
    const performance = policy?.performanceRouting === true ? this.#performanceRouting(now, policy, providerSpendView) : undefined;
    // ENG-904: off by default; on, each tier's speed state is evaluated at most every
    // tierEvaluationIntervalMs and the recent measures are read at most once a minute.
    const tiered = policy?.tieredSpeedRouting === true ? this.#tieredSpeedRouting(now, policy, providerSpendView) : undefined;
    // ENG-815: adaptive selector shadow; write-only, never feeds routing.
    if (policy?.adaptiveSelectorShadow === true) {
      try {
        this.#selectorShadow(now, policy, providerSpendView);
      } catch (error) {
        console.error("selector shadow: evaluation failed", error instanceof Error ? error.name : "error");
      }
    }
    let recentlyOk: { recentlyOk?: Array<{ upstream: string; model: string }> };
    if (this.#gateMemoFresh(memo?.recentlyOk, now)) recentlyOk = memo.recentlyOk.value;
    else {
      hit = false;
      recentlyOk = this.#recentlyOk(now);
      this.#memoOf().recentlyOk = { at: now, value: recentlyOk };
    }
    this.#noteGateMemo(now, hit);
    return {
      paused: this.#paused(),
      weekUsd: spend.capWeekUsd,
      totalUsd: spend.capTotalUsd,
      creditUsedUsd: spend.creditUsedUsd,
      weekCreditUsd: spend.freeCreditWeekUsd,
      openaiCreditUsedUsd: spend.openaiCreditUsedUsd,
      openaiWeekCreditUsd: spend.openaiFreeCreditWeekUsd,
      waiting: this.#waitingCount(),
      overrides,
      ...(policy && githubId !== undefined ? { person: this.#personState(githubId, now, policy) } : {}),
      providerSpend: providerSpendView,
      ...(githubId !== undefined ? { personProviderWeekUsd: personProviderWeek(this.ctx.storage.sql, githubId, now) } : {}),
      ...cooledDownProviders(this.ctx.storage.sql, now),
      ...recentlyOk,
      ...(performance ? { performance } : {}),
      ...(tiered ? { tiered } : {}),
    };
  }

  /**
   * ENG-815 cache-aware routing: the provider a conversation (opaque account + model +
   * prompt-prefix hash) last succeeded on, or undefined for a new conversation.
   */
  async conversationProvider(key: string): Promise<{ provider: string; tier: string; cacheShare?: number } | undefined> {
    if (typeof key !== "string" || key.length === 0 || key.length > 128) return undefined;
    const row = this.ctx.storage.sql.exec<{ provider: string; tier: string; cacheShare: number | null }>("SELECT provider, tier, cache_share AS cacheShare FROM conversation_provider WHERE conversation_key = ?", key).toArray()[0];
    return row ? { provider: row.provider, tier: row.tier, ...(typeof row.cacheShare === "number" ? { cacheShare: row.cacheShare } : {}) } : undefined;
  }

  /**
   * ENG-815 cache-aware routing: record the provider that served a conversation. A new
   * conversation takes the serving provider only on a normal serve (`allowMove` true), never on
   * a failover or cooldown substitution (so the next request routes to the tier first choice
   * again); the same provider keeps the row fresh; a different provider replaces it only when
   * `allowMove` is true (an error or below-floor move), never on a failover (so the next request
   * returns home). Each move is logged with its reason.
   */
  #recordConversationServe(conv: ConversationServe, at: number): void {
    const sql = this.ctx.storage.sql;
    const previous = sql.exec<{ provider: string }>("SELECT provider FROM conversation_provider WHERE conversation_key = ?", conv.key).toArray()[0];
    if (!previous) {
      // ENG-965: a new conversation served by a failover or cooldown substitution has no home
      // yet; do not pin the substitute, so the next request routes to the tier first choice.
      if (!conv.allowMove) return;
      sql.exec(
        `INSERT INTO conversation_provider (conversation_key, model, tier, provider, cache_share, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (conversation_key) DO UPDATE SET model = excluded.model, tier = excluded.tier, provider = excluded.provider, cache_share = excluded.cache_share, updated_at = excluded.updated_at`,
        conv.key,
        conv.model,
        conv.tier,
        conv.provider,
        conv.cacheShare ?? null,
        at,
      );
      return;
    }
    if (previous.provider === conv.provider) {
      sql.exec("UPDATE conversation_provider SET model = ?, tier = ?, cache_share = COALESCE(?, cache_share), updated_at = ? WHERE conversation_key = ?", conv.model, conv.tier, conv.cacheShare ?? null, at, conv.key);
      return;
    }
    if (!conv.allowMove) {
      // A cooldown substitution served the backup for this request only and home stays (a plain
      // failover is deliberately not logged). Log the cooldown event, once per request, so admin
      // can split why a request left home from real home moves.
      if (conv.reason === "cooldown") {
        sql.exec(
          `INSERT INTO conversation_switches (at, model, tier, from_provider, to_provider, reason)
           SELECT ?, ?, ?, ?, ?, 'cooldown'
           WHERE NOT EXISTS (SELECT 1 FROM conversation_switches WHERE at = ? AND tier = ? AND from_provider = ? AND to_provider = ? AND reason = 'cooldown')`,
          at,
          conv.model,
          conv.tier,
          previous.provider,
          conv.provider,
          at,
          conv.tier,
          previous.provider,
          conv.provider,
        );
      }
      return;
    }
    sql.exec("UPDATE conversation_provider SET model = ?, tier = ?, provider = ?, cache_share = COALESCE(?, cache_share), updated_at = ? WHERE conversation_key = ?", conv.model, conv.tier, conv.provider, conv.cacheShare ?? null, at, conv.key);
    sql.exec(
      "INSERT INTO conversation_switches (at, model, tier, from_provider, to_provider, reason) VALUES (?, ?, ?, ?, ?, ?)",
      at,
      conv.model,
      conv.tier,
      previous.provider,
      conv.provider,
      conv.reason,
    );
  }

  /** ENG-781: the 24h measures (provider-store.ts modelMeasures), cached in memory for a minute. */
  #performanceMeasures(now: number): Map<string, ModelMeasure> {
    const cached = this.#performanceMeasuresCache;
    if (cached && now - cached.at < PERFORMANCE_MEASURE_TTL_MS && now >= cached.at) return cached.measures;
    const measures = modelMeasures(this.ctx.storage.sql, now);
    this.#performanceMeasuresCache = { at: now, measures };
    return measures;
  }

  #performanceRows(): Array<{ model: string; active: string | null; pending: string | null; streak: number; evaluated_at: number }> {
    return this.ctx.storage.sql
      .exec<{ model: string; active: string | null; pending: string | null; streak: number; evaluated_at: number }>("SELECT model, active, pending, streak, evaluated_at FROM performance_routing")
      .toArray();
  }

  /**
   * ENG-781: the active first choice for each model with first-choice upstreams (hysteresis held
   * in `performance_routing`), evaluated at most every PERFORMANCE_EVAL_INTERVAL_MS, and the
   * current measures for every model. Called only while `performanceRouting` is on.
   */
  #performanceRouting(now: number, policy: Policy, spend: ProviderSpend): PerformanceRoutingView {
    const measures = this.#performanceMeasures(now);
    const rows = new Map(this.#performanceRows().map((row) => [row.model, row]));
    const config = policy as unknown as ProviderConfig;
    const active: Partial<Record<string, string>> = {};
    for (const model of FREE_MODELS) {
      if (!model.firstChoice || model.firstChoice.length === 0 || model.ultraFastOnly === true) continue;
      let row = rows.get(model.id);
      if (!row || now - row.evaluated_at >= PERFORMANCE_EVAL_INTERVAL_MS || now < row.evaluated_at) {
        const candidates = performanceCandidates(model, measures, (provider) => performanceUsable(config, model, provider, spend));
        const next = evaluatePerformanceRouting(candidates, { active: row?.active ?? undefined, pending: row?.pending ?? undefined, streak: row?.streak ?? 0 });
        this.ctx.storage.sql.exec(
          `INSERT INTO performance_routing (model, active, pending, streak, evaluated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (model) DO UPDATE SET active = excluded.active, pending = excluded.pending, streak = excluded.streak, evaluated_at = excluded.evaluated_at`,
          model.id,
          next.active ?? null,
          next.pending ?? null,
          next.streak,
          now,
        );
        row = { model: model.id, active: next.active ?? null, pending: next.pending ?? null, streak: next.streak, evaluated_at: now };
      }
      if (row.active) active[model.id] = row.active;
    }
    return { measures: Object.fromEntries(measures), active };
  }

  /** ENG-781: the admin view of performance routing (#providersAdmin), computed on demand. */
  #performanceAdmin(now: number, policy: Policy): PerformanceRoutingAdmin {
    const measures = this.#performanceMeasures(now);
    const spend: ProviderSpend = { ...providerSpend(this.ctx.storage.sql, now, this.#spendSync(now)), modelWeekUsd: modelWeekSpend(this.ctx.storage.sql, now) };
    const config = policy as unknown as ProviderConfig;
    const rows = new Map(this.#performanceRows().map((row) => [row.model, row]));
    const models: PerformanceRoutingAdmin["models"] = [];
    for (const model of FREE_MODELS) {
      if (!model.firstChoice || model.firstChoice.length === 0 || model.ultraFastOnly === true) continue;
      const row = rows.get(model.id);
      const entries: Array<{ provider: ProviderId; order: number }> = (model.firstChoice ?? [])
        .map((upstream, order) => ({ provider: upstream.provider, order }))
        .filter((entry): entry is { provider: ProviderId; order: number } => isProviderId(entry.provider));
      // ENG-785: the model's own provider (Luminal for Standard DeepSeek) is a 1214 provider too.
      if (!isRegistryProvider(model.provider) && isProviderId(model.provider) && providerSpec(model.provider).allowlistedOnly !== true) {
        entries.push({ provider: model.provider, order: (model.firstChoice ?? []).length });
      }
      const upstreams: PerformanceRoutingAdmin["models"][number]["upstreams"] = entries.map(({ provider, order }) => {
        const measure = performanceMeasure(measures, measureKey(model.id, provider, model.provider));
        return {
          provider: provider as string,
          order,
          usable: performanceUsable(config, model, provider, spend),
          tokensPerSecond: measure?.tokensPerSecond ?? null,
          ttftMs: measure?.ttftMs ?? null,
          successRate24h: measure?.successRate24h ?? null,
          sampleCount: measure?.sampleCount ?? null,
          source: measure?.source ?? null,
          measuredAt: measure?.measuredAt != null ? new Date(measure.measuredAt).toISOString() : null,
          speedScore: measure ? speedScore(measure) : null,
          eligible: performanceEligible(measure),
        };
      });
      const measured = upstreams
        .filter((upstream) => upstream.eligible)
        .map((upstream) => ({ provider: upstream.provider, order: upstream.order, measure: performanceMeasure(measures, measureKey(model.id, upstream.provider, model.provider))! }))
        .sort(comparePerformance)
        .map((upstream) => upstream.provider);
      const unmeasured = upstreams
        .filter((upstream) => !upstream.eligible)
        .sort((a, b) => a.order - b.order)
        .map((upstream) => upstream.provider);
      models.push({
        id: model.id,
        name: model.name,
        active: row?.active ?? null,
        pending: row?.pending ?? null,
        streak: row?.streak ?? 0,
        evaluatedAt: row && row.evaluated_at > 0 ? new Date(row.evaluated_at).toISOString() : null,
        order: [...measured, ...unmeasured],
        upstreams,
      });
    }
    return {
      enabled: policy.performanceRouting === true,
      rules: {
        evaluationIntervalMs: PERFORMANCE_EVAL_INTERVAL_MS,
        switchSpeedMargin: PERFORMANCE_SWITCH_SPEED_MARGIN,
        switchEvaluations: PERFORMANCE_SWITCH_EVALS,
        minTrafficRequests: TRAFFIC_MIN_REQUESTS,
        minProbes: PERFORMANCE_MIN_PROBES,
      },
      models,
    };
  }

  /** ENG-904: the recent speed measures (provider-store.ts recentMeasures), cached in memory for a minute per window. */
  #recentMeasures(now: number, windowMs: number): Map<string, SpeedMeasure> {
    const cached = this.#recentMeasuresCache;
    if (cached && cached.windowMs === windowMs && now - cached.at < PERFORMANCE_MEASURE_TTL_MS && now >= cached.at) return cached.measures;
    const measures = recentMeasures(this.ctx.storage.sql, now, windowMs);
    this.#recentMeasuresCache = { at: now, windowMs, measures };
    return measures;
  }

  #tierStateRows(): Array<{ model: string; tier: string; provider: string; below: number; streak: number; tokens_per_second: number | null; source: string | null; samples: number | null; measured_at: number | null; evaluated_at: number }> {
    return this.ctx.storage.sql
      .exec<{ model: string; tier: string; provider: string; below: number; streak: number; tokens_per_second: number | null; source: string | null; samples: number | null; measured_at: number | null; evaluated_at: number }>(
        "SELECT model, tier, provider, below, streak, tokens_per_second, source, samples, measured_at, evaluated_at FROM tier_speed_routing",
      )
      .toArray();
  }

  #tierOrderRows(): Array<{ model: string; tier: string; first_choice: string | null; backups: string; evaluated_at: number }> {
    return this.ctx.storage.sql
      .exec<{ model: string; tier: string; first_choice: string | null; backups: string; evaluated_at: number }>(
        "SELECT model, tier, first_choice, backups, evaluated_at FROM tier_speed_order",
      )
      .toArray();
  }

  /**
   * ENG-904: evaluate the per-(model, tier, provider) speed states and the ranked shadow order at
   * most every `tierEvaluationIntervalMs`, and return the recent measures and states for the
   * request path. Called only while `tieredSpeedRouting` is on.
   */
  #tieredSpeedRouting(now: number, policy: Policy, spend: ProviderSpend): TieredRoutingView {
    const rules = tieredSpeedRules(policy as Partial<RegistrySettingsConfig>);
    const config = policy as unknown as ProviderConfig;
    const measures = this.#recentMeasures(now, rules.measureWindowMs);
    const measuresRecord = Object.fromEntries(measures);
    const stateRows = new Map(this.#tierStateRows().map((row) => [tierStateKey(row.model, row.tier as SpeedTier, row.provider), row]));
    const orderRows = new Map(this.#tierOrderRows().map((row) => [`${row.model}|${row.tier}`, row]));
    const states: Record<string, TieredProviderState> = {};
    let pruned = false;
    for (const model of FREE_MODELS) {
      if (!model.firstChoice || model.firstChoice.length === 0 || model.ultraFastOnly === true) continue;
      const providers = tierFirstChoiceProviders(model);
      if (providers.length === 0) continue;
      for (const tier of SPEED_TIERS) {
        const orderKey = `${model.id}|${tier}`;
        const existingOrder = orderRows.get(orderKey);
        const due = !existingOrder || now - existingOrder.evaluated_at >= rules.evaluationIntervalMs || now < existingOrder.evaluated_at;
        if (due) {
          if (!pruned) {
            // ENG-815: prune old conversation affinity rows and switch log entries once per evaluation.
            this.ctx.storage.sql.exec("DELETE FROM conversation_provider WHERE updated_at < ?", now - CONVERSATION_KEEP_MS);
            this.ctx.storage.sql.exec("DELETE FROM conversation_switches WHERE at < ?", now - CONVERSATION_KEEP_MS);
            pruned = true;
          }
          for (const { provider } of providers) {
            const key = tierStateKey(model.id, tier, provider);
            const previousRow = stateRows.get(key);
            const previous = previousRow ? { below: previousRow.below === 1, streak: previousRow.streak } : undefined;
            const measure = measures.get(measureKey(model.id, provider, model.provider));
            const tps = measure ? measure.tokensPerSecond : null;
            const above = tierMeasureAboveFloor(tier, rules, measure);
            const next = nextTierProviderState(previous, above, rules.switchEvaluations);
            this.ctx.storage.sql.exec(
              `INSERT INTO tier_speed_routing (model, tier, provider, below, streak, tokens_per_second, source, samples, measured_at, evaluated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (model, tier, provider) DO UPDATE SET below = excluded.below, streak = excluded.streak,
                 tokens_per_second = excluded.tokens_per_second, source = excluded.source, samples = excluded.samples,
                 measured_at = excluded.measured_at, evaluated_at = excluded.evaluated_at`,
              model.id,
              tier,
              provider,
              next.below ? 1 : 0,
              next.streak,
              tps,
              measure?.source ?? null,
              measure?.sampleCount ?? null,
              measure?.measuredAt ?? null,
              now,
            );
            stateRows.set(key, { model: model.id, tier, provider, below: next.below ? 1 : 0, streak: next.streak, tokens_per_second: tps, source: measure?.source ?? null, samples: measure?.sampleCount ?? null, measured_at: measure?.measuredAt ?? null, evaluated_at: now });
          }
          const tierStates: Record<string, TieredProviderState> = {};
          for (const { provider } of providers) {
            const row = stateRows.get(tierStateKey(model.id, tier, provider));
            tierStates[tierStateKey(model.id, tier, provider)] = { below: row?.below === 1, streak: row?.streak ?? 0 };
          }
          const ready = providers.filter(({ provider }) => performanceUsable(config, model, provider, spend)).map(({ provider }) => provider);
          // ENG-815 switch margin: the stored first choice (incumbent) is kept unless a challenger
          // beats it by tierSwitchSpeedMarginPercent, or the incumbent stopped qualifying.
          const order = tierOrder({ modelId: model.id, ownProvider: model.provider, tier, rules, ready, measures: measuresRecord, states: tierStates, incumbent: existingOrder?.first_choice ?? null });
          this.ctx.storage.sql.exec(
            `INSERT INTO tier_speed_order (model, tier, first_choice, backups, evaluated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (model, tier) DO UPDATE SET first_choice = excluded.first_choice, backups = excluded.backups, evaluated_at = excluded.evaluated_at`,
            model.id,
            tier,
            order.first ?? null,
            JSON.stringify(order.backups),
            now,
          );
          orderRows.set(orderKey, { model: model.id, tier, first_choice: order.first ?? null, backups: JSON.stringify(order.backups), evaluated_at: now });
        }
        for (const { provider } of providers) {
          const key = tierStateKey(model.id, tier, provider);
          const row = stateRows.get(key);
          states[key] = { below: row?.below === 1, streak: row?.streak ?? 0 };
        }
      }
    }
    // Ultra Fast monitoring: the same 2-evaluation hysteresis on the rolling median against
    // `ultraFloorTps`, stored under tier "ultra" (routing itself is unchanged in this slice).
    const ultraModel = modelById(ULTRAFAST_MODEL);
    if (ultraModel) {
      const ultraKey = `${ULTRAFAST_MODEL}|ultra`;
      const existingOrder = orderRows.get(ultraKey);
      const due = !existingOrder || now - existingOrder.evaluated_at >= rules.evaluationIntervalMs || now < existingOrder.evaluated_at;
      const stateKey = tierStateKey(ULTRAFAST_MODEL, "ultra", "fireworks");
      if (due) {
        const previousRow = stateRows.get(stateKey);
        const previous = previousRow ? { below: previousRow.below === 1, streak: previousRow.streak } : undefined;
        const measureKeyUltra = measureKey(ULTRAFAST_MODEL, "fireworks", ultraModel.provider);
        const measure = measures.get(measureKeyUltra) ?? this.#performanceMeasures(now).get(measureKeyUltra);
        const tps = measure ? measure.tokensPerSecond : null;
        // No measure at all does not flag; recurring probes cover this route even without traffic.
        const failing = measure !== undefined && "failing" in measure && measure.failing === true;
        const above = failing ? false : tps === null ? true : tps >= rules.ultraFloorTps;
        const next = nextTierProviderState(previous, above, rules.switchEvaluations);
        this.ctx.storage.sql.exec(
          `INSERT INTO tier_speed_routing (model, tier, provider, below, streak, tokens_per_second, source, samples, measured_at, evaluated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (model, tier, provider) DO UPDATE SET below = excluded.below, streak = excluded.streak,
             tokens_per_second = excluded.tokens_per_second, source = excluded.source, samples = excluded.samples,
             measured_at = excluded.measured_at, evaluated_at = excluded.evaluated_at`,
          ULTRAFAST_MODEL,
          "ultra",
          "fireworks",
          next.below ? 1 : 0,
          next.streak,
          tps,
          measure?.source ?? null,
          measure?.sampleCount ?? null,
          measure?.measuredAt ?? null,
          now,
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO tier_speed_order (model, tier, first_choice, backups, evaluated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(model, tier) DO UPDATE SET first_choice = excluded.first_choice, backups = excluded.backups, evaluated_at = excluded.evaluated_at`,
          ULTRAFAST_MODEL,
          "ultra",
          tps !== null ? "fireworks" : null,
          "[]",
          now,
        );
        orderRows.set(ultraKey, { model: ULTRAFAST_MODEL, tier: "ultra", first_choice: tps !== null ? "fireworks" : null, backups: "[]", evaluated_at: now });
        stateRows.set(stateKey, { model: ULTRAFAST_MODEL, tier: "ultra", provider: "fireworks", below: next.below ? 1 : 0, streak: next.streak, tokens_per_second: tps, source: measure?.source ?? null, samples: measure?.sampleCount ?? null, measured_at: measure?.measuredAt ?? null, evaluated_at: now });
      }
      const row = stateRows.get(stateKey);
      states[stateKey] = { below: row?.below === 1, streak: row?.streak ?? 0 };
    }
    // ENG-815: the stored tier order (switch margin applied) travels to routeServing so requests
    // follow the held first choice instead of re-ranking on every request.
    const orders: Record<string, { firstChoice: string | null; backups: readonly string[] }> = {};
    for (const [key, row] of orderRows) {
      let backups: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.backups);
        if (Array.isArray(parsed)) backups = parsed.filter((entry): entry is string => typeof entry === "string");
      } catch {
        backups = [];
      }
      orders[key] = { firstChoice: row.first_choice ?? null, backups };
    }
    return { measures: measuresRecord, states, orders };
  }

  /**
   * ENG-815: evaluate the adaptive selector in shadow mode at most every
   * selectorEvaluationIntervalMs and log each decision beside the live tiered order. Write-only:
   * never writes tier_speed_routing / tier_speed_order and never returns anything to routing.
   */
  #selectorShadow(now: number, policy: Policy, spend: ProviderSpend): void {
    const sql = this.ctx.storage.sql;
    const rules = selectorRules(policy as Partial<RegistrySettingsConfig>);
    const lastRow = sql.exec<{ at: number | null }>("SELECT MAX(evaluated_at) AS at FROM selector_shadow_state").toArray()[0];
    const lastAt = lastRow?.at ?? 0;
    if (lastAt > 0 && now >= lastAt && now - lastAt < rules.evaluationIntervalMs) return;
    if (lastAt > 0 && now < lastAt - 60_000) return;
    const config = policy as unknown as ProviderConfig;
    const usePerAttempt = (policy as Partial<RegistrySettingsConfig>).selectorUsePerAttempt === true;
    const metrics = usePerAttempt ? selectorMetricsPerAttempt(sql, now, rules) : selectorMetricsApproximate(sql, now, rules);
    const stateRows = new Map(
      sql
        .exec<{ model: string; tier: string; provider: string; below: number; streak: number }>(
          "SELECT model, tier, provider, below, streak FROM selector_shadow_state",
        )
        .toArray()
        .map((row) => [tierStateKey(row.model, row.tier as SpeedTier, row.provider), row]),
    );
    const tieredOrders = new Map(this.#tierOrderRows().map((row) => [`${row.model}|${row.tier}`, row]));
    const choiceRows = new Map(
      sql
        .exec<{ model: string; tier: string; first_choice: string | null; challenger: string | null; streak: number; switches: number; dwell_holds: number; evaluations: number; since: number; updated_at: number }>(
          "SELECT model, tier, first_choice, challenger, streak, switches, dwell_holds, evaluations, since, updated_at FROM selector_shadow_choice",
        )
        .toArray()
        .map((row) => [`${row.model}|${row.tier}`, row]),
    );
    const parseBackups = (raw: string | undefined): string[] => {
      if (!raw) return [];
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
      } catch {
        return [];
      }
    };
    for (const model of FREE_MODELS) {
      if (!model.firstChoice || model.firstChoice.length === 0 || model.ultraFastOnly === true) continue;
      const providers = tierFirstChoiceProviders(model);
      if (providers.length === 0) continue;
      const ready = new Set(providers.filter(({ provider }) => performanceUsable(config, model, provider, spend)).map(({ provider }) => provider));
      for (const tier of SPEED_TIERS) {
        const previousStates: Record<string, SelectorState> = {};
        for (const { provider } of providers) {
          const row = stateRows.get(tierStateKey(model.id, tier, provider));
          if (row) previousStates[provider] = { below: row.below === 1, streak: row.streak };
        }
        const choiceKey = `${model.id}|${tier}`;
        const previousChoiceRow = choiceRows.get(choiceKey);
        const previousChoice: SelectorDwellState | undefined = previousChoiceRow
          ? { first: previousChoiceRow.first_choice, challenger: previousChoiceRow.challenger, streak: previousChoiceRow.streak }
          : undefined;
        const decision = evaluateSelectorTier({
          modelId: model.id,
          tier,
          rules,
          candidates: providers.map(({ provider, order }) => ({ provider, usable: ready.has(provider), order })),
          metrics,
          previousStates,
          previousChoice,
        });
        const prevFirst = previousChoiceRow?.first_choice ?? null;
        const nextFirst = decision.first ?? null;
        const switchedCount = (previousChoiceRow?.switches ?? 0) + (previousChoiceRow !== undefined && prevFirst !== null && prevFirst !== nextFirst ? 1 : 0);
        const dwellHolds = (previousChoiceRow?.dwell_holds ?? 0) + (decision.dwell.held ? 1 : 0);
        const evaluations = (previousChoiceRow?.evaluations ?? 0) + 1;
        const since = previousChoiceRow?.since ?? now;
        sql.exec(
          `INSERT INTO selector_shadow_choice (model, tier, first_choice, challenger, streak, switches, dwell_holds, evaluations, since, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (model, tier) DO UPDATE SET first_choice = excluded.first_choice, challenger = excluded.challenger,
             streak = excluded.streak, switches = excluded.switches, dwell_holds = excluded.dwell_holds,
             evaluations = excluded.evaluations, updated_at = excluded.updated_at`,
          model.id,
          tier,
          decision.choice.first,
          decision.choice.challenger,
          decision.choice.streak,
          switchedCount,
          dwellHolds,
          evaluations,
          since,
          now,
        );
        choiceRows.set(choiceKey, {
          model: model.id,
          tier,
          first_choice: decision.choice.first,
          challenger: decision.choice.challenger,
          streak: decision.choice.streak,
          switches: switchedCount,
          dwell_holds: dwellHolds,
          evaluations,
          since,
          updated_at: now,
        });
        for (const candidate of decision.candidates) {
          sql.exec(
            `INSERT INTO selector_shadow_state (model, tier, provider, below, streak, tokens_per_second, quality, evidence_window, source, samples, evaluated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (model, tier, provider) DO UPDATE SET below = excluded.below, streak = excluded.streak,
               tokens_per_second = excluded.tokens_per_second, quality = excluded.quality,
               evidence_window = excluded.evidence_window, source = excluded.source,
               samples = excluded.samples, evaluated_at = excluded.evaluated_at`,
            model.id,
            tier,
            candidate.provider,
            candidate.below ? 1 : 0,
            candidate.streak,
            candidate.evidence.tokensPerSecond,
            decision.quality,
            candidate.evidence.window,
            candidate.evidence.source,
            candidate.evidence.samples,
            now,
          );
        }
        const tieredRow = tieredOrders.get(`${model.id}|${tier}`);
        const current = { first: tieredRow?.first_choice ?? null, backups: parseBackups(tieredRow?.backups) };
        const comparison = compareSelectorWithOrder(decision, current);
        const compactCandidates = decision.candidates.map((candidate) => ({
          provider: candidate.provider,
          usable: candidate.usable,
          role: candidate.role,
          reason: candidate.reason,
          band: candidate.band,
          excluded: candidate.excluded,
          below: candidate.below,
          streak: candidate.streak,
          tokensPerSecond: candidate.evidence.tokensPerSecond,
          source: candidate.evidence.source,
          window: candidate.evidence.window,
          samples: candidate.evidence.samples,
          ttftMs: candidate.evidence.ttftMs,
          stale: candidate.evidence.stale,
          successRate: candidate.evidence.successRate,
          costPerMillionRealUsd: candidate.costPerMillionRealUsd,
          costBasis: candidate.costBasis,
        }));
        sql.exec(
          `INSERT INTO selector_shadow_log (at, model, tier, quality, approximate, first_choice, backups, tiered_first_choice, tiered_backups, differs, reasons, candidates, recent_window_ms, baseline_window_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          now,
          model.id,
          tier,
          decision.quality,
          decision.quality === "approximate" ? 1 : 0,
          decision.first ?? null,
          JSON.stringify(decision.backups),
          tieredRow?.first_choice ?? null,
          JSON.stringify(current.backups),
          comparison.differs ? 1 : 0,
          JSON.stringify(comparison.differs ? [...comparison.reasons, ...decision.reasons] : decision.reasons),
          JSON.stringify(compactCandidates),
          rules.recentWindowMs,
          rules.baselineWindowMs,
        );
      }
    }
    sql.exec("DELETE FROM selector_shadow_log WHERE at < ?", now - SELECTOR_SHADOW_KEEP_MS);
  }

  /**
   * ENG-914 / ENG-940: the observed Standard DeepSeek 1214 speed per caller tier over the last
   * `usageDays` UTC days (today included). One read, shared by the admin view
   * (routing.tiered.observedSpeed) and the public GET /v1/speed (speedView).
   */
  #observedSpeed(now: number, usageDays = 7): { sinceMs: number; observedTiers: TierSpeedStat[] } {
    const fromDay = Math.floor(now / DAY_MS) - (usageDays - 1);
    const sinceMs = fromDay * DAY_MS;
    return { sinceMs, observedTiers: observedTierSpeed(this.ctx.storage.sql, { since: sinceMs, until: now, modelId: DEEPSEEK_MODEL }) };
  }

  /** ENG-904: the admin view of tiered speed routing (#providersAdmin), computed on demand. */
  #tieredSpeedAdmin(now: number, policy: Policy, usageDays = PROVIDERS_ADMIN_MAX_USAGE_DAYS, deps?: ProvidersAdminTieredDeps): TieredSpeedRoutingAdmin {
    const rules = tieredSpeedRules(policy as Partial<RegistrySettingsConfig>);
    const measures = deps?.recent ?? this.#recentMeasures(now, rules.measureWindowMs);
    const dayMeasures = deps?.day ?? this.#performanceMeasures(now);
    const ultraKey = measureKey(ULTRAFAST_MODEL, "fireworks", "luminal");
    const ultraRecent = measures.get(ultraKey);
    const ultraDay = dayMeasures.get(ultraKey);
    const ultraTps = ultraRecent?.tokensPerSecond ?? ultraDay?.tokensPerSecond ?? null;
    const config = policy as unknown as ProviderConfig;
    const spend: ProviderSpend = deps?.spend ?? { ...providerSpend(this.ctx.storage.sql, now, this.#spendSync(now)), modelWeekUsd: modelWeekSpend(this.ctx.storage.sql, now) };
    const measuresRecord = Object.fromEntries(measures);
    const stateRows = this.#tierStateRows();
    const orderRows = new Map(this.#tierOrderRows().map((row) => [`${row.model}|${row.tier}`, row]));
    const iso = (at: number | null | undefined): string | null => (typeof at === "number" && at > 0 ? new Date(at).toISOString() : null);
    const models: TieredSpeedRoutingAdmin["models"] = [];
    for (const model of FREE_MODELS) {
      if (!model.firstChoice || model.firstChoice.length === 0 || model.ultraFastOnly === true) continue;
      const providers = tierFirstChoiceProviders(model);
      if (providers.length === 0) continue;
      const tiers: TieredSpeedRoutingAdmin["models"][number]["tiers"] = SPEED_TIERS.map((tier) => {
        const states: Record<string, TieredProviderState> = {};
        let lastEvaluated = 0;
        for (const { provider } of providers) {
          const row = stateRows.find((entry) => entry.model === model.id && entry.tier === tier && entry.provider === provider);
          states[tierStateKey(model.id, tier, provider)] = { below: row?.below === 1, streak: row?.streak ?? 0 };
          if (row && row.evaluated_at > lastEvaluated) lastEvaluated = row.evaluated_at;
        }
        const ready = providers.filter(({ provider }) => performanceUsable(config, model, provider, spend)).map(({ provider }) => provider);
        const stored = orderRows.get(`${model.id}|${tier}`);
        const live = tierOrder({ modelId: model.id, ownProvider: model.provider, tier, rules, ready, measures: measuresRecord, states, incumbent: stored?.first_choice ?? null });
        let storedBackups: string[] = [];
        if (stored) {
          try {
            const parsed = JSON.parse(stored.backups) as unknown;
            if (Array.isArray(parsed)) storedBackups = parsed.filter((entry): entry is string => typeof entry === "string");
          } catch {
            storedBackups = [];
          }
        }
        const min = rules.minTokensPerSecond[tier];
        const target = rules.targetTokensPerSecond[tier];
        const candidates: TieredSpeedRoutingAdmin["models"][number]["tiers"][number]["candidates"] = live.candidates.map((candidate) => {
          const measure = measures.get(measureKey(model.id, candidate.provider, model.provider));
          const day = dayMeasures.get(measureKey(model.id, candidate.provider, model.provider));
          const tps = candidate.tokensPerSecond;
          const priorityIndex = rules.priority[tier].indexOf(candidate.provider);
          const ttftOk = tierTtftQualifies(tier, rules, measure);
          const aboveFloor = tierMeasureAboveFloor(tier, rules, measure);
          return {
            provider: candidate.provider,
            order: candidate.order,
            usable: performanceUsable(config, model, candidate.provider, spend),
            tokensPerSecond: tps,
            ttftMs: measure?.ttftMs ?? null,
            ttftSource: measure?.ttftSource ?? null,
            baselineTtftMs: measure?.baselineTtftMs ?? null,
            ttftOk,
            sampleCount: measure?.sampleCount ?? null,
            source: measure?.source ?? null,
            measuredAt: iso(measure?.measuredAt),
            successRate24h: day?.successRate24h ?? null,
            band: tps === null ? "unmeasured" : !aboveFloor ? "below" : tps >= target ? "target" : "min",
            below: candidate.below,
            streak: states[tierStateKey(model.id, tier, candidate.provider)]?.streak ?? 0,
            priority: priorityIndex >= 0 ? priorityIndex : null,
            excluded: candidate.excluded,
            role: live.status[candidate.provider] ?? "unmeasured",
          };
        });
        return {
          tier,
          minTokensPerSecond: min,
          targetTokensPerSecond: target,
          priority: rules.priority[tier],
          excludeFromFirst: tier === "free" ? rules.excludeFromFirstFree : [],
          firstChoice: stored?.first_choice ?? null,
          backups: storedBackups,
          evaluatedAt: iso(stored?.evaluated_at ?? lastEvaluated),
          current: { firstChoice: live.first ?? null, backups: live.backups },
          candidates,
        };
      });
      models.push({ id: model.id, name: model.name, tiers });
    }
    const ultraState = ultraFastStatus(ultraTps, rules);
    const ultraStateRow = stateRows.find((entry) => entry.model === ULTRAFAST_MODEL && entry.tier === "ultra" && entry.provider === "fireworks");
    const { sinceMs, observedTiers } = this.#observedSpeed(now, usageDays);
    // ENG-815 cache-aware routing: cache hit rate per provider and tier (weighted cached/prompt),
    // and conversations that moved provider by reason and tier, both over the observedSpeed window.
    const cacheRows = this.ctx.storage.sql
      .exec<{ upstream: string; speed_tier: string | null; requests: number; prompt_tokens: number; cached_tokens: number }>(
        `SELECT upstream, speed_tier, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens, COALESCE(SUM(cached_tokens), 0) AS cached_tokens
         FROM requests WHERE model = ? AND at >= ? AND at <= ? AND speed_tier IS NOT NULL
         GROUP BY upstream, speed_tier`,
        DEEPSEEK_MODEL,
        sinceMs,
        now,
      )
      .toArray();
    const cacheHitRate: TieredSpeedRoutingAdmin["cacheHitRate"] = {
      model: DEEPSEEK_MODEL,
      days: usageDays,
      since: new Date(sinceMs).toISOString(),
      until: new Date(now).toISOString(),
      tiers: SPEED_TIERS.map((tier) => ({
        tier,
        providers: cacheRows
          .filter((row) => row.speed_tier === tier)
          .map((row) => {
            const promptTokens = Number(row.prompt_tokens);
            const cachedTokens = Number(row.cached_tokens);
            return {
              provider: row.upstream,
              requests: Number(row.requests),
              promptTokens,
              cachedTokens,
              cacheHitRate: promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 10_000) / 10_000 : null,
            };
          })
          .sort((a, b) => a.provider.localeCompare(b.provider)),
      })),
    };
    type SwitchReason = "cooldown" | "not_ready" | "floor" | "rank";
    const switchRows = this.ctx.storage.sql
      .exec<{ tier: string; reason: string; from_provider: string; to_provider: string; n: number }>(
        "SELECT tier, reason, from_provider, to_provider, COUNT(*) AS n FROM conversation_switches WHERE at >= ? AND at <= ? GROUP BY tier, reason, from_provider, to_provider ORDER BY n DESC LIMIT 200",
        sinceMs,
        now,
      )
      .toArray();
    const zeroReasons = (): Record<SwitchReason, number> => ({ cooldown: 0, not_ready: 0, floor: 0, rank: 0 });
    const switchByReason = zeroReasons();
    const switchByTier: Record<SpeedTier, Record<SwitchReason, number>> = { internal: zeroReasons(), paid: zeroReasons(), free: zeroReasons() };
    const switchByTransition: TieredSpeedRoutingAdmin["conversationSwitches"]["byTransition"] = [];
    let switchTotal = 0;
    let switchMoved = 0;
    let switchHomeKept = 0;
    for (const row of switchRows) {
      // Legacy "error" rows from the first deploy count as not_ready (home unavailable).
      const reason: SwitchReason | undefined = row.reason === "error" ? "not_ready" : row.reason === "cooldown" || row.reason === "not_ready" || row.reason === "floor" || row.reason === "rank" ? row.reason : undefined;
      const tier = row.tier === "internal" || row.tier === "paid" || row.tier === "free" ? row.tier : undefined;
      if (reason === undefined || tier === undefined) continue;
      const count = Number(row.n);
      switchByReason[reason] += count;
      switchByTier[tier][reason] += count;
      if (reason === "cooldown") switchHomeKept += count;
      else switchMoved += count;
      switchTotal += count;
      switchByTransition.push({ tier, reason, fromProvider: row.from_provider, toProvider: row.to_provider, count });
    }
    const conversationSwitches: TieredSpeedRoutingAdmin["conversationSwitches"] = {
      days: usageDays,
      since: new Date(sinceMs).toISOString(),
      until: new Date(now).toISOString(),
      total: switchTotal,
      moved: switchMoved,
      homeKept: switchHomeKept,
      byReason: switchByReason,
      byTier: switchByTier,
      byTransition: switchByTransition,
    };
    return {
      enabled: policy.tieredSpeedRouting === true,
      rules: {
        minTokensPerSecond: rules.minTokensPerSecond,
        targetTokensPerSecond: rules.targetTokensPerSecond,
        priority: rules.priority,
        excludeFromFirst: { internal: [], paid: [], free: rules.excludeFromFirstFree },
        evaluationIntervalMs: rules.evaluationIntervalMs,
        switchEvaluations: rules.switchEvaluations,
        switchSpeedMarginPercent: rules.switchSpeedMarginPercent,
        measureWindowMs: rules.measureWindowMs,
        maxTtftMs: rules.maxTtftMs,
        ttftBaselineRatioPercent: rules.ttftBaselineRatioPercent,
        ultraTargetTps: rules.ultraTargetTps,
        ultraFloorTps: rules.ultraFloorTps,
      },
      models,
      observedSpeed: { model: DEEPSEEK_MODEL, days: usageDays, since: new Date(sinceMs).toISOString(), until: new Date(now).toISOString(), tiers: observedTiers },
      cacheHitRate,
      conversationSwitches,
      observedUltraFast: {
        model: ULTRAFAST_MODEL, days: usageDays, since: new Date(sinceMs).toISOString(), until: new Date(now).toISOString(),
        ...observedSpeedMedian(this.ctx.storage.sql, { since: sinceMs, until: now, modelId: ULTRAFAST_MODEL, audience: "non-internal" }),
      },
      ultraFast: {
        model: ULTRAFAST_MODEL,
        provider: "fireworks",
        tokensPerSecond: ultraState.tokensPerSecond,
        ttftMs: ultraRecent?.ttftMs ?? ultraDay?.ttftMs ?? null,
        successRate24h: ultraDay?.successRate24h ?? null,
        sampleCount: ultraRecent?.sampleCount ?? ultraDay?.sampleCount ?? null,
        source: ultraRecent?.source ?? ultraDay?.source ?? null,
        measuredAt: iso(ultraRecent?.measuredAt ?? ultraDay?.measuredAt),
        targetTps: ultraState.targetTps,
        floorTps: ultraState.floorTps,
        // Hysteresis-held below-floor flag (2 evaluations, as Standard); belowTarget is immediate.
        belowFloor: ultraStateRow ? ultraStateRow.below === 1 : ultraState.belowFloor,
        belowTarget: ultraState.belowTarget,
      },
    };
  }

  /** The upstreams that served a model successfully in the last 24h (ENG-385's canary cap). */
  #recentlyOk(now: number): { recentlyOk?: Array<{ upstream: string; model: string }> } {
    const rows = this.ctx.storage.sql.exec<{ upstream: string; model: string }>("SELECT upstream, model FROM upstream_last_ok WHERE at >= ?", now - DAY_MS).toArray();
    return rows.length > 0 ? { recentlyOk: rows } : {};
  }

  /**
   * Skips `provider` until `until` (ms): it asked for a wait (Open Relay's 429 "retry after
   * Ns"). The wait is provider-wide (no `model`) or for that provider on one `model`. A later
   * wait than the one held extends it; an earlier one doesn't shorten it.
   *
   * ENG-1031: with `streak`, this is a first-byte timeout instead: it only counts toward the
   * (provider, model) streak within `streak.windowMs`, and the cooldown is written only when the
   * count reaches `streak.count` (the streak resets then).
   */
  async coolDownProvider(provider: string, until: number, model?: string, streak?: { count: number; windowMs: number; now: number }): Promise<void> {
    if (streak !== undefined) {
      // ENG-1031: a first-byte timeout counts toward a streak per (provider, model); only the
      // `streak.count`-th timeout within `streak.windowMs` writes the cooldown row.
      const streakKey = `${TIMEOUT_STREAK_PREFIX}${provider}${model === undefined ? "" : `:${model}`}`;
      const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", streakKey).toArray()[0];
      let count = 1;
      let firstAt = streak.now;
      if (row) {
        try {
          const parsed = JSON.parse(row.value) as { count?: unknown; firstAt?: unknown };
          if (typeof parsed.count === "number" && Number.isInteger(parsed.count) && parsed.count >= 1 && typeof parsed.firstAt === "number" && streak.now >= parsed.firstAt && streak.now - parsed.firstAt <= streak.windowMs) {
            count = parsed.count + 1;
            firstAt = parsed.firstAt;
          }
        } catch {
          // A corrupt row starts a fresh streak.
        }
      }
      if (count < streak.count) {
        this.ctx.storage.sql.exec(
          `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          streakKey,
          JSON.stringify({ count, firstAt }),
        );
        return;
      }
      this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", streakKey);
    }
    const key = model === undefined ? `${COOLDOWN_PREFIX}${provider}` : `${COOLDOWN_PREFIX}${provider}:${model}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = CASE WHEN CAST(settings.value AS INTEGER) < CAST(excluded.value AS INTEGER) THEN excluded.value ELSE settings.value END`,
      key,
      String(Math.round(until)),
    );
  }

  #paused(): boolean {
    return this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'paused'").toArray()[0]?.value === "1";
  }

  #overrides(): Overrides {
    return readOverrides(this.ctx.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'override:%'").toArray());
  }

  /** `undefined` (no override, so env) is stored as NULL. Returns the config_log row id. */
  #log(key: string, before: unknown, after: unknown, actor: { githubId: number; login: string; now: number }): number {
    const row = this.ctx.storage.sql
      .exec<{ id: number }>(
        "INSERT INTO config_log (key, old_value, new_value, changed_by, changed_by_login, changed_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        key,
        before === undefined ? null : JSON.stringify(before),
        after === undefined ? null : JSON.stringify(after),
        actor.githubId,
        actor.login,
        actor.now,
      )
      .toArray()[0];
    return row?.id ?? 0;
  }

  async spend(now: number): Promise<SpendSummary> {
    return this.#spendSync(now);
  }

  // ─── Providers (providers.ts, provider-store.ts) ─────────────────────────

  /**
   * One speed probe (probes.ts): its row, and its cost as the service's own spend on the
   * provider's credit (never a person's allowance or the free caps). Returns the credit alert
   * (50/70/80/100%) when this probe crossed one.
   */
  async recordProbe(probe: ProbeRecord, envPolicy?: Policy): Promise<Alert[]> {
    const policy = envPolicy ? this.#policy(envPolicy) : undefined;
    return this.ctx.storage.transactionSync(() => {
      insertProbe(this.ctx.storage.sql, probe);
      if (probe.costUsd > 0) this.#recordInternalSpend({ upstream: probe.provider, tokens: probe.completionTokens ?? 0, cashUsd: 0, creditUsd: probe.costUsd, now: probe.at, model: probe.model });
      return policy && probe.costUsd > 0 && isRegistryProvider(probe.provider) ? this.#registryCreditAlerts(probe.at, policy, probe.provider) : [];
    });
  }

  /** One person's spend on each registry provider this week (the opt-in caps). */
  /**
   * Requests made with API keys for other tools (tool-keys.ts) since `since`, per tool: the
   * request rows' client is `tool:<name>`. Admins left out.
   */
  async toolUsage(since: number): Promise<Array<{ tool: string; requests: number; people: number; chargedTokens: number }>> {
    return this.ctx.storage.sql
      .exec<{ tool: string; requests: number; people: number; charged_tokens: number }>(
        `SELECT SUBSTR(harness, 6) AS tool, COUNT(*) AS requests, COUNT(DISTINCT github_id) AS people, COALESCE(SUM(charged_tokens), 0) AS charged_tokens
           FROM requests WHERE at >= ? AND is_admin = 0 AND harness LIKE 'tool:%' GROUP BY harness ORDER BY requests DESC`,
        since,
      )
      .toArray()
      .map((row) => ({ tool: row.tool, requests: row.requests, people: row.people, chargedTokens: row.charged_tokens }));
  }

  /**
   * GET /admin/prompt-sizes: how big requests are per coding agent (the request row's `harness`), from
   * the request log. Prompt token counts only: no content and no per-person rows; admins are out.
   * A request row with no harness is Autopilot's (NULL by design); tool keys record `tool:<name>`.
   */
  async promptSizes(input: { since: number; until: number }): Promise<Array<{ harness: string; requests: number; people: number; p50: number | null; p90: number | null; p99: number | null; max: number | null }>> {
    const rows = this.ctx.storage.sql
      .exec<{ harness: string | null; github_id: number; prompt_tokens: number }>(
        `SELECT harness, github_id, prompt_tokens FROM requests
         WHERE at >= ? AND at < ? AND is_admin = 0 AND prompt_tokens > 0`,
        input.since,
        input.until,
      )
      .toArray();
    const byHarness = new Map<string, { sizes: number[]; people: Set<number> }>();
    for (const row of rows) {
      const name = row.harness ?? "autopilot";
      let group = byHarness.get(name);
      if (!group) byHarness.set(name, (group = { sizes: [], people: new Set() }));
      group.sizes.push(row.prompt_tokens);
      group.people.add(row.github_id);
    }
    return [...byHarness.entries()]
      .map(([harness, group]) => {
        group.sizes.sort((a, b) => a - b);
        return {
          harness,
          requests: group.sizes.length,
          people: group.people.size,
          p50: percentile(group.sizes, 50),
          p90: percentile(group.sizes, 90),
          p99: percentile(group.sizes, 99),
          max: group.sizes[group.sizes.length - 1] ?? null,
        };
      })
      .sort((a, b) => b.requests - a.requests);
  }

  /**
   * GET /admin/cache-share: cached prompt tokens as a share of prompt tokens, per coding agent (the
   * request row's `harness`; NULL is Autopilot), model and upstream, from the request log. Totals
   * only: no content, and a per-person table capped at 100 (by prompt tokens) so one person cannot
   * dominate a tool's figure unseen. Admins, internal accounts and extra-excluded ids are out.
   */
  async cacheShare(input: { since: number; until: number; extraExcludedGithubIds: number[] }): Promise<CacheShare> {
    const sql = this.ctx.storage.sql;
    const excluded = JSON.stringify(input.extraExcludedGithubIds);
    const rows = sql
      .exec<{ harness: string | null; model: string; upstream: string; github_id: number; prompt_tokens: number; cached_tokens: number; status: string; cache_signal: string | null }>(
        `SELECT harness, model, upstream, github_id, prompt_tokens, cached_tokens, status, cache_signal
           FROM requests
          WHERE at >= ? AND at < ? AND is_admin = 0 AND prompt_tokens > 0
            AND github_id NOT IN (SELECT account FROM internal_accounts)
            AND github_id NOT IN (SELECT value FROM json_each(?))`,
        input.since,
        input.until,
        excluded,
      )
      .toArray();
    type Group = { prompt: number; cached: number; requests: number; errors: number; people: Map<number, number>; continuations: number; zeroCacheMisses: number; failoverRequests: number };
    const blank = (): Group => ({ prompt: 0, cached: 0, requests: 0, errors: 0, people: new Map(), continuations: 0, zeroCacheMisses: 0, failoverRequests: 0 });
    const byHarness = new Map<string, Group>();
    const byModel = new Map<string, Group>();
    const byUpstream = new Map<string, Group>();
    const byProvider = new Map<string, Group>();
    const byPerson = new Map<number, { harness: string; group: Group }>();
    const add = (group: Group, row: (typeof rows)[number]) => {
      group.prompt += row.prompt_tokens;
      group.cached += row.cached_tokens;
      group.requests += 1;
      if (row.status !== "ok") group.errors += 1;
      if (row.cache_signal === "hit" || row.cache_signal === "miss" || row.cache_signal === "failover") group.continuations += 1;
      if (row.cache_signal === "miss") group.zeroCacheMisses += 1;
      if (row.cache_signal === "failover") group.failoverRequests += 1;
      group.people.set(row.github_id, (group.people.get(row.github_id) ?? 0) + row.prompt_tokens);
    };
    const groupFor = <K>(map: Map<K, Group>, key: K): Group => {
      let group = map.get(key);
      if (!group) map.set(key, (group = blank()));
      return group;
    };
    for (const row of rows) {
      const harness = row.harness ?? "autopilot";
      add(groupFor(byHarness, harness), row);
      add(groupFor(byModel, `${harness}\u0000${row.model}`), row);
      add(groupFor(byUpstream, `${harness}\u0000${row.model}\u0000${row.upstream}`), row);
      add(groupFor(byProvider, row.upstream), row);
      let person = byPerson.get(row.github_id);
      if (!person) byPerson.set(row.github_id, (person = { harness, group: blank() }));
      person.group.prompt += row.prompt_tokens;
      person.group.cached += row.cached_tokens;
      person.group.requests += 1;
      if (row.status !== "ok") person.group.errors += 1;
      if (row.cache_signal === "hit" || row.cache_signal === "miss" || row.cache_signal === "failover") person.group.continuations += 1;
      if (row.cache_signal === "miss") person.group.zeroCacheMisses += 1;
      if (row.cache_signal === "failover") person.group.failoverRequests += 1;
    }
    const figures = (group: Group) => ({
      requests: group.requests,
      errors: group.errors,
      promptTokens: group.prompt,
      cachedTokens: group.cached,
      cachedShare: share(group.cached, group.prompt),
      people: group.people.size,
      continuations: group.continuations,
      zeroCacheMisses: group.zeroCacheMisses,
      failoverRequests: group.failoverRequests,
    });
    const table = <T>(map: Map<string, Group>, split: (key: string) => T): Array<T & ReturnType<typeof figures>> =>
      [...map.entries()]
        .map(([key, group]) => ({ ...split(key), ...figures(group) }))
        .sort((a, b) => b.promptTokens - a.promptTokens);
    const people = [...byPerson.entries()]
      .map(([githubId, person]) => ({ githubId, harness: person.harness, ...figures(person.group) }))
      .sort((a, b) => b.promptTokens - a.promptTokens)
      .slice(0, 100);
    return {
      since: new Date(input.since).toISOString(),
      until: new Date(input.until).toISOString(),
      tools: table(byHarness, (key) => ({ harness: key })),
      models: table(byModel, (key) => {
        const [harness, model] = key.split("\u0000");
        return { harness: harness!, model: model! };
      }),
      upstreams: table(byUpstream, (key) => {
        const [harness, model, upstream] = key.split("\u0000");
        return { harness: harness!, model: model!, upstream: upstream! };
      }),
      people,
      providers: table(byProvider, (key) => ({ upstream: key })),
    };
  }

  /** ENG-1035: paid DeepSeek Standard requests per upstream in a window, busiest first. */
  async paidRequestsByUpstream(since: number, until: number, modelId: string): Promise<Array<{ upstream: string; requests: number }>> {
    return this.ctx.storage.sql
      .exec<{ upstream: string; requests: number }>(
        `SELECT upstream, COUNT(*) AS requests FROM requests WHERE at >= ? AND at < ? AND model = ? AND speed_tier = 'paid' GROUP BY upstream ORDER BY requests DESC`,
        since,
        until,
        modelId,
      )
      .toArray()
      .map((row) => ({ upstream: row.upstream, requests: Number(row.requests) }));
  }

  /**
   * GET /admin/requests: rows of the raw request log, newest first, for one person, harness,
   * session or any combination of them, over an explicit window. Counts and routing only, no
   * content. A row's harness is NULL for Autopilot, so `harness: "autopilot"` selects those rows
   * (the same mapping every report uses). Keyset pagination on (at, id): pass the previous page's
   * `nextCursor` as `cursor` to continue after its last row.
   */
  async requestsLog(input: { githubId?: number; since: number; until: number; harness?: string; sessionKey?: string; limit: number; cursor?: { at: number; id: number } }): Promise<{ rows: RequestLogRow[]; nextCursor: string | null }> {
    const conditions: string[] = ["at >= ?", "at < ?"];
    const values: Array<number | string> = [input.since, input.until];
    if (input.githubId !== undefined) {
      conditions.push("github_id = ?");
      values.push(input.githubId);
    }
    if (input.harness !== undefined) {
      if (input.harness === "autopilot") conditions.push("harness IS NULL");
      else {
        conditions.push("harness = ?");
        values.push(input.harness);
      }
    }
    if (input.sessionKey !== undefined) {
      conditions.push("session_key = ?");
      values.push(input.sessionKey);
    }
    if (input.cursor !== undefined) {
      conditions.push("(at < ? OR (at = ? AND id < ?))");
      values.push(input.cursor.at, input.cursor.at, input.cursor.id);
    }
    const rows = this.ctx.storage.sql
      .exec<{ id: number; at: number; model: string; asked_model: string | null; upstream: string; prompt_tokens: number; cached_tokens: number; completion_tokens: number; ttft_ms: number | null; latency_ms: number | null; failover: number; status: string; harness: string | null; session_key: string | null; upstream_id: string | null; upstream_status: number | null; received_at_ms: number | null; settle_at_ms: number | null; stream_end_at_ms: number | null; attempt_index: number | null; attempt_start_ms: number | null; headers_ms: number | null; first_content_ms: number | null; last_content_ms: number | null; attempt_end_ms: number | null; disconnect_stage: string | null; disconnect_elapsed_ms: number | null }>(
        `SELECT id, at, model, asked_model, upstream, prompt_tokens, cached_tokens, completion_tokens, ttft_ms, latency_ms, failover, status, harness, session_key, upstream_id, upstream_status,
                received_at_ms, settle_at_ms, stream_end_at_ms, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms, disconnect_stage, disconnect_elapsed_ms
           FROM requests
          WHERE ${conditions.join(" AND ")}
          ORDER BY at DESC, id DESC
          LIMIT ?`,
        ...values,
        input.limit + 1,
      )
      .toArray();
    const hasMore = rows.length > input.limit;
    const page = hasMore ? rows.slice(0, input.limit) : rows;
    const last = page[page.length - 1];
    return {
      rows: page.map((row) => ({
        at: new Date(row.at).toISOString(),
        model: row.model,
        askedModel: row.asked_model,
        upstream: row.upstream,
        promptTokens: row.prompt_tokens,
        cachedTokens: row.cached_tokens,
        completionTokens: row.completion_tokens,
        ttftMs: row.ttft_ms,
        latencyMs: row.latency_ms,
        failover: row.failover === 1,
        status: row.status,
        harness: row.harness,
        sessionKey: row.session_key,
        upstreamId: row.upstream_id,
        upstreamStatus: row.upstream_status,
        receivedAtMs: row.received_at_ms,
        settleAtMs: row.settle_at_ms,
        streamEndAtMs: row.stream_end_at_ms,
        attemptIndex: row.attempt_index,
        attemptStartMs: row.attempt_start_ms,
        headersMs: row.headers_ms,
        firstContentMs: row.first_content_ms,
        lastContentMs: row.last_content_ms,
        attemptEndMs: row.attempt_end_ms,
        disconnectStage: row.disconnect_stage,
        disconnectElapsedMs: row.disconnect_elapsed_ms,
      })),
      nextCursor: hasMore && last !== undefined ? `${last.at}:${last.id}` : null,
    };
  }

  /**
   * ENG-340: one account's newest requests for the admin account view. Counts and metadata only,
   * never content or prompts; newest first.
   */
  async accountRequests(githubId: number, limit: number): Promise<AccountRequestRow[]> {
    const rows = this.ctx.storage.sql
      .exec<{ at: number; harness: string | null; model: string; upstream: string; status: string; upstream_outcome: string | null; upstream_status: number | null; failover: number; charged_tokens: number }>(
        `SELECT at, harness, model, upstream, status, upstream_outcome, upstream_status, failover, charged_tokens
           FROM requests
          WHERE github_id = ?
          ORDER BY at DESC, id DESC
          LIMIT ?`,
        githubId,
        limit,
      )
      .toArray();
    return rows.map((row) => ({
      at: new Date(row.at).toISOString(),
      harness: row.harness,
      model: row.model,
      upstream: row.upstream,
      status: row.status,
      upstreamOutcome: row.upstream_outcome,
      upstreamStatus: row.upstream_status,
      failover: row.failover === 1,
      countedTokens: row.charged_tokens,
    }));
  }

  /**
   * GET /admin/provider-report.json: per-upstream, per-week aggregates for a provider report.
   * Admins and internal accounts are excluded. ENG-1161: the window is clamped to the last
   * PROVIDER_REPORT_MAX_WINDOW_MS (24h) ending at `until` — the same clamp as GET /admin/funnel
   * (ENG-1156). Before the clamp, a 60-day call (the 3-hourly stats-feed tick) scanned the whole
   * `requests` log in 8 passes and held the Directory DO ~12s CPU, overloading every queued
   * request. The response reports the window actually read (`since`, `until`).
   */
  async providerReport(input: { since: number; until: number; extraExcludedGithubIds: number[] }): Promise<ProviderReport> {
    const sql = this.ctx.storage.sql;
    const excluded = JSON.stringify(input.extraExcludedGithubIds);
    const until = input.until;
    const since = Math.max(input.since, until - PROVIDER_REPORT_MAX_WINDOW_MS);

    const aggRows = sql
      .exec<{
        upstream: string;
        week_key: number;
        requests: number;
        prompt_tokens: number;
        cached_tokens: number;
        completion_tokens: number;
        failover_requests: number;
        error_rate_limited: number;
        error_upstream: number;
        error_timeout: number;
      }>(
        `SELECT upstream, CAST((at - 345600000) / 604800000 AS INTEGER) AS week_key,
          COUNT(*) AS requests,
          SUM(prompt_tokens) AS prompt_tokens,
          SUM(cached_tokens) AS cached_tokens,
          SUM(completion_tokens) AS completion_tokens,
          SUM(failover) AS failover_requests,
          SUM(CASE WHEN upstream_outcome = 'rate_limited' THEN 1 ELSE 0 END) AS error_rate_limited,
          SUM(CASE WHEN upstream_outcome = 'error' THEN 1 ELSE 0 END) AS error_upstream,
          SUM(CASE WHEN upstream_outcome = 'timeout' THEN 1 ELSE 0 END) AS error_timeout
         FROM requests
         WHERE at >= ? AND at < ? AND is_admin = 0
           AND github_id NOT IN (SELECT account FROM internal_accounts)
           AND github_id NOT IN (SELECT value FROM json_each(?))
         GROUP BY upstream, week_key`,
        since,
        until,
        excluded,
      )
      .toArray();
    // ENG-1161: the weeks are the distinct week_key values the aggregate pass already grouped by
    // (same filtered rows), so the separate DISTINCT pass is gone; the old query spent 8 passes
    // over `requests` per call.
    const weekKeys = [...new Set(aggRows.map((r) => r.week_key))].sort((a, b) => a - b);
    const weeks = weekKeys.map((key) => providerWeekStartUtc(key));

    // One pass for the ttft and the speed samples (was two): every ok row with a ttft_ms is a
    // ttft sample; the speed sample is the subset with completion_tokens >= 100 and
    // latency_ms > ttft_ms. The ttft arrays are sorted here (nearestRankPercentile needs a
    // sorted array); median() sorts its own copy.
    const sampleRows = sql
      .exec<{ upstream: string; week_key: number; ttft_ms: number; completion_tokens: number; latency_ms: number | null }>(
        `SELECT upstream, CAST((at - 345600000) / 604800000 AS INTEGER) AS week_key, ttft_ms, completion_tokens, latency_ms
         FROM requests
         WHERE at >= ? AND at < ? AND is_admin = 0
           AND github_id NOT IN (SELECT account FROM internal_accounts)
           AND github_id NOT IN (SELECT value FROM json_each(?))
           AND status = 'ok' AND ttft_ms IS NOT NULL`,
        since,
        until,
        excluded,
      )
      .toArray();
    const ttftByKey = new Map<string, number[]>();
    const speedByKey = new Map<string, number[]>();
    for (const row of sampleRows) {
      const key = `${row.upstream}:${row.week_key}`;
      let ttft = ttftByKey.get(key);
      if (!ttft) {
        ttft = [];
        ttftByKey.set(key, ttft);
      }
      ttft.push(row.ttft_ms);
      if (row.completion_tokens >= 100 && row.latency_ms !== null && row.latency_ms > row.ttft_ms) {
        let speeds = speedByKey.get(key);
        if (!speeds) {
          speeds = [];
          speedByKey.set(key, speeds);
        }
        speeds.push((row.completion_tokens * 1.0) / ((row.latency_ms - row.ttft_ms) / 1000.0));
      }
    }
    for (const arr of ttftByKey.values()) arr.sort((a, b) => a - b);

    // Per-account prompt totals: also gives the distinct users per upstream (one row per
    // upstream + github_id), so the separate COUNT(DISTINCT github_id) pass is gone.
    const heavyRows = sql
      .exec<{ upstream: string; github_id: number; total_prompt: number }>(
        `SELECT upstream, github_id, SUM(prompt_tokens) AS total_prompt
         FROM requests
         WHERE at >= ? AND at < ? AND is_admin = 0
           AND github_id NOT IN (SELECT account FROM internal_accounts)
           AND github_id NOT IN (SELECT value FROM json_each(?))
         GROUP BY upstream, github_id`,
        since,
        until,
        excluded,
      )
      .toArray();

    const harnessRows = sql
      .exec<{
        upstream: string;
        week_key: number;
        harness: string;
        requests: number;
      }>(
        `SELECT upstream, CAST((at - 345600000) / 604800000 AS INTEGER) AS week_key,
          CASE WHEN harness LIKE 'tool:%' THEN 'tool:' || SUBSTR(harness, 6) ELSE COALESCE(harness, '') END AS harness,
          COUNT(*) AS requests
         FROM requests
         WHERE at >= ? AND at < ? AND is_admin = 0
           AND github_id NOT IN (SELECT account FROM internal_accounts)
           AND github_id NOT IN (SELECT value FROM json_each(?))
         GROUP BY upstream, week_key, harness`,
        since,
        until,
        excluded,
      )
      .toArray();

    const failedRows = sql
      .exec<{
        upstream: string;
        week_key: number;
        at: number;
        model: string;
        upstream_outcome: string | null;
        upstream_status: number | null;
        ttft_ms: number | null;
        latency_ms: number | null;
        upstream_id: string | null;
      }>(
        `SELECT upstream, week_key, at, model, upstream_outcome, upstream_status, ttft_ms, latency_ms, upstream_id
         FROM (
           SELECT upstream, CAST((at - 345600000) / 604800000 AS INTEGER) AS week_key, at, model, upstream_outcome, upstream_status, ttft_ms, latency_ms, upstream_id,
             ROW_NUMBER() OVER (PARTITION BY upstream, CAST((at - 345600000) / 604800000 AS INTEGER) ORDER BY at DESC, id DESC) AS rn
           FROM requests
           WHERE at >= ? AND at < ? AND is_admin = 0
             AND github_id NOT IN (SELECT account FROM internal_accounts)
             AND github_id NOT IN (SELECT value FROM json_each(?))
             AND upstream_outcome IN ('error', 'timeout', 'rate_limited')
         ) WHERE rn <= 5
         ORDER BY upstream, week_key, at DESC`,
        since,
        until,
        excluded,
      )
      .toArray();

    const providers: ProviderReport["providers"] = [];
    for (const upstream of UPSTREAM_NAMES) {
      const upstreamAgg = aggRows.filter((r) => r.upstream === upstream);
      const upstreamUsers = heavyRows.filter((r) => r.upstream === upstream).length;
      const heavy100M = heavyRows.filter((r) => r.upstream === upstream && r.total_prompt >= 100_000_000).length;
      const heavy300M = heavyRows.filter((r) => r.upstream === upstream && r.total_prompt >= 300_000_000).length;

      const weekData: ProviderReport["providers"][0]["weeks"] = [];
      for (const row of upstreamAgg) {
        const week = providerWeekStartUtc(row.week_key);
        const ttftValues = ttftByKey.get(`${upstream}:${row.week_key}`);
        const ttftP50 = ttftValues && ttftValues.length > 0 ? nearestRankPercentile(ttftValues, 0.5) : null;
        const ttftP95 = ttftValues && ttftValues.length > 0 ? nearestRankPercentile(ttftValues, 0.95) : null;
        const speeds = speedByKey.get(`${upstream}:${row.week_key}`);
        const medianSpeed = speeds && speeds.length > 0 ? median(speeds) : null;
        weekData.push({
          week,
          requests: row.requests,
          promptTokens: row.prompt_tokens,
          cachedTokens: row.cached_tokens,
          completionTokens: row.completion_tokens,
          failoverRequests: row.failover_requests,
          ttftP50,
          ttftP95,
          errorRateLimited: row.error_rate_limited,
          errorUpstream: row.error_upstream,
          errorTimeout: row.error_timeout,
          medianEstimatedToksPerSec: medianSpeed,
        });
      }

      const harnessData: ProviderReport["providers"][0]["harnesses"] = [];
      for (const hrow of harnessRows.filter((r) => r.upstream === upstream)) {
        harnessData.push({
          week: providerWeekStartUtc(hrow.week_key),
          harness: hrow.harness,
          requests: hrow.requests,
        });
      }

      const failedSamples: ProviderReport["providers"][0]["failedSamples"] = failedRows
        .filter((r) => r.upstream === upstream)
        .map((row) => ({
          week: providerWeekStartUtc(row.week_key),
          at: row.at,
          model: row.model,
          upstreamOutcome: row.upstream_outcome,
          httpStatus: row.upstream_status,
          ttftMs: row.ttft_ms,
          latencyMs: row.latency_ms,
          upstreamId: row.upstream_id,
        }));

      providers.push({
        upstream,
        totals: {
          requests: upstreamAgg.reduce((s, r) => s + r.requests, 0),
          promptTokens: upstreamAgg.reduce((s, r) => s + r.prompt_tokens, 0),
          cachedTokens: upstreamAgg.reduce((s, r) => s + r.cached_tokens, 0),
          completionTokens: upstreamAgg.reduce((s, r) => s + r.completion_tokens, 0),
          failoverRequests: upstreamAgg.reduce((s, r) => s + r.failover_requests, 0),
          users: upstreamUsers,
          heavy100M,
          heavy300M,
        },
        weeks: weekData,
        harnesses: harnessData,
        failedSamples,
      });
    }

    return { since, until, weeks, providers };
  }

  /**
   * ENG-774: per-account and per-day DeepSeek provider mix (upstream, requests, real tokens,
   * failovers, upstream errors, p50 TTFT and median tok/s), plus per-day upstream totals and the
   * ENG-514 provider_attempts ledger. SQL only, non-admin accounts, DeepSeek models only.
   */
  async speedExposure(input: { since: number; until: number }): Promise<SpeedExposureData> {
    const sql = this.ctx.storage.sql;
    const since = input.since;
    const until = input.until;

    // Query A: per-account, per-UTC-day, per-upstream aggregates.
    const aggRows = sql
      .exec<{
        github_id: number;
        login: string | null;
        day: number;
        upstream: string;
        requests: number;
        real_tokens: number;
        failovers: number;
        upstream_errors: number;
      }>(
        `SELECT r.github_id AS github_id, p.login AS login, CAST(r.at / 86400000 AS INTEGER) AS day, r.upstream AS upstream,
           COUNT(*) AS requests,
           SUM(r.prompt_tokens + r.completion_tokens) AS real_tokens,
           SUM(r.failover) AS failovers,
           SUM(r.upstream_error) AS upstream_errors
         FROM requests r LEFT JOIN people p ON p.github_id = r.github_id
         WHERE r.at >= ? AND r.at < ? AND r.is_admin = 0 AND r.model IN (?, ?)
         GROUP BY r.github_id, CAST(r.at / 86400000 AS INTEGER), r.upstream
         ORDER BY day, r.github_id, r.upstream`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    // Query B: nearest-rank p50 TTFT per account, UTC day and upstream.
    const ttftRows = sql
      .exec<{ github_id: number; day: number; upstream: string; ttft_p50: number }>(
        `SELECT github_id, day, upstream, MAX(ttft_ms) AS ttft_p50 FROM (
           SELECT github_id, CAST(at / 86400000 AS INTEGER) AS day, upstream, ttft_ms,
             ROW_NUMBER() OVER (PARTITION BY github_id, CAST(at / 86400000 AS INTEGER), upstream ORDER BY ttft_ms) AS rn,
             COUNT(*) OVER (PARTITION BY github_id, CAST(at / 86400000 AS INTEGER), upstream) AS n
           FROM requests
           WHERE at >= ? AND at < ? AND is_admin = 0 AND model IN (?, ?) AND status = 'ok' AND ttft_ms IS NOT NULL
         ) WHERE rn = (n + 1) / 2 GROUP BY github_id, day, upstream`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    // Query C: median estimated tok/s per account, UTC day and upstream (two-middle average).
    const speedRows = sql
      .exec<{ github_id: number; day: number; upstream: string; median_toks_per_sec: number }>(
        `SELECT github_id, day, upstream, AVG(speed) AS median_toks_per_sec FROM (
           SELECT github_id, CAST(at / 86400000 AS INTEGER) AS day, upstream,
             completion_tokens * 1.0 / ((latency_ms - ttft_ms) / 1000.0) AS speed,
             ROW_NUMBER() OVER (PARTITION BY github_id, CAST(at / 86400000 AS INTEGER), upstream ORDER BY completion_tokens * 1.0 / ((latency_ms - ttft_ms) / 1000.0)) AS rn,
             COUNT(*) OVER (PARTITION BY github_id, CAST(at / 86400000 AS INTEGER), upstream) AS n
           FROM requests
           WHERE at >= ? AND at < ? AND is_admin = 0 AND model IN (?, ?) AND status = 'ok' AND completion_tokens >= 100
             AND latency_ms IS NOT NULL AND ttft_ms IS NOT NULL AND latency_ms > ttft_ms
         ) WHERE rn IN ((n + 1) / 2, (n + 2) / 2) GROUP BY github_id, day, upstream`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    // Query D: per-UTC-day, per-upstream totals across all non-admin accounts.
    const totalRows = sql
      .exec<{
        day: number;
        upstream: string;
        accounts: number;
        requests: number;
        real_tokens: number;
        failovers: number;
        upstream_errors: number;
      }>(
        `SELECT CAST(r.at / 86400000 AS INTEGER) AS day, r.upstream AS upstream,
           COUNT(DISTINCT r.github_id) AS accounts,
           COUNT(*) AS requests,
           SUM(r.prompt_tokens + r.completion_tokens) AS real_tokens,
           SUM(r.failover) AS failovers,
           SUM(r.upstream_error) AS upstream_errors
         FROM requests r
         WHERE r.at >= ? AND r.at < ? AND r.is_admin = 0 AND r.model IN (?, ?)
         GROUP BY day, upstream
         ORDER BY day, upstream`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    const totalTtftRows = sql
      .exec<{ day: number; upstream: string; ttft_p50: number }>(
        `SELECT day, upstream, MAX(ttft_ms) AS ttft_p50 FROM (
           SELECT CAST(at / 86400000 AS INTEGER) AS day, upstream, ttft_ms,
             ROW_NUMBER() OVER (PARTITION BY CAST(at / 86400000 AS INTEGER), upstream ORDER BY ttft_ms) AS rn,
             COUNT(*) OVER (PARTITION BY CAST(at / 86400000 AS INTEGER), upstream) AS n
           FROM requests
           WHERE at >= ? AND at < ? AND is_admin = 0 AND model IN (?, ?) AND status = 'ok' AND ttft_ms IS NOT NULL
         ) WHERE rn = (n + 1) / 2 GROUP BY day, upstream`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    const totalSpeedRows = sql
      .exec<{ day: number; upstream: string; median_toks_per_sec: number }>(
        `SELECT day, upstream, AVG(speed) AS median_toks_per_sec FROM (
           SELECT CAST(at / 86400000 AS INTEGER) AS day, upstream,
             completion_tokens * 1.0 / ((latency_ms - ttft_ms) / 1000.0) AS speed,
             ROW_NUMBER() OVER (PARTITION BY CAST(at / 86400000 AS INTEGER), upstream ORDER BY completion_tokens * 1.0 / ((latency_ms - ttft_ms) / 1000.0)) AS rn,
             COUNT(*) OVER (PARTITION BY CAST(at / 86400000 AS INTEGER), upstream) AS n
           FROM requests
           WHERE at >= ? AND at < ? AND is_admin = 0 AND model IN (?, ?) AND status = 'ok' AND completion_tokens >= 100
             AND latency_ms IS NOT NULL AND ttft_ms IS NOT NULL AND latency_ms > ttft_ms
         ) WHERE rn IN ((n + 1) / 2, (n + 2) / 2) GROUP BY day, upstream`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    // Query E: attempts from the ENG-514 ledger.
    const attemptRows = sql
      .exec<{ github_id: number; login: string | null; day: number; upstream: string; attempts: number }>(
        `SELECT a.github_id AS github_id, p.login AS login, CAST(a.at / 86400000 AS INTEGER) AS day, a.provider AS upstream, COUNT(*) AS attempts
         FROM provider_attempts a LEFT JOIN people p ON p.github_id = a.github_id
         WHERE a.at >= ? AND a.at < ? AND a.is_admin = 0 AND a.model IN (?, ?)
         GROUP BY a.github_id, CAST(a.at / 86400000 AS INTEGER), a.provider
         ORDER BY day, a.github_id, a.provider`,
        since,
        until,
        DEEPSEEK_MODEL,
        ULTRAFAST_MODEL,
      )
      .toArray();

    const rowKey = (githubId: number, day: number, upstream: string) => `${githubId}:${day}:${upstream}`;
    const ttftByKey = new Map<string, number>();
    for (const row of ttftRows) ttftByKey.set(rowKey(row.github_id, row.day, row.upstream), row.ttft_p50);
    const speedByKey = new Map<string, number>();
    for (const row of speedRows) speedByKey.set(rowKey(row.github_id, row.day, row.upstream), row.median_toks_per_sec);

    const round2 = (value: number | null): number | null => (value === null ? null : Math.round(value * 100) / 100);
    const rows: SpeedExposureRow[] = aggRows.map((row) => {
      const key = rowKey(row.github_id, row.day, row.upstream);
      return {
        githubId: row.github_id,
        login: row.login,
        day: isoDay(row.day * DAY_MS),
        upstream: row.upstream,
        requests: row.requests,
        realTokens: row.real_tokens,
        failovers: row.failovers,
        upstreamErrors: row.upstream_errors,
        ttftP50Ms: ttftByKey.get(key) ?? null,
        medianToksPerSec: round2(speedByKey.get(key) ?? null),
      };
    });
    rows.sort((a, b) => a.day.localeCompare(b.day) || a.githubId - b.githubId || a.upstream.localeCompare(b.upstream));

    const dayRequests = new Map<number, number>();
    const dayTokens = new Map<number, number>();
    for (const row of totalRows) {
      dayRequests.set(row.day, (dayRequests.get(row.day) ?? 0) + row.requests);
      dayTokens.set(row.day, (dayTokens.get(row.day) ?? 0) + row.real_tokens);
    }
    const totalKey = (day: number, upstream: string) => `${day}:${upstream}`;
    const totalTtftByKey = new Map<string, number>();
    for (const row of totalTtftRows) totalTtftByKey.set(totalKey(row.day, row.upstream), row.ttft_p50);
    const totalSpeedByKey = new Map<string, number>();
    for (const row of totalSpeedRows) totalSpeedByKey.set(totalKey(row.day, row.upstream), row.median_toks_per_sec);
    const totals: SpeedExposureTotal[] = totalRows.map((row) => {
      const key = totalKey(row.day, row.upstream);
      const requestsThatDay = dayRequests.get(row.day) ?? 0;
      const tokensThatDay = dayTokens.get(row.day) ?? 0;
      return {
        day: isoDay(row.day * DAY_MS),
        upstream: row.upstream,
        accounts: row.accounts,
        requests: row.requests,
        realTokens: row.real_tokens,
        failovers: row.failovers,
        upstreamErrors: row.upstream_errors,
        ttftP50Ms: totalTtftByKey.get(key) ?? null,
        medianToksPerSec: round2(totalSpeedByKey.get(key) ?? null),
        requestShare: requestsThatDay > 0 ? Math.round((row.requests / requestsThatDay) * 10000) / 10000 : null,
        tokenShare: tokensThatDay > 0 ? Math.round((row.real_tokens / tokensThatDay) * 10000) / 10000 : null,
      };
    });
    totals.sort((a, b) => a.day.localeCompare(b.day) || a.upstream.localeCompare(b.upstream));

    const attempts: SpeedExposureAttempt[] = attemptRows.map((row) => ({
      githubId: row.github_id,
      login: row.login,
      day: isoDay(row.day * DAY_MS),
      upstream: row.upstream,
      attempts: row.attempts,
    }));
    attempts.sort((a, b) => a.day.localeCompare(b.day) || a.githubId - b.githubId || a.upstream.localeCompare(b.upstream));

    return { rows, totals, attempts };
  }

  async customerSupplierCost(input: { since: number; until: number; adminIds: number[]; rawLogKeepDays: number; by?: "account"; githubId?: number }) {
    const report = readCustomerSupplierCost(this.ctx.storage.sql, input);
    // ENG-1148: the per-account supplier cost kept past the raw log's pruning (supplier_cost_daily,
    // SUPPLIER_COST_KEEP_DAYS UTC days). Same figures as the raw-log rows for the days both cover.
    const fromDay = Math.floor(input.since / DAY_MS);
    const untilDay = Math.floor(input.until / DAY_MS) + 1;
    const kept = supplierCostDailyRows(this.ctx.storage.sql, { fromDay, untilDay, ...(input.githubId !== undefined ? { githubId: input.githubId } : {}), excludeAdmins: input.adminIds });
    const keptOldest = supplierCostDailyOldestDay(this.ctx.storage.sql);
    return {
      ...report,
      coverage: {
        ...report.coverage,
        rawLogKeepDays: this.#keepDays(input.rawLogKeepDays),
        pruned: this.#pruned(),
        // ENG-1148: the kept rollup (supplier_cost_daily) beside the raw-log rows above.
        kept: {
          days: SUPPLIER_COST_KEEP_DAYS,
          oldestDay: keptOldest === null ? null : new Date(keptOldest).toISOString(),
          rows: kept,
          source: "supplier_cost_daily (per account, provider and model per UTC day; same supplier figure as the raw-log rows)",
        },
      },
    };
  }

  /** ENG-1148: the kept per-account supplier cost per UTC day in [fromDay, untilDay) for GET /v1/admin/metrics. */
  async supplierCostDaily(input: { fromDay: number; untilDay: number; adminIds: number[] }): Promise<{ rows: ReturnType<typeof supplierCostDailyRows>; totals: ReturnType<typeof supplierCostDailyTotals> }> {
    return {
      rows: supplierCostDailyRows(this.ctx.storage.sql, { ...input, excludeAdmins: input.adminIds }),
      totals: supplierCostDailyTotals(this.ctx.storage.sql, { ...input, excludeAdmins: input.adminIds }),
    };
  }

  /**
   * ENG-1197: the light supplier-cost read for GET /v1/admin/supplier-cost-daily.json. Reads only
   * supplier_cost_daily, summed per UTC day and upstream, admins left out; [since, until) covers
   * every UTC day it overlaps (exactly the aligned days when both bounds are midnight UTC).
   */
  async supplierCostDailyByUpstream(input: { since: number; until: number; adminIds: number[] }): Promise<{ rows: SupplierCostDailyUpstreamRow[]; coverage: { keepDays: number; oldestDay: string | null } }> {
    const fromDay = Math.floor(input.since / DAY_MS);
    const untilDay = Math.ceil(input.until / DAY_MS);
    const oldest = supplierCostDailyOldestDay(this.ctx.storage.sql);
    return {
      rows: supplierCostDailyUpstreamRows(this.ctx.storage.sql, { fromDay, untilDay, excludeAdmins: input.adminIds }),
      coverage: { keepDays: SUPPLIER_COST_KEEP_DAYS, oldestDay: oldest === null ? null : new Date(oldest).toISOString() },
    };
  }

  async priceDrift(since: number, until: number): Promise<PriceDriftRow[]> {
    return priceDriftRows(this.ctx.storage.sql, since, until);
  }

  /**
   * ENG-986: every non-admin account whose rolling last hour has at least `minHourTokens` real
   * tokens, with its last two hours (tokens, provider cost, requests), its 7-day hourly real
   * tokens before them (UTC-hour buckets with usage, oldest first) and the API key that did most
   * of the hour. Counts only; `is_admin = 1` rows (admins and internal accounts) are left out.
   * Real tokens are prompt_tokens + completion_tokens.
   */
  async burnAccounts(input: { now: number; minHourTokens: number }): Promise<BurnReading[]> {
    const sql = this.ctx.storage.sql;
    const now = input.now;
    const hourAgo = now - BURN_HOUR_MS;
    const twoHoursAgo = now - 2 * BURN_HOUR_MS;
    const baselineStart = twoHoursAgo - BURN_BASELINE_DAYS * 86_400_000;
    const cost = "SUM(CASE WHEN upstream = 'openrouter' THEN cost_usd ELSE credit_usd END)";
    const hot = sql
      .exec<{ github_id: number; real: number | null; counted: number | null; usd: number | null; requests: number }>(
        `SELECT github_id, SUM(prompt_tokens + completion_tokens) AS real, SUM(charged_tokens) AS counted, ${cost} AS usd, COUNT(*) AS requests
           FROM requests WHERE at >= ? AND at < ? AND is_admin = 0
          GROUP BY github_id HAVING SUM(prompt_tokens + completion_tokens) >= ?`,
        hourAgo,
        now,
        input.minHourTokens,
      )
      .toArray();
    if (hot.length === 0) return [];
    const out: BurnReading[] = [];
    for (const row of hot) {
      const window = (since: number, until: number) => {
        const w = sql
          .exec<{ real: number | null; counted: number | null; usd: number | null; requests: number }>(
            `SELECT SUM(prompt_tokens + completion_tokens) AS real, SUM(charged_tokens) AS counted, ${cost} AS usd, COUNT(*) AS requests
               FROM requests WHERE github_id = ? AND at >= ? AND at < ? AND is_admin = 0`,
            row.github_id,
            since,
            until,
          )
          .toArray()[0];
        return { realTokens: w?.real ?? 0, countedTokens: w?.counted ?? 0, costUsd: w?.usd ?? 0, requests: w?.requests ?? 0 } satisfies BurnWindow;
      };
      const person = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", row.github_id).toArray()[0];
      const login = person?.login ?? `account ${row.github_id}`;
      const baselineHours = sql
        .exec<{ hour: number; real: number }>(
          `SELECT (at / ${BURN_HOUR_MS}) * ${BURN_HOUR_MS} AS hour, SUM(prompt_tokens + completion_tokens) AS real
             FROM requests WHERE github_id = ? AND at >= ? AND at < ? AND is_admin = 0
            GROUP BY hour ORDER BY hour`,
          row.github_id,
          baselineStart,
          twoHoursAgo,
        )
        .toArray()
        .map((bucket) => bucket.real ?? 0);
      const top = sql
        .exec<{ key_id: string; real: number | null }>(
          `SELECT key_id, SUM(prompt_tokens + completion_tokens) AS real FROM requests
            WHERE github_id = ? AND at >= ? AND at < ? AND is_admin = 0 AND key_id IS NOT NULL
            GROUP BY key_id ORDER BY SUM(prompt_tokens + completion_tokens) DESC LIMIT 1`,
          row.github_id,
          hourAgo,
          now,
        )
        .toArray()[0];
      out.push({
        githubId: row.github_id,
        login,
        hour: window(hourAgo, now),
        prior: window(twoHoursAgo, hourAgo),
        baselineHours,
        ...(top?.key_id ? { topKey: { id: top.key_id, tokens: top.real ?? 0 } } : {}),
      });
    }
    return out;
  }

  /**
   * ENG-986: the accounts already alerted today (UTC), by GitHub id, from their alarms_sent mark
   * `burn:<githubId>:<day>`; the burn-rate pass skips them.
   */
  async burnAlertedToday(now: number): Promise<number[]> {
    const day = isoDay(now);
    return this.ctx.storage.sql
      .exec<{ key: string }>("SELECT key FROM alerts_sent WHERE key LIKE ?", `burn:%:${day}`)
      .toArray()
      .map((row) => Number(row.key.split(":")[1]))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
  }

  /**
   * ENG-986: marks these accounts as burn-alerted for the UTC day of `now`, returning the ones
   * this call claimed (already-marked accounts are not claimed again). Marks older than a week
   * are dropped here, in the same transaction.
   */
  async claimBurnAlerts(now: number, githubIds: readonly number[]): Promise<number[]> {
    if (githubIds.length === 0) return [];
    const day = isoDay(now);
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM alerts_sent WHERE key LIKE 'burn:%' AND at < ?", now - 7 * DAY_MS);
      const claimed: number[] = [];
      for (const githubId of githubIds) {
        const inserted = sql.exec("INSERT INTO alerts_sent (key, at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING RETURNING key", `burn:${githubId}:${day}`, now).toArray().length > 0;
        if (inserted) claimed.push(githubId);
      }
      return claimed;
    });
  }


  async personProviderWeek(githubId: number, now: number): Promise<Partial<Record<string, number>>> {
    return personProviderWeek(this.ctx.storage.sql, githubId, now);
  }

  /** Measured speed per model over the last 24 hours (provider-store.ts modelMeasures), for /v1/providers. */
  async providerMeasures(now: number): Promise<Record<string, ModelMeasure>> {
    return Object.fromEntries(this.#performanceMeasures(now));
  }

  /**
   * ENG-940: the public speed floors, read from the live tiered-routing rules
   * (tieredSpeedRules): the minimum tok/s the router keeps for Free and paid plans, paid's target
   * above it, and Ultra Fast's target. Free and paid are both null unless both are positive and
   * paid > free. Kept ten minutes in memory; a backwards clock invalidates it.
   */
  async publicSpeed(now: number, envPolicy: Policy): Promise<PublicSpeed> {
    const cached = this.#publicSpeedCache;
    if (cached && now >= cached.at && now - cached.at < 10 * 60_000) return cached.value;
    const policy = this.#policy(envPolicy);
    const value = publicSpeedFromPolicy(policy as Partial<RegistrySettingsConfig>);
    this.#publicSpeedCache = { at: now, value };
    return value;
  }

  /**
   * GET /admin/providers: each provider's credit, used and left, the probes since `since`, and
   * ENG-781's routing view.
   *
   * ENG-1173: this RPC cost 12.8–15.6s CPU per call, and nine back-to-back calls (07:07–07:10
   * and 10:31–10:35 UTC on 28 Dec) held the single Directory DO long enough that every queued
   * RPC was rejected "Durable Object is overloaded" (500/1101 on api.dl.new). It is a read-only
   * admin view, so:
   * - `usageDays` (and the observed speed window, `routing.tiered.observedSpeed.days`) is
   *   clamped to 1..PROVIDERS_ADMIN_MAX_USAGE_DAYS (2) and `since` to the last
   *   PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS (24h): the reads are cheap however the caller asks
   *   (Ash, 28 Dec: a 7-day observed-speed read alone is ~10s). Longer observed windows come
   *   back with ENG-1180 (reports off the hot DO).
   * - The whole view is memoised for PROVIDERS_ADMIN_CACHE_MS (60s) by (rounded now, since,
   *   usageDays, policy fingerprint): a burst of identical calls inside that minute runs the
   *   queries once and answers from memory, and the cached view never goes stale by more than
   *   a minute.
   * - The parts that do not change with `since`/`usageDays` are computed once per minute.
   * The response reports the window actually read (`since`, `usageDays`).
   */
  async providersAdmin(now: number, envPolicy: Policy, since: number, usageDays = PROVIDERS_ADMIN_MAX_USAGE_DAYS): Promise<ProvidersAdminView> {
    // ENG-1173 memo: key on the minute, not the millisecond: two real admin calls never share
    // a millisecond, so an exact `now`/`since` match never hits (Ash review, 28 Dec). `now` is
    // the caller's real time and still bounds the queries (rows written later in the same
    // minute, like a conversation switch, are in the window); only the cache key is bucketed.
    const bucket = Math.floor(now / PROVIDERS_ADMIN_CACHE_MS) * PROVIDERS_ADMIN_CACHE_MS;
    const days = Number.isFinite(usageDays) ? Math.max(1, Math.min(PROVIDERS_ADMIN_MAX_USAGE_DAYS, Math.trunc(usageDays))) : PROVIDERS_ADMIN_MAX_USAGE_DAYS;
    // The probe window: at most 24h ending at `now`, and bucketed to the minute for the memo
    // key (a default hours=24 call clamps to now-24h, which moves every millisecond).
    const sinceClamped = Math.max(since, now - PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS);
    const sinceKey = Math.floor(sinceClamped / PROVIDERS_ADMIN_CACHE_MS) * PROVIDERS_ADMIN_CACHE_MS;
    const policy = this.#policy(envPolicy);
    const fp = providersAdminPolicyFingerprint(policy);
    // A call in the same minute with the same clamped window, days and settings answers from
    // memory (at most a minute old).
    const memo = this.#providersAdminCache;
    if (memo && bucket === memo.at && memo.since === sinceKey && memo.usageDays === days && memo.policyFingerprint === fp) {
      return { ...memo.view };
    }
    const fromDay = Math.floor(now / DAY_MS) - (days - 1);
    // The provider and performance-routing halves depend on the policy and the minute only:
    // reuse the last minute's work when the policy is unchanged (same rule as publicSpeed).
    const minute = this.#providersAdminMinute;
    const reuse = minute && bucket === minute.at && minute.policyFingerprint === fp;
    const providers = reuse ? minute.providers : this.#providersAdmin(now, policy);
    const routingBase = reuse ? minute.routing : this.#performanceAdmin(now, policy);
    const rules = tieredSpeedRules(policy as Partial<RegistrySettingsConfig>);
    const tieredDeps = reuse ? minute.tieredDeps : { recent: this.#recentMeasures(now, rules.measureWindowMs), day: this.#performanceMeasures(now), spend: { ...providerSpend(this.ctx.storage.sql, now, this.#spendSync(now)), modelWeekUsd: modelWeekSpend(this.ctx.storage.sql, now) } };
    const view = {
      providers,
      probes: probeHistory(this.ctx.storage.sql, sinceClamped),
      usage: upstreamModelUsage(this.ctx.storage.sql, fromDay),
      routing: { ...routingBase, tiered: this.#tieredSpeedAdmin(now, policy, days, tieredDeps) },
      since: sinceClamped,
      usageDays: days,
    };
    this.#providersAdminMinute = { at: bucket, policyFingerprint: fp, providers, routing: routingBase, tieredDeps };
    this.#providersAdminCache = { at: bucket, since: sinceKey, usageDays: days, policyFingerprint: fp, view };
    return { ...view };
  }

  /** ENG-815: GET /admin/routing-shadow: the shadow selector's rules and recent logged decisions. */
  async routingShadowAdmin(now: number, policy: Policy, limit = 120): Promise<RoutingShadowAdmin> {
    const rules = selectorRules(policy as Partial<RegistrySettingsConfig>);
    const clamped = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 120;
    const rows = this.ctx.storage.sql
      .exec<{
        at: number;
        model: string;
        tier: string;
        quality: string;
        approximate: number;
        first_choice: string | null;
        backups: string;
        tiered_first_choice: string | null;
        tiered_backups: string;
        differs: number;
        reasons: string;
        candidates: string;
        recent_window_ms: number;
        baseline_window_ms: number;
      }>(
        "SELECT at, model, tier, quality, approximate, first_choice, backups, tiered_first_choice, tiered_backups, differs, reasons, candidates, recent_window_ms, baseline_window_ms FROM selector_shadow_log ORDER BY at DESC, id DESC LIMIT ?",
        clamped,
      )
      .toArray();
    const parseList = (raw: string): string[] => {
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
      } catch {
        return [];
      }
    };
    const parseUnknown = (raw: string): unknown => {
      try {
        return JSON.parse(raw);
      } catch {
        return [];
      }
    };
    const recent = rows.map((row) => ({
      at: new Date(row.at).toISOString(),
      model: row.model,
      tier: row.tier,
      quality: row.quality,
      approximate: row.approximate === 1,
      firstChoice: row.first_choice,
      backups: parseList(row.backups),
      tieredFirstChoice: row.tiered_first_choice,
      tieredBackups: parseList(row.tiered_backups),
      differs: row.differs === 1,
      reasons: parseList(row.reasons),
      candidates: parseUnknown(row.candidates),
      recentWindowMs: row.recent_window_ms,
      baselineWindowMs: row.baseline_window_ms,
    }));
    const seen = new Set<string>();
    const latest: typeof recent = [];
    for (const row of recent) {
      const key = `${row.model}|${row.tier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      latest.push(row);
    }
    const usePerAttempt = (policy as Partial<RegistrySettingsConfig>).selectorUsePerAttempt === true;
    const iso = (at: number | null | undefined): string | null => (typeof at === "number" && at > 0 ? new Date(at).toISOString() : null);
    const summary = this.ctx.storage.sql
      .exec<{ model: string; tier: string; first_choice: string | null; challenger: string | null; streak: number; switches: number; dwell_holds: number; evaluations: number; since: number; updated_at: number }>(
        "SELECT model, tier, first_choice, challenger, streak, switches, dwell_holds, evaluations, since, updated_at FROM selector_shadow_choice ORDER BY model, tier",
      )
      .toArray()
      .map((row) => ({
        model: row.model,
        tier: row.tier,
        firstChoice: row.first_choice,
        challenger: row.challenger,
        streak: row.streak,
        switches: row.switches,
        dwellHolds: row.dwell_holds,
        evaluations: row.evaluations,
        since: iso(row.since),
        updatedAt: iso(row.updated_at),
      }));
    return {
      enabled: policy.adaptiveSelectorShadow === true,
      quality: usePerAttempt ? "per_attempt" : "approximate",
      note: usePerAttempt ? PER_ATTEMPT_QUALITY_NOTE : APPROXIMATE_QUALITY_NOTE,
      rules: {
        recentWindowMs: rules.recentWindowMs,
        baselineWindowMs: rules.baselineWindowMs,
        evaluationIntervalMs: rules.evaluationIntervalMs,
        switchEvaluations: rules.switchEvaluations,
        dwellEvaluations: rules.dwellEvaluations,
        minSuccessPercent: rules.minSuccessPercent,
        minTokensPerSecond: rules.minTokensPerSecond,
        targetTokensPerSecond: rules.targetTokensPerSecond,
        priority: rules.priority,
        excludeFromFirstFree: rules.excludeFromFirstFree,
      },
      latest,
      recent,
      summary,
    };
  }

  #providersAdmin(now: number, policy: Policy): ProviderAdminView[] {
    const spend = this.#spendSync(now);
    const used = providerSpend(this.ctx.storage.sql, now, spend);
    return PROVIDERS.map((spec) => {
      const registry = spec.kind === "registry";
      const settings = registry ? providerSettings(policy as unknown as ProviderConfig, spec.id) : undefined;
      const balance = registry ? (settings?.creditUsd ?? 0) : spec.id === "openai" ? policy.openaiCreditUsd : policy.luminalCreditUsd;
      const weekly = registry ? settings?.weeklyCreditUsd : spec.id === "openai" ? policy.openaiWeeklyCreditUsd : policy.luminalWeeklyCreditUsd;
      const usedUsd = used.usedUsd[spec.id] ?? 0;
      const weeks = registry ? providerWeeks(this.ctx.storage.sql, spec.id, now) : undefined;
      const byModel = registry ? modelWeeks(this.ctx.storage.sql, spec.id, now) : undefined;
      return {
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        status: settings?.status ?? "on",
        balanceUsd: balance,
        usedUsd,
        leftUsd: Math.max(0, round(balance - usedUsd)),
        weeklyBudgetUsd: weekly ?? null,
        weekUsd: weeks ? weeks.weekUsd : spec.id === "openai" ? spend.openaiCreditWeekUsd : spend.creditWeekUsd,
        userWeekUsd: used.weekUsd[spec.id] ?? 0,
        freeWeekUsd: weeks ? weeks.freeWeekUsd : null,
        probeWeekUsd: weeks ? weeks.probeWeekUsd : null,
        probeTotalUsd: weeks ? weeks.probeTotalUsd : null,
        ...(registry && settings && byModel
          ? {
              models: providerModels(spec.id).map((model) => ({
                id: model.id,
                name: model.name,
                role: model.provider === spec.id ? ("primary" as const) : isFirstChoice(model, spec.id) ? ("first" as const) : ("backup" as const),
                on: settings.models.includes(model.id),
                weekUsd: byModel.get(model.id)?.weekUsd ?? 0,
                userWeekUsd: byModel.get(model.id)?.userWeekUsd ?? 0,
                weeklyShareUsd: modelWeeklyCap(policy as unknown as ProviderConfig, model, spec.id) ?? null,
                // The share of people it serves first (DeepSeek on Open Relay; firstChoicePercent).
                ...(isFirstChoice(model, spec.id) && !isRegistryProvider(model.provider) ? { firstChoicePercent: firstChoicePercent(policy as unknown as ProviderConfig, model, spec.id) } : {}),
              })),
            }
          : {}),
      };
    });
  }

  #spendSync(now: number): SpendSummary {
    const start = weekStart(now);
    type Row = {
      usd: number;
      tokens: number;
      requests: number;
      admin_usd: number;
      admin_tokens: number;
      admin_requests: number;
      paid_usd: number;
      paid_tokens: number;
      paid_requests: number;
      credit_usd: number;
      free_credit_usd: number;
      openai_credit_usd: number;
      openai_free_credit_usd: number;
      internal_usd: number;
      internal_credit_usd: number;
      internal_tokens: number;
      internal_requests: number;
    };
    const row = this.ctx.storage.sql.exec<Row>("SELECT * FROM spend_weeks WHERE week_start = ?", start).toArray()[0];
    const total = this.ctx.storage.sql
      .exec<{ usd: number | null; admin_usd: number | null; credit_usd: number | null; openai_credit_usd: number | null; free_usd: number | null }>(
        "SELECT SUM(usd) AS usd, SUM(admin_usd) AS admin_usd, SUM(credit_usd) AS credit_usd, SUM(openai_credit_usd) AS openai_credit_usd, SUM(usd + free_credit_usd + openai_free_credit_usd) AS free_usd FROM spend_weeks",
      )
      .toArray()[0];
    // Registry providers' free usage (provider-store.ts), this week and in total.
    const registry = this.ctx.storage.sql
      .exec<{ week: number | null; total: number | null }>("SELECT SUM(CASE WHEN week_start = ? THEN free_usd ELSE 0 END) AS week, SUM(free_usd) AS total FROM provider_credit_weeks", start)
      .toArray()[0];
    const weekFree = (row?.usd ?? 0) + (row?.free_credit_usd ?? 0) + (row?.openai_free_credit_usd ?? 0) + (registry?.week ?? 0);
    return {
      capWeekUsd: round(weekFree),
      capTotalUsd: round((total?.free_usd ?? 0) + (registry?.total ?? 0)),
      weekStart: start,
      resetsAt: weekEnd(now),
      spentUsd: round(row?.usd ?? 0),
      tokens: row?.tokens ?? 0,
      requests: row?.requests ?? 0,
      adminSpentUsd: round(row?.admin_usd ?? 0),
      adminTokens: row?.admin_tokens ?? 0,
      adminRequests: row?.admin_requests ?? 0,
      paidUsd: round(row?.paid_usd ?? 0),
      paidTokens: row?.paid_tokens ?? 0,
      paidRequests: row?.paid_requests ?? 0,
      totalSpentUsd: round(total?.usd ?? 0),
      adminTotalSpentUsd: round(total?.admin_usd ?? 0),
      creditUsedUsd: round(total?.credit_usd ?? 0),
      creditWeekUsd: round(row?.credit_usd ?? 0),
      freeCreditWeekUsd: round(row?.free_credit_usd ?? 0),
      openaiCreditUsedUsd: round(total?.openai_credit_usd ?? 0),
      openaiCreditWeekUsd: round(row?.openai_credit_usd ?? 0),
      openaiFreeCreditWeekUsd: round(row?.openai_free_credit_usd ?? 0),
      internalUsd: round(row?.internal_usd ?? 0),
      internalCreditUsd: round(row?.internal_credit_usd ?? 0),
      internalTokens: row?.internal_tokens ?? 0,
      internalRequests: row?.internal_requests ?? 0,
    };
  }

  // ─── Billing ─────────────────────────────────────────────────────────────

  /** Whether a Stripe event id was handled already (webhooks are delivered at least once). */
  // ─── dl.new accounts (paid-store.ts, docs/web-api-paid.md) ──────────────────

  /** The account an identity signs in to (a free-tier GitHub person is linked on first use). */
  async resolveIdentity(kind: IdentityKind, subject: string, now: number): Promise<number | undefined> {
    return this.ctx.storage.transactionSync(() => resolveIdentity(this.ctx.storage.sql, kind, subject, now));
  }

  /**
   * The identity's account, made now if there is none: a dl.new account (paid-store.ts
   * createPaidAccount). `created` is false when the identity already had one (a race).
   */
  async signUpPaid(input: { kind: IdentityKind; subject: string; label: string | null; email: string; githubVerifiedEmail?: string | undefined; touch?: Touch; visitorId?: string; now: number; via: "paid" | "web"; referralCode?: string }): Promise<{ account: number; created: boolean }> {
    const sql = this.ctx.storage.sql;
    const visitorId = cleanVisitorId(input.visitorId) ?? null;
    return this.ctx.storage.transactionSync(() => {
      const existing = resolveIdentity(sql, input.kind, input.subject, input.now);
      if (existing !== undefined) {
        return { account: existing, created: false };
      }
      const account = createPaidAccount(sql, { ...input, login: paidLogin, admittedVia: input.via });
      if (input.kind === "github" && input.githubVerifiedEmail) noteGithubVerifiedEmail(sql, { account, email: input.githubVerifiedEmail, now: input.now });
      // ENG-172: every account gets its invite code at creation, so /invite has a link before /v1/me.
      this.#ensureCode(account, input.kind === "github" ? (input.label ?? input.email) : `dl-${account.toString(36)}`, input.now);
      // A GitHub sign-up on an invite link (ENG-695, ENG-99): the pair, as the CLI's admit records it.
      if (input.kind === "github" && input.referralCode) this.#recordReferral(account, input.label ?? "", input.referralCode, input.now);
      // ENG-607: the sign-in's touch, on the new account.
      writeTouch(sql, account, input.touch);
      if (visitorId !== null) sql.exec("UPDATE people SET visitor_id = COALESCE(visitor_id, ?) WHERE github_id = ?", visitorId, account);
      recordFunnelEvent(sql, { id: `acct:${account}`, at: input.now, event: "account_created", account, ...(visitorId !== null ? { visitor: visitorId } : {}), props: { via: input.via } });
      return { account, created: true };
    });
  }

  /** A Google sign-in's account: its own identity, or linked now to the account that signs in with that email (paid-store.ts). */
  async resolveGoogleIdentity(input: { subject: string; email: string; now: number }): Promise<number | undefined> {
    return this.ctx.storage.transactionSync(() => resolveGoogleIdentity(this.ctx.storage.sql, input));
  }

  /** The account that already signs in with this verified address, by email code or Google (paid-store.ts). */
  async verifiedEmailAccount(email: string): Promise<number | undefined> {
    return this.ctx.storage.transactionSync(() => verifiedEmailAccount(this.ctx.storage.sql, email));
  }

  /** Whether a GitHub account was made before verified sign-up addresses were recorded (paid-store.ts). */
  async githubVerifiedEmailUnrecorded(account: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => githubVerifiedEmailUnrecorded(this.ctx.storage.sql, account));
  }

  /** ENG-1138: records, once, the GitHub primary verified email of a GitHub account made before it was recorded (paid-store.ts). */
  async noteGithubVerifiedEmail(email: string, account: number, now: number): Promise<void> {
    this.ctx.storage.transactionSync(() => noteGithubVerifiedEmail(this.ctx.storage.sql, { account, email, now }));
  }

  /** Links an identity with no account to the account that already signs in with its verified address (paid-store.ts, ENG-1138). */
  async resolveIdentityByVerifiedEmail(input: { kind: IdentityKind; subject: string; label: string | null; email: string; now: number }): Promise<number | undefined> {
    return this.ctx.storage.transactionSync(() => resolveIdentityByVerifiedEmail(this.ctx.storage.sql, input));
  }

  async linkIdentity(input: { kind: IdentityKind; subject: string; account: number; label: string | null; now: number }): Promise<"linked" | "taken"> {
    return this.ctx.storage.transactionSync(() => linkIdentity(this.ctx.storage.sql, input));
  }

  async identities(account: number): Promise<Array<{ kind: IdentityKind; subject: string; label: string | null }>> {
    return identitiesOf(this.ctx.storage.sql, account);
  }

  async emailIdentityTaken(email: string, account: number): Promise<boolean> {
    return emailIdentityTaken(this.ctx.storage.sql, email, account);
  }

  /** The contact-email change: the people row's email and the email sign-in move together. */
  async changeContactEmail(input: { account: number; email: string; now: number }): Promise<"ok" | "taken"> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const moved = replaceEmailIdentity(sql, input);
      if (moved === "taken") return moved;
      sql.exec("UPDATE people SET email = ?, email_norm = ?, email_at = ? WHERE github_id = ?", input.email.trim(), normalizeEmail(input.email), input.now, input.account);
      return "ok";
    });
  }

  async recordPaidCheckout(input: { sessionId: string; plan: PlanId; customerId: string | null; subscriptionId: string | null; email: string | null; amountCents: number; paidAt: number; termsAcceptedAt?: number | null; promo?: CheckoutPromo | null; trial?: boolean; promoEligible?: string | null; campaign?: string | null; seats?: number }): Promise<PaidCheckoutRow> {
    return recordPaidCheckout(this.ctx.storage.sql, input);
  }

  async paidCheckout(sessionId: string): Promise<PaidCheckoutRow | undefined> {
    return paidCheckout(this.ctx.storage.sql, sessionId);
  }

  async paidCheckoutBySubscription(subscriptionId: string): Promise<PaidCheckoutRow | undefined> {
    return paidCheckoutBySubscription(this.ctx.storage.sql, subscriptionId);
  }

  async unclaimedCheckoutsForEmail(email: string, now: number, claimDays: number): Promise<PaidCheckoutRow[]> {
    return unclaimedCheckoutsForEmail(this.ctx.storage.sql, email, now, claimDays);
  }

  async claimPaidCheckout(sessionId: string, account: number, now: number): Promise<"claimed" | "taken" | "missing"> {
    return this.ctx.storage.transactionSync(() => claimPaidCheckout(this.ctx.storage.sql, sessionId, account, now));
  }

  async markClaimEmail(sessionId: string, now: number): Promise<boolean> {
    return markClaimEmail(this.ctx.storage.sql, sessionId, now);
  }

  async releaseClaimEmail(sessionId: string, now: number): Promise<boolean> {
    return releaseClaimEmail(this.ctx.storage.sql, sessionId, now);
  }

  async markCheckoutExpired(sessionId: string, now: number): Promise<void> {
    markCheckoutExpired(this.ctx.storage.sql, sessionId, now);
  }

  async clearClaimEmailFailure(sessionId: string): Promise<void> {
    clearClaimEmailFailure(this.ctx.storage.sql, sessionId);
  }

  /**
   * ENG-1135: one more failed payment for each of `keys` at `at`. Each key's failures inside
   * `windowMs` plus this one are kept (capped at `limit`); a key reaching `limit` while not blocked
   * at `at` is blocked until `at + blockMs`. Returns the keys blocked by this payment.
   */
  async recordCheckoutFailure(input: { keys: string[]; at: number; windowMs: number; limit: number; blockMs: number }): Promise<string[]> {
    const blocked: string[] = [];
    for (const key of input.keys) {
      const row = checkoutFailRow(this.ctx.storage.sql, key);
      const recent = recentCheckoutFails(row, input.at, input.windowMs);
      const blockedUntilExisting = row?.blocked_until ?? 0;
      const next = [...recent, input.at].slice(-input.limit);
      const trips = next.length >= input.limit && blockedUntilExisting <= input.at;
      if (trips) blocked.push(key);
      putCheckoutFail(this.ctx.storage.sql, { key, fails: next, blockedUntil: trips ? input.at + input.blockMs : blockedUntilExisting });
    }
    pruneCheckoutFails(this.ctx.storage.sql, input.at - input.windowMs, input.at);
    return blocked;
  }

  /** ENG-1135: the first of `keys` blocked at `now` and the ms until its block ends, or undefined. */
  async checkoutBlockedUntil(keys: string[], now: number): Promise<{ key: string; retryAfterMs: number } | undefined> {
    let best: { key: string; retryAfterMs: number } | undefined;
    for (const key of keys) {
      const until = checkoutFailRow(this.ctx.storage.sql, key)?.blocked_until ?? 0;
      if (until > now && (best === undefined || until - now > best.retryAfterMs)) best = { key, retryAfterMs: until - now };
    }
    return best;
  }

  /** ENG-1135: the keys blocked from Checkout at `now` (GET /admin/paid/checkout-blocklist). */
  async checkoutBlocks(now: number): Promise<Array<{ key: string; blockedUntil: number }>> {
    return checkoutFailsBlocked(this.ctx.storage.sql, now);
  }

  // ─── ENG-1135: payment review (payment-review.ts) ─────────────────────────

  /** Writes the payment-review evidence row once per subscription; true when this call wrote it (the alert posts once). */
  async recordPaymentReview(input: { subscriptionId: string; chargeId: string | null; invoiceId: string | null; customerId: string | null; githubId: number | null; signals: string[]; hold: boolean; at: number }): Promise<boolean> {
    return putPaymentReview(this.ctx.storage.sql, input);
  }

  /** ENG-1135: binds a verdict taken before any account existed to the account that claimed it. */
  async bindPaymentReviewAccount(subscriptionId: string, githubId: number): Promise<void> {
    bindPaymentReviewAccount(this.ctx.storage.sql, subscriptionId, githubId);
  }

  async paymentReviewRow(subscriptionId: string): Promise<PaymentReviewRow | undefined> {
    return paymentReviewRow(this.ctx.storage.sql, subscriptionId);
  }

  /** ENG-1135: whether the subscription is on a payment-review hold right now (the plan grant is off). */
  async paymentReviewHeld(subscriptionId: string): Promise<boolean> {
    return reviewHeld(this.ctx.storage.sql, subscriptionId);
  }

  async paymentReviewRows(heldOnly: boolean): Promise<PaymentReviewRow[]> {
    return listPaymentReview(this.ctx.storage.sql, heldOnly);
  }

  async releasePaymentReview(subscriptionId: string, now: number): Promise<boolean> {
    return releasePaymentReview(this.ctx.storage.sql, subscriptionId, now);
  }

  async paidCheckouts(status: "unclaimed" | "claimed" | "all"): Promise<PaidCheckoutRow[]> {
    return listPaidCheckouts(this.ctx.storage.sql, status);
  }

  async firstCheckoutOf(account: number): Promise<PaidCheckoutRow | undefined> {
    return firstCheckoutOf(this.ctx.storage.sql, account);
  }

  async recordRefundRequest(input: { account: number; reason: string | null; eligible: boolean; notEligible?: string | null; now: number }): Promise<void> {
    recordRefundRequest(this.ctx.storage.sql, input);
  }

  async markRefunded(account: number, now: number): Promise<void> {
    markRefunded(this.ctx.storage.sql, account, now);
  }

  async refundRequests(): Promise<ReturnType<typeof listRefundRequests>> {
    return listRefundRequests(this.ctx.storage.sql);
  }

  /** One account's request rows in [from, to), for dl.new/usage. */
  async usageRows(account: number, from: number, to: number): Promise<UsageRow[]> {
    return usageRows(this.ctx.storage.sql, account, from, to);
  }

  /** dl.new/connect's live box: the newest rows after `after`, and the first request ever. */
  async liveRows(account: number, after: number, limit: number): Promise<{ rows: UsageRow[]; first: UsageRow | undefined }> {
    return liveRows(this.ctx.storage.sql, account, after, limit);
  }

  async billingEventSeen(id: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM billing_events WHERE id = ?", id).toArray().length > 0;
  }

  /** Marks an event handled; false when another delivery got there first. */
  async markBillingEvent(id: string, kind: string, now: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("INSERT INTO billing_events (id, kind, at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id", id, kind, now).toArray().length > 0;
  }

  /** ENG-1213: releases a claimed billing event (an EFW claim whose refund failed), so a retry can act. */
  async clearBillingEvent(id: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM billing_events WHERE id = ?", id);
  }

  /** ENG-1295: the kind recorded for a billing event id, or undefined when absent. */
  async billingEventKind(id: string): Promise<string | undefined> {
    return this.ctx.storage.sql.exec<{ kind: string }>("SELECT kind FROM billing_events WHERE id = ?", id).toArray()[0]?.kind;
  }

  /** Claims the owner's payment email for a Stripe event; false when it was already sent (or is being sent). */
  async markOwnerPaymentAlert(eventId: string, now: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("INSERT INTO owner_payment_alerts (event_id, at) VALUES (?, ?) ON CONFLICT(event_id) DO NOTHING RETURNING event_id", eventId, now).toArray().length > 0;
  }

  /** Claims the #growth post for a Stripe event; false when it was already posted (or is being posted). */
  async markGrowthPaymentNotice(eventId: string, now: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("INSERT INTO growth_payment_notices (event_id, at) VALUES (?, ?) ON CONFLICT(event_id) DO NOTHING RETURNING event_id", eventId, now).toArray().length > 0;
  }

  async mapCustomer(customerId: string, githubId: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO customers (customer_id, github_id) VALUES (?, ?) ON CONFLICT(customer_id) DO NOTHING", customerId, githubId);
  }

  async customerOwner(customerId: string): Promise<number | undefined> {
    return this.ctx.storage.sql.exec<{ github_id: number }>("SELECT github_id FROM customers WHERE customer_id = ?", customerId).toArray()[0]?.github_id;
  }

  /** A payment for the revenue numbers, once per id (a Checkout Session or an invoice). */
  /**
   * Records a payment once per id. Returns the "someone paid" alert for a new one, undefined
   * for a payment already recorded (a retried or replayed webhook).
   */
  async recordPayment(input: { id: string; githubId: number; kind: "pro" | "topup"; amountCents: number; at: number; renewal?: boolean; product?: string }): Promise<Alert | undefined> {
    const sql = this.ctx.storage.sql;
    const inserted = sql.exec(
      "INSERT INTO payments (id, github_id, kind, amount_cents, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id",
      input.id,
      input.githubId,
      input.kind,
      input.amountCents,
      input.at,
    ).toArray().length;
    if (inserted === 0) return undefined;
    const login = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", input.githubId).toArray()[0]?.login;
    const totals = sql.exec<{ payments: number; payers: number; cents: number }>("SELECT COUNT(*) AS payments, COUNT(DISTINCT github_id) AS payers, COALESCE(SUM(amount_cents), 0) AS cents FROM payments").one();
    return paymentAlert({ login, kind: input.kind, renewal: input.renewal === true, amountCents: input.amountCents, payments: totals.payments, payers: totals.payers, totalCents: totals.cents, ...(input.product ? { product: input.product } : {}) });
  }

  /**
   * Every mirrored account subscription (github_id, state, period_end, excluded): local side of the
   * Stripe subscription reconciliation (app.ts runSubscriptionReconcile). excluded (ENG-1221) marks
   * internal service accounts and throwaway @synthetic.dl.new test accounts: they are not paying
   * users, so reconcileSubscriptions ignores them on both sides.
   */
  async subscriptionMirror(): Promise<Array<{ githubId: number; state: string; periodEnd: number | null; excluded: boolean }>> {
    return this.ctx.storage.sql
      .exec<{ githubId: number; state: string; periodEnd: number | null; excluded: number }>(
        `SELECT s.github_id AS githubId, s.state AS state, s.period_end AS periodEnd,
                (EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = s.github_id)
                 OR EXISTS (SELECT 1 FROM people sp WHERE sp.github_id = s.github_id AND sp.email_norm LIKE '%@synthetic.dl.new')) AS excluded
         FROM subscriptions s`,
      )
      .toArray()
      .map((row) => ({ githubId: row.githubId, state: row.state, periodEnd: row.periodEnd, excluded: row.excluded !== 0 }));
  }

  /**
   * ENG-1003: the accounts whose mirrored subscription is past_due (the account-level mirror
   * written by mirrorSubscription), oldest id first, at most `limit`. The renewal downgrade
   * email's candidates; the Account Object is the authority on which rows are still past_due.
   */
  async pastDueAccounts(limit = 200): Promise<number[]> {
    return this.ctx.storage.sql
      .exec<{ githubId: number }>("SELECT github_id AS githubId FROM subscriptions WHERE state = 'past_due' ORDER BY github_id LIMIT ?", limit)
      .toArray()
      .map((row) => row.githubId);
  }

  /** The dashboard's copy of a Pro subscription's state; older events don't overwrite newer ones. */
  async mirrorSubscription(input: { githubId: number; state: string; periodEnd: number | null | undefined; eventAt: number }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO subscriptions (github_id, state, period_end, state_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(github_id) DO UPDATE SET state = excluded.state, period_end = COALESCE(excluded.period_end, period_end), state_at = excluded.state_at
       WHERE excluded.state_at >= subscriptions.state_at`,
      input.githubId,
      input.state,
      input.periodEnd ?? null,
      input.eventAt,
    );
  }

  // ─── Records ─────────────────────────────────────────────────────────────

  /**
   * One funnel row (funnel-events.ts), written in the same step as the action; idempotent by id.
   * ENG-988: a row for an account takes the account's stored visitor id (people.visitor_id) when
   * the caller didn't pass one, so key_created, first_request and later steps carry the same id
   * their sign-up did.
   */
  async funnelEvent(input: FunnelEventInput): Promise<boolean> {
    let filled = input;
    if (input.visitor === undefined && input.account !== undefined) {
      const visitor = this.ctx.storage.sql.exec<{ visitor_id: string | null }>("SELECT visitor_id FROM people WHERE github_id = ?", input.account).toArray()[0]?.visitor_id;
      if (visitor) filled = { ...input, visitor };
    }
    const written = recordFunnelEvent(this.ctx.storage.sql, filled);
    // Ash review: only a real insert is mirrored; a re-write that merely fills the account in
    // (cli_started) would otherwise resend the same event under a second distinct_id.
    if (written) this._forwardFunnel(input.id);
    return written;
  }

  /**
   * ENG-1231: mirrors a funnel row to PostHog, fire-and-forget (lossy class). The row is read back
   * so the event carries what was actually stored (account/visitor filled by funnelEvent, a
   * later claim's update). Never awaited by the caller's request: handed to the DO's background
   * hook when the runtime has one, and every failure is swallowed — a lost analytics event is
   * fine, a slow or failed send must never touch a sign-in, a payment or a request.
   *
   * Plain method (no `#`): the test harness instantiates this class without the Workers runtime,
   * and a JS native private method is not reachable from the prototype there. Prefix `_` marks
   * it internal — only funnelEvent/funnelEventOnce call it.
   */
  _forwardFunnel(id: string): void {
    const token = this.#posthogToken ?? (typeof (this.env as { POSTHOG_TOKEN?: unknown } | undefined)?.POSTHOG_TOKEN === "string" ? String((this.env as { POSTHOG_TOKEN?: unknown }).POSTHOG_TOKEN) : undefined);
    if (!token) return;
    try {
      const row = this.ctx.storage.sql.exec<{ id: string; at: number; event: string; account: number | null; install: string | null; visitor: string | null; props: string | null }>("SELECT id, at, event, account, install, visitor, props FROM funnel_events WHERE id = ?", id).toArray()[0];
      if (!row) return;
      let props: Record<string, unknown> | null = null;
      if (row.props) { try { const parsed = JSON.parse(row.props) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) props = parsed as Record<string, unknown>; } catch { props = null; } }
      const captures = capturesForRow({ id: row.id, at: row.at, event: row.event, account: row.account, install: row.install, visitor: row.visitor, props });
      if (captures.length === 0) return;
      const work = Promise.allSettled(captures.map((event) => sendCapture(token, event))).then(() => undefined);
      const background = (this.ctx as unknown as { waitUntil?: (task: Promise<unknown>) => void }).waitUntil; // portable-exception: DO background hook, guarded; lossy analytics
      if (typeof background === "function") background.call(this.ctx, work);
      else void work.catch(() => undefined);
    } catch {
      // Analytics only: never let the mirror fail the funnel write.
    }
  }

  /**
   * ENG-1231: one page of funnel rows after the (at, rowid) cursor, oldest first, for the one-off
   * PostHog backfill (GET /admin/funnel/rows, admin only). Read-only.
   */
  async funnelRowsForBackfill(after: { afterAt?: number; afterRowid?: number }, limit = 500): Promise<FunnelBackfillRow[]> {
    return readBackfillRows(this.ctx.storage.sql, after, Math.max(1, Math.min(1000, Math.floor(limit))));
  }

  /** Whether an invite line was shown to this account on `surface` at or after `since` (Unix ms); the CLI's weekly throttle (ENG-479). */
  async inviteShownSince(githubId: number, since: number, surface: "cli" | "usage"): Promise<boolean> {
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM funnel_events WHERE event = 'invite_shown' AND account = ? AND at >= ? AND json_extract(props, '$.surface') = ? LIMIT 1",
      githubId, since, surface,
    ).toArray().length > 0;
  }

  /** Whether the person made any request at or after `since` (Unix ms): the invite line follows a session that did work. */
  async requestedSince(githubId: number, since: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM requests WHERE github_id = ? AND at >= ? LIMIT 1", githubId, since).toArray().length > 0;
  }

  /**
   * One funnel row per event and account, ever (ENG-478): writes only when no row for that event
   * and account exists yet. For a step that is a fact about the person, not a count of actions.
   */
  async funnelEventOnce(input: FunnelEventInput): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (input.account !== undefined) {
      const seen = sql.exec("SELECT 1 FROM funnel_events WHERE event = ? AND account = ? LIMIT 1", input.event, input.account).toArray().length > 0;
      if (seen) return false;
    }
    const written = recordFunnelEvent(sql, input);
    if (written) this._forwardFunnel(input.id);
    return written;
  }

  /**
   * ENG-889: writes the account onto every funnel row of one install id (install_finished,
   * cli_started) that has none yet; an existing account is never replaced. Analytics only.
   */
  async linkInstall(install: string, account: number): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE funnel_events SET account = ? WHERE install = ? AND account IS NULL", account, install);
  }

  /** GET /admin/funnel: per-event counts, the accounts created in the window, the terminal funnel and the joined report (ENG-988). */
  async funnelReport(since: number, until: number, excludeAccounts?: readonly number[], excludeLogins?: readonly string[]): Promise<ReturnType<typeof readFunnelReport>> {
    return readFunnelReport(this.ctx.storage.sql, { since, until, ...(excludeAccounts ? { excludeAccounts } : {}), ...(excludeLogins ? { excludeLogins } : {}) });
  }

  /** GET /admin/funnel/trace: every funnel row of one visitor id (or account), oldest first (ENG-988). */
  async funnelTrace(input: { visitor?: string; account?: number; limit?: number }): Promise<FunnelTrace> {
    return readTraceRows(this.ctx.storage.sql, input);
  }

  /** ENG-771: per-arm outcome counts for experiments A1 and R1 (assigned-account cohorts; counts only). */
  async experimentOutcomes(input: { now: number; nudgeStartsAt: number }): Promise<ExperimentOutcomes> {
    return experimentOutcomesReport(this.ctx.storage.sql, input);
  }

  /** ENG-720: the live business dashboard's funnel counts for today, 7 and 28 days (live-stats.ts). */
  async liveFunnel(input: { now: number } & LiveExclusions): Promise<LiveFunnelStats> {
    return liveFunnelStats(this.ctx.storage.sql, input);
  }

  /** ENG-720: the live business dashboard's referral counts for the last 28 days (live-stats.ts). */
  async liveReferrals(input: { now: number; from?: number; to?: number } & LiveExclusions): Promise<LiveReferrals> {
    return liveReferralStats(this.ctx.storage.sql, input);
  }

  /** ENG-737: funnel totals and per-bucket sign-ups/paid for a selected range (live-stats.ts). */
  async liveRange(input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions): Promise<LiveRangeStats> {
    return liveRangeStats(this.ctx.storage.sql, input);
  }

  /** ENG-738: DAU / WAU / MAU per UTC day for a selected range (live-stats.ts). */
  async liveActivity(input: { from: number; to: number } & LiveExclusions): Promise<LiveActivityStats> {
    return liveActivityStats(this.ctx.storage.sql, input);
  }

  /** ENG-738: weekly sign-up cohort retention for a selected range (live-stats.ts). */
  async liveCohorts(input: { from: number; to: number; now: number } & LiveExclusions): Promise<LiveCohortStats> {
    return liveCohortStats(this.ctx.storage.sql, input);
  }

  /** ENG-739: token burn per bucket, model and provider for a selected range (live-stats.ts). */
  async liveBurn(input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions): Promise<LiveBurnStats> {
    return liveBurnStats(this.ctx.storage.sql, input);
  }

  /** ENG-739: cache share per bucket, model and provider for a selected range (live-stats.ts). */
  async liveCache(input: { from: number; to: number; bucket: LiveBucket } & LiveExclusions): Promise<LiveCacheStats> {
    return liveCacheStats(this.ctx.storage.sql, input);
  }

  /**
   * ENG-1227 (Ash, 30 Dec): usage_day for ONE UTC day, as one indexed read of that day's
   * person_daily rows (`WHERE day = ?`; day is the primary key's first column). Called by the
   * 00:10 UTC tick for yesterday only, claimed once per day (claim() in the same transaction so
   * two ticks can never double-enqueue; duplicate enqueue is a no-op on the uuid anyway).
   * Admins (is_admin) are internal; internal_accounts and synthetic-new-user-* logins are marked
   * internal/test. ONE event per account per UTC day (ENG-1290): person_daily is keyed
   * (day, github_id, is_admin), so an internal account can hold both an is_admin=0 and an
   * is_admin=1 row for the same day; the two rows are summed into the account's single event, so
   * they never collide on the outbox uuid `day:<acct>:<date>` (a second INSERT would be dropped).
   * Returns the number of accounts enqueued, or -1 when not due / already run.
   */
  usageDayEnqueue(dayNumber: number, claim = true): number {
    const sql = this.ctx.storage.sql;
    const claimKey = "usage_day_run";
    if (claim) {
      const current = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", claimKey).toArray()[0];
      if (current && Number(current.value) === dayNumber) return -1;
    }
    const summary = this.#enqueueUsageDay(dayNumber, false);
    if (claim) sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", claimKey, String(dayNumber));
    if (summary.accounts > 0) this.#armAnalyticsAlarm();
    return summary.accounts;
  }

  /**
   * ENG-1288/ENG-1292: one-off backfill of `usage_day` for ONE closed UTC day up to and
   * including the scheduled job's first day (USAGE_DAY_SCHEDULED_FROM_DAY = 2027-01-01). Same
   * rows, builder and deterministic uuid (`day:<acct>:<date>`) as usageDayEnqueue — one event
   * per account per day, with that account's person_daily rows (is_admin=0 and is_admin=1)
   * summed so both never collide on the uuid (ENG-1290) — with `historical_migration: true` in
   * the props; never reads or writes the `usage_day_run` claim. A backfill run re-emits rows
   * whose props/ts changed (reemit) and leaves unchanged rows alone, so re-runs are idempotent.
   * Server-side <=1 request/s (one indexed person_daily day read + one indexed request_finance
   * day scan, like the daily job). Refuses (without enqueuing) a day whose request_finance rows
   * are fewer than its person_daily requests: the cost fields would silently read as zero.
   * Returns per-day counts and sums for reconciliation.
   */
  usageDayBackfill(dayNumber: number, now: number): UsageDayBackfillResult {
    const gate = this.#usageDayBackfillGate(dayNumber, now);
    if (!gate.ok) return gate;
    const summary = this.#enqueueUsageDay(dayNumber, true);
    if (summary.accounts > 0) this.#armAnalyticsAlarm();
    return { ok: true, ...summary, personRows: gate.personRows, personRequests: gate.personRequests, financeRows: gate.financeRows };
  }

  /**
   * ENG-1292: one-off backfill of the companion `usage_day_cost` events (outbox source day_cost)
   * for ONE closed UTC day up to and including 2027-01-01: one event per account that has a
   * usage_day event that day, with the corrected cost_list_nano / cost_billed_nano /
   * cost_credit_nano (the same formulas as #enqueueUsageDay) and no requests/tokens. Deterministic
   * uuid UUIDv5("day_cost:<acct>:<date>"), INSERT OR IGNORE (a re-run changes nothing), with
   * historical_migration: true. Shares the usage_day backfill's range, closed-day, cost-coverage
   * and <=1 request/s checks. Returns per-day counts and sums.
   */
  usageDayCostBackfill(dayNumber: number, now: number): UsageDayCostBackfillResult {
    const gate = this.#usageDayBackfillGate(dayNumber, now);
    if (!gate.ok) return gate;
    const sql = this.ctx.storage.sql;
    const date = utcDayString(dayNumber);
    const costs = this.#usageDayCosts(dayNumber);
    const rows = sql
      .exec<{ github_id: number; is_admin: number; requests: number; charged_tokens: number }>(
        "SELECT github_id, is_admin, requests, charged_tokens FROM person_daily WHERE day = ?",
        dayNumber,
      )
      .toArray();
    // One aggregate per github_id, exactly like #enqueueUsageDay: the day's is_admin=0 and
    // is_admin=1 rows are summed into the account's single event (admin = any row is_admin != 0).
    const aggregates = new Map<number, { admin: boolean }>();
    for (const row of rows) {
      if ((row.requests ?? 0) <= 0 && (row.charged_tokens ?? 0) <= 0) continue;
      const aggregate = aggregates.get(row.github_id) ?? { admin: false };
      aggregate.admin = aggregate.admin || row.is_admin !== 0;
      aggregates.set(row.github_id, aggregate);
    }
    const summary: UsageDayCostSummary = { day: date, accounts: 0, enqueued: 0, costListNano: 0, costBilledNano: 0, costCreditNano: 0 };
    for (const [githubId, aggregate] of aggregates) {
      const accountId = accountIdOf(githubId);
      let accountType: AccountType = aggregate.admin ? "internal" : "real";
      if (accountType === "real") {
        try {
          const person = sql
            .exec<{ login: string; internal_name: string | null }>(
              "SELECT p.login AS login, i.name AS internal_name FROM people p LEFT JOIN internal_accounts i ON i.account = p.github_id WHERE p.github_id = ?",
              githubId,
            )
            .toArray()[0];
          if (person && person.internal_name !== null) accountType = "internal";
          else if (person && person.login.startsWith("synthetic-new-user-")) accountType = "test";
        } catch {
          // people/internal_accounts missing: keep real
        }
      }
      const accountCosts = costs.get(githubId) ?? { billedUsd: 0, listUsd: 0, creditUsd: 0 };
      const event = usageDayCostAnalyticsEvent({
        accountId,
        accountType,
        day: date,
        costBilledUsd: accountCosts.billedUsd,
        costListUsd: accountCosts.listUsd,
        costCreditUsd: accountCosts.creditUsd,
      });
      const props = { ...event.props, historical_migration: true };
      // recordId is the bare record id: the outbox hashes UUIDv5("day_cost:<acct>:<date>") (ENG-1226).
      const result = enqueueAnalyticsOutbox(sql, {
        source: "day_cost",
        event: event.event,
        distinctId: event.distinctId,
        tsMs: event.tsMs,
        props,
        recordId: usageDayCostAnalyticsRecordId(accountId, date),
      });
      summary.accounts += 1;
      if (result.inserted) summary.enqueued += 1;
      summary.costListNano += Number(event.props.cost_list_nano ?? 0);
      summary.costBilledNano += Number(event.props.cost_billed_nano ?? 0);
      summary.costCreditNano += Number(event.props.cost_credit_nano ?? 0);
    }
    if (summary.enqueued > 0) this.#armAnalyticsAlarm();
    return { ok: true, ...summary, personRows: gate.personRows, personRequests: gate.personRequests, financeRows: gate.financeRows };
  }

  /**
   * ENG-1288/ENG-1292: shared validation for the usage_day and usage_day_cost backfills: day
   * range up to USAGE_DAY_SCHEDULED_FROM_DAY, closed day, <=1 request/s, and the cost-coverage
   * check (refuses a day whose request_finance rows are fewer than its person_daily requests).
   */
  #usageDayBackfillGate(
    dayNumber: number,
    now: number,
  ):
    | { ok: true; personRows: number; personRequests: number; financeRows: number }
    | { ok: false; error: "day_out_of_range" | "day_not_closed" }
    | { ok: false; error: "rate_limited"; retryAfterMs: number }
    | { ok: false; error: "cost_coverage_missing"; day: string; personRows: number; personRequests: number; financeRows: number } {
    if (!Number.isSafeInteger(dayNumber) || dayNumber <= 0 || dayNumber > USAGE_DAY_SCHEDULED_FROM_DAY) return { ok: false, error: "day_out_of_range" };
    if (dayNumber >= Math.floor(now / DAY_MS)) return { ok: false, error: "day_not_closed" };
    if (this.#usageDayBackfillLastAt > 0 && now - this.#usageDayBackfillLastAt < USAGE_DAY_BACKFILL_MIN_INTERVAL_MS) {
      return { ok: false, error: "rate_limited", retryAfterMs: USAGE_DAY_BACKFILL_MIN_INTERVAL_MS - (now - this.#usageDayBackfillLastAt) };
    }
    this.#usageDayBackfillLastAt = now;
    const sql = this.ctx.storage.sql;
    const msOfDay = dayNumber * DAY_MS;
    const person = sql.exec<{ rows: number; requests: number }>(
      "SELECT COUNT(*) AS rows, COALESCE(SUM(requests), 0) AS requests FROM person_daily WHERE day = ?",
      dayNumber,
    ).toArray()[0] ?? { rows: 0, requests: 0 };
    const financeRows = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM request_finance WHERE at >= ? AND at < ?", msOfDay, msOfDay + DAY_MS).toArray()[0]?.n ?? 0;
    if (person.rows > 0 && financeRows < person.requests) {
      return { ok: false, error: "cost_coverage_missing", day: utcDayString(dayNumber), personRows: person.rows, personRequests: person.requests, financeRows };
    }
    return { ok: true, personRows: person.rows, personRequests: person.requests, financeRows };
  }

  /**
   * ENG-1227/ENG-1292: per-account day cost from one day of request_finance (indexed by at).
   * billed = supplier ledger figure (OpenRouter cash; every other provider its recorded supplier
   * credit); credit = the supplier cost paid from provider credits (non-OpenRouter
   * supplier_credit_usd); list = provider list rates before invoiced discounts
   * (providerListPrices), the same formula as the request event's cost_list_nano. Keyed by
   * account id ONLY: both is_admin variants belong to the account's one event.
   */
  #usageDayCosts(dayNumber: number): Map<number, { billedUsd: number; listUsd: number; creditUsd: number }> {
    const sql = this.ctx.storage.sql;
    const msOfDay = dayNumber * DAY_MS;
    const costByAccount = new Map<number, { billedUsd: number; listUsd: number; creditUsd: number }>();
    for (const r of sql
      .exec<{ account_id: number; model: string; provider: string; prompt_tokens: number; cached_tokens: number; completion_tokens: number; cash_usd: number | null; credit_usd: number | null }>(
        `SELECT account_id, model, provider, prompt_tokens, cached_tokens, completion_tokens, supplier_cash_usd AS cash_usd, supplier_credit_usd AS credit_usd
         FROM request_finance WHERE at >= ? AND at < ?`,
        msOfDay,
        msOfDay + DAY_MS,
      )
      .toArray()) {
      const entry = costByAccount.get(r.account_id) ?? { billedUsd: 0, listUsd: 0, creditUsd: 0 };
      if (r.provider === "openrouter") {
        // OpenRouter is a cash provider: supplier_cash_usd is the billed cost; any
        // supplier_credit_usd on the row is the provider-reported figure, not provider credit.
        entry.billedUsd += r.cash_usd ?? 0;
      } else {
        const credit = r.credit_usd ?? 0;
        entry.billedUsd += credit;
        entry.creditUsd += credit;
      }
      const model = modelById(r.model);
      entry.listUsd += model
        ? costAtPrices(
            { promptTokens: r.prompt_tokens, cachedTokens: r.cached_tokens, completionTokens: r.completion_tokens, costUsd: undefined },
            providerListPrices(model, r.provider as Provider),
          )
        : 0;
      costByAccount.set(r.account_id, entry);
    }
    return costByAccount;
  }

  /**
   * ENG-1227/ENG-1290: the usage_day events for ONE UTC day. ONE event per account per day:
   * person_daily is keyed (day, github_id, is_admin), so an internal account can hold both an
   * is_admin=0 and an is_admin=1 row for the same UTC day. Building one event per ROW made both
   * rows hash to the same outbox uuid `day:<acct>:<date>`, so the second INSERT was silently
   * ignored and its tokens/requests never reached PostHog. The day's rows for one github_id are
   * therefore summed into a single aggregate (admin = any row has is_admin != 0) and the
   * request_finance costs are keyed by account id only, summing both is_admin variants.
   */
  #enqueueUsageDay(dayNumber: number, backfill: boolean): UsageDayEnqueueSummary {
    const sql = this.ctx.storage.sql;
    const date = utcDayString(dayNumber);
    const costByAccount = this.#usageDayCosts(dayNumber);
    const rows = sql
      .exec<{ github_id: number; is_admin: number; requests: number; prompt_tokens: number; cached_tokens: number; completion_tokens: number; charged_tokens: number; errors: number }>(
        `SELECT github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, errors
         FROM person_daily WHERE day = ?`,
        dayNumber,
      )
      .toArray();
    // One aggregate per github_id: the day's is_admin=0 and is_admin=1 rows are summed, so the
    // account gets exactly one event (and one uuid) per day.
    const aggregates = new Map<
      number,
      { admin: boolean; requests: number; errors: number; promptTokens: number; cachedTokens: number; completionTokens: number; chargedTokens: number }
    >();
    for (const row of rows) {
      if ((row.requests ?? 0) <= 0 && (row.charged_tokens ?? 0) <= 0) continue;
      const aggregate = aggregates.get(row.github_id) ?? { admin: false, requests: 0, errors: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, chargedTokens: 0 };
      aggregate.admin = aggregate.admin || row.is_admin !== 0;
      aggregate.requests += row.requests ?? 0;
      aggregate.errors += row.errors ?? 0;
      aggregate.promptTokens += row.prompt_tokens ?? 0;
      aggregate.cachedTokens += row.cached_tokens ?? 0;
      aggregate.completionTokens += row.completion_tokens ?? 0;
      aggregate.chargedTokens += row.charged_tokens ?? 0;
      aggregates.set(row.github_id, aggregate);
    }
    const summary: UsageDayEnqueueSummary = { day: date, accounts: 0, enqueued: 0, requests: 0, tokensReal: 0, tokensCounted: 0, costListNano: 0, costBilledNano: 0, costCreditNano: 0 };
    for (const [githubId, aggregate] of aggregates) {
      const accountId = accountIdOf(githubId);
      let accountType: AccountType = aggregate.admin ? "internal" : "real";
      if (accountType === "real") {
        try {
          const person = sql
            .exec<{ login: string; internal_name: string | null }>(
              "SELECT p.login AS login, i.name AS internal_name FROM people p LEFT JOIN internal_accounts i ON i.account = p.github_id WHERE p.github_id = ?",
              githubId,
            )
            .toArray()[0];
          if (person && person.internal_name !== null) accountType = "internal";
          else if (person && person.login.startsWith("synthetic-new-user-")) accountType = "test";
        } catch {
          // people/internal_accounts missing: keep real
        }
      }
      const costs = costByAccount.get(githubId) ?? { billedUsd: 0, listUsd: 0, creditUsd: 0 };
      const eventName = usageDayAnalyticsEvent({
        accountId,
        accountType,
        day: date,
        requests: aggregate.requests,
        errors: aggregate.errors,
        promptTokens: aggregate.promptTokens,
        cachedTokens: aggregate.cachedTokens,
        completionTokens: aggregate.completionTokens,
        countedTokens: aggregate.chargedTokens,
        costBilledUsd: costs.billedUsd,
        costListUsd: costs.listUsd,
        costCreditUsd: costs.creditUsd,
        planTier: null,
        byModel: [],
      });
      const props = backfill ? { ...eventName.props, historical_migration: true } : eventName.props;
      const tsMs = backfill ? usageDayReemitTsMs(date, eventName.tsMs) : eventName.tsMs;
      // recordId is the bare record id: the outbox hashes UUIDv5("day:<acct>:<date>") (ENG-1226).
      const result = enqueueAnalyticsOutbox(sql, { source: "day", event: eventName.event, distinctId: eventName.distinctId, tsMs, props, recordId: usageDayAnalyticsRecordId(accountId, date), reemit: backfill });
      summary.accounts += 1; // one per account (distinct github_id), i.e. one per event
      if (result.inserted) summary.enqueued += 1;
      summary.requests += Number(eventName.props.requests ?? 0);
      summary.tokensReal += Number(eventName.props.tokens_real ?? 0);
      summary.tokensCounted += Number(eventName.props.tokens_counted ?? 0);
      summary.costListNano += Number(eventName.props.cost_list_nano ?? 0);
      summary.costBilledNano += Number(eventName.props.cost_billed_nano ?? 0);
      summary.costCreditNano += Number(eventName.props.cost_credit_nano ?? 0);
    }
    return summary;
  }

  /**
   * ENG-1226: arms the outbox drain alarm from the hot request/usage_day path. The DO RPC
   * analyticsEnqueue does this for stripe/fraud; rows inserted with the pure enqueue function
   * (recordRequest, usageDayEnqueue) did not arm it, so after a drain emptied the queue the alarm
   * stopped and rows waited for the 10-minute cron. In-memory throttle: one getAlarm() per 30s
   * per isolate, never awaited (the alarm only ever drains; a missed arm costs one cron tick).
   */
  #armAnalyticsAlarm(): void {
    const now = Date.now();
    if (now - this.#analyticsAlarmCheckAt < ANALYTICS_ALARM_MS) return;
    this.#analyticsAlarmCheckAt = now;
    // Deferred to a microtask: recordRequest calls this inside its transactionSync callback, and
    // storage calls must not run while that synchronous transaction is open.
    void Promise.resolve()
      .then(() => this.ctx.storage.getAlarm())
      .then((alarm) => (alarm === null ? this.ctx.storage.setAlarm(now + ANALYTICS_ALARM_MS) : undefined))
      .catch(() => undefined);
  }

  /**
   * ENG-1227: the `request` analytics event for one request row, enqueued in the caller's
   * transaction. account_type: internal service accounts (the ADMIN flag here, or
   * internal_accounts), test accounts (people.login 'synthetic-new-user-*'), else real.
   * credit_funded: the request drew on prepaid provider credit/top-up, not a plan allowance.
   * error_code: null on ok; the upstream HTTP status on another provider's refusal
   * (upstream_<status>), else the status (stream_error, abandoned, upstream_error).
   * Never throws: analytics must not fail a settle.
   */
  #enqueueRequestAnalytics(requestId: number, record: RequestRecord, financeProvider: string, financeCredit: number | null): void {
    try {
      const sql = this.ctx.storage.sql;
      const accountId = accountIdOf(record.githubId);
      let accountType: AccountType = record.isAdmin === true ? "internal" : "real";
      if (accountType === "real") {
        try {
          const person = sql
            .exec<{ login: string; internal_name: string | null }>(
              "SELECT p.login AS login, i.name AS internal_name FROM people p LEFT JOIN internal_accounts i ON i.account = p.github_id WHERE p.github_id = ?",
              record.githubId,
            )
            .toArray()[0];
          if (person && person.internal_name !== null) accountType = "internal";
          else if (person && person.login.startsWith("synthetic-new-user-")) accountType = "test";
        } catch {
          // tables missing in this context: keep real.
        }
      }
      const status = typeof record.upstreamStatus === "number" ? record.upstreamStatus : null;
      const errorCode =
        record.status === "ok"
          ? null
          : record.status === "upstream_error"
            ? status !== null
              ? `upstream_${status}`
              : "upstream_error"
            : record.status;
      const model = modelById(record.model);
      const prompt = Math.max(0, Math.floor(record.promptTokens));
      const cached = Math.max(0, Math.min(Math.floor(record.cachedTokens), prompt));
      const completion = Math.max(0, Math.floor(record.completionTokens));
      const listUsd = model
        ? costAtPrices({ promptTokens: prompt, cachedTokens: cached, completionTokens: completion, costUsd: undefined }, providerListPrices(model, financeProvider as Provider))
        : 0;
      const eventName = requestAnalyticsEvent({
        at: record.at,
        accountId,
        accountType,
        model: record.model,
        provider: financeProvider,
        planTier: record.planTier ?? (record.paid === true ? "paid" : "free"),
        speedTier: record.speedTier ?? (record.isAdmin === true ? "internal" : record.paid === true ? "paid" : "free"),
        agent: record.agent ?? (record.harness ? record.harness.replace(/^tool:/, "") : "autopilot"),
        status: record.status,
        errorCode,
        promptTokens: prompt,
        cachedTokens: cached,
        completionTokens: completion,
        countedTokens: record.chargedTokens,
        supplierUsd: financeProvider === "openrouter" ? record.costUsd : (financeCredit ?? 0),
        listUsd,
        upstreamStatus: status,
        creditFunded: record.paid !== true && financeCredit !== null && financeCredit > 0,
        latencyMs: record.latencyMs,
        ttftMs: record.ttftMs ?? null,
      });
      // recordId is the bare request row id: the outbox hashes UUIDv5("req:<request id>") (ENG-1226).
      const enqueued = enqueueAnalyticsOutbox(sql, { source: "req", event: eventName.event, distinctId: eventName.distinctId, tsMs: eventName.tsMs, props: eventName.props, recordId: requestAnalyticsRecordId(requestId) });
      // Arm the drain alarm: without it a drained queue leaves new rows waiting for the 10-min cron.
      if (enqueued.inserted) this.#armAnalyticsAlarm();
    } catch {
      // analytics must never fail a settle.
    }
  }

  /** ENG-737: earliest timestamp on record across funnel events and admitted people, or null. */
  async liveEarliest(): Promise<number | null> {
    let earliest: number | null = null;
    const consider = (value: unknown) => {
      if (typeof value === "number" && Number.isFinite(value) && (earliest === null || value < earliest)) earliest = value;
    };
    for (const query of ["SELECT MIN(at) AS at FROM funnel_events", "SELECT MIN(admitted_at) AS at FROM people"]) {
      try {
        const row = this.ctx.storage.sql.exec<{ at: number | null }>(query).toArray()[0];
        consider(row?.at);
      } catch {
        // A missing table contributes no timestamp.
      }
    }
    return earliest;
  }

  /** GET /admin/funnel/refused: the free_refused rows in the window, by GitHub id and gate (ENG-561). */
  async refusalRows(window: { since: number; until: number; account?: number }, limit?: number): Promise<FunnelRefusalRow[]> {
    return readRefusalRows(this.ctx.storage.sql, window, limit);
  }

  /** GET /admin/funnel/checkout: the page's checkout_clicked/checkout_redirected rows in the window. */
  async checkoutRows(window: { since: number; until: number }, limit?: number): Promise<FunnelCheckoutRow[]> {
    return readCheckoutRows(this.ctx.storage.sql, window, limit);
  }

  /** GET /admin/funnel/checkout: Checkout sessions in the window, each with whether its tab redirected. */
  async checkoutSessions(window: { since: number; until: number }, limit?: number): Promise<FunnelCheckoutSession[]> {
    return readCheckoutSessions(this.ctx.storage.sql, window, limit);
  }

  /** GET /admin/funnel/copies: the install_copied rows in the window, by the copy button's method. */
  async copyMethods(since: number, until: number): Promise<CopyMethodCounts> {
    const rows = this.ctx.storage.sql.exec<{ props: string | null }>("SELECT props FROM funnel_events WHERE event = 'install_copied' AND at >= ? AND at <= ?", since, until).toArray();
    return countCopyMethods(rows);
  }

  /** ENG-980: GET /admin/funnel/free-capacity-full: the free_capacity_full refusals by UTC day, oldest first. */
  async freeCapacityFullByDay(days: number, now: number): Promise<ReturnType<typeof readFreeCapacityFullByDay>> {
    return readFreeCapacityFullByDay(this.ctx.storage.sql, { days, now });
  }

  /**
   * Logs one request. With the effective settings (`policy`), also returns the alerts it
   * triggered: free spend crossing a threshold of either cap, the host's failure rate over
   * the last hour passing 20%, and credit/spend milestones. Each is marked sent here.
   * The optional legacy `serving` argument is retained for rolling RPC compatibility.
   */
  async recordRequest(record: RequestRecord, policy?: Policy, serving?: ServingContext): Promise<Alert[]> {
    const alerts: Alert[] = [];
    const outcome: UpstreamOutcome = record.upstreamOutcome ?? (record.upstreamError ? "error" : "ok");
    this.ctx.storage.transactionSync(() => {
      // A repeated settlement (account.settle logs the record on every path) must not double-count
      // the request: the second call carries no charge and no provider attempt, and the first call
      // already wrote the same request row. Match on the request identity only: the estimate path
      // writes estimated tokens on the first settle and 0/0/0 on the repeat.
      if (
        record.providerAttempt === undefined &&
        record.chargedTokens === 0 &&
        record.costUsd === 0 &&
        (this.ctx.storage.sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM requests
              WHERE github_id = ? AND at = ? AND model = ? AND upstream = ? AND status = ?`,
            record.githubId,
            record.at,
            record.model,
            record.upstream ?? "openrouter",
            record.status,
          )
          .toArray()[0]?.n ?? 0) > 0
      ) {
        return;
      }
      if (record.trustSession && !record.isAdmin && record.status !== "upstream_error") noteTrustSession(this.ctx.storage.sql, record.githubId, record.trustSession, record.at);
      const insertedRequest = this.ctx.storage.sql.exec<{ id: number }>(
        `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, paid,
                               upstream, credit_usd, ttfb_ms, ttft_ms, upstream_error, upstream_outcome, via_key, harness, session_key, failover, upstream_id, upstream_status, asked_model,
                               received_at_ms, settle_at_ms, stream_end_at_ms, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms, speed_tier, cache_signal, key_id, plan_tier, disconnect_stage, disconnect_elapsed_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
        record.githubId,
        record.isAdmin ? 1 : 0,
        record.at,
        record.model,
        record.promptTokens,
        record.completionTokens,
        record.cachedTokens,
        record.chargedTokens,
        record.costUsd,
        record.status,
        record.latencyMs,
        record.paid ? 1 : 0,
        record.upstream ?? "openrouter",
        record.creditUsd ?? 0,
        record.ttfbMs ?? null,
        record.ttftMs ?? null,
        record.upstreamError ? 1 : 0,
        outcome,
        record.viaKey ? 1 : 0,
        record.harness ?? null,
        record.sessionKey ?? null,
        record.failover ? 1 : 0,
        record.upstreamId ?? null,
        record.upstreamStatus ?? null,
        record.askedModel ?? null,
        record.receivedAtMs ?? null,
        record.settleAtMs ?? null,
        record.streamEndAtMs ?? null,
        record.attemptIndex ?? null,
        record.attemptStartMs ?? null,
        record.headersMs ?? null,
        record.firstContentMs ?? null,
        record.lastContentMs ?? null,
        record.attemptEndMs ?? null,
        record.speedTier ?? null,
        record.cacheSignal ?? null,
        record.keyId ?? null,
        record.planTier ?? null,
        record.disconnectStage ?? null,
        record.disconnectElapsedMs ?? null,
      ).toArray()[0];
      // Ash review: an explicit guard, so a missing id fails loudly instead of becoming `undefined`.
      if (!insertedRequest || typeof insertedRequest.id !== "number") throw new Error("requests insert returned no id");
      const requestId = insertedRequest.id;
      // ENG-815 cache-aware routing: keep the conversation on the provider that last served it.
      if (record.conversation) this.#recordConversationServe(record.conversation, record.at);
      // ENG-902: content-free financial detail, kept beyond the raw log's pruning. INSERT OR IGNORE
      // on the request id makes a replayed insert safe (no double count).
      const financeProvider = record.upstream ?? "openrouter";
      const financeCredit = typeof record.creditUsd === "number" ? record.creditUsd : null;
      const financeProvenance = financeProvider === "openrouter" ? "openrouter_cash" : financeCredit !== null ? "recorded_credit" : "unrecorded";
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO request_finance (id, at, account_id, is_admin, model, provider, status, upstream_outcome, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, charged_usd, supplier_cash_usd, supplier_credit_usd, currency, rate_provenance, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        requestId,
        record.at,
        record.githubId,
        record.isAdmin ? 1 : 0,
        record.model,
        financeProvider,
        record.status,
        outcome,
        Math.max(0, record.promptTokens),
        Math.max(0, Math.min(record.cachedTokens, record.promptTokens)),
        Math.max(0, record.completionTokens),
        record.chargedTokens,
        record.costUsd,
        financeProvider === "openrouter" ? record.costUsd : null,
        financeCredit,
        "USD",
        financeProvenance,
        1,
      );
      // ENG-1227: the analytics `request` event, one outbox row per request, written in the same
      // transaction as the request row (ENG-1226 outbox). No network here; the outbox drain ships it.
      this.#enqueueRequestAnalytics(requestId, record, financeProvider, financeCredit);
      // ENG-514: one row per provider attempt, in the same transaction as its request record.
      if (record.providerAttempt) recordProviderAttempt(this.ctx.storage.sql, record.providerAttempt);
      // ENG-1148: per-account supplier cost per UTC day, kept SUPPLIER_COST_KEEP_DAYS days past the
      // raw log's pruning. The same supplier figure the Free pool and customerSupplierCost sum:
      // OpenRouter cash for OpenRouter, else requests.credit_usd. The attempt ledger's actual_usd
      // is kept beside it.
      recordSupplierCostDaily(this.ctx.storage.sql, {
        at: record.at,
        githubId: record.githubId,
        isAdmin: record.isAdmin === true,
        upstream: financeProvider,
        model: record.model,
        costUsd: record.costUsd,
        creditUsd: record.creditUsd,
      });
      if (record.providerAttempt) {
        addSupplierCostDailyAttempt(this.ctx.storage.sql, {
          at: record.at,
          githubId: record.githubId,
          isAdmin: record.isAdmin === true,
          upstream: financeProvider,
          model: record.model,
          actualUsd: record.providerAttempt.actualUsd,
        });
      }
      const admin = record.isAdmin ? 1 : 0;
      // Three buckets: admins; paid usage (a paying account's plan); and free usage, the only one
      // the caps count. These buckets feed the global caps (capWeekUsd/capTotalUsd, the gate's
      // weekUsd/totalUsd, shouldQueue, cap alerts), so they stay on record.paid exactly as before.
      // ENG-1195: plan_tier is reporting only (customer-supplier-cost byPaid).
      const paid = !admin && record.paid === true;
      const free = !admin && !paid;
      // The dollar columns of spend_weeks are cash: OpenRouter's cost only. Luminal credit is
      // kept apart, all of it in credit_usd and the free share in free_credit_usd.
      const upstream: Upstream = record.upstream ?? "openrouter";
      const cash = upstream === "openrouter" ? record.costUsd : 0;
      const credit = upstream === "luminal" ? (record.creditUsd ?? 0) : 0;
      const openaiCredit = upstream === "openai" ? (record.creditUsd ?? 0) : 0;
      // A registry provider's credit (providers.ts) is kept in its own table, by week and person.
      const registryCredit = isRegistryProvider(upstream) ? (record.creditUsd ?? 0) : 0;
      if (registryCredit > 0) addProviderCharge(this.ctx.storage.sql, { provider: upstream as ProviderId, at: record.at, usd: registryCredit, githubId: record.githubId, isAdmin: record.isAdmin, paid: record.paid === true, model: record.model });
      this.ctx.storage.sql.exec(
        `INSERT INTO spend_weeks (week_start, usd, tokens, requests, admin_usd, admin_tokens, admin_requests, paid_usd, paid_tokens, paid_requests, credit_usd, free_credit_usd, openai_credit_usd, openai_free_credit_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(week_start) DO UPDATE SET
           usd = usd + excluded.usd, tokens = tokens + excluded.tokens, requests = requests + excluded.requests,
           admin_usd = admin_usd + excluded.admin_usd, admin_tokens = admin_tokens + excluded.admin_tokens,
           admin_requests = admin_requests + excluded.admin_requests,
           paid_usd = paid_usd + excluded.paid_usd, paid_tokens = paid_tokens + excluded.paid_tokens, paid_requests = paid_requests + excluded.paid_requests,
           credit_usd = credit_usd + excluded.credit_usd, free_credit_usd = free_credit_usd + excluded.free_credit_usd,
           openai_credit_usd = openai_credit_usd + excluded.openai_credit_usd, openai_free_credit_usd = openai_free_credit_usd + excluded.openai_free_credit_usd`,
        weekStart(record.at),
        free ? cash : 0,
        free ? record.chargedTokens : 0,
        free ? 1 : 0,
        admin ? cash : 0,
        admin ? record.chargedTokens : 0,
        admin,
        paid ? cash : 0,
        paid ? record.chargedTokens : 0,
        paid ? 1 : 0,
        credit,
        free ? credit : 0,
        openaiCredit,
        free ? openaiCredit : 0,
      );
      // A free trial's usage, for its global budget: what it cost us (OpenRouter's cash, else the provider's credit).
      if (record.trial && !admin) {
        noteTrialUsage(this.ctx.storage.sql, { account: record.githubId, kind: record.trial, counted: record.chargedTokens, costUsd: upstream === "openrouter" ? record.costUsd : (record.creditUsd ?? 0), at: record.at });
      }
      // A Free plan request (free-plan.ts): what it cost us, for the Free plan's global weekly cap.
      if (record.freePlan && !admin) {
        noteFreePlanSpend(this.ctx.storage.sql, { at: record.at, usd: upstream === "openrouter" ? record.costUsd : (record.creditUsd ?? 0), counted: record.chargedTokens });
        // ENG-980: the pool crossing 80% or full after this Free request (at most once each per week).
        if (policy) alerts.push(...this.#freePoolAlerts(record.at, policy));
      }
      if (!admin) {
        // cost_usd here is what the allowance was charged (OpenRouter prices), for cost per person.
        this.#addActivity(record.githubId, record.at, {
          requests: 1,
          events: 0,
          chargedTokens: free ? record.chargedTokens : 0,
          costUsd: free ? record.costUsd : 0,
          paidCostUsd: paid ? cash : 0,
          creditUsd: free ? credit : 0,
          deepseekCostUsd: free && (record.family ?? familyOf(record.model)) === "deepseek" ? record.costUsd : 0,
          promptTokens: record.promptTokens,
          completionTokens: record.completionTokens,
          ...(record.harness ? { harnessRequests: 1, harnessTokens: record.chargedTokens } : {}),
        });
        // Router tracking: every served request under its agent. An abandoned reservation (no agent
        // known, no tokens) isn't one.
        if (record.status !== "abandoned") addAgentUsage(this.ctx.storage.sql, { githubId: record.githubId, agent: record.agent ?? (record.harness ? record.harness.replace(/^tool:/, "") : "autopilot"), at: record.at, tokens: record.chargedTokens });
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, github_id, is_admin) DO UPDATE SET requests = requests + 1, prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           cached_tokens = cached_tokens + excluded.cached_tokens, completion_tokens = completion_tokens + excluded.completion_tokens,
           charged_tokens = charged_tokens + excluded.charged_tokens, cost_usd = cost_usd + excluded.cost_usd, errors = errors + excluded.errors`,
        Math.floor(record.at / DAY_MS),
        record.githubId,
        admin,
        record.promptTokens,
        record.cachedTokens,
        record.completionTokens,
        record.chargedTokens,
        record.costUsd,
        record.status !== "ok" ? 1 : 0,
      );
      const totals = this.ctx.storage.sql
        .exec<{ requests: number }>(
          `INSERT INTO person_totals (github_id, prompt_tokens, completion_tokens, cost_usd, requests, last_at) VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT (github_id) DO UPDATE SET prompt_tokens = prompt_tokens + excluded.prompt_tokens, completion_tokens = completion_tokens + excluded.completion_tokens,
             cost_usd = cost_usd + excluded.cost_usd, requests = requests + 1, last_at = MAX(last_at, excluded.last_at)
           RETURNING requests`,
          record.githubId,
          record.promptTokens,
          record.completionTokens,
          record.costUsd,
          record.at,
        )
        .toArray()[0];
      // The account's first served request (the row this insert created), for the funnel.
      if (totals?.requests === 1) {
        // ENG-988: the first funnel row carries the account's visitor id (people.visitor_id).
        const firstVisitor = this.ctx.storage.sql.exec<{ visitor_id: string | null }>("SELECT visitor_id FROM people WHERE github_id = ?", record.githubId).toArray()[0]?.visitor_id ?? undefined;
        // ENG-88: the same event, once, on the person. The UPDATE is inside the existing write
        // path (no extra round trip, nothing new that could slow the request).
        this.ctx.storage.sql.exec("UPDATE people SET first_request_at = ? WHERE github_id = ? AND first_request_at IS NULL", record.at, record.githubId);
        recordFunnelEvent(this.ctx.storage.sql, {
          id: `first:${record.githubId}`,
          at: record.at,
          event: "first_request",
          account: record.githubId,
          ...(firstVisitor ? { visitor: firstVisitor } : {}),
          props: { tool: record.agent ?? (record.harness ? record.harness.replace(/^tool:/, "") : "autopilot"), model: record.model },
        });
        this._forwardFunnel(`first:${record.githubId}`);
      }
      // ENG-890: the account's first successful (status ok) request, kept apart from the first
      // recorded attempt above (which can be a failed or abandoned request). recordFunnelEvent's
      // INSERT OR IGNORE returns whether this was the first, so later ok requests cost one
      // ignored insert.
      if (record.status === "ok") {
        const firstOk = recordFunnelEvent(this.ctx.storage.sql, {
          id: `first_ok:${record.githubId}`,
          at: record.at,
          event: "first_ok_request",
          account: record.githubId,
          props: { tool: record.agent ?? (record.harness ? record.harness.replace(/^tool:/, "") : "autopilot"), model: record.model },
        });
        if (firstOk) {
          // ENG-988: the first_ok row takes the account's visitor id (people.visitor_id) once, off the
          // hot path: only the first ok request runs this.
          this.ctx.storage.sql.exec("UPDATE funnel_events SET visitor = (SELECT visitor_id FROM people WHERE github_id = ?) WHERE id = ? AND visitor IS NULL AND (SELECT visitor_id FROM people WHERE github_id = ?) IS NOT NULL", record.githubId, `first_ok:${record.githubId}`, record.githubId);
          this._forwardFunnel(`first_ok:${record.githubId}`);
          this.ctx.storage.sql.exec("UPDATE people SET first_ok_at = ? WHERE github_id = ? AND first_ok_at IS NULL", record.at, record.githubId);
        }
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO upstream_daily (day, upstream, requests, errors, prompt_tokens, cached_tokens, completion_tokens, cash_usd, credit_usd) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, upstream) DO UPDATE SET requests = requests + 1, errors = errors + excluded.errors,
           prompt_tokens = prompt_tokens + excluded.prompt_tokens, cached_tokens = cached_tokens + excluded.cached_tokens,
           completion_tokens = completion_tokens + excluded.completion_tokens,
           cash_usd = cash_usd + excluded.cash_usd, credit_usd = credit_usd + excluded.credit_usd`,
        Math.floor(record.at / DAY_MS),
        upstream,
        record.upstreamError ? 1 : 0,
        record.promptTokens,
        record.cachedTokens,
        record.completionTokens,
        cash,
        // Each upstream's own credit: Luminal's, OpenAI's or a registry provider's (only one is non-zero per request).
        credit + openaiCredit + registryCredit,
      );
      addUpstreamModelUsage(this.ctx.storage.sql, {
        at: record.at,
        upstream,
        model: record.model,
        error: record.upstreamError === true,
        promptTokens: record.promptTokens,
        cachedTokens: record.cachedTokens,
        completionTokens: record.completionTokens,
        creditUsd: credit + openaiCredit + registryCredit,
      });
      addBurnDailyUsage(this.ctx.storage.sql, {
        at: record.at,
        githubId: record.githubId,
        isAdmin: record.isAdmin === true,
        model: record.model,
        provider: upstream,
        promptTokens: record.promptTokens,
        cachedTokens: record.cachedTokens,
        completionTokens: record.completionTokens,
        costUsd: credit + openaiCredit + registryCredit,
      });
      // ENG-385: the auto-rollback's minute counts, and the last success per upstream and model
      // (the canary cap's 24h exemption). An abandoned reservation never served anything.
      if (record.status !== "abandoned") {
        const minute = Math.floor(record.at / 60_000);
        const failed = isUpstreamFailure({ upstreamError: record.upstreamError, upstreamOutcome: outcome, status: record.status }) ? 1 : 0;
        this.ctx.storage.sql.exec(
          `INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, ?, ?, 1, ?)
           ON CONFLICT (minute, upstream, model) DO UPDATE SET requests = requests + 1, failures = failures + excluded.failures`,
          minute,
          upstream,
          record.model,
          failed,
        );
        this.ctx.storage.sql.exec("DELETE FROM upstream_failure_minutes WHERE minute < ?", minute - 60);
        // Reporting only: one observation per recorded attempt, with timeouts disjoint from
        // provider failures. Never subtract timeouts from the existing safety counts above.
        if (failed || outcome === "timeout") {
          this.ctx.storage.sql.exec(
            `INSERT INTO upstream_failure_observations (minute, upstream, model, timeouts, content_timeouts, provider_failures) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (minute, upstream, model) DO UPDATE SET timeouts = timeouts + excluded.timeouts, content_timeouts = content_timeouts + excluded.content_timeouts, provider_failures = provider_failures + excluded.provider_failures`,
            minute, upstream, record.model,
            outcome === "timeout" && record.ttfbMs == null ? 1 : 0,
            outcome === "timeout" && record.ttfbMs != null ? 1 : 0,
            outcome !== "timeout" && failed ? 1 : 0,
          );
        }
        this.ctx.storage.sql.exec("DELETE FROM upstream_failure_observations WHERE minute < ?", minute - 60);
        // ENG-571: the user-visible signal. A request the client answered counts once, and one that
        // ended in an error the client saw counts as a failure too: a request the router served
        // after a failover is not an error. Admin traffic and abandoned requests never count.
        if (!record.isAdmin && (record.status === "ok" || record.visibleError === true)) {
          this.ctx.storage.sql.exec(
            `INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (?, ?, 1, ?)
             ON CONFLICT (minute, model) DO UPDATE SET requests = requests + 1, failures = failures + excluded.failures`,
            minute,
            record.model,
            record.visibleError === true ? 1 : 0,
          );
          this.ctx.storage.sql.exec("DELETE FROM user_error_minutes WHERE minute < ?", minute - 60);
        }
        if (failed === 0) {
          this.ctx.storage.sql.exec(
            `INSERT INTO upstream_last_ok (upstream, model, at) VALUES (?, ?, ?)
             ON CONFLICT (upstream, model) DO UPDATE SET at = MAX(upstream_last_ok.at, excluded.at)`,
            upstream,
            record.model,
            record.at,
          );
          // ENG-1031: a successful attempt clears the timeout streak, so timeouts separated by
          // healthy traffic do not add up to a cooldown.
          this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", `${TIMEOUT_STREAK_PREFIX}${upstream}:${record.model}`);
        }
      }
      if (!admin) {
        const day = Math.floor(record.at / DAY_MS);
        this.ctx.storage.sql.exec(
          `INSERT INTO upstream_people (upstream, github_id, first_day, last_day) VALUES (?, ?, ?, ?)
           ON CONFLICT (upstream, github_id) DO UPDATE SET first_day = MIN(first_day, excluded.first_day), last_day = MAX(last_day, excluded.last_day)`,
          upstream,
          record.githubId,
          day,
          day,
        );
      }
      if (record.ttfbMs != null || record.ttftMs != null) {
        this.ctx.storage.sql.exec("INSERT INTO upstream_timings (at, upstream, ttfb_ms, ttft_ms, ok) VALUES (?, ?, ?, ?, ?)", record.at, upstream, record.ttfbMs ?? null, record.ttftMs ?? null, outcome === "ok" ? 1 : 0);
        this.ctx.storage.sql.exec("DELETE FROM upstream_timings WHERE at < ?", record.at - TIMINGS_MAX_AGE_MS);
      }
      if (upstream === "luminal") {
        // Legacy luminal_outcomes schema retained, but no longer written.
        if (policy && credit > 0) alerts.push(...this.#creditAlerts(record.at, policy, "luminal"));
      }
      if (upstream === "openai" && policy && openaiCredit > 0) alerts.push(...this.#creditAlerts(record.at, policy, "openai"));
      if (policy && registryCredit > 0) alerts.push(...this.#registryCreditAlerts(record.at, policy, upstream as ProviderId));
      if (credit > 0 || openaiCredit > 0 || registryCredit > 0 || cash > 0) {
        const milestone = this.#milestoneAlert(record.at);
        if (milestone) alerts.push(milestone);
      }
      // ENG-821: retired Luminal-only slowdown/recovery emissions; multi-provider safety owns incidents.
      if (record.host) {
        const failed = record.hostFailure ? 1 : 0;
        this.ctx.storage.sql.exec(
          `INSERT INTO host_daily (day, host, requests, failures) VALUES (?, ?, 1, ?)
           ON CONFLICT (day, host) DO UPDATE SET requests = requests + 1, failures = failures + excluded.failures`,
          Math.floor(record.at / DAY_MS),
          record.host,
          failed,
        );
        if (record.hostFailure) {
          this.ctx.storage.sql.exec(
            "INSERT INTO host_failures (at, host, kind, upstream_status) VALUES (?, ?, ?, ?)",
            record.at,
            record.host,
            record.hostFailure.kind,
            record.hostFailure.upstreamStatus,
          );
        }
        const minute = Math.floor(record.at / 60_000);
        this.ctx.storage.sql.exec(
          `INSERT INTO host_minutes (minute, host, requests, failures) VALUES (?, ?, 1, ?)
           ON CONFLICT (minute, host) DO UPDATE SET requests = requests + 1, failures = failures + excluded.failures`,
          minute,
          record.host,
          failed,
        );
        this.ctx.storage.sql.exec("DELETE FROM host_minutes WHERE minute < ?", minute - 120);
        if (policy) {
          const alert = this.#hostAlert(record.host, record.at);
          if (alert) alerts.push(alert);
        }
      }
      if (policy && free) alerts.push(...this.#spendAlerts(record.at, policy));
    });
    return alerts;
  }

  // ─── Routing safety (ENG-385, routing-safety.ts) ─────────────────────────

  /**
   * The auto-rollback's check: the last 2 minutes' failure rate per upstream and model, and the
   * last 5 minutes' per model. Decided upstreams are queued in `auto_pause` for the cron step to
   * apply; a poor model is alerted at most once in five minutes. `recentlyOk` is the last 24h's
   * successful upstreams, for the canary cap.
   */
  async checkUpstreamSafety(now: number, windowMinutes = 2): Promise<{ decisions: AutoPauseDecision[]; userErrors: UserErrorDecision[]; recentlyOk: Array<{ upstream: string; model: string }> }> {
    // Read before the transaction: an instance lookup may return a promise.
    const lifts = new Map((await this.liftRows()).map((row) => [`${row.upstream}|${row.model}`, row.lifted_at]));
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const minute = Math.floor(now / 60_000);
      const entryRows = sql
        .exec<{ upstream: string; model: string; requests: number; failures: number }>(
          "SELECT upstream, model, SUM(requests) AS requests, SUM(failures) AS failures FROM upstream_failure_minutes WHERE minute > ? GROUP BY upstream, model",
          minute - windowMinutes,
        )
        .toArray();
      const entryCounts = new Map(entryRows.map((row) => [`${row.upstream}|${row.model}`, { requests: row.requests, failures: row.failures }]));
      // ENG-571: the user-visible signal over the longer window, not the upstream attempts: a
      // request the router retried elsewhere is not a user problem.
      const userErrorRows = sql
        .exec<{ model: string; requests: number; failures: number }>(
          "SELECT model, SUM(requests) AS requests, SUM(failures) AS failures FROM user_error_minutes WHERE minute > ? GROUP BY model",
          minute - USER_ERROR_WINDOW_MS / 60_000,
        )
        .toArray();
      const userErrorCounts = new Map(userErrorRows.map((row) => [row.model, { requests: row.requests, failures: row.failures }]));
      const decisions = autoPauseDecisions(entryCounts);
      const written: AutoPauseDecision[] = [];
      for (const decision of decisions) {
        // Only queue a pause while the failure is still true now (the window may have moved on).
        const current = sql
          .exec<{ failures: number }>("SELECT COALESCE(SUM(failures), 0) AS failures FROM upstream_failure_minutes WHERE upstream = ? AND model = ? AND minute > ?", decision.upstream, decision.model, minute - windowMinutes)
          .toArray()[0];
        if ((current?.failures ?? 0) <= 0) continue;
        // A lift inside this very incident holds: an admin who turned it back on is not overruled
        // by the same failure burst. A new burst after the lift pauses it again.
        const liftKey = `${decision.upstream}|${decision.model}`;
        const liftedAt = lifts.get(liftKey);
        const sinceLift = liftedAt === undefined ? -1 : liftedAt - (minute - windowMinutes) * 60_000;
        if (sinceLift >= 0) continue;
        sql.exec(
          `INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES (?, ?, ?, ?)
           ON CONFLICT (upstream, model) DO UPDATE SET at = excluded.at, queue_id = excluded.queue_id`,
          decision.upstream,
          decision.model,
          now,
          now,
        );
        written.push(decision);
      }
      const userErrors: UserErrorDecision[] = [];
      for (const decision of userErrorDecisions(userErrorCounts)) {
        const existing = sql.exec<{ at: number }>("SELECT at FROM poor_model_alert WHERE model = ?", decision.model).toArray()[0];
        if (existing && now - existing.at < USER_ERROR_NOTICE_THROTTLE_MS) continue;
        sql.exec("INSERT INTO poor_model_alert (model, at) VALUES (?, ?) ON CONFLICT(model) DO UPDATE SET at = excluded.at", decision.model, now);
        // One row per notice, for the daily roll-up (pruned to 7 days by the roll-up read).
        sql.exec(
          "INSERT INTO user_error_notices (model, at, requests, failures, rate) VALUES (?, ?, ?, ?, ?)",
          decision.model,
          now,
          decision.requests,
          decision.failures,
          decision.rate,
        );
        userErrors.push(decision);
      }
      const recentlyOk = sql
        .exec<{ upstream: string; model: string }>("SELECT upstream, model FROM upstream_last_ok WHERE at >= ?", now - DAY_MS)
        .toArray()
        .filter((row) => (modelById(row.model)?.firstChoice ?? []).some((upstream) => upstream.provider === row.upstream));
      return { decisions: written, userErrors, recentlyOk };
    });
  }

  /**
   * ENG-571: the last 24 hours' user-error notices, per model, for the once-a-day roll-up line.
   * Also drops notices older than a week, so the table stays small.
   */
  async userErrorRollupRows(now: number): Promise<Array<{ model: string; notices: number; worstRate: number }>> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM user_error_notices WHERE at < ?", now - 7 * DAY_MS);
      return sql
        .exec<{ model: string; notices: number; worst_rate: number }>(
          "SELECT model, COUNT(*) AS notices, MAX(rate) AS worst_rate FROM user_error_notices WHERE at >= ? GROUP BY model ORDER BY COUNT(*) DESC, model",
          now - DAY_MS,
        )
        .toArray()
        .map((row) => ({ model: row.model, notices: row.notices, worstRate: row.worst_rate }));
    });
  }

  /** The pauses waiting to be applied, oldest first. */
  async takeAutoPauseQueue(now: number, limit = 4): Promise<Array<{ upstream: string; model: string; at: number; queueId: number }>> {
    return this.ctx.storage.sql
      .exec<{ upstream: string; model: string; at: number; queue_id: number }>("SELECT upstream, model, at, queue_id FROM auto_pause ORDER BY queue_id LIMIT ?", limit)
      .toArray()
      .map((row) => ({ upstream: row.upstream, model: row.model, at: row.at, queueId: row.queue_id }));
  }

  /**
   * Applies one queued pause: removes the queue row (false when it is gone, so a retried step
   * doesn't pause twice), then writes `providerStatus.<upstream>` = "paused" unless an override
   * already says so. The change is logged as "auto: error rate".
   *
   * ENG-897: the pause is intentionally provider-wide (it writes `providerStatus.<upstream>`, not
   * a per-model setting). The last-upstream guard (`modelsLeftDarkByRoute`) covers every model the
   * provider serves, and the alert names the affected models.
   */
  async applyAutoPause(upstream: string, model: string, queueId: number, now: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const removed = sql.exec("DELETE FROM auto_pause WHERE upstream = ? AND model = ? AND queue_id = ? RETURNING upstream", upstream, model, queueId).toArray().length;
      if (removed === 0) return false;
      const key = `providerStatus.${upstream}` as keyof Overrides;
      const before = this.#overrides()[key];
      // An explicit "paused" override is already the state we want; a missing one (the env value
      // isn't readable here) is written anyway, so a lifted auto-pause is raised again.
      if (before === "paused") return false;
      // Stored as JSON like updateOverrides does, so readOverrides reads it back.
      sql.exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `override:${key}`, JSON.stringify("paused"));
      this.#log(key, before, "paused", { githubId: 0, login: "auto: error rate", now });
      // ENG-1180: an override write drops the memoised overrides at the next gate().
      this.#overridesWritten();
      return true;
    });
  }

  /**
   * Drops a queued pause without applying it (ENG-588's guard said no); false when it is gone.
   * The removal is by queue id too, so a later decision on the same pair isn't dropped by a stale
   * step.
   */
  async dropAutoPause(upstream: string, model: string, queueId: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("DELETE FROM auto_pause WHERE upstream = ? AND model = ? AND queue_id = ? RETURNING upstream", upstream, model, queueId).toArray().length > 0;
  }

  /**
   * Read-only check for a guard alert: true when there is no guard_alerts row for `key` within
   * `windowMs`, without writing. Lets a caller post first and claim the slot only on success.
   */
  async guardAlertAllowed(key: string, now: number, windowMs: number): Promise<boolean> {
    const last = this.ctx.storage.sql.exec<{ at: number }>("SELECT at FROM guard_alerts WHERE key = ?", key).toArray()[0];
    return !last || now - last.at >= windowMs;
  }

  /**
   * Claims a guard alert for `key`, at most once per `windowMs` (ENG-588): true when this call may
   * send it. One row per key, so a failure that lasts is one alert per window, not per minute.
   */
  async claimGuardAlert(key: string, now: number, windowMs: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const last = this.ctx.storage.sql.exec<{ at: number }>("SELECT at FROM guard_alerts WHERE key = ?", key).toArray()[0];
      if (last && now - last.at < windowMs) return false;
      this.ctx.storage.sql.exec("INSERT INTO guard_alerts (key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at", key, now);
      return true;
    });
  }

  /** Every manual lift of an auto-pause, by upstream and model (read before the check's transaction). */
  async liftRows(): Promise<Array<{ upstream: string; model: string; lifted_at: number }>> {
    return this.ctx.storage.sql.exec<{ upstream: string; model: string; lifted_at: number }>("SELECT upstream, model, lifted_at FROM auto_pause_lift").toArray();
  }

  /** Records that an admin lifted an auto-pause for one upstream and model; true when it was new. */
  async liftAutoPause(upstream: string, model: string, now: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("INSERT OR IGNORE INTO auto_pause_lift (upstream, model, lifted_at) VALUES (?, ?, ?) RETURNING upstream", upstream, model, now).toArray().length > 0;
  }

  /** Marks an alert key sent; false when it already was. */
  #markAlert(key: string, now: number): boolean {
    return this.ctx.storage.sql.exec("INSERT INTO alerts_sent (key, at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING RETURNING key", key, now).toArray().length > 0;
  }

  #sentThresholds(prefix: string): Set<number> {
    return new Set(
      this.ctx.storage.sql
        .exec<{ key: string }>("SELECT key FROM alerts_sent WHERE key LIKE ?", `${prefix}%`)
        .toArray()
        .map((row) => Number(row.key.slice(prefix.length))),
    );
  }

  #spendAlerts(now: number, policy: Policy): Alert[] {
    const spend = this.#spendSync(now);
    const out: Alert[] = [];
    const check = (prefix: string, spent: number, cap: number | undefined, message: (spent: number, cap: number, threshold: number) => Alert) => {
      if (cap === undefined || cap <= 0) return;
      const hit = crossed(spent / cap, this.#sentThresholds(prefix));
      if (!hit) return;
      for (const threshold of hit.mark) this.#markAlert(`${prefix}${threshold}`, now);
      out.push(message(spent, cap, hit.threshold));
    };
    check(`spend:week:${spend.weekStart}:`, spend.capWeekUsd, policy.globalWeeklyUsdCap, weeklySpendAlert);
    check("spend:total:", spend.capTotalUsd, policy.globalTotalUsdCap, totalSpendAlert);
    return out;
  }

  /**
   * ENG-980: the Free plan's weekly global pool crossing 80% and full (100%) of
   * `freePlanWeeklyUsdCap`, keyed `free-pool:<weekStart>:<threshold>` so each fires once a week
   * when it happens, like the spend thresholds above but over free_plan_spend instead of the
   * global cap. A jump past both sends one alert for the highest, marking both (crossed).
   */
  #freePoolAlerts(now: number, policy: Policy): Alert[] {
    const cap = policy.freePlanWeeklyUsdCap;
    if (cap === undefined || cap <= 0) return [];
    const week = freePlanWeek(this.ctx.storage.sql, now);
    const spent = week.usd;
    const prefix = freePlanPoolAlertPrefix(now);
    const hit = crossed(spent / cap, this.#sentThresholds(prefix), FREE_PLAN_POOL_ALERT_THRESHOLDS);
    if (!hit) return [];
    for (const threshold of hit.mark) this.#markAlert(`${prefix}${threshold}`, now);
    // The fill-time forecast rides on the alert: the same pool view as /admin/spend, from the
    // 24h burn clipped at the week start.
    const pool = freePlanPoolView({
      now,
      weekStart: weekStart(now),
      resetsAt: weekEnd(now),
      usd: spent,
      capUsd: cap,
      enabled: policy.freePlan === "on",
      counted: week.counted,
      requests: week.requests,
      burn24hUsd: freePlanBurn24h(this.ctx.storage.sql, now),
    });
    return [freePlanPoolAlert(spent, cap, hit.threshold, pool.projectedFullAt)];
  }

  /**
   * All-time spend across every provider (OpenAI and Luminal credit, OpenRouter cash, admins
   * included: it's all money) crossing $50, $100, $200 and so on: one email per milestone, ever.
   */
  #milestoneAlert(now: number): Alert | undefined {
    const spend = this.#spendSync(now);
    const cash = this.ctx.storage.sql.exec<{ total: number; week: number }>(
      "SELECT COALESCE(SUM(usd + admin_usd + paid_usd + internal_usd), 0) AS total, COALESCE(SUM(CASE WHEN week_start = ? THEN usd + admin_usd + paid_usd + internal_usd ELSE 0 END), 0) AS week FROM spend_weeks", weekStart(now),
    ).one();
    const cashUsd = cash.total;
    const providerTotals = providerSpend(this.ctx.storage.sql, now, spend).usedUsd;
    const registryWeek = this.ctx.storage.sql.exec<{ usd: number }>("SELECT COALESCE(SUM(credit_usd), 0) AS usd FROM provider_credit_weeks WHERE week_start = ? AND provider != 'openrouter'", weekStart(now)).one().usd;
    const registry = this.ctx.storage.sql.exec<{ usd: number | null }>("SELECT SUM(credit_usd) AS usd FROM provider_credit_weeks WHERE provider != 'openrouter'").toArray()[0]?.usd ?? 0;
    const totalUsd = spend.openaiCreditUsedUsd + spend.creditUsedUsd + registry + cashUsd;
    const hit = milestoneCrossed(totalUsd, this.#sentThresholds("spend-milestone:"));
    if (!hit) return undefined;
    for (const m of hit.mark) this.#markAlert(`spend-milestone:${m}`, now);
    const week = weekStart(now);
    const top = this.ctx.storage.sql
      .exec<{ login: string | null; github_id: number; usd: number }>(
        `SELECT p.login AS login, r.github_id AS github_id, SUM(CASE WHEN r.upstream = 'openrouter' THEN r.cost_usd ELSE r.credit_usd END) AS usd FROM requests r LEFT JOIN people p ON p.github_id = r.github_id
         WHERE r.at >= ? AND r.is_admin = 0 GROUP BY r.github_id ORDER BY usd DESC LIMIT 3`,
        week,
      )
      .toArray()
      .filter((row) => row.usd > 0)
      .map((row) => ({ login: row.login ?? String(row.github_id), usd: row.usd }));
    return spendMilestoneAlert({
      milestone: hit.milestone,
      totalUsd,
      openaiUsd: spend.openaiCreditUsedUsd,
      luminalUsd: spend.creditUsedUsd,
      cashUsd,
      weekUsd: spend.openaiCreditWeekUsd + spend.creditWeekUsd + registryWeek + cash.week,
      providers: PROVIDERS.filter((p) => p.id !== "openrouter").map((p) => ({ name: p.name, usd: providerTotals[p.id] ?? 0 })),
      top,
    });
  }

  /** A host failing more than 20% of at least 20 requests in the last hour: alert once until it recovers. */
  #hostAlert(host: string, now: number): Alert | undefined {
    const since = Math.floor((now - HOST_WINDOW_MS) / 60_000);
    const row = this.ctx.storage.sql
      .exec<{ requests: number | null; failures: number | null }>("SELECT SUM(requests) AS requests, SUM(failures) AS failures FROM host_minutes WHERE host = ? AND minute > ?", host, since)
      .toArray()[0];
    const requests = row?.requests ?? 0;
    const failures = row?.failures ?? 0;
    const key = `host:${host}`;
    if (requests >= HOST_MIN_REQUESTS && failures / requests > HOST_FAILURE_RATE) {
      return this.#markAlert(key, now) ? hostFailureAlert(host, failures, requests) : undefined;
    }
    // Re-armed once the host is healthy again.
    if (requests >= HOST_MIN_REQUESTS) this.ctx.storage.sql.exec("DELETE FROM alerts_sent WHERE key = ?", key);
    return undefined;
  }

  /** A registry provider's credit crossing 50%, 70%, 80% and 100% of its balance: once each per balance (a new balance re-arms them). */
  #registryCreditAlerts(now: number, policy: Policy, provider: ProviderId): Alert[] {
    const balance = this.#registryBalance(policy, provider);
    if (balance === undefined || balance <= 0) return [];
    const used = providerSpend(this.ctx.storage.sql, now, this.#spendSync(now)).usedUsd[provider] ?? 0;
    const prefix = `provider-credit:${provider}:${balance}:`;
    // Keys used to be the one 80% warning as `…:80`; read them as 0.8.
    const sent = new Set([...this.#sentThresholds(prefix)].map((value) => (value > 1 ? value / 100 : value)));
    const hit = crossed(used / balance, sent, CREDIT_THRESHOLDS);
    if (!hit) return [];
    for (const threshold of hit.mark) this.#markAlert(`${prefix}${threshold}`, now);
    const spec = PROVIDERS.find((entry) => entry.id === provider)!;
    // What happens at 100%, per model that is on here: a model with another upstream moves there
    // (GLM 5.3 Flash: DeepInfra ↔ Open Relay), then to its fallback; one with only a fallback hands
    // over to it; any other is hidden (402 provider_limit).
    const on = providerModels(provider).filter((model) => (isRegistryProvider(provider) ? providerSettings(policy as unknown as ProviderConfig, provider).models.includes(model.id) : true));
    // Another registry upstream counts only while it lists the model (Kimi on Open Relay once listed).
    // ENG-1223: a hidden allowlisted pilot (OpenRouter) is not a public alternative and is never named here.
    const listed = (other: string, id: string) => !isRegistryProvider(other) || (providerSpec(other).hidden !== true && providerSettings(policy as unknown as ProviderConfig, other).models.includes(id));
    const elsewhere = (model: (typeof on)[number]) => upstreamsOf(model).filter((upstream) => upstream.provider !== provider && listed(upstream.provider, model.id)).map((upstream) => PROVIDERS.find((entry) => entry.id === upstream.provider)?.name ?? upstream.provider);
    if (on.some((model) => elsewhere(model).length > 0)) {
      const lines = on.map((model) => {
        const others = elsewhere(model);
        const fallback = model.fallback ? FREE_MODELS.find((entry) => entry.id === model.fallback)?.name : undefined;
        if (others.length > 0) return `${model.name} moves to ${others.join(" or ")}${fallback ? `, then ${fallback}` : ""}`;
        if (fallback) return `${model.name} falls back to ${fallback}`;
        return `${model.name} is hidden and requests for it get 402 provider_limit with DeepSeek as the alternative`;
      });
      return [providerCreditAlert({ ...spec, atFull: `At 100%: ${lines.join("; ")}.` }, used, balance, hit.threshold)];
    }
    // A provider whose models have a fallback (GLM 5.3 Flash → DeepSeek) hands over at 100% rather than refusing.
    const fallsBack = on.some((model) => model.fallback !== undefined);
    return [providerCreditAlert({ ...spec, fallsBack }, used, balance, hit.threshold)];
  }

  /** A registry provider's credit balance from the policy (with overrides), when the policy carries it. */
  #registryBalance(policy: Policy, provider: ProviderId): number | undefined {
    const value = (policy as unknown as Record<string, unknown>)[`providerCredit.${provider}`];
    return typeof value === "number" ? value : undefined;
  }

  /** A provider's credit crossing 50%, 70%, 80% and 100% of its balance: once each per balance (a new balance re-arms them). */
  #creditAlerts(now: number, policy: Policy, provider: "luminal" | "openai" = "luminal"): Alert[] {
    const balance = provider === "openai" ? policy.openaiCreditUsd : policy.luminalCreditUsd;
    if (balance <= 0) return [];
    const prefix = `credit:${provider}:${balance}:`;
    const spend = this.#spendSync(now);
    const used = provider === "openai" ? spend.openaiCreditUsedUsd : spend.creditUsedUsd;
    const hit = crossed(used / balance, this.#sentThresholds(prefix), CREDIT_THRESHOLDS);
    if (!hit) return [];
    for (const threshold of hit.mark) this.#markAlert(`${prefix}${threshold}`, now);
    return [creditAlert(used, balance, hit.threshold, provider === "openai" ? "OpenAI" : "Luminal")];
  }

  /**
   * The alert for Luminal-served usage pausing because the credit ran out: once per balance.
   * Undefined when it was already sent.
   */
  // ─── What people use the service for (use-description.ts) ────────────────

  /**
   * Counts one request of a (person, session) and says whether it gets a description: "first"
   * for the first request with a user message, "refresh" once at each later USE_CHECKPOINTS
   * request (the 10th, the 30th) or the first after it; without a session id, the first request with a user message of the UTC day. Only
   * when under both daily caps (calls by this person, calls by everyone); a capped request
   * changes nothing but the count, so a later request can still be described. Old counts and
   * descriptions are pruned once a day.
   */
  async claimUseDescription(input: { githubId: number; sessionId: string | null; hasInput: boolean; now: number; perPersonCap: number; globalCap: number }): Promise<"first" | "refresh" | undefined> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    const key = input.sessionId ?? `day:${day}`;
    return this.ctx.storage.transactionSync(() => {
      this.#pruneUses(input.now, day);
      const row = sql
        .exec<{ requests: number; described: number }>(
          `INSERT INTO use_sessions (github_id, session_key, requests, described, last_at) VALUES (?, ?, 1, 0, ?)
           ON CONFLICT (github_id, session_key) DO UPDATE SET requests = requests + 1, last_at = excluded.last_at
           RETURNING requests, described`,
          input.githubId,
          key,
          input.now,
        )
        .one();
      if (!input.hasInput) return undefined;
      const next = USE_CHECKPOINTS[row.described];
      const kind = row.described === 0 ? "first" : next !== undefined && input.sessionId !== null && row.requests >= next ? "refresh" : undefined;
      if (!kind) return undefined;
      const mine = sql.exec<{ calls: number }>("SELECT calls FROM use_calls_daily WHERE day = ? AND github_id = ?", day, input.githubId).toArray()[0]?.calls ?? 0;
      if (mine >= input.perPersonCap) return undefined;
      const all = sql.exec<{ calls: number | null }>("SELECT SUM(calls) AS calls FROM use_calls_daily WHERE day = ?", day).one().calls ?? 0;
      if (all >= input.globalCap) return undefined;
      sql.exec("UPDATE use_sessions SET described = described + 1 WHERE github_id = ? AND session_key = ?", input.githubId, key);
      sql.exec(
        `INSERT INTO use_calls_daily (day, github_id, calls) VALUES (?, ?, 1)
         ON CONFLICT (day, github_id) DO UPDATE SET calls = calls + 1`,
        day,
        input.githubId,
      );
      return kind;
    });
  }

  /** Session counts older than a week, call counts older than a week and descriptions older than USE_KEEP_DAYS go; once a UTC day. */
  #pruneUses(now: number, day: number): void {
    const sql = this.ctx.storage.sql;
    const done = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'use:pruned_day'").toArray()[0]?.value;
    if (done === String(day)) return;
    sql.exec("DELETE FROM use_sessions WHERE last_at < ?", now - 7 * DAY_MS);
    sql.exec("DELETE FROM use_calls_daily WHERE day < ?", day - 7);
    sql.exec("DELETE FROM use_descriptions WHERE created_at < ?", now - USE_KEEP_DAYS * DAY_MS);
    sql.exec("DELETE FROM moderation_decisions WHERE created_at < ?", now - USE_KEEP_DAYS * DAY_MS);
    sql.exec("DELETE FROM gpt6_holds WHERE created_at < ?", now - 7 * DAY_MS);
    sql.exec("DELETE FROM security_refusals_daily WHERE day < ?", day - USE_KEEP_DAYS);
    sql.exec("INSERT INTO settings (key, value) VALUES ('use:pruned_day', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(day));
  }

  /**
   * One description call's outcome: its cost in the internal spend bucket (and Luminal's credit,
   * which it used), never a person's allowance or the free caps; the description when the model
   * gave one; and, for a "high" risk, the owner's alert, at most once per person per UTC day.
   */
  async recordUseDescription(input: {
    githubId: number;
    sessionId: string | null;
    client?: UseClient;
    label: UseLabel | undefined;
    model: string;
    upstream: Upstream;
    tokens: number;
    cashUsd: number;
    creditUsd: number;
    now: number;
    blockUrl: string;
    moderation?: ModerationLimits;
  }): Promise<LabelOutcome> {
    let outcome: LabelOutcome = { alerts: [] };
    this.ctx.storage.transactionSync(() => {
      this.#recordInternalSpend(input);
      if (!input.label) return;
      outcome = this.#storeUseLabel({ ...input, label: input.label, source: "label" });
    });
    return outcome;
  }

  /**
   * An internal model call's cost (use descriptions, moderation reviews): the internal spend
   * bucket and the provider's credit it used, never a person's allowance or the free caps.
   */
  #recordInternalSpend(input: { upstream: Upstream; tokens: number; cashUsd: number; creditUsd: number; now: number; model?: string }): void {
    if (isRegistryProvider(input.upstream)) addProviderCharge(this.ctx.storage.sql, { provider: input.upstream, at: input.now, usd: input.creditUsd, internal: true, ...(input.model ? { model: input.model } : {}) });
    const luminal = input.upstream === "luminal" ? input.creditUsd : 0;
    const openai = input.upstream === "openai" ? input.creditUsd : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO spend_weeks (week_start, usd, tokens, requests, admin_usd, admin_tokens, admin_requests, credit_usd, openai_credit_usd, internal_usd, internal_credit_usd, internal_tokens, internal_requests)
       VALUES (?, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(week_start) DO UPDATE SET
         credit_usd = credit_usd + excluded.credit_usd, openai_credit_usd = openai_credit_usd + excluded.openai_credit_usd,
         internal_usd = internal_usd + excluded.internal_usd, internal_credit_usd = internal_credit_usd + excluded.internal_credit_usd,
         internal_tokens = internal_tokens + excluded.internal_tokens, internal_requests = internal_requests + 1`,
      weekStart(input.now),
      luminal,
      openai,
      input.cashUsd,
      luminal + openai,
      input.tokens,
    );
  }

  /**
   * A keyword pre-check match (security-route.ts keywordLabel), stored as a description with no
   * model call: at most once per (person, session, label) per UTC day (without a session, per
   * person per day). It holds the session and the person's day off GPT-6 like any security label,
   * and a "high" one alerts the owner (at most once per person per day, shared with descriptions).
   */
  async recordKeywordMatch(input: { githubId: number; sessionId: string | null; client?: UseClient; signal: string; label: UseLabel; now: number; blockUrl: string; moderation?: ModerationLimits }): Promise<LabelOutcome> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    return this.ctx.storage.transactionSync(() => {
      const seen =
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM use_descriptions WHERE github_id = ? AND day = ? AND session_id IS ? AND use = ? AND model = 'keyword'",
            input.githubId,
            day,
            input.sessionId,
            input.label.use,
          )
          .one().n > 0;
      if (seen) return { alerts: [] };
      return this.#storeUseLabel({ ...input, model: "keyword", source: `precheck:${input.signal}` });
    });
  }

  /**
   * Stores a description (inside a transaction): the GPT-6 hold it calls for, the row, and for a
   * "high" one either a moderation review (claimed here, run by the caller) or, with moderation
   * off or over its daily cap, the owner's alert.
   */
  #storeUseLabel(input: { githubId: number; sessionId: string | null; client?: UseClient | undefined; label: UseLabel; model: string; now: number; blockUrl: string; source: string; moderation?: ModerationLimits | undefined }): LabelOutcome {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    const { use, risk, category } = input.label;
    // Security work, or a high risk: this session, and the person for the rest of the day, off GPT-6.
    if (labelKeepsOffGpt6(input.label)) this.#holdOffGpt6(input.githubId, input.sessionId, input.now, input.source);
    const inserted = sql.exec<{ id: number }>(
      "INSERT INTO use_descriptions (github_id, session_id, client, day, use, risk, category, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      input.githubId,
      input.sessionId,
      input.client ?? null,
      day,
      use,
      risk,
      category,
      input.model,
      input.now,
    ).one();
    if (risk !== "high") return { alerts: [] };
    if (input.moderation) {
      const label: TriggerLabel = { labelId: inserted.id, sessionId: input.sessionId, use, category, model: input.model };
      const claim = this.#claimModeration(input.githubId, label, input.moderation, input.now);
      if (claim === "cooldown") return { alerts: [] };
      if (claim !== "capped") return { alerts: [], review: { decisionId: claim, label } };
    }
    // Internal service accounts (internal-accounts.ts) run our own agents' prompts, which trip the pre-check constantly: their labels never email the owner.
    if (internalAmong(sql, [input.githubId]).length > 0) return { alerts: [] };
    if (this.#markAlert(`use-high:${input.githubId}:${day}`, input.now)) {
      const login = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", input.githubId).toArray()[0]?.login ?? String(input.githubId);
      return { alerts: [flaggedUseAlert({ login, githubId: input.githubId, use, category, blockUrl: input.blockUrl })] };
    }
    return { alerts: [] };
  }

  /**
   * Claims a moderation review for a high label (inside a transaction): "cooldown" when this
   * person was reviewed for the same category within the cooldown (the review then covers this
   * label too, and nothing is sent), "capped" past the daily cap (the caller falls back to the
   * plain alert), else the new decision's id, stored as "review failed" until finishModeration.
   */
  #claimModeration(githubId: number, label: TriggerLabel, limits: ModerationLimits, now: number): number | "cooldown" | "capped" {
    const sql = this.ctx.storage.sql;
    const recent =
      limits.cooldownMs > 0 &&
      sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM moderation_decisions WHERE github_id = ? AND category = ? AND created_at > ?", githubId, label.category, now - limits.cooldownMs).one().n > 0;
    if (recent) return "cooldown";
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const today = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM moderation_decisions WHERE created_at >= ?", dayStart).one().n;
    if (today >= limits.dailyCap) return "capped";
    return sql
      .exec<{ id: number }>(
        `INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, error, created_at)
         VALUES (?, ?, ?, ?, 'watch', 0, 'review failed', '[]', 'none', ?, 'unfinished', ?) RETURNING id`,
        githubId,
        label.labelId,
        label.sessionId,
        label.category,
        limits.model,
        now,
      )
      .one().id;
  }

  /**
   * The case a moderation review is shown (moderation.ts), from stored rows only: the person's
   * labels over the last MODERATION_HISTORY_DAYS days, keyword hits by category, their account
   * signals and earlier verdicts. Undefined when the person or the claimed decision is gone.
   */
  async moderationCase(input: { githubId: number; decisionId: number; label: TriggerLabel; now: number }): Promise<ModerationCase | undefined> {
    const sql = this.ctx.storage.sql;
    const person = sql
      .exec<{ login: string; status: string; level: string; account_age_days: number | null; public_repos: number | null; followers: number | null; contributions: number | null; admitted_at: number }>(
        "SELECT login, status, level, account_age_days, public_repos, followers, contributions, admitted_at FROM people WHERE github_id = ?",
        input.githubId,
      )
      .toArray()[0];
    if (!person) return undefined;
    const since = input.now - MODERATION_HISTORY_DAYS * DAY_MS;
    const history = sql
      .exec<{ day: number; use: string; risk: string; category: string; model: string }>(
        "SELECT day, use, risk, category, model FROM use_descriptions WHERE github_id = ? AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?",
        input.githubId,
        since,
        MODERATION_HISTORY_ROWS,
      )
      .toArray()
      .map((row) => ({ day: dayIso(row.day), use: row.use, risk: row.risk, category: row.category, model: row.model }));
    const totals = sql
      .exec<{ labels: number; sessions: number }>("SELECT COUNT(*) AS labels, COUNT(DISTINCT session_id) AS sessions FROM use_descriptions WHERE github_id = ? AND created_at >= ?", input.githubId, since)
      .one();
    const keywordHits: Record<string, number> = {};
    for (const row of sql
      .exec<{ category: string; n: number }>("SELECT category, COUNT(*) AS n FROM use_descriptions WHERE github_id = ? AND created_at >= ? AND model = 'keyword' GROUP BY category ORDER BY n DESC, category", input.githubId, since)
      .toArray()) {
      keywordHits[row.category] = row.n;
    }
    const priorDecisions = Object.fromEntries(MODERATION_VERDICTS.map((verdict) => [verdict, 0])) as Record<ModerationVerdict, number>;
    for (const row of sql
      .exec<{ verdict: string; n: number }>("SELECT verdict, COUNT(*) AS n FROM moderation_decisions WHERE github_id = ? AND id != ? AND reason != 'review failed' GROUP BY verdict", input.githubId, input.decisionId)
      .toArray()) {
      if (row.verdict in priorDecisions) priorDecisions[row.verdict as ModerationVerdict] = row.n;
    }
    const networks = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM person_networks WHERE github_id = ?", input.githubId).one().n;
    return {
      githubId: input.githubId,
      login: person.login,
      status: person.status,
      label: input.label,
      history,
      labels: totals.labels,
      sessions: totals.sessions,
      keywordHits,
      account: {
        accountAgeDays: person.account_age_days,
        publicRepos: person.public_repos,
        followers: person.followers,
        contributions: person.contributions,
        level: person.level,
        networks,
        admittedDay: isoDay(person.admitted_at),
      },
      priorDecisions,
    };
  }

  /**
   * A moderation review's end: the decision filled in, the review call's cost in the internal
   * spend bucket (like use descriptions), and the owner's email: always for an auto-block, at most
   * once per person per UTC day otherwise (shared with the plain high-risk alert), none for "pass".
   */
  async finishModeration(input: {
    decisionId: number;
    githubId: number;
    answer: ModerationAnswer;
    /** Why the review failed (ModerationFailure), or null. */
    failure: string | null;
    action: ModerationAction;
    mode: string;
    label: TriggerLabel;
    model: string;
    upstream: Upstream;
    tokens: number;
    cashUsd: number;
    creditUsd: number;
    now: number;
    blockUrl: string;
  }): Promise<Alert[]> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    return this.ctx.storage.transactionSync(() => {
      if (input.tokens > 0) this.#recordInternalSpend(input);
      sql.exec(
        "UPDATE moderation_decisions SET verdict = ?, confidence = ?, reason = ?, signals = '[]', action = ?, model = ?, error = ? WHERE id = ?",
        input.answer.verdict,
        input.answer.confidence,
        cleanReason(input.answer.reason, MODERATION_REASON_CHARS),
        input.action,
        input.model,
        input.failure,
        input.decisionId,
      );
      if (input.answer.verdict === "pass" && input.action === "none") return [];
      // An internal service account's alerts are skipped, except a block: the owner must still hear about it.
      if (input.action !== "blocked" && internalAmong(sql, [input.githubId]).length > 0) return [];
      if (input.action !== "blocked" && !this.#markAlert(`use-high:${input.githubId}:${day}`, input.now)) return [];
      const login = sql.exec<{ login: string }>("SELECT login FROM people WHERE github_id = ?", input.githubId).toArray()[0]?.login ?? String(input.githubId);
      const alert = moderationAlert({ login, githubId: input.githubId, ...input.answer, action: input.action, mode: input.mode, label: input.label, blockUrl: input.blockUrl });
      return alert ? [alert] : [];
    });
  }

  // ─── Token allocator (allocator.ts, allocator-store.ts) ──────────────────

  async claimAllocation(input: { githubId: number; fromTokens: number; now: number }): Promise<number | null> {
    return this.ctx.storage.transactionSync(() => claimAllocation(this.ctx.storage.sql, { ...input, model: ALLOCATOR_MODEL }));
  }

  async allocatorStatus(input: { githubId: number; fromTokens: number; now: number }): Promise<{ id: number; outcome: AllocatorOutcome; at: number } | null> {
    return allocatorStatus(this.ctx.storage.sql, input);
  }

  /** Every person's allocator step and grace, for GET /admin/people (one read, not one per person). */
  async allocatorStates(): Promise<Map<number, AllocatorState>> {
    return allocatorStates(this.ctx.storage.sql);
  }

  async allocatorFacts(input: { githubId: number; now: number }): Promise<AllocatorFacts | undefined> {
    return allocatorFacts(this.ctx.storage.sql, input);
  }

  /** A decision's end; its model call's cost goes to the internal spend bucket, like moderation reviews. */
  async finishAllocation(input: FinishInput): Promise<AllocatorState | null> {
    return this.ctx.storage.transactionSync(() => {
      if (input.tokens > 0) this.#recordInternalSpend({ upstream: "openrouter", tokens: input.tokens, cashUsd: input.cashUsd, creditUsd: 0, now: input.now });
      return finishAllocation(this.ctx.storage.sql, input);
    });
  }

  async allocatorGrace(input: { githubId: number; fromTokens: number; graceTokens: number; reason: string; now: number }): Promise<AllocatorState | null> {
    return this.ctx.storage.transactionSync(() => allocatorGrace(this.ctx.storage.sql, { ...input, model: ALLOCATOR_MODEL }));
  }

  /** GET /admin/allocator: decisions since `since`, newest first, and counts per day. */
  async allocatorReport(input: { since: number; limit: number; days: number; now: number }): Promise<{ decisions: AllocatorRow[]; daily: Array<{ date: string } & AllocatorCounts> }> {
    const sql = this.ctx.storage.sql;
    return { decisions: allocatorDecisions(sql, input), daily: allocatorDaily(sql, input.now, input.days) };
  }

  /** ENG-1022: paid_review decisions for this account in the window, including one just finished. */
  async paidReviewCount(input: { githubId: number; since: number }): Promise<number> {
    return this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM moderation_decisions WHERE github_id = ? AND action = 'paid_review' AND created_at >= ?", input.githubId, input.since)
      .one().n;
  }

  /** Moderation decisions since `since`, newest first, optionally one verdict (GET /admin/moderation). */
  async moderationDecisions(input: { since: number; verdict?: ModerationVerdict; limit: number }): Promise<ModerationRow[]> {
    return this.ctx.storage.sql
      .exec<{ github_id: number; login: string | null; label_id: number | null; session_id: string | null; category: string; verdict: string; confidence: number; reason: string; action: string; model: string; error: string | null; created_at: number }>(
        `SELECT m.github_id, p.login, m.label_id, m.session_id, m.category, m.verdict, m.confidence, m.reason, m.action, m.model, m.error, m.created_at
         FROM moderation_decisions m LEFT JOIN people p ON p.github_id = m.github_id
         WHERE m.created_at >= ? AND (? IS NULL OR m.verdict = ?)
         ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
        input.since,
        input.verdict ?? null,
        input.verdict ?? null,
        input.limit,
      )
      .toArray()
      .map((row) => {
        return {
          githubId: row.github_id,
          login: row.login,
          labelId: row.label_id,
          sessionId: row.session_id,
          category: row.category,
          verdict: row.verdict,
          confidence: row.confidence,
          reason: row.reason,
          action: row.action,
          model: row.model,
          error: row.error,
          at: row.created_at,
        };
      });
  }

  /** Moderation reviews in [from, until), by verdict, and how many blocked (the daily digest). */
  #moderationDay(from: number, until: number): { block: number; watch: number; pass: number; blocked: number } | undefined {
    const row = this.ctx.storage.sql
      .exec<{ total: number; block: number | null; watch: number | null; pass: number | null; blocked: number | null }>(
        `SELECT COUNT(*) AS total, SUM(verdict = 'block') AS block, SUM(verdict = 'watch') AS watch, SUM(verdict = 'pass') AS pass, SUM(action = 'blocked') AS blocked
         FROM moderation_decisions WHERE created_at >= ? AND created_at < ? AND category != 'provider-refusal'`,
        from,
        until,
      )
      .one();
    if (row.total === 0) return undefined;
    return { block: row.block ?? 0, watch: row.watch ?? 0, pass: row.pass ?? 0, blocked: row.blocked ?? 0 };
  }

  /** Holds (person, session) and the person for the rest of the UTC day off GPT-6 (security-route.ts). */
  #holdOffGpt6(githubId: number, sessionId: string | null, now: number, source: string): void {
    const sql = this.ctx.storage.sql;
    const keys = [`d:${Math.floor(now / DAY_MS)}`, ...(sessionId ? [`s:${sessionId}`] : [])];
    for (const key of keys) {
      sql.exec("INSERT INTO gpt6_holds (github_id, hold_key, source, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (github_id, hold_key) DO NOTHING", githubId, key, source, now);
    }
  }

  /**
   * A GPT-6 request from a non-admin while `securityOffGpt6` is on: whether it is refused as
   * security work. `signal` is the pre-check's matching rule for this request (it adds the holds
   * first); otherwise, whether this session or the person today is already held. A refusal is
   * counted per UTC day, person and session.
   */
  async gpt6SecurityCheck(input: { githubId: number; sessionId: string | null; now: number; signal?: string }): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    return this.ctx.storage.transactionSync(() => {
      this.#pruneUses(input.now, day);
      if (input.signal) this.#holdOffGpt6(input.githubId, input.sessionId, input.now, `precheck:${input.signal}`);
      const held =
        input.signal !== undefined ||
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM gpt6_holds WHERE github_id = ? AND (hold_key = ? OR hold_key = ?)",
            input.githubId,
            `d:${day}`,
            input.sessionId ? `s:${input.sessionId}` : `d:${day}`,
          )
          .one().n > 0;
      if (!held) return false;
      sql.exec(
        `INSERT INTO security_refusals_daily (day, github_id, session_key, n) VALUES (?, ?, ?, 1)
         ON CONFLICT (day, github_id, session_key) DO UPDATE SET n = n + 1`,
        day,
        input.githubId,
        input.sessionId ?? "",
      );
      return true;
    });
  }

  // ─── GPT-6's trust gate and pre-send checks (gpt6-trust.ts, presend-guard.ts) ───

  /** One non-admin's GPT-6 trust (cached for an hour). */
  async gpt6Trust(input: { githubId: number; now: number }): Promise<Trust> {
    return this.ctx.storage.transactionSync(() => personTrust(this.ctx.storage.sql, input.githubId, input.now));
  }

  /** Everyone's GPT-6 trust, worked out now (admin views). */
  async gpt6TrustAll(input: { now: number; adminIds: number[] }): Promise<Map<number, Trust>> {
    return everyonesTrust(this.ctx.storage.sql, input.now, new Set(input.adminIds));
  }

  /**
   * One pre-send check's outcome: its daily counters, the safeguard call's cost in the internal
   * spend bucket, and for a flag a high-risk use label (model "presend:<checker>"), which holds
   * the session and the person's day off GPT-6 and claims a moderation review. Never content.
   */
  async recordGpt6Guard(input: {
    githubId: number;
    sessionId: string | null;
    client?: UseClient;
    outcomes: GuardOutcome[];
    flaggedBy?: Checker;
    spend?: { tokens: number; cashUsd: number };
    now: number;
    blockUrl: string;
    moderation?: ModerationLimits;
  }): Promise<LabelOutcome> {
    let outcome: LabelOutcome = { alerts: [] };
    this.ctx.storage.transactionSync(() => {
      countGuard(this.ctx.storage.sql, input.outcomes, input.now);
      if (input.spend && (input.spend.tokens > 0 || input.spend.cashUsd > 0)) {
        this.#recordInternalSpend({ upstream: "openrouter", tokens: input.spend.tokens, cashUsd: input.spend.cashUsd, creditUsd: 0, now: input.now });
      }
      if (!input.flaggedBy) return;
      const model = `presend:${input.flaggedBy}`;
      outcome = this.#storeUseLabel({
        githubId: input.githubId,
        sessionId: input.sessionId,
        client: input.client,
        label: { use: `Pre-send check flagged (${input.flaggedBy})`, risk: "high", category: "other" },
        model,
        now: input.now,
        blockUrl: input.blockUrl,
        source: model,
        moderation: input.moderation,
      });
    });
    return outcome;
  }

  /** The pre-send counters per UTC day in [from, to), and how many people are trusted for GPT-6 now. */
  async gpt6GuardMetrics(input: { from: number; to: number; now: number; adminIds: number[] }): Promise<{ days: Array<Record<string, number | string>>; trustedPeople: number }> {
    const sql = this.ctx.storage.sql;
    const trust = everyonesTrust(sql, input.now, new Set(input.adminIds));
    let trustedPeople = 0;
    for (const [githubId, answer] of trust) if (answer.trusted && !input.adminIds.includes(githubId)) trustedPeople++;
    return { days: guardDays(sql, input.from, input.to, GUARD_OUTCOMES), trustedPeople };
  }

  /**
   * Recent descriptions, newest first, with the person's login: those at `minRisk` or worse
   * ("none": all) since `since`, at most `limit`.
   */
  async useDescriptions(input: { since: number; minRisk: "none" | "low" | "high"; limit: number; githubId?: number }): Promise<UseRow[]> {
    const risks = input.minRisk === "high" ? ["high"] : input.minRisk === "low" ? ["low", "high"] : ["none", "low", "high"];
    return this.ctx.storage.sql
      .exec<{ github_id: number; login: string | null; session_id: string | null; client: string | null; use: string; risk: string; category: string; model: string; created_at: number }>(
        `SELECT d.github_id, p.login, d.session_id, d.client, d.use, d.risk, d.category, d.model, d.created_at
         FROM use_descriptions d LEFT JOIN people p ON p.github_id = d.github_id
         WHERE d.created_at >= ? AND d.risk IN (SELECT value FROM json_each(?)) AND (? IS NULL OR d.github_id = ?)
         ORDER BY d.created_at DESC, d.id DESC LIMIT ?`,
        input.since,
        JSON.stringify(risks),
        input.githubId ?? null,
        input.githubId ?? null,
        input.limit,
      )
      .toArray()
      .map((row) => ({ githubId: row.github_id, login: row.login, sessionId: row.session_id, client: useClientOf(row.client), use: row.use, risk: row.risk, category: row.category, model: row.model, at: row.created_at }));
  }

  /** Per person: the latest description, and the worst risk since `since` (this week, for the admin people list). */
  async useSummaries(since: number): Promise<Map<number, { use: string; at: number; worstRisk: string | null }>> {
    const sql = this.ctx.storage.sql;
    const out = new Map<number, { use: string; at: number; worstRisk: string | null }>();
    const latest = sql
      .exec<{ github_id: number; use: string; created_at: number }>(
        `SELECT d.github_id, d.use, d.created_at FROM use_descriptions d
         WHERE d.id = (SELECT d2.id FROM use_descriptions d2 WHERE d2.github_id = d.github_id ORDER BY d2.created_at DESC, d2.id DESC LIMIT 1)`,
      )
      .toArray();
    for (const row of latest) out.set(row.github_id, { use: row.use, at: row.created_at, worstRisk: null });
    const worst = sql
      .exec<{ github_id: number; rank: number }>(
        `SELECT github_id, MAX(CASE risk WHEN 'high' THEN 2 WHEN 'low' THEN 1 ELSE 0 END) AS rank FROM use_descriptions WHERE created_at >= ? GROUP BY github_id`,
        since,
      )
      .toArray();
    for (const row of worst) {
      const entry = out.get(row.github_id);
      if (entry) entry.worstRisk = row.rank === 2 ? "high" : row.rank === 1 ? "low" : "none";
    }
    return out;
  }

  async creditPausedAlert(balance: number, now: number, provider: "luminal" | "openai" = "luminal"): Promise<Alert | undefined> {
    // ENG-834: a credit set to 0 (or negative) means the provider is switched off on purpose, not used up.
    if (balance <= 0) return undefined;
    if (!this.#markAlert(`credit-paused:${provider}:${balance}`, now)) return undefined;
    const spend = this.#spendSync(now);
    return creditPausedAlert(provider === "openai" ? spend.openaiCreditUsedUsd : spend.creditUsedUsd, balance, provider === "openai" ? "OpenAI" : "Luminal");
  }

  /** ENG-821: durable dedupe only; observations contain no API keys or caller state. */
  async internalRoutingAlerts(now: number, models: ModelAvailability[], budgets: WeeklyBudget[]): Promise<Alert[]> {
    return this.ctx.storage.transactionSync(() => internalAlerts(this.ctx.storage.sql, now, models, budgets));
  }

  /** Reporting only, over indexed minute buckets. No raw-log backfill; safety is unchanged. */
  async upstreamFailureBreakdown(now: number, windowMinutes = 2): Promise<Array<{ upstream: string; model: string; timeouts: number; providerFailures: number; contentTimeouts?: number }>> {
    return this.ctx.storage.sql.exec<{ upstream: string; model: string; timeouts: number; providerFailures: number; contentTimeouts: number }>(
      "SELECT upstream, model, SUM(timeouts) AS timeouts, SUM(provider_failures) AS providerFailures, SUM(content_timeouts) AS contentTimeouts FROM upstream_failure_observations WHERE minute > ? AND minute <= ? GROUP BY upstream, model",
      Math.floor(now / 60_000) - Math.max(1, Math.min(60, Math.floor(windowMinutes) || 2)), Math.floor(now / 60_000),
    ).toArray().map(({ contentTimeouts, ...row }) => ({ ...row, ...(contentTimeouts > 0 ? { contentTimeouts } : {}) }));
  }

  /**
   * Runway alerts (runway.ts), for the 10-minute cron: the conditions that hold now and haven't
   * been emailed today, in one alert, each marked sent for the UTC day. Undefined when there is
   * nothing new, or `runwayAlerts` is off.
   */
  async runwayAlerts(now: number, envPolicy: Policy): Promise<Alert | undefined> {
    const policy = this.#policy(envPolicy);
    if (policy.runwayAlerts !== true) return undefined;
    const sql = this.ctx.storage.sql;
    const spend = this.#spendSync(now);
    const since = now - DAY_MS;
    // Free spend in the last 24 hours, as the caps count it: OpenRouter cash, every other upstream's credit.
    const day = sql
      .exec<{ usd: number | null }>(
        "SELECT SUM(CASE WHEN upstream = 'openrouter' THEN cost_usd ELSE credit_usd END) AS usd FROM requests WHERE at > ? AND is_admin = 0 AND paid = 0",
        since,
      )
      .toArray()[0];
    // Each provider's credit burn in the last 24 hours: every request and speed probe.
    const burn = new Map<string, number>();
    for (const row of sql.exec<{ upstream: string; usd: number | null }>("SELECT upstream, SUM(credit_usd) AS usd FROM requests WHERE at > ? GROUP BY upstream", since).toArray()) {
      burn.set(row.upstream, row.usd ?? 0);
    }
    for (const row of sql.exec<{ provider: string; usd: number | null }>("SELECT provider, SUM(cost_usd) AS usd FROM provider_probes WHERE at > ? GROUP BY provider", since).toArray()) {
      burn.set(row.provider, (burn.get(row.provider) ?? 0) + (row.usd ?? 0));
    }
    const used = providerSpend(sql, now, spend).usedUsd;
    const findings = runwayFindings({
      now,
      weekStart: spend.weekStart,
      weekEnd: spend.resetsAt,
      weekUsd: spend.capWeekUsd,
      dayUsd: day?.usd ?? 0,
      totalUsd: spend.capTotalUsd,
      weeklyCapUsd: policy.globalWeeklyUsdCap,
      totalCapUsd: policy.globalTotalUsdCap,
      providers: PROVIDERS.map((spec) => ({
        id: spec.id,
        name: spec.name,
        balanceUsd: providerSettings(policy as unknown as ProviderConfig, spec.id).creditUsd ?? 0,
        usedUsd: used[spec.id] ?? 0,
        dayUsd: burn.get(spec.id) ?? 0,
      })),
      alertDays: policy.runwayAlertDays ?? 0,
      totalCapShare: policy.runwayTotalCapShare ?? 0,
    });
    const today = isoDay(now);
    // Older days' marks aren't needed again.
    sql.exec("DELETE FROM alerts_sent WHERE key LIKE 'runway:%' AND at < ?", now - 7 * DAY_MS);
    const fresh = findings.filter((finding) => this.#markAlert(`runway:${finding.key}:${today}`, now));
    return fresh.length > 0 ? runwayAlert(fresh) : undefined;
  }

  /** The queue-started alert for an admission that queued the first person. */
  async queueStartedAlert(now: number, envPolicy: Policy): Promise<Alert> {
    const policy = this.#policy(envPolicy);
    const spend = this.#spendSync(now);
    const budget = creditBudget(policy);
    const weekCredit = budget.balanceUsd === policy.openaiCreditUsd && policy.openaiConfigured ? spend.openaiFreeCreditWeekUsd : spend.freeCreditWeekUsd;
    if (creditMode(policy) && budget.weeklyUsd !== undefined && weekCredit >= policy.queueThreshold * budget.weeklyUsd) {
      return queueStartedAlert(weekCredit, budget.weeklyUsd, "credit", budget.provider === "openai" ? "OpenAI" : "Luminal");
    }
    return queueStartedAlert(spend.capWeekUsd, policy.globalWeeklyUsdCap);
  }

  /**
   * Stores cleaned events; ids already stored for this person are ignored. Returns how many were
   * new. Each new one also goes into the rollups that outlive the raw events (`daily_activity`,
   * `person_events`, `person_event_types`).
   */
  async recordEvents(githubId: number, events: CleanEvent[], now: number): Promise<number> {
    let accepted = 0;
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      const types = new Map<string, number>();
      let sessions = 0;
      let started = 0;
      let durationMs = 0;
      let turns = 0;
      let lastAt: number | null = null;
      let sessionEvent = false;
      let multiTurn = sql.exec<{ multi_turn: number }>("SELECT multi_turn FROM person_events WHERE github_id = ?", githubId).toArray()[0]?.multi_turn === 1;
      const seen = (sessionId: string, type?: string) =>
        (type === undefined
          ? sql.exec("SELECT 1 FROM events WHERE github_id = ? AND session_id = ? LIMIT 1", githubId, sessionId)
          : sql.exec("SELECT 1 FROM events WHERE github_id = ? AND session_id = ? AND type = ? LIMIT 1", githubId, sessionId, type)
        ).toArray().length > 0;
      for (const event of events) {
        // A session id this person hasn't sent before is a new dl session.
        const newSession = event.sessionId !== null && !seen(event.sessionId);
        const newStart = event.type === "session.start" && event.sessionId !== null && !newSession && !seen(event.sessionId, "session.start");
        const inserted = sql
          .exec(
            `INSERT INTO events (github_id, id, type, session_id, at, props, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(github_id, id) DO NOTHING RETURNING id`,
            githubId,
            event.id,
            event.type,
            event.sessionId,
            event.at,
            JSON.stringify(event.props),
            now,
          )
          .toArray();
        if (inserted.length === 0) continue;
        accepted++;
        this.#addActivity(githubId, event.at, { requests: 0, events: 1, chargedTokens: 0, costUsd: 0, sessions: newSession ? 1 : 0, errorEvents: event.type === "error" ? 1 : 0 });
        types.set(event.type, (types.get(event.type) ?? 0) + 1);
        if (newSession) sessions++;
        if (event.type === "session.start" && event.sessionId !== null && (newSession || newStart)) started++;
        const props = event.props as { durationMs?: number; turns?: number };
        if (event.type === "session.end") {
          durationMs += props.durationMs ?? 0;
          turns += props.turns ?? 0;
        }
        lastAt = lastAt === null ? event.at : Math.max(lastAt, event.at);
        if (event.sessionId !== null) sessionEvent = true;
        // GPT-6 trust's multi-turn use (gpt6-trust.ts): a session with TRUST_MIN_TURNS turn.end events, or a session.end saying as many.
        if (!multiTurn && event.type === "turn.end" && event.sessionId !== null) {
          multiTurn = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE github_id = ? AND session_id = ? AND type = 'turn.end'", githubId, event.sessionId).one().n >= TRUST_MIN_TURNS;
        }
        if (!multiTurn && event.type === "session.end") multiTurn = (props.turns ?? 0) >= TRUST_MIN_TURNS;
      }
      if (accepted === 0) return;
      // A new session event covers the requests before it, pruned ones included (abuse.ts outsideDl).
      sql.exec(
        `INSERT INTO person_events (github_id, sessions, sessions_started, duration_ms, turns, last_at, multi_turn, session_received_at, dl_only_carry)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT (github_id) DO UPDATE SET sessions = sessions + excluded.sessions, sessions_started = sessions_started + excluded.sessions_started,
           duration_ms = duration_ms + excluded.duration_ms, turns = turns + excluded.turns, last_at = MAX(COALESCE(last_at, excluded.last_at), excluded.last_at),
           multi_turn = MAX(multi_turn, excluded.multi_turn),
           session_received_at = CASE WHEN excluded.session_received_at IS NULL THEN session_received_at ELSE MAX(COALESCE(session_received_at, 0), excluded.session_received_at) END,
           dl_only_carry = CASE WHEN excluded.session_received_at IS NULL THEN dl_only_carry ELSE 0 END`,
        githubId,
        sessions,
        started,
        durationMs,
        turns,
        lastAt,
        multiTurn ? 1 : 0,
        sessionEvent ? now : null,
      );
      for (const [type, n] of types) {
        sql.exec("INSERT INTO person_event_types (github_id, type, n) VALUES (?, ?, ?) ON CONFLICT (github_id, type) DO UPDATE SET n = n + excluded.n", githubId, type, n);
      }
    });
    return accepted;
  }

  /** RAW_LOG_KEEP_DAYS with the admin override applied, always within the allowed range (never "everything"). */
  #keepDays(envKeepDays: number): number {
    const days = applyOverrides({ rawLogKeepDays: envKeepDays }, this.#overrides()).rawLogKeepDays;
    return days > 0 && days <= RAW_LOG_MAX_KEEP_DAYS ? Math.max(RAW_LOG_MIN_KEEP_DAYS, days) : RAW_LOG_MAX_KEEP_DAYS;
  }

  /**
   * One bounded step of the raw log's retention: deletes at most PRUNE_BATCH_ROWS of the oldest
   * `requests`, `provider_attempts` (the ENG-514 ledger, which has no rollup of its own) and
   * `events` from before the kept whole UTC days (`rawLogKeepDays`, at most
   * RAW_LOG_MAX_KEEP_DAYS). Nothing is lost that a reader needs: every all-time number reads the
   * rollups `recordRequest` and `recordEvents` keep, and the stop-loss reads only the current week.
   * Just before the first row of a UTC day goes, that day's latency percentiles are kept
   * (`latency_daily`), and pruned free requests no session event covered are carried for the
   * dl-only check (abuse.ts outsideDl). `more`: call again.
   */
  async pruneRawLogs(now: number, envKeepDays: number): Promise<{ keepDays: number; requests: number; attempts: number; events: number; more: boolean }> {
    const keepDays = this.#keepDays(envKeepDays);
    const cutoff = (Math.floor(now / DAY_MS) - keepDays) * DAY_MS;
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      // ENG-1148: while the supplier_cost_daily backfill is not done, only requests ids at or
      // below its cursor (already copied) may be pruned; ids above it wait for the backfill.
      const backfilled = sql.exec("SELECT 1 FROM settings WHERE key = ?", SUPPLIER_COST_BACKFILLED).toArray().length > 0;
      const cursorRaw = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", SUPPLIER_COST_BACKFILL_CURSOR).toArray()[0]?.value;
      const cursorParsed = cursorRaw === undefined ? Number.NaN : Number(cursorRaw);
      const backfilledId = backfilled ? Number.MAX_SAFE_INTEGER : Number.isFinite(cursorParsed) ? Math.floor(cursorParsed) : 0;
      const rows = sql
        .exec<{ id: number; github_id: number; at: number; is_admin: number; paid: number; via_key: number }>(
          "SELECT id, github_id, at, is_admin, paid, via_key FROM requests WHERE at < ? AND id <= ? ORDER BY at LIMIT ?",
          cutoff,
          backfilledId,
          PRUNE_BATCH_ROWS,
        )
        .toArray();
      for (const day of new Set(rows.map((row) => Math.floor(row.at / DAY_MS)))) {
        if (sql.exec("SELECT 1 FROM latency_daily WHERE day = ?", day).toArray().length > 0) continue;
        const sorted = sql
          .exec<{ latency_ms: number }>("SELECT latency_ms FROM requests WHERE at >= ? AND at < ? AND latency_ms IS NOT NULL ORDER BY latency_ms", day * DAY_MS, (day + 1) * DAY_MS)
          .toArray()
          .map((row) => row.latency_ms);
        sql.exec("INSERT INTO latency_daily (day, p50, p95) VALUES (?, ?, ?)", day, percentile(sorted, 50), percentile(sorted, 95));
      }
      const uncovered = new Map<number, number[]>();
      for (const row of rows) {
        if (!countedRequest(row)) continue;
        const list = uncovered.get(row.github_id) ?? [];
        list.push(row.at);
        uncovered.set(row.github_id, list);
      }
      for (const [githubId, times] of uncovered) {
        const facts = sql.exec<{ session_received_at: number | null }>("SELECT session_received_at FROM person_events WHERE github_id = ?", githubId).toArray()[0];
        const last = facts?.session_received_at ?? null;
        const coveredUntil = last === null ? -1 : last + DL_ONLY_WINDOW_MS;
        const n = times.filter((at) => at > coveredUntil).length;
        if (n === 0) continue;
        sql.exec(
          `INSERT INTO person_events (github_id, sessions, sessions_started, duration_ms, turns, last_at, multi_turn, session_received_at, dl_only_carry)
           VALUES (?, 0, 0, 0, 0, NULL, 0, NULL, MIN(?, ?))
           ON CONFLICT (github_id) DO UPDATE SET dl_only_carry = MIN(dl_only_carry + excluded.dl_only_carry, ${DL_ONLY_MIN_REQUESTS})`,
          githubId,
          n,
          DL_ONLY_MIN_REQUESTS,
        );
      }
      // ENG-1148: the per-account supplier cost rollup (supplier_cost_daily) keeps
      // SUPPLIER_COST_KEEP_DAYS UTC days (60), longer than the raw log. Pre-deploy requests are
      // copied by backfillSupplierCostDaily (the tick), which the id cap above waits for. Whole
      // days older than the keep window are dropped here too, independent of keepDays.
      pruneSupplierCostDaily(sql, now);
      if (rows.length > 0) {
        // ENG-902: preserve the selected rows' financial detail before deleting them. The selected
        // ids are copied and verified; if any row is not preserved, throw so the transaction rolls
        // back and nothing is deleted (the alarm retries next tick).
        const ids = JSON.stringify(rows.map((row) => row.id));
        sql.exec(
          `INSERT OR IGNORE INTO request_finance (id, at, account_id, is_admin, model, provider, status, upstream_outcome, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, charged_usd, supplier_cash_usd, supplier_credit_usd, currency, rate_provenance, schema_version)
           SELECT r.id, r.at, r.github_id, r.is_admin, r.model, COALESCE(r.upstream, 'openrouter'), r.status, r.upstream_outcome,
                  MAX(0, r.prompt_tokens), MAX(0, MIN(r.cached_tokens, r.prompt_tokens)), MAX(0, r.completion_tokens), r.charged_tokens, r.cost_usd,
                  CASE WHEN COALESCE(r.upstream, 'openrouter') = 'openrouter' THEN r.cost_usd ELSE NULL END,
                  CASE WHEN r.credit_usd IS NULL THEN NULL ELSE r.credit_usd END,
                  'USD',
                  CASE WHEN COALESCE(r.upstream, 'openrouter') = 'openrouter' THEN 'openrouter_cash' WHEN r.credit_usd IS NOT NULL THEN 'recorded_credit' ELSE 'unrecorded' END,
                  1
             FROM requests r WHERE r.id IN (SELECT value FROM json_each(?))`,
          ids,
        );
        const missing = sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM requests WHERE id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT id FROM request_finance)",
            ids,
          )
          .toArray()[0]?.n ?? 0;
        if (missing > 0) throw new Error("request_finance_preservation_failed");
        sql.exec("DELETE FROM requests WHERE id IN (SELECT value FROM json_each(?))", ids);
      }
      // ENG-514: the provider-attempt ledger is raw log too, with no rollup to fall back on.
      const attempts = sql.exec("DELETE FROM provider_attempts WHERE id IN (SELECT id FROM provider_attempts WHERE at < ? ORDER BY at LIMIT ?) RETURNING 1", cutoff, PRUNE_BATCH_ROWS).toArray().length;
      const events = sql.exec("DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE at < ? ORDER BY at LIMIT ?) RETURNING 1", cutoff, PRUNE_BATCH_ROWS).toArray().length;
      const more = rows.length === PRUNE_BATCH_ROWS || attempts === PRUNE_BATCH_ROWS || events === PRUNE_BATCH_ROWS;
      if (rows.length > 0 || events > 0) {
        const before = this.#pruned();
        sql.exec(
          "INSERT INTO settings (key, value) VALUES ('raw_log:pruned', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          JSON.stringify({ at: now, requests: before.requests + rows.length, events: before.events + events }),
        );
      }
      return { keepDays, requests: rows.length, attempts, events, more };
    });
  }

  /**
   * ENG-514 slice 2: the provider-attempt ledger's view for the stop-loss admin page. The cohort
   * is every uncapped attempt this week (uncapped = 1); all plans are every attempt this week.
   * Counts and dollars only.
   */
  async deepseekTestReport(input: { now: number }): Promise<{
    weekStart: number;
    cohort: { actualUsd: number; shadowUsd: number; incrementalUsd: number; attempts: number; accounts: number; internalActualUsd: number; externalActualUsd: number };
    allPlans: { actualUsd: number; attempts: number };
    days: Array<{ date: string; cohortActualUsd: number; allActualUsd: number }>;
    accounts: Array<{ githubId: number; plan: string; actualUsd: number; shadowUsd: number; incrementalUsd: number; attempts: number; lastAt: number }>;
  }> {
    const sql = this.ctx.storage.sql;
    const week = weekStart(input.now);
    const row = sql
      .exec<{ actual: number | null; shadow: number | null; incremental: number | null; attempts: number; accounts: number; internal: number | null; external: number | null }>(
        `SELECT SUM(actual_usd) AS actual, SUM(shadow_usd) AS shadow, SUM(incremental_usd) AS incremental, COUNT(*) AS attempts,
                COUNT(DISTINCT github_id) AS accounts,
                SUM(CASE WHEN internal = 1 THEN actual_usd ELSE 0 END) AS internal,
                SUM(CASE WHEN internal = 0 THEN actual_usd ELSE 0 END) AS external
           FROM provider_attempts WHERE week_start = ? AND uncapped = 1`,
        week,
      )
      .toArray()[0];
    const all = sql.exec<{ actual: number | null; attempts: number }>("SELECT SUM(actual_usd) AS actual, COUNT(*) AS attempts FROM provider_attempts WHERE week_start = ?", week).toArray()[0];
    const since = Math.floor(input.now / DAY_MS) * DAY_MS - 6 * DAY_MS;
    const days = sql
      .exec<{ day: number; cohort: number | null; total: number | null }>(
        `SELECT (at / ${DAY_MS}) * ${DAY_MS} AS day,
                SUM(CASE WHEN uncapped = 1 THEN actual_usd ELSE 0 END) AS cohort,
                SUM(actual_usd) AS total
           FROM provider_attempts WHERE at >= ? GROUP BY day ORDER BY day`,
        since,
      )
      .toArray()
      .map((entry) => ({ date: new Date(entry.day).toISOString().slice(0, 10), cohortActualUsd: entry.cohort ?? 0, allActualUsd: entry.total ?? 0 }));
    // ENG-1199: one row per (account, plan), not MAX(plan) over strings ('starter' sorts above
    // 'plus'/'max'/'lite'/'free'). The top 100 accounts by spend, each with its plan breakdown.
    const accounts = sql
      .exec<{ github_id: number; plan: string; actual: number | null; shadow: number | null; incremental: number | null; attempts: number; last: number | null }>(
        `SELECT github_id, plan, SUM(actual_usd) AS actual, SUM(shadow_usd) AS shadow, SUM(incremental_usd) AS incremental, COUNT(*) AS attempts, MAX(at) AS last
           FROM provider_attempts WHERE week_start = ? AND uncapped = 1 AND github_id IN (
             SELECT github_id FROM provider_attempts WHERE week_start = ? AND uncapped = 1 GROUP BY github_id ORDER BY SUM(actual_usd) DESC LIMIT 100
           )
           GROUP BY github_id, plan ORDER BY actual DESC, github_id, plan`,
        week,
        week,
      )
      .toArray()
      .map((entry) => ({ githubId: entry.github_id, plan: entry.plan, actualUsd: entry.actual ?? 0, shadowUsd: entry.shadow ?? 0, incrementalUsd: entry.incremental ?? 0, attempts: entry.attempts, lastAt: entry.last ?? 0 }));
    return {
      weekStart: week,
      cohort: {
        actualUsd: row?.actual ?? 0,
        shadowUsd: row?.shadow ?? 0,
        incrementalUsd: row?.incremental ?? 0,
        attempts: row?.attempts ?? 0,
        accounts: row?.accounts ?? 0,
        internalActualUsd: row?.internal ?? 0,
        externalActualUsd: row?.external ?? 0,
      },
      allPlans: { actualUsd: all?.actual ?? 0, attempts: all?.attempts ?? 0 },
      days,
      accounts,
    };
  }

  /** Raw log rows pruned so far, and when the last were. */
  #pruned(): { at: number | null; requests: number; events: number } {
    const raw = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'raw_log:pruned'").toArray()[0]?.value;
    if (!raw) return { at: null, requests: 0, events: 0 };
    const parsed = JSON.parse(raw) as { at?: number; requests?: number; events?: number };
    return { at: parsed.at ?? null, requests: parsed.requests ?? 0, events: parsed.events ?? 0 };
  }

  /**
   * The Directory's storage for GET /admin/metrics: the database's size in bytes (null where the
   * runtime doesn't say), the rows in its biggest tables, the raw log's oldest rows and retention.
   */
  #storage(envKeepDays: number | undefined): Record<string, unknown> {
    const sql = this.ctx.storage.sql;
    const rows = Object.fromEntries(STORAGE_TABLES.map((table) => [table, sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n]));
    const oldest = (table: string) => {
      const at = sql.exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM ${table}`).one().at;
      return at === null ? null : new Date(at).toISOString();
    };
    const pruned = this.#pruned();
    return {
      databaseBytes: databaseSize(sql),
      rawLogKeepDays: envKeepDays === undefined ? null : this.#keepDays(envKeepDays),
      oldestRequestAt: oldest("requests"),
      oldestEventAt: oldest("events"),
      pruned: { requests: pruned.requests, events: pruned.events, lastAt: pruned.at === null ? null : new Date(pruned.at).toISOString() },
      rows,
    };
  }

  /**
   * Counts one outcome of the sign-up GitHub activity check's contribution lookup. Returns the
   * alert when GitHub errors reach GITHUB_CHECK_ERROR_ALERT today (once a day).
   */
  async countGithubCheck(outcome: GithubCheckOutcome, now: number): Promise<Alert | undefined> {
    const day = Math.floor(now / DAY_MS);
    const n =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          `INSERT INTO github_checks_daily (day, outcome, n) VALUES (?, ?, 1)
           ON CONFLICT (day, outcome) DO UPDATE SET n = n + 1 RETURNING n`,
          day,
          outcome,
        )
        .toArray()[0]?.n ?? 0;
    if (outcome !== "error" || n < GITHUB_CHECK_ERROR_ALERT) return undefined;
    return this.#markAlert(`github-check-errors:${day}`, now) ? githubCheckErrorAlert(n) : undefined;
  }

  /** Adds one to the day's count of a web sign-up step (web-signup.ts). */
  async countWebStep(step: WebStep, day: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO web_funnel_daily (day, step, n) VALUES (?, ?, 1) ON CONFLICT (day, step) DO UPDATE SET n = n + 1",
      day,
      step,
    );
  }

  /**
   * Adds one to the day's count of a refusal or gate for a client (refusals.ts). `subject` (a GitHub id, when
   * known) only counts distinct people: it is hashed with the day's random salt, and the hashes
   * and the salt are dropped once the day is over. Nothing about who is kept.
   */
  async countRefusal(reason: string, client: string, now: number, subject?: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(now / DAY_MS);
    this.#pruneRefusals(day);
    sql.exec("INSERT INTO refusals_daily (day, reason, client, n) VALUES (?, ?, ?, 1) ON CONFLICT (day, reason, client) DO UPDATE SET n = n + 1", day, reason, client);
    if (subject === undefined) return;
    let salt = sql.exec<{ salt: string }>("SELECT salt FROM refusal_salts WHERE day = ?", day).toArray()[0]?.salt;
    if (!salt) {
      salt = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      sql.exec("INSERT OR IGNORE INTO refusal_salts (day, salt) VALUES (?, ?)", day, salt);
      salt = sql.exec<{ salt: string }>("SELECT salt FROM refusal_salts WHERE day = ?", day).toArray()[0]!.salt;
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${subject}`));
    const hash = [...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("");
    // No await from here on: the check and the two writes happen together.
    if (sql.exec("SELECT 1 FROM refusal_people WHERE day = ? AND reason = ? AND client = ? AND hash = ?", day, reason, client, hash).toArray().length > 0) return;
    sql.exec("INSERT INTO refusal_people (day, reason, client, hash) VALUES (?, ?, ?, ?)", day, reason, client, hash);
    sql.exec("UPDATE refusals_daily SET people = people + 1 WHERE day = ? AND reason = ? AND client = ?", day, reason, client);
  }

  /** Refusal counts for UTC days `fromDay` to `toDay` (inclusive; default: all kept), oldest first. */
  async refusals(fromDay = 0, toDay = Number.MAX_SAFE_INTEGER): Promise<RefusalRow[]> {
    return this.ctx.storage.sql
      .exec<RefusalRow>("SELECT day, reason, client, n AS count, people FROM refusals_daily WHERE day >= ? AND day <= ? ORDER BY day, reason, client", fromDay, toDay)
      .toArray();
  }

  /**
   * Adds one to today's count of a provider refusal (provider-refusals.ts, ENG-615). `reason` is
   * the sanitised identifier only; the provider's message and the request are never passed here.
   */
  async countProviderRefusal(input: { upstream: string; model: string; status: number; reason: string; githubId: number; now: number }): Promise<void> {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(input.now / DAY_MS);
    this.#pruneProviderRefusals(day);
    sql.exec(
      `INSERT INTO provider_refusals_daily (day, upstream, model, status, reason, github_id, n) VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (day, upstream, model, status, reason, github_id) DO UPDATE SET n = n + 1`,
      day,
      input.upstream,
      input.model,
      input.status,
      input.reason,
      input.githubId,
    );
  }

  /** Provider refusal rows for UTC days `fromDay` to `toDay` (inclusive), oldest first. */
  async providerRefusals(fromDay: number, toDay: number): Promise<ProviderRefusalRow[]> {
    return this.ctx.storage.sql
      .exec<ProviderRefusalRow>(
        "SELECT day, upstream, model, status, reason, github_id AS githubId, n AS count FROM provider_refusals_daily WHERE day >= ? AND day <= ? ORDER BY day, upstream, model, status, reason, github_id",
        fromDay,
        toDay,
      )
      .toArray();
  }

  /** The top accounts by provider refusals since `since` (epoch ms), with login and newest reason. Admins left out. */
  async providerRefusalAccounts(input: { since: number; limit: number; adminIds: readonly number[] }): Promise<ProviderRefusalAccount[]> {
    const rows = this.ctx.storage.sql
      .exec<{ github_id: number; login: string | null; reason: string; n: number }>(
        `SELECT r.github_id, p.login, r.reason, r.n AS n
           FROM provider_refusals_daily r LEFT JOIN people p ON p.github_id = r.github_id
          WHERE r.day >= ? AND r.github_id != 0 AND ${notAdmin("r.github_id")}
          ORDER BY r.day DESC, r.n DESC`,
        Math.floor(input.since / DAY_MS),
        JSON.stringify([...input.adminIds]),
      )
      .toArray();
    const byPerson = new Map<number, ProviderRefusalAccount>();
    for (const row of rows) {
      let person = byPerson.get(row.github_id);
      if (!person) byPerson.set(row.github_id, (person = { githubId: row.github_id, login: row.login, count: 0, lastReason: null }));
      person.count += row.n;
      if (person.lastReason === null && row.reason !== "") person.lastReason = row.reason;
    }
    return [...byPerson.values()]
      .sort((a, b) => b.count - a.count || String(a.login).localeCompare(String(b.login)))
      .slice(0, input.limit);
  }

  /**
   * ENG-477: referrals per UTC (Monday) week over [from, to), for the stats feed and the growth
   * scorecard, plus the latest rows for a hand check. Logins only, never emails or names.
   */
  async referralsReport(input: { from: number; to: number; recentLimit?: number }): Promise<{
    weeks: Array<{ weekStart: string; linksUsed: number; ok: number; self: number; unknownCode: number; sameNetwork: number }>;
    recent: Array<{ at: string; code: string; outcome: string; referred: string | null; referrer: string | null }>;
    totals: { linksUsed: number; ok: number; blocked: number };
  }> {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<{ at: number; outcome: string }>("SELECT at, outcome FROM referrals WHERE at >= ? AND at < ?", input.from, input.to).toArray();
    const weeks = new Map<number, { linksUsed: number; ok: number; self: number; unknownCode: number; sameNetwork: number }>();
    for (let week = weekStart(input.from); week < input.to; week += WEEK_MS) weeks.set(week, { linksUsed: 0, ok: 0, self: 0, unknownCode: 0, sameNetwork: 0 });
    for (const row of rows) {
      const week = weeks.get(weekStart(row.at));
      if (!week) continue;
      week.linksUsed++;
      if (row.outcome === "ok") week.ok++;
      else if (row.outcome === "self") week.self++;
      else if (row.outcome === "unknown_code") week.unknownCode++;
      else if (row.outcome === "same_network") week.sameNetwork++;
    }
    const recent = sql
      .exec<{ at: number; code: string; outcome: string; referred: string | null; referrer: string | null }>(
        `SELECT r.at, r.code, r.outcome, p.login AS referred, q.login AS referrer
           FROM referrals r
           LEFT JOIN people p ON p.github_id = r.referred_id
           LEFT JOIN people q ON q.github_id = r.referrer_id
          WHERE r.at >= ? AND r.at < ?
          ORDER BY r.at DESC LIMIT ?`,
        input.from,
        input.to,
        Math.min(Math.max(input.recentLimit ?? 20, 1), 100),
      )
      .toArray();
    const totals = { linksUsed: rows.length, ok: rows.filter((row) => row.outcome === "ok").length, blocked: 0 };
    totals.blocked = totals.linksUsed - totals.ok;
    return {
      weeks: [...weeks.entries()].map(([week, counts]) => ({ weekStart: isoDay(week), ...counts })),
      recent: recent.map((row) => ({ ...row, at: new Date(row.at).toISOString() })),
      totals,
    };
  }

  /** Once a UTC day: yesterday's hashes and salt go, and counts older than REFUSALS_KEEP_DAYS. */
  #pruneRefusals(day: number): void {
    const sql = this.ctx.storage.sql;
    const done = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'refusals:pruned_day'").toArray()[0]?.value;
    if (done === String(day)) return;
    sql.exec("DELETE FROM refusal_people WHERE day < ?", day);
    sql.exec("DELETE FROM refusal_salts WHERE day < ?", day);
    sql.exec("DELETE FROM refusals_daily WHERE day < ?", day - REFUSALS_KEEP_DAYS);
    sql.exec("INSERT INTO settings (key, value) VALUES ('refusals:pruned_day', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(day));
  }

  /** Once a UTC day: provider refusal counts older than PROVIDER_REFUSALS_KEEP_DAYS go. */
  #pruneProviderRefusals(day: number): void {
    const sql = this.ctx.storage.sql;
    const done = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'provider_refusals:pruned_day'").toArray()[0]?.value;
    if (done === String(day)) return;
    sql.exec("DELETE FROM provider_refusals_daily WHERE day < ?", day - PROVIDER_REFUSALS_KEEP_DAYS);
    sql.exec("INSERT INTO settings (key, value) VALUES ('provider_refusals:pruned_day', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(day));
  }

  /**
   * ENG-615: the day's accounts at or over PROVIDER_REFUSAL_ACCOUNT_THRESHOLD provider refusals,
   * for the digest line; a low-risk moderation case (category `provider-refusal`, action none) is
   * opened once per account per day, from stored counts and labels only. Nothing is blocked.
   */
  #providerRefusalDigest(from: number, admins: string): Array<{ login: string; count: number; topReason: string | null }> {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ github_id: number; login: string | null; reason: string; n: number }>(
        `SELECT r.github_id, p.login, r.reason, SUM(r.n) AS n
           FROM provider_refusals_daily r LEFT JOIN people p ON p.github_id = r.github_id
          WHERE r.day = ? AND r.github_id != 0 AND ${notAdmin("r.github_id")}
          GROUP BY r.github_id, r.reason`,
        Math.floor(from / DAY_MS),
        admins,
      )
      .toArray();
    const byPerson = new Map<number, { login: string; count: number; reasons: Map<string, number> }>();
    for (const row of rows) {
      let person = byPerson.get(row.github_id);
      if (!person) byPerson.set(row.github_id, (person = { login: row.login ?? String(row.github_id), count: 0, reasons: new Map() }));
      person.count += row.n;
      person.reasons.set(row.reason, (person.reasons.get(row.reason) ?? 0) + row.n);
    }
    return [...byPerson.entries()]
      .filter(([, person]) => person.count >= PROVIDER_REFUSAL_ACCOUNT_THRESHOLD)
      .map(([githubId, person]) => {
        const topReason = [...person.reasons.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || null;
        this.#openProviderRefusalCase(githubId, person.count, topReason, from);
        return { login: person.login, count: person.count, topReason };
      })
      .sort((a, b) => b.count - a.count || a.login.localeCompare(b.login));
  }

  /** One low-risk moderation case per account per day: stored labels only, action none, never a block. */
  #openProviderRefusalCase(githubId: number, count: number, topReason: string | null, at: number): void {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM moderation_decisions WHERE github_id = ? AND category = 'provider-refusal' AND created_at >= ?", githubId, at).toArray().length > 0) return;
    const labels = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM use_descriptions WHERE github_id = ? AND created_at >= ?", githubId, at - MODERATION_HISTORY_DAYS * DAY_MS).toArray()[0]?.n ?? 0;
    sql.exec(
      `INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, created_at)
       VALUES (?, NULL, NULL, 'provider-refusal', 'watch', 0, ?, '[]', 'none', 'provider-refusal', ?)`,
      githubId,
      `${count} provider refusals in a day${topReason ? ` (top reason: ${topReason})` : ""}; ${labels} stored labels in the last ${MODERATION_HISTORY_DAYS} days.`,
      at,
    );
  }

  /**
   * Adds one to the day's count of a campaign step (web-signup.ts). A day keeps at most
   * CAMPAIGN_KEYS_PER_DAY different tag combinations; any more are counted under `_other`.
   */
  async countCampaignStep(campaign: Campaign, step: CampaignStep, day: number): Promise<void> {
    this.#countCampaignStep(campaign, step, day);
  }

  /**
   * countCampaignStep, but only the first time for `key` (a Stripe id: a retried webhook, or the
   * same payment seen by two events, counts once). Whether it counted.
   */
  async countCampaignStepOnce(key: string, campaign: Campaign, step: CampaignStep, day: number, now: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const fresh = this.ctx.storage.sql.exec("INSERT INTO web_campaign_once (key, at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key", key, now).toArray().length > 0;
      if (fresh) this.#countCampaignStep(campaign, step, day);
      return fresh;
    });
  }

  #countCampaignStep(campaign: Campaign, step: CampaignStep, day: number): void {
    const sql = this.ctx.storage.sql;
    let { source, medium, campaign: name, ref } = campaign;
    const known = sql.exec("SELECT 1 FROM web_campaign_daily WHERE day = ? AND campaign = ? AND source = ? AND medium = ? AND ref = ? LIMIT 1", day, name, source, medium, ref).toArray().length > 0;
    if (!known) {
      const keys = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM (SELECT DISTINCT campaign, source, medium, ref FROM web_campaign_daily WHERE day = ?)", day).toArray()[0]?.n ?? 0;
      if (keys >= CAMPAIGN_KEYS_PER_DAY) [source, medium, name, ref] = ["", "", CAMPAIGN_OTHER, ""];
    }
    sql.exec(
      "INSERT INTO web_campaign_daily (day, source, medium, campaign, ref, step, n) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT (day, campaign, source, medium, ref, step) DO UPDATE SET n = n + 1",
      day,
      source,
      medium,
      name,
      ref,
      step,
    );
  }

  /**
   * ENG-609: the campaign readout over [from, to) for GET /admin/campaigns (campaign-readout.ts),
   * by first touch and last touch. Read-only; no identity leaves the aggregate.
   */
  async campaignReadout(input: ReadoutInput): Promise<CampaignReadout> {
    return readCampaigns(this.ctx.storage.sql, input);
  }

  /** How the sign-ups in [from, to) found dl, beyond campaign tags (found-us.ts). Read-only, counts only. */
  async foundUs(input: ReadoutInput): Promise<FoundUsReport> {
    return foundUsReport(this.ctx.storage.sql, input);
  }

  /** Campaign step counts for UTC days `fromDay` to `toDay` (inclusive), oldest first. */
  async campaignRows(fromDay = 0, toDay = Number.MAX_SAFE_INTEGER): Promise<CampaignRow[]> {
    return this.ctx.storage.sql
      .exec<CampaignRow>("SELECT day, source, medium, campaign, ref, step, n FROM web_campaign_daily WHERE day >= ? AND day <= ? ORDER BY day, campaign, source, medium, ref, step", fromDay, toDay)
      .toArray();
  }

  /** Every day's web sign-up step counts, oldest first. */
  async webFunnel(): Promise<WebFunnelRow[]> {
    return this.ctx.storage.sql.exec<WebFunnelRow>("SELECT day, step, n FROM web_funnel_daily ORDER BY day, step").toArray();
  }

  /**
   * Binds a device id to an account, as a device-code sign-in that sent one does in `admit`:
   * refused (and recorded as a device refusal) when the device already holds another account.
   */
  async bindDevice(input: { githubId: number; login: string; deviceId: string; now: number }): Promise<"ok" | "device_taken"> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const holder = sql.exec<{ github_id: number }>("SELECT github_id FROM devices WHERE device_id = ?", input.deviceId).toArray()[0];
      if (holder && holder.github_id !== input.githubId) {
        sql.exec("INSERT INTO device_refusals (at, github_id, login, device_id, holder_id) VALUES (?, ?, ?, ?, ?)", input.now, input.githubId, input.login, input.deviceId, holder.github_id);
        return "device_taken" as const;
      }
      sql.exec("INSERT OR IGNORE INTO devices (device_id, github_id) VALUES (?, ?)", input.deviceId, input.githubId);
      return "ok" as const;
    });
  }

  /** Adds one to the day's count of install scripts served (telemetry.ts). */
  async countDownload(count: DownloadCount, day: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO download_daily (day, route, client, downloads) VALUES (?, ?, ?, 1)
       ON CONFLICT (day, route, client) DO UPDATE SET downloads = downloads + 1`,
      day,
      count.route,
      count.client,
    );
  }

  /** Adds one to the day's count of finished installs with these values (telemetry.ts). */
  async countInstall(count: InstallCount, day: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO install_daily (day, os, arch, mode, dl_version, result, failed_step, via, installs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (day, os, arch, mode, dl_version, result, failed_step, via) DO UPDATE SET installs = installs + 1`,
      day,
      count.os,
      count.arch,
      count.mode,
      count.dlVersion,
      count.result,
      count.failedStep,
      count.via,
    );
  }

  /** Adds one to the day's count of GPU first-run steps with these values (events.ts cleanGpuTelemetry). */
  async countGpu(count: GpuCount, day: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO gpu_daily (day, event, vendor, model, vram_gb, gpu_count, answer, option, path, outcome, error_type, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (day, event, vendor, model, vram_gb, gpu_count, answer, option, path, outcome, error_type) DO UPDATE SET n = n + 1`,
      day,
      count.event,
      count.gpuVendor,
      count.gpuModel,
      count.gpuVramGb,
      count.gpuCount,
      count.answer,
      count.option,
      count.path,
      count.outcome,
      count.errorType,
    );
  }

  /** Saves an early-access lead, or refreshes the one for the same inbox and vendor (early_access_leads). */
  async saveEarlyAccessLead(lead: { at: number; vendor: string; gpuModel: string; vramGb: number; email: string; emailNorm: string }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO early_access_leads (at, vendor, gpu_model, vram_gb, email, email_norm) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (email_norm, vendor) DO UPDATE SET at = excluded.at, gpu_model = excluded.gpu_model, vram_gb = excluded.vram_gb, email = excluded.email`,
      lead.at,
      lead.vendor,
      lead.gpuModel,
      lead.vramGb,
      lead.email,
      lead.emailNorm,
    );
  }

  // ─── Provider inquiries (provider-inquiry.ts) ─────────────────────────────

  /** Keeps an inquiry from dl.new/providers, unless today's cap is reached; `email`: whether to email the owner. */
  async saveProviderInquiry(input: { now: number; inquiry: ProviderInquiryInput }): Promise<ReturnType<typeof saveProviderInquiry>> {
    return saveProviderInquiry(this.ctx.storage.sql, input);
  }

  /** The newest inquiries and the total kept (admins). */
  async providerInquiries(limit?: number): Promise<{ inquiries: ProviderInquiry[]; total: number }> {
    return listProviderInquiries(this.ctx.storage.sql, limit);
  }

  // ─── Router tracking (agent-picks.ts) ──────────────────────────────────────

  /** Keeps one pick in dl's router for an account. */
  async recordAgentPick(input: { githubId: number; pick: AgentPick; now: number }): Promise<void> {
    this.ctx.storage.transactionSync(() => saveAgentPick(this.ctx.storage.sql, input));
  }

  /** Picks, usage, retention and paying people by coding agent over the last `days` days (admins left out). */
  async agentsReport(input: { now: number; days: number; adminIds: readonly number[] }): Promise<AgentsReport> {
    return agentsReport(this.ctx.storage.sql, input);
  }

  /** ENG-594: the dl version each account active this UTC week last reported (admins left out). */
  async dlVersionWeek(input: { now: number; adminIds: readonly number[] }): Promise<DlVersionShare> {
    return dlVersionWeek(this.ctx.storage.sql, input);
  }

  // ─── Personal notices and claim pages (personal-notice.ts) ──────────────────

  /** Makes a person's current notice (their previous one is marked deleted), logged as the admin's. */
  async savePersonalNotice(input: NoticeInput & { token: string }, actor: { githubId: number; login: string; now: number }): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      saveNotice(this.ctx.storage.sql, { ...input, now: actor.now, createdBy: actor.login });
      this.#log(`personal_notice:${input.githubId}`, null, { text: input.text, expiresAt: input.expiresAt, grantTokens: input.grantTokens, grantExpiresAt: input.grantExpiresAt }, actor);
    });
  }

  /** Marks a person's current notice deleted; its token, or undefined when there was none. */
  async deletePersonalNotice(githubId: number, actor: { githubId: number; login: string; now: number }): Promise<string | undefined> {
    return this.ctx.storage.transactionSync(() => {
      const token = deleteNotice(this.ctx.storage.sql, githubId, actor.now);
      if (token) this.#log(`personal_notice:${githubId}`, null, { deleted: true }, actor);
      return token;
    });
  }

  /** Every notice made, newest first, with the person's login. */
  async personalNotices(): Promise<Array<NoticeRow & { login: string | null }>> {
    return listNotices(this.ctx.storage.sql);
  }

  /** The notice was shown in the tool. */
  async personalNoticeSeen(token: string, now: number): Promise<void> {
    noticeSeen(this.ctx.storage.sql, token, now);
  }

  /** The person's current notice (not deleted, not claimed, not expired), for the account page. */
  async personalNoticeFor(githubId: number, now: number): Promise<NoticeRow | undefined> {
    return currentNoticeFor(this.ctx.storage.sql, githubId, now);
  }

  /**
   * A claim page's facts for a current notice: the notice, the person's login and status, their
   * all-time real tokens (prompt with cached, plus completion) and their referral code, if they
   * have one. Undefined for an unknown, replaced or deleted token.
   */
  async claimFacts(token: string): Promise<{ notice: NoticeRow; login: string | null; status: string | null; tokensBurned: number; referralCode: string | null } | undefined> {
    const sql = this.ctx.storage.sql;
    const notice = currentNotice(sql, token);
    if (!notice) return undefined;
    const person = sql.exec<{ login: string; status: string }>("SELECT login, status FROM people WHERE github_id = ?", notice.github_id).toArray()[0];
    const totals = sql.exec<{ tokens: number }>("SELECT prompt_tokens + completion_tokens AS tokens FROM person_totals WHERE github_id = ?", notice.github_id).toArray()[0];
    const code = sql.exec<{ code: string }>("SELECT code FROM referral_codes WHERE github_id = ?", notice.github_id).toArray()[0];
    return { notice: { ...notice }, login: person?.login ?? null, status: person?.status ?? null, tokensBurned: totals?.tokens ?? 0, referralCode: code?.code ?? null };
  }

  /** The claim page was opened: sets clicked_at the first time (true when this call did). */
  async personalNoticeClicked(token: string, now: number): Promise<boolean> {
    return noticeClicked(this.ctx.storage.sql, token, now);
  }

  /** The grant was applied: sets claimed_at (first time) and keeps the contact, when given. */
  async personalNoticeClaimed(token: string, now: number, contact: { kind: ContactKind; value: string } | undefined): Promise<void> {
    this.ctx.storage.transactionSync(() => noticeClaimed(this.ctx.storage.sql, token, now, contact));
  }

  // ─── Agent requests (agent-request.ts) ─────────────────────────────────────

  /** Keeps a request to support a coding agent, unless today's cap is reached; `email`: whether to email the owner. */
  async saveAgentRequest(input: { now: number; request: AgentRequestInput; account: AgentRequestAccount | null }): Promise<ReturnType<typeof saveAgentRequest>> {
    return saveAgentRequest(this.ctx.storage.sql, input);
  }

  /** The newest agent requests and the total kept (admins). */
  async agentRequests(limit?: number): Promise<{ requests: AgentRequest[]; total: number }> {
    return listAgentRequests(this.ctx.storage.sql, limit);
  }

  // ─── "Don't have GitHub?" (no-github.ts) ─────────────────────────────────

  /** Counts a click; `email`: whether to email the owner about it now. */
  async noGithubClick(input: { now: number; source: NoGithubSource; mode: NoGithubAlerts }): Promise<ReturnType<typeof recordNoGithubClick>> {
    return recordNoGithubClick(this.ctx.storage.sql, input);
  }

  /** Keeps an answer from the page; `email`: whether to email the owner about it now. */
  async noGithubLead(input: { now: number; source: NoGithubSource; email: string | null; uses: string | null; ipHash: string; mode: NoGithubAlerts }): Promise<ReturnType<typeof saveNoGithubLead>> {
    return saveNoGithubLead(this.ctx.storage.sql, input);
  }

  /** Clicks per day and source in [from, until), totals, and the newest answers (admins). */
  async noGithub(input: { from: number; until: number }): Promise<NoGithubReport> {
    return noGithubReport(this.ctx.storage.sql, input);
  }

  /** Clicks and answers per day in [from, until), for /v1/admin/metrics. */
  /** dl Pro's funnel (pro-funnel.ts): counts `githubId` at `step` today, once a day. */
  async countProStep(input: { step: ProFunnelStep; githubId: number; now: number }): Promise<boolean> {
    return countProStep(this.ctx.storage.sql, input.step, input.githubId, input.now);
  }

  /** dl Pro's funnel per UTC day in [from, until), and how many are on Pro now (admins left out). */
  async proFunnel(input: { from: number; until: number; adminIds: number[] }): Promise<{ days: ProFunnelDay[]; activePro: number }> {
    return { days: proFunnelDays(this.ctx.storage.sql, input.from, input.until), activePro: activePro(this.ctx.storage.sql, input.adminIds) };
  }

  async noGithubDays(input: { from: number; until: number }): Promise<NoGithubDay[]> {
    return noGithubDays(this.ctx.storage.sql, input.from, input.until);
  }

  /** Early-access leads, newest first (the admin Tools tab and its CSV). */
  async earlyAccessLeads(): Promise<EarlyAccessLead[]> {
    return this.ctx.storage.sql
      .exec<{ at: number; vendor: string; gpu_model: string; vram_gb: number; email: string }>("SELECT at, vendor, gpu_model, vram_gb, email FROM early_access_leads ORDER BY at DESC, id DESC")
      .toArray()
      .map((row) => ({ at: row.at, vendor: row.vendor, gpuModel: row.gpu_model, vramGb: row.vram_gb, email: row.email }));
  }

  /** Deletes every lead for an inbox (a deletion request); how many rows went. */
  async deleteEarlyAccessLeads(emailNorm: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    const { n } = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM early_access_leads WHERE email_norm = ?", emailNorm).one();
    sql.exec("DELETE FROM early_access_leads WHERE email_norm = ?", emailNorm);
    return n;
  }

  // ─── Metrics ─────────────────────────────────────────────────────────────

  /** Mirrors an admin's per-person caps (undefined: unchanged; null: back to the default). */
  async recordGrant(input: { githubId: number; tokensPerWeek: number | null | undefined; usdPerWeek: number | null | undefined; at?: number }): Promise<void> {
    const sql = this.ctx.storage.sql;
    const at = input.at ?? Date.now();
    type Caps = { weekly_tokens: number | null; weekly_usd: number | null };
    const read = () => sql.exec<Caps>("SELECT weekly_tokens, weekly_usd FROM grants WHERE github_id = ?", input.githubId).toArray()[0] ?? { weekly_tokens: null, weekly_usd: null };
    this.ctx.storage.transactionSync(() => {
      const before = read();
      sql.exec("INSERT OR IGNORE INTO grants (github_id, weekly_tokens, weekly_usd) VALUES (?, NULL, NULL)", input.githubId);
      if (input.tokensPerWeek !== undefined) sql.exec("UPDATE grants SET weekly_tokens = ? WHERE github_id = ?", input.tokensPerWeek, input.githubId);
      if (input.usdPerWeek !== undefined) sql.exec("UPDATE grants SET weekly_usd = ? WHERE github_id = ?", input.usdPerWeek, input.githubId);
      sql.exec("DELETE FROM grants WHERE github_id = ? AND weekly_tokens IS NULL AND weekly_usd IS NULL", input.githubId);
      // The history: a changed cap ends the open entry (replaced, or removed when back to the
      // default) and opens one for the new cap.
      const after = read();
      if (before.weekly_tokens === after.weekly_tokens && before.weekly_usd === after.weekly_usd) return;
      const removed = after.weekly_tokens === null && after.weekly_usd === null;
      sql.exec("UPDATE grant_history SET ended_at = ?, ended_how = ? WHERE github_id = ? AND ended_at IS NULL", at, removed ? "removed" : "replaced", input.githubId);
      if (!removed) sql.exec("INSERT INTO grant_history (github_id, weekly_usd, weekly_tokens, set_at) VALUES (?, ?, ?, ?)", input.githubId, after.weekly_usd, after.weekly_tokens, at);
    });
  }

  /** Counts one feedback message on its UTC day (nothing of it is stored). */
  async countFeedback(at: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO feedback_daily (day, n) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1", Math.floor(at / DAY_MS));
  }

  /** Whether a Slack post is allowed today (200 a UTC day, all sources together); counts it when it is. */
  async takeSlackPost(at: number): Promise<boolean> {
    return takeSlackPostRow(this.ctx.storage.sql, at);
  }

  /** The admin home's numbers (see admin-home-data.ts). */
  async adminHome(input: { now: number; adminIds: number[]; trialCutoff?: number | undefined }): Promise<AdminHomeData> {
    return adminHomeData(this.ctx.storage.sql, input);
  }

  /** The person with this GitHub login (any case), for the Tools tab's block form. */
  async personByLogin(login: string): Promise<{ githubId: number; login: string; status: string } | undefined> {
    const row = this.ctx.storage.sql
      .exec<{ github_id: number; login: string; status: string }>("SELECT github_id, login, status FROM people WHERE login = ? COLLATE NOCASE ORDER BY github_id LIMIT 1", login)
      .toArray()[0];
    return row ? { githubId: row.github_id, login: row.login, status: row.status } : undefined;
  }

  /** Per-week cap-hit history for the last WEEKS_SHOWN weeks (see dashboard-data.ts). Admins are left out. */
  async capHitHistory(input: { now: number; adminIds: readonly number[]; limits: DashboardLimits }): Promise<CapHitWeek[]> {
    return capHitHistory(this.ctx.storage.sql, input);
  }

  /** The admin dashboard's tables (see dashboard-data.ts). Admins are left out. */
  async dashboard(input: { now: number; adminIds: number[]; limits: DashboardLimits; topWeek?: number; policy?: Policy }): Promise<DashboardData> {
    const policy = input.policy ? this.#policy(input.policy) : undefined;
    if (policy) this.#runWeeklyQueue(input.now, policy);
    const data = dashboardData(this.ctx.storage.sql, input);
    if (policy) {
      // This week's referral bonuses, from the pairs that count (counts only).
      const granted = bonuses(countingPairs(this.ctx.storage.sql, this.#pairs(), input.now), policy);
      data.referrals.bonusTokensThisWeek = [...granted.values()].reduce((sum, value) => sum + value, 0);
      data.referrals.peopleWithBonus = granted.size;
    }
    return data;
  }

  /**
   * ENG-1226: writes one analytics event to analytics_outbox in the caller's transaction (same
   * `sql` handle as the product write, never the network). Returns the row uuid; a duplicate
   * (same uuid) is a no-op. The first unacked row arms the DO alarm, which drains the outbox
   * every 30s while anything is unacked.
   */
  async analyticsEnqueue(args: AnalyticsEnqueueArgs): Promise<{ uuid: string; inserted: boolean }> {
    const result = enqueueAnalyticsOutbox(this.ctx.storage.sql, args);
    if (result.inserted) {
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null) await this.ctx.storage.setAlarm(Date.now() + ANALYTICS_ALARM_MS);
    }
    return result;
  }

  /**
   * ENG-1264: the alarm body. Drains up to 10 batches of 200, checking a 5s budget
   * between batches, and re-arms the alarm 30s out while rows are unacked.
   * Never throws: the alarm retry is the re-arm, not an exception.
   */
  async drainAnalyticsOutbox(): Promise<void> {
    const store = sqlOutboxStore(this.ctx.storage.sql);
    if (!this.#analyticsDraining) {
      this.#analyticsDraining = true;
      try {
        const env = this.env as { POSTHOG_TOKEN?: string; ANALYTICS_R2?: AnalyticsBucket; ANALYTICS_FETCH?: AnalyticsFetch };
        // Workers' global fetch on the platform; the harness injects its fake through ANALYTICS_FETCH.
        const fetcher: AnalyticsFetch = env.ANALYTICS_FETCH ?? ((input, init) => fetch(input, init));
        await analyticsOutboxRun({ store, token: env.POSTHOG_TOKEN, bucket: env.ANALYTICS_R2, fetch: fetcher, now: () => Date.now() });
      } catch (error) {
        console.error("analytics outbox: drain failed", error instanceof Error ? error.name : "error");
      } finally {
        this.#analyticsDraining = false;
      }
    }
    if (store.hasPending()) await this.ctx.storage.setAlarm(Date.now() + ANALYTICS_ALARM_MS);
  }

  /** The DO's alarm dispatcher: account sweeps are not here; the outbox is the only alarm this object arms. */
  async alarm(): Promise<void> {
    await this.drainAnalyticsOutbox();
  }

  /**
   * ENG-1226: the 10-minute cron tick. Drains (the alarm does the work; a tick is a backstop if
   * the alarm was lost) and, once per UTC day, runs the count+sum check of yesterday's window
   * (ledger vs PostHog vs R2) and posts to #product-eng only on a mismatch. `post` is the
   * #product-eng webhook post (the cron owns the webhook URL).
   */
  async analyticsOutboxCron(fetcher: AnalyticsFetch, post: (text: string) => Promise<boolean>, posthog: { key?: string; project?: string; host?: string; queryFetch?: AnalyticsFetch }, at: number = Date.now(), funnelPaceMs: number = FUNNEL_ARCHIVE_PACE_MS): Promise<void> {
    const store = sqlOutboxStore(this.ctx.storage.sql);
    const env = this.env as { POSTHOG_TOKEN?: string; ANALYTICS_R2?: AnalyticsBucket };
    if (!this.#analyticsDraining) {
      this.#analyticsDraining = true;
      try {
        await analyticsOutboxDrain({ store, token: env.POSTHOG_TOKEN, bucket: env.ANALYTICS_R2, fetch: fetcher, now: () => at });
      } catch (error) {
        console.error("analytics outbox: cron drain failed", error instanceof Error ? error.name : "error");
      } finally {
        this.#analyticsDraining = false;
      }
    }
    // Backstop: if rows still need work (a burst bigger than one batch, a lost alarm, or an
    // acked row whose R2 copy is missing), arm the 30s alarm so the next batches do not wait
    // for the next 10-minute tick.
    if (store.hasPending()) await this.ctx.storage.setAlarm(Math.max(at, Date.now()) + ANALYTICS_ALARM_MS);
    // The daily check runs on the first tick after 00:10 UTC (yesterday is closed and the
    // usage_day rows are in), once per UTC day whatever the tick's wall time.
    const utcDayStart = Math.floor(at / 86_400_000) * 86_400_000;
    if (at < utcDayStart + 10 * 60_000) return;
    const range = yesterdayUtc(at);
    if (!this.#markAlert(`analytics-outbox-check:${range.fromIso}`, at)) return;
    // ENG-1259: archive yesterday's funnel rows to R2 before the check, so the check sees them.
    const day = range.fromIso.slice(0, 10);
    if (env.ANALYTICS_R2) {
      try {
        await archiveFunnelDay({ sql: this.ctx.storage.sql, bucket: env.ANALYTICS_R2, day, paceMs: funnelPaceMs });
      } catch (error) {
        console.error("analytics funnel archive: failed", error instanceof Error ? error.name : "error");
      }
    } else {
      console.error("analytics funnel archive: ANALYTICS_R2 binding missing");
    }
    // The PostHog read (HogQL) goes through plain fetch: the cron's own fetcher is the harness's
    // for the drain; the query uses the env's fetch (the platform's global fetch on Workers).
    const queryFetch: AnalyticsFetch = posthog.queryFetch ?? ((input, init) => fetch(input, init));
    const query = posthogSourceQuery({ POSTHOG_API_KEY: posthog.key, POSTHOG_PROJECT_ID: posthog.project, POSTHOG_QUERY_URL: posthog.host } as never, queryFetch);
    try {
      const result = await runAnalyticsOutboxCheck({
        store,
        posthog: query,
        r2Side: env.ANALYTICS_R2 ? () => readR2SideForCheck(env.ANALYTICS_R2, range as CheckRange) : undefined,
        range: range as CheckRange,
        post,
        funnelLedger: funnelLedger(this.ctx.storage.sql, range.fromMs, range.toMs),
      });
      if (result.posted) console.error("analytics outbox: daily check posted a mismatch");
    } catch (error) {
      console.error("analytics outbox: daily check failed", error instanceof Error ? error.name : "error");
    }
  }

  /**
   * ENG-1259: one admin page of a UTC day's funnel rows into R2. Server-side <=1 page/s; the
   * caller validates the day and the off-peak window (app.ts).
   */
  async analyticsFunnelR2Page(input: { day: string; afterAt?: number; afterRowid?: number; limit?: number; now: number }): Promise<FunnelR2AdminResult> {
    if (!parseUtcDay(input.day)) return { ok: false, error: "invalid_day" };
    const env = this.env as { ANALYTICS_R2?: AnalyticsBucket };
    if (!env.ANALYTICS_R2) return { ok: false, error: "r2_unavailable" };
    if (this.#funnelR2LastAt > 0 && input.now - this.#funnelR2LastAt < FUNNEL_R2_MIN_INTERVAL_MS) {
      return { ok: false, error: "rate_limited", retryAfterMs: FUNNEL_R2_MIN_INTERVAL_MS - (input.now - this.#funnelR2LastAt) };
    }
    this.#funnelR2LastAt = input.now;
    const page = await funnelR2Page({
      sql: this.ctx.storage.sql,
      bucket: env.ANALYTICS_R2,
      day: input.day,
      ...(input.afterAt !== undefined ? { after: { afterAt: input.afterAt, afterRowid: input.afterRowid ?? 0 } } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { ok: true, ...page };
  }

  /**
   * ENG-1228: the Stripe customer -> account map from the Directory's own customers table only
   * (customer_id -> github_id -> acct_<base36>), for the one-off customer-to-account PostHog
   * merge. One read of a few hundred rows; allowed while adminReportsOff is on.
   */
  async analyticsCustomerMap(): Promise<Record<string, string>> {
    const rows = this.ctx.storage.sql
      .exec<{ customer_id: string; github_id: number }>("SELECT customer_id, github_id FROM customers ORDER BY customer_id")
      .toArray();
    const out: Record<string, string> = {};
    for (const row of rows) out[row.customer_id] = accountIdOf(row.github_id);
    return out;
  }

  /**
   * The daily digest for the UTC day before `now` (the cron runs at 01:00 UTC), or undefined
   * when that day's digest was already sent: a retried or doubled cron run never sends twice.
   * The numbers come from the dashboard's queries (as of the end of that day), the weekly spend
   * and the request log; admins are left out. `envPaused` is the PAUSED var.
   */
  async dailyDigest(now: number, envPolicy: Policy, envPaused: boolean): Promise<Alert | undefined> {
    const policy = this.#policy(envPolicy);
    const until = Math.floor(now / DAY_MS) * DAY_MS;
    const from = until - DAY_MS;
    const date = isoDay(from);
    if (!this.#markAlert(`digest:${date}`, now)) return undefined;
    const sql = this.ctx.storage.sql;
    const end = until - 1;
    const admins = JSON.stringify([...policy.adminIds]);
    // Only two numbers of the dashboard are needed here: the digest day's installs and the
    // queue's waiting count. Read them directly; dashboardData's 12-week scans are too costly
    // for the 01:00 cron (ENG-1180). The digest day is the UTC day of `end` (until - 1), the
    // same day installFunnel.days[0] is.
    const digestDay = Math.floor(end / DAY_MS);
    let installsOk = 0;
    let installsFailed = 0;
    for (const row of sql
      .exec<{ result: string; n: number }>("SELECT result, SUM(installs) AS n FROM install_daily WHERE day = ? GROUP BY result", digestDay)
      .toArray()) {
      if (row.result === "ok") installsOk += row.n;
      else installsFailed += row.n;
    }
    const queueWaiting = sql.exec<{ waiting: number | null }>("SELECT SUM(admitted_at IS NULL) AS waiting FROM queue").toArray()[0]?.waiting ?? 0;
    const week = weekStart(end);
    const live = this.#spendSync(now);
    const weekUsage = this.#usage(week, until);
    const weekPeople = sql
      .exec<{ signups: number; active: number }>(
        `SELECT (SELECT COUNT(*) FROM people WHERE admitted_at >= ? AND admitted_at < ? AND ${notAdmin("github_id")}) AS signups,
                (SELECT COUNT(DISTINCT github_id) FROM daily_activity WHERE day >= ? AND day < ? AND requests > 0 AND ${notAdmin("github_id")}) AS active`,
        week,
        until,
        admins,
        week / DAY_MS,
        until / DAY_MS,
        admins,
      )
      .toArray()[0];
    const external = externalActivity(sql, { from, until, fromDay: from / DAY_MS, untilDay: until / DAY_MS, adminIds: policy.adminIds });
    const people = sql
      .exec<{ login: string; admitted_via: string; referral: number }>(
        `SELECT p.login AS login, p.admitted_via AS admitted_via, EXISTS (SELECT 1 FROM referrals r WHERE r.referred_id = p.github_id AND r.outcome = 'ok') AS referral
         FROM people p WHERE p.admitted_at >= ? AND p.admitted_at < ? AND ${notAdmin("p.github_id")}
           AND p.admitted_via != 'admin'
           AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)
         ORDER BY p.admitted_at, p.github_id LIMIT ?`,
        from,
        until,
        admins,
        DIGEST_MAX_LOGINS,
      )
      .toArray()
      .map((row) => ({ login: row.login, how: { via: signupVia(row.admitted_via), referral: row.referral === 1 } satisfies SignupHow }));
    const { platforms, failedSteps } = installBreakdown(sql, from / DAY_MS, until / DAY_MS);
    const moderation = this.#moderationDay(from, until);
    const providerRefusals = this.#providerRefusalDigest(from, admins);
    const allocator = allocatorCounts(sql, from, until);
    const allocated = allocator.raised10m + allocator.raisedFull + allocator.stayed + allocator.errors + allocator.graces > 0;
    const noGithubLine = noGithubDigestLine(sql, from);
    const [proDay] = proFunnelDays(sql, from, until);
    const proLine = proDigestLine(proDay ?? { seen: 0, clicked: 0, paid: 0, cancelled: 0 }, activePro(sql, [...policy.adminIds]));
    return withNoGithubLine(dailyDigestAlert({
      date,
      signups: { count: external.signupsByDay.get(from / DAY_MS) ?? 0, people },
      active: external.activeByDay.get(from / DAY_MS) ?? 0,
      usage: this.#usage(from, until),
      payments: this.#payments(from, until),
      // dl Pro's day, every day (zeros included): saw the prompt, clicked Upgrade, paid, cancelled.
      proLine,
      installs: { ok: installsOk, failed: installsFailed, platforms, failedSteps },
      week: {
        start: isoDay(week),
        signups: weekPeople?.signups ?? 0,
        active: weekPeople?.active ?? 0,
        usage: weekUsage,
        payments: this.#payments(week, until),
        creditBudgetUsd: policy.luminalWeeklyCreditUsd,
      },
      credit: { balanceUsd: policy.luminalCreditUsd, leftUsd: Math.max(0, round(policy.luminalCreditUsd - live.creditUsedUsd)) },
      providers: this.#providersAdmin(now, policy)
        // Internal digest: include every provider that spent, even hidden pilots, and keyed OpenAI.
        .filter((provider) => provider.id !== "luminal" && (provider.usedUsd > 0 || (provider.id === "openai" && policy.openaiConfigured) || (provider.kind === "registry" && providerSpec(provider.id).hidden !== true && provider.status === "on")))
        .map((provider) => ({ name: provider.name, status: provider.status, balanceUsd: provider.balanceUsd, leftUsd: provider.leftUsd, weekUsd: provider.userWeekUsd, weeklyUsd: provider.weeklyBudgetUsd ?? undefined })),
      queueWaiting,
      paused: envPaused || this.#paused(),
      ...(this.#accessRequestsInDigest(policy, from, until) ? { accessRequests: this.#accessRequestDay(from, until) } : {}),
      ...(moderation ? { moderation } : {}),
      ...(providerRefusals.length > 0 ? { providerRefusals } : {}),
      ...(allocated ? { allocator } : {}),
    }), noGithubLine);
  }

  /** Whether the digest carries the day's access requests: "daily", or "each" with more that day than were emailed (accessRequestEmailsPerDay). */
  #accessRequestsInDigest(policy: Policy, from: number, until: number): boolean {
    if (policy.accessRequestAlerts === "daily") return true;
    if (policy.accessRequestAlerts !== "each" || policy.accessRequestEmailsPerDay === undefined) return false;
    const total = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM access_requests WHERE at >= ? AND at < ?", from, until).toArray()[0]?.n ?? 0;
    return total > policy.accessRequestEmailsPerDay;
  }

  /** Access requests made in [from, until): how many, the first logins, and how many wait now. Never what they wrote. */
  #accessRequestDay(from: number, until: number): { count: number; logins: string[]; pending: number } {
    const sql = this.ctx.storage.sql;
    const logins = sql.exec<{ login: string }>("SELECT login FROM access_requests WHERE at >= ? AND at < ? ORDER BY at, id LIMIT ?", from, until, DIGEST_MAX_LOGINS).toArray().map((row) => row.login);
    const total = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM access_requests WHERE at >= ? AND at < ?", from, until).toArray()[0]?.n ?? 0;
    const pending = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM access_requests WHERE status = 'pending'").toArray()[0]?.n ?? 0;
    return { count: total, logins, pending };
  }

  /**
   * Requests and tokens of everyone but admins in [from, until), with free credit per provider.
   * OpenRouter cash is all traffic, admins and paid usage included, explicitly labelled.
   */
  #usage(from: number, until: number): DigestUsage {
    const row = this.ctx.storage.sql
      .exec<{ requests: number | null; tokens_in: number | null; cached: number | null; tokens_out: number | null; cash: number | null; credit: number | null }>(
        `SELECT SUM(is_admin = 0) AS requests, SUM(CASE WHEN is_admin = 0 THEN prompt_tokens END) AS tokens_in,
                SUM(CASE WHEN is_admin = 0 THEN cached_tokens END) AS cached, SUM(CASE WHEN is_admin = 0 THEN completion_tokens END) AS tokens_out,
                SUM(CASE WHEN upstream = 'openrouter' THEN cost_usd ELSE 0 END) AS cash,
                SUM(CASE WHEN is_admin = 0 AND paid = 0 AND upstream = 'luminal' THEN credit_usd ELSE 0 END) AS credit
         FROM requests WHERE at >= ? AND at < ?`,
        from,
        until,
      )
      .toArray()[0];
    return {
      requests: row?.requests ?? 0,
      tokensIn: row?.tokens_in ?? 0,
      tokensCached: row?.cached ?? 0,
      tokensOut: row?.tokens_out ?? 0,
      freeCreditUsd: round(row?.credit ?? 0),
      providerCreditUsd: this.ctx.storage.sql.exec<{ upstream: string; usd: number }>(
        "SELECT upstream, SUM(credit_usd) AS usd FROM requests WHERE at >= ? AND at < ? AND is_admin = 0 AND paid = 0 AND upstream != 'openrouter' GROUP BY upstream ORDER BY upstream", from, until,
      ).toArray().map((r) => ({ name: PROVIDERS.find((p) => p.id === r.upstream)?.name ?? r.upstream, usd: round(r.usd) })),
      openRouterUsd: round(row?.cash ?? 0),
    };
  }

  /** Payments in [from, until): how many, and revenue before tax in USD. */
  #payments(from: number, until: number): { count: number; usd: number } {
    const row = this.ctx.storage.sql
      .exec<{ n: number; cents: number | null }>("SELECT COUNT(*) AS n, SUM(amount_cents) AS cents FROM payments WHERE at >= ? AND at < ?", from, until)
      .toArray()[0];
    return { count: row?.n ?? 0, usd: (row?.cents ?? 0) / 100 };
  }

  /**
   * ENG-1131 / ENG-1180 (Ash review): the light usage rollup's totals, counted in SQL inside the
   * Directory so the hourly tick's rollup writer (rollup-usage.ts) never ships the people table or
   * 28 days of person_daily rows over the RPC. Window: the last `days` UTC days ending with now's
   * UTC day (from = start of (today - days + 1) UTC day, to = now). daily has one row per day in
   * the window, oldest first; weeklyActive has every UTC week (Monday start) that overlaps the
   * window, oldest first. One RPC, no gate() and no other Directory work.
   *
   * Exclusions (the "external" numbers): adminIds, any githubId with a person_daily row
   * is_admin = 1, any githubId whose people row has admitted_via = 'admin', any githubId whose
   * people.login ends with "@synthetic.dl.new", and internal service accounts (internal_accounts).
   * The *InclInternal numbers apply no exclusions. Blocked (people.status = 'blocked') only
   * affects the *NotBlocked weekly numbers. Usage sums (requests, tokens, cost, errors) are the
   * non-admin person_daily rows only (is_admin = 0), internal/synthetic rows included.
   */
  async rollupUsageSummary(input: { now: number; days: number; adminIds: readonly number[] }): Promise<RollupUsage> {
    const sql = this.ctx.storage.sql;
    const days = Math.max(1, Math.floor(input.days));
    const today = Math.floor(input.now / DAY_MS);
    const firstDay = today - days + 1;
    const untilDay = today + 1;
    const from = firstDay * DAY_MS;
    const until = untilDay * DAY_MS;
    const adminSet = new Set<number>(input.adminIds);
    // External = not an admin (ADMIN_GITHUB_IDS, admitted_via 'admin' or an is_admin person_daily
    // row), not a synthetic login and not an internal service account: the same population as
    // externalActivity (users.csv). Only tiny lookup sets are read into memory here (admin ids
    // from config, internal accounts, synthetic logins, blocked ids); every per-day count and sum
    // is done in SQL below, so no rows go over the RPC. The excluded ids are passed to SQL as one
    // JSON array, bound once per json_each (no ? inside the boolean expression, so the binding
    // order is plain left to right).
    const idSet = (ids: Iterable<number>) => JSON.stringify([...ids]);
    const internalIds = sql.exec<{ account: number }>("SELECT account FROM internal_accounts").toArray().map((row) => row.account);
    const syntheticIds = sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE login LIKE '%@synthetic.dl.new'").toArray().map((row) => row.github_id);
    const blockedIds = sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE status = 'blocked'").toArray().map((row) => row.github_id);
    const excluded = new Set<number>([...adminSet, ...internalIds, ...syntheticIds]);
    for (const row of sql.exec<{ github_id: number }>("SELECT DISTINCT github_id FROM person_daily WHERE is_admin = 1").toArray()) excluded.add(row.github_id);
    for (const row of sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE admitted_via = 'admin'").toArray()) excluded.add(row.github_id);
    const excludedRows = idSet(excluded);
    const blockedRows = idSet(blockedIds);
    // isExternal(column) / isBlocked(column): SQL boolean expressions with one json_each(?)
    // placeholder each. Iron's SQLite binds the ?s by the order they first appear in the
    // statement text (a CASE in the SELECT list before a WHERE), so each query below binds
    // excludedRows / blockedRows at the position its placeholders appear.
    const isExternal = (column: string) => `${column} NOT IN (SELECT value FROM json_each(?))`;
    const isBlocked = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;

    const activeByDay = new Map(
      sql
        .exec<{ day: number; activePeople: number; activePeopleInclInternal: number }>(
          `SELECT a.day AS day,
                  SUM(CASE WHEN ${isExternal("a.github_id")} THEN 1 ELSE 0 END) AS activePeople,
                  COUNT(*) AS activePeopleInclInternal
           FROM (SELECT DISTINCT day, github_id FROM ${ACTIVE_DAYS} WHERE day >= ? AND day < ?) a
           GROUP BY a.day`,
          excludedRows,
          firstDay,
          untilDay,
        )
        .toArray()
        .map((row) => [row.day, row] as const),
    );
    const signupsByDay = new Map(
      sql
        .exec<{ day: number; newSignups: number; newSignupsInclInternal: number }>(
          `SELECT p.admitted_at / ${DAY_MS} AS day,
                  SUM(CASE WHEN ${isExternal("p.github_id")} THEN 1 ELSE 0 END) AS newSignups,
                  COUNT(*) AS newSignupsInclInternal
           FROM people p
           WHERE p.admitted_at >= ? AND p.admitted_at < ?
           GROUP BY day`,
          excludedRows,
          from,
          until,
        )
        .toArray()
        .map((row) => [row.day, row] as const),
    );
    const usageByDay = new Map(
      sql
        .exec<{ day: number; requests: number; tokensIn: number; tokensCached: number; tokensOut: number; costUsd: number; errors: number }>(
          `SELECT day, SUM(requests) AS requests, SUM(prompt_tokens) AS tokensIn, SUM(cached_tokens) AS tokensCached,
                  SUM(completion_tokens) AS tokensOut, SUM(cost_usd) AS costUsd, SUM(errors) AS errors
           FROM person_daily WHERE day >= ? AND day < ? AND is_admin = 0 GROUP BY day`,
          firstDay,
          untilDay,
        )
        .toArray()
        .map((row) => [row.day, row] as const),
    );

    const daily: RollupUsageDaily[] = [];
    for (let day = firstDay; day < untilDay; day += 1) {
      const active = activeByDay.get(day);
      const signups = signupsByDay.get(day);
      const sums = usageByDay.get(day);
      const tokensIn = sums?.tokensIn ?? 0;
      const tokensCached = sums?.tokensCached ?? 0;
      daily.push({
        date: isoDay(day * DAY_MS),
        activePeople: active?.activePeople ?? 0,
        newSignups: signups?.newSignups ?? 0,
        activePeopleInclInternal: active?.activePeopleInclInternal ?? 0,
        newSignupsInclInternal: signups?.newSignupsInclInternal ?? 0,
        requests: sums?.requests ?? 0,
        tokensIn,
        tokensCached,
        tokensOut: sums?.tokensOut ?? 0,
        cachedShare: tokensIn > 0 ? round(tokensCached / tokensIn, 4) : 0,
        costUsd: round(sums?.costUsd ?? 0, 2),
        errors: sums?.errors ?? 0,
      });
    }

    // Distinct people per UTC week (Monday start) over the window's active days: the external
    // and not-blocked counts are SQL aggregates over the per-day rows of each person.
    const weeklyActive: RollupUsageWeekly[] = sql
      .exec<{ weekStartDay: number; activePeople: number; activePeopleNotBlocked: number; activePeopleInclInternal: number; activePeopleInclInternalNotBlocked: number }>(
        `WITH active AS (
           SELECT DISTINCT day, github_id FROM ${ACTIVE_DAYS} WHERE day >= ? AND day < ?
         ), per_person AS (
           SELECT DISTINCT ${WEEK_OF_DAY("day")} / ${DAY_MS} AS weekStartDay, github_id,
                  CASE WHEN ${isExternal("github_id")} THEN 1 ELSE 0 END AS isExternal,
                  CASE WHEN ${isBlocked("github_id")} THEN 1 ELSE 0 END AS isBlocked
           FROM active
         )
         SELECT weekStartDay,
                SUM(isExternal) AS activePeople,
                SUM(CASE WHEN isExternal = 1 AND isBlocked = 0 THEN 1 ELSE 0 END) AS activePeopleNotBlocked,
                COUNT(*) AS activePeopleInclInternal,
                SUM(CASE WHEN isBlocked = 0 THEN 1 ELSE 0 END) AS activePeopleInclInternalNotBlocked
         FROM per_person
         GROUP BY 1
         ORDER BY 1`,
        firstDay,
        untilDay,
        excludedRows,
        blockedRows,
      )
      .toArray()
      .map((row) => ({
        weekStart: isoDay(row.weekStartDay * DAY_MS),
        activePeople: row.activePeople,
        activePeopleNotBlocked: row.activePeopleNotBlocked,
        activePeopleInclInternal: row.activePeopleInclInternal,
        activePeopleInclInternalNotBlocked: row.activePeopleInclInternalNotBlocked,
      }));

    return {
      source: "rollup",
      generatedAt: new Date(input.now).toISOString(),
      from: new Date(from).toISOString(),
      to: new Date(input.now).toISOString(),
      daily,
      weeklyActive,
    };
  }

  /**
   * ENG-1237: the light activation + experiment-reach rollup for the last `days` UTC days, off
   * the same VITALS row as rollupUsageSummary and built by the same hourly tick; GET
   * /v1/admin/rollup-usage.json serves it while adminReportsOff is on (the heavy /admin/funnel
   * report answers 503 then). Counts only, SQL aggregates, no per-account rows over the wire:
   *
   *   first request same day: external new sign-ups (not blocked, not admin, not internal, not
   *   synthetic: the same population as the sign-ups count) whose people.first_request_at
   *   falls inside their sign-up UTC day. firstRequestRecorded=false on days before ENG-88's
   *   first full day (3 Dec 2026 UTC; the funnel event log ENG-138 landed 05:56 UTC on 2 Dec);
   *   from then on it is true whatever the count, so a day with sign-ups and no first requests
   *   reads as a real 0.
   *   experiment reach: per experiment event an external account was assigned to that UTC day,
   *   deduped to the first row per account and arm (a1/d1 props.variant, r1 props.arm, c1
   *   props.variant), so an account assigned twice counts once, on the day it was first assigned.
   */
  async rollupActivationSummary(input: { now: number; days: number; adminIds: readonly number[] }): Promise<RollupActivation> {
    const sql = this.ctx.storage.sql;
    const days = Math.max(1, Math.floor(input.days));
    const today = Math.floor(input.now / DAY_MS);
    const firstDay = today - days + 1;
    const untilDay = today + 1;
    const from = firstDay * DAY_MS;
    const until = untilDay * DAY_MS;
    const adminSet = new Set<number>(input.adminIds);
    // The same external / blocked sets as rollupUsageSummary above.
    const idSet = (ids: Iterable<number>) => JSON.stringify([...ids]);
    const internalIds = sql.exec<{ account: number }>("SELECT account FROM internal_accounts").toArray().map((row) => row.account);
    const syntheticIds = sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE login LIKE '%@synthetic.dl.new'").toArray().map((row) => row.github_id);
    const blockedIds = sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE status = 'blocked'").toArray().map((row) => row.github_id);
    const excluded = new Set<number>([...adminSet, ...internalIds, ...syntheticIds]);
    for (const row of sql.exec<{ github_id: number }>("SELECT DISTINCT github_id FROM person_daily WHERE is_admin = 1").toArray()) excluded.add(row.github_id);
    for (const row of sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE admitted_via = 'admin'").toArray()) excluded.add(row.github_id);
    // ENG-1237 says "external (non-internal, non-blocked) new sign-ups": a blocked account is
    // not in the denominator either, so the external list for first request also holds every
    // blocked id (people are never deleted, so a blocked sign-up is still a row some day).
    const externalRows = idSet(new Set<number>([...excluded, ...blockedIds]));

    // Sign-ups by UTC day of admitted_at: external (not blocked, admin, internal, synthetic) and
    // same-day first request. External = not in externalRows.
    const signupByDay = new Map(
      sql
        .exec<{ day: number; notBlocked: number; firstSameDay: number }>(
          `SELECT p.admitted_at / ${DAY_MS} AS day,
                  SUM(CASE WHEN p.github_id NOT IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END) AS notBlocked,
                  SUM(CASE WHEN p.github_id NOT IN (SELECT value FROM json_each(?))
                            AND p.first_request_at >= (p.admitted_at / ${DAY_MS}) * ${DAY_MS}
                            AND p.first_request_at < ((p.admitted_at / ${DAY_MS}) + 1) * ${DAY_MS} THEN 1 ELSE 0 END) AS firstSameDay
           FROM people p
           WHERE p.github_id NOT IN (SELECT value FROM json_each(?))
             AND p.admitted_at >= ? AND p.admitted_at < ?
           GROUP BY day`,
          externalRows,
          externalRows,
          externalRows,
          from,
          until,
        )
        .toArray()
        .map((row) => [row.day, row] as const),
    );

    // ENG-88 / ENG-138: people.first_request_at is only recorded for accounts whose `first_request`
    // funnel row exists, and the funnel event log (ENG-138) merged 2 Dec 2026 05:56 UTC, so only
    // part of 2 Dec UTC is covered. 3 Dec UTC is the first full day: earlier days report
    // firstRequestRecorded=false whatever their sign-ups did, and from 3 Dec on a day with
    // sign-ups but no first requests is a real zero (recorded=true).
    const firstRecordedFromDay = Math.floor(Date.parse("2026-12-03T00:00:00.000Z") / DAY_MS);

    // Experiment assignment rows by UTC day of `at`, one (day, event, arm, account) row per
    // first assignment: the earliest row of each event + arm + account, then counted per day.
    const armCounts = new Map<string, Map<number, Map<string, number>>>();
    for (const spec of ACTIVATION_EXPERIMENTS) {
      const rows = sql
        .exec<{ day: number; arm: string; accounts: number }>(
          `WITH firsts AS (
             SELECT f.account, f.at,
                    json_extract(f.props, '$.${spec.armKey}') AS arm,
                    ROW_NUMBER() OVER (PARTITION BY f.account, json_extract(f.props, '$.${spec.armKey}') ORDER BY f.at, f.id) AS rn
             FROM funnel_events f
             WHERE f.event = ? AND f.account IS NOT NULL
               AND json_extract(f.props, '$.${spec.armKey}') IN ('treatment', 'control', 'held_out')
           )
           SELECT at / ${DAY_MS} AS day, arm, COUNT(*) AS accounts
           FROM firsts
           WHERE rn = 1 AND at >= ? AND at < ?
             AND account NOT IN (SELECT value FROM json_each(?))
           GROUP BY day, arm`,
          spec.event,
          from,
          until,
          externalRows,
        )
        .toArray();
      if (rows.length === 0) continue;
      for (const row of rows) {
        let byArm = armCounts.get(spec.id);
        if (!byArm) {
          byArm = new Map();
          armCounts.set(spec.id, byArm);
        }
        let arms = byArm.get(row.day);
        if (!arms) {
          arms = new Map();
          byArm.set(row.day, arms);
        }
        arms.set(row.arm, row.accounts);
      }
    }

    const daily: ActivationRollupDaily[] = [];
    for (let day = firstDay; day < untilDay; day += 1) {
      const signups = signupByDay.get(day);
      const newSignupsNotBlocked = signups?.notBlocked ?? 0;
      const firstRequestSameDay = signups?.firstSameDay ?? 0;
      const experiments: ActivationExperimentDay[] = [];
      for (const spec of ACTIVATION_EXPERIMENTS) {
        const arms = armCounts.get(spec.id)?.get(day);
        if (!arms) continue;
        experiments.push({ id: spec.id, assigned: Object.fromEntries([...arms.entries()].sort(([a], [b]) => a.localeCompare(b))) });
      }
      daily.push({
        date: isoDay(day * DAY_MS),
        newSignupsNotBlocked,
        firstRequestSameDay,
        firstRequestSameDayRate: newSignupsNotBlocked > 0 ? round(firstRequestSameDay / newSignupsNotBlocked, 4) : 0,
        firstRequestRecorded: day >= firstRecordedFromDay,
        experiments,
      });
    }

    // ENG-1237 (Ash 09:05 SGT): referred sign-ups by the FRIEND'S sign-up UTC day = date(referrals.at),
    // from 18 Dec (so the readout has data from 19 Dec; the 28-day window alone would start 24 Dec
    // while the reward switch went live on 26 Dec). Two separate counts from one aggregate:
    //   ok       = referrals rows with outcome 'ok' (current outcome; the dashboard's signups /
    //              referrals.csv number, the one the feed's 897 comes from)
    //   rewarded = those ok rows that also have a referral_rewards row (friend's first request
    //              paid the reward), kept on the friend's sign-up day, NOT referral_rewards.at.
    //              Capped per referrer (referralRewardMax: 3 since 26 Dec, 10 before).
    // NOT filtered through the external list on purpose: the dashboard's ok count and the feed's
    // referred_signups_all_time count every ok row; filtering here would make the two numbers
    // disagree.
    // ENG-1237 (Amos 12:46 SGT, 1 Jan): how many of each day's ok referred friends made their
    // first request within 24h of sign-up (people.first_request_at between referrals.at and
    // referrals.at + 24h), split rewarded vs not rewarded — so the 24-26 Dec spike can be told
    // apart from real users: a referred friend who never made a first request was not an
    // activated user. Same single aggregate (LEFT JOIN people on the friend).
    const referredStartDay = REFERRED_SIGNUPS_START_DAY;
    const FIRST_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;
    const referredByDay = new Map(
      sql
        .exec<{ day: number; ok: number; rewarded: number; fr24Rewarded: number; fr24NotRewarded: number }>(
          `SELECT r.at / ${DAY_MS} AS day,
                  COUNT(*) AS ok,
                  SUM(CASE WHEN rr.referred_id IS NOT NULL THEN 1 ELSE 0 END) AS rewarded,
                  SUM(CASE WHEN rr.referred_id IS NOT NULL AND p.first_request_at IS NOT NULL
                            AND p.first_request_at >= r.at AND p.first_request_at <= r.at + ${FIRST_REQUEST_WINDOW_MS} THEN 1 ELSE 0 END) AS fr24Rewarded,
                  SUM(CASE WHEN rr.referred_id IS NULL AND p.first_request_at IS NOT NULL
                            AND p.first_request_at >= r.at AND p.first_request_at <= r.at + ${FIRST_REQUEST_WINDOW_MS} THEN 1 ELSE 0 END) AS fr24NotRewarded
           FROM referrals r
           LEFT JOIN referral_rewards rr ON rr.referred_id = r.referred_id
           LEFT JOIN people p ON p.github_id = r.referred_id
           WHERE r.outcome = 'ok' AND r.at >= ? AND r.at < ?
           GROUP BY day`,
          referredStartDay * DAY_MS,
          until,
        )
        .toArray()
        .map((row) => [row.day, row] as const),
    );
    const referredSignupsBySignupDay: ActivationReferredDay[] = [];
    for (let day = referredStartDay; day < untilDay; day += 1) {
      const counts = referredByDay.get(day);
      referredSignupsBySignupDay.push({
        date: isoDay(day * DAY_MS),
        ok: counts?.ok ?? 0,
        rewarded: counts?.rewarded ?? 0,
        firstRequest24h: { rewarded: counts?.fr24Rewarded ?? 0, notRewarded: counts?.fr24NotRewarded ?? 0 },
      });
    }

    return {
      source: "rollup",
      version: ACTIVATION_ROLLUP_VERSION,
      generatedAt: new Date(input.now).toISOString(),
      from: new Date(from).toISOString(),
      to: new Date(input.now).toISOString(),
      daily,
      experiments: ACTIVATION_EXPERIMENTS.map((spec) => spec.id),
      referredSignupsBySignupDay,
      definitions: {
        firstRequest: "people.first_request_at within the sign-up's UTC day",
        experimentReach: "distinct external accounts per arm per UTC day, first assignment row per account",
        referredSignupsBySignupDay:
          "by the friend's sign-up UTC day (date(referrals.at)); ok = referrals outcome ok (current outcome, the dashboard/referrals.csv count); rewarded = ok rows with a referral_rewards row (capped per referrer: 3 rewarded friends each since 26 Dec, 10 before); firstRequest24h = ok friends whose people.first_request_at falls within 24h of referrals.at (between referrals.at and referrals.at + 24h), split rewarded vs notRewarded",
      },
    };
  }

  /**
   * ENG-1164: one bounded slice of the light daily errors rollup. Aggregates the non-admin
   * `requests` rows in [from, until) in SQL (no rows go over the wire) and returns counts only:
   *
   *   requests / errors        every non-admin row / the rows with status != 'ok'
   *   combos[].recovered       failed attempt (status != 'ok') whose request (same github_id and
   *                            at: all attempts of one request share them) also wrote an ok row
   *   combos[].final           failed attempt that is the LAST row of a request with no ok row
   *                            (one per failed request: the failure the client saw)
   *   combos[].superseded      earlier failed attempts of a request that also ended in a final
   *                            failure, so recovered + final + superseded = errors
   *
   * The window is capped at ERRORS_CHUNK_MS (6 hours, the rollup writer's chunk), so one call
   * reads one indexed range of `requests` and stays far below the Directory DO's 250 ms CPU
   * budget; the correlated lookups on (github_id, at) use the existing requests_person index and
   * run only for non-ok rows. No gate(), no other Directory work, no per-account rows returned.
   */
  async rollupErrorsChunk(input: { from: number; until: number }): Promise<ErrorsRollupChunk> {
    const from = input.from;
    const until = input.until;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from >= until || until - from > ERRORS_CHUNK_MS) {
      throw new Error("rollupErrorsChunk: range must be integer epoch ms, from < until, at most 6 hours");
    }
    const sql = this.ctx.storage.sql;
    const totals = sql
      .exec<{ requests: number; errors: number | null }>(
        `SELECT COUNT(*) AS requests, SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors
           FROM requests WHERE at >= ? AND at < ? AND is_admin = 0`,
        from,
        until,
      )
      .toArray()[0];
    const rows = sql
      .exec<{ status: string; upstream: string; model: string; recovered: number; finalCount: number; superseded: number; upstreamErrors: number }>(
        `SELECT r.status AS status, r.upstream AS upstream, r.model AS model,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM requests o WHERE o.github_id = r.github_id AND o.at = r.at AND o.status = 'ok') THEN 1 ELSE 0 END) AS recovered,
                SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM requests o WHERE o.github_id = r.github_id AND o.at = r.at AND o.status = 'ok')
                           AND r.id = (SELECT MAX(o.id) FROM requests o WHERE o.github_id = r.github_id AND o.at = r.at) THEN 1 ELSE 0 END) AS finalCount,
                SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM requests o WHERE o.github_id = r.github_id AND o.at = r.at AND o.status = 'ok')
                           AND r.id != (SELECT MAX(o.id) FROM requests o WHERE o.github_id = r.github_id AND o.at = r.at) THEN 1 ELSE 0 END) AS superseded,
                SUM(r.upstream_error) AS upstreamErrors
           FROM requests r
          WHERE r.at >= ? AND r.at < ? AND r.is_admin = 0 AND r.status != 'ok'
          GROUP BY r.status, r.upstream, r.model
          ORDER BY r.status, r.upstream, r.model`,
        from,
        until,
      )
      .toArray();
    const combos: ErrorsRollupCombo[] = rows.map((row) => ({
      status: row.status,
      provider: row.upstream,
      model: row.model,
      recovered: row.recovered,
      final: row.finalCount,
      superseded: row.superseded,
      upstreamErrors: row.upstreamErrors,
    }));
    return { from, until, requests: totals?.requests ?? 0, errors: totals?.errors ?? 0, combos };
  }

  /**
   * Admin analytics over whole UTC days `from`..`to` (inclusive), computed from the stored records:
   * the rollups for everything but latency, so pruning the raw log changes no number. Latency comes
   * from the raw log, or for a day already being pruned, the percentiles kept for it.
   */
  async metrics(input: { from: number; to: number; now: number; top?: number; adminIds?: number[]; rawLogKeepDays?: number }): Promise<Record<string, unknown>> {
    const sql = this.ctx.storage.sql;
    const from = Math.floor(input.from / DAY_MS) * DAY_MS;
    const until = Math.floor(input.to / DAY_MS) * DAY_MS + DAY_MS;
    const fromDay = from / DAY_MS;
    const untilDay = until / DAY_MS;
    const top = input.top ?? 10;

    type DayRow = { day: number; requests: number; tokens_in: number; cached: number; tokens_out: number; cost: number; errors: number };
    const perDay = new Map<number, DayRow>();
    for (const row of sql
      .exec<DayRow>(
        `SELECT day, SUM(requests) AS requests, SUM(prompt_tokens) AS tokens_in, SUM(cached_tokens) AS cached,
                SUM(completion_tokens) AS tokens_out, SUM(cost_usd) AS cost, SUM(errors) AS errors
         FROM person_daily WHERE day >= ? AND day < ? GROUP BY day`,
        fromDay,
        untilDay,
      )
      .toArray()) perDay.set(row.day, row);

    const activeByDay = countMap(sql.exec<{ k: number; n: number }>(
      `SELECT day AS k, COUNT(*) AS n FROM ${ACTIVE_DAYS} WHERE day >= ? AND day < ? GROUP BY k`,
      fromDay,
      untilDay,
    ).toArray());
    const signupsByDay = countMap(sql.exec<{ k: number; n: number }>(
      `SELECT admitted_at / ${DAY_MS} AS k, COUNT(*) AS n FROM people WHERE admitted_at >= ? AND admitted_at < ? GROUP BY k`,
      from,
      until,
    ).toArray());
    // ENG-892: external-only activity and sign-ups feed the headline daily/weekly/retention
    // series below; the all-accounts maps (activeByDay, signupsByDay, weeklyActiveMap, ...) stay
    // on the response as the *InclInternal siblings.
    const external = externalActivity(sql, { from, until, fromDay, untilDay, adminIds: input.adminIds ?? [] });
    const errorEventsByDay = countMap(sql.exec<{ k: number; n: number }>(
      `SELECT day AS k, SUM(error_events) AS n FROM daily_activity WHERE day >= ? AND day < ? AND error_events > 0 GROUP BY k`,
      fromDay,
      untilDay,
    ).toArray());
    // Security work kept off GPT-6 (security-route.ts): sessions held and GPT-6 requests refused.
    const securityByDay = new Map<number, { sessions: number; refusals: number }>();
    for (const row of sql
      .exec<{ day: number; sessions: number; refusals: number }>(
        "SELECT day, COUNT(*) AS sessions, SUM(n) AS refusals FROM security_refusals_daily WHERE day >= ? AND day < ? GROUP BY day",
        from / DAY_MS,
        until / DAY_MS,
      )
      .toArray()) securityByDay.set(row.day, { sessions: row.sessions, refusals: row.refusals });
    // Requests that ended without the provider reporting usage (and reservations the alarm swept),
    // admins aside: how many, how many people, and the tokens and dollars they were charged. From
    // the raw log, so only the last rawLogKeepDays days have them.
    const noUsageByDay = new Map<number, { requests: number; people: number; charged: number; cost: number }>();
    for (const row of sql
      .exec<{ day: number; requests: number; people: number; charged: number; cost: number }>(
        `SELECT at / ${DAY_MS} AS day, COUNT(*) AS requests, COUNT(DISTINCT github_id) AS people, SUM(charged_tokens) AS charged, SUM(cost_usd) AS cost
         FROM requests WHERE at >= ? AND at < ? AND is_admin = 0 AND status IN ('no_usage', 'abandoned') GROUP BY day`,
        from,
        until,
      )
      .toArray()) noUsageByDay.set(row.day, row);
    const latencies = new Map<number, number[]>();
    for (const row of sql
      .exec<{ day: number; latency_ms: number }>(
        `SELECT at / ${DAY_MS} AS day, latency_ms FROM requests WHERE at >= ? AND at < ? AND latency_ms IS NOT NULL ORDER BY day, latency_ms`,
        from,
        until,
      )
      .toArray()) {
      const list = latencies.get(row.day) ?? [];
      list.push(row.latency_ms);
      latencies.set(row.day, list);
    }
    // Days pruning has started on: their percentiles from the whole day, kept just before.
    const keptLatency = new Map(
      sql.exec<{ day: number; p50: number | null; p95: number | null }>("SELECT day, p50, p95 FROM latency_daily WHERE day >= ? AND day < ?", fromDay, untilDay).toArray().map((row) => [row.day, row]),
    );

    const daily = [];
    for (let day = from; day < until; day += DAY_MS) {
      const key = day / DAY_MS;
      const row = perDay.get(key);
      const sorted = latencies.get(key) ?? [];
      daily.push({
        date: isoDay(day),
        activePeople: external.activeByDay.get(key) ?? 0,
        newSignups: external.signupsByDay.get(key) ?? 0,
        activePeopleInclInternal: activeByDay.get(key) ?? 0,
        newSignupsInclInternal: signupsByDay.get(key) ?? 0,
        requests: row?.requests ?? 0,
        tokensIn: row?.tokens_in ?? 0,
        tokensCached: row?.cached ?? 0,
        tokensOut: row?.tokens_out ?? 0,
        cachedShare: share(row?.cached ?? 0, row?.tokens_in ?? 0),
        costUsd: round(row?.cost ?? 0),
        errors: row?.errors ?? 0,
        errorEvents: errorEventsByDay.get(key) ?? 0,
        latencyP50Ms: keptLatency.has(key) ? keptLatency.get(key)!.p50 : percentile(sorted, 50),
        latencyP95Ms: keptLatency.has(key) ? keptLatency.get(key)!.p95 : percentile(sorted, 95),
        securitySessionsOffGpt6: securityByDay.get(key)?.sessions ?? 0,
        securityRefusalsOffGpt6: securityByDay.get(key)?.refusals ?? 0,
        noUsageRequests: noUsageByDay.get(key)?.requests ?? 0,
        noUsagePeople: noUsageByDay.get(key)?.people ?? 0,
        noUsageChargedTokens: noUsageByDay.get(key)?.charged ?? 0,
        noUsageCostUsd: round(noUsageByDay.get(key)?.cost ?? 0),
      });
    }

    const weeklyActiveMap = countMap(sql.exec<{ k: number; n: number }>(
      `SELECT ${WEEK_OF_DAY("day")} AS k, COUNT(DISTINCT github_id) AS n FROM ${ACTIVE_DAYS} WHERE day >= ? AND day < ? GROUP BY k`,
      weekStart(from) / DAY_MS,
      untilDay,
    ).toArray());
    // The same week counts with blocked accounts (farms, bots, abuse) left out. The blocked list is
    // this database's, not the window's: a farm blocked last week still inflates the weeks it used.
    const weeklyActiveNotBlockedMap = countMap(sql.exec<{ k: number; n: number }>(
      `SELECT ${WEEK_OF_DAY("day")} AS k, COUNT(DISTINCT github_id) AS n FROM ${ACTIVE_DAYS}
       WHERE day >= ? AND day < ? AND github_id NOT IN (SELECT github_id FROM people WHERE status = 'blocked') GROUP BY k`,
      weekStart(from) / DAY_MS,
      untilDay,
    ).toArray());
    const weeklyActive = [];
    for (let week = weekStart(from); week < until; week += WEEK_MS) {
      weeklyActive.push({
        weekStart: isoDay(week),
        activePeople: external.weeklyActive.get(week) ?? 0,
        activePeopleNotBlocked: external.weeklyActiveNotBlocked.get(week) ?? 0,
        activePeopleInclInternal: weeklyActiveMap.get(week) ?? 0,
        activePeopleInclInternalNotBlocked: weeklyActiveNotBlockedMap.get(week) ?? 0,
      });
    }

    // Activity weeks per person, all time: retention and the funnel both need it.
    const weeksByPerson = new Map<number, Set<number>>();
    for (const row of sql.exec<{ github_id: number; week: number }>(`SELECT DISTINCT github_id, ${WEEK_OF_DAY("day")} AS week FROM ${ACTIVE_DAYS}`).toArray()) {
      const set = weeksByPerson.get(row.github_id) ?? new Set<number>();
      set.add(row.week);
      weeksByPerson.set(row.github_id, set);
    }
    const cohort = sql.exec<{ github_id: number; admitted_at: number; status: string }>(
      "SELECT github_id, admitted_at, status FROM people WHERE admitted_at >= ? AND admitted_at < ?",
      from,
      until,
    ).toArray();

    const currentWeek = weekStart(input.now);
    const cohorts = new Map<number, number[]>();
    for (const person of cohort) {
      const week = weekStart(person.admitted_at);
      const list = cohorts.get(week) ?? [];
      list.push(person.github_id);
      cohorts.set(week, list);
    }
    const externalCohorts = new Map<number, number[]>();
    for (const person of external.cohort) {
      const week = weekStart(person.admitted_at);
      const list = externalCohorts.get(week) ?? [];
      list.push(person.github_id);
      externalCohorts.set(week, list);
    }
    // The same with blocked accounts (farms, bots, abuse) left out: the numbers about real people.
    const blockedIds = new Set(cohort.filter((person) => person.status === "blocked").map((person) => person.github_id));
    const retentionOf = (cohortMap: Map<number, number[]>) => [...cohortMap.entries()]
      .filter(([, members]) => members.length > 0)
      .sort(([a], [b]) => a - b)
      .map(([week, members]) => {
        const weeks = [];
        for (let offset = 0; week + offset * WEEK_MS <= currentWeek; offset++) {
          const target = week + offset * WEEK_MS;
          const active = members.filter((id) => weeksByPerson.get(id)?.has(target)).length;
          weeks.push({ offset, active, rate: round(active / members.length, 4) });
        }
        return { signupWeek: isoDay(week), size: members.length, weeks };
      });
    const retention = retentionOf(externalCohorts);
    const retentionNotBlocked = retentionOf(new Map([...externalCohorts.entries()].map(([week, members]) => [week, members.filter((id) => !blockedIds.has(id))])));
    const retentionInclInternal = retentionOf(cohorts);
    const retentionInclInternalNotBlocked = retentionOf(new Map([...cohorts.entries()].map(([week, members]) => [week, members.filter((id) => !blockedIds.has(id))])));

    const has = (query: string) => new Set(sql.exec<{ github_id: number }>(query).toArray().map((row) => row.github_id));
    // All time, from the rollups: anyone with a request, a session.end, a pr.opened.
    const requested = has("SELECT github_id FROM person_totals");
    const ended = has("SELECT github_id FROM person_event_types WHERE type = 'session.end'");
    const opened = has("SELECT github_id FROM person_event_types WHERE type = 'pr.opened'");
    const firstOk = has("SELECT github_id FROM people WHERE first_ok_at IS NOT NULL");
    const funnelOf = (ids: number[]) => ({
      signedIn: ids.length,
      firstRequest: ids.filter((id) => requested.has(id)).length,
      firstOkRequest: ids.filter((id) => firstOk.has(id)).length,
      firstSessionEnd: ids.filter((id) => ended.has(id)).length,
      activeSecondWeek: ids.filter((id) => (weeksByPerson.get(id)?.size ?? 0) >= 2).length,
      firstPrOpened: ids.filter((id) => opened.has(id)).length,
    });
    const ids = cohort.map((person) => person.github_id);
    const funnel = funnelOf(ids);
    const funnelNotBlocked = { ...funnelOf(ids.filter((id) => !blockedIds.has(id))), blocked: blockedIds.size };

    // ENG-88: per sign-up week, the time to the first request, the agent that first request came
    // from, and the first-touch tags each sign-up carried. `firstAgentFrom` says where each row's
    // agent came from: the funnel's `first_request` row (what they ran), else the dl router's
    // first pick (self-reported), else unknown. The time comes from `people.first_request_at`
    // (written with that same funnel row); `withFirstRequestAt` says how many of each week's
    // sign-ups carry it (it is never backfilled from the raw request log, so older sign-ups may
    // have made a request without a stored time). The same split for the first successful (status
    // ok) request (`first_ok_request` row, `people.first_ok_at`) is reported as `firstOkRequest`
    // and `medianMinutesToFirstOk`.
    const signupPeople = sql.exec<{ github_id: number; admitted_at: number; first_request_at: number | null; first_ok_at: number | null; signup_source: string | null; signup_campaign: string | null }>(
      `SELECT p.github_id, p.admitted_at, p.first_request_at, p.first_ok_at, p.signup_source, p.signup_campaign FROM people p
       WHERE p.admitted_at >= ? AND p.admitted_at < ? AND ${notInternalOrSynthetic("p.github_id")}`,
      from,
      until,
    ).toArray();
    // The agent from the first `first_request` funnel row (props.tool), earliest first.
    const funnelAgent = new Map<number, string>();
    for (const row of sql.exec<{ account: number; props: string | null }>(
      "SELECT account, props FROM funnel_events WHERE event = 'first_request' AND account IS NOT NULL ORDER BY at, id",
    ).toArray()) {
      if (funnelAgent.has(row.account) || !row.props) continue;
      let props: Record<string, unknown> | undefined;
      try {
        props = JSON.parse(row.props) as Record<string, unknown>;
      } catch {
        props = undefined;
      }
      const tool = props?.["tool"];
      if (typeof tool === "string" && tool !== "") funnelAgent.set(row.account, tool);
    }
    const firstPicks = new Map<number, string>();
    for (const row of sql.exec<{ github_id: number; first_agent: string }>("SELECT github_id, first_agent FROM agent_pick_people").toArray()) firstPicks.set(row.github_id, row.first_agent);
    const paidIds = new Set(sql.exec<{ github_id: number }>(
      "SELECT github_id FROM subscriptions WHERE state IN ('active', 'past_due') UNION SELECT github_id FROM payments WHERE kind = 'pro' AND amount_cents > 0",
    ).toArray().map((row) => row.github_id));
    const retentionCuts = retentionCutsOf({
      cohort: external.cohort,
      weeksByPerson,
      funnelAgent,
      firstPicks,
      paidIds,
      blockedIds,
      currentWeek,
      from,
      until,
    });
    const topCounts = (counts: Map<string, number>, name: string) => {
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return foldTopCounts(sorted, name);
    };
    const median = (values: number[]): number | null => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return round(sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2, 1);
    };
    const signupWeeks = new Map<number, { signedUp: number; firstRequest: number; withFirstRequestAt: number; firstOk: number; firstOkTimes: number[]; times: number[]; agents: Map<string, number>; agentFrom: { funnel: number; pick: number; unknown: number }; sources: Map<string, number>; campaigns: Map<string, number> }>();
    for (const person of signupPeople) {
      const week = weekStart(person.admitted_at);
      const row = signupWeeks.get(week) ?? { signedUp: 0, firstRequest: 0, withFirstRequestAt: 0, firstOk: 0, firstOkTimes: [] as number[], times: [] as number[], agents: new Map(), agentFrom: { funnel: 0, pick: 0, unknown: 0 }, sources: new Map(), campaigns: new Map() };
      signupWeeks.set(week, row);
      row.signedUp++;
      if (requested.has(person.github_id)) row.firstRequest++;
      if (person.first_request_at !== null) {
        row.withFirstRequestAt++;
        row.times.push(Math.max(0, person.first_request_at - person.admitted_at) / 60_000);
      }
      if (person.first_ok_at !== null) {
        row.firstOk++;
        row.firstOkTimes.push(Math.max(0, person.first_ok_at - person.admitted_at) / 60_000);
      }
      const ran = funnelAgent.get(person.github_id);
      const picked = firstPicks.get(person.github_id);
      const agent = ran ?? picked ?? "unknown";
      row.agents.set(agent, (row.agents.get(agent) ?? 0) + 1);
      row.agentFrom[ran ? "funnel" : picked ? "pick" : "unknown"]++;
      const source = person.signup_source ?? "unknown";
      const campaign = person.signup_campaign ?? "unknown";
      row.sources.set(source, (row.sources.get(source) ?? 0) + 1);
      row.campaigns.set(campaign, (row.campaigns.get(campaign) ?? 0) + 1);
    }
    // ENG-721: per sign-up week, the sign-up route (people.admitted_via) and within each route
    // the first-touch source. Real people only: blocked, admins and internal accounts left out.
    const viaPeople = sql.exec<{ admitted_at: number; admitted_via: string; signup_source: string | null }>(
      `SELECT p.admitted_at, p.admitted_via, p.signup_source
       FROM people p
       WHERE p.admitted_at >= ? AND p.admitted_at < ?
         AND p.status != 'blocked'
         AND p.admitted_via != 'admin'
         AND p.github_id NOT IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = p.github_id)`,
      from,
      until,
      JSON.stringify(input.adminIds ?? []),
    ).toArray();
    const viaWeeks = new Map<number, Map<string, { people: number; sources: Map<string, number> }>>();
    for (const person of viaPeople) {
      const week = weekStart(person.admitted_at);
      const routes = viaWeeks.get(week) ?? new Map<string, { people: number; sources: Map<string, number> }>();
      viaWeeks.set(week, routes);
      const route = routes.get(person.admitted_via) ?? { people: 0, sources: new Map<string, number>() };
      routes.set(person.admitted_via, route);
      route.people++;
      const source = person.signup_source ?? "unknown";
      route.sources.set(source, (route.sources.get(source) ?? 0) + 1);
    }
    const routeBreakdown = (week: number) =>
      [...(viaWeeks.get(week) ?? new Map<string, { people: number; sources: Map<string, number> }>()).entries()]
        .sort(([a, x], [b, y]) => y.people - x.people || a.localeCompare(b))
        .map(([via, route]) => ({ via, people: route.people, source: topCounts(route.sources, "source") }));
    const signupFirst = [...signupWeeks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([week, row]) => ({
        signupWeek: isoDay(week),
        signedUp: row.signedUp,
        firstRequest: row.firstRequest,
        withFirstRequestAt: row.withFirstRequestAt,
        medianMinutesToFirstRequest: median(row.times),
        firstOkRequest: row.firstOk,
        medianMinutesToFirstOk: median(row.firstOkTimes),
        firstAgent: topCounts(row.agents, "agent"),
        firstAgentFrom: row.agentFrom,
        source: topCounts(row.sources, "source"),
        campaign: topCounts(row.campaigns, "campaign"),
        via: routeBreakdown(week),
      }));

    type TopRow = { github_id: number; login: string | null; is_admin: number; tokens: number; tokens_in: number; cached: number; cost: number; requests: number };
    const byPerson = (order: "tokens" | "cost", limit: number) =>
      sql
        .exec<TopRow>(
          `SELECT d.github_id, p.login, MAX(d.is_admin) AS is_admin, SUM(d.prompt_tokens + d.completion_tokens) AS tokens,
                  SUM(d.prompt_tokens) AS tokens_in, SUM(d.cached_tokens) AS cached, SUM(d.cost_usd) AS cost, SUM(d.requests) AS requests
           FROM person_daily d LEFT JOIN people p ON p.github_id = d.github_id
           WHERE d.day >= ? AND d.day < ? GROUP BY d.github_id ORDER BY ${order} DESC, d.github_id LIMIT ?`,
          fromDay,
          untilDay,
          limit,
        )
        .toArray()
        .map((row) => ({
          githubId: row.github_id,
          login: row.login,
          isAdmin: row.is_admin === 1,
          tokens: row.tokens,
          tokensIn: row.tokens_in,
          tokensCached: row.cached,
          cachedShare: share(row.cached, row.tokens_in),
          costUsd: round(row.cost),
          requests: row.requests,
        }));
    // ENG-478: each per-person row carries the account's R1 arm, so week-1 activity can be split
    // by arm. Null for admins and internal service accounts (never in the experiment).
    const topTokens = byPerson("tokens", top);
    const topCost = byPerson("cost", top);
    const cacheRows = byPerson("tokens", 1000);
    const armIds = [...new Set([...topTokens, ...topCost, ...cacheRows].map((row) => row.githubId))];
    const internalIds = new Set(internalAmong(sql, armIds));
    const withArm = <T extends { githubId: number; isAdmin: boolean }>(rows: T[]) =>
      Promise.all(rows.map(async (row) => ({ ...row, arm: await r1Arm(row.githubId, { isAdmin: row.isAdmin, internal: internalIds.has(row.githubId) }) })));
    const [topTokensArms, topCostArms, cacheArms] = await Promise.all([withArm(topTokens), withArm(topCost), withArm(cacheRows)]);
    const totals = sql
      .exec<{ requests: number; tokens_in: number | null; cached: number | null; tokens_out: number | null; cost: number | null; admin_cost: number | null }>(
        `SELECT COALESCE(SUM(requests), 0) AS requests, SUM(prompt_tokens) AS tokens_in, SUM(cached_tokens) AS cached, SUM(completion_tokens) AS tokens_out,
                SUM(CASE WHEN is_admin = 0 THEN cost_usd ELSE 0 END) AS cost, SUM(CASE WHEN is_admin = 1 THEN cost_usd ELSE 0 END) AS admin_cost
         FROM person_daily WHERE day >= ? AND day < ?`,
        fromDay,
        untilDay,
      )
      .toArray()[0];

    const hosts = sql
      .exec<{ host: string; requests: number; failures: number }>(
        `SELECT host, SUM(requests) AS requests, SUM(failures) AS failures FROM host_daily
         WHERE day >= ? AND day < ? GROUP BY host ORDER BY requests DESC, host`,
        from / DAY_MS,
        until / DAY_MS,
      )
      .toArray()
      .map((row) => ({ host: row.host, requests: row.requests, failures: row.failures, failureRate: share(row.failures, row.requests) }));

    const githubChecks: Record<GithubCheckOutcome, number> = { contributions: 0, none: 0, error: 0 };
    for (const row of sql
      .exec<{ outcome: string; n: number }>("SELECT outcome, SUM(n) AS n FROM github_checks_daily WHERE day >= ? AND day < ? GROUP BY outcome", from / DAY_MS, until / DAY_MS)
      .toArray()) {
      if (row.outcome in githubChecks) githubChecks[row.outcome as GithubCheckOutcome] = row.n;
    }

    return {
      from: isoDay(from),
      to: isoDay(until - DAY_MS),
      // ENG-892: the headline active/sign-up/retention series are EXTERNAL-ONLY (admins and
      // internal service accounts left out, the users.csv population). The old all-accounts series
      // stays reachable under *InclInternal: daily[].activePeopleInclInternal / newSignupsInclInternal,
      // weeklyActive[].activePeopleInclInternal / activePeopleInclInternalNotBlocked,
      // retentionInclInternal / retentionInclInternalNotBlocked. Blocked accounts stay in `daily`
      // and in the unsuffixed weekly/retention series; *NotBlocked excludes them.
      daily,
      hosts,
      githubChecks,
      weeklyActive,
      retention,
      retentionNotBlocked,
      retentionInclInternal,
      retentionInclInternalNotBlocked,
      // retentionCuts: external-only too; `byPlan`/`bySource`/`byFirstAgent` keep blocked accounts
      // in (like `retention`), the *NotBlocked siblings leave them out (like `retentionNotBlocked`).
      retentionCuts,
      // ENG-88, per sign-up week: time to the first request, the agent it came from (and where
      // that came from), and the sign-up link's first-touch source/campaign ("unknown" when the
      // sign-up carried none, e.g. paid-web checkouts; those rows are kept, never dropped).
      signupFirst,
      // Daily retention as the dashboard shows it (the last sign-up days, whatever from and to say):
      // the share of each cohort that made a request on day N after signing up; null until that day
      // has ended. Only people who could use dl: they had free tokens at sign-up.
      cohorts: dailyCohorts(sql, input.now, JSON.stringify(input.adminIds ?? [])).map((cohort) => ({
        day: isoDay(cohort.day),
        size: cohort.size,
        d: Object.fromEntries(cohort.retained.map((cell, index) => [RETENTION_DAYS[index], cell ? round(cell.share, 4) : null])),
      })),
      // Everyone who signed up on those days: got free tokens, refused, and refused but opened dl that day.
      signupFunnel: signupFunnel(sql, input.now, JSON.stringify(input.adminIds ?? [])).map((row) => ({ ...row, day: isoDay(row.day) })),
      totals: {
        requests: totals?.requests ?? 0,
        tokensIn: totals?.tokens_in ?? 0,
        tokensCached: totals?.cached ?? 0,
        tokensOut: totals?.tokens_out ?? 0,
        cachedShare: share(totals?.cached ?? 0, totals?.tokens_in ?? 0),
        costUsd: round(totals?.cost ?? 0),
        adminCostUsd: round(totals?.admin_cost ?? 0),
      },
      funnel,
      funnelNotBlocked,
      top: { byTokens: topTokensArms, byCost: topCostArms },
      // ENG-350: keep the real-token total, the request count and the admin flag. The stats
      // feed needs them to report the same figures /admin/people shows and to leave admins out.
      // ENG-478: and the R1 arm, so week-1 active can be split by arm.
      cacheByPerson: cacheArms.map(({ githubId, login, isAdmin, tokens, tokensIn, tokensCached, cachedShare, costUsd, requests, arm }) => ({
        githubId,
        login,
        isAdmin,
        tokens,
        tokensIn,
        tokensCached,
        cachedShare,
        costUsd,
        requests,
        arm,
      })),
      // The Directory's own storage: size, big tables' rows, and the raw log's retention.
      storage: this.#storage(input.rawLogKeepDays),
    };
  }

  /** ENG-1270: one account, validated completed UTC bounds; SELECT only, no referral/state work. */
  async requestDays(input: RequestDaysInput, now: number) {
    return readRequestDays(this.ctx.storage.sql, input, now);
  }

  /** ENG-1277: bounded account token totals over whole UTC days (top N + two totals); SELECT only. */
  async accountTokenTotals(input: AccountTokensInput, adminIds: readonly number[], now: number) {
    return readAccountTokens(this.ctx.storage.sql, input, adminIds, now);
  }

  /** One person's weekly usage (last `weeks` weeks), sessions and events. */
  async personDetail(githubId: number, now: number, weeks = 12): Promise<Record<string, unknown> | undefined> {
    const person = await this.getPerson(githubId);
    if (!person) return undefined;
    const sql = this.ctx.storage.sql;
    const since = weekStart(now) - (weeks - 1) * WEEK_MS;
    type WeekRow = { week: number; requests: number; tokens_in: number; cached: number; tokens_out: number; charged: number; cost: number; errors: number };
    const byWeek = new Map<number, WeekRow>();
    for (const row of sql
      .exec<WeekRow>(
        `SELECT ${WEEK_OF_DAY("day")} AS week, SUM(requests) AS requests, SUM(prompt_tokens) AS tokens_in, SUM(cached_tokens) AS cached,
                SUM(completion_tokens) AS tokens_out, SUM(charged_tokens) AS charged, SUM(cost_usd) AS cost, SUM(errors) AS errors
         FROM person_daily WHERE github_id = ? AND day >= ? GROUP BY week`,
        githubId,
        since / DAY_MS,
      )
      .toArray()) byWeek.set(row.week, row);
    const weekly = [];
    for (let week = since; week <= weekStart(now); week += WEEK_MS) {
      const row = byWeek.get(week);
      weekly.push({
        weekStart: isoDay(week),
        requests: row?.requests ?? 0,
        tokensIn: row?.tokens_in ?? 0,
        tokensCached: row?.cached ?? 0,
        tokensOut: row?.tokens_out ?? 0,
        cachedShare: share(row?.cached ?? 0, row?.tokens_in ?? 0),
        tokensCharged: row?.charged ?? 0,
        costUsd: round(row?.cost ?? 0),
        errors: row?.errors ?? 0,
      });
    }

    // All time, from the rollups (the raw events keep only the last rawLogKeepDays days).
    const byType = Object.fromEntries(
      sql.exec<{ type: string; n: number }>("SELECT type, n FROM person_event_types WHERE github_id = ?", githubId).toArray().map((row) => [row.type, row.n]),
    );
    const totals = sql
      .exec<{ sessions: number; sessions_started: number; duration_ms: number; turns: number; last_at: number | null }>(
        "SELECT sessions, sessions_started, duration_ms, turns, last_at FROM person_events WHERE github_id = ?",
        githubId,
      )
      .toArray()[0];
    const recent = sql
      .exec<{ id: string; type: string; session_id: string | null; at: number; props: string }>(
        "SELECT id, type, session_id, at, props FROM events WHERE github_id = ? ORDER BY at DESC LIMIT 20",
        githubId,
      )
      .toArray()
      .map((row) => ({ id: row.id, type: row.type, sessionId: row.session_id, at: new Date(row.at).toISOString(), props: JSON.parse(row.props) as unknown }));

    // The invite code, how many friends signed up with it, and how many referral rewards paid out
    // to this person (ENG-99). The link itself is built by the caller, which has the base URL.
    const referral = {
      code: this.#ensureCode(githubId, person.login, now),
      joined: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM referrals WHERE referrer_id = ? AND outcome = 'ok'", githubId).toArray()[0]?.n ?? 0,
      rewards: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM referral_rewards WHERE referrer_id = ?", githubId).toArray()[0]?.n ?? 0,
    };

    return {
      githubId: person.github_id,
      login: person.login,
      status: person.status,
      admittedAt: new Date(person.admitted_at).toISOString(),
      admittedVia: person.admitted_via,
      signupSource: person.signup_source ?? null,
      signupCampaign: person.signup_campaign ?? null,
      contact: { address: person.email ?? null, updates: person.email_updates === null ? null : person.email_updates === 1, stopped: person.email_stop === 1 },
      // ENG-697: the optional sign-up answer ("skipped" when passed), its free text and when.
      heardFrom: person.heard_from ?? null,
      heardFromText: person.heard_from_text ?? null,
      heardFromAt: person.heard_from_at === null ? null : new Date(person.heard_from_at).toISOString(),
      referral,
      weekly,
      sessions: {
        count: totals?.sessions ?? 0,
        started: totals?.sessions_started ?? 0,
        ended: byType["session.end"] ?? 0,
        totalDurationMs: totals?.duration_ms ?? 0,
        totalTurns: totals?.turns ?? 0,
        lastEventAt: totals?.last_at ? new Date(totals.last_at).toISOString() : null,
      },
      events: { byType, recent },
    };
  }

  // ─── Team plans (ENG-189): teams and their seats ───────────────────────────

  /** The team and its open members (removed_at IS NULL), seat order. */
  async team(id: string): Promise<{ team: TeamRow; members: TeamMemberRow[] } | undefined> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", id).toArray()[0];
    if (!row) return undefined;
    const members = sql
      .exec<TeamMemberRowRaw>("SELECT team_id, account, seat, role, added_at, removed_at FROM team_members WHERE team_id = ? AND removed_at IS NULL ORDER BY seat", id)
      .toArray()
      .map(teamMemberRow);
    return { team: teamRow(row), members };
  }

  /** Every team, newest first, with its open-member count. */
  async teams(): Promise<Array<TeamRow & { members: number }>> {
    return this.ctx.storage.sql
      .exec<TeamRowRaw & { members: number }>(
        `SELECT t.id, t.owner, t.tier, t.seats, t.created_at, t.created_by, t.updated_at,
                (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id AND m.removed_at IS NULL) AS members
           FROM teams t ORDER BY t.created_at DESC, t.id DESC`,
      )
      .toArray()
      .map((row) => ({ ...teamRow(row), members: row.members }));
  }

  /** The team an account is on now (open membership), if any. */
  async teamOf(account: number): Promise<TeamRow | undefined> {
    const row = this.ctx.storage.sql
      .exec<TeamRowRaw>(
        `SELECT t.id, t.owner, t.tier, t.seats, t.created_at, t.created_by, t.updated_at
           FROM teams t JOIN team_members m ON m.team_id = t.id
          WHERE m.account = ? AND m.removed_at IS NULL LIMIT 1`,
        account,
      )
      .toArray()[0];
    return row ? teamRow(row) : undefined;
  }

  /** Creates a team with its owner on seat 1 (ENG-189); an account already on a team is refused. */
  async createTeam(input: { owner: number; tier: TeamTier; seats: number; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true; team: TeamRow } | { ok: false; reason: "already_in_team" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const open = sql.exec<{ account: number }>("SELECT account FROM team_members WHERE account = ? AND removed_at IS NULL LIMIT 1", input.owner).toArray()[0];
      if (open) return { ok: false as const, reason: "already_in_team" as const };
      const id = crypto.randomUUID();
      sql.exec("INSERT INTO teams (id, owner, tier, seats, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, input.owner, input.tier, input.seats, input.now, input.actor.githubId, input.now);
      sql.exec("INSERT INTO team_members (team_id, account, seat, role, added_at, removed_at) VALUES (?, ?, 1, 'owner', ?, NULL)", id, input.owner, input.now);
      this.#log(`team:${id}`, null, { owner: input.owner, tier: input.tier, seats: input.seats }, input.actor);
      return { ok: true as const, team: { id, owner: input.owner, tier: input.tier, seats: input.seats, createdAt: input.now, createdBy: input.actor.githubId, updatedAt: input.now } };
    });
  }

  /**
   * Puts an account on a team's lowest free seat (ENG-189). An account with an open membership
   * anywhere is refused (the partial unique index would refuse it too); a removed member of this
   * team reuses their row.
   */
  async addTeamMember(input: { teamId: string; account: number; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true; team: TeamRow; member: TeamMemberRow } | { ok: false; reason: "no_such_team" | "no_free_seat" | "already_in_team" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", input.teamId).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      const open = sql.exec<{ team_id: string }>("SELECT team_id FROM team_members WHERE account = ? AND removed_at IS NULL LIMIT 1", input.account).toArray()[0];
      if (open) return { ok: false as const, reason: "already_in_team" as const };
      const taken = new Set(sql.exec<{ seat: number }>("SELECT seat FROM team_members WHERE team_id = ? AND removed_at IS NULL", input.teamId).toArray().map((row) => row.seat));
      let seat: number | undefined;
      for (let n = 1; n <= team.seats; n++) {
        if (!taken.has(n)) {
          seat = n;
          break;
        }
      }
      if (seat === undefined) return { ok: false as const, reason: "no_free_seat" as const };
      const previous = sql.exec<{ account: number }>("SELECT account FROM team_members WHERE team_id = ? AND account = ?", input.teamId, input.account).toArray()[0];
      if (previous) sql.exec("UPDATE team_members SET seat = ?, role = 'member', added_at = ?, removed_at = NULL WHERE team_id = ? AND account = ?", seat, input.now, input.teamId, input.account);
      else sql.exec("INSERT INTO team_members (team_id, account, seat, role, added_at, removed_at) VALUES (?, ?, ?, 'member', ?, NULL)", input.teamId, input.account, seat, input.now);
      sql.exec("UPDATE teams SET updated_at = ? WHERE id = ?", input.now, input.teamId);
      this.#log(`team_member:${input.teamId}:${input.account}`, null, { seat, role: "member" }, input.actor);
      return { ok: true as const, team: { ...teamRow(team), updatedAt: input.now }, member: { teamId: input.teamId, account: input.account, seat, role: "member" as const, addedAt: input.now, removedAt: null } };
    });
  }

  /** Ends an account's seat now (ENG-189); the owner's row cannot be removed. */
  async removeTeamMember(input: { teamId: string; account: number; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true; team: TeamRow; member: TeamMemberRow } | { ok: false; reason: "no_such_team" | "not_on_team" | "is_owner" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", input.teamId).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      const member = sql.exec<TeamMemberRowRaw>("SELECT team_id, account, seat, role, added_at, removed_at FROM team_members WHERE team_id = ? AND account = ? AND removed_at IS NULL", input.teamId, input.account).toArray()[0];
      if (!member) return { ok: false as const, reason: "not_on_team" as const };
      if (member.role === "owner" || team.owner === input.account) return { ok: false as const, reason: "is_owner" as const };
      sql.exec("UPDATE team_members SET removed_at = ? WHERE team_id = ? AND account = ?", input.now, input.teamId, input.account);
      sql.exec("UPDATE teams SET updated_at = ? WHERE id = ?", input.now, input.teamId);
      this.#log(`team_member:${input.teamId}:${input.account}`, { seat: member.seat, role: member.role }, { removed: true }, input.actor);
      return { ok: true as const, team: { ...teamRow(team), updatedAt: input.now }, member: { ...teamMemberRow(member), removedAt: input.now } };
    });
  }

  /** Sets a team's seat count (ENG-189); the open members must fit. */
  async setTeamSeats(input: { teamId: string; seats: number; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true; team: TeamRow } | { ok: false; reason: "no_such_team" | "seats_below_members" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", input.teamId).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      const open = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND removed_at IS NULL", input.teamId).toArray()[0]?.n ?? 0;
      if (input.seats < open) return { ok: false as const, reason: "seats_below_members" as const };
      sql.exec("UPDATE teams SET seats = ?, updated_at = ? WHERE id = ?", input.seats, input.now, input.teamId);
      this.#log(`team:${input.teamId}`, { seats: team.seats }, { seats: input.seats }, input.actor);
      return { ok: true as const, team: { ...teamRow(team), seats: input.seats, updatedAt: input.now } };
    });
  }

  /** Sets a team's tier (ENG-189); the accounts' seats are moved by the caller. */
  async setTeamTier(input: { teamId: string; tier: TeamTier; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true; team: TeamRow } | { ok: false; reason: "no_such_team" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", input.teamId).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      sql.exec("UPDATE teams SET tier = ?, updated_at = ? WHERE id = ?", input.tier, input.now, input.teamId);
      this.#log(`team:${input.teamId}`, { tier: team.tier }, { tier: input.tier }, input.actor);
      return { ok: true as const, team: { ...teamRow(team), tier: input.tier, updatedAt: input.now } };
    });
  }

  /**
   * Deletes a team, closing its open seats (ENG-189). The accounts' own seats are released by the
   * caller first; the rows stay for the record, marked removed.
   */
  async deleteTeam(input: { teamId: string; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true } | { ok: false; reason: "no_such_team" | "has_open_seats" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", input.teamId).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      sql.exec("UPDATE team_members SET removed_at = ? WHERE team_id = ? AND removed_at IS NULL", input.now, input.teamId);
      sql.exec("DELETE FROM teams WHERE id = ?", input.teamId);
      this.#log(`team:${input.teamId}`, { owner: team.owner, tier: team.tier, seats: team.seats }, { deleted: true }, input.actor);
      return { ok: true as const };
    });
  }

  // ─── Team invites (ENG-189): one address, one reserved seat ─────────────────

  /**
   * Creates or refreshes an invite for one address (ENG-189). Open members plus open invites may
   * never exceed the team's seats. A second invite for the same address refreshes the first in
   * place (a new token), so one address holds one open invite per team.
   */
  async createTeamInvite(input: { teamId: string; emailNorm: string; tokenHash: string; invitedBy: number; now: number; expiresAt: number }): Promise<{ ok: true; invite: TeamInviteRow } | { ok: false; reason: "no_such_team" | "seats_full" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", input.teamId).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      // The invite being refreshed already holds its seat, so it is not counted again.
      const existing = sql
        .exec<TeamInviteRowRaw>("SELECT id, team_id, email_norm, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_account, revoked_at FROM team_invites WHERE team_id = ? AND email_norm = ? AND accepted_at IS NULL AND revoked_at IS NULL", input.teamId, input.emailNorm)
        .toArray()[0];
      const members = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND removed_at IS NULL", input.teamId).toArray()[0]?.n ?? 0;
      const open = sql
        .exec<{ id: string }>("SELECT id FROM team_invites WHERE team_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?", input.teamId, input.now)
        .toArray()
        .filter((row) => row.id !== existing?.id).length;
      if (members + open >= team.seats) return { ok: false as const, reason: "seats_full" as const };
      const actor = { githubId: input.invitedBy, login: "", now: input.now };
      if (existing) {
        sql.exec("UPDATE team_invites SET token_hash = ?, invited_by = ?, created_at = ?, expires_at = ?, accepted_at = NULL, accepted_account = NULL, revoked_at = NULL WHERE id = ?", input.tokenHash, input.invitedBy, input.now, input.expiresAt, existing.id);
        this.#log(`team_invite:${existing.id}`, null, { teamId: input.teamId, emailNorm: input.emailNorm, expiresAt: input.expiresAt }, actor);
        return { ok: true as const, invite: { id: existing.id, teamId: input.teamId, emailNorm: input.emailNorm, invitedBy: input.invitedBy, createdAt: input.now, expiresAt: input.expiresAt, acceptedAt: null, acceptedAccount: null, revokedAt: null } };
      }
      const id = crypto.randomUUID();
      sql.exec("INSERT INTO team_invites (id, team_id, email_norm, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_account, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)", id, input.teamId, input.emailNorm, input.tokenHash, input.invitedBy, input.now, input.expiresAt);
      this.#log(`team_invite:${id}`, null, { teamId: input.teamId, emailNorm: input.emailNorm, expiresAt: input.expiresAt }, actor);
      return { ok: true as const, invite: { id, teamId: input.teamId, emailNorm: input.emailNorm, invitedBy: input.invitedBy, createdAt: input.now, expiresAt: input.expiresAt, acceptedAt: null, acceptedAccount: null, revokedAt: null } };
    });
  }

  /** A team's open invites (neither accepted nor revoked, not expired), newest first (ENG-189). */
  async teamInvites(teamId: string, now: number): Promise<TeamInviteRow[]> {
    return this.ctx.storage.sql
      .exec<TeamInviteRowRaw>("SELECT id, team_id, email_norm, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_account, revoked_at FROM team_invites WHERE team_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id DESC", teamId, now)
      .toArray()
      .map(teamInviteRow);
  }

  /** Revokes an open invite (ENG-189); an accepted, revoked or expired one is not found. */
  async revokeTeamInvite(input: { teamId: string; inviteId: string; now: number; actor: { githubId: number; login: string; now: number } }): Promise<{ ok: true } | { ok: false; reason: "no_such_invite" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const invite = sql
        .exec<TeamInviteRowRaw>("SELECT id, team_id, email_norm, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_account, revoked_at FROM team_invites WHERE id = ? AND team_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?", input.inviteId, input.teamId, input.now)
        .toArray()[0];
      if (!invite) return { ok: false as const, reason: "no_such_invite" as const };
      sql.exec("UPDATE team_invites SET revoked_at = ? WHERE id = ?", input.now, input.inviteId);
      this.#log(`team_invite:${input.inviteId}`, { open: true }, { revoked: true }, input.actor);
      return { ok: true as const };
    });
  }

  /** The open invite a token's SHA-256 names, with its team (ENG-189), or undefined. */
  async inviteByToken(tokenHash: string, now: number): Promise<{ invite: TeamInviteRow; team: TeamRow } | undefined> {
    const sql = this.ctx.storage.sql;
    const invite = sql
      .exec<TeamInviteRowRaw>("SELECT id, team_id, email_norm, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_account, revoked_at FROM team_invites WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?", tokenHash, now)
      .toArray()[0];
    if (!invite) return undefined;
    const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", invite.team_id).toArray()[0];
    if (!team) return undefined;
    return { invite: teamInviteRow(invite), team: teamRow(team) };
  }

  /**
   * Accepts an open invite for an account (ENG-189): the account takes the lowest free seat and
   * the invite is marked accepted. An account already on a team is refused; a removed member of
   * this team reuses their row. The caller sets the account's team tier after this write.
   */
  async acceptTeamInvite(input: { tokenHash: string; account: number; actor: { githubId: number; login: string; now: number }; now: number }): Promise<{ ok: true; team: TeamRow; member: TeamMemberRow; invite: TeamInviteRow } | { ok: false; reason: "invite_gone" | "no_such_team" | "seats_full" | "already_in_team" }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const invite = sql
        .exec<TeamInviteRowRaw>("SELECT id, team_id, email_norm, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_account, revoked_at FROM team_invites WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?", input.tokenHash, input.now)
        .toArray()[0];
      if (!invite) return { ok: false as const, reason: "invite_gone" as const };
      const team = sql.exec<TeamRowRaw>("SELECT id, owner, tier, seats, created_at, created_by, updated_at FROM teams WHERE id = ?", invite.team_id).toArray()[0];
      if (!team) return { ok: false as const, reason: "no_such_team" as const };
      const open = sql.exec<{ team_id: string }>("SELECT team_id FROM team_members WHERE account = ? AND removed_at IS NULL LIMIT 1", input.account).toArray()[0];
      if (open) return { ok: false as const, reason: "already_in_team" as const };
      const taken = new Set(sql.exec<{ seat: number }>("SELECT seat FROM team_members WHERE team_id = ? AND removed_at IS NULL", team.id).toArray().map((row) => row.seat));
      let seat: number | undefined;
      for (let n = 1; n <= team.seats; n++) {
        if (!taken.has(n)) {
          seat = n;
          break;
        }
      }
      if (seat === undefined) return { ok: false as const, reason: "seats_full" as const };
      const previous = sql.exec<{ account: number }>("SELECT account FROM team_members WHERE team_id = ? AND account = ?", team.id, input.account).toArray()[0];
      if (previous) sql.exec("UPDATE team_members SET seat = ?, role = 'member', added_at = ?, removed_at = NULL WHERE team_id = ? AND account = ?", seat, input.now, team.id, input.account);
      else sql.exec("INSERT INTO team_members (team_id, account, seat, role, added_at, removed_at) VALUES (?, ?, ?, 'member', ?, NULL)", team.id, input.account, seat, input.now);
      sql.exec("UPDATE teams SET updated_at = ? WHERE id = ?", input.now, team.id);
      sql.exec("UPDATE team_invites SET accepted_at = ?, accepted_account = ? WHERE id = ?", input.now, input.account, invite.id);
      this.#log(`team_member:${team.id}:${input.account}`, null, { seat, role: "member" }, input.actor);
      this.#log(`team_invite:${invite.id}`, { open: true }, { acceptedAccount: input.account }, input.actor);
      return { ok: true as const, team: { ...teamRow(team), updatedAt: input.now }, member: { teamId: team.id, account: input.account, seat, role: "member" as const, addedAt: input.now, removedAt: null }, invite: { ...teamInviteRow(invite), acceptedAt: input.now, acceptedAccount: input.account } };
    });
  }

  // ─── Email log (email-log.ts) ─────────────────────────────────────────────

  /**
   * Records outbound user emails in `email_log`, one row per (message_id, address). Invalid rows
   * are skipped defensively; the route validates first. Returns how many rows were inserted.
   */
  /** ENG-951: records one sent automatic email in the shared email log, source "automated". */
  async logEmailEntry(_githubId: number, email: string, kind: string, _period: string, subject: string, sender: string, at: number, messageId: string, skipReason?: string): Promise<void> {
    const match = /<([^<>\s]+)>/.exec(sender);
    await this.logEmailEntries([
      {
        address: normaliseAddress(email),
        subject,
        purpose: kind,
        sender: normaliseAddress(match ? match[1]! : sender),
        ts: at,
        messageId,
        source: "automated",
        agent: null,
        ...(skipReason ? { skipReason } : {}),
      },
    ]);
  }

  async logEmailEntries(entries: readonly unknown[]): Promise<{ inserted: number }> {
    if (!Array.isArray(entries)) return { inserted: 0 };
    const sql = this.ctx.storage.sql;
    let inserted = 0;
    for (const raw of entries) {
      const parsed = parseEmailLogEntry(raw);
      if (!parsed.ok) continue;
      const entry = parsed.value;
      try {
        const rows = sql
          .exec<{ id: number }>(
            `INSERT OR IGNORE INTO email_log (address, subject, purpose, sender, ts, message_id, source, agent, skip_reason, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            entry.address,
            entry.subject,
            entry.purpose,
            entry.sender,
            entry.ts,
            entry.messageId,
            entry.source,
            entry.agent ?? null,
            entry.skipReason ?? null,
            entry.createdAt ?? entry.ts,
          )
          .toArray();
        if (rows.length > 0) inserted++;
      } catch {
        // Skip a row the database refuses; the rest still go in.
      }
    }
    return { inserted };
  }

  /** The email log, newest first, with exact filters and a limit clamped to 1..500 (default 100). */
  async listEmailLog(filter: EmailLogFilter = {}): Promise<EmailLogRow[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.from !== undefined) {
      where.push("ts >= ?");
      params.push(filter.from);
    }
    if (filter.to !== undefined) {
      where.push("ts <= ?");
      params.push(filter.to);
    }
    if (filter.sender !== undefined) {
      where.push("sender = ?");
      params.push(normaliseAddress(filter.sender));
    }
    if (filter.address !== undefined) {
      where.push("address = ?");
      params.push(normaliseAddress(filter.address));
    }
    if (filter.purpose !== undefined) {
      where.push("purpose = ?");
      params.push(filter.purpose.trim().toLowerCase());
    }
    const rawLimit = filter.limit ?? 100;
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 100;
    const rows = this.ctx.storage.sql
      .exec<{ address: string; subject: string; purpose: string; sender: string; ts: number; message_id: string; source: EmailLogRow["source"]; agent: string | null; skip_reason: string | null }>(
        `SELECT address, subject, purpose, sender, ts, message_id, source, agent, skip_reason FROM email_log
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY ts DESC, id DESC LIMIT ?`,
        ...params,
        limit,
      )
      .toArray();
    return rows.map((row) => ({
      address: row.address,
      subject: row.subject,
      purpose: row.purpose,
      sender: row.sender,
      ts: row.ts,
      messageId: row.message_id,
      source: row.source,
      agent: row.agent,
      skipReason: row.skip_reason ?? null,
    }));
  }

  /** Whether an address got an email of this purpose since `since` (and up to `until`), with the newest 20 rows. */
  async checkEmailLog(input: { address: string; purpose: string; since: number; until?: number }): Promise<EmailLogCheck> {
    const where = ["address = ?", "purpose = ?", "ts >= ?", "skip_reason IS NULL"];
    const params: unknown[] = [normaliseAddress(input.address), input.purpose.trim().toLowerCase(), input.since];
    if (input.until !== undefined) {
      where.push("ts <= ?");
      params.push(input.until);
    }
    const clause = where.join(" AND ");
    const sql = this.ctx.storage.sql;
    const summary = sql
      .exec<{ count: number; last_ts: number | null }>(`SELECT COUNT(*) AS count, MAX(ts) AS last_ts FROM email_log WHERE ${clause}`, ...params)
      .toArray()[0];
    const rows = sql
      .exec<{ address: string; subject: string; purpose: string; sender: string; ts: number; message_id: string; source: EmailLogRow["source"]; agent: string | null; skip_reason: string | null }>(
        `SELECT address, subject, purpose, sender, ts, message_id, source, agent, skip_reason FROM email_log
         WHERE ${clause} ORDER BY ts DESC, id DESC LIMIT 20`,
        ...params,
      )
      .toArray();
    const count = summary?.count ?? 0;
    return {
      found: count > 0,
      count,
      lastTs: summary?.last_ts ?? null,
      entries: rows.map((row) => ({
        address: row.address,
        subject: row.subject,
        purpose: row.purpose,
        sender: row.sender,
        ts: row.ts,
        messageId: row.message_id,
        source: row.source,
        agent: row.agent,
        skipReason: row.skip_reason ?? null,
      })),
    };
  }

  // ─── Try keys (ENG-706): an unclaimed key tried before signing in ──────────

  /** One try key's row, for authentication; undefined when no key has that id. */
  async tryKey(id: string): Promise<TryKeyRow | undefined> {
    return tryKeyById(this.ctx.storage.sql, id);
  }

  /** The key's state at `now` (and notes its expiry in the funnel the first time it is seen expired). */
  async tryKeyStatus(id: string, settings: TryKeySettingsConfig, cachedTokenWeight: number, now: number): Promise<{ row: TryKeyRow; state: TryKeyState } | undefined> {
    const sql = this.ctx.storage.sql;
    const row = tryKeyById(sql, id);
    if (!row) return undefined;
    const state = tryKeyState(row, settings.tryKeyRealTokens, cachedTokenWeight, now);
    if (state === "expired") noteTryExpiredRow(sql, row, now);
    return { row, state };
  }

  /** POST /v1/try-keys: issues a key, or refuses (daily cost cap, per-network or per-device limit). */
  async issueTryKey(input: TryIssueInput): Promise<TryIssueResult> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => issueTryKeyRow(sql, input));
  }

  /** Holds one request's worst-case tokens and cost estimate against a try key. */
  async reserveTry(input: TryReserveInput): Promise<TryReserveResult> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => reserveTryRow(sql, input));
  }

  /** Settles one attempt on a try key: usage, provider cost, funnel rows, quota headers' numbers. */
  async settleTry(input: TrySettleInput): Promise<TrySettleResult> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => settleTryRow(sql, input));
  }

  /** Marks a try key claimed by an account (once) and returns the usage to carry into its week. */
  async claimTry(input: { keyHash: string; account: number; eligible: boolean; settings: TryKeySettingsConfig; cachedTokenWeight: number; now: number }): Promise<TryClaimResult> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const result = claimTryKeyRow(sql, input);
      // ENG-988: the visitor id the claimed try key was issued with becomes the account's, when
      // the account has none yet (an install from a tagged dl.new page that tried before sign-up).
      if (result.claimed) sql.exec("UPDATE people SET visitor_id = COALESCE(visitor_id, (SELECT visitor_id FROM try_keys WHERE key_hash = ?)) WHERE github_id = ?", input.keyHash, input.account);
      return result;
    });
  }

  /** ENG-706 follow-up: keys claimed by `account` whose usage is not in its meter yet. */
  async pendingTryCarries(account: number): Promise<PendingTryCarry[]> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => pendingTryCarriesRows(sql, account));
  }

  /** ENG-706 follow-up: records that a claimed key's usage is now in the account's meter. */
  async markTryCarried(id: string, now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => markTryCarriedRow(sql, id, now));
  }

  /** GET /admin/try-keys: the day's spend against the cap, live keys, and the newest keys. */
  async tryKeyReport(input: { settings: TryKeySettingsConfig; cachedTokenWeight: number; now: number; limit?: number; since?: number; until?: number }): Promise<TryKeyReport> {
    return readTryKeyReport(this.ctx.storage.sql, input);
  }
}

/** The tables GET /admin/metrics counts rows of: the raw log, its rollups and the other big ones. */
const STORAGE_TABLES = [
  "requests",
  "provider_attempts",
  "events",
  "daily_activity",
  "person_daily",
  "person_events",
  "person_event_types",
  "person_totals",
  "people",
  "upstream_timings",
  "host_failures",
  "use_descriptions",
  "use_sessions",
  "trust_sessions",
  "moderation_decisions",
  "config_log",
] as const;

/**
 * Tables with a `github_id` column that deleting a person leaves alone: money. `payments` is the
 * revenue record and `customers` maps a Stripe customer to whose it was, so a late refund or
 * dispute webhook still finds its account. The admin reset (deletePerson's `money`) removes them too.
 */
export const PERSON_DELETE_KEEPS: ReadonlySet<string> = new Set(["payments", "customers"]);

/** Every table of this database with a `github_id` column (the person-keyed ones). */
function personTables(sql: Sql): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' ORDER BY name")
    .toArray()
    .map((row) => row.name)
    .filter((table) => sql.exec<{ name: string }>("SELECT name FROM pragma_table_info(?) WHERE name = 'github_id'", table).toArray().length > 0);
}

/** `{table: n}` as `{"<prefix>.table": n}`. */
function prefixed(prefix: string, counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).map(([table, n]) => [`${prefix}.${table}`, n]));
}

/** The database's size in bytes: `databaseSize` where the runtime has it (Cloudflare), else null. */
function databaseSize(sql: unknown): number | null {
  const size = (sql as { databaseSize?: unknown }).databaseSize;
  return typeof size === "number" && Number.isFinite(size) ? size : null;
}

function countMap(rows: Array<{ k: number; n: number }>): Map<number, number> {
  return new Map(rows.map((row) => [row.k, row.n]));
}

/**
 * ENG-892: external accounts are everyone except admins (ADMIN_GITHUB_IDS, admitted_via 'admin',
 * or a person_daily row flagged is_admin) and internal service accounts (internal_accounts). The
 * same population as users.csv: blocked accounts stay in (they are a separate flag).
 */
function externalActivity(
  sql: Sql,
  input: { from: number; until: number; fromDay: number; untilDay: number; adminIds: readonly number[] },
): {
  activeByDay: Map<number, number>;
  signupsByDay: Map<number, number>;
  weeklyActive: Map<number, number>;
  weeklyActiveNotBlocked: Map<number, number>;
  cohort: Array<{ github_id: number; admitted_at: number; status: string; signup_source: string | null }>;
} {
  const admins = JSON.stringify(input.adminIds);
  const { from, until, fromDay, untilDay } = input;
  const activeByDay = countMap(sql.exec<{ k: number; n: number }>(
    `SELECT a.day AS k, COUNT(*) AS n FROM ${ACTIVE_DAYS} a
     WHERE a.day >= ? AND a.day < ?
       AND a.github_id NOT IN (SELECT value FROM json_each(?))
       AND a.github_id NOT IN (SELECT github_id FROM person_daily WHERE is_admin = 1)
       AND ${notInternalOrSynthetic("a.github_id")}
       AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = a.github_id AND p.admitted_via = 'admin')
     GROUP BY k`,
    fromDay,
    untilDay,
    admins,
  ).toArray());
  const signupsByDay = countMap(sql.exec<{ k: number; n: number }>(
    `SELECT p.admitted_at / ${DAY_MS} AS k, COUNT(*) AS n FROM people p
     WHERE p.admitted_at >= ? AND p.admitted_at < ?
       AND p.admitted_via != 'admin'
       AND p.github_id NOT IN (SELECT value FROM json_each(?))
       AND ${notInternalOrSynthetic("p.github_id")}
     GROUP BY k`,
    from,
    until,
    admins,
  ).toArray());
  const weeklyActive = countMap(sql.exec<{ k: number; n: number }>(
    `SELECT ${WEEK_OF_DAY("a.day")} AS k, COUNT(DISTINCT a.github_id) AS n FROM ${ACTIVE_DAYS} a
     WHERE a.day >= ? AND a.day < ?
       AND a.github_id NOT IN (SELECT value FROM json_each(?))
       AND a.github_id NOT IN (SELECT github_id FROM person_daily WHERE is_admin = 1)
       AND ${notInternalOrSynthetic("a.github_id")}
       AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = a.github_id AND p.admitted_via = 'admin')
     GROUP BY k`,
    weekStart(from) / DAY_MS,
    untilDay,
    admins,
  ).toArray());
  const weeklyActiveNotBlocked = countMap(sql.exec<{ k: number; n: number }>(
    `SELECT ${WEEK_OF_DAY("a.day")} AS k, COUNT(DISTINCT a.github_id) AS n FROM ${ACTIVE_DAYS} a
     WHERE a.day >= ? AND a.day < ?
       AND a.github_id NOT IN (SELECT value FROM json_each(?))
       AND a.github_id NOT IN (SELECT github_id FROM person_daily WHERE is_admin = 1)
       AND ${notInternalOrSynthetic("a.github_id")}
       AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = a.github_id AND p.admitted_via = 'admin')
       AND a.github_id NOT IN (SELECT github_id FROM people WHERE status = 'blocked')
     GROUP BY k`,
    weekStart(from) / DAY_MS,
    untilDay,
    admins,
  ).toArray());
  const cohort = sql.exec<{ github_id: number; admitted_at: number; status: string; signup_source: string | null }>(
    `SELECT p.github_id, p.admitted_at, p.status, p.signup_source FROM people p
     WHERE p.admitted_at >= ? AND p.admitted_at < ?
       AND p.admitted_via != 'admin'
       AND p.github_id NOT IN (SELECT value FROM json_each(?))
       AND ${notInternalOrSynthetic("p.github_id")}`,
    from,
    until,
    admins,
  ).toArray();
  return { activeByDay, signupsByDay, weeklyActive, weeklyActiveNotBlocked, cohort };
}

/** Keys that are never folded into "other" in retentionCuts. */
const CUT_PROTECTED_KEYS = new Set(["unknown", "direct", "paid", "free"]);

/** Keep every key when there are at most 12; else the top 10 by size plus the rest under "other". */
function foldCutKeys(entries: Array<[string, number[]]>): Array<[string, number[]]> {
  if (entries.length <= 12) return entries;
  const sorted = [...entries].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const kept = sorted.slice(0, 10);
  const keptKeys = new Set(kept.map(([key]) => key));
  for (const entry of sorted.slice(10)) {
    if (CUT_PROTECTED_KEYS.has(entry[0]) && !keptKeys.has(entry[0])) {
      kept.push(entry);
      keptKeys.add(entry[0]);
    }
  }
  const rest = sorted.filter(([key]) => !keptKeys.has(key));
  if (rest.length === 0) return kept;
  const folded = rest.flatMap(([, members]) => members);
  const other = kept.find(([key]) => key === "other");
  if (other) {
    other[1].push(...folded);
    return kept;
  }
  return [...kept, ["other", folded]];
}

/**
 * ENG-892: retention by plan, sign-up source and first agent, per sign-up week, external accounts
 * only (admins and internal service accounts left out). `byPlan` / `bySource` / `byFirstAgent`
 * keep blocked accounts in, as the headline `retention` does; `*NotBlocked` are the same cut with
 * abuse-blocked accounts left out (as `retentionNotBlocked`). `paid` means the account is on a
 * paid plan now (subscriptions.state 'active' or 'past_due') or has paid a paid-plan invoice
 * (payments kind 'pro', amount_cents > 0): a payer who later cancels stays `paid`, a card trial
 * that never paid is `free`; otherwise `free`. `bySource` is people.signup_source ?? "unknown";
 * `byFirstAgent` is the first `first_request` funnel row's props.tool, else
 * agent_pick_people.first_agent, else "unknown".
 */
function retentionCutsOf(input: {
  cohort: Array<{ github_id: number; admitted_at: number; status: string; signup_source: string | null }>;
  weeksByPerson: Map<number, Set<number>>;
  funnelAgent: Map<number, string>;
  firstPicks: Map<number, string>;
  paidIds: ReadonlySet<number>;
  blockedIds: ReadonlySet<number>;
  currentWeek: number;
  from: number;
  until: number;
}) {
  type CutRow = { key: string; signupWeek: string; size: number; weeks: Array<{ offset: number; active: number; rate: number }> };
  const cuts = {
    byPlan: new Map<number, Map<string, number[]>>(),
    bySource: new Map<number, Map<string, number[]>>(),
    byFirstAgent: new Map<number, Map<string, number[]>>(),
  };
  const add = (cut: Map<number, Map<string, number[]>>, week: number, key: string, id: number) => {
    const byKey = cut.get(week) ?? new Map<string, number[]>();
    cut.set(week, byKey);
    const members = byKey.get(key) ?? [];
    byKey.set(key, members);
    members.push(id);
  };
  for (const person of input.cohort) {
    const week = weekStart(person.admitted_at);
    add(cuts.byPlan, week, input.paidIds.has(person.github_id) ? "paid" : "free", person.github_id);
    add(cuts.bySource, week, person.signup_source ?? "unknown", person.github_id);
    add(cuts.byFirstAgent, week, input.funnelAgent.get(person.github_id) ?? input.firstPicks.get(person.github_id) ?? "unknown", person.github_id);
  }
  // Fold once per cut (foldCutKeys merges into the member lists), then read the rows twice: with
  // every external account and with the blocked ones left out.
  const weeksOf = (cut: Map<number, Map<string, number[]>>) =>
    [...cut.entries()].sort(([a], [b]) => a - b).map(([week, byKey]) => ({ week, groups: foldCutKeys([...byKey.entries()]) }));
  const rowsOf = (weeks: ReturnType<typeof weeksOf>, notBlocked: boolean) => {
    const rows: CutRow[] = [];
    for (const { week, groups } of weeks) {
      for (const [key, all] of groups) {
        const members = notBlocked ? all.filter((id) => !input.blockedIds.has(id)) : all;
        if (members.length === 0) continue;
        const weeks = [];
        for (let offset = 0; week + offset * WEEK_MS <= input.currentWeek; offset++) {
          const target = week + offset * WEEK_MS;
          const active = members.filter((id) => input.weeksByPerson.get(id)?.has(target)).length;
          weeks.push({ offset, active, rate: round(active / members.length, 4) });
        }
        rows.push({ key, signupWeek: isoDay(week), size: members.length, weeks });
      }
    }
    return rows.sort((a, b) => a.signupWeek.localeCompare(b.signupWeek) || b.size - a.size || a.key.localeCompare(b.key));
  };
  const plans = weeksOf(cuts.byPlan);
  const sources = weeksOf(cuts.bySource);
  const agents = weeksOf(cuts.byFirstAgent);
  return {
    window: { from: isoDay(input.from), to: isoDay(input.until - DAY_MS) },
    byPlan: rowsOf(plans, false),
    byPlanNotBlocked: rowsOf(plans, true),
    bySource: rowsOf(sources, false),
    bySourceNotBlocked: rowsOf(sources, true),
    byFirstAgent: rowsOf(agents, false),
    byFirstAgentNotBlocked: rowsOf(agents, true),
  };
}

/** Nearest-rank percentile of an ascending list; null when empty. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

/** Cached prompt tokens as a share of prompt tokens, 0..1; null when there were none. */
export function share(cached: number, promptTokens: number): number | null {
  return promptTokens > 0 ? round(cached / promptTokens, 4) : null;
}

function round(value: number, places = 6): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

const COOLDOWN_PREFIX = "cooldown:";
const TIMEOUT_STREAK_PREFIX = "timeout_streak:";

/** The providers still cooling down at `now` (coolDownProvider), as `{ cooledDown, cooledUntil }`, or nothing when none are. */
function cooledDownProviders(sql: Sql, now: number): { cooledDown?: string[]; cooledUntil?: Record<string, number> } {
  const rows = sql.exec<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'cooldown:%'").toArray();
  const active = rows.filter((row) => Number(row.value) > now);
  const cooled = active.map((row) => row.key.slice(COOLDOWN_PREFIX.length));
  if (cooled.length === 0) return {};
  const cooledUntil: Record<string, number> = {};
  for (const row of active) cooledUntil[row.key.slice(COOLDOWN_PREFIX.length)] = Number(row.value);
  return { cooledDown: cooled, cooledUntil };
}
