import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { fakeBucket, type FakeBucket } from "./r2-fake.js";
import {
  FUNNEL_ARCHIVE_PACE_MS,
  FUNNEL_ARCHIVE_PAGE_SIZE,
  FUNNEL_BACKFILL_FIRST_UTC_HOUR,
  FUNNEL_BACKFILL_LAST_UTC_HOUR,
  FUNNEL_R2_MIN_INTERVAL_MS,
  archiveFunnelDay,
  funnelLedger,
  funnelR2Key,
  funnelR2Page,
  funnelR2Record,
  isFunnelBackfillOffPeak,
  parseUtcDay,
} from "../src/funnel-r2.js";
import { buildCapture, distinctId, sanitizeFunnelProps, type FunnelRow } from "../src/funnel-posthog.js";
import { FUNNEL_EVENT_SCHEMA, mirrorableFunnelCount, r2DayRows } from "../src/funnel-events.js";
import { ANALYTICS_OUTBOX_SCHEMA, gunzipText, type AnalyticsFetch, type AnalyticsR2Record } from "../src/analytics-outbox.js";

/**
 * ENG-1259: the raw funnel archive in R2 (NDJSON.gz, our schema, kept forever). Unit tests for
 * the day parser, the record shape, the page writer and the query plan; then the admin route and
 * the daily cron archive end to end in the Directory DO.
 */

const VID = "visitor1234567";
const INSTALL = "a".repeat(32);
const DAY = 86_400_000;

interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

function sqlite(): { sql: Sql; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = {
    exec<T>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as T[];
      return { toArray: () => rows };
    },
  };
  for (const statement of FUNNEL_EVENT_SCHEMA) sql.exec(statement);
  for (const statement of ANALYTICS_OUTBOX_SCHEMA) sql.exec(statement);
  return { sql, db };
}

function insertRow(db: DatabaseSync, row: { id: string; at: number; event: string; account?: number | null; install?: string | null; visitor?: string | null; props?: Record<string, unknown> | null }): void {
  db.prepare("INSERT INTO funnel_events (id, at, event, account, install, visitor, props) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    row.id,
    row.at,
    row.event,
    row.account ?? null,
    row.install ?? null,
    row.visitor ?? null,
    row.props ? JSON.stringify(row.props) : null,
  );
}

async function readRecords(bucket: FakeBucket, key: string): Promise<AnalyticsR2Record[]> {
  const text = await gunzipText(bucket.objects.get(key)!);
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as AnalyticsR2Record);
}

interface State {
  alarm: number | null;
  db: DatabaseSync;
  storage: { sql: { exec(q: string, ...p: unknown[]): unknown } };
}

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ POSTHOG_TOKEN: "phc_test", ...vars });
  const bucket = fakeBucket();
  service.env.ANALYTICS_R2 = bucket;
  const orig = Date.now;
  Date.now = () => service.clock.now;
  try {
    const directory = service.directory();
    const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as State;
    return { service, bucket, directory, state, restore: () => (Date.now = orig) };
  } catch (error) {
    Date.now = orig;
    throw error;
  }
}

describe("funnel-r2: unit", () => {
  it("parseUtcDay accepts a strict UTC calendar day and rejects malformed or impossible dates", () => {
    const parsed = parseUtcDay("2027-01-01");
    assert.deepEqual(parsed, { day: "2027-01-01", startMs: Date.UTC(2027, 0, 1), endMs: Date.UTC(2027, 0, 2) });
    assert.equal(parsed!.endMs - parsed!.startMs, DAY);
    for (const bad of ["2027-02-31", "2027-13-01", "2027-00-10", "2027-1-1", "2027-01-01T00:00:00Z", "", "abcd-ef-gh", "2027-04-31"]) {
      assert.equal(parseUtcDay(bad), undefined, bad);
    }
  });

  it("isFunnelBackfillOffPeak is [00:00, 06:00) UTC", () => {
    assert.equal(FUNNEL_BACKFILL_FIRST_UTC_HOUR, 0);
    assert.equal(FUNNEL_BACKFILL_LAST_UTC_HOUR, 6);
    assert.equal(isFunnelBackfillOffPeak(Date.UTC(2027, 0, 1, 0, 0, 0)), true);
    assert.equal(isFunnelBackfillOffPeak(Date.UTC(2027, 0, 1, 5, 59, 59)), true);
    assert.equal(isFunnelBackfillOffPeak(Date.UTC(2027, 0, 1, 6, 0, 0)), false);
    assert.equal(isFunnelBackfillOffPeak(Date.UTC(2027, 0, 1, 12, 0, 0)), false);
  });

  it("funnelR2Key is events/dt=<day>/source=funnel/<first>-<last>.ndjson.gz", () => {
    assert.equal(funnelR2Key("2027-01-01", 1, 2), "events/dt=2027-01-01/source=funnel/1-2.ndjson.gz");
  });

  it("funnelR2Record matches buildCapture's uuid/event/distinct_id and carries no PostHog-only fields", () => {
    const row: FunnelRow = { id: "acct:42", at: 1_700_000_000_000, event: "account_created", account: 42, visitor: VID, install: INSTALL, props: { via: "free_plan", utm_source: "producthunt", ua: "curl/8", path: "/claim/9f3ae2c1d4b84a6e9f0c1d2e3f4a5b6c" } };
    const capture = buildCapture(row)!;
    const rec = funnelR2Record(row)!;
    assert.equal(rec.uuid, capture.uuid);
    assert.equal(rec.uuid, buildCapture(row)!.uuid);
    assert.equal(rec.event, "funnel_account_created");
    assert.equal(rec.source, "funnel");
    assert.equal(rec.distinct_id, distinctId(row));
    assert.equal(rec.ts_ms, row.at);
    assert.deepEqual({ ...rec.props }, { ...sanitizeFunnelProps(row.props), install: INSTALL, visitor: VID });
    assert.equal(rec.props.$lib, undefined);
    assert.equal(rec.props.$geoip_disable, undefined);
    assert.equal(rec.props.historical_migration, undefined);
    assert.equal(rec.props.ua, undefined);
    assert.equal(rec.props.path, "/claim/:id");
    // visitor-only and install-only rows.
    assert.equal(funnelR2Record({ id: "v1", at: 1, event: "web_visit", account: null, install: null, visitor: VID, props: null })!.distinct_id, `v:${VID}`);
    assert.equal(funnelR2Record({ id: "i1", at: 1, event: "install_finished", account: null, install: INSTALL, visitor: null, props: null })!.distinct_id, `i:${INSTALL}`);
    // no distinct_id: skipped.
    assert.equal(funnelR2Record({ id: "n1", at: 1, event: "web_visit", account: null, install: null, visitor: null, props: null }), undefined);
  });

  it("funnelR2Page writes NDJSON.gz, keys by first-last rowid, skips no-id rows, and pages across equal at", async () => {
    const { sql, db } = sqlite();
    const bucket = fakeBucket();
    const day = "2027-01-01";
    const t1 = Date.UTC(2027, 0, 1, 10);
    const t2 = Date.UTC(2027, 0, 1, 11);
    insertRow(db, { id: "a", at: t1, event: "web_visit", visitor: VID, props: { path: "/" } });
    insertRow(db, { id: "b", at: t1, event: "web_visit", props: { path: "/" } });
    insertRow(db, { id: "c", at: t2, event: "account_created", account: 42, visitor: VID, props: { via: "github" } });
    const page1 = await funnelR2Page({ sql, bucket, day, limit: 2 });
    assert.equal(page1.day, day);
    assert.equal(page1.rows, 2);
    assert.equal(page1.events, 1);
    assert.equal(page1.skippedNoId, 1);
    assert.equal(page1.written, 1);
    assert.equal(page1.key, funnelR2Key(day, 1, 2));
    assert.deepEqual(page1.next, { afterAt: t1, afterRowid: 2 });
    assert.equal(page1.done, false);
    const recs1 = await readRecords(bucket, page1.key!);
    assert.equal(recs1.length, 1);
    assert.equal(recs1[0]!.event, "funnel_web_visit");
    assert.equal(recs1[0]!.source, "funnel");
    assert.equal(recs1[0]!.distinct_id, `v:${VID}`);
    assert.equal(recs1[0]!.props.path, "/");
    assert.equal(recs1[0]!.props.$lib, undefined);
    const r2Rows = sql.exec<{ key: string; day: string; source: string; count: number; sums: string }>("SELECT key, day, source, count, sums FROM analytics_r2_objects").toArray();
    assert.equal(r2Rows.length, 1);
    assert.deepEqual({ ...r2Rows[0] }, { key: page1.key, day, source: "funnel", count: 1, sums: "{}" });
    await funnelR2Page({ sql, bucket, day, limit: 2 });
    const rerunRows = sql.exec<{ key: string; day: string; source: string; count: number }>("SELECT key, day, source, count FROM analytics_r2_objects WHERE key = ?", page1.key!).toArray();
    assert.equal(rerunRows.length, 1, "re-running the same page keeps one row");
    assert.equal(rerunRows[0]!.count, 1, "no double count");
    const page2 = await funnelR2Page({ sql, bucket, day, after: page1.next!, limit: 2 });
    assert.equal(page2.rows, 1);
    assert.equal(page2.events, 1);
    assert.equal(page2.skippedNoId, 0);
    assert.equal(page2.written, 1);
    assert.equal(page2.key, funnelR2Key(day, 3, 3));
    assert.equal(page2.done, true);
    const page3 = await funnelR2Page({ sql, bucket, day, after: page2.next!, limit: 2 });
    assert.deepEqual(page3, { day, rows: 0, events: 0, skippedNoId: 0, written: 0, key: null, next: null, done: true });
    assert.equal(bucket.objects.size, 2, "empty page writes no object");
  });

  it("archiveFunnelDay pages with paceMs between pages (not before the first) and re-runs overwrite the same keys", async () => {
    const { sql, db } = sqlite();
    const bucket = fakeBucket();
    const day = "2027-01-01";
    const t = Date.UTC(2027, 0, 1, 10);
    for (let i = 0; i < 3; i++) insertRow(db, { id: `r${i}`, at: t + i, event: "web_visit", visitor: VID, props: { path: "/" } });
    const sleeps: number[] = [];
    const pages: number[] = [];
    const stats = await archiveFunnelDay({ sql, bucket, day, limit: 2, paceMs: 50, sleep: async (ms) => { sleeps.push(ms); }, onPage: (p) => pages.push(p.rows) });
    assert.equal(stats.pages, 2);
    assert.equal(stats.rows, 3);
    assert.equal(stats.events, 3);
    assert.equal(stats.written, 2);
    assert.equal(stats.keys.length, 2);
    assert.deepEqual(sleeps, [50], "one sleep between the two pages, none before the first");
    assert.deepEqual(pages, [2, 1]);
    const keysBefore = [...bucket.objects.keys()].sort();
    const putsBefore = bucket.putCount;
    const again = await archiveFunnelDay({ sql, bucket, day, limit: 2, paceMs: 0, sleep: async () => { throw new Error("must not sleep when paceMs <= 0"); } });
    assert.equal(again.pages, 2);
    assert.deepEqual([...bucket.objects.keys()].sort(), keysBefore, "same keys");
    assert.equal(bucket.objects.size, keysBefore.length, "objects count unchanged");
    assert.equal(bucket.putCount, putsBefore + 2, "overwritten in place");
    assert.equal(FUNNEL_ARCHIVE_PACE_MS, 1100);
    assert.equal(FUNNEL_ARCHIVE_PAGE_SIZE, 500);
  });

  it("funnelLedger counts mirrorable rows only", () => {
    const { sql, db } = sqlite();
    const t = Date.UTC(2027, 0, 1, 10);
    insertRow(db, { id: "a", at: t, event: "web_visit", visitor: VID });
    insertRow(db, { id: "b", at: t, event: "account_created", account: 42 });
    insertRow(db, { id: "c", at: t, event: "web_visit" });
    assert.equal(mirrorableFunnelCount(sql, t - 1, t + 1), 2);
    assert.deepEqual(funnelLedger(sql, t - 1, t + 1), { count: 2, sums: {} });
  });

  it("r2DayRows rides funnel_events_at with no new index and no temp b-tree", async () => {
    const { service, state, restore } = await world();
    try {
      const names = state.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'funnel_events'").all().map((r) => (r as { name: string }).name);
      assert.ok(names.includes("funnel_events_at"), "the (at) index is the one used");
      assert.equal(names.some((n) => /r2|rowid|day/.test(n)), false, `no new cursor index: ${JSON.stringify(names)}`);
      const planOf = (query: string, ...bindings: unknown[]) => state.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as never[])).map((r) => (r as { detail: string }).detail).join(" | ");
      const first = planOf("SELECT rowid, id, at, event, account, install, visitor, props FROM funnel_events WHERE at >= ? AND at < ? ORDER BY at, rowid LIMIT ?", 0, 1000, 10);
      assert.ok(/USING (COVERING )?INDEX funnel_events_at/.test(first), `first page uses the index: ${first}`);
      assert.ok(!/SCAN funnel_events/.test(first) && !/TEMP B-TREE/.test(first), `no scan/sort: ${first}`);
      const later = planOf("SELECT rowid, id, at, event, account, install, visitor, props FROM funnel_events WHERE (at, rowid) > (?, ?) AND at < ? ORDER BY at, rowid LIMIT ?", 1000, 0, 2000, 10);
      assert.ok(/USING (COVERING )?INDEX funnel_events_at/.test(later), `later page uses the index: ${later}`);
      assert.ok(!/SCAN funnel_events/.test(later) && !/TEMP B-TREE/.test(later), `no scan/sort: ${later}`);
      // And the cursor pages correctly across rows sharing one at.
      const sql = state.storage.sql as unknown as Sql;
      for (const [id, at] of [["a", 1000], ["b", 2000], ["c", 2000], ["d", 3000]] as const) {
        state.db.prepare("INSERT INTO funnel_events (id, at, event, account, props, install, visitor) VALUES (?, ?, ?, NULL, NULL, NULL, ?)").run(id, at, "web_visit", VID);
      }
      const p1 = r2DayRows(sql, 0, 10_000, {}, 2);
      assert.deepEqual(p1.map((r) => r.id), ["a", "b"]);
      const p2 = r2DayRows(sql, 0, 10_000, { afterAt: p1[1]!.at, afterRowid: p1[1]!.rowid }, 2);
      assert.deepEqual(p2.map((r) => r.id), ["c", "d"]);
    } finally {
      restore();
    }
  });
});

describe("funnel-r2: admin route and daily cron", () => {
  it("POST /admin/analytics/funnel-r2: auth, method, day validation, off-peak, paging, rate limit, r2_unavailable, idempotency", async () => {
    const { service, bucket, state, restore } = await world();
    try {
      const day = "2027-01-01";
      const t1 = Date.UTC(2027, 0, 1, 10);
      const t2 = Date.UTC(2027, 0, 1, 11);
      insertRow(state.db, { id: "a", at: t1, event: "web_visit", visitor: VID, props: { path: "/" } });
      insertRow(state.db, { id: "b", at: t1, event: "web_visit", props: { path: "/" } });
      insertRow(state.db, { id: "c", at: t2, event: "account_created", account: 42, visitor: VID, props: { via: "github" } });
      insertRow(state.db, { id: "d", at: t2 + 1, event: "key_created", account: 42, visitor: VID, props: {} });

      // 401 without an admin session.
      service.clock.now = Date.UTC(2027, 0,2, 3, 0);
      const unauth = await service.request("POST", "/admin/analytics/funnel-r2", { body: { day } });
      assert.equal(unauth.status, 401);
      const cookie = await adminCookie(service);

      // 405 GET.
      const get = await service.request("GET", "/admin/analytics/funnel-r2", { headers: { cookie } });
      assert.equal(get.status, 405);
      assert.equal(((await get.json()) as { error: { code: string } }).error.code, "method_not_allowed");

      // 400 missing / bad / future-open day.
      const missing = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: {} });
      assert.equal(missing.status, 400);
      const bad = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: { day: "2027-02-31" } });
      assert.equal(bad.status, 400);
      const open = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: { day: "2027-01-02" } });
      assert.equal(open.status, 400);
      assert.match(((await open.json()) as { error: { message: string } }).error.message, /closed UTC day/);

      // 03:00 UTC is off-peak: page 1 with limit=2, then 429 within 1s, then the next page.
      const first = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: { day, limit: 2 } });
      assert.equal(first.status, 200, await first.clone().text());
      const firstBody = (await first.json()) as Record<string, unknown>;
      assert.equal(firstBody.ok, undefined, "the ok field is stripped");
      assert.equal(firstBody.day, day);
      assert.equal(firstBody.rows, 2);
      assert.equal(firstBody.events, 1);
      assert.equal(firstBody.skippedNoId, 1);
      assert.equal(firstBody.written, 1);
      assert.equal(firstBody.key, funnelR2Key(day, 1, 2));
      assert.deepEqual(firstBody.next, { afterAt: t1, afterRowid: 2 });
      assert.equal(firstBody.done, false);
      const recs = await readRecords(bucket, firstBody.key as string);
      assert.equal(recs.length, 1, "skipped no-id row excluded from NDJSON");
      assert.equal(recs[0]!.uuid, buildCapture({ id: "a", at: t1, event: "web_visit", account: null, install: null, visitor: VID, props: { path: "/" } })!.uuid);
      const limited = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: { day, limit: 2 } });
      assert.equal(limited.status, 429);
      assert.equal(((await limited.json()) as { error: { code: string } }).error.code, "rate_limited");
      service.clock.now += FUNNEL_R2_MIN_INTERVAL_MS + 100;
      const next = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: { day, afterAt: t1, afterRowid: 2, limit: 3 } });
      assert.equal(next.status, 200, await next.clone().text());
      const nextBody = (await next.json()) as Record<string, unknown>;
      assert.equal(nextBody.rows, 2);
      assert.equal(nextBody.events, 2);
      assert.equal(nextBody.skippedNoId, 0);
      assert.equal(nextBody.written, 1);
      assert.equal(nextBody.key, funnelR2Key(day, 3, 4));
      assert.equal(nextBody.done, true);
      assert.deepEqual(nextBody.next, { afterAt: t2 + 1, afterRowid: 4 });

      // Idempotent re-request overwrites the same key.
      const keysBefore = [...bucket.objects.keys()].sort();
      const putsBefore = bucket.putCount;
      service.clock.now += FUNNEL_R2_MIN_INTERVAL_MS + 100;
      const again = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie }, body: { day, limit: 2 } });
      assert.equal(again.status, 200);
      assert.deepEqual([...bucket.objects.keys()].sort(), keysBefore);
      assert.equal(bucket.putCount, putsBefore + 1);

      // 409 off_peak outside 00:00-06:00 UTC unless forceNow: true.
      service.clock.now = Date.UTC(2027, 0, 2, 12, 0);
      const noonCookie = await adminCookie(service);
      const offPeak = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie: noonCookie }, body: { day } });
      assert.equal(offPeak.status, 409);
      assert.equal(((await offPeak.json()) as { error: { code: string } }).error.code, "off_peak");
      const forced = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie: noonCookie }, body: { day, forceNow: true, limit: 2 } });
      assert.equal(forced.status, 200, await forced.clone().text());

      // 503 r2_unavailable when no bucket.
      delete service.env.ANALYTICS_R2;
      service.clock.now += FUNNEL_R2_MIN_INTERVAL_MS + 100;
      const unavailable = await service.request("POST", "/admin/analytics/funnel-r2", { headers: { cookie: noonCookie }, body: { day, forceNow: true } });
      assert.equal(unavailable.status, 503);
      assert.equal(((await unavailable.json()) as { error: { code: string } }).error.code, "r2_unavailable");
    } finally {
      restore();
    }
  });

  it("the daily cron archives yesterday's funnel rows before the check; agrees, then posts a funnel mismatch", async () => {
    const { service, bucket, state, directory, restore } = await world();
    try {
      const day1 = Date.UTC(2027, 0, 1, 10);
      insertRow(state.db, { id: "f1", at: day1, event: "web_visit", visitor: VID, props: { path: "/" } });
      insertRow(state.db, { id: "f2", at: day1 + 3_600_000, event: "account_created", account: 42, visitor: VID, props: { via: "github" } });
      insertRow(state.db, { id: "f3", at: day1 + 7_200_000, event: "web_visit", props: { path: "/" } });
      const posts: string[] = [];
      const post = async (text: string) => (posts.push(text), true);
      const zeroSums = Array(11).fill(0);
      const queryWith = (funnelCount: number) => async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const row = body.includes("event LIKE 'funnel_%'") ? [funnelCount, ...zeroSums] : [0, ...zeroSums];
        return new Response(JSON.stringify({ results: [row] }), { status: 200 });
      };
      const at = Date.UTC(2027, 0, 2, 0, 25);
      service.clock.now = at;
      const ph = { key: "k", project: "857154", host: "https://us.posthog.com/api/projects/857154/query/", queryFetch: queryWith(2) as unknown as AnalyticsFetch };
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph, at, 0);
      assert.deepEqual(posts, [], "funnel ledger 2, PostHog 2, R2 2: agrees");
      const keys = [...bucket.objects.keys()];
      assert.equal(keys.length, 1);
      assert.ok(keys[0]!.startsWith("events/dt=2027-01-01/source=funnel/") && keys[0]!.endsWith(".ndjson.gz"), keys[0]);
      const recs = await readRecords(bucket, keys[0]!);
      assert.equal(recs.length, 2, "the no-id row is skipped");
      assert.ok(recs.every((r) => r.source === "funnel" && r.event.startsWith("funnel_")));

      // Next day: PostHog reports a different funnel count -> one mismatch post.
      const day2 = Date.UTC(2027, 0, 2, 10);
      insertRow(state.db, { id: "g1", at: day2, event: "web_visit", visitor: VID, props: { path: "/" } });
      insertRow(state.db, { id: "g2", at: day2 + 3_600_000, event: "account_created", account: 43, visitor: VID, props: { via: "github" } });
      const at2 = Date.UTC(2027, 0, 3, 0, 25);
      service.clock.now = at2;
      const ph2 = { key: "k", project: "857154", host: "https://us.posthog.com/api/projects/857154/query/", queryFetch: queryWith(1) as unknown as AnalyticsFetch };
      await directory.analyticsOutboxCron(service.handlerFetcher, post, ph2, at2, 0);
      assert.equal(posts.length, 1);
      assert.match(posts[0]!, /- funnel: ledger 2, PostHog 1, R2 2/);
    } finally {
      restore();
    }
  });
});
