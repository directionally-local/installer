import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { readFreeConfig } from "../src/config.js";
import { USER_EMAILS } from "../src/user-emails.js";
// After the harness: account-object.js loads cloudflare:workers, which the harness resolves.
const { PRO_GRACE_MS } = await import("../src/account-object.js");
const { PROBE_CRON } = await import("../src/probes.js");
const { isEmailExempt } = await import("../src/directory-object.js");
const { classOfKind } = await import("../src/email-budget.js");
const { downgradeDayText } = await import("../src/renewal-emails.js");

/**
 * ENG-1003: the three transactional renewal emails for dl.new plan subscriptions. A failed
 * renewal keeps the paid plan 3 days (PRO_GRACE_MS) then the account is on Free while Stripe
 * retries; a later payment restores it. Customers are told immediately when a renewal payment
 * fails, on day 2 before the downgrade, and when the plan is restored. All gated on
 * RENEWAL_EMAILS (default off).
 */

const DAY = 86_400_000;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, RENEWAL_EMAILS: "true", ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  await service.settle();
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  return { session, signedIn, subscription, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

/** A card trial claimed by email: $0 now, the subscription trialing. */
async function cardTrialAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "tess@example.com") {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId, trial } = (await response.json()) as { sessionId: string; trial: boolean };
  assert.equal(trial, true);
  const session = stripe.startTrial(sessionId, email);
  const signedIn = await emailSignIn(service, email, sessionId);
  await service.settle();
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  return { session, signedIn, subscription, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

function accountObject(service: Service, account: number): any {
  return (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
}

/** A renewal invoice (billing_reason subscription_cycle), as paid-grace.test.ts builds it. */
function renewalInvoice(session: { customer: string | null }, sub: { id: string; metadata: Record<string, string>; current_period_end: number }, id: string, plan: "starter" | "plus" | "max" = "starter") {
  return {
    id,
    customer: session.customer,
    billing_reason: "subscription_cycle",
    total_excluding_tax: PRICES[plan] === PRICES.starter ? 700 : plan === "plus" ? 2000 : 6000,
    parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    lines: { data: [{ price: { id: PRICES[plan] }, amount: 700, period: { end: sub.current_period_end + 30 * 86_400 } }] },
  };
}

const failedSubject = USER_EMAILS.renewal_payment_failed.subject;
const downgradeSubject = USER_EMAILS.renewal_downgrade_soon.subject;
const paidSubject = USER_EMAILS.renewal_paid.subject;
const mails = (service: Service, subject: string | RegExp) => service.calls.userEmail.filter((mail) => (typeof subject === "string" ? mail.subject === subject : subject.test(String(mail.subject))));
const DOWNGRADE_SUBJECT = /^your plan moves to free on \d+ [a-z]{3}$/;
const PAID_SUBJECT = "you're all set, your plan is back";
/** The day as the renewal emails write it: "27 dec", day-first in PST. */
const pstDay = (ms: number) => `${new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", day: "numeric" }).format(new Date(ms))} ${new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "short" }).format(new Date(ms)).toLowerCase()}`;

async function tick(service: Service, at: number): Promise<void> {
  service.clock.now = at;
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, service.env as never);
}

describe("ENG-1003: renewal emails", () => {
  it("(a) invoice.payment_failed renewal sends one email, naming the plan and billing link; redelivery sends nothing more; subscription_create sends none", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    const invoice = renewalInvoice(session, subscription, "in_renew_fail_1", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", invoice, "evt_fail_a_0")).body.outcome, "plan_past_due");
    const sent = mails(service, failedSubject);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "pat@example.com");
    assert.match(String(sent[0]!.text), /your starter plan \(\$7\/month\)/);
    assert.match(String(sent[0]!.text), /https:\/\/dl\.new\/billing/);
    // Redelivery of the same event, and a fresh event id for the same invoice id: nothing more.
    await webhook(service, "invoice.payment_failed", invoice, "evt_fail_a_1");
    await webhook(service, "invoice.payment_failed", invoice, "evt_fail_a_2");
    assert.equal(mails(service, failedSubject).length, 1, "redelivery sends nothing more");
    // A subscription_create invoice (free trial first invoice / checkout) sends none.
    const createInvoice = { ...invoice, id: "in_create_1", billing_reason: "subscription_create" };
    await webhook(service, "invoice.payment_failed", createInvoice, "evt_fail_create_1");
    assert.equal(mails(service, failedSubject).length, 1, "subscription_create sends none");
  });

  it("(b) invoice.paid for the same renewal invoice after the failed one sends renewal_paid; redelivery sends nothing more", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    const invoice = renewalInvoice(session, subscription, "in_renew_paid_1", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", invoice, "evt_fail_paid_1")).body.outcome, "plan_past_due");
    // Paid: a paid invoice carries amount_paid (invoiceAmount reads amount_paid ?? total).
    const paidInvoice = { ...invoice, amount_paid: 700 };
    assert.equal((await webhook(service, "invoice.paid", paidInvoice, "evt_paid_paid_1")).body.outcome, "plan_active");
    const sent = mails(service, PAID_SUBJECT);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.subject, "you're all set, your plan is back");
    assert.match(String(sent[0]!.text), /your starter plan \(\$7\/month\) is active again/);
    assert.match(String(sent[0]!.text), /anything you used on the free plan doesn't count against your week/);
    // Redelivery of the same event and of a fresh event id for the same invoice: nothing more.
    await webhook(service, "invoice.paid", paidInvoice, "evt_paid_paid_1");
    await webhook(service, "invoice.paid", paidInvoice, "evt_paid_paid_2");
    assert.equal(mails(service, PAID_SUBJECT).length, 1, "redelivery sends nothing more");
  });

  it("(b2) a plain renewal invoice.paid on an active subscription sends no renewal_paid email", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    const invoice = { ...renewalInvoice(session, subscription, "in_plain_renew_1", "starter"), amount_paid: 700 };
    assert.equal((await webhook(service, "invoice.paid", invoice, "evt_plain_renew_1")).body.outcome, "plan_active");
    assert.equal(mails(service, PAID_SUBJECT).length, 0);
  });

  it("(c) invoice.paid for a subscription_create invoice sends no renewal_paid email", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    const invoice = { ...renewalInvoice(session, subscription, "in_create_paid_1", "starter"), billing_reason: "subscription_create" };
    await webhook(service, "invoice.paid", invoice);
    assert.equal(mails(service, PAID_SUBJECT).length, 0);
  });

  it("(c2) a card trial's failed first charge sends no renewal_payment_failed email", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await cardTrialAccount(service, stripe, "starter");
    const invoice = renewalInvoice(session, subscription, "in_card_trial_fail_1", "starter");
    const result = await webhook(service, "invoice.payment_failed", invoice, "evt_card_trial_fail_1");
    assert.equal(result.status, 200);
    assert.equal(result.body.outcome, "plan_past_due");
    assert.equal(mails(service, failedSubject).length, 0);
  });

  it("(c3) a card trial's paid first charge sends no renewal_paid email; a later failed renewal does send renewal_payment_failed", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await cardTrialAccount(service, stripe, "starter");
    const firstInvoice = { ...renewalInvoice(session, subscription, "in_card_trial_paid_1", "starter"), amount_paid: 700 };
    assert.equal((await webhook(service, "invoice.paid", firstInvoice, "evt_card_trial_paid_1")).body.outcome, "plan_active");
    assert.equal(mails(service, PAID_SUBJECT).length, 0);
    const failedInvoice = renewalInvoice(session, subscription, "in_card_trial_fail_2", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", failedInvoice, "evt_card_trial_fail_2")).body.outcome, "plan_past_due");
    assert.equal(mails(service, failedSubject).length, 1);
  });

  it("(d) scheduledRenewalDowngradeEmails: day 1 none, day 2 one, idempotent, day 4 still one", async () => {
    const { service, stripe } = await world();
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    const invoice = renewalInvoice(session, subscription, "in_renew_downgrade_1", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    const periodEndMs = subscription.current_period_end * 1000;
    const downgradeAt = periodEndMs + PRO_GRACE_MS;

    // Day 1, just before day 2: nothing.
    await tick(service, downgradeAt - 24 * 3600_000 - 60_000);
    assert.equal(mails(service, DOWNGRADE_SUBJECT).length, 0, "day 1 sends nothing");

    // Day 2: exactly one renewal_downgrade_soon.
    await tick(service, downgradeAt - 12 * 3600_000);
    const sent = mails(service, DOWNGRADE_SUBJECT);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "pat@example.com");
    // Day-first in PST, e.g. "27 dec", matching Joe's final copy.
    const day = pstDay(downgradeAt);
    assert.match(String(sent[0]!.subject), new RegExp(`^your plan moves to free on ${day}$`));
    assert.match(String(sent[0]!.text), /your starter plan \(\$7\/month\)/);
    assert.match(String(sent[0]!.text), new RegExp(`on ${day} your account moves to the free plan \\(deepseek only\\)`));
    assert.doesNotMatch(String(sent[0]!.text), /10m/);

    // Day 2 + 10 min: still one (idempotent).
    await tick(service, downgradeAt - 12 * 3600_000 + 10 * 60_000);
    assert.equal(mails(service, DOWNGRADE_SUBJECT).length, 1, "idempotent");

    // Day 4 (after grace): still one total.
    await tick(service, downgradeAt + DAY);
    assert.equal(mails(service, DOWNGRADE_SUBJECT).length, 1, "window closed");
  });

  it("(d3) the downgrade day is PST and day-first: a downgrade just after midnight UTC is the previous day", async () => {
    // 28 Dec 02:00 UTC is 27 Dec 18:00 PST; a UTC renderer would wrongly say "28 dec".
    assert.equal(downgradeDayText(Date.parse("2026-12-28T02:00:00Z")), "27 dec");
    assert.equal(downgradeDayText(Date.parse("2026-12-28T07:59:00Z")), "27 dec", "23:59 PST is still the 27th");
    assert.equal(downgradeDayText(Date.parse("2026-12-28T08:00:00Z")), "28 dec", "00:00 PST is the 28th");
    const { service, stripe } = await world();
    const downgradeAt = Date.parse("2026-12-28T02:00:00Z");
    // Buy 30 days + the 3-day grace before the downgrade so the period end lands right before it.
    service.clock.now = downgradeAt - PRO_GRACE_MS - 30 * DAY;
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    assert.equal(subscription.current_period_end * 1000 + PRO_GRACE_MS, downgradeAt);
    const invoice = renewalInvoice(session, subscription, "in_renew_pst_day_1", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    await tick(service, downgradeAt - 12 * 3600_000);
    const sent = mails(service, DOWNGRADE_SUBJECT);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.subject, "your plan moves to free on 27 dec");
    assert.match(String(sent[0]!.text), /on 27 dec your account moves to the free plan \(deepseek only\)/);
  });

  it("(d2) an account with a team seat sends no downgrade email", async () => {
    const { service, stripe } = await world();
    const { session, subscription, account } = await paidAccount(service, stripe, "starter");
    const invoice = renewalInvoice(session, subscription, "in_renew_team_1", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    await accountObject(service, account).setTeamSeat({ teamId: "t", tier: "team" });
    const periodEndMs = subscription.current_period_end * 1000;
    await tick(service, periodEndMs + PRO_GRACE_MS - 12 * 3600_000);
    assert.equal(mails(service, DOWNGRADE_SUBJECT).length, 0, "team seat: not going to Free");
  });

  it("(e) the three kinds are exempt from the 2/week cap and transactional", () => {
    for (const kind of ["renewal_payment_failed", "renewal_downgrade_soon", "renewal_paid"] as const) {
      assert.equal(isEmailExempt(kind, false), true, kind);
      assert.equal(classOfKind(kind), "transactional", kind);
    }
  });

  it("(f) a missing email skips quietly: no throw, 0 emails", async () => {
    const { service, stripe } = await world();
    const { session, subscription, account } = await paidAccount(service, stripe, "starter");
    // Clear the account's email so the claim finds none.
    (service.namespaces.DIRECTORY as any).instances.get("directory").state.db.prepare("UPDATE people SET email = NULL WHERE github_id = ?").run(account);
    const invoice = renewalInvoice(session, subscription, "in_renew_noemail_1", "starter");
    const result = await webhook(service, "invoice.payment_failed", invoice);
    assert.equal(result.status, 200);
    assert.equal(mails(service, failedSubject).length, 0);
  });

  it("with RENEWAL_EMAILS off nothing sends", async () => {
    const { service, stripe } = await world({ RENEWAL_EMAILS: "false" });
    const { session, subscription } = await paidAccount(service, stripe, "starter");
    const invoice = renewalInvoice(session, subscription, "in_renew_off_1", "starter");
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    assert.equal(mails(service, failedSubject).length, 0);
    const periodEndMs = subscription.current_period_end * 1000;
    await tick(service, periodEndMs + PRO_GRACE_MS - 12 * 3600_000);
    assert.equal(mails(service, DOWNGRADE_SUBJECT).length, 0);
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(mails(service, PAID_SUBJECT).length, 0);
  });
});
