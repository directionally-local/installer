import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions, type StdioOptions } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readdirSync, statSync } from "node:fs";
import { isatty } from "node:tty";

/**
 * The terminal handed to a coding agent dl starts (Claude Code, OpenCode, Autopilot…).
 *
 * On macOS, `/dev/tty` is only an alias for the controlling terminal, and kqueue refuses to
 * watch a file opened through it (EINVAL). Claude Code runs on Bun, which watches stdin with
 * kqueue, so it dies at launch with "EINVAL: invalid argument, kqueue" when its stdin is that
 * alias. That is what dl's stdin is when the installer starts it (`dl </dev/tty` under
 * `curl … | sh`, where stdin is the script) and whenever someone runs `dl </dev/tty`.
 * (oven-sh/bun#24158; Node's libuv falls back to select() there, so dl itself is fine.)
 *
 * So before an agent starts, each of stdin, stdout and stderr that would be inherited and is
 * the alias is swapped for the same terminal opened by its real name (/dev/ttys003). Everything
 * else (Linux, a real device, a pipe, a file) is passed exactly as before.
 */

export interface TerminalProbe {
  platform: NodeJS.Platform;
  /** The device number of the file open on `fd`, when it is a character device. */
  deviceOf(fd: number): number | undefined;
  /** The device number of the character device at `path`. */
  deviceAt(path: string): number | undefined;
  isatty(fd: number): boolean;
  /** Names in /dev. */
  devices(): string[];
  /** The controlling terminal's name (`ttys003`), from ps. */
  controllingTerminal(): string | undefined;
  open(path: string): number;
  close(fd: number): void;
}

const realProbe: TerminalProbe = {
  platform: process.platform,
  deviceOf: (fd) => {
    try {
      const stat = fstatSync(fd);
      return stat.isCharacterDevice() ? stat.rdev : undefined;
    } catch {
      return undefined;
    }
  },
  deviceAt: (path) => {
    try {
      const stat = statSync(path);
      return stat.isCharacterDevice() ? stat.rdev : undefined;
    } catch {
      return undefined;
    }
  },
  isatty: (fd) => isatty(fd),
  devices: () => {
    try {
      return readdirSync("/dev");
    } catch {
      return [];
    }
  },
  controllingTerminal: () => {
    try {
      const name = execFileSync("ps", ["-o", "tty=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      return /^[\w.]+$/.test(name) && name !== "??" ? name : undefined;
    } catch {
      return undefined;
    }
  },
  open: (path) => openSync(path, constants.O_RDWR | constants.O_NOCTTY),
  close: (fd) => closeSync(fd),
};

export interface AgentStdio {
  stdio: StdioOptions;
  /** Closes dl's copies of the terminal opened for the agent; call once it has been spawned. */
  release(): void;
}

/** The real name of the controlling terminal (`/dev/ttys003`), or undefined when it can't be told. */
export function realTerminal(probe: TerminalProbe, alias: number): string | undefined {
  const usable = (path: string) => {
    const device = probe.deviceAt(path);
    return device !== undefined && device !== alias ? path : undefined;
  };
  // ps names the controlling terminal, the one /dev/tty stands for.
  const name = probe.controllingTerminal();
  const named = name ? usable(`/dev/${name}`) : undefined;
  if (named) return named;
  // Without ps: the terminal already open by its real name on stdin, stdout or stderr.
  for (const fd of [0, 1, 2]) {
    const device = probe.deviceOf(fd);
    if (device === undefined || device === alias || !probe.isatty(fd)) continue;
    const match = probe.devices().find((entry) => entry.startsWith("tty") && probe.deviceAt(`/dev/${entry}`) === device);
    if (match) return `/dev/${match}`;
  }
  return undefined;
}

/**
 * The stdio for an agent dl starts in this terminal: `stdio` ("inherit" or a three-entry array)
 * with any inherited /dev/tty alias swapped for the terminal's real device on macOS.
 */
export function agentStdio(stdio: "inherit" | readonly SpawnOptionsStdio[] = "inherit", probe: TerminalProbe = realProbe): AgentStdio {
  const wanted: SpawnOptionsStdio[] = stdio === "inherit" ? ["inherit", "inherit", "inherit"] : [...stdio];
  const unchanged: AgentStdio = { stdio: stdio === "inherit" ? "inherit" : wanted, release: () => undefined };
  if (probe.platform !== "darwin") return unchanged;
  const alias = probe.deviceAt("/dev/tty");
  if (alias === undefined) return unchanged;
  const swap = [0, 1, 2].filter((fd) => (wanted[fd] ?? "inherit") === "inherit" && probe.deviceOf(fd) === alias);
  if (swap.length === 0) return unchanged;
  const path = realTerminal(probe, alias);
  if (!path) return unchanged;
  let fd: number;
  try {
    fd = probe.open(path);
  } catch {
    return unchanged;
  }
  for (const index of swap) wanted[index] = fd;
  let open = true;
  return {
    stdio: wanted,
    release: () => {
      if (!open) return;
      open = false;
      try { probe.close(fd); } catch { /* already closed */ }
    },
  };
}

type SpawnOptionsStdio = "inherit" | "pipe" | "ignore" | number;
type Spawner = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/**
 * Starts an agent with the terminal passed through (agentStdio), then closes dl's copy of any
 * terminal it opened for it: the agent has its own from the moment spawn returns.
 */
export function spawnAgent(command: string, args: string[], options: Omit<SpawnOptions, "stdio"> & { stdio?: "inherit" | readonly SpawnOptionsStdio[] }, spawn: Spawner = nodeSpawn, probe?: TerminalProbe): ChildProcess {
  const { stdio, ...rest } = options;
  const terminal = agentStdio(stdio ?? "inherit", probe);
  try {
    return spawn(command, args, { ...rest, stdio: terminal.stdio });
  } finally {
    terminal.release();
  }
}
