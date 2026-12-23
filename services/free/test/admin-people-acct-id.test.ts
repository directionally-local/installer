import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, errorCode, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { accountIdOf, parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-1009: the admin /admin/people/:id routes take an account's public acct_ id wherever they
 * took only the numeric account number. GET /admin/people?acct_id=acct_... already resolved via
 * parseAccountId; the meters, grants revoke and person-action routes now do the same.
 */

async function world() {
  const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  const cookie = await adminCookie(service);
  return { service, cookie };
}

const acctOf = (account: number): string => accountIdOf(account);

describe("admin /admin/people/:id accepts an account's acct_ id (ENG-1009)", () => {
  it("GET /admin/people/<acct_id> returns the same detail as the numeric id", async () => {
    const { service, cookie } = await world();
    const numeric = await service.request("GET", `/admin/people/${ADMIN_ID}`, { headers: { cookie } });
    assert.equal(numeric.status, 200, await numeric.clone().text());
    const acct = await service.request("GET", `/admin/people/${acctOf(ADMIN_ID)}`, { headers: { cookie } });
    assert.equal(acct.status, 200, await acct.clone().text());
    assert.deepEqual(await acct.json(), await numeric.json());
  });

  it("POST /admin/people/<acct_id>/internal works for an existing account and 404s for an acct_ id with no account", async () => {
    const { service, cookie } = await world();
    await service.signIn({ id: 4242, login: "tester" });
    const existing = await service.request("POST", `/admin/people/${acctOf(4242)}/internal`, { headers: { cookie }, body: { name: "acct internal test" } });
    assert.ok(existing.status === 200 || existing.status === 201, `expected 200/201, got ${existing.status}: ${await existing.clone().text()}`);
    const body = (await existing.json()) as { githubId: number; name: string };
    assert.equal(body.githubId, 4242);
    assert.equal(body.name, "acct internal test");

    // An acct_ id that parses but has no account behind it.
    const missing = await service.request("POST", `/admin/people/${acctOf(999999)}/internal`, { headers: { cookie }, body: { name: "nobody" } });
    assert.equal(missing.status, 404);
    assert.equal(await errorCode(missing), "not_found");
  });

  it("DELETE /admin/people/<acct_id>/grants/<id> works", async () => {
    const { service, cookie } = await world();
    await service.signIn({ id: 8800, login: "mistake" });
    const granted = await service.request("POST", `/admin/people/${acctOf(8800)}/grant`, { headers: { cookie }, body: { id: "eng1009-oops", realTokens: 10_000, days: 30 } });
    assert.equal(granted.status, 200, await granted.clone().text());
    const revoked = await service.request("DELETE", `/admin/people/${acctOf(8800)}/grants/${encodeURIComponent("grant:eng1009-oops")}`, { headers: { cookie } });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    const body = (await revoked.json()) as { githubId: number; revoked: { id: string } };
    assert.equal(body.githubId, 8800);
    assert.equal(body.revoked.id, "grant:eng1009-oops");
  });

  it("numeric ids still work on every route", async () => {
    const { service, cookie } = await world();
    await service.signIn({ id: 4242, login: "tester" });
    assert.equal((await service.request("GET", `/admin/people/${ADMIN_ID}`, { headers: { cookie } })).status, 200);
    assert.equal((await service.request("GET", `/admin/people/${ADMIN_ID}/meters`, { headers: { cookie } })).status, 200);
    const flagged = await service.request("POST", "/admin/people/4242/internal", { headers: { cookie }, body: { name: "numeric internal test" } });
    assert.ok(flagged.status === 200 || flagged.status === 201, `expected 200/201, got ${flagged.status}`);
    await service.signIn({ id: 8800, login: "mistake" });
    const granted = await service.request("POST", "/admin/people/8800/grant", { headers: { cookie }, body: { id: "eng1009-num", realTokens: 10_000, days: 30 } });
    assert.equal(granted.status, 200, await granted.clone().text());
    const revoked = await service.request("DELETE", `/admin/people/8800/grants/${encodeURIComponent("grant:eng1009-num")}`, { headers: { cookie } });
    assert.equal(revoked.status, 200, await revoked.clone().text());
  });

  it("a malformed acct_ id is refused with 404", async () => {
    const { service, cookie } = await world();
    for (const bad of ["acct_", "acct_ABC", "acct_zzzzzzzzzzzz", "acct_0", "acct_-1", "acct_123456789012"]) {
      assert.equal(parseAccountId(bad), undefined, `${bad} should not parse`);
      assert.equal((await service.request("GET", `/admin/people/${bad}`, { headers: { cookie } })).status, 404, `GET ${bad}`);
      assert.equal((await service.request("POST", `/admin/people/${bad}/internal`, { headers: { cookie }, body: { name: "x" } })).status, 404, `POST ${bad}/internal`);
      assert.equal((await service.request("GET", `/admin/people/${bad}/meters`, { headers: { cookie } })).status, 404, `GET ${bad}/meters`);
      assert.equal((await service.request("DELETE", `/admin/people/${bad}/grants/${encodeURIComponent("grant:x")}`, { headers: { cookie } })).status, 404, `DELETE ${bad}/grants`);
    }
  });
});
