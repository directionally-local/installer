import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig } from "../src/config.js";
import { planLimits } from "../src/plans.js";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { emailSignIn, FakeStripe, PAID_VARS, TEAM_PRICES, TEAM_VARS, webhook, type SessionResponse } from "./paid-fixtures.js";

/**
 * ENG-189 slice 4: team checkout. dl.new/teams picks a tier and seats; Checkout is one
 * subscription with quantity = seats at the tier's Price, monthly only (no coupon, no trial). The
 * claim creates the team in the same request, the owner on seat 1. Seats and tiers move up now
 * (prorated) and down at the period end; cancel holds to the period end; a failed payment marks
 * the team past due; a canceled subscription ends every seat and archives the team.
 */

const VARS = {
  ...PAID_VARS,
  ...TEAM_VARS,
  OPEN_ADMISSION: "true",
  DL_ONLY: "false",
  PAID_PLANS: "true",
  LUMINAL_API_KEY: "<redacted>",
  // The pilot sign-up lets an email sign-in make an account (as team-invites.test.ts does).
  PILOT_SIGNUP: "true",
  PILOT_EMAILS: "@example.com",
};

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...VARS, ...vars }, { userEmail: true });
  const stripe = new FakeStripe(service);
  const admin = await adminCookie(service);
  return { service, stripe, admin };
}

const web = (service: Service, token: string, method: string, path: string, body?: unknown) =>
  service.request(method, path, { token, ...(body === undefined ? {} : { body }) });

const teamAdmin = (service: Service, cookie: string, method: string, path: string, body?: unknown) =>
  service.request(method, `/admin/teams${path}`, { headers: { cookie }, ...(body === undefined ? {} : { body }) });

const errorOf = async (response: Response) => ((await response.json()) as { error: Record<string, any> }).error;

function accountNumber(body: SessionResponse): number {
  return parseAccountId(body.account.accountId)!;
}

/** An account's own object, named as the service names it (acct:<n> for dl.new's, gh:<n> otherwise). */
function accountObject(service: Service, account: number): any {
  return service.namespaces.ACCOUNT!.getByName(accountObjectName(account));
}

/** Starts a team Checkout and returns the fake session id. */
async function startTeamCheckout(service: Service, token: string, tier: string, seats: number): Promise<string> {
  const response = await web(service, token, "POST", "/web/team/checkout", { tier, seats });
  assert.equal(response.status, 200, await response.clone().text());
  const { url } = (await response.json()) as { url: string };
  const match = /cs_test_[A-Za-z0-9]+/.exec(url);
  assert.ok(match, url);
  return match[0];
}

/** Checkout, pay it in the fake Stripe, then claim it. */
async function buyTeam(service: Service, stripe: FakeStripe, token: string, tier = "team", seats = 2, email = "owner@example.com") {
  const sessionId = await startTeamCheckout(service, token, tier, seats);
  stripe.pay(sessionId, email);
  const response = await web(service, token, "POST", "/web/team/claim", { sessionId });
  assert.equal(response.status, 200, await response.clone().text());
  return { sessionId, body: (await response.json()) as any };
}

/** An invoice for a subscription, as Stripe sends it (the subscription's metadata on it). */
function invoiceFor(stripe: FakeStripe, subscription: any, options: { id?: string; amount?: number; periodEnd?: number; billingReason?: string } = {}) {
  const amount = options.amount ?? 10000;
  return {
    id: options.id ?? `in_${Math.random().toString(36).slice(2)}`,
    customer: subscription.customer,
    billing_reason: options.billingReason ?? "subscription_cycle",
    total_excluding_tax: amount,
    parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
    lines: { data: [{ price: { id: subscription.price }, amount, period: { end: options.periodEnd ?? subscription.current_period_end } }] },
  };
}

/** The token in the last invite email to `to`. */
function inviteToken(service: Service, to: string): string {
  const message = [...service.calls.userEmail].reverse().find((entry) => entry.to === to);
  assert.ok(message, `no email to ${to}`);
  const match = /https:\/\/dl\.new\/join\?token=([A-Za-z0-9_-]+)/.exec(String(message.text));
  assert.ok(match, String(message.text));
  return match[1]!;
}

describe("team checkout (ENG-189 slice 4)", () => {
  it("is one subscription, quantity = seats, at the tier's Price, with no coupon and no trial", async () => {
    const { service } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const sessionId = await startTeamCheckout(service, owner.token, "team_plus", 3);
    assert.match(sessionId, /^cs_test_/);

    const call = service.calls.stripe.find((entry) => entry.method === "POST" && entry.path === "/v1/checkout/sessions")!;
    assert.equal(call.form.get("mode"), "subscription");
    assert.equal(call.form.get("line_items[0][price]"), TEAM_PRICES.team_plus);
    assert.equal(call.form.get("line_items[0][quantity]"), "3");
    // Monthly only: no coupon, no promotion-code field, no trial keys at all.
    assert.equal(call.form.get("discounts[0][coupon]"), null);
    assert.equal(call.form.get("allow_promotion_codes"), null);
    assert.equal(call.form.get("subscription_data[trial_period_days]"), null);
    assert.equal(call.form.get("subscription_data[trial_settings][end_behavior][missing_payment_method]"), null);
    assert.equal(call.form.get("payment_method_collection"), null);
    // The tier rides on the session and the subscription.
    assert.equal(call.form.get("metadata[product]"), "team");
    assert.equal(call.form.get("metadata[team_tier]"), "team_plus");
    assert.equal(call.form.get("subscription_data[metadata][product]"), "team");
    assert.equal(call.form.get("subscription_data[metadata][team_tier]"), "team_plus");
    // Back to the account page's team step.
    assert.equal(call.form.get("success_url"), "https://dl.new/account?session_id={CHECKOUT_SESSION_ID}&team=1");
  });

  it("claims into a team with the owner on seat 1 and the tier's allowances; a second claim is idempotent", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    const { sessionId, body } = await buyTeam(service, stripe, owner.token, "team", 3);

    assert.equal(body.team.tier, "team");
    assert.equal(body.team.tierName, "Team");
    assert.equal(body.team.seats, 3);
    assert.equal(body.paidSeats, 3);
    assert.equal(body.team.subscription.status, "active");
    assert.equal(body.team.subscription.pastDue, false);

    const state = await accountObject(service, account).planState(service.clock.now);
    assert.equal(state.tier, "team");
    assert.ok(state.team?.id);
    const config = readFreeConfig(service.env);
    const limits = Object.fromEntries(planLimits("team", config).map((limit) => [limit.model, limit.realTokens]));
    assert.equal(limits[MODEL], 2_000_000_000);

    const found = await service.directory().team(state.team.id);
    assert.equal(found.members.length, 1);
    assert.equal(found.members[0].account, account);
    assert.equal(found.members[0].seat, 1);
    assert.equal(found.members[0].role, "owner");

    // The same session again: the same team, no second one.
    const again = await web(service, owner.token, "POST", "/web/team/claim", { sessionId });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(((await again.json()) as any).team.seats, 3);
    assert.equal((await service.directory().teams()).length, 1);
  });

  it("answers the same team to two claim requests at once (a double click on the success page)", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const sessionId = await startTeamCheckout(service, owner.token, "team", 2);
    stripe.pay(sessionId, "owner@example.com");
    const [first, second] = await Promise.all([
      web(service, owner.token, "POST", "/web/team/claim", { sessionId }),
      web(service, owner.token, "POST", "/web/team/claim", { sessionId }),
    ]);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(((await first.json()) as any).team.seats, 2);
    assert.equal(((await second.json()) as any).team.seats, 2);
    assert.equal((await service.directory().teams()).length, 1, "one team, not two");
  });

  it("refuses an owner who already owns or is on a team, bad seat counts, and billing off", async () => {
    const { service, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await service.signIn({ id: 101, login: "bob" });

    // Seats 0 and 101 are refused.
    for (const seats of [0, 101]) {
      const refused = await web(service, owner.token, "POST", "/web/team/checkout", { tier: "team", seats });
      assert.equal(refused.status, 400, await refused.clone().text());
      assert.equal((await errorOf(refused)).code, "invalid_seats");
    }

    // Already on a team (a manual one, made by an admin).
    const made = await teamAdmin(service, admin, "POST", "", { owner: account, tier: "team", seats: 2 });
    assert.equal(made.status, 201, await made.clone().text());
    const onTeam = await web(service, owner.token, "POST", "/web/team/checkout", { tier: "team", seats: 2 });
    assert.equal(onTeam.status, 409, await onTeam.clone().text());
    assert.equal((await errorOf(onTeam)).code, "already_in_team");

    // Already owns a team: a second admin create is refused.
    const second = await teamAdmin(service, admin, "POST", "", { owner: account, tier: "team", seats: 2 });
    assert.equal(second.status, 409, await second.clone().text());
    assert.equal((await errorOf(second)).code, "owner_has_team");

    // Billing off: no team Prices.
    const off = await createService({ ...PAID_VARS, OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", LUMINAL_API_KEY: "<redacted>", PILOT_SIGNUP: "true", PILOT_EMAILS: "@example.com" }, { userEmail: true });
    const other = await emailSignIn(off, "other@example.com");
    const unavailable = await web(off, other.token, "POST", "/web/team/checkout", { tier: "team", seats: 2 });
    assert.equal(unavailable.status, 503, await unavailable.clone().text());
    assert.equal((await errorOf(unavailable)).code, "billing_unavailable");
  });

  it("adds a seat: Stripe gets quantity seats+1 with proration always_invoice, then the Directory", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team", 2);
    const team = (await service.directory().teamOf(account))!;

    const response = await web(service, owner.token, "POST", "/web/team/seats", { seats: 3 });
    assert.equal(response.status, 200, await response.clone().text());
    const call = [...service.calls.stripe].reverse().find((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`)!;
    assert.equal(call.form.get("items[0][quantity]"), "3");
    assert.equal(call.form.get("proration_behavior"), "always_invoice");
    const view = ((await response.json()) as any).team;
    assert.equal(view.seats, 3);
    assert.equal((await service.directory().team(team.id))!.team.seats, 3);
  });

  it("schedules a seat decrease: Stripe is not changed now, and the next invoice.paid ends the last seats", async () => {
    const { service, stripe, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await service.signIn({ id: 101, login: "bob" });
    await service.signIn({ id: 102, login: "carol" });
    await buyTeam(service, stripe, owner.token, "team", 3);
    const team = (await service.directory().teamOf(account))!;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 102 })).status, 200);

    const subscriptionWrites = () => service.calls.stripe.filter((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`).length;
    const before = subscriptionWrites();
    const response = await web(service, owner.token, "POST", "/web/team/seats", { seats: 1 });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(subscriptionWrites(), before, "no Stripe call for a decrease now");
    const view = ((await response.json()) as any).team;
    assert.equal(view.seats, 3, "the seats hold this period");
    assert.equal(view.members.length, 3);

    // The renewal: the pending decrease applies and the last seats end.
    const subscription = stripe.subscriptions.get(team.subscriptionId!)!;
    service.clock.now = subscription.current_period_end * 1000 + 1;
    const invoice = invoiceFor(stripe, subscription, { periodEnd: subscription.current_period_end + 30 * 86_400 });
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "team_active");

    const after = (await service.directory().team(team.id))!;
    assert.equal(after.team.seats, 1);
    assert.equal(after.members.length, 1);
    assert.equal(after.members[0].account, account);
    for (const id of [101, 102]) assert.equal((await accountObject(service, id).planState(service.clock.now)).tier, "none");
    assert.equal((await accountObject(service, account).planState(service.clock.now)).tier, "team");
  });

  it("upgrades a tier prorated now, and a downgrade schedules the lower price at the renewal", async () => {
    const { service, stripe, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await service.signIn({ id: 101, login: "bob" });
    await buyTeam(service, stripe, owner.token, "team", 2);
    const team = (await service.directory().teamOf(account))!;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    const up = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team_plus" });
    assert.equal(up.status, 200, await up.clone().text());
    const call = [...service.calls.stripe].reverse().find((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`)!;
    assert.equal(call.form.get("items[0][price]"), TEAM_PRICES.team_plus);
    assert.equal(call.form.get("proration_behavior"), "always_invoice");
    for (const id of [account, 101]) assert.equal((await accountObject(service, id).planState(service.clock.now)).tier, "team_plus");

    // A downgrade tells Stripe too: a schedule holds the plus price until the period end, then team.
    const subscription = stripe.subscriptions.get(team.subscriptionId!)!;
    const down = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team" });
    assert.equal(down.status, 200, await down.clone().text());
    const created = service.calls.stripe.find((entry) => entry.method === "POST" && entry.path === "/v1/subscription_schedules")!;
    assert.equal(created.form.get("from_subscription"), team.subscriptionId);
    const scheduleId = [...stripe.schedules.keys()][0]!;
    const phases = service.calls.stripe.find((entry) => entry.method === "POST" && entry.path === `/v1/subscription_schedules/${scheduleId}`)!;
    assert.equal(phases.form.get("end_behavior"), "release");
    assert.equal(phases.form.get("phases[0][items][0][price]"), TEAM_PRICES.team_plus, "phase 1 is the price billed now");
    assert.equal(phases.form.get("phases[0][items][0][quantity]"), "2");
    assert.equal(phases.form.get("phases[0][end_date]"), String(subscription.current_period_end), "Stripe's phase end, not ours");
    assert.equal(phases.form.get("phases[0][proration_behavior]"), "none");
    assert.equal(phases.form.get("phases[1][items][0][price]"), TEAM_PRICES.team, "phase 2 is the lower tier");
    assert.equal(phases.form.get("phases[1][items][0][quantity]"), "2");
    assert.equal(phases.form.get("phases[1][end_date]"), null);

    // The Directory is a display copy of what Stripe now holds: the tier holds this period.
    const view = ((await down.json()) as any).team;
    assert.equal(view.tier, "team_plus", "the tier holds this period");
    assert.equal(view.tierPending, "team");
    assert.equal(view.tierPendingAt, subscription.current_period_end * 1000);
    const stored = (await service.directory().team(team.id))!.team;
    assert.equal(stored.tier, "team_plus");
    assert.equal(stored.tierPending, "team");
    for (const id of [account, 101]) assert.equal((await accountObject(service, id).planState(service.clock.now)).tier, "team_plus");

    // The renewal: Stripe bills the team price, and invoice.paid applies the downgrade.
    service.clock.now = subscription.current_period_end * 1000 + 1;
    subscription.price = TEAM_PRICES.team;
    const invoice = invoiceFor(stripe, subscription, { periodEnd: subscription.current_period_end + 30 * 86_400 });
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "team_active");
    const after = (await service.directory().team(team.id))!.team;
    assert.equal(after.tier, "team");
    assert.equal(after.tierPending, null);
    for (const id of [account, 101]) assert.equal((await accountObject(service, id).planState(service.clock.now)).tier, "team");
  });

  it("answers 502 and changes nothing when Stripe refuses the downgrade schedule", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team_plus", 2);
    const team = (await service.directory().teamOf(account))!;
    stripe.failSchedule = true;
    const down = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team" });
    assert.equal(down.status, 502);
    assert.equal((await errorOf(down)).code, "billing_error");
    // Nothing changed: no pending tier, the members stay on plus.
    const after = (await service.directory().team(team.id))!.team;
    assert.equal(after.tier, "team_plus");
    assert.equal(after.tierPending, null);
    assert.equal((await accountObject(service, account).planState(service.clock.now)).tier, "team_plus");
  });

  it("a second downgrade releases the first schedule and ends on the newest tier", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team_max", 2);
    const team = (await service.directory().teamOf(account))!;

    const first = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team_plus" });
    assert.equal(first.status, 200, await first.clone().text());
    const [firstScheduleId] = [...stripe.schedules.keys()];
    assert.ok(firstScheduleId, "the first downgrade scheduled the lower price");

    const second = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team" });
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(stripe.schedules.get(firstScheduleId!)!.released, true, "the old schedule is released");
    const newest = [...stripe.schedules.values()].reverse()[0]!;
    assert.equal(stripe.schedules.size, 2);
    assert.equal(newest.phases.length, 2, "one phase now, one at the renewal");
    assert.equal(newest.phases[0]!.items[0]!.price, TEAM_PRICES.team_max);
    assert.equal(newest.phases[1]!.items[0]!.price, TEAM_PRICES.team);
    const view = ((await second.json()) as any).team;
    assert.equal(view.tier, "team_max");
    assert.equal(view.tierPending, "team");
  });

  it("a downgrade then an upgrade bills prorated now and releases the schedule", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team_max", 2);
    const team = (await service.directory().teamOf(account))!;

    const down = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team_plus" });
    assert.equal(down.status, 200, await down.clone().text());
    const scheduleId = [...stripe.schedules.keys()][0]!;

    const up = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team_max" });
    assert.equal(up.status, 200, await up.clone().text());
    assert.equal(stripe.schedules.get(scheduleId)!.released, true, "the schedule is released before the price change");
    const call = [...service.calls.stripe].reverse().find((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`)!;
    assert.equal(call.form.get("items[0][price]"), TEAM_PRICES.team_max);
    assert.equal(call.form.get("proration_behavior"), "always_invoice");
    const stored = (await service.directory().team(team.id))!.team;
    assert.equal(stored.tier, "team_max");
    assert.equal(stored.tierPending, null);
  });

  it("answers 502 and attempts no price change when Stripe refuses the schedule release", async () => {
    const { service, stripe } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team_max", 2);
    const team = (await service.directory().teamOf(account))!;
    const down = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team_plus" });
    assert.equal(down.status, 200, await down.clone().text());

    const before = service.calls.stripe.filter((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`).length;
    stripe.failScheduleRelease = true;
    const up = await web(service, owner.token, "POST", "/web/team/tier", { tier: "team_max" });
    assert.equal(up.status, 502);
    assert.equal((await errorOf(up)).code, "billing_error");
    const after = service.directory().team(team.id);
    assert.equal((await after)!.team.tier, "team_max");
    assert.equal((await after)!.team.tierPending, "team_plus");
    const writes = service.calls.stripe.filter((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`).length;
    assert.equal(writes, before, "the release failed before any price change was attempted");
  });

  it("cancels at the period end, then a deleted subscription ends every seat and archives the team", async () => {
    const { service, stripe, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await service.signIn({ id: 101, login: "bob" });
    await buyTeam(service, stripe, owner.token, "team", 2);
    const team = (await service.directory().teamOf(account))!;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    const cancelled = await web(service, owner.token, "POST", "/web/team/cancel");
    assert.equal(cancelled.status, 200, await cancelled.clone().text());
    const call = [...service.calls.stripe].reverse().find((entry) => entry.method === "POST" && entry.path === `/v1/subscriptions/${team.subscriptionId}`)!;
    assert.equal(call.form.get("cancel_at_period_end"), "true");
    const view = ((await cancelled.json()) as any).team;
    assert.equal(view.subscription.cancelAtPeriodEnd, true);
    assert.equal(view.members.length, 2, "the seats hold to the period end");
    assert.equal((await service.directory().team(team.id))!.team.cancelAtPeriodEnd, true);

    const subscription = stripe.subscriptions.get(team.subscriptionId!)!;
    const deleted = await webhook(service, "customer.subscription.deleted", { ...stripe.subscriptionObject(subscription), status: "canceled" });
    assert.equal(deleted.body.outcome, "team_canceled");
    const after = (await service.directory().team(team.id))!;
    assert.equal(after.members.length, 0);
    assert.ok(after.team.archivedAt !== null, "the team is archived, not deleted");
    for (const id of [account, 101]) assert.equal((await accountObject(service, id).planState(service.clock.now)).tier, "none");
  });

  it("marks a team past due on a failed invoice, and the invite page and join answer say so", async () => {
    const { service, stripe, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team", 2);
    const team = (await service.directory().teamOf(account))!;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "member@example.com" })).status, 201);
    const token = inviteToken(service, "member@example.com");

    const subscription = stripe.subscriptions.get(team.subscriptionId!)!;
    const failed = await webhook(service, "invoice.payment_failed", invoiceFor(stripe, subscription, { id: "in_failed" }));
    assert.equal(failed.body.outcome, "team_past_due");
    assert.equal((await service.directory().team(team.id))!.team.pastDue, true);

    const invite = await service.request("GET", `/web/team/invite/${token}`);
    assert.equal(invite.status, 200, await invite.clone().text());
    assert.equal(((await invite.json()) as any).teamStatus, "past_due");

    const member = await emailSignIn(service, "member@example.com");
    const joined = await web(service, member.token, "POST", "/web/team/join", { token });
    assert.equal(joined.status, 200, await joined.clone().text());
    const body = (await joined.json()) as any;
    assert.equal(body.team.status, "past_due");
    assert.equal(body.team.note, "this team's payment hasn't gone through, so your seat isn't active yet. it isn't a charge to you.");
    // The seat is not active yet: the membership holds, the tier waits for a paid invoice.
    assert.equal((await accountObject(service, accountNumber(member)).planState(service.clock.now)).tier, "none");

    // A paid invoice clears it and puts every member on the team tier.
    service.clock.now += 60_000;
    const paid = await webhook(service, "invoice.paid", invoiceFor(stripe, subscription, { id: "in_paid" }));
    assert.equal(paid.body.outcome, "team_active");
    assert.equal((await service.directory().team(team.id))!.team.pastDue, false);
    assert.equal((await accountObject(service, accountNumber(member)).planState(service.clock.now)).tier, "team");
  });

  it("reports paid seats against open seats and invites, and never reconciles; a manual team has no mismatch", async () => {
    const { service, stripe, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await service.signIn({ id: 101, login: "bob" });
    await buyTeam(service, stripe, owner.token, "team", 2);
    const team = (await service.directory().teamOf(account))!;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    // Paid 2, open 2: no mismatch.
    const before = ((await (await teamAdmin(service, admin, "GET", `/${team.id}`)).json()) as any).team;
    assert.equal(before.subscription.paidSeats, 2);
    assert.equal(before.seatMismatch, false);

    // An admin increase changes the Directory only: Stripe still has 2 paid seats.
    const increased = await teamAdmin(service, admin, "POST", `/${team.id}/seats`, { seats: 3 });
    assert.equal(increased.status, 200, await increased.clone().text());
    const adminView = ((await increased.json()) as any).team;
    assert.equal(adminView.seats, 3);
    assert.equal(adminView.subscription.paidSeats, 2);
    assert.equal(adminView.seatMismatch, true);
    const ownerView = ((await (await web(service, owner.token, "GET", "/web/team")).json()) as any).team;
    assert.equal(ownerView.paidSeats, 2);
    assert.equal(ownerView.seatMismatch, true);
    // Nothing reconciled: Stripe's quantity is still 2.
    assert.equal(stripe.subscriptions.get(team.subscriptionId!)!.quantity, 2);

    // A manual team (no subscription) reports no mismatch.
    await service.signIn({ id: 102, login: "carol" });
    const manual = ((await (await teamAdmin(service, admin, "POST", "", { owner: 102, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal(manual.subscription, null);
    assert.equal(manual.seatMismatch, false);
  });

  it("refuses a second team for the same owner", async () => {
    const { service, stripe, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const account = accountNumber(owner);
    await buyTeam(service, stripe, owner.token, "team", 2);

    const again = await web(service, owner.token, "POST", "/web/team/checkout", { tier: "team", seats: 2 });
    assert.equal(again.status, 409, await again.clone().text());
    assert.equal((await errorOf(again)).code, "already_in_team");
    const adminAgain = await teamAdmin(service, admin, "POST", "", { owner: account, tier: "team", seats: 2 });
    assert.equal(adminAgain.status, 409, await adminAgain.clone().text());
    assert.equal((await errorOf(adminAgain)).code, "owner_has_team");
    assert.equal((await service.directory().teams()).length, 1);
  });
});
