import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, servedRecently, type Service } from "./harness.js";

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

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT upstream, status, charged_tokens, cost_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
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
});
