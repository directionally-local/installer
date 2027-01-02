import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInvite, createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { ANALYTICS_ALARM_MS, gunzipText, uuidv5 } from "../src/analytics-outbox.js";
import { accountIdOf } from "../src/accounts.js";
import { fakeBucket } from "./r2-fake.js";

/**
 * ENG-1291: the `block_changed` analytics event (source `account`) and the PostHog `blocked`
 * person property. Blocking/unblocking a person enqueues one event in the same transaction,
 * carries `$set: {blocked}`, and the archive never stores `$` keys.
 */

interface OutboxRow {
  uuid: string;
  source: string;
  event: string;
  distinct_id: string;
  ts_ms: number;
  props: string;
}

async function world() {
  const service = await createService({ POSTHOG_TOKEN: "phc_test" });
  const bucket = fakeBucket();
  service.env.ANALYTICS_R2 = bucket;
  const orig = Date.now;
  Date.now = () => service.clock.now;
  const cookie = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  const dir = service.directory() as unknown as {
    alarm(): Promise<void>;
    setPersonStatus(githubId: number, status: string, actor?: { githubId: number; login: string; now: number }): Promise<boolean>;
    blockChangedBackfill(now: number): { accounts: number; enqueued: number };
  };
  const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as {
    alarm: number | null;
    db: { prepare(q: string): { all(...a: unknown[]): unknown[] } };
    storage: { sql: { exec(q: string, ...p: unknown[]): { toArray(): Array<Record<string, unknown>> } } };
  };
  return { service, bucket, state, cookie, token, dir, restore: () => (Date.now = orig) };
}

function blockRows(state: { db: { prepare(q: string): { all(...a: unknown[]): unknown[] } } }): OutboxRow[] {
  return state.db.prepare("SELECT uuid, source, event, distinct_id, ts_ms, props FROM analytics_outbox WHERE event = 'block_changed' ORDER BY seq").all() as unknown as OutboxRow[];
}

describe("ENG-1291 block_changed analytics event", () => {
  it("admin block enqueues one account event with $set blocked and drains to PostHog; R2 keeps no $set", async () => {
    const { service, bucket, state, cookie, dir, restore } = await world();
    try {
      state.alarm = null;
      const response = await service.request("POST", "/admin/people/100/block", { headers: { cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(state.alarm, service.clock.now + ANALYTICS_ALARM_MS, "the block arms the outbox alarm");

      const rows = blockRows(state);
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      const logId = (state.db.prepare("SELECT id FROM config_log WHERE key LIKE 'person_status:100:%' ORDER BY id DESC LIMIT 1").all()[0] as { id: number }).id;
      assert.equal(row.source, "account");
      assert.equal(row.event, "block_changed");
      assert.equal(row.distinct_id, accountIdOf(100));
      assert.equal(row.ts_ms, service.clock.now);
      assert.equal(row.uuid, uuidv5(`account:${logId}`), "uuid is deterministic on the config_log row id");
      const props = JSON.parse(row.props) as Record<string, unknown>;
      assert.deepEqual(props, {
        blocked: true,
        prev_blocked: false,
        set_by: "human:owner",
        account_type: "real",
        $set: { blocked: true },
      });

      state.alarm = null;
      await dir.alarm();
      const batch = service.calls.posthog[0]!.body.batch as Array<{ event: string; uuid: string; properties: Record<string, unknown> }>;
      const sent = batch.find((e) => e.event === "block_changed")!;
      assert.ok(sent, "the block_changed event reached PostHog");
      assert.equal(sent.uuid, row.uuid);
      assert.deepEqual(sent.properties.$set, { blocked: true }, "PostHog receives $set for the person property");
      assert.equal(sent.properties.blocked, true);
      assert.equal(sent.properties.$lib, "dl-analytics-outbox");

      const key = [...bucket.objects.keys()].find((k) => k.includes("/source=account/"))!;
      assert.ok(key, "archived under source=account");
      const lines = (await gunzipText(bucket.objects.get(key)!)).split("\n").filter(Boolean);
      assert.equal(lines.length, 1);
      const archived = JSON.parse(lines[0]!) as { event: string; source: string; props: Record<string, unknown> };
      assert.equal(archived.event, "block_changed");
      assert.equal(archived.source, "account");
      assert.equal(archived.props.$set, undefined, "no $-prefixed PostHog fields in the archive");
      assert.equal(archived.props.blocked, true);
    } finally { restore(); }
  });

  it("unblock enqueues blocked=false with its own uuid; a non-blocked status change enqueues nothing", async () => {
    const { service, state, cookie, restore } = await world();
    try {
      assert.equal((await service.request("POST", "/admin/people/100/block", { headers: { cookie } })).status, 200);
      service.clock.now += 1_000;
      assert.equal((await service.request("POST", "/admin/people/100/unblock", { headers: { cookie } })).status, 200);
      let rows = blockRows(state);
      assert.equal(rows.length, 2);
      assert.equal(rows[0]!.ts_ms, service.clock.now - 1_000);
      assert.equal(rows[1]!.ts_ms, service.clock.now);
      assert.notEqual(rows[0]!.uuid, rows[1]!.uuid);
      const props = JSON.parse(rows[1]!.props) as Record<string, unknown>;
      assert.equal(props.blocked, false);
      assert.equal(props.prev_blocked, true);
      assert.deepEqual(props.$set, { blocked: false });

      // Blocking the same person again when already blocked is not a status change: no new event.
      assert.equal((await service.request("POST", "/admin/people/100/block", { headers: { cookie } })).status, 200);
      assert.equal(blockRows(state).length, 3);
      assert.equal((await service.request("POST", "/admin/people/100/block", { headers: { cookie } })).status, 200);
      assert.equal(blockRows(state).length, 3, "already blocked -> no event");

      // Suspending an active person is neither block nor unblock: no event.
      assert.equal((await service.request("POST", "/admin/people/100/unblock", { headers: { cookie } })).status, 200);
      const before = blockRows(state).length;
      assert.equal((await service.request("POST", "/admin/people/100/suspend", { headers: { cookie } })).status, 200);
      rows = blockRows(state);
      assert.equal(rows.length, before, "active -> suspended is not a block change");
    } finally { restore(); }
  });

  it("blockChangedBackfill enqueues blocked=true once per currently blocked person and is idempotent", async () => {
    const { service, state, cookie, dir, restore } = await world();
    try {
      assert.equal((await service.request("POST", "/admin/people/100/block", { headers: { cookie } })).status, 200);
      const before = blockRows(state).length;
      const firstResponse = await service.request("POST", "/admin/analytics/block-backfill", { headers: { cookie } });
      assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
      const first = (await firstResponse.json()) as { accounts: number; enqueued: number };
      assert.deepEqual(first, { accounts: 1, enqueued: 1 });
      const rows = blockRows(state).filter((r) => r.uuid === uuidv5("account:backfill:100"));
      assert.equal(rows.length, 1);
      const props = JSON.parse(rows[0]!.props) as Record<string, unknown>;
      assert.equal(props.blocked, true);
      assert.equal(props.set_by, "backfill");
      assert.equal(props.backfill, true);
      assert.deepEqual(props.$set, { blocked: true });

      const second = (await (await service.request("POST", "/admin/analytics/block-backfill", { headers: { cookie } })).json()) as { accounts: number; enqueued: number };
      assert.deepEqual(second, { accounts: 1, enqueued: 0 }, "a re-run inserts nothing");
      assert.equal(blockRows(state).length, before + 1);
      assert.equal(typeof dir.blockChangedBackfill, "function");
    } finally { restore(); }
  });

  it("the backfill route refuses GET and needs an admin", async () => {
    const { service, cookie, token, restore } = await world();
    try {
      assert.equal((await service.request("GET", "/admin/analytics/block-backfill", { headers: { cookie } })).status, 405);
      assert.equal((await service.request("POST", "/admin/analytics/block-backfill", { token })).status, 401);
    } finally { restore(); }
  });
});
