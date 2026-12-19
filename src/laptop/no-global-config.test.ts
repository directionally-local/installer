import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { claudeCommand, type ClaudeDeps } from "./claude.js";
import { codexCommand } from "./codex.js";
import { FREE_TIER_MODELS, opencodeCommand, type OpencodeDeps } from "./opencode.js";
import { piCommand, type PiDeps } from "./pi.js";
import { t3OpenCommand, type T3SetupDeps } from "./t3-setup.js";
import type { DlKey } from "./dl-key.js";
import type { LaunchDeps } from "./harness-launch.js";

const ORIGIN = "https://free.test";
const KEY = `dlh_100_abcdefabcdef_${"s".repeat(43)}`;

/** The three files a command must never touch: Claude Code's, Codex's and the shell's. */
const GLOBAL_FILES = [join(".claude", "settings.json"), join(".codex", "config.toml"), ".zshrc"] as const;

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => void (out += t), err: (t: string) => void (err += t) }, out: () => out, err: () => err };
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** A fake service: mints a key per harness, lists models, takes events, refreshes and revokes. */
function fakeService() {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers).entries()), body });
    if (url.endsWith("/v1/harness-keys")) {
      return Response.json({ id: "abcdefabcdef", key: KEY, harness: body?.harness, expiresAt: "x", ttlSeconds: 900, otherHarnessShare: 1 }, { status: 201 });
    }
    if (url.endsWith("/v1/models")) {
      return Response.json({ object: "list", data: FREE_TIER_MODELS.map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) });
    }
    if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
    return Response.json({ ok: true });
  };
  return { calls, fetch };
}

/** A fake agent binary: records how it was started and exits 0. */
function fakeSpawn() {
  const started: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  const spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    started.push({ command, args, options });
    const child = new EventEmitter() as ChildProcess;
    (child as unknown as { kill: () => boolean }).kill = () => true;
    setImmediate(() => child.emit("exit", 0, null));
    return child;
  };
  return { started, spawn };
}

const token = async () => ({ ok: true as const, origin: ORIGIN, accessToken: "<redacted>" });
const signIn = async () => {
  throw new Error("no sign-in expected");
};
const timers = { setInterval: () => ({}), clearInterval: () => undefined, onSignal: () => () => undefined, terminal: false };

function claudeDeps(home: string, project: string): ClaudeDeps {
  return { env: { PATH: "/usr/bin", HOME: home }, cwd: project, findClaude: async () => "/usr/local/bin/claude", token, signIn, fetch: fakeService().fetch, spawn: fakeSpawn().spawn, ...timers };
}

function opencodeDeps(home: string): OpencodeDeps {
  return { env: { PATH: "/usr/bin", HOME: home }, find: async () => "/usr/local/bin/opencode", version: async () => "2.3.1\n", token, signIn, fetch: fakeService().fetch, spawn: fakeSpawn().spawn, ...timers };
}

function codexDeps(home: string): LaunchDeps {
  return { env: { PATH: "/usr/bin", HOME: home }, find: async () => "/usr/local/bin/codex", token, signIn, fetch: fakeService().fetch, spawn: fakeSpawn().spawn, ...timers };
}

function piDeps(home: string, tmp: string): PiDeps {
  return { env: { PATH: "/usr/bin", HOME: home }, find: async () => "/usr/local/bin/pi", token, signIn, tmp, fetch: fakeService().fetch, spawn: fakeSpawn().spawn, ...timers };
}

function t3Deps(home: string, scratch: string): T3SetupDeps {
  const key: DlKey = { key: KEY, baseUrl: ORIGIN, anthropicBaseUrl: `${ORIGIN}/anthropic`, savedAt: new Date(0).toISOString() };
  return {
    env: { PATH: "/usr/bin", HOME: home },
    t3Settings: join(scratch, "t3", "userdata", "settings.json"),
    statePath: join(scratch, "t3-setup.json"),
    platform: "darwin",
    readDlKey: async () => key,
    fetch: async (url) => {
      assert.equal(url, ORIGIN + "/v1/me");
      return new Response(null, { status: 200 });
    },
    models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
    // "open -Ra" finds the app and "open -a" opens it; nothing else is running.
    run: async (command) => ({ code: command === "open" ? 0 : 1, stdout: "" }),
    sleep: async () => undefined,
    pidAlive: () => false,
  };
}

interface CommandCase {
  name: string;
  run: (home: string, scratch: string) => Promise<{ code: number; err: string }>;
}

const runWith = async (run: (io: { out: (t: string) => void; err: (t: string) => void }) => Promise<number>) => {
  const out = capture();
  const code = await run(out.io);
  return { code, err: out.err() };
};

const COMMANDS: CommandCase[] = [
  { name: "claude", run: (home, scratch) => runWith((io) => claudeCommand([], io, claudeDeps(home, join(scratch, "project")))) },
  { name: "opencode", run: (home) => runWith((io) => opencodeCommand([], io, opencodeDeps(home))) },
  { name: "codex", run: (home) => runWith((io) => codexCommand([], io, codexDeps(home))) },
  { name: "pi", run: (home, scratch) => runWith((io) => piCommand([], io, piDeps(home, join(scratch, "tmp")))) },
  { name: "t3", run: (home, scratch) => runWith((io) => t3OpenCommand([], io, t3Deps(home, scratch))) },
];

describe("dl never writes global claude/codex config", () => {
  const cleanup: string[] = [];
  after(() => {
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  });

  for (const command of COMMANDS) {
    it(`${command.name} leaves ~/.claude/settings.json, ~/.codex/config.toml and ~/.zshrc byte-identical`, async () => {
      // A fresh HOME per command, so one run can't mask another's write.
      const home = mkdtempSync(join(tmpdir(), `dl-${command.name}-home-`));
      const scratch = mkdtempSync(join(tmpdir(), `dl-${command.name}-scratch-`));
      cleanup.push(home, scratch);
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(join(scratch, "project"), { recursive: true });
      mkdirSync(join(scratch, "tmp"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.json"), '{"theme":"dark"}\n');
      writeFileSync(join(home, ".codex", "config.toml"), 'model = "o3"\n');
      writeFileSync(join(home, ".zshrc"), "export FOO=1\n");
      const before = new Map(GLOBAL_FILES.map((rel) => [rel, readFileSync(join(home, rel))]));

      const { code, err } = await command.run(home, scratch);
      assert.equal(code, 0, `${command.name} exited ${code}: ${err}`);

      for (const rel of GLOBAL_FILES) {
        assert.ok(existsSync(join(home, rel)), `${command.name} removed ~/${rel}`);
        assert.deepEqual(readFileSync(join(home, rel)), before.get(rel), `${command.name} changed ~/${rel}`);
      }
    });
  }
});
