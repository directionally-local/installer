import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, NOW, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { policyOf } from "../src/queue.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { GATE_MEMO_TTL_MS } = await import("../src/directory-object.js");

/**
 * ENG-1180: gate() memoises its read-only sub-results (overrides, spend, provider spend + model
 * week spend, recentlyOk) per DirectoryObject instance for at most 2 s (Ash, 30 Dec).
 * - overrides are dropped at once when the overrides store is written (generation counter bumped
 *   by updateOverrides / setPaused / applyAutoPause / the model-id migration);
 * - spend and recentlyOk rely on the 2 s TTL alone, so a recordRequest between two gate() calls
 *   does not clear the memo (Ash review: every request runs recordRequest, so dropping on any
 *   write made the memo a near no-op under load);
 * - pauses, cooldowns and the caller's person state are never memoised: read on every call;
 * - one hit/miss line a minute for the canary logs.
 */

type SqlSpy = { overrides: number; cooldown: number; recentlyOk: number; paused: number; person: number; spend: number };

/** Count the SQL statements gate() runs by kind, through the fake directory's own sql object. */
function spySql(service: Service): SqlSpy {
  const dir = service.directory();
  const sql = dir.ctx.storage.sql as { exec: (query: string, ...bindings: unknown[]) => unknown };
  const counts: SqlSpy = { overrides: 0, cooldown: 0, recentlyOk: 0, paused: 0, person: 0, spend: 0 };
  const real = sql.exec.bind(sql);
  sql.exec = (query: string, ...bindings: unknown[]) => {
    if (query.includes("LIKE 'override:%'")) counts.overrides++;
    else if (query.includes("LIKE 'cooldown:%'")) counts.cooldown++;
    else if (query.includes("FROM upstream_last_ok")) counts.recentlyOk++;
    else if (query.includes("key = 'paused'")) counts.paused++;
    else if (query.includes("FROM people WHERE github_id")) counts.person++;
    else if (query.includes("SELECT * FROM spend_weeks")) counts.spend++;
    return real(query, ...bindings);
  };
  return counts;
}

const request = (at: number, costUsd: number) => ({
  githubId: 100,
  isAdmin: false,
  at,
  model: "deepseek/deepseek-v4.1-flash-1214",
  promptTokens: 1000,
  completionTokens: 100,
  cachedTokens: 0,
  chargedTokens: 100,
  costUsd,
  status: "ok",
  latencyMs: 50,
  paid: false,
});

describe("ENG-1180 gate() instance memo", () => {
  it("reuses the read-only gate() sub-results inside the 2 s window and re-reads them after it", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    assert.equal(spy.overrides, 1, "first gate reads the overrides");
    assert.equal(spy.recentlyOk, 1, "first gate reads recentlyOk");
    await dir.gate(at + GATE_MEMO_TTL_MS - 1);
    assert.equal(spy.overrides, 1, "second gate inside 2 s reuses the memoised overrides");
    assert.equal(spy.recentlyOk, 1, "second gate inside 2 s reuses the memoised recentlyOk");
    await dir.gate(at + GATE_MEMO_TTL_MS);
    assert.equal(spy.overrides, 2, "after 2 s the overrides are read again");
    assert.equal(spy.recentlyOk, 2, "after 2 s recentlyOk is read again");
  });

  it("still hits the memo across an interleaved recordRequest within 2 s (Ash review)", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    assert.equal(spy.spend, 1, "first gate reads the spend rollup");
    // Every request settles into recordRequest (the hot-path write): the memo must not be
    // cleared by it — spend/recentlyOk rely on the 2 s TTL.
    await dir.recordRequest(request(at, 0.01));
    const before = { ...spy };
    await dir.gate(at + 500);
    assert.equal(spy.overrides, before.overrides, "overrides came from the memo after the recordRequest");
    assert.equal(spy.spend, before.spend, "spend came from the memo after the recordRequest (TTL, not write-drop)");
    assert.equal(spy.recentlyOk, before.recentlyOk, "recentlyOk came from the memo after the recordRequest");
  });

  it("sees an override write on the very next gate() (generation counter, no TTL wait)", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    await dir.gate(at + 100);
    assert.equal(spy.overrides, 1, "memo hit before the write");
    await dir.updateOverrides([{ key: "providerStatus.openrouter", value: "paused" }], { githubId: 1, login: "admin", now: at + 150 });
    spy.overrides = 0; // updateOverrides itself reads the overrides; count only the next gate()
    const gate = await dir.gate(at + 200);
    assert.equal(spy.overrides, 1, "the override write bumped the generation, so the next gate() re-read the overrides");
    assert.equal(gate.overrides["providerStatus.openrouter"], "paused", "the next gate() sees the override written a moment ago");
    // A later override write is seen the same way.
    await dir.updateOverrides([{ key: "providerStatus.openrouter", value: undefined }], { githubId: 1, login: "admin", now: at + 250 });
    spy.overrides = 0;
    const cleared = await dir.gate(at + 300);
    assert.equal(spy.overrides, 1, "clearing an override is seen on the next gate() too");
    assert.equal(cleared.overrides["providerStatus.openrouter"], undefined);
  });

  it("refreshes spend after 2 s even without a write (TTL)", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    const before = (await dir.gate(at + 500)).totalUsd;
    assert.equal(spy.spend, 1, "inside 2 s the memo serves the spend");
    // A recordRequest inside the window is not seen by the memo (up to 2 s of spend drift on the
    // global caps is accepted, Ash review); after 2 s the spend is re-read.
    await dir.recordRequest(request(at, 1.5));
    const afterWrite = spy.spend;
    await dir.gate(at + 900);
    assert.equal(spy.spend, afterWrite, "still inside 2 s the memo serves the old spend");
    await dir.gate(at + GATE_MEMO_TTL_MS);
    assert.equal(spy.spend, afterWrite + 1, "after 2 s the spend rollup is read again");
    void before;
  });

  it("never memoises cooldowns, the pause switch or the caller's person record", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    const policy = policyOf(readFreeConfig(service.env as unknown as Record<string, unknown>));
    // The first gate with a policy runs the weekly queue (a one-off write); memoise after that.
    await dir.gate(at, policy, 100);
    spy.overrides = 0; spy.cooldown = 0; spy.paused = 0; spy.person = 0; spy.recentlyOk = 0;
    await dir.gate(at + 100, policy, 100);
    await dir.gate(at + 200, policy, 100);
    assert.equal(spy.cooldown, 2, "cooldowns are read on every call");
    assert.equal(spy.paused, 2, "the pause switch is read on every call");
    assert.equal(spy.person, 2, "the caller's person record is read on every call");
    assert.equal(spy.overrides, 0, "while the overrides came from the memo (no override query)");
  });

  it("a paused write (setPaused, a config write) drops the memoised overrides", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    await dir.setPaused(true);
    spy.overrides = 0;
    const gate = await dir.gate(at + 100);
    assert.equal(spy.overrides, 1, "setPaused bumped the overrides generation; the next gate() re-read the overrides");
    assert.equal(gate.paused, true);
  });

  it("logs one gate memo hit/miss line a minute (no per-request logging)", async () => {
    const service = await createService();
    const dir = service.directory();
    const logs: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith("gate memo ")) logs.push(args[0]);
      else realLog(...args);
    };
    try {
      const minute = Math.floor(NOW / 60_000) * 60_000;
      await dir.gate(minute + 100); // miss: cold memo
      await dir.gate(minute + 200); // hit
      await dir.gate(minute + 300); // hit
      assert.equal(logs.length, 0, "nothing logged inside the minute");
      await dir.gate(minute + 60_000 + 100); // the next minute closes the tally line
      assert.equal(logs.length, 1, "one line when the minute rolls over");
      assert.match(logs[0]!, /^gate memo \d{4}-\d\d-\d\dT\d\d:\d\dZ calls=3 hits=2 misses=1$/);
    } finally {
      console.log = realLog;
    }
  });

  it("a clock that goes backwards never hits the memo", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    await dir.gate(NOW);
    await dir.gate(NOW - 1);
    assert.equal(spy.overrides, 2, "a backwards clock re-reads the overrides");
  });
});
