import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { r1Arm } from "../src/experiments.js";
import { readFreeConfig } from "../src/config.js";
import { BUDGET_UNITS, countedFactor, countedLimit, planBudgetRealTokens, planLimits } from "../src/plans.js";
import { realShare } from "../src/trials.js";

/**
 * Experiment R1 (ENG-478): a deterministic 50/50 split with no storage, admins and internal
 * accounts left out, and the funnel rows that say who was assigned and who saw the line.
 */

type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined } };
const directoryDb = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;
const accountDb = (service: Service, githubId = 100): Db => {
  service.account(githubId);
  return (service.namespaces.ACCOUNT!.instances.get(`gh:${githubId}`) as { state: { db: Db } }).state.db;
};
/** This week's shared-budget draws, as budget-requested-rate.test.ts reads them. */
function budgetRows(service: Service, githubId = 100): Array<{ model: string; units: number }> {
  return accountDb(service, githubId).prepare("SELECT model, units FROM budget_usage ORDER BY model").all() as Array<{ model: string; units: number }>;
}

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

async function world(vars: Record<string, string> = {}): Promise<Service> {
  return createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "<redacted>", ...vars });
}

/** Makes account `githubId` a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** Grants the ds-1b pack (1B real DeepSeek tokens) straight to the account, as the webhook does. */
async function buyPack(service: Service, sessionId: string, githubId = 100): Promise<void> {
  const counted = countedLimit(1_000_000_000, config().cachedTokenWeight);
  await service.account(githubId).buyPack({ sessionId, tokens: counted, createdAt: service.clock.now, expiresAt: service.clock.now + 90 * DAY });
}

async function me(service: Service, token: string, query = "?week=1&r1=1"): Promise<any> {
  const response = await service.request("GET", `/v1/me${query}`, { token });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

function funnelRows(service: Service, event: string, account: number): Array<Record<string, unknown>> {
  return directoryDb(service).prepare("SELECT id, props FROM funnel_events WHERE event = ? AND account = ?").all(event, account);
}

/** The first account id in 1..1000 in each arm, so the end-to-end cases are stable. */
async function idsByArm(): Promise<{ treatment: number; control: number }> {
  let treatment = 0;
  let control = 0;
  for (let id = 1; id <= 1000 && (treatment === 0 || control === 0); id++) {
    if (id === ADMIN_ID) continue;
    const arm = await r1Arm(id, { isAdmin: false, internal: false });
    if (arm === "treatment" && treatment === 0) treatment = id;
    if (arm === "control" && control === 0) control = id;
  }
  return { treatment, control };
}

describe("r1Arm: the split", () => {
  it("is deterministic for a given account id", async () => {
    for (const id of [1, 42, 1000, 2 ** 50 + 7]) {
      const first = await r1Arm(id, { isAdmin: false, internal: false });
      const again = await r1Arm(id, { isAdmin: false, internal: false });
      assert.equal(first, again);
      assert.ok(first === "treatment" || first === "control");
    }
  });

  it("leaves admins and internal accounts out", async () => {
    assert.equal(await r1Arm(1, { isAdmin: true, internal: false }), null);
    assert.equal(await r1Arm(2, { isAdmin: false, internal: true }), null);
    assert.equal(await r1Arm(3, { isAdmin: true, internal: true }), null);
  });

  it("splits roughly 50/50 over 10,000 ids", async () => {
    let treatment = 0;
    for (let id = 1; id <= 10_000; id++) {
      if ((await r1Arm(id, { isAdmin: false, internal: false })) === "treatment") treatment++;
    }
    const share = treatment / 10_000;
    assert.ok(share >= 0.45 && share <= 0.55, `treatment share ${share}`);
  });
});

describe("/v1/me?week=1: the arm and its funnel rows", () => {
  it("returns r1.arm and writes r1_assigned once, however many times it is asked", async () => {
    const service = await world();
    const { treatment } = await idsByArm();
    const token = (await service.signIn({ id: treatment, login: `r1-${treatment}` })).access_token;
    const first = await me(service, token);
    assert.deepEqual(first.r1, { arm: "treatment" });
    assert.equal(funnelRows(service, "r1_assigned", treatment).length, 1);
    await me(service, token);
    await me(service, token);
    assert.equal(funnelRows(service, "r1_assigned", treatment).length, 1, "assigned once per account ever");
  });

  it("writes r1_shown only for treatment, and only when asked", async () => {
    const service = await world();
    const { treatment, control } = await idsByArm();
    const treatmentToken = (await service.signIn({ id: treatment, login: `r1-${treatment}` })).access_token;
    const controlToken = (await service.signIn({ id: control, login: `r1-${control}` })).access_token;
    // Not asked: no shown row.
    await me(service, treatmentToken);
    assert.equal(funnelRows(service, "r1_shown", treatment).length, 0);
    // Asked, treatment: one row, with the arm.
    await me(service, treatmentToken, "?week=1&r1=shown");
    const shown = funnelRows(service, "r1_shown", treatment);
    assert.equal(shown.length, 1);
    assert.deepEqual(JSON.parse(String(shown[0]!.props)), { arm: "treatment" });
    // Asked, control: nothing.
    const controlBody = await me(service, controlToken, "?week=1&r1=shown");
    assert.deepEqual(controlBody.r1, { arm: "control" });
    assert.equal(funnelRows(service, "r1_shown", control).length, 0);
    assert.equal(funnelRows(service, "r1_assigned", control).length, 1, "control is still assigned");
  });

  it("does not assign an old client that asks only for ?week=1", async () => {
    // Old dl versions ask for ?week=1 for their first-tokens line but never show the R1 line.
    // Assigning them would dilute the experiment, so only a client that sends its marker is in it.
    const service = await world();
    const { treatment } = await idsByArm();
    const token = (await service.signIn({ id: treatment, login: `old-${treatment}` })).access_token;
    const body = await me(service, token, "?week=1");
    assert.equal("r1" in body, false, "no arm without the marker");
    assert.equal("week" in body, true, "the week is still returned");
    assert.equal(funnelRows(service, "r1_assigned", treatment).length, 0);
    assert.equal(funnelRows(service, "r1_shown", treatment).length, 0);
  });

  it("gives admins and internal accounts a null arm and no rows", async () => {
    const service = await world();
    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const adminBody = await me(service, adminToken, "?week=1&r1=shown");
    assert.deepEqual(adminBody.r1, { arm: null });
    assert.equal(funnelRows(service, "r1_assigned", ADMIN_ID).length, 0);
    assert.equal(funnelRows(service, "r1_shown", ADMIN_ID).length, 0);

    const made = await service.request("POST", "/admin/internal-accounts", { headers: { cookie: await adminCookie(service) }, body: { name: "r1-internal" } });
    assert.equal(made.status, 201, await made.clone().text());
    const internal = (await made.json()) as { account: { githubId: number }; key: string };
    const internalBody = await me(service, internal.key, "?week=1&r1=shown");
    assert.deepEqual(internalBody.r1, { arm: null });
    assert.equal(funnelRows(service, "r1_assigned", internal.account.githubId).length, 0);
    assert.equal(funnelRows(service, "r1_shown", internal.account.githubId).length, 0);
  });
});

describe("/v1/me?week=1: real-token balances (ENG-478)", () => {
  it("reads a 1B pack as ~1e9 real tokens, never its 64.1M counted", async () => {
    const service = await world({ PAID_PLANS: "true" });
    await subscribe(service, "starter");
    await buyPack(service, "cs_week_pack");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const week = (await me(service, token)).week;
    assert.ok(week, "a paid account has a week");
    // 1B real is 64.1M counted: the backend converts back, so a person never reads the counted value.
    assert.ok(Math.abs(week.packLeftAtMix - 1_000_000_000) <= 1, `packLeftAtMix ${week.packLeftAtMix}`);
    assert.notEqual(week.packLeftAtMix, 64_100_000);
    // The fields the line already used are unchanged.
    assert.equal(week.leftAtMix, Math.max(0, week.tokensPerWeek - week.usedAtMix));
    assert.equal(week.label, "95.5% caching applied");
    assert.equal(typeof week.resetsAt, "string");
  });

  it("gives a Starter account no Kimi row: kimiLeftAtMix null", async () => {
    const service = await world({ PAID_PLANS: "true" });
    await subscribe(service, "starter");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const week = (await me(service, token)).week;
    assert.ok(week, "a paid account has a week");
    assert.equal(week.kimiLeftAtMix, null);
  });

  it("gives a Plus account its Kimi week left in real tokens", async () => {
    const service = await world({ PAID_PLANS: "true" });
    await subscribe(service, "plus");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const week = (await me(service, token)).week;
    assert.ok(week, "a paid account has a week");
    assert.ok(typeof week.kimiLeftAtMix === "number" && week.kimiLeftAtMix > 0, `kimiLeftAtMix ${week.kimiLeftAtMix}`);
    assert.equal(week.kimiLeftAtMix, planLimits("plus", config()).find((limit) => limit.model === KIMI)!.realTokens);
  });

  it("says uncapped on a paid plan with no DeepSeek limit (ENG-514's no-weekly-cap state)", async () => {
    // U1 takes the weekly DeepSeek cap off a paid plan, leaving no DeepSeek row to report. The
    // week must say so rather than show a finite number (or nothing) for an effectively uncapped week.
    const service = await world({ PAID_PLANS: "true", PLAN_TOKENS_PLUS_DEEPSEEK: "0" });
    await subscribe(service, "plus");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const week = (await me(service, token)).week;
    assert.ok(week, "an uncapped paid account still gets a week object");
    assert.equal(week.uncapped, true);
    assert.equal(week.leftAtMix, undefined, "no finite number for an uncapped week");
    assert.equal(week.label, "95.5% caching applied");
  });

  it("gives a free account with no packs packLeftAtMix 0", async () => {
    const service = await world({ FREE_PLAN: "on" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await service.account(100).startFreePlan(service.clock.now);
    const week = (await me(service, token)).week;
    assert.ok(week, "a free account has a week");
    assert.equal(week.packLeftAtMix, 0);
    assert.equal(week.kimiLeftAtMix, null);
  });

  it("reports no week while the Free plan is paused", async () => {
    // Paused (FREE_PLAN off): requests are refused, so there is no week to claim. The line must
    // print nothing rather than the plan's full 10M (ENG-478).
    const service = await world({ FREE_PLAN: "off" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await service.account(100).startFreePlan(service.clock.now);
    const body = await me(service, token);
    assert.equal(body.week, null);
  });

  it("reports a live no-card trial's own meter, not the Free plan's week", async () => {
    const service = await world({ FREE_PLAN: "on", DL_ONLY: "false" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    // The Free plan is on too, so the trial must win: its meter is what is enforced.
    await service.account(100).startFreePlan(service.clock.now);
    const realLimit = 10_000_000;
    const limit = countedLimit(realLimit, config().cachedTokenWeight);
    await service.account(100).startTrial({ kind: "nocard", limit, realLimit, startedAt: service.clock.now, endsAt: null });
    service.setLuminal(() => completion(luminalUsage(30_000, 0)));
    const spent = await service.request("POST", "/v1/chat/completions", { token, ip: "10.4.0.1", body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
    assert.equal(spent.status, 200, await spent.clone().text());
    const trial = await service.account(100).trial(service.clock.now);
    assert.ok(trial, "the trial is live");
    const usedReal = realShare(trial.counted, trial.limit, trial.realLimit);
    assert.ok(usedReal > 0, "the request used some of the trial");
    const week = (await me(service, token)).week;
    assert.equal(week.trial, true);
    assert.equal(week.tokensPerWeek, realLimit);
    assert.equal(week.usedAtMix, usedReal);
    assert.equal(week.leftAtMix, realLimit - usedReal);
    assert.equal(week.resetsAt, undefined, "a trial has no weekly reset");
    assert.equal(week.kimiLeftAtMix, null);
  });

  it("reports a card trial's 20M meter, not the plan's week, with no Kimi before the plan starts", async () => {
    const service = await world({ PAID_PLANS: "true" });
    // A Plus subscription still trialing, its card trial recorded as trials.ts does at Checkout.
    await service.account(100).applySubscription({ subscriptionId: "sub_card", state: "active", periodEnd: service.clock.now + 30 * DAY, eventAt: 1, trial: { trialing: true, trialEnd: service.clock.now + 30 * DAY } });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    const realLimit = 20_000_000;
    const limit = countedLimit(realLimit, config().cachedTokenWeight);
    await service.account(100).startTrial({ kind: "card", limit, realLimit, startedAt: service.clock.now, endsAt: service.clock.now + 30 * DAY, plan: "plus", subscriptionId: "sub_card" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const week = (await me(service, token)).week;
    // The plan's 300M week and its Kimi row must not show while the trial's 20M is what is enforced.
    assert.equal(week.trial, true);
    assert.equal(week.tokensPerWeek, realLimit);
    assert.equal(week.leftAtMix, realLimit);
    assert.equal(week.kimiLeftAtMix, null);
    assert.equal(week.resetsAt, undefined);
  });

  it("reports no use on an untouched Starter, whose 62M cap sits under its 66.7M budget", async () => {
    // tokensPerWeek is the smaller of the plan's budget and DeepSeek's own row: reporting the
    // 66.7M budget would claim 4.7M used on an account that has spent nothing.
    const service = await world({ PAID_PLANS: "true" });
    await subscribe(service, "starter");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const week = (await me(service, token)).week;
    const deepseek = planLimits("starter", config()).find((limit) => limit.model === MODEL)!;
    assert.equal(week.tokensPerWeek, deepseek.realTokens);
    assert.equal(week.usedAtMix, 0);
    assert.equal(week.leftAtMix, deepseek.realTokens);
  });

  it("reduces DeepSeek's leftAtMix when Hy4 draws the shared budget", async () => {
    const service = await world({ PAID_PLANS: "true", DL_ONLY: "false", DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const before = (await me(service, token)).week;
    assert.equal(before.tokensPerWeek, planBudgetRealTokens("plus", config()));
    service.setDeepInfra(() => completion(luminalUsage(30_000, 0)));
    const spent = await service.request("POST", "/v1/chat/completions", { token, ip: "10.4.1.1", body: { model: HY4, messages: [{ role: "user", content: "hello" }] } });
    assert.equal(spent.status, 200, await spent.clone().text());
    const drawn = budgetRows(service).find((row) => row.model === HY4)?.units;
    assert.ok(drawn !== undefined && drawn > 0, "the Hy4 request drew the shared budget");
    const after = (await me(service, token)).week;
    // Hy4 draws 2/3 of a DeepSeek unit per counted token, so the DeepSeek-equivalent left drops
    // by the draw at the plan mix, even though the DeepSeek meter itself never moved.
    const drop = Math.round(drawn / BUDGET_UNITS / countedFactor(config().cachedTokenWeight));
    assert.equal(before.leftAtMix - after.leftAtMix, drop);
  });
});
