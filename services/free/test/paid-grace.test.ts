import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
// After the harness: account-object.js loads cloudflare:workers, which the harness resolves.
const { PRO_GRACE_MS } = await import("../src/account-object.js");

/**
 * ENG-872: the past_due access grace. A failed renewal keeps the plan only through
 * period_end + PRO_GRACE_MS (3 days); a later payment restores it, and Stripe's unpaid
 * status ends access at once.
 */

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

function accountObject(service: Service, account: number): any {
  return (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
}

describe("past_due access grace (ENG-872)", () => {
  it("PRO_GRACE_MS is 3 days", () => {
    assert.equal(PRO_GRACE_MS, 3 * 86_400_000);
  });

  it("a past_due renewal keeps the plan only through period_end + 3 days, then access ends; a later payment restores it", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    assert.equal(await person.paidPlan(service.clock.now), "starter");
    const invoice = { id: "in_grace", customer: session.customer, billing_reason: "subscription_cycle", total_excluding_tax: 700, parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } }, lines: { data: [{ price: { id: PRICES.starter }, amount: 700, period: { end: sub.current_period_end + 30 * 86_400 } }] } };
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    assert.equal(await person.paidPlan(service.clock.now), "starter");
    const periodEndMs = sub.current_period_end * 1000;
    service.clock.now = periodEndMs + PRO_GRACE_MS - 60_000;
    assert.equal(await person.paidPlan(service.clock.now), "starter", "still on 1 minute before the grace ends");
    service.clock.now = periodEndMs + PRO_GRACE_MS + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "access ends after the 3-day grace, before Stripe's later retries finish");
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter", "a payment after the grace restores the plan");
  });

  it("a past_due renewal paid again inside the grace stays on without a gap", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const invoice = { id: "in_grace_again", customer: session.customer, billing_reason: "subscription_cycle", total_excluding_tax: 700, parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } }, lines: { data: [{ price: { id: PRICES.starter }, amount: 700, period: { end: sub.current_period_end + 30 * 86_400 } }] } };
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    const periodEndMs = sub.current_period_end * 1000;
    service.clock.now = periodEndMs + PRO_GRACE_MS - 60_000;
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter");
    assert.equal((await person.billing()).paymentFailed, false);
  });

  it("a subscription Stripe marks unpaid ends access at once", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    sub.status = "unpaid";
    assert.equal((await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub))).body.outcome, "plan_canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
  });
});
