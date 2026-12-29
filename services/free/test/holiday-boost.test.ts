import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL } from "../src/models.js";
import { PLAN_DEFAULTS, capacityBudget, capacityLimits, costRefusal, countedLimit, holidayBoostAt, paidBoostMultiplier, planBudget, planBudgetRealTokens, planCostCeiling, planLimits } from "../src/plans.js";
import { GPT6_BONUS_DEFAULTS } from "../src/gpt6-bonus.js";
import { planAllowanceText, capacityAllowanceText, budgetWarning } from "../src/plan-prices.js";
import { planCatalog, planLimitsView, planUsageView } from "../src/plan-usage.js";
import { decide } from "../src/plan-limits.js";
import { planExtraFor } from "../src/plan-extra.js";
import { weekStart } from "../src/week.js";
import { readFreeConfig } from "../src/config.js";
import { applyOverrides, parseSettingsUpdate, readOverrides } from "../src/runtime-config.js";

const START = Date.parse("2026-12-24T16:00:00Z"); // Dec 25 00:00 SGT
const END = Date.parse("2027-01-01T16:00:00Z");   // Jan 2 00:00 SGT
const BOOST = { startAt: START, endAt: END, multiplier: 2 };
const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const base = { ...PLAN_DEFAULTS, ...GPT6_BONUS_DEFAULTS, cachedTokenWeight: 0.02, paidPlans: true, planCostGuard: "observe" as const, planCostGuardByPlan: {}, planBudgetOn: true };
const cfgBoost = { ...base, holidayBoost: BOOST };
const cfgOff = { ...base, holidayBoost: null };
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const statePlus = { tier: "plus", seats: 1, counted: {}, fallback: true, plans: [{ tier: "plus", seats: 1 }], budgetDrawnUnits: 0, costTokensUsed: 0, cacheShare: null } as any;
const meters = { models: [], weekStart: START, days: [], tools: [], bonusUsd: 0 } as any;
const BOOSTISO = { startAt: "2026-12-24T16:00:00Z", endAt: "2027-01-01T16:00:00Z", multiplier: 2 };

function limitFor(limits: readonly any[], model: string): any {
  const found = limits.find((l) => l.model === model || l.id === model || l.modelId === model);
  assert.ok(found, `missing model ${model}`);
  return found;
}

function findPlan(catalog: any, tier: string): any {
  const plans = catalog.plans;
  if (Array.isArray(plans)) {
    const found = plans.find((p: any) => p.tier === tier || p.id === tier || p.name === tier);
    assert.ok(found, `missing plan ${tier}`);
    return found;
  }
  const found = plans?.[tier];
  assert.ok(found, `missing plan ${tier}`);
  return found;
}

function findFast(catalog: any, tier: string): any {
  const plans = catalog.fastPlans;
  if (Array.isArray(plans)) {
    const found = plans.find((p: any) => p.tier === tier || p.id === tier || p.name === tier);
    assert.ok(found, `missing fast plan ${tier}`);
    return found;
  }
  const found = plans?.[tier];
  assert.ok(found, `missing fast plan ${tier}`);
  return found;
}

function findModelEntry(container: any, model: string): any {
  const models = container?.models ?? container;
  if (Array.isArray(models)) {
    const found = models.find((m: any) => m.model === model || m.id === model || m.modelId === model);
    assert.ok(found, `missing model ${model}`);
    return found;
  }
  const found = models?.[model];
  assert.ok(found, `missing model ${model}`);
  return found;
}

function textOf(entry: any): string {
  return String(entry?.text ?? entry?.allowanceText ?? entry?.label ?? entry?.description ?? JSON.stringify(entry));
}

describe("boundaries", () => {
  it("applies the boost only in [startAt, endAt)", () => {
    assert.equal(paidBoostMultiplier(cfgBoost, START - 1), 1);
    assert.equal(paidBoostMultiplier(cfgBoost, START), 2);
    assert.equal(paidBoostMultiplier(cfgBoost, END - 1), 2);
    assert.equal(paidBoostMultiplier(cfgBoost, END), 1);
    assert.deepEqual(holidayBoostAt(cfgBoost, START), { multiplier: 2, startAt: START, endsAt: END });
    assert.equal(holidayBoostAt(cfgBoost, START - 1), undefined);
    assert.equal(holidayBoostAt(cfgOff, START), undefined);
  });

  it("scales plus DeepSeek limits at the boundaries", () => {
    assert.equal(limitFor(planLimits("plus", cfgBoost, undefined, START - 1), DEEPSEEK_MODEL).realTokens, 300_000_000);
    assert.equal(limitFor(planLimits("plus", cfgBoost, undefined, START), DEEPSEEK_MODEL).realTokens, 600_000_000);
    assert.equal(limitFor(planLimits("plus", cfgBoost, undefined, END - 1), DEEPSEEK_MODEL).realTokens, 600_000_000);
    assert.equal(limitFor(planLimits("plus", cfgBoost, undefined, END), DEEPSEEK_MODEL).realTokens, 300_000_000);
  });
});

describe("doubles every paid plan", () => {
  it("doubles planLimits for lite, starter, plus and max", () => {
    const lite = planLimits("lite", cfgBoost, undefined, START);
    assert.equal(limitFor(lite, DEEPSEEK_MODEL).realTokens, 50_000_000);

    const starter = planLimits("starter", cfgBoost, undefined, START);
    assert.equal(starter.length, 3);
    assert.equal(limitFor(starter, DEEPSEEK_MODEL).realTokens, 124_000_000);
    assert.equal(limitFor(starter, HY4).realTokens, 200_000_000);
    assert.equal(limitFor(starter, GLM).realTokens, 40_000_000);

    const plus = planLimits("plus", cfgBoost, undefined, START);
    assert.equal(plus.length, 4);
    assert.equal(limitFor(plus, DEEPSEEK_MODEL).realTokens, 600_000_000);
    assert.equal(limitFor(plus, KIMI).realTokens, 3_000_000);
    assert.equal(limitFor(plus, HY4).realTokens, 900_000_000);
    assert.equal(limitFor(plus, GLM).realTokens, 180_000_000);

    const max = planLimits("max", cfgBoost, undefined, START);
    assert.equal(max.length, 4);
    assert.equal(limitFor(max, DEEPSEEK_MODEL).realTokens, 2_000_000_000);
    assert.equal(limitFor(max, KIMI).realTokens, 8_000_000);
    assert.equal(limitFor(max, HY4).realTokens, 3_000_000_000);
    assert.equal(limitFor(max, GLM).realTokens, 600_000_000);

    for (const limits of [lite, starter, plus, max]) {
      for (const limit of limits) {
        assert.equal(limit.countedTokens, countedLimit(limit.realTokens, 0.02));
      }
    }
  });

  it("doubles planBudget realUnits", () => {
    assert.equal(planBudget("lite", cfgBoost, undefined, START).realUnits, 50_000_000);
    assert.equal(planBudget("starter", cfgBoost, undefined, START).realUnits, 133_333_334);
    assert.equal(planBudget("plus", cfgBoost, undefined, START).realUnits, 600_000_000);
    assert.equal(planBudget("max", cfgBoost, undefined, START).realUnits, 2_000_000_000);
  });

  it("doubles fast plans", () => {
    assert.equal(limitFor(planLimits("fast20", cfgBoost, undefined, START), ULTRAFAST_MODEL).realTokens, 80_000_000);
    assert.equal(limitFor(planLimits("fast60", cfgBoost, undefined, START), ULTRAFAST_MODEL).realTokens, 240_000_000);
    assert.equal(limitFor(planLimits("fast129", cfgBoost, undefined, START), ULTRAFAST_MODEL).realTokens, 520_000_000);
    assert.equal(limitFor(planLimits("fast500", cfgBoost, undefined, START), ULTRAFAST_MODEL).realTokens, 2_000_000_000);
    assert.equal(planBudgetRealTokens("fast60", cfgBoost, START), 240_000_000);
    assert.equal(planBudget("fast60", cfgBoost, undefined, START).realUnits, 240_000_000);
  });

  it("returns to 1x at END", () => {
    assert.equal(limitFor(planLimits("starter", cfgBoost, undefined, END), DEEPSEEK_MODEL).realTokens, 62_000_000);
    assert.equal(limitFor(planLimits("plus", cfgBoost, undefined, END), DEEPSEEK_MODEL).realTokens, 300_000_000);
    assert.equal(planBudgetRealTokens("fast60", cfgBoost, END), 120_000_000);
  });
});

describe("team copies/seats", () => {
  it("doubles team limits and budgets", () => {
    const team = planLimits("team", cfgBoost, undefined, START);
    assert.equal(limitFor(team, DEEPSEEK_MODEL).realTokens, 4_000_000_000);
    assert.equal(limitFor(team, KIMI).realTokens, 8_000_000);
    assert.equal(limitFor(team, HY4).realTokens, 6_000_000_000);
    assert.equal(limitFor(team, GLM).realTokens, 1_200_000_000);
    assert.equal(planBudgetRealTokens("team", cfgBoost, START), 4_000_000_000);
  });

  it("doubles capacity limits and budgets for copied/seated plans", () => {
    const copied = capacityLimits({ tier: "none", plans: [{ tier: "plus", seats: 1 }, { tier: "plus", seats: 1 }] }, cfgBoost, undefined, START);
    assert.equal(limitFor(copied, DEEPSEEK_MODEL).realTokens, 1_200_000_000);

    const seated = capacityLimits({ tier: "plus", seats: 2 }, cfgBoost, undefined, START);
    assert.equal(limitFor(seated, DEEPSEEK_MODEL).realTokens, 1_200_000_000);

    assert.equal(capacityBudget({ tier: "plus", seats: 2 }, cfgBoost, undefined, START)?.realUnits, 1_200_000_000);
  });
});

describe("cost guard", () => {
  it("doubles cost ceilings and refusal details", () => {
    assert.equal(planCostCeiling("lite", cfgBoost, START)?.limitRealTokens, 50_000_000);
    assert.equal(planCostCeiling("starter", cfgBoost, START)?.limitRealTokens, 240_000_000);
    assert.equal(planCostCeiling("plus", cfgBoost, START)?.limitRealTokens, 686_000_000);
    assert.equal(planCostCeiling("max", cfgBoost, START)?.limitRealTokens, 2_060_000_000);

    const refusal = costRefusal("plus", cfgBoost, START);
    assert.equal(refusal.details.realLimit, 686_000_000);
    assert.match(refusal.message, /~686M/);

    assert.equal(planCostCeiling("plus", cfgBoost, END)?.limitRealTokens, 343_000_000);
    assert.match(costRefusal("plus", cfgBoost, END).message, /~343M/);
  });
});

describe("plan extra", () => {
  it("doubles the extra budget and base model tokens", () => {
    const row = { week_start: weekStart(START), base_tier: "starter", fraction: 0.5, target_tier: "plus", subscription_id: null };
    const extra = planExtraFor(row, "plus", cfgBoost);
    assert.ok(extra);
    assert.equal(extra!.baseModelRealTokens[DEEPSEEK_MODEL], 62_000_000);
    const expectedExtra = (300_000_000 - 66_666_667) * 0.5;
    assert.ok(Math.abs(extra!.budgetRealTokens - expectedExtra) < 1);
    const budget = planBudget("plus", cfgBoost, extra, START);
    const expectedBudget = (66_666_667 + extra!.budgetRealTokens) * 2;
    assert.ok(Math.abs(budget.realUnits - expectedBudget) < 1);
  });
});

describe("free and topups untouched", () => {
  it("keeps free weekly tokens and topup packs unchanged", () => {
    const config = readFreeConfig(BASE_ENV);
    const eff = applyOverrides(config, { holidayBoost: BOOST });
    assert.equal(eff.freePlanWeeklyRealTokens, 10_000_000);
    assert.equal(eff.topupPacks[0]!.realDeepseekTokens, 1_000_000_000);
    assert.equal(config.freePlanWeeklyRealTokens, 10_000_000);
    assert.equal(config.topupPacks[0]!.realDeepseekTokens, 1_000_000_000);
    const atEnd = applyOverrides(config, { holidayBoost: { startAt: END, endAt: END + 1, multiplier: 2 } });
    assert.equal(atEnd.freePlanWeeklyRealTokens, 10_000_000);
    assert.equal(atEnd.topupPacks[0]!.realDeepseekTokens, 1_000_000_000);
  });
});

describe("text and views", () => {
  it("renders boosted allowance text", () => {
    assert.equal(planAllowanceText("plus", cfgBoost, undefined, START), "600M DeepSeek, or 900M Hy4.1, or 180M GLM a week, plus 3M Kimi on top");
    assert.equal(planAllowanceText("plus", cfgBoost, undefined, END), "300M DeepSeek, or 450M Hy4.1, or 90M GLM a week, plus 1.5M Kimi on top");
    assert.match(capacityAllowanceText({ tier: "starter" }, cfgBoost, undefined, START), /124M DeepSeek/);
  });

  it("renders a boosted budget warning", () => {
    const budget = planBudget("plus", cfgBoost, undefined, START);
    const warning = budgetWarning("plus", { [DEEPSEEK_MODEL]: Math.floor(budget.countedUnits * 0.85) }, cfgBoost, undefined, 0.8, undefined, undefined, START);
    assert.ok(warning);
    assert.match(warning!.text, /600M/);
  });

  it("includes holidayBoost in the catalog at START and omits it at END", () => {
    const catalog = planCatalog(cfgBoost, { fullyClaimed: false }, START);
    assert.deepEqual(catalog.holidayBoost, { multiplier: 2, endsAt: "2027-01-01T16:00:00.000Z" });

    const plus = findPlan(catalog, "plus");
    assert.equal(plus.budget.realUnits, 600_000_000);
    assert.equal(findModelEntry(plus, KIMI).realTokensPerWeek, 3_000_000);

    const starter = findPlan(catalog, "starter");
    const starterDeepSeek = findModelEntry(starter, DEEPSEEK_MODEL);
    assert.match(`${textOf(starter)} ${textOf(starterDeepSeek)}`, /124M/);

    assert.equal(findModelEntry(findFast(catalog, "fast60"), ULTRAFAST_MODEL).realTokensPerWeek, 240_000_000);

    const endCatalog = planCatalog(cfgBoost, { fullyClaimed: false }, END);
    assert.equal("holidayBoost" in endCatalog, false);
    const endPlus = findPlan(endCatalog, "plus");
    assert.equal(endPlus.budget.realUnits, 300_000_000);
    assert.equal(findModelEntry(endPlus, KIMI).realTokensPerWeek, 1_500_000);
  });

  it("reflects the boost in planUsageView and planLimitsView", () => {
    const view = planUsageView({ state: statePlus, meters, config: cfgBoost, bonus: { granted: false, fullyClaimed: false }, now: START });
    const deepseek = findModelEntry(view, DEEPSEEK_MODEL);
    assert.equal(deepseek.realLimit, 600_000_000);
    assert.equal(deepseek.countedLimit, countedLimit(600_000_000, 0.02));
    assert.equal(findModelEntry(view, KIMI).realLimit, 3_000_000);
    assert.equal(view.budget?.limitUnits, countedLimit(600_000_000, 0.02));
    assert.equal(view.costGuard?.limitRealTokens, 686_000_000);

    const endView = planUsageView({ state: statePlus, meters, config: cfgBoost, bonus: { granted: false, fullyClaimed: false }, now: END });
    assert.equal(findModelEntry(endView, DEEPSEEK_MODEL).realLimit, 300_000_000);
    assert.equal(findModelEntry(endView, KIMI).realLimit, 1_500_000);
    assert.equal(endView.costGuard?.limitRealTokens, 343_000_000);

    const limitsView = planLimitsView({ state: statePlus, meters, config: cfgBoost, now: START });
    assert.ok(limitsView);
    assert.equal(limitsView![0]!.tokensPerWeek, 600_000_000);
  });
});

describe("decide enforcement", () => {
  it("uses the boosted budget at START and the normal budget at END", () => {
    const oldBudget = planBudget("plus", cfgBoost, undefined, END);
    const newBudget = planBudget("plus", cfgBoost, undefined, START);
    const input = { plan: "plus" as const, requested: DEEPSEEK_MODEL, fallback: false, deepseekAvailable: true, config: cfgBoost };
    assert.equal(decide({ ...input, counted: { [DEEPSEEK_MODEL]: oldBudget.countedUnits + 1 }, now: START }).kind, "serve");
    assert.equal(decide({ ...input, counted: { [DEEPSEEK_MODEL]: oldBudget.countedUnits + 1 }, now: END }).kind, "refuse");
    assert.equal(decide({ ...input, counted: { [DEEPSEEK_MODEL]: newBudget.countedUnits }, now: START }).kind, "refuse");
  });
});

describe("runtime setting", () => {
  it("parses and validates holidayBoost settings", () => {
    assert.deepEqual(parseSettingsUpdate({ holidayBoost: { startAt: "2026-12-24T16:00:00Z", endAt: "2027-01-01T16:00:00Z", multiplier: 2 } }), { changes: [{ key: "holidayBoost", value: { startAt: START, endAt: END, multiplier: 2 } }] });
    assert.deepEqual(parseSettingsUpdate({ holidayBoost: null }), { changes: [{ key: "holidayBoost", value: undefined }] });

    const badValues: unknown[] = [
      { startAt: "2026-12-24T16:00:00Z", endAt: "2026-12-24T15:59:59Z", multiplier: 2 },
      { startAt: "2026-12-24T16:00:00Z", multiplier: 2 },
      { startAt: "2026-12-24T16:00:00Z", endAt: "2027-01-01T16:00:00Z", multiplier: 0 },
      { ...BOOSTISO, multiplier: 11 },
      { ...BOOSTISO, multiplier: "2" },
      { ...BOOSTISO, extra: true },
      "on",
      [],
    ];
    for (const bad of badValues) {
      assert.ok("error" in parseSettingsUpdate({ holidayBoost: bad }));
    }
  });

  it("reads a stored holidayBoost override", () => {
    assert.deepEqual(readOverrides([{ key: "override:holidayBoost", value: JSON.stringify(BOOST) }]).holidayBoost, BOOST);
  });
});
