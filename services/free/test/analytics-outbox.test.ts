import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  ANALYTICS_ALARM_MS,
  ANALYTICS_BACKOFF_MS,
  ANALYTICS_CHECK_SOURCES,
  ANALYTICS_KEEP_AFTER_ACK_MS,
  ANALYTICS_OUTBOX_SCHEMA,
  ANALYTICS_R2_KEEP_DAYS,
  ANALYTICS_UUID_NAMESPACE,
  analyticsEnqueue,
  analyticsOutboxDrain,
  checkDayOf,
  checkDays,
  gunzipText,
  gzipText,
  ndjsonLines,
  outboxR2BatchName,
  outboxR2Key,
  outboxR2Record,
  posthogEventFor,
  posthogSourceQuery,
  r2RecordProps,
  readR2SideForCheck,
  runAnalyticsOutboxCheck,
  seedAnalyticsR2Objects,
  sourceOfEvent,
  sqlOutboxStore,
  utcDayOf,
  uuidv5,
  yesterdayUtc,
  type AnalyticsR2Record,
  type CheckRange,
  type SqlLike,
} from "../src/analytics-outbox.js";
import { funnelR2Record } from "../src/funnel-r2.js";
import { fakeBucket, type FakeBucket } from "./r2-fake.js";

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

interface PostHogCall {
  url: string;
  body: { api_key: string; sent_at?: string; batch: Array<{ event: string; uuid: string; distinct_id: string; timestamp: string; properties: Record<string, unknown>; historical_migration?: boolean }> };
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

/** Every NDJSON.gz record in the bucket, in key order. */
async function readR2Records(bucket: FakeBucket): Promise<AnalyticsR2Record[]> {
  const out: AnalyticsR2Record[] = [];
  for (const key of [...bucket.objects.keys()].sort()) {
    const text = await gunzipText(bucket.objects.get(key)!);
    for (const line of text.split("\n")) if (line) out.push(JSON.parse(line) as AnalyticsR2Record);
  }
  return out;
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

  it("accepts the schema sources with their record shapes (req, stripe, day, fraud, account)", () => {
    const { sql } = sqlite();
    const ids = [
      analyticsEnqueue(sql, { source: "req", recordId: "501", event: "request", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "stripe", recordId: "evt_1:stripe_invoice_paid", event: "stripe_invoice_paid", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "day", recordId: "acct_a:2027-01-01", event: "usage_day", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "fraud", recordId: "chg_9", event: "fraud_level_changed", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
      analyticsEnqueue(sql, { source: "account", recordId: "42", event: "block_changed", distinctId: "acct_a", tsMs: 1, props: {} }).uuid,
    ];
    assert.equal(new Set(ids).size, 5);
    assert.equal(ids[2], uuidv5("day:acct_a:2027-01-01"));
    assert.equal(ids[4], uuidv5("account:42"));
    assert.equal(sourceOfEvent("block_changed"), "account");
  });
});

describe("R2 archive format (ENG-1259)", () => {
  it("keeps the archive forever and checks all six sources", () => {
    assert.equal(ANALYTICS_R2_KEEP_DAYS, Number.POSITIVE_INFINITY);
    assert.deepEqual([...ANALYTICS_CHECK_SOURCES], ["req", "stripe", "day", "fraud", "account", "funnel"]);
  });

  it("utcDayOf is the UTC calendar day", () => {
    assert.equal(utcDayOf(Date.UTC(2027, 0, 1, 23, 59, 59)), "2027-01-01");
    assert.equal(utcDayOf(Date.UTC(2027, 0, 2, 0, 0, 0)), "2027-01-02");
  });

  it("r2RecordProps drops every $ key and keeps the rest verbatim", () => {
    assert.deepEqual(r2RecordProps(JSON.stringify({ $lib: "dl-analytics-outbox", $geoip_disable: true, $sent_at: "x", $ip: "1.2.3.4", model: "m", historical_migration: true })), { model: "m", historical_migration: true });
    assert.deepEqual(r2RecordProps("not json"), {});
    assert.deepEqual(r2RecordProps("[1,2]"), {});
    assert.deepEqual(r2RecordProps("null"), {});
    assert.deepEqual(r2RecordProps("42"), {});
  });

  it("outboxR2Record has the exact field order and never PostHog-only fields", () => {
    const rec = outboxR2Record({ uuid: "u1", event: "request", source: "req", distinct_id: "acct_a", ts_ms: 123, props: JSON.stringify({ $lib: "dl-analytics-outbox", model: "m" }) });
    assert.deepEqual(Object.keys(rec), ["uuid", "event", "source", "distinct_id", "ts_ms", "props"]);
    assert.deepEqual(rec, { uuid: "u1", event: "request", source: "req", distinct_id: "acct_a", ts_ms: 123, props: { model: "m" } });
  });

  it("outboxR2BatchName is deterministic over sorted uuids; outboxR2Key is the archive path", () => {
    const a = outboxR2BatchName([{ uuid: "b" }, { uuid: "a" }]);
    const b = outboxR2BatchName([{ uuid: "a" }, { uuid: "b" }]);
    assert.equal(a, b);
    assert.equal(a, uuidv5("r2-batch:a:b"));
    assert.equal(outboxR2Key("2027-01-01", "req", a), `events/dt=2027-01-01/source=req/${a}.ndjson.gz`);
  });

  it("ndjsonLines is one JSON object per line with a trailing newline; empty is empty", () => {
    assert.equal(ndjsonLines([]), "");
    const rec: AnalyticsR2Record = { uuid: "u", event: "request", source: "req", distinct_id: "acct_a", ts_ms: 1, props: {} };
    assert.equal(ndjsonLines([rec, rec]), `${JSON.stringify(rec)}\n${JSON.stringify(rec)}\n`);
  });

  it("gzipText/gunzipText round-trip UTF-8", async () => {
    const text = "héllo\nworld\n";
    const bytes = await gzipText(text);
    assert.ok(bytes instanceof Uint8Array);
    assert.equal(await gunzipText(bytes), text);
    assert.equal(await gunzipText(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), text);
  });
});

describe("analyticsOutboxDrain", () => {
  it("sends due rows to PostHog /batch with the uuid and event time, writes NDJSON.gz to R2, then acks", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const ts1 = 1_767_225_600_000;
    const ts2 = 1_767_225_660_000;
    const r1 = analyticsEnqueue(sql, { ...CTX, recordId: "1", tsMs: ts1, props: { $lib: "dl-analytics-outbox", $geoip_disable: true, $sent_at: "x", $ip: "1.2.3.4", model: "m" } });
    const r2 = analyticsEnqueue(sql, { ...CTX, recordId: "2", tsMs: ts2, props: { tokens_counted: 7 } });

    let now = 1_767_226_000_000;
    const result = await analyticsOutboxDrain({ store, token: "phc_test", bucket, fetch: ph.fetch, now: () => now });
    assert.deepEqual(result, { sent: 2, r2: 2, deleted: 0, failed: false });
    assert.equal(ph.calls.length, 1);
    assert.equal(ph.calls[0]!.url, "https://us.i.posthog.com/batch/");
    assert.equal(ph.calls[0]!.body.api_key, "phc_test");
    assert.equal(Object.prototype.hasOwnProperty.call(ph.calls[0]!.body, "sent_at"), false, "no batch-level sent_at: PostHog keeps event timestamps as sent (ENG-1288)");
    assert.equal(ph.calls[0]!.body.sent_at, undefined);
    assert.equal(ph.calls[0]!.body.batch.length, 2);
    assert.equal(ph.calls[0]!.body.batch[0]!.uuid, uuidv5("req:1"));
    assert.equal(ph.calls[0]!.body.batch[0]!.timestamp, new Date(ts1).toISOString(), "event time, not send time");
    assert.equal(ph.calls[0]!.body.batch[1]!.timestamp, new Date(ts2).toISOString(), "event time, not send time");
    assert.equal(ph.calls[0]!.body.batch[0]!.distinct_id, "acct_abc");
    assert.equal(ph.calls[0]!.body.batch[0]!.properties.$lib, "dl-analytics-outbox");
    assert.equal(ph.calls[0]!.body.batch[0]!.historical_migration, undefined, "live rows carry no historical_migration");

    // R2: one NDJSON.gz object under events/dt=<day>/source=req/<batch>.ndjson.gz.
    assert.equal(bucket.objects.size, 1);
    const expectedKey = outboxR2Key(utcDayOf(ts1), "req", outboxR2BatchName([{ uuid: r1.uuid }, { uuid: r2.uuid }]));
    assert.deepEqual([...bucket.objects.keys()], [expectedKey]);
    const records = await readR2Records(bucket);
    assert.equal(records.length, 2);
    for (const rec of records) assert.deepEqual(Object.keys(rec), ["uuid", "event", "source", "distinct_id", "ts_ms", "props"]);
    assert.deepEqual(records.map((r) => r.uuid).sort(), [r1.uuid, r2.uuid].sort());
    const first = records.find((r) => r.uuid === r1.uuid)!;
    assert.deepEqual(first.props, { model: "m" }, "no $lib/$geoip_disable/$sent_at/$ip in the archive");
    assert.equal(first.event, "request");
    assert.equal(first.source, "req");
    assert.equal(first.distinct_id, "acct_abc");
    assert.equal(first.ts_ms, ts1);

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
      const nextDue = sql.exec<{ due: number | null }>("SELECT MIN(next_try_ms) AS due FROM analytics_outbox WHERE acked_ms IS NULL").toArray()[0]!.due ?? now + ANALYTICS_ALARM_MS;
      nextAlarm = Math.max(now + ANALYTICS_ALARM_MS, nextDue);
      oks++;
    }
    assert.equal(i, 20, "all 20 events arrived during the outage");
    assert.ok(oks >= 10, "the alarm kept firing and failing during the outage");
    assert.equal(ph.calls.filter((c) => c.body.batch.length > 0).length, oks, "every firing was a failed batch");
    ph.setMode("ok");
    let sent = 0;
    let at = Math.max(now, sql.exec<{ due: number }>("SELECT MIN(next_try_ms) AS due FROM analytics_outbox WHERE acked_ms IS NULL").toArray()[0]!.due);
    for (let firing = 0; firing < 120 && store.hasPending(); firing++) {
      const res = await analyticsOutboxDrain({ store, token: "phc_test", bucket, fetch: ph.fetch, now: () => at, limit: 5 });
      sent += res.sent;
      at += ANALYTICS_ALARM_MS;
    }
    assert.equal(sent, 20, "all 20 events delivered after the outage");
    assert.equal(store.hasUnacked(), false);
    assert.equal(store.hasPending(), false);
    assert.equal(ph.accepted.size, 20);
    for (const id of uuids) assert.ok(ph.accepted.has(id), "event kept its deterministic uuid across retries");
    const sum = [...ph.accepted.values()].reduce((acc, ev) => acc + Number((ev.properties as { tokens_counted?: number }).tokens_counted ?? 0), 0);
    assert.equal(sum, 190);
    // Ledger windows by event time (ts_ms): all 20 rows fall in the window.
    const ledger = store.ledger(at - 86_400_000, at + 1).find((g) => g.source === "req")!;
    assert.equal(ledger.count, 20);
    assert.equal(ledger.sums.tokens_counted, 190);
    // R2 holds each event once, read back by gunzipping the archive objects.
    const r2Count = new Map<string, number>();
    for (const rec of await readR2Records(bucket)) r2Count.set(rec.uuid, (r2Count.get(rec.uuid) ?? 0) + 1);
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

  it("backs off the whole batch on PostHog failure: next_try_ms = now + backoff, attempts up, no ack, no R2", async () => {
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
    assert.equal(store.due(200, now + ANALYTICS_BACKOFF_MS[0]! - 1).length, 0);
    assert.equal(store.due(200, now + ANALYTICS_BACKOFF_MS[0]!).length, 1);
  });

  it("R2 is required: without the binding PostHog gets the batch but the row is not acked", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "r2-missing" });
    const now = 1_767_226_000_000;
    const res = await analyticsOutboxDrain({ store, token: "t", bucket: undefined, fetch: ph.fetch, now: () => now });
    assert.deepEqual(res, { sent: 0, r2: 0, deleted: 0, failed: true, backoffMs: ANALYTICS_BACKOFF_MS[0] });
    assert.equal(ph.calls.length, 1, "delivered to PostHog");
    assert.equal(ph.accepted.size, 1);
    const row = sql.exec<{ acked_ms: number | null; r2_ms: number | null; attempts: number; next_try_ms: number; last_error: string }>("SELECT acked_ms, r2_ms, attempts, next_try_ms, last_error FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.acked_ms, null, "no ack without R2");
    assert.equal(row.r2_ms, null);
    assert.equal(row.attempts, 1);
    assert.equal(row.next_try_ms, now + ANALYTICS_BACKOFF_MS[0]!);
    assert.match(row.last_error, /r2/);
  });

  it("R2 failPut: PostHog accepted, no ack, backoff; retry writes R2 and acks with PostHog deduped", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    bucket.failPut = true;
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "77" });
    const now = 1_767_226_000_000;
    const res = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now });
    assert.deepEqual(res, { sent: 0, r2: 0, deleted: 0, failed: true, backoffMs: ANALYTICS_BACKOFF_MS[0] });
    assert.equal(ph.calls.length, 1);
    assert.equal(ph.accepted.size, 1);
    let row = sql.exec<{ acked_ms: number | null; r2_ms: number | null; attempts: number; next_try_ms: number; last_error: string }>("SELECT acked_ms, r2_ms, attempts, next_try_ms, last_error FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.acked_ms, null);
    assert.equal(row.r2_ms, null);
    assert.equal(row.attempts, 1);
    assert.equal(row.next_try_ms, now + ANALYTICS_BACKOFF_MS[0]!);
    assert.match(row.last_error, /r2/);
    assert.equal(store.due(200, now + ANALYTICS_BACKOFF_MS[0]! - 1).length, 0, "not due before backoff");
    bucket.failPut = false;
    const retryAt = now + ANALYTICS_BACKOFF_MS[0]!;
    const retry = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => retryAt });
    assert.deepEqual(retry, { sent: 1, r2: 1, deleted: 0, failed: false });
    row = sql.exec<{ acked_ms: number | null; r2_ms: number | null; attempts: number; next_try_ms: number; last_error: string }>("SELECT acked_ms, r2_ms, attempts, next_try_ms, last_error FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.acked_ms, retryAt);
    assert.equal(row.r2_ms, retryAt);
    assert.equal(ph.calls.length, 2, "the batch was retried to PostHog");
    assert.equal(ph.accepted.size, 1, "PostHog dedupes by uuid: exactly one event");
    assert.equal((await readR2Records(bucket)).length, 1);
  });

  it("deterministic key: an ambiguous R2 write retries onto the same object with no duplicate lines", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    bucket.throwAfterPut = 1;
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "amb-1" });
    analyticsEnqueue(sql, { ...CTX, recordId: "amb-2" });
    const now = 1_767_226_000_000;
    const first = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now });
    assert.equal(first.failed, true);
    assert.equal(first.sent, 0);
    assert.equal(bucket.objects.size, 1, "the object landed before the throw");
    assert.equal(bucket.putCount, 1);
    const key = [...bucket.objects.keys()][0]!;
    const row = sql.exec<{ acked_ms: number | null }>("SELECT acked_ms FROM analytics_outbox LIMIT 1").toArray()[0]!;
    assert.equal(row.acked_ms, null, "no ack on an ambiguous write");
    const retryAt = now + ANALYTICS_BACKOFF_MS[0]!;
    const second = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => retryAt });
    assert.deepEqual(second, { sent: 2, r2: 2, deleted: 0, failed: false });
    assert.equal(bucket.objects.size, 1, "same key overwritten");
    assert.deepEqual([...bucket.objects.keys()], [key]);
    assert.equal(bucket.putCount, 2);
    const records = await readR2Records(bucket);
    assert.equal(records.length, 2, "lines count equals rows once (no dupes)");
    assert.equal(new Set(records.map((r) => r.uuid)).size, 2);
  });

  it("splits the archive by (UTC day, source)", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const day1 = Date.UTC(2027, 0, 1, 12);
    const day2 = Date.UTC(2027, 0, 2, 12);
    analyticsEnqueue(sql, { source: "req", recordId: "d1-req", event: "request", distinctId: "acct_a", tsMs: day1, props: { tokens_counted: 1 } });
    analyticsEnqueue(sql, { source: "req", recordId: "d2-req", event: "request", distinctId: "acct_a", tsMs: day2, props: { tokens_counted: 2 } });
    analyticsEnqueue(sql, { source: "stripe", recordId: "d1-stripe", event: "stripe_invoice_paid", distinctId: "acct_a", tsMs: day1, props: { amount_cents: 700 } });
    analyticsEnqueue(sql, { source: "stripe", recordId: "d2-stripe", event: "stripe_invoice_paid", distinctId: "acct_a", tsMs: day2, props: { amount_cents: 800 } });
    const now = Date.UTC(2027, 0, 3, 0);
    const res = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now });
    assert.deepEqual(res, { sent: 4, r2: 4, deleted: 0, failed: false });
    assert.equal(bucket.objects.size, 4);
    const keys = [...bucket.objects.keys()].sort();
    for (const dt of ["2027-01-01", "2027-01-02"]) {
      for (const source of ["req", "stripe"]) {
        assert.ok(keys.some((k) => k.startsWith(`events/dt=${dt}/source=${source}/`) && k.endsWith(".ndjson.gz")), `object for ${dt} ${source}`);
      }
    }
    for (const [key, bytes] of bucket.objects) {
      const text = await gunzipText(bytes);
      const records = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as AnalyticsR2Record);
      assert.equal(records.length, 1, "each file has only its rows");
      const dt = key.includes("dt=2027-01-01") ? "2027-01-01" : "2027-01-02";
      const source = key.includes("source=req") ? "req" : "stripe";
      assert.equal(records[0]!.source, source);
      assert.equal(utcDayOf(records[0]!.ts_ms), dt);
    }
    const rows = sql.exec<{ acked_ms: number | null; r2_ms: number | null }>("SELECT acked_ms, r2_ms FROM analytics_outbox").toArray();
    assert.ok(rows.every((r) => r.acked_ms === now && r.r2_ms === now));
  });

  it("r2Pending pass copies a legacy acked row without re-sending it to PostHog; ackedBefore never prunes it", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const ts = Date.UTC(2027, 0, 1, 12);
    const ackedAt = ts + 1000;
    const uuid = uuidv5("stripe:legacy");
    sql.exec(
      "INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms, acked_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      uuid,
      "stripe",
      "stripe_invoice_paid",
      "acct_a",
      ts,
      JSON.stringify({ amount_cents: 700 }),
      ts,
      ackedAt,
    );
    assert.equal(store.hasPending(), true, "acked but r2_ms NULL is pending");
    assert.equal(store.hasUnacked(), false);
    assert.equal(store.ackedBefore(ackedAt + 1, 500).length, 0, "never prune a row whose R2 copy is missing");
    const now = ts + 5000;
    const res = await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => now });
    assert.deepEqual(res, { sent: 0, r2: 1, deleted: 0, failed: false });
    assert.equal(ph.calls.length, 0, "never re-sent to PostHog");
    assert.equal(bucket.objects.size, 1);
    const key = [...bucket.objects.keys()][0]!;
    assert.ok(key.startsWith("events/dt=2027-01-01/source=stripe/") && key.endsWith(".ndjson.gz"));
    const records = await readR2Records(bucket);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0], { uuid, event: "stripe_invoice_paid", source: "stripe", distinct_id: "acct_a", ts_ms: ts, props: { amount_cents: 700 } });
    const row = sql.exec<{ r2_ms: number | null }>("SELECT r2_ms FROM analytics_outbox").toArray()[0]!;
    assert.equal(row.r2_ms, now);
    assert.equal(store.hasPending(), false);
    assert.equal(store.ackedBefore(ackedAt + 1, 500).length, 1, "prunable once R2 has it");
  });

  it("keeps rows 14 days after ack, then deletes them", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    analyticsEnqueue(sql, { ...CTX, recordId: "5" });
    const ackedAt = 1_767_226_000_000;
    await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ackedAt });
    const keep = ANALYTICS_KEEP_AFTER_ACK_MS;
    assert.equal(store.ackedBefore(ackedAt + keep - 1 - keep, 500).length, 0, "kept one millisecond before 14 days");
    assert.equal(store.ackedBefore(ackedAt + keep - keep, 500).length, 1, "due at exactly 14 days");
    const early = await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ackedAt + keep - 1000 });
    assert.equal(early.deleted, 0);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n, 1);
    const due = await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ackedAt + keep + 30_000 });
    assert.equal(due.deleted, 1);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").toArray()[0]!.n, 0);
  });

  it("ledger windows by event time (ts_ms), not ack time", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    const day1 = Date.UTC(2027, 0, 1, 12);
    const day2 = Date.UTC(2027, 0, 2, 12);
    analyticsEnqueue(sql, { ...CTX, recordId: "ts-window", tsMs: day1 });
    await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => day2 });
    const day1Ledger = store.ledger(Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 2)).find((g) => g.source === "req");
    assert.equal(day1Ledger?.count, 1, "event time day X includes it");
    const day2Ledger = store.ledger(Date.UTC(2027, 0, 2), Date.UTC(2027, 0, 3)).find((g) => g.source === "req");
    assert.equal(day2Ledger, undefined, "ack time day Y does not");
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
      const sumFields = new Set(["tokens_counted", "cost_billed_nano"]);
      for (const e of events) for (const [k, v] of Object.entries(e.properties as Record<string, unknown>)) if (typeof v === "number" && sumFields.has(k)) sums[k] = (sums[k] ?? 0) + v;
      return { count: events.length, sums };
    };
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(sql, range), range, post });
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
    const posthog = async (source: string, _range: CheckRange): Promise<{ count: number; sums: Record<string, number> } | null> => (source === "req" ? { count: 1, sums: { tokens_counted: 10 } } : { count: 0, sums: {} });
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(sql, range), range, post: async (t: string) => (posts.push(t), true) });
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
    const res = await runAnalyticsOutboxCheck({ store, r2Side: () => readR2SideForCheck(sql, range), posthog: null, range, post: async (t: string) => (posts.push(t), true) });
    assert.equal(res.posted, true);
    assert.match(posts[0]!, /PostHog not checked/);
  });

  it("R2 not checked: agrees on ledger vs PostHog with no post; a mismatch says R2 not checked", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    const now = 1_767_226_000_000;
    analyticsEnqueue(sql, { source: "req", recordId: "nc1", event: "request", distinctId: "acct_a", tsMs: now - 3600_000, props: { tokens_counted: 1 } });
    await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => now - 1000 });
    const range = { fromMs: now - 86_400_000, toMs: now + 86_400_000, fromIso: new Date(now - 86_400_000).toISOString(), toIso: new Date(now + 86_400_000).toISOString() };
    const posts: string[] = [];
    const agree = async (source: string): Promise<{ count: number; sums: Record<string, number> }> => (source === "req" ? { count: 1, sums: { tokens_counted: 1 } } : { count: 0, sums: {} });
    const ok = await runAnalyticsOutboxCheck({ store, posthog: agree, r2Side: undefined, range, post: async (t: string) => (posts.push(t), true) });
    assert.equal(ok.posted, false);
    assert.equal(posts.length, 0);
    const differ = async (source: string): Promise<{ count: number; sums: Record<string, number> }> => (source === "req" ? { count: 0, sums: {} } : { count: 0, sums: {} });
    const bad = await runAnalyticsOutboxCheck({ store, posthog: differ, r2Side: undefined, range, post: async (t: string) => (posts.push(t), true) });
    assert.equal(bad.posted, true);
    assert.match(posts[0]!, /R2 not checked/);
  });

  it("compares the funnel source: funnelLedger + PostHog funnel_% + R2 funnel records agree", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const now = Date.UTC(2027, 0, 2, 0, 12);
    const range = { fromMs: Date.UTC(2027, 0, 1), toMs: Date.UTC(2027, 0, 2), fromIso: "2027-01-01T00:00:00.000Z", toIso: "2027-01-02T00:00:00.000Z" };
    const rows = [
      { id: "f1", at: Date.UTC(2027, 0, 1, 10), event: "web_visit", account: null, install: null, visitor: "visitor_0001", props: { path: "/" } },
      { id: "f2", at: Date.UTC(2027, 0, 1, 11), event: "account_created", account: 42, install: null, visitor: "visitor_0001", props: { via: "github" } },
    ];
    const records = rows.map((row) => funnelR2Record(row)!);
    await bucket.put(`events/dt=2027-01-01/source=funnel/1-2.ndjson.gz`, await gzipText(ndjsonLines(records)), { httpMetadata: { contentType: "application/gzip" } });
    sql.exec("INSERT INTO analytics_r2_objects (key, day, source, count, sums) VALUES (?, ?, ?, ?, ?)", "k", "2027-01-01", "funnel", 2, "{}");
    const posts: string[] = [];
    const posthog = async (source: string): Promise<{ count: number; sums: Record<string, number> }> => (source === "funnel" ? { count: 2, sums: {} } : { count: 0, sums: {} });
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(sql, range), range, post: async (t: string) => (posts.push(t), true), funnelLedger: { count: 2, sums: {} } });
    assert.equal(res.posted, false);
    assert.deepEqual(posts, []);
    assert.equal(res.checks.funnel!.ledger.count, 2);
    assert.equal(res.checks.funnel!.posthog.count, 2);
    assert.equal(res.checks.funnel!.r2?.count, 2);
    void now;
  });

  it("posts a funnel mismatch with the per-source line", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const range = { fromMs: Date.UTC(2027, 0, 1), toMs: Date.UTC(2027, 0, 2), fromIso: "2027-01-01T00:00:00.000Z", toIso: "2027-01-02T00:00:00.000Z" };
    const rows = [
      { id: "f1", at: Date.UTC(2027, 0, 1, 10), event: "web_visit", account: null, install: null, visitor: "visitor_0001", props: { path: "/" } },
      { id: "f2", at: Date.UTC(2027, 0, 1, 11), event: "account_created", account: 42, install: null, visitor: "visitor_0001", props: { via: "github" } },
    ];
    await bucket.put(`events/dt=2027-01-01/source=funnel/1-2.ndjson.gz`, await gzipText(ndjsonLines(rows.map((row) => funnelR2Record(row)!))), { httpMetadata: { contentType: "application/gzip" } });
    sql.exec("INSERT INTO analytics_r2_objects (key, day, source, count, sums) VALUES (?, ?, ?, ?, ?)", "k", "2027-01-01", "funnel", 2, "{}");
    const posts: string[] = [];
    const posthog = async (source: string): Promise<{ count: number; sums: Record<string, number> }> => (source === "funnel" ? { count: 1, sums: {} } : { count: 0, sums: {} });
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(sql, range), range, post: async (t: string) => (posts.push(t), true), funnelLedger: { count: 2, sums: {} } });
    assert.equal(res.posted, true);
    assert.match(posts[0]!, /- funnel: ledger 2, PostHog 1, R2 2/);
  });

  it("the PostHog query is per source; funnel uses funnel_% without the outbox $lib filter", async () => {
    const calls: string[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      calls.push(String(init.body));
      return new Response(JSON.stringify({ results: [[3, 30]] }), { status: 200 });
    }) as never;
    const runner = posthogSourceQuery({ POSTHOG_API_KEY: "phx_test_dummy", POSTHOG_PROJECT_ID: "857154" }, fetch)!;
    const range = yesterdayUtc(1_767_226_000_000);
    const req = await runner("req", range);
    assert.equal(req?.count, 3);
    assert.equal(req?.sums.tokens_in_fresh, 30);
    assert.match(calls[0]!, /properties\.\$lib = 'dl-analytics-outbox'/);
    assert.match(calls[0]!, /event = 'request'/);
    await runner("stripe", range);
    assert.match(calls[1]!, /event LIKE 'stripe_%'/);
    assert.match(calls[1]!, /properties\.\$lib = 'dl-analytics-outbox'/);
    assert.match(calls[0]!, /timestamp >= '.*' AND timestamp < '.*'/);
    await runner("day", range);
    assert.match(calls[2]!, /event = 'usage_day'/);
    assert.match(calls[2]!, /properties\.\$lib = 'dl-analytics-outbox'/);
    assert.match(calls[2]!, /toString\(properties\.date\) >=/);
    assert.match(calls[2]!, /timestamp >=/);
    assert.doesNotMatch(calls[2]!, /timestamp < '${range.toIso}'/);
    await runner("fraud", range);
    assert.match(calls[3]!, /event = 'fraud_level_changed'/);
    assert.match(calls[3]!, /properties\.\$lib = 'dl-analytics-outbox'/);
    await runner("account", range);
    assert.match(calls[4]!, /event = 'block_changed'/);
    assert.match(calls[4]!, /properties\.\$lib = 'dl-analytics-outbox'/);
    await runner("funnel", range);
    assert.match(calls[5]!, /event LIKE 'funnel_%'/);
    assert.doesNotMatch(calls[5]!, /\$lib/);
    assert.equal(posthogSourceQuery({ POSTHOG_API_KEY: undefined, POSTHOG_PROJECT_ID: "857154" }, fetch), null);
    assert.equal(posthogSourceQuery({ POSTHOG_API_KEY: "k", POSTHOG_PROJECT_ID: undefined }, fetch), null);
  });

  it("checkDays covers the UTC days of the range and checkDayOf buckets day rows by props.date", () => {
    assert.deepEqual(checkDays({ fromMs: Date.UTC(2027, 0, 1), toMs: Date.UTC(2027, 0, 2), fromIso: "", toIso: "" }), { from: "2027-01-01", to: "2027-01-02" });
    assert.deepEqual(checkDays({ fromMs: Date.UTC(2027, 0, 1, 12), toMs: Date.UTC(2027, 0, 3, 12), fromIso: "", toIso: "" }), { from: "2027-01-01", to: "2027-01-04" });
    assert.equal(checkDayOf("day", Date.UTC(2027, 0, 2), { date: "2027-01-01" }), "2027-01-01");
    assert.equal(checkDayOf("day", Date.UTC(2027, 0, 2), { date: "not-a-day" }), "2027-01-02");
    assert.equal(checkDayOf("day", Date.UTC(2027, 0, 2), {}), "2027-01-02");
    assert.equal(checkDayOf("req", Date.UTC(2027, 0, 2), { date: "2027-01-01" }), "2027-01-02");
  });

  it("ledger sums only numeric CHECK_SUM_FIELDS props in SQL, and a 2,000-row day does not throw", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const ph = posthogFake();
    const ts = Date.UTC(2027, 0, 1, 12);
    analyticsEnqueue(sql, { source: "req", recordId: "sums-1", event: "request", distinctId: "acct_a", tsMs: ts, props: { tokens_counted: 5, tokens_in_fresh: "7", cost_list_nano: 1.5, model: "m" } });
    await analyticsOutboxDrain({ store, token: "t", bucket: fakeBucket(), fetch: ph.fetch, now: () => ts + 1000 });
    const g = store.ledger(Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 2)).find((x) => x.source === "req")!;
    assert.equal(g.count, 1);
    assert.equal(g.sums.tokens_counted, 5);
    assert.equal(g.sums.tokens_in_fresh, 0);
    assert.equal(g.sums.cost_list_nano, 1.5);
    assert.equal(g.sums.model, undefined);
    const { sql: sql2 } = sqlite();
    const store2 = sqlOutboxStore(sql2);
    const ph2 = posthogFake();
    for (let i = 0; i < 2000; i++) analyticsEnqueue(sql2, { source: "req", recordId: `bulk-${i}`, event: "request", distinctId: "acct_a", tsMs: ts, props: { tokens_counted: 2, cost_billed_nano: 1 } });
    await analyticsOutboxDrain({ store: store2, token: "t", bucket: fakeBucket(), fetch: ph2.fetch, now: () => ts + 1000, limit: 5000 });
    const bulk = store2.ledger(Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 2)).find((x) => x.source === "req")!;
    assert.equal(bulk.count, 2000);
    assert.equal(bulk.sums.tokens_counted, 4000);
    assert.equal(bulk.sums.cost_billed_nano, 2000);
  });

  it("day source buckets by props.date, not ts_ms, on ledger, R2 rows and the check", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const ts = Date.UTC(2027, 0, 2, 0, 0, 0);
    analyticsEnqueue(sql, { source: "day", recordId: "acct_a:2027-01-01", event: "usage_day", distinctId: "acct_a", tsMs: ts, props: { date: "2027-01-01", tokens_counted: 7 } });
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => ts + 1000 });
    const jan2 = { fromMs: Date.UTC(2027, 0, 2), toMs: Date.UTC(2027, 0, 3), fromIso: "2027-01-02T00:00:00.000Z", toIso: "2027-01-03T00:00:00.000Z" };
    const jan1 = { fromMs: Date.UTC(2027, 0, 1), toMs: Date.UTC(2027, 0, 2), fromIso: "2027-01-01T00:00:00.000Z", toIso: "2027-01-02T00:00:00.000Z" };
    assert.equal(store.ledger(jan2.fromMs, jan2.toMs, checkDays(jan2)).find((g) => g.source === "day"), undefined);
    const jan1Ledger = store.ledger(jan1.fromMs, jan1.toMs, checkDays(jan1)).find((g) => g.source === "day")!;
    assert.equal(jan1Ledger.count, 1);
    assert.equal(jan1Ledger.sums.tokens_counted, 7);
    const r2Rows = sql.exec<{ key: string; day: string; source: string; count: number; sums: string }>("SELECT key, day, source, count, sums FROM analytics_r2_objects").toArray();
    assert.equal(r2Rows.length, 1);
    assert.equal(r2Rows[0]!.day, "2027-01-01");
    assert.equal(r2Rows[0]!.source, "day");
    assert.equal(r2Rows[0]!.count, 1);
    assert.equal(JSON.parse(r2Rows[0]!.sums).tokens_counted, 7);
    const posts: string[] = [];
    const posthog = async (_source: string): Promise<{ count: number; sums: Record<string, number> }> => ({ count: 0, sums: {} });
    const res = await runAnalyticsOutboxCheck({ store, posthog, r2Side: () => readR2SideForCheck(sql, jan2), range: jan2, post: async (t: string) => (posts.push(t), true) });
    assert.equal(res.posted, false);
    assert.deepEqual(posts, []);
    assert.equal(res.checks.day!.ledger.count, 0);
    assert.equal(res.checks.day!.r2?.count, 0);
  });

  it("R2 running rows are idempotent per key and add a new row for a re-emitted row under a new key", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const ts = Date.UTC(2027, 0, 1, 12);
    analyticsEnqueue(sql, { source: "req", recordId: "idem-1", event: "request", distinctId: "acct_a", tsMs: ts, props: { tokens_counted: 3 } });
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => ts + 1000 });
    const rows1 = sql.exec<{ key: string; day: string; source: string; count: number }>("SELECT key, day, source, count FROM analytics_r2_objects").toArray();
    assert.equal(rows1.length, 1);
    const entry = { key: rows1[0]!.key, day: "2027-01-01", source: "req", count: 1, sums: { tokens_counted: 3 } };
    store.recordR2Objects([entry]);
    store.recordR2Objects([entry]);
    assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_r2_objects").toArray()[0]!.n, 1);
    analyticsEnqueue(sql, { source: "req", recordId: "idem-2", event: "request", distinctId: "acct_a", tsMs: ts, props: { tokens_counted: 4 } });
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => ts + 2000 });
    const rows2 = sql.exec<{ key: string; day: string; source: string; count: number }>("SELECT key, day, source, count FROM analytics_r2_objects ORDER BY key").toArray();
    assert.equal(rows2.length, 2);
    const r2 = await readR2SideForCheck(sql, { fromMs: Date.UTC(2027, 0, 1), toMs: Date.UTC(2027, 0, 2), fromIso: "2027-01-01T00:00:00.000Z", toIso: "2027-01-02T00:00:00.000Z" });
    assert.equal(r2!.req!.count, 2);
    assert.equal(r2!.req!.sums.tokens_counted, 7);
  });

  it("seedAnalyticsR2Objects seeds legacy acked+r2 rows once, bucketing day rows by props.date", async () => {
    const { sql } = sqlite();
    const store = sqlOutboxStore(sql);
    const bucket = fakeBucket();
    const ph = posthogFake();
    const ts = Date.UTC(2027, 0, 2, 12);
    analyticsEnqueue(sql, { source: "req", recordId: "seed-1", event: "request", distinctId: "acct_a", tsMs: ts, props: { tokens_counted: 4 } });
    analyticsEnqueue(sql, { source: "req", recordId: "seed-2", event: "request", distinctId: "acct_a", tsMs: ts + 1000, props: { tokens_counted: 6 } });
    await analyticsOutboxDrain({ store, token: "t", bucket, fetch: ph.fetch, now: () => ts + 2000 });
    // Simulate rows copied to R2 before analytics_r2_objects existed: the drain wrote the table,
    // so clear it and let the seed rebuild the running rows from the outbox.
    sql.exec("DELETE FROM analytics_r2_objects");
    sql.exec(
      "INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms, acked_ms, r2_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "legacy-day", "day", "usage_day", "acct_a", Date.UTC(2027, 0, 2), JSON.stringify({ date: "2027-01-01", tokens_real: 9, cost_list_nano: 5 }), ts, ts, ts,
    );
    sql.exec(
      "INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms, acked_ms, r2_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "legacy-no-r2", "req", "request", "acct_a", ts, JSON.stringify({ tokens_counted: 100 }), ts, ts, null,
    );
    seedAnalyticsR2Objects(sql);
    const rows = sql.exec<{ key: string; day: string; source: string; count: number; sums: string }>("SELECT key, day, source, count, sums FROM analytics_r2_objects ORDER BY day, source, key").toArray();
    const dayRow = rows.find((r) => r.day === "2027-01-01" && r.source === "day")!;
    assert.equal(dayRow.count, 1);
    assert.equal(JSON.parse(dayRow.sums).tokens_real, 9);
    assert.equal(JSON.parse(dayRow.sums).cost_list_nano, 5);
    const reqRow = rows.find((r) => r.day === "2027-01-02" && r.source === "req")!;
    assert.equal(reqRow.count, 2);
    assert.equal(JSON.parse(reqRow.sums).tokens_counted, 10);
    assert.equal(rows.some((r) => r.key === "legacy:2027-01-02:req" && r.count === 3), false, "r2_ms NULL row excluded");
    const before = JSON.stringify(rows);
    seedAnalyticsR2Objects(sql);
    const after = sql.exec<{ key: string; day: string; source: string; count: number; sums: string }>("SELECT key, day, source, count, sums FROM analytics_r2_objects ORDER BY day, source, key").toArray();
    assert.equal(JSON.stringify(after), before, "seed twice keeps the same rows (no double count)");
    const r2 = await readR2SideForCheck(sql, { fromMs: Date.UTC(2027, 0, 1), toMs: Date.UTC(2027, 0, 3), fromIso: "2027-01-01T00:00:00.000Z", toIso: "2027-01-03T00:00:00.000Z" });
    assert.equal(r2!.day!.count, 1);
    assert.equal(r2!.day!.sums.tokens_real, 9);
    assert.equal(r2!.day!.sums.cost_list_nano, 5);
    assert.equal(r2!.req!.count, 2);
    assert.equal(r2!.req!.sums.tokens_counted, 10);
  });

  it("yesterdayUtc is the whole UTC day before now", () => {
    const r = yesterdayUtc(Date.UTC(2027, 0, 2, 1, 10));
    assert.equal(r.fromIso, "2027-01-01T00:00:00.000Z");
    assert.equal(r.toIso, "2027-01-02T00:00:00.000Z");
  });
});

/** Longest backoff in the table, for jumps in the outage test. */
const ANSI_MAX_BACKOFF = ANALYTICS_BACKOFF_MS[ANALYTICS_BACKOFF_MS.length - 1];
void ANSI_MAX_BACKOFF;
