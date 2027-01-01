import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, servedRecently, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { firstChoiceFor, firstChoiceUpstreams, providerAllowlist, providerAllows, providerModels, providerSettings } from "../src/providers.js";
import { probeRequest, probeTargets } from "../src/probes.js";
import { adminCookie } from "./admin-web.js";

/**
 * Autoloops (providers.ts, kind "registry", ENG-1152; was the internal-only pilot of ENG-1089): a
 * hidden first-choice upstream of Standard DeepSeek, before Inferact, reached like the other
 * first-choice upstreams through its `firstChoicePercent` share and the tiered `tierPriority`
 * lists, after its nonempty-list pilot gate. Clearing the list opens eligibility to everyone.
 * It is never in a public provider list.
 */

const KEY = "al_test_secret";
const WIRE_MODEL = "deepseek-v4.1-flash";
const BASE_ENV = { OPENROUTER_API_KEY: "sk_test_dummy", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** Autoloops on, listing DeepSeek, with credit and a 100% first-choice share. */
const ENABLED = {
  AUTOLOOPS_API_KEY: KEY,
  AUTOLOOPS_STATUS: "on",
  AUTOLOOPS_MODELS: MODEL,
  AUTOLOOPS_CREDIT_USD: "1000",
  AUTOLOOPS_WEEKLY_CREDIT_USD: "1000",
  AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};
const spend = { usedUsd: {}, weekUsd: {} };

let ips = 0;
const ip = () => `10.18.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy", ...vars });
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
  it("is paused with no credit by default, every plan, not opt-in, no models on, and an empty allowlist", () => {
    const defaults = readFreeConfig({ ...BASE_ENV, AUTOLOOPS_API_KEY: KEY });
    const settings = providerSettings(defaults, "autoloops");
    assert.equal(settings.status, "paused");
    assert.equal(settings.creditUsd, 0);
    assert.equal(settings.weeklyCreditUsd, 0);
    assert.equal(settings.optIn, false);
    assert.equal(settings.plans, "all");
    assert.deepEqual(settings.models, []);
    assert.deepEqual(providerAllowlist(defaults, "autoloops"), []);
  });

  it("reads its env names and retains a nonempty allowlist as the pilot gate", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, AUTOLOOPS_CREDIT_USD: "500", AUTOLOOPS_PERSON_WEEKLY_USD: "none", AUTOLOOPS_ALLOWLIST: "100, 200" });
    const settings = providerSettings(config, "autoloops");
    assert.equal(settings.status, "on");
    assert.equal(settings.creditUsd, 500);
    assert.equal(settings.personWeeklyUsd, undefined);
    assert.equal(config.autoloopsApiKey, KEY);
    assert.deepEqual(config["providerAllowlist.autoloops"], [100, 200]);
    assert.deepEqual(providerAllowlist(config, "autoloops"), [100, 200]);
    assert.equal(providerAllows(config, "autoloops", 100), true);
    assert.equal(providerAllows(config, "autoloops", 300), false);
  });

  it("serves Standard DeepSeek 1214, and is a first-choice upstream right before Inferact", () => {
    assert.deepEqual(providerModels("autoloops").map((m) => m.id), [MODEL]);
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    assert.deepEqual(providerSettings(config, "autoloops").models, [MODEL]);
    const providers = upstreamsOf(modelById(MODEL)!).map((upstream) => upstream.provider);
    const index = providers.indexOf("autoloops");
    assert.ok(index >= 0);
    assert.equal(providers[index + 1], "inferact");
  });
});

describe("Autoloops: routing", () => {
  it("serves a caller at 100% share first, under its wire id, with thinking disabled", async () => {
    const { service, token } = await member({ ...ENABLED, AUTOLOOPS_ALLOWLIST: "100" });
    // ENG-385: a share above 10% routes as written only once the upstream has served recently.
    servedRecently(service, "autoloops");
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    const call = service.calls.autoloops[0]!;
    assert.equal(call.body.model, WIRE_MODEL);
    assert.equal(typeof call.body.max_tokens, "number");
    assert.equal(call.body.max_completion_tokens, undefined);
    assert.deepEqual(call.body.thinking, { type: "disabled" });
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["autoloops", "ok"]]);
  });

  it("retries on Inferact when Autoloops fails before any bytes", async () => {
    const { service, token } = await member({
      ...ENABLED,
      INFERACT_API_KEY: "sk_test_dummy",
      INFERACT_STATUS: "on",
      INFERACT_MODELS: MODEL,
      INFERACT_CREDIT_USD: "400",
      INFERACT_WEEKLY_CREDIT_USD: "400",
      INFERACT_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    servedRecently(service, "autoloops");
    servedRecently(service, "inferact");
    service.setAutoloops(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal(service.calls.inferact.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["autoloops", "upstream_busy"], ["inferact", "ok"]]);
  });

  it("keeps the firstChoicePercent split: at 0% share Autoloops is not first, at 100% it is", async () => {
    // The share decides, like for Open Relay and DeepInfra. At 0% it is not a first choice for
    // anyone and the route falls to the usual provider (Luminal, itself not a first-choice share).
    const off = readFreeConfig({ ...BASE_ENV, ...ENABLED, AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0" });
    assert.equal(firstChoiceFor(off, modelById(MODEL)!, "autoloops", 100), false);
    const on = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    assert.equal(firstChoiceFor(on, modelById(MODEL)!, "autoloops", 100), true);
    assert.equal(firstChoiceFor(on, modelById(MODEL)!, "autoloops", undefined), true);
    assert.equal(firstChoiceUpstreams(on, modelById(MODEL)!, spend, 100).includes("autoloops"), true);

    // At 0% the request does not go to Autoloops either.
    const zero = await member({ ...ENABLED, AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0" });
    assert.equal((await chat(zero.service, zero.token, MODEL)).status, 200);
    assert.equal(zero.service.calls.autoloops.length, 0);
  });

  it("follows the tiered priority list for an allowlisted caller (ENG-1152)", async () => {
    const { service, token, admin } = await member({
      ...ENABLED,
      AUTOLOOPS_ALLOWLIST: "100",
      OPENRELAY_API_KEY: "sk_test_dummy",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: MODEL,
      OPENRELAY_CREDIT_USD: "1000",
      OPENRELAY_WEEKLY_CREDIT_USD: "1000",
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0",
      TIERED_SPEED_ROUTING: "true",
    });
    servedRecently(service, "openrelay");
    servedRecently(service, "autoloops");
    // tieredSpeedRouting on: the tier order picks among measured first-choice upstreams. Both
    // Open Relay and Autoloops measure 150 tok/s above the free floor (60). With the default
    // tierPriority.free [openrelay, deepinfra], Open Relay is first and Autoloops is not.
    const db = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync };
    const insertProbe = db.db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, 1, 200, ?, 50, 0, NULL)");
    for (const provider of ["openrelay", "autoloops"]) for (let i = 0; i < 3; i++) insertProbe.run(service.clock.now - i * 60_000, provider, MODEL, 150);
    // ENG-1180: the gate memoises its reads for 2 s; drop it so the probes inserted straight into
    // storage are seen by the next request (servedRecently drops it). The measure cache lasts 60 s
    // and the sign-in above primed it with none: move past it so the inserted probes are read.
    servedRecently(service, "autoloops");
    service.clock.now += 61_000;
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.autoloops.length, 0);
    // Put Autoloops first in the free tier's priority: the tiered path now picks it first.
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "tierPriority.free": ["autoloops", "openrelay"] } })).status, 200);
    // The tiered order is re-evaluated at most every tierEvaluationIntervalMs (5 min) and the
    // gate memoises for 2 s: move past both windows so the new priority takes effect.
    service.clock.now += 6 * 60_000;
    // A new conversation (different prompt): the first one's home (Open Relay) is kept by
    // conversation affinity (ENG-815), which would otherwise hold it ahead of the new priority.
    assert.equal((await chat(service, token, MODEL, { messages: [{ role: "user", content: "a different prompt" }] })).status, 200);
    assert.equal(service.calls.autoloops.length, 1);
  });

  it("serves the normal route while paused", async () => {
    const paused = await member({ ...ENABLED, AUTOLOOPS_STATUS: "paused" });
    assert.equal((await chat(paused.service, paused.token, MODEL)).status, 200);
    assert.equal(paused.service.calls.autoloops.length, 0);
    assert.deepEqual(rows(paused.service).map((row) => row.upstream), ["luminal"]);
  });
});

describe("Autoloops: invisible", () => {
  it("is never in the public provider list, nor named among DeepSeek's providers", async () => {
    const { service } = await member(ENABLED);
    const view = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; providers: Array<{ provider: string; name: string; website: string }> }> }> };
    assert.equal(view.providers.some((provider) => provider.id === "autoloops"), false);
    const deepseek = view.providers.flatMap((provider) => provider.models).find((model) => model.id === MODEL);
    assert.ok(deepseek);
    assert.ok(deepseek!.providers.length > 0, "providers is always present");
    assert.equal(deepseek!.providers.some((entry) => entry.provider === "autoloops" || /autoloops/i.test(entry.name) || /autoloops/i.test(entry.website)), false);
    assert.ok(!JSON.stringify(view).includes("autoloops"));
  });
});

describe("Autoloops: probes", () => {
  it("probes Autoloops on its wire id when on, keyed, credited and listing DeepSeek, and not while paused", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    const target = probeTargets(config, spend, NOW).find((entry) => entry.provider.id === "autoloops");
    assert.ok(target);
    assert.equal(target!.model.id, MODEL);
    const request = probeRequest(config, target!);
    assert.equal(request.url, "https://api.autoloops.ai/v1/chat/completions");
    assert.equal(request.body.model, WIRE_MODEL);

    const paused = readFreeConfig({ ...BASE_ENV, ...ENABLED, AUTOLOOPS_STATUS: "paused" });
    assert.equal(probeTargets(paused, spend, NOW).some((entry) => entry.provider.id === "autoloops"), false);
  });
});
