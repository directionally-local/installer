import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, servedRecently, type Service } from "./harness.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { FAILOVER_BUDGET_MS } = await import("../src/app.js");

/**
 * ENG-518, failover budget: a request that has already waited out the budget stops starting new
 * upstream hops instead of walking the rest of the chain (each first-byte timeout is 30 s, so a
 * three-hop walk held the tab for 72 s in the 10 Dec logs). No upstream is skipped up front for
 * its prompt size: Open Relay serves a 475,049-token DeepSeek prompt with 200 (72 s cold,
 * measured 15 Dec 2026), so a size-based skip moved cache-heavy sessions off their warm cache.
 */

const KEY = "or_test_secret";
/** Open Relay first for everyone on DeepSeek (FIRST), like the Open Relay first-choice split. */
const FIRST = { OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.32.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  // ENG-385: a share above 10 routes as written only once the upstream has served in the last 24h.
  servedRecently(service, "openrelay");
  return { service, token };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

/** A completion as Luminal answers it. */
const answered = () =>
  Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });

describe("ENG-518: the failover budget", () => {
  it("stops starting new hops once the request has waited past the budget", async () => {
    // ENG-817: non-stream timeouts are their own setting; keep the budget at the 45 s floor here.
    const { service, token } = await member({ ...FIRST, OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "12" });
    // The first hop spends the whole budget before it fails, as a 30 s timeout plus a slow 503 would.
    service.setOpenRelay(() => {
      service.clock.now += FAILOVER_BUDGET_MS + 1_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    const response = await chat(service, token);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_timeout");
    assert.equal(body.error.reason, "failover_budget");
    assert.equal(body.error.message, "Our model provider didn't answer in time. Try again in a moment.");
    assert.equal(service.calls.luminal.length, 0, "the second hop is never started");
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"]]);
  });

  it("still fails over inside the budget", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => {
      service.clock.now += 20_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"], ["luminal", "ok"]]);
  });

  it("a primary that times out at a long first-byte timeout still fails over in the same request", async () => {
    const { service, token } = await member({ ...FIRST, OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "90", LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "90" });
    service.setOpenRelay(() => {
      service.clock.now += 90_001;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"], ["luminal", "ok"]]);
    const counts = db(service).prepare("SELECT SUM(requests) AS requests, SUM(failures) AS failures FROM user_error_minutes").get() as { requests: number; failures: number };
    assert.deepEqual({ requests: counts.requests, failures: counts.failures }, { requests: 1, failures: 0 });
  });

  it("the failover budget refusal counts as a user-visible failure", async () => {
    const { service, token } = await member({ ...FIRST, OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "90", LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "90" });
    service.setOpenRelay(() => {
      service.clock.now += 200_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    const response = await chat(service, token);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.reason, "failover_budget");
    assert.equal(service.calls.luminal.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"]]);
    const counts = db(service).prepare("SELECT SUM(requests) AS requests, SUM(failures) AS failures FROM user_error_minutes").get() as { requests: number; failures: number };
    assert.deepEqual({ requests: counts.requests, failures: counts.failures }, { requests: 1, failures: 1 });
  });
});

describe("ENG-518: a long prompt keeps its first choice", () => {
  it("still sends a prompt past Open Relay's published window to Open Relay first", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => answered());
    service.setLuminal(() => answered());
    // About 400,000 real tokens by the estimate; Open Relay serves this (measured 15 Dec 2026).
    const content = "x".repeat(1_600_000);
    const response = await chat(service, token, { messages: [{ role: "user", content }], max_tokens: 16 });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.openrelay.length, 1, "Open Relay is asked first");
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
  });
});

describe("ENG-894: the failover budget clips the last hop", () => {
  it("clips hop 3's timeout to the remaining budget instead of waiting another 90 s", async () => {
    const { service, token } = await member({
      ...FIRST,
      DEEPINFRA_API_KEY: "di_test_dummy",
      DEEPINFRA_STATUS: "on",
      DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0",
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "90",
      DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS: "90",
      LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "90",
      // ENG-817: this request is non-stream, so its budget follows the non-stream timeouts.
      OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "90",
      DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS: "90",
    });
    const realSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      delays.push(ms ?? 0);
      // Only a timer that actually fires advances the simulated clock: a fetch timeout that is
      // cleared because the upstream answered in time must not move it.
      const wrapped = (ms ?? 0) >= 1_000 ? ((...a: any[]) => { service.clock.now += ms!; return fn(...a); }) : fn;
      return realSetTimeout(wrapped, 0, ...args);
    }) as typeof setTimeout;
    try {
      // Hop 1 times out at its configured 90 s; hop 2 answers 429 at 179 s; hop 3 stalls.
      const start = service.clock.now;
      service.setOpenRelay(() => new Promise<Response>(() => undefined));
      service.setDeepInfra(() => {
        service.clock.now += 89_000;
        return Response.json({ error: { type: "api_error" } }, { status: 429 });
      });
      service.setLuminal(() => new Promise<Response>(() => undefined));
      const response = await chat(service, token);
      const body = (await response.json()) as any;
      assert.equal(response.status, 503);
      assert.equal(body.error.code, "upstream_timeout");
      const elapsed = service.clock.now - start;
      assert.ok(elapsed <= 180_000, `ended at ${elapsed} ms, past the 180 s budget`);
      assert.ok(elapsed < 270_000, "never waits the full 270 s of three 90 s hops");
      const hop3Timeout = delays[delays.length - 1]!;
      assert.ok(hop3Timeout <= 1_000, `hop 3 timeout ${hop3Timeout} ms exceeds the 1 s remaining budget`);
      assert.equal(service.calls.luminal.length, 1);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it("decides retry once before settling, so a budget expiry during settle cannot hide a visible error", async () => {
    const { service, token } = await member({ ...FIRST, OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "90", LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "90" });
    // Budget 150 s: Open Relay 90 s + Luminal, capped at LUMINAL_TIMEOUT_MAX_SECONDS 60 s. The
    // primary fails at 149 s (retry allowed), then its settle pushes the clock 2 s past budget.
    service.setOpenRelay(() => {
      service.clock.now += 149_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    const dir = service.directory();
    const original = dir.recordRequest.bind(dir);
    let advanced = false;
    dir.recordRequest = async (...args: any[]) => {
      if (!advanced) {
        advanced = true;
        service.clock.now += 2_000;
      }
      return original(...args);
    };
    const response = await chat(service, token);
    assert.equal(response.status, 200, "the retry decided before settle still runs");
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"], ["luminal", "ok"]]);
    const counts = db(service).prepare("SELECT SUM(requests) AS requests, SUM(failures) AS failures FROM user_error_minutes").get() as { requests: number; failures: number };
    assert.deepEqual({ requests: counts.requests, failures: counts.failures }, { requests: 1, failures: 0 });
  });
});
