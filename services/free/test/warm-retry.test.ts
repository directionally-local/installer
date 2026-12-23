import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";

/**
 * ENG-1038: on Inferact 429/timeout, retry Inferact once after ~1 s before any other provider
 * (its prefill cache may still be warm), and use at most 2 providers (primary + 1 backup) per
 * paid request.
 */

const DAY = 86_400_000;
const ALL_ON = {
  OPENRELAY_API_KEY: "or_test_secret",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "di_test_secret",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "relace_test_secret",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "inferact_test_secret",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "fw_test_secret",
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
  LUMINAL_API_KEY: "luminal_test_secret",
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

function rows(service: Service): Array<{ upstream: string; status: string }> {
  return dbOf(service).prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string }>;
}

/** The cooldown rows the Directory holds: "provider" or "provider:model". */
function cooldowns(service: Service): string[] {
  return (dbOf(service).prepare("SELECT key FROM settings WHERE key LIKE 'cooldown:%' ORDER BY key").all() as Array<{ key: string }>).map((row) => row.key.replace("cooldown:", ""));
}

/** Timers >= 1 s fire after 0 real ms and advance the simulated clock by their delay. */
function interceptTimers(service: Service): { delays: number[]; restore: () => void } {
  const realSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if ((ms ?? 0) >= 1_000) delays.push(ms!);
    const wrapped = (ms ?? 0) >= 1_000 ? ((...a: any[]) => { service.clock.now += ms!; return fn(...a); }) : fn;
    return realSetTimeout(wrapped, 0, ...args);
  }) as typeof setTimeout;
  return { delays, restore: () => { globalThis.setTimeout = realSetTimeout; } };
}

let ips = 0;
const ip = () => `10.97.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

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
  // The warm-up calls are not part of the request under test.
  service.calls.inferact.length = 0;
  service.calls.relace.length = 0;
  service.calls.deepinfra.length = 0;
  service.calls.openrelay.length = 0;
  return { service, token };
}

describe("ENG-1038: warm retry on Inferact and max 2 providers per paid request", () => {
  it("retries Inferact once after ~1 s on a first-byte timeout before any backup", async () => {
    const { service, token } = await warmed();
    let inferactCalls = 0;
    service.setInferact(() => {
      inferactCalls++;
      return inferactCalls === 1 ? new Promise<Response>(() => undefined) : streamed();
    });
    service.setRelace(() => streamed());
    const rowsBefore = rows(service).length;
    const timers = interceptTimers(service);
    try {
      const response = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(service.calls.inferact.length, 2);
      assert.equal(service.calls.relace.length, 0);
      assert.ok(timers.delays.includes(1000), `warm retry delay was ${timers.delays.join(",")}`);
      assert.deepEqual(rows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]), [
        ["inferact", "upstream_timeout"],
        ["inferact", "ok"],
      ]);
    } finally {
      timers.restore();
    }
  });

  it("retries Inferact once after ~1 s on a 429 before any backup and does not cool it down", async () => {
    const { service, token } = await warmed();
    let inferactCalls = 0;
    service.setInferact(() => {
      inferactCalls++;
      return inferactCalls === 1
        ? new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } })
        : streamed();
    });
    service.setRelace(() => streamed());
    const rowsBefore = rows(service).length;
    const timers = interceptTimers(service);
    try {
      const response = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(service.calls.inferact.length, 2);
      assert.equal(service.calls.relace.length, 0);
      assert.deepEqual(cooldowns(service), []);
      assert.deepEqual(rows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]), [
        ["inferact", "upstream_busy"],
        ["inferact", "ok"],
      ]);
    } finally {
      timers.restore();
    }
  });

  it("warm retries only once, then falls back to the backup", async () => {
    const { service, token } = await warmed();
    service.setInferact(() => new Promise<Response>(() => undefined));
    service.setRelace(() => streamed());
    const rowsBefore = rows(service).length;
    const timers = interceptTimers(service);
    try {
      const response = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(service.calls.inferact.length, 2);
      assert.equal(service.calls.relace.length, 1);
      assert.deepEqual(rows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]), [
        ["inferact", "upstream_timeout"],
        ["inferact", "upstream_timeout"],
        ["relace", "ok"],
      ]);
      assert.deepEqual(cooldowns(service), [], "the warm retry timeout does not count a second time");

      const second = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] });
      assert.equal(second.status, 200);
      await second.text();
      assert.equal(service.calls.inferact.length, 4);
      assert.equal(service.calls.relace.length, 2);
      assert.ok(cooldowns(service).includes(`inferact:${MODEL}`), `cooldowns were ${cooldowns(service).join(",")}`);
    } finally {
      timers.restore();
    }
  });

  it("a non-stream timeout does not warm-retry on Inferact", async () => {
    const { service, token } = await warmed();
    service.setInferact(() => new Promise<Response>(() => undefined));
    service.setRelace(() => answered());
    const rowsBefore = rows(service).length;
    const timers = interceptTimers(service);
    try {
      const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(service.calls.inferact.length, 1);
      assert.equal(service.calls.relace.length, 1);
      assert.deepEqual(rows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]), [
        ["inferact", "upstream_timeout"],
        ["relace", "ok"],
      ]);
    } finally {
      timers.restore();
    }
  });

  it("uses at most 2 providers per paid request", async () => {
    const { service, token } = await warmed();
    service.setInferact(() => new Promise<Response>(() => undefined));
    service.setRelace(() => new Promise<Response>(() => undefined));
    let deepinfraCalls = 0;
    let openrelayCalls = 0;
    service.setDeepInfra(() => {
      deepinfraCalls++;
      return streamed();
    });
    service.setOpenRelay(() => {
      openrelayCalls++;
      return streamed();
    });
    const rowsBefore = rows(service).length;
    const timers = interceptTimers(service);
    try {
      const response = await chat(service, token, { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 503);
      const error = (await response.json()) as any;
      assert.equal(error.error.code, "upstream_timeout");
      assert.deepEqual(rows(service).slice(rowsBefore).map((row) => [row.upstream, row.status]), [
        ["inferact", "upstream_timeout"],
        ["inferact", "upstream_timeout"],
        ["relace", "upstream_timeout"],
      ]);
      assert.equal(service.calls.deepinfra.length, 0);
      assert.equal(service.calls.openrelay.length, 0);
      assert.equal(deepinfraCalls, 0);
      assert.equal(openrelayCalls, 0);
    } finally {
      timers.restore();
    }
  });
});
