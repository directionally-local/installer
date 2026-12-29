import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, servedRecently, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { firstChoiceFor, firstChoiceUpstreams, providerAllowlist, providerModels, providerSettings } from "../src/providers.js";
import { probeRequest, probeTargets } from "../src/probes.js";
import { adminCookie } from "./admin-web.js";

/**
 * Autoloops (providers.ts, kind "registry", ENG-1089): an internal-only per-person pilot of
 * Standard DeepSeek. Only the account numbers in `providerAllowlist.autoloops` reach it, as a
 * first-choice upstream before Inferact; everyone else keeps the normal DeepSeek route, and it is
 * never in a public provider list.
 */

const KEY = "al_test_secret";
const WIRE_MODEL = "deepseek-v4.1-flash";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** Autoloops on, listing DeepSeek, with credit and a 100% first-choice share. */
const ENABLED = {
  AUTOLOOPS_API_KEY: KEY,
  AUTOLOOPS_STATUS: "on",
  AUTOLOOPS_MODELS: MODEL,
  AUTOLOOPS_CREDIT_USD: "1000",
  AUTOLOOPS_WEEKLY_CREDIT_USD: "1000",
  AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};
/** Autoloops on and allowlisted for GitHub id 100 only. */
const ALLOWED = { ...ENABLED, AUTOLOOPS_ALLOWLIST: "100" };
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

  it("reads its env names and the allowlist as numeric GitHub ids", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, AUTOLOOPS_CREDIT_USD: "500", AUTOLOOPS_PERSON_WEEKLY_USD: "none", AUTOLOOPS_ALLOWLIST: "100, 200" });
    const settings = providerSettings(config, "autoloops");
    assert.equal(settings.status, "on");
    assert.equal(settings.creditUsd, 500);
    assert.equal(settings.personWeeklyUsd, undefined);
    assert.equal(config.autoloopsApiKey, KEY);
    assert.deepEqual(providerAllowlist(config, "autoloops"), [100, 200]);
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
  it("serves an allowlisted account first, under its wire id, with thinking disabled", async () => {
    const { service, token } = await member(ALLOWED);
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
      ...ALLOWED,
      INFERACT_API_KEY: "in_test_secret",
      INFERACT_STATUS: "on",
      INFERACT_MODELS: MODEL,
      INFERACT_CREDIT_USD: "400",
      INFERACT_WEEKLY_CREDIT_USD: "400",
      INFERACT_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    service.setAutoloops(() => rateLimited());
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal(service.calls.inferact.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["autoloops", "upstream_busy"], ["inferact", "ok"]]);
  });

  it("ranks the allowlisted pilot ahead of a 100% firstChoicePercent share on Open Relay (ENG-1198)", async () => {
    const openrelayFirst = {
      ...ALLOWED,
      OPENRELAY_API_KEY: "or_test_secret",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: MODEL,
      OPENRELAY_CREDIT_USD: "1000",
      OPENRELAY_WEEKLY_CREDIT_USD: "1000",
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    };
    const listed = await member(openrelayFirst);
    servedRecently(listed.service, "openrelay");
    assert.equal((await chat(listed.service, listed.token, MODEL)).status, 200);
    assert.equal(listed.service.calls.autoloops.length, 1);
    assert.equal(listed.service.calls.openrelay.length, 0);
    assert.deepEqual(rows(listed.service).map((row) => [row.upstream, row.status]), [["autoloops", "ok"]]);

    // Everyone off the allowlist keeps the Open Relay split first, with Autoloops still out of reach.
    const unlisted = await member({ ...openrelayFirst, AUTOLOOPS_ALLOWLIST: "200" });
    servedRecently(unlisted.service, "openrelay");
    assert.equal((await chat(unlisted.service, unlisted.token, MODEL)).status, 200);
    assert.equal(unlisted.service.calls.autoloops.length, 0);
    assert.equal(unlisted.service.calls.openrelay.length, 1);
    assert.deepEqual(rows(unlisted.service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
  });

  it("never sends a non-allowlisted account to Autoloops, even when it is on, listed and first for everyone", async () => {
    const { service, token } = await member({ ...ENABLED, AUTOLOOPS_ALLOWLIST: "200" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("serves an allowlisted account on the normal route while paused or with an empty allowlist", async () => {
    const paused = await member({ ...ALLOWED, AUTOLOOPS_STATUS: "paused" });
    assert.equal((await chat(paused.service, paused.token, MODEL)).status, 200);
    assert.equal(paused.service.calls.autoloops.length, 0);
    assert.deepEqual(rows(paused.service).map((row) => row.upstream), ["luminal"]);

    const empty = await member({ ...ENABLED, AUTOLOOPS_ALLOWLIST: "" });
    assert.equal((await chat(empty.service, empty.token, MODEL)).status, 200);
    assert.equal(empty.service.calls.autoloops.length, 0);
    assert.deepEqual(rows(empty.service).map((row) => row.upstream), ["luminal"]);
  });
});

describe("Autoloops: invisible", () => {
  it("is never in the public provider list, nor named among DeepSeek's providers", async () => {
    const { service } = await member(ALLOWED);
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

describe("Autoloops: paid traffic unchanged", () => {
  it("is not a first choice without an allowlist, and is first only for the listed account", () => {
    const deepseek = modelById(MODEL)!;
    const unlisted = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    assert.equal(firstChoiceUpstreams(unlisted, deepseek, spend, 100).includes("autoloops"), false);

    const listed = readFreeConfig({ ...BASE_ENV, ...ALLOWED });
    assert.equal(firstChoiceUpstreams(listed, deepseek, spend, 100).includes("autoloops"), true);
    assert.equal(firstChoiceFor(listed, deepseek, "autoloops", 100), true);
    assert.equal(firstChoiceFor(listed, deepseek, "autoloops", 200), false);
    assert.equal(firstChoiceFor(listed, deepseek, "autoloops", undefined), false);
  });
});
