import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ANALYTICS_BACKOFF_MS, ANALYTICS_KEEP_AFTER_ACK_MS, ANALYTICS_OUTBOX_SCHEMA, sqlOutboxStore, type AnalyticsBucket, type SqlLike } from "../src/analytics-outbox.js";
import { analyticsOutboxRun, type OutboxRunDeps } from "../src/analytics-outbox-run.js";

/** Real store queries against an in-memory DB; all external I/O is fake. */
function world(t: TestContext, count: number) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql: SqlLike = {
    exec<T>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as T[];
      return {
        toArray: () => rows,
        one: () => { assert.equal(rows.length, 1); return rows[0]!; },
        rowsRead: rows.length,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
  for (const statement of ANALYTICS_OUTBOX_SCHEMA) sql.exec(statement);
  let at = Date.UTC(2027, 0, 1);
  for (let i = 0; i < count; i++) {
    sql.exec("INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)", `00000000-0000-5000-8000-${String(i).padStart(12, "0")}`, "req", "request", "acct_test", at, "{}", at);
  }
  const store = sqlOutboxStore(sql);
  let passes = 0;
  const due = store.due.bind(store);
  store.due = (limit, time) => { passes++; return due(limit, time); };
  const calls: Array<Array<{ uuid: string }>> = [];
  let respond = (_batch: number): Response => new Response("{}", { status: 200 });
  const deps: OutboxRunDeps = {
    store, token: "phc_test", bucket: undefined, now: () => at,
    fetch: async (_url, init) => {
      calls.push((JSON.parse(String(init?.body)) as { batch: Array<{ uuid: string }> }).batch);
      return respond(calls.length);
    },
  };
  return {
    db, sql, store, deps, calls,
    passes: () => passes,
    now: () => at,
    advance: (ms: number) => { at += ms; },
    respond: (fn: typeof respond) => { respond = fn; },
  };
}

describe("analyticsOutboxRun bounded alarm drain", () => {
  it("drains more than 200 rows, aggregates results, and stops on the partial batch", async (t) => {
    const w = world(t, 450);
    const result = await analyticsOutboxRun(w.deps);
    assert.deepEqual(result, { sent: 450, r2: 0, deleted: 0, failed: false, batches: 3 });
    assert.deepEqual(w.calls.map((batch) => batch.length), [200, 200, 50]);
    assert.equal(w.passes(), 3);
    assert.equal(new Set(w.calls.flat().map((row) => row.uuid)).size, 450);
    assert.equal(w.store.hasUnacked(), false);
  });

  it("caps one run at ten batches and leaves the remaining rows for another alarm", async (t) => {
    const w = world(t, 2_050);
    const result = await analyticsOutboxRun(w.deps);
    assert.equal(result.batches, 10);
    assert.equal(result.sent, 2_000);
    assert.deepEqual(w.calls.map((batch) => batch.length), Array(10).fill(200));
    assert.equal(w.store.due(200, w.now()).length, 50);
    assert.equal((await analyticsOutboxRun(w.deps)).sent, 50);
    assert.equal(w.store.hasUnacked(), false);
  });

  it("honors smaller batch and batch-count bounds", async (t) => {
    const w = world(t, 20);
    const result = await analyticsOutboxRun({ ...w.deps, batchSize: 3, maxBatches: 2 });
    assert.equal(result.sent, 6);
    assert.equal(result.batches, 2);
    assert.deepEqual(w.calls.map((batch) => batch.length), [3, 3]);
  });

  it("stops immediately on failure, preserves earlier progress and the drain backoff", async (t) => {
    const w = world(t, 650);
    w.respond((batch) => new Response("rate limited", { status: batch === 2 ? 429 : 200 }));
    const result = await analyticsOutboxRun(w.deps);
    assert.deepEqual(result, { sent: 200, r2: 0, deleted: 0, failed: true, batches: 2, backoffMs: ANALYTICS_BACKOFF_MS[0] });
    assert.equal(w.calls.length, 2, "no later due batch is attempted after failure");
    const failed = w.sql.exec<{ attempts: number; next_try_ms: number; acked_ms: number | null; last_error: string }>("SELECT attempts, next_try_ms, acked_ms, last_error FROM analytics_outbox WHERE seq > 200 AND seq <= 400").toArray();
    assert.equal(failed.length, 200);
    assert.ok(failed.every((row) => row.attempts === 1 && row.next_try_ms === w.now() + 30_000 && row.acked_ms === null));
    assert.ok(failed.every((row) => row.last_error.includes("posthog 429")));
    assert.equal(w.store.due(1_000, w.now()).length, 250, "untouched later rows remain due");
  });

  it("does not retry before backoff and preserves exponential backoff on another run", async (t) => {
    const w = world(t, 200);
    w.respond(() => { throw new Error("fake transport failure"); });
    assert.equal((await analyticsOutboxRun(w.deps)).backoffMs, 30_000);
    assert.equal((await analyticsOutboxRun(w.deps)).sent, 0);
    assert.equal(w.calls.length, 1);
    w.advance(30_000);
    assert.equal((await analyticsOutboxRun(w.deps)).backoffMs, 60_000);
    assert.equal(w.calls.length, 2);
    assert.equal(w.store.due(200, w.now() + 59_999).length, 0);
    assert.equal(w.store.due(200, w.now() + 60_000).length, 200);
  });

  for (const count of [0, 200]) {
    it(`stops after one empty/deferred pass (${count} deferred rows)`, async (t) => {
      const w = world(t, count);
      w.sql.exec("UPDATE analytics_outbox SET next_try_ms = ?", w.now() + 30_000);
      const result = await analyticsOutboxRun(w.deps);
      assert.equal(result.batches, 1);
      assert.equal(result.sent, 0);
      assert.equal(w.passes(), 1);
      assert.equal(w.calls.length, 0);
      assert.equal(w.store.hasUnacked(), count > 0);
    });
  }

  it("stops on zero delivery progress even if pruning made progress", async (t) => {
    const w = world(t, 600);
    w.sql.exec("UPDATE analytics_outbox SET acked_ms = ?, r2_ms = ?", w.now() - ANALYTICS_KEEP_AFTER_ACK_MS - 1, w.now());
    const result = await analyticsOutboxRun(w.deps);
    assert.equal(result.sent, 0);
    assert.equal(result.deleted, 500);
    assert.equal(result.batches, 1);
    assert.equal(w.calls.length, 0);
    assert.equal(w.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox").one().n, 100);
  });

  for (const elapsed of [5_000, 6_000]) {
    it(`finishes the in-flight pass but starts none after ${elapsed}ms`, async (t) => {
      const w = world(t, 450);
      w.respond(() => { w.advance(elapsed); return new Response("{}"); });
      const result = await analyticsOutboxRun(w.deps);
      assert.equal(result.sent, 200);
      assert.equal(result.batches, 1);
      assert.equal(w.calls.length, 1);
      assert.equal(w.store.due(1_000, w.now()).length, 250);
    });
  }

  it("starts a batch just before the deadline and checks again before the next", async (t) => {
    const w = world(t, 650);
    w.respond((batch) => { w.advance(batch === 1 ? 4_999 : 1); return new Response("{}"); });
    assert.equal((await analyticsOutboxRun(w.deps)).sent, 400);
    assert.equal(w.calls.length, 2);
  });

  it("honors a lowered time budget", async (t) => {
    const w = world(t, 450);
    w.respond(() => { w.advance(10); return new Response("{}"); });
    assert.equal((await analyticsOutboxRun({ ...w.deps, maxDurationMs: 10 })).batches, 1);
  });

  for (const token of [undefined, ""]) {
    it(`does no work with ${token === undefined ? "an absent" : "an empty"} token`, async (t) => {
      const w = world(t, 450);
      const result = await analyticsOutboxRun({ ...w.deps, token, now: () => { throw new Error("clock must not be read"); } });
      assert.deepEqual(result, { sent: 0, r2: 0, deleted: 0, failed: false, batches: 0 });
      assert.equal(w.passes(), 0);
      assert.equal(w.calls.length, 0);
      assert.equal(w.store.due(1_000, w.now()).length, 450);
    });
  }

  for (const [name, cap] of [["batchSize", 200], ["maxBatches", 10], ["maxDurationMs", 5_000]] as const) {
    it(`rejects invalid ${name} bounds before any work`, async (t) => {
      const w = world(t, 1);
      for (const value of [0, -1, 1.5, NaN, Infinity, -Infinity, cap + 1]) {
        await assert.rejects(analyticsOutboxRun({ ...w.deps, [name]: value }), { name: "RangeError", message: new RegExp(name) });
      }
      assert.equal(w.passes(), 0);
      assert.equal(w.calls.length, 0);
    });
  }

  it("keeps R2 failures durable and leaves copy recovery to the existing single-pass drain", async (t) => {
    t.mock.method(console, "error", () => {});
    const w = world(t, 250);
    const objects = new Map<string, string>();
    let fail = true;
    const bucket: AnalyticsBucket = {
      async put(key, value) { if (fail) throw new Error("fake R2 outage"); objects.set(key, value); },
      async get(key) { const value = objects.get(key); return value === undefined ? null : { text: async () => value }; },
      async list() { return { objects: [...objects.keys()].map((key) => ({ key, size: objects.get(key)!.length })), truncated: false }; },
    };
    const result = await analyticsOutboxRun({ ...w.deps, bucket });
    assert.equal(result.sent, 250);
    assert.equal(result.r2, 0);
    assert.equal(result.batches, 2);
    assert.equal(objects.size, 0);
    assert.equal(w.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_outbox WHERE r2_ms IS NULL").one().n, 250, "failed copies remain in the durable store");
    fail = false;
    const recovered = await analyticsOutboxRun({ ...w.deps, bucket });
    assert.equal(recovered.sent, 0);
    assert.equal(recovered.r2, 200);
    assert.equal(recovered.batches, 1, "R2-only progress does not prolong the alarm run");
    await analyticsOutboxRun({ ...w.deps, bucket });
    assert.equal(w.calls.length, 2, "accepted events are not resent to PostHog for R2 recovery");
    assert.equal(w.store.r2Pending(1_000).length, 0);
    assert.equal(objects.size, 250);
  });
});
