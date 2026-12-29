import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, startBrowserFlow, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, type SessionResponse, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { FakeGoogle, GOOGLE_VARS, googleRoundTrip } from "./google-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";

/**
 * ENG-1138: signing in by a different method than the account was created with lands on the
 * existing account, linked by the verified address (never people.email_norm):
 * - email code -> an account created with Google, or a GitHub-made account (its verified sign-up email);
 * - Google -> an email-code account, or a GitHub-made account;
 * - GitHub's primary verified email -> an email-code or Google account.
 * An identity already linked to another account is never moved. A "no account" welcome is never
 * sent to an address that already has an account.
 */

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; stripe: FakeStripe; google: FakeGoogle }> {
  const service = await createService({ ...PAID_VARS, ...GOOGLE_VARS, ...vars }, { userEmail: true });
  return { service, stripe: new FakeStripe(service), google: await FakeGoogle.create(service) };
}

async function googleSession(service: Service, fragment: string, extra: Record<string, unknown> = {}): Promise<Response> {
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/google/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

async function githubSession(service: Service, user: { id: number; login: string; email?: string | null }, extra: Record<string, unknown> = {}): Promise<Response> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/, fragment);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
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
    const paid = await buy(service, stripe, "max", "joe@example.com");
    const signup = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-joe", email: "joe@example.com" }), { sessionId: paid.id });
    assert.equal(signup.status, 200, await signup.clone().text());
    const made = (await signup.json()) as SessionResponse;
    assert.equal(made.created, true);
    assert.deepEqual(made.account.identities, [{ kind: "google", email: "joe@example.com" }]);
    // The verified code lands on the Google account, not the pick-a-plan flow, and links the email identity.
    const body = await emailSignIn(service, "joe@example.com");
    // The address already has an account by Google: the plain sign-in code email, not the new-user welcome.
    const mail = [...service.calls.userEmail].reverse().find((message) => message.to === "joe@example.com")!;
    assert.equal(String(mail.subject), "Your dl.new code");
    assert.doesNotMatch(String(mail.text), /To finish setting up/);
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, made.account.accountId);
    assert.equal(body.account.plan.id, "max");
    assert.deepEqual(body.account.identities, [
      { kind: "google", email: "joe@example.com" },
      { kind: "email", email: "joe@example.com" },
    ]);
    // Matching normalizes the address: a different case finds the same account.
    service.clock.now += 31_000;
    const again = await emailSignIn(service, "Joe@Example.com");
    assert.equal(again.created, false);
    assert.equal(again.account.accountId, made.account.accountId);
    assert.equal((await identities(service, accountNumber(made))).filter(([kind]) => kind === "email").length, 1);
  });

  it("GitHub sign-in with an email-code account's verified address lands on it (Free plan on)", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const paid = await buy(service, stripe, "max", "joe@example.com");
    const first = await emailSignIn(service, "joe@example.com", paid.id);
    assert.equal(first.created, true);
    const response = await githubSession(service, { id: 8801, login: "joegit", email: "joe@example.com" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, first.account.accountId);
    assert.equal(body.account.plan.id, "max");
    assert.deepEqual(body.account.identities, [
      { kind: "email", email: "joe@example.com" },
      { kind: "github", login: "joegit" },
    ]);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 0, "no Free account made");
    // Signing in again finds the same account by the linked GitHub identity.
    const again = await githubSession(service, { id: 8801, login: "joegit", email: "joe@example.com" });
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
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 0, "no Free account made");
  });

  it("keeps an identity's own account when it is already linked to a different one (taken)", async () => {
    const { service, stripe, google } = await world();
    // Account A: created by Google.
    const paid = await buy(service, stripe, "starter", "shared@example.com");
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-shared", email: "shared@example.com" }), { sessionId: paid.id });
    assert.equal(viaGoogle.status, 200, await viaGoogle.clone().text());
    const a = (await viaGoogle.json()) as SessionResponse;
    assert.equal(a.created, true);
    // The same Google identity signs in again: its own account, no second one.
    const googleAgain = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-shared", email: "shared@example.com" }));
    assert.equal(googleAgain.status, 200, await googleAgain.clone().text());
    const g = (await googleAgain.json()) as SessionResponse;
    assert.equal(g.created, false);
    assert.equal(g.account.accountId, a.account.accountId);
    // Account B already has the GitHub identity 8803 on a different address: the identity stays on B.
    const paidB = await buy(service, stripe, "plus", "other@example.com");
    const viaGithub = await githubSession(service, { id: 8803, login: "shared", email: "other@example.com" }, { sessionId: paidB.id });
    const b = (await viaGithub.json()) as SessionResponse;
    assert.equal(b.created, true);
    const again = await githubSession(service, { id: 8803, login: "shared", email: "shared@example.com" });
    assert.equal(again.status, 200, await again.clone().text());
    const back = (await again.json()) as SessionResponse;
    assert.equal(back.account.accountId, b.account.accountId);
    assert.equal(back.account.plan.id, "plus");
    assert.deepEqual((await identities(service, accountNumber(a))).map(([, subject]) => subject), ["google-shared"]);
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
    const { service, stripe, google } = await world();
    const paid = await buy(service, stripe, "max", "squat@example.com");
    const viaGithub = await githubSession(service, { id: 8805, login: "squat", email: "squat@example.com" }, { sessionId: paid.id });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const own = (await viaGithub.json()) as SessionResponse;
    const owner = accountNumber(own);
    assert.equal(own.created, true);
    assert.equal(own.account.email, "squat@example.com");
    // The verified contact-email change moves the email identity; the GitHub verified email
    // recorded at sign-up stays a proof for the account as well.
    assert.equal(await service.directory().changeContactEmail({ account: owner, email: "moved@example.com", now: service.clock.now }), "ok");
    assert.equal(await service.directory().verifiedEmailAccount("moved@example.com"), owner);
    assert.equal(await service.directory().verifiedEmailAccount("squat@example.com"), owner);
    // An old account whose contact email is an unverified address: Google does not link to it by that address.
    const old = await service.signIn({ id: 8808, login: "nocontact" });
    assert.ok(old);
    assert.equal(await service.directory().setEmail(8808, "contact.only@example.com", false, service.clock.now), true);
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-contact", email: "contact.only@example.com" }));
    assert.equal(viaGoogle.status, 403, await viaGoogle.clone().text());
    assert.equal(await errorCode(viaGoogle), "no_account");
    assert.equal(await service.directory().verifiedEmailAccount("contact.only@example.com"), undefined);
  });

  it("records the GitHub verified email on a CLI (device) GitHub sign-in, even for an account made before it was kept", async () => {
    const { service } = await world({ FREE_PLAN: "on", FREE_PLAN_DEVICE_SIGN_IN: "true" });
    const user = { id: 8816, login: "oldcli", email: "oldcli@example.com", createdAt: "2015-01-01T00:00:00Z" };
    const first = await startBrowserFlow(service.request, user);
    assert.equal(first.status, 200, first.page.slice(0, 200));
    const account = await service.directory().resolveIdentity("github", "8816", service.clock.now);
    assert.ok(account !== undefined);
    // Simulate an account made before this release: nothing recorded.
    service.directory().ctx.storage.sql.exec("UPDATE people SET github_verified_email_norm = NULL, github_verified_email_at = NULL WHERE github_id = ?", account);
    // The next CLI GitHub sign-in records it (the account already exists, so admit() updates rather than creates).
    const second = await startBrowserFlow(service.request, user);
    assert.equal(second.status, 200, second.page.slice(0, 200));
    assert.equal(await service.directory().verifiedEmailAccount("oldcli@example.com"), account);
    // An email-code sign-in for the verified address lands on the CLI account.
    const body = await emailSignIn(service, "oldcli@example.com");
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, `acct_${account.toString(36)}`);
  });

  it("records the GitHub verified email on a CLI (device) GitHub sign-up, so email code and Google reach it", async () => {
    const { service, google } = await world({ FREE_PLAN: "on", FREE_PLAN_DEVICE_SIGN_IN: "true" });
    const flow = await startBrowserFlow(service.request, { id: 8815, login: "cliuser", email: "cliuser@example.com", createdAt: "2015-01-01T00:00:00Z" });
    assert.equal(flow.status, 200, flow.page.slice(0, 200));
    const account = await service.directory().resolveIdentity("github", "8815", service.clock.now);
    assert.ok(account !== undefined);
    assert.equal(await service.directory().verifiedEmailAccount("cliuser@example.com"), account);
    // An email-code sign-in for the verified address lands on the CLI account, not the new-user flow.
    const body = await emailSignIn(service, "cliuser@example.com");
    assert.equal(body.created, false);
    assert.equal(body.account.accountId, `acct_${account.toString(36)}`);
    // And a Google sign-in with the same verified address too.
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-cliuser", email: "cliuser@example.com" }));
    assert.equal(viaGoogle.status, 200, await viaGoogle.clone().text());
    assert.equal(((await viaGoogle.json()) as SessionResponse).account.accountId, body.account.accountId);
  });

  it("email-code and Google sign-in reach a Free GitHub-made account (web Free sign-up, then a different method)", async () => {
    const { service, google } = await world({ FREE_PLAN: "on" });
    // A Free web account made by GitHub: GitHub (8809) signs up on dl.new.
    const viaGithub = await githubSession(service, { id: 8809, login: "joefree", email: "joe@example.com" });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const made = (await viaGithub.json()) as SessionResponse;
    assert.equal(made.created, true);
    assert.equal(made.account.freePlan.plan, "free");
    assert.deepEqual(made.account.identities, [{ kind: "github", login: "joefree" }]);
    assert.equal(await service.directory().verifiedEmailAccount("joe@example.com"), accountNumber(made));
    // Email code: the plain sign-in email (an account exists), no "pick a plan" step, lands on the account.
    const code = await emailSignIn(service, "joe@example.com");
    assert.equal(code.created, false);
    assert.equal(code.account.accountId, made.account.accountId);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1, "no second Free account");
    // Google: lands on the same account too, no second account, no welcome email.
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-joefree", email: "joe@example.com" }));
    assert.equal(viaGoogle.status, 200, await viaGoogle.clone().text());
    const g = (await viaGoogle.json()) as SessionResponse;
    assert.equal(g.created, false);
    assert.equal(g.account.accountId, made.account.accountId);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1);
  });

  it("does not send the no-account welcome to a GitHub account made before its verified email was recorded (ENG-1138)", async () => {
    const { service, stripe, google } = await world();
    const paid = await buy(service, stripe, "max", "joe@example.com");
    const viaGithub = await githubSession(service, { id: 8810, login: "oldjoe", email: "joe@example.com" }, { sessionId: paid.id });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const made = (await viaGithub.json()) as SessionResponse;
    const owner = accountNumber(made);
    // Simulate an account made before this release: no verified sign-up email recorded.
    service.directory().ctx.storage.sql.exec("UPDATE people SET github_verified_email_norm = NULL, github_verified_email_at = NULL WHERE github_id = ?", owner);
    assert.equal(await service.directory().verifiedEmailAccount("joe@example.com"), undefined);
    // A Google try with no Google identity on that account is still refused (no identity link by contact email)...
    const refused = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-oldjoe", email: "joe@example.com" }));
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.equal(await errorCode(refused), "no_account");
    await service.settle();
    // ...but no "no account: pick a plan" welcome goes to an address that already has an account.
    assert.equal(service.calls.userEmail.filter((message) => message.to === "joe@example.com" && String(message.subject) === "Welcome to dl.new").length, 0);
    // Same for an email-code start: no new-user "pick a plan" welcome copy.
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "joe@example.com" }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const mail = [...service.calls.userEmail].reverse().find((message) => message.to === "joe@example.com")!;
    assert.doesNotMatch(String(mail.text), /To finish setting up/);
    // Their GitHub sign-in records the verified email (from GitHub, not people.email_norm), and then Google/email land on the account.
    const again = await githubSession(service, { id: 8810, login: "oldjoe", email: "joe@example.com" });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(await service.directory().verifiedEmailAccount("joe@example.com"), owner);
    const now = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-oldjoe", email: "joe@example.com" }));
    assert.equal(now.status, 200, await now.clone().text());
    assert.equal(((await now.json()) as SessionResponse).account.accountId, made.account.accountId);
  });

  it("email-code and Google sign-in reach a GitHub-made account through its verified sign-up address", async () => {
    const { service, stripe, google } = await world();
    const paid = await buy(service, stripe, "max", "joe@example.com");
    const viaGithub = await githubSession(service, { id: 8806, login: "joegh", email: "joe@example.com" }, { sessionId: paid.id });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const made = (await viaGithub.json()) as SessionResponse;
    assert.equal(made.created, true);
    assert.equal(made.account.plan.id, "max");
    assert.equal(await service.directory().verifiedEmailAccount("joe@example.com"), accountNumber(made));
    // Email code: the plain sign-in email (an account exists), 200 landing on the GitHub account.
    const code = await emailSignIn(service, "joe@example.com");
    const mail = [...service.calls.userEmail].reverse().find((message) => message.to === "joe@example.com")!;
    assert.equal(String(mail.subject), "Your dl.new code");
    assert.doesNotMatch(String(mail.text), /To finish setting up/);
    assert.equal(code.created, false);
    assert.equal(code.account.accountId, made.account.accountId);
    assert.equal(code.account.plan.id, "max");
    // The email identity is linked to the account the GitHub sign-up's verified email made.
    assert.deepEqual((await identities(service, accountNumber(made))).sort(), [["email", "joe@example.com"], ["github", "8806"]]);
    // Google: also lands on the GitHub account and links its identity to it.
    const viaGoogle = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-joe-2", email: "joe@example.com" }));
    assert.equal(viaGoogle.status, 200, await viaGoogle.clone().text());
    const googleBody = (await viaGoogle.json()) as SessionResponse;
    assert.equal(googleBody.created, false);
    assert.equal(googleBody.account.accountId, made.account.accountId);
    assert.deepEqual((await identities(service, accountNumber(made))).sort(), [["email", "joe@example.com"], ["github", "8806"], ["google", "google-joe-2"]]);
    // A Google account made first is reached by GitHub through its verified address too, and by email code through Google.
  });

  it("does not send the no-account welcome to an address that already has an account", async () => {
    const { service, stripe, google } = await world();
    const paid = await buy(service, stripe, "max", "joe@example.com");
    const viaGithub = await githubSession(service, { id: 8807, login: "joegh2", email: "joe@example.com" }, { sessionId: paid.id });
    assert.equal(viaGithub.status, 200, await viaGithub.clone().text());
    const made = (await viaGithub.json()) as SessionResponse;
    await service.settle();
    const welcomes = () => service.calls.userEmail.filter((message) => message.to === "joe@example.com" && String(message.subject) === "Welcome to dl.new").length;

    // A Google sign-in that finds no Google identity still lands on the account (email link) rather than welcoming.
    const ok = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-joe-3", email: "joe@example.com" }));
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(((await ok.json()) as SessionResponse).account.accountId, made.account.accountId);
    await service.settle();
    assert.equal(welcomes(), 0);
    // A different address with no account still gets its welcome.
    const other = await googleSession(service, await googleRoundTrip(service, google, { sub: "google-new", email: "brand.new@example.com" }));
    assert.equal(other.status, 403, await other.clone().text());
    await service.settle();
    assert.equal(service.calls.userEmail.filter((message) => message.to === "brand.new@example.com" && String(message.subject) === "Welcome to dl.new").length, 1);
  });
});
