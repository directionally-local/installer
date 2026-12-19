import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, openRelayCompletion, openRelayUsage, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { ALLOWED_MODELS, DEEPSEEK_ALIAS_MODEL, DEEPSEEK_MODEL, FREE_MODELS, modelById } from "../src/models.js";
import { providerModels, providerSettings } from "../src/providers.js";
import { readFreeConfig } from "../src/config.js";
import { applyOverrides, parseSettingsUpdate, readOverrides, validateValue } from "../src/runtime-config.js";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { weekStart } from "../src/week.js";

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
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function freeAccount(service: Service, user: { id: number; login: string; email?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL });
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
  it("names the 1214 model, resolves the 1017 alias to it, and drops Autoloops from DeepSeek", () => {
    assert.equal(DEEPSEEK_MODEL, "deepseek/deepseek-v4.1-flash-1214");
    assert.equal(DEEPSEEK_ALIAS_MODEL, ALIAS);
    const model = modelById(DEEPSEEK_MODEL)!;
    assert.equal(model.name, "DeepSeek V4.1 Flash 1214");
    assert.equal(modelById(ALIAS), model);
    const standard = FREE_MODELS.filter((entry) => entry.id.startsWith("deepseek/deepseek-v4.1-flash") && entry.ultraFastOnly !== true);
    assert.deepEqual(standard.map((entry) => entry.id), [DEEPSEEK_MODEL]);
    assert.ok(ALLOWED_MODELS.includes(DEEPSEEK_MODEL));
    assert.ok(!ALLOWED_MODELS.includes(ALIAS));
    assert.deepEqual(providerModels("autoloops"), []);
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

describe("DeepSeek alias: one-time stored-data migration", () => {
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
    db.prepare("DELETE FROM meta WHERE key = 'model_id_1214'").run();

    const state = (service.namespaces.ACCOUNT!.instances.get("gh:100") as { state: unknown }).state;
    new AccountObject(state as never, service.env as never);
    const models = (table: string) => (db.prepare(`SELECT model FROM ${table}`).all() as Array<{ model: string }>).map((row) => row.model);
    for (const table of ["model_usage", "model_usage_daily", "topup_usage", "topup_usage_daily", "budget_usage", "reservations", "topups"]) {
      assert.deepEqual(models(table), [DEEPSEEK_MODEL], table);
    }
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'model_id_1214'").get() as { value: string }).value, "1");

    // One-time: a row written with the old id after the marker stays as written.
    db.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 1)").run(week + 7 * DAY, ALIAS);
    new AccountObject(state as never, service.env as never);
    assert.equal((db.prepare("SELECT model FROM model_usage WHERE week_start = ?").get(week + 7 * DAY) as { model: string }).model, ALIAS);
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
    db.prepare("DELETE FROM settings WHERE key = 'model_id_1214'").run();

    const state = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: unknown }).state;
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
    assert.equal((db.prepare("SELECT value FROM settings WHERE key = 'model_id_1214'").get() as { value: string }).value, "1");

    // One-time: a row written with the old id after the marker stays as written.
    db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, ?, ?, ?, 1, 1, 0, 2, 0.001, 'ok')").run(now + 1, ALIAS, ALIAS);
    new DirectoryObject(state as never, service.env as never);
    assert.equal((db.prepare("SELECT model FROM requests WHERE at = ?").get(now + 1) as { model: string }).model, ALIAS);
  });
});
