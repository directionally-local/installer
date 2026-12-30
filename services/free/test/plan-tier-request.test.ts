import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";
import { weekStart } from "../src/week.js";
import type { DatabaseSync } from "node:sqlite";

/**
 * ENG-1195: requests.paid was set by the reservation path (every metered reservation wrote
 * paid=1), so Free plan requests were logged as paid. Each request now stores the account's plan
 * tier as plan_tier (none/free/lite/starter/plus/max/fast/pro, team tiers as-is) and
 * customer-supplier-cost byPaid reads it. The cap buckets (spend_weeks, provider free share,
 * daily_activity) stay on requests.paid exactly as before: plan_tier is reporting only.
 */

const NOW = Date.UTC(2026, 10, 26, 9); // Thursday
const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
// One request of luminalUsage(4000, 10, 3800) counts 286 (see free-plan.test.ts): a 5,000
// real-token week is 321 counted, so the 3rd request is refused.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

async function github(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

async function freeAccount(service: Service, user: { id: number; login: string; email: string }) {
  const response = await github(service, user);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  const account = parseAccountId(body.account?.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { token: body.token as string, key: ((await made.json()) as { key: string }).key, account };
}

const chat = (service: Service, key: string, model = MODEL) =>
  service.request("POST", "/v1/chat/completions", { token: key, body: { model, messages: [{ role: "user", content: "hello" }] } });

function requestRows(service: Service): Array<{ paid: number; plan_tier: string | null }> {
  return service.directory().ctx.storage.sql.exec("SELECT paid, plan_tier FROM requests ORDER BY id").toArray() as Array<{ paid: number; plan_tier: string | null }>;
}

async function supplierCost(service: Service, since: number, until: number): Promise<any> {
  const response = await service.request("GET", `/admin/customer-supplier-cost.json?since=${since}&until=${until}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

describe("ENG-1195: plan_tier on each request", () => {
  it("Free plan: stores plan_tier 'free', byPaid free matches freePlanDaily, caps stay on record.paid", async () => {
    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { key } = await freeAccount(service, { id: 9101, login: "freeuser", email: "freeuser@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "free");
    assert.equal(rows[0]!.paid, 1, "requests.paid keeps the reservation path's value for compatibility");

    const since = Math.floor(service.clock.now / DAY) * DAY;
    service.clock.now += 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.free.requests, 1);
    assert.equal(report.byPaid.paid.requests, 0);
    assert.ok(report.byPaid.free.creditUsd > 0, JSON.stringify(report.byPaid.free));
    // The Free pool's daily spend (freePlanDaily) is the same day's dollars: within 2%.
    const metricsResponse = await service.request("GET", `/admin/metrics?from=${new Date(since).toISOString()}&to=${new Date(service.clock.now).toISOString()}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(metricsResponse.status, 200);
    const metrics = (await metricsResponse.json()) as { freePlanDaily: Array<{ date: string; usd: number; requests: number }> };
    const day = new Date(since).toISOString().slice(0, 10);
    const daily = metrics.freePlanDaily.find((entry) => entry.date === day);
    assert.ok(daily, JSON.stringify(metrics.freePlanDaily));
    assert.equal(daily!.requests, 1);
    assert.ok(Math.abs(report.byPaid.free.creditUsd - daily!.usd) <= 0.02 * daily!.usd, `${report.byPaid.free.creditUsd} vs ${daily!.usd}`);

    const spend = await service.directory().spend(service.clock.now);
    assert.equal(spend.requests, 0, "the cap bucket stays on record.paid (paid=1), not plan_tier");
    assert.equal(spend.paidRequests, 1, "the cap bucket stays on record.paid (paid=1), not plan_tier");
  });

  it("paid plan: stores its tier, byPaid paid counts it, caps stay on record.paid", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test" });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    assert.equal((await chat(service, token)).status, 200);
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "plus");
    const since = Math.floor(service.clock.now / DAY) * DAY;
    service.clock.now += 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.paid.requests, 1);
    assert.equal(report.byPaid.free.requests, 0);
    assert.ok(report.byPaid.paid.creditUsd > 0, JSON.stringify(report.byPaid.paid));
    const spend = await service.directory().spend(service.clock.now);
    assert.equal(spend.paidRequests, 1);
    assert.equal(spend.requests, 0);
  });

  it("Free plan served by an admin grant: plan_tier stays 'free', byPaid free counts it, caps stay on record.paid", async () => {
    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { key, account } = await freeAccount(service, { id: 9102, login: "granted", email: "granted@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 402, "Free week used up");
    const grant = await service.request("POST", `/admin/people/${account}/grant`, { headers: { cookie: await adminCookie(service) }, body: { id: "eng1195", realTokens: 1_000_000, days: 30 } });
    assert.equal(grant.status, 200, await grant.clone().text());
    assert.equal((await chat(service, key)).status, 200, "served by the grant");
    const rows = requestRows(service);
    assert.equal(rows.length, 3, "two weekly requests and the granted one");
    assert.deepEqual(rows.map((row) => row.plan_tier), ["free", "free", "free"]);
    assert.equal(rows[2]!.paid, 1, "the grant reservation path wrote paid=1");
    const since = Math.floor(service.clock.now / DAY) * DAY;
    service.clock.now += 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.free.requests, 3);
    assert.equal(report.byPaid.paid.requests, 0);
    const spend = await service.directory().spend(service.clock.now);
    assert.equal(spend.requests, 0, "the cap bucket stays on record.paid (paid=1), not plan_tier");
    assert.equal(spend.paidRequests, 3, "the cap bucket stays on record.paid (paid=1), not plan_tier");
  });

  it("Free plan served by a token top-up: plan_tier stays 'free', byPaid free counts it, caps stay on record.paid", async () => {
    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { key, account } = await freeAccount(service, { id: 9103, login: "toppedup", email: "toppedup@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 402);
    const now = service.clock.now;
    await service.account(account).grantTopup({ id: "topup:eng1195", tokens: 1_000_000, createdAt: now, expiresAt: now + 30 * DAY, model: MODEL });
    assert.equal((await chat(service, key)).status, 200, "served by the top-up");
    const rows = requestRows(service);
    assert.equal(rows.length, 3);
    assert.equal(rows[2]!.plan_tier, "free");
    const since = Math.floor(now / DAY) * DAY;
    service.clock.now = now + 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.free.requests, 3);
    const spend = await service.directory().spend(service.clock.now);
    assert.equal(spend.paidRequests, 3, "the cap bucket stays on record.paid (paid=1), not plan_tier");
    assert.equal(spend.requests, 0, "the cap bucket stays on record.paid (paid=1), not plan_tier");
  });

  it("expired-reservation settle: still recorded with the account's plan tier", async () => {
    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { account } = await freeAccount(service, { id: 9104, login: "expired", email: "expired@example.com" });
    const at = service.clock.now;
    const limits = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    await service.account(account).settle({
      reservationId: "missing-reservation",
      charged: 0,
      costUsd: 0,
      limits,
      now: at,
      record: { githubId: account, isAdmin: false, at, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal" },
    } as Parameters<ReturnType<Service["account"]>["settle"]>[0]);
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "free");
    assert.equal(rows[0]!.paid, 0, "the expired path writes paid=0 as before");
  });

  it("abandoned reservation swept by the alarm: a Free plan stream is logged plan_tier 'free' and byPaid counts it free", async () => {
    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { account } = await freeAccount(service, { id: 9105, login: "aborted", email: "aborted@example.com" });
    const person = service.account(account);
    const reserved = await person.reserve({ pool: "deepseek", model: MODEL, promptEstimate: 100, requestedMaxTokens: 400, limits: { weeklyTokens: 50_000_000, weeklyUsd: 5 }, now: service.clock.now });
    assert.equal(reserved.ok, true, JSON.stringify(reserved));
    service.clock.now += 31 * 60_000;
    assert.equal(await person.sweep(service.clock.now), 1, "the abandoned reservation was swept");
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "free", "the abandoned Free plan row names the plan, not NULL");
    assert.equal(rows[0]!.paid, 0, "a Free plan weekly reservation is paid=0 as before");
    const since = Math.floor(service.clock.now / DAY) * DAY;
    service.clock.now += 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.free.requests, 1);
    assert.equal(report.byPaid.paid.requests, 0);
  });

  it("card trial: logs plan_tier 'trial', byPaid counts it not paying", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test" });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const person = service.account(100);
    await person.applySubscription({ subscriptionId: "sub_trial", state: "active", periodEnd: NOW + 30 * DAY, eventAt: 1, tier: "plus", trial: { trialing: true, trialEnd: NOW + 30 * DAY } });
    await person.startTrial({ kind: "card", limit: 100_000_000, realLimit: 20_000_000, startedAt: NOW, endsAt: NOW + 30 * DAY, plan: "plus", subscriptionId: "sub_trial" });
    // A trial serves by its own trial meter; the request row names the trial plan.
    assert.equal((await chat(service, token)).status, 200);
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "trial");
    const since = Math.floor(service.clock.now / DAY) * DAY;
    service.clock.now += 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.free.requests, 1);
    assert.equal(report.byPaid.paid.requests, 0);
    assert.equal(report.rows[0].planTier, "trial");
  });

  it("complimentary plan: logs plan_tier 'comp', byPaid counts it not paying", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test" });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await service.account(100).applySubscription({ subscriptionId: "complimentary_100", state: "active", periodEnd: NOW + 30 * DAY, eventAt: 1, tier: "plus", trial: { trialing: false, trialEnd: null } });
    assert.equal((await chat(service, token)).status, 200);
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "comp");
    const since = Math.floor(service.clock.now / DAY) * DAY;
    service.clock.now += 1_000;
    const report = await supplierCost(service, since, service.clock.now);
    assert.equal(report.byPaid.free.requests, 1);
    assert.equal(report.byPaid.paid.requests, 0);
  });

  it("several paying subscriptions: logs the highest plan on (planState's tier), not the primary's", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test" });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const person = service.account(100);
    // Older subscription: Starter; newer: Max. planState picks Max.
    await person.applySubscription({ subscriptionId: "sub_starter", state: "active", periodEnd: NOW + 60 * DAY, eventAt: 1, tier: "starter" });
    await person.applySubscription({ subscriptionId: "sub_max", state: "active", periodEnd: NOW + 60 * DAY, eventAt: 2, tier: "max" });
    assert.equal((await person.planState(NOW)).tier, "max");
    assert.equal((await chat(service, token)).status, 200);
    const rows = requestRows(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan_tier, "max");
  });

  it("one row per tier: lite, max, fast (any Fast plan), team, lapsed (free)", async () => {
    const tiers: Array<{ tier: string; kind: "sub" | "team" | "lapse" }> = [
      { tier: "lite", kind: "sub" },
      { tier: "max", kind: "sub" },
      { tier: "fast60", kind: "sub" },
      { tier: "team", kind: "team" },
      { tier: "lapse", kind: "lapse" },
    ];
    let id = 9200;
    for (const entry of tiers) {
      id += 1;
      const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: "fw_test" });
      service.clock.now = NOW;
      service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
      const key = (await service.signIn({ id: 100, login: "alice" })).access_token;
      const person = service.account(100);
      if (entry.kind === "sub") {
        await person.applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd: NOW + 60 * DAY, eventAt: 1, tier: entry.tier });
      } else if (entry.kind === "team") {
        await person.setTeamSeat({ teamId: `team_${id}`, tier: "team" });
      } else {
        // ENG-872: a past_due subscription past its 3-day grace is on the Free plan (the lapse).
        await person.applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd: NOW + DAY, eventAt: 1, tier: "plus" });
        await person.applySubscription({ subscriptionId: `sub_${id}`, state: "past_due", periodEnd: NOW + DAY, eventAt: 2, paymentFailed: true });
        service.clock.now = NOW + 4 * DAY + 60_000;
        assert.equal(await person.lapsedFree(service.clock.now), true);
      }
      // The sign-in token expires in an hour: mint a fresh one when the clock moved past it.
      const chatToken = (await service.signIn({ id: 100, login: "alice" })).access_token;
      assert.equal((await chat(service, chatToken)).status, 200, `${entry.tier} request`);
      const rows = requestRows(service);
      assert.equal(rows.length, 1, `${entry.tier}: one row`);
      const expected = entry.tier === "fast60" ? "fast" : entry.tier === "lapse" ? "free" : entry.tier;
      assert.equal(rows[0]!.plan_tier, expected, `${entry.tier} -> ${expected}`);
    }
  });
});


describe("ENG-1199: provider_attempts.plan carries the real plan, not tierOf(META.tier)", () => {
  function attemptPlans(service: Service): string[] {
    return (service.directory().ctx.storage.sql.exec("SELECT plan FROM provider_attempts ORDER BY id").toArray() as Array<{ plan: string }>).map((row) => row.plan);
  }

  it("a Plus subscriber's provider attempt is logged plan 'plus' (not the legacy 'starter')", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test" });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: NOW + 60 * DAY, eventAt: 1, tier: "plus" });
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(attemptPlans(service), ["plus"]);
    // The ledger row and the request row name the same plan (ENG-1195 plan_tier).
    assert.equal(requestRows(service)[0]!.plan_tier, "plus");
  });

  it("a Max subscriber's provider attempt is logged plan 'max'; a Free plan account's is 'free'", async () => {
    const paid = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", ...KEYS, LUMINAL_API_KEY: "lum-test" });
    paid.clock.now = NOW;
    paid.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const token = (await paid.signIn({ id: 100, login: "alice" })).access_token;
    await paid.account(100).applySubscription({ subscriptionId: "sub_max", state: "active", periodEnd: NOW + 60 * DAY, eventAt: 1, tier: "max" });
    assert.equal((await chat(paid, token)).status, 200);
    assert.deepEqual(attemptPlans(paid), ["max"]);

    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { key } = await freeAccount(service, { id: 9106, login: "freeplan", email: "freeplan@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    assert.deepEqual(attemptPlans(service), ["free"]);
    assert.equal(requestRows(service)[0]!.plan_tier, "free");
  });

  it("abandoned sweep: a 'none' tier attempt is logged plan 'free', while requests.plan_tier stays 'none'", async () => {
    // 'none' is a non-paying account that is not on the Free plan (planState has no plan for it).
    // The legacy mapping keeps writing 'free' on provider_attempts.plan; requests.plan_tier stays 'none'.
    const service = await world({ FREE_PLAN: "on", ...SMALL });
    const { account } = await freeAccount(service, { id: 9107, login: "notier", email: "notier@example.com" });
    // Put the account in the 'none' state: no Free plan, no paid plan.
    const db = (service.namespaces.ACCOUNT as any).instances.get(`acct:${account}`).state.db as DatabaseSync;
    db.prepare("DELETE FROM meta WHERE key = 'free_plan_since'").run();
    const person = service.account(account);
    const reserved = await person.reserve({ pool: "deepseek", model: MODEL, promptEstimate: 100, requestedMaxTokens: 400, limits: { weeklyTokens: 50_000_000, weeklyUsd: 5 }, now: service.clock.now });
    assert.equal(reserved.ok, true, JSON.stringify(reserved));
    service.clock.now += 31 * 60_000;
    assert.equal(await person.sweep(service.clock.now), 1, "the abandoned reservation was swept");
    assert.deepEqual(attemptPlans(service), ["free"], "provider_attempts.plan keeps the legacy none -> free mapping");
    assert.equal(requestRows(service)[0]!.plan_tier, "none", "requests.plan_tier is the raw tier, not remapped");
  });

  it("deepseekTestReport lists one row per (account, plan), not MAX(plan) over strings", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true" });
    service.clock.now = NOW;
    const week = weekStart(NOW);
    const sql = service.directory().ctx.storage.sql;
    const insert = (githubId: number, plan: string, actual: number, uncapped: number) => sql.exec(
      `INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start)
       VALUES (?, ?, 0, ?, ?, 'luminal', 10, 0, 5, 'v1', ?, NULL, 0, 0, 'ok', 0, ?, 0, ?)`,
      NOW, githubId, plan, MODEL, actual, uncapped, week,
    );
    // Account 1 used Starter then Max this week; 'starter' sorts above 'max', so MAX(plan) would
    // have reported 'starter' for the whole week.
    insert(1, "starter", 0.01, 1);
    insert(1, "max", 0.03, 1);
    // Account 2 is on Plus the whole week.
    insert(2, "plus", 0.02, 1);
    const report = (await service.directory().deepseekTestReport({ now: NOW })) as { accounts: Array<{ githubId: number; plan: string; actualUsd: number }> };
    const rows = report.accounts.filter((row) => row.githubId === 1 || row.githubId === 2);
    assert.deepEqual(
      rows.map((row) => `${row.githubId}:${row.plan}:${row.actualUsd}`),
      ["1:max:0.03", "2:plus:0.02", "1:starter:0.01"],
      "one row per (account, plan), highest spend first, no MAX(plan) collapse",
    );
  });
});
