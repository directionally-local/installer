import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, authorize, completion, createInvite, createService, finishGitHub, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, lastCode, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { readFreeConfig } from "../src/config.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { weekStart } from "../src/week.js";
import { belowPlanMix, cacheCostMultiple, capacityFull, countedPerReal, freeCacheTipText, freeCapacityFullMessage, freePlanNoSeat, freePlanSeatReserveUsd, freeTipDue, freeTipEmailValues, FREE_PLAN_DEFAULTS, FREE_PLAN_GUIDE_URL, FREE_SPEED_LINE, freeEmailCacheLine, freePlanCountedLimit, freePlanEmailValues, freePlanLimitMessage, freePlanLine, freePlanPoolView, freePlanView, freePlanWarning, oldEnough, realCeilingAtShare, realWorkAtShare, starterLine } from "../src/free-plan.js";
import { freePlanPoolAlert, PRODUCT_ENG_OWNER_MENTION, type Alert } from "../src/alerts.js";
import { policyOf } from "../src/queue.js";
import { renderUserEmail } from "../src/user-emails.js";
import { adminCookie } from "./admin-web.js";

/**
 * dl.new's Free plan (free-plan.ts): no card, GitHub only, DeepSeek V4.1 Flash 1214 only, a weekly cap
 * in real tokens (95.5% caching applied) enforced as counted, upgrade prompts at 80% and 100%, a
 * global weekly dollar cap, and one switch (`freePlan`, default "off") that leaves everything as
 * it was while off.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const WEEK = 7 * 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
// One request of luminalUsage(4000, 10, 3800) counts 200 x 1 + 3800 x 0.02 + 10 = 286. A 5,000
// real-token week (95.5% caching applied) is 321 counted: the 2nd request crosses 80%, the 3rd is refused.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };
const STARTER = "Starter $7/mo, ~269M tokens/month (~62M/week) (95.5% caching applied)";
/** Sina's rule (15 Dec): a below-mix week never quotes a paid plan's token figure. */
function assertNoPlanFigure(text: string): void {
  for (const figure of ["Starter", "Upgrade", "62M", "~269M", "/mo"]) assert.ok(!text.includes(figure), `${figure} in: ${text}`);
}
const config = readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" });

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

async function admin(service: Service): Promise<string> {
  return (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

async function plans(service: Service): Promise<Record<string, any>> {
  const response = await service.request("GET", "/web/plans", { headers: DL });
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, any>;
}

async function metrics(service: Service, from: string, to: string): Promise<any> {
  const response = await service.request("GET", `/admin/metrics?from=${from}&to=${to}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

type GithubUser = { id: number; login: string; email?: string; createdAt?: string; publicRepos?: number; followers?: number; restrictedContributions?: number; contributions?: number; activeWeeks?: number; outsideCommits?: number; social?: number; repoCreatedAt?: string | null };

async function github(service: Service, user: GithubUser, page = "/signin", extra: Record<string, unknown> = {}) {
  const fragment = await githubRoundTrip(service, user, `https://dl.new${page}`);
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

async function freeAccount(service: Service, user: GithubUser) {
  const response = await github(service, user);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return { body, token: body.token as string, key: ((await made.json()) as { key: string }).key };
}

const chat = (service: Service, key: string, model = MODEL) => service.request("POST", "/v1/chat/completions", { token: key, body: { model, messages: [{ role: "user", content: "hello" }] } });

async function content(response: Response): Promise<string> {
  return ((await response.json()) as any).choices[0].message.content as string;
}

function emailsTo(service: Service, to: string): Array<{ subject: string; text: string; from: unknown; replyTo: unknown }> {
  return service.calls.userEmail.filter((entry) => entry.to === to).map((entry) => ({ subject: String(entry.subject), text: String(entry.text), from: entry.from, replyTo: entry.replyTo }));
}

describe("the Free plan: settings, math and copy", () => {
  it("holds 10 API keys on the Free plan (100 is for paid plans)", async () => {
    const service = await world({ FREE_PLAN: "on" });
    const { token } = await freeAccount(service, { id: 7100, login: "tenkeys", email: "tenkeys@example.com" });
    for (let n = 2; n <= 10; n++) assert.equal((await service.request("POST", "/web/api-keys", { token, body: { name: `k${n}` }, headers: DL })).status, 201, `k${n}`);
    const over = await service.request("POST", "/web/api-keys", { token, body: { name: "k11" }, headers: DL });
    assert.equal(over.status, 409);
    assert.equal(((await over.json()) as any).error.code, "key_limit_reached");
    assert.equal(((await (await service.request("GET", "/web/api-keys", { token })).json()) as any).max, 10);
  });

  it("is off by default, with a 10M real-token week, a $150 global cap and a 90-day GitHub age minimum", () => {
    assert.deepEqual(FREE_PLAN_DEFAULTS, {
      freePlan: "off",
      freePlanWeeklyRealTokens: 10_000_000,
      "freePlanTokens.hy4": 16_000_000,
      "freePlanTokens.glm": 3_000_000,
      freePlanWeeklyUsdCap: 150,
      freeGrantWeeklyUsdCap: 20,
      freePlanMinAccountAgeDays: 90,
      freePlanAllowlist: [],
      freePlanDeviceSignIn: false,
      autoTopupOn: false,
      autoTopupRealTokens: 50_000_000,
      referralRewardRealTokens: 0,
      referralRewardMax: 3,
      referralMonthsMax: 3,
      referralInviterOnPromoPath: false,
    });
    // ENG-695: the cap of paid referrals that earn free months is a runtime setting.
    assert.deepEqual(parseSettingsUpdate({ referralMonthsMax: 5 }), { changes: [{ key: "referralMonthsMax", value: 5 }] });
    assert.ok("error" in parseSettingsUpdate({ referralMonthsMax: -1 }));
    // ENG-932: whether the inviter earns on the 50%-off promo path is a boolean runtime setting.
    assert.deepEqual(parseSettingsUpdate({ referralInviterOnPromoPath: true }), { changes: [{ key: "referralInviterOnPromoPath", value: true }] });
    assert.ok("error" in parseSettingsUpdate({ referralInviterOnPromoPath: "yes" }));
    assert.equal(config.freePlan, "off");
    assert.equal(readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s", FREE_PLAN: "on" }).freePlan, "on");
    assert.throws(() => readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s", FREE_PLAN: "yes" }));
    assert.deepEqual(parseSettingsUpdate({ freePlan: "on", freePlanWeeklyRealTokens: 12_000_000, freePlanWeeklyUsdCap: 150, freePlanMinAccountAgeDays: 90 }), {
      changes: [
        { key: "freePlan", value: "on" },
        { key: "freePlanWeeklyRealTokens", value: 12_000_000 },
        { key: "freePlanWeeklyUsdCap", value: 150 },
        { key: "freePlanMinAccountAgeDays", value: 90 },
      ],
    });
    assert.ok("error" in parseSettingsUpdate({ freePlan: true }));
    assert.deepEqual(parseSettingsUpdate({ freePlanAllowlist: ["Octocat", " 42 "] }), { changes: [{ key: "freePlanAllowlist", value: ["octocat", "42"] }] });
    assert.ok("error" in parseSettingsUpdate({ freePlanAllowlist: ["not a login!"] }));
  });

  it("enforces the real-token week as counted tokens: cached x 0.02 + fresh + output at the plan mix", () => {
    // 10M real at 95.5% cached, 3.8% fresh, 0.7% output: 10M x (0.955 x 0.02 + 0.038 + 0.007) = 641,000.
    assert.equal(freePlanCountedLimit(config), 641_000);
    assert.equal(freePlanCountedLimit({ freePlanWeeklyRealTokens: 20_000_000, cachedTokenWeight: 0.02 }), 1_282_000);
    assert.equal(freePlanCountedLimit({ freePlanWeeklyRealTokens: 10_000_000, cachedTokenWeight: 1 }), 10_000_000);
    // Display only (ENG-490, Sina 15 Dec): the cap is the plan mix and nothing else. A user's own
    // cache share never reaches it, so a 59.5%-cached week is enforced at the same 641,000 counted.
    assert.equal(freePlanCountedLimit({ freePlanWeeklyRealTokens: 10_000_000, cachedTokenWeight: 0.02 }), 641_000);
    assert.equal(freePlanCountedLimit.length, 1, "one argument: the real config, no cache-share override");
  });

  it("translates the counted cap at the mix the plan is priced at (ENG-490)", () => {
    assert.ok(Math.abs(countedPerReal(0.955, 0.02) - 0.0641) < 1e-12);
    assert.ok(Math.abs(countedPerReal(0.595, 0.02) - 0.4169) < 1e-12);
    // Sina's rule (15 Dec): a low-cache week gets the guide, and no paid-plan token figure anywhere.
    for (const share of [0.595, 0.8, 0.955, null]) {
      assert.equal(freeEmailCacheLine(share, config).includes("Starter"), false);
      assert.equal(freeEmailCacheLine(share, config).includes("62M"), false);
    }
    assert.equal(freeEmailCacheLine(0.595, config), `how to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`);
    assert.ok(!freeEmailCacheLine(0.595, config).includes("\n"), "one line");
    // At or above the mix the plan's own sentence is true and carries.
    assert.equal(freeEmailCacheLine(0.98, config), "starter is $7 a month for 435M real tokens at your caching.");
    // Mode (Sina, 15 Dec): a plan's own figure is true only at or above the 95.5% mix, and at a
    // below-mix rate the same work buys proportionally less (300M at 59.5% is about 46M).
    assert.equal(belowPlanMix(0.98), false);
    assert.equal(belowPlanMix(0.955), false);
    // ENG-665: inside the 95.5% label means quiet, at the copy's own rounding.
    assert.equal(belowPlanMix(0.9551), false);
    assert.equal(belowPlanMix(0.9549), false);
    assert.equal(belowPlanMix(0.9544), true);
    assert.equal(belowPlanMix(0.95), true);
    assert.equal(belowPlanMix(null), false);
    assert.equal(belowPlanMix(0.595), true);
    // The copy's multiplier, from the arithmetic Ash gave: 0.0641 at the mix over 0.4169 at 59.5%.
    assert.equal(cacheCostMultiple(0.595, 0.02), "6.5");
    assert.equal(realWorkAtShare(300_000_000, 0.595, 0.02), 46_126_169);
    assert.equal(realWorkAtShare(10_000_000, 0.98, 0.02), 16_186_868);
    // ENG-666: the tip goes to a week caching under 90%, never at or above it, and never without one.
    assert.equal(freeTipDue(0.89), true);
    assert.equal(freeTipDue(0.9), false);
    assert.equal(freeTipDue(null), false);
    assert.equal(freeCacheTipText(0.6), "Tip: this week 60% of what you sent was cached. Here's a visual guide and what we recommend: https://dl.new/caching");
    // Their own share and the multiple, from the same arithmetic: 0.0641 / 0.4169 = 6.5 at 59.5%.
    assert.deepEqual(freeTipEmailValues({ counted: 512_800, limit: 641_000, cachedShare: 0.595, cachedTokenWeight: 0.02 }), { share: "80", cache: "59", x: "6.5" });
    assert.deepEqual(freeTipEmailValues({ counted: 512_800, limit: 641_000, cachedShare: 0.88, cachedTokenWeight: 0.02 }), { share: "80", cache: "88", x: "2.1" });
    // The email Sina asked for (15 Dec 12:4x): short, the guide first, their number once, an offer to
    // help. No checklist, no plan name or price, and the old broken #caching anchor is gone.
    const tipEmail = renderUserEmail("free_tip", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: { cache: "60", x: "2.1" } });
    assert.equal(tipEmail.subject, "your tokens are going 2.1x faster than they should");
    assert.ok(tipEmail.body.startsWith("hey,\n\nhere's a visual guide and what we recommend: https://dl.new/caching\n"), tipEmail.body);
    assert.ok(tipEmail.body.includes("this week 60% of what you sent was cached."), tipEmail.body);
    assert.ok(tipEmail.body.includes("if you need help optimizing your prompt, just reply to this email."), tipEmail.body);
    for (const gone of ["joe", "checklist", "/compact", "$7", "free plan", "/pricing#caching", "across dl"]) assert.ok(!tipEmail.body.toLowerCase().includes(gone), `no ${gone} in the tip`);
  });

  it("keeps the below-mix sentence quiet at and above the page's 95.5% label, and loud below it", () => {
    // ENG-665: a week that reads 95.5% cached is inside the label; only a week that reads below it
    // gets the "your work cost more tokens" sentence. The share is compared at the same one-decimal
    // percentage the copy prints, so 0.9549 shows "95.5% cached" and stays quiet.
    const limit = 641_000;
    const at = (share: number) => ({
      warning: freePlanWarning({ counted: 512_800, limit, realUsed: 9_900_000, cachedShare: share, config }),
      message: freePlanLimitMessage({ counted: limit, limit, realUsed: 9_900_000, cachedShare: share, config }),
      line: freePlanView({ on: true, counted: 247_000, config, now: NOW, meters: { models: [{ model: MODEL, counted: 247_000, prompt: 10_000_000, cached: Math.round(10_000_000 * share), output: 60_000 }] } }).line,
      tip: freePlanEmailValues({ counted: 512_800, realUsed: 9_900_000, cachedShare: share, config }).tip,
    });
    // 0.95 reads 95.0%: below the label, the sentence carries (and the offer is the plans page).
    for (const share of [0.95, 0.5949]) {
      const copy = at(share);
      for (const text of [copy.warning, copy.message]) assert.ok(text.includes("the work you sent cost about"), `${share}: ${text}`);
      assert.ok(copy.warning.includes(FREE_PLAN_GUIDE_URL) && copy.message.includes(FREE_PLAN_GUIDE_URL), `${share}`);
    }
    const low = at(0.5949);
    assert.ok(low.line.includes(`At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. ${FREE_PLAN_GUIDE_URL}`), low.line);
    assert.ok(low.message.includes(`At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. How to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`), low.message);
    // 0.9549 and 0.955 itself print "95.5% cached" and get no caveat.
    for (const share of [0.9549, 0.955, 0.9551]) {
      const copy = at(share);
      for (const text of [copy.warning, copy.message, copy.line, copy.tip]) {
        assert.ok(!text.includes("the work you sent cost"), `${share}: ${text}`);
        assert.ok(!text.includes(FREE_PLAN_GUIDE_URL), `${share}: ${text}`);
      }
    }
    assert.ok(at(0.9549).warning.includes("95.5% cached"), at(0.9549).warning);
    assert.equal(at(0.955).line, "Free plan: 10.1M real tokens this week, 95.5% cached. Resets Mon 00:00 UTC.");
    assert.equal(at(0.9551).tip, "starter is $7 a month for 269M real tokens at your caching.");
    // free_80 at a below-mix week: the guide line, and never the Starter pitch.
    assert.equal(at(0.595).tip, `how to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`);
  });

  it("says exactly what the owner wrote, with dl.new and the cheapest plan on every upgrade prompt", () => {
    assert.equal(starterLine(config), STARTER);
    assert.equal(freePlanLine(config), "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub.");
    // ENG-490, display only (Sina, 15 Dec: no allowance change, don't sell a bad deal as normal): the
    // 402 states the user's own week — real tokens and cache share — and no paid plan's figure at all.
    const lowCache = freePlanLimitMessage({ counted: 748_500, limit: 641_000, realUsed: 1_767_000, cachedShare: 0.595, config });
    assert.equal(
      lowCache,
      `Your Free week is used up: 1.77M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC. At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. How to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL} ${FREE_SPEED_LINE}`,
    );
    // The guide is dl.new/caching now that the page is live (15 Dec 12:35 SGT); the one constant
    // still falls back to dl.new/pricing if it ever has to be turned back off.
    assert.equal(FREE_PLAN_GUIDE_URL, "https://dl.new/caching");
    assert.ok(!lowCache.includes("10M of"), "never the plan-mix '10M of 10M'");
    assertNoPlanFigure(lowCache);
    // A high-cache week reads the same way: their own numbers, no cache caveat, no plan figure.
    const highCache = freePlanLimitMessage({ counted: 641_000, limit: 641_000, realUsed: 9_900_000, cachedShare: 0.98, config });
    assert.equal(highCache, `Your Free week is used up: 9.9M real tokens, 98% cached. Your week resets Mon 00:00 UTC. ${FREE_SPEED_LINE}`);
    assertNoPlanFigure(highCache);
    // A missing meter row (realUsed 0) never renders "0 real tokens" or a plan-mix figure.
    const message = freePlanLimitMessage({ counted: 641_000, limit: 641_000, config });
    assert.equal(message, `Your Free week is used up. Your week resets Mon 00:00 UTC. ${FREE_SPEED_LINE}`);
    // The 80% notice: the week's share used, their own real tokens out of what the week holds at
    // their cache rate (641K counted at 59.5% is ~1.54M real), what is left, and the guide.
    assert.equal(
      freePlanWarning({ counted: 512_800, limit: 641_000, realUsed: 1_210_000, cachedShare: 0.595, config }),
      `Free plan: 80% of this week used (1.21M of ~1.5M real tokens, 59.5% cached), ~328K left until Mon 00:00 UTC. At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. ${FREE_PLAN_GUIDE_URL}`,
    );
    // At the mix there is nothing to explain: the same line, no guide.
    assert.equal(
      freePlanWarning({ counted: 512_800, limit: 641_000, realUsed: 10_700_000, cachedShare: 0.98, config }),
      "Free plan: 80% of this week used (10.7M of ~16.2M real tokens, 98% cached), ~5.5M left until Mon 00:00 UTC.",
    );
    assert.ok(Math.abs(realCeilingAtShare(641_000, 0.96, 0.02) - 10_827_703) < 1, "641K counted at 96% cached is ~11M real");
    assert.equal(freeCapacityFullMessage(config), "Free capacity is full this week. It opens again Mon 00:00 UTC. Upgrade at https://dl.new: Starter $7/mo, ~62M tokens/week (95.5% caching applied).");
    // ENG-940: the Free speed line is in both branches, before the referral line when there is one.
    assert.ok(lowCache.includes(FREE_SPEED_LINE), lowCache);
    assert.ok(highCache.includes(FREE_SPEED_LINE), highCache);
    assert.ok(message.includes(FREE_SPEED_LINE), message);
    const withReferral = freePlanLimitMessage({ counted: 641_000, limit: 641_000, realUsed: 9_900_000, cachedShare: 0.98, config, referralLine: "invite a friend: https://dl.new/r/ref. you both get 10M tokens." });
    assert.ok(withReferral.includes(`${FREE_SPEED_LINE} invite a friend:`), withReferral);
    const missingWithReferral = freePlanLimitMessage({ counted: 641_000, limit: 641_000, config, referralLine: "invite a friend: https://dl.new/r/ref. you both get 10M tokens." });
    assert.ok(missingWithReferral.includes(`${FREE_SPEED_LINE} invite a friend:`), missingWithReferral);
    // The emails carry the same own numbers: 80% their real tokens, cache share and the one-line tip;
    // 100% is the exact 402 text, so the tool and the email agree.
    const values = { realUsed: "1.21M", cachePct: ", 59.5% cached", tip: freeEmailCacheLine(0.595, config), message: lowCache };
    const email80 = renderUserEmail("free_80", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values });
    assert.ok(email80.body.includes("you're at 80% of your free week: 1.21M real tokens, 59.5% cached."), email80.body);
    assert.ok(email80.body.includes(`how to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`), email80.body);
    assertNoPlanFigure(email80.body);
    const email100 = renderUserEmail("free_100", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values });
    assert.ok(email100.body.includes(lowCache), email100.body);
    // welcome_free is Sina's own copy now (ENG-89): the live allowance, no upgrade pitch, no kimi.
    const welcome = renderUserEmail("welcome_free", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: { tokens: "10M" } });
    assert.equal(welcome.subject, "welcome to dl");
    assert.ok(welcome.body.includes("you get 10M tokens a week (95.5% caching applied) and it resets every week."), welcome.body);
    assert.doesNotMatch(welcome.body, /kimi|Starter|upgrade/i, "the free copy pitches nothing and names no paid-model");

  });

  it("shows the user's own real tokens and cache share on /usage, not the plan-mix used (ENG-490)", () => {
    // The ticket's case: 1.04M cached / 709K fresh / 18.7K out = 1.77M real, 748.5K counted, 59.5% cached.
    const lowMeters = { models: [{ model: MODEL, counted: 748_500, prompt: 1_749_000, cached: 1_040_000, output: 18_700, requests: 17, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const low = freePlanView({ on: true, counted: 748_500, config, meters: lowMeters, now: NOW });
    assert.equal(low.state, "used_up");
    assert.equal(low.realUsed, 1_767_700);
    assert.ok(Math.abs((low.cachingShare ?? 0) - 1_040_000 / 1_749_000) < 1e-9);
    // The bar is still the counted meter the service enforces; the own numbers are text beside it.
    assert.equal(low.percent, 100);
    // /usage says when it comes back; the numbers stay on the bar beside it (Sina, 15 Dec).
    assert.equal(low.line, `Week resets Mon 00:00 UTC. At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. ${FREE_PLAN_GUIDE_URL}`);
    // Mode (Sina, 15 Dec): a below-mix week's offer names no plan figure, just the plans page.
    assert.deepEqual(low.upgrade, { url: "https://dl.new/pricing", line: "See the plans: https://dl.new/pricing" });
    assertNoPlanFigure(low.line);
    // A high-cache week: the same own-numbers line, still no plan-mix "10M of 10M".
    const highMeters = { models: [{ model: MODEL, counted: 641_000, prompt: 9_900_000, cached: 9_700_000, output: 50_000, requests: 40, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const high = freePlanView({ on: true, counted: 641_000, config, meters: highMeters, now: NOW });
    assert.equal(high.realUsed, 9_950_000);
    assert.ok((high.cachingShare ?? 0) > 0.9);
    assert.ok(!high.line.includes("10M of"), high.line);
    assert.ok(!high.line.includes("Tip:"), high.line);
    assert.equal(high.line, "Week resets Mon 00:00 UTC.");
    // An ok week at 97% cache: 4.25M of the ~13M that 641K counted buys at that share, never "of 10M".
    const okMeters = { models: [{ model: MODEL, counted: 247_000, prompt: 4_180_000, cached: 4_054_600, output: 70_000 }] };
    const ok = freePlanView({ on: true, counted: 247_000, config, meters: okMeters, now: NOW });
    assert.equal(ok.state, "ok");
    assert.equal(ok.line, "Free plan: 4.25M of ~13M real tokens this week, 97% cached. Resets Mon 00:00 UTC.");
    assert.deepEqual(ok.upgrade, { url: "https://dl.new", line: STARTER }, "at or above the mix the plan's own line is true");
    // An ok week below the mix says what the week holds at that share and carries no plan figure;
    // the offer beside it is the plans page (checked with the wording above).
    const okLow = freePlanView({ on: true, counted: 247_000, config, meters: { models: [{ model: MODEL, counted: 247_000, prompt: 590_000, cached: 351_000, output: 20_000 }] }, now: NOW });
    assert.equal(okLow.line, `Free plan: 610K of ~1.5M real tokens this week, 59.5% cached. Resets Mon 00:00 UTC. At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. ${FREE_PLAN_GUIDE_URL}`);
    assertNoPlanFigure(okLow.line);
    assert.deepEqual(okLow.upgrade, { url: "https://dl.new/pricing", line: "See the plans: https://dl.new/pricing" });
    // No meter row: the own-usage fields read 0 / null and the upgrade line stays the plan's.
    const empty = freePlanView({ on: true, counted: 1000, config, now: NOW });
    assert.equal(empty.realUsed, 0);
    assert.equal(empty.cachingShare, null);
    assert.deepEqual(empty.upgrade, { url: "https://dl.new", line: STARTER });
  });

  it("writes the free_80 email in the user's own numbers, and drops the cache clause when the share is unknown (ENG-490)", () => {
    const render = (values: Record<string, string>) => renderUserEmail("free_80", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values }).body;
    // A known share: the same ", 59.5% cached" clause freePlanWarning writes, and the one-line tip.
    const low = freePlanEmailValues({ counted: 512_800, realUsed: 1_210_000, cachedShare: 0.595, config });
    assert.equal(low.cachePct, ", 59.5% cached");
    assert.equal(low.realUsed, "1.21M");
    assert.equal(low.tip, `how to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL}`);
    assert.ok(render(low).includes("you're at 80% of your free week: 1.21M real tokens, 59.5% cached."), render(low));
    // A high share: the plan's own sentence, no guide, no at-your-caching token figure.
    const high = freePlanEmailValues({ counted: 512_800, realUsed: 9_900_000, cachedShare: 0.98, config });
    assert.equal(high.cachePct, ", 98% cached");
    assert.equal(high.tip, "starter is $7 a month for 435M real tokens at your caching.");
    assert.ok(render(high).includes("you're at 80% of your free week: 9.9M real tokens, 98% cached."), render(high));
    // No share known (a missing meter row): no cache clause at all, never a made-up "95.5% cached",
    // the same way freePlanWarning and freePlanLimitMessage omit theirs.
    const unknown = freePlanEmailValues({ counted: 512_800, config });
    assert.equal(unknown.cachePct, "");
    assert.equal(unknown.realUsed, "8M", "the plan-mix real tokens, as the 402 falls back to");
    const body = render(unknown);
    assert.ok(body.includes("you're at 80% of your free week: 8M real tokens.\n"), body);
    assert.doesNotMatch(body, /\d% cached|95\.5/, body);
    // The 402 the same values carry omits its cache clause too, so the two agree.
    assert.equal(unknown.message, freePlanLimitMessage({ counted: 512_800, limit: 641_000, realLimit: 10_000_000, realUsed: 8_000_000, config }));
    assert.doesNotMatch(unknown.message, /cached/);
  });

  it("checks the GitHub account's age and the global cap", () => {
    assert.equal(oldEnough(90, config), true);
    assert.equal(oldEnough(89, config), false);
    assert.equal(oldEnough(undefined, config), false);
    assert.equal(oldEnough(10, { freePlanMinAccountAgeDays: 7 }), true);
    // ENG-984: the seat predicate at the boundary (one seat per Free account, worst eligible upstream).
    const seat = freePlanSeatReserveUsd(config);
    assert.equal(freePlanNoSeat({ usd: 149.99, accounts: 0 }, config), false);
    assert.equal(freePlanNoSeat({ usd: 0, accounts: Math.floor(150 / seat) - 1 }, config), false);
    assert.equal(freePlanNoSeat({ usd: 0, accounts: Math.floor(150 / seat) }, config), true);
    // ENG-980: capacityFull (the pool view and alerts) at the same cap: at or past the cap is full.
    assert.equal(capacityFull(149.99, config), false);
    assert.equal(capacityFull(150, config), true);
  });
});

describe("the Free plan: switched off (the default)", () => {
  it("changes nothing: no offer on /web/plans, GitHub with no account still goes to pick a plan, dl.new/trial is the no-card trial", async () => {
    const service = await world();
    const body = await plans(service);
    assert.equal(body.freePlan, undefined);
    const publicPlans = await service.request("GET", "/v1/plans");
    assert.equal(publicPlans.status, 200);
    const publicBody = (await publicPlans.json()) as Record<string, any>;
    assert.equal("freePlan" in publicBody, false);
    assert.equal(body.trials.noCard.available, true);
    const signin = await github(service, { id: 8001, login: "nofree", email: "nofree@example.com" });
    assert.equal(signin.status, 403);
    const error = ((await signin.json()) as any).error;
    assert.equal(error.code, "no_account");
    assert.ok(error.pending.token);
    const trial = await github(service, { id: 8002, login: "trial", email: "trial@example.com" }, "/trial", { trial: true });
    assert.equal(trial.status, 200);
    const started = (await trial.json()) as any;
    assert.equal(started.trialStarted, true);
    assert.equal(started.account.trial.kind, "no_card");
    assert.equal(started.account.freePlan, null);
  });

  it("refuses an existing Free account like any account without a plan once it is turned off again", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8003, login: "later", email: "later@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await setConfig(service, { freePlan: "off" });
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_required");
  });
});

describe("the Free plan: switched on", () => {
  it("is offered on /web/plans as the one no-card option, with the upgrade line", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const body = await plans(service);
    assert.equal(body.freePlan.available, true);
    assert.equal(body.freePlan.capacityFull, false);
    assert.equal(body.freePlan.tokensPerWeek, 10_000_000);
    assert.equal(body.freePlan.countedTokensPerWeek, 641_000);
    assert.equal(body.freePlan.line, "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub.");
    assert.deepEqual(body.freePlan.upgrade, { url: "https://dl.new", line: STARTER });
    // The paid plans stay as they were.
    assert.deepEqual(
      body.plans.map((plan: any) => [plan.id, plan.priceUsd]),
      [["lite", 3], ["starter", 7], ["plus", 20], ["max", 60]],
    );
  });

  it("writes the live weekly allowance in the free welcome, not a hardcoded 10M", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on", freePlanWeeklyRealTokens: 12_000_000 });
    await freeAccount(service, { id: 8011, login: "twelve", email: "twelve@example.com" });
    await service.settle();
    const welcome = emailsTo(service, "twelve@example.com").find((m) => m.subject === "welcome to dl");
    assert.ok(welcome, JSON.stringify(emailsTo(service, "twelve@example.com")));
    assert.match(welcome!.text, /you get 12M tokens a week \(95\.5% caching applied\)/);
    assert.doesNotMatch(welcome!.text, /10M/);
    // From Sina, replies to him.
    assert.deepEqual(welcome!.from, { email: "sina.m@directionallylocal.com", name: "Sina" });
    assert.equal(welcome!.replyTo, "sina.m@directionallylocal.com");
  });

  it("makes a Free account at a GitHub sign-in with no account: its welcome, a key, DeepSeek only, the week's meter", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const { body, token, key } = await freeAccount(service, { id: 8010, login: "freebie", email: "freebie@example.com" });
    assert.equal(body.created, true);
    assert.equal(body.freePlanStarted, true);
    assert.equal(body.account.plan, null);
    assert.equal(body.account.trial, null);
    assert.equal(body.account.freePlan.plan, "free");
    assert.equal(body.account.freePlan.tokensPerWeek, 10_000_000);
    assert.equal(body.account.freePlan.state, "ok");
    await service.settle();
    const welcome = emailsTo(service, "freebie@example.com").find((m) => m.subject === "welcome to dl");
    assert.ok(welcome, JSON.stringify(emailsTo(service, "freebie@example.com")));
    assert.match(welcome!.text, /you get 10M tokens a week \(95\.5% caching applied\) and it resets every week/);
    assert.doesNotMatch(welcome!.text, /kimi|starter/i, "the free welcome never promises a paid model or plan");

    const kimi = await chat(service, key, KIMI);
    assert.equal(kimi.status, 200, await kimi.clone().text());
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /Kimi K3\.1 isn't on the Free plan\. Now using DeepSeek V4\.1 Flash 1214\./);
    // No GPT-6 on Free: never served (a tool key gets GPT-6's Autopilot-only refusal pointing at DeepSeek).
    const gpt = await chat(service, key, "gpt-6-luna");
    assert.equal(gpt.status, 402, await gpt.clone().text());
    assert.equal(((await gpt.json()) as any).error.alternative, "deepseek/deepseek-v4.1-flash-1214");
    await service.settle();
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    assert.equal(usage.freePlan.countedUsed, 286);
    assert.equal(usage.freePlan.label, "(95.5% caching applied)");
    // This week's own numbers on the ok line: what it ran, the share cached, and what the week holds
    // at that share. 286 counted is ~4.6M real at 95%, so no plan figure here (ENG-490).
    assert.equal(usage.freePlan.line, `Free plan: 4.01K of ~9.3M real tokens this week, 95% cached. Resets Mon 00:00 UTC. At 95% cached the work you sent cost about 1.1x the tokens it would at the usual 96%. ${FREE_PLAN_GUIDE_URL}`);
    assertNoPlanFigure(usage.freePlan.line);
    // Below the mix the offer is the plans page, with no token figure on it (ENG-490, Sina 15 Dec).
    assert.deepEqual(usage.freePlan.upgrade, { url: "https://dl.new/pricing", line: "See the plans: https://dl.new/pricing" });
    // Only DeepSeek served: Kimi's and GPT-6's meters stay at 0.
    assert.deepEqual(usage.models.map((m: any) => m.model), ["deepseek/deepseek-v4.1-flash-1214"]);
  });

  it("lists DeepSeek only on /v1/models while Free serves DeepSeek only (ENG-287)", async () => {
    // The launch models are on (DeepInfra), so they are offered to everyone else; a Free account
    // still lists just what it is served, as Kimi always is for them.
    const service = await world({ DEEPINFRA_API_KEY: "sk-di-test", DEEPINFRA_STATUS: "on" });
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8031, login: "listfree", email: "listfree@example.com" });
    const response = await service.request("GET", "/v1/models", { token: key });
    assert.equal(response.status, 200, await response.clone().text());
    const listed = ((await response.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
    assert.deepEqual(listed, [MODEL]);
  });

  it("signs up from the terminal: dl's cli-login, a GitHub sign-in that makes a Free account, approve, and dl gets its key", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop" } })).json()) as any;
    assert.equal(started.verificationUri, `https://dl.new/cli-login?code=${started.userCode}`);
    // dl.new/cli-login → /signin?next=/cli-login… → GitHub, no account yet: a Free account.
    const response = await github(service, { id: 8020, login: "fromcli", email: "fromcli@example.com" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as any;
    assert.equal(body.created, true);
    const approved = await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token: body.token, headers: DL });
    assert.equal(approved.status, 200, await approved.clone().text());
    const poll = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: started.loginId } });
    assert.equal(poll.status, 200, await poll.clone().text());
    const got = (await poll.json()) as any;
    assert.match(got.key, /^dl_sk_/);
    assert.equal(got.plan, null);
    // Who signed in, for dl's welcome line.
    assert.equal(got.login, "fromcli");
    assert.equal(got.email, "fromcli@example.com");
    assert.equal((await chat(service, got.key)).status, 200);
    await service.settle();
    // dl's first-tokens line: the Free plan's week in the plan-mix frame an installed dl already
    // prints, with the user's own numbers added beside it (ENG-490), only when asked for.
    const plain = (await (await service.request("GET", "/v1/me", { token: got.key })).json()) as any;
    assert.equal("week" in plain, false);
    const me = (await (await service.request("GET", "/v1/me?week=1", { token: got.key })).json()) as any;
    assert.deepEqual(me.week, {
      tokensPerWeek: 10_000_000,
      usedAtMix: 4462,
      leftAtMix: 9_995_538,
      realUsed: 4010,
      cachingShare: 0.95,
      label: "95.5% caching applied",
      resetsAt: "2026-11-30T00:00:00.000Z",
      packLeftAtMix: 0,
      kimiLeftAtMix: null,
    });
    // The installed dl prints "usedAtMix of tokensPerWeek", so those two must stay in one frame:
    // the plan-mix used never runs past the cap (ENG-490 regression: 1.7M of 1.5M).
    assert.ok(me.week.usedAtMix <= me.week.tokensPerWeek, JSON.stringify(me.week));
    assert.equal(me.week.leftAtMix, me.week.tokensPerWeek - me.week.usedAtMix);
  });

  it("signs an existing account in as usual, and keeps Google and email sign-ins on pick a plan", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const first = await freeAccount(service, { id: 8011, login: "again", email: "again@example.com" });
    const again = (await (await github(service, { id: 8011, login: "again", email: "again@example.com" })).json()) as any;
    assert.equal(again.created, false);
    assert.equal(again.account.accountId, first.body.account.accountId);
    // An email sign-in with no account: the pending sign-in, as before.
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "mail@example.com" }, headers: DL });
    assert.equal(start.status, 200);
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: "mail@example.com", code: lastCode(service, "mail@example.com") }, headers: DL });
    assert.equal(verify.status, 403);
    assert.equal(((await verify.json()) as any).error.code, "no_account");
  });

  it("keeps the free tier's account checks and the GitHub age minimum (configurable)", async () => {
    const service = await world();
    // The minimum at a year: a 209-day-old account (past the free tier's own checks) is too young.
    await setConfig(service, { freePlan: "on", freePlanMinAccountAgeDays: 365 });
    // On dl.new/trial: refused with the reason.
    const young = await github(service, { id: 8020, login: "young", email: "young@example.com", createdAt: "2026-05-01T00:00:00Z" }, "/trial", { trial: true });
    assert.equal(young.status, 403);
    const error = ((await young.json()) as any).error;
    assert.equal(error.code, "free_plan_unavailable");
    assert.equal(error.reason, "not_eligible");
    assert.equal(error.plansUrl, "https://dl.new");
    // The same on dl.new/signin: the sign-in is held for a plan instead.
    const held = await github(service, { id: 8020, login: "young", email: "young@example.com", createdAt: "2026-05-01T00:00:00Z" });
    assert.equal(held.status, 403);
    assert.equal(((await held.json()) as any).error.code, "no_account");
    // A disposable email.
    const disposable = await github(service, { id: 8021, login: "temp", email: "temp@mailinator.com" }, "/trial", { trial: true });
    assert.equal(disposable.status, 403);
    // One account per verified email: a second GitHub account on the same address links to the
    // first account instead of making another one (ENG-1138).
    const one = await freeAccount(service, { id: 8022, login: "one", email: "one@example.com" });
    const other = await github(service, { id: 8023, login: "two", email: "one@example.com" }, "/trial", { trial: true });
    assert.equal(other.status, 200, await other.clone().text());
    const linked = (await other.json()) as any;
    assert.equal(linked.created, false);
    assert.equal(linked.account.accountId, one.body.account.accountId);
    // The default 90 days lets it in.
    await setConfig(service, { freePlanMinAccountAgeDays: 90 });
    const ok = await github(service, { id: 8020, login: "young", email: "young@example.com", createdAt: "2026-05-01T00:00:00Z" });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(((await ok.json()) as any).freePlanStarted, true);
  });

  it("lets an allowlisted GitHub login or id onto Free, and still refuses everyone else (ENG-132)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on", freePlanAllowlist: ["starteruser", "9012"] });
    // A 30-day-old account with no repos or contributions is Starter: normally refused.
    const refused = await github(service, { id: 9013, login: "notlisted", email: "notlisted@example.com", createdAt: "2026-10-17T00:00:00Z" }, "/trial", { trial: true });
    assert.equal(refused.status, 403);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_unavailable");
    assert.equal(error.reason, "not_eligible");
    assert.equal(error.message, "Free needs a GitHub account older than 90 days. Pick a plan at dl.new to start.");
    // By login: let in.
    const byLogin = await github(service, { id: 9010, login: "starteruser", email: "starter@example.com", createdAt: "2026-10-27T00:00:00Z" }, "/trial", { trial: true });
    assert.equal(byLogin.status, 200, await byLogin.clone().text());
    assert.equal(((await byLogin.json()) as any).freePlanStarted, true);
    // By GitHub id: let in too.
    const byId = await github(service, { id: 9012, login: "someoneelse", email: "someone@example.com", createdAt: "2026-10-27T00:00:00Z" }, "/trial", { trial: true });
    assert.equal(byId.status, 200, await byId.clone().text());
  });

  it("still refuses an allowlisted account that is batch-flagged (ENG-132)", async () => {
    // One account already signed up whose GitHub account was created the same day is a batch (BATCH_SIZE 1, fixed threshold).
    const service = await world({ BATCH_SIZE: "1", BATCH_DENSITY_FACTOR: "0", NETWORK_SIGNUPS_PER_DAY: "100" });
    await setConfig(service, { freePlan: "on", freePlanAllowlist: ["before", "batched"] });
    const day = "2026-11-02T00:00:00Z";
    // The allowlist alone lets this young starter in; it makes no people row, so no batch yet.
    const before = await github(service, { id: 9041, login: "before", email: "before@example.com", createdAt: day }, "/trial", { trial: true });
    assert.equal(before.status, 200, await before.clone().text());
    const owner = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const invite = await createInvite(service);
    await service.signIn({ id: 9040, login: "peer", createdAt: day }, { invite });
    // Same age and allowlisted as "before", but a creation batch still refuses it.
    const batched = await github(service, { id: 9042, login: "batched", email: "batched@example.com", createdAt: day }, "/trial", { trial: true });
    assert.equal(batched.status, 403);
    assert.equal(((await batched.json()) as any).error.reason, "not_eligible");
  });

  it("warns at 80% (in the tool and by email, once a week), refuses at 100% with the upgrade line, and resets on Monday", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    const { token, key } = await freeAccount(service, { id: 8030, login: "small", email: "small@example.com" });
    const first = await chat(service, key);
    assert.equal(first.status, 200);
    // ENG-490/ENG-702: the notice carries the user's own week — 4.01K real tokens at 95% cached —
    // and what is left, decided on the post-settlement count so the request that reaches the cap
    // sends no 80% warning. No plan token figure: 95% is below the mix, so Starter's 62M is not
    // what this week buys.
    const limit = freePlanCountedLimit({ ...config, freePlanWeeklyRealTokens: 5000 });
    const expected80 = freePlanWarning({ counted: 286, limit, realUsed: 4_010, cachedShare: 0.95, config: { ...config, freePlanWeeklyRealTokens: 5000 } });
    // ENG-1136: the warning is in x-dl-notice only; the answer stays the model's own.
    assert.equal(first.headers.get("x-dl-notice"), expected80);
    assert.equal(await content(first), "hi");
    await service.settle();
    const second = await chat(service, key);
    assert.equal(second.status, 200);
    await service.settle();
    const third = await chat(service, key);
    assert.equal(third.status, 402);
    const error = ((await third.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    assert.equal(error.message, `Your Free week is used up: 8.02K real tokens, 95% cached. Your week resets Mon 00:00 UTC. At 95% cached the work you sent cost about 1.1x the tokens it would at the usual 96%. How to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL} ${FREE_SPEED_LINE}`);
    assertNoPlanFigure(error.message);
    // Below the mix the offer is the plans page, with no token figure on it.
    assert.deepEqual(error.upgrade, { url: "https://dl.new/pricing", line: "See the plans: https://dl.new/pricing" });
    assert.equal((await chat(service, key)).status, 402);
    await service.settle();
    const emails = emailsTo(service, "small@example.com");
    const at80 = emails.filter((m) => m.subject === "your free week is 80% used");
    const at100 = emails.filter((m) => m.subject === "your free plan tokens are used for this week");
    assert.equal(at80.length, 1, JSON.stringify(emails.map((m) => m.subject)));
    // ENG-704: free_80 took the rolling week's one automatic slot, so free_100 is held back.
    assert.equal(at100.length, 0, JSON.stringify(emails.map((m) => m.subject)));
    for (const mail of at80) assert.ok(mail.text.includes("you're at 80% of your free week: 4.01K real tokens, 95% cached.") && !mail.text.includes("starter is"), mail.text);
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    assert.equal(usage.freePlan.state, "used_up");
    assert.equal(usage.freePlan.line, `Week resets Mon 00:00 UTC. At 95% cached the work you sent cost about 1.1x the tokens it would at the usual 96%. ${FREE_PLAN_GUIDE_URL}`);
    assert.equal(usage.freePlan.realUsed, 8_020);
    assert.equal(usage.freePlan.percent, 100);
    assert.ok(Math.abs(usage.freePlan.cachingShare - 0.95) < 1e-9);
    assert.equal("realCeiling" in usage.freePlan, false, "no allowance field: the week is unchanged");
    assert.equal(usage.freePlan.tokensPerWeek, 5_000, "the configured week, never raised for this person's caching");
    // Next week: a fresh cap.
    service.clock.now = NOW + WEEK;
    assert.equal((await chat(service, key)).status, 200);
  });

  it("sends free_100 once when the week is used up without an earlier 80% email", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    // One huge request takes the week straight past 100%: the next request is refused and free_100 goes.
    service.setLuminal(() => completion(luminalUsage(10_000, 10, 0)));
    const { key } = await freeAccount(service, { id: 8033, login: "over", email: "over@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 402);
    await service.settle();
    const emails = emailsTo(service, "over@example.com");
    const at100 = emails.filter((m) => m.subject === "your free plan tokens are used for this week");
    assert.equal(at100.length, 1, JSON.stringify(emails.map((m) => m.subject)));
  });

  it("still refuses at the 95.5% counted cap for a 59.5%-cached week: the allowance never moves (ENG-490)", async () => {
    // The ticket's week: 1.04M cached / 709K fresh / 18.7K out = 1.77M real, 748.5K counted, 59.5%
    // cached. The cap is the plan mix (5,000 real = 321 counted), so this week is over it: the same
    // 402 point as before, and only the message text and the reported realUsed changed.
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    service.setLuminal(() => completion(luminalUsage(1_749_000, 18_700, 1_040_000)));
    const { token, key } = await freeAccount(service, { id: 8035, login: "lowcache", email: "lowcache@example.com" });
    // The first request is served (the gate reads 0 counted before it), and it alone puts the week
    // over the 321 counted cap: the next one is refused at the same point as any other week.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const refused = await chat(service, key);
    assert.equal(refused.status, 402, await refused.clone().text());
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    // The user's own week, not the plan-mix "5K of 5K", and the guide at 59.5% cached: no plan
    // token figure on a below-mix week, and the offer is the plans page.
    assert.equal(
      error.message,
      `Your Free week is used up: 1.77M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC. At 59.5% cached the work you sent cost about 6.5x the tokens it would at the usual 96%. How to fix it, with worked examples: ${FREE_PLAN_GUIDE_URL} ${FREE_SPEED_LINE}`,
    );
    assertNoPlanFigure(error.message);
    assert.deepEqual(error.upgrade, { url: "https://dl.new/pricing", line: "See the plans: https://dl.new/pricing" });
    // The week itself is unchanged: the configured 5,000 real tokens, enforced at 321 counted.
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    assert.equal(usage.freePlan.tokensPerWeek, 5_000);
    assert.equal(usage.freePlan.countedLimit, 321);
    assert.equal(usage.freePlan.state, "used_up");
    assert.equal(usage.freePlan.realUsed, 1_767_700);
    assert.equal("realCeiling" in usage.freePlan, false);
    // The next request is refused at the same point, not served off a raised cap.
    assert.equal((await chat(service, key)).status, 402);
  });

  it("gives a bad-caching Free account the short tip at 80% instead of free_80, once a week (ENG-666)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    // Nothing cached: the week's share is 0%, under the 90% tip bar, and the second 286-counted
    // request crosses 80% of the 321-counted week.
    service.setLuminal(() => completion(luminalUsage(276, 10, 0)));
    const { key } = await freeAccount(service, { id: 8031, login: "cold", email: "cold@example.com" });
    const first = await chat(service, key);
    assert.equal(first.status, 200);
    // ENG-1136: the notice is in x-dl-notice only; the answer is the provider's own.
    const notice = first.headers.get("x-dl-notice") ?? "";
    assert.match(notice, /^Free plan: \d+% of this week used/);
    assert.ok(notice.includes("this week 0% of what you sent was cached"), notice);
    assert.ok(notice.includes("Here's a visual guide and what we recommend: https://dl.new/caching"), notice);
    assert.equal(await content(first), "hi");
    await service.settle();
    // The next request crosses the cap: no second warning, and no free_80 in place of the tip.
    const second = await chat(service, key);
    assert.equal(second.status, 200, await second.clone().text());
    await service.settle();
    assert.equal((await chat(service, key)).status, 402);
    await service.settle();
    const emails = emailsTo(service, "cold@example.com");
    const subjects = emails.map((m) => m.subject);
    // 0% cached against the mix is 15.6x, from the same helper the email renders with.
    const { x } = freeTipEmailValues({ counted: 1, limit: 1, cachedShare: 0, cachedTokenWeight: 0.02 });
    const subject = `your tokens are going ${x}x faster than they should`;
    assert.equal(x, "15.6");
    const sent = emails.filter((m) => m.subject === subject);
    assert.equal(sent.length, 1, JSON.stringify(subjects));
    // free_80 is replaced by the tip, not sent as well: one email, one per-week claim.
    assert.equal(emails.filter((m) => m.subject === "your free week is 80% used").length, 0, JSON.stringify(subjects));
    assert.ok(sent[0]!.text.includes("https://dl.new/caching"), sent[0]!.text);
    // The week goes on (here straight to the cap): no second tip and no free_80 later in the week.
    assert.ok([200, 402].includes((await chat(service, key)).status));
    await service.settle();
    assert.equal(emailsTo(service, "cold@example.com").filter((m) => m.subject === subject).length, 1);
  });

  it("skips free_tip when c1_low_cache is pending or went out in the last 4 weeks (ENG-676)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    // Nothing cached: the week's share is 0%, under the 90% tip bar, and the second 286-counted
    // request crosses 80% of the 321-counted week.
    service.setLuminal(() => completion(luminalUsage(276, 10, 0)));
    const { body, key } = await freeAccount(service, { id: 8032, login: "warned", email: "warned@example.com" });
    const accountId = parseAccountId(body.account.accountId)!;
    // The mid-week warning already went to this account: the same copy, so the 80% notice stays quiet.
    const db = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).state.db;
    // 8 days ago: inside the 28-day low-cache cooldown, outside ENG-704's rolling 7-day automatic cap.
    db.prepare("INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, 'c1_low_cache', ?, 'sent', 1, ?, ?, ?)").run(accountId, "week", Math.floor((NOW - 8 * 86_400_000) / 86_400_000), NOW - 8 * 86_400_000, NOW - 8 * 86_400_000);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const second = await chat(service, key);
    assert.equal(second.status, 200, await second.clone().text());
    // No tip line and no plan line: the notice is skipped quietly, not claimed.
    assert.equal(second.headers.get("x-dl-notice"), null);
    assert.equal(await content(second), "hi");
    await service.settle();
    const emails = emailsTo(service, "warned@example.com");
    const subjects = emails.map((m) => m.subject);
    assert.equal(emails.filter((m) => m.subject === "your tokens are going 15.6x faster than they should").length, 0, JSON.stringify(subjects));
    assert.equal(emails.filter((m) => m.subject === "your free week is 80% used").length, 0, JSON.stringify(subjects));
  });

  it("sends no 80% warning on a request that reaches the cap (ENG-702)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    service.setLuminal(() => completion(luminalUsage(276, 10, 0)));
    const { body, key } = await freeAccount(service, { id: 8033, login: "capwarn", email: "capwarn@example.com" });
    const accountId = parseAccountId(body.account.accountId)!;
    // The mid-week low-cache alarm already went out, so the first request's 80% notice is skipped
    // and leaves the week's free:80 claim unclaimed (as in the ENG-676 test above).
    const db = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).state.db;
    // 8 days ago: inside the 28-day low-cache cooldown, outside ENG-704's rolling 7-day automatic cap.
    db.prepare("INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, 'c1_low_cache', ?, 'sent', 1, ?, ?, ?)").run(accountId, "week", Math.floor((NOW - 8 * 86_400_000) / 86_400_000), NOW - 8 * 86_400_000, NOW - 8 * 86_400_000);
    // First 286-counted request: 89% of the 321-counted week, warning skipped, claim still open.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    // Second request is served (89% before it) and takes the week over its cap: it must send no
    // 80% warning, even though free:80 is unclaimed and the pre-request count was in the band.
    const second = await chat(service, key);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(second.headers.get("x-dl-notice"), null);
    assert.equal(await content(second), "hi");
    await service.settle();
    // The next request hits the cap: free_100 once, and no 80% email ever went out.
    assert.equal((await chat(service, key)).status, 402);
    await service.settle();
    assert.equal((await chat(service, key)).status, 402);
    await service.settle();
    const emails = emailsTo(service, "capwarn@example.com");
    const subjects = emails.map((m) => m.subject);
    assert.equal(emails.filter((m) => m.subject === "your free plan tokens are used for this week").length, 1, JSON.stringify(subjects));
    assert.equal(emails.filter((m) => m.subject === "your free week is 80% used" || m.subject.startsWith("your tokens are going")).length, 0, JSON.stringify(subjects));
  });

  it("refuses the Free plan's warning in a week whose cap email already went out (ENG-702)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8037, login: "cappedfirst", email: "cappedfirst@example.com" });
    const person = service.account(8037);
    // The cap claim also takes the week's warning slot, so a warning can never follow it.
    assert.equal(await person.claimFreeNotice("free_100", NOW), true);
    assert.equal(await person.claimFreeNotice("free_80", NOW), false);
    assert.equal(await person.claimFreeNotice("free_100", NOW), false);
    // Even with the warning slot free (a cap claimed before this fix), free_80 stays refused
    // while the week's free:100 claim stands.
    const db = (service.namespaces.ACCOUNT!.instances.get("gh:8037") as { state: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).state.db;
    db.prepare("DELETE FROM plan_notices WHERE week_start = ? AND key = 'free:80'").run(weekStart(NOW));
    assert.equal(await person.claimFreeNotice("free_80", NOW), false);
    // A served request in the 80-100% band sends no warning email and shows no notice.
    db.prepare("INSERT OR REPLACE INTO model_usage (week_start, model, counted, prompt, cached, output) VALUES (?, ?, ?, ?, ?, ?)").run(weekStart(NOW), MODEL, 250, 0, 0, 0);
    service.setLuminal(() => completion(luminalUsage(500, 10, 476)));
    const response = await chat(service, key);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("x-dl-notice"), null);
    assert.equal(await content(response), "hi");
    await service.settle();
    const subjects = emailsTo(service, "cappedfirst@example.com").map((m) => m.subject);
    assert.equal(subjects.filter((subject) => subject === "your free week is 80% used" || subject.startsWith("your tokens are going") || subject === "your free plan tokens are used for this week").length, 0, JSON.stringify(subjects));
  });

  it("claims the Free plan's 80% warning then still allows the cap in the same week (ENG-702)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    await freeAccount(service, { id: 8038, login: "warnfirst", email: "warnfirst@example.com" });
    const person = service.account(8038);
    assert.equal(await person.claimFreeNotice("free_80", NOW), true);
    assert.equal(await person.claimFreeNotice("free_80", NOW), false);
    assert.equal(await person.claimFreeNotice("free_100", NOW), true);
    assert.equal(await person.claimFreeNotice("free_100", NOW), false);
  });

  it("does not repeat a Free plan email on the next UTC day across the week reset (ENG-702)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    // Sunday 29 Nov 23:00 UTC: the last hour of this UTC week. One request crosses 80%.
    service.clock.now = Date.UTC(2026, 10, 29, 23);
    const { key } = await freeAccount(service, { id: 8034, login: "sunday", email: "sunday@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const at80 = () => emailsTo(service, "sunday@example.com").filter((m) => m.subject === "your free week is 80% used");
    assert.equal(at80().length, 1);
    // Monday 30 Nov 00:30 UTC: the new week resets the meter, and the same request crosses 80%
    // again. The same subject must not follow within a day of the Sunday one.
    service.clock.now = Date.UTC(2026, 10, 30, 0, 30);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal(at80().length, 1, JSON.stringify(emailsTo(service, "sunday@example.com").map((m) => m.subject)));
  });

  it("never retries the Free plan's request-time emails (ENG-702)", async () => {
    const service = await world(SMALL);
    await setConfig(service, { freePlan: "on" });
    const { body } = await freeAccount(service, { id: 8036, login: "noretry", email: "noretry@example.com" });
    const accountId = parseAccountId(body.account.accountId)!;
    const db = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).state.db;
    const insert = (kind: string, period: string) =>
      db.prepare("INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, ?, ?, 'failed', 1, ?, ?, NULL)").run(accountId, kind, period, Math.floor(NOW / 86_400_000), NOW);
    insert("free_80", String(Date.UTC(2026, 10, 23)));
    insert("free_tip", String(Date.UTC(2026, 10, 23)));
    insert("free_100", String(Date.UTC(2026, 10, 23)));
    insert("welcome", "");
    const candidates = await service.directory().userEmailCandidates(NOW);
    const kinds = candidates.retries.filter((row: { githubId: number }) => row.githubId === accountId).map((row: { kind: string }) => row.kind);
    assert.deepEqual(kinds, ["welcome"]);
  });

  it("never refuses an existing Free account for pool reasons: the pool is reserved at issuance (ENG-984)", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "0.30", ...SMALL });
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8040, login: "cap", email: "cap@example.com" });
    // Push the week's actual spend past the cap: the existing account still gets 200.
    const sql = service.directory().ctx.storage.sql;
    sql.exec("INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, 0, 1) ON CONFLICT(week_start) DO UPDATE SET usd = excluded.usd", weekStart(NOW), 5);
    assert.equal((await plans(service)).freePlan.capacityFull, true);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    // Its own 10M week limit still applies: 402 free_plan_limit, never free_capacity_full.
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    // A new week opens it again.
    service.clock.now = NOW + WEEK;
    assert.equal((await chat(service, key)).status, 200);
  });

  it("refuses a new Free sign-in when no seat fits: no account, no key, the 402 copy (ENG-983, ENG-984)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8060, login: "poolfirst", email: "poolfirst@example.com" });
    // A cap below one seat's worst-case week: no new Free sign-in fits. Stored as an override
    // because the admin API and config load both refuse it while freePlan is on.
    await service.directory().updateOverrides([{ key: "freePlanWeeklyUsdCap", value: 0.0000001 }], { githubId: ADMIN_ID, login: "owner", now: NOW });
    const refusedMessage = freeCapacityFullMessage(config);
    assert.match(refusedMessage, /^Free capacity is full this week\. /);
    // /web/plans says so before any sign-up.
    const plansNow = await plans(service);
    assert.equal(plansNow.freePlan.available, false);
    assert.equal(plansNow.freePlan.capacityFull, true);
    const dir = service.directory().ctx.storage.sql;
    const peopleCount = () => (dir.exec("SELECT COUNT(*) AS n FROM people").toArray()[0] as { n: number }).n;
    const freePlanCount = () => (dir.exec("SELECT COUNT(*) AS n FROM free_plans").toArray()[0] as { n: number }).n;
    const peopleBefore = peopleCount();
    const freeBefore = freePlanCount();
    // The GitHub sign-in on dl.new/trial: 403 free_plan_unavailable with reason capacity_full and
    // the same copy as the 402; no account row, no Free-plan row.
    const refused = await github(service, { id: 8061, login: "poolfull", email: "poolfull@example.com" }, "/trial", { trial: true });
    assert.equal(refused.status, 403, await refused.clone().text());
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_unavailable");
    assert.equal(error.reason, "capacity_full");
    assert.equal(error.message, refusedMessage);
    assert.equal(error.plansUrl, "https://dl.new");
    assert.equal(peopleCount(), peopleBefore, "no people row");
    assert.equal(freePlanCount(), freeBefore, "no free_plans row");
    assert.equal(await service.directory().resolveIdentity("github", "8061", service.clock.now), undefined, "no account identity");
    const refusals = dir.exec("SELECT reason, client, n FROM refusals_daily WHERE reason = 'free_capacity_signin'").toArray();
    assert.equal(refusals.length, 1, JSON.stringify(refusals));
    assert.equal(refusals[0].n, 1);
    assert.equal(refusals[0].client, "web");
    // The plain /signin page (no trial flag) holds the sign-in for a plan, as for any refused Free sign-in.
    const held = await github(service, { id: 8062, login: "poolheld", email: "poolheld@example.com" });
    assert.equal(held.status, 403, await held.clone().text());
    assert.equal(((await held.json()) as any).error.code, "no_account");
    assert.equal(peopleCount(), peopleBefore, "still no people row");
    assert.equal(freePlanCount(), freeBefore, "still no free_plans row");
    // An existing Free account still signs in as usual: no new account either way.
    const again = await github(service, { id: 8060, login: "poolfirst", email: "poolfirst@example.com" });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(((await again.json()) as any).created, false);
    // Its existing key is never refused for pool reasons: 200, not 402 free_capacity_full.
    assert.equal((await chat(service, key)).status, 200);
    // Clearing the override and moving to a new week opens the pool again.
    await service.directory().updateOverrides([{ key: "freePlanWeeklyUsdCap", value: undefined }], { githubId: ADMIN_ID, login: "owner", now: NOW });
    service.clock.now += WEEK;
    const nextWeek = await github(service, { id: 8063, login: "poolnext", email: "poolnext@example.com" }, "/trial", { trial: true });
    assert.equal(nextWeek.status, 200, await nextWeek.clone().text());
  });

  it("refuses the terminal device sign-in when no seat fits, and decides the code denied (ENG-983, ENG-984)", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on", FREE_PLAN_DEVICE_SIGN_IN: "true" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    await setConfig(service, { freePlan: "on", freePlanDeviceSignIn: true });
    const { key } = await freeAccount(service, { id: 8070, login: "devfirst", email: "devfirst@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    // A cap below one seat's worst-case week: no new Free sign-in fits. Stored as an override
    // because the admin API and config load both refuse it while freePlan is on.
    await service.directory().updateOverrides([{ key: "freePlanWeeklyUsdCap", value: 0.0000001 }], { githubId: ADMIN_ID, login: "owner", now: NOW });
    assert.equal((await plans(service)).freePlan.capacityFull, true);
    const ip = "198.51.100.77";
    const request: Service["request"] = (method, path, options = {}) => service.request(method, path, { ...options, ip });
    const issued = (await (await request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string; user_code: string };
    const { state, cookie } = await authorize(request, issued.user_code);
    const old = new Date(NOW - 400 * 86_400_000).toISOString();
    const done = await finishGitHub(request, { id: 8071, login: "devfull", email: "devfull@example.com", createdAt: old }, state, cookie);
    assert.equal(done.status, 403, done.page);
    assert.match(done.page, /Can&#39;t start on the Free plan/);
    assert.ok(done.page.includes("Free capacity is full this week. It opens again Mon 00:00 UTC."), done.page);
    const poll = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
    assert.notEqual(poll.status, 200, "the terminal gets no token");
    assert.equal(await service.directory().resolveIdentity("github", "8071", service.clock.now), undefined, "no account");
    const free = service.directory().ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM free_plans").toArray()[0] as { n: number };
    assert.equal(free.n, 1, "only the first account's free_plans row");
  });

  it("GET /v1/plans carries freePlan while the switch is on, and flips available/capacityFull once the weekly dollar cap is reached", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const open = await service.request("GET", "/v1/plans");
    assert.equal(open.status, 200);
    const openBody = (await open.json()) as Record<string, any>;
    assert.equal(openBody.freePlan.enabled, true);
    assert.equal(openBody.freePlan.available, true);
    assert.equal(openBody.freePlan.capacityFull, false);
    assert.equal(openBody.freePlan.tokensPerWeek, 10_000_000);
    assert.equal(openBody.freePlan.countedTokensPerWeek, 641_000);

    // ENG-984: a cap below one seat's worst-case week is refused while Free is on, so push the
    // week's actual spend past the $150 cap instead: no new seat fits any more.
    const capped = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150" });
    await setConfig(capped, { freePlan: "on" });
    await freeAccount(capped, { id: 8041, login: "capv1", email: "capv1@example.com" });
    capped.directory().ctx.storage.sql.exec("INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, 0, 1) ON CONFLICT(week_start) DO UPDATE SET usd = excluded.usd", weekStart(capped.clock.now), 500);
    const full = await capped.request("GET", "/v1/plans");
    assert.equal(full.status, 200);
    const fullBody = (await full.json()) as Record<string, any>;
    assert.equal(fullBody.freePlan.available, false);
    assert.equal(fullBody.freePlan.capacityFull, true);
  });

  it("keeps a sign-up link's campaign on a Free account and counts its steps (ENG-477)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const campaign = { source: "blog", medium: "post", campaign: "claude-code-deepseek-setup", ref: "" };
    const tagged = await github(service, { id: 8050, login: "tagged", email: "tagged@example.com" }, "/signin", { campaign });
    assert.equal(tagged.status, 200, await tagged.clone().text());
    assert.equal(((await tagged.json()) as any).created, true);
    // The sign-up week's top source is the link's, not unknown (the admin sign-in the read needs is
    // the week's one other person).
    const week = "2026-11-23"; // the Monday of NOW
    const first = await metrics(service, week, "2026-11-29");
    assert.equal(first.signupFirst.length, 1);
    assert.equal(first.signupFirst[0].signupWeek, week);
    assert.deepEqual(first.signupFirst[0].source[0], { source: "blog", people: 1 });
    assert.deepEqual(first.signupFirst[0].campaign[0], { campaign: "claude-code-deepseek-setup", people: 1 });
    // The campaign's own counters: a sign-in and a new account.
    const rows = await service.directory().campaignRows();
    const counted = (step: string) => rows.filter((row: any) => row.campaign === "claude-code-deepseek-setup" && row.step === step).reduce((n: number, row: any) => n + row.n, 0);
    assert.equal(counted("signed_in"), 1);
    assert.equal(counted("signed_up"), 1);
    // A second account with no campaign still signs in and stays unknown.
    const direct = await github(service, { id: 8051, login: "direct", email: "direct@example.com" });
    assert.equal(direct.status, 200, await direct.clone().text());
    assert.equal(((await direct.json()) as any).created, true);
    const second = await metrics(service, week, "2026-11-29");
    assert.equal(second.signupFirst[0].signedUp, 2);
    assert.deepEqual(second.signupFirst[0].source, [{ source: "blog", people: 1 }, { source: "unknown", people: 1 }]);
    // A malformed campaign never fails the sign-in.
    const junk = await github(service, { id: 8052, login: "junk", email: "junk@example.com" }, "/signin", { campaign: "Not A Tag!" });
    assert.equal(junk.status, 200, await junk.clone().text());
    // A sign-up with no utm tags still gets a plain first-touch source.
    const plain = await github(service, { id: 8053, login: "plain", email: "plain@example.com" }, "/signin", { source: "direct" });
    assert.equal(plain.status, 200, await plain.clone().text());
    assert.equal(((await plain.json()) as any).created, true);
    const third = await metrics(service, week, "2026-11-29");
    assert.ok(third.signupFirst[0].source.some((row: any) => row.source === "direct" && row.people === 1));
    // A source that isn't a plain tag is simply no source, and never fails the sign-in.
    const badSource = await github(service, { id: 8054, login: "badsource", email: "badsource@example.com" }, "/signin", { source: "Not A Tag!" });
    assert.equal(badSource.status, 200, await badSource.clone().text());
    // ENG-941: the admin endpoints expose the same sign-up source, read-only.
    const cookie = await adminCookie(service);
    const listedResponse = await service.request("GET", "/admin/people", { headers: { cookie } });
    assert.equal(listedResponse.status, 200, await listedResponse.clone().text());
    const listed = (await listedResponse.json()) as { people: Array<Record<string, any>> };
    const blogRows = listed.people.filter((p) => p.signupSource === "blog");
    assert.equal(blogRows.length, 1);
    const blogRow = blogRows[0];
    assert.ok(blogRow, JSON.stringify(listed.people));
    assert.equal(blogRow.signupCampaign, "claude-code-deepseek-setup");
    const plainRow = listed.people.find((p) => p.contact?.address === "plain@example.com");
    assert.ok(plainRow, JSON.stringify(listed.people));
    assert.equal(plainRow.signupSource, "direct");
    assert.equal(plainRow.signupCampaign, null);
    const detailResponse = await service.request("GET", `/admin/people/${blogRow.githubId}`, { headers: { cookie } });
    assert.equal(detailResponse.status, 200, await detailResponse.clone().text());
    const detail = (await detailResponse.json()) as Record<string, any>;
    assert.equal(detail.signupSource, "blog");
    assert.equal(detail.signupCampaign, "claude-code-deepseek-setup");
  });

  it("stores the GitHub signals read at the Free web sign-in gate on the people row (ENG-955)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    await freeAccount(service, { id: 8070, login: "signals", email: "signals@example.com", createdAt: "2024-01-01T00:00:00Z", publicRepos: 4, followers: 7, contributions: 30, restrictedContributions: 5, activeWeeks: 12, outsideCommits: 2, social: 9 });
    const cookie = await adminCookie(service);
    const listedResponse = await service.request("GET", "/admin/people", { headers: { cookie } });
    assert.equal(listedResponse.status, 200, await listedResponse.clone().text());
    const listed = (await listedResponse.json()) as { people: Array<Record<string, any>> };
    const row = listed.people.find((p) => p.contact?.address === "signals@example.com");
    assert.ok(row, JSON.stringify(listed.people));
    const now = service.clock.now;
    const dayMs = 86_400_000;
    assert.equal(row.signals.accountAgeDays, Math.floor((now - Date.parse("2024-01-01T00:00:00Z")) / dayMs));
    assert.equal(row.signals.publicRepos, 4);
    assert.equal(row.signals.followers, 7);
    assert.equal(row.signals.contributions, 30);
    assert.equal(row.signals.restrictedContributions, 5);
    assert.equal(row.signals.githubCreatedDay, "2024-01-01");
    assert.equal(row.signals.activeWeeks, 12);
    assert.equal(row.signals.outsideContributions, 2);
    assert.equal(row.signals.social, 9);
    assert.equal(row.signals.oldestRepoCreatedAt, new Date("2024-01-01T00:00:00Z").toISOString());
    assert.equal(row.signals.checkedAt, new Date(now).toISOString());
  });
});

  it("gives every account's plan and this week's real tokens for the stats feed (ENG-477)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    // A Free account is made on dl.new (no GitHub number): its login is its account id.
    const created = await freeAccount(service, { id: 8060, login: "statsfree", email: "statsfree@example.com" });
    const login = created.body.account.accountId as string;
    const cookie = await adminCookie(service);
    const response = await service.request("GET", "/admin/people/plan-week", { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { people: Array<{ githubId: number; login: string; plan: string; realTokens: number; requests: number; capped: boolean }>; total: number };
    const row = body.people.find((person) => person.login === login);
    assert.ok(row, JSON.stringify(body.people));
    assert.equal(row!.plan, "free");
    assert.equal(row!.realTokens, 0);
    assert.equal(row!.capped, false);
    assert.equal(row!.login, login);
    // Admins only: no session cookie, no read.
    assert.equal((await service.request("GET", "/admin/people/plan-week")).status, 401);
  });

describe("the Free plan: the old free tier's accounts at freeEndsAt", () => {
  const ENDS = Date.UTC(2026, 11, 4);
  const legacy = { FREE_ENDS_AT: new Date(ENDS).toISOString() };

  async function legacyWorld(vars: Record<string, string> = {}) {
    const service = await world({ ...legacy, ...vars });
    const users = { full: { id: 9001, login: "fulllevel" }, starter: { id: 9002, login: "starterlevel", createdAt: "2026-06-01T00:00:00Z", publicRepos: 0, contributions: 10, social: 0 } as any, paying: { id: 9004, login: "paying" } };
    for (const user of Object.values(users)) await service.signIn(user);
    const blocked = (await service.signIn({ id: 9003, login: "blocked" })).access_token;
    await service.account(9004).applySubscription({ subscriptionId: "sub_9004", state: "active", periodEnd: ENDS + 60 * 86_400_000, eventAt: 1 });
    assert.equal(await service.account(9004).setPlanTier("starter"), true);
    assert.equal((await service.request("POST", "/admin/people/9003/block", { headers: { cookie: await adminCookie(service) } })).status, 200);
    // Past freeEndsAt: fresh access tokens (they expire).
    const at = async (now: number) => {
      service.clock.now = now;
      return { full: (await service.signIn(users.full)).access_token, starter: (await service.signIn(users.starter)).access_token, paying: (await service.signIn(users.paying)).access_token };
    };
    return { service, blocked, at };
  }

  it("with the switch on, become Free accounts instead of being cut off: any level, the week's cap, DeepSeek only, 80%/100% prompts", async () => {
    const { service, blocked, at } = await legacyWorld(SMALL);
    await setConfig(service, { freePlan: "on" });
    // Before freeEndsAt they keep the old free tier as it was.
    assert.equal((await service.account(9001).planState(service.clock.now, [MODEL])).freePlan, false);
    const { full, starter, paying } = await at(ENDS + 60_000);

    const kimi = await chat(service, full, KIMI);
    assert.equal(kimi.status, 200, await kimi.clone().text());
    // ENG-1136: both notices are in x-dl-notice only; the answer is the provider's own.
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /isn't on the Free plan\. Now using DeepSeek V4\.1 Flash 1214\. Free plan: \d+% of this week used \(.* real tokens, 95% cached\), ~[\d.]+(K|M|B)? left until Mon 00:00 UTC\./);
    assert.equal(await content(kimi), "hi");
    const second = await chat(service, full);
    assert.equal(second.status, 200);
    assert.doesNotMatch(second.headers.get("x-dl-notice") ?? "", /Free plan: \d+% of this week used/);
    const third = await chat(service, full);
    assert.equal(third.status, 402);
    const error = ((await third.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    // This week's cache share is below the mix, so the offer is the plans page: no plan token figure.
    assert.equal(error.upgrade.line, "See the plans: https://dl.new/pricing");
    assert.equal(error.upgrade.url, "https://dl.new/pricing");
    assert.equal((await service.account(9001).planState(service.clock.now, [MODEL])).freePlan, true);

    // A Starter-level account with no free tokens gets the Free plan too, not below_bar.
    assert.equal((await chat(service, starter)).status, 200);
    // Blocked stays blocked; paying and admins as before.
    const refused = await chat(service, blocked);
    assert.notEqual(refused.status, 200);
    assert.notEqual(((await refused.json()) as any).error?.code, "free_plan_limit");
    assert.equal(await service.account(9003).freePlan(), false);
    assert.equal((await chat(service, paying)).status, 200);
    assert.equal(await service.account(9004).freePlan(), false);
    const owner = await admin(service);
    for (let i = 0; i < 3; i++) assert.equal((await chat(service, owner)).status, 200, "admins have no Free cap");
    assert.equal(await service.account(ADMIN_ID).freePlan(), false);
  });

  it("with the switch off, are cut off at freeEndsAt as before", async () => {
    const { service, at } = await legacyWorld();
    const { full } = await at(ENDS + 60_000);
    const refused = await chat(service, full);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_required");
    assert.equal(await service.account(9001).freePlan(), false);
  });
});


describe("the Free plan: the weekly pool exposed for ENG-980", () => {
  const DAY_MS = 86_400_000;
  const HOUR_MS = 3_600_000;
  const POOL_NOW = Date.UTC(2026, 11, 20, 15, 0); // Sunday 20 Dec 2026 15:00 UTC
  const POOL_WEEK_START = weekStart(POOL_NOW);
  const POOL_RESETS = POOL_WEEK_START + WEEK;
  const poolBase = { now: POOL_NOW, weekStart: POOL_WEEK_START, resetsAt: POOL_RESETS, usd: 0, capUsd: 150, counted: 0, requests: 0, burn24hUsd: 0, enabled: true };

  it("shows spent, cap, share used, counted tokens, requests, the 24h burn and the projected fill time", () => {
    // Sunday 20 Dec 15:00 UTC, $30 left at the last 24 hours' $30/day: 24h later (Mon 15:00) is
    // after the Monday 00:00 reset, so the week ends first and nothing is projected.
    assert.equal(freePlanPoolView({ ...poolBase, usd: 120, burn24hUsd: 30 }).projectedFullAt, null);
    // A $120/day burn at $120 spent and $30 left fills in 6 hours: Sun 20 Dec 21:00 UTC, before the
    // Monday 00:00 reset.
    const pool = freePlanPoolView({ ...poolBase, usd: 120, counted: 3000, requests: 7, burn24hUsd: 120 });
    assert.deepEqual(pool, {
      enabled: true,
      weekStart: "2026-12-14T00:00:00.000Z",
      resetsAt: "2026-12-21T00:00:00.000Z",
      spentUsd: 120,
      capUsd: 150,
      remainingUsd: 30,
      shareUsed: 0.8,
      full: false,
      countedTokens: 3000,
      requests: 7,
      burn24hUsd: 120,
      projectedFullAt: new Date(POOL_NOW + (30 / 120) * DAY_MS).toISOString(),
    });
  });

  it("projects full only when the burn can exhaust the rest before the Monday reset", () => {
    // A zero burn cannot exhaust it: no projection.
    assert.equal(freePlanPoolView({ ...poolBase, usd: 100, burn24hUsd: 0 }).projectedFullAt, null);
    // Already full: no projection, full true, remaining 0.
    const full = freePlanPoolView({ ...poolBase, usd: 150, burn24hUsd: 50 });
    assert.equal(full.full, true);
    assert.equal(full.shareUsed, 1);
    assert.equal(full.remainingUsd, 0);
    assert.equal(full.projectedFullAt, null);
    // Overshot by the last request: share above 1, remaining 0, still full.
    const over = freePlanPoolView({ ...poolBase, usd: 160, burn24hUsd: 0 });
    assert.equal(over.shareUsed, Math.round((160 / 150) * 1e6) / 1e6);
    assert.equal(over.full, true);
    assert.equal(over.remainingUsd, 0);
    // $140 of $150 left on Sunday evening at $1 a day: the week resets first, so null.
    assert.equal(freePlanPoolView({ ...poolBase, now: POOL_WEEK_START + 6 * DAY_MS, usd: 10, burn24hUsd: 1 }).projectedFullAt, null);
    // A cap of 0 is already full; it never divides by zero.
    const zero = freePlanPoolView({ ...poolBase, capUsd: 0, usd: 0, burn24hUsd: 5 });
    assert.equal(zero.full, true);
    assert.equal(zero.shareUsed, 1);
    assert.equal(zero.projectedFullAt, null);
    // With the switch off the numbers are unchanged; only enabled says so.
    assert.equal(freePlanPoolView({ ...poolBase, enabled: false, usd: 10 }).enabled, false);
  });

  it("formats the 80% and full owner alerts", () => {
    // 80% with a fill-time forecast: at this rate the pool fills Sun 20 Dec 21:00 UTC.
    const at80 = freePlanPoolAlert(120, 150, 0.8, "2026-12-20T21:00:00.000Z");
    assert.equal(at80.subject, "dl free tier: 80% of the $150 Free plan weekly pool used");
    assert.equal(at80.text, "dl free tier: the Free plan's weekly pool is at $120 of the $150 cap (80%). At this rate the pool fills Sun 20 Dec 21:00 UTC. New Free sign-ups stop at sign-in if it fills; decide whether to raise the budget. Resets Mon 00:00 UTC.");
    // 80% with no forecast (burn 0 or the projection lands after the reset).
    const noFill = freePlanPoolAlert(120, 150, 0.8, null);
    assert.equal(noFill.text, "dl free tier: the Free plan's weekly pool is at $120 of the $150 cap (80%). Not projected to fill before the Mon 00:00 UTC reset. New Free sign-ups stop at sign-in if it fills; decide whether to raise the budget.");
    // Full: the decision point, no forecast.
    const atFull = freePlanPoolAlert(151, 150, 1);
    assert.equal(atFull.subject, "dl free tier: 100% of the $150 Free plan weekly pool used");
    assert.equal(atFull.text, "dl free tier: the Free plan's weekly pool is at $151 of the $150 cap (100%). The pool is full: new Free sign-ups stop at sign-in; decide whether to raise the budget. Resets Mon 00:00 UTC.");
  });

  /** One Free-plan request's spend as recordRequest writes it (a direct Directory call, no chat). */
  async function recordPoolSpend(service: Service, usd: number, at = service.clock.now, chargedTokens = 1000): Promise<Alert[]> {
    const policy = policyOf(readFreeConfig(service.env as unknown as Record<string, unknown>));
    return service.directory().recordRequest(
      { githubId: 9000, isAdmin: false, at, model: MODEL, promptTokens: 10, completionTokens: 10, cachedTokens: 0, chargedTokens, costUsd: usd, creditUsd: usd, upstream: "openrelay", status: "ok", latencyMs: 1, freePlan: true },
      policy,
    );
  }
  const poolAlerts = (alerts: readonly Alert[]) => alerts.filter((alert) => alert.text.includes("Free plan's weekly pool"));

  it("shows freePlanPool on GET /admin/spend: this week's spend, cap, share, counted tokens, requests and 24h burn", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150" });
    await setConfig(service, { freePlan: "on" });
    await recordPoolSpend(service, 60, service.clock.now, 1000);
    // 25 hours earlier: counts in the week, not in the last 24 hours' burn.
    await recordPoolSpend(service, 10, service.clock.now - 25 * HOUR_MS, 500);
    const body = (await (await service.request("GET", "/admin/spend", { headers: { cookie: await adminCookie(service) } })).json()) as { freePlanPool: Record<string, unknown> };
    const now = service.clock.now;
    assert.deepEqual(body.freePlanPool, {
      enabled: true,
      weekStart: new Date(weekStart(now)).toISOString(),
      resetsAt: new Date(weekStart(now) + WEEK).toISOString(),
      spentUsd: 70,
      capUsd: 150,
      remainingUsd: 80,
      shareUsed: Math.round((70 / 150) * 1e6) / 1e6,
      full: false,
      countedTokens: 1500,
      requests: 2,
      burn24hUsd: 60,
      // $80 left at $60/day: from Thu 09:00 UTC to Fri 20:00 UTC on 27 Nov, before Monday's reset.
      projectedFullAt: new Date(now + (80 / 60) * DAY_MS).toISOString(),
      // ENG-1148: the daily series, oldest first; the 25-hour-old $10 is yesterday's (UTC).
      daily: [
        { date: new Date(now - DAY_MS).toISOString().slice(0, 10), usd: 10, countedTokens: 500, requests: 1 },
        { date: new Date(now).toISOString().slice(0, 10), usd: 60, countedTokens: 1000, requests: 1 },
      ],
    });
  });

  it("keeps the Free pool's daily dollars after the 48-hour hourly buckets are pruned (ENG-1148)", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150" });
    await setConfig(service, { freePlan: "on" });
    const t0 = service.clock.now;
    await recordPoolSpend(service, 1.5, t0, 100);
    await recordPoolSpend(service, 2.25, t0 + 3_600_000, 200);
    // Three days later: the hourly buckets (48h) are long gone, the day row stays.
    service.clock.now = t0 + 3 * DAY_MS;
    const pool = async () => ((await (await service.request("GET", "/admin/spend", { headers: { cookie: await adminCookie(service) } })).json()) as { freePlanPool: { daily: Array<{ date: string; usd: number; countedTokens: number; requests: number }> } }).freePlanPool;
    const view = await pool();
    const day = new Date(t0).toISOString().slice(0, 10);
    const row = view.daily.find((d) => d.date === day);
    assert.deepEqual(row, { date: day, usd: 3.75, countedTokens: 300, requests: 2 });
    // The same series on GET /v1/admin/metrics, for the days the range covers.
    const metrics = (await (await service.request("GET", `/v1/admin/metrics?from=${new Date(t0).toISOString()}&to=${new Date(service.clock.now).toISOString()}`, { headers: { cookie: await adminCookie(service) } })).json()) as { freePlanDaily: Array<{ date: string; usd: number; countedTokens: number; requests: number }>; costBasis: string };
    assert.deepEqual(metrics.freePlanDaily, [{ date: day, usd: 3.75, countedTokens: 300, requests: 2 }]);
    assert.equal(metrics.costBasis, "allowance");
    // A range before the spend returns no rows (not zeros).
    const earlier = (await (await service.request("GET", `/v1/admin/metrics?from=${new Date(t0 - 5 * DAY_MS).toISOString()}&to=${new Date(t0 - DAY_MS).toISOString()}`, { headers: { cookie: await adminCookie(service) } })).json()) as { freePlanDaily: unknown[] };
    assert.deepEqual(earlier.freePlanDaily, []);
    // Mid-day range: exactly the UTC days `from`..`to` cover, first day included.
    const fromMid = (dayStart: number) => new Date(dayStart + 12 * 3_600_000).toISOString();
    const mid = async (fromDayStart: number, toDayStart: number) =>
      ((await (await service.request("GET", `/v1/admin/metrics?from=${fromMid(fromDayStart)}&to=${fromMid(toDayStart)}`, { headers: { cookie: await adminCookie(service) } })).json()) as { freePlanDaily: Array<{ date: string }> }).freePlanDaily;
    // The day with spend is the first of a 3-day range: it is returned (not dropped).
    const three = await mid(t0, t0 + 2 * DAY_MS);
    assert.deepEqual(three, [{ date: day, usd: 3.75, countedTokens: 300, requests: 2 }]);
    // The day before it: empty.
    assert.deepEqual(await mid(t0 - 2 * DAY_MS, t0 - DAY_MS), []);
    // The day after it (a 2-day range starting the day after the spend): empty, not pulled forward.
    assert.deepEqual(await mid(t0 + DAY_MS, t0 + 2 * DAY_MS), []);
    // `from` mid-way through the spend day (12:00 UTC): the day is covered and returned.
    assert.deepEqual(await mid(t0, t0), [{ date: day, usd: 3.75, countedTokens: 300, requests: 2 }]);
  });

  it("alerts the owner once per threshold per week at 80% and at full (100%) of the Free pool", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150" });
    await setConfig(service, { freePlan: "on" });
    // $74 of $150 (49.3%): nothing yet.
    assert.deepEqual(poolAlerts(await recordPoolSpend(service, 74)), []);
    // $46 more is $120 = 80%: one alert, once.
    const at80 = poolAlerts(await recordPoolSpend(service, 46));
    assert.equal(at80.length, 1);
    assert.equal(at80[0]!.subject, "dl free tier: 80% of the $150 Free plan weekly pool used");
    assert.equal(at80[0]!.text, "dl free tier: the Free plan's weekly pool is at $120 of the $150 cap (80%). At this rate the pool fills Thu 26 Nov 15:00 UTC. New Free sign-ups stop at sign-in if it fills; decide whether to raise the budget. Resets Mon 00:00 UTC.");
    // Past 80% but not full: no repeat.
    assert.deepEqual(poolAlerts(await recordPoolSpend(service, 5)), []);
    // $25 more is $150 = 100%: the full alert, once.
    const full = poolAlerts(await recordPoolSpend(service, 25));
    assert.equal(full.length, 1);
    assert.equal(full[0]!.subject, "dl free tier: 100% of the $150 Free plan weekly pool used");
    assert.equal(full[0]!.text, "dl free tier: the Free plan's weekly pool is at $150 of the $150 cap (100%). The pool is full: new Free sign-ups stop at sign-in; decide whether to raise the budget. Resets Mon 00:00 UTC.");
    // Over the cap: no repeat.
    assert.deepEqual(poolAlerts(await recordPoolSpend(service, 10)), []);
    // Keys are the week's start and the threshold, like the other spend alerts.
    const db = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>> } } } }).state.db;
    const week = weekStart(service.clock.now);
    assert.deepEqual(db.prepare("SELECT key FROM alerts_sent WHERE key LIKE 'free-pool:%' ORDER BY key").all().map((row) => row.key), [`free-pool:${week}:0.8`, `free-pool:${week}:1`]);
    // A new week re-arms both thresholds; a jump straight to full sends one message (crossed marks both).
    service.clock.now += WEEK;
    assert.deepEqual(poolAlerts(await recordPoolSpend(service, 20)), []);
    const jump = poolAlerts(await recordPoolSpend(service, 140));
    assert.equal(jump.length, 1);
    assert.equal(jump[0]!.subject, "dl free tier: 100% of the $150 Free plan weekly pool used");
    const nextWeek = weekStart(service.clock.now);
    assert.deepEqual(db.prepare("SELECT key FROM alerts_sent WHERE key LIKE 'free-pool:%' ORDER BY key").all().map((row) => row.key), [
      `free-pool:${week}:0.8`,
      `free-pool:${week}:1`,
      `free-pool:${nextWeek}:0.8`,
      `free-pool:${nextWeek}:1`,
    ]);
  });

  it("sends the 80% and full owner alerts through the alert channel on real Free chat requests", async () => {
    // ENG-984: an existing Free account is never refused for pool reasons (free-pool-reserve.test.ts),
    // so the week's spend is seeded to just under each threshold and the chat request's settle
    // crosses it. The pool alerts come through recordRequest's return on settle, delivered by the
    // chat path like the spend alerts.
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150", ALERT_WEBHOOK_URL: "https://alerts.test/hook" });
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8091, login: "poolhook", email: "poolhook@example.com" });
    const poolAlerts = (text: string) => text.includes("Free plan's weekly pool");
    const sent = () => service.calls.webhooks.map((hook) => String(hook.body.text)).filter(poolAlerts);
    const sql = service.directory().ctx.storage.sql;
    const week = weekStart(service.clock.now);
    // $40/day burn in the last 24 hours: $30 left fills in 18 hours, before Monday's reset.
    sql.exec("INSERT INTO free_plan_spend_hourly (hour, usd) VALUES (?, ?) ON CONFLICT(hour) DO UPDATE SET usd = excluded.usd", Math.floor(service.clock.now / 3_600_000), 40);
    sql.exec("INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, 0, 1) ON CONFLICT(week_start) DO UPDATE SET usd = excluded.usd", week, 120);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    let emails = sent();
    assert.equal(emails.length, 1, emails.join("\n"));
    assert.match(emails[0]!, /^dl free tier: the Free plan's weekly pool is at \$[\d.]+ of the \$[\d.]+ cap \(80%\)\. At this rate the pool fills [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d{2}:\d{2} UTC\. New Free sign-ups stop at sign-in if it fills; decide whether to raise the budget\. Resets Mon 00:00 UTC\.$/);
    // Spent past the cap: the next chat request is still served (ENG-984) and the pool sends 100%.
    sql.exec("UPDATE free_plan_spend SET usd = ? WHERE week_start = ?", 150.5, week);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    emails = sent();
    assert.equal(emails.length, 2, emails.join("\n"));
    assert.match(emails[1]!, /^dl free tier: the Free plan's weekly pool is at \$[\d.]+ of the \$[\d.]+ cap \(100%\)\. The pool is full: new Free sign-ups stop at sign-in; decide whether to raise the budget\. Resets Mon 00:00 UTC\.$/);
    // Past the cap: the next Free request is still served and the pool sends nothing more.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal(sent().length, 2, sent().join("\n"));
  });

  it("also posts each pool alert to #product-eng with Ash's mention, once per threshold per week", async () => {
    const PRODUCT = "https://hooks.slack.com/services/product-eng";
    const ALERTS = "https://alerts.test/hook";
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150", PRODUCT_ENG_WEBHOOK_URL: PRODUCT, ALERT_WEBHOOK_URL: ALERTS });
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8092, login: "pooleng", email: "pooleng@example.com" });
    const texts = (url: string) => service.calls.webhooks.filter((hook) => hook.url === url).map((hook) => String(hook.body.text));
    const sql = service.directory().ctx.storage.sql;
    const week = weekStart(service.clock.now);
    sql.exec("INSERT INTO free_plan_spend_hourly (hour, usd) VALUES (?, ?) ON CONFLICT(hour) DO UPDATE SET usd = excluded.usd", Math.floor(service.clock.now / 3_600_000), 40);
    sql.exec("INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, 0, 1) ON CONFLICT(week_start) DO UPDATE SET usd = excluded.usd", week, 120);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const first = texts(PRODUCT);
    assert.equal(first.length, 1, first.join("\n"));
    assert.ok(first[0]!.startsWith(`${PRODUCT_ENG_OWNER_MENTION} dl free tier: 80% of the $150 Free plan weekly pool used\n`));
    assert.match(first[0]!, /New Free sign-ups stop at sign-in if it fills; decide whether to raise the budget\./);
    // The owner alert channel still gets the same alert (minus the mention). The deliver() post
    // lands right after the response's background task, so wait for it; the #product-eng post
    // carries the same text underneath the mention.
    let owner: string[] = [];
    for (let i = 0; i < 50 && owner.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      owner = texts(ALERTS);
    }
    assert.equal(owner.length, 1, "owner alert webhook still gets it");
    // deliver() posts the alert text alone to ALERT_WEBHOOK_URL; #product-eng gets the mention,
    // the subject and the same text underneath.
    assert.equal(owner[0], first[0]!.split("\n").slice(1).join("\n"));
    // Spent past the cap: the next chat request is still served (ENG-984) and the pool sends one
    // more #product-eng post for 100%, then nothing more.
    sql.exec("UPDATE free_plan_spend SET usd = ? WHERE week_start = ?", 150.5, week);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const second = texts(PRODUCT);
    assert.equal(second.length, 2, second.join("\n"));
    assert.match(second[1]!, /^<@U0CM8BFKG85> dl free tier: 100% of the \$150 Free plan weekly pool used\ndl free tier: the Free plan's weekly pool is at \$[\d.]+ of the \$[\d.]+ cap \(100%\)\. The pool is full: new Free sign-ups stop at sign-in; decide whether to raise the budget\./);
    // The third request is still served and posts nothing more.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal(texts(PRODUCT).length, 2, texts(PRODUCT).join("\n"));
  });

  it("clips the 24h burn at the Monday week start: Monday 00:30 UTC ignores Sunday's buckets", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150" });
    await setConfig(service, { freePlan: "on" });
    // Monday 21 Dec 2026 00:30 UTC: the week started 30 minutes ago.
    const monday = Date.UTC(2026, 11, 21, 0, 30);
    service.clock.now = monday;
    await recordPoolSpend(service, 40, Date.UTC(2026, 11, 20, 23, 0), 1000); // Sun 23:00 UTC, last week
    await recordPoolSpend(service, 10, Date.UTC(2026, 11, 21, 0, 10), 1000); // Mon 00:10 UTC, this week
    const pool = async () => ((await (await service.request("GET", "/admin/spend", { headers: { cookie: await adminCookie(service) } })).json()) as { freePlanPool: { spentUsd: number; burn24hUsd: number; projectedFullAt: string | null; daily: unknown[] } }).freePlanPool;
    let view = await pool();
    assert.equal(view.spentUsd, 10);
    assert.equal(view.burn24hUsd, 10, "Sunday's $40 from the previous week does not count in Monday's burn");
    // ENG-1148: the daily series keeps Sunday's $40 (last week) beside Monday's $10.
    assert.deepEqual((view as unknown as { daily: unknown[] }).daily, [
      { date: "2026-12-20", usd: 40, countedTokens: 1000, requests: 1 },
      { date: "2026-12-21", usd: 10, countedTokens: 1000, requests: 1 },
    ]);
    // $140 left at $10/day fills in 14 days, after the Monday reset: no projection.
    assert.equal(view.projectedFullAt, null);
    // Crossing 80% ($130): the alert's forecast uses the clipped burn ($130/day), not $170/day.
    const at80 = poolAlerts(await recordPoolSpend(service, 120, monday, 1000));
    assert.equal(at80.length, 1);
    assert.equal(at80[0]!.text, "dl free tier: the Free plan's weekly pool is at $130 of the $150 cap (80%). At this rate the pool fills Mon 21 Dec 04:11 UTC. New Free sign-ups stop at sign-in if it fills; decide whether to raise the budget. Resets Mon 00:00 UTC.");
    view = await pool();
    assert.equal(view.burn24hUsd, 130);
  });

  it("counts free_capacity_full refusals by day on GET /admin/funnel/free-capacity-full", async () => {
    // ENG-984: the request path no longer refuses an existing Free account for pool reasons, so a
    // week spent past its cap produces no free_capacity_full limit_hit rows: the chat is served
    // and the funnel shows zeros for the day. (The day math is unit-tested in funnel-events.test.ts.)
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "150" });
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8090, login: "capday", email: "capday@example.com" });
    service.directory().ctx.storage.sql.exec("INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, 0, 1) ON CONFLICT(week_start) DO UPDATE SET usd = excluded.usd", weekStart(service.clock.now), 500);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const today = new Date(service.clock.now).toISOString().slice(0, 10);
    const read = async () => (await (await service.request("GET", "/admin/funnel/free-capacity-full?days=3", { headers: { cookie: await adminCookie(service) } })).json()) as { days: number; byDay: Array<{ day: string; refusals: number; accounts: number }> };
    let body = await read();
    assert.equal(body.days, 3);
    assert.equal(body.byDay.length, 3);
    assert.deepEqual(body.byDay[2], { day: today, refusals: 0, accounts: 0 });
    assert.deepEqual(body.byDay[0], { day: new Date(service.clock.now - 2 * DAY_MS).toISOString().slice(0, 10), refusals: 0, accounts: 0 });
    // The next UTC day: still served, no refusals recorded.
    service.clock.now += DAY_MS;
    assert.equal((await chat(service, key)).status, 200);
    body = await read();
    const tomorrow = new Date(service.clock.now).toISOString().slice(0, 10);
    assert.deepEqual(body.byDay[2], { day: tomorrow, refusals: 0, accounts: 0 });
    assert.deepEqual(body.byDay[1], { day: today, refusals: 0, accounts: 0 });
    // days is validated 1 to 90.
    assert.equal((await service.request("GET", "/admin/funnel/free-capacity-full?days=0", { headers: { cookie: await adminCookie(service) } })).status, 400);
    assert.equal((await service.request("GET", "/admin/funnel/free-capacity-full", { headers: { cookie: await adminCookie(service) } })).status, 200);
  });
});
