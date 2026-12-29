import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, errorCode, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook, freshCheckoutIp } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { PLAN_DEFAULTS, planBudget, planCostCeiling, planHasSeats, planLimits, parseSeatQuantity, withSeats } from "../src/plans.js";
import { PLANS } from "../src/plan-prices.js";

/**
 * ENG-745: seats: quantity N stacked memberships on one subscription.
 *
 * A subscription's Stripe item quantity is its seat count: Checkout takes `quantity`, the claim
 * and the webhooks store it on AccountObject's billing, the plan's allowances, shared budget,
 * per-model caps (Kimi included) and real-token guard scale by it, and a signed-in account on
 * the same plan bumps its existing subscription (prorated) instead of a second Checkout. The
 * launch coupon stays on Starter/Plus seats and never on Max seats. `POST /web/billing/seats`
 * changes the quantity later, prorated.
 */

/** Inside the launch-offer window (50% off dlnew-bf-2026), so the coupon behaviour is observable. */
const INSIDE = Date.UTC(2026, 10, 28, 15);

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, CARD_TRIAL: "false", PAID_PLANS: "true", DL_ONLY: "false", ...vars }, { userEmail: true, email: true });
  service.clock.now = INSIDE;
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "lite" | "starter" | "plus" | "max" = "starter", email = "pat@example.com", quantity?: number) {
  const session = await buy(service, stripe, plan, email, quantity);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

function accountObject(service: Service, account: number): any {
  return (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
}

async function checkout(service: Service, body: Record<string, unknown>, token?: string): Promise<Response> {
  return service.request("POST", "/web/checkout/plan", { body, headers: DL, ...(token ? { token } : {}), ip: freshCheckoutIp() });
}

/** The human-readable error message of a refused request (the body is consumed). */
async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json()) as { error?: { message?: string } };
  return body.error?.message ?? "";
}

async function accountOf(service: Service, token: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/web/account", { token, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

function limitOf(account: Record<string, any>, model: string): Record<string, any> {
  return account.limits.find((entry: Record<string, any>) => entry.model === model);
}

const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const KIMI = "moonshotai/kimi-k3.1-pro";

describe("seats: plan math", () => {
  const base = { ...PLAN_DEFAULTS, cachedTokenWeight: 0.02 };
  it("scales allowances, the shared budget and the real-token guard by seats", () => {
    const one = { limits: planLimits("plus", base), budget: planBudget("plus", base), guard: planCostCeiling("plus", { ...base, planCostGuard: "observe" })! };
    const three = withSeats(base, 3);
    const scaled = { limits: planLimits("plus", three), budget: planBudget("plus", three), guard: planCostCeiling("plus", { ...base, ...three, planCostGuard: "observe" })! };
    assert.equal(one.limits.find((l) => l.model === DEEPSEEK)!.realTokens, 300_000_000);
    assert.equal(scaled.limits.find((l) => l.model === DEEPSEEK)!.realTokens, 900_000_000);
    assert.equal(scaled.limits.find((l) => l.model === DEEPSEEK)!.countedTokens, Math.round(900_000_000 * 0.0641));
    assert.equal(one.limits.find((l) => l.model === KIMI)!.realTokens, 1_500_000);
    assert.equal(scaled.limits.find((l) => l.model === KIMI)!.realTokens, 4_500_000);
    assert.equal(scaled.budget.countedUnits, one.budget.countedUnits * 3);
    assert.equal(scaled.guard.limitRealTokens, one.guard.limitRealTokens * 3);
    // One seat is the config unchanged; an unusable count falls back to 1.
    assert.equal(withSeats(base, 1), base);
    assert.equal(withSeats(base, 0), base);
    assert.equal(planLimits("starter", withSeats(base, 2)).find((l) => l.model === DEEPSEEK)!.realTokens, 124_000_000);
  });

  it("validates a seat quantity and the plans that sell seats", () => {
    assert.equal(parseSeatQuantity(1), 1);
    assert.equal(parseSeatQuantity(100), 100);
    assert.equal(parseSeatQuantity(10_000), 10_000);
    assert.equal(parseSeatQuantity(0), undefined);
    assert.equal(parseSeatQuantity(-1), undefined);
    assert.equal(parseSeatQuantity(1.5), undefined);
    assert.equal(parseSeatQuantity("5"), undefined);
    assert.equal(parseSeatQuantity(10_001), undefined);
    assert.equal(planHasSeats("starter"), true);
    assert.equal(planHasSeats("plus"), true);
    assert.equal(planHasSeats("max"), true);
    assert.equal(planHasSeats("lite"), false);
    assert.equal(planHasSeats("fast60"), false);
  });
});

describe("seats: Checkout quantity and coupon", () => {
  it("puts quantity N on the checkout line item for Starter, Plus and Max, defaulting to 1", async () => {
    const { service, stripe } = await world();
    for (const [plan, quantity] of [["starter", 3], ["plus", 5], ["max", 2]] as const) {
      const response = await checkout(service, { plan, quantity });
      assert.equal(response.status, 200, await response.clone().text());
      const body = (await response.json()) as Record<string, any>;
      assert.equal(body.seats, quantity);
      const session = stripe.sessions.get(body.sessionId as string)!;
      assert.equal(session.form.get("line_items[0][quantity]"), String(quantity));
      assert.equal(session.metadata.seats, String(quantity));
    }
    const one = (await (await checkout(service, { plan: "plus" })).json()) as Record<string, any>;
    const oneSession = stripe.sessions.get(one.sessionId as string)!;
    assert.equal(oneSession.form.get("line_items[0][quantity]"), "1");
    assert.equal(oneSession.metadata.seats, undefined);
  });

  it("refuses a bad quantity and seats on plans that don't sell them", async () => {
    const { service } = await world();
    for (const quantity of [0, -2, 1.5, "2", 10_001]) {
      const response = await checkout(service, { plan: "plus", quantity });
      assert.equal(response.status, 400, JSON.stringify(quantity));
      assert.equal(await errorMessage(response.clone()), "Send quantity as a whole number of teams from 1 to 10000.");
      assert.equal(await errorCode(response), "invalid_quantity");
    }
    for (const plan of ["lite", "fast60"]) {
      const response = await checkout(service, { plan, quantity: 2 });
      assert.equal(response.status, 400);
      assert.equal(await errorMessage(response.clone()), `${PLANS[plan as keyof typeof PLANS].name} doesn't have teams. Teams are for Starter, Plus and Max.`);
      assert.equal(await errorCode(response), "seats_not_available");
      // One seat is still a plain plan Checkout on those plans.
      assert.equal((await checkout(service, { plan, quantity: 1 })).status, 200);
    }
  });

  it("keeps the 50% launch coupon on Starter and Plus seats at any N, never on Max seats in the seats flow", async () => {
    const { service, stripe } = await world();
    const form = async (body: Record<string, unknown>) => {
      const response = await checkout(service, body);
      assert.equal(response.status, 200, await response.clone().text());
      return stripe.sessions.get(((await response.json()) as { sessionId: string }).sessionId)!.form;
    };
    assert.equal((await form({ plan: "starter", quantity: 5, seats: true })).get("discounts[0][coupon]"), "dlnew-bf-2026");
    assert.equal((await form({ plan: "plus", quantity: 2, seats: true })).get("discounts[0][coupon]"), "dlnew-bf-2026");
    // The seats flag marks the /teams flow: Max skips the offer there, at any quantity (1 included).
    assert.equal((await form({ plan: "max", quantity: 2, seats: true })).get("discounts[0][coupon]"), null);
    assert.equal((await form({ plan: "max", quantity: 1, seats: true })).get("discounts[0][coupon]"), null);
    assert.equal((await form({ plan: "max", seats: true })).get("discounts[0][coupon]"), null);
    // Quantity above 1 is a seats flow too, flag or not.
    assert.equal((await form({ plan: "max", quantity: 2 })).get("discounts[0][coupon]"), null);
    // A plain Max Checkout (no flag, quantity 1: /pricing) keeps the offer.
    assert.equal((await form({ plan: "max" })).get("discounts[0][coupon]"), "dlnew-bf-2026");
    assert.equal((await form({ plan: "max", quantity: 1 })).get("discounts[0][coupon]"), "dlnew-bf-2026");
    // The flag must be a boolean when sent.
    const bad = await checkout(service, { plan: "plus", seats: "yes" });
    assert.equal(bad.status, 400);
    assert.equal(await errorCode(bad), "invalid_request");
  });
});

describe("seats: claim, allowance and webhook sync", () => {
  it("stores the claimed quantity and doubles the account's allowances, Kimi included", async () => {
    const { service, stripe } = await world();
    const { account, token } = await paidAccount(service, stripe, "plus", "team@example.com", 2);
    const view = await accountOf(service, token);
    assert.equal(view.plan.seats, 2);
    assert.equal(view.plan.seatsLabel, "2 × Plus");
    assert.equal(view.plan.priceUsd, 20);
    assert.equal(view.plan.totalPriceUsd, 40);
    assert.equal(limitOf(view, DEEPSEEK).tokensPerWeek, 600_000_000);
    assert.equal(limitOf(view, DEEPSEEK).countedTokensPerWeek, Math.round(600_000_000 * 0.0641));
    assert.equal(limitOf(view, KIMI).tokensPerWeek, 3_000_000);
    assert.match(view.plan.description, /600M DeepSeek, or 900M Hy4.1, or 180M GLM a week, plus 3M Kimi on top/);
    assert.equal((await accountObject(service, account).billing()).seats, 2);
    assert.equal((await accountObject(service, account).planState(service.clock.now, [])).seats, 2);
    // The usage view draws the same scaled bars.
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as Record<string, any>;
    const ds = usage.models.find((m: Record<string, any>) => m.model === DEEPSEEK);
    assert.equal(ds.limit.tokensPerWeek, 600_000_000);
    assert.equal(usage.models.find((m: Record<string, any>) => m.model === KIMI).limit.tokensPerWeek, 3_000_000);
    // And /web/me carries the seat count and label.
    const me = (await (await service.request("GET", "/web/me", { token, headers: DL })).json()) as Record<string, any>;
    assert.equal(me.seats, 2);
    assert.equal(me.seatsLabel, "2 × Plus");
    // /web/billing is an alias of /web/account.
    const billing = (await (await service.request("GET", "/web/billing", { token, headers: DL })).json()) as Record<string, any>;
    assert.equal(billing.plan.seats, 2);
    assert.equal(billing.plan.seatsLabel, "2 × Plus");
  });

  it("shows the seats in the unclaimed Checkout's claim email", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "seats@example.com", 2);
    const sent = await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_seats_claim");
    assert.equal(sent.body.outcome, "plan_unclaimed");
    const mail = service.calls.userEmail.find((message) => message.to === "seats@example.com" && message.subject === "Finish setting up dl.new");
    assert.ok(mail, "claim email sent");
    assert.match(String(mail.text), /2 × dl\.new Plus/);
    assert.match(String(mail.text), /then \$40\/month/);
    assert.match(String(mail.text), /600M DeepSeek, or 900M Hy4.1, or 180M GLM a week, plus 3M Kimi on top/);
  });

  it("keeps seats in sync from customer.subscription.updated", async () => {
    const { service, stripe } = await world();
    const { session, account, token } = await paidAccount(service, stripe, "plus", "sync@example.com", 2);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    subscription.quantity = 4;
    const event = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(event.body.outcome, "plan_active");
    const view = await accountOf(service, token);
    assert.equal(view.plan.seats, 4);
    assert.equal(limitOf(view, DEEPSEEK).tokensPerWeek, 1_200_000_000);
    assert.equal((await accountObject(service, account).billing()).seats, 4);
  });

  it("refuses an older subscription.updated that would undo a newer seat count", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe, "plus", "old@example.com", 2);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    service.clock.now += 60_000;
    subscription.quantity = 5;
    assert.equal((await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription))).body.outcome, "plan_active");
    service.clock.now -= 120_000;
    subscription.quantity = 1;
    // The older event is stale (its `created` is earlier than the applied one) and leaves seats at 5.
    const stale = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(stale.body.outcome, "stale");
    assert.equal((await accountObject(service, account).billing()).seats, 5);
  });
});

describe("seats: add and remove seats", () => {
  it("changes the subscription quantity, prorated, and answers the new seat count", async () => {
    const { service, stripe } = await world();
    const { session, account, token } = await paidAccount(service, stripe, "plus", "add@example.com", 2);
    const added = await service.request("POST", "/web/billing/seats", { token, body: { delta: 1 }, headers: DL });
    assert.equal(added.status, 200, await added.clone().text());
    assert.deepEqual(await added.json(), { status: "updated", plan: "plus", seats: 3, seatsLabel: "3 × Plus", amountDueUsd: 0 });
    const call = [...service.calls.stripe].reverse().find((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${session.subscription}`)!;
    assert.equal(call.form.get("items[0][id]"), stripe.subscriptions.get(session.subscription!)!.item);
    assert.equal(call.form.get("items[0][quantity]"), "3");
    assert.equal(call.form.get("proration_behavior"), "always_invoice");
    assert.equal(call.form.get("payment_behavior"), "error_if_incomplete");
    assert.equal((await accountOf(service, token)).plan.seats, 3);
    assert.equal(limitOf(await accountOf(service, token), DEEPSEEK).tokensPerWeek, 900_000_000);
    // Removing seats sets the absolute quantity back (Stripe credits the unused days).
    const removed = await service.request("POST", "/web/billing/seats", { token, body: { seats: 2 }, headers: DL });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual(await removed.json(), { status: "updated", plan: "plus", seats: 2, seatsLabel: "2 × Plus", amountDueUsd: 0 });
    assert.equal(stripe.subscriptions.get(session.subscription!)!.quantity, 2);
    assert.equal((await accountObject(service, account).billing()).seats, 2);
    // The same count changes nothing (no Stripe call).
    const same = await service.request("POST", "/web/billing/seats", { token, body: { seats: 2 }, headers: DL });
    assert.equal(same.status, 200);
    assert.equal(((await same.json()) as Record<string, any>).status, "unchanged");
  });

  it("refuses bad bodies, a declined card, no subscription and plans without seats", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe, "plus", "bad@example.com", 2);
    for (const body of [{}, { seats: 3, delta: 1 }]) {
      const response = await service.request("POST", "/web/billing/seats", { token, body, headers: DL });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_request");
    }
    for (const body of [{ seats: 0 }, { seats: 10_001 }, { delta: -2 }, { delta: 1.5 }]) {
      const response = await service.request("POST", "/web/billing/seats", { token, body, headers: DL });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorMessage(response.clone()), "Send a whole number of 1 to 10000 teams.");
      assert.equal(await errorCode(response), "invalid_quantity");
    }
    stripe.declineNext = true;
    const declined = await service.request("POST", "/web/billing/seats", { token, body: { seats: 4 }, headers: DL });
    assert.equal(declined.status, 402);
    assert.equal(await errorCode(declined), "payment_failed");
    assert.equal((await accountOf(service, token)).plan.seats, 2);
    // A Lite account has no teams.
    const lite = await paidAccount(service, stripe, "lite", "lite@example.com");
    const refused = await service.request("POST", "/web/billing/seats", { token: lite.token, body: { delta: 1 }, headers: DL });
    assert.equal(refused.status, 400);
    assert.equal(await errorMessage(refused.clone()), "dl.new Lite doesn't have teams. Teams are for Starter, Plus and Max.");
    assert.equal(await errorCode(refused), "seats_not_available");
    // A Stripe API error says "teams" too, and changes nothing.
    stripe.failNextUpdate = true;
    const failed = await service.request("POST", "/web/billing/seats", { token, body: { seats: 4 }, headers: DL });
    assert.equal(failed.status, 502);
    assert.equal(await errorMessage(failed), "Stripe couldn't change the teams. Try again in a minute.");
    assert.equal((await accountOf(service, token)).plan.seats, 2);
  });
});

describe("seats: buying the same plan again", () => {
  it("bumps the signed-in account's existing subscription, prorated, with no second Checkout", async () => {
    const { service, stripe } = await world();
    const { session, account, token } = await paidAccount(service, stripe, "plus", "bump@example.com", 2);
    const sessionsBefore = stripe.sessions.size;
    const response = await checkout(service, { plan: "plus", quantity: 1 }, token);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { url: null, sessionId: null, trial: false, updated: true, plan: "plus", seats: 3, seatsLabel: "3 × Plus", amountDueUsd: 0 });
    assert.equal(stripe.sessions.size, sessionsBefore, "no new Checkout was made");
    const call = [...service.calls.stripe].reverse().find((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${session.subscription}`)!;
    assert.equal(call.form.get("items[0][quantity]"), "3");
    assert.equal(call.form.get("proration_behavior"), "always_invoice");
    assert.equal((await accountObject(service, account).billing()).seats, 3);
    assert.equal((await accountOf(service, token)).plan.seats, 3);
    // ENG-753: a signed-in account active on one plan buying another gets a normal Checkout URL
    // for the additional plan (list price, its existing Stripe customer), not `different_plan`.
    const sessionsNow = stripe.sessions.size;
    const other = await checkout(service, { plan: "starter", quantity: 1, seats: true }, token);
    assert.equal(other.status, 200, await other.clone().text());
    const otherBody = (await other.json()) as Record<string, any>;
    assert.equal(otherBody.url, `https://checkout.stripe.com/c/pay/${otherBody.sessionId}`);
    assert.equal(otherBody.trial, false);
    assert.equal(stripe.sessions.size, sessionsNow + 1, "a Checkout was made for the additional plan");
    const otherSession = stripe.sessions.get(otherBody.sessionId as string)!;
    assert.equal(otherSession.coupon, null, "an additional subscription gets list price");
    assert.equal(otherSession.form.get("customer"), session.customer, "reuses the account's Stripe customer");
  });

  it("says teams in the cap and Stripe-error refusals of a same-plan bump", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe, "plus", "cap@example.com", 2);
    const over = await checkout(service, { plan: "plus", quantity: 9_999 }, token);
    assert.equal(over.status, 400);
    assert.equal(await errorMessage(over.clone()), "A subscription can carry at most 10000 teams.");
    assert.equal(await errorCode(over), "invalid_quantity");
    stripe.failNextUpdate = true;
    const failed = await checkout(service, { plan: "plus", quantity: 1 }, token);
    assert.equal(failed.status, 502);
    assert.equal(await errorMessage(failed), "Stripe couldn't change your teams. Try again in a minute.");
    assert.equal((await accountOf(service, token)).plan.seats, 2);
  });

  it("still bumps seats when the existing subscription is past_due (a failed card doesn't block it)", async () => {
    const { service, stripe } = await world();
    const { session, account, token } = await paidAccount(service, stripe, "plus", "pastdue@example.com", 2);
    // A failed renewal left the subscription past_due (Stripe retries; the plan keeps working).
    service.clock.now += 1_000;
    await accountObject(service, account).applySubscription({ subscriptionId: session.subscription!, state: "past_due", periodEnd: stripe.subscriptions.get(session.subscription!)!.current_period_end * 1000, eventAt: Math.floor(service.clock.now / 1000), paymentFailed: true });
    assert.equal((await accountObject(service, account).billing()).proState, "past_due");
    const response = await checkout(service, { plan: "plus", quantity: 2, seats: true }, token);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.updated, true);
    assert.equal(body.seats, 4);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.quantity, 4);
    assert.equal((await accountObject(service, account).billing()).seats, 4);
    assert.equal((await accountOf(service, token)).plan.seats, 4);
  });

  it("merges the seats at claim when a signed-out same-plan payment is claimed onto an existing subscription", async () => {
    const { service, stripe } = await world();
    const { session: existing, account, token } = await paidAccount(service, stripe, "plus", "merge@example.com", 2);
    // A second same-plan Checkout bought signed out, then claimed while signed in to the first account.
    const second = await buy(service, stripe, "plus", "second@example.com", 1);
    const claimed = await service.request("POST", "/web/checkout/claim", { token, body: { sessionId: second.id }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const body = (await claimed.json()) as Record<string, any>;
    assert.equal(body.claimed.merged, true);
    assert.equal(body.claimed.seats, 3);
    assert.equal(body.account.plan.seats, 3);
    // The existing subscription took the seat; the second subscription was cancelled and its payment refunded.
    assert.equal(stripe.subscriptions.get(existing.subscription!)!.quantity, 3);
    assert.equal(stripe.subscriptions.get(second.subscription!)!.status, "canceled");
    assert.equal(stripe.refunds.length, 1);
    assert.equal((await accountObject(service, account).billing()).seats, 3);
    // The second Checkout is marked claimed, so no claim email goes out for the refunded payment.
    const claimEmails = service.calls.userEmail.filter((message) => message.subject === "Finish setting up dl.new");
    assert.equal(claimEmails.length, 0);
  });

  it("claims a different plan onto an account as its own second subscription (ENG-753)", async () => {
    const { service, stripe } = await world();
    const { account, token } = await paidAccount(service, stripe, "plus", "other@example.com", 1);
    const checkout = await service.request("POST", "/web/checkout/plan", { token, body: { plan: "max" }, headers: DL, ip: freshCheckoutIp() });
    assert.equal(checkout.status, 200, await checkout.clone().text());
    const { sessionId } = (await checkout.json()) as { sessionId: string };
    const second = stripe.pay(sessionId, "second@example.com");
    const claimed = await service.request("POST", "/web/checkout/claim", { token, body: { sessionId: second.id }, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    assert.equal(stripe.subscriptions.get(second.subscription!)!.status, "active");
    assert.equal(stripe.refunds.length, 0, "no cancel or refund of the second subscription");
    const subs = await accountObject(service, account).listSubscriptions();
    assert.deepEqual(subs.filter((sub: any) => sub.state === "active").map((sub: any) => sub.tier).sort(), ["max", "plus"]);
  });
});

describe("seats: the caps are enforced at N x", () => {
  it("a 2-seat plan's weekly real-token guard admits twice the single-seat cap", async () => {
    // The guard's per-plan cap is 1,000,000 real DeepSeek tokens a week: 1 seat stops after one
    // 1M-real request; 2 seats admit the second and stop at the third.
    const { service } = await world({ PLAN_COST_GUARD: "enforce", PLAN_COST_PLUS: "1000000" });
    const tokenOf = async (id: number, login: string, seats: number) => {
      const { access_token } = await service.signIn({ id, login });
      await service.account(id).applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1, tier: "plus", seats });
      return access_token;
    };
    const one = await tokenOf(100, "one", 1);
    const two = await tokenOf(101, "two", 2);
    // 1,000,010 real tokens (90% cached) per request, counted well under the 19.2M counted cap.
    service.setLuminal(() => completion(luminalUsage(1_000_000, 10, 900_000)));
    const chat = (token: string) => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } });
    const statuses = async (token: string) => {
      const first = await chat(token);
      assert.equal(first.status, 200, await first.clone().text());
      await service.settle();
      const second = await chat(token);
      if (second.status !== 200) return [first.status, second.status, ((await second.json()) as any).error.reason];
      await service.settle();
      const third = await chat(token);
      return [first.status, second.status, third.status, third.status === 402 ? ((await third.json()) as any).error.reason : null];
    };
    assert.deepEqual(await statuses(one), [200, 402, "cost"]);
    assert.deepEqual(await statuses(two), [200, 200, 402, "cost"]);
  });
});
