import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { launchHarness, type HarnessLaunch } from "./harness-launch.js";

/** A fake agent process: records nothing, exits with `code` on the next tick. */
function fakeChild(code = 0): ChildProcess {
  const child = new EventEmitter() as EventEmitter & { kill: (signal?: string) => boolean };
  child.kill = () => true;
  setImmediate(() => child.emit("exit", code, null));
  return child as unknown as ChildProcess;
}

const SPEC: HarnessLaunch = {
  harness: "claude-code",
  command: "dl claude",
  product: "Claude Code",
  sessionPrefix: "dl-claude",
  missing: "install it",
  binaries: { posix: ["stub"], win32: ["stub"] },
  check: () => undefined,
  prepare: async () => ({ env: { PATH: "/x" }, args: ["--flag", "a b"], removed: [] }),
};

const DL_KEY = { key: "dl_sk_test", baseUrl: "https://api.example", anthropicBaseUrl: "https://api.example/anthropic", savedAt: "" };

describe("launchHarness on win32", () => {
  it("runs a .cmd shim through cmd.exe and registers only SIGINT", async () => {
    const calls: Array<{ command: string; args: string[]; options: { windowsVerbatimArguments?: boolean } }> = [];
    const signals: NodeJS.Signals[] = [];
    const io = { out: () => {}, err: () => {} };
    const code = await launchHarness(SPEC, [], io, {
      env: { PATH: "/x" },
      platform: "win32",
      find: async () => "C:\\tools\\stub.cmd",
      dlKey: async () => DL_KEY,
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return fakeChild();
      },
      onSignal: (signal) => {
        signals.push(signal);
        return () => {};
      },
      setInterval: () => ({ unref: () => {} }),
      clearInterval: () => {},
      terminal: false,
      stdoutIsTerminal: false,
    });

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call!.command.endsWith("cmd.exe"), call!.command);
    assert.deepEqual(call!.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.match(call!.args[3]!, /C:\\tools\\stub\.cmd/);
    assert.match(call!.args[3]!, /a b/);
    assert.equal(call!.options.windowsVerbatimArguments, true);
    assert.deepEqual(signals, ["SIGINT"]);
  });
});
