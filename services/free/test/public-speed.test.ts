import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import type { PublicSpeed, TieredSpeedRoutingAdmin } from "../src/directory-object.js";

/**
 * ENG-940: the public speed floors on GET /v1/speed (and `speed` on /v1/plans and /web/plans):
 * the minimum tok/s tiered routing keeps for Free and paid plans, paid's target above it and
 * Ultra Fast's target, read from the live routing config. Never a measured median.
 */

const TEN_MINUTES = 600_000;
const ENV = { OPENRELAY_API_KEY: "sk_test_dummy", DEEPINFRA_API_KEY: "sk_test_dummy", INFERACT_API_KEY: "sk_test_dummy", FIREWORKS_API_KEY: "sk_test_dummy", TIERED_SPEED_ROUTING: "true" };
const FLOORS = { basis: "routing-floor", min: { free: 60, paid: 200 }, target: { paid: 300 }, ultraTargetTps: 1200 };

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

async function publicSpeed(service: Service): Promise<PublicSpeed> {
  const response = await service.request("GET", "/v1/speed");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "public, max-age=600");
  return response.json() as Promise<PublicSpeed>;
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const cookie = await adminCookie(service);
  const response = await service.request("POST", "/admin/config", { headers: { cookie }, body: { ...body, force: true } });
  assert.equal(response.status, 200, await response.clone().text());
}

describe("ENG-940: public speed floors per plan tier", () => {
  it("serves the live routing floors (Free 60, paid 200 / target 300, Ultra Fast 1,200), not traffic medians", async () => {
    const service = await createService(ENV);
    const admin = await adminCookie(service);
    const db = dbOf(service);
    const now = service.clock.now;
    // Real traffic and probes at very different speeds must not change the published floors.
    const insert = db.prepare(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_error, speed_tier)
       VALUES (100, 0, ?, ?, 1000, 400, 0, 400, 0.001, 'ok', ?, 'inferact', 200, 0, ?)`,
    );
    for (const [tier, tps] of [["free", 140], ["paid", 840], ["internal", 950]] as const) insert.run(now - 60_000, MODEL, Math.round(200 + 400_000 / tps), tier);
    db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, 'fireworks', 'deepseek/deepseek-v4.1-flash-ultrafast', 1, 265, 1134.5, 50, 0, NULL)")
      .run(now - 60_000);

    const speed = await publicSpeed(service);
    assert.deepEqual(speed, FLOORS);

    // The same numbers the admin view resolves from the live config (routing.tiered.rules).
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as { routing: { tiered: TieredSpeedRoutingAdmin } };
    const rules = view.routing.tiered.rules;
    assert.equal(speed.min.free, rules.minTokensPerSecond.free);
    assert.equal(speed.min.paid, rules.minTokensPerSecond.paid);
    assert.equal(speed.target.paid, rules.targetTokensPerSecond.paid);
    assert.equal(speed.ultraTargetTps, rules.ultraTargetTps);

    // The same object rides on the plan catalogs the site already calls.
    for (const path of ["/v1/plans", "/web/plans"]) {
      const plansResponse = await service.request("GET", path);
      const body = (await plansResponse.json()) as { speed: PublicSpeed };
      assert.deepEqual(body.speed, speed, path);
      if (path === "/v1/plans") assert.equal(plansResponse.headers.get("cache-control"), "public, max-age=60");
    }
  });

  it("follows a live routing-config change (env floors) without code changes", async () => {
    const service = await createService({ ...ENV, TIER_MIN_TOKENS_PER_SECOND_FREE: "75", TIER_MIN_TOKENS_PER_SECOND_PAID: "250", TIER_TARGET_TOKENS_PER_SECOND_PAID: "400", ULTRA_TARGET_TPS: "1500" });
    assert.deepEqual(await publicSpeed(service), { basis: "routing-floor", min: { free: 75, paid: 250 }, target: { paid: 400 }, ultraTargetTps: 1500 });
  });

  for (const scenario of [
    { name: "paid equals free", body: { "tierMinTokensPerSecond.free": 200, "tierMinTokensPerSecond.paid": 200 } },
    { name: "paid below free", body: { "tierMinTokensPerSecond.free": 300, "tierMinTokensPerSecond.paid": 200 } },
    { name: "free is missing (0)", body: { "tierMinTokensPerSecond.free": 0 } },
    { name: "paid is missing (0)", body: { "tierMinTokensPerSecond.paid": 0 } },
  ]) {
    it(`nulls BOTH Free and paid floors when ${scenario.name}, without hiding Ultra Fast`, async () => {
      const service = await createService(ENV);
      await setConfig(service, scenario.body);
      assert.deepEqual(await publicSpeed(service), { basis: "routing-floor", min: { free: null, paid: null }, target: { paid: null }, ultraTargetTps: 1200 });
    });
  }

  it("leaves a zero target or Ultra Fast target null rather than showing 0", async () => {
    const service = await createService({ ...ENV, TIER_TARGET_TOKENS_PER_SECOND_PAID: "0", ULTRA_TARGET_TPS: "0" });
    assert.deepEqual(await publicSpeed(service), { basis: "routing-floor", min: { free: 60, paid: 200 }, target: { paid: null }, ultraTargetTps: null });
  });

  it("keeps the memory cache within ten minutes, refreshes at ten minutes, and invalidates on backwards clocks", async () => {
    const service = await createService(ENV);
    const now = service.clock.now;
    const initial = await publicSpeed(service);
    assert.deepEqual(initial, FLOORS);
    await setConfig(service, { "tierMinTokensPerSecond.free": 80, "tierMinTokensPerSecond.paid": 220, "tierTargetTokensPerSecond.paid": 350 });
    for (const elapsed of [60_000, TEN_MINUTES - 1]) {
      service.clock.now = now + elapsed;
      assert.deepEqual(await publicSpeed(service), initial, `cached at ${elapsed} ms`);
    }
    service.clock.now = now + TEN_MINUTES;
    const refreshed = await publicSpeed(service);
    assert.deepEqual(refreshed, { basis: "routing-floor", min: { free: 80, paid: 220 }, target: { paid: 350 }, ultraTargetTps: 1200 });
    await setConfig(service, { "tierMinTokensPerSecond.free": 90, "tierMinTokensPerSecond.paid": 240 });
    service.clock.now--;
    const backwards = await publicSpeed(service);
    assert.deepEqual(backwards.min, { free: 90, paid: 240 });
  });

  it("never 500s /v1/speed, /v1/plans or /web/plans when the Directory instance has no publicSpeed yet (just after a deploy)", async () => {
    const service = await createService(ENV);
    await setConfig(service, { "tierMinTokensPerSecond.free": 80, "tierMinTokensPerSecond.paid": 220, "tierTargetTokensPerSecond.paid": 350 });
    const object = service.directory() as unknown as { publicSpeed?: unknown };
    // An old Directory instance still running the previous Worker version: calling publicSpeed throws
    // ("does not implement the method"), as it does for about a minute after every deploy.
    const expected = { basis: "routing-floor", min: { free: 80, paid: 220 }, target: { paid: 350 }, ultraTargetTps: 1200 };
    const calls = { speed: 0 };
    const fail = () => {
      calls.speed++;
      throw new Error("The Durable Object does not implement the method publicSpeed");
    };
    object.publicSpeed = fail;
    const speedResponse = await service.request("GET", "/v1/speed");
    assert.equal(speedResponse.status, 200);
    assert.deepEqual(await speedResponse.json(), expected);
    for (const path of ["/v1/plans", "/web/plans"]) {
      const response = await service.request("GET", path);
      assert.equal(response.status, 200, path);
      assert.deepEqual(((await response.json()) as { speed: PublicSpeed }).speed, expected, path);
    }
    // Each endpoint tried the Directory first, then fell back on its own.
    assert.equal(calls.speed, 3);
  });
});
