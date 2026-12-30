import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { accountIdOf, parseAccountId } from "../src/accounts.js";
import { PROBE_CRON } from "../src/probes.js";
import { reconcileSubscriptions, type StripePlanSubscription, type SubscriptionMirrorRow } from "../src/paid-reconcile.js";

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

  it("ENG-1221: a synthetic or internal paid row with no Stripe subscription produces no drift", () => {
    // A test account put on a paid plan by a live check: dl says active, Stripe has never heard of it.
    const drift = reconcileSubscriptions([{ ...mirror(7, "active"), excluded: true }], []);
    assert.equal(drift.ok, true);
    assert.deepEqual(drift.dlOnly, []);
    assert.deepEqual(drift.stripeOnly, []);
    assert.deepEqual(drift.statusMismatch, []);
  });

  it("ENG-1221: real accounts are still compared when an excluded account sits beside them", () => {
    const drift = reconcileSubscriptions([{ ...mirror(7, "active"), excluded: true }, mirror(9, "active")], []);
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.dlOnly, [{ account: 9, state: "active" }]);
  });

  it("ENG-1221: an excluded account's own Stripe subscription is not counted either way", () => {
    // A stale live sub on an excluded account is not drift; a live sub on a real account with no row still is.
    const drift = reconcileSubscriptions(
      [{ ...mirror(7, "active"), excluded: true }, { ...mirror(8, "canceled"), excluded: true }],
      [sub("sub_excluded", "active", 7), sub("sub_real", "active", 9)],
    );
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.stripeOnly, [{ subscriptionId: "sub_real", account: 9, status: "active" }]);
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

  it("ENG-1221: a synthetic and an internal account on a paid plan with no Stripe sub are not drift, a real one still is", async () => {
    const { service } = await world({
      PILOT_SIGNUP: "1",
      PILOT_EMAILS: "@synthetic.dl.new, real-user@example.com",
      OPENROUTER_API_KEY: "k",
      GLOBAL_WEEKLY_USD_CAP: "250",
      GLOBAL_TOTAL_USD_CAP: "1000",
    });
    const sql = () => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { storage: { sql: { exec(sql: string, ...args: unknown[]): unknown } } } }).state.storage.sql;
    const directory = service.directory() as unknown as {
      mirrorSubscription(input: { githubId: number; state: string; periodEnd: number | null; eventAt: number }): Promise<void>;
    };

    // The synthetic monitor's account: a real signed-up Free account with an @synthetic.dl.new
    // address (via the pilot sign-up path), then put on a paid plan with no Stripe sub and mirrored active.
    const synthetic = await emailSignIn(service, "synthetic-check@synthetic.dl.new");
    const syntheticAccount = parseAccountId(synthetic.account.accountId)!;
    await directory.mirrorSubscription({ githubId: syntheticAccount, state: "active", periodEnd: null, eventAt: service.clock.now });

    // An internal service account (internal_accounts row), mirrored active with no Stripe sub.
    const internalAccount = syntheticAccount + 1;
    sql().exec("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, ?)", internalAccount, "internal-agent", "admin", service.clock.now, "admin");
    sql().exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", internalAccount, "internal-agent", service.clock.now, 1);
    await directory.mirrorSubscription({ githubId: internalAccount, state: "active", periodEnd: null, eventAt: service.clock.now });

    await tick(service);
    assert.equal(driftAlerts(service).length, 0, "excluded accounts are not drift");

    // A genuinely drifted real account (active on dl, no Stripe sub) is still alerted, without the excluded ones.
    const real = await emailSignIn(service, "real-user@example.com");
    const realAccount = parseAccountId(real.account.accountId)!;
    assert.ok(realAccount !== syntheticAccount);
    await directory.mirrorSubscription({ githubId: realAccount, state: "active", periodEnd: null, eventAt: service.clock.now });
    service.clock.now += 60 * 60_000 + 1;
    await tick(service);
    const alerts = driftAlerts(service);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0]!.body.includes(accountIdOf(realAccount)));
    assert.ok(!alerts[0]!.body.includes(accountIdOf(syntheticAccount)));
    assert.ok(!alerts[0]!.body.includes(accountIdOf(internalAccount)));
  });
});
