/**
 * Referral free months (ENG-695, GROWTH-265; Sina, 16 Dec 10:51 in #growth). A new person who
 * arrives on someone's invite link and pays their plan in full gets their SECOND month free; the
 * inviter gets one month of their own plan free once that first payment lands. Both are Stripe
 * customer balance credits on the next invoice, never a new coupon, and the token reward
 * (ENG-99, the configured referralRewardRealTokens) is untouched.
 *
 * No stacking (ENG-932): a buyer arriving on an invite link chooses ONE offer. The 50%-off
 * launch offer ("promo path") puts the coupon on the Checkout and carries no referralPath marker;
 * the month-2-free referral ("referral path") carries no coupon and marks the Checkout Session and
 * subscription metadata with `referralPath: "month2"` (REFERRAL_PATH_MARKER). Only subscriptions
 * with that marker earn the invitee's free month, and a discounted first invoice never does.
 *
 * The rules this file decides, all from data the webhook has at hand:
 *
 *   - the invitee's FIRST paid plan invoice only: an amount above zero (a $0 invoice, a card
 *     trial's start, never counts), on a Standard plan (Starter, Plus, Max: Lite and the Fast
 *     line are out), with no earlier paid plan payment recorded for that account;
 *   - the subscription carries the referralPath marker (the referral path, not the promo path),
 *     and the first invoice was not discounted by a coupon;
 *   - the inviter must be a paying customer who renews: their plan is one of ours, Stripe says
 *     the subscription active and not set to cancel at its period end (`cancelsAtPeriodEnd`),
 *     and they are not internal;
 *   - at most `referralMonthsMax` credits per inviter (the Directory ledger counts them).
 *
 * The Stripe side (the credit's amount and the call) is applyReferralMonthCredits in paid-web.ts.
 */

import type { PlanId } from "./plan-prices.js";

/** The plans a free month goes to (GROWTH-265: Starter, Plus, Max): Lite and the Fast line are out. */
export const REFERRAL_MONTH_PLANS: readonly PlanId[] = ["starter", "plus", "max"];

/** The metadata marker a subscription on the referral path carries (ENG-932). */
export const REFERRAL_PATH_MARKER = "month2";

/** Whether a Checkout Session or subscription's metadata chose the referral path (ENG-932). */
export function referralPathChosen(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.referralPath === REFERRAL_PATH_MARKER;
}

export function referralMonthPlan(tier: PlanId | null | undefined): tier is PlanId {
  return tier !== null && tier !== undefined && (REFERRAL_MONTH_PLANS as readonly string[]).includes(tier);
}

/**
 * A visit that arrived on someone's invite link: dl.new/r/<code> sends browsers to
 * `?utm_source=invite&utm_medium=referral&utm_campaign=<code>`, which the page records as its
 * first touch. A referral already gives a free month, so the launch offer doesn't stack on it.
 */
export function referralVisit(touch: { source?: string; medium?: string } | null | undefined): boolean {
  return touch !== null && touch !== undefined && (touch.source === "invite" || touch.medium === "referral");
}

/** The inviter's Stripe subscription as far as a free month cares about it. */
export interface InviterSubscription {
  /** The plan its price is (plan-prices.ts planOfPrice), undefined for another product's price. */
  tier: PlanId | undefined;
  /** Stripe's status. */
  status: unknown;
  /** Stripe's cancel_at_period_end or cancel_at set (stripe.ts cancelsAtPeriodEnd). */
  cancels: boolean;
  /** The account is one of ours (internal-accounts.ts). */
  internal: boolean;
}

/** Why an inviter doesn't earn a free month, or undefined when they do. */
export function inviterSkip(sub: InviterSubscription): "internal" | "not_paying" | "leaving" | undefined {
  if (sub.internal) return "internal";
  if (!referralMonthPlan(sub.tier) || sub.status !== "active") return "not_paying";
  if (sub.cancels) return "leaving";
  return undefined;
}

/** One paid plan invoice's part in the decision. */
export interface FirstPaidInvoice {
  /** What Stripe took: above zero, or it is no payment (a $0 invoice, a trial's start). */
  amountCents: number;
  /** The invoice's id: what the ledger keys the credit on. */
  invoiceId: string | undefined;
  /** The plan the invoice charges for (invoiceChargedPrices + planOfPrice). */
  tier: PlanId | undefined;
  /**
   * Not its first paid invoice: a paid plan payment (amount > 0) was recorded for the account
   * under another id already. A card trial's $0 start is no payment, so its first real charge
   * (trial conversion) is still the first paid invoice.
   */
  earlierPayment: boolean;
  /** The subscription carries the referralPath marker (the referral path, not the promo path). */
  referralPath: boolean;
  /** The first invoice/payment was discounted by a coupon. */
  discounted: boolean;
}

export type FreeMonthDecision = { credit: false; reason: "not_paid" | "no_invoice" | "not_referral_plan" | "not_first" | "referral_off" | "not_referral_path" | "discounted" } | { credit: true; tier: PlanId; invoiceId: string };

/** Whether the invitee's invoice earns the free month, before the inviter is looked at. */
export function inviteeFreeMonth(input: FirstPaidInvoice, max: number): FreeMonthDecision {
  if (max <= 0) return { credit: false, reason: "referral_off" };
  if (!Number.isFinite(input.amountCents) || input.amountCents <= 0) return { credit: false, reason: "not_paid" };
  if (input.invoiceId === undefined) return { credit: false, reason: "no_invoice" };
  if (!referralMonthPlan(input.tier)) return { credit: false, reason: "not_referral_plan" };
  if (input.earlierPayment) return { credit: false, reason: "not_first" };
  if (!input.referralPath) return { credit: false, reason: "not_referral_path" };
  if (input.discounted) return { credit: false, reason: "discounted" };
  return { credit: true, tier: input.tier, invoiceId: input.invoiceId };
}
