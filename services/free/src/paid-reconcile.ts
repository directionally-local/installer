/**
 * Stripe's paid plan Checkouts against the rows our webhook recorded (paid_checkouts): the
 * dashboard's cross-check, so a webhook that never arrives shows up instead of quietly
 * undercounting the money. Pure, so it is tested without a Worker or Stripe.
 */

import type { PaidCheckoutRow } from "./paid-store.js";

/**
 * When the cross-check starts: dl's launch (1 Dec 2026 17:00 UTC), the same instant the dashboard
 * and the funnel count from. Checkouts before it are Sina's own test purchases against the plans
 * while they were being built, and accounts reset after them took their rows with them; counting
 * them would show a permanent, meaningless mismatch.
 */
export const RECONCILE_SINCE_MS = Date.UTC(2026, 11, 1, 17, 0, 0);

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

/** Stripe's paid plan Checkouts against the recorded rows, both from `sinceMs`. `missing` is money Stripe took that paid_checkouts doesn't know about. */
export function reconcilePayments(recorded: PaidCheckoutRow[], stripe: StripePaidCheckout[], sinceMs: number = RECONCILE_SINCE_MS) {
  const paidRows = recorded.filter((row) => row.amount_cents > 0 && row.trial !== 1 && row.paid_at >= sinceMs);
  const stripePaid = stripe.filter((session) => Date.parse(session.paidAt) >= sinceMs);
  const recordedIds = new Set(paidRows.map((row) => row.session_id));
  const stripeIds = new Set(stripePaid.map((session) => session.sessionId));
  const missing = stripePaid.filter((session) => !recordedIds.has(session.sessionId));
  const extra = paidRows.filter((row) => !stripeIds.has(row.session_id)).map((row) => row.session_id);
  return { ok: missing.length === 0 && extra.length === 0, since: new Date(sinceMs).toISOString(), stripePaid: stripePaid.length, recorded: paidRows.length, missing, extra };
}

/** One Stripe subscription that is live on a dl.new plan price or metadata.product "plan". */
export interface StripePlanSubscription {
  subscriptionId: string;
  status: string; // active | past_due | trialing
  /** dl account number, or null when no dl account or unclaimed-checkout row maps it. */
  account: number | null;
}

export interface SubscriptionMirrorRow {
  githubId: number;
  state: string;
  periodEnd: number | null;
  /** ENG-1221: internal service account or @synthetic.dl.new test account; not a paying user, so not drift. */
  excluded?: boolean;
}

export interface SubscriptionDrift {
  ok: boolean;
  /** Live in Stripe on an account dl has no live row for (account null: unmapped). */
  stripeOnly: Array<{ subscriptionId: string; account: number | null; status: string }>;
  /** dl's mirror says active/past_due but Stripe has no live plan subscription for the account. */
  dlOnly: Array<{ account: number; state: string }>;
  /** Both sides live, but one says past_due and the other active. */
  statusMismatch: Array<{ account: number; stripe: "active" | "past_due"; dl: string }>;
}

/**
 * ENG-1221: dl-side accounts the Stripe reconciliation must ignore: internal service accounts
 * (`internal_accounts`, a hosted product's service key or an internal agent) and throwaway
 * @synthetic.dl.new test accounts (the synthetic new-user monitor, live verification checks).
 * Neither is a paying user; a paid row on one of them with no Stripe subscription is not drift,
 * and any Stripe subscription on one of them is not counted either. The same set the stats feed
 * and digest leave out (ENG-1112/1113: notInternalOrSynthetic in dashboard-data.ts).
 */
export function excludedFromReconcile(row: SubscriptionMirrorRow): boolean {
  return row.excluded === true;
}

/** Stripe's live plan subscriptions against dl's mirrored account subscriptions (read-only). */
export function reconcileSubscriptions(mirror: SubscriptionMirrorRow[], stripe: StripePlanSubscription[]): SubscriptionDrift {
  const stripeOnly: SubscriptionDrift["stripeOnly"] = [];
  const dlOnly: SubscriptionDrift["dlOnly"] = [];
  const statusMismatch: SubscriptionDrift["statusMismatch"] = [];
  const skipAccounts = new Set<number>();
  const dlLive = new Map<number, SubscriptionMirrorRow>();
  for (const row of mirror) {
    if (excludedFromReconcile(row)) {
      skipAccounts.add(row.githubId);
      continue;
    }
    if (row.state === "active" || row.state === "past_due") dlLive.set(row.githubId, row);
  }
  const stripeByAccount = new Map<number, StripePlanSubscription[]>();
  for (const sub of stripe) {
    if (sub.account === null) {
      stripeOnly.push({ subscriptionId: sub.subscriptionId, account: null, status: sub.status });
      continue;
    }
    if (skipAccounts.has(sub.account)) continue;
    const list = stripeByAccount.get(sub.account);
    if (list) list.push(sub);
    else stripeByAccount.set(sub.account, [sub]);
  }
  for (const [account, row] of dlLive) {
    const subs = stripeByAccount.get(account);
    if (!subs || subs.length === 0) {
      dlOnly.push({ account, state: row.state });
      continue;
    }
    const stripeState: "active" | "past_due" = subs.some((s) => s.status === "active" || s.status === "trialing") ? "active" : "past_due";
    if (stripeState !== row.state) statusMismatch.push({ account, stripe: stripeState, dl: row.state });
  }
  for (const [account, subs] of stripeByAccount) {
    if (dlLive.has(account)) continue;
    for (const sub of subs) stripeOnly.push({ subscriptionId: sub.subscriptionId, account, status: sub.status });
  }
  return { ok: stripeOnly.length === 0 && dlOnly.length === 0 && statusMismatch.length === 0, stripeOnly, dlOnly, statusMismatch };
}
