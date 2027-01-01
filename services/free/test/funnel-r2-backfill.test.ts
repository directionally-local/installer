import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_INTERVAL_MS, PAGE_SIZE, MAX_PAGE_SIZE, isOffPeak, parseArgs, readAdminBearer, runBackfill } from "../scripts/funnel-r2-backfill.mjs";

/**
 * ENG-1259 backfill script (services/free/scripts/funnel-r2-backfill.mjs): flag parsing, the
 * (at, rowid) cursor paging, the >=1.1 s pace between requests, the stop reasons (off_peak,
 * admin_reports_off, 5xx, bad JSON) and the final totals.
 */

const DAY = "2027-01-01";
const ROWS = [1000, 2000, 3000, 4000, 5000].map((at, i) => ({ rowid: i + 1, at }));

function fakeWorld(opts: { pageSize?: number } = {}) {
  const calls: Array<{ url: string; at: number; body: any; headers: Record<string, string> }> = [];
  let now = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const at = now;
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url: String(url), at, body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const afterAt = body.afterAt;
    const afterRowid = body.afterRowid ?? 0;
    const after = afterAt === undefined ? ROWS : ROWS.filter((r) => r.at > afterAt || (r.at === afterAt && r.rowid > afterRowid));
    const limit = Math.min(Number(body.limit) || PAGE_SIZE, opts.pageSize ?? PAGE_SIZE);
    const page = after.slice(0, limit);
    const last = page[page.length - 1]!;
    return Response.json({
      day: body.day,
      rows: page.length,
      events: page.length,
      skippedNoId: 0,
      written: page.length > 0 ? 1 : 0,
      key: page.length > 0 ? `events/dt=${body.day}/source=funnel/${page[0]!.rowid}-${last.rowid}.ndjson.gz` : null,
      next: last ? { afterAt: last.at, afterRowid: last.rowid } : null,
      done: page.length < limit,
    });
  };
  const sleepMs = async (ms: number) => { now += ms; };
  return { calls, fetchImpl, sleepMs, now: () => now };
}

describe("funnel-r2-backfill: flags and auth", () => {
  it("parses the flags, requires --day, validates the date and rejects unknown flags or a cursor without afterAt", () => {
    const a = parseArgs(["--day=2027-01-01"]);
    assert.equal(a.day, DAY);
    assert.equal(a.apiBase, "https://free.directionallylocal.com");
    assert.equal(a.tokenFile, "/root/work/secrets/admin-tok.json");
    assert.equal(a.pageSize, PAGE_SIZE);
    assert.equal(a.forceNow, false);
    const b = parseArgs(["--day=2027-01-01", "--api-base=https://free.test/", "--start-after-at=2000", "--start-after-rowid=2", "--page-size=1000", "--force-now"]);
    assert.equal(b.apiBase, "https://free.test");
    assert.equal(b.startAfterAt, 2000);
    assert.equal(b.startAfterRowid, 2);
    assert.equal(b.pageSize, MAX_PAGE_SIZE);
    assert.equal(b.forceNow, true);
    assert.throws(() => parseArgs([]), /day is required/);
    assert.throws(() => parseArgs(["--day=2027-02-31"]), /UTC date/);
    assert.throws(() => parseArgs(["--day=2027-1-1"]), /UTC date/);
    assert.throws(() => parseArgs(["--day=2027-01-01", "--bogus"]), /unknown argument/);
    assert.throws(() => parseArgs(["--day=2027-01-01", "--start-after-rowid=2"]), /needs --start-after-at/);
    assert.throws(() => parseArgs(["--day=2027-01-01", "--start-after-at=-1"]), /start-after-at/);
    assert.throws(() => parseArgs(["--day=2027-01-01", "--start-after-at=2000", "--start-after-rowid=-1"]), /start-after-rowid/);
    assert.throws(() => parseArgs(["--day=2027-01-01", "--page-size=0"]), /page-size/);
  });

  it("re-exports isOffPeak and readAdminBearer from the PostHog backfill script", () => {
    assert.equal(isOffPeak(new Date("2027-01-01T03:00:00Z")), true);
    assert.equal(isOffPeak(new Date("2027-01-01T12:00:00Z")), false);
    const dir = mkdtempSync(join(tmpdir(), "eng1259-"));
    const file = join(dir, "admin-tok.json");
    writeFileSync(file + ".session", JSON.stringify({ access_token: "tok-abc", expires_at: 2000 }));
    assert.equal(readAdminBearer(file, 1000 * 1000), "tok-abc");
    assert.throws(() => readAdminBearer(file, 1999 * 1000 + 500_000), /expired/);
    assert.throws(() => readAdminBearer(join(dir, "nope.json"), 1000), /no cached admin session/);
  });
});

describe("funnel-r2-backfill: one pass", () => {
  it("POSTs /admin/analytics/funnel-r2 with day/cursor/limit, paces >=1.1s, and reports totals", async () => {
    const world = fakeWorld();
    const lines: string[] = [];
    const stats = await runBackfill({
      apiBase: "https://free.test",
      bearer: "adm",
      day: DAY,
      fetchImpl: world.fetchImpl as never,
      sleepMs: world.sleepMs,
      now: world.now,
      pageSize: 2,
      minIntervalMs: MIN_INTERVAL_MS,
      onProgress: (line: string) => lines.push(line),
    });
    assert.equal(stats.day, DAY);
    assert.equal(stats.pages, 3);
    assert.equal(stats.rows, 5);
    assert.equal(stats.events, 5);
    assert.equal(stats.skippedNoId, 0);
    assert.equal(stats.written, 3);
    assert.equal(stats.stopped, undefined);
    assert.deepEqual(stats.cursor, { afterAt: 5000, afterRowid: 5 });
    assert.equal(world.calls.length, 3);
    for (const call of world.calls) {
      assert.equal(call.url, "https://free.test/admin/analytics/funnel-r2");
      assert.equal(call.headers.authorization, "Bearer adm");
      assert.equal(call.headers["content-type"], "application/json");
      assert.equal(call.headers["user-agent"], "dl-admin/1");
      assert.equal(call.body.day, DAY);
      assert.equal(call.body.limit, 2);
    }
    assert.deepEqual(world.calls[0]!.body, { day: DAY, limit: 2 });
    assert.deepEqual(world.calls[1]!.body, { day: DAY, limit: 2, afterAt: 2000, afterRowid: 2 });
    assert.deepEqual(world.calls[2]!.body, { day: DAY, limit: 2, afterAt: 4000, afterRowid: 4 });
    for (let i = 1; i < world.calls.length; i++) {
      assert.ok(world.calls[i]!.at - world.calls[i - 1]!.at >= MIN_INTERVAL_MS, "at least 1100ms between requests");
    }
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "page 1: rows 2, events 2, written 1, skipped-no-id 0, cursor afterAt=2000 afterRowid=2");
    assert.equal(lines[2], "page 3: rows 5, events 5, written 3, skipped-no-id 0, cursor afterAt=5000 afterRowid=5");
  });

  it("--force-now adds forceNow: true to the body", async () => {
    const world = fakeWorld();
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", day: DAY, fetchImpl: world.fetchImpl as never, sleepMs: world.sleepMs, now: world.now, pageSize: 10, forceNow: true });
    assert.equal(world.calls[0]!.body.forceNow, true);
    const world2 = fakeWorld();
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", day: DAY, fetchImpl: world2.fetchImpl as never, sleepMs: world2.sleepMs, now: world2.now, pageSize: 10 });
    assert.equal(world2.calls[0]!.body.forceNow, undefined);
  });

  it("stops with the cursor on 409 off_peak, 503 admin_reports_off, 503, 502 and bad JSON", async () => {
    const stopOn = async (status: number, body: unknown, expected: string) => {
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        if (calls === 2) return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
        return Response.json({ day: DAY, rows: 2, events: 2, skippedNoId: 0, written: 1, key: "k", next: { afterAt: 2000, afterRowid: 2 }, done: false });
      };
      const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", day: DAY, fetchImpl: fetchImpl as never, sleepMs: async () => {}, now: () => 0, pageSize: 2 });
      assert.equal(stats.stopped, expected);
      assert.equal(stats.pages, 1);
      assert.deepEqual(stats.cursor, { afterAt: 2000, afterRowid: 2 });
    };
    await stopOn(409, { error: { code: "off_peak" } }, "off_peak");
    await stopOn(503, { error: { code: "admin_reports_off" } }, "admin_reports_off");
    await stopOn(503, { error: { code: "other" } }, "http_503");
    await stopOn(502, "bad gateway", "http_502");
    await stopOn(200, "not json", "bad_json");
  });

  it("stops when the off-peak window closes mid-run", async () => {
    let checks = 0;
    const world = fakeWorld();
    const stats = await runBackfill({
      apiBase: "https://free.test",
      bearer: "adm",
      day: DAY,
      fetchImpl: world.fetchImpl as never,
      sleepMs: world.sleepMs,
      now: world.now,
      pageSize: 2,
      offPeakCheck: () => checks++ < 1,
    });
    assert.equal(stats.stopped, "off_peak");
    assert.equal(stats.pages, 1);
    assert.deepEqual(stats.cursor, { afterAt: 2000, afterRowid: 2 });
  });

  it("stops on a fetch throw with edge_error", async () => {
    const stats = await runBackfill({
      apiBase: "https://free.test",
      bearer: "adm",
      day: DAY,
      fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as never,
      sleepMs: async () => {},
      now: () => 0,
    });
    assert.equal(stats.stopped, "edge_error");
    assert.equal(stats.pages, 0);
  });
});
