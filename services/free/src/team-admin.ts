/**
 * Admin: the team object (ENG-189) — teams, their seats and the manual set-up path.
 *
 * Why it exists: a team tier is a plan like a Standard one (plans.ts), but nothing in billing
 * creates a team yet. This is the hand path: an admin makes a team, puts accounts on its seats,
 * moves its tier and its seat count, and takes a seat away. Every number shown (MRR, allowances)
 * comes from teamTiers / planLimits, never a literal.
 *
 * The Directory owns the team and its seats; each member's Account Object holds the tier its own
 * meters enforce. The Directory write always comes first, so a member is never left on a tier with
 * no seat (or a seat with no tier).
 */
import { account, directory, mapLimited, readJson, type Ctx } from "./app.js";
import type { FreeConfig } from "./config.js";
import { apiError, json } from "./errors.js";
import { DEEPSEEK_MODEL } from "./models.js";
import { isPlan, planLimits } from "./plans.js";
import { PLAN_METER_MODELS } from "./plan-route.js";
import { isTeamTier, teamMrrUsd, type TeamRow } from "./team-plans.js";
import { teamSubscriptionView } from "./team-checkout.js";
import { createAndSendTeamInvite, teamHasEmail } from "./team-invites.js";
import { checkedEmail } from "./paid-web.js";
import { weekEnd } from "./week.js";

/** Account calls one team view keeps in flight at once. */
const TEAM_MEMBER_CONCURRENCY = 5;

/** The most seats a team may have (the manual set-up's guard). */
const MAX_TEAM_SEATS = 1000;

/**
 * Whether a member's billing is money a team delete must keep: the same rule deletePerson applies
 * (app.ts). Only an active or past-due subscription counts, and a hand-set complimentary plan
 * (POST /admin/people/:id/plan, subscriptionId "complimentary_<id>") is no Stripe subscription at
 * all. A cancelled subscription keeps its id, so the id alone is not proof of payment.
 */
export function payingMember(billing: { proState: string; subscriptionId: string | null }): boolean {
  return (billing.proState === "active" || billing.proState === "past_due") && !billing.subscriptionId?.startsWith("complimentary_");
}

/** One member's plan meters and limits, as the team view shows them. */
async function memberView(c: Ctx, config: FreeConfig, member: { account: number; role: "owner" | "member"; seat: number; addedAt: number }, now: number): Promise<Record<string, unknown>> {
  const person = await directory(c).getPerson(member.account);
  const obj = account(c, member.account);
  const state = await obj.planState(now, PLAN_METER_MODELS, config);
  const meters = await obj.meters(now);
  // A seat that has ended (state.tier "none") is still listed: the admin needs to see it.
  const limits = state.tier === "none" ? [] : planLimits(state.tier, config, state.extra);
  const models = limits.map((limit) => {
    const row = meters.models.find((meter) => meter.model === limit.model);
    const realTokensUsed = (row?.prompt ?? 0) + (row?.output ?? 0);
    const countedUsed = Math.max(0, (row?.counted ?? 0) - (row?.trialCounted ?? 0));
    return {
      model: limit.model,
      name: limit.name,
      realTokens: limit.realTokens,
      countedTokens: limit.countedTokens,
      realTokensUsed,
      countedUsed,
      share: limit.countedTokens > 0 ? Math.min(1, countedUsed / limit.countedTokens) : null,
    };
  });
  const deepseek = limits.find((limit) => limit.model === DEEPSEEK_MODEL);
  const deepseekRow = meters.models.find((meter) => meter.model === DEEPSEEK_MODEL);
  const budget = deepseek === undefined
    ? null
    : {
        model: deepseek.model,
        name: deepseek.name,
        realTokens: deepseek.realTokens,
        countedTokens: deepseek.countedTokens,
        countedUsed: Math.max(0, (deepseekRow?.counted ?? 0) - (deepseekRow?.trialCounted ?? 0)),
      };
  return {
    account: member.account,
    login: person?.login ?? null,
    role: member.role,
    seat: member.seat,
    addedAt: new Date(member.addedAt).toISOString(),
    plan: state.tier,
    weekStart: new Date(meters.weekStart).toISOString(),
    resetsAt: new Date(weekEnd(now)).toISOString(),
    realTokensUsed: models.reduce((sum, model) => sum + model.realTokensUsed, 0),
    countedTokensUsed: models.reduce((sum, model) => sum + model.countedUsed, 0),
    requests: models.reduce((sum, model) => sum + (meters.models.find((meter) => meter.model === model.model)?.requests ?? 0), 0),
    budget,
    models,
  };
}

/** A team as the admin routes show it: its row, its MRR and each open member's meters. */
async function teamView(c: Ctx, config: FreeConfig, team: TeamRow, now: number): Promise<Record<string, unknown>> {
  const found = await directory(c).team(team.id);
  const members = await mapLimited(found?.members ?? [], TEAM_MEMBER_CONCURRENCY, (member) => memberView(c, config, member, now));
  const invites = await directory(c).teamInvites(team.id, now);
  // A self-serve team's Stripe link, read live; a manual team has none. Where the Directory and
  // Stripe disagree, the view reports it (paid seats vs open seats + open invites) and never
  // reconciles (ENG-189 slice 4).
  const subscription = await teamSubscriptionView(c, team);
  const paidSeats = subscription?.paidSeats ?? team.seats;
  // "Open seats + open invites" is the Directory's seat count (an invite reserves one of its
  // seats), so this compares Stripe's paid quantity with the Directory's seats.
  const openInvites = invites.length;
  const openSeats = Math.max(0, team.seats - openInvites);
  return {
    id: team.id,
    owner: team.owner,
    tier: team.tier,
    seats: team.seats,
    mrrUsd: teamMrrUsd(config.teamTiers, team.tier, team.seats),
    subscription: subscription
      ? {
          id: subscription.id,
          customerId: subscription.customerId,
          status: subscription.status,
          periodEnd: subscription.periodEnd,
          pastDue: subscription.pastDue,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
          paidSeats: subscription.paidSeats,
        }
      : null,
    seatMismatch: team.subscriptionId !== null && paidSeats !== openSeats + openInvites,
    createdAt: new Date(team.createdAt).toISOString(),
    updatedAt: new Date(team.updatedAt).toISOString(),
    members,
    invites: invites.map((invite) => ({ id: invite.id, email: invite.emailNorm, createdAt: new Date(invite.createdAt).toISOString(), expiresAt: new Date(invite.expiresAt).toISOString() })),
  };
}

/** A GitHub id from a request body or path: a positive safe integer, else undefined. */
function githubIdOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** A seat count from a request body: 1 to MAX_TEAM_SEATS, else undefined. */
function seatsOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_TEAM_SEATS ? value : undefined;
}

/**
 * The team routes under /admin/teams (ENG-189). `rest` is what follows "/admin/teams" with no
 * leading slash ("" for /admin/teams). Admin auth and rate limiting are done by admin() already.
 */
export async function adminTeams(c: Ctx, rest: string, method: string, actor: { githubId: number; login: string; now: number }, config: FreeConfig): Promise<Response> {
  const now = actor.now;
  const dir = directory(c);

  if (rest === "") {
    if (method === "GET") {
      const teams = await dir.teams();
      return json({
        teams: teams.map((team) => ({
          id: team.id,
          owner: team.owner,
          tier: team.tier,
          seats: team.seats,
          members: team.members,
          mrrUsd: teamMrrUsd(config.teamTiers, team.tier, team.seats),
          createdAt: new Date(team.createdAt).toISOString(),
          updatedAt: new Date(team.updatedAt).toISOString(),
        })),
      });
    }
    if (method === "POST") {
      const body = await readJson(c);
      if (!body) return apiError(400, "invalid_request", "Send {owner, tier, seats}.");
      const owner = githubIdOf(body.owner);
      const tier = body.tier;
      const seats = seatsOf(body.seats);
      if (owner === undefined) return apiError(400, "invalid_request", "owner must be a GitHub id.");
      if (!isTeamTier(tier)) return apiError(400, "invalid_request", "tier must be team, team_plus or team_max.");
      if (seats === undefined) return apiError(400, "invalid_request", `seats must be 1 to ${MAX_TEAM_SEATS}.`);
      if (!(await account(c, owner).exists())) return apiError(404, "not_found", "No such account.");
      // Making an account the owner moves it off its own individual plan, so an admin must say so
      // explicitly. A team seat (even a stale one on a team that is gone) is not an individual plan:
      // admin create is the recovery path for exactly that, and no keepPlan could fix it.
      const own = await account(c, owner).planState(now, []);
      if (isPlan(own.tier) && payingMember(await account(c, owner).billing()) && body.keepPlan !== true) {
        return apiError(409, "owner_has_plan", `That account is on ${own.tier} of its own; making it the team's owner moves it to the team tier and ends its own plan early. Send keepPlan: true to confirm.`);
      }
      const made = await dir.createTeam({ owner, tier, seats, actor, now });
      if (!made.ok) {
        if (made.reason === "owner_has_team") return apiError(409, "owner_has_team", "That account already owns a team.");
        return apiError(409, "already_in_team", "That account is already on a team.");
      }
      // The Directory has the seat; now the account's own meters enforce the tier.
      await account(c, owner).setTeamSeat({ teamId: made.team.id, tier });
      return json({ team: await teamView(c, config, made.team, now) }, 201);
    }
    return apiError(405, "method_not_allowed", "Use GET or POST /admin/teams.");
  }

  const parts = rest.split("/");
  const id = parts[0]!;
  const action = parts.slice(1).join("/");

  if (action === "") {
    if (method !== "GET") return apiError(405, "method_not_allowed", "Use GET /admin/teams/:id.");
    const found = await dir.team(id);
    if (!found) return apiError(404, "not_found", "No such team.");
    return json({ team: await teamView(c, config, found.team, now) });
  }

  if (action === "members") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST /admin/teams/:id/members.");
    const body = await readJson(c);
    if (!body) return apiError(400, "invalid_request", "Send {account}.");
    const memberAccount = githubIdOf(body.account);
    if (memberAccount === undefined) return apiError(400, "invalid_request", "account must be a GitHub id.");
    if (!(await account(c, memberAccount).exists())) return apiError(404, "not_found", "No such account.");
    // Forming a team moves the account off its own plan, so an admin must say so explicitly.
    const own = await account(c, memberAccount).planState(now, []);
    if (own.tier !== "none" && body.keepPlan !== true) {
      return apiError(409, "member_has_plan", `That account is on ${own.tier} of its own; adding it to a team moves it to the team tier and ends its own plan early. Send keepPlan: true to confirm.`);
    }
    const added = await dir.addTeamMember({ teamId: id, account: memberAccount, actor, now });
    if (!added.ok) {
      if (added.reason === "no_such_team") return apiError(404, "no_such_team", "No such team.");
      if (added.reason === "no_free_seat") return apiError(409, "no_free_seat", "No free seat on this team.");
      return apiError(409, "already_in_team", "That account is already on a team.");
    }
    // Directory first, then the account's tier: never leave a member on a tier with no seat.
    await account(c, memberAccount).setTeamSeat({ teamId: id, tier: added.team.tier });
    return json({ team: await teamView(c, config, added.team, now) });
  }

  if (parts.length === 4 && parts[1] === "members" && parts[3] === "remove") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST /admin/teams/:id/members/:account/remove.");
    const memberAccount = githubIdOf(Number(parts[2]));
    if (memberAccount === undefined) return apiError(400, "invalid_request", "The account must be a GitHub id.");
    const removed = await dir.removeTeamMember({ teamId: id, account: memberAccount, actor, now });
    if (!removed.ok) {
      if (removed.reason === "no_such_team") return apiError(404, "no_such_team", "No such team.");
      if (removed.reason === "not_on_team") return apiError(404, "not_on_team", "That account is not on this team.");
      return apiError(409, "is_owner", "The owner cannot be removed; delete the team instead.");
    }
    const until = weekEnd(now);
    // The tier holds to the reset, then the account is on Free.
    await account(c, memberAccount).endTeamSeat({ now, until });
    return json({ team: await teamView(c, config, removed.team, now), member: { account: memberAccount, freeFrom: new Date(until).toISOString() } });
  }

  if (action === "invites") {
    const found = await dir.team(id);
    if (!found) return apiError(404, "no_such_team", "No such team.");
    if (method === "GET") {
      const invites = await dir.teamInvites(id, now);
      return json({ invites: invites.map((invite) => ({ id: invite.id, email: invite.emailNorm, createdAt: new Date(invite.createdAt).toISOString(), expiresAt: new Date(invite.expiresAt).toISOString() })) });
    }
    if (method === "POST") {
      const body = await readJson(c);
      if (!body) return apiError(400, "invalid_request", "Send {email}.");
      const checked = await checkedEmail(c, body.email);
      if (checked instanceof Response) return checked;
      if (await teamHasEmail(c, id, checked.norm, now)) return apiError(409, "already_member", "That address is already on this team.");
      const made = await createAndSendTeamInvite(c, { teamId: id, tier: found.team.tier, email: checked.email, norm: checked.norm, invitedBy: actor.githubId, actor, now });
      if (!made.ok) return made.response;
      return json({ invite: { id: made.invite.id, email: made.invite.emailNorm, createdAt: new Date(made.invite.createdAt).toISOString(), expiresAt: new Date(made.invite.expiresAt).toISOString() } }, 201);
    }
    return apiError(405, "method_not_allowed", "Use GET or POST /admin/teams/:id/invites.");
  }

  if (parts.length === 4 && parts[1] === "invites" && parts[3] === "revoke") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST /admin/teams/:id/invites/:inviteId/revoke.");
    const revoked = await dir.revokeTeamInvite({ teamId: id, inviteId: parts[2]!, now, actor });
    if (!revoked.ok) return apiError(404, "invite_not_found", "That invite is gone.");
    return json({ revoked: true, id: parts[2]! });
  }

  if (action === "seats") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST /admin/teams/:id/seats.");
    const body = await readJson(c);
    if (!body) return apiError(400, "invalid_request", "Send {seats}.");
    const seats = seatsOf(body.seats);
    if (seats === undefined) return apiError(400, "invalid_request", `seats must be 1 to ${MAX_TEAM_SEATS}.`);
    const set = await dir.setTeamSeats({ teamId: id, seats, actor, now });
    if (!set.ok) {
      if (set.reason === "no_such_team") return apiError(404, "no_such_team", "No such team.");
      return apiError(409, "seats_below_members", "Seats cannot be fewer than the open members.");
    }
    return json({ team: await teamView(c, config, set.team, now) });
  }

  if (action === "tier") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST /admin/teams/:id/tier.");
    const body = await readJson(c);
    if (!body) return apiError(400, "invalid_request", "Send {tier}.");
    const tier = body.tier;
    if (!isTeamTier(tier)) return apiError(400, "invalid_request", "tier must be team, team_plus or team_max.");
    const before = await dir.team(id);
    if (before === undefined) return apiError(404, "no_such_team", "No such team.");
    const set = await dir.setTeamTier({ teamId: id, tier, actor, now });
    if (!set.ok) return apiError(404, "no_such_team", "No such team.");
    // Every open member moves to the new tier's allowance. A self-serve downgrade is scheduled for
    // the period end, so its members stay on the current tier until the renewal applies it.
    if (set.team.tier === tier) {
      const found = await dir.team(id);
      for (const member of found?.members ?? []) await account(c, member.account).setTeamSeat({ teamId: id, tier });
    }
    return json({ team: await teamView(c, config, set.team, now) });
  }

  // Deleting a team hands every seat back at once (it was set by hand, so there is nothing paid
  // to honour to period end), the owner included. A member still paying for an individual plan is
  // refused, naming the one to cancel first: freeing it would drop them off that plan unseen.
  if (action === "delete") {
    if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST /admin/teams/:id/delete.");
    const found = await dir.team(id);
    if (!found) return apiError(404, "no_such_team", "No such team.");
    const still: Array<{ account: number; plan: string | null }> = [];
    for (const member of found.members) {
      const billing = await account(c, member.account).billing();
      if (payingMember(billing)) still.push({ account: member.account, plan: billing.tier });
    }
    if (still.length > 0) {
      return apiError(409, "member_still_paying", `Cancel the individual plan of ${still.map((one) => `${one.account} (${one.plan})`).join(", ")} first; deleting the team would end it early.`, { members: still });
    }
    for (const member of found.members) await account(c, member.account).endTeamSeat({ now, until: now });
    const deleted = await dir.deleteTeam({ teamId: id, actor, now });
    if (!deleted.ok) return apiError(404, "no_such_team", "No such team.");
    return json({ deleted: { id, tier: found.team.tier, seats: found.team.seats, members: found.members.length } });
  }

  return apiError(405, "method_not_allowed", "Use GET /admin/teams, POST /admin/teams, GET /admin/teams/:id, POST /admin/teams/:id/members, POST /admin/teams/:id/members/:account/remove, GET or POST /admin/teams/:id/invites, POST /admin/teams/:id/invites/:inviteId/revoke, POST /admin/teams/:id/seats, POST /admin/teams/:id/tier or POST /admin/teams/:id/delete.");
}
