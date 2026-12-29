import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { PROBE_CRON } from "../src/probes.js";
import type { DirectoryObject } from "../src/directory-object.js";

async function openService(): Promise<{ service: Service; cookie: string }> {
  const service = await createService({ OPEN_ADMISSION: "true" });
  return { service, cookie: await adminCookie(service) };
}

function cacheRows(service: Service): Array<{ name: string; body: string; built_at: number }> {
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT name, body, built_at FROM dashboard_csv_cache ORDER BY name").all() as Array<{ name: string; body: string; built_at: number }>;
}

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

describe("dashboard CSV cache (ENG-926)", () => {
  it("returns 503 for referrals and upstreams until the cache is built, while other CSVs still work", async () => {
    const { service, cookie } = await openService();
    for (const table of ["referrals", "upstreams"]) {
      const response = await service.request("GET", `/admin/dashboard/${table}.csv`, { headers: { cookie } });
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), "120");
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "cache_building");
    }
    assert.deepEqual(cacheRows(service), []);
    const funnel = await service.request("GET", "/admin/dashboard/funnel.csv", { headers: { cookie } });
    assert.equal(funnel.status, 200);
    assert.match(await funnel.text(), /^signup_week,signed_up,first_request,weekly_active\r\n/);
  });

  it("serves both cached CSVs after a refresh and stores both rows", async () => {
    const { service, cookie } = await openService();
    const { refreshDashboardCsvCache } = await import("../src/app.js");
    await refreshDashboardCsvCache(service.env as never, () => service.clock.now);
    const rows = cacheRows(service);
    assert.deepEqual(rows.map((row) => row.name), ["referrals", "upstreams"]);
    assert.ok(rows.every((row) => row.built_at === service.clock.now));
    assert.ok(rows.every((row) => row.body.length > 0));

    const referrals = await service.request("GET", "/admin/dashboard/referrals.csv", { headers: { cookie } });
    assert.equal(referrals.status, 200);
    assert.equal(referrals.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(referrals.headers.get("content-disposition") ?? "", /^attachment; filename="free-referrals-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(referrals.headers.get("x-dashboard-csv-built-at"), String(service.clock.now));
    const referralLines = (await referrals.text()).trim().split("\r\n");
    assert.equal(referralLines[0], "links_used,signups,blocked,became_active,became_paid,became_paid_subscription,became_paid_topup,referrer_paid,bonus_tokens_this_week,people_with_bonus");
    assert.equal(referralLines[1]!.split(",").length, 10);

    const upstreams = await service.request("GET", "/admin/dashboard/upstreams.csv", { headers: { cookie } });
    assert.equal(upstreams.status, 200);
    assert.equal(upstreams.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(upstreams.headers.get("content-disposition") ?? "", /^attachment; filename="free-upstreams-\d{4}-\d{2}-\d{2}\.csv"$/);
    const upstreamLines = (await upstreams.text()).trim().split("\r\n");
    assert.match(upstreamLines[0]!, /^window,upstream,requests,errors,/);
    assert.ok(upstreamLines.length >= 2);
  });

  for (const age of [0, 10 * 60 * 1000, 60 * 60 * 1000]) {
    it(`skips dashboard reads, writes and build logs when both caches are ${age} ms old`, async (t) => {
      const { service } = await openService();
      const directory = service.namespaces.DIRECTORY!.getByName("directory") as DirectoryObject;
      const builtAt = service.clock.now - age;
      await directory.saveDashboardCsv("referrals", "cached referrals", builtAt);
      await directory.saveDashboardCsv("upstreams", "cached upstreams", builtAt);
      const build = t.mock.method(directory, "dashboard");
      const save = t.mock.method(directory, "saveDashboardCsv");
      const gate = t.mock.method(directory, "gate");
      const log = t.mock.method(console, "log", () => {});
      const before = cacheRows(service);
      const { refreshDashboardCsvCache } = await import("../src/app.js");
      await refreshDashboardCsvCache(service.env as never, () => service.clock.now);
      assert.equal(build.mock.callCount(), 0);
      assert.equal(save.mock.callCount(), 0);
      assert.equal(gate.mock.callCount(), 0);
      assert.equal(log.mock.callCount(), 0);
      assert.deepEqual(cacheRows(service), before);
    });
  }

  for (const missing of [false, true]) {
    it(`rebuilds both CSVs once when one cache is ${missing ? "missing" : "older than 60 minutes"}`, async (t) => {
      const { service } = await openService();
      const directory = service.namespaces.DIRECTORY!.getByName("directory") as DirectoryObject;
      await directory.saveDashboardCsv("referrals", "fresh", service.clock.now);
      if (!missing) await directory.saveDashboardCsv("upstreams", "stale", service.clock.now - 60 * 60 * 1000 - 1);
      const build = t.mock.method(directory, "dashboard");
      const save = t.mock.method(directory, "saveDashboardCsv");
      const { refreshDashboardCsvCache } = await import("../src/app.js");
      await refreshDashboardCsvCache(service.env as never, () => service.clock.now);
      assert.equal(build.mock.callCount(), 1);
      assert.equal(save.mock.callCount(), 2);
      assert.ok(cacheRows(service).every((row) => row.built_at === service.clock.now));
    });
  }

  it("logs build wall time including cache saves, and does not log on the next fresh tick", async (t) => {
    const { service } = await openService();
    const directory = service.namespaces.DIRECTORY!.getByName("directory") as DirectoryObject;
    const originalBuild = directory.dashboard.bind(directory);
    t.mock.method(directory, "dashboard", async (...args: Parameters<DirectoryObject["dashboard"]>) => {
      service.clock.now += 12000;
      return originalBuild(...args);
    });
    const originalSave = directory.saveDashboardCsv.bind(directory);
    t.mock.method(directory, "saveDashboardCsv", async (...args: Parameters<DirectoryObject["saveDashboardCsv"]>) => {
      service.clock.now += 5;
      return originalSave(...args);
    });
    const log = t.mock.method(console, "log", () => {});
    const { refreshDashboardCsvCache } = await import("../src/app.js");
    await refreshDashboardCsvCache(service.env as never, () => service.clock.now);
    assert.equal(log.mock.callCount(), 1);
    assert.deepEqual(log.mock.calls[0]!.arguments, ["dashboard csv cache: built in 12010 ms"]);
    await refreshDashboardCsvCache(service.env as never, () => service.clock.now);
    assert.equal(log.mock.callCount(), 1);
  });

  it("preserves old cache rows and emits no success log when the build fails", async (t) => {
    const { service } = await openService();
    const directory = service.namespaces.DIRECTORY!.getByName("directory") as DirectoryObject;
    await directory.saveDashboardCsv("referrals", "old", service.clock.now - 60 * 60 * 1000 - 1);
    const before = cacheRows(service);
    t.mock.method(directory, "dashboard", async () => { throw new Error("build failed"); });
    const log = t.mock.method(console, "log", () => {});
    const { refreshDashboardCsvCache } = await import("../src/app.js");
    await assert.rejects(refreshDashboardCsvCache(service.env as never, () => service.clock.now), /build failed/);
    assert.deepEqual(cacheRows(service), before);
    assert.equal(log.mock.callCount(), 0);
  });

  it("writes both cache entries in one scheduled PROBE_CRON tick", async () => {
    const { service } = await openService();
    await scheduled(service, PROBE_CRON);
    const rows = cacheRows(service);
    assert.deepEqual(rows.map((row) => row.name), ["referrals", "upstreams"]);
    assert.ok(rows.every((row) => row.built_at === service.clock.now));
    assert.ok(rows.every((row) => row.body.length > 0));
  });

  it("skips the heavy build while adminReportsOff is on (ENG-1180 step 2)", async () => {
    const { service, cookie } = await openService();
    const set = await service.request("POST", "/admin/config", { headers: { cookie }, body: { adminReportsOff: true } });
    assert.equal(set.status, 200, await set.clone().text());
    await scheduled(service, PROBE_CRON);
    assert.deepEqual(cacheRows(service), [], "the tick built nothing while reports are off");
  });
});
