import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, errorCode, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook, freshCheckoutIp } from "./paid-fixtures.js";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { BUDGET_UNITS, PLAN_DEFAULTS, capacityBudget, capacityCostCeiling, capacityLimits } from "../src/plans.js";
import { ULTRAFAST_MODEL } from "../src/models.js";
import { adminCookie } from "./admin-web.js";
import { USER_EMAILS } from "../src/user-emails.js";
import { decide } from "../src/plan-limits.js";
import { WEEK_MS } from "../src/week.js";

/**
 * ENG-753: multiple paid subscriptions on one account. Every subscription has its own row in
 * AccountObject's subscriptions table; entitlements sum across active/past_due rows; a signed-in
 * account can buy another plan at list price; claims add a second subscription without cancelling
 * the first; webhooks and admin refunds touch only the named row.
 */

const DAY = 86_400_000;
const INSIDE = Date.UTC(2026, 10, 28, 15);
const DEEPSEEK = MODEL;
const KIMI = "moonshotai/kimi-k3.1-pro";

async function world(vars: Record<string, string> = {}) {
  const service = await createService(
    { ...PAID_VARS, CARD_TRIAL: "false", PAID_PLANS: "true", DL_ONLY: "false", FIREWORKS_API_KEY: "<redacted>", ...vars },
    { userEmail: true, email: true },
  );
  service.clock.now = INSIDE;
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function buyPlan(service: Service, stripe: FakeStripe, plan: string, email = "payer@example.com", quantity?: number) {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan, ...(quantity !== undefined ? { quantity } : {}) }, headers: DL, ip: freshCheckoutIp() });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  return stripe.pay(sessionId, email);
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: string, email = "pat@example.com", quantity?: number) {
  const session = await buyPlan(service, stripe, plan, email, quantity);
  const signedIn = await emailSignIn(service, email, session.id);
  const account = parseAccountId(signedIn.account.accountId)!;
  return { session, signedIn, account, token: signedIn.token };
}

async function claimPlan(service: Service, stripe: FakeStripe, token: string, plan: string, email = "pat@example.com", quantity?: number) {
  // ENG-753: an additional subscription is bought signed-in (list price, existing customer).
  const response = await service.request("POST", "/web/checkout/plan", { token, body: { plan, ...(quantity !== undefined ? { quantity } : {}) }, headers: DL, ip: freshCheckoutIp() });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  const session = stripe.pay(sessionId, email);
  const claim = await service.request("POST", "/web/checkout/claim", { token, body: { sessionId: session.id }, headers: DL });
  assert.equal(claim.status, 200, await claim.clone().text());
  return { session, body: (await claim.json()) as any };
}

/** A second subscription bought signed out (no coupon: Fast plans never take the launch offer), which makes its own Stripe customer. */
async function claimPlanSignedOut(service: Service, stripe: FakeStripe, token: string, plan: string, email = "pat@example.com") {
  const session = await buyPlan(service, stripe, plan, email);
  const claim = await service.request("POST", "/web/checkout/claim", { token, body: { sessionId: session.id }, headers: DL });
  assert.equal(claim.status, 200, await claim.clone().text());
  return { session, body: (await claim.json()) as any };
}

async function accountOf(service: Service, token: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/web/account", { token, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

function limitOf(account: Record<string, any>, model: string): Record<string, any> | undefined {
  return account.limits.find((entry: Record<string, any>) => entry.model === model);
}

function accountObject(service: Service, account: number): any {
  return (service.namespaces.ACCOUNT as any).getByName(accountObjectName(account));
}

async function apiKey(service: Service, token: string): Promise<string> {
  const made = await service.request("POST", "/web/api-keys", { token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return ((await made.json()) as { key: string }).key;
}

function chat(service: Service, token: string, model: string): Promise<Response> {
  return service.request("POST", "/v1/chat/completions", { token, body: { model, messages: [{ role: "user", content: "hello" }] } });
}

function requestsRows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

async function mixedAccount(service: Service, stripe: FakeStripe, email = "mix@example.com") {
  const paid = await paidAccount(service, stripe, "plus", email);
  const fast = await claimPlan(service, stripe, paid.token, "fast60", email);
  return { ...paid, plus: paid.session, fast };
}

describe("ENG-753: summed capacity across subscriptions", () => {
  it("sums two same-plan Standard subscriptions to the seats-2 limits, budget and guard", async () => {
    const { service, stripe } = await world();
    const seatsTwo = await paidAccount(service, stripe, "plus", "seats2@example.com", 2);
    const first = await paidAccount(service, stripe, "plus", "twosubs@example.com", 1);
    const person = accountObject(service, first.account);
    const nowSec = Math.floor(service.clock.now / 1000);
    const periodEnd = service.clock.now + 30 * DAY;
    await person.applySubscription({ subscriptionId: "sub_b", state: "active", periodEnd, eventAt: nowSec + 1, tier: "plus", seats: 1, paymentFailed: false });

    const view = await accountOf(service, first.token);
    const seatsView = await accountOf(service, seatsTwo.token);
    assert.deepEqual(
      view.limits.map((limit: any) => [limit.model, limit.tokensPerWeek, limit.countedTokensPerWeek]),
      seatsView.limits.map((limit: any) => [limit.model, limit.tokensPerWeek, limit.countedTokensPerWeek]),
    );
    assert.equal(limitOf(view, DEEPSEEK)!.tokensPerWeek, 600_000_000);
    assert.equal(limitOf(view, KIMI)!.tokensPerWeek, 3_000_000);
    assert.deepEqual(view.plans.map((plan: any) => [plan.id, plan.seats]).sort(), [["plus", 1], ["plus", 1]]);
    assert.equal(view.plans.length, 2);

    const cfg = { ...PLAN_DEFAULTS, cachedTokenWeight: 0.02, planCostGuard: "observe" as const };
    const stateA = await person.planState(service.clock.now, [], cfg);
    const stateB = await accountObject(service, seatsTwo.account).planState(service.clock.now, [], cfg);
    assert.deepEqual(
      capacityLimits(stateA, cfg).map((limit) => [limit.model, limit.realTokens, limit.countedTokens]),
      capacityLimits(stateB, cfg).map((limit) => [limit.model, limit.realTokens, limit.countedTokens]),
    );
    assert.deepEqual(capacityBudget(stateA, cfg), capacityBudget(stateB, cfg));
    assert.deepEqual(capacityCostCeiling(stateA, cfg), capacityCostCeiling(stateB, cfg));

    const usage = (await (await service.request("GET", "/web/usage", { token: first.token, headers: DL })).json()) as any;
    const bars = Object.fromEntries(usage.models.map((model: any) => [model.model, model]));
    assert.equal(bars[DEEPSEEK].limit.tokensPerWeek, 600_000_000);
    assert.equal(bars[KIMI].limit.tokensPerWeek, 3_000_000);
  });

  it("lists both DeepSeek entries for a mixed Ultra Fast $60 + Plus account, each on its own route and counter", async () => {
    const { service, stripe } = await world();
    const { token } = await mixedAccount(service, stripe);
    const view = await accountOf(service, token);
    assert.equal(limitOf(view, DEEPSEEK)!.tokensPerWeek, 300_000_000);
    assert.equal(limitOf(view, ULTRAFAST_MODEL)!.tokensPerWeek, 120_000_000);
    assert.equal(limitOf(view, KIMI)!.tokensPerWeek, 1_500_000);
    const plans = Object.fromEntries(view.plans.map((plan: any) => [plan.id, plan]));
    assert.deepEqual(Object.keys(plans).sort(), ["fast60", "plus"]);
    assert.deepEqual(plans.plus.upgrade.map((entry: any) => entry.plan), ["max"]);
    assert.deepEqual(plans.fast60.upgrade.map((entry: any) => entry.plan), ["fast129", "fast500"]);
    assert.equal(view.plan.id, "plus", "the oldest active subscription is the primary");

    const key = await apiKey(service, token);
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    service.setFireworks(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, key, DEEPSEEK)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key, ULTRAFAST_MODEL)).status, 200);
    await service.settle();
    assert.deepEqual(requestsRows(service).map((row) => [row.model, row.upstream, row.status]), [
      [DEEPSEEK, "luminal", "ok"],
      [ULTRAFAST_MODEL, "fireworks", "ok"],
    ]);
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    const bars = Object.fromEntries(usage.models.map((model: any) => [model.model, model]));
    assert.equal(bars[DEEPSEEK].limit.tokensPerWeek, 300_000_000);
    assert.equal(bars[ULTRAFAST_MODEL].limit.tokensPerWeek, 120_000_000);
    assert.equal(bars[DEEPSEEK].countedTokens, 510);
    assert.equal(bars[ULTRAFAST_MODEL].countedTokens, 510);
    assert.equal(bars[DEEPSEEK].requests, 1);
    assert.equal(bars[ULTRAFAST_MODEL].requests, 1);
  });
});

describe("ENG-753: cancelling one of two subscriptions", () => {
  it("cancelling Fast keeps Standard's limits, routing and plan state", async () => {
    const { service, stripe } = await world();
    const { token, fast } = await mixedAccount(service, stripe, "cancel-fast@example.com");
    service.clock.now += 60_000;
    const fastSub = stripe.subscriptions.get(fast.session.subscription!)!;
    fastSub.status = "canceled";
    const deleted = await webhook(service, "customer.subscription.deleted", stripe.subscriptionObject(fastSub));
    assert.equal(deleted.body.outcome, "plan_canceled");
    const view = await accountOf(service, token);
    assert.equal(view.plan.id, "plus");
    assert.deepEqual(view.plans.map((plan: any) => plan.id), ["plus"]);
    assert.equal(limitOf(view, DEEPSEEK)!.tokensPerWeek, 300_000_000);
    assert.equal(limitOf(view, ULTRAFAST_MODEL), undefined);
    assert.equal(limitOf(view, KIMI)!.tokensPerWeek, 1_500_000);
    const key = await apiKey(service, token);
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    service.setFireworks(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, key, DEEPSEEK)).status, 200);
    await service.settle();
    const refused = await chat(service, key, ULTRAFAST_MODEL);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.reason, "not_in_plan");
    assert.equal(service.calls.fireworks.length, 0);
  });

  it("cancelling Standard keeps Fast's limits, routing and plan state", async () => {
    const { service, stripe } = await world();
    const { account, token, plus, fast } = await mixedAccount(service, stripe, "cancel-standard@example.com");
    service.clock.now += 60_000;
    const plusSub = stripe.subscriptions.get(plus.subscription!)!;
    plusSub.status = "canceled";
    const deleted = await webhook(service, "customer.subscription.deleted", stripe.subscriptionObject(plusSub));
    assert.equal(deleted.body.outcome, "plan_canceled");
    const view = await accountOf(service, token);
    assert.equal(view.plan.id, "fast60");
    assert.deepEqual(view.plans.map((plan: any) => plan.id), ["fast60"]);
    assert.equal(limitOf(view, DEEPSEEK), undefined);
    assert.equal(limitOf(view, ULTRAFAST_MODEL)!.tokensPerWeek, 120_000_000);
    const key = await apiKey(service, token);
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    service.setFireworks(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, key, ULTRAFAST_MODEL)).status, 200);
    await service.settle();
    assert.deepEqual(requestsRows(service).map((row) => [row.model, row.upstream, row.status]), [[ULTRAFAST_MODEL, "fireworks", "ok"]]);
    assert.equal(service.calls.luminal.length, 0);
    // The remaining subscription is untouched and active.
    const subs = await accountObject(service, account).listSubscriptions();
    assert.equal(subs.find((sub: any) => sub.subscriptionId === fast.session.subscription).state, "active");
  });
});

describe("ENG-753: the claim path", () => {
  it("claims a second plan without cancelling or refunding, with both periods present", async () => {
    const { service, stripe } = await world();
    const { session: first, account, token } = await paidAccount(service, stripe, "plus", "claim2@example.com");
    const checkout = await service.request("POST", "/web/checkout/plan", { token, body: { plan: "starter" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(checkout.status, 200, await checkout.clone().text());
    const { sessionId } = (await checkout.json()) as { sessionId: string };
    const second = stripe.pay(sessionId, "claim2@example.com");
    const deletesBefore = service.calls.stripe.filter((call) => call.method === "DELETE").length;
    const claim = await service.request("POST", "/web/checkout/claim", { token, body: { sessionId: second.id }, headers: DL });
    assert.equal(claim.status, 200, await claim.clone().text());
    assert.equal(service.calls.stripe.filter((call) => call.method === "DELETE").length, deletesBefore, "no Stripe cancel");
    assert.equal(stripe.refunds.length, 0, "no refund");
    assert.equal(stripe.subscriptions.get(first.subscription!)!.status, "active");
    assert.equal(stripe.subscriptions.get(second.subscription!)!.status, "active");
    const subs = await accountObject(service, account).listSubscriptions();
    assert.equal(subs.length, 2);
    assert.ok(subs.every((sub: any) => sub.state === "active" && sub.periodEnd !== null), "both rows active with periods");
    const view = await accountOf(service, token);
    assert.deepEqual(view.plans.map((plan: any) => plan.id).sort(), ["plus", "starter"]);
    assert.equal(view.plan.id, "plus");
  });

  it("still merges a same-plan seats Checkout into that plan's row, leaving another subscription alone", async () => {
    const { service, stripe } = await world();
    const { session: plus, account, token } = await paidAccount(service, stripe, "plus", "merge2@example.com", 1);
    const fast = await claimPlan(service, stripe, token, "fast60", "merge2@example.com");
    const secondPlus = await buyPlan(service, stripe, "plus", "merge2@example.com", 1);
    const claim = await service.request("POST", "/web/checkout/claim", { token, body: { sessionId: secondPlus.id }, headers: DL });
    assert.equal(claim.status, 200, await claim.clone().text());
    const body = (await claim.json()) as any;
    assert.equal(body.claimed.merged, true);
    assert.equal(body.claimed.seats, 2);
    assert.equal(stripe.subscriptions.get(plus.subscription!)!.quantity, 2);
    assert.equal(stripe.subscriptions.get(secondPlus.subscription!)!.status, "canceled");
    assert.equal(stripe.subscriptions.get(fast.session.subscription!)!.status, "active");
    assert.equal(stripe.refunds.length, 1);
    const subs = await accountObject(service, account).listSubscriptions();
    const plusRow = subs.find((sub: any) => sub.subscriptionId === plus.subscription);
    const fastRow = subs.find((sub: any) => sub.subscriptionId === fast.session.subscription);
    assert.equal(plusRow.seats, 2);
    assert.equal(fastRow.seats, 1);
    assert.equal(fastRow.state, "active");
  });

  it("refuses a $0 card-trial Checkout claimed onto an account already paying and cancels the orphan", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "true" });
    // Quantity 2 skips the card trial, so this first Checkout is a paid active Plus subscription.
    const paid = await paidAccount(service, stripe, "plus", "trialpay@example.com", 2);
    const person = accountObject(service, paid.account);
    const checkout = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(checkout.status, 200, await checkout.clone().text());
    const { sessionId, trial } = (await checkout.json()) as { sessionId: string; trial: boolean };
    assert.equal(trial, true);
    const session = stripe.startTrial(sessionId, "trialpay@example.com");
    const claim = await service.request("POST", "/web/checkout/claim", { token: paid.token, body: { sessionId }, headers: DL });
    assert.equal(claim.status, 409);
    assert.equal(await errorCode(claim), "already_subscribed");
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(stripe.refunds.length, 0, "the $0 trial has no payment to refund");
    const subs = await person.listSubscriptions();
    assert.equal(subs.length, 1);
    assert.equal(subs[0]!.subscriptionId, paid.session.subscription);
    assert.equal(subs[0]!.state, "active");
  });
});

describe("ENG-753: Checkout for a signed-in paying account", () => {
  it("gives a Checkout URL for another plan, with no coupon, no trial and the existing customer", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "true" });
    // Quantity 2 skips the card trial: a paid active Plus subscription with a Stripe customer.
    const paid = await paidAccount(service, stripe, "plus", "buyer@example.com", 2);
    const customerId = paid.session.customer!;
    assert.ok(customerId);
    const response = await service.request("POST", "/web/checkout/plan", { token: paid.token, body: { plan: "starter" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { url: string; sessionId: string; trial: boolean };
    assert.ok(body.url.includes(body.sessionId), "a normal Checkout URL");
    assert.equal(body.trial, false);
    const form = stripe.sessions.get(body.sessionId)!.form;
    assert.equal(form.get("customer"), customerId);
    assert.equal(form.get("discounts[0][coupon]"), null);
    assert.equal(form.get("metadata[promo]"), null);
    assert.equal(form.get("subscription_data[trial_period_days]"), null);
    // Control: a signed-out buyer still gets the launch coupon and the card trial.
    const anon = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(anon.status, 200);
    const anonBody = (await anon.json()) as { sessionId: string; trial: boolean };
    assert.equal(anonBody.trial, true);
    const anonForm = stripe.sessions.get(anonBody.sessionId)!.form;
    assert.equal(anonForm.get("discounts[0][coupon]"), "dlnew-bf-2026");
    assert.equal(anonForm.get("customer"), null);
  });
});

describe("ENG-753: webhooks and billing state", () => {
  it("marks only the failed subscription past_due on invoice.payment_failed", async () => {
    const { service, stripe } = await world();
    const { session: plus, account, token } = await paidAccount(service, stripe, "plus", "pastdue2@example.com");
    const { session: starter } = await claimPlan(service, stripe, token, "starter", "pastdue2@example.com");
    service.clock.now += 60_000;
    const sub = stripe.subscriptions.get(starter.subscription!)!;
    const invoice = {
      id: "in_fail_starter",
      customer: starter.customer,
      billing_reason: "subscription_cycle",
      total_excluding_tax: 700,
      parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
      lines: { data: [{ price: { id: PRICES.starter }, amount: 700, period: { end: sub.current_period_end } }] },
    };
    const failed = await webhook(service, "invoice.payment_failed", invoice);
    assert.equal(failed.body.outcome, "plan_past_due");
    const subs = await accountObject(service, account).listSubscriptions();
    const starterRow = subs.find((row: any) => row.subscriptionId === starter.subscription);
    const plusRow = subs.find((row: any) => row.subscriptionId === plus.subscription);
    assert.equal(starterRow.state, "past_due");
    assert.equal(starterRow.paymentFailed, true);
    assert.equal(plusRow.state, "active");
    assert.equal(plusRow.paymentFailed, false);
    const view = await accountOf(service, token);
    const plans = Object.fromEntries(view.plans.map((plan: any) => [plan.subscriptionId, plan]));
    assert.equal(plans[starter.subscription!].status, "past_due");
    assert.equal(plans[starter.subscription!].paymentFailed, true);
    assert.equal(plans[plus.subscription!].status, "active");
    assert.equal(plans[plus.subscription!].paymentFailed, false);
  });

  it("keeps the old plan on the subscription that switched tiers and clears it after kept_until expires", async () => {
    const { service, stripe } = await world();
    const { session: plus, account, token } = await paidAccount(service, stripe, "plus", "switch@example.com");
    const { session: fast } = await claimPlan(service, stripe, token, "fast60", "switch@example.com");
    service.clock.now += 60_000;
    const fastSub = stripe.subscriptions.get(fast.subscription!)!;
    fastSub.price = PRICES.plus;
    const updated = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(fastSub));
    assert.equal(updated.body.outcome, "plan_active");
    const person = accountObject(service, account);
    const subs = await person.listSubscriptions();
    const fastRow = subs.find((row: any) => row.subscriptionId === fast.subscription);
    const plusRow = subs.find((row: any) => row.subscriptionId === plus.subscription);
    assert.equal(fastRow.tier, "plus");
    assert.equal(fastRow.keptTier, "fast60");
    assert.equal(fastRow.keptUntil, fastSub.current_period_end * 1000);
    assert.equal(plusRow.tier, "plus");
    assert.equal(plusRow.keptTier, null);
    assert.equal(plusRow.keptUntil, null);
    const view = await accountOf(service, token);
    const fastPlan = view.plans.find((plan: any) => plan.subscriptionId === fast.subscription);
    assert.equal(fastPlan.keptUntil, new Date(fastSub.current_period_end * 1000).toISOString());
    assert.equal(limitOf(view, ULTRAFAST_MODEL)!.tokensPerWeek, 120_000_000, "the kept Fast plan still serves");

    // Past kept_until the kept plan is gone and its row cleared.
    service.clock.now = fastSub.current_period_end * 1000 + 1000;
    const later = await person.planState(service.clock.now, []);
    assert.equal(later.kept, undefined);
    const after = await person.listSubscriptions();
    assert.equal(after.find((row: any) => row.subscriptionId === fast.subscription).keptTier, null);
    assert.equal(after.find((row: any) => row.subscriptionId === fast.subscription).keptUntil, null);
  });

  it("recomputes the primary billing mirror when the primary subscription is cancelled", async () => {
    const { service, stripe } = await world();
    const { session: plus, account, token } = await paidAccount(service, stripe, "plus", "primary@example.com");
    const { session: fast } = await claimPlan(service, stripe, token, "fast60", "primary@example.com");
    service.clock.now += 60_000;
    const plusSub = stripe.subscriptions.get(plus.subscription!)!;
    plusSub.status = "canceled";
    const deleted = await webhook(service, "customer.subscription.deleted", stripe.subscriptionObject(plusSub));
    assert.equal(deleted.body.outcome, "plan_canceled");
    const person = accountObject(service, account);
    const billing = await person.billing();
    const fastSub = stripe.subscriptions.get(fast.subscription!)!;
    assert.equal(billing.subscriptionId, fast.subscription);
    assert.equal(billing.tier, "fast60");
    assert.equal(billing.proState, "active");
    assert.equal(billing.periodEnd, fastSub.current_period_end * 1000);
    assert.equal(await person.paidPlan(service.clock.now), "fast60");
    const view = await accountOf(service, token);
    assert.equal(view.plan.id, "fast60");
    assert.deepEqual(view.plans.map((plan: any) => plan.id), ["fast60"]);
  });

  it("migrates a single-row billing state into one subscription row with its kept plan", async () => {
    const { service, stripe } = await world();
    const paid = await paidAccount(service, stripe, "plus", "migrate@example.com");
    const account = paid.account;
    const name = accountObjectName(account);
    service.account(account);
    const entry = (service.namespaces.ACCOUNT as any).instances.get(name);
    const sql = entry.object.ctx.storage.sql;
    const periodEnd = INSIDE + 30 * DAY;
    const keptUntil = INSIDE + 10 * DAY;
    sql.exec("DELETE FROM subscriptions");
    sql.exec(
      `INSERT INTO billing (k, subscription_id, pro_state, period_end, cancel_at_period_end, tier, payment_failed, trialing, trial_end, seats, kept_tier, kept_until, state_at)
       VALUES (1, 'sub_old', 'active', ?, 0, 'plus', 0, 0, NULL, 2, 'fast60', ?, 100)
       ON CONFLICT(k) DO UPDATE SET subscription_id = excluded.subscription_id, pro_state = excluded.pro_state, period_end = excluded.period_end,
         cancel_at_period_end = excluded.cancel_at_period_end, tier = excluded.tier, payment_failed = excluded.payment_failed,
         trialing = excluded.trialing, trial_end = excluded.trial_end, seats = excluded.seats, kept_tier = excluded.kept_tier,
         kept_until = excluded.kept_until, state_at = excluded.state_at`,
      periodEnd,
      keptUntil,
    );
    // A fresh AccountObject over the same storage runs the one-time migration.
    const { AccountObject } = await import("../src/account-object.js");
    const fresh = new AccountObject(entry.state as never, service.env as never);
    (service.namespaces.ACCOUNT as any).instances.set(name, { object: fresh, state: entry.state });
    const subs = await service.account(account).listSubscriptions();
    assert.equal(subs.length, 1);
    assert.deepEqual(
      {
        subscriptionId: subs[0]!.subscriptionId,
        tier: subs[0]!.tier,
        state: subs[0]!.state,
        periodEnd: subs[0]!.periodEnd,
        cancelAtPeriodEnd: subs[0]!.cancelAtPeriodEnd,
        seats: subs[0]!.seats,
        keptTier: subs[0]!.keptTier,
        keptUntil: subs[0]!.keptUntil,
      },
      { subscriptionId: "sub_old", tier: "plus", state: "active", periodEnd, cancelAtPeriodEnd: false, seats: 2, keptTier: "fast60", keptUntil },
    );
  });
});

describe("ENG-753: admin refund per subscription", () => {
  it("refunds and cancels only the named subscription, marking the account refunded only when none remains", async () => {
    const { service, stripe } = await world();
    const { session: plus, signedIn, account, token } = await paidAccount(service, stripe, "plus", "refund2@example.com");
    const { session: starter } = await claimPlan(service, stripe, token, "starter", "refund2@example.com");
    const cookie = await adminCookie(service);
    const first = await service.request("POST", "/admin/paid/refund", {
      headers: { cookie },
      body: { accountId: signedIn.account.accountId, subscriptionId: starter.subscription, force: true },
    });
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(stripe.subscriptions.get(starter.subscription!)!.status, "canceled");
    assert.equal(stripe.subscriptions.get(plus.subscription!)!.status, "active");
    const person = accountObject(service, account);
    assert.equal((await person.billing()).refundedAt, null, "another active subscription remains");
    const afterFirst = await person.listSubscriptions();
    assert.equal(afterFirst.find((row: any) => row.subscriptionId === starter.subscription).state, "canceled");
    assert.equal(afterFirst.find((row: any) => row.subscriptionId === plus.subscription).state, "active");
    assert.equal((await accountOf(service, token)).plan.id, "plus");

    const second = await service.request("POST", "/admin/paid/refund", {
      headers: { cookie },
      body: { accountId: signedIn.account.accountId, force: true },
    });
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(stripe.subscriptions.get(plus.subscription!)!.status, "canceled");
    assert.notEqual((await person.billing()).refundedAt, null);
    assert.equal(await person.paidPlan(service.clock.now), null);
  });
});

describe("ENG-753: billing portal and upgrade target one subscription", () => {
  it("opens the portal for the named subscription's customer, defaulting to the primary customer", async () => {
    const { service, stripe } = await world();
    const paid = await paidAccount(service, stripe, "plus", "portal@example.com");
    // A signed-out second Checkout makes its own Stripe customer; the claim records it on its row.
    const second = await claimPlanSignedOut(service, stripe, paid.token, "fast60", "portal2@example.com");
    assert.notEqual(second.session.customer, paid.session.customer, "two different Stripe customers");
    const primary = await service.request("POST", "/web/billing/portal", { token: paid.token, headers: DL });
    assert.equal(primary.status, 200, await primary.clone().text());
    assert.equal(stripe.portalCustomers.at(-1), paid.session.customer);
    const named = await service.request("POST", "/web/billing/portal", { token: paid.token, body: { subscriptionId: second.session.subscription }, headers: DL });
    assert.equal(named.status, 200, await named.clone().text());
    assert.equal(stripe.portalCustomers.at(-1), second.session.customer);
    const unknown = await service.request("POST", "/web/billing/portal", { token: paid.token, body: { subscriptionId: "sub_nope" }, headers: DL });
    assert.equal(unknown.status, 404);
    // The account's primary Stripe customer is never replaced by the second one.
    assert.equal((await accountObject(service, paid.account).billing()).customerId, paid.session.customer);
  });

  it("upgrades only the named subscription and picks the single eligible one without it", async () => {
    const { service, stripe } = await world();
    const { session: plus, account, token } = await paidAccount(service, stripe, "plus", "upgrade2@example.com");
    const fast = await claimPlan(service, stripe, token, "fast60", "upgrade2@example.com");
    // fast60 -> fast129: the Fast subscription is the only eligible one.
    const upFast = await service.request("POST", "/web/billing/upgrade", { token, body: { plan: "fast129" }, headers: DL });
    assert.equal(upFast.status, 200, await upFast.clone().text());
    assert.deepEqual(await upFast.json(), { plan: "fast129", status: "upgraded", amountDueUsd: 69 });
    let subs = await accountObject(service, account).listSubscriptions();
    assert.equal(subs.find((row: any) => row.subscriptionId === fast.session.subscription).tier, "fast129");
    assert.equal(subs.find((row: any) => row.subscriptionId === plus.subscription).tier, "plus");
    // plus -> max, naming the Plus subscription explicitly.
    const upPlus = await service.request("POST", "/web/billing/upgrade", { token, body: { plan: "max", subscriptionId: plus.subscription }, headers: DL });
    assert.equal(upPlus.status, 200, await upPlus.clone().text());
    subs = await accountObject(service, account).listSubscriptions();
    assert.equal(subs.find((row: any) => row.subscriptionId === plus.subscription).tier, "max");
    assert.equal(subs.find((row: any) => row.subscriptionId === fast.session.subscription).tier, "fast129");
  });

  it("asks for subscriptionId when two Standard subscriptions could both upgrade", async () => {
    const { service, stripe } = await world();
    // Fast is the primary (oldest); two Standard subscriptions sit under it.
    const paid = await paidAccount(service, stripe, "fast60", "ambig@example.com");
    const plus = await claimPlan(service, stripe, paid.token, "plus", "ambig@example.com");
    const starter = await claimPlan(service, stripe, paid.token, "starter", "ambig@example.com");
    const ambiguous = await service.request("POST", "/web/billing/upgrade", { token: paid.token, body: { plan: "max" }, headers: DL });
    assert.equal(ambiguous.status, 400);
    assert.equal(await errorCode(ambiguous), "subscription_required");
    const named = await service.request("POST", "/web/billing/upgrade", { token: paid.token, body: { plan: "max", subscriptionId: starter.session.subscription }, headers: DL });
    assert.equal(named.status, 200, await named.clone().text());
    const subs = await accountObject(service, paid.account).listSubscriptions();
    assert.equal(subs.find((row: any) => row.subscriptionId === starter.session.subscription).tier, "max");
    assert.equal(subs.find((row: any) => row.subscriptionId === plus.session.subscription).tier, "plus");
  });
});

describe("ENG-753: cancel_why on one of two subscriptions", () => {
  it("sends no cancel email while another subscription stays active, then sends it on the last", async () => {
    const { service, stripe } = await world();
    const { token, account } = await mixedAccount(service, stripe, "cancelmail@example.com");
    const subject = USER_EMAILS.cancel_why.subject;
    const cancelMails = () => service.calls.userEmail.filter((mail) => mail.subject === subject);
    const subs = await accountObject(service, account).listSubscriptions();
    const fastRow = subs.find((row: any) => row.tier === "fast60");
    const plusRow = subs.find((row: any) => row.tier === "plus");
    service.clock.now += 60_000;
    const fastSub = stripe.subscriptions.get(fastRow.subscriptionId)!;
    fastSub.status = "canceled";
    const first = await webhook(service, "customer.subscription.deleted", stripe.subscriptionObject(fastSub));
    assert.equal(first.status, 200);
    assert.equal(cancelMails().length, 0, "the account keeps Plus, so it did not churn");
    // Cancelling the last subscription sends the follow-up.
    service.clock.now += 60_000;
    const plusSub = stripe.subscriptions.get(plusRow.subscriptionId)!;
    plusSub.status = "canceled";
    const last = await webhook(service, "customer.subscription.deleted", stripe.subscriptionObject(plusSub));
    assert.equal(last.status, 200);
    assert.equal(cancelMails().length, 1);
  });
});

describe("ENG-753: /web/billing/seats targets one subscription", () => {
  it("bumps the primary when it sells teams and refuses a Fast subscription named explicitly", async () => {
    const { service, stripe } = await world();
    const paid = await paidAccount(service, stripe, "plus", "seats-multi@example.com");
    const fast = await claimPlan(service, stripe, paid.token, "fast60", "seats-multi@example.com");
    const plusBump = await service.request("POST", "/web/billing/seats", { token: paid.token, body: { seats: 2 }, headers: DL });
    assert.equal(plusBump.status, 200, await plusBump.clone().text());
    assert.deepEqual(await plusBump.json(), { status: "updated", plan: "plus", seats: 2, seatsLabel: "2 × Plus", amountDueUsd: 0 });
    assert.equal(stripe.subscriptions.get(paid.session.subscription!)!.quantity, 2);
    assert.equal(stripe.subscriptions.get(fast.session.subscription!)!.quantity, 1);
    const fastTry = await service.request("POST", "/web/billing/seats", { token: paid.token, body: { seats: 2, subscriptionId: fast.session.subscription }, headers: DL });
    assert.equal(fastTry.status, 400);
    assert.equal(await errorCode(fastTry), "seats_not_available");
  });

  it("picks the single teams-eligible row when the primary is Fast, and asks for subscriptionId when two are eligible", async () => {
    const { service, stripe } = await world();
    const fastFirst = await paidAccount(service, stripe, "fast60", "seats-fast@example.com");
    const plus = await claimPlan(service, stripe, fastFirst.token, "plus", "seats-fast@example.com");
    const bumped = await service.request("POST", "/web/billing/seats", { token: fastFirst.token, body: { delta: 1 }, headers: DL });
    assert.equal(bumped.status, 200, await bumped.clone().text());
    const body = (await bumped.json()) as any;
    assert.equal(body.plan, "plus");
    assert.equal(body.seats, 2);
    assert.equal(stripe.subscriptions.get(plus.session.subscription!)!.quantity, 2);
    assert.equal(stripe.subscriptions.get(fastFirst.session.subscription!)!.quantity, 1);
    const starter = await claimPlan(service, stripe, fastFirst.token, "starter", "seats-fast@example.com");
    const ambiguous = await service.request("POST", "/web/billing/seats", { token: fastFirst.token, body: { seats: 2 }, headers: DL });
    assert.equal(ambiguous.status, 400);
    assert.equal(await errorCode(ambiguous), "subscription_required");
    const named = await service.request("POST", "/web/billing/seats", { token: fastFirst.token, body: { delta: 1, subscriptionId: starter.session.subscription }, headers: DL });
    assert.equal(named.status, 200, await named.clone().text());
    assert.equal(((await named.json()) as any).plan, "starter");
    assert.equal(stripe.subscriptions.get(starter.session.subscription!)!.quantity, 2);
    assert.equal(stripe.subscriptions.get(plus.session.subscription!)!.quantity, 2);
  });
});

describe("ENG-753: signed-out launch-coupon second Checkout is closed at claim", () => {
  it("cancels, refunds and refuses a couponed signed-out second Checkout; a full-price one claims", async () => {
    const { service, stripe } = await world();
    const paid = await paidAccount(service, stripe, "plus", "coupon2@example.com");
    const couponed = await buyPlan(service, stripe, "starter", "coupon2@example.com");
    assert.notEqual(couponed.coupon, null, "the signed-out Starter Checkout carried the launch coupon");
    const refused = await service.request("POST", "/web/checkout/claim", { token: paid.token, body: { sessionId: couponed.id }, headers: DL });
    assert.equal(refused.status, 409);
    assert.equal(await errorCode(refused), "already_subscribed");
    assert.equal(stripe.subscriptions.get(couponed.subscription!)!.status, "canceled");
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.refunds[0]!.get("payment_intent"), `pi_for_${stripe.subscriptions.get(couponed.subscription!)!.latest_invoice}`);
    assert.equal(stripe.refunds[0]!.get("reason"), "duplicate");
    const afterRefusal = await accountObject(service, paid.account).listSubscriptions();
    assert.equal(afterRefusal.length, 1, "no second row was added");
    // A signed-out Fast Checkout has no coupon (Fast plans never take the launch offer) and claims.
    const fast = await buyPlan(service, stripe, "fast60", "coupon2@example.com");
    assert.equal(fast.coupon, null);
    const claimed = await service.request("POST", "/web/checkout/claim", { token: paid.token, body: { sessionId: fast.id }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const subs = await accountObject(service, paid.account).listSubscriptions();
    assert.deepEqual(subs.filter((row: any) => row.state === "active").map((row: any) => row.tier).sort(), ["fast60", "plus"]);
  });
});

describe("ENG-753: pro-rata upgrade extra belongs to the upgraded subscription", () => {
  const cfg = { ...PLAN_DEFAULTS, cachedTokenWeight: 0.02, planCostGuard: "observe" as const };

  it("applies the extra to that subscription's grant only, not to another grant of the same tier", async () => {
    const { service, stripe } = await world();
    const paid = await paidAccount(service, stripe, "plus", "extra2@example.com");
    const starter = await claimPlan(service, stripe, paid.token, "starter", "extra2@example.com");
    service.clock.now += 60_000;
    const starterSub = stripe.subscriptions.get(starter.session.subscription!)!;
    starterSub.price = PRICES.plus;
    // 3 days left in the paid period: the pro-rata share is 3/7 of the upgrade's difference.
    starterSub.current_period_end = Math.floor((service.clock.now + 3 * DAY) / 1000);
    const updated = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(starterSub));
    assert.equal(updated.body.outcome, "plan_upgrade_pending");
    const person = accountObject(service, paid.account);
    const held = (await person.listSubscriptions()).find((row: any) => row.subscriptionId === starter.session.subscription);
    assert.equal(held.tier, "starter");
    assert.equal(held.pendingTier, "plus");
    // The prorated upgrade invoice is paid: the Starter row moves to Plus and gets the extra.
    const paidInvoice = await webhook(service, "invoice.paid", {
      id: "in_extra_upgrade",
      customer: starter.session.customer,
      billing_reason: "subscription_update",
      amount_paid: 1300,
      total: 1300,
      subtotal: 1300,
      parent: { subscription_details: { subscription: starterSub.id, metadata: starterSub.metadata } },
      lines: {
        data: [
          { price: { id: PRICES.starter }, amount: -700, proration: true, period: { end: starterSub.current_period_end } },
          { price: { id: PRICES.plus }, amount: 2000, proration: true, period: { end: starterSub.current_period_end } },
        ],
      },
    });
    assert.equal(paidInvoice.body.outcome, "plan_active");
    const state = await person.planState(service.clock.now, [], cfg);
    assert.ok(state.extra, "the extra is on the upgraded subscription");
    assert.equal(state.extra!.subscriptionId, starter.session.subscription);
    assert.equal(state.extra!.targetTier, "plus");
    const fraction = state.extra!.fraction;
    assert.ok(fraction > 0 && fraction < 1, `fraction ${fraction}`);
    const withExtra = capacityLimits(state, cfg, state.extra);
    const without = capacityLimits(state, cfg);
    const ds = (limits: any[]) => limits.find((limit) => limit.model === DEEPSEEK)!.realTokens;
    // The untouched Plus keeps its full 300M; only Starter->Plus gets 62M + (300M - 62M) * fraction.
    const expectedDs = 300_000_000 + 62_000_000 + (300_000_000 - 62_000_000) * fraction;
    assert.ok(Math.abs(ds(withExtra) - expectedDs) < 1, `${ds(withExtra)} vs ${expectedDs}`);
    assert.equal(ds(without), 600_000_000);
    const budgetWith = capacityBudget(state, cfg, state.extra)!;
    const budgetWithout = capacityBudget(state, cfg)!;
    const expectedBudget = 300_000_000 + 66_666_667 + (300_000_000 - 66_666_667) * fraction;
    assert.ok(Math.abs(budgetWith.realUnits - expectedBudget) < 1, `${budgetWith.realUnits} vs ${expectedBudget}`);
    assert.equal(budgetWithout.realUnits, 600_000_000);
  });

  it("keeps the extra when another subscription is on a higher plan", async () => {
    const { service, stripe } = await world();
    const maxFirst = await paidAccount(service, stripe, "max", "extramax@example.com");
    const starter = await claimPlan(service, stripe, maxFirst.token, "starter", "extramax@example.com");
    service.clock.now += 60_000;
    const starterSub = stripe.subscriptions.get(starter.session.subscription!)!;
    starterSub.price = PRICES.plus;
    const updated = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(starterSub));
    assert.equal(updated.body.outcome, "plan_upgrade_pending");
    // The prorated upgrade invoice is paid: the Starter row moves to Plus and gets the extra.
    const paidInvoice = await webhook(service, "invoice.paid", {
      id: "in_extra_upgrade_max",
      customer: starter.session.customer,
      billing_reason: "subscription_update",
      amount_paid: 1300,
      total: 1300,
      subtotal: 1300,
      parent: { subscription_details: { subscription: starterSub.id, metadata: starterSub.metadata } },
      lines: {
        data: [
          { price: { id: PRICES.starter }, amount: -700, proration: true, period: { end: starterSub.current_period_end } },
          { price: { id: PRICES.plus }, amount: 2000, proration: true, period: { end: starterSub.current_period_end } },
        ],
      },
    });
    assert.equal(paidInvoice.body.outcome, "plan_active");
    const state = await accountObject(service, maxFirst.account).planState(service.clock.now, [], cfg);
    assert.equal(state.tier, "max");
    assert.ok(state.extra, "the extra is not lost when its tier is not the highest");
    assert.equal(state.extra!.subscriptionId, starter.session.subscription);
    assert.equal(state.extra!.targetTier, "plus");
  });
});

describe("ENG-753: refusal and plan_cap copy for several subscriptions", () => {
  const cfg = { ...PLAN_DEFAULTS, cachedTokenWeight: 0.02, planBudgetOn: true, planCostGuard: "observe" as const };

  it("builds the budget refusal from the summed capacity and names the plan that owns the meter", () => {
    const twoPlus = { tier: "plus" as const, plans: [{ tier: "plus" as const, seats: 1, subscriptionId: "sub_a" }, { tier: "plus" as const, seats: 1, subscriptionId: "sub_b" }] };
    const budgetUnits = capacityBudget(twoPlus, cfg)!.countedUnits;
    const refused = decide({ plan: "plus", capacity: twoPlus, requested: DEEPSEEK, counted: {}, budgetDrawnUnits: budgetUnits * BUDGET_UNITS, fallback: true, deepseekAvailable: true, config: cfg, now: INSIDE });
    assert.equal(refused.kind, "refuse");
    if (refused.kind !== "refuse") return;
    assert.match(refused.message, /600M DeepSeek/);
    assert.doesNotMatch(refused.message, /300M DeepSeek/);
    assert.equal(refused.details.plan, "plus");
    // Fast + Plus: a Standard budget refusal names Plus and the summed allowances, with an upgrade line.
    const mixed = { tier: "fast60" as const, plans: [{ tier: "plus" as const, seats: 1, subscriptionId: "sub_p" }, { tier: "fast60" as const, seats: 1, subscriptionId: "sub_f" }] };
    const mixedUnits = capacityBudget(mixed, cfg)!.countedUnits;
    const standardRefused = decide({ plan: "fast60", capacity: mixed, requested: DEEPSEEK, counted: {}, budgetDrawnUnits: mixedUnits * BUDGET_UNITS, fallback: true, deepseekAvailable: true, config: cfg, now: INSIDE });
    assert.equal(standardRefused.kind, "refuse");
    if (standardRefused.kind !== "refuse") return;
    assert.match(standardRefused.message, /300M DeepSeek/);
    assert.match(standardRefused.message, /120M DeepSeek Ultra Fast on top/);
    assert.equal(standardRefused.details.plan, "plus");
    assert.equal(standardRefused.details.upgradePlan, "max");
  });

  it("names the Fast plan on an Ultra Fast refusal in a mixed account", () => {
    const mixed = { tier: "fast60" as const, plans: [{ tier: "plus" as const, seats: 1, subscriptionId: "sub_p" }, { tier: "fast60" as const, seats: 1, subscriptionId: "sub_f" }] };
    const limit = capacityLimits(mixed, cfg).find((entry) => entry.model === ULTRAFAST_MODEL)!;
    const refused = decide({ plan: "fast60", capacity: mixed, requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: limit.countedTokens }, fallback: true, deepseekAvailable: true, config: cfg, now: INSIDE });
    assert.equal(refused.kind, "refuse");
    if (refused.kind !== "refuse") return;
    assert.equal(refused.details.plan, "fast60");
    assert.match(refused.message, /Ultra Fast/);
  });

  it("plan_cap copy names the plan that owns the capped meter (Plus, not the Fast subscription)", async () => {
    const { service, stripe } = await world({ PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    const paid = await paidAccount(service, stripe, "plus", "capcopy@example.com");
    await claimPlan(service, stripe, paid.token, "fast60", "capcopy@example.com");
    const key = await apiKey(service, paid.token);
    service.setLuminal(() => completion(luminalUsage(2000, 10)));
    assert.equal((await chat(service, key, DEEPSEEK)).status, 200);
    await service.settle();
    const refused = await chat(service, key, DEEPSEEK);
    assert.equal(refused.status, 402, await refused.clone().text());
    await service.settle();
    const error = ((await refused.json()) as any).error;
    assert.ok(!String(error.message).includes("standard speed, not ultra-fast"), String(error.message));
    const mails = service.calls.userEmail.filter((mail) => mail.subject === "your dl tokens for this week are used up");
    assert.equal(mails.length, 1, JSON.stringify(service.calls.userEmail.map((m) => m.subject)));
    assert.match(String(mails[0]!.text), /on your Plus plan/);
  });
});

describe("ENG-1236: admin cancel without refund", () => {
  it("cancels only the named subscription, with no refund call", async () => {
    const { service, stripe } = await world();
    const { session: plus, signedIn, account, token } = await paidAccount(service, stripe, "plus", "cancel2@example.com");
    const { session: starter } = await claimPlan(service, stripe, token, "starter", "cancel2@example.com");
    const cookie = await adminCookie(service);
    const canceled = await service.request("POST", "/admin/paid/cancel", {
      headers: { cookie },
      body: { accountId: signedIn.account.accountId, subscriptionId: starter.subscription },
    });
    assert.equal(canceled.status, 200, await canceled.clone().text());
    assert.deepEqual(await canceled.json(), { canceled: true, alreadyCanceled: false, subscriptionId: starter.subscription });
    assert.equal(stripe.subscriptions.get(starter.subscription!)!.status, "canceled");
    assert.equal(stripe.subscriptions.get(plus.subscription!)!.status, "active");
    assert.equal(stripe.refunds.length, 0, "no refund call");
    const person = accountObject(service, account);
    const rows = await person.listSubscriptions();
    assert.equal(rows.find((row: any) => row.subscriptionId === starter.subscription).state, "canceled");
    assert.equal(rows.find((row: any) => row.subscriptionId === plus.subscription).state, "active");
    assert.equal((await person.billing()).refundedAt, null, "no refunded mark");
    assert.equal((await accountOf(service, token)).plan.id, "plus");
  });

  it("404s when the subscription is not on the account", async () => {
    const { service, stripe } = await world();
    const first = await paidAccount(service, stripe, "plus", "cancel3a@example.com");
    const second = await paidAccount(service, stripe, "plus", "cancel3b@example.com");
    const cookie = await adminCookie(service);
    const refused = await service.request("POST", "/admin/paid/cancel", {
      headers: { cookie },
      body: { accountId: first.signedIn.account.accountId, subscriptionId: second.session.subscription },
    });
    assert.equal(refused.status, 404);
    assert.equal(await errorCode(refused), "no_subscription");
    assert.equal(stripe.subscriptions.get(second.session.subscription!)!.status, "active");
    assert.equal(stripe.subscriptions.get(first.session.subscription!)!.status, "active");
    assert.equal(stripe.refunds.length, 0);
  });

  it("is idempotent on a subscription already canceled", async () => {
    const { service, stripe } = await world();
    const { session: plus, signedIn, account, token } = await paidAccount(service, stripe, "plus", "cancel4@example.com");
    const { session: starter } = await claimPlan(service, stripe, token, "starter", "cancel4@example.com");
    const cookie = await adminCookie(service);
    const body = { accountId: signedIn.account.accountId, subscriptionId: starter.subscription };
    const first = await service.request("POST", "/admin/paid/cancel", { headers: { cookie }, body });
    assert.equal(first.status, 200, await first.clone().text());
    const again = await service.request("POST", "/admin/paid/cancel", { headers: { cookie }, body });
    assert.equal(again.status, 200, await again.clone().text());
    assert.deepEqual(await again.json(), { canceled: true, alreadyCanceled: true, subscriptionId: starter.subscription });
    assert.equal(stripe.subscriptions.get(starter.subscription!)!.status, "canceled");
    assert.equal(stripe.subscriptions.get(plus.subscription!)!.status, "active");
    assert.equal(stripe.refunds.length, 0, "no refund call");
    const person = accountObject(service, account);
    assert.equal((await person.billing()).refundedAt, null);
  });
});
