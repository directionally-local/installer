import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, adminSignIn, completion, createService, luminalUsage, MODEL, openaiResponse, openRelayCompletion, openRelayUsage, responsesUsage, sse, usage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { FREE_MODELS, modelById } from "../src/models.js";
import { PROBE_CRON, PROBE_MAX_TOKENS, PROBE_PROMPT } from "../src/probes.js";
import { PROVIDERS, providerSettings, registryBlock } from "../src/providers.js";
import { parseSettingsUpdate } from "../src/runtime-config.js";
import { signatureHeader } from "../src/stripe.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * The provider registry (providers.ts): OpenAI and Luminal moved into it unchanged, Open Relay,
 * DeepInfra, Fireworks and Autoloops as registry providers (Kimi K3.1 Pro, Hy4.1 Flash and
 * GLM 5.3 Flash), the shared open-models budget, the per-person cap, out-of-credit hiding, the
 * 80% alert, the speed probes, and the public GET /v1/providers.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const GLM_FLASH = "z-ai/glm-5.3-flash";
const HY4 = "tencent/hy4.1-flash";
const RELAY_KEY = "or-architect-test-secret";
const HOOK = "https://alerts.test/hook";
/** Open Relay with a key and on, for every plan. */
const RELAY_ON = { OPENRELAY_API_KEY: RELAY_KEY, OPENRELAY_STATUS: "on", OPENRELAY_PLANS: "all" };
const DEEPINFRA_ON = { DEEPINFRA_API_KEY: "di-test-secret", DEEPINFRA_STATUS: "on" };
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
        ["openrelay", "registry", "OPENRELAY_API_KEY"],
        ["deepinfra", "registry", "DEEPINFRA_API_KEY"],
        ["relace", "registry", "RELACE_API_KEY"],
        ["inferact", "registry", "INFERACT_API_KEY"],
        ["fireworks", "registry", "FIREWORKS_API_KEY"],
        ["autoloops", "registry", "AUTOLOOPS_API_KEY"],
        ["openrouter", "registry", "OPENROUTER_API_KEY"],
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

  it("serves DeepSeek on Luminal and GPT-6 on OpenAI as before, with Open Relay configured too", async () => {
    const { service, token } = await member(RELAY_ON);
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    service.setOpenAI(() => openaiResponse(responsesUsage(100, 10)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal((await chat(service, token, "gpt-6-luna")).status, 200);
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openai.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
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

  it("without an Open Relay key, the launch models are still offered on DeepInfra and Kimi stays a Pro perk", async () => {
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

  it("puts Kimi, GLM 5.3 Flash and Hy4 in the open-models budget", () => {
    for (const id of [KIMI, GLM_FLASH, HY4]) {
      const model = modelById(id)!;
      assert.equal(model.family, "deepseek", `${id} spends the open-models budget`);
      assert.equal(model.pool, "deepseek");
    }
    // Kimi K3.1 Pro on Open Relay (DeepInfra its backup); GLM 5.3 Flash and Hy4 on DeepInfra.
    assert.deepEqual([modelById(KIMI)!.provider, modelById(KIMI)!.upstreamModel], ["openrelay", "openrelay/kimi-k3.1-pro"]);
    assert.deepEqual([modelById(GLM_FLASH)!.provider, modelById(GLM_FLASH)!.upstreamModel], ["deepinfra", "zai-org/GLM-5.3-Flash"]);
    assert.deepEqual(new Set(FREE_MODELS.map((model) => model.family)), new Set(["gpt6", "deepseek"]), "no new budget");
  });
});

describe("the open-models budget is shared", () => {
  it("GLM 5.3 Flash's spend counts against the same weekly budget as DeepSeek's", async () => {
    // A $0.50 open-models week; a GLM 5.3 Flash request (4M input tokens at $0.15/M = $0.60) costs it all.
    const { service, token } = await member({ ...DEEPINFRA_ON, DEEPSEEK_WEEKLY_USD_CAP: "0.5" });
    service.setDeepInfra(() => completion(luminalUsage(4_000_000, 0)));
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    const me = (await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as { budgets: { deepseek: { spentUsd: number; usdPerWeek: number } } };
    assert.ok(me.budgets.deepseek.spentUsd >= 0.5, `spent ${me.budgets.deepseek.spentUsd}`);
    const deepseek = await chat(service, token, MODEL);
    assert.equal(deepseek.status, 402);
    assert.equal((await errorOf(deepseek)).code, "quota_exceeded");
    const glm = await chat(service, token, GLM_FLASH);
    assert.equal(glm.status, 402);
    assert.equal((await errorOf(glm)).code, "provider_limit");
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
    // A $0.50 free open-models week, so Pro's is $2; each Kimi request here costs $0.50.
    const { service, token } = await member({ ...BILLING, ...RELAY_ON, DEEPSEEK_WEEKLY_USD_CAP: "0.5", OPENRELAY_PERSON_WEEKLY_USD: "none" });
    await makePro(service, 100);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(240_000, 0), 100_000_000));
    const me = async () => ((await (await service.request("GET", "/v1/me", { token, ip: ip() })).json()) as { plan: string; budgets: { deepseek: { spentUsd: number; usdPerWeek: number } } });
    assert.equal((await me()).plan, "pro");
    assert.equal((await me()).budgets.deepseek.usdPerWeek, 2);
    // Past the free $0.50, Pro still gets Kimi and DeepSeek from the one budget.
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.ok((await me()).budgets.deepseek.spentUsd > 0.5);
  });

  it("with every plan let in, still holds Pro to the provider's per-person cap", async () => {
    const { service, token } = await member({ ...BILLING, ...RELAY_ON, KIMI_PERSON_WEEKLY_USD: "0.001" });
    await makePro(service, 100);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(1_000, 10), 2_000_000));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const capped = await chat(service, token, KIMI);
    assert.equal(capped.status, 402);
    assert.equal((await errorOf(capped)).reason, "person_cap");
    assert.equal((await chat(service, token, MODEL)).status, 200);
  });
});

describe("Kimi is a dl Pro perk (models.ts plans \"pro\")", () => {
  const SECRET = "whsec_test_0123456789abcdef";
  const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_PRICE_TOPUP: "price_topup123" };
  /** Open Relay on; Kimi's own per-person cap defaults to $0.25 a week. */
  const PRO_ONLY = { OPENRELAY_API_KEY: RELAY_KEY, OPENRELAY_STATUS: "on" };
  const PERK = "Kimi K3.1 is a dl Pro perk: about 330K tokens a week, then DeepSeek. Upgrade: https://dl.new/account";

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
      { code: "provider_limit", reason: "pro_only", message: PERK, alternative: MODEL, provider: "openrelay", plans: "pro", approxTokensPerWeek: 330_000, upgradeUrl: "https://dl.new/account", resetsAt: null },
    );
    assert.equal(service.calls.openrelay.length, 0);
    await chat(service, token, KIMI);
    assert.deepEqual(refusals(service), [{ reason: "provider_limit:pro_only", client: "autopilot", n: 2 }]);
    assert.equal(seen(service), 1, "the funnel counts a person once a day");
    // Not listed for them; /v1/me still states the perk upfront, and /v1/providers lists it as pro.
    assert.ok(!(await listed(service, token)).includes(KIMI));
    const me = await meOf(service, token);
    assert.deepEqual(me.proModels, [
      { id: KIMI, name: "Kimi K3.1", provider: "openrelay", access: "pro", available: false, usdPerWeek: 0.25, approxTokensPerWeek: 330_000, ration: null, text: "Kimi K3.1 is a dl Pro perk: about 330K tokens a week, then DeepSeek." },
    ]);
    const providers = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; access: string }> }> };
    const relay = providers.providers.find((provider) => provider.id === "openrelay")!;
    assert.deepEqual(relay.models.map((model) => [model.id, model.access]), [[KIMI, "pro"], [GLM_FLASH, "plan"]]);
    // DeepSeek is untouched.
    assert.equal((await chat(service, token, MODEL)).status, 200);
  });

  it("without Pro on offer, a free account is told it's Pro only, with no Upgrade link and no funnel count", async () => {
    const { service, token } = await member({ ...PRO_ONLY, PRO_OFFERED: "false" });
    const error = await errorOf(await chat(service, token, KIMI));
    assert.equal(error.reason, "pro_only");
    assert.equal(error.message, `Kimi K3.1 is for dl Pro subscribers only. Use ${MODEL} instead: /model.`);
    assert.equal(error.upgradeUrl, null);
    assert.equal(seen(service), 0);
  });

  it("serves Pro up to the weekly ration, shows what is left, then refuses with the reset day and DeepSeek", async () => {
    const { service, token } = await member({ ...BILLING, ...PRO_ONLY });
    await makePro(service, 100);
    // Each Kimi request is charged $0.10 of the $0.25 ration.
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10), 100_000_000));
    const before = await meOf(service, token);
    assert.equal(before.proModels[0].available, true);
    assert.equal(before.proModels[0].ration.approxTokensLeft, 330_000);
    assert.equal(before.proModels[0].text, "Kimi K3.1 with dl Pro: about 330K of 330K tokens left this week (resets Monday 9 Nov, 00:00 UTC).");
    const models = (await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<Record<string, any>> };
    const kimi = models.data.find((model) => model.id === KIMI)!;
    assert.equal(kimi.access, "pro");
    assert.equal(kimi.ration.usdPerWeek, 0.25);
    assert.equal(kimi.ration.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const middle = await meOf(service, token);
    assert.equal(middle.proModels[0].ration.remainingUsd, 0.15);
    assert.equal(middle.proModels[0].ration.approxTokensLeft, 200_000);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.equal((await chat(service, token, KIMI)).status, 200);
    const capped = await chat(service, token, KIMI);
    assert.equal(capped.status, 402);
    const error = await errorOf(capped);
    assert.equal(error.reason, "person_cap");
    assert.equal(error.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.equal(error.message, "You've used this week's Kimi K3.1 with dl Pro (about 330K tokens a week). It resets on Monday 9 Nov, 00:00 UTC; DeepSeek keeps working: /model.");
    assert.equal(service.calls.openrelay.length, 3);
    assert.ok(!(await listed(service, token)).includes(KIMI));
    assert.equal((await meOf(service, token)).proModels[0].text, "Kimi K3.1: this week's dl Pro ration is used up. It resets on Monday 9 Nov, 00:00 UTC; DeepSeek keeps working.");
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
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10), 200_000_000));
    assert.ok((await listed(service, admin)).includes(KIMI));
    for (let i = 0; i < 3; i++) assert.equal((await chat(service, admin, KIMI)).status, 200);
    assert.equal((await meOf(service, admin)).proModels[0].available, true);
  });

  it("takes only \"pro\" or \"all\"", () => {
    assert.deepEqual(parseSettingsUpdate({ "providerPlans.openrelay": "pro" }), { changes: [{ key: "providerPlans.openrelay", value: "pro" }] });
    assert.ok("error" in parseSettingsUpdate({ "providerPlans.openrelay": "free" }));
    assert.throws(() => readFreeConfig({ ...BASE_ENV, OPENRELAY_PLANS: "everyone" }), /OPENRELAY_PLANS must be "pro" or "all"/);
    assert.equal(providerSettings(readFreeConfig(BASE_ENV), "openrelay").plans, "all");
  });

  it("holds Pro to Kimi's own $0.25 cap even when Open Relay's per-person cap is higher", async () => {
    const env = { ...BILLING, ...RELAY_ON, OPENRELAY_PERSON_WEEKLY_USD: "2" };
    const { service, token } = await member(env);
    await makePro(service, 100);
    const me = await meOf(service, token);
    assert.equal(me.proModels[0].usdPerWeek, 0.25);
    assert.equal(me.proModels[0].approxTokensPerWeek, 330_000);
    const { service: freeService, token: freeToken } = await member(env);
    const refused = await chat(freeService, freeToken, KIMI);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.reason, "pro_only");
    assert.equal(error.approxTokensPerWeek, 330_000);
  });

  it("registryBlock: pro_only for a free account after the provider-wide blocks, before the ration", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...PRO_ONLY, OPENRELAY_WEEKLY_CREDIT_USD: "5" });
    const kimi = modelById(KIMI)!;
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0, "free"), "pro_only");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: { openrelay: 5 } }, 0, "free"), "weekly_budget");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0, "pro"), undefined);
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }, 0.25, "pro"), "person_cap");
    assert.equal(registryBlock({ ...config, "providerOptIn.openrelay": false }, kimi, { usedUsd: {}, weekUsd: {} }, 0.25, "pro"), "person_cap", "the ration holds even when not opt-in");
    assert.equal(registryBlock(config, kimi, { usedUsd: {}, weekUsd: {} }), undefined, "admins");
  });
});

describe("opt-in cap", () => {
  it("holds one person to the per-person weekly provider spend, then hides Hy4 and points at DeepSeek", async () => {
    const { service, token, admin } = await member({ ...DEEPINFRA_ON, DEEPINFRA_OPT_IN: "true", DEEPINFRA_PERSON_WEEKLY_USD: "0.001" });
    service.setDeepInfra(() => completion(luminalUsage(20_000, 10)));
    const models = (await (await service.request("GET", "/v1/models", { token, ip: ip() })).json()) as { data: Array<{ id: string; access: string }> };
    assert.equal(models.data.find((model) => model.id === HY4)?.access, "opt-in");
    assert.equal((await chat(service, token, HY4)).status, 200);
    const capped = await chat(service, token, HY4);
    assert.equal(capped.status, 402);
    const error = await errorOf(capped);
    assert.deepEqual(
      { code: error.code, reason: error.reason, alternative: error.alternative, family: error.family, provider: error.provider, resetsAt: error.resetsAt },
      { code: "provider_limit", reason: "person_cap", alternative: MODEL, family: "deepseek", provider: "deepinfra", resetsAt: "2026-11-09T00:00:00.000Z" },
    );
    assert.ok(!(await listed(service, token)).includes(HY4));
    assert.equal(service.calls.deepinfra.length, 1);
    // DeepSeek still works, and another person (here the admin) isn't held by alice's spend.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal((await chat(service, admin, HY4)).status, 200);
  });

  it("stops everyone at the provider's weekly budget, admins' spend left out of it", async () => {
    const { service, token, admin } = await member({ ...DEEPINFRA_ON, DEEPINFRA_WEEKLY_CREDIT_USD: "0.002", DEEPINFRA_PERSON_WEEKLY_USD: "none" });
    service.setDeepInfra(() => completion(luminalUsage(20_000, 10)));
    assert.equal((await chat(service, admin, HY4)).status, 200);
    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.equal((await chat(service, token, HY4)).status, 200);
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS).
    service.clock.now += 2_000;
    const stopped = await chat(service, token, HY4);
    assert.equal(stopped.status, 402);
    assert.equal((await errorOf(stopped)).reason, "weekly_budget");
  });
});

describe("out of credit", () => {
  it("hides the provider's models and answers 402 with DeepSeek as the alternative", async () => {
    const { service, token, admin } = await member({ ...DEEPINFRA_ON, DEEPINFRA_CREDIT_USD: "0.0015", DEEPINFRA_PERSON_WEEKLY_USD: "none" });
    service.setDeepInfra(() => completion(luminalUsage(30_000, 10)));
    assert.equal((await chat(service, token, HY4)).status, 200);
    // ENG-1180: /v1/models reads the gate the isolate caches for up to 30 s, so the credit spent
    // by the chat above shows once that cached gate expires (it was read before the chat).
    service.clock.now += 31_000;
    assert.ok(!(await listed(service, token)).includes(HY4));
    assert.ok(!(await listed(service, admin)).includes(HY4), "admins too: there's no credit");
    for (const caller of [token, admin]) {
      const refused = await chat(service, caller, HY4);
      assert.equal(refused.status, 402);
      const error = await errorOf(refused);
      assert.equal(error.code, "provider_limit");
      assert.equal(error.reason, "out_of_credit");
      assert.equal(error.alternative, MODEL);
      assert.equal(error.resetsAt, null);
    }
    assert.equal(service.calls.deepinfra.length, 1);
    const providers = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; status: string }> }> };
    assert.equal(providers.providers.find((provider) => provider.id === "deepinfra")!.models.find((model) => model.id === HY4)?.status, "out_of_credit");
    // Raising the credit after a top-up brings it back.
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerCredit.deepinfra": 1000 } })).status, 200);
    assert.ok((await listed(service, token)).includes(HY4));
  });

  it("registryBlock says why, in order", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...DEEPINFRA_ON, DEEPINFRA_CREDIT_USD: "10", DEEPINFRA_WEEKLY_CREDIT_USD: "5", DEEPINFRA_PERSON_WEEKLY_USD: "1" });
    const hy4 = modelById(HY4)!;
    assert.equal(registryBlock(config, hy4, { usedUsd: {}, weekUsd: {} }, 0), undefined);
    assert.equal(registryBlock(config, hy4, { usedUsd: {}, weekUsd: {} }, 1), "person_cap");
    assert.equal(registryBlock(config, hy4, { usedUsd: {}, weekUsd: { deepinfra: 5 } }, 0), "weekly_budget");
    assert.equal(registryBlock(config, hy4, { usedUsd: { deepinfra: 10 }, weekUsd: { deepinfra: 5 } }, 1), "out_of_credit");
    assert.equal(registryBlock({ ...config, deepinfraApiKey: undefined }, hy4, { usedUsd: {}, weekUsd: {} }), "no_key");
    assert.equal(registryBlock(config, modelById(MODEL)!, { usedUsd: { deepinfra: 99 }, weekUsd: {} }), undefined, "never DeepSeek");
  });
});

describe("credit alerts at 50/70/80/100%", () => {
  it("alerts once per threshold as DeepInfra's credit is used", async () => {
    const { service, token } = await member({ ...DEEPINFRA_ON, DEEPINFRA_CREDIT_USD: "1", DEEPINFRA_WEEKLY_CREDIT_USD: "none", DEEPINFRA_PERSON_WEEKLY_USD: "none" });
    for (const charge of [0.5, 0.05, 0.2, 0.1, 0.05]) {
      // Hy4.1 input is $0.056/M: this many prompt tokens cost exactly `charge` on DeepInfra's credit.
      service.setDeepInfra(() => completion(luminalUsage(Math.round((charge / 0.056) * 1_000_000), 0)));
      assert.equal((await chat(service, token, HY4)).status, 200);
    }
    const alerts = alertTexts(service).filter((text) => text.includes("DeepInfra credit used"));
    assert.equal(alerts.length, 3, alerts.join("\n"));
    assert.match(alerts[0]!, /\$0\.50 of the \$1 DeepInfra credit used \(50%\)/);
    assert.match(alerts[1]!, /\$0\.75 of the \$1 DeepInfra credit used \(75%\)\. Time to ask for more credit\./);
    assert.match(alerts[1]!, /providerCredit\.deepinfra/);
    assert.match(alerts[2]!, /\$0\.85 of the \$1 DeepInfra credit used \(85%\)\. Time to ask for more credit\./);
  });

  it("a raised balance re-arms them", async () => {
    const { service, token, admin } = await member({ ...DEEPINFRA_ON, DEEPINFRA_CREDIT_USD: "1", DEEPINFRA_WEEKLY_CREDIT_USD: "none", DEEPINFRA_PERSON_WEEKLY_USD: "none" });
    service.setDeepInfra(() => completion(luminalUsage(Math.round((0.75 / 0.056) * 1_000_000), 0)));
    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { "providerCredit.deepinfra": 1.1 } })).status, 200);
    service.setDeepInfra(() => completion(luminalUsage(Math.round((0.05 / 0.056) * 1_000_000), 0)));
    assert.equal((await chat(service, token, HY4)).status, 200);
    const alerts = alertTexts(service).filter((text) => text.includes("DeepInfra credit used"));
    assert.equal(alerts.length, 2, alerts.join("\n"));
    assert.match(alerts[1]!, /\$0\.80 of the \$1\.10 DeepInfra credit used \(73%\)/);
  });

  it("puts DeepInfra's credit in the daily digest once it's on", async () => {
    const { service, token } = await member({ ...DEEPINFRA_ON, DEEPINFRA_CREDIT_USD: "100", DEEPINFRA_PERSON_WEEKLY_USD: "none" });
    service.setDeepInfra(() => completion(luminalUsage(Math.round((2 / 0.056) * 1_000_000), 0)));
    assert.equal((await chat(service, token, HY4)).status, 200);
    service.clock.now += 86_400_000;
    await scheduled(service, "0 1 * * *");
    const digest = alertTexts(service).find((text) => text.includes("daily digest"))!;
    assert.match(digest, /DeepInfra credit left: \$98 of \$100 \(\$2 of \$25 this week; on\)/);
  });
});

/** A stream that takes 400 ms to its first token and 1 s for 100 tokens after it. */
function timedStream(service: Service, completionTokens = 100): Response {
  const encoder = new TextEncoder();
  const chunks = [
    { delay: 400, data: { choices: [{ index: 0, delta: { content: "1, 2, 3" } }] } },
    { delay: 1000, data: { choices: [], usage: luminalUsage(20, completionTokens) } },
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
    const { service, admin } = await member(RELAY_ON);
    service.setOpenRelay(() => timedStream(service));
    service.setLuminal(() => timedStream(service, 50));
    service.setOpenAI(() => Response.json({ error: { message: "busy" } }, { status: 503 }));
    // The top of an hour: the pricey models (Astra, Kimi) are probed too.
    const at = Date.parse("2026-11-04T13:00:00.000Z");
    service.clock.now = at;
    await scheduled(service, PROBE_CRON, at);
    assert.deepEqual(service.calls.openrelay.map((call) => call.body.model), ["openrelay/kimi-k3.1-pro", "openrelay/glm-5.3-flash"]);
    const probe = service.calls.openrelay[0]!.body;
    assert.equal(probe.max_tokens, PROBE_MAX_TOKENS);
    assert.equal(probe.stream, true);
    assert.deepEqual(probe.messages, [{ role: "user", content: PROBE_PROMPT }]);
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openai.length, 3, "Luna, Sol and Astra");
    const rows = db(service).prepare("SELECT at, provider, model, ok, ttft_ms, tokens_per_second, cost_usd, error FROM provider_probes ORDER BY model").all() as Array<Record<string, any>>;
    const kimi = rows.find((row) => row.model === KIMI)!;
    // Kimi's credit prices on Open Relay ($0.24 input, $7 output): 20 in + 100 out.
    const kimiCost = (20 * 0.24 + 100 * 7) / 1e6;
    assert.deepEqual({ ok: kimi.ok, ttft: kimi.ttft_ms, tps: kimi.tokens_per_second }, { ok: 1, ttft: 400, tps: 100 });
    assert.ok(Math.abs(kimi.cost_usd - kimiCost) < 1e-12, `cost ${kimi.cost_usd}`);
    assert.equal(rows.filter((row) => row.provider === "openai").every((row) => row.ok === 0 && row.error === "http_503"), true);
    // Probes aren't anyone's usage: no request rows, but the cost is on Open Relay's credit.
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number }).n, 0);
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: await adminCookie(service) } })).json()) as { providers: Array<Record<string, any>>; probes: Array<Record<string, any>> };
    const relay = view.providers.find((provider) => provider.id === "openrelay")!;
    const glmCost = (20 * 0.15 + 100 * 0.5) / 1e6;
    assert.equal(Math.round(relay.usedUsd * 1e6) / 1e6, Math.round((kimiCost + glmCost) * 1e6) / 1e6, `used ${relay.usedUsd}`);
    assert.equal(relay.probeWeekUsd, relay.usedUsd);
    assert.equal(view.probes.length, rows.length);
    // The public endpoint shows the probe's numbers while there's no real traffic.
    const pub = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<Record<string, any>> }> };
    const deepseekPublic = pub.providers.find((provider) => provider.id === "luminal")!.models.find((model) => model.id === MODEL)!;
    const luminalRow = rows.find((row) => row.provider === "luminal")!;
    assert.deepEqual(
      { tps: deepseekPublic.tokensPerSecond, ttft: deepseekPublic.ttftMs, success: deepseekPublic.successRate24h, at: deepseekPublic.measuredAt },
      { tps: 50, ttft: 400, success: 1, at: new Date(luminalRow.at).toISOString() },
    );
  });

  it("probes pricey models only at the top of the hour, and skips paused or spent providers", async () => {
    const { service } = await member({ OPENRELAY_API_KEY: RELAY_KEY });
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "1" } }] }), JSON.stringify({ choices: [], usage: luminalUsage(20, 5) })]));
    const at = Date.parse("2026-11-04T13:10:00.000Z");
    service.clock.now = at;
    await scheduled(service, PROBE_CRON, at);
    assert.equal(service.calls.openrelay.length, 0, "Open Relay is paused by default");
    assert.deepEqual(
      service.calls.openai.map((call) => call.body.model),
      ["gpt-6-luna", "gpt-6.1-sol"],
      "Astra only hourly",
    );
    assert.equal(service.calls.luminal.length, 1);
  });

  it("is off with the speedProbes setting", async () => {
    const { service } = await member({ ...RELAY_ON, SPEED_PROBES: "false" });
    await scheduled(service, PROBE_CRON);
    assert.equal(service.calls.openrelay.length + service.calls.luminal.length + service.calls.openai.length, 0);
  });

  it("skips a provider out of credit", async () => {
    const { service, admin } = await member({ ...RELAY_ON, OPENRELAY_CREDIT_USD: "0.001", OPENRELAY_PERSON_WEEKLY_USD: "none" });
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10), 2_000_000));
    assert.equal((await chat(service, admin, KIMI)).status, 200);
    const before = service.calls.openrelay.length;
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS); the probe run's
    // gate() reads clock.now, so advance it past the window to see the exhausted credit.
    service.clock.now += 2_000;
    const at = Date.parse("2026-11-04T13:00:00.000Z");
    await scheduled(service, PROBE_CRON, at);
    assert.equal(service.calls.openrelay.length, before);
  });
});

describe("GET /v1/providers", () => {
  const listedFields = ["provider", "name", "website", "status", "tokensPerSecond", "ttftMs", "successRate24h", "measuredAt"];

  it("returns exactly the contract: no auth, CORS for anyone, cached a minute", async () => {
    const { service } = await member({ ...DEEPINFRA_ON, OPENRELAY_STATUS: "paused" });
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
          name: "Kimi K3.1",
          family: "kimi",
          contextWindow: 1_048_576,
          access: "pro",
          clients: ["autopilot", "opencode", "pi", "codex", "grok", "cline"],
          status: "on",
          tokensPerSecond: null,
          ttftMs: null,
          successRate24h: null,
          measuredAt: null,
          providers: [{ provider: "deepinfra", name: "DeepInfra", website: "https://deepinfra.com/", status: "on", tokensPerSecond: null, ttftMs: null, successRate24h: null, measuredAt: null }],
        },
        {
          // On the paid plans (access "plan"), never on Free; listed once under DeepInfra, flat
          // providers with DeepInfra alone while Open Relay has no key.
          id: GLM_FLASH,
          name: "GLM 5.3 Flash",
          family: "glm",
          contextWindow: 1_048_576,
          access: "plan",
          clients: ["autopilot", "opencode", "pi", "codex", "grok", "cline"],
          status: "on",
          tokensPerSecond: null,
          ttftMs: null,
          successRate24h: null,
          measuredAt: null,
          providers: [{ provider: "deepinfra", name: "DeepInfra", website: "https://deepinfra.com/", status: "on", tokensPerSecond: null, ttftMs: null, successRate24h: null, measuredAt: null }],
        },
        {
          id: HY4,
          name: "Hy4.1 Flash",
          family: "hy4",
          contextWindow: 1_048_576,
          access: "plan",
          clients: ["autopilot", "opencode", "pi", "codex", "grok", "cline"],
          status: "on",
          tokensPerSecond: null,
          ttftMs: null,
          successRate24h: null,
          measuredAt: null,
          providers: [{ provider: "deepinfra", name: "DeepInfra", website: "https://deepinfra.com/", status: "on", tokensPerSecond: null, ttftMs: null, successRate24h: null, measuredAt: null }],
        },
      ],
    });
    const deepseek = body.providers[1].models[0];
    assert.deepEqual([deepseek.id, deepseek.family, deepseek.access, deepseek.clients, deepseek.status], [MODEL, "deepseek", "free", ["autopilot", "claude-code", "opencode", "pi", "codex", "grok", "cline"], "on"]);
    // Flat per-model providers list, sorted by provider id; no backups key anywhere.
    assert.deepEqual(deepseek.providers, [
      { provider: "deepinfra", name: "DeepInfra", website: "https://deepinfra.com/", status: "on", tokensPerSecond: null, ttftMs: null, successRate24h: null, measuredAt: null },
      { provider: "luminal", name: "Luminal", website: "https://luminal.com/", status: "on", tokensPerSecond: null, ttftMs: null, successRate24h: null, measuredAt: null },
    ]);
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
        assert.deepEqual(Object.keys(model), ["id", "name", "family", "contextWindow", "access", "clients", "status", "tokensPerSecond", "ttftMs", "successRate24h", "measuredAt", "providers"]);
        assert.ok(Array.isArray(model.providers) && model.providers.length > 0, "providers is always present");
        for (const entry of model.providers) assert.deepEqual(Object.keys(entry), listedFields);
        assert.deepEqual(model.providers.map((entry: Record<string, any>) => entry.provider), model.providers.map((entry: Record<string, any>) => entry.provider).sort(), "sorted by provider id, no order promise");
      }
    }
    const preflight = await service.request("OPTIONS", "/v1/providers", { ip: ip() });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  });

  it("never shows keys, credit, spend or terms", async () => {
    const { service, token } = await member({ ...RELAY_ON, OPENRELAY_CREDIT_USD: "123.45", OPENRELAY_PERSON_WEEKLY_USD: "none" });
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10), 78_900_000));
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    service.clock.now += 61_000;
    const text = await (await service.request("GET", "/v1/providers", { ip: ip() })).text();
    for (const secret of [RELAY_KEY, "sk-openai-test", "lum-test", "sk-or-test", "123.45", "0.0789", "credit", "usd", "price", "allow"]) {
      assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `public output has ${secret}`);
    }
  });

  it("uses real traffic once a model has enough of it", async () => {
    const { service, token } = await member(RELAY_ON);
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
    const { service, token } = await member({ ...RELAY_ON, OPENRELAY_PERSON_WEEKLY_USD: "none" });
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(100, 10), 1_500_000_000));
    assert.equal((await chat(service, token, GLM_FLASH)).status, 200);
    // ENG-410: a person's device-flow token is never an admin credential.
    assert.equal((await service.request("GET", "/v1/admin/providers", { token })).status, 401);
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: await adminCookie(service) } })).json()) as { providers: Array<Record<string, any>> };
    const relay = view.providers.find((provider) => provider.id === "openrelay")!;
    assert.deepEqual(
      { balance: relay.balanceUsd, used: relay.usedUsd, left: relay.leftUsd, week: relay.userWeekUsd, free: relay.freeWeekUsd, weekly: relay.weeklyBudgetUsd, status: relay.status },
      { balance: 200, used: 1.5, left: 198.5, week: 1.5, free: 1.5, weekly: 25, status: "on" },
    );
    assert.deepEqual(
      view.providers.map((provider) => provider.id),
      ["openai", "luminal", "openrelay", "deepinfra", "relace", "inferact", "fireworks", "autoloops", "openrouter"],
    );
  });
});
