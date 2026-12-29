import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allowServerKeys, authorize, createService, finishGitHub, submitDetails, type Service, type Tokens } from "./harness.js";
import { DL, FakeStripe, PAID_VARS, PAGE_STATE, githubRoundTrip, webhook, type SessionResponse, type FakeSession, type FakeSubscription, TEST_PKCE_VERIFIER, freshCheckoutIp } from "./paid-fixtures.js";
import { inviteeFreeMonth, inviterSkip, referralPathChosen, referralVisit, REFERRAL_PATH_MARKER } from "../src/referral-months.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-695 (GROWTH-265): referral free months. A referred person's first paid plan invoice (an
 * amount above zero on Starter, Plus or Max) takes their second month and the inviter's next
 * month off the next invoices, as Stripe customer balance credits (never a coupon), once per
 * referred person, at most `referralMonthsMax` per inviter, and only while the inviter is a
 * paying, renewing Standard-plan subscriber.
 */

const GH = {
  buyer: { id: 7001, login: "referrer", email: "referrer@example.com" },
  friend: { id: 7002, login: "invitee", email: "invitee@example.com" },
  lapsed: { id: 7003, login: "leaver", email: "leaver@example.com" },
  short: { id: 7004, login: "shopper", email: "shopper@example.com" },
};

/** The invite link's touch (utm_source=invite, utm_medium=referral), as the page sends it. */
const REFERRAL_TOUCH = { source: "invite", medium: "referral", campaign: "referrer", content: "", ref: "", path: "/", at: Date.UTC(2026, 10, 28, 15) - 86_400_000 };
/** A referral-path Checkout body: the invite touch and the month-2 offer (ENG-932). */
const REFERRAL_BODY = { firstTouch: REFERRAL_TOUCH, lastTouch: REFERRAL_TOUCH, referralOffer: "month2" };

interface StripeCall {
  path: string;
  form: URLSearchParams;
  headers: Record<string, string>;
  method: string;
}

/** FakeStripe that also answers the balance credits (and records every call, through `service.calls.stripe`). */
class CreditStripe extends FakeStripe {
  balance = new Map<string, number>();
  failCredits = false;

  override handle(path: string, form: URLSearchParams, method: string): Response {
    const credit = /^\/v1\/customers\/([^/]+)\/balance_transactions$/.exec(path);
    if (method === "POST" && credit) {
      if (this.failCredits) return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
      const customer = decodeURIComponent(credit[1]!);
      const amount = Number(form.get("amount"));
      this.balance.set(customer, (this.balance.get(customer) ?? 0) + amount);
      return Response.json({ id: `cbtxn_${this.balance.size}`, object: "customer_balance_transaction", customer, amount, currency: form.get("currency") });
    }
    return super.handle(path, form, method);
  }
}

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; stripe: CreditStripe }> {
  const service = await createService({ ...PAID_VARS, REFERRAL_MONTHS_MAX: "3", ...vars }, { userEmail: true });
  return { service, stripe: new CreditStripe(service) };
}

/** One network per test person: the same-network referral check would kill a shared one. */
const ipOf = (id: number) => `198.51.100.${id % 250}`;

const credits = (service: Service): StripeCall[] => service.calls.stripe.filter((call) => call.path.endsWith("/balance_transactions"));
const credit = (call: StripeCall) => ({ customer: decodeURIComponent(call.path.split("/")[3]!), amount: Number(call.form.get("amount")), key: call.headers["idempotency-key"] });

/** The person's account (its session POST on dl.new), as a web token. */
async function webSession(service: Service, user: { id: number; login: string; email: string }, extra: Record<string, unknown> = {}): Promise<SessionResponse> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/account", { ip: ipOf(user.id) });
  assert.match(fragment, /^signin=/, fragment);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as SessionResponse;
}

/** A plan Checkout started from dl.new, paid in Stripe: the subscription's first invoice not yet delivered. */
async function startPlan(service: Service, stripe: FakeStripe, plan: "lite" | "starter" | "plus" | "max", extraBody: Record<string, unknown> = {}): Promise<FakeSession> {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan, ...extraBody }, headers: DL, ip: freshCheckoutIp() });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  return stripe.pay(sessionId);
}

/** The invoice Stripe signs for a subscription: `amountCents` taken on its plan price. */
function invoice(stripe: FakeStripe, subscription: FakeSubscription, amountCents: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: subscription.latest_invoice,
    object: "invoice",
    customer: subscription.customer,
    subscription: subscription.id,
    amount_paid: amountCents,
    total: amountCents,
    billing_reason: "subscription_create",
    status: "paid",
    lines: { data: [{ price: { id: subscription.price }, amount: amountCents, period: { end: stripe.now + 30 * 86_400 } }] },
    period_end: stripe.now + 30 * 86_400,
    parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
    ...overrides,
  };
}

/** A CLI sign-up (the device flow, as `dl` does it): the person's account and their referral code, their GitHub login. */
async function cliSignUp(service: Service, user: { id: number; login: string }): Promise<void> {
  const request = (method: string, path: string, options: Record<string, unknown> = {}) => service.request(method as never, path, { ...options, ip: ipOf(user.id) } as never);
  const issued = (await (await request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request as never, issued.user_code);
  let page = (await finishGitHub(request as never, { createdAt: "2015-01-01T00:00:00Z", ...user }, state, cookie)).page;
  if (page.includes('action="/device/details"')) ({ page } = await submitDetails(request as never, page));
  const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
  assert.equal(token.status, 200, `${user.login}: ${page}`);
  allowServerKeys(service, user.id);
}

/** An inviter (signed up with `dl`, so they have an invite code) on Starter, paying on dl.new: its own first invoice is delivered. Returns its Stripe customer. */
async function payingInviter(service: Service, stripe: CreditStripe, user = GH.buyer): Promise<string> {
  await cliSignUp(service, user);
  const session = await startPlan(service, stripe, "starter");
  const signedIn = await webSession(service, user, { sessionId: session.id });
  assert.equal(signedIn.created, false, "the CLI account takes the paid Checkout");
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  const paid = await webhook(service, "invoice.paid", invoice(stripe, subscription, session.amount_total));
  assert.equal(paid.status, 200);
  assert.equal(paid.body.outcome, "plan_active");
  return session.customer!;
}

/**
 * A referred friend signs up on the inviter's link and buys `plan`, which is claimed onto the
 * new account; its first invoice is delivered next (callers deliver it, or pass `pay` false).
 */
async function referredFriend(service: Service, stripe: CreditStripe, inviter: { id: number; login: string }, friend = GH.friend, plan: "lite" | "starter" | "plus" | "max" = "plus"): Promise<{ session: FakeSession; token: string }> {
  const fragment = await githubRoundTrip(service, friend, "https://dl.new/account", { ref: inviter.login, ip: ipOf(friend.id) });
  const session = await startPlan(service, stripe, plan, REFERRAL_BODY);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as SessionResponse;
  assert.equal(body.created, true);
  return { session, token: body.token };
}

/** The referred friend's first paid invoice, delivered. */
async function friendPays(service: Service, stripe: CreditStripe, session: FakeSession, amountCents = 2000): Promise<{ status: number; body: Record<string, unknown> }> {
  return webhook(service, "invoice.paid", invoice(stripe, stripe.subscriptions.get(session.subscription!)!, amountCents));
}

/** The inviter's plan set to cancel at its period end (Stripe's update), as a leaving customer has it. */
async function setLeaving(service: Service, stripe: CreditStripe, customer: string): Promise<void> {
  const subscription = [...stripe.subscriptions.values()].find((sub) => sub.customer === customer)!;
  subscription.cancel_at_period_end = true;
  subscription.canceled_at = stripe.now;
  const response = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
  assert.equal(response.status, 200);
}

describe("referral months: the decision", () => {
  it("an invitee's first paid Standard-plan invoice credits; $0, an earlier payment, another plan or no invoice does not", () => {
    const base = { amountCents: 2000, invoiceId: "in_1", tier: "plus" as const, earlierPayment: false, referralPath: true, discounted: false };
    assert.deepEqual(inviteeFreeMonth(base, 3), { credit: true, tier: "plus", invoiceId: "in_1" });
    assert.deepEqual(inviteeFreeMonth({ ...base, amountCents: 0 }, 3), { credit: false, reason: "not_paid" });
    assert.deepEqual(inviteeFreeMonth({ ...base, earlierPayment: true }, 3), { credit: false, reason: "not_first" });
    assert.deepEqual(inviteeFreeMonth({ ...base, tier: "lite" }, 3), { credit: false, reason: "not_referral_plan" });
    assert.deepEqual(inviteeFreeMonth({ ...base, tier: "fast20" }, 3), { credit: false, reason: "not_referral_plan" });
    assert.deepEqual(inviteeFreeMonth({ ...base, invoiceId: undefined }, 3), { credit: false, reason: "no_invoice" });
    assert.deepEqual(inviteeFreeMonth({ ...base, referralPath: false }, 3), { credit: false, reason: "not_referral_path" });
    assert.deepEqual(inviteeFreeMonth({ ...base, discounted: true }, 3), { credit: false, reason: "discounted" });
    assert.deepEqual(inviteeFreeMonth(base, 0), { credit: false, reason: "referral_off" });
  });

  it("the referral path marker is metadata.referralPath === month2", () => {
    assert.equal(REFERRAL_PATH_MARKER, "month2");
    assert.equal(referralPathChosen({ referralPath: "month2" }), true);
    assert.equal(referralPathChosen({ referralPath: "other" }), false);
    assert.equal(referralPathChosen({}), false);
    assert.equal(referralPathChosen(null), false);
    assert.equal(referralPathChosen(undefined), false);
  });

  it("the inviter must pay by renewal on Starter, Plus or Max, and not be internal", () => {
    const base = { tier: "plus" as const, status: "active", cancels: false, internal: false };
    assert.equal(inviterSkip(base), undefined);
    assert.equal(inviterSkip({ ...base, status: "past_due" }), "not_paying");
    assert.equal(inviterSkip({ ...base, status: "canceled" }), "not_paying");
    assert.equal(inviterSkip({ ...base, cancels: true }), "leaving");
    assert.equal(inviterSkip({ ...base, tier: undefined }), "not_paying");
    assert.equal(inviterSkip({ ...base, internal: true }), "internal");
  });

  it("a referral visit is the invite link's utm_source=invite / utm_medium=referral", () => {
    assert.equal(referralVisit({ source: "invite", medium: "referral" }), true);
    assert.equal(referralVisit({ source: "invite", medium: "" }), true);
    assert.equal(referralVisit({ source: "", medium: "referral" }), true);
    assert.equal(referralVisit({ source: "producthunt", medium: "social" }), false);
    assert.equal(referralVisit({}), false);
    assert.equal(referralVisit(undefined), false);
  });
});

describe("referral months: the webhook", () => {
  it("credits the invitee their plan's price and the inviter one month of theirs, once", async () => {
    const { service, stripe } = await world();
    const inviterCustomer = await payingInviter(service, stripe);
    assert.equal(credits(service).length, 0, "the inviter's own first invoice earns nothing");
    const { session } = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    const invoiceId = stripe.subscriptions.get(session.subscription!)!.latest_invoice;
    // The claim records the payment and credits both sides; the invoice.paid that follows is a no-op.
    const made = credits(service).map(credit);
    assert.deepEqual(made, [
      { customer: session.customer, amount: -2000, key: `ref-month-invitee-${invoiceId}` },
      { customer: inviterCustomer, amount: -700, key: `ref-month-inviter-${invoiceId}` },
    ]);
    const delivered = await friendPays(service, stripe, session);
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.outcome, "plan_active");
    // A redelivery of the same invoice (a new event id) credits nothing more.
    await friendPays(service, stripe, session);
    assert.equal(credits(service).length, 2);
  });

  it("accepts an inviter whose active Standard subscription is alongside a Fast one (ENG-753)", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.buyer);
    const fastCheckout = await service.request("POST", "/web/checkout/plan", { body: { plan: "fast60" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(fastCheckout.status, 200, await fastCheckout.clone().text());
    const fastSession = stripe.pay(((await fastCheckout.json()) as { sessionId: string }).sessionId);
    const signedIn = await webSession(service, GH.buyer, { sessionId: fastSession.id });
    assert.equal(signedIn.created, false);
    const plusCheckout = await service.request("POST", "/web/checkout/plan", { token: signedIn.token, body: { plan: "plus" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(plusCheckout.status, 200, await plusCheckout.clone().text());
    const plusSession = stripe.pay(((await plusCheckout.json()) as { sessionId: string }).sessionId);
    const claimed = await service.request("POST", "/web/checkout/claim", { token: signedIn.token, body: { sessionId: plusSession.id }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    // The inviter's primary is Fast; the Standard subscription is the second row and still earns the month.
    const referred = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    const made = credits(service).map(credit);
    const inviterCredit = made.find((entry) => entry.customer !== referred.session.customer);
    assert.ok(inviterCredit, "the inviter's Standard subscription is credited");
    assert.equal(inviterCredit.amount, -2000);
    assert.equal(inviterCredit.key, `ref-month-inviter-${stripe.subscriptions.get(referred.session.subscription!)!.latest_invoice}`);
  });

  it("credits the inviter on the qualifying Standard subscription's own Stripe customer (ENG-753)", async () => {
    const { service, stripe } = await world({ PROMO_COUPON_ID: "none" });
    await cliSignUp(service, GH.buyer);
    // Fast primary on the account's first Stripe customer.
    const fastCheckout = await service.request("POST", "/web/checkout/plan", { body: { plan: "fast60" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(fastCheckout.status, 200, await fastCheckout.clone().text());
    const fastSession = stripe.pay(((await fastCheckout.json()) as { sessionId: string }).sessionId);
    const signedIn = await webSession(service, GH.buyer, { sessionId: fastSession.id });
    assert.equal(signedIn.created, false);
    // A signed-out Standard Checkout makes its own Stripe customer; claiming it adds the second subscription.
    const plusCheckout = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(plusCheckout.status, 200, await plusCheckout.clone().text());
    const plusSession = stripe.pay(((await plusCheckout.json()) as { sessionId: string }).sessionId);
    assert.notEqual(plusSession.customer, fastSession.customer);
    const claimed = await service.request("POST", "/web/checkout/claim", { token: signedIn.token, body: { sessionId: plusSession.id }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const referred = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    const made = credits(service).map(credit);
    const inviterCredit = made.find((entry) => entry.customer !== referred.session.customer);
    assert.ok(inviterCredit, "the inviter's Standard subscription is credited");
    assert.equal(inviterCredit.customer, plusSession.customer, "the qualifying row's customer, not the account's primary customer");
    assert.equal(inviterCredit.amount, -2000);
    assert.equal(inviterCredit.key, `ref-month-inviter-${stripe.subscriptions.get(referred.session.subscription!)!.latest_invoice}`);
  });

  it("a $0 invoice (a card trial's start) earns nothing", async () => {
    const { service, stripe } = await world();
    await payingInviter(service, stripe);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.buyer.login, ip: ipOf(GH.friend.id) });
    const started = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...REFERRAL_BODY }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(started.status, 200, await started.clone().text());
    const { sessionId } = (await started.json()) as { sessionId: string };
    const session = stripe.startTrial(sessionId);
    const claimed = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const delivered = await friendPays(service, stripe, session, 0);
    assert.equal(delivered.status, 200);
    assert.equal(credits(service).length, 0);
  });

  it("an inviter who is leaving (set to cancel at period end) is skipped; nobody is credited", async () => {
    const { service, stripe } = await world();
    const inviterCustomer = await payingInviter(service, stripe, GH.lapsed);
    await setLeaving(service, stripe, inviterCustomer);
    const { session } = await referredFriend(service, stripe, GH.lapsed, GH.friend, "plus");
    assert.equal((await friendPays(service, stripe, session)).status, 200);
    assert.equal(credits(service).length, 0);
  });

  it("an unreferred person's paid invoice earns nothing", async () => {
    const { service, stripe } = await world();
    const session = await startPlan(service, stripe, "plus");
    await webSession(service, GH.short, { sessionId: session.id });
    assert.equal((await friendPays(service, stripe, session)).status, 200);
    assert.equal(credits(service).length, 0);
  });

  it("a Lite invitee earns nothing (Starter, Plus, Max only)", async () => {
    const { service, stripe } = await world();
    await payingInviter(service, stripe);
    const { session } = await referredFriend(service, stripe, GH.buyer, GH.short, "lite");
    assert.equal((await friendPays(service, stripe, session, 300)).status, 200);
    assert.equal(credits(service).length, 0);
  });

  it("credits at most `referralMonthsMax` paid referrals per inviter", async () => {
    const { service, stripe } = await world({ REFERRAL_MONTHS_MAX: "1" });
    await payingInviter(service, stripe);
    const first = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    assert.equal((await friendPays(service, stripe, first.session)).status, 200);
    assert.equal(credits(service).length, 2);
    const second = await referredFriend(service, stripe, GH.buyer, GH.short, "plus");
    assert.equal((await friendPays(service, stripe, second.session)).body.outcome, "plan_active");
    const made = credits(service).map(credit);
    assert.equal(made.length, 2, "the first referral's two sides only");
    assert.deepEqual(made.map((entry) => entry.amount), [-2000, -700]);
  });

  it("a Stripe failure on the credit fails nothing: the claim and webhook succeed and nothing is credited twice later", async () => {
    const { service, stripe } = await world();
    await payingInviter(service, stripe);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.buyer.login, ip: ipOf(GH.friend.id) });
    const session = await startPlan(service, stripe, "plus", REFERRAL_BODY);
    stripe.failCredits = true;
    const claimed = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const delivered = await friendPays(service, stripe, session);
    stripe.failCredits = false;
    // The claim stands (the first call made it), so the webhook and a redelivery do not credit again.
    assert.equal(delivered.status, 200);
    assert.equal((await friendPays(service, stripe, session)).status, 200);
    assert.equal(stripe.balance.size, 0);
  });

  it("is off while referralMonthsMax is 0", async () => {
    const { service, stripe } = await world({ REFERRAL_MONTHS_MAX: "0" });
    await payingInviter(service, stripe);
    const { session } = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    assert.equal((await friendPays(service, stripe, session)).status, 200);
    assert.equal(credits(service).length, 0);
  });

  it("a signed-out Checkout whose invoice.paid arrived first is credited once on the claim", async () => {
    const { service, stripe } = await world();
    const inviterCustomer = await payingInviter(service, stripe);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.buyer.login, ip: ipOf(GH.friend.id) });
    const session = await startPlan(service, stripe, "plus", REFERRAL_BODY);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    // The invoice.paid webhook lands before anyone signs in or claims: no account behind the customer yet.
    const early = await webhook(service, "invoice.paid", invoice(stripe, subscription, session.amount_total));
    assert.equal(early.status, 200);
    assert.equal(early.body.outcome, "plan_unclaimed");
    assert.equal(credits(service).length, 0, "nothing credited before the account exists");
    // The buyer then signs in with the Checkout on the invite link: the claim credits both sides.
    const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(((await response.json()) as SessionResponse).created, true);
    const invoiceId = subscription.latest_invoice;
    assert.deepEqual(credits(service).map(credit), [
      { customer: session.customer, amount: -2000, key: `ref-month-invitee-${invoiceId}` },
      { customer: inviterCustomer, amount: -700, key: `ref-month-inviter-${invoiceId}` },
    ]);
    // The invoice.paid redelivered after the claim finds the account now: the ledger makes it a no-op.
    const later = await webhook(service, "invoice.paid", invoice(stripe, subscription, session.amount_total));
    assert.equal(later.status, 200);
    assert.equal(credits(service).length, 2);
  });

  it("a referred card trial that converts credits on its first real charge, and not on the renewal after", async () => {
    const { service, stripe } = await world();
    const inviterCustomer = await payingInviter(service, stripe);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.buyer.login, ip: ipOf(GH.friend.id) });
    const started = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...REFERRAL_BODY }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(started.status, 200, await started.clone().text());
    const { sessionId, trial } = (await started.json()) as { sessionId: string; trial: boolean };
    assert.equal(trial, true);
    const session = stripe.startTrial(sessionId);
    const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(credits(service).length, 0, "the trial took no money");
    // The trial's $0 start invoice earns nothing.
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    const zero = await webhook(service, "invoice.paid", invoice(stripe, subscription, 0));
    assert.equal(zero.status, 200);
    assert.equal(credits(service).length, 0);
    // Day 30: the trial converts (Stripe's billing_reason is subscription_cycle, amount above zero).
    service.clock.now += 30 * 86_400_000;
    subscription.status = "active";
    subscription.trial_end = null;
    subscription.latest_invoice = "in_trial_end_1";
    const converted = await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000, { id: "in_trial_end_1", billing_reason: "subscription_cycle" }));
    assert.equal(converted.status, 200);
    assert.equal(converted.body.outcome, "plan_active_referral_month");
    assert.deepEqual(credits(service).map(credit), [
      { customer: session.customer, amount: -2000, key: "ref-month-invitee-in_trial_end_1" },
      { customer: inviterCustomer, amount: -700, key: "ref-month-inviter-in_trial_end_1" },
    ]);
    // The next paid invoice is a renewal, not a first payment: no second credit.
    const renewal = await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000, { id: "in_renewal_1", billing_reason: "subscription_cycle" }));
    assert.equal(renewal.status, 200);
    assert.equal(renewal.body.outcome, "plan_active");
    assert.equal(credits(service).length, 2);
  });
});

describe("referral months: no coupon stacking", () => {
  const NOW = Date.UTC(2026, 10, 28, 15);
  const touch = (source: string, medium: string): Record<string, unknown> => ({ source, medium, campaign: "referrer", content: "", ref: "", path: "/", at: NOW - 86_400_000 });

  async function checkoutForm(service: Service, stripe: FakeStripe, body: Record<string, unknown>): Promise<URLSearchParams> {
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...body }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(response.status, 200, await response.clone().text());
    return stripe.sessions.get(((await response.json()) as { sessionId: string }).sessionId)!.form;
  }

  it("a referral checkout gets no launch-offer coupon; a normal visit keeps it", async () => {
    // Non-trial checkout inside the launch offer's window, where the coupon would otherwise go on.
    const { service, stripe } = await world({ CARD_TRIAL: "false" });
    service.clock.now = NOW;
    const normal = await checkoutForm(service, stripe, {});
    assert.equal(normal.get("discounts[0][coupon]"), "dlnew-bf-2026");
    assert.equal(normal.get("metadata[promo]"), "dlnew-bf-2026");
    // The invite link's visit (utm_source=invite, utm_medium=referral) carries the free month instead.
    const referral = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral") });
    assert.equal(referral.get("discounts[0][coupon]"), null);
    assert.equal(referral.get("metadata[promo]"), null);
    // A flat campaign from an older page is checked too, and a non-referral touch is not a referral.
    const flat = await checkoutForm(service, stripe, { campaign: { source: "invite", medium: "referral", campaign: "referrer", ref: "" } });
    assert.equal(flat.get("discounts[0][coupon]"), null);
    const social = await checkoutForm(service, stripe, { firstTouch: touch("producthunt", "social") });
    assert.equal(social.get("discounts[0][coupon]"), "dlnew-bf-2026");
  });

  it("a referral visit chooses one offer: month2 marks the session and subscription with no coupon", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false" });
    service.clock.now = NOW;
    const referral = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral"), referralOffer: "month2" });
    assert.equal(referral.get("discounts[0][coupon]"), null);
    assert.equal(referral.get("metadata[promo]"), null);
    assert.equal(referral.get("metadata[referralPath]"), "month2");
    assert.equal(referral.get("subscription_data[metadata][referralPath]"), "month2");
    // An older client that sends no referralOffer gets the same referral path.
    const older = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral") });
    assert.equal(older.get("discounts[0][coupon]"), null);
    assert.equal(older.get("metadata[promo]"), null);
    assert.equal(older.get("metadata[referralPath]"), "month2");
    assert.equal(older.get("subscription_data[metadata][referralPath]"), "month2");
  });

  it("a referral visit that picks promo gets the coupon and no referralPath marker", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false" });
    service.clock.now = NOW;
    const promo = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral"), referralOffer: "promo" });
    assert.equal(promo.get("discounts[0][coupon]"), "dlnew-bf-2026");
    assert.equal(promo.get("metadata[promo]"), "dlnew-bf-2026");
    assert.equal(promo.get("metadata[referralPath]"), null);
    assert.equal(promo.get("subscription_data[metadata][referralPath]"), null);
  });

  it("uses the configured coupon id on the promo path and none on the referral path", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false", PROMO_COUPON_ID: "dlnew-first-month-50" });
    stripe.coupons.set("dlnew-first-month-50", 50);
    service.clock.now = NOW;
    const promo = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral"), referralOffer: "promo" });
    assert.equal(promo.get("discounts[0][coupon]"), "dlnew-first-month-50");
    assert.equal(promo.get("metadata[referralPath]"), null);
    const referral = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral"), referralOffer: "month2" });
    assert.equal(referral.get("discounts[0][coupon]"), null);
    assert.equal(referral.get("metadata[referralPath]"), "month2");
  });

  it("a non-referral visit sending referralOffer month2 keeps the normal promo path and no marker", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false" });
    service.clock.now = NOW;
    const normal = await checkoutForm(service, stripe, { firstTouch: touch("producthunt", "social"), referralOffer: "month2" });
    assert.equal(normal.get("discounts[0][coupon]"), "dlnew-bf-2026");
    assert.equal(normal.get("metadata[promo]"), "dlnew-bf-2026");
    assert.equal(normal.get("metadata[referralPath]"), null);
    assert.equal(normal.get("subscription_data[metadata][referralPath]"), null);
  });

  it("a referral visit asking for promo when the offer is off falls back to the referral path", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false", PROMO_COUPON_ID: "none" });
    service.clock.now = NOW;
    const off = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral"), referralOffer: "promo" });
    assert.equal(off.get("discounts[0][coupon]"), null);
    assert.equal(off.get("metadata[promo]"), null);
    assert.equal(off.get("metadata[referralPath]"), "month2");
    assert.equal(off.get("subscription_data[metadata][referralPath]"), "month2");
    // Outside the promo window the same fallback applies.
    const { service: late, stripe: lateStripe } = await world({ CARD_TRIAL: "false" });
    late.clock.now = Date.UTC(2026, 11, 20);
    const outside = await checkoutForm(late, lateStripe, { firstTouch: touch("invite", "referral"), lastTouch: touch("invite", "referral"), referralOffer: "promo" });
    assert.equal(outside.get("discounts[0][coupon]"), null);
    assert.equal(outside.get("metadata[referralPath]"), "month2");
  });

  it("when free months are off, invite visits keep the configured promo and no referral marker", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false", REFERRAL_MONTHS_MAX: "0", PROMO_COUPON_ID: "dlnew-first-month-50" });
    stripe.coupons.set("dlnew-first-month-50", 50);
    service.clock.now = NOW;
    for (const referralOffer of [undefined, "month2", "promo"]) {
      const form = await checkoutForm(service, stripe, {
        firstTouch: touch("invite", "referral"),
        lastTouch: touch("invite", "referral"),
        ...(referralOffer ? { referralOffer } : {}),
      });
      assert.equal(form.get("discounts[0][coupon]"), "dlnew-first-month-50", String(referralOffer));
      assert.equal(form.get("metadata[promo]"), "dlnew-first-month-50");
      assert.equal(form.get("metadata[referralPath]"), null);
      assert.equal(form.get("subscription_data[metadata][referralPath]"), null);
    }
    const plans = await service.request("GET", "/web/plans", { headers: DL });
    assert.equal(plans.status, 200);
    assert.deepEqual(((await plans.json()) as { referralMonths: unknown }).referralMonths, { available: false });
    // A refused coupon must not quietly re-enable the disabled free-month offer.
    stripe.coupons.clear();
    const refused = await checkoutForm(service, stripe, { firstTouch: touch("invite", "referral"), referralOffer: "promo" });
    assert.equal(refused.get("discounts[0][coupon]"), null);
    assert.equal(refused.get("metadata[referralPath]"), null);
    assert.equal(refused.get("subscription_data[metadata][referralPath]"), null);
  });

  it("advertises free-month availability only while the runtime switch is on", async () => {
    const { service } = await world();
    const plans = await service.request("GET", "/web/plans", { headers: DL });
    assert.equal(plans.status, 200);
    assert.deepEqual(((await plans.json()) as { referralMonths: unknown }).referralMonths, { available: true });
    const changed = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { referralMonthsMax: 0 } });
    assert.equal(changed.status, 200);
    const off = await service.request("GET", "/web/plans", { headers: DL });
    assert.deepEqual(((await off.json()) as { referralMonths: unknown }).referralMonths, { available: false });
  });

  it("refuses an unknown referralOffer with 400 invalid_request", async () => {
    const { service } = await world({ CARD_TRIAL: "false" });
    service.clock.now = NOW;
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", referralOffer: "free" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    assert.equal(body.error?.code, "invalid_request");
    assert.equal(body.error?.message, 'Send referralOffer as "promo" or "month2".');
  });
});

describe("referral months: no stacking on the promo path (ENG-932)", () => {
  const NOW = Date.UTC(2026, 10, 28, 15);

  async function promoPathFriend(service: Service, stripe: CreditStripe, inviter: { id: number; login: string }, friend = GH.friend, plan: "plus" = "plus"): Promise<{ session: FakeSession; token: string }> {
    const fragment = await githubRoundTrip(service, friend, "https://dl.new/account", { ref: inviter.login, ip: ipOf(friend.id) });
    const session = await startPlan(service, stripe, plan, { firstTouch: REFERRAL_TOUCH, lastTouch: REFERRAL_TOUCH, referralOffer: "promo" });
    const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, true);
    return { session, token: body.token };
  }

  it("a referred friend on the 50%-off promo path earns no credits by default", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false" });
    service.clock.now = NOW;
    await payingInviter(service, stripe);
    const { session } = await promoPathFriend(service, stripe, GH.buyer, GH.friend, "plus");
    assert.equal(session.amount_total, 1000, "the launch offer took half off");
    assert.equal(credits(service).length, 0, "neither side is credited on the promo path by default");
    const delivered = await friendPays(service, stripe, session, 1000);
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.outcome, "plan_active");
    assert.equal(credits(service).length, 0);
  });

  it("with referralInviterOnPromoPath on, only the inviter is credited on the promo path, once", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false", REFERRAL_INVITER_ON_PROMO_PATH: "true" });
    service.clock.now = NOW;
    const inviterCustomer = await payingInviter(service, stripe);
    const { session } = await promoPathFriend(service, stripe, GH.buyer, GH.friend, "plus");
    const invoiceId = stripe.subscriptions.get(session.subscription!)!.latest_invoice;
    assert.deepEqual(credits(service).map(credit), [
      { customer: inviterCustomer, amount: -700, key: `ref-month-inviter-${invoiceId}` },
    ]);
    // The invoice.paid that follows the claim credits nothing more.
    const delivered = await friendPays(service, stripe, session, 1000);
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.outcome, "plan_active");
    assert.equal(credits(service).length, 1);
    // A redelivery credits nothing more either.
    await friendPays(service, stripe, session, 1000);
    assert.equal(credits(service).length, 1);
  });

  it("with referralInviterOnPromoPath on, the cap still applies to promo-path invites", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false", REFERRAL_INVITER_ON_PROMO_PATH: "true", REFERRAL_MONTHS_MAX: "1" });
    service.clock.now = NOW;
    const inviterCustomer = await payingInviter(service, stripe);
    const first = await promoPathFriend(service, stripe, GH.buyer, GH.friend, "plus");
    assert.deepEqual(credits(service).map(credit), [
      { customer: inviterCustomer, amount: -700, key: `ref-month-inviter-${stripe.subscriptions.get(first.session.subscription!)!.latest_invoice}` },
    ]);
    const second = await promoPathFriend(service, stripe, GH.buyer, GH.short, "plus");
    assert.equal((await friendPays(service, stripe, second.session, 1000)).status, 200);
    assert.equal(credits(service).length, 1, "the second promo-path invite is capped");
  });

  it("with referralInviterOnPromoPath on, the referral path still credits both sides", async () => {
    const { service, stripe } = await world({ REFERRAL_INVITER_ON_PROMO_PATH: "true" });
    const inviterCustomer = await payingInviter(service, stripe);
    const { session } = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    const invoiceId = stripe.subscriptions.get(session.subscription!)!.latest_invoice;
    assert.deepEqual(credits(service).map(credit), [
      { customer: session.customer, amount: -2000, key: `ref-month-invitee-${invoiceId}` },
      { customer: inviterCustomer, amount: -700, key: `ref-month-inviter-${invoiceId}` },
    ]);
  });

  it("a marker-bearing subscription whose invoice is discounted earns nothing, even with the flag on", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false", REFERRAL_INVITER_ON_PROMO_PATH: "true" });
    service.clock.now = NOW;
    await payingInviter(service, stripe);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.buyer.login, ip: ipOf(GH.friend.id) });
    // A promo-path Checkout (coupon applied) whose subscription also carries the referralPath marker:
    // a stacked/tampered subscription. The claim and the webhook must both refuse to credit.
    const session = await startPlan(service, stripe, "plus", { firstTouch: REFERRAL_TOUCH, lastTouch: REFERRAL_TOUCH, referralOffer: "promo" });
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    subscription.metadata.referralPath = "month2";
    const claimed = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    assert.equal(credits(service).length, 0, "the claim refuses a discounted referral-path subscription");
    const delivered = await webhook(service, "invoice.paid", invoice(stripe, subscription, 1000, { subtotal: 2000, total_discount_amounts: [{ amount: 1000 }], amount_paid: 1000 }));
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.outcome, "plan_active");
    assert.equal(credits(service).length, 0, "the webhook refuses a discounted referral-path subscription");
  });
});

describe("referral months: the admin view", () => {
  it("GET /admin/referrals lists the credit counts and the latest ones, logins only", async () => {
    const { service, stripe } = await world();
    await payingInviter(service, stripe);
    const { session } = await referredFriend(service, stripe, GH.buyer, GH.friend, "plus");
    await friendPays(service, stripe, session);
    const response = await service.request("GET", "/admin/referrals", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { freeMonths: Record<string, any> };
    assert.equal(body.freeMonths.credited, 1);
    assert.equal(body.freeMonths.centsInvitee, 2000);
    assert.equal(body.freeMonths.centsInviter, 700);
    // A paid web sign-up's login is its account number (people.login), and the inviter's came from `dl`.
    assert.deepEqual(
      body.freeMonths.recent.map((row: Record<string, unknown>) => [String(row.referred).startsWith("acct_"), row.referrer]),
      [[true, GH.buyer.login]],
    );
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("@"), "no addresses in the admin view");
    assert.ok(!raw.includes("sk_test"), "never the Stripe key");
  });

  it("counts a capped referral without crediting it", async () => {
    const { service, stripe } = await world({ REFERRAL_MONTHS_MAX: "1" });
    await payingInviter(service, stripe);
    await friendPays(service, stripe, (await referredFriend(service, stripe, GH.buyer, GH.friend, "plus")).session);
    await friendPays(service, stripe, (await referredFriend(service, stripe, GH.buyer, GH.short, "plus")).session);
    const response = await service.request("GET", "/admin/referrals", { headers: { cookie: await adminCookie(service) } });
    const { freeMonths } = (await response.json()) as { freeMonths: Record<string, any> };
    assert.equal(freeMonths.credited, 1);
  });
});

