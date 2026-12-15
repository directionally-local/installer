import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, type Service } from "./harness.js";
import { parseSelfTestReport } from "../src/selftest-report.js";
import { DAY_MS } from "../src/week.js";

/**
 * The first-run setup check's report (selftest-report.ts): POST /v1/selftest from dl's router
 * (installer src/laptop/selftest.ts), and the one funnel row per account per UTC day it writes.
 */

const VARS = { OPEN_ADMISSION: "true" };

type Sql = { exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
/** The Directory's SQL, for asserting the row's id and props exactly. */
const directorySql = (service: Service): Sql => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { storage: { sql: Sql } } }).state.storage.sql;

const report = (s: Service, token: string | undefined, body: unknown) => s.request("POST", "/v1/selftest", { ...(token ? { token } : {}), body });

describe("parseSelfTestReport", () => {
  it("keeps a pass, and a fail with its step", () => {
    assert.deepEqual(parseSelfTestReport({ result: "pass" }), { ok: true, value: { result: "pass", step: null, status: null, reason: null } });
    for (const step of ["key", "model", "token", "file"]) {
      assert.deepEqual(parseSelfTestReport({ result: "fail", step }), { ok: true, value: { result: "fail", step, status: null, reason: null } });
    }
  });

  it("drops a step on a pass, and ignores unknown fields", () => {
    assert.deepEqual(parseSelfTestReport({ result: "pass", step: "file", email: "someone@example.com", key: "dl_sk_x" }), { ok: true, value: { result: "pass", step: null, status: null, reason: null } });
    assert.deepEqual(parseSelfTestReport({ result: "fail", step: "token", extra: 1 }), { ok: true, value: { result: "fail", step: "token", status: null, reason: null } });
  });

  it("keeps the status and reason of a failure, and drops a bad one", () => {
    assert.deepEqual(parseSelfTestReport({ result: "fail", step: "token", status: 402, reason: "cap" }), { ok: true, value: { result: "fail", step: "token", status: 402, reason: "cap" } });
    for (const reason of ["network", "cap", "rate", "refused", "server", "other"]) {
      assert.deepEqual(parseSelfTestReport({ result: "fail", step: "token", reason }), { ok: true, value: { result: "fail", step: "token", status: null, reason } });
    }
    for (const status of [99, 600, 4.5, "402", null, true]) {
      assert.deepEqual(parseSelfTestReport({ result: "fail", step: "token", status }), { ok: true, value: { result: "fail", step: "token", status: null, reason: null } }, `status ${String(status)} is dropped, not refused`);
    }
    for (const reason of ["bogus", 3, null]) {
      assert.deepEqual(parseSelfTestReport({ result: "fail", step: "token", reason }), { ok: true, value: { result: "fail", step: "token", status: null, reason: null } }, `reason ${String(reason)} is dropped, not refused`);
    }
  });

  it("carries neither on a pass, even when the body has them", () => {
    assert.deepEqual(parseSelfTestReport({ result: "pass", status: 402, reason: "cap" }), { ok: true, value: { result: "pass", step: null, status: null, reason: null } });
  });

  it("refuses a missing or unknown result, an unknown step, and a fail with no step", () => {
    assert.equal(parseSelfTestReport({}).ok, false);
    assert.equal(parseSelfTestReport({ result: "ok" }).ok, false);
    assert.equal(parseSelfTestReport({ result: "fail" }).ok, false);
    assert.equal(parseSelfTestReport({ result: "fail", step: "network" }).ok, false);
    assert.deepEqual(parseSelfTestReport({ result: "pass", step: 3 }), { ok: true, value: { result: "pass", step: null, status: null, reason: null } }, "a non-string step is dropped, not refused");
    assert.equal(parseSelfTestReport("pass").ok, false);
    assert.equal(parseSelfTestReport([]).ok, false);
    assert.equal(parseSelfTestReport(null).ok, false);
  });
});

describe("POST /v1/selftest", () => {
  it("writes one funnel row with the result, the step on a fail and the account", async () => {
    const s = await createService(VARS);
    const alice = (await s.signIn({ id: 100, login: "alice" })).access_token;
    const passed = await report(s, alice, { result: "pass" });
    assert.equal(passed.status, 202);
    assert.deepEqual(await passed.json(), { ok: true });

    const day = Math.floor(s.clock.now / DAY_MS);
    const row = directorySql(s).exec<{ event: string; account: number; props: string }>("SELECT event, account, props FROM funnel_events WHERE id = ?", `selftest:100:${day}`).toArray()[0];
    assert.ok(row, "one row under selftest:<githubId>:<utc-day>");
    assert.equal(row!.event, "selftest");
    assert.equal(row!.account, 100);
    assert.deepEqual(JSON.parse(row!.props), { result: "pass" });

    const bob = (await s.signIn({ id: 101, login: "bob" })).access_token;
    assert.equal((await report(s, bob, { result: "fail", step: "token" })).status, 202);
    const failed = directorySql(s).exec<{ props: string }>("SELECT props FROM funnel_events WHERE id = ?", `selftest:101:${day}`).toArray()[0];
    assert.deepEqual(JSON.parse(failed!.props), { result: "fail", step: "token" });
  });

  it("stores the status and reason of a failure on the funnel row", async () => {
    const s = await createService(VARS);
    const alice = (await s.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await report(s, alice, { result: "fail", step: "token", status: 402, reason: "cap" })).status, 202);
    const day = Math.floor(s.clock.now / DAY_MS);
    const row = directorySql(s).exec<{ props: string }>("SELECT props FROM funnel_events WHERE id = ?", `selftest:100:${day}`).toArray()[0];
    assert.deepEqual(JSON.parse(row!.props), { result: "fail", step: "token", status: 402, reason: "cap" });
  });

  it("keeps a pass a pass: a stray status and reason land no reason on the row", async () => {
    const s = await createService(VARS);
    const alice = (await s.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await report(s, alice, { result: "pass", status: 402, reason: "cap" })).status, 202);
    const day = Math.floor(s.clock.now / DAY_MS);
    const row = directorySql(s).exec<{ props: string }>("SELECT props FROM funnel_events WHERE id = ?", `selftest:100:${day}`).toArray()[0];
    assert.deepEqual(JSON.parse(row!.props), { result: "pass" });
  });

  it("keeps the first outcome of the day: a re-run after a fix lands no second row", async () => {
    const s = await createService(VARS);
    const alice = (await s.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await report(s, alice, { result: "fail", step: "key" })).status, 202);
    assert.equal((await report(s, alice, { result: "pass" })).status, 202);
    const day = Math.floor(s.clock.now / DAY_MS);
    const rows = directorySql(s).exec("SELECT props FROM funnel_events WHERE id = ?", `selftest:100:${day}`).toArray();
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse((rows[0] as { props: string }).props), { result: "fail", step: "key" });

    // The next UTC day is a new row (a fresh install on that day). The old access token has
    // expired by then, so sign in again.
    s.clock.now += DAY_MS;
    const nextDay = (await s.signIn({ id: 100, login: "alice" })).access_token;
    assert.equal((await report(s, nextDay, { result: "pass" })).status, 202);
    assert.equal(directorySql(s).exec("SELECT COUNT(*) AS n FROM funnel_events WHERE event = 'selftest'").toArray()[0]!.n, 2);
  });

  it("takes any key of the account, and needs one", async () => {
    const s = await createService(VARS);
    const alice = (await s.signIn({ id: 100, login: "alice" })).access_token;
    const key = await s.request("POST", "/v1/keys", { token: alice, body: { name: "box", kind: "tool" } });
    assert.equal(key.status, 201);
    const tool = ((await key.json()) as { key: string }).key;
    assert.equal((await report(s, tool, { result: "pass" })).status, 202);
    assert.equal((await report(s, undefined, { result: "pass" })).status, 401);
  });

  it("refuses a malformed report, and limits an account to 20 an hour", async () => {
    const s = await createService(VARS);
    const alice = (await s.signIn({ id: 100, login: "alice" })).access_token;
    const bad = await report(s, alice, { result: "fail" });
    assert.equal(bad.status, 400);
    assert.equal(await errorCode(bad), "invalid_request");
    assert.equal(directorySql(s).exec("SELECT COUNT(*) AS n FROM funnel_events WHERE event = 'selftest'").toArray()[0]!.n, 0);

    for (let i = 0; i < 20; i++) assert.equal((await report(s, alice, { result: "pass" })).status, 202);
    const limited = await report(s, alice, { result: "pass" });
    assert.equal(limited.status, 429);
  });
});
