import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { MIN_INTERVAL_MS, isOffPeak, parseArgs, runBackfill } from "../scripts/usage-day-backfill.mjs";

/**
 * ENG-1288: the usage_day backfill script (services/free/scripts/usage-day-backfill.mjs) and the
 * admin route POST /admin/analytics/usage-day-backfill (off-peak, <=1 day/s, closed days before
 * 2027-01-01, cost-coverage gate, historical_migration, idempotent outbox rows).
 */

const DAY = 86_400_000;
const okBody = (day: string) => ({
  day,
  accounts: 2,
  enqueued: 1,
  personRows: 2,
  personRequests: 5,
  financeRows: 5,
  requests: 5,
  tokensReal: 1234567,
  tokensCounted: 123456,
  costListNano: 1234500000,
  costBilledNano: 987600000,
  costCreditNano: 1234500000,
});

function fakeWorld() {
  const calls: Array<{ url: string; at: number; body: any; headers: Record<string, string> }> = [];
  let now = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const at = now;
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url: String(url), at, body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return Response.json(okBody(body.day));
  };
  const sleepMs = async (ms: number) => { now += ms; };
  return { calls, fetchImpl, sleepMs, now: () => now };
}

type OutboxRow = { uuid: string; source: string; event: string; distinct_id: string; ts_ms: number; props: string };
function outbox(service: Service, event: string): OutboxRow[] {
  return service.directory().ctx.storage.sql
    .exec("SELECT uuid, source, event, distinct_id, ts_ms, props FROM analytics_outbox WHERE event = ? ORDER BY seq", event)
    .toArray() as unknown as OutboxRow[];
}

describe("usage-day-backfill: flags and re-exports", () => {
  it("parses --from/--to with defaults, validates the dates and range, and rejects unknown flags", () => {
    const a = parseArgs(["--from=2026-11-18", "--to=2026-12-31"]);
    assert.equal(a.from, "2026-11-18");
    assert.equal(a.to, "2026-12-31");
    assert.equal(a.apiBase, "https://free.directionallylocal.com");
    assert.equal(a.tokenFile, "/root/work/secrets/admin-tok.json");
    assert.equal(a.forceNow, false);
    assert.equal(a.cost, false);
    assert.equal(parseArgs(["--from=2026-11-18", "--to=2026-11-18", "--cost"]).cost, true);
    const b = parseArgs(["--from=2026-11-18", "--to=2026-11-18", "--api-base=https://free.test/", "--admin-token-file=/tmp/tok.json", "--force-now"]);
    assert.equal(b.apiBase, "https://free.test");
    assert.equal(b.tokenFile, "/tmp/tok.json");
    assert.equal(b.forceNow, true);
    // 120 days allowed, 121 rejected.
    assert.equal(parseArgs(["--from=2026-09-03", "--to=2026-12-31"]).from, "2026-09-03");
    assert.throws(() => parseArgs(["--from=2026-09-02", "--to=2026-12-31"]), /at most 120 days/);
    assert.throws(() => parseArgs(["--to=2026-12-31"]), /from is required/);
    assert.throws(() => parseArgs(["--from=2026-11-18"]), /to is required/);
    assert.throws(() => parseArgs(["--from=2026-02-31", "--to=2026-12-31"]), /UTC date/);
    assert.throws(() => parseArgs(["--from=2026-11-18", "--to=2026-1-1"]), /UTC date/);
    assert.throws(() => parseArgs(["--from=2026-12-31", "--to=2026-11-18"]), /on or before/);
    assert.throws(() => parseArgs(["--from=2026-11-18", "--to=2026-12-31", "--bogus"]), /unknown argument/);
  });

  it("re-exports isOffPeak from the PostHog backfill script", () => {
    assert.equal(isOffPeak(new Date("2027-01-01T03:00:00Z")), true);
    assert.equal(isOffPeak(new Date("2027-01-01T12:00:00Z")), false);
    assert.equal(MIN_INTERVAL_MS, 1100);
  });
});

describe("usage-day-backfill: one pass", () => {
  it("POSTs one request per UTC day in order, paces >=1.1s, accumulates stats and prints one line per day", async () => {
    const world = fakeWorld();
    const lines: string[] = [];
    const stats = await runBackfill({
      apiBase: "https://free.test",
      bearer: "adm",
      from: "2026-11-18",
      to: "2026-11-20",
      fetchImpl: world.fetchImpl as never,
      sleepMs: world.sleepMs,
      now: world.now,
      minIntervalMs: MIN_INTERVAL_MS,
      onProgress: (line: string) => lines.push(line),
    });
    assert.equal(world.calls.length, 3);
    assert.deepEqual(world.calls.map((c) => c.body.day), ["2026-11-18", "2026-11-19", "2026-11-20"]);
    for (const call of world.calls) {
      assert.equal(call.url, "https://free.test/admin/analytics/usage-day-backfill");
      assert.equal(call.headers.authorization, "Bearer adm");
      assert.equal(call.headers["content-type"], "application/json");
      assert.equal(call.headers["user-agent"], "dl-admin/1");
    }
    assert.deepEqual(world.calls[0]!.body, { day: "2026-11-18" });
    assert.deepEqual(world.calls[1]!.body, { day: "2026-11-19" });
    assert.deepEqual(world.calls[2]!.body, { day: "2026-11-20" });
    for (let i = 1; i < world.calls.length; i++) {
      assert.ok(world.calls[i]!.at - world.calls[i - 1]!.at >= MIN_INTERVAL_MS, "at least 1100ms between requests");
    }
    assert.equal(stats.days, 3);
    assert.equal(stats.okDays, 3);
    assert.equal(stats.accounts, 6);
    assert.equal(stats.enqueued, 3);
    assert.equal(stats.requests, 15);
    assert.equal(stats.tokensReal, 1234567 * 3);
    assert.equal(stats.tokensCounted, 123456 * 3);
    assert.equal(stats.costListNano, 1234500000 * 3);
    assert.equal(stats.costBilledNano, 987600000 * 3);
    assert.equal(stats.costCreditNano, 1234500000 * 3);
    assert.equal(stats.stopped, undefined);
    assert.equal(stats.lastDay, "2026-11-20");
    assert.equal(stats.nextDay, undefined);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "day 2026-11-18: ok accounts 2 enqueued 1 person_rows 2 person_requests 5 finance_rows 5 requests 5 tokens_real 1234567 tokens_counted 123456 cost_list_usd 1.2345 cost_billed_usd 0.9876 cost_credit_usd 1.2345");
    assert.equal(lines[2], "day 2026-11-20: ok accounts 2 enqueued 1 person_rows 2 person_requests 5 finance_rows 5 requests 5 tokens_real 1234567 tokens_counted 123456 cost_list_usd 1.2345 cost_billed_usd 0.9876 cost_credit_usd 1.2345");
  });

  it("--cost posts to the usage-day-cost-backfill route; without it the usage-day-backfill route", async () => {
    const world = fakeWorld();
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", from: "2026-11-18", to: "2026-11-18", fetchImpl: world.fetchImpl as never, sleepMs: world.sleepMs, now: world.now, cost: true });
    assert.equal(world.calls.length, 1);
    assert.equal(world.calls[0]!.url, "https://free.test/admin/analytics/usage-day-cost-backfill");
    assert.deepEqual(world.calls[0]!.body, { day: "2026-11-18" });
    const world2 = fakeWorld();
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", from: "2026-11-18", to: "2026-11-18", fetchImpl: world2.fetchImpl as never, sleepMs: world2.sleepMs, now: world2.now });
    assert.equal(world2.calls[0]!.url, "https://free.test/admin/analytics/usage-day-backfill");
  });

  it("--force-now adds forceNow: true to the body", async () => {
    const world = fakeWorld();
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", from: "2026-11-18", to: "2026-11-18", fetchImpl: world.fetchImpl as never, sleepMs: world.sleepMs, now: world.now, forceNow: true });
    assert.equal(world.calls[0]!.body.forceNow, true);
    const world2 = fakeWorld();
    await runBackfill({ apiBase: "https://free.test", bearer: "adm", from: "2026-11-18", to: "2026-11-18", fetchImpl: world2.fetchImpl as never, sleepMs: world2.sleepMs, now: world2.now });
    assert.equal(world2.calls[0]!.body.forceNow, undefined);
  });

  it("stops when the off-peak window closes mid-run and resumes at the next day", async () => {
    let checks = 0;
    const world = fakeWorld();
    const stats = await runBackfill({
      apiBase: "https://free.test",
      bearer: "adm",
      from: "2026-11-18",
      to: "2026-11-20",
      fetchImpl: world.fetchImpl as never,
      sleepMs: world.sleepMs,
      now: world.now,
      offPeakCheck: () => checks++ < 1,
    });
    assert.equal(stats.stopped, "off_peak");
    assert.equal(world.calls.length, 1);
    assert.equal(stats.days, 1);
    assert.equal(stats.okDays, 1);
    assert.equal(stats.lastDay, "2026-11-18");
    assert.equal(stats.nextDay, "2026-11-19");
  });

  it("stops on 409 off_peak, 409 cost_coverage_missing, 409 other, 429, 503, 502, bad JSON and a fetch throw", async () => {
    const stopOn = async (respond: () => Response | Promise<Response>, expected: string) => {
      let n = 0;
      const days: string[] = [];
      const fetchImpl = async (_url: string, init?: RequestInit) => {
        n += 1;
        const body = JSON.parse(String(init?.body ?? "{}"));
        days.push(body.day);
        if (n === 2) return respond();
        return Response.json(okBody(body.day));
      };
      const stats = await runBackfill({ apiBase: "https://free.test", bearer: "adm", from: "2026-11-18", to: "2026-11-20", fetchImpl: fetchImpl as never, sleepMs: async () => {}, now: () => 0 });
      assert.equal(stats.stopped, expected);
      assert.equal(days.length, 2, "no further requests after a stop");
      assert.equal(stats.lastDay, "2026-11-19");
      assert.equal(stats.nextDay, "2026-11-19");
      assert.equal(stats.days, 2);
      assert.equal(stats.okDays, 1);
      assert.equal(stats.accounts, 2);
    };
    await stopOn(() => new Response(JSON.stringify({ error: { code: "off_peak" } }), { status: 409 }), "off_peak");
    await stopOn(() => new Response(JSON.stringify({ error: { code: "cost_coverage_missing" } }), { status: 409 }), "cost_coverage_missing");
    await stopOn(() => new Response(JSON.stringify({ error: { code: "other" } }), { status: 409 }), "http_409");
    await stopOn(() => new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429 }), "rate_limited");
    await stopOn(() => new Response(JSON.stringify({ error: { code: "admin_reports_off" } }), { status: 503 }), "admin_reports_off");
    await stopOn(() => new Response(JSON.stringify({ error: { code: "other" } }), { status: 503 }), "http_503");
    await stopOn(() => new Response("bad gateway", { status: 502 }), "http_502");
    await stopOn(() => new Response("not json", { status: 200 }), "bad_json");
    await stopOn(() => { throw new TypeError("fetch failed"); }, "edge_error");
  });
});

describe("usage-day-backfill: admin route", () => {
  it("POST /admin/analytics/usage-day-backfill: auth, method, day validation, off-peak, forceNow", async () => {
    const service = await createService();
    service.clock.now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const unauth = await service.request("POST", "/admin/analytics/usage-day-backfill", { body: { day: "2026-12-30" } });
    assert.equal(unauth.status, 401);
    const cookie = await adminCookie(service);

    const get = await service.request("GET", "/admin/analytics/usage-day-backfill", { headers: { cookie } });
    assert.equal(get.status, 405);
    assert.equal(((await get.json()) as { error: { code: string } }).error.code, "method_not_allowed");

    const missing = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: {} });
    assert.equal(missing.status, 400);
    const bad = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2027-02-31" } });
    assert.equal(bad.status, 400);
    const open = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2027-01-02" } });
    assert.equal(open.status, 400);
    assert.match(((await open.json()) as { error: { message: string } }).error.message, /closed UTC day/);
    // ENG-1292: 2027-01-01 is accepted (the scheduled job's first day, re-emitted by backfill).
    const scheduled = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2027-01-01" } });
    assert.equal(scheduled.status, 200, await scheduled.clone().text());
    const scheduledBody = (await scheduled.json()) as Record<string, unknown>;
    assert.equal(scheduledBody.day, "2027-01-01");
    assert.equal(scheduledBody.accounts, 0);

    // 12:00 UTC is outside the off-peak window; forceNow overrides.
    service.clock.now = Date.UTC(2027, 0, 2, 12, 0, 0);
    const noonCookie = await adminCookie(service);
    const offPeak = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie: noonCookie }, body: { day: "2026-12-30" } });
    assert.equal(offPeak.status, 409);
    assert.equal(((await offPeak.json()) as { error: { code: string } }).error.code, "off_peak");
    const forced = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie: noonCookie }, body: { day: "2026-12-30", forceNow: true } });
    assert.equal(forced.status, 200, await forced.clone().text());
    const forcedBody = (await forced.json()) as Record<string, unknown>;
    assert.equal(forcedBody.ok, undefined);
    assert.equal(forcedBody.day, "2026-12-30");
    assert.equal(forcedBody.accounts, 0);
    assert.equal(forcedBody.enqueued, 0);

    // Days after 2027-01-01 are out of range.
    service.clock.now = Date.UTC(2027, 0, 3, 3, 0, 0);
    const laterCookie = await adminCookie(service);
    const outOfRange = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie: laterCookie }, body: { day: "2027-01-02" } });
    assert.equal(outOfRange.status, 400);
    assert.match(((await outOfRange.json()) as { error: { message: string } }).error.message, /on or before 2027-01-01/);
  });

  it("enqueues a closed day's usage_day at 03:00 UTC, is rate limited within 1s, and is idempotent after the interval", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 31, 0, 0, 0);
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    service.clock.now = Date.UTC(2027, 0, 1, 3, 0, 0);
    const cookie = await adminCookie(service);
    const first = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(first.status, 200, await first.clone().text());
    const body = (await first.json()) as Record<string, unknown>;
    assert.equal(body.ok, undefined, "the ok field is stripped");
    assert.equal(body.day, "2026-12-31");
    assert.equal(body.accounts, 1);
    assert.equal(body.enqueued, 1);
    assert.equal(body.personRows, 1);
    assert.equal(body.personRequests, 1);
    assert.equal(body.financeRows, 1);
    assert.equal(body.requests, 1);
    assert.equal(body.tokensReal, 1050);
    assert.equal(body.tokensCounted, 168);
    assert.equal(body.costListNano, 55400);
    assert.equal(body.costBilledNano, 30_000);
    assert.equal(body.costCreditNano, 30_000);
    const rows = outbox(service, "usage_day");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.source, "day");
    assert.equal(rows[0]!.distinct_id, "acct_2s");
    assert.equal(rows[0]!.ts_ms, Date.parse("2026-12-31T12:00:00Z"));
    assert.equal(JSON.parse(rows[0]!.props).historical_migration, true);

    const limited = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as { error: { code: string } }).error.code, "rate_limited");

    service.clock.now += 1100;
    const again = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(again.status, 200, await again.clone().text());
    const againBody = (await again.json()) as Record<string, unknown>;
    assert.equal(againBody.accounts, 1);
    assert.equal(againBody.enqueued, 0);
    assert.equal(outbox(service, "usage_day").length, 1);
  });

  it("returns 409 cost_coverage_missing for a day with person_daily rows but no request_finance rows", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    service.directory().ctx.storage.sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, 999, 0, 5, 10, 0, 1, 11, 0, 0)", dayNumber);
    service.clock.now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const cookie = await adminCookie(service);
    const res = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2026-12-01" } });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string }; personRows: number; personRequests: number; financeRows: number };
    assert.equal(body.error.code, "cost_coverage_missing");
    assert.equal(body.personRows, 1);
    assert.equal(body.personRequests, 5);
    assert.equal(body.financeRows, 0);
    assert.equal(outbox(service, "usage_day").length, 0);
  });
});

describe("usage-day-cost-backfill: admin route (ENG-1292)", () => {
  it("POST /admin/analytics/usage-day-cost-backfill: auth, method, day validation, off-peak, forceNow", async () => {
    const service = await createService();
    service.clock.now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const unauth = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { body: { day: "2026-12-30" } });
    assert.equal(unauth.status, 401);
    const cookie = await adminCookie(service);

    const get = await service.request("GET", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie } });
    assert.equal(get.status, 405);
    assert.equal(((await get.json()) as { error: { code: string } }).error.code, "method_not_allowed");

    const missing = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: {} });
    assert.equal(missing.status, 400);
    const bad = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: { day: "2027-02-31" } });
    assert.equal(bad.status, 400);
    const open = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: { day: "2027-01-02" } });
    assert.equal(open.status, 400);
    assert.match(((await open.json()) as { error: { message: string } }).error.message, /closed UTC day/);

    // 12:00 UTC is outside the off-peak window; forceNow overrides.
    service.clock.now = Date.UTC(2027, 0, 2, 12, 0, 0);
    const noonCookie = await adminCookie(service);
    const offPeak = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie: noonCookie }, body: { day: "2026-12-30" } });
    assert.equal(offPeak.status, 409);
    assert.equal(((await offPeak.json()) as { error: { code: string } }).error.code, "off_peak");
    const forced = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie: noonCookie }, body: { day: "2026-12-30", forceNow: true } });
    assert.equal(forced.status, 200, await forced.clone().text());
    const forcedBody = (await forced.json()) as Record<string, unknown>;
    assert.equal(forcedBody.ok, undefined);
    assert.equal(forcedBody.day, "2026-12-30");
    assert.equal(forcedBody.accounts, 0);
    assert.equal(forcedBody.enqueued, 0);

    // Days after 2027-01-01 are out of range.
    service.clock.now = Date.UTC(2027, 0, 3, 3, 0, 0);
    const laterCookie = await adminCookie(service);
    const outOfRange = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie: laterCookie }, body: { day: "2027-01-02" } });
    assert.equal(outOfRange.status, 400);
    assert.match(((await outOfRange.json()) as { error: { message: string } }).error.message, /on or before 2027-01-01/);
  });

  it("enqueues a closed day's usage_day_cost at 03:00 UTC, shares the 1/s gate with usage-day-backfill, and is idempotent after the interval", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 31, 0, 0, 0);
    await service.directory().recordRequest({ githubId: 100, isAdmin: false, at: dayStart + 1000, model: MODEL, promptTokens: 1000, cachedTokens: 900, completionTokens: 50, chargedTokens: 168, costUsd: 0.001, status: "ok", latencyMs: 5, upstream: "deepinfra", creditUsd: 0.00003, paid: true, planTier: "plus", speedTier: "paid" });
    service.clock.now = Date.UTC(2027, 0, 1, 3, 0, 0);
    const cookie = await adminCookie(service);
    const first = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(first.status, 200, await first.clone().text());
    const body = (await first.json()) as Record<string, unknown>;
    assert.equal(body.ok, undefined, "the ok field is stripped");
    assert.equal(body.day, "2026-12-31");
    assert.equal(body.accounts, 1);
    assert.equal(body.enqueued, 1);
    assert.equal(body.personRows, 1);
    assert.equal(body.personRequests, 1);
    assert.equal(body.financeRows, 1);
    assert.equal(body.requests, 1);
    assert.equal(body.tokensReal, 1050);
    assert.equal(body.tokensCounted, 168);
    assert.equal(body.costListNano, 55400);
    assert.equal(body.costBilledNano, 30_000);
    assert.equal(body.costCreditNano, 30_000);
    const rows = outbox(service, "usage_day_cost");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.source, "day_cost");
    assert.equal(rows[0]!.distinct_id, "acct_2s");
    assert.equal(rows[0]!.ts_ms, Date.parse("2026-12-31T12:00:00Z"));
    assert.equal(JSON.parse(rows[0]!.props).historical_migration, true);
    assert.equal(outbox(service, "usage_day").length, 0);

    const limited = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as { error: { code: string } }).error.code, "rate_limited");
    // The gate is shared with usage-day-backfill.
    const shared = await service.request("POST", "/admin/analytics/usage-day-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(shared.status, 429);
    assert.equal(((await shared.json()) as { error: { code: string } }).error.code, "rate_limited");

    service.clock.now += 1100;
    const again = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: { day: "2026-12-31" } });
    assert.equal(again.status, 200, await again.clone().text());
    const againBody = (await again.json()) as Record<string, unknown>;
    assert.equal(againBody.accounts, 1);
    assert.equal(againBody.enqueued, 0);
    assert.equal(outbox(service, "usage_day_cost").length, 1);
  });

  it("returns 409 cost_coverage_missing for a day with person_daily rows but no request_finance rows", async () => {
    const service = await createService();
    const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
    const dayNumber = Math.floor(dayStart / DAY);
    service.directory().ctx.storage.sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, 999, 0, 5, 10, 0, 1, 11, 0, 0)", dayNumber);
    service.clock.now = Date.UTC(2027, 0, 2, 3, 0, 0);
    const cookie = await adminCookie(service);
    const res = await service.request("POST", "/admin/analytics/usage-day-cost-backfill", { headers: { cookie }, body: { day: "2026-12-01" } });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string; message: string }; personRows: number; personRequests: number; financeRows: number };
    assert.equal(body.error.code, "cost_coverage_missing");
    assert.match(body.error.message, /usage_day_cost/);
    assert.equal(body.personRows, 1);
    assert.equal(body.personRequests, 5);
    assert.equal(body.financeRows, 0);
    assert.equal(outbox(service, "usage_day_cost").length, 0);
  });
});
