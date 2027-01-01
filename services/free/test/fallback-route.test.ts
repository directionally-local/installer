import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";

/**
 * ENG-1164: a request to a model with a fallback (GLM 5.3 Flash -> DeepSeek) fails over to that
 * fallback model when its own provider (Luminal) is not ready, by using the fallback model's
 * live serving route (DeepSeek's first-choice upstreams: DeepInfra, Open Relay). Never to the
 * provider that just failed when another can serve the fallback model; and when Luminal is
 * ready the fallback still goes to Luminal as before.
 */

const GLM = "z-ai/glm-5.3-flash";

const BASE_ENV = {
  OPEN_ADMISSION: "true",
  GITHUB_CLIENT_ID: "gh-client",
  GITHUB_CLIENT_SECRET: "gh-secret",
  TOKEN_SIGNING_KEY: "x".repeat(32),
};

/** GLM only on DeepInfra, DeepSeek on DeepInfra and Open Relay, Luminal not ready (no key). */
const ROUTED = {
  ...BASE_ENV,
  DEEPINFRA_API_KEY: "di-test",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: `${GLM},${MODEL}`,
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  LUMINAL_API_KEY: "",
  OPENROUTER_API_KEY: "",
};

let ips = 0;
const ip = () => `10.44.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = ROUTED): Promise<{ service: Service; token: string }> {
  const service = await createService(vars);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

function rows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT model, upstream, status, upstream_error FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

/** A completed answer that is empty: no content, tool calls or reasoning (upstream_empty). */
const emptyCompletion = () =>
  Response.json({
    id: "di_empty",
    object: "chat.completion",
    model: "zai-org/GLM-5.3-Flash",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "" } }],
    usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
  });

/** A normal DeepSeek completion, as Open Relay or Luminal answers it. */
const answered = (usage: Record<string, unknown> | undefined) =>
  new Response(JSON.stringify({ id: "gen_1", object: "chat.completion", model: MODEL, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], ...(usage ? { usage } : {}) }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("ENG-1164: fallback model failover when the fallback's own provider is not ready", () => {
  it("retries a GLM empty answer on DeepSeek's live route, not the DeepInfra that just failed", async () => {
    const { service, token } = await member();
    service.setDeepInfra(() => emptyCompletion());
    service.setOpenRelay(() => answered({ prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }));

    const response = await chat(service, token, GLM);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("x-dl-fallback"), MODEL);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0);
    assert.equal(service.calls.openrelay[0]!.body.model, "openrelay/deepseek-v4.1-flash");
    assert.deepEqual(
      rows(service).map((row) => [row.model, row.upstream, row.status, row.upstream_error]),
      [
        [GLM, "deepinfra", "upstream_empty", 1],
        [MODEL, "openrelay", "ok", 0],
      ],
    );
  });

  it("does not retry the fallback model on the provider that just failed when it is DeepSeek's only route", async () => {
    const { service, token } = await member({ ...ROUTED, OPENRELAY_MODELS: "none" });
    service.setDeepInfra(() => emptyCompletion());

    const response = await chat(service, token, GLM);
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: { code: string; retryable: boolean } };
    assert.equal(body.error.code, "upstream_unavailable");
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.deepEqual(
      rows(service).map((row) => [row.model, row.upstream, row.status]),
      [[GLM, "deepinfra", "upstream_empty"]],
    );
  });

  it("keeps failing over to Luminal when Luminal is ready", async () => {
    const { service, token } = await member({ ...ROUTED, LUMINAL_API_KEY: "lum-test", LUMINAL_CREDIT_USD: "1000" });
    service.setDeepInfra(() => emptyCompletion());
    service.setLuminal(() => answered(luminalUsage(10, 1)));

    const response = await chat(service, token, GLM);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("x-dl-fallback"), MODEL);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.deepEqual(
      rows(service).map((row) => [row.model, row.upstream, row.status]),
      [
        [GLM, "deepinfra", "upstream_empty"],
        [MODEL, "luminal", "ok"],
      ],
    );
  });
});
