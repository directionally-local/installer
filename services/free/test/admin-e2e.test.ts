import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, createService, errorCode, type Service } from "./harness.js";
import { DL, PAID_VARS, lastCode } from "./paid-fixtures.js";

/**
 * ENG-480: the end-to-end test's two admin routes (e2e/). A sign-in code without the inbox and a
 * plan without the card, for throwaway addresses in E2E_ALLOWLIST, and 404 for everyone else.
 */
const TEST_EMAIL = "e2e-480@example.com";
const ALLOWED = { E2E_ALLOWLIST: `someone@else.example, ${TEST_EMAIL}` };

async function world(vars: Record<string, string>): Promise<{ service: Service; bearer: Record<string, string> }> {
  // The pilot sign-up makes the Free account a completed checkout would have, for the listed test address.
  const service = await createService({ ...PAID_VARS, PILOT_SIGNUP: "1", PILOT_EMAILS: TEST_EMAIL, ...vars }, { userEmail: true });
  // As the dashboard sends it: its session cookie, as a bearer (tests pass headers, not `token`).
  const cookie = await adminSignIn(service.request);
  const bearer = { authorization: `Bearer ${cookie.slice(cookie.indexOf("=") + 1)}` };
  return { service, bearer };
}

/** A fresh admin dashboard session for the same admin GitHub id, as a bearer, from its own network. */
async function freshAdminBearer(service: Service, ip: string): Promise<Record<string, string>> {
  const start = await service.request("GET", "/admin/signin", { ip });
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const oauthCookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const callback = await service.request(
    "GET",
    `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: ADMIN_ID, login: "owner" }))}&state=${encodeURIComponent(state)}`,
    { headers: { cookie: oauthCookie, origin: "null", "sec-fetch-site": "same-origin" }, ip },
  );
  const cookie = callback.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_admin="))?.split(";")[0];
  assert.ok(cookie, `admin signin: no admin cookie (${callback.status})`);
  return { authorization: `Bearer ${cookie.slice(cookie.indexOf("=") + 1)}` };
}

/** A Free account for TEST_EMAIL through the pilot sign-up: a code at /web/auth/email/start, then verify. */
async function freeAccount(service: Service): Promise<{ accountId: string; token: string }> {
  assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: TEST_EMAIL }, headers: DL })).status, 200);
  const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: TEST_EMAIL, code: lastCode(service, TEST_EMAIL) }, headers: DL });
  assert.equal(verify.status, 200, await verify.clone().text());
  const body = (await verify.json()) as { token: string; account: { accountId: string } };
  return { accountId: body.account.accountId, token: body.token };
}

describe("admin /admin/e2e (the end-to-end test's shortcuts)", () => {
  it("answers 404 while E2E_ALLOWLIST is unset, even for the admin", async () => {
    const { service, bearer } = await world({});
    for (const path of ["/admin/e2e/login-code", "/admin/e2e/plan"]) {
      const response = await service.request("POST", path, { headers: bearer, body: { email: TEST_EMAIL, plan: "starter" } });
      assert.equal(response.status, 404, `${path}: ${await response.clone().text()}`);
      assert.equal(await errorCode(response), "not_found");
    }
  });

  it("needs the admin, never an account's own sign-in", async () => {
    const { service } = await world(ALLOWED);
    const anonymous = await service.request("POST", "/admin/e2e/login-code", { body: { email: TEST_EMAIL } });
    assert.equal(anonymous.status, 401);
    const { token } = await freeAccount(service);
    const member = await service.request("POST", "/admin/e2e/login-code", { token, body: { email: TEST_EMAIL } });
    assert.equal(member.status, 401);
  });

  it("returns the live sign-in code for a listed address, and /web/auth/email/verify takes it", async () => {
    const { service, bearer } = await world(ALLOWED);
    const asked = await service.request("POST", "/admin/e2e/login-code", { headers: bearer, body: { email: " E2E-480@Example.com " } });
    assert.equal(asked.status, 200, await asked.clone().text());
    const { code, expiresIn } = (await asked.json()) as { code: string; expiresIn: number };
    assert.match(code, /^\d{6}$/);
    assert.equal(expiresIn, 600);
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: TEST_EMAIL, code }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    assert.equal(((await verify.json()) as { created: boolean }).created, true);
  });

  it("replaces an older code when asked again, so the returned one is the live one", async () => {
    const { service, bearer } = await world(ALLOWED);
    const first = (await (await service.request("POST", "/admin/e2e/login-code", { headers: bearer, body: { email: TEST_EMAIL } })).json()) as { code: string };
    const second = (await (await service.request("POST", "/admin/e2e/login-code", { headers: bearer, body: { email: TEST_EMAIL } })).json()) as { code: string };
    assert.equal(second.code.length, 6);
    assert.equal((await service.request("POST", "/web/auth/email/verify", { body: { email: TEST_EMAIL, code: first.code } })).status, 400);
    assert.equal((await service.request("POST", "/web/auth/email/verify", { body: { email: TEST_EMAIL, code: second.code } })).status, 200);
  });

  it("answers 404 for an address that isn't listed", async () => {
    const { service, bearer } = await world(ALLOWED);
    const response = await service.request("POST", "/admin/e2e/login-code", { headers: bearer, body: { email: "stranger@example.com" } });
    assert.equal(response.status, 404);
    assert.equal(await errorCode(response), "not_found");
    assert.equal(service.calls.userEmail.length, 0, "nothing was sent");
  });

  it("writes a listed account's plan like a completed Checkout, and returns the account view", async () => {
    const { service, bearer } = await world(ALLOWED);
    const { accountId, token } = await freeAccount(service);
    const set = await service.request("POST", "/admin/e2e/plan", { headers: bearer, body: { email: TEST_EMAIL, plan: "starter" } });
    assert.equal(set.status, 200, await set.clone().text());
    const { account } = (await set.json()) as { account: Record<string, any> };
    assert.equal(account.accountId, accountId);
    assert.equal(account.plan.id, "starter");
    assert.equal(account.plan.status, "active");
    assert.equal(account.plan.periodEnd, null, "no period end: nothing ever bills it");
    // The account itself (its own sign-in) reads the plan too, and is no admin.
    const me = (await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>;
    assert.equal(me.accountId, accountId);
    const accountNumber = (await service.directory().resolveIdentity("email", TEST_EMAIL, service.clock.now)) as number;
    const acct = service.account(accountNumber);
    const before = await acct.billing();
    assert.equal(before.tier, "starter", JSON.stringify({ before, accountNumber}));
    assert.equal(await acct.paidPlan(service.clock.now), "starter");
  });

  it("ENG-1050: rate-limits per admin session, so one exhausted session does not 429 another", async () => {
    const { service } = await world(ALLOWED);
    const sessionA = await freshAdminBearer(service, "10.250.0.2");
    const sessionB = await freshAdminBearer(service, "10.250.0.3");
    const call = (headers: Record<string, string>) =>
      service.request("POST", "/admin/e2e/login-code", { headers, body: { email: TEST_EMAIL } });
    for (let i = 0; i < 60; i++) {
      const ok = await call(sessionA);
      assert.equal(ok.status, 200, `request ${i + 1}: ${await ok.clone().text()}`);
    }
    const limited = await call(sessionA);
    assert.equal(limited.status, 429);
    assert.equal(await errorCode(limited), "rate_limited");
    const other = await call(sessionB);
    assert.equal(other.status, 200, await other.clone().text());
  });

  it("ENG-1050: broadcasts keep their own bucket, so an exhausted admin session can still dry-run one", async () => {
    const { service } = await world(ALLOWED);
    const session = await freshAdminBearer(service, "10.250.0.4");
    const call = () => service.request("POST", "/admin/e2e/login-code", { headers: session, body: { email: TEST_EMAIL } });
    for (let i = 0; i < 60; i++) assert.equal((await call()).status, 200);
    assert.equal((await call()).status, 429);
    const dry = await service.request("POST", "/admin/emails/broadcast", {
      headers: session,
      body: {
        subject: "a quick check-in",
        text: "hey,\n\nhow is dl going? reply to sina@directionallylocal.com or see https://dl.new/Docs.\n\nsina",
        audience: "all",
        dryRun: true,
      },
    });
    assert.equal(dry.status, 200, await dry.clone().text());
  });

  it("ENG-1050: monitor control calls keep their own bucket when the session's general bucket is exhausted", async () => {
    const { service } = await world(ALLOWED);
    const session = await freshAdminBearer(service, "10.250.0.5");
    const call = (path: string) => service.request("GET", path, { headers: session });
    for (let i = 0; i < 60; i++) assert.equal((await call("/admin/not-a-route")).status, 404);
    assert.equal((await call("/admin/not-a-route")).status, 429);
    const config = await call("/admin/config");
    assert.equal(config.status, 200, await config.clone().text());
    const login = await service.request("POST", "/admin/e2e/login-code", { headers: session, body: { email: TEST_EMAIL } });
    assert.equal(login.status, 200, await login.clone().text());
  });

  it("sets a plan only for a listed address, a known plan and an account that exists", async () => {
    const { service, bearer } = await world(ALLOWED);
    const { accountId, token } = await freeAccount(service);
    const unlisted = await service.request("POST", "/admin/e2e/plan", { headers: bearer, body: { email: "stranger@example.com", plan: "starter" } });
    assert.equal(unlisted.status, 404);
    assert.equal(await errorCode(unlisted), "not_found");
    const badPlan = await service.request("POST", "/admin/e2e/plan", { headers: bearer, body: { email: TEST_EMAIL, plan: "platinum" } });
    assert.equal(badPlan.status, 400);
    const noAccount = await service.request("POST", "/admin/e2e/plan", { headers: bearer, body: { email: "someone@else.example", plan: "starter" } });
    assert.equal(noAccount.status, 404);
    assert.equal(await errorCode(noAccount), "no_account");
    const still = (await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>;
    assert.equal(still.accountId, accountId);
    assert.equal(still.plan, null);
  });
});
