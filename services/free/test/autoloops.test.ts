import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { providerModels, providerSettings } from "../src/providers.js";
import { adminCookie } from "./admin-web.js";

/**
 * Autoloops (providers.ts, kind "registry"): registered but no longer an upstream of DeepSeek
 * (ENG-785). Its settings stay so saved config keeps validating, but providerModels("autoloops")
 * is empty and no DeepSeek request may go to it even when AUTOLOOPS_* env is set.
 */

const KEY = "al_test_secret";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** Autoloops on and listing DeepSeek, with credit and a 100% first-choice share: still never used. */
const ENABLED = {
  AUTOLOOPS_API_KEY: KEY,
  AUTOLOOPS_STATUS: "on",
  AUTOLOOPS_MODELS: MODEL,
  AUTOLOOPS_CREDIT_USD: "1000",
  AUTOLOOPS_WEEKLY_CREDIT_USD: "1000",
  AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};

let ips = 0;
const ip = () => `10.18.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "luminal_test_dummy", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT model, upstream, status, credit_usd, cost_usd, cached_tokens FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

const rateLimited = () => new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });

describe("Autoloops: settings", () => {
  it("is paused with no credit by default, every plan, not opt-in, and no models on", () => {
    const defaults = readFreeConfig({ ...BASE_ENV, AUTOLOOPS_API_KEY: KEY });
    const settings = providerSettings(defaults, "autoloops");
    assert.equal(settings.status, "paused");
    assert.equal(settings.creditUsd, 0);
    assert.equal(settings.weeklyCreditUsd, 0);
    assert.equal(settings.optIn, false);
    assert.equal(settings.plans, "all");
    assert.deepEqual(settings.models, []);
  });

  it("reads its env names", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, AUTOLOOPS_CREDIT_USD: "500", AUTOLOOPS_PERSON_WEEKLY_USD: "none" });
    const settings = providerSettings(config, "autoloops");
    assert.equal(settings.status, "on");
    assert.equal(settings.creditUsd, 500);
    assert.equal(settings.personWeeklyUsd, undefined);
    assert.equal(config.autoloopsApiKey, KEY);
  });

  it("serves no models at all, even when its env lists DeepSeek", () => {
    assert.deepEqual(providerModels("autoloops"), []);
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    // The env list is still read into the setting, but no model is served by Autoloops.
    assert.deepEqual(providerSettings(config, "autoloops").models, [MODEL]);
    assert.deepEqual(providerModels("autoloops"), []);
  });

  it("is not an upstream of DeepSeek: fireworks, openrelay, deepinfra, relace, inferact, luminal, openrouter", () => {
    assert.deepEqual(
      upstreamsOf(modelById(MODEL)!).map((upstream) => upstream.provider),
      ["fireworks", "openrelay", "deepinfra", "relace", "inferact", "luminal", "openrouter"],
    );
  });
});

describe("Autoloops: routing", () => {
  it("is not called while paused: DeepSeek stays on Luminal", async () => {
    const { service, token } = await member({ AUTOLOOPS_API_KEY: KEY, AUTOLOOPS_MODELS: MODEL });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("is not called even when enabled, listing DeepSeek and first for everyone", async () => {
    const { service, token } = await member(ENABLED);
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "ok"]]);
  });

  it("does not serve after Luminal fails: the request fails over to Open Relay, never Autoloops", async () => {
    const { service, token } = await member({
      ...ENABLED,
      OPENRELAY_API_KEY: "or_test_secret",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: MODEL,
    });
    service.setLuminal(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.equal(service.calls.openrelay.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "upstream_busy"], ["openrelay", "ok"]]);
  });

  it("does not serve after Luminal fails when no other upstream is ready: the client gets the failure", async () => {
    const { service, token } = await member(ENABLED);
    service.setLuminal(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 503);
    assert.equal(service.calls.autoloops.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "upstream_busy"]]);
  });
});
