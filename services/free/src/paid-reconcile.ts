/**
 * Stripe's paid plan Checkouts against the rows our webhook recorded (paid_checkouts): the
 * dashboard's cross-check, so a webhook that never arrives shows up instead of quietly
 * undercounting the money. Pure, so it is tested without a Worker or Stripe.
 */

import type { PaidCheckoutRow } from "./paid-store.js";

/** A Stripe plan Checkout that took money, as the reconcile sees it. */
export interface StripePaidCheckout {
  sessionId: string;
  amountCents: number;
  paidAt: string;
  plan: string | null;
  email: string | null;
}

/** The paid dl.new plan Checkout behind a Stripe session object, or undefined (a trial, unpaid, or another product). */
export function stripePaidCheckout(session: Record<string, any>): StripePaidCheckout | undefined {
  if (session.metadata?.product !== "plan" || session.mode !== "subscription") return undefined;
  if (session.status !== "complete" || session.payment_status !== "paid") return undefined;
  if (typeof session.id !== "string" || typeof session.amount_total !== "number" || session.amount_total <= 0) return undefined;
  return {
    sessionId: session.id,
    amountCents: Math.round(session.amount_total),
    paidAt: new Date((typeof session.created === "number" ? session.created : 0) * 1000).toISOString(),
    plan: typeof session.metadata?.plan === "string" ? session.metadata.plan : null,
    email: typeof session.customer_details?.email === "string" ? session.customer_details.email : null,
  };
}

/** Stripe's paid plan Checkouts against the recorded rows. `missing` is money Stripe took that paid_checkouts doesn't know about. */
export function reconcilePayments(recorded: PaidCheckoutRow[], stripe: StripePaidCheckout[]) {
  const paidRows = recorded.filter((row) => row.amount_cents > 0 && row.trial !== 1);
  const recordedIds = new Set(paidRows.map((row) => row.session_id));
  const stripeIds = new Set(stripe.map((session) => session.sessionId));
  const missing = stripe.filter((session) => !recordedIds.has(session.sessionId));
  const extra = paidRows.filter((row) => !stripeIds.has(row.session_id)).map((row) => row.session_id);
  return { ok: missing.length === 0 && extra.length === 0, stripePaid: stripe.length, recorded: paidRows.length, missing, extra };
}
