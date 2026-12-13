import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { autoUpdateBeforeAgent } from "./cli.js";
import type { AutoUpdateDeps } from "./laptop/self-update.js";

// Importing ./cli.js has no side effects: main() is only run by bin/directionallylocal.mjs.

const tty = { isTTY: true };
const notTty = { isTTY: false };

function capture() {
  let out = "";
  let err = "";
  return {
    out: (text: string) => { out += text; },
    err: (text: string) => { err += text; },
    outText: () => out,
    errText: () => err,
  };
}

describe("autoUpdateBeforeAgent", () => {
  it("skips dl update itself", async () => {
    const io = capture();
    let calls = 0;
    const result = await autoUpdateBeforeAgent("update", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      autoUpdate: async () => { calls++; return "updated"; },
    });
    assert.equal(result, "skipped");
    assert.equal(calls, 0);
  });

  it("skips when stdin isn't a terminal", async () => {
    const io = capture();
    let calls = 0;
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: notTty,
      stderr: tty,
      current: "0.16.0",
      autoUpdate: async () => { calls++; return "updated"; },
    });
    assert.equal(result, "skipped");
    assert.equal(calls, 0);
  });

  it("skips when stderr isn't a terminal", async () => {
    const io = capture();
    let calls = 0;
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: notTty,
      current: "0.16.0",
      autoUpdate: async () => { calls++; return "updated"; },
    });
    assert.equal(result, "skipped");
    assert.equal(calls, 0);
  });

  it("checks for a newer dl before an agent starts", async () => {
    const io = capture();
    const seen: AutoUpdateDeps[] = [];
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      install: async () => 0,
      autoUpdate: async (deps) => { seen.push(deps); return "current"; },
    });
    assert.equal(result, "current");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.current, "0.16.0");
    assert.equal(await seen[0]!.latest(), "0.17.0");
    assert.equal(typeof seen[0]!.install, "function");
  });

  it("says the update on stderr before installing, exactly once", async () => {
    const io = capture();
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      install: async () => 0,
      autoUpdate: async (deps) => {
        await deps.latest();
        await deps.install();
        return "updated";
      },
    });
    assert.equal(result, "updated");
    const lines = io.errText().split("\n").filter((line) => line.trim() !== "");
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /auto/);
    assert.equal(io.outText(), "");
  });

  it("resolves failed when the update throws", async () => {
    const io = capture();
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      autoUpdate: async () => { throw new Error("boom"); },
    });
    assert.equal(result, "failed");
  });

  it("says the automatic update failed, after the line it promised it", async () => {
    const io = capture();
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      install: async () => 7,
      autoUpdate: async (deps) => {
        await deps.latest();
        await deps.install();
        return "failed";
      },
    });
    assert.equal(result, "failed");
    const lines = io.errText().split("\n").filter((line) => line.trim() !== "");
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /dl 0\.16\.0 → 0\.17\.0 \(auto\)/);
    assert.match(lines[1]!, /failed; run dl update/);
  });
});
