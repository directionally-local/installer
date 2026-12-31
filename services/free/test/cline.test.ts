import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adminCookie } from "./admin-web.js";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { harnessKeyExpiredMessage, harnessNotAllowedMessage, forHarness, gptLimitMessage } from "../src/messages.js";
import { requestClient } from "../src/refusals.js";
import { toolName } from "../src/tool-keys.js";

/**
 * Cline through `dl cline` (ENG-1051): a harness key for "cline" on the OpenAI-compatible chat
 * completions endpoint, on the share for other agents, with Cline's words in refusals and its
 * own client in the refusal counts.
 */

const BOTH = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test" };

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", ...BOTH, ...vars });
  const tokens = await service.signIn({ id: 100, login: "alice" });
  return { service, token: tokens.access_token };
}

async function mint(service: Service, token: string, harness = "cline"): Promise<{ id: string; key: string; harness: string; otherHarnessShare: number }> {
  const response = await service.request("POST", "/v1/harness-keys", { token, body: { harness } });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()) as never;
}

const chat = (service: Service, key: string, body: Record<string, unknown> = {}, headers: Record<string, string> = { "x-dl-harness": "cline", "x-session-id": "dl-cline-abc" }) =>
  service.request("POST", "/v1/chat/completions", { token: key, headers, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

async function apiError(response: Response): Promise<{ code: string; message: string }> {
  return ((await response.json()) as { error: { code: string; message: string } }).error;
}

const requestRows = (service: Service) =>
  service.directory().ctx.storage.sql.exec("SELECT harness, model, session_key FROM requests WHERE github_id = 100 ORDER BY id").toArray().map((row: object) => ({ ...row }));

describe("Cline harness keys (ENG-1051)", () => {
  it('are minted for "cline" with the whole allowance by default', async () => {
    const { service, token } = await world();
    const minted = await mint(service, token);
    assert.equal(minted.harness, "cline");
    assert.match(minted.key, /^dlh_100_/);
    assert.equal(minted.otherHarnessShare, 1);
  });

  it("serve DeepSeek on chat completions and list the models, recorded as Cline's", async () => {
    const { service, token } = await world();
    const { key } = await mint(service, token);
    const answer = await chat(service, key);
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(service.calls.luminal.length, 1, "DeepSeek on Luminal");
    assert.deepEqual(requestRows(service), [{ harness: "cline", model: MODEL, session_key: "dl-cline-abc" }]);
    const listed = await service.request("GET", "/v1/models", { token: key });
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as { data: Array<{ id: string }> };
    assert.ok(body.data.some((model) => model.id === MODEL));
  });

  it('say Cline\'s words when they expire and when the kill switch is off, counted under client cline', async () => {
    const { service, token } = await world();
    const { id, key } = await mint(service, token);
    const second = await mint(service, token);
    assert.equal((await service.request("DELETE", `/v1/harness-keys/${id}`, { token: key })).status, 200);
    const expired = await chat(service, key);
    assert.equal(expired.status, 401);
    assert.equal((await apiError(expired)).message, "This dl cline session's key has expired. Quit Cline and run dl cline again.");

    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { allowOtherHarnesses: false } })).status, 200);
    const refused = await chat(service, second.key);
    assert.equal(refused.status, 403);
    const error = await apiError(refused);
    assert.equal(error.code, "harness_not_allowed");
    assert.equal(error.message, "Free tokens in Cline are switched off for now. Free tokens still work in dl (Autopilot), and Cline works with your own Cline account or provider key.");
    const mintRefused = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "cline" } });
    assert.equal(mintRefused.status, 403);
    const metrics = (await (await service.request("GET", "/admin/metrics", { headers: { cookie: await adminCookie(service) } })).json()) as { refusals: Array<{ reason: string; client: string; count: number }> };
    assert.equal(metrics.refusals.find((row) => row.reason === "harness_not_allowed" && row.client === "cline")?.count, 2);
  });

  it("gets otherHarnessShare of the week, in Cline's words, when it is set below 1", async () => {
    const { service, token } = await world({ DEEPSEEK_WEEKLY_USD_CAP: "1", OTHER_HARNESS_SHARE: "0.5" });
    const { key } = await mint(service, token);
    service.setLuminal(() => completion(luminalUsage(10_000_000, 0)));
    assert.equal((await chat(service, key)).status, 200);
    assert.equal((await chat(service, key)).status, 200);
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const error = await apiError(refused);
    assert.equal(error.code, "harness_limit");
    assert.match(error.message, /^Cline through dl gets half of your free allowance, and that part is used up\./);
  });

  it("words the dl-only and model refusals for dl cline", () => {
    assert.equal(requestClient("cline", "dl_only"), "cline");
    assert.equal(harnessKeyExpiredMessage("cline"), "This dl cline session's key has expired. Quit Cline and run dl cline again.");
    assert.equal(harnessNotAllowedMessage("cline"), "Free tokens in Cline are switched off for now. Free tokens still work in dl (Autopilot), and Cline works with your own Cline account or provider key.");
    assert.equal(forHarness(gptLimitMessage("free"), "cline"), "You've used this week's GPT-6 allowance. DeepSeek V4.1 Flash 1214 still has free usage this week: pick it in /model, or get dl Pro: run dl and type /upgrade.");
  });

  it("names Cline's requests by dl's x-dl-harness header, and by its User-Agent without one", () => {
    assert.equal(toolName(new Headers({ "x-dl-harness": "cline" })), "cline");
    assert.equal(toolName(new Headers({ "user-agent": "cline-cli/3.0.77" })), "cline");
  });
});
