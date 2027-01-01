import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL } from "./harness.js";
import { ANALYTICS_ALARM_MS, type AnalyticsFetch } from "../src/analytics-outbox.js";
import { fakeBucket } from "./r2-fake.js";

/**
 * ENG-1226 follow-up: the outbox drain alarm must be armed by the hot request path too. Before
 * this fix recordRequest inserted rows with the pure enqueue function and never armed the alarm,
 * so after a drain emptied the queue the alarm stopped and rows waited for the 10-minute cron
 * (1 Jan prod: events stopped ~48 min, then caught up only when a stripe webhook armed it).
 */

interface DirectoryFacade {
  env: { ANALYTICS_FETCH?: AnalyticsFetch };
  recordRequest(record: Record<string, unknown>): Promise<unknown>;
  alarm(): Promise<void>;
  analyticsOutboxCron(fetcher: unknown, post: (text: string) => Promise<boolean>, posthog: { key?: string; project?: string; host?: string }, at?: number, funnelPaceMs?: number): Promise<void>;
}

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ POSTHOG_TOKEN: "phc_test", ...vars });
  service.env.ANALYTICS_R2 = fakeBucket();
  const orig = Date.now;
  Date.now = () => service.clock.now;
  const directory = service.directory() as unknown as DirectoryFacade;
  const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as {
    alarm: number | null;
    db: { prepare(q: string): { all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown } };
  };
  return { service, directory, state, restore: () => (Date.now = orig) };
}

function seed(w: Awaited<ReturnType<typeof world>>, count: number): void {
  for (let i = 0; i < count; i++) {
    w.state.db.prepare("INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      `00000000-0000-5000-8000-${String(i).padStart(12, "0")}`, "req", "request", "acct_test", w.service.clock.now, "{}", w.service.clock.now,
    );
  }
}

function unacked(w: Awaited<ReturnType<typeof world>>): number {
  return (w.state.db.prepare("SELECT COUNT(*) AS n FROM analytics_outbox WHERE acked_ms IS NULL").all()[0] as { n: number }).n;
}

const RECORD = {
  githubId: 200,
  isAdmin: false,
  at: 0,
  model: MODEL,
  promptTokens: 10,
  completionTokens: 1,
  cachedTokens: 0,
  chargedTokens: 11,
  costUsd: 0.001,
  status: "ok",
  latencyMs: 5,
  upstream: "luminal",
  creditUsd: 0.001,
};

describe("ENG-1264 bounded multi-batch alarm", () => {
  it("drains 450 rows in one alarm without rearming an empty queue", async () => {
    const w = await world();
    try {
      seed(w, 450);
      w.state.alarm = null; // The runtime clears the alarm slot before dispatch.
      await w.directory.alarm();
      assert.deepEqual(w.service.calls.posthog.map((call) => (call.body.batch as unknown[]).length), [200, 200, 50]);
      assert.equal(unacked(w), 0);
      assert.equal(w.state.alarm, null);
      await w.directory.alarm();
      assert.equal(w.service.calls.posthog.length, 3, "no acknowledged rows are resent");
    } finally { w.restore(); }
  });

  it("caps at 2000 rows and rearms 30s out for the remainder", async () => {
    const w = await world();
    try {
      seed(w, 2_050);
      await w.directory.alarm();
      assert.equal(w.service.calls.posthog.length, 10);
      assert.ok(w.service.calls.posthog.every((call) => (call.body.batch as unknown[]).length === 200));
      assert.equal(unacked(w), 50);
      assert.equal(w.state.alarm, w.service.clock.now + ANALYTICS_ALARM_MS);
      w.service.clock.now = w.state.alarm!;
      w.state.alarm = null;
      await w.directory.alarm();
      assert.equal(w.service.calls.posthog.length, 11);
      assert.equal(unacked(w), 0);
      assert.equal(w.state.alarm, null);
    } finally { w.restore(); }
  });

  it("stops on a failed batch, rearms, and does not retry deferred rows before backoff", async () => {
    const w = await world();
    try {
      seed(w, 400);
      let calls = 0;
      w.directory.env.ANALYTICS_FETCH = async () => { calls++; return new Response("down", { status: 503 }); };
      await w.directory.alarm();
      assert.equal(calls, 1, "the second due batch is not attempted after a failure");
      assert.equal(unacked(w), 400);
      assert.equal(w.state.alarm, w.service.clock.now + ANALYTICS_ALARM_MS);
      const rows = w.state.db.prepare("SELECT attempts, next_try_ms, acked_ms FROM analytics_outbox WHERE seq <= 200").all() as Array<{ attempts: number; next_try_ms: number; acked_ms: number | null }>;
      assert.equal(rows.length, 200);
      assert.ok(rows.every((row) => row.attempts === 1 && row.next_try_ms === w.service.clock.now + 30_000 && row.acked_ms === null));
      // Defer the untouched rows too, then an early alarm must do no network work.
      w.state.db.prepare("UPDATE analytics_outbox SET next_try_ms = ? WHERE seq > 200").run(w.service.clock.now + 30_000);
      w.state.alarm = null;
      await w.directory.alarm();
      assert.equal(calls, 1);
      assert.equal(w.state.alarm, w.service.clock.now + ANALYTICS_ALARM_MS);
      w.service.clock.now += ANALYTICS_ALARM_MS;
      w.directory.env.ANALYTICS_FETCH = w.service.handlerFetcher;
      w.state.alarm = null;
      await w.directory.alarm();
      assert.equal(w.service.calls.posthog.length, 2);
      assert.equal(unacked(w), 0);
      assert.equal(w.state.alarm, null);
    } finally { w.restore(); }
  });

  it("checks the 5s clock deadline between batches and rearms relative to completion", async () => {
    const w = await world();
    try {
      seed(w, 450);
      w.directory.env.ANALYTICS_FETCH = async (url, init) => {
        const response = await w.service.handlerFetcher(url, init);
        w.service.clock.now += 5_000;
        return response;
      };
      await w.directory.alarm();
      assert.equal(w.service.calls.posthog.length, 1);
      assert.equal(unacked(w), 250);
      assert.equal(w.state.alarm, w.service.clock.now + ANALYTICS_ALARM_MS);
    } finally { w.restore(); }
  });

  it("leaves an empty queue unarmed and does no fetch", async () => {
    const w = await world();
    try {
      await w.directory.alarm();
      assert.equal(unacked(w), 0);
      assert.equal(w.service.calls.posthog.length, 0);
      assert.equal(w.state.alarm, null);
    } finally { w.restore(); }
  });

  it("keeps rows and rearms without a token", async () => {
    const w = await world({ POSTHOG_TOKEN: "" });
    try {
      seed(w, 450);
      await w.directory.alarm();
      assert.equal(w.service.calls.posthog.length, 0);
      assert.equal(unacked(w), 450);
      assert.equal(w.state.alarm, w.service.clock.now + ANALYTICS_ALARM_MS);
    } finally { w.restore(); }
  });
});

describe("ENG-1226 outbox alarm from the request path", () => {
  it("a recordRequest arms the 30s drain alarm", async () => {
    const { service, directory, state, restore } = await world();
    try {
      Date.now = () => service.clock.now;
      assert.equal(state.alarm, null, "no alarm before the first request");
      await directory.recordRequest({ ...RECORD, at: service.clock.now });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS);
    } finally { restore(); }
  });

  it("arms again after the alarm was cleared and the queue drained, once 30s have passed", async () => {
    const { service, directory, state, restore } = await world();
    try {
      Date.now = () => service.clock.now;
      await directory.recordRequest({ ...RECORD, at: service.clock.now });
      await new Promise((r) => setTimeout(r, 0));
      assert.notEqual(state.alarm, null);
      // The alarm fires (the runtime clears the slot first), drains, leaves nothing unacked and
      // does not re-arm — the state after a drain that emptied the queue.
      state.alarm = null;
      await directory.alarm();
      assert.equal(state.alarm, null);
      // The next request 31s later arms it again (the in-memory throttle allows one check per 30s).
      service.clock.now += ANALYTICS_ALARM_MS + 1000;
      await directory.recordRequest({ ...RECORD, at: service.clock.now });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS);
    } finally { restore(); }
  });

  it("the 10-minute cron arms the 30s alarm while rows are still unacked (more than one batch)", async () => {
    const { service, directory, state, restore } = await world();
    try {
      Date.now = () => service.clock.now;
      seed({ service, directory, state, restore }, 250);
      const posts: string[] = [];
      const post = async (text: string) => (posts.push(text), true);
      await directory.analyticsOutboxCron(service.handlerFetcher, post, {}, service.clock.now + 600_000, 0);
      assert.equal(service.calls.posthog.length, 1, "one batch drained");
      const left = (state.db.prepare("SELECT COUNT(*) AS n FROM analytics_outbox WHERE acked_ms IS NULL").all()[0] as { n: number }).n;
      assert.equal(left, 50, "250 rows - one 200-row batch");
      assert.equal(state.alarm, service.clock.now + 600_000 + ANALYTICS_ALARM_MS, "cron armed the 30s alarm for the rest");
    } finally { restore(); }
  });
});
