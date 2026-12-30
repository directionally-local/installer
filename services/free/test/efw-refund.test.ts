import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { PROBE_CRON } from "../src/probes.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-1213 (Sina, 30 Dec 10:27): auto-refund a charge when Stripe raises an actionable early
 * fraud warning (EFW), cancel the plan subscription the charge's invoice identifies, log the
 * refund and notify. One action per EFW; skip non-actionable, already refunded, disputed and
 * duplicates; the efwAutoRefund switch off means log + Slack only.
 */

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ALERT_EMAIL_TO: "owner@example.com", ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" = "plus", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  const account = parseAccountId(signedIn.account.accountId)!;
  const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
  return { session, signedIn, account, person };
}

/** The 10-minute tick (PROBE_CRON), which runs the EFW sweep. */
async function tick(service: Service): Promise<void> {
  await (service.handler as unknown as { scheduled(c: { cron: string; scheduledTime: number }, e: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env as never);
}

/** The paid account's first charge with its invoice, as Stripe holds it, and an EFW on it. */
function efwFor(stripe: FakeStripe, chargeId: string, invoiceId: string, overrides: Record<string, any> = {}): Record<string, any> {
  const charge = stripe.charges.get(chargeId)!;
  charge.invoice = invoiceId;
  // The invoice names its subscription, as Stripe's invoice does (charge.invoice -> invoice.subscription).
  // Stripe's invoice names its subscription (charge.invoice -> GET /v1/invoices/<id> .subscription).
  // The invoice object first (in_first_1 exists after buy), else the invoiceSubs map (made-up ids).
  const invoice = stripe.invoices.get(invoiceId);
  if (invoice?.subscription && !stripe.invoiceSubs.has(invoiceId)) stripe.invoiceSubs.set(invoiceId, String(invoice.subscription));

  charge.amount = 2000;
  charge.amount_refunded = 0;
  charge.refunded = false;
  charge.disputed = false;
  const efw = { id: `issfr_${stripe.efws.length + 1}`, object: "radar.early_fraud_warning", charge: chargeId, fraud_type: "unauthorized_use_of_card", actionable: true, created: stripe.now, ...overrides };
  stripe.efws.push(efw);
  return efw;
}

const alertsAbout = (service: Service, needle: string) => service.calls.emails.filter((m) => m.raw.includes("Subject: dl.new: early fraud warning") && m.raw.includes(needle));

describe("ENG-1213: early fraud warning auto-refund", () => {
  it("actionable EFW: full fraudulent refund, immediate cancel, refund log, alert; next sweep is a no-op", async () => {
    const { service, stripe } = await world();
    const { session, account, person } = await paidAccount(service, stripe);
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    const efw = efwFor(stripe, "ch_first_1", "in_first_1");
    await tick(service);

    // Refund: full charge, reason fraudulent, idempotency key efw-<efw id>.
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.refunds[0]!.get("charge"), "ch_first_1");
    assert.equal(stripe.refunds[0]!.get("reason"), "fraudulent");
    const refundCall = service.calls.stripe.find((call) => call.method === "POST" && call.path === "/v1/refunds");
    assert.ok(refundCall, "refund POST went to Stripe");
    // The subscription was cancelled immediately (no proration) and the plan ended (ENG-415 path).
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(await person.paidPlan(service.clock.now), null, "the plan ended");
    const funnel = (service.directory().ctx.storage.sql.exec("SELECT id, event, props FROM funnel_events WHERE id LIKE 'refund%'").toArray() as Array<{ id: string; event: string; props: string }>);
    assert.equal(funnel.length, 1);
    assert.equal(funnel[0]!.event, "refunded");
    assert.match(funnel[0]!.props, /"reason":"efw"/);
    assert.equal(alertsAbout(service, "auto-refunded").length, 1);
    assert.equal(service.calls.emails.filter((m) => m.raw.includes("Subject: dl.new: early fraud warning (unauthorized_use_of_card) auto-refunded")).length, 1);

    // One action per EFW: a second sweep refunds nothing more.
    await tick(service);
    service.clock.now += 20 * 60_000;
    await tick(service);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(alertsAbout(service, "auto-refunded").length, 1);
    void efw; void account;
  });

  it("non-actionable EFW: no refund, no cancel, no alert", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    efwFor(stripe, "ch_first_1", "in_first_1", { actionable: false });
    await tick(service);
    assert.equal(stripe.refunds.length, 0);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(alertsAbout(service, "early fraud warning").length, 0);
  });

  it("already refunded charge: skipped", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    const charge = stripe.charges.get("ch_first_1")!;
    efwFor(stripe, "ch_first_1", "in_first_1");
    charge.refunded = true;
    charge.amount_refunded = 2000;
    await tick(service);
    assert.equal(stripe.refunds.length, 0);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
  });

  it("already disputed charge: skipped (left to the dispute flow)", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    const charge = stripe.charges.get("ch_first_1")!;
    efwFor(stripe, "ch_first_1", "in_first_1");
    charge.disputed = true;
    await tick(service);
    assert.equal(stripe.refunds.length, 0);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
  });

  it("efwAutoRefund off: logs and alerts only, no refund or cancel", async () => {
    const { service, stripe } = await world({ EFW_AUTO_REFUND: "false" });
    const { session, person } = await paidAccount(service, stripe);
    efwFor(stripe, "ch_first_1", "in_first_1");
    await tick(service);
    assert.equal(stripe.refunds.length, 0);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(alertsAbout(service, "not auto-refunded").length, 1);
  });

  it("a top-up / one-off charge: refund the charge, nothing to cancel", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    // A charge with no invoice belongs to no plan subscription.
    efwFor(stripe, "ch_first_1", "in_not_a_plan");
    stripe.invoiceSubs.set("in_not_a_plan", "sub_someone_else");
    await tick(service);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    const funnel = (service.directory().ctx.storage.sql.exec("SELECT id FROM funnel_events WHERE id LIKE 'refund:%'").toArray() as Array<{ id: string }>);
    assert.equal(funnel.length, 1);
  });
});

describe("ENG-1213 review fixes", () => {
  it("cancel fails after the refund: the claim stays refunded and the next sweep retries the cancel, one refund only", async () => {
    const { service, stripe } = await world();
    const { session, account, person } = await paidAccount(service, stripe);
    efwFor(stripe, "ch_first_1", "in_first_1");
    stripe.failNextCancel = true;
    await tick(service);
    assert.equal(service.calls.stripe.filter((call) => call.method === "DELETE" && call.path.startsWith("/v1/subscriptions/")).length, 1, "cancel attempted");
    // Refund went through; the cancel threw: plan still active, owner alerted, marker still pending.
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    assert.equal(await person.paidPlan(service.clock.now), "plus");
    assert.equal(alertsAbout(service, "cancel FAILED").length, 1);
    const rows = (service.directory().ctx.storage.sql.exec("SELECT id, kind FROM billing_events WHERE id LIKE 'efw%'").toArray() as Array<{ id: string; kind: string }>);
    assert.ok(rows.some((r) => r.id === "efw:issfr_1" && r.kind === "efw.refunded"), "EFW marked refunded for good");
    assert.ok(rows.some((r) => r.id === "efw-cancel:issfr_1"), "pending cancel marker kept");

    // Next sweep (after the 15-minute claim window) retries the cancel: subscription cancelled, plan ended, no second refund.
    service.clock.now += 20 * 60_000;
    await tick(service);
    assert.equal(stripe.refunds.length, 1, "no second refund");
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
    const funnel = (service.directory().ctx.storage.sql.exec("SELECT id, props FROM funnel_events WHERE id LIKE 'refund%'").toArray() as Array<{ id: string; props: string }>);
    assert.equal(funnel.length, 1);
    assert.match(funnel[0]!.props, /"reason":"efw"/);
    const after = (service.directory().ctx.storage.sql.exec("SELECT id FROM billing_events WHERE id LIKE 'efw-cancel:%'").toArray() as Array<{ id: string }>);
    assert.equal(after.length, 0, "pending marker cleared");

    // A third sweep is a no-op.
    service.clock.now += 20 * 60_000;
    await tick(service);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(alertsAbout(service, "auto-refunded").length, 1);
    void account;
  });

  it("the pending-cancel marker is written before efw:<id> is re-marked: a failed refunded re-mark keeps the cancel retriable", async () => {
    const { service, stripe } = await world();
    const { session, person } = await paidAccount(service, stripe);
    efwFor(stripe, "ch_first_1", "in_first_1");
    // Simulate a storage write failing on the efw:<id> re-mark (after the refund POST returned).
    const dir = service.directory();
    const origMark = dir.markBillingEvent.bind(dir);
    let broke = false;
    (dir as any).markBillingEvent = async (id: string, kind: string, now: number) => {
      if (!broke && id === "efw:issfr_1" && kind === "efw.refunded") {
        broke = true;
        throw new Error("storage write failed");
      }
      return origMark(id, kind, now);
    };
    await tick(service);
    assert.equal(broke, true, "the re-mark failure was hit");
    assert.equal(stripe.refunds.length, 1);
    // The cancel marker was written before the failed re-mark, so the next sweep still cancels.
    const rows = (service.directory().ctx.storage.sql.exec("SELECT id, kind FROM billing_events WHERE id LIKE 'efw%'").toArray() as Array<{ id: string; kind: string }>);
    assert.ok(rows.some((r) => r.id === "efw-cancel:issfr_1"), "pending-cancel marker survived the failure");
    service.clock.now += 20 * 60_000;
    await tick(service);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled", "cancel still happened on retry");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(stripe.refunds.length, 1, "no second refund");
  });

  it("GET /admin/paid/efw-sweep is a dry run (no writes); POST runs the real sweep", async () => {
    const { service, stripe } = await world();
    const { session } = await paidAccount(service, stripe);
    efwFor(stripe, "ch_first_1", "in_first_1");
    const admin = await adminCookie(service);
    const dry = await service.request("GET", "/admin/paid/efw-sweep", { headers: { cookie: admin } });
    assert.equal(dry.status, 200);
    const view = (await dry.json()) as any;
    assert.equal(view.ok, true);
    assert.equal(view.dryRun, true);
    assert.equal(view.read, 1);
    assert.equal(view.wouldRefund, 1);
    assert.equal(view.refunded, undefined, "dry run reports no refunds");
    assert.match(view.lines.join("\n"), /would refund 2000 on ch_first_1 .* \+ cancel sub_1/);
    // Nothing was written: no refund, subscription still active, no markers, no alerts.
    assert.equal(stripe.refunds.length, 0);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    const markers = (service.directory().ctx.storage.sql.exec("SELECT id FROM billing_events WHERE id LIKE 'efw%'").toArray() as Array<{ id: string }>);
    assert.equal(markers.length, 0);
    assert.equal(alertsAbout(service, "early fraud warning").length, 0);

    // The real sweep is POST: refunds and cancels.
    const run = await service.request("POST", "/admin/paid/efw-sweep", { headers: { cookie: admin } });
    assert.equal(run.status, 200);
    const done = (await run.json()) as any;
    assert.equal(done.ok, true);
    assert.equal(done.refunded, 1);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
  });

  it("efwAutoRefund off does not use up the EFW: turning it back on refunds it", async () => {
    const { service, stripe } = await world({ EFW_AUTO_REFUND: "false" });
    const { session, person } = await paidAccount(service, stripe);
    efwFor(stripe, "ch_first_1", "in_first_1");
    await tick(service);
    assert.equal(stripe.refunds.length, 0);
    assert.equal(alertsAbout(service, "not auto-refunded").length, 1);
    // Next sweep with the switch still off: the alert is deduped, nothing else happens.
    service.clock.now += 20 * 60_000;
    await tick(service);
    assert.equal(alertsAbout(service, "not auto-refunded").length, 1);
    assert.equal(stripe.refunds.length, 0);
    const observed = (service.directory().ctx.storage.sql.exec("SELECT id FROM billing_events WHERE id = 'efw:issfr_1'").toArray() as Array<{ id: string }>);
    assert.equal(observed.length, 0, "efw:<id> was not written while the switch was off");

    // Switch back on at runtime (POST /admin/config): the next sweep refunds and cancels.
    const admin = await adminCookie(service);
    const on = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { efwAutoRefund: true } });
    assert.equal(on.status, 200, await on.clone().text());
    service.clock.now += 20 * 60_000;
    await tick(service);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
  });

  it("a non-plan (team-tier) subscription the invoice names is cancelled too", async () => {
    const { service, stripe } = await world();
    const { session, account, person } = await paidAccount(service, stripe);
    // A second subscription on the account whose row carries a team tier (not a PlanId).
    const teamSub = "sub_team_1";
    const eventAt = Math.floor(service.clock.now / 1000);
    (person as any).ctx.storage.sql.exec(
      "INSERT INTO subscriptions (subscription_id, tier, state, period_end, cancel_at_period_end, seats, payment_failed, trialing, trial_end, customer_id, created_at, state_at) VALUES (?, 'team', 'active', NULL, 0, 1, 0, 0, NULL, ?, ?, ?)",
      teamSub, `cus_1`, service.clock.now, eventAt,
    );
    stripe.subscriptions.set(teamSub, {
      id: teamSub, customer: "cus_1", status: "active", price: "price_team", item: "si_team", quantity: 1,
      current_period_end: stripe.now + 30 * 86_400, cancel_at_period_end: false, latest_invoice: "in_team_1",
      metadata: {}, created: stripe.now, trial_end: null, discounts: [],
    });
    const charge = stripe.charges.get("ch_first_1")!;
    charge.invoice = "in_team_1";
    charge.amount = 2000; charge.amount_refunded = 0; charge.refunded = false; charge.disputed = false;
    const invoice = stripe.invoices.get("in_first_1");
    stripe.invoices.set("in_team_1", { id: "in_team_1", customer: "cus_1", subscription: teamSub, status: "paid", amount_paid: 2000, created: stripe.now, subtotal: 2000, total_discount_amounts: [], charge: "ch_first_1" });
    stripe.invoiceSubs.set("in_team_1", teamSub);
    stripe.efws.push({ id: "issfr_team", object: "radar.early_fraud_warning", charge: "ch_first_1", fraud_type: "unauthorized_use_of_card", actionable: true, created: stripe.now });
    await tick(service);
    assert.equal(stripe.refunds.length, 1);
    assert.equal(stripe.subscriptions.get(teamSub)!.status, "canceled", "the team subscription was cancelled");
    // The plan subscription on the account is untouched (the invoice named the team one).
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "active");
    const funnel = (service.directory().ctx.storage.sql.exec("SELECT id, props FROM funnel_events WHERE id LIKE 'refund%'").toArray() as Array<{ id: string; props: string }>);
    assert.equal(funnel.length, 1);
    assert.match(funnel[0]!.props, /"reason":"efw"/);
    void invoice; void account;
  });
});
