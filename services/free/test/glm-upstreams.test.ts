import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, openRelayCompletion, openRelayUsage, usage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, onUpstream, upstreamsOf } from "../src/models.js";
import { accessOf, approxTokens, modelPlans, personCapUsd, proOnly, registryRoute } from "../src/providers.js";
import { signatureHeader } from "../src/stripe.js";
import { adminCookie } from "./admin-web.js";

/**
 * GLM 5.3 Flash's upstreams (models.ts): DeepInfra first (ENG-287), then Open Relay, then
 * DeepSeek (its `fallback`). A failure before anything reaches the client (429, 5xx, a timeout)
 * goes to the next upstream; the last one's failure is the client's. Each attempt is accounted to
 * the upstream that made it. GLM 5.3 Flash is free for everyone though Kimi K3.1 Pro is a dl Pro
 * perk, and its per-person cap is its own across all its upstreams.
 */

const GLM_FLASH = "z-ai/glm-5.3-flash";
const KIMI = "moonshotai/kimi-k3.1-pro";
const DI_KEY = "di_test_secret";
const OPENRELAY_KEY = "or_test_secret";
/** DeepInfra and Open Relay with a key and on. */
const ON = { DEEPINFRA_API_KEY: DI_KEY, DEEPINFRA_STATUS: "on", OPENRELAY_API_KEY: OPENRELAY_KEY, OPENRELAY_STATUS: "on" };
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const SECRET = "whsec_test_0123456789abcdef";
const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_PRICE_TOPUP: "price_topup123" };

let ips = 0;
const ip = () => `10.11.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT model, upstream, status, credit_usd, cost_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

async function makePro(service: Service, githubId: number): Promise<void> {
  const at = Math.floor(service.clock.now / 1000);
  const object = { id: `cs_pro_${githubId}`, object: "checkout.session", mode: "subscription", client_reference_id: String(githubId), customer: `cus_${githubId}`, subscription: `sub_${githubId}`, payment_status: "paid", amount_subtotal: 700, amount_total: 700, metadata: { github_id: String(githubId), product: "pro" } };
  const body = JSON.stringify({ id: `evt_pro_${githubId}`, object: "event", type: "checkout.session.completed", created: at, data: { object } });
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(SECRET, at, body) } });
  assert.equal(response.status, 200, await response.clone().text());
}

const rateLimited = () => Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "3" } });

describe("GLM 5.3 Flash upstreams: settings", () => {
  it("is DeepInfra first, then Open Relay, then DeepSeek", () => {
    const config = readFreeConfig({ ...BASE_ENV });
    const glm = modelById(GLM_FLASH)!;
    assert.deepEqual([glm.provider, glm.upstreamModel], ["deepinfra", "zai-org/GLM-5.3-Flash"]);
    // ENG-1223: OpenRouter is the last backup, an allowlisted pilot only.
    assert.deepEqual(glm.backups?.map((entry) => [entry.provider, entry.upstreamModel]), [["openrelay", "openrelay/glm-5.3-flash"], ["openrouter", "z-ai/glm-5.3-flash"]]);
    assert.deepEqual(upstreamsOf(glm).map((upstream) => [upstream.provider, upstream.upstreamModel]), [["deepinfra", "zai-org/GLM-5.3-Flash"], ["openrelay", "openrelay/glm-5.3-flash"], ["openrouter", "z-ai/glm-5.3-flash"]]);
    assert.equal(glm.fallback, MODEL);
    assert.deepEqual(glm.prices, { input: 0.15, cached: 0.03, output: 0.5 });
    // Its own per-person cap, across all its upstreams.
    assert.equal(personCapUsd(config, glm), 0.5);
    assert.equal(approxTokens(glm, 0.5), 4_700_000);
    // On Open Relay it is Open Relay's wire id; its id and budget stay.
    const relay = onUpstream(glm, "openrelay");
    assert.deepEqual([relay.id, relay.provider, relay.upstreamModel, relay.family], [GLM_FLASH, "openrelay", "openrelay/glm-5.3-flash", "deepseek"]);
  });

  it("the Pro-only rule is per model: Kimi is Pro-only, GLM 5.3 Flash is on the paid plans for everyone", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ON });
    const glm = modelById(GLM_FLASH)!;
    const kimi = modelById(KIMI)!;
    assert.deepEqual([modelPlans(config, kimi), proOnly(config, kimi), accessOf(config, kimi)], ["pro", true, "pro"]);
    assert.deepEqual([modelPlans(config, glm), proOnly(config, glm), accessOf(config, glm)], ["all", false, "plan"]);
    const spend = { usedUsd: {}, weekUsd: {} };
    assert.equal(registryRoute(config, kimi, spend, 0, "free").block, "pro_only");
    assert.deepEqual(registryRoute(config, glm, spend, 0, "free"), { upstreams: ["deepinfra", "openrelay"] });
  });

  it("registryRoute: skips an upstream at its limit, blocks only when none can serve, then the person cap", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ON });
    const glm = modelById(GLM_FLASH)!;
    // DeepInfra's whole week used: Open Relay only.
    assert.deepEqual(registryRoute(config, glm, { usedUsd: {}, weekUsd: { deepinfra: 25 } }).upstreams, ["openrelay"]);
    // Both at a limit: blocked, about DeepInfra (the first upstream).
    assert.deepEqual(registryRoute(config, glm, { usedUsd: {}, weekUsd: { deepinfra: 25, openrelay: 25 } }), { upstreams: [], block: "weekly_budget", blockProvider: "deepinfra" });
    assert.deepEqual(registryRoute(config, glm, { usedUsd: { deepinfra: 1000 }, weekUsd: {} }).upstreams, ["openrelay"]);
    // The person cap, after the upstreams.
    assert.equal(registryRoute(config, glm, { usedUsd: {}, weekUsd: {} }, 0.5, "free").block, "person_cap");
    assert.equal(registryRoute(config, glm, { usedUsd: {}, weekUsd: {} }, 0.49, "free").block, undefined);
  });
});

describe("GLM 5.3 Flash upstreams: routing", () => {
  it("DeepInfra serves: its wire id, its list prices on the credit; Open Relay isn't called", async () => {
    const { service, token } = await member(ON);
    const response = await chat(service, token, GLM_FLASH, { stream: true, max_tokens: 1000 });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    await response.text();
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.equal(service.calls.deepinfra[0]!.body.model, "zai-org/GLM-5.3-Flash");
    assert.equal(service.calls.deepinfra[0]!.headers.authorization, `Bearer ${DI_KEY}`);
    const [row] = rows(service);
    assert.deepEqual([row!.model, row!.upstream, row!.status], [GLM_FLASH, "deepinfra", "ok"]);
    // 100 fresh in, 10 out at DeepInfra's list prices.
    assert.ok(Math.abs(row!.credit_usd - (100 * 0.15 + 10 * 0.5) / 1e6) < 1e-12);
    assert.ok(Math.abs(row!.cost_usd - (100 * 0.15 + 10 * 0.5) / 1e6) < 1e-12);
  });

  it("DeepInfra failing before any bytes: Open Relay serves the same model, nothing charged on DeepInfra", async () => {
    const { service, token } = await member(ON);
    service.setDeepInfra(rateLimited);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10)));
    const response = await chat(service, token, GLM_FLASH, { stream: true });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    await response.text();
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.openrelay[0]!.body.model, "openrelay/glm-5.3-flash");
    assert.equal(service.calls.openrelay[0]!.body.exchange, undefined);
    const [failed, served] = rows(service);
    assert.deepEqual([failed!.upstream, failed!.status, failed!.credit_usd], ["deepinfra", "upstream_busy", 0]);
    assert.deepEqual([served!.upstream, served!.status, served!.credit_usd], ["openrelay", "ok", 0.000023355]);
    assert.equal(service.calls.luminal.length, 0);
  });

  it("DeepInfra timing out before its first byte: Open Relay serves", async () => {
    const { service, token } = await member({ ...ON, DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS: "0.05", DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS: "0.05" });
    service.setDeepInfra((_body, init) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
    const response = await chat(service, token, GLM_FLASH);
    assert.equal(response.status, 200);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["deepinfra", "upstream_timeout"], ["openrelay", "ok"]]);
  });

  it("both fail: DeepSeek serves, with x-dl-fallback", async () => {
    const { service, token } = await member(ON);
    service.setDeepInfra(rateLimited);
    service.setOpenRelay(rateLimited);
    const response = await chat(service, token, GLM_FLASH);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), MODEL);
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [
      [GLM_FLASH, "deepinfra", "upstream_busy"],
      [GLM_FLASH, "openrelay", "upstream_busy"],
      [MODEL, "luminal", "ok"],
    ]);
  });

  it("a request error (400) from DeepInfra goes on to Open Relay, which serves", async () => {
    const { service, token } = await member(ON);
    service.setDeepInfra(() => Response.json({ error: { message: "unsupported_parameter: logit_bias", code: "unsupported_parameter" } }, { status: 400 }));
    const response = await chat(service, token, GLM_FLASH);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    await response.text();
    assert.equal(service.calls.openrelay.length, 1);
    const attempts = rows(service);
    assert.deepEqual(attempts.map((row) => [row.upstream, row.status]), [["deepinfra", "upstream_error"], ["openrelay", "ok"]]);
    assert.equal(attempts[0]!.credit_usd, 0);
    assert.equal(attempts[0]!.cost_usd, 0);
  });

  it("a stream that started on DeepInfra stays there", async () => {
    const { service, token } = await member(ON);
    service.setDeepInfra(() => completion(usage(100, 10)));
    const response = await chat(service, token, GLM_FLASH, { stream: true });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(service.calls.openrelay.length, 0);
  });
});

describe("GLM 5.3 Flash upstreams: access", () => {
  it("is on the paid plans (access plan) for a free account while Kimi stays a dl Pro perk", async () => {
    const { service, token } = await member(ON);
    const kimi = await chat(service, token, KIMI);
    assert.equal(kimi.status, 402);
    assert.equal(((await errorOf(kimi)) as Record<string, any>).reason, "pro_only");
    const glm = await chat(service, token, GLM_FLASH);
    assert.equal(glm.status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.deepinfra[0]!.body.model, "zai-org/GLM-5.3-Flash");
    const ids = ((await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<{ id: string }> }).data.map((model) => model.id);
    assert.ok(ids.includes(GLM_FLASH));
    assert.ok(!ids.includes(KIMI));
    const me = (await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as Record<string, any>;
    assert.deepEqual(me.proModels.map((model: Record<string, any>) => model.id), [KIMI]);
    const capped = me.cappedModels.map((model: Record<string, any>) => [model.id, model.provider, model.access, model.usdPerWeek]);
    assert.ok(capped.some((entry: unknown[]) => JSON.stringify(entry) === JSON.stringify([GLM_FLASH, "deepinfra", "plan", 0.5])), JSON.stringify(capped));
  });

  it("Kimi's spend isn't spent by GLM 5.3 Flash, and GLM's cap isn't spent by Kimi", async () => {
    const { service, token } = await member({ ...ON, ...BILLING, KIMI_PERSON_WEEKLY_USD: "0.0005", GLM_5_3_FLASH_PERSON_WEEKLY_USD: "0.0005" });
    await makePro(service, 100);
    // Each model has its own cap and spend key (models.ts ownCaps): two GLM requests cost
    // $0.00004 together, and a Kimi request $0.000023 on Open Relay.
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const people = db(service).prepare("SELECT provider, usd FROM provider_person_weeks WHERE github_id = 100 ORDER BY provider").all() as Array<{ provider: string; usd: number }>;
    const byProvider = Object.fromEntries(people.map((row) => [row.provider, Math.round(row.usd * 1e6) / 1e6]));
    assert.equal(byProvider[`model:${KIMI}`], 0.000023, "Kimi's own cap only");
    assert.equal(byProvider[`model:${GLM_FLASH}`], 0.00004, "GLM's own cap only");
    assert.equal(byProvider.openrelay, undefined, "no Open Relay provider-wide row");
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200, "GLM isn't held by Kimi's spend");
  });
});

describe("GLM 5.3 Flash upstreams: caps", () => {
  it("the person cap holds across its upstreams together, then DeepSeek (402 for Autopilot)", async () => {
    // $0.00002 on DeepInfra, then $0.000023 on Open Relay: past $0.00004.
    const { service, token } = await member({ ...ON, GLM_5_3_FLASH_PERSON_WEEKLY_USD: "0.00004" });
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    service.setDeepInfra(rateLimited);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10)));
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    const capped = await chat(service, token, GLM_FLASH);
    assert.equal(capped.status, 402);
    const error = await errorOf(capped);
    assert.deepEqual(
      { code: error.code, reason: error.reason, provider: error.provider, alternative: error.alternative, resetsAt: error.resetsAt },
      { code: "provider_limit", reason: "person_cap", provider: "deepinfra", alternative: MODEL, resetsAt: "2026-11-09T00:00:00.000Z" },
    );
    assert.match(error.message, /^You've used this week's free GLM 5\.3 Flash \(about [\d.]+K? tokens a week\)\. It resets on Monday 9 Nov, 00:00 UTC\. Use deepseek\/deepseek-v4\.1-flash-1214 instead: \/model\.$/);
    assert.ok(!(await (await service.request("GET", "/v1/models", { token, ip: ip() })).json() as { data: Array<{ id: string }> }).data.some((model) => model.id === GLM_FLASH));
  });

  it("another agent launched by dl is served DeepSeek at the cap, with x-dl-fallback", async () => {
    const { service, token } = await member({ ...ON, GLM_5_3_FLASH_PERSON_WEEKLY_USD: "0.00002" });
    const key = (await (await service.request("POST", "/v1/harness-keys", { token, body: { harness: "opencode" } })).json() as { key: string }).key;
    assert.equal((await chat(service, key, GLM_FLASH)).status, 200);
    const served = await chat(service, key, GLM_FLASH);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("x-dl-fallback"), MODEL);
    assert.match(served.headers.get("x-dl-notice") ?? "", /^You've used this week's free GLM 5\.3 Flash \(about .+ tokens a week\); DeepSeek V4\.1 Flash 1214 serves until it resets on Monday 9 Nov, 00:00 UTC\.$/);
    const attempts = rows(service);
    assert.deepEqual(attempts.map((row) => [row.model, row.upstream]), [[GLM_FLASH, "deepinfra"], [MODEL, "luminal"]]);
  });
});

describe("GLM 5.3 Flash upstreams: /v1/providers", () => {
  it("lists GLM 5.3 Flash once, under DeepInfra, with DeepInfra and Open Relay flat in providers (access plan)", async () => {
    const { service } = await member(ON);
    const body = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<Record<string, any>> };
    const deepinfra = body.providers.find((provider) => provider.id === "deepinfra")!;
    const glm = deepinfra.models.find((model: Record<string, any>) => model.id === GLM_FLASH);
    assert.deepEqual({ id: glm?.id, name: glm?.name, family: glm?.family, access: glm?.access, status: glm?.status }, { id: GLM_FLASH, name: "GLM 5.3 Flash", family: "glm", access: "plan", status: "on" });
    assert.equal(glm?.backups, undefined);
    assert.deepEqual(glm?.providers.map((entry: Record<string, any>) => [entry.provider, entry.name, entry.status]), [["deepinfra", "DeepInfra", "on"], ["openrelay", "Open Relay", "on"]], "flat list, sorted by provider id");
    const listings = body.providers.flatMap((provider) => provider.models.filter((model: Record<string, any>) => model.id === GLM_FLASH).map(() => provider.id));
    assert.deepEqual(listings, ["deepinfra"], "one listing, under the provider it is served by");
  });
});
