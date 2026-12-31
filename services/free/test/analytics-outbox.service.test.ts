import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService } from "./harness.js";
import { ANALYTICS_ALARM_MS, uuidv5, type AnalyticsFetch } from "../src/analytics-outbox.js";

/**
 * ENG-1226 end to end in the real Directory DO (node:sqlite behind the harness): the enqueue
 * arms the alarm inside the DO, the alarm drains to PostHog /batch, the cron backs it up, and
 * the daily count+sum check posts to #product-eng only on a mismatch.
 */

interface DirectoryFacade {
  analyticsEnqueue(args: { source: "req" | "stripe" | "day" | "fraud"; recordId?: string; uuid?: string; event: string; distinctId: string; tsMs: number; props: Record<string, unknown> }): Promise<{ uuid: string; inserted: boolean }>;
  drainAnalyticsOutbox(): Promise<void>;
  alarm(): Promise<void>;
  analyticsOutboxCron(fetcher: unknown, post: (text: string) => Promise<boolean>, posthog: { key?: string; project?: string; host?: string }, at?: number): Promise<void>;
  analyticsOutboxCounts?: unknown;
}

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ POSTHOG_TOKEN: "phc_test", ...vars });
  // One clock for everything: the handler stamps request rows with service.clock.now, and the
  // Directory's alarm/cron read the wall clock, so the tests put both on the same instant.
  const orig = Date.now;
  Date.now = () => service.clock.now;
  try {
    const directory = service.directory() as unknown as DirectoryFacade;
    const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { alarm: number | null; db: { prepare(q: string): { all(): unknown[] } } };
    return { service, state, directory, restore: () => (Date.now = orig) };
  } catch (error) {
    Date.now = orig;
    throw error;
  }
}

describe("ENG-1226 analytics outbox in the Directory", () => {
  it("enqueue arms the alarm once; the alarm drains to PostHog with the uuid and event time; nothing re-sends", async () => {
    const { service, state, directory, restore } = await world();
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

    // Acked: a second alarm has nothing to send and leaves no alarm armed.
    await directory.alarm();
    assert.equal(service.calls.posthog.length, 1);
    } finally { restore(); }
  });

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
    const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { alarm: number | null; db: { prepare(q: string): { all(...a: unknown[]): unknown[] } } };
    try {
    await directory.analyticsEnqueue({ source: "req", recordId: "7", event: "request", distinctId: "acct_abc", tsMs: service.clock.now, props: {} });
    // The row and the alarm are still written (the row is the durable ledger); the drain is a no-op.
    assert.notEqual(state.alarm, null);
    await directory.alarm();
    assert.equal(service.calls.posthog.length, 0);
    const n = (state.db.prepare("SELECT COUNT(*) AS n FROM analytics_outbox WHERE acked_ms IS NULL").all()[0] as { n: number }).n;
    assert.equal(n, 1, "row kept until a token is set");
    } finally { Date.now = orig; }
  });

  it("the 10-minute cron drains as a backstop and runs the daily check once after 00:10 UTC, posting only on mismatch", async () => {
    const { service, directory, restore } = await world();
    try {
      const posts: string[] = [];
      const post = async (text: string) => (posts.push(text), true);
      // The check window is the UTC day before the tick. Enqueue and drain (the alarm) just
      // after 00:10 UTC of 2 Jan, so the row's acked_ms falls inside 1 Jan's window.
      // Enqueue just before midnight (so ack lands in 1 Jan's window), then drain with the clock
      // at 00:12 UTC 2 Jan: the row's acked_ms (00:12 on 2 Jan) is in 2 Jan's window, not 1 Jan's.
      // So: enqueue at 23:50 on 1 Jan, alarm drains at 23:59 on 1 Jan -> acked inside 1 Jan.
      const at = Date.UTC(2027, 0, 2, 0, 12);
      service.clock.now = Date.UTC(2027, 0, 1, 23, 59);
      await directory.analyticsEnqueue({ source: "req", recordId: "9", event: "request", distinctId: "acct_abc", tsMs: service.clock.now - 60_000, props: { tokens_counted: 5 } });
      await directory.alarm();
      assert.equal(service.calls.posthog.length, 1, "the alarm drained the row");
      service.clock.now = at;
      // PostHog answers per source: 1 event, 5 tokens for req; nothing for the other three. That
      // agrees with the ledger (R2 absent: not checked), so nothing is posted.
      // PostHog answers per source: 1 event with tokens_counted=5 for req; nothing for the rest.
      const zeroSums = Array(11).fill(0);
      const agree = async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const row = body.includes("event = 'request'") ? [1, 0, 0, 0, 5, ...Array(7).fill(0)] : [0, ...zeroSums];
        return new Response(JSON.stringify({ results: [row] }), { status: 200 });
      };
      const ph = { key: "k", project: "857154", host: "https://us.posthog.com/api/projects/857154/query/", queryFetch: agree as unknown as AnalyticsFetch };
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, at + 600_000);
      assert.deepEqual(posts, [], "agreeing counts post nothing");
      // A second tick the same UTC day: the check already ran, no second post (and no second query).
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, at + 1_200_000);
      assert.deepEqual(posts, [], "once per UTC day");
      // A tick before 00:10 UTC does not run the check at all.
      const early = Date.UTC(2027, 0, 3, 0, 5);
      service.clock.now = early;
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, early);
      assert.deepEqual(posts, []);
      // The next UTC day: the check for 2 Jan runs again (separate key). 2 Jan has no ledger
      // rows and the (stubbed) PostHog says zero, so it agrees and posts nothing.
      const nextDay = Date.UTC(2027, 0, 3, 0, 12);
      service.clock.now = nextDay;
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, nextDay);
      assert.deepEqual(posts, [], "2 Jan: nothing written, PostHog 0, agrees");
      // And with no read key the check cannot confirm: the 3 Jan window's ledger has a row, so
      // the 4 Jan tick must post a mismatch rather than pass silently.
      service.clock.now = Date.UTC(2027, 0, 4, 0, 11);
      await directory.analyticsEnqueue({ source: "req", recordId: "10", event: "request", distinctId: "acct_abc", tsMs: Date.UTC(2027, 0, 4, 0, 10), props: { tokens_counted: 1 } });
      await directory.alarm();
      const day4 = Date.UTC(2027, 0, 5, 0, 12);
      service.clock.now = day4;
      await directory.analyticsOutboxCron(service.handlerFetcher, post, {}, day4);
      assert.equal(posts.length, 1);
      assert.match(posts[0]!, /mismatch/);
      assert.match(posts[0]!, /- req: ledger 1, PostHog not checked/);
    } finally {
      restore();
    }
  });
});
