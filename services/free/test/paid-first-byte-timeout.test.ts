import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";
import { luminalFirstByteTimeoutForPrompt, paidFirstByteTimeoutForPrompt, readFreeConfig } from "../src/config.js";
import { conversationKeyFor } from "../src/conversation-affinity.js";
import { modelById } from "../src/models.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { firstByteTimeoutMsFor } = await import("../src/app.js");

/**
 * ENG-1038: paid-tier streaming first-byte timeouts grow with the uncached part of the prompt on
 * the paid first-choice providers (inferact, relace), using the conversation's last cache share.
 */

const BASE_ENV = { GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };

describe("ENG-1038: paid first-byte timeout grows with the uncached prompt", () => {
  it("uses the cold estimate when no cache share is known", () => {
    // 200,000 estimate = 100,000 real tokens; 5 + (100,000 - 8,000) / 8,000 = 16.5 s.
    assert.equal(paidFirstByteTimeoutForPrompt(200_000), 16.5);
    assert.equal(paidFirstByteTimeoutForPrompt(200_000, null), 16.5);
    assert.equal(paidFirstByteTimeoutForPrompt(200_000, 0), 16.5);
  });

  it("waits only the base timeout when the prompt is mostly cached", () => {
    assert.equal(paidFirstByteTimeoutForPrompt(200_000, 0.95), 5);
  });

  it("caps the paid wait at 40 s", () => {
    assert.equal(paidFirstByteTimeoutForPrompt(1_800_000), 40);
  });

  it("gives a small prompt the base timeout", () => {
    assert.equal(paidFirstByteTimeoutForPrompt(0), 5);
  });

  it("leaves the Luminal helper unchanged", () => {
    assert.equal(luminalFirstByteTimeoutForPrompt(12, 200_000), 23.5);
  });

  it("applies the paid rule only to paid streaming requests on the paid first-choice providers", () => {
    const config = readFreeConfig(BASE_ENV);
    const model = modelById(MODEL)!;
    // ENG-1164: the paid wait never undercuts the provider's own 12 s streaming floor.
    assert.equal(firstByteTimeoutMsFor("inferact", model, config, 200_000, true, { tier: "paid", cachedShare: 0 }), 23_500);
    assert.equal(firstByteTimeoutMsFor("inferact", model, config, 200_000, true, { tier: "paid", cachedShare: 0.95 }), 12_000);
    assert.equal(firstByteTimeoutMsFor("relace", model, config, 200_000, true, { tier: "paid", cachedShare: 0 }), 23_500);
    // A small prompt on paid keeps the provider's 12 s floor, not the 5 s paid base.
    assert.equal(firstByteTimeoutMsFor("relace", model, config, 0, true, { tier: "paid", cachedShare: 0 }), 12_000);
    assert.equal(firstByteTimeoutMsFor("inferact", model, config, 0, true, { tier: "paid", cachedShare: 0 }), 12_000);
    // The 40 s cap still applies.
    assert.equal(firstByteTimeoutMsFor("relace", model, config, 1_800_000, true, { tier: "paid", cachedShare: 0 }), 40_000);
    // ENG-1101: the free tier now grows from its own 12 s base (5 s paid base stays paid-only).
    assert.equal(firstByteTimeoutMsFor("inferact", model, config, 200_000, true, { tier: "free", cachedShare: 0 }), 23_500);
    assert.equal(firstByteTimeoutMsFor("inferact", model, config, 200_000, false, { tier: "paid", cachedShare: 0 }), 20_000);
    assert.equal(firstByteTimeoutMsFor("deepinfra", model, config, 200_000, true, { tier: "paid", cachedShare: 0 }), 20_000);
  });
});

const DAY = 86_400_000;
const ALL_ON = {
  OPENRELAY_API_KEY: "test_key",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "test_key",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "test_key",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "test_key",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "test_key",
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
  LUMINAL_API_KEY: "test_key",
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

let ips = 0;
const ip = () => `10.97.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

const chat = (service: Service, token: string, body: Record<string, unknown>) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body });

const answered = () =>
  Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) });

const streamed = (prompt = 100, cached = 0) =>
  sse([
    JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: luminalUsage(prompt, 10, cached) }),
  ]);

async function warmed(): Promise<{ service: Service; token: string }> {
  const service = await createService({ ...PAID_ENV });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
  setProbes(service, { inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 });
  // Expire the empty-measures cache populated by the earlier gate call before the probes existed.
  service.clock.now += 61_000;
  service.setInferact(answered);
  assert.equal((await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "warm up one" }] })).status, 200);
  service.clock.now += 1_500;
  assert.equal((await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "warm up two" }] })).status, 200);
  return { service, token };
}

function interceptTimers(service: Service): { delays: number[]; restore: () => void } {
  const realSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    delays.push(ms ?? 0);
    // Only a timer that actually fires advances the simulated clock: a fetch timeout that is
    // cleared because the upstream answered in time must not move it.
    const wrapped = (ms ?? 0) >= 1_000 ? ((...a: any[]) => { service.clock.now += ms!; return fn(...a); }) : fn;
    return realSetTimeout(wrapped, 0, ...args);
  }) as typeof setTimeout;
  return { delays, restore: () => { globalThis.setTimeout = realSetTimeout; } };
}

describe("ENG-1038: paid streaming first-byte timeout in the request path", () => {
  it("a cold 100k-token paid prompt waits the paid formula from the provider's floor on inferact", async () => {
    const { service, token } = await warmed();
    const stalled = () => new Promise<Response>(() => undefined);
    service.setInferact(stalled);
    service.setRelace(stalled);
    service.setDeepInfra(stalled);
    service.setOpenRelay(stalled);
    const { delays, restore } = interceptTimers(service);
    try {
      const rowsBefore = requestRows(service).length;
      const response = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "x".repeat(400_000) }] });
      assert.equal(response.status, 503);
      await response.text();
      // This harness sets the provider streaming floors to 0.05 s, so the paid formula keeps its
      // 5 s base: 5 + (100,000 - 8,000) / 8,000 = 16.5 s (the 12 s floor is covered above).
      assert.ok(delays.some((ms) => ms >= 15_000 && ms <= 18_000), `expected a ~16.5 s paid timeout, got ${delays.join(", ")}`);
      const rows = requestRows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]);
      assert.deepEqual(rows.slice(0, 3), [["inferact", "upstream_timeout"], ["inferact", "upstream_timeout"], ["relace", "upstream_timeout"]]);
    } finally {
      restore();
    }
  });

  it("records the last serve's cache share and uses it for the next request's timeout", async () => {
    const { service, token } = await warmed();
    const content = "z".repeat(400_000);
    const body = { model: MODEL, stream: true, messages: [{ role: "user", content }] };
    const key = await conversationKeyFor(100, MODEL, body);
    assert.ok(key);
    service.setInferact(() => streamed(100_000, 95_000));
    const first = await chat(service, token, body);
    assert.equal(first.status, 200);
    await first.text();
    const row = dbOf(service).prepare("SELECT provider, cache_share FROM conversation_provider WHERE conversation_key = ?").get(key) as { provider: string; cache_share: number } | undefined;
    assert.ok(row, "the conversation row was recorded");
    assert.equal(row.provider, "inferact");
    assert.ok(Math.abs(row.cache_share - 0.95) < 0.001, `cache_share ${row.cache_share}`);

    const stalled = () => new Promise<Response>(() => undefined);
    service.setInferact(stalled);
    service.setRelace(stalled);
    service.setDeepInfra(stalled);
    service.setOpenRelay(stalled);
    const { delays, restore } = interceptTimers(service);
    try {
      const second = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content }] });
      assert.equal(second.status, 503);
      await second.text();
      assert.ok(delays.some((ms) => ms >= 4_500 && ms <= 5_600), `expected a ~5 s cached timeout, got ${delays.join(", ")}`);
    } finally {
      restore();
    }
  });
});
