import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canonicalModelId, DEEPSEEK_MODEL, GLM_MODEL, hasGlm, hasHy4, hasKimi, hasModel, HY4_ALIAS_MODEL, HY4_MODEL, isHy4Model, KIMI_MODEL, claudePlanRoles, planModelLabel, planModelName, planModelsLine, planOrder, planProviderName } from "./plan-models.js";
import { planName } from "./dl-key.js";
import { FREE_TIER_MODELS, freeTierModels, opencodeConfig, opencodeModelsLine } from "./opencode.js";
import { piModelsLine, piProvider } from "./pi.js";

const KIMI = { id: KIMI_MODEL, name: "Kimi K3.1 Pro", contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true };
const HY4 = { id: HY4_MODEL, name: "Hy4.1 Flash", contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true };
const GLM = { id: GLM_MODEL, name: "GLM 5.3 Flash", contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true };
const PLUS = [KIMI, ...FREE_TIER_MODELS];
const ALL = [GLM, HY4, KIMI, ...FREE_TIER_MODELS];

describe("the plan's models in each agent", () => {
  it("names them as dl.new does, DeepSeek first", () => {
    assert.deepEqual(planOrder(PLUS).map(planModelName), ["DeepSeek V4.1 Flash 1214", "Kimi K3.1"]);
    assert.equal(planModelName({ id: "x/other", name: "Other" }), "Other");
    assert.equal(planModelLabel({ id: DEEPSEEK_MODEL }, null), "dl / DeepSeek V4.1 Flash 1214 (Free)");
    assert.equal(planModelLabel({ id: KIMI_MODEL }, "plus"), "dl / Kimi K3.1 (Plus)");
    assert.equal(planModelLabel({ id: "x/other", name: "Other" }, "max"), "dl / Other (Max)");
    assert.equal(planProviderName(null), "dl");
    assert.equal(planProviderName(undefined), "dl");
    // GET /v1/me names the Free plan "free" (a string), not null.
    assert.equal(planProviderName("free"), "dl");
    assert.equal(planProviderName("Free"), "dl");
    assert.equal(planProviderName("FREE"), "dl");
    assert.equal(planProviderName(""), "dl");
    assert.equal(planProviderName("  "), "dl");
    assert.equal(planProviderName("plus"), "dl (Plus)");
    assert.equal(planProviderName("max"), "dl (Max)");
    assert.ok(hasKimi(PLUS));
    assert.ok(!hasKimi(FREE_TIER_MODELS));
    assert.equal(planModelsLine(["DeepSeek V4.1 Flash 1214"], "switch with /model"), "Model on your plan: DeepSeek V4.1 Flash 1214", "nothing to switch to");
    assert.equal(planModelsLine([]), "Model on your plan: DeepSeek V4.1 Flash 1214");
  });

  it("names the try plan \"Try\" when a plan is passed through", () => {
    assert.equal(planName("try"), "Try");
    assert.equal(planModelLabel({ id: DEEPSEEK_MODEL }, "try"), "dl / DeepSeek V4.1 Flash 1214 (Try)");
    assert.equal(planProviderName("try"), "dl (Try)");
  });

  it("names Hy4 and GLM, orders all four, and maps Claude's rows by role", () => {
    assert.equal(planModelName({ id: HY4_MODEL }), "Hy4.1 Flash");
    assert.equal(planModelName({ id: HY4_ALIAS_MODEL }), "Hy4.1 Flash");
    assert.equal(canonicalModelId(HY4_ALIAS_MODEL), HY4_MODEL);
    assert.equal(canonicalModelId(HY4_MODEL), HY4_MODEL);
    assert.equal(canonicalModelId("x/other"), "x/other");
    assert.ok(isHy4Model(HY4_MODEL));
    assert.ok(isHy4Model(HY4_ALIAS_MODEL));
    assert.ok(!isHy4Model(GLM_MODEL));
    assert.equal(planModelName({ id: GLM_MODEL }), "GLM 5.3 Flash");
    assert.deepEqual(planOrder(ALL).map(planModelName), ["DeepSeek V4.1 Flash 1214", "Kimi K3.1", "Hy4.1 Flash", "GLM 5.3 Flash"]);
    assert.ok(hasModel(ALL, HY4_MODEL));
    assert.ok(hasHy4(ALL));
    assert.ok(hasHy4([{ id: HY4_ALIAS_MODEL }]));
    assert.ok(hasGlm(ALL));
    assert.ok(!hasHy4(FREE_TIER_MODELS));
    assert.ok(!hasGlm(FREE_TIER_MODELS));
    assert.deepEqual(claudePlanRoles(ALL), { opus: KIMI_MODEL, sonnet: DEEPSEEK_MODEL, haiku: HY4_MODEL, fable: GLM_MODEL });
    assert.deepEqual(claudePlanRoles([...FREE_TIER_MODELS, { id: HY4_ALIAS_MODEL }]), { opus: DEEPSEEK_MODEL, sonnet: DEEPSEEK_MODEL, haiku: HY4_MODEL, fable: DEEPSEEK_MODEL });
    assert.deepEqual(planOrder([GLM, { id: HY4_ALIAS_MODEL }, KIMI, ...FREE_TIER_MODELS]).map((model) => model.id), [DEEPSEEK_MODEL, KIMI_MODEL, HY4_ALIAS_MODEL, GLM_MODEL]);
    assert.deepEqual(claudePlanRoles(FREE_TIER_MODELS), { opus: DEEPSEEK_MODEL, sonnet: DEEPSEEK_MODEL, haiku: DEEPSEEK_MODEL, fable: DEEPSEEK_MODEL });
    assert.deepEqual(claudePlanRoles([...FREE_TIER_MODELS, KIMI]), { opus: KIMI_MODEL, sonnet: DEEPSEEK_MODEL, haiku: DEEPSEEK_MODEL, fable: DEEPSEEK_MODEL });
  });

  it("OpenCode and Pi list both under the dl provider on Plus and Max, with each agent's own switch", () => {
    assert.equal(opencodeModelsLine(PLUS, "plus"), "Models on your plan: dl / DeepSeek V4.1 Flash 1214 (Plus), dl / Kimi K3.1 (Plus) — switch with /models (under dl)");
    assert.equal(opencodeModelsLine(FREE_TIER_MODELS), "Model on your plan: dl / DeepSeek V4.1 Flash 1214 (Free)");
    assert.deepEqual(Object.keys((opencodeConfig({ origin: "https://x", models: PLUS, plan: "plus" }).provider as any).dl.models), [KIMI_MODEL, DEEPSEEK_MODEL]);
    assert.equal((opencodeConfig({ origin: "https://x", models: PLUS, plan: "plus" }) as any).model, `dl/${DEEPSEEK_MODEL}`, "DeepSeek stays the default");
    assert.equal(piModelsLine(PLUS, "plus"), "Models on your plan: dl / DeepSeek V4.1 Flash 1214 (Plus), dl / Kimi K3.1 (Plus) — switch with /model");
    assert.deepEqual((piProvider({ origin: "https://x", models: PLUS, plan: "plus" }).models as Array<{ id: string }>).map((model) => model.id), [KIMI_MODEL, DEEPSEEK_MODEL]);
  });

  it("freeTierModels canonicalises Hy4's old id and name, and lists both ids once", async () => {
    const answer = (data: unknown[]) => async () => new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
    const legacy = await freeTierModels(answer([{ id: HY4_ALIAS_MODEL, name: "Hy4 Flash", context_window: 1_048_576, max_output_tokens: 65_536, vision: true }]), "https://x", "k");
    assert.deepEqual(legacy.map((model) => [model.id, model.name]), [[HY4_MODEL, "Hy4.1 Flash"]]);
    const both = await freeTierModels(answer([
      { id: HY4_ALIAS_MODEL, name: "Hy4 Flash", context_window: 1_048_576, max_output_tokens: 65_536, vision: true },
      { id: HY4_MODEL, name: "Hy4.1 Flash", context_window: 1_048_576, max_output_tokens: 65_536, vision: true },
    ]), "https://x", "k");
    assert.deepEqual(both.map((model) => [model.id, model.name]), [[HY4_MODEL, "Hy4.1 Flash"]]);
  });
});
