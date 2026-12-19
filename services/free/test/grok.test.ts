import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { harnessKeyExpiredMessage, harnessNotAllowedMessage, forHarness, gptLimitMessage } from "../src/messages.js";
import { requestClient } from "../src/refusals.js";
import { toolName } from "../src/tool-keys.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * Grok Build through `dl grok`: a harness key for "grok" on the OpenAI-compatible chat
 * completions endpoint (Grok Build's `chat_completions` backend), on the share for other agents,
 * with its own words in refusals, its own client in the refusal counts, and its requests named
 * by dl's `x-dl-harness: grok` header.
 */

const BOTH = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test" };

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", ...BOTH, ...vars });
  const admin = await adminCookie(service);
  const tokens = await service.signIn({ id: 100, login: "alice" });
  return { service, admin, token: tokens.access_token };
}

async function mint(service: Service, token: string, harness = "grok"): Promise<{ id: string; key: string; harness: string; otherHarnessShare: number }> {
  const response = await service.request("POST", "/v1/harness-keys", { token, body: { harness } });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()) as never;
}

/** What Grok Build sends through dl grok: chat completions, dl's session id and harness header. */
const chat = (service: Service, key: string, body: Record<string, unknown> = {}, headers: Record<string, string> = { "x-dl-harness": "grok", "x-session-id": "dl-grok-abc" }) =>
  service.request("POST", "/v1/chat/completions", { token: key, headers, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

async function apiError(response: Response): Promise<{ code: string; message: string }> {
  return ((await response.json()) as { error: { code: string; message: string } }).error;
}

const requestRows = (service: Service) =>
  service.directory().ctx.storage.sql.exec("SELECT harness, model, session_key FROM requests WHERE github_id = 100 ORDER BY id").toArray().map((row: object) => ({ ...row }));

describe("Grok Build harness keys", () => {
  it("are minted for \"grok\" with the whole allowance by default", async () => {
    const { service, token } = await world();
    const minted = await mint(service, token);
    assert.equal(minted.harness, "grok");
    assert.match(minted.key, /^dlh_100_/);
    assert.equal(minted.otherHarnessShare, 1);
  });

  it("serve DeepSeek on chat completions and list the models, recorded as Grok Build's", async () => {
    const { service, token } = await world();
    const { key } = await mint(service, token);
    const answer = await chat(service, key);
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(service.calls.luminal.length, 1, "DeepSeek on Luminal");
    assert.deepEqual(requestRows(service), [{ harness: "grok", model: MODEL, session_key: "dl-grok-abc" }]);
    const listed = await service.request("GET", "/v1/models", { token: key });
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as { data: Array<{ id: string }> };
    assert.ok(body.data.some((model) => model.id === MODEL));
  });

  it("work nowhere else: not on the Responses or Anthropic endpoints, /v1/me or the keys", async () => {
    const { service, token } = await world();
    const { key } = await mint(service, token);
    assert.equal((await service.request("POST", "/v1/responses", { token: key, body: { model: MODEL, input: "x" } })).status, 401);
    assert.equal((await service.request("POST", "/anthropic/v1/messages", { token: key, body: { model: "x", max_tokens: 10, messages: [{ role: "user", content: "x" }] } })).status, 401);
    assert.equal((await service.request("GET", "/v1/me", { token: key })).status, 401);
    assert.equal((await service.request("POST", "/v1/harness-keys", { token: key, body: { harness: "grok" } })).status, 401);
  });

  it("say Grok Build's words when they expire and when the kill switch is off, counted under client grok", async () => {
    const { service, admin, token } = await world();
    const { id, key } = await mint(service, token);
    const second = await mint(service, token);
    assert.equal((await service.request("DELETE", `/v1/harness-keys/${id}`, { token: key })).status, 200);
    const expired = await chat(service, key);
    assert.equal(expired.status, 401);
    assert.equal((await apiError(expired)).message, "This dl grok session's key has expired. Quit Grok Build and run dl grok again.");

    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { allowOtherHarnesses: false } })).status, 200);
    const refused = await chat(service, second.key);
    assert.equal(refused.status, 403);
    const error = await apiError(refused);
    assert.equal(error.code, "harness_not_allowed");
    assert.equal(error.message, "Free tokens in Grok Build are switched off for now. Free tokens still work in dl (Autopilot), and Grok Build works with your own xAI account.");
    const mintRefused = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "grok" } });
    assert.equal(mintRefused.status, 403);
    const metrics = (await (await service.request("GET", "/admin/metrics", { headers: { cookie: await adminCookie(service) } })).json()) as { refusals: Array<{ reason: string; client: string; count: number }> };
    assert.equal(metrics.refusals.find((row) => row.reason === "harness_not_allowed" && row.client === "grok")?.count, 2);
  });
});

describe("Grok Build's share and refusals", () => {
  it("gets otherHarnessShare of the week, in Grok Build's words, when it is set below 1", async () => {
    const { service, token } = await world({ DEEPSEEK_WEEKLY_USD_CAP: "1", OTHER_HARNESS_SHARE: "0.5" });
    const { key } = await mint(service, token);
    // 10M uncached prompt tokens at $0.035/M: $0.35 a request.
    service.setLuminal(() => completion(luminalUsage(10_000_000, 0)));
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 200);
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const error = await apiError(refused);
    assert.equal(error.code, "harness_limit");
    assert.match(error.message, /^Grok Build through dl gets half of your free allowance, and that part is used up\./);
  });

  it("words the dl-only and model refusals for dl grok", () => {
    assert.equal(requestClient("grok", "dl_only"), "grok");
    assert.equal(harnessKeyExpiredMessage("grok"), "This dl grok session's key has expired. Quit Grok Build and run dl grok again.");
    assert.equal(harnessNotAllowedMessage("grok"), "Free tokens in Grok Build are switched off for now. Free tokens still work in dl (Autopilot), and Grok Build works with your own xAI account.");
    assert.equal(forHarness(gptLimitMessage("free"), "grok"), "You've used this week's GPT-6 allowance. DeepSeek V4.1 Flash 1214 still has free usage this week: pick it in /model, or get dl Pro: run dl and type /upgrade.");
  });

  it("names Grok Build's requests by dl's x-dl-harness header, and by its User-Agent without one", () => {
    assert.equal(toolName(new Headers({ "x-dl-harness": "grok" })), "grok");
    assert.equal(toolName(new Headers({ "user-agent": "xai-grok-pager/0.9.1 (linux)" })), "grok");
  });
});
