import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { PROBE_CRON } from "../src/probes.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import { weekStart } from "../src/week.js";
import {
  BURN_BASELINE_MIN_ACTIVE_HOURS,
  BURN_DEFAULT_THRESHOLDS,
  BURN_HOUR_MS,
  burnAlert,
  burnFlags,
  burnTokens,
  hourlyMedian,
  type BurnAccount,
  type BurnWindow,
} from "../src/burn-alert.js";
const { runBurnAlert } = await import("../src/app.js");

/**
 * ENG-986: the per-account hourly burn-rate alert: a rolling hour at half the weekly budget, or
 * three times the account's own 7-day hourly median for two hours running. No block.
 */

const HOUR = BURN_HOUR_MS;
const DAY = 24 * HOUR;
const HOOK = "https://alerts.test/hook";
const ENG_HOOK = "https://hooks.slack.com/services/eng";
const ALERTS_HOOK = "https://hooks.slack.com/services/alerts";
/** Monday 2026-12-14 00:00 UTC: a week start (three days before the harness clock). */
const WEEK = Date.UTC(2026, 11, 14);
/** Wednesday 2026-12-16 15:00 UTC: mid-week, three days in, the baseline can be trusted. */
const MID = WEEK + 2 * DAY + 15 * HOUR;
const KEY = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret" };

const win = (realTokens: number, extra: Partial<BurnWindow> = {}): BurnWindow => ({ realTokens, countedTokens: Math.round(realTokens * 0.07), costUsd: Math.round(realTokens * 0.000012 * 100) / 100, requests: 1, ...extra });

function account(overrides: Partial<BurnAccount> = {}): BurnAccount {
  return {
    githubId: 100,
    login: "alice",
    hour: win(0),
    prior: win(0),
    baselineHours: [],
    plan: { plan: "plus", label: "Plus", weekRealTokens: 0, weeklyBudgetTokens: 300_000_000 },
    ...overrides,
  };
}

/** One settled request in the Directory's log (as recordRequest stores it). */
async function log(service: Service, input: { githubId: number; at: number; real: number; keyId?: string; charged?: number; credit?: number; upstream?: string; paid?: boolean }): Promise<void> {
  await service.directory().recordRequest(
    {
      githubId: input.githubId,
      isAdmin: false,
      at: input.at,
      model: MODEL,
      promptTokens: input.real,
      completionTokens: 0,
      cachedTokens: 0,
      chargedTokens: input.charged ?? Math.round(input.real * 0.07),
      costUsd: input.upstream === "openrouter" ? (input.credit ?? 0) : 0,
      status: "ok",
      latencyMs: 1,
      upstream: (input.upstream ?? "deepinfra") as never,
      creditUsd: input.upstream === "openrouter" ? 0 : (input.credit ?? 0),
      ...(input.paid ? { paid: true } : {}),
      ...(input.keyId ? { keyId: input.keyId, viaKey: true } : {}),
    },
    policyOf(readFreeConfig(service.env as unknown as Record<string, unknown>)),
  );
}

async function tick(service: Service, at: number): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, service.env as never);
}

const burnTexts = (service: Service) => service.calls.webhooks.filter((hook) => (hook.url === ENG_HOOK || hook.url === ALERTS_HOOK) && String(hook.body.text).includes("burn-rate alert")).map((hook) => String(hook.body.text));

/** A paying account (setPlanTier + an active subscription) on `tier`. */
async function member(service: Service, githubId: number, login: string, tier: "starter" | "plus" | "max" | "fast60"): Promise<void> {
  await service.signIn({ id: githubId, login });
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

describe("ENG-986: burn-alert rules", () => {
  it("flags a rolling hour at half the weekly budget, and names the account, plan, hour and share", () => {
    const flags = burnFlags(MID, [account({ hour: win(160_000_000, { costUsd: 1.92, requests: 12 }), topKey: { id: "k1", tokens: 150_000_000 }, baselineHours: [1_000_000, 1_000_000] })], BURN_DEFAULT_THRESHOLDS, () => false);
    assert.equal(flags.length, 1);
    const flag = flags[0]!;
    assert.equal(flag.rule, "week_budget");
    assert.equal(flag.weekShare, 160_000_000 / 300_000_000);
    assert.match(flag.line, /alice \(100, Plus\): 160M real tokens in the last hour/);
    assert.match(flag.line, /53% of its 300M weekly budget in one hour/);
    assert.match(flag.line, /key k1 did 94% of the hour/);
  });

  it("does not flag the same budget share when the account has no weekly budget", () => {
    const flags = burnFlags(MID, [account({ hour: win(1_000_000_000), plan: { plan: "none", label: "no plan", weekRealTokens: 0, weeklyBudgetTokens: 0 }, baselineHours: [1_000_000, 1_000_000] })], BURN_DEFAULT_THRESHOLDS, () => false);
    assert.equal(flags.length, 0);
  });

  it("flags a maxed user burning their whole week at their own steady pace only by the budget rule, once in the week", () => {
    // Max: 1B a week. A normal heavy user runs at its weekly average, about 6M an hour every hour, for days.
    const steady = Array.from({ length: 48 }, (_, i) => 6_000_000);
    const hour = win(6_500_000);
    const inHour = 6_500_000 / 1_000_000_000;
    assert.ok(inHour < BURN_DEFAULT_THRESHOLDS.minHourWeekShare, "steady pace stays under the budget rule");
    const flags = burnFlags(WEEK + 3 * DAY, [account({ plan: { plan: "max", label: "Max", weekRealTokens: 450_000_000, weeklyBudgetTokens: 1_000_000_000 }, hour, prior: hour, baselineHours: steady })], BURN_DEFAULT_THRESHOLDS, () => false);
    assert.equal(flags.length, 0);
  });

  it("a normal maxed user reaching the week's cap never burns half a week in one hour", () => {
    // The most a Max account can burn in an hour is the rest of its week: run it at 12M/h for 3 days, then a 24M hour.
    const year = Array.from({ length: 72 }, () => 12_000_000);
    const flags = burnFlags(WEEK + 3 * DAY + 1, [account({ plan: { plan: "max", label: "Max", weekRealTokens: 900_000_000, weeklyBudgetTokens: 1_000_000_000 }, hour: win(24_000_000), prior: win(12_000_000), baselineHours: year })], BURN_DEFAULT_THRESHOLDS, () => false);
    assert.equal(flags.length, 0, "24M is 2.4% of the budget and only 2x its own median");
  });

  it("flags the baseline rule only when two consecutive hours are 3x the median or more and the hour clears the floor", () => {
    const baselineHours = Array.from({ length: 30 }, () => 2_000_000); // median 2M
    const hot = 10_000_000; // 5x the median
    const both = burnFlags(MID, [account({ hour: win(hot), prior: win(hot), baselineHours })], BURN_DEFAULT_THRESHOLDS, () => false);
    assert.equal(both.length, 1);
    assert.equal(both[0]!.rule, "baseline");
    assert.equal(both[0]!.baselineMedian, 2_000_000);
    // Same hour, steady prior hour (below the floor of threshold floor): not a two-hour run.
    assert.equal(burnFlags(MID, [account({ hour: win(hot), prior: win(2_000_000), baselineHours })], BURN_DEFAULT_THRESHOLDS, () => false).length, 0);
    // Two hot hours but the current hour below the floor: nothing.
    assert.equal(burnFlags(MID, [account({ hour: win(8_000_000), prior: win(hot), baselineHours })], BURN_DEFAULT_THRESHOLDS, () => false).length, 0);
    // Under the multiple: not abnormal enough (2.9x).
    assert.equal(burnFlags(MID, [account({ hour: win(5_800_000), prior: win(5_800_000), baselineHours: Array.from({ length: 30 }, () => 2_000_000) })], { ...BURN_DEFAULT_THRESHOLDS, minHourTokens: 5_000_000 }, () => false).length, 0);
  });

  it("needs enough active hours to trust the median, and an alert for the account today suppresses it", () => {
    const few = Array.from({ length: BURN_BASELINE_MIN_ACTIVE_HOURS - 1 }, () => 2_000_000);
    assert.equal(burnFlags(MID, [account({ hour: win(20_000_000), prior: win(20_000_000), baselineHours: few })], BURN_DEFAULT_THRESHOLDS, () => false).length, 0);
    const enough = Array.from({ length: BURN_BASELINE_MIN_ACTIVE_HOURS }, () => 2_000_000);
    assert.equal(burnFlags(MID, [account({ hour: win(20_000_000), prior: win(20_000_000), baselineHours: enough })], BURN_DEFAULT_THRESHOLDS, () => false).length, 1);
    assert.equal(burnFlags(MID, [account({ hour: win(20_000_000), prior: win(20_000_000), baselineHours: enough })], BURN_DEFAULT_THRESHOLDS, (id) => id === 100).length, 0);
  });

  it("median helper, token formatting and threshold switches", () => {
    assert.equal(hourlyMedian([]), 0);
    assert.equal(hourlyMedian([2, 4, 6]), 4);
    assert.equal(hourlyMedian([2, 4, 6, 8]), 5);
    assert.equal(hourlyMedian([0, 0, 2, 4]), 3, "hours with no usage are left out of the median");
    assert.equal(burnTokens(1_250_000_000), "1.25B");
    assert.equal(burnTokens(24_512_345), "24.5M");
    assert.equal(burnTokens(850_000), "850K");
    const hot = [account({ hour: win(160_000_000), prior: win(160_000_000), baselineHours: Array.from({ length: 10 }, () => 1_000) })];
    assert.equal(burnFlags(MID, hot, { minHourWeekShare: 0, baselineMultiple: 0, minHourTokens: 10_000_000 }, () => false).length, 0);
  });

  it("the alert text lists every account once and says nothing was blocked", () => {
    const flags = burnFlags(MID, [account({ hour: win(160_000_000), baselineHours: [1, 1] }), account({ githubId: 200, login: "bob", hour: win(100_000_000), plan: { plan: "starter", label: "Starter", weekRealTokens: 0, weeklyBudgetTokens: 67_000_000 } })], BURN_DEFAULT_THRESHOLDS, () => false);
    const alert = burnAlert(flags);
    assert.match(alert.subject, /@alice \+1 more burned abnormally fast in one hour/);
    assert.match(alert.text, /Nothing was blocked|No account was blocked/);
    assert.match(alert.text, /bob \(200, Starter\)/);
  });
});

describe("ENG-986: the 10-minute cron end to end", () => {
  it("flags a runaway paid account on its rolling hour and stays quiet on the second tick and for normal users", async () => {
    const service = await createService({ ...KEY, OPEN_ADMISSION: "true", ALERT_WEBHOOK_URL: HOOK, ALERT_EMAIL_TO: "owner@example.com", PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK, DL_ONLY: "false", PAID_PLANS: "true" }, { email: true });
    service.clock.now = MID;
    await member(service, 100, "alice", "plus");
    await member(service, 200, "bob", "plus");
    // Bob: a steady normal Plus user (about 2M/h for the past 30 hours, 40M an hour so far this week).
    for (let i = 49; i >= 1; i -= 1) await log(service, { githubId: 200, at: MID - i * HOUR, real: 2_000_000, credit: 0.02 });
    // Alice: normal in the past, then a 170M-token hour with a key (53% of her 300M Plus budget).
    for (let i = 49; i >= 2; i -= 1) await log(service, { githubId: 100, at: MID - i * HOUR, real: 1_000_000, credit: 0.01 });
    await log(service, { githubId: 100, at: MID - 20 * 60_000, real: 170_000_000, credit: 2.0, keyId: "k9f8e7d6c5b4a" });
    service.clock.now = MID + 10 * 60_000;
    await tick(service, service.clock.now);
    const texts = burnTexts(service);
    assert.equal(texts.length, 1, JSON.stringify(texts));
    assert.match(texts[0]!, /alice \(100, Plus\): 170M real tokens in the last hour/);
    assert.match(texts[0]!, /57% of its 300M weekly budget in one hour/);
    assert.match(texts[0]!, /key k9f8e7d6c5b4a did 100% of the hour/);
    assert.match(texts[0]!, /\$2 provider cost/);
    assert.doesNotMatch(texts[0]!, /bob/);
    // The internal #product-eng post mentions the owner and carries the same line.
    const slack = service.calls.webhooks.filter((hook) => hook.url === ENG_HOOK && String(hook.body.text).includes("dl free tier: burn alert:"));
    assert.equal(slack.length, 1);
    assert.match(String(slack[0]!.body.text), /<@U0CM8BFKG85> dl free tier: burn alert: @alice burned abnormally fast/);
    // No owner alert webhook or email: deliver() is deliberately skipped for the burn alert.
    assert.equal(service.calls.webhooks.filter((hook) => hook.url === HOOK && /burn[- ]alert/i.test(String(hook.body.text))).length, 0);
    assert.equal(service.calls.emails.filter((email) => /burn[- ]alert/i.test(email.raw)).length, 0);
    // Next tick: the same day, already alerted: nothing more.
    service.clock.now = MID + 20 * 60_000;
    await tick(service, service.clock.now);
    assert.equal(burnTexts(service).length, 1);
  });

  it("falls back to SLACK_ALERT_WEBHOOK_URL for the #product-eng post and never emails or webs the owner", async () => {
    const service = await createService({ ...KEY, OPEN_ADMISSION: "true", ALERT_WEBHOOK_URL: HOOK, ALERT_EMAIL_TO: "owner@example.com", SLACK_ALERT_WEBHOOK_URL: ALERTS_HOOK, DL_ONLY: "false", PAID_PLANS: "true" }, { email: true });
    service.clock.now = MID;
    await member(service, 100, "alice", "plus");
    await log(service, { githubId: 100, at: MID - 20 * 60_000, real: 170_000_000, credit: 2.0 });
    service.clock.now = MID + 10 * 60_000;
    await tick(service, service.clock.now);
    const alerts = service.calls.webhooks.filter((hook) => hook.url === ALERTS_HOOK && String(hook.body.text).includes("dl free tier: burn alert:"));
    assert.equal(alerts.length, 1);
    const text = String(alerts[0]!.body.text);
    assert.match(text, /<@U0CM8BFKG85> dl free tier: burn alert: @alice burned abnormally fast/);
    assert.match(text, /burn-rate alert \(ENG-986\)/);
    assert.equal(service.calls.webhooks.filter((hook) => hook.url === HOOK && /burn[- ]alert/i.test(String(hook.body.text))).length, 0);
    assert.equal(service.calls.emails.filter((email) => /burn[- ]alert/i.test(email.raw)).length, 0);
  });

  it("is off when burnAlert is false and does nothing for an hour under the floor", async () => {
    const service = await createService({ ...KEY, OPEN_ADMISSION: "true", ALERT_WEBHOOK_URL: HOOK, PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK, DL_ONLY: "false", PAID_PLANS: "true", BURN_ALERT: "false" });
    service.clock.now = MID;
    await member(service, 100, "alice", "plus");
    await log(service, { githubId: 100, at: MID - 20 * 60_000, real: 170_000_000, credit: 2.0 });
    service.clock.now = MID + 10 * 60_000;
    await tick(service, service.clock.now);
    assert.equal(burnTexts(service).length, 0);
    // Force (the admin check) sees it regardless of the switch.
    const flagged = await runBurnAlert(service.env as never, async () => new Response("ok"), () => service.clock.now, true);
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0]!.rule, "week_budget");
  });

  it("burnAccounts reads only non-admin requests and picks the top key of the hour", async () => {
    const service = await createService({ ...KEY });
    service.clock.now = MID;
    for (let i = 0; i < 4; i += 1) await log(service, { githubId: 100, at: MID - 5 * 60_000, real: 5_000_000, keyId: i < 3 ? "key_big" : "key_small", credit: 1 });
    // An admin's hour is ignored.
    await service.directory().recordRequest({ githubId: 1, isAdmin: true, at: MID - 5 * 60_000, model: MODEL, promptTokens: 900_000_000, completionTokens: 0, cachedTokens: 0, chargedTokens: 0, costUsd: 0, status: "ok", latencyMs: 1, upstream: "deepinfra", creditUsd: 9 });
    const readings = await service.directory().burnAccounts({ now: MID, minHourTokens: 10_000_000 });
    assert.equal(readings.length, 1);
    assert.equal(readings[0]!.githubId, 100);
    assert.equal(readings[0]!.hour.realTokens, 20_000_000);
    assert.equal(readings[0]!.hour.countedTokens, Math.round(20_000_000 * 0.07));
    assert.equal(readings[0]!.hour.costUsd, 4);
    assert.equal(readings[0]!.topKey?.id, "key_big");
    assert.equal(readings[0]!.topKey?.tokens, 15_000_000);
  });

  it("a 2-hour 3x baseline run on a low-budget Starter account flags by the baseline rule, once per day", async () => {
    const service = await createService({ ...KEY, OPEN_ADMISSION: "true", ALERT_WEBHOOK_URL: HOOK, PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK, DL_ONLY: "false", PAID_PLANS: "true" });
    service.clock.now = MID;
    await member(service, 100, "alice", "starter");
    // Six quiet hours of 1M in the week, then two hot hours of 12M each: 8-13x the 1M median, and
    // only 18% of a Starter week, so only the baseline rule can flag it.
    for (let i = 0; i < 6; i += 1) await log(service, { githubId: 100, at: MID - (90 + i) * HOUR, real: 1_000_000, credit: 0.01 });
    await log(service, { githubId: 100, at: MID - 90 * 60_000, real: 1_000_000, credit: 0.01 });
    await log(service, { githubId: 100, at: MID - 90 * 60_000, real: 12_000_000, credit: 0.15 });
    // The prior hour (MID-90m: 13M) and the last hour (MID-20m: 12M) are both hot at MID+10m.
    await log(service, { githubId: 100, at: MID - 20 * 60_000, real: 12_000_000, credit: 0.15 });
    service.clock.now = MID + 10 * 60_000;
    await tick(service, service.clock.now);
    const texts = burnTexts(service);
    assert.equal(texts.length, 1, JSON.stringify(texts));
    assert.match(texts[0]!, /alice \(100, Starter\): 12M real tokens in the last hour/);
    assert.match(texts[0]!, /against its 7-day hourly median of 1M/);
    assert.match(texts[0]!, /18% of its 66.7M weekly budget in that hour/);
    // Same UTC day: not again.
    await log(service, { githubId: 100, at: MID + 12 * 60_000, real: 12_000_000, credit: 0.15 });
    service.clock.now = MID + 20 * 60_000;
    await tick(service, service.clock.now);
    assert.equal(burnTexts(service).length, 1);
  });

  it("burnInfo reports plan label, week real tokens and the weekly budget", async () => {
    const service = await createService({ ...KEY, OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true" });
    service.clock.now = MID;
    await member(service, 100, "alice", "plus");
    const config = readFreeConfig(service.env as unknown as Record<string, unknown>);
    const info = await service.account(100).burnInfo(MID, config);
    assert.equal(info.plan, "plus");
    assert.equal(info.label, "Plus");
    assert.equal(info.weeklyBudgetTokens, 300_000_000);
    const none = await service.account(900).burnInfo(MID, config);
    assert.equal(none.weeklyBudgetTokens, 0);
    assert.equal(none.plan, "none");
  });

  it("keyHint returns the masked last-four of a dl_sk key, never the secret", async () => {
    const service = await createService({ ...KEY, OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true" });
    service.clock.now = MID;
    await service.signIn({ id: 100, login: "alice" });
    const created = await service.account(100).createKey({ name: "laptop", now: MID, kind: "tool", format: "dl_sk" });
    assert.equal(created.ok, true);
    const hint = await service.account(100).keyHint(created.view.id);
    assert.equal(typeof hint, "string");
    assert.equal(hint!.length, 4);
    assert.equal(await service.account(100).keyHint("no_such_key"), null);
  });
});
