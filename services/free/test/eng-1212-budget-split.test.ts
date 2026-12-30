import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFreeConfig } from "../src/config.js";
import { countedFactor, countedLimit, planBudget, planBudgetRealTokens, planSharesBudget } from "../src/plans.js";
import { ULTRAFAST_MODEL } from "../src/models.js";
import { budgetMessage, budgetModelSplit, budgetRefusal, decide } from "../src/plan-limits.js";

/**
 * ENG-1212: a paid user on Starter (shared weekly budget) hit a 402 plan_limit on DeepSeek while
 * Hy4 had spent most of the shared budget. The refusal must name the shared weekly budget and the
 * per-model split of what spent it, in the week's own real tokens and cache share (as /usage
 * shows them) plus the split as shares only (Ash review, 30 Dec: no second token figure that
 * could disagree with /usage). Status code and details stay exactly as they were.
 */

const MODEL = "deepseek/deepseek-v4.1-flash-1214";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const KIMI = "moonshotai/kimi-k3.1-pro";
const NOW = Date.parse("2026-11-04T12:00:00Z");
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

describe("ENG-1212: the shared weekly budget names the per-model split", () => {
  const cfg = config();
  const factor = countedFactor(cfg.cachedTokenWeight);
  // The customer's week: DeepSeek 4.48M real (1.17M counted, 93.2% cached) and Hy4.1 133M real
  // (~5.59M counted) spent Starter's shared 66.7M budget; the week's own real tokens 137.48M.
  const customerCounted = { [MODEL]: 1_170_000, [HY4]: 5_590_000 };
  const customerWeek = { share: 0.932, realUsed: 137_480_000 };
  const customer = (counted: Record<string, number> = customerCounted, week: { share: number | null; realUsed: number } | undefined = customerWeek) =>
    decide({ plan: "starter", requested: MODEL, counted, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week });

  it("the exact ENG-1212 case: Starter, 137M real tokens at 93.2% cached, DeepSeek 24% / Hy4.1 76% of the budget", () => {
    const decision = customer();
    assert.equal(decision.kind, "refuse");
    if (decision.kind !== "refuse") return;
    assert.equal(decision.status, 402);
    assert.equal(decision.code, "plan_limit");
    // The first sentence keeps the week's own real total and cache share (/usage's numbers) and
    // then gives the split as shares only. Shares: DeepSeek 18.25M x 1 of the budget's cost
    // (18.25M + 87.2M x 0.667 = 76.4M) = 24%; Hy4.1 76% (counted draw at the plan mix, scaled to
    // the budget's own 100%).
    const firstSentence = "Your Starter week is used up: 137M real tokens, 93.2% cached. Shared weekly budget: DeepSeek 24%, Hy4.1 76%. Your week resets Mon 00:00 UTC.";
    assert.ok(decision.message.startsWith(firstSentence), decision.message);
    // No token counts in the split (only the week's own total), so nothing disagrees with /usage.
    assert.doesNotMatch(decision.message, /~|18\.3M|87\.2M|4\.48M|133M/, decision.message);
    // The rest of the low-cache text is unchanged.
    assert.match(decision.message, /At this cache rate the same work costs about 1\.4x more tokens\./);
    assert.ok(decision.message.includes("How to fix it, with worked examples: https://dl.new/caching"), decision.message);
    // No plan figure (Sina, 15 Dec): not Starter's 62M / 100M / 20M, not the 66.7M budget.
    assert.doesNotMatch(decision.message, /62M|100M Hy4|20M GLM|66\.7M|\$7 a month/);
    // Details keep their exact shape.
    assert.equal(decision.details.reason, "budget");
    assert.equal(decision.details.plan, "starter");
    assert.equal(decision.details.model, MODEL);
    assert.equal(decision.details.budgetLimitUnits, planBudget("starter", cfg).countedUnits);
    assert.equal(typeof decision.details.budgetUsedUnits, "number");
    assert.equal(typeof decision.details.resetsAt, "string");
    assert.equal(typeof decision.details.retryAfterSeconds, "number");
    assert.deepEqual(decision.details.rates, { deepseek: 1, hy4: 0.667, glm: 3.33 });
    assert.equal(decision.details.fallback, false);
    assert.deepEqual(Object.keys(decision.details).sort(), ["budgetLimitUnits", "budgetUsedUnits", "fallback", "model", "plan", "rates", "reason", "resetsAt", "retryAfterSeconds", "upgradePlan", "upgradeUrl"]);
    assert.equal(decision.details.upgradePlan, "plus");
    assert.equal(decision.details.upgradeUrl, "https://dl.new/upgrade");
  });

  it("the same refusal asked for GLM or Hy4.1 names the same split", () => {
    for (const asked of [HY4, GLM]) {
      const decision = decide({ plan: "starter", requested: asked, counted: customerCounted, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week: customerWeek });
      assert.equal(decision.kind, "refuse", asked);
      const message = decision.kind === "refuse" ? decision.message : "";
      assert.ok(message.startsWith("Your Starter week is used up: 137M real tokens, 93.2% cached. Shared weekly budget: DeepSeek 24%, Hy4.1 76%."), `${asked}: ${message}`);
      assert.equal(decision.kind === "refuse" && decision.details.model, asked);
    }
  });

  it("budgetModelSplit: fixed order DeepSeek, Hy4, GLM, counted draw at the plan mix and budget shares", () => {
    const budget = planBudget("starter", cfg);
    const split = budgetModelSplit("starter", customerCounted, budget, cfg);
    assert.deepEqual(split.map((s) => s.name), ["DeepSeek", "Hy4.1", "GLM"]);
    assert.deepEqual(split.map((s) => s.model), [MODEL, HY4, GLM]);
    // Real tokens are counted / countedFactor, the same rule as the budget's usedReal.
    assert.ok(Math.abs(split[0]!.realTokens - 1_170_000 / factor) < 1e-6);
    assert.ok(Math.abs(split[1]!.realTokens - 5_590_000 / factor) < 1e-6);
    assert.equal(split[2]!.realTokens, 0);
    // Share = real x rate / budget real units.
    assert.ok(Math.abs(split[0]!.share - (split[0]!.realTokens * 1) / budget.realUnits) < 1e-9);
    assert.ok(Math.abs(split[1]!.share - (split[1]!.realTokens * (2 / 3)) / budget.realUnits) < 1e-9);
    assert.equal(split[2]!.share, 0);
    // Kimi is never in the split (ENG-310).
    assert.ok(!split.some((s) => s.model === KIMI));
    // A one-model plan lists only its own budget model.
    assert.deepEqual(budgetModelSplit("lite", { [MODEL]: 1_000 }, planBudget("lite", cfg), cfg).map((s) => s.name), ["DeepSeek"]);
    // The old alias keys (1017, hy4-flash) still land on the same rows (canonicalModelId).
    const legacy = budgetModelSplit("starter", { "deepseek/deepseek-v4.1-flash-1017": 1_170_000, "tencent/hy4-flash": 5_590_000 }, budget, cfg);
    assert.ok(Math.abs(legacy[0]!.realTokens - 1_170_000 / factor) < 1e-6);
    assert.ok(Math.abs(legacy[1]!.realTokens - 5_590_000 / factor) < 1e-6);
  });

  it("a model that spent nothing is not named, and shares never pass the budget's own", () => {
    // DeepSeek spent the whole budget and nothing else spent anything (Hy4.1 and GLM absent from
    // the week's meters): the one named model carries the whole percentage.
    const starterBudget = planBudget("starter", cfg).countedUnits;
    const alone = customer({ [MODEL]: starterBudget + 100 }, { share: 0.595, realUsed: 46_000_000 });
    assert.equal(alone.kind, "refuse");
    const aloneMessage = alone.kind === "refuse" ? alone.message : "";
    assert.ok(aloneMessage.startsWith("Your Starter week is used up: 46M real tokens, 59.5% cached. Shared weekly budget: DeepSeek 100%. Your week resets Mon 00:00 UTC."), aloneMessage);
    assert.doesNotMatch(aloneMessage, /Hy4|GLM/, aloneMessage);
    // Three models sharing a week: Hy4.1 and GLM took the budget while DeepSeek took a little.
    const mixCounted = { [MODEL]: 100_000, [HY4]: 4_000_000, [GLM]: 600_000 };
    const mixed = customer(mixCounted, { share: 0.93, realUsed: 1_560_000 + 62_400_000 + 9_360_000 });
    assert.equal(mixed.kind, "refuse");
    const message = mixed.kind === "refuse" ? mixed.message : "";
    const shares = /Shared weekly budget: DeepSeek (\d+)%, Hy4\.1 (\d+)%, GLM (\d+)%\./.exec(message);
    assert.ok(shares, message);
    // The three add up to the budget's own 100%; DeepSeek (the least spent) has the smallest share.
    assert.equal(Number(shares![1]) + Number(shares![2]) + Number(shares![3]), 100, message);
    assert.ok(Number(shares![1]) < Number(shares![3]) && Number(shares![3]) < Number(shares![2]), message);
    // A tiny DeepSeek spend (1 counted token) still shows 1%, not 0%: Hy4.1 alone spent the
    // budget (100M real x 0.667 = 66.7M), and DeepSeek's 1 counted token is a 0% share rounded up.
    const tiny = customer({ [MODEL]: 1, [HY4]: countedLimit(100_000_000, cfg.cachedTokenWeight) }, { share: 0.93, realUsed: 133_000_000 });
    assert.equal(tiny.kind, "refuse");
    const tinyMessage = tiny.kind === "refuse" ? tiny.message : "";
    assert.ok(tinyMessage.startsWith("Your Starter week is used up: 133M real tokens, 93% cached. Shared weekly budget: DeepSeek 1%, Hy4.1 99%. "), tinyMessage);
  });

  it("a below-mix week still names the split, and the shares never add past the budget's own 100%", () => {
    const plus = { plan: "plus" as const, fallback: false, deepseekAvailable: true, config: cfg, now: NOW };
    const under = { [MODEL]: Math.round(30_000_000 * factor) + 1, [HY4]: Math.round(405_000_000 * factor) + 1 };
    // 30M + 405M x 0.667 = 300M spent of 300M: the plain shares DeepSeek 10%, Hy4.1 90% add up to
    // 100% (they sit at the cap, so they are not scaled).
    const decision = decide({ ...plus, requested: MODEL, counted: under, week: { share: 0.95, realUsed: 30_000_000 + 405_000_000 } });
    assert.equal(decision.kind, "refuse");
    assert.equal(decision.kind === "refuse" && decision.details.reason, "budget");
    const message = decision.kind === "refuse" ? decision.message : "";
    assert.ok(message.startsWith("Your Plus week is used up: 435M real tokens, 95% cached. Shared weekly budget: DeepSeek 10%, Hy4.1 90%. "), message);
    assert.match(message, /At this cache rate the same work costs about 1\.1x more tokens\. How to fix it, with worked examples: https:\/\/dl\.new\/caching/);
    // 30M + 420M x 0.667 = 310M spent of 300M: 100% used; plain shares 10% + 93% would pass it, so
    // they are scaled in proportion: DeepSeek 10%, Hy4.1 90% (3 / 28 of 100: 9.7 / 90.3).
    const over = { [MODEL]: Math.round(30_000_000 * factor) + 1, [HY4]: Math.round(420_000_000 * factor) + 1 };
    const scaled = decide({ ...plus, requested: MODEL, counted: over, week: { share: 0.95, realUsed: 30_000_000 + 420_000_000 } });
    const scaledMessage = scaled.kind === "refuse" ? scaled.message : "";
    assert.ok(scaledMessage.startsWith("Your Plus week is used up: 450M real tokens, 95% cached. Shared weekly budget: DeepSeek 10%, Hy4.1 90%. "), scaledMessage);
  });

  it("a one-model plan (Lite, Fast) keeps the old low-cache string byte for byte", () => {
    const liteCap = countedLimit(25_000_000, cfg.cachedTokenWeight);
    const lite = decide({ plan: "lite", requested: MODEL, counted: { [MODEL]: liteCap }, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week: { share: 0.595, realUsed: 6_150_000 } });
    assert.equal(
      lite.kind === "refuse" ? lite.message : "",
      "Your Lite week is used up: 6.15M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC. At this cache rate the same work costs about 7x more tokens. How to fix it, with worked examples: https://dl.new/caching",
    );
    const fastCap = countedLimit(40_000_000, cfg.cachedTokenWeight);
    const fast = decide({ plan: "fast20", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: fastCap }, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week: { share: 0.595, realUsed: 6_150_000 } });
    assert.equal(
      fast.kind === "refuse" ? fast.message : "",
      "Your Fast $20 week is used up: 6.15M real tokens, 59.5% cached. Your week resets Mon 00:00 UTC. At this cache rate the same work costs about 7x more tokens. How to fix it, with worked examples: https://dl.new/caching",
    );
    assert.equal(planSharesBudget("lite"), false);
    assert.equal(planSharesBudget("fast20"), false);
    assert.equal(planSharesBudget("starter"), true);
  });

  it("the at/above-mix message on a shared plan gives the shares-only split; Lite and Fast do not", () => {
    const plus = { plan: "plus" as const, fallback: false, deepseekAvailable: true, config: cfg, now: NOW };
    const cap = countedLimit(300_000_000, cfg.cachedTokenWeight);
    const atMix = decide({ ...plus, requested: MODEL, counted: { [MODEL]: cap }, week: { share: 0.96, realUsed: 290_000_000 } });
    const message = atMix.kind === "refuse" ? atMix.message : "";
    assert.ok(message.startsWith("Weekly budget used: 100% (DeepSeek 100%). 300M DeepSeek, or 450M Hy4.1, or 90M GLM a week"), message);
    // The split part carries no token counts: only the allowance lines and "Kimi still has ~4M".
    assert.ok(!message.includes("Spent:"), message);
    assert.doesNotMatch(message.slice(message.indexOf(".") + 1, message.indexOf(").") + 1), /~/, message);
    assert.match(message, /Upgrade to Max for 1B DeepSeek a week/);
    // Without week numbers the plan mix stands in for the split too.
    const noWeek = decide({ ...plus, requested: MODEL, counted: { [MODEL]: cap } });
    assert.ok((noWeek.kind === "refuse" ? noWeek.message : "").startsWith("Weekly budget used: 100% (DeepSeek 100%). "));
    // Spent by Hy4.1 and GLM (the Matt case): only the models that spent are named.
    const others = decide({ ...plus, requested: MODEL, counted: { [HY4]: 20_000_000, [GLM]: 2_000_000 } });
    assert.ok((others.kind === "refuse" ? others.message : "").startsWith("Weekly budget used: 100% (Hy4.1 67%, GLM 33%). "));
    // Lite: no split, no shared-budget words.
    const liteCap = countedLimit(25_000_000, cfg.cachedTokenWeight);
    const lite = decide({ plan: "lite", requested: MODEL, counted: { [MODEL]: liteCap }, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week: { share: 0.96, realUsed: 24_000_000 } });
    const liteMessage = lite.kind === "refuse" ? lite.message : "";
    assert.ok(liteMessage.startsWith("Weekly budget used: 100%. 25M DeepSeek a week."), liteMessage);
    assert.ok(!liteMessage.startsWith("Weekly budget used: 100% ("), liteMessage);
    assert.doesNotMatch(liteMessage, /Hy4|GLM|shared/, liteMessage);
    // Fast: no split either (its one model is the Ultra Fast entry, the plan's whole allowance).
    const fastCap = countedLimit(40_000_000, cfg.cachedTokenWeight);
    const fast = decide({ plan: "fast20", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: fastCap }, fallback: false, deepseekAvailable: true, config: cfg, now: NOW, week: { share: 0.96, realUsed: 39_000_000 } });
    const fastMessage = fast.kind === "refuse" ? fast.message : "";
    assert.ok(fastMessage.startsWith("DeepSeek V4.1 Flash Ultra Fast weekly limit reached, resumes Mon 00:00 UTC"), fastMessage);
    assert.doesNotMatch(fastMessage, /Hy4|GLM|shared|weekly budget/, fastMessage);
  });

  it("budgetRefusal without counted keeps the old message; budgetMessage without a split keeps its shape", () => {
    const budget = planBudget("starter", cfg);
    const meter = { model: MODEL, name: "DeepSeek V4.1 Flash 1214", counted: 4_000_000, limit: 3_974_200, realLimit: 62_000_000 };
    const refused = budgetRefusal("starter", meter, budget.countedUnits, budget, NOW, cfg, false);
    assert.equal(refused.kind, "refuse");
    assert.ok(refused.message.startsWith("Weekly budget used: 100%. 62M DeepSeek, or 100M Hy4.1, or 20M GLM a week. DeepSeek, Hy4.1 and GLM share it"), refused.message);
    assert.ok(!refused.message.includes(" Spent:"), refused.message);
    assert.ok(!refused.message.startsWith("Weekly budget used: 100% ("), refused.message);
    // The direct budgetMessage call (no split) is unchanged.
    assert.equal(
      budgetMessage(planBudgetRealTokens("starter", cfg), planBudgetRealTokens("starter", cfg), NOW, "starter", cfg),
      "Weekly budget used: 100%. 62M DeepSeek, or 100M Hy4.1, or 20M GLM a week. DeepSeek, Hy4.1 and GLM share it (a GLM token costs 3.33 times a DeepSeek one, a Hy4.1 token less), so one model can use it all while another stays under 100%. Kimi is separate. Resets Mon 00:00 UTC (in 4d 12h).",
    );
    // budgetMessage given shares prints them in parentheses after the share (shared plan only).
    assert.ok(budgetMessage(planBudgetRealTokens("plus", cfg), planBudgetRealTokens("plus", cfg), NOW, "plus", cfg, undefined, undefined, undefined, undefined, undefined, "DeepSeek 24%, Hy4.1 76%").startsWith("Weekly budget used: 100% (DeepSeek 24%, Hy4.1 76%). 300M DeepSeek"));
    assert.ok(budgetMessage(planBudgetRealTokens("lite", cfg), planBudgetRealTokens("lite", cfg), NOW, "lite", cfg, undefined, undefined, undefined, undefined, undefined, "DeepSeek 100%").startsWith("Weekly budget used: 100%. 25M DeepSeek"));
  });
});
