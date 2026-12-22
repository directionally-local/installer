import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, adminSignIn, createService, errorCode, MODEL, NOW, type Service } from "./harness.js";
import { PROBE_CRON } from "../src/probes.js";
import { DL_ONLY_MIN_REQUESTS, outsideDl } from "../src/abuse.js";
import { trustFacts } from "../src/gpt6-trust.js";
import { readFreeConfig } from "../src/config.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

// After the harness: it resolves cloudflare:workers.
const { DirectoryObject, PRUNE_BATCH_ROWS } = await import("../src/directory-object.js");

/**
 * The raw request log and session events keep RAW_LOG_KEEP_DAYS whole UTC days; everything that
 * looks further back reads rollups. Pruning must change no admin number and no request-time
 * decision (the dl-only check, GPT-6 trust).
 */

const DAY = 86_400_000;
/** Old activity: the week of NOW (a Wednesday), 60 days before "today". */
const OLD = NOW;
const TODAY = NOW + 60 * DAY;

function entry(service: Service): { state: { db: DatabaseSync; storage: { sql: never } } } {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory") as never;
}
const db = (service: Service) => entry(service).state.db;
const sql = (service: Service) => entry(service).state.storage.sql;
const count = (service: Service, table: string) => (db(service).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

async function fixture(vars: Record<string, string> = {}) {
  const service = await createService({ SPEED_PROBES: "false", ...vars });
  const directory = service.directory();
  const admit = (githubId: number, at: number) =>
    directory.admit({ githubId, login: `p${githubId}`, isAdmin: githubId === ADMIN_ID, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at });
  for (const id of [ADMIN_ID, 10, 11, 12, 13]) await admit(id, OLD - DAY);
  const record = (githubId: number, at: number, options: { prompt?: number; cached?: number; out?: number; cost?: number; latency?: number; status?: string; isAdmin?: boolean } = {}) =>
    directory.recordRequest({
      githubId,
      isAdmin: options.isAdmin ?? false,
      at,
      model: MODEL,
      promptTokens: options.prompt ?? 1000,
      completionTokens: options.out ?? 10,
      cachedTokens: options.cached ?? 100,
      chargedTokens: (options.prompt ?? 1000) + (options.out ?? 10),
      costUsd: options.cost ?? 0.01,
      status: options.status ?? "ok",
      latencyMs: options.latency ?? 200,
    });
  // 60 days ago: 10 works in dl (a 6-turn session, a PR); 11 has an error; the admin; 12 uses
  // free tokens outside dl (no session events); 13 only sends events.
  for (let i = 0; i < 3; i++) await record(10, OLD + i * 60_000, { latency: 100 + i * 100 });
  await record(11, OLD + DAY, { status: "upstream_error", cost: 0.05 });
  await record(ADMIN_ID, OLD + 3_600_000, { cost: 0.5, isAdmin: true });
  for (let i = 0; i < DL_ONLY_MIN_REQUESTS; i++) await record(12, OLD + 2 * DAY + i * 1000);
  await directory.recordEvents(
    10,
    [
      { id: "start", type: "session.start", sessionId: "s1", at: OLD, props: {} },
      ...Array.from({ length: 6 }, (_, i) => ({ id: `turn${i}`, type: "turn.end", sessionId: "s1", at: OLD + i, props: {} })),
      { id: "end", type: "session.end", sessionId: "s1", at: OLD + 600_000, props: { durationMs: 600_000, turns: 6 } },
      { id: "pr", type: "pr.opened", sessionId: "s1", at: OLD + 700_000, props: {} },
    ],
    OLD + 700_000,
  );
  await directory.recordEvents(11, [{ id: "err", type: "error", sessionId: "t", at: OLD + DAY + 1000, props: { errorCode: "x" } }], OLD + DAY + 1000);
  await directory.recordEvents(13, [{ id: "e13", type: "session.start", sessionId: "u", at: OLD + 3 * DAY, props: {} }], OLD + 3 * DAY);
  // Recent: 10 and 11 again, inside the kept days.
  await record(10, TODAY - 2 * DAY, { latency: 900 });
  await record(11, TODAY - DAY, { latency: 50 });
  await directory.recordEvents(10, [{ id: "recent", type: "session.start", sessionId: "s2", at: TODAY - 2 * DAY, props: {} }], TODAY - 2 * DAY);
  service.clock.now = TODAY;
  const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  return { service, directory, adminToken, record };
}

/** Every admin view that reads the raw log or its rollups, without what is allowed to differ. */
async function views(service: Service, adminToken: string) {
  const metrics = (await (await service.request("GET", "/admin/metrics?from=2026-10-01&to=2027-01-03", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, unknown>;
  const { storage, generatedAt, ...rest } = metrics;
  void generatedAt;
  const people: Record<number, unknown> = {};
  for (const id of [10, 11, 12, 13]) {
    const detail = (await (await service.request("GET", `/admin/people/${id}`, { headers: { cookie: await adminCookie(service) } })).json()) as { events: { recent: unknown[] } };
    // The latest 20 events are raw: only the kept ones are listed.
    people[id] = { ...detail, events: { ...detail.events, recent: undefined } };
  }
  // The admin page, without its per-response nonce.
  const home = (await (await service.request("GET", "/admin", { headers: { cookie: await adminCookie(service) } })).text()).replace(/nonce="[^"]*"/g, 'nonce=""');
  const candidates = await service.directory().userEmailCandidates(service.clock.now);
  return { metrics: rest, storage: storage as Record<string, any>, people, home, candidates };
}

describe("raw log retention", () => {
  it("keeps every admin number, the dl-only check and GPT-6 trust the same after pruning", async () => {
    const { service, adminToken } = await fixture();
    const before = await views(service, adminToken);
    const dlOnlyBefore = [10, 11, 12, 13].map((id) => outsideDl(sql(service), id, TODAY));
    const trustBefore = trustFacts(sql(service), TODAY);
    assert.deepEqual(dlOnlyBefore, [false, false, true, false], "12 used free tokens outside dl");
    assert.equal(trustBefore.get(10)!.multiTurn, true);
    assert.equal(before.storage.rows.requests, 27);
    assert.equal(before.storage.oldestRequestAt, new Date(OLD).toISOString());
    assert.equal(typeof before.storage.databaseBytes, "number");
    assert.ok(before.storage.databaseBytes > 0);
    assert.equal(before.storage.rawLogKeepDays, 35);
    // The pruned days are in the numbers compared below.
    const oldDay = (before.metrics.daily as Array<Record<string, unknown>>).find((day) => day.date === "2026-11-04")!;
    // ENG-892: activePeople is external-only (the admin's request is in `requests` and in
    // activePeopleInclInternal, not in activePeople).
    assert.deepEqual([oldDay.requests, oldDay.activePeople, oldDay.activePeopleInclInternal, oldDay.latencyP50Ms, oldDay.latencyP95Ms], [4, 1, 2, 200, 300]);
    assert.equal((before.metrics.daily as Array<Record<string, unknown>>).find((day) => day.date === "2026-11-05")!.errorEvents, 1);
    assert.deepEqual(before.metrics.funnel, { signedIn: 5, firstRequest: 4, firstOkRequest: 4, firstSessionEnd: 1, activeSecondWeek: 2, firstPrOpened: 1 });
    assert.deepEqual((before.people[10] as any).sessions, { count: 2, started: 2, ended: 1, totalDurationMs: 600_000, totalTurns: 6, lastEventAt: new Date(TODAY - 2 * DAY).toISOString() });

    await scheduled(service, PROBE_CRON);

    // Only the kept days are left in the raw log.
    assert.equal(count(service, "requests"), 2);
    assert.equal(count(service, "events"), 1);
    const after = await views(service, adminToken);
    assert.deepEqual(after.metrics, before.metrics, "GET /admin/metrics is unchanged, latency of the pruned days included");
    assert.deepEqual(after.people, before.people, "GET /admin/people/:id is unchanged");
    assert.equal(after.home, before.home, "the admin page is unchanged");
    assert.deepEqual(after.candidates, before.candidates, "emails to users pick the same people");
    assert.deepEqual([10, 11, 12, 13].map((id) => outsideDl(sql(service), id, TODAY)), dlOnlyBefore, "the dl-only check is unchanged");
    assert.deepEqual(trustFacts(sql(service), TODAY), trustBefore, "GPT-6 trust's facts are unchanged");
    assert.deepEqual(after.storage.pruned.requests, 25);
    assert.deepEqual(after.storage.pruned.events, 11);
    assert.equal(after.storage.rows.requests, 2);
    assert.equal(after.storage.oldestRequestAt, new Date(TODAY - 2 * DAY).toISOString());

    // A session event covers what came before it, pruned requests included.
    await service.directory().recordEvents(12, [{ id: "late", type: "session.start", sessionId: "z", at: TODAY, props: {} }], TODAY);
    assert.equal(outsideDl(sql(service), 12, TODAY + 1000), false);
    assert.equal(outsideDl(sql(service), 12, TODAY + 2 * DAY), false, "no uncovered requests since");
  });

  it("builds the rollups from an existing log the same as it keeps them", async () => {
    const { service, adminToken } = await fixture();
    const kept = await views(service, adminToken);
    // As if the rollups had never been kept: emptied, then rebuilt from the raw log on start.
    const database = db(service);
    for (const table of ["person_daily", "person_events", "person_event_types"]) database.exec(`DELETE FROM ${table}`);
    database.exec("UPDATE daily_activity SET error_events = 0");
    database.exec("DELETE FROM settings WHERE key = 'rollup:raw_log'");
    const state = entry(service).state;
    const rebuilt = new DirectoryObject(state as never, service.env as never);
    (service.namespaces.DIRECTORY!.instances.get("directory") as { object: unknown }).object = rebuilt;
    const again = await views(service, adminToken);
    assert.deepEqual(again.metrics, kept.metrics);
    assert.deepEqual(again.people, kept.people);
    assert.equal(again.home, kept.home);
    assert.deepEqual(again.candidates, kept.candidates);
  });

  it("prunes in bounded steps and can be turned off or set at runtime", async () => {
    const { service, adminToken, record } = await fixture();
    for (let i = 0; i < PRUNE_BATCH_ROWS; i++) await record(11, OLD + 5 * DAY + i);
    const first = await service.directory().pruneRawLogs(TODAY, 35);
    assert.equal(first.requests, PRUNE_BATCH_ROWS, "one step deletes at most a batch");
    assert.equal(first.more, true);
    const second = await service.directory().pruneRawLogs(TODAY, 35);
    assert.equal(second.requests, 25);
    assert.equal(second.more, false);

    // Under 31 days is refused (the Health view and the allocator read 30); so are 0 and over 400: nothing keeps everything.
    for (const bad of [10, 0, 401, 3650]) assert.equal(await errorCode(await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { rawLogKeepDays: bad } })), "invalid_request", String(bad));
    await record(11, OLD + 6 * DAY);
    // An override of 0 stored before the cap keeps the most, 400 days, not everything.
    db(service).prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('override:rawLogKeepDays', '0')").run();
    assert.equal((await service.directory().pruneRawLogs(TODAY, 35)).keepDays, 400);
    // So does a 0 that reaches the Directory some other way.
    db(service).prepare("DELETE FROM settings WHERE key = 'override:rawLogKeepDays'").run();
    assert.equal((await service.directory().pruneRawLogs(TODAY, 0)).keepDays, 400);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { rawLogKeepDays: 60 } })).status, 200);
    const metrics = (await (await service.request("GET", "/admin/metrics", { headers: { cookie: await adminCookie(service) } })).json()) as { storage: { rawLogKeepDays: number } };
    assert.equal(metrics.storage.rawLogKeepDays, 60);
    // 60 days back from today's start is OLD's day: the request 6 days after it is kept.
    assert.equal((await service.directory().pruneRawLogs(TODAY, 35)).requests, 0);
  });

  it("reads RAW_LOG_KEEP_DAYS: 31 to 400, with 0 and older larger values capped at 400", () => {
    const env = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
    assert.equal(readFreeConfig(env).rawLogKeepDays, 35);
    assert.equal(readFreeConfig({ ...env, RAW_LOG_KEEP_DAYS: "90" }).rawLogKeepDays, 90);
    assert.equal(readFreeConfig({ ...env, RAW_LOG_KEEP_DAYS: "400" }).rawLogKeepDays, 400);
    // 0 once meant "keep everything", and up to 3650 was allowed: a deploy that still sets them keeps 400 days.
    assert.equal(readFreeConfig({ ...env, RAW_LOG_KEEP_DAYS: "0" }).rawLogKeepDays, 400);
    assert.equal(readFreeConfig({ ...env, RAW_LOG_KEEP_DAYS: "3650" }).rawLogKeepDays, 400);
    for (const bad of ["7", "30", "-1", "x"]) assert.throws(() => readFreeConfig({ ...env, RAW_LOG_KEEP_DAYS: bad }), /RAW_LOG_KEEP_DAYS/);
  });
});

describe("request_finance (ENG-902)", () => {
  type FinanceRow = {
    id: number;
    at: number;
    account_id: number;
    is_admin: number;
    model: string;
    provider: string;
    status: string;
    upstream_outcome: string | null;
    prompt_tokens: number;
    cached_tokens: number;
    completion_tokens: number;
    charged_tokens: number;
    charged_usd: number;
    supplier_cash_usd: number | null;
    supplier_credit_usd: number | null;
    currency: string;
    rate_provenance: string;
    schema_version: number;
  };
  const financeRows = (service: Service): FinanceRow[] =>
    db(service).prepare("SELECT * FROM request_finance ORDER BY id").all() as FinanceRow[];

  async function fresh() {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, maxActive: 50, now: OLD - DAY });
    return { service, directory };
  }

  it("writes one content-free row per request with exact values and provenance", async () => {
    const { service, directory } = await fresh();
    const base = {
      githubId: 10,
      isAdmin: false,
      at: OLD,
      model: MODEL,
      promptTokens: 1000,
      completionTokens: 50,
      cachedTokens: 200,
      chargedTokens: 1050,
      costUsd: 0.02,
      status: "ok",
      latencyMs: 100,
    };
    await directory.recordRequest(base);
    await directory.recordRequest({ ...base, at: OLD + 1, upstream: "luminal", creditUsd: 0.03, costUsd: 0.05 });
    await directory.recordRequest({ ...base, at: OLD + 2, upstream: "luminal", costUsd: 0.04 });
    // cached_tokens is clamped to prompt_tokens.
    await directory.recordRequest({ ...base, at: OLD + 3, promptTokens: 100, cachedTokens: 500, chargedTokens: 150 });

    const rows = financeRows(service);
    assert.equal(rows.length, 4);
    assert.deepEqual(
      { ...rows[0]!, id: undefined },
      {
        id: undefined,
        at: OLD,
        account_id: 10,
        is_admin: 0,
        model: MODEL,
        provider: "openrouter",
        status: "ok",
        upstream_outcome: "ok",
        prompt_tokens: 1000,
        cached_tokens: 200,
        completion_tokens: 50,
        charged_tokens: 1050,
        charged_usd: 0.02,
        supplier_cash_usd: 0.02,
        supplier_credit_usd: null,
        currency: "USD",
        rate_provenance: "openrouter_cash",
        schema_version: 1,
      },
    );
    assert.equal(rows[1]!.provider, "luminal");
    assert.equal(rows[1]!.supplier_cash_usd, null);
    assert.equal(rows[1]!.supplier_credit_usd, 0.03);
    assert.equal(rows[1]!.rate_provenance, "recorded_credit");
    assert.equal(rows[2]!.provider, "luminal");
    assert.equal(rows[2]!.supplier_cash_usd, null);
    assert.equal(rows[2]!.supplier_credit_usd, null);
    assert.equal(rows[2]!.rate_provenance, "unrecorded");
    assert.equal(rows[3]!.prompt_tokens, 100);
    assert.equal(rows[3]!.cached_tokens, 100, "cached clamped to prompt");

    // A repeated settlement (same identity, no charge) leaves the row count unchanged.
    await directory.recordRequest({ ...base, chargedTokens: 0, costUsd: 0 });
    assert.equal(financeRows(service).length, 4);
  });

  it("supports half-open UTC [start, end) slices", async () => {
    const { service, directory } = await fresh();
    const t1 = OLD;
    const t2 = OLD + 1000;
    const t3 = OLD + 2000;
    for (const at of [t1, t2, t3]) {
      await directory.recordRequest({
        githubId: 10,
        isAdmin: false,
        at,
        model: MODEL,
        promptTokens: 10,
        completionTokens: 1,
        cachedTokens: 0,
        chargedTokens: 11,
        costUsd: 0.001,
        status: "ok",
        latencyMs: 10,
      });
    }
    const slice = db(service).prepare("SELECT at FROM request_finance WHERE at >= ? AND at < ? ORDER BY at").all(t2, t3) as { at: number }[];
    assert.deepEqual(slice.map((row) => row.at), [t2], "start inclusive, end exclusive");
  });

  function insertRawRequests(service: Service, rows: Array<[number, number, number, number, number, number, number, string, string, number | null, string]>) {
    const insert = db(service).prepare(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, upstream, credit_usd, upstream_outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [githubId, isAdmin, at, prompt, completion, cached, charged, status, upstream, credit, outcome] of rows) {
      insert.run(githubId, isAdmin, at, MODEL, prompt, completion, cached, charged, 0.01, status, upstream, credit, outcome);
    }
  }

  function restartDirectory(service: Service): void {
    const state = entry(service).state;
    const rebuilt = new DirectoryObject(state as never, service.env as never);
    (service.namespaces.DIRECTORY!.instances.get("directory") as { object: unknown }).object = rebuilt;
  }

  it("does not copy retained raw rows at startup", async () => {
    const { service } = await fresh();
    const database = db(service);
    insertRawRequests(service, [
      [10, 0, OLD, 1000, 10, 100, 1010, "ok", "openrouter", 0, "ok"],
      [10, 0, OLD + 1000, 500, 5, 50, 505, "ok", "luminal", 0.03, "ok"],
      [10, 0, TODAY - DAY, 200, 2, 20, 202, "ok", "openrouter", 0, "ok"],
    ]);
    // As if request_finance had never been built: empty it and clear both settings keys.
    database.exec("DELETE FROM request_finance");
    database.exec("DELETE FROM settings WHERE key IN ('request_finance:backfilled', 'request_finance:backfill_cursor')");
    restartDirectory(service);
    assert.equal(financeRows(service).length, 0, "startup does no bulk copy");

    const first = await service.directory().backfillRequestFinance(2);
    assert.deepEqual(first, { done: false, copied: 2 });
    assert.equal(financeRows(service).length, 2);
    const second = await service.directory().backfillRequestFinance(2);
    assert.deepEqual(second, { done: true, copied: 1 });
    assert.equal(financeRows(service).length, 3);
  });

  it("backfills in bounded resumable batches and is idempotent", async () => {
    const { service } = await fresh();
    const database = db(service);
    insertRawRequests(service, [
      [10, 0, OLD, 1000, 10, 100, 1010, "ok", "openrouter", 0, "ok"],
      [10, 0, OLD + 1000, 500, 5, 50, 505, "ok", "luminal", 0.03, "ok"],
      [10, 0, OLD + 2000, 200, 2, 20, 202, "ok", "luminal", 0, "ok"],
      [10, 0, OLD + 3000, 100, 1, 500, 101, "ok", "openrouter", 0, "ok"],
      [10, 0, TODAY - DAY, 300, 3, 0, 303, "upstream_error", "openrouter", 0, "upstream_error"],
    ]);
    database.exec("DELETE FROM request_finance");
    database.exec("DELETE FROM settings WHERE key IN ('request_finance:backfilled', 'request_finance:backfill_cursor')");
    const ids = (database.prepare("SELECT id FROM requests ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    assert.equal(ids.length, 5);

    const first = await service.directory().backfillRequestFinance(2);
    assert.deepEqual(first, { done: false, copied: 2 });
    assert.equal((database.prepare("SELECT value FROM settings WHERE key = 'request_finance:backfill_cursor'").get() as { value: string }).value, String(ids[1]));

    // Restart after a committed batch: the cursor resumes where it left off.
    restartDirectory(service);
    // A failed batch rolls back its insert and cursor update, so the next call retries it.
    database.exec(`CREATE TRIGGER fail_finance BEFORE INSERT ON request_finance WHEN NEW.id = ${ids[2]} BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    await assert.rejects(() => service.directory().backfillRequestFinance(2));
    assert.equal(financeRows(service).length, 2, "failed batch copied nothing");
    assert.equal((database.prepare("SELECT value FROM settings WHERE key = 'request_finance:backfill_cursor'").get() as { value: string }).value, String(ids[1]), "failed batch did not advance the cursor");
    database.exec("DROP TRIGGER fail_finance");

    const second = await service.directory().backfillRequestFinance(2);
    assert.deepEqual(second, { done: false, copied: 2 });
    const third = await service.directory().backfillRequestFinance(2);
    assert.deepEqual(third, { done: true, copied: 1 });

    const rows = financeRows(service);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map((row) => [row.at, row.provider, row.rate_provenance, row.supplier_cash_usd, row.supplier_credit_usd]), [
      [OLD, "openrouter", "openrouter_cash", 0.01, 0],
      [OLD + 1000, "luminal", "recorded_credit", null, 0.03],
      [OLD + 2000, "luminal", "recorded_credit", null, 0],
      [OLD + 3000, "openrouter", "openrouter_cash", 0.01, 0],
      [TODAY - DAY, "openrouter", "openrouter_cash", 0.01, 0],
    ]);
    assert.equal(rows[3]!.prompt_tokens, 100);
    assert.equal(rows[3]!.cached_tokens, 100, "cached clamped to prompt");
    assert.equal(rows[4]!.status, "upstream_error");
    assert.equal(rows[4]!.upstream_outcome, "upstream_error");
    assert.ok(rows.every((row) => row.account_id === 10 && row.is_admin === 0 && row.model === MODEL && row.currency === "USD" && row.schema_version === 1));

    const again = await service.directory().backfillRequestFinance(2);
    assert.deepEqual(again, { done: true, copied: 0 });
    assert.equal(financeRows(service).length, 5, "idempotent once complete");
  });

  it("preserves every pruned request id and rolls back if preservation fails", async () => {
    const { service, directory } = await fresh();
    for (let i = 0; i < 5; i++) {
      await directory.recordRequest({
        githubId: 10,
        isAdmin: false,
        at: OLD + i * 1000,
        model: MODEL,
        promptTokens: 100,
        completionTokens: 10,
        cachedTokens: 10,
        chargedTokens: 110,
        costUsd: 0.01,
        status: "ok",
        latencyMs: 10,
      });
    }
    const ids = (db(service).prepare("SELECT id FROM requests ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    // Prune must still preserve its selected rows when the backfill flag and cursor are unset.
    db(service).exec("DELETE FROM request_finance");
    db(service).exec("DELETE FROM settings WHERE key IN ('request_finance:backfilled', 'request_finance:backfill_cursor')");
    const pruned = await directory.pruneRawLogs(TODAY, 35);
    assert.equal(pruned.requests, 5);
    const preserved = (db(service).prepare("SELECT id FROM request_finance ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    for (const id of ids) assert.ok(preserved.includes(id), `request ${id} preserved`);

    // A failing preservation insert rolls the whole prune transaction back: nothing is deleted.
    const { service: broken, directory: brokenDirectory } = await fresh();
    for (let i = 0; i < 3; i++) {
      await brokenDirectory.recordRequest({
        githubId: 10,
        isAdmin: false,
        at: OLD + i * 1000,
        model: MODEL,
        promptTokens: 100,
        completionTokens: 10,
        cachedTokens: 10,
        chargedTokens: 110,
        costUsd: 0.01,
        status: "ok",
        latencyMs: 10,
      });
    }
    db(broken).exec("DROP TABLE request_finance");
    await assert.rejects(() => brokenDirectory.pruneRawLogs(TODAY, 35));
    assert.equal(count(broken, "requests"), 3, "no raw row deleted when preservation fails");
  });
});
