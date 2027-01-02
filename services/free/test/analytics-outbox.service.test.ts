import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService } from "./harness.js";
import { ANALYTICS_ALARM_MS, gunzipText, uuidv5, type AnalyticsFetch } from "../src/analytics-outbox.js";
import { fakeBucket, type FakeBucket } from "./r2-fake.js";

/**
 * ENG-1226/ENG-1259 end to end in the real Directory DO (node:sqlite behind the harness): the
 * enqueue arms the alarm inside the DO, the alarm drains to PostHog /batch and the R2 archive,
 * the cron backs it up and archives yesterday's funnel rows, and the daily count+sum check posts
 * to #product-eng only on a mismatch.
 */

interface DirectoryFacade {
  analyticsEnqueue(args: { source: "req" | "stripe" | "day" | "fraud"; recordId?: string; uuid?: string; event: string; distinctId: string; tsMs: number; props: Record<string, unknown> }): Promise<{ uuid: string; inserted: boolean }>;
  drainAnalyticsOutbox(): Promise<void>;
  alarm(): Promise<void>;
  analyticsOutboxCron(fetcher: unknown, post: (text: string) => Promise<boolean>, posthog: { key?: string; project?: string; host?: string }, at?: number, funnelPaceMs?: number): Promise<void>;
  analyticsOutboxCounts?: unknown;
}

interface State {
  alarm: number | null;
  db: { prepare(q: string): { all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown } };
  storage: { sql: { exec(q: string, ...p: unknown[]): unknown } };
}

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ POSTHOG_TOKEN: "phc_test", ...vars });
  const bucket = fakeBucket();
  service.env.ANALYTICS_R2 = bucket;
  // One clock for everything: the handler stamps request rows with service.clock.now, and the
  // Directory's alarm/cron read the wall clock, so the tests put both on the same instant.
  const orig = Date.now;
  Date.now = () => service.clock.now;
  try {
    const directory = service.directory() as unknown as DirectoryFacade;
    const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as State;
    return { service, state, directory, bucket, restore: () => (Date.now = orig) };
  } catch (error) {
    Date.now = orig;
    throw error;
  }
}

describe("ENG-1226/ENG-1259 analytics outbox in the Directory", () => {
  it("enqueue arms the alarm once; the alarm drains to PostHog and R2 with the uuid and event time; nothing re-sends", async () => {
    const { service, state, directory, bucket, restore } = await world();
    try {
      const at = service.clock.now;
      const r = await directory.analyticsEnqueue({ source: "req", recordId: "42", event: "request", distinctId: "acct_abc", tsMs: at - 5_000, props: { tokens_counted: 12, cost_billed_nano: 3 } });
      assert.equal(r.inserted, true);
      assert.equal(r.uuid, uuidv5("req:42"));
      assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS, "first row arms the DO alarm 30s out");

      await directory.alarm();
      assert.equal(service.calls.posthog.length, 1);
      const batch = service.calls.posthog[0]!.body.batch as Array<{ event: string; uuid: string; distinct_id: string; timestamp: string; properties: Record<string, unknown> }>;
      assert.equal(batch.length, 1);
      assert.equal(batch[0]!.event, "request");
      assert.equal(batch[0]!.uuid, uuidv5("req:42"));
      assert.equal(batch[0]!.distinct_id, "acct_abc");
      assert.equal(batch[0]!.timestamp, new Date(at - 5_000).toISOString(), "event time, not send time");
      assert.equal(service.calls.posthog[0]!.body.api_key, "phc_test");
      assert.equal(bucket.objects.size, 1, "the R2 archive object was written");
      const key = [...bucket.objects.keys()][0]!;
      assert.ok(key.startsWith("events/dt=") && key.includes("/source=req/") && key.endsWith(".ndjson.gz"));
      const lines = (await gunzipText(bucket.objects.get(key)!)).split("\n").filter(Boolean);
      assert.equal(lines.length, 1);
      assert.equal((JSON.parse(lines[0]!) as { uuid: string }).uuid, uuidv5("req:42"));

      // Acked: a second alarm has nothing to send and leaves no alarm armed.
      await directory.alarm();
      assert.equal(service.calls.posthog.length, 1);
    } finally { restore(); }
  });

  for (const first of ["alarm", "cron"] as const) {
    for (const status of [200, 500]) {
      it(`${first} holds the shared drain guard across fetch (${status}) and releases it for later work`, async () => {
        const { service, state, directory, bucket, restore } = await world();
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let started!: () => void;
        const entered = new Promise<void>((resolve) => { started = resolve; });
        let running: Promise<void> | undefined;
        try {
          service.clock.now = Date.UTC(2027, 0, 2, 0, 5);
          const originalFetch = service.env.ANALYTICS_FETCH as AnalyticsFetch;
          let calls = 0;
          const fetcher: AnalyticsFetch = async (input, init) => {
            calls += 1;
            started();
            await held;
            return status === 200 ? originalFetch(input, init) : new Response("retry", { status });
          };
          service.env.ANALYTICS_FETCH = fetcher;
          const cron = () => directory.analyticsOutboxCron(fetcher, async () => true, {}, service.clock.now, 0);
          await directory.analyticsEnqueue({ source: "req", recordId: "held", event: "request", distinctId: "acct_test", tsMs: service.clock.now, props: {} });
          running = first === "alarm" ? directory.alarm() : cron();
          await entered;
          state.alarm = null;
          await (first === "alarm" ? cron() : directory.alarm());
          assert.equal(calls, 1, "overlapping entry point must not send the in-flight row");
          assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS, "skipped drain still re-arms pending work");
          release();
          await running;
          assert.equal(bucket.putCount, status === 200 ? 1 : 0);
          assert.equal(bucket.objects.size, status === 200 ? 1 : 0);
          service.env.ANALYTICS_FETCH = originalFetch;
          service.clock.now += 3_600_000;
          await directory.alarm();
          assert.equal(bucket.putCount, 1, "failed sends retry; successful sends never archive twice");
          await directory.analyticsEnqueue({ source: "req", recordId: "later", event: "request", distinctId: "acct_test", tsMs: service.clock.now, props: {} });
          await directory.analyticsOutboxCron(originalFetch, async () => true, {}, service.clock.now, 0);
          assert.equal(bucket.putCount, 2, "the guard releases for subsequent drains");
        } finally {
          release();
          await running;
          restore();
        }
      });
    }

    it(`${first} releases the shared guard when the store throws`, async () => {
      const { service, state, directory, bucket, restore } = await world();
      const sql = state.storage.sql;
      const exec = sql.exec;
      try {
        service.clock.now = Date.UTC(2027, 0, 2, 0, 5);
        await directory.analyticsEnqueue({ source: "req", recordId: "store-error", event: "request", distinctId: "acct_test", tsMs: service.clock.now, props: {} });
        let failed = false;
        sql.exec = (query, ...params) => {
          if (!failed && query.includes("SELECT * FROM analytics_outbox")) {
            failed = true;
            throw new Error("outbox test store failure");
          }
          return exec.call(sql, query, ...params);
        };
        if (first === "alarm") await directory.alarm();
        else await directory.analyticsOutboxCron(service.env.ANALYTICS_FETCH!, async () => true, {}, service.clock.now, 0);
        assert.equal(failed, true);
        sql.exec = exec;
        await directory.alarm();
        assert.equal(bucket.putCount, 1, "a thrown drain must not leave the guard stuck");
      } finally {
        sql.exec = exec;
        restore();
      }
    });
  }

  it("a double enqueue in the same transaction is a no-op; new rows are sent with the same uuid", async () => {
    const { service, directory, restore } = await world();
    try {
      const at = service.clock.now;
      const a = await directory.analyticsEnqueue({ source: "day", recordId: "acct_abc:2027-01-01", event: "usage_day", distinctId: "acct_abc", tsMs: at, props: { requests: 3 } });
      const b = await directory.analyticsEnqueue({ source: "day", recordId: "acct_abc:2027-01-01", event: "usage_day", distinctId: "acct_abc", tsMs: at, props: { requests: 99 } });
      assert.equal(a.inserted, true);
      assert.equal(b.inserted, false);
      await directory.alarm();
      const batch = service.calls.posthog[0]!.body.batch as Array<{ uuid: string; properties: Record<string, unknown> }>;
      assert.equal(batch.length, 1);
      assert.equal(batch[0]!.properties.requests, 3, "the first write wins; the retry changes nothing");
    } finally { restore(); }
  });

  it("does nothing (and arms no alarm) when POSTHOG_TOKEN is unset", async () => {
    const service = await createService({});
    const orig = Date.now;
    const directory = service.directory() as unknown as DirectoryFacade;
    Date.now = () => service.clock.now;
    const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as State;
    try {
      await directory.analyticsEnqueue({ source: "req", recordId: "7", event: "request", distinctId: "acct_abc", tsMs: service.clock.now, props: {} });
      assert.notEqual(state.alarm, null);
      await directory.alarm();
      assert.equal(service.calls.posthog.length, 0);
      const n = (state.db.prepare("SELECT COUNT(*) AS n FROM analytics_outbox WHERE acked_ms IS NULL").all()[0] as { n: number }).n;
      assert.equal(n, 1, "row kept until a token is set");
    } finally { Date.now = orig; }
  });

  it("without ANALYTICS_R2 the alarm delivers to PostHog but does not ack and re-arms 30s out", async () => {
    const { service, state, directory, restore } = await world();
    try {
      delete service.env.ANALYTICS_R2;
      const at = service.clock.now;
      await directory.analyticsEnqueue({ source: "req", recordId: "no-r2", event: "request", distinctId: "acct_abc", tsMs: at - 1000, props: { tokens_counted: 1 } });
      state.alarm = null;
      await directory.alarm();
      assert.equal(service.calls.posthog.length, 1, "delivered to PostHog");
      const row = state.db.prepare("SELECT acked_ms, r2_ms, attempts, last_error FROM analytics_outbox").all()[0] as { acked_ms: number | null; r2_ms: number | null; attempts: number; last_error: string };
      assert.equal(row.acked_ms, null, "no ack without R2");
      assert.equal(row.r2_ms, null);
      assert.equal(row.attempts, 1);
      assert.match(row.last_error, /r2/);
      assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS, "alarm re-armed 30s out");
    } finally { restore(); }
  });

  it("a legacy acked row with r2_ms NULL keeps the alarm re-armed until copied, then no alarm and r2_ms set", async () => {
    const { service, state, directory, bucket, restore } = await world();
    try {
      const at = service.clock.now;
      state.db
        .prepare("INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms, acked_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(uuidv5("stripe:legacy"), "stripe", "stripe_invoice_paid", "acct_a", at - 5000, JSON.stringify({ amount_cents: 700 }), at - 5000, at - 4000);
      state.alarm = null;
      bucket.failPut = true;
      await directory.alarm();
      assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS, "still pending: alarm re-armed");
      let row = state.db.prepare("SELECT r2_ms FROM analytics_outbox").all()[0] as { r2_ms: number | null };
      assert.equal(row.r2_ms, null);
      assert.equal(service.calls.posthog.length, 0, "never re-sent to PostHog");
      bucket.failPut = false;
      state.alarm = null;
      await directory.alarm();
      row = state.db.prepare("SELECT r2_ms FROM analytics_outbox").all()[0] as { r2_ms: number | null };
      assert.equal(row.r2_ms, service.clock.now, "copied and marked");
      assert.equal(state.alarm, null, "nothing pending: no alarm");
      assert.equal(bucket.objects.size, 1);
      assert.equal(service.calls.posthog.length, 0);
    } finally { restore(); }
  });

  it("the 10-minute cron drains as a backstop and runs the daily check once after 00:20 UTC (the 00:25 tick), posting only on mismatch", async () => {
    const { service, directory, restore } = await world();
    try {
      const posts: string[] = [];
      const post = async (text: string) => (posts.push(text), true);
      const at = Date.UTC(2027, 0, 2, 0, 12);
      service.clock.now = Date.UTC(2027, 0, 1, 23, 59);
      await directory.analyticsEnqueue({ source: "req", recordId: "9", event: "request", distinctId: "acct_abc", tsMs: service.clock.now - 60_000, props: { tokens_counted: 5 } });
      await directory.alarm();
      assert.equal(service.calls.posthog.length, 1, "the alarm drained the row");
      service.clock.now = at;
      let queries = 0;
      const zeroSums = Array(11).fill(0);
      const agree = async (_url: string, init?: RequestInit) => {
        queries += 1;
        const body = String(init?.body ?? "");
        const row = body.includes("event = 'request'") ? [1, 0, 0, 0, 5, ...Array(7).fill(0)] : [0, ...zeroSums];
        return new Response(JSON.stringify({ results: [row] }), { status: 200 });
      };
      const ph = { key: "k", project: "857154", host: "https://us.posthog.com/api/projects/857154/query/", queryFetch: agree as unknown as AnalyticsFetch };
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, at, 0);
      assert.equal(queries, 0, "no check at 00:12 UTC");
      assert.deepEqual(posts, []);
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, Date.UTC(2027, 0, 2, 0, 15), 0);
      assert.equal(queries, 0, "no check at the 00:15 UTC tick");
      assert.deepEqual(posts, []);
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, Date.UTC(2027, 0, 2, 0, 25), 0);
      assert.ok(queries > 0, "the check runs at the 00:25 UTC tick");
      assert.deepEqual(posts, [], "agreeing counts post nothing");
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, Date.UTC(2027, 0, 2, 0, 35), 0);
      assert.deepEqual(posts, [], "once per UTC day");
      const early = Date.UTC(2027, 0, 3, 0, 5);
      service.clock.now = early;
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, early, 0);
      assert.deepEqual(posts, []);
      const nextDay = Date.UTC(2027, 0, 3, 0, 25);
      service.clock.now = nextDay;
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, nextDay, 0);
      assert.deepEqual(posts, [], "2 Jan: nothing written, PostHog 0, agrees");
      service.clock.now = Date.UTC(2027, 0, 4, 0, 11);
      await directory.analyticsEnqueue({ source: "req", recordId: "10", event: "request", distinctId: "acct_abc", tsMs: Date.UTC(2027, 0, 4, 0, 10), props: { tokens_counted: 1 } });
      await directory.alarm();
      const day4 = Date.UTC(2027, 0, 5, 0, 25);
      service.clock.now = day4;
      await directory.analyticsOutboxCron(service.handlerFetcher, post, {}, day4, 0);
      assert.equal(posts.length, 1);
      assert.match(posts[0]!, /mismatch/);
      assert.match(posts[0]!, /- req: ledger 1, PostHog not checked/);
    } finally {
      restore();
    }
  });

  it("the daily cron archives yesterday's funnel rows before the check, and the check passes when PostHog and R2 agree", async () => {
    const { service, state, directory, bucket, restore } = await world();
    try {
      const at = Date.UTC(2027, 0, 2, 0, 25);
      service.clock.now = at;
      const day1 = Date.UTC(2027, 0, 1, 10);
      const insert = state.db.prepare("INSERT INTO funnel_events (id, at, event, account, props, install, visitor) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insert.run("f1", day1, "web_visit", null, JSON.stringify({ path: "/" }), null, "visitor_0001");
      insert.run("f2", day1 + 3_600_000, "account_created", 42, JSON.stringify({ via: "github" }), null, "visitor_0001");
      const posts: string[] = [];
      const post = async (text: string) => (posts.push(text), true);
      const zeroSums = Array(11).fill(0);
      const agree = async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const row = body.includes("event LIKE 'funnel_%'") ? [2, ...zeroSums] : [0, ...zeroSums];
        return new Response(JSON.stringify({ results: [row] }), { status: 200 });
      };
      const ph = { key: "k", project: "857154", host: "https://us.posthog.com/api/projects/857154/query/", queryFetch: agree as unknown as AnalyticsFetch };
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, at, 0);
      assert.deepEqual(posts, [], "funnel ledger 2, PostHog 2, R2 2: agrees");
      const keys = [...bucket.objects.keys()];
      assert.equal(keys.length, 1);
      assert.ok(keys[0]!.startsWith("events/dt=2027-01-01/source=funnel/") && keys[0]!.endsWith(".ndjson.gz"));
      const lines = (await gunzipText(bucket.objects.get(keys[0]!)!)).split("\n").filter(Boolean);
      assert.equal(lines.length, 2);
    } finally {
      restore();
    }
  });
});
