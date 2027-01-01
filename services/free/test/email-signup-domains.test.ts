import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, emailSignIn, FakeStripe, buy, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { isDisposableDomain, isSignupDisposableDomain, normalizeEmail } from "../src/email-guard.js";

const SAMPLED = [
  "kartu-undangan.com", "fileku.space", "crassusorder.shop", "techservicos.cfd",
  "dfx.codes", "lushen.dev", "snos.work", "lgwu.net",
];
const PERMANENT = [
  "gmail.com", "qq.com", "163.com", "outlook.com", "university.edu",
  "mail.students.university.edu", "proton.me", "protonmail.com", "icloud.com",
  "store.shop", "business.cfd", "developer.codes", "personal.dev", "company.work", "project.space",
  "a.b.c.company.example", "onmicrosoft.com", "notonmicrosoft.com", "tenant.onmicrosoft.com.example",
];

async function world(): Promise<Service> {
  return createService({ ...PAID_VARS, PILOT_SIGNUP: "true", PILOT_EMAILS: "@dfx.codes" }, { userEmail: true });
}

async function assertDisposable(response: Response): Promise<void> {
  assert.equal(response.status, 400, await response.clone().text());
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, "email_disposable");
  assert.equal(body.error.message, "Use a permanent email address: we send your receipts and usage alerts there.");
}

describe("additional disposable domains for new email signups (ENG-1250)", () => {
  for (const domain of SAMPLED) {
    it(`matches ${domain} and nested subdomains, not lookalikes or the shared GitHub check`, () => {
      for (const candidate of [domain, `a9f3.x7b2.${domain}`, domain.toUpperCase()]) {
        assert.equal(isSignupDisposableDomain(candidate), true, candidate);
        assert.equal(isDisposableDomain(candidate), false, "existing vendored/GitHub policy is unchanged");
      }
      for (const candidate of [`not${domain}`, `${domain}.example`, `prefix-${domain}`]) {
        assert.equal(isSignupDisposableDomain(candidate), false, candidate);
      }
    });
  }

  it("matches onmicrosoft tenant domains with DNS label boundaries", () => {
    for (const domain of ["tenant.onmicrosoft.com", "a.b.tenant.onmicrosoft.com", "TENANT.ONMICROSOFT.COM"]) {
      assert.equal(isSignupDisposableDomain(domain), true, domain);
      assert.equal(isDisposableDomain(domain), false, "shared policy unchanged");
    }
  });

  it("does not classify public providers, schools, custom domains or whole TLDs as disposable", () => {
    for (const domain of PERMANENT) {
      assert.equal(isSignupDisposableDomain(domain), false, domain);
      assert.equal(isDisposableDomain(domain), false, domain);
    }
  });

  for (const domain of [...SAMPLED, "tenant.onmicrosoft.com"]) {
    it(`refuses new email signup on ${domain} before any code or account is issued`, async () => {
      const service = await world();
      const email = `new@a9f3.${domain}`;
      const response = await service.request("POST", "/web/auth/email/start", { body: { email }, headers: DL });
      await assertDisposable(response);
      assert.equal(service.calls.userEmail.length, 0);
      assert.equal(service.calls.resend.length, 0);
      assert.equal(await service.directory().verifiedEmailAccount(email), undefined);
      const auth = service.namespaces.AUTH!.getByName("auth") as any;
      const absent = await auth.verifyEmailCode({ emailNorm: email, purpose: "signin", code: "123456", now: service.clock.now });
      assert.equal(absent.ok, false, "no code was issued");
    });
  }

  it("keeps the same refusal as a vendored disposable domain", async () => {
    const service = await world();
    const start = (email: string) => service.request("POST", "/web/auth/email/start", { body: { email }, headers: DL });
    const upstream = await start("new@mailinator.com");
    const sampled = await start("new@dfx.codes");
    assert.equal(sampled.status, upstream.status);
    assert.deepEqual(await sampled.json(), await upstream.json());
  });

  it("still sends codes to legitimate public, school and custom domains", async () => {
    for (const domain of PERMANENT.slice(0, 16)) {
      const service = await world();
      const email = `person@${domain}`;
      const response = await service.request("POST", "/web/auth/email/start", { body: { email }, headers: DL });
      assert.equal(response.status, 200, `${domain}: ${await response.clone().text()}`);
      assert.equal(service.calls.userEmail.length, 1, domain);
    }
  });

  it("refuses a pre-rollout code at verification without creating an account", async () => {
    const service = await world();
    const email = "new@dfx.codes";
    // Simulate a real code issued before the added domain policy was deployed.
    const auth = service.namespaces.AUTH!.getByName("auth") as any;
    const issued = await auth.issueEmailCode({ emailNorm: email, purpose: "signin", now: service.clock.now });
    assert.equal(issued.ok, true);
    await assertDisposable(await service.request("POST", "/web/auth/email/verify", { body: { email, code: issued.code }, headers: DL }));
    assert.equal(await service.directory().verifiedEmailAccount(email), undefined);
    assert.equal(await service.directory().emailInUse(email, 0), false);
    assert.equal(service.calls.userEmail.length, 0);
  });

  it("does not let a checkout id bypass the new-email check", async () => {
    const service = await world();
    await assertDisposable(await service.request("POST", "/web/auth/email/start", { body: { email: "new@dfx.codes", sessionId: "cs_test_unused" }, headers: DL }));
    assert.equal(service.calls.stripe.length, 0, "refused before checkout lookup or code issuance");
    assert.equal(service.calls.userEmail.length, 0);
  });

  for (const kind of ["email", "google", "github"] as const) {
    it(`lets a returning ${kind} account on a newly listed domain sign in by email`, async () => {
      const service = await world();
      const email = "returning@dfx.codes";
      // Seed a pre-rollout account, rather than defeating the new signup gate in the HTTP flow.
      const seeded = await service.directory().startPilotPlan({
        kind, subject: kind === "email" ? normalizeEmail(email) : kind === "github" ? "8810" : "google-returning",
        label: kind === "github" ? "returning" : email, email,
        ...(kind === "github" ? { githubVerifiedEmail: email } : {}), now: service.clock.now,
      });
      await service.account(seeded.account).activate({ githubId: seeded.account, login: "returning", isAdmin: false, now: service.clock.now });
      await service.account(seeded.account).startFreePlan(service.clock.now);
      const signedIn = await emailSignIn(service, email);
      assert.equal(signedIn.created, false);
      assert.equal(await service.directory().resolveIdentity("email", email, service.clock.now), seeded.account);
    });
  }

  it("still sends a sign-in code for a legacy unverified contact address without linking it", async () => {
    const service = await world();
    await service.signIn({ id: 8811, login: "legacy" });
    const email = "legacy@dfx.codes";
    await service.directory().setEmail(8811, email, false, service.clock.now);
    const response = await service.request("POST", "/web/auth/email/start", { body: { email }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.userEmail.filter((message) => message.to === email).length, 1);
    assert.equal(await service.directory().verifiedEmailAccount(email), undefined, "contact email alone is not identity proof");
  });

  it("does not change GitHub signup with a sampled domain", async () => {
    const service = await world();
    const stripe = new FakeStripe(service);
    const email = "github@dfx.codes";
    const checkout = await buy(service, stripe, "starter", email);
    const fragment = await githubRoundTrip(service, { id: 8812, login: "github-user", email });
    assert.match(fragment, /^signin=/);
    const response = await service.request("POST", "/web/auth/github/session", {
      body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: checkout.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL,
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json() as { created: boolean }).created, true);
  });
});
