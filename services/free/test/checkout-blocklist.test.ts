import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { blocklistView, CHECKOUT_BLOCK_MS, CHECKOUT_FAIL_LIMIT, CHECKOUT_FAIL_WINDOW_MS, checkoutFailKeys } from "../src/checkout-blocklist.js";

/**
 * ENG-1135: a signed-out buyer (email or Stripe customer) with 3 failed first payments in 1h can't
 * open a new Checkout for 24h, and the customer's open Checkout session is expired when the block
 * trips (a tester retries cards inside one session). Signed-in paying accounts are never refused.
 * No Stripe call is made for a refused Checkout.
 *
 * The failures arrive as Stripe's payment_intent.payment_failed for a subscription Checkout
 * (description "Subscription creation", the customer, no metadata, no invoice), as they did live
 * in the card-testing wave: 0 invoice.payment_failed events in 48h, 100+ of these.
 */

const HOUR = 60 * 60 * 1000;
const VID = "visitor-0000-1234";
/** The dl.new page's fetch: body {plan}, no email, no visitorId; the dl_vid cookie only rides with a dl.new Origin. */
const PAGE = (vid: string) => ({ origin: "https://dl.new", cookie: `dl_vid=${vid}` });

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

/** A declined card at an open Checkout Session, delivered as Stripe's payment_intent.payment_failed event. */
async function declined(service: Service, stripe: FakeStripe, sessionId: string, overrides: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const pi = { ...stripe.decline(sessionId), ...overrides };
  const res = await webhook(service, "payment_intent.payment_failed", pi);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as Record<string, any>;
}

/** Opens a plan Checkout the way the dl.new page does; returns its session id and the Stripe customer of its first declined card. */
async function openCheckout(service: Service, stripe: FakeStripe, input: { vid?: string; ip?: string; email?: string } = {}): Promise<{ sessionId: string; customer: string }> {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: PAGE(input.vid ?? VID), ip: input.ip ?? "198.51.100.10" });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  const pi = stripe.decline(sessionId, input.email);
  return { sessionId, customer: String(pi.customer) };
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
  it("3 declined cards in one Checkout session block new Checkouts for 24h and expire the open session", async () => {
    const { service, stripe } = await world();
    const { sessionId, customer } = await openCheckout(service, stripe, { email: "tester@example.com" });
    // Two declines: still allowed (a new Checkout is opened — Stripe is asked).
    await declined(service, stripe, sessionId);
    await declined(service, stripe, sessionId);
    const before = await startCheckout(service, stripe, { plan: "plus" }, { headers: PAGE(VID), ip: "198.51.100.11" });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.checkouts, 1);

    // The third decline trips the block and expires the session the tester was retrying in.
    const third = await declined(service, stripe, sessionId);
    assert.equal(third.outcome, "plan_card_testing_blocked");
    assert.deepEqual(stripe.expired, [sessionId]);
    assert.equal(stripe.sessions.get(sessionId)!.status, "expired");
    // After expiry the session can no longer be expired again (an open session only).
    const again = await webhook(service, "payment_intent.payment_failed", { ...stripe.decline(sessionId) });
    assert.equal(again.status, 200, JSON.stringify(again.body));

    const refused = await startCheckout(service, stripe, { plan: "plus" }, { headers: PAGE(VID), ip: "198.51.100.12" });
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error.code, "checkout_blocked");
    assert.match(refused.body.error.message, /Too many failed payments/);
    assert.match(refused.body.error.message, /sign in/);
    assert.ok(refused.body.error.retryAfter > 23 * 3600 && refused.body.error.retryAfter <= 24 * 3600, `retryAfter ${refused.body.error.retryAfter}`);
    assert.equal(refused.calls, 0, "no Stripe call for a refused Checkout");

    // The block is per buyer: another visitor is unaffected, the same visitor with another email is refused.
    const other = await startCheckout(service, stripe, { plan: "plus" }, { headers: PAGE("visitor-9999-zzzz"), ip: "198.51.100.13" });
    assert.equal(other.status, 200);
    const sameVisitor = await startCheckout(service, stripe, { plan: "starter", email: "fresh@example.com", visitorId: VID }, { ip: "198.51.100.14" });
    assert.equal(sameVisitor.status, 429);
    assert.equal(sameVisitor.calls, 0);

    // The admin view lists a block while it is on: keys from the Checkout session metadata (visitor
    // id, email typed at Checkout) and the Stripe customer.
    const listed = (await (await service.request("GET", "/admin/paid/checkout-blocklist", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.deepEqual(listed.blocked.map((row: any) => row.key).sort(), [`checkout-customer:${customer}`, "checkout-email:tester@example.com", `checkout-visitor:${VID}`].sort());
    assert.ok(listed.blocked.every((row: any) => row.secondsLeft > 23 * 3600), "about a day left");
    assert.deepEqual(blocklistView([{ key: "k", blockedUntil: 1000 }], 2000), { blocked: [] });

    // After 24h the block lifts.
    service.clock.now += CHECKOUT_BLOCK_MS + 1000;
    const after = await startCheckout(service, stripe, { plan: "plus" }, { headers: PAGE(VID), ip: "198.51.100.15" });
    assert.equal(after.status, 200);
    assert.equal(after.checkouts, 1);
  });

  it("declines older than an hour don't count: two in one hour, then one after the window is not a block", async () => {
    const { service, stripe } = await world();
    const { sessionId } = await openCheckout(service, stripe);
    await declined(service, stripe, sessionId);
    await declined(service, stripe, sessionId);
    service.clock.now += CHECKOUT_FAIL_WINDOW_MS + 1000;
    const third = await declined(service, stripe, sessionId);
    assert.equal(third.outcome, "checkout_failure_counted");
    const started = await startCheckout(service, stripe, { plan: "starter" }, { headers: PAGE(VID), ip: "198.51.100.20" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });

  it("counts only the first payment of a subscription: a renewal PaymentIntent, a non-plan Checkout and an unknown customer never count", async () => {
    const { service, stripe } = await world();
    // A renewal ("Subscription cycle") on a paying customer's card: never counted.
    const payingSession = await buy(service, stripe, "starter", "paying@example.com");
    for (let i = 0; i < 5; i++) {
      const res = await webhook(service, "payment_intent.payment_failed", { id: `pi_cycle_${i}`, object: "payment_intent", customer: payingSession.customer, description: "Subscription cycle", metadata: {}, status: "requires_payment_method" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    // A customer with no plan Checkout (opened by a top-up pack or something else): never counted.
    for (let i = 0; i < 5; i++) {
      const res = await webhook(service, "payment_intent.payment_failed", { id: `pi_unknown_${i}`, object: "payment_intent", customer: "cus_NotACheckout01", description: "Subscription creation", metadata: {}, status: "requires_payment_method" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    // A non-plan Checkout (a top-up pack in payment mode, metadata.product "topup_pack"): never counted.
    const pack = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: PAGE(VID), ip: "198.51.100.21" });
    assert.equal(pack.status, 200);
    const packId = ((await pack.json()) as any).sessionId as string;
    stripe.sessions.get(packId)!.metadata = { ...stripe.sessions.get(packId)!.metadata, product: "topup_pack" };
    for (let i = 0; i < 5; i++) await declined(service, stripe, packId);
    const started = await startCheckout(service, stripe, { plan: "starter" }, { headers: PAGE(VID), ip: "198.51.100.22" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });

  it("signed-in paying accounts are never refused: a second plan Checkout still opens", async () => {
    const { service, stripe } = await world();
    const email = "multi@example.com";
    const session = await buy(service, stripe, "starter", email);
    const signedIn = await emailSignIn(service, email, session.id);
    // Three declines on a signed-out Checkout tied to the same email / visitor id (e.g. a shared browser).
    const { sessionId } = await openCheckout(service, stripe, { email });
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) await declined(service, stripe, sessionId);
    // Signed-out is refused...
    const anon = await startCheckout(service, stripe, { plan: "plus" }, { headers: PAGE(VID), ip: "198.51.100.23" });
    assert.equal(anon.status, 429);
    // ...the signed-in account on another plan is not (ENG-753 second subscription).
    const response = await service.request("POST", "/web/checkout/plan", { token: signedIn.token, body: { plan: "plus" }, headers: PAGE(VID) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match((await response.json() as any).url, /^https:\/\/checkout\.stripe\.com\//);
  });

  it("a real dl.new checkout sends no email or visitorId in the body: the dl_vid cookie from a dl.new Origin is the key, and rotating IPs does not get around it", async () => {
    const { service, stripe } = await world();
    const { sessionId } = await openCheckout(service, stripe, { ip: "198.51.100.30" });
    for (let i = 0; i < CHECKOUT_FAIL_LIMIT; i++) await declined(service, stripe, sessionId);
    // Rotating to a fresh IP each attempt: the per-network limit (20/h) never trips.
    const refused = await startCheckout(service, stripe, { plan: "plus" }, { ip: "198.51.100.201", headers: PAGE(VID) });
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error.code, "checkout_blocked");
    assert.equal(refused.calls, 0);
    const refusedElsewhere = await startCheckout(service, stripe, { plan: "starter" }, { ip: "198.51.100.202", headers: PAGE(VID) });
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
