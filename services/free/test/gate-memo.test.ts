import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, NOW, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { policyOf } from "../src/queue.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { GATE_MEMO_TTL_MS } = await import("../src/directory-object.js");

/**
 * ENG-1180: gate() memoises its read-only sub-results (overrides, spend, provider spend + model
 * week spend, recentlyOk) per DirectoryObject instance for at most 2 s (Ash, 30 Dec). The memo is
 * dropped as soon as the DO has written anything (SQLite total_changes), and blocks, cooldowns and
 * the caller's person state are never memoised: they are read on every call.
 */

type SqlSpy = { overrides: number; cooldown: number; recentlyOk: number; paused: number; person: number };

/** Count the SQL statements gate() runs by kind, through the fake directory's own sql object. */
function spySql(service: Service): SqlSpy {
  const dir = service.directory();
  const sql = dir.ctx.storage.sql as { exec: (query: string, ...bindings: unknown[]) => unknown };
  const counts: SqlSpy = { overrides: 0, cooldown: 0, recentlyOk: 0, paused: 0, person: 0 };
  const real = sql.exec.bind(sql);
  sql.exec = (query: string, ...bindings: unknown[]) => {
    if (query.includes("LIKE 'override:%'")) counts.overrides++;
    else if (query.includes("LIKE 'cooldown:%'")) counts.cooldown++;
    else if (query.includes("FROM upstream_last_ok")) counts.recentlyOk++;
    else if (query.includes("key = 'paused'")) counts.paused++;
    else if (query.includes("FROM people WHERE github_id")) counts.person++;
    return real(query, ...bindings);
  };
  return counts;
}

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
    assert.equal(spy.overrides, 1, "while the read-only sub-results came from the memo");
  });

  it("drops the memo as soon as the DO has written anything (SQLite total_changes)", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    await dir.gate(at + 100);
    assert.equal(spy.overrides, 1, "memo hit before the write");
    // An override write from the DO itself (updateOverrides) must leave the next gate() fresh.
    await dir.updateOverrides([{ key: "providerStatus.openrouter", value: "paused" }], { githubId: 1, login: "admin", now: at + 150 });
    spy.overrides = 0; // updateOverrides itself reads the overrides; count only the next gate()
    const gate = await dir.gate(at + 200);
    assert.equal(spy.overrides, 1, "the write dropped the memo, so overrides were read again");
    assert.equal(gate.overrides["providerStatus.openrouter"], "paused", "the gate sees the override written a moment ago");
  });

  it("drops the memo after a recordRequest write (the hot path write)", async () => {
    const service = await createService();
    const dir = service.directory();
    const spy = spySql(service);
    const at = NOW;
    await dir.gate(at);
    assert.equal(spy.overrides, 1);
    // recordRequest writes the request row and the spend rollups: spend must be re-read next gate.
    await dir.recordRequest({
      githubId: 100,
      isAdmin: false,
      at,
      model: "deepseek/deepseek-v4.1-flash-1214",
      promptTokens: 1000,
      completionTokens: 100,
      cachedTokens: 0,
      chargedTokens: 100,
      costUsd: 0.01,
      status: "ok",
      latencyMs: 50,
      paid: false,
    });
    await dir.gate(at + 100);
    assert.equal(spy.overrides, 2, "the recordRequest write dropped the memo");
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
