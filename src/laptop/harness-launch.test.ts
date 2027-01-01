import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_VERSION_HEADER, HARNESS_HEADER, claudeCustomHeaders, harnessHeaders, launchHarness, type HarnessLaunch } from "./harness-launch.js";
import type { DlKey } from "./dl-key.js";
import { tryKeyLine } from "./try-key.js";
import { FREE_SPEED_LINE, freeSpeedLine } from "./free-speed.js";
import { readAgentHistory } from "./router.js";
import { dlVersion } from "../versions.js";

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

describe("the dl headers every launched agent sends", () => {
  it("pairs the agent's name with the dl version, and Claude Code gets them one a line", () => {
    assert.equal(HARNESS_HEADER, "x-dl-harness");
    assert.equal(CLI_VERSION_HEADER, "x-dl-cli-version");
    assert.deepEqual(harnessHeaders("codex", "1.2.3"), { "x-dl-harness": "codex", "x-dl-cli-version": "1.2.3" });
    assert.equal(claudeCustomHeaders("1.2.3"), "x-dl-harness: claude-code\nx-dl-cli-version: 1.2.3");
    assert.equal(claudeCustomHeaders().split("\n")[1], `x-dl-cli-version: ${dlVersion()}`);
  });
});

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

  // ENG-318: cmd.exe would expand %VAR% in a prepared argument, so the agent is not started.
  it("refuses to start when a prepared argument contains %, and cleans up", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    let err = "";
    let cleaned = 0;
    let ended = 0;
    const code = await launchHarness({ ...SPEC, prepare: async () => ({ env: { PATH: "/x" }, args: ["fix the 100% bug"], removed: [], cleanup: async () => { cleaned++; } }) }, [], { out: () => {}, err: (text) => { err += text; } }, {
      env: { PATH: "/x" },
      platform: "win32",
      find: async () => "C:\\tools\\stub.cmd",
      dlKey: async () => DL_KEY,
      fetch: async (url, init) => {
        if (String(url).endsWith("/v1/events") && typeof init?.body === "string" && init.body.includes('"session.end"')) ended++;
        return new Response(null, { status: 200 });
      },
      spawn: (command, args) => {
        calls.push({ command, args });
        return fakeChild();
      },
      onSignal: () => () => {},
      setInterval: () => ({ unref: () => {} }),
      clearInterval: () => {},
      terminal: false,
      stdoutIsTerminal: false,
    });
    assert.equal(code, 1);
    assert.equal(calls.length, 0, "the .cmd shim was never started");
    assert.equal(cleaned, 1, "prepared temp files are cleaned up");
    assert.match(err, /%VAR%/);
    assert.match(err, /fix the 100% bug/);
    assert.doesNotMatch(err, /ExpandedPath|C:\\Windows\\/);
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

describe("launchHarness: ENG-1090 (the key never has to change in a running agent)", () => {
  const TOKEN = { ok: true as const, origin: "https://api.dl.new", accessToken: "dl-at-test" };
  const KEYS: HarnessLaunch = { ...SPEC, runProxy: true, prepare: async ({ origin, key }) => ({ env: { PATH: "/x", ANTHROPIC_BASE_URL: `${origin}/anthropic`, ANTHROPIC_AUTH_TOKEN: key }, args: [], removed: [] }) };

  function stub() {
    const calls: Array<{ method: string; url: string; auth: string }> = [];
    let n = 0;
    const fetchImpl = async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({ method: init.method ?? "GET", url, auth: headers.authorization ?? "" });
      if (url.endsWith("/v1/harness-keys")) {
        n++;
        return Response.json({ id: `abcdefabc${String(n).padStart(3, "0")}`, key: `dlh_1_new${n}_secret`, harness: "claude-code", otherHarnessShare: 1 }, { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    return { calls, fetchImpl };
  }

  it("a runProxy harness gets a loopback proxy URL and its own local token; the launch mints nothing itself and the agent env never holds the harness key", async () => {
    const svc = stub();
    let seen: { origin: string; key: string; env: Record<string, string | undefined> } | undefined;
    let fetched: string | undefined;
    const code = await launchHarness(
      { ...KEYS, prepare: async ({ origin, key }) => ({ env: { PATH: "/x", ANTHROPIC_BASE_URL: `${origin}/anthropic`, ANTHROPIC_AUTH_TOKEN: key }, args: [], removed: [] }) },
      [],
      { out: () => {}, err: () => {} },
      {
        env: { PATH: "/x" },
        platform: "linux",
        find: async () => "/bin/stub",
        dlKey: async () => undefined,
        token: async () => TOKEN,
        fetch: svc.fetchImpl,
        spawn: (_c, _a, options) => {
          const env = options.env as Record<string, string | undefined>;
          seen = { origin: env.ANTHROPIC_BASE_URL!.replace(/\/anthropic$/, ""), key: env.ANTHROPIC_AUTH_TOKEN!, env };
          return fakeChild(0);
        },
        onSignal: () => () => {},
        setInterval: () => ({ unref: () => {} }),
        clearInterval: () => {},
        terminal: false,
        stdoutIsTerminal: false,
      },
    );
    assert.equal(code, 0);
    assert.ok(seen);
    assert.match(seen!.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(seen!.key, /^dlp_[A-Za-z0-9_-]{43}$/);
    assert.equal(seen!.env.ANTHROPIC_AUTH_TOKEN, seen!.key);
    // The proxy made the first key on the run's access token; nothing in the agent env is that key.
    assert.equal(svc.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/harness-keys")).length, 1);
    assert.ok(!JSON.stringify(seen!.env).includes("dlh_"));
    void fetched;
  });

  it("a runProxy run never sends the local dlp_ token to the service as an invite check, and says when a key was renewed", async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    let n = 0;
    const run = await launchHarness(
      { ...KEYS, prepare: async ({ origin, key }) => ({ env: { PATH: "/x", ANTHROPIC_BASE_URL: `${origin}/anthropic`, ANTHROPIC_AUTH_TOKEN: key }, args: [], removed: [] }) },
      [],
      { out: () => {}, err: () => {} },
      {
        env: { PATH: "/x" },
        platform: "linux",
        find: async () => "/bin/stub",
        dlKey: async () => undefined,
        token: async () => TOKEN,
        fetch: async (url, init) => {
          calls.push({ url, auth: (init.headers as Record<string, string> | undefined)?.authorization ?? (init.headers as Headers | undefined)?.get?.("authorization") ?? "" });
          if (url.endsWith("/v1/harness-keys") && init.method === "POST") {
            n++;
            return Response.json({ id: `abcdefabc00${n}`, key: `dlh_1_key${n}`, harness: "claude-code", otherHarnessShare: 1 }, { status: 201 });
          }
          if (url.endsWith("/anthropic/v1/messages")) {
            // The first upstream request is refused as a 401 (expired key): the proxy re-mints and retries.
            return new Response("{}", { status: n === 1 ? 401 : 200, headers: { "content-type": "application/json" } });
          }
          return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        },
        spawn: () => {
          const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
          child.kill = () => true;
          setImmediate(() => child.emit("exit", 0, null));
          return child as unknown as ChildProcess;
        },
        onSignal: () => () => {},
        setInterval: () => ({ unref: () => {} }),
        clearInterval: () => {},
        terminal: true,
        stdoutIsTerminal: true,
      },
    );
    assert.equal(run, 0);
    const invites = calls.filter((c) => c.url.includes("/invite/shown"));
    assert.equal(invites.length, 0, "no invite check with the local dlp_ token (a run-proxy run)");
    for (const c of calls.filter((c) => c.url.startsWith("https://api.dl.new")).filter((c) => !c.url.includes("/v1/events"))) {
      assert.ok(!c.auth.startsWith("Bearer dlp_"), `the local token is never sent upstream: ${c.url}`);
    }
  });

  it("an unproxied harness (OpenCode, Pi, t3) prints one line when its key refresh is refused", async () => {
    let tick: (() => void) | undefined;
    let err = "";
    let n = 0;
    const code = await launchHarness(
      { ...SPEC, prepare: async () => ({ env: { PATH: "/x" }, args: [], removed: [] }) },
      [],
      { out: () => {}, err: (text) => { err += text; } },
      {
        env: { PATH: "/x", NO_COLOR: "1" },
        platform: "linux",
        find: async () => "/bin/stub",
        dlKey: async () => undefined,
        token: async () => TOKEN,
        fetch: async (url, init) => {
          if (url.endsWith("/v1/harness-keys") && init.method === "POST") return Response.json({ id: "abcdefabcdef", key: "dlh_1_initial", harness: "opencode", otherHarnessShare: 1 }, { status: 201 });
          if (url.endsWith("/refresh")) return new Response("{}", { status: 404 });
          if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
          return new Response("{}", { status: 200 });
        },
        spawn: () => {
          // While the agent runs: the refresher fires twice and is refused both times (404).
          setImmediate(() => {
            tick?.();
            tick?.();
            n++;
          });
          const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
          child.kill = () => true;
          setTimeout(() => child.emit("exit", 0, null), 20);
          return child as unknown as ChildProcess;
        },
        onSignal: () => () => {},
        setInterval: (fn) => { if (!tick) tick = fn; return { unref: () => {} }; },
        clearInterval: () => {},
        terminal: false,
        stdoutIsTerminal: false,
      },
    );
    // The refused lines come from the refresh promises' then-callbacks: wait for them to settle.
    for (let i = 0; i < 100 && !err.includes("session key was refused"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(code, 0);
    assert.equal(n, 1);
    const lines = err.split("\n").filter((line) => /session key was refused/.test(line));
    assert.equal(lines.length, 1, err);
    assert.match(lines[0]!, /dl claude: the session key was refused\. Run dl claude again to continue\./);
  });
});
