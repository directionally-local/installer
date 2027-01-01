import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  ANALYTICS_ALARM_MS,
  ANALYTICS_BACKOFF_MS,
  ANALYTICS_KEEP_AFTER_ACK_MS,
  ANALYTICS_OUTBOX_SCHEMA,
  ANALYTICS_UUID_NAMESPACE,
  analyticsEnqueue,
  analyticsOutboxDrain,
  posthogEventFor,
  posthogSourceQuery,
  readR2SideForCheck,
  runAnalyticsOutboxCheck,
  sourceOfEvent,
  sqlOutboxStore,
  uuidv5,
  yesterdayUtc,
  type AnalyticsBucket,
  type CheckRange,
  type SqlLike,
} from "../src/analytics-outbox.js";

/** node:sqlite wrapped in the SqlStorage shape (exec(...bindings) -> cursor). */
function sqlite(): { sql: SqlLike; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T>(query: string, ...bindings: unknown[]) {
      // Like Cloudflare's SqlStorage: .all() for every statement (writes return []).
      const rows = db.prepare(query).all(...(bindings as never[])) as T[];
      const cursor = {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0]!;
        },
        rowsRead: rows.length,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
      return cursor;
    },
  };
  for (const statement of ANALYTICS_OUTBOX_SCHEMA) sql.exec(statement);
  return { sql, db };
}

function fakeBucket(): AnalyticsBucket & { objects: Map<string, string>; failPut: boolean } {
  const objects = new Map<string, string>();
  return {
    objects,
    failPut: false,
    async put(key, value) {
      if (this.failPut) throw new Error("r2 down");
      objects.set(key, value);
    },
    async get(key) {
      const v = objects.get(key);
      return v === undefined ? null : { text: async () => v };
    },
    async list(options) {
      const all = [...objects.keys()].filter((k) => k.startsWith(options?.prefix ?? "")).sort();
      const start = options?.cursor ? all.indexOf(options.cursor) : 0;
      const limit = options?.limit ?? 1000;
      const page = all.slice(start, start + limit);
      const truncated = start + page.length < all.length;
      return { objects: page.map((key) => ({ key, size: objects.get(key)!.length })), truncated, cursor: truncated ? all[start + page.length] : undefined };
    },
  };
}

interface PostHogCall {
  url: string;
  body: { api_key: string; batch: Array<{ event: string; uuid: string; distinct_id: string; timestamp: string; properties: Record<string, unknown>; historical_migration?: boolean }> };
}

/** A PostHog /batch fake that accepts or refuses; accepted events land in `accepted` (like PostHog's store). */
function posthogFake() {
  const calls: PostHogCall[] = [];
  const accepted = new Map<string, { event: string; distinct_id: string; timestamp: string; properties: Record<string, unknown> }>();
  let mode: "ok" | "down" | "rate" = "ok";
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url, body });
    if (mode !== "ok") return new Response(`{"error":"${mode}"}`, { status: mode === "down" ? 503 : 429 });
    for (const ev of body.batch ?? []) accepted.set(ev.uuid, ev);
    return new Response(JSON.stringify({ status: 1 }), { status: 200 });
  };
  return {
    calls,
    accepted,
    fetch: fetch as never,
    setMode(m: "ok" | "down" | "rate") {
      mode = m;
    },
  };
}

const CTX = { source: "req" as const, recordId: "1001", event: "request", distinctId: "acct_abc", tsMs: 1_767_225_600_000, props: { tokens_counted: 42 } };

describe("uuidv5", () => {
  it("matches python's uuid.uuid5 (RFC 4122) for the outbox namespace and ids", () => {
    // python3 -c "import uuid; print(uuid.uuid5(uuid.NAMESPACE_DNS, 'dl.new/analytics-outbox'))"
    assert.equal(uuidv5("dl.new/analytics-outbox", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"), "084e1263-525e-5c7f-9141-5b6bacdf56be");
    // python3 -c "import uuid; print(uuid.uuid5(uuid.UUID('25a4e1f4-d0d1-5b5c-b838-deaf13060ad3'), 'req:123'))"
    assert.equal(uuidv5("req:123", ANALYTICS_UUID_NAMESPACE), "978489a1-7023-5ea7-84f6-94877a21e061");
  });

  it("is stable and version-5 shaped", () => {
    const a = uuidv5("stripe:in_123:stripe_invoice_paid");
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(a, uuidv5("stripe:in_123:stripe_invoice_paid"));
    assert.notEqual(a, uuidv5("stripe:in_124:stripe_invoice_paid"));
  });
});

describe("analyticsEnqueue", () => {
  it("writes one row keyed by uuidv5(source:recordId), and a double enqueue is a no-op", () => {
    const { sql } = sqlite();
    const first = analyticsEnqueue(sql, CTX);
    assert.equal(first.inserted, true);
    assert.equal(first.uuid, uuidv5("req:1001"));
    const second = analyticsEnqueue(sql, { ...CTX, tsMs: CTX.tsMs + 5, props: { tokens_counted: 999 } });
    assert.equal(second.inserted, false, "same uuid: no second row");
    assert.equal(second.uuid, first.uuid);
    const rows = sql.exec<{ uuid: string; source: string; event: string; distinct_id: string; ts_ms: number; props: string }>("SELECT uuid, source, event, distinct_id, ts_ms, props FROM analytics_outbox").toArray();
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0] }, { uuid: first.uuid, source: "req", event: "request", distinct_id: "acct_abc", ts_ms: CTX.tsMs, props: JSON.stringify(CTX.props) });
  });

  it("uses a precomputed uuid verbatim (Sofia's stripeEvent uuid) and never rehashes it", () => {
    const { sql } = sqlite();
    const pre = uuidv5("stripe:in_123:stripe_invoice_paid");
    const r = analyticsEnqueue(sql, { source: "stripe", uuid: pre, event: "stripe_invoice_paid", distinctId: "acct_abc", tsMs: CTX.tsMs, props: { amount_cents: 700 } });
    assert.equal(r.uuid, pre);
    assert.equal(r.inserted, true);
    // a second call with recordId that would hash to a different uuid is a different row only if the uuid differs; same pre computed is a no-op
    const again = analyticsEnqueue(sql, { source: "stripe", uuid: pre, event: "stripe_invoice_paid", distinctId: "acct_abc", tsMs: CTX.tsMs, props: {} });
    assert.equal(again.inserted, false);
    const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n;
    assert.equal(n, 1);
  });

  it("refuses an email as distinct_id and a malformed call (the caller's transaction rolls back)", () => {
    const { sql } = sqlite();
    assert.throws(() => analyticsEnqueue(sql, { ...CTX, distinctId: "someone@example.com" }), /must not be an email/);
    assert.throws(() => analyticsEnqueue(sql, { ...CTX, recordId: "" }), /recordId or uuid required/);
    const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n;
    assert.equal(n, 0);
  });

  it("rolls back with the product write when the caller aborts the transaction", () => {
    const { sql } = sqlite();
    sql.exec("BEGIN");
    analyticsEnqueue(sql, CTX);
    sql.exec("ROLLBACK");
    const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n;
    assert.equal(n, 0, "the outbox row went back with the product write");
    sql.exec("BEGIN");
    analyticsEnqueue(sql, CTX);
    sql.exec("COMMIT");
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n, 1);
  });

  it("accepts the four schema sources with their record shapes (req, stripe, day, fraud)", () => {
    const { sql } = sqlite();
    const ids = [
      analyticsEnqueue(sql, { source: "req", recordId: "501", event: "request", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "stripe", recordId: "evt_1:stripe_invoice_paid", event: "stripe_invoice_paid", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "day", recordId: "acct_a:2027-01-01", event: "usage_day", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "fraud", recordId: "chg_9", event: "fraud_level_changed", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
    ];
    assert.equal(new Set(ids).size, 4);
    assert.equal(ids[2], uuidv5("day:acct_a:2027-01-01"));
  });
});

describe("analyticsOutboxDrain", () => {
  it("sends due rows to PostHog /batch with the uuid and event time, copies to R2, then acks", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "1", tsMs: 1_767_225_600_000 });
    analyticsEnqueue(sql, { ...CTX, recordId: "2", tsMs: 1_767_225_660_000, props: { tokens_counted: 7 } });

    let now = 1_767_226_000_000;
    const result = await analyticsOutboxDrain({ store, token: "phc_test", bucket, fetch: ph.fetch, now: () => now });
    assert.deepEqual(result, { sent: 2, r2: 2, deleted: 0, failed: false });
    assert.equal(ph.calls.length, 1);
    assert.equal(ph.calls[0]!.url, "https://us.i.posthog.com/batch/");
    assert.equal(ph.calls[0]!.body.api_key, "phc_test");
    assert.equal(ph.calls[0]!.body.batch.length, 2);
    assert.equal(ph.calls[0]!.body.batch[0]!.uuid, uuidv5("req:1"));
    assert.equal(ph.calls[0]!.body.batch[0]!.timestamp, new Date(1_767_225_600_000).toISOString(), "event time, not send time");
    assert.equal(ph.calls[0]!.body.batch[0]!.distinct_id, "acct_abc");
    assert.equal(ph.calls[0]!.body.batch[0]!.properties.$lib, "dl-analytics-outbox");
    assert.equal(ph.calls[0]!.body.batch[0]!.historical_migration, undefined, "live rows carry no historical_migration");
    assert.equal(bucket.objects.size, 1);
    const rows = sql.exec<{ acked_ms: number | null; r2_ms: number | null; attempts: number }>("SELECT acked_ms, r2_ms, attempts FROM analytics_outbox ORDER BY seq").toArray();
    assert.ok(rows.every((r) => r.acked_ms === now && r.r2_ms === now && r.attempts === 0));
    // A second drain sends nothing (nothing due).
    const again = await analyticsOutboxDrain({ store, token: "phc_test", bucket, fetch: ph.fetch, now: () => now });
    assert.equal(again.sent, 0);
    assert.equal(ph.calls.length, 1);
  });

  it("a 1-hour PostHog outage loses and duplicates nothing: every event is retried with the same uuid", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    let now = 1_767_226_000_000;
    // 20 events arrive over the hour while PostHog is down (503, then 429). The alarm is armed
    // 30s after the first row; from then on it fires every 30s while rows are unacked, and each
    // firing drains whatever is due (200 a batch, or 5 here so a retry is several batches).
    ph.setMode("down");
    const uuids: string[] = [];
    let nextAlarm: number | null = null;
    let oks = 0;
    const end = now + 3_600_000;
    let i = 0;
    while (i < 20 || (nextAlarm !== null && nextAlarm <= end)) {
      if (i < 20 && (nextAlarm === null || nextAlarm > now)) {
        const r = analyticsEnqueue(sql, { ...CTX, recordId: String(i), tsMs: now - 60_000, nowMs: now, props: { tokens_counted: i, cost_billed_nano: 1000 * i } });
        uuids.push(r.uuid);
        i++;
        if (nextAlarm === null) nextAlarm = now + ANALYTICS_ALARM_MS;
        now += 180_000;
        continue;
      }
      if (nextAlarm === null || nextAlarm > end) break;
      now = nextAlarm;
      const res = await analyticsOutboxDrain({ store, token: "phc_test", bucket, fetch: ph.fetch, now: () => now, limit: 5 });
      assert.equal(res.sent, 0, "nothing is acknowledged while PostHog is down");
      assert.equal(ph.accepted.size, 0);
      // Backoff: work out when the earliest unacked row is due again from its next_try_ms.
      const nextDue = sql.exec<{ due: number | null }>("SELECT MIN(next_try_ms) AS due FROM analytics_outbox WHERE acked_ms IS NULL").toArray()[0]!.due ?? now + ANALYTICS_ALARM_MS;
      nextAlarm = Math.max(now + ANALYTICS_ALARM_MS, nextDue);
      oks++;
    }
    assert.equal(i, 20, "all 20 events arrived during the outage");
    assert.ok(oks >= 10, "the alarm kept firing and failing during the outage");
    assert.equal(ph.calls.filter((c) => c.body.batch.length > 0).length, oks, "every firing was a failed batch");
    // PostHog comes back. Fire the alarm every 30s from the next due time until the outbox is
    // empty: the first due batch goes out, and retries that fail back off again.
    ph.setMode("ok");
    let sent = 0;
    let at = Math.max(now, sql.exec<{ due: number }>("SELECT MIN(next_try_ms) AS due FROM analytics_outbox WHERE acked_ms IS NULL").toArray()[0]!.due);
    for (let firing = 0; firing < 120 && store.hasUnacked(); firing++) {
      const res = await analyticsOutboxDrain({ store, token: "phc_test", bucket, fetch: ph.fetch, now: () => at, limit: 5 });
      sent += res.sent;
      at += ANALYTICS_ALARM_MS;
    }
    assert.equal(sent, 20, "all 20 events delivered after the outage");
    assert.equal(store.hasUnacked(), false);
    // PostHog received every event; dedupe by uuid means the accepted store holds exactly 20.
    assert.equal(ph.accepted.size, 20);
    for (const id of uuids) assert.ok(ph.accepted.has(id), "event kept its deterministic uuid across retries");
    // Every uuid appears exactly once in the accepted store, count and sum match the ledger.
    const sum = [...ph.accepted.values()].reduce((acc, ev) => acc + Number((ev.properties as { tokens_counted?: number }).tokens_counted ?? 0), 0);
    assert.equal(sum, 190);
    // Ledger = 20 rows acked, and the R2 copies read back to the same 20 distinct events.
    const ledger = store.ledger(at - 86_400_000, at + 1).find((g) => g.source === "req")!;
    assert.equal(ledger.count, 20);
    assert.equal(ledger.sums.tokens_counted, 190);
    // R2 agrees with PostHog for the same window (the same fold the daily check does).
    const r2Count = new Map<string, number>();
    for (const [, body] of bucket.objects) {
      for (const ev of (JSON.parse(body) as { events: Array<{ uuid: string }> }).events) r2Count.set(ev.uuid, (r2Count.get(ev.uuid) ?? 0) + 1);
    }
    for (const id of uuids) assert.equal(r2Count.get(id), 1, "R2 holds each event once");
    assert.equal(r2Count.size, 20);
  });

  it("does nothing when the ingestion token is unset (no network, no ack)", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    analyticsEnqueue(sql, CTX);
    const res = await analyticsOutboxDrain({ store, token: undefined, bucket: fakeBucket(), fetch: ph.fetch, now: () => 1 });
    assert.equal(res.sent, 0);
    assert.equal(ph.calls.length, 0);
    assert.equal(sql.exec<{ acked_ms: unknown }>("SELECT acked_ms FROM analytics_outbox").toArray()[0]!.acked_ms, null);
  });

  it("backs off the whole batch on failure: next_try_ms = now + backoff, attempts up, no ack, no R2", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    ph.setMode("rate");
    analyticsEnqueue(sql, { ...CTX, recordId: "9" });
    const now = 1_767_226_000_000;
    const res = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now });
    assert.equal(res.failed, true);
    assert.equal(res.backoffMs, ANALYTICS_BACKOFF_MS[0]);
    const row = sql.exec<{ acked_ms: number | null; attempts: number; next_try_ms: number; last_error: string }>("SELECT acked_ms, attempts, next_try_ms, last_error FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.acked_ms, null);
    assert.equal(row.attempts, 1);
    assert.equal(row.next_try_ms, now + ANALYTICS_BACKOFF_MS[0]!);
    assert.match(row.last_error, /posthog 429/);
    assert.equal(bucket.objects.size, 0, "nothing copied to R2 for an unaccepted batch");
    // Before the backoff expires the row is not due.
    assert.equal(store.due(200, now + ANALYTICS_BACKOFF_MS[0]! - 1).length, 0);
    assert.equal(store.due(200, now + ANALYTICS_BACKOFF_MS[0]!).length, 1);
  });

  it("keeps an accepted row acked but un-copied when R2 fails, and the retry pass copies it later", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    bucket.failPut = true;
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "77" });
    const now = 1_767_226_000_000;
    const res = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now });
    assert.equal(res.sent, 1);
    assert.equal(res.r2, 0);
    let row = sql.exec<{ acked_ms: number | null; r2_ms: number | null }>("SELECT acked_ms, r2_ms FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.acked_ms, now, "PostHog accepted it, so it is never re-sent");
    assert.equal(row.r2_ms, null);
    bucket.failPut = false;
    const retry = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now + 60_000 });
    assert.equal(retry.sent, 0, "no re-send of an acked row");
    assert.equal(retry.r2, 1);
    row = sql.exec<{ acked_ms: number | null; r2_ms: number | null }>("SELECT acked_ms, r2_ms FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.r2_ms, now + 60_000);
    assert.equal(ph.calls.length, 1);
  });

  it("keeps rows 14 days after ack, then deletes them", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "5" });
    const ackedAt = 1_767_226_000_000;
    // Ack exactly, then ask the store what the drain's prune step would delete at the window's edges.
    await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ackedAt });
    const keep = ANALYTICS_KEEP_AFTER_ACK_MS;
    // The prune deletes acked_ms <= now - keep: at now = ackedAt + keep that is ackedAt itself.
    assert.equal(store.ackedBefore(ackedAt + keep - 1 - keep, 500).length, 0, "kept one millisecond before 14 days");
    assert.equal(store.ackedBefore(ackedAt + keep - keep, 500).length, 1, "due at exactly 14 days");
    // A real drain at 13d23h59m59s from the ack leaves the row in place.
    const early = await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ackedAt + keep - 1000 });
    assert.equal(early.deleted, 0);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n, 1);
    // A drain at +14d (the next alarm tick past the window) prunes it.
    const due = await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ackedAt + keep + 30_000 });
    assert.equal(due.deleted, 1);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n, 0);
  });

  it("marks historical_migration on backfill rows and carries props through untouched", () => {
    const ev = posthogEventFor({ uuid: uuidv5("stripe:in_1:stripe_invoice_paid"), event: "stripe_invoice_paid", distinct_id: "acct_a", ts_ms: 1_700_000_000_000, props: JSON.stringify({ amount_cents: 700, historical_migration: true, plan: "plus" }) });
    assert.equal((ev as { historical_migration?: boolean }).historical_migration, true);
    const props = ev.properties as Record<string, unknown>;
    assert.equal(props.historical_migration, undefined);
    assert.deepEqual({ amount_cents: props.amount_cents, plan: props.plan, lib: props.$lib }, { amount_cents: 700, plan: "plus", lib: "dl-analytics-outbox" });
    const live = posthogEventFor({ uuid: uuidv5("req:1"), event: "request", distinct_id: "acct_a", ts_ms: 1, props: "{}" });
    assert.equal((live as { historical_migration?: boolean }).historical_migration, undefined);
    // GeoIP off on every event; no client IP ever sent.
    assert.equal(props.$geoip_disable, true);
    assert.equal((live.properties as Record<string, unknown>).$geoip_disable, true);
    const withIp = posthogEventFor({ uuid: uuidv5("req:2"), event: "request", distinct_id: "acct_a", ts_ms: 1, props: JSON.stringify({ $ip: "203.0.113.9", $geoip_city_name: "X", model: "m" }) });
    const p2 = withIp.properties as Record<string, unknown>;
    assert.equal(p2.$ip, undefined, "a caller-supplied $ip is dropped");
    assert.equal(p2.$geoip_disable, true);
    assert.equal(p2.model, "m");
  });
});

describe("daily count+sum check", () => {
  it("posts nothing when ledger, PostHog and R2 agree (count and sums)", async () => {
    const posts: string[] = [];
    const post = async (t: string) => (posts.push(t), true);
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const now = 1_767_226_000_000;
    for (let i = 0; i < 5; i++) analyticsEnqueue(sql, { source: "req", recordId: `c${i}`, event: "request", distinctId: "acct_a", tsMs: now - 3600_000, props: { tokens_counted: 10, cost_billed_nano: 500 } });
    const ackAt = now - 1000;
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => ackAt });
    const range = { fromMs: now - 86_400_000, toMs: now + 86_400_000, fromIso: new Date(now - 86_400_000).toISOString(), toIso: new Date(now + 86_400_000).toISOString() };
    const posthog = async (source: string, _range: CheckRange): Promise<{ count: number; sums: Record<string, number> } | null> => {
      const events = [...ph.accepted.values()].filter((e) => sourceOfEvent(e.event) === source);
      const sums: Record<string, number> = {};
      for (const e of events) for (const [k, v] of Object.entries(e.properties as Record<string, unknown>)) if (typeof v === "number" && k in Object.fromEntries(["tokens_counted", "cost_billed_nano"].map((f) => [f, 1]))) sums[k] = (sums[k] ?? 0) + v;
      return { count: events.length, sums };
    };
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(bucket, range), range, post });
    assert.equal(res.posted, false);
    assert.deepEqual(posts, []);
    assert.equal(res.checks.req!.ledger.count, 5);
    assert.equal(res.checks.req!.posthog.count, 5);
    assert.equal(res.checks.req!.r2?.count, 5);
  });

  it("posts to #product-eng on mismatch with the per-source counts and sums", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const now = 1_767_226_000_000;
    analyticsEnqueue(sql, { source: "req", recordId: "x1", event: "request", distinctId: "acct_a", tsMs: now - 3600_000, props: { tokens_counted: 10 } });
    analyticsEnqueue(sql, { source: "req", recordId: "x2", event: "request", distinctId: "acct_a", tsMs: now - 3600_000, props: { tokens_counted: 10 } });
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now - 1000 });
    const posts: string[] = [];
    const range = { fromMs: now - 86_400_000, toMs: now + 86_400_000, fromIso: new Date(now - 86_400_000).toISOString(), toIso: new Date(now + 86_400_000).toISOString() };
    // PostHog lost one event (say a dropped project export): says 1, ledger says 2.
    const posthog = async (source: string, _range: CheckRange): Promise<{ count: number; sums: Record<string, number> } | null> => (source === "req" ? { count: 1, sums: { tokens_counted: 10 } } : { count: 0, sums: {} });
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(bucket, range), range, post: async (t: string) => (posts.push(t), true) });
    assert.equal(res.posted, true);
    assert.equal(posts.length, 1);
    assert.match(posts[0]!, /mismatch/);
    assert.match(posts[0]!, /- req: ledger 2, PostHog 1, R2 2/);
    assert.match(posts[0]!, /tokens_counted=10/);
  });

  it("posts when PostHog is not configured: a silent skip is never reported as ok", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const now = 1_767_226_000_000;
    analyticsEnqueue(sql, { source: "req", recordId: "y1", event: "request", distinctId: "acct_a", tsMs: now - 3600_000, props: { tokens_counted: 1 } });
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now - 1000 });
    const posts: string[] = [];
    const range = { fromMs: now - 86_400_000, toMs: now + 86_400_000, fromIso: new Date(now - 86_400_000).toISOString(), toIso: new Date(now + 86_400_000).toISOString() };
    const res = await runAnalyticsOutboxCheck({ store, r2Side: () => readR2SideForCheck(bucket, range), posthog: null, range, post: async (t: string) => (posts.push(t), true) });
    assert.equal(res.posted, true);
    assert.match(posts[0]!, /PostHog not checked/);
  });

  it("the PostHog query is outbox-only, per source, and null without a read key", async () => {
    const assertQuery = (source: string) => {
      const q = posthogSourceQuery({ POSTHOG_API_KEY: "phx_test", POSTHOG_PROJECT_ID: "857154" }, (async () => new Response(JSON.stringify({ results: [[3, 30]] }), { status: 200 })) as never)!(source, yesterdayUtc(1_767_226_000_000));
      return q;
    };
    const calls: string[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      calls.push(String(init.body));
      return new Response(JSON.stringify({ results: [[3, 30]] }), { status: 200 });
    }) as never;
    const runner = posthogSourceQuery({ POSTHOG_API_KEY: "phx_test", POSTHOG_PROJECT_ID: "857154" }, fetch)!;
    const range = yesterdayUtc(1_767_226_000_000);
    const req = await runner("req", range);
    assert.equal(req?.count, 3);
    assert.equal(req?.sums.tokens_in_fresh, 30);
    assert.match(calls[0]!, /properties\.\$lib = 'dl-analytics-outbox'/);
    assert.match(calls[0]!, /event = 'request'/);
    await runner("stripe", range);
    assert.match(calls[1]!, /event LIKE 'stripe_%'/);
    await runner("day", range);
    assert.match(calls[2]!, /event = 'usage_day'/);
    await runner("fraud", range);
    assert.match(calls[3]!, /event = 'fraud_level_changed'/);
    assert.equal(posthogSourceQuery({ POSTHOG_API_KEY: undefined, POSTHOG_PROJECT_ID: "857154" }, fetch), null);
    assert.equal(posthogSourceQuery({ POSTHOG_API_KEY: "k", POSTHOG_PROJECT_ID: undefined }, fetch), null);
    void assertQuery;
  });

  it("yesterdayUtc is the whole UTC day before now", () => {
    const r = yesterdayUtc(Date.UTC(2027, 0, 2, 1, 10));
    assert.equal(r.fromIso, "2027-01-01T00:00:00.000Z");
    assert.equal(r.toIso, "2027-01-02T00:00:00.000Z");
  });
});

/** Longest backoff in the table, for jumps in the outage test. */
const ANSI_MAX_BACKOFF = ANALYTICS_BACKOFF_MS[ANALYTICS_BACKOFF_MS.length - 1];
