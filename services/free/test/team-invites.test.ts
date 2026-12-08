import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, type SessionResponse } from "./paid-fixtures.js";

/**
 * ENG-189 slice 2: invites by email. An invite is for one address and reserves one seat; it never
 * makes an account, never links one automatically and never touches billing. Accepting it links it
 * to an account that already signs in with that address, and that account's seat gets the team
 * tier exactly as the admin path sets it.
 */

const VARS = {
  OPEN_ADMISSION: "true",
  DL_ONLY: "false",
  PAID_PLANS: "true",
  LUMINAL_API_KEY: "lum-test",
  PILOT_SIGNUP: "true",
  PILOT_EMAILS: "@example.com",
};

async function world(): Promise<{ service: Service; admin: string }> {
  const service = await createService(VARS, { userEmail: true });
  return { service, admin: await adminCookie(service) };
}

const teamAdmin = (service: Service, cookie: string, method: string, path: string, body?: unknown) =>
  service.request(method, `/admin/teams${path}`, { headers: { cookie }, ...(body === undefined ? {} : { body }) });

const web = (service: Service, token: string, method: string, path: string, body?: unknown) =>
  service.request(method, path, { token, ...(body === undefined ? {} : { body }) });

const errorOf = async (response: Response) => ((await response.json()) as { error: Record<string, any> }).error;

function accountNumber(body: SessionResponse): number {
  return Number.parseInt(body.account.accountId.slice(5), 36);
}

/** A dl.new account's own object (the harness's service.account is the free tier's gh:<id>). */
function accountObject(service: Service, account: number): any {
  return service.namespaces.ACCOUNT!.getByName(`acct:${account}`);
}

/** The token in the last invite email to `to`. */
function inviteToken(service: Service, to: string): string {
  const message = [...service.calls.userEmail].reverse().find((entry) => entry.to === to);
  assert.ok(message, `no email to ${to}`);
  const match = /https:\/\/dl\.new\/join\?token=([A-Za-z0-9_-]+)/.exec(String(message.text));
  assert.ok(match, String(message.text));
  return match[1]!;
}

async function makeTeam(service: Service, admin: string, owner: number, seats = 2): Promise<any> {
  const created = await teamAdmin(service, admin, "POST", "", { owner, tier: "team", seats });
  assert.equal(created.status, 201, await created.clone().text());
  return ((await created.json()) as any).team;
}

describe("team invites (ENG-189 slice 2)", () => {
  it("invites one address, emails the link, and refuses past the seats", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 2);

    const invited = await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "a@example.com" });
    assert.equal(invited.status, 201, await invited.clone().text());
    const body = (await invited.json()) as any;
    assert.equal(body.invite.email, "a@example.com");
    assert.ok(body.invite.id);

    const message = service.calls.userEmail.find((entry) => entry.to === "a@example.com");
    assert.ok(message, "an invite email went out");
    assert.match(String(message.text), /https:\/\/dl\.new\/join\?token=/);

    const got = await teamAdmin(service, admin, "GET", `/${team.id}`);
    assert.equal(got.status, 200, await got.clone().text());
    const view = ((await got.json()) as any).team;
    assert.equal(view.invites.length, 1);
    assert.equal(view.invites[0].email, "a@example.com");

    // The owner plus one open invite fill the two seats.
    const full = await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "b@example.com" });
    assert.equal(full.status, 409, await full.clone().text());
    assert.equal((await errorOf(full)).code, "seats_full");
  });

  it("joins with the emailed token: the seat, the tier, and the invite gone", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 2);
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "a@example.com" })).status, 201);
    const token = inviteToken(service, "a@example.com");

    const session = await emailSignIn(service, "a@example.com");
    const joined = await web(service, session.token, "POST", "/web/team/join", { token });
    assert.equal(joined.status, 200, await joined.clone().text());
    const body = (await joined.json()) as any;
    assert.equal(body.joined, true);
    assert.equal(body.team.id, team.id);
    assert.equal(body.member.seat, 2);

    const view = ((await (await teamAdmin(service, admin, "GET", `/${team.id}`)).json()) as any).team;
    assert.equal(view.members.length, 2);
    assert.deepEqual(view.members.map((member: any) => member.seat), [1, 2]);
    assert.equal(view.invites.length, 0);
    assert.equal((await accountObject(service, accountNumber(session)).planState(service.clock.now)).tier, "team");

    const again = await web(service, session.token, "POST", "/web/team/join", { token });
    assert.equal(again.status, 404, await again.clone().text());
    assert.equal((await errorOf(again)).code, "invite_gone");
  });

  it("refuses a token used by another account", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 2);
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "a@example.com" })).status, 201);
    const token = inviteToken(service, "a@example.com");

    const other = await emailSignIn(service, "c@example.com");
    const refused = await web(service, other.token, "POST", "/web/team/join", { token });
    assert.equal(refused.status, 403, await refused.clone().text());
    const error = await errorOf(refused);
    assert.equal(error.code, "wrong_email");
    assert.match(error.message, /a\*\*\*@example\.com/);

    const view = ((await (await teamAdmin(service, admin, "GET", `/${team.id}`)).json()) as any).team;
    assert.equal(view.members.length, 1);
  });

  it("refuses a revoked invite and an expired one", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 3);

    const made = await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "d@example.com" });
    const invite = ((await made.json()) as any).invite;
    const token = inviteToken(service, "d@example.com");
    const revoked = await teamAdmin(service, admin, "POST", `/${team.id}/invites/${invite.id}/revoke`);
    assert.equal(revoked.status, 200, await revoked.clone().text());
    const d = await emailSignIn(service, "d@example.com");
    const refused = await web(service, d.token, "POST", "/web/team/join", { token });
    assert.equal(refused.status, 404, await refused.clone().text());
    assert.equal((await errorOf(refused)).code, "invite_gone");

    const made2 = await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "e@example.com" });
    const invite2 = ((await made2.json()) as any).invite;
    const token2 = inviteToken(service, "e@example.com");
    service.clock.now = Date.parse(invite2.expiresAt) + 1;
    const e = await emailSignIn(service, "e@example.com");
    const expired = await web(service, e.token, "POST", "/web/team/join", { token: token2 });
    assert.equal(expired.status, 404, await expired.clone().text());
    assert.equal((await errorOf(expired)).code, "invite_gone");
  });

  it("the owner's web session sees the team and invites; a member is refused", async () => {
    const { service, admin } = await world();
    const owner = await emailSignIn(service, "owner@example.com");
    const team = await makeTeam(service, admin, accountNumber(owner), 3);

    const seen = await web(service, owner.token, "GET", "/web/team");
    assert.equal(seen.status, 200, await seen.clone().text());
    const view = ((await seen.json()) as any).team;
    assert.equal(view.id, team.id);
    assert.equal(view.tierName, "Team");
    assert.equal(view.members.length, 1);
    assert.equal(view.members[0].role, "owner");

    const invited = await web(service, owner.token, "POST", "/web/team/invites", { email: "f@example.com" });
    assert.equal(invited.status, 201, await invited.clone().text());

    const member = await emailSignIn(service, "member@example.com");
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: accountNumber(member) })).status, 200);
    const refused = await web(service, member.token, "GET", "/web/team");
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.equal((await errorOf(refused)).code, "not_owner");
  });

  it("joining never touches billing or meters", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 2);
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "a@example.com" })).status, 201);
    const token = inviteToken(service, "a@example.com");

    const session = await emailSignIn(service, "a@example.com");
    const account = accountNumber(session);
    const before = await accountObject(service, account).meters(service.clock.now);
    const joined = await web(service, session.token, "POST", "/web/team/join", { token });
    assert.equal(joined.status, 200, await joined.clone().text());
    const body = (await joined.json()) as any;
    assert.equal(body.ownPlan.active, false);
    assert.equal(service.calls.stripe.length, 0, "no Stripe call");
    const after = await accountObject(service, account).meters(service.clock.now);
    assert.deepEqual(after, before, "no meter write");
  });

  it("the invite email is lowercase plain text with no dashes", async () => {
    const { service, admin } = await world();
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 2);
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "a@example.com" })).status, 201);

    const message = service.calls.userEmail.find((entry) => entry.to === "a@example.com")!;
    const subject = String(message.subject);
    const text = String(message.text);
    assert.equal(subject, subject.toLowerCase());
    assert.equal(text, text.toLowerCase());
    assert.ok(!/[\u2014\u2013]/.test(subject + text), "no em or en dash");
    assert.match(text, /^hey,\n\nyou've been invited to join a team on dl\.new on the team plan\./);
    assert.match(text, /it works for 7 days\./);
  });
});

describe("team invites: a member with their own plan (ENG-189)", () => {
  it("keeps the member's own plan and billing; the team seat is what they use", async () => {
    const service = await createService({ ...VARS, ...PAID_VARS }, { userEmail: true });
    const admin = await adminCookie(service);
    const stripe = new FakeStripe(service);
    await service.signIn({ id: 100, login: "alice" });
    const team = await makeTeam(service, admin, 100, 2);

    // The invitee buys Plus first, then is invited.
    const session = await buy(service, stripe, "plus", "payer@example.com");
    const signedIn = await emailSignIn(service, "payer@example.com", session.id);
    const account = accountNumber(signedIn);
    const before = await accountObject(service, account).billing();
    const stripeCallsBefore = service.calls.stripe.length;

    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/invites`, { email: "payer@example.com" })).status, 201);
    const token = inviteToken(service, "payer@example.com");
    const joined = await web(service, signedIn.token, "POST", "/web/team/join", { token });
    assert.equal(joined.status, 200, await joined.clone().text());
    const body = (await joined.json()) as any;
    assert.equal(body.ownPlan.active, true);
    assert.equal(body.ownPlan.tier, "plus");
    assert.match(body.ownPlan.message, /Plus plan stays until you cancel/);

    // Nothing billing-side moved: the subscription is the same one, no Stripe call on the join.
    const after = await accountObject(service, account).billing();
    assert.equal(after.subscriptionId, before.subscriptionId);
    assert.equal(service.calls.stripe.length, stripeCallsBefore, "no Stripe call on join");
    // The seat, not the own plan, is what the meters enforce.
    assert.equal((await accountObject(service, account).planState(service.clock.now)).tier, "team");
  });
});
