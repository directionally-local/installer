import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { firstChoiceFor, firstChoiceUpstreams, providerSettings } from "../src/providers.js";
import { adminCookie } from "./admin-web.js";

/**
 * Relace (providers.ts, kind "registry", ENG-819): the third first-choice upstream of DeepSeek
 * V4.1 Flash, after Open Relay and DeepInfra and before Luminal. Off until the owner turns it on,
 * lists its model and sets its `firstChoicePercent` (nobody is sent to it first until a share is
 * set). Its credit defaults to $0.
 */

const KEY = "rl_test_dummy";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** Relace on, listing DeepSeek, with credit and a weekly budget. */
const READY = {
  RELACE_API_KEY: KEY,
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "1000",
  RELACE_WEEKLY_CREDIT_USD: "1000",
};
/** Relace on, listing DeepSeek, first for everyone. */
const FIRST = { ...READY, RELACE_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };
const OPENRELAY_ON = { OPENRELAY_API_KEY: "or_test_dummy", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };
const DEEPINFRA_ON = { DEEPINFRA_API_KEY: "di_test_dummy", DEEPINFRA_STATUS: "on", DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.19.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "lum_test_dummy", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

/** ENG-385: a share above the 10% canary routes as written only with an explicit force. */
async function forceShares(service: Service, admin: string, shares: Record<string, number>): Promise<void> {
  const set = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { ...shares, force: true } });
  assert.equal(set.status, 200, await set.clone().text());
}

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT model, upstream, status, credit_usd, cost_usd, cached_tokens FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

const rateLimited = () => new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });

describe("Relace: settings", () => {
  it("is paused with $0 of credit by default, every plan, not opt-in, and no models on", () => {
    const defaults = readFreeConfig({ ...BASE_ENV, RELACE_API_KEY: KEY });
    const settings = providerSettings(defaults, "relace");
    assert.equal(settings.status, "paused");
    assert.equal(settings.creditUsd, 0);
    assert.equal(settings.weeklyCreditUsd, 0);
    assert.equal(settings.optIn, false);
    assert.equal(settings.plans, "all");
    assert.deepEqual(settings.models, []);
    assert.equal(defaults.relaceFirstByteTimeoutSeconds, 12);
    assert.equal(defaults.relaceNonStreamTimeoutSeconds, 12);
  });

  it("reads its env names, including the first-byte timeout", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...FIRST, RELACE_CREDIT_USD: "500", RELACE_PERSON_WEEKLY_USD: "none", RELACE_FIRST_BYTE_TIMEOUT_SECONDS: "45", RELACE_NON_STREAM_TIMEOUT_SECONDS: "45" });
    const settings = providerSettings(config, "relace");
    assert.equal(settings.status, "on");
    assert.equal(settings.creditUsd, 500);
    assert.equal(settings.personWeeklyUsd, undefined);
    assert.deepEqual(settings.models, [MODEL]);
    assert.equal(config.relaceApiKey, KEY);
    assert.equal(config.relaceFirstByteTimeoutSeconds, 45);
    assert.equal(config.relaceNonStreamTimeoutSeconds, 45);
  });

  it("is the third first-choice upstream of DeepSeek, after Open Relay and DeepInfra and before Luminal", () => {
    assert.deepEqual(
      upstreamsOf(modelById(MODEL)!).map((upstream) => upstream.provider),
      ["fireworks", "openrelay", "deepinfra", "relace", "autoloops", "inferact", "luminal", "openrouter"],
    );
    const firstChoice = modelById(MODEL)!.firstChoice!.map((upstream) => upstream.provider);
    assert.ok(firstChoice.indexOf("relace") > firstChoice.indexOf("deepinfra"));
  });

  it("stays out of the chain while it is paused, or its credit is used", () => {
    const paused = readFreeConfig({ ...BASE_ENV, ...FIRST, RELACE_STATUS: "paused" });
    assert.deepEqual(firstChoiceUpstreams(paused, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), []);
    const on = readFreeConfig({ ...BASE_ENV, ...FIRST });
    assert.deepEqual(firstChoiceUpstreams(on, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), ["relace"]);
    assert.deepEqual(firstChoiceUpstreams(on, modelById(MODEL)!, { usedUsd: { relace: 1000 }, weekUsd: {} }), []);
    assert.deepEqual(firstChoiceUpstreams(on, modelById(MODEL)!, { usedUsd: {}, weekUsd: { relace: 1000 } }), []);
  });

  it("is ready to serve while on, but nobody is sent to it first until a share is set", async () => {
    const noShare = readFreeConfig({ ...BASE_ENV, ...READY });
    assert.deepEqual(firstChoiceUpstreams(noShare, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), ["relace"]);
    assert.equal(firstChoiceFor(noShare, modelById(MODEL)!, "relace", 100), false);
    const { service, token } = await member(READY);
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.relace.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });
});

describe("Relace: routing", () => {
  it("is not called while paused: DeepSeek stays on Luminal", async () => {
    const { service, token } = await member({ ...FIRST, RELACE_STATUS: "paused" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.relace.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("is skipped when out of credit: DeepSeek stays on Luminal", async () => {
    const { service, token, admin } = await member({ ...FIRST, RELACE_CREDIT_USD: "0" });
    await forceShares(service, admin, { "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100 });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.relace.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("serves third: Open Relay fails, DeepInfra fails, Relace serves under its wire id, its credit charged at its list prices", async () => {
    const { service, token, admin } = await member({ ...OPENRELAY_ON, ...DEEPINFRA_ON, ...FIRST });
    // ENG-385: all three 100% shares are above the canary, so force them to route as written.
    await forceShares(service, admin, {
      "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100,
      "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100,
      "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100,
    });
    service.setOpenRelay(() => rateLimited());
    service.setDeepInfra(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.relace.length, 1);
    assert.equal(service.calls.relace[0]!.body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
    assert.equal(typeof service.calls.relace[0]!.body.max_completion_tokens, "number");
    assert.equal(service.calls.relace[0]!.headers.authorization, `Bearer ${KEY}`);
    const attempts = rows(service);
    assert.deepEqual(attempts.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_busy"], ["deepinfra", "upstream_busy"], ["relace", "ok"]]);
    const row = attempts[2]!;
    // 100 fresh, 10 out at Relace's list credit prices (0.075 in / 0.30 out per Mtok).
    assert.ok(Math.abs(row.credit_usd - (100 * 0.075 + 10 * 0.30) / 1e6) < 1e-12);
  });

  it("stores Relace's x-relace-request-id", async () => {
    const { service, token, admin } = await member(FIRST);
    await forceShares(service, admin, { "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100 });
    service.setRelace(() => Response.json({ id: "rl-1", object: "chat.completion", model: "deepseek-ai/DeepSeek-V4.1-Flash-1214", choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) }, { headers: { "x-relace-request-id": "rl-req-1", "x-request-id": "ignored" } }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    const row = db(service).prepare("SELECT upstream, upstream_id, upstream_status FROM requests").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { upstream: "relace", upstream_id: "rl-req-1", upstream_status: 200 });
  });

  it("is switched on and given a share through /admin/config", async () => {
    const { service, token, admin } = await member({ RELACE_API_KEY: KEY, RELACE_CREDIT_USD: "1000", RELACE_WEEKLY_CREDIT_USD: "1000" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.relace.length, 0);
    const set = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "providerStatus.relace": "on", "providerModels.relace": [MODEL], "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100, force: true } });
    assert.equal(set.status, 200, await set.clone().text());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.relace.length, 1);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal", "relace"]);
  });

  it("a 400 refusal from Relace goes on to Luminal (ENG-978)", async () => {
    const { service, token, admin } = await member(FIRST);
    await forceShares(service, admin, { "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 100 });
    service.setRelace(() => Response.json({ error: { message: "invalid request", type: "invalid_request_error", code: "invalid_request_error" } }, { status: 400 }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.relace.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    const attempts = rows(service);
    assert.deepEqual(attempts.map((row) => [row.upstream, row.status]), [["relace", "upstream_error"], ["luminal", "ok"]]);
    assert.equal(attempts[0]!.credit_usd, 0);
    assert.equal(attempts[0]!.cost_usd, 0);
  });
});
