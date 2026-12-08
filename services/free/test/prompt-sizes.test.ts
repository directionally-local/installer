import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * GET /admin/prompt-sizes (ENG-155): how big requests are per coding agent (the request row's
 * `harness`), from the request log. Prompt token counts only: no content and no per-person rows;
 * admins are out. Measurement tooling, so a person can see whether OpenCode requests are much
 * bigger than other agents'.
 */

interface HarnessRow {
  harness: string;
  requests: number;
  people: number;
  p50: number | null;
  p90: number | null;
  p99: number | null;
  max: number | null;
}

interface PromptSizes {
  days: number;
  since: string;
  until: string;
  harnesses: HarnessRow[];
}

async function world() {
  const service = await createService({ OPEN_ADMISSION: "true" });
  const admin = await adminCookie(service);
  return { service, admin };
}

/** Seeds request rows straight into the Directory's log, as the Worker would have recorded them. */
function seed(service: Service, rows: Array<{ githubId: number; isAdmin?: number; at: number; promptTokens: number; harness: string | null }>): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, harness)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 'ok', ?)`,
      row.githubId,
      row.isAdmin ?? 0,
      row.at,
      MODEL,
      row.promptTokens,
      row.harness,
    );
  }
}

function seedAll(service: Service): void {
  const now = service.clock.now;
  const hourAgo = now - 3_600_000;
  const rows: Array<{ githubId: number; isAdmin?: number; at: number; promptTokens: number; harness: string | null }> = [];
  // OpenCode: ten requests, 1000..10000, split between two people.
  for (let index = 1; index <= 10; index++) rows.push({ githubId: index % 2 === 0 ? 100 : 101, at: hourAgo, promptTokens: index * 1000, harness: "opencode" });
  // Claude Code: three big requests from one person.
  for (const promptTokens of [200_000, 250_000, 300_000]) rows.push({ githubId: 100, at: hourAgo, promptTokens, harness: "claude-code" });
  // Autopilot: one request. Its rows carry a NULL harness by design (app.ts records `harness ?? tool ?? undefined`).
  rows.push({ githubId: 101, at: hourAgo, promptTokens: 12_345, harness: null });
  // A tool key: `tool:<name>` from the tool's User-Agent.
  rows.push({ githubId: 101, at: hourAgo, promptTokens: 4_321, harness: "tool:pi" });
  // An admin's request: never counted.
  rows.push({ githubId: 1, isAdmin: 1, at: hourAgo, promptTokens: 999_999, harness: "opencode" });
  // Older than the default 7 days: only counted with a wider window.
  rows.push({ githubId: 100, at: now - 8 * 86_400_000, promptTokens: 777_777, harness: "opencode" });
  // No prompt tokens: never counted.
  rows.push({ githubId: 100, at: hourAgo, promptTokens: 0, harness: "opencode" });
  seed(service, rows);
}

describe("GET /admin/prompt-sizes", () => {
  it("reports prompt-token percentiles per coding agent over the last 7 days", async () => {
    const { service, admin } = await world();
    seedAll(service);
    const response = await service.request("GET", "/admin/prompt-sizes", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as PromptSizes;
    assert.equal(body.days, 7);
    assert.deepEqual(body.harnesses.map((row) => row.harness), ["opencode", "claude-code", "autopilot", "tool:pi"]);
    assert.deepEqual(body.harnesses[0], { harness: "opencode", requests: 10, people: 2, p50: 5000, p90: 9000, p99: 10000, max: 10000 });
    assert.deepEqual(body.harnesses[1], { harness: "claude-code", requests: 3, people: 1, p50: 250000, p90: 300000, p99: 300000, max: 300000 });
    assert.deepEqual(body.harnesses[2], { harness: "autopilot", requests: 1, people: 1, p50: 12345, p90: 12345, p99: 12345, max: 12345 });
    assert.deepEqual(body.harnesses[3], { harness: "tool:pi", requests: 1, people: 1, p50: 4321, p90: 4321, p99: 4321, max: 4321 });
  });

  it("widens the window with ?days=, picking up older rows", async () => {
    const { service, admin } = await world();
    seedAll(service);
    const response = await service.request("GET", "/admin/prompt-sizes?days=30", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as PromptSizes;
    assert.equal(body.days, 30);
    const opencode = body.harnesses.find((row) => row.harness === "opencode");
    assert.deepEqual(opencode, { harness: "opencode", requests: 11, people: 2, p50: 6000, p90: 10000, p99: 777777, max: 777777 });
  });

  it("is admins only", async () => {
    const { service } = await world();
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    // ENG-410: a device-flow token is never an admin credential.
    const response = await service.request("GET", "/admin/prompt-sizes", { token });
    assert.equal(response.status, 401);
  });

  it("refuses a window outside 1 to 30 days", async () => {
    const { service, admin } = await world();
    assert.equal((await service.request("GET", "/admin/prompt-sizes?days=0", { headers: { cookie: await adminCookie(service) } })).status, 400);
    assert.equal((await service.request("GET", "/admin/prompt-sizes?days=36", { headers: { cookie: await adminCookie(service) } })).status, 400);
  });

  it("returns counts only: no GitHub ids and no per-person rows", async () => {
    const { service, admin } = await world();
    seedAll(service);
    const response = await service.request("GET", "/admin/prompt-sizes", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200);
    const text = await response.clone().text();
    assert.doesNotMatch(text, /github/i);
    const body = (await response.json()) as PromptSizes;
    for (const row of body.harnesses) assert.deepEqual(Object.keys(row).sort(), ["harness", "max", "p50", "p90", "p99", "people", "requests"]);
  });
});
