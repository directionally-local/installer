import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeState } from "./harness.js";
import { ANALYTICS_OUTBOX_NAMESPACE, analyticsOutboxUuid, uuidV5 } from "../src/analytics-outbox.js";
import { drainAnalyticsOutbox, type AnalyticsDrainEnv, type Fetcher } from "../src/analytics-drain.js";

/**
 * ENG-1226: the analytics outbox. Rows land in the same SQLite transaction as the product row,
 * with a deterministic uuid; the alarm-driven drain sends them to PostHog /batch plus an R2 copy.
 */

const NOW = Date.UTC(2026, 0, 2, 0, 0, 0);

async function makeDirectory(state = new FakeState("global")) {
  const { DirectoryObject } = await import("../src/directory-object.js");
  const dir = new DirectoryObject(state as never, {});
  await Promise.all([...state.pending]);
  return dir;
}

function row(dir: Awaited<ReturnType<typeof makeDirectory>>, uuid: string) {
  return (dir as unknown as { ctx: { storage: { sql: { exec: (q: string, ...p: unknown[]) => { toArray(): unknown[] } } } } }).ctx.storage.sql.exec("SELECT * FROM analytics_outbox WHERE uuid = ?", uuid).toArray()[0] as Record<string, unknown> | undefined;
}

describe("uuidV5", () => {
  it("matches the RFC 4122 test vector", () => {
    // Dave Koelle's vector: NAMESPACE_DNS + "www.example.com" = 2ed6657d-e927-568b-95e1-2665a8aea6a2
    assert.equal(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"), "2ed6657d-e927-568b-95e1-2665a8aea6a2");
  });
  it("is deterministic and keeps a caller's precomputed uuid", () => {
    assert.equal(analyticsOutboxUuid({ source: "req", recordId: 12345 }), uuidV5("req:12345", ANALYTICS_OUTBOX_NAMESPACE));
    const pre = uuidV5("stripe:in_123:invoice.paid", ANALYTICS_OUTBOX_NAMESPACE);
    assert.equal(analyticsOutboxUuid({ source: "stripe", recordId: pre }), pre);
  });
});

describe("analytics_outbox table and enqueue", () => {
  it("creates the table and enqueues once per uuid", async () => {
    const dir = await makeDirectory();
    const a = dir.analyticsEnqueue({ source: "req", event: "request", distinctId: "acct_1", tsMs: NOW - 5, props: { status: 200 }, recordId: 42 }, NOW);
    const b = dir.analyticsEnqueue({ source: "req", event: "request", distinctId: "acct_1", tsMs: NOW - 5, props: { status: 200 }, recordId: 42 }, NOW);
    assert.equal(a, b);
    assert.equal(dir.analyticsOutboxDue(NOW, 10).length, 1);
    const r = row(dir, a);
    assert.equal(r?.distinct_id, "acct_1");
    assert.equal(r?.ts_ms, NOW - 5);
    assert.equal(r?.acked_ms, null);
  });

  it("books an alarm on enqueue within the max delay", async () => {
    const state = new FakeState("global");
    const dir = await makeDirectory(state);
    dir.analyticsEnqueue({ source: "day", event: "usage_day", distinctId: "acct_7", tsMs: NOW, props: { date: "2026-01-01" }, recordId: "acct_7:2026-01-01" }, NOW);
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(state.alarm !== null && state.alarm >= NOW && state.alarm <= NOW + 60_000, `alarm at ${state.alarm}`);
  });

  it("usage_day reads person_daily for that day only", async () => {
    const dir = await makeDirectory();
    const sql = (dir as unknown as { ctx: { storage: { sql: { exec: (q: string, ...p: unknown[]) => unknown } } } }).ctx.storage.sql;
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (20000, 11, 0, 3, 1000, 500, 200, 30, 0.002, 0)");
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (20001, 11, 0, 1, 0, 0, 0, 0, 0, 0)");
    const n = dir.analyticsUsageDay(20000, NOW);
    assert.equal(n, 1);
    const rows = dir.analyticsOutboxDue(NOW, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.event, "usage_day");
    assert.equal(rows[0]?.distinctId, "acct_11");
    const props = JSON.parse(rows[0]!.props);
    assert.equal(props.date, new Date(20000 * 86_400_000).toISOString().slice(0, 10));
    assert.equal(props.tokens_real, 1200);
    assert.equal(props.tokens_counted, 1500);
  });
});

describe("drain", () => {
  it("sends due rows to PostHog /batch with uuid and R2 lines, acks and prunes only after 14 days", async () => {
    const dir = await makeDirectory();
    const env: AnalyticsDrainEnv & { ANALYTICS_R2?: { put(key: string, value: string): Promise<unknown> } } = { POSTHOG_TOKEN: "phc_test" };
    const puts: Array<{ key: string; value: string }> = [];
    env.ANALYTICS_R2 = { async put(key: string, value: string) { puts.push({ key, value }); } };
    const u = dir.analyticsEnqueue({ source: "stripe", event: "stripe_invoice_paid", distinctId: "acct_1", tsMs: NOW - 1000, props: { amount_cents: 1000 }, recordId: "in_1:invoice.paid" }, NOW - 1000);
    let calls = 0;
    const fetchFn: Fetcher = async (url, init) => {
      calls++;
      assert.equal(url, "https://us.i.posthog.com/batch/");
      const body = JSON.parse(init?.body ?? "{}");
      assert.equal(body.api_key, "phc_test");
      assert.equal(body.batch.length, 1);
      assert.equal(body.batch[0].uuid, u);
      assert.equal(body.batch[0].event, "stripe_invoice_paid");
      assert.equal(body.batch[0].distinct_id, "acct_1");
      return { ok: true, status: 200 };
    };
    const res = await drainAnalyticsOutbox(dir as never, env, NOW, fetchFn);
    assert.equal(calls, 1);
    assert.equal(res.sent, 1);
    assert.equal(res.failed, 0);
    assert.equal(puts.length, 1);
    assert.ok(puts[0]!.value.includes(u));
    const r = row(dir, u)!;
    assert.equal(r.acked_ms, NOW);
    assert.equal(r.r2_ms, NOW);
    assert.equal(res.pruned, 0); // kept at least 14 days
    // still there after 14 days
    assert.equal(dir.analyticsOutboxPrune(NOW + 14 * 86_400_000 - 1), 0);
    assert.equal(dir.analyticsOutboxPrune(NOW + 14 * 86_400_000 + 1), 1);
    assert.equal(row(dir, u), undefined);
  });

  it("retries with backoff on a PostHog outage and never acks a failed batch", async () => {
    const dir = await makeDirectory();
    const env: AnalyticsDrainEnv = { POSTHOG_TOKEN: "phc_test" };
    const u = dir.analyticsEnqueue({ source: "req", event: "request", distinctId: "acct_2", tsMs: NOW, props: {}, recordId: 9 }, NOW);
    const fail: Fetcher = async () => ({ ok: false, status: 503 });
    const r1 = await drainAnalyticsOutbox(dir as never, env, NOW + 5_000, fail);
    assert.equal(r1.failed, 1);
    assert.equal(r1.sent, 0);
    const after1 = row(dir, u)!;
    assert.equal(after1.acked_ms, null);
    assert.ok(Number(after1.next_try_ms) > NOW + 5_000);
    // not due yet
    assert.equal(dir.analyticsOutboxDue(NOW + 6_000, 10).length, 0);
    // due after the backoff: succeeds
    const ok: Fetcher = async () => ({ ok: true, status: 200 });
    const r2 = await drainAnalyticsOutbox(dir as never, env, Number(after1.next_try_ms) + 1, ok);
    assert.equal(r2.sent, 1);
    assert.equal(row(dir, u)?.acked_ms !== null, true);
  });

  it("leaves rows queued when no token is set (no network, no retry burn)", async () => {
    const dir = await makeDirectory();
    const u = dir.analyticsEnqueue({ source: "req", event: "request", distinctId: "acct_3", tsMs: NOW, props: {}, recordId: 10 }, NOW);
    let calls = 0;
    const res = await drainAnalyticsOutbox(dir as never, {}, NOW, async () => { calls++; return { ok: true, status: 200 }; });
    assert.equal(calls, 0);
    assert.equal(res.sent, 0);
    assert.equal(res.pending, true);
    assert.equal(row(dir, u)?.acked_ms, null);
  });

  it("acks PostHog but retries the R2 copy alone when R2 fails", async () => {
    const dir = await makeDirectory();
    let r2ok = false;
    const env: AnalyticsDrainEnv = { POSTHOG_TOKEN: "phc_test", ANALYTICS_R2: { async put() { if (!r2ok) throw new Error("r2 down"); } } };
    const u = dir.analyticsEnqueue({ source: "req", event: "request", distinctId: "acct_4", tsMs: NOW, props: {}, recordId: 11 }, NOW);
    let calls = 0;
    const fetchFn: Fetcher = async () => { calls++; return { ok: true, status: 200 }; };
    await drainAnalyticsOutbox(dir as never, env, NOW, fetchFn);
    assert.equal(calls, 1);
    assert.equal(calls, 1);
    assert.notEqual(row(dir, u)?.acked_ms, null);
    assert.equal(row(dir, u)?.r2_ms, null);
    r2ok = true;
    await drainAnalyticsOutbox(dir as never, env, NOW + 1000, fetchFn);
    assert.equal(calls, 1); // PostHog not called again
    assert.equal(row(dir, u)?.r2_ms, NOW + 1000);
  });
});
