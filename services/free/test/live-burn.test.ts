import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, MODEL, NOW, createService, type Service } from "./harness.js";
import { attemptListPrices, modelById } from "../src/models.js";
import type { Usage } from "../src/quota.js";
import { bucketDay, liveBurnStats, liveCacheStats, type LiveSql } from "../src/live-stats.js";

// After the harness: it resolves cloudflare:workers.
const { DirectoryObject } = await import("../src/directory-object.js");

/**
 * ENG-739: the Token burn and Cache tabs' data layer. burn_daily is written from the same
 * inputs as upstream_model_daily (so the two reconcile), backfilled once from the raw request
 * log, and read through liveBurnStats / liveCacheStats with the DAU-style exclusions.
 */

const DAY = 86_400_000;
/** Monday 2026-12-14 00:00 UTC. */
const D0 = Date.UTC(2026, 11, 14);
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy" };

function freshDb(): { db: DatabaseSync; sql: LiveSql } {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE people (
      github_id    INTEGER PRIMARY KEY,
      login        TEXT NOT NULL,
      status       TEXT NOT NULL,
      admitted_at  INTEGER NOT NULL,
      admitted_via TEXT NOT NULL
    );
    CREATE TABLE internal_accounts (
      account    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      created_by INTEGER NOT NULL
    );
    CREATE TABLE burn_daily (
      day          INTEGER NOT NULL,
      github_id    INTEGER NOT NULL,
      is_admin     INTEGER NOT NULL,
      model        TEXT NOT NULL,
      provider     TEXT NOT NULL,
      requests     INTEGER NOT NULL DEFAULT 0,
      prompt_tokens     INTEGER NOT NULL DEFAULT 0,
      cached_tokens     INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd          REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (day, github_id, model, provider)
    ) WITHOUT ROWID;
  `);
  const sql: LiveSql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as T[];
      return { toArray: () => rows };
    },
  };
  return { db, sql };
}

function person(db: DatabaseSync, id: number, login: string, status = "active"): void {
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, 'open')").run(id, login, status, D0 - 30 * DAY);
}

function internal(db: DatabaseSync, account: number): void {
  db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, 1)").run(account, `internal-${account}`, D0 - 30 * DAY);
}

function burn(
  db: DatabaseSync,
  dayMs: number,
  githubId: number,
  opts: { isAdmin?: number; model?: string; provider?: string; requests?: number; prompt?: number; cached?: number; completion?: number; cost?: number } = {},
): void {
  db.prepare(
    `INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    Math.floor(dayMs / DAY),
    githubId,
    opts.isAdmin ?? 0,
    opts.model ?? "m1",
    opts.provider ?? "p1",
    opts.requests ?? 1,
    opts.prompt ?? 0,
    opts.cached ?? 0,
    opts.completion ?? 0,
    opts.cost ?? 0,
  );
}

function entry(service: Service): { state: { db: DatabaseSync; storage: { sql: LiveSql } } } {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory") as never;
}
const db = (service: Service) => entry(service).state.db;
const sql = (service: Service) => entry(service).state.storage.sql;

function seedBurnFixture(): { db: DatabaseSync; sql: LiveSql } {
  const { db, sql } = freshDb();
  person(db, 10, "alice");
  person(db, 11, "bob");
  person(db, ADMIN_ID, "owner");
  person(db, 900, "svc");
  person(db, 904, "blocked-user", "blocked");
  person(db, 901, "excluded-acct");
  person(db, 902, "BadUser");
  internal(db, 900);
  // Counted rows (external accounts 10 and 11).
  burn(db, D0, 10, { model: "m1", provider: "p1", requests: 2, prompt: 1000, cached: 400, completion: 100, cost: 0.5 });
  burn(db, D0, 11, { model: "m2", provider: "p2", requests: 1, prompt: 500, cached: 100, completion: 50, cost: 0.2 });
  burn(db, D0 + DAY, 10, { model: "m1", provider: "p1", requests: 1, prompt: 300, cached: 0, completion: 30, cost: 0.1 });
  burn(db, D0 + 2 * DAY, 10, { model: "m2", provider: "p1", requests: 3, prompt: 2000, cached: 1500, completion: 200, cost: 0.7 });
  burn(db, D0 + 3 * DAY, 11, { model: "m1", provider: "p2", requests: 1, prompt: 100, cached: 50, completion: 10, cost: 0.05 });
  burn(db, D0 + 4 * DAY, 10, { model: "m3", provider: "p3", requests: 1, prompt: 0, cached: 0, completion: 0, cost: 0 });
  burn(db, D0 + 7 * DAY, 10, { model: "m1", provider: "p1", requests: 1, prompt: 700, cached: 350, completion: 70, cost: 0.3 });
  // Excluded rows on D0: admin, internal, blocked, excluded account and excluded login.
  burn(db, D0, ADMIN_ID, { isAdmin: 1, model: "m1", provider: "p1", requests: 5, prompt: 5000, cached: 1000, completion: 500, cost: 5 });
  burn(db, D0, 900, { model: "m1", provider: "p1", requests: 1, prompt: 1000, cached: 0, completion: 100, cost: 1 });
  burn(db, D0, 904, { model: "m1", provider: "p1", requests: 1, prompt: 1000, cached: 0, completion: 100, cost: 1 });
  burn(db, D0, 901, { model: "m1", provider: "p1", requests: 1, prompt: 1000, cached: 0, completion: 100, cost: 1 });
  burn(db, D0, 902, { model: "m1", provider: "p1", requests: 1, prompt: 1000, cached: 0, completion: 100, cost: 1 });
  return { db, sql };
}

function assertBurnRowsEqual(actual: Array<Record<string, any>>, expected: Array<Record<string, any>>): void {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    for (const field of ["day", "github_id", "is_admin", "model", "provider", "requests", "prompt_tokens", "cached_tokens", "completion_tokens"]) {
      assert.equal(a[field], e[field], `row ${i} ${field}`);
    }
    assert.ok(Math.abs(a.cost_usd - e.cost_usd) < 1e-9, `row ${i} cost_usd ${a.cost_usd} vs ${e.cost_usd}`);
  }
}

describe("ENG-739: burn_daily write path", () => {
  it("upserts one row per day/account/model/provider and does not double count a repeated settle", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS });
    await service.signIn({ id: 100, login: "alice" });
    const account = service.account(100) as any;
    const LIMITS = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    const reserved = await account.reserve({ pool: "deepseek", promptEstimate: 1_000, requestedMaxTokens: 100, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL });
    assert.equal(reserved.ok, true);
    const usage: Usage = { promptTokens: 1_200, completionTokens: 34, cachedTokens: 1_000, costUsd: undefined };
    const input = {
      reservationId: reserved.reservationId,
      charged: 254,
      costUsd: 0.001,
      rawTokens: 1_234,
      usage,
      limits: LIMITS,
      now: service.clock.now,
      record: { githubId: 100, isAdmin: false, at: service.clock.now, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal" as const },
      credit: { prices: attemptListPrices(modelById(MODEL)!, "luminal") },
    };
    await account.settle(input);
    await account.settle(input);

    const rows = db(service).prepare("SELECT * FROM burn_daily").all() as Array<Record<string, any>>;
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.day, Math.floor(service.clock.now / DAY));
    assert.equal(row.github_id, 100);
    assert.equal(row.is_admin, 0);
    assert.equal(row.model, MODEL);
    assert.equal(row.provider, "luminal");
    assert.equal(row.requests, 1);
    assert.equal(row.prompt_tokens, 1_200);
    assert.equal(row.cached_tokens, 1_000);
    assert.equal(row.completion_tokens, 34);
    assert.ok(row.cost_usd > 0, String(row.cost_usd));
    const upstream = db(service).prepare("SELECT requests, prompt_tokens, cached_tokens, completion_tokens, credit_usd FROM upstream_model_daily").all() as Array<Record<string, any>>;
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0]!.requests, 1);
    assert.equal(upstream[0]!.prompt_tokens, 1_200);
    assert.equal(upstream[0]!.cached_tokens, 1_000);
    assert.equal(upstream[0]!.completion_tokens, 34);
    assert.ok(Math.abs(upstream[0]!.credit_usd - row.cost_usd) < 1e-12);
  });

  it("does not double count a repeated settle on the no-usage estimate path", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS });
    await service.signIn({ id: 100, login: "alice" });
    const account = service.account(100) as any;
    const LIMITS = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    const reserved = await account.reserve({ pool: "deepseek", promptEstimate: 1_000, requestedMaxTokens: 100, limits: LIMITS, now: service.clock.now, provider: "luminal", model: MODEL });
    assert.equal(reserved.ok, true);
    const input = {
      reservationId: reserved.reservationId,
      charged: undefined,
      costUsd: undefined,
      noUsage: { outputTokens: 50, prices: modelById(MODEL)!.prices, cachedTokenWeight: 0.02 },
      limits: LIMITS,
      now: service.clock.now,
      record: { githubId: 100, isAdmin: false, at: service.clock.now, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal" as const },
      credit: { prices: attemptListPrices(modelById(MODEL)!, "luminal") },
    };
    await account.settle(input);
    await account.settle(input);

    const burnRows = db(service).prepare("SELECT * FROM burn_daily").all() as Array<Record<string, any>>;
    assert.equal(burnRows.length, 1);
    assert.equal(burnRows[0]!.requests, 1);
    assert.ok(burnRows[0]!.prompt_tokens > 0, "the first settle recorded the estimated prompt");
    assert.ok(burnRows[0]!.completion_tokens > 0, "the first settle recorded the streamed output");
    const reqs = db(service).prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number };
    assert.equal(reqs.n, 1);
    const upstream = db(service).prepare("SELECT requests FROM upstream_model_daily").all() as Array<{ requests: number }>;
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0]!.requests, 1);
  });

  it("reconciles burn_daily with upstream_model_daily and applies the DAU exclusions", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    const database = db(service);
    const day1 = Math.floor(NOW / DAY) * DAY;
    const day2 = day1 + DAY;
    for (const [id, login, status] of [
      [10, "alice", "active"],
      [ADMIN_ID, "owner", "active"],
      [900, "svc", "active"],
      [904, "blocked-user", "blocked"],
      [901, "excluded-acct", "active"],
      [902, "BadUser", "active"],
    ] as const) {
      database.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, 'open')").run(id, login, status, day1 - 30 * DAY);
    }
    database.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, 1)").run(900, "internal-900", day1 - 30 * DAY);

    const record = (
      githubId: number,
      at: number,
      opts: { model?: string; upstream?: "luminal" | "openai"; isAdmin?: boolean; prompt?: number; cached?: number; out?: number; credit?: number } = {},
    ) =>
      directory.recordRequest({
        githubId,
        isAdmin: opts.isAdmin ?? false,
        at,
        model: opts.model ?? MODEL,
        upstream: opts.upstream ?? "luminal",
        promptTokens: opts.prompt ?? 1_000,
        completionTokens: opts.out ?? 10,
        cachedTokens: opts.cached ?? 100,
        chargedTokens: (opts.prompt ?? 1_000) + (opts.out ?? 10),
        costUsd: 0.01,
        creditUsd: opts.credit ?? 0.002,
        status: "ok",
        latencyMs: 200,
      });

    const accounts: Array<{ id: number; isAdmin?: boolean }> = [
      { id: 10 },
      { id: ADMIN_ID, isAdmin: true },
      { id: 900 },
      { id: 904 },
      { id: 901 },
      { id: 902 },
    ];
    const models = [
      { model: MODEL, upstream: "luminal" as const },
      { model: "gpt-6-luna", upstream: "openai" as const },
    ];
    let seq = 0;
    for (const day of [day1, day2]) {
      for (const account of accounts) {
        for (const m of models) {
          seq++;
          await record(account.id, day + 3_600_000 + seq * 1_000, {
            model: m.model,
            upstream: m.upstream,
            isAdmin: account.isAdmin,
            prompt: 1_000 + seq * 10,
            cached: 400 + seq,
            out: 50 + seq,
            credit: 0.001 + seq * 0.0001,
          });
        }
      }
    }

    const upstreamRows = database
      .prepare(
        `SELECT day, model, upstream, SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(completion_tokens) AS completion_tokens, SUM(credit_usd) AS credit_usd
           FROM upstream_model_daily GROUP BY day, model, upstream ORDER BY day, model, upstream`,
      )
      .all() as Array<Record<string, any>>;
    const burnRows = database
      .prepare(
        `SELECT day, model, provider, SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(completion_tokens) AS completion_tokens, SUM(cost_usd) AS cost_usd
           FROM burn_daily GROUP BY day, model, provider ORDER BY day, model, provider`,
      )
      .all() as Array<Record<string, any>>;
    assert.equal(burnRows.length, upstreamRows.length);
    for (let i = 0; i < upstreamRows.length; i++) {
      const u = upstreamRows[i]!;
      const b = burnRows[i]!;
      assert.equal(b.day, u.day);
      assert.equal(b.model, u.model);
      assert.equal(b.provider, u.upstream);
      assert.equal(b.requests, u.requests);
      assert.equal(b.prompt_tokens, u.prompt_tokens);
      assert.equal(b.cached_tokens, u.cached_tokens);
      assert.equal(b.completion_tokens, u.completion_tokens);
      assert.ok(Math.abs(b.cost_usd - u.credit_usd) < 1e-6, `cost ${b.cost_usd} vs credit ${u.credit_usd}`);
    }

    const dayNumbers = [Math.floor(day1 / DAY), Math.floor(day2 / DAY)];
    const upstreamTotal = database
      .prepare(
        `SELECT SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens,
                SUM(completion_tokens) AS completion_tokens, SUM(credit_usd) AS credit_usd
           FROM upstream_model_daily WHERE day IN (?, ?)`,
      )
      .get(...dayNumbers) as Record<string, any>;
    const burnTotal = database
      .prepare(
        `SELECT SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens,
                SUM(completion_tokens) AS completion_tokens, SUM(cost_usd) AS cost_usd
           FROM burn_daily WHERE day IN (?, ?)`,
      )
      .get(...dayNumbers) as Record<string, any>;
    assert.equal(burnTotal.requests, upstreamTotal.requests);
    assert.equal(burnTotal.prompt_tokens, upstreamTotal.prompt_tokens);
    assert.equal(burnTotal.cached_tokens, upstreamTotal.cached_tokens);
    assert.equal(burnTotal.completion_tokens, upstreamTotal.completion_tokens);
    assert.ok(Math.abs(burnTotal.cost_usd - upstreamTotal.credit_usd) < 1e-6);

    const external = database
      .prepare(
        `SELECT SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens,
                SUM(completion_tokens) AS completion_tokens, SUM(cost_usd) AS cost_usd
           FROM burn_daily WHERE day IN (?, ?) AND github_id = 10`,
      )
      .get(...dayNumbers) as Record<string, any>;
    const excluded = database
      .prepare(
        `SELECT SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens, SUM(cached_tokens) AS cached_tokens,
                SUM(completion_tokens) AS completion_tokens, SUM(cost_usd) AS cost_usd
           FROM burn_daily WHERE day IN (?, ?) AND github_id IN (?, ?, ?, ?, ?)`,
      )
      .get(...dayNumbers, ADMIN_ID, 900, 904, 901, 902) as Record<string, any>;
    assert.equal(external.requests + excluded.requests, upstreamTotal.requests);
    assert.equal(external.prompt_tokens + excluded.prompt_tokens, upstreamTotal.prompt_tokens);
    assert.equal(external.cached_tokens + excluded.cached_tokens, upstreamTotal.cached_tokens);
    assert.equal(external.completion_tokens + excluded.completion_tokens, upstreamTotal.completion_tokens);
    assert.ok(Math.abs(external.cost_usd + excluded.cost_usd - upstreamTotal.credit_usd) < 1e-6);

    const stats = liveBurnStats(sql(service), {
      from: day1,
      to: day2 + DAY,
      bucket: "day",
      excludeAccounts: [901],
      excludeLogins: ["baduser"],
    });
    assert.equal(stats.historyStart, bucketDay(day1));
    assert.equal(stats.totals.requests, external.requests);
    assert.equal(stats.totals.promptTokens, external.prompt_tokens);
    assert.equal(stats.totals.cachedTokens, external.cached_tokens);
    assert.equal(stats.totals.completionTokens, external.completion_tokens);
    assert.equal(stats.totals.freshTokens, external.prompt_tokens - external.cached_tokens);
    assert.equal(stats.totals.totalTokens, external.prompt_tokens + external.completion_tokens);
    assert.equal(stats.buckets.length, 2);
    assert.equal(stats.byModel.length, 2);
    assert.equal(stats.byProvider.length, 2);
    assert.equal(stats.byModel.reduce((sum, g) => sum + g.requests, 0), external.requests);
    assert.equal(stats.byProvider.reduce((sum, g) => sum + g.requests, 0), external.requests);
  });

  it("backfills burn_daily from the raw request log once and does not double count", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    const database = db(service);
    const day1 = Math.floor(NOW / DAY) * DAY;
    const day2 = day1 + DAY;
    const record = (
      githubId: number,
      at: number,
      opts: { model?: string; upstream?: "luminal" | "openai"; isAdmin?: boolean; prompt?: number; cached?: number; out?: number; credit?: number } = {},
    ) =>
      directory.recordRequest({
        githubId,
        isAdmin: opts.isAdmin ?? false,
        at,
        model: opts.model ?? MODEL,
        upstream: opts.upstream ?? "luminal",
        promptTokens: opts.prompt ?? 1_000,
        completionTokens: opts.out ?? 10,
        cachedTokens: opts.cached ?? 100,
        chargedTokens: (opts.prompt ?? 1_000) + (opts.out ?? 10),
        costUsd: 0.01,
        creditUsd: opts.credit ?? 0.002,
        status: "ok",
        latencyMs: 200,
      });
    let seq = 0;
    for (const day of [day1, day2]) {
      for (const [githubId, isAdmin] of [[10, false], [ADMIN_ID, true], [11, false]] as const) {
        for (const [model, upstream] of [[MODEL, "luminal"], ["gpt-6-luna", "openai"]] as const) {
          seq++;
          await record(githubId, day + 3_600_000 + seq * 1_000, {
            model,
            upstream,
            isAdmin,
            prompt: 1_000 + seq * 10,
            cached: 400 + seq,
            out: 50 + seq,
            credit: 0.001 + seq * 0.0001,
          });
        }
      }
    }
    const snapshot = () =>
      database
        .prepare(
          `SELECT day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd
             FROM burn_daily ORDER BY day, github_id, model, provider`,
        )
        .all() as Array<Record<string, any>>;
    const before = snapshot();
    assert.ok(before.length > 0);
    database.exec("DELETE FROM burn_daily");
    database.exec("DELETE FROM settings WHERE key = 'burn_daily:backfilled'");
    const state = entry(service).state;
    const rebuilt = new DirectoryObject(state as never, service.env as never);
    (service.namespaces.DIRECTORY!.instances.get("directory") as { object: unknown }).object = rebuilt;
    const after = snapshot();
    assertBurnRowsEqual(after, before);
    const marker = database.prepare("SELECT value FROM settings WHERE key = 'burn_daily:backfilled'").get() as { value: string } | undefined;
    assert.equal(marker?.value, "1");
    // Reconstructing again with the marker set changes nothing.
    const again = new DirectoryObject(state as never, service.env as never);
    (service.namespaces.DIRECTORY!.instances.get("directory") as { object: unknown }).object = again;
    assertBurnRowsEqual(snapshot(), after);
    // Reconciliation still holds after the backfill.
    const upstream = database
      .prepare(
        `SELECT day, model, upstream, SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(completion_tokens) AS completion_tokens, SUM(credit_usd) AS credit_usd
           FROM upstream_model_daily GROUP BY day, model, upstream ORDER BY day, model, upstream`,
      )
      .all() as Array<Record<string, any>>;
    const burn = database
      .prepare(
        `SELECT day, model, provider, SUM(requests) AS requests, SUM(prompt_tokens) AS prompt_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(completion_tokens) AS completion_tokens, SUM(cost_usd) AS cost_usd
           FROM burn_daily GROUP BY day, model, provider ORDER BY day, model, provider`,
      )
      .all() as Array<Record<string, any>>;
    assert.equal(burn.length, upstream.length);
    for (let i = 0; i < upstream.length; i++) {
      const u = upstream[i]!;
      const b = burn[i]!;
      assert.equal(b.day, u.day);
      assert.equal(b.model, u.model);
      assert.equal(b.provider, u.upstream);
      assert.equal(b.requests, u.requests);
      assert.equal(b.prompt_tokens, u.prompt_tokens);
      assert.equal(b.cached_tokens, u.cached_tokens);
      assert.equal(b.completion_tokens, u.completion_tokens);
      assert.ok(Math.abs(b.cost_usd - u.credit_usd) < 1e-6);
    }
  });
});

describe("ENG-739: liveBurnStats", () => {
  it("buckets by UTC day, zero-fills, and aligns model/provider series", () => {
    const { sql } = seedBurnFixture();
    const exclusions = { excludeAccounts: [901], excludeLogins: ["baduser"] };
    const stats = liveBurnStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "day", ...exclusions });
    assert.equal(stats.from, D0);
    assert.equal(stats.to, D0 + 8 * DAY);
    assert.equal(stats.bucket, "day");
    assert.equal(stats.historyStart, "2026-12-14");
    assert.deepEqual(stats.totals, { requests: 10, promptTokens: 4600, cachedTokens: 2400, completionTokens: 460, freshTokens: 2200, totalTokens: 5060 });
    assert.equal(stats.buckets.length, 8);
    assert.deepEqual(stats.buckets.map((b) => b.day), ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"]);
    assert.deepEqual(stats.buckets.map((b) => b.at), Array.from({ length: 8 }, (_, i) => D0 + i * DAY));
    assert.deepEqual(stats.buckets.map((b) => b.totalTokens), [1650, 330, 2200, 110, 0, 0, 0, 770]);
    assert.deepEqual(stats.buckets.map((b) => b.freshTokens), [1000, 300, 500, 50, 0, 0, 0, 350]);
    assert.deepEqual(stats.buckets.map((b) => b.requests), [3, 1, 3, 1, 1, 0, 0, 1]);
    assert.deepEqual(stats.byModel.map((g) => g.key), ["m2", "m1", "m3"]);
    assert.deepEqual(stats.byModel.map((g) => g.totalTokens), [2750, 2310, 0]);
    assert.deepEqual(stats.byModel[0]!.series, [550, 0, 2200, 0, 0, 0, 0, 0]);
    assert.deepEqual(stats.byModel[1]!.series, [1100, 330, 0, 110, 0, 0, 0, 770]);
    assert.deepEqual(stats.byModel[2]!.series, [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(stats.byProvider.map((g) => g.key), ["p1", "p2", "p3"]);
    assert.deepEqual(stats.byProvider.map((g) => g.totalTokens), [4400, 660, 0]);
    assert.deepEqual(stats.byProvider[0]!.series, [1100, 330, 2200, 0, 0, 0, 0, 770]);
    assert.deepEqual(stats.byProvider[1]!.series, [550, 0, 0, 110, 0, 0, 0, 0]);
    assert.deepEqual(stats.byProvider[2]!.series, [0, 0, 0, 0, 0, 0, 0, 0]);
    const m1 = stats.byModel.find((g) => g.key === "m1")!;
    assert.equal(m1.freshTokens, m1.promptTokens - m1.cachedTokens);
    assert.equal(m1.totalTokens, m1.promptTokens + m1.completionTokens);
    assert.equal(m1.freshTokens, 1300);
    assert.equal(m1.totalTokens, 2310);
  });

  it("buckets by Monday 00:00 UTC week and starts at the history week", () => {
    const { sql } = seedBurnFixture();
    const exclusions = { excludeAccounts: [901], excludeLogins: ["baduser"] };
    const stats = liveBurnStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "week", ...exclusions });
    assert.equal(stats.buckets.length, 2);
    assert.deepEqual(stats.buckets.map((b) => b.day), ["2026-12-14", "2026-12-21"]);
    assert.deepEqual(stats.buckets.map((b) => b.at), [D0, D0 + 7 * DAY]);
    assert.deepEqual(stats.buckets.map((b) => b.totalTokens), [4290, 770]);
    assert.deepEqual(stats.buckets.map((b) => b.requests), [9, 1]);
    assert.deepEqual(stats.byModel.find((g) => g.key === "m1")!.series, [1540, 770]);
    assert.deepEqual(stats.byModel.find((g) => g.key === "m2")!.series, [2750, 0]);
    assert.deepEqual(stats.byProvider.find((g) => g.key === "p1")!.series, [3630, 770]);
    assert.deepEqual(stats.byProvider.find((g) => g.key === "p2")!.series, [660, 0]);
  });

  it("starts week buckets at the Monday of the history week when history is mid-week", () => {
    const { db, sql } = freshDb();
    person(db, 10, "alice");
    burn(db, D0 + 2 * DAY, 10, { model: "m1", provider: "p1", requests: 1, prompt: 100, cached: 50, completion: 10, cost: 0.1 });
    const stats = liveBurnStats(sql, { from: D0 - 10 * DAY, to: D0 + 3 * DAY, bucket: "week" });
    assert.equal(stats.historyStart, "2026-12-16");
    assert.deepEqual(stats.buckets.map((b) => b.day), ["2026-12-14"]);
    assert.equal(stats.buckets[0]!.at, D0);
    assert.equal(stats.buckets[0]!.totalTokens, 110);
  });

  it("clips buckets to historyStart and returns empty before history or on an empty DB", () => {
    const { sql } = seedBurnFixture();
    const exclusions = { excludeAccounts: [901], excludeLogins: ["baduser"] };
    const clipped = liveBurnStats(sql, { from: D0 - 5 * DAY, to: D0 + 4 * DAY, bucket: "day", ...exclusions });
    assert.equal(clipped.historyStart, "2026-12-14");
    assert.deepEqual(clipped.buckets.map((b) => b.day), ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"]);
    assert.deepEqual(clipped.totals, { requests: 8, promptTokens: 3900, cachedTokens: 2050, completionTokens: 390, freshTokens: 1850, totalTokens: 4290 });
    const before = liveBurnStats(sql, { from: D0 - 10 * DAY, to: D0 - 5 * DAY, bucket: "day", ...exclusions });
    assert.equal(before.historyStart, "2026-12-14");
    assert.deepEqual(before.buckets, []);
    assert.deepEqual(before.byModel, []);
    assert.deepEqual(before.byProvider, []);
    assert.deepEqual(before.totals, { requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, freshTokens: 0, totalTokens: 0 });
    const empty = freshDb();
    const none = liveBurnStats(empty.sql, { from: D0, to: D0 + DAY, bucket: "day" });
    assert.equal(none.historyStart, null);
    assert.deepEqual(none.buckets, []);
    assert.deepEqual(none.byModel, []);
    assert.deepEqual(none.byProvider, []);
    assert.deepEqual(none.totals, { requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, freshTokens: 0, totalTokens: 0 });
  });

  it("applies admin, internal, blocked, excluded-account and excluded-login exclusions", () => {
    const { sql } = seedBurnFixture();
    const open = liveBurnStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "day" });
    assert.equal(open.totals.requests, 12);
    assert.equal(open.totals.promptTokens, 6600);
    assert.equal(open.totals.cachedTokens, 2400);
    assert.equal(open.totals.completionTokens, 660);
    assert.equal(open.totals.freshTokens, 4200);
    assert.equal(open.totals.totalTokens, 7260);
    const filtered = liveBurnStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "day", excludeAccounts: [901], excludeLogins: ["baduser"] });
    assert.equal(filtered.totals.requests, 10);
    assert.equal(filtered.totals.promptTokens, 4600);
    assert.equal(filtered.totals.cachedTokens, 2400);
    assert.equal(filtered.totals.completionTokens, 460);
    assert.equal(filtered.totals.freshTokens, 2200);
    assert.equal(filtered.totals.totalTokens, 5060);
    const onlyAccount = liveBurnStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "day", excludeAccounts: [901] });
    assert.equal(onlyAccount.totals.requests, 11);
    assert.equal(onlyAccount.totals.promptTokens, 5600);
  });
});

describe("ENG-739: liveCacheStats", () => {
  it("computes cache share, cached/fresh volumes, day and week buckets and exclusions", () => {
    const { db, sql } = seedBurnFixture();
    const exclusions = { excludeAccounts: [901], excludeLogins: ["baduser"] };
    const stats = liveCacheStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "day", ...exclusions });
    assert.equal(stats.historyStart, "2026-12-14");
    assert.deepEqual(stats.totals, {
      promptTokens: 4600,
      cachedTokens: 2400,
      freshTokens: 2200,
      completionTokens: 460,
      cacheShare: 2400 / 4600,
    });
    const direct = db
      .prepare(
        `SELECT SUM(prompt_tokens) AS prompt, SUM(cached_tokens) AS cached, SUM(completion_tokens) AS completion
           FROM burn_daily WHERE day >= ? AND day <= ? AND github_id IN (10, 11)`,
      )
      .get(Math.floor(D0 / DAY), Math.floor((D0 + 7 * DAY) / DAY)) as { prompt: number; cached: number; completion: number };
    assert.equal(stats.totals.promptTokens, direct.prompt);
    assert.equal(stats.totals.cachedTokens, direct.cached);
    assert.equal(stats.totals.completionTokens, direct.completion);
    assert.equal(stats.totals.freshTokens, direct.prompt - direct.cached);
    assert.equal(stats.totals.cacheShare, direct.cached / direct.prompt);

    assert.equal(stats.buckets.length, 8);
    assert.deepEqual(stats.buckets.map((b) => b.day), ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"]);
    assert.deepEqual(stats.buckets.map((b) => b.promptTokens), [1500, 300, 2000, 100, 0, 0, 0, 700]);
    assert.deepEqual(stats.buckets.map((b) => b.cachedTokens), [500, 0, 1500, 50, 0, 0, 0, 350]);
    assert.deepEqual(stats.buckets.map((b) => b.freshTokens), [1000, 300, 500, 50, 0, 0, 0, 350]);
    assert.deepEqual(stats.buckets.map((b) => b.completionTokens), [150, 30, 200, 10, 0, 0, 0, 70]);
    assert.deepEqual(stats.buckets.map((b) => b.cacheShare), [500 / 1500, 0, 1500 / 2000, 50 / 100, null, null, null, 350 / 700]);

    assert.deepEqual(stats.byModel.map((g) => g.key), ["m2", "m1", "m3"]);
    assert.deepEqual(stats.byModel.map((g) => g.promptTokens), [2500, 2100, 0]);
    assert.deepEqual(stats.byModel.map((g) => g.cachedTokens), [1600, 800, 0]);
    assert.deepEqual(stats.byModel.map((g) => g.freshTokens), [900, 1300, 0]);
    assert.deepEqual(stats.byModel.map((g) => g.completionTokens), [250, 210, 0]);
    assert.deepEqual(stats.byModel.map((g) => g.cacheShare), [1600 / 2500, 800 / 2100, null]);
    assert.deepEqual(stats.byProvider.map((g) => g.key), ["p1", "p2", "p3"]);
    assert.deepEqual(stats.byProvider.map((g) => g.promptTokens), [4000, 600, 0]);
    assert.deepEqual(stats.byProvider.map((g) => g.cachedTokens), [2250, 150, 0]);
    assert.deepEqual(stats.byProvider.map((g) => g.freshTokens), [1750, 450, 0]);
    assert.deepEqual(stats.byProvider.map((g) => g.completionTokens), [400, 60, 0]);
    assert.deepEqual(stats.byProvider.map((g) => g.cacheShare), [2250 / 4000, 150 / 600, null]);

    const directModels = db
      .prepare(
        `SELECT model, SUM(prompt_tokens) AS prompt, SUM(cached_tokens) AS cached, SUM(completion_tokens) AS completion
           FROM burn_daily WHERE day >= ? AND day <= ? AND github_id IN (10, 11) GROUP BY model`,
      )
      .all(Math.floor(D0 / DAY), Math.floor((D0 + 7 * DAY) / DAY)) as Array<{ model: string; prompt: number; cached: number; completion: number }>;
    for (const row of directModels) {
      const group = stats.byModel.find((g) => g.key === row.model)!;
      assert.equal(group.promptTokens, row.prompt);
      assert.equal(group.cachedTokens, row.cached);
      assert.equal(group.completionTokens, row.completion);
      assert.equal(group.freshTokens, row.prompt - row.cached);
      assert.equal(group.cacheShare, row.prompt > 0 ? row.cached / row.prompt : null);
    }

    const weekly = liveCacheStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "week", ...exclusions });
    assert.deepEqual(weekly.buckets.map((b) => b.day), ["2026-12-14", "2026-12-21"]);
    assert.deepEqual(weekly.buckets.map((b) => b.promptTokens), [3900, 700]);
    assert.deepEqual(weekly.buckets.map((b) => b.cachedTokens), [2050, 350]);
    assert.deepEqual(weekly.buckets.map((b) => b.freshTokens), [1850, 350]);
    assert.deepEqual(weekly.buckets.map((b) => b.completionTokens), [390, 70]);
    assert.deepEqual(weekly.buckets.map((b) => b.cacheShare), [2050 / 3900, 350 / 700]);

    const open = liveCacheStats(sql, { from: D0, to: D0 + 8 * DAY, bucket: "day" });
    assert.equal(open.totals.promptTokens, 6600);
    assert.equal(open.totals.cachedTokens, 2400);
    assert.equal(open.totals.freshTokens, 4200);
    assert.equal(open.totals.completionTokens, 660);
    assert.equal(open.totals.cacheShare, 2400 / 6600);

    const empty = freshDb();
    const none = liveCacheStats(empty.sql, { from: D0, to: D0 + DAY, bucket: "day" });
    assert.equal(none.historyStart, null);
    assert.deepEqual(none.totals, { promptTokens: 0, cachedTokens: 0, freshTokens: 0, completionTokens: 0, cacheShare: null });
    assert.deepEqual(none.buckets, []);
    assert.deepEqual(none.byModel, []);
    assert.deepEqual(none.byProvider, []);
  });
});
