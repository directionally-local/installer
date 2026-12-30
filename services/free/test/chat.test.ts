import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createInvite, createService, errorCode, MODEL, openaiResponse, responsesUsage, sse, usage, type Service } from "./harness.js";
import { chargedTokens, estimatedUsage, realisticPromptTokens } from "../src/quota.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; adminToken: string }> {
  const service = await createService(vars);
  const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  return { service, token, adminToken };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, headers, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

/** DeepSeek's week, as /v1/me shows it: its pool's tokens (no token cap) and its own dollar budget. */
async function me(service: Service, token: string) {
  const body = (await (await service.request("GET", "/v1/me", { token })).json()) as {
    pools: Record<string, { usedThisWeek: number; remaining: number | null }>;
    budgets: Record<string, { usdPerWeek: number | null; spentUsd: number }>;
  };
  return { usedThisWeek: body.pools.deepseek!.usedThisWeek, remaining: body.pools.deepseek!.remaining, spentUsdThisWeek: body.budgets.deepseek!.spentUsd, usdPerWeek: body.budgets.deepseek!.usdPerWeek };
}

/** GPT-6 Luna on a fake OpenAI: a pool with a token cap. */
const lunaChat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, body: { model: "gpt-6-luna", messages: [{ role: "user", content: "hello" }], ...body } });

async function lunaMe(service: Service, token: string) {
  return ((await (await service.request("GET", "/v1/me", { token })).json()) as { allowance: { usedThisWeek: number; remaining: number } }).allowance;
}

describe("chat completions", () => {
  it("forwards to OpenRouter with our key, routing and usage, and settles from real usage", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0.0021)));
    const response = await chat(service, token, { max_tokens: 500, models: ["other/model"], provider: { order: ["X"] } }, { "x-session-id": "session-abc" });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { choices: unknown[] }).choices.length, 1);

    const call = service.calls.openRouter[0]!;
    assert.equal(call.headers.authorization, "Bearer sk-or-test");
    assert.equal(call.body.model, MODEL);
    assert.deepEqual(call.body.usage, { include: true });
    assert.deepEqual(
      call.body.provider,
      { sort: "price", allow_fallbacks: true, quantizations: ["fp8", "mxfp8", "fp16", "bf16", "fp32"], data_collection: "deny" },
      "our routing replaces the client's: cheapest full-precision host that doesn't collect prompts",
    );
    assert.equal(call.body.models, undefined, "no model fallback");
    assert.equal(call.body.session_id, "session-abc");
    assert.match(String(call.body.user), /^dl-[0-9a-f]{32}$/);
    assert.equal(call.body.max_tokens, 500);

    // Cached tokens count at their price relative to input (0.02): 200 + 34 + ceil(1000 × 0.02).
    const allowance = await me(service, token);
    assert.equal(allowance.usedThisWeek, 254);
    assert.equal(allowance.remaining, null, "DeepSeek has no token cap: its dollar budget is the limit");
    assert.equal(allowance.spentUsdThisWeek, 0.0021, "the USD cap uses the real reported cost");
    assert.equal(response.headers.get("x-dl-tokens-remaining"), null, "no token count for a pool without a token cap");
    assert.equal(response.headers.get("x-dl-quota-resets-at"), "2026-11-09T00:00:00.000Z");
  });

  it("routes to OpenRouter hosts from the env settings: order override, precision and data filters", async () => {
    const filters = { allow_fallbacks: true, quantizations: ["fp8", "mxfp8", "fp16", "bf16", "fp32"], data_collection: "deny" };
    for (const [vars, expected] of [
      [{}, { sort: "price", allow_fallbacks: true, quantizations: ["fp8", "mxfp8", "fp16", "bf16", "fp32"], data_collection: "deny" }],
      [{ OPENROUTER_PROVIDER_ORDER: "" }, { sort: "price", allow_fallbacks: true, quantizations: ["fp8", "mxfp8", "fp16", "bf16", "fp32"], data_collection: "deny" }],
      [{ OPENROUTER_PROVIDER_ORDER: "DeepInfra, novita/fp8" }, { order: ["deepinfra", "novita/fp8"], ...filters }],
      [{ OPENROUTER_QUANTIZATIONS: "bf16,fp16" }, { sort: "price", allow_fallbacks: true, quantizations: ["bf16", "fp16"], data_collection: "deny" }],
      [{ OPENROUTER_QUANTIZATIONS: "none" }, { sort: "price", allow_fallbacks: true, data_collection: "deny" }],
      [{ OPENROUTER_DATA_COLLECTION: "allow" }, { sort: "price", ...filters, data_collection: "allow" }],
    ] as const) {
      const { service, token } = await member(vars as Record<string, string>);
      assert.equal((await chat(service, token)).status, 200);
      assert.deepEqual(service.calls.openRouter.at(-1)!.body.provider, expected, JSON.stringify(vars));
    }
    const invalid: Array<Record<string, string>> = [{ OPENROUTER_PROVIDER_ORDER: "not a slug" }, { OPENROUTER_QUANTIZATIONS: "fp8,fp5" }, { OPENROUTER_DATA_COLLECTION: "maybe" }];
    for (const vars of invalid) {
      const broken = await createService(vars);
      const response = await broken.request("POST", "/v1/device/code", { body: {} });
      const body = (await response.json()) as { error?: { code?: string; message?: string } };
      assert.equal(body.error?.code, "misconfigured", JSON.stringify(vars));
      assert.equal(body.error?.message, "The service isn't configured correctly. Try again later.", JSON.stringify(vars));
      assert.doesNotMatch(JSON.stringify(body), /OPENROUTER_|got "/, "the setting name and expected format stay in the Worker log");
    }
  });

  it("lets the admin change the routing at runtime, and validates it", async () => {
    const { service, token, adminToken } = await member();
    const cookie = await adminCookie(service);
    const set = (body: unknown) => service.request("POST", "/admin/config", { headers: { cookie }, body });
    assert.equal((await set({ openRouterProviderOrder: ["deepinfra"], openRouterQuantizations: ["bf16"], openRouterDataCollection: "allow" })).status, 200);
    await chat(service, token);
    assert.deepEqual(service.calls.openRouter.at(-1)!.body.provider, { order: ["deepinfra"], allow_fallbacks: true, quantizations: ["bf16"], data_collection: "allow" });
    for (const bad of [
      { openRouterProviderOrder: "deepinfra" },
      { openRouterProviderOrder: ["bad slug"] },
      { openRouterQuantizations: ["fp5"] },
      { openRouterQuantizations: "fp8" },
      { openRouterDataCollection: "sometimes" },
    ]) assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
    await set({ openRouterProviderOrder: null, openRouterQuantizations: null, openRouterDataCollection: null });
    await chat(service, token);
    assert.deepEqual(service.calls.openRouter.at(-1)!.body.provider, { sort: "price", allow_fallbacks: true, quantizations: ["fp8", "mxfp8", "fp16", "bf16", "fp32"], data_collection: "deny" }, "cleared overrides go back to env");
  });

  it("leaves cached tokens out when COUNT_CACHED_TOKENS is false", async () => {
    const { service, token } = await member({ COUNT_CACHED_TOKENS: "false" });
    service.setOpenRouter(() => completion(usage(1200, 34, 1000)));
    await chat(service, token);
    assert.equal((await me(service, token)).usedThisWeek, 234);
  });

  it("weights cached tokens by CACHED_TOKEN_WEIGHT, which wins over COUNT_CACHED_TOKENS", async () => {
    for (const [vars, expected] of [
      [{ CACHED_TOKEN_WEIGHT: "1" }, 1234],
      [{ CACHED_TOKEN_WEIGHT: "0.5" }, 734],
      [{ CACHED_TOKEN_WEIGHT: "0.1", COUNT_CACHED_TOKENS: "false" }, 334],
      [{ COUNT_CACHED_TOKENS: "true" }, 254],
    ] as const) {
      const { service, token } = await member(vars);
      service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0.0021)));
      await chat(service, token);
      const allowance = await me(service, token);
      assert.equal(allowance.usedThisWeek, expected, JSON.stringify(vars));
      assert.equal(allowance.spentUsdThisWeek, 0.0021);
    }
  });

  it("lets the admin change the cached-token weight at runtime", async () => {
    const { service, token, adminToken } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000)));
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { cachedTokenWeight: 0.25 } })).status, 200);
    await chat(service, token);
    assert.equal((await me(service, token)).usedThisWeek, 484);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { cachedTokenWeight: 1.5 } })).status, 400);
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { cachedTokenWeight: null } });
    await chat(service, token);
    assert.equal((await me(service, token)).usedThisWeek, 484 + 254);
  });

  it("reads usage from the last chunk of a stream", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() =>
      sse(
        [
          JSON.stringify({ choices: [{ delta: { content: "héllo" } }] }),
          JSON.stringify({ choices: [{ delta: { content: " wörld" } }] }),
          JSON.stringify({ choices: [], usage: usage(900, 50, 800, 0.0005) }),
        ],
        { split: true },
      ),
    );
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await response.text();
    assert.match(text, /héllo/);
    assert.match(text, /\[DONE\]/);
    assert.equal(service.calls.openRouter[0]!.body.stream, true);
    assert.equal((await me(service, token)).usedThisWeek, 100 + 50 + 16);
  });

  it("charges a stream without usage a realistic prompt and the output it streamed, not the reservation", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => sse([JSON.stringify({ choices: [{ delta: { content: "hi" } }] })]));
    const response = await chat(service, token, { stream: true, max_tokens: 1000 });
    await response.text();
    const forwarded = service.calls.openRouter[0]!.body;
    const bodyBytes = new TextEncoder().encode(JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hello" }], stream: true, max_tokens: 1000 })).length;
    assert.equal(forwarded.max_tokens, 1000);
    // The prompt at ~4 bytes a token (not the reservation's 2), fully fresh (the cache split is
    // unknown), plus the one token streamed.
    const estimate = estimatedUsage(Math.ceil(bodyBytes / 2), 1, 0)!;
    assert.equal(estimate.promptTokens, Math.ceil(Math.ceil(bodyBytes / 2) / 2));
    assert.equal((await me(service, token)).usedThisWeek, chargedTokens(estimate, 0.02));
  });

  it("settles a stream the client abandons", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => sse([JSON.stringify({ choices: [{ delta: { content: "hi" } }] })]));
    const body = { model: MODEL, messages: [{ role: "user", content: "hello" }], stream: true, max_tokens: 300 };
    const response = await chat(service, token, body);
    await response.body!.cancel();
    const allowance = await me(service, token);
    const bodyBytes = new TextEncoder().encode(JSON.stringify(body)).length;
    const promptTokens = realisticPromptTokens(Math.ceil(bodyBytes / 2));
    assert.equal(allowance.usedThisWeek, promptTokens, "the provider read the prompt before the client hung up");
    const held = await service.account(100).allowance(service.clock.now, { weeklyTokens: 50_000_000, weeklyUsd: undefined }, "deepseek");
    assert.equal(held.pools.deepseek.reserved, 0, "nothing left reserved");
  });

  it("clamps max_tokens so a request can't overshoot, then refuses with quota_exceeded", async () => {
    // GPT-6 Luna: DeepSeek has no token cap to clamp to.
    const { service, token, adminToken } = await member({ OPENAI_API_KEY: "sk-openai-test" });
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { tokensPerWeek: 5000 } });
    service.setOpenAI(() => openaiResponse(responsesUsage(40, 10)));
    await lunaChat(service, token, { max_tokens: 100_000 });
    const firstMax = service.calls.openai[0]!.body.max_output_tokens as number;
    assert.ok(firstMax <= 5000 && firstMax > 0);

    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { usedThisWeek: 4900 } });
    // DeepSeek's week used up too: the existing quota_exceeded applies (see gpt_limit for the other case).
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { deepseekSpentUsdThisWeek: 1000 } });
    const refused = await lunaChat(service, token);
    assert.equal(refused.status, 402);
    const body = (await refused.json()) as { error: { code: string; resetsAt: string; reason: string } };
    assert.equal(body.error.code, "quota_exceeded");
    assert.equal(body.error.reason, "tokens");
    assert.equal(body.error.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.equal(refused.headers.get("x-dl-tokens-remaining"), "100");
    assert.equal(service.calls.openai.length, 1, "nothing was forwarded");
  });

  it("holds concurrent reservations against the same allowance", async () => {
    const { service, token, adminToken } = await member({ OPENAI_API_KEY: "sk-openai-test" });
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { tokensPerWeek: 2000 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    service.setOpenAI(async () => {
      await gate;
      return openaiResponse(responsesUsage(10, 10));
    });
    const first = lunaChat(service, token, { max_tokens: 1900 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await lunaChat(service, token, { max_tokens: 1900 });
    assert.equal(second.status, 402, "the first request's reservation is still held");
    release();
    assert.equal((await first).status, 200);
    assert.equal((await lunaMe(service, token)).usedThisWeek, 20);
  });

  it("ends a person's week at the spending cap too", async () => {
    const { service, token } = await member({ DEEPSEEK_WEEKLY_USD_CAP: "0.01" });
    service.setOpenRouter(() => completion(usage(245_000, 100, 30_000, 0.012)));
    assert.equal((await chat(service, token)).status, 200);
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
    const body = (await refused.json()) as { error: { code: string; reason: string } };
    assert.equal(body.error.code, "quota_exceeded");
    assert.equal(body.error.reason, "spend");
    const after = await me(service, token);
    assert.ok(after.spentUsdThisWeek >= (after.usdPerWeek ?? Infinity));
  });

  it("resets the allowance on Monday 00:00 UTC", async () => {
    const { service, token, adminToken } = await member();
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { usedThisWeek: 50_000_000, spentUsdThisWeek: 1000, deepseekSpentUsdThisWeek: 1000 } });
    assert.equal(await errorCode(await chat(service, token)), "quota_exceeded");
    service.clock.now = Date.parse("2026-11-08T23:59:59.000Z");
    const refreshed = (await (await service.request("POST", "/v1/token/refresh", { body: { refresh_token: (await service.signIn({ id: 100, login: "alice" })).refresh_token } })).json()) as { access_token: string };
    assert.equal(await errorCode(await chat(service, refreshed.access_token)), "quota_exceeded");
    service.clock.now = Date.parse("2026-11-09T00:00:00.000Z");
    const response = await chat(service, refreshed.access_token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-quota-resets-at"), "2026-11-16T00:00:00.000Z");
  });

  it("refuses other models", async () => {
    const { service, token } = await member();
    for (const model of ["deepseek/deepseek-v4.1-flash", "openai/gpt-5", undefined]) {
      const response = await chat(service, token, { model });
      assert.equal(response.status, 400);
      assert.equal(await errorCode(response), "model_not_allowed");
      assert.ok(response.headers.get("x-dl-tokens-remaining"));
    }
    assert.equal(service.calls.openRouter.length, 0);
  });

  it("names only the models this person can use when refusing one", async () => {
    const { service, token } = await member();
    const listed = ((await (await service.request("GET", "/v1/models", { token })).json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
    const error = ((await (await chat(service, token, { model: "openai/gpt-5" })).json()) as { error: { message: string; allowed: string[] } }).error;
    assert.deepEqual(error.allowed, listed);
    assert.equal(error.message, `This key serves ${listed.join(", ")} only, and it can't serve "openai/gpt-5". Your client is pointed at dl: start it without dl, or pick a model dl serves.`);
  });

  it("names the asked model and the way out when refusing it", async () => {
    const { service, token } = await member();
    const listed = ((await (await service.request("GET", "/v1/models", { token })).json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
    const response = await chat(service, token, { model: "gpt-6.2-astra" });
    assert.equal(response.status, 400);
    const error = ((await response.json()) as { error: { code: string; message: string } }).error;
    assert.equal(error.code, "model_not_allowed");
    assert.equal(
      error.message,
      `This key serves ${listed.join(", ")} only, and it can't serve "gpt-6.2-astra". Your client is pointed at dl: start it without dl, or pick a model dl serves.`,
    );
  });

  it("caps and cleans a hostile model id in the refusal", async () => {
    const { service, token } = await member();
    const hostile = `evil\u0000\u0007\n\r\t ${"x".repeat(300)}`;
    const response = await chat(service, token, { model: hostile });
    assert.equal(response.status, 400);
    const error = ((await response.json()) as { error: { code: string; message: string } }).error;
    assert.equal(error.code, "model_not_allowed");
    assert.doesNotMatch(error.message, /[\u0000-\u001f\u007f]/);
    const quoted = /"([^"]*)"/.exec(error.message);
    assert.ok(quoted, error.message);
    assert.ok(quoted[1]!.length <= 64, `the quoted id is ${quoted[1]!.length} characters`);
  });

  it("rate-limits each person to 60 requests a minute", async () => {
    // 60 requests without Autopilot's session events would hit dl_only first (dl-only.test.ts).
    const { service, token } = await member({ DL_ONLY: "false" });
    for (let index = 0; index < 60; index++) assert.equal((await chat(service, token)).status, 200);
    const limited = await chat(service, token);
    assert.equal(limited.status, 429);
    const body = (await limited.json()) as { error: { code: string; retryAfter: number } };
    assert.equal(body.error.code, "rate_limited");
    assert.ok(body.error.retryAfter >= 1);
    assert.equal(limited.headers.get("retry-after"), String(body.error.retryAfter));
    service.clock.now += 2000;
    assert.equal((await chat(service, token)).status, 200);
  });

  it("answers 401 invalid_token without a valid token", async () => {
    const { service } = await member();
    const response = await chat(service, "nope");
    assert.equal(response.status, 401);
    assert.equal(await errorCode(response), "invalid_token");
  });

  it("does not charge for an upstream error", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => Response.json({ error: { code: 500, message: "boom" } }, { status: 500 }));
    const response = await chat(service, token);
    assert.equal(response.status, 502);
    assert.equal(await errorCode(response), "upstream_error");
    assert.equal((await me(service, token)).usedThisWeek, 0);
  });

  it("never echoes a provider's 4xx message: dl's own words and a sanitised reason", async () => {
    const { service, token } = await member();
    const leaked = "Invalid schema for function 'read_secrets': SECRET-PROMPT-TEXT in messages[3] (org org-internal-123)";
    service.setOpenRouter(() => Response.json({ error: { code: "invalid_request_error", message: leaked } }, { status: 400 }));
    const response = await chat(service, token);
    assert.equal(response.status, 400);
    const text = await response.text();
    assert.doesNotMatch(text, /SECRET-PROMPT-TEXT|read_secrets|org-internal/);
    const error = (JSON.parse(text) as { error: Record<string, unknown> }).error;
    assert.equal(error.code, "upstream_error");
    assert.equal(error.upstreamStatus, 400);
    assert.equal(error.upstreamReason, "invalid_request_error");
    assert.match(String(error.message), /^The model provider refused the request's tools/);
  });

  it("charges reservations whose request never came back nothing", async () => {
    const { service, token } = await member();
    const person = service.account(100);
    const reserved = await person.reserve({ pool: "deepseek", model: MODEL, promptEstimate: 100, requestedMaxTokens: 400, limits: { weeklyTokens: 50_000_000, weeklyUsd: 5 }, now: service.clock.now });
    assert.equal(reserved.ok, true);
    assert.equal(await person.sweep(service.clock.now + 31 * 60_000), 1);
    // Nothing reached the person (before: the prompt estimate, 100; earlier still the whole reservation).
    assert.equal((await me(service, token)).usedThisWeek, 0);
    const spend = await service.directory().spend(service.clock.now);
    assert.equal(spend.requests, 1);
    assert.equal(spend.spentUsd, 0, "an abandoned request is never OpenRouter cash");
  });
});

describe("kill switch and global caps", () => {
  it("pauses inference from env", async () => {
    const { service, token } = await member();
    service.env.PAUSED = "true";
    const response = await chat(service, token);
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), "service_paused");
  });

  it("pauses and unpauses from the admin API", async () => {
    const { service, token, adminToken } = await member();
    assert.equal((await service.request("POST", "/admin/pause", { headers: { cookie: await adminCookie(service) } })).status, 200);
    assert.equal(await errorCode(await chat(service, token)), "service_paused");
    const admin = await chat(service, adminToken);
    assert.equal(admin.status, 503);
    const pausedBody = (await admin.json()) as { error: { code: string; message: string } };
    assert.equal(pausedBody.error.code, "service_paused", "the kill switch stops admins too");
    assert.equal(pausedBody.error.message, "dl is paused for everyone right now; your own key still works. Try again later.");
    assert.doesNotMatch(pausedBody.error.message, /free tier|free tokens/i);
    await service.request("POST", "/admin/unpause", { headers: { cookie: await adminCookie(service) } });
    assert.equal((await chat(service, token)).status, 200);
  });

  it("stops at the global weekly cap, not counting admins", async () => {
    const { service, token, adminToken } = await member({ GLOBAL_WEEKLY_USD_CAP: "0.05" });
    service.setOpenRouter(() => completion(usage(1000, 10, 0, 0.03)));
    // ENG-1180: gate() memoises its spend rollup for 2 s (GATE_MEMO_TTL_MS), so advance the clock
    // past that window after each spend for the next gate() to see it (Ash, 30 Dec: 2 s drift ok).
    const tick = () => { service.clock.now += 2_000; };
    for (let index = 0; index < 3; index++) { assert.equal((await chat(service, adminToken)).status, 200, "admin spend is tracked apart"); tick(); }
    assert.equal((await chat(service, token)).status, 200);
    tick();
    assert.equal((await chat(service, token)).status, 200);
    tick();
    const stopped = await chat(service, token);
    assert.equal(stopped.status, 503);
    const body = (await stopped.json()) as { error: { code: string; reason: string; resetsAt: string; message: string; pausedForEveryone: boolean } };
    assert.equal(body.error.code, "global_weekly_budget_reached");
    assert.equal(body.error.reason, "weekly_budget");
    assert.equal(body.error.pausedForEveryone, true);
    assert.equal(body.error.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.equal(body.error.message, "Free tokens are paused for everyone until 2026-11-09T00:00:00.000Z: this week's free budget is used up. Your own key still works.");
    assert.equal(stopped.headers.get("retry-after"), String((Date.parse("2026-11-09T00:00:00.000Z") - service.clock.now) / 1000));
    assert.equal((await chat(service, adminToken)).status, 200, "admins aren't stopped by the global caps");

    const spend = (await (await service.request("GET", "/admin/spend", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, number>;
    assert.equal(spend.spentUsd, 0.06);
    assert.equal(spend.adminSpentUsd, 0.12);

    service.clock.now = Date.parse("2026-11-09T00:00:00.000Z");
    assert.equal((await chat(service, (await service.signIn({ id: 100, login: "alice" })).access_token)).status, 200, "a new week, a new budget");
  });

  it("ends the free tier at the total cap", async () => {
    const { service, token } = await member({ GLOBAL_TOTAL_USD_CAP: "0.05", GLOBAL_WEEKLY_USD_CAP: "none" });
    service.setOpenRouter(() => completion(usage(1000, 10, 0, 0.03)));
    await chat(service, token);
    await chat(service, token);
    service.clock.now = Date.parse("2026-11-20T00:00:00.000Z");
    const fresh = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const ended = await chat(service, fresh);
    assert.equal(ended.status, 503);
    const body = (await ended.json()) as { error: { code: string; reason: string; message: string; resetsAt: string | null; pausedForEveryone: boolean } };
    assert.equal(body.error.code, "global_total_budget_reached");
    assert.equal(body.error.reason, "total_budget");
    assert.equal(body.error.resetsAt, null);
    assert.equal(body.error.pausedForEveryone, true);
    assert.match(body.error.message, /^Free tokens are paused for everyone: .*total budget is used up\. Your own key still works\.$/);
  });
});

describe("upstream availability", () => {
  it("keeps plan-neutral wording in the no-upstream 503 an admin key receives", async () => {
    const { service, adminToken } = await member({ OPENROUTER_API_KEY: "", LUMINAL_API_KEY: "" });
    const refused = await chat(service, adminToken);
    assert.equal(refused.status, 503);
    const body = (await refused.json()) as { error: { code: string; message: string; reason: string } };
    assert.equal(body.error.code, "upstream_unavailable");
    assert.equal(body.error.reason, "no_upstream");
    assert.equal(body.error.message, "This model is temporarily unavailable. Try again in a moment.");
    assert.equal(refused.headers.get("retry-after"), "30");
    assert.doesNotMatch(JSON.stringify(body), /free tier|free tokens|limit|credit|paused|billing/i);
  });
});
