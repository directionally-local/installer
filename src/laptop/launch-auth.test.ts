import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autopilotOnKey, main } from "../cli.js";
import { launchHarness, type HarnessLaunch, type LaunchDeps } from "./harness-launch.js";
import { t3SetupCommand } from "./t3-setup.js";
import { acpCommand } from "./zed.js";
import { CHECK_KEY_TIMEOUT_MS, launchDlKey } from "./launch-auth.js";
import { claudeCommand } from "./claude.js";
import { opencodeCommand, FREE_TIER_MODELS } from "./opencode.js";
import { piCommand } from "./pi.js";
import { codexCommand } from "./codex.js";
import { grokCommand } from "./grok.js";
import { autopilotConfigFile } from "./free-tier.js";
import { dirname } from "node:path";
import { browserSignIn, dlKeyOrSignIn, readDlKey, saveDlKey, dlKeyPath, type DlKey } from "./dl-key.js";

const KEY: DlKey = { key: "test-key-old", baseUrl: "https://api.example", anthropicBaseUrl: "https://api.example/anthropic", savedAt: "" };
const FRESH = { ...KEY, key: "test-key-fresh" };
const ARGS = ["--resume", "a b", "--", "task with spaces"];
const CWD = "/tmp/project with spaces";
const originalEnv = { ...process.env };
let testHome: string;
beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), "eng848-auth-"));
  process.env.HOME = testHome;
  process.env.XDG_CONFIG_HOME = join(testHome, ".config");
  process.env.AUTOPILOT_REMOTES_FILE = join(testHome, "remotes.json");
  delete process.env.AUTOPILOT_CONFIG;
});
afterEach(async () => { process.env = { ...originalEnv }; await rm(testHome, { recursive: true, force: true }); });

const cases = [
  { name: "missing key", status: 200, saved: false, login: true, starts: 1, logins: 1 },
  { name: "cancelled login", status: 200, saved: false, login: false, starts: 0, logins: 1 },
  { name: "nonTTY missing key", status: 200, saved: false, terminal: false, starts: 0, logins: 0 },
  { name: "valid saved key", status: 200, saved: true, starts: 1, logins: 0 },
  { name: "invalid key", status: 401, saved: true, login: true, starts: 1, logins: 1 },
  { name: "invalid key cancellation", status: 401, saved: true, login: false, starts: 0, logins: 1 },
  { name: "nonTTY invalid key", status: 401, saved: true, terminal: false, starts: 0, logins: 0 },
  ...[403, 404, 429, 500, 503, 204, 302, 0].map((status) => ({ name: "unavailable " + status, status, saved: true, starts: 0, logins: 0 })),
];

for (const path of ["autopilot", "acp", "router", "t3-setup"] as const) {
  for (const row of cases) it(path + ": " + row.name, async () => {
    let saved = row.saved ? KEY : undefined;
    let logins = 0;
    let starts = 0;
    let checks = 0;
    let err = "";
    const io = { out: () => {}, err: (text: string) => { err += text; } };
    const signIn = async () => { logins++; saved = "login" in row && row.login ? FRESH : undefined; return saved; };
    const fetch = async (url: string, init: RequestInit) => {
      assert.equal(url, KEY.baseUrl + "/v1/me");
      assert.equal(new Headers(init.headers).get("authorization"), ["Bearer", KEY.key].join(" "));
      assert.ok(init.signal);
      assert.equal(init.redirect, "error");
      checks++;
      if (!row.status) throw new Error("offline");
      return new Response(null, { status: row.status });
    };
    const terminal = "terminal" in row ? row.terminal : true;
    const start = () => { starts++; return 7; };
    const withKey = async <T>(_key: DlKey, _version: string | undefined, _env: Record<string, string | undefined>, run: () => Promise<T>) => run();
    let code: number;
    if (path === "autopilot") {
      code = await autopilotOnKey({ cwd: CWD, args: ARGS, autopilot: async () => undefined }, io, {
        readKey: async () => saved, provider: async () => undefined, terminal, fetch, signIn, withKey,
        start: async (input) => { assert.equal(input.cwd, CWD); assert.deepEqual(input.args, ARGS); return start(); },
      });
    } else if (path === "acp") {
      code = await acpCommand(ARGS, io, {
        env: { HOME: "/unused" }, autopilot: async () => ({ command: "/stub", args: [] }), supportsAcp: async () => true,
        readKey: async () => saved, provider: async () => undefined, terminal, fetch, signIn, withKey, version: async () => undefined,
        run: async (_command, args) => { assert.deepEqual(args, ["acp", ...ARGS]); return start(); },
      });
    } else if (path === "router") {
      delete process.env.CI;
      delete process.env.DL_NO_START;
      code = await main([], io, {
        terminal: true, stdin: Object.assign(Readable.from([]), { isTTY: terminal }), root: false,
        serverState: async () => undefined, gpuBox: async () => false, boxSummary: async () => undefined,
        autoUpdate: async () => "skipped", dlKey: async () => saved, keyFetch: fetch, signIn,
        router: async (deps) => {
          const key = await deps.signIn();
          if (!key) return 1;
          assert.equal(key.key, logins ? FRESH.key : KEY.key);
          return start();
        },
      });
    } else if (path === "t3-setup") {
      const home = await mkdtemp(join(tmpdir(), "eng848-t3-"));
      try {
        code = await t3SetupCommand([], io, {
          env: { HOME: home }, readDlKey: async () => saved, terminal, fetch, signIn,
          models: async (key) => { assert.equal(key.key, logins ? FRESH.key : KEY.key); start(); return []; },
          platform: "linux", run: async () => ({ code: 1, stdout: "" }), pidAlive: () => false,
        });
      } finally { await rm(home, { recursive: true, force: true }); }
    } else {
      throw new Error("unknown launch path");
    }
    // A non-terminal (editor) dl acp never stops to sign in: without a usable saved key it starts
    // Autopilot unsigned once (initialize offers authMethods), and a revoked key is not handed over.
    const acpUnsigned = path === "acp" && "terminal" in row && !row.terminal;
    const expectedStarts = acpUnsigned ? 1 : row.starts;
    assert.equal(logins, row.logins);
    assert.equal(starts, expectedStarts);
    assert.equal(code, expectedStarts ? (path === "t3-setup" ? 0 : 7) : 1);
    assert.equal(checks, row.saved ? 1 : 0);
    if (acpUnsigned) assert.doesNotMatch(err, /dl login/);
    else if ("terminal" in row && !row.terminal) assert.match(err, /dl login/);
    if (row.saved && row.status !== 200 && row.status !== 401) assert.match(err, /unchanged.*retry/);
  });
}

for (const provider of ["openrouter", "ollama", "local"]) it("BYOK/local " + provider + " remains offline", async () => {
  let starts = 0;
  const code = await autopilotOnKey({ cwd: CWD, autopilot: async () => undefined }, { out: () => {}, err: () => {} }, {
    readKey: async () => undefined, provider: async () => provider,
    fetch: async () => assert.fail("network"), signIn: async () => assert.fail("login"), start: async () => { starts++; return 0; },
  });
  assert.equal(code, 0);
  assert.equal(starts, 1);
});

for (const arg of ["--help", "--version"]) it("offline Autopilot " + arg, async () => {
  assert.equal(await autopilotOnKey({ cwd: CWD, args: [arg], autopilot: async () => undefined }, { out: () => {}, err: () => {} }, {
    readKey: async () => KEY, provider: async () => undefined, fetch: async () => assert.fail("network"), signIn: async () => assert.fail("login"), start: async () => 0,
  }), 0);
});

for (const arg of ["--help", "--version"]) it("offline harness " + arg, async () => {
  let starts = 0;
  const spec: HarnessLaunch = {
    harness: "codex", command: "dl codex", product: "Codex", sessionPrefix: "test", missing: "install", binaries: { posix: ["stub"], win32: ["stub"] },
    prepare: async () => assert.fail("offline diagnostics must not prepare credentials"),
  };
  assert.equal(await launchHarness(spec, [arg], { out: () => {}, err: () => {} }, {
    env: {}, terminal: false, cwd: CWD, find: async () => "/stub",
    dlKey: async () => assert.fail("no auth"), fetch: async () => assert.fail("no network"),
    spawn: (_command, args, options) => { starts++; assert.deepEqual(args, [arg]); assert.equal(options.cwd, CWD); const child = new EventEmitter(); setImmediate(() => child.emit("exit", 0)); return child as ChildProcess; },
  }), 0);
  assert.equal(starts, 1);
});

it("existing browser sign-in saves the key and resumes the original launch once", async () => {
  const home = await mkdtemp(join(tmpdir(), "eng848-browser-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const io = { out: () => {}, err: () => {} };
  const sent: string[] = [];
  let starts = 0;
  try {
    const code = await autopilotOnKey({ cwd: CWD, args: ARGS, autopilot: async () => undefined }, io, {
      readKey: () => readDlKey(env), provider: async () => undefined, terminal: true,
      signIn: () => browserSignIn(io, {
        env, intro: false, headless: true, image: null, spin: false, sleep: async () => {},
        fetch: async (url) => {
          sent.push(new URL(url).pathname);
          return url.endsWith("/start")
            ? Response.json({ loginId: "login-test", userCode: "TEST", verificationUri: "https://example.test/login", interval: 1, expiresIn: 30 })
            : Response.json({ ...FRESH });
        },
      }),
      withKey: async (_key, _version, _env, run) => run(),
      start: async (input) => { starts++; assert.deepEqual(input.args, ARGS); assert.equal(input.cwd, CWD); return 7; },
    });
    assert.equal(code, 7);
    assert.equal(starts, 1);
    assert.deepEqual(sent, ["/v1/cli-login/start", "/v1/cli-login/poll"]);
    assert.equal((await readDlKey(env))?.key, FRESH.key);
  } finally { await rm(home, { recursive: true, force: true }); }
});

it("a stalled key check aborts within its bounded deadline without signing in", async () => {
  const started = Date.now();
  let aborted = false;
  const key = await launchDlKey(KEY, { out: () => {}, err: () => {} }, {
    terminal: true, timeoutMs: 1_500, signIn: async () => assert.fail("no login on timeout"),
    fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
      const guard = setTimeout(() => reject(new Error("unbounded request")), 5_000);
      init.signal!.addEventListener("abort", () => { aborted = true; clearTimeout(guard); reject(new Error("timeout")); }, { once: true });
    }),
  });
  assert.equal(key, undefined);
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 4_000);
});

it("default key check tolerates >2s /v1/me latency without failing the launch", async () => {
  assert.ok(CHECK_KEY_TIMEOUT_MS >= 10_000);
  const key = await launchDlKey(KEY, { out: () => {}, err: () => {} }, {
    terminal: true, signIn: async () => assert.fail("no login on slow /v1/me"),
    fetch: async (_url, init) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ login: "u" }), { status: 200 })), 2_200);
      init.signal!.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted too early")); }, { once: true });
    }),
  });
  assert.equal(key, KEY);
});

it("unavailable check preserves the exact saved file in a disposable HOME", async () => {
  const home = await mkdtemp(join(tmpdir(), "eng848-key-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  try {
    await saveDlKey(KEY, env);
    const before = await readFile(dlKeyPath(env), "utf8");
    assert.equal(await launchDlKey(await readDlKey(env), { out: () => {}, err: () => {} }, { env, fetch: async () => new Response(null, { status: 503 }), signIn: async () => assert.fail("login") }), undefined);
    assert.equal(await readFile(dlKeyPath(env), "utf8"), before);
  } finally { await rm(home, { recursive: true, force: true }); }
});

const quiet = { out: () => {}, err: () => {} };
function child(code = 7): ChildProcess {
  const result = new EventEmitter();
  setImmediate(() => result.emit("exit", code, null));
  return result as ChildProcess;
}

for (const saved of [undefined, KEY]) for (const provider of ["openrouter", "ollama", "local"]) {
  it("independent " + provider + " ignores dl auth even with saved=" + Boolean(saved), async () => {
    const deps = {
      readKey: async () => saved, provider: async () => provider, terminal: false,
      fetch: async () => assert.fail("independent provider must not check stale dl auth or network"),
      signIn: async () => assert.fail("independent provider must not sign in"),
      withKey: async () => assert.fail("independent provider must not mint a dl credential"),
    };
    assert.equal(await autopilotOnKey({ cwd: CWD }, quiet, { ...deps, start: async () => 7 }), 7);
    assert.equal(process.env.AUTOPILOT_DL_FREE_TOKEN, saved?.key);
    assert.equal(await acpCommand([], quiet, {
      ...deps, env: { HOME: testHome }, autopilot: async () => ({ command: "/stub", args: [] }), supportsAcp: async () => true,
      run: async (_command, args, env) => { assert.deepEqual(args, ["acp"]); assert.equal(env.AUTOPILOT_DL_FREE_TOKEN, saved?.key); return 7; },
    }), 7);
  });
}

for (const args of [["-p", "--help"], ["--", "--help"], ["--task", "--version"]]) {
  it("task values are not offline diagnostics: " + args.join(" "), async () => {
    let logins = 0;
    const deps = { readKey: async () => undefined, provider: async () => undefined, terminal: true, signIn: async () => { logins++; return undefined; } };
    assert.equal(await autopilotOnKey({ cwd: CWD, args }, quiet, { ...deps, start: async () => assert.fail("unauthenticated launch") }), 1);
    assert.equal(await acpCommand(args, quiet, { ...deps, env: { HOME: testHome }, autopilot: async () => ({ command: "/stub", args: [] }), supportsAcp: async () => true, run: async () => assert.fail("unauthenticated ACP") }), 1);
    assert.equal(logins, 2);
  });
}

it("ACP --login passes the login flag to Autopilot on protocol stdio, and starts unsigned without it", async () => {
  const seen: string[][] = [];
  let err = "";
  const deps = {
    env: { HOME: testHome }, autopilot: async () => ({ command: "/stub", args: ["prefix"] }), supportsAcp: async () => true,
    readKey: async () => undefined, provider: async () => undefined, terminal: false,
    signIn: async () => assert.fail("ACP --login belongs to Autopilot"), fetch: async () => assert.fail("no dl network"),
    run: async (_command: string, args: string[]) => { seen.push(args); return args.includes("--login") ? 7 : 0; },
  };
  const io = { out: () => assert.fail("protocol stdout"), err: (text: string) => { err += text; } };
  // ACP owns stdout and --login goes to Autopilot; no --login still passes only to Autopilot.
  assert.equal(await acpCommand(["--login"], io, deps), 7);
  assert.deepEqual(seen, [["prefix", "acp", "--login"]]);
  assert.equal(err, "");
});

it("nonTTY refuses before try-key acquisition or credential-making migration, including injected grants", async () => {
  let err = "";
  const io = { out: () => {}, err: (text: string) => { err += text; } };
  assert.equal(await dlKeyOrSignIn(io, {
    env: { HOME: testHome }, terminal: false,
    migrate: async () => assert.fail("nonTTY migration creates credentials"),
    requestTryKey: async () => assert.fail("nonTTY try grant"), fetch: async () => assert.fail("nonTTY browser"),
  }), undefined);
  const spec: HarnessLaunch = { harness: "codex", command: "dl codex", product: "Codex", sessionPrefix: "test", missing: "install", binaries: { posix: ["stub"], win32: ["stub"] }, prepare: async () => assert.fail("no prepare") };
  assert.equal(await launchHarness(spec, [], io, {
    env: { HOME: testHome }, terminal: false, find: async () => "/stub", dlKey: async () => undefined,
    requestTryKey: async () => assert.fail("injected grant must not run"), signIn: async () => assert.fail("no login"),
  }), 1);
  assert.match(err, /dl login/);
  assert.equal(await readDlKey({ HOME: testHome }), undefined);
});

for (const status of [200, 401, 503]) it("validation cancels a streaming body immediately: " + status, async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; return new Promise<void>(() => {}); } });
  const key = await launchDlKey(KEY, quiet, { terminal: true, fetch: async () => new Response(body, { status }), signIn: async () => FRESH });
  assert.equal(cancelled, true);
  assert.equal(key, status === 200 ? KEY : status === 401 ? FRESH : undefined);
});

const commands = { claude: claudeCommand, opencode: opencodeCommand, pi: piCommand, codex: codexCommand, grok: grokCommand };
for (const [name, command] of Object.entries(commands)) for (const row of cases) {
  it("actual dl " + name + ": " + row.name, async () => {
    let saved = row.saved ? KEY : undefined;
    let starts = 0;
    let logins = 0;
    let validations = 0;
    const args = ["--model", "chosen-model", "task with spaces"];
    const deps = {
      env: { HOME: testHome, XDG_CONFIG_HOME: join(testHome, ".config") }, cwd: testHome,
      terminal: "terminal" in row ? row.terminal : true, stdoutIsTerminal: true,
      find: async () => "/stub", findClaude: async () => "/stub", dlKey: async () => saved,
      requestTryKey: async () => undefined,
      signIn: async () => { logins++; saved = "login" in row && row.login ? FRESH : undefined; return Boolean(saved); },
      fetch: async (url: string, init: RequestInit) => {
        if (!logins && url.endsWith("/v1/me")) {
          validations++;
          assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + KEY.key);
          if (!row.status) throw new Error("offline");
          return new Response(null, { status: row.status });
        }
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + (logins ? FRESH : KEY).key);
        return Response.json(url.endsWith("/models") ? { data: FREE_TIER_MODELS } : { plan: "free" });
      },
      version: async () => "1.0.0", bundled: async () => "", noDaemon: async () => false,
      spawn: (_command: string, actualArgs: string[], options: import("node:child_process").SpawnOptions) => {
        starts++;
        assert.equal(options.cwd, testHome);
        assert.deepEqual(actualArgs.slice(-args.length), args);
        const env = options.env!;
        const keyEnv = { claude: "ANTHROPIC_AUTH_TOKEN", opencode: "DL_FREE_TIER_KEY", pi: "DL_FREE_TIER_KEY", codex: "DL_API_KEY", grok: "DL_GROK_API_KEY" }[name]!;
        assert.equal(env[keyEnv], (logins ? FRESH : KEY).key);
        return child();
      },
      onSignal: () => () => {},
    };
    const code = await command(args, quiet, deps);
    assert.equal(code, row.starts ? 7 : 1);
    assert.equal(starts, row.starts);
    assert.equal(logins, row.logins);
    // prepare can read /me for plan labels after a valid saved key; only the first check gates launch.
    assert.ok(validations >= (row.saved ? 1 : 0));
  });
}

for (const [name, command] of Object.entries(commands)) for (const arg of ["--help", "--version"]) {
  it("actual dl " + name + " " + arg + " is offline", async () => {
    let starts = 0;
    assert.equal(await command([arg], quiet, {
      env: { HOME: testHome }, cwd: testHome, terminal: false, find: async () => "/stub", findClaude: async () => "/stub",
      dlKey: async () => assert.fail("no auth"), fetch: async () => assert.fail("no network"), signIn: async () => assert.fail("no login"),
      spawn: (_command: string, args: string[]) => { starts++; assert.deepEqual(args, [arg]); return child(); },
    }), 7);
    assert.equal(starts, 1);
  });
}

for (const argv of [["--help"], ["--version"], ["status"]]) it("main offline " + argv.join(" "), async () => {
  let out = "";
  assert.equal(await main(argv, { out: (text) => { out += text; }, err: () => {} }, {
    terminal: false, root: false, serverState: async () => undefined, boxSummary: async () => undefined,
    dlKey: async () => undefined, autopilotAuth: async () => undefined, detectAgents: async () => [],
    keyFetch: async () => assert.fail("no validation"), signIn: async () => assert.fail("no login"),
  }), 0);
  assert.ok(out.length > 0);
});

for (const argv of [[], ["new"], ["-c"]]) it("main router sign-in wiring: " + (argv.join(" ") || "bare dl"), async () => {
  delete process.env.CI;
  delete process.env.DL_NO_START;
  let logins = 0;
  assert.equal(await main(argv, quiet, {
    terminal: true, stdin: Object.assign(Readable.from([]), { isTTY: true }), root: false,
    serverState: async () => undefined, boxSummary: async () => undefined, gpuBox: async () => false, autoUpdate: async () => "skipped",
    dlKey: async () => undefined, signIn: async () => { logins++; return FRESH; },
    router: async (deps, run) => { assert.equal(run?.continue === true, argv[0] === "-c"); assert.equal(await deps.signIn(), FRESH); return 7; },
  }), 7);
  assert.equal(logins, 1);
});

for (const argv of [["autopilot", "--model", "chosen-model", "task with spaces"], ["--", "--model", "chosen-model", "task with spaces"], ["new", "--", "--model", "chosen-model", "task with spaces"]]) {
  for (const terminal of [true, false]) it("main real Autopilot auth/arguments: " + argv.join(" ") + " tty=" + terminal, async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json({})); // Optional week/invite reads, never a live network.
    let starts = 0;
    let logins = 0;
    const code = await main(argv, quiet, {
      terminal, root: false, stdin: Object.assign(Readable.from([]), { isTTY: terminal }), autoUpdate: async () => "skipped", recordAgentUse: async () => {},
      serverState: async () => undefined, boxSummary: async () => undefined, gpuBox: async () => true,
      dlKey: async () => undefined, signIn: async () => { logins++; return FRESH; },
      session: {
        cwd: CWD, autopilot: async () => ({ command: "/stub", args: [] }), nodeVersion: "24.22.1", forceAutopilot: true,
        spawn: (_command, args, env, options) => {
          starts++;
          assert.equal(options?.cwd, CWD);
          assert.deepEqual(args, ["--model", "chosen-model", "task with spaces"]);
          assert.equal(env.AUTOPILOT_DL_FREE_TOKEN, FRESH.key);
          return child();
        },
      },
    });
    assert.equal(code, terminal ? 7 : 1);
    assert.equal(starts, terminal ? 1 : 0);
    assert.equal(logins, terminal ? 1 : 0);
  });
}

for (const argv of [[], ["--", "-p", "local task"], ["new", "--", "-p", "local task"]]) for (const terminal of (argv.length ? [true, false] : [true])) for (const gpu of [true, "first-run"] as const) it("actual main GPU path bypasses dl login: " + argv.join(" ") + " tty=" + terminal + " gpu=" + gpu, async () => {
  let starts = 0;
  assert.equal(await main(argv, quiet, {
    terminal, root: false, autoUpdate: async () => "skipped", serverState: async () => undefined, boxSummary: async () => undefined, gpuBox: async () => gpu,
    dlKey: async () => assert.fail("GPU must not read dl auth"), signIn: async () => assert.fail("GPU must not sign in"), keyFetch: async () => assert.fail("GPU must not validate"),
    router: async () => assert.fail("GPU must keep its local route"),
    session: { cwd: CWD, autopilot: async () => ({ command: "/stub", args: [] }), nodeVersion: "24.22.1", spawn: (_command, args, _env, options) => { starts++; assert.deepEqual(args, argv.length ? ["-p", "local task"] : []); assert.equal(options?.cwd, CWD); return child(); } },
  }), 7);
  assert.equal(starts, 1);
});

it("forced Autopilot does not inherit a GPU localOnly bypass", async () => {
  let logins = 0;
  assert.equal(await autopilotOnKey({ cwd: CWD, forceAutopilot: true }, quiet, {
    localOnly: true, provider: async () => undefined, readKey: async () => undefined, terminal: true,
    signIn: async () => { logins++; return undefined; }, start: async () => assert.fail("must authenticate"),
  }), 1);
  assert.equal(logins, 1);
});

it("nonTTY Autopilot preserves an actual saved usable legacy token without migration", async () => {
  const file = autopilotConfigFile();
  await mkdir(dirname(file), { recursive: true });
  const config = JSON.stringify({ provider: "directionally-local", providers: { "directionally-local": { apiKey: "legacy-test-token", expiresAt: Date.now() + 3600_000 } } });
  await writeFile(file, config);
  let starts = 0;
  assert.equal(await autopilotOnKey({ cwd: CWD }, quiet, {
    terminal: false, signIn: async () => assert.fail("no login"), fetch: async () => assert.fail("no dl validation"), start: async () => { starts++; return 7; },
  }), 7);
  assert.equal(starts, 1);
  assert.equal(await readFile(file, "utf8"), config);
  assert.equal(await readDlKey(), undefined);
  assert.equal(await acpCommand([], quiet, {
    terminal: false, readKey: async () => undefined, env: process.env,
    autopilot: async () => ({ command: "/stub", args: [] }), supportsAcp: async () => true,
    signIn: async () => assert.fail("legacy ACP must not sign in"), fetch: async () => assert.fail("legacy ACP must not validate"),
    run: async () => { starts++; return 7; },
  }), 7);
  assert.equal(starts, 2);
  assert.equal(await readFile(file, "utf8"), config);
  assert.equal(await readDlKey(), undefined);
});

it("actual main -c in a pipe uses a valid saved dl key and keeps cwd/continuation", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  let starts = 0;
  let checks = 0;
  assert.equal(await main(["-c"], quiet, {
    terminal: false, root: false, serverState: async () => undefined, boxSummary: async () => undefined,
    dlKey: async () => KEY, keyFetch: async () => { checks++; return new Response(null, { status: 200 }); }, signIn: async () => assert.fail("usable key"),
    session: {
      cwd: CWD, forceAutopilot: true, autopilot: async () => ({ command: "/stub", args: [] }), nodeVersion: "24.22.1",
      spawn: (_command, args, env, options) => { starts++; assert.deepEqual(args, ["-c"]); assert.equal(options?.cwd, CWD); assert.equal(env.AUTOPILOT_DL_FREE_TOKEN, KEY.key); return child(); },
    },
  }), 7);
  assert.equal(starts, 1);
  assert.equal(checks, 1);
});

it("local model and agent choice route before dl authentication", async () => {
  const model = { name: "default", model: "local-test-model", baseUrl: "http://127.0.0.1:8800/v1", context: 8192, output: 2048, engine: "vllm" as const, image: "test-image" };
  let starts = 0;
  assert.equal(await autopilotOnKey({
    cwd: CWD, continue: true, args: ARGS, nodeVersion: "24.22.1",
    localModel: async () => model, agentChoice: { read: async () => "pi", save: async () => assert.fail("must not change the chosen agent") },
    launchAgent: async (agent, actualModel, input) => { starts++; assert.equal(agent, "pi"); assert.equal(actualModel, model); assert.equal(input.continue, true); assert.deepEqual(input.args, ARGS); return 7; },
  }, quiet, {
    terminal: false, readKey: async () => assert.fail("local launch must precede auth"), signIn: async () => assert.fail("local login"), fetch: async () => assert.fail("local network"),
  }), 7);
  assert.equal(starts, 1);
});

