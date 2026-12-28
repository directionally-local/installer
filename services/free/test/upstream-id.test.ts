import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, luminalUsage, MODEL, openRelayUsage, servedRecently, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-668: the upstream's own request id is stored per request, exposed in the admin request log,
 * and a small failed-request sample block is added to providerReport.
 */

const HOUR = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR;
const MON = (iso: string) => Date.parse(iso);
const W9 = MON("2026-11-09T00:00:00.000Z");
const W16 = MON("2026-11-16T00:00:00.000Z");

let ips = 0;
const ip = () => `10.68.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "lum_test_dummy", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const completion = (usageObject: Record<string, unknown> | undefined, headers: Record<string, string> = {}) =>
  Response.json({ id: "gen-1", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], ...(usageObject ? { usage: usageObject } : {}) }, { headers });

describe("ENG-668: upstream request id per request", () => {
  it("stores Luminal's x-luminal-request-id (not x-request-id) and exposes it in /admin/requests", async () => {
    const { service, token, admin } = await member();
    const uuid = "11111111-2222-3333-4444-555555555555";
    service.setLuminal(() => completion(luminalUsage(100, 10), { "x-luminal-request-id": uuid, "x-request-id": "ignored" }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    const row = db(service).prepare("SELECT upstream, upstream_id, upstream_status FROM requests").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { upstream: "luminal", upstream_id: uuid, upstream_status: 200 });
    const now = service.clock.now;
    const log = await service.request("GET", `/admin/requests?since=${now - 60_000}&until=${now + 60_000}`, { headers: { cookie: admin } });
    assert.equal(log.status, 200, await log.clone().text());
    const body = (await log.json()) as { requests: Array<Record<string, any>> };
    assert.equal(body.requests.length, 1);
    assert.equal(body.requests[0]!.upstreamId, uuid);
    assert.equal(body.requests[0]!.upstreamStatus, 200);
  });

  it("stores Open Relay's x-request-id", async () => {
    const { service, token } = await member({
      OPENRELAY_API_KEY: "or_test_secret",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: MODEL,
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    servedRecently(service, "openrelay");
    service.setOpenRelay(() => Response.json({ id: "or_1", object: "chat.completion", model: "openrelay/deepseek-v4.1-flash", choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], usage: openRelayUsage(100, 10), openrelay: { cost_nano_usd: 1000, priced_at: "online" } }, { headers: { "x-request-id": "or-req-1" } }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    const row = db(service).prepare("SELECT upstream, upstream_id, upstream_status FROM requests").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { upstream: "openrelay", upstream_id: "or-req-1", upstream_status: 200 });
  });

  it("stores DeepInfra's x-request-id", async () => {
    const { service, token, admin } = await member({
      DEEPINFRA_API_KEY: "di_test_secret",
      DEEPINFRA_STATUS: "on",
      DEEPINFRA_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    });
    const set = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 100, force: true } });
    assert.equal(set.status, 200, await set.clone().text());
    service.setDeepInfra(() => completion(luminalUsage(100, 10), { "x-request-id": "di-req-1" }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    const row = db(service).prepare("SELECT upstream, upstream_id, upstream_status FROM requests").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { upstream: "deepinfra", upstream_id: "di-req-1", upstream_status: 200 });
  });

  it("succeeds with a NULL upstream_id when the response has no id header", async () => {
    const { service, token } = await member();
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200);
    const row = db(service).prepare("SELECT upstream_id, upstream_status FROM requests").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { upstream_id: null, upstream_status: 200 });
  });

  it("stores the id and status of a failed Luminal response", async () => {
    const { service, token } = await member();
    service.setLuminal(() => Response.json({ error: { message: "boom" } }, { status: 500, headers: { "x-luminal-request-id": "fail-id" } }));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 503);
    const row = db(service).prepare("SELECT upstream_id, upstream_status, status, upstream_outcome FROM requests").get() as Record<string, any>;
    assert.deepEqual({ ...row }, { upstream_id: "fail-id", upstream_status: 500, status: "upstream_error", upstream_outcome: "error" });
  });
});

describe("ENG-668: providerReport failedSamples", () => {
  function seed(service: Service, rows: Array<{ githubId: number; isAdmin?: number; at: number; upstream: string; outcome?: string | null; status?: string; ttft?: number | null; latency?: number | null; upstreamId?: string | null; upstreamStatus?: number | null }>): void {
    for (const row of rows) {
      service.directory().ctx.storage.sql.exec(
        `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, latency_ms, upstream, ttft_ms, upstream_outcome, harness, failover, upstream_id, upstream_status)
         VALUES (?, ?, ?, ?, 1000, 100, 0, 1100, 0, ?, ?, ?, ?, ?, 'autopilot', 0, ?, ?)`,
        row.githubId, row.isAdmin ?? 0, row.at, MODEL, row.status ?? "ok", row.latency === undefined ? 2000 : row.latency, row.upstream,
        row.ttft === undefined ? 500 : row.ttft, row.outcome ?? null, row.upstreamId ?? null, row.upstreamStatus ?? null,
      );
    }
  }

  it("returns up to 5 failed rows per upstream per week, newest first, with ids and timings only", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    service.directory().ctx.storage.sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (424242, 'svc', 0, ?)", ADMIN_ID);
    const rows: Parameters<typeof seed>[1] = [];
    // Open Relay, week of 9 Nov: 7 failed rows; only the newest 5 are kept.
    for (let i = 1; i <= 7; i++) {
      rows.push({
        githubId: 100,
        at: W9 + i * HOUR,
        upstream: "openrelay",
        outcome: i % 3 === 0 ? "timeout" : i % 2 === 0 ? "rate_limited" : "error",
        status: "upstream_error",
        ttft: 100 * i,
        latency: 1000 + 100 * i,
        upstreamId: `or-fail-${i}`,
        upstreamStatus: i % 2 === 0 ? 429 : 500,
      });
    }
    // Luminal, week of 9 Nov: 2 failed rows.
    rows.push(
      { githubId: 101, at: W9 + 2 * HOUR, upstream: "luminal", outcome: "error", status: "upstream_error", ttft: 200, latency: 1200, upstreamId: "lum-fail-1", upstreamStatus: 500 },
      { githubId: 101, at: W9 + 4 * HOUR, upstream: "luminal", outcome: "timeout", status: "upstream_timeout", ttft: null, latency: 3000, upstreamId: "lum-fail-2", upstreamStatus: 504 },
    );
    // Open Relay, week of 16 Nov: one failed row, kept in its own week.
    rows.push({ githubId: 100, at: W16 + HOUR, upstream: "openrelay", outcome: "error", status: "upstream_error", ttft: 50, latency: 500, upstreamId: "or-w16", upstreamStatus: 502 });
    // Ok rows never appear in failedSamples.
    rows.push(
      { githubId: 100, at: W9 + 10 * HOUR, upstream: "openrelay", outcome: "ok", status: "ok", upstreamId: "or-ok", upstreamStatus: 200 },
      { githubId: 101, at: W9 + 11 * HOUR, upstream: "luminal", outcome: "ok", status: "ok", upstreamId: "lum-ok", upstreamStatus: 200 },
    );
    // Admin and internal-account rows are excluded.
    rows.push(
      { githubId: ADMIN_ID, isAdmin: 1, at: W9 + 12 * HOUR, upstream: "openrelay", outcome: "error", status: "upstream_error", upstreamId: "admin-fail", upstreamStatus: 500 },
      { githubId: 424242, at: W9 + 13 * HOUR, upstream: "luminal", outcome: "error", status: "upstream_error", upstreamId: "internal-fail", upstreamStatus: 500 },
    );
    seed(service, rows);

    // ENG-1161: the report reads at most the last 24h ending at until, so each week is read with
    // its own 24h window (the week-of-16-Nov row is outside the week-of-9-Nov window).
    const report = async (since: number, until: number) => {
      const response = await service.request("GET", `/admin/provider-report.json?since=${since}&until=${until}`, { headers: { cookie: await adminCookie(service) } });
      assert.equal(response.status, 200, await response.clone().text());
      const body = (await response.json()) as { providers: Array<{ upstream: string; failedSamples: Array<Record<string, any>> }> };
      return (upstream: string) => {
        const found = body.providers.find((p) => p.upstream === upstream);
        assert.ok(found, `no ${upstream} in the report`);
        return found;
      };
    };

    const week9 = await report(W9, W9 + 24 * HOUR);
    const or = week9("openrelay");
    const orW9 = or.failedSamples.filter((s) => s.week === "2026-11-09");
    assert.equal(orW9.length, 5);
    assert.deepEqual(orW9.map((s) => s.upstreamId), ["or-fail-7", "or-fail-6", "or-fail-5", "or-fail-4", "or-fail-3"]);
    assert.deepEqual(orW9.map((s) => s.at), [W9 + 7 * HOUR, W9 + 6 * HOUR, W9 + 5 * HOUR, W9 + 4 * HOUR, W9 + 3 * HOUR]);
    assert.deepEqual(orW9[0], {
      week: "2026-11-09",
      at: W9 + 7 * HOUR,
      model: MODEL,
      upstreamOutcome: "error",
      httpStatus: 500,
      ttftMs: 700,
      latencyMs: 1700,
      upstreamId: "or-fail-7",
    });
    assert.ok(!or.failedSamples.some((s) => s.upstreamId === "or-ok" || s.upstreamId === "admin-fail"));

    const lu = week9("luminal");
    assert.deepEqual(lu.failedSamples.map((s) => [s.week, s.upstreamId, s.upstreamOutcome, s.httpStatus, s.ttftMs, s.latencyMs]), [
      ["2026-11-09", "lum-fail-2", "timeout", 504, null, 3000],
      ["2026-11-09", "lum-fail-1", "error", 500, 200, 1200],
    ]);
    assert.ok(!lu.failedSamples.some((s) => s.upstreamId === "lum-ok" || s.upstreamId === "internal-fail"));
    assert.equal(typeof lu.failedSamples[0]!.at, "number");

    // Week of 16 Nov: its own window.
    const week16 = await report(W16, W16 + 24 * HOUR);
    const orW16 = week16("openrelay").failedSamples.filter((s) => s.week === "2026-11-16");
    assert.deepEqual(orW16.map((s) => s.upstreamId), ["or-w16"]);
  });
});
