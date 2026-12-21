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
  for (const kind of ["refund", "lost dispute"] as const) {
    for (const source of ["no invoice", "topup", "one-off invoice", "unknown subscription", "foreign subscription"] as const) {
      it(`alerts only for a ${kind} with ${source}`, async () => {
        const { service, stripe } = await world();
        const { session, person } = await paidAccount(service, stripe);
        const foreign = source === "foreign subscription" ? await paidAccount(service, stripe, "starter", "foreign@example.com") : undefined;
        const invoice = source === "no invoice" || source === "topup" ? undefined : "in_unrelated";
        if (source === "unknown subscription") stripe.invoiceSubs.set(invoice!, "sub_unknown");
        if (foreign) stripe.invoiceSubs.set(invoice!, foreign.session.subscription!);
        const charge = { id: "ch_unrelated", customer: session.customer, invoice, amount: 2000, amount_refunded: 2000, refunded: true, metadata: source === "topup" ? { product: "topup" } : {} };
        stripe.charges.set(charge.id, charge);
        const billingBefore = await person.billing();
        const subsBefore = await person.listSubscriptions();
        const result = kind === "refund"
          ? await webhook(service, "charge.refunded", charge)
          : await webhook(service, "charge.dispute.closed", { id: "dp_unrelated", charge: charge.id, amount: 2000, status: "lost" });
        assert.equal(result.status, 200);
        assert.equal(result.body.outcome, kind === "refund" ? "refund_alert_only" : "dispute_alert_only");
        assert.deepEqual(await person.billing(), billingBefore);
        assert.deepEqual(await person.listSubscriptions(), subsBefore);
        assert.equal(await person.paidPlan(service.clock.now), "plus");
        assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
        if (foreign) {
          assert.equal(await foreign.person.paidPlan(service.clock.now), "starter");
          assert.equal(stripe.subscriptions.get(foreign.session.subscription!)!.status, "active");
        }
        assert.equal(service.calls.stripe.filter((call) => call.method === "DELETE").length, 0);
        assert.equal(alertEmails(service, kind === "refund" ? "dl.new: refund issued in Stripe, plan unchanged" : "dl.new: Stripe dispute lost, plan unchanged").length, 1);
      });
    }
  }

  for (const kind of ["refund", "lost dispute"] as const) {
    it(`retries a ${kind} cancellation failure without prematurely ending entitlement`, async () => {
      const { service, stripe } = await world();
      const { session, person } = await paidAccount(service, stripe);
      stripe.invoiceSubs.set("in_retry", session.subscription!);
      const charge = { id: "ch_retry", customer: session.customer, invoice: "in_retry", amount: 2000, amount_refunded: 2000, refunded: true };
      stripe.charges.set(charge.id, charge);
      let failCancel = true;
      service.setStripe((path, form, method) => method === "DELETE" && failCancel
        ? Response.json({ error: { message: "temporary cancellation failure" } }, { status: 503 })
        : stripe.handle(path, form, method));
      const type = kind === "refund" ? "charge.refunded" : "charge.dispute.closed";
      const object = kind === "refund" ? charge : { id: "dp_retry", charge: charge.id, amount: 2000, status: "lost" };
      const dir = (service.namespaces.DIRECTORY as any).getByName("directory");
      const before = await person.billing();
      await assert.rejects(webhook(service, type, object, "evt_retry"), /temporary cancellation failure/);
      assert.deepEqual(await person.billing(), before);
      assert.equal(await person.paidPlan(service.clock.now), "plus");
      assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
      assert.equal(await dir.billingEventSeen("evt_retry"), false);
      assert.equal(await dir.billingEventSeen("refund-complete:ch_retry:full"), false);
      assert.equal(alertEmails(service, kind === "refund" ? "dl.new: refund issued in Stripe" : "dl.new: Stripe dispute lost").length, 0);
      failCancel = false;
      const retry = await webhook(service, type, object, "evt_retry");
      assert.equal(retry.status, 200);
      assert.equal(retry.body.outcome, kind === "refund" ? "plan_refunded" : "plan_dispute_lost");
      assert.equal(await person.paidPlan(service.clock.now), null);
      assert.ok((await person.billing()).refundedAt);
      assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
      assert.equal(await dir.billingEventSeen("refund-complete:ch_retry:full"), true);
      const duplicate = await webhook(service, type, object, "evt_retry_distinct");
      assert.equal(duplicate.body.outcome, "refund_already_recorded");
      assert.equal(alertEmails(service, kind === "refund" ? "dl.new: refund issued in Stripe" : "dl.new: Stripe dispute lost").length, 1);
    });
  }

  it("dedupes partial amounts while allowing progression to a full refund", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    stripe.invoiceSubs.set("in_progress", session.subscription!);
    const charge = { id: "ch_progress", customer: session.customer, invoice: "in_progress", amount: 2000, amount_refunded: 500, refunded: false };
    assert.equal((await webhook(service, "charge.refunded", charge)).body.outcome, "plan_partial_refunded");
    assert.equal((await webhook(service, "charge.refunded", charge)).body.outcome, "refund_already_recorded");
    assert.equal(alertEmails(service, "dl.new: partial refund in Stripe").length, 1);
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal((await person.billing()).refundedAt, null);
    assert.equal((await webhook(service, "charge.refunded", { ...charge, amount_refunded: 1000 })).body.outcome, "plan_partial_refunded");
    assert.equal(alertEmails(service, "dl.new: partial refund in Stripe").length, 2);
    const full = { ...charge, amount_refunded: 2000, refunded: true };
    assert.equal((await webhook(service, "charge.refunded", full)).body.outcome, "plan_refunded");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal((await webhook(service, "charge.refunded", full)).body.outcome, "refund_already_recorded");
    assert.equal((await webhook(service, "charge.refunded", charge)).body.outcome, "refund_already_recorded");
    assert.equal(alertEmails(service, "dl.new: refund issued in Stripe").length, 1);
  });

  it("does not let an old charge touch a new subscription, but refunds a distinct new charge", async () => {
    const { service, stripe } = await world();
    const { session, person, account } = await paidAccount(service, stripe);
    stripe.invoiceSubs.set("in_old", session.subscription!);
    const oldCharge = { id: "ch_old", customer: session.customer, invoice: "in_old", amount: 2000, amount_refunded: 2000, refunded: true };
    assert.equal((await webhook(service, "charge.refunded", oldCharge)).body.outcome, "plan_refunded");
    const oldRefundedAt = (await person.billing()).refundedAt;
    service.clock.now += 60_000;
    const renewed = await paidAccount(service, stripe);
    assert.equal(renewed.account, account);
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    const before = await person.billing();
    const callsBefore = service.calls.stripe.length;
    assert.equal((await webhook(service, "charge.refunded", oldCharge)).body.outcome, "refund_already_recorded");
    assert.equal(service.calls.stripe.length, callsBefore);
    assert.deepEqual(await person.billing(), before);
    assert.equal(stripe.subscriptions.get(renewed.session.subscription!)!.status, "active");
    assert.equal(alertEmails(service, "dl.new: refund issued in Stripe").length, 1);
    stripe.invoiceSubs.set("in_new", renewed.session.subscription!);
    // Preserve the historical account-wide marker: it must not dedupe this new charge.
    await person.markRefunded(oldRefundedAt);
    const newCharge = { ...oldCharge, id: "ch_new", customer: renewed.session.customer, invoice: "in_new" };
    assert.equal((await webhook(service, "charge.refunded", newCharge)).body.outcome, "plan_refunded");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(stripe.subscriptions.get(renewed.session.subscription!)!.status, "canceled");
    assert.equal((await person.billing()).refundedAt, service.clock.now);
    assert.equal(alertEmails(service, "dl.new: refund issued in Stripe").length, 2);
  });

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
    stripe.invoiceSubs.set("in_dispute", session.subscription!);
    stripe.charges.set("ch_d", { id: "ch_d", customer: session.customer, invoice: "in_dispute", amount: 2000 });
    const dispute = { id: "dp_3", charge: "ch_d", amount: 2000, reason: "fraudulent", status: "lost" };
    const result = await webhook(service, "charge.dispute.closed", dispute, "evt_dp_3");
    assert.equal(result.body.outcome, "plan_dispute_lost");
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.ok((await person.billing()).refundedAt);
    assert.equal(alertEmails(service, "dl.new: Stripe dispute lost").length, 1);
  });
});
