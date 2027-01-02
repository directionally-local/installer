import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, MODEL, NOW, createService, type Service } from "./harness.js";
import { ANALYTICS_CHECK_SOURCES, analyticsEventUuid, posthogEventFor, sourceOfEvent, uuidv5 } from "../src/analytics-outbox.js";
import {
  requestAnalyticsEvent,
  usageDayAnalyticsEvent,
  usageDayCostAnalyticsEvent,
  usageDayCostAnalyticsRecordId,
  usageDayDueDay,
  usageDayAnalyticsRecordId,
  usageDayReemitTsMs,
  requestAnalyticsRecordId,
} from "../src/usage-analytics.js";
import { PROBE_CRON } from "../src/probes.js";
import { accountIdOf } from "../src/accounts.js";

/**
 * ENG-1227 (ENG-1222 B): the analytics `request` and `usage_day` events. Payload builders
 * (shared/analytics-events.md: exact fields, no PII/content/IP, real and counted tokens separate)
 * and the Directory hooks: one outbox row per request in the request's own transaction, and
 * usage_day once per UTC day from that day's person_daily rows.
 */

const DAY = 86_400_000;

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
    assert.equal(ev.tsMs, Date.parse("2027-01-01T12:00:00Z"));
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

  it("record ids follow the outbox rule: uuid = UUIDv5(req:<id>) and UUIDv5(day:<acct>:<date>) (ENG-1226, bare recordId)", () => {
    assert.equal(requestAnalyticsRecordId(42), "42");
    assert.equal(analyticsEventUuid({ source: "req", recordId: requestAnalyticsRecordId(42) }), uuidv5("req:42"));
    assert.equal(usageDayAnalyticsRecordId("acct_2s", "2027-01-01"), "acct_2s:2027-01-01");
    assert.equal(analyticsEventUuid({ source: "day", recordId: usageDayAnalyticsRecordId("acct_2s", "2027-01-01") }), uuidv5("day:acct_2s:2027-01-01"));
    assert.match(uuidv5("req:42"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("usageDayReemitTsMs keeps 2027-01-01 on 2 Jan and every other day on its own timestamp", () => {
    const own = Date.parse("2026-12-30T12:00:00Z");
    assert.equal(usageDayReemitTsMs("2026-12-30", own), own);
    assert.equal(usageDayReemitTsMs("2027-01-01", Date.parse("2027-01-01T12:00:00Z")), Date.parse("2027-01-02T00:00:00Z"));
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
    assert.equal(rows[0]!.uuid, uuidv5("req:1"));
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
    // ENG-1292: cost_list_nano is the provider's list rate before invoiced discounts (creditPrices 0.2/0.006/0.6).
    const listExpected = Math.round(((100 * 0.2 + 900 * 0.006 + 50 * 0.6) / 1_000_000) * 1e9);
    assert.equal(listExpected, 55400);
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

  it("usage_day: one event per account per UTC day from that day's person_daily rows, claimed once, yesterday only at 00:10 UTC", async () => {
    const service = await createService();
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
    assert.equal(a100.cost_credit_nano, 90000);
    assert.equal(a100.account_type, "real");
    // by_model needs a per-person model rollup the Directory does not keep today; empty for now.
    assert.equal(a100.by_model, "{}");
    // ENG-1292: list = provider list rates (DeepInfra 0.2/0.006/0.6), billed = supplier cash + credit, credit = supplier_credit_usd.
    assert.equal(a100.cost_list_nano, 55400 + 110800);
    const a300 = byAcct.get("acct_8c");
    assert.ok(a300, "account 300 present");
    assert.equal(a300.requests, 1);
    assert.equal(a300.tokens_real, 520);
    assert.equal(a300.cost_billed_nano, 500_000);
    assert.equal(a300.cost_credit_nano, 0);
    // OpenRouter list = model.prices (0.035/0.006/0.315): 500*0.035 + 20*0.315 = 23.8e-6 USD.
    assert.equal(a300.cost_list_nano, 23800);
    assert.ok(rows.every((r) => r.source === "day"));
    const first = rows.find((r) => r.distinct_id === "acct_2s")!;
    assert.equal(first.uuid, uuidv5("day:acct_2s:2026-12-31"));
    assert.equal(first.ts_ms, Date.parse("2026-12-31T12:00:00Z"));

    // A second tick in the window (00:25 is outside; force the claim inside the window via 00:15 again) does not double up.
    service.clock.now = dayStart + DAY + 15 * 60_000;
    await scheduled(service, PROBE_CRON);
    assert.equal(outbox(service, "usage_day").length, 2);
  });

  it("OpenRouter rows with both supplier fields count cash only as billed and never as credit", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 30, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    // recordRequest writes supplier_cash_usd = costUsd and supplier_credit_usd = creditUsd for openrouter.
    await service.directory().recordRequest({ githubId: 300, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 500, cachedTokens: 0, completionTokens: 20, chargedTokens: 520, costUsd: 0.0005, status: "ok", latencyMs: 5, upstream: "openrouter", creditUsd: 0.0007 });
    const result = service.directory().usageDayBackfill(dayNumber, now);
    assert.equal(result.ok, true);
    assert.equal(result.enqueued, 1);
    assert.equal(result.costBilledNano, 500000);
    assert.equal(result.costCreditNano, 0);
    assert.equal(result.costListNano, 23800);
    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 1);
    const props = JSON.parse(rows[0]!.props);
    assert.equal(props.cost_billed_nano, 500000);
    assert.equal(props.cost_credit_nano, 0);
    assert.equal(props.cost_list_nano, 23800);
    // The matching request event uses the same one supplier figure (OpenRouter cash).
    const requestRows = outbox(service, "request");
    assert.equal(requestRows.length, 1);
    assert.equal(JSON.parse(requestRows[0]!.props).cost_billed_nano, 500000);
  });
});

describe("usage_day backfill (ENG-1288)", () => {
  it("usageDayBackfill enqueues one historical_migration usage_day per account for a closed day, without touching the claim, paced at 1/s and idempotent", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 30, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const sql = service.directory().ctx.storage.sql;
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 2000, model: MODEL, promptTokens: 2000, cachedTokens: 1800, completionTokens: 100, chargedTokens: 336, costUsd: 0.002, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00006, paid: true, planTier: "plus", speedTier: "paid" });
    await service.directory().recordRequest({ githubId: 300, isAdmin: false, at: dayStart + 3000, model: MODEL, promptTokens: 500, cachedTokens: 0, completionTokens: 20, chargedTokens: 520, costUsd: 0.0005, status: "ok", latencyMs: 5, upstream: "openrouter" });

    const result = service.directory().usageDayBackfill(dayNumber, now);
    assert.equal(result.ok, true);
    assert.equal(result.day, "2026-12-30");
    assert.equal(result.accounts, 2);
    assert.equal(result.enqueued, 2);
    assert.equal(result.personRows, 2);
    assert.equal(result.personRequests, 3);
    assert.equal(result.financeRows, 3);
    assert.equal(result.requests, 3);
    assert.equal(result.tokensReal, 3000 + 150 + 520);
    assert.equal(result.tokensCounted, 168 + 336 + 520);
    assert.equal(result.costBilledNano, 90000 + 500000);
    assert.equal(result.costListNano, 166200 + 23800);
    assert.equal(result.costCreditNano, 90000);

    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.source === "day"));
    const byAcct = new Map(rows.map((r) => [r.distinct_id, r]));
    const a100 = byAcct.get("acct_2s");
    assert.ok(a100, "account 100 present");
    assert.equal(a100.uuid, uuidv5("day:acct_2s:2026-12-30"));
    assert.equal(a100.ts_ms, Date.parse("2026-12-30T12:00:00Z"));
    const p100 = JSON.parse(a100.props);
    assert.equal(p100.historical_migration, true);
    assert.equal(p100.date, "2026-12-30");
    assert.equal(p100.requests, 2);
    assert.equal(p100.tokens_real, 3000 + 150);
    assert.equal(p100.tokens_counted, 168 + 336);
    assert.equal(p100.cost_list_nano, 166200);
    assert.equal(p100.cost_billed_nano, 90000);
    assert.equal(p100.cost_credit_nano, 90000);
    assert.equal(p100.by_model, "{}");
    assert.equal(p100.plan_tier, null);
    assert.equal(p100.account_type, "real");
    const a300 = byAcct.get("acct_8c");
    assert.ok(a300, "account 300 present");
    assert.equal(a300.uuid, uuidv5("day:acct_8c:2026-12-30"));
    assert.equal(a300.ts_ms, Date.parse("2026-12-30T12:00:00Z"));
    const p300 = JSON.parse(a300.props);
    assert.equal(p300.historical_migration, true);
    assert.equal(p300.date, "2026-12-30");
    assert.equal(p300.requests, 1);
    assert.equal(p300.tokens_real, 520);
    assert.equal(p300.tokens_counted, 520);
    assert.equal(p300.cost_list_nano, 23800);
    assert.equal(p300.cost_billed_nano, 500_000);
    assert.equal(p300.cost_credit_nano, 0);
    assert.equal(p300.account_type, "real");

    // posthogEventFor lifts historical_migration to the event top level, not properties.
    const event100 = posthogEventFor(a100);
    assert.equal(event100.historical_migration, true);
    assert.equal(Object.prototype.hasOwnProperty.call(event100.properties, "historical_migration"), false);
    assert.equal((event100.properties as Record<string, unknown>).date, "2026-12-30");
    assert.equal(event100.timestamp, "2026-12-30T12:00:00.000Z");

    // The scheduled job's claim row is untouched.
    const claim = sql.exec("SELECT value FROM settings WHERE key = ?", "usage_day_run").toArray();
    assert.equal(claim.length, 0);

    // Server-side <=1 day/s: a second call within 1000 ms is rate limited.
    const limited = service.directory().usageDayBackfill(dayNumber, now + 10);
    assert.equal(limited.ok, false);
    assert.equal(limited.error, "rate_limited");
    assert.ok(limited.retryAfterMs > 0);

    // After the interval, a re-run is idempotent: accounts counted, enqueued 0, outbox unchanged.
    const again = service.directory().usageDayBackfill(dayNumber, now + 1100);
    assert.equal(again.ok, true);
    assert.equal(again.accounts, 2);
    assert.equal(again.enqueued, 0);
    assert.equal(outbox(service, "usage_day").length, 2);
  });

  it("usageDayBackfill refuses an open day and days outside the scheduled window", async () => {
    const service = await createService();
    const beforeScheduled = Date.UTC(2026, 11, 30, 12, 0, 0);
    const today = Math.floor(beforeScheduled / DAY);
    const open = service.directory().usageDayBackfill(today, beforeScheduled);
    assert.equal(open.ok, false);
    assert.equal(open.error, "day_not_closed");
    const scheduledFrom = Math.floor(Date.UTC(2027, 0, 1) / DAY);
    const scheduled = service.directory().usageDayBackfill(scheduledFrom + 1, Date.UTC(2027, 0, 2, 3, 0, 0));
    assert.equal(scheduled.ok, false);
    assert.equal(scheduled.error, "day_out_of_range");
    const zero = service.directory().usageDayBackfill(0, Date.UTC(2027, 0, 2, 3, 0, 0));
    assert.equal(zero.ok, false);
    assert.equal(zero.error, "day_out_of_range");
  });

  it("usageDayBackfill refuses a day with person_daily rows but no request_finance rows", async () => {
    const service = await createService();
    const sql = service.directory().ctx.storage.sql;
    const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, 999, 0, 5, 10, 0, 1, 11, 0, 0)", dayNumber);
    const before = outbox(service, "usage_day").length;
    const result = service.directory().usageDayBackfill(dayNumber, Date.UTC(2027, 0, 2, 3, 0, 0));
    assert.equal(result.ok, false);
    assert.equal(result.error, "cost_coverage_missing");
    assert.equal(result.day, "2026-12-01");
    assert.equal(result.personRows, 1);
    assert.equal(result.personRequests, 5);
    assert.equal(result.financeRows, 0);
    assert.equal(outbox(service, "usage_day").length, before);
  });

  it("re-emit updates an existing outbox row when its props change and resets ack/R2 state; unchanged rows are skipped", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 30, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const sql = service.directory().ctx.storage.sql;
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    const first = service.directory().usageDayBackfill(dayNumber, now);
    assert.equal(first.ok, true);
    assert.equal(first.enqueued, 1);
    const uuid = uuidv5("day:acct_2s:2026-12-30");
    const row = () =>
      (
        sql.exec("SELECT uuid, ts_ms, props, acked_ms, r2_ms, attempts FROM analytics_outbox WHERE uuid = ?", uuid).toArray() as unknown as Array<{
          uuid: string;
          ts_ms: number;
          props: string;
          acked_ms: number | null;
          r2_ms: number | null;
          attempts: number;
        }>
      )[0]!;
    const correctedProps = row().props;
    // Simulate the old wrong payload and an already-acked/R2-copied row.
    const wrong = { ...JSON.parse(correctedProps), cost_list_nano: 123 };
    sql.exec("UPDATE analytics_outbox SET props = ?, acked_ms = ?, r2_ms = ? WHERE uuid = ?", JSON.stringify(wrong), 1, 1, uuid);
    const second = service.directory().usageDayBackfill(dayNumber, now + 1100);
    assert.equal(second.ok, true);
    assert.equal(second.enqueued, 1);
    const updated = row();
    assert.equal(updated.props, correctedProps);
    assert.equal(updated.ts_ms, Date.parse("2026-12-30T12:00:00Z"));
    assert.equal(updated.acked_ms, null);
    assert.equal(updated.r2_ms, null);
    assert.equal(updated.attempts, 0);
    // A third run with unchanged props/ts is a no-op.
    const third = service.directory().usageDayBackfill(dayNumber, now + 2200);
    assert.equal(third.ok, true);
    assert.equal(third.enqueued, 0);
    assert.equal(row().props, correctedProps);
  });

  it("usageDayBackfill accepts 2027-01-01 and re-emits it at 2027-01-02T00:00:00Z; 2027-01-02 is out of range", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2027, 0, 1, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    const result = service.directory().usageDayBackfill(dayNumber, now);
    assert.equal(result.ok, true);
    assert.equal(result.day, "2027-01-01");
    assert.equal(result.enqueued, 1);
    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.ts_ms, Date.parse("2027-01-02T00:00:00Z"));
    assert.equal(JSON.parse(rows[0]!.props).date, "2027-01-01");
    const outOfRange = service.directory().usageDayBackfill(dayNumber + 1, now + 1100);
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.error, "day_out_of_range");
  });

});

describe("usage_day_cost companion backfill (ENG-1292)", () => {
  it("usageDayCostAnalyticsEvent: exact cost-only schema, day timestamp, no requests/tokens", () => {
    const ev = usageDayCostAnalyticsEvent({
      accountId: "acct_2s",
      accountType: "real",
      day: "2026-12-30",
      costBilledUsd: 0.00009,
      costListUsd: 0.0001662,
      costCreditUsd: 0.00009,
    });
    assert.equal(ev.event, "usage_day_cost");
    assert.equal(ev.distinctId, "acct_2s");
    assert.equal(ev.tsMs, Date.parse("2026-12-30T12:00:00Z"));
    assert.deepEqual(Object.keys(ev.props).sort(), [
      "account_type",
      "cost_billed_nano",
      "cost_credit_nano",
      "cost_list_nano",
      "date",
    ]);
    assert.equal(ev.props.date, "2026-12-30");
    assert.equal(ev.props.cost_list_nano, 166200);
    assert.equal(ev.props.cost_billed_nano, 90000);
    assert.equal(ev.props.cost_credit_nano, 90000);
    assert.equal(ev.props.account_type, "real");
    assert.equal(Object.prototype.hasOwnProperty.call(ev.props, "requests"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(ev.props, "tokens_real"), false);
    assert.equal(usageDayCostAnalyticsRecordId("acct_2s", "2026-12-30"), "acct_2s:2026-12-30");
    assert.equal(analyticsEventUuid({ source: "day_cost", recordId: usageDayCostAnalyticsRecordId("acct_2s", "2026-12-30") }), uuidv5("day_cost:acct_2s:2026-12-30"));
  });

  it("sourceOfEvent maps usage_day_cost to day_cost and the daily check ignores day_cost", () => {
    assert.equal(sourceOfEvent("usage_day_cost"), "day_cost");
    assert.equal((ANALYTICS_CHECK_SOURCES as readonly string[]).includes("day_cost"), false);
  });

  it("usageDayCostBackfill enqueues one historical_migration usage_day_cost per account for a closed day, idempotent, paced at 1/s", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 30, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 2000, model: MODEL, promptTokens: 2000, cachedTokens: 1800, completionTokens: 100, chargedTokens: 336, costUsd: 0.002, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00006, paid: true, planTier: "plus", speedTier: "paid" });
    await service.directory().recordRequest({ githubId: 300, isAdmin: false, at: dayStart + 3000, model: MODEL, promptTokens: 500, cachedTokens: 0, completionTokens: 20, chargedTokens: 520, costUsd: 0.0005, status: "ok", latencyMs: 5, upstream: "openrouter" });

    const result = service.directory().usageDayCostBackfill(dayNumber, now);
    assert.equal(result.ok, true);
    assert.equal(result.day, "2026-12-30");
    assert.equal(result.accounts, 2);
    assert.equal(result.enqueued, 2);
    assert.equal(result.personRows, 2);
    assert.equal(result.personRequests, 3);
    assert.equal(result.financeRows, 3);
    assert.equal(result.costListNano, 166200 + 23800);
    assert.equal(result.costListNano, 190000);
    assert.equal(result.costBilledNano, 90000 + 500000);
    assert.equal(result.costBilledNano, 590000);
    assert.equal(result.costCreditNano, 90000);

    const rows = outbox(service, "usage_day_cost");
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.source === "day_cost"));
    const byAcct = new Map(rows.map((r) => [r.distinct_id, r]));
    const a100 = byAcct.get("acct_2s");
    assert.ok(a100, "account 100 present");
    assert.equal(a100.uuid, uuidv5("day_cost:acct_2s:2026-12-30"));
    assert.equal(a100.ts_ms, Date.parse("2026-12-30T12:00:00Z"));
    const p100 = JSON.parse(a100.props);
    assert.deepEqual(Object.keys(p100).sort(), ["account_type", "cost_billed_nano", "cost_credit_nano", "cost_list_nano", "date", "historical_migration"]);
    assert.equal(p100.date, "2026-12-30");
    assert.equal(p100.cost_list_nano, 166200);
    assert.equal(p100.cost_billed_nano, 90000);
    assert.equal(p100.cost_credit_nano, 90000);
    assert.equal(p100.account_type, "real");
    assert.equal(p100.historical_migration, true);
    assert.equal(Object.prototype.hasOwnProperty.call(p100, "requests"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(p100, "tokens_real"), false);
    const a300 = byAcct.get("acct_8c");
    assert.ok(a300, "account 300 present");
    assert.equal(a300.uuid, uuidv5("day_cost:acct_8c:2026-12-30"));
    assert.equal(a300.ts_ms, Date.parse("2026-12-30T12:00:00Z"));
    const p300 = JSON.parse(a300.props);
    assert.equal(p300.date, "2026-12-30");
    assert.equal(p300.cost_list_nano, 23800);
    assert.equal(p300.cost_billed_nano, 500_000);
    assert.equal(p300.cost_credit_nano, 0);
    assert.equal(p300.account_type, "real");
    assert.equal(p300.historical_migration, true);
    assert.equal(Object.prototype.hasOwnProperty.call(p300, "requests"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(p300, "tokens_real"), false);

    // The usage_day outbox rows are untouched (no usage_day backfill was run).
    assert.equal(outbox(service, "usage_day").length, 0);

    // Server-side <=1 day/s: a second call within 1000 ms is rate limited.
    const limited = service.directory().usageDayCostBackfill(dayNumber, now + 10);
    assert.equal(limited.ok, false);
    assert.equal(limited.error, "rate_limited");
    assert.ok(limited.retryAfterMs > 0);

    // After the interval, a re-run is idempotent: accounts counted, enqueued 0, outbox unchanged.
    const again = service.directory().usageDayCostBackfill(dayNumber, now + 1100);
    assert.equal(again.ok, true);
    assert.equal(again.accounts, 2);
    assert.equal(again.enqueued, 0);
    assert.equal(outbox(service, "usage_day_cost").length, 2);
  });

  it("usageDayCostBackfill refuses an open day, days outside the scheduled window, missing cost coverage and rapid calls", async () => {
    const service = await createService();
    const beforeScheduled = Date.UTC(2026, 11, 30, 12, 0, 0);
    const today = Math.floor(beforeScheduled / DAY);
    const open = service.directory().usageDayCostBackfill(today, beforeScheduled);
    assert.equal(open.ok, false);
    assert.equal(open.error, "day_not_closed");
    const scheduledFrom = Math.floor(Date.UTC(2027, 0, 1) / DAY);
    const scheduled = service.directory().usageDayCostBackfill(scheduledFrom + 1, Date.UTC(2027, 0, 2, 3, 0, 0));
    assert.equal(scheduled.ok, false);
    assert.equal(scheduled.error, "day_out_of_range");
    const zero = service.directory().usageDayCostBackfill(0, Date.UTC(2027, 0, 2, 3, 0, 0));
    assert.equal(zero.ok, false);
    assert.equal(zero.error, "day_out_of_range");

    const sql = service.directory().ctx.storage.sql;
    const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, 999, 0, 5, 10, 0, 1, 11, 0, 0)", dayNumber);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const missing = service.directory().usageDayCostBackfill(dayNumber, now);
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "cost_coverage_missing");
    assert.equal(missing.day, "2026-12-01");
    assert.equal(missing.personRows, 1);
    assert.equal(missing.personRequests, 5);
    assert.equal(missing.financeRows, 0);
    assert.equal(outbox(service, "usage_day_cost").length, 0);
    const limited = service.directory().usageDayCostBackfill(dayNumber, now + 10);
    assert.equal(limited.ok, false);
    assert.equal(limited.error, "rate_limited");
  });

  it("usageDayCostBackfill accepts 2027-01-01 at its own day timestamp", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2027, 0, 1, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const now = Date.UTC(2027, 0, 2, 3, 0, 0);
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    const result = service.directory().usageDayCostBackfill(dayNumber, now);
    assert.equal(result.ok, true);
    assert.equal(result.day, "2027-01-01");
    assert.equal(result.enqueued, 1);
    const rows = outbox(service, "usage_day_cost");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.ts_ms, Date.parse("2027-01-01T12:00:00Z"));
    assert.equal(JSON.parse(rows[0]!.props).date, "2027-01-01");
  });
});

describe("usage_day per-account aggregation (ENG-1290)", () => {
  /** One account, both is_admin variants on the same UTC day: person_daily gets two rows (day, github_id, is_admin). */
  async function seedBothAdminRows(service: Service, dayStart: number): Promise<void> {
    await service.directory().recordRequest({
      githubId: 500,
      isAdmin: true,
      at: dayStart + 1000,
      model: MODEL,
      promptTokens: 2000,
      cachedTokens: 0,
      completionTokens: 100,
      chargedTokens: 2100,
      costUsd: 0.02,
      status: "ok",
      latencyMs: 5,
      upstream: "deepinfra",
      creditUsd: 0.002,
    });
    await service.directory().recordRequest({
      githubId: 500,
      isAdmin: false,
      at: dayStart + 2000,
      model: MODEL,
      promptTokens: 1000,
      cachedTokens: 900,
      completionTokens: 50,
      chargedTokens: 168,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 5,
      upstream: "deepinfra",
      creditUsd: 0.00003,
    });
  }

  it("backfill sums an account's is_admin=0 and is_admin=1 person_daily rows into ONE usage_day event", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 15, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    const sql = service.directory().ctx.storage.sql;
    await seedBothAdminRows(service, dayStart);
    // Two person_daily rows (one per is_admin), both for github_id 500.
    const personRows = sql.exec("SELECT COUNT(*) AS n FROM person_daily WHERE day = ?", dayNumber).toArray() as unknown as Array<{ n: number }>;
    assert.equal(personRows[0]?.n, 2);

    const result = service.directory().usageDayBackfill(dayNumber, Date.UTC(2027, 0, 2, 3, 0, 0));
    assert.equal(result.ok, true);
    assert.equal(result.day, "2026-12-15");
    // One event for the account, not one per person_daily row.
    assert.equal(result.accounts, 1);
    assert.equal(result.enqueued, 1);
    assert.equal(result.personRows, 2);
    assert.equal(result.personRequests, 2);
    assert.equal(result.financeRows, 2);
    assert.equal(result.requests, 2);
    assert.equal(result.tokensReal, 2000 + 100 + 1000 + 50);
    assert.equal(result.tokensReal, 3150);
    assert.equal(result.tokensCounted, 2100 + 168);
    assert.equal(result.costCreditNano, 2_000_000 + 30_000);
    assert.equal(result.costBilledNano, 2_000_000 + 30_000);
    assert.equal(result.costListNano, 460000 + 55400);

    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 1);
    const accountId = accountIdOf(500);
    assert.equal(accountId, "acct_dw");
    assert.equal(rows[0]!.source, "day");
    assert.equal(rows[0]!.distinct_id, "acct_dw");
    assert.equal(rows[0]!.uuid, uuidv5("day:acct_dw:2026-12-15"));
    const props = JSON.parse(rows[0]!.props);
    assert.equal(props.historical_migration, true);
    assert.equal(props.date, "2026-12-15");
    // Any is_admin=1 row makes the whole account internal.
    assert.equal(props.account_type, "internal");
    assert.equal(props.requests, 2);
    assert.equal(props.tokens_real, 3150);
    assert.equal(props.tokens_counted, 2268);
    assert.equal(props.cost_credit_nano, 2_030_000);
    assert.equal(props.cost_billed_nano, 2_030_000);
    assert.equal(props.cost_list_nano, 515400);
  });

  it("the scheduled usageDayEnqueue path produces the same single summed event", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 16, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    await seedBothAdminRows(service, dayStart);

    assert.equal(service.directory().usageDayEnqueue(dayNumber, false), 1);
    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.distinct_id, "acct_dw");
    assert.equal(rows[0]!.uuid, uuidv5("day:acct_dw:2026-12-16"));
    const props = JSON.parse(rows[0]!.props);
    // The scheduled path carries no historical_migration flag.
    assert.equal(Object.prototype.hasOwnProperty.call(props, "historical_migration"), false);
    assert.equal(props.account_type, "internal");
    assert.equal(props.requests, 2);
    assert.equal(props.tokens_real, 3150);
    assert.equal(props.tokens_counted, 2268);
    assert.equal(props.cost_credit_nano, 2_030_000);
    assert.equal(props.cost_billed_nano, 2_030_000);
    assert.equal(props.cost_list_nano, 515400);
  });
});
