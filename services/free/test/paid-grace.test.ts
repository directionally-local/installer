import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
// After the harness: account-object.js loads cloudflare:workers, which the harness resolves.
const { PRO_GRACE_MS } = await import("../src/account-object.js");

/**
 * ENG-872: a failed renewal (Sina, 22 Dec 15:05 SGT). The paid plan stays on for 3 days after
 * period_end (PRO_GRACE_MS), then the account is on the Free plan while Stripe keeps retrying
 * (Smart Retries, 8 attempts over 2 weeks); a later payment restores the paid plan, and Stripe's
 * unpaid/canceled status ends it at once. A subscription ending at its period end gets 0 grace.
 */

const DAY_MS = 86_400_000;
const RETRY_WINDOW_MS = 14 * DAY_MS;
const KIMI = "moonshotai/kimi-k3.1-pro";

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

function accountObject(service: Service, account: number): any {
  return (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
}

function makeKey(service: Service, token: string, name = "cc") {
  return service.request("POST", "/web/api-keys", { token, body: { name }, headers: { origin: "https://dl.new" } });
}

function chat(service: Service, key: string, model = MODEL) {
  return service.request("POST", "/v1/chat/completions", { token: key, body: { model, messages: [{ role: "user", content: "hello" }] } });
}

function renewalInvoice(session: { customer: string | null }, sub: { id: string; metadata: Record<string, string>; current_period_end: number }, id: string, price: string, amount = 700) {
  return {
    id,
    customer: session.customer,
    billing_reason: "subscription_cycle",
    total_excluding_tax: amount,
    parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    lines: { data: [{ price: { id: price }, amount, period: { end: sub.current_period_end + 30 * 86_400 } }] },
  };
}

/** A failed renewal at period end: the invoice.payment_failed webhook lands. Returns the invoice and period end (ms). */
async function failRenewal(service: Service, session: { customer: string | null }, sub: any, id: string) {
  const invoice = renewalInvoice(session, sub, id, PRICES.starter);
  assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
  return { invoice, periodEndMs: sub.current_period_end * 1000 };
}

describe("past_due access grace (ENG-872)", () => {
  it("PRO_GRACE_MS is 3 days", () => {
    assert.equal(PRO_GRACE_MS, 3 * DAY_MS);
  });

  it("a failed renewal keeps the paid plan for 3 days, then the account is on the Free plan while Stripe retries", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const { periodEndMs } = await failRenewal(service, session, sub, "in_grace");

    // Day 0 and day 3: the paid plan is still on.
    assert.equal(await person.paidPlan(service.clock.now), "starter", "day 0: the plan is on");
    service.clock.now = periodEndMs + 3 * DAY_MS - 60_000;
    assert.equal(await person.paidPlan(service.clock.now), "starter", "day 3 (1 minute before the grace ends): the plan is on");
    assert.equal(await person.lapsedFree(service.clock.now), false);

    // Past the 3-day grace: the paid plan is off, and the account is on the Free plan.
    service.clock.now = periodEndMs + PRO_GRACE_MS + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "past the 3-day grace: the paid plan is off");
    assert.equal(await person.lapsedFree(service.clock.now), true, "the account lapsed to the Free plan while Stripe retries");

    // Day 13 (still inside the 14-day retry window): still on Free, not paid.
    service.clock.now = periodEndMs + 13 * DAY_MS;
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(await person.lapsedFree(service.clock.now), true);

    // The 14-day retry window ends: the lapse is over too (no Free-from-lapse past it).
    service.clock.now = periodEndMs + RETRY_WINDOW_MS + 60_000;
    assert.equal(await person.lapsedFree(service.clock.now), false);
    assert.equal(await person.paidPlan(service.clock.now), null);
  });

  it("a late retry payment (day 10) restores the paid plan and ends the Free lapse", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const { invoice, periodEndMs } = await failRenewal(service, session, sub, "in_late");

    service.clock.now = periodEndMs + 10 * DAY_MS;
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(await person.lapsedFree(service.clock.now), true);

    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter", "a payment on day 10 restores the plan");
    assert.equal(await person.lapsedFree(service.clock.now), false, "the Free lapse ends when the payment lands");
    const billing = await person.billing();
    assert.equal(billing.proState, "active");
    assert.equal(billing.paymentFailed, false);
  });

  it("a past_due renewal paid again inside the 3-day grace stays on without a gap", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const invoice = renewalInvoice(session, sub, "in_grace_again", PRICES.starter);
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    const periodEndMs = sub.current_period_end * 1000;
    service.clock.now = periodEndMs + PRO_GRACE_MS - 60_000;
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter");
    assert.equal(await person.lapsedFree(service.clock.now), false);
    assert.equal((await person.billing()).paymentFailed, false);
  });

  it("a subscription Stripe marks unpaid ends access at once", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    sub.status = "unpaid";
    assert.equal((await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub))).body.outcome, "plan_canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(await person.lapsedFree(service.clock.now), false);
  });

  it("cancel_at_period_end ends the plan at the period end with no grace", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    sub.cancel_at_period_end = true;
    sub.status = "active";
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub));
    const periodEndMs = sub.current_period_end * 1000;
    service.clock.now = periodEndMs + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "no grace after a deliberate cancellation");
    assert.equal(await person.lapsedFree(service.clock.now), false, "a cancelled subscription is not a dunning lapse");
  });

  it("on the Free lapse the account is served as Free: DeepSeek only, Kimi falls back to DeepSeek", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" });
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const { session, account, token } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const made = await makeKey(service, token);
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const { periodEndMs } = await failRenewal(service, session, sub, "in_serve");

    service.clock.now = periodEndMs + PRO_GRACE_MS + 60_000;
    const kimi = await chat(service, key, KIMI);
    assert.equal(kimi.status, 200, await kimi.clone().text());
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /isn't on the Free plan\. Now using DeepSeek V4\.1 Flash 1214\./);
    await service.settle();
    const deepseek = await chat(service, key);
    assert.equal(deepseek.status, 200, await deepseek.clone().text());
  });
});
