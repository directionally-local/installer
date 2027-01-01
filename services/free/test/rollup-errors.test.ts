import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, errorCode, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { PROBE_CRON } from "../src/probes.js";
import { VITALS_OBJECT_NAME } from "../src/vitals-usage.js";
import { refreshRollupErrors } from "../src/rollup-errors.js";
import {
  ERRORS_CHUNK_MS,
  ERRORS_DAY_SETTLE_MS,
  ERRORS_REFRESH_INTERVAL_MS,
  ERRORS_ROLLUP_DAYS,
  type RollupErrors,
} from "../src/vitals-errors.js";
import type { DirectoryObject } from "../src/directory-object.js";
import type { VitalsObject } from "../src/vitals-object.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NOW = Date.parse("2027-01-01T12:00:00.000Z"); // a Friday, mid-day UTC
const TODAY = Math.floor(NOW / DAY_MS);
const MODEL = "deepseek/deepseek-v4.1-flash-1214";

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

interface SeedRequest {
  githubId?: number;
  isAdmin?: number;
  at: number;
  status: string;
  upstream?: string;
  model?: string;
  upstreamError?: number;
}

function seedRequest(db: DatabaseSync, input: SeedRequest): void {
  db.prepare(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, upstream_error)
     VALUES (?, ?, ?, ?, 10, 0, 0, 10, 0, ?, 100, ?, ?)`,
  ).run(input.githubId ?? 1, input.isAdmin ?? 0, input.at, input.model ?? MODEL, input.status, input.upstream ?? "openrelay", input.upstreamError ?? 0);
}

describe("Directory rollupErrorsChunk (ENG-1164)", () => {
  it("classifies failed attempts as recovered, final or superseded per request, counts requests/errors, excludes admins", async () => {
    const service = await createService();
    const db = directoryDb(service);
    const t = NOW; // inside the 06:00-12:00 chunk
    // Request A: relace 400 then deepinfra ok (failover served): recovered.
    seedRequest(db, { githubId: 1, at: t, status: "upstream_error", upstream: "relace" });
    seedRequest(db, { githubId: 1, at: t, status: "ok", upstream: "deepinfra" });
    // Request B: openrelay timeout then deepinfra error, never ok: first superseded, last final.
    seedRequest(db, { githubId: 2, at: t + 1, status: "upstream_timeout", upstream: "openrelay" });
    seedRequest(db, { githubId: 2, at: t + 1, status: "upstream_error", upstream: "deepinfra" });
    // Request C: single abandoned row: final.
    seedRequest(db, { githubId: 3, at: t + 2, status: "abandoned", upstream: "openrelay" });
    // Request D: ok only: counted in requests, not in errors.
    seedRequest(db, { githubId: 4, at: t + 3, status: "ok", upstream: "openrelay" });
    // Admin rows: left out of requests and combos.
    seedRequest(db, { githubId: 5, isAdmin: 1, at: t + 4, status: "upstream_error", upstream: "relace" });
    seedRequest(db, { githubId: 5, isAdmin: 1, at: t + 4, status: "ok", upstream: "deepinfra" });
    // Outside the asked range: left out.
    seedRequest(db, { githubId: 6, at: t - ERRORS_CHUNK_MS, status: "upstream_error", upstream: "relace" });

    const from = Math.floor(t / ERRORS_CHUNK_MS) * ERRORS_CHUNK_MS;
    const result = await directory(service).rollupErrorsChunk({ from, until: from + ERRORS_CHUNK_MS });
    assert.equal(result.from, from);
    assert.equal(result.until, from + ERRORS_CHUNK_MS);
    assert.equal(result.requests, 6); // A(2) + B(2) + C(1) + D(1)
    assert.equal(result.errors, 4); // A(1) + B(2) + C(1)
    const byKey = new Map(result.combos.map((c) => [`${c.status}|${c.provider}|${c.model}`, c] as const));
    assert.deepEqual(byKey.get(`upstream_error|relace|${MODEL}`), { status: "upstream_error", provider: "relace", model: MODEL, recovered: 1, final: 0, superseded: 0, upstreamErrors: 0 });
    assert.deepEqual(byKey.get(`upstream_timeout|openrelay|${MODEL}`), { status: "upstream_timeout", provider: "openrelay", model: MODEL, recovered: 0, final: 0, superseded: 1, upstreamErrors: 0 });
    assert.deepEqual(byKey.get(`upstream_error|deepinfra|${MODEL}`), { status: "upstream_error", provider: "deepinfra", model: MODEL, recovered: 0, final: 1, superseded: 0, upstreamErrors: 0 });
    assert.deepEqual(byKey.get(`abandoned|openrelay|${MODEL}`), { status: "abandoned", provider: "openrelay", model: MODEL, recovered: 0, final: 1, superseded: 0, upstreamErrors: 0 });
    // Every non-ok row is in exactly one bucket and they add up to errors.
    const sum = result.combos.reduce((acc, c) => acc + c.recovered + c.final + c.superseded, 0);
    assert.equal(sum, result.errors);
    assert.equal(result.combos.reduce((acc, c) => acc + c.final, 0), 2); // failed requests: B (final deepinfra error), C (abandoned)
    // Sorted by status, provider, model.
    assert.deepEqual(result.combos.map((c) => c.status), ["abandoned", "upstream_error", "upstream_error", "upstream_timeout"]);
  });

  it("splits failed rows by upstream_error (1 = the provider failed, 0 = usually a client close)", async () => {
    const service = await createService();
    const db = directoryDb(service);
    const t = NOW;
    // Same combo (stream_error / deepinfra): one provider error frame, one client close after usage.
    seedRequest(db, { githubId: 40, at: t, status: "stream_error", upstream: "deepinfra", upstreamError: 1 });
    seedRequest(db, { githubId: 41, at: t + 1, status: "stream_error", upstream: "deepinfra", upstreamError: 0 });
    // A recovered failover where only the failed attempt is an upstream error.
    seedRequest(db, { githubId: 42, at: t + 2, status: "upstream_timeout", upstream: "openrelay", upstreamError: 1 });
    seedRequest(db, { githubId: 42, at: t + 2, status: "ok", upstream: "deepinfra" });
    const from = Math.floor(t / ERRORS_CHUNK_MS) * ERRORS_CHUNK_MS;
    const result = await directory(service).rollupErrorsChunk({ from, until: from + ERRORS_CHUNK_MS });
    const byKey = new Map(result.combos.map((c) => [`${c.status}|${c.provider}|${c.model}`, c] as const));
    assert.deepEqual(byKey.get(`stream_error|deepinfra|${MODEL}`), {
      status: "stream_error",
      provider: "deepinfra",
      model: MODEL,
      recovered: 0,
      final: 2,
      superseded: 0,
      upstreamErrors: 1,
    });
    assert.deepEqual(byKey.get(`upstream_timeout|openrelay|${MODEL}`), {
      status: "upstream_timeout",
      provider: "openrelay",
      model: MODEL,
      recovered: 1,
      final: 0,
      superseded: 0,
      upstreamErrors: 1,
    });
  });

  it("rejects an invalid or over-long range", async () => {
    const service = await createService();
    const dir = directory(service);
    const from = TODAY * DAY_MS;
    await assert.rejects(() => dir.rollupErrorsChunk({ from, until: from }), /range must be/);
    await assert.rejects(() => dir.rollupErrorsChunk({ from, until: from + ERRORS_CHUNK_MS + 1 }), /range must be/);
    await assert.rejects(() => dir.rollupErrorsChunk({ from: from + 0.5, until: from + 1000 }), /range must be/);
  });
});

describe("errors rollup tick, VITALS storage and route (ENG-1164)", () => {
  it("fills today and backfills missing past days newest first (2 per tick), then serves it while adminReportsOff is on", async (t) => {
    const service = await createService();
    service.clock.now = NOW;
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    const get = (path: string) => service.request("GET", path, { headers: { cookie } });
    const postConfig = (body: Record<string, unknown>) => service.request("POST", "/v1/admin/config", { headers: { cookie }, body });

    const db = directoryDb(service);
    // Today (1 Jan): an error recovered by failover in the 00:00-06:00 chunk, and a final one at 07:00.
    seedRequest(db, { githubId: 10, at: TODAY * DAY_MS + HOUR_MS, status: "upstream_error", upstream: "relace" });
    seedRequest(db, { githubId: 10, at: TODAY * DAY_MS + HOUR_MS, status: "ok", upstream: "deepinfra" });
    seedRequest(db, { githubId: 11, at: TODAY * DAY_MS + 7 * HOUR_MS, status: "upstream_timeout", upstream: "openrelay" });
    // 31 Dec: one final error. 30 Dec: one ok only.
    seedRequest(db, { githubId: 12, at: (TODAY - 1) * DAY_MS + 2 * HOUR_MS, status: "upstream_error", upstream: "deepinfra" });
    seedRequest(db, { githubId: 13, at: (TODAY - 2) * DAY_MS + 2 * HOUR_MS, status: "ok", upstream: "openrelay" });

    // Before the first tick: 503 rollup_errors_unavailable.
    const before = await get("/v1/admin/rollup-errors.json");
    assert.equal(before.status, 503);
    assert.equal(await errorCode(before), "rollup_errors_unavailable");

    assert.equal((await postConfig({ adminReportsOff: true })).status, 200);

    const spy = t.mock.method(directory(service), "rollupErrorsChunk");
    await scheduled(service, PROBE_CRON);
    // First tick: today is read up to now (2 chunks: 00-06 and 06-12, not the future 12-18/18-24),
    // then the two newest missing past days (31 Dec, 30 Dec), 4 chunks each.
    const calls = spy.mock.calls.map((call) => call.arguments[0] as { from: number; until: number });
    const dayStart = TODAY * DAY_MS;
    assert.equal(calls.filter((c) => c.from >= dayStart).length, 2);
    assert.deepEqual(calls.filter((c) => c.from >= dayStart), [
      { from: dayStart, until: dayStart + 6 * HOUR_MS },
      { from: dayStart + 6 * HOUR_MS, until: NOW },
    ]);
    assert.equal(calls.length, 2 + 4 + 4);

    const after = await get("/v1/admin/rollup-errors.json");
    assert.equal(after.status, 200);
    const body = (await after.json()) as RollupErrors;
    assert.equal(body.source, "rollup");
    assert.equal(body.version, 2);
    assert.equal(body.generatedAt, new Date(service.clock.now).toISOString());
    assert.equal(body.days.length, 3);
    assert.deepEqual(body.days.map((d) => d.date), ["2026-12-30", "2026-12-31", "2027-01-01"]);

    const today = body.days[2]!;
    assert.equal(today.date, "2027-01-01");
    assert.equal(today.settled, false);
    assert.equal(today.requests, 3);
    assert.equal(today.errors, 2);
    assert.equal(today.recovered, 1);
    assert.equal(today.superseded, 0);
    assert.equal(today.finalRequests, 1);
    const relace = today.combos.find((c) => c.provider === "relace")!;
    assert.deepEqual(relace, { status: "upstream_error", provider: "relace", model: MODEL, recovered: 1, final: 0, superseded: 0, upstreamErrors: 0 });
    const relay = today.combos.find((c) => c.provider === "openrelay")!;
    assert.deepEqual(relay, { status: "upstream_timeout", provider: "openrelay", model: MODEL, recovered: 0, final: 1, superseded: 0, upstreamErrors: 0 });

    const yesterday = body.days[1]!;
    assert.equal(yesterday.date, "2026-12-31");
    assert.equal(yesterday.settled, true); // 1 Jan 12:00 UTC is past 2h after 31 Dec's end
    assert.equal(yesterday.requests, 1);
    assert.equal(yesterday.errors, 1);
    assert.equal(yesterday.finalRequests, 1);
    const twoDays = body.days[0]!;
    assert.equal(twoDays.date, "2026-12-30");
    assert.equal(twoDays.requests, 1);
    assert.equal(twoDays.errors, 0);
    assert.deepEqual(twoDays.combos, []);

    // Heavy reports stay refused while adminReportsOff is on; the light route keeps answering.
    assert.equal((await get("/v1/admin/metrics")).status, 503);
    assert.equal(await errorCode(await get("/v1/admin/metrics")), "admin_reports_off");
    assert.equal((await get("/v1/admin/requests")).status, 503);

    // Second tick 10 minutes later: today is re-read (3 chunks: 00-06, 06-12, 12-now) and the
    // next two missing past days (29 Dec, 28 Dec) are backfilled.
    service.clock.now += 10 * 60_000;
    spy.mock.resetCalls();
    await scheduled(service, PROBE_CRON);
    const secondCalls = spy.mock.calls.map((call) => call.arguments[0] as { from: number; until: number });
    assert.equal(secondCalls.length, 3 + 4 + 4);
    const secondBody = (await (await get("/v1/admin/rollup-errors.json")).json()) as RollupErrors;
    assert.deepEqual(secondBody.days.map((d) => d.date), ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01"]);
    // The settled days were kept from the first tick, not recomputed.
    assert.equal(secondBody.days.find((d) => d.date === "2026-12-31")!.updatedAt, new Date(NOW).toISOString());
    assert.equal(secondBody.days.find((d) => d.date === "2027-01-01")!.updatedAt, new Date(service.clock.now).toISOString());

    // Three more ticks fill the whole 8-day window and then only today is re-read.
    for (let i = 0; i < 3; i += 1) {
      service.clock.now += 10 * 60_000;
      await scheduled(service, PROBE_CRON);
    }
    const full = (await (await get("/v1/admin/rollup-errors.json")).json()) as RollupErrors;
    assert.equal(full.days.length, ERRORS_ROLLUP_DAYS);
    assert.equal(full.days[0]!.date, "2026-12-25");
    assert.equal(full.days[ERRORS_ROLLUP_DAYS - 1]!.date, "2027-01-01");
    spy.mock.resetCalls();
    service.clock.now += 10 * 60_000;
    await scheduled(service, PROBE_CRON);
    assert.equal(spy.mock.callCount(), 3); // today only (00-06, 06-12, 12-now chunks)
  });

  it("throttles a second run inside 5 minutes and skips quietly without VITALS or DIRECTORY", async (t) => {
    const service = await createService();
    await refreshRollupErrors(service.env as never, NOW);
    assert.equal(await vitals(service).rollupErrorsAt(), NOW);
    const spy = t.mock.method(directory(service), "rollupErrorsChunk");
    const saveSpy = t.mock.method(vitals(service), "saveRollupErrors");
    service.clock.now = NOW + ERRORS_REFRESH_INTERVAL_MS - 1;
    await refreshRollupErrors(service.env as never, service.clock.now);
    assert.equal(spy.mock.callCount(), 0);
    assert.equal(saveSpy.mock.callCount(), 0);

    // Missing VITALS or DIRECTORY: returns quietly.
    await refreshRollupErrors({ DIRECTORY: (service.env as { DIRECTORY?: unknown }).DIRECTORY } as never, NOW + HOUR_MS);
    await refreshRollupErrors({ VITALS: (service.env as { VITALS?: unknown }).VITALS } as never, NOW + HOUR_MS);
  });

  it("re-reads an unsettled day (yesterday within 2h of its end) instead of keeping it as settled", async () => {
    // 1 Jan 01:00 UTC: 31 Dec ended an hour ago, inside the 2h settle window, so it is not settled.
    const now = Date.parse("2027-01-01T01:00:00.000Z");
    const service = await createService();
    const db = directoryDb(service);
    const yesterdayStart = (TODAY - 1) * DAY_MS;
    seedRequest(db, { githubId: 20, at: yesterdayStart + 23 * HOUR_MS, status: "upstream_error", upstream: "relace" });
    await refreshRollupErrors(service.env as never, now);
    const first = await vitals(service).rollupErrors();
    const y1 = first!.days.find((d) => d.date === "2026-12-31")!;
    assert.equal(y1.settled, false);
    assert.equal(y1.errors, 1);
    // A late row lands on 31 Dec (a slow request started before midnight, recorded after).
    seedRequest(db, { githubId: 21, at: yesterdayStart + 23 * HOUR_MS + 30_000, status: "upstream_timeout", upstream: "openrelay" });
    await refreshRollupErrors(service.env as never, now + 10 * 60_000);
    const second = await vitals(service).rollupErrors();
    const y2 = second!.days.find((d) => d.date === "2026-12-31")!;
    assert.equal(y2.errors, 2);
    assert.equal(y2.updatedAt, new Date(now + 10 * 60_000).toISOString());

    // After the settle window the day is read once more, marked settled, and then kept as is.
    const later = yesterdayStart + DAY_MS + ERRORS_DAY_SETTLE_MS + 10 * 60_000;
    await refreshRollupErrors(service.env as never, later);
    const settled = (await vitals(service).rollupErrors())!.days.find((d) => d.date === "2026-12-31")!;
    assert.equal(settled.settled, true);
    assert.equal(settled.updatedAt, new Date(later).toISOString());
    await refreshRollupErrors(service.env as never, later + 10 * 60_000);
    const kept = (await vitals(service).rollupErrors())!.days.find((d) => d.date === "2026-12-31")!;
    assert.equal(kept.updatedAt, new Date(later).toISOString());
  });

  it("keeps the stored day and the rest of the rollup when a chunk read fails", async (t) => {
    const service = await createService();
    service.clock.now = NOW;
    const db = directoryDb(service);
    seedRequest(db, { githubId: 30, at: TODAY * DAY_MS + HOUR_MS, status: "upstream_error", upstream: "relace" });
    await scheduled(service, PROBE_CRON);
    const first = await vitals(service).rollupErrors();
    assert.equal(first!.days.find((d) => d.date === "2027-01-01")!.errors, 1);
    // Add a new today error, then make today's chunk read fail: the stored copy stays.
    seedRequest(db, { githubId: 31, at: TODAY * DAY_MS + 7 * HOUR_MS, status: "upstream_timeout", upstream: "openrelay" });
    const dir = directory(service);
    const original = dir.rollupErrorsChunk.bind(dir);
    t.mock.method(dir, "rollupErrorsChunk", async (input: { from: number; until: number }) => {
      if (input.from >= TODAY * DAY_MS) throw new Error("directory overloaded");
      return original(input);
    });
    service.clock.now += 10 * 60_000;
    await scheduled(service, PROBE_CRON);
    const second = await vitals(service).rollupErrors();
    const today = second!.days.find((d) => d.date === "2027-01-01")!;
    assert.equal(today.errors, 1); // unchanged, previous stored copy
    assert.equal(second!.days.length, 5); // backfill still ran (29, 28 Dec) and the stored days kept
    // Route still serves the stored rollup.
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    assert.equal((await service.request("GET", "/v1/admin/rollup-errors.json", { headers: { cookie } })).status, 200);
  });

  it("discards a v1 stored rollup and rebuilds every day as v2", async () => {
    const service = await createService();
    service.clock.now = NOW;
    const db = directoryDb(service);
    seedRequest(db, { githubId: 50, at: TODAY * DAY_MS + HOUR_MS, status: "stream_error", upstream: "deepinfra", upstreamError: 1 });
    seedRequest(db, { githubId: 51, at: TODAY * DAY_MS + HOUR_MS + 1, status: "stream_error", upstream: "deepinfra", upstreamError: 0 });
    seedRequest(db, { githubId: 52, at: (TODAY - 1) * DAY_MS + HOUR_MS, status: "upstream_error", upstream: "relace", upstreamError: 1 });
    // A stored rollup from version 1 (no upstreamErrors on its combos).
    const v1 = {
      source: "rollup",
      version: 1,
      generatedAt: new Date(NOW - HOUR_MS).toISOString(),
      from: new Date((TODAY - ERRORS_ROLLUP_DAYS + 1) * DAY_MS).toISOString(),
      to: new Date(NOW).toISOString(),
      days: [
        {
          date: "2026-12-31",
          settled: true,
          updatedAt: new Date(NOW - HOUR_MS).toISOString(),
          requests: 1,
          errors: 1,
          recovered: 0,
          superseded: 0,
          finalRequests: 1,
          combos: [{ status: "upstream_error", provider: "relace", model: MODEL, recovered: 0, final: 1, superseded: 0 }],
        },
      ],
      definitions: { request: "r", recovered: "r", final: "f", superseded: "s" },
    };
    await vitals(service).saveRollupErrors({ at: NOW - HOUR_MS, errors: v1 as never });
    await refreshRollupErrors(service.env as never, NOW);
    const rebuilt = (await vitals(service).rollupErrors())!;
    assert.equal(rebuilt.version, 2);
    // Today is recomputed with the new field and 31 Dec is backfilled again, not kept from v1.
    const today = rebuilt.days.find((d) => d.date === "2027-01-01")!;
    assert.equal(today.combos.find((c) => c.provider === "deepinfra")!.upstreamErrors, 1);
    const yesterday = rebuilt.days.find((d) => d.date === "2026-12-31")!;
    assert.equal(yesterday.combos[0]!.upstreamErrors, 1);
    assert.notEqual(yesterday.updatedAt, v1.days[0]!.updatedAt);
  });

  it("returns 503 unavailable without VITALS", async () => {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    delete service.env.VITALS;
    const response = await service.request("GET", "/v1/admin/rollup-errors.json", { headers: { cookie } });
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), "unavailable");
  });
});
