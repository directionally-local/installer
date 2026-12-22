import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { weekStart } from "../src/week.js";
import {
  CACHE_CONTINUATION_MIN_PROMPT,
  METER_SCHEMA,
  cacheHealthThisWeek,
  cacheSignal,
  priorConversationCache,
  pruneMeters,
  recordCacheHealth,
  recordConversationCache,
  type MeterSql,
} from "../src/plan-meter.js";

/**
 * ENG-992: provider-side cache health per settled DeepSeek request. A conversation's first
 * request (or a prompt below CACHE_CONTINUATION_MIN_PROMPT) is "cold"; a continuation served by a
 * backup provider or fallback model is "failover"; a continuation whose upstream reported cached
 * tokens 0 is a "miss"; otherwise "hit". Counts only, never content, and no accounting change.
 */

const DAY = 86_400_000;
const ALL_ON = {
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "di-test",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "re-test",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "in-test",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "fw-test",
};
const PAID_ENV = { OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", TIERED_SPEED_ROUTING: "true", ...ALL_ON, LUMINAL_CREDIT_USD: "0" };

function freshSql(): MeterSql {
  const db = new DatabaseSync(":memory:");
  for (const statement of METER_SCHEMA) db.exec(statement);
  // Tables pruned by pruneMeters but owned by other schemas (plan-extra.ts, deepseek-test.ts).
  db.exec("CREATE TABLE IF NOT EXISTS plan_extra (week_start INTEGER)");
  db.exec("CREATE TABLE IF NOT EXISTS deepseek_test_spend (week_start INTEGER)");
  db.exec("CREATE TABLE IF NOT EXISTS deepseek_test_usage (week_start INTEGER)");
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as T[];
      return { toArray: () => rows };
    },
  };
}

function dbOf(service: Service): DatabaseSyncType {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSyncType }).db;
}

function setProbes(service: Service, entries: Record<string, number>): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
  for (const [provider, tps] of Object.entries(entries)) for (let i = 0; i < 3; i++) insert.run(service.clock.now - i * 60_000, provider, MODEL, 1, 200, tps, 50);
}

let ips = 0;
const chat = async (service: Service, token: string, messages: Array<{ role: string; content: string }>) =>
  service.request("POST", "/v1/chat/completions", { token, ip: `10.97.${Math.floor(++ips / 250) % 250}.${ips % 250}`, body: { model: MODEL, messages } });

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ ...PAID_ENV, ...vars });
  const admin = await adminCookie(service);
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
  return { service, admin };
}

const tokenFor = async (service: Service, id = 100, login = "alice") => (await service.signIn({ id, login })).access_token;

describe("ENG-992: cacheSignal()", () => {
  const prev = (promptTokens: number, cachedTokens = 0) => ({ promptTokens, cachedTokens, provider: "inferact", at: 1 });

  it("no previous request this week is cold", () => {
    assert.equal(cacheSignal(undefined, { promptTokens: 5000, cachedTokens: 0, failover: false }), "cold");
  });

  it("a prompt below the continuation minimum is cold, even with 0 cached", () => {
    assert.equal(CACHE_CONTINUATION_MIN_PROMPT, 1024);
    assert.equal(cacheSignal(prev(500), { promptTokens: 5000, cachedTokens: 0, failover: false }), "cold");
    assert.equal(cacheSignal(prev(5000), { promptTokens: 500, cachedTokens: 0, failover: false }), "cold");
    assert.equal(cacheSignal(prev(1023), { promptTokens: 1024, cachedTokens: 0, failover: false }), "cold");
  });

  it("a continuation with 0 cached tokens is a miss", () => {
    assert.equal(cacheSignal(prev(1024), { promptTokens: 1024, cachedTokens: 0, failover: false }), "miss");
    assert.equal(cacheSignal(prev(5000, 4000), { promptTokens: 6000, cachedTokens: 0, failover: false }), "miss");
  });

  it("a continuation with cached tokens is a hit", () => {
    assert.equal(cacheSignal(prev(5000, 4000), { promptTokens: 6000, cachedTokens: 1, failover: false }), "hit");
    assert.equal(cacheSignal(prev(5000, 0), { promptTokens: 6000, cachedTokens: 5000, failover: false }), "hit");
  });

  it("a failover continuation is failover, even with 0 cached", () => {
    assert.equal(cacheSignal(prev(5000, 4000), { promptTokens: 6000, cachedTokens: 0, failover: true }), "failover");
    assert.equal(cacheSignal(prev(5000, 4000), { promptTokens: 6000, cachedTokens: 5000, failover: true }), "failover");
    // A failover on a first request (no previous) is still cold.
    assert.equal(cacheSignal(undefined, { promptTokens: 6000, cachedTokens: 0, failover: true }), "cold");
  });
});

describe("ENG-992: cache health tables", () => {
  it("records per-provider counts and the conversation's last request, and prunes old weeks", () => {
    const sql = freshSql();
    const now = Date.UTC(2026, 11, 16, 12);
    recordCacheHealth(sql, now, "inferact", "cold");
    recordCacheHealth(sql, now, "inferact", "miss");
    recordCacheHealth(sql, now, "inferact", "hit");
    recordCacheHealth(sql, now, "relace", "failover");
    assert.deepEqual(cacheHealthThisWeek(sql, now), [
      { provider: "inferact", requests: 3, cold: 1, hit: 1, miss: 1, failover: 0 },
      { provider: "relace", requests: 1, cold: 0, hit: 0, miss: 0, failover: 1 },
    ]);
    // Another week has its own counts.
    assert.deepEqual(cacheHealthThisWeek(sql, now + 7 * DAY), []);

    assert.equal(priorConversationCache(sql, "conv-a", now), undefined);
    recordConversationCache(sql, now, "conv-a", "inferact", 5000, 0, now);
    assert.deepEqual(priorConversationCache(sql, "conv-a", now), { promptTokens: 5000, cachedTokens: 0, provider: "inferact", at: now });
    // A later request of the same conversation replaces the row.
    recordConversationCache(sql, now + 1000, "conv-a", "relace", 6000, 5000, now + 1000);
    assert.deepEqual(priorConversationCache(sql, "conv-a", now), { promptTokens: 6000, cachedTokens: 5000, provider: "relace", at: now + 1000 });
    // A conversation from an earlier week is not seen this week.
    assert.equal(priorConversationCache(sql, "conv-a", now + 7 * DAY), undefined);

    // Pruning drops rows older than METER_KEEP_DAYS (35 days).
    pruneMeters(sql, now + 40 * DAY);
    assert.deepEqual(cacheHealthThisWeek(sql, now), []);
    assert.equal(priorConversationCache(sql, "conv-a", now), undefined);
  });
});

describe("ENG-992: cache health through the service", () => {
  it("counts cold, miss, hit and failover per serving provider on a paid plan", async () => {
    const { service, admin } = await world({ TIER_PRIORITY_PAID: "none" });
    setProbes(service, { inferact: 395, relace: 260 });
    const token = await tokenFor(service);
    const opening = "x".repeat(5000);
    const first = [{ role: "user", content: opening }];
    const second = [...first, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
    const third = [...second, { role: "assistant", content: "ok" }, { role: "user", content: "again" }];
    const fourth = [...third, { role: "assistant", content: "ok" }, { role: "user", content: "more" }];
    const now = service.clock.now;

    // First request of the conversation: cached 0 is cold, never a miss.
    service.setInferact(() => completion(luminalUsage(2000, 10, 0)));
    assert.equal((await chat(service, token, first)).status, 200);
    await service.settle();
    let health = await service.account(100).cacheHealth(now);
    assert.equal(health.weekStart, new Date(weekStart(now)).toISOString());
    assert.deepEqual(health.providers, [{ provider: "inferact", requests: 1, cold: 1, hit: 0, miss: 0, failover: 0 }]);

    // Second request of the same conversation: cached 0 is a provider cache miss.
    service.setInferact(() => completion(luminalUsage(2500, 10, 0)));
    assert.equal((await chat(service, token, second)).status, 200);
    await service.settle();
    health = await service.account(100).cacheHealth(now);
    assert.deepEqual(health.providers, [{ provider: "inferact", requests: 2, cold: 1, hit: 0, miss: 1, failover: 0 }]);
    // The admin plan view exposes the same counts.
    const plan = (await (await service.request("GET", "/admin/people/100/plan", { headers: { cookie: admin } })).json()) as Record<string, any>;
    assert.deepEqual(plan.cacheHealth, health);

    // Third request: cached = prompt - 500 is a hit.
    service.setInferact(() => completion(luminalUsage(3000, 10, 2500)));
    assert.equal((await chat(service, token, third)).status, 200);
    await service.settle();
    health = await service.account(100).cacheHealth(now);
    assert.deepEqual(health.providers, [{ provider: "inferact", requests: 3, cold: 1, hit: 1, miss: 1, failover: 0 }]);

    // Fourth request: the home provider fails once, so the backup serves it: failover.
    service.setInferact(() => Response.json({ error: { type: "api_error" } }, { status: 503 }));
    service.setRelace(() => completion(luminalUsage(3500, 10, 0)));
    assert.equal((await chat(service, token, fourth)).status, 200);
    await service.settle();
    health = await service.account(100).cacheHealth(now);
    assert.deepEqual(health.providers, [
      { provider: "inferact", requests: 3, cold: 1, hit: 1, miss: 1, failover: 0 },
      { provider: "relace", requests: 1, cold: 0, hit: 0, miss: 0, failover: 1 },
    ]);

    // The request rows carry the signal, and /admin/cache-share reports the per-provider counts.
    const rows = dbOf(service).prepare("SELECT cache_signal FROM requests ORDER BY id").all() as Array<{ cache_signal: string | null }>;
    // The failed attempt that triggered the failover carries no signal; the settled requests do.
    assert.deepEqual(rows.map((row) => row.cache_signal), ["cold", "miss", "hit", null, "failover"]);
    // The report's window is [now - days, now): move the clock past the requests so they are included.
    service.clock.now += 1000;
    const share = (await (await service.request("GET", "/admin/cache-share?days=7", { headers: { cookie: admin } })).json()) as Record<string, any>;
    const inferact = share.providers.find((row: any) => row.upstream === "inferact");
    assert.equal(inferact.continuations, 2);
    assert.equal(inferact.zeroCacheMisses, 1);
    assert.equal(inferact.failoverRequests, 0);
    const relace = share.providers.find((row: any) => row.upstream === "relace");
    assert.equal(relace.continuations, 1);
    assert.equal(relace.zeroCacheMisses, 0);
    assert.equal(relace.failoverRequests, 1);
    const upstream = share.upstreams.find((row: any) => row.upstream === "inferact");
    assert.equal(upstream.continuations, 2);
    assert.equal(upstream.zeroCacheMisses, 1);
    assert.equal(upstream.failoverRequests, 0);
  });

  it("does not count a zero-cached continuation on a Free account", async () => {
    const service = await createService({ ...PAID_ENV });
    const token = (await service.signIn({ id: 101, login: "bob" })).access_token;
    const opening = "y".repeat(5000);
    const first = [{ role: "user", content: opening }];
    const second = [...first, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
    service.setInferact(() => completion(luminalUsage(2000, 10, 0)));
    assert.equal((await chat(service, token, first)).status, 200);
    await service.settle();
    assert.equal((await chat(service, token, second)).status, 200);
    await service.settle();
    const health = await service.account(101).cacheHealth(service.clock.now);
    assert.deepEqual(health.providers, []);
    const rows = dbOf(service).prepare("SELECT COUNT(*) AS n FROM requests WHERE cache_signal IS NOT NULL").get() as { n: number };
    assert.equal(rows.n, 0);
  });

  it("does not count an uncapped Plus/Max test request", async () => {
    const { service } = await world({ DEEPSEEK_UNCAPPED_TEST: "true", TIER_PRIORITY_PAID: "none" });
    await service.activateStopLoss();
    setProbes(service, { inferact: 395, relace: 260 });
    const token = await tokenFor(service);
    const opening = "z".repeat(5000);
    const first = [{ role: "user", content: opening }];
    const second = [...first, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
    service.setInferact(() => completion(luminalUsage(2000, 10, 0)));
    assert.equal((await chat(service, token, first)).status, 200);
    await service.settle();
    assert.equal((await chat(service, token, second)).status, 200);
    await service.settle();
    const health = await service.account(100).cacheHealth(service.clock.now);
    assert.deepEqual(health.providers, []);
  });

  it("leaves the cost guard's accounting unchanged: a zero-cached continuation counts its full real tokens", async () => {
    const { service } = await world({ PLAN_COST_GUARD: "observe", TIER_PRIORITY_PAID: "none" });
    setProbes(service, { inferact: 395, relace: 260 });
    const token = await tokenFor(service);
    const opening = "w".repeat(5000);
    const first = [{ role: "user", content: opening }];
    const second = [...first, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
    service.setInferact(() => completion(luminalUsage(2000, 10, 0)));
    assert.equal((await chat(service, token, first)).status, 200);
    await service.settle();
    const before = await service.account(100).planState(service.clock.now, [MODEL]);
    service.setInferact(() => completion(luminalUsage(2500, 10, 0)));
    assert.equal((await chat(service, token, second)).status, 200);
    await service.settle();
    const after = await service.account(100).planState(service.clock.now, [MODEL]);
    assert.equal(after.costTokensUsed - before.costTokensUsed, 2500 + 10);
    const health = await service.account(100).cacheHealth(service.clock.now);
    assert.equal(health.providers[0]!.miss, 1);
  });
});
