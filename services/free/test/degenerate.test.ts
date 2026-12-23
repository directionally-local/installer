import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, openRelayUsage, servedRecently, sse, type Service } from "./harness.js";
import { degenerate, DegenerateWatch, guardStream } from "../src/degenerate.js";
import { chargedTokens, costAtPrices } from "../src/quota.js";
import { modelById } from "../src/models.js";

/**
 * Degenerate upstream output (degenerate.ts): Open Relay's DeepSeek V4.1 Flash 1214 streamed
 * `<|place_holder_mm_span_0442|>` over and over, with no tool call, on 27 Nov 2026. Junk from the
 * start is dropped before the client sees a byte and the turn goes to the next upstream, not
 * charged; junk later cuts the stream with an error, and what reached the client is billed.
 */

const JUNK = "<|place_holder_mm_span_0442|>";
const KEY = "or_test_secret";
const FIRST = { OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.21.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  // ENG-385: a share above 10 routes as written only once the upstream has served in the last 24h.
  if (Number(vars.OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH ?? NaN) > 10) servedRecently(service, "openrelay");
  return { service, token };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "plan the fix" }], ...body } });

function rows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT upstream, status, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, credit_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

/** A stream of `text` pieces as reasoning, then `tail` chunks, then usage. */
function reasoningStream(pieces: string[], tail: Array<Record<string, unknown>> = []): Response {
  const chunks = [
    ...pieces.map((piece) => ({ choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }] })),
    ...tail,
    { choices: [], usage: openRelayUsage(1_000, 50_000) },
  ];
  return sse(chunks.map((chunk) => JSON.stringify(chunk)), { split: true });
}

/**
 * The same stream with visible content (ENG-385: only text or tool calls stop the head; reasoning
 * alone does not). A stream that turns to junk after visible output is cut, not retried.
 */
function contentStream(pieces: string[], tail: Array<Record<string, unknown>> = []): Response {
  const chunks = [
    ...pieces.map((piece) => ({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })),
    ...tail,
    { choices: [], usage: openRelayUsage(1_000, 50_000) },
  ];
  return sse(chunks.map((chunk) => JSON.stringify(chunk)), { split: true });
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

/** Rejects if `promise` does not settle within `ms`, so a stuck stream fails the test instead of hanging. */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("degenerate output: the check", () => {
  it("knows repeated special tokens and repetition, and passes ordinary output", () => {
    assert.equal(degenerate(JUNK.repeat(8)), "special_tokens");
    assert.equal(degenerate("<｜end▁of▁sentence｜>".repeat(10)), "special_tokens");
    assert.equal(degenerate("ab".repeat(1024)), "repetition");
    assert.equal(degenerate("I'll read install.sh first, then the release workflow, and plan the change.".repeat(3)), undefined);
    // A chat template mentions its tokens: a few, among other text, aren't junk.
    const template = "{% for m in messages %}<|im_start|>{{ m.role }}\n{{ m.content }}<|im_end|>\n{% endfor %}<|im_start|>assistant\n";
    assert.equal(degenerate(template.repeat(4)), undefined);
    // A long divider in code isn't 2,048 characters of one thing.
    assert.equal(degenerate(`// ${"=".repeat(120)}\nconst x = 1;\n`.repeat(20)), undefined);
  });

  it("watches a stream as it grows and counts what it saw", () => {
    const watch = new DegenerateWatch();
    assert.equal(watch.push("Let me look at install.sh. "), undefined);
    let verdict;
    for (let index = 0; index < 20 && !verdict; index += 1) verdict = watch.push(JUNK);
    assert.equal(verdict?.reason, "special_tokens");
    assert.ok(verdict!.outputChars > 200 && verdict!.outputChars < 600);
  });

  it("guardStream replays a good head unchanged and stops a junk head before passing anything", async () => {
    const good = reasoningStream(["Reading the files. ", "Then planning."]);
    const original = await good.clone().text();
    const passed = await guardStream(good.body!, { onDegenerate: () => assert.fail("not junk") });
    assert.ok("stream" in passed);
    assert.equal(await new Response(passed.stream).text(), original);

    const junk = await guardStream(reasoningStream(Array(200).fill(JUNK)).body!, { onDegenerate: () => assert.fail("caught in the head") });
    assert.ok("degenerate" in junk);
    assert.equal(junk.degenerate.reason, "special_tokens");
  });

  it("doesn't hold a quiet stream back past the head wait, and still cuts it when it turns to junk", async () => {
    const encoder = new TextEncoder();
    const line = (delta: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    let reads = 0;
    let release: () => void = () => undefined;
    const quiet = new Promise<void>((resolve) => (release = resolve));
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads += 1;
        if (reads === 1) return controller.enqueue(line({ role: "assistant", content: "" }));
        if (reads === 2) await quiet; // thinks before its first token
        if (reads < 200) return controller.enqueue(line({ reasoning_content: JUNK }));
        controller.close();
      },
    });
    let caught: string | undefined;
    const started = Date.now();
    const guarded = await guardStream(body, { headWaitMs: 50, onDegenerate: (info) => (caught = info.reason) });
    assert.ok("stream" in guarded, "answered before the head was judged");
    assert.ok(Date.now() - started < 1_000);
    release();
    const text = await new Response(guarded.stream).text();
    assert.equal(caught, "special_tokens");
    assert.ok(text.includes('"code":"degenerate_stream"'));
    assert.ok((text.match(/place_holder/g) ?? []).length < 20);
  });
});

describe("empty-completion guard timeout (ENG-378)", () => {
  const encoder = new TextEncoder();
  const line = (delta: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);

  it("times out a reasoning-only stream instead of waiting forever", async () => {
    let cancelled = "";
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        n += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.enqueue(line({ reasoning_content: `considering option ${n}; ` }));
      },
      cancel(reason) {
        cancelled = String(reason);
      },
    });
    const started = Date.now();
    const guarded = await guardStream(body, { emptyOnTruncated: true, emptyWaitMs: 50, onDegenerate: () => assert.fail("not junk") });
    assert.deepEqual(guarded, { empty: true, timedOut: true });
    assert.ok(Date.now() - started < 1_000);
    assert.equal(cancelled, "empty-timeout");
  });

  it("times out a stream that stalls after reasoning deltas", async () => {
    let release: () => void = () => undefined;
    const stall = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads += 1;
        if (reads <= 2) return controller.enqueue(line({ reasoning_content: "still thinking" }));
        await stall;
      },
    });
    const started = Date.now();
    const guarded = await guardStream(body, { emptyOnTruncated: true, emptyWaitMs: 50, onDegenerate: () => assert.fail("not junk") });
    assert.deepEqual(guarded, { empty: true, timedOut: true });
    assert.ok(Date.now() - started < 1_000);
    release();
  });

  it("passes a reasoning response whose visible content arrives at 45s (inside the 60s deadline)", async () => {
    const encoder = new TextEncoder();
    const line = (delta: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    try {
      const reasoning = line({ reasoning_content: "thinking for a while" });
      const content = line({ content: "the answer" });
      let pulls = 0;
      let secondPull: () => void = () => undefined;
      const secondPullCalled = new Promise<void>((resolve) => (secondPull = resolve));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) return controller.enqueue(reasoning);
          // Visible content at 45s: past the old 20s limit, inside the 60s deadline.
          setTimeout(() => {
            controller.enqueue(content);
            controller.close();
          }, 45_000);
          secondPull();
        },
      });
      const pending = guardStream(body, { emptyOnTruncated: true, onDegenerate: () => assert.fail("not junk") });
      await secondPullCalled;
      mock.timers.tick(44_999);
      mock.timers.tick(1);
      const guarded = await pending;
      assert.ok("stream" in guarded, JSON.stringify(guarded));
      const text = await new Response(guarded.stream).text();
      assert.equal(text, new TextDecoder().decode(reasoning) + new TextDecoder().decode(content));
      assert.equal(Date.now(), 1_045_000);
    } finally {
      mock.timers.reset();
    }
  });

  it("leaves a normal reasoning response alone when visible content arrives in time", async () => {
    const pieces = ["thinking...", "more thinking..."];
    const original = await reasoningStream(pieces, [{ choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }] }]).text();
    const guarded = await guardStream(reasoningStream(pieces, [{ choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }] }]).body!, {
      emptyOnTruncated: true,
      emptyWaitMs: 5_000,
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    assert.equal(await new Response(guarded.stream).text(), original);
  });
});

describe("stream stall timeouts (ENG-896)", () => {
  const encoder = new TextEncoder();
  const line = (delta: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);

  it("cuts a reasoning-only stream that never becomes visible with a visible-content timeout", async () => {
    let cancelled = "";
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (cancelled) return;
        n += 1;
        controller.enqueue(line({ reasoning_content: `thinking ${n}; ` }));
      },
      cancel(reason) {
        cancelled = String(reason);
      },
    });
    let timeout: { reason: string; outputChars: number } | undefined;
    const started = Date.now();
    const guarded = await guardStream(body, {
      headWaitMs: 30,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 1_000,
      visibleWaitMs: 60,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    const text = await new Response(guarded.stream).text();
    assert.ok(Date.now() - started < 1_000, "bounded");
    assert.ok(text.includes('"code":"stream_timeout"'));
    assert.ok(text.includes('"reason":"no_visible_content"'));
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    assert.equal(cancelled, "visible-timeout");
    assert.equal(timeout?.reason, "no_visible_content");
    assert.ok(timeout!.outputChars > 0);
  });

  it("cuts a stream that stalls after one content chunk with an idle timeout", async () => {
    let cancelled = "";
    let release: () => void = () => undefined;
    const stall = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(line({ content: "partial answer" }));
          return;
        }
        await stall;
      },
      cancel(reason) {
        cancelled = String(reason);
        release();
      },
    });
    let timeout: { reason: string; outputChars: number } | undefined;
    const started = Date.now();
    const guarded = await guardStream(body, {
      headWaitMs: 1_000,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 50,
      visibleWaitMs: 1_000,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    const text = await new Response(guarded.stream).text();
    assert.ok(Date.now() - started < 1_000, "bounded");
    assert.ok(text.includes("partial answer"));
    assert.ok(text.includes('"code":"stream_timeout"'));
    assert.ok(text.includes('"reason":"idle"'));
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    assert.equal(cancelled, "idle-timeout");
    assert.equal(timeout?.reason, "idle");
  });

  it("leaves normal and reasoning-then-content streams unchanged when they make progress in time", async () => {
    const parts = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "one " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "two" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const expected = parts.join("");
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = parts.shift();
        if (!next) {
          controller.close();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.enqueue(encoder.encode(next));
      },
    });
    let timedOut = false;
    const guarded = await guardStream(body, {
      headWaitMs: 1_000,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 100,
      visibleWaitMs: 100,
      onTimeout: () => (timedOut = true),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    assert.equal(await new Response(guarded.stream).text(), expected);
    assert.equal(timedOut, false);

    const reasoningParts = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: " more" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "answer" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const reasoningExpected = reasoningParts.join("");
    const reasoningBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = reasoningParts.shift();
        if (!next) {
          controller.close();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.enqueue(encoder.encode(next));
      },
    });
    let reasoningTimedOut = false;
    const reasoningGuarded = await guardStream(reasoningBody, {
      headWaitMs: 1_000,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 100,
      visibleWaitMs: 200,
      onTimeout: () => (reasoningTimedOut = true),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in reasoningGuarded);
    assert.equal(await new Response(reasoningGuarded.stream).text(), reasoningExpected);
    assert.equal(reasoningTimedOut, false);
  });

  it("cuts a reasoning stream that outlasts the visible-content deadline with no_visible_content", async () => {
    let cancelled = "";
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (cancelled) return;
        n += 1;
        controller.enqueue(line({ reasoning_content: `thinking ${n}; ` }));
      },
      cancel(reason) {
        cancelled = String(reason);
      },
    });
    let timeout: { reason: string; outputChars: number } | undefined;
    const started = Date.now();
    const guarded = await guardStream(body, {
      headWaitMs: 30,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 1_000,
      visibleWaitMs: 100,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    const text = await new Response(guarded.stream).text();
    assert.ok(Date.now() - started < 1_000, "bounded");
    assert.ok(text.includes('"code":"stream_timeout"'));
    assert.ok(text.includes('"reason":"no_visible_content"'));
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    assert.equal(cancelled, "visible-timeout");
    assert.equal(timeout?.reason, "no_visible_content");
  });

  it("does not cut a long reasoning stream when the visible-content deadline is off", async () => {
    const parts: string[] = [];
    for (let index = 0; index < 15; index += 1) {
      parts.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `thinking ${index}; ` } }] })}\n\n`);
    }
    parts.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "answer" } }] })}\n\n`);
    parts.push("data: [DONE]\n\n");
    const expected = parts.join("");
    let step = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = parts[step];
        step += 1;
        if (!next) {
          controller.close();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.enqueue(encoder.encode(next));
      },
    });
    let timeout: { reason: string } | undefined;
    const guarded = await guardStream(body, {
      headWaitMs: 150,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 100,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    assert.equal(await new Response(guarded.stream).text(), expected);
    assert.equal(timeout, undefined);
  });

  it("cuts a keepalive-only stream at the idle timeout", async () => {
    let cancelled = "";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (cancelled) return;
        controller.enqueue(encoder.encode(": ping\n\n"));
      },
      cancel(reason) {
        cancelled = String(reason);
      },
    });
    let timeout: { reason: string } | undefined;
    const started = Date.now();
    const guarded = await guardStream(body, {
      headWaitMs: 30,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 80,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    const text = await new Response(guarded.stream).text();
    assert.ok(Date.now() - started < 1_000, "bounded");
    assert.ok(text.includes('"code":"stream_timeout"'));
    assert.ok(text.includes('"reason":"idle"'));
    assert.equal(cancelled, "idle-timeout");
    assert.equal(timeout?.reason, "idle");
  });

  it("does not reset the idle timer on role-only deltas", async () => {
    let cancelled = "";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (cancelled) return;
        controller.enqueue(line({ role: "assistant" }));
      },
      cancel(reason) {
        cancelled = String(reason);
      },
    });
    let timeout: { reason: string } | undefined;
    const started = Date.now();
    const guarded = await guardStream(body, {
      headWaitMs: 30,
      emptyOnTruncated: "no-visible",
      idleTimeoutMs: 80,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    const text = await new Response(guarded.stream).text();
    assert.ok(Date.now() - started < 1_000, "bounded");
    assert.ok(text.includes('"code":"stream_timeout"'));
    assert.ok(text.includes('"reason":"idle"'));
    assert.equal(cancelled, "idle-timeout");
    assert.equal(timeout?.reason, "idle");
  });

  it("ENG-1036: a reasoning-first stream outlasting firstContentWaitMs is not cut (reasoning counts as content)", async () => {
    const parts: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      parts.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `thinking ${index}; ` } }] })}\n\n`);
    }
    parts.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }] })}\n\n`);
    parts.push("data: [DONE]\n\n");
    const expected = parts.join("");
    let step = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = parts[step];
        step += 1;
        if (!next) {
          controller.close();
          return;
        }
        // First reasoning chunk at 30 ms, just inside the 40 ms first-content limit: the reasoning
        // hold (200 ms) is longer than the limit, so only clearing the head deadline saves it.
        await new Promise((resolve) => setTimeout(resolve, step === 1 ? 30 : 15));
        controller.enqueue(encoder.encode(next));
      },
    });
    let timeout: { reason: string } | undefined;
    const guarded = await guardStream(body, {
      emptyOnTruncated: "no-visible",
      firstContentWaitMs: 40,
      visibleWaitMs: 600_000,
      idleTimeoutMs: 300,
      reasoningHoldMs: 200,
      onTimeout: (info) => (timeout = info),
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded, "reasoning kept the stream alive past the first-content limit");
    assert.equal(await new Response(guarded.stream).text(), expected);
    assert.equal(timeout, undefined, "no visible-content or idle cut");
  });

  it("ENG-1036: a stream with headers and only keepalives fails at firstContentWaitMs", async () => {
    let cancelled = "";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (cancelled) return;
        controller.enqueue(encoder.encode(": ping\n\n"));
      },
      cancel(reason) {
        cancelled = String(reason);
      },
    });
    const started = Date.now();
    const guarded = await guardStream(body, {
      emptyOnTruncated: "no-visible",
      firstContentWaitMs: 40,
      visibleWaitMs: 600_000,
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.deepEqual(guarded, { empty: true, timedOut: true });
    assert.ok(Date.now() - started < 1_000, "fails at the first-content limit");
    assert.equal(cancelled, "visible-timeout");
  });
});

describe("reasoning hold (ENG-922)", () => {
  const encoder = new TextEncoder();
  const line = (delta: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);

  it("passes reasoning through after the reasoning hold instead of waiting for content", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads += 1;
        if (reads === 1) return controller.enqueue(line({ reasoning_content: "thinking one" }));
        if (reads === 2) return controller.enqueue(line({ reasoning_content: "thinking two" }));
        if (reads === 3) {
          await gate;
          return controller.enqueue(line({ content: "the answer" }));
        }
        if (reads === 4) return controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const started = Date.now();
    const guarded = await guardStream(body, {
      emptyOnTruncated: "no-visible",
      headWaitMs: 2_000,
      reasoningHoldMs: 40,
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.ok("stream" in guarded);
    assert.ok(Date.now() - started < 500, "reasoning hold released the head well before the head wait");
    const reader = guarded.stream.getReader();
    const first = await reader.read();
    assert.ok(!first.done);
    assert.ok(new TextDecoder().decode(first.value).includes("thinking one"));
    release();
    let rest = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      rest += new TextDecoder().decode(next.value);
    }
    assert.ok(rest.includes("the answer"));
  });

  it("still returns empty for a reasoning-only stream that finishes inside the hold", async () => {
    const guarded = await guardStream(reasoningStream(["thinking...", "more thinking..."]).body!, {
      emptyOnTruncated: "no-visible",
      reasoningHoldMs: 2_000,
      onDegenerate: () => assert.fail("not junk"),
    });
    assert.deepEqual(guarded, { empty: true });
  });
});

describe("degenerate output: the service", () => {
  it("drops a junk stream from Open Relay, charges nothing for it, and Luminal answers the turn", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => reasoningStream(Array(2_000).fill(JUNK)));
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "Plan: verify the bundle." }, finish_reason: "stop" }] }), JSON.stringify({ choices: [], usage: luminalUsage(1_000, 20) })]));
    let body = "";
    const logged = await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await response.text();
    });
    assert.ok(!body.includes("place_holder"), "no junk reached the client");
    assert.ok(body.includes("Plan: verify the bundle."));
    assert.equal(service.calls.luminal.length, 1);
    const [dropped, served] = rows(service);
    assert.deepEqual([dropped!.upstream, dropped!.status, dropped!.charged_tokens, dropped!.cost_usd, dropped!.credit_usd], ["openrelay", "degenerate_stream", 0, 0, 0]);
    assert.deepEqual([served!.upstream, served!.status], ["luminal", "ok"]);
    const event = logged.map((line) => { try { return JSON.parse(line); } catch { return undefined; } }).find((parsed) => parsed?.event === "free.degenerate_stream");
    assert.deepEqual({ ...event, outputChars: undefined }, { event: "free.degenerate_stream", upstream: "openrelay", model: "openrelay/deepseek-v4.1-flash", stage: "head", reason: "special_tokens", outputChars: undefined, retried: true });
  });

  it("cuts a stream that turns to junk after good output with an error, and bills what reached the client", async () => {
    const { service, token } = await member(FIRST);
    const good = Array.from({ length: 30 }, (_, index) => `Step ${index}: read the next file and note what it does. `);
    // Visible content: once some has passed, junk cuts the stream (ENG-385 holds the head only
    // until text or a tool call, so a reasoning-only answer can still be retried instead).
    service.setOpenRelay(() => contentStream([...good, ...Array(2_000).fill(JUNK)], [{ choices: [{ index: 0, delta: { content: "never sent" }, finish_reason: "stop" }] }]));
    let body = "";
    const logged = await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await response.text();
    });
    assert.ok(body.includes("Step 0:"), "the good part passed");
    assert.ok(body.includes('"code":"degenerate_stream"'));
    assert.ok(body.trimEnd().endsWith("data: [DONE]"));
    assert.ok(!body.includes("never sent"));
    // Junk passes only until it is half the window (about 60 tokens after this much good output), not 2,000.
    assert.ok((body.match(/place_holder/g) ?? []).length < 100, "only a window's worth of junk passed");
    assert.equal(service.calls.luminal.length, 0);
    const [row] = rows(service);
    assert.deepEqual([row!.upstream, row!.status], ["openrelay", "degenerate_stream"]);
    assert.ok(row!.charged_tokens > 0, "the part that reached the client is billed");
    assert.ok(row!.cost_usd > 0, "the part that reached the client costs");
    assert.ok(logged.some((line) => line.includes('"stage":"stream"')));
  });

  it("bills a cut stream the usage it reported", async () => {
    // Every stream here opens slowly in real use and in CI: the head is passed through unjudged after
    // HEAD_WAIT_MS and the junk guard runs on the rest. With few chunks the wait can land mid-head,
    // so this test pays the same 3.5s a real first chunk takes; a `debounce` style stand-in raced (ENG-411).
    const { service, token } = await member(FIRST);
    const chunks = [
      ...Array.from({ length: 30 }, (_, index) => ({ choices: [{ index: 0, delta: { content: `Step ${index}: read the next file. ` } }] })),
      { choices: [], usage: openRelayUsage(1_000, 500) },
      ...Array.from({ length: 2_000 }, () => ({ choices: [{ index: 0, delta: { reasoning_content: JUNK } }] })),
    ];
    const slow = sse(chunks.map((chunk) => JSON.stringify(chunk)), { split: true });
    service.setOpenRelay(() => new Response(new ReadableStream({
      async start(controller) {
        const reader = slow.body!.getReader();
        await new Promise((resolve) => setTimeout(resolve, 3_500));
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          controller.enqueue(next.value);
        }
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    let body = "";
    await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await response.text();
    });
    assert.ok(body.includes('"code":"degenerate_stream"'));
    assert.ok(!body.includes("never"));
    assert.equal(rows(service).length, 1);
    const [row] = rows(service);
    assert.deepEqual([row!.upstream, row!.status, row!.prompt_tokens, row!.completion_tokens, row!.cached_tokens], ["openrelay", "degenerate_stream", 1_000, 500, 0]);
    const usage = { promptTokens: 1_000, completionTokens: 500, cachedTokens: 0, costUsd: undefined };
    assert.equal(row!.charged_tokens, chargedTokens(usage, 0.02));
    assert.equal(row!.cost_usd, costAtPrices(usage, modelById(MODEL)!.prices));
  });

  it("drops a junk non-streamed answer and retries on Luminal", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => Response.json({ id: "or_1", object: "chat.completion", choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "", reasoning_content: JUNK.repeat(500) } }], usage: openRelayUsage(1_000, 8_000) }));
    await captureErrors(async () => {
      const response = await chat(service, token);
      assert.equal(response.status, 200);
      assert.ok(!(await response.text()).includes("place_holder"));
    });
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "degenerate_stream"], ["luminal", "ok"]]);
  });

  it("with no upstream after it, a junk head goes back as a retryable error, not charged", async () => {
    const { service, token } = await member();
    service.setLuminal(() => reasoningStream(Array(200).fill(JUNK)));
    await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 503);
      const parsed = (await response.json()) as { error: { code: string; retryable: boolean } };
      assert.equal(parsed.error.code, "upstream_degenerate");
      assert.equal(parsed.error.retryable, true);
    });
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status, row.charged_tokens]), [["luminal", "degenerate_stream", 0]]);
  });

  it("retries a reasoning-only Open Relay stream on Luminal as upstream_empty", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => reasoningStream(["thinking...", "more thinking..."]));
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "Plan: verify the bundle." }, finish_reason: "stop" }] }), JSON.stringify({ choices: [], usage: luminalUsage(1_000, 20) })]));
    let body = "";
    await captureErrors(async () => {
      const response = await chat(service, token, { stream: true });
      assert.equal(response.status, 200);
      body = await response.text();
    });
    assert.ok(body.includes("Plan: verify the bundle."));
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
  });

  it("passes reasoning to the client before content after the reasoning hold", async () => {
    const { service, token } = await member(FIRST);
    const encoder = new TextEncoder();
    const line = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
      encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads += 1;
        if (reads === 1) return controller.enqueue(line({ reasoning_content: "thinking one" }));
        if (reads === 2) return controller.enqueue(line({ reasoning_content: "thinking two" }));
        if (reads === 3) {
          await gate;
          return controller.enqueue(line({ content: "final answer" }, "stop"));
        }
        if (reads === 4) return controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [], usage: openRelayUsage(1_000, 20) })}\n\n`));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    try {
      const response = await within(chat(service, token, { stream: true }), 5_000, "chat response");
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const first = await within(reader.read(), 3_000, "first chunk");
      assert.ok(!first.done);
      const firstText = new TextDecoder().decode(first.value);
      assert.ok(firstText.includes("reasoning_content"), "reasoning reached the client before content");
      assert.ok(firstText.includes("thinking one"));
      release();
      let rest = "";
      for (;;) {
        const next = await within(reader.read(), 3_000, "next chunk");
        if (next.done) break;
        rest += new TextDecoder().decode(next.value);
      }
      assert.ok(rest.includes("final answer"));
      assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
    } finally {
      release();
    }
  });

  it("passes an ordinary Open Relay stream through unchanged", async () => {
    const { service, token } = await member(FIRST);
    const pieces = Array.from({ length: 80 }, (_, index) => `thought ${index}; `);
    service.setOpenRelay(() => reasoningStream(pieces, [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"install.sh\"}" } }] }, finish_reason: "tool_calls" }] }]));
    const expected = await reasoningStream(pieces, [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"install.sh\"}" } }] }, finish_reason: "tool_calls" }] }]).text();
    const response = await chat(service, token, { stream: true });
    assert.equal(await response.text(), expected);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
  });
});
