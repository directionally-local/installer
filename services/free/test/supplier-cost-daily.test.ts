import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { DatabaseSync as SqliteDatabase } from "node:sqlite";
import { ADMIN_ID, completion, createService, MODEL, NOW, type Service } from "./harness.js";
import { PROBE_CRON } from "../src/probes.js";
import { adminCookie } from "./admin-web.js";
import { pruneSupplierCostDaily, recordSupplierCostDaily, supplierCostDailyOldestDay, supplierCostDailyRows, supplierCostDailyTotals, SUPPLIER_COST_KEEP_DAYS, SUPPLIER_COST_SCHEMA } from "../src/supplier-cost-daily.js";

/**
 * ENG-1148: per-account supplier cost per UTC day kept SUPPLIER_COST_KEEP_DAYS (60) days, past
 * the raw request log's pruning (rawLogKeepDays, 35 by default).
 */

const DAY = 86_400_000;

function entry(service: Service): { state: { db: DatabaseSync; storage: { sql: never } } } {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory") as never;
}
const db = (service: Service) => entry(service).state.db;

/** A node:sqlite stand-in for the Directory's SqlStorage. */
function fakeSql(database: DatabaseSync) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows = database.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, rowsRead: rows.length };
    },
  };
}

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

describe("supplier_cost_daily (ENG-1148)", () => {
  it("sums a request's supplier figure (OpenRouter cash plus credit) per day, account, supplier and model", () => {
    const database = new SqliteDatabase(":memory:");
    for (const statement of SUPPLIER_COST_SCHEMA) database.exec(statement);
    const sql = fakeSql(database);
    const at = Date.UTC(2026, 11, 22, 10, 0, 0);
    // OpenRelay credit, twice on the same day: one row, added up.
    recordSupplierCostDaily(sql as never, { at, githubId: 10, isAdmin: false, upstream: "openrelay", model: MODEL, costUsd: 0.5, creditUsd: 0.25 });
    recordSupplierCostDaily(sql as never, { at: at + 3600_000, githubId: 10, isAdmin: false, upstream: "openrelay", model: MODEL, costUsd: 0.5, creditUsd: 0.5 });
    // OpenRouter counts its cash, not costUsd twice.
    recordSupplierCostDaily(sql as never, { at, githubId: 11, isAdmin: false, upstream: "openrouter", model: MODEL, costUsd: 0.4, creditUsd: undefined });
    // Another UTC day: its own row.
    recordSupplierCostDaily(sql as never, { at: at + DAY, githubId: 10, isAdmin: false, upstream: "inferact", model: MODEL, costUsd: 0.3, creditUsd: 0.3 });
    const rows = supplierCostDailyRows(sql as never, { fromDay: Math.floor(at / DAY), untilDay: Math.floor(at / DAY) + 2, excludeAdmins: [ADMIN_ID] });
    assert.deepEqual(rows, [
      { day: "2026-12-22", githubId: 10, isAdmin: false, upstream: "openrelay", model: MODEL, requests: 2, usd: 0.75, attempts: 0, attemptsUsd: 0 },
      { day: "2026-12-22", githubId: 11, isAdmin: false, upstream: "openrouter", model: MODEL, requests: 1, usd: 0.4, attempts: 0, attemptsUsd: 0 },
      { day: "2026-12-23", githubId: 10, isAdmin: false, upstream: "inferact", model: MODEL, requests: 1, usd: 0.3, attempts: 0, attemptsUsd: 0 },
    ]);
    // Totals per day, and one account only.
    assert.deepEqual(supplierCostDailyTotals(sql as never, { fromDay: Math.floor(at / DAY), untilDay: Math.floor(at / DAY) + 2, excludeAdmins: [ADMIN_ID] }), [
      { date: "2026-12-22", requests: 3, usd: 1.15, attempts: 0, attemptsUsd: 0 },
      { date: "2026-12-23", requests: 1, usd: 0.3, attempts: 0, attemptsUsd: 0 },
    ]);
    assert.deepEqual(supplierCostDailyRows(sql as never, { fromDay: Math.floor(at / DAY), untilDay: Math.floor(at / DAY) + 2, githubId: 11, excludeAdmins: [ADMIN_ID] }).map((row) => [row.githubId, row.usd]), [[11, 0.4]]);
    assert.equal(supplierCostDailyOldestDay(sql as never), Math.floor(at / DAY) * DAY);
    // Admin ids are left out of the customer view (the table keeps their rows with isAdmin).
    recordSupplierCostDaily(sql as never, { at, githubId: ADMIN_ID, isAdmin: true, upstream: "openrelay", model: MODEL, costUsd: 9, creditUsd: 9 });
    assert.equal(supplierCostDailyRows(sql as never, { fromDay: Math.floor(at / DAY), untilDay: Math.floor(at / DAY) + 1, excludeAdmins: [ADMIN_ID] }).some((row) => row.githubId === ADMIN_ID), false);
    assert.equal(supplierCostDailyTotals(sql as never, { fromDay: Math.floor(at / DAY), untilDay: Math.floor(at / DAY) + 1, excludeAdmins: [ADMIN_ID] })[0]!.usd, 1.15);
  });

  it("prunes whole UTC days older than the 60-day keep window and nothing newer", () => {
    const database = new SqliteDatabase(":memory:");
    for (const statement of SUPPLIER_COST_SCHEMA) database.exec(statement);
    const sql = fakeSql(database);
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    const today = Math.floor(now / DAY);
    recordSupplierCostDaily(sql as never, { at: (today - SUPPLIER_COST_KEEP_DAYS - 1) * DAY + 1000, githubId: 10, isAdmin: false, upstream: "openrelay", model: MODEL, costUsd: 1, creditUsd: 1 });
    recordSupplierCostDaily(sql as never, { at: (today - SUPPLIER_COST_KEEP_DAYS) * DAY + 1000, githubId: 10, isAdmin: false, upstream: "openrelay", model: MODEL, costUsd: 2, creditUsd: 2 });
    recordSupplierCostDaily(sql as never, { at: now, githubId: 10, isAdmin: false, upstream: "openrelay", model: MODEL, costUsd: 3, creditUsd: 3 });
    assert.equal(pruneSupplierCostDaily(sql as never, now, SUPPLIER_COST_KEEP_DAYS), 1);
    const rows = supplierCostDailyRows(sql as never, { fromDay: today - 400, untilDay: today + 1, excludeAdmins: [] });
    assert.deepEqual(rows.map((row) => row.usd), [2, 3]);
    assert.equal(SUPPLIER_COST_KEEP_DAYS >= 60, true, "kept at least 60 days (Sina's ask)");
    // Days older than the keep window are deleted even when rawLogKeepDays keeps more (e.g. 400).
    assert.equal(pruneSupplierCostDaily(sql as never, now + 1000 * DAY), 2);
    assert.equal(supplierCostDailyOldestDay(sql as never), null);
  });

  it("keeps per-account cost past the raw-log prune, fills from the retained raw log, and shows it on metrics", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    service.clock.now = NOW;
    service.setLuminal(() => completion({ prompt_tokens: 4000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 3800 } }));
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    const directory = service.directory();
    // 50 days ago, at midday UTC: outside the 35-day raw log, inside the 60-day keep window.
    const old = NOW - 50 * DAY;
    for (const id of [10, 11]) await directory.admit({ githubId: id, login: `p${id}`, isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: old - DAY });
    // OpenRouter records carry costUsd only (no creditUsd); other providers carry creditUsd only.
    const record = (githubId: number, at: number, charge: number, upstream = "openrelay") =>
      directory.recordRequest({ githubId, isAdmin: false, at, model: MODEL, promptTokens: 1000, completionTokens: 10, cachedTokens: 100, chargedTokens: 1010, costUsd: charge, ...(upstream === "openrouter" ? {} : { creditUsd: charge }), upstream, status: "ok", latencyMs: 100 });
    // 50 days ago: outside the 35-day raw log, inside the 60-day keep window.
    await record(10, old, 0.5);
    await record(10, old + 60_000, 0.25);
    await record(11, old + 1000, 0.4, "openrouter");
    // Simulate the deploy here: these three rows were recorded before supplier_cost_daily existed
    // (the watermark sits after them; the rollup has nothing for the old day; the backfill cursor
    // is unset). The rows recorded from now on are live and counted by recordRequest.
    const splitId = (db(service).prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM requests").get() as { id: number }).id;
    db(service).exec(`DELETE FROM supplier_cost_daily WHERE day = ${Math.floor(old / DAY)}`);
    db(service).exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:live_from_id', '${splitId}')`);
    db(service).exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:backfill_cursor', '0')");
    db(service).exec("DELETE FROM settings WHERE key = 'supplier_cost_daily:backfilled'");
    await record(10, NOW - 2 * DAY, 0.1);
    // The tick backfills the pre-deploy rows (one bounded batch) and only then may prune their raw
    // rows: the first tick copies them but prunes nothing above the cursor, the second prunes them.
    await scheduled(service, PROBE_CRON, NOW);
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests WHERE at < ?").get(NOW - 35 * DAY) as { n: number }).n, 3, "rows above the backfill cursor wait");
    await scheduled(service, PROBE_CRON, NOW);
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests WHERE at < ?").get(NOW - 35 * DAY) as { n: number }).n, 0, "raw log pruned at 35 days");
    // Filled once: a further tick adds nothing to the kept rollup.
    const before = (db(service).prepare("SELECT COUNT(*) AS n FROM supplier_cost_daily").get() as { n: number }).n;
    await scheduled(service, PROBE_CRON, NOW);
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM supplier_cost_daily").get() as { n: number }).n, before, "idempotent fill");
    // Client sees the kept rows: metrics (range covering the old day) and the customer-supplier endpoint.
    const metrics = (await (await service.request("GET", `/v1/admin/metrics?from=${new Date(old - DAY).toISOString()}&to=${new Date(NOW + DAY).toISOString()}`, { headers: { cookie } })).json()) as { supplierCostDaily: { rows: Array<{ day: string; githubId: number; upstream: string; requests: number; usd: number; isAdmin: boolean }>; totals: Array<{ date: string; requests: number; usd: number }> } };
    const oldDay = new Date(old).toISOString().slice(0, 10);
    assert.deepEqual(
      metrics.supplierCostDaily.rows.filter((row) => row.day === oldDay).map((row) => [row.githubId, row.upstream, row.requests, row.usd, row.isAdmin]),
      [
        [10, "openrelay", 2, 0.75, false],
        [11, "openrouter", 1, 0.4, false],
      ],
    );
    assert.deepEqual(metrics.supplierCostDaily.totals.find((row) => row.date === oldDay), { date: oldDay, requests: 3, usd: 1.15, attempts: 0, attemptsUsd: 0 });
    // The raw-log report has pruned those days; the kept rollup still has them.
    const since = old - DAY;
    const until = Math.min(service.clock.now, NOW + DAY);
    const cscResponse = await service.request("GET", `/v1/admin/customer-supplier-cost.json?since=${since}&until=${until}&by=account`, { headers: { cookie } });
    assert.equal(cscResponse.status, 200, await cscResponse.clone().text());
    const csc = (await cscResponse.json()) as { rows: Array<{ day: string }>; coverage: { kept: { days: number; oldestDay: string | null; rows: Array<{ day: string; githubId: number; usd: number }> } } };
    assert.equal(csc.rows.some((row) => row.day === oldDay), false, "raw log has no rows that old");
    assert.equal(csc.coverage.kept.days, 60);
    assert.equal(csc.coverage.kept.oldestDay, new Date(Math.floor(old / DAY) * DAY).toISOString());
    assert.deepEqual(csc.coverage.kept.rows.filter((row) => row.day === oldDay).map((row) => [row.githubId, row.usd]), [[10, 0.75], [11, 0.4]]);
    // A live request on recordRequest writes the rollup too, beside the raw row.
    await record(10, NOW, 0.2);
    const today = new Date(NOW).toISOString().slice(0, 10);
    const kept = supplierCostDailyRows(fakeSql(db(service)) as never, { fromDay: Math.floor(NOW / DAY), untilDay: Math.floor(NOW / DAY) + 1, excludeAdmins: [ADMIN_ID] });
    assert.deepEqual(kept.filter((row) => row.day === today).map((row) => [row.githubId, row.requests, row.usd]), [[10, 1, 0.2]]);
    // A day past the keep window is dropped by the same tick; 60 days back stays.
    service.clock.now = NOW + 30 * DAY;
    await scheduled(service, PROBE_CRON, service.clock.now);
    assert.equal(supplierCostDailyRows(fakeSql(db(service)) as never, { fromDay: 0, untilDay: Math.floor(service.clock.now / DAY) + 1, excludeAdmins: [ADMIN_ID] }).some((row) => row.day === oldDay), false, "older than 60 days dropped");
  });

  it("backfills the deploy day split: pre-deploy raw rows plus live rows add up to every request on that day", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    service.clock.now = NOW;
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: NOW - 10 * DAY });
    const day = Math.floor(NOW / DAY);
    const at = day * DAY + 3_600_000;
    const record = (charge: number) =>
      directory.recordRequest({ githubId: 10, isAdmin: false, at, model: MODEL, promptTokens: 1000, completionTokens: 10, cachedTokens: 100, chargedTokens: 1010, costUsd: charge, creditUsd: charge, upstream: "openrelay", status: "ok", latencyMs: 100 });
    // Two requests recorded before the deploy (the table did not exist yet).
    await record(0.1);
    await record(0.2);
    // Deploy: watermark after those two, rollup row for the day removed, backfill cursor unset.
    const splitId = (db(service).prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM requests").get() as { id: number }).id;
    db(service).exec(`DELETE FROM supplier_cost_daily WHERE day = ${day}`);
    db(service).exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:live_from_id', '${splitId}')`);
    db(service).exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:backfill_cursor', '0')");
    db(service).exec("DELETE FROM settings WHERE key = 'supplier_cost_daily:backfilled'");
    // One live request, same day and key, counted by recordRequest as it is written.
    await record(0.4);
    // Backfill adds the two pre-deploy rows to the same day row: 3 requests, 0.1 + 0.2 + 0.4.
    const result = await directory.backfillSupplierCostDaily(NOW, 100);
    assert.deepEqual(result, { done: true, copied: 2 });
    const rows = supplierCostDailyRows(fakeSql(db(service)) as never, { fromDay: day, untilDay: day + 1, excludeAdmins: [ADMIN_ID] });
    assert.deepEqual(rows.map((row) => [row.githubId, row.requests, row.usd]), [[10, 3, 0.7]]);
  });

  it("backfills in bounded batches (one per call) and the pruner waits for the backfill cursor", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    service.clock.now = NOW;
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: NOW - 10 * DAY });
    const old = NOW - 45 * DAY; // inside the 60-day keep window, outside the 35-day raw log
    const record = (charge: number) =>
      directory.recordRequest({ githubId: 10, isAdmin: false, at: old, model: MODEL, promptTokens: 1000, completionTokens: 10, cachedTokens: 100, chargedTokens: 1010, costUsd: charge, creditUsd: charge, upstream: "openrelay", status: "ok", latencyMs: 100 });
    for (let i = 1; i <= 5; i++) await record(0.1 * i);
    // Deploy: watermark after all five, rollup rows gone, cursor unset, not backfilled.
    const splitId = (db(service).prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM requests").get() as { id: number }).id;
    db(service).exec(`DELETE FROM supplier_cost_daily WHERE day = ${Math.floor(old / DAY)}`);
    db(service).exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:live_from_id', '${splitId}')`);
    db(service).exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:backfill_cursor', '0')");
    db(service).exec("DELETE FROM settings WHERE key = 'supplier_cost_daily:backfilled'");
    // Pruning while the backfill is not done deletes nothing above the cursor (0): the raw rows stay.
    await directory.pruneRawLogs(NOW, 35);
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests WHERE at < ?").get(NOW - 35 * DAY) as { n: number }).n, 5, "no raw row pruned before the backfill reaches it");
    // Limit 2: 2, 2, 1, then done with 0.
    assert.deepEqual(await directory.backfillSupplierCostDaily(NOW, 2), { done: false, copied: 2 });
    // After the first batch the pruner may delete only ids <= cursor (2 of 5): 3 remain.
    await directory.pruneRawLogs(NOW, 35);
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests WHERE at < ?").get(NOW - 35 * DAY) as { n: number }).n, 3, "pruner stops at the backfill cursor");
    assert.deepEqual(await directory.backfillSupplierCostDaily(NOW, 2), { done: false, copied: 2 });
    assert.deepEqual(await directory.backfillSupplierCostDaily(NOW, 2), { done: true, copied: 1 });
    assert.deepEqual(await directory.backfillSupplierCostDaily(NOW, 2), { done: true, copied: 0 });
    const rows = supplierCostDailyRows(fakeSql(db(service)) as never, { fromDay: Math.floor(old / DAY), untilDay: Math.floor(old / DAY) + 1, excludeAdmins: [ADMIN_ID] });
    assert.deepEqual(rows.map((row) => [row.requests, row.usd]), [[5, 1.5]]);
    // Backfill done: the pruner can now delete the remaining raw rows.
    await directory.pruneRawLogs(NOW, 35);
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM requests WHERE at < ?").get(NOW - 35 * DAY) as { n: number }).n, 0, "backfill done: raw log pruned");
  });

  it("backfill keys by day, account, is_admin, upstream and model", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    service.clock.now = NOW;
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: NOW - 10 * DAY });
    const day = Math.floor(NOW / DAY);
    const at = day * DAY + 3_600_000;
    const record = (model: string, isAdmin: boolean, charge: number) =>
      directory.recordRequest({ githubId: 10, isAdmin, at, model, promptTokens: 1000, completionTokens: 10, cachedTokens: 100, chargedTokens: 1010, costUsd: charge, creditUsd: charge, upstream: "openrelay", status: "ok", latencyMs: 100 });
    // Same day, account and upstream: two models and one admin row (the admin row has its own key).
    await record(MODEL, false, 0.1);
    await record("other-model", false, 0.2);
    await record(MODEL, true, 0.3);
    const splitId = (db(service).prepare("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM requests").get() as { id: number }).id;
    db(service).exec(`DELETE FROM supplier_cost_daily WHERE day = ${day}`);
    db(service).exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:live_from_id', '${splitId}')`);
    db(service).exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('supplier_cost_daily:backfill_cursor', '0')");
    db(service).exec("DELETE FROM settings WHERE key = 'supplier_cost_daily:backfilled'");
    assert.deepEqual(await directory.backfillSupplierCostDaily(NOW, 100), { done: true, copied: 3 });
    const rows = supplierCostDailyRows(fakeSql(db(service)) as never, { fromDay: day, untilDay: day + 1, excludeAdmins: [] });
    assert.deepEqual(
      rows.map((row) => [row.model, row.isAdmin, row.requests, row.usd]).sort(),
      [
        [MODEL, false, 1, 0.1],
        [MODEL, true, 1, 0.3],
        ["other-model", false, 1, 0.2],
      ].sort(),
    );
  });

  it("keeps the kept rollup out of the user-data export (admin-only financial detail)", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: NOW - 10 * DAY });
    await directory.recordRequest({ githubId: 10, isAdmin: false, at: NOW, model: MODEL, promptTokens: 10, completionTokens: 1, cachedTokens: 0, chargedTokens: 11, costUsd: 0.01, creditUsd: 0.01, upstream: "openrelay", status: "ok", latencyMs: 1 });
    const exported = await directory.exportTableNames();
    assert.equal((db(service).prepare("SELECT COUNT(*) AS n FROM supplier_cost_daily").get() as { n: number }).n, 1, "the rollup has the request");
    assert.equal(exported.includes("supplier_cost_daily"), false, "supplier_cost_daily stays out of the nightly user-data backup");
    assert.equal(exported.includes("request_finance"), true, "request_finance is exported (unchanged)");
  });
});
