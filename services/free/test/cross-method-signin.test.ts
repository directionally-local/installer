import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, githubRoundTrip, lastCode, PAGE_STATE, PAID_VARS, type SessionResponse } from "./paid-fixtures.js";
import { FakeGoogle, GOOGLE_VARS, googleRoundTrip } from "./google-fixtures.js";
import { parseAccountId } from "../src/accounts.js";

/**
 * ENG-1138: signing in by a different method than the account was created with lands on the
 * existing account, linked by the verified address (never people.email_norm):
 * - email code -> an account created with Google;
 * - GitHub's primary verified email -> an email-code or Google account.
 * An identity already linked to another account is never moved.
 */

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; stripe: FakeStripe; google: FakeGoogle }> {
  const service = await createService({ ...PAID_VARS, ...GOOGLE_VARS, ...vars }, { userEmail: true });
  return { service, stripe: new FakeStripe(service), google: await FakeGoogle.create(service) };
}

async function googleSession(service: Service, fragment: string, extra: Record<string, unknown> = {}): Promise<Response> {
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/google/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra }, headers: DL });
}

async function githubSession(service: Service, user: { id: number; login: string; email?: string | null }, extra: Record<string, unknown> = {}): Promise<Response> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/, fragment);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra }, headers: DL });
}

function accountNumber(body: SessionResponse): number {
  const id = parseAccountId(body.account.accountId);
  assert.ok(id !== undefined, body.account.accountId);
  return id;
}

async function identities(service: Service, account: number): Promise<Array<[string, string]>> {
  return (await service.directory().identities(account)).map((row: any) => [row.kind, row.subject]);
}

describe("sign-in links across methods by verified address (ENG-1138)", () => {
  it("email-code sign-in finds an account created with Google and links the email identity", async () => {
    const { service, stripe, google } = await world();
    const paid = await buy(service, stripe, "max", "joe@agilesecops.com");
    const signup = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-joe", email: "joe@agilesecops.com" }), { sessionId: paid.id });
    assert.equal(signup.status, 200, await signup.clone().text());
    const made = (await signup.json()) as SessionResponse;
    assert.equal(made.created, true);
    assert.deepEqual(made.account.identities, [{ kind: "google", email: "joe@agilesecops.com" }]);
    // The verified code lands on the Google account, not the pick-a-plan flow, and links the email identity.
    const body = await emailSignIn(service, "joe@agilesecops.com");
    // The address already has an account by Google: the plain sign-in code email, not the new-user welcome.
    const mail = [...service.calls.userEmail].reverse().find((message) => message.to === "joe@agilesecops.com")!;
    assert.equal(String(mail.subject), "Your dl.new code");
    assert.doesNotMatch(String(mail.text), /To finish setting up/);
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, made.account.accountId);
    assert.equal(body.account.plan.id, "max");
    assert.deepEqual(body.account.identities, [
      { kind: "google", email: "joe@agilesecops.com" },
      { kind: "email", email: "joe@agilesecops.com" },
    ]);
    // Matching normalizes the address: a different case finds the same account.
    service.clock.now += 31_000;
    const again = await emailSignIn(service, "Joe@AgileSecOps.com");
    assert.equal(again.created, false);
    assert.equal(again.account.accountId, made.account.accountId);
    assert.equal((await identities(service, accountNumber(made))).filter(([kind]) => kind === "email").length, 1);
  });

  it("GitHub sign-in with an email-code account's verified address lands on it (Free plan on)", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const paid = await buy(service, stripe, "max", "joe@agilesecops.com");
    const first = await emailSignIn(service, "joe@agilesecops.com", paid.id);
    assert.equal(first.created, true);
    const response = await githubSession(service, { id: 8801, login: "joegit", email: "joe@agilesecops.com" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, first.account.accountId);
    assert.equal(body.account.plan.id, "max");
    assert.deepEqual(body.account.identities, [
      { kind: "email", email: "joe@agilesecops.com" },
      { kind: "github", login: "joegit" },
    ]);
    assert.equal((await service.directory().freePlanWeek(service.clock.now)).accounts, 0, "no Free account made");
    // Signing in again finds the same account by the linked GitHub identity.
    const again = await githubSession(service, { id: 8801, login: "joegit", email: "joe@agilesecops.com" });
    const second = (await again.json()) as SessionResponse;
    assert.equal(second.account.accountId, first.account.accountId);
    assert.equal(second.created, false);
  });

  it("GitHub sign-in with a Google account's verified address lands on it (Free plan on)", async () => {
    const { service, stripe, google } = await world({ FREE_PLAN: "on" });
    const paid = await buy(service, stripe, "max", "joesmith@gmail.com");
    const signup = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-joe", email: "Joe.Smith@gmail.com" }), { sessionId: paid.id });
    assert.equal(signup.status, 200, await signup.clone().text());
    const made = (await signup.json()) as SessionResponse;
    assert.equal(made.created, true);
    // Gmail dots don't make a different address: the GitHub verified email matches the Google identity's.
    const response = await githubSession(service, { id: 8802, login: "googit", email: "joesmith@gmail.com" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, made.account.accountId);
    assert.equal(body.account.plan.id, "max");
    assert.deepEqual(body.account.identities, [
      { kind: "google", email: "Joe.Smith@gmail.com" },
      { kind: "github", login: "googit" },
    ]);
    assert.equal((await service.directory().freePlanWeek(service.clock.now)).accounts, 0, "no Free account made");
  });

  it("keeps an identity's own account when it is already linked to a different one (taken)", async () => {
    const { service, stripe, google } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "@example.com" });
    const paid = await buy(service, stripe, "max", "multi@example.com");
    const viaGithub = await githubSession(service, { id: 8803, login: "multi", email: "multi@example.com" }, { sessionId: paid.id });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const own = (await viaGithub.json()) as SessionResponse;
    assert.equal(own.created, true);
    // A Google pilot sign-up later makes a second account for the same address.
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-multi", email: "multi@example.com" }));
    assert.equal(viaGoogle.status, 200, await viaGoogle.clone().text());
    const other = (await viaGoogle.json()) as SessionResponse;
    assert.equal(other.created, true);
    assert.notEqual(other.account.accountId, own.account.accountId);
    // The GitHub identity already belongs to its own account: signing in again lands there, and
    // the identity is never moved to the other account.
    const again = await githubSession(service, { id: 8803, login: "multi", email: "multi@example.com" });
    assert.equal(again.status, 200, await again.clone().text());
    const back = (await again.json()) as SessionResponse;
    assert.equal(back.created, false);
    assert.equal(back.account.accountId, own.account.accountId);
    assert.deepEqual(await identities(service, accountNumber(own)), [["github", "8803"]]);
    assert.deepEqual((await identities(service, accountNumber(other))).sort(), [["email", "multi@example.com"], ["google", "google-multi"]]);
  });

  it("never moves an email identity that already belongs to another account", async () => {
    const { service, stripe, google } = await world();
    const paid = await buy(service, stripe, "starter", "dup@example.com");
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-dup", email: "dup@example.com" }), { sessionId: paid.id });
    assert.equal(viaGoogle.status, 200, await viaGoogle.clone().text());
    const googleAccount = (await viaGoogle.json()) as SessionResponse;
    assert.equal(googleAccount.created, true);
    // Another account already signs in by email code with that address.
    const paidB = await buy(service, stripe, "starter", "owner@example.com");
    const viaGithub = await githubSession(service, { id: 8804, login: "owner", email: "owner@example.com" }, { sessionId: paidB.id });
    const emailAccount = (await viaGithub.json()) as SessionResponse;
    assert.equal(emailAccount.created, true);
    assert.equal(await service.directory().linkIdentity({ kind: "email", subject: "dup@example.com", account: accountNumber(emailAccount), label: "dup@example.com", now: service.clock.now }), "linked");
    // Email-code sign-in resolves its own email identity: that account, not the Google one.
    const body = await emailSignIn(service, "dup@example.com");
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, emailAccount.account.accountId);
    assert.deepEqual(await identities(service, accountNumber(googleAccount)), [["google", "google-dup"]]);
    assert.deepEqual((await identities(service, accountNumber(emailAccount))).sort(), [["email", "dup@example.com"], ["github", "8804"]]);
  });

  it("never matches the unverified contact email on people.email_norm", async () => {
    const { service, stripe } = await world();
    const paid = await buy(service, stripe, "max", "squat@example.com");
    const viaGithub = await githubSession(service, { id: 8805, login: "squat", email: "squat@example.com" }, { sessionId: paid.id });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const own = (await viaGithub.json()) as SessionResponse;
    assert.equal(own.created, true);
    assert.equal(own.account.email, "squat@example.com");
    // The address is only the account's contact email, no identity: an email-code sign-in must not land on it.
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "squat@example.com" }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: "squat@example.com", code: lastCode(service, "squat@example.com") }, headers: DL });
    assert.equal(verify.status, 403, await verify.clone().text());
    assert.equal(await errorCode(verify), "no_account");
    assert.equal(await service.directory().resolveIdentity("email", "squat@example.com", service.clock.now), undefined);
    assert.deepEqual(await identities(service, accountNumber(own)), [["github", "8805"]]);
  });
});
