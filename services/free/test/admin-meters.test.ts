import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, createService } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/** GET /admin/people/:id/meters: an account's own plan meter, read-only, admins only. */
describe("admin: an account's plan meter", () => {
  const world = async () => createService({ ...PAID_VARS, PAID_PLANS: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });

  it("answers the plan state, the meter rows and the dashboard view for an admin", async () => {
    const service = await world();
    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const response = await service.request("GET", `/admin/people/${ADMIN_ID}/meters`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.githubId, ADMIN_ID);
    assert.ok(body.state && typeof body.state === "object");
    assert.ok(body.meters && typeof body.meters === "object");
    assert.ok("usage" in body);
  });

  it("refuses a non-admin, rejects a bad `at`, and allows only GET", async () => {
    const service = await world();
    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const user = (await service.signIn({ id: 4242, login: "someone" })).access_token;
    assert.equal((await service.request("GET", `/admin/people/4242/meters`, { token: user })).status, 401, "ENG-410: a device-flow token is never an admin one");
    assert.equal((await service.request("GET", `/admin/people/4242/meters?at=nope`, { headers: { cookie: await adminCookie(service) } })).status, 400);
    assert.equal((await service.request("POST", `/admin/people/4242/meters`, { headers: { cookie: await adminCookie(service) }, body: {} })).status, 405);
  });
});
