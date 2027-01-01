import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MODEL, NOW, createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * GET /admin/requests (ENG-489): rows of the raw request log, newest first, for one person,
 * harness, session or any combination of them, over an explicit window. Counts and routing only,
 * no content: they let a single run be isolated (upstream, failover, in/cached/out tokens).
 */

interface RequestRow {
  at: string;
  model: string;
  askedModel: string | null;
  upstream: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  ttftMs: number | null;
  latencyMs: number | null;
  failover: boolean;
  status: string;
  harness: string | null;
  sessionKey: string | null;
  upstreamId: string | null;
  upstreamStatus: number | null;
  receivedAtMs: number | null;
  settleAtMs: number | null;
  streamEndAtMs: number | null;
  attemptIndex: number | null;
  attemptStartMs: number | null;
  headersMs: number | null;
  firstContentMs: number | null;
  lastContentMs: number | null;
  attemptEndMs: number | null;
  disconnectStage: string | null;
  disconnectElapsedMs: number | null;
}

interface RequestsLog {
  since: string;
  until: string;
  requests: RequestRow[];
  nextCursor: string | null;
}

interface SeedRow {
  githubId: number;
  at: number;
  harness?: string | null;
  sessionKey?: string | null;
  upstream?: string;
  failover?: number;
  status?: string;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  ttftMs?: number | null;
  latencyMs?: number | null;
  upstreamId?: string | null;
  upstreamStatus?: number | null;
  askedModel?: string | null;
}

const iso = (at: number) => new Date(at).toISOString();

function seed(service: Service, rows: SeedRow[]): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, cached_tokens, completion_tokens, ttft_ms, latency_ms, charged_tokens, cost_usd, status, upstream, failover, harness, session_key, upstream_id, upstream_status, asked_model)
       VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.githubId,
      row.at,
      MODEL,
      row.promptTokens ?? 1_000,
      row.cachedTokens ?? 0,
      row.completionTokens ?? 100,
      row.ttftMs ?? null,
      row.latencyMs ?? null,
      row.status ?? "ok",
      row.upstream ?? "luminal",
      row.failover ?? 0,
      row.harness ?? null,
      row.sessionKey ?? null,
      row.upstreamId ?? null,
      row.upstreamStatus ?? null,
      row.askedModel ?? null,
    );
  }
}

async function world() {
  const service = await createService({ OPEN_ADMISSION: "true" });
  const admin = { headers: { cookie: await adminCookie(service) } };
  return { service, admin };
}

describe("GET /admin/requests", () => {
  it("returns a run's rows newest first with routing and token counts", async () => {
    const { service, admin } = await world();
    const at = NOW - 60_000;
    seed(service, [{ githubId: 100, at, harness: "opencode", sessionKey: "ses_1", upstream: "luminal", promptTokens: 124_379, cachedTokens: 0, completionTokens: 5_706, askedModel: MODEL }]);
    seed(service, [{ githubId: 100, at: at + 1_000, harness: "opencode", sessionKey: "ses_1", upstream: "openrelay", failover: 1, promptTokens: 500, cachedTokens: 400, completionTokens: 42, askedModel: "moonshotai/kimi-k3.1-pro" }]);
    const response = await service.request("GET", `/admin/requests?githubId=100&since=${NOW - 3_600_000}&until=${NOW}`, admin);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as RequestsLog;
    assert.equal(body.since, iso(NOW - 3_600_000));
    assert.equal(body.until, iso(NOW));
    assert.deepEqual(body.requests, [
      { at: iso(at + 1_000), model: MODEL, askedModel: "moonshotai/kimi-k3.1-pro", upstream: "openrelay", promptTokens: 500, cachedTokens: 400, completionTokens: 42, ttftMs: null, latencyMs: null, failover: true, status: "ok", harness: "opencode", sessionKey: "ses_1", upstreamId: null, upstreamStatus: null, receivedAtMs: null, settleAtMs: null, streamEndAtMs: null, attemptIndex: null, attemptStartMs: null, headersMs: null, firstContentMs: null, lastContentMs: null, attemptEndMs: null, disconnectStage: null, disconnectElapsedMs: null },
      { at: iso(at), model: MODEL, askedModel: MODEL, upstream: "luminal", promptTokens: 124_379, cachedTokens: 0, completionTokens: 5_706, ttftMs: null, latencyMs: null, failover: false, status: "ok", harness: "opencode", sessionKey: "ses_1", upstreamId: null, upstreamStatus: null, receivedAtMs: null, settleAtMs: null, streamEndAtMs: null, attemptIndex: null, attemptStartMs: null, headersMs: null, firstContentMs: null, lastContentMs: null, attemptEndMs: null, disconnectStage: null, disconnectElapsedMs: null },
    ]);
  });

  it("returns per-request timings, keeping NULL for legacy rows", async () => {
    const { service, admin } = await world();
    seed(service, [
      { githubId: 100, at: NOW - 10_000, sessionKey: "timed", ttftMs: 312, latencyMs: 2_450 },
      { githubId: 100, at: NOW - 20_000, sessionKey: "legacy" },
    ]);
    const response = await service.request("GET", "/admin/requests?githubId=100", admin);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as RequestsLog;
    assert.deepEqual(body.requests.map((row) => ({ sessionKey: row.sessionKey, ttftMs: row.ttftMs, latencyMs: row.latencyMs })), [
      { sessionKey: "timed", ttftMs: 312, latencyMs: 2_450 },
      { sessionKey: "legacy", ttftMs: null, latencyMs: null },
    ]);
  });

  it("defaults to the last hour and keeps only the window's rows", async () => {
    const { service, admin } = await world();
    seed(service, [{ githubId: 100, at: NOW - 60_000, sessionKey: "recent" }, { githubId: 100, at: NOW - 2 * 3_600_000, sessionKey: "old" }]);
    const response = await service.request("GET", "/admin/requests", admin);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as RequestsLog;
    assert.equal(body.until, iso(NOW));
    assert.equal(body.since, iso(NOW - 3_600_000));
    assert.deepEqual(body.requests.map((row) => row.sessionKey), ["recent"]);
  });

  it("filters by harness and session key, and caps rows with ?limit=", async () => {
    const { service, admin } = await world();
    seed(service, [
      { githubId: 100, at: NOW - 10_000, harness: "opencode", sessionKey: "ses_1" },
      { githubId: 100, at: NOW - 20_000, harness: "opencode", sessionKey: "ses_2" },
      { githubId: 100, at: NOW - 30_000, harness: "claude-code", sessionKey: "ses_1" },
      { githubId: 101, at: NOW - 40_000, harness: "opencode", sessionKey: "ses_1" },
    ]);
    const opencode = (await (await service.request("GET", "/admin/requests?harness=opencode", admin)).json()) as RequestsLog;
    assert.deepEqual(opencode.requests.map((row) => row.harness), ["opencode", "opencode", "opencode"]);
    const session = (await (await service.request("GET", "/admin/requests?sessionKey=ses_1&githubId=100", admin)).json()) as RequestsLog;
    assert.deepEqual(session.requests.map((row) => row.at), [iso(NOW - 10_000), iso(NOW - 30_000)]);
    const two = (await (await service.request("GET", "/admin/requests?limit=2", admin)).json()) as RequestsLog;
    assert.deepEqual(two.requests.map((row) => row.at), [iso(NOW - 10_000), iso(NOW - 20_000)]);
  });

  it("selects Autopilot's NULL harness with harness=autopilot", async () => {
    const { service, admin } = await world();
    seed(service, [{ githubId: 100, at: NOW - 10_000, harness: null }, { githubId: 100, at: NOW - 20_000, harness: "opencode" }]);
    const response = await service.request("GET", "/admin/requests?harness=autopilot", admin);
    assert.equal(response.status, 200);
    const body = (await response.json()) as RequestsLog;
    assert.equal(body.requests.length, 1);
    assert.equal(body.requests[0]!.harness, null);
  });

  it("refuses a bad window, limit, githubId or empty filter", async () => {
    const { service, admin } = await world();
    const bad = [
      `since=${NOW}&until=${NOW}`,
      `since=${NOW - 32 * 86_400_000}&until=${NOW}`,
      "limit=0",
      "limit=1001",
      "githubId=0",
      "githubId=-1",
      "harness=",
      "sessionKey=",
      "since=abc",
    ];
    for (const query of bad) {
      const response = await service.request("GET", `/admin/requests?${query}`, admin);
      assert.equal(response.status, 400, query);
    }
  });

  it("pages through all rows with nextCursor, newest first and without duplicates", async () => {
    const { service, admin } = await world();
    const base = NOW - 100_000;
    seed(service, [0, 1, 2, 3, 4].map((i) => ({ githubId: 100, at: base + i * 1_000, sessionKey: `ses_${i}` })));
    const full = (await (await service.request("GET", "/admin/requests?githubId=100&limit=1000", admin)).json()) as RequestsLog;
    assert.equal(full.requests.length, 5);
    assert.equal(full.nextCursor, null);
    const paged: RequestRow[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = `/admin/requests?githubId=100&limit=2${cursor === null ? "" : `&cursor=${cursor}`}`;
      const response = await service.request("GET", query, admin);
      assert.equal(response.status, 200, await response.clone().text());
      const body = (await response.json()) as RequestsLog;
      paged.push(...body.requests);
      cursor = body.nextCursor;
      pages += 1;
      assert.ok(pages <= 5, "pagination did not terminate");
    } while (cursor !== null);
    assert.equal(pages, 3);
    assert.deepEqual(paged, full.requests);
    assert.equal(new Set(paged.map((row) => row.sessionKey)).size, 5);
  });

  it("pages rows that share the same at millisecond across a boundary", async () => {
    const { service, admin } = await world();
    const at = NOW - 50_000;
    seed(service, [0, 1, 2, 3].map((i) => ({ githubId: 100, at, sessionKey: `same_${i}` })));
    const full = (await (await service.request("GET", "/admin/requests?githubId=100&limit=1000", admin)).json()) as RequestsLog;
    assert.equal(full.requests.length, 4);
    const paged: RequestRow[] = [];
    let cursor: string | null = null;
    do {
      const query = `/admin/requests?githubId=100&limit=2${cursor === null ? "" : `&cursor=${cursor}`}`;
      const body = (await (await service.request("GET", query, admin)).json()) as RequestsLog;
      paged.push(...body.requests);
      cursor = body.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(paged, full.requests);
    assert.equal(new Set(paged.map((row) => row.sessionKey)).size, 4);
  });

  it("returns nextCursor null when there are no more rows", async () => {
    const { service, admin } = await world();
    seed(service, [
      { githubId: 100, at: NOW - 10_000, sessionKey: "a" },
      { githubId: 100, at: NOW - 20_000, sessionKey: "b" },
    ]);
    const fewer = (await (await service.request("GET", "/admin/requests?githubId=100&limit=5", admin)).json()) as RequestsLog;
    assert.equal(fewer.requests.length, 2);
    assert.equal(fewer.nextCursor, null);
    const exact = (await (await service.request("GET", "/admin/requests?githubId=100&limit=2", admin)).json()) as RequestsLog;
    assert.equal(exact.requests.length, 2);
    assert.equal(exact.nextCursor, null);
  });

  it("refuses an invalid cursor", async () => {
    const { service, admin } = await world();
    for (const cursor of ["abc", "1", "1:", "-1:2"]) {
      const response = await service.request("GET", `/admin/requests?cursor=${encodeURIComponent(cursor)}`, admin);
      assert.equal(response.status, 400, cursor);
    }
  });

  it("combines the cursor with filters", async () => {
    const { service, admin } = await world();
    seed(service, [
      { githubId: 100, at: NOW - 10_000, sessionKey: "a" },
      { githubId: 101, at: NOW - 20_000, sessionKey: "other" },
      { githubId: 100, at: NOW - 30_000, sessionKey: "b" },
      { githubId: 100, at: NOW - 40_000, sessionKey: "c" },
    ]);
    const first = (await (await service.request("GET", "/admin/requests?githubId=100&limit=2", admin)).json()) as RequestsLog;
    assert.deepEqual(first.requests.map((row) => row.sessionKey), ["a", "b"]);
    assert.notEqual(first.nextCursor, null);
    const second = (await (await service.request("GET", `/admin/requests?githubId=100&limit=2&cursor=${first.nextCursor}`, admin)).json()) as RequestsLog;
    assert.deepEqual(second.requests.map((row) => row.sessionKey), ["c"]);
    assert.equal(second.nextCursor, null);
  });

  it("is admins only", async () => {
    const { service } = await world();
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await service.request("GET", "/admin/requests", { token })).status, 401);
    assert.equal((await service.request("GET", "/admin/requests")).status, 401);
  });
});
