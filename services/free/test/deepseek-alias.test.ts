import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, openRelayCompletion, openRelayUsage, type FakeState, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { ALLOWED_MODELS, DEEPSEEK_ALIAS_MODEL, DEEPSEEK_MODEL, FREE_MODELS, modelById } from "../src/models.js";
import { providerModels, providerSettings } from "../src/providers.js";
import { readFreeConfig } from "../src/config.js";
import { ALIASES, applyOverrides, parseSettingsUpdate, readOverrides, validateValue } from "../src/runtime-config.js";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { weekStart } from "../src/week.js";
import { BUDGET_UNITS, budgetRate } from "../src/plans.js";

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { routeServing } = await import("../src/app.js");
const { DirectoryObject } = await import("../src/directory-object.js");
const { AccountObject } = await import("../src/account-object.js");

/**
 * ENG-785: the Standard DeepSeek model is deepseek/deepseek-v4.1-flash-1214. The old 1017 id is a
 * hidden accepted alias: requests, metering, top-ups, Anthropic, runtime settings and stored rows
 * all resolve it to 1214, while the public model lists show only 1214.
 */

const ALIAS = "deepseek/deepseek-v4.1-flash-1017";
const KIMI = "moonshotai/kimi-k3.1-pro";
const DAY = 86_400_000;
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const LUMINAL = { LUMINAL_API_KEY: "k" };

let ips = 0;
const ip = () => `10.41.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", ...LUMINAL, ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, admin, token };
}

async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

async function webToken(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function freeAccount(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { token: string; account: { accountId: string } };
  const account = parseAccountId(body.account.accountId);
  assert.ok(account !== undefined);
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return { token: body.token, key: ((await made.json()) as { key: string }).key, account };
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

function directoryDb(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function accountDb(service: Service, account = 100): DatabaseSync {
  service.account(account);
  return (service.namespaces.ACCOUNT!.instances.get(accountObjectName(account))!.state as unknown as { db: DatabaseSync }).db;
}

describe("DeepSeek 1214 model and hidden 1017 alias: catalogue", () => {
  it("names the 1214 model, resolves the 1017 alias to it, and serves DeepSeek 1214 on Autoloops", () => {
    assert.equal(DEEPSEEK_MODEL, "deepseek/deepseek-v4.1-flash-1214");
    assert.equal(DEEPSEEK_ALIAS_MODEL, ALIAS);
    const model = modelById(DEEPSEEK_MODEL)!;
    assert.equal(model.name, "DeepSeek V4.1 Flash 1214");
    assert.equal(modelById(ALIAS), model);
    const standard = FREE_MODELS.filter((entry) => entry.id.startsWith("deepseek/deepseek-v4.1-flash") && entry.ultraFastOnly !== true);
    assert.deepEqual(standard.map((entry) => entry.id), [DEEPSEEK_MODEL]);
    assert.ok(ALLOWED_MODELS.includes(DEEPSEEK_MODEL));
    assert.ok(!ALLOWED_MODELS.includes(ALIAS));
    assert.deepEqual(providerModels("autoloops").map((m) => m.id), [DEEPSEEK_MODEL]);
  });
});

describe("DeepSeek alias: model lists", () => {
  it("lists 1214 and not 1017 on /v1/models and /anthropic/v1/models", async () => {
    const { service, token } = await world();
    const list = await service.request("GET", "/v1/models", { token, ip: ip() });
    assert.equal(list.status, 200, await list.clone().text());
    const ids = ((await list.json()) as { data: Array<{ id: string }> }).data.map((entry) => entry.id);
    assert.ok(ids.includes(DEEPSEEK_MODEL));
    assert.ok(!ids.includes(ALIAS));

    const minted = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
    assert.equal(minted.status, 201, await minted.clone().text());
    const key = ((await minted.json()) as { key: string }).key;
    const anthropicList = await service.request("GET", "/anthropic/v1/models", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } });
    assert.equal(anthropicList.status, 200, await anthropicList.clone().text());
    const anthropicIds = ((await anthropicList.json()) as { data: Array<{ id: string }> }).data.map((entry) => entry.id);
    assert.ok(anthropicIds.includes(DEEPSEEK_MODEL));
    assert.ok(!anthropicIds.includes(ALIAS));
  });
});

describe("DeepSeek alias: Free plan", () => {
  it("accepts the 1017 alias, records 1214, and uses the Free weekly meter", async () => {
    const service = await createService({ ...PAID_VARS, PAID_PLANS: "true", FREE_PLAN: "on", ...LUMINAL }, { userEmail: true, email: true });
    const { key, account } = await freeAccount(service, { id: 9001, login: "aliasfree", email: "aliasfree@example.com" });
    const response = await chat(service, key, ALIAS);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();

    const request = directoryDb(service).prepare("SELECT model, asked_model FROM requests WHERE github_id = ? ORDER BY id DESC LIMIT 1").get(account) as { model: string; asked_model: string | null };
    assert.equal(request.model, DEEPSEEK_MODEL);
    assert.equal(request.asked_model, DEEPSEEK_MODEL);

    const usageRows = accountDb(service, account).prepare("SELECT model, counted FROM model_usage WHERE week_start = ?").all(weekStart(service.clock.now)) as Array<{ model: string; counted: number }>;
    assert.deepEqual(usageRows.map((row) => row.model), [DEEPSEEK_MODEL]);
    assert.ok(usageRows[0]!.counted > 0);
    assert.equal((accountDb(service, account).prepare("SELECT COUNT(*) AS n FROM model_usage WHERE model = ?").get(ALIAS) as { n: number }).n, 0);

    const usageResponse = await service.request("GET", "/v1/usage", { token: key, ip: ip() });
    assert.equal(usageResponse.status, 200, await usageResponse.clone().text());
    const usage = (await usageResponse.json()) as { models: Array<{ model: string; countedUsed: number }> };
    const deepseekRows = usage.models.filter((row) => row.model === DEEPSEEK_MODEL || row.model === ALIAS);
    assert.equal(deepseekRows.length, 1);
    assert.equal(deepseekRows[0]!.model, DEEPSEEK_MODEL);
    assert.ok(deepseekRows[0]!.countedUsed > 0);

    const meResponse = await service.request("GET", "/v1/me?week=1", { token: key, ip: ip() });
    assert.equal(meResponse.status, 200, await meResponse.clone().text());
    const me = (await meResponse.json()) as { week: { usedAtMix: number; realUsed: number } };
    assert.ok(me.week.usedAtMix > 0);
    assert.ok(me.week.realUsed > 0);
  });
});

describe("DeepSeek alias: paid plan", () => {
  it("meters the alias as 1214 on /v1/usage and /web/account, the same as a direct 1214 request", async () => {
    const { service, token } = await world({ PAID_PLANS: "true" });
    const other = (await service.signIn({ id: 101, login: "bob" })).access_token;
    await subscribe(service, "plus", 100);
    await subscribe(service, "plus", 101);
    service.setLuminal(() => completion(luminalUsage(1_000, 10)));

    assert.equal((await chat(service, token, ALIAS)).status, 200);
    assert.equal((await chat(service, other, DEEPSEEK_MODEL)).status, 200);
    await service.settle();

    const request = directoryDb(service).prepare("SELECT model, asked_model FROM requests WHERE github_id = 100 ORDER BY id DESC LIMIT 1").get() as { model: string; asked_model: string | null };
    assert.equal(request.model, DEEPSEEK_MODEL);
    assert.equal(request.asked_model, DEEPSEEK_MODEL);
    const accountRows = accountDb(service, 100).prepare("SELECT model FROM model_usage WHERE week_start = ?").all(weekStart(service.clock.now)) as Array<{ model: string }>;
    assert.deepEqual(accountRows.map((row) => row.model), [DEEPSEEK_MODEL]);
    assert.equal((accountDb(service, 100).prepare("SELECT COUNT(*) AS n FROM model_usage WHERE model = ?").get(ALIAS) as { n: number }).n, 0);

    const usageOf = async (accessToken: string) => {
      const response = await service.request("GET", "/v1/usage", { token: accessToken, ip: ip() });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { models: Array<{ model: string; countedUsed: number; countedLimit: number | null }> };
    };
    const aliasUsage = await usageOf(token);
    const directUsage = await usageOf(other);
    const aliasRows = aliasUsage.models.filter((row) => row.model === DEEPSEEK_MODEL || row.model === ALIAS);
    const directRows = directUsage.models.filter((row) => row.model === DEEPSEEK_MODEL || row.model === ALIAS);
    assert.equal(aliasRows.length, 1);
    assert.equal(aliasRows[0]!.model, DEEPSEEK_MODEL);
    assert.ok(aliasRows[0]!.countedUsed > 0);
    assert.equal(aliasRows[0]!.countedUsed, directRows[0]!.countedUsed);
    assert.equal(aliasRows[0]!.countedLimit, directRows[0]!.countedLimit);

    const accountOf = async (user: { id: number; login: string }) => {
      const web = await webToken(service, user);
      const response = await service.request("GET", "/web/account", { token: web, headers: DL });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { limits: Array<{ model: string; countedUsed: number; countedTokensPerWeek: number | null }> };
    };
    const aliasAccount = await accountOf({ id: 100, login: "alice" });
    const directAccount = await accountOf({ id: 101, login: "bob" });
    const aliasLimits = aliasAccount.limits.filter((row) => row.model === DEEPSEEK_MODEL || row.model === ALIAS);
    const directLimits = directAccount.limits.filter((row) => row.model === DEEPSEEK_MODEL || row.model === ALIAS);
    assert.equal(aliasLimits.length, 1);
    assert.equal(aliasLimits[0]!.model, DEEPSEEK_MODEL);
    assert.ok(aliasLimits[0]!.countedUsed > 0);
    assert.equal(aliasLimits[0]!.countedUsed, directLimits[0]!.countedUsed);
    assert.equal(aliasLimits[0]!.countedTokensPerWeek, directLimits[0]!.countedTokensPerWeek);
  });
});

describe("DeepSeek alias: Anthropic endpoint", () => {
  it("serves the 1017 alias with the 1214 model, like a claude-* name", async () => {
    const { service, token } = await world();
    const minted = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
    assert.equal(minted.status, 201, await minted.clone().text());
    const key = ((await minted.json()) as { key: string }).key;
    service.setLuminal(() => Response.json({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }], usage: luminalUsage(120, 4, 100) }));
    const ask = (model: string) =>
      service.request("POST", "/anthropic/v1/messages?beta=true", {
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: { model, max_tokens: 1024, messages: [{ role: "user", content: "hello" }] },
      });
    for (const model of [ALIAS, "claude-sonnet-4-5"]) {
      const response = await ask(model);
      assert.equal(response.status, 200, await response.clone().text());
      const body = (await response.json()) as { model: string };
      assert.equal(body.model, DEEPSEEK_MODEL);
      assert.equal(response.headers.get("x-dl-served-model"), DEEPSEEK_MODEL);
    }
    assert.equal(service.calls.luminal.at(-1)!.body.model, "deepseek-ai/DeepSeek-V4.1-Flash-1214");
  });
});

describe("DeepSeek alias: top-ups and grants", () => {
  it("draws an alias request from a 1214-scoped top-up pack past the plan week", async () => {
    const { service, token } = await world({ PAID_PLANS: "true", PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    await service.account(100).buyPack({ sessionId: "cs_alias", tokens: 1_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + 90 * DAY });
    service.setLuminal(() => completion(luminalUsage(2_000, 10)));
    assert.equal((await chat(service, token, ALIAS)).status, 200);
    await service.settle();
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, token, ALIAS)).status, 200);
    await service.settle();
    const pack = accountDb(service, 100).prepare("SELECT model, used FROM topups WHERE id = 'pack:cs_alias'").get() as { model: string; used: number };
    assert.equal(pack.model, DEEPSEEK_MODEL);
    assert.ok(pack.used > 0);
    const topupRows = accountDb(service, 100).prepare("SELECT model FROM topup_usage").all() as Array<{ model: string }>;
    assert.deepEqual(topupRows.map((row) => row.model), [DEEPSEEK_MODEL]);
  });

  it("draws an alias request from an admin grant scoped to 1214, and normalizes an alias-scoped grant", async () => {
    const { service, admin, token } = await world({ PAID_PLANS: "true", PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    const granted = await service.request("POST", "/admin/people/100/grant", { headers: { cookie: admin }, body: { id: "alias-grant", realTokens: 1_000_000, days: 30 } });
    assert.equal(granted.status, 200, await granted.clone().text());
    service.setLuminal(() => completion(luminalUsage(2_000, 10)));
    assert.equal((await chat(service, token, ALIAS)).status, 200);
    await service.settle();
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, token, ALIAS)).status, 200);
    await service.settle();
    const grant = accountDb(service, 100).prepare("SELECT model, used FROM topups WHERE id = 'grant:alias-grant'").get() as { model: string; used: number };
    assert.equal(grant.model, DEEPSEEK_MODEL);
    assert.ok(grant.used > 0);

    await service.account(100).grantTopup({ id: "grant:alias-direct", tokens: 1_000, createdAt: service.clock.now, expiresAt: service.clock.now + DAY, model: ALIAS });
    const direct = accountDb(service, 100).prepare("SELECT model FROM topups WHERE id = 'grant:alias-direct'").get() as { model: string };
    assert.equal(direct.model, DEEPSEEK_MODEL);
  });
});

describe("DeepSeek alias: runtime config compatibility", () => {
  it("maps old 1017 setting names to the 1214 settings", () => {
    const cases: Array<[string, unknown, string, unknown]> = [
      ["modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017", 5, "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214", 5],
      ["modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1017", 5, "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214", 5],
      ["firstChoicePercent.openrelay.deepseek-v4.1-flash-1017", 25, "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214", 25],
      ["firstChoicePercent.deepinfra.deepseek-v4.1-flash-1017", 25, "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214", 25],
      ["percent.force.openrelay.deepseek-v4.1-flash-1017", true, "percent.force.openrelay.deepseek-v4.1-flash-1214", true],
      ["percent.force.deepinfra.deepseek-v4.1-flash-1017", true, "percent.force.deepinfra.deepseek-v4.1-flash-1214", true],
      ["luminalShortPromptPercent.deepseek-v4.1-flash-1017", 25, "luminalShortPromptPercent.deepseek-v4.1-flash-1214", 25],
      // ENG-1152: Autoloops is an ordinary first-choice upstream now, so its old 1017-named share
      // and force keys apply to the 1214 settings the routing reads.
      ["firstChoicePercent.autoloops.deepseek-v4.1-flash-1017", 25, "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214", 25],
      ["percent.force.autoloops.deepseek-v4.1-flash-1017", true, "percent.force.autoloops.deepseek-v4.1-flash-1214", true],
    ];
    for (const [oldKey, value, newKey, expected] of cases) {
      assert.deepEqual(parseSettingsUpdate({ [oldKey]: value }), { changes: [{ key: newKey, value: expected }] }, oldKey);
    }
  });

  it("reads a stored old override as the canonical 1214 setting and applies it", () => {
    const overrides = readOverrides([{ key: "override:firstChoicePercent.openrelay.deepseek-v4.1-flash-1017", value: "25" }]);
    assert.deepEqual(overrides, { "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 25 });
    const config = applyOverrides(readFreeConfig(BASE_ENV), overrides);
    assert.equal(config["firstChoicePercent.openrelay.deepseek-v4.1-flash-1214"], 25);
  });

  it("loads the prod-shaped 1017 override set (all 1017 key names) and applies it to the 1214 route", () => {
    // The live /admin/config overrides as stored on 19 Dec, under the old 1017 names.
    const stored: Record<string, unknown> = {
      "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017": 100,
      "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1017": 100,
      "percent.force.openrelay.deepseek-v4.1-flash-1017": true,
      "percent.force.deepinfra.deepseek-v4.1-flash-1017": true,
      "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017": 600,
      "luminalShortPromptPercent.deepseek-v4.1-flash-1017": 0,
      "providerModels.openrelay": [KIMI, ALIAS],
      "providerModels.deepinfra": [ALIAS, KIMI, "tencent/hy4.1-flash", "z-ai/glm-5.3-flash"],
      "providerModels.fireworks": [ALIAS, "deepseek/deepseek-v4.1-flash-ultrafast", "tencent/hy4.1-flash"],
      "providerModels.autoloops": [ALIAS],
      "providerStatus.deepinfra": "on",
      "providerStatus.openrelay": "paused",
      performanceRouting: false,
      moderation: "enforce",
    };
    const overrides = readOverrides(Object.entries(stored).map(([key, value]) => ({ key: `override:${key}`, value: JSON.stringify(value) })));
    assert.equal(overrides["firstChoicePercent.openrelay.deepseek-v4.1-flash-1214"], 100);
    assert.equal(overrides["firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214"], 100);
    assert.equal(overrides["percent.force.openrelay.deepseek-v4.1-flash-1214"], true);
    assert.equal(overrides["percent.force.deepinfra.deepseek-v4.1-flash-1214"], true);
    assert.equal(overrides["modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214"], 600);
    assert.equal(overrides["luminalShortPromptPercent.deepseek-v4.1-flash-1214"], 0);
    assert.deepEqual(overrides["providerModels.openrelay"], [KIMI, DEEPSEEK_MODEL]);
    assert.deepEqual(overrides["providerModels.deepinfra"], [DEEPSEEK_MODEL, KIMI, "tencent/hy4.1-flash", "z-ai/glm-5.3-flash"]);
    assert.deepEqual(overrides["providerModels.fireworks"], [DEEPSEEK_MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", "tencent/hy4.1-flash"]);
    assert.deepEqual(overrides["providerModels.autoloops"], [DEEPSEEK_MODEL]);
    assert.equal(overrides["providerStatus.deepinfra"], "on");
    assert.equal(overrides["providerStatus.openrelay"], "paused");
    assert.equal(overrides.moderation, "enforce");
    assert.ok(!Object.keys(overrides).some((key) => key.includes("1017")), "no old 1017 key survives an alias mapping");
    const config = applyOverrides(readFreeConfig({ ...BASE_ENV, DEEPINFRA_API_KEY: "di", OPENRELAY_API_KEY: "or" }), overrides);
    assert.deepEqual(providerSettings(config, "deepinfra").models, [DEEPSEEK_MODEL, KIMI, "tencent/hy4.1-flash", "z-ai/glm-5.3-flash"]);
    assert.equal(config["modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214"], 600);
    const served = routeServing(modelById(DEEPSEEK_MODEL)!, { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: { usedUsd: {}, weekUsd: {} } }, config, 100, false);
    assert.equal(served?.provider, "deepinfra");
  });

  it("normalizes model lists in validateValue, parseSettingsUpdate and env config", () => {
    assert.deepEqual(validateValue({ kind: "models" }, [ALIAS, KIMI]), [DEEPSEEK_MODEL, KIMI]);
    assert.deepEqual(parseSettingsUpdate({ "providerModels.deepinfra": [ALIAS] }), { changes: [{ key: "providerModels.deepinfra", value: [DEEPSEEK_MODEL] }] });

    const openrelay = readFreeConfig({ ...BASE_ENV, OPENRELAY_API_KEY: "k", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: `${ALIAS},${KIMI}`, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" });
    assert.deepEqual(providerSettings(openrelay, "openrelay").models, [DEEPSEEK_MODEL, KIMI]);
    assert.ok(!providerSettings(openrelay, "openrelay").models.includes(ALIAS));
    const deepinfra = readFreeConfig({ ...BASE_ENV, DEEPINFRA_API_KEY: "k", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: ALIAS });
    assert.deepEqual(providerSettings(deepinfra, "deepinfra").models, [DEEPSEEK_MODEL]);
    const fireworks = readFreeConfig({ ...BASE_ENV, FIREWORKS_API_KEY: "k", FIREWORKS_MODELS: ALIAS });
    assert.deepEqual(providerSettings(fireworks, "fireworks").models, [DEEPSEEK_MODEL]);

    const forced = applyOverrides(openrelay, { "percent.force.openrelay.deepseek-v4.1-flash-1214": true });
    const served = routeServing(modelById(DEEPSEEK_MODEL)!, { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: { usedUsd: {}, weekUsd: {} } }, forced, 100, false);
    assert.equal(served?.provider, "openrelay");
  });
});

describe("DeepSeek alias: one-time stored-data migration (ENG-785/ENG-807)", () => {
  const V2 = "model_id_1214_v2";
  const accountState = (service: Service, account = 100) => (service.namespaces.ACCOUNT!.instances.get(accountObjectName(account)) as { state: unknown }).state;
  const directoryState = (service: Service) => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: unknown }).state;
  const markV1Only = (db: DatabaseSync, table: string) => {
    db.prepare(`INSERT OR REPLACE INTO ${table} (key, value) VALUES ('model_id_1214', '1')`).run();
    db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(V2);
  };
  const markV2 = (db: DatabaseSync) => {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')").run(V2);
  };

  it("budgetRate canonicalizes 1017 without changing other rates or undefined behavior", () => {
    assert.deepEqual(budgetRate(ALIAS), { model: DEEPSEEK_MODEL, rate: 1 });
    assert.deepEqual(budgetRate(DEEPSEEK_MODEL), { model: DEEPSEEK_MODEL, rate: 1 });
    assert.deepEqual(budgetRate("tencent/hy4.1-flash"), { model: "tencent/hy4.1-flash", rate: 2 / 3 });
    assert.deepEqual(budgetRate("z-ai/glm-5.3-flash"), { model: "z-ai/glm-5.3-flash", rate: 10 / 3 });
    for (const model of [KIMI, "unknown", undefined]) assert.equal(budgetRate(model), undefined);
  });

  for (const source of ["weekly", "topup"] as const) {
    it(`canonicalizes an old Worker's 1017 budgetModel after v2 (${source})`, async () => {
      const { service } = await world();
      const db = accountDb(service);
      const now = service.clock.now;
      markV2(db);
      const account = new AccountObject(accountState(service) as never, service.env as never);
      db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 19)").run(weekStart(now), DEEPSEEK_MODEL);
      // Seed a reservation directly: calling through the new router would normalize the RPC input.
      db.prepare("INSERT INTO reservations (id, amount, created_at, expires_at, model, source, paid, pool) VALUES ('old-worker', 100, ?, ?, ?, ?, 1, 'deepseek')").run(now, now + DAY, DEEPSEEK_MODEL, source);
      if (source === "topup") await account.grantTopup({ id: "grant:old-worker", tokens: 1_000, createdAt: now, expiresAt: now + DAY, model: DEEPSEEK_MODEL });
      const input = {
        reservationId: "old-worker", charged: 123, costUsd: 0,
        budgetModel: ALIAS, meter: { tool: "test", failover: false, bonus: false },
        limits: { weeklyTokens: 1_000_000, weeklyUsd: undefined }, now,
      };
      assert.equal((await account.settle(input)).charged, 123);
      const rows = () => db.prepare("SELECT model, units FROM budget_usage WHERE week_start = ?").all(weekStart(now)).map((row) => ({ ...row }));
      // Top-ups pay from the grant, never from the plan's shared weekly budget.
      const expectedBudget = [{ model: DEEPSEEK_MODEL, units: 19 + (source === "weekly" ? 123 * BUDGET_UNITS : 0) }];
      assert.deepEqual(rows(), expectedBudget);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM budget_usage WHERE model = ?").get(ALIAS) as { n: number }).n, 0);
      assert.equal((db.prepare(`SELECT counted FROM ${source === "topup" ? "topup_usage" : "model_usage"} WHERE model = ?`).get(DEEPSEEK_MODEL) as { counted: number }).counted, 123);
      if (source === "topup") assert.equal((db.prepare("SELECT used FROM topups WHERE id = 'grant:old-worker'").get() as { used: number }).used, 123);
      assert.equal((await account.settle(input)).charged, 0, "repeated settlement cannot double-charge");
      new AccountObject(accountState(service) as never, service.env as never);
      assert.deepEqual(rows(), expectedBudget);
    });
  }

  // Each case starts after a successful migration, then leaves ONLY this column with 1017.
  const accountResiduals: Array<[string, string, string?]> = [
    ["model_usage", "INSERT INTO model_usage (week_start, model, counted) VALUES (1, ?, 7)", "counted"],
    ["model_usage_daily", "INSERT INTO model_usage_daily (day, model, counted, prompt, cached, output) VALUES (1, ?, 7, 0, 0, 0)", "counted"],
    ["topup_usage", "INSERT INTO topup_usage (week_start, model, counted) VALUES (1, ?, 7)", "counted"],
    ["topup_usage_daily", "INSERT INTO topup_usage_daily (day, model, counted, prompt, cached, output) VALUES (1, ?, 7, 0, 0, 0)", "counted"],
    ["budget_usage", "INSERT INTO budget_usage (week_start, model, units) VALUES (1, ?, 7)", "units"],
    ["reservations", "INSERT INTO reservations (id, amount, created_at, expires_at, model) SELECT ?, 7, 1, 2, ?"],
    ["topups", "INSERT INTO topups (id, tokens, used, created_at, expires_at, model) SELECT ?, 7, 0, 1, 2, ?"],
  ];
  for (const [table, insert, counter] of accountResiduals) {
    it(`reconstructs Account after v2 with only residual ${table}.model, without double-counting`, async () => {
      const { service } = await world();
      const db = accountDb(service);
      const seed = (model: string) => db.prepare(insert).run(...(counter ? [model] : [model, model]));
      seed(DEEPSEEK_MODEL);
      markV1Only(db, "meta");
      const reconstruct = () => new AccountObject(accountState(service) as never, service.env as never);
      reconstruct();
      assert.equal((db.prepare("SELECT value FROM meta WHERE key = ?").get(V2) as { value: string }).value, "1");
      seed(ALIAS);
      reconstruct();
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE model = ?`).get(ALIAS) as { n: number }).n, 0);
      if (counter) assert.equal((db.prepare(`SELECT ${counter} AS n FROM ${table} WHERE model = ?`).get(DEEPSEEK_MODEL) as { n: number }).n, 14);
      else assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE model = ?`).get(DEEPSEEK_MODEL) as { n: number }).n, 2);
      const snapshot = db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
      reconstruct();
      reconstruct();
      assert.deepEqual(db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(), snapshot);
    });
  }

  const directoryResiduals: Array<[string, string, string, string?]> = [
    ["requests", "model", "INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, 1, ?, NULL, 1, 1, 0, 2, 0, 'ok')"],
    ["requests", "asked_model", `INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, 1, '${DEEPSEEK_MODEL}', ?, 1, 1, 0, 2, 0, 'ok')`],
    ["provider_probes", "model", "INSERT INTO provider_probes (at, provider, model, ok) VALUES (1, 'openrelay', ?, 1)"],
    ["upstream_model_daily", "model", "INSERT INTO upstream_model_daily (day, upstream, model, requests) VALUES (1, 'openrelay', ?, 7)", "requests"],
    ["burn_daily", "model", "INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests) VALUES (1, 100, 0, ?, 'openrelay', 7)", "requests"],
    ["provider_refusals_daily", "model", "INSERT INTO provider_refusals_daily (day, upstream, model, status, reason, github_id, n) VALUES (1, 'openrelay', ?, 400, 'bad', 100, 7)", "n"],
    ["upstream_last_ok", "model", "INSERT INTO upstream_last_ok (upstream, model, at) VALUES ('openrelay', ?, 1)"],
    ["performance_routing", "model", "INSERT INTO performance_routing (model, active, pending, streak, evaluated_at) VALUES (?, 'openrelay', NULL, 1, 1)"],
    ["upstream_failure_minutes", "model", "INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (1, 'openrelay', ?, 7, 0)", "requests"],
    ["auto_pause", "model", "INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES ('openrelay', ?, 1, 1)"],
    ["auto_pause_lift", "model", "INSERT INTO auto_pause_lift (upstream, model, lifted_at) VALUES ('openrelay', ?, 1)"],
    ["poor_model_alert", "model", "INSERT INTO poor_model_alert (model, at) VALUES (?, 1)"],
    ["user_error_minutes", "model", "INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (1, ?, 7, 0)", "requests"],
    ["user_error_notices", "model", "INSERT INTO user_error_notices (model, at, requests, failures, rate) VALUES (?, 1, 1, 0, 0)"],
    ["use_descriptions", "model", "INSERT INTO use_descriptions (github_id, session_id, day, use, risk, category, model, created_at) VALUES (100, 's', 1, 'coding', 'low', 'dev', ?, 1)"],
    ["moderation_decisions", "model", "INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, created_at) VALUES (100, NULL, 's', 'dev', 'allow', 0.9, 'ok', '[]', 'allow', ?, 1)"],
    ["provider_attempts", "model", "INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start) VALUES (1, 100, 0, 'plus', ?, 'openrelay', 1, 0, 1, 'v', 0, NULL, 0, 0, 'ok', 0, 0, 0, 1)"],
    ["share_weeks", "share", "INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (1, ?, 7, 7)", "credit_usd"],
    ["settings", "key", "INSERT INTO settings (key, value) VALUES (?, '7')"],
  ];
  for (const [table, column, insert, counter] of directoryResiduals) {
    it(`reconstructs Directory after v2 with only residual ${table}.${column}, without double-counting`, async () => {
      const { service } = await world();
      const db = directoryDb(service);
      const value = (model: string) => column === "share" ? `openrelay:${model}` : column === "key" ? `cooldown:openrelay:${model}` : model;
      db.prepare(insert).run(value(DEEPSEEK_MODEL));
      markV1Only(db, "settings");
      const reconstruct = () => new DirectoryObject(directoryState(service) as never, service.env as never);
      reconstruct();
      assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(V2) as { value: string }).value, "1");
      db.prepare(insert).run(value(ALIAS));
      reconstruct();
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value(ALIAS)) as { n: number }).n, 0);
      assert.ok((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value(DEEPSEEK_MODEL)) as { n: number }).n > 0);
      if (counter) assert.equal((db.prepare(`SELECT ${counter} AS n FROM ${table} WHERE ${column} = ?`).get(value(DEEPSEEK_MODEL)) as { n: number }).n, 14);
      const snapshot = db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
      reconstruct();
      reconstruct();
      assert.deepEqual(db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(), snapshot);
    });
  }

  for (const [alias, canonical] of Object.entries(ALIASES).filter(([alias]) => alias.includes("deepseek-v4.1-flash-1017"))) {
    it(`reconstructs Directory after v2 with only residual override:${alias}`, async () => {
      const { service } = await world();
      const db = directoryDb(service);
      const reconstruct = () => new DirectoryObject(directoryState(service) as never, service.env as never);
      markV1Only(db, "settings");
      reconstruct();
      db.prepare("INSERT INTO settings (key, value) VALUES (?, '7')").run(`override:${alias}`);
      reconstruct();
      assert.equal(db.prepare("SELECT value FROM settings WHERE key = ?").get(`override:${alias}`), undefined);
      assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(`override:${canonical}`) as { value: string }).value, "7");
      db.prepare("UPDATE settings SET value = '9' WHERE key = ?").run(`override:${canonical}`);
      reconstruct();
      assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(`override:${canonical}`) as { value: string }).value, "9");
    });
  }

  it("skips clean v2 objects, including unconsumed JSON model-list values and unrelated alias keys", async () => {
    const { service } = await world();
    const db = directoryDb(service);
    db.prepare("INSERT INTO settings (key, value) VALUES ('override:providerModels.deepinfra', ?)").run(JSON.stringify([ALIAS]));
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '7')").run(`unrelated:${ALIAS}`);
    for (const [state, construct] of [
      [accountState(service) as FakeState, () => new AccountObject(accountState(service) as never, service.env as never)],
      [directoryState(service) as FakeState, () => new DirectoryObject(directoryState(service) as never, service.env as never)],
    ] as const) {
      const original = state.storage.sql.exec.bind(state.storage.sql);
      let markerWrites = 0;
      state.storage.sql.exec = <T>(query: string, ...bindings: unknown[]) => {
        if (query.startsWith("INSERT") && bindings.includes(V2)) markerWrites++;
        return original<T>(query, ...bindings);
      };
      try { construct(); construct(); } finally { state.storage.sql.exec = original; }
      assert.equal(markerWrites, 0, "no full merge when only unconsumed values remain");
    }
    assert.equal((db.prepare("SELECT value FROM settings WHERE key = 'override:providerModels.deepinfra'").get() as { value: string }).value, JSON.stringify([ALIAS]));
  });

  for (const kind of ["Account", "Directory"] as const) {
    for (const guard of ["marker", "residual"] as const) {
      it(`catches and retries ${kind} ${guard} skip-guard failures without rejecting blockConcurrencyWhile`, async () => {
        const { service } = await world();
        const isAccount = kind === "Account";
        const db = isAccount ? accountDb(service) : directoryDb(service);
        const state = (isAccount ? accountState(service) : directoryState(service)) as FakeState;
        const table = isAccount ? "model_usage" : "requests";
        const seed = isAccount
          ? `INSERT INTO model_usage (week_start, model, counted) VALUES (${weekStart(service.clock.now)}, ?, 7)`
          : "INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, 1, ?, 1, 1, 0, 2, 0, 'ok')";
        db.prepare(seed).run(ALIAS);
        const original = state.storage.sql.exec.bind(state.storage.sql);
        const originalBlock = state.blockConcurrencyWhile.bind(state);
        const pending: Promise<unknown>[] = [];
        const errors: string[] = [];
        const originalError = console.error;
        state.blockConcurrencyWhile = <T>(callback: () => Promise<T>) => {
          const result = originalBlock(callback);
          pending.push(result);
          return result;
        };
        state.storage.sql.exec = <T>(query: string, ...bindings: unknown[]) => {
          if (query.startsWith("SELECT") && (guard === "marker" ? bindings.includes(V2) : query === `SELECT 1 FROM ${table} WHERE model = ? LIMIT 1`)) throw new Error("skip guard failed");
          return original<T>(query, ...bindings);
        };
        console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
        let object: InstanceType<typeof AccountObject> | InstanceType<typeof DirectoryObject>;
        try {
          object = isAccount ? new AccountObject(state as never, service.env as never) : new DirectoryObject(state as never, service.env as never);
          await assert.doesNotReject(Promise.all(pending));
        } finally {
          state.storage.sql.exec = original;
          state.blockConcurrencyWhile = originalBlock;
          console.error = originalError;
        }
        assert.ok(errors.some((line) => line.startsWith("model id migration failed")), errors.join(" | "));
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE model = ?`).get(ALIAS) as { n: number }).n, 1);
        if (object instanceof AccountObject) await object.meters(service.clock.now);
        else await object.gate(service.clock.now);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE model = ?`).get(ALIAS) as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE model = ?`).get(DEEPSEEK_MODEL) as { n: number }).n, 1);
      });
    }
  }

  for (const kind of ["Account", "Directory"] as const) {
    it(`rolls back a late ${kind} residual merge failure after v2 and retries exactly once`, async () => {
      const { service } = await world();
      const isAccount = kind === "Account";
      const db = isAccount ? accountDb(service) : directoryDb(service);
      const state = (isAccount ? accountState(service) : directoryState(service)) as FakeState;
      const markerTable = isAccount ? "meta" : "settings";
      const earlyTable = isAccount ? "model_usage" : "upstream_model_daily";
      const lateTable = isAccount ? "budget_usage" : "burn_daily";
      const earlyCounter = isAccount ? "counted" : "requests";
      const lateCounter = isAccount ? "units" : "requests";
      const seedEarly = isAccount
        ? "INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 7)"
        : "INSERT INTO upstream_model_daily (day, upstream, model, requests) VALUES (?, 'openrelay', ?, 7)";
      const seedLate = isAccount
        ? "INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 11)"
        : "INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests) VALUES (?, 100, 0, ?, 'openrelay', 11)";
      const period = isAccount ? weekStart(service.clock.now) : Math.floor(service.clock.now / DAY);
      const construct = () => isAccount ? new AccountObject(state as never, service.env as never) : new DirectoryObject(state as never, service.env as never);
      markV1Only(db, markerTable);
      for (const seed of [seedEarly, seedLate]) db.prepare(seed).run(period, DEEPSEEK_MODEL);
      construct();
      assert.equal((db.prepare(`SELECT value FROM ${markerTable} WHERE key = ?`).get(V2) as { value: string }).value, "1");
      for (const seed of [seedEarly, seedLate]) db.prepare(seed).run(period, ALIAS);
      db.exec(`CREATE TRIGGER late_boom BEFORE INSERT ON ${lateTable} WHEN NEW.model = '${DEEPSEEK_MODEL}' BEGIN SELECT RAISE(ABORT, 'late boom'); END`);
      const errors: string[] = [];
      const pending: Promise<unknown>[] = [];
      const originalError = console.error;
      const originalBlock = state.blockConcurrencyWhile.bind(state);
      state.blockConcurrencyWhile = <T>(callback: () => Promise<T>) => {
        const result = originalBlock(callback);
        pending.push(result);
        return result;
      };
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
      let object: InstanceType<typeof AccountObject> | InstanceType<typeof DirectoryObject>;
      try {
        object = construct();
        await assert.doesNotReject(Promise.all(pending));
      } finally {
        console.error = originalError;
        state.blockConcurrencyWhile = originalBlock;
      }
      assert.ok(errors.some((line) => line.startsWith("model id migration failed")), errors.join(" | "));
      for (const [table, counter, expected] of [[earlyTable, earlyCounter, 7], [lateTable, lateCounter, 11]] as const) {
        assert.deepEqual(db.prepare(`SELECT ${counter} AS n FROM ${table} ORDER BY model`).all().map((row) => row.n), [expected, expected], "earlier changes rolled back too");
      }
      db.exec("DROP TRIGGER late_boom");
      if (object instanceof AccountObject) await object.meters(service.clock.now);
      else await object.gate(service.clock.now);
      for (const [table, counter, expected] of [[earlyTable, earlyCounter, 14], [lateTable, lateCounter, 22]] as const) {
        assert.deepEqual(db.prepare(`SELECT model, ${counter} AS n FROM ${table}`).all().map((row) => ({ ...row })), [{ model: DEEPSEEK_MODEL, n: expected }]);
      }
      const snapshot = db.prepare(`SELECT * FROM ${earlyTable}`).all();
      construct(); construct();
      assert.deepEqual(db.prepare(`SELECT * FROM ${earlyTable}`).all(), snapshot);
    });
  }

  it("moves Account meter, reservation and top-up rows from 1017 to 1214 once", async () => {
    const { service } = await world();
    const db = accountDb(service, 100);
    const week = weekStart(service.clock.now);
    const day = Math.floor(service.clock.now / DAY);
    db.prepare("INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, 11, 22, 33, 44, 5, 1, 0.5, 0)").run(week, ALIAS);
    db.prepare("INSERT INTO model_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 11, 22, 33, 44)").run(day, ALIAS);
    db.prepare("INSERT INTO topup_usage (week_start, model, counted, prompt, cached, output, requests, failovers) VALUES (?, ?, 11, 22, 33, 44, 5, 1)").run(week, ALIAS);
    db.prepare("INSERT INTO topup_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 11, 22, 33, 44)").run(day, ALIAS);
    db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 123)").run(week, ALIAS);
    db.prepare("INSERT INTO reservations (id, amount, created_at, expires_at, model) VALUES ('r-old', 10, ?, ?, ?)").run(service.clock.now, service.clock.now + 1_000, ALIAS);
    db.prepare("INSERT INTO topups (id, tokens, used, created_at, expires_at, model) VALUES ('t-old', 100, 0, ?, ?, ?)").run(service.clock.now, service.clock.now + 1_000, ALIAS);
    markV1Only(db, "meta");

    const state = accountState(service);
    new AccountObject(state as never, service.env as never);
    const models = (table: string) => (db.prepare(`SELECT model FROM ${table}`).all() as Array<{ model: string }>).map((row) => row.model);
    for (const table of ["model_usage", "model_usage_daily", "topup_usage", "topup_usage_daily", "budget_usage", "reservations", "topups"]) {
      assert.deepEqual(models(table), [DEEPSEEK_MODEL], table);
    }
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = ?").get(V2) as { value: string }).value, "1");

    // An old Worker can write 1017 after v2: construction must consume it again.
    db.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 1)").run(week + 7 * DAY, ALIAS);
    new AccountObject(state as never, service.env as never);
    assert.equal((db.prepare("SELECT model FROM model_usage WHERE week_start = ?").get(week + 7 * DAY) as { model: string }).model, DEEPSEEK_MODEL);
  });

  it("merges prod-shaped Account rows under both ids: summed counters, v1-marker accounts included", async () => {
    const { service } = await world();
    const db = accountDb(service, 100);
    const week = weekStart(service.clock.now);
    const day = Math.floor(service.clock.now / DAY);
    // Prod shape: 1214 rows from the partial v1 migration beside 1017 rows written by the rolled-back code.
    db.prepare("INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, 100, 10, 5, 1, 4, 1, 0.4, 2)").run(week, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, 11, 22, 33, 44, 5, 1, 0.5, 3)").run(week, ALIAS);
    db.prepare("INSERT INTO model_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 100, 1, 2, 3)").run(day, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO model_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 11, 22, 33, 44)").run(day, ALIAS);
    db.prepare("INSERT INTO topup_usage (week_start, model, counted, prompt, cached, output, requests, failovers) VALUES (?, ?, 100, 1, 2, 3, 4, 0)").run(week, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO topup_usage (week_start, model, counted, prompt, cached, output, requests, failovers) VALUES (?, ?, 11, 22, 33, 44, 5, 1)").run(week, ALIAS);
    db.prepare("INSERT INTO topup_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 100, 1, 2, 3)").run(day, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO topup_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 11, 22, 33, 44)").run(day, ALIAS);
    db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 7)").run(week, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 123)").run(week, ALIAS);
    db.prepare("INSERT INTO reservations (id, amount, created_at, expires_at, model) VALUES ('r-new', 5, ?, ?, ?)").run(service.clock.now, service.clock.now + 1_000, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO reservations (id, amount, created_at, expires_at, model) VALUES ('r-old', 10, ?, ?, ?)").run(service.clock.now, service.clock.now + 1_000, ALIAS);
    db.prepare("INSERT INTO topups (id, tokens, used, created_at, expires_at, model) VALUES ('t-new', 50, 0, ?, ?, ?)").run(service.clock.now, service.clock.now + 1_000, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO topups (id, tokens, used, created_at, expires_at, model) VALUES ('t-old', 100, 0, ?, ?, ?)").run(service.clock.now, service.clock.now + 1_000, ALIAS);
    markV1Only(db, "meta");

    assert.doesNotThrow(() => new AccountObject(accountState(service) as never, service.env as never));
    const one = <T>(sql: string) => db.prepare(sql).get() as T;
    const usage = one<{ model: string; counted: number; prompt: number; cached: number; output: number; requests: number; failovers: number; cost_usd: number; trial_counted: number }>("SELECT * FROM model_usage");
    assert.deepEqual(
      { model: usage.model, counted: usage.counted, prompt: usage.prompt, cached: usage.cached, output: usage.output, requests: usage.requests, failovers: usage.failovers, cost_usd: usage.cost_usd, trial_counted: usage.trial_counted },
      { model: DEEPSEEK_MODEL, counted: 111, prompt: 32, cached: 38, output: 45, requests: 9, failovers: 2, cost_usd: 0.9, trial_counted: 5 },
    );
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM model_usage").get() as { n: number }).n, 1, "one merged 1214 row");
    const daily = one<{ model: string; counted: number; prompt: number; cached: number; output: number }>("SELECT * FROM model_usage_daily");
    assert.deepEqual({ model: daily.model, counted: daily.counted, prompt: daily.prompt, cached: daily.cached, output: daily.output }, { model: DEEPSEEK_MODEL, counted: 111, prompt: 23, cached: 35, output: 47 });
    const topup = one<{ counted: number; requests: number; failovers: number }>("SELECT counted, requests, failovers FROM topup_usage");
    assert.deepEqual({ ...topup }, { counted: 111, requests: 9, failovers: 1 });
    assert.equal((db.prepare("SELECT counted FROM topup_usage_daily").get() as { counted: number }).counted, 111);
    assert.equal((db.prepare("SELECT units FROM budget_usage").get() as { units: number }).units, 130);
    assert.deepEqual((db.prepare("SELECT id, model FROM reservations ORDER BY id").all() as Array<{ id: string; model: string }>).map((r) => `${r.id}:${r.model}`), [`r-new:${DEEPSEEK_MODEL}`, `r-old:${DEEPSEEK_MODEL}`]);
    assert.deepEqual((db.prepare("SELECT id, model FROM topups ORDER BY id").all() as Array<{ id: string; model: string }>).map((r) => `${r.id}:${r.model}`), [`t-new:${DEEPSEEK_MODEL}`, `t-old:${DEEPSEEK_MODEL}`]);
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = ?").get(V2) as { value: string }).value, "1");
    // Idempotent: a second construction changes nothing.
    new AccountObject(accountState(service) as never, service.env as never);
    assert.equal((db.prepare("SELECT counted FROM model_usage").get() as { counted: number }).counted, 111);
  });

  it("moves Directory request, probe, rollup, routing, share, cooldown and override rows from 1017 to 1214 once", async () => {
    const { service } = await world();
    const db = directoryDb(service);
    const now = service.clock.now;
    const day = Math.floor(now / DAY);
    const minute = Math.floor(now / 60_000);
    const week = weekStart(now);
    db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, ?, ?, ?, 10, 5, 0, 15, 0.001, 'ok')").run(now, ALIAS, ALIAS);
    db.prepare("INSERT INTO provider_probes (at, provider, model, ok) VALUES (?, 'openrelay', ?, 1)").run(now, ALIAS);
    db.prepare("INSERT INTO upstream_model_daily (day, upstream, model, requests) VALUES (?, 'openrelay', ?, 1)").run(day, ALIAS);
    db.prepare("INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests) VALUES (?, 100, 0, ?, 'openrelay', 1)").run(day, ALIAS);
    db.prepare("INSERT INTO provider_refusals_daily (day, upstream, model, status, reason, github_id, n) VALUES (?, 'openrelay', ?, 400, 'bad', 100, 1)").run(day, ALIAS);
    db.prepare("INSERT INTO upstream_last_ok (upstream, model, at) VALUES ('openrelay', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO performance_routing (model, active, pending, streak, evaluated_at) VALUES (?, 'openrelay', NULL, 1, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, 'openrelay', ?, 1, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES ('openrelay', ?, ?, 1)").run(ALIAS, now);
    db.prepare("INSERT INTO auto_pause_lift (upstream, model, lifted_at) VALUES ('openrelay', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO poor_model_alert (model, at) VALUES (?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (?, ?, 1, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO user_error_notices (model, at, requests, failures, rate) VALUES (?, ?, 1, 0, 0)").run(ALIAS, now);
    db.prepare("INSERT INTO use_descriptions (github_id, session_id, day, use, risk, category, model, created_at) VALUES (100, 's', ?, 'coding', 'low', 'dev', ?, ?)").run(day, ALIAS, now);
    db.prepare("INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, created_at) VALUES (100, NULL, 's', 'dev', 'allow', 0.9, 'ok', '[]', 'allow', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start) VALUES (?, 100, 0, 'plus', ?, 'openrelay', 10, 0, 5, 'v', 0.001, NULL, 0.001, 0, 'ok', 0, 0, 0, ?)").run(now, ALIAS, week);
    db.prepare("INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (?, ?, 0.1, 0.1)").run(week, `openrelay:${ALIAS}`);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(`cooldown:openrelay:${ALIAS}`);

    const oldOverrides: Array<[string, string, string]> = [
      ["modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017", "5", "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214"],
      ["firstChoicePercent.openrelay.deepseek-v4.1-flash-1017", "25", "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214"],
      ["percent.force.openrelay.deepseek-v4.1-flash-1017", "true", "percent.force.openrelay.deepseek-v4.1-flash-1214"],
      ["modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1017", "5", "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214"],
      ["firstChoicePercent.deepinfra.deepseek-v4.1-flash-1017", "25", "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214"],
      ["percent.force.deepinfra.deepseek-v4.1-flash-1017", "true", "percent.force.deepinfra.deepseek-v4.1-flash-1214"],
      ["luminalShortPromptPercent.deepseek-v4.1-flash-1017", "25", "luminalShortPromptPercent.deepseek-v4.1-flash-1214"],
    ];
    for (const [oldKey, value] of oldOverrides) db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(`override:${oldKey}`, value);
    // A canonical override already present wins; the old key is dropped.
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("override:modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214", "9");
    markV1Only(db, "settings");

    const state = directoryState(service);
    new DirectoryObject(state as never, service.env as never);
    const models = (table: string) => (db.prepare(`SELECT model FROM ${table}`).all() as Array<{ model: string }>).map((row) => row.model);
    for (const table of ["requests", "provider_probes", "upstream_model_daily", "burn_daily", "provider_refusals_daily", "upstream_last_ok", "performance_routing", "upstream_failure_minutes", "auto_pause", "auto_pause_lift", "poor_model_alert", "user_error_minutes", "user_error_notices", "use_descriptions", "moderation_decisions", "provider_attempts"]) {
      assert.deepEqual(models(table), [DEEPSEEK_MODEL], table);
    }
    assert.equal((db.prepare("SELECT asked_model FROM requests").get() as { asked_model: string }).asked_model, DEEPSEEK_MODEL);
    assert.deepEqual((db.prepare("SELECT share FROM share_weeks").all() as Array<{ share: string }>).map((row) => row.share), [`openrelay:${DEEPSEEK_MODEL}`]);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(`cooldown:openrelay:${ALIAS}`) as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(`cooldown:openrelay:${DEEPSEEK_MODEL}`) as { n: number }).n, 1);
    for (const [oldKey, value, newKey] of oldOverrides) {
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(`override:${oldKey}`) as { n: number }).n, 0, oldKey);
      const expected = oldKey === "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017" ? "9" : value;
      assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(`override:${newKey}`) as { value: string }).value, expected, newKey);
    }
    assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(V2) as { value: string }).value, "1");

    // An old Worker can write 1017 after v2: construction must consume it again.
    db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, ?, ?, ?, 1, 1, 0, 2, 0.001, 'ok')").run(now + 1, ALIAS, ALIAS);
    new DirectoryObject(state as never, service.env as never);
    assert.equal((db.prepare("SELECT model FROM requests WHERE at = ?").get(now + 1) as { model: string }).model, DEEPSEEK_MODEL);
  });

  it("merges prod-shaped Directory rows under both ids: counters summed, state keeps the newer at, v1-marker accounts still run", async () => {
    const { service } = await world();
    const db = directoryDb(service);
    const now = service.clock.now;
    const day = Math.floor(now / DAY);
    const minute = Math.floor(now / 60_000);
    const week = weekStart(now);
    const probe = (model: string, at: number) => db.prepare("INSERT INTO provider_probes (at, provider, model, ok) VALUES (?, 'openrelay', ?, 1)").run(at, model);
    probe(ALIAS, now);
    probe(DEEPSEEK_MODEL, now + 1);
    db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, ?, ?, ?, 10, 5, 0, 15, 0.001, 'ok')").run(now, DEEPSEEK_MODEL, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, ?, ?, ?, 10, 5, 0, 15, 0.001, 'ok')").run(now + 1, ALIAS, ALIAS);
    db.prepare("INSERT INTO use_descriptions (github_id, session_id, day, use, risk, category, model, created_at) VALUES (100, 's', ?, 'coding', 'low', 'dev', ?, ?)").run(day, ALIAS, now);
    db.prepare("INSERT INTO use_descriptions (github_id, session_id, day, use, risk, category, model, created_at) VALUES (100, 's', ?, 'coding', 'low', 'dev', ?, ?)").run(day, DEEPSEEK_MODEL, now + 1);
    db.prepare("INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, created_at) VALUES (100, NULL, 's', 'dev', 'allow', 0.9, 'ok', '[]', 'allow', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, created_at) VALUES (100, NULL, 's', 'dev', 'allow', 0.9, 'ok', '[]', 'allow', ?, ?)").run(DEEPSEEK_MODEL, now + 1);
    const attempt = (model: string, at: number) => db.prepare("INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start) VALUES (?, 100, 0, 'plus', ?, 'openrelay', 10, 0, 5, 'v', 0.001, NULL, 0.001, 0, 'ok', 0, 0, 0, ?)").run(at, model, week);
    attempt(ALIAS, now);
    attempt(DEEPSEEK_MODEL, now + 1);
    db.prepare("INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, 'openrelay', ?, 1, 0, 10, 5, 2, 0.1)").run(day, ALIAS);
    db.prepare("INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, 'openrelay', ?, 2, 1, 20, 10, 4, 0.2)").run(day, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd) VALUES (?, 100, 0, ?, 'openrelay', 1, 10, 5, 2, 0.1)").run(day, ALIAS);
    db.prepare("INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd) VALUES (?, 100, 0, ?, 'openrelay', 2, 20, 10, 4, 0.2)").run(day, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO provider_refusals_daily (day, upstream, model, status, reason, github_id, n) VALUES (?, 'openrelay', ?, 400, 'bad', 100, 2)").run(day, ALIAS);
    db.prepare("INSERT INTO provider_refusals_daily (day, upstream, model, status, reason, github_id, n) VALUES (?, 'openrelay', ?, 400, 'bad', 100, 3)").run(day, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, 'openrelay', ?, 1, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, 'openrelay', ?, 2, 1)").run(minute, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (?, ?, 1, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (?, ?, 2, 1)").run(minute, DEEPSEEK_MODEL);
    db.prepare("INSERT INTO upstream_last_ok (upstream, model, at) VALUES ('openrelay', ?, ?)").run(ALIAS, now + 5_000);
    db.prepare("INSERT INTO upstream_last_ok (upstream, model, at) VALUES ('openrelay', ?, ?)").run(DEEPSEEK_MODEL, now + 1_000);
    db.prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES ('openrelay', ?, ?, 7)").run(ALIAS, now + 5_000);
    db.prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES ('openrelay', ?, ?, 3)").run(DEEPSEEK_MODEL, now + 1_000);
    db.prepare("INSERT INTO auto_pause_lift (upstream, model, lifted_at) VALUES ('openrelay', ?, ?)").run(ALIAS, now + 1_000);
    db.prepare("INSERT INTO auto_pause_lift (upstream, model, lifted_at) VALUES ('openrelay', ?, ?)").run(DEEPSEEK_MODEL, now + 5_000);
    db.prepare("INSERT INTO performance_routing (model, active, pending, streak, evaluated_at) VALUES (?, 'deepinfra', NULL, 4, ?)").run(ALIAS, now + 5_000);
    db.prepare("INSERT INTO performance_routing (model, active, pending, streak, evaluated_at) VALUES (?, 'openrelay', NULL, 1, ?)").run(DEEPSEEK_MODEL, now + 1_000);
    db.prepare("INSERT INTO poor_model_alert (model, at) VALUES (?, ?)").run(ALIAS, now + 1_000);
    db.prepare("INSERT INTO poor_model_alert (model, at) VALUES (?, ?)").run(DEEPSEEK_MODEL, now + 5_000);
    db.prepare("INSERT INTO user_error_notices (model, at, requests, failures, rate) VALUES (?, ?, 1, 0, 0.1)").run(ALIAS, now + 5_000);
    db.prepare("INSERT INTO user_error_notices (model, at, requests, failures, rate) VALUES (?, ?, 2, 1, 0.2)").run(DEEPSEEK_MODEL, now + 1_000);
    db.prepare("INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (?, ?, 0.1, 0.2)").run(week, `openrelay:${ALIAS}`);
    db.prepare("INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (?, ?, 0.3, 0.4)").run(week, `openrelay:${DEEPSEEK_MODEL}`);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(`cooldown:openrelay:${ALIAS}`, String(now + 1_000));
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(`cooldown:openrelay:${DEEPSEEK_MODEL}`, String(now + 5_000));
    markV1Only(db, "settings");

    const state = directoryState(service);
    assert.doesNotThrow(() => new DirectoryObject(state as never, service.env as never));
    const one = <T>(sql: string) => db.prepare(sql).get() as T;
    const models = (table: string) => (db.prepare(`SELECT model FROM ${table}`).all() as Array<{ model: string }>).map((row) => row.model);
    for (const table of ["requests", "provider_probes", "use_descriptions", "moderation_decisions", "provider_attempts"]) {
      assert.deepEqual(models(table), [DEEPSEEK_MODEL, DEEPSEEK_MODEL], table);
    }
    const round = (value: number) => Math.round(value * 1e6) / 1e6;
    const up = one<{ requests: number; errors: number; prompt_tokens: number; cached_tokens: number; completion_tokens: number; credit_usd: number }>("SELECT requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd FROM upstream_model_daily");
    assert.deepEqual({ ...up, credit_usd: round(up.credit_usd) }, { requests: 3, errors: 1, prompt_tokens: 30, cached_tokens: 15, completion_tokens: 6, credit_usd: 0.3 });
    const burn = one<{ requests: number; prompt_tokens: number; cached_tokens: number; completion_tokens: number; cost_usd: number }>("SELECT requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd FROM burn_daily");
    assert.deepEqual({ ...burn, cost_usd: round(burn.cost_usd) }, { requests: 3, prompt_tokens: 30, cached_tokens: 15, completion_tokens: 6, cost_usd: 0.3 });
    assert.equal(one<{ n: number }>("SELECT n FROM provider_refusals_daily").n, 5);
    const failMin = one<{ requests: number; failures: number }>("SELECT requests, failures FROM upstream_failure_minutes");
    assert.deepEqual({ ...failMin }, { requests: 3, failures: 1 });
    const errMin = one<{ requests: number; failures: number }>("SELECT requests, failures FROM user_error_minutes");
    assert.deepEqual({ ...errMin }, { requests: 3, failures: 1 });
    // State: the newer at wins, and one row remains.
    assert.equal(one<{ at: number }>("SELECT at FROM upstream_last_ok").at, now + 5_000);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM upstream_last_ok").get() as { n: number }).n, 1);
    const paused = one<{ at: number; queue_id: number }>("SELECT at, queue_id FROM auto_pause");
    assert.deepEqual({ ...paused }, { at: now + 5_000, queue_id: 7 });
    assert.equal(one<{ lifted_at: number }>("SELECT lifted_at FROM auto_pause_lift").lifted_at, now + 5_000);
    const routing = one<{ active: string; streak: number; evaluated_at: number }>("SELECT active, streak, evaluated_at FROM performance_routing");
    assert.deepEqual({ ...routing }, { active: "deepinfra", streak: 4, evaluated_at: now + 5_000 });
    assert.equal(one<{ at: number }>("SELECT at FROM poor_model_alert").at, now + 5_000);
    const notice = one<{ at: number; rate: number }>("SELECT at, rate FROM user_error_notices");
    assert.deepEqual({ ...notice }, { at: now + 5_000, rate: 0.1 });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_error_notices").get() as { n: number }).n, 1);
    const share = one<{ share: string; credit_usd: number; user_usd: number }>("SELECT share, credit_usd, user_usd FROM share_weeks");
    assert.deepEqual({ share: share.share, credit_usd: round(share.credit_usd), user_usd: round(share.user_usd) }, { share: `openrelay:${DEEPSEEK_MODEL}`, credit_usd: 0.4, user_usd: 0.6 });
    assert.deepEqual((db.prepare("SELECT key, value FROM settings WHERE key LIKE 'cooldown:%'").all() as Array<{ key: string; value: string }>).map((row) => ({ ...row })), [{ key: `cooldown:openrelay:${DEEPSEEK_MODEL}`, value: String(now + 5_000) }]);
    assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(V2) as { value: string }).value, "1");
    // Idempotent: a second construction changes nothing.
    new DirectoryObject(state as never, service.env as never);
    assert.equal(one<{ requests: number }>("SELECT requests FROM upstream_model_daily").requests, 3);
  });

  it("a failed merge never throws from the constructor, serves, and is retried on the next call", async () => {
    const { service } = await world();
    const now = service.clock.now;
    const week = weekStart(now);
    const day = Math.floor(now / DAY);

    // Account: a trigger makes the merge fail (as a real key conflict did).
    const adb = accountDb(service, 100);
    adb.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 5)").run(week, DEEPSEEK_MODEL);
    adb.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 7)").run(week, ALIAS);
    adb.prepare("DELETE FROM meta WHERE key = ?").run(V2);
    adb.exec(`CREATE TRIGGER boom BEFORE INSERT ON model_usage WHEN NEW.model = '${DEEPSEEK_MODEL}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    let account: InstanceType<typeof AccountObject>;
    try {
      assert.doesNotThrow(() => {
        account = new AccountObject(accountState(service) as never, service.env as never);
      });
    } finally {
      console.error = originalError;
    }
    assert.ok(errors.some((line) => line.startsWith("model id migration failed")), errors.join(" | "));
    assert.equal((adb.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = ?").get(V2) as { n: number }).n, 0, "marker stays unset after a failure");
    assert.equal((adb.prepare("SELECT COUNT(*) AS n FROM model_usage").get() as { n: number }).n, 2, "rows untouched after a rolled-back merge");
    // Retry later on the same object: the call that runs the merge succeeds once the trigger is gone.
    adb.exec("DROP TRIGGER boom");
    await account!.meters(now);
    assert.equal((adb.prepare("SELECT counted FROM model_usage").get() as { counted: number }).counted, 12);
    assert.equal((adb.prepare("SELECT value FROM meta WHERE key = ?").get(V2) as { value: string }).value, "1");

    // Directory: same, on burn_daily.
    const ddb = directoryDb(service);
    ddb.prepare("INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests) VALUES (?, 100, 0, ?, 'openrelay', 1)").run(day, DEEPSEEK_MODEL);
    ddb.prepare("INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests) VALUES (?, 100, 0, ?, 'openrelay', 2)").run(day, ALIAS);
    ddb.prepare("DELETE FROM settings WHERE key = ?").run(V2);
    ddb.exec(`CREATE TRIGGER boom BEFORE INSERT ON burn_daily WHEN NEW.model = '${DEEPSEEK_MODEL}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const dirErrors: string[] = [];
    console.error = (...args: unknown[]) => {
      dirErrors.push(args.map(String).join(" "));
    };
    let directory: InstanceType<typeof DirectoryObject>;
    try {
      assert.doesNotThrow(() => {
        directory = new DirectoryObject(directoryState(service) as never, service.env as never);
      });
    } finally {
      console.error = originalError;
    }
    assert.ok(dirErrors.some((line) => line.startsWith("model id migration failed")), dirErrors.join(" | "));
    assert.equal((ddb.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(V2) as { n: number }).n, 0, "marker stays unset after a failure");
    assert.equal((ddb.prepare("SELECT COUNT(*) AS n FROM burn_daily").get() as { n: number }).n, 2, "rows untouched after a rolled-back merge");
    ddb.exec("DROP TRIGGER boom");
    await directory!.gate(now);
    assert.equal((ddb.prepare("SELECT requests FROM burn_daily").get() as { requests: number }).requests, 3);
    assert.equal((ddb.prepare("SELECT value FROM settings WHERE key = ?").get(V2) as { value: string }).value, "1");
  });
});
