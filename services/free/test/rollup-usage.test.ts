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
