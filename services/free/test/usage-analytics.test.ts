import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, MODEL, NOW, createService, type Service } from "./harness.js";
import { analyticsUuid, sha1 } from "../src/analytics-outbox.js";
import {
  requestAnalyticsEvent,
  usageDayAnalyticsEvent,
  usageDayDueDay,
  usageDayAnalyticsUuid,
  requestAnalyticsUuid,
  usageUuidV5,
} from "../src/usage-analytics.js";
import { PROBE_CRON } from "../src/probes.js";

/**
 * ENG-1227 (ENG-1222 B): the analytics `request` and `usage_day` events. Payload builders
 * (shared/analytics-events.md: exact fields, no PII/content/IP, real and counted tokens separate)
 * and the Directory hooks: one outbox row per request in the request's own transaction, and
 * usage_day once per UTC day from that day's person_daily rows.
 */

const DAY = 86_400_000;

/** The ENG-1226 outbox table, created in the test Directory the way Mateo's PR will. */
function withOutbox(service: Service): void {
  service.directory().ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS analytics_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL,
    event TEXT NOT NULL,
    distinct_id TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    props TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    acked_ms INTEGER,
    r2_ms INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try_ms INTEGER NOT NULL DEFAULT 0
  )`);
}

type OutboxRow = { uuid: string; source: string; event: string; distinct_id: string; ts_ms: number; props: string };
function outbox(service: Service, event?: string): OutboxRow[] {
  const sql = service.directory().ctx.storage.sql;
  const rows = (event === undefined
    ? sql.exec("SELECT uuid, source, event, distinct_id, ts_ms, props FROM analytics_outbox ORDER BY seq")
    : sql.exec("SELECT uuid, source, event, distinct_id, ts_ms, props FROM analytics_outbox WHERE event = ? ORDER BY seq", event)
  ).toArray() as unknown as OutboxRow[];
  return rows;
}

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

const baseRequest = {
  uuid: "11111111-1111-5111-8111-111111111111",
  at: 1_800_000_000_000,
  accountId: "acct_2s",
  accountType: "real" as const,
  model: "deepseek/deepseek-v4.1-flash-1214",
  provider: "deepinfra",
  planTier: "plus",
  speedTier: "paid",
  agent: "claude-code",
  status: "ok",
  errorCode: null,
  promptTokens: 1000,
  cachedTokens: 900,
  completionTokens: 50,
  countedTokens: 1000 - 900 + 50 + Math.ceil(900 * 0.02),
  supplierUsd: 0.00003,
  listUsd: 0.00006,
  upstreamStatus: 200,
  creditFunded: false,
  latencyMs: 1200,
  ttftMs: 200,
};

describe("usage analytics payloads (ENG-1227)", () => {
  it("request event: exact schema fields, real vs counted tokens separate, nano costs, no PII", () => {
    const ev = requestAnalyticsEvent(baseRequest);
    assert.equal(ev.event, "request");
    assert.equal(ev.uuid, baseRequest.uuid);
    assert.equal(ev.distinctId, "acct_2s");
    assert.equal(ev.tsMs, baseRequest.at);
    assert.deepEqual(Object.keys(ev.props).sort(), [
      "account_type",
      "agent",
      "cost_billed_nano",
      "cost_list_nano",
      "credit_funded",
      "error_code",
      "latency_ms",
      "model",
      "plan_tier",
      "provider",
      "speed_tier",
      "status",
      "tokens_counted",
      "tokens_in_cached",
      "tokens_in_fresh",
      "tokens_out",
      "ttft_ms",
    ]);
    assert.equal(ev.props.tokens_in_fresh, 100);
    assert.equal(ev.props.tokens_in_cached, 900);
    assert.equal(ev.props.tokens_out, 50);
    assert.equal(ev.props.tokens_counted, 168);
    assert.equal(ev.props.cost_list_nano, 60000);
    assert.equal(ev.props.cost_billed_nano, 30000);
    assert.equal(ev.props.credit_funded, false);
    const serialized = JSON.stringify(ev);
    for (const bad of ["login", "email", "prompt", "192.168", "authorization", "messages"]) assert.ok(!serialized.toLowerCase().includes(bad), bad);
    // A failed upstream refusal carries the HTTP status; no error_code on ok.
    const failed = requestAnalyticsEvent({ ...baseRequest, status: "upstream_error", errorCode: "upstream_429", upstreamStatus: 429, promptTokens: 0, cachedTokens: 0, completionTokens: 0, countedTokens: 0, supplierUsd: 0, listUsd: 0 });
    assert.equal(failed.props.error_code, "upstream_429");
    assert.equal(failed.props.status, "upstream_error");
    assert.equal(failed.props.cost_billed_nano, 0);
    // Cached tokens above prompt are clamped (never negative fresh tokens).
    const odd = requestAnalyticsEvent({ ...baseRequest, promptTokens: 100, cachedTokens: 500 });
    assert.equal(odd.props.tokens_in_cached, 100);
    assert.equal(odd.props.tokens_in_fresh, 0);
  });

  it("usage_day event: exact schema fields, by_model as JSON, three cost columns, day timestamp", () => {
    const ev = usageDayAnalyticsEvent({
      uuid: "22222222-2222-5222-8222-222222222222",
      accountId: "acct_2s",
      accountType: "real",
      day: "2027-01-01",
      requests: 12,
      errors: 1,
      promptTokens: 5000,
      cachedTokens: 4800,
      completionTokens: 300,
      countedTokens: 396,
      costBilledUsd: 0.0004,
      costListUsd: 0.0006,
      costCreditUsd: 0.0005,
      planTier: "plus",
      byModel: [{ model: "deepseek/deepseek-v4.1-flash-1214", tokensReal: 5300, costUsd: 0.0004 }],
    });
    assert.equal(ev.event, "usage_day");
    assert.equal(ev.distinctId, "acct_2s");
    assert.equal(ev.tsMs, Date.parse("2027-01-01T23:59:59.999Z"));
    assert.deepEqual(Object.keys(ev.props).sort(), [
      "account_type",
      "by_model",
      "cost_billed_nano",
      "cost_credit_nano",
      "cost_list_nano",
      "date",
      "plan_tier",
      "requests",
      "tokens_counted",
      "tokens_real",
    ]);
    assert.equal(ev.props.tokens_real, 5300);
    assert.equal(ev.props.tokens_counted, 396);
    assert.equal(ev.props.cost_list_nano, 600000);
    assert.equal(ev.props.cost_billed_nano, 400000);
    assert.equal(ev.props.cost_credit_nano, 500000);
    assert.equal(typeof ev.props.by_model, "string");
    assert.deepEqual(JSON.parse(ev.props.by_model as string), { "deepseek/deepseek-v4.1-flash-1214": { tokens_real: 5300, cost_nano: 400000 } });
  });

  it("uuid is deterministic UUIDv5 of req:<id> / day:<acct>:<date>, and the sync uuid matches WebCrypto", async () => {
    const a = await requestAnalyticsUuid(42);
    assert.equal(a, await requestAnalyticsUuid(42));
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(a, await requestAnalyticsUuid(43));
    const day = await usageDayAnalyticsUuid("acct_2s", "2027-01-01");
    assert.equal(day, await usageUuidV5("d3f2c1a0-6b5e-4f8a-9c7d-2e1b0a9d8c77", "day:acct_2s:2027-01-01"));
    assert.equal(analyticsUuid("req:42"), a);
    assert.equal(analyticsUuid("day:acct_2s:2027-01-01"), day);
    // SHA-1 test vector (FIPS 180-4): "abc".
    const digest = Array.from(sha1(new TextEncoder().encode("abc")), (b) => b.toString(16).padStart(2, "0")).join("");
    assert.equal(digest, "a9993e364706816aba3e25717850c26c9cd0d89d");
  });

  it("usage_day job window: due only on the 00:10-00:20 UTC tick, for yesterday", () => {
    assert.equal(usageDayDueDay(Date.UTC(2027, 0, 1, 0, 10, 0)), Math.floor(Date.UTC(2026, 11, 31) / DAY));
    assert.equal(usageDayDueDay(Date.UTC(2027, 0, 1, 0, 15, 0)), Math.floor(Date.UTC(2026, 11, 31) / DAY));
    assert.equal(usageDayDueDay(Date.UTC(2027, 0, 1, 0, 9, 59)), null);
    assert.equal(usageDayDueDay(Date.UTC(2027, 0, 1, 0, 20, 0)), null);
    assert.equal(usageDayDueDay(Date.UTC(2027, 0, 1, 12, 15, 0)), null);
  });
});

describe("Directory hooks (ENG-1227)", () => {
  it("request: one outbox row per request in the request's transaction, with the ledger's billed cost and list cost", async () => {
    const service = await createService();
    withOutbox(service);
    const at = NOW;
    await service.directory().recordRequest({
      githubId: 100,
      isAdmin: false,
      at,
      model: MODEL,
      promptTokens: 1000,
      cachedTokens: 900,
      completionTokens: 50,
      chargedTokens: 168,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 1200,
      ttftMs: 200,
      upstream: "deepinfra",
      creditUsd: 0.00003,
      paid: true,
      planTier: "plus",
      speedTier: "paid",
      agent: "claude-code",
      upstreamStatus: 200,
      harness: "claude-code",
    });
    const rows = outbox(service, "request");
    assert.equal(rows.length, 1);
    const props = JSON.parse(rows[0]!.props);
    assert.equal(rows[0]!.source, "req");
    assert.equal(rows[0]!.distinct_id, "acct_2s");
    assert.equal(rows[0]!.ts_ms, at);
    assert.equal(rows[0]!.uuid, await requestAnalyticsUuid(1));
    assert.equal(props.model, MODEL);
    assert.equal(props.provider, "deepinfra");
    assert.equal(props.plan_tier, "plus");
    assert.equal(props.speed_tier, "paid");
    assert.equal(props.agent, "claude-code");
    assert.equal(props.tokens_in_fresh, 100);
    assert.equal(props.tokens_in_cached, 900);
    assert.equal(props.tokens_out, 50);
    assert.equal(props.tokens_counted, 168);
    // DeepInfra DeepSeek: billed 49% of list in models.ts (billedPrices 0.098/0.00294/0.294); billed = credit_usd.
    assert.equal(props.cost_billed_nano, 30000);
    const listExpected = Math.round(((100 * 0.098 + 900 * 0.00294 + 50 * 0.294) / 1_000_000) * 1e9);
    assert.equal(props.cost_list_nano, listExpected);
    assert.equal(props.account_type, "real");
    assert.equal(props.status, "ok");
    assert.equal(props.error_code, null);
    assert.equal(props.latency_ms, 1200);
    assert.equal(props.ttft_ms, 200);
    assert.equal(props.credit_funded, false);
    // No content, IP or identity in the row.
    for (const bad of ["login", "email", "messages", "prompt_text", "127.0.0.1"]) assert.ok(!rows[0]!.props.includes(bad), bad);
  });

  it("request: admins are internal, free uses credit_funded, upstream refusal carries the status", async () => {
    const service = await createService();
    withOutbox(service);
    await service.directory().recordRequest({ githubId: ADMIN_ID, isAdmin: true, at: NOW, model: MODEL, promptTokens: 10, completionTokens: 1, cachedTokens: 0, chargedTokens: 11, costUsd: 0.002, status: "ok", latencyMs: 5, upstream: "openrouter" });
    await service.directory().recordRequest({ githubId: 200, isAdmin: false, at: NOW + 1, model: MODEL, promptTokens: 10, completionTokens: 1, cachedTokens: 0, chargedTokens: 11, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "luminal", creditUsd: 0.001 });
    await service.directory().recordRequest({ githubId: 200, isAdmin: false, at: NOW + 2, model: MODEL, promptTokens: 0, completionTokens: 0, cachedTokens: 0, chargedTokens: 0, costUsd: 0, status: "upstream_error", latencyMs: 30, upstream: "openrouter", upstreamError: true, upstreamStatus: 429 });
    const rows = outbox(service, "request");
    assert.equal(rows.length, 3);
    const admin = JSON.parse(rows[0]!.props);
    assert.equal(admin.account_type, "internal");
    assert.equal(rows[0]!.distinct_id, `acct_${ADMIN_ID.toString(36)}`);
    // OpenRouter cash: billed is the reported cost, list at the model's allowance prices.
    assert.equal(admin.cost_billed_nano, 2_000_000);
    assert.ok(admin.cost_list_nano > 0);
    const luminal = JSON.parse(rows[1]!.props);
    assert.equal(luminal.account_type, "real");
    assert.equal(luminal.credit_funded, true);
    assert.equal(luminal.cost_billed_nano, 1_000_000);
    const refused = JSON.parse(rows[2]!.props);
    assert.equal(refused.status, "upstream_error");
    assert.equal(refused.error_code, "upstream_429");
    assert.equal(refused.tokens_counted, 0);
    assert.equal(refused.cost_billed_nano, 0);
  });

  it("request: without the outbox table nothing throws and no row is lost on the next call once the table exists", async () => {
    const service = await createService();
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: NOW, model: MODEL, promptTokens: 10, completionTokens: 1, cachedTokens: 0, chargedTokens: 11, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "openrouter" });
    withOutbox(service);
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: NOW + 1, model: MODEL, promptTokens: 10, completionTokens: 1, cachedTokens: 0, chargedTokens: 11, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "openrouter" });
    const rows = outbox(service, "request");
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.uuid, await requestAnalyticsUuid(1));
    assert.equal(rows[1]!.uuid, await requestAnalyticsUuid(2));
  });

  it("usage_day: one event per account per UTC day from that day's person_daily rows, claimed once, yesterday only at 00:10 UTC", async () => {
    const service = await createService();
    withOutbox(service);
    const dayStart = Date.UTC(2026, 11, 31, 0, 0, 0);
    const day = Math.floor(dayStart / DAY);
    const sql = service.directory().ctx.storage.sql;
    // Two accounts on the day (recordRequest writes person_daily and supplier_cost_daily), plus one earlier day that must not appear.
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 2000, model: MODEL, promptTokens: 2000, cachedTokens: 1800, completionTokens: 100, chargedTokens: 336, costUsd: 0.002, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00006, paid: true, planTier: "plus", speedTier: "paid" });
    await service.directory().recordRequest({ githubId: 300, isAdmin: false, at: dayStart + 3000, model: MODEL, promptTokens: 500, cachedTokens: 0, completionTokens: 20, chargedTokens: 520, costUsd: 0.0005, status: "ok", latencyMs: 5, upstream: "openrouter" });
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart - 1000, model: MODEL, promptTokens: 10, completionTokens: 1, cachedTokens: 0, chargedTokens: 11, costUsd: 0.0001, status: "ok", latencyMs: 5, upstream: "openrouter" });
    const before = outbox(service, "usage_day").length;
    assert.equal(before, 0);

    // A tick outside the window does nothing.
    service.clock.now = dayStart + DAY + 9 * 60_000;
    await scheduled(service, PROBE_CRON);
    assert.equal(outbox(service, "usage_day").length, 0);

    // The 00:15 UTC tick on 1 Jan runs for 31 Dec, once.
    service.clock.now = dayStart + DAY + 15 * 60_000;
    await scheduled(service, PROBE_CRON);
    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 2);
    const byAcct = new Map(rows.map((r) => [r.distinct_id, JSON.parse(r.props)]));
    const a100 = byAcct.get("acct_2s");
    assert.ok(a100, "account 100 present");
    assert.equal(a100.date, "2026-12-31");
    assert.equal(a100.requests, 2);
    assert.equal(a100.tokens_real, 3000 + 150);
    assert.equal(a100.tokens_counted, 168 + 336);
    assert.equal(a100.cost_billed_nano, 90000);
    assert.equal(a100.cost_credit_nano, 3_000_000);
    assert.equal(a100.account_type, "real");
    // by_model needs a per-person model rollup the Directory does not keep today; empty for now.
    assert.equal(a100.by_model, "{}");
    // Allowance charge = requests.cost_usd (charged USD), supplier figure = request_finance cash/credit.
    assert.equal(a100.cost_list_nano, 3_000_000);
    const a300 = byAcct.get("acct_8c");
    assert.ok(a300, "account 300 present");
    assert.equal(a300.requests, 1);
    assert.equal(a300.tokens_real, 520);
    assert.equal(a300.cost_billed_nano, 500_000);
    assert.ok(rows.every((r) => r.source === "day"));
    const first = rows.find((r) => r.distinct_id === "acct_2s")!;
    assert.equal(first.uuid, await usageDayAnalyticsUuid("acct_2s", "2026-12-31"));
    assert.equal(first.ts_ms, Date.parse("2026-12-31T23:59:59.999Z"));

    // A second tick in the window (00:25 is outside; force the claim inside the window via 00:15 again) does not double up.
    service.clock.now = dayStart + DAY + 15 * 60_000;
    await scheduled(service, PROBE_CRON);
    assert.equal(outbox(service, "usage_day").length, 2);
  });
});
