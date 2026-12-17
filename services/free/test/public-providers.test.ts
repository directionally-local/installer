import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";

/**
 * ENG-754: public GET /v1/providers derives from live routing config (providers.ts publicUpstreams),
 * so it cannot drift: retired Liquid and hidden Fireworks never appear, paused upstreams are not
 * listed, and the first ready upstream in routing order is the primary with the rest as backups.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const GLM_FLASH = "z-ai/glm-5.3-flash";
const HY4 = "tencent/hy4-flash";

const LIVE = {
  OPENAI_API_KEY: "sk-openai-test",
  LUMINAL_API_KEY: "lum-test",
  OPENRELAY_API_KEY: "or_test_secret",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: KIMI,
  DEEPINFRA_API_KEY: "di_test_secret",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: [MODEL, KIMI, HY4, GLM_FLASH].join(","),
  LIQUID_INFERENCE_API_KEY: "sk-liquid-test",
  LIQUID_STATUS: "on",
  LIQUID_MODELS: KIMI,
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

describe("GET /v1/providers derives from live routing config (ENG-754)", () => {
  it("lists the live providers and models, with no retired Liquid, hidden Fireworks or paused Autoloops", async () => {
    const svc = await service();
    const body = await providers(svc);
    assert.deepEqual(body.providers.map((provider) => provider.id), ["openai", "luminal", "openrelay", "deepinfra"]);

    const deepseek = modelUnder(body, "luminal", MODEL);
    assert.ok(deepseek);
    assert.deepEqual([deepseek.id, deepseek.name], [MODEL, "DeepSeek V4.1 Flash"]);
    assert.deepEqual(deepseek.backups.map((backup: Record<string, any>) => [backup.provider, backup.status]), [["deepinfra", "on"]]);

    const kimi = modelUnder(body, "openrelay", KIMI);
    assert.ok(kimi);
    assert.deepEqual(kimi.backups.map((backup: Record<string, any>) => [backup.provider, backup.status]), [["deepinfra", "on"]]);

    const deepinfra = body.providers.find((provider) => provider.id === "deepinfra")!;
    assert.deepEqual(deepinfra.models.map((model: Record<string, any>) => model.id), [GLM_FLASH, HY4]);
    for (const model of deepinfra.models) assert.equal(model.backups, undefined);

    const text = JSON.stringify(body);
    assert.ok(!text.includes("liquid"), "retired Liquid is never named");
    assert.ok(!text.includes("fireworks"), "hidden Fireworks is never named");
    assert.ok(!text.includes("autoloops"), "paused Autoloops is never named");
    assert.ok(!body.providers.some((provider) => provider.models.some((model: Record<string, any>) => (model.backups ?? []).some((backup: Record<string, any>) => backup.provider === "autoloops"))));
  });

  it("lists DeepSeek under Open Relay with Luminal as a backup when Open Relay is its first choice", async () => {
    const svc = await service({
      OPENRELAY_MODELS: [MODEL, KIMI].join(","),
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    const body = await providers(svc);
    const deepseek = modelUnder(body, "openrelay", MODEL);
    assert.ok(deepseek);
    assert.deepEqual(deepseek.backups.map((backup: Record<string, any>) => [backup.provider, backup.status]), [["deepinfra", "on"], ["luminal", "on"]]);
    assert.equal(modelUnder(body, "luminal", MODEL), undefined);
  });
});
