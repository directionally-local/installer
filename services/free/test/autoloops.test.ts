import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { providerSettings } from "../src/providers.js";
import { adminCookie } from "./admin-web.js";

/**
 * Autoloops (providers.ts, kind "registry"): the last upstream tried for DeepSeek V4.1 Flash,
 * after Luminal. It is declared last in the model's `firstChoice` with its
 * `firstChoicePercent` at 0, so it is never picked first; it becomes the backup after the usual
 * provider (Luminal). Off until the owner turns it on AND lists the model, so it receives zero
 * traffic by default. Its credit is set in live config.
 */

const KEY = "al_test_secret";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** Autoloops on and listing DeepSeek, but not first (its firstChoicePercent stays 0): Luminal serves, Autoloops is the backup. */
const ENABLED = { AUTOLOOPS_API_KEY: KEY, AUTOLOOPS_STATUS: "on", AUTOLOOPS_MODELS: MODEL, AUTOLOOPS_CREDIT_USD: "1000", AUTOLOOPS_WEEKLY_CREDIT_USD: "1000" };
/** Autoloops first for everyone on DeepSeek, so Luminal is its backup. */
const FIRST = { ...ENABLED, AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.18.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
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
    // Its DeepSeek entry is a firstChoice upstream, so the default filter leaves it out.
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

  it("is the last upstream tried for DeepSeek, after Luminal", () => {
    // Declared last in firstChoice, with firstChoicePercent 0: never the primary, the backup after Luminal.
    assert.deepEqual(
      upstreamsOf(modelById(MODEL)!).map((upstream) => upstream.provider),
      ["fireworks", "openrelay", "deepinfra", "autoloops", "luminal"],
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

  it("is not called while its model list leaves DeepSeek out", async () => {
    const { service, token } = await member({ AUTOLOOPS_API_KEY: KEY, AUTOLOOPS_STATUS: "on" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("serves DeepSeek on Luminal when enabled but not first", async () => {
    const { service, token } = await member(ENABLED);
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "ok"]]);
  });

  it("serves after Luminal fails, under its wire id, with max_tokens and thinking disabled", async () => {
    const { service, token } = await member(ENABLED);
    service.setLuminal(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    const sent = service.calls.autoloops[0]!;
    assert.equal(sent.body.model, "deepseek-v4.1-flash");
    assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
    assert.ok(typeof sent.body.max_tokens === "number");
    assert.deepEqual(sent.body.thinking, { type: "disabled" });
    assert.equal("max_completion_tokens" in sent.body, false);
    assert.equal("reasoning" in sent.body, false);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "upstream_busy"], ["autoloops", "ok"]]);
  });

  it("sends no thinking key when the caller asks for reasoning", async () => {
    const { service, token } = await member(ENABLED);
    service.setLuminal(() => rateLimited());
    assert.equal((await chat(service, token, MODEL, { reasoning_effort: "high" })).status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal("thinking" in service.calls.autoloops[0]!.body, false);
    assert.equal(service.calls.autoloops[0]!.body.reasoning_effort, "high");
  });

  it("treats an empty finish_reason length completion as a failure and falls through", async () => {
    const { service, token } = await member(FIRST);
    service.setAutoloops(() => Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["autoloops", "upstream_empty"], ["luminal", "ok"]]);
    const empty = rows(service)[0]!;
    assert.equal(empty.credit_usd, 0);
    assert.equal(empty.cost_usd, 0);
  });

  it("treats a reasoning-only stream that ends at length as empty and falls through", async () => {
    const { service, token } = await member(FIRST);
    service.setAutoloops(() =>
      sse([
        JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", reasoning: "thinking" } }] }),
        JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "more" }, finish_reason: "length" }] }),
      ]),
    );
    const response = await chat(service, token, MODEL, { stream: true });
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["autoloops", "upstream_empty"], ["luminal", "ok"]]);
  });

  it("charges its credit at its own prices", async () => {
    const { service, token } = await member(ENABLED);
    service.setLuminal(() => rateLimited());
    service.setAutoloops(() => completion(luminalUsage(100, 10, 40)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const row = rows(service).find((entry) => entry.upstream === "autoloops")!;
    assert.equal(row.cached_tokens, 40);
    // 60 fresh, 40 cached, 10 out at Autoloops' credit prices (0.141 / 0.00282 / 0.564 per Mtok).
    assert.ok(Math.abs(row.credit_usd - (60 * 0.141 + 40 * 0.00282 + 10 * 0.564) / 1e6) < 1e-12);
  });
});
