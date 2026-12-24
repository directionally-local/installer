import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, completion, luminalUsage, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { creditPrices, FREE_MODELS, modelById, onUpstream, upstreamsOf } from "../src/models.js";
import { firstChoiceFor, firstChoiceUpstreams, providerModels, providerSettings, providerSpec, upstreamBlock } from "../src/providers.js";
import { applyOverrides, parseSettingsUpdate, settingsView } from "../src/runtime-config.js";
import { adminCookie } from "./admin-web.js";

// ENG-824: hidden Standard DeepSeek backup, registered but never activated by a key alone.
const KEY = "sk_test_dummy";
const WIRE_MODEL = "deepseek-v4.1-flash-1214";
const SHARE = "firstChoicePercent.inferact.deepseek-v4.1-flash-1214";
const BASE_ENV = { GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const READY = {
  INFERACT_API_KEY: KEY, INFERACT_STATUS: "on", INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "1000", INFERACT_WEEKLY_CREDIT_USD: "1000",
};
const FIRST = { ...READY, INFERACT_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };
let ips = 0;
const ip = () => `10.82.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: KEY, LUMINAL_API_KEY: KEY, ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}
async function force(service: Service, admin: string, shares: Record<string, number> = { [SHARE]: 100 }) {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { ...shares, force: true } });
  assert.equal(response.status, 200, await response.clone().text());
}
async function active(vars: Record<string, string> = {}) {
  const fixture = await member({ ...FIRST, ...vars });
  await force(fixture.service, fixture.admin);
  return fixture;
}
const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });
const anthropic = async (service: Service, token: string, body: Record<string, unknown> = {}) => {
  const minted = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
  assert.equal(minted.status, 201, await minted.clone().text());
  const { key } = await minted.json() as { key: string };
  return service.request("POST", "/anthropic/v1/messages", { token: key, headers: { "anthropic-version": "2023-06-01" }, ip: ip(), body: { model: MODEL, max_tokens: 256, messages: [{ role: "user", content: "hello" }], ...body } });
};
function rows(service: Service): Array<{ model: string; upstream: string; status: string; credit_usd: number; cost_usd: number; cached_tokens: number }> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT model, upstream, status, credit_usd, cost_usd, cached_tokens FROM requests ORDER BY id").all() as ReturnType<typeof rows>;
}
function stream(usage: Record<string, unknown>) {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Thinking." }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "Hello." }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
const assertPrice = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

describe("Inferact: disabled registration and settings", () => {
  it("defaults to paused, zero credit/week/share and no models, even with a key", () => {
    for (const vars of [{}, { INFERACT_API_KEY: KEY }] as Array<Record<string, string>>) {
      const config = readFreeConfig({ ...BASE_ENV, ...vars });
      assert.deepEqual(providerSettings(config, "inferact"), { status: "paused", creditUsd: 0, weeklyCreditUsd: 0, personWeeklyUsd: 0.5, optIn: false, plans: "all", models: [] });
      assert.equal(config[SHARE], 0);
      assert.equal(config.inferactFirstByteTimeoutSeconds, 12);
      assert.equal(config.inferactNonStreamTimeoutSeconds, 20);
      assert.deepEqual(firstChoiceUpstreams(config, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), []);
      assert.equal(firstChoiceFor(config, modelById(MODEL)!, "inferact", 100), false);
    }
  });

  it("registers only Standard DeepSeek, after Relace and before legacy Luminal, without a new public model", () => {
    assert.equal(`${providerSpec("inferact").baseUrl}/chat/completions`, "https://us.api.inferact.ai/v1/chat/completions");
    assert.equal(providerSpec("inferact").keyEnv, "INFERACT_API_KEY");
    assert.equal(providerSpec("inferact").hidden, true);
    assert.deepEqual(providerModels("inferact").map((m) => m.id), [MODEL]);
    assert.deepEqual(upstreamsOf(modelById(MODEL)!).map((u) => u.provider), ["fireworks", "openrelay", "deepinfra", "relace", "autoloops", "inferact", "luminal", "openrouter"]);
    assert.equal(FREE_MODELS.some((m) => m.provider === "inferact"), false);
    assert.deepEqual(upstreamsOf(modelById("deepseek/deepseek-v4.1-flash-ultrafast")!).map((u) => u.provider), ["fireworks", "luminal"]);
    assert.deepEqual(upstreamsOf(modelById("moonshotai/kimi-k3.1-pro")!).map((u) => u.provider), ["openrelay", "deepinfra"]);
    assert.deepEqual(creditPrices(onUpstream(modelById(MODEL)!, "inferact")), { input: 0.09, cached: 0.003, output: 0.36 });
    assert.deepEqual(onUpstream(modelById(MODEL)!, "inferact").prices, modelById(MODEL)!.prices);
  });

  it("reads env and validates/applies runtime settings without changing other providers", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...FIRST, INFERACT_FIRST_BYTE_TIMEOUT_SECONDS: "0.05", INFERACT_NON_STREAM_TIMEOUT_SECONDS: "0.05", INFERACT_PERSON_WEEKLY_USD: "none" });
    assert.equal(config.inferactApiKey, KEY);
    assert.equal(config.inferactFirstByteTimeoutSeconds, 0.05);
    assert.equal(config.inferactNonStreamTimeoutSeconds, 0.05);
    assert.equal(providerSettings(config, "inferact").personWeeklyUsd, undefined);
    assert.deepEqual(firstChoiceUpstreams(config, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), ["inferact"]);
    const parsed = parseSettingsUpdate({ "providerCredit.inferact": 25, "modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214": 2, [SHARE]: 5 });
    assert.ok("changes" in parsed);
    const next = applyOverrides(config, Object.fromEntries(parsed.changes.map((c) => [c.key, c.value])));
    assert.equal(settingsView(next)["providerCredit.inferact"], 25);
    assert.equal(next[SHARE], 5);
    assert.deepEqual(providerSettings(next, "relace"), providerSettings(config, "relace"));
    assert.ok("error" in parseSettingsUpdate({ [SHARE]: 101 }));
  });

  it("excludes missing keys, paused/unlisted models, exhausted credit and weekly budgets", () => {
    const model = modelById(MODEL)!;
    for (const [vars, spend, block] of [
      [{ INFERACT_API_KEY: "" }, { usedUsd: {}, weekUsd: {} }, "no_key"],
      [{ INFERACT_STATUS: "paused" }, { usedUsd: {}, weekUsd: {} }, "paused"],
      [{ INFERACT_MODELS: "" }, { usedUsd: {}, weekUsd: {} }, "paused"],
      [{}, { usedUsd: { inferact: 1000 }, weekUsd: {} }, "out_of_credit"],
      [{}, { usedUsd: {}, weekUsd: { inferact: 1000 } }, "weekly_budget"],
    ] as const) {
      const config = readFreeConfig({ ...BASE_ENV, ...FIRST, ...vars });
      assert.equal(upstreamBlock(config, model, "inferact", spend), block);
      assert.deepEqual(firstChoiceUpstreams(config, model, spend), []);
    }
  });
});

describe("Inferact: routing and wire contract", () => {
  it("never calls Inferact by default or with just its key, on either entry point", async () => {
    for (const vars of [{}, { INFERACT_API_KEY: KEY }] as Array<Record<string, string>>) {
      const { service, token } = await member(vars);
      assert.equal((await chat(service, token)).status, 200);
      assert.equal((await anthropic(service, token)).status, 200);
      assert.equal(service.calls.inferact.length, 0);
      assert.deepEqual(rows(service).map((r) => r.upstream), ["luminal", "luminal"]);
    }
  });

  it("stays out with no share, paused, no key, or no credit", async () => {
    for (const vars of [READY, { ...FIRST, INFERACT_STATUS: "paused" }, { ...FIRST, INFERACT_API_KEY: "" }, { ...FIRST, INFERACT_CREDIT_USD: "0" }, { ...FIRST, INFERACT_WEEKLY_CREDIT_USD: "0" }]) {
      const { service, token, admin } = await member(vars);
      if (vars !== READY) await force(service, admin);
      assert.equal((await chat(service, token)).status, 200);
      assert.equal(service.calls.inferact.length, 0);
      assert.deepEqual(rows(service).map((r) => r.upstream), ["luminal"]);
    }
  });

  it("activates only through explicit settings; uses the verified URL/model/auth/max_tokens", async () => {
    const { service, token, admin } = await member({ INFERACT_API_KEY: KEY });
    assert.equal((await chat(service, token)).status, 200);
    const response = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "providerStatus.inferact": "on", "providerModels.inferact": [MODEL], "providerCredit.inferact": 1000, "providerWeeklyCredit.inferact": 1000, [SHARE]: 100, force: true } });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await chat(service, token, { max_completion_tokens: 123, stream_options: { include_usage: false } })).status, 200);
    const call = service.calls.inferact[0]!;
    assert.equal(call.body.model, WIRE_MODEL);
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    assert.equal(call.body.max_tokens, 123);
    assert.equal(call.body.max_completion_tokens, undefined);
    assert.equal(call.body.stream_options, undefined);
    assert.deepEqual(rows(service).map((r) => r.upstream), ["luminal", "inferact"]);
    const providers = await service.request("GET", "/v1/providers", { token });
    assert.equal(providers.status, 200);
    assert.doesNotMatch(await providers.text(), /inferact/i);
  });

  it("serves after Open Relay, DeepInfra and Relace fail, before Luminal", async () => {
    const { service, token, admin } = await active({ OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, DEEPINFRA_API_KEY: KEY, DEEPINFRA_STATUS: "on", RELACE_API_KEY: KEY, RELACE_STATUS: "on", RELACE_MODELS: MODEL, RELACE_CREDIT_USD: "1000", RELACE_WEEKLY_CREDIT_USD: "1000" });
    await force(service, admin, { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100, "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100, "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100, [SHARE]: 100 });
    service.setOpenRelay(() => new Response("busy", { status: 429 }));
    service.setDeepInfra(() => new Response("busy", { status: 503 }));
    service.setRelace(() => new Response("busy", { status: 429 }));
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(rows(service).map((r) => [r.upstream, r.status]), [["openrelay", "upstream_busy"], ["deepinfra", "upstream_error"], ["relace", "upstream_busy"], ["inferact", "ok"]]);
    assert.equal(service.calls.luminal.length, 0);
  });

  for (const usage of [luminalUsage(100, 10, 60), { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 }]) {
    it(`meters cached usage at .09/.003/.36, not the user allowance prices (${Object.keys(usage).join(",")})`, async () => {
      const { service, token } = await active();
      service.setInferact(() => completion(usage));
      assert.equal((await chat(service, token)).status, 200);
      const [row] = rows(service);
      assert.equal(row!.cached_tokens, 60);
      assertPrice(row!.credit_usd, (40 * 0.09 + 60 * 0.003 + 10 * 0.36) / 1e6);
      assertPrice(row!.cost_usd, (40 * 0.035 + 60 * 0.006 + 10 * 0.315) / 1e6);
    });
  }

  it("preserves auto tools, tool results and reasoning_content in request/response", async () => {
    const { service, token } = await active();
    const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
    const tool_calls = [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }];
    const messages = [{ role: "user", content: "read it" }, { role: "assistant", content: null, reasoning_content: "Need a file.", tool_calls }, { role: "tool", tool_call_id: "call_1", content: "file contents" }];
    service.setInferact(() => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: null, reasoning_content: "Read another.", tool_calls }, finish_reason: "tool_calls" }], usage: luminalUsage(100, 10) }));
    const response = await chat(service, token, { tools, tool_choice: "auto", messages, max_tokens: 256 });
    assert.equal(response.status, 200);
    const call = service.calls.inferact[0]!;
    assert.deepEqual(call.body.tools, tools);
    assert.deepEqual(call.body.messages, messages);
    assert.equal(call.body.tool_choice, "auto");
    assert.equal(call.body.max_tokens, 256);
    const body = await response.json() as any;
    assert.deepEqual(body.choices[0].message.tool_calls, tool_calls);
    assert.equal(body.choices[0].message.reasoning_content, "Read another.");
  });

  for (const entry of ["openai", "anthropic"] as const) {
    for (const usage of [luminalUsage(100, 10, 60), { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60 }]) {
      it(`streams with include_usage and reasoning through ${entry}, charging cached usage (${Object.keys(usage).join(",")})`, async () => {
        const { service, token } = await active();
        service.setInferact(() => stream(usage));
        const response = await (entry === "openai" ? chat : anthropic)(service, token, { stream: true, max_tokens: 256, stream_options: { include_usage: false }, ...(entry === "anthropic" ? { thinking: { type: "enabled", budget_tokens: 128 } } : {}) });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type")!, /text\/event-stream/);
        const text = await response.text();
        assert.match(text, /Hello./);
        assert.match(text, /Thinking./);
        assert.match(text, entry === "openai" ? /\[DONE\]/ : /message_stop/);
        const call = service.calls.inferact[0]!;
        assert.deepEqual(call.body.stream_options, { include_usage: true });
        assert.equal(call.body.max_tokens, 256);
        assert.equal(call.body.max_completion_tokens, undefined);
        assert.equal(call.body.model, WIRE_MODEL);
        assertPrice(rows(service)[0]!.credit_usd, (40 * 0.09 + 60 * 0.003 + 10 * 0.36) / 1e6);
      });
    }
  }

  it("translates Anthropic tools and a tool-call response", async () => {
    const { service, token } = await active();
    service.setInferact(() => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: null, reasoning_content: "Read it.", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] }, finish_reason: "tool_calls" }], usage: luminalUsage(100, 10, 60) }));
    const response = await anthropic(service, token, { tools: [{ name: "read_file", input_schema: { type: "object", properties: { path: { type: "string" } } } }], tool_choice: { type: "auto" } });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.stop_reason, "tool_use");
    assert.ok(body.content.some((c: any) => c.type === "tool_use" && c.name === "read_file" && c.input.path === "a.ts"));
    assert.equal(service.calls.inferact[0]!.body.tool_choice, "auto");
    assert.equal(service.calls.inferact[0]!.body.max_tokens, 256);
    assert.equal(service.calls.inferact[0]!.body.max_completion_tokens, undefined);
  });

  for (const entry of [chat, anthropic]) {
    for (const status of [429, 500, 503]) {
      it(`${entry === chat ? "OpenAI" : "Anthropic"}: falls back on ${status} with no failed-attempt charge`, async () => {
        const { service, token } = await active();
        service.setInferact(() => new Response("busy", { status }));
        const response = await entry(service, token);
        assert.equal(response.status, 200);
        const expected = status === 429
          ? [["inferact", "upstream_busy"], ["inferact", "upstream_busy"], ["luminal", "ok"]]
          : [["inferact", "upstream_error"], ["luminal", "ok"]];
        assert.deepEqual(rows(service).map((r) => [r.upstream, r.status]), expected);
        for (const row of rows(service).filter((r) => r.upstream === "inferact")) {
          assert.equal(row.credit_usd, 0);
          assert.equal(row.cost_usd, 0);
        }
      });
    }
    it(`${entry === chat ? "OpenAI" : "Anthropic"}: falls back on first-byte timeout`, async () => {
      const { service, token } = await active({ INFERACT_FIRST_BYTE_TIMEOUT_SECONDS: "0.05" });
      service.setInferact(() => new Promise<Response>(() => undefined));
      assert.equal((await entry(service, token)).status, 200);
      assert.deepEqual(rows(service).map((r) => [r.upstream, r.status]), [["inferact", "upstream_timeout"], ["luminal", "ok"]]);
      assert.equal(rows(service)[0]!.credit_usd, 0);
      assert.equal(rows(service)[0]!.cost_usd, 0);
    });
  }

  it("never intercepts Ultra Fast, Kimi or GPT, even explicitly enabled", async () => {
    const { service } = await active({ OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: "moonshotai/kimi-k3.1-pro", DEEPINFRA_API_KEY: KEY, DEEPINFRA_STATUS: "on", FIREWORKS_API_KEY: KEY, FIREWORKS_ALLOWLIST: String(ADMIN_ID) });
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    for (const model of ["deepseek/deepseek-v4.1-flash-ultrafast", "moonshotai/kimi-k3.1-pro", "gpt-6-luna"]) {
      assert.equal((await chat(service, token, { model })).status, 200);
    }
    assert.equal(service.calls.inferact.length, 0);
    assert.deepEqual(rows(service).map((r) => r.upstream), ["fireworks", "openrelay", "openai"]);
  });
});
