import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-862: per-attempt timings on each request row. NULL means unobserved, never 0.
 */

let ips = 0;
const ip = () => `10.86.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum_test", OPENROUTER_API_KEY: "", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const TIMING_COLUMNS = "upstream, status, upstream_id, received_at_ms, settle_at_ms, stream_end_at_ms, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms";

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare(`SELECT ${TIMING_COLUMNS} FROM requests ORDER BY id`).all() as Array<Record<string, any>>;
}

/** An SSE response whose chunks arrive one per pull, advancing the fake clock each time. */
function timedSse(service: Service, chunks: string[], headers: Record<string, string> = {}, stepMs = 10): Response {
  const parts = chunks.map((chunk) => new TextEncoder().encode(`data: ${chunk}\n\n`)).concat([new TextEncoder().encode("data: [DONE]\n\n")]);
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= parts.length) {
        controller.close();
        return;
      }
      service.clock.now += stepMs;
      controller.enqueue(parts[index++]!);
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
}

const contentChunk = (text: string) => JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
const usageChunk = (usage: Record<string, unknown>) => JSON.stringify({ choices: [], usage });

function assertNoZeros(row: Record<string, any>): void {
  for (const key of ["received_at_ms", "settle_at_ms", "stream_end_at_ms", "attempt_index", "attempt_start_ms", "headers_ms", "first_content_ms", "last_content_ms", "attempt_end_ms"]) {
    const value = row[key];
    assert.ok(value === null || value > 0, `${key} must be null or positive, got ${String(value)}`);
  }
}

describe("ENG-862: per-attempt timings", () => {
  it("records ordered timings for a streaming success", async () => {
    const { service, token } = await member();
    service.setLuminal(() => {
      service.clock.now += 5;
      return timedSse(
        service,
        [contentChunk("hi"), contentChunk(" there"), usageChunk(luminalUsage(100, 10))],
        { "x-luminal-request-id": "lum-stream-1" },
      );
    });
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    await response.text();
    const [row] = rows(service);
    assert.equal(row!.upstream, "luminal");
    assert.equal(row!.status, "ok");
    assert.equal(row!.upstream_id, "lum-stream-1");
    assert.equal(row!.attempt_index, 1);
    assert.ok(row!.received_at_ms <= row!.attempt_start_ms);
    assert.ok(row!.attempt_start_ms <= row!.headers_ms);
    assert.ok(row!.headers_ms <= row!.first_content_ms);
    assert.ok(row!.first_content_ms <= row!.last_content_ms);
    assert.ok(row!.last_content_ms <= row!.attempt_end_ms);
    assert.equal(row!.stream_end_at_ms, row!.attempt_end_ms);
    assert.ok(row!.settle_at_ms >= row!.attempt_end_ms);
    assertNoZeros(row!);
  });

  it("records start, headers and end for a non-stream success, leaving content and stream end null", async () => {
    const { service, token } = await member();
    service.setLuminal(() => {
      service.clock.now += 5;
      return Response.json(
        { id: "gen-1", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) },
        { headers: { "x-luminal-request-id": "lum-json-1" } },
      );
    });
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    await response.text();
    const [row] = rows(service);
    assert.equal(row!.status, "ok");
    assert.equal(row!.upstream_id, "lum-json-1");
    assert.equal(row!.attempt_index, 1);
    assert.equal(row!.first_content_ms, null);
    assert.equal(row!.last_content_ms, null);
    assert.equal(row!.stream_end_at_ms, null);
    assert.ok(row!.attempt_start_ms > 0);
    assert.ok(row!.headers_ms >= row!.attempt_start_ms);
    assert.ok(row!.attempt_end_ms >= row!.headers_ms);
    assertNoZeros(row!);
  });

  it("records first and last content for reasoning-only and tool_calls-only streams", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test", LUMINAL_API_KEY: "" });
    service.setOpenRouter(() =>
      timedSse(service, [
        JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "thinking" }, finish_reason: null }] }),
        usageChunk(luminalUsage(100, 10)),
      ]),
    );
    const reasoning = await chat(service, token, { stream: true });
    assert.equal(reasoning.status, 200);
    await reasoning.text();
    const reasoningRow = rows(service)[0]!;
    assert.ok(reasoningRow.first_content_ms > 0);
    assert.ok(reasoningRow.last_content_ms >= reasoningRow.first_content_ms);
    assert.ok(reasoningRow.attempt_end_ms >= reasoningRow.last_content_ms);

    const luminal = await member();
    luminal.service.setLuminal(() =>
      timedSse(luminal.service, [
        JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] }, finish_reason: null }] }),
        usageChunk(luminalUsage(100, 10)),
      ]),
    );
    const tools = await chat(luminal.service, luminal.token, { stream: true });
    assert.equal(tools.status, 200);
    await tools.text();
    const toolRow = rows(luminal.service)[0]!;
    assert.ok(toolRow.first_content_ms > 0);
    assert.ok(toolRow.last_content_ms >= toolRow.first_content_ms);
    assert.ok(toolRow.attempt_end_ms >= toolRow.last_content_ms);
  });

  it("records two attempts on failover: same receivedAtMs, indexes 1 and 2, failed row headers set and content null", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      OPENROUTER_API_KEY: "",
      OPENRELAY_API_KEY: "or_test",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: MODEL,
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
      DEEPINFRA_API_KEY: "di_test",
      DEEPINFRA_STATUS: "on",
      DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    const admin = await adminCookie(service);
    const set = await service.request("POST", "/admin/config", {
      headers: { cookie: admin },
      body: { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100, "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100, force: true },
    });
    assert.equal(set.status, 200, await set.clone().text());
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    service.setOpenRelay(() => new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }));
    service.setDeepInfra(() => timedSse(service, [contentChunk("hi"), usageChunk(luminalUsage(100, 10))]));
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    await response.text();
    const [failed, winner] = rows(service);
    assert.equal(failed!.upstream, "openrelay");
    assert.equal(failed!.status, "upstream_busy");
    assert.equal(failed!.attempt_index, 1);
    assert.equal(winner!.upstream, "deepinfra");
    assert.equal(winner!.status, "ok");
    assert.equal(winner!.attempt_index, 2);
    assert.equal(failed!.received_at_ms, winner!.received_at_ms);
    assert.ok(failed!.headers_ms > 0);
    assert.equal(failed!.first_content_ms, null);
    assert.equal(failed!.last_content_ms, null);
    assert.equal(failed!.stream_end_at_ms, null);
    assert.ok(failed!.attempt_end_ms > 0);
    assert.ok(winner!.first_content_ms > 0);
    assert.ok(winner!.last_content_ms >= winner!.first_content_ms);
    assert.ok(winner!.attempt_end_ms >= winner!.last_content_ms);
    assertNoZeros(failed!);
    assertNoZeros(winner!);
  });

  it("records failures with unobserved fields null and attemptEndMs set", async () => {
    // HTTP 5xx: headers arrived, no content.
    const http = await member();
    http.service.setLuminal(() => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } }));
    const httpResponse = await chat(http.service, http.token);
    assert.equal(httpResponse.status, 503);
    await httpResponse.text();
    const httpRow = rows(http.service)[0]!;
    assert.equal(httpRow.status, "upstream_error");
    assert.ok(httpRow.headers_ms > 0);
    assert.equal(httpRow.first_content_ms, null);
    assert.equal(httpRow.last_content_ms, null);
    assert.equal(httpRow.stream_end_at_ms, null);
    assert.ok(httpRow.attempt_end_ms > 0);
    assertNoZeros(httpRow);

    // Network throw: no headers.
    const network = await member();
    network.service.setLuminal(() => {
      throw new Error("boom");
    });
    const networkResponse = await chat(network.service, network.token);
    assert.equal(networkResponse.status, 503);
    await networkResponse.text();
    const networkRow = rows(network.service)[0]!;
    assert.equal(networkRow.status, "upstream_unreachable");
    assert.equal(networkRow.headers_ms, null);
    assert.equal(networkRow.first_content_ms, null);
    assert.equal(networkRow.last_content_ms, null);
    assert.equal(networkRow.stream_end_at_ms, null);
    assert.ok(networkRow.attempt_start_ms > 0);
    assert.ok(networkRow.attempt_end_ms > 0);
    assertNoZeros(networkRow);

    // First-byte timeout: no headers.
    const timeout = await member({ LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "0.05" });
    timeout.service.setLuminal(() => new Promise<Response>(() => undefined));
    const timeoutResponse = await chat(timeout.service, timeout.token);
    assert.equal(timeoutResponse.status, 503);
    await timeoutResponse.text();
    const timeoutRow = rows(timeout.service)[0]!;
    assert.equal(timeoutRow.status, "upstream_timeout");
    assert.equal(timeoutRow.headers_ms, null);
    assert.equal(timeoutRow.first_content_ms, null);
    assert.equal(timeoutRow.last_content_ms, null);
    assert.equal(timeoutRow.stream_end_at_ms, null);
    assert.ok(timeoutRow.attempt_end_ms > 0);
    assertNoZeros(timeoutRow);

    // Stream failure: usage arrived, then the body errored before any content.
    const stream = await member({ OPENROUTER_API_KEY: "or_test", LUMINAL_API_KEY: "" });
    let sent = false;
    stream.service.setOpenRouter(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(new TextEncoder().encode(`data: ${usageChunk(luminalUsage(100, 10))}\n\n`));
                return;
              }
              controller.error(new Error("stream broke"));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const streamResponse = await chat(stream.service, stream.token, { stream: true });
    assert.equal(streamResponse.status, 200);
    await assert.rejects(() => streamResponse.text());
    await stream.service.settle();
    const streamRow = rows(stream.service)[0]!;
    assert.equal(streamRow.status, "stream_error");
    assert.equal(streamRow.first_content_ms, null);
    assert.equal(streamRow.last_content_ms, null);
    assert.ok(streamRow.stream_end_at_ms > 0);
    assert.ok(streamRow.attempt_end_ms > 0);
    assertNoZeros(streamRow);

    // Client cancellation: no content observed, attempt still ends.
    const cancel = await member();
    cancel.service.setLuminal(() => sse([contentChunk("hi")]));
    const cancelResponse = await chat(cancel.service, cancel.token, { stream: true });
    assert.equal(cancelResponse.status, 200);
    await cancelResponse.body!.cancel();
    await cancel.service.settle();
    const cancelRow = rows(cancel.service)[0]!;
    assert.equal(cancelRow.first_content_ms, null);
    assert.equal(cancelRow.last_content_ms, null);
    assert.ok(cancelRow.stream_end_at_ms > 0);
    assert.ok(cancelRow.attempt_end_ms > 0);
    assertNoZeros(cancelRow);
  });

  it("truncates a provider request id to 200 chars and strips control and non-printable chars", async () => {
    const { service, token } = await member();
    const raw = `id\twithé${"x".repeat(250)}`;
    const expected = `idwith${"x".repeat(194)}`;
    service.setLuminal(() =>
      Response.json(
        { id: "gen-1", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) },
        { headers: { "x-luminal-request-id": raw } },
      ),
    );
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    await response.text();
    const [row] = rows(service);
    assert.equal(row!.upstream_id, expected);
    assert.equal(row!.upstream_id.length, 200);
    assert.match(row!.upstream_id, /^[\x20-\x7e]+$/);
  });

  it("returns null for all new fields on a legacy row inserted without them", async () => {
    const { service, admin } = await member();
    const at = service.clock.now - 60_000;
    db(service)
      .prepare(
        `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, cached_tokens, completion_tokens, ttft_ms, latency_ms, charged_tokens, cost_usd, status, upstream, failover, harness, session_key, upstream_id, upstream_status, asked_model)
         VALUES (?, 0, ?, ?, 1000, 0, 100, NULL, NULL, 0, 0, 'ok', 'luminal', 0, NULL, 'legacy', NULL, NULL, ?)`,
      )
      .run(100, at, MODEL, MODEL);
    const response = await service.request("GET", `/admin/requests?githubId=100&since=${at - 60_000}&until=${at + 60_000}`, { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { requests: Array<Record<string, any>> };
    assert.equal(body.requests.length, 1);
    const row = body.requests[0]!;
    for (const key of ["receivedAtMs", "settleAtMs", "streamEndAtMs", "attemptIndex", "attemptStartMs", "headersMs", "firstContentMs", "lastContentMs", "attemptEndMs", "disconnectStage", "disconnectElapsedMs"]) {
      assert.equal(row[key], null, key);
    }
  });

  it("keeps GET /admin/requests admin-only with filters and pagination", async () => {
    const { service, token, admin } = await member();
    const base = service.clock.now - 100_000;
    const insert = db(service).prepare(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, cached_tokens, completion_tokens, ttft_ms, latency_ms, charged_tokens, cost_usd, status, upstream, failover, harness, session_key, upstream_id, upstream_status, asked_model, received_at_ms, settle_at_ms, stream_end_at_ms, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms)
       VALUES (?, 0, ?, ?, 1000, 0, 100, NULL, NULL, 0, 0, 'ok', 'luminal', 0, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 3; i++) {
      const at = base + i * 1_000;
      insert.run(100, at, MODEL, "opencode", `ses_${i}`, MODEL, at, at + 10, at + 20, 1, at, at + 5, at + 15, at + 20);
    }
    assert.equal((await service.request("GET", "/admin/requests", { token })).status, 401);
    assert.equal((await service.request("GET", "/admin/requests")).status, 401);
    const first = await service.request("GET", "/admin/requests?githubId=100&harness=opencode&limit=2", { headers: { cookie: admin } });
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = (await first.json()) as { requests: Array<Record<string, any>>; nextCursor: string | null };
    assert.equal(firstBody.requests.length, 2);
    assert.notEqual(firstBody.nextCursor, null);
    assert.equal(firstBody.requests[0]!.attemptIndex, 1);
    assert.equal(firstBody.requests[0]!.receivedAtMs, base + 2_000);
    assert.equal(firstBody.requests[0]!.firstContentMs, base + 2_015);
    const second = await service.request("GET", `/admin/requests?githubId=100&harness=opencode&limit=2&cursor=${firstBody.nextCursor}`, { headers: { cookie: admin } });
    assert.equal(second.status, 200, await second.clone().text());
    const secondBody = (await second.json()) as { requests: Array<Record<string, any>>; nextCursor: string | null };
    assert.equal(secondBody.requests.length, 1);
    assert.equal(secondBody.nextCursor, null);
    assert.equal(secondBody.requests[0]!.sessionKey, "ses_0");
  });
});
