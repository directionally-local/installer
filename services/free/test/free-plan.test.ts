import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createInvite, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, lastCode, PAGE_STATE, PAID_VARS } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { capacityFull, countedPerReal, freeCapacityFullMessage, FREE_PLAN_DEFAULTS, FREE_PLAN_PRICING_URL, freePlanCountedLimit, freePlanEmailValues, freePlanLimitMessage, freePlanLine, freePlanRealCeiling, freePlanRequestTooBigMessage, freePlanView, freePlanWarning, freePlanWeekUsedUp, oldEnough, ownCountedPerReal, starterLine } from "../src/free-plan.js";
import { renderUserEmail } from "../src/user-emails.js";
import { adminCookie } from "./admin-web.js";

/**
 * dl.new's Free plan (free-plan.ts): no card, GitHub only, DeepSeek V4.1 Flash only, a weekly cap
 * in real tokens (95.5% caching applied) enforced as counted, upgrade prompts at 80% and 100%, a
 * global weekly dollar cap, and one switch (`freePlan`, default "off") that leaves everything as
 * it was while off.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const WEEK = 7 * 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
// One request of luminalUsage(4000, 10, 3800) counts 200 x 1 + 3800 x 0.02 + 10 = 286. A 5,000
// real-token week (95.5% caching applied) is 321 counted: the 2nd request crosses 80%, the 3rd is refused.
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };
const STARTER = "Starter $7/mo, ~269M tokens/month (~62M/week) (95.5% caching applied)";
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

type GithubUser = { id: number; login: string; email?: string; createdAt?: string; publicRepos?: number };

async function github(service: Service, user: GithubUser, page = "/signin", extra: Record<string, unknown> = {}) {
  const fragment = await githubRoundTrip(service, user, `https://dl.new${page}`);
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra }, headers: DL });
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
      referralRewardMax: 10,
    });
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
  });

  it("translates the counted cap at the user's own caching, the floor is the larger of the two (ENG-653)", () => {
    assert.ok(Math.abs(countedPerReal(0.955, 0.02) - 0.0641) < 1e-12);
    assert.ok(Math.abs(countedPerReal(0.595, 0.02) - 0.4169) < 1e-12);
    // The user's own ratio is their measured counted over real (the ticket's is 748.5K / 1.77M).
    assert.ok(Math.abs((ownCountedPerReal({ counted: 748_500, realUsed: 1_767_000, cachedShare: 0.595, cachedTokenWeight: 0.02 }) ?? 0) - 748_500 / 1_767_000) < 1e-12);
    // A low-cache week is held up by the 10M floor, not the ~1.5M the counted cap would give.
    assert.equal(freePlanRealCeiling({ counted: 748_500, realUsed: 1_767_000, cachedShare: 0.595, realLimit: 10_000_000, countedLimit: 641_000, cachedTokenWeight: 0.02 }), 10_000_000);
    // At the plan mix the two agree: the full 10M.
    assert.equal(freePlanRealCeiling({ counted: 641_000, realUsed: 10_000_000, cachedShare: 0.955, realLimit: 10_000_000, countedLimit: 641_000, cachedTokenWeight: 0.02 }), 10_000_000);
    // A high-cache week runs past the floor to the counted cap, so nobody loses allowance.
    assert.ok(freePlanRealCeiling({ counted: 641_000, realUsed: 16_000_000, cachedShare: 0.989, realLimit: 10_000_000, countedLimit: 641_000, cachedTokenWeight: 0.02 }) > 15_000_000);
    // No meter row reads the floor.
    assert.equal(freePlanRealCeiling({ counted: 0, realUsed: 0, cachedShare: null, realLimit: 10_000_000, countedLimit: 641_000, cachedTokenWeight: 0.02 }), 10_000_000);
    // The week ends only at the counted cap AND the floor.
    assert.equal(freePlanWeekUsedUp({ counted: 641_000, countedLimit: 641_000, realUsed: 9_999_999, realLimit: 10_000_000 }), false);
    assert.equal(freePlanWeekUsedUp({ counted: 641_000, countedLimit: 641_000, realUsed: 10_000_000, realLimit: 10_000_000 }), true);
  });

  it("says exactly what the owner wrote, with dl.new and the cheapest plan on every upgrade prompt", () => {
    assert.equal(starterLine(config), STARTER);
    assert.equal(freePlanLine(config), "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub.");
    // ENG-653: the 10M floor is what ends a low-cache week, so the ticket's case is the short form:
    // their own real tokens and cache share, no cache clause that would promise a 1.5M cap, and no
    // paid plan quoted (a plan's own figure is never put in front of a below-mix cache share).
    const lowCache = freePlanLimitMessage({ counted: 4_236_000, limit: 641_000, realLimit: 10_000_000, realUsed: 10_000_000, cachedShare: 0.595, config });
    assert.equal(lowCache, "Your Free week is used up: 10M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC.");
    assert.ok(!lowCache.includes("10M of"), "never the plan-mix '10M of 10M'");
    // A high-cache week reads sensibly, with no cache clause, no plan-mix figure and no offer.
    const highCache = freePlanLimitMessage({ counted: 641_000, limit: 641_000, realLimit: 10_000_000, realUsed: 16_190_000, cachedShare: 0.98, config });
    assert.equal(highCache, "Your Free week is used up: 16.2M real tokens, 98% cached. Your week resets Mon 00:00 UTC.");
    // A missing meter row (realUsed 0) says the week is used up and points at the plans page: no
    // plan-mix "10M of 10M" sentence and no plan token figure.
    const message = freePlanLimitMessage({ counted: 641_000, limit: 641_000, realLimit: 10_000_000, config });
    assert.equal(message, `Your Free week is used up. Your week resets Mon 00:00 UTC. See the plans: ${FREE_PLAN_PRICING_URL}`);
    assert.ok(message.includes(FREE_PLAN_PRICING_URL), "the one CTA is in the fallback message");
    assert.ok(!/upgrade\?plan=plus/.test(message), "no Plus offer beside the Starter one");
    // The 80% notice: their own real tokens against the 10M floor their week now reaches, and no
    // paid plan after it.
    assert.equal(
      freePlanWarning({ counted: 3_390_000, limit: 641_000, realUsed: 8_000_000, cachedShare: 0.595, config }),
      "Free plan: 80% of this week used (8M of ~10M real tokens, 59.5% cached), ~2M left until Mon 00:00 UTC.",
    );
    assert.equal(freeCapacityFullMessage(config), `Free capacity is full this week. It opens again Mon 00:00 UTC. Starter is $7/mo: Upgrade at https://dl.new: ${STARTER}.`);
    // The emails carry the same own numbers: 80% says what the week runs out near and quotes no
    // plan; 100% is the exact 402 text, so the tool and the email agree.
    const values = { realUsed: "8M", cachePct: "59.5", ownCapReal: "10M", freeTokens: "10M", message: lowCache };
    const email80 = renderUserEmail("free_80", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values });
    assert.ok(email80.body.includes("you're at 80% of your free week: 8M real tokens, 59.5% cached."), email80.body);
    assert.ok(email80.body.includes("at that caching rate the week runs out near 10M real tokens. a 95.5%-cached week gets the full 10M."), email80.body);
    assert.doesNotMatch(email80.body, /a month for|\$\d+/, email80.body);
    const email100 = renderUserEmail("free_100", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values });
    assert.ok(email100.body.includes(lowCache), email100.body);
    // welcome_free is Sina's own copy now (ENG-89): the live allowance, no upgrade pitch, no kimi.
    const welcome = renderUserEmail("welcome_free", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: { tokens: "10M" } });
    assert.equal(welcome.subject, "welcome to dl");
    assert.ok(welcome.body.includes("you get 10M tokens a week (95.5% caching applied) and it resets every week."), welcome.body);
    assert.doesNotMatch(welcome.body, /kimi|Starter|upgrade/i, "the free copy pitches nothing and names no paid-model");

  });

  it("draws /usage's Free bar from the user's own real tokens and cache share, not the plan-mix used (ENG-490)", () => {
    // The ticket's case: 1.04M cached / 709K fresh / 18.7K out = 1.77M real, 748.5K counted, 59.5% cached.
    const lowMeters = { models: [{ model: MODEL, counted: 748_500, prompt: 1_749_000, cached: 1_040_000, output: 18_700, requests: 17, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const low = freePlanView({ on: true, counted: 748_500, config, meters: lowMeters, now: NOW });
    // ENG-653: the counted cap is hit but the week has not reached its 10M real floor, so it keeps
    // serving: the bar says warning, not used up, and meters 1.77M of the 10M it is promised.
    assert.equal(low.state, "warning");
    assert.equal(low.realUsed, 1_767_700);
    assert.ok(Math.abs((low.cachingShare ?? 0) - 1_040_000 / 1_749_000) < 1e-9);
    assert.equal(low.realCeiling, 10_000_000);
    assert.equal(low.percent, 17);
    assert.equal(low.line, "Free plan: 1.77M of ~10M real tokens this week, 59.5% cached. Resets Mon 00:00 UTC.");
    // ENG-490/ENG-653: below the plan mix the /usage upgrade line quotes no plan figure at all, so a
    // plan-mix 62M is never paired with a 9.4M their cache does not buy.
    assert.deepEqual(low.upgrade, { url: "https://dl.new", line: "See the plans: https://dl.new/pricing" });
    // A high-cache week reads the same way, and never the plan-mix "10M of 10M".
    const highMeters = { models: [{ model: MODEL, counted: 641_000, prompt: 9_900_000, cached: 9_700_000, output: 50_000, requests: 40, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const high = freePlanView({ on: true, counted: 641_000, config, meters: highMeters, now: NOW });
    assert.equal(high.realUsed, 9_950_000);
    assert.ok((high.cachingShare ?? 0) > 0.9);
    assert.ok(!high.line.includes("10M of"), high.line);
    assert.ok(high.line.startsWith("Free plan: 9.95M of ~10M real tokens this week"), high.line);
    assert.match(high.upgrade.line, /^Starter \$7\/mo gives ~\d+M real tokens\/week at your 9\d(\.\d)?% caching:/, high.upgrade.line);
    // No meter row: the own-usage fields read 0 / null (the bar leaves the cache share out) and the
    // upgrade line is just the plans page, with no share to quote a plan figure at.
    const empty = freePlanView({ on: true, counted: 1000, config, now: NOW });
    assert.equal(empty.realUsed, 0);
    assert.equal(empty.cachingShare, null);
    assert.deepEqual(empty.upgrade, { url: "https://dl.new", line: "See the plans: https://dl.new/pricing" });
  });

  it("quotes no paid plan below the plan mix, and the plan's own figure at or above it (ENG-653)", () => {
    // The ticket's ratio (748.5K counted per 1.77M real, 0.4236) at the 10M floor: Starter's 62M
    // buys ~9.4M at that rate, under the week, so no surface quotes a plan figure at all.
    const low = { counted: 4_236_000, limit: 641_000, realLimit: 10_000_000, realUsed: 10_000_000, cachedShare: 0.595 };
    assert.equal(freePlanLimitMessage({ ...low, config }), "Your Free week is used up: 10M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC.");
    assert.equal(
      freePlanRequestTooBigMessage({ counted: 4_109_000, limit: 641_000, realUsed: 9_700_000, realLimit: 10_000_000, cachedShare: 0.595 }),
      "Your Free week has ~300K real tokens left, 59.5% cached, less than this request needs. Your week resets Mon 00:00 UTC.",
    );
    const lowMeters = { models: [{ model: MODEL, counted: 4_236_000, prompt: 9_700_000, cached: 5_771_500, output: 300_000, requests: 17, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const view = freePlanView({ on: true, counted: 4_236_000, config, meters: lowMeters, now: NOW });
    assert.equal(view.state, "used_up");
    assert.equal(view.line, "Week resets Mon 00:00 UTC.");
    assert.equal(view.upgrade.line, "See the plans: https://dl.new/pricing");
    const values = freePlanEmailValues({ counted: 4_236_000, realUsed: 10_000_000, cachedShare: 0.595, config });
    assert.deepEqual(Object.keys(values).sort(), ["cachePct", "freeTokens", "message", "ownCapReal", "realUsed"]);
    const email = renderUserEmail("free_80", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values });
    assert.doesNotMatch(email.body, /a month for|\$\d+/, email.body);

    // At 96% cache (above the plan mix) Starter's own 62M clears the week, and its plan-mix figure
    // is quoted as it always was.
    const high = { counted: 641_000, limit: 641_000, realLimit: 10_000_000, realUsed: 10_000_000, cachedShare: 0.96 };
    assert.equal(freePlanLimitMessage({ ...high, config }), "Your Free week is used up: 10M real tokens, 96% cached. Your week resets Mon 00:00 UTC.");
    assert.equal(
      freePlanRequestTooBigMessage({ counted: 621_770, limit: 641_000, realUsed: 9_700_000, realLimit: 10_000_000, cachedShare: 0.96 }),
      "Your Free week has ~300K real tokens left, 96% cached, less than this request needs. Your week resets Mon 00:00 UTC.",
    );
    const highMeters = { models: [{ model: MODEL, counted: 641_000, prompt: 9_700_000, cached: 9_312_000, output: 300_000, requests: 17, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const highView = freePlanView({ on: true, counted: 641_000, config, meters: highMeters, now: NOW });
    assert.equal(highView.state, "used_up");
    assert.equal(highView.line, "Week resets Mon 00:00 UTC.");
    assert.equal(highView.upgrade.line, "Starter $7/mo gives ~62M real tokens/week at your 96% caching: https://dl.new/pricing");
    const highValues = freePlanEmailValues({ counted: 641_000, realUsed: 10_000_000, cachedShare: 0.96, config });
    assert.deepEqual(Object.keys(highValues).sort(), ["cachePct", "freeTokens", "message", "ownCapReal", "realUsed"]);
    const highEmail = renderUserEmail("free_80", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: highValues });
    assert.doesNotMatch(highEmail.body, /a month for|\$\d+/, highEmail.body);
  });

  it("never quotes a paid plan's token figure to a Free user caching below the plan mix (ENG-653)", () => {
    // Every Free surface at 59.5% cached: the plan figures (62M, 300M, 45M, 46M, 1B) and a paid
    // plan with its price may appear only at or above the 95.5% mix.
    const planFigures = /(\b62M\b|\b300M\b|\b45M\b|\b46M\b|\b1B\b|Plus \$20|Starter \$7)/;
    const share = 0.595;
    const meters = { models: [{ model: MODEL, counted: 4_236_000, prompt: 9_700_000, cached: 5_771_500, output: 300_000, requests: 17, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const view = freePlanView({ on: true, counted: 4_236_000, config, meters, now: NOW });
    const values = freePlanEmailValues({ counted: 4_236_000, realUsed: 10_000_000, cachedShare: share, config });
    const messages = [
      freePlanWarning({ counted: 3_390_000, limit: 641_000, realUsed: 8_000_000, cachedShare: share, config }),
      freePlanLimitMessage({ counted: 4_236_000, limit: 641_000, realLimit: 10_000_000, realUsed: 10_000_000, cachedShare: share, config }),
      freePlanLimitMessage({ counted: 641_000, limit: 641_000, realLimit: 10_000_000, config }),
      freePlanRequestTooBigMessage({ counted: 4_109_000, limit: 641_000, realUsed: 9_700_000, realLimit: 10_000_000, cachedShare: share }),
      view.line,
      view.upgrade.line,
      values.message,
      renderUserEmail("free_80", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values }).body,
      renderUserEmail("free_100", { resets: "monday 30 nov", unsubscribeUrl: "https://x/stop", trial: values }).body,
    ];
    for (const message of messages) assert.doesNotMatch(message, planFigures, message);
    // At the mix the plan's own figure is allowed, so the guard is not vacuous.
    const atMixMeters = { models: [{ model: MODEL, counted: 641_000, prompt: 9_700_000, cached: 9_312_000, output: 300_000, requests: 17, failovers: 0, costUsd: 0, trialCounted: 0 }] };
    const atMix = freePlanView({ on: true, counted: 641_000, config, meters: atMixMeters, now: NOW });
    assert.match(atMix.upgrade.line, planFigures);
  });

  it("checks the GitHub account's age and the global cap", () => {
    assert.equal(oldEnough(90, config), true);
    assert.equal(oldEnough(89, config), false);
    assert.equal(oldEnough(undefined, config), false);
    assert.equal(oldEnough(10, { freePlanMinAccountAgeDays: 7 }), true);
    assert.equal(capacityFull(149.99, config), false);
    assert.equal(capacityFull(150, config), true);
  });
});

describe("the Free plan: switched off (the default)", () => {
  it("changes nothing: no offer on /web/plans, GitHub with no account still goes to pick a plan, dl.new/trial is the no-card trial", async () => {
    const service = await world();
    const body = await plans(service);
    assert.equal(body.freePlan, undefined);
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
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /Kimi K3\.1 isn't on the Free plan\. Now using DeepSeek V4\.1 Flash\./);
    // No GPT-6 on Free: never served (a tool key gets GPT-6's Autopilot-only refusal pointing at DeepSeek).
    const gpt = await chat(service, key, "gpt-6-luna");
    assert.equal(gpt.status, 402, await gpt.clone().text());
    assert.equal(((await gpt.json()) as any).error.alternative, "deepseek/deepseek-v4.1-flash-1017");
    await service.settle();
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    assert.equal(usage.freePlan.countedUsed, 286);
    assert.equal(usage.freePlan.label, "(95.5% caching applied)");
    // 95% caching is below the plan mix, so the upgrade line quotes no plan figure (ENG-653): just
    // the plans page, the same line the 402's upgrade carries for the same share.
    assert.deepEqual(usage.freePlan.upgrade, { url: "https://dl.new", line: "See the plans: https://dl.new/pricing" });
    // Only DeepSeek served: Kimi's and GPT-6's meters stay at 0.
    assert.deepEqual(usage.models.map((m: any) => m.model), ["deepseek/deepseek-v4.1-flash-1017"]);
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
      realCeiling: 10_000_000,
      label: "95.5% caching applied",
      resetsAt: "2026-11-30T00:00:00.000Z",
      packLeftAtMix: 0,
      kimiLeftAtMix: null,
    });
    // The installed dl prints "usedAtMix of tokensPerWeek", so those two must stay in one frame:
    // the plan-mix used never runs past the cap (ENG-490 regression: 1.7M of 1.5M).
    assert.ok(me.week.usedAtMix <= me.week.tokensPerWeek, JSON.stringify(me.week));
    assert.ok(me.week.realUsed <= me.week.realCeiling, JSON.stringify(me.week));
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
    // One account per verified email.
    await freeAccount(service, { id: 8022, login: "one", email: "one@example.com" });
    const other = await github(service, { id: 8023, login: "two", email: "one@example.com" }, "/trial", { trial: true });
    assert.equal(other.status, 403);
    assert.equal(((await other.json()) as any).error.reason, "used");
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

  it("serves a low-cache Free week to its real-token floor, warns once at 80%, refuses at the floor's end (email once), and resets on Monday", async () => {
    // Eight requests of 4,010 real tokens are exactly this week (32,080 real, 95% cached, 0.0713
    // counted per real): the floor is the last served request, the next one is refused (ENG-653).
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "32080" });
    await setConfig(service, { freePlan: "on" });
    const { token, key } = await freeAccount(service, { id: 8030, login: "small", email: "small@example.com" });
    let notice: string | undefined;
    for (let i = 0; i < 8; i++) {
      const response = await chat(service, key);
      assert.equal(response.status, 200, `request ${i + 1}`);
      notice ??= (response.headers.get("x-dl-notice") ?? "").split("\n").find((line) => line.includes("Free plan:"));
      await service.settle();
    }
    assert.ok(notice, "the 80% notice appeared once the week crossed 80% of its real tokens");
    assert.match(notice!, /^Free plan: 88% of this week used \(28\.1K of ~32K real tokens, 94\.8% cached\)/);
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    assert.equal(error.message, "Your Free week is used up: 32.1K real tokens, 95% cached. Your week resets Mon 00:00 UTC.");
    assert.deepEqual(error.upgrade, { url: FREE_PLAN_PRICING_URL, line: "See the plans: https://dl.new/pricing" });
    assert.equal((await chat(service, key)).status, 402);
    await service.settle();
    const emails = emailsTo(service, "small@example.com");
    const at80 = emails.filter((m) => m.subject === "your free week is 80% used");
    const at100 = emails.filter((m) => m.subject === "your free plan tokens are used for this week");
    assert.equal(at80.length, 1, JSON.stringify(emails.map((m) => m.subject)));
    assert.equal(at100.length, 1);
    for (const mail of at80) assert.ok(mail.text.includes("you're at 80% of your free week: 28.1K real tokens, 94.8% cached.") && mail.text.includes("at that caching rate the week runs out near 32K real tokens."), mail.text);
    for (const mail of at100) assert.ok(mail.text.includes("Your Free week is used up: 32.1K real tokens, 95% cached."), mail.text);
    const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
    assert.equal(usage.freePlan.state, "used_up");
    assert.equal(usage.freePlan.line, "Week resets Mon 00:00 UTC.");
    assert.equal(usage.freePlan.realUsed, 32_080);
    assert.equal(usage.freePlan.realCeiling, 32_080);
    assert.equal(usage.freePlan.percent, 100);
    assert.ok(Math.abs(usage.freePlan.cachingShare - 0.95) < 1e-9);
    assert.ok(usage.freePlan.upgrade.line.includes("https://dl.new/pricing"));
    // Next week: a fresh cap.
    service.clock.now = NOW + WEEK;
    assert.equal((await chat(service, key)).status, 200);
  });

  it("refuses new Free requests once Free accounts together reach the weekly dollar cap, and /web/plans says so", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "0.0000001" });
    await setConfig(service, { freePlan: "on" });
    const { key } = await freeAccount(service, { id: 8040, login: "cap", email: "cap@example.com" });
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_capacity_full");
    assert.match(error.message, /^Free capacity is full this week\. .*Starter is \$7\/mo/);
    assert.equal((await plans(service)).freePlan.capacityFull, true);
    // A new week opens it again.
    service.clock.now = NOW + WEEK;
    assert.equal((await chat(service, key)).status, 200);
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
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /isn't on the Free plan\. Now using DeepSeek V4\.1 Flash\./);
    const second = await chat(service, full);
    assert.equal(second.status, 200);
    assert.match(second.headers.get("x-dl-notice") ?? "", /Free plan: \d+% of this week used \(.*\)/);
    const third = await chat(service, full);
    assert.equal(third.status, 402);
    const error = ((await third.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    assert.equal(error.upgrade.line, "See the plans: https://dl.new/pricing");
    assert.equal(error.upgrade.url, FREE_PLAN_PRICING_URL);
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
