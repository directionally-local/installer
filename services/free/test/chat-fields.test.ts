import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";
import { CHAT_FIELDS, chatPayload, OPENRELAY_FIELDS } from "../src/providers.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-440: every OpenAI-compatible upstream that used to spread the raw client chat body now
 * builds its payload from CHAT_FIELDS via chatPayload. Unsupported fields (routing, privacy,
 * logging, metadata, thinking, client user, unknown fields) never reach an upstream.
 */

const KEY = "sk_test_dummy";

let ips = 0;
const ip = () => `10.44.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: KEY, LUMINAL_API_KEY: KEY, ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

async function forceShares(service: Service, admin: string, shares: Record<string, number>): Promise<void> {
  const set = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { ...shares, force: true } });
  assert.equal(set.status, 200, await set.clone().text());
}

const UNSUPPORTED = ["store", "metadata", "logprobs", "top_logprobs", "thinking", "foo", "safety_identifier", "n", "service_tier", "verbosity", "reasoning", "stream_options", "models", "route", "transforms", "plugins"];

const CLIENT_BODY = {
  temperature: 0.3,
  top_p: 0.9,
  reasoning: { effort: "high" },
  store: true,
  metadata: { x: 1 },
  provider: { order: ["x"] },
  logprobs: true,
  top_logprobs: 2,
  thinking: { type: "enabled" },
  foo: "bar",
  user: "client-user",
  prompt_cache_key: "client-key",
  safety_identifier: "client-safety",
  session_id: "client-session",
  n: 2,
  service_tier: "flex",
  verbosity: "high",
  stream_options: { include_usage: false },
  max_completion_tokens: 1000000,
  max_tokens: 1000000,
  usage: { include: true },
  models: ["x"],
  route: "fallback",
  transforms: ["x"],
  plugins: [{ id: "x" }],
};

function assertForwarded(body: Record<string, unknown>, label: string): void {
  assert.deepEqual(body.messages, [{ role: "user", content: "hello" }], label);
  assert.equal(body.temperature, 0.3, label);
  assert.equal(body.top_p, 0.9, label);
  // OpenRouter's registry route strips reasoning.effort; every other upstream maps it.
  if (label !== "openrouter-registry") assert.equal(body.reasoning_effort, "high", label);
  for (const field of UNSUPPORTED) assert.equal(body[field], undefined, `${label}: ${field}`);
  assert.notDeepEqual(body.provider, { order: ["x"] }, label);
  assert.notEqual(body.max_tokens, 1000000, label);
  assert.notEqual(body.max_completion_tokens, 1000000, label);
  // The registry OpenRouter route sends no user; every other upstream sends our dl- hash.
  if (label !== "openrouter-registry") assert.match(String(body.user), /^dl-[0-9a-f]{32}$/, label);
  assert.notEqual(body.user, "client-user", label);
}

describe("ENG-440: chatPayload helper", () => {
  it("CHAT_FIELDS is the same 12 standard fields as OPENRELAY_FIELDS, without stream", () => {
    assert.deepEqual([...CHAT_FIELDS], [...OPENRELAY_FIELDS]);
    assert.equal(CHAT_FIELDS.length, 12);
    assert.equal((CHAT_FIELDS as readonly string[]).includes("stream"), false);
  });

  it("copies only CHAT_FIELDS, maps reasoning.effort, and merges extra on top", () => {
    const payload = chatPayload(
      { messages: [{ role: "user", content: "hi" }], temperature: 0.5, stop: ["x"], reasoning: { effort: "high" }, store: true, metadata: { a: 1 }, user: "client", foo: "bar", stream: true },
      { model: "m", max_tokens: 10, user: "dl-x", stream: false },
    );
    assert.deepEqual(payload, { messages: [{ role: "user", content: "hi" }], temperature: 0.5, stop: ["x"], reasoning_effort: "high", model: "m", max_tokens: 10, user: "dl-x", stream: false });
  });

  it("keeps an explicit reasoning_effort over reasoning.effort, ignores non-string effort, and skips undefined fields", () => {
    assert.equal(chatPayload({ reasoning_effort: "low", reasoning: { effort: "high" } }).reasoning_effort, "low");
    assert.equal(chatPayload({ reasoning: { effort: 3 } }).reasoning_effort, undefined);
    assert.equal(chatPayload({ reasoning: null }).reasoning_effort, undefined);
    const payload = chatPayload({ temperature: undefined, top_p: 1 });
    assert.equal("temperature" in payload, false);
    assert.equal(payload.top_p, 1);
    assert.deepEqual(chatPayload({}), {});
  });
});

describe("ENG-440: upstream payloads drop unsupported client fields", () => {
  it("luminal", async () => {
    const { service, token } = await member();
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.luminal.length, 1);
    const body = service.calls.luminal[0]!.body;
    assertForwarded(body, "luminal");
    assert.equal(body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
    assert.equal(typeof body.max_completion_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("deepinfra", async () => {
    const { service, token, admin } = await member({ DEEPINFRA_API_KEY: KEY, DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: MODEL, DEEPINFRA_CREDIT_USD: "1000", DEEPINFRA_WEEKLY_CREDIT_USD: "1000" });
    await forceShares(service, admin, { "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100 });
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    const body = service.calls.deepinfra[0]!.body;
    assertForwarded(body, "deepinfra");
    assert.equal(body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
    assert.equal(typeof body.max_completion_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("relace", async () => {
    const { service, token, admin } = await member({ RELACE_API_KEY: KEY, RELACE_STATUS: "on", RELACE_MODELS: MODEL, RELACE_CREDIT_USD: "1000", RELACE_WEEKLY_CREDIT_USD: "1000" });
    await forceShares(service, admin, { "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100 });
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.relace.length, 1);
    const body = service.calls.relace[0]!.body;
    assertForwarded(body, "relace");
    assert.equal(body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
    assert.equal(typeof body.max_completion_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("inferact", async () => {
    const { service, token, admin } = await member({ INFERACT_API_KEY: KEY, INFERACT_STATUS: "on", INFERACT_MODELS: MODEL, INFERACT_CREDIT_USD: "1000", INFERACT_WEEKLY_CREDIT_USD: "1000" });
    await forceShares(service, admin, { "firstChoicePercent.inferact.deepseek-v4.1-flash-1214": 100 });
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.inferact.length, 1);
    const body = service.calls.inferact[0]!.body;
    assertForwarded(body, "inferact");
    assert.equal(body.model, "deepseek-v4.1-flash-1214");
    assert.equal(typeof body.max_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("fireworks", async () => {
    const { service, token } = await member({ FIREWORKS_API_KEY: KEY, FIREWORKS_ALLOWLIST: "100" });
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    const body = service.calls.fireworks[0]!.body;
    assertForwarded(body, "fireworks");
    assert.equal(body.model, "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast");
    assert.equal(typeof body.max_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("openrouter (legacy route)", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "openrouter", OPENROUTER_API_KEY: KEY });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.openRouter.length, 1);
    const body = service.calls.openRouter[0]!.body;
    assertForwarded(body, "openrouter");
    assert.equal(body.model, MODEL);
    assert.equal(typeof body.max_tokens, "number");
    assert.equal(body.stream, false);
    assert.deepEqual(body.usage, { include: true });
    assert.equal((body.provider as Record<string, unknown>).allow_fallbacks, true);
  });

  it("openrouter (registry route)", async () => {
    // ENG-1223: the registry OpenRouter route is an allowlistedOnly pilot (person 100 is alice below).
    const { service, token } = await member({ OPENROUTER_STATUS: "on", OPENROUTER_CREDIT_USD: "100", OPENROUTER_WEEKLY_CREDIT_USD: "10", OPENROUTER_ALLOWLIST: "100" });
    service.setLuminal(() => new Response("unavailable", { status: 503 }));
    // The registry route refuses client routing/privacy overrides up front (400); send the rest.
    const { provider: _provider, route: _route, models: _models, transforms: _transforms, ...clientBody } = CLIENT_BODY;
    const response = await chat(service, token, MODEL, clientBody);
    assert.equal(response.status, 200);
    assert.equal(service.calls.openRouter.length, 1);
    const body = service.calls.openRouter[0]!.body;
    assertForwarded(body, "openrouter-registry");
    assert.equal(body.model, MODEL);
    assert.equal(typeof body.max_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("openrelay", async () => {
    const { service, token, admin } = await member({ OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_CREDIT_USD: "1000", OPENRELAY_WEEKLY_CREDIT_USD: "1000" });
    await forceShares(service, admin, { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100 });
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    const body = service.calls.openrelay[0]!.body;
    assertForwarded(body, "openrelay");
    assert.equal(body.model, "openrelay/deepseek-v4.1-flash");
    assert.equal(typeof body.max_tokens, "number");
    assert.equal(body.stream, false);
  });

  it("autoloops", async () => {
    // ENG-1152: an ordinary hidden first-choice upstream now, reached by its share like the rest.
    const { service, token, admin } = await member({ AUTOLOOPS_API_KEY: KEY, AUTOLOOPS_STATUS: "on", AUTOLOOPS_MODELS: MODEL, AUTOLOOPS_CREDIT_USD: "1000", AUTOLOOPS_WEEKLY_CREDIT_USD: "1000" });
    await forceShares(service, admin, { "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214": 100 });
    const response = await chat(service, token, MODEL, CLIENT_BODY);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    const body = service.calls.autoloops[0]!.body;
    assertForwarded(body, "autoloops");
    assert.equal(body.model, "deepseek-v4.1-flash");
    assert.equal(typeof body.max_tokens, "number");
    assert.equal(body.stream, false);
  });
});
