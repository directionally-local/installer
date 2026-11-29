import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { agentStdio, spawnAgent, type TerminalProbe } from "./agent-stdio.js";

const ALIAS = 0x200_0000; // /dev/tty (2,0)
const PTY = 0x1000_0003; // /dev/ttys003

/** A Mac whose fds 0-2 are on the given devices; records what was opened and closed. */
function mac(fds: Array<number | undefined>, overrides: Partial<TerminalProbe> = {}) {
  const log: string[] = [];
  const probe: TerminalProbe = {
    platform: "darwin",
    deviceOf: (fd) => fds[fd],
    deviceAt: (path) => ({ "/dev/tty": ALIAS, "/dev/ttys003": PTY, "/dev/ttys004": PTY + 1 } as Record<string, number>)[path],
    isatty: (fd) => fds[fd] !== undefined,
    devices: () => ["null", "tty", "ttys004", "ttys003"],
    controllingTerminal: () => "ttys003",
    open: (path) => { log.push(`open ${path}`); return 42; },
    close: (fd) => { log.push(`close ${fd}`); },
    ...overrides,
  };
  return { probe, log };
}

test("on macOS, stdin opened through /dev/tty goes to the agent as the terminal's real device", () => {
  const { probe, log } = mac([ALIAS, PTY, PTY]);
  const terminal = agentStdio("inherit", probe);
  assert.deepEqual(terminal.stdio, [42, "inherit", "inherit"]);
  assert.deepEqual(log, ["open /dev/ttys003"]);
  terminal.release();
  terminal.release();
  assert.deepEqual(log, ["open /dev/ttys003", "close 42"]);
});

test("every inherited /dev/tty is swapped, and a pipe dl reads stays a pipe", () => {
  const { probe } = mac([ALIAS, ALIAS, ALIAS]);
  assert.deepEqual(agentStdio("inherit", probe).stdio, [42, 42, 42]);
  assert.deepEqual(agentStdio(["inherit", "pipe", "inherit"], probe).stdio, [42, "pipe", 42]);
});

test("a real terminal, a pipe or a file is passed exactly as before", () => {
  for (const fds of [[PTY, PTY, PTY], [undefined, PTY, PTY], [undefined, undefined, undefined]]) {
    const { probe, log } = mac(fds);
    assert.equal(agentStdio("inherit", probe).stdio, "inherit");
    assert.deepEqual(agentStdio(["inherit", "pipe", "inherit"], probe).stdio, ["inherit", "pipe", "inherit"]);
    assert.deepEqual(log, []);
  }
});

test("Linux is never touched, /dev/tty or not", () => {
  const { probe, log } = mac([ALIAS, ALIAS, ALIAS], { platform: "linux" });
  assert.equal(agentStdio("inherit", probe).stdio, "inherit");
  assert.deepEqual(log, []);
});

test("without ps, the real name comes from stdout or stderr", () => {
  const { probe, log } = mac([ALIAS, PTY, PTY], { controllingTerminal: () => undefined });
  assert.deepEqual(agentStdio("inherit", probe).stdio, [42, "inherit", "inherit"]);
  assert.deepEqual(log, ["open /dev/ttys003"]);
});

test("when the real terminal can't be found or opened, the agent gets what it got before", () => {
  const unknown = mac([ALIAS, ALIAS, ALIAS], { controllingTerminal: () => undefined });
  assert.equal(agentStdio("inherit", unknown.probe).stdio, "inherit");
  const refused = mac([ALIAS, PTY, PTY], { open: () => { throw new Error("EACCES"); } });
  assert.equal(agentStdio("inherit", refused.probe).stdio, "inherit");
  // ps naming /dev/tty itself is no better.
  const self = mac([ALIAS, ALIAS, ALIAS], { controllingTerminal: () => "tty" });
  assert.equal(agentStdio("inherit", self.probe).stdio, "inherit");
});

test("spawnAgent opens the terminal before spawning and closes dl's copy right after", () => {
  const { probe, log } = mac([ALIAS, PTY, PTY]);
  const fake = {} as ChildProcess;
  let seen: SpawnOptions | undefined;
  const child = spawnAgent("claude", ["--x"], { stdio: "inherit", env: { A: "1" } }, (command, args, options) => {
    log.push(`spawn ${command} ${args.join(" ")}`);
    seen = options;
    return fake;
  }, probe);
  assert.equal(child, fake);
  assert.deepEqual(seen, { env: { A: "1" }, stdio: [42, "inherit", "inherit"] });
  assert.deepEqual(log, ["open /dev/ttys003", "spawn claude --x", "close 42"]);
});

test("spawnAgent closes the terminal even when spawn throws", () => {
  const { probe, log } = mac([ALIAS, PTY, PTY]);
  assert.throws(() => spawnAgent("claude", [], {}, () => { throw new Error("ENOENT"); }, probe), /ENOENT/);
  assert.deepEqual(log, ["open /dev/ttys003", "close 42"]);
});
