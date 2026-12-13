import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { RATE_VERSION, attemptListPrices, modelById } from "../src/models.js";
import { costAtPrices, type Usage } from "../src/quota.js";
import { countedLimit, usdPerMillionReal } from "../src/plans.js";
import { readFreeConfig } from "../src/config.js";

/**
 * ENG-514: the global provider-attempt ledger. Every provider attempt leaves exactly one row,
 * not one per user request: a retry, a failover or a fallback is its own attempt and its own
 * row, and a failed, cancelled or abandoned attempt is costed too, never assumed free. The row
 * holds the actual cost at list rate before promo credits, the shadow cost the same attempt
 * carries under the normal plan meter, and their difference (incremental).
 */

const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "lum_test_dummy" };
const LIMITS = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
/** Plus's normal weekly DeepSeek counted cap (300M real at the default mix). */
const PLUS_CAP = countedLimit(300_000_000, readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s", ...KEYS }).cachedTokenWeight);

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  // ENG-514 slice 2: uncapped admission needs the explicit Monday activation.
  if (vars.DEEPSEEK_UNCAPPED_TEST === "true") await service.activateStopLoss();
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model = MODEL) => service.request("POST", "/v1/chat/completions", { token, body: { model, messages: [{ role: "user", content: "hello" }] } });

/** Makes an account a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** The ledger's rows, oldest first. */
function ledger(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT * FROM provider_attempts ORDER BY id").all() as Array<Record<string, any>>;
}

/**
 * The exact figures a successful attempt under the normal weekly cap should carry: the whole
 * attempt is shadow, so incremental is 0 (Sina's B: only spend past the cap is incremental).
 */
function figures(usage: Usage, provider: "luminal" | "openai" | "deepinfra", model = MODEL) {
  const prices = attemptListPrices(modelById(model)!, provider);
  const actual = costAtPrices(usage, prices);
  return { prices, actual, shadow: actual, incremental: 0 };
}

const rateLimited = () => new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });

describe("ENG-514: the provider-attempt ledger", () => {
  it("writes one row for a successful Plus DeepSeek attempt, costed at list rate", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    const prompt = 1_000;
    const completionTokens = 200;
    const cached = 400;
    service.setLuminal(() => completion(luminalUsage(prompt, completionTokens, cached)));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();

    const rows = ledger(service);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    const usage: Usage = { promptTokens: prompt, completionTokens, cachedTokens: cached, costUsd: undefined };
    const expected = figures(usage, "luminal");
    assert.equal(row.github_id, 100);
    assert.equal(row.plan, "plus");
    assert.equal(row.model, MODEL);
    assert.equal(row.provider, "luminal");
    assert.equal(row.status, "ok");
    assert.equal(row.estimated, 0);
    assert.equal(row.uncapped, 0);
    assert.equal(row.rate_version, RATE_VERSION);
    assert.equal(row.prompt_tokens, prompt);
    assert.equal(row.cached_tokens, cached);
    assert.equal(row.completion_tokens, completionTokens);
    assert.ok(Math.abs(row.actual_usd - expected.actual) < 1e-12, `actual ${row.actual_usd} vs ${expected.actual}`);
    assert.ok(Math.abs(row.shadow_usd - expected.shadow) < 1e-12, `shadow ${row.shadow_usd} vs ${expected.shadow}`);
    assert.ok(Math.abs(row.incremental_usd - expected.incremental) < 1e-12, `incremental ${row.incremental_usd} vs ${expected.incremental}`);
  });

  it("marks an uncapped DeepSeek attempt uncapped = 1", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    const prompt = 1_000;
    const completionTokens = 200;
    const cached = 400;
    service.setLuminal(() => completion(luminalUsage(prompt, completionTokens, cached)));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();

    const rows = ledger(service);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    const usage: Usage = { promptTokens: prompt, completionTokens, cachedTokens: cached, costUsd: undefined };
    const expected = figures(usage, "luminal");
    assert.equal(row.uncapped, 1);
    assert.equal(row.estimated, 0);
    assert.ok(Math.abs(row.actual_usd - expected.actual) < 1e-12);
    assert.ok(Math.abs(row.shadow_usd - expected.shadow) < 1e-12);
    assert.ok(Math.abs(row.incremental_usd - expected.incremental) < 1e-12);
  });

  it("costs a failed attempt with no usage as an estimate, never free", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    service.setLuminal(rateLimited);
    const response = await chat(service, token);
    assert.equal(response.status, 429);
    await service.settle();

    const rows = ledger(service);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.ok(String(row.status).startsWith("upstream_"), String(row.status));
    assert.equal(row.estimated, 1);
    assert.ok(row.actual_usd > 0, String(row.actual_usd));
    assert.ok(row.shadow_usd > 0, String(row.shadow_usd));
    assert.ok(Math.abs(row.incremental_usd - (row.actual_usd - row.shadow_usd)) < 1e-12);
  });

  it("writes one row per attempt when a request retries on its fallback", async () => {
    const { service, token } = await world();
    service.setOpenAI(rateLimited);
    service.setLuminal(() => completion(luminalUsage(1_000, 200, 400)));
    const response = await chat(service, token, "gpt-6-luna");
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();

    const rows = ledger(service);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.provider, "openai");
    assert.ok(String(rows[0]!.status).startsWith("upstream_"), String(rows[0]!.status));
    assert.equal(rows[0]!.estimated, 1);
    assert.equal(rows[1]!.provider, "luminal");
    assert.equal(rows[1]!.status, "ok");
    assert.equal(rows[1]!.estimated, 0);
    assert.equal(rows[1]!.model, MODEL);
  });

  it("does not write a second row when the same reservation is settled twice", async () => {
    const { service } = await world();
    const account = service.account(100) as any;
    const reserved = await account.reserve({ pool: "deepseek", promptEstimate: 1_000, requestedMaxTokens: 100, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL });
    assert.equal(reserved.ok, true);
    const usage: Usage = { promptTokens: 1_200, completionTokens: 34, cachedTokens: 1_000, costUsd: undefined };
    const input = {
      reservationId: reserved.reservationId,
      charged: 254,
      costUsd: 0.001,
      rawTokens: 1_234,
      usage,
      limits: LIMITS,
      now: service.clock.now,
      record: { githubId: 100, isAdmin: false, at: service.clock.now, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal" },
      credit: { prices: attemptListPrices(modelById(MODEL)!, "luminal") },
    };
    await account.settle(input);
    await account.settle(input);
    const rows = ledger(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "ok");
  });

  it("writes a row for a top-up-sourced settlement", async () => {
    const { service } = await world();
    const account = service.account(100) as any;
    await account.grantTopup({ id: "pack:test", tokens: 100_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + 30 * DAY });
    // A prompt past the weekly token room falls through to the pack.
    const reserved = await account.reserve({ pool: "luna", promptEstimate: 60_000_000, requestedMaxTokens: undefined, limits: LIMITS, now: service.clock.now, provider: "openai", model: "gpt-6-luna" });
    assert.equal(reserved.ok, true);
    assert.equal(reserved.source, "topup");
    const usage: Usage = { promptTokens: 1_200, completionTokens: 34, cachedTokens: 1_000, costUsd: undefined };
    await account.settle({
      reservationId: reserved.reservationId,
      charged: 254,
      costUsd: 0.001,
      rawTokens: 1_234,
      usage,
      limits: LIMITS,
      now: service.clock.now,
      record: { githubId: 100, isAdmin: false, at: service.clock.now, model: "gpt-6-luna", status: "ok", latencyMs: 5, upstream: "openai" },
      credit: { prices: attemptListPrices(modelById("gpt-6-luna")!, "openai") },
    });
    const rows = ledger(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.model, "gpt-6-luna");
    assert.equal(rows[0]!.provider, "openai");
    assert.equal(rows[0]!.status, "ok");
  });

  it("writes an abandoned attempt's row when the sweep settles it", async () => {
    const { service, token } = await world();
    service.setLuminal(() => new Promise<Response>(() => {})); // never answers: the caller hung up
    void chat(service, token);
    await new Promise((resolve) => setTimeout(resolve, 50));
    service.clock.now += 31 * 60_000;
    assert.equal(await service.account(100).sweep(service.clock.now), 1, "one reservation was left");

    const rows = ledger(service);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.status, "abandoned");
    assert.equal(row.estimated, 1);
    assert.equal(row.provider, "luminal");
    assert.equal(row.model, MODEL);
    assert.ok(row.actual_usd > 0, String(row.actual_usd));
    assert.ok(row.shadow_usd > 0, String(row.shadow_usd));
    assert.ok(Math.abs(row.incremental_usd - (row.actual_usd - row.shadow_usd)) < 1e-12);
  });

  it("writes plan \"free\" for a non-paying account's DeepSeek attempt", async () => {
    const { service, token } = await world();
    service.setLuminal(() => completion(luminalUsage(1_000, 200, 400)));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const rows = ledger(service);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.plan, "free");
  });
});

describe("ENG-514: incremental is the spend past the account's normal weekly cap", () => {
  const countedOf = (row: Record<string, any>) => row.prompt_tokens - row.cached_tokens + row.completion_tokens + Math.ceil(row.cached_tokens * 0.02);

  it("under the cap: incremental 0 and shadow is the full actual cost", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(1_000, 100, 400)));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const row = ledger(service)[0]!;
    assert.equal(row.uncapped, 1);
    assert.equal(row.incremental_usd, 0);
    assert.ok(Math.abs(row.shadow_usd - row.actual_usd) < 1e-12);
  });

  it("crossing the cap: the attempt splits pro rata by counted tokens", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    const row = ledger(service)[0]!;
    const counted = countedOf(row);
    assert.ok(counted > PLUS_CAP, `counted ${counted} vs cap ${PLUS_CAP}`);
    const expected = (row.actual_usd * (counted - PLUS_CAP)) / counted;
    assert.ok(Math.abs(row.incremental_usd - expected) < 1e-9, `${row.incremental_usd} vs ${expected}`);
    assert.ok(Math.abs(row.shadow_usd - (row.actual_usd - expected)) < 1e-9);
  });

  it("past the cap: the whole attempt is incremental", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    assert.equal((await chat(service, token)).status, 200);
    await service.settle();
    service.setLuminal(() => completion(luminalUsage(1_000, 100, 400)));
    assert.equal((await chat(service, token)).status, 200);
    await service.settle();
    const rows = ledger(service);
    assert.equal(rows.length, 2);
    assert.ok(Math.abs(rows[1]!.incremental_usd - rows[1]!.actual_usd) < 1e-12, "the second attempt is fully past the cap");
    assert.equal(rows[1]!.shadow_usd, 0);
  });
});

describe("ENG-514: an uncapped attempt with no stored shadow cap counts in full", () => {
  it("books the whole actual cost as incremental", async () => {
    const { service } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    const account = service.account(100) as any;
    const limits = { weeklyTokens: 50_000_000, weeklyUsd: 2 };
    const reserved = await account.reserve({
      pool: "deepseek",
      promptEstimate: 1_000,
      requestedMaxTokens: 100,
      limits,
      now: service.clock.now,
      provider: "luminal",
      model: MODEL,
      creditPrices: attemptListPrices(modelById(MODEL)!, "luminal"),
      stopLossId: "sl-nocap",
      meter: { kind: "tokens", model: MODEL, limit: 1_000_000_000, cachedTokenWeight: 0.02, test: { guardUsd: 9 } },
    });
    assert.equal(reserved.ok, true);
    const usage: Usage = { promptTokens: 1_200, completionTokens: 34, cachedTokens: 1_000, costUsd: undefined };
    await account.settle({
      reservationId: reserved.reservationId,
      charged: 254,
      costUsd: 0.001,
      rawTokens: 1_234,
      usage,
      limits,
      now: service.clock.now,
      record: { githubId: 100, isAdmin: false, at: service.clock.now, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal" },
      credit: { prices: attemptListPrices(modelById(MODEL)!, "luminal") },
    });
    const row = ledger(service)[0]!;
    assert.equal(row.uncapped, 1);
    assert.ok(Math.abs(row.incremental_usd - row.actual_usd) < 1e-12, `${row.incremental_usd} vs ${row.actual_usd}`);
    assert.equal(row.shadow_usd, 0);
  });
});
