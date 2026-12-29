import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, MODEL, type Service } from "./harness.js";
import { observedTierSpeed } from "../src/provider-store.js";
import { adminCookie } from "./admin-web.js";

const DAY = 86_400_000;
const ALL_ON = {
  OPENRELAY_API_KEY: "sk_test_dummy",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "sk_test_dummy",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "sk_test_dummy",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "sk_test_dummy",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "sk_test_dummy",
};
const PAID_ENV = { OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", TIERED_SPEED_ROUTING: "true", ...ALL_ON, LUMINAL_CREDIT_USD: "0" };

type Sql = Parameters<typeof observedTierSpeed>[0];
function sqlOf(db: DatabaseSync): Sql {
  return { exec: (query: string, ...params: unknown[]) => ({ toArray: () => (params.length > 0 ? db.prepare(query).all(...(params as never[])) : db.prepare(query).all()) as never[] }) } as unknown as Sql;
}

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function setProbes(service: Service, rows: Array<{ provider: string; tps: number; ttft?: number; ok?: boolean; at?: number; model?: string }>): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)");
  for (const row of rows) insert.run(row.at ?? service.clock.now, row.provider, row.model ?? MODEL, row.ok === false ? 0 : 1, row.ttft ?? 200, row.tps, 50, row.ok === false ? "http_503" : null);
}

function probeSet(entries: Record<string, number>, at: number, perProvider = 3): Array<{ provider: string; tps: number; at: number }> {
  const rows: Array<{ provider: string; tps: number; at: number }> = [];
  for (const [provider, tps] of Object.entries(entries)) for (let i = 0; i < perProvider; i++) rows.push({ provider, tps, at: at - i * 60_000 });
  return rows;
}

let ips = 0;
const chat = async (service: Service, githubId: number, login: string) => {
  const token = (await service.signIn({ id: githubId, login })).access_token;
  return service.request("POST", "/v1/chat/completions", { token, ip: `10.95.${Math.floor(++ips / 250) % 250}.${ips % 250}`, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
};

async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

function insertObserved(db: DatabaseSync, rows: Array<{ at: number; upstream: string; speedTier: string | null; completion: number; ttft: number | null; latency: number | null; status?: string; model?: string }>): void {
  const insert = db.prepare(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_error, speed_tier)
     VALUES (100, 0, ?, ?, 1000, ?, 0, ?, 0.001, ?, ?, ?, ?, 0, ?)`,
  );
  for (const row of rows) insert.run(row.at, row.model ?? MODEL, row.completion, row.completion, row.status ?? "ok", row.latency, row.upstream, row.ttft, row.speedTier);
}

describe("ENG-914: observed speed per caller tier", () => {
  it("computes requests, samples, two-middle median speed, nearest-rank ttft p50 and per-upstream breakdown", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      github_id INTEGER NOT NULL,
      is_admin INTEGER NOT NULL,
      at INTEGER NOT NULL,
      model TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL,
      completion_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      charged_tokens INTEGER NOT NULL,
      cost_usd REAL NOT NULL,
      status TEXT NOT NULL,
      latency_ms INTEGER,
      upstream TEXT NOT NULL DEFAULT 'openrouter',
      ttft_ms INTEGER,
      upstream_error INTEGER NOT NULL DEFAULT 0,
      speed_tier TEXT
    )`);
    const now = 1_800_000_000_000;
    const since = now - DAY;
    const at = now - 60_000;
    insertObserved(db, [
      // Free, openrelay: 280 / 2s = 140 tok/s, ttft 200.
      { at, upstream: "openrelay", speedTier: "free", completion: 280, ttft: 200, latency: 2200 },
      // Free, openrelay: 300 / 2s = 150 tok/s, ttft 300.
      { at: at + 1, upstream: "openrelay", speedTier: "free", completion: 300, ttft: 300, latency: 2300 },
      // Free, openrelay: completion < 100: counted in requests, excluded from samples; ttft counts.
      { at: at + 2, upstream: "openrelay", speedTier: "free", completion: 50, ttft: 250, latency: 2200 },
      // Free, openrelay: non-ok: counted in requests, excluded from speed and ttft.
      { at: at + 3, upstream: "openrelay", speedTier: "free", completion: 280, ttft: 100, latency: 2200, status: "upstream_error" },
      // Free, deepinfra: 200 / 2s = 100 tok/s, ttft 400.
      { at: at + 4, upstream: "deepinfra", speedTier: "free", completion: 200, ttft: 400, latency: 2400 },
      // Free, deepinfra: 400 / 2s = 200 tok/s, ttft 500.
      { at: at + 5, upstream: "deepinfra", speedTier: "free", completion: 400, ttft: 500, latency: 2500 },
      // Paid, inferact: 800 / 1s = 800 tok/s, ttft 100.
      { at: at + 6, upstream: "inferact", speedTier: "paid", completion: 800, ttft: 100, latency: 1100 },
      // NULL speed_tier: ignored.
      { at: at + 7, upstream: "inferact", speedTier: null, completion: 280, ttft: 200, latency: 2200 },
      // Out of window: ignored.
      { at: since - 1, upstream: "openrelay", speedTier: "free", completion: 280, ttft: 200, latency: 2200 },
    ]);

    const tiers = observedTierSpeed(sqlOf(db), { since, until: now, modelId: MODEL });
    assert.deepEqual(tiers.map((tier) => tier.tier), ["internal", "paid", "free"]);

    const internal = tiers[0]!;
    assert.deepEqual(internal, { tier: "internal", requests: 0, samples: 0, medianToksPerSec: null, ttftP50Ms: null, upstreams: [] });

    const paid = tiers[1]!;
    assert.deepEqual(paid, {
      tier: "paid",
      requests: 1,
      samples: 1,
      medianToksPerSec: 800,
      ttftP50Ms: 100,
      upstreams: [{ upstream: "inferact", requests: 1, samples: 1, medianToksPerSec: 800, ttftP50Ms: 100 }],
    });

    const free = tiers[2]!;
    assert.equal(free.requests, 6);
    assert.equal(free.samples, 4);
    // Speeds 100, 140, 150, 200: two-middle average of 140 and 150.
    assert.equal(free.medianToksPerSec, 145);
    // TTFTs 200, 250, 300, 400, 500: nearest-rank p50 is the 3rd, 300.
    assert.equal(free.ttftP50Ms, 300);
    assert.deepEqual(free.upstreams, [
      { upstream: "openrelay", requests: 4, samples: 2, medianToksPerSec: 145, ttftP50Ms: 250 },
      { upstream: "deepinfra", requests: 2, samples: 2, medianToksPerSec: 150, ttftP50Ms: 400 },
    ]);
  });

  it("stores the caller speed tier on each request and exposes observed Standard 1214 speed on /admin/providers", async () => {
    const service = await createService(PAID_ENV);
    const admin = await adminCookie(service);
    setProbes(service, probeSet({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }, service.clock.now));

    // Free caller routes to openrelay; paid and internal route to inferact.
    const free = await chat(service, 101, "bob");
    assert.equal(free.status, 200, await free.clone().text());
    await subscribe(service, "starter", 100);
    const paid = await chat(service, 100, "alice");
    assert.equal(paid.status, 200, await paid.clone().text());
    const internal = await chat(service, ADMIN_ID, "owner");
    assert.equal(internal.status, 200, await internal.clone().text());

    const db = dbOf(service);
    const tiersStored = (db.prepare("SELECT speed_tier FROM requests ORDER BY id").all() as Array<{ speed_tier: string | null }>).map((row) => row.speed_tier);
    assert.deepEqual(tiersStored, ["free", "paid", "internal"]);

    // Seed clean completed Standard 1214 rows: free ~140 tok/s, paid ~800 tok/s.
    db.prepare("DELETE FROM requests").run();
    const now = service.clock.now;
    insertObserved(db, [
      { at: now - 60_000, upstream: "openrelay", speedTier: "free", completion: 280, ttft: 200, latency: 2200 },
      { at: now - 120_000, upstream: "openrelay", speedTier: "free", completion: 280, ttft: 200, latency: 2200 },
      { at: now - 60_000, upstream: "inferact", speedTier: "paid", completion: 800, ttft: 100, latency: 1100 },
      { at: now - 120_000, upstream: "inferact", speedTier: "paid", completion: 800, ttft: 100, latency: 1100 },
      // 8 days old: outside the default 7-day window, inside ?days=30.
      { at: now - 8 * DAY, upstream: "openrelay", speedTier: "free", completion: 280, ttft: 200, latency: 2200 },
    ]);

    type Observed = {
      routing: {
        tiered: {
          observedSpeed: {
            model: string;
            days: number;
            since: string;
            until: string;
            tiers: Array<{ tier: string; requests: number; samples: number; medianToksPerSec: number | null; ttftP50Ms: number | null; upstreams: Array<{ upstream: string; requests: number; samples: number; medianToksPerSec: number | null; ttftP50Ms: number | null }> }>;
          };
        };
      };
    };
    const view = (await (await service.request("GET", "/v1/admin/providers?days=2", { headers: { cookie: admin } })).json()) as Observed;
    const observed = view.routing.tiered.observedSpeed;
    assert.equal(observed.model, MODEL);
    assert.equal(observed.days, 2);
    assert.deepEqual(observed.tiers.map((tier) => tier.tier), ["internal", "paid", "free"]);
    const internalStat = observed.tiers[0]!;
    assert.deepEqual({ requests: internalStat.requests, samples: internalStat.samples, medianToksPerSec: internalStat.medianToksPerSec, ttftP50Ms: internalStat.ttftP50Ms, upstreams: internalStat.upstreams }, { requests: 0, samples: 0, medianToksPerSec: null, ttftP50Ms: null, upstreams: [] });
    const paidStat = observed.tiers[1]!;
    assert.deepEqual({ requests: paidStat.requests, samples: paidStat.samples, medianToksPerSec: paidStat.medianToksPerSec, ttftP50Ms: paidStat.ttftP50Ms, upstreams: paidStat.upstreams }, {
      requests: 2,
      samples: 2,
      medianToksPerSec: 800,
      ttftP50Ms: 100,
      upstreams: [{ upstream: "inferact", requests: 2, samples: 2, medianToksPerSec: 800, ttftP50Ms: 100 }],
    });
    const freeStat = observed.tiers[2]!;
    assert.deepEqual({ requests: freeStat.requests, samples: freeStat.samples, medianToksPerSec: freeStat.medianToksPerSec, ttftP50Ms: freeStat.ttftP50Ms, upstreams: freeStat.upstreams }, {
      requests: 2,
      samples: 2,
      medianToksPerSec: 140,
      ttftP50Ms: 200,
      upstreams: [{ upstream: "openrelay", requests: 2, samples: 2, medianToksPerSec: 140, ttftP50Ms: 200 }],
    });

    // ENG-1173: the observed speed window is clamped to 2 UTC days too; ?days=30 reads 2 days
    // and leaves the 8-day-old free row out (longer windows come back with ENG-1180).
    const wide = (await (await service.request("GET", "/v1/admin/providers?days=30", { headers: { cookie: admin } })).json()) as Observed;
    const wideObserved = wide.routing.tiered.observedSpeed;
    assert.equal(wideObserved.days, 2);
    const wideFree = wideObserved.tiers[2]!;
    assert.equal(wideFree.requests, 2);
    assert.equal(wideFree.samples, 2);
    assert.equal(wideFree.medianToksPerSec, 140);
    assert.deepEqual(wideFree.upstreams, [{ upstream: "openrelay", requests: 2, samples: 2, medianToksPerSec: 140, ttftP50Ms: 200 }]);
  });
});
