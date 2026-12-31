import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { PAID_VARS, PRICES, WEBHOOK_SECRET } from "./paid-fixtures.js";
import type { StripeEvent } from "../src/stripe.js";

// After the harness: the module reaches app.ts, which needs its cloudflare: stubs.
const { stripeEvent, uuidV5, stripeAnalyticsUuid, enqueueStripeAnalytics } = await import("../src/stripe-analytics.js");

/** ENG-1228: stripe_* analytics events, ids only. No email, name, address or card data. */

const TOKEN = "phc_test_ingestion_token";
const IDS = { prices: PRICES as Record<string, string>, accountId: "acct_abc", accountType: "real" as const };

function ev(type: string, id: string, object: Record<string, unknown>, previous?: Record<string, unknown>): StripeEvent {
  return { id, type, created: 1796544000, data: { object, ...(previous ? { previous_attributes: previous } : {}) } } as StripeEvent;
}

function invoice(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "in_1",
    customer: "cus_1",
    currency: "usd",
    amount_paid: 2000,
    total: 2000,
    tax: 0,
    billing_reason: "subscription_cycle",
    period_start: 1796544000,
    period_end: 1799136000,
    lines: { data: [{ price: { id: PRICES.plus }, period: { start: 1796544000, end: 1799136000 } }] },
    parent: { subscription_details: { subscription: "sub_1", metadata: { account_id: "acct_abc" } } },
    ...extra,
  };
}

describe("stripeEvent builder", () => {
  it("builds an invoice.paid event with a stable uuid", async () => {
    const a = await stripeEvent(IDS, ev("invoice.paid", "evt_123", invoice({ discount: { coupon: { id: "dlnew-first-month-50" } }, tax: 100 })));
    const b = await stripeEvent(IDS, ev("invoice.paid", "evt_123", invoice({ discount: { coupon: { id: "dlnew-first-month-50" } }, tax: 100 })));
    assert.ok(a);
    assert.equal(a.event, "stripe_invoice_paid");
    assert.equal(a.uuid, b!.uuid);
    assert.equal(a.distinctId, "acct_abc");
    assert.equal(a.timestamp, new Date(1796544000 * 1000).toISOString());
    assert.equal(a.properties.stripe_customer, "cus_1");
    assert.equal(a.properties.stripe_subscription, "sub_1");
    assert.equal(a.properties.plan, "plus");
    assert.equal(a.properties.interval, "month");
    assert.equal(a.properties.currency, "usd");
    assert.equal(a.properties.amount_cents, 1900);
    assert.equal(a.properties.list_cents, 2000);
    assert.equal(a.properties.coupon, "dlnew-first-month-50");
    assert.equal(a.properties.billing_reason, "subscription_cycle");
    assert.equal(a.properties.account_type, "real");
  });

  it("never carries PII: email, name, address or card fields other than brand/country/cvc_check", async () => {
    const object = invoice({
      customer_email: "leak@example.com",
      customer_name: "Leak Person",
      customer_address: { line1: "1 Leak Street", city: "Nowhere" },
      payment_method_details: { card: { last4: "4242", brand: "visa", country: "US", fingerprint: "fp_secret" } },
    });
    const built = await stripeEvent(IDS, ev("invoice.paid", "evt_leak", object));
    const text = JSON.stringify(built);
    for (const forbidden of ["leak@example.com", "Leak Person", "Leak Street", "4242", "fp_secret"]) assert.ok(!text.includes(forbidden), `leaked ${forbidden}`);
  });

  it("top-up checkout -> stripe_topup_paid; plan checkout -> stripe_checkout_completed", async () => {
    const topup = await stripeEvent(IDS, ev("checkout.session.completed", "evt_top", { id: "cs_1", customer: "cus_1", currency: "usd", amount_subtotal: 2000, payment_status: "paid", metadata: { product: "topup_pack", pack: "ds-1b" } }));
    assert.equal(topup?.event, "stripe_topup_paid");
    assert.equal(topup?.properties.pack, "ds-1b");
    assert.equal(topup?.properties.amount_cents, 2000);
    const plan = await stripeEvent(IDS, ev("checkout.session.completed", "evt_chk", { id: "cs_2", customer: "cus_1", currency: "usd", amount_total: 2000, payment_status: "paid", metadata: { product: "plan", plan: "plus" }, subscription: "sub_2" }));
    assert.equal(plan?.event, "stripe_checkout_completed");
    assert.equal(plan?.properties.plan, "plus");
    assert.equal(plan?.properties.stripe_subscription, "sub_2");
  });

  it("payment_failed carries decline_code and cvc_check only", async () => {
    const built = await stripeEvent(IDS, ev("invoice.payment_failed", "evt_fail", invoice({ charge: { failure_code: "card_declined", payment_method_details: { card: { decline_code: "do_not_honor", cvc_check: "fail", last4: "0002" } } } })));
    assert.equal(built?.event, "stripe_payment_failed");
    assert.equal(built?.properties.decline_code, "do_not_honor");
    assert.equal(built?.properties.cvc_check, "fail");
    assert.ok(!JSON.stringify(built).includes("0002"));
  });

  it("subscription lifecycle: started, changed, cancel scheduled, ended", async () => {
    const sub = { id: "sub_9", customer: "cus_1", currency: "usd", items: { data: [{ price: { id: PRICES.plus } }] } };
    assert.equal((await stripeEvent(IDS, ev("customer.subscription.created", "evt_s1", sub)))?.event, "stripe_subscription_started");
    const changed = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s2", { ...sub, items: { data: [{ price: { id: PRICES.max } }] } }, { items: { data: [{ price: { id: PRICES.plus } }] } }));
    assert.equal(changed?.event, "stripe_subscription_changed");
    assert.equal(changed?.properties.from_plan, "plus");
    assert.equal(changed?.properties.to_plan, "max");
    const scheduled = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s3", { ...sub, cancel_at_period_end: true, cancel_at: 1799136000 }, { cancel_at_period_end: false }));
    assert.equal(scheduled?.event, "stripe_subscription_cancel_scheduled");
    assert.equal(scheduled?.properties.cancel_at, 1799136000);
    assert.equal(await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s4", { ...sub, status: "active" }, {})), undefined);
    assert.equal((await stripeEvent(IDS, ev("customer.subscription.deleted", "evt_s5", sub)))?.event, "stripe_subscription_ended");
  });

  it("refund, dispute and EFW events", async () => {
    const refund = await stripeEvent(IDS, ev("charge.refunded", "evt_r1", { id: "ch_1", customer: "cus_1", currency: "usd", amount_refunded: 2000, refunds: { data: [{ reason: "requested_by_customer" }] } }));
    assert.equal(refund?.event, "stripe_refund");
    assert.equal(refund?.properties.amount_cents, 2000);
    assert.equal(refund?.properties.reason, "requested_by_customer");
    const dispute = await stripeEvent(IDS, ev("charge.dispute.created", "evt_d1", { id: "dp_1", charge: "ch_1", amount: 2000, status: "needs_response" }));
    assert.equal(dispute?.event, "stripe_dispute");
    assert.equal(dispute?.properties.status, "needs_response");
    const efw = await stripeEvent(IDS, ev("radar.early_fraud_warning.created", "evt_e1", { id: "issfr_1", charge: { id: "ch_1", customer: "cus_1", amount: 2000, currency: "usd" }, fraud_type: "unauthorized_card_use" }));
    assert.equal(efw?.event, "stripe_efw");
    assert.equal(await stripeEvent(IDS, ev("payment_intent.created", "evt_x", {})), undefined);
  });

  it("uuid comes from the object id and event name, not the Stripe event id (backfill and live share it)", async () => {
    // The same invoice delivered as two different Stripe events (e.g. a replayed or a rebuilt one)
    // gets one uuid: a backfill-built stripe_invoice_paid and the live webhook event collide as one row.
    const live = await stripeEvent(IDS, ev("invoice.paid", "evt_live", invoice()));
    const backfill = await stripeEvent(IDS, ev("invoice.paid", "evt_backfill_rebuilt", invoice()));
    assert.equal(live?.uuid, backfill?.uuid);
    assert.equal(live?.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
    // Different events about the same object stay distinct (a started and an ended subscription).
    const sub = { id: "sub_9", customer: "cus_1", currency: "usd", items: { data: [{ price: { id: PRICES.plus } }] } };
    const started = await stripeEvent(IDS, ev("customer.subscription.created", "evt_a", sub));
    const ended = await stripeEvent(IDS, ev("customer.subscription.deleted", "evt_b", sub));
    assert.notEqual(started?.uuid, ended?.uuid);
    assert.equal(started?.uuid, await stripeAnalyticsUuid("sub_9", "stripe_subscription_started"));
  });

  it("no account id: distinct_id stripe:<cus> and account_unresolved=true, the row still written", async () => {
    const built = await stripeEvent({ prices: PRICES as Record<string, string> }, ev("invoice.paid", "evt_noacct", invoice({ parent: { subscription_details: { subscription: "sub_1", metadata: {} } } })));
    assert.equal(built?.distinctId, "stripe:cus_1");
    assert.equal(built?.properties.account_unresolved, true);
    const resolved = await stripeEvent(IDS, ev("invoice.paid", "evt_ok", invoice()));
    assert.equal(resolved?.distinctId, "acct_abc");
    assert.equal(resolved?.properties.account_unresolved, undefined);
  });

  it("enqueueStripeAnalytics hands the outbox the precomputed uuid, event time and props", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const enqueue = (args: Record<string, unknown>) => {
      calls.push(args);
      return { uuid: String(args.uuid), inserted: true };
    };
    const out = await enqueueStripeAnalytics(enqueue as never, IDS, ev("invoice.paid", "evt_q", invoice()));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.source, "stripe");
    assert.equal(calls[0]!.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
    assert.equal(out?.uuid, calls[0]!.uuid);
    assert.equal(calls[0]!.event, "stripe_invoice_paid");
    assert.equal(calls[0]!.distinctId, "acct_abc");
    assert.equal(calls[0]!.tsMs, 1796544000 * 1000);
    assert.equal((calls[0]!.props as Record<string, unknown>).amount_cents, 2000);
    assert.equal("recordId" in (calls[0] ?? {}), false);
    // events that map to no stripe_* row write nothing
    assert.equal(await enqueueStripeAnalytics(enqueue as never, IDS, ev("payment_intent.created", "evt_none", {})), undefined);
    assert.equal(calls.length, 1);
  });

  it("uuid is RFC 4122 v5 (test vector: DNS namespace, example.com)", async () => {
    assert.equal(await uuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "example.com"), "cfbff0d1-9375-5685-968c-48ce8b15ae17");
  });
});

describe("webhook makes no direct analytics send (Ash, 30 Dec: outbox only)", () => {
  it("handles an invoice.paid with no PostHog request and no token", async () => {
    const service = await createService({ ...PAID_VARS });
    let called = 0;
    service.setExternalFetch(() => {
      called++;
      return new Response("{}");
    });
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const body = JSON.stringify({ id: "evt_ph3", object: "event", type: "invoice.paid", created, data: { object: invoice() } });
    const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
    assert.equal(response.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(called, 0);
  });
});
