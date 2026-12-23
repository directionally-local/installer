import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpCommand, supportsAcp, zedAgentEntry, zedCommand, zedSettingsPath, ZED_AGENT_NAME, type ZedDeps } from "./zed.js";
import { parseJsonc } from "./jsonc.js";

const autopilot = { command: "/usr/bin/node", args: ["/opt/dl/node_modules/autopilot-ai/bin/autopilot.mjs"] };

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) }, out, err };
}

describe("dl acp", () => {
  it("runs the bundled Autopilot's acp with the arguments, as dl starts it, and returns its exit code", async () => {
    const calls: Array<{ command: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const t = io();
    const code = await acpCommand(["--login"], t.io, {
      autopilot: async () => autopilot,
      supportsAcp: async () => true,
      readKey: async () => undefined,
      provider: async () => "ollama",
      run: async (command, args, env) => (calls.push({ command, args, env }), 3),
      env: { PATH: "/usr/bin", HOME: "/nonexistent-home" },
      fetch: async () => new Response(null, { status: 200 }),
    });
    assert.equal(code, 3);
    assert.deepEqual(calls[0]!.args, [...autopilot.args, "acp", "--login"]);
    assert.equal(calls[0]!.env.AUTOPILOT_LAUNCHED_BY, "dl");
    assert.equal(calls[0]!.env.DL_UPDATE_COMMAND, "dl update");
    assert.deepEqual(t.out, [], "nothing on stdout: it belongs to the protocol");
  });

  it("refuses an Autopilot without acp (it would take \"acp\" as a task)", async () => {
    const t = io();
    let ran = false;
    assert.equal(await acpCommand([], t.io, { autopilot: async () => autopilot, supportsAcp: async () => false, run: async () => ((ran = true), 0) }), 1);
    assert.equal(ran, false);
    assert.match(t.err.join(""), /too old/);
  });

  it("tells an Autopilot with acp from an older one by its help", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-acp-probe-"));
    try {
      const fake = async (help: string) => {
        const script = join(dir, `${help.length}.mjs`);
        await writeFile(script, `process.stdout.write(${JSON.stringify(help)});`);
        return { command: process.execPath, args: [script] };
      };
      assert.equal(await supportsAcp(await fake("Usage: autopilot acp [options]\n  --login  sign in")), true);
      assert.equal(await supportsAcp(await fake("Usage: autopilot [options] [command] [task...]")), false);
      assert.equal(await supportsAcp({ command: join(dir, "missing"), args: [] }), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says so (on stderr) when the bundled Autopilot is missing", async () => {
    const t = io();
    assert.equal(await acpCommand([], t.io, { autopilot: async () => undefined }), 1);
    assert.match(t.err.join(""), /dl autopilot downloads it/);
  });

  it("hands Autopilot the saved dl key, with dl's plan as its provider when it has none (its picker)", async () => {
    const calls: Array<{ env: Record<string, string | undefined> }> = [];
    const keys: Array<{ key?: string; version?: string }> = [];
    const t = io();
    const code = await acpCommand([], t.io, {
      autopilot: async () => autopilot,
      supportsAcp: async () => true,
      readKey: async () => ({ key: "dl_sk_saved", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      provider: async () => undefined,
      version: async () => "3.37.4",
      withKey: async (key, version, env, run) => (keys.push({ key: key.key, version }), await run()),
      run: async (_command, _args, env) => (calls.push({ env }), 0),
      env: { PATH: "/usr/bin", HOME: "/nonexistent-home" },
      fetch: async () => new Response(null, { status: 200 }),
    });
    assert.equal(code, 0);
    assert.deepEqual(keys, [{ key: "dl_sk_saved", version: "3.37.4" }]);
    assert.equal(calls[0]!.env.AUTOPILOT_DL_FREE_TOKEN, "dl_sk_saved");
    assert.equal(calls[0]!.env.AUTOPILOT_PROVIDER, "directionally-local", "dl's plan, when Autopilot has no provider of its own");
    assert.equal(calls[0]!.env.AUTOPILOT_LAUNCHED_BY, "dl");
  });

  it("keeps Autopilot's own provider when it has one, and leaves Autopilot alone with no dl key", async () => {
    const calls: Array<{ env: Record<string, string | undefined> }> = [];
    const base = { fetch: async () => new Response(null, { status: 200 }), autopilot: async () => autopilot, supportsAcp: async () => true, env: { PATH: "/usr/bin", HOME: "/nonexistent-home" } };
    await acpCommand([], io().io, {
      ...base,
      readKey: async () => ({ key: "dl_sk_saved", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      provider: async () => "openrouter",
      version: async () => "3.37.4",
      withKey: async (_key, _version, env, run) => await run(),
      run: async (_command, _args, env) => (calls.push({ env }), 0),
    });
    assert.equal(calls[0]!.env.AUTOPILOT_DL_FREE_TOKEN, "dl_sk_saved");
    assert.equal(calls[0]!.env.AUTOPILOT_PROVIDER, undefined, "an Autopilot with a provider of its own keeps it");

    let withKeyCalled = false;
    const t = io();
    assert.equal(
      await acpCommand([], t.io, {
        ...base,
        readKey: async () => undefined,
        provider: async () => "ollama",
        withKey: async (_key, _version, _env, run) => {
          withKeyCalled = true;
          return await run();
        },
        run: async (_command, _args, env) => (calls.push({ env }), 0),
      }),
      0,
    );
    assert.equal(withKeyCalled, false);
    assert.equal(calls[1]!.env.AUTOPILOT_DL_FREE_TOKEN, undefined);
  });

  it("non-TTY with no saved key starts Autopilot unsigned so initialize offers authMethods", async () => {
    const calls: Array<{ env: Record<string, string | undefined> }> = [];
    let withKeyCalled = false;
    const t = io();
    const code = await acpCommand([], t.io, {
      autopilot: async () => autopilot,
      supportsAcp: async () => true,
      terminal: false,
      readKey: async () => undefined,
      provider: async () => undefined,
      version: async () => "3.37.4",
      fetch: async () => assert.fail("no dl network without a saved key"),
      signIn: async () => assert.fail("a non-terminal start never signs in"),
      withKey: async (_key, _version, _env, run) => ((withKeyCalled = true), await run()),
      run: async (_command, _args, env) => (calls.push({ env }), 7),
      env: { PATH: "/usr/bin", HOME: "/nonexistent-home" },
    });
    assert.equal(code, 7);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.env.AUTOPILOT_DL_FREE_TOKEN, undefined);
    assert.equal(calls[0]!.env.AUTOPILOT_PROVIDER, undefined);
    assert.equal(withKeyCalled, false);
    assert.deepEqual(t.out, [], "nothing on stdout: it belongs to the protocol");
    assert.deepEqual(t.err, [], "nothing on stderr either: the editor drives sign-in");
  });

  it("non-TTY with a revoked (401) saved key still starts Autopilot unsigned", async () => {
    const calls: Array<{ env: Record<string, string | undefined> }> = [];
    let withKeyCalled = false;
    let checks = 0;
    const t = io();
    const code = await acpCommand([], t.io, {
      autopilot: async () => autopilot,
      supportsAcp: async () => true,
      terminal: false,
      readKey: async () => ({ key: "dl_sk_revoked", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      provider: async () => undefined,
      version: async () => "3.37.4",
      fetch: async () => (checks++, new Response(null, { status: 401 })),
      signIn: async () => assert.fail("a non-terminal start never signs in"),
      withKey: async (_key, _version, _env, run) => ((withKeyCalled = true), await run()),
      run: async (_command, _args, env) => (calls.push({ env }), 5),
      env: { PATH: "/usr/bin", HOME: "/nonexistent-home" },
    });
    assert.equal(code, 5);
    assert.equal(checks, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.env.AUTOPILOT_DL_FREE_TOKEN, undefined);
    assert.equal(calls[0]!.env.AUTOPILOT_PROVIDER, undefined);
    assert.equal(withKeyCalled, false);
    assert.deepEqual(t.out, []);
  });

  it("non-TTY hands over a saved key when the /v1/me check is unavailable (503 or offline)", async () => {
    for (const fetchImpl of [async () => new Response(null, { status: 503 }), async () => { throw new Error("offline"); }]) {
      const calls: Array<{ env: Record<string, string | undefined> }> = [];
      const keys: Array<{ key?: string; version?: string }> = [];
      const t = io();
      const code = await acpCommand([], t.io, {
        autopilot: async () => autopilot,
        supportsAcp: async () => true,
        terminal: false,
        readKey: async () => ({ key: "dl_sk_saved", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
        provider: async () => undefined,
        version: async () => "3.37.4",
        fetch: fetchImpl,
        signIn: async () => assert.fail("a non-terminal start never signs in"),
        withKey: async (key, version, env, run) => (keys.push({ key: key.key, version }), await run()),
        run: async (_command, _args, env) => (calls.push({ env }), 0),
        env: { PATH: "/usr/bin", HOME: "/nonexistent-home" },
      });
      assert.equal(code, 0);
      assert.deepEqual(keys, [{ key: "dl_sk_saved", version: "3.37.4" }]);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.env.AUTOPILOT_DL_FREE_TOKEN, "dl_sk_saved");
      assert.equal(calls[0]!.env.AUTOPILOT_PROVIDER, "directionally-local");
      assert.deepEqual(t.out, []);
    }
  });

  it("TTY with no saved key still signs in and resumes", async () => {
    const calls: Array<{ env: Record<string, string | undefined> }> = [];
    let logins = 0;
    const t = io();
    const code = await acpCommand([], t.io, {
      autopilot: async () => autopilot,
      supportsAcp: async () => true,
      terminal: true,
      readKey: async () => undefined,
      provider: async () => undefined,
      version: async () => "3.37.4",
      fetch: async () => assert.fail("no saved key to check"),
      signIn: async () => (logins++, { key: "dl_sk_fresh", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      withKey: async (_key, _version, _env, run) => await run(),
      run: async (_command, _args, env) => (calls.push({ env }), 7),
      env: { PATH: "/usr/bin", HOME: "/nonexistent-home" },
    });
    assert.equal(code, 7);
    assert.equal(logins, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.env.AUTOPILOT_DL_FREE_TOKEN, "dl_sk_fresh");
    assert.deepEqual(t.out, []);
  });
});

describe("zedSettingsPath", () => {
  it("is ~/.config/zed on macOS, XDG on Linux, %APPDATA%\\Zed on Windows", () => {
    assert.equal(zedSettingsPath({}, "darwin", "/Users/a"), "/Users/a/.config/zed/settings.json");
    assert.equal(zedSettingsPath({ XDG_CONFIG_HOME: "/x" }, "darwin", "/Users/a"), "/Users/a/.config/zed/settings.json");
    assert.equal(zedSettingsPath({}, "linux", "/home/a"), "/home/a/.config/zed/settings.json");
    assert.equal(zedSettingsPath({ XDG_CONFIG_HOME: "/x" }, "linux", "/home/a"), "/x/zed/settings.json");
    assert.equal(zedSettingsPath({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a"), join("C:\\Users\\a\\AppData\\Roaming", "Zed", "settings.json"));
  });
});

describe("dl zed", () => {
  let dir: string;
  let settings: string;
  const now = () => new Date("2026-11-25T03:00:00Z");
  const base = (): ZedDeps => ({
    settingsPath: settings,
    node: "/usr/bin/node",
    dlScript: "/opt/dl/bin/directionallylocal.mjs",
    env: {},
    autopilot: async () => autopilot,
    supportsAcp: async () => true,
    auth: async () => ({ active: "directionally-local", setUp: true }),
    signIn: async () => {
      throw new Error("not expected");
    },
    readKey: async () => undefined,
    provider: async () => undefined,
    interactive: true,
    now,
  });
  const entry = zedAgentEntry("/usr/bin/node", "/opt/dl/bin/directionallylocal.mjs");

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dl-zed-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the settings file when Zed has none yet", async () => {
    settings = join(dir, "fresh", "zed", "settings.json");
    const t = io();
    assert.equal(await zedCommand([], t.io, base()), 0);
    const parsed = parseJsonc(await readFile(settings, "utf8")) as Record<string, Record<string, unknown>>;
    assert.deepEqual(parsed.agent_servers![ZED_AGENT_NAME], entry);
    assert.match(t.out.join(""), /Added Autopilot by dl.new/);
    assert.equal((await readdir(join(dir, "fresh", "zed"))).length, 1, "no backup of a file that didn't exist");
  });

  it("adds the entry to existing settings after a backup, changing nothing else", async () => {
    await mkdir(join(dir, "existing"), { recursive: true });
    settings = join(dir, "existing", "settings.json");
    const original = `// my settings\n{\n  "vim_mode": true, // yes\n  "agent_servers": { "Other": { "type": "custom", "command": "other" } },\n}\n`;
    await writeFile(settings, original);
    const t = io();
    assert.equal(await zedCommand([], t.io, base()), 0);
    const text = await readFile(settings, "utf8");
    assert.ok(text.includes(`"vim_mode": true, // yes`));
    const parsed = parseJsonc(text) as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(parsed.agent_servers!).sort(), [ZED_AGENT_NAME, "Other"].sort());
    const backup = `${settings}.dl-backup-2026-11-25T03-00-00-000Z`;
    assert.equal(await readFile(backup, "utf8"), original);
    assert.match(t.out.join(""), /Backup: /);

    // Again: already there, nothing written.
    const again = io();
    assert.equal(await zedCommand([], again.io, base()), 0);
    assert.match(again.out.join(""), /already in Zed's agents/);
    assert.equal(await readFile(settings, "utf8"), text);

    // remove: back to the original settings.
    const removed = io();
    assert.equal(await zedCommand(["remove"], removed.io, { ...base(), now: () => new Date("2026-11-25T03:00:01Z") }), 0);
    assert.deepEqual(parseJsonc(await readFile(settings, "utf8")), parseJsonc(original));
  });

  it("writes through a symlinked settings.json instead of replacing the link", async () => {
    const real = join(dir, "dotfiles-settings.json");
    await writeFile(real, "{}\n");
    await mkdir(join(dir, "linked"), { recursive: true });
    settings = join(dir, "linked", "settings.json");
    await symlink(real, settings);
    assert.equal(await zedCommand([], io().io, base()), 0);
    assert.ok((await lstat(settings)).isSymbolicLink());
    assert.ok(((parseJsonc(await readFile(real, "utf8")) as Record<string, Record<string, unknown>>).agent_servers![ZED_AGENT_NAME]));
  });

  it("leaves a settings file it can't read untouched", async () => {
    settings = join(dir, "broken.json");
    await writeFile(settings, `{ "theme": `);
    const t = io();
    assert.equal(await zedCommand([], t.io, base()), 1);
    assert.equal(await readFile(settings, "utf8"), `{ "theme": `);
    assert.match(t.err.join(""), /wasn't changed/);
  });

  it("signs in to the free tier first when Autopilot has no provider", async () => {
    settings = join(dir, "signin", "settings.json");
    let signedIn = 0;
    const t = io();
    const code = await zedCommand([], t.io, { ...base(), auth: async () => ({ active: "openrouter", setUp: false }), signIn: async () => (signedIn++, 0) });
    assert.equal(code, 0);
    assert.equal(signedIn, 1);

    // A failed sign-in leaves Zed's settings alone.
    settings = join(dir, "signin-failed", "settings.json");
    const failed = io();
    assert.equal(await zedCommand([], failed.io, { ...base(), auth: async () => ({ active: "openrouter", setUp: false }), signIn: async () => 1 }), 1);
    await assert.rejects(readFile(settings, "utf8"));
  });

  it("--print shows the entry without writing anything", async () => {
    settings = join(dir, "print", "settings.json");
    const t = io();
    assert.equal(await zedCommand(["--print"], t.io, base()), 0);
    assert.deepEqual(JSON.parse(t.out.join("")), { agent_servers: { [ZED_AGENT_NAME]: entry } });
    await assert.rejects(readFile(settings, "utf8"));
  });

  it("needs no sign-in when dl has a key: Autopilot runs on the person's plan (and the line says so)", async () => {
    settings = join(dir, "key", "settings.json");
    let signedIn = 0;
    const env: Record<string, string | undefined> = {};
    const t = io();
    const code = await zedCommand([], t.io, {
      ...base(),
      env,
      readKey: async () => ({ key: "dl_sk_saved", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      // Autopilot itself has no provider saved: it's dl acp that hands the key over.
      auth: async () => ({ active: "directionally-local", setUp: true }),
      signIn: async () => (signedIn++, 0),
    });
    assert.equal(code, 0);
    assert.equal(signedIn, 0);
    assert.equal(env.AUTOPILOT_DL_FREE_TOKEN, "dl_sk_saved", "the key is in place for the check and for what Zed runs");
    assert.equal(env.AUTOPILOT_PROVIDER, "directionally-local");
    assert.match(t.out.join(""), /Autopilot's provider: your dl plan \(Zed uses the same\)/);
  });
});

describe("dl acp / dl zed routing", () => {
  it("passes every argument through, and gives dl acp no stdout of its own", async () => {
    const { main } = await import("../cli.js");
    const seen: Array<{ name: string; args: string[]; outIsErr: boolean }> = [];
    const t = io();
    const fake = (name: string) => async (args: string[], sink: { out: (s: string) => void; err: (s: string) => void }) => {
      sink.out("x");
      seen.push({ name, args, outIsErr: t.err.includes("x") });
      return 0;
    };
    assert.equal(await main(["acp", "--login"], t.io, { acp: fake("acp") }), 0);
    assert.equal(await main(["zed", "remove"], t.io, { zed: fake("zed") }), 0);
    assert.deepEqual(seen.map((s) => [s.name, s.args]), [["acp", ["--login"]], ["zed", ["remove"]]]);
    assert.equal(seen[0]!.outIsErr, true, "dl acp's messages go to stderr");
    assert.deepEqual(t.out, ["x"], "only dl zed wrote to stdout");
  });
});
