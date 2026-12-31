import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { copyFile as fsCopyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { main } from "../cli.js";
import type { InstallState } from "../state.js";
import { hookEntry, installHook } from "./claude-code-hook.js";
import { removeSavedRemotes, saveRemote } from "./config.js";
import { DL_TABLE_MARKER, setGrokModels } from "./grok.js";
import { setClineProvider, clineSettingsPath } from "./cline.js";
import { MARKER } from "./opencode-hook.js";
import { MARKER as PI_MARKER } from "./pi-hook.js";
import { t3RemoveCommand, t3SetupCommand } from "./t3-setup.js";
import { laptopUninstall, laptopUninstallPlan, isDlSetupRemote, localAgentUninstallOptions, RC_MARKER, withoutRcLines, type LaptopUninstallOptions } from "./uninstall.js";

let home: string;
let dlHome: string;

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A home directory as the install script, dl and Autopilot leave it, plus things that aren't dl's. */
function installed() {
  dlHome = join(home, ".directionallylocal");
  write(join(dlHome, "bin", "dl"), "#!/bin/sh\n# Written by the Directionally Local install script.\nexec node dl.mjs \"$@\"\n");
  write(join(dlHome, "bin", "directionallylocal"), "#!/bin/sh\n# Written by the Directionally Local install script.\n");
  write(join(dlHome, "dl", "lib", "node_modules", "directionallylocal", "package.json"), "{}");
  write(join(dlHome, "node", "bin", "node"), "");
  // Links: ours in ~/.local/bin; someone else's directionallylocal; a real file in ~/bin.
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync(join(dlHome, "bin", "dl"), join(home, ".local", "bin", "dl"));
  symlinkSync("/usr/local/bin/something-else", join(home, ".local", "bin", "directionallylocal"));
  write(join(home, "bin", "dl"), "#!/bin/sh\necho my own dl\n");
  symlinkSync(join(dlHome, "bin", "directionallylocal"), join(home, "bin", "directionallylocal"));
  // Startup files: the script's block in .zshrc; a look-alike the person wrote in .bashrc; the fish file.
  write(join(home, ".zshrc"), `alias ll='ls -l'\n\n${RC_MARKER}\nexport PATH="${dlHome}/bin:$PATH"\nexport EDITOR=vim\n`);
  write(join(home, ".bashrc"), `# my path\nexport PATH="${dlHome}/bin:$PATH"\n`);
  write(join(home, ".config", "fish", "conf.d", "directionallylocal.fish"), `\n${RC_MARKER}\nset -gx PATH "${dlHome}/bin" $PATH\n`);
  write(join(home, ".config", "directionallylocal", "config.json"), "{}");
  write(join(home, ".config", "autopilot", "config.json"), JSON.stringify({
    provider: "directionally-local",
    providers: { "directionally-local": { apiKey: "access-1", refreshToken: "refresh-1", expiresAt: 1, model: "m" }, openrouter: { apiKey: "or-key" } },
  }));
  write(join(home, ".local", "share", "autopilot", "sessions", "a.json"), "{}");
  write(join(home, ".local", "state", "autopilot", "runs.db"), "");
  write(join(home, "project", ".autopilot", "memory.db"), "keep");
  write(join(home, ".claude", "settings.json"), JSON.stringify({ theme: "dark", hooks: { StopFailure: [hookEntry()] } }));
}

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => { out += t; }, err: (t: string) => { err += t; } }, out: () => out, err: () => err };
}

/** Every file under `root`, by path, read as utf8. */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files[path] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return files;
}

function fakeFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ revoked: true, sessions: 1 }), { status: 200 });
  };
  return { calls, fetch };
}

function options(extra: Partial<LaptopUninstallOptions> & { io: LaptopUninstallOptions["io"] }): LaptopUninstallOptions {
  return {
    env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
    home,
    platform: "linux",
    packageRoot: join(dlHome, "dl", "lib", "node_modules", "directionallylocal"),
    installedWithNpm: false,
    now: () => new Date("2026-11-05T00:00:00Z"),
    ...extra,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dl-uninstall-"));
  installed();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("withoutRcLines", () => {
  it("takes out the marker, the PATH line after it and the blank line before, nothing else", () => {
    const bin = "/h/.directionallylocal";
    assert.equal(withoutRcLines(`a\n\n${RC_MARKER}\nexport PATH="${bin}/bin:$PATH"\nb\n`, bin), "a\nb\n");
    assert.equal(withoutRcLines(`${RC_MARKER}\nset -gx PATH "${bin}/bin" $PATH\n`, bin), "");
    assert.equal(withoutRcLines(`export PATH="${bin}/bin:$PATH"\n`, bin), undefined, "a line the person wrote stays");
    assert.equal(withoutRcLines(`${RC_MARKER}\nexport PATH="/elsewhere/bin:$PATH"\n`, bin), undefined, "another DL_HOME's lines stay");
  });
});

describe("dl uninstall on a laptop", () => {
  it("removes exactly what dl put there, signs out of the free tier, and keeps the rest", async () => {
    const { calls, fetch } = fakeFetch();
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, fetch })), 0, io.err());

    assert.ok(!existsSync(dlHome), "DL_HOME is gone");
    assert.ok(!existsSync(join(home, ".config", "directionallylocal")));
    // Links: only the ones into DL_HOME.
    assert.ok(!existsSync(join(home, ".local", "bin", "dl")) && !lstatExists(join(home, ".local", "bin", "dl")));
    assert.equal(readlinkSync(join(home, ".local", "bin", "directionallylocal")), "/usr/local/bin/something-else");
    assert.equal(readFileSync(join(home, "bin", "dl"), "utf8"), "#!/bin/sh\necho my own dl\n");
    assert.ok(!lstatExists(join(home, "bin", "directionallylocal")));
    // Startup files.
    assert.equal(readFileSync(join(home, ".zshrc"), "utf8"), "alias ll='ls -l'\nexport EDITOR=vim\n");
    assert.match(readFileSync(join(home, ".zshrc.dl-uninstall.bak"), "utf8"), /Directionally Local \(dl\)/);
    assert.equal(readFileSync(join(home, ".bashrc"), "utf8"), `# my path\nexport PATH="${dlHome}/bin:$PATH"\n`);
    assert.ok(!existsSync(join(home, ".bashrc.dl-uninstall.bak")));
    assert.ok(!existsSync(join(home, ".config", "fish", "conf.d", "directionallylocal.fish")), "the fish file was only ours");
    // Claude Code's hook out, its other settings kept.
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")), { theme: "dark" });
    // Free tier: revoked like Autopilot's /logout, and the dead tokens dropped; the rest of Autopilot stays.
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://free.directionallylocal.com/v1/token/revoke");
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer access-1");
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { refresh_token: "refresh-1" });
    const config = JSON.parse(readFileSync(join(home, ".config", "autopilot", "config.json"), "utf8"));
    assert.deepEqual(config.providers, { "directionally-local": { model: "m" }, openrouter: { apiKey: "or-key" } });
    assert.ok(existsSync(join(home, ".local", "share", "autopilot", "sessions", "a.json")));
    assert.ok(existsSync(join(home, ".local", "state", "autopilot")));
    assert.ok(existsSync(join(home, "project", ".autopilot", "memory.db")));

    assert.match(io.out(), /✓ signed out of the free tier/);
    assert.match(io.out(), /✓ removed the dl PATH lines from ~\/\.zshrc \(backup ~\/\.zshrc\.dl-uninstall\.bak\)/);
    assert.match(io.out(), /✓ removed ~\/\.local\/bin\/dl\n/);
    assert.match(io.out(), /✓ removed ~\/\.directionallylocal \(dl, its Node\.js and Autopilot\)/);
    assert.doesNotMatch(io.out(), /\.local\/bin\/directionallylocal|~\/bin\/dl\n/);
  });

  it("--purge also removes Autopilot's settings, sign-ins and history, never a project's .autopilot", async () => {
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, purge: true, fetch: fakeFetch().fetch })), 0, io.err());
    for (const dir of [join(home, ".config", "autopilot"), join(home, ".local", "share", "autopilot"), join(home, ".local", "state", "autopilot")]) {
      assert.ok(!existsSync(dir), dir);
    }
    assert.ok(existsSync(join(home, "project", ".autopilot", "memory.db")));
    assert.ok(existsSync(join(home, ".local", "share")), "only Autopilot's folder in it");
  });

  it("asks first, and without a terminal or --yes removes nothing", async () => {
    const refused = capture();
    assert.equal(await laptopUninstall(options({ io: refused.io, fetch: async () => { throw new Error("no network call before yes"); } })), 1);
    assert.match(refused.err(), /Nothing was removed: dl uninstall asks first, and there's no terminal to ask on\. To go ahead: dl uninstall --yes/);
    assert.ok(existsSync(dlHome) && existsSync(join(home, ".config", "directionallylocal")));
    assert.match(readFileSync(join(home, ".zshrc"), "utf8"), /Directionally Local/);

    const questions: string[] = [];
    const declined = capture();
    assert.equal(await laptopUninstall(options({ io: declined.io, confirm: async (q) => { questions.push(q); return false; } })), 1);
    assert.deepEqual(questions, ["Remove dl from this computer? [y/N] "]);
    assert.ok(existsSync(dlHome));
    // What it would remove is listed before the question.
    assert.match(declined.out(), /- ~\/\.directionallylocal[\s\S]*- ~\/\.local\/bin\/dl[\s\S]*the dl PATH lines in ~\/\.zshrc/);

    const accepted = capture();
    assert.equal(await laptopUninstall(options({ io: accepted.io, confirm: async () => true, fetch: fakeFetch().fetch })), 0);
    assert.ok(!existsSync(dlHome));
  });

  it("keeps a DL_HOME that isn't the install script's, and never deletes the home directory", async () => {
    const elsewhere = join(home, "work");
    write(join(elsewhere, "notes.txt"), "mine");
    const io = capture();
    await laptopUninstall(options({ io: io.io, yes: true, env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), DL_HOME: elsewhere }, fetch: fakeFetch().fetch }));
    assert.ok(existsSync(join(elsewhere, "notes.txt")));
    assert.match(io.out(), /kept ~\/work: it doesn't look like the install script's folder/);

    assert.equal(laptopUninstallPlan({ env: { HOME: home, DL_HOME: home }, home, packageRoot: "/x" }).dlHomeIsOurs, false);
    assert.equal(laptopUninstallPlan({ env: { HOME: home, DL_HOME: "/" }, home, packageRoot: "/x" }).dlHomeIsOurs, false);
  });

  it("finds a custom DL_HOME from where dl runs, and its startup lines", async () => {
    const custom = join(home, "tools", "dl");
    write(join(custom, "bin", "dl"), "#!/bin/sh\n# Written by the Directionally Local install script.\n");
    write(join(home, ".profile"), `x\n\n${RC_MARKER}\nexport PATH="${custom}/bin:$PATH"\n`);
    const plan = laptopUninstallPlan({ env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config") }, home, packageRoot: join(custom, "dl", "lib", "node_modules", "directionallylocal") });
    assert.equal(plan.dlHome, custom);
    assert.ok(plan.dlHomeIsOurs);
    assert.deepEqual(plan.rcFiles, [join(home, ".profile")]);
  });

  it("resolves dl's files under the injected home, never the real user's", () => {
    // remotesPath() and autopilotConfigFile() fall back to homedir(); with no HOME in env, every
    // path must still stay inside the injected `home` for callers (tests) that pass only `home`.
    const plan = laptopUninstallPlan({ env: {}, home });
    for (const path of [plan.autopilotConfig, plan.t3Settings, plan.t3State, plan.grokConfig, plan.remotesFile, plan.dlStateDir]) {
      assert.ok(path === home || path.startsWith(`${home}/`), `${path} is outside the injected home`);
    }
    assert.equal(plan.autopilotConfig, join(home, ".config", "autopilot", "config.json"));
    assert.equal(plan.remotesFile, join(home, ".config", "autopilot", "remotes.json"));
    assert.equal(plan.t3Settings, join(home, ".t3", "userdata", "settings.json"));
    assert.equal(plan.t3State, join(home, ".config", "directionallylocal", "t3-setup.json"));
    assert.equal(plan.grokConfig, join(home, ".grok", "config.toml"));
    assert.equal(plan.dlStateDir, join(home, ".local", "state", "directionallylocal"));
  });

  it("only dl setup's places are dl's to remove: the stamp, or the two legacy shapes", async () => {
    const base = { url: "https://x.example.com", token: "t", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-01T00:00:00.000Z" };
    // A person's own remote, no ssh and not dl's name: not dl's.
    assert.equal(isDlSetupRemote({ ...base, name: "work" }), false, "a person's own remote");
    // Legacy local pair: dl setup wrote this-computer with no ssh (src/local/setup.ts).
    assert.equal(isDlSetupRemote({ ...base, name: "this-computer" }), true, "legacy local this-computer");
    // Legacy server pair: dl setup wrote <alias> with ssh and an aster_ token (src/laptop/setup.ts).
    assert.equal(isDlSetupRemote({ ...base, name: "dl-box", ssh: { target: "box" }, token: "aster_box" }), true, "legacy server pair");
    assert.equal(isDlSetupRemote({ ...base, name: "stamped", managedBy: "dl-setup" }), true, "stamped by dl setup");

    const remotesFile = join(home, ".config", "autopilot", "remotes.json");
    write(remotesFile, JSON.stringify({ version: 1, remotes: [
      { ...base, name: "work" },
      { ...base, name: "this-computer" },
      { ...base, name: "dl-box", ssh: { target: "box" }, token: "aster_box" },
    ] }));
    const plan = laptopUninstallPlan({ env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config") }, home });
    assert.deepEqual(plan.setupRemotes, ["this-computer", "dl-box"], "both legacy shapes are planned for removal, not the person's");

    const removed = await removeSavedRemotes(isDlSetupRemote, remotesFile);
    assert.deepEqual(removed?.removed.map((entry) => entry.name), ["this-computer", "dl-box"]);
    const after = JSON.parse(readFileSync(remotesFile, "utf8")) as { remotes: Array<{ name: string; token: string }> };
    assert.deepEqual(after.remotes.map((entry) => entry.name), ["work"], "the person's remote survives");
    assert.equal(after.remotes[0]!.token, "t");
    assert.equal(readFileSync(remotesFile, "utf8").includes("aster_box"), false, "the server bearer token is gone");
  });

  it("finds v1 dl-new and dl's own dl-claude shape, but not a person's instance with dl's id", () => {
    const t3 = join(home, ".t3", "userdata", "settings.json");
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    write(t3, JSON.stringify({ providerInstances: { "dl-new": { driver: "claudeAgent", displayName: "dl.new" } } }));
    assert.equal(laptopUninstallPlan({ env, home }).t3Setup, true, "v1 dl-new is detected");
    write(t3, JSON.stringify({ providerInstances: { "dl-claude": { driver: "claudeAgent", displayName: "my claude" } } }));
    assert.equal(laptopUninstallPlan({ env, home }).t3Setup, false, "a person's own instance with dl's id isn't dl's");
    write(t3, JSON.stringify({ providerInstances: { "dl-claude": { driver: "claudeAgent", displayName: "dl claude" } } }));
    assert.equal(laptopUninstallPlan({ env, home }).t3Setup, true, "dl's own instance is detected");
  });

  it("stops agents set up on this computer first; a sign-out that can't reach the service doesn't block", async () => {
    write(join(home, ".directionallylocal", "state.json"), "{}");
    let stopped = false;
    const io = capture();
    const code = await laptopUninstall(options({ io: io.io, yes: true, stopLocalAgents: async () => { stopped = existsSync(dlHome); }, fetch: async () => { throw new Error("offline"); } }));
    assert.equal(code, 0);
    assert.ok(stopped, "before DL_HOME went");
    assert.ok(!existsSync(dlHome));
    assert.match(io.out(), /couldn't reach the free tier to sign out/);
  });

  it("an rc file it can't write is reported, and the rest still goes", async () => {
    // A directory where the backup would go makes the edit fail, for root as well.
    mkdirSync(join(home, ".zshrc.dl-uninstall.bak"));
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, fetch: fakeFetch().fetch })), 0);
    assert.match(io.out(), /couldn't edit ~\/\.zshrc .*remove the "# Directionally Local \(dl\)" line and the PATH line after it yourself/);
    assert.ok(!existsSync(dlHome));
    // A problem remains, so dl doesn't claim it is fully removed.
    assert.doesNotMatch(io.out(), /dl is removed from this computer\./);
    assert.match(io.out(), /dl is not fully removed; see the problems above\./);
  });

  it("undoes dl setup, dl grok, dl t3 setup and the Claude Code hook, leaving nothing of dl's outside DL_HOME", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };

    const t3Path = join(home, ".t3", "userdata", "settings.json");
    const originalT3 = {
      theme: "dark",
      customModels: [{ slug: "mine", name: "Mine" }],
      providerInstances: { claude: { driver: "claudeAgent", enabled: true } },
      providerModelPreferences: { claude: { hiddenModels: ["claude-haiku-4-5"] } },
      defaultModelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
    };
    write(t3Path, `${JSON.stringify(originalT3, null, 2)}\n`);
    const t3Before = readFileSync(t3Path, "utf8");

    const grokPath = join(home, ".grok", "config.toml");
    const grokBefore = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\nbase_url = "https://api.x.ai/v1"\n\n[model.dl-mine]\nmodel = "mine"\nbase_url = "https://example.test/v1"\n`;
    write(grokPath, grokBefore);

    const claudePath = join(home, ".claude", "settings.json");
    write(claudePath, `${JSON.stringify({ theme: "dark", permissions: { allow: ["Bash"] } }, null, 2)}\n`);
    const claudeBefore = readFileSync(claudePath, "utf8");

    const remotesFile = join(home, ".config", "autopilot", "remotes.json");
    await saveRemote({ name: "work", url: "https://work.example.com", token: "aster_work", credentialId: "cred-work", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-01T00:00:00.000Z" }, remotesFile);
    await saveRemote({ name: "box", url: "http://127.0.0.1:4096", token: "aster_box", credentialId: "cred-box", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-01T00:00:00.000Z", ssh: { target: "box" }, managedBy: "dl-setup" }, remotesFile);

    const stateDir = join(home, ".local", "state", "directionallylocal");
    write(join(stateDir, "agent.json"), "{}");
    write(join(stateDir, "model.json"), "{}");
    write(join(stateDir, "proxy", "token"), "t");
    write(join(stateDir, "proxy", "pid"), "1");
    write(join(stateDir, "proxy", "log"), "");

    // dl t3 setup
    assert.equal(await t3SetupCommand([], capture().io, {
      env,
      readDlKey: async () => ({ key: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return new Response(null, { status: 200 });
      },
      models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
      terminal: false,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);

    // dl grok: a run that left dl's tables behind (no cleanup).
    const grok = await setGrokModels(grokPath, { origin: "https://free.test", models: [{ id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", contextWindow: 1000, maxOutputTokens: 100, vision: false }] }, { runId: "42" });
    assert.ok(!("error" in grok));

    // The Claude Code hook.
    assert.equal(await installHook({ io: capture().io, file: claudePath, confirm: async () => true, now: () => new Date("2026-11-05T00:00:00Z") }), 0);

    // dl's pieces are there.
    assert.match(readFileSync(t3Path, "utf8"), /dl-claude/);
    assert.ok(readFileSync(grokPath, "utf8").includes(DL_TABLE_MARKER));
    assert.ok(existsSync(`${t3Path}.bak`));
    assert.ok(existsSync(`${grokPath}.dl-backup`));
    assert.match(readFileSync(claudePath, "utf8"), /dl claude-code hook notify/);
    assert.match(readFileSync(remotesFile, "utf8"), /"box"/);

    const before = snapshot(home);
    assert.ok(Object.values(before).some((text) => text.includes("dl-claude")), "the snapshot has dl's pieces");

    const io = capture();
    const options = {
      io: io.io,
      env,
      home,
      platform: "linux" as const,
      packageRoot: join(home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal"),
      installedWithNpm: false,
      yes: true,
      fetch: fakeFetch().fetch,
      now: () => new Date("2026-11-05T00:00:00Z"),
      // Injected so no real process is inspected or signalled.
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    };
    assert.equal(await laptopUninstall(options), 0, io.err());

    // (a) nothing of dl's left in any file.
    for (const [file, text] of Object.entries(snapshot(home))) {
      for (const needle of ["dl-claude", "managed by dl (dl grok)", "DL_GROK_API_KEY", "dl_sk_", "dl_ak_", "dl claude-code hook notify"]) {
        assert.equal(text.includes(needle), false, `${file} still has ${needle}`);
      }
    }
    // (b) T3 Code's settings are back exactly.
    assert.equal(readFileSync(t3Path, "utf8"), t3Before);
    // (c) Grok Build's config is back exactly, the person's unmarked dl-mine table included.
    assert.equal(readFileSync(grokPath, "utf8"), grokBefore);
    // (d) The person's remote stays; dl setup's is gone.
    assert.ok(existsSync(remotesFile));
    const remotes = JSON.parse(readFileSync(remotesFile, "utf8")) as { remotes: Array<{ name: string }>; default?: string };
    assert.deepEqual(remotes.remotes.map((entry) => entry.name), ["work"]);
    assert.equal(remotes.default, "work");
    // (e) Claude Code's settings are back exactly.
    assert.equal(readFileSync(claudePath, "utf8"), claudeBefore);
    // (f) No backups or run registry left.
    for (const file of Object.keys(snapshot(home))) assert.equal(basename(file).includes(".dl-backup"), false, file);
    assert.equal(existsSync(`${t3Path}.bak`), false);
    assert.equal(existsSync(`${grokPath}.dl-backup`), false);
    assert.equal(existsSync(join(home, ".grok", ".dl-grok")), false);
    assert.equal(existsSync(join(home, ".config", "directionallylocal")), false);
    assert.equal(existsSync(join(home, ".local", "state", "directionallylocal")), false);

    // Idempotent: a second run removes nothing and still succeeds.
    const again = capture();
    assert.equal(await laptopUninstall({ ...options, io: again.io }), 0, again.err());
  });

  it("undo plan finds dl's Cline provider settings, and removing them restores the person's other providers", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const path = clineSettingsPath({ HOME: home });
    const before = `${JSON.stringify({ version: 1, lastUsedProvider: "anthropic", modes: {}, providers: { anthropic: { settings: { provider: "anthropic", apiKey: "sk-ant", model: "claude-sonnet-5.5" }, updatedAt: "2026-01-01T00:00:00.000Z", tokenSource: "manual" } } }, null, 2)}\n`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, before);
    const run = await setClineProvider(path, { origin: "https://free.directionallylocal.com", key: "dl_sk_test", models: [{ id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", contextWindow: 1000, maxOutputTokens: 100, vision: false }], plan: null }, { runId: "42" });
    assert.ok(!("error" in run));
    assert.equal(laptopUninstallPlan({ env, home }).clineSetup, true);
    // A backup of the changed file exists; uninstall removes dl's entry and the backup.
    const { removeClineSetupQuietly } = await import("./cline.js");
    const removed = await removeClineSetupQuietly({ clineSettings: path });
    assert.equal(removed.removed, true);
    assert.equal(removed.problem, undefined);
    const after = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(after.providers["openai-compatible"], undefined, "dl's provider entry is gone");
    assert.equal(after.providers.anthropic.settings.apiKey, "sk-ant", "the person's provider is untouched");
    assert.equal(existsSync(path + ".dl-backup"), false);
    assert.equal(laptopUninstallPlan({ env, home }).clineSetup, false);
  });

  it("undo plan leaves someone's own openai-compatible entry (OpenRouter) alone", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const path = clineSettingsPath({ HOME: home });
    // What cline auth writes for the person's own provider: same shape and tokenSource as dl's.
    const own = `${JSON.stringify({ version: 1, lastUsedProvider: "openai-compatible", modes: {}, providers: { "openai-compatible": { settings: { provider: "openai-compatible", apiKey: "sk-or-v1-abc123", model: "deepseek/deepseek-v4.1-flash-1214", baseUrl: "https://openrouter.ai/api/v1" }, updatedAt: "2026-12-30T00:00:00.000Z", tokenSource: "manual" } } }, null, 2)}\n`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, own);
    assert.equal(laptopUninstallPlan({ env, home }).clineSetup, false, "dl doesn't list Cline's settings as its own");
    const { removeClineSetupQuietly } = await import("./cline.js");
    const removed = await removeClineSetupQuietly({ clineSettings: path });
    assert.equal(removed.removed, false);
    assert.equal(removed.fileRemoved, false);
    assert.equal(readFileSync(path, "utf8"), own, "the person's OpenRouter entry is still there, byte for byte");
  });

  it("keeps t3-setup.json and dl installed (and warns) when T3 Code is running and the undo can't run", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const t3Path = join(home, ".t3", "userdata", "settings.json");
    write(t3Path, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    assert.equal(await t3SetupCommand([], capture().io, {
      env,
      readDlKey: async () => ({ key: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return new Response(null, { status: 200 });
      },
      models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
      terminal: false,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);
    // DL_HOME exists, as the install script leaves it.
    const dlHome = join(home, ".directionallylocal");
    write(join(dlHome, "bin", "dl"), "#!/bin/sh\n# Written by the Directionally Local install script.\n");
    // T3 Code's server is running now (a fake pid, so no real process is inspected).
    write(join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242 }));

    const io = capture();
    assert.equal(await laptopUninstall({
      io: io.io,
      env,
      home,
      platform: "linux",
      packageRoot: join(home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal"),
      installedWithNpm: false,
      yes: true,
      fetch: fakeFetch().fetch,
      now: () => new Date("2026-11-05T00:00:00Z"),
      pidAlive: (pid) => pid === 4242,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => "t3 serve --port 3773",
    }), 0, io.err());

    const statePath = join(home, ".config", "directionallylocal", "t3-setup.json");
    assert.ok(existsSync(statePath), "the state a later dl t3 remove needs is kept");
    assert.match(readFileSync(t3Path, "utf8"), /dl-claude/, "T3 Code's settings were left alone");
    assert.ok(existsSync(dlHome), "dl is left installed so the person can quit T3 Code and retry");
    assert.match(io.out(), /couldn't remove dl claude from T3 Code/);
    // The guidance must be runnable: dl is still installed, so it says to quit and retry, never
    // to run `kill <pid> && dl uninstall` (which would race the dl it is still running from).
    assert.match(io.out(), /Quit T3 Code \(Cmd\+Q\) and run dl uninstall again to finish; dl is left installed until it succeeds\./);
    assert.doesNotMatch(io.out(), /kill 4242 && dl uninstall/);
    assert.match(io.out(), /kept .*t3-setup\.json/);
  });

  it("names the recorded settings path, not the env default, when the T3 undo fails", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const base = join(home, "custom-t3");
    const customPath = join(base, "userdata", "settings.json");
    mkdirSync(join(base, "userdata"), { recursive: true });
    write(customPath, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    assert.equal(await t3SetupCommand([], capture().io, {
      env: { ...env, T3CODE_HOME: base },
      readDlKey: async () => ({ key: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return new Response(null, { status: 200 });
      },
      models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
      terminal: false,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);
    // A live server keeps the custom settings in memory.
    write(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242 }));

    const io = capture();
    assert.equal(await laptopUninstall({
      io: io.io,
      env, // no T3CODE_HOME: only the recorded path can find dl's instance
      home,
      platform: "linux",
      packageRoot: join(home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal"),
      installedWithNpm: false,
      yes: true,
      fetch: fakeFetch().fetch,
      now: () => new Date("2026-11-05T00:00:00Z"),
      pidAlive: (pid) => pid === 4242,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => "t3 serve --port 3773",
    }), 0, io.err());

    // The by-hand line must name the path dl actually wrote, not the env-derived default (the
    // target listing above legitimately names both, so check the warning line itself).
    const byHand = io.out().split("\n").find((line) => line.includes("remove providerInstances.dl-claude from"));
    assert.ok(byHand, io.out());
    assert.match(byHand!, /custom-t3\/userdata\/settings\.json/, "the warning names the path dl actually wrote");
    assert.doesNotMatch(byHand!, /~\/\.t3\/userdata\/settings\.json/, "the warning doesn't name the env default");
  });

  it("keeps only t3-setup.json when the T3 undo fails, removing the sign-in and other settings", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const t3Path = join(home, ".t3", "userdata", "settings.json");
    write(t3Path, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    assert.equal(await t3SetupCommand([], capture().io, {
      env,
      readDlKey: async () => ({ key: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return new Response(null, { status: 200 });
      },
      models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
      terminal: false,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);
    const configDir = join(home, ".config", "directionallylocal");
    write(join(configDir, "dl-key.json"), JSON.stringify({ key: "dl_sk_secret" }));
    write(join(configDir, "config.json"), "{}");
    write(join(configDir, "sessions.json"), "{}");
    write(join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242 }));

    const io = capture();
    assert.equal(await laptopUninstall({
      io: io.io,
      env,
      home,
      platform: "linux",
      packageRoot: join(home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal"),
      installedWithNpm: false,
      yes: true,
      fetch: fakeFetch().fetch,
      now: () => new Date("2026-11-05T00:00:00Z"),
      pidAlive: (pid) => pid === 4242,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => "t3 serve --port 3773",
    }), 0, io.err());

    assert.ok(existsSync(join(configDir, "t3-setup.json")), "the restore record is kept");
    for (const gone of ["dl-key.json", "config.json", "sessions.json"]) {
      assert.equal(existsSync(join(configDir, gone)), false, `${gone} is gone`);
    }
    assert.match(io.out(), /removed dl's sign-in and other settings/);
    assert.match(io.out(), /kept .*t3-setup\.json/);

    // Keeping only the state is enough: dl t3 remove still restores T3 Code's settings.
    write(join(home, ".t3", "userdata", "server-runtime.json"), "{}");
    const remove = capture();
    assert.equal(await t3RemoveCommand([], remove.io, {
      env,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);
    assert.deepEqual(JSON.parse(readFileSync(t3Path, "utf8")), { theme: "dark" });
  });

  it("darwin: reports a running server without ever calling osascript when deps are injected", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const t3Path = join(home, ".t3", "userdata", "settings.json");
    write(t3Path, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    assert.equal(await t3SetupCommand([], capture().io, {
      env,
      readDlKey: async () => ({ key: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return new Response(null, { status: 200 });
      },
      models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
      terminal: false,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);
    write(join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242 }));

    const calls: string[] = [];
    const io = capture();
    assert.equal(await laptopUninstall({
      io: io.io,
      env,
      home,
      platform: "darwin",
      packageRoot: join(home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal"),
      installedWithNpm: false,
      yes: true,
      fetch: fakeFetch().fetch,
      now: () => new Date("2026-11-05T00:00:00Z"),
      pidAlive: (pid) => pid === 4242,
      run: async (command, args) => {
        calls.push(`${command} ${args.join(" ")}`);
        if (command === "osascript") throw new Error("osascript must not run in a test");
        return { code: 1, stdout: "" };
      },
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0, io.err());

    // The injected darwin platform must be used (so the pgrep lookups run through the injected
    // runner); if it fell back to the host's platform on Linux, no pgrep would run at all.
    assert.ok(calls.length > 0, `no injected runner calls: ${calls.join(" | ")}`);
    assert.ok(calls.every((call) => call.startsWith("pgrep")), calls.join(" | "));
    assert.match(io.out(), /T3 Code's server is running|quit T3 Code and run dl uninstall again/i);
    assert.match(readFileSync(t3Path, "utf8"), /dl-claude/, "settings untouched");
  });

  it("forwards an injected copyFile to the T3 backup restore", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const t3Path = join(home, ".t3", "userdata", "settings.json");
    const original = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
    write(t3Path, original);
    assert.equal(await t3SetupCommand([], capture().io, {
      env,
      readDlKey: async () => ({ key: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return new Response(null, { status: 200 });
      },
      models: async () => [{ id: "deepseek/deepseek-v4.1-flash-1214" }],
      terminal: false,
      platform: "linux",
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
    }), 0);
    assert.ok(existsSync(`${t3Path}.bak`));
    rmSync(t3Path, { force: true }); // the settings vanished; dl's backup has the person's bytes

    const copies: Array<{ from: string; to: string }> = [];
    const io = capture();
    assert.equal(await laptopUninstall({
      io: io.io,
      env,
      home,
      platform: "linux",
      packageRoot: join(home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal"),
      installedWithNpm: false,
      yes: true,
      fetch: fakeFetch().fetch,
      now: () => new Date("2026-11-05T00:00:00Z"),
      pidAlive: () => false,
      run: async () => ({ code: 1, stdout: "" }),
      sleep: async () => undefined,
      commandLine: async () => undefined,
      copyFile: async (from, to, mode) => {
        copies.push({ from: String(from), to: String(to) });
        return fsCopyFile(from, to, mode);
      },
    }), 0, io.err());

    assert.equal(copies.length, 1, "the injected copyFile did the T3 restore, not the real one");
    assert.equal(copies[0]!.from, `${t3Path}.bak`);
    assert.equal(copies[0]!.to, t3Path);
    assert.equal(readFileSync(t3Path, "utf8"), original, "the person's bytes are back");
  });

  it("plans and removes only dl's own OpenCode plugin, leaving a foreign one alone", async () => {
    const plugin = join(home, ".config", "opencode", "plugins", "dl-limit-switch.ts");
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    write(plugin, `${MARKER}\nexport default {}\n`);
    assert.equal(laptopUninstallPlan({ env, home }).opencodeSetup, true);
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, fetch: fakeFetch().fetch })), 0, io.err());
    assert.ok(!existsSync(plugin), "dl's plugin is removed");
    assert.match(io.out(), /dl's OpenCode plugin/);

    const foreign = "// someone else's plugin\n";
    write(plugin, foreign);
    assert.equal(laptopUninstallPlan({ env, home }).opencodeSetup, false);
    const second = capture();
    assert.equal(await laptopUninstall(options({ io: second.io, yes: true, fetch: fakeFetch().fetch })), 0, second.err());
    assert.doesNotMatch(second.out(), /OpenCode plugin/);
    assert.equal(readFileSync(plugin, "utf8"), foreign);
  });

  it("plans and removes only dl's own Pi extension, leaving a foreign one alone", async () => {
    const extension = join(home, ".pi", "agent", "extensions", "dl-limit-switch.ts");
    const env = { HOME: home };
    write(extension, `${PI_MARKER}\nexport default {}\n`);
    assert.equal(laptopUninstallPlan({ env, home }).piSetup, true);
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, env, fetch: fakeFetch().fetch })), 0, io.err());
    assert.ok(!existsSync(extension), "dl's extension is removed");
    assert.match(io.out(), /dl's Pi extension/);

    const foreign = "// someone else's extension\n";
    write(extension, foreign);
    assert.equal(laptopUninstallPlan({ env, home }).piSetup, false);
    const second = capture();
    assert.equal(await laptopUninstall(options({ io: second.io, yes: true, env, fetch: fakeFetch().fetch })), 0, second.err());
    assert.doesNotMatch(second.out(), /Pi extension/);
    assert.equal(readFileSync(extension, "utf8"), foreign);
  });

  it("plans and removes dl's Codex and Cursor hooks, leaving foreign entries alone", async () => {
    const codexFile = join(home, ".codex", "hooks.json");
    const cursorFile = join(home, ".cursor", "hooks.json");
    const env = { HOME: home };
    const codexUser = { hooks: [{ type: "command", command: "my-codex-hook", timeout: 5 }] };
    write(codexFile, `${JSON.stringify({ hooks: { PostModelRequest: [codexUser, { hooks: [{ type: "command", command: "dl codex hook notify", timeout: 10 }] }] } }, null, 2)}\n`);
    write(cursorFile, `${JSON.stringify({ version: 1, hooks: { stop: [{ command: "my-cursor-hook", timeout: 5 }, { command: "dl cursor hook notify", timeout: 10 }], sessionEnd: [{ command: "dl cursor hook notify", timeout: 10 }] } }, null, 2)}\n`);
    assert.equal(laptopUninstallPlan({ env, home }).codexHookSetup, true);
    assert.equal(laptopUninstallPlan({ env, home }).cursorHookSetup, true);
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, env, fetch: fakeFetch().fetch })), 0, io.err());
    assert.ok(existsSync(codexFile), "the Codex hooks file stays for the user's hook");
    assert.ok(existsSync(cursorFile), "the Cursor hooks file stays for the user's hook");
    const codexAfter = readFileSync(codexFile, "utf8");
    assert.match(codexAfter, /my-codex-hook/);
    assert.doesNotMatch(codexAfter, /dl codex hook notify/);
    const cursorAfter = readFileSync(cursorFile, "utf8");
    assert.match(cursorAfter, /my-cursor-hook/);
    assert.doesNotMatch(cursorAfter, /dl cursor hook notify/);

    write(codexFile, `${JSON.stringify({ hooks: { PostModelRequest: [codexUser] } }, null, 2)}\n`);
    write(cursorFile, `${JSON.stringify({ version: 1, hooks: { stop: [{ command: "my-cursor-hook", timeout: 5 }] } }, null, 2)}\n`);
    const codexBefore = readFileSync(codexFile, "utf8");
    const cursorBefore = readFileSync(cursorFile, "utf8");
    assert.equal(laptopUninstallPlan({ env, home }).codexHookSetup, false);
    assert.equal(laptopUninstallPlan({ env, home }).cursorHookSetup, false);
    const second = capture();
    assert.equal(await laptopUninstall(options({ io: second.io, yes: true, env, fetch: fakeFetch().fetch })), 0, second.err());
    assert.equal(readFileSync(codexFile, "utf8"), codexBefore);
    assert.equal(readFileSync(cursorFile, "utf8"), cursorBefore);
    assert.doesNotMatch(second.out(), /Codex hook|Cursor hooks/);
  });

  it("plans and removes dl's Grok and Cline hook files, leaving foreign ones alone", async () => {
    const grokFile = join(home, ".grok", "hooks", "dl-limit-note.json");
    const clineFile = join(home, ".cline", "hooks", "TaskError.sh");
    const env = { HOME: home };
    write(grokFile, JSON.stringify({ hooks: { StopFailure: [{ matcher: "rate_limit", hooks: [{ type: "command", command: "dl grok hook notify", timeout: 10 }] }] } }, null, 2) + "\n");
    write(clineFile, "#!/bin/sh\n# Written by dl (dl cline hook install). Remove with: dl cline hook remove\nexec dl cline hook notify\n");
    assert.equal(laptopUninstallPlan({ env, home }).grokHookSetup, true);
    assert.equal(laptopUninstallPlan({ env, home }).clineHookSetup, true);
    const io = capture();
    assert.equal(await laptopUninstall(options({ io: io.io, yes: true, env, fetch: fakeFetch().fetch })), 0, io.err());
    assert.equal(existsSync(grokFile), false, "dl's Grok hook file is removed");
    assert.equal(existsSync(clineFile), false, "dl's Cline hook file is removed");
    assert.match(io.out(), /dl's Grok hook/);
    assert.match(io.out(), /dl's Cline hook/);

    const foreignGrok = JSON.stringify({ hooks: { StopFailure: [{ matcher: "rate_limit", hooks: [{ type: "command", command: "someone-else", timeout: 10 }] }] } }, null, 2) + "\n";
    const foreignCline = "#!/bin/sh\necho mine\n";
    write(grokFile, foreignGrok);
    write(clineFile, foreignCline);
    assert.equal(laptopUninstallPlan({ env, home }).grokHookSetup, false);
    assert.equal(laptopUninstallPlan({ env, home }).clineHookSetup, false);
    const second = capture();
    assert.equal(await laptopUninstall(options({ io: second.io, yes: true, env, fetch: fakeFetch().fetch })), 0, second.err());
    assert.equal(readFileSync(grokFile, "utf8"), foreignGrok);
    assert.equal(readFileSync(clineFile, "utf8"), foreignCline);
    assert.doesNotMatch(second.out(), /Grok hook|Cline hook/);
  });

  it("localAgentUninstallOptions carries both the home and the supplied env", () => {
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, "xdg") };
    const opts = localAgentUninstallOptions(home, env);
    assert.equal(opts.home, home);
    assert.equal(opts.env, env);
    assert.equal(opts.env.XDG_CONFIG_HOME, join(home, "xdg"));
    assert.equal(opts.purge, true);
  });

  it("restores Grok Build's config from its backup once, then a second uninstall is clean", async () => {
    const grokPath = join(home, ".grok", "config.toml");
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    write(grokPath, person);
    const run = await setGrokModels(grokPath, { origin: "https://free.test", models: [{ id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", contextWindow: 1000, maxOutputTokens: 100, vision: false }] }, { runId: "42" });
    assert.ok(!("error" in run));
    // The config vanished, leaving dl's backup of the person's original.
    rmSync(grokPath, { force: true });
    assert.ok(existsSync(`${grokPath}.dl-backup`));

    const first = capture();
    assert.equal(await laptopUninstall(options({ io: first.io, yes: true, fetch: fakeFetch().fetch })), 0, first.err());
    assert.equal(readFileSync(grokPath, "utf8"), person, "the person's config is back");
    assert.equal(existsSync(`${grokPath}.dl-backup`), false, "the backup is gone after the restore");
    assert.doesNotMatch(first.out(), /couldn't restore Grok Build's config/);

    const second = capture();
    assert.equal(await laptopUninstall(options({ io: second.io, yes: true, fetch: fakeFetch().fetch })), 0, second.err());
    assert.equal(existsSync(`${grokPath}.dl-backup`), false);
    assert.doesNotMatch(second.out(), /couldn't restore Grok Build's config/);
  });

  it("from npm, says how to remove that copy", async () => {
    const io = capture();
    await laptopUninstall(options({ io: io.io, yes: true, installedWithNpm: true, fetch: fakeFetch().fetch }));
    assert.match(io.out(), /npm uninstall -g directionallylocal/);
  });
});

describe("dl uninstall picks server or laptop", () => {
  it("a machine with server state uninstalls the server, as before", async () => {
    const calls: string[] = [];
    const io = capture();
    const code = await main(["uninstall", "--purge"], io.io, {
      terminal: false,
      root: true,
      serverState: async () => ({ access: { mode: "loopback" } }) as unknown as InstallState,
      uninstall: {
        server: async (_system, opts) => { calls.push(`server purge=${opts?.purge}`); },
        laptop: async () => { calls.push("laptop"); return 0; },
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(calls, ["server purge=true"]);
  });

  it("anything else, root included, is a laptop; without a terminal it can't ask", async () => {
    const seen: LaptopUninstallOptions[] = [];
    const laptop = async (opts: LaptopUninstallOptions) => { seen.push(opts); return 0; };
    const io = capture();
    const server = async () => { throw new Error("not a server"); };
    assert.equal(await main(["uninstall"], io.io, { terminal: false, root: true, serverState: async () => undefined, uninstall: { server, laptop } }), 0);
    assert.equal(await main(["uninstall", "--yes", "--purge"], io.io, { terminal: false, root: false, serverState: async () => undefined, uninstall: { server, laptop } }), 0);
    assert.equal(seen[0]!.confirm, undefined);
    assert.equal(seen[0]!.yes, false);
    assert.equal(seen[1]!.yes, true);
    assert.equal(seen[1]!.purge, true);
  });
});

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
