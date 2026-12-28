import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, servedRecently, sse, type Service } from "./harness.js";
import { readFreeConfig, standardFirstByteTimeoutForPrompt } from "../src/config.js";
import { conversationKeyFor } from "../src/conversation-affinity.js";
import { modelById } from "../src/models.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { firstByteTimeoutMsFor } = await import("../src/app.js");

/**
 * ENG-1101: on the free and internal tiers the standard providers' streaming first-byte timeout
 * (and so the first-content wait under alwaysStreamUpstream) grows with the uncached prompt, the
 * way the paid tier's does (ENG-1038), capped at 40 s. The fixed 12 s limit cut slow-prefill
 * 500k-token Claude Code prompts on Open Relay, Relace and Inferact.
 */

const BASE_ENV = { GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const KEY = "sk_test_dummy";
const FIRST = {
  OPENRELAY_API_KEY: KEY,
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};

describe("ENG-1101: free and internal first-byte timeout grows with the uncached prompt", () => {
  it("standardFirstByteTimeoutForPrompt: base for small prompts, +1 s per 8k uncached tokens, capped at 40 s", () => {
    assert.equal(standardFirstByteTimeoutForPrompt(12, 0), 12);
    assert.equal(standardFirstByteTimeoutForPrompt(12, 16_000), 12);
    // 200,000 estimate = 100,000 real tokens; 12 + (100,000 - 8,000) / 8,000 = 23.5 s.
    assert.equal(standardFirstByteTimeoutForPrompt(12, 200_000), 23.5);
    // The 8k-token allowance is on the uncached part: 95% of the prompt cached leaves 5,000.
    assert.equal(standardFirstByteTimeoutForPrompt(12, 200_000, 0.95), 12);
    // Capped at 40 s like the paid tier (ENG-1038).
    assert.equal(standardFirstByteTimeoutForPrompt(12, 1_800_000), 40);
    assert.equal(standardFirstByteTimeoutForPrompt(20, 1_800_000), 40);
  });

  it("sizes openrelay, deepinfra, relace and inferact streaming waits on the free and internal tiers", () => {
    const config = readFreeConfig(BASE_ENV);
    const model = modelById(MODEL)!;
    for (const tier of ["free", "internal"] as const) {
      // 200,000 estimate = 100,000 real tokens, cold: 12 + 11.5 s.
      assert.equal(firstByteTimeoutMsFor("openrelay", model, config, 200_000, true, { tier, cachedShare: 0 }), 23_500);
      assert.equal(firstByteTimeoutMsFor("relace", model, config, 200_000, true, { tier, cachedShare: 0 }), 23_500);
      assert.equal(firstByteTimeoutMsFor("inferact", model, config, 200_000, true, { tier, cachedShare: 0 }), 23_500);
      // DeepInfra's own base is 20 s: 20 + 11.5 s.
      assert.equal(firstByteTimeoutMsFor("deepinfra", model, config, 200_000, true, { tier, cachedShare: 0 }), 31_500);
      // A cold 900k-token prompt waits the 40 s cap, not 12 s.
      assert.equal(firstByteTimeoutMsFor("openrelay", model, config, 1_800_000, true, { tier, cachedShare: 0 }), 40_000);
      assert.equal(firstByteTimeoutMsFor("relace", model, config, 1_800_000, true, { tier, cachedShare: 0 }), 40_000);
      // Small prompts keep the configured base.
      assert.equal(firstByteTimeoutMsFor("openrelay", model, config, 0, true, { tier, cachedShare: 0 }), 12_000);
    }
  });

  it("leaves non-stream requests, Luminal, the paid tier, and other providers unchanged", () => {
    const config = readFreeConfig(BASE_ENV);
    const model = modelById(MODEL)!;
    // Non-stream requests keep their own (longer) non-stream timeout: the wait covers the answer.
    assert.equal(firstByteTimeoutMsFor("openrelay", model, config, 200_000, false, { tier: "free" }), 90_000);
    assert.equal(firstByteTimeoutMsFor("relace", model, config, 200_000, false, { tier: "free" }), 12_000);
    // Luminal keeps its own size-aware helper with the 60 s cap (ENG-511).
    assert.equal(firstByteTimeoutMsFor("luminal", model, config, 1_800_000, true, { tier: "free" }), 60_000);
    // Paid first-choice grows from its own 12 s floor (ENG-1164); paid backups stay fixed.
    assert.equal(firstByteTimeoutMsFor("inferact", model, config, 200_000, true, { tier: "paid", cachedShare: 0 }), 23_500);
    assert.equal(firstByteTimeoutMsFor("openrelay", model, config, 200_000, true, { tier: "paid", cachedShare: 0 }), 12_000);
    // Other providers are untouched.
    assert.equal(firstByteTimeoutMsFor("openai", model, config, 1_800_000, true, { tier: "free" }), 30_000);
    assert.equal(firstByteTimeoutMsFor("fireworks", model, config, 1_800_000, true, { tier: "free" }), 30_000);
    assert.equal(firstByteTimeoutMsFor("autoloops", model, config, 1_800_000, true, { tier: "free" }), 30_000);
  });

  it("discounts the wait only for the conversation's home provider: another provider's cache share is cold here", () => {
    const config = readFreeConfig(BASE_ENV);
    const model = modelById(MODEL)!;
    // 1,800,000 estimate = 900,000 real tokens; 1% uncached = 9,000 -> 12 + (9,000 - 8,000) / 8,000 = 12.125 s.
    assert.equal(firstByteTimeoutMsFor("relace", model, config, 1_800_000, true, { tier: "free", cachedShare: 0.99, home: "relace" }), 12_125);
    assert.equal(firstByteTimeoutMsFor("relace", model, config, 1_800_000, true, { tier: "free", cachedShare: 0.99, home: "openrelay" }), 40_000);
    // The try route passes no context (no affinity): cold estimate.
    assert.equal(firstByteTimeoutMsFor("openrelay", model, config, 1_800_000, true), 40_000);
  });
});

let ips = 0;
const ip = () => `10.131.${Math.floor(++ips / 250) % 250}.${ips % 250}`;
const chat = (service: Service, token: string, body: Record<string, unknown>) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body });

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", ...FIRST, ...vars });
  servedRecently(service, "openrelay");
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function statuses(service: Service): Array<string> {
  const rows = dbOf(service).prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string }>;
  return rows.map((row) => `${row.upstream}:${row.status}`);
}

/** The timeout delays armed: the fetch first-byte timer, and the first-content guard after headers. */
function assertSizedWait(delays: readonly number[], low: number, high: number): void {
  assert.ok(delays.length > 0, "a timeout was armed");
  assert.ok(delays.every((ms) => ms >= low && ms <= high), `expected waits in [${low}, ${high}] ms, got ${delays.join(", ")}`);
}

function setOpenRelayProbe(service: Service, tps: number): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
  for (let i = 0; i < 3; i++) insert.run(service.clock.now - i * 60_000, "openrelay", MODEL, 1, 200, tps, 50);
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

/** Headers with no body: the request waits on the provider until its timeout. */
const stalledResponse = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } });
describe("ENG-1101: slow-prefill first-byte and first-content wait in the request path (alwaysStreamUpstream on)", () => {
  it("a cold 400k-token free prompt waits ~24 s on Open Relay, not the fixed 12 s", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true", OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05" });
    service.setOpenRelay(stalledResponse);
    const { delays, restore } = interceptTimers(service);
    try {
      // 800,000 chars ≈ 400,000 estimate ≈ 200,000 real tokens; 0.05 + (200,000 - 8,000) / 8,000 = 24.05 s.
      const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "x".repeat(800_000) }] });
      assert.equal(response.status, 200);
      await response.text();
      assertSizedWait(delays, 23_000, 25_000);
      assert.equal(statuses(service)[0], "openrelay:upstream_timeout");
    } finally {
      restore();
    }
  });

  it("a small free prompt keeps the base timeout", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true", OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05" });
    service.setOpenRelay(stalledResponse);
    const { delays, restore } = interceptTimers(service);
    try {
      const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 200);
      await response.text();
      assertSizedWait(delays, 1, 999);
      assert.equal(statuses(service)[0], "openrelay:upstream_timeout");
    } finally {
      restore();
    }
  });

  it("a warm conversation on its home provider keeps the small cached wait; another provider's home stays cold", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true", OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05", TIERED_SPEED_ROUTING: "true" });
    setOpenRelayProbe(service, 230);
    // Expire the empty-measures cache populated by the earlier gate call before the probe existed.
    service.clock.now += 61_000;
    const content = "z".repeat(800_000);
    const body = { model: MODEL, messages: [{ role: "user", content }] };
    const key = await conversationKeyFor(100, MODEL, body);
    assert.ok(key);
    service.setOpenRelay(() =>
      sse([
        JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
        JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 200_000, completion_tokens: 10, total_tokens: 200_010, prompt_tokens_details: { cached_tokens: 190_000 } } }),
      ]),
    );
    const first = await chat(service, token, body);
    assert.equal(first.status, 200, await first.clone().text());
    await first.text();
    const recorded = dbOf(service).prepare("SELECT provider, cache_share FROM conversation_provider WHERE conversation_key = ?").get(key) as { provider: string; cache_share: number } | undefined;
    assert.ok(recorded, "the conversation was recorded");
    assert.equal(recorded.provider, "openrelay");
    assert.ok(Math.abs(recorded.cache_share - 0.95) < 0.001, `cache_share ${recorded.cache_share}`);

    // Home is openrelay with 95% cached: 10,000 uncached tokens -> 0.05 + (10,000 - 8,000) / 8,000 = 0.3 s.
    service.setOpenRelay(stalledResponse);
    const timers = interceptTimers(service);
    try {
      const warm = await chat(service, token, body);
      assert.equal(warm.status, 200);
      await warm.text();
      assertSizedWait(timers.delays, 100, 999);
    } finally {
      timers.restore();
    }

    // A conversation whose home is another provider is cold here: 95% cached on inferact says
    // nothing about openrelay's cache, so the wait is the ~24 s cold estimate, not the ~0.3 s one.
    const body2 = { model: MODEL, messages: [{ role: "user", content: "y".repeat(800_000) }] };
    const key2 = await conversationKeyFor(100, MODEL, body2);
    assert.ok(key2);
    dbOf(service).prepare("INSERT INTO conversation_provider (conversation_key, model, tier, provider, cache_share, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(key2, MODEL, "free", "inferact", 0.95, service.clock.now);
    service.setOpenRelay(stalledResponse);
    const timers2 = interceptTimers(service);
    try {
      const response = await chat(service, token, body2);
      assert.equal(response.status, 200);
      await response.text();
      assertSizedWait(timers2.delays, 23_000, 25_000);
    } finally {
      timers2.restore();
    }
  });
});
