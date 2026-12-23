import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, openRelayUsage, servedRecently, sse, type Service } from "./harness.js";

/**
 * ENG-896: a streamed response that holds the client open after the upstream sent 200 SSE headers
 * is bounded by the idle and visible-content timeouts, for every compatibleChat upstream.
 */

const KEY = "or_test_secret";
const FIRST = { OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.22.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({
    OPEN_ADMISSION: "true",
    OPENAI_API_KEY: "sk_test_dummy",
    LUMINAL_API_KEY: "sk_test_dummy",
    STREAM_IDLE_TIMEOUT_SECONDS: "0.05",
    STREAM_VISIBLE_TIMEOUT_SECONDS: "0.05",
    ...vars,
  });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  if (Number(vars.OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH ?? NaN) > 10) servedRecently(service, "openrelay");
  return { service, token };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "plan the fix" }], ...body } });

function rows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT upstream, status, upstream_error, upstream_outcome, prompt_tokens, completion_tokens, charged_tokens, cost_usd, credit_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

/** Captures `console.error` lines while `run` runs. */
async function captureErrors(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

/** Reads the response body, failing instead of hanging if it does not end in time. */
async function textWithin(response: Response, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      response.text(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`response did not end within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("stream stall timeouts (ENG-896)", () => {
  const encoder = new TextEncoder();
  const line = (delta: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);

  it("cuts a reasoning-only Open Relay stream after the head passes, without retrying on Luminal", async () => {
    const { service, token } = await member(FIRST);
    let cancelled = false;
    let n = 0;
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (cancelled) return;
        n += 1;
        controller.enqueue(line({ reasoning_content: `thinking ${n}; ` }));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "backup" }, finish_reason: "stop" }] }), JSON.stringify({ choices: [], usage: luminalUsage(1_000, 20) })]));
    const started = Date.now();
    let body = "";
    const logged = await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await textWithin(response, 6_000);
    });
    assert.ok(Date.now() - started < 6_000, "bounded after the 3s head pass");
    assert.ok(body.includes('"code":"stream_timeout"'));
    assert.ok(body.trimEnd().endsWith("data: [DONE]"));
    assert.equal(service.calls.luminal.length, 0, "no retry after 200");
    const [row] = rows(service);
    assert.deepEqual([row!.upstream, row!.status, row!.upstream_error, row!.upstream_outcome], ["openrelay", "upstream_timeout", 1, "timeout"]);
    assert.deepEqual([row!.charged_tokens, row!.cost_usd, row!.credit_usd], [0, 0, 0], "a no-visible-content cut charges nothing");
    const event = logged.map((entry) => { try { return JSON.parse(entry); } catch { return undefined; } }).find((parsed) => parsed?.event === "free.stream_timeout");
    assert.ok(event, "logged free.stream_timeout");
  });

  it("cuts an Open Relay stream that stalls after one content chunk with an idle timeout", async () => {
    const { service, token } = await member(FIRST);
    let cancelReason = "";
    let release: () => void = () => undefined;
    const stall = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(line({ content: "partial answer" }));
          return;
        }
        await stall;
      },
      cancel(reason) {
        cancelReason = String(reason);
        release();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "backup" }, finish_reason: "stop" }] }), JSON.stringify({ choices: [], usage: luminalUsage(1_000, 20) })]));
    const started = Date.now();
    let body = "";
    await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await textWithin(response, 2_000);
    });
    assert.ok(Date.now() - started < 2_000, "bounded");
    assert.ok(body.includes("partial answer"));
    assert.ok(body.includes('"code":"stream_timeout"'));
    assert.ok(body.includes('"reason":"idle"'));
    assert.ok(body.trimEnd().endsWith("data: [DONE]"));
    assert.equal(cancelReason, "idle-timeout");
    assert.equal(service.calls.luminal.length, 0, "no retry after 200");
    const [row] = rows(service);
    assert.deepEqual([row!.upstream, row!.status, row!.upstream_error, row!.upstream_outcome], ["openrelay", "upstream_timeout", 1, "timeout"]);
    assert.ok(row!.charged_tokens > 0, `an idle cut bills what was streamed; charged_tokens was ${row!.charged_tokens}`);
    assert.ok(row!.prompt_tokens > 0, `an idle cut after output still bills the prompt; prompt_tokens was ${row!.prompt_tokens}`);
    assert.ok(row!.completion_tokens > 0, `an idle cut after output bills the streamed output; completion_tokens was ${row!.completion_tokens}`);
  });

  it("does not cut a reasoning stream that reaches content within the head wait, even with a short visible timeout", async () => {
    const { service, token } = await member({ ...FIRST, STREAM_VISIBLE_TIMEOUT_SECONDS: "0.2", STREAM_IDLE_TIMEOUT_SECONDS: "2" });
    let cancelled = false;
    let n = 0;
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (cancelled) return;
        n += 1;
        if (n <= 8) {
          controller.enqueue(line({ reasoning_content: `thinking ${n}; ` }));
          return;
        }
        if (n === 9) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "final answer" }, finish_reason: "stop" }] })}\n\n`));
          return;
        }
        if (n === 10) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [], usage: openRelayUsage(1_000, 20) })}\n\n`));
          return;
        }
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    let body = "";
    await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await textWithin(response, 6_000);
    });
    assert.ok(!body.includes("stream_timeout"), "not cut");
    assert.ok(body.includes("final answer"));
    assert.equal(service.calls.luminal.length, 0);
    const [row] = rows(service);
    assert.deepEqual([row!.upstream, row!.status], ["openrelay", "ok"]);
  });

  it("cuts a reasoning stream that outlasts the visible timeout before content and charges nothing", async () => {
    const { service, token } = await member({ ...FIRST, STREAM_VISIBLE_TIMEOUT_SECONDS: "0.2", STREAM_IDLE_TIMEOUT_SECONDS: "2" });
    let cancelled = false;
    let n = 0;
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (cancelled) return;
        n += 1;
        if (n <= 160) {
          controller.enqueue(line({ reasoning_content: `thinking ${n}; ` }));
          return;
        }
        controller.enqueue(line({ content: "too late", finish_reason: "stop" }));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    let body = "";
    const started = Date.now();
    await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await textWithin(response, 6_000);
    });
    assert.ok(Date.now() - started < 6_000, "bounded after the 3s head pass");
    assert.ok(body.includes('"code":"stream_timeout"'));
    assert.ok(body.includes('"reason":"no_visible_content"'));
    assert.ok(!body.includes("too late"));
    const [row] = rows(service);
    assert.deepEqual([row!.upstream, row!.status, row!.upstream_error, row!.upstream_outcome], ["openrelay", "upstream_timeout", 1, "timeout"]);
    assert.deepEqual([row!.charged_tokens, row!.cost_usd, row!.credit_usd], [0, 0, 0], "a no-visible-content cut charges nothing");
  });
});
