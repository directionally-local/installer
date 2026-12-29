import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, emailSignIn } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { firstChoiceFor, firstChoiceUpstreams, providerAllowlist, providerSettings } from "../src/providers.js";
import { adminCookie } from "./admin-web.js";

/**
 * Fireworks Ultra-fast (providers.ts, kind "registry", EN266): a per-person pilot of DeepSeek
 * V4.1 Flash for the GitHub ids in `providerAllowlist.fireworks`, and nobody else. It is a
 * first-choice upstream of DeepSeek, never a default or a backup: everyone off the list keeps the
 * normal DeepSeek route with no error, and it is never in a public list.
 */

const KEY = "fw_test_secret";
const WIRE_MODEL = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** Fireworks on, for GitHub id 100 only. */
const ALLOWED = { FIREWORKS_API_KEY: KEY, FIREWORKS_ALLOWLIST: "100" };

let ips = 0;
const ip = () => `10.19.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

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
  return db(service).prepare("SELECT model, upstream, status, credit_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

describe("Fireworks pilot: settings", () => {
  it("is on with $100,000 of credit and no weekly or per-person cap, and an empty allowlist serves nobody", () => {
    const config = readFreeConfig({ ...BASE_ENV, FIREWORKS_API_KEY: KEY });
    const settings = providerSettings(config, "fireworks");
    assert.equal(settings.status, "on");
    assert.equal(settings.creditUsd, 100000);
    assert.equal(settings.weeklyCreditUsd, undefined);
    assert.equal(settings.personWeeklyUsd, undefined);
    assert.deepEqual(settings.models, [MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", "tencent/hy4.1-flash"]);
    assert.deepEqual(providerAllowlist(config, "fireworks"), []);
  });

  it("reads the allowlist from env as numeric GitHub ids", () => {
    const config = readFreeConfig({ ...BASE_ENV, FIREWORKS_ALLOWLIST: "100, 200" });
    assert.deepEqual(providerAllowlist(config, "fireworks"), [100, 200]);
    assert.equal(config.fireworksApiKey, undefined);
  });

  it("is first for exactly the allowlisted people, and for nobody else", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ALLOWED });
    const deepseek = modelById(MODEL)!;
    const spend = { usedUsd: {}, weekUsd: {} };
    assert.deepEqual(firstChoiceUpstreams(config, deepseek, spend, 100), ["fireworks"]);
    assert.deepEqual(firstChoiceUpstreams(config, deepseek, spend, 200), []);
    // An availability check with no caller in hand never picks it.
    assert.deepEqual(firstChoiceUpstreams(config, deepseek, spend), []);
    assert.equal(firstChoiceFor(config, deepseek, "fireworks", 100), true);
    assert.equal(firstChoiceFor(config, deepseek, "fireworks", 200), false);
    assert.equal(firstChoiceFor(config, deepseek, "fireworks", undefined), false);
  });
});

describe("Fireworks pilot: routing", () => {
  it("serves the allowlisted person on the Ultra-fast router, under its wire id, its credit at its prices", async () => {
    const { service, token } = await member(ALLOWED);
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    const call = service.calls.fireworks[0]!;
    assert.equal(call.body.model, WIRE_MODEL);
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    // OpenAI's older `max_tokens`, never `max_completion_tokens`.
    assert.equal(typeof call.body.max_tokens, "number");
    assert.equal(call.body.max_completion_tokens, undefined);
    const attempts = rows(service);
    assert.deepEqual(attempts.map((row) => [row.model, row.upstream, row.status]), [[MODEL, "fireworks", "ok"]]);
    // 100 fresh in at 0.375, 10 out at 1.50 per million tokens.
    assert.ok(Math.abs(attempts[0]!.credit_usd - (100 * 0.375 + 10 * 1.5) / 1e6) < 1e-12);
    // It lands in ProviderSpend, so the pilot can be billed at cost later.
    const spend = db(service).prepare("SELECT provider, SUM(credit_usd) AS used FROM provider_credit_weeks GROUP BY provider").all() as Array<{ provider: string; used: number }>;
    const fireworks = spend.find((row) => row.provider === "fireworks");
    assert.ok(fireworks && Math.abs(fireworks.used - (100 * 0.375 + 10 * 1.5) / 1e6) < 1e-12);
  });

  it("keeps every other person on the normal DeepSeek route, no error, Fireworks never called", async () => {
    const { service, token } = await member({ FIREWORKS_API_KEY: KEY, FIREWORKS_ALLOWLIST: "200" });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("falls back to normal DeepSeek for an allowlisted person while paused or without a key", async () => {
    const paused = await member({ ...ALLOWED, FIREWORKS_STATUS: "paused" });
    assert.equal((await chat(paused.service, paused.token, MODEL)).status, 200);
    assert.equal(paused.service.calls.fireworks.length, 0);
    assert.deepEqual(rows(paused.service).map((row) => row.upstream), ["luminal"]);

    const noKey = await member({ FIREWORKS_ALLOWLIST: "100" });
    assert.equal((await chat(noKey.service, noKey.token, MODEL)).status, 200);
    assert.equal(noKey.service.calls.fireworks.length, 0);
    assert.deepEqual(rows(noKey.service).map((row) => row.upstream), ["luminal"]);
  });

  it("retries on the normal upstream when Fireworks fails before any bytes", async () => {
    const { service, token } = await member(ALLOWED);
    service.setFireworks(() => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["fireworks", "upstream_busy"], ["luminal", "ok"]]);
  });

  it("is turned on for a person through /admin/config", async () => {
    const { service, token, admin } = await member({ FIREWORKS_API_KEY: KEY });
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 0);
    const set = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerAllowlist.fireworks": [100] } });
    assert.equal(set.status, 200, await set.clone().text());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal", "fireworks"]);
  });

  it("serves a pilot (account-numbered) account added to the allowlist", async () => {
    const service = await createService(
      { OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: KEY, FREE_PLAN: "on", PILOT_SIGNUP: "1", PILOT_EMAILS: "pilot@example.com" },
      { userEmail: true },
    );
    const admin = await adminCookie(service);
    const signed = await emailSignIn(service, "pilot@example.com");
    const account = Number.parseInt(signed.account.accountId.slice(5), 36);
    assert.ok(account >= 2 ** 50, "the pilot account is a dl.new account number");
    const set = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerAllowlist.fireworks": [account] } });
    assert.equal(set.status, 200, await set.clone().text());
    const made = await service.request("POST", "/web/api-keys", { token: signed.token, body: { name: "pilot" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    assert.equal((await chat(service, key, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["fireworks"]);
  });
});

describe("Fireworks pilot: invisible", () => {
  it("is never in the public provider list, nor named among DeepSeek's providers", async () => {
    const { service } = await member(ALLOWED);
    const view = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; providers: Array<{ provider: string; name: string; website: string }> }> }> };
    assert.equal(view.providers.some((provider) => provider.id === "fireworks"), false);
    const deepseek = view.providers.flatMap((provider) => provider.models).find((model) => model.id === MODEL);
    assert.ok(deepseek);
    assert.ok(deepseek!.providers.length > 0, "providers is always present");
    assert.equal(deepseek!.providers.some((entry) => entry.provider === "fireworks" || /fireworks/i.test(entry.name) || /fireworks/i.test(entry.website)), false);
    assert.ok(!JSON.stringify(view).includes("fireworks"));
  });

  it("adds no model id to /v1/models", async () => {
    const { service, token } = await member(ALLOWED);
    const view = (await (await service.request("GET", "/v1/models", { token })).json()) as { data?: Array<{ id: string }>; models?: Array<{ id: string }> };
    const ids = (view.data ?? view.models ?? []).map((model) => model.id);
    assert.equal(ids.some((id) => id.includes("ultrafast") || id.includes("fireworks")), false);
  });
});
