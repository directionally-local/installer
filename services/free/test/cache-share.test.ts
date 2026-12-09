import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * GET /admin/cache-share (ENG-486): cached prompt tokens as a share of prompt tokens per coding
 * agent (the request row's `harness`; NULL is Autopilot), model and upstream, from the request log,
 * so we can see whether one agent (e.g. OpenCode) caches far worse than the others.
 */

interface Figures {
  requests: number;
  errors: number;
  promptTokens: number;
  cachedTokens: number;
  cachedShare: number | null;
  personShareMedian: number | null;
  people: number;
}

interface CacheShare {
  days: number;
  since: string;
  until: string;
  tools: Array<{ harness: string } & Figures>;
  models: Array<{ harness: string; model: string } & Figures>;
  upstreams: Array<{ harness: string; model: string; upstream: string } & Figures>;
  people: Array<{ githubId: number; harness: string } & Omit<Figures, "personShareMedian">>;
}

function seed(
  service: Service,
  rows: Array<{ githubId: number; isAdmin?: number; at: number; promptTokens: number; cachedTokens: number; harness: string | null; upstream?: string; status?: string }>,
): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, harness, upstream)
       VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?, ?)`,
      row.githubId,
      row.isAdmin ?? 0,
      row.at,
      MODEL,
      row.promptTokens,
      row.cachedTokens,
      row.status ?? "ok",
      row.harness,
      row.upstream ?? "openrelay",
    );
  }
}

function seedAll(service: Service): void {
  const now = service.clock.now;
  const hourAgo = now - 3_600_000;
  seed(service, [
    // OpenCode, two people, cache-light (Max-like): 20% cached.
    { githubId: 100, at: hourAgo, promptTokens: 30_000, cachedTokens: 6_000, harness: "opencode" },
    { githubId: 101, at: hourAgo, promptTokens: 20_000, cachedTokens: 4_000, harness: "opencode", upstream: "luminal" },
    // Claude Code, one person, cache-heavy.
    { githubId: 102, at: hourAgo, promptTokens: 200_000, cachedTokens: 190_000, harness: "claude-code" },
    // Autopilot's rows carry a NULL harness by design.
    { githubId: 102, at: hourAgo, promptTokens: 10_000, cachedTokens: 9_000, harness: null },
    // A failing request counts as an error, still in the totals.
    { githubId: 101, at: hourAgo, promptTokens: 1_000, cachedTokens: 0, harness: "opencode", status: "error" },
    // An admin's request: never counted.
    { githubId: 1, isAdmin: 1, at: hourAgo, promptTokens: 500_000, cachedTokens: 0, harness: "opencode" },
    // Older than 7 days: only counted with a wider window.
    { githubId: 100, at: now - 8 * 86_400_000, promptTokens: 100_000, cachedTokens: 90_000, harness: "opencode" },
  ]);
}

describe("GET /admin/cache-share", () => {
  it("reports cache share per coding agent over the last 7 days, largest first", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    seedAll(service);
    const response = await service.request("GET", "/admin/cache-share", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as CacheShare;
    assert.equal(body.days, 7);
    assert.deepEqual(body.tools, [
      { harness: "claude-code", requests: 1, errors: 0, promptTokens: 200_000, cachedTokens: 190_000, cachedShare: 0.95, personShareMedian: 0.95, people: 1 },
      { harness: "opencode", requests: 3, errors: 1, promptTokens: 51_000, cachedTokens: 10_000, cachedShare: 0.1961, personShareMedian: 0.1952, people: 2 },
      { harness: "autopilot", requests: 1, errors: 0, promptTokens: 10_000, cachedTokens: 9_000, cachedShare: 0.9, personShareMedian: 0.9, people: 1 },
    ]);
  });

  it("splits by model and by upstream, and lists people by prompt tokens", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    seedAll(service);
    const response = await service.request("GET", "/admin/cache-share", { headers: { cookie: await adminCookie(service) } });
    const body = (await response.json()) as CacheShare;
    const luminal = body.upstreams.find((row) => row.upstream === "luminal");
    assert.deepEqual(luminal, { harness: "opencode", model: MODEL, upstream: "luminal", requests: 1, errors: 0, promptTokens: 20_000, cachedTokens: 4_000, cachedShare: 0.2, personShareMedian: 0.2, people: 1 });
    assert.deepEqual(body.models.map((row) => [row.harness, row.model, row.requests]), [
      ["claude-code", MODEL, 1],
      ["opencode", MODEL, 3],
      ["autopilot", MODEL, 1],
    ]);
    assert.deepEqual(body.people.slice(0, 3).map((row) => [row.githubId, row.harness, row.promptTokens]), [
      [102, "claude-code", 210_000],
      [100, "opencode", 30_000],
      [101, "opencode", 21_000],
    ]);
  });

  it("widens the window with ?days=", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    seedAll(service);
    const response = await service.request("GET", "/admin/cache-share?days=30", { headers: { cookie: await adminCookie(service) } });
    const body = (await response.json()) as CacheShare;
    const opencode = body.tools.find((row) => row.harness === "opencode");
    assert.equal(opencode?.promptTokens, 151_000);
    assert.equal(opencode?.cachedTokens, 100_000);
  });

  it("reports the median person's cached share with an odd count, on tools, models and upstreams", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const at = service.clock.now - 3_600_000;
    seed(service, [
      { githubId: 201, at, promptTokens: 1_000, cachedTokens: 500, harness: "opencode" },
      { githubId: 202, at, promptTokens: 1_000, cachedTokens: 700, harness: "opencode" },
      { githubId: 203, at, promptTokens: 1_000, cachedTokens: 900, harness: "opencode" },
    ]);
    const body = (await (await service.request("GET", "/admin/cache-share", { headers: { cookie: await adminCookie(service) } })).json()) as CacheShare;
    assert.equal(body.tools.find((row) => row.harness === "opencode")?.personShareMedian, 0.7);
    assert.equal(body.models.find((row) => row.harness === "opencode")?.personShareMedian, 0.7);
    assert.equal(body.upstreams.find((row) => row.harness === "opencode")?.personShareMedian, 0.7);
  });

  it("averages the two middle shares with an even count", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const at = service.clock.now - 3_600_000;
    seed(service, [
      { githubId: 201, at, promptTokens: 1_000, cachedTokens: 500, harness: "opencode" },
      { githubId: 202, at, promptTokens: 1_000, cachedTokens: 900, harness: "opencode" },
    ]);
    const body = (await (await service.request("GET", "/admin/cache-share", { headers: { cookie: await adminCookie(service) } })).json()) as CacheShare;
    assert.equal(body.tools.find((row) => row.harness === "opencode")?.personShareMedian, 0.7);
  });

  it("counts a person whose requests are all uncached as a person with share 0", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const at = service.clock.now - 3_600_000;
    seed(service, [
      { githubId: 201, at, promptTokens: 1_000, cachedTokens: 500, harness: "opencode" },
      { githubId: 202, at, promptTokens: 1_000, cachedTokens: 900, harness: "opencode" },
      // Two requests, both uncached: one person with share 0, not two.
      { githubId: 203, at, promptTokens: 1_000, cachedTokens: 0, harness: "opencode" },
      { githubId: 203, at, promptTokens: 1_000, cachedTokens: 0, harness: "opencode" },
    ]);
    const body = (await (await service.request("GET", "/admin/cache-share", { headers: { cookie: await adminCookie(service) } })).json()) as CacheShare;
    const opencode = body.tools.find((row) => row.harness === "opencode");
    assert.equal(opencode?.people, 3);
    // Shares 0, 0.5, 0.9: the middle is 0.5 (0.7 if the uncached person were left out).
    assert.equal(opencode?.personShareMedian, 0.5);
  });

  it("is admins only and refuses a window outside 1 to 30 days", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await service.request("GET", "/admin/cache-share", { token })).status, 401);
    const admin = { headers: { cookie: await adminCookie(service) } };
    assert.equal((await service.request("GET", "/admin/cache-share?days=0", admin)).status, 400);
    assert.equal((await service.request("GET", "/admin/cache-share?days=36", admin)).status, 400);
  });
});
