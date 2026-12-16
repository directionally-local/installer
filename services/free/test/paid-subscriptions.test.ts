import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * GET /admin/paid/subscriptions: the read-only admin view of Stripe's subscriptions, with the
 * money each one is worth and the month's collected total. No customer details, ever.
 */

/** Inside the launch offer (50% off the Standard plans' first month). */
const INSIDE = Date.UTC(2026, 10, 28, 15);

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

async function adminToken(service: Service): Promise<string> {
  return (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
}

/** Buys a plan and claims it, so its subscription carries metadata.account_id. */
async function claimed(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max", email: string) {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, subscription: stripe.subscriptions.get(session.subscription!)! };
}

/** A card trial, claimed, so its subscription is trialing with metadata.account_id. */
async function claimedTrial(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max", email: string) {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  const session = stripe.startTrial(sessionId, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, subscription: stripe.subscriptions.get(session.subscription!)! };
}

/** Every key in a JSON value, recursively. */
function keys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) keys(item, out);
  else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) out.push(key), keys(child, out);
  return out;
}

describe("GET /admin/paid/subscriptions", () => {
  it("lists active and trialing subscriptions with their money and totals", async () => {
    const { service, stripe } = await world();
    // Starter before the launch offer: no coupon.
    const starter = await claimed(service, stripe, "starter", "starter@example.com");
    // Plus inside it: the 50% coupon.
    service.clock.now = INSIDE;
    const plus = await claimed(service, stripe, "plus", "plus@example.com");
    const trial = await claimedTrial(service, stripe, "starter", "trial@example.com");

    const token = await adminToken(service);
    const response = await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as any;

    assert.equal(body.subscriptions.length, 3);
    const byAccount = new Map(body.subscriptions.map((row: any) => [row.accountId, row]));
    assert.equal(byAccount.size, 3, "one row per account");

    assert.deepEqual(byAccount.get(starter.subscription.metadata.account_id), {
      accountId: starter.subscription.metadata.account_id,
      plan: "Starter",
      status: "active",
      listPriceUsd: 7,
      amountThisPeriodUsd: 7,
      nextAmountUsd: 7,
      discountPercent: 0,
      currentPeriodEnd: new Date(starter.subscription.current_period_end * 1000).toISOString(),
      createdAt: new Date(starter.subscription.created * 1000).toISOString(),
    });

    assert.deepEqual(byAccount.get(plus.subscription.metadata.account_id), {
      accountId: plus.subscription.metadata.account_id,
      plan: "Plus",
      status: "active",
      listPriceUsd: 20,
      amountThisPeriodUsd: 10,
      nextAmountUsd: 10,
      discountPercent: 50,
      currentPeriodEnd: new Date(plus.subscription.current_period_end * 1000).toISOString(),
      createdAt: new Date(plus.subscription.created * 1000).toISOString(),
    });

    assert.deepEqual(byAccount.get(trial.subscription.metadata.account_id), {
      accountId: trial.subscription.metadata.account_id,
      plan: "Starter",
      status: "trialing",
      listPriceUsd: 7,
      amountThisPeriodUsd: 0,
      nextAmountUsd: 7,
      discountPercent: 0,
      currentPeriodEnd: new Date(trial.subscription.current_period_end * 1000).toISOString(),
      createdAt: new Date(trial.subscription.created * 1000).toISOString(),
    });

    assert.deepEqual(body.totals, { mrrListUsd: 34, collectedThisMonthUsd: 17, nextMonthUsd: 24 });
  });

  it("leaves canceled subscriptions out", async () => {
    const { service, stripe } = await world();
    const active = await claimed(service, stripe, "starter", "active@example.com");
    const canceled = await claimed(service, stripe, "plus", "canceled@example.com");
    canceled.subscription.status = "canceled";

    const token = await adminToken(service);
    const body = (await (await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.equal(body.subscriptions.length, 1);
    assert.equal(body.subscriptions[0].accountId, active.subscription.metadata.account_id);
    assert.equal(body.totals.mrrListUsd, 7);
  });

  it("is admins only", async () => {
    const { service } = await world();
    const token = (await service.signIn({ id: 77, login: "someone" })).access_token;
    // A non-admin's device-flow token is never an admin credential (ENG-410).
    assert.equal((await service.request("GET", "/admin/paid/subscriptions", { token })).status, 401);
    assert.equal((await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } })).status, 200);
  });

  it("never returns an email address", async () => {
    const { service, stripe } = await world();
    await claimed(service, stripe, "starter", "secret@example.com");
    const token = await adminToken(service);
    const body = (await (await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.ok(!keys(body).some((key) => /email/i.test(key)), "no email key");
    assert.doesNotMatch(JSON.stringify(body), /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });

  it("subtracts refunds from the month's collected total", async () => {
    const { service, stripe } = await world();
    // Starter before the launch offer: no coupon.
    await claimed(service, stripe, "starter", "refunded@example.com");

    const token = await adminToken(service);
    const before = (await (await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.equal(before.totals.collectedThisMonthUsd, 7);

    stripe.refundRecords.push({ id: "re_test_1", amount: 700, created: stripe.now });

    const after = (await (await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.equal(after.totals.collectedThisMonthUsd, 0);
    assert.equal(after.totals.mrrListUsd, 7);
    assert.equal(after.totals.nextMonthUsd, 7);
  });

  it("does not 502 when the Stripe key cannot read coupons; the discount shows as null (ENG-638)", async () => {
    const { service, stripe } = await world();
    service.clock.now = INSIDE;
    const plus = await claimed(service, stripe, "plus", "plus@example.com");
    // The key lost coupon_read: GET /v1/coupons/<id> is forbidden. The invoice has no discount
    // breakdown either, so the row's discount is unknown (null), never a guessed number.
    stripe.invoices.get(plus.subscription.latest_invoice!)!.total_discount_amounts = [];
    service.setStripe((path, form, method) =>
      path.startsWith("/v1/coupons/")
        ? Response.json({ error: { type: "invalid_request_error", code: "StripePermissionError", message: "Permission denied. The provided key does not have the required permissions for this endpoint. Enabling Coupons Read ('coupon_read')" } }, { status: 403 })
        : stripe.handle(path, form, method),
    );
    const response = await service.request("GET", "/admin/paid/subscriptions", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as any;
    assert.equal(body.subscriptions.length, 1);
    assert.equal(body.subscriptions[0].accountId, plus.subscription.metadata.account_id);
    assert.equal(body.subscriptions[0].listPriceUsd, 20);
    assert.equal(body.subscriptions[0].discountPercent, null);
    assert.equal(body.subscriptions[0].nextAmountUsd, 20);
    assert.equal(body.totals.mrrListUsd, 20);
    assert.equal(body.totals.collectedThisMonthUsd, 10);
  });
});
