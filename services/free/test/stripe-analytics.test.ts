import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { PAID_VARS, PRICES, WEBHOOK_SECRET } from "./paid-fixtures.js";
import type { StripeEvent } from "../src/stripe.js";

// After the harness: the module reaches app.ts, which needs its cloudflare: stubs.
const { stripeEvent, uuidV5, POSTHOG_BATCH_URL } = await import("../src/stripe-analytics.js");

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

  it("uuid is RFC 4122 v5 (test vector: DNS namespace, example.com)", async () => {
    assert.equal(await uuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "example.com"), "cfbff0d1-9375-5685-968c-48ce8b15ae17");
  });
});

async function world() {
  return createService({ ...PAID_VARS, POSTHOG_INGESTION_TOKEN: TOKEN });
}

async function post(service: Service, type: string, object: Record<string, unknown>, id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const { signatureHeader } = await import("../src/stripe.js");
  const created = Math.floor(service.clock.now / 1000);
  const body = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("webhook -> PostHog stripe_* events", () => {
  it("sends an invoice.paid batch to PostHog in the background, once per event id", async () => {
    const service = await world();
    const batches: Array<{ url: string; body: Record<string, any> }> = [];
    service.setExternalFetch((url, init) => {
      batches.push({ url, body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 200 });
    });
    const result = await post(service, "invoice.paid", invoice(), "evt_ph1");
    assert.equal(result.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.url, POSTHOG_BATCH_URL);
    assert.equal(batches[0]!.body.api_key, TOKEN);
    assert.equal(batches[0]!.body.batch[0].event, "stripe_invoice_paid");
    assert.equal(batches[0]!.body.batch[0].distinct_id, "acct_abc");
    // Retry of the same event id: duplicate, no second batch.
    const again = await post(service, "invoice.paid", invoice(), "evt_ph1");
    assert.equal(again.body.duplicate, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(batches.length, 1);
  });

  it("a PostHog failure never fails the webhook", async () => {
    const service = await world();
    service.setExternalFetch(() => {
      throw new Error("posthog down");
    });
    const result = await post(service, "invoice.paid", invoice(), "evt_ph2");
    assert.equal(result.status, 200);
  });

  it("without the ingestion token nothing is sent", async () => {
    const service = await createService({ ...PAID_VARS });
    let called = 0;
    service.setExternalFetch(() => {
      called++;
      return new Response("{}");
    });
    const result = await post(service, "invoice.paid", invoice(), "evt_ph3");
    assert.equal(result.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(called, 0);
  });
});
