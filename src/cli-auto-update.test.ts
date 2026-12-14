import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { autoUpdateBeforeAgent } from "./cli.js";
import { PERMISSION_BACKOFF_MS, type AutoUpdateDeps, type InstallerRun } from "./laptop/self-update.js";

// Importing ./cli.js has no side effects: main() is only run by bin/directionallylocal.mjs.

const tty = { isTTY: true };
const notTty = { isTTY: false };
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

const dirs: string[] = [];
function stateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "dl-cli-auto-update-"));
  dirs.push(dir);
  return join(dir, "auto-update.json");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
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

  it("skips the server form, which would ask for sudo and run dl up", async () => {
    const io = capture();
    let latestCalls = 0;
    let installCalls = 0;
    const file = stateFile();
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      cmd: "curl -fsSL https://dl.new | sudo sh",
      latest: async () => { latestCalls++; return "0.17.0"; },
      install: async () => { installCalls++; return { code: 0, output: [] }; },
      stateFile: file,
    });
    assert.equal(result, "skipped");
    assert.equal(latestCalls, 0);
    assert.equal(installCalls, 0);
    assert.equal(existsSync(file), false);
    assert.equal(io.outText(), "");
    assert.equal(io.errText(), "");
  });

  it("updates from npm and from the user-level script", async () => {
    for (const cmd of ["npm install -g directionallylocal", "curl -fsSL https://dl.new/install.sh | sh"]) {
      const io = capture();
      let installs = 0;
      const result = await autoUpdateBeforeAgent("claude", io, {
        stdin: tty,
        stderr: tty,
        current: "0.16.0",
        cmd,
        latest: async () => "0.17.0",
        install: async () => { installs++; return { code: 0, output: [] }; },
        autoUpdate: async (deps) => { await deps.latest(); await deps.install(); return "updated"; },
      });
      assert.equal(result, "updated");
      assert.equal(installs, 1);
    }
  });

  it("checks before the picker renders for a bare dl", async () => {
    const io = capture();
    let calls = 0;
    const result = await autoUpdateBeforeAgent("dl", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      autoUpdate: async () => { calls++; return "current"; },
    });
    assert.equal(result, "current");
    assert.equal(calls, 1);
  });

  it("checks for a newer dl before an agent starts", async () => {
    const io = capture();
    const seen: AutoUpdateDeps[] = [];
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      install: async () => ({ code: 0, output: [] }),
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
      install: async () => ({ code: 0, output: [] }),
      autoUpdate: async (deps) => {
        await deps.latest();
        await deps.install();
        return "updated";
      },
    });
    assert.equal(result, "updated");
    const said = lines(io.errText());
    assert.equal(said.length, 1);
    assert.match(said[0]!, /dl 0\.16\.0 → 0\.17\.0 \(auto; takes effect next launch\)$/);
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
      install: async () => ({ code: 7, output: [] }),
      autoUpdate: async (deps) => {
        await deps.latest();
        await deps.install();
        return "failed";
      },
    });
    assert.equal(result, "failed");
    const said = lines(io.errText());
    assert.equal(said.length, 2);
    assert.match(said[0]!, /dl 0\.16\.0 → 0\.17\.0 \(auto; takes effect next launch\)/);
    assert.match(said[1]!, /failed; run dl update/);
  });

  it("says permission denied when the installer couldn't write", async () => {
    const io = capture();
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      install: async () => ({ code: 1, output: ["npm ERR! code EACCES"] }),
      autoUpdate: async (deps) => {
        await deps.latest();
        await deps.install();
        return "failed";
      },
    });
    assert.equal(result, "failed");
    const said = lines(io.errText());
    assert.equal(said.length, 2);
    assert.match(said[1]!, /failed \(permission denied\); run dl update/);
  });

  it("says the installer's last line when it failed for another reason", async () => {
    const io = capture();
    const result = await autoUpdateBeforeAgent("claude", io, {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      install: async () => ({ code: 1, output: ["npm ERR! network", "npm ERR! network request failed"] }),
      autoUpdate: async (deps) => {
        await deps.latest();
        await deps.install();
        return "failed";
      },
    });
    assert.equal(result, "failed");
    const said = lines(io.errText());
    assert.equal(said.length, 2);
    assert.match(said[1]!, /failed \(npm ERR! network request failed\); run dl update/);
  });

  it("reports a real install failure in one line and backs off for a week", async () => {
    const io = capture();
    const file = stateFile();
    let latestCalls = 0;
    const deps = {
      stdin: tty,
      stderr: tty,
      current: "0.16.0",
      latest: async () => "0.17.0",
      cmd: "npm install -g directionallylocal",
      dlUpdateDeps: {
        latest: async () => { latestCalls++; return "0.17.0"; },
        command: "npm install -g directionallylocal",
        runInstaller: async (_run: InstallerRun, line: (text: string) => void) => {
          line("npm ERR! code EACCES");
          line("npm ERR! syscall mkdir");
          return 1;
        },
      },
      stateFile: file,
      now: () => NOW,
      // A real CI run sets CI=true, which (rightly) skips: the check itself is not under test here.
      env: {},
    };
    assert.equal(await autoUpdateBeforeAgent("claude", io, deps), "failed");
    const said = lines(io.errText());
    assert.equal(said.length, 2);
    assert.equal(io.outText(), "");
    assert.match(said[1]!, /failed \(permission denied\); run dl update/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { checkedAt: NOW, latest: "0.17.0", failedUntil: NOW + PERMISSION_BACKOFF_MS });
    // A day later: still backing off, and npm isn't asked.
    assert.equal(await autoUpdateBeforeAgent("claude", io, { ...deps, now: () => NOW + DAY }), "skipped");
    assert.equal(latestCalls, 1);
  });
});
