import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { estimatePromptTokens, realisticPromptTokens } from "../src/quota.js";

/**
 * ENG-1031: a paid request whose primaries are cooling must not be sent to a cold below-floor
 * emergency backup when it is non-streaming or a large prompt; it fails fast with a retryable
 * 503 instead of paying a 60-80 s cold call. Small streaming prompts may still use the backup.
 */

const DAY = 86_400_000;
const ALL_ON = {
  OPENRELAY_API_KEY: "or_test_dummy",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "di_test_dummy",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "rel_test_dummy",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "inf_test_dummy",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "fw_test_dummy",
};
const TIMEOUTS = {
  OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
  OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "0.05",
  DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
  DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS: "0.05",
  RELACE_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
  RELACE_NON_STREAM_TIMEOUT_SECONDS: "0.05",
  INFERACT_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
  INFERACT_NON_STREAM_TIMEOUT_SECONDS: "0.05",
};
const PAID_ENV = {
  OPEN_ADMISSION: "true",
  DL_ONLY: "false",
  PAID_PLANS: "true",
  TIERED_SPEED_ROUTING: "true",
  TIER_EVALUATION_INTERVAL_MS: "1000",
  ...ALL_ON,
  ...TIMEOUTS,
  LUMINAL_API_KEY: "lum-test",
  LUMINAL_CREDIT_USD: "0",
};

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function setProbes(service: Service, entries: Record<string, number>): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
  for (const [provider, tps] of Object.entries(entries)) for (let i = 0; i < 3; i++) insert.run(service.clock.now - i * 60_000, provider, MODEL, 1, 200, tps, 50);
}

function requestRows(service: Service): Array<{ model: string; upstream: string; status: string }> {
  return dbOf(service).prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<{ model: string; upstream: string; status: string }>;
}

function cooldownRows(service: Service): string[] {
  return (dbOf(service).prepare("SELECT key FROM settings WHERE key LIKE 'cooldown:%' ORDER BY key").all() as Array<{ key: string }>).map((row) => row.key);
}

let ips = 0;
const ip = () => `10.96.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

const chat = (service: Service, token: string, body: Record<string, unknown>) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body });

const answered = () =>
  Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) });

const streamed = () =>
  sse([
    JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: luminalUsage(100, 10) }),
  ]);

async function world(): Promise<{ service: Service; token: string }> {
  const service = await createService({ ...PAID_ENV });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
  return { service, token };
}

/** Two evaluations so the below-floor providers are held below by hysteresis. */
async function warmed(): Promise<{ service: Service; token: string }> {
  const { service, token } = await world();
  setProbes(service, { inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 });
  // Expire the empty-measures cache populated by the earlier gate call before the probes existed.
  service.clock.now += 61_000;
  service.setInferact(answered);
  assert.equal((await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "warm up one" }] })).status, 200);
  service.clock.now += 1_500;
  assert.equal((await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "warm up two" }] })).status, 200);
  return { service, token };
}

async function coolPrimaries(service: Service): Promise<void> {
  const dir = service.directory();
  await dir.coolDownProvider("inferact", service.clock.now + 30_000, MODEL);
  await dir.coolDownProvider("relace", service.clock.now + 30_000, MODEL);
}

describe("ENG-1031: paid cold emergency backup is blocked for non-stream and large prompts", () => {
  it("two first-byte timeouts on two paid primaries leave them out of cooldown; the retry stays on the warm primary and never reaches OpenRelay", async () => {
    const { service, token } = await warmed();
    const inferactBefore = service.calls.inferact.length;
    let openrelayCalls = 0;
    service.setInferact(() => {
      service.clock.now += 20_000;
      return new Promise<Response>(() => undefined);
    });
    service.setRelace(() => {
      service.clock.now += 13_000;
      return new Promise<Response>(() => undefined);
    });
    service.setDeepInfra(() => {
      service.clock.now += 12_000;
      return new Promise<Response>(() => undefined);
    });
    service.setOpenRelay(() => {
      openrelayCalls += 1;
      service.clock.now += 79_500;
      return answered();
    });

    const body = { model: MODEL, messages: [{ role: "user", content: "x".repeat(400_000) }] };
    const rowsBefore = requestRows(service).length;
    const clockBefore = service.clock.now;
    const response = await chat(service, token, body);
    assert.equal(response.status, 503);
    const error = (await response.json()) as any;
    assert.equal(error.error.code, "upstream_timeout");
    assert.deepEqual(requestRows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]), [
      ["inferact", "upstream_timeout"],
      ["relace", "upstream_timeout"],
    ]);
    assert.deepEqual(cooldownRows(service), [], "single timeouts do not cool");
    assert.equal(openrelayCalls, 0, "OpenRelay was never called");
    assert.equal(service.calls.deepinfra.length, 0, "DeepInfra was never called");
    assert.ok(service.clock.now - clockBefore <= 45_000, "the chain stopped after two providers");

    service.setInferact(answered);
    service.setRelace(answered);
    service.clock.now += 2_500;
    const retry = await chat(service, token, body);
    assert.equal(retry.status, 200);
    assert.equal(service.calls.inferact.length, inferactBefore + 2, "the retry stays on the warm primary");
    assert.equal(openrelayCalls, 0, "OpenRelay is still never called");
  });

  it("when every paid primary is cooling, a paid non-stream (or large) request fails fast 503 instead of a cold below-floor call", async () => {
    const { service, token } = await warmed();
    await coolPrimaries(service);
    let deepinfraCalls = 0;
    let openrelayCalls = 0;
    service.setDeepInfra(() => {
      deepinfraCalls += 1;
      service.clock.now += 60_000;
      return answered();
    });
    service.setOpenRelay(() => {
      openrelayCalls += 1;
      service.clock.now += 79_500;
      return answered();
    });

    const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.retryable, true);
    assert.equal(body.error.reason, "primary_cooling");
    assert.equal(response.headers.get("retry-after"), "30");
    assert.equal(deepinfraCalls, 0);
    assert.equal(openrelayCalls, 0);
  });

  it("a small streaming prompt may still use the emergency backup while the primaries cool", async () => {
    const { service, token } = await warmed();
    await coolPrimaries(service);
    let deepinfraCalls = 0;
    let openrelayCalls = 0;
    service.setDeepInfra(() => {
      deepinfraCalls += 1;
      return streamed();
    });
    service.setOpenRelay(() => {
      openrelayCalls += 1;
      return streamed();
    });

    const response = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 200);
    assert.equal(deepinfraCalls, 1);
    assert.equal(openrelayCalls, 0);
  });

  it("a paid account out of plan tokens during a cooldown window gets its 402, not primary_cooling", async () => {
    const { service, token } = await warmed();
    const admin = await adminCookie(service);
    const set = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "planTokens.plus.deepseek": 1000 } });
    assert.equal(set.status, 200);
    await coolPrimaries(service);

    const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 402);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "plan_limit");
  });

  it("a large streaming prompt is blocked too", async () => {
    const { service, token } = await warmed();
    await coolPrimaries(service);
    let deepinfraCalls = 0;
    let openrelayCalls = 0;
    service.setDeepInfra(() => {
      deepinfraCalls += 1;
      return streamed();
    });
    service.setOpenRelay(() => {
      openrelayCalls += 1;
      return streamed();
    });

    const body = { model: MODEL, stream: true, messages: [{ role: "user", content: "x".repeat(400_000) }] };
    const promptTokens = realisticPromptTokens(estimatePromptTokens(JSON.stringify(body).length));
    assert.ok(promptTokens >= 50_000, `prompt is large enough (${promptTokens})`);
    const response = await chat(service, token, body);
    assert.equal(response.status, 503);
    const error = (await response.json()) as any;
    assert.equal(error.error.reason, "primary_cooling");
    assert.equal(deepinfraCalls, 0);
    assert.equal(openrelayCalls, 0);
  });
});
