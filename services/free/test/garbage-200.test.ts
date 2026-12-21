import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, openRelayUsage, servedRecently, type Service } from "./harness.js";
import { attemptListPrices, modelById, onUpstream } from "../src/models.js";
import { costAtPrices, estimatePromptTokens, realisticPromptTokens, streamedOutputTokens, type Usage } from "../src/quota.js";

/**
 * ENG-895: a non-stream 2xx from an upstream can still be garbage: unreadable JSON, an error
 * body, or an empty/missing choices array. None of these may reach the client as a 200, and a
 * failed attempt must charge the user nothing. When a backup exists the request retries there.
 */

const KEY = "or_test_secret";
/** Open Relay first for everyone on DeepSeek (FIRST), like the Open Relay first-choice split. */
const FIRST = { OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };
/** Open Relay only: no backup provider is configured. */
const SINGLE = { ...FIRST, OPENROUTER_API_KEY: "", OPENAI_API_KEY: "" };

let ips = 0;
const ip = () => `10.33.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  // ENG-385: a share above 10 routes as written only once the upstream has served in the last 24h.
  servedRecently(service, "openrelay");
  return { service, token };
}

const requestBody = (body: Record<string, unknown> = {}) => ({ model: MODEL, messages: [{ role: "user", content: "hello" }], ...body });
const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: requestBody(body) });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT upstream, status, charged_tokens, cost_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

function ledger(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT * FROM provider_attempts ORDER BY id").all() as Array<Record<string, any>>;
}

/** A completion as Luminal answers it. */
const answered = () =>
  Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });

describe("ENG-895: garbage 200 responses", () => {
  it("retries an unreadable 200 on the backup and charges nothing for it", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() => new Response("this is not json at all", { status: 200, headers: { "content-type": "application/json" } }));
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_unreadable"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
    assert.equal(r[0]!.cost_usd, 0);
  });

  it("returns 502 upstream_error for an unreadable 200 with no backup and charges nothing", async () => {
    const { service, token } = await member(SINGLE);
    service.setOpenRelay(() => new Response("this is not json at all", { status: 200, headers: { "content-type": "application/json" } }));
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 502);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_error");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_unreadable"]]);
    assert.equal(r[0]!.charged_tokens, 0);
    assert.equal(r[0]!.cost_usd, 0);
  });

  it("retries an empty choices array on the backup and charges nothing for it", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() => Response.json({ id: "or_empty", choices: [] }));
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
  });

  it("retries a 200 error body on the backup and charges nothing for it", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() => Response.json({ error: { message: "boom" } }));
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
  });

  it("returns 503 upstream_unavailable for a 200 error body with no backup", async () => {
    const { service, token } = await member(SINGLE);
    service.setOpenRelay(() => Response.json({ error: { message: "boom" } }));
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(typeof body.error, "object");
    assert.equal(body.error.code, "upstream_unavailable");
  });

  it("passes a valid tool-call-only 200 through without retrying", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() =>
      Response.json({
        id: "or_tool",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "get_weather");
    assert.equal(service.calls.luminal.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
  });

  it("treats valid choices with a top-level error object as a valid answer", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() =>
      Response.json({
        id: "or_warn",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }],
        usage: openRelayUsage(10, 5),
        error: {},
      }),
    );
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    assert.equal(service.calls.luminal.length, 0);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 15);
    assert.ok(r[0]!.cost_usd > 0);
  });

  it("treats valid choices with error: null as a valid answer", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() =>
      Response.json({
        id: "or_null_error",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }],
        usage: openRelayUsage(10, 5),
        error: null,
      }),
    );
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    assert.equal(service.calls.luminal.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
  });

  it("retries a 200 with no choices key as upstream_empty and charges nothing", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() => Response.json({ id: "or_no_choices", usage: openRelayUsage(10, 5) }));
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
  });

  it("treats a non-object choices[0] as upstream_empty and retries", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() => Response.json({ id: "or_null_choice", choices: [null], usage: openRelayUsage(10, 5) }));
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
  });

  it("treats an empty choice without finish_reason as upstream_empty", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() =>
      Response.json({
        id: "or_no_finish_empty",
        choices: [{ index: 0, message: { role: "assistant", content: "" } }],
        usage: openRelayUsage(10, 5),
      }),
    );
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
  });

  it("keeps a valid choice without finish_reason as a billed 200", async () => {
    const { service, token } = await member({ ...FIRST, LUMINAL_API_KEY: "sk_test_dummy" });
    service.setOpenRelay(() =>
      Response.json({
        id: "or_no_finish_ok",
        choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
        usage: openRelayUsage(10, 5),
      }),
    );
    service.setLuminal(() => answered());
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    assert.equal(service.calls.luminal.length, 0);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 15);
  });

  it("records provider usage and reported cost in the ledger for a 2xx error body", async () => {
    const { service, token } = await member(SINGLE);
    const costNanoUsd = 23_355;
    service.setOpenRelay(() =>
      Response.json(
        { error: { message: "boom" }, usage: openRelayUsage(10, 5) },
        { headers: { "OpenRelay-Cost-Nano-USD": String(costNanoUsd) } },
      ),
    );
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 503);
    await service.settle();
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens, row.cost_usd]), [["openrelay", "upstream_error", 0, 0]]);
    const attempts = ledger(service);
    assert.equal(attempts.length, 1);
    const row = attempts[0]!;
    const usage: Usage = { promptTokens: 10, completionTokens: 5, cachedTokens: 0, costUsd: undefined };
    const expectedActual = costAtPrices(usage, attemptListPrices(onUpstream(modelById(MODEL)!, "openrelay"), "openrelay"));
    assert.equal(row.status, "upstream_error");
    assert.equal(row.prompt_tokens, 10);
    assert.equal(row.cached_tokens, 0);
    assert.equal(row.completion_tokens, 5);
    assert.equal(row.estimated, 0);
    assert.ok(Math.abs(row.reported_usd - costNanoUsd / 1e9) < 1e-12);
    assert.ok(Math.abs(row.actual_usd - expectedActual) < 1e-12, JSON.stringify({ actual: row.actual_usd, expectedActual, row }));
  });

  it("records the prompt and streamed-output estimate in the ledger for an unreadable 2xx body", async () => {
    const { service, token } = await member(SINGLE);
    const text = "this is not json at all";
    service.setOpenRelay(() => new Response(text, { status: 200, headers: { "content-type": "application/json" } }));
    const response = await chat(service, token, { stream: false });
    assert.equal(response.status, 502);
    await service.settle();
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens, row.cost_usd]), [["openrelay", "upstream_unreadable", 0, 0]]);
    const attempts = ledger(service);
    assert.equal(attempts.length, 1);
    const row = attempts[0]!;
    const bodyBytes = new TextEncoder().encode(JSON.stringify(requestBody({ stream: false }))).length;
    const promptTokens = realisticPromptTokens(estimatePromptTokens(bodyBytes));
    const completionTokens = streamedOutputTokens(text.length, 0);
    const usage: Usage = { promptTokens, completionTokens, cachedTokens: 0, costUsd: undefined };
    const expectedActual = costAtPrices(usage, attemptListPrices(onUpstream(modelById(MODEL)!, "openrelay"), "openrelay"));
    assert.equal(row.status, "upstream_unreadable");
    assert.equal(row.prompt_tokens, promptTokens);
    assert.equal(row.cached_tokens, 0);
    assert.equal(row.completion_tokens, completionTokens);
    assert.equal(row.estimated, 1);
    assert.equal(row.reported_usd, null);
    assert.ok(Math.abs(row.actual_usd - expectedActual) < 1e-12, JSON.stringify({ actual: row.actual_usd, expectedActual, row }));
  });
});
