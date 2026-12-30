import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig } from "../src/config.js";
import { planLimits } from "../src/plans.js";
import { weekEnd } from "../src/week.js";

/**
 * ENG-189 slice 1b: the team object in the Directory and the manual set-up path in /admin. A team
 * is one owner, a tier and a seat count; each seat is an account on the tier's own per-model
 * meters (no pooling), and a removed seat holds to the next weekly reset.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";

/** Small caps for the limit test (World B): Team is 2,000 real DeepSeek tokens a seat a week. */
const SMALL_TIERS = JSON.stringify({
  team: { priceUsd: 100, realDeepseekTokens: 2000, realKimiTokens: 100 },
  team_plus: { priceUsd: 250, realDeepseekTokens: 5000, realKimiTokens: 200 },
  team_max: { priceUsd: 500, realDeepseekTokens: 10000, realKimiTokens: 300 },
});

let ips = 0;
const ip = () => `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

const teamAdmin = (service: Service, cookie: string, method: string, path: string, body?: unknown) =>
  service.request(method, `/admin/teams${path}`, { headers: { cookie }, ...(body === undefined ? {} : { body }) });

const errorOf = async (response: Response) => ((await response.json()) as { error: Record<string, any> }).error;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", LUMINAL_API_KEY: "lum-test", ...vars });
  const admin = await adminCookie(service);
  const alice = (await service.signIn({ id: 100, login: "alice" })).access_token;
  const bob = (await service.signIn({ id: 101, login: "bob" })).access_token;
  return { service, admin, alice, bob };
}

const worldB = () => world({ TEAM_TIERS: SMALL_TIERS });

describe("team plans: the manual set-up (ENG-189)", () => {
  it("creates a team with its owner on seat 1, adds a member by account, and meters each seat", async () => {
    const { service, admin, bob } = await world();
    const created = await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 3 });
    assert.equal(created.status, 201, await created.clone().text());
    const team = ((await created.json()) as any).team;
    assert.equal(team.members.length, 1);
    assert.equal(team.members[0].role, "owner");
    assert.equal(team.members[0].seat, 1);
    assert.equal(team.mrrUsd, 300);

    const state = await service.account(100).planState(service.clock.now);
    assert.equal(state.tier, "team");
    assert.equal(state.team?.id, team.id);

    const config = readFreeConfig(service.env);
    const limits = Object.fromEntries(planLimits("team", config).map((limit) => [limit.model, limit.realTokens]));
    assert.equal(limits[MODEL], 2_000_000_000);
    assert.equal(limits[KIMI], 4_000_000);
    assert.equal(limits[HY4], 3_000_000_000);
    assert.equal(limits[GLM], 600_000_000);

    const added = await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 });
    assert.equal(added.status, 200, await added.clone().text());
    const afterAdd = ((await added.json()) as any).team;
    assert.equal(afterAdd.members.length, 2);
    assert.equal(afterAdd.seats, 3);

    const got = await teamAdmin(service, admin, "GET", `/${team.id}`);
    assert.equal(got.status, 200, await got.clone().text());
    const view = ((await got.json()) as any).team;
    assert.equal(view.members.length, 2);
    assert.equal(view.members[0].account, 100);
    assert.equal(view.members[0].role, "owner");
    assert.equal(view.mrrUsd, 300);
    for (const member of view.members) assert.equal(member.budget.realTokens, 2_000_000_000);

    // One chat on bob's own meter: his usage shows, alice's stays at zero.
    const served = await chat(service, bob, MODEL);
    assert.equal(served.status, 200, await served.clone().text());
    const after = ((await (await teamAdmin(service, admin, "GET", `/${team.id}`)).json()) as any).team;
    const bobView = after.members.find((member: any) => member.account === 101);
    const aliceView = after.members.find((member: any) => member.account === 100);
    assert.ok(bobView.realTokensUsed > 0, JSON.stringify(bobView));
    assert.equal(aliceView.realTokensUsed, 0);
  });

  it("refuses a second team, an unknown account, a full team, too few seats and a non-admin", async () => {
    const { service, admin, alice } = await world();
    await service.signIn({ id: 102, login: "carol" });
    await service.signIn({ id: 103, login: "dave" });
    await service.signIn({ id: 104, login: "erin" });
    const teamA = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 3 })).json()) as any).team;
    const teamB = ((await (await teamAdmin(service, admin, "POST", "", { owner: 102, tier: "team", seats: 2 })).json()) as any).team;

    // 102 is on team B already.
    const already = await teamAdmin(service, admin, "POST", `/${teamA.id}/members`, { account: 102, keepPlan: true });
    assert.equal(already.status, 409);
    assert.equal((await errorOf(already)).code, "already_in_team");

    // An account that never signed in.
    const unknown = await teamAdmin(service, admin, "POST", `/${teamA.id}/members`, { account: 999 });
    assert.equal(unknown.status, 404);
    assert.equal((await errorOf(unknown)).code, "not_found");

    // Team B's two seats fill with its owner and dave; erin has none.
    assert.equal((await teamAdmin(service, admin, "POST", `/${teamB.id}/members`, { account: 103 })).status, 200);
    const full = await teamAdmin(service, admin, "POST", `/${teamB.id}/members`, { account: 104 });
    assert.equal(full.status, 409);
    assert.equal((await errorOf(full)).code, "no_free_seat");

    // Seats cannot drop below the open members.
    const below = await teamAdmin(service, admin, "POST", `/${teamB.id}/seats`, { seats: 1 });
    assert.equal(below.status, 409);
    assert.equal((await errorOf(below)).code, "seats_below_members");

    // A device token is never an admin credential (ENG-410).
    assert.equal((await teamAdmin(service, alice, "GET", "")).status, 401);
  });

  it("removes a seat: the tier holds to the next reset, then the account is on Free", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 3 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    const removed = await teamAdmin(service, admin, "POST", `/${team.id}/members/101/remove`);
    assert.equal(removed.status, 200, await removed.clone().text());
    const body = (await removed.json()) as any;
    const freeFrom = body.member.freeFrom;
    assert.equal(freeFrom, new Date(weekEnd(service.clock.now)).toISOString());
    const date = new Date(freeFrom);
    assert.equal(date.getUTCDay(), 1, "the next Monday");
    assert.equal(date.getUTCHours(), 0);
    assert.equal(date.getUTCMinutes(), 0);

    // The tier holds straight after the removal.
    assert.equal((await service.account(101).planState(service.clock.now)).tier, "team");

    // Past the reset: the seat has ended and the account is on Free.
    service.clock.now = date.getTime() + 1;
    const state = await service.account(101).planState(service.clock.now);
    assert.equal(state.tier, "none");
    assert.equal(state.freePlan, true);
  });

  it("caps each seat on its own meter with a hard stop and no pooling", async () => {
    const { service, admin, alice, bob } = await worldB();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    // 4,000 prompt (3,800 cached) + 10 output counts ~286, over the tier's 128 counted limit: the
    // first request both serves and overshoots (the one-request overshoot the dollar caps have too).
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const first = await chat(service, alice, MODEL);
    assert.equal(first.status, 200, await first.clone().text());

    const second = await chat(service, alice, MODEL);
    assert.equal(second.status, 402, await second.clone().text());
    const error = await errorOf(second);
    assert.equal(error.code, "plan_limit");
    // ENG-490: the seat's own week and cache rate, the reset, and where the fix is; no plan figure.
    // ENG-1212: a team tier shares its weekly budget, so the first sentence names the shared budget
    // and the model that spent it (DeepSeek's counted draw at the plan mix, ~4.46K, the budget).
    assert.match(error.message, /^Your Team weekly budget is used up: DeepSeek ~4\.46K \(shared weekly budget: 100% used; DeepSeek 100%\)\. Your week resets Mon 00:00 UTC\. At this cache rate the same work costs about 1\.1x more tokens\. How to fix it, with worked examples: https:\/\/dl\.new\/caching Kimi K3\.1 still has ~94 left/);
    assert.doesNotMatch(error.message, /\$|\/mo|real tokens a week/, error.message);

    // Bob's own meter is untouched: no pooling.
    const bobFirst = await chat(service, bob, MODEL);
    assert.equal(bobFirst.status, 200, await bobFirst.clone().text());
  });

  it("moves every member to a new tier", async () => {
    const { service, admin } = await worldB();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    const changed = await teamAdmin(service, admin, "POST", `/${team.id}/tier`, { tier: "team_plus" });
    assert.equal(changed.status, 200, await changed.clone().text());

    const config = readFreeConfig(service.env);
    const deepseek = planLimits("team_plus", config).find((limit) => limit.model === MODEL);
    assert.equal(deepseek?.realTokens, 5_000);
    for (const id of [100, 101]) {
      const state = await service.account(id).planState(service.clock.now);
      assert.equal(state.tier, "team_plus");
    }
  });

  it("lists teams with their member count and MRR", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 3 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    const listed = await teamAdmin(service, admin, "GET", "");
    assert.equal(listed.status, 200, await listed.clone().text());
    const body = (await listed.json()) as any;
    assert.equal(body.teams.length, 1);
    assert.equal(body.teams[0].id, team.id);
    assert.equal(body.teams[0].members, 2);
    assert.equal(body.teams[0].mrrUsd, 300);
  });

  it("moves an account off its own plan only when the admin confirms it", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    const until = new Date(service.clock.now + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    assert.equal((await service.request("POST", "/admin/people/101/plan", { headers: { cookie: admin }, body: { plan: "plus", until } })).status, 200);

    const refused = await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 });
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal((await errorOf(refused)).code, "member_has_plan");
    assert.equal((await service.account(101).planState(service.clock.now)).tier, "plus");

    const confirmed = await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101, keepPlan: true });
    assert.equal(confirmed.status, 200, await confirmed.clone().text());
    assert.equal((await service.account(101).planState(service.clock.now)).tier, "team");
  });

  it("deletes a team, handing every seat, the owner's too, back to Free at once", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);

    const deleted = await teamAdmin(service, admin, "POST", `/${team.id}/delete`);
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal((await teamAdmin(service, admin, "GET", `/${team.id}`)).status, 404);
    for (const id of [100, 101]) {
      const state = await service.account(id).planState(service.clock.now);
      assert.equal(state.tier, "none");
      assert.equal(state.freePlan, true);
    }
  });

  it("refuses to delete a team whose member still pays for an individual plan", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);
    // Straight onto the account's webhooks: the member is on Plus of its own while also on the team.
    await service.account(101).applySubscription({ subscriptionId: "sub_test_101", state: "active", periodEnd: service.clock.now + 30 * 86_400_000, tier: "plus", eventAt: service.clock.now });

    const refused = await teamAdmin(service, admin, "POST", `/${team.id}/delete`);
    assert.equal(refused.status, 409, await refused.clone().text());
    const error = await errorOf(refused);
    assert.equal(error.code, "member_still_paying");
    assert.deepEqual(error.members, [{ account: 101, plan: "plus" }]);
    assert.equal((await service.account(100).planState(service.clock.now)).tier, "team");
  });

  it("deletes a team after its owner's subscription was cancelled", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);
    // The owner had a subscription, then cancelled it: the id stays on the billing row (ENG-462).
    await service.account(100).applySubscription({ subscriptionId: "sub_test_100", state: "active", periodEnd: service.clock.now + 30 * 86_400_000, tier: "plus", eventAt: service.clock.now });
    await service.account(100).applySubscription({ subscriptionId: "sub_test_100", state: "canceled", periodEnd: null, eventAt: service.clock.now + 1 });

    const deleted = await teamAdmin(service, admin, "POST", `/${team.id}/delete`);
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal((await teamAdmin(service, admin, "GET", `/${team.id}`)).status, 404);
    for (const id of [100, 101]) {
      const state = await service.account(id).planState(service.clock.now);
      assert.equal(state.tier, "none");
      assert.equal(state.freePlan, true);
    }
  });

  it("deletes a team whose member is on a complimentary plan", async () => {
    const { service, admin } = await world();
    const team = ((await (await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 })).json()) as any).team;
    assert.equal((await teamAdmin(service, admin, "POST", `/${team.id}/members`, { account: 101 })).status, 200);
    // A hand-set plan (POST /admin/people/:id/plan) is no Stripe subscription: no money to keep.
    const until = new Date(service.clock.now + 30 * 86_400_000).toISOString().slice(0, 10);
    assert.equal((await service.request("POST", "/admin/people/101/plan", { headers: { cookie: admin }, body: { plan: "plus", until } })).status, 200);

    const deleted = await teamAdmin(service, admin, "POST", `/${team.id}/delete`);
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal((await teamAdmin(service, admin, "GET", `/${team.id}`)).status, 404);
    // Only the seat is handed back: the member's own complimentary plan is untouched.
    assert.equal((await service.account(101).planState(service.clock.now)).tier, "plus");
  });

  it("refuses to make an account on its own plan the owner unless the admin confirms it", async () => {
    const { service, admin } = await world();
    await service.account(100).applySubscription({ subscriptionId: "sub_test_100", state: "active", periodEnd: service.clock.now + 30 * 86_400_000, tier: "plus", eventAt: service.clock.now });

    const refused = await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 });
    assert.equal(refused.status, 409, await refused.clone().text());
    const error = await errorOf(refused);
    assert.equal(error.code, "owner_has_plan");
    assert.match(error.message, /on plus of its own/);
    assert.equal((await teamAdmin(service, admin, "GET", "")).status, 200);
    assert.equal(((await (await teamAdmin(service, admin, "GET", "")).json()) as any).teams.length, 0);
    assert.equal((await service.account(100).planState(service.clock.now)).tier, "plus");

    const confirmed = await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2, keepPlan: true });
    assert.equal(confirmed.status, 201, await confirmed.clone().text());
    assert.equal((await service.account(100).planState(service.clock.now)).tier, "team");
  });

  it("makes an account that already holds a team seat the owner without keepPlan", async () => {
    const { service, admin } = await world();
    // A stale seat on a team that no longer exists: admin create is the recovery path, and no
    // keepPlan could fix it. The tier is "team", but there is no individual plan to move off.
    await service.account(100).setTeamSeat({ teamId: "gone", tier: "team" });
    assert.equal((await service.account(100).planState(service.clock.now)).tier, "team");

    const created = await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 });
    assert.equal(created.status, 201, await created.clone().text());
    const team = ((await created.json()) as any).team;
    assert.equal(team.members[0].account, 100);
    assert.equal(team.members[0].role, "owner");
    const state = await service.account(100).planState(service.clock.now);
    assert.equal(state.tier, "team");
    assert.equal(state.team?.id, team.id);
  });

  it("makes an account whose individual subscription was cancelled the owner without keepPlan", async () => {
    const { service, admin } = await world();
    // The id stays on the billing row after a cancel (ENG-462), but it is no longer paying.
    await service.account(100).applySubscription({ subscriptionId: "sub_test_100", state: "active", periodEnd: service.clock.now + 30 * 86_400_000, tier: "plus", eventAt: service.clock.now });
    await service.account(100).applySubscription({ subscriptionId: "sub_test_100", state: "canceled", periodEnd: null, eventAt: service.clock.now + 1 });

    const created = await teamAdmin(service, admin, "POST", "", { owner: 100, tier: "team", seats: 2 });
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal((await service.account(100).planState(service.clock.now)).tier, "team");
  });
});
