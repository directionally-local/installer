import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL } from "./harness.js";
import { ANALYTICS_ALARM_MS } from "../src/analytics-outbox.js";
import { fakeBucket } from "./r2-fake.js";

/**
 * ENG-1226 follow-up: the outbox drain alarm must be armed by the hot request path too. Before
 * this fix recordRequest inserted rows with the pure enqueue function and never armed the alarm,
 * so after a drain emptied the queue the alarm stopped and rows waited for the 10-minute cron
 * (1 Jan prod: events stopped ~48 min, then caught up only when a stripe webhook armed it).
 */

interface DirectoryFacade {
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
      const sql = (directory as unknown as { ctx: { storage: { sql: { exec(q: string, ...p: unknown[]): unknown } } } }).ctx.storage.sql;
      for (let i = 0; i < 250; i++) {
        sql.exec("INSERT INTO analytics_outbox (uuid, source, event, distinct_id, ts_ms, props, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)", `00000000-0000-5000-8000-${String(i).padStart(12, "0")}`, "req", "request", "acct_abc", service.clock.now, "{}", service.clock.now);
      }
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
