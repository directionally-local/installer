import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { accountIdOf, parseAccountId } from "../src/accounts.js";
import { PROBE_CRON } from "../src/probes.js";
import { reconcileExcluded, reconcileSubscriptions, type StripePlanSubscription, type SubscriptionMirrorRow } from "../src/paid-reconcile.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-873: hourly Stripe-to-dl subscription reconciliation (read-only, alert-only on drift).
 */

const ALERT_SUBJECT = "Subject: dl.new: subscription drift";

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ALERT_EMAIL_TO: "owner@example.com", ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

/** The 10-minute tick. */
async function tick(service: Service): Promise<void> {
  await (service.handler as unknown as { scheduled(c: { cron: string; scheduledTime: number }, e: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env as never);
}

function driftAlerts(service: Service): Array<{ subject: string; body: string }> {
  return service.calls.emails
    .filter((m) => m.raw.includes(ALERT_SUBJECT))
    .map((message) => {
      const [head, body = ""] = message.raw.split("\r\n\r\n");
      return { subject: /^Subject: (.*)$/m.exec(head!)?.[1] ?? "", body: Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8") };
    });
}

function stripeListings(service: Service): number {
  return service.calls.stripe.filter((c) => c.path === "/v1/subscriptions").length;
}

async function claimedAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "sub@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, account: parseAccountId(signedIn.account.accountId)! };
}

describe("ENG-873: reconcileSubscriptions (pure)", () => {
  const mirror = (githubId: number, state: string): SubscriptionMirrorRow => ({ githubId, state, periodEnd: null });
  const sub = (subscriptionId: string, status: string, account: number | null): StripePlanSubscription => ({ subscriptionId, status, account });

  it("ok when mirror active matches Stripe active", () => {
    const drift = reconcileSubscriptions([mirror(7, "active")], [sub("sub_1", "active", 7)]);
    assert.equal(drift.ok, true);
    assert.deepEqual(drift.stripeOnly, []);
    assert.deepEqual(drift.dlOnly, []);
    assert.deepEqual(drift.statusMismatch, []);
  });

  it("ok when Stripe trialing matches dl active", () => {
    const drift = reconcileSubscriptions([mirror(7, "active")], [sub("sub_1", "trialing", 7)]);
    assert.equal(drift.ok, true);
  });

  it("stripeOnly for unmapped (account null) and for an account missing from the mirror", () => {
    const drift = reconcileSubscriptions([mirror(7, "active")], [sub("sub_1", "active", 7), sub("sub_ghost", "active", null), sub("sub_other", "past_due", 9)]);
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.stripeOnly, [
      { subscriptionId: "sub_ghost", account: null, status: "active" },
      { subscriptionId: "sub_other", account: 9, status: "past_due" },
    ]);
    assert.deepEqual(drift.dlOnly, []);
    assert.deepEqual(drift.statusMismatch, []);
  });

  it("dlOnly when the mirror is active but Stripe has no live plan subscription", () => {
    const drift = reconcileSubscriptions([mirror(7, "active")], []);
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.dlOnly, [{ account: 7, state: "active" }]);
    assert.deepEqual(drift.stripeOnly, []);
    assert.deepEqual(drift.statusMismatch, []);
  });

  it("statusMismatch when Stripe is past_due and dl is active", () => {
    const drift = reconcileSubscriptions([mirror(7, "active")], [sub("sub_1", "past_due", 7)]);
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.statusMismatch, [{ account: 7, stripe: "past_due", dl: "active" }]);
  });

  it("statusMismatch when Stripe is active and dl is past_due", () => {
    const drift = reconcileSubscriptions([mirror(7, "past_due")], [sub("sub_1", "active", 7)]);
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.statusMismatch, [{ account: 7, stripe: "active", dl: "past_due" }]);
  });

  it("reconcileExcluded drops the excluded accounts and leaves the rest alone (ENG-1221)", () => {
    const rows = [mirror(7, "active"), mirror(8, "active"), mirror(9, "past_due")];
    assert.deepEqual(reconcileExcluded(rows, [8, 9]).map((row) => row.githubId), [7]);
    assert.deepEqual(reconcileExcluded(rows, []).map((row) => row.githubId), [7, 8, 9]);
    // A synthetic paid row with no Stripe subscription produces no drift once excluded.
    const drift = reconcileSubscriptions(reconcileExcluded([mirror(7, "active"), mirror(8, "active")], [8]), [sub("sub_1", "active", 7)]);
    assert.equal(drift.ok, true);
    assert.deepEqual(drift.dlOnly, []);
  });
});

describe("ENG-873: runSubscriptionReconcile (cron integration)", () => {
  it("case 1: no drift sends no alert, and still none an hour later", async () => {
    const { service, stripe } = await world();
    await claimedAccount(service, stripe);
    await tick(service);
    assert.equal(driftAlerts(service).length, 0);
    service.clock.now += 60 * 60_000 + 1;
    await tick(service);
    assert.equal(driftAlerts(service).length, 0);
  });

  it("case 2: stripeOnly alerts once, respects the hourly and daily guards, and clears when the ghost is gone", async () => {
    const { service, stripe } = await world();
    await claimedAccount(service, stripe);
    await tick(service);
    assert.equal(driftAlerts(service).length, 0);

    service.clock.now += 2 * 60 * 60_000;
    const ghost = await buy(service, stripe, "plus", "ghost@example.com");
    assert.ok(ghost.subscription);
    await tick(service);
    const alerts = driftAlerts(service);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0]!.body.includes(ghost.subscription));
    assert.ok(alerts[0]!.body.includes("Stripe only"));

    // Same hour: the hourly guard skips the Stripe listing and sends no alert.
    const listings = stripeListings(service);
    await tick(service);
    assert.equal(driftAlerts(service).length, 1);
    assert.equal(stripeListings(service), listings);

    // Still the same drift, more than an hour later but within the daily signature window: no new alert.
    service.clock.now += 23 * 60 * 60_000;
    await tick(service);
    assert.equal(driftAlerts(service).length, 1);
    assert.ok(stripeListings(service) > listings, "the hourly reconcile ran");

    // Ghost gone: no drift, no alert.
    stripe.subscriptions.delete(ghost.subscription!);
    service.clock.now += 2 * 60 * 60_000;
    await tick(service);
    assert.equal(driftAlerts(service).length, 1);
  });

  it("case 3: dlOnly alerts when Stripe cancels a subscription without a webhook", async () => {
    const { service, stripe } = await world();
    const { session, account } = await claimedAccount(service, stripe);
    stripe.subscriptions.get(session.subscription!)!.status = "canceled";
    service.clock.now += 60 * 60_000;
    await tick(service);
    const alerts = driftAlerts(service);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0]!.body.includes("dl only"));
    assert.ok(alerts[0]!.body.includes(accountIdOf(account)));
  });

  it("case 4: statusMismatch alerts when Stripe is past_due and dl is active", async () => {
    const { service, stripe } = await world();
    const { session } = await claimedAccount(service, stripe);
    stripe.subscriptions.get(session.subscription!)!.status = "past_due";
    service.clock.now += 60 * 60_000;
    await tick(service);
    const alerts = driftAlerts(service);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0]!.body.includes("Status differs"));
  });

  it("case 5: an unclaimed paid Checkout is not drift", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "starter", "unclaimed@example.com");
    const result = await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_rec_unclaimed");
    assert.equal(result.status, 200);
    await tick(service);
    assert.equal(driftAlerts(service).length, 0);
  });

  it("case 6: a @synthetic.dl.new test account on a paid plan is not drift (ENG-1221)", async () => {
    const { service } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "@synthetic.dl.new" });
    const email = "synthetic-live-check@synthetic.dl.new";
    const signedIn = await emailSignIn(service, email);
    const account = parseAccountId(signedIn.account.accountId)!;
    // The live check puts the account on a paid plan with no Stripe subscription: the mirror row
    // the reconcile reads (what a completed Checkout's webhook writes, with no Stripe side).
    await service.directory().mirrorSubscription({ githubId: account, state: "active", periodEnd: null, eventAt: Math.floor(service.clock.now / 1000) });
    assert.equal((await service.directory().subscriptionMirror()).some((row: { githubId: number }) => row.githubId === account), true, "mirror has the synthetic paid row");
    await tick(service);
    assert.equal(driftAlerts(service).length, 0);
  });

  it("case 7: an internal service account on a paid plan is not drift either (ENG-1221)", async () => {
    const { service } = await world();
    const admin = await adminCookie(service);
    const made = await service.request("POST", "/admin/internal-accounts", { headers: { cookie: admin }, body: { name: "reconcile-check" } });
    assert.equal(made.status, 201, await made.clone().text());
    const account = ((await made.json()) as { account: { githubId: number } }).account.githubId;
    await service.directory().mirrorSubscription({ githubId: account, state: "active", periodEnd: null, eventAt: Math.floor(service.clock.now / 1000) });
    await tick(service);
    assert.equal(driftAlerts(service).length, 0);
  });

  it("case 8: a real account with no Stripe subscription still alerts (the exclusion is not a blanket)", async () => {
    const { service } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "real-customer@example.com" });
    const signedIn = await emailSignIn(service, "real-customer@example.com");
    const account = parseAccountId(signedIn.account.accountId)!;
    await service.directory().mirrorSubscription({ githubId: account, state: "active", periodEnd: null, eventAt: Math.floor(service.clock.now / 1000) });
    await tick(service);
    const alerts = driftAlerts(service);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0]!.body.includes("dl only"));
    assert.ok(alerts[0]!.body.includes(accountIdOf(account)));
  });
});
