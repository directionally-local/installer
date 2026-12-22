import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, usage, type Service } from "./harness.js";

/**
 * ENG-948: mirror ENG-895's non-stream 2xx handling in openaiChat and the legacy
 * openRouterChat: unreadable bodies, 200 error bodies and empty/missing choices must not be
 * billed or passed through as 200; a valid answer with a stray error object still is.
 */

const LUNA = "gpt-6-luna";
const OPENAI_ONLY = { OPENAI_API_KEY: "sk-openai-test" };
const OPENAI_WITH_FALLBACK = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test" };

let ips = 0;
const ip = () => `10.44.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], stream: false, ...body } });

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

const validChoice = (extra: Record<string, unknown> = {}) => ({
  id: "gen-1",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }],
  usage: usage(10, 5),
  ...extra,
});

describe("ENG-948: legacy OpenRouter non-stream 2xx handling", () => {
  it("returns 502 upstream_error for an unreadable 200 and charges nothing", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test_secret" });
    service.setOpenRouter(() => new Response("this is not json at all", { status: 200, headers: { "content-type": "application/json" } }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 502);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_error");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens, row.cost_usd]), [["openrouter", "upstream_unreadable", 0, 0]]);
  });

  it("returns 503 upstream_unavailable for a 200 error body with usage and records the provider ledger row", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test_secret" });
    service.setOpenRouter(() => Response.json({ error: { message: "boom" }, usage: usage(10, 5) }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_unavailable");
    await service.settle();
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens, row.cost_usd]), [["openrouter", "upstream_error", 0, 0]]);
    const attempts = ledger(service);
    assert.equal(attempts.length, 1);
    const row = attempts[0]!;
    assert.equal(row.status, "upstream_error");
    assert.equal(row.prompt_tokens, 10);
    assert.equal(row.completion_tokens, 5);
    assert.ok(row.actual_usd > 0, JSON.stringify(row));
  });

  it("passes a 200 error body with valid choices through as a charged 200", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test_secret" });
    service.setOpenRouter(() => Response.json(validChoice({ error: { message: "stray" } })));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openrouter", "ok"]]);
    assert.ok(r[0]!.charged_tokens > 0);
  });

  it("returns 503 upstream_empty for choices: [] and charges nothing", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test_secret" });
    service.setOpenRouter(() => Response.json({ id: "or_empty", choices: [], usage: usage(10, 5) }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_unavailable");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens]), [["openrouter", "upstream_empty", 0]]);
  });

  it("returns 503 upstream_empty for choices: [null] and charges nothing", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test_secret" });
    service.setOpenRouter(() => Response.json({ id: "or_null_choice", choices: [null], usage: usage(10, 5) }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 503);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens]), [["openrouter", "upstream_empty", 0]]);
  });

  it("returns 503 upstream_empty for a missing choices key and charges nothing", async () => {
    const { service, token } = await member({ OPENROUTER_API_KEY: "or_test_secret" });
    service.setOpenRouter(() => Response.json({ id: "or_no_choices", usage: usage(10, 5) }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 503);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens]), [["openrouter", "upstream_empty", 0]]);
  });
});

describe("ENG-948: OpenAI non-stream 2xx handling", () => {
  it("retries an unreadable 200 on Luminal and charges nothing for the OpenAI attempt", async () => {
    const { service, token } = await member(OPENAI_WITH_FALLBACK);
    service.setOpenAI(() => new Response("this is not json at all", { status: 200, headers: { "content-type": "application/json" } }));
    service.setLuminal(() => completion(luminalUsage(10, 1)));
    const response = await chat(service, token, LUNA);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), MODEL);
    assert.equal(service.calls.openai.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openai", "upstream_unreadable"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
    assert.equal(r[0]!.cost_usd, 0);
  });

  it("retries a 200 error body on Luminal and charges nothing for the OpenAI attempt", async () => {
    const { service, token } = await member(OPENAI_WITH_FALLBACK);
    service.setOpenAI(() => Response.json({ error: { message: "boom" } }));
    service.setLuminal(() => completion(luminalUsage(10, 1)));
    const response = await chat(service, token, LUNA);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), MODEL);
    assert.equal(service.calls.openai.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openai", "upstream_error"], ["luminal", "ok"]]);
    assert.equal(r[0]!.charged_tokens, 0);
  });

  it("returns 503 upstream_unavailable for a 200 error body without fallback and charges nothing", async () => {
    const { service, token } = await member(OPENAI_ONLY);
    service.setOpenAI(() => Response.json({ error: { message: "boom" } }));
    const response = await chat(service, token, LUNA);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_unavailable");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens]), [["openai", "upstream_error", 0]]);
  });

  it("returns 503 upstream_empty for choices: [] and choices: [null] without fallback and charges nothing", async () => {
    for (const choices of [[], [null]]) {
      const { service, token } = await member(OPENAI_ONLY);
      service.setOpenAI(() => Response.json({ id: "bad", choices, usage: usage(10, 5) }));
      const response = await chat(service, token, LUNA);
      assert.equal(response.status, 503);
      const body = (await response.json()) as any;
      assert.equal(body.error.code, "upstream_unavailable");
      const r = rows(service);
      assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens]), [["openai", "upstream_empty", 0]]);
    }
  });

  it("passes valid choices with a stray error object through as a charged 200 without retrying", async () => {
    const { service, token } = await member(OPENAI_WITH_FALLBACK);
    service.setOpenAI(() => Response.json(validChoice({ error: {} })));
    service.setLuminal(() => completion(luminalUsage(10, 1)));
    const response = await chat(service, token, LUNA);
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.choices[0].message.content, "hi");
    assert.equal(service.calls.luminal.length, 0);
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status]), [["openai", "ok"]]);
    assert.ok(r[0]!.charged_tokens > 0);
  });

  it("returns 502 upstream_error for an unreadable 200 without fallback and charges nothing", async () => {
    const { service, token } = await member(OPENAI_ONLY);
    service.setOpenAI(() => new Response("this is not json at all", { status: 200, headers: { "content-type": "application/json" } }));
    const response = await chat(service, token, LUNA);
    assert.equal(response.status, 502);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_error");
    const r = rows(service);
    assert.deepEqual(r.map((row) => [row.upstream, row.status, row.charged_tokens, row.cost_usd]), [["openai", "upstream_unreadable", 0, 0]]);
  });
});
