import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { PROBE_CRON } from "../src/probes.js";

/**
 * ENG-873: the 10-minute tick cancels never-claimed paid plan subscriptions once the claim
 * window (CLAIM_DAYS) passes, using the same cancelOrphan path as the lazy checks.
 */

async function world() {
  const service = await createService({ ...PAID_VARS, ALERT_EMAIL_TO: "owner@example.com" }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

/** The 10-minute tick. */
async function tick(service: Service): Promise<void> {
  await (service.handler as unknown as { scheduled(c: { cron: string; scheduledTime: number }, e: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env as never);
}

const alertEmails = (service: Service, subject: string) => service.calls.emails.filter((message) => message.raw.includes(`Subject: ${subject}`));

describe("ENG-873: unclaimed Checkout expiry sweep", () => {
  it("keeps a failed cancellation pending, continues other rows, and retries next tick", async () => {
    const { service, stripe } = await world();
    const failed = await buy(service, stripe, "starter", "retry@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(failed, false));
    const other = await buy(service, stripe, "starter", "other@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(other, false));
    let failCancel = true;
    service.setStripe((path, form, method) => method === "DELETE" && path === "/v1/subscriptions/" + failed.subscription && failCancel
      ? Response.json({ error: { message: "temporary cancellation failure" } }, { status: 503 })
      : stripe.handle(path, form, method));
    const dir = (service.namespaces.DIRECTORY as any).getByName("directory");
    const marked: string[] = [];
    const markExpired = dir.markCheckoutExpired.bind(dir);
    dir.markCheckoutExpired = async (id: string, at: number) => {
      marked.push(id);
      return markExpired(id, at);
    };
    service.clock.now += 8 * 86_400_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(failed.subscription!)!.status, "active");
    assert.equal((await dir.paidCheckout(failed.id)).expired_at, null);
    assert.equal(stripe.subscriptions.get(other.subscription!)!.status, "canceled");
    assert.ok((await dir.paidCheckout(other.id)).expired_at > 0);
    assert.deepEqual(marked, [other.id]);
    assert.equal(alertEmails(service, "dl.new: orphaned plan subscription cancelled (unclaimed)").length, 1);
    failCancel = false;
    service.clock.now += 10 * 60_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(failed.subscription!)!.status, "canceled");
    assert.ok((await dir.paidCheckout(failed.id)).expired_at > 0);
    assert.deepEqual(marked, [other.id, failed.id]);
    assert.equal(alertEmails(service, "dl.new: orphaned plan subscription cancelled (unclaimed)").length, 2);
    await tick(service);
    assert.deepEqual(marked, [other.id, failed.id]);
  });

  it("cancels a never-claimed subscription once the claim window passes, and only once", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "starter", "never@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_exp_1");
    service.clock.now += 6 * 86_400_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    service.clock.now += 2 * 86_400_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    const dir = (service.namespaces.DIRECTORY as any).getByName("directory");
    const row = await dir.paidCheckout(session.id);
    assert.ok(row.expired_at > 0);
    assert.equal(alertEmails(service, "dl.new: orphaned plan subscription cancelled (unclaimed)").length, 1);
    const alertsBefore = service.calls.emails.length;
    const stripeCallsBefore = service.calls.stripe.length;
    await tick(service);
    assert.equal(service.calls.emails.length, alertsBefore);
    assert.equal(service.calls.stripe.length, stripeCallsBefore);
  });

  it("leaves unclaimed Checkouts inside the window alone", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "starter", "inside@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_exp_2");
    service.clock.now += 3 * 86_400_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    const dir = (service.namespaces.DIRECTORY as any).getByName("directory");
    const row = await dir.paidCheckout(session.id);
    assert.equal(row.expired_at, null);
    assert.equal(alertEmails(service, "dl.new: orphaned plan subscription cancelled (unclaimed)").length, 0);
  });

  it("never cancels a claimed account's subscription", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "starter", "claimed@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_exp_3");
    await emailSignIn(service, "claimed@example.com", session.id);
    service.clock.now += 10 * 86_400_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    const dir = (service.namespaces.DIRECTORY as any).getByName("directory");
    const row = await dir.paidCheckout(session.id);
    assert.equal(row.expired_at, null);
  });

  it("marks a row whose subscription Stripe already cancelled without another alert", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "starter", "already@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_exp_4");
    stripe.subscriptions.get(session.subscription!)!.status = "canceled";
    service.clock.now += 8 * 86_400_000;
    await tick(service);
    const dir = (service.namespaces.DIRECTORY as any).getByName("directory");
    const row = await dir.paidCheckout(session.id);
    assert.ok(row.expired_at > 0);
    assert.equal(alertEmails(service, "dl.new: orphaned plan subscription cancelled (unclaimed)").length, 0);
  });
});
