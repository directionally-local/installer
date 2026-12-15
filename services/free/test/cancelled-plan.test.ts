import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-470: a subscription set to end at its period end stops there. The 3 days' grace
 * (PRO_GRACE_MS) exists for a renewal whose webhook runs late; a cancellation renews nothing, so
 * it must not buy 3 free days at the plan's allowance. Once the plan has ended an admin grant
 * can't carry requests either: there is no plan to serve. (A top-up pack bought on the plan now
 * does carry them, to its own expiry: ENG-651, test/pack-after-plan.test.ts.)
 */

const DAY = 86_400_000;

async function world() {
  const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "max") {
  const session = await buy(service, stripe, plan, "c@example.com");
  const signed = await emailSignIn(service, "c@example.com", session.id);
  const account = parseAccountId(signed.account.accountId)!;
  const made = await service.request("POST", "/web/api-keys", { token: signed.token, body: {}, headers: DL });
  const key = ((await made.json()) as { key: string }).key;
  const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  return { session, signed, account, key, person, subscription };
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

/** The portal's cancellation: Stripe dates it in cancel_at on this API version. */
async function cancelAtPeriodEnd(service: Service, stripe: FakeStripe, subscription: any): Promise<number> {
  service.clock.now += 60_000;
  subscription.cancel_at = subscription.current_period_end;
  await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
  return subscription.current_period_end * 1000;
}

describe("a cancelled subscription after its period end (ENG-470)", () => {
  it("stops at the period end, with no 3 days' grace", async () => {
    const { service, stripe } = await world();
    const { key, person, subscription } = await paidAccount(service, stripe);
    const periodEnd = await cancelAtPeriodEnd(service, stripe, subscription);

    service.clock.now = periodEnd - 3_600_000;
    assert.equal(await person.paidPlan(service.clock.now), "max", "the last paid hour still serves");

    service.clock.now = periodEnd + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "and the next minute does not");
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_required");
  });

  it("still keeps a renewing subscription for a late webhook, through the 3 days", async () => {
    const { service, stripe } = await world();
    const { person, subscription } = await paidAccount(service, stripe, "plus");
    const periodEnd = subscription.current_period_end * 1000;
    service.clock.now = periodEnd + 2 * DAY;
    assert.equal(await person.paidPlan(service.clock.now), "plus", "a renewal webhook that runs late doesn't cut anyone off");
    service.clock.now = periodEnd + 3 * DAY + 3_600_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "and the grace is not open-ended");
  });

  it("follows a cancellation that is undone before the boundary", async () => {
    const { service, stripe } = await world();
    const { person, subscription } = await paidAccount(service, stripe, "starter");
    const periodEnd = await cancelAtPeriodEnd(service, stripe, subscription);
    service.clock.now = periodEnd - 60_000;
    subscription.cancel_at = null;
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    service.clock.now = periodEnd + DAY;
    assert.equal(await person.paidPlan(service.clock.now), "starter", "renewed, so the grace is back");
  });

  it("serves no admin grant once the plan has ended", async () => {
    const { service, stripe } = await world();
    const { key, person, account, subscription } = await paidAccount(service, stripe, "plus");
    // An admin's grant taken while on the plan. (A pack bought on the plan does carry requests
    // past the period end; that is ENG-651 and lives in pack-after-plan.test.ts.)
    const grant = await service.request("POST", `/admin/people/${account}/grant`, {
      headers: { cookie: await adminCookie(service) },
      body: { id: "eng470", realTokens: 1_000_000, days: 30 },
    });
    assert.equal(grant.status, 200, await grant.clone().text());
    assert.ok((await person.grantTokensLeft(service.clock.now)) > 0, "the tokens are there");

    const periodEnd = await cancelAtPeriodEnd(service, stripe, subscription);
    service.clock.now = periodEnd + 60_000;
    const refused = await chat(service, key);
    assert.equal(refused.status, 402, "a cancelled plan is not served from an admin grant");
    assert.equal(((await refused.json()) as any).error.code, "plan_required");
  });
});
