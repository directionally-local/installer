import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { DL, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { campaignFromMetadata, campaignMetadata, campaignTotals } from "../src/web-signup.js";
import { planCheckoutParams } from "../src/stripe.js";
import { adminCookie } from "./admin-web.js";

/**
 * Link campaigns through to the money (ENG-81): dl.new's first-touch campaign on a plan Checkout
 * is metadata on the Session and its subscription, counts as `checkout_started`, and Stripe's
 * webhook counts the card trial or the first real payment as `paid`, once per subscription.
 */

const X = { source: "x", medium: "launch", campaign: "sina", ref: "t.co" };

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS, ...vars }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

async function checkout(service: Service, body: Record<string, unknown>): Promise<{ sessionId: string; trial: boolean }> {
  const response = await service.request("POST", "/web/checkout/plan", { body, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { sessionId: string; trial: boolean };
}

async function totals(service: Service) {
  return campaignTotals(await service.directory().campaignRows());
}

describe("link campaigns at Checkout", () => {
  it("round-trips a campaign through metadata, and never lets it replace product or plan", () => {
    assert.deepEqual(campaignMetadata(X), { campaign: "sina", utm_source: "x", utm_medium: "launch", utm_ref: "t.co" });
    assert.deepEqual(campaignFromMetadata(campaignMetadata(X)), X);
    assert.deepEqual(campaignFromMetadata({ campaign: "joe", product: "plan" }), { source: "", medium: "", campaign: "joe", ref: "" });
    assert.equal(campaignFromMetadata({ product: "plan", plan: "starter" }), undefined);
    assert.equal(campaignFromMetadata({ campaign: "free form words" }), undefined);
    const params = planCheckoutParams({ plan: "starter", price: "price_x", successUrl: "https://dl.new/account", cancelUrl: "https://dl.new/", attribution: { product: "evil", plan: "max", campaign: "sina" } }) as any;
    assert.deepEqual(params.metadata, { campaign: "sina", product: "plan", plan: "starter" });
    assert.deepEqual(params.subscription_data.metadata, params.metadata);
    // USD is what dl.new/pricing quotes: Adaptive Pricing must not switch to the visitor's currency.
    for (const plan of ["lite", "starter", "plus"]) {
      const planParams = planCheckoutParams({ plan, price: "price_x", successUrl: "https://dl.new/account", cancelUrl: "https://dl.new/" }) as any;
      assert.deepEqual(planParams.adaptive_pricing, { enabled: false }, plan);
    }
  });

  it("tags the Checkout and counts checkout started, then paid once per subscription", async () => {
    const { service, stripe } = await world({ CARD_TRIAL: "false" });
    const plain = await checkout(service, { plan: "plus" });
    const { sessionId, trial } = await checkout(service, { plan: "plus", campaign: X });
    assert.equal(trial, false);
    const form = stripe.sessions.get(sessionId)!.form;
    assert.equal(form.get("metadata[campaign]"), "sina");
    assert.equal(form.get("metadata[utm_source]"), "x");
    assert.equal(form.get("metadata[utm_medium]"), "launch");
    assert.equal(form.get("subscription_data[metadata][campaign]"), "sina");
    // Same price and plan as without a campaign: attribution only.
    const plainForm = stripe.sessions.get(plain.sessionId)!.form;
    for (const key of ["line_items[0][price]", "metadata[product]", "metadata[plan]", "allow_promotion_codes", "success_url", "cancel_url"]) assert.equal(form.get(key), plainForm.get(key), key);
    assert.equal(plainForm.get("metadata[campaign]"), null);
    assert.deepEqual(await totals(service), [{ ...X, visited: 0, install_click: 0, signup_started: 0, signed_in: 0, signed_up: 0, checkout_started: 1, trial_started: 0, paid: 0 }]);

    const session = stripe.pay(sessionId);
    const object = stripe.sessionObject(session, false);
    assert.equal((await webhook(service, "checkout.session.completed", object)).status, 200);
    // Stripe retries, and the first invoice is the same payment: still one.
    assert.equal((await webhook(service, "checkout.session.completed", object)).status, 200);
    await webhook(service, "invoice.paid", { id: "in_first_x", customer: session.customer, billing_reason: "subscription_create", amount_paid: 2000, total: 2000, subscription: session.subscription, lines: { data: [{ price: { id: session.price }, period: { end: Math.floor(service.clock.now / 1000) + 30 * 86_400 } }] } });
    // An untagged payment counts nowhere.
    const other = stripe.pay(plain.sessionId);
    await webhook(service, "checkout.session.completed", stripe.sessionObject(other, false));
    const after = await totals(service);
    assert.equal(after.length, 1);
    assert.equal(after[0]!.checkout_started, 1);
    assert.equal(after[0]!.paid, 1);

    // In /v1/admin/metrics (the stats feed's source), tags and counts only.
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const metrics = (await (await service.request("GET", "/v1/admin/metrics", { headers: { cookie: await adminCookie(service) } })).json()) as { campaigns: { totals: Array<Record<string, unknown>> } };
    assert.deepEqual(metrics.campaigns.totals, after);
    assert.ok(!JSON.stringify(metrics.campaigns).includes("payer@"));
  });

  it("counts a card trial as trial started, and its first real charge as paid", async () => {
    const { service, stripe } = await world();
    const { sessionId, trial } = await checkout(service, { plan: "starter", campaign: X });
    assert.equal(trial, true);
    assert.equal(stripe.sessions.get(sessionId)!.form.get("subscription_data[metadata][utm_source]"), "x");
    const session = stripe.startTrial(sessionId);
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false));
    let row = (await totals(service))[0]!;
    assert.equal(row.trial_started, 1);
    assert.equal(row.paid, 0);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    // The trial's $0 invoice isn't a payment.
    await webhook(service, "invoice.paid", { id: "in_trial_0", customer: subscription.customer, billing_reason: "subscription_create", amount_paid: 0, total: 0, subscription: subscription.id, lines: { data: [{ price: { id: subscription.price }, period: { end: subscription.trial_end } }] } });
    assert.equal((await totals(service))[0]!.paid, 0);
    const charge = { id: "in_first_real", customer: subscription.customer, billing_reason: "subscription_cycle", amount_paid: 700, total: 700, subscription: subscription.id, lines: { data: [{ price: { id: subscription.price }, period: { end: Math.floor(service.clock.now / 1000) + 30 * 86_400 } }] } };
    await webhook(service, "invoice.paid", charge);
    // A renewal later is not a new paid customer.
    await webhook(service, "invoice.paid", { ...charge, id: "in_renewal" });
    row = (await totals(service))[0]!;
    assert.equal(row.trial_started, 1);
    assert.equal(row.paid, 1);
  });

  it("keeps an older page's free-form campaign string as metadata, uncounted, and leaves junk tags out", async () => {
    const { service, stripe } = await world();
    const legacy = await checkout(service, { plan: "starter", campaign: "Old Page Text" });
    assert.equal(stripe.sessions.get(legacy.sessionId)!.form.get("metadata[campaign]"), "Old Page Text");
    const junk = await checkout(service, { plan: "starter", campaign: { campaign: "<script>" } });
    assert.equal(stripe.sessions.get(junk.sessionId)!.form.get("metadata[campaign]"), null);
    assert.deepEqual(await totals(service), []);
  });
});
