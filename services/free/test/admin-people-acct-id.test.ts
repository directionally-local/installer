import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, type Service } from "./harness.js";
import { DL, PAID_VARS, lastCode } from "./paid-fixtures.js";
import { accountIdOf, parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-1009: admin routes that address one person accept either the numeric account id or the
 * public acct_<base36> id, and every response still reports the numeric githubId.
 */

const world = async () =>
  createService({ ...PAID_VARS, PAID_PLANS: "true", PILOT_SIGNUP: "1", PILOT_EMAILS: "@example.com" }, { userEmail: true, email: true });

/** A Free account made by the pilot email sign-up: its account number is a paid account number (acct_...). */
async function freeAccount(service: Service, email: string) {
  assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email }, headers: DL })).status, 200);
  const verify = await service.request("POST", "/web/auth/email/verify", { body: { email, code: lastCode(service, email) }, headers: DL });
  assert.equal(verify.status, 200, await verify.clone().text());
  const body = (await verify.json()) as { token: string; account: { accountId: string } };
  const account = parseAccountId(body.account.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { token: body.token, account, accountId: accountIdOf(account) };
}

const adminHeaders = async (service: Service) => ({ cookie: await adminCookie(service) });

describe("admin people routes accept acct_ ids (ENG-1009)", () => {
  it("GET /admin/people/:id works with the acct_ id and the numeric id, both reporting the numeric githubId", async () => {
    const service = await world();
    const { account, accountId } = await freeAccount(service, "acctview@example.com");
    assert.match(accountId, /^acct_[0-9a-z]+$/);

    const byAcct = await service.request("GET", `/admin/people/${accountId}`, { headers: await adminHeaders(service) });
    assert.equal(byAcct.status, 200, await byAcct.clone().text());
    const acctBody = (await byAcct.json()) as Record<string, any>;
    assert.equal(acctBody.githubId, account);

    const byNumber = await service.request("GET", `/admin/people/${account}`, { headers: await adminHeaders(service) });
    assert.equal(byNumber.status, 200, await byNumber.clone().text());
    const numberBody = (await byNumber.json()) as Record<string, any>;
    assert.equal(numberBody.githubId, account);
    assert.equal(acctBody.login, numberBody.login);
  });

  it("POST /admin/people/:acct_id/internal flags the account and reports the numeric githubId", async () => {
    const service = await world();
    const { account, accountId } = await freeAccount(service, "acctinternal@example.com");

    const flagged = await service.request("POST", `/admin/people/${accountId}/internal`, {
      headers: await adminHeaders(service),
      body: { name: "eng1009 test" },
    });
    assert.ok(flagged.status === 200 || flagged.status === 201, `status ${flagged.status}: ${await flagged.clone().text()}`);
    const body = (await flagged.json()) as Record<string, any>;
    assert.equal(body.githubId, account);
    assert.equal(body.accountId, accountId);
    assert.equal(body.name, "eng1009 test");
    assert.equal(await service.directory().isInternalAccount(account), true);

    const view = await service.request("GET", `/admin/people/${accountId}`, { headers: await adminHeaders(service) });
    assert.equal(view.status, 200, await view.clone().text());
    assert.equal(((await view.json()) as Record<string, any>).githubId, account);
  });

  it("GET /admin/people/:acct_id/plan and /meters answer 200 with the numeric githubId", async () => {
    const service = await world();
    const { account, accountId } = await freeAccount(service, "acctplan@example.com");

    const plan = await service.request("GET", `/admin/people/${accountId}/plan`, { headers: await adminHeaders(service) });
    assert.equal(plan.status, 200, await plan.clone().text());
    assert.equal(((await plan.json()) as Record<string, any>).githubId, account);

    const meters = await service.request("GET", `/admin/people/${accountId}/meters`, { headers: await adminHeaders(service) });
    assert.equal(meters.status, 200, await meters.clone().text());
    assert.equal(((await meters.json()) as Record<string, any>).githubId, account);
  });

  it("POST /admin/people/:acct_id/grant and DELETE /admin/people/:acct_id/grants/:id work", async () => {
    const service = await world();
    const { account, accountId } = await freeAccount(service, "acctgrant@example.com");

    const granted = await service.request("POST", `/admin/people/${accountId}/grant`, {
      headers: await adminHeaders(service),
      body: { id: "eng1009-grant", realTokens: 10_000, days: 30 },
    });
    assert.equal(granted.status, 200, await granted.clone().text());
    const grantBody = (await granted.json()) as Record<string, any>;
    assert.equal(grantBody.githubId, account);
    assert.equal(grantBody.grant.id, "eng1009-grant");

    const revoked = await service.request("DELETE", `/admin/people/${accountId}/grants/${encodeURIComponent("grant:eng1009-grant")}`, {
      headers: await adminHeaders(service),
    });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    const revokedBody = (await revoked.json()) as Record<string, any>;
    assert.equal(revokedBody.githubId, account);
    assert.equal(revokedBody.revoked.id, "grant:eng1009-grant");

    const view = await service.request("GET", `/admin/people/${account}`, { headers: await adminHeaders(service) });
    assert.equal(view.status, 200, await view.clone().text());
    assert.deepEqual(((await view.json()) as Record<string, any>).tokenGrants, []);
  });

  it("unknown valid-shaped acct_ id is 404 not_found; malformed acct_ falls through to the generic 404", async () => {
    const service = await world();
    const unknown = await service.request("GET", "/admin/people/acct_zzzzzzzzzzz", { headers: await adminHeaders(service) });
    assert.equal(unknown.status, 404);
    assert.equal(await errorCode(unknown), "not_found");

    const malformed = await service.request("GET", "/admin/people/acct_", { headers: await adminHeaders(service) });
    assert.equal(malformed.status, 404);
    const malformedBody = (await malformed.json()) as Record<string, any>;
    assert.equal(malformedBody.error.code, "not_found");
    assert.equal(malformedBody.error.message, "GET /admin/people/acct_ isn't a route.");

    const upper = await service.request("GET", "/admin/people/acct_ZZ", { headers: await adminHeaders(service) });
    assert.equal(upper.status, 404);
    assert.equal(((await upper.json()) as Record<string, any>).error.message, "GET /admin/people/acct_ZZ isn't a route.");
  });

  it("a non-admin token still gets 401 before the route runs", async () => {
    const service = await world();
    const { account, accountId, token } = await freeAccount(service, "acctnonadmin@example.com");

    const view = await service.request("GET", `/admin/people/${accountId}`, { token });
    assert.equal(view.status, 401);
    const internal = await service.request("POST", `/admin/people/${accountId}/internal`, { token, body: { name: "eng1009 nope" } });
    assert.equal(internal.status, 401);
    assert.equal(await service.directory().isInternalAccount(account), false);
  });
});
