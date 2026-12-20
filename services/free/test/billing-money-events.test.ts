import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";

/**
 * Stripe-side money events (ENG-873): charge.refunded and charge.dispute.created/closed.
 * A refund or lost dispute ends the plan; a partial refund or open/won dispute leaves it alone.
 */

async function world() {
  const service = await createService({ ...PAID_VARS, ALERT_EMAIL_TO: "owner@example.com" }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" = "plus", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  const account = parseAccountId(signedIn.account.accountId)!;
  const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
  return { session, signedIn, account, person };
}

const alertEmails = (service: Service, subject: string) => service.calls.emails.filter((message) => message.raw.includes(`Subject: ${subject}`));

describe("Stripe-side refunds and disputes", () => {
  it("ends the plan on an external full refund, alerts once, and is idempotent", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    stripe.invoiceSubs.set("in_refund", session.subscription!);
    const charge = { id: "ch_x", customer: session.customer, invoice: "in_refund", amount: 2000, amount_refunded: 2000, refunded: true };
    const first = await webhook(service, "charge.refunded", charge, "evt_refund_1");
    assert.equal(first.status, 200);
    assert.equal(first.body.outcome, "plan_refunded");
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.ok((await person.billing()).refundedAt);
    assert.equal(alertEmails(service, "dl.new: refund issued in Stripe").length, 1);
    const duplicate = await webhook(service, "charge.refunded", charge, "evt_refund_1");
    assert.deepEqual(duplicate.body, { received: true, duplicate: true });
    const again = await webhook(service, "charge.refunded", charge, "evt_refund_2");
    assert.equal(again.body.outcome, "refund_already_recorded");
    assert.equal(alertEmails(service, "dl.new: refund issued in Stripe").length, 1);
  });

  it("leaves the plan alone on a partial refund and alerts the owner", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    stripe.invoiceSubs.set("in_partial", session.subscription!);
    const charge = { id: "ch_p", customer: session.customer, invoice: "in_partial", amount: 2000, amount_refunded: 500, refunded: false };
    const result = await webhook(service, "charge.refunded", charge, "evt_partial_1");
    assert.equal(result.body.outcome, "plan_partial_refunded");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(alertEmails(service, "dl.new: partial refund in Stripe").length, 1);
  });

  it("ignores a refund for an unknown customer and leaves the plan untouched", async () => {
    const { service, stripe } = await world();
    const { person } = await paidAccount(service, stripe);
    const charge = { id: "ch_u", customer: "cus_unknown", amount: 2000, amount_refunded: 2000, refunded: true };
    const result = await webhook(service, "charge.refunded", charge, "evt_unknown_1");
    assert.equal(result.body.outcome, "ignored");
    assert.equal(alertEmails(service, "dl.new: refund issued in Stripe").length, 0);
    assert.equal(alertEmails(service, "dl.new: partial refund in Stripe").length, 0);
    assert.equal(await person.paidPlan(service.clock.now), "plus");
  });

  it("alerts on a dispute opened and leaves the plan active", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    stripe.charges.set("ch_d", { id: "ch_d", customer: session.customer, amount: 2000 });
    const dispute = { id: "dp_1", charge: "ch_d", amount: 2000, reason: "fraudulent", status: "needs_response" };
    const result = await webhook(service, "charge.dispute.created", dispute, "evt_dp_1");
    assert.equal(result.body.outcome, "plan_disputed");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(alertEmails(service, "dl.new: Stripe dispute opened").length, 1);
  });

  it("leaves the plan active when a dispute is won", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    stripe.charges.set("ch_d", { id: "ch_d", customer: session.customer, amount: 2000 });
    const dispute = { id: "dp_2", charge: "ch_d", amount: 2000, reason: "fraudulent", status: "won" };
    const result = await webhook(service, "charge.dispute.closed", dispute, "evt_dp_2");
    assert.equal(result.body.outcome, "plan_dispute_won");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(alertEmails(service, "dl.new: Stripe dispute closed (won)").length, 1);
  });

  it("ends the plan when a dispute is lost", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    stripe.charges.set("ch_d", { id: "ch_d", customer: session.customer, amount: 2000 });
    const dispute = { id: "dp_3", charge: "ch_d", amount: 2000, reason: "fraudulent", status: "lost" };
    const result = await webhook(service, "charge.dispute.closed", dispute, "evt_dp_3");
    assert.equal(result.body.outcome, "plan_dispute_lost");
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.ok((await person.billing()).refundedAt);
    assert.equal(alertEmails(service, "dl.new: Stripe dispute lost").length, 1);
  });
});
