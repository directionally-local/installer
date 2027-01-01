import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { accountIdOf } from "../src/accounts.js";
import {
  buildCapture,
  buildCaptureFromArchive,
  buildIdentify,
  buildIdentifyFromArchive,
  POSTHOG_BATCH_URL,
  uuidV5,
  type CaptureEvent,
  type FunnelArchiveRecord,
  type FunnelRow,
} from "../src/funnel-posthog.js";
import { funnelR2Record } from "../src/funnel-r2.js";
import { parseArgs, runReplay } from "../scripts/funnel-posthog-r2-replay.mjs";

/**
 * ENG-1231 one-off R2 funnel replay: the archive builders (field-for-field parity with the live
 * builders, identify guards), the flag parser, and runReplay over a fake R2 + PostHog fetch.
 */

const VID = "visitor1234567";
const INSTALL = "a".repeat(32);
const AT = 1_700_000_000_000;

describe("funnel-posthog: archive builders", () => {
  it("buildCaptureFromArchive matches buildCapture field for field for account_created and anonymous web_visit rows", () => {
    const accountRow: FunnelRow = {
      id: "acct:42",
      at: AT,
      event: "account_created",
      account: 42,
      visitor: VID,
      install: INSTALL,
      props: { via: "free_plan", utm_source: "producthunt", ua: "curl/8", path: "/claim/9f3ae2c1d4b84a6e9f0c1d2e3f4a5b6c" },
    };
    const accountRecord = funnelR2Record(accountRow)!;
    assert.deepEqual(buildCaptureFromArchive(accountRecord, { historical: true }), buildCapture(accountRow, { historical: true })!);
    assert.deepEqual(buildCaptureFromArchive(accountRecord), buildCapture(accountRow)!);
    const before = JSON.stringify(accountRecord);
    buildCaptureFromArchive(accountRecord, { historical: true });
    buildIdentifyFromArchive(accountRecord, { historical: true });
    assert.equal(JSON.stringify(accountRecord), before, "record and props are never mutated");

    const visitRow: FunnelRow = { id: "v:visit1", at: AT + 1, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/", utm_source: "hn" } };
    const visitRecord = funnelR2Record(visitRow)!;
    assert.deepEqual(buildCaptureFromArchive(visitRecord, { historical: true }), buildCapture(visitRow, { historical: true })!);
    assert.equal(buildIdentifyFromArchive(visitRecord, { historical: true }), undefined);
  });

  it("buildIdentifyFromArchive matches buildIdentify's properties and distinct_id; uuid is deterministic from the capture uuid", () => {
    const row: FunnelRow = { id: "acct:42", at: AT, event: "account_created", account: 42, visitor: VID, install: null, props: { utm_source: "producthunt", via: "free_plan" } };
    const record = funnelR2Record(row)!;
    const original = buildIdentify(row, { historical: true })!;
    const archived = buildIdentifyFromArchive(record, { historical: true })!;
    assert.equal(archived.event, original.event);
    assert.equal(archived.distinct_id, original.distinct_id);
    assert.equal(archived.timestamp, original.timestamp);
    assert.deepEqual(archived.properties, original.properties);
    assert.equal(archived.uuid, uuidV5("funnel-archive-identify:" + record.uuid));
    assert.notEqual(archived.uuid, original.uuid, "the archive does not keep the row id, so the identify uuid differs by design");
    assert.equal(buildIdentifyFromArchive(record, { historical: true })!.uuid, archived.uuid);
    assert.equal(archived.properties.$anon_distinct_id, `v:${VID}`);
    assert.deepEqual(archived.properties.$set, { signup_at: new Date(AT).toISOString() });
    assert.deepEqual(archived.properties.$set_once, { first_touch_channel: "producthunt" });
    assert.equal(archived.properties.$lib, "dl-server");
    assert.equal(archived.properties.$geoip_disable, true);
    assert.equal(archived.properties.historical_migration, true);
    assert.equal(buildIdentifyFromArchive(record)!.properties.historical_migration, undefined);
  });

  it("buildIdentifyFromArchive guards: other events, non-acct distinct_id, missing visitor, empty utm_source", () => {
    const base: FunnelArchiveRecord = { uuid: "u1", event: "funnel_account_created", distinct_id: accountIdOf(42), ts_ms: AT, props: { visitor: VID, utm_source: "producthunt" } };
    assert.ok(buildIdentifyFromArchive(base));
    assert.equal(buildIdentifyFromArchive({ ...base, event: "funnel_web_visit" }), undefined);
    for (const distinct_id of [`v:${VID}`, `i:${INSTALL}`, "acct_", "acct_ABC", "acct_0", "acct_zzzzzzzzzzzz", ""]) {
      assert.equal(buildIdentifyFromArchive({ ...base, distinct_id }), undefined, distinct_id);
    }
    assert.equal(buildIdentifyFromArchive({ ...base, props: null }), undefined);
    assert.equal(buildIdentifyFromArchive({ ...base, props: {} }), undefined);
    assert.equal(buildIdentifyFromArchive({ ...base, props: { visitor: "" } }), undefined);
    assert.equal(buildIdentifyFromArchive({ ...base, props: { visitor: 42 } }), undefined);
    const noUtm = buildIdentifyFromArchive({ ...base, props: { visitor: VID, utm_source: "" } })!;
    assert.ok(noUtm);
    assert.equal(noUtm.properties.$set_once, undefined);
    const noUtm2 = buildIdentifyFromArchive({ ...base, props: { visitor: VID, utm_source: 42 } })!;
    assert.equal(noUtm2.properties.$set_once, undefined);
    assert.equal(buildCaptureFromArchive({ ...base, uuid: "" }), undefined);
    assert.equal(buildCaptureFromArchive({ ...base, event: "" }), undefined);
    assert.equal(buildCaptureFromArchive({ ...base, distinct_id: "" }), undefined);
    for (const ts_ms of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(buildCaptureFromArchive({ ...base, ts_ms }), undefined, String(ts_ms));
      assert.equal(buildIdentifyFromArchive({ ...base, ts_ms }), undefined, String(ts_ms));
    }
  });
});

describe("funnel-posthog-r2-replay: flags", () => {
  it("parses defaults and flags, clamps batch size, rejects bad values and unknown flags", () => {
    const a = parseArgs(["--day=2026-11-16"]);
    assert.deepEqual(a, { day: "2026-11-16", bucket: "dl-analytics-raw", dryRun: false, paceMs: 250, batchSize: 200 });
    const b = parseArgs(["--day", "2026-12-31", "--bucket=my-bucket", "--dry-run", "--pace-ms=0", "--batch-size=1000"]);
    assert.equal(b.day, "2026-12-31");
    assert.equal(b.bucket, "my-bucket");
    assert.equal(b.dryRun, true);
    assert.equal(b.paceMs, 0);
    assert.equal(b.batchSize, 500);
    assert.equal(parseArgs(["--day=2026-11-16", "--batch-size=0"]).batchSize, 1);
    assert.equal(parseArgs(["--day=2026-11-16", "--batch-size=-5"]).batchSize, 1);
    assert.throws(() => parseArgs([]), /--day/);
    for (const bad of ["2026-02-31", "2026-13-01", "2026-1-1", "2026-11-16T00:00:00Z", ""]) {
      assert.throws(() => parseArgs([`--day=${bad}`]), /--day/, bad);
    }
    assert.throws(() => parseArgs(["--day=2026-11-16", "--bogus"]), /unknown/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--pace-ms=-1"]), /--pace-ms/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--pace-ms=abc"]), /--pace-ms/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--pace-ms=Infinity"]), /--pace-ms/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--pace-ms="]), /--pace-ms/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--batch-size=abc"]), /--batch-size/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--batch-size="]), /--batch-size/);
    assert.throws(() => parseArgs(["--day=2026-11-16", "--bucket="]), /--bucket/);
  });
});

interface FakeObject {
  key: string;
  records?: FunnelArchiveRecord[];
  raw?: string;
  bytes?: Uint8Array;
}

interface Call {
  kind: "list" | "get" | "post";
  url: string;
  at: number;
  headers?: Record<string, string>;
  body?: any;
}

function makeWorld(objects: FakeObject[], opts: { listInfo?: Record<string, unknown>; listPages?: Array<{ result: Array<{ key: string }>; result_info?: Record<string, unknown> }>; failPost?: (postIndex: number) => boolean } = {}) {
  const calls: Call[] = [];
  let now = 0;
  const sleeps: number[] = [];
  const sleepMs = async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  };
  const nowFn = () => now;
  let postCount = 0;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const at = now;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (url.includes("/r2/buckets/") && url.includes("/objects?prefix=")) {
      calls.push({ kind: "list", url, at, headers });
      if (opts.listPages) {
        const cursor = new URL(url).searchParams.get("cursor");
        const idx = cursor === null ? 0 : Number(cursor.replace(/^c/, ""));
        const page = opts.listPages[idx];
        if (!page) return Response.json({ success: true, result: [], result_info: { is_truncated: false, per_page: 1000 } });
        return Response.json({ success: true, result: page.result, result_info: page.result_info ?? { is_truncated: false, per_page: 1000 } });
      }
      const result = objects.map((o) => ({ key: o.key }));
      return Response.json({ success: true, result, result_info: opts.listInfo ?? { count: result.length, per_page: 1000, total_count: result.length } });
    }
    if (url.includes("/r2/buckets/") && url.includes("/objects/")) {
      calls.push({ kind: "get", url, at, headers });
      const encoded = url.slice(url.indexOf("/objects/") + "/objects/".length);
      const key = decodeURIComponent(encoded);
      const obj = objects.find((o) => o.key === key);
      if (!obj) return new Response("not found", { status: 404 });
      const bytes = obj.bytes ?? gzipSync(Buffer.from(obj.raw ?? (obj.records ?? []).map((r) => JSON.stringify(r)).join("\n") + "\n"));
      const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return new Response(body, { status: 200 });
    }
    if (url === POSTHOG_BATCH_URL) {
      const body = JSON.parse(String(init?.body));
      calls.push({ kind: "post", url, at, headers, body });
      postCount += 1;
      if (opts.failPost?.(postCount)) return new Response("err", { status: 500 });
      return Response.json({ status: "Ok" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { calls, fetchImpl, sleepMs, now: nowFn, sleeps };
}

describe("funnel-posthog-r2-replay: runReplay", () => {
  it("replays sorted objects, dedupes uuids across the day, sends historical batches with identify, paces POSTs, never logs tokens", async () => {
    const day = "2026-11-16";
    const accountRow: FunnelRow = { id: "acct:42", at: AT, event: "account_created", account: 42, visitor: VID, install: null, props: { utm_source: "producthunt", via: "free_plan" } };
    const visitRow: FunnelRow = { id: "v:visit1", at: AT + 1000, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/" } };
    const accountRecord = funnelR2Record(accountRow)!;
    const visitRecord = funnelR2Record(visitRow)!;
    const keyA = `events/dt=${day}/source=funnel/1-2.ndjson.gz`;
    const keyB = `events/dt=${day}/source=funnel/3-4.ndjson.gz`;
    const world = makeWorld([
      { key: keyB, records: [visitRecord, accountRecord] },
      { key: keyA, records: [accountRecord] },
      { key: `events/dt=${day}/source=req/9-9.ndjson.gz`, records: [visitRecord] },
    ]);
    const lines: string[] = [];
    const stats = await runReplay({
      day,
      bucket: "dl-analytics-raw",
      accountId: "acct-id",
      apiToken: "cf_secret",
      token: "phc_secret",
      batchSize: 2,
      paceMs: 250,
      fetchImpl: world.fetchImpl as unknown as typeof fetch,
      now: world.now,
      sleepMs: world.sleepMs,
      onProgress: (line: string) => lines.push(line),
    });
    assert.equal(stats.stopped, undefined);
    assert.equal(stats.objects, 2);
    assert.equal(stats.rows, 3);
    assert.equal(stats.events, 3, "account capture + identify + web_visit capture");
    assert.equal(stats.identifies, 1);
    assert.equal(stats.duplicates, 2, "duplicate account_created capture and identify skipped");
    assert.equal(stats.batches, 2, "object A: 2 events in 1 batch; object B: 1 event in 1 batch");
    assert.equal(stats.sent, 3);
    assert.equal(stats.dryRun, false);
    const listCall = world.calls.find((c) => c.kind === "list")!;
    assert.ok(listCall.url.includes(`prefix=events/dt=${day}/source=funnel/`), listCall.url);
    const gets = world.calls.filter((c) => c.kind === "get");
    assert.deepEqual(
      gets.map((c) => decodeURIComponent(c.url.slice(c.url.indexOf("/objects/") + "/objects/".length))),
      [keyA, keyB],
      "sorted key order, only funnel keys",
    );
    for (const call of world.calls.filter((c) => c.kind === "list" || c.kind === "get")) {
      assert.equal(call.headers?.authorization, "Bearer cf_secret");
    }
    const posts = world.calls.filter((c) => c.kind === "post");
    assert.equal(posts.length, 2);
    for (const post of posts) {
      assert.equal(post.url, POSTHOG_BATCH_URL);
      assert.equal(post.body.historical_migration, true);
      for (const event of post.body.batch) {
        assert.equal(event.properties.historical_migration, true);
        assert.equal(event.properties.$lib, "dl-server");
        assert.equal(event.properties.$geoip_disable, true);
      }
    }
    const allEvents = posts.flatMap((p) => p.body.batch) as CaptureEvent[];
    assert.deepEqual(allEvents.map((e) => e.event).sort(), ["$identify", "funnel_account_created", "funnel_web_visit"]);
    const identify = allEvents.find((e) => e.event === "$identify")!;
    assert.equal(identify.distinct_id, accountIdOf(42));
    assert.equal(identify.properties.$anon_distinct_id, `v:${VID}`);
    assert.deepEqual(identify.properties.$set, { signup_at: new Date(AT).toISOString() });
    assert.deepEqual(identify.properties.$set_once, { first_touch_channel: "producthunt" });
    assert.ok(posts[1]!.at - posts[0]!.at >= 250, `gap ${posts[1]!.at - posts[0]!.at}`);
    assert.equal(lines.length, 3, "one per object plus summary");
    assert.ok(lines[0]!.includes(keyA) && lines[0]!.includes("rows 1") && lines[0]!.includes("events 2") && lines[0]!.includes("identifies 1") && lines[0]!.includes("duplicates 0") && lines[0]!.includes("batches 1"), lines[0]);
    assert.ok(lines[1]!.includes(keyB) && lines[1]!.includes("rows 2") && lines[1]!.includes("events 1") && lines[1]!.includes("duplicates 2"), lines[1]);
    assert.ok(lines[2]!.startsWith("done: day 2026-11-16") && lines[2]!.includes("objects 2") && lines[2]!.includes("rows 3") && lines[2]!.includes("events 3") && lines[2]!.includes("identifies 1") && lines[2]!.includes("duplicates 2") && lines[2]!.includes("batches 2") && lines[2]!.includes("sent 3") && lines[2]!.includes("dry-run false"), lines[2]);
    assert.ok(!JSON.stringify(lines).includes("phc_secret") && !JSON.stringify(lines).includes("cf_secret"));
  });

  it("retries a failed batch once after 5s, then stops with batch_failed", async () => {
    const day = "2026-11-16";
    const row: FunnelRow = { id: "v:visit1", at: AT, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/" } };
    const key = `events/dt=${day}/source=funnel/1-1.ndjson.gz`;
    const world = makeWorld([{ key, records: [funnelR2Record(row)!] }], { failPost: () => true });
    const lines: string[] = [];
    const stats = await runReplay({
      day,
      accountId: "acct-id",
      apiToken: "cf_secret",
      token: "phc_secret",
      batchSize: 200,
      paceMs: 250,
      fetchImpl: world.fetchImpl as unknown as typeof fetch,
      now: world.now,
      sleepMs: world.sleepMs,
      onProgress: (line: string) => lines.push(line),
    });
    assert.equal(stats.stopped, "batch_failed");
    assert.equal(stats.failedBatches, 2);
    assert.equal(stats.batches, 0);
    assert.equal(stats.sent, 0);
    assert.equal(world.calls.filter((c) => c.kind === "post").length, 2);
    assert.ok(world.sleeps.includes(5000), JSON.stringify(world.sleeps));
    assert.ok(lines.some((l) => l.startsWith("STOPPED (batch_failed): day 2026-11-16")), JSON.stringify(lines));
  });

  it("retries a failed batch once and continues when the retry succeeds", async () => {
    const day = "2026-11-16";
    const row: FunnelRow = { id: "v:visit1", at: AT, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/" } };
    const key = `events/dt=${day}/source=funnel/1-1.ndjson.gz`;
    const world = makeWorld([{ key, records: [funnelR2Record(row)!] }], { failPost: (n) => n === 1 });
    const stats = await runReplay({
      day,
      accountId: "acct-id",
      apiToken: "cf_secret",
      token: "phc_secret",
      fetchImpl: world.fetchImpl as unknown as typeof fetch,
      now: world.now,
      sleepMs: world.sleepMs,
    });
    assert.equal(stats.stopped, undefined);
    assert.equal(stats.failedBatches, 1);
    assert.equal(stats.batches, 1);
    assert.equal(stats.sent, 1);
    assert.equal(world.calls.filter((c) => c.kind === "post").length, 2);
  });

  it("stops with an error naming the object key and line number on malformed NDJSON or bad gzip", async () => {
    const day = "2026-11-16";
    const key = `events/dt=${day}/source=funnel/1-1.ndjson.gz`;
    const good = JSON.stringify(funnelR2Record({ id: "v:visit1", at: AT, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/" } })!);
    const world = makeWorld([{ key, raw: `${good}\n{not json}\n` }]);
    await assert.rejects(
      () => runReplay({ day, accountId: "acct-id", apiToken: "cf_secret", token: "phc_secret", fetchImpl: world.fetchImpl as unknown as typeof fetch, now: world.now, sleepMs: world.sleepMs }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(key), error.message);
        assert.ok(error.message.includes("line 2"), error.message);
        return true;
      },
    );
    const invalid = makeWorld([{ key, raw: `${JSON.stringify({ uuid: "u", event: "funnel_web_visit", ts_ms: AT })}\n` }]);
    await assert.rejects(
      () => runReplay({ day, accountId: "acct-id", apiToken: "cf_secret", token: "phc_secret", fetchImpl: invalid.fetchImpl as unknown as typeof fetch, now: invalid.now, sleepMs: invalid.sleepMs }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(key), error.message);
        assert.ok(error.message.includes("line 1"), error.message);
        return true;
      },
    );
    const badGzip = makeWorld([{ key, bytes: new Uint8Array([1, 2, 3, 4]) }]);
    await assert.rejects(
      () => runReplay({ day, accountId: "acct-id", apiToken: "cf_secret", token: "phc_secret", fetchImpl: badGzip.fetchImpl as unknown as typeof fetch, now: badGzip.now, sleepMs: badGzip.sleepMs }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(key), error.message);
        return true;
      },
    );
  });

  it("dry run sends no HTTP to PostHog and needs no token", async () => {
    const day = "2026-11-16";
    const row: FunnelRow = { id: "acct:42", at: AT, event: "account_created", account: 42, visitor: VID, install: null, props: { utm_source: "producthunt" } };
    const key = `events/dt=${day}/source=funnel/1-1.ndjson.gz`;
    const world = makeWorld([{ key, records: [funnelR2Record(row)!] }]);
    const lines: string[] = [];
    const stats = await runReplay({
      day,
      accountId: "acct-id",
      apiToken: "cf_secret",
      token: "",
      dryRun: true,
      fetchImpl: world.fetchImpl as unknown as typeof fetch,
      now: world.now,
      sleepMs: world.sleepMs,
      onProgress: (line: string) => lines.push(line),
    });
    assert.equal(stats.dryRun, true);
    assert.equal(stats.stopped, undefined);
    assert.equal(stats.events, 2);
    assert.equal(stats.identifies, 1);
    assert.equal(stats.batches, 0);
    assert.equal(stats.sent, 0);
    assert.equal(world.calls.filter((c) => c.kind === "post").length, 0);
    assert.ok(lines[lines.length - 1]!.includes("dry-run true"), lines[lines.length - 1]);
  });

  it("pages through R2 list cursors until complete and fails loudly when a truncated list has no cursor", async () => {
    const day = "2026-11-16";
    const keyA = `events/dt=${day}/source=funnel/1-1.ndjson.gz`;
    const keyB = `events/dt=${day}/source=funnel/2-2.ndjson.gz`;
    const row: FunnelRow = { id: "v:visit1", at: AT, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/" } };
    const world = makeWorld(
      [
        { key: keyA, records: [funnelR2Record(row)!] },
        { key: keyB, records: [funnelR2Record(row)!] },
      ],
      {
        listPages: [
          { result: [{ key: keyA }], result_info: { is_truncated: true, cursor: "c1", per_page: 1000 } },
          { result: [{ key: keyB }], result_info: { is_truncated: false, per_page: 1000 } },
        ],
      },
    );
    const stats = await runReplay({
      day,
      accountId: "acct-id",
      apiToken: "cf_secret",
      token: "phc_secret",
      dryRun: true,
      fetchImpl: world.fetchImpl as unknown as typeof fetch,
      now: world.now,
      sleepMs: world.sleepMs,
    });
    assert.equal(stats.stopped, undefined);
    assert.equal(stats.objects, 2, "objects from both list pages");
    assert.equal(stats.rows, 2);
    assert.equal(stats.duplicates, 1, "same record uuids deduped across the two objects");
    const lists = world.calls.filter((c) => c.kind === "list");
    assert.equal(lists.length, 2, "followed the cursor");
    assert.ok(lists[0]!.url.includes("per_page=1000"), lists[0]!.url);
    assert.ok(lists[0]!.url.includes(`prefix=events/dt=${day}/source=funnel/`), lists[0]!.url);
    assert.ok(!lists[0]!.url.includes("cursor="), lists[0]!.url);
    assert.ok(lists[1]!.url.includes("cursor=c1"), lists[1]!.url);

    const noCursor = makeWorld([{ key: keyA, records: [] }], { listInfo: { is_truncated: true, count: 1, per_page: 1000 } });
    await assert.rejects(
      () => runReplay({ day, accountId: "acct-id", apiToken: "cf_secret", token: "phc_secret", fetchImpl: noCursor.fetchImpl as unknown as typeof fetch, now: noCursor.now, sleepMs: noCursor.sleepMs }),
      /truncated/,
    );
    const world2 = makeWorld([{ key: keyA, records: [] }], { listInfo: { count: 1, per_page: 1, total_count: 2 } });
    await assert.rejects(
      () => runReplay({ day, accountId: "acct-id", apiToken: "cf_secret", token: "phc_secret", fetchImpl: world2.fetchImpl as unknown as typeof fetch, now: world2.now, sleepMs: world2.sleepMs }),
      /truncated/,
    );
  });
});
