/**
 * Team invites (ENG-189 slice 2): the /web/team routes and the invite email.
 *
 * An invite is for one email address and reserves one seat. It never makes an account, never
 * links one automatically and never touches billing: accepting it links it to an account that
 * already signs in with that address, and the account's own seat gets the team tier exactly as
 * the admin path sets it. Only the SHA-256 of the emailed token is stored; the token itself
 * appears only in the link.
 *
 * Routed from app.ts (teamWebRoute), after webRoute and paidWebRoute. The admin routes
 * (team-admin.ts) share createAndSendTeamInvite and teamHasEmail.
 */
import { randomToken, sha256Hex } from "../../shared/src/auth.js";
import { account, directory, limited, mapLimited, rateLimited, readJson, runtime, userEmailVia, webOrigin, type Ctx } from "./app.js";
import { emailBudgetOf } from "./email-budget.js";
import { apiError, json } from "./errors.js";
import { planName } from "./plans.js";
import { checkedEmail, paidCaller, touchesFromBody, type PaidRoute } from "./paid-web.js";
import { TEAM_INVITE_TTL_MS, teamMrrUsd, teamTierName, type TeamInviteRow, type TeamRow, type TeamTier } from "./team-plans.js";
import { sendPlainEmail } from "./user-email-send.js";

/** Invites one account may make an hour. */
const INVITE_LIMIT = { capacity: 20, perHour: 20 };
/** Joins one account may try an hour. */
const JOIN_LIMIT = { capacity: 60, perHour: 60 };
/** Account calls one team view keeps in flight at once. */
const TEAM_MEMBER_CONCURRENCY = 5;

/** The address as the invite page shows it: first character, ***, then @domain. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** An invite as the owner's pages see it: the full address, never the token. */
function inviteView(invite: TeamInviteRow): { id: string; email: string; createdAt: string; expiresAt: string } {
  return { id: invite.id, email: invite.emailNorm, createdAt: new Date(invite.createdAt).toISOString(), expiresAt: new Date(invite.expiresAt).toISOString() };
}

/**
 * Emails one invite link (ENG-189). Takes the transactional email budget first; false when there
 * is no transport, no budget, or the send fails, so the caller can revoke the invite.
 */
export async function sendTeamInviteEmail(c: Ctx, input: { to: string; token: string; tier: TeamTier; teamId: string }): Promise<boolean> {
  const transport = userEmailVia(c);
  if (!transport) return false;
  const { config } = await runtime(c);
  if (!(await directory(c).takeEmailBudget({ emailClass: "transactional", now: c.now(), budget: emailBudgetOf(config) }))) return false;
  const link = `${webOrigin(c)}/join?token=${input.token}`;
  const text = `hey,\n\nyou've been invited to join a team on dl.new on the ${teamTierName(input.tier).toLowerCase()} plan.\n\nto join, open this link:\n\n${link}\n\nit works for ${Math.round(TEAM_INVITE_TTL_MS / 86_400_000)} days. you'll need a dl.new account that signs in with this address.\n\ndl.new`;
  const sent = await sendPlainEmail(transport, c.config, {
    to: input.to,
    subject: "join your team on dl.new",
    text,
    idempotencyKey: `team-invite-${input.teamId}-${await sha256Hex(input.token)}`,
  });
  return sent.ok;
}

/** Whether an address already belongs to an open member of this team (ENG-189). */
export async function teamHasEmail(c: Ctx, teamId: string, norm: string, now: number): Promise<boolean> {
  const dir = directory(c);
  const resolved = await dir.resolveIdentity("email", norm, now);
  if (resolved !== undefined && (await dir.teamOf(resolved))?.id === teamId) return true;
  const found = await dir.team(teamId);
  for (const member of found?.members ?? []) {
    const identities = await dir.identities(member.account);
    if (identities.some((identity) => identity.kind === "email" && identity.subject === norm)) return true;
  }
  return false;
}

/**
 * Makes an invite and emails it (ENG-189). The Directory write comes first; if the email cannot
 * go out, the invite is revoked and the caller answers 503 email_unavailable.
 */
export async function createAndSendTeamInvite(
  c: Ctx,
  input: { teamId: string; tier: TeamTier; email: string; norm: string; invitedBy: number; actor: { githubId: number; login: string; now: number }; now: number },
): Promise<{ ok: true; invite: TeamInviteRow } | { ok: false; response: Response }> {
  // Lowercase so the whole email (link included) is lowercase copy; still ~226 bits of token.
  const token = randomToken(32).toLowerCase();
  const tokenHash = await sha256Hex(token);
  const made = await directory(c).createTeamInvite({ teamId: input.teamId, emailNorm: input.norm, tokenHash, invitedBy: input.invitedBy, now: input.now, expiresAt: input.now + TEAM_INVITE_TTL_MS });
  if (!made.ok) {
    if (made.reason === "no_such_team") return { ok: false, response: apiError(404, "no_such_team", "No such team.") };
    return { ok: false, response: apiError(409, "seats_full", "This team has no free seat now.") };
  }
  const sent = await sendTeamInviteEmail(c, { to: input.email, token, tier: input.tier, teamId: input.teamId });
  if (!sent) {
    await directory(c).revokeTeamInvite({ teamId: input.teamId, inviteId: made.invite.id, now: input.now, actor: input.actor });
    return { ok: false, response: apiError(503, "email_unavailable", "We can't send email right now. Try again in a few minutes.") };
  }
  return { ok: true, invite: made.invite };
}

/** The caller's team when the caller owns it, else the 404/403. */
async function ownerTeam(c: Ctx, caller: { account: number }): Promise<TeamRow | Response> {
  const team = await directory(c).teamOf(caller.account);
  if (!team) return apiError(404, "no_team", "You're not on a team.");
  if (team.owner !== caller.account) return apiError(403, "not_owner", "Only the team's owner can do this.");
  return team;
}

/** GET /web/team: the owner's team, its open members and its open invites. */
async function webTeam(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  const { config } = await runtime(c);
  const found = await directory(c).team(team.id);
  const members = await mapLimited(found?.members ?? [], TEAM_MEMBER_CONCURRENCY, async (member) => ({
    account: member.account,
    login: (await directory(c).getPerson(member.account))?.login ?? null,
    role: member.role,
    seat: member.seat,
  }));
  const invites = await directory(c).teamInvites(team.id, c.now());
  return json({
    team: {
      id: team.id,
      tier: team.tier,
      tierName: teamTierName(team.tier),
      seats: team.seats,
      mrrUsd: teamMrrUsd(config.teamTiers, team.tier, team.seats),
      members,
      invites: invites.map(inviteView),
    },
  });
}

/** POST /web/team/invites {email}: the owner invites one address. */
async function webTeamInvite(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  const retry = await limited(c, `paid:invite:acct:${caller.account}`, INVITE_LIMIT);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const checked = await checkedEmail(c, body.email);
  if (checked instanceof Response) return checked;
  if (await teamHasEmail(c, team.id, checked.norm, c.now())) return apiError(409, "already_member", "That address is already on this team.");
  const made = await createAndSendTeamInvite(c, { teamId: team.id, tier: team.tier, email: checked.email, norm: checked.norm, invitedBy: caller.account, actor: { githubId: caller.account, login: caller.login, now: c.now() }, now: c.now() });
  if (!made.ok) return made.response;
  return json({ invite: inviteView(made.invite) }, 201);
}

/** POST /web/team/invites/:id/revoke: the owner takes an open invite back. */
async function webTeamInviteRevoke(c: Ctx, inviteId: string): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const team = await ownerTeam(c, caller);
  if (team instanceof Response) return team;
  const revoked = await directory(c).revokeTeamInvite({ teamId: team.id, inviteId, now: c.now(), actor: { githubId: caller.account, login: caller.login, now: c.now() } });
  if (!revoked.ok) return apiError(404, "invite_not_found", "That invite is gone.");
  return json({ revoked: true, id: inviteId });
}

/** GET /web/team/invite/:token: the public invite page's line, with the address masked. */
async function webTeamInviteView(c: Ctx, token: string): Promise<Response> {
  const found = await directory(c).inviteByToken(await sha256Hex(token), c.now());
  if (!found) return apiError(404, "invite_gone", "This invite is gone. Ask for a new one.");
  return json({ tier: found.team.tier, tierName: teamTierName(found.team.tier), email: maskEmail(found.invite.emailNorm) });
}

/** POST /web/team/join {token}: the signed-in account takes the invite's seat. */
async function webTeamJoin(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const retry = await limited(c, `paid:join:acct:${caller.account}`, JOIN_LIMIT);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  // ENG-607: the page's first and last touch, sent with the join.
  const touches = touchesFromBody(body, c.now());
  const token = typeof body.token === "string" ? body.token : "";
  const tokenHash = await sha256Hex(token);
  const found = await directory(c).inviteByToken(tokenHash, c.now());
  if (!found) return apiError(404, "invite_gone", "This invite is gone. Ask for a new one.");
  const owner = await directory(c).resolveIdentity("email", found.invite.emailNorm, c.now());
  if (owner !== caller.account) {
    return apiError(403, "wrong_email", `This invite is for ${maskEmail(found.invite.emailNorm)}. Sign in with that address to join.`);
  }
  const accepted = await directory(c).acceptTeamInvite({ tokenHash, account: caller.account, actor: { githubId: caller.account, login: caller.login, now: c.now() }, now: c.now() });
  if (!accepted.ok) {
    if (accepted.reason === "already_in_team") return apiError(409, "already_in_team", "You're already on a team.");
    if (accepted.reason === "seats_full") return apiError(409, "seats_full", "This team has no free seat now.");
    if (accepted.reason === "no_such_team") return apiError(404, "no_such_team", "No such team.");
    return apiError(404, "invite_gone", "This invite is gone. Ask for a new one.");
  }
  // ENG-607: the join's touches (a returning account keeps its first touch; the last moves on).
  // Attribution only: a touch write never fails the join.
  try {
    await directory(c).noteTouches({ account: caller.account, ...touches, now: c.now() });
  } catch (error) {
    console.error("touches: team join", error instanceof Error ? error.name : "error");
  }
  // Directory first, then the account's tier: never leave a member on a tier with no seat.
  await account(c, caller.account).setTeamSeat({ teamId: accepted.team.id, tier: accepted.team.tier });
  const billing = await account(c, caller.account).billing();
  const tierName = teamTierName(accepted.team.tier);
  const ownPlan = {
    active: billing.subscriptionId !== null,
    tier: billing.tier,
    message: billing.tier !== null
      ? `Your own ${planName(billing.tier)} plan stays until you cancel it. While you are on the team, your seat gets the ${tierName} allowance.`
      : `Your own plan stays until you cancel it. While you are on the team, your seat gets the ${tierName} allowance.`,
  };
  return json({
    joined: true,
    team: { id: accepted.team.id, tier: accepted.team.tier, tierName, seats: accepted.team.seats },
    member: { seat: accepted.member.seat },
    ownPlan,
  });
}

const ROUTES: Record<string, PaidRoute> = {
  "/web/team": { GET: webTeam },
  "/web/team/invites": { POST: webTeamInvite },
  "/web/team/join": { POST: webTeamJoin },
};

/** A /web/team* route (ENG-189), or undefined (app.ts then answers 404). */
export function teamWebRoute(path: string): PaidRoute | undefined {
  const revoke = /^\/web\/team\/invites\/([A-Za-z0-9-]{1,64})\/revoke$/.exec(path);
  if (revoke) return { POST: (c) => webTeamInviteRevoke(c, revoke[1]!) };
  const invite = /^\/web\/team\/invite\/([A-Za-z0-9_-]{1,128})$/.exec(path);
  if (invite) return { GET: (c) => webTeamInviteView(c, invite[1]!) };
  return ROUTES[path];
}
