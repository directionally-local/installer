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
  /** ENG-1230: the card's Stripe fingerprint (hashed before it reaches the fraud ledger; never sent raw). */
  fingerprint?: string | null;
}

/** The outcome of a review attempt: a verdict, or `unavailable` when Stripe couldn't be read. */
export type ReviewResult = { status: "decided"; held: boolean; signals: string[]; chargeId: string | null } | { status: "unavailable" };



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
    fingerprint: typeof cardDetails.fingerprint === "string" ? cardDetails.fingerprint : null,
  };
}

/**
 * The invoice's first charge through Stripe's API. Invoices on the live API version
 * (2026-10-28.endive) carry neither `charge` nor `payment_intent`: the payment is resolved
 * through /v1/invoice_payments, the way stripe.ts `invoicePayment` does.
 * Returns `{ card, chargeId }`; `null` when the invoice has no charge at all (a customer balance
 * payment: nothing to check); throws when Stripe couldn't be read or a paid invoice's charge
 * can't be found (the callers treat that as unavailable: the claim refuses, the webhook retries).
 */
async function firstChargeOfInvoice(c: Ctx, key: string, invoice: Record<string, any>): Promise<{ card: CardCheck; chargeId: string | null } | null> {
  const paid = await invoicePaymentKind(c, key, invoice);
  if (paid.kind === "none") return null;
  let charge: Record<string, any> | undefined;
  if (paid.kind === "charge") {
    charge = await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(paid.chargeId)}`);
  } else {
    const intent = await stripeRequest(c.fetch, key, "GET", `/v1/payment_intents/${encodeURIComponent(paid.paymentIntentId)}`, { expand: ["latest_charge"] });
    const latest = intent.latest_charge;
    if (latest && typeof latest === "object") charge = latest as Record<string, any>;
    else if (idOf(latest)) charge = await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(idOf(latest)!)}`);
  }
  if (!charge) throw new StripeError("No charge found for the invoice", 404);
  return { card: cardOf(charge, invoice), chargeId: idOf(charge.id) ?? null };
}

/**
 * What paid an invoice: its `charge` or `payment_intent` when the invoice object carries them,
 * else (live API versions) the paid entry of GET /v1/invoice_payments. `none` means the invoice
 * was settled with no Stripe charge (a customer balance payment, or a $0 invoice): nothing to
 * check. A read failure throws (the caller treats it as unavailable).
 */
async function invoicePaymentKind(c: Ctx, key: string, invoice: Record<string, any>): Promise<{ kind: "charge"; chargeId: string } | { kind: "intent"; paymentIntentId: string } | { kind: "none" }> {
  const charge = idOf(invoice.charge);
  if (charge) return { kind: "charge", chargeId: charge };
  const intent = idOf(invoice.payment_intent);
  if (intent) return { kind: "intent", paymentIntentId: intent };
  // A customer-balance payment: there is no charge to read (the balance had to cover the invoice).
  if (invoicePaidByBalance(invoice)) return { kind: "none" };
  const invoiceId = idOf(invoice.id);
  if (!invoiceId) return { kind: "none" };
  const payments = await stripeRequest(c.fetch, key, "GET", "/v1/invoice_payments", { invoice: invoiceId });
  const list = (payments.data ?? []) as Array<Record<string, any>>;
  const paid = list.find((entry) => entry.status === "paid") ?? list[0];
  const viaIntent = idOf(paid?.payment?.payment_intent);
  if (viaIntent) return { kind: "intent", paymentIntentId: viaIntent };
  const viaCharge = idOf(paid?.payment?.charge);
  if (viaCharge) return { kind: "charge", chargeId: viaCharge };
  // No payment on the invoice at all: a $0 or written-off invoice, nothing to check.
  if (list.length === 0) return { kind: "none" };
  // A paid entry with a non-card method that leaves no charge (customer_balance): nothing to check.
  return { kind: "none" };
}

/**
 * Whether Stripe settled the invoice from the customer's balance (a customer balance payment has
 * no charge): the invoice's amounts say so, and/or its payment settings only offer that method.
 */
function invoicePaidByBalance(invoice: Record<string, any>): boolean {
  const amountPaid = typeof invoice.amount_paid === "number" ? invoice.amount_paid : 0;
  const amountRemaining = typeof invoice.amount_remaining === "number" ? invoice.amount_remaining : 0;
  const method = typeof invoice.payment_method_details?.type === "string" ? invoice.payment_method_details.type : null;
  if (method === "customer_balance" || method === "billing_credit") return true;
  // A paid invoice with nothing left to pay and no card payment intent: settled from the balance.
  if (amountPaid > 0 && amountRemaining === 0 && !idOf(invoice.payment_intent) && !idOf(invoice.charge)) {
    const paidById = invoice.paid ?? false;
    const balanceApplied = invoice.starting_balance !== undefined && invoice.ending_balance !== undefined;
    if (paidById && balanceApplied && invoicePaymentMethodTypes(invoice).includes("customer_balance")) return true;
  }
  return false;
}

/** The invoice's payment method types (payment_settings), if present. */
function invoicePaymentMethodTypes(invoice: Record<string, any>): string[] {
  const types = invoice.payment_settings?.payment_method_types;
  return Array.isArray(types) ? types.filter((type: unknown): type is string => typeof type === "string") : [];
}

/**
 * The first charge of a Checkout's first subscription invoice. The Checkout Session (expanded
 * with its subscription and that subscription's latest invoice) carries the first invoice; the
 * charge is resolved from it the same way as a webhook invoice (charge / payment_intent, else
 * /v1/invoice_payments, for API versions whose invoices carry neither). `none` when the invoice
 * has no charge (a customer balance payment: nothing to check); `unavailable` when Stripe
 * couldn't be read.
 */
async function firstChargeOfCheckout(c: Ctx, key: string, session: Record<string, any>): Promise<{ invoice: Record<string, any>; charge: Record<string, any> } | { none: true } | { unavailable: true }> {
  const subscription = session.subscription && typeof session.subscription === "object" ? (session.subscription as Record<string, any>) : undefined;
  let invoice: Record<string, any> = {};
  const latestInvoice = subscription?.latest_invoice;
  if (latestInvoice && typeof latestInvoice === "object") invoice = latestInvoice as Record<string, any>;
  else if (typeof latestInvoice === "string") {
    // The paid invoice as Stripe has it (charge / payment_intent or none: the lookup below resolves).
    try {
      invoice = await stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(latestInvoice)}`);
    } catch (error) {
      console.error("payment review: invoice lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
      return { unavailable: true };
    }
  }
  // The session's own payment_intent is the first invoice's when the invoice object has none
  // (older API versions); live-shaped invoices carry none, and the balance case has none to find.
  if (idOf(invoice.id) === undefined && idOf(session.payment_intent)) invoice = { ...invoice, payment_intent: session.payment_intent };
  if (idOf(invoice.id) === undefined && idOf(invoice.charge) === undefined && idOf(invoice.payment_intent) === undefined) return { unavailable: true };
  // A live-shaped invoice whose payment is a customer balance payment: the session is the only
  // place that says so (the invoice lists no payment: a 404 from invoice_payments).
  if (session.payment_method_details?.type === "customer_balance") return { none: true };
  try {
    const paid = await invoicePaymentKind(c, key, invoice);
    if (paid.kind === "none") return { none: true };
    if (paid.kind === "charge") return { invoice, charge: await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(paid.chargeId)}`) };
    const intent = await stripeRequest(c.fetch, key, "GET", `/v1/payment_intents/${encodeURIComponent(paid.paymentIntentId)}`, { expand: ["latest_charge"] });
    const latest = intent.latest_charge;
    if (latest && typeof latest === "object") return { invoice, charge: latest as Record<string, any> };
    const chargeId = idOf(latest);
    if (chargeId) return { invoice, charge: await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`) };
    return { none: true };
  } catch (error) {
    console.error("payment review: charge lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
    return { unavailable: true };
  }
}

/** Slack post to the alerts webhook mentioning Sina and Ash: Stripe ids and signals only, no email. */
export async function postReviewAlert(
  c: Ctx,
  input: { subscriptionId: string; invoiceId: string | null; customerId: string | null; accountId: string | null; chargeId: string | null; signals: string[]; held: boolean; lookupFailed?: boolean; autoEvaluation?: string; autoOnly?: boolean },
): Promise<boolean> {
  const url = c.env.SLACK_ALERT_WEBHOOK_URL ?? c.env.PRODUCT_ENG_WEBHOOK_URL;
  const lines = [
    `${SINA_MENTION} ${PRODUCT_ENG_OWNER_MENTION} ${
      input.autoOnly
        ? "PAYMENT REVIEW auto evaluation (ENG-1256)"
        : input.lookupFailed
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
    input.autoEvaluation ?? null,
    input.lookupFailed
      ? "Stripe could not be read for the card check; no evidence row was written (the next attempt decides)."
      : input.held
        ? `plan NOT activated (account stays on Free).
Release: POST /admin/payment-review/release?subscription=${encodeURIComponent(input.subscriptionId)}
No refund or cancel was done.`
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
  input: { subscriptionId: string; invoiceId: string | null; customerId: string | null; githubId: number | null; chargeId: string | null; card: CardCheck; amountCents?: number | null },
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
    const autoEvaluation = decision.hold
      ? await (await import("./payment-review-auto.js")).initialAutoReview(c, { subscription_id: input.subscriptionId, charge_id: input.chargeId, invoice_id: input.invoiceId, customer_id: input.customerId, github_id: input.githubId, signals: JSON.stringify(decision.signals), held: 1, at: c.now(), released_at: null })
      : undefined;
    const delivered = await postReviewAlert(c, { subscriptionId: input.subscriptionId, invoiceId: input.invoiceId, customerId: input.customerId, accountId: input.githubId !== null ? accountIdOf(input.githubId) : null, chargeId: input.chargeId, signals: decision.signals, held: decision.hold, autoEvaluation: autoEvaluation?.text });
    if (delivered && autoEvaluation?.key) await (await import("./payment-review-auto.js")).markAutoReviewDelivered(c, autoEvaluation.key);
  }
  if (input.githubId !== null) await account(c, input.githubId).applyReviewHold(input.subscriptionId, decision.hold, c.now());
  // ENG-1230: append the fraud classification for this review verdict (read-only w.r.t. the
  // hold; the ledger never blocks anyone). Runs off the request path (c.background, one total
  // budget) and never throws: the claim and the invoice.paid webhook never wait on scoring.
  if (decision.signals.length > 0) {
    void (async () => {
      try {
        const { classifyFromPaymentReview, fraudInBackground } = await import("./fraud-signals.js");
        await fraudInBackground(c, () => classifyFromPaymentReview(c, { githubId: input.githubId, customerId: input.customerId, reviewSignals: decision.signals, card: input.card, amountCents: input.amountCents ?? null }));
      } catch (error) {
        console.error("fraud classification failed", error instanceof Error ? error.name : "error");
      }
    })();
  }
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
  return decide(c, { subscriptionId, invoiceId: idOf(invoice.id) ?? null, customerId, githubId: owner ?? null, chargeId, card, amountCents: invoiceAmount(invoice) });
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
  // A payment with no Stripe charge at all (customer balance): nothing to check, nothing held.
  if ("none" in found) return { status: "decided", held: false, signals: [], chargeId: null };
  const card = cardOf(found.charge, found.invoice);
  return decide(c, { subscriptionId, invoiceId: idOf(found.invoice.id) ?? null, customerId: idOf(session.customer) ?? null, githubId: accountNumber, chargeId: idOf(found.charge.id) ?? null, card, amountCents: invoiceAmount(found.invoice) || (typeof session.amount_total === "number" ? session.amount_total : null) });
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
): Promise<{ released: boolean; subscriptionId: string; error?: string }> {
  const dir = directory(c);
  const row = await dir.paymentReviewRow(subscriptionId);
  if (!row?.held) return { released: false, subscriptionId };
  if (row.github_id === null) return { released: false, subscriptionId, error: "The verdict isn't bound to an account yet: claim the Checkout first, then release." };
  // The invoice first: the activation steps need its amount, tier and discount, and reading it
  // must not leave a released row behind (no status changes before the steps succeed).
  let invoice: Record<string, any> | undefined;
  let lookupError = "";
  if (row.invoice_id !== null) {
    const key = c.config.stripe.secretKey;
    if (!key) lookupError = "Stripe isn't configured";
    else {
      try {
        invoice = await stripeRequest(timedFetch(c.fetch), key, "GET", `/v1/invoices/${encodeURIComponent(row.invoice_id)}`);
      } catch (error) {
        lookupError = error instanceof StripeError ? `Stripe answered ${error.status}` : "Stripe didn't answer";
        console.error("payment review: release invoice lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
      }
    }
    if (!invoice) return { released: false, subscriptionId, error: `The invoice ${row.invoice_id} couldn't be read (${lookupError}); nothing was released. Try again.` };
  }
  // Activation steps are idempotent. Restore the Account gate too if completion or the
  // Directory release fails; leaving only the Directory held would still grant paid access.
  const owner = account(c, row.github_id);
  try {
    await owner.applyReviewHold(subscriptionId, false, c.now());
    if (invoice !== undefined) await completeRelease(c, { owner: row.github_id, subscriptionId, invoice, paidAt: row.at });
    const released = await dir.releasePaymentReview(subscriptionId, c.now());
    // A concurrent manual/automatic release may have committed first. Do not re-hold it.
    if (!released && (await dir.paymentReviewRow(subscriptionId))?.held !== 0) throw new Error("Payment review Directory release incomplete");
    return { released, subscriptionId };
  } catch (error) {
    if ((await dir.paymentReviewRow(subscriptionId))?.held !== 0) await owner.applyReviewHold(subscriptionId, true, c.now());
    throw error;
  }
}
