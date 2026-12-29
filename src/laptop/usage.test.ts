import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boostEndText, usageCommand, usageText, usageView, type UsageDeps } from "./usage.js";

/** A fake service: answers by "METHOD path?query", recording each call's authorization header. */
function fakeFetch(answers: Record<string, { status: number; body: unknown }>, calls: Array<{ url: string; auth: string | null }> = []) {
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get("authorization") });
    const u = new URL(url);
    const answer = answers[`${init.method ?? "GET"} ${u.pathname}${u.search}`] ?? answers[`${init.method ?? "GET"} ${u.pathname}`] ?? { status: 404, body: { error: { code: "not_found" } } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

const KEY = { key: "dl_sk_test", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "2026-12-04T00:00:00.000Z" };

function run(args: string[], deps: UsageDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  return usageCommand(args, io, { env: { NO_COLOR: "1" }, terminal: false, dlKey: async () => KEY, ...deps }).then((code) => ({ code, out: out.join(""), err: err.join("") }));
}

const RESET = "2026-12-07T00:00:00.000Z";
/** A Free account's /v1/me as the service sends it: the plan week under `week` (used, limit, left),
 *  and DeepSeek's pool with no token cap (its dollar budget is the limit). */
const freeMe = {
  login: "sina",
  plan: "free",
  pools: { deepseek: { realTokensPerWeek: null, realUsedThisWeek: 3_200_000, remaining: null, resetsAt: RESET } },
  week: { tokensPerWeek: 10_000_000, usedAtMix: 3_200_000, leftAtMix: 6_800_000, resetsAt: RESET },
};
/** /v1/usage for a Free plan: no plan bars (its rows carry no limit and no used figure). */
const freeUsage = { plan: "none", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "deepseek/deepseek-v4.1-flash-1214", realLimit: null, usedAtPlanMix: null }], resetsAt: RESET };

describe("dl usage", () => {
  it("shows a Free account's week from /v1/me, used, limit and left as the service states them", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@sina · Free/);
    assert.match(result.out, /DeepSeek {4}3\.2M of 10M used · 6\.8M left this week/);
    assert.match(result.out, /resets /);
    assert.equal(fake.calls.length, 3);
    assert.ok(fake.calls.every((call) => call.auth === "Bearer dl_sk_test"), "the key is sent to the service");
    assert.ok(!result.out.includes("dl_sk_test"), "the key is never printed");
  });

  it("shows a Plus account's per-model used and limit from /v1/usage, and the GPT-6 bonus", async () => {
    const usage = {
      plan: "plus",
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 295_000_000, countedUsed: 20_000_000, countedLimit: 19_230_000, countedTokensPerWeek: 19_230_000, countingUnit: "budget" },
        { model: "moonshotai/kimi-k3.1-pro", name: "Kimi", realLimit: 1_500_000, usedAtPlanMix: 300_000, countedUsed: 20_000, countedLimit: 96_150, countedTokensPerWeek: 96_150, countingUnit: "tokens" },
      ],
      bonus: { enabled: true, granted: true, weeklyUsd: 10, leftUsd: 7.6 },
      resetsAt: RESET,
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@sina · Plus/);
    assert.match(result.out, /DeepSeek {4}295M of 300M used\n/);
    assert.match(result.out, /Kimi {8}\(own weekly allowance\) 300k of 1\.5M used\n/);
    assert.match(result.out, /GPT-6 bonus \$7\.60 of \$10 left this week/);
    assert.doesNotMatch(result.out, /(DeepSeek|Kimi) [^\n]* left this week/, "no left figure is computed for a paid bar");
    // ENG-985: with no budget object, neither the 300M row nor the 1.5M Kimi row can tell what is left
    assert.doesNotMatch(result.out, /shared budget|Weekly budget/);
  });

  it("ENG-985: shows the shared weekly budget as /v1/usage sends it, the shared models' left and Kimi as separate", async () => {
    const usage = {
      plan: "plus",
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 270_000_000 },
        { model: "tencent/hy4-flash", name: "Hy4 Flash", realLimit: 450_000_000, usedAtPlanMix: 0 },
        { model: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash", realLimit: 90_000_000, usedAtPlanMix: 0 },
        { model: "moonshotai/kimi-k3.1-pro", name: "Kimi", realLimit: 1_500_000, usedAtPlanMix: 300_000 },
      ],
      budget: { usedUnits: 17_307_000, limitUnits: 19_230_000, left: 30_000_000, sharePct: 90 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x", "tencent/hy4-flash": "0.667x", "z-ai/glm-5.3-flash": "3.33x" },
      resetsAt: RESET,
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    // ENG-882, per Ash (22 Dec): /v1/usage sends {usedUnits, limitUnits, left, sharePct}, and its mix
    // says how many counted tokens one real token is (countedFactor 0.0641 at 95.5% caching). No
    // spent/limitReal is sent: the printer derives them from the units and that factor.
    const usage882 = {
      plan: "plus",
      models: usage.models,
      budget: { usedUnits: 17_307_000, limitUnits: 19_230_000, left: 30_000_000, sharePct: 90 },
      budgetRates: usage.budgetRates,
      mix: { cached: 0.955, fresh: 0.038, output: 0.007, label: "95.5% caching applied", cachedTokenWeight: 0.02, countedFactor: 0.0641 },
      resetsAt: RESET,
    };
    const result882 = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: usage882 } }).fetch });
    assert.equal(result882.code, 0, result882.err);
    assert.match(result882.out, /Weekly budget: 90% used · 270M of 300M spent · 30M left this week/);
    assert.match(result882.out, /DeepSeek {4}270M of 300M used · shared budget, 30M left/);
    assert.match(result.out, /@sina · Plus/);
    assert.match(result.out, /Weekly budget: 90% used · 30M left this week/);
    assert.match(result.out, /Budget meter:  17,307,000 of 19,230,000 units \(counted\)/);
    assert.match(result.out, /One weekly budget; each model counts at its rate: DeepSeek V4\.1 Flash 1x, Hy4\.1 Flash 0\.667x, GLM 5\.3 Flash 3\.33x/);
    assert.match(result.out, /DeepSeek {4}270M of 300M used · shared budget, 30M left/);
    assert.match(result.out, /Hy4\.1 Flash +0 of 450M used · shared budget, 30M left/);
    assert.match(result.out, /GLM 5\.3 Flash 0 of 90M used · shared budget, 30M left/);
    assert.match(result.out, /Kimi {8}\(own weekly allowance\) 300k of 1\.5M used\n/);
    assert.doesNotMatch(result.out, /Kimi [^\n]* shared budget/);
    // the left is the service's figure on the budget line and on each shared row, never on Kimi
    assert.equal((result.out.match(/30M left/g) ?? []).length, 4);
    // no spent/limit was sent, and no mix.countedFactor: spent and limit are left out, not guessed
    assert.doesNotMatch(result.out, /spent/);
  });

  it("ENG-1187: both Hy4 ids render as Hy4.1 Flash and stay shared-budget models, including a legacy budgetRates key", () => {
    const models = [
      { model: "tencent/hy4-flash", name: "Hy4 Flash", realLimit: 450_000_000, usedAtPlanMix: 0 },
      { model: "tencent/hy4.1-flash", name: "Hy4.1 Flash", realLimit: 450_000_000, usedAtPlanMix: 0 },
    ];
    const legacy = usageView({ login: "sina" }, {
      plan: "plus",
      models,
      budget: { usedUnits: 1_000_000, limitUnits: 19_230_000, left: 30_000_000, sharePct: 5 },
      budgetRates: { "tencent/hy4-flash": "0.667x" },
    });
    assert.deepEqual(legacy.models.map((model) => [model.name, model.shared]), [["Hy4.1 Flash", true], ["Hy4.1 Flash", true]]);
    const text = usageText(legacy);
    assert.equal((text.match(/Hy4\.1 Flash +0 of 450M used · shared budget, 30M left/g) ?? []).length, 2);
    // Without budgetRates, both ids are known budget models.
    const noRates = usageView({ login: "sina" }, {
      plan: "plus",
      models,
      budget: { usedUnits: 1_000_000, limitUnits: 19_230_000, left: 30_000_000, sharePct: 5 },
    });
    assert.deepEqual(noRates.models.map((model) => model.shared), [true, true]);
  });

  it("ENG-985: a used-up shared budget says used up, and the /web/account field shape reads the same way", async () => {
    const usage = {
      plan: "starter",
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 66_670_000 },
        { model: "tencent/hy4-flash", name: "Hy4 Flash", realLimit: 100_000_000, usedAtPlanMix: 0 },
      ],
      // ENG-444's /web/account shape: share 0..1 and spent real tokens
      budget: { usedUnits: 4_273_333, limitUnits: 4_273_333, usedShare: 1, spent: 66_670_000 },
    };
    const view = usageView({ login: "sina" }, usage);
    assert.deepEqual(view.budget, { usedUnits: 4_273_333, limitUnits: 4_273_333, sharePct: 100, spent: 66_670_000 });
    const text = usageText(view);
    assert.match(text, /Weekly budget: 100% used · 66\.6M spent/);
    // no left is sent: no left is shown, no row claims left, and the rows say the budget is used up
    assert.doesNotMatch(text, /left this week/);
    assert.match(text, /DeepSeek {4}66\.6M of 62M used · shared budget, used up/);
    // the /web/account shape's spend is real tokens at the plan mix (66.67M -> 66.6M), the page's figure
    assert.match(text, /Budget meter:  4,273,333 of 4,273,333 units \(counted\)/);
  });

  it("ENG-985: a budget sent in the service's /web/account shape uses its own spent as the limit when nothing else says", () => {
    const view = usageView({ login: "sina" }, { plan: "plus", budget: { usedUnits: 9_615_000, limitUnits: 19_230_000, left: 150_000_000, spent: 150_000_000, usedShare: 0.5 }, models: [] });
    assert.deepEqual(view.budget, { usedUnits: 9_615_000, limitUnits: 19_230_000, left: 150_000_000, sharePct: 50, spent: 150_000_000 });
    assert.match(usageText(view), /Weekly budget: 50% used · 150M spent · 150M left this week/);
  });

  it("ENG-985: spent and limit in real tokens are the /v1/usage mix's, derived from the units (never invented)", () => {
    const usage = {
      plan: "starter",
      models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 19_563_183 }],
      // units from planBudgetUsed / planBudgetMeter; mix.countedFactor is the service's 0.0641 at 95.5% caching
      budget: { usedUnits: 1_254_000, limitUnits: 4_273_333, left: 47_106_450, sharePct: 29.3 },
      mix: { cached: 0.955, fresh: 0.038, output: 0.007, label: "95.5% caching applied", cachedTokenWeight: 0.02, countedFactor: 0.0641 },
    };
    const view = usageView({ login: "sina" }, usage);
    assert.equal(view.budget!.spent, Math.round(1_254_000 / 0.0641));
    assert.equal(view.budget!.limitReal, Math.round(4_273_333 / 0.0641));
    const text = usageText(view);
    assert.match(text, /Weekly budget: 29\.3% used · 19\.5M of 66\.6M spent · 47\.1M left this week/);
    // a mix without countedFactor leaves the derivation out
    const noMix = usageView({ login: "sina" }, { ...usage, mix: { label: "95.5% caching applied" } });
    assert.equal(noMix.budget!.spent, undefined);
    assert.doesNotMatch(usageText(noMix), /spent/);
  });

  it("ENG-985: the budget line's left is shown on the shared rows in --json, never on Kimi", async () => {
    const usage = {
      plan: "plus",
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 },
        { model: "moonshotai/kimi-k3.1-pro", name: "Kimi", realLimit: 1_500_000, usedAtPlanMix: 0 },
      ],
      budget: { usedUnits: 1_000_000, limitUnits: 19_230_000, left: 299_000_000, sharePct: 5.2 },
    };
    const view = usageView({ login: "sina" }, usage);
    assert.deepEqual(view.models, [
      { name: "DeepSeek", shared: true, used: 1_000_000, limit: 300_000_000, left: 299_000_000 },
      { name: "Kimi", own: true, used: 0, limit: 1_500_000, left: null },
    ]);
    assert.deepEqual(view.budget, { usedUnits: 1_000_000, limitUnits: 19_230_000, left: 299_000_000, sharePct: 5.2 });
  });

  it("ENG-985: no budget field on /v1/usage (older service): the rows stay as they were", () => {
    const view = usageView({ login: "sina" }, { plan: "plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 295_000_000 }] });
    assert.equal(view.budget, undefined);
    assert.equal(view.rates, undefined);
    const text = usageText(view);
    assert.doesNotMatch(text, /Weekly budget/);
    assert.match(text, /295M of 300M used\n/);
    assert.doesNotMatch(text, /shared budget/);
  });

  it("ENG-985: ignores a budget on a Free account and a malformed budget object", () => {
    const free = usageView(freeMe, { ...freeUsage, budget: { usedUnits: 1, limitUnits: 2, left: 3, sharePct: 50 } });
    assert.equal(free.budget, undefined);
    const broken = usageView({ login: "sina" }, { plan: "plus", budget: { usedUnits: "x", left: -5, sharePct: null }, models: [] });
    assert.equal(broken.budget, undefined);
    // a budget with only a left and a share still prints both, never a guessed units figure
    const partial = usageView({ login: "sina" }, { plan: "plus", budget: { left: 12_000_000, sharePct: 140 }, models: [] });
    assert.deepEqual(partial.budget, { left: 12_000_000, sharePct: 100 });
  });

  it("ENG-985: a plain extra-copy (teams) account prints one plan line with the extra copies, no kept text", async () => {
    const usage = {
      plan: "plus",
      models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 600_000_000, usedAtPlanMix: 1_000_000 }],
      budget: { usedUnits: 1_000_000, limitUnits: 38_460_000, left: 599_000_000, sharePct: 2.6 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x", "tencent/hy4-flash": "0.667x", "z-ai/glm-5.3-flash": "3.33x" },
      plans: [{ plan: "plus", name: "Plus", seats: 2 }],
      resetsAt: RESET,
    };
    const view = usageView({ login: "sina" }, usage);
    assert.deepEqual(view.plans, [{ name: "Plus", tier: "plus", copies: 2 }]);
    const text = usageText(view);
    assert.match(text, /Your plan: Plus ×2 \(1 extra copy\)/);
  });

  it("ENG-985: lists the plans held with extra copies and a kept plan, and a pro-rata upgrade extra", () => {
    const view = usageView({ login: "sina" }, {
      plan: "plus",
      models: [],
      plans: [
        { plan: "plus", name: "Plus", seats: 3, kept: false },
        { plan: "fast20", name: "Fast", seats: 1, kept: true, until: "2026-12-29T00:00:00.000Z" },
      ],
      planExtra: { plan: "plus", basePlan: "starter", fraction: 0.5, budgetRealTokens: 178_000_000 },
    });
    assert.deepEqual(view.plans, [
      { name: "Plus", tier: "plus", copies: 3 },
      { name: "Fast", tier: "fast20", copies: 1, kept: true, until: "2026-12-29T00:00:00.000Z" },
    ]);
    assert.deepEqual(view.planExtra, { plan: "Plus", basePlan: "Starter", fraction: 0.5 });
    const text = usageText(view);
    assert.match(text, /Your plan: Plus ×3 \+ Fast \(kept until 29 Dec\) \(2 extra copies\)/);
    assert.match(text, /Pro-rata upgrade: 50% of Plus budget active this week \(upgrade from Starter\)/);
    // a plain single subscription says nothing new (no copies, no kept plan); no plans field either
    assert.doesNotMatch(usageText({ login: "sina", plan: "Plus", models: [], plans: [{ name: "Plus", tier: "plus", copies: 1 }] }), /Your plan/);
    assert.doesNotMatch(usageText({ login: "sina", plan: "Plus", models: [] }), /Your plan/);
  });

  it("ENG-985: a Lite account (budget sent, budgetRates {}) prints the Weekly budget line but never a shared-budget label or rates line", () => {
    const view = usageView({ login: "sina" }, {
      plan: "lite",
      models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 25_000_000, usedAtPlanMix: 5_000_000, countedLimit: 1_602_500, countedUsed: 320_500 }],
      budget: { usedUnits: 320_500, limitUnits: 1_602_500, left: 20_000_000, sharePct: 20 },
      budgetRates: {},
      mix: { cached: 0.955, fresh: 0.038, output: 0.007, countedFactor: 0.0641 },
      resetsAt: RESET,
    });
    assert.ok(view.budget, "the budget line is shown");
    assert.equal(view.models[0]?.shared, undefined, "Lite's only model is not a shared-budget model");
    const text = usageText(view);
    assert.match(text, /Weekly budget: 20% used · 5M of 25M spent · 20M left this week/);
    assert.doesNotMatch(text, /shared budget/);
    assert.doesNotMatch(text, /One weekly budget; each model counts at its rate/);
    assert.match(text, /DeepSeek {4}5M of 25M used\n/);
  });

  it("shows a near-limit week as the service sends it, without clamping", async () => {
    const me = { ...freeMe, week: { tokensPerWeek: 10_000_000, usedAtMix: 9_500_000, leftAtMix: 500_000, resetsAt: RESET } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.match(result.out, /DeepSeek {4}9\.5M of 10M used · 500k left this week/);
  });

  it("does not clamp a reported overuse, and says used up at the limit", async () => {
    const atLimit = usageView({ login: "sina" }, { plan: "starter", models: [{ name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 62_000_000 }] });
    assert.match(usageText(atLimit), /62M of 62M used/);
    const over = usageView({ login: "sina" }, { plan: "starter", models: [{ name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 70_000_000 }] });
    assert.equal(over.models[0]!.used, 70_000_000);
    assert.equal(over.models[0]!.left, null, "left is never computed");
    assert.match(usageText(over), /70M of 62M used/);
    assert.doesNotMatch(usageText(over), /left this week/);
    // The service's own left of 0 is what says "used up".
    const week = usageView({ login: "sina", week: { tokensPerWeek: 62_000_000, usedAtMix: 62_000_000, leftAtMix: 0 } }, { plan: "starter" });
    assert.match(usageText(week), /62M of 62M used · used up/);
  });

  it("shows a just-reset week with nothing used, and the next reset", async () => {
    const me = { ...freeMe, week: { tokensPerWeek: 10_000_000, usedAtMix: 0, leftAtMix: 10_000_000, resetsAt: RESET } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch, now: Date.parse("2026-12-01T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /DeepSeek {4}0 of 10M used · 10M left this week/);
    assert.match(result.out, /resets Mon \d\d:\d\d \(your time\)/);
  });

  it("says unknown rather than guessing a number the service did not send", () => {
    const view = usageView({ login: "sina" }, { plan: "plus", models: [{ name: "Kimi", realLimit: 1_500_000 }, { name: "DeepSeek", usedAtPlanMix: 12_345 }] });
    assert.deepEqual(view.models, [
      { name: "Kimi", used: null, limit: 1_500_000, left: null },
      { name: "DeepSeek", used: 12_345, limit: null, left: null },
    ]);
    const text = usageText(view);
    assert.match(text, /Kimi {8}1\.5M limit · used unknown/);
    assert.match(text, /DeepSeek {4}12\.3k used this week/);
  });

  it("prints the service's DeepSeek test notice verbatim, where the DeepSeek row would be", () => {
    const notice = "deepseek fair-use limit reached for this test. you're back on the standard weekly allowance until mon 00:00 UTC.";
    const view = { login: "alice", plan: "Plus", models: [], notice };
    assert.ok(usageText(view).includes(`  ${notice}\n`), usageText(view));
    assert.equal(usageView({ login: "alice" }, { plan: "plus", deepseekCapState: { state: "capped", reason: "guard", notice } }).notice, notice);
  });

  it("shows the full shared free pool, the queue place and that their own allowance is untouched", async () => {
    const me = { ...freeMe, queue: { position: 3, etaAt: "2026-12-14T00:00:00.000Z", waiting: 1204 } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch, now: Date.parse("2026-12-04T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    // The row does not claim tokens are left while every request is refused...
    assert.match(result.out, /DeepSeek {4}3\.2M of 10M used\n/);
    // ...the capacity line says the shared pool is full, when it opens, and their own week is intact.
    assert.match(result.out, /Free capacity is full this week\. It opens again Mon \d\d:\d\d \(your time\)\./);
    assert.match(result.out, /You're #3 in line \(1204 waiting\)\. Your own allowance is untouched: 6\.8M of 10M left this week\./);
    assert.doesNotMatch(result.out, /resets /, "the capacity line carries the reopen time");
  });

  it("shows the full shared free pool when the service zeroes every pool and sends no queue", async () => {
    const me = { ...freeMe, pools: { luna: { remaining: 0 }, sol: { remaining: 0 }, ...freeMe.pools }, queue: null };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /Free capacity is full this week\./);
    assert.match(result.out, /Your own allowance is untouched: 6\.8M of 10M left this week\./);
  });

  it("shows their own used-up week, not a full pool, when the service says nothing is left", async () => {
    const me = { ...freeMe, pools: { luna: { remaining: 0 }, sol: { remaining: 0 }, ...freeMe.pools }, week: { tokensPerWeek: 10_000_000, usedAtMix: 10_000_000, leftAtMix: 0, resetsAt: RESET } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /capacity is full/);
    assert.match(result.out, /10M of 10M used · used up/);
  });

  it("does not call a full GPT-6 pool the shared free cap when another pool still has room", async () => {
    const me = { ...freeMe, pools: { luna: { remaining: 0 }, sol: { remaining: 10_000_000 }, ...freeMe.pools }, queue: null };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /capacity is full/);
    assert.match(result.out, /DeepSeek {4}3\.2M of 10M used · 6\.8M left this week/);
  });

  it("takes the numbers from /v1/usage when both answers carry them", async () => {
    const me = { login: "sina", plan: "free", week: { tokensPerWeek: 10_000_000, usedAtMix: 9_000_000, leftAtMix: 1_000_000 } };
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }] };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /1M of 300M used/);
    assert.doesNotMatch(result.out, /9M of 10M/);
  });

  it("asks for dl login when nothing is signed in, and never calls the service", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const result = await run([], { dlKey: async () => undefined, env: { NO_COLOR: "1", HOME: "/nonexistent" }, fetch: fakeFetch({}, calls).fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /dl login/);
    assert.equal(calls.length, 0);
  });

  it("uses Autopilot's saved free tier sign-in when dl has no key of its own", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-usage-"));
    try {
      await mkdir(join(home, ".config", "autopilot"), { recursive: true });
      await writeFile(join(home, ".config", "autopilot", "config.json"), JSON.stringify({ providers: { "directionally-local": { apiKey: "ap-token", baseUrl: "https://free.example.test", expiresAt: 9_999_999_999_999 } } }));
      const calls: Array<{ url: string; auth: string | null }> = [];
      const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } }, calls);
      const result = await run([], { dlKey: async () => undefined, env: { NO_COLOR: "1", HOME: home }, fetch: fake.fetch });
      assert.equal(result.code, 0, result.err);
      assert.match(result.out, /3\.2M of 10M used/);
      assert.ok(calls.every((call) => call.url.startsWith("https://free.example.test/")), "Autopilot's saved base URL is used");
      assert.ok(calls.every((call) => call.auth === "Bearer ap-token"), "Autopilot's token is sent");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("honours AUTOPILOT_DL_FREE_URL exactly as free-tier.ts does", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-usage-"));
    try {
      await mkdir(join(home, ".config", "autopilot"), { recursive: true });
      await writeFile(join(home, ".config", "autopilot", "config.json"), JSON.stringify({ providers: { "directionally-local": { apiKey: "ap-token", baseUrl: "https://free.example.test", expiresAt: 9_999_999_999_999 } } }));
      const calls: Array<{ url: string; auth: string | null }> = [];
      const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } }, calls);
      const env = { NO_COLOR: "1", HOME: home, AUTOPILOT_DL_FREE_URL: "https://staging.example.test/v1" };
      const result = await run([], { dlKey: async () => undefined, env, fetch: fake.fetch });
      assert.equal(result.code, 0, result.err);
      assert.ok(calls.every((call) => call.url.startsWith("https://staging.example.test/")), `AUTOPILOT_DL_FREE_URL wins over the saved base URL: ${calls.map((call) => call.url).join(", ")}`);
      assert.ok(calls.every((call) => !call.url.includes("/v1/v1/")), "the /v1 suffix is stripped once");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("skips an expired Autopilot sign-in", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-usage-"));
    try {
      await mkdir(join(home, ".config", "autopilot"), { recursive: true });
      await writeFile(join(home, ".config", "autopilot", "config.json"), JSON.stringify({ providers: { "directionally-local": { apiKey: "ap-token", expiresAt: 1 } } }));
      const calls: Array<{ url: string; auth: string | null }> = [];
      const result = await run([], { dlKey: async () => undefined, env: { NO_COLOR: "1", HOME: home }, fetch: fakeFetch({}, calls).fetch });
      assert.equal(result.code, 1);
      assert.match(result.err, /dl login/);
      assert.equal(calls.length, 0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("names an expired or revoked key (401) and sends them to dl login", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 401, body: { error: { code: "unauthorized" } } } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /expired or revoked/);
    assert.match(result.err, /dl login/);
  });

  it("tells a 403 not_invited account that no login will help", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 403, body: { error: { code: "not_invited", message: "This GitHub account isn't on the free tier." } } } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /isn't on the free tier/);
    assert.match(result.err, /dl\.new\/pricing/);
    assert.doesNotMatch(result.err, /dl login/);
  });

  it("still shows a paid account's usage when /v1/me refuses it as not_invited", async () => {
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }], resetsAt: RESET };
    const fake = fakeFetch({ "GET /v1/me": { status: 403, body: { error: { code: "not_invited" } } }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@your account · Plus/);
    assert.match(result.out, /1M of 300M used/);
  });

  it("reports a service error by status", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 500, body: {} } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /HTTP 500/);
  });

  it("reports an unreachable service", async () => {
    const result = await run([], {
      fetch: async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.err, /Could not reach dl.new/);
  });

  it("still renders when the service has no /v1/usage (an older service)", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /3\.2M of 10M used · 6\.8M left this week/);
  });

  it("prints the view as JSON with --json", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run(["--json"], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    assert.equal(view.plan, "Free");
    assert.deepEqual(view.models[0], { name: "DeepSeek", used: 3_200_000, limit: 10_000_000, left: 6_800_000 });
    assert.equal(view.resetsAt, RESET);
  });

  it("prints the reset time in the caller's time zone", () => {
    const text = usageText(
      { login: "sina", plan: "Free", models: [], resetsAt: RESET },
      { now: Date.parse(RESET) - 86_400_000, timeZone: "UTC" },
    );
    assert.match(text, /resets Mon 00:00 \(your time\)/);
    assert.match(text, /Real tokens at the plan mix \(95\.5% caching applied\) · https:\/\/dl\.new\/account/);
  });

  it("shows top-ups when the account has them", async () => {
    const me = { ...freeMe, topupTokensLeft: 50_000_000, topupUsdLeft: 3.5 };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /50M tokens left/);
    assert.match(result.out, /\$3\.50 credit left/);
  });

  it("shows an admin grant in real tokens with its expiry, never the counted top-up line", async () => {
    const me = {
      ...freeMe,
      topupTokensLeft: 64_100_000,
      topupUsdLeft: 3.5,
      bonuses: [{ kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000_000, expiresAt: "2027-03-14T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" }],
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /Grant from dl\.new/);
    assert.match(result.out, /1B left · expires 14 Mar/);
    assert.doesNotMatch(result.out, /64\.1M/);
    assert.doesNotMatch(result.out, /Top-up\s+.*tokens left/);
    assert.match(result.out, /\$3\.50 credit left/);
  });

  it("shows multiple bonuses in the service's order, with B and M labels", async () => {
    const me = {
      ...freeMe,
      bonuses: [
        { kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000_000, expiresAt: "2027-03-14T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" },
        { kind: "pack", label: "Top-up pack", realTokensLeft: 1_500_000_000, expiresAt: "2027-04-02T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" },
        { kind: "bonus", label: "Bonus from dl.new", realTokensLeft: 500_000_000, expiresAt: "2027-05-01T00:00:00.000Z", model: null },
      ],
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const grant = result.out.indexOf("Grant from dl.new");
    const pack = result.out.indexOf("Top-up pack");
    const bonus = result.out.indexOf("Bonus from dl.new");
    assert.ok(grant >= 0 && pack > grant && bonus > pack, result.out);
    assert.match(result.out, /1B left · expires 14 Mar/);
    assert.match(result.out, /1\.5B left · expires 2 Apr/);
    assert.match(result.out, /500M left · expires 1 May/);
  });

  it("skips the counted top-up line when the service sends an empty bonuses array", async () => {
    const me = { ...freeMe, topupTokensLeft: 64_100_000, bonuses: [] };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /64\.1M/);
    assert.doesNotMatch(result.out, /tokens left/);
  });

  it("includes bonuses in --json and drops invalid rows", async () => {
    const bonuses = [
      { kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000_000, expiresAt: "2027-03-14T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" },
      { kind: "grant", label: "", realTokensLeft: 1, expiresAt: "2027-03-14T00:00:00.000Z" },
      { kind: "grant", label: "Bad", realTokensLeft: -1, expiresAt: "2027-03-14T00:00:00.000Z" },
      { kind: "grant", label: "Bad date", realTokensLeft: 1, expiresAt: "not-a-date" },
    ];
    const me = { ...freeMe, bonuses };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run(["--json"], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    assert.deepEqual(view.bonuses, [bonuses[0]]);
  });

  it("answers --help, and a bad argument is an error", async () => {
    const help = await run(["--help"], { fetch: fakeFetch({}).fetch });
    assert.equal(help.code, 0);
    assert.match(help.out, /Usage: dl usage/);
    const bad = await run(["nonsense"], { fetch: fakeFetch({}).fetch });
    assert.equal(bad.code, 2);
    assert.match(bad.err, /Usage: dl usage/);
  });

  it("renders a null DeepSeek limit as a used figure, never a bar (the uncapped test state)", () => {
    const view = { login: "alice", plan: "Plus", models: [{ name: "DeepSeek", used: 3_200_000, limit: null, left: null }] };
    const text = usageText(view);
    assert.match(text, /3\.2M used this week/);
    assert.doesNotMatch(text, / of /, "no bar while the service sends no limit (0.82.x behaves the same)");
  });

  it("ENG-993: prints the weekly real-token ceiling row with the week's real tokens and cache share, under the plan block", async () => {
    const usage = {
      plan: "plus",
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 270_000_000 },
        { model: "tencent/hy4-flash", name: "Hy4 Flash", realLimit: 450_000_000, usedAtPlanMix: 0 },
      ],
      budget: { usedUnits: 17_307_000, limitUnits: 19_230_000, left: 30_000_000, sharePct: 90 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x", "tencent/hy4-flash": "0.667x" },
      mix: { cached: 0.955, fresh: 0.038, output: 0.007, cachedTokenWeight: 0.02, countedFactor: 0.0641 },
      costGuard: { plan: "plus", limitRealTokens: 343_000_000, usedRealTokens: 212_000_000, cacheShare: 0.97, mode: "observe", binds: false },
      resetsAt: RESET,
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    // the row sits after the budget block, before the model rows
    assert.match(result.out, /One weekly budget[^\n]*\n\n  deepseek real 212M of 343M ceiling · cache share 97%\n  DeepSeek {4}/);
    // under 80% of the ceiling the plan's assumed mix is not stated beside it
    assert.doesNotMatch(result.out, /the plan assumes/);
    // observe mode never claims the week pauses
    assert.doesNotMatch(result.out, /pauses/);
  });

  it("ENG-993: a week within 80% of the ceiling names the assumed mix; an enforcing cap stop says DeepSeek pauses until the reset", async () => {
    const usage = {
      plan: "lite",
      models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 25_000_000, usedAtPlanMix: 20_000_000 }],
      budget: { usedUnits: 1_602_500, limitUnits: 1_602_500, left: 0, sharePct: 100 },
      costGuard: { plan: "lite", limitRealTokens: 25_000_000, usedRealTokens: 25_000_000, cacheShare: 0.98, mode: "enforce", binds: true },
      resetsAt: RESET,
    };
    const result = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: usage } }).fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /deepseek real 25M of 25M ceiling · cache share 98% \(the plan assumes 95\.5%\) · at the ceiling: DeepSeek pauses until the week resets/);
    assert.match(result.out, /\(your time\)/);
    // a near-cap week (80% or more) also names the assumed mix, inside a budget that still has room
    const near = { ...usage, plan: "starter", budget: undefined, costGuard: { plan: "starter", limitRealTokens: 120_000_000, usedRealTokens: 100_000_000, cacheShare: 0.958, mode: "enforce", binds: false } };
    const nearResult = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: near } }).fetch });
    assert.equal(nearResult.code, 0, nearResult.err);
    assert.match(nearResult.out, /deepseek real 100M of 120M ceiling · cache share 95\.8% \(the plan assumes 95\.5%\)\n/);
    assert.doesNotMatch(nearResult.out, /pauses/);
    // observe mode at the cap says the ceiling is reached, never that requests pause
    const observed = { ...near, costGuard: { plan: "starter", limitRealTokens: 120_000_000, usedRealTokens: 120_000_000, cacheShare: 0.96, mode: "observe", binds: true } };
    const observedResult = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: observed } }).fetch });
    assert.match(observedResult.out, /120M of 120M ceiling[^\n]* · at the ceiling\n/);
    assert.doesNotMatch(observedResult.out, /pauses/);
  });

  it("ENG-993: an older service that sends the guard only on the DeepSeek row still gets the row; no guard means no row; --json carries it", async () => {
    const rowOnly = {
      plan: "plus",
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 10_000_000, costGuard: { limitRealTokens: 343_000_000, usedRealTokens: 150_000_000, cacheShare: 0.955, binds: false } },
        { model: "tencent/hy4-flash", name: "Hy4 Flash", realLimit: 450_000_000, usedAtPlanMix: 0, costGuard: { limitRealTokens: 1, usedRealTokens: 0 } },
      ],
      budget: { usedUnits: 600_000, limitUnits: 19_230_000, left: 290_000_000, sharePct: 3 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x", "tencent/hy4-flash": "0.667x" },
      resetsAt: RESET,
    };
    const result = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: rowOnly } }).fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /deepseek real 150M of 343M ceiling · cache share 95\.5%\n/);
    assert.doesNotMatch(result.out, /DeepSeek V4\.1 Flash .*costGuard/i);
    // JSON carries the top-level guard (from the DeepSeek row here), the row's guard, and the mix
    const asJson = await run(["--json"], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: rowOnly } }).fetch });
    const parsed = JSON.parse(asJson.out);
    assert.equal(parsed.costGuard.limitRealTokens, 343_000_000);
    assert.equal(parsed.costGuard.usedRealTokens, 150_000_000);
    assert.equal(parsed.costGuard.cacheShare, 0.955);
    assert.equal(parsed.models[0].costGuard.limitRealTokens, 343_000_000);
    assert.equal(parsed.models[1].costGuard, undefined, "another model's guard is not read as the DeepSeek row's");
    // no guard sent (Free plan / older service): no row, output unchanged
    const free = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } }).fetch });
    assert.doesNotMatch(free.out, /deepseek real/);
    const plain = { plan: "plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 10_000_000 }], resetsAt: RESET };
    const noGuard = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: plain } }).fetch });
    assert.doesNotMatch(noGuard.out, /deepseek real|ceiling/);
    // a Free account's /v1/usage is never given a guard row, even when a guard object is present
    const freeWithGuard = await run([], { fetch: fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: { ...freeUsage, costGuard: { limitRealTokens: 25_000_000, usedRealTokens: 1_000_000, cacheShare: 0.9 } } } }).fetch });
    assert.doesNotMatch(freeWithGuard.out, /deepseek real|ceiling/);
  });

  it("ENG-1046: formats the holiday boost end in America/Los_Angeles, exclusive", () => {
    assert.equal(boostEndText(Date.parse("2027-01-01T16:00:00Z")), "Jan 1 7:59am PST");
    assert.equal(boostEndText(Date.parse("2027-07-01T07:00:00Z")), "Jun 30 11:59pm PDT");
  });

  it("ENG-1046: ignores a malformed holidayBoost and a free/none tier", () => {
    const paid = { plan: "plus", models: [] };
    assert.equal(usageView({ login: "sina" }, paid, { holidayBoost: { multiplier: 1, endsAt: "2027-01-01T16:00:00.000Z" } }).holidayBoost, undefined);
    assert.equal(usageView({ login: "sina" }, paid, { holidayBoost: { multiplier: "2", endsAt: "2027-01-01T16:00:00.000Z" } }).holidayBoost, undefined);
    assert.equal(usageView({ login: "sina" }, paid, { holidayBoost: { multiplier: 2, endsAt: "not-a-date" } }).holidayBoost, undefined);
    assert.equal(usageView({ login: "sina" }, { plan: "none", models: [] }, { holidayBoost: { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" } }).holidayBoost, undefined);
    assert.deepEqual(usageView({ login: "sina" }, paid, { holidayBoost: { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" } }).holidayBoost, { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" });
  });

  it("ENG-1046: shows the holiday boost under the header for a paid account while active", async () => {
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }], resetsAt: RESET };
    const plans = { holidayBoost: { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" } };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch, now: Date.parse("2026-12-20T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    assert.ok(result.out.startsWith("  @sina · Plus\n  2x holiday boost · ends Jan 1 7:59am PST\n"), result.out);
    assert.match(result.out, /2x holiday boost · ends Jan 1 7:59am PST/);
    // endsAt is exclusive: at and after it the line is gone
    const atEnd = await run([], { fetch: fake.fetch, now: Date.parse("2027-01-01T16:00:00.000Z") });
    assert.equal(atEnd.code, 0, atEnd.err);
    assert.doesNotMatch(atEnd.out, /holiday boost/);
    const afterEnd = await run([], { fetch: fake.fetch, now: Date.parse("2027-01-01T16:00:00.001Z") });
    assert.equal(afterEnd.code, 0, afterEnd.err);
    assert.doesNotMatch(afterEnd.out, /holiday boost/);
  });

  it("ENG-1046: leaves the holiday boost out for a Free account", async () => {
    const plans = { holidayBoost: { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" } };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: freeMe },
      "GET /v1/usage": { status: 200, body: freeUsage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch, now: Date.parse("2026-12-20T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /holiday boost/);
    assert.equal(usageView(freeMe, freeUsage, plans).holidayBoost, undefined);
  });

  it("ENG-1046: a failing /v1/plans never fails usage", async () => {
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }], resetsAt: RESET };
    const answers = {
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 500, body: {} },
    };
    const failed = await run([], { fetch: fakeFetch(answers).fetch, now: Date.parse("2026-12-20T00:00:00.000Z") });
    assert.equal(failed.code, 0, failed.err);
    assert.match(failed.out, /1M of 300M used/);
    assert.doesNotMatch(failed.out, /holiday boost/);
    const base = fakeFetch(answers);
    const throwing = async (url: string, init: RequestInit) => {
      if (new URL(url).pathname === "/v1/plans") throw new Error("network down");
      return base.fetch(url, init);
    };
    const thrown = await run([], { fetch: throwing, now: Date.parse("2026-12-20T00:00:00.000Z") });
    assert.equal(thrown.code, 0, thrown.err);
    assert.match(thrown.out, /1M of 300M used/);
    assert.doesNotMatch(thrown.out, /holiday boost/);
  });

  it("ENG-1046: --json includes holidayBoost for a paid account", async () => {
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }], resetsAt: RESET };
    const plans = { holidayBoost: { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" } };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run(["--json"], { fetch: fake.fetch, now: Date.parse("2026-12-20T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    assert.deepEqual(view.holidayBoost, { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" });
  });

  it("ENG-1121: an uncapped Max account shows the normal weekly bar in real tokens used, with no uncapped notice", async () => {
    const DEEPSEEK_UNCAPPED_LINE = "deepseek: no weekly cap during this test. fair use applies, and heavy use can end the test early.";
    const usage = {
      plan: "max",
      deepseekCapState: {
        state: "uncapped",
        plan: "max",
        guardUsd: 28,
        guardLatched: false,
        reason: null,
        testEndsAt: "2027-01-01T00:00:00.000Z",
        resetsAt: RESET,
        notice: DEEPSEEK_UNCAPPED_LINE,
      },
      models: [
        {
          model: "deepseek/deepseek-v4.1-flash-1214",
          name: "DeepSeek",
          realLimit: null,
          usedAtPlanMix: null,
          countedLimit: null,
          realTokens: 629_600_000,
          countedUsed: 40_000_000,
          requests: 1234,
        },
      ],
      resetsAt: RESET,
    };
    const plans = {
      plans: [
        {
          id: "max",
          name: "Max",
          models: [
            {
              model: "deepseek/deepseek-v4.1-flash-1214",
              name: "DeepSeek",
              realTokensPerWeek: 2_000_000_000,
              countedTokensPerWeek: 128_200_000,
              text: "DeepSeek",
            },
          ],
        },
      ],
      fastPlans: [],
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "max" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /DeepSeek {4}629\.6M of 2000M used/);
    assert.doesNotMatch(result.out, /no weekly cap|uncapped|unlimited/i);
    const asJson = await run(["--json"], { fetch: fake.fetch });
    assert.equal(asJson.code, 0, asJson.err);
    const view = JSON.parse(asJson.out);
    assert.equal(view.notice, undefined);
    assert.equal(view.models[0].used, 629_600_000);
    assert.equal(view.models[0].limit, 2_000_000_000);
  });

  it("ENG-1121: an uncapped Max account prints the normal plan budget and shared-budget rows in real tokens", async () => {
    const DEEPSEEK_UNCAPPED_LINE = "deepseek: no weekly cap during this test. fair use applies, and heavy use can end the test early.";
    const usage = {
      plan: "max",
      deepseekCapState: {
        state: "uncapped",
        plan: "max",
        guardUsd: 28,
        guardLatched: false,
        reason: null,
        testEndsAt: "2027-01-01T00:00:00.000Z",
        resetsAt: RESET,
        notice: DEEPSEEK_UNCAPPED_LINE,
      },
      budget: { usedUnits: 40_357_360, limitUnits: 128_200_000, left: 1_370_000_000, sharePct: 31.4 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x" },
      mix: { cached: 0.955, countedFactor: 0.0641 },
      models: [
        {
          model: "deepseek/deepseek-v4.1-flash-1214",
          name: "DeepSeek",
          realLimit: null,
          usedAtPlanMix: null,
          countedLimit: null,
          realTokens: 629_600_000,
          countedUsed: 40_000_000,
          requests: 1234,
        },
      ],
      resetsAt: RESET,
    };
    const plans = {
      plans: [
        {
          id: "max",
          name: "Max",
          models: [
            {
              model: "deepseek/deepseek-v4.1-flash-1214",
              name: "DeepSeek",
              realTokensPerWeek: 2_000_000_000,
              countedTokensPerWeek: 128_200_000,
              text: "DeepSeek",
            },
          ],
        },
      ],
      fastPlans: [],
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "max" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /Weekly budget: 31\.4% used · 629\.6M of 2B spent · 1\.3B left this week/);
    assert.match(result.out, /DeepSeek {4}629\.6M of 2000M used · shared budget, 1\.3B left/);
    assert.doesNotMatch(result.out, /no weekly cap|uncapped|unlimited/i);
  });

  it("ENG-1121: the hidden -1017 DeepSeek alias matches the 1214 catalogue entry", async () => {
    const usage = {
      plan: "max",
      deepseekCapState: { state: "uncapped", notice: "deepseek: no weekly cap during this test." },
      models: [{ model: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek", realLimit: null, usedAtPlanMix: null, realTokens: 629_600_000 }],
      resetsAt: RESET,
    };
    const plans = {
      plans: [{ id: "max", name: "Max", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realTokensPerWeek: 2_000_000_000 }] }],
      fastPlans: [],
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "max" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /DeepSeek {4}629\.6M of 2000M used/);
    assert.doesNotMatch(result.out, /no weekly cap|uncapped|unlimited/i);
  });

  it("ENG-1121: an uncapped account with /v1/plans missing shows the used figure alone and no notice", async () => {
    const usage = {
      plan: "max",
      deepseekCapState: { state: "uncapped", notice: "deepseek: no weekly cap during this test." },
      models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: null, usedAtPlanMix: null, realTokens: 629_600_000 }],
      resetsAt: RESET,
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "max" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 404, body: { error: { code: "not_found" } } },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /DeepSeek {4}629\.6M used this week/);
    assert.doesNotMatch(result.out, /no weekly cap|uncapped|unlimited/i);
    const asJson = await run(["--json"], { fetch: fake.fetch });
    const view = JSON.parse(asJson.out);
    assert.equal(view.notice, undefined);
    assert.equal(view.models[0].used, 629_600_000);
    assert.equal(view.models[0].limit, null);
  });

  it("ENG-1121: a guard-latched account prints the guard notice and the normal plan budget and bars in real tokens", async () => {
    const GUARD_LINE = "deepseek fair-use limit reached for this test. you're back on the standard weekly allowance until mon 00:00 UTC.";
    const usage = {
      plan: "plus",
      deepseekCapState: { state: "capped", reason: "guard", guardLatched: true, notice: GUARD_LINE },
      budget: { usedUnits: 7_692_000, limitUnits: 19_230_000, left: 180_000_000, sharePct: 40 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x", "tencent/hy4-flash": "0.667x" },
      mix: { cached: 0.955, fresh: 0.038, output: 0.007, cachedTokenWeight: 0.02, countedFactor: 0.0641 },
      models: [
        {
          model: "deepseek/deepseek-v4.1-flash-1214",
          name: "DeepSeek",
          realLimit: 300_000_000,
          usedAtPlanMix: 120_000_000,
          realTokens: 120_000_000,
          countedUsed: 7_692_000,
          countedLimit: 19_230_000,
        },
        {
          model: "tencent/hy4-flash",
          name: "Hy4 Flash",
          realLimit: 900_000_000,
          usedAtPlanMix: 0,
        },
      ],
      resetsAt: RESET,
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "plus" } },
      "GET /v1/usage": { status: 200, body: usage },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.ok(result.out.includes(`  ${GUARD_LINE}\n`), result.out);
    assert.match(result.out, /Weekly budget: 40% used · 120M of 300M spent · 180M left this week/);
    assert.match(result.out, /DeepSeek {4}120M of 300M used · shared budget, 180M left/);
    assert.match(result.out, /Hy4\.1 Flash +0 of 900M used · shared budget, 180M left/);
    const asJson = await run(["--json"], { fetch: fake.fetch });
    assert.equal(asJson.code, 0, asJson.err);
    const view = JSON.parse(asJson.out);
    assert.equal(view.budget.sharePct, 40);
    assert.equal(view.models[0].used, 120_000_000);
  });

  it("ENG-1121: a guard-latched account on an old service (null limit fields, no budget) falls back to the catalogue allowance", async () => {
    const GUARD_LINE = "deepseek fair-use limit reached for this test. you're back on the standard weekly allowance until mon 00:00 UTC.";
    const usage = {
      plan: "max",
      deepseekCapState: { state: "capped", reason: "guard", guardLatched: true, notice: GUARD_LINE },
      models: [
        {
          model: "deepseek/deepseek-v4.1-flash-1214",
          name: "DeepSeek",
          realLimit: null,
          usedAtPlanMix: null,
          realTokens: 629_600_000,
        },
      ],
      resetsAt: RESET,
    };
    const plans = {
      plans: [{ id: "max", name: "Max", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realTokensPerWeek: 2_000_000_000 }] }],
      fastPlans: [],
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "max" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.ok(result.out.includes(`  ${GUARD_LINE}\n`), result.out);
    assert.match(result.out, /DeepSeek {4}629\.6M of 2000M used/);
    assert.doesNotMatch(result.out, /4\.7B|4660M|4\.66B/);
  });

  it("ENG-1121: an old-service guard-latched row with a restated usedAtPlanMix shows realTokens, not the restatement", async () => {
    const GUARD_LINE = "deepseek fair-use limit reached for this test. you're back on the standard weekly allowance until mon 00:00 UTC.";
    const usage = {
      plan: "max",
      deepseekCapState: { state: "capped", reason: "guard", guardLatched: true, notice: GUARD_LINE },
      models: [
        {
          model: "deepseek/deepseek-v4.1-flash-1214",
          name: "DeepSeek",
          realLimit: 2_000_000_000,
          usedAtPlanMix: 4_660_000_000,
          realTokens: 629_600_000,
        },
      ],
      resetsAt: RESET,
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "max" } },
      "GET /v1/usage": { status: 200, body: usage },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.ok(result.out.includes(`  ${GUARD_LINE}\n`), result.out);
    assert.match(result.out, /DeepSeek {4}629\.6M of 2000M used/);
    assert.doesNotMatch(result.out, /4\.7B|4660M|4\.66B/);
  });

  it("ENG-1121: a new-service uncapped row with top-up pack usage keeps the plan-only usedAtPlanMix", async () => {
    const DEEPSEEK_UNCAPPED_LINE = "deepseek: no weekly cap during this test.";
    const usage = {
      plan: "plus",
      deepseekCapState: { state: "uncapped", notice: DEEPSEEK_UNCAPPED_LINE },
      models: [
        {
          model: "deepseek/deepseek-v4.1-flash-1214",
          name: "DeepSeek",
          realLimit: 300_000_000,
          usedAtPlanMix: 120_000_000,
          realTokens: 150_000_000,
        },
      ],
      resetsAt: RESET,
    };
    const plans = {
      plans: [{ id: "plus", name: "Plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realTokensPerWeek: 300_000_000 }] }],
      fastPlans: [],
    };
    const fake = fakeFetch({
      "GET /v1/me": { status: 200, body: { login: "sina", plan: "plus" } },
      "GET /v1/usage": { status: 200, body: usage },
      "GET /v1/plans": { status: 200, body: plans },
    });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /DeepSeek {4}120M of 300M used/);
    assert.doesNotMatch(result.out, /150M/);
    assert.doesNotMatch(result.out, /no weekly cap|uncapped|unlimited/i);
  });

  it("ENG-1121: edge cases: fastPlans and me.plan lookup, absent realTokens fallback, non-guard capped notice, zero allowance", () => {
    const plans = {
      plans: [],
      fastPlans: [{ id: "plus", name: "Plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", realTokensPerWeek: 300_000_000 }] }],
    };
    // tier from me.plan, allowance from fastPlans
    const fast = usageView(
      { login: "sina", plan: "plus" },
      { deepseekCapState: { state: "uncapped", notice: "no cap" }, models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: null, usedAtPlanMix: null, realTokens: 12_000_000 }] },
      plans,
    );
    assert.equal(fast.notice, undefined);
    assert.equal(fast.models[0]!.used, 12_000_000);
    assert.equal(fast.models[0]!.limit, 300_000_000);
    // realTokens absent: existing usedAtPlanMix fallback is kept
    const fallback = usageView(
      { login: "sina", plan: "plus" },
      { deepseekCapState: { state: "uncapped" }, models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: null, usedAtPlanMix: 7_000_000 }] },
      plans,
    );
    assert.equal(fallback.models[0]!.used, 7_000_000);
    assert.equal(fallback.models[0]!.limit, 300_000_000);
    // capped without guard: not a test state, notice printed verbatim, existing row behaviour
    const capped = usageView(
      { login: "sina", plan: "plus" },
      {
        deepseekCapState: { state: "capped", reason: "ended", notice: "test ended" },
        budget: { usedUnits: 17_307_000, limitUnits: 19_230_000, left: 30_000_000, sharePct: 90 },
        models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 5_000_000, realTokens: 99_000_000 }],
      },
      plans,
    );
    assert.equal(capped.notice, "test ended");
    assert.equal(capped.models[0]!.used, 5_000_000);
    assert.ok(capped.budget, "a capped non-guard state keeps its budget");
    assert.match(usageText(capped), /Weekly budget:/);
    // zero catalogue allowance is ignored: limit stays null
    const zero = usageView(
      { login: "sina", plan: "plus" },
      { deepseekCapState: { state: "uncapped" }, models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: null, usedAtPlanMix: null, realTokens: 1_000 }] },
      { plans: [{ id: "plus", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", realTokensPerWeek: 0 }] }] },
    );
    assert.equal(zero.models[0]!.limit, null);
    assert.match(usageText(zero), /DeepSeek {4}1k used this week/);
  });

});
