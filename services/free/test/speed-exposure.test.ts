import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createInvite, createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { ULTRAFAST_MODEL } from "../src/models.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-04T12:00:00.000Z");
const TODAY_START = Math.floor(NOW / DAY) * DAY;
const KIMI = "moonshotai/kimi-k3.1-pro";

interface RequestSeed {
  githubId: number;
  at: number;
  upstream: string;
  model?: string;
  isAdmin?: boolean;
  prompt?: number;
  completion?: number;
  failover?: number;
  upstreamError?: number;
  ttft?: number | null;
  latency?: number | null;
  status?: string;
}

function seedRequests(service: Service, rows: RequestSeed[]): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_error, failover)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
      row.githubId,
      row.isAdmin ? 1 : 0,
      row.at,
      row.model ?? MODEL,
      row.prompt ?? 100,
      row.completion ?? 50,
      row.status ?? "ok",
      row.latency === undefined ? 2000 : row.latency,
      row.upstream,
      row.ttft === undefined ? 500 : row.ttft,
      row.upstreamError ?? 0,
      row.failover ?? 0,
    );
  }
}

interface AttemptSeed {
  githubId: number;
  at: number;
  provider: string;
  model?: string;
  isAdmin?: boolean;
}

function seedAttempts(service: Service, rows: AttemptSeed[]): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO provider_attempts (at, github_id, is_admin, plan, model, provider, prompt_tokens, cached_tokens, completion_tokens, rate_version, actual_usd, reported_usd, shadow_usd, incremental_usd, status, estimated, uncapped, internal, week_start)
       VALUES (?, ?, ?, 'free', ?, ?, 0, 0, 0, 'v1', 0, NULL, 0, 0, 'ok', 0, 0, 0, ?)`,
      row.at,
      row.githubId,
      row.isAdmin ? 1 : 0,
      row.model ?? MODEL,
      row.provider,
      Math.floor(row.at / DAY) * DAY,
    );
  }
}

interface SpeedResponse {
  query: string;
  fetchedAt: string;
  source: string;
  units: string;
  days: number;
  since: string;
  until: string;
  total: number;
  rows: Array<{
    githubId: number;
    login: string | null;
    day: string;
    upstream: string;
    requests: number;
    realTokens: number;
    failovers: number;
    upstreamErrors: number;
    ttftP50Ms: number | null;
    medianToksPerSec: number | null;
  }>;
  totals: Array<{
    day: string;
    upstream: string;
    accounts: number;
    requests: number;
    realTokens: number;
    failovers: number;
    upstreamErrors: number;
    ttftP50Ms: number | null;
    medianToksPerSec: number | null;
    requestShare: number | null;
    tokenShare: number | null;
  }>;
  attempts: Array<{
    githubId: number;
    login: string | null;
    day: string;
    upstream: string;
    attempts: number;
  }>;
}

async function setup(): Promise<{ service: Service; cookie: string }> {
  const service = await createService();
  service.clock.now = NOW;
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  const aliceInvite = await createInvite(service);
  await service.signIn({ id: 100, login: "alice", email: "alice-private@example.com" }, { invite: aliceInvite });
  const bobInvite = await createInvite(service);
  await service.signIn({ id: 101, login: "bob", email: "bob-private@example.com" }, { invite: bobInvite });
  const cookie = await adminCookie(service);
  return { service, cookie };
}

async function speedExposure(service: Service, cookie: string, query = ""): Promise<{ status: number; body: SpeedResponse }> {
  const response = await service.request("GET", `/admin/queries/speed-exposure${query}`, { headers: { cookie } });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as SpeedResponse };
}

describe("GET /admin/queries/speed-exposure", () => {
  it("aggregates per account, UTC day and upstream: counts, tokens, p50 TTFT, median tok/s and shares", async () => {
    const { service, cookie } = await setup();
    const base = TODAY_START + HOUR;
    seedRequests(service, [
      // Alice, openrelay: four ok rows -> TTFT [100,200,300,400] p50 = 200, speeds [100,200,300,400] median = 250.
      { githubId: 100, at: base, upstream: "openrelay", prompt: 1000, completion: 100, ttft: 100, latency: 1100 },
      { githubId: 100, at: base + 60_000, upstream: "openrelay", prompt: 1000, completion: 200, ttft: 200, latency: 1200 },
      { githubId: 100, at: base + 120_000, upstream: "openrelay", prompt: 1000, completion: 300, ttft: 300, latency: 1300, failover: 1 },
      { githubId: 100, at: base + 180_000, upstream: "openrelay", prompt: 1000, completion: 400, ttft: 400, latency: 1400, upstreamError: 1 },
      // Alice, fireworks: the ultrafast DeepSeek model counts and appears under fireworks.
      { githubId: 100, at: base + 240_000, upstream: "fireworks", model: ULTRAFAST_MODEL, prompt: 100, completion: 200, ttft: 50, latency: 1050 },
      // Bob, openrelay: one ok row, speed 100.
      { githubId: 101, at: base + 300_000, upstream: "openrelay", prompt: 500, completion: 100, ttft: 300, latency: 1300 },
      // Excluded: admin row, non-DeepSeek model, and a row 14 days before today UTC.
      { githubId: ADMIN_ID, at: base + 360_000, upstream: "openrelay", isAdmin: true, prompt: 999_999, completion: 999_999 },
      { githubId: 100, at: base + 420_000, upstream: "openrelay", model: KIMI, prompt: 888_888, completion: 888_888 },
      { githubId: 100, at: TODAY_START - 14 * DAY + 5 * HOUR, upstream: "openrelay", prompt: 777_777, completion: 777_777 },
    ]);

    const response = await service.request("GET", "/admin/queries/speed-exposure", { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.text();
    assert.ok(!text.includes("alice-private@example.com"), "response leaked alice's email");
    assert.ok(!text.includes("bob-private@example.com"), "response leaked bob's email");
    assert.ok(!text.includes("@example.com"), "response carries an email");
    const body = JSON.parse(text) as SpeedResponse;

    assert.equal(body.query, "speed-exposure");
    assert.equal(body.fetchedAt, new Date(body.fetchedAt).toISOString());
    assert.equal(body.source, "services/free /admin/queries: requests table aggregates (upstream, failover, ttft_ms, latency_ms) and the ENG-514 provider_attempts ledger, per non-admin account per UTC day, DeepSeek models only");
    assert.equal(body.units, "realTokens = prompt_tokens + completion_tokens (the /admin/people figure); ttftP50Ms = nearest-rank p50 over status=ok rows with ttft_ms; medianToksPerSec = median completion_tokens / ((latency_ms - ttft_ms) / 1000) over status=ok rows with completion_tokens >= 100 and latency_ms > ttft_ms; requestShare/tokenShare are the upstream's share of that UTC day's DeepSeek requests/realTokens (0..1); attempts are provider_attempts ledger rows");
    assert.equal(body.days, 14);
    assert.equal(body.since, "2026-10-22T00:00:00.000Z");
    assert.equal(body.until, "2026-11-04T12:00:00.000Z");
    assert.equal(body.total, 3);

    assert.deepEqual(body.rows, [
      { githubId: 100, login: "alice", day: "2026-11-04", upstream: "fireworks", requests: 1, realTokens: 300, failovers: 0, upstreamErrors: 0, ttftP50Ms: 50, medianToksPerSec: 200 },
      { githubId: 100, login: "alice", day: "2026-11-04", upstream: "openrelay", requests: 4, realTokens: 5000, failovers: 1, upstreamErrors: 1, ttftP50Ms: 200, medianToksPerSec: 250 },
      { githubId: 101, login: "bob", day: "2026-11-04", upstream: "openrelay", requests: 1, realTokens: 600, failovers: 0, upstreamErrors: 0, ttftP50Ms: 300, medianToksPerSec: 100 },
    ]);
    for (const row of body.rows) assert.ok(!("email" in row), "a row has an email field");

    assert.deepEqual(body.totals, [
      { day: "2026-11-04", upstream: "fireworks", accounts: 1, requests: 1, realTokens: 300, failovers: 0, upstreamErrors: 0, ttftP50Ms: 50, medianToksPerSec: 200, requestShare: 0.1667, tokenShare: 0.0508 },
      { day: "2026-11-04", upstream: "openrelay", accounts: 2, requests: 5, realTokens: 5600, failovers: 1, upstreamErrors: 1, ttftP50Ms: 300, medianToksPerSec: 200, requestShare: 0.8333, tokenShare: 0.9492 },
    ]);
    const dayTotals = body.totals.filter((row) => row.day === "2026-11-04");
    assert.ok(Math.abs(dayTotals.reduce((sum, row) => sum + (row.requestShare ?? 0), 0) - 1) < 1e-9);
    assert.ok(Math.abs(dayTotals.reduce((sum, row) => sum + (row.tokenShare ?? 0), 0) - 1) < 1e-9);
  });

  it("splits UTC days at midnight and labels them YYYY-MM-DD UTC", async () => {
    const { service, cookie } = await setup();
    seedRequests(service, [
      { githubId: 100, at: Date.parse("2026-11-03T23:59:59.999Z"), upstream: "openrelay", prompt: 100, completion: 100, ttft: 100, latency: 1100 },
      { githubId: 100, at: Date.parse("2026-11-04T00:00:00.000Z"), upstream: "openrelay", prompt: 200, completion: 200, ttft: 200, latency: 1200 },
    ]);
    const { status, body } = await speedExposure(service, cookie);
    assert.equal(status, 200);
    assert.deepEqual(
      body.rows.map((row) => [row.day, row.requests, row.realTokens, row.ttftP50Ms, row.medianToksPerSec]),
      [
        ["2026-11-03", 1, 200, 100, 100],
        ["2026-11-04", 1, 400, 200, 200],
      ],
    );
    assert.deepEqual(body.totals.map((row) => row.day), ["2026-11-03", "2026-11-04"]);
  });

  it("counts provider_attempts per account, day and provider, leaving admins and non-DeepSeek out", async () => {
    const { service, cookie } = await setup();
    const base = TODAY_START + HOUR;
    seedAttempts(service, [
      { githubId: 100, at: base, provider: "openrelay" },
      { githubId: 100, at: base + 60_000, provider: "openrelay", model: ULTRAFAST_MODEL },
      { githubId: 100, at: base + 120_000, provider: "fireworks", model: ULTRAFAST_MODEL },
      { githubId: 101, at: base + 180_000, provider: "openrelay" },
      { githubId: ADMIN_ID, at: base + 240_000, provider: "openrelay", isAdmin: true },
      { githubId: 100, at: base + 300_000, provider: "openrelay", model: KIMI },
      { githubId: 100, at: TODAY_START - 14 * DAY + HOUR, provider: "openrelay" },
    ]);
    const { status, body } = await speedExposure(service, cookie);
    assert.equal(status, 200);
    assert.deepEqual(body.rows, []);
    assert.deepEqual(body.totals, []);
    assert.deepEqual(body.attempts, [
      { githubId: 100, login: "alice", day: "2026-11-04", upstream: "fireworks", attempts: 1 },
      { githubId: 100, login: "alice", day: "2026-11-04", upstream: "openrelay", attempts: 2 },
      { githubId: 101, login: "bob", day: "2026-11-04", upstream: "openrelay", attempts: 1 },
    ]);
  });

  it("is admins only, validates params, and windows whole UTC days ending today", async () => {
    const { service, cookie } = await setup();
    assert.equal((await service.request("GET", "/admin/queries/speed-exposure")).status, 401);

    const list = (await (await service.request("GET", "/admin/queries", { headers: { cookie } })).json()) as { queries: Array<{ name: string }> };
    assert.ok(list.queries.some((query) => query.name === "speed-exposure"), "list does not include speed-exposure");

    for (const query of ["?days=0", "?days=31", "?days=abc", "?days=1.5", "?limit=5"]) {
      const response = await service.request("GET", `/admin/queries/speed-exposure${query}`, { headers: { cookie } });
      assert.equal(response.status, 400, `${query} should be rejected`);
    }
    assert.equal((await service.request("GET", "/admin/queries/top-burners?days=7", { headers: { cookie } })).status, 400);

    seedRequests(service, [
      // 13 days before today UTC: inside the default 14-day window.
      { githubId: 100, at: TODAY_START - 13 * DAY + 5 * HOUR, upstream: "openrelay", prompt: 100, completion: 100, ttft: 100, latency: 1100 },
      // 14 days before today UTC: outside the default 14-day window.
      { githubId: 100, at: TODAY_START - 14 * DAY + 5 * HOUR, upstream: "openrelay", prompt: 999, completion: 999, ttft: 100, latency: 1100 },
      // Today, before now.
      { githubId: 100, at: TODAY_START + 11 * HOUR, upstream: "openrelay", prompt: 200, completion: 200, ttft: 200, latency: 1200 },
    ]);

    const byDefault = await speedExposure(service, cookie);
    assert.equal(byDefault.status, 200);
    assert.equal(byDefault.body.days, 14);
    assert.equal(byDefault.body.since, "2026-10-22T00:00:00.000Z");
    assert.equal(byDefault.body.until, "2026-11-04T12:00:00.000Z");
    assert.deepEqual(byDefault.body.rows.map((row) => row.day), ["2026-10-22", "2026-11-04"]);
    assert.equal(byDefault.body.total, 2);

    const oneDay = await speedExposure(service, cookie, "?days=1");
    assert.equal(oneDay.status, 200);
    assert.equal(oneDay.body.days, 1);
    assert.equal(oneDay.body.since, "2026-11-04T00:00:00.000Z");
    assert.equal(oneDay.body.until, "2026-11-04T12:00:00.000Z");
    assert.deepEqual(oneDay.body.rows.map((row) => row.day), ["2026-11-04"]);
    assert.equal(oneDay.body.total, 1);
  });
});
