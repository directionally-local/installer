import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEEPSEEK_MODEL } from "../src/models.js";
import { PLAN_DEFAULTS, planBudgetRealTokens, planLimits, planName, upgradeFor } from "../src/plans.js";
import { TEAM_TIER_DEFAULTS, TEAM_TIERS, isTeamTier, isTeamTiersSetting, teamMrrUsd, teamTierName, teamTiersFrom } from "../src/team-plans.js";

/**
 * ENG-189: the per-seat team tiers as plans. Each tier's own weekly allowance per model, the
 * Hy4/GLM caps derived from the DeepSeek budget at the Standard rates, the TEAM_TIERS setting,
 * and the team line's upgrade order.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const config = { ...PLAN_DEFAULTS, cachedTokenWeight: 0.02 };

const limitsOf = (plan: "team" | "team_plus" | "team_max") => Object.fromEntries(planLimits(plan, config).map((limit) => [limit.model, limit]));

describe("team tiers: the numbers (ENG-189)", () => {
  it("Team is 2B DeepSeek and 4M Kimi, with Hy4 and GLM derived at the Standard rates", () => {
    const limits = limitsOf("team");
    assert.deepEqual(Object.keys(limits), [DEEPSEEK_MODEL, KIMI, HY4, GLM]);
    assert.equal(limits[DEEPSEEK_MODEL]!.realTokens, 2_000_000_000);
    assert.equal(limits[KIMI]!.realTokens, 4_000_000);
    assert.equal(limits[HY4]!.realTokens, 3_000_000_000);
    assert.equal(limits[GLM]!.realTokens, 600_000_000);
    for (const limit of Object.values(limits)) assert.equal(limit.countedTokens, Math.round(limit.realTokens * 0.0641));
    assert.equal(planBudgetRealTokens("team", config), 2_000_000_000);
  });

  it("Team Plus is 5B + 10M Kimi and Team Max 10B + 20M Kimi", () => {
    const plus = limitsOf("team_plus");
    assert.equal(plus[DEEPSEEK_MODEL]!.realTokens, 5_000_000_000);
    assert.equal(plus[KIMI]!.realTokens, 10_000_000);
    assert.equal(plus[HY4]!.realTokens, 7_500_000_000);
    assert.equal(plus[GLM]!.realTokens, 1_500_000_000);
    const max = limitsOf("team_max");
    assert.equal(max[DEEPSEEK_MODEL]!.realTokens, 10_000_000_000);
    assert.equal(max[KIMI]!.realTokens, 20_000_000);
    assert.equal(max[HY4]!.realTokens, 15_000_000_000);
    assert.equal(max[GLM]!.realTokens, 3_000_000_000);
    assert.equal(planBudgetRealTokens("team_plus", config), 5_000_000_000);
    assert.equal(planBudgetRealTokens("team_max", config), 10_000_000_000);
  });

  it("names the tiers and walks the team line alone on upgrade", () => {
    assert.equal(planName("team"), "Team");
    assert.equal(planName("team_plus"), "Team Plus");
    assert.equal(planName("team_max"), "Team Max");
    assert.equal(upgradeFor("team", DEEPSEEK_MODEL, config)?.plan, "team_plus");
    assert.equal(upgradeFor("team_plus", DEEPSEEK_MODEL, config)?.plan, "team_max");
    assert.equal(upgradeFor("team_max", DEEPSEEK_MODEL, config), undefined);
  });
});

describe("team tiers: the TEAM_TIERS setting (ENG-189)", () => {
  it("undefined and an empty string mean the defaults", () => {
    assert.deepEqual(teamTiersFrom(undefined), TEAM_TIER_DEFAULTS);
    assert.deepEqual(teamTiersFrom(""), TEAM_TIER_DEFAULTS);
  });

  it("merges a partial object over the defaults", () => {
    const tiers = teamTiersFrom('{"team":{"priceUsd":1,"realDeepseekTokens":2000,"realKimiTokens":100}}');
    assert.deepEqual(tiers.team, { priceUsd: 1, realDeepseekTokens: 2000, realKimiTokens: 100 });
    assert.deepEqual(tiers.team_plus, TEAM_TIER_DEFAULTS.team_plus);
    assert.deepEqual(tiers.team_max, TEAM_TIER_DEFAULTS.team_max);
    assert.equal(isTeamTiersSetting('{"team":{"priceUsd":1}}'), true);
  });

  it("throws on a bad field, an unknown field or an unknown tier", () => {
    assert.throws(() => teamTiersFrom('{"team":{"priceUsd":0}}'), /TEAM_TIERS/);
    assert.throws(() => teamTiersFrom('{"team":{"realDeepseekTokens":1.5}}'), /TEAM_TIERS/);
    assert.throws(() => teamTiersFrom('{"team":{"bogus":1}}'), /TEAM_TIERS/);
    assert.throws(() => teamTiersFrom('{"enterprise":{"priceUsd":1}}'), /TEAM_TIERS/);
    assert.equal(isTeamTiersSetting('{"team":{"priceUsd":0}}'), false);
  });

  it("makes the caps small for a test", () => {
    const tiers = teamTiersFrom('{"team":{"priceUsd":1,"realDeepseekTokens":2000,"realKimiTokens":100}}');
    const limits = Object.fromEntries(planLimits("team", { ...config, teamTiers: tiers }).map((limit) => [limit.model, limit.realTokens]));
    assert.equal(limits[DEEPSEEK_MODEL], 2000);
    assert.equal(limits[KIMI], 100);
    assert.equal(limits[HY4], 3000);
    assert.equal(limits[GLM], 600);
  });
});

describe("team tiers: seats and MRR (ENG-189)", () => {
  it("charges per seat per month", () => {
    assert.equal(teamMrrUsd(TEAM_TIER_DEFAULTS, "team", 3), 300);
    assert.equal(teamMrrUsd(TEAM_TIER_DEFAULTS, "team_plus", 2), 500);
    assert.equal(teamMrrUsd(TEAM_TIER_DEFAULTS, "team_max", 1), 500);
  });

  it("names the tiers and guards the type", () => {
    assert.deepEqual([...TEAM_TIERS], ["team", "team_plus", "team_max"]);
    assert.equal(teamTierName("team"), "Team");
    assert.equal(isTeamTier("team_max"), true);
    assert.equal(isTeamTier("max"), false);
  });
});
