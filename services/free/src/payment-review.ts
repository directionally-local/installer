/**
 * ENG-1135: app-level payment review, for the card-testing wave (since 24 Dec: 118 Plus
 * subscriptions paid with US Amex cards that failed their CVC check, billed to MO/ID/VN/EG).
 *
 * Read the charge's `payment_method_details.card` of the first payment of a new plan subscription:
 *   - `checks.cvc_check == "fail"`                      → HOLD (signal cvc_fail)
 *   - the card's country differs from the billing one  → HOLD (signal country_mismatch)
 *   - `checks.cvc_check == "unchecked"` (not a hold)   → flagged in the alert (signal cvc_unchecked)
 *
 * The check runs in whichever comes first:
 *   - the claim (checkout.session.completed / the claim on the account page / the email auto-claim
 *     in a sign-in): `reviewCheckout` reads the Checkout's first invoice's charge; and
 *   - `invoice.paid` (a payment on a subscription whose Checkout was never claimed, or an earlier
 *     claim whose lookup failed): `reviewFirstPlanPayment`.
 * The verdict is written once per subscription (Directory `payment_review` row) and read by every
 * later path: the hold is copied onto the Account Object (`applyReviewHold`, stored in its
 * `payment_review_hold` table, so it survives eviction and redeploys), which keeps the plan grant
 * off, and the claim/webhook skip the post-activation steps (first-payment note, trial end,
 * payment row, referral credit, welcome).
 *
 * Alert: every hold (and every unchecked-CVC activation) is posted to SLACK_ALERT_WEBHOOK_URL
 * (else PRODUCT_ENG_WEBHOOK_URL), mentioning Sina and Ash: Stripe ids and the signals only, never
 * an email. A lookup that fails writes no row and nothing is granted: the claim is refused (retry
 * later) and the webhook retries through Stripe (the event 500s); each first attempt alerts.
 * Release: POST /admin/payment-review/release runs the skipped activation steps for that invoice.
 * No refund and no cancel happen here: those stay Sina's decision.
 */

import { account, directory, type Ctx } from "./app.js";
import { PRODUCT_ENG_OWNER_MENTION } from "./alerts.js";
import { postSlackText } from "./slack-feedback.js";
import { idOf, invoiceAmount, invoiceSubscription, StripeError, stripeRequest, type StripeEvent } from "./stripe.js";
import { accountIdOf } from "./accounts.js";
import { reviewDecision, type PaymentReviewRow, type ReviewDecision } from "./payment-review-store.js";
export { reviewDecision };

/** Sina's Slack id: a payment hold mentions him. */
export const SINA_MENTION = "<@U0CM5Q12JQK>";

/** The Stripe lookup timeout for the review: slow enough for a cold API, short enough for a webhook. */
export const REVIEW_LOOKUP_TIMEOUT_MS = 5000;

/**
 * A fetch for the review's Stripe reads: aborts after REVIEW_LOOKUP_TIMEOUT_MS, so a hung Stripe
 * call turns into an "unavailable" verdict (the claim refuses, the webhook 500s for a retry)
 * instead of holding the claim or the webhook open.
 */
export function timedFetch(fetcher: Ctx["fetch"], timeoutMs = REVIEW_LOOKUP_TIMEOUT_MS): Ctx["fetch"] {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = new Error("Stripe lookup timed out");
        error.name = "AbortError";
        reject(error);
      }, timeoutMs);
    });
    const call = Promise.resolve(fetcher(input as never, { ...(init ?? {}), signal: controller.signal })).finally(() => clearTimeout(timer));
    return Promise.race([call, timeout]) as Promise<Response>;
  };
}

export interface CardCheck {
  cvcCheck: string | null;
  cardCountry: string | null;
  billingCountry: string | null;
}

/** The outcome of a review attempt: a verdict, or `unavailable` when Stripe couldn't be read. */
export type ReviewResult = { status: "decided"; held: boolean; signals: string[]; chargeId: string | null } | { status: "unavailable" };

/** The payment behind an invoice: `{ chargeId }` or `{ paymentIntentId }`, across Stripe API versions. */
async function invoiceCharge(c: Ctx, key: string, invoice: Record<string, any>): Promise<{ chargeId?: string; paymentIntentId?: string }> {
  if (typeof invoice.charge === "string") return { chargeId: invoice.charge };
  if (invoice.charge && typeof invoice.charge.id === "string") return { chargeId: invoice.charge.id };
  const intent = idOf(invoice.payment_intent);
  if (intent) return { paymentIntentId: intent };
  const invoiceId = idOf(invoice.id);
  if (!invoiceId) return {};
  const payments = await stripeRequest(c.fetch, key, "GET", "/v1/invoice_payments", { invoice: invoiceId });
  const paid = ((payments.data ?? []) as Array<Record<string, any>>).find((entry) => entry.status === "paid") ?? payments.data?.[0];
  const viaIntent = idOf(paid?.payment?.payment_intent);
  if (viaIntent) return { paymentIntentId: viaIntent };
  const viaCharge = idOf(paid?.payment?.charge);
  return viaCharge ? { chargeId: viaCharge } : {};
}

/** The charge behind an invoice, or undefined when Stripe couldn't be read (the caller treats that as unavailable). */
async function getCharge(c: Ctx, key: string, invoice: Record<string, any>): Promise<Record<string, any> | undefined> {
  let { chargeId, paymentIntentId } = await invoiceCharge(c, key, invoice);
  if (!chargeId && paymentIntentId) {
    const intent = await stripeRequest(c.fetch, key, "GET", `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`, { expand: ["latest_charge"] });
    const latest = intent.latest_charge;
    if (latest && typeof latest === "object") return latest as Record<string, any>;
    chargeId = idOf(latest);
  }
  if (!chargeId) return undefined;
  if (invoice.charge && typeof invoice.charge === "object" && invoice.charge.id === chargeId) return invoice.charge as Record<string, any>;
  return await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`);
}

/** The invoice's billing country (the customer address), else the charge's own billing country. */
function billingCountryOf(invoice: Record<string, any>, charge?: Record<string, any>): string | null {
  const address = (invoice.customer_address ?? invoice.customer_details?.address ?? {}) as { country?: unknown };
  if (typeof address.country === "string") return address.country;
  const billing = charge?.billing_details?.address?.country;
  return typeof billing === "string" ? billing : null;
}

/** The card fields from a charge's payment_method_details. */
function cardOf(charge: Record<string, any>, invoice: Record<string, any>): CardCheck {
  const details = (charge.payment_method_details ?? {}) as { card?: Record<string, unknown> };
  const cardDetails = details.card ?? {};
  const checks = (cardDetails.checks ?? {}) as { cvc_check?: unknown };
  return {
    cvcCheck: typeof checks.cvc_check === "string" ? checks.cvc_check : null,
    cardCountry: typeof cardDetails.country === "string" ? cardDetails.country : null,
    billingCountry: billingCountryOf(invoice, charge),
  };
}

/**
 * The invoice's first charge through Stripe's API. Returns `{ card, chargeId }`; `null` when the
 * invoice references no charge or payment intent at all (nothing to check); throws when Stripe
 * couldn't be read (the caller treats that as unavailable).
 */
async function firstChargeOfInvoice(c: Ctx, key: string, invoice: Record<string, any>): Promise<{ card: CardCheck; chargeId: string | null } | null> {
  if (typeof invoice.charge !== "string" && !(invoice.charge && typeof invoice.charge.id === "string") && !idOf(invoice.payment_intent)) return null;
  const charge = await getCharge(c, key, invoice);
  if (!charge) return null;
  return { card: cardOf(charge, invoice), chargeId: idOf(charge.id) ?? null };
}

/**
 * The charge of a Checkout's first subscription invoice. The Checkout Session (expanded with its
 * subscription's latest invoice, then that invoice's payment intent) gives the first charge:
 * the session's own payment_intent is the first invoice's in subscription mode. Returns
 * `unavailable` when Stripe couldn't be read.
 */
async function firstChargeOfCheckout(c: Ctx, key: string, session: Record<string, any>): Promise<{ invoice: Record<string, any>; charge: Record<string, any> } | { unavailable: true }> {
  const intentId = idOf(session.payment_intent);
  let invoice: Record<string, any> = {};
  // The subscription's latest invoice is the first one for a new subscription.
  const subscription = session.subscription && typeof session.subscription === "object" ? (session.subscription as Record<string, any>) : undefined;
  const latestInvoice = subscription?.latest_invoice;
  if (latestInvoice && typeof latestInvoice === "object") invoice = latestInvoice as Record<string, any>;
  else if (typeof latestInvoice === "string") {
    try {
      invoice = await stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(latestInvoice)}`);
    } catch (error) {
      console.error("payment review: invoice lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
      return { unavailable: true };
    }
  }
  if (intentId) {
    try {
      const intent = await stripeRequest(c.fetch, key, "GET", `/v1/payment_intents/${encodeURIComponent(intentId)}`, { expand: ["latest_charge"] });
      const latest = intent.latest_charge;
      if (latest && typeof latest === "object") return { invoice, charge: latest as Record<string, any> };
      const chargeId = idOf(latest);
      if (chargeId) return { invoice, charge: await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`) };
    } catch (error) {
      console.error("payment review: payment intent lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
      return { unavailable: true };
    }
  }
  if (idOf(invoice.id)) {
    try {
      const charge = await getCharge(c, key, invoice);
      if (charge) return { invoice, charge };
    } catch (error) {
      console.error("payment review: charge lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
      return { unavailable: true };
    }
  }
  return { unavailable: true };
}

/** Slack post to the alerts webhook mentioning Sina and Ash: Stripe ids and signals only, no email. */
export async function postReviewAlert(
  c: Ctx,
  input: { subscriptionId: string; invoiceId: string | null; customerId: string | null; accountId: string | null; chargeId: string | null; signals: string[]; held: boolean; lookupFailed?: boolean },
): Promise<boolean> {
  const url = c.env.SLACK_ALERT_WEBHOOK_URL ?? c.env.PRODUCT_ENG_WEBHOOK_URL;
  const lines = [
    `${SINA_MENTION} ${PRODUCT_ENG_OWNER_MENTION} ${
      input.lookupFailed
        ? "PAYMENT REVIEW lookup failed (ENG-1135): nothing granted; the claim is refused and the webhook retries"
        : input.held
          ? "PAYMENT HELD for review (ENG-1135)"
          : "Payment flagged, plan activated (ENG-1135)"
    }`,
    `sub: ${input.subscriptionId}`,
    input.signals.length > 0 ? `signals: ${input.signals.join(", ")}` : null,
    input.chargeId ? `charge: ${input.chargeId}` : null,
    input.invoiceId ? `invoice: ${input.invoiceId}` : null,
    input.customerId ? `customer: ${input.customerId}` : null,
    input.accountId ? `account: ${input.accountId}` : null,
    input.lookupFailed
      ? "Stripe could not be read for the card check; no evidence row was written (the next attempt decides)."
      : input.held
        ? "plan NOT activated (account stays on Free). Release: POST /admin/payment-review/release?subscription=. No refund or cancel was done."
        : "plan activated.",
  ].filter((line): line is string => line !== null);
  const text = lines.join("\n");
  if (!url) {
    console.log(`payment review: no webhook configured: ${text}`);
    return false;
  }
  return postSlackText(url, text, c.fetch, 3000, "payment review alert");
}

/** Whether this invoice is the first payment of a new plan subscription with money taken (not a renewal, not an upgrade, not a $0 trial invoice). */
export function isFirstPlanPayment(event: StripeEvent): boolean {
  const invoice = event.data.object;
  if (invoice.billing_reason !== "subscription_create") return false;
  return invoiceAmount(invoice) > 0;
}

/**
 * Writes the verdict (once per subscription) and alerts on the first attempt. Returns the
 * verdict; an existing row is kept (a retried delivery, a later renewal) and not re-checked.
 */
async function decide(
  c: Ctx,
  input: { subscriptionId: string; invoiceId: string | null; customerId: string | null; githubId: number | null; chargeId: string | null; card: CardCheck },
): Promise<ReviewResult> {
  const dir = directory(c);
  const existingRow = await dir.paymentReviewRow(input.subscriptionId);
  if (existingRow) {
    const held = existingRow.held === 1;
    if (existingRow.github_id !== null) await account(c, existingRow.github_id).applyReviewHold(input.subscriptionId, held, existingRow.at);
    return { status: "decided", held, signals: JSON.parse(existingRow.signals) as string[], chargeId: existingRow.charge_id };
  }
  const decision: ReviewDecision = reviewDecision(input.card);
  const first = await dir.recordPaymentReview({
    subscriptionId: input.subscriptionId,
    chargeId: input.chargeId,
    invoiceId: input.invoiceId,
    customerId: input.customerId,
    githubId: input.githubId,
    signals: decision.signals,
    hold: decision.hold,
    at: c.now(),
  });
  if (first && decision.notify) {
    await postReviewAlert(c, { subscriptionId: input.subscriptionId, invoiceId: input.invoiceId, customerId: input.customerId, accountId: input.githubId !== null ? accountIdOf(input.githubId) : null, chargeId: input.chargeId, signals: decision.signals, held: decision.hold });
  }
  if (input.githubId !== null) await account(c, input.githubId).applyReviewHold(input.subscriptionId, decision.hold, c.now());
  return { status: "decided", held: decision.hold, signals: decision.signals, chargeId: input.chargeId };
}

/**
 * The first paid invoice of a new plan subscription arriving as a webhook: check the card, hold
 * the subscription when it fails, and alert. Returns `unavailable` when Stripe couldn't be read
 * (the caller then refuses the activation and lets Stripe retry: the webhook answers 500).
 */
export async function reviewFirstPlanPayment(c: Ctx, event: StripeEvent): Promise<ReviewResult> {
  const invoice = event.data.object;
  const { subscriptionId } = invoiceSubscription(invoice);
  if (!subscriptionId) return { status: "unavailable" };
  const customerId = idOf(invoice.customer) ?? null;
  const dir = directory(c);
  const existingRow = await dir.paymentReviewRow(subscriptionId);
  if (existingRow) {
    const held = existingRow.held === 1;
    // The owner may have been mapped since the row was written (a claim after the webhook).
    const owner = existingRow.github_id ?? (customerId ? await dir.customerOwner(customerId) : undefined);
    if (owner !== undefined) await account(c, owner).applyReviewHold(subscriptionId, held, existingRow.at);
    return { status: "decided", held, signals: JSON.parse(existingRow.signals) as string[], chargeId: existingRow.charge_id };
  }
  const key = c.config.stripe.secretKey;
  if (!key) return { status: "unavailable" };
  let chargeId: string | null = null;
  let card: CardCheck;
  try {
    const found = await firstChargeOfInvoice({ ...c, fetch: timedFetch(c.fetch) } as Ctx, key, invoice);
    if (found === null) return { status: "decided", held: false, signals: [], chargeId: null };
    chargeId = found.chargeId;
    card = found.card;
  } catch (error) {
    console.error("payment review: charge lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
    await postReviewAlert(c, { subscriptionId, invoiceId: idOf(invoice.id) ?? null, customerId, accountId: null, chargeId: null, signals: [], held: true, lookupFailed: true });
    return { status: "unavailable" };
  }
  const owner = customerId ? await dir.customerOwner(customerId) : undefined;
  return decide(c, { subscriptionId, invoiceId: idOf(invoice.id) ?? null, customerId, githubId: owner ?? null, chargeId, card });
}

/** Whether the Checkout Session's payment is the first payment of a new plan subscription (money taken, not a card trial). */
export function checkoutReviewable(session: Record<string, any>): boolean {
  if (session.metadata?.product !== "plan" || session.mode !== "subscription") return false;
  if (session.payment_status !== "paid") return false;
  if (idOf(session.subscription) === undefined) return false;
  return typeof session.amount_total === "number" && session.amount_total > 0;
}

/**
 * The claim path's check, before anything is granted: the Checkout's first payment is reviewed
 * (the session must be read with `expand: ["subscription"]` and its latest invoice). An existing
 * verdict is reused. `unavailable` when Stripe couldn't be read (no row written; the claim
 * refuses with a retry).
 */
export async function reviewCheckout(c: Ctx, session: Record<string, any>, accountNumber: number): Promise<ReviewResult> {
  const subscriptionId = idOf(session.subscription);
  if (!subscriptionId) return { status: "unavailable" };
  const dir = directory(c);
  const existingRow = await dir.paymentReviewRow(subscriptionId);
  if (existingRow) {
    // The verdict was taken before this account existed (the webhook came first): bind it to the
    // claiming account and put the hold on its Account Object.
    if (existingRow.github_id === null) await dir.bindPaymentReviewAccount(subscriptionId, accountNumber);
    const held = existingRow.held === 1;
    await account(c, accountNumber).applyReviewHold(subscriptionId, held, existingRow.at);
    return { status: "decided", held, signals: JSON.parse(existingRow.signals) as string[], chargeId: existingRow.charge_id };
  }
  const key = c.config.stripe.secretKey;
  if (!key) return { status: "unavailable" };
  const found = await firstChargeOfCheckout({ ...c, fetch: timedFetch(c.fetch) } as Ctx, key, session);
  if ("unavailable" in found) {
    await postReviewAlert(c, { subscriptionId, invoiceId: idOf(session.invoice ?? session.latest_invoice) ?? null, customerId: idOf(session.customer) ?? null, accountId: accountIdOf(accountNumber), chargeId: null, signals: [], held: true, lookupFailed: true });
    return { status: "unavailable" };
  }
  const card = cardOf(found.charge, found.invoice);
  return decide(c, { subscriptionId, invoiceId: idOf(found.invoice.id) ?? null, customerId: idOf(session.customer) ?? null, githubId: accountNumber, chargeId: idOf(found.charge.id) ?? null, card });
}

/** GET /admin/payment-review: the payment-review rows, newest first (`?held=0` includes released ones). */
export async function paymentReviewAdmin(c: Ctx, heldOnly: boolean): Promise<Array<Record<string, unknown>>> {
  return paymentReviewView(await directory(c).paymentReviewRows(heldOnly));
}

/** The account id (acct_…) for an Account Object name: `acct:<n>` stays as it is; `gh:<n>` numbers map to acct_. */
export function accountIdForReview(githubId: number | null): string | null {
  return githubId === null ? null : `acct_${githubId}`;
}

export function paymentReviewView(rows: readonly PaymentReviewRow[]): Array<Record<string, unknown>> {
  return rows.map((row) => {
    let signals: string[] = [];
    try {
      const parsed = JSON.parse(row.signals) as unknown;
      if (Array.isArray(parsed)) signals = parsed.filter((item): item is string => typeof item === "string");
    } catch {
      signals = [];
    }
    return {
      subscriptionId: row.subscription_id,
      chargeId: row.charge_id,
      invoiceId: row.invoice_id,
      customerId: row.customer_id,
      accountId: accountIdForReview(row.github_id),
      signals,
      held: row.held === 1,
      at: new Date(row.at).toISOString(),
      releasedAt: row.released_at === null ? null : new Date(row.released_at).toISOString(),
    };
  });
}

/** Whether a subscription is on a hold right now (evidence row, held): a held claim or webhook activation must not grant. */
export async function isReviewHeld(c: Ctx, subscriptionId: string): Promise<boolean> {
  return directory(c).paymentReviewHeld(subscriptionId);
}

/**
 * The activation steps a held claim or webhook skipped for the subscription's first paid invoice
 * (paid-web.ts owns the Plan types and the email/Directory calls): the first-payment record (the
 * refund window), a card trial's conversion or end, the payment row, the referral credit, the
 * Directory subscription mirror and the welcome email. Every step is idempotent (the payment
 * row and the referral ledger key on the invoice id, the welcome email on the Checkout Session),
 * so a retry is harmless.
 */
async function completeRelease(c: Ctx, input: { owner: number; subscriptionId: string; invoice: Record<string, any>; paidAt: number }): Promise<void> {
  const { completeHeldRelease } = await import("./paid-web.js");
  await completeHeldRelease(c, input);
}

/**
 * POST /admin/payment-review/release {subscription}: lifts a hold after Sina's decision and runs
 * the activation steps the hold skipped for that invoice. The Account Object's grant turns back
 * on at once. No Stripe write is made (no refund, no cancel).
 */
export async function releaseReviewHold(
  c: Ctx,
  subscriptionId: string,
): Promise<{ released: boolean; subscriptionId: string }> {
  const dir = directory(c);
  const row = await dir.paymentReviewRow(subscriptionId);
  if (!row || !row.held) return { released: false, subscriptionId };
  // The plan grant turns back on first: the hold row is cleared on the Account Object before the
  // steps below run (they mirror the subscription and send the welcome email).
  if (row.github_id !== null) await account(c, row.github_id).applyReviewHold(subscriptionId, false, c.now());
  const released = await dir.releasePaymentReview(subscriptionId, c.now());
  if (!released) return { released: false, subscriptionId };
  if (row.github_id !== null && row.invoice_id !== null) {
    // The invoice as Stripe has it (for the plan, the tier and the discount); the evidence row's
    // ids stand in when Stripe can't be read.
    let invoice: Record<string, any> = { id: row.invoice_id };
    const key = c.config.stripe.secretKey;
    if (key) {
      try {
        invoice = await stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(row.invoice_id)}`);
      } catch (error) {
        console.error("payment review: release invoice lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
      }
    }
    await completeRelease(c, { owner: row.github_id, subscriptionId, invoice, paidAt: row.at });
  }
  return { released: true, subscriptionId };
}
