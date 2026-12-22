import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchHarness, type HarnessLaunch } from "./harness-launch.js";
import type { DlKey } from "./dl-key.js";
import { tryKeyLine } from "./try-key.js";
import { FREE_SPEED_LINE, freeSpeedLine } from "./free-speed.js";
import { readAgentHistory } from "./router.js";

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

/** Runs the shared flow on a fake agent, recording stdout and stderr. */
async function run(weekStatus: ((key: typeof DL_KEY) => Promise<string | undefined>) | undefined, args: string[] = [], spec: HarnessLaunch = SPEC, dlKey: DlKey = DL_KEY) {
  let out = "";
  let err = "";
  const code = await launchHarness(spec, args, { out: (text) => { out += text; }, err: (text) => { err += text; } }, {
    env: { PATH: "/x" },
    platform: "linux",
    find: async () => "/bin/stub",
    dlKey: async () => dlKey,
    fetch: async () => new Response(null, { status: 200 }),
    spawn: () => fakeChild(0),
    onSignal: () => () => {},
    setInterval: () => ({ unref: () => {} }),
    clearInterval: () => {},
    terminal: false,
    stdoutIsTerminal: false,
    ...(weekStatus ? { weekStatus } : {}),
  });
  return { code, out, err };
}

describe("launchHarness: variables left out", () => {
  it("on a dl key it says the agent runs on your dl plan, never the free tier", async () => {
    const { code, err } = await run(undefined, [], { ...SPEC, prepare: async () => ({ env: { PATH: "/x" }, args: [], removed: ["ANTHROPIC_BASE_URL"] }) });
    assert.equal(code, 0);
    assert.match(err, /not passing ANTHROPIC_BASE_URL to Claude Code for this session \(it runs on your dl plan\)/);
    assert.doesNotMatch(err, /free tier/);
  });

  it("on an unclaimed try key it says dl free: there is no plan yet", async () => {
    const { err } = await run(undefined, [], { ...SPEC, prepare: async () => ({ env: { PATH: "/x" }, args: [], removed: ["ANTHROPIC_BASE_URL"] }) }, { ...DL_KEY, unclaimed: true });
    assert.match(err, /\(it runs on dl free\)/);
  });
});

describe("launchHarness: experiment R1's line (ENG-478)", () => {
  const LINE = "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC";

  it("prints the line to stderr, never stdout", async () => {
    const { code, out, err } = await run(async () => LINE);
    assert.equal(code, 0);
    assert.match(err, /~240M DeepSeek tokens left this week · resets Mon 00:00 UTC/);
    assert.doesNotMatch(out, /DeepSeek tokens left/, "stdout stays clean for dl claude -p");
  });

  it("prints nothing for control", async () => {
    const { code, out, err } = await run(async () => undefined);
    assert.equal(code, 0);
    assert.doesNotMatch(err, /DeepSeek tokens left/);
    assert.doesNotMatch(out, /DeepSeek tokens left/);
  });

  it("a weekStatus that throws still launches the agent and keeps the exit code", async () => {
    const { code, out, err } = await run(async () => {
      throw new Error("boom");
    });
    assert.equal(code, 0);
    assert.doesNotMatch(err, /DeepSeek tokens left/);
    assert.doesNotMatch(out, /DeepSeek tokens left/);
  });

  it("reads the week alongside the agent's setup, never before it, and prints before the agent starts", async () => {
    // A read that takes a tick: if the launch waited on it first, prepare would run after it.
    // Concurrent with prepare, prepare runs first and the line is still printed before spawn.
    const seen: string[] = [];
    let err = "";
    let errAtSpawn = "";
    const spec: HarnessLaunch = {
      ...SPEC,
      prepare: async () => {
        seen.push("prepare");
        return { env: { PATH: "/x" }, args: ["--flag"], removed: [] };
      },
    };
    const code = await launchHarness(spec, [], { out: () => {}, err: (text) => { err += text; } }, {
      env: { PATH: "/x" },
      platform: "linux",
      find: async () => "/bin/stub",
      dlKey: async () => DL_KEY,
    fetch: async () => new Response(null, { status: 200 }),
      weekStatus: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        seen.push("week");
        return LINE;
      },
      spawn: () => {
        seen.push("spawn");
        errAtSpawn = err;
        return fakeChild(0);
      },
      onSignal: () => () => {},
      setInterval: () => ({ unref: () => {} }),
      clearInterval: () => {},
      terminal: false,
      stdoutIsTerminal: false,
    });
    assert.equal(code, 0);
    assert.deepEqual(seen, ["prepare", "week", "spawn"], "the read overlaps prepare and the agent starts last");
    assert.match(errAtSpawn, /~240M DeepSeek tokens left this week/, "the line is printed before the agent starts");
  });
});

describe("launchHarness: unclaimed try keys", () => {
  const TRY: DlKey = {
    key: "dl_try_abc",
    plan: "try",
    unclaimed: true,
    expiresAt: "2026-12-17T00:00:00.000Z",
    realTokens: 1_000_000,
    baseUrl: "https://api.dl.new",
    anthropicBaseUrl: "https://api.dl.new/anthropic",
    savedAt: "2026-12-16T00:00:00.000Z",
  };
  const ACCOUNT: DlKey = { key: "dl_sk_account", plan: null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "2026-12-16T00:00:00.000Z" };

  async function baseDeps(overrides: Record<string, unknown> = {}) {
    const dir = await mkdtemp(join(tmpdir(), "dl-harness-"));
    return {
      env: { PATH: "/x", XDG_CONFIG_HOME: dir, HOME: dir },
      platform: "linux" as const,
      find: async () => "/bin/stub",
      spawn: () => fakeChild(0),
      onSignal: () => () => {},
      setInterval: () => ({ unref: () => {} }),
      clearInterval: () => {},
      terminal: true,
      stdoutIsTerminal: false,
      fetch: async () => new Response(null, { status: 200 }),
      ...overrides,
    };
  }

  it("no key: uses an unclaimed try key, passes it to prepare with tryKey, prints the line from its numbers to stderr, and never signs in", async () => {
    let preparedKey = "";
    let preparedTryKey: boolean | undefined;
    const spec: HarnessLaunch = { ...SPEC, prepare: async ({ key, tryKey }) => { preparedKey = key; preparedTryKey = tryKey; return { env: { PATH: "/x" }, args: [], removed: [] }; } };
    let out = "";
    let err = "";
    const now = () => Date.parse("2026-12-16T00:00:00.000Z");
    const deps = await baseDeps({
      dlKey: async () => undefined,
      requestTryKey: async () => TRY,
      signIn: async () => assert.fail("signed in on a try key"),
      now,
    });
    const code = await launchHarness(spec, [], { out: (text) => { out += text; }, err: (text) => { err += text; } }, deps);
    assert.equal(code, 0);
    assert.equal(preparedKey, TRY.key);
    assert.equal(preparedTryKey, true);
    assert.ok(err.includes(`  ${tryKeyLine(TRY, now())}\n`), err);
    assert.match(err, /trying dl free, 1M tokens for 24h, run `dl login` to keep going\./);
    assert.doesNotMatch(out, /uses your dl sign-in/);
    assert.doesNotMatch(err, /uses your dl sign-in/);
  });

  it("a try key is used directly: no harness key is minted, and prepare gets tryKey: true", async () => {
    let prepared: { key: string; tryKey?: boolean } | undefined;
    const spec: HarnessLaunch = { ...SPEC, prepare: async ({ key, tryKey }) => { prepared = { key, tryKey }; return { env: { PATH: "/x" }, args: [], removed: [] }; } };
    const urls: string[] = [];
    const deps = await baseDeps({
      dlKey: async () => TRY,
      tryKeyOver: async () => false,
      fetch: async (url: string) => {
        urls.push(url);
        return Response.json({ ok: true });
      },
    });
    const code = await launchHarness(spec, [], { out: () => {}, err: () => {} }, deps);
    assert.equal(code, 0);
    assert.equal(prepared?.key, TRY.key);
    assert.equal(prepared?.tryKey, true);
    assert.ok(!urls.some((url) => url.includes("/v1/harness-keys")), "a try key is used directly: no harness key minted");
  });

  it("no key and a refused try key: falls back to the sign-in and passes the key it yields to prepare", async () => {
    let preparedKey = "";
    const spec: HarnessLaunch = { ...SPEC, prepare: async ({ key }) => { preparedKey = key; return { env: { PATH: "/x" }, args: [], removed: [] }; } };
    let current: DlKey | undefined;
    let signedIn = 0;
    const deps = await baseDeps({
      dlKey: async () => current,
      requestTryKey: async () => undefined,
      signIn: async () => { signedIn++; current = ACCOUNT; return true; },
    });
    const code = await launchHarness(spec, [], { out: () => {}, err: () => {} }, deps);
    assert.equal(code, 0);
    assert.equal(signedIn, 1);
    assert.equal(preparedKey, ACCOUNT.key);
  });

  it("a saved expired try key signs in to claim it before launch, and prepare gets the account key", async () => {
    let preparedKey = "";
    const spec: HarnessLaunch = { ...SPEC, prepare: async ({ key }) => { preparedKey = key; return { env: { PATH: "/x" }, args: [], removed: [] }; } };
    let current: DlKey | undefined = { ...TRY, expiresAt: "2026-12-16T00:00:00.000Z" };
    let signedIn = 0;
    let out = "";
    const deps = await baseDeps({
      dlKey: async () => current,
      token: async () => assert.fail("the replacement dl key must be used, not a legacy token"),
      tryKeyOver: async () => true,
      signIn: async () => { signedIn++; current = ACCOUNT; return true; },
    });
    const code = await launchHarness(spec, [], { out: (text) => { out += text; }, err: () => {} }, deps);
    assert.equal(code, 0);
    assert.equal(signedIn, 1);
    assert.equal(preparedKey, ACCOUNT.key);
    assert.match(out, /Your free try tokens have run out/);
  });

  it("after a run with a try key that ran out, a terminal signs in once and says so", async () => {
    let preparedKey = "";
    const spec: HarnessLaunch = { ...SPEC, prepare: async ({ key }) => { preparedKey = key; return { env: { PATH: "/x" }, args: [], removed: [] }; } };
    let checks = 0;
    let signedIn = 0;
    let out = "";
    const deps = await baseDeps({
      dlKey: async () => TRY,
      tryKeyOver: async () => ++checks > 1,
      signIn: async () => { signedIn++; return true; },
      terminal: true,
      spawn: () => fakeChild(1),
    });
    const code = await launchHarness(spec, [], { out: (text) => { out += text; }, err: () => {} }, deps);
    assert.equal(code, 1);
    assert.equal(preparedKey, TRY.key);
    assert.equal(signedIn, 1);
    assert.match(out, /Signed in\. Run dl claude again to keep going\./);
  });

  it("after a run with a try key that ran out, a non-terminal run never signs in", async () => {
    let checks = 0;
    let signedIn = 0;
    const deps = await baseDeps({
      dlKey: async () => TRY,
      tryKeyOver: async () => ++checks > 1,
      signIn: async () => { signedIn++; return true; },
      terminal: false,
      spawn: () => fakeChild(1),
    });
    const code = await launchHarness(SPEC, [], { out: () => {}, err: () => {} }, deps);
    assert.equal(code, 1);
    assert.equal(signedIn, 0);
  });

  it("a run that exited 0 checks the try key only before launch: no second check and no post-run sign-in", async () => {
    let checks = 0;
    let signedIn = 0;
    const deps = await baseDeps({
      dlKey: async () => TRY,
      tryKeyOver: async () => ++checks > 1,
      signIn: async () => { signedIn++; return true; },
      terminal: true,
    });
    const code = await launchHarness(SPEC, [], { out: () => {}, err: () => {} }, deps);
    assert.equal(code, 0);
    assert.equal(checks, 1, "only the pre-launch check");
    assert.equal(signedIn, 0);
  });
});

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
    fetch: async () => new Response(null, { status: 200 }),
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

describe("launchHarness: the Free speed line (ENG-940)", () => {
  const planFetch = (plan: string) => async (url: string) => {
    if (url.endsWith("/v1/me")) return new Response(JSON.stringify({ plan }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(null, { status: 200 });
  };

  async function launchWith(freeSpeed: (key: typeof DL_KEY) => Promise<string | undefined>, historyPath: string) {
    let out = "";
    let err = "";
    const code = await launchHarness(SPEC, [], { out: (text) => { out += text; }, err: (text) => { err += text; } }, {
      env: { PATH: "/x" },
      platform: "linux",
      find: async () => "/bin/stub",
      dlKey: async () => DL_KEY,
      fetch: async () => new Response(null, { status: 200 }),
      spawn: () => fakeChild(0),
      onSignal: () => () => {},
      setInterval: () => ({ unref: () => {} }),
      clearInterval: () => {},
      terminal: false,
      stdoutIsTerminal: false,
      historyPath,
      freeSpeed,
    });
    return { code, out, err };
  }

  it("prints the line to stderr, never stdout, and marks agents.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-harness-speed-"));
    const path = join(dir, "agents.json");
    const { code, out, err } = await launchWith((key) => freeSpeedLine(key, { fetch: planFetch("free"), historyPath: path }), path);
    assert.equal(code, 0);
    assert.ok(err.includes(FREE_SPEED_LINE), err);
    assert.ok(!out.includes(FREE_SPEED_LINE), "stdout stays clean");
    assert.ok((await readAgentHistory(path)).freeSpeedShown, "marked as shown");
  });

  it("prints nothing on a second launch the same day", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-harness-speed-"));
    const path = join(dir, "agents.json");
    const hook = (key: typeof DL_KEY) => freeSpeedLine(key, { fetch: planFetch("free"), historyPath: path });
    const first = await launchWith(hook, path);
    assert.ok(first.err.includes(FREE_SPEED_LINE), first.err);
    const second = await launchWith(hook, path);
    assert.equal(second.code, 0);
    assert.ok(!second.err.includes(FREE_SPEED_LINE), second.err);
    assert.ok(!second.out.includes(FREE_SPEED_LINE), second.out);
  });

  it("prints nothing for a paid plan", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-harness-speed-"));
    const path = join(dir, "agents.json");
    const { code, out, err } = await launchWith((key) => freeSpeedLine(key, { fetch: planFetch("plus"), historyPath: path }), path);
    assert.equal(code, 0);
    assert.ok(!err.includes(FREE_SPEED_LINE), err);
    assert.ok(!out.includes(FREE_SPEED_LINE), out);
    assert.equal((await readAgentHistory(path)).freeSpeedShown, undefined);
  });

  it("a freeSpeed hook that throws still launches the agent and keeps the exit code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-harness-speed-"));
    const path = join(dir, "agents.json");
    const { code, out, err } = await launchWith(async () => { throw new Error("boom"); }, path);
    assert.equal(code, 0);
    assert.ok(!err.includes(FREE_SPEED_LINE), err);
    assert.ok(!out.includes(FREE_SPEED_LINE), out);
  });
});
