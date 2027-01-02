import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, FakeStripe, PAID_VARS, PRICES, WEBHOOK_SECRET, emailSignIn, freshCheckoutIp } from "./paid-fixtures.js";
import type { StripeEvent } from "../src/stripe.js";

// After the harness: the module reaches app.ts, which needs its cloudflare: stubs.
const { stripeEvent, stripeStartedFromCheckout, stripeAnalyticsEvents, uuidV5, stripeAnalyticsEventUuid, stripeAnalyticsUuid, enqueueStripeAnalytics, buildStripeIdentify } = await import("../src/stripe-analytics.js");

/** ENG-1228: stripe_* analytics events, ids only. No email, name, address or card data. */

const TOKEN = "phc_test_ingestion_token";
const IDS = { prices: PRICES as Record<string, string>, accountId: "acct_abc" };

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
    assert.equal(a.properties.account_type, undefined);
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

  it("ENG-1294: a subscription Checkout also starts a subscription, keyed per subscription; payment/top-up checkouts do not", async () => {
    const session = (extra: Record<string, unknown> = {}) => ({
      id: "cs_sub",
      object: "checkout.session",
      mode: "subscription",
      status: "complete",
      payment_status: "paid",
      customer: "cus_1",
      subscription: "sub_42",
      currency: "usd",
      amount_total: 2000,
      metadata: { product: "plan", plan: "plus" },
      ...extra,
    });
    const started = await stripeStartedFromCheckout(IDS, ev("checkout.session.completed", "evt_chk_sub", session()));
    assert.ok(started);
    assert.equal(started.event, "stripe_subscription_started");
    // Deterministic per subscription: the same rule the backfill used for historical subs
    // (pinned literally, not through the helper), so a retry or any second checkout event for the
    // same subscription is one row. If the endpoint ever delivers customer.subscription.created,
    // its started row carries the same uuid.
    assert.equal(started.uuid, await uuidV5("6f1c2a4e-9b7d-4e3a-8c51-0d2f7a9b6e14", "stripe:sub_42:stripe_subscription_started"));
    const fromSubEvent = await stripeEvent(IDS, ev("customer.subscription.created", "evt_sub_created", { id: "sub_42", customer: "cus_1", currency: "usd", status: "active", items: { data: [{ price: { id: PRICES.plus } }] } }));
    assert.equal(fromSubEvent?.event, "stripe_subscription_started");
    assert.equal(fromSubEvent?.uuid, started.uuid);
    assert.equal(started.distinctId, "acct_abc");
    assert.equal(started.timestamp, new Date(1796544000 * 1000).toISOString());
    assert.equal(started.properties.stripe_customer, "cus_1");
    assert.equal(started.properties.stripe_subscription, "sub_42");
    assert.equal(started.properties.plan, "plus");
    assert.equal(started.properties.interval, "month");
    assert.equal(started.properties.currency, "usd");
    assert.equal(started.properties.status, null);
    // A second delivery of the same subscription under another event id: same uuid, one row.
    const again = await stripeStartedFromCheckout(IDS, ev("checkout.session.completed", "evt_chk_sub_retry", session()));
    assert.equal(again?.uuid, started.uuid);
    assert.equal(again?.properties.account_unresolved, undefined);
    // No account: distinct_id stripe:<cus> + account_unresolved=true, the row still written.
    const unresolved = await stripeStartedFromCheckout({ prices: PRICES as Record<string, string> }, ev("checkout.session.completed", "evt_chk_2", session({ customer: "cus_2", subscription: "sub_43" })));
    assert.equal(unresolved?.distinctId, "stripe:cus_2");
    assert.equal(unresolved?.properties.account_unresolved, true);
    // Not a subscription checkout: payment mode, missing subscription id, or a top-up.
    assert.equal(await stripeStartedFromCheckout(IDS, ev("checkout.session.completed", "evt_chk_pay", session({ mode: "payment", subscription: null }))), undefined);
    assert.equal(await stripeStartedFromCheckout(IDS, ev("checkout.session.completed", "evt_chk_nosub", session({ subscription: null }))), undefined);
    assert.equal(await stripeStartedFromCheckout(IDS, ev("checkout.session.completed", "evt_chk_topup", session({ metadata: { product: "topup_pack", pack: "ds-1b" } }))), undefined);
    // Only checkout.session.completed starts it (async_payment_succeeded carries the same sub).
    assert.equal(await stripeStartedFromCheckout(IDS, ev("checkout.session.async_payment_succeeded", "evt_chk_async", session())), undefined);
    // The event yields two rows: the checkout row and the started row.
    const rows = await stripeAnalyticsEvents(IDS, ev("checkout.session.completed", "evt_chk_two", session()));
    assert.deepEqual(rows.map((r) => r.event), ["stripe_checkout_completed", "stripe_subscription_started"]);
    assert.equal(rows[0]!.uuid, await stripeAnalyticsEventUuid("evt_chk_two"));
    assert.equal(rows[1]!.uuid, started.uuid);
    // No PII: customer email/name/address on the session never reach the started row.
    const leaky = await stripeStartedFromCheckout(IDS, ev("checkout.session.completed", "evt_chk_leak", session({ customer_email: "leak@example.com", customer_name: "Leak Person", customer_details: { email: "leak@example.com", name: "Leak Person", address: { line1: "1 Leak Street" } } })));
    const text = JSON.stringify(leaky);
    for (const forbidden of ["leak@example.com", "Leak Person", "Leak Street"]) assert.ok(!text.includes(forbidden), `leaked ${forbidden}`);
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
    const started = await stripeEvent(IDS, ev("customer.subscription.created", "evt_s1", sub));
    assert.equal(started?.event, "stripe_subscription_started");
    // ENG-1249: subscription events carry the subscription id so the churn views can join them.
    assert.equal(started?.properties.stripe_subscription, "sub_9");
    const changed = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s2", { ...sub, items: { data: [{ price: { id: PRICES.max } }] } }, { items: { data: [{ price: { id: PRICES.plus } }] } }));
    assert.equal(changed?.event, "stripe_subscription_changed");
    assert.equal(changed?.properties.from_plan, "plus");
    assert.equal(changed?.properties.to_plan, "max");
    const scheduled = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s3", { ...sub, cancel_at_period_end: true, cancel_at: 1799136000 }, { cancel_at_period_end: false }));
    assert.equal(scheduled?.event, "stripe_subscription_cancel_scheduled");
    assert.equal(scheduled?.properties.cancel_at, 1799136000);
    assert.equal(await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s4", { ...sub, status: "active" }, {})), undefined);
    // Amos, 1 Jan: the 12:27Z Starter cancel arrived with previous_attributes.cancel_at: null (key
    // present, null) because the sub never had a cancel_at. That is "previously unset" too.
    const firstCancel = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s6", { ...sub, cancel_at: 1799136000, cancel_at_period_end: true }, { cancel_at: null }));
    assert.equal(firstCancel?.event, "stripe_subscription_cancel_scheduled");
    assert.equal(firstCancel?.properties.cancel_at, 1799136000);
    // cancel_at null in previous AND object.cancel_at null now: nothing to emit.
    assert.equal(await stripeEvent(IDS, ev("customer.subscription.updated", "evt_s7", { ...sub, cancel_at: null }, { cancel_at: null })), undefined);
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

  it("live uuid comes from the Stripe event id: two distinct events on the same object are two rows; a retry is one", async () => {
    // Ash, 1 Jan: a later plan change / cancel-schedule / dispute.closed is its own event row, so
    // the uuid is keyed on the Stripe event id (the same delivery retried collapses to one).
    const first = await stripeEvent(IDS, ev("invoice.paid", "evt_live_1", invoice()));
    const retry = await stripeEvent(IDS, ev("invoice.paid", "evt_live_1", invoice()));
    const other = await stripeEvent(IDS, ev("invoice.paid", "evt_live_2", invoice({ id: "in_2" })));
    assert.equal(first?.uuid, retry?.uuid);
    assert.equal(first?.uuid, await stripeAnalyticsEventUuid("evt_live_1"));
    assert.notEqual(first?.uuid, other?.uuid);
    // Two updates on one subscription (a plan change, then a scheduled cancel) stay distinct.
    const sub = { id: "sub_9", customer: "cus_1", currency: "usd", items: { data: [{ price: { id: PRICES.plus } }] } };
    const changed = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_a", { ...sub, items: { data: [{ price: { id: PRICES.max } }] } }, { items: { data: [{ price: { id: PRICES.plus } }] } }));
    const scheduled = await stripeEvent(IDS, ev("customer.subscription.updated", "evt_b", { ...sub, cancel_at_period_end: true, cancel_at: 1799136000 }, { cancel_at_period_end: false }));
    assert.equal(changed?.event, "stripe_subscription_changed");
    assert.equal(scheduled?.event, "stripe_subscription_cancel_scheduled");
    assert.notEqual(changed?.uuid, scheduled?.uuid);
    // Dispute created and closed are distinct rows too (event id + the dispute_event property).
    const created = await stripeEvent(IDS, ev("charge.dispute.created", "evt_d1", { id: "dp_1", charge: "ch_1", amount: 2000, status: "needs_response" }));
    const closed = await stripeEvent(IDS, ev("charge.dispute.closed", "evt_d2", { id: "dp_1", charge: "ch_1", amount: 2000, status: "lost" }));
    assert.notEqual(created?.uuid, closed?.uuid);
    assert.equal(closed?.properties.dispute_event, "closed");
    // The backfill's object-keyed uuid is a different namespace: it never collides with live rows.
    assert.notEqual(first?.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
  });

  it("refund uses the refund object (its own amount), not the cumulative amount_refunded", async () => {
    const refund = await stripeEvent(IDS, ev("charge.refunded", "evt_r1", { id: "ch_1", customer: "cus_1", currency: "usd", amount_refunded: 5000, refunds: { data: [{ id: "re_1", amount: 2000, reason: "requested_by_customer" }] } }));
    assert.equal(refund?.event, "stripe_refund");
    assert.equal(refund?.properties.amount_cents, 2000);
    assert.equal(refund?.properties.reason, "requested_by_customer");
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
    assert.equal(calls[0]!.uuid, await stripeAnalyticsEventUuid("evt_q"));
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

  it("ENG-1294: a subscription checkout enqueues two rows: checkout_completed, then subscription_started keyed per subscription", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const enqueue = (args: Record<string, unknown>) => {
      calls.push(args);
      return { uuid: String(args.uuid), inserted: true };
    };
    const session = { id: "cs_2", object: "checkout.session", mode: "subscription", customer: "cus_1", subscription: "sub_2", currency: "usd", amount_total: 2000, metadata: { product: "plan", plan: "plus" } };
    const out = await enqueueStripeAnalytics(enqueue as never, IDS, ev("checkout.session.completed", "evt_chk_2", session));
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.event, "stripe_checkout_completed");
    assert.equal(calls[0]!.uuid, await stripeAnalyticsEventUuid("evt_chk_2"));
    assert.equal(calls[1]!.event, "stripe_subscription_started");
    assert.equal(calls[1]!.uuid, await uuidV5("6f1c2a4e-9b7d-4e3a-8c51-0d2f7a9b6e14", "stripe:sub_2:stripe_subscription_started"));
    assert.equal(calls[1]!.distinctId, "acct_abc");
    assert.equal(calls[1]!.tsMs, 1796544000 * 1000);
    assert.equal((calls[1]!.props as Record<string, unknown>).stripe_subscription, "sub_2");
    // The returned result is the first row's (existing callers' contract).
    assert.equal(out?.uuid, calls[0]!.uuid);
    // A second delivery under another event id: the started row keeps its uuid (one row), the
    // checkout row is its own.
    await enqueueStripeAnalytics(enqueue as never, IDS, ev("checkout.session.completed", "evt_chk_3", session));
    assert.equal(calls.length, 4);
    assert.equal(calls[3]!.uuid, calls[1]!.uuid);
    assert.notEqual(calls[2]!.uuid, calls[0]!.uuid);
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

describe("webhook writes one outbox row per live stripe_* event (ENG-1228)", () => {
  it("stripeAnalyticsLive is off by default: the billing event is recorded, no outbox row", async () => {
    const service = await createService({ ...PAID_VARS });
    const dir = service.directory();
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const body = JSON.stringify({ id: "evt_out_dark", object: "event", type: "invoice.paid", created, data: { object: invoice() } });
    const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
    assert.equal(response.status, 200);
    assert.equal(await dir.billingEventSeen("evt_out_dark"), true, "billing event not marked");
    const outbox = dir.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM analytics_outbox WHERE source = 'stripe'").toArray() as Array<{ n: number }>;
    assert.equal(outbox[0]!.n, 0);
  });

  it("an invoice.paid lands one analytics_outbox row with the event-id uuid and the account from the mapping; a retry adds none", async () => {
    const service = await createService({ ...PAID_VARS });
    const dir = service.directory();
    await dir.mapCustomer("cus_1", 42);
    await dir.updateOverrides([{ key: "stripeAnalyticsLive", value: true }], { githubId: 1, login: "omar", now: service.clock.now });
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const body = JSON.stringify({ id: "evt_out_1", object: "event", type: "invoice.paid", created, data: { object: invoice({ parent: { subscription_details: { subscription: "sub_1", metadata: {} } } }) } });
    const headers = { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) };
    const first = await service.request("POST", "/v1/billing/webhook", { body, headers });
    assert.equal(first.status, 200);
    const rows = dir.ctx.storage.sql.exec("SELECT uuid, source, event, distinct_id, ts_ms, props FROM analytics_outbox WHERE source = 'stripe'").toArray() as Array<{ uuid: string; event: string; distinct_id: string; ts_ms: number; props: string }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.event, "stripe_invoice_paid");
    assert.equal(rows[0]!.uuid, await stripeAnalyticsEventUuid("evt_out_1"));
    assert.equal(rows[0]!.distinct_id, "acct_16");
    assert.equal(rows[0]!.ts_ms, created * 1000);
    const props = JSON.parse(rows[0]!.props) as Record<string, unknown>;
    assert.equal(props.amount_cents, 2000);
    assert.equal(props.account_unresolved, undefined);
    // Retried delivery: duplicate, no second row.
    const again = await service.request("POST", "/v1/billing/webhook", { body, headers });
    assert.equal((await again.json() as Record<string, unknown>).duplicate, true);
    const after = dir.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM analytics_outbox WHERE source = 'stripe'").toArray() as Array<{ n: number }>;
    assert.equal(after[0]!.n, 1);
  });

  it("ENG-1294: a payment-mode checkout writes only stripe_checkout_completed; an unmapped customer's subscription checkout writes both rows as stripe:<cus> + account_unresolved", async () => {
    const service = await createService({ ...PAID_VARS });
    const dir = service.directory();
    await dir.updateOverrides([{ key: "stripeAnalyticsLive", value: true }], { githubId: 1, login: "omar", now: service.clock.now });
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const post = async (id: string, object: Record<string, unknown>) => {
      const body = JSON.stringify({ id, object: "event", type: "checkout.session.completed", created, data: { object } });
      const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
      assert.equal(response.status, 200);
    };
    await post("evt_out_pay", { id: "cs_out_pay", object: "checkout.session", mode: "payment", status: "complete", payment_status: "paid", customer: "cus_8", subscription: null, currency: "usd", amount_total: 2000, metadata: { product: "topup_pack", pack: "ds-1b" } });
    let rows = dir.ctx.storage.sql.exec("SELECT event, distinct_id, props FROM analytics_outbox WHERE source = 'stripe' ORDER BY seq").toArray() as Array<{ event: string; distinct_id: string; props: string }>;
    assert.deepEqual(rows.map((r) => r.event), ["stripe_topup_paid"]);
    await post("evt_out_unmapped", { id: "cs_out_unmapped", object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", customer: "cus_9", subscription: "sub_9", currency: "usd", amount_total: 1000, metadata: { product: "plan", plan: "starter" } });
    rows = dir.ctx.storage.sql.exec("SELECT event, distinct_id, props FROM analytics_outbox WHERE source = 'stripe' ORDER BY seq").toArray() as Array<{ event: string; distinct_id: string; props: string }>;
    assert.deepEqual(rows.map((r) => r.event), ["stripe_topup_paid", "stripe_checkout_completed", "stripe_subscription_started"]);
    for (const row of rows.slice(1)) {
      assert.equal(row.distinct_id, "stripe:cus_9");
      assert.equal((JSON.parse(row.props) as Record<string, unknown>).account_unresolved, true);
    }
  });

  it("ENG-1294: an enqueue failure on the second row keeps the first row and never fails the webhook", async () => {
    const service = await createService({ ...PAID_VARS });
    const dir = service.directory();
    await dir.updateOverrides([{ key: "stripeAnalyticsLive", value: true }], { githubId: 1, login: "omar", now: service.clock.now });
    const original = dir.analyticsEnqueue.bind(dir);
    let calls = 0;
    dir.analyticsEnqueue = (args: Parameters<typeof original>[0]) => {
      calls += 1;
      if (calls === 2) throw new Error("outbox down on row 2");
      return original(args);
    };
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const session = { id: "cs_out_half", object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", customer: "cus_10", subscription: "sub_10", currency: "usd", amount_total: 1000, metadata: { product: "plan", plan: "plus" } };
    const body = JSON.stringify({ id: "evt_out_half", object: "event", type: "checkout.session.completed", created, data: { object: session } });
    const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
    assert.equal(response.status, 200);
    dir.analyticsEnqueue = original;
    assert.equal(calls, 2);
    assert.equal(await dir.billingEventSeen("evt_out_half"), true, "billing event not marked");
    const rows = dir.ctx.storage.sql.exec("SELECT event FROM analytics_outbox WHERE source = 'stripe' ORDER BY seq").toArray() as Array<{ event: string }>;
    assert.deepEqual(rows.map((r) => r.event), ["stripe_checkout_completed"]);
  });

  it("ENG-1294: a subscription checkout writes stripe_checkout_completed and stripe_subscription_started; a retry adds none", async () => {
    const service = await createService({ ...PAID_VARS });
    const dir = service.directory();
    await dir.mapCustomer("cus_7", 42);
    await dir.updateOverrides([{ key: "stripeAnalyticsLive", value: true }], { githubId: 1, login: "omar", now: service.clock.now });
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const session = { id: "cs_out_sub", object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", customer: "cus_7", subscription: "sub_7", currency: "usd", amount_total: 1000, metadata: { product: "plan", plan: "plus" } };
    const body = JSON.stringify({ id: "evt_out_sub_1", object: "event", type: "checkout.session.completed", created, data: { object: session } });
    const headers = { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) };
    const first = await service.request("POST", "/v1/billing/webhook", { body, headers });
    assert.equal(first.status, 200);
    const rows = dir.ctx.storage.sql.exec("SELECT uuid, event, distinct_id, ts_ms, props FROM analytics_outbox WHERE source = 'stripe' ORDER BY seq").toArray() as Array<{ uuid: string; event: string; distinct_id: string; ts_ms: number; props: string }>;
    assert.deepEqual(rows.map((r) => r.event), ["stripe_checkout_completed", "stripe_subscription_started"]);
    assert.equal(rows[0]!.uuid, await stripeAnalyticsEventUuid("evt_out_sub_1"));
    assert.equal(rows[1]!.uuid, await uuidV5("6f1c2a4e-9b7d-4e3a-8c51-0d2f7a9b6e14", "stripe:sub_7:stripe_subscription_started"));
    assert.equal(rows[1]!.distinct_id, "acct_16");
    assert.equal(rows[1]!.ts_ms, created * 1000);
    const props = JSON.parse(rows[1]!.props) as Record<string, unknown>;
    assert.equal(props.stripe_subscription, "sub_7");
    assert.equal(props.plan, "plus");
    assert.equal(props.account_unresolved, undefined);
    // Retried delivery: duplicate, no new rows.
    const again = await service.request("POST", "/v1/billing/webhook", { body, headers });
    assert.equal((await again.json() as Record<string, unknown>).duplicate, true);
    const after = dir.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM analytics_outbox WHERE source = 'stripe'").toArray() as Array<{ n: number }>;
    assert.equal(after[0]!.n, 2);
  });

  it("a throwing enqueue never fails the webhook: 2xx and the billing rows are still written", async () => {
    const service = await createService({ ...PAID_VARS });
    const dir = service.directory();
    await dir.updateOverrides([{ key: "stripeAnalyticsLive", value: true }], { githubId: 1, login: "omar", now: service.clock.now });
    const original = dir.analyticsEnqueue.bind(dir);
    dir.analyticsEnqueue = () => {
      throw new Error("outbox down");
    };
    const { signatureHeader } = await import("../src/stripe.js");
    const created = Math.floor(service.clock.now / 1000);
    const body = JSON.stringify({ id: "evt_out_throw", object: "event", type: "invoice.paid", created, data: { object: invoice() } });
    const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
    assert.equal(response.status, 200);
    dir.analyticsEnqueue = original;
    assert.equal(await dir.billingEventSeen("evt_out_throw"), true, "billing event not marked");
    const outbox = dir.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM analytics_outbox WHERE source = 'stripe'").toArray() as Array<{ n: number }>;
    assert.equal(outbox[0]!.n, 0);
  });
});

describe("stripe identity link at Checkout claim (ENG-1228)", () => {
  it("buildStripeIdentify is a deterministic $identify from stripe:<cus> to acct_, ids only", async () => {
    const a = await buildStripeIdentify("cus_1", "acct_abc", 1798870000000);
    const b = await buildStripeIdentify("cus_1", "acct_abc", 1798870000000);
    assert.deepEqual(a, b);
    assert.equal(a.event, "$identify");
    assert.equal(a.distinct_id, "acct_abc");
    assert.equal(a.timestamp, new Date(1798870000000).toISOString());
    assert.equal(a.properties.$anon_distinct_id, "stripe:cus_1");
    assert.equal(a.properties.$geoip_disable, true);
    assert.equal(a.uuid, await uuidV5("6f1c2a4e-9b7d-4e3a-8c51-0d2f7a9b6e14", "stripe-identify:cus_1"));
    const all = JSON.stringify(a).toLowerCase();
    for (const leak of ["@", "login", "email", "name"]) assert.ok(!all.includes(leak), `no ${leak} in the identify`);
  });

  it("a signed-out Checkout claimed onto a new account posts one $identify stitching stripe:<cus> to the account", async () => {
    const service = await createService({ ...PAID_VARS, CARD_TRIAL: "false", PAID_PLANS: "true", DL_ONLY: "false", POSTHOG_TOKEN: "phc_test_token" }, { userEmail: true, email: true });
    service.clock.now = Date.UTC(2027, 0, 2, 10);
    const stripe = new FakeStripe(service);
    const posthog: Array<{ url: string; body: any }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://us.i.posthog.com/")) {
        posthog.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{"status":"Ok"}', { status: 200 });
      }
      return realFetch(url, init);
    }) as typeof fetch;
    try {
      const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: DL, ip: freshCheckoutIp() });
      assert.equal(response.status, 200, await response.clone().text());
      const { sessionId } = (await response.json()) as { sessionId: string };
      const session = stripe.pay(sessionId, "payer@example.com");
      const signedIn = await emailSignIn(service, "payer@example.com", session.id);
      await service.settle();
      const identifies = posthog.filter((p) => p.body.event === "$identify" && String(p.body.properties?.$anon_distinct_id ?? "").startsWith("stripe:cus_"));
      assert.equal(identifies.length, 1, JSON.stringify(posthog.map((p) => p.body.event)));
      const event = identifies[0]!.body;
      assert.equal(identifies[0]!.url, "https://us.i.posthog.com/capture/");
      assert.equal(event.api_key, "phc_test_token");
      assert.equal(event.distinct_id, signedIn.account.accountId);
      assert.equal(event.properties.$anon_distinct_id, `stripe:${session.customer}`);
      assert.equal(event.properties.$geoip_disable, true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
