import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { firstChoiceFor, firstChoiceUpstreams, providerSettings } from "../src/providers.js";
import { adminCookie } from "./admin-web.js";
import { GENERIC } from "../src/upstream-errors.js";

/**
 * DeepInfra (providers.ts, kind "registry"): the second first-choice upstream of DeepSeek V4.1
 * Flash and Kimi K3.1 Pro, after Open Relay and before the model's own provider. Off until the
 * owner turns it on AND sets its `firstChoicePercent` (nobody is sent to it first until a share
 * is set). Its credit defaults to the $1,000 of promo credit.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const KEY = "di_test_secret";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** DeepInfra on, first for everyone on DeepSeek and Kimi. */
const FIRST = {
  DEEPINFRA_API_KEY: KEY,
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
  DEEPINFRA_FIRST_CHOICE_PERCENT_KIMI_K3_1_PRO: "100",
};
const OPENRELAY_ON = { OPENRELAY_API_KEY: "or_test_secret", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: `${MODEL},${KIMI}`, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.17.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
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

describe("DeepInfra: settings", () => {
  it("is paused with $1,000 of credit by default, and serves every plan, not opt-in, its models on", () => {
    const defaults = readFreeConfig({ ...BASE_ENV, DEEPINFRA_API_KEY: KEY });
    const settings = providerSettings(defaults, "deepinfra");
    assert.equal(settings.status, "paused");
    assert.equal(settings.creditUsd, 1000);
    assert.equal(settings.weeklyCreditUsd, 25);
    assert.equal(settings.optIn, false);
    assert.equal(settings.plans, "all");
    assert.deepEqual(settings.models, [MODEL, KIMI, "z-ai/glm-5.3-flash", "tencent/hy4.1-flash"]);
  });

  it("reads its env names", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...FIRST, DEEPINFRA_CREDIT_USD: "500", DEEPINFRA_PERSON_WEEKLY_USD: "none" });
    const settings = providerSettings(config, "deepinfra");
    assert.equal(settings.status, "on");
    assert.equal(settings.creditUsd, 500);
    assert.equal(settings.personWeeklyUsd, undefined);
    assert.equal(config.deepinfraApiKey, KEY);
  });

  it("is the second first-choice upstream of DeepSeek and Kimi, after Open Relay", () => {
    assert.deepEqual(
      upstreamsOf(modelById(MODEL)!).map((upstream) => upstream.provider),
      ["fireworks", "openrelay", "deepinfra", "relace", "autoloops", "inferact", "luminal", "openrouter"],
    );
    assert.deepEqual(
      upstreamsOf(modelById(KIMI)!).map((upstream) => upstream.provider),
      ["openrelay", "deepinfra"],
    );
  });

  it("stays out of the chain while it is paused, or its credit is used", () => {
    const paused = readFreeConfig({ ...BASE_ENV, ...FIRST, DEEPINFRA_STATUS: "paused" });
    assert.deepEqual(firstChoiceUpstreams(paused, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), []);
    const on = readFreeConfig({ ...BASE_ENV, ...FIRST });
    assert.deepEqual(firstChoiceUpstreams(on, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), ["deepinfra"]);
    assert.deepEqual(firstChoiceUpstreams(on, modelById(MODEL)!, { usedUsd: { deepinfra: 1000 }, weekUsd: {} }), []);
    assert.deepEqual(firstChoiceUpstreams(on, modelById(MODEL)!, { usedUsd: {}, weekUsd: { deepinfra: 25 } }), []);
  });

  it("is ready to serve while on, but nobody is sent to it first until a share is set", async () => {
    const noShare = readFreeConfig({ ...BASE_ENV, DEEPINFRA_API_KEY: KEY, DEEPINFRA_STATUS: "on" });
    assert.deepEqual(firstChoiceUpstreams(noShare, modelById(MODEL)!, { usedUsd: {}, weekUsd: {} }), ["deepinfra"]);
    assert.equal(firstChoiceFor(noShare, modelById(MODEL)!, "deepinfra", 100), false);
    const { service, token } = await member({ DEEPINFRA_API_KEY: KEY, DEEPINFRA_STATUS: "on" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.deepinfra.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });
});

describe("DeepInfra: routing", () => {
  it("is not called while paused: DeepSeek stays on Luminal", async () => {
    const { service, token } = await member({ DEEPINFRA_API_KEY: KEY, DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.deepinfra.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("serves second: Open Relay fails, DeepInfra serves the same model under its wire id, its credit charged at its list prices", async () => {
    const { service, token, admin } = await member({ ...OPENRELAY_ON, ...FIRST });
    // ENG-385: both 100% shares are above the canary, so force them to route as written.
    await forceShares(service, admin, { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100, "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100 });
    service.setOpenRelay(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.deepinfra[0]!.body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
    assert.equal(service.calls.deepinfra[0]!.headers.authorization, `Bearer ${KEY}`);
    const attempts = rows(service);
    assert.deepEqual(attempts.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_busy"], ["deepinfra", "ok"]]);
    const row = attempts[1]!;
    // 100 fresh, 10 out at DeepInfra's billed rate: the invoice bills 49% of list (0.098 in / 0.294 out per Mtok).
    assert.ok(Math.abs(row!.credit_usd - (100 * 0.098 + 10 * 0.294) / 1e6) < 1e-12);
  });

  it("is second for DeepSeek with no share set: Open Relay -> DeepInfra -> Luminal", async () => {
    const { service, token, admin } = await member({ ...OPENRELAY_ON, DEEPINFRA_API_KEY: KEY, DEEPINFRA_STATUS: "on" });
    // ENG-385: Open Relay's 100% share is above the canary, so force it to route as written.
    await forceShares(service, admin, { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100 });
    service.setOpenRelay(() => rateLimited());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_busy"], ["deepinfra", "ok"]]);
    // Open Relay's 429 carried a 1s Retry-After: past it, Open Relay is tried again, then DeepInfra, then Luminal.
    service.clock.now += 2_000;
    service.setDeepInfra(() => rateLimited());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.deepEqual(rows(service).slice(-3).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_busy"], ["deepinfra", "upstream_busy"], ["luminal", "ok"]]);
  });

  it("third: both Open Relay and DeepInfra fail before any bytes, Luminal serves", async () => {
    const { service, token, admin } = await member({ ...OPENRELAY_ON, ...FIRST });
    // ENG-385: both 100% shares are above the canary, so force them to route as written.
    await forceShares(service, admin, { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100, "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100 });
    service.setOpenRelay(() => rateLimited());
    service.setDeepInfra(() => rateLimited());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_busy"], ["deepinfra", "upstream_busy"], ["luminal", "ok"]]);
  });

  it("is switched on and given a share through /admin/config", async () => {
    const { service, token, admin } = await member({ DEEPINFRA_API_KEY: KEY });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.deepinfra.length, 0);
    const set = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerStatus.deepinfra": "on", "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100, force: true } });
    assert.equal(set.status, 200, await set.clone().text());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal", "deepinfra"]);
  });
});

describe("DeepInfra: 4xx refusals fail over (ENG-978)", () => {
  it("a 400 or 422 from DeepInfra goes on to Luminal, which serves", async () => {
    const { service, token, admin } = await member(FIRST);
    await forceShares(service, admin, { "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100 });
    for (const status of [400, 422]) {
      service.setDeepInfra(() => Response.json({ error: { message: "invalid request", type: "invalid_request_error", code: "invalid_request_error" } }, { status }));
      const response = await chat(service, token, MODEL);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-dl-fallback"), null);
      await response.text();
    }
    assert.equal(service.calls.deepinfra.length, 2);
    assert.equal(service.calls.luminal.length, 2);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [
      ["deepinfra", "upstream_error"],
      ["luminal", "ok"],
      ["deepinfra", "upstream_error"],
      ["luminal", "ok"],
    ]);
  });

  it("all upstreams refuse: the refusal goes back as today, nothing charged, a refusal row per attempt", async () => {
    const { service, token, admin } = await member(FIRST);
    await forceShares(service, admin, { "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100 });
    service.setDeepInfra(() => Response.json({ error: { message: "invalid request", type: "invalid_request_error", code: "invalid_request_error" } }, { status: 400 }));
    service.setLuminal(() => Response.json({ error: { message: "bad schema", type: "invalid_request_error", code: "invalid_request_error" } }, { status: 400 }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 400);
    const error = ((await response.json()) as { error: Record<string, any> }).error;
    assert.equal(error.code, "upstream_error");
    assert.equal(error.message, GENERIC);
    assert.equal(error.upstreamStatus, 400);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status, row.credit_usd, row.cost_usd]), [
      ["deepinfra", "upstream_error", 0, 0],
      ["luminal", "upstream_error", 0, 0],
    ]);
    const refusals = db(service).prepare("SELECT upstream, model, status, reason, n FROM provider_refusals_daily ORDER BY upstream").all() as Array<Record<string, any>>;
    assert.deepEqual(refusals.map((row) => [row.upstream, row.model, row.status, row.reason, row.n]), [
      ["deepinfra", MODEL, 400, "invalid_request_error", 1],
      ["luminal", MODEL, 400, "invalid_request_error", 1],
    ]);
  });
});
