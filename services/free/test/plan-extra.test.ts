import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service, openRelayCompletion, openRelayUsage } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { countedFactor, countedLimit, planBudget, planLimitFor } from "../src/plans.js";
import { readPlanExtra } from "../src/plan-extra.js";
import { DAY_MS, WEEK_MS, weekStart } from "../src/week.js";

/**
 * The pro-rata upgrade extra (ENG-416): an upgrade within a billing period unlocks only the share
 * of the bigger plan's extra weekly allowance that the rest of the period covers. The extra is
 * week-scoped (it resets with the plan budget on Monday 00:00 UTC), the base plan and fraction are
 * fixed at the first upgrade of the week, and a replayed webhook grants nothing twice. Grants and
 * top-up packs are separate: they survive the reset and are spent after the plan budget.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const DAY = DAY_MS;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

let ips = 0;
const ip = () => `10.41.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account 100 a paying subscriber on `tier` (a new subscription, not an upgrade). */
async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** Upgrades the account to `tier` with `daysLeft` in the billing period, as the webhook does. */
async function upgrade(service: Service, tier: "plus" | "max", daysLeft: number, githubId = 100, eventAt?: number): Promise<void> {
  const now = service.clock.now;
  await service.account(githubId).applySubscription({
    subscriptionId: `sub_${githubId}`,
    state: "active",
    periodEnd: now + daysLeft * DAY,
    eventAt: eventAt ?? Math.floor(now / 1000),
    tier,
  });
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

const stateOf = (service: Service, vars: Record<string, string> = {}) => service.account(100).planState(service.clock.now, [], config(vars));

/** A request that counts 128 tokens: 1,000 prompt (900 cached) and 10 output. */
const small = () => completion(luminalUsage(1_000, 10, 900));

describe("pro-rata upgrade extra: the fraction", () => {
  for (const [daysLeft, fraction] of [[1, 1 / 7], [3, 3 / 7], [10, 1]] as const) {
    it(`unlocks ${fraction} of the bigger plan's extra with ${daysLeft} day(s) left`, async () => {
      const { service } = await world();
      await subscribe(service, "starter");
      await upgrade(service, "max", daysLeft);
      const cfg = config();
      const state = await stateOf(service);
      assert.equal(state.tier, "max");
      assert.ok(state.extra, "the upgrade extra is recorded");
      assert.equal(state.extra.baseTier, "starter");
      assert.equal(state.extra.targetTier, "max");
      assert.ok(Math.abs(state.extra.fraction - fraction) < 1e-9, `fraction ${state.extra.fraction}`);
      // The shared budget: the base plan's budget plus the pro-rated share of the difference.
      const baseBudget = planBudget("starter", cfg).realUnits;
      const targetBudget = planBudget("max", cfg).realUnits;
      assert.ok(Math.abs(state.extra.budgetRealTokens - (targetBudget - baseBudget) * fraction) < 1e-6);
      assert.ok(Math.abs(planBudget("max", cfg, state.extra).realUnits - (baseBudget + (targetBudget - baseBudget) * fraction)) < 1e-6);
      // Kimi: Starter has none, so the whole of Max's allowance is the difference.
      const kimi = planLimitFor("max", KIMI, cfg, state.extra)!;
      const targetKimi = planLimitFor("max", KIMI, cfg)!.realTokens;
      assert.ok(Math.abs(kimi.realTokens - targetKimi * fraction) < 1e-6);
      assert.equal(kimi.countedTokens, countedLimit(kimi.realTokens, cfg.cachedTokenWeight));
      // The budget models' safety caps grow with the budget, so they never bind below it.
      const deepseek = planLimitFor("max", MODEL, cfg, state.extra)!;
      const baseDeepseek = planLimitFor("starter", MODEL, cfg)!.realTokens;
      const targetDeepseek = planLimitFor("max", MODEL, cfg)!.realTokens;
      assert.ok(Math.abs(deepseek.realTokens - (baseDeepseek + (targetDeepseek - baseDeepseek) * fraction)) < 1e-6);
    });
  }

  it("Plus->Max applies the fraction to Kimi's own allowance too", async () => {
    const { service } = await world();
    await subscribe(service, "plus");
    await upgrade(service, "max", 3);
    const cfg = config();
    const state = await stateOf(service);
    assert.ok(state.extra);
    const baseKimi = planLimitFor("plus", KIMI, cfg)!.realTokens;
    const targetKimi = planLimitFor("max", KIMI, cfg)!.realTokens;
    const kimi = planLimitFor("max", KIMI, cfg, state.extra)!;
    assert.ok(Math.abs(kimi.realTokens - (baseKimi + (targetKimi - baseKimi) * (3 / 7))) < 1e-6);
    // The shared budget follows the same fraction.
    const baseBudget = planBudget("plus", cfg).realUnits;
    const targetBudget = planBudget("max", cfg).realUnits;
    assert.ok(Math.abs(planBudget("max", cfg, state.extra).realUnits - (baseBudget + (targetBudget - baseBudget) * (3 / 7))) < 1e-6);
  });

  it("a full week or more left gives the whole difference, never more than the target plan", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    await upgrade(service, "max", 30);
    const cfg = config();
    const state = await stateOf(service);
    assert.ok(state.extra);
    assert.equal(state.extra.fraction, 1);
    assert.ok(planBudget("max", cfg, state.extra).realUnits <= planBudget("max", cfg).realUnits);
    assert.ok(planLimitFor("max", KIMI, cfg, state.extra)!.realTokens <= planLimitFor("max", KIMI, cfg)!.realTokens);
  });
});

describe("pro-rata upgrade extra: week-scoped", () => {
  it("resets at Monday 00:00 UTC with the plan budget and never carries over", async () => {
    const { service } = await world();
    // Sunday 8 Nov 2026, 12:00 UTC: the billing period ends Monday at 12:00, so one day is left.
    service.clock.now = Date.parse("2026-11-08T12:00:00Z");
    await subscribe(service, "starter");
    await upgrade(service, "max", 1);
    const cfg = config();
    const before = await stateOf(service);
    assert.ok(before.extra, "the extra is there on Sunday");
    assert.ok(Math.abs(before.extra.fraction - 1 / 7) < 1e-9);
    const withExtra = planBudget("max", cfg, before.extra).realUnits;
    assert.ok(withExtra > planBudget("starter", cfg).realUnits, "the extra is on top of the base plan's budget");
    assert.ok(withExtra < planBudget("max", cfg).realUnits, "but only the pro-rated share, not Max's whole budget");

    // Monday 00:00 UTC: the week rolls over, the extra is gone, the plan budget is Max's own.
    service.clock.now = Date.parse("2026-11-09T00:00:00Z");
    assert.equal(weekStart(service.clock.now), Date.parse("2026-11-09T00:00:00Z"));
    const after = await stateOf(service);
    assert.equal(after.tier, "max", "still paying");
    assert.equal(after.extra, undefined, "the extra reset with the week");
    assert.equal(planBudget("max", cfg, after.extra).realUnits, planBudget("max", cfg).realUnits);
    assert.equal(planLimitFor("max", KIMI, cfg, after.extra)!.realTokens, planLimitFor("max", KIMI, cfg)!.realTokens);
    // The old week's row is still there, but the new week reads none.
    assert.ok(readPlanExtra(service.account(100).ctx.storage.sql, Date.parse("2026-11-08T12:00:00Z")));
    assert.equal(readPlanExtra(service.account(100).ctx.storage.sql, service.clock.now), undefined);
  });
});

describe("pro-rata upgrade extra: two upgrades in one week", () => {
  it("keeps the first upgrade's base and fraction, and never exceeds the target plan", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    await upgrade(service, "plus", 3);
    await upgrade(service, "max", 2);
    const cfg = config();
    const state = await stateOf(service);
    assert.equal(state.tier, "max");
    assert.ok(state.extra);
    assert.equal(state.extra.baseTier, "starter", "the base is the plan before the first upgrade");
    assert.equal(state.extra.targetTier, "max");
    assert.ok(Math.abs(state.extra.fraction - 3 / 7) < 1e-9, "the fraction is fixed at the first upgrade");
    const baseBudget = planBudget("starter", cfg).realUnits;
    const targetBudget = planBudget("max", cfg).realUnits;
    const effective = planBudget("max", cfg, state.extra).realUnits;
    assert.ok(Math.abs(effective - (baseBudget + (targetBudget - baseBudget) * (3 / 7))) < 1e-6);
    assert.ok(effective <= targetBudget, "never more than Max's own allowance");
    // Not the second upgrade's own difference, and not its own fraction.
    const plusToMax = planBudget("max", cfg).realUnits - planBudget("plus", cfg).realUnits;
    assert.ok(state.extra.budgetRealTokens > plusToMax * (3 / 7));
    assert.ok(state.extra.budgetRealTokens > (targetBudget - baseBudget) * (2 / 7));
    // Kimi: Starter has none, so the whole of Max's allowance is the difference.
    const kimi = planLimitFor("max", KIMI, cfg, state.extra)!;
    assert.ok(Math.abs(kimi.realTokens - planLimitFor("max", KIMI, cfg)!.realTokens * (3 / 7)) < 1e-6);
  });
});

describe("pro-rata upgrade extra: a downgrade in the same week", () => {
  it("drops the extra and gives the current plan's own full allowance", async () => {
    const { service } = await world();
    await subscribe(service, "plus");
    await upgrade(service, "max", 3);
    const upgraded = await stateOf(service);
    assert.equal(upgraded.tier, "max");
    assert.ok(upgraded.extra, "the upgrade to Max is recorded");

    // The same week, the same subscription: back down to Plus.
    const now = service.clock.now;
    await service.account(100).applySubscription({
      subscriptionId: "sub_100",
      state: "active",
      periodEnd: now + 3 * DAY,
      eventAt: Math.floor(now / 1000) + 1,
      tier: "plus",
    });
    const cfg = config();
    const state = await stateOf(service);
    assert.equal(state.tier, "plus");
    assert.equal(state.extra, undefined, "the Max upgrade's extra doesn't follow the account down");
    assert.equal(planBudget("plus", cfg, state.extra).realUnits, planBudget("plus", cfg).realUnits);
    assert.equal(planLimitFor("plus", KIMI, cfg, state.extra)!.realTokens, planLimitFor("plus", KIMI, cfg)!.realTokens);
  });
});

describe("pro-rata upgrade extra: replays are idempotent", () => {
  it("a replayed upgrade event grants nothing twice, and an older event changes nothing", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    const now = service.clock.now;
    const eventAt = Math.floor(now / 1000);
    await upgrade(service, "max", 1, 100, eventAt);
    const first = await stateOf(service);
    assert.ok(first.extra);
    const row = readPlanExtra(service.account(100).ctx.storage.sql, now)!;
    assert.deepEqual([row.base_tier, row.target_tier, row.fraction], ["starter", "max", 1 / 7]);

    // The same event again: the tier doesn't change, so nothing is recorded.
    await upgrade(service, "max", 1, 100, eventAt);
    const replay = await stateOf(service);
    assert.deepEqual(replay.extra, first.extra);
    assert.deepEqual(readPlanExtra(service.account(100).ctx.storage.sql, now), row);

    // An older event (a late plus upgrade) is ignored by stateAt, and never lowers the target.
    await upgrade(service, "plus", 1, 100, eventAt - 1);
    const older = await stateOf(service);
    assert.equal(older.tier, "max");
    assert.deepEqual(older.extra, first.extra);
    assert.deepEqual(readPlanExtra(service.account(100).ctx.storage.sql, now), row);
  });
});

describe("pro-rata upgrade extra: enforcement", () => {
  it("the shared budget gets only the pro-rated share: two requests fit, the third does not", async () => {
    // Starter's budget is 100 real (6 counted), Max's 15,000 (962 counted). One day left gives
    // 1/7 of the difference: 2,128 real, so the week's budget is ~2,229 real (143 counted).
    const { service, token } = await world({ PLAN_BUDGET_STARTER: "100", PLAN_TOKENS_STARTER_DEEPSEEK: "100", PLAN_BUDGET_MAX: "15000", PLAN_TOKENS_MAX_DEEPSEEK: "15000" });
    await subscribe(service, "starter");
    await upgrade(service, "max", 1);
    service.setLuminal(small);
    // 128 counted each: the first two fit the pro-rated budget, the third is over it.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal((await chat(service, token, MODEL)).status, 200, "the extra carries the second request");
    await service.settle();
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402, "the pro-rated budget is spent, not Max's whole budget");
    assert.equal(((await refused.json()) as any).error.code, "plan_limit");
  });

  it("Kimi's own allowance gets the pro-rated share too", async () => {
    // Max's Kimi allowance is 7,000 real (449 counted); one day left gives 1,000 real (64 counted).
    const { service, token } = await world({ PLAN_TOKENS_MAX_KIMI: "7000" });
    await subscribe(service, "starter");
    await upgrade(service, "max", 1);
    // No fallback: a used-up Kimi meter refuses rather than moving to DeepSeek.
    await service.account(100).setPlanFallback(false);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(1_000, 10, 900)));
    // 128 counted: the first request fits the pro-rated Kimi allowance (with the one-request
    // overshoot), the second is refused. Max's whole allowance would have carried several.
    assert.equal((await chat(service, token, KIMI)).status, 200);
    await service.settle();
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402, "the pro-rated Kimi allowance is spent");
    assert.equal(((await refused.json()) as any).error.code, "plan_limit");
  });
});

describe("pro-rata upgrade extra: grants are separate", () => {
  it("a grant survives the weekly reset and is spent only after the plan budget", async () => {
    // Starter's week is 1,000 real (64 counted); one request of 286 counted spends it.
    const { service, token } = await world({ PLAN_BUDGET_STARTER: "1000", PLAN_TOKENS_STARTER_DEEPSEEK: "1000" });
    await subscribe(service, "starter");
    const now = service.clock.now;
    const grant = await service.account(100).grantTopup({ id: "grant:eng416", tokens: 10_000, createdAt: now, expiresAt: now + 30 * DAY, model: MODEL, real: { countedPerReal: countedFactor(config().cachedTokenWeight) } });
    assert.equal(grant.tokens, 641, "10,000 real at the plan mix");
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    // The plan's week is spent; the grant is untouched (the plan paid).
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal((await service.account(100).tokenGrants(service.clock.now))[0]!.left, 641, "the plan paid, not the grant");

    // Monday: the plan's week resets, the grant is still there. The old access token has expired.
    service.clock.now = weekStart(now) + WEEK_MS;
    const freshToken = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const fresh = await service.account(100).planState(service.clock.now, [MODEL], config());
    assert.equal(fresh.counted[MODEL], 0, "the plan's week reset");
    assert.equal((await service.account(100).tokenGrants(service.clock.now))[0]!.left, 641, "the grant survived the reset");

    // The fresh plan week pays first again; the grant is still untouched.
    assert.equal((await chat(service, freshToken, MODEL)).status, 200);
    await service.settle();
    assert.equal((await service.account(100).tokenGrants(service.clock.now))[0]!.left, 641, "the plan paid again");
    // The plan's week is spent: the next request comes off the grant, and the plan's meter stays put.
    const before = (await service.account(100).planState(service.clock.now, [MODEL], config())).counted[MODEL]!;
    assert.equal((await chat(service, freshToken, MODEL)).status, 200, "the grant carries the request");
    await service.settle();
    const after = (await service.account(100).planState(service.clock.now, [MODEL], config())).counted[MODEL]!;
    assert.equal(after, before, "the grant never adds to the plan's week");
    assert.ok((await service.account(100).tokenGrants(service.clock.now))[0]!.left < 641, "the grant paid");
  });
});
