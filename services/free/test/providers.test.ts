import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, adminSignIn, completion, createService, exchangeBlock, liquidCompletion, liquidStream, luminalUsage, MODEL, openaiResponse, responsesUsage, sse, usage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { FREE_MODELS, modelById } from "../src/models.js";
import { PROBE_CRON, PROBE_MAX_TOKENS, PROBE_PROMPT } from "../src/probes.js";
import { PROVIDERS, providerSettings, registryBlock } from "../src/providers.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { signatureHeader } from "../src/stripe.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * The provider registry (providers.ts): OpenAI and Luminal moved into it unchanged, Liquid
 * Inference added as a registry provider (Kimi K3.1 Pro on, GLM 5.3 defined and off), the
 * shared open-models budget, the opt-in cap, out-of-credit hiding, the 80% alert, the speed
 * probes, and the public GET /v1/providers.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const GLM = "z-ai/glm-5.3";
const GLM_FLASH = "z-ai/glm-5.3-flash";
const HY4 = "tencent/hy4-flash";
const LIQUID_KEY = "sk-architect-test-secret";
const HOOK = "https://alerts.test/hook";
/** Liquid with a key and on, for every plan (the Pro-only default has its own tests below). */
const LIQUID_ON = { LIQUID_INFERENCE_API_KEY: LIQUID_KEY, LIQUID_STATUS: "on", LIQUID_PLANS: "all" };
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };

let ips = 0;
const ip = () => `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ALERT_WEBHOOK_URL: HOOK, ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  // `admin` is the owner's own sign-in token for /v1 calls; the dashboard cookie is for /admin.
  const owner = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  return { service, token, admin: owner };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), headers, body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

async function listed(service: Service, token: string): Promise<string[]> {
  const body = (await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<{ id: string }> };
  return body.data.map((model) => model.id);
}

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

const alertTexts = (service: Service) => service.calls.webhooks.map((hook) => String(hook.body.text));

describe("provider registry: OpenAI and Luminal unchanged", () => {
  it("reads OpenAI's and Luminal's settings under their old names, and takes the generic names as aliases", () => {
    const config = readFreeConfig({ ...BASE_ENV, LUMINAL_CREDIT_USD: "1500", OPENAI_WEEKLY_CREDIT_USD: "900" });
    assert.equal(providerSettings(config, "luminal").creditUsd, 1500);
    assert.equal(providerSettings(config, "openai").weeklyCreditUsd, 900);
    assert.equal(providerSettings(config, "luminal").optIn, false);
    assert.deepEqual(parseSettingsUpdate({ "providerCredit.luminal": 3000, "providerWeeklyCredit.openai": "none" }), {
      changes: [
        { key: "luminalCreditUsd", value: 3000 },
        { key: "openaiWeeklyCreditUsd", value: null },
      ],
    });
    assert.deepEqual(
      PROVIDERS.map((provider) => [provider.id, provider.kind, provider.keyEnv]),
      [
        ["openai", "legacy", "OPENAI_API_KEY"],
        ["luminal", "legacy", "LUMINAL_API_KEY"],
        ["liquid", "registry", "LIQUID_INFERENCE_API_KEY"],
        ["openrelay", "registry", "OPENRELAY_API_KEY"],
        ["deepinfra", "registry", "DEEPINFRA_API_KEY"],
        ["fireworks", "registry", "FIREWORKS_API_KEY"],
        ["autoloops", "registry", "AUTOLOOPS_API_KEY"],
      ],
    );
  });

  it("an alias update changes the old setting", async () => {
    const { service, admin } = await member();
    const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerCredit.luminal": 1234 } });
    assert.equal(response.status, 200);
    const view = (await (await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as { effective: Record<string, unknown> };
    assert.equal(view.effective.luminalCreditUsd, 1234);
    assert.equal(view.effective["providerCredit.luminal"], 1234);
  });

  it("serves DeepSeek on Luminal and GPT-6 on OpenAI as before, with Liquid configured too", async () => {
    const { service, token } = await member(LIQUID_ON);
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    service.setOpenAI(() => openaiResponse(responsesUsage(100, 10)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal((await chat(service, token, "gpt-6-luna")).status, 200);
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openai.length, 1);
    assert.equal(service.calls.liquid.length, 0);
    const rows = db(service).prepare("SELECT model, upstream FROM requests ORDER BY id").all();
    assert.deepEqual(
      rows.map((row) => [row.model, row.upstream]),
      [
        [MODEL, "luminal"],
        ["gpt-6-luna", "openai"],
      ],
    );
  });

  it("skips a provider with no key instead of trying it: Open Relay serves GLM 5.3 Flash and DeepInfra gets no call", async () => {
    const { service, token } = await member({ OPENRELAY_API_KEY: "or-e2e-key", OPENRELAY_STATUS: "on" });
    const response = await chat(service, token, GLM_FLASH);
    assert.equal(response.status, 200);
    assert.equal(service.calls.deepinfra.length, 0, "the keyless provider is skipped, not attempted");
    assert.equal(service.calls.openrelay.length, 1);
    const [row] = db(service).prepare("SELECT model, upstream FROM requests ORDER BY id").all() as Array<{ model: string; upstream: string }>;
    assert.deepEqual([row!.model, row!.upstream], [GLM_FLASH, "openrelay"]);
  });

  it("without a Liquid key, the launch models are still offered on DeepInfra and Kimi stays a Pro perk", async () => {
    const { service, token } = await member({ DEEPINFRA_API_KEY: "sk-di-test", DEEPINFRA_STATUS: "on" });
    assert.deepEqual(await listed(service, token), ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra", MODEL, GLM_FLASH, HY4]);
    const status = (await (await service.request("GET", "/v1/status", { ip: ip() })).json()) as { models: Array<{ id: string }> };
    assert.deepEqual(
      status.models.map((model) => model.id),
      ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra", MODEL, KIMI, GLM_FLASH, HY4],
    );
    const me = (await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as { models: string[]; pools: Record<string, { models: string[] }> };
    assert.deepEqual(me.pools.deepseek!.models, [MODEL, KIMI, GLM_FLASH, HY4]);
    // /v1/me lists the pool's models whole (Kimi too); /v1/models, the client's list, leaves Pro-only out.
    assert.ok(me.models.includes(KIMI));
    // Kimi is known (served by DeepInfra) but Pro-only: a Pro prompt, not an unknown model.
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.deepEqual({ code: error.code, reason: error.reason }, { code: "provider_limit", reason: "pro_only" });
  });

  it("puts Kimi and GLM in the open-models budget, GLM 5.3 off by default, GLM 5.3 Flash on", () => {
    for (const id of [KIMI, GLM]) {
      const model = modelById(id)!;
      assert.equal(model.provider, "liquid");
      assert.equal(model.family, "deepseek", `${id} spends the open-models budget`);
      assert.equal(model.pool, "deepseek");
    }
    assert.deepEqual(providerSettings(readFreeConfig(BASE_ENV), "liquid").models, [KIMI, GLM_FLASH]);
    // GLM 5.3 Flash moved to DeepInfra (ENG-287); Liquid stays a backup upstream.
    assert.deepEqual([modelById(GLM_FLASH)!.provider, modelById(GLM_FLASH)!.upstreamModel], ["deepinfra", "zai-org/GLM-5.3-Flash"]);
    assert.deepEqual(new Set(FREE_MODELS.map((model) => model.family)), new Set(["gpt6", "deepseek"]), "no new budget");
  });
});

describe("Liquid Inference routing", () => {
  it("sends Kimi to Liquid in its shape: exchange rules, top-level session id, nothing it would refuse", async () => {
    const { service, token } = await member(LIQUID_ON);
    const response = await chat(service, token, KIMI, { stream: true, max_tokens: 2000, reasoning: { effort: "high" }, provider: { order: ["x"] }, usage: { include: true }, exchange: { candidates: {} }, models: ["a"] }, { "x-session-id": "sess-1" });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(service.calls.liquid.length, 1);
    const { body, headers } = service.calls.liquid[0]!;
    assert.equal(headers.authorization, `Bearer ${LIQUID_KEY}`);
    assert.equal(body.model, "kimi-k3.1-pro");
    assert.equal(body.session_id, "sess-1");
    assert.equal(body.max_tokens, 2000);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.deepEqual(body.reasoning, { effort: "high" });
    assert.match(String(body.user), /^dl-[0-9a-f]{32}$/);
    for (const field of ["provider", "usage", "models", "max_completion_tokens"]) assert.equal(body[field], undefined, field);
    assert.deepEqual(body.exchange, {
      candidates: { providers: { allow: ["deeprelay"] } },
      privacy: { retention: "none" },
      limits: { price: { input_usd_per_mtok: 2.1, cache_read_usd_per_mtok: 0.25, output_usd_per_mtok: 10.5 } },
      session: { sticky: true },
    });
    // The credit is charged what the exchange said; the person's allowance, Kimi's prices.
    const row = db(service).prepare("SELECT upstream, credit_usd, cost_usd, status FROM requests").get() as Record<string, any>;
    assert.equal(row.upstream, "liquid");
    assert.equal(row.status, "ok");
    assert.equal(row.credit_usd, 0.0004);
    assert.ok(Math.abs(row.cost_usd - (100 * 2.1 + 10 * 10.5) / 1e6) < 1e-12);
  });

  it("takes the seller list and price ceilings from the runtime settings", async () => {
    const { service, token, admin } = await member(LIQUID_ON);
    const set = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "exchangeAllow.kimi-k3.1-pro": ["deeprelay", "EmpirioLabs AI"], "exchangeMaxPrices.kimi-k3.1-pro": [2, 0.2, 10] } });
    assert.equal(set.status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const exchange = service.calls.liquid[0]!.body.exchange as Record<string, any>;
    assert.deepEqual(exchange.candidates.providers.allow, ["deeprelay", "EmpirioLabs AI"]);
    assert.deepEqual(exchange.limits.price, { input_usd_per_mtok: 2, cache_read_usd_per_mtok: 0.2, output_usd_per_mtok: 10 });
  });

  it("charges the credit at the ceiling price plus fee when the exchange doesn't say", async () => {
    const { service, token } = await member(LIQUID_ON);
    service.setLiquid(() => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], usage: luminalUsage(1_000_000, 0) }));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const row = db(service).prepare("SELECT credit_usd FROM requests").get() as { credit_usd: number };
    assert.ok(Math.abs(row.credit_usd - 2.205) < 1e-9);
  });

  it("is paused until the owner turns it on, and GLM stays unknown while it's off", async () => {
    const { service, token, admin } = await member({ LIQUID_INFERENCE_API_KEY: LIQUID_KEY, LIQUID_PLANS: "all" });
    assert.ok(!(await listed(service, token)).includes(KIMI));
    const paused = await chat(service, token, KIMI);
    assert.equal(paused.status, 402);
    const error = await errorOf(paused);
    assert.equal(error.code, "provider_limit");
    assert.equal(error.reason, "paused");
    assert.equal(error.alternative, MODEL);
    assert.equal(service.calls.liquid.length, 0);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerStatus.liquid": "on" } })).status, 200);
    assert.ok((await listed(service, token)).includes(KIMI));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await errorOf(await chat(service, token, GLM))).code, "model_not_allowed");
  });

  it("passes Liquid's failures back as transient, with no fallback to another model", async () => {
    const { service, token } = await member(LIQUID_ON);
    service.setLiquid(() => Response.json({ error: { type: "unavailable", code: "model_unavailable" } }, { status: 503, headers: { "retry-after": "30" } }));
    const response = await chat(service, token, KIMI);
    assert.equal(response.status, 503);
    const error = await errorOf(response);
    assert.equal(error.upstream, "liquid");
    assert.equal(response.headers.get("retry-after"), "30");
    assert.equal(service.calls.luminal.length, 0);
  });
});

describe("Liquid's own metering and charge", () => {
  it("counts the exchange's usage when the standard usage says no output, and charges its estimate", async () => {
    const { service, token } = await member({ ...LIQUID_ON, LIQUID_PERSON_WEEKLY_USD: "none" });
    // As seen live: text came back, the standard usage chunk said 0 completion tokens.
    service.setLiquid(() =>
      liquidStream(luminalUsage(900, 0, 800), 0.001407, { usage: { prompt_tokens: 900, cached_tokens: 800, cache_write_tokens: 0, completion_tokens: 12, reasoning_tokens: 30, pricing: [] } }),
    );
    const response = await chat(service, token, KIMI, { stream: true });
    assert.equal(response.status, 200);
    await response.text();
    const row = db(service).prepare("SELECT prompt_tokens, cached_tokens, completion_tokens, credit_usd, cost_usd FROM requests").get() as Record<string, number>;
    assert.deepEqual([row.prompt_tokens, row.cached_tokens, row.completion_tokens], [900, 800, 42]);
    assert.equal(row.credit_usd, 0.001407);
    assert.ok(Math.abs(row.cost_usd! - (100 * 2.1 + 800 * 0.25 + 42 * 10.5) / 1e6) < 1e-12);
  });

  it("prefers total_usd, then supplier_usd + fee_usd, then estimated_usd", async () => {
    const { service, token } = await member({ ...LIQUID_ON, LIQUID_PERSON_WEEKLY_USD: "none" });
    const charges: Array<[Record<string, unknown>, number]> = [
      [{ total_usd: 0.003, supplier_usd: 0.002, fee_usd: 0.0001 }, 0.003],
      [{ supplier_usd: 0.002, fee_usd: 0.0001 }, 0.0021],
      [{}, 0.001407],
    ];
    for (const [charge] of charges) {
      service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.001407, { charge }));
      assert.equal((await chat(service, token, KIMI)).status, 200);
    }
    const rows = db(service).prepare("SELECT credit_usd FROM requests ORDER BY id").all() as Array<{ credit_usd: number }>;
    rows.forEach((row, index) => assert.ok(Math.abs(row.credit_usd - charges[index]![1]) < 1e-12, `charge ${index}: ${row.credit_usd}`));
  });
});

describe("the open-models budget is shared", () => {
  it("Kimi's spend counts against the same weekly budget as DeepSeek's", async () => {
    // A $0.50 open-models week; a Kimi request that costs it all at Kimi's prices.
    const { service, token } = await member({ ...LIQUID_ON, DEEPSEEK_WEEKLY_USD_CAP: "0.5", LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(240_000, 0), 0.1));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const me = (await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as { budgets: { deepseek: { spentUsd: number; usdPerWeek: number } } };
    assert.ok(me.budgets.deepseek.spentUsd >= 0.5, `spent ${me.budgets.deepseek.spentUsd}`);
    const deepseek = await chat(service, token, MODEL);
    assert.equal(deepseek.status, 402);
    assert.equal((await errorOf(deepseek)).code, "quota_exceeded");
    const kimi = await chat(service, token, KIMI);
    assert.equal(kimi.status, 402);
    assert.equal((await errorOf(kimi)).code, "quota_exceeded");
  });
});

describe("dl Pro and the shared open-models budget", () => {
  const SECRET = "whsec_test_0123456789abcdef";
  const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_PRICE_TOPUP: "price_topup123" };

  async function makePro(service: Service, githubId: number): Promise<void> {
    const at = Math.floor(service.clock.now / 1000);
    const object = { id: `cs_pro_${githubId}`, object: "checkout.session", mode: "subscription", client_reference_id: String(githubId), customer: `cus_${githubId}`, subscription: `sub_${githubId}`, payment_status: "paid", amount_subtotal: 700, amount_total: 700, metadata: { github_id: String(githubId), product: "pro" } };
    const body = JSON.stringify({ id: `evt_pro_${githubId}`, object: "event", type: "checkout.session.completed", created: at, data: { object } });
    const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(SECRET, at, body) } });
    assert.equal(response.status, 200, await response.clone().text());
  }

  it("gives Pro 4x the open-models budget whichever open model spends it, Kimi included", async () => {
    // A $0.50 free open-models week, so Pro's is $2; each Kimi request here costs $0.60.
    const { service, token } = await member({ ...BILLING, ...LIQUID_ON, DEEPSEEK_WEEKLY_USD_CAP: "0.5", LIQUID_PERSON_WEEKLY_USD: "none" });
    await makePro(service, 100);
    service.setLiquid(() => liquidCompletion(luminalUsage(240_000, 0), 0.1));
    const me = async () => ((await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as { plan: string; budgets: { deepseek: { spentUsd: number; usdPerWeek: number } } });
    assert.equal((await me()).plan, "pro");
    assert.equal((await me()).budgets.deepseek.usdPerWeek, 2);
    // Past the free $0.50, Pro still gets Kimi and DeepSeek from the one budget.
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.ok((await me()).budgets.deepseek.spentUsd > 0.5);
  });

  it("with every plan let in, still holds Pro to the provider's opt-in cap", async () => {
    const { service, token } = await member({ ...BILLING, ...LIQUID_ON, LIQUID_PERSON_WEEKLY_USD: "0.001" });
    await makePro(service, 100);
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.002));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const capped = await chat(service, token, KIMI);
    assert.equal(capped.status, 402);
    assert.equal((await errorOf(capped)).reason, "person_cap");
    assert.equal((await chat(service, token, MODEL)).status, 200);
  });
});

describe("Kimi is a dl Pro perk (providerPlans.liquid \"pro\", the default)", () => {
  const SECRET = "whsec_test_0123456789abcdef";
  const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_PRICE_TOPUP: "price_topup123" };
  /** Liquid on with the default plans ("pro") and the default $0.25 ration. */
  const PRO_ONLY = { LIQUID_INFERENCE_API_KEY: LIQUID_KEY, LIQUID_STATUS: "on" };
  const PERK = "Kimi K3.1 Pro is a dl Pro perk: about 140K tokens a week, then DeepSeek. Upgrade: https://dl.new/account";

  async function makePro(service: Service, githubId: number): Promise<void> {
    const at = Math.floor(service.clock.now / 1000);
    const object = { id: `cs_pro_${githubId}`, object: "checkout.session", mode: "subscription", client_reference_id: String(githubId), customer: `cus_${githubId}`, subscription: `sub_${githubId}`, payment_status: "paid", amount_subtotal: 700, amount_total: 700, metadata: { github_id: String(githubId), product: "pro" } };
    const body = JSON.stringify({ id: `evt_pro_${githubId}`, object: "event", type: "checkout.session.completed", created: at, data: { object } });
    const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(SECRET, at, body) } });
    assert.equal(response.status, 200, await response.clone().text());
  }

  const meOf = async (service: Service, token: string) => (await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as Record<string, any>;
  const refusals = (service: Service) => db(service).prepare("SELECT reason, client, n FROM refusals_daily WHERE reason LIKE 'provider_limit:%' ORDER BY reason").all().map((row) => ({ ...row }));
  const seen = (service: Service) => (db(service).prepare("SELECT n FROM pro_funnel_daily WHERE step = 'seen'").get() as { n: number } | undefined)?.n ?? 0;

  it("refuses a free account with the perk, its size and the Upgrade link; counts it once a day as a Pro prompt seen", async () => {
    const { service, token } = await member({ ...BILLING, ...PRO_ONLY });
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.deepEqual(
      { code: error.code, reason: error.reason, message: error.message, alternative: error.alternative, provider: error.provider, plans: error.plans, approxTokensPerWeek: error.approxTokensPerWeek, upgradeUrl: error.upgradeUrl, resetsAt: error.resetsAt },
      { code: "provider_limit", reason: "pro_only", message: PERK, alternative: MODEL, provider: "liquid", plans: "pro", approxTokensPerWeek: 140_000, upgradeUrl: "https://dl.new/account", resetsAt: null },
    );
    assert.equal(service.calls.liquid.length, 0);
    await chat(service, token, KIMI);
    assert.deepEqual(refusals(service), [{ reason: "provider_limit:pro_only", client: "autopilot", n: 2 }]);
    assert.equal(seen(service), 1, "the funnel counts a person once a day");
    // Not listed for them, and Liquid is retired from the public provider list; /v1/me still states the perk upfront.
    assert.ok(!(await listed(service, token)).includes(KIMI));
    const me = await meOf(service, token);
    assert.deepEqual(me.proModels, [
      { id: KIMI, name: "Kimi K3.1 Pro", provider: "liquid", access: "pro", available: false, usdPerWeek: 0.25, approxTokensPerWeek: 140_000, ration: null, text: "Kimi K3.1 Pro is a dl Pro perk: about 140K tokens a week, then DeepSeek." },
    ]);
    const providers = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; access: string }> }> };
    assert.deepEqual(providers.providers.map((provider) => provider.id), ["openai", "luminal"]);
    assert.ok(!providers.providers.some((provider) => provider.models.some((model) => model.id === KIMI)));
    // DeepSeek is untouched.
    assert.equal((await chat(service, token, MODEL)).status, 200);
  });

  it("without Pro on offer, a free account is told it's Pro only, with no Upgrade link and no funnel count", async () => {
    const { service, token } = await member({ ...PRO_ONLY, PRO_OFFERED: "false" });
    const error = await errorOf(await chat(service, token, KIMI));
    assert.equal(error.reason, "pro_only");
    assert.equal(error.message, `Kimi K3.1 Pro is for dl Pro subscribers only. Use ${MODEL} instead: /model.`);
    assert.equal(error.upgradeUrl, null);
    assert.equal(seen(service), 0);
  });

  it("serves Pro up to the weekly ration, shows what is left, then refuses with the reset day and DeepSeek", async () => {
    const { service, token } = await member({ ...BILLING, ...PRO_ONLY });
    await makePro(service, 100);
    // Each Kimi request is charged $0.10 of the $0.25 ration.
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.1));
    const before = await meOf(service, token);
    assert.equal(before.proModels[0].available, true);
    assert.equal(before.proModels[0].ration.approxTokensLeft, 140_000);
    assert.equal(before.proModels[0].text, "Kimi K3.1 Pro with dl Pro: about 140K of 140K tokens left this week (resets Monday 9 Nov, 00:00 UTC).");
    const models = (await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<Record<string, any>> };
    const kimi = models.data.find((model) => model.id === KIMI)!;
    assert.equal(kimi.access, "pro");
    assert.equal(kimi.ration.usdPerWeek, 0.25);
    assert.equal(kimi.ration.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const middle = await meOf(service, token);
    assert.equal(middle.proModels[0].ration.remainingUsd, 0.15);
    assert.equal(middle.proModels[0].ration.approxTokensLeft, 86_000);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const capped = await chat(service, token, KIMI);
    assert.equal(capped.status, 402);
    const error = await errorOf(capped);
    assert.equal(error.reason, "person_cap");
    assert.equal(error.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.equal(error.message, "You've used this week's Kimi K3.1 Pro with dl Pro (about 140K tokens a week). It resets on Monday 9 Nov, 00:00 UTC; DeepSeek keeps working: /model.");
    assert.equal(service.calls.liquid.length, 3);
    assert.ok(!(await listed(service, token)).includes(KIMI));
    assert.equal((await meOf(service, token)).proModels[0].text, "Kimi K3.1 Pro: this week's dl Pro ration is used up. It resets on Monday 9 Nov, 00:00 UTC; DeepSeek keeps working.");
    assert.deepEqual(refusals(service), [{ reason: "provider_limit:person_cap", client: "autopilot", n: 1 }]);
    assert.equal(seen(service), 0, "Pro isn't shown a Pro prompt");
    assert.equal((await chat(service, token, MODEL)).status, 200);
    // Next week the ration is back.
    service.clock.now = Date.parse("2026-11-09T00:00:01Z");
    const fresh = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await chat(service, fresh, KIMI)).status, 200);
  });

  it("lets admins through for testing, past the ration", async () => {
    const { service, admin } = await member(PRO_ONLY);
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.2));
    assert.ok((await listed(service, admin)).includes(KIMI));
    for (let i = 0; i < 3; i++) assert.equal((await chat(service, admin, KIMI)).status, 200);
    assert.equal((await meOf(service, admin)).proModels[0].available, true);
  });

  it("\"all\" lets free accounts in, each held to the per-person cap", async () => {
    const { service, token, admin } = await member({ ...PRO_ONLY, LIQUID_PERSON_WEEKLY_USD: "0.15" });
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerPlans.liquid": "all" } })).status, 200);
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.1));
    const models = (await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<Record<string, any>> };
    assert.equal(models.data.find((model) => model.id === KIMI)?.access, "opt-in");
    assert.deepEqual((await meOf(service, token)).proModels, []);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const capped = await errorOf(await chat(service, token, KIMI));
    assert.equal(capped.reason, "person_cap");
    assert.match(capped.message, /^You've used this week's free Kimi K3\.1 Pro \(about [\d.]+K tokens a week\)\. It resets on Monday \d+ \w+, 00:00 UTC\. Use deepseek\/deepseek-v4\.1-flash-1017 instead: \/model\.$/);
    assert.equal(capped.plans, undefined);
  });

  it("takes only \"pro\" or \"all\"", () => {
    assert.deepEqual(parseSettingsUpdate({ "providerPlans.liquid": "all" }), { changes: [{ key: "providerPlans.liquid", value: "all" }] });
    assert.ok("error" in parseSettingsUpdate({ "providerPlans.liquid": "free" }));
    assert.throws(() => readFreeConfig({ ...BASE_ENV, LIQUID_PLANS: "everyone" }), /LIQUID_PLANS must be "pro" or "all"/);
    assert.equal(providerSettings(readFreeConfig(BASE_ENV), "liquid").plans, "pro");
  });

  it("registryBlock: pro_only for a free account after the provider-wide blocks, before the ration", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...PRO_ONLY, LIQUID_WEEKLY_CREDIT_USD: "5" });
    const kimi = modelById(KIMI)!;
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0, "free"), "pro_only");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: { liquid: 5 } }, 0, "free"), "weekly_budget");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0, "pro"), undefined);
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0.25, "pro"), "person_cap");
    assert.equal(registryBlock({ ...config, "providerOptIn.liquid": false }, kimi, { usedUsd: {}, weekUsd: {} }, 0.25, "pro"), "person_cap", "the ration holds even when not opt-in");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }), undefined, "admins");
  });
});

describe("opt-in cap", () => {
  it("holds one person to the per-person weekly Liquid spend, then hides Kimi and points at DeepSeek", async () => {
    const { service, token, admin } = await member({ ...LIQUID_ON, LIQUID_PERSON_WEEKLY_USD: "0.001" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.002));
    const models = (await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<{ id: string; access: string }> };
    assert.equal(models.data.find((model) => model.id === KIMI)?.access, "opt-in");
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const capped = await chat(service, token, KIMI);
    assert.equal(capped.status, 402);
    const error = await errorOf(capped);
    assert.deepEqual(
      { code: error.code, reason: error.reason, alternative: error.alternative, family: error.family, provider: error.provider, resetsAt: error.resetsAt },
      { code: "provider_limit", reason: "person_cap", alternative: MODEL, family: "deepseek", provider: "liquid", resetsAt: "2026-11-09T00:00:00.000Z" },
    );
    assert.ok(!(await listed(service, token)).includes(KIMI));
    assert.equal(service.calls.liquid.length, 1);
    // DeepSeek still works, and another person (here the admin) isn't held by alice's spend.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal((await chat(service, admin, KIMI)).status, 200);
  });

  it("stops everyone at the provider's weekly budget, admins' spend left out of it", async () => {
    const { service, token, admin } = await member({ ...LIQUID_ON, LIQUID_WEEKLY_CREDIT_USD: "0.003", LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.002));
    assert.equal((await chat(service, admin, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const stopped = await chat(service, token, KIMI);
    assert.equal(stopped.status, 402);
    assert.equal((await errorOf(stopped)).reason, "weekly_budget");
  });
});

describe("out of credit", () => {
  it("hides the provider's models and answers 402 with DeepSeek as the alternative", async () => {
    const { service, token, admin } = await member({ ...LIQUID_ON, LIQUID_CREDIT_USD: "0.003", LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.004));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.ok(!(await listed(service, token)).includes(KIMI));
    assert.ok(!(await listed(service, admin)).includes(KIMI), "admins too: there's no credit");
    for (const caller of [token, admin]) {
      const refused = await chat(service, caller, KIMI);
      assert.equal(refused.status, 402);
      const error = await errorOf(refused);
      assert.equal(error.code, "provider_limit");
      assert.equal(error.reason, "out_of_credit");
      assert.equal(error.alternative, MODEL);
      assert.equal(error.resetsAt, null);
    }
    assert.equal(service.calls.liquid.length, 1);
    const providers = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; status: string }> }> };
    assert.deepEqual(providers.providers.map((provider) => provider.id), ["openai", "luminal"]);
    assert.ok(!providers.providers.some((provider) => provider.models.some((model) => model.id === KIMI)));
    // Raising the credit after a top-up brings it back.
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerCredit.liquid": 100 } })).status, 200);
    assert.ok((await listed(service, token)).includes(KIMI));
  });

  it("registryBlock says why, in order", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...LIQUID_ON, LIQUID_CREDIT_USD: "10", LIQUID_WEEKLY_CREDIT_USD: "5", LIQUID_PERSON_WEEKLY_USD: "1" });
    const kimi = modelById(KIMI)!;
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0), undefined);
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 1), "person_cap");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: { liquid: 5 } }, 0), "weekly_budget");
    assert.equal(registryBlock(config, kimi, { usedUsd: { liquid: 10 }, weekUsd: { liquid: 5 } }, 1), "out_of_credit");
    assert.equal(registryBlock({ ...config, liquidApiKey: undefined }, kimi, { usedUsd: {}, weekUsd: {} }), "no_key");
    assert.equal(registryBlock(config, modelById(MODEL)!, { usedUsd: { liquid: 99 }, weekUsd: {} }), undefined, "never DeepSeek");
  });
});

describe("credit alerts at 50/70/80/100%", () => {
  it("alerts once per threshold as Liquid's credit is used", async () => {
    const { service, token } = await member({ ...LIQUID_ON, LIQUID_CREDIT_USD: "1", LIQUID_WEEKLY_CREDIT_USD: "none", LIQUID_PERSON_WEEKLY_USD: "none" });
    for (const charge of [0.5, 0.05, 0.2, 0.1, 0.05]) {
      service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), charge));
      assert.equal((await chat(service, token, KIMI)).status, 200);
    }
    const liquid = alertTexts(service).filter((text) => text.includes("Liquid Inference credit used"));
    assert.equal(liquid.length, 3, liquid.join("\n"));
    assert.match(liquid[0]!, /\$0\.50 of the \$1 Liquid Inference credit used \(50%\)/);
    assert.match(liquid[1]!, /\$0\.75 of the \$1 Liquid Inference credit used \(75%\)\. Time to ask for more credit\./);
    assert.match(liquid[1]!, /providerCredit\.liquid/);
    assert.match(liquid[2]!, /\$0\.85 of the \$1 Liquid Inference credit used \(85%\)\. Time to ask for more credit\./);
  });

  it("a raised balance re-arms them", async () => {
    const { service, token, admin } = await member({ ...LIQUID_ON, LIQUID_CREDIT_USD: "1", LIQUID_WEEKLY_CREDIT_USD: "none", LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.75));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerCredit.liquid": 1.1 } })).status, 200);
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.05));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const liquid = alertTexts(service).filter((text) => text.includes("Liquid Inference credit used"));
    assert.equal(liquid.length, 2, liquid.join("\n"));
    assert.match(liquid[1]!, /\$0\.80 of the \$1\.10 Liquid Inference credit used \(73%\)/);
  });

  it("puts Liquid's credit in the daily digest once it's on", async () => {
    const { service, token } = await member({ ...LIQUID_ON, LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 2));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    service.clock.now += 86_400_000;
    await scheduled(service, "0 1 * * *");
    const digest = alertTexts(service).find((text) => text.includes("daily digest"))!;
    assert.match(digest, /Liquid Inference credit left: \$98 of \$100 \(\$2 of \$25 this week; on\)/);
  });
});

/** A Liquid stream that takes 400 ms to its first token and 1 s for 100 tokens after it. */
function timedStream(service: Service, completionTokens = 100): Response {
  const encoder = new TextEncoder();
  const chunks = [
    { delay: 400, data: { choices: [{ index: 0, delta: { content: "1, 2, 3" } }] } },
    { delay: 1000, data: { choices: [], usage: luminalUsage(20, completionTokens), exchange: exchangeBlock(0.001) } },
  ];
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[index++];
        if (!next) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
          return;
        }
        service.clock.now += next.delay;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(next.data)}\n\n`));
      },
    }, { highWaterMark: 0 }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("speed probes", () => {
  it("sends one tiny stream per model that can serve, and records time to first token and tokens a second", async () => {
    const { service, admin } = await member(LIQUID_ON);
    service.setLiquid(() => timedStream(service));
    service.setLuminal(() => timedStream(service, 50));
    service.setOpenAI(() => Response.json({ error: { message: "busy" } }, { status: 503 }));
    // The top of an hour: the pricey models (Astra, Kimi) are probed too.
    const at = Date.parse("2026-11-04T13:00:00.000Z");
    service.clock.now = at;
    await scheduled(service, PROBE_CRON, at);
    assert.deepEqual(service.calls.liquid.map((call) => call.body.model), ["kimi-k3.1-pro", "glm-5.3-flash"]);
    const probe = service.calls.liquid[0]!.body;
    assert.equal(probe.max_tokens, PROBE_MAX_TOKENS);
    assert.equal(probe.stream, true);
    assert.deepEqual(probe.messages, [{ role: "user", content: PROBE_PROMPT }]);
    assert.deepEqual((probe.exchange as Record<string, unknown>).privacy, { retention: "none" });
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openai.length, 3, "Luna, Sol and Astra");
    const rows = db(service).prepare("SELECT at, provider, model, ok, ttft_ms, tokens_per_second, cost_usd, error FROM provider_probes ORDER BY model").all() as Array<Record<string, any>>;
    const kimi = rows.find((row) => row.model === KIMI)!;
    assert.deepEqual({ ok: kimi.ok, ttft: kimi.ttft_ms, tps: kimi.tokens_per_second, cost: kimi.cost_usd }, { ok: 1, ttft: 400, tps: 100, cost: 0.001 });
    // The seller and the exchange's own timing are kept beside ours.
    const reported = db(service).prepare("SELECT seller, reported_ttft_ms, reported_tps FROM provider_probes WHERE model = ?").get(KIMI) as Record<string, unknown>;
    assert.deepEqual({ ...reported }, { seller: "deeprelay", reported_ttft_ms: 4012, reported_tps: 61.5 });
    assert.equal(rows.filter((row) => row.provider === "openai").every((row) => row.ok === 0 && row.error === "http_503"), true);
    // Probes aren't anyone's usage: no request rows, but the cost is on Liquid's credit.
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number }).n, 0);
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: await adminCookie(service) } })).json()) as { providers: Array<Record<string, any>>; probes: Array<Record<string, any>> };
    const liquid = view.providers.find((provider) => provider.id === "liquid")!;
    assert.equal(liquid.usedUsd, 0.002);
    assert.equal(liquid.probeWeekUsd, 0.002);
    assert.equal(liquid.leftUsd, 99.998);
    assert.equal(view.probes.length, rows.length);
    // The public endpoint shows the probe's numbers while there's no real traffic; retired Liquid is not public.
    const pub = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<Record<string, any>> }> };
    assert.equal(pub.providers.some((provider) => provider.id === "liquid"), false);
    const deepseekPublic = pub.providers.find((provider) => provider.id === "luminal")!.models.find((model) => model.id === MODEL)!;
    const luminalRow = rows.find((row) => row.provider === "luminal")!;
    assert.deepEqual(
      { tps: deepseekPublic.tokensPerSecond, ttft: deepseekPublic.ttftMs, success: deepseekPublic.successRate24h, at: deepseekPublic.measuredAt },
      { tps: 50, ttft: 400, success: 1, at: new Date(luminalRow.at).toISOString() },
    );
  });

  it("probes pricey models only at the top of the hour, and skips paused or spent providers", async () => {
    const { service } = await member({ LIQUID_INFERENCE_API_KEY: LIQUID_KEY });
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "1" } }] }), JSON.stringify({ choices: [], usage: luminalUsage(20, 5) })]));
    const at = Date.parse("2026-11-04T13:10:00.000Z");
    service.clock.now = at;
    await scheduled(service, PROBE_CRON, at);
    assert.equal(service.calls.liquid.length, 0, "Liquid is paused by default");
    assert.deepEqual(
      service.calls.openai.map((call) => call.body.model),
      ["gpt-6-luna", "gpt-6.1-sol"],
      "Astra only hourly",
    );
    assert.equal(service.calls.luminal.length, 1);
  });

  it("is off with the speedProbes setting", async () => {
    const { service } = await member({ ...LIQUID_ON, SPEED_PROBES: "false" });
    await scheduled(service, PROBE_CRON);
    assert.equal(service.calls.liquid.length + service.calls.luminal.length + service.calls.openai.length, 0);
  });

  it("skips a provider out of credit", async () => {
    const { service, token } = await member({ ...LIQUID_ON, LIQUID_CREDIT_USD: "0.001", LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.002));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const before = service.calls.liquid.length;
    const at = Date.parse("2026-11-04T13:00:00.000Z");
    await scheduled(service, PROBE_CRON, at);
    assert.equal(service.calls.liquid.length, before);
  });
});

describe("GET /v1/providers", () => {
  it("returns exactly the contract: no auth, CORS for anyone, cached a minute", async () => {
    const { service } = await member({ ...LIQUID_ON, DEEPINFRA_API_KEY: "di_test_secret", DEEPINFRA_STATUS: "on" });
    const response = await service.request("GET", "/v1/providers", { ip: ip() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("cache-control"), "public, max-age=60");
    const body = (await response.json()) as Record<string, any>;
    assert.deepEqual(Object.keys(body), ["updatedAt", "providers"]);
    assert.equal(body.updatedAt, new Date(service.clock.now).toISOString());
    assert.deepEqual(
      body.providers.map((provider: Record<string, unknown>) => provider.id),
      ["openai", "luminal", "deepinfra"],
    );
    const deepinfra = body.providers[2];
    assert.deepEqual(deepinfra, {
      id: "deepinfra",
      name: "DeepInfra",
      website: "https://deepinfra.com/",
      url: "https://deepinfra.com/?utm_source=dl.new&utm_medium=referral&utm_campaign=providers",
      logo: "/logos/deepinfra.svg",
      models: [
        {
          id: KIMI,
          name: "Kimi K3.1 Pro",
          family: "kimi",
          contextWindow: 1_048_576,
          access: "opt-in",
          clients: ["autopilot", "opencode", "pi", "codex", "grok"],
          status: "on",
          tokensPerSecond: null,
          ttftMs: null,
          successRate24h: null,
          measuredAt: null,
        },
        {
          // Free for everyone on DeepInfra, whose other model is Pro-only; no backup without Open Relay's key.
          id: GLM_FLASH,
          name: "GLM 5.3 Flash",
          family: "glm",
          contextWindow: 1_048_576,
          access: "free",
          clients: ["autopilot", "opencode", "pi", "codex", "grok"],
          status: "on",
          tokensPerSecond: null,
          ttftMs: null,
          successRate24h: null,
          measuredAt: null,
        },
        {
          id: HY4,
          name: "Hy4 Flash",
          family: "hy4",
          contextWindow: 1_048_576,
          access: "free",
          clients: ["autopilot", "opencode", "pi", "codex", "grok"],
          status: "on",
          tokensPerSecond: null,
          ttftMs: null,
          successRate24h: null,
          measuredAt: null,
        },
      ],
    });
    const deepseek = body.providers[1].models[0];
    assert.deepEqual([deepseek.id, deepseek.family, deepseek.access, deepseek.clients, deepseek.status], [MODEL, "deepseek", "free", ["autopilot", "claude-code", "opencode", "pi", "codex", "grok"], "on"]);
    assert.deepEqual(deepseek.backups.map((backup: Record<string, any>) => [backup.provider, backup.status]), [["deepinfra", "on"]]);
    // GPT-6 stays listed as trusted, in Autopilot only (gpt6Clients "autopilot").
    assert.deepEqual(
      body.providers[0].models.map((model: Record<string, unknown>) => [model.id, model.family, model.access, model.clients]),
      [
        ["gpt-6-luna", "gpt6", "trusted", ["autopilot"]],
        ["gpt-6.1-sol", "gpt6", "trusted", ["autopilot"]],
        ["gpt-6-astra", "gpt6", "trusted", ["autopilot"]],
      ],
    );
    for (const provider of body.providers) {
      assert.deepEqual(Object.keys(provider), ["id", "name", "website", "url", "logo", "models"]);
      for (const model of provider.models) {
        const base = ["id", "name", "family", "contextWindow", "access", "clients", "status", "tokensPerSecond", "ttftMs", "successRate24h", "measuredAt"];
        assert.deepEqual(Object.keys(model), model.backups === undefined ? base : [...base, "backups"]);
      }
    }
    const preflight = await service.request("OPTIONS", "/v1/providers", { ip: ip() });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  });

  it("never shows keys, credit, spend or terms", async () => {
    const { service, token } = await member({ ...LIQUID_ON, LIQUID_CREDIT_USD: "123.45", LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 0.0789));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    service.clock.now += 61_000;
    const text = await (await service.request("GET", "/v1/providers", { ip: ip() })).text();
    for (const secret of [LIQUID_KEY, "sk-openai-test", "lum-test", "sk-or-test", "123.45", "0.0789", "credit", "usd", "deeprelay", "price", "allow"]) {
      assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `public output has ${secret}`);
    }
  });

  it("uses real traffic once a model has enough of it", async () => {
    const { service, token } = await member(LIQUID_ON);
    const ttft = 300;
    service.setLuminal(() => {
      service.clock.now += ttft;
      return sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] }), JSON.stringify({ choices: [], usage: luminalUsage(100, 200) })]);
    });
    for (let index = 0; index < 20; index++) {
      const response = await chat(service, token, MODEL, { stream: true });
      await response.text();
    }
    const body = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<Record<string, any>> }> };
    const deepseek = body.providers.find((provider) => provider.id === "luminal")!.models[0]!;
    assert.equal(deepseek.successRate24h, 1);
    assert.equal(deepseek.ttftMs, ttft);
  });
});

describe("admin providers", () => {
  it("shows each provider's credit used and left, to admins only", async () => {
    const { service, token, admin } = await member({ ...LIQUID_ON, LIQUID_PERSON_WEEKLY_USD: "none" });
    service.setLiquid(() => liquidCompletion(luminalUsage(100, 10), 1.5));
    service.setOpenRouter(() => completion(usage(100, 10)));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    // ENG-410: a person's device-flow token is never an admin credential.
    assert.equal((await service.request("GET", "/v1/admin/providers", { token })).status, 401);
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: await adminCookie(service) } })).json()) as { providers: Array<Record<string, any>> };
    const liquid = view.providers.find((provider) => provider.id === "liquid")!;
    assert.deepEqual(
      { balance: liquid.balanceUsd, used: liquid.usedUsd, left: liquid.leftUsd, week: liquid.userWeekUsd, free: liquid.freeWeekUsd, weekly: liquid.weeklyBudgetUsd, status: liquid.status },
      { balance: 100, used: 1.5, left: 98.5, week: 1.5, free: 1.5, weekly: 25, status: "on" },
    );
    assert.deepEqual(
      view.providers.map((provider) => provider.id),
      ["openai", "luminal", "liquid", "openrelay", "deepinfra", "fireworks", "autoloops"],
    );
  });
});
