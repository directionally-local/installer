import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, errorCode, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { PROBE_CRON } from "../src/probes.js";
import { summarizeRollupUsage, VITALS_OBJECT_NAME, weekStartIso, type RollupActiveDay, type RollupPerson, type RollupPersonDay } from "../src/vitals-usage.js";
import { refreshRollupUsage } from "../src/rollup-usage.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-11-04T12:00:00.000Z"); // a Wednesday
const TODAY = Math.floor(NOW / DAY_MS);

function dayRow(day: number, githubId: number, overrides: Partial<RollupPersonDay> = {}): RollupPersonDay {
  return { day, githubId, isAdmin: false, requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, costUsd: 0, errors: 0, ...overrides };
}

function person(githubId: number, overrides: Partial<RollupPerson> = {}): RollupPerson {
  return { githubId, admittedAt: NOW - 30 * DAY_MS, admittedVia: "github", status: "active", login: `user${githubId}`, ...overrides };
}

describe("summarizeRollupUsage (ENG-1131)", () => {
  it("excludes admins, is_admin rows, admitted_via admin and synthetic logins from the external numbers", () => {
    const rows: RollupPersonDay[] = [
      dayRow(TODAY, 10, { requests: 5, promptTokens: 1000, cachedTokens: 250, completionTokens: 100, costUsd: 0.1234, errors: 1 }),
      dayRow(TODAY, 11, { requests: 2, promptTokens: 500, cachedTokens: 0, completionTokens: 50, costUsd: 0.5, errors: 0 }),
      dayRow(TODAY, 12, { requests: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 10, costUsd: 0.01, errors: 0 }),
      dayRow(TODAY, 13, { requests: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 10, costUsd: 0.01, errors: 0 }),
      dayRow(TODAY, 14, { requests: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 10, costUsd: 0.01, errors: 0 }),
      dayRow(TODAY, 15, { requests: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 10, costUsd: 0.01, errors: 0 }),
      dayRow(TODAY, 16, { isAdmin: true, requests: 9, promptTokens: 9000, cachedTokens: 9000, completionTokens: 900, costUsd: 9, errors: 9 }),
    ];
    const people: RollupPerson[] = [
      person(10),
      person(11, { admittedVia: "admin" }),
      person(12, { login: "bot@synthetic.dl.new" }),
      person(13, { status: "blocked" }),
      person(14),
      person(15),
      person(16),
      person(ADMIN_ID),
    ];
    const activeDays: RollupActiveDay[] = [10, 11, 12, 13, 14, 15, 16, ADMIN_ID].map((githubId) => ({ day: TODAY, githubId }));
    const usage = summarizeRollupUsage({ now: NOW, days: 28, adminIds: [ADMIN_ID], rows, people, activeDays });

    assert.equal(usage.source, "rollup");
    assert.equal(usage.generatedAt, new Date(NOW).toISOString());
    assert.equal(usage.to, new Date(NOW).toISOString());
    assert.equal(usage.from, new Date((TODAY - 27) * DAY_MS).toISOString());
    assert.equal(usage.daily.length, 28);
    assert.equal(usage.daily[0]!.date, new Date((TODAY - 27) * DAY_MS).toISOString().slice(0, 10));
    assert.equal(usage.daily[27]!.date, new Date(TODAY * DAY_MS).toISOString().slice(0, 10));

    const today = usage.daily[27]!;
    // External: 10, 13, 14, 15 (11 admitted via admin, 12 synthetic, 16 is_admin, ADMIN_ID admin).
    assert.equal(today.activePeople, 4);
    assert.equal(today.activePeopleInclInternal, 8);
    // Usage sums only the non-admin rows (10, 11, 12, 13, 14, 15).
    assert.equal(today.requests, 5 + 2 + 1 + 1 + 1 + 1);
    assert.equal(today.tokensIn, 1000 + 500 + 100 + 100 + 100 + 100);
    assert.equal(today.tokensCached, 250);
    assert.equal(today.tokensOut, 100 + 50 + 10 + 10 + 10 + 10);
    assert.equal(today.cachedShare, Math.round((250 / 1900) * 10000) / 10000);
    assert.equal(today.costUsd, Math.round((0.1234 + 0.5 + 0.01 + 0.01 + 0.01 + 0.01) * 100) / 100);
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

  it("counts distinct active people per day and new sign-ups per UTC day", () => {
    const rows: RollupPersonDay[] = [dayRow(TODAY, 20, { requests: 1 }), dayRow(TODAY, 20, { requests: 1 })];
    const people: RollupPerson[] = [
      person(20, { admittedAt: TODAY * DAY_MS + 1000 }),
      person(21, { admittedAt: TODAY * DAY_MS + 2000 }),
      person(22, { admittedAt: TODAY * DAY_MS + 3000, admittedVia: "admin" }),
      person(23, { admittedAt: TODAY * DAY_MS + 4000, login: "x@synthetic.dl.new" }),
      person(24, { admittedAt: (TODAY - 1) * DAY_MS + 5000 }),
    ];
    const activeDays: RollupActiveDay[] = [
      { day: TODAY, githubId: 20 },
      { day: TODAY, githubId: 20 },
      { day: TODAY, githubId: 21 },
      { day: TODAY, githubId: 22 },
      { day: TODAY, githubId: 23 },
      { day: TODAY, githubId: 24 },
    ];
    const usage = summarizeRollupUsage({ now: NOW, days: 7, adminIds: [], rows, people, activeDays });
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

  it("builds weekly active numbers for every overlapping UTC week, oldest first, with blocked counts", () => {
    const rows: RollupPersonDay[] = [];
    const people: RollupPerson[] = [
      person(30),
      person(31, { status: "blocked" }),
      person(32, { admittedVia: "admin" }),
      person(33, { login: "bot@synthetic.dl.new" }),
      person(34),
    ];
    const activeDays: RollupActiveDay[] = [
      { day: TODAY, githubId: 30 },
      { day: TODAY, githubId: 31 },
      { day: TODAY, githubId: 32 },
      { day: TODAY, githubId: 33 },
      { day: TODAY, githubId: 34 },
      { day: TODAY - 7, githubId: 30 },
    ];
    const usage = summarizeRollupUsage({ now: NOW, days: 28, adminIds: [], rows, people, activeDays });
    assert.equal(usage.weeklyActive.length, 2);
    assert.equal(usage.weeklyActive[0]!.weekStart, weekStartIso((TODAY - 7) * DAY_MS));
    assert.equal(usage.weeklyActive[1]!.weekStart, weekStartIso(TODAY * DAY_MS));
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

  it("returns zero rows (not NaN) for empty inputs and ignores days outside the window", () => {
    const usage = summarizeRollupUsage({ now: NOW, days: 3, adminIds: [], rows: [dayRow(TODAY - 10, 40, { requests: 5 })], people: [], activeDays: [{ day: TODAY - 10, githubId: 40 }] });
    assert.equal(usage.daily.length, 3);
    assert.equal(usage.weeklyActive.length, 0);
    for (const day of usage.daily) {
      assert.equal(day.activePeople, 0);
      assert.equal(day.requests, 0);
      assert.equal(day.cachedShare, 0);
      assert.equal(day.costUsd, 0);
      assert.ok(Number.isFinite(day.cachedShare));
    }
    const empty = summarizeRollupUsage({ now: NOW, days: 1, adminIds: [], rows: [], people: [], activeDays: [] });
    assert.equal(empty.daily.length, 1);
    assert.equal(empty.daily[0]!.date, new Date(TODAY * DAY_MS).toISOString().slice(0, 10));
    assert.equal(empty.daily[0]!.cachedShare, 0);
  });

  it("weekStartIso is the Monday 00:00 UTC of the day", () => {
    assert.equal(weekStartIso(Date.parse("2026-11-04T12:00:00.000Z")), "2026-11-02"); // Wednesday -> Monday
    assert.equal(weekStartIso(Date.parse("2026-11-02T00:00:00.000Z")), "2026-11-02"); // Monday
    assert.equal(weekStartIso(Date.parse("2026-11-08T23:59:59.000Z")), "2026-11-02"); // Sunday
    assert.equal(weekStartIso(Date.parse("2026-11-09T00:00:00.000Z")), "2026-11-09"); // next Monday
  });
});

function directoryDb(service: Service): DatabaseSync {
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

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
    db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, ?)").run(50, "alice", "active", service.clock.now - 2 * DAY_MS, "github");
    db.prepare("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, ?, 0, 3, 1000, 250, 100, 0, 0.25, 1)").run(today, 50);

    assert.equal((await postConfig({ adminReportsOff: true })).status, 200);
    assert.equal((await get("/v1/admin/metrics")).status, 503);
    assert.equal(await errorCode(await get("/v1/admin/metrics")), "admin_reports_off");

    // The 10-minute tick builds the rollup in the VITALS DO.
    await scheduled(service, PROBE_CRON);

    const response = await get("/v1/admin/rollup-usage.json");
    assert.equal(response.status, 200);
    const body = (await response.json()) as { source: string; daily: Array<{ date: string; activePeople: number; requests: number; tokensIn: number; tokensCached: number; tokensOut: number; costUsd: number; errors: number; cachedShare: number }>; weeklyActive: unknown[] };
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
    const env = service.env as { DIRECTORY?: unknown; VITALS?: { getByName(name: string): { rollupUsage(): Promise<unknown> } } };
    await refreshRollupUsage(env as never, service.clock.now, [ADMIN_ID]);
    const stored = await env.VITALS!.getByName(VITALS_OBJECT_NAME).rollupUsage();
    assert.ok(stored !== null);
    assert.equal((stored as { source: string }).source, "rollup");
    assert.equal((stored as { daily: unknown[] }).daily.length, 28);

    // Unbound VITALS: returns quietly, no throw.
    await refreshRollupUsage({ DIRECTORY: env.DIRECTORY } as never, service.clock.now, [ADMIN_ID]);
  });
});
