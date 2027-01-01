import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, adminSignIn, createService, MODEL, servedRecently, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

/**
 * A request whose caller hangs up before the upstream answers: on Workers the handler stops
 * there, so the reservation is never settled and the alarm sweeps it 30 minutes later. The
 * hang-up is modelled by an upstream that never answers (the handler never gets past it).
 */
describe("a reservation the request never settled", () => {
  it("is recorded on the provider that served it, not as OpenRouter cash, and charges the person nothing", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "luminal", LUMINAL_API_KEY: "lum-test" });
    const admin = await adminCookie(service);
    const person = await service.signIn({ id: 100, login: "alice" });
    service.setLuminal(() => new Promise<Response>(() => {})); // never answers: the caller hung up
    void service.request("POST", "/v1/chat/completions", {
      token: person.access_token,
      body: { model: "deepseek/deepseek-v4.1-flash-1214", stream: true, messages: [{ role: "user", content: "hello there" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    service.clock.now += 31 * 60_000;
    assert.equal(await service.account(100).sweep(service.clock.now), 1, "one reservation was left");

    const spend = (await (await service.request("GET", "/v1/admin/spend", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, unknown>;
    const people = (await (await service.request("GET", "/v1/admin/people", { headers: { cookie: await adminCookie(service) } })).json()) as {
      people: Array<{ githubId: number; allowance: { usedThisWeek: number; spentUsdThisWeek: number } }>;
    };
    const alice = people.people.find((p) => p.githubId === 100)!;
    // Before the fix: $0.033 of "OpenRouter cash" and 32,824 tokens charged for a two-word prompt.
    assert.equal(spend.spentUsd, 0, "nothing went to OpenRouter, so no cash");
    assert.ok((spend.creditUsedUsd as number) > 0, "the prompt counts against Luminal's credit, the provider that was serving it");
    assert.ok(alice);
    const deepseek = (await service.account(100).allowance(service.clock.now, { weeklyTokens: 50_000_000, weeklyUsd: undefined }, "deepseek")).pools.deepseek;
    assert.equal(deepseek.usedThisWeek, 0, "nothing reached the person, so nothing is charged");
  });

  it("records the stage, elapsed time and attempt timings reported before the sweep", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "luminal", LUMINAL_API_KEY: "lum-test" });
    await service.signIn({ id: 100, login: "alice" });
    const account = service.account(100);
    const start = service.clock.now;
    const reserved = await account.reserve({ pool: "deepseek", model: MODEL, promptEstimate: 100, requestedMaxTokens: 400, limits: { weeklyTokens: 50_000_000, weeklyUsd: 5 }, now: start });
    assert.equal(reserved.ok, true);
    const reservationId = reserved.reservationId as string;
    await account.noteProgress({ reservationId, stage: "upstream", at: start + 1000, attemptIndex: 1, attemptStartMs: start + 1000 });
    await account.noteProgress({ reservationId, stage: "headers", at: start + 4000, headersMs: start + 4000 });
    service.clock.now += 31 * 60_000;
    assert.equal(await account.sweep(service.clock.now), 1);
    const row = db(service)
      .prepare("SELECT status, latency_ms, disconnect_stage, disconnect_elapsed_ms, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms, charged_tokens FROM requests ORDER BY id DESC LIMIT 1")
      .get() as Record<string, unknown>;
    assert.equal(row.status, "abandoned");
    assert.equal(row.latency_ms, null);
    assert.equal(row.disconnect_stage, "headers");
    assert.equal(row.disconnect_elapsed_ms, 4000);
    assert.equal(row.attempt_index, 1);
    assert.equal(row.attempt_start_ms, start + 1000);
    assert.equal(row.headers_ms, start + 4000);
    assert.equal(row.first_content_ms, null);
    assert.equal(row.last_content_ms, null);
    assert.equal(row.attempt_end_ms, null);
    assert.equal(row.charged_tokens, 0);
    // GET /admin/requests returns the two new fields on the abandoned row.
    const admin = { headers: { cookie: await adminCookie(service) } };
    const log = (await (await service.request("GET", "/admin/requests?githubId=100", admin)).json()) as { requests: Array<Record<string, unknown>> };
    assert.equal(log.requests[0]!.disconnectStage, "headers");
    assert.equal(log.requests[0]!.disconnectElapsedMs, 4000);
  });

  it("ignores a progress report after the sweep and changes nothing", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "luminal", LUMINAL_API_KEY: "lum-test" });
    await service.signIn({ id: 100, login: "alice" });
    const account = service.account(100);
    const start = service.clock.now;
    const reserved = await account.reserve({ pool: "deepseek", model: MODEL, promptEstimate: 100, requestedMaxTokens: 400, limits: { weeklyTokens: 50_000_000, weeklyUsd: 5 }, now: start });
    assert.equal(reserved.ok, true);
    const reservationId = reserved.reservationId as string;
    service.clock.now += 31 * 60_000;
    assert.equal(await account.sweep(service.clock.now), 1);
    await assert.doesNotReject(() => account.noteProgress({ reservationId, stage: "headers", at: start + 5000, headersMs: start + 5000 }));
    const row = db(service).prepare("SELECT disconnect_stage, disconnect_elapsed_ms, headers_ms FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, unknown>;
    assert.equal(row.disconnect_stage, "reserved", "the reservation starts in the reserved stage; the late report changed nothing");
    assert.equal(row.disconnect_elapsed_ms, null);
    assert.equal(row.headers_ms, null);
    const remaining = account.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM reservations").toArray()[0] as { n: number };
    assert.equal(remaining.n, 0);
  });

  it("ignores invalid progress values and writes the same row for a reservation with NULL progress columns", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "luminal", LUMINAL_API_KEY: "lum-test" });
    await service.signIn({ id: 100, login: "alice" });
    const account = service.account(100);
    const start = service.clock.now;
    const reserved = await account.reserve({ pool: "deepseek", model: MODEL, promptEstimate: 100, requestedMaxTokens: 400, limits: { weeklyTokens: 50_000_000, weeklyUsd: 5 }, now: start });
    assert.equal(reserved.ok, true);
    const reservationId = reserved.reservationId as string;
    // Invalid stage, negative/NaN values: ignored, never thrown.
    await assert.doesNotReject(() => account.noteProgress({ reservationId, stage: "bogus", at: -1, attemptIndex: -2, attemptStartMs: Number.NaN, headersMs: Number.POSITIVE_INFINITY }));
    let row = account.ctx.storage.sql.exec("SELECT stage, last_seen_at, attempt_index, attempt_start_ms, headers_ms FROM reservations WHERE id = ?", reservationId).toArray()[0] as Record<string, unknown>;
    assert.equal(row.stage, "reserved");
    assert.equal(row.last_seen_at, null);
    assert.equal(row.attempt_index, null);
    assert.equal(row.attempt_start_ms, null);
    assert.equal(row.headers_ms, null);
    // A valid stage with an invalid at still records the stage, leaving last_seen_at null.
    await account.noteProgress({ reservationId, stage: "headers", at: Number.NaN });
    row = account.ctx.storage.sql.exec("SELECT stage, last_seen_at FROM reservations WHERE id = ?", reservationId).toArray()[0] as Record<string, unknown>;
    assert.equal(row.stage, "headers");
    assert.equal(row.last_seen_at, null);
    // A reservation from before the columns existed (all NULL) writes the same abandoned row as today.
    account.ctx.storage.sql.exec("UPDATE reservations SET stage = NULL, last_seen_at = NULL, attempt_index = NULL, attempt_start_ms = NULL, headers_ms = NULL, first_content_ms = NULL, last_content_ms = NULL, attempt_end_ms = NULL WHERE id = ?", reservationId);
    service.clock.now += 31 * 60_000;
    assert.equal(await account.sweep(service.clock.now), 1);
    const written = db(service).prepare("SELECT status, latency_ms, disconnect_stage, disconnect_elapsed_ms, attempt_index, attempt_start_ms, headers_ms, first_content_ms, last_content_ms, attempt_end_ms FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, unknown>;
    assert.equal(written.status, "abandoned");
    assert.equal(written.latency_ms, null);
    for (const key of ["disconnect_stage", "disconnect_elapsed_ms", "attempt_index", "attempt_start_ms", "headers_ms", "first_content_ms", "last_content_ms", "attempt_end_ms"]) {
      assert.equal(written[key], null, key);
    }
  });

  it("serves and settles normally while the AccountObject is still on the old version (no noteProgress)", async () => {
    // A deploy switch: the Worker is on the new version, an AccountObject instance still runs the
    // old one. RPC to a missing method fails (sync TypeError here; a rejected RPC in Workers) and
    // every progress report must be swallowed, never failing or changing the request.
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "luminal", LUMINAL_API_KEY: "lum-test" });
    const person = await service.signIn({ id: 100, login: "alice" });
    service.setLuminal(() => Response.json({ id: "gen-1", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
    const account = service.account(100);
    const missing = () => Promise.reject(new Error("The Durable Object class AccountObject does not implement method noteProgress"));
    account.noteProgress = missing;
    const first = await service.request("POST", "/v1/chat/completions", { token: person.access_token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
    assert.equal(first.status, 200);
    await first.text();
    // The other way a missing RPC can surface: the method property is undefined and the call throws synchronously.
    account.noteProgress = undefined;
    const second = await service.request("POST", "/v1/chat/completions", { token: person.access_token, body: { model: MODEL, messages: [{ role: "user", content: "hello again" }] } });
    assert.equal(second.status, 200);
    await second.text();
    const rows = db(service).prepare("SELECT status, disconnect_stage, disconnect_elapsed_ms FROM requests ORDER BY id").all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((row) => row.status), ["ok", "ok"]);
    assert.equal(rows[0]!.disconnect_stage, null);
    assert.equal(rows[1]!.disconnect_elapsed_ms, null);
    const left = account.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM reservations").toArray()[0] as { n: number };
    assert.equal(left.n, 0, "both reservations settled normally");
  });

  it("stops the failed attempt's tracker when a failover retries: heartbeats never carry the old attempt's index", async () => {
    const service = await createService(
      {
        OPEN_ADMISSION: "true",
        OPENAI_API_KEY: "sk-openai-test",
        LUMINAL_API_KEY: "lum-test",
        OPENRELAY_API_KEY: "or-test",
        OPENRELAY_STATUS: "on",
        OPENRELAY_MODELS: MODEL,
        OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
      },
      { progressHeartbeatMs: 10 },
    );
    const person = await service.signIn({ id: 100, login: "alice" });
    servedRecently(service, "openrelay"); // a >10% share routes as written only after a recent serve
    // First attempt lives long enough for a heartbeat or two, then fails over to Luminal, which hangs.
    service.setOpenRelay(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => new Promise<Response>(() => {}));
    const account = service.account(100);
    const reports: Array<{ attemptIndex?: number; stage?: string }> = [];
    const originalNoteProgress = account.noteProgress.bind(account);
    account.noteProgress = async (input: { attemptIndex?: number; stage?: string }) => {
      reports.push({ attemptIndex: input.attemptIndex, stage: input.stage });
      await originalNoteProgress(input);
    };
    void service.request("POST", "/v1/chat/completions", {
      token: person.access_token,
      body: { model: MODEL, stream: true, messages: [{ role: "user", content: "hello there" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const firstOfSecond = reports.findIndex((report) => report.attemptIndex === 2);
    assert.ok(firstOfSecond > 0, "attempt 1 reported and attempt 2 took over");
    assert.ok(reports.slice(0, firstOfSecond).every((report) => report.attemptIndex === 1), "attempt 1 reports precede attempt 2");
    assert.ok(reports.slice(firstOfSecond).every((report) => report.attemptIndex === 2 && report.stage === "upstream"), "no attempt 1 report after the retry took over");
    assert.ok(reports.length > firstOfSecond + 1, "attempt 2 kept heartbeating");
    service.clock.now += 31 * 60_000;
    assert.equal(await account.sweep(service.clock.now), 1);
    const row = db(service).prepare("SELECT status, upstream, disconnect_stage, attempt_index, attempt_start_ms FROM requests WHERE status = 'abandoned'").get() as Record<string, unknown>;
    assert.equal(row.upstream, "luminal");
    assert.equal(row.disconnect_stage, "upstream");
    assert.equal(row.attempt_index, 2);
    assert.ok((row.attempt_start_ms as number) > 0);
  });

  it("reports the upstream stage and heartbeat elapsed time for a request that hangs up", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", PRIMARY_UPSTREAM: "luminal", LUMINAL_API_KEY: "lum-test" }, { progressHeartbeatMs: 10 });
    const person = await service.signIn({ id: 100, login: "alice" });
    service.setLuminal(() => new Promise<Response>(() => {})); // never answers: the caller hung up
    void service.request("POST", "/v1/chat/completions", {
      token: person.access_token,
      body: { model: MODEL, stream: true, messages: [{ role: "user", content: "hello there" }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const account = service.account(100);
    const reservation = account.ctx.storage.sql.exec("SELECT stage, attempt_start_ms FROM reservations").toArray()[0] as { stage: string | null; attempt_start_ms: number | null };
    assert.equal(reservation.stage, "upstream");
    assert.ok((reservation.attempt_start_ms ?? 0) > 0);
    service.clock.now += 3_000;
    await new Promise((resolve) => setTimeout(resolve, 40));
    service.clock.now += 31 * 60_000;
    assert.equal(await account.sweep(service.clock.now), 1);
    const row = db(service).prepare("SELECT status, latency_ms, disconnect_stage, disconnect_elapsed_ms, attempt_start_ms FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, unknown>;
    assert.equal(row.status, "abandoned");
    assert.equal(row.latency_ms, null);
    assert.equal(row.disconnect_stage, "upstream");
    assert.equal(row.disconnect_elapsed_ms, 3000);
    assert.ok((row.attempt_start_ms as number) > 0);
  });
});
