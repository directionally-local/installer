import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, liquidCompletion, luminalUsage, MODEL, type Service } from "./harness.js";
import { fallbackNoticeKey } from "../src/plan-limits.js";

/**
 * ENG-504: a paid plan's fallback notice ("Kimi K3.1 used up until Mon 00:00 UTC, now using
 * DeepSeek V4.1 Flash.") names a standing weekly condition, so it is claimed once a week per
 * requested→served pair. A client that sends one request per tool call (OpenCode) sees it once,
 * not on every answer.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4-flash";
const GLM = "z-ai/glm-5.3-flash";
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on" };
const DAY = 86_400_000;

let ips = 0;
const ip = () => `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account 100 a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), headers, body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

async function contentOf(response: Response): Promise<string> {
  const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
  return body.choices[0]!.message.content;
}

const NOTICE = "Kimi K3.1 used up until Mon 00:00 UTC, now using DeepSeek V4.1 Flash.";

describe("ENG-504: a plan fallback notice is claimed once a week", () => {
  it("shows the fallback notice on the first answer only, and keeps serving DeepSeek", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    // 120,000 fresh tokens: more than the 100,000 counted Kimi tokens this test gives the plan.
    service.setLiquid(() => liquidCompletion(luminalUsage(120_000, 10), 0.3));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    service.setLuminal(() => completion(luminalUsage(100, 10)));

    const first = await chat(service, token, KIMI);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-dl-notice"), NOTICE);
    assert.equal(first.headers.get("x-dl-fallback"), MODEL);
    assert.equal(await contentOf(first), `[dl.new] ${NOTICE}\n\nhi`);

    for (const response of [await chat(service, token, KIMI), await chat(service, token, KIMI)]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-dl-notice"), null);
      assert.equal(await contentOf(response), "hi");
      assert.equal(response.headers.get("x-dl-fallback"), MODEL, "still served by DeepSeek");
    }
  });

  it("does not claim a notice for a model that is not falling back", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    service.setLiquid(() => liquidCompletion(luminalUsage(120_000, 10), 0.3));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    // GLM has its own room, so it is served by GLM (Liquid's wire id), not a fallback.
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.0001));
    const response = await chat(service, token, GLM);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-notice"), null);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    assert.equal(await contentOf(response), "hi");
    assert.equal(service.calls.liquid.at(-1)!.body.model, "glm-5.3-flash");
  });

  it("keys a fallback notice by the requested→served pair", () => {
    assert.equal(fallbackNoticeKey(KIMI, MODEL), `fallback:${KIMI}:${MODEL}`);
    assert.notEqual(fallbackNoticeKey(KIMI, MODEL), fallbackNoticeKey(GLM, MODEL));
    assert.notEqual(fallbackNoticeKey(KIMI, MODEL), fallbackNoticeKey(KIMI, HY4));
  });
});
