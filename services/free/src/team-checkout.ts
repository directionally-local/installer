/**
 * Team checkout and the owner's team page (ENG-189 slice 4).
 *
 * dl.new/teams picks a tier and a seat count; Checkout is one subscription with `quantity = seats`
 * at the tier's Price, monthly only (no coupon, no promotion-code field, no trial). It returns to
 * /account?session_id=…&team=1, and the claim creates the team in the same request as the claim,
 * with the owner on seat 1. The webhook is the backstop.
 *
 * The owner's page moves seats and tiers: an increase bills now (prorated), a decrease ends at the
 * period end; an upgrade is prorated now, a downgrade applies at the next renewal. Cancel holds
 * every seat to the period end. The Stripe portal is for cancelling and card changes only.
 *
 * Routed from team-invites.ts's teamWebRoute, after paidWebRoute.
 */
import { account, directory, mapLimited, readJson, runtime, webOrigin, type Ctx } from "./app.js";
import { apiError, json } from "./errors.js";
import { paidCaller, type PaidRoute } from "./paid-web.js";
import { CHECKOUT_SESSION_ID, clearTierSchedule, StripeError, createPlanCheckout, idOf, periodEnd, scheduleTierDowngrade, stripeRequest } from "./stripe.js";
import { TEAM_TIERS, isTeamTier, teamMrrUsd, teamTierName, type TeamRow, type TeamTier } from "./team-plans.js";

/** The seats a team may have (ENG-189: no minimum, 1 to 100). */
export const TEAM_SEATS_MIN = 1;
export const TEAM_SEATS_MAX = 100;

/** What a past-due team tells every member (ENG-189 slice 4): lowercase, no dashes. */
export const TEAM_PAST_DUE_NOTE = "this team's payment hasn't gone through, so your seat isn't active yet. it isn't a charge to you.";

/** Account calls one team view keeps in flight at once. */
const TEAM_MEMBER_CONCURRENCY = 5;

/** Whether team billing is on: the secret key and all three team Prices (ENG-189 slice 4). */
export function teamBillingOn(c: Ctx): boolean {
  const prices = c.config.stripe.teamPrices ?? {};
  return c.config.stripe.secretKey !== undefined && TEAM_TIERS.every((tier) => prices[tier] !== undefined);
}

/** A seat count from a request body: 1 to 100, else undefined. */
function seatsOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= TEAM_SEATS_MIN && value <= TEAM_SEATS_MAX ? value : undefined;
}

/** The caller's team when the caller owns it, else the 404/403. */
async function ownerTeam(c: Ctx, caller: { account: number }): Promise<TeamRow | Response> {
  const team = await directory(c).teamOf(caller.account);
  if (!team) return apiError(404, "no_team", "You're not on a team.");
  if (team.owner !== caller.account) return apiError(403, "not_owner", "Only the team's owner can do this.");
  return team;
}

/** A team's subscription as Stripe has it now, falling back to the stored values (ENG-189 slice 4). */
export interface TeamSubscriptionView {
  id: string;
  customerId: string | null;
  status: string;
  periodEnd: number | null;
  pastDue: boolean;
  cancelAtPeriodEnd: boolean;
  paidSeats: number;
}

export async function teamSubscriptionView(c: Ctx, team: TeamRow): Promise<TeamSubscriptionView | null> {
  if (team.subscriptionId === null) return null;
  let live: Record<string, any> | undefined;
  if (c.config.stripe.secretKey) {
    try {
      live = await stripeRequest(c.fetch, c.config.stripe.secretKey, "GET", `/v1/subscriptions/${encodeURIComponent(team.subscriptionId)}`);
    } catch (error) {
      // A subscription Stripe no longer has (or a Stripe outage) falls back to what the Directory stored.
      if (!(error instanceof StripeError)) throw error;
      live = undefined;
    }
  }
  const quantity = Number(live?.items?.data?.[0]?.quantity);
  return {
    id: team.subscriptionId,
    customerId: team.customerId,
    status: typeof live?.status === "string" ? live.status : team.pastDue ? "past_due" : "active",
    periodEnd: periodEnd(live ?? {}) ?? team.periodEnd,
    pastDue: team.pastDue,
    cancelAtPeriodEnd: typeof live?.cancel_at_period_end === "boolean" ? live.cancel_at_period_end : team.cancelAtPeriodEnd,
    paidSeats: Number.isSafeInteger(quantity) && quantity > 0 ? quantity : team.seats,
  };
}

/** The subscription fields the owner's page and the claim answer show. */
function subscriptionView(subscription: TeamSubscriptionView | null): Record<string, unknown> | null {
  return subscription
    ? { status: subscription.status, periodEnd: subscription.periodEnd, pastDue: subscription.pastDue, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd }
    : null;
}

/** The owner's team view: its members, invites, subscription and the paid-vs-open seat report. */
async function teamView(c: Ctx, team: TeamRow): Promise<Record<string, unknown>> {
  const { config } = await runtime(c);
  const found = await directory(c).team(team.id);
  const members = await mapLimited(found?.members ?? [], TEAM_MEMBER_CONCURRENCY, async (member) => ({
    account: member.account,
    login: (await directory(c).getPerson(member.account))?.login ?? null,
    role: member.role,
    seat: member.seat,
    until: member.until === null ? null : new Date(member.until).toISOString(),
  }));
  const invites = await directory(c).teamInvites(team.id, c.now());
  const subscription = await teamSubscriptionView(c, team);
  const paidSeats = subscription?.paidSeats ?? team.seats;
  // "Open seats + open invites" is the Directory's seat count: an invite reserves one of the
  // team's seats, so the seats open to members plus the invites add up to `team.seats`.
  const openInvites = invites.length;
  const openSeats = Math.max(0, team.seats - openInvites);
  return {
    team: {
      id: team.id,
      tier: team.tier,
      tierName: teamTierName(team.tier),
      // A scheduled downgrade: the Directory's copy of what Stripe's schedule now holds ("Team from 9 Jan").
      tierPending: team.tierPending,
      tierPendingAt: team.tierPendingAt,
      seats: team.seats,
      mrrUsd: teamMrrUsd(config.teamTiers, team.tier, team.seats),
      subscription: subscriptionView(subscription),
      paidSeats,
      // Report only: where the Directory and Stripe disagree, say so and never reconcile.
      seatMismatch: team.subscriptionId !== null && paidSeats !== openSeats + openInvites,
      members,
      invites: invites.map((invite) => ({ id: invite.id, email: invite.emailNorm, createdAt: new Date(invite.createdAt).toISOString(), expiresAt: new Date(invite.expiresAt).toISOString() })),
    },
  };
}

/** GET /web/team: the owner's team, its subscription and the paid-vs-open seat report. */
async function webTeam(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  return json(await teamView(c, team));
}

/** POST /web/team/checkout {tier, seats}: one subscription, quantity = seats, at the tier's Price. */
async function webTeamCheckout(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const tier = body.tier;
  if (!isTeamTier(tier)) return apiError(400, "invalid_tier", "tier must be team, team_plus or team_max.");
  const seats = seatsOf(body.seats);
  if (seats === undefined) return apiError(400, "invalid_seats", `seats must be ${TEAM_SEATS_MIN} to ${TEAM_SEATS_MAX}.`);
  if (!teamBillingOn(c)) return apiError(503, "billing_unavailable", "Paying for a team isn't open yet. Try again soon.");
  const dir = directory(c);
  if (await dir.teamOf(caller.account)) return apiError(409, "already_in_team", "You're already on a team.");
  if ((await dir.teams()).some((team) => team.owner === caller.account && team.archivedAt === null)) return apiError(409, "owner_has_team", "You already own a team.");
  const price = c.config.stripe.teamPrices?.[tier];
  if (!price) return apiError(503, "billing_unavailable", "Paying for a team isn't open yet. Try again soon.");
  const site = webOrigin(c);
  const checkout = await createPlanCheckout(c.fetch, {
    secretKey: c.config.stripe.secretKey!,
    plan: tier,
    price,
    successUrl: `${site}/account?session_id={CHECKOUT_SESSION_ID}&team=1`,
    cancelUrl: `${site}/teams`,
    quantity: seats,
    team: { tier },
    idempotencyKey: `team-checkout-${caller.account}-${tier}-${seats}-${Math.floor(c.now() / 60_000)}`,
  });
  return json({ url: checkout.url });
}

/** POST /web/team/claim {sessionId}: the team is created in this request, the owner on seat 1. */
async function webTeamClaim(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const sessionId = body.sessionId;
  if (typeof sessionId !== "string" || !CHECKOUT_SESSION_ID.test(sessionId)) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new/teams.");
  if (!teamBillingOn(c)) return apiError(503, "billing_unavailable", "Paying for a team isn't open yet. Try again soon.");
  let session: Record<string, any>;
  try {
    session = await stripeRequest(c.fetch, c.config.stripe.secretKey!, "GET", `/v1/checkout/sessions/${sessionId}`, { expand: ["subscription"] });
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new/teams.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe didn't answer. Try again in a minute.");
    throw error;
  }
  if (session.metadata?.product !== "team" || session.mode !== "subscription") return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new/teams.");
  if (session.status !== "complete" || session.payment_status !== "paid") return apiError(402, "checkout_unpaid", "This checkout wasn't paid. Pick a team at dl.new/teams to try again.");
  const tier = session.metadata?.team_tier;
  if (!isTeamTier(tier)) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new/teams.");
  const subscription = session.subscription && typeof session.subscription === "object" ? (session.subscription as Record<string, any>) : null;
  const subscriptionId = idOf(session.subscription);
  if (!subscriptionId) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new/teams.");
  // The seats are the subscription's item quantity, read from Stripe (not just the metadata).
  const quantity = Number(subscription?.items?.data?.[0]?.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < TEAM_SEATS_MIN || quantity > TEAM_SEATS_MAX) return apiError(409, "invalid_seats", "This checkout's seat count isn't valid.");
  const dir = directory(c);
  const row = await dir.paidCheckout(sessionId);
  if (row && row.claimed_by !== null && row.claimed_by !== caller.account) return apiError(409, "checkout_claimed", "This payment is already linked to another dl.new account. Sign in with that one.");
  const customerId = idOf(session.customer) ?? null;
  const paidAt = typeof session.created === "number" ? session.created * 1000 : c.now();
  await dir.recordPaidCheckout({
    sessionId,
    plan: tier,
    customerId,
    subscriptionId,
    email: typeof session.customer_details?.email === "string" ? session.customer_details.email : null,
    amountCents: typeof session.amount_total === "number" ? session.amount_total : 0,
    paidAt,
    seats: quantity,
  });
  const claimed = await dir.claimTeamSubscription({
    sessionId,
    owner: caller.account,
    tier,
    seats: quantity,
    subscriptionId,
    customerId,
    now: c.now(),
    actor: { githubId: caller.account, login: caller.login, now: c.now() },
  });
  if (!claimed.ok) {
    if (claimed.reason === "owner_has_team") return apiError(409, "owner_has_team", "You already own a team.");
    if (claimed.reason === "already_in_team") return apiError(409, "already_in_team", "You're already on a team.");
    return apiError(409, "checkout_claimed", "This payment is already linked to another dl.new account. Sign in with that one.");
  }
  // The owner is seat 1 and on the tier from now; a past-due team's seat waits for payment.
  if (!claimed.team.pastDue) await account(c, caller.account).setTeamSeat({ teamId: claimed.team.id, tier: claimed.team.tier });
  if (customerId) {
    await dir.mapCustomer(customerId, caller.account);
    await account(c, caller.account).setCustomer(customerId);
  }
  const updated = (await dir.setTeamBilling({ teamId: claimed.team.id, periodEnd: periodEnd(subscription ?? {}), cancelAtPeriodEnd: subscription?.cancel_at_period_end === true, now: c.now() })) ?? claimed.team;
  const view = await teamSubscriptionView(c, updated);
  return json({
    team: { tier: updated.tier, tierName: teamTierName(updated.tier), seats: updated.seats, subscription: subscriptionView(view) },
    paidSeats: view?.paidSeats ?? updated.seats,
  });
}

/** POST /web/team/seats {seats}: an increase bills now (prorated); a decrease ends at the period end. */
async function webTeamSeats(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  if (team.subscriptionId === null) return apiError(409, "not_self_serve", "This team is set up by hand; ask us to change its seats.");
  const body = (await readJson(c)) ?? {};
  const seats = seatsOf(body.seats);
  if (seats === undefined) return apiError(400, "invalid_seats", `seats must be ${TEAM_SEATS_MIN} to ${TEAM_SEATS_MAX}.`);
  if (seats > team.seats) {
    // An increase bills now: Stripe first, then the Directory.
    try {
      await stripeRequest(
        c.fetch,
        c.config.stripe.secretKey!,
        "POST",
        `/v1/subscriptions/${encodeURIComponent(team.subscriptionId)}`,
        { items: [{ quantity: seats }], proration_behavior: "always_invoice" },
        `team-seats-${team.id}-${seats}-${Math.floor(c.now() / 60_000)}`,
      );
    } catch (error) {
      if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe refused: ${error.message}`);
      throw error;
    }
  }
  const set = await directory(c).setTeamSeats({ teamId: team.id, seats, actor: { githubId: caller.account, login: caller.login, now: c.now() }, now: c.now() });
  if (!set.ok) {
    if (set.reason === "no_such_team") return apiError(404, "no_such_team", "No such team.");
    return apiError(409, "seats_below_members", "Seats cannot be fewer than the open members.");
  }
  return json(await teamView(c, set.team));
}

/** POST /web/team/tier {tier}: an upgrade is prorated now; a downgrade applies at the next renewal. */
async function webTeamTier(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  if (team.subscriptionId === null) return apiError(409, "not_self_serve", "This team is set up by hand; ask us to change its tier.");
  const body = (await readJson(c)) ?? {};
  const tier = body.tier;
  if (!isTeamTier(tier)) return apiError(400, "invalid_tier", "tier must be team, team_plus or team_max.");
  // Compare against the tier the team will be on: a pending downgrade is what the renewal bills,
  // so asking for the current tier again is an upgrade that releases that schedule.
  const current = team.tierPending ?? team.tier;
  const up = TEAM_TIERS.indexOf(tier) > TEAM_TIERS.indexOf(current);
  const down = TEAM_TIERS.indexOf(tier) < TEAM_TIERS.indexOf(current);
  if (up) {
    const price = c.config.stripe.teamPrices?.[tier];
    if (!price) return apiError(503, "billing_unavailable", "Paying for a team isn't open yet. Try again soon.");
    try {
      await clearTierSchedule(c.fetch, c.config.stripe.secretKey!, team.subscriptionId, `team-tier-release-${team.id}-${Math.floor(c.now() / 60_000)}`);
      await stripeRequest(
        c.fetch,
        c.config.stripe.secretKey!,
        "POST",
        `/v1/subscriptions/${encodeURIComponent(team.subscriptionId)}`,
        { items: [{ price }], proration_behavior: "always_invoice" },
        `team-tier-${team.id}-${tier}-${Math.floor(c.now() / 60_000)}`,
      );
    } catch (error) {
      if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe refused: ${error.message}`);
      throw error;
    }
  }
  if (down) {
    // A downgrade must change what Stripe charges at the renewal, not just the Directory: a
    // subscription schedule holds the current price until the period end, then the lower tier's.
    const price = c.config.stripe.teamPrices?.[tier];
    if (!price) return apiError(503, "billing_unavailable", "Paying for a team isn't open yet. Try again soon.");
    try {
      await clearTierSchedule(c.fetch, c.config.stripe.secretKey!, team.subscriptionId, `team-downgrade-release-${team.id}-${Math.floor(c.now() / 60_000)}`);
      await scheduleTierDowngrade(c.fetch, {
        secretKey: c.config.stripe.secretKey!,
        subscriptionId: team.subscriptionId,
        price,
        periodEndSeconds: Math.floor((team.periodEnd ?? c.now()) / 1000),
        idempotencyKey: `team-downgrade-${team.id}-${tier}-${Math.floor(c.now() / 60_000)}`,
      });
    } catch (error) {
      // Nothing in the Directory changed: a retry is safe (the idempotency key holds it within the minute).
      if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe refused: ${error.message}`);
      throw error;
    }
  }
  const set = await directory(c).setTeamTier({ teamId: team.id, tier, actor: { githubId: caller.account, login: caller.login, now: c.now() }, now: c.now() });
  if (!set.ok) return apiError(404, "no_such_team", "No such team.");
  // An upgrade moves every open member now; a downgrade waits for the renewal.
  if (set.team.tier === tier) {
    const found = await directory(c).team(team.id);
    for (const member of found?.members ?? []) await account(c, member.account).setTeamSeat({ teamId: team.id, tier });
  }
  return json(await teamView(c, set.team));
}

/** POST /web/team/cancel: cancel at the period end; every seat holds until then. */
async function webTeamCancel(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  if (team.subscriptionId === null) return apiError(409, "not_self_serve", "This team is set up by hand; ask us to cancel it.");
  try {
    await stripeRequest(
      c.fetch,
      c.config.stripe.secretKey!,
      "POST",
      `/v1/subscriptions/${encodeURIComponent(team.subscriptionId)}`,
      { cancel_at_period_end: true },
      `team-cancel-${team.id}-${Math.floor(c.now() / 60_000)}`,
    );
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe refused: ${error.message}`);
    throw error;
  }
  const updated = (await directory(c).setTeamBilling({ teamId: team.id, cancelAtPeriodEnd: true, now: c.now() })) ?? team;
  return json(await teamView(c, updated));
}

const ROUTES: Record<string, PaidRoute> = {
  "/web/team": { GET: webTeam },
  "/web/team/checkout": { POST: webTeamCheckout },
  "/web/team/claim": { POST: webTeamClaim },
  "/web/team/seats": { POST: webTeamSeats },
  "/web/team/tier": { POST: webTeamTier },
  "/web/team/cancel": { POST: webTeamCancel },
};

/** A /web/team* billing route (ENG-189 slice 4), or undefined. */
export function teamCheckoutRoute(path: string): PaidRoute | undefined {
  return ROUTES[path];
}
