import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";

/**
 * ENG-747: a Customer Portal plan change rewrites the subscription's item price but leaves
 * metadata.plan at the old plan. The webhook syncs metadata.plan to the price's plan so
 * growth-payments.ts's fallback never sees a stale plan.
 */

async function world() {
  const service = await createService(PAID_VARS, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function fast60Account(service: Service, stripe: FakeStripe) {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "fast60" }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  const session = stripe.pay(sessionId, "pat@example.com");
  const signedIn = await emailSignIn(service, "pat@example.com", session.id);
  const account = parseAccountId(signedIn.account.accountId)!;
  const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  return { session, account, person, subscription };
}

function metadataPosts(service: Service, subscriptionId: string, plan: string) {
  return service.calls.stripe.filter(
    (call) => call.method === "POST" && call.path === `/v1/subscriptions/${subscriptionId}` && call.form.get("metadata[plan]") === plan,
  );
}

describe("a portal plan change syncs subscription metadata.plan (ENG-747)", () => {
  it("updates metadata.plan to the new price's plan once, and not again when it already matches", async () => {
    const { service, stripe } = await world();
    const { person, subscription } = await fast60Account(service, stripe);
    subscription.price = PRICES.plus;
    const updated = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(updated.status, 200);
    assert.equal(updated.body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(metadataPosts(service, subscription.id, "plus").length, 1);
    assert.equal(subscription.metadata.plan, "plus");

    // The same event again: metadata.plan already matches the price, so no further POST.
    const again = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(again.status, 200);
    assert.equal(again.body.outcome, "plan_active");
    assert.equal(metadataPosts(service, subscription.id, "plus").length, 1);
  });

  it("syncs metadata.plan when it differs from the old price", async () => {
    const { service, stripe } = await world();
    const { person, subscription } = await fast60Account(service, stripe);
    assert.equal(subscription.metadata.plan, "fast60");
    subscription.price = PRICES.max;
    const updated = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    assert.equal(updated.status, 200);
    assert.equal(updated.body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "max");
    assert.equal(metadataPosts(service, subscription.id, "max").length, 1);
    assert.equal(subscription.metadata.plan, "max");
  });
});
