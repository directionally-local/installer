import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOffPeak, parseArgs, PAGE_SIZE, MIN_INTERVAL_MS, readAdminBearer, runBackfill } from "../scripts/funnel-posthog-backfill.mjs";

/**
 * ENG-1231 backfill script (services/free/scripts/funnel-posthog-backfill.mjs): flag parsing, the
 * (at, id) cursor paging, historical_migration at top level and per event, the throttle (>=1.1 s
 * between any two HTTP calls), the one retry on a failed batch, and no token in any log line.
 */

const ROWS = [
  { rowid: 1, id: "a", at: 1000, event: "web_visit", account: null, install: null, visitor: "visitor1234567", props: { path: "/" } },
  { rowid: 2, id: "b", at: 2000, event: "account_created", account: 42, install: null, visitor: "visitor1234567", props: null },
  { rowid: 3, id: "c", at: 3000, event: "install_finished", account: null, install: "a".repeat(32), visitor: null, props: { os: "linux", result: "ok", ua: "curl" } },
];

function fakeWorld(opts: { pageSize?: number; failFirstBatch?: boolean } = {}) {
  const calls: Array<{ kind: "get" | "post"; url: string; at: number; body?: any }> = [];
  let now = 0;
  let failNext = opts.failFirstBatch ?? false;
  // The script records the call time after its sleep; stamp each call with its own time here
  // (fake timers start at 0, where -Infinity-derived waits are exact).
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const at = now;
    if (String(url).includes("/admin/funnel/rows")) {
      calls.push({ kind: "get", url: String(url), at });
      const u = new URL(String(url));
      const afterAt = u.searchParams.get("afterAt");
      const afterRowid = Number(u.searchParams.get("afterRowid") ?? "0");
      const limit = Number(u.searchParams.get("limit"));
      const after = afterAt === null ? ROWS : ROWS.filter((r) => r.at > Number(afterAt) || (r.at === Number(afterAt) && r.rowid > afterRowid));
      return Response.json({ rows: after.slice(0, Math.min(limit, opts.pageSize ?? 2)) });
    }
    const body = JSON.parse(String(init?.body));
    calls.push({ kind: "post", url: String(url), at, body });
    if (failNext) { failNext = false; return new Response("err", { status: 500 }); }
    return Response.json({ status: "Ok" });
  };
  const sleepMs = async (ms: number) => { now += ms; };
  // runBackfill's clock and the fetch see the same fake time (fetch is called right after pace()).
  return { calls, fetchImpl, sleepMs, now: () => now };
}

describe("funnel-posthog-backfill: flags and auth", () => {
  it("parses the flags and rejects unknown ones or a cursor without afterAt", () => {
    const a = parseArgs(["--api-base=https://free.test/", "--start-after-at=2000", "--start-after-rowid=2", "--dry-run"]);
    assert.equal(a.apiBase, "https://free.test");
    assert.equal(a.startAfterAt, 2000);
    assert.equal(a.startAfterRowid, 2);
    assert.equal(a.dryRun, true);
    assert.throws(() => parseArgs(["--bogus"]));
    assert.throws(() => parseArgs(["--start-after-rowid=2"]));
    assert.throws(() => parseArgs(["--start-after-at=2000", "--start-after-rowid=-1"]));
  });

  it("reads the cached admin bearer from the .session file and refuses a missing or expired one", () => {
    const dir = mkdtempSync(join(tmpdir(), "eng1231-"));
    const file = join(dir, "admin-tok.json");
    writeFileSync(file + ".session", JSON.stringify({ access_token: "tok-abc", expires_at: 2000 }));
    assert.equal(readAdminBearer(file, 1000 * 1000), "tok-abc");
    assert.throws(() => readAdminBearer(file, 1999 * 1000 + 500_000), /expired/);
    assert.throws(() => readAdminBearer(join(dir, "nope.json"), 1000), /no cached admin session/);
  });
});

describe("funnel-posthog-backfill: guards (Ash review)", () => {
  it("stops on the first 5xx (503 gets its own reason), reports the cursor it reached, and sends nothing for that page", async () => {
    let calls = 0;
    const posts: any[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (String(url).includes("/admin/funnel/rows")) {
        calls += 1;
        if (calls === 2) return new Response(JSON.stringify({ error: { code: "admin_reports_off" } }), { status: 503 });
        return Response.json({ rows: ROWS.slice(0, 2) });
      }
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "Ok" });
    };
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: fetchImpl as any, sleepMs: async () => {}, now: () => 0, pageSize: 2 });
    assert.equal(stats.stopped, "admin_reports_off");
    assert.equal(stats.pages, 1);
    assert.equal(stats.sent, 3, "first page only: web_visit, account_created and its $identify");
    assert.deepEqual(stats.cursor, { afterAt: 2000, afterRowid: 2 }, "resume point is the last stored row");
    assert.equal(posts.length, 1);
    const w = fakeWorld({ pageSize: 2 });
    const world502 = { ...w, fetchImpl: async (url: string, init?: RequestInit) => (String(url).includes("/admin/funnel/rows") && String(url).includes("afterAt") ? new Response("bad gateway", { status: 502 }) : w.fetchImpl(url, init)) };
    const s2 = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: world502.fetchImpl as any, sleepMs: async () => {}, pageSize: 2 });
    assert.equal(s2.stopped, "http_502");
    assert.equal(s2.pages, 1);
    assert.deepEqual(s2.cursor, { afterAt: 2000, afterRowid: 2 });
  });

  it("clamps page size to 500 and refuses the window outside 00:00-06:00 UTC", async () => {
    const a = parseArgs(["--page-size=1000"]);
    assert.equal(a.pageSize, 500);
    assert.throws(() => parseArgs(["--page-size=0"]));
    assert.equal(isOffPeak(new Date("2027-01-01T03:30:00Z")), true);
    assert.equal(isOffPeak(new Date("2027-01-01T00:00:00Z")), true);
    assert.equal(isOffPeak(new Date("2027-01-01T05:59:59Z")), true);
    assert.equal(isOffPeak(new Date("2027-01-01T06:00:00Z")), false);
    assert.equal(isOffPeak(new Date("2027-01-01T12:00:00Z")), false);
    const w = fakeWorld({ pageSize: 10 });
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "", fetchImpl: w.fetchImpl as any, sleepMs: async () => {}, offPeakCheck: () => false });
    assert.equal(stats.stopped, "off_peak");
    assert.equal(stats.pages, 0);
  });

  it("stops if the off-peak window closes mid-run", async () => {
    // The window is open for the first page (rows a, b of 3 with page size 2) and closed when the
    // loop comes back for page 2: stop after page 1.
    let checks = 0;
    const w = fakeWorld({ pageSize: 2 });
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "", fetchImpl: w.fetchImpl as any, sleepMs: async () => {}, pageSize: 2, offPeakCheck: () => checks++ < 1 });
    assert.equal(stats.stopped, "off_peak");
    assert.equal(stats.pages, 1);
    assert.deepEqual(stats.cursor, { afterAt: 2000, afterRowid: 2 });
  });
});

describe("funnel-posthog-backfill: one pass", () => {
  it("pages by (at, id), sends historical batches, stitches $identify, throttles >=1.1s between calls, no token in logs", async () => {
    const world = fakeWorld();
    const lines: string[] = [];
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: world.fetchImpl as any, sleepMs: world.sleepMs, now: world.now, pageSize: 2, minIntervalMs: MIN_INTERVAL_MS, onProgress: (l: string) => lines.push(l) });
    assert.equal(stats.pages, 2);
    assert.equal(stats.rows, 3);
    assert.equal(stats.sent, 4, "3 events + 1 $identify");
    assert.equal(stats.identified, 1);
    assert.equal(stats.failedBatches, 0);
    // Every two consecutive HTTP calls are at least minIntervalMs apart — measured at the moment each
    // fetch is made (the script's own clock: runBackfill's now() is what pace() reads; the fake clock
    // advances only in sleepMs, so a missing sleep shows as a 0 gap).
    for (let i = 1; i < world.calls.length; i++) assert.ok(world.calls[i]!.at - world.calls[i - 1]!.at >= MIN_INTERVAL_MS, `gap ${i}: ${world.calls[i]!.at - world.calls[i - 1]!.at}`);
    assert.equal(world.calls[2]!.kind, "get");
    assert.match(world.calls[2]!.url, /afterAt=2000&afterRowid=2/);
    assert.ok(world.calls.every((c) => c.kind !== "get" || !c.url.includes("afterId=")));
    const posts = world.calls.filter((c) => c.kind === "post");
    for (const post of posts) {
      assert.equal(post.url, "https://us.i.posthog.com/batch/");
      assert.equal(post.body.historical_migration, true);
      for (const event of post.body.batch) assert.equal(event.properties.historical_migration, true);
    }
    const allEvents = posts.flatMap((p) => p.body.batch);
    assert.deepEqual(allEvents.map((e: any) => e.event).sort(), ["$identify", "funnel_account_created", "funnel_install_finished", "funnel_web_visit"]);
    const identify = allEvents.find((e: any) => e.event === "$identify");
    assert.equal(identify.properties.$anon_distinct_id, "v:visitor1234567");
    assert.equal(identify.distinct_id, `acct_${(42).toString(36)}`);
    assert.ok(!allEvents.some((e: any) => e.properties?.ua), "ua dropped");
    assert.ok(!JSON.stringify(lines).includes("phc_secret"), "token never logged");
  });

  it("resumes from the cursor and tolerates a failed batch with one retry", async () => {
    const world = fakeWorld({ failFirstBatch: true, pageSize: 2 });
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: world.fetchImpl as any, sleepMs: world.sleepMs, startAfterAt: 1000, startAfterRowid: 1, pageSize: 2 });
    assert.equal(stats.rows, 2, "resumes after a");
    assert.equal(stats.failedBatches, 1, "first POST failed once");
    assert.equal(stats.sent, 3, "retried batch was sent (b event + c event + $identify)");
    assert.deepEqual(stats.cursor, { afterAt: 3000, afterRowid: 3 });
    const firsts = world.calls[0]!;
    assert.match(firsts.url, /afterAt=1000&afterRowid=1/);
  });

  it("dry run (no token) pages and reports but sends nothing", async () => {
    const world = fakeWorld({ pageSize: 10 });
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "", fetchImpl: world.fetchImpl as any, sleepMs: world.sleepMs });
    assert.equal(stats.pages, 1);
    assert.equal(stats.sent, 4);
    assert.equal(world.calls.filter((c) => c.kind === "post").length, 0);
  });

  it("Ash review: a non-OK page (4xx) stops with the cursor on the last completed page instead of throwing", async () => {
    const w = fakeWorld({ pageSize: 2 });
    let gets = 0;
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (String(url).includes("/admin/funnel/rows")) {
        gets += 1;
        if (gets === 2) return new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 });
      }
      return w.fetchImpl(url, init);
    };
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: fetchImpl as any, sleepMs: w.sleepMs, pageSize: 2 });
    assert.equal(stats.stopped, "http_401");
    assert.equal(stats.pages, 1);
    assert.deepEqual(stats.cursor, { afterAt: 2000, afterRowid: 2 }, "resumes at page 2, the page that failed");
  });

  it("Ash review: a batch that still fails after its retry stops the pass with the cursor on the previous page", async () => {
    const w = fakeWorld({ pageSize: 2 });
    let posts = 0;
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (!String(url).includes("/admin/funnel/rows")) {
        posts += 1;
        if (posts >= 2) return new Response("nope", { status: 500 });
      }
      return w.fetchImpl(url, init);
    };
    const lines: string[] = [];
    const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: fetchImpl as any, sleepMs: w.sleepMs, pageSize: 2, onProgress: (l: string) => lines.push(l) });
    assert.equal(stats.stopped, "batch_failed");
    assert.equal(stats.pages, 2, "page 1 sent; page 2 is the failed one");
    assert.deepEqual(stats.cursor, { afterAt: 2000, afterRowid: 2 }, "page 2 is re-sent on resume, idempotent by uuid");
    assert.equal(stats.failedBatches, 2, "first try plus the one retry");
    assert.ok(lines.some((l) => l.includes("resume from afterAt=2000 afterRowid=2")), JSON.stringify(lines));
  });

  it("Ash review: each page line prints the cursor", async () => {
    const world = fakeWorld({ pageSize: 2 });
    const lines: string[] = [];
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", token: "phc_secret", fetchImpl: world.fetchImpl as any, sleepMs: world.sleepMs, now: world.now, pageSize: 2, onProgress: (l: string) => lines.push(l) });
    assert.ok(lines.includes("page 1: stored, cursor now afterAt=2000 afterRowid=2"), JSON.stringify(lines));
    assert.ok(lines.includes("page 2: stored, cursor now afterAt=3000 afterRowid=3"), JSON.stringify(lines));
  });
});

void PAGE_SIZE;
