import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { readFreeConfig } from "../src/config.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { completion, createService, luminalUsage, MODEL, openRelayUsage, servedRecently, sse, type Service } from "./harness.js";

const BASE_ENV = { GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const KEY = "sk_test_dummy";
const FIRST = {
  OPENRELAY_API_KEY: KEY,
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};

let ips = 0;
const ip = () => `10.103.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

function rows(service: Service): Array<{ upstream: string; status: string; charged_tokens: number; cost_usd: number }> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT upstream, status, charged_tokens, cost_usd FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string; charged_tokens: number; cost_usd: number }>;
}

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: KEY, ...FIRST, ...vars });
  servedRecently(service, "openrelay");
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

const anthropic = async (service: Service, token: string, body: Record<string, unknown> = {}) => {
  const minted = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
  assert.equal(minted.status, 201, await minted.clone().text());
  const { key } = await minted.json() as { key: string };
  return service.request("POST", "/anthropic/v1/messages", { token: key, headers: { "anthropic-version": "2023-06-01" }, ip: ip(), body: { model: MODEL, max_tokens: 256, messages: [{ role: "user", content: "hello" }], ...body } });
};

/** A stream whose first chunk is immediate and whose remaining chunks arrive delayMs apart. */
function delayedStream(chunks: string[], delayMs: number): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(`data: ${chunks[0]}\n\n`));
      for (const chunk of chunks.slice(1)) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("ENG-1036: always stream upstream", () => {
  it("defaults alwaysStreamUpstream to false, reads ALWAYS_STREAM_UPSTREAM, and accepts the runtime setting", () => {
    assert.equal(readFreeConfig({ ...BASE_ENV }).alwaysStreamUpstream, false);
    assert.equal(readFreeConfig({ ...BASE_ENV, ALWAYS_STREAM_UPSTREAM: "true" }).alwaysStreamUpstream, true);
    assert.deepEqual(parseSettingsUpdate({ alwaysStreamUpstream: true }), { changes: [{ key: "alwaysStreamUpstream", value: true }] });
  });

  it("Open Relay with the flag on: a non-stream client gets one JSON completion assembled from the SSE stream", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    service.setOpenRelay((body) => {
      if (body.stream !== true) return new Response(JSON.stringify({ error: { message: "stream required" } }), { status: 400 });
      return sse([
        JSON.stringify({ id: "or_1", model: "openrelay/glm-5.3-flash", created: 100, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Thinking." }, finish_reason: null }] }),
        JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
        JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        JSON.stringify({ choices: [], usage: openRelayUsage(100, 10), openrelay: { cost_nano_usd: 23_355, priced_at: "online" } }),
      ]);
    });

    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = await response.json() as { object: string; choices: Array<{ message: { content: string }; finish_reason: string }>; usage?: unknown };
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0]!.message.content, "hi");
    assert.equal(body.choices[0]!.finish_reason, "stop");
    assert.ok(body.usage, "usage is present");

    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.openrelay[0]!.body.stream, true);
    assert.deepEqual(service.calls.openrelay[0]!.body.stream_options, { include_usage: true });

    const recorded = rows(service);
    assert.equal(recorded.length, 1);
    assert.ok(recorded[0]!.charged_tokens > 0, "charged tokens come from the stream usage");
    assert.ok(recorded[0]!.cost_usd > 0, "cost comes from the stream usage");
  });

  it("flag off and flag on produce the same chat.completion and Anthropic message", async () => {
    const usageObject = openRelayUsage(100, 10);
    const nonStreamBody = {
      id: "c1",
      object: "chat.completion",
      created: 100,
      model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: usageObject,
    };
    const streamChunks = [
      JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 100, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] }),
      JSON.stringify({ id: "c1", created: 100, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      JSON.stringify({ id: "c1", created: 100, model: MODEL, choices: [], usage: usageObject }),
    ];
    const handler = (body: Record<string, unknown>) => (body.stream === true ? sse(streamChunks) : Response.json(nonStreamBody));

    const off = await member({ ALWAYS_STREAM_UPSTREAM: "false" });
    off.service.setOpenRelay(handler);
    const offChat = await chat(off.service, off.token);
    assert.equal(offChat.status, 200, await offChat.clone().text());
    const offChatBody = await offChat.json();

    const on = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    on.service.setOpenRelay(handler);
    const onChat = await chat(on.service, on.token);
    assert.equal(onChat.status, 200, await onChat.clone().text());
    const onChatBody = await onChat.json();
    assert.deepEqual(onChatBody, offChatBody);

    const offAnthropic = await anthropic(off.service, off.token);
    assert.equal(offAnthropic.status, 200, await offAnthropic.clone().text());
    const offAnthropicBody = await offAnthropic.json() as Record<string, unknown>;

    const onAnthropic = await anthropic(on.service, on.token);
    assert.equal(onAnthropic.status, 200, await onAnthropic.clone().text());
    const onAnthropicBody = await onAnthropic.json() as Record<string, unknown>;

    const pick = (body: Record<string, unknown>) => ({
      content: body.content,
      stop_reason: body.stop_reason,
      model: body.model,
      usage: body.usage,
    });
    assert.deepEqual(pick(onAnthropicBody), pick(offAnthropicBody));
  });

  it("headers-then-silence fails over at the first-byte limit for both non-stream and streaming clients", async () => {
    const { service, token } = await member({
      ALWAYS_STREAM_UPSTREAM: "true",
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
    });
    service.setOpenRelay(() => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    service.setLuminal((body) =>
      body.stream
        ? sse([
            JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }),
            JSON.stringify({ choices: [], usage: luminalUsage(100, 10) }),
          ])
        : completion(luminalUsage(100, 10)),
    );

    const startedNonStream = Date.now();
    const nonStream = await chat(service, token);
    assert.equal(nonStream.status, 200, await nonStream.clone().text());
    await nonStream.text();
    assert.ok(Date.now() - startedNonStream < 5000, "non-stream failover completes under 5 s");
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [
      ["openrelay", "upstream_timeout"],
      ["luminal", "ok"],
    ]);

    const startedStream = Date.now();
    const streaming = await chat(service, token, { stream: true });
    assert.equal(streaming.status, 200, await streaming.clone().text());
    await streaming.text();
    assert.ok(Date.now() - startedStream < 5000, "streaming failover completes under 5 s");
    assert.equal(service.calls.openrelay.length, 2);
    assert.equal(service.calls.luminal.length, 2);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [
      ["openrelay", "upstream_timeout"],
      ["luminal", "ok"],
      ["openrelay", "upstream_timeout"],
      ["luminal", "ok"],
    ]);
  });

  it("Kevin-shaped: a long answer after an immediate first token succeeds on the first provider", async () => {
    const { service, token } = await member({
      ALWAYS_STREAM_UPSTREAM: "true",
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
      OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "0.05",
    });
    const chunks = [
      JSON.stringify({ id: "or_1", model: "openrelay/glm-5.3-flash", created: 100, choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] }),
      ...Array.from({ length: 10 }, () => JSON.stringify({ choices: [{ index: 0, delta: { content: "x" }, finish_reason: null }] })),
      JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      JSON.stringify({ choices: [], usage: openRelayUsage(100, 10), openrelay: { cost_nano_usd: 23_355, priced_at: "online" } }),
    ];
    service.setOpenRelay(() => delayedStream(chunks, 20));

    const response = await chat(service, token, { messages: [{ role: "user", content: "x".repeat(200_000) }] });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]!.message.content, "hi" + "x".repeat(10));
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0);
    const recorded = rows(service);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.upstream, "openrelay");
    assert.equal(recorded[0]!.status, "ok");
    assert.ok(recorded[0]!.charged_tokens > 0, "charged usage comes from the usage chunk");
    assert.ok(recorded[0]!.cost_usd > 0, "cost comes from the usage chunk");
  });

  it("streaming client with the flag on receives the SSE stream and [DONE]", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    service.setOpenRelay(() =>
      sse([
        JSON.stringify({ id: "or_1", model: "openrelay/glm-5.3-flash", created: 100, choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] }),
        JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        JSON.stringify({ choices: [], usage: openRelayUsage(100, 10) }),
      ]),
    );
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await response.text();
    assert.match(text, /data: /);
    assert.match(text, /"content":"hi"/);
    assert.match(text, /data: \[DONE\]/);
  });
  it("streaming client: a reasoning-first stream longer than the first-content limit is not cut (reasoning counts as content)", async () => {
    const { service, token } = await member({
      ALWAYS_STREAM_UPSTREAM: "true",
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
    });
    const encoder = new TextEncoder();
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (chunk: Record<string, unknown>) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        // Reasoning-first, as DeepSeek (relace/deepinfra) streams before any visible text.
        send({ id: "or_1", model: "openrelay/glm-5.3-flash", created: 100, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Thinking" }, finish_reason: null }] });
        for (let i = 0; i < 12; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          send({ choices: [{ index: 0, delta: { reasoning_content: ` step ${i};` }, finish_reason: null }] });
        }
        send({ choices: [{ index: 0, delta: { content: " hi" }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        send({ choices: [], usage: openRelayUsage(100, 10), openrelay: { cost_nano_usd: 23_355, priced_at: "online" } });
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    service.setLuminal(() => sse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: "backup" }, finish_reason: "stop" }] }),
      JSON.stringify({ choices: [], usage: luminalUsage(100, 10) }),
    ]));

    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes("stream_timeout"), "not cut by the first-content guard");
    assert.match(text, /"reasoning_content":"Thinking"/);
    assert.match(text, /"content":" hi"/);
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0, "no failover: reasoning counts as progress");
    const recorded = rows(service);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.upstream, "openrelay");
    assert.equal(recorded[0]!.status, "ok");
  });

  it("non-stream client: a reasoning stream longer than the first-content limit is not cut (reasoning counts as progress)", async () => {
    const { service, token } = await member({
      ALWAYS_STREAM_UPSTREAM: "true",
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
    });
    const encoder = new TextEncoder();
    service.setOpenRelay(() => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (chunk: Record<string, unknown>) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        send({ id: "or_1", model: "openrelay/glm-5.3-flash", created: 100, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Thinking" }, finish_reason: null }] });
        for (let i = 0; i < 12; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          send({ choices: [{ index: 0, delta: { reasoning_content: ` step ${i};` }, finish_reason: null }] });
        }
        send({ choices: [{ index: 0, delta: { content: " hi" }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        send({ choices: [], usage: openRelayUsage(100, 10), openrelay: { cost_nano_usd: 23_355, priced_at: "online" } });
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    service.setLuminal(() => completion(luminalUsage(100, 10)));

    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { choices: Array<{ message: { content: string; reasoning_content?: string }; finish_reason: string }> };
    assert.equal(body.choices[0]!.message.content, " hi");
    assert.match(body.choices[0]!.message.reasoning_content ?? "", /^Thinking step 0;.*step 11;$/);
    assert.equal(body.choices[0]!.finish_reason, "stop");
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0, "no failover: the reasoning stream made progress");
    assert.equal(rows(service)[0]!.status, "ok");
  });
});
