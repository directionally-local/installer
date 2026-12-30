import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, NOW, openaiResponse, responsesUsage, sse, usage, type OpenRouterHandler, type Service, openRelayCompletion, openRelayUsage } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { approxTokens, countedFactor, countedLimit, planBudget, planBudgetMeter, planBudgetRealTokens, planBudgetUsed, planCost, planLimitFor, planLimits, PLAN_DEFAULTS, usdPerMillionReal } from "../src/plans.js";
import { ULTRAFAST_MODEL, creditPrices, modelById } from "../src/models.js";
import { decide, fallbackNotice, limitMessage, SHARED_BUDGET_HINT, stillAvailableLine, switchHint, timeLeft, warningFor, withNotices } from "../src/plan-limits.js";
import { bonusBlock, canGrantOneMore, measuredRunRate, projectedSpend, weeksLeft, BONUS_ENDS_AT } from "../src/gpt6-bonus.js";
import { SAFEGUARD_MODEL } from "../src/presend-guard.js";
import { toAnthropicStream } from "../src/anthropic.js";
import { bonusAccountView, planLimitsView } from "../src/plan-usage.js";
import { weekEnd, weekStart } from "../src/week.js";
import { adminCookie } from "./admin-web.js";

/**
 * dl.new's paid plans (plans.ts, plan-limits.ts, plan-route.ts): fixed weekly limits per model in
 * counted tokens, the fallback to DeepSeek with its notice, the 80% warning, the clear limit
 * error, the end of free tokens, the per-model meters the dashboard reads, and the GPT-6 launch
 * bonus behind its setting.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const SOL = "gpt-6.1-sol";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on" };
const DAY = 86_400_000;
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

let ips = 0;
const ip = () => `10.7.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}, options: { userEmail?: boolean } = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars }, options);
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, admin, token };
}

/** Makes account 100 a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), headers, body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

async function contentOf(response: Response): Promise<string> {
  const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
  return body.choices[0]!.message.content;
}

async function usageOf(service: Service, token: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/v1/usage", { token, ip: ip() });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

describe("paid plans: the numbers", () => {
  it("converts real tokens to counted at the 95.5% mix: x0.0641 at cachedTokenWeight 0.02", () => {
    assert.equal(Math.round(countedFactor(0.02) * 1e6) / 1e6, 0.0641);
    assert.equal(countedLimit(62_000_000, 0.02), 3_974_200);
    const limits = Object.fromEntries((["starter", "plus", "max"] as const).map((plan) => [plan, planLimits(plan, config()).map((limit) => [limit.model, limit.realTokens, limit.countedTokens])]));
    assert.deepEqual(limits, {
      starter: [
        [MODEL, 62_000_000, 3_974_200],
        [HY4, 100_000_000, 6_410_000],
        [GLM, 20_000_000, 1_282_000],
      ],
      plus: [
        [MODEL, 300_000_000, 19_230_000],
        [KIMI, 1_500_000, 96_150],
        [HY4, 450_000_000, 28_845_000],
        [GLM, 90_000_000, 5_769_000],
      ],
      max: [
        [MODEL, 1_000_000_000, 64_100_000],
        [KIMI, 4_000_000, 256_400],
        [HY4, 1_500_000_000, 96_150_000],
        [GLM, 300_000_000, 19_230_000],
      ],
    });
    // Every standard plan carries both launch models on their own caps (ENG-287).
    for (const key of ["hy4", "glm"] as const) {
      assert.ok(Object.keys(PLAN_DEFAULTS).some((setting) => setting.endsWith(`.${key}`)));
    }
  });

  it("follows the live cachedTokenWeight and the runtime settings", () => {
    assert.equal(countedLimit(62_000_000, 0.1), Math.round(62_000_000 * (0.955 * 0.1 + 0.045)));
    const changed = config({ PLAN_TOKENS_STARTER_DEEPSEEK: "70000000" });
    assert.equal(planLimits("starter", changed)[0]!.realTokens, 70_000_000);
    // 0 takes a model out of a plan.
    assert.deepEqual(planLimits("plus", config({ PLAN_TOKENS_PLUS_KIMI: "0" })).map((limit) => limit.model), [MODEL, HY4, GLM]);
    assert.deepEqual(planLimits("plus", config({ PLAN_TOKENS_PLUS_GLM: "0" })).map((limit) => limit.model), [MODEL, KIMI, HY4]);
  });

  it("costs a fully used Max more than $80 a month: DeepSeek alone at the measured cost", () => {
    const measured = (model: string) => (model === MODEL ? 0.019 : usdPerMillionReal(creditPrices(modelById(model)!)));
    const max = planCost("max", config(), measured);
    // 1B x $0.019 = $19 a week, $82.33 a month; Kimi's own 4M (ENG-310) on Open Relay x $0.249 = $1.00 a week, $4.32 a month.
    assert.equal(Math.round(max.lines[0]!.usdPerMonth * 100) / 100, 82.33);
    assert.equal(Math.round(max.lines[1]!.usdPerMonth * 100) / 100, 4.32);
    assert.ok(max.usdPerMonth > 80);
    const atList = planCost("max", config(), (model) => usdPerMillionReal(creditPrices(modelById(model)!)));
    assert.equal(Math.round(atList.lines[0]!.usdPerMonth * 100) / 100, 52.76);
  });

  it("writes the copy as specified", () => {
    assert.equal(approxTokens(62_000_000), "~62M");
    assert.equal(approxTokens(1_500_000), "~1.5M");
    assert.equal(approxTokens(450_000_000), "~450M");
    assert.equal(fallbackNotice("Kimi K3.1", "DeepSeek V4.1 Flash 1214"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    // NOW is a Wednesday at 12:00 UTC: Monday 00:00 is 4 days and 12 hours away.
    assert.equal(timeLeft(NOW, Date.UTC(2026, 10, 9)), "4d 12h");
    assert.equal(
      limitMessage("DeepSeek V4.1 Flash 1214", NOW, { plan: "plus", realTokens: 300_000_000 }),
      "DeepSeek V4.1 Flash 1214 weekly limit reached, resumes Mon 00:00 UTC (in 4d 12h). Upgrade to Plus for ~300M/week: dl.new/upgrade",
    );
    // On a standard plan's one budget a model cap is a safety net, not a weekly limit of its own.
    assert.equal(
      limitMessage("Hy4.1 Flash", NOW, undefined, true),
      "Hy4.1 Flash safety cap reached for this week (inside your one weekly budget). Resets Mon 00:00 UTC (in 4d 12h).",
    );
    // The way back in, as a refusal writes it (ENG-369).
    assert.equal(switchHint(KIMI), "switch your model to moonshotai/kimi-k3.1-pro");
    const warning = warningFor({ model: MODEL, name: "DeepSeek V4.1 Flash 1214", counted: 3_200_000, limit: 3_974_200, realLimit: 62_000_000 });
    assert.equal(warning, "DeepSeek V4.1 Flash 1214: 80% used (~49.9M of ~62M at 95.5% caching). ~12.1M left until Mon 00:00 UTC.");
    assert.equal(warningFor({ model: MODEL, name: "x", counted: 3_000_000, limit: 3_974_200, realLimit: 62_000_000 }), undefined);
  });

  it("decides: serve, fall back to DeepSeek, or refuse", () => {
    const cfg = config();
    const base = { plan: "plus" as const, fallback: true, deepseekAvailable: true, config: cfg, now: NOW };
    assert.equal(decide({ ...base, requested: KIMI, counted: {} }).kind, "serve");
    // Kimi at its own weekly allowance (1.5M real, 96,150 counted on Plus) falls back to DeepSeek.
    const fell = decide({ ...base, requested: KIMI, counted: { [KIMI]: 96_150 } });
    assert.deepEqual(fell.kind === "serve" && [fell.model, fell.fellBack, fell.fallbackNotice], [MODEL, true, "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214."]);
    // Kimi's allowance is its own (ENG-310): a weekly limit, not a safety cap inside the budget.
    // The refusal also says what is still served and how to use it (ENG-369).
    const off = decide({ ...base, fallback: false, requested: KIMI, counted: { [KIMI]: 96_150 } });
    assert.equal(
      off.kind === "refuse" && off.message,
      "Kimi K3.1 weekly limit reached, resumes Mon 00:00 UTC (in 4d 12h). DeepSeek V4.1 Flash 1214 still has ~300M left: switch your model to deepseek/deepseek-v4.1-flash-1214. Upgrade to Max for ~4M/week: dl.new/upgrade",
    );
    // One budget: DeepSeek at its whole allowance is over the week for the budget models (ENG-281).
    const both = decide({ ...base, requested: HY4, counted: { [MODEL]: 19_230_000 } });
    assert.equal(both.kind === "refuse" && both.code, "plan_limit");
    assert.equal(both.kind === "refuse" && both.details.reason, "budget");
    const top = decide({ ...base, plan: "max", requested: MODEL, counted: { [MODEL]: 64_100_000 } });
    assert.equal(top.kind === "refuse" && top.details.reason, "budget");
    assert.deepEqual(top.kind === "refuse" && top.details.rates, { deepseek: 1, hy4: 0.667, glm: 3.33 }, "no Kimi in the budget's rates (ENG-310)");
    // The budget names what is still served: Kimi is outside it (ENG-310), so it still has room.
    assert.equal(
      top.kind === "refuse" && top.message,
      "Weekly budget used: 100%. Spent: DeepSeek ~1000M. 1B DeepSeek, or 1.5B Hy4.1, or 300M GLM a week, plus 4M Kimi on top. DeepSeek, Hy4.1 and GLM share it (a GLM token costs 3.33 times a DeepSeek one, a Hy4.1 token less), so one model can use it all while another stays under 100%. Kimi is separate. Resets Mon 00:00 UTC (in 4d 12h). Kimi K3.1 still has ~4M left: switch your model to moonshotai/kimi-k3.1-pro.",
    );
    const starter = decide({ ...base, plan: "starter", requested: KIMI, counted: {} });
    assert.equal(
      starter.kind === "refuse" && starter.message,
      "Kimi K3.1 isn't in your Starter plan, which includes DeepSeek V4.1 Flash 1214 and Hy4.1 Flash and GLM 5.3 Flash. Upgrade to Plus to use it: dl.new/upgrade",
    );
    // A launch model at its cap falls back to DeepSeek with the notice; with fallback off, it refuses.
    // At the cap the budget is exactly spent (ENG-334), so this is the per-model path with the budget off.
    const noBudget = { ...base, config: { ...cfg, planBudgetOn: false } };
    const hy4 = decide({ ...noBudget, requested: HY4, counted: { [HY4]: 28_845_000 } });
    assert.deepEqual(hy4.kind === "serve" && [hy4.model, hy4.fellBack, hy4.fallbackNotice], [MODEL, true, "Hy4.1 Flash used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214."]);
    const hy4Off = decide({ ...noBudget, fallback: false, requested: HY4, counted: { [HY4]: 28_845_000 } });
    assert.equal(hy4Off.kind === "refuse" && hy4Off.code, "plan_limit");
  });

  it("ENG-428: the budget refusal explains the one shared budget and that Kimi is separate", () => {
    const cfg = config();
    const plus = { plan: "plus" as const, fallback: false, deepseekAvailable: true, config: cfg, now: NOW };
    // Hy4 and GLM spent the shared budget while DeepSeek's own bar is far from full: the case Matt saw.
    const refused = decide({ ...plus, requested: MODEL, counted: { [HY4]: 20_000_000, [GLM]: 2_000_000 } });
    assert.equal(refused.kind === "refuse" && refused.details.reason, "budget");
    const message = refused.kind === "refuse" ? refused.message : "";
    // ENG-1212: the refusal opens with who spent the shared budget (no week numbers here, so the
    // counted draw at the plan mix: Hy4.1 ~312M and GLM ~31.2M, 20M and 2M counted).
    assert.ok(message.startsWith("Weekly budget used: 100%. Spent: Hy4.1 ~312M, GLM ~31.2M. "), message);
    assert.ok(message.includes(SHARED_BUDGET_HINT), message);
    // All five facts a developer reading this in a terminal needs.
    assert.match(message, /DeepSeek, Hy4.1 and GLM share it/, message);
    assert.match(message, /a GLM token costs 3\.33 times a DeepSeek one, a Hy4.1 token less/, message);
    assert.match(message, /one model can use it all while another stays under 100%/, message);
    assert.match(message, /Kimi is separate/, message);
    assert.ok(message.startsWith("Weekly budget used: 100%."), message);
    // Still one sentence's worth of extra text, not a paragraph.
    assert.ok(message.length < 520, `${message.length}: ${message}`);
  });

  it("ENG-490: a below-mix cache week gets its own numbers, never a bigger plan's figure", () => {
    const cfg = config();
    const plus = { plan: "plus" as const, fallback: false, deepseekAvailable: true, config: cfg, now: NOW };
    const cap = countedLimit(300_000_000, cfg.cachedTokenWeight);
    // Sina's rule (15 Dec 10:08, final): a 59.5%-cached week that spent Plus's week gets their own
    // numbers, the cache rate as the reason, then where the fix is. No plan figure at all below the
    // mix, no "Upgrade to Max for 1B/week", no plan pitch.
    const low = decide({ ...plus, requested: MODEL, counted: { [MODEL]: cap }, week: { share: 0.595, realUsed: 46_000_000 } });
    assert.equal(low.kind, "refuse");
    const lowMessage = low.kind === "refuse" ? low.message : "";
    // ENG-1212: Plus shares its weekly budget, so the first sentence names the shared budget and
    // the per-model split of what spent it: all DeepSeek (the one model counted), its counted draw
    // at the plan mix ~300M, the whole 300M budget.
    assert.ok(
      lowMessage.startsWith(
        "Your Plus weekly budget is used up: DeepSeek ~300M (shared weekly budget: 100% used; DeepSeek 100%). Your week resets Mon 00:00 UTC. At this cache rate the same work costs about 7x more tokens. How to fix it, with worked examples: https://dl.new/caching",
      ),
      lowMessage,
    );
    // No plan pitch and no upgrade figure (Sina, 15 Dec 10:08). ENG-1212: the split names what
    // was spent (DeepSeek ~300M here), never a bigger plan's allowance or the "or 300M Hy4.1" menu.
    assert.doesNotMatch(lowMessage, /\$20 a month|62M|1B|450M|90M|300M Hy4|or 300M|1\.5M Kimi a week/, lowMessage);
    // What still serves is a fact about this plan, not a pitch, so it stays.
    assert.match(lowMessage, /Kimi K3\.1 still has/, lowMessage);
    assert.doesNotMatch(lowMessage, /Upgrade to Max|\b1B\b|Weekly budget used/, lowMessage);
    assert.doesNotMatch(lowMessage, /450M|90M/, lowMessage);
    // The Fast line's single model is its whole week, and gets the same sentence.
    const fastCap = countedLimit(40_000_000, cfg.cachedTokenWeight);
    const fast = decide({ plan: "fast20", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: fastCap }, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week: { share: 0.595, realUsed: 6_150_000 } });
    assert.equal(
      fast.kind === "refuse" ? fast.message : "",
      "Your Fast $20 week is used up: 6.15M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC. At this cache rate the same work costs about 7x more tokens. How to fix it, with worked examples: https://dl.new/caching",
    );
    // At or above the 95.5% mix the plan's own figure is true, so the copy is unchanged.
    for (const share of [0.955, 0.96, 0.99]) {
      const atMix = decide({ ...plus, requested: MODEL, counted: { [MODEL]: cap }, week: { share, realUsed: 290_000_000 } });
      assert.match(atMix.kind === "refuse" ? atMix.message : "", /^Weekly budget used: 100%/, `${share}`);
      assert.match(atMix.kind === "refuse" ? atMix.message : "", /Upgrade to Max for 1B DeepSeek a week/);
    }
    // Just below it, the explanation appears.
    const under = decide({ ...plus, requested: MODEL, counted: { [MODEL]: cap }, week: { share: 0.95, realUsed: 290_000_000 } });
    assert.match(
      under.kind === "refuse" ? under.message : "",
      /^Your Plus weekly budget is used up: DeepSeek ~300M \(shared weekly budget: 100% used; DeepSeek 100%\)\. Your week resets Mon 00:00 UTC\. At this cache rate the same work costs about 1\.1x more tokens\. How to fix it, with worked examples: https:\/\/dl\.new\/caching Kimi K3\.1 still has ~1\.5M left/,
      under.kind === "refuse" ? under.message : "",
    );
    // No week's numbers (an older caller): the line stays as it was.
    const noWeek = decide({ ...plus, requested: MODEL, counted: { [MODEL]: cap } });
    assert.match(noWeek.kind === "refuse" ? noWeek.message : "", /^Weekly budget used: 100%/);
    // Kimi's allowance is its own (ENG-310): no cache explanation on it, even on a low-cache week.
    const kimi = decide({ ...plus, requested: KIMI, counted: { [KIMI]: 96_150 }, week: { share: 0.595, realUsed: 46_000_000 } });
    assert.doesNotMatch(kimi.kind === "refuse" ? kimi.message : "", /How to fix it|cache rate/, kimi.kind === "refuse" ? kimi.message : "");
  });

  it("ENG-369: a cap-hit refusal names the model that hit its cap and what is still served", () => {
    const cfg = config();
    const max = { plan: "max" as const, fallback: false, deepseekAvailable: true, config: cfg, now: NOW };
    // DeepSeek's week is spent (the budget with it); Kimi is outside the budget and still has room.
    const deepseek = decide({ ...max, requested: MODEL, counted: { [MODEL]: 64_100_000 } });
    assert.equal(deepseek.kind, "refuse");
    assert.match(deepseek.kind === "refuse" ? deepseek.message : "", /^Weekly budget used: 100%/);
    assert.match(deepseek.kind === "refuse" ? deepseek.message : "", /Kimi K3\.1 still has ~4M left: switch your model to moonshotai\/kimi-k3\.1-pro/);
    // Kimi at its own limit, DeepSeek with room: the refusal names Kimi and points at DeepSeek.
    const kimi = decide({ ...max, requested: KIMI, counted: { [KIMI]: 256_400 } });
    assert.equal(kimi.kind, "refuse");
    assert.match(kimi.kind === "refuse" ? kimi.message : "", /^Kimi K3\.1 weekly limit reached/);
    assert.match(kimi.kind === "refuse" ? kimi.message : "", /DeepSeek V4\.1 Flash 1214 still has ~1B left: switch your model to deepseek\/deepseek-v4\.1-flash-1214/);
    // The shared budget has the final say (review): GLM has spent 90% of Max's budget and Kimi is at
    // its cap, so DeepSeek has only what the budget leaves at its rate (~100M), not its whole cap.
    const budget = planBudget("max", cfg);
    const glmSpent = Math.round(budget.countedUnits * 0.9 / (10 / 3));
    assert.equal(planBudgetUsed("max", { [GLM]: glmSpent }, cfg), Math.round(budget.countedUnits * 0.9));
    const tight = decide({ ...max, requested: KIMI, counted: { [KIMI]: 256_400, [GLM]: glmSpent } });
    assert.equal(tight.kind, "refuse");
    assert.match(tight.kind === "refuse" ? tight.message : "", /DeepSeek V4\.1 Flash 1214 still has ~100M left: switch your model to deepseek\/deepseek-v4\.1-flash-1214/);
    assert.doesNotMatch(tight.kind === "refuse" ? tight.message : "", /~1B/);
    // Both at their limit: nothing is claimed to be left.
    const both = decide({ ...max, requested: KIMI, counted: { [MODEL]: 64_100_000, [KIMI]: 256_400 } });
    assert.equal(both.kind, "refuse");
    assert.doesNotMatch(both.kind === "refuse" ? both.message : "", /still has/);
    assert.equal(stillAvailableLine("max", { [MODEL]: 64_100_000, [KIMI]: 256_400 }, cfg, KIMI), undefined);
  });
});

describe("ENG-334: the budget is exactly what the published figures buy", () => {
  const cfg = config();

  it("Plus: 450M Hy4 or 90M GLM counted alone spends the whole 300M budget", () => {
    assert.equal(planBudgetRealTokens("plus", cfg), 300_000_000);
    const budget = planBudget("plus", cfg);
    for (const [model, real] of [[HY4, 450_000_000], [GLM, 90_000_000]] as const) {
      const used = planBudgetUsed("plus", { [model]: countedLimit(real, cfg.cachedTokenWeight) }, cfg);
      assert.ok(Math.abs(used - budget.countedUnits) <= 1, `${model}: ${used} vs ${budget.countedUnits}`);
    }
  });

  it("Starter: 66,666,667 real units, and each published cap fits inside it", () => {
    assert.equal(planBudgetRealTokens("starter", cfg), 66_666_667);
    const budget = planBudget("starter", cfg);
    for (const [model, real] of [[HY4, 100_000_000], [GLM, 20_000_000]] as const) {
      const used = planBudgetUsed("starter", { [model]: countedLimit(real, cfg.cachedTokenWeight) }, cfg);
      assert.ok(Math.abs(used - budget.countedUnits) <= 1, `${model}: ${used} vs ${budget.countedUnits}`);
    }
    // DeepSeek at its own 62M cap is refused by its safety cap, not by the budget.
    const deepseek = decide({ plan: "starter", requested: MODEL, counted: { [MODEL]: countedLimit(62_000_000, cfg.cachedTokenWeight) }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(deepseek.kind, "refuse");
    assert.match(deepseek.kind === "refuse" ? deepseek.message : "", /safety cap/);
    assert.notEqual(deepseek.kind === "refuse" && deepseek.details.reason, "budget");
  });

  it("Starter: DeepSeek at its cap plus enough GLM is refused by the budget", () => {
    const counted = { [MODEL]: countedLimit(62_000_000, cfg.cachedTokenWeight), [GLM]: 100_000 };
    const decision = decide({ plan: "starter", requested: MODEL, counted, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(decision.kind, "refuse");
    assert.equal(decision.kind === "refuse" && decision.details.reason, "budget");
  });

  it("never writes the budget's rounded size in a refusal", () => {
    const counted = { [MODEL]: countedLimit(62_000_000, cfg.cachedTokenWeight), [GLM]: 100_000 };
    const decision = decide({ plan: "starter", requested: MODEL, counted, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    const message = decision.kind === "refuse" ? decision.message : "";
    assert.doesNotMatch(message, /66\.7M|67M/);
  });
});

describe("paid plans: through the API", () => {
  it("meters a Starter account per model in counted tokens, and stops it at the limit with the upgrade line", async () => {
    const { service, token } = await world();
    await subscribe(service, "starter");
    // 4,000,000 prompt tokens, 3,800,000 of them cached: 200,000 fresh + 76,000 for the cache + 10 out.
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10, 3_800_000)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    let view = await usageOf(service, token);
    assert.equal(view.plan, "starter");
    // ENG-985: /v1/usage names what each budget model counts at in the shared budget (Kimi never).
    assert.deepEqual(view.budgetRates, { [MODEL]: "1x", [HY4]: "0.667x", [GLM]: "3.33x" });
    const deepseek = view.models.find((model: Record<string, unknown>) => model.model === MODEL);
    assert.equal(deepseek.countedUsed, 276_010);
    assert.equal(deepseek.countedLimit, 3_974_200);
    assert.equal(deepseek.realLimit, 62_000_000);
    assert.equal(deepseek.cachingPct, 95);
    assert.equal(view.totals.cachedCountedAs, 76_000);
    assert.equal(view.tools[0].tool, "autopilot");
    // Past the limit: the clear error, with the time left and Plus.
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    // ENG-490 (Sina, 15 Dec): this week cached at 47.5%, below the 95.5% mix, so the refusal is the
    // user's own numbers and the cache explanation, never Starter's 62M or Plus's 300M.
    // ENG-1212: Starter shares its weekly budget, so the first sentence names the shared weekly
    // budget and the model that spent it: DeepSeek's counted draw at the plan mix, ~66.7M, the
    // whole 66.7M budget (the cached share is what makes it cost about 8x that in real tokens).
    assert.equal(
      error.message,
      "Your Starter weekly budget is used up: DeepSeek ~66.7M (shared weekly budget: 100% used; DeepSeek 100%). Your week resets Mon 00:00 UTC. At this cache rate the same work costs about 8x more tokens. How to fix it, with worked examples: https://dl.new/caching",
    );
    assert.equal(error.upgradeUrl, "https://dl.new/upgrade");
    // Monday 00:00 UTC: a new week.
    service.clock.now = Date.UTC(2026, 10, 9);
    const again = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await chat(service, again, MODEL)).status, 200);
    view = await usageOf(service, again);
    assert.equal(view.models[0].countedUsed, 4_000_010);
  });

  it("ENG-985: a Fast-only account has no shared budget, so /v1/usage budgetRates is empty", async () => {
    const { service, token } = await world();
    await service.account(100).applySubscription({ subscriptionId: "sub_fast", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
    assert.equal(await service.account(100).setPlanTier("fast60"), true);
    const view = await usageOf(service, token);
    assert.deepEqual(view.budgetRates, {});
  });

  it("keeps Kimi out of Starter, with the provider_limit shape pointing at DeepSeek", async () => {
    const { service, token } = await world();
    await subscribe(service, "starter");
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "provider_limit");
    assert.equal(error.reason, "not_in_plan");
    assert.equal(error.alternative, MODEL);
    assert.equal(service.calls.openrelay.length, 0);
  });

  it("words a paused provider for a paying plan without free-tier language", async () => {
    const { service, token } = await world({ OPENRELAY_STATUS: "paused" });
    await subscribe(service, "plus");
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "provider_limit");
    assert.equal(error.reason, "paused");
    assert.doesNotMatch(error.message, /free/i, error.message);
    assert.match(error.message, /Kimi K3\.1 is unavailable right now\./);
  });

  it("serves Plus its Kimi past the old Pro ration, then falls back to DeepSeek with the notice in the answer", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    // 120,000 fresh tokens: more than the 100,000 counted Kimi tokens this test gives the plan.
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(120_000, 10)));
    const first = await chat(service, token, KIMI);
    assert.equal(first.status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    const second = await chat(service, token, KIMI);
    assert.equal(second.status, 200);
    assert.equal(service.calls.openrelay.length, 1, "DeepSeek served");
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(second.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    assert.equal(second.headers.get("x-dl-fallback"), MODEL, "the model that answered, not the Kimi asked for");
    // ENG-1136: the notice is in the header only; the answer is the model's own.
    assert.equal(await contentOf(second), "hi");
    const view = await usageOf(service, token);
    assert.equal(view.models.find((model: Record<string, unknown>) => model.model === MODEL).failovers, 1);
    assert.equal(view.totals.failovers, 1);
    service.directory();
    const row = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as any).db.prepare("SELECT model, failover, asked_model FROM requests WHERE github_id = 100 ORDER BY id").all();
    assert.deepEqual(row.map((r: any) => [r.model, r.failover, r.asked_model]), [[KIMI, 0, KIMI], [MODEL, 1, KIMI]]);
  });

  it("refuses at Kimi's limit when the person turned the fallback off", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    const set = await service.request("POST", "/v1/plan/fallback", { token, ip: ip(), body: { on: false } });
    assert.equal(set.status, 200);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(120_000, 10)));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    assert.equal(error.message, "Kimi K3.1 weekly limit reached, resumes Mon 00:00 UTC (in 4d 12h). DeepSeek V4.1 Flash 1214 still has ~300M left: switch your model to deepseek/deepseek-v4.1-flash-1214. Upgrade to Max for ~4M/week: dl.new/upgrade");
    assert.equal(error.fallback, false);
    assert.equal(service.calls.luminal.length, 0);
  });

  it("carries the notice in x-dl-notice only, and the stream's first chunk is the provider's own (ENG-1136)", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(120_000, 10)));
    await chat(service, token, KIMI);
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] }), JSON.stringify({ choices: [], usage: luminalUsage(100, 1) })]));
    const response = await chat(service, token, KIMI, { stream: true });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    const text = await response.text();
    const first = JSON.parse(text.split("\n\n")[0]!.slice("data: ".length));
    assert.equal(first.choices[0].delta.content, "ok", "the provider's own first chunk, not a notice lead");
    assert.equal(text.includes("[dl.new]"), false);
    // Through the Anthropic translation the answer is the same provider text, with no notice block.
    const translated = await new Response(toAnthropicStream(new Response(text).body!, { model: "claude-sonnet-4", thinking: false, stopSequences: [] })).text();
    assert.match(translated, /"text_delta","text":"ok"/);
    assert.equal(translated.includes("[dl.new]"), false);
  });

  it("warns once a week at 80% of the one budget, in the header and by email", async () => {
    const { service, token } = await world({ RESEND_API_KEY: "re_test" });
    await service.directory().setEmail(100, "alice@example.com", false, NOW);
    await subscribe(service, "starter");
    // 3,420,010 counted is 80% of the 4,273,333 budget: the 80% warning's threshold.
    service.setLuminal(() => completion(luminalUsage(3_420_000, 10)));
    const first = await chat(service, token, MODEL);
    assert.equal(first.headers.get("x-dl-notice"), null, "0% when it was reserved");
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    const second = await chat(service, token, MODEL);
    // ENG-1136: the warning is in x-dl-notice only; the answer stays the model's own.
    const notice = second.headers.get("x-dl-notice") ?? "";
    assert.equal(notice, "Weekly budget: 80% used. 62M DeepSeek, or 100M Hy4.1, or 20M GLM a week. Resets Mon 00:00 UTC.");
    assert.equal(await contentOf(second), "hi");
    await service.settle();
    const third = await chat(service, token, MODEL);
    assert.equal(await contentOf(third), "hi", "once a week");
    const rows = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as any).db.prepare("SELECT kind, period, status FROM user_emails").all();
    assert.deepEqual(rows.map((r: any) => r.kind).sort(), ["plan_80", "welcome"], JSON.stringify(rows));
    const sent = service.calls.resend.filter((call) => String(call.body.subject).includes("of this week's budget used"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.body.subject, "80% of this week's budget used");
    assert.match(String(sent[0]!.body.text), /you've used 80% of this week's budget\. it resets mon 00:00 utc\./);
    // ENG-428: the email explains the one shared budget too, so 80% doesn't read as one model's bar.
    assert.match(String(sent[0]!.body.text), /your deepseek, hy4 and glm models share that one budget, each model.s own bar a ceiling inside it/);
    assert.match(String(sent[0]!.body.text), /your plan: 62M DeepSeek, or 100M Hy4.1, or 20M GLM a week\./);
    // The 80% warning shows only the percentage used: never the budget's token count, in the
    // answer, the subject or the body (a Starter account must not read "~53.4M of ~66.7M").
    for (const text of [notice, String(sent[0]!.body.subject), String(sent[0]!.body.text)]) {
      assert.doesNotMatch(text, /66\.7M|67M/, `the 80% warning shows a budget token count: ${text}`);
    }
  });

  it("does not warn on a model's safety cap under the one budget: Hy4-only at 60% of its cap", async () => {
    const { service, token } = await world({ RESEND_API_KEY: "re_test", DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "on" });
    await service.directory().setEmail(100, "alice@example.com", false, NOW);
    await subscribe(service, "plus");
    const hy4Cap = planLimitFor("plus", HY4, config())!;
    // 60% of the Hy4 cap. At Hy4's 2/3 rate that is 60% of the 300M budget, so the budget is not due.
    service.setDeepInfra(() => completion(luminalUsage(Math.floor(hy4Cap.countedTokens * 0.6), 10)));
    const first = await chat(service, token, HY4);
    assert.equal(first.status, 200);
    service.setDeepInfra(() => completion(luminalUsage(100, 10)));
    const second = await chat(service, token, HY4);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("x-dl-notice"), null, "a cap below the budget is not a budget warning");
    await service.settle();
    const rows = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as any).db.prepare("SELECT kind FROM user_emails").all();
    assert.equal(rows.some((r: any) => r.kind === "plan_80"), false, JSON.stringify(rows));
  });

  it("keeps dl Pro's old rules while paidPlans is off", async () => {
    const { service, token } = await world({ PAID_PLANS: "false" });
    await subscribe(service, "starter");
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10)));
    // Kimi is a Pro perk under the old rules; Starter wouldn't include it.
    assert.equal((await chat(service, token, KIMI)).status, 200);
  });

  it("maps Claude Code's model names to the plan's default model, and serves an open-model id the plan has", async () => {
    const { service, token } = await world({ TOOL_KEYS: "true" });
    await subscribe(service, "plus");
    const made = await service.request("POST", "/v1/keys", { token, ip: ip(), body: { name: "cc", kind: "tool" } });
    const key = ((await made.json()) as { key: string }).key;
    const message = (model: string) =>
      service.request("POST", "/anthropic/v1/messages", { ip: ip(), headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, body: { model, max_tokens: 100, metadata: { user_id: "user_1_account_2_session_abcdef12-3456" }, messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] } });
    assert.equal((await message("claude-sonnet-4-5")).status, 200);
    assert.equal(service.calls.luminal.at(-1)!.body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10)));
    assert.equal((await message(KIMI)).status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    const view = await usageOf(service, token);
    assert.ok(view.tools.some((row: Record<string, unknown>) => String(row.tool).startsWith("tool:")));
  });

  it("lists on /v1/models only what the plan serves: its own models, each on its own cap", async () => {
    const ids = async (tier?: "starter" | "plus" | "max") => {
      const { service, token } = await world({ TOOL_KEYS: "true", DEEPINFRA_API_KEY: "sk-di-test", DEEPINFRA_STATUS: "on" });
      if (tier) await subscribe(service, tier);
      const made = await service.request("POST", "/v1/keys", { token, ip: ip(), body: { name: "dl", kind: "tool" } });
      const key = ((await made.json()) as { key: string }).key;
      const response = await service.request("GET", "/v1/models", { token: key });
      assert.equal(response.status, 200);
      return ((await response.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
    };
    assert.deepEqual(await ids("starter"), [MODEL, GLM, HY4]);
    assert.deepEqual(await ids("plus"), [MODEL, KIMI, GLM, HY4]);
    assert.deepEqual(await ids("max"), [MODEL, KIMI, GLM, HY4]);
    assert.ok(!(await ids()).includes(KIMI), "no plan: no Kimi");
  });

  it("ends free tokens at freeEndsAt for non-paying accounts only", async () => {
    const { service } = await world();
    await service.signIn({ id: 200, login: "bob" });
    await subscribe(service, "starter", 200);
    service.clock.now = Date.UTC(2026, 11, 8);
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const bob = (await service.signIn({ id: 200, login: "bob" })).access_token;
    const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_required");
    assert.equal(error.message, "You don't have an active plan. Pick a plan at dl.new/pricing to keep going.");
    assert.equal((await chat(service, bob, MODEL)).status, 200, "paying");
    assert.equal((await chat(service, admin, MODEL)).status, 200, "admins");
    // A minute before, free tokens still work.
    const { service: before } = await world();
    before.clock.now = Date.UTC(2026, 11, 8) - 60_000;
    const early = (await before.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await chat(before, early, MODEL)).status, 200);
  });

  it("lists the plans publicly, with per-model limits and the bonus state", async () => {
    const { service } = await world();
    const response = await service.request("GET", "/v1/plans", { ip: ip() });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, any>;
    assert.deepEqual(
      body.plans.map((plan: Record<string, any>) => [plan.id, plan.models.map((model: Record<string, unknown>) => model.text)]),
      [
        [
          "lite",
          ["DeepSeek V4.1 Flash 1214 ~25M/week (95.5% caching applied)"],
        ],
        [
          "starter",
          [
            "DeepSeek V4.1 Flash 1214: up to 62M a week from the shared budget (95.5% caching applied)",
            "Hy4.1 Flash: up to 100M a week from the shared budget (95.5% caching applied)",
            "GLM 5.3 Flash: up to 20M a week from the shared budget (95.5% caching applied)",
          ],
        ],
        [
          "plus",
          [
            "DeepSeek V4.1 Flash 1214: up to 300M a week from the shared budget (95.5% caching applied)",
            "Kimi K3.1: 1.5M a week on top (95.5% caching applied)",
            "Hy4.1 Flash: up to 450M a week from the shared budget (95.5% caching applied)",
            "GLM 5.3 Flash: up to 90M a week from the shared budget (95.5% caching applied)",
          ],
        ],
        [
          "max",
          [
            "DeepSeek V4.1 Flash 1214: up to 1B a week from the shared budget (95.5% caching applied)",
            "Kimi K3.1: 4M a week on top (95.5% caching applied)",
            "Hy4.1 Flash: up to 1.5B a week from the shared budget (95.5% caching applied)",
            "GLM 5.3 Flash: up to 300M a week from the shared budget (95.5% caching applied)",
          ],
        ],
      ],
    );
    assert.equal(body.mix.countedFactor, 0.0641);
    assert.equal(body.bonus.enabled, false);
    // ENG-310: the budget's rates are DeepSeek, Hy4 and GLM only; Kimi is its own 1.5M / 4M a week.
    // ENG-454: Lite is DeepSeek only, so its budget lists DeepSeek's rate alone.
    for (const plan of body.plans as Array<Record<string, any>>) {
      if (plan.id === "lite") {
        assert.deepEqual(plan.budget.rates, { deepseek: 1 }, "Lite carries DeepSeek only");
        continue;
      }
      assert.deepEqual(plan.budget.rates, { deepseek: 1, hy4: 0.667, glm: 3.33 }, plan.id);
      assert.ok(!Object.keys(plan.budget.rates).includes("kimi"), plan.id);
    }
    const kimiOf = (id: string) => body.plans.find((plan: Record<string, any>) => plan.id === id).models.find((model: Record<string, unknown>) => model.model === KIMI);
    assert.equal(kimiOf("plus").realTokensPerWeek, 1_500_000);
    assert.equal(kimiOf("max").realTokensPerWeek, 4_000_000);
    assert.equal(kimiOf("starter"), undefined, "Starter has no Kimi");
  });
});

describe("Kimi K3.1: its own weekly allowance, outside the shared budget (ENG-310)", () => {
  const base = { plan: "plus" as const, fallback: true, deepseekAvailable: true, config: config(), now: NOW };
  // Plus: the budget is 300M real, 19,230,000 counted; Kimi's own allowance is 1.5M real, 96,150 counted.
  const BUDGET_SPENT = { [MODEL]: 19_230_000 };

  it("serves Kimi up to its 1.5M on Plus with the budget fully spent on DeepSeek", () => {
    const fresh = decide({ ...base, requested: KIMI, counted: BUDGET_SPENT });
    assert.deepEqual(fresh.kind === "serve" && [fresh.model, fresh.fellBack], [KIMI, false]);
    const nearly = decide({ ...base, requested: KIMI, counted: { ...BUDGET_SPENT, [KIMI]: 96_149 } });
    assert.deepEqual(nearly.kind === "serve" && [nearly.model, nearly.fellBack], [KIMI, false]);
    // The budget models are still refused with the budget's message.
    const deepseek = decide({ ...base, requested: MODEL, counted: { ...BUDGET_SPENT, [KIMI]: 50_000 } });
    assert.equal(deepseek.kind === "refuse" && deepseek.details.reason, "budget");
  });

  it("never counts Kimi against the budget", () => {
    const cfg = config();
    assert.equal(planBudgetUsed("plus", { [KIMI]: 96_150 }, cfg), 0);
    // 1,000 + 1,000 x 2/3 + 1,000 x 10/3 = 5,000, in exact fractions.
    const mixed = planBudgetUsed("max", { [MODEL]: 1_000, [KIMI]: 256_400, [HY4]: 1_000, [GLM]: 1_000 }, cfg);
    assert.ok(Math.abs(mixed - 5000) < 1e-6, String(mixed));
    assert.deepEqual(planBudget("plus", cfg).rates, { deepseek: 1, hy4: 2 / 3, glm: 10 / 3 });
    assert.deepEqual(planBudgetMeter("plus", cfg).rates, { [MODEL]: 1, [HY4]: 2 / 3, [GLM]: 10 / 3 });
    // The budget one token short of spent, with Kimi used up: DeepSeek still serves.
    const room = decide({ ...base, requested: MODEL, counted: { [MODEL]: 19_229_999, [KIMI]: 96_150 } });
    assert.deepEqual(room.kind === "serve" && room.model, MODEL);
  });

  it("falls back from Kimi at its limit to DeepSeek only while the budget has room, else the budget refusal", () => {
    const fell = decide({ ...base, requested: KIMI, counted: { [MODEL]: 1_000, [KIMI]: 96_150 } });
    assert.deepEqual(fell.kind === "serve" && [fell.model, fell.fellBack], [MODEL, true]);
    // The budget spent by Hy4 and GLM (not DeepSeek's own meter): the fallback is refused all the same.
    const spentByOthers = decide({ ...base, requested: KIMI, counted: { [KIMI]: 96_150, [HY4]: 28_845_000, [GLM]: 1_000_000 } });
    assert.equal(spentByOthers.kind === "refuse" && spentByOthers.details.reason, "budget");
    const refused = decide({ ...base, requested: KIMI, counted: { ...BUDGET_SPENT, [KIMI]: 96_150 } });
    assert.equal(refused.kind, "refuse");
    assert.equal(refused.kind === "refuse" && refused.code, "plan_limit");
    assert.equal(refused.kind === "refuse" && refused.details.reason, "budget");
    assert.equal(refused.kind === "refuse" && refused.message, "Weekly budget used: 100%. Spent: DeepSeek ~300M. 300M DeepSeek, or 450M Hy4.1, or 90M GLM a week, plus 1.5M Kimi on top. DeepSeek, Hy4.1 and GLM share it (a GLM token costs 3.33 times a DeepSeek one, a Hy4.1 token less), so one model can use it all while another stays under 100%. Kimi is separate. Resets Mon 00:00 UTC (in 4d 12h). Upgrade to Max for 1B DeepSeek a week: dl.new/upgrade");
  });

  it("serves Kimi through the API with the budget spent, without reserving against the budget", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    // Spend the budget on DeepSeek: 4M uncached tokens count ~4M, past 19.23M counted in five.
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10)));
    let spent = false;
    for (let i = 0; i < 8 && !spent; i++) {
      const response = await chat(service, token, MODEL);
      if (response.status !== 200) {
        const error = await errorOf(response);
        assert.equal(error.reason, "budget");
        // ENG-369: the refusal points at Kimi, outside the budget and still untouched.
        assert.match(error.message, /Kimi K3\.1 still has ~1\.5M left: switch your model to moonshotai\/kimi-k3\.1-pro/);
        spent = true;
      }
      await service.settle();
    }
    assert.ok(spent, "the budget is spent");
    const deepseekCalls = service.calls.luminal.length;
    // Kimi still serves from its own allowance (60,000 fresh tokens: 60,010 counted of 96,150).
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(60_000, 10)));
    const kimi = await chat(service, token, KIMI);
    assert.equal(kimi.status, 200, await kimi.clone().text());
    assert.equal(kimi.headers.get("x-dl-fallback"), null);
    assert.equal(service.calls.openrelay.length, 1);
    await service.settle();
    // Past Kimi's allowance the DeepSeek fallback would spend the budget, which is gone: the budget refusal.
    const past = await chat(service, token, KIMI);
    assert.equal(past.status, 200, "the second Kimi request still fits: its meter had room when it was reserved");
    await service.settle();
    const third = await chat(service, token, KIMI);
    assert.equal(third.status, 402);
    assert.equal((await errorOf(third)).reason, "budget");
    assert.equal(service.calls.openrelay.length, 2);
    assert.equal(service.calls.luminal.length, deepseekCalls, "no DeepSeek fallback past a spent budget");
  });
});

describe("ENG-331: planStackedUntil gives a listed account per-model caps", () => {
  const ACCOUNT = "100";
  const FUTURE = "2027-01-05T19:33:00Z";
  const PAST = "2026-01-01T00:00:00Z";
  const HY4_ENV = { DEEPINFRA_API_KEY: "k", DEEPINFRA_STATUS: "on" };

  /**
   * Spends 3M counted on DeepSeek and 2M on Hy4: past the 4,273,333 shared budget
   * (3M + 2M x 2/3 = 4.33M), under DeepSeek's 3,974,200 and Hy4's 6,410,000 per-model caps.
   */
  async function spendMixed(service: Service, token: string): Promise<void> {
    service.setLuminal(() => completion(luminalUsage(3_000_000, 0)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    service.setDeepInfra(() => completion(luminalUsage(2_000_000, 0)));
    assert.equal((await chat(service, token, HY4)).status, 200);
    await service.settle();
  }

  async function setStacked(service: Service, admin: string, until: string): Promise<void> {
    const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { planStackedUntil: { [ACCOUNT]: until } } });
    assert.equal(response.status, 200, await response.clone().text());
  }

  it("serves a listed account past the shared budget, under each per-model cap", async () => {
    const { service, admin, token } = await world(HY4_ENV);
    await subscribe(service, "starter");
    await setStacked(service, admin, FUTURE);
    await spendMixed(service, token);
    service.setLuminal(() => completion(luminalUsage(100, 0)));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
  });

  it("refuses the same usage for an unlisted account, as today", async () => {
    const { service, token } = await world(HY4_ENV);
    await subscribe(service, "starter");
    await spendMixed(service, token);
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 402);
    assert.equal((await errorOf(response)).reason, "budget");
  });

  it("refuses the same usage once the listed moment has passed", async () => {
    const { service, admin, token } = await world(HY4_ENV);
    await subscribe(service, "starter");
    await setStacked(service, admin, PAST);
    await spendMixed(service, token);
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 402);
    assert.equal((await errorOf(response)).reason, "budget");
  });
});

describe("the GPT-6 launch bonus: the projection", () => {
  const now = Date.UTC(2026, 11, 1);
  it("projects holders at $2/week to 31 Jan plus the GPT-6 run rate, against the remaining credit", () => {
    const weeks = weeksLeft(now, BONUS_ENDS_AT);
    assert.equal(Math.round(weeks * 100) / 100, 8.86);
    assert.equal(Math.round(projectedSpend({ holders: 100, weeklyUsd: 2, runRateUsdPerWeek: 300, now, endsAt: BONUS_ENDS_AT })), Math.round((200 + 300) * weeks));
    const input = { weeklyUsd: 2, runRateUsdPerWeek: 300, remainingCreditUsd: 4000, now, endsAt: BONUS_ENDS_AT };
    // (300 + 2n) x 8.857 < 4000  ⇔  n < 75.8: the 75th holder fits, the 76th doesn't.
    assert.equal(canGrantOneMore({ ...input, holders: 74 }), true);
    assert.equal(canGrantOneMore({ ...input, holders: 75 }), false);
    assert.equal(canGrantOneMore({ ...input, holders: 0, remainingCreditUsd: 0 }), false, "never on cash");
    assert.equal(canGrantOneMore({ ...input, holders: 0, now: BONUS_ENDS_AT }), false, "ends 31 Jan");
  });

  it("measures the run rate from this week's spend, at least a day in", () => {
    const monday = Date.UTC(2026, 10, 30);
    assert.equal(measuredRunRate(100, monday + 2 * DAY), 350);
    assert.equal(measuredRunRate(10, monday + 60_000), 70, "counted as a whole day");
  });

  it("is off by default, Autopilot only, paying only, after the wait, and never with no credit left", () => {
    const on = { ...config({ GPT6_BONUS: "true", GPT6_PRESEND_GUARD: "enforce" }) };
    const ok = { config: on, paying: true, paidSince: now - DAY, agent: undefined, remainingCreditUsd: 100, now };
    assert.equal(bonusBlock({ ...ok, config: config({ GPT6_PRESEND_GUARD: "enforce" }) }), "off");
    assert.equal(bonusBlock({ ...ok, config: { ...on, gpt6PresendGuard: "off" } }), "off", "the pre-send guard stays on");
    assert.equal(bonusBlock(ok), undefined);
    assert.equal(bonusBlock({ ...ok, paying: false }), "not_paying");
    assert.equal(bonusBlock({ ...ok, agent: "tool" }), "client");
    assert.equal(bonusBlock({ ...ok, agent: "claude-code" }), "client");
    assert.equal(bonusBlock({ ...ok, remainingCreditUsd: 0 }), "no_credit");
    assert.equal(bonusBlock({ ...ok, config: { ...on, gpt6BonusDelayHours: 48 } }), "waiting");
    assert.equal(bonusBlock({ ...ok, config: { ...on, gpt6BonusDelayHours: 24 } }), undefined);
    assert.equal(bonusBlock({ ...ok, now: BONUS_ENDS_AT }), "off");
    assert.equal(bonusBlock({ ...ok, config: { ...on, gpt6BonusEndsAt: undefined }, now: BONUS_ENDS_AT }), "off", "ends 31 Jan regardless");
  });
});

describe("the GPT-6 launch bonus: through the API", () => {
  async function bonusWorld(vars: Record<string, string> = {}) {
    const made = await world({ GPT6_BONUS: "true", GPT6_PRESEND_GUARD: "enforce", GPT6_GUARD_TIMEOUT_MS: "200", TOOL_KEYS: "true", ...vars });
    const openRouter: OpenRouterHandler = (body) =>
      body.model === SAFEGUARD_MODEL
        ? Response.json({ id: "sg", object: "chat.completion", model: SAFEGUARD_MODEL, choices: [{ index: 0, message: { role: "assistant", content: "0" } }], usage: usage(900, 30, 0, 0.0002) })
        : completion(usage(100, 10));
    made.service.setOpenRouter(openRouter);
    return made;
  }

  it("serves Sol on its own $2 meter to a paying Autopilot account, with output capped and the safety identifier sent", async () => {
    const { service, token } = await bonusWorld();
    await subscribe(service, "starter");
    const served = await chat(service, token, SOL, { max_tokens: 100_000 });
    assert.equal(served.status, 200, await served.clone().text());
    const call = service.calls.openai.at(-1)!;
    assert.equal(call.body.model, "gpt-6.1-sol");
    assert.ok(Number(call.body.max_output_tokens) <= 16_384);
    assert.ok(call.body.safety_identifier ?? call.body.user, "the per-user safety identifier");
    const view = await usageOf(service, token);
    assert.equal(view.bonus.granted, true);
    assert.ok(view.bonus.spentUsd >= 0 && view.bonus.leftUsd <= 2);
    assert.equal(view.models.some((model: Record<string, unknown>) => model.model === SOL), false, "not a plan bar");
    // A request that spends the $2 (1M fresh input at $2/M), then DeepSeek with the notice.
    service.setOpenAI(() => openaiResponse(responsesUsage(1_000_000, 10)));
    assert.equal((await chat(service, token, SOL)).status, 200);
    assert.equal((await usageOf(service, token)).bonus.leftUsd, 0);
    const fell = await chat(service, token, SOL);
    assert.equal(fell.status, 200);
    assert.equal(fell.headers.get("x-dl-notice"), "GPT-6 launch bonus used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    assert.equal(service.calls.luminal.length, 1);
  });

  it("answers a failover onto a used-up DeepSeek with the plan's limit, not upstream_unavailable", async () => {
    const { service, token } = await bonusWorld();
    await subscribe(service, "starter");
    // DeepSeek's week used up (Starter: 3,974,200 counted).
    service.setLuminal(() => completion(luminalUsage(4_000_000, 10)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    // OpenAI fails before any output: the failover to DeepSeek (Sol's fallback) can't reserve.
    service.setOpenAI(() => Response.json({ error: { message: "overloaded" } }, { status: 500 }));
    const refused = await chat(service, token, SOL);
    const error = await errorOf(refused);
    assert.equal(refused.status, 402, JSON.stringify(error));
    assert.equal(error.code, "plan_limit");
    assert.equal(error.model, MODEL);
    assert.match(error.message, /^DeepSeek V4\.1 Flash 1214 safety cap reached/);
  });

  it("refuses Sol to tool keys and to non-paying accounts, and Astra to everyone", async () => {
    const { service, token } = await bonusWorld();
    await subscribe(service, "plus");
    const made = await service.request("POST", "/v1/keys", { token, ip: ip(), body: { name: "cursor", kind: "tool" } });
    const key = ((await made.json()) as { key: string }).key;
    const viaTool = await chat(service, key, SOL, {}, { "user-agent": "Cursor/1.9" });
    assert.equal(viaTool.status, 402);
    const astra = await errorOf(await chat(service, token, "gpt-6-astra"));
    assert.equal(astra.code, "gpt_limit");
    assert.equal(astra.reason, "not_in_plan");
  });

  it("doesn't grant a new subscriber the bonus when the projection passes the remaining credit, and says it is fully claimed", async () => {
    // $10 of OpenAI credit left: 8+ weeks at $2 is more than that.
    const { service, token } = await bonusWorld({ OPENAI_CREDIT_USD: "10" });
    await subscribe(service, "starter");
    const refused = await chat(service, token, SOL);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.reason, "bonus_fully_claimed");
    assert.equal(service.calls.openai.length, 0);
    const plans = (await (await service.request("GET", "/v1/plans", { ip: ip() })).json()) as Record<string, any>;
    assert.equal(plans.bonus.enabled, true);
    assert.equal(plans.bonus.fullyClaimed, true);
    assert.equal(plans.bonus.fullyClaimedText, "GPT-6 launch bonus: fully claimed");
  });

  it("is refused while the setting is off (the default)", async () => {
    const { service, token } = await bonusWorld({ GPT6_BONUS: "false" });
    await subscribe(service, "starter");
    const error = await errorOf(await chat(service, token, SOL));
    assert.equal(error.code, "gpt_limit");
    assert.equal(error.reason, "bonus_off");
  });
});

describe("notices in a JSON answer", () => {
  it("leaves error answers alone", async () => {
    const error = Response.json({ error: { message: "x" } }, { status: 402 });
    assert.equal(await withNotices(error, ["n"], MODEL), error);
  });

  it("sets x-dl-notice and leaves the JSON body byte-for-byte unchanged (ENG-1136)", async () => {
    const raw = '{"id":"chatcmpl-1","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}';
    const response = new Response(raw, { status: 200, headers: { "content-type": "application/json" } });
    const wrapped = await withNotices(response, ["hello notice", "second"], MODEL);
    assert.equal(wrapped.status, 200);
    assert.equal(wrapped.headers.get("x-dl-notice"), "hello notice second");
    assert.equal(await wrapped.text(), raw);
    // The same when the message has no content at all (a tool-call answer).
    const toolRaw = '{"id":"c2","choices":[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{"id":"t","type":"function","function":{"name":"f","arguments":"{}"}}]}}]}';
    const tool = await withNotices(new Response(toolRaw, { status: 200, headers: { "content-type": "application/json" } }), ["hello notice"], MODEL);
    assert.equal(tool.headers.get("x-dl-notice"), "hello notice");
    assert.equal(await tool.text(), toolRaw);
  });
});

describe("notices in an SSE answer", () => {
  it("propagates a client cancel to the inner stream and leaves the body byte-for-byte unchanged (ENG-1098, ENG-1136)", async () => {
    let cancelReason: unknown;
    const encoder = new TextEncoder();
    const chunk = 'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n';
    const inner = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(chunk));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const response = new Response(inner, { status: 200, headers: { "content-type": "text/event-stream" } });
    const wrapped = await withNotices(response, ["hello notice"], MODEL);
    assert.equal(wrapped.status, 200);
    assert.equal(wrapped.headers.get("x-dl-notice"), "hello notice");
    const reader = wrapped.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstText = new TextDecoder().decode(first.value);
    assert.equal(firstText, chunk, "the first chunk is the provider's own, with no notice lead");
    assert.equal(firstText.includes("[dl.new]"), false, firstText);
    await reader.cancel("client-gone");
    assert.equal(cancelReason, "client-gone");
  });
});

describe("the dashboard's plan data (CONTRACT.md part B)", () => {
  const meters = { weekStart: Date.UTC(2026, 10, 2), models: [{ model: MODEL, counted: 3_200_000, prompt: 50_000_000, cached: 47_800_000, output: 300_000, requests: 40, failovers: 1, costUsd: 0.5, trialCounted: 0 }], days: [], tools: [], bonusUsd: 0.8, topup: { models: [], days: [], tools: [] } };
  const state = { tier: "starter" as const, seats: 1, plans: [], paidSince: NOW, fallback: true, counted: {}, bonusUsd: 0.8, trial: null, converting: false, freePlan: false, lapseStart: null, costTokensUsed: 0, costUsdUsed: 0, deepseekTestSpendUsd: 0, deepseekGuardLatched: false, deepseekTestLatchGuardUsd: 0, deepseekTestBudgetUnits: 0, deepseekTestCounted: 0 };
  it("gives one bar per plan model with its state", () => {
    const [bar] = planLimitsView({ state, meters, config: config(), now: NOW })!;
    assert.deepEqual(
      { ...bar, cachingShare: bar!.cachingShare },
      {
        model: MODEL,
        name: "DeepSeek V4.1 Flash 1214",
        tokensPerWeek: 62_000_000,
        countedTokensPerWeek: 3_974_200,
        countedUsed: 3_200_000,
        realUsed: 50_300_000,
        usedAtPlanMix: 49_921_997,
        cachingShare: 0.956,
        percent: 80,
        costGuard: { limitRealTokens: 120_000_000, usedRealTokens: 0, mode: "observe", binds: false },
        resetsAt: "2026-11-09T00:00:00.000Z",
        state: "warning",
      },
    );
    // ENG-512: the ENG-317 guard's week rides on the DeepSeek bar; binds once real tokens pass the cap.
    const over = planLimitsView({ state: { ...state, tier: "plus", costTokensUsed: 343_000_000 }, meters, config: config(), now: NOW })![0]!;
    assert.deepEqual(over.costGuard, { limitRealTokens: 343_000_000, usedRealTokens: 343_000_000, mode: "observe", binds: true });
    assert.equal(planLimitsView({ state: { ...state, tier: "none" }, meters, config: config(), now: NOW }), null);
  });
  it("shows the bonus only while it is on and granted", () => {
    assert.equal(bonusAccountView({ state, meters, config: config(), granted: true, now: NOW }), null);
    const view = bonusAccountView({ state, meters, config: config({ GPT6_BONUS: "true" }), granted: true, now: NOW })!;
    assert.deepEqual([view.usdPerWeek, view.usedUsd, view.leftUsd, view.until, view.label], [2, 0.8, 1.2, "2027-01-31", "launch bonus, through 31 Jan 2027"]);
  });
});

describe("ENG-504: a serve notice names the model asked for and the model that served", () => {
  /** The account's own SQLite database (the harness's FakeState). */
  function accountDb(service: Service, githubId = 100): { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } {
    service.account(githubId);
    return (service.namespaces.ACCOUNT!.instances.get(`gh:${githubId}`)!.state as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
  }

  /** This week's meter for a model, as if it were already spent. */
  function spendMeter(service: Service, model: string, counted: number, now = NOW): void {
    accountDb(service).prepare("INSERT OR REPLACE INTO model_usage (week_start, model, counted) VALUES (?, ?, ?)").run(weekStart(now), model, counted);
  }

  it("every standard plan's model, at its cap, names exactly that model and DeepSeek", () => {
    for (const plan of ["starter", "plus", "max"] as const) {
      // The budget off, so each model's own cap is what is exercised (the budget's refusal is separate).
      const cfg = { ...config(), planBudgetOn: false };
      const limits = planLimits(plan, cfg);
      for (const limit of limits) {
        if (limit.model === MODEL) continue;
        const fell = decide({ plan, requested: limit.model, counted: { [limit.model]: limit.countedTokens }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
        assert.equal(fell.kind, "serve", `${plan} ${limit.model} should fall back to DeepSeek`);
        if (fell.kind !== "serve") continue;
        assert.equal(fell.model, MODEL);
        assert.equal(fell.fellBack, true);
        assert.equal(fell.fallbackNotice, `${limit.name} used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.`);
        for (const other of limits) {
          if (other.model === limit.model || other.model === MODEL) continue;
          assert.ok(!fell.fallbackNotice!.includes(other.name), `${plan} ${limit.model}: the notice names ${other.name}: ${fell.fallbackNotice}`);
        }
      }
    }
  });

  it("Plus: Kimi used up does not touch a GLM request (the reported symptom)", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000", DEEPINFRA_API_KEY: "di-test", DEEPINFRA_STATUS: "on", DEEPINFRA_CREDIT_USD: "1000" });
    await subscribe(service, "plus");
    spendMeter(service, KIMI, countedLimit(100_000, 0.02));
    service.setDeepInfra(() => completion(luminalUsage(1_000, 10)));
    const response = await chat(service, token, GLM, {}, { "x-session-id": "glm-session" });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.deepinfra.length, 1, "GLM was served by its own provider");
    assert.equal(service.calls.luminal.length, 0, "DeepSeek was not asked to serve it");
    assert.equal(response.headers.get("x-dl-notice"), null, "no fallback notice for a model that served");
    assert.equal(response.headers.get("x-dl-fallback"), null);
    assert.equal(await contentOf(response), "hi");
  });

  it("names GLM, not another model, when GLM is the model at its cap", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_GLM: "100000", PLAN_BUDGET_ON: "false" });
    await subscribe(service, "plus");
    spendMeter(service, GLM, countedLimit(100_000, 0.02));
    const response = await chat(service, token, GLM);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("x-dl-notice"), "GLM 5.3 Flash used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    assert.equal(response.headers.get("x-dl-fallback"), MODEL, "DeepSeek answered, so it is named as the one that serves");
    assert.equal(await contentOf(response), "hi");
  });

  it("one model's shown notice does not silence another's: Kimi then GLM in one session", async () => {
    // The claim is per model and session, so Kimi's line must not stand in for GLM's (the
    // reported symptom would be exactly that: Kimi named where GLM is the model at its cap).
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000", PLAN_TOKENS_PLUS_GLM: "100000", PLAN_BUDGET_ON: "false" });
    await subscribe(service, "plus");
    spendMeter(service, KIMI, countedLimit(100_000, 0.02));
    spendMeter(service, GLM, countedLimit(100_000, 0.02));
    const headers = { "x-session-id": "mixed" };
    assert.equal((await chat(service, token, KIMI, {}, headers)).headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    const glm = await chat(service, token, GLM, {}, headers);
    assert.equal(glm.status, 200, await glm.clone().text());
    assert.equal(glm.headers.get("x-dl-notice"), "GLM 5.3 Flash used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    // And each is still shown only once.
    assert.equal((await chat(service, token, KIMI, {}, headers)).headers.get("x-dl-notice"), null);
    assert.equal((await chat(service, token, GLM, {}, headers)).headers.get("x-dl-notice"), null);
  });

  it("shows the serve notice once per session, then again in a new session", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    spendMeter(service, KIMI, countedLimit(100_000, 0.02));
    const first = await chat(service, token, KIMI, {}, { "x-session-id": "session-1" });
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    assert.equal(first.headers.get("x-dl-fallback"), MODEL);
    // The next tool call in the same session: the model is still DeepSeek, but the line is not repeated.
    const second = await chat(service, token, KIMI, {}, { "x-session-id": "session-1" });
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("x-dl-notice"), null, "not printed before every tool call's answer");
    assert.equal(second.headers.get("x-dl-fallback"), MODEL, "the client still learns which model answered");
    // A new session says it again.
    const fresh = await chat(service, token, KIMI, {}, { "x-session-id": "session-2" });
    assert.equal(fresh.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
  });

  it("without a session id, shows it once a day per model", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    spendMeter(service, KIMI, countedLimit(100_000, 0.02));
    const first = await chat(service, token, KIMI);
    assert.equal(first.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    const second = await chat(service, token, KIMI);
    assert.equal(second.headers.get("x-dl-notice"), null);
    // Tomorrow it is said again (a new run, the fact still true).
    service.clock.now += DAY;
    const next = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await chat(service, next, KIMI)).headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
  });

  it("says it again once the week rolls over (the claim is week-scoped)", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    spendMeter(service, KIMI, countedLimit(100_000, 0.02));
    const first = await chat(service, token, KIMI, {}, { "x-session-id": "long-run" });
    assert.equal(first.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
    assert.equal((await chat(service, token, KIMI, {}, { "x-session-id": "long-run" })).headers.get("x-dl-notice"), null);
    // Monday 00:00 UTC: a new plan week, a new meter and a new claim, even for the same session.
    const nextWeek = weekEnd(NOW);
    service.clock.now = nextWeek;
    spendMeter(service, KIMI, countedLimit(100_000, 0.02), nextWeek);
    const next = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const again = await chat(service, next, KIMI, {}, { "x-session-id": "long-run" });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(again.headers.get("x-dl-notice"), "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash 1214.");
  });
});

describe("paid plans: /v1/me proModels (ENG-886)", () => {
  const me = async (service: Service, token: string) => (await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as Record<string, any>;

  it("says Kimi is included on Plus and Max with the plan's allowance, and never calls it a dl Pro perk", async () => {
    const { service, token } = await world();
    // A free account with no plan: not included; pointed at the plans that carry Kimi.
    const free = (await me(service, token)).proModels[0];
    assert.deepEqual(
      { id: free.id, available: free.available, usdPerWeek: free.usdPerWeek, approxTokensPerWeek: free.approxTokensPerWeek, ration: free.ration, text: free.text },
      { id: KIMI, available: false, usdPerWeek: null, approxTokensPerWeek: null, ration: null, text: "Kimi K3.1 is on Plus (1.5M tokens a week) and Max (4M tokens a week). See the plans: https://dl.new/pricing" },
    );
    // Starter has no Kimi either.
    await subscribe(service, "starter", 100);
    assert.equal((await me(service, token)).proModels[0].available, false);
    // Plus includes Kimi with its own 1.5M weekly allowance.
    await subscribe(service, "plus", 100);
    const plus = (await me(service, token)).proModels[0];
    assert.deepEqual(
      { id: plus.id, available: plus.available, usdPerWeek: plus.usdPerWeek, approxTokensPerWeek: plus.approxTokensPerWeek, ration: plus.ration, text: plus.text },
      { id: KIMI, available: true, usdPerWeek: null, approxTokensPerWeek: 1_500_000, ration: null, text: "Kimi K3.1 is included with your plan: 1.5M tokens a week (resets Mon 00:00 UTC)." },
    );
    assert.doesNotMatch(JSON.stringify(await me(service, token)), /dl Pro/);
    // Max: 4M a week.
    await subscribe(service, "max", 100);
    const max = (await me(service, token)).proModels[0];
    assert.equal(max.available, true);
    assert.equal(max.approxTokensPerWeek, 4_000_000);
    assert.equal(max.text, "Kimi K3.1 is included with your plan: 4M tokens a week (resets Mon 00:00 UTC).");
  });
});
