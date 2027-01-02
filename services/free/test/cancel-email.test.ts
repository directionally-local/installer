import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { USER_EMAILS } from "../src/user-emails.js";
import { adminCookie } from "./admin-web.js";
import { PROBE_CRON } from "../src/probes.js";

/**
 * cancel_why: the founder's follow-up email after a paid-plan cancellation. It goes out once
 * per subscription id, from sina, naming the plan and its monthly price, and the admin backfill
 * (POST /admin/cancel-emails) uses the same claim so nobody gets it twice. No address, name or
 * account id is ever in a response or a log.
 */

const DAY = 86_400_000;

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

/** Buys a plan and claims it, so its subscription carries the account's metadata and customer. */
async function paid(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "plus", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  await service.settle();
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  return { session, signedIn, subscription, account: parseAccountId(signedIn.account.accountId)! };
}

const subject = USER_EMAILS.cancel_why.subject;
const cancelEmails = (service: Service) => service.calls.userEmail.filter((mail) => mail.subject === subject);

async function adminHeaders(service: Service): Promise<Record<string, string>> {
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  return { cookie: await adminCookie(service) };
}

/** The subscription as Stripe sends it, with a cancellation set. */
function canceling(stripe: FakeStripe, subscription: { id: string }, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const sub = stripe.subscriptions.get(subscription.id)!;
  return { ...stripe.subscriptionObject(sub), cancel_at_period_end: true, canceled_at: stripe.now, ...extra };
}

describe("cancel_why: the webhook", () => {
  it("sends once when a subscription is set to cancel, from sina, naming the plan and price", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    assert.equal(cancelEmails(service).length, 0, "nothing before a cancellation");

    const result = await webhook(service, "customer.subscription.updated", canceling(stripe, subscription));
    assert.equal(result.status, 200);
    const sent = cancelEmails(service);
    assert.equal(sent.length, 1);
    assert.equal((sent[0]!.from as { email: string }).email, "sina.m@directionallylocal.com");
    assert.equal(sent[0]!.replyTo, "sina.m@directionallylocal.com");
    assert.match(String(sent[0]!.text), /you cancelled your plus plan \(\$20\/month\)\./);
    assert.match(String(sent[0]!.text), /^hey,\n/);
  });

  it("sends nothing on an unrelated update", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus");
    const sub = stripe.subscriptions.get(subscription.id)!;
    const result = await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub));
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
  });

  it("sends once when a subscription ends", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "starter");
    const sub = stripe.subscriptions.get(subscription.id)!;
    const ended = { ...stripe.subscriptionObject(sub), status: "canceled", ended_at: stripe.now };
    assert.equal((await webhook(service, "customer.subscription.deleted", ended)).status, 200);
    assert.equal(cancelEmails(service).length, 1);
    assert.match(String(cancelEmails(service)[0]!.text), /you cancelled your starter plan \(\$7\/month\)\./);
  });

  it("never sends twice: a redelivered event, or a cancellation set again after it was undone", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus");
    const sub = stripe.subscriptions.get(subscription.id)!;

    await webhook(service, "customer.subscription.updated", canceling(stripe, subscription), "evt_cancel_once");
    await webhook(service, "customer.subscription.updated", canceling(stripe, subscription), "evt_cancel_once");
    assert.equal(cancelEmails(service).length, 1, "a redelivery sends nothing");

    // Undone: no email at all, and the next cancellation is still not a second one.
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub));
    assert.equal(cancelEmails(service).length, 1, "undoing a cancellation sends nothing");
    await webhook(service, "customer.subscription.updated", canceling(stripe, subscription));
    assert.equal(cancelEmails(service).length, 1, "one email per subscription, ever");
  });

  it("skips a trial that never paid, and sends once it has converted", async () => {
    const { service, stripe } = await world();
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.startTrial(sessionId, "trial@example.com");
    await emailSignIn(service, "trial@example.com", session.id);
    const sub = stripe.subscriptions.get(session.subscription!)!;

    // Still trialing and set to cancel: the card was never charged, so no email.
    await webhook(service, "customer.subscription.updated", { ...stripe.subscriptionObject(sub), cancel_at_period_end: true, canceled_at: stripe.now });
    assert.equal(cancelEmails(service).length, 0, "still trialing");

    // Ended before its trial end: still never paid, still nothing.
    await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(sub), status: "canceled", canceled_at: stripe.now, ended_at: stripe.now });
    assert.equal(cancelEmails(service).length, 0, "ended before the trial end");

    // Converted: its trial is behind it, so the plan is paid and it gets the follow-up.
    await webhook(service, "customer.subscription.updated", { ...stripe.subscriptionObject(sub), status: "active", trial_end: stripe.now - 60, cancel_at_period_end: true, canceled_at: stripe.now });
    assert.equal(cancelEmails(service).length, 1);
  });

  it("still sends when the person already had an email today", async () => {
    const { service, stripe } = await world();
    const { subscription, account } = await paid(service, stripe, "plus");
    const claim = (kind: string, period: string) =>
      service.directory().claimUserEmail({ githubId: account, kind, period, now: service.clock.now, adminIds: [], includeAdmins: false });
    assert.ok(await claim("plan_80", "w:deepseek"), "plan_80 went out today");
    assert.equal(await claim("plan_reset", "w2"), undefined, "the one-a-day rule still holds the other kinds");

    await webhook(service, "customer.subscription.updated", canceling(stripe, subscription));
    assert.equal(cancelEmails(service).length, 1, "cancel_why is exempt from the one-a-day rule");
  });

  it("writes the sent email to the shared email log (ENG-1220): automated, address + subject + purpose + message id", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    await webhook(service, "customer.subscription.updated", canceling(stripe, subscription));
    assert.equal(cancelEmails(service).length, 1);
    const rows = [...service.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT address, subject, purpose, sender, ts, message_id, source, agent FROM email_log WHERE purpose = 'cancel_why'").all()] as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1, "one shared email log row for the cancel_why send");
    assert.equal(rows[0]!.address, "pat@example.com");
    assert.equal(rows[0]!.subject, subject);
    assert.equal(rows[0]!.sender, "sina.m@directionallylocal.com");
    assert.equal(rows[0]!.source, "automated");
    assert.equal(rows[0]!.agent, null);
    assert.equal(typeof rows[0]!.message_id, "string");
    assert.ok(String(rows[0]!.message_id).length > 0, "a message id is recorded");
    assert.ok(Number(rows[0]!.ts) > 0);
  });

  it("logs a cancel_why row only for a sent email: a failed send writes none, and one send is one row", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    const original = service.calls.userEmail.length;
    service.setUserEmail(() => {
      throw new Error("provider down");
    });
    await webhook(service, "customer.subscription.updated", canceling(stripe, subscription));
    service.setUserEmail(() => ({ messageId: "cf-ok" }));
    assert.equal(service.calls.userEmail.length, original + 1, "the send was attempted");
    const failed = [...service.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM email_log WHERE purpose = 'cancel_why'").all()];
    assert.equal(failed.length, 0, "a failed cancel_why email is not logged");

    // One sent email, even when the same row would be written twice (the log is keyed on
    // (message_id, address), so a repeat write is ignored, not duplicated).
    const { service: s2, stripe: st2 } = await world();
    const second = await paid(s2, st2, "plus", "pat@example.com");
    await webhook(s2, "customer.subscription.updated", canceling(st2, second.subscription));
    await webhook(s2, "customer.subscription.updated", canceling(st2, second.subscription));
    const after = [...s2.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM email_log WHERE purpose = 'cancel_why'").all()];
    assert.equal(cancelEmails(s2).length, 1, "one email sent");
    assert.equal(after.length, 1, "one email, one email_log row");
  });

  it("falls back to 'your dl.new plan' and no number when the price is unknown", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus");
    const obj = canceling(stripe, subscription);
    (obj.items as { data: Array<{ price: { id: string } }> }).data[0]!.price.id = "price_not_ours";
    await webhook(service, "customer.subscription.updated", obj);
    const sent = cancelEmails(service);
    assert.equal(sent.length, 1);
    assert.match(String(sent[0]!.text), /your dl\.new plan/);
    assert.doesNotMatch(String(sent[0]!.text), /\$\d/);
  });
});

describe("cancel_why: POST /admin/cancel-emails", () => {
  async function admin(service: Service): Promise<Record<string, string>> {
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    return { cookie: await adminCookie(service) };
  }

  it("refuses a caller who isn't an admin", async () => {
    const { service } = await world();
    const response = await service.request("POST", "/admin/cancel-emails", { body: { sinceDays: 1, dryRun: true } });
    assert.equal(response.status, 401);
  });

  it("only answers POST", async () => {
    const { service } = await world();
    const response = await service.request("GET", "/admin/cancel-emails", { headers: await admin(service) });
    assert.equal(response.status, 405);
  });

  it("sends nothing on a dry run, then sends once live, then skips what was already sent", async () => {
    const { service, stripe } = await world();
    const one = await paid(service, stripe, "plus", "one@example.com");
    service.clock.now += 1000;
    const two = await paid(service, stripe, "starter", "two@example.com");
    // Both set to cancel now, as Stripe has them after the customer cancelled: Stripe's object
    // and the account's billing state the webhook writes (here without the webhook's email).
    for (const { subscription, account } of [one, two]) {
      const sub = stripe.subscriptions.get(subscription.id)!;
      sub.cancel_at_period_end = true;
      sub.canceled_at = stripe.now;
      await (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`).applySubscription({
        subscriptionId: sub.id,
        state: "active",
        periodEnd: sub.current_period_end * 1000,
        cancelAtPeriodEnd: true,
        eventAt: stripe.now,
      });
    }
    const before = service.calls.userEmail.length;
    const headers = await admin(service);

    const dry = await service.request("POST", "/admin/cancel-emails", { headers, body: { sinceDays: 1, dryRun: true } });
    assert.equal(dry.status, 200, await dry.clone().text());
    const dryBody = (await dry.json()) as any;
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.wouldSend, 2);
    assert.equal(dryBody.sent, 0);
    assert.equal(service.calls.userEmail.length, before, "a dry run sends nothing");

    const live = await service.request("POST", "/admin/cancel-emails", { headers, body: { sinceDays: 1, dryRun: false } });
    assert.equal(live.status, 200, await live.clone().text());
    const liveBody = (await live.json()) as any;
    assert.equal(liveBody.sent, 2);
    assert.equal(cancelEmails(service).length, 2);

    const again = await service.request("POST", "/admin/cancel-emails", { headers, body: { sinceDays: 1, dryRun: false } });
    const againBody = (await again.json()) as any;
    assert.equal(againBody.sent, 0);
    assert.equal(againBody.skipped.alreadySent, 2);
    assert.equal(cancelEmails(service).length, 2, "nobody gets it twice");
  });

  it("sends for a scheduled cancellation even though the account still reads renewing", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "scheduled@example.com");
    // Stripe's live shape for a scheduled cancellation in this API version: status active,
    // cancel_at set, cancel_at_period_end false. The billing mirror therefore says renewing.
    const sub = stripe.subscriptions.get(subscription.id)!;
    sub.cancel_at = stripe.now + 30 * 86_400;
    sub.canceled_at = stripe.now;

    const body = (await (
      await service.request("POST", "/admin/cancel-emails", { headers: await admin(service), body: { sinceDays: 1, dryRun: true } })
    ).json()) as any;
    assert.equal(body.skipped.renewed, 0);
    assert.equal(body.wouldSend, 1);
  });

  it("skips a cancellation the account replaced with a new plan, and an excluded customer", async () => {
    const { service, stripe } = await world();
    // Cancelled, then a new subscription is running: an active renewing plan is on the account.
    const replaced = await paid(service, stripe, "plus", "replaced@example.com");
    const oldSub = stripe.subscriptions.get(replaced.subscription.id)!;
    oldSub.status = "canceled";
    oldSub.canceled_at = stripe.now;
    oldSub.ended_at = stripe.now;
    await (service.namespaces.ACCOUNT as any).getByName(`acct:${replaced.account}`).applySubscription({
      subscriptionId: "sub_renewing",
      state: "active",
      periodEnd: stripe.now + 30 * 86_400,
      eventAt: stripe.now,
    });

    service.clock.now += 1000;
    const excluded = await paid(service, stripe, "starter", "excluded@example.com");
    const excludedSub = stripe.subscriptions.get(excluded.subscription.id)!;
    excludedSub.cancel_at_period_end = true;
    excludedSub.canceled_at = stripe.now;

    const body = (await (
      await service.request("POST", "/admin/cancel-emails", {
        headers: await admin(service),
        body: { sinceDays: 1, dryRun: true, excludeCustomerIds: [String(excludedSub.customer)] },
      })
    ).json()) as any;
    assert.equal(body.wouldSend, 0);
    assert.equal(body.skipped.renewed, 1);
    assert.equal(body.skipped.excluded, 1);
  });

  it("counts an unpaid trial as skipped", async () => {
    const { service, stripe } = await world();
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus" }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.startTrial(sessionId, "trial@example.com");
    await emailSignIn(service, "trial@example.com", session.id);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    sub.status = "canceled";
    sub.canceled_at = stripe.now;
    sub.ended_at = stripe.now;

    const body = (await (
      await service.request("POST", "/admin/cancel-emails", { headers: await admin(service), body: { sinceDays: 1, dryRun: true } })
    ).json()) as any;
    assert.equal(body.skipped.trial, 1);
    assert.equal(body.wouldSend, 0);
  });

  it("only counts cancellations from the window", async () => {
    const { service, stripe } = await world();
    const old = await paid(service, stripe, "plus", "old@example.com");
    const sub = stripe.subscriptions.get(old.subscription.id)!;
    sub.cancel_at_period_end = true;
    sub.canceled_at = stripe.now - 3 * DAY;

    const body = (await (
      await service.request("POST", "/admin/cancel-emails", { headers: await admin(service), body: { sinceDays: 1, dryRun: true } })
    ).json()) as any;
    assert.equal(body.wouldSend, 0);
    assert.equal(body.considered, 0);
  });
});

describe("ENG-1295: cancel_why skips refund/fraud/admin cancellations", () => {
  const cancelWhyRows = (service: Service) =>
    [...service.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT address, subject, purpose, skip_reason, source FROM email_log WHERE purpose = 'cancel_why'").all()] as Array<Record<string, unknown>>;

  it("skips an EFW auto-refund cancellation and logs efw_refund", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    const charge = stripe.charges.get("ch_first_1")!;
    charge.invoice = "in_first_1";
    charge.amount = 2000;
    charge.amount_refunded = 0;
    charge.refunded = false;
    charge.disputed = false;
    stripe.efws.push({ id: "issfr_1", object: "radar.early_fraud_warning", charge: "ch_first_1", fraud_type: "unauthorized_use_of_card", actionable: true, created: stripe.now });
    await (service.handler as any).scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env);
    const sub = stripe.subscriptions.get(subscription.id)!;
    assert.equal(sub.status, "canceled");
    const result = await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(sub), status: "canceled", ended_at: stripe.now });
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "efw_refund");
    assert.equal(rows[0]!.address, "pat@example.com");
    assert.equal(rows[0]!.source, "automated");
  });

  it("skips an admin refund cancellation and logs admin_refund", async () => {
    const { service, stripe } = await world();
    const { subscription, signedIn } = await paid(service, stripe, "plus", "pat@example.com");
    const refund = await service.request("POST", "/admin/paid/refund", { headers: await adminHeaders(service), body: { accountId: signedIn.account.accountId, force: true } });
    assert.equal(refund.status, 200, await refund.clone().text());
    const sub = stripe.subscriptions.get(subscription.id)!;
    sub.canceled_at = stripe.now;
    sub.ended_at = stripe.now;
    const result = await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(sub), status: "canceled", canceled_at: stripe.now, ended_at: stripe.now });
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "admin_refund");
  });

  it("admin refund clears the cancel-source marker when Stripe refuses the cancel", async () => {
    const { service, stripe } = await world();
    const { subscription, signedIn } = await paid(service, stripe, "plus", "pat@example.com");
    stripe.failNextCancel = true;
    const refund = await service.request("POST", "/admin/paid/refund", { headers: await adminHeaders(service), body: { accountId: signedIn.account.accountId, force: true } });
    assert.equal(refund.status, 502);
    assert.equal(await service.directory().billingEventKind(`cancel-source:${subscription.id}`), undefined, "the marker was cleared");
    const result = await webhook(service, "customer.subscription.updated", canceling(stripe, subscription, { cancellation_details: { reason: "cancellation_requested" } }));
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 1, "the user-requested cancel still gets cancel_why");
  });

  it("skips an admin cancel endpoint cancellation and logs admin_cancel", async () => {
    const { service, stripe } = await world();
    const { subscription, signedIn } = await paid(service, stripe, "plus", "pat@example.com");
    const canceled = await service.request("POST", "/admin/paid/cancel", { headers: await adminHeaders(service), body: { accountId: signedIn.account.accountId, subscriptionId: subscription.id } });
    assert.equal(canceled.status, 200, await canceled.clone().text());
    const sub = stripe.subscriptions.get(subscription.id)!;
    const result = await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(sub), status: "canceled", canceled_at: stripe.now, ended_at: stripe.now });
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "admin_cancel");
  });

  it("skips a disputed latest charge and logs disputed_charge", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    stripe.charges.get("ch_first_1")!.disputed = true;
    const sub = stripe.subscriptions.get(subscription.id)!;
    const result = await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(sub), status: "canceled", ended_at: stripe.now });
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "disputed_charge");
  });

  it("skips a refunded latest charge and logs refunded_charge", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    const charge = stripe.charges.get("ch_first_1")!;
    charge.refunded = true;
    charge.amount_refunded = 2000;
    const sub = stripe.subscriptions.get(subscription.id)!;
    const result = await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(sub), status: "canceled", ended_at: stripe.now });
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "refunded_charge");
  });

  it("skips a Stripe cancellation_details.reason other than cancellation_requested", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    const result = await webhook(service, "customer.subscription.updated", canceling(stripe, subscription, { cancellation_details: { reason: "payment_failed" } }));
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 0);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "stripe_reason:payment_failed");
  });

  it("still sends for a user-requested cancellation and writes no skip row", async () => {
    const { service, stripe } = await world();
    const { subscription } = await paid(service, stripe, "plus", "pat@example.com");
    const result = await webhook(service, "customer.subscription.updated", canceling(stripe, subscription, { cancellation_details: { reason: "cancellation_requested" } }));
    assert.equal(result.status, 200);
    assert.equal(cancelEmails(service).length, 1);
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, null);
  });

  it("backfill skips an admin-refunded cancellation and logs admin_refund once", async () => {
    const { service, stripe } = await world();
    const { subscription, signedIn } = await paid(service, stripe, "plus", "pat@example.com");
    const refund = await service.request("POST", "/admin/paid/refund", { headers: await adminHeaders(service), body: { accountId: signedIn.account.accountId, force: true } });
    assert.equal(refund.status, 200, await refund.clone().text());
    const sub = stripe.subscriptions.get(subscription.id)!;
    sub.canceled_at = stripe.now;
    sub.ended_at = stripe.now;
    const headers = await adminHeaders(service);
    const dry = await service.request("POST", "/admin/cancel-emails", { headers, body: { sinceDays: 1, dryRun: true } });
    assert.equal(dry.status, 200, await dry.clone().text());
    const dryBody = (await dry.json()) as any;
    assert.equal(dryBody.wouldSend, 0);
    assert.equal(dryBody.skipped.notUserRequested, 1);
    const live = await service.request("POST", "/admin/cancel-emails", { headers, body: { sinceDays: 1, dryRun: false } });
    assert.equal(live.status, 200, await live.clone().text());
    const liveBody = (await live.json()) as any;
    assert.equal(liveBody.sent, 0);
    assert.equal(liveBody.skipped.notUserRequested, 1);
    const again = await service.request("POST", "/admin/cancel-emails", { headers, body: { sinceDays: 1, dryRun: false } });
    assert.equal(again.status, 200, await again.clone().text());
    const rows = cancelWhyRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.skip_reason, "admin_refund");
  });
});
