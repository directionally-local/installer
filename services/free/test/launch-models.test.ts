import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, NOW } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { FREE_PLAN_DEFAULTS, freePlanCountedLimitFor, freePlanModelLimits, freePlanRealTokensFor } from "../src/free-plan.js";
import { countedLimit, planLimitFor, planLimits, upgradeFor } from "../src/plans.js";
import { decide } from "../src/plan-limits.js";
import { DEEPSEEK_MODEL, modelById } from "../src/models.js";
import { offeredModels } from "../src/providers.js";

/**
 * ENG-286: Hy4 Flash, GLM 5.3 Flash and MiniMax M3.1 Flash, each on its own weekly cap per plan
 * (the way Kimi works), with DeepSeek as the fallback when a cap is spent. Free keeps its own cap
 * per model (freePlanTokens.*); the paid plans' are planTokens.<plan>.<model>.
 */

const HY4 = "tencent/hy4-flash";
const GLM = "z-ai/glm-5.3-flash";
const MINIMAX = "minimax/minimax-m3.1-flash";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

describe("ENG-286: the catalogue entries", () => {
  it("adds Hy4 Flash and MiniMax M3.1 Flash on OpenRouter, with DeepSeek as the fallback", () => {
    const hy4 = modelById(HY4)!;
    assert.deepEqual(
      [hy4.id, hy4.name, hy4.provider, hy4.upstreamModel, hy4.pool, hy4.family, hy4.fallback, hy4.line],
      [HY4, "Hy4 Flash", "openrouter", "tencent/hy4-flash", "deepseek", "deepseek", DEEPSEEK_MODEL, "hy4"],
    );
    // OpenRouter's list prices, USD per million tokens (checked 2026-12-05).
    assert.deepEqual(hy4.prices, { input: 0.07, cached: 0.003, output: 0.281 });
    assert.deepEqual([hy4.contextWindow, hy4.maxOutputTokens, hy4.vision, hy4.reasoning], [1_048_576, 65_536, true, true]);

    const minimax = modelById(MINIMAX)!;
    assert.deepEqual(
      [minimax.id, minimax.name, minimax.provider, minimax.upstreamModel, minimax.pool, minimax.family, minimax.fallback, minimax.line],
      [MINIMAX, "MiniMax M3.1 Flash", "openrouter", "minimax/minimax-m3.1-flash", "deepseek", "deepseek", DEEPSEEK_MODEL, "minimax"],
    );
    assert.deepEqual(minimax.prices, { input: 0.15, cached: 0.015, output: 0.6 });
    assert.deepEqual([minimax.contextWindow, minimax.maxOutputTokens, minimax.vision, minimax.reasoning], [1_048_576, 65_536, true, true]);
  });

  it("keeps GLM 5.3 Flash on its existing Liquid-first entry, also falling back to DeepSeek", () => {
    const glm = modelById(GLM)!;
    assert.equal(glm.provider, "liquid");
    assert.equal(glm.fallback, DEEPSEEK_MODEL);
    assert.equal(glm.plans, "all");
  });

  it("offers the OpenRouter models only while its key is set", () => {
    const withKey = offeredModels(config()).map((model) => model.id);
    assert.ok(withKey.includes(HY4) && withKey.includes(MINIMAX));
    const without = offeredModels(readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" })).map((model) => model.id);
    assert.ok(!without.includes(HY4) && !without.includes(MINIMAX));
    assert.ok(without.includes(MODEL), "DeepSeek stays");
  });
});

describe("ENG-286: a weekly cap per model on every plan", () => {
  const paid: Record<"starter" | "plus" | "max", Record<string, number>> = {
    starter: { [HY4]: 100_000_000, [GLM]: 20_000_000, [MINIMAX]: 30_000_000 },
    plus: { [HY4]: 450_000_000, [GLM]: 90_000_000, [MINIMAX]: 150_000_000 },
    max: { [HY4]: 1_500_000_000, [GLM]: 300_000_000, [MINIMAX]: 500_000_000 },
  };

  for (const plan of ["starter", "plus", "max"] as const) {
    for (const model of [HY4, GLM, MINIMAX]) {
      it(`${plan}: ${model} has its own weekly cap, counted at the plan mix`, () => {
        const limit = planLimitFor(plan, model, config())!;
        const realTokens = paid[plan][model]!;
        assert.equal(limit.realTokens, realTokens);
        assert.equal(limit.countedTokens, countedLimit(realTokens, 0.02));
        assert.notEqual(limit.model, MODEL, "its own meter, not DeepSeek's");
      });
    }
  }

  it("Free: each launch model has its own cap (16M / 3M / 5M) beside DeepSeek's 10M", () => {
    const cfg = { ...config(), ...FREE_PLAN_DEFAULTS };
    assert.deepEqual(
      [freePlanRealTokensFor(cfg, MODEL), freePlanRealTokensFor(cfg, HY4), freePlanRealTokensFor(cfg, GLM), freePlanRealTokensFor(cfg, MINIMAX)],
      [10_000_000, 16_000_000, 3_000_000, 5_000_000],
    );
    assert.deepEqual(
      [freePlanCountedLimitFor(cfg, HY4), freePlanCountedLimitFor(cfg, GLM), freePlanCountedLimitFor(cfg, MINIMAX)],
      [1_025_600, 192_300, 320_500],
    );
    assert.equal(freePlanRealTokensFor(cfg, "gpt-6.1-sol"), undefined);
    assert.deepEqual(
      freePlanModelLimits(cfg).map((limit) => [limit.model, limit.realTokens]),
      [
        [MODEL, 10_000_000],
        [HY4, 16_000_000],
        [GLM, 3_000_000],
        [MINIMAX, 5_000_000],
      ],
    );
  });

  it("reads the caps from their env names, and 0 takes a model out", () => {
    const changed = config({
      PLAN_TOKENS_PLUS_HY4: "500000000",
      PLAN_TOKENS_MAX_MINIMAX: "0",
      FREE_PLAN_TOKENS_GLM: "0",
    });
    assert.equal(planLimitFor("plus", HY4, changed)!.realTokens, 500_000_000);
    assert.equal(planLimitFor("max", MINIMAX, changed), undefined);
    assert.equal(freePlanRealTokensFor(changed, GLM), 0);
    assert.ok(!freePlanModelLimits(changed).some((limit) => limit.model === GLM));
  });

  it("upgrades go up a plan's own line, and stop at Max", () => {
    const cfg = config();
    assert.equal(upgradeFor("starter", HY4, cfg)?.plan, "plus");
    assert.equal(upgradeFor("plus", HY4, cfg)?.plan, "max");
    assert.equal(upgradeFor("max", HY4, cfg), undefined);
  });
});

describe("ENG-286: a spent cap falls back to DeepSeek, never overage", () => {
  for (const model of [HY4, GLM, MINIMAX]) {
    it(`${model}: at its cap DeepSeek serves with the notice; with the fallback off it is a 402`, () => {
      const cfg = config();
      const limit = planLimitFor("plus", model, cfg)!;
      const base = { plan: "plus" as const, requested: model, deepseekAvailable: true, config: cfg, now: NOW };
      const fell = decide({ ...base, fallback: true, counted: { [model]: limit.countedTokens } });
      assert.equal(fell.kind, "serve");
      assert.equal(fell.kind === "serve" && fell.model, MODEL);
      assert.equal(fell.kind === "serve" && fell.fellBack, true);
      assert.ok(fell.kind === "serve" && fell.fallbackNotice?.includes("now using DeepSeek V4.1 Flash"));
      const off = decide({ ...base, fallback: false, counted: { [model]: limit.countedTokens } });
      assert.equal(off.kind === "refuse" && off.status, 402);
      assert.equal(off.kind === "refuse" && off.code, "plan_limit");
    });
  }
});
