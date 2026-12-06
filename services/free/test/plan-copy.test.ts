import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEEPSEEK_MODEL } from "../src/models.js";
import { PLAN_DEFAULTS, countedLimit, planBudgetRealTokens, planLimits } from "../src/plans.js";
import { budgetWarning, planAllowanceText, planBudgetLines, planDescription } from "../src/plan-prices.js";
import { decide } from "../src/plan-limits.js";
import { tipsPlanLine } from "../src/user-emails.js";

/**
 * ENG-315: the plan copy reads the way dl.new/pricing writes it ("62M DeepSeek, or 100M Hy4, or
 * 20M GLM a week"), built from the live settings, with no "DeepSeek-token units" and no rates.
 */

const config = { ...PLAN_DEFAULTS, cachedTokenWeight: 0.02 };
const NOW = Date.parse("2026-11-04T12:00:00Z");
/** The old wording: a shared budget in "DeepSeek-token units" and each model's rate ("1x"). */
const OLD_COPY = /DeepSeek-token units|\d(\.\d)?x\b/;

const SENTENCES = {
  starter: "62M DeepSeek, or 100M Hy4, or 20M GLM a week",
  plus: "300M DeepSeek, or 450M Hy4, or 90M GLM a week, plus 1.5M Kimi on top",
  max: "1B DeepSeek, or 1.5B Hy4, or 300M GLM a week, plus 4M Kimi on top",
} as const;

describe("plan copy: the allowances as dl.new/pricing writes them (ENG-315)", () => {
  it("writes the three exact sentences from the live settings", () => {
    for (const plan of ["starter", "plus", "max"] as const) assert.equal(planAllowanceText(plan, config), SENTENCES[plan]);
  });

  it("shows the same sentence in every customer-facing surface", () => {
    for (const plan of ["starter", "plus", "max"] as const) {
      const sentence = SENTENCES[plan];
      const counted = { [DEEPSEEK_MODEL]: Math.floor(countedLimit(planBudgetRealTokens(plan, config), config.cachedTokenWeight) * 0.85) };
      const warning = budgetWarning(plan, counted, config);
      assert.ok(warning, `${plan}: the budget warning fires at 85%`);
      const surfaces = [
        planDescription(planLimits(plan, config)),
        planBudgetLines(plan, config),
        tipsPlanLine(plan, { ...config, freePlanWeeklyRealTokens: 10_000_000 }),
        warning!.text,
        warning!.values.allowances,
      ];
      for (const text of surfaces) {
        assert.ok(text.includes(sentence), `${plan}: ${text}`);
        assert.doesNotMatch(text, OLD_COPY, `${plan}: ${text}`);
      }
    }
  });

  it("shows the same sentence in a decide()-driven budget refusal", () => {
    for (const plan of ["starter", "plus", "max"] as const) {
      const decision = decide({
        plan,
        requested: DEEPSEEK_MODEL,
        counted: { [DEEPSEEK_MODEL]: countedLimit(planBudgetRealTokens(plan, config), config.cachedTokenWeight) },
        fallback: true,
        deepseekAvailable: true,
        config,
        now: NOW,
      });
      assert.equal(decision.kind, "refuse", plan);
      const message = decision.kind === "refuse" ? decision.message : "";
      assert.ok(message.includes(SENTENCES[plan]), `${plan}: ${message}`);
      assert.doesNotMatch(message, OLD_COPY, `${plan}: ${message}`);
    }
  });
});
