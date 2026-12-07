import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, NOW, createService, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import type { StatusTarget } from "../src/status-probe.js";

// After the harness: these load cloudflare:workers, which the harness resolves.
const { STATUS_CRON, classifyContent, probeFailure, probeTarget, probeUnavailable, statusTargets, uptimeJson } = await import("../src/status-probe.js");
const { STATUS_DAY_KEEP, STATUS_MINUTE_KEEP_MINUTES, dayOf, hourOf } = await import("../src/status-object.js");

const MINUTE = 60_000;
const DAY = 86_400_000;
/** The probe's origin the fake upstream answers (harness.ts). */
const ORIGIN = "https://free.play.test";

/** A service whose status probes run: a key, the fake origin, and DeepSeek on Luminal. */
function statusService(vars: Record<string, string> = {}): Promise<Service> {
  return createService({ STATUS_PROBE_KEY: "dlp_test", STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test", ...vars });
}

async function scheduled(service: Service, at: number, cron = STATUS_CRON): Promise<void> {
  // The probe reads the clock, not scheduledTime: move it so a run lands in its own minute.
  service.clock.now = at;
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

/** The StatusObject's database, as the harness keeps it. */
function statusDb(service: Service) {
  // Create the object when nothing touched it: an empty database is what a skipped minute leaves.
  service.namespaces.STATUS!.getByName("status");
  return (service.namespaces.STATUS as unknown as { instances: Map<string, { state: { db: { prepare(sql: string): { all(...bindings: unknown[]): unknown[] } } } }> }).instances.get("status")!.state.db;
}

function rows<T>(service: Service, sql: string, ...bindings: unknown[]): T[] {
  // node:sqlite rows have a null prototype; copy them so deepEqual compares values only.
  return (statusDb(service).prepare(sql).all(...bindings) as T[]).map((row) => ({ ...row }));
}

/** A fetch that answers with `response` (or throws `error`). */
function fakeFetch(response: () => Response | Promise<Response>): (url: string, init: RequestInit) => Promise<Response> {
  return async () => response();
}

const target: StatusTarget = { id: "deepseek", name: "DeepSeek V4.1 Flash", modelId: "deepseek/deepseek-v4.1-flash-1017", fast: false, provider: "luminal" };

function config(vars: Record<string, string> = {}) {
  return readFreeConfig({ TOKEN_SIGNING_KEY: "test-signing-key-test-signing-key-0123456789", GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", STATUS_PROBE_KEY: "dlp_test", ...vars });
}

describe("status probe classification", () => {
  it("reads a 200 with content as ok", async () => {
    const result = await probeTarget(fakeFetch(() => Response.json({ choices: [{ message: { content: "ok" } }] })) as never, config(), target, () => NOW);
    assert.deepEqual(result, { ok: true, error: null });
  });

  it("reads empty or whitespace content as empty", async () => {
    for (const content of ["", "   ", "..."]) {
      const result = await probeTarget(fakeFetch(() => Response.json({ choices: [{ message: { content } }] })) as never, config(), target, () => NOW);
      assert.deepEqual(result, { ok: false, error: "empty" }, JSON.stringify(content));
    }
  });

  it("reads a body that isn't JSON as bad_json", async () => {
    const result = await probeTarget(fakeFetch(() => new Response("<html>", { status: 200 })) as never, config(), target, () => NOW);
    assert.deepEqual(result, { ok: false, error: "bad_json" });
  });

  it("reads a non-2xx as http_<status>", async () => {
    const result = await probeTarget(fakeFetch(() => new Response("nope", { status: 500 })) as never, config(), target, () => NOW);
    assert.deepEqual(result, { ok: false, error: "http_500" });
  });

  it("reads a fetch that throws as unreachable", async () => {
    const result = await probeTarget(fakeFetch(() => {
      throw new TypeError("fetch failed");
    }) as never, config(), target, () => NOW);
    assert.deepEqual(result, { ok: false, error: "unreachable" });
  });

  it("classifies a timeout without waiting on the timer", () => {
    assert.equal(probeFailure(new Error("aborted"), true), "timeout");
    assert.equal(probeFailure(Object.assign(new Error("aborted"), { name: "AbortError" }), false), "timeout");
    assert.equal(probeFailure(new TypeError("fetch failed"), false), "unreachable");
    assert.equal(probeFailure("anything", false), "unreachable");
  });

  it("splits status from content in classifyContent", () => {
    assert.deepEqual(classifyContent(503, "{}"), { ok: false, error: "http_503" });
    assert.deepEqual(classifyContent(200, undefined), { ok: false, error: "bad_json" });
    assert.deepEqual(classifyContent(200, "not json"), { ok: false, error: "bad_json" });
    assert.deepEqual(classifyContent(200, JSON.stringify({ choices: [] })), { ok: false, error: "empty" });
    assert.deepEqual(classifyContent(200, JSON.stringify({ choices: [{ message: { content: "ok" } }] })), { ok: true, error: null });
  });

  it("counts an all-target 401/402/403/429 minute as the probe being unavailable", () => {
    for (const code of ["http_401", "http_402", "http_403", "http_429"]) {
      assert.equal(probeUnavailable([{ ok: false, error: code }, { ok: false, error: code }]), true, code);
    }
    assert.equal(probeUnavailable([{ ok: false, error: "http_402" }, { ok: false, error: "http_503" }]), false, "one outage is an outage");
    assert.equal(probeUnavailable([{ ok: false, error: "http_402" }, { ok: true, error: null }]), false, "one target working is not a key problem");
    assert.equal(probeUnavailable([]), false);
  });
});

describe("status targets", () => {
  it("lists DeepSeek and Ultra Fast when Luminal and Fireworks have keys", () => {
    const targets = statusTargets(config({ LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: "fw-test" }));
    assert.deepEqual(targets.map((entry) => entry.id), ["deepseek", "fast-deepseek"]);
    assert.equal(targets[0]!.provider, "luminal");
    assert.equal(targets[1]!.provider, "fireworks");
    assert.equal(targets[1]!.fast, true);
  });

  it("skips a target whose provider has no key", () => {
    assert.deepEqual(statusTargets(config()), []);
  });
});

describe("status cron", () => {
  it("writes a minute, an hour and a day, and counts a minute once", async () => {
    const service = await statusService();
    await scheduled(service, NOW);
    // The harness's own OPENROUTER_API_KEY makes Hy4 Flash a target too: one probe per target.
    const targets = statusTargets(readFreeConfig(service.env));
    assert.deepEqual(targets.map((entry) => entry.id), ["deepseek", "hy4"]);
    assert.equal(service.calls.statusProbes.length, targets.length);
    assert.equal(service.calls.statusProbes[0]!.body.model, "deepseek/deepseek-v4.1-flash-1017");
    assert.equal(service.calls.statusProbes[0]!.headers.authorization, "Bearer dlp_test");
    const atMinute = Math.floor(NOW / MINUTE);
    assert.deepEqual(rows(service, "SELECT at_minute, target_id, ok FROM status_minute ORDER BY target_id"), [
      { at_minute: atMinute, target_id: "deepseek", ok: 1 },
      { at_minute: atMinute, target_id: "hy4", ok: 1 },
    ]);
    assert.deepEqual(rows(service, "SELECT day, hour, target_id, probes, ok FROM status_hour ORDER BY target_id"), [
      { day: dayOf(NOW), hour: hourOf(NOW), target_id: "deepseek", probes: 1, ok: 1 },
      { day: dayOf(NOW), hour: hourOf(NOW), target_id: "hy4", probes: 1, ok: 1 },
    ]);
    assert.deepEqual(rows(service, "SELECT day, target_id, probes, ok FROM status_day ORDER BY target_id"), [
      { day: dayOf(NOW), target_id: "deepseek", probes: 1, ok: 1 },
      { day: dayOf(NOW), target_id: "hy4", probes: 1, ok: 1 },
    ]);
    // A second run in the same minute counts nothing twice.
    await scheduled(service, NOW + 1000);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_hour ORDER BY target_id"), [
      { probes: 1, ok: 1 },
      { probes: 1, ok: 1 },
    ]);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_day ORDER BY target_id"), [
      { probes: 1, ok: 1 },
      { probes: 1, ok: 1 },
    ]);
    // The next minute counts.
    await scheduled(service, NOW + MINUTE);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_hour ORDER BY target_id"), [
      { probes: 2, ok: 2 },
      { probes: 2, ok: 2 },
    ]);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_day ORDER BY target_id"), [
      { probes: 2, ok: 2 },
      { probes: 2, ok: 2 },
    ]);
  });

  it("does nothing without a key", async () => {
    const service = await createService({ STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test" });
    await scheduled(service, NOW);
    assert.equal(service.calls.statusProbes.length, 0);
    assert.equal(service.namespaces.STATUS!.instances.size, 0);
  });

  it("prunes days older than 90 and keeps the rest", async () => {
    const service = await statusService();
    await scheduled(service, NOW);
    const db = statusDb(service);
    const old = dayOf(NOW) - 95;
    const kept = dayOf(NOW) - 89;
    const boundary = dayOf(NOW) - 90;
    db.prepare("INSERT INTO status_day (day, target_id, probes, ok) VALUES (?, ?, 1, 1)").all(old, "deepseek");
    db.prepare("INSERT INTO status_day (day, target_id, probes, ok) VALUES (?, ?, 1, 1)").all(kept, "deepseek");
    db.prepare("INSERT INTO status_day (day, target_id, probes, ok) VALUES (?, ?, 1, 1)").all(boundary, "deepseek");
    await scheduled(service, NOW + MINUTE);
    const days = rows<{ day: number }>(service, "SELECT DISTINCT day FROM status_day ORDER BY day");
    assert.ok(!days.some((row) => row.day === old), "the 95-day row is gone");
    assert.ok(days.some((row) => row.day === kept), "the 89-day row stays");
    assert.ok(!days.some((row) => row.day === boundary), "the 90th day back is gone: today and the 89 before it");
    assert.equal(STATUS_DAY_KEEP, 90);
    assert.equal(STATUS_MINUTE_KEEP_MINUTES, 7 * 1440);
    // The minute table keeps today's minute and the 7 days before it.
    const staleMinute = Math.floor(NOW / MINUTE) - STATUS_MINUTE_KEEP_MINUTES;
    db.prepare("INSERT INTO status_minute (at_minute, target_id, ok, error) VALUES (?, ?, 1, NULL)").all(staleMinute, "deepseek");
    await scheduled(service, NOW + 2 * MINUTE);
    assert.deepEqual(rows(service, "SELECT at_minute FROM status_minute WHERE at_minute < ?", Math.floor(NOW / MINUTE)), [], "the 7-day-old minute is pruned");
  });

  it("skips the minute, writing nothing, when every target is refused for the probe's key or allowance", async () => {
    const service = await statusService();
    for (const status of [401, 402, 403, 429]) {
      service.setStatusProbe(() => new Response("no", { status }));
      await scheduled(service, NOW + status * MINUTE);
    }
    assert.equal(service.calls.statusProbes.length, 4 * statusTargets(readFreeConfig(service.env)).length, "every target was still asked");
    assert.equal(service.namespaces.STATUS!.instances.size, 0, "the StatusObject was never written to");
    assert.deepEqual(rows(service, "SELECT at_minute, target_id FROM status_minute"), []);
    assert.deepEqual(rows(service, "SELECT day, target_id FROM status_hour"), []);
    assert.deepEqual(rows(service, "SELECT day, target_id FROM status_day"), []);
    // The next minute's answer is recorded again: the skip wrote nothing.
    service.setStatusProbe(() => Response.json({ choices: [{ message: { content: "ok" } }] }));
    await scheduled(service, NOW + 10 * MINUTE);
    assert.equal(rows(service, "SELECT target_id FROM status_minute").length, statusTargets(readFreeConfig(service.env)).length);
  });

  it("still records an outage when every target fails for another reason", async () => {
    const service = await statusService();
    service.setStatusProbe(() => new Response("down", { status: 503 }));
    await scheduled(service, NOW);
    const mins = rows<{ ok: number; error: string }>(service, "SELECT ok, error FROM status_minute");
    assert.equal(mins.length, statusTargets(readFreeConfig(service.env)).length);
    assert.ok(mins.every((row) => row.ok === 0 && row.error === "http_503"));
    // A mixed minute (one 402, one 503) is an outage: something but the key is wrong.
    service.setStatusProbe((body) => new Response("no", { status: body.model === "tencent/hy4-flash" ? 402 : 503 }));
    await scheduled(service, NOW + MINUTE);
    assert.equal(rows(service, "SELECT error FROM status_minute WHERE at_minute = ?", Math.floor((NOW + MINUTE) / MINUTE)).length, 2);
  });
});

describe("GET /admin/status/uptime", () => {
  it("needs an admin token", async () => {
    const service = await statusService();
    assert.equal((await service.request("GET", "/admin/status/uptime")).status, 401);
  });

  it("shows each target's hourly probes and ok count", async () => {
    const service = await statusService();
    await scheduled(service, NOW);
    service.setStatusProbe(() => new Response("nope", { status: 500 }));
    await scheduled(service, NOW + MINUTE);
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const response = await service.request("GET", "/admin/status/uptime", { token });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as { days: Array<{ day: number; hours: Record<string, Array<{ hour: number; probes: number; ok: number }>> }>; targets: Array<{ id: string; probes: number; ok: number }> };
    // Both targets are probed each minute; the second minute's 500 fails both. Per target, not summed.
    const day = body.days.find((entry) => entry.day === dayOf(NOW))!;
    assert.deepEqual(Object.keys(day.hours).sort(), ["deepseek", "hy4"]);
    assert.deepEqual(day.hours.deepseek!.find((entry) => entry.hour === hourOf(NOW)), { hour: hourOf(NOW), probes: 2, ok: 1 });
    assert.deepEqual(day.hours.hy4!.find((entry) => entry.hour === hourOf(NOW)), { hour: hourOf(NOW), probes: 2, ok: 1 });
    assert.deepEqual(body.targets.find((entry) => entry.id === "deepseek"), { id: "deepseek", name: "DeepSeek V4.1 Flash", probes: 2, ok: 1, fast: false, modelId: "deepseek/deepseek-v4.1-flash-1017", provider: "luminal" });
  });

  it("lists Ultra Fast when a Fast plan provider is configured", async () => {
    const service = await statusService({ FIREWORKS_API_KEY: "fw-test" });
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const response = await service.request("GET", "/v1/admin/status/uptime", { token });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { targets: Array<{ id: string; provider: string; fast: boolean }> };
    const ids = body.targets.map((entry) => entry.id);
    assert.ok(ids.includes("deepseek"));
    assert.ok(ids.includes("fast-deepseek"));
    assert.equal(body.targets.find((entry) => entry.id === "fast-deepseek")!.provider, "fireworks");
    assert.equal(body.targets.find((entry) => entry.id === "fast-deepseek")!.fast, true);
  });

  it("keeps the JSON shape stable", async () => {
    const service = await statusService();
    await scheduled(service, NOW);
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const body = (await (await service.request("GET", "/admin/status/uptime?days=7", { token })).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["days", "fromDay", "now", "targets", "toDay"]);
    assert.equal(body.now, NOW);
    assert.equal(body.toDay, dayOf(NOW));
    assert.equal(body.fromDay, dayOf(NOW) - 6);
    for (const entry of body.targets as Array<Record<string, unknown>>) {
      assert.deepEqual(Object.keys(entry).sort(), ["fast", "id", "modelId", "name", "ok", "probes", "provider"]);
    }
  });

  it("refuses days outside 1 to 90", async () => {
    const service = await statusService();
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    assert.equal((await service.request("GET", "/admin/status/uptime?days=0", { token })).status, 400);
    assert.equal((await service.request("GET", "/admin/status/uptime?days=91", { token })).status, 400);
  });
});

describe("uptimeJson", () => {
  it("lists a configured target with no probes yet, and a report target the config dropped", () => {
    const view = uptimeJson({ now: NOW, fromDay: dayOf(NOW) - 89, toDay: dayOf(NOW), days: [], targets: [{ id: "gone", probes: 3, ok: 2 }] }, config({ LUMINAL_API_KEY: "lum-test" }));
    assert.deepEqual(view.targets[0], { id: "deepseek", name: "DeepSeek V4.1 Flash", probes: 0, ok: 0, fast: false, modelId: "deepseek/deepseek-v4.1-flash-1017", provider: "luminal" });
    assert.deepEqual(view.targets[1], { id: "gone", name: "gone", probes: 3, ok: 2, fast: false, modelId: "", provider: "" });
    assert.equal(DAY, 86_400_000);
  });
});
