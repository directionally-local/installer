import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, luminalUsage, completion, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { ALLOWED_MODELS, FREE_MODELS, HY4_ALIAS_MODEL, HY4_MODEL, modelById, upstreamsOf } from "../src/models.js";
import { configuredUpstreams, offeredModels, providerModels, providerSettings } from "../src/providers.js";
import { readFreeConfig } from "../src/config.js";
import { parseSettingsUpdate, readOverrides, validateValue } from "../src/runtime-config.js";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { weekStart } from "../src/week.js";
import { BUDGET_UNITS, budgetRate, isBudgetModel, planLimits } from "../src/plans.js";

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { DirectoryObject } = await import("../src/directory-object.js");
const { AccountObject } = await import("../src/account-object.js");

/**
 * ENG-1185: Hy4 Flash is Hy4.1 Flash: `tencent/hy4.1-flash` (DeepInfra wire `tencent/Hy4.1-flash`,
 * Fireworks backup `hy4p1-flash`). The old `tencent/hy4-flash` id is a hidden accepted alias:
 * requests, metering, Anthropic, runtime settings and stored rows resolve it to the new model,
 * while the public model lists show only the new id.
 */

const ALIAS = "tencent/hy4-flash";
const NEW = "tencent/hy4.1-flash";
const KIMI = "moonshotai/kimi-k3.1-pro";
const DAY = 86_400_000;
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const DEEPINFRA = { DEEPINFRA_API_KEY: "di_test_secret", DEEPINFRA_STATUS: "on", LUMINAL_API_KEY: "lum_test_secret" };
const FIREWORKS_ON = { FIREWORKS_API_KEY: "fw_test_secret", FIREWORKS_STATUS: "on" };

let ips = 0;
const ip = () => `10.43.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", ...DEEPINFRA, ...vars });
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

describe("Hy4.1 Flash and hidden Hy4 Flash alias: catalogue", () => {
  it("names Hy4.1 Flash, resolves the old id to it, and keeps DeepInfra first and Fireworks second", () => {
    assert.equal(HY4_MODEL, NEW);
    assert.equal(HY4_ALIAS_MODEL, ALIAS);
    const model = modelById(HY4_MODEL)!;
    assert.equal(model.name, "Hy4.1 Flash");
    assert.equal(modelById(ALIAS), model);
    assert.deepEqual(model.prices, { input: 0.056, cached: 0.0024, output: 0.2248 });
    assert.deepEqual(
      upstreamsOf(model).map((upstream) => [upstream.provider, upstream.upstreamModel]),
      [
        ["deepinfra", "tencent/Hy4.1-flash"],
        ["fireworks", "accounts/fireworks/models/hy4p1-flash"],
      ],
    );
    assert.deepEqual(upstreamsOf(model)[1]!.creditPrices, { input: 0.07, cached: 0.003, output: 0.281 });
    const hy4Models = FREE_MODELS.filter((entry) => entry.line === "hy4");
    assert.deepEqual(hy4Models.map((entry) => entry.id), [HY4_MODEL]);
    assert.ok(ALLOWED_MODELS.includes(HY4_MODEL));
    assert.ok(!ALLOWED_MODELS.includes(ALIAS));
    assert.deepEqual(providerModels("deepinfra").map((m) => m.id).includes(HY4_MODEL), true);
    assert.deepEqual(providerModels("fireworks").map((m) => m.id).includes(HY4_MODEL), true);
    assert.ok(!providerModels("deepinfra").some((m) => m.id === ALIAS));
  });

  it("keeps the 0.667x budget rate and the plan caps under the new id", () => {
    assert.deepEqual(budgetRate(NEW), { model: NEW, rate: 2 / 3 });
    assert.deepEqual(budgetRate(ALIAS), { model: NEW, rate: 2 / 3 });
    assert.equal(isBudgetModel(NEW), true);
    assert.equal(isBudgetModel(ALIAS), true);
    const config = readFreeConfig({ ...BASE_ENV });
    for (const [plan, expected] of [["starter", 100_000_000], ["plus", 450_000_000], ["max", 1_500_000_000]] as const) {
      const limit = planLimits(plan, { ...config, cachedTokenWeight: 0.02 }).find((entry) => entry.model === NEW);
      assert.ok(limit, plan);
      assert.equal(limit!.name, "Hy4.1 Flash");
      assert.equal(limit!.realTokens, expected);
      assert.equal(planLimits(plan, { ...config, cachedTokenWeight: 0.02 }).some((entry) => entry.model === ALIAS), false);
    }
  });
});

describe("Hy4.1 Flash alias: model lists and routing", () => {
  it("lists Hy4.1 Flash and not the old id on /v1/models, and after the plan maps it for a Plus account", async () => {
    const { service, token } = await world({ PAID_PLANS: "true" });
    await subscribe(service, "plus");
    const list = await service.request("GET", "/v1/models", { token, ip: ip() });
    assert.equal(list.status, 200, await list.clone().text());
    const entries = ((await list.json()) as { data: Array<{ id: string; name: string }> }).data;
    const ids = entries.map((entry) => entry.id);
    assert.ok(ids.includes(NEW));
    assert.ok(!ids.includes(ALIAS));
    assert.equal(entries.find((entry) => entry.id === NEW)!.name, "Hy4.1 Flash");
  });

  it("lists Hy4.1 Flash and its 0.667x rate under the new id on /v1/plans, never the old id", async () => {
    const { service } = await world();
    const response = await service.request("GET", "/v1/plans", { ip: ip() });
    assert.equal(response.status, 200, await response.clone().text());
    const plans = ((await response.json()) as { plans: Array<{ id: string; models: Array<{ model: string; name: string }>; budget: { rates: Record<string, number> } }> }).plans;
    const plus = plans.find((plan) => plan.id === "plus")!;
    assert.deepEqual(plus.models.filter((model) => model.model === NEW || model.model === ALIAS).map((model) => [model.model, model.name]), [[NEW, "Hy4.1 Flash"]]);
    assert.equal(plus.budget.rates.hy4, 0.667);
  });

  it("serves the old alias on DeepInfra under the new wire id and records the new id", async () => {
    const { service, token } = await world();
    const response = await chat(service, token, ALIAS);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.deepinfra[0]!.body.model, "tencent/Hy4.1-flash");
    await service.settle();
    const row = directoryDb(service).prepare("SELECT model, asked_model, upstream FROM requests ORDER BY id DESC LIMIT 1").get() as { model: string; asked_model: string; upstream: string };
    assert.deepEqual({ ...row }, { model: NEW, asked_model: NEW, upstream: "deepinfra" });
  });

  it("fails over to Fireworks' hy4p1-flash wire id and still records the new id", async () => {
    const { service, token } = await world(FIREWORKS_ON);
    service.setDeepInfra(() => Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "3" } }));
    const response = await chat(service, token, ALIAS);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.fireworks.length, 1);
    assert.equal(service.calls.fireworks[0]!.body.model, "accounts/fireworks/models/hy4p1-flash");
    await service.settle();
    const row = directoryDb(service).prepare("SELECT model, asked_model, upstream FROM requests ORDER BY id DESC LIMIT 1").get() as { model: string; asked_model: string; upstream: string };
    assert.deepEqual({ ...row }, { model: NEW, asked_model: NEW, upstream: "fireworks" });
  });

  it("meters a paid alias request under the new id, on /v1/usage and /web/account", async () => {
    const { service, token } = await world({ PAID_PLANS: "true" });
    await subscribe(service, "plus");
    assert.equal((await chat(service, token, ALIAS)).status, 200);
    await service.settle();
    const db = accountDb(service, 100);
    const rows = db.prepare("SELECT model FROM model_usage WHERE week_start = ?").all(weekStart(service.clock.now)) as Array<{ model: string }>;
    assert.ok(rows.some((row) => row.model === NEW));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM model_usage WHERE model = ?").get(ALIAS) as { n: number }).n, 0);

    const usageResponse = await service.request("GET", "/v1/usage", { token, ip: ip() });
    assert.equal(usageResponse.status, 200, await usageResponse.clone().text());
    const usage = (await usageResponse.json()) as { models: Array<{ model: string; countedUsed: number }> };
    const hy4 = usage.models.filter((row) => row.model === NEW || row.model === ALIAS);
    assert.equal(hy4.length, 1);
    assert.equal(hy4[0]!.model, NEW);
    assert.ok(hy4[0]!.countedUsed > 0);

    const web = await webToken(service, { id: 100, login: "alice" });
    const account = await service.request("GET", "/web/account", { token: web, headers: DL });
    assert.equal(account.status, 200, await account.clone().text());
    const limits = ((await account.json()) as { limits: Array<{ model: string; countedUsed: number }> }).limits.filter((row) => row.model === NEW || row.model === ALIAS);
    assert.equal(limits.length, 1);
    assert.equal(limits[0]!.model, NEW);
    assert.ok(limits[0]!.countedUsed > 0);
  });

  it("serves the alias on the Anthropic endpoint and reports the new model id", async () => {
    const { service, token } = await world();
    const minted = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
    assert.equal(minted.status, 201, await minted.clone().text());
    const key = ((await minted.json()) as { key: string }).key;
    service.setDeepInfra(() => Response.json({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }], usage: luminalUsage(120, 4, 100) }));
    const response = await service.request("POST", "/anthropic/v1/messages?beta=true", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: { model: ALIAS, max_tokens: 1024, messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { model: string };
    assert.equal(body.model, NEW);
    assert.equal(response.headers.get("x-dl-served-model"), NEW);
    assert.equal(service.calls.deepinfra.at(-1)!.body.model, "tencent/Hy4.1-flash");
  });
});

describe("Hy4.1 Flash alias: runtime config and grants", () => {
  it("normalizes the old id in provider model lists (stored override, admin update, env)", () => {
    assert.deepEqual(validateValue({ kind: "models" }, [ALIAS, KIMI]), [NEW, KIMI]);
    assert.deepEqual(parseSettingsUpdate({ "providerModels.deepinfra": [ALIAS, KIMI] }), { changes: [{ key: "providerModels.deepinfra", value: [NEW, KIMI] }] });
    const overrides = readOverrides([
      { key: "override:providerModels.deepinfra", value: JSON.stringify([MODEL, KIMI, ALIAS, "z-ai/glm-5.3-flash"]) },
      { key: "override:providerModels.fireworks", value: JSON.stringify([MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", ALIAS]) },
    ]);
    assert.deepEqual(overrides["providerModels.deepinfra"], [MODEL, KIMI, NEW, "z-ai/glm-5.3-flash"]);
    assert.deepEqual(overrides["providerModels.fireworks"], [MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", NEW]);
    const config = readFreeConfig({ ...BASE_ENV, ...DEEPINFRA, DEEPINFRA_MODELS: `${MODEL},${ALIAS},${KIMI}` });
    assert.deepEqual(providerSettings(config, "deepinfra").models, [MODEL, NEW, KIMI]);
  });

  it("matches the new id when the config still lists the old alias (old-version DO config during a split deploy)", () => {
    const base = readFreeConfig({ ...BASE_ENV, ...DEEPINFRA, ...FIREWORKS_ON });
    const stale = {
      ...base,
      "providerModels.deepinfra": [MODEL, KIMI, ALIAS, "z-ai/glm-5.3-flash"],
      "providerModels.fireworks": [MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", ALIAS],
    } as typeof base;
    assert.deepEqual(providerSettings(stale, "deepinfra").models, [MODEL, KIMI, NEW, "z-ai/glm-5.3-flash"]);
    assert.deepEqual(providerSettings(stale, "fireworks").models, [MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", NEW]);
    assert.ok(offeredModels(stale).some((model) => model.id === NEW), "a config still listing the old alias still offers Hy4.1 Flash");
    assert.deepEqual(configuredUpstreams(stale, modelById(NEW)!), ["deepinfra"]);
    assert.ok(configuredUpstreams(stale, modelById(NEW)!).includes("deepinfra"), "DeepInfra still serves the renamed model from a stale alias config");
  });

  it("normalizes an alias-scoped admin grant to the new model id", async () => {
    const { service } = await world();
    await service.account(100).grantTopup({ id: "grant:hy4-alias", tokens: 1_000, createdAt: service.clock.now, expiresAt: service.clock.now + DAY, model: ALIAS });
    const grant = accountDb(service, 100).prepare("SELECT model FROM topups WHERE id = 'grant:hy4-alias'").get() as { model: string };
    assert.equal(grant.model, NEW);
  });
});

describe("Hy4.1 Flash alias: stored-data migration (ENG-1185)", () => {
  const MARK = "model_id_hy4_v1";
  const accountState = (service: Service, account = 100) => (service.namespaces.ACCOUNT!.instances.get(accountObjectName(account)) as { state: unknown }).state;
  const directoryState = (service: Service) => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: unknown }).state;

  it("moves Account meter, lapse, reservation and top-up rows from the old id to the new one once", async () => {
    const { service } = await world();
    const db = accountDb(service, 100);
    const now = service.clock.now;
    const week = weekStart(now);
    const day = Math.floor(now / DAY);
    db.prepare("DELETE FROM meta WHERE key = ?").run(MARK);
    db.prepare("INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, 11, 22, 33, 44, 5, 1, 0.5, 0)").run(week, ALIAS);
    db.prepare("INSERT INTO model_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 11, 22, 33, 44)").run(day, ALIAS);
    db.prepare("INSERT INTO topup_usage (week_start, model, counted, prompt, cached, output, requests, failovers) VALUES (?, ?, 11, 22, 33, 44, 5, 1)").run(week, ALIAS);
    db.prepare("INSERT INTO topup_usage_daily (day, model, counted, prompt, cached, output) VALUES (?, ?, 11, 22, 33, 44)").run(day, ALIAS);
    db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 123)").run(week, ALIAS);
    db.prepare("INSERT INTO lapse_usage (lapse_start, week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (1, ?, ?, 7, 1, 2, 3, 1, 0, 0.1, 0)").run(week, ALIAS);
    db.prepare("INSERT INTO lapse_usage_daily (lapse_start, day, model, counted, prompt, cached, output) VALUES (1, ?, ?, 7, 1, 2, 3)").run(day, ALIAS);
    db.prepare("INSERT INTO reservations (id, amount, created_at, expires_at, model) VALUES ('r-old', 10, ?, ?, ?)").run(now, now + 1_000, ALIAS);
    db.prepare("INSERT INTO topups (id, tokens, used, created_at, expires_at, model) VALUES ('t-old', 100, 0, ?, ?, ?)").run(now, now + 1_000, ALIAS);

    const state = accountState(service);
    new AccountObject(state as never, service.env as never);
    const models = (table: string) => (db.prepare(`SELECT model FROM ${table}`).all() as Array<{ model: string }>).map((row) => row.model);
    for (const table of ["model_usage", "model_usage_daily", "topup_usage", "topup_usage_daily", "budget_usage", "lapse_usage", "lapse_usage_daily", "reservations", "topups"]) {
      assert.deepEqual(models(table), [NEW], table);
    }
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = ?").get(MARK) as { value: string }).value, "1");

    // An old Worker can write the old id after the merge: construction consumes it again.
    db.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 1)").run(week + 7 * DAY, ALIAS);
    new AccountObject(state as never, service.env as never);
    assert.equal((db.prepare("SELECT model FROM model_usage WHERE week_start = ?").get(week + 7 * DAY) as { model: string }).model, NEW);
  });

  it("merges Account rows under both ids: counters summed", async () => {
    const { service } = await world();
    const db = accountDb(service, 100);
    const week = weekStart(service.clock.now);
    db.prepare("DELETE FROM meta WHERE key = ?").run(MARK);
    db.prepare("INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, 100, 10, 5, 1, 4, 1, 0.4, 2)").run(week, NEW);
    db.prepare("INSERT INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, 11, 22, 33, 44, 5, 1, 0.5, 3)").run(week, ALIAS);
    db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 7)").run(week, NEW);
    db.prepare("INSERT INTO budget_usage (week_start, model, units) VALUES (?, ?, 123)").run(week, ALIAS);
    new AccountObject(accountState(service) as never, service.env as never);
    const usage = db.prepare("SELECT * FROM model_usage").get() as { model: string; counted: number; prompt: number; requests: number; trial_counted: number };
    assert.deepEqual({ model: usage.model, counted: usage.counted, prompt: usage.prompt, requests: usage.requests, trial_counted: usage.trial_counted }, { model: NEW, counted: 111, prompt: 32, requests: 9, trial_counted: 5 });
    assert.equal((db.prepare("SELECT units FROM budget_usage").get() as { units: number }).units, 130);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM model_usage").get() as { n: number }).n, 1);
  });
});

describe("Hy4.1 Flash alias: Directory stored-data migration (ENG-1185)", () => {
  const MARK = "model_id_hy4_v1";
  const directoryState = (service: Service) => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: unknown }).state;

  it("moves requests, probes, rollups, finance, routing, share and cooldown rows from the old id once", async () => {
    const { service } = await world();
    const db = directoryDb(service);
    const now = service.clock.now;
    const day = Math.floor(now / DAY);
    const minute = Math.floor(now / 60_000);
    const week = weekStart(now);
    db.prepare("DELETE FROM settings WHERE key = ?").run(MARK);
    db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, ?, ?, ?, 10, 5, 0, 15, 0.001, 'ok')").run(now, ALIAS, ALIAS);
    db.prepare("INSERT INTO provider_probes (at, provider, model, ok) VALUES (?, 'deepinfra', ?, 1)").run(now, ALIAS);
    db.prepare("INSERT INTO upstream_model_daily (day, upstream, model, requests) VALUES (?, 'deepinfra', ?, 1)").run(day, ALIAS);
    db.prepare("INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests) VALUES (?, 100, 0, ?, 'deepinfra', 1)").run(day, ALIAS);
    db.prepare("INSERT INTO provider_refusals_daily (day, upstream, model, status, reason, github_id, n) VALUES (?, 'deepinfra', ?, 400, 'bad', 100, 1)").run(day, ALIAS);
    db.prepare("INSERT INTO request_finance (id, at, account_id, is_admin, model, provider, status, upstream_outcome, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, charged_usd, supplier_cash_usd, supplier_credit_usd, currency, rate_provenance, schema_version) VALUES (9001, ?, 100, 0, ?, 'deepinfra', 'ok', NULL, 10, 0, 5, 15, 0.001, 0, 0.001, 'USD', 'configured', 1)").run(now, ALIAS);
    db.prepare("INSERT INTO upstream_last_ok (upstream, model, at) VALUES ('deepinfra', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO performance_routing (model, active, pending, streak, evaluated_at) VALUES (?, 'deepinfra', NULL, 1, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, 'deepinfra', ?, 1, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO upstream_failure_observations (minute, upstream, model, timeouts, content_timeouts, provider_failures) VALUES (?, 'deepinfra', ?, 1, 0, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES ('deepinfra', ?, ?, 1)").run(ALIAS, now);
    db.prepare("INSERT INTO auto_pause_lift (upstream, model, lifted_at) VALUES ('deepinfra', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO poor_model_alert (model, at) VALUES (?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (?, ?, 1, 0)").run(minute, ALIAS);
    db.prepare("INSERT INTO user_error_notices (model, at, requests, failures, rate) VALUES (?, ?, 1, 0, 0)").run(ALIAS, now);
    db.prepare("INSERT INTO use_descriptions (github_id, session_id, day, use, risk, category, model, created_at) VALUES (100, 's', ?, 'coding', 'low', 'dev', ?, ?)").run(day, ALIAS, now);
    db.prepare("INSERT INTO moderation_decisions (github_id, label_id, session_id, category, verdict, confidence, reason, signals, action, model, created_at) VALUES (100, NULL, 's', 'dev', 'allow', 0.9, 'ok', '[]', 'allow', ?, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start) VALUES (?, 100, 0, 'plus', ?, 'deepinfra', 10, 0, 5, 'v', 0.001, NULL, 0.001, 0, 'ok', 0, 0, 0, ?)").run(now, ALIAS, week);
    db.prepare("INSERT INTO conversation_provider (conversation_key, model, tier, provider, cache_share, updated_at) VALUES ('conv-old', ?, 'free', 'deepinfra', NULL, ?)").run(ALIAS, now);
    db.prepare("INSERT INTO conversation_switches (at, model, tier, from_provider, to_provider, reason) VALUES (?, ?, 'free', 'deepinfra', 'openrelay', 'floor')").run(now, ALIAS);
    db.prepare("INSERT INTO supplier_cost_daily (day, github_id, is_admin, upstream, model, requests, usd, attempts, attempts_usd) VALUES (?, 100, 0, 'deepinfra', ?, 1, 0.01, 0, 0)").run(day, ALIAS);
    db.prepare("INSERT INTO allocator_decisions (github_id, at, from_tokens, to_tokens, outcome, decision, reason, rule, model, error, inputs) VALUES (100, ?, 1, 2, 'ok', NULL, '', NULL, ?, '', '{}')").run(now, ALIAS);
    db.prepare("INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (?, ?, 0.1, 0.1)").run(week, `deepinfra:${ALIAS}`);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(`cooldown:deepinfra:${ALIAS}`);

    const state = directoryState(service);
    new DirectoryObject(state as never, service.env as never);
    const models = (table: string) => (db.prepare(`SELECT model FROM ${table}`).all() as Array<{ model: string }>).map((row) => row.model);
    for (const table of ["requests", "provider_probes", "upstream_model_daily", "burn_daily", "provider_refusals_daily", "request_finance", "upstream_last_ok", "performance_routing", "upstream_failure_minutes", "upstream_failure_observations", "auto_pause", "auto_pause_lift", "poor_model_alert", "user_error_minutes", "user_error_notices", "use_descriptions", "moderation_decisions", "provider_attempts", "conversation_provider", "conversation_switches", "supplier_cost_daily", "allocator_decisions"]) {
      assert.deepEqual(models(table), [NEW], table);
    }
    assert.equal((db.prepare("SELECT asked_model FROM requests").get() as { asked_model: string }).asked_model, NEW);
    assert.deepEqual((db.prepare("SELECT share FROM share_weeks").all() as Array<{ share: string }>).map((row) => row.share), [`deepinfra:${NEW}`]);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(`cooldown:deepinfra:${ALIAS}`) as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(`cooldown:deepinfra:${NEW}`) as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT value FROM settings WHERE key = ?").get(MARK) as { value: string }).value, "1");

    // An old Worker can write the old id after the merge: construction consumes it again.
    db.prepare("INSERT INTO provider_probes (at, provider, model, ok) VALUES (?, 'deepinfra', ?, 1)").run(now + 1, ALIAS);
    new DirectoryObject(state as never, service.env as never);
    assert.deepEqual(models("provider_probes"), [NEW, NEW]);
  });
});
