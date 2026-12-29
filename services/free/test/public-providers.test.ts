import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";

/**
 * ENG-754 / ENG-1005: public GET /v1/providers derives from live routing config (providers.ts
 * publicUpstreams), so it cannot drift: hidden Fireworks never appears, paused upstreams are not
 * listed, and the first ready upstream in routing order is where the model is listed (its own
 * status and speed are that upstream's). Each model's flat `providers` list names every public
 * upstream that serves it, sorted by provider id: no order promise and no `backups`.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const GLM_FLASH = "z-ai/glm-5.3-flash";
const HY4 = "tencent/hy4.1-flash";

const LIVE = {
  OPENAI_API_KEY: "sk-openai-test",
  LUMINAL_API_KEY: "lum-test",
  OPENRELAY_API_KEY: "or_test_secret",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: KIMI,
  DEEPINFRA_API_KEY: "di_test_secret",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: [MODEL, KIMI, HY4, GLM_FLASH].join(","),
  AUTOLOOPS_API_KEY: "al_test_secret",
  AUTOLOOPS_STATUS: "paused",
  AUTOLOOPS_MODELS: MODEL,
  FIREWORKS_API_KEY: "fw_test_secret",
};

let ips = 0;
const ip = () => `10.31.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function service(vars: Record<string, string> = {}): Promise<Service> {
  return createService({ OPEN_ADMISSION: "true", ...LIVE, ...vars });
}

async function providers(svc: Service): Promise<{ providers: Array<Record<string, any>> }> {
  const response = await svc.request("GET", "/v1/providers", { ip: ip() });
  assert.equal(response.status, 200);
  return (await response.json()) as { providers: Array<Record<string, any>> };
}

const modelUnder = (body: { providers: Array<Record<string, any>> }, providerId: string, modelId: string) =>
  body.providers.find((provider) => provider.id === providerId)?.models.find((model: Record<string, any>) => model.id === modelId);

/** [provider, status] pairs of a model's flat providers list. */
const providersOf = (model: Record<string, any>) => model.providers.map((entry: Record<string, any>) => [entry.provider, entry.status]);

describe("GET /v1/providers derives from live routing config (ENG-754)", () => {
  it("lists the live providers and models, with no hidden Fireworks or paused Autoloops", async () => {
    const svc = await service();
    const body = await providers(svc);
    assert.deepEqual(body.providers.map((provider) => provider.id), ["openai", "luminal", "openrelay", "deepinfra"]);

    const deepseek = modelUnder(body, "luminal", MODEL);
    assert.ok(deepseek);
    assert.deepEqual([deepseek.id, deepseek.name], [MODEL, "DeepSeek V4.1 Flash 1214"]);
    assert.equal(deepseek.backups, undefined, "no backups key: the flat providers list replaces it");
    assert.deepEqual(providersOf(deepseek), [["deepinfra", "on"], ["luminal", "on"]]);
    // The model's own status and speed are the listing upstream's (Luminal), also one of `providers`.
    const luminal = deepseek.providers.find((entry: Record<string, any>) => entry.provider === "luminal");
    assert.deepEqual([deepseek.status, deepseek.tokensPerSecond, deepseek.ttftMs, deepseek.successRate24h, deepseek.measuredAt], [luminal.status, luminal.tokensPerSecond, luminal.ttftMs, luminal.successRate24h, luminal.measuredAt]);

    const kimi = modelUnder(body, "openrelay", KIMI);
    assert.ok(kimi);
    assert.deepEqual(providersOf(kimi), [["deepinfra", "on"], ["openrelay", "on"]]);

    const deepinfra = body.providers.find((provider) => provider.id === "deepinfra")!;
    assert.deepEqual(deepinfra.models.map((model: Record<string, any>) => model.id), [GLM_FLASH, HY4]);
    for (const model of deepinfra.models) {
      assert.equal(model.backups, undefined);
      assert.deepEqual(providersOf(model), [["deepinfra", "on"]]);
    }

    const text = JSON.stringify(body);
    assert.ok(!text.includes("fireworks"), "hidden Fireworks is never named");
    assert.ok(!text.includes("autoloops"), "paused Autoloops is never named");
    assert.ok(!body.providers.some((provider) => provider.models.some((model: Record<string, any>) => model.providers.some((entry: Record<string, any>) => entry.provider === "autoloops"))));
  });

  it("lists DeepSeek under Open Relay, with every serving upstream flat in providers, when Open Relay is its first choice", async () => {
    const svc = await service({
      OPENRELAY_MODELS: [MODEL, KIMI].join(","),
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    const body = await providers(svc);
    const deepseek = modelUnder(body, "openrelay", MODEL);
    assert.ok(deepseek);
    assert.deepEqual(providersOf(deepseek), [["deepinfra", "on"], ["luminal", "on"], ["openrelay", "on"]]);
    assert.equal(modelUnder(body, "luminal", MODEL), undefined);
  });
});

describe("ENG-783 / ENG-1005: /v1/providers under performanceRouting / tieredSpeedRouting", () => {
  const DEEPINFRA_FIRST = {
    OPENRELAY_MODELS: [MODEL, KIMI].join(","),
    OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0",
    DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
  };

  it("flag off: order still follows firstChoicePercent", async () => {
    const body = await providers(await service(DEEPINFRA_FIRST));
    const deepseek = modelUnder(body, "deepinfra", MODEL);
    assert.ok(deepseek);
    assert.deepEqual(providersOf(deepseek), [["deepinfra", "on"], ["luminal", "on"], ["openrelay", "on"]]);
    assert.equal(modelUnder(body, "openrelay", MODEL), undefined);
  });

  it("performanceRouting on: ignores firstChoicePercent, lists ready upstreams in configured order", async () => {
    const body = await providers(await service({ ...DEEPINFRA_FIRST, PERFORMANCE_ROUTING: "true" }));
    const deepseek = modelUnder(body, "openrelay", MODEL);
    assert.ok(deepseek);
    assert.deepEqual(providersOf(deepseek), [["deepinfra", "on"], ["luminal", "on"], ["openrelay", "on"]]);
    assert.equal(modelUnder(body, "deepinfra", MODEL), undefined);
  });

  it("tieredSpeedRouting on: same neutral configured order", async () => {
    const body = await providers(await service({ ...DEEPINFRA_FIRST, TIERED_SPEED_ROUTING: "true" }));
    const deepseek = modelUnder(body, "openrelay", MODEL);
    assert.ok(deepseek);
    assert.deepEqual(providersOf(deepseek), [["deepinfra", "on"], ["luminal", "on"], ["openrelay", "on"]]);
    assert.equal(modelUnder(body, "deepinfra", MODEL), undefined);
  });

  it("flags on: ready first-choice upstreams come before the model's own provider even with no firstChoicePercent", async () => {
    const env = { OPENRELAY_MODELS: [MODEL, KIMI].join(",") };
    const off = modelUnder(await providers(await service(env)), "luminal", MODEL);
    assert.ok(off);
    assert.deepEqual(providersOf(off), [["deepinfra", "on"], ["luminal", "on"], ["openrelay", "on"]]);
    for (const flag of ["PERFORMANCE_ROUTING", "TIERED_SPEED_ROUTING"]) {
      const body = await providers(await service({ ...env, [flag]: "true" }));
      const deepseek = modelUnder(body, "openrelay", MODEL);
      assert.ok(deepseek, flag);
      assert.deepEqual(providersOf(deepseek), [["deepinfra", "on"], ["luminal", "on"], ["openrelay", "on"]], flag);
    }
  });
});
