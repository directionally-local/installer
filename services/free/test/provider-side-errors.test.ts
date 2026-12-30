import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { TEMPORARILY_UNAVAILABLE_MESSAGE } from "../src/messages.js";

/**
 * ENG-1047: provider-side failures are transient 503s with a retry-after header and a message
 * that names no provider, limit or billing wording. On /anthropic a retryable 503 stays 503
 * (api_error), never 402 billing_error or 429 rate_limit_error.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const DAY = 86_400_000;
const LUMINAL_KEY = "lum_test_secret";
const RELAY_KEY = "or_test_secret";
const DEEPINFRA_KEY = "di_test_secret";

let ips = 0;
const ip = () => `10.61.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

/** A 429 with the given Retry-After, or none when null. */
const rateLimited = (retryAfter: string | null) => () =>
  new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), {
    status: 429,
    headers: { "content-type": "application/json", ...(retryAfter !== null ? { "retry-after": retryAfter } : {}) },
  });

const chat = (service: Service, token: string, model: string, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), headers, body: { model, messages: [{ role: "user", content: "hello" }] } });

const ask = { model: "claude-sonnet-4-5", max_tokens: 1024, messages: [{ role: "user", content: "hello" }] };

const messages = (service: Service, key: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/anthropic/v1/messages?beta=true", {
    token: key,
    headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219" },
    body: { ...ask, ...body },
  });

async function mint(service: Service, token: string, harness = "claude-code"): Promise<string> {
  const response = await service.request("POST", "/v1/harness-keys", { token, body: { harness } });
  assert.equal(response.status, 201, await response.clone().text());
  return ((await response.json()) as { key: string }).key;
}

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

async function anthropicError(response: Response): Promise<Record<string, any>> {
  const body = (await response.json()) as { type: string; error: Record<string, any> };
  assert.equal(body.type, "error");
  return body.error;
}

const FORBIDDEN = ["limit", "credit", "top up", "paused", "billing", "luminal", "open relay", "openrelay", "deepinfra", "fireworks", "openai", "openrouter"];

function assertNoProviderWording(message: string): void {
  const lower = message.toLowerCase();
  for (const word of FORBIDDEN) assert.ok(!lower.includes(word), `message must not mention "${word}": ${message}`);
}

/** The chat route's provider-side error shape. */
function assertChatProviderSideError(response: Response, error: Record<string, any>, code: string): void {
  assert.equal(response.status, 503);
  assert.equal(error.code, code);
  assert.equal(error.retryable, true);
  assert.ok(response.headers.get("retry-after"), "retry-after header");
  assert.equal(error.message, TEMPORARILY_UNAVAILABLE_MESSAGE);
  assertNoProviderWording(error.message);
}

/**
 * The Anthropic route's provider-side error shape. Anthropic's error body carries type, code,
 * message and retryAfter, but not our `retryable` flag (toAnthropicErrorResponse copies only
 * resetsAt/retryAfter/trial/share/signIn/model/reason); the 503 status + retry-after header are
 * what keep it retryable instead of 402 billing_error or 429 rate_limit_error.
 */
function assertAnthropicProviderSideError(response: Response, error: Record<string, any>, code: string): void {
  assert.equal(response.status, 503);
  assert.equal(error.type, "api_error");
  assert.equal(error.code, code);
  assert.ok(response.headers.get("retry-after"), "retry-after header");
  assert.equal(error.message, TEMPORARILY_UNAVAILABLE_MESSAGE);
  assertNoProviderWording(error.message);
}

async function plusAccount(service: Service, token: string): Promise<void> {
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
}

describe("ENG-1047 case 1: an upstream 429 with no other upstream left is a retryable 503 upstream_busy", () => {
  it("on /v1/chat/completions", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      OPENROUTER_API_KEY: "or_test_secret",
      OPENROUTER_DATA_COLLECTION: "allow",
      LUMINAL_API_KEY: "",
      PRIMARY_UPSTREAM: "openrouter",
    });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    service.setOpenRouter(rateLimited("30"));
    const response = await chat(service, token, MODEL);
    assertChatProviderSideError(response, await errorOf(response), "upstream_busy");
  });

  it("on /anthropic/v1/messages", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: LUMINAL_KEY });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const key = await mint(service, token);
    service.setLuminal(rateLimited("30"));
    const response = await messages(service, key);
    assertAnthropicProviderSideError(response, await anthropicError(response), "upstream_busy");
  });
});

describe("ENG-1047 case 2: our provider credit used up is a retryable 503 upstream_unavailable", () => {
  it("on /v1/chat/completions", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: LUMINAL_KEY, LUMINAL_CREDIT_USD: "0.01" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    service.setLuminal(() => completion(luminalUsage(200_000, 50_000)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS); the credit is seen next.
    service.clock.now += 2_000;
    const response = await chat(service, token, MODEL);
    assertChatProviderSideError(response, await errorOf(response), "upstream_unavailable");
  });

  it("on /anthropic/v1/messages", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: LUMINAL_KEY, LUMINAL_CREDIT_USD: "0.01" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const key = await mint(service, token);
    service.setLuminal(() => completion(luminalUsage(200_000, 50_000)));
    assert.equal((await messages(service, key)).status, 200);
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS).
    service.clock.now += 2_000;
    const response = await messages(service, key);
    assertAnthropicProviderSideError(response, await anthropicError(response), "upstream_unavailable");
  });
});

describe("ENG-1047 case 3: Kimi K3.1 provider-side failures are a retryable 503 for harness and tool keys", () => {
  const PAUSED_KIMI = {
    OPEN_ADMISSION: "true",
    PAID_PLANS: "true",
    LUMINAL_API_KEY: LUMINAL_KEY,
    OPENRELAY_API_KEY: RELAY_KEY,
    OPENRELAY_STATUS: "paused",
    DEEPINFRA_API_KEY: DEEPINFRA_KEY,
    DEEPINFRA_STATUS: "paused",
  };

  it("on /v1/chat/completions with a tool key", async () => {
    const service = await createService(PAUSED_KIMI);
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await plusAccount(service, token);
    const made = await service.request("POST", "/v1/keys", { token, ip: ip(), body: { name: "cursor", kind: "tool" } });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const response = await chat(service, key, KIMI, { "user-agent": "Cursor/1.9" });
    assertChatProviderSideError(response, await errorOf(response), "upstream_unavailable");
  });

  it("on /anthropic/v1/messages with a Claude Code key requesting Kimi", async () => {
    const service = await createService(PAUSED_KIMI);
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await plusAccount(service, token);
    const key = await mint(service, token);
    const response = await messages(service, key, { model: KIMI });
    assertAnthropicProviderSideError(response, await anthropicError(response), "upstream_unavailable");
  });
});

describe("ENG-1047 case 3 control: an Autopilot/plain-token caller still gets 402 provider_limit", () => {
  it("for Kimi when its providers are paused", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      PAID_PLANS: "true",
      LUMINAL_API_KEY: LUMINAL_KEY,
      OPENRELAY_API_KEY: RELAY_KEY,
      OPENRELAY_STATUS: "paused",
      DEEPINFRA_API_KEY: DEEPINFRA_KEY,
      DEEPINFRA_STATUS: "paused",
    });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await plusAccount(service, token);
    const response = await chat(service, token, KIMI);
    assert.equal(response.status, 402);
    const error = await errorOf(response);
    assert.equal(error.code, "provider_limit");
    assert.equal(error.reason, "paused");
  });
});

describe("ENG-1047 allowance control: a user's own spent weekly allowance still gets the existing 402 limit", () => {
  it("on /v1/chat/completions", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: LUMINAL_KEY, DEEPSEEK_WEEKLY_USD_CAP: "0.01" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    service.setLuminal(() => completion(luminalUsage(10_000_000, 0)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 402);
    const error = await errorOf(response);
    assert.equal(error.code, "quota_exceeded");
    assert.equal(error.reason, "spend");
  });

  it("on /anthropic/v1/messages", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: LUMINAL_KEY, DEEPSEEK_WEEKLY_USD_CAP: "0.01" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const key = await mint(service, token);
    service.setLuminal(() => completion(luminalUsage(10_000_000, 0)));
    assert.equal((await messages(service, key)).status, 200);
    const response = await messages(service, key);
    assert.equal(response.status, 402);
    const error = await anthropicError(response);
    assert.equal(error.type, "billing_error");
    assert.equal(error.code, "quota_exceeded");
  });
});
