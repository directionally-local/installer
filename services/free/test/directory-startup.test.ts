import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { FakeState, MODEL } from "./harness.js";

const { DirectoryObject } = await import("../src/directory-object.js");
const DAY = 86_400_000;
const BACKFILLS = [
  { step: "first_request_at", key: "first_request_at_backfilled_v1", query: /^UPDATE people SET first_request_at/ },
  { step: "github_created_day", key: "github_created_day_backfilled_v1", query: /^UPDATE people SET github_created_day/ },
  { step: "daily_activity", key: "rollup:daily_activity", query: /^DELETE FROM daily_activity/ },
  { step: "upstreams", key: "rollup:upstream_tokens_people", query: /^INSERT INTO upstream_daily/ },
  { step: "person_totals", key: "rollup:person_totals", query: /^INSERT INTO person_totals/ },
  { step: "grant_history", key: "rollup:grant_history", query: /^INSERT INTO grant_history/ },
];

/** Observe the same constructor promise without FakeState's extra async wrapper rejecting unhandled. */
class StartupState extends FakeState {
  override blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    const promise = callback();
    this.pending.add(promise);
    void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
    return promise;
  }
}

type Timing = { event: string; step: string; durationMs: number; outcome: string };
function timings(t: TestContext): Timing[] {
  const entries: Timing[] = [];
  t.mock.method(console, "info", (message: unknown) => {
    if (typeof message !== "string") return;
    const entry = JSON.parse(message) as Timing;
    if (entry.event === "directory_startup_step") entries.push(entry);
  });
  return entries;
}

async function start(state: FakeState): Promise<void> {
  new DirectoryObject(state as never, {});
  await state.settle();
}

function marker(state: FakeState, key: string): boolean {
  return state.storage.sql.exec("SELECT 1 FROM settings WHERE key = ?", key).toArray().length > 0;
}

it("runs every startup backfill on a fresh database and logs each step plus total", async (t) => {
  const logs = timings(t);
  const state = new StartupState("directory");
  const queries: string[] = [];
  const exec = state.storage.sql.exec.bind(state.storage.sql);
  t.mock.method(state.storage.sql, "exec", (query: string, ...bindings: unknown[]) => {
    queries.push(query.trim());
    return exec(query, ...bindings);
  });
  await start(state);
  for (const { step, key, query } of BACKFILLS) {
    assert.ok(queries.some((sql) => query.test(sql)), `${step} ran on a fresh database`);
    assert.ok(marker(state, key), `${step} completed durably`);
    assert.equal(logs.find((entry) => entry.step === step)?.outcome, "ok");
  }
  for (const step of ["schema", "allocator_schema", "added_columns", "column_backfills", "indexes", "model_ids", "created_day_index", "sessions", "deepseek_cost", "daily_tokens", "raw_rollups", "burn_daily", "moderation_quotes", "supplier_cost_watermark", "total"]) {
    assert.ok(logs.some((entry) => entry.step === step), `${step} was timed`);
  }
  assert.equal(logs.at(-1)?.step, "total");
  for (const entry of logs) {
    assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0);
    assert.deepEqual(Object.keys(entry).sort(), ["durationMs", "event", "outcome", "step"]);
  }
});

it("a marker-bearing restart runs no backfill but still checks schema and added columns", async (t) => {
  const logs = timings(t);
  const state = new StartupState("directory");
  await start(state);
  logs.length = 0;
  const queries: string[] = [];
  const exec = state.storage.sql.exec.bind(state.storage.sql);
  t.mock.method(state.storage.sql, "exec", (query: string, ...bindings: unknown[]) => {
    const normalized = query.trim();
    queries.push(normalized);
    assert.ok(!BACKFILLS.some((backfill) => backfill.query.test(normalized)), `unexpected backfill: ${normalized}`);
    return exec(query, ...bindings);
  });
  await start(state);
  for (const { step, key } of BACKFILLS) {
    assert.ok(marker(state, key));
    assert.equal(logs.find((entry) => entry.step === step)?.outcome, "skipped");
  }
  for (const step of ["sessions", "deepseek_cost", "daily_tokens"]) {
    assert.equal(logs.find((entry) => entry.step === step)?.outcome, "skipped");
  }
  assert.ok(queries.some((sql) => sql.startsWith("CREATE TABLE IF NOT EXISTS people")));
  assert.ok(queries.some((sql) => sql.startsWith("SELECT name FROM pragma_table_info(")));
  assert.ok(queries.some((sql) => sql.startsWith("CREATE INDEX IF NOT EXISTS people_created_day")));
  assert.equal(logs.at(-1)?.outcome, "ok");
});

it("a markerless legacy database gets all six backfills with correct derived data", async (t) => {
  timings(t);
  const state = new StartupState("directory");
  await start(state);
  const sql = state.storage.sql;
  for (const { key } of BACKFILLS) sql.exec("DELETE FROM settings WHERE key = ?", key);
  const day = Math.floor(Date.now() / DAY);
  const at = day * DAY + 3_600_000;
  sql.exec("INSERT INTO people (github_id, login, status, admitted_at, admitted_via, signals_at, account_age_days) VALUES (100, 'startup-fixture', 'active', 0, 'web', ?, 400)", day * DAY);
  sql.exec("INSERT INTO funnel_events (id, at, event, account, props) VALUES ('startup-first', ?, 'first_request', 100, NULL)", at);
  sql.exec(`INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, upstream)
    VALUES (100, 0, ?, ?, 100, 20, 90, 30, 0.01, 'ok', 'openrouter')`, at, MODEL);
  sql.exec("INSERT INTO events (github_id, id, type, session_id, at, props, received_at) VALUES (100, 'startup-session', 'session.start', 'startup-session', ?, '{}', ?)", at, at);
  sql.exec("INSERT INTO grants (github_id, weekly_usd, weekly_tokens) VALUES (100, 1, 1000)");

  await start(state);
  const person = sql.exec<{ first_request_at: number; github_created_day: number }>("SELECT first_request_at, github_created_day FROM people WHERE github_id = 100").one();
  assert.equal(person.first_request_at, at);
  assert.equal(person.github_created_day, day - 400);
  const activity = sql.exec<{ requests: number; events: number; sessions: number; prompt_tokens: number; completion_tokens: number; deepseek_cost_usd: number }>("SELECT requests, events, sessions, prompt_tokens, completion_tokens, deepseek_cost_usd FROM daily_activity WHERE github_id = 100").one();
  assert.equal(activity.requests, 1);
  assert.equal(activity.events, 1);
  assert.equal(activity.sessions, 1);
  assert.equal(activity.prompt_tokens, 100);
  assert.equal(activity.completion_tokens, 20);
  assert.equal(activity.deepseek_cost_usd, 0.01);
  assert.equal(sql.exec<{ requests: number }>("SELECT requests FROM upstream_daily WHERE day = ? AND upstream = 'openrouter'", day).one().requests, 1);
  assert.equal(sql.exec<{ github_id: number }>("SELECT github_id FROM upstream_people WHERE upstream = 'openrouter'").one().github_id, 100);
  assert.equal(sql.exec<{ requests: number }>("SELECT requests FROM person_totals WHERE github_id = 100").one().requests, 1);
  assert.equal(sql.exec<{ weekly_tokens: number }>("SELECT weekly_tokens FROM grant_history WHERE github_id = 100").one().weekly_tokens, 1000);
  for (const { key } of BACKFILLS) assert.ok(marker(state, key));
});

it("still repairs newly added daily columns when the daily-activity marker is set", async (t) => {
  const logs = timings(t);
  const state = new StartupState("directory");
  await start(state);
  const sql = state.storage.sql;
  const day = Math.floor(Date.now() / DAY);
  const at = day * DAY + 3_600_000;
  sql.exec("INSERT INTO daily_activity (day, github_id, requests, events, charged_tokens, cost_usd) VALUES (?, 100, 7, 1, 30, 0.01)", day);
  sql.exec(`INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, upstream)
    VALUES (100, 0, ?, ?, 100, 20, 90, 30, 0.01, 'ok', 'openrouter')`, at, MODEL);
  sql.exec("INSERT INTO events (github_id, id, type, session_id, at, props, received_at) VALUES (100, 'startup-session', 'session.start', 'startup-session', ?, '{}', ?)", at, at);
  state.db.exec("ALTER TABLE daily_activity DROP COLUMN sessions");
  state.db.exec("ALTER TABLE daily_activity DROP COLUMN deepseek_cost_usd");
  state.db.exec("ALTER TABLE daily_activity DROP COLUMN prompt_tokens");
  logs.length = 0;
  await start(state);
  const activity = sql.exec<{ requests: number; sessions: number; deepseek_cost_usd: number; prompt_tokens: number; completion_tokens: number }>("SELECT requests, sessions, deepseek_cost_usd, prompt_tokens, completion_tokens FROM daily_activity WHERE github_id = 100").one();
  assert.equal(activity.requests, 7, "does not rebuild existing daily rollups from a possibly pruned raw log");
  assert.equal(activity.sessions, 1);
  assert.equal(activity.deepseek_cost_usd, 0.01);
  assert.equal(activity.prompt_tokens, 100);
  assert.equal(activity.completion_tokens, 20);
  assert.equal(logs.find((entry) => entry.step === "daily_activity")?.outcome, "skipped");
  for (const step of ["sessions", "deepseek_cost", "daily_tokens"]) {
    assert.equal(logs.find((entry) => entry.step === step)?.outcome, "ok");
  }
});

for (const { step, key, query: failingQuery } of BACKFILLS) {
  it(`${step}: failed work stays unmarked and retries on restart`, async (t) => {
    const logs = timings(t);
    const state = new StartupState("directory");
    await start(state);
    state.storage.sql.exec("DELETE FROM settings WHERE key = ?", key);
    logs.length = 0;
    const exec = state.storage.sql.exec.bind(state.storage.sql);
    let attempts = 0;
    const spy = t.mock.method(state.storage.sql, "exec", (query: string, ...bindings: unknown[]) => {
      if (failingQuery.test(query.trim())) {
        attempts++;
        throw new Error("injected startup failure");
      }
      return exec(query, ...bindings);
    });
    await assert.rejects(start(state), /injected startup failure/);
    assert.equal(attempts, 1);
    assert.equal(marker(state, key), false);
    assert.equal(logs.find((entry) => entry.step === step)?.outcome, "error");
    assert.equal(logs.at(-1)?.step, "total");
    assert.equal(logs.at(-1)?.outcome, "error");
    spy.mock.restore();
    logs.length = 0;
    await start(state);
    assert.ok(marker(state, key));
    assert.equal(logs.find((entry) => entry.step === step)?.outcome, "ok");
  });
}

for (const { step, key } of BACKFILLS.slice(0, 2)) {
  it(`${step}: marker-write failure rolls back the successful update`, async (t) => {
    timings(t);
    const state = new StartupState("directory");
    await start(state);
    const sql = state.storage.sql;
    sql.exec("DELETE FROM settings WHERE key = ?", key);
    sql.exec("INSERT INTO people (github_id, login, status, admitted_at, admitted_via, signals_at, account_age_days) VALUES (100, 'startup-fixture', 'active', 0, 'web', ?, 1)", 10 * DAY);
    sql.exec("INSERT INTO funnel_events (id, at, event, account, props) VALUES ('startup-first', 123, 'first_request', 100, NULL)");
    const exec = sql.exec.bind(sql);
    const spy = t.mock.method(sql, "exec", (query: string, ...bindings: unknown[]) => {
      if (query.startsWith("INSERT INTO settings") && bindings[0] === key) throw new Error("injected marker failure");
      return exec(query, ...bindings);
    });
    await assert.rejects(start(state), /injected marker failure/);
    assert.equal(marker(state, key), false);
    assert.equal(sql.exec<Record<string, unknown>>(`SELECT ${step} FROM people WHERE github_id = 100`).one()[step], null);
    spy.mock.restore();
    await start(state);
    assert.ok(marker(state, key));
    assert.equal(sql.exec<Record<string, unknown>>(`SELECT ${step} FROM people WHERE github_id = 100`).one()[step], step === "first_request_at" ? 123 : 9);
  });
}
