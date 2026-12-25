import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { blocklistView, CHECKOUT_BLOCK_MS, CHECKOUT_FAIL_LIMIT, CHECKOUT_FAIL_WINDOW_MS, checkoutFailKeys } from "../src/checkout-blocklist.js";

/**
 * ENG-1135: a signed-out buyer (email or Stripe customer) with 3 failed first payments in 1h can't
 * open a new Checkout for 24h. Signed-in paying accounts are never refused. No Stripe call is made
 * for a refused Checkout.
 */

const HOUR = 60 * 60 * 1000;
const VID = "visitor-0000-1234";

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

/** A failed first payment webhook for a signed-out Checkout: an incomplete subscription's invoice. */
async function failedPayment(service: Service, input: { customer: string; subscription: string; email?: string; status?: string; vid?: string }): Promise<void> {
  const res = await webhook(service, "invoice.payment_failed", {
    id: `in_${Math.random().toString(36).slice(2)}`,
    customer: input.customer,
    subscription: { id: input.subscription, status: input.status ?? "incomplete" },
    ...(input.email ? { customer_email: input.email } : {}),
    parent: { subscription_details: { subscription: input.subscription, metadata: { product: "plan", plan: "plus", ...(input.email ? { checkout_email: input.email } : {}), visitor_id: input.vid ?? VID } } },
    lines: { data: [{ price: { id: PRICES.plus }, amount: 2000 }] },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

/** Starts a signed-out Checkout and returns the status, body and the Stripe calls it made. */
async function startCheckout(service: Service, stripe: FakeStripe, body: Record<string, unknown>, options: { ip?: string; headers?: Record<string, string> } = {}) {
  let calls = 0;
  let checkouts = 0;
  const original = stripe.handle.bind(stripe);
  stripe.handle = (path, form, method) => {
    calls += 1;
    if (method === "POST" && path === "/v1/checkout/sessions") checkouts += 1;
    return original(path, form, method);
  };
  const response = await service.request("POST", "/web/checkout/plan", { body, headers: { ...DL, ...options.headers }, ...(options.ip ? { ip: options.ip } : {}) });
  stripe.handle = original;
  return { status: response.status, body: (await response.json()) as any, calls, checkouts };
}

describe("ENG-1135: Checkout block after failed payments", () => {
  it("refuses a signed-out Checkout after 3 failed payments in an hour, with a clear message and no Stripe call", async () => {
    const { service, stripe } = await world();
    const email = "tester@example.com";
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT - 1; i++) await failedPayment(service, { customer: "cus_Tester000001", subscription: "sub_Tester000001", email });
    // Two failures: still allowed (Stripe is asked for a Checkout).
    const before = await startCheckout(service, stripe, { plan: "plus", email, visitorId: VID });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.checkouts, 1);

    // The third failure in the hour trips the block.
    await failedPayment(service, { customer: "cus_Tester000001", subscription: "sub_Tester000001", email });
    const refused = await startCheckout(service, stripe, { plan: "plus", email, visitorId: VID });
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error.code, "checkout_blocked");
    assert.match(refused.body.error.message, /Too many failed payments/);
    assert.match(refused.body.error.message, /sign in/);
    assert.ok(refused.body.error.retryAfter > 23 * 3600 && refused.body.error.retryAfter <= 24 * 3600, `retryAfter ${refused.body.error.retryAfter}`);
    assert.equal(refused.calls, 0, "no Stripe call for a refused Checkout");

    // The block is per email / visitor id: a different buyer is unaffected.
    const other = await startCheckout(service, stripe, { plan: "plus", email: "someone@example.com", visitorId: "visitor-9999-zzzz" });
    assert.equal(other.status, 200);
    // The same visitor id with another email is refused too.
    const sameVisitor = await startCheckout(service, stripe, { plan: "starter", email: "fresh@example.com", visitorId: VID });
    assert.equal(sameVisitor.status, 429);
    assert.equal(sameVisitor.calls, 0);

    // After 24h the block lifts.
    service.clock.now += CHECKOUT_BLOCK_MS + 1000;
    const after = await startCheckout(service, stripe, { plan: "plus", email, visitorId: VID });
    assert.equal(after.status, 200);
    assert.equal(after.checkouts, 1);

    // After the block lifts, the failed payments are the past: one more failure does not re-block.
    await failedPayment(service, { customer: "cus_Tester000001", subscription: "sub_Tester000001", email });
    assert.equal((await startCheckout(service, stripe, { plan: "plus", email, visitorId: VID })).status, 200);

    // The admin view lists a block while it is on.
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) await failedPayment(service, { customer: "cus_Tester000002", subscription: "sub_Tester000002", vid: "visitor-2222-aaaa" });
    const listed = (await (await service.request("GET", "/admin/paid/checkout-blocklist", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    // One entry per key (the Stripe customer and the visitor id).
    assert.deepEqual(listed.blocked.map((row: any) => row.key).sort(), ["checkout-customer:cus_Tester000002", "checkout-visitor:visitor-2222-aaaa"]);
    assert.ok(listed.blocked.every((row: any) => row.secondsLeft > 23 * 3600), "about a day left");
    assert.deepEqual(blocklistView([{ key: "k", blockedUntil: 1000 }], 2000), { blocked: [] });
  });

  it("fails older than an hour don't count: two in one hour, then one after the window is not a block", async () => {
    const { service, stripe } = await world();
    const email = "slow@example.com";
    await failedPayment(service, { customer: "cus_Slow00000001", subscription: "sub_Slow00000001", email });
    await failedPayment(service, { customer: "cus_Slow00000001", subscription: "sub_Slow00000001", email });
    service.clock.now += CHECKOUT_FAIL_WINDOW_MS + 1000;
    await failedPayment(service, { customer: "cus_Slow00000001", subscription: "sub_Slow00000001", email });
    const started = await startCheckout(service, stripe, { plan: "starter", email, visitorId: VID });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });

  it("a renewal failure on an active subscription never counts", async () => {
    const { service, stripe } = await world();
    const email = "paying@example.com";
    for (let i = 0; i < 5; i++) await failedPayment(service, { customer: "cus_Paying000001", subscription: "sub_Paying000001", email, status: "past_due" });
    const started = await startCheckout(service, stripe, { plan: "starter", email, visitorId: VID });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });

  it("a 3DS first payment (invoice.payment_action_required on an incomplete subscription) counts, and an unreadable status doesn't", async () => {
    const { service, stripe } = await world();
    const email = "3ds@example.com";
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) {
      const res = await webhook(service, "invoice.payment_action_required", {
        id: `in_3ds_${i}`,
        customer: "cus_ThreeD0000001",
        parent: { subscription_details: { subscription: "sub_ThreeD0000001", metadata: { product: "plan", plan: "plus", checkout_email: email } } },
        lines: { data: [{ price: { id: PRICES.plus }, amount: 2000 }] },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      // The fake has no such subscription: the status lookup 404s, so nothing counts here.
    }
    assert.equal((await startCheckout(service, stripe, { plan: "plus", email, visitorId: VID })).status, 200, "unreadable subscription status never counts");
    // With the subscription object on the event (status incomplete), the event counts.
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) {
      const res = await webhook(service, "invoice.payment_action_required", {
        id: `in_3ds_ok_${i}`,
        customer: "cus_ThreeD0000002",
        subscription: { id: "sub_ThreeD0000002", status: "incomplete" },
        parent: { subscription_details: { subscription: "sub_ThreeD0000002", metadata: { product: "plan", plan: "plus", checkout_email: "3ds2@example.com" } } },
        lines: { data: [{ price: { id: PRICES.plus }, amount: 2000 }] },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const refused = await startCheckout(service, stripe, { plan: "plus", email: "3ds2@example.com", visitorId: VID });
    assert.equal(refused.status, 429);
    assert.equal(refused.calls, 0);
  });

  it("signed-in paying accounts are never refused: a second plan Checkout still opens", async () => {
    const { service, stripe } = await world();
    const email = "multi@example.com";
    const session = await buy(service, stripe, "starter", email);
    const signedIn = await emailSignIn(service, email, session.id);
    // Three failed payments tied to the same email / visitor id (e.g. a shared browser).
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) await failedPayment(service, { customer: "cus_Multi0000001", subscription: "sub_Multi0000001", email });
    // Signed-out is refused...
    const anon = await startCheckout(service, stripe, { plan: "plus", email, visitorId: VID });
    assert.equal(anon.status, 429);
    // ...the signed-in account on another plan is not (ENG-753 second subscription).
    const response = await service.request("POST", "/web/checkout/plan", { token: signedIn.token, body: { plan: "plus", email, visitorId: VID }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match((await response.json() as any).url, /^https:\/\/checkout\.stripe\.com\//);
  });

  it("a real dl.new checkout sends no email or visitorId in the body: the dl_vid cookie from a dl.new Origin is the key, and rotating IPs does not get around it", async () => {
    const { service, stripe } = await world();
    // The page's fetch (api.js): body {plan}, no email, no visitorId; the dl_vid cookie only rides
    // along when the Origin is dl.new's (same guard as the session cookie).
    const headers = { origin: "https://dl.new", cookie: `dl_vid=${VID}` };
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) await failedPayment(service, { customer: "cus_Rotate000001", subscription: "sub_Rotate000001", vid: VID });
    // Rotating to a fresh IP each attempt: the per-network limit (20/h) never trips.
    const refused = await startCheckout(service, stripe, { plan: "plus" }, { ip: "198.51.100.201", headers });
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error.code, "checkout_blocked");
    assert.equal(refused.calls, 0);
    const refusedElsewhere = await startCheckout(service, stripe, { plan: "starter" }, { ip: "198.51.100.202", headers });
    assert.equal(refusedElsewhere.status, 429);
    // Without the Origin the cookie is ignored (a foreign page can't run up or lift a block).
    const noOriginResponse = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: { cookie: `dl_vid=${VID}` }, ip: "198.51.100.203" });
    assert.equal(noOriginResponse.status, 200, await noOriginResponse.clone().text());
  });

  it("keys: a failed payment counts under its customer, email and visitor id; a new Checkout checks email and visitor id", () => {
    assert.deepEqual(checkoutFailKeys({ customerId: "cus_Abcdef123456", email: "A@B.co", visitorId: VID }), {
      fail: ["checkout-customer:cus_Abcdef123456", "checkout-email:a@b.co", `checkout-visitor:${VID}`],
      start: ["checkout-email:a@b.co", `checkout-visitor:${VID}`],
    });
    assert.deepEqual(checkoutFailKeys({ email: "not an email" }), { fail: [], start: [] });
  });
});
