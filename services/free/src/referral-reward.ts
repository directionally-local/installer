/**
 * The referral token reward (ENG-99, respec ENG-1147): both sides get `referralRewardRealTokens`
 * of DeepSeek tokens (default 10M) once per referred friend, in real tokens (stored as counted
 * at the plan mix), valid `REFERRAL_REWARD_DAYS` days.
 *
 * Who earns it, and when (Sina, 26 Dec 10:32, superseding the ENG-99 first-request payout and the
 * proposed activation bar):
 *
 *   - only after the referred user's FIRST SUCCESSFUL SUBSCRIPTION PAYMENT: a paid invoice with
 *     money collected (amount paid above zero) and not refunded. A Free sign-up pays nothing; a
 *     card trial's $0 start is no payment (its first real charge still counts); a later renewal
 *     is not the first payment;
 *   - the pair is an `ok` referral (not a self-referral, an unknown code or the same network);
 *   - neither side is internal, blocked or suspended;
 *   - at most `referralRewardMax` (default 3) rewarded referrals per referrer.
 *
 * Existing grants are never clawed back: a reward already paid under the old first-request rule
 * keeps its row in the ledger (`referral_rewards`) and its grants (`ref-<referredId>` for the
 * referrer, `ref-welcome-<referredId>` for the referred user), and is never paid again: the
 * ledger row is the idempotency key, and grantTopup is insert-once per id.
 *
 * The Stripe side (the paid-invoice hook) is `paidReferralReward` in paid-web.ts, called from
 * the same place as the referral free months (referralFreeMonth).
 */

import type { PlanId } from "./plan-prices.js";
import { REFERRAL_MONTH_PLANS } from "./referral-months.js";

/** The plans a referral reward counts on: Starter, Plus and Max (Lite and the Fast line are out). */
export const REFERRAL_REWARD_PLANS: readonly PlanId[] = REFERRAL_MONTH_PLANS;

/** One paid invoice's part in the decision. */
export interface ReferralRewardInvoice {
  /** What Stripe collected: above zero, or it is no payment (a $0 invoice, a trial's start). */
  paidCents: number;
  /** The invoice's id (the ledger's idempotency key). */
  invoiceId: string | undefined;
  /** The plan the invoice charges for. */
  tier: PlanId | undefined;
  /** A paid plan payment (amount > 0) was recorded for the account under another id already. */
  earlierPayment: boolean;
  /** The first payment was refunded (Stripe refund or our admin refund). */
  refunded: boolean;
}

export type ReferralRewardDecision =
  | { reward: false; reason: "not_paid" | "no_invoice" | "not_plan" | "not_first" | "refunded" }
  | { reward: true; tier: PlanId; invoiceId: string };

/** Whether the referred account's invoice earns the reward, before the two sides are looked at. */
export function referredRewardDecision(input: ReferralRewardInvoice): ReferralRewardDecision {
  if (!Number.isFinite(input.paidCents) || input.paidCents <= 0) return { reward: false, reason: "not_paid" };
  if (input.invoiceId === undefined || input.invoiceId.length === 0) return { reward: false, reason: "no_invoice" };
  if (input.tier === undefined || !(REFERRAL_REWARD_PLANS as readonly string[]).includes(input.tier)) return { reward: false, reason: "not_plan" };
  if (input.earlierPayment) return { reward: false, reason: "not_first" };
  if (input.refunded) return { reward: false, reason: "refunded" };
  return { reward: true, tier: input.tier, invoiceId: input.invoiceId };
}

/** Whether a side of the referral (referrer or referred) may receive a reward. */
export function referralSideEligible(side: { status: string; internal: boolean }): boolean {
  if (side.internal) return false;
  return side.status !== "blocked" && side.status !== "suspended";
}
