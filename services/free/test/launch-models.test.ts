import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, NOW } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { FREE_PLAN_DEFAULTS, freePlanCountedLimitFor, freePlanModelLimits, freePlanRealTokensFor } from "../src/free-plan.js";
import { countedLimit, PLAN_DEFAULTS, planLimitFor, planLimits, upgradeFor } from "../src/plans.js";
import { decide } from "../src/plan-limits.js";
import { DEEPSEEK_MODEL, modelById } from "../src/models.js";
import { offeredModels } from "../src/providers.js";

/**
 * ENG-287: Hy4 Flash and GLM 5.3 Flash, each on its own weekly cap per plan (the way Kimi works),
 * with DeepSeek as the fallback when a cap is spent. Both are served by DeepInfra, which lists
 * both live on 2026-12-05; Free keeps its own cap per model (freePlanTokens.*), the paid plans'
 * are planTokens.<plan>.<model>. Nothing about DeepSeek's or Kimi's allowances changes.
 */

const HY4 = "tencent/hy4-flash";
const GLM = "z-ai/glm-5.3-flash";
const KIMI = "moonshotai/kimi-k3.1-pro";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), DEEPINFRA_API_KEY: "di_test_secret", DEEPINFRA_STATUS: "on", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

describe("ENG-287: the catalogue entries", () => {
  it("adds Hy4 Flash on DeepInfra, with DeepSeek as the fallback", () => {
    const hy4 = modelById(HY4)!;
    assert.deepEqual(
      [hy4.id, hy4.name, hy4.provider, hy4.upstreamModel, hy4.pool, hy4.family, hy4.fallback, hy4.line],
      [HY4, "Hy4 Flash", "deepinfra", "tencent/Hy4-flash", "deepseek", "deepseek", DEEPSEEK_MODEL, "hy4"],
    );
    // DeepInfra's list prices, USD per million tokens (input / cached input / output), 2026-12-05.
    assert.deepEqual(hy4.prices, { input: 0.07, cached: 0.003, output: 0.281 });
    assert.deepEqual([hy4.contextWindow, hy4.maxOutputTokens, hy4.vision, hy4.reasoning], [1_048_576, 65_536, false, true]);
  });

  it("moves GLM 5.3 Flash to DeepInfra, keeping its id, its open access and its DeepSeek fallback", () => {
    const glm = modelById(GLM)!;
    assert.deepEqual(
      [glm.id, glm.name, glm.provider, glm.upstreamModel, glm.pool, glm.family, glm.fallback, glm.line],
      [GLM, "GLM 5.3 Flash", "deepinfra", "zai-org/GLM-5.3-Flash", "deepseek", "deepseek", DEEPSEEK_MODEL, "glm"],
    );
    assert.deepEqual(glm.prices, { input: 0.15, cached: 0.03, output: 0.5 });
    assert.deepEqual([glm.contextWindow, glm.maxOutputTokens, glm.vision, glm.reasoning], [1_048_576, 32_768, false, true]);
    assert.equal(glm.plans, "all");
    assert.equal(glm.ownCaps, true);
    // Open Relay, then Liquid (paused today), as backups; both are skipped while not listed or off.
    assert.deepEqual(glm.backups?.map((entry) => entry.provider), ["openrelay", "liquid"]);
  });

  it("offers the DeepInfra models only while its key is set and it is on", () => {
    const withKey = offeredModels(config()).map((model) => model.id);
    assert.ok(withKey.includes(HY4) && withKey.includes(GLM));
    const withoutKey = offeredModels(readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" })).map((model) => model.id);
    assert.ok(!withoutKey.includes(HY4) && !withoutKey.includes(GLM));
    // `providerModels.deepinfra` gates them too (the owner can take a model off that provider).
    const unlisted = offeredModels(config({ DEEPINFRA_MODELS: "deepseek/deepseek-v4.1-flash-1017" })).map((model) => model.id);
    assert.ok(!unlisted.includes(HY4) && !unlisted.includes(GLM));
    assert.ok(withoutKey.includes(MODEL), "DeepSeek stays");
  });
});

describe("ENG-287: a weekly cap per model on every plan", () => {
  const paid: Record<"starter" | "plus" | "max", Record<string, number>> = {
    starter: { [HY4]: 100_000_000, [GLM]: 20_000_000 },
    plus: { [HY4]: 450_000_000, [GLM]: 90_000_000 },
    max: { [HY4]: 1_500_000_000, [GLM]: 300_000_000 },
  };

  for (const plan of ["starter", "plus", "max"] as const) {
    for (const model of [HY4, GLM]) {
      it(`${plan}: ${model} has its own weekly cap, counted at the plan mix`, () => {
        const limit = planLimitFor(plan, model, config())!;
        const realTokens = paid[plan][model]!;
        assert.equal(limit.realTokens, realTokens);
        assert.equal(limit.countedTokens, countedLimit(realTokens, 0.02));
        assert.notEqual(limit.model, MODEL, "its own meter, not DeepSeek's");
      });
    }
  }

  it("sets the standard plans' one budget and Kimi's own weekly allowance (ENG-281, ENG-310)", () => {
    assert.deepEqual(
      ["starter", "plus", "max", "fast20", "fast60", "fast129", "fast500"].map((plan) => planLimits(plan as "plus", config()).filter((limit) => [MODEL, KIMI].includes(limit.model)).map((limit) => [limit.model, limit.realTokens])),
      [
        [[MODEL, 62_000_000]],
        [[MODEL, 300_000_000], [KIMI, 1_500_000]],
        [[MODEL, 1_000_000_000], [KIMI, 4_000_000]],
        [[MODEL, 40_000_000]],
        [[MODEL, 120_000_000]],
        [[MODEL, 260_000_000]],
        [[MODEL, 1_000_000_000]],
      ],
    );
    assert.equal(PLAN_DEFAULTS["planTokens.starter.deepseek"], 62_000_000);
    assert.equal(PLAN_DEFAULTS["planTokens.plus.deepseek"], 300_000_000);
    assert.equal(PLAN_DEFAULTS["planTokens.plus.kimi"], 1_500_000);
    assert.equal(PLAN_DEFAULTS["planTokens.max.deepseek"], 1_000_000_000);
    assert.equal(PLAN_DEFAULTS["planTokens.max.kimi"], 4_000_000);
  });

  it("Free: each launch model has its own cap (16M / 3M) beside DeepSeek's 10M", () => {
    const cfg = { ...config(), ...FREE_PLAN_DEFAULTS };
    assert.deepEqual(
      [freePlanRealTokensFor(cfg, MODEL), freePlanRealTokensFor(cfg, HY4), freePlanRealTokensFor(cfg, GLM)],
      [10_000_000, 16_000_000, 3_000_000],
    );
    assert.deepEqual([freePlanCountedLimitFor(cfg, HY4), freePlanCountedLimitFor(cfg, GLM)], [1_025_600, 192_300]);
    assert.equal(freePlanRealTokensFor(cfg, "gpt-6.1-sol"), undefined);
    assert.deepEqual(
      freePlanModelLimits(cfg).map((limit) => [limit.model, limit.realTokens]),
      [
        [MODEL, 10_000_000],
        [HY4, 16_000_000],
        [GLM, 3_000_000],
      ],
    );
  });

  it("reads the caps from their env names, and 0 takes a model out", () => {
    const changed = config({
      PLAN_TOKENS_PLUS_HY4: "500000000",
      PLAN_TOKENS_MAX_GLM: "0",
      FREE_PLAN_TOKENS_GLM: "0",
    });
    assert.equal(planLimitFor("plus", HY4, changed)!.realTokens, 500_000_000);
    assert.equal(planLimitFor("max", GLM, changed), undefined);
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

describe("ENG-287: a spent cap falls back to DeepSeek, never overage", () => {
  // ENG-334: at the published Plus caps, Hy4 (450M at 2/3) and GLM (90M at 10/3) each spend the
  // whole 300M budget, so a request at the cap is a budget refusal, not a fallback.
  for (const model of [HY4, GLM]) {
    it(`${model}: at the published Plus cap the budget is spent, so it is a 402 budget refusal`, () => {
      const cfg = config();
      const limit = planLimitFor("plus", model, cfg)!;
      const base = { plan: "plus" as const, requested: model, counted: { [model]: limit.countedTokens }, deepseekAvailable: true, config: cfg, now: NOW };
      const fell = decide({ ...base, fallback: true });
      assert.equal(fell.kind, "refuse");
      assert.equal(fell.kind === "refuse" && fell.status, 402);
      assert.equal(fell.kind === "refuse" && fell.code, "plan_limit");
      assert.equal(fell.kind === "refuse" && fell.details.reason, "budget");
      const message = fell.kind === "refuse" ? fell.message : "";
      assert.ok(message.includes("Weekly budget used: 100%. 300M DeepSeek, or 450M Hy4, or 90M GLM a week, plus 1.5M Kimi on top. DeepSeek, Hy4 and GLM share it (a GLM token costs 3.33 times a DeepSeek one, a Hy4 token less), so one model can use it all while another stays under 100%. Kimi is separate."));
      assert.ok(message.includes("Upgrade to Max for "));
      // The fallback being off changes nothing: the budget is spent either way.
      const off = decide({ ...base, fallback: false });
      assert.equal(off.kind, "refuse");
      assert.equal(off.kind === "refuse" && off.status, 402);
      assert.equal(off.kind === "refuse" && off.code, "plan_limit");
      assert.equal(off.kind === "refuse" && off.details.reason, "budget");
      assert.equal(off.kind === "refuse" && off.details.fallback, false);
    });
  }

  // ENG-287: with a cap below the budget, a spent cap still falls back to DeepSeek while the
  // budget has room; with the fallback off it is the safety-cap 402.
  const lower: Record<string, Record<string, string>> = {
    [HY4]: { PLAN_TOKENS_PLUS_HY4: "100000000" },
    [GLM]: { PLAN_TOKENS_PLUS_GLM: "30000000" },
  };
  for (const model of [HY4, GLM]) {
    it(`${model}: below the budget, a spent cap falls back to DeepSeek; with the fallback off it is a 402`, () => {
      const cfg = config(lower[model]);
      const limit = planLimitFor("plus", model, cfg)!;
      const base = { plan: "plus" as const, requested: model, counted: { [model]: limit.countedTokens }, deepseekAvailable: true, config: cfg, now: NOW };
      const fell = decide({ ...base, fallback: true });
      assert.equal(fell.kind, "serve");
      assert.equal(fell.kind === "serve" && fell.model, MODEL);
      assert.equal(fell.kind === "serve" && fell.fellBack, true);
      assert.ok(fell.kind === "serve" && fell.fallbackNotice?.includes("now using DeepSeek V4.1 Flash"));
      const off = decide({ ...base, fallback: false });
      assert.equal(off.kind === "refuse" && off.status, 402);
      assert.equal(off.kind === "refuse" && off.code, "plan_limit");
      // A standard plan's model cap is a safety net inside the one budget, not a weekly limit of its own.
      assert.match(off.kind === "refuse" ? off.message : "", /safety cap reached for this week \(inside your one weekly budget\)/);
      assert.match(off.kind === "refuse" ? off.message : "", /Upgrade to Max for ~[\d.]+[MB]\/week: dl\.new\/upgrade/);
    });
  }
});

describe("ENG-504: a spent Kimi meter leaves another model's request alone", () => {
  it("serves GLM on Plus with Kimi at its full limit, with no fallback notice", () => {
    const cfg = config();
    const kimi = planLimitFor("plus", KIMI, cfg)!;
    const decision = decide({ plan: "plus", requested: GLM, counted: { [KIMI]: kimi.countedTokens }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(decision.kind, "serve");
    assert.equal(decision.kind === "serve" && decision.model, GLM);
    assert.equal(decision.kind === "serve" && decision.fellBack, false);
    assert.equal(decision.kind === "serve" && decision.fallbackNotice, undefined);
  });
});
