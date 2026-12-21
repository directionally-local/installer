import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FREE_SPEED_LINE, freeSpeedDue, freeSpeedLine } from "./free-speed.js";
import { readAgentHistory } from "./router.js";

const KEY = { key: "dl_sk_test", baseUrl: "https://api.example" };
const NOW = new Date("2026-12-21T12:00:00Z");

function fakeFetch(plan: string | undefined, status = 200) {
  return async (url: string) => {
    if (!url.endsWith("/v1/me")) return new Response(null, { status: 200 });
    if (status !== 200) return new Response(null, { status });
    return new Response(JSON.stringify(plan === undefined ? {} : { plan }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

describe("freeSpeedDue", () => {
  it("is due for Free when never shown", () => {
    assert.equal(freeSpeedDue("free", undefined, NOW), true);
  });

  it("is not due for Free when shown the same UTC day", () => {
    assert.equal(freeSpeedDue("free", "2026-12-21T00:00:01Z", NOW), false);
    assert.equal(freeSpeedDue("free", "2026-12-21T23:59:59Z", NOW), false);
  });

  it("is due for Free when shown on a previous UTC day", () => {
    assert.equal(freeSpeedDue("free", "2026-12-20T23:59:59Z", NOW), true);
  });

  it("normalises case and whitespace", () => {
    assert.equal(freeSpeedDue(" Free ", undefined, NOW), true);
    assert.equal(freeSpeedDue("FREE", undefined, NOW), true);
  });

  it("is never due for paid plans", () => {
    for (const plan of ["starter", "plus", "max", "pro", "fast20", "fast"]) {
      assert.equal(freeSpeedDue(plan, undefined, NOW), false, plan);
    }
  });

  it("is never due for missing or empty plans", () => {
    for (const plan of [null, undefined, "", "   "]) {
      assert.equal(freeSpeedDue(plan, undefined, NOW), false, String(plan));
    }
  });

  it("is due when the shown time is unparseable", () => {
    assert.equal(freeSpeedDue("free", "not-a-date", NOW), true);
  });
});

describe("freeSpeedLine", () => {
  it("returns the line for Free when not shown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-free-speed-"));
    const line = await freeSpeedLine(KEY, { fetch: fakeFetch("free"), historyPath: join(dir, "agents.json"), now: () => NOW });
    assert.equal(line, FREE_SPEED_LINE);
  });

  it("returns undefined when already shown today", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-free-speed-"));
    const path = join(dir, "agents.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, JSON.stringify({ version: 1, used: {}, freeSpeedShown: "2026-12-21T01:00:00Z" }));
    const line = await freeSpeedLine(KEY, { fetch: fakeFetch("free"), historyPath: path, now: () => NOW });
    assert.equal(line, undefined);
  });

  it("returns undefined for paid plans", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-free-speed-"));
    for (const plan of ["starter", "plus", "pro", "fast20"]) {
      const line = await freeSpeedLine(KEY, { fetch: fakeFetch(plan), historyPath: join(dir, "agents.json"), now: () => NOW });
      assert.equal(line, undefined, plan);
    }
  });

  it("returns undefined when fetch throws, is non-200, or returns bad json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-free-speed-"));
    const path = join(dir, "agents.json");
    const throwing = async () => { throw new Error("network down"); };
    assert.equal(await freeSpeedLine(KEY, { fetch: throwing, historyPath: path, now: () => NOW }), undefined);
    assert.equal(await freeSpeedLine(KEY, { fetch: fakeFetch("free", 500), historyPath: path, now: () => NOW }), undefined);
    const badJson = async () => new Response("not json", { status: 200 });
    assert.equal(await freeSpeedLine(KEY, { fetch: badJson, historyPath: path, now: () => NOW }), undefined);
  });

  it("does not write the history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-free-speed-"));
    const path = join(dir, "agents.json");
    const line = await freeSpeedLine(KEY, { fetch: fakeFetch("free"), historyPath: path, now: () => NOW });
    assert.equal(line, FREE_SPEED_LINE);
    await assert.rejects(readFile(path, "utf8"));
    assert.equal((await readAgentHistory(path)).freeSpeedShown, undefined);
  });
});
