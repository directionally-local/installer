import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { PAID_VARS, PRICES, WEBHOOK_SECRET } from "./paid-fixtures.js";
import type { StripeEvent } from "../src/stripe.js";

// After the harness: the module reaches app.ts, which needs its cloudflare: stubs.
const { growthPayment, growthPaymentText, growthRefundText } = await import("../src/growth-payments.js");

/**
 * #growth posts on every real dl.new payment: new subscriptions, renewals, plan changes and
 * top-ups. One post per Stripe event id, never a customer's email or name, and a failure never
 * fails the billing webhook.
 */

const GROWTH = "https://hooks.slack.com/services/T000/B000/growth";

async function world(vars: Record<string, string> = {}) {
  return createService({ ...PAID_VARS, GROWTH_WEBHOOK_URL: GROWTH, ...vars });
}

/** POSTs a signed Stripe event. */
async function send(service: Service, type: string, object: Record<string, unknown>, id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const { signatureHeader } = await import("../src/stripe.js");
  const created = Math.floor(service.clock.now / 1000);
  const body = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function growthPosts(service: Service): string[] {
  return service.calls.webhooks.filter((call) => call.url === GROWTH).map((call) => String(call.body.text ?? ""));
}

/** A dl.new Plus invoice; override any field. */
function invoice(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "in_1",
    customer: "cus_1",
    currency: "usd",
    amount_paid: 2000,
    total: 2000,
    billing_reason: "subscription_cycle",
    lines: { data: [{ price: { id: PRICES.plus } }] },
    parent: { subscription_details: { subscription: "sub_1", metadata: {} } },
    ...extra,
  };
}

describe("growth payment notices", () => {
  it("posts a renewal", async () => {
    const service = await world();
    const result = await send(service, "invoice.paid", invoice({ billing_reason: "subscription_cycle" }), "evt_renew");
    assert.equal(result.status, 200);
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    assert.match(text, /Renewal/);
    assert.match(text, /dl\.new Plus/);
    assert.match(text, /\$20/);
    assert.ok(text.includes("<@U0CN6QB1P8Q>"), text);
  });

  it("posts a new subscription and says when it charged less than list", async () => {
    const service = await world();
    await send(service, "invoice.paid", invoice({ billing_reason: "subscription_create", amount_paid: 1000, total: 1000 }), "evt_new");
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    assert.match(text, /New subscription/);
    assert.match(text, /\$10 first month/);
    assert.match(text, /List price \$20\/month/);
  });

  it("posts a plan change", async () => {
    const service = await world();
    await send(service, "invoice.paid", invoice({ billing_reason: "subscription_update", amount_paid: 1000, total: 1000 }), "evt_change");
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    assert.match(text, /Plan change/);
    assert.match(text, /dl\.new Plus/);
  });

  it("posts a Fast plan renewal", async () => {
    const service = await world();
    await send(service, "invoice.paid", invoice({ billing_reason: "subscription_cycle", amount_paid: 2000, total: 2000, lines: { data: [{ price: { id: PRICES.fast20 } }] } }), "evt_fast");
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    assert.match(text, /Renewal/);
    assert.match(text, /Ultra Fast \$20/);
  });

  it("reports pre-tax money, so tax is not mistaken for a discount", async () => {
    const service = await world();
    await send(service, "invoice.paid", invoice({ billing_reason: "subscription_cycle", amount_paid: 2400, total: 2400, tax: 400 }), "evt_tax");
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    assert.match(text, /\$20/);
    assert.ok(!text.includes("List price"), text);
  });

  it("posts a paid top-up", async () => {
    const service = await world();
    await send(service, "checkout.session.completed", { id: "cs_topup", payment_status: "paid", currency: "usd", amount_subtotal: 1000, amount_total: 1000, metadata: { product: "topup" } }, "evt_topup");
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    assert.match(text, /Top-up/);
    assert.ok(text.includes("<@U0CN6QB1P8Q>"), text);
  });

  it("does not post a top-up with no amount", async () => {
    const service = await world();
    const result = await send(service, "checkout.session.completed", { id: "cs_empty", payment_status: "paid", currency: "usd", metadata: { product: "topup" } }, "evt_topup_empty");
    assert.equal(result.status, 200);
    assert.deepEqual(growthPosts(service), []);
  });

  it("does not post a $0 trial-create invoice", async () => {
    const service = await world();
    const result = await send(service, "invoice.paid", invoice({ billing_reason: "subscription_create", amount_paid: 0, total: 0 }), "evt_zero");
    assert.equal(result.status, 200);
    assert.deepEqual(growthPosts(service), []);
  });

  it("posts once when the same event id is delivered twice", async () => {
    const service = await world();
    const object = invoice({ billing_reason: "subscription_cycle" });
    await send(service, "invoice.paid", object, "evt_twice");
    const second = await send(service, "invoice.paid", object, "evt_twice");
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(growthPosts(service).length, 1);
  });

  it("does nothing without GROWTH_WEBHOOK_URL and still acknowledges the webhook", async () => {
    const service = await createService({ ...PAID_VARS });
    const result = await send(service, "invoice.paid", invoice({ billing_reason: "subscription_cycle" }), "evt_nosecret");
    assert.equal(result.status, 200);
    assert.equal(result.body.received, true);
    assert.deepEqual(growthPosts(service), []);
  });

  it("never includes the customer's email or name", async () => {
    const service = await world();
    const object = invoice({ billing_reason: "subscription_cycle", customer_email: "pat@example.com", customer_details: { email: "pat@example.com", name: "Pat Example" } });
    await send(service, "invoice.paid", object, "evt_privacy");
    const [text] = growthPosts(service);
    assert.ok(text, "no growth post");
    // The only @ is the #growth mention; never the customer's address.
    assert.ok(!text.replace("<@U0CN6QB1P8Q>", "").includes("@"), text);
    assert.ok(!text.includes("pat@example.com"), text);
    assert.ok(!text.includes("Pat Example"), text);
    assert.ok(!text.includes("cus_"), text);
  });
});

describe("growth payment text (pure)", () => {
  const event = (type: string, object: Record<string, unknown>): StripeEvent => ({ id: `evt_${type}`, type, created: 1_800_000_000, data: { object } });
  const text = (object: Record<string, unknown>, type = "invoice.paid"): string => {
    const notice = growthPayment(event(type, object), PRICES);
    assert.ok(notice, "not a growth payment");
    return growthPaymentText(notice);
  };

  it("formats the five cases exactly", () => {
    assert.equal(text(invoice({ billing_reason: "subscription_create" })), "New subscription — dl.new Plus ($20)\ncc <@U0CN6QB1P8Q>");
    assert.equal(text(invoice({ billing_reason: "subscription_create", amount_paid: 1000, total: 1000 })), "New subscription — dl.new Plus ($10 first month)\nList price $20/month.\ncc <@U0CN6QB1P8Q>");
    assert.equal(text(invoice({ billing_reason: "subscription_cycle" })), "Renewal — dl.new Plus ($20)\ncc <@U0CN6QB1P8Q>");
    assert.equal(text(invoice({ billing_reason: "subscription_update", amount_paid: 1000, total: 1000 })), "Plan change — dl.new Plus ($10 charged)\nList price $20/month.\ncc <@U0CN6QB1P8Q>");
    assert.equal(text({ id: "cs_t", payment_status: "paid", currency: "usd", amount_subtotal: 1000, amount_total: 1000, metadata: { product: "topup" } }, "checkout.session.completed"), "Top-up — $10\ncc <@U0CN6QB1P8Q>");
  });

  it("never posts a plan Checkout: its first invoice does", () => {
    assert.equal(growthPayment(event("checkout.session.completed", { metadata: { product: "plan", plan: "plus" }, payment_status: "paid", amount_total: 2000 }), PRICES), undefined);
  });

  it("a refund is never a payment notice, so it can never reach a payment total (ENG-560)", () => {
    // Stripe's refund events say nothing about a purchase: they must not become a GrowthPayment row.
    assert.equal(growthPayment(event("charge.refunded", { id: "ch_1", amount: 700, amount_refunded: 700, refunded: true }), PRICES), undefined);
    assert.equal(growthPayment(event("refund.created", { id: "re_1", amount: 700, charge: "ch_1" }), PRICES), undefined);
  });
});

describe("growth refund notices (ENG-560)", () => {
  it("says Refund, the amount, the reason, and plainly that it is not revenue", () => {
    const text = growthRefundText({ reason: "duplicate", amountCents: 700, currency: "usd" });
    assert.equal(text, "Refund — $7 (duplicate)\nMoney out, not revenue.\ncc <@U0CN6QB1P8Q>");
    assert.ok(!/New subscription|Renewal|Plan change|Top-up/.test(text), text);
    assert.ok(!text.replace("<@U0CN6QB1P8Q>", "").includes("@"), "only the Valerie mention is an @");
  });

  it("has no amount when Stripe returned none", () => {
    assert.equal(growthRefundText({ reason: "orphan", amountCents: null, currency: "usd" }), "Refund — orphan\nMoney out, not revenue.\ncc <@U0CN6QB1P8Q>");
  });
});
