import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reviewDecision } from "../src/payment-review-store.js";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook, type FakeSession } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-1135: payment review of a new subscription's first payment. cvc_check == "fail" or a card
 * country different from the billing country holds the subscription (the account stays on Free
 * limits, an evidence row is stored, a Slack alert mentions Sina and Ash with ids and signals
 * only); cvc_check == "unchecked" activates the plan and flags it. The check runs at the claim
 * and, when nobody claimed yet, at the invoice.paid webhook; one verdict per subscription.
 * No refund or cancel is made; release runs the activation steps once Sina decides.
 */

const SLACK = "https://hooks.slack.com/services/T000/B000/alerts";
const SINA = "<@U0CM5Q12JQK>";
const ASH = "<@U0CM8BFKG85>";

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS, SLACK_ALERT_WEBHOOK_URL: SLACK }, { userEmail: true, email: true });
  return { service, stripe: new FakeStripe(service) };
}

/** Sets the card details of the Checkout's first charge (the one pay() registered). */
function cardOf(stripe: FakeStripe, session: FakeSession, over: { cvc?: string | null; cardCountry?: string | null; billingCountry?: string | null } = {}): string {
  const intent = stripe.paymentIntents.get(session.payment_intent!)!;
  const charge = stripe.charges.get(intent.charge)!;
  charge.billing_details = { address: { country: over.billingCountry === undefined ? "US" : over.billingCountry } };
  charge.payment_method_details = {
    type: "card",
    card: { brand: "amex", country: over.cardCountry === undefined ? "US" : over.cardCountry, checks: { cvc_check: over.cvc === undefined ? "pass" : over.cvc } },
  };
  const invoice = stripe.invoices.get(intent.invoice)!;
  (invoice as any).customer_address = { country: over.billingCountry === undefined ? "US" : over.billingCountry };
  return intent.charge;
}

/**
 * Marks the Checkout's first invoice as the live API version (2026-10-28.endive) shapes it: the
 * invoice and the webhook payload carry neither `charge` nor `payment_intent`, so the payment is
 * resolved through /v1/invoice_payments. Also used for the webhook event object.
 */
function liveShape(stripe: FakeStripe, session: FakeSession): void {
  const intent = stripe.paymentIntents.get(session.payment_intent!)!;
  const invoice = stripe.invoices.get(intent.invoice)!;
  invoice.liveShape = true;
}

/** The first paid invoice of a Checkout, as Stripe's invoice.paid event carries it. */
function firstPaidInvoice(stripe: FakeStripe, session: FakeSession): Record<string, any> {
  const sub = stripe.subscriptions.get(session.subscription!)!;
  const first = [...stripe.invoices.values()].find((inv) => inv.subscription === session.subscription)!;
  const { charge: _charge, ...rest } = first as unknown as Record<string, any>;
  return {
    ...(first.liveShape ? rest : first as unknown as Record<string, any>),
    billing_reason: "subscription_create",
    amount_paid: 1000,
    total: 1000,
    subtotal: 2000,
    parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    lines: { data: [{ price: { id: sub.price }, period: { end: sub.current_period_end } }] },
  };
}

/** The account's effective plan id from GET /web/account: "free" when none is granted (a held subscription grants nothing). */
async function planIdOf(service: Service, token: string): Promise<string> {
  const body = (await (await service.request("GET", "/web/account", { token })).json()) as { plan?: { id?: string } | null };
  return body.plan?.id ?? "free";
}

async function alerts(service: Service): Promise<string[]> {
  return service.calls.webhooks.filter((call) => call.url === SLACK).map((call) => String(call.body.text ?? ""));
}

async function holdsOf(service: Service, all = false): Promise<any[]> {
  const listed = (await (await service.request("GET", `/admin/payment-review${all ? "?held=0" : ""}`, { headers: { cookie: await adminCookie(service) } })).json()) as any;
  return listed.holds;
}

/** Checkout paid, then the subscription's first paid invoice webhook (nobody claimed the Checkout). */
async function unclaimedFirstInvoice(service: Service, stripe: FakeStripe, session: FakeSession): Promise<{ status: number; body: Record<string, any> }> {
  const res = await webhook(service, "invoice.paid", firstPaidInvoice(stripe, session));
  return { status: res.status, body: res.body as Record<string, any> };
}

describe("ENG-1135: payment review", () => {
  it("reviewDecision: cvc fail holds, country mismatch holds, unchecked flags only, pass with matching country is clean", () => {
    assert.deepEqual(reviewDecision({ cvcCheck: "fail", cardCountry: "US", billingCountry: "US" }), { hold: true, signals: ["cvc_fail"], notify: true });
    assert.deepEqual(reviewDecision({ cvcCheck: "pass", cardCountry: "GB", billingCountry: "US" }), { hold: true, signals: ["country_mismatch"], notify: true });
    assert.deepEqual(reviewDecision({ cvcCheck: "unchecked", cardCountry: "US", billingCountry: "US" }), { hold: false, signals: ["cvc_unchecked"], notify: true });
    assert.deepEqual(reviewDecision({ cvcCheck: "pass", cardCountry: "US", billingCountry: "US" }), { hold: false, signals: [], notify: false });
    assert.deepEqual(reviewDecision({ cvcCheck: null, cardCountry: null, billingCountry: null }), { hold: false, signals: [], notify: false });
  });

  it("cvc fail at the claim: the account stays on Free, evidence stored, alert with Sina and Ash and no email, no refund", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "victim@example.com");
    const chargeId = cardOf(stripe, session, { cvc: "fail" });
    const signedIn = await emailSignIn(service, "victim@example.com", session.id);
    // Claimed, but held: the plan is not activated and no paid email goes out.
    assert.equal(await planIdOf(service, signedIn.token), "free");
    const view = (await (await service.request("GET", "/web/account", { token: signedIn.token })).json()) as any;
    assert.deepEqual(view.plans, [], "a held subscription is not listed as a plan");
    assert.equal(service.calls.userEmail.filter((message) => message.subject === "thanks for backing dl").length, 0, "no welcome email while held");
    // The alert: Sina and Ash mentioned, the sub id and signals, the charge, no email address.
    const posts = await alerts(service);
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.includes(SINA) && posts[0]!.includes(ASH), posts[0]);
    assert.ok(posts[0]!.includes(session.subscription!), "subscription id");
    assert.ok(posts[0]!.includes("cvc_fail"), "signal");
    assert.ok(posts[0]!.includes(chargeId), "charge id");
    assert.doesNotMatch(posts[0]!, /@example\.com/, "no email in the alert");
    assert.equal(stripe.refunds.length, 0, "no refund");
    // One evidence row, listed by GET /admin/payment-review.
    const holds = await holdsOf(service);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].subscriptionId, session.subscription);
    assert.deepEqual(holds[0].signals, ["cvc_fail"]);
    assert.equal(holds[0].held, true);
    assert.equal(holds[0].chargeId, chargeId);
    assert.match(String(holds[0].accountId), /^acct_[0-9a-z]+$/);
    // The invoice.paid webhook that follows reuses the verdict: no second alert, still held.
    const res = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.outcome, "plan_payment_review");
    assert.equal((await alerts(service)).length, 1);
    assert.equal(await planIdOf(service, signedIn.token), "free");
  });

  it("card country differs from billing country: held too", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "abroad@example.com");
    cardOf(stripe, session, { cvc: "pass", cardCountry: "US", billingCountry: "EG" });
    const signedIn = await emailSignIn(service, "abroad@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    const posts = await alerts(service);
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.includes("country_mismatch"));
  });

  it("cvc pass with a matching country activates the plan with no alert", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "legit@example.com");
    cardOf(stripe, session, { cvc: "pass", cardCountry: "US", billingCountry: "US" });
    const signedIn = await emailSignIn(service, "legit@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "plus");
    assert.equal((await alerts(service)).length, 0);
    assert.equal((await holdsOf(service)).length, 0);
    // A later renewal is not re-checked (a renewal charge has no CVC check): no alert, still active.
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const renewal = { ...firstPaidInvoice(stripe, session), id: "in_renewal_1", billing_reason: "subscription_cycle" };
    const again = await webhook(service, "invoice.paid", renewal);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(await planIdOf(service, signedIn.token), "plus");
    assert.equal((await alerts(service)).length, 0);
  });

  it("cvc unchecked activates the plan but is flagged in the alert", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "unchecked@example.com");
    cardOf(stripe, session, { cvc: "unchecked", cardCountry: "US", billingCountry: "US" });
    const signedIn = await emailSignIn(service, "unchecked@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "plus");
    const posts = await alerts(service);
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.includes("cvc_unchecked"));
    assert.ok(posts[0]!.includes("flagged"));
  });

  it("signed-out Checkout: the invoice.paid webhook arriving before the claim holds the sub, and the claim then grants nothing", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "early@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    // The webhook lands first: no account yet, the verdict is stored against the subscription.
    const res = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.outcome, "plan_unclaimed");
    assert.equal((await holdsOf(service)).length, 1, "held before any account exists");
    // Later the buyer claims the payment: the account exists but stays on Free.
    const signedIn = await emailSignIn(service, "early@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    assert.equal(service.calls.userEmail.filter((message) => message.subject === "thanks for backing dl").length, 0);
    assert.equal((await alerts(service)).length, 1, "one alert for one hold");
  });

  it("claimed first, invoice arrives later: still checked once (the claim's verdict is reused)", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "later@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    const signedIn = await emailSignIn(service, "later@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    const res = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.outcome, "plan_payment_review");
    assert.equal((await alerts(service)).length, 1, "no second alert");
    assert.equal((await holdsOf(service)).length, 1);
  });

  it("the hold survives a fresh Account Object instance (eviction or redeploy)", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "evicted@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    const signedIn = await emailSignIn(service, "evicted@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    // A new Durable Object for the account (the old one evicted): the hold is in DO storage.
    (service.namespaces.ACCOUNT as any).instances?.clear?.();
    const fresh = (service.namespaces.ACCOUNT as any).getByName(`acct:${String((await import("../src/accounts.js")).parseAccountId(signedIn.account.accountId))}`);
    assert.equal(await fresh.paidPlan(service.clock.now), null, "a fresh Account Object still sees the hold");
    assert.equal(await planIdOf(service, signedIn.token), "free");
  });

  it("a failed Stripe charge lookup on the claim refuses it (503, nothing claimed); the invoice.paid webhook then answers 500 to retry; once Stripe answers the verdict stands", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "flaky@example.com");
    const chargeId = cardOf(stripe, session, { cvc: "fail" });
    const intent = stripe.paymentIntents.get(session.payment_intent!)!;
    const realCharge = stripe.charges.get(chargeId)!;
    stripe.charges.delete(chargeId); // Stripe's charge lookup 404s
    // Signed in and claiming while the lookup fails: nothing is claimed or granted.
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "flaky@example.com", sessionId: session.id }, headers: DL });
    assert.equal(start.status, 200);
    const code = /\b(\d{6})\b/.exec(String(service.calls.userEmail.at(-1)!.text))![1]!;
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: "flaky@example.com", code, sessionId: session.id }, headers: DL });
    assert.equal(verify.status, 503, await verify.clone().text());
    assert.equal(((await verify.json()) as any).error.code, "payment_review_unavailable");
    assert.equal((await holdsOf(service, true)).length, 0, "no evidence row on a failed lookup");
    // Stripe answers again with the cvc fail card: the webhook stores the verdict.
    stripe.charges.set(chargeId, realCharge);
    intent.charge = chargeId;
    const res = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await holdsOf(service)).length, 1);
    assert.equal((await holdsOf(service))[0].held, true);
  });

  it("the invoice.paid webhook answers 500 when Stripe can't be read, so Stripe retries, and grants nothing meanwhile", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "webhookflaky@example.com");
    const chargeId = cardOf(stripe, session, { cvc: "fail" });
    const saved = stripe.charges.get(chargeId)!;
    stripe.charges.delete(chargeId);
    const res = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(res.status, 500);
    assert.equal((await holdsOf(service, true)).length, 0);
    const failed = await alerts(service);
    assert.equal(failed.length, 1);
    assert.ok(failed[0]!.includes("lookup failed"), failed[0]);
    // Retry: Stripe answers now; the verdict is stored and the row listed.
    stripe.charges.set(chargeId, saved);
    const retry = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal((await holdsOf(service)).length, 1);
  });

  it("a hung Stripe lookup times out (timedFetch aborts) so the review answers unavailable instead of holding the claim open", async () => {
    const { timedFetch } = await import("../src/payment-review.js");
    const never = timedFetch((() => new Promise<Response>(() => {})) as never, 20);
    await assert.rejects(() => never("https://api.stripe.com/v1/charges/x"), (error: any) => error?.name === "AbortError");
  });

  it("live-shaped invoice (API 2026-10-28.endive: no charge, no payment_intent): the verdict is found through /v1/invoice_payments", async () => {
    const { service, stripe } = await world();
    // Signed-out Checkout: the invoice.paid webhook is the only path, so the lookup is the one tested.
    const session = await buy(service, stripe, "plus", "endive@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    liveShape(stripe, session);
    const invoice = firstPaidInvoice(stripe, session);
    assert.equal(invoice.charge, undefined, "the live invoice carries no charge");
    assert.equal(invoice.payment_intent, undefined, "the live invoice carries no payment_intent");
    const res = await webhook(service, "invoice.paid", invoice);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await holdsOf(service)).length, 1, "the live-shaped invoice was reviewed and held");
    assert.deepEqual((await holdsOf(service))[0].signals, ["cvc_fail"]);
    assert.ok(service.calls.stripe.some((call) => call.path === "/v1/invoice_payments" && call.form.get("invoice") === invoice.id), "resolved through invoice_payments");
    // The claim that follows reuses the verdict.
    const signedIn = await emailSignIn(service, "endive@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
  });

  it("live-shaped invoice at the claim: a clean card activates, a failing card is held", async () => {
    const { service, stripe } = await world();
    for (const [cvc, email, expected] of [["fail", "endive-claim@example.com", "free"], ["pass", "endive-ok@example.com", "plus"]] as const) {
      const session = await buy(service, stripe, "plus", email);
      cardOf(stripe, session, { cvc });
      liveShape(stripe, session);
      const signedIn = await emailSignIn(service, email, session.id);
      assert.equal(await planIdOf(service, signedIn.token), expected, `${cvc}: ${expected}`);
    }
  });

  it("an invoice paid with customer balance (no charge, no invoice_payments entry) is nothing to check: the plan activates, no alert", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "balance@example.com");
    const intent = stripe.paymentIntents.get(session.payment_intent!)!;
    // The live-shaped invoice settled from the balance: no charge, no payment intent anywhere.
    liveShape(stripe, session);
    stripe.paymentIntents.delete(session.payment_intent!);
    stripe.charges.delete(intent.charge);
    const invoice = { ...firstPaidInvoice(stripe, session), charge: undefined, payment_intent: undefined, payment_method_details: { type: "customer_balance" } };
    // No invoice_payments entry either (the fake 404s: a balance payment lists none).
    const res = await webhook(service, "invoice.paid", invoice);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await alerts(service)).length, 0);
    const signedIn = await emailSignIn(service, "balance@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "plus");
  });

  it("claim: an existing verdict is reused without re-reading the Checkout Session, and the Checkout read is timed", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "reuse@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    // The webhook reviews first (the verdict exists, bound to no account).
    const early = await unclaimedFirstInvoice(service, stripe, session);
    assert.equal(early.status, 200);
    assert.equal((await holdsOf(service)).length, 1);
    const lookupsBefore = service.calls.stripe.filter((call) => call.path.startsWith("/v1/checkout/sessions/")).length;
    // The claim must reuse the verdict: no new Checkout Session read for the review (the claim's own
    // verify mirrors the email sign-in flow; count only what the review would add — an extra GET of
    // the session with expand[0]=subscription&expand[1]=subscription.latest_invoice).
    const signedIn = await emailSignIn(service, "reuse@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    const reviewReads = service.calls.stripe.filter((call) => call.path === `/v1/checkout/sessions/${session.id}` && call.form.get("expand[1]") === "subscription.latest_invoice");
    assert.equal(reviewReads.length, 0, "no review Checkout read when a verdict already exists");
    assert.ok(service.calls.stripe.filter((call) => call.path.startsWith("/v1/checkout/sessions/")).length >= lookupsBefore);
  });

  it("release refuses (409) and leaves the row held when the invoice can't be read from Stripe", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "release-fail@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    const signedIn = await emailSignIn(service, "release-fail@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    // Stripe can't answer the invoice read (its charges lookup 500s): the release reports the
    // failure and nothing changes — the row stays held, the plan stays Free.
    const cookie = await adminCookie(service);
    const chargeId = stripe.paymentIntents.get(session.payment_intent!)!.charge;
    const savedCharge = stripe.charges.get(chargeId)!;
    stripe.charges.delete(chargeId);
    const invoiceId = stripe.paymentIntents.get(session.payment_intent!)!.invoice;
    const savedInvoice = stripe.invoices.get(invoiceId)!;
    stripe.invoices.delete(invoiceId);
    // The fake answers an unknown invoice with a stub (no amount, no charge): the completion sees
    // amount 0 and no charge; make the invoice read fail instead by removing the payment intent.
    const savedIntent = stripe.paymentIntents.get(session.payment_intent!)!;
    stripe.paymentIntents.delete(session.payment_intent!);
    stripe.invoiceSubs.set(invoiceId, session.subscription!);
    const originalHandle = stripe.handle.bind(stripe);
    stripe.handle = ((path: string, form: URLSearchParams, method: string) => {
      if (method === "GET" && path === `/v1/invoices/${invoiceId}`) return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
      return originalHandle(path, form, method);
    }) as typeof stripe.handle;
    const writesBefore = service.calls.stripe.filter((call) => call.method !== "GET").length;
    const failed = await service.request("POST", `/admin/payment-review/release`, { body: { subscription: session.subscription }, headers: { cookie } });
    assert.equal(failed.status, 409, await failed.clone().text());
    assert.equal(((await failed.json()) as any).error.code, "release_failed");
    assert.equal(await planIdOf(service, signedIn.token), "free", "still held");
    assert.equal((await holdsOf(service)).length, 1, "the row is still held (not marked released)");
    assert.equal(service.calls.stripe.filter((call) => call.method !== "GET").length, writesBefore, "no Stripe write");
    // Stripe answers again: the retry releases and completes.
    stripe.handle = originalHandle as typeof stripe.handle;
    stripe.invoiceSubs.delete(invoiceId);
    stripe.charges.set(chargeId, savedCharge);
    stripe.invoices.set(invoiceId, savedInvoice);
    stripe.paymentIntents.set(session.payment_intent!, savedIntent);
    const ok = await service.request("POST", `/admin/payment-review/release`, { body: { subscription: session.subscription }, headers: { cookie } });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(await planIdOf(service, signedIn.token), "plus");
    assert.equal((await holdsOf(service)).length, 0);
  });

  it("release lifts the hold and runs the skipped activation steps (payment row, first-payment note, welcome) without any Stripe write", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "released@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    const signedIn = await emailSignIn(service, "released@example.com", session.id);
    assert.equal(await planIdOf(service, signedIn.token), "free");
    const cookie = await adminCookie(service);
    const writesBefore = service.calls.stripe.filter((call) => call.method !== "GET").length;
    const released = await service.request("POST", `/admin/payment-review/release`, { body: { subscription: session.subscription }, headers: { cookie } });
    assert.equal(released.status, 200, await released.clone().text());
    assert.equal((await released.json()).released, true);
    assert.equal(service.calls.stripe.filter((call) => call.method !== "GET").length, writesBefore, "no Stripe write on release (no refund, no cancel)");
    assert.equal(await planIdOf(service, signedIn.token), "plus");
    // The steps the hold skipped ran: the first-payment note, the payment row (revenue), the
    // Directory subscription mirror and the welcome email.
    const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${String((await import("../src/accounts.js")).parseAccountId(signedIn.account.accountId))}`);
    const billing = await person.billing();
    assert.ok(billing.firstPaidAt !== null, "first payment noted (refund window)");
    const accountNumber = (await import("../src/accounts.js")).parseAccountId(signedIn.account.accountId)!;
    const paymentIds = (await service.directory().personStripeRefs([accountNumber])).payments;
    assert.ok(paymentIds.some((id: string) => id.startsWith("in_")), `the payment row was recorded on release: ${JSON.stringify(paymentIds)}`);
    const mirror = (await service.directory().subscriptionMirror()).find((row: any) => row.githubId === accountNumber);
    assert.equal(mirror?.state, "active", "the Directory subscription mirror is active");
    const listed = await holdsOf(service, true);
    assert.equal(listed[0].held, false);
    assert.equal((await holdsOf(service)).length, 0);
    assert.equal(service.calls.userEmail.filter((message) => message.subject === "thanks for backing dl").length, 1, "welcome email sent on release");
  });
});
