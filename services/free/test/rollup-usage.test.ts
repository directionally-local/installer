import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, errorCode, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { PROBE_CRON } from "../src/probes.js";
import { VITALS_OBJECT_NAME, type RollupUsage } from "../src/vitals-usage.js";
import { refreshRollupUsage, ROLLUP_REFRESH_INTERVAL_MS } from "../src/rollup-usage.js";
import type { DirectoryObject } from "../src/directory-object.js";
import type { VitalsObject } from "../src/vitals-object.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-11-04T12:00:00.000Z"); // a Wednesday
const TODAY = Math.floor(NOW / DAY_MS);

function directoryDb(service: Service): DatabaseSync {
  service.namespaces.DIRECTORY!.getByName("directory");
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function directory(service: Service): DirectoryObject {
  return service.namespaces.DIRECTORY!.getByName("directory") as DirectoryObject;
}

function vitals(service: Service): VitalsObject {
  return service.namespaces.VITALS!.getByName(VITALS_OBJECT_NAME) as VitalsObject;
}

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

function seedPerson(db: DatabaseSync, githubId: number, overrides: { login?: string; status?: string; admittedAt?: number; admittedVia?: string } = {}): void {
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, ?)").run(
    githubId,
    overrides.login ?? `user${githubId}`,
    overrides.status ?? "active",
    overrides.admittedAt ?? NOW - 30 * DAY_MS,
    overrides.admittedVia ?? "github",
  );
}

function seedPersonDaily(
  db: DatabaseSync,
  day: number,
  githubId: number,
  overrides: { isAdmin?: number; requests?: number; promptTokens?: number; cachedTokens?: number; completionTokens?: number; costUsd?: number; errors?: number } = {},
): void {
  db.prepare(
    "INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
  ).run(
    day,
    githubId,
    overrides.isAdmin ?? 0,
    overrides.requests ?? 0,
    overrides.promptTokens ?? 0,
    overrides.cachedTokens ?? 0,
    overrides.completionTokens ?? 0,
    overrides.costUsd ?? 0,
    overrides.errors ?? 0,
  );
}

function seedDailyActivity(db: DatabaseSync, day: number, githubId: number, events: number): void {
  db.prepare("INSERT INTO daily_activity (day, github_id, requests, events, charged_tokens, cost_usd) VALUES (?, ?, 0, ?, 0, 0)").run(day, githubId, events);
}

function seedInternal(db: DatabaseSync, account: number): void {
  db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, 0, ?)").run(account, `internal-${account}`, ADMIN_ID);
}

describe("Directory rollupUsageSummary (ENG-1131)", () => {
  it("excludes admins, is_admin rows, admitted_via admin, synthetic logins and internal accounts from the external numbers", async () => {
    const service = await createService();
    const db = directoryDb(service);
    seedPerson(db, 10);
    seedPerson(db, 11, { admittedVia: "admin" });
    seedPerson(db, 12, { login: "bot@synthetic.dl.new" });
    seedPerson(db, 13, { status: "blocked" });
    seedPerson(db, 14);
    seedPerson(db, 15);
    seedPerson(db, 16);
    seedPerson(db, 17);
    seedPerson(db, ADMIN_ID);
    seedInternal(db, 17);

    seedPersonDaily(db, TODAY, 10, { requests: 5, promptTokens: 1000, cachedTokens: 250, completionTokens: 100, costUsd: 0.1234, errors: 1 });
    seedPersonDaily(db, TODAY, 11, { requests: 2, promptTokens: 500, completionTokens: 50, costUsd: 0.5 });
    seedPersonDaily(db, TODAY, 12, { requests: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.01 });
    seedPersonDaily(db, TODAY, 13, { requests: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.01 });
    seedPersonDaily(db, TODAY, 14, { requests: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.01 });
    seedPersonDaily(db, TODAY, 15, { requests: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.01 });
    seedPersonDaily(db, TODAY, 16, { isAdmin: 1, requests: 9, promptTokens: 9000, cachedTokens: 9000, completionTokens: 900, costUsd: 9, errors: 9 });
    seedPersonDaily(db, TODAY, 17, { requests: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.01 });
    seedPersonDaily(db, TODAY, ADMIN_ID, { requests: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.01 });

    const usage = await directory(service).rollupUsageSummary({ now: NOW, days: 28, adminIds: [ADMIN_ID] });
    assert.equal(usage.source, "rollup");
    assert.equal(usage.generatedAt, new Date(NOW).toISOString());
    assert.equal(usage.to, new Date(NOW).toISOString());
    assert.equal(usage.from, new Date((TODAY - 27) * DAY_MS).toISOString());
    assert.equal(usage.daily.length, 28);
    assert.equal(usage.daily[0]!.date, new Date((TODAY - 27) * DAY_MS).toISOString().slice(0, 10));
    assert.equal(usage.daily[27]!.date, new Date(TODAY * DAY_MS).toISOString().slice(0, 10));

    const today = usage.daily[27]!;
    // External: 10, 13, 14, 15 (11 admitted via admin, 12 synthetic, 16 is_admin, 17 internal, ADMIN_ID admin).
    assert.equal(today.activePeople, 4);
    assert.equal(today.activePeopleInclInternal, 9);
    // Usage sums only the non-admin (is_admin 0) rows: 10, 11, 12, 13, 14, 15, 17 and ADMIN_ID.
    assert.equal(today.requests, 5 + 2 + 1 + 1 + 1 + 1 + 1 + 1);
    assert.equal(today.tokensIn, 1000 + 500 + 100 + 100 + 100 + 100 + 100 + 100);
    assert.equal(today.tokensCached, 250);
    assert.equal(today.tokensOut, 100 + 50 + 10 + 10 + 10 + 10 + 10 + 10);
    assert.equal(today.cachedShare, Math.round((250 / 2100) * 10000) / 10000);
    assert.equal(today.costUsd, Math.round((0.1234 + 0.5 + 0.01 + 0.01 + 0.01 + 0.01 + 0.01 + 0.01) * 100) / 100);
    assert.equal(today.errors, 1);

    // Every other day in the window is a zero row, never NaN.
    for (const day of usage.daily.slice(0, 27)) {
      assert.equal(day.activePeople, 0);
      assert.equal(day.newSignups, 0);
      assert.equal(day.activePeopleInclInternal, 0);
      assert.equal(day.newSignupsInclInternal, 0);
      assert.equal(day.requests, 0);
      assert.equal(day.tokensIn, 0);
      assert.equal(day.tokensCached, 0);
      assert.equal(day.tokensOut, 0);
      assert.equal(day.cachedShare, 0);
      assert.equal(day.costUsd, 0);
      assert.equal(day.errors, 0);
    }
  });

  it("counts distinct active people per day and new sign-ups per UTC day", async () => {
    const service = await createService();
    const db = directoryDb(service);
    seedPerson(db, 20, { admittedAt: TODAY * DAY_MS + 1000 });
    seedPerson(db, 21, { admittedAt: TODAY * DAY_MS + 2000 });
    seedPerson(db, 22, { admittedAt: TODAY * DAY_MS + 3000, admittedVia: "admin" });
    seedPerson(db, 23, { admittedAt: TODAY * DAY_MS + 4000, login: "x@synthetic.dl.new" });
    seedPerson(db, 24, { admittedAt: (TODAY - 1) * DAY_MS + 5000 });
    seedPersonDaily(db, TODAY, 20, { requests: 1 });
    seedDailyActivity(db, TODAY, 20, 1);
    seedDailyActivity(db, TODAY, 21, 1);
    seedDailyActivity(db, TODAY, 22, 1);
    seedDailyActivity(db, TODAY, 23, 1);
    seedDailyActivity(db, TODAY, 24, 1);

    const usage = await directory(service).rollupUsageSummary({ now: NOW, days: 7, adminIds: [] });
    assert.equal(usage.daily.length, 7);
    const today = usage.daily[6]!;
    assert.equal(today.activePeople, 3); // 20, 21, 24 (22 admitted via admin, 23 synthetic)
    assert.equal(today.activePeopleInclInternal, 5);
    assert.equal(today.newSignups, 2); // 20, 21
    assert.equal(today.newSignupsInclInternal, 4); // 20, 21, 22, 23
    const yesterday = usage.daily[5]!;
    assert.equal(yesterday.newSignups, 1); // 24
    assert.equal(yesterday.newSignupsInclInternal, 1);
    assert.equal(yesterday.activePeople, 0);
  });

  it("builds weekly active numbers for every overlapping UTC week, oldest first, with blocked counts", async () => {
    const service = await createService();
    const db = directoryDb(service);
    seedPerson(db, 30);
    seedPerson(db, 31, { status: "blocked" });
    seedPerson(db, 32, { admittedVia: "admin" });
    seedPerson(db, 33, { login: "bot@synthetic.dl.new" });
    seedPerson(db, 34);
    seedPersonDaily(db, TODAY, 30, { requests: 1 });
    seedPersonDaily(db, TODAY, 31, { requests: 1 });
    seedPersonDaily(db, TODAY, 32, { requests: 1 });
    seedPersonDaily(db, TODAY, 33, { requests: 1 });
    seedPersonDaily(db, TODAY, 34, { requests: 1 });
    seedPersonDaily(db, TODAY - 7, 30, { requests: 1 });

    const usage = await directory(service).rollupUsageSummary({ now: NOW, days: 28, adminIds: [] });
    assert.equal(usage.weeklyActive.length, 2);
    assert.equal(usage.weeklyActive[0]!.weekStart, "2026-10-26");
    assert.equal(usage.weeklyActive[1]!.weekStart, "2026-11-02");
    assert.ok(usage.weeklyActive[0]!.weekStart < usage.weeklyActive[1]!.weekStart);
    const thisWeek = usage.weeklyActive[1]!;
    // 30, 31 (blocked) and 34 are external; 32 is admitted via admin, 33 is synthetic.
    assert.equal(thisWeek.activePeople, 3);
    assert.equal(thisWeek.activePeopleNotBlocked, 2);
    assert.equal(thisWeek.activePeopleInclInternal, 5);
    assert.equal(thisWeek.activePeopleInclInternalNotBlocked, 4); // 31 blocked
    const lastWeek = usage.weeklyActive[0]!;
    assert.equal(lastWeek.activePeople, 1);
    assert.equal(lastWeek.activePeopleNotBlocked, 1);
    assert.equal(lastWeek.activePeopleInclInternal, 1);
    assert.equal(lastWeek.activePeopleInclInternalNotBlocked, 1);
  });

  it("returns zero rows (not NaN) for empty inputs and ignores days outside the window", async () => {
    const service = await createService();
    const db = directoryDb(service);
    seedPersonDaily(db, TODAY - 10, 40, { requests: 5 });
    const usage = await directory(service).rollupUsageSummary({ now: NOW, days: 3, adminIds: [] });
    assert.equal(usage.daily.length, 3);
    assert.equal(usage.weeklyActive.length, 0);
    for (const day of usage.daily) {
      assert.equal(day.activePeople, 0);
      assert.equal(day.requests, 0);
      assert.equal(day.cachedShare, 0);
      assert.equal(day.costUsd, 0);
      assert.ok(Number.isFinite(day.cachedShare));
    }
    const empty = await directory(service).rollupUsageSummary({ now: NOW, days: 1, adminIds: [] });
    assert.equal(empty.daily.length, 1);
    assert.equal(empty.daily[0]!.date, new Date(TODAY * DAY_MS).toISOString().slice(0, 10));
    assert.equal(empty.daily[0]!.cachedShare, 0);
  });
});

describe("rollup usage route and tick (ENG-1131)", () => {
  it("answers 503 rollup_usage_unavailable before the rollup is built, and 503 unavailable without VITALS", async () => {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    const before = await service.request("GET", "/v1/admin/rollup-usage.json", { headers: { cookie } });
    assert.equal(before.status, 503);
    assert.equal(await errorCode(before), "rollup_usage_unavailable");

    const unbound = await createService();
    delete unbound.env.VITALS;
    await unbound.signIn({ id: ADMIN_ID, login: "owner" });
    const unboundCookie = await adminCookie(unbound);
    const response = await unbound.request("GET", "/v1/admin/rollup-usage.json", { headers: { cookie: unboundCookie } });
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), "unavailable");
  });

  it("serves the rollup while adminReportsOff is on, and the heavy metrics read stays 503", async () => {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    const get = (path: string) => service.request("GET", path, { headers: { cookie } });
    const postConfig = (body: Record<string, unknown>) => service.request("POST", "/v1/admin/config", { headers: { cookie }, body });

    // Seed one active person and one person_daily row for today.
    const db = directoryDb(service);
    const today = Math.floor(service.clock.now / DAY_MS);
    seedPerson(db, 50, { login: "alice", admittedAt: service.clock.now - 2 * DAY_MS });
    seedPersonDaily(db, today, 50, { requests: 3, promptTokens: 1000, cachedTokens: 250, completionTokens: 100, costUsd: 0.25, errors: 1 });

    assert.equal((await postConfig({ adminReportsOff: true })).status, 200);
    assert.equal((await get("/v1/admin/metrics")).status, 503);
    assert.equal(await errorCode(await get("/v1/admin/metrics")), "admin_reports_off");

    // The tick builds the rollup in the VITALS DO.
    await scheduled(service, PROBE_CRON);

    const response = await get("/v1/admin/rollup-usage.json");
    assert.equal(response.status, 200);
    const body = (await response.json()) as RollupUsage;
    assert.equal(body.source, "rollup");
    assert.equal(body.daily.length, 28);
    assert.ok(body.weeklyActive.length > 0);
    const last = body.daily[27]!;
    assert.equal(last.date, new Date(today * DAY_MS).toISOString().slice(0, 10));
    assert.equal(last.activePeople, 1);
    assert.equal(last.requests, 3);
    assert.equal(last.tokensIn, 1000);
    assert.equal(last.tokensCached, 250);
    assert.equal(last.tokensOut, 100);
    assert.equal(last.cachedShare, 0.25);
    assert.equal(last.costUsd, 0.25);
    assert.equal(last.errors, 1);

    // The heavy metrics read is still refused while adminReportsOff is on.
    assert.equal((await get("/v1/admin/metrics")).status, 503);
    assert.equal(await errorCode(await get("/v1/admin/metrics")), "admin_reports_off");

    // Rollback: clearing adminReportsOff brings the heavy metrics read back.
    assert.equal((await postConfig({ adminReportsOff: null })).status, 200);
    assert.equal((await get("/v1/admin/metrics")).status, 200);
  });

  it("refreshRollupUsage writes the VITALS DO directly and returns quietly without VITALS", async () => {
    const service = await createService();
    const env = service.env as { DIRECTORY?: unknown; VITALS?: { getByName(name: string): VitalsObject } };
    await refreshRollupUsage(env as never, service.clock.now, [ADMIN_ID]);
    const stored = await env.VITALS!.getByName(VITALS_OBJECT_NAME).rollupUsage();
    assert.ok(stored !== null);
    assert.equal(stored.source, "rollup");
    assert.equal(stored.daily.length, 28);
    assert.equal(await env.VITALS!.getByName(VITALS_OBJECT_NAME).rollupUsageAt(), service.clock.now);

    // Unbound VITALS: returns quietly, no throw.
    await refreshRollupUsage({ DIRECTORY: env.DIRECTORY } as never, service.clock.now, [ADMIN_ID]);
  });

  it("throttles the refresh to once an hour: a tick 10 minutes later does not touch the rollup or the Directory", async (t) => {
    const service = await createService();
    const db = directoryDb(service);
    seedPerson(db, 60);
    seedPersonDaily(db, TODAY, 60, { requests: 2, promptTokens: 100, completionTokens: 10, costUsd: 0.1 });

    await scheduled(service, PROBE_CRON);
    const first = await vitals(service).rollupUsage();
    assert.ok(first !== null);
    const firstAt = await vitals(service).rollupUsageAt();
    assert.equal(firstAt, service.clock.now);
    assert.equal(first.generatedAt, new Date(service.clock.now).toISOString());

    // 10 minutes later: the stored rollup is younger than an hour, so nothing is rebuilt and the
    // Directory RPC is not called at all.
    const summarySpy = t.mock.method(directory(service), "rollupUsageSummary");
    const saveSpy = t.mock.method(vitals(service), "saveRollupUsage");
    service.clock.now += 10 * 60_000;
    await scheduled(service, PROBE_CRON);
    assert.equal(await vitals(service).rollupUsageAt(), firstAt);
    assert.equal((await vitals(service).rollupUsage())!.generatedAt, first.generatedAt);
    assert.equal(summarySpy.mock.callCount(), 0);
    assert.equal(saveSpy.mock.callCount(), 0);

    // At exactly one hour after the last refresh: it refreshes again.
    service.clock.now = firstAt! + ROLLUP_REFRESH_INTERVAL_MS;
    await scheduled(service, PROBE_CRON);
    assert.equal(await vitals(service).rollupUsageAt(), service.clock.now);
    assert.equal((await vitals(service).rollupUsage())!.generatedAt, new Date(service.clock.now).toISOString());
    assert.equal(summarySpy.mock.callCount(), 1);
    assert.equal(saveSpy.mock.callCount(), 1);
  });
});

// ─── ENG-1237: activation + experiment reach in the same rollup ─────────────

function seedFirstRequest(db: DatabaseSync, githubId: number, at: number | null): void {
  db.prepare("UPDATE people SET first_request_at = ? WHERE github_id = ?").run(at, githubId);
}

function seedFunnel(db: DatabaseSync, id: string, at: number, event: string, account: number, props: Record<string, unknown> | null = null): void {
  db.prepare("INSERT INTO funnel_events (id, at, event, account, props) VALUES (?, ?, ?, ?, ?)").run(id, at, event, account, props === null ? null : JSON.stringify(props));
}

describe("Directory rollupActivationSummary (ENG-1237)", () => {
  it("counts same-day first requests for external new sign-ups and leaves blocked, admin, internal and synthetic sign-ups out", async () => {
    const service = await createService();
    const db = directoryDb(service);
    const dayStart = TODAY * DAY_MS;
    // Same-day first request: 100 (signs up 01:00, requests 05:00), 101 (signs up 23:00, requests 23:30).
    seedPerson(db, 100, { admittedAt: dayStart + 3_600_000 });
    seedFirstRequest(db, 100, dayStart + 18_000_000);
    seedPerson(db, 101, { admittedAt: dayStart + 82_800_000 });
    seedFirstRequest(db, 101, dayStart + 84_600_000);
    // Signs up today, first request the next day: not same day.
    seedPerson(db, 102, { admittedAt: dayStart + 80_000_000 });
    seedFirstRequest(db, 102, dayStart + 86_400_000 + 1000);
    // Signs up today, never requested.
    seedPerson(db, 103, { admittedAt: dayStart + 4_000_000 });
    // Signs up yesterday, requests today: not today's sign-up.
    seedPerson(db, 104, { admittedAt: (TODAY - 1) * DAY_MS + 80_000_000 });
    seedFirstRequest(db, 104, dayStart + 1000);
    // Blocked (now) sign-up today with a same-day request: out of not-blocked and out of signups.
    seedPerson(db, 105, { admittedAt: dayStart + 2_000_000, status: "blocked" });
    seedFirstRequest(db, 105, dayStart + 3_000_000);
    // Admin-admitted, synthetic, internal: external = out of the signups count.
    seedPerson(db, 106, { admittedAt: dayStart + 2_000_000, admittedVia: "admin" });
    seedFirstRequest(db, 106, dayStart + 3_000_000);
    seedPerson(db, 107, { admittedAt: dayStart + 2_000_000, login: "bot@synthetic.dl.new" });
    seedPerson(db, 108, { admittedAt: dayStart + 2_000_000 });
    seedInternal(db, 108);
    seedFirstRequest(db, 108, dayStart + 3_000_000);
    seedPerson(db, ADMIN_ID, { admittedAt: dayStart + 2_000_000 });
    seedFirstRequest(db, ADMIN_ID, dayStart + 3_000_000);

    const act = await directory(service).rollupActivationSummary({ now: NOW, days: 7, adminIds: [ADMIN_ID] });
    assert.equal(act.source, "rollup");
    assert.equal(act.version, 3);
    assert.equal(act.generatedAt, new Date(NOW).toISOString());
    assert.equal(act.daily.length, 7);
    assert.deepEqual(act.experiments, ["a1", "d1", "r1", "c1"]);
    assert.equal(act.daily[6]!.date, new Date(dayStart).toISOString().slice(0, 10));

    const today = act.daily[6]!;
    // External today: 100, 101, 102, 103 = 4 (105 blocked, 106 admin-admitted, 107 synthetic, 108 internal, ADMIN_ID).
    assert.equal(today.newSignupsNotBlocked, 4);
    assert.equal(today.firstRequestSameDay, 2); // 100, 101
    assert.equal(today.firstRequestSameDayRate, 0.5);
    // 4 Nov 2026 is before ENG-88's 3 Dec 2026 first full day, so today is not marked recorded.
    assert.equal(today.firstRequestRecorded, false);

    const yesterday = act.daily[5]!;
    assert.equal(yesterday.newSignupsNotBlocked, 1); // 104
    // first_request_at falls the next day, so not same-day here.
    assert.equal(yesterday.firstRequestSameDay, 0);
    assert.equal(yesterday.firstRequestRecorded, false);

    // Every other day is a zero row and not recorded.
    for (const day of act.daily.slice(0, 5)) {
      assert.equal(day.newSignupsNotBlocked, 0);
      assert.equal(day.firstRequestSameDay, 0);
      assert.equal(day.firstRequestSameDayRate, 0);
      assert.equal(day.firstRequestRecorded, false);
      assert.deepEqual(day.experiments, []);
    }
  });

  it("marks days before ENG-88's first full day as not recorded and days from 3 Dec 2026 as recorded even with no first requests", async () => {
    // ENG-88 / ENG-138: first_request_at was recorded from the funnel event log (merged 05:56 UTC
    // on 2 Dec 2026), so 3 Dec UTC is the first full day. Two days of sign-ups with no first
    // request: 2 Dec is not recorded, 3 Dec is a real zero.
    const now = Date.parse("2026-12-03T12:00:00.000Z");
    const day3 = Math.floor(now / DAY_MS);
    const day2 = day3 - 1;
    const service = await createService();
    const db = directoryDb(service);
    seedPerson(db, 200, { admittedAt: day2 * DAY_MS + 1000 });
    seedPerson(db, 201, { admittedAt: day3 * DAY_MS + 1000 });
    const act = await directory(service).rollupActivationSummary({ now, days: 2, adminIds: [] });
    const before = act.daily[0]!;
    assert.equal(before.date, "2026-12-02");
    assert.equal(before.newSignupsNotBlocked, 1);
    assert.equal(before.firstRequestSameDay, 0);
    assert.equal(before.firstRequestRecorded, false);
    const started = act.daily[1]!;
    assert.equal(started.date, "2026-12-03");
    assert.equal(started.newSignupsNotBlocked, 1);
    assert.equal(started.firstRequestSameDay, 0);
    assert.equal(started.firstRequestRecorded, true);
  });

  it("marks a day with no sign-ups as recorded once it is after ENG-88's first full day (empty is 0, not missing)", async () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    const service = await createService();
    const act = await directory(service).rollupActivationSummary({ now, days: 4, adminIds: [ADMIN_ID] });
    assert.deepEqual(act.daily.slice(0, 3).map((day) => [day.date, day.firstRequestRecorded]), [
      ["2026-12-03", true],
      ["2026-12-04", true],
      ["2026-12-05", true],
    ]);
  });

  it("counts experiment reach per arm per UTC day, first assignment row per account and arm, external accounts only", async () => {
    const service = await createService();
    const db = directoryDb(service);
    const dayStart = TODAY * DAY_MS;
    const yesterdayStart = (TODAY - 1) * DAY_MS;
    seedPerson(db, 300);
    seedPerson(db, 301);
    seedPerson(db, 302);
    seedPerson(db, 303);
    seedPerson(db, 304, { status: "blocked" });
    seedPerson(db, 305, { login: "bot@synthetic.dl.new" });
    seedPerson(db, 306);
    seedInternal(db, 306);
    seedPerson(db, 307);

    // D1: three treatment, two control today; a duplicate row for 300 counts once; 300 had an
    // earlier control row yesterday (first assignment per account+arm: the control row stays
    // yesterday, the treatment row is today's).
    seedFunnel(db, "d1_assigned:300", yesterdayStart + 1000, "d1_assigned", 300, { variant: "control" });
    seedFunnel(db, "d1_assigned:300b", dayStart + 1000, "d1_assigned", 300, { variant: "treatment" });
    seedFunnel(db, "d1_assigned:300c", dayStart + 2000, "d1_assigned", 300, { variant: "treatment" });
    seedFunnel(db, "d1_assigned:301", dayStart + 3000, "d1_assigned", 301, { variant: "treatment" });
    seedFunnel(db, "d1_assigned:302", dayStart + 4000, "d1_assigned", 302, { variant: "treatment" });
    seedFunnel(db, "d1_assigned:303", dayStart + 5000, "d1_assigned", 303, { variant: "control" });
    seedFunnel(db, "d1_assigned:305", dayStart + 6000, "d1_assigned", 305, { variant: "treatment" });
    seedFunnel(db, "d1_assigned:306", dayStart + 7000, "d1_assigned", 306, { variant: "treatment" });
    seedFunnel(db, "d1_assigned:307", dayStart + 8000, "d1_assigned", 307, { variant: "control" });
    // Blocked accounts still count in reach? No: reach is external accounts not blocked, same
    // population as the sign-ups count (blocked 304 left out).
    seedFunnel(db, "d1_assigned:304", dayStart + 7500, "d1_assigned", 304, { variant: "treatment" });
    // A row with no arm prop is ignored.
    seedFunnel(db, "a1_assigned:301", dayStart + 9000, "a1_assigned", 301, {});
    // A1: one treatment today (307), one control yesterday (300).
    seedFunnel(db, "a1_assigned:307", dayStart + 9500, "a1_assigned", 307, { variant: "treatment" });
    seedFunnel(db, "a1_assigned:300", yesterdayStart + 500, "a1_assigned", 300, { variant: "control" });
    // R1: arm key is `arm`.
    seedFunnel(db, "r1_assigned:302", dayStart + 10_000, "r1_assigned", 302, { arm: "treatment" });
    // c1: variant key, control holdout.
    seedFunnel(db, "c1_assigned:303", dayStart + 11_000, "c1_assigned", 303, { variant: "control" });

    const act = await directory(service).rollupActivationSummary({ now: NOW, days: 7, adminIds: [] });
    const today = act.daily[6]!;
    const byId = new Map(today.experiments.map((e) => [e.id, e.assigned] as const));
    // d1 today: 300, 301, 302 treatment (3); 303, 307 control (2).
    assert.deepEqual(byId.get("d1"), { control: 2, treatment: 3 });
    assert.deepEqual(byId.get("a1"), { treatment: 1 });
    assert.deepEqual(byId.get("r1"), { treatment: 1 });
    assert.deepEqual(byId.get("c1"), { control: 1 });

    const yesterday = act.daily[5]!;
    const yById = new Map(yesterday.experiments.map((e) => [e.id, e.assigned] as const));
    assert.deepEqual(yById.get("d1"), { control: 1 });
    assert.deepEqual(yById.get("a1"), { control: 1 });
    assert.equal(yById.has("r1"), false);

    // Other days have no experiments.
    assert.deepEqual(act.daily[0]!.experiments, []);
  });
});

describe("activation rollup through the tick and the route (ENG-1237)", () => {
  it("stores activation on the same VITALS row, serves it on /v1/admin/rollup-usage.json while adminReportsOff is on, and keeps usage when activation fails", async (t) => {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    let get = (path: string) => service.request("GET", path, { headers: { cookie } });
    let postConfig = (body: Record<string, unknown>) => service.request("POST", "/v1/admin/config", { headers: { cookie }, body });

    const db = directoryDb(service);
    const today = Math.floor(service.clock.now / DAY_MS);
    const dayStart = today * DAY_MS;
    seedPerson(db, 400, { admittedAt: dayStart + 1000 });
    seedFirstRequest(db, 400, dayStart + 2000);
    seedPerson(db, 401, { admittedAt: dayStart + 3000 });
    seedFunnel(db, "d1_assigned:400", dayStart + 4000, "d1_assigned", 400, { variant: "treatment" });

    assert.equal((await postConfig({ adminReportsOff: true })).status, 200);
    await scheduled(service, PROBE_CRON);

    const response = await get("/v1/admin/rollup-usage.json");
    assert.equal(response.status, 200);
    const body = (await response.json()) as RollupUsage;
    assert.equal(body.source, "rollup");
    assert.ok(body.activation, "activation section present");
    assert.equal(body.activation!.daily.length, 28);
    const lastAct = body.activation!.daily[27]!;
    assert.equal(lastAct.newSignupsNotBlocked, 2);
    assert.equal(lastAct.firstRequestSameDay, 1);
    assert.equal(lastAct.firstRequestSameDayRate, 0.5);
    assert.deepEqual(lastAct.experiments, [{ id: "d1", assigned: { treatment: 1 } }]);
    // The usage half is unchanged on the same row.
    assert.equal(body.daily.length, 28);

    // Activation read fails next hour: the usage rollup is still stored and served, activation absent.
    const dir = directory(service);
    t.mock.method(dir, "rollupActivationSummary", async () => {
      throw new Error("activation boom");
    });
    service.clock.now += ROLLUP_REFRESH_INTERVAL_MS;
    // The admin session cookie is short-lived in real time: sign in again at the new clock so
    // the reads below are not refused 401 for an expired session.
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const secondCookie = await adminCookie(service);
    get = (path: string) => service.request("GET", path, { headers: { cookie: secondCookie } });
    postConfig = (body: Record<string, unknown>) => service.request("POST", "/v1/admin/config", { headers: { cookie: secondCookie }, body });
    await scheduled(service, PROBE_CRON);
    const second = await get("/v1/admin/rollup-usage.json");
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as RollupUsage;
    assert.equal(secondBody.activation, undefined);
    assert.equal(secondBody.daily.length, 28);
    assert.equal((await vitals(service).rollupUsageAt()), service.clock.now);

    // Clearing adminReportsOff brings the heavy reads back; the rollup route keeps answering.
    assert.equal((await postConfig({ adminReportsOff: null })).status, 200);
    assert.equal((await get("/v1/admin/rollup-usage.json")).status, 200);
    assert.equal((await get("/v1/admin/metrics")).status, 200);
  });
});

// ─── ENG-1237 (Ash 09:05 SGT): referred sign-ups by the friend's sign-up UTC day ─────────────

function seedReferral(db: DatabaseSync, referredId: number, referrerId: number | null, at: number, outcome: string): void {
  db.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (?, ?, ?, ?, ?)").run(referredId, referrerId, "code", at, outcome);
}

function seedReferralReward(db: DatabaseSync, referredId: number, referrerId: number, at: number): void {
  db.prepare("INSERT INTO referral_rewards (referred_id, referrer_id, at) VALUES (?, ?, ?)").run(referredId, referrerId, at);
}

describe("Directory rollupActivationSummary: referred sign-ups by sign-up day (ENG-1237)", () => {
  it("buckets referrals by date(referrals.at) from 18 Dec, with ok and rewarded as separate counts on the sign-up day", async () => {
    const service = await createService();
    const db = directoryDb(service);
    // A fixed clock so the 18 Dec start is deterministic: 4 Jan 2027 12:00 UTC (no other test
    // can seed the referral tables, so the query does not depend on run order).
    const now = Date.UTC(2027, 0, 4, 12, 0, 0);
    const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

    // 18 Dec: one ok (rewarded, reward paid the NEXT day: stays on 18 Dec), one ok (not yet rewarded).
    seedReferral(db, 1, 10, day("2026-12-18") + 3_600_000, "ok");
    seedReferralReward(db, 1, 10, day("2026-12-19") + 1000);
    seedReferral(db, 2, 10, day("2026-12-18") + 7_200_000, "ok");
    // 25 Dec: one self, one unknown_code, one same_network: none counted in ok; one ok, not rewarded.
    seedReferral(db, 3, null, day("2026-12-25") + 1000, "self");
    seedReferral(db, 4, null, day("2026-12-25") + 2000, "unknown_code");
    seedReferral(db, 5, 10, day("2026-12-25") + 3000, "same_network");
    seedReferral(db, 6, 10, day("2026-12-25") + 4000, "ok");
    // 26 Dec: two ok, both rewarded: one reward on 26 (by at), one reward on 28 (by at), both stay
    // on the friend's sign-up day 26 Dec.
    seedReferral(db, 7, 11, day("2026-12-26") + 1000, "ok");
    seedReferralReward(db, 7, 11, day("2026-12-26") + 5000);
    seedReferral(db, 8, 11, day("2026-12-26") + 2000, "ok");
    seedReferralReward(db, 8, 11, day("2026-12-28") + 5000);
    // 17 Dec: before the 18 Dec start: not listed.
    seedReferral(db, 9, 12, day("2026-12-17") + 1000, "ok");

    // People, first requests, experiment arm rows, admin and internal accounts seeded too: the
    // referred counts must not depend on them.
    seedPerson(db, 500, { admittedAt: day("2026-12-26") + 10_000 });
    seedFirstRequest(db, 500, day("2026-12-26") + 20_000);
    seedFunnel(db, "d1_assigned:500", day("2026-12-26") + 30_000, "d1_assigned", 500, { variant: "treatment" });
    seedPerson(db, 501, { status: "blocked" });
    seedPerson(db, 502, { admittedVia: "admin" });
    seedPerson(db, 503, { login: "bot@synthetic.dl.new" });
    seedInternal(db, 504);
    seedPerson(db, 505);
    seedPerson(db, 506, { admittedAt: day("2026-12-26") + 40_000 });
    seedPerson(db, ADMIN_ID);

    const act = await directory(service).rollupActivationSummary({ now, days: 28, adminIds: [ADMIN_ID] });
    assert.equal(act.version, 3);
    const referred = act.referredSignupsBySignupDay!;
    assert.ok(referred.length > 0);
    // The 28-day window starts 8 Dec; the referred list starts 18 Dec on purpose.
    assert.equal(act.daily[0]!.date, "2026-12-08");
    assert.equal(referred[0]!.date, "2026-12-18");
    assert.equal(referred[referred.length - 1]!.date, "2027-01-04");
    const byDate = new Map(referred.map((d) => [d.date, d] as const));
    const z = { rewarded: 0, notRewarded: 0 };
    assert.deepEqual(byDate.get("2026-12-18"), { date: "2026-12-18", ok: 2, rewarded: 1, firstRequest24h: z });
    assert.deepEqual(byDate.get("2026-12-25"), { date: "2026-12-25", ok: 1, rewarded: 0, firstRequest24h: z });
    assert.deepEqual(byDate.get("2026-12-26"), { date: "2026-12-26", ok: 2, rewarded: 2, firstRequest24h: z });
    // A day with no referrals is a zero row.
    assert.deepEqual(byDate.get("2026-12-20"), { date: "2026-12-20", ok: 0, rewarded: 0, firstRequest24h: z });
    // 17 Dec is not in the list.
    assert.equal(byDate.has("2026-12-17"), false);
    assert.equal(referred.reduce((sum, d) => sum + d.ok, 0), 5);
    assert.equal(referred.reduce((sum, d) => sum + d.rewarded, 0), 3);
    assert.ok(act.definitions.referredSignupsBySignupDay?.includes("referrals.at"));
  });

  it("counts referred friends whose first request falls within 24h of sign-up, split rewarded vs not rewarded (ENG-1237)", async () => {
    const service = await createService();
    const db = directoryDb(service);
    const now = Date.UTC(2027, 0, 4, 12, 0, 0);
    const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
    const t0 = day("2026-12-24");

    // 24 Dec: 6 ok referred friends.
    // 601 rewarded, first request 2h after sign-up -> rewarded counted.
    seedPerson(db, 601);
    seedFirstRequest(db, 601, t0 + 7_200_000);
    seedReferral(db, 601, 10, t0, "ok");
    seedReferralReward(db, 601, 10, t0 + 7_300_000);
    // 602 not rewarded, first request 1h after -> notRewarded counted.
    seedPerson(db, 602);
    seedFirstRequest(db, 602, t0 + 3_600_000);
    seedReferral(db, 602, 10, t0, "ok");
    // 603 rewarded, first request exactly at +24h -> counted (inclusive window).
    seedPerson(db, 603);
    seedFirstRequest(db, 603, t0 + 86_400_000);
    seedReferral(db, 603, 10, t0, "ok");
    seedReferralReward(db, 603, 10, t0 + 86_400_000);
    // 604 rewarded, first request 24h + 1ms after -> too late, not counted.
    seedPerson(db, 604);
    seedFirstRequest(db, 604, t0 + 86_400_001);
    seedReferral(db, 604, 10, t0, "ok");
    seedReferralReward(db, 604, 10, t0 + 86_400_001);
    // 605 not rewarded, never requested -> not counted.
    seedPerson(db, 605);
    seedReferral(db, 605, 10, t0, "ok");
    // 606 not rewarded, first request BEFORE the referral row -> not counted.
    seedPerson(db, 606);
    seedFirstRequest(db, 606, t0 - 1000);
    seedReferral(db, 606, 10, t0, "ok");

    const act = await directory(service).rollupActivationSummary({ now, days: 28, adminIds: [] });
    const row = act.referredSignupsBySignupDay!.find((d) => d.date === "2026-12-24")!;
    assert.equal(row.ok, 6);
    assert.equal(row.rewarded, 3);
    assert.deepEqual(row.firstRequest24h, { rewarded: 2, notRewarded: 1 });
    assert.ok(act.definitions.referredSignupsBySignupDay?.includes("firstRequest24h"));
  });
});
