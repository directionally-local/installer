import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

// After the harness: it registers the hooks that stub cloudflare:workers.
const { providerWeekStartUtc, weekKeyOf } = await import("../src/directory-object.js");

/**
 * GET /admin/provider-report.json (ENG-382): per-upstream, per-week aggregates for a provider
 * report (counts and tokens only; admins and internal accounts out).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK_MS = 7 * 24 * HOUR;
const MON = (iso: string) => Date.parse(iso);
const W9 = MON("2026-11-09T00:00:00.000Z");
const W16 = MON("2026-11-16T00:00:00.000Z");

function seed(service: Service, rows: Array<{ githubId: number; at: number; upstream: string; prompt?: number; cached?: number; completion?: number; harness?: string | null; outcome?: string | null; failover?: number; ttft?: number | null; latency?: number | null; status?: string }>): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_outcome, harness, failover)
       VALUES (?, 0, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)`,
      row.githubId, row.at, MODEL, row.prompt ?? 1000, row.completion ?? 100, row.cached ?? 0, row.status ?? "ok",
      row.latency ?? 2000, row.upstream, row.ttft === undefined ? 500 : row.ttft, row.outcome ?? null, row.harness === undefined ? "autopilot" : row.harness, row.failover ?? 0,
    );
  }
}

interface ProviderBlock {
  upstream: string;
  weeks: Array<Record<string, number | string | null>>;
  totals: Record<string, number>;
  harnesses: Array<{ week: string; harness: string; requests: number }>;
}

function provider(body: { providers: ProviderBlock[] }, upstream: string): ProviderBlock {
  const found = body.providers.find((p) => p.upstream === upstream);
  assert.ok(found, `no ${upstream} in the report`);
  return found;
}

describe("provider week helpers", () => {
  it("anchors weeks at Monday 00:00 UTC, the same week boundary as weekStart()", () => {
    assert.equal(providerWeekStartUtc(weekKeyOf(W9)), "2026-11-09");
    assert.equal(providerWeekStartUtc(weekKeyOf(W9 + WEEK_MS - 60_000)), "2026-11-09");
    assert.equal(providerWeekStartUtc(weekKeyOf(W16)), "2026-11-16");
    assert.equal(providerWeekStartUtc(weekKeyOf(W16 - 60_000)), "2026-11-09");
    // Sunday 23:59, then Monday 00:01: one request either side of the boundary, one week each.
    assert.equal(providerWeekStartUtc(weekKeyOf(W9 - 60_000)), "2026-11-02");
    assert.equal(providerWeekStartUtc(weekKeyOf(W9 + 60_000)), "2026-11-09");
    // Monday 08:00 is the free-tier meter reset, not a report week boundary: same week as Monday 00:00.
    assert.equal(providerWeekStartUtc(weekKeyOf(MON("2026-11-09T08:00:00.000Z"))), "2026-11-09");
    assert.equal(weekKeyOf(MON("2026-11-09T00:00:00.000Z")), weekKeyOf(MON("2026-11-09T08:00:00.000Z")));
  });
});

describe("GET /admin/provider-report.json", () => {
  it("buckets requests, tokens, errors and harnesses per upstream per week, admins out", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    seed(service, [
      // Open Relay, week of 9 Nov: two people, one 429 and one timeout.
      { githubId: 100, at: W9 + HOUR, upstream: "openrelay", prompt: 10_000, cached: 9_500, completion: 200, harness: "claude-code" },
      { githubId: 101, at: W9 + 2 * HOUR, upstream: "openrelay", prompt: 5_000, cached: 4_000, completion: 300, harness: null, outcome: "rate_limited" },
      { githubId: 100, at: W9 + 3 * HOUR, upstream: "openrelay", prompt: 1_000, harness: "claude-code", outcome: "timeout", status: "error" },
      // Open Relay, week of 16 Nov: one failover.
      { githubId: 101, at: W16 + HOUR, upstream: "openrelay", prompt: 2_000, harness: "tool:key_abc123", failover: 1 },
      // Luminal, week of 9 Nov: one 5xx.
      { githubId: 101, at: W9 + 4 * HOUR, upstream: "luminal", prompt: 7_000, outcome: "error", status: "error" },
      // An admin's request: never counted.
      { githubId: ADMIN_ID, at: W9 + HOUR, upstream: "openrelay", prompt: 999_999 },
    ]);
    // ENG-1161: the report reads at most the last 24h ending at until, so each week is read with
    // its own 24h window; the clamped window is echoed back (since/until).
    const response = await service.request("GET", `/admin/provider-report.json?since=${W9}&until=${W9 + DAY}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { since: string; until: string; weeks: string[]; providers: ProviderBlock[] };
    assert.equal(body.since, new Date(W9).toISOString());
    assert.equal(body.until, new Date(W9 + DAY).toISOString());
    assert.deepEqual(body.weeks, ["2026-11-09"]);

    const or = provider(body, "openrelay");
    assert.deepEqual(or.totals, { requests: 3, promptTokens: 16_000, cachedTokens: 13_500, completionTokens: 600, failoverRequests: 0, users: 2, heavy100M: 0, heavy300M: 0 });
    const w9 = or.weeks.find((w) => w.week === "2026-11-09");
    assert.ok(w9, "no week of 9 Nov");
    assert.equal(w9.requests, 3);
    assert.equal(w9.promptTokens, 16_000);
    assert.equal(w9.errorRateLimited, 1);
    assert.equal(w9.errorTimeout, 1);
    assert.equal(w9.ttftP50, 500);
    // The failed request has status 'error', so only the two ok rows count for the speed estimate.
    assert.ok(Math.abs((w9.medianEstimatedToksPerSec as number) - 500 / 3) < 1e-9);
    assert.deepEqual(or.harnesses.filter((h) => h.week === "2026-11-09").map((h) => [h.harness, h.requests]).sort(), [["", 1], ["claude-code", 2]]);

    const lu = provider(body, "luminal");
    assert.equal(lu.totals.requests, 1);
    assert.equal(lu.weeks[0]?.errorUpstream, 1);
    // An upstream with no rows is an empty slot, not an omission.
    assert.equal(provider(body, "deepinfra").totals.requests, 0);

    // Week of 16 Nov: its own window (the 24h clamp never mixes two weeks).
    const next = await service.request("GET", `/admin/provider-report.json?since=${W16}&until=${W16 + DAY}`, { headers: { cookie: await adminCookie(service) } });
    const nextBody = (await next.json()) as { weeks: string[]; providers: ProviderBlock[] };
    assert.deepEqual(nextBody.weeks, ["2026-11-16"]);
    const nextOr = provider(nextBody, "openrelay");
    assert.deepEqual(nextOr.totals, { requests: 1, promptTokens: 2_000, cachedTokens: 0, completionTokens: 100, failoverRequests: 1, users: 1, heavy100M: 0, heavy300M: 0 });
    assert.deepEqual(nextOr.harnesses.filter((h) => h.week === "2026-11-16").map((h) => [h.harness, h.requests]), [["tool:key_abc123", 1]]);
  });

  it("clamps a wider window to the last 24h ending at until and echoes the window read", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    seed(service, [
      { githubId: 100, at: W16 - 2 * HOUR, upstream: "luminal", prompt: 5_000 }, // inside the 24h before W16, before the clamp: outside
      { githubId: 100, at: W16 - 1 * HOUR, upstream: "luminal", prompt: 1_000 }, // inside the clamped 24h
      { githubId: 100, at: W16, upstream: "luminal", prompt: 2_000 },
    ]);
    const response = await service.request("GET", `/admin/provider-report.json?since=${W9}&until=${W16}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { since: string; until: string; weeks: string[]; providers: ProviderBlock[] };
    assert.equal(body.since, new Date(W16 - DAY).toISOString(), "since is clamped to until - 24h");
    assert.equal(body.until, new Date(W16).toISOString());
    assert.equal(provider(body, "luminal").totals.requests, 2);
    // A window already within 24h is read as asked.
    const narrow = await service.request("GET", `/admin/provider-report.json?since=${W16 - 3 * HOUR}&until=${W16}`, { headers: { cookie: await adminCookie(service) } });
    const narrowBody = (await narrow.json()) as { since: string; until: string; weeks: string[]; providers: ProviderBlock[] };
    assert.equal(narrowBody.since, new Date(W16 - 3 * HOUR).toISOString());
    assert.equal(provider(narrowBody, "luminal").totals.requests, 2);
  });

  it("leaves internal accounts out", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    service.directory().ctx.storage.sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (424242, 'svc', 0, ?)", ADMIN_ID);
    seed(service, [
      { githubId: 424242, at: W9 + HOUR, upstream: "openrelay", prompt: 50_000_000 },
      { githubId: 100, at: W9 + HOUR, upstream: "openrelay", prompt: 10 },
    ]);
    const response = await service.request("GET", `/admin/provider-report.json?since=${W9}&until=${W9 + DAY}`, { headers: { cookie: await adminCookie(service) } });
    const body = (await response.json()) as { providers: ProviderBlock[] };
    assert.equal(provider(body, "openrelay").totals.requests, 1);
    assert.equal(provider(body, "openrelay").totals.users, 1);
  });

  it("is admins only and refuses a bad window", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const user = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await service.request("GET", `/admin/provider-report.json?since=${W9}&until=${W16}`, { token: user })).status, 401, "ENG-410: a device-flow token is never an admin one");
    const admin = await adminCookie(service);
    assert.equal((await service.request("GET", "/admin/provider-report.json", { headers: { cookie: admin } })).status, 400);
    assert.equal((await service.request("GET", `/admin/provider-report.json?since=${W16}&until=${W9}`, { headers: { cookie: admin } })).status, 400);
  });
});
