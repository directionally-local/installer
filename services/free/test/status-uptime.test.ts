import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, NOW, createInvite, createService, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, ULTRAFAST_MODEL } from "../src/models.js";
import type { StatusTarget } from "../src/status-probe.js";
import { adminCookie } from "./admin-web.js";

// After the harness: these load cloudflare:workers, which the harness resolves.
const { STATUS_CRON, STATUS_PROBE_MAX_TOKENS, classifyContent, probeFailure, probeTarget, probeUnavailable, publicUptimeJson, servingProviders, statusTargets, uptimeJson } = await import("../src/status-probe.js");

const { STATUS_DAY_KEEP, STATUS_MINUTE_KEEP_MINUTES, dayOf, hourOf, slotOf, STATUS_SLOT_MS } = await import("../src/status-object.js");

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

const target: StatusTarget = { id: "deepseek", name: "DeepSeek V4.1 Flash 1214", modelId: "deepseek/deepseek-v4.1-flash-1214", fast: false, providers: ["luminal"] };

function config(vars: Record<string, string> = {}) {
  return readFreeConfig({ TOKEN_SIGNING_KEY: "test-signing-key-test-signing-key-0123456789", GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", STATUS_PROBE_KEY: "dlp_test", ...vars });
}

describe("status probe classification", () => {
  it("reads a 200 with content as ok", async () => {
    const result = await probeTarget(fakeFetch(() => Response.json({ choices: [{ message: { content: "ok" } }] })) as never, config(), target, "luminal", () => NOW);
    assert.deepEqual(result, { ok: true, error: null });
  });

  it("reads empty or whitespace content as empty", async () => {
    for (const content of ["", "   ", "..."]) {
      const result = await probeTarget(fakeFetch(() => Response.json({ choices: [{ message: { content } }] })) as never, config(), target, "luminal", () => NOW);
      assert.deepEqual(result, { ok: false, error: "empty" }, JSON.stringify(content));
    }
  });

  it("reads a body that isn't JSON as bad_json", async () => {
    const result = await probeTarget(fakeFetch(() => new Response("<html>", { status: 200 })) as never, config(), target, "luminal", () => NOW);
    assert.deepEqual(result, { ok: false, error: "bad_json" });
  });

  it("reads a non-2xx as http_<status>", async () => {
    const result = await probeTarget(fakeFetch(() => new Response("nope", { status: 500 })) as never, config(), target, "luminal", () => NOW);
    assert.deepEqual(result, { ok: false, error: "http_500" });
  });

  it("reads a fetch that throws as unreachable", async () => {
    const result = await probeTarget(fakeFetch(() => {
      throw new TypeError("fetch failed");
    }) as never, config(), target, "luminal", () => NOW);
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
    assert.deepEqual(targets.map((entry) => entry.id), ["deepseek", "fast-deepseek", "hy4"]);
    // Fireworks is allowlistedOnly (Fast plans only): never a standard person's DeepSeek route.
    assert.equal(targets[0]!.providers[0], "luminal");
    assert.equal(targets[1]!.modelId, ULTRAFAST_MODEL);
    assert.deepEqual(targets[1]!.providers, ["fireworks"]);
    assert.equal(targets[1]!.fast, true);
    // ENG-604: with no DeepInfra key, Hy4's Fireworks backup is the route people get.
    assert.deepEqual(targets[2]!.providers, ["fireworks"]);
  });

  it("skips a target whose provider has no key", () => {
    assert.deepEqual(statusTargets(config()), []);
  });

  it("leaves Ultra Fast out when Fireworks has no key, is paused or is out of credit (ENG-766)", () => {
    const base = { LUMINAL_API_KEY: "lum-test" };
    assert.equal(statusTargets(config(base)).some((entry) => entry.id === "fast-deepseek"), false);
    assert.equal(statusTargets(config({ ...base, FIREWORKS_API_KEY: "fw-test", FIREWORKS_STATUS: "paused" })).some((entry) => entry.id === "fast-deepseek"), false);
    assert.equal(statusTargets(config({ ...base, FIREWORKS_API_KEY: "fw-test", FIREWORKS_CREDIT_USD: "0" })).some((entry) => entry.id === "fast-deepseek"), false);
    const ok = statusTargets(config({ ...base, FIREWORKS_API_KEY: "fw-test" })).find((entry) => entry.id === "fast-deepseek")!;
    assert.equal(ok.modelId, ULTRAFAST_MODEL);
    assert.deepEqual(ok.providers, ["fireworks"]);
  });

  it("counts an upstream as recently ok only for the model it served (ENG-385)", () => {
    const cfg = config({ LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "or-test", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: "deepseek/deepseek-v4.1-flash-1214", OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" });
    const deepseek = modelById("deepseek/deepseek-v4.1-flash-1214")!;
    const spend = { usedUsd: {}, weekUsd: {} };
    // A success on Kimi doesn't prove DeepSeek: its 100% share still routes as a 10% canary, so
    // Luminal remains the first route.
    assert.equal(servingProviders(cfg, deepseek, spend, [], [{ upstream: "openrelay", model: "moonshotai/kimi-k3.1-pro" }])[0], "luminal");
    // Its own success does: Open Relay is first for everyone again, as the share says.
    assert.equal(servingProviders(cfg, deepseek, spend, [], [{ upstream: "openrelay", model: deepseek.id }])[0], "openrelay");
  });

  it("probes Hy4.1 Flash on DeepInfra's wire id when DeepInfra serves it", async () => {
    // statusService keys Luminal, so DeepSeek is a target too. DeepInfra starts paused
    // (REGISTRY_DEFAULTS), so a key alone isn't enough: it is switched on.
    const service = await statusService({ DEEPINFRA_API_KEY: "di-test", DEEPINFRA_STATUS: "on" });
    await scheduled(service, NOW);
    const hy4 = statusTargets(readFreeConfig(service.env)).find((entry) => entry.id === "hy4")!;
    assert.equal(hy4.providers[0], "deepinfra", "its own provider, not OpenRouter");
    const hy4Call = service.calls.statusProbes[service.calls.statusProbes.length - 1]!;
    // The service takes its own model id and routes it to its upstream (DeepInfra's is
    // "tencent/Hy4.1-flash"): the probe names the id a person sends, and the service picks the wire id.
    assert.equal(hy4Call.body.model, "tencent/hy4.1-flash", "the probe names the model's own id");
    assert.equal(hy4Call.headers.authorization, "Bearer dlp_test");
    // It is probed every minute, and recorded under its own id.
    await scheduled(service, NOW + MINUTE);
    assert.equal(service.calls.statusProbes.filter((call) => call.body.model === "tencent/hy4.1-flash").length, 2);
    assert.ok(rows<{ target_id: string }>(service, "SELECT target_id FROM status_minute WHERE at_minute = ?", slotOf(NOW + MINUTE)).some((row) => row.target_id === "hy4"));
  });

  it("leaves Hy4.1 Flash out when DeepInfra is paused and no other upstream has a key", () => {
    // DEEPINFRA_API_KEY set, DeepInfra at its default (paused), and no Fireworks key: Hy4 has no
    // upstream left, so no hy4 row rather than a failed probe.
    assert.equal(statusTargets(config({ DEEPINFRA_API_KEY: "di-test" })).some((entry) => entry.id === "hy4"), false);
  });

  it("probes Hy4.1 Flash's Fireworks backup, and leaves it out when Fireworks can't serve (ENG-604)", () => {
    // DeepInfra on and keyed: Hy4's own provider first, then its backup.
    const both = statusTargets(config({ DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "on", FIREWORKS_API_KEY: "fw_test_secret" }));
    assert.deepEqual(both.find((entry) => entry.id === "hy4")!.providers, ["deepinfra", "fireworks"]);
    // DeepInfra paused: Fireworks is the route people get, so the row stays, on Fireworks alone.
    const backup = statusTargets(config({ DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "paused", FIREWORKS_API_KEY: "fw_test_secret" }));
    assert.deepEqual(backup.find((entry) => entry.id === "hy4")!.providers, ["fireworks"]);
    // Fireworks out of credit: no upstream left, so no row rather than a failed probe.
    const broke = statusTargets(config({ DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "paused", FIREWORKS_API_KEY: "fw_test_secret", FIREWORKS_CREDIT_USD: "0" }));
    assert.equal(broke.some((entry) => entry.id === "hy4"), false);
  });

  it("counts the tiered first-choice upstreams for Standard DeepSeek even with 0% shares (ENG-1182)", () => {
    // With tieredSpeedRouting on, Standard DeepSeek routes to the ready first-choice upstreams
    // picked live from speed; firstChoicePercent is 0 for them (prod after inferact paused).
    // The deepseek status row must still exist and probe them, or the prod smoke's fresh-probe
    // check fails (deepseek: latest probe is Nh old) and rolls back the deploy.
    const base = { OPENRELAY_API_KEY: "or-test", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: "deepseek/deepseek-v4.1-flash-1214", DEEPINFRA_API_KEY: "di-test", DEEPINFRA_STATUS: "on" };
    assert.equal(statusTargets(config(base)).some((entry) => entry.id === "deepseek"), false, "no luminal/percent: no deepseek row without tiered routing");
    const tiered = statusTargets(config({ ...base, TIERED_SPEED_ROUTING: "true" }));
    const deepseek = tiered.find((entry) => entry.id === "deepseek");
    assert.ok(deepseek, "the deepseek row is back under tiered routing");
    assert.ok(deepseek.providers.includes("deepinfra") && deepseek.providers.includes("openrelay"), "the ready tiered first-choice upstreams are probed");
    // A paused tiered upstream is not a route: never probed.
    const paused = statusTargets(config({ ...base, TIERED_SPEED_ROUTING: "true", DEEPINFRA_STATUS: "paused" }));
    assert.deepEqual(paused.find((entry) => entry.id === "deepseek")?.providers, ["openrelay"]);
  });

  it("never names a hidden upstream on the public view: counts only, no provider", () => {
    // The public view carries each target's id, name and counts, never a provider (PublicUptimeView):
    // with DeepInfra paused and Fireworks serving Hy4, the page still says "Hy4.1 Flash", not "fireworks".
    const view = publicUptimeJson({ now: NOW, fromDay: dayOf(NOW) - 89, toDay: dayOf(NOW), days: [], targets: [{ id: "hy4", probes: 3, ok: 3 }] }, config({ DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "paused", FIREWORKS_API_KEY: "fw_test_secret" }));
    assert.deepEqual(view.targets.find((entry) => entry.id === "hy4"), { id: "hy4", name: "Hy4.1 Flash", probes: 3, ok: 3 });
    assert.doesNotMatch(JSON.stringify(view), /fireworks/i);
  });

  it("names only what it probes: a model with no upstream is left out, never labeled as a paused one", () => {
    // A legacy OpenRouter key alone does not enable its registry uptime target: the registry
    // starts paused, so no model is probed until a registry route or Luminal is available.
    const bare = statusTargets(config({ OPENROUTER_API_KEY: "or-test" }));
    assert.deepEqual(bare, []);
    const enabled = statusTargets(config({ OPENROUTER_API_KEY: "sk_test_openrouter", OPENROUTER_STATUS: "on", OPENROUTER_CREDIT_USD: "100", OPENROUTER_WEEKLY_CREDIT_USD: "10" }));
    assert.deepEqual(enabled.map((entry) => [entry.id, entry.providers.join("+")]), [["deepseek", "openrouter"]]);
    // With Open Relay on and keyed, Kimi K3.1 is probed there (its own provider), and so is
    // GLM 5.3 Flash, whose backup it is (ENG-604).
    const cfg = config({ OPENROUTER_API_KEY: "or-test", OPENRELAY_STATUS: "on", OPENRELAY_API_KEY: "or-test2" });
    assert.deepEqual(Object.fromEntries(statusTargets(cfg).map((entry) => [entry.id, entry.providers.join("+")])), { kimi: "openrelay", glm: "openrelay" });
    // A paused Open Relay key enables no targets either; the legacy OpenRouter key still
    // does not bypass its paused registry.
    const relayOff = statusTargets(config({ OPENROUTER_API_KEY: "or-test", OPENRELAY_API_KEY: "or-test2" }));
    assert.deepEqual(relayOff, []);
    // Fireworks is Fast plans only for DeepSeek: it never becomes a standard DeepSeek probe, only
    // Ultra Fast; as Hy4's backup it is a route everyone gets (ENG-604).
    const fast = statusTargets(config({ LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: "fw-test" }));
    assert.deepEqual(fast.map((entry) => [entry.id, entry.providers.join("+")]), [["deepseek", "luminal"], ["fast-deepseek", "fireworks"], ["hy4", "fireworks"]]);
  });
});

describe("status cron", () => {
  it("writes a minute, an hour and a day, and counts a minute once", async () => {
    const service = await statusService();
    await scheduled(service, NOW);
    // statusService keys Luminal, so DeepSeek (its own route) is the one target.
    const targets = statusTargets(readFreeConfig(service.env));
    assert.deepEqual(targets.map((entry) => [entry.id, entry.providers.join("+")]), [["deepseek", "luminal"]]);
    assert.equal(service.calls.statusProbes.length, targets.length);
    assert.equal(service.calls.statusProbes[0]!.body.model, "deepseek/deepseek-v4.1-flash-1214", "the wire id on OpenRouter, its model id unchanged");
    assert.equal(service.calls.statusProbes[0]!.body.max_tokens, STATUS_PROBE_MAX_TOKENS);
    assert.equal(STATUS_PROBE_MAX_TOKENS, 256);
    assert.equal(service.calls.statusProbes[0]!.headers.authorization, "Bearer dlp_test");
    const atMinute = slotOf(NOW);
    assert.deepEqual(rows(service, "SELECT at_minute, target_id, ok FROM status_minute ORDER BY target_id"), [{ at_minute: atMinute, target_id: "deepseek", ok: 1 }]);
    assert.deepEqual(rows(service, "SELECT day, hour, target_id, probes, ok FROM status_hour ORDER BY target_id"), [{ day: dayOf(NOW), hour: hourOf(NOW), target_id: "deepseek", probes: 1, ok: 1 }]);
    assert.deepEqual(rows(service, "SELECT day, target_id, probes, ok FROM status_day ORDER BY target_id"), [{ day: dayOf(NOW), target_id: "deepseek", probes: 1, ok: 1 }]);
    // A second run in the same 5-minute slot counts nothing twice (the cron runs every 5 minutes).
    await scheduled(service, NOW + 1000);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_hour ORDER BY target_id"), [{ probes: 1, ok: 1 }]);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_day ORDER BY target_id"), [{ probes: 1, ok: 1 }]);
    // The next slot counts.
    await scheduled(service, NOW + STATUS_SLOT_MS);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_hour ORDER BY target_id"), [{ probes: 2, ok: 2 }]);
    assert.deepEqual(rows(service, "SELECT probes, ok FROM status_day ORDER BY target_id"), [{ probes: 2, ok: 2 }]);
  });

  it("probes Ultra Fast directly on Fireworks with the service's key (ENG-766)", async () => {
    const service = await statusService({ FIREWORKS_API_KEY: "fw-test" });
    await scheduled(service, NOW);
    const fast = statusTargets(readFreeConfig(service.env)).find((entry) => entry.id === "fast-deepseek")!;
    assert.equal(fast.modelId, ULTRAFAST_MODEL);
    assert.deepEqual(fast.providers, ["fireworks"]);
    assert.equal(service.calls.fireworks.length, 1);
    const call = service.calls.fireworks[0]!;
    assert.equal(call.body.model, "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast");
    assert.equal(call.body.max_tokens, STATUS_PROBE_MAX_TOKENS);
    assert.equal(call.headers.authorization, "Bearer fw-test");
    // The public origin is not called for Ultra Fast: the probe's key has no Fast plan.
    assert.equal(service.calls.statusProbes.some((probe) => probe.body.model === ULTRAFAST_MODEL), false);
    assert.deepEqual(rows(service, "SELECT target_id, ok FROM status_minute WHERE at_minute = ? AND target_id = ?", slotOf(NOW), "fast-deepseek"), [{ target_id: "fast-deepseek", ok: 1 }]);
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
    const staleMinute = slotOf(NOW) - STATUS_MINUTE_KEEP_MINUTES;
    db.prepare("INSERT INTO status_minute (at_minute, target_id, ok, error) VALUES (?, ?, 1, NULL)").all(staleMinute, "deepseek");
    await scheduled(service, NOW + 2 * MINUTE);
    assert.deepEqual(rows(service, "SELECT at_minute FROM status_minute WHERE at_minute < ?", slotOf(NOW)), [], "the 7-day-old minute is pruned");
  });

  it("records a refused probe as a failed minute and alarms the owners once a day", async () => {
    // A revoked probe key is not a provider outage: the page must show failed minutes, never silence
    // that reads like health (ENG-386), and the owners get one email a day, not one per 5 minutes.
    const service = await createService({ STATUS_PROBE_KEY: "dlp_test", STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test", ALERT_EMAIL_TO: "owner@example.com", ALERT_EMAIL_FROM: "noreply@dl.new" }, { email: true });
    for (const status of [401, 402, 403, 429]) {
      service.setStatusProbe(() => new Response("no", { status }));
      await scheduled(service, NOW + status * MINUTE);
    }
    assert.equal(service.calls.statusProbes.length, 4 * statusTargets(readFreeConfig(service.env)).length, "every target was still asked");
    const mins = rows<{ ok: number }>(service, "SELECT ok FROM status_minute");
    // 401 and 403 land in their own slots; 402 and 429 land in a slot NOW already wrote, so no new row.
    assert.equal(mins.length, 2 * statusTargets(readFreeConfig(service.env)).length, "the refused slots are written");
    assert.ok(mins.every((row) => row.ok === 0), "and none of them counts as up");
    const alarms = service.calls.emails.filter((mail) => mail.raw.includes("cannot report"));
    assert.equal(alarms.length, 1, "one alarm for a day of refused probes");
    // The next slot's good answer is recorded as up.
    service.setStatusProbe(() => Response.json({ choices: [{ message: { content: "ok" } }] }));
    await scheduled(service, NOW + 10 * MINUTE);
    assert.ok(rows<{ ok: number }>(service, "SELECT ok FROM status_minute WHERE at_minute = ?", slotOf(NOW + 10 * MINUTE)).every((row) => row.ok === 1));
  });

  it("still records an outage when every target fails for another reason", async () => {
    const service = await statusService();
    service.setStatusProbe(() => new Response("down", { status: 503 }));
    await scheduled(service, NOW);
    const mins = rows<{ ok: number; error: string }>(service, "SELECT ok, error FROM status_minute");
    assert.equal(mins.length, statusTargets(readFreeConfig(service.env)).length);
    assert.ok(mins.every((row) => row.ok === 0 && row.error === "luminal:http_503"), "the error names the upstream and its code (status_minute only)");
    // A refused key is written as a failed minute too, named after the upstream, never as health.
    service.setStatusProbe(() => new Response("no", { status: 402 }));
    await scheduled(service, NOW + STATUS_SLOT_MS);
    assert.deepEqual(rows(service, "SELECT ok, error FROM status_minute WHERE at_minute = ?", slotOf(NOW + STATUS_SLOT_MS)), [{ ok: 0, error: "luminal:http_402" }]);
    // A second target (Kimi on Open Relay) failing with its own status in the same minute is
    // written too: Kimi is a dl Pro route here, so the page's rows never include it.
    const mixed = await createService({ STATUS_PROBE_KEY: "dlp_test", STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test", OPENRELAY_STATUS: "on", OPENRELAY_API_KEY: "or-test" });
    mixed.setStatusProbe((body) => new Response("no", { status: body.model === "moonshotai/kimi-k3.1-pro" ? 402 : 503 }));
    await scheduled(mixed, NOW);
    const wrote = rows<{ target_id: string; error: string }>(mixed, "SELECT target_id, error FROM status_minute ORDER BY target_id");
    assert.ok(wrote.some((row) => row.target_id === "deepseek" && row.error === "luminal:http_503"));
  });
});

describe("GET /admin/status/uptime", () => {
  it("needs an admin token", async () => {
    const service = await statusService();
    assert.equal((await service.request("GET", "/admin/status/uptime")).status, 401);
  });

  it("shows each target's hourly probes and ok count", async () => {
    const service = await createService({ STATUS_PROBE_KEY: "dlp_test", STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test", OPENROUTER_API_KEY: "", OPENRELAY_STATUS: "on", OPENRELAY_API_KEY: "or-test" });
    await scheduled(service, NOW);
    service.setStatusProbe(() => new Response("nope", { status: 500 }));
    await scheduled(service, NOW + STATUS_SLOT_MS);
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const response = await service.request("GET", "/admin/status/uptime", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as { days: Array<{ day: number; hours: Record<string, Array<{ hour: number; probes: number; ok: number }>> }>; targets: Array<{ id: string; probes: number; ok: number }> };
    // Three targets (Kimi and GLM 5.3 Flash on Open Relay), probed each slot; the second slot's
    // 500 fails all three. Per target, not summed: each carries its own probes and ok.
    assert.deepEqual(Object.keys(body.days[0]!.hours).sort(), ["deepseek", "glm", "kimi"]);
    const day = body.days.find((entry) => entry.day === dayOf(NOW))!;
    assert.deepEqual(day.hours.deepseek!.find((entry) => entry.hour === hourOf(NOW)), { hour: hourOf(NOW), probes: 2, ok: 1 });
    assert.deepEqual(day.hours.kimi!.find((entry) => entry.hour === hourOf(NOW)), { hour: hourOf(NOW), probes: 2, ok: 1 });
    assert.deepEqual(day.hours.glm!.find((entry) => entry.hour === hourOf(NOW)), { hour: hourOf(NOW), probes: 2, ok: 1 });
    assert.deepEqual(body.targets.find((entry) => entry.id === "deepseek"), { id: "deepseek", name: "DeepSeek V4.1 Flash 1214", probes: 2, ok: 1, fast: false, modelId: "deepseek/deepseek-v4.1-flash-1214", provider: "luminal", lastError: "luminal:http_500" });
  });

  it("lists Ultra Fast when a Fast plan provider is configured", async () => {
    const service = await statusService({ FIREWORKS_API_KEY: "fw-test" });
    const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const response = await service.request("GET", "/v1/admin/status/uptime", { headers: { cookie: await adminCookie(service) } });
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
    const body = (await (await service.request("GET", "/admin/status/uptime?days=7", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, unknown>;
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
    assert.equal((await service.request("GET", "/admin/status/uptime?days=0", { headers: { cookie: await adminCookie(service) } })).status, 400);
    assert.equal((await service.request("GET", "/admin/status/uptime?days=91", { headers: { cookie: await adminCookie(service) } })).status, 400);
  });
});

describe("POST /admin/status/void", () => {
  /** 2026-12-07 18:50 UTC: the window's start (the spec's example). */
  const VOID_FROM = Date.parse("2026-12-07T18:50:00.000Z");
  /** 2026-12-07 19:36 UTC: the window's end. */
  const VOID_TO = Date.parse("2026-12-07T19:36:00.000Z");
  /** 2026-12-07 17:55 UTC: before the window, the same day. */
  const BEFORE = Date.parse("2026-12-07T17:55:00.000Z");

  /** A service whose probes run, with an admin token and a non-admin one (admin.test.ts's setup). */
  async function voidService(): Promise<{ service: Service; admin: string; member: string }> {
    const service = await statusService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const admin = await adminCookie(service);
    const member = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
    return { service, admin, member };
  }

  /**
   * Probes at each moment (one slot each), so the rollups have rows across hours and days, then
   * signs in: seeding moves the clock to the window's day, and an access token lasts an hour.
   */
  async function seeded(moments: number[]): Promise<{ service: Service; admin: string; member: string }> {
    const service = await statusService();
    for (const at of moments) await scheduled(service, at);
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const admin = await adminCookie(service);
    const member = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
    return { service, admin, member };
  }

  /** Every row of the three rollups, for a before/after comparison. */
  function snapshot(service: Service) {
    return {
      minutes: rows(service, "SELECT at_minute, target_id, ok FROM status_minute ORDER BY at_minute, target_id"),
      hours: rows(service, "SELECT day, hour, target_id, probes, ok FROM status_hour ORDER BY day, hour, target_id"),
      days: rows(service, "SELECT day, target_id, probes, ok FROM status_day ORDER BY day, target_id"),
    };
  }

  /** POST /admin/status/void with the admin session cookie (or none). */
  const voidRequest = (service: Service, cookie: string | undefined, body: unknown) => service.request("POST", "/admin/status/void", { headers: cookie ? { cookie } : {}, body });

  it("needs the admin session, never a device token", async () => {
    const { service, admin, member } = await voidService();
    assert.equal((await voidRequest(service, undefined, { from: VOID_FROM, to: VOID_TO, reason: "test" })).status, 401);
    // A device-flow token is never an admin one, as a bearer or as the session cookie (ENG-410).
    assert.equal((await service.request("POST", "/admin/status/void", { token: member, body: { from: VOID_FROM, to: VOID_TO, reason: "test" } })).status, 401);
    assert.equal((await service.request("POST", "/admin/status/void", { headers: { cookie: `__Host-dl_admin=${member}` }, body: { from: VOID_FROM, to: VOID_TO, reason: "test" } })).status, 401);
    assert.equal((await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "test", dryRun: true })).status, 200);
  });

  it("drops the window's minutes, its hours and its day, and leaves the rest", async () => {
    // The day before, the same day before the window, inside the window (hours 18 and 19), and the
    // day after: every one its own slot.
    const dayBefore = VOID_FROM - DAY;
    const dayAfter = VOID_FROM + DAY;
    const { service, admin } = await seeded([dayBefore, BEFORE, VOID_FROM, VOID_FROM + 30 * MINUTE, VOID_TO, dayAfter]);
    const before = snapshot(service);
    assert.ok(before.minutes.length >= 6, "a minute per probe");
    assert.ok(before.hours.some((row) => (row as { hour: number }).hour === 18), "hour 18 has a row");
    assert.ok(before.hours.some((row) => (row as { hour: number }).hour === 19), "hour 19 has a row");

    const response = await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "upstream outage, not ours" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { from: number; to: number; reason: string; dryRun: boolean; deleted: { minutes: number; hours: number; days: number }; log: { key: string } | null };
    assert.deepEqual(body, { from: VOID_FROM, to: VOID_TO, reason: "upstream outage, not ours", dryRun: false, deleted: body.deleted, log: { key: "status_void" } });
    assert.ok(body.deleted.minutes > 0 && body.deleted.hours > 0 && body.deleted.days > 0, JSON.stringify(body.deleted));

    const after = snapshot(service);
    // The window's slots are gone, inclusive on both ends.
    const slots = after.minutes.map((row) => (row as { at_minute: number }).at_minute);
    for (const at of [VOID_FROM, VOID_FROM + 30 * MINUTE, VOID_TO]) assert.ok(!slots.includes(slotOf(at)), new Date(at).toISOString());
    // Every hour bucket the window touches is gone, for every target (the voided day's hours 18
    // and 19; the day before and after keep their own hour 18).
    const voidedDayHours = after.hours.filter((row) => (row as { day: number }).day === dayOf(VOID_FROM)).map((row) => (row as { hour: number }).hour);
    assert.ok(!voidedDayHours.includes(18) && !voidedDayHours.includes(19), "hours 18 and 19 are gone");
    // The day row is gone.
    assert.ok(!after.days.some((row) => (row as { day: number }).day === dayOf(VOID_FROM)), "the day is gone");
    // Outside the window: untouched in all three tables.
    assert.ok(slots.includes(slotOf(BEFORE)), "17:55 the same day stays");
    assert.ok(slots.includes(slotOf(dayBefore)) && slots.includes(slotOf(dayAfter)), "the day before and after stay");
    assert.ok(after.hours.some((row) => (row as { day: number; hour: number }).day === dayOf(BEFORE) && (row as { hour: number }).hour === hourOf(BEFORE)), "17:55's hour stays");
    assert.ok(after.days.some((row) => (row as { day: number }).day === dayOf(dayBefore)), "the day before stays");
    assert.ok(after.days.some((row) => (row as { day: number }).day === dayOf(dayAfter)), "the day after stays");
    // Re-running it deletes nothing: the void is idempotent.
    const again = (await (await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "again" })).json()) as { deleted: { minutes: number; hours: number; days: number } };
    assert.deepEqual(again.deleted, { minutes: 0, hours: 0, days: 0 });
  });

  it("no longer reports the voided hours on GET /admin/status/uptime", async () => {
    const { service, admin } = await seeded([BEFORE, VOID_FROM, VOID_FROM + 30 * MINUTE, VOID_TO]);
    const read = async () => (await (await service.request("GET", "/admin/status/uptime", { headers: { cookie: admin } })).json()) as { days: Array<{ day: number; hours: Record<string, Array<{ hour: number; probes: number; ok: number }>> }>; targets: Array<{ id: string; probes: number }> };
    const before = await read();
    const day = before.days.find((entry) => entry.day === dayOf(VOID_FROM))!;
    assert.ok(day.hours.deepseek!.some((entry) => entry.hour === 18) && day.hours.deepseek!.some((entry) => entry.hour === 19));
    assert.equal((await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "test" })).status, 200);
    const after = await read();
    // The report reads status_hour: the voided hours are gone for every target, and the day's only
    // remaining row is 17:55's hour (the day row itself went, whole-bucket by design).
    assert.ok(!after.days.some((entry) => Object.values(entry.hours).some((hours) => hours.some((hour) => hour.hour === 18 || hour.hour === 19))), "no target reports hours 18 or 19");
    const left = after.days.find((entry) => entry.day === dayOf(VOID_FROM))!;
    assert.deepEqual(left.hours.deepseek, [{ hour: hourOf(BEFORE), probes: 1, ok: 1 }], "only 17:55's hour is left");
    assert.equal(after.targets.find((entry) => entry.id === "deepseek")!.probes, 1, "the totals count only what is left");
  });

  it("a dry run deletes nothing and reports the same counts", async () => {
    const { service, admin } = await seeded([BEFORE, VOID_FROM, VOID_FROM + 30 * MINUTE, VOID_TO]);
    const before = snapshot(service);
    const dry = (await (await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "test", dryRun: true })).json()) as { dryRun: boolean; deleted: { minutes: number; hours: number; days: number }; log: unknown };
    assert.equal(dry.dryRun, true);
    assert.equal(dry.log, null, "a dry run logs nothing");
    assert.deepEqual(snapshot(service), before, "nothing was deleted");
    const real = (await (await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "test" })).json()) as { deleted: { minutes: number; hours: number; days: number } };
    assert.deepEqual(real.deleted, dry.deleted, "the dry run counted what the real run deleted");
  });

  it("logs the real void in config_log, and a dry run leaves no row", async () => {
    const { service, admin } = await seeded([VOID_FROM, VOID_FROM + 30 * MINUTE]);
    const log = async () => (await service.directory().configLog(10)) as Array<{ key: string; newValue: unknown }>;
    await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "dry", dryRun: true });
    assert.equal((await log()).filter((row) => row.key === "status_void").length, 0, "a dry run logs nothing");
    const real = (await (await voidRequest(service, admin, { from: VOID_FROM, to: VOID_TO, reason: "upstream outage" })).json()) as { deleted: { minutes: number; hours: number; days: number } };
    const entries = (await log()).filter((row) => row.key === "status_void");
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0]!.newValue, { from: VOID_FROM, to: VOID_TO, reason: "upstream outage", result: real.deleted });
    // And it shows on GET /admin/config's log.
    const view = (await (await service.request("GET", "/admin/config", { headers: { cookie: admin } })).json()) as { log: Array<{ key: string; changedByLogin: string }> };
    assert.equal(view.log.find((row) => row.key === "status_void")!.changedByLogin, "owner");
  });

  it("refuses a bad window or reason", async () => {
    const { service, admin } = await voidService();
    const cases: Array<[string, unknown]> = [
      ["from >= to", { from: VOID_TO, to: VOID_FROM, reason: "test" }],
      ["from == to", { from: VOID_FROM, to: VOID_FROM, reason: "test" }],
      ["over 7 days", { from: VOID_FROM, to: VOID_FROM + 7 * DAY + 1, reason: "test" }],
      ["empty reason", { from: VOID_FROM, to: VOID_TO, reason: "   " }],
      ["no reason", { from: VOID_FROM, to: VOID_TO }],
      ["non-integer from", { from: VOID_FROM + 0.5, to: VOID_TO, reason: "test" }],
      ["dryRun not a boolean", { from: VOID_FROM, to: VOID_TO, reason: "test", dryRun: "yes" }],
    ];
    for (const [label, body] of cases) {
      const response = await voidRequest(service, admin, body);
      assert.equal(response.status, 400, label);
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, "invalid_request", label);
    }
    // Exactly 7 days is allowed.
    assert.equal((await voidRequest(service, admin, { from: VOID_FROM, to: VOID_FROM + 7 * DAY, reason: "test", dryRun: true })).status, 200);
  });
});

describe("uptimeJson", () => {
  it("lists a configured target with no probes yet, and a report target the config dropped", () => {
    const view = uptimeJson({ now: NOW, fromDay: dayOf(NOW) - 89, toDay: dayOf(NOW), days: [], targets: [{ id: "gone", probes: 3, ok: 2 }] }, config({ LUMINAL_API_KEY: "lum-test" }));
    assert.deepEqual(view.targets[0], { id: "deepseek", name: "DeepSeek V4.1 Flash 1214", probes: 0, ok: 0, fast: false, modelId: "deepseek/deepseek-v4.1-flash-1214", provider: "luminal" });
    assert.deepEqual(view.targets[1], { id: "gone", name: "gone", probes: 3, ok: 2, fast: false, modelId: "", provider: "" });
    assert.equal(DAY, 86_400_000);
  });
});

describe("status cron reads the live routing (runtime-config.ts), not the env defaults", () => {
  /** A service with an admin token and the probes' key/origin; the registry providers are all at their defaults. */
  async function adminService(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
    const service = await createService({ STATUS_PROBE_KEY: "dlp_test", STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test", OPENROUTER_API_KEY: "", ...vars });
    const admin = await adminCookie(service);
    return { service, admin };
  }

  /** The targets the cron would probe, read the way it reads them: env config + the Directory's overrides and spend. */
  async function liveTargets(service: Service) {
    const { readFreeConfig } = await import("../src/config.js");
    const { applyOverrides } = await import("../src/runtime-config.js");
    const directory = (service.env as unknown as { DIRECTORY: { getByName(name: string): { gate(at: number): Promise<{ overrides: never; providerSpend: never; cooledDown?: string[] }> } } }).DIRECTORY.getByName("directory");
    const gate = await directory.gate(service.clock.now);
    return statusTargets(applyOverrides(readFreeConfig(service.env), gate.overrides), gate.providerSpend, gate.cooledDown ?? []);
  }

  it("probes DeepSeek, Kimi, Hy4.1 Flash and GLM 5.3 Flash once the Directory switches their providers on", async () => {
    const { service, admin } = await adminService({ OPENRELAY_API_KEY: "or-test", DEEPINFRA_API_KEY: "di-test" });
    // The env defaults alone would leave every one of them paused: the override is what turns them on.
    assert.deepEqual((await liveTargets(service)).map((entry) => entry.id), ["deepseek"]);
    const set = await service.request("POST", "/admin/config", {
      headers: { cookie: await adminCookie(service) },
      body: { "providerStatus.deepinfra": "on", "providerStatus.openrelay": "on", "providerModels.openrelay": ["moonshotai/kimi-k3.1-pro", "z-ai/glm-5.3-flash"] },
    });
    assert.equal(set.status, 200, await set.clone().text());
    const targets = await liveTargets(service);
    // DeepSeek is one row over every upstream it serves on: Open Relay (on, but at its default 0%
    // share: nobody's route) is left out, Luminal is the route everyone gets.
    assert.deepEqual(Object.fromEntries(targets.map((entry) => [entry.id, entry.providers.join("+")])), {
      deepseek: "luminal",
      // Kimi: Open Relay (own provider), then DeepInfra (its backup, on and listing it).
      kimi: "openrelay+deepinfra",
      // GLM 5.3 Flash's own provider, then its Open Relay backup (on, keyed, and listing it).
      glm: "deepinfra+openrelay",
      hy4: "deepinfra",
    });
    // And the cron writes a row per live target, not just DeepSeek.
    await scheduled(service, NOW);
    const ids = rows<{ target_id: string }>(service, "SELECT target_id FROM status_minute ORDER BY target_id").map((row) => row.target_id);
    assert.deepEqual(ids, ["deepseek", "glm", "hy4", "kimi"]);
  });

  it("fails the DeepSeek row when any upstream we serve it on fails, even if the other answers", async () => {
    // Luminal and Open Relay both serving DeepSeek (Open Relay on, its share live): Open Relay 500s
    // while Luminal 200s. The 7 Dec outage: the upstream most people hit, not the one we call first.
    const { service, admin } = await adminService({ OPENRELAY_API_KEY: "or-test" });
    const set = await service.request("POST", "/admin/config", {
      headers: { cookie: await adminCookie(service) },
      // ENG-385: 100% is above the canary cap, so it needs the explicit force.
      body: { "providerStatus.openrelay": "on", "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100, force: true },
    });
    assert.equal(set.status, 200, await set.clone().text());
    const deepseek = (await liveTargets(service)).find((entry) => entry.id === "deepseek")!;
    assert.deepEqual(deepseek.providers, ["openrelay", "luminal"], "both, Open Relay first (it serves everyone here)");
    // The cron calls statusProbes in targets x providers order: the first job is Open Relay (first
    // by the serving order), so it answers 500, and Luminal (the second) 200.
    let seen = 0;
    service.setStatusProbe(() => (seen++ === 0 ? new Response("no", { status: 500 }) : Response.json({ choices: [{ message: { content: "ok" } }] })));
    await scheduled(service, NOW);
    // DeepSeek's two upstreams, plus Kimi's and GLM 5.3 Flash's Open Relay routes.
    assert.equal(service.calls.statusProbes.length, 4, "DeepSeek's two upstreams and Kimi's and GLM's routes, in parallel");
    const row = rows<{ ok: number; error: string }>(service, "SELECT ok, error FROM status_minute WHERE target_id = 'deepseek'")[0]!;
    assert.equal(row.ok, 0, "one upstream failing fails the model's row, though Luminal answered");
    assert.equal(row.error, "openrelay:http_500", "the error names the failing upstream (the error column, never the page)");
  });

  it("writes nothing when every provider is paused and no legacy route is keyed", async () => {
    // No Luminal or OpenRouter key: with every registry provider at its default (paused), nothing serves.
    const { service } = await adminService({ LUMINAL_API_KEY: "" });
    assert.deepEqual(await liveTargets(service), []);
    await scheduled(service, NOW);
    assert.equal(service.calls.statusProbes.length, 0);
    assert.equal(service.namespaces.STATUS!.instances.size, 0, "no StatusObject was written");
  });

  it("never probes a model a provider's list leaves out (no model_not_allowed written as an outage)", async () => {
    const { service, admin } = await adminService({ OPENRELAY_API_KEY: "or-test" });
    // Open Relay on, but its list offers DeepSeek only: Kimi is not a route Open Relay gets.
    const set = await service.request("POST", "/admin/config", {
      headers: { cookie: await adminCookie(service) },
      body: { "providerStatus.openrelay": "on", "providerModels.openrelay": ["deepseek/deepseek-v4.1-flash-1214"] },
    });
    assert.equal(set.status, 200, await set.clone().text());
    const kimiOnly = Object.fromEntries((await liveTargets(service)).map((entry) => [entry.id, entry.providers.join("+")]));
    assert.equal(kimiOnly.kimi, undefined, "Open Relay on but listing DeepSeek only: Kimi isn't probed there (no 400)");
    assert.equal(kimiOnly.deepseek, "luminal");
    await scheduled(service, NOW);
    assert.deepEqual(rows<{ target_id: string }>(service, "SELECT target_id FROM status_minute ORDER BY target_id").map((row) => row.target_id), ["deepseek"]);
  });
});

describe("the probe cadence is one 5-minute slot", () => {
  it("writes once per slot: two runs in it, then the next slot writes again", async () => {
    const service = await statusService();
    await scheduled(service, NOW);
    await scheduled(service, NOW + 2 * MINUTE);
    assert.deepEqual(rows(service, "SELECT probes FROM status_hour"), [{ probes: 1 }]);
    assert.equal(rows<{ at_minute: number }>(service, "SELECT at_minute FROM status_minute")[0]!.at_minute, slotOf(NOW));
    await scheduled(service, NOW + STATUS_SLOT_MS);
    assert.deepEqual(rows(service, "SELECT probes FROM status_hour"), [{ probes: 2 }]);
    assert.deepEqual(rows<{ at_minute: number }>(service, "SELECT at_minute FROM status_minute ORDER BY at_minute"), [{ at_minute: slotOf(NOW) }, { at_minute: slotOf(NOW + STATUS_SLOT_MS) }]);
    assert.equal(STATUS_CRON, "2-59/5 * * * *");
  });

  it("is staggered off the 10-minute tick: no minute fires both the status probes and the speed probes (ENG-1180 step 2)", async () => {
    const { PROBE_CRON } = await import("../src/probes.js");
    const { DIGEST_CRON } = await import("../src/app.js");
    // Expand a cron minute field (a single value or a comma list of `*`, `*/n`, `a-b`, `a-b/n`).
    const minutes = (expr: string): number[] => {
      const field = expr.trim().split(/\s+/)[0]!;
      const out = new Set<number>();
      for (const part of field.split(",")) {
        const [range, stepRaw] = part.split("/");
        const step = stepRaw === undefined ? 1 : Number(stepRaw);
        let lo = 0;
        let hi = 59;
        if (range !== "*") {
          const [a, b] = range!.split("-");
          lo = Number(a);
          hi = b === undefined ? lo : Number(b);
        }
        for (let m = lo; m <= hi; m += step) out.add(m);
      }
      return [...out].sort((a, b) => a - b);
    };
    const status = minutes(STATUS_CRON);
    const probe = minutes(PROBE_CRON);
    const overlap = status.filter((m) => probe.includes(m));
    assert.deepEqual(overlap, [], "STATUS_CRON and PROBE_CRON never fire on the same minute");
    assert.equal(status.length, 12, "the status probes still run once in every 5-minute slot");
    assert.equal(probe.length, 6, "the speed probes still run every 10 minutes");
    const digest = minutes(DIGEST_CRON);
    assert.notEqual(digest[0], undefined);
    assert.ok(!probe.includes(digest[0]!), "the 01:00 digest never shares a minute with the 10-minute tick");
    assert.ok(!status.includes(digest[0]!), "the 01:00 digest never shares a minute with the status probes");
  });
});

describe("GET /v1/health/uptime: the site's read key", () => {
  const KEY = "srk_test_read_key_0123456789";
  async function readService(): Promise<Service> {
    return createService({ STATUS_PROBE_KEY: "dlp_test", STATUS_PROBE_ORIGIN: ORIGIN, LUMINAL_API_KEY: "lum-test", OPENROUTER_API_KEY: "", OPENRELAY_STATUS: "on", OPENRELAY_API_KEY: "or-test", STATUS_READ_KEY: KEY });
  }
  const read = (service: Service, path: string, init: { token?: string; headers?: Record<string, string> } = {}) =>
    service.request("GET", path, init);

  it("is 503 when the service has no read key", async () => {
    const service = await createService({ STATUS_PROBE_KEY: "dlp_test", LUMINAL_API_KEY: "lum-test" });
    const response = await read(service, "/v1/health/uptime", { headers: { authorization: "Bearer anything" } });
    assert.equal(response.status, 503);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "misconfigured");
  });

  it("is 401 with a wrong bearer, 200 with the right one (GET and HEAD)", async () => {
    const service = await readService();
    assert.equal((await read(service, "/v1/health/uptime", { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await read(service, "/v1/health/uptime")).status, 401);
    const response = await read(service, "/v1/health/uptime", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(((await response.json()) as Record<string, unknown>).days !== undefined, true);
    const head = await service.request("HEAD", "/v1/health/uptime", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });

  it("never names a provider: no provider, modelId or error keys anywhere in the payload", async () => {
    const service = await readService();
    await scheduled(service, NOW);
    service.setStatusProbe(() => new Response("no", { status: 500 }));
    await scheduled(service, NOW + STATUS_SLOT_MS);
    const body = await (await read(service, "/v1/health/uptime", { headers: { authorization: `Bearer ${KEY}` } })).json();
    const keys = new Set<string>();
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") for (const [key, next] of Object.entries(value)) { keys.add(key); walk(next); }
    };
    walk(body);
    for (const forbidden of ["provider", "modelId", "fast", "error"]) assert.equal(keys.has(forbidden), false, forbidden);
    // The keys are the shape; the target ids are values (as object keys under `hours`).
    assert.deepEqual([...keys].sort(), ["day", "days", "fromDay", "hour", "hours", "id", "name", "now", "ok", "probes", "targets", "toDay", "deepseek", "kimi", "glm"].sort());
    const text = JSON.stringify(body);
    for (const vendor of ["luminal", "deepinfra", "openrelay", "fireworks"]) assert.equal(text.includes(vendor), false, vendor);
  });

  it("refuses days outside 1 to 90 and defaults to 90", async () => {
    const service = await readService();
    for (const days of ["0", "91", "2.5"]) assert.equal((await read(service, `/v1/health/uptime?days=${days}`, { headers: { authorization: `Bearer ${KEY}` } })).status, 400, days);
    const body = (await (await read(service, "/v1/health/uptime", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { fromDay: number; toDay: number };
    assert.equal(body.toDay - body.fromDay, 89, "90 days including today");
  });

  // The site (dlnew-website worker.js statusData) calls
  // https://free.directionallylocal.com/v1/health/uptime?days=90 with Authorization: Bearer
  // $STATUS_READ_KEY. The path is pinned here, not read from the site's repo: this suite must not
  // depend on another checkout (CI has none, and that file may hold uncommitted work).
  it("serves the site's literal path and query: /v1/health/uptime?days=90", async () => {
    const service = await readService();
    assert.equal((await read(service, "/v1/health/uptime?days=90", { headers: { authorization: `Bearer ${KEY}` } })).status, 200);
    assert.equal((await read(service, "/v1/health/uptime?days=90")).status, 401);
  });

  it("headlines today's uptime only, keeping 90 days of history (probes began 7 Dec)", async () => {
    // A 90-day headline read ~68% across the unprobed history and looked like an outage (Sina, 8 Dec).
    const service = await readService();
    await scheduled(service, NOW - 3 * DAY);
    await scheduled(service, NOW);
    const body = (await (await read(service, "/v1/health/uptime?days=90", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { targets: Array<{ id: string; probes: number }>; days: unknown[] };
    const deepseek = body.targets.find((entry) => entry.id === "deepseek")!;
    // Each target is probed once per slot: today two slots at most, never three days worth.
    assert.ok(deepseek.probes >= 1, "today's probes are counted");
    assert.ok(deepseek.probes <= statusTargets(readFreeConfig(service.env)).length * 2, "and only today's");
    assert.ok(body.days.length >= 1, "the history is still served");
  });

  it("reads the first of a repeated days parameter, and ignores the rest", async () => {
    const service = await readService();
    const response = await read(service, "/v1/health/uptime?days=90&days=5", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { fromDay: number; toDay: number };
    assert.equal(body.toDay - body.fromDay, 89, "days=90 (the first value), not 5");
  });
});

