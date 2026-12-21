import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-940: the public speed figures the site's /pricing speed row and the CLI's Free line read:
 * GET /v1/speed, and `speed` on GET /v1/plans and GET /web/plans. Same data as /admin/providers'
 * routing.tiered (observedSpeed and ultraFast), each plan tier's median tok/s rounded down.
 */

const DAY = 86_400_000;
const ENV = { OPENRELAY_API_KEY: "sk_test_dummy", DEEPINFRA_API_KEY: "sk_test_dummy", INFERACT_API_KEY: "sk_test_dummy", FIREWORKS_API_KEY: "sk_test_dummy", TIERED_SPEED_ROUTING: "true" };

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function insertObserved(db: DatabaseSync, rows: Array<{ at: number; upstream: string; speedTier: string | null; tps: number; ttft?: number }>): void {
  const insert = db.prepare(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_error, speed_tier)
     VALUES (100, 0, ?, ?, 1000, ?, 0, ?, 0.001, 'ok', ?, ?, ?, 0, ?)`,
  );
  for (const row of rows) {
    const ttft = row.ttft ?? 200;
    // speed = completion / ((latency - ttft) / 1000), so latency = ttft + completion * 1000 / tps.
    const completion = 400;
    insert.run(row.at, MODEL, completion, completion, Math.round(ttft + (completion * 1000) / row.tps), row.upstream, ttft, row.speedTier);
  }
}

describe("ENG-940: public typical tok/s per plan tier", () => {
  it("GET /v1/speed, /v1/plans and /web/plans carry the 7-day medians floored, matching /admin/providers", async () => {
    const service = await createService(ENV);
    const admin = await adminCookie(service);
    const db = dbOf(service);
    const now = service.clock.now;
    insertObserved(db, [
      // Free: 185.9 and 140.3 -> median 163.1, floored 163.
      { at: now - 60_000, upstream: "openrelay", speedTier: "free", tps: 185.9 },
      { at: now - 120_000, upstream: "openrelay", speedTier: "free", tps: 140.3 },
      // Paid: 840.2 and 800.1 -> median 820.15, floored 820.
      { at: now - 60_000, upstream: "inferact", speedTier: "paid", tps: 840.2 },
      { at: now - 120_000, upstream: "inferact", speedTier: "paid", tps: 800.1 },
      // Internal never reaches the public numbers.
      { at: now - 60_000, upstream: "inferact", speedTier: "internal", tps: 999 },
      // 8 days old: outside the 7-day window.
      { at: now - 8 * DAY, upstream: "openrelay", speedTier: "free", tps: 90 },
    ]);
    // Ultra Fast: 3 ok probes at 1,134.5 tok/s, the median the admin view reads.
    const insertProbe = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, 1, 265, ?, 50, 0, NULL)");
    for (let i = 0; i < 3; i++) insertProbe.run(now - i * 60_000, "fireworks", "deepseek/deepseek-v4.1-flash-ultrafast", 1134.5);

    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as {
      routing: { tiered: { observedSpeed: { model: string; days: number; since: string; until: string; tiers: Array<{ tier: string; medianToksPerSec: number | null }> }; ultraFast: { tokensPerSecond: number | null } } };
    };
    const adminObserved = view.routing.tiered.observedSpeed;
    const adminTps = (tier: string) => adminObserved.tiers.find((stat) => stat.tier === tier)?.medianToksPerSec ?? null;

    const response = await service.request("GET", "/v1/speed");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const speed = (await response.json()) as { model: string; days: number; since: string; until: string; typical: { free: number | null; paid: number | null; ultrafast: number | null } };
    assert.equal(speed.model, MODEL);
    assert.equal(speed.days, 7);
    assert.equal(speed.since, adminObserved.since);
    assert.deepEqual(speed.typical, { free: 163, paid: 820, ultrafast: 1134 });
    // Each public figure is its admin median rounded down (within a token per second of the admin view).
    assert.equal(speed.typical.free, Math.floor(adminTps("free")!));
    assert.equal(speed.typical.paid, Math.floor(adminTps("paid")!));
    assert.equal(speed.typical.ultrafast, Math.floor(view.routing.tiered.ultraFast.tokensPerSecond!));

    // The same figures ride on the plan catalogs the site already calls.
    for (const path of ["/v1/plans", "/web/plans"]) {
      const body = (await (await service.request("GET", path)).json()) as { speed: typeof speed };
      assert.deepEqual(body.speed, speed, path);
    }
  });

  it("a tier with no samples is null, never a guessed number", async () => {
    const service = await createService(ENV);
    const speed = (await (await service.request("GET", "/v1/speed")).json()) as { typical: { free: number | null; paid: number | null; ultrafast: number | null } };
    assert.deepEqual(speed.typical, { free: null, paid: null, ultrafast: null });
  });
});
