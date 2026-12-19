import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CLAUDE_MODEL, claudeEnv, claudeModelsLine } from "./claude.js";
import { DEEPSEEK_MODEL, KIMI_MODEL, ULTRAFAST_MODEL, claudePlanRoles, planModelLabel, planModelName, planOrder } from "./plan-models.js";
import { FREE_TIER_MODELS, opencodeConfig, opencodeModelsLine } from "./opencode.js";

/**
 * ENG-751: the Ultra Fast entry in the CLI's pickers. dl opencode reads GET /v1/models; dl claude
 * keeps its 4 family rows on a mixed account and adds Ultra Fast as its own /model row
 * (ANTHROPIC_CUSTOM_MODEL_OPTION); a Fast-only account gets Ultra Fast on every row and as the
 * default. A mixed account's default stays Standard.
 */

const ORIGIN = "https://free.test";
const KEY = "dl_sk_100_abcdefabcdef";
const ULTRA = { id: ULTRAFAST_MODEL, name: "DeepSeek V4.1 Flash Ultra Fast", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true };
const KIMI = { id: KIMI_MODEL, name: "Kimi K3.1 Pro", contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true };

describe("ENG-751: Ultra Fast entry names and order", () => {
  it("names the entry as dl.new does and orders it right after DeepSeek", () => {
    assert.equal(planModelName({ id: ULTRAFAST_MODEL }), "DeepSeek V4.1 Flash Ultra Fast");
    assert.equal(planModelLabel({ id: ULTRAFAST_MODEL }, "fast60"), "dl / DeepSeek V4.1 Flash Ultra Fast (Fast $60)");
    assert.deepEqual(planOrder([...FREE_TIER_MODELS, ULTRA, KIMI]).map(planModelName), ["DeepSeek V4.1 Flash 1214", "DeepSeek V4.1 Flash Ultra Fast", "Kimi K3.1"]);
  });

  it("claudePlanRoles: Fast-only maps every row to Ultra Fast; a mixed account keeps the standard rows", () => {
    assert.deepEqual(claudePlanRoles([ULTRA]), { opus: ULTRAFAST_MODEL, sonnet: ULTRAFAST_MODEL, haiku: ULTRAFAST_MODEL, fable: ULTRAFAST_MODEL });
    assert.deepEqual(claudePlanRoles([...FREE_TIER_MODELS, ULTRA]), { opus: DEEPSEEK_MODEL, sonnet: DEEPSEEK_MODEL, haiku: DEEPSEEK_MODEL, fable: DEEPSEEK_MODEL });
    assert.deepEqual(claudePlanRoles([...FREE_TIER_MODELS, ULTRA, KIMI]), { opus: KIMI_MODEL, sonnet: DEEPSEEK_MODEL, haiku: DEEPSEEK_MODEL, fable: DEEPSEEK_MODEL });
  });
});

describe("ENG-751: dl claude", () => {
  it("a Fast-only account: Ultra Fast is the default and every row", () => {
    const { env } = claudeEnv({}, { origin: ORIGIN, key: KEY, models: [ULTRA], plan: "fast60" });
    assert.equal(env.ANTHROPIC_MODEL, ULTRAFAST_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_MODEL, ULTRAFAST_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, ULTRAFAST_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, ULTRAFAST_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, ULTRAFAST_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL, ULTRAFAST_MODEL);
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, ULTRAFAST_MODEL);
    assert.match(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME!, /DeepSeek V4\.1 Flash Ultra Fast \(Fast \$60\)/);
    assert.match(env.ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION!, /ultra-fast route, from your Fast weekly allowance/);
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION, undefined, "no duplicate custom row when every row is Ultra Fast");
    assert.equal(claudeModelsLine([ULTRA], "fast60"), "Model on your plan: dl / DeepSeek V4.1 Flash Ultra Fast (Fast $60)");
  });

  it("an account with both: Standard stays the default, the 4 rows keep their models, Ultra Fast gets its own /model row", () => {
    const models = [...FREE_TIER_MODELS, ULTRA, KIMI];
    const { env } = claudeEnv({}, { origin: ORIGIN, key: KEY, models, plan: "plus" });
    assert.equal(env.ANTHROPIC_MODEL, CLAUDE_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_MODEL, CLAUDE_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, CLAUDE_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, KIMI_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, CLAUDE_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL, CLAUDE_MODEL);
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION, ULTRAFAST_MODEL);
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, "dl / DeepSeek V4.1 Flash Ultra Fast (Plus)");
    assert.match(env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION!, /Ultra Fast: DeepSeek V4\.1 Flash on the ultra-fast route, from your Fast weekly allowance/);
    const line = claudeModelsLine(models, "plus");
    assert.match(line, /DeepSeek V4\.1 Flash 1214 \(Plus\) as Sonnet/);
    assert.match(line, /Kimi K3\.1 \(Plus\) as Opus/);
    assert.match(line, /DeepSeek V4\.1 Flash Ultra Fast \(Plus\) as its own \/model row/);
  });

  it("a Standard-only account and a Free account get no Ultra Fast row", () => {
    const standard = claudeEnv({}, { origin: ORIGIN, key: KEY, models: FREE_TIER_MODELS, plan: "plus" }).env;
    assert.equal(standard.ANTHROPIC_MODEL, CLAUDE_MODEL);
    assert.equal(standard.ANTHROPIC_CUSTOM_MODEL_OPTION, undefined);
    const free = claudeEnv({}, { origin: ORIGIN, key: KEY, models: [ULTRA], plan: "free" }).env;
    assert.equal(free.ANTHROPIC_MODEL, CLAUDE_MODEL);
    assert.equal(free.ANTHROPIC_CUSTOM_MODEL_OPTION, undefined);
  });
});

describe("ENG-751: dl opencode", () => {
  it("reads the list: Fast-only defaults to Ultra Fast; a mixed account defaults to Standard with both listed", () => {
    const fastOnly = opencodeConfig({ origin: ORIGIN, models: [ULTRA], plan: "fast60" });
    assert.equal(fastOnly.model, `dl/${ULTRAFAST_MODEL}`);
    assert.equal(fastOnly.small_model, undefined, "no second model: main is the small model too");
    const providerFast = (fastOnly.provider as Record<string, any>).dl;
    assert.deepEqual(Object.keys(providerFast.models), [ULTRAFAST_MODEL]);
    assert.match(opencodeModelsLine([ULTRA], "fast60"), /DeepSeek V4\.1 Flash Ultra Fast \(Fast \$60\)/);

    const mixed = opencodeConfig({ origin: ORIGIN, models: [...FREE_TIER_MODELS, ULTRA], plan: "plus" });
    assert.equal(mixed.model, `dl/${DEEPSEEK_MODEL}`, "a mixed account defaults to Standard");
    assert.equal(mixed.small_model, `dl/${DEEPSEEK_MODEL}`);
    const provider = (mixed.provider as Record<string, any>).dl;
    assert.deepEqual(Object.keys(provider.models), [DEEPSEEK_MODEL, ULTRAFAST_MODEL]);
    const line = opencodeModelsLine([ULTRA, ...FREE_TIER_MODELS], "plus");
    assert.match(line, /DeepSeek V4\.1 Flash 1214 \(Plus\), dl \/ DeepSeek V4\.1 Flash Ultra Fast \(Plus\)/);
  });
});
