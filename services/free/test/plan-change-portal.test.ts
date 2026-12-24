import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";

/**
 * ENG-637: a Customer Portal change. "At the end of the period" is a subscription schedule: the
 * subscription keeps its price until the boundary, then Stripe switches the item's price and sends
 * customer.subscription.updated. The account's plan follows the subscription's price: not when the
 * change is scheduled, and not when an event carries no plan change at all (paid-web.ts
 * applyPlanEvent, planOfPrice in plan-prices.ts).
 */

async function world() {
  const service = await createService(PAID_VARS, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

describe("a portal plan change (ENG-637)", () => {
  it("a downgrade lands at the period end, not when it is scheduled", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe, "max");
    const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    const periodEnd = subscription.current_period_end;
    assert.equal(await person.paidPlan(service.clock.now), "max");

    // The portal schedules Max -> Plus at the period end: the subscription still costs Max, Stripe
    // only attaches a schedule (the next phase's price rides along in pending_update).
    service.clock.now += 60_000;
    const scheduled = await webhook(service, "customer.subscription.updated", {
      ...stripe.subscriptionObject(subscription),
      pending_update: { subscription_items: [{ price: PRICES.plus }], expires_at: periodEnd },
    });
    assert.equal(scheduled.body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "max", "still Max until the boundary");

    // The boundary: the item moves to the Plus price and the period on. The schedule's phase takes
    // over the subscription's metadata, so `product: "plan"` may be gone from the event: the price
    // alone has to be enough to place it.
    service.clock.now += 60_000;
    subscription.price = PRICES.plus;
    subscription.current_period_end = periodEnd + 30 * 86_400;
    subscription.metadata = {};
    const landed = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(landed.body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "plus", "the account follows the subscription's price");
  });

  it("an upgrade mid-period changes the plan and keeps the pro-rata extra (ENG-416)", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe, "plus");
    const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    service.clock.now += 60_000;
    subscription.price = PRICES.max;
    // ENG-1130: the price change alone doesn't raise the tier while the prorated invoice is unpaid.
    const changed = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(changed.body.outcome, "plan_upgrade_pending");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    // The prorated upgrade invoice is paid: Plus moves to Max.
    const paid = await webhook(service, "invoice.paid", {
      id: "in_upgrade",
      customer: session.customer,
      billing_reason: "subscription_update",
      amount_paid: 1300,
      total: 1300,
      subtotal: 1300,
      parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
      lines: {
        data: [
          { price: { id: PRICES.plus }, amount: -700, proration: true, period: { end: subscription.current_period_end } },
          { price: { id: PRICES.max }, amount: 2000, proration: true, period: { end: subscription.current_period_end } },
        ],
      },
    });
    assert.equal(paid.body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "max");
  });

  it("an update that keeps the same price is a no-op for the plan", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe, "starter");
    const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    service.clock.now += 60_000;
    subscription.metadata = { ...subscription.metadata, note: "touched" };
    const same = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(same.body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter");
  });

  it("leaves the plan alone for a price the config doesn't know", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe, "plus");
    const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    service.clock.now += 60_000;
    subscription.price = "price_not_in_the_config";
    await webhook(service, "customer.subscription.updated", {
      ...stripe.subscriptionObject(subscription),
      metadata: { product: "plan" },
    });
    assert.equal(await person.paidPlan(service.clock.now), "plus", "an unknown price never renames the plan");
  });

  it("reads the period end from the item when Stripe sends it there", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe, "plus");
    const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    service.clock.now += 60_000;
    const object: Record<string, any> = { ...stripe.subscriptionObject(subscription) };
    const next = subscription.current_period_end + 30 * 86_400;
    delete object.current_period_end;
    object.items = { data: [{ id: subscription.item, quantity: 1, price: { id: PRICES.plus }, current_period_end: next }] };
    await webhook(service, "customer.subscription.updated", object);
    assert.equal((await person.billing()).periodEnd, next * 1000);
  });
});
