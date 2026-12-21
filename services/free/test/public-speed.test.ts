import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { ULTRAFAST_MODEL } from "../src/models.js";
import type { PublicSpeed, TieredSpeedRoutingAdmin } from "../src/directory-object.js";

/** ENG-940: completed-request medians shared with the admin observed views, never probes. */
const DAY = 86_400_000;
const TEN_MINUTES = 600_000;
const ENV = { OPENRELAY_API_KEY: "sk_test_dummy", DEEPINFRA_API_KEY: "sk_test_dummy", INFERACT_API_KEY: "sk_test_dummy", FIREWORKS_API_KEY: "sk_test_dummy", TIERED_SPEED_ROUTING: "true" };

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

type ObservedRow = {
  at: number;
  speedTier: string | null;
  tps: number;
  model?: string;
  upstream?: string;
  completion?: number;
  ttft?: number | null;
  latency?: number | null;
  status?: string;
  isAdmin?: number;
};

function insertObserved(db: DatabaseSync, rows: ObservedRow[]): void {
  const insert = db.prepare(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_error, speed_tier)
     VALUES (100, ?, ?, ?, 1000, ?, 0, ?, 0.001, ?, ?, ?, ?, 0, ?)`,
  );
  for (const row of rows) {
    const ttft = row.ttft === undefined ? 200 : row.ttft;
    const completion = row.completion ?? 400;
    // tok/s excludes TTFT. Overrides allow invalid/incomplete timing regression cases.
    const latency = row.latency === undefined ? Math.round((ttft ?? 0) + (completion * 1000) / row.tps) : row.latency;
    insert.run(row.isAdmin ?? 0, row.at, row.model ?? MODEL, completion, completion, row.status ?? "ok", latency, row.upstream ?? "fireworks", ttft, row.speedTier);
  }
}

function insertProbes(db: DatabaseSync, now: number, tps: number): void {
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, 'fireworks', ?, 1, 265, ?, 50, 0, NULL)");
  for (let i = 0; i < 3; i++) insert.run(now - i * 60_000, ULTRAFAST_MODEL, tps);
}

async function publicSpeed(service: Service): Promise<PublicSpeed> {
  const response = await service.request("GET", "/v1/speed");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "public, max-age=600");
  return response.json() as Promise<PublicSpeed>;
}

describe("ENG-940: public typical tok/s per plan tier", () => {
  it("publishes seven-day real-request medians matching admin observations, independently of probes", async () => {
    const service = await createService(ENV);
    const admin = await adminCookie(service);
    const db = dbOf(service);
    const now = service.clock.now;
    const since = (Math.floor(now / DAY) - 6) * DAY;
    insertObserved(db, [
      // Standard two-middle medians: Free 163.1, Paid 820.2, floored below.
      { at: since, speedTier: "free", tps: 185.9, upstream: "openrelay" },
      { at: now - 120_000, speedTier: "free", tps: 140.3, upstream: "openrelay" },
      { at: now - 60_000, speedTier: "paid", tps: 840.2, upstream: "inferact" },
      { at: now - 120_000, speedTier: "paid", tps: 800.1, upstream: "inferact" },
      { at: now - 60_000, speedTier: "internal", tps: 999 },
      // Ultra Fast speeds 400, 800, 1000, 1600 -> two-middle median 900.
      // Includes the lower window boundary, a legacy NULL tier, and exactly 100 tokens.
      { at: since, model: ULTRAFAST_MODEL, speedTier: null, tps: 400 },
      { at: now - 60_000, model: ULTRAFAST_MODEL, speedTier: "free", tps: 800 },
      { at: now - 120_000, model: ULTRAFAST_MODEL, speedTier: "paid", tps: 1000, completion: 100 },
      { at: now - 180_000, model: ULTRAFAST_MODEL, speedTier: "paid", tps: 1600 },
    ]);
    // The same completion/timing/window filters apply to both models. None of these count.
    for (const model of [MODEL, ULTRAFAST_MODEL]) {
      // Keep malformed traffic outside monitoring's short window but inside the observed week.
      const base = { at: now - 2 * DAY, model, speedTier: "free", tps: 4000 };
      insertObserved(db, [
        { ...base, at: now - 8 * DAY },
        { ...base, at: since - 1 },
        { ...base, at: now },
        { ...base, at: now + 1 },
        { ...base, status: "upstream_error" },
        { ...base, status: "abandoned" },
        { ...base, completion: 99 },
        { ...base, ttft: null },
        { ...base, latency: null },
        { ...base, latency: 200 },
        { ...base, latency: 199 },
      ]);
    }
    insertObserved(db, [
      { at: now - 2 * DAY, model: ULTRAFAST_MODEL, speedTier: "internal", tps: 4000 },
      { at: now - 2 * DAY, model: ULTRAFAST_MODEL, speedTier: "paid", isAdmin: 1, tps: 4000 },
      { at: now - 2 * DAY, model: ULTRAFAST_MODEL, speedTier: null, isAdmin: 1, tps: 4000 },
      { at: now - 60_000, model: "other-model", speedTier: "paid", tps: 4000 },
    ]);
    insertProbes(db, now, 1134.5);

    const response = await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } });
    assert.equal(response.status, 200);
    const view = await response.json() as { routing: { tiered: TieredSpeedRoutingAdmin } };
    const { observedSpeed, observedUltraFast, ultraFast } = view.routing.tiered;
    const adminTps = (tier: string) => observedSpeed.tiers.find((stat) => stat.tier === tier)?.medianToksPerSec ?? null;
    assert.deepEqual(observedUltraFast, {
      model: ULTRAFAST_MODEL, days: 7, since: new Date(since).toISOString(), until: new Date(now).toISOString(), samples: 4, medianToksPerSec: 900,
    });
    // Existing monitoring still uses the short-window probes, not the public observation.
    assert.equal(ultraFast.tokensPerSecond, 1134.5);
    assert.equal(ultraFast.source, "probes");
    assert.equal(ultraFast.sampleCount, 3);

    const speed = await publicSpeed(service);
    assert.equal(speed.model, MODEL);
    assert.equal(speed.days, 7);
    assert.equal(speed.since, observedSpeed.since);
    assert.equal(speed.until, observedSpeed.until);
    assert.equal(speed.since, observedUltraFast.since);
    assert.equal(speed.until, observedUltraFast.until);
    assert.deepEqual(speed.typical, { free: 163, paid: 820, ultrafast: 900 });
    assert.equal(speed.typical.free, Math.floor(adminTps("free")!));
    assert.equal(speed.typical.paid, Math.floor(adminTps("paid")!));
    assert.equal(speed.typical.ultrafast, Math.floor(observedUltraFast.medianToksPerSec!));
    assert.equal(observedSpeed.tiers.find((stat) => stat.tier === "free")?.samples, 2);

    for (const path of ["/v1/plans", "/web/plans"]) {
      const plansResponse = await service.request("GET", path);
      const body = await plansResponse.json() as { speed: PublicSpeed };
      assert.deepEqual(body.speed, speed, path);
      if (path === "/v1/plans") assert.equal(plansResponse.headers.get("cache-control"), "public, max-age=60");
    }
  });

  it("has no guessed numbers or Ultra Fast probe fallback without completed traffic", async () => {
    const service = await createService(ENV);
    insertProbes(dbOf(service), service.clock.now, 2500);
    assert.deepEqual((await publicSpeed(service)).typical, { free: null, paid: null, ultrafast: null });
  });

  for (const scenario of [
    { name: "missing Free", paid: 800 },
    { name: "missing Paid", free: 100 },
    { name: "equal", free: 100, paid: 100 },
    { name: "inverted", free: 800, paid: 100 },
    { name: "equal after flooring", free: 100.1, paid: 100.9 },
    { name: "Free floors to zero", free: 0.4, paid: 100 },
    { name: "Paid floors to zero", free: 100, paid: 0.4 },
  ]) {
    it(`nulls BOTH Standard figures when ${scenario.name}, without suppressing Ultra Fast`, async () => {
      const service = await createService(ENV);
      const db = dbOf(service);
      const at = service.clock.now - 60_000;
      for (const tier of ["free", "paid"] as const) {
        const tps = scenario[tier];
        if (tps !== undefined) insertObserved(db, [{ at, speedTier: tier, tps }]);
      }
      insertObserved(db, [{ at, model: ULTRAFAST_MODEL, speedTier: null, tps: 1000 }]);
      assert.deepEqual((await publicSpeed(service)).typical, { free: null, paid: null, ultrafast: 1000 });
    });
  }

  it("keeps the memory cache within ten minutes, refreshes at ten minutes, and invalidates on backwards clocks", async () => {
    const service = await createService(ENV);
    const db = dbOf(service);
    const now = service.clock.now;
    const seed = (free: number, paid: number, ultrafast: number) => {
      db.prepare("DELETE FROM requests").run();
      insertObserved(db, [
        { at: now - 60_000, speedTier: "free", tps: free },
        { at: now - 60_000, speedTier: "paid", tps: paid },
        { at: now - 60_000, model: ULTRAFAST_MODEL, speedTier: null, tps: ultrafast },
      ]);
    };
    seed(100, 200, 1000);
    const initial = await publicSpeed(service);
    assert.deepEqual(initial.typical, { free: 100, paid: 200, ultrafast: 1000 });
    seed(200, 400, 2000);
    for (const elapsed of [60_000, TEN_MINUTES - 1]) {
      service.clock.now = now + elapsed;
      assert.deepEqual(await publicSpeed(service), initial, `cached at ${elapsed} ms`);
    }
    service.clock.now = now + TEN_MINUTES;
    const refreshed = await publicSpeed(service);
    assert.deepEqual(refreshed.typical, { free: 200, paid: 400, ultrafast: 2000 });
    assert.equal(refreshed.until, new Date(service.clock.now).toISOString());
    seed(400, 800, 4000);
    service.clock.now--;
    const backwards = await publicSpeed(service);
    assert.deepEqual(backwards.typical, { free: 400, paid: 800, ultrafast: 4000 });
    assert.equal(backwards.until, new Date(service.clock.now).toISOString());
  });
});
