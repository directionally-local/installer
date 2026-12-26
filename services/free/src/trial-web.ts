/**
 * dl.new's free trials, the service side (trials.ts has the rules and the numbers):
 *
 *   - card trials: started when a trial Checkout is claimed, ended in Stripe when the trial's
 *     counted tokens are used (`convertTrial`, `trial_end=now` with the launch offer's coupon on
 *     that first real charge), or by Stripe itself after 30 days (the webhooks: `finishCardTrial`),
 *     and the coupon put on the subscription before that backstop (`trialWillEnd`);
 *   - no-card trials: the GitHub sign-in on dl.new/trial (`noCardTrialSignIn`) with the free
 *     tier's account checks, one per GitHub account and per verified email;
 *   - their emails: welcome_trial_card, welcome_trial_nocard, trial_card_80, trial_converted.
 *
 * Routed from paid-web.ts (claim, sign-in, webhooks) and app.ts (chat: conversion, 80% notice).
 */

import type { GithubSignals } from "./admission.js";
import { accountIdOf } from "./accounts.js";
import { account, alert, countRefusal, directory, grantLaunchBonus, networkHash, runtime, spendTrialSignup, userEmail, type Ctx } from "./app.js";
import { emailBlocked, emailDomain, isDisposableDomain, normalizeEmail, PUBLIC_EMAIL_DOMAINS } from "./email-guard.js";
import { apiError } from "./errors.js";
import { BONUS_LINE } from "./gpt6-bonus.js";
import { PLANS, isPlanId, planBudgetLines, planOfPrice, promoPlan, type PlanId } from "./plan-prices.js";
import { approxTokens, isLitePlan, type PlanSettingsConfig } from "./plans.js";
import { attachCoupon, cancelsAtPeriodEnd, endTrialNow, invoiceDiscountPercent, isCouponRefusal, periodEnd, planState, promoEligible, StripeError, subscriptionPrice, subscriptionTrial } from "./stripe.js";
import {
  countedText,
  dayText,
  declinedRecently,
  realShare,
  trialCountedLimit,
  type TrialMeter,
  type TrialSettingsConfig,
} from "./trials.js";
import type { TrialEmailValues } from "./user-emails.js";
import type { Campaign, Touch } from "./web-signup.js";
import { DAY_MS, isoDay } from "./week.js";
import { capacityFull, freeCapacityFullMessage, freePlanRealTokens, FREE_PLAN_EMAIL_USED_MESSAGE, FREE_PLAN_NOT_ELIGIBLE_MESSAGE, FREE_PLAN_URL, oldEnough, starterLine, type FreePlanRefusal, type FreePlanSettingsConfig } from "./free-plan.js";
import { allowlisted } from "./moderation.js";
import type { RefusalReason } from "./refusals.js";

type TrialConfig = TrialSettingsConfig & PlanSettingsConfig & { cachedTokenWeight: number; promoPercentOff: number };

// ─── Emails ─────────────────────────────────────────────────────────────────

function limitsText(plan: PlanId, config: PlanSettingsConfig & { cachedTokenWeight: number }): string {
  // ENG-281: one weekly budget and the models' rates, never a sum of per-model allowances.
  return planBudgetLines(plan, config);
}

/** The card trial emails' common values: the plan, its price, the launch offer line, the trial's size and end. */
export function cardTrialEmailValues(input: { plan: PlanId; config: TrialConfig; promoEligible: boolean; endsAt: number | null; realLimit?: number }): TrialEmailValues {
  const { plan, config } = input;
  return {
    plan: PLANS[plan].name,
    price: `$${PLANS[plan].priceUsd}/mo`,
    promo: input.promoEligible ? ` (first month ${config.promoPercentOff}% off)` : "",
    tokens: countedText(input.realLimit ?? config.cardTrialTokens),
    ends: input.endsAt === null ? `day ${config.cardTrialDays}` : dayText(input.endsAt),
    limits: limitsText(plan, config),
  };
}

async function sendCardWelcome(c: Ctx, accountNumber: number, plan: PlanId, trial: { promoEligible: boolean; endsAt: number | null; realLimit: number; subscriptionId: string }): Promise<void> {
  const { config } = await runtime(c);
  await userEmail(c, config, "welcome_trial_card", accountNumber, trial.subscriptionId, { trial: cardTrialEmailValues({ plan, config, promoEligible: trial.promoEligible, endsAt: trial.endsAt, realLimit: trial.realLimit }) });
}

/** trial_card_80, once per trial (the chat claims the notice first). */
export async function sendTrial80(c: Ctx, accountNumber: number, trial: TrialMeter): Promise<void> {
  const { config } = await runtime(c);
  if (trial.kind !== "card" || !isPlanId(trial.plan)) return;
  const usedReal = realShare(trial.counted, trial.limit, trial.realLimit);
  await userEmail(c, config, "trial_card_80", accountNumber, trial.subscriptionId ?? "", {
    trial: {
      ...cardTrialEmailValues({ plan: trial.plan, config, promoEligible: trial.promoCoupon !== null, endsAt: trial.endsAt, realLimit: trial.realLimit }),
      share: String(Math.min(99, Math.max(80, Math.floor((trial.counted / Math.max(1, trial.limit)) * 100)))),
      used: approxTokens(usedReal),
      left: approxTokens(Math.max(0, trial.realLimit - usedReal)),
    },
  });
}

// ─── Card trials ────────────────────────────────────────────────────────────

/**
 * A claimed trial Checkout: the Directory's record and the account's meter. One card trial per
 * account: a second one gets a trial of 0 tokens, so its plan starts at the first request (or
 * right here, `convertTrial`). An open no-card trial ends: the plan's trial replaces it.
 */
export async function startCardTrialOnClaim(c: Ctx, accountNumber: number, input: { plan: PlanId; subscriptionId: string; subscription: Record<string, any> | null; startedAt: number; promoEligible?: string }): Promise<"started" | "repeat"> {
  const { config } = await runtime(c);
  const dir = directory(c);
  const person = account(c, accountNumber);
  const repeat = await dir.hadOtherCardTrial(accountNumber, input.subscriptionId);
  const trial = input.subscription ? subscriptionTrial(input.subscription) : { trialing: true, trialEnd: input.startedAt + config.cardTrialDays * DAY_MS };
  const limit = repeat ? 0 : trialCountedLimit("card", config);
  const realLimit = repeat ? 0 : config.cardTrialTokens;
  const before = await person.trial(c.now());
  if (before && before.kind === "nocard" && before.active) {
    await person.endTrial({ reason: "plan", at: c.now() });
    await dir.endTrial({ account: accountNumber, kind: "nocard", reason: "plan", at: c.now() });
  }
  await dir.recordCardTrial({ subscriptionId: input.subscriptionId, plan: input.plan, limit, startedAt: input.startedAt, endsAt: trial.trialEnd, account: accountNumber });
  const started = await person.startTrial({ kind: "card", limit, realLimit, startedAt: input.startedAt, endsAt: trial.trialEnd, plan: input.plan, subscriptionId: input.subscriptionId, promoCoupon: input.promoEligible ?? null });
  if (repeat) {
    // A second card trial on one account: the plan starts now. A failure the owner hears about;
    // the account's next request tries again (503 trial_converting), and Stripe's own trial end is the backstop.
    const task = convertTrial(c, accountNumber)
      .catch((error): ConversionResult => {
        console.error("trial: repeat conversion failed", error instanceof Error ? error.message : "error");
        return "failed";
      })
      .then(async (result) => {
        if (result === "failed") await repeatConversionFailed(c, accountNumber, input.subscriptionId);
        return result;
      });
    if (c.background) c.background(task);
    else await task;
    return "repeat";
  }
  if (started) {
    const welcome = sendCardWelcome(c, accountNumber, input.plan, { promoEligible: input.promoEligible !== undefined, endsAt: trial.trialEnd, realLimit, subscriptionId: input.subscriptionId }).catch((error) =>
      console.error("trial: welcome failed", error instanceof Error ? error.message : "error"),
    );
    if (c.background) c.background(welcome);
    else await welcome;
  }
  return "started";
}

/** The owner's alert when a repeat card trial's plan didn't start at the claim. Never throws. */
async function repeatConversionFailed(c: Ctx, accountNumber: number, subscriptionId: string): Promise<void> {
  try {
    await alert(c, [
      {
        subject: "dl.new: a repeat card trial's plan didn't start",
        text: `Account ${accountIdOf(accountNumber)} claimed a second card trial (subscription ${subscriptionId}); its plan should start at once, but ending the Stripe trial failed.\nThe account's next request tries again (it answers 503 trial_converting meanwhile), and Stripe ends the trial itself after the trial days. To start it now: end the trial in the Stripe Dashboard.`,
      },
    ]);
  } catch (error) {
    console.error("trial: repeat conversion alert failed", error instanceof Error ? error.name : "error");
  }
}

/** A plan claimed without a trial: an open no-card trial ends (the plan replaces it). */
export async function endNoCardTrialForPlan(c: Ctx, accountNumber: number): Promise<void> {
  const person = account(c, accountNumber);
  const before = await person.trial(c.now());
  if (before && before.kind === "nocard" && before.active) {
    await person.endTrial({ reason: "plan", at: c.now() });
    await directory(c).endTrial({ account: accountNumber, kind: "nocard", reason: "plan", at: c.now() });
  }
}

/**
 * The card trial is over and the plan started (Stripe charged the first month): the meter
 * closes, the Directory stops projecting it, the GPT-6 launch bonus is granted (paying now),
 * and trial_converted goes out once. `promoPercent`: what the first charge took off, if anything.
 */
export async function finishCardTrial(c: Ctx, accountNumber: number, input: { subscriptionId?: string; promoPercent: number | null; reason?: "used" | "expired" }): Promise<boolean> {
  const person = account(c, accountNumber);
  const trial = await person.trial(c.now());
  if (!trial || trial.kind !== "card") return false;
  const reason = input.reason ?? (trial.usedUp ? "used" : "expired");
  const ended = await person.endTrial({ reason, at: c.now(), ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}) });
  if (!ended) return false;
  await directory(c).endTrial({ ...(trial.subscriptionId ? { subscriptionId: trial.subscriptionId } : { account: accountNumber }), kind: "card", reason, at: c.now() });
  const { config } = await runtime(c);
  const plan = isPlanId(trial.plan) ? trial.plan : ((await person.billing()).tier ?? "starter");
  // ENG-454: Lite never holds the GPT-6 launch bonus — a $3 plan can't carry ~$8.67/mo of OpenAI
  // — so a Lite card trial that converts grants nothing and its email says nothing about it.
  const granted = isLitePlan(plan) ? false : await grantLaunchBonus(c, accountNumber).catch(() => false);
  const task = userEmail(c, config, "trial_converted", accountNumber, trial.subscriptionId ?? String(trial.startedAt), {
    trial: {
      plan: PLANS[plan].name,
      price: `$${PLANS[plan].priceUsd}/mo`,
      promo: input.promoPercent ? ` first month ${input.promoPercent}% off.` : "",
      reason:
        trial.realLimit === 0
          ? "your dl.new account already had its free trial (one per account), so this plan started when you set it up and your card was charged."
          : reason === "used"
            ? `you used your ${countedText(trial.realLimit)} free trial tokens, so your plan started and your card was charged.`
            : "your free trial ended, so your plan started and your card was charged.",
      limits: limitsText(plan, config),
      bonus: granted ? `plus ${BONUS_LINE}, launch bonus through 31 Jan 2027.\n` : "",
    },
  }).catch(() => "failed");
  if (c.background) c.background(task);
  else await task;
  return true;
}

export type ConversionResult = "converted" | "declined" | "busy" | "failed" | "none";

/**
 * Ends a used card trial in Stripe now (`trial_end=now`): the first real charge happens at once,
 * with the launch offer's coupon when the Checkout was eligible (a refused coupon: the charge
 * goes ahead at full price and the owner is told). One caller at a time; a declined card holds
 * further attempts off for DECLINE_HOLD_MS.
 */
export async function convertTrial(c: Ctx, accountNumber: number): Promise<ConversionResult> {
  const person = account(c, accountNumber);
  const now = c.now();
  const trial = await person.trial(now);
  if (!trial || trial.kind !== "card" || !trial.active) return "none";
  if (declinedRecently(trial, now)) return "declined";
  const billing = await person.billing();
  const subscriptionId = trial.subscriptionId ?? billing.subscriptionId;
  const key = c.config.stripe.secretKey;
  if (!subscriptionId || !key) return "failed";
  if (!(await person.claimTrialConversion(now))) return "busy";
  const end = (coupon: string | undefined) => endTrialNow(c.fetch, key, { subscriptionId, ...(coupon ? { coupon } : {}), idempotencyKey: `trial-end-${subscriptionId}-${coupon ?? "none"}-${Math.floor(now / 60_000)}` });
  let subscription: Record<string, any>;
  let promoApplied = trial.promoCoupon !== null;
  try {
    try {
      subscription = await end(trial.promoCoupon ?? undefined);
    } catch (error) {
      if (!trial.promoCoupon || !isCouponRefusal(error)) throw error;
      promoApplied = false;
      await alert(c, [{ subject: "dl.new: launch offer coupon refused at a trial's first charge", text: `Stripe refused the coupon "${trial.promoCoupon}" when a card trial ended (subscription ${subscriptionId}): ${error instanceof Error ? error.message : "error"}. The first month was charged at full price. Check the coupon has no redeem-by date before the last trial ends.` }]);
      subscription = await end(undefined);
    }
  } catch (error) {
    if (error instanceof StripeError && error.status === 402) {
      await person.releaseTrialConversion(now);
      return "declined";
    }
    await person.releaseTrialConversion();
    console.error("trial: conversion failed", error instanceof StripeError ? error.status : "error");
    return "failed";
  }
  const state = planState(subscription.status);
  await person.applySubscription({ subscriptionId, state, periodEnd: periodEnd(subscription), cancelAtPeriodEnd: cancelsAtPeriodEnd(subscription), eventAt: Math.floor(now / 1000), trial: subscriptionTrial(subscription), paymentFailed: false });
  // ENG-753: mirror the account's whole subscription state (any other active subscription included).
  const summary = await person.subscriptionSummary();
  await directory(c).mirrorSubscription({ githubId: accountNumber, state: summary.state, periodEnd: summary.periodEnd, eventAt: Math.floor(now / 1000) });
  if (subscription.status === "trialing") {
    await person.releaseTrialConversion();
    return "failed";
  }
  const { config } = await runtime(c);
  await finishCardTrial(c, accountNumber, { subscriptionId, promoPercent: promoApplied ? config.promoPercentOff : null, reason: "used" });
  return "converted";
}

/**
 * A subscription event for a claimed plan: the billing row's trial flags follow Stripe, and a
 * trial that is over in Stripe (active, or ended) closes here. `promoPercent` from the invoice
 * when there is one.
 */
export async function trialFromSubscription(c: Ctx, accountNumber: number, subscription: Record<string, any>, deleted: boolean): Promise<void> {
  const person = account(c, accountNumber);
  const trial = await person.trial(c.now());
  if (!trial || trial.kind !== "card" || trial.endedAt !== null) return;
  if (trial.subscriptionId && typeof subscription.id === "string" && subscription.id !== trial.subscriptionId) return;
  if (deleted || subscription.status === "canceled" || subscription.status === "incomplete_expired") {
    if (await person.endTrial({ reason: "canceled", at: c.now() })) await directory(c).endTrial({ ...(trial.subscriptionId ? { subscriptionId: trial.subscriptionId } : { account: accountNumber }), kind: "card", reason: "canceled", at: c.now() });
    return;
  }
  if (subscription.status === "active") {
    const discounted = (Array.isArray(subscription.discounts) && subscription.discounts.length > 0) || (subscription.discount !== null && subscription.discount !== undefined);
    const { config } = await runtime(c);
    await finishCardTrial(c, accountNumber, { subscriptionId: subscription.id, promoPercent: discounted && trial.promoCoupon ? config.promoPercentOff : null });
  }
}

/** invoice.paid with money taken while the account's card trial is open: the plan started. */
export async function trialFromInvoice(c: Ctx, accountNumber: number, invoice: Record<string, any>, subscriptionId: string): Promise<void> {
  const person = account(c, accountNumber);
  const trial = await person.trial(c.now());
  if (!trial || trial.kind !== "card" || trial.endedAt !== null) return;
  if (trial.subscriptionId && trial.subscriptionId !== subscriptionId) return;
  const percent = invoiceDiscountPercent(invoice);
  await person.applySubscription({ subscriptionId, state: "active", periodEnd: undefined, eventAt: Math.floor(c.now() / 1000), trial: { trialing: false, trialEnd: null } });
  await finishCardTrial(c, accountNumber, { subscriptionId, promoPercent: percent > 0 ? percent : null });
}

/**
 * customer.subscription.trial_will_end (3 days before Stripe's 30-day backstop, and when a trial
 * is ended now): a trialing subscription whose Checkout was in the launch offer's window gets
 * the coupon now, so it lands on the first real charge, never on the $0 trial invoice.
 */
export async function trialWillEnd(c: Ctx, subscription: Record<string, any>): Promise<string> {
  const coupon = promoEligible(subscription);
  if (subscription.status !== "trialing" || !coupon || typeof subscription.id !== "string") return "trial_will_end";
  // The launch offer never covers Lite or a Fast plan, and the Checkout's `promo_eligible` stays on
  // the subscription's metadata, so a Customer Portal switch to one of those prices mid-trial would
  // otherwise put the coupon on a $3 charge (ENG-581). The price it is on now decides.
  const plan = planOfPrice(c.config.stripe.prices ?? {}, subscriptionPrice(subscription));
  if (plan !== undefined && !promoPlan(plan)) return "trial_offer_not_covered";
  const discounted = (Array.isArray(subscription.discounts) && subscription.discounts.length > 0) || (subscription.discount !== null && subscription.discount !== undefined);
  if (discounted) return "trial_coupon_present";
  const key = c.config.stripe.secretKey;
  if (!key) return "trial_will_end";
  try {
    await attachCoupon(c.fetch, key, { subscriptionId: subscription.id, coupon, idempotencyKey: `trial-coupon-${subscription.id}` });
    return "trial_coupon_attached";
  } catch (error) {
    await alert(c, [{ subject: "dl.new: launch offer coupon not attached before a trial's first charge", text: `Stripe refused the coupon "${coupon}" for subscription ${subscription.id}: ${error instanceof Error ? error.message : "error"}. Its first month will be charged at full price unless you add the coupon in the Stripe Dashboard before the trial ends.` }]);
    return "trial_coupon_failed";
  }
}

// ─── No-card trials ─────────────────────────────────────────────────────────

/** What dl.new/trial's GitHub callback read (AuthObject handoff `details`). */
export interface TrialCheck {
  trial: true;
  level: string;
  batchFlagged: boolean;
  networkLimited: boolean;
  /** The GitHub account's age in days (the Free plan's minimum), when GitHub said. */
  accountAgeDays?: number;
  /** The GitHub signals read at the gate, numbers only. */
  signals?: GithubSignals;
}

function parseTrialSignals(raw: unknown): GithubSignals | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!finite(r.accountAgeDays) || !finite(r.publicRepos) || !finite(r.followers) || !finite(r.contributions) || !finite(r.restrictedContributions)) return undefined;
  const optional = (v: unknown): number | null | undefined => (finite(v) ? v : v === null ? null : undefined);
  const signals: GithubSignals = {
    accountAgeDays: r.accountAgeDays,
    publicRepos: r.publicRepos,
    followers: r.followers,
    contributions: r.contributions,
    restrictedContributions: r.restrictedContributions,
  };
  const createdDay = optional(r.createdDay);
  if (createdDay !== undefined) signals.createdDay = createdDay;
  const activeWeeks = optional(r.activeWeeks);
  if (activeWeeks !== undefined) signals.activeWeeks = activeWeeks;
  const outsideContributions = optional(r.outsideContributions);
  if (outsideContributions !== undefined) signals.outsideContributions = outsideContributions;
  const oldestRepoCreatedAt = optional(r.oldestRepoCreatedAt);
  if (oldestRepoCreatedAt !== undefined) signals.oldestRepoCreatedAt = oldestRepoCreatedAt;
  const social = optional(r.social);
  if (social !== undefined) signals.social = social;
  return signals;
}

export function parseTrialCheck(details: string | null): TrialCheck | undefined {
  if (!details) return undefined;
  try {
    const parsed = JSON.parse(details) as Partial<TrialCheck>;
    if (parsed.trial !== true || typeof parsed.level !== "string") return undefined;
    const signals = parseTrialSignals(parsed.signals);
    return { trial: true, level: parsed.level, batchFlagged: parsed.batchFlagged === true, networkLimited: parsed.networkLimited === true, ...(typeof parsed.accountAgeDays === "number" ? { accountAgeDays: parsed.accountAgeDays } : {}), ...(signals ? { signals } : {}) };
  } catch {
    return undefined;
  }
}

export const TRIAL_NOT_ELIGIBLE_MESSAGE = "This GitHub account can't get the no-card trial. Pick a plan at dl.new to start (your first 20M tokens are free with a card).";
export const TRIAL_USED_MESSAGE = "This GitHub account or email already had the no-card trial. Pick a plan at dl.new to keep going.";
export const TRIAL_CLAIMED_MESSAGE = "The no-card trial is fully claimed right now. Pick a plan at dl.new to start.";
export const TRIAL_OFF_MESSAGE = "The no-card trial isn't available right now. Pick a plan at dl.new to start.";

/**
 * The no-card trial for a new GitHub sign-in: the free tier's account checks (the level from the
 * GitHub signals: account age, activity and the creation-batch check; the per-network and
 * per-domain sign-up limits; blocked and disposable emails), then the Directory makes the account
 * and takes the trial in one step (one per GitHub account and per verified email, within the
 * budget). Returns the new account, the existing account for a GitHub sign-in that has one
 * (signed in as usual, no trial), or the refusal (403 trial_unavailable, with `reason`).
 */
export async function noCardTrialSignIn(c: Ctx, input: { githubId: number; login: string; email: string; githubVerifiedEmail?: string; check: TrialCheck | undefined; visitorId?: string }): Promise<{ account: number; created: boolean } | Response> {
  const { config } = await runtime(c);
  const refuse = (reason: string, message: string) => apiError(403, "trial_unavailable", message, { reason, plansUrl: "https://dl.new" });
  const dir = directory(c);
  const existing = await dir.resolveIdentity("github", String(input.githubId), c.now());
  if (existing !== undefined) return { account: existing, created: false };
  if (!config.noCardTrial) return refuse("off", TRIAL_OFF_MESSAGE);
  const norm = normalizeEmail(input.email);
  if (!input.check) return refuse("not_eligible", TRIAL_NOT_ELIGIBLE_MESSAGE);
  // The free tier's checks: below the bar (Starter) or batch-flagged, a busy network past its daily sign-ups.
  if (input.check.level === "starter" || input.check.batchFlagged || input.check.networkLimited) return refuse("not_eligible", TRIAL_NOT_ELIGIBLE_MESSAGE);
  if (isDisposableDomain(emailDomain(norm)) || emailBlocked(norm, config.blockedEmails)) return refuse("not_eligible", TRIAL_NOT_ELIGIBLE_MESSAGE);
  if (await dir.emailInUse(norm, 0)) return refuse("used", TRIAL_USED_MESSAGE);
  const domain = emailDomain(norm);
  if (!PUBLIC_EMAIL_DOMAINS.has(domain) && input.check.level !== "full" && (await dir.domainSignupsSince(domain, c.now() - DAY_MS)) >= config.domainSignupsPerDay) return refuse("not_eligible", TRIAL_NOT_ELIGIBLE_MESSAGE);
  const started = await dir.startNoCardTrial({ githubId: input.githubId, login: input.login, email: input.email, emailNorm: norm, ...(input.githubVerifiedEmail ? { githubVerifiedEmail: input.githubVerifiedEmail } : {}), config, ...(input.visitorId ? { visitorId: input.visitorId } : {}), now: c.now() });
  if (!started.ok) {
    if (started.reason === "existing") return { account: started.account, created: false };
    if (started.reason === "fully_claimed") return refuse("fully_claimed", TRIAL_CLAIMED_MESSAGE);
    if (started.reason === "off") return refuse("off", TRIAL_OFF_MESSAGE);
    return refuse("used", TRIAL_USED_MESSAGE);
  }
  const person = account(c, started.account);
  const stored = await dir.getPerson(started.account);
  await person.activate({ githubId: started.account, login: stored?.login ?? input.login, isAdmin: false, now: c.now() });
  await person.startTrial({ kind: "nocard", limit: started.limit, realLimit: config.noCardTrialTokens, startedAt: c.now(), endsAt: null });
  await spendTrialSignup(c);
  const welcome = userEmail(c, config, "welcome_trial_nocard", started.account, "", { trial: { tokens: countedText(config.noCardTrialTokens) } }).catch(() => "failed");
  if (c.background) c.background(welcome);
  else await welcome;
  return { account: started.account, created: true };
}

// ─── The Free plan (free-plan.ts) ───────────────────────────────────────────

/** Why the Free plan's account checks refused a sign-in (funnel-events.ts free_refused). */
export type FreePlanRefusalReason = "no_signals" | "starter_level" | "batch" | "network" | "age" | "email_blocked" | "disposable_email" | "email_used" | "domain_limit";

/** The refusal row each Free plan sign-in gate counts as (refusals.ts), under client "web". */
const FREE_PLAN_REFUSAL_ROWS: Record<FreePlanRefusalReason, RefusalReason> = {
  no_signals: "no_signals",
  starter_level: "not_full_level",
  batch: "batch",
  network: "network_limit",
  age: "account_too_new",
  email_blocked: "email_blocked",
  disposable_email: "disposable_email",
  email_used: "email_in_use",
  domain_limit: "domain_limit",
};

/** The signal checks that refuse a Free plan sign-in, by reason, or null when they pass. */
export function freePlanSignalReason(check: TrialCheck | undefined, config: Pick<FreePlanSettingsConfig, "freePlanMinAccountAgeDays">): Exclude<FreePlanRefusalReason, "email_blocked" | "disposable_email" | "email_used" | "domain_limit"> | null {
  if (!check) return "no_signals";
  if (check.level === "starter") return "starter_level";
  if (check.batchFlagged) return "batch";
  if (check.networkLimited) return "network";
  if (!oldEnough(check.accountAgeDays, config)) return "age";
  return null;
}

/**
 * A Free account for a new GitHub sign-in, while `freePlan` is on: the no-card trial's account
 * checks (the level from the GitHub signals, the creation-batch check, the per-network and
 * per-domain sign-up limits, blocked and disposable emails, one account per verified email) plus
 * the GitHub account's age (`freePlanMinAccountAgeDays`). Returns the new account, the existing
 * one for a GitHub account that has one (signed in as usual), or the refusal (403
 * free_plan_unavailable with `reason` and `plansUrl`). Moderation and blocks apply to its requests
 * as to everyone's.
 */
export async function freePlanSignIn(c: Ctx, input: { githubId: number; login: string; email: string; githubVerifiedEmail?: string; check: TrialCheck | undefined; referralCode?: string; signupCampaign?: Campaign; signupSource?: string; firstTouch?: Touch; lastTouch?: Touch; visitorId?: string }): Promise<{ account: number; created: boolean } | Response> {
  const { config } = await runtime(c);
  const dir = directory(c);
  // Same refusals as before; each one also writes its reason to the funnel (funnel-events.ts), once per GitHub id a day.
  // A failed count never turns a refusal into a server error.
  const refuse = async (reason: FreePlanRefusal, message: string, why: FreePlanRefusalReason) => {
    // One log line per attempt, the gate and the signals it decided on, never a login or an email:
    // Worker logs are how support dates a refusal without a code read (ENG-561). The same gate is
    // on the funnel row below (GET /admin/funnel/refused).
    console.log(`free plan: refused gate=${why} level=${check?.level ?? "none"} ageDays=${check?.accountAgeDays ?? "unknown"} batch=${check?.batchFlagged === true} network=${check?.networkLimited === true} exempt=${exempt}`);
    try {
      await dir.funnelEvent({ id: `refuse:${input.githubId}:${isoDay(c.now())}`, at: c.now(), event: "free_refused", account: input.githubId, props: { reason: why } });
    } catch (error) {
      console.error("funnel: free_refused write failed", error instanceof Error ? error.name : "error");
    }
    await countRefusal(c, FREE_PLAN_REFUSAL_ROWS[why], input.githubId, "web");
    return apiError(403, "free_plan_unavailable", message, { reason, plansUrl: FREE_PLAN_URL });
  };
  const existing = await dir.resolveIdentity("github", String(input.githubId), c.now());
  if (existing !== undefined) return { account: existing, created: false };
  const norm = normalizeEmail(input.email);
  const check = input.check;
  // ENG-983: a full week's pool refuses a new Free account (no account, no key) with the same copy
  // as the 402 free_capacity_full a Free key gets, before any other check: it is nobody's fault.
  // No funnel free_refused row (that row counts per-GitHub-id gates); the refusal counts under its
  // own refusal reason and is logged with gate=capacity_full.
  if (capacityFull((await dir.freePlanWeek(c.now())).usd, config)) {
    console.log(`free plan: refused gate=capacity_full level=${check?.level ?? "none"} ageDays=${check?.accountAgeDays ?? "unknown"} batch=${check?.batchFlagged === true} network=${check?.networkLimited === true}`);
    await countRefusal(c, "free_capacity_signin", input.githubId, "web");
    return apiError(403, "free_plan_unavailable", freeCapacityFullMessage(config), { reason: "capacity_full", plansUrl: FREE_PLAN_URL });
  }
  // An allowlisted GitHub login or id (runtime setting freePlanAllowlist, ENG-132) skips only the
  // level and age part of the first check: a refused real person can be let in by hand. The
  // creation batch, the per-network and per-domain sign-up limits, and the email checks still apply.
  const exempt = allowlisted(config.freePlanAllowlist, input.githubId, input.login);
  const signal = freePlanSignalReason(check, config);
  const gate: FreePlanRefusalReason | null =
    !check ? "no_signals"
    : check.batchFlagged ? "batch"
    : check.networkLimited ? "network"
    : !exempt && signal === "starter_level" ? "starter_level"
    : !exempt && signal === "age" ? "age"
    : null;
  if (gate !== null) return refuse("not_eligible", FREE_PLAN_NOT_ELIGIBLE_MESSAGE, gate);
  if (isDisposableDomain(emailDomain(norm))) return refuse("not_eligible", FREE_PLAN_NOT_ELIGIBLE_MESSAGE, "disposable_email");
  if (emailBlocked(norm, config.blockedEmails)) return refuse("not_eligible", FREE_PLAN_NOT_ELIGIBLE_MESSAGE, "email_blocked");
  if (await dir.emailInUse(norm, 0)) return refuse("used", FREE_PLAN_EMAIL_USED_MESSAGE, "email_used");
  const domain = emailDomain(norm);
  if (!PUBLIC_EMAIL_DOMAINS.has(domain) && check !== undefined && check.level !== "full" && (await dir.domainSignupsSince(domain, c.now() - DAY_MS)) >= config.domainSignupsPerDay) return refuse("not_eligible", FREE_PLAN_NOT_ELIGIBLE_MESSAGE, "domain_limit");
  // ENG-1146: every Free account admitted while the experiment runs is in it: its number's
  // hash-split arm (full = 10M, half = 5M) is stored on its free_plans row in the same Directory
  // transaction that draws the number, and recorded once as the funnel event free_arm_assigned
  // (a branch event, like a1_assigned). The welcome email below says the arm's number (the row
  // is read back, so it says the number the account is actually held to).
  let started: { account: number; created: boolean };
  try {
    started = await dir.startFreePlan({ githubId: input.githubId, login: input.login, email: input.email, emailNorm: norm, ...(input.githubVerifiedEmail ? { githubVerifiedEmail: input.githubVerifiedEmail } : {}), ...(input.signupCampaign ? { signupCampaign: input.signupCampaign } : {}), ...(input.signupSource ? { signupSource: input.signupSource } : {}), ...(check?.signals ? { signals: check.signals } : {}), touch: input.firstTouch ?? input.lastTouch, ...(input.visitorId ? { visitorId: input.visitorId } : {}), now: c.now() }, { experiment: true });
  } catch (error) {
    // ENG-1146: a sign-in never fails over the experiment. If the arm write is what failed (older
    // schema), admit the account as before: no arm, full allowance.
    console.error("free plan: experiment arm write failed", error instanceof Error ? error.name : "error");
    started = await dir.startFreePlan({ githubId: input.githubId, login: input.login, email: input.email, emailNorm: norm, ...(input.githubVerifiedEmail ? { githubVerifiedEmail: input.githubVerifiedEmail } : {}), ...(input.signupCampaign ? { signupCampaign: input.signupCampaign } : {}), ...(input.signupSource ? { signupSource: input.signupSource } : {}), ...(check?.signals ? { signals: check.signals } : {}), touch: input.firstTouch ?? input.lastTouch, ...(input.visitorId ? { visitorId: input.visitorId } : {}), now: c.now() });
  }
  if (!started.created) return started;
  const person = account(c, started.account);
  const stored = await dir.getPerson(started.account);
  await person.activate({ githubId: started.account, login: stored?.login ?? input.login, isAdmin: false, now: c.now() });
  await person.startFreePlan(c.now());
  const storedArm = await dir.freePlanArm(started.account);
  if (storedArm !== null) {
    try {
      await dir.funnelEvent({ id: `free_arm:${started.account}`, at: c.now(), event: "free_arm_assigned", account: started.account, props: { arm: storedArm } });
    } catch (error) {
      console.error("funnel: free_arm_assigned write failed", error instanceof Error ? error.name : "error");
    }
  }
  // A dl.new/r/<code> link's invite code, carried through the GitHub round trip (ENG-111): only a
  // new account records it, with admission's rules (no self or unknown code, same-network check).
  // Keyed by the account number like every other referral row, not the GitHub id.
  await dir.recordFreePlanSignup({ githubId: started.account, login: input.login, code: input.referralCode, networkHash: await networkHash(c), now: c.now() });
  await spendTrialSignup(c);
  const allowance = freePlanRealTokens(config, storedArm);
  const welcome = userEmail(c, config, "welcome_free", started.account, "", { trial: { tokens: countedText(allowance), upgrade: starterLine(config) } }).catch(() => "failed");
  if (c.background) c.background(welcome);
  else await welcome;
  return started;
}
