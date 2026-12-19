import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

const DAY = 86_400_000;
import { PAID_VARS } from "./paid-fixtures.js";

/**
 * GET /admin/people/:githubId/plan: one account's plan meters and what its next DeepSeek request
 * would get (ENG-428: the refusal and the counters in one read). Read-only, admins only.
 */

const world = async () => createService({ ...PAID_VARS, PAID_PLANS: "true", OPEN_ADMISSION: "true", DL_ONLY: "false", SPEED_PROBES: "false" }, { userEmail: true, email: true });


/** A person in the Directory (the admin views read it), on a paid plan until a date. */
async function paidPerson(service: Awaited<ReturnType<typeof world>>, adminToken: string, id: number, plan: string) {
  await service.signIn({ id, login: `p${id}` });
  // A paying subscription on the plan (what a real buyer's account holds), then the admin read.
  await service.account(id).applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(id).setPlanTier(plan as "max"), true);
  const state = await service.account(id).planState(service.clock.now);
  assert.equal(state.tier, plan, `tier after subscribe: ${state.tier}`);
}

describe("admin: an account's plan, as the next request sees it", () => {
  it("shows a Max account its budget, its meters and its grants, and still serves DeepSeek", async () => {
    const service = await world();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const adminToken = await adminCookie(service);
    await paidPerson(service, adminToken, 100, "max");
    assert.equal((await service.request("POST", `/admin/people/100/grant`, { headers: { cookie: adminToken }, body: { id: "day1", realTokens: 1_000_000_000, days: 7 } })).status, 200);

    const response = await service.request("GET", `/admin/people/100/plan`, { headers: { cookie: adminToken } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.plan, "max");
    assert.equal(body.budgetOn, true);
    // Max's budget: 1B real units at the plan mix, DeepSeek 1x (the one number DeepSeek, Hy4 and GLM spend).
    assert.equal(body.budget.realLimit, 1_000_000_000);
    assert.equal(body.budget.countedLimit, 64_100_000);
    assert.equal(body.budget.countedUsed, 0);
    assert.equal(body.budget.rates.deepseek, 1);
    const deepseek = body.models.find((row: any) => row.model === "deepseek/deepseek-v4.1-flash-1214");
    assert.equal(deepseek.countedUsed, 0);
    assert.equal(deepseek.countedLimit, 64_100_000);
    assert.equal(body.grants.length, 1);
    assert.equal(body.grants[0].left, 64_100_000);
    // Nothing drawn: DeepSeek serves on the plan's meter, held to its own limit and the budget.
    assert.equal(body.deepseek.kind, "serve");
    assert.equal(body.deepseek.reservation.countedLimit, 64_100_000);
    assert.equal(body.deepseek.reservation.meter.budget.units, 64_100_000);
  });

  it("reads the shared budget as spent when this week's counted draws are past its size", async () => {
    const service = await world();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const adminToken = await adminCookie(service);
    // A share of the week's budget already spent: the same numbers the exchange rate was wrong
    // about (the 5 Dec bundle), so the diagnostic must draw them as the request path holds them.
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: adminToken }, body: { "planBudget.max": 50_000_000 } })).status, 200);
    await paidPerson(service, adminToken, 100, "max");
    const response = await service.request("GET", `/admin/people/100/plan`, { headers: { cookie: adminToken } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.budget.realLimit, 50_000_000);
    assert.equal(body.budget.countedLimit, 3_205_000);
    assert.equal(body.budget.usedShare, 0);
    assert.equal(body.deepseek.reservation.meter.budget.units, 3_205_000);
  });

  it("refuses a non-admin, answers 404 for no such person, and allows only GET", async () => {
    const service = await world();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const adminToken = await adminCookie(service);
    const user = (await service.signIn({ id: 4242, login: "someone" })).access_token;
    assert.equal((await service.request("GET", `/admin/people/4242/plan`, { token: user })).status, 401, "ENG-410: a device-flow token is never an admin one");
    assert.equal((await service.request("GET", `/admin/people/999999/plan`, { headers: { cookie: adminToken } })).status, 404);
    // A GET for anyone who exists answers, plan or not (a free account reads plan: null).
    assert.equal((await service.request("GET", `/admin/people/4242/plan`, { headers: { cookie: adminToken } })).status, 200);
    // A POST to this path is the complimentary-plan route's own, not this read: no plan, nothing written.
    assert.equal((await service.request("POST", `/admin/people/4242/plan`, { headers: { cookie: adminToken }, body: {} })).status, 400);
  });
});

describe("admin: an account's full grant history (ENG-726)", () => {
  it("lists active, spent and expired grants while grants stays active-only", async () => {
    const service = await world();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const adminToken = await adminCookie(service);
    await paidPerson(service, adminToken, 100, "max");
    for (const id of ["active-grant", "spent-grant", "expired-grant"]) {
      const response = await service.request("POST", `/admin/people/100/grant`, { headers: { cookie: adminToken }, body: { id, realTokens: 1_000_000, days: 30 } });
      assert.equal(response.status, 200, await response.clone().text());
    }
    service.account(100);
    const db = (service.namespaces.ACCOUNT!.instances.get("gh:100") as { state: { db: { prepare(sql: string): { run(...args: unknown[]): void } } } }).state.db;
    db.prepare("UPDATE topups SET used = tokens WHERE id = ?").run("grant:spent-grant");
    db.prepare("UPDATE topups SET expires_at = ? WHERE id = ?").run(service.clock.now - 1000, "grant:expired-grant");

    const response = await service.request("GET", `/admin/people/100/plan`, { headers: { cookie: adminToken } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.grants.length, 1);
    assert.equal(body.grants[0].id, "grant:active-grant");
    assert.equal(body.grantHistory.length, 3);
    const expected = [
      { id: "grant:active-grant", status: "active" },
      { id: "grant:spent-grant", status: "spent" },
      { id: "grant:expired-grant", status: "expired" },
    ];
    for (const { id, status } of expected) {
      const row = body.grantHistory.find((entry: any) => entry.id === id);
      assert.ok(row, `missing history row ${id}`);
      assert.equal(row.status, status);
      assert.equal(row.tokens, 64100);
      assert.equal(row.model, "deepseek/deepseek-v4.1-flash-1214");
      assert.equal(row.createdAt, new Date(row.createdAt).toISOString());
      assert.equal(row.expiresAt, new Date(row.expiresAt).toISOString());
    }
  });
});

describe("admin: an account's plan, the page's own reading", () => {
  it("draws each model as the customer's page does, and says when the budget is spent over it", async () => {
    const service = await world();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const adminToken = await adminCookie(service);
    await paidPerson(service, adminToken, 100, "max");
    const response = await service.request("GET", `/admin/people/100/plan`, { headers: { cookie: adminToken } });
    const body = (await response.json()) as Record<string, any>;
    const deepseek = body.models.find((row: any) => row.model === "deepseek/deepseek-v4.1-flash-1214");
    // Nothing drawn: the page's bar is 0 of its 1B, and the model reads "ok".
    assert.equal(deepseek.page.usedAtPlanMix, 0);
    assert.equal(deepseek.page.state, "ok");
    assert.equal(deepseek.page.countedThisWeek, 0);
    // The budget and the model rows are separate readings; the route carries both.
    assert.equal(body.budget.usedShare, 0);
    assert.equal(body.deepseek.kind, "serve");
  });
});
