import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DONE_LINE,
  OPEN_DONE_LINE,
  RESTART_NOTICE,
  appFolders,
  bundleOf,
  T3_BUNDLED_CLAUDE_SLUGS,
  removeT3SetupQuietly,
  t3OpenCommand,
  t3RemoveCommand,
  dlClaudeInstance,
  dlClaudePreferences,
  t3SetupCommand,
  t3SetupSettingsPath,
  type RunResult,
  type T3SetupDeps,
} from "./t3-setup.js";
import { SAME_AS_OPUS_PREFIX } from "./claude.js";
import { claudeCustomHeaders } from "./harness-launch.js";
import { planModelLabel } from "./plan-models.js";
import { main } from "../cli.js";

const KEY = `dl_sk_${"k".repeat(40)}`;
const KEY2 = `dl_sk_${"q".repeat(40)}`;
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const ROOT = mkdtempSync(join(tmpdir(), "dl-t3-setup-test-"));
let homes = 0;
after(() => rm(ROOT, { recursive: true, force: true }));

function expectedInstance(key: string, kimi: boolean, plan: string | null = kimi ? "plus" : null) {
  const free = !plan || plan.toLowerCase() === "free";
  const deepseek = planModelLabel({ id: DEEPSEEK }, plan);
  const name = (id: string, role: "opus" | "other") => (free ? (role === "opus" ? deepseek : `${SAME_AS_OPUS_PREFIX}${deepseek}`) : planModelLabel({ id }, plan));
  const opus = kimi ? KIMI : DEEPSEEK;
  return {
    driver: "claudeAgent",
    displayName: "dl claude",
    accentColor: "#E2591B",
    enabled: true,
    config: {
      customModels: [
        { slug: DEEPSEEK, name: "DeepSeek V4.1 Flash 1214", capabilities: {} },
        ...(kimi ? [{ slug: KIMI, name: "Kimi K3.1", capabilities: {} }] : []),
      ],
    },
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: "https://api.dl.new/anthropic", sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: key, sensitive: true },
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
      { name: "ANTHROPIC_MODEL", value: DEEPSEEK, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", value: opus, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME", value: name(opus, "opus"), sensitive: false },
      { name: "ANTHROPIC_DEFAULT_SONNET_MODEL", value: DEEPSEEK, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME", value: name(DEEPSEEK, "other"), sensitive: false },
      { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: DEEPSEEK, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME", value: name(DEEPSEEK, "other"), sensitive: false },
      { name: "ANTHROPIC_DEFAULT_FABLE_MODEL", value: DEEPSEEK, sensitive: false },
      { name: "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME", value: name(DEEPSEEK, "other"), sensitive: false },
      { name: "ANTHROPIC_SMALL_FAST_MODEL", value: DEEPSEEK, sensitive: false },
      { name: "CLAUDE_CODE_MAX_CONTEXT_TOKENS", value: "1048576", sensitive: false },
      // Claude Code sends these on every request: Claude Code on this instance, and the dl version.
      { name: "ANTHROPIC_CUSTOM_HEADERS", value: claudeCustomHeaders(), sensitive: false },
    ],
  };
}
const expectedPrefs = (kimi: boolean) => ({ hiddenModels: [...T3_BUNDLED_CLAUDE_SLUGS], modelOrder: kimi ? [DEEPSEEK, KIMI] : [DEEPSEEK] });
const OUR_DEFAULT = { instanceId: "dl-claude", model: DEEPSEEK };

describe("dl claude's T3 setup with the legacy Hy4 alias", () => {
  it("canonicalises the legacy Hy4 model id in customModels, the Haiku env and modelOrder", () => {
    const legacy = { id: "tencent/hy4-flash", name: "Hy4 Flash" };
    const instance = dlClaudeInstance({ key: KEY, origin: "https://api.dl.new", models: [{ id: DEEPSEEK }, legacy], plan: "plus" });
    const config = instance.config as { customModels: Array<{ slug: string; name: string }> };
    const hy4 = config.customModels.find((model) => model.slug === "tencent/hy4.1-flash");
    assert.ok(hy4);
    assert.equal(hy4.name, "Hy4.1 Flash");
    const env = instance.environment as Array<{ name: string; value: string }>;
    assert.equal(env.find((entry) => entry.name === "ANTHROPIC_DEFAULT_HAIKU_MODEL")?.value, "tencent/hy4.1-flash");
    // The instance names the agent and the dl version that set it up, one header a line.
    const headers = dlClaudeInstance({ key: KEY, origin: "https://api.dl.new", models: [{ id: DEEPSEEK }], version: "0.100.0" });
    const envOf = headers.environment as Array<{ name: string; value: string }>;
    assert.equal(envOf.find((entry) => entry.name === "ANTHROPIC_CUSTOM_HEADERS")?.value, "x-dl-harness: claude-code\nx-dl-cli-version: 0.100.0");
    const prefs = dlClaudePreferences([{ id: DEEPSEEK }, legacy]);
    assert.ok((prefs.modelOrder as string[]).includes("tencent/hy4.1-flash"));
  });
});

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => void (out += t), err: (t: string) => void (err += t) }, out: () => out, err: () => err };
}

interface Home {
  home: string;
  path: string;
  statePath: string;
  calls: string[];
  deps: (overrides?: Partial<T3SetupDeps>) => T3SetupDeps;
}

/** A fake HOME, linux, T3 Code not running, a saved key, DeepSeek only, every program run recorded. */
async function fakeHome(settings?: unknown, options: { kimi?: boolean; key?: string; models?: readonly { id: string }[]; plan?: string | null } = {}): Promise<Home> {
  const home = join(ROOT, `home-${++homes}`);
  const path = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  if (settings !== undefined) await writeFile(path, typeof settings === "string" ? settings : JSON.stringify(settings, null, 2));
  const calls: string[] = [];
  const h: Home = {
    home,
    path,
    statePath: join(home, ".config", "directionallylocal", "t3-setup.json"),
    calls,
    deps: (overrides = {}) => ({
      env: { HOME: home },
      fetch: async () => new Response(null, { status: 200 }),
      readDlKey: async () => ({ key: options.key ?? KEY, plan: options.plan !== undefined ? options.plan : options.kimi ? "plus" : null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      models: async () => options.models ?? (options.kimi ? [{ id: DEEPSEEK }, { id: KIMI }] : [{ id: DEEPSEEK }]),
      terminal: false,
      pidAlive: () => false,
      platform: "linux",
      run: async (command, args) => (calls.push(`${command} ${args.join(" ")}`), { code: 1, stdout: "" }),
      sleep: async (ms) => void calls.push(`sleep ${ms}`),
      commandLine: async () => undefined,
      ...overrides,
    }),
  };
  return h;
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

describe("dl t3 setup", () => {
  it("writes dl claude into a fresh settings file, mode 600, with its state file, and says Done", async () => {
    const h = await fakeHome();
    const { io, out, err } = capture();
    assert.equal(await t3SetupCommand([], io, h.deps()), 0);
    assert.deepEqual(await json(h.path), {
      providerInstances: { "dl-claude": expectedInstance(KEY, false) },
      providerModelPreferences: { "dl-claude": expectedPrefs(false) },
      defaultModelSelection: OUR_DEFAULT,
    });
    assert.equal(await mode(h.path), 0o600);
    assert.equal(await mode(h.statePath), 0o600);
    assert.deepEqual(await json(h.statePath), {
      version: 1,
      settings: h.path,
      providerInstances: { present: false },
      providerModelPreferences: { present: false },
      defaultModelSelection: { present: false },
      backupCreated: false,
    });
    assert.ok(out().trimEnd().endsWith(DONE_LINE));
    assert.equal(DONE_LINE, "Done. Open T3 Code: new threads start on dl claude · DeepSeek V4.1 Flash 1214.");
    assert.equal(err(), "");
    assert.doesNotMatch(out() + err(), new RegExp(KEY));
    assert.deepEqual(await readdir(join(h.home, ".t3", "userdata")), ["settings.json"], "nothing to back up");
    assert.deepEqual(h.calls, [], "nothing run on linux with T3 Code stopped");
  });

  it("lists Kimi only when the plan's models include it", async () => {
    const h = await fakeHome(undefined, { kimi: true });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const saved = await json(h.path);
    assert.deepEqual(saved.providerInstances["dl-claude"], expectedInstance(KEY, true));
    assert.deepEqual(saved.providerModelPreferences["dl-claude"], expectedPrefs(true));
    assert.deepEqual(saved.defaultModelSelection, OUR_DEFAULT);
  });

  it("lists all four models in plan order and maps Opus, Haiku and Fable to their models", async () => {
    const models = [{ id: GLM }, { id: HY4 }, { id: KIMI }, { id: DEEPSEEK }];
    const h = await fakeHome(undefined, { models, plan: "plus" });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const saved = await json(h.path);
    assert.deepEqual(saved.providerInstances["dl-claude"].config.customModels, [
      { slug: DEEPSEEK, name: "DeepSeek V4.1 Flash 1214", capabilities: {} },
      { slug: KIMI, name: "Kimi K3.1", capabilities: {} },
      { slug: HY4, name: "Hy4.1 Flash", capabilities: {} },
      { slug: GLM, name: "GLM 5.3 Flash", capabilities: {} },
    ]);
    const env = Object.fromEntries(saved.providerInstances["dl-claude"].environment.map((entry: { name: string; value: string }) => [entry.name, entry.value]));
    assert.equal(env.ANTHROPIC_MODEL, DEEPSEEK);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, KIMI);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, HY4);
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL, GLM);
    // The names T3 Code's picker shows, as `dl claude` names its rows.
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, "dl / Kimi K3.1 (Plus)");
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME, "dl / DeepSeek V4.1 Flash 1214 (Plus)");
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME, "dl / Hy4.1 Flash (Plus)");
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME, "dl / GLM 5.3 Flash (Plus)");
    assert.deepEqual(saved.providerModelPreferences["dl-claude"].modelOrder, [DEEPSEEK, KIMI, HY4, GLM]);
  });

  it("a try key gets DeepSeek only, even when the model list has all four, and reads Free-like", async () => {
    const models = [{ id: GLM }, { id: HY4 }, { id: KIMI }, { id: DEEPSEEK }];
    const h = await fakeHome(undefined, { models, plan: "plus" });
    const tryKey = { key: KEY, plan: "try", unclaimed: true, realTokens: 1_000_000, expiresAt: "2099-01-01T00:00:00.000Z", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" };
    assert.equal(await t3SetupCommand([], capture().io, h.deps({ readDlKey: async () => tryKey })), 0);
    const saved = await json(h.path);
    assert.deepEqual(saved.providerInstances["dl-claude"].config.customModels, [
      { slug: DEEPSEEK, name: "DeepSeek V4.1 Flash 1214", capabilities: {} },
    ]);
    const env = Object.fromEntries(saved.providerInstances["dl-claude"].environment.map((entry: { name: string; value: string }) => [entry.name, entry.value]));
    assert.equal(env.ANTHROPIC_MODEL, DEEPSEEK);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, DEEPSEEK);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, DEEPSEEK);
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL, DEEPSEEK);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, "dl / DeepSeek V4.1 Flash 1214 (Free)");
    assert.deepEqual(saved.providerModelPreferences["dl-claude"].modelOrder, [DEEPSEEK]);
    const text = JSON.stringify(saved);
    for (const id of [KIMI, HY4, GLM]) assert.ok(!text.includes(id), id);
  });

  it("keeps every other key, backs up once, and dl t3 remove restores the file exactly", async () => {
    const original = {
      theme: "dark",
      providerInstances: { claude: { driver: "claudeAgent", enabled: true } },
      providerModelPreferences: { claude: { hiddenModels: ["claude-haiku-4-5"] } },
      defaultModelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
      customModels: [{ slug: "mine", name: "Mine" }],
    };
    const h = await fakeHome(original);
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const saved = await json(h.path);
    assert.equal(saved.theme, "dark");
    assert.deepEqual(saved.customModels, original.customModels);
    assert.deepEqual(saved.providerInstances.claude, original.providerInstances.claude);
    assert.deepEqual(saved.providerModelPreferences.claude, original.providerModelPreferences.claude);
    assert.deepEqual(saved.defaultModelSelection, OUR_DEFAULT);
    assert.deepEqual(await json(`${h.path}.bak`), original);

    const { io, out } = capture();
    assert.equal(await t3RemoveCommand([], io, h.deps()), 0);
    assert.deepEqual(await json(h.path), original);
    assert.match(out(), /dl claude is removed from T3 Code/);
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "state file removed");
    assert.deepEqual(await json(`${h.path}.bak`), original, "the backup is the first one");
  });

  it("restores providerModelPreferences that was absent, null or an object", async () => {
    for (const prefs of [undefined, null, {}, { other: { hiddenModels: ["x"] } }]) {
      const original: Record<string, unknown> = { theme: "light" };
      if (prefs !== undefined) original.providerModelPreferences = prefs;
      const h = await fakeHome(original);
      assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
      assert.deepEqual((await json(h.path)).providerModelPreferences["dl-claude"], expectedPrefs(false));
      assert.equal(await t3RemoveCommand([], capture().io, h.deps()), 0);
      assert.deepEqual(await json(h.path), original, `prefs ${JSON.stringify(prefs)}`);
    }
  });

  it("restores defaultModelSelection only while it is still dl claude's", async () => {
    const h = await fakeHome({ defaultModelSelection: { instanceId: "codex", model: "gpt-6" } });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const changed = await json(h.path);
    changed.defaultModelSelection = { instanceId: "claude", model: "claude-sonnet-5-5" }; // the person picked another
    await writeFile(h.path, JSON.stringify(changed));
    assert.equal(await t3RemoveCommand([], capture().io, h.deps()), 0);
    const after = await json(h.path);
    assert.deepEqual(after.defaultModelSelection, { instanceId: "claude", model: "claude-sonnet-5-5" });
    assert.equal(after.providerInstances, undefined);
    assert.equal(after.providerModelPreferences, undefined);

    const absent = await fakeHome({ theme: "x" });
    assert.equal(await t3SetupCommand([], capture().io, absent.deps()), 0);
    assert.equal(await t3RemoveCommand([], capture().io, absent.deps()), 0);
    assert.deepEqual(await json(absent.path), { theme: "x" });
  });

  it("dl t3 remove cleans up when the provider was deleted in T3 Code first", async () => {
    const h = await fakeHome({ theme: "dark", providerInstances: { claude: { driver: "claudeAgent", enabled: true } } });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    // T3 Code's UI deletes the provider instance; its prefs and the default it set stay behind.
    const edited = await json(h.path);
    delete edited.providerInstances["dl-claude"];
    await writeFile(h.path, JSON.stringify(edited));
    assert.equal(await t3RemoveCommand([], capture().io, h.deps()), 0);
    const after = await json(h.path);
    assert.equal(after.providerModelPreferences, undefined, "dl's prefs are gone");
    assert.equal(after.defaultModelSelection, undefined, "dl's default is gone");
    assert.deepEqual(after.providerInstances, { claude: { driver: "claudeAgent", enabled: true } }, "no other keys lost");
    assert.equal(after.theme, "dark");
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "state file removed");
  });

  it("dl t3 remove keeps a person's own default while clearing dl's prefs", async () => {
    const h = await fakeHome({ theme: "dark" });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const edited = await json(h.path);
    delete edited.providerInstances["dl-claude"];
    edited.defaultModelSelection = { instanceId: "claude", model: "claude-opus-5-5" };
    await writeFile(h.path, JSON.stringify(edited));
    assert.equal(await t3RemoveCommand([], capture().io, h.deps()), 0);
    const after = await json(h.path);
    assert.deepEqual(after.defaultModelSelection, { instanceId: "claude", model: "claude-opus-5-5" });
    assert.equal(after.providerModelPreferences, undefined);
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" });
  });

  it("is a no-op on the second run, and only refreshes the key when it changed", async () => {
    const h = await fakeHome({ theme: "dark" });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const first = await readFile(h.path, "utf8");
    const state = await readFile(h.statePath, "utf8");

    const again = capture();
    assert.equal(await t3SetupCommand([], again.io, h.deps()), 0);
    assert.equal(await readFile(h.path, "utf8"), first);
    assert.match(again.out(), /dl claude is already set up in T3 Code/);
    assert.doesNotMatch(again.out(), /Done\./);

    // The person picks another default; a new key refreshes the token and leaves their pick.
    const picked = JSON.parse(first);
    picked.defaultModelSelection = { instanceId: "claude", model: "claude-opus-5-5" };
    await writeFile(h.path, JSON.stringify(picked));
    const refresh = capture();
    assert.equal(await t3SetupCommand([], refresh.io, h.deps({ readDlKey: async () => ({ key: KEY2, baseUrl: "https://api.dl.new", anthropicBaseUrl: "", savedAt: "" }) })), 0);
    const saved = await json(h.path);
    assert.deepEqual(saved.providerInstances["dl-claude"], expectedInstance(KEY2, false));
    assert.deepEqual(saved.defaultModelSelection, { instanceId: "claude", model: "claude-opus-5-5" });
    assert.equal(await readFile(h.statePath, "utf8"), state, "what setup replaced is kept from the first run");
    assert.match(refresh.out(), /Updated dl claude/);
    assert.doesNotMatch(refresh.out(), new RegExp(KEY2));
  });

  it("replaces v1's dl-new instance", async () => {
    const v1 = { driver: "claudeAgent", displayName: "dl.new", environment: [{ name: "ANTHROPIC_AUTH_TOKEN", value: KEY, sensitive: true }] };
    const h = await fakeHome({ providerInstances: { "dl-new": v1, claude: { driver: "claudeAgent" } } });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    assert.deepEqual(Object.keys((await json(h.path)).providerInstances).sort(), ["claude", "dl-claude"]);
  });

  it("refuses malformed JSON, and a dl-claude instance that isn't dl's, leaving the file exactly as it was", async () => {
    for (const text of ["{ not json", "[]", JSON.stringify({ providerInstances: [] }), JSON.stringify({ providerInstances: { "dl-claude": { driver: "codex" } } })]) {
      const h = await fakeHome(text);
      const setup = capture();
      assert.equal(await t3SetupCommand([], setup.io, h.deps()), 1);
      assert.match(setup.err(), /left it alone/);
      const remove = capture();
      assert.equal(await t3RemoveCommand([], remove.io, h.deps()), 1);
      assert.equal(await readFile(h.path, "utf8"), text);
      assert.deepEqual(await readdir(join(h.home, ".t3", "userdata")), ["settings.json"]);
    }
  });

  it("respects T3CODE_HOME", async () => {
    const h = await fakeHome();
    const base = join(h.home, "elsewhere");
    assert.equal(t3SetupSettingsPath({ HOME: h.home, T3CODE_HOME: base }), join(base, "userdata", "settings.json"));
    assert.equal(await t3SetupCommand([], capture().io, h.deps({ env: { HOME: h.home, T3CODE_HOME: base } })), 0);
    assert.ok((await json(join(base, "userdata", "settings.json"))).providerInstances["dl-claude"]);
  });

  it("macOS: quits the running app, waits for it to exit, writes, then opens it again", async () => {
    const h = await fakeHome({ theme: "dark" });
    let running = true;
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "pgrep") return { code: running ? 0 : 1, stdout: "" };
      if (command === "osascript") {
        assert.equal((await json(h.path)).providerInstances, undefined, "not written before the quit");
        // Exits a moment later, while dl polls.
        setTimeout(() => (running = false), 0);
        return { code: 0, stdout: "" };
      }
      if (command === "open") {
        assert.ok((await json(h.path)).providerInstances["dl-claude"], "written before the reopen");
        return { code: 0, stdout: "" };
      }
      return { code: 1, stdout: "" };
    };
    const { io, out } = capture();
    const d = h.deps({ platform: "darwin", run, sleep: async (ms) => (h.calls.push(`sleep ${ms}`), await new Promise((r) => setTimeout(r, 1))) });
    assert.equal(await t3SetupCommand([], io, d), 0);
    assert.ok(out().startsWith(`${RESTART_NOTICE}\n`));
    assert.equal(RESTART_NOTICE, "T3 Code needs to restart to load dl claude. Restarting in 3s… (Ctrl-C to cancel)");
    assert.deepEqual(h.calls.slice(0, 3), ["pgrep -x T3 Code", "sleep 3000", `osascript -e quit app "T3 Code"`]);
    assert.equal(h.calls.at(-1), "open -a T3 Code");
    assert.ok(!h.calls.some((call) => /pkill|kill /.test(call)));
    assert.ok(out().trimEnd().endsWith(DONE_LINE));
  });

  it("macOS: writes nothing and doesn't reopen when the app won't quit within 15 s", async () => {
    const h = await fakeHome({ theme: "dark" });
    const run = async (command: string, args: string[]): Promise<RunResult> => (h.calls.push(`${command} ${args.join(" ")}`), { code: 0, stdout: "" });
    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, h.deps({ platform: "darwin", run })), 1);
    assert.match(err(), /didn't quit within 15s/);
    assert.deepEqual(await json(h.path), { theme: "dark" });
    assert.ok(!h.calls.some((call) => call.startsWith("open")));
    assert.equal(h.calls.filter((call) => call === "sleep 500").length, 30);
  });

  it("linux: a running t3 server is left alone, with the command to restart it, and nothing written", async () => {
    const h = await fakeHome({ theme: "dark" });
    await writeFile(join(h.home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242 }));
    const { io, out, err } = capture();
    const d = h.deps({ pidAlive: (pid) => pid === 4242, commandLine: async () => "t3 serve --port 3773" });
    assert.equal(await t3SetupCommand([], io, d), 1);
    assert.match(err(), /kill 4242 && dl t3 setup && t3 serve --port 3773/);
    assert.equal(out(), "");
    assert.deepEqual(await json(h.path), { theme: "dark" });
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" });
    assert.deepEqual(h.calls, []);
  });

  it("dl t3 remove restarts the macOS app the same way", async () => {
    const h = await fakeHome({ theme: "dark" });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    let running = true;
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "osascript") running = false;
      return { code: command === "pgrep" ? (running ? 0 : 1) : 0, stdout: "" };
    };
    const { io, out } = capture();
    assert.equal(await t3RemoveCommand([], io, h.deps({ platform: "darwin", run })), 0);
    assert.ok(out().startsWith(RESTART_NOTICE));
    assert.deepEqual(await json(h.path), { theme: "dark" });
    assert.equal(h.calls.at(-1), "open -a T3 Code");
    const again = capture();
    assert.equal(await t3RemoveCommand([], again.io, h.deps()), 0);
    assert.match(again.out(), /nothing to remove/);
  });

  it("signs in at a terminal when there's no saved key, and says to sign in otherwise", async () => {
    const h = await fakeHome();
    let asked = 0;
    const d = h.deps({
      terminal: true,
      readDlKey: async () => undefined,
      signIn: async () => (++asked, { key: KEY, baseUrl: "https://api.dl.new", anthropicBaseUrl: "", savedAt: "" }),
    });
    assert.equal(await t3SetupCommand([], capture().io, d), 0);
    assert.equal(asked, 1);
    assert.deepEqual((await json(h.path)).providerInstances["dl-claude"], expectedInstance(KEY, false));

    const none = await fakeHome();
    const c = capture();
    assert.equal(await t3SetupCommand([], c.io, none.deps({ readDlKey: async () => undefined })), 1);
    assert.match(c.err(), /Run dl login in a terminal/);
    await assert.rejects(readFile(none.path), { code: "ENOENT" });
  });

  it("shows its usage", async () => {
    const h = await fakeHome();
    const help = capture();
    assert.equal(await t3SetupCommand(["--help"], help.io, h.deps()), 0);
    assert.match(help.out(), /Usage: dl t3 setup \| dl t3 remove/);
    assert.equal(await t3SetupCommand(["extra"], capture().io, h.deps()), 2);
    assert.equal(await t3RemoveCommand(["extra"], capture().io, h.deps()), 2);
  });

  it("is reached as dl t3 setup, dl t3 remove and dl t3, while every other t3 argument goes to the app", async () => {
    const seen: string[] = [];
    const { io } = capture();
    const options = {
      t3Setup: async (args: string[]) => (seen.push(`setup ${args.join(" ")}`), 0),
      t3Remove: async (args: string[]) => (seen.push(`remove ${args.join(" ")}`), 0),
      t3Open: async (args: string[]) => (seen.push(`open ${args.join(" ")}`), 0),
      recordAgentUse: async () => undefined,
      reportPick: () => undefined,
    };
    assert.equal(await main(["t3", "setup"], io, options), 0);
    assert.equal(await main(["t3", "remove"], io, options), 0);
    assert.equal(await main(["t3"], io, options), 0);
    assert.equal(await main(["t3", "--browser"], io, options), 0);
    assert.equal(await main(["t3", "serve", "--port", "3773"], io, options), 0);
    assert.deepEqual(seen, ["setup ", "remove ", "open ", "open --browser", "open serve --port 3773"]);
    assert.ok(!seen.some((entry) => entry.startsWith("t3 ")), "nothing goes to a server");
  });
});

describe("removeT3SetupQuietly (dl uninstall)", () => {
  it("restores the file exactly, removes dl's backup and the state file, and is a no-op the second time", async () => {
    const original = {
      theme: "dark",
      providerInstances: { claude: { driver: "claudeAgent", enabled: true } },
      providerModelPreferences: { claude: { hiddenModels: ["claude-haiku-4-5"] } },
      defaultModelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
      customModels: [{ slug: "mine", name: "Mine" }],
    };
    const h = await fakeHome(`${JSON.stringify(original, null, 2)}\n`);
    const before = await readFile(h.path, "utf8");
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    assert.ok(existsSync(`${h.path}.bak`));

    assert.deepEqual(await removeT3SetupQuietly(h.deps()), { removed: true, backupRemoved: true, settingsPath: h.path });
    assert.equal(await readFile(h.path, "utf8"), before);
    assert.equal(existsSync(`${h.path}.bak`), false);
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" });

    assert.deepEqual(await removeT3SetupQuietly(h.deps()), { removed: false, backupRemoved: false, settingsPath: h.path });
  });

  it("keeps a .bak the person already had, and never overwrites it", async () => {
    const h = await fakeHome({ theme: "dark" });
    await writeFile(`${h.path}.bak`, "the person's own backup\n");
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    assert.equal(await readFile(`${h.path}.bak`, "utf8"), "the person's own backup\n");

    assert.deepEqual(await removeT3SetupQuietly(h.deps()), { removed: true, backupRemoved: false, settingsPath: h.path });
    assert.equal(await readFile(`${h.path}.bak`, "utf8"), "the person's own backup\n");
  });

  it("leaves malformed settings alone and reports it, never throwing", async () => {
    const h = await fakeHome("{ not json");
    const result = await removeT3SetupQuietly(h.deps());
    assert.equal(result.removed, false);
    assert.equal(result.backupRemoved, false);
    assert.ok(result.problem);
    assert.equal(await readFile(h.path, "utf8"), "{ not json");
  });

  it("uses the settings file recorded in the state, so a custom T3CODE_HOME is undone without it", async () => {
    const h = await fakeHome({ theme: "dark" });
    const base = join(h.home, "custom-t3");
    const customPath = join(base, "userdata", "settings.json");
    await mkdir(join(base, "userdata"), { recursive: true });
    await writeFile(customPath, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
    assert.equal(await t3SetupCommand([], capture().io, h.deps({ env: { HOME: h.home, T3CODE_HOME: base } })), 0);
    assert.equal((await json(h.statePath)).settings, customPath, "the state records where dl wrote");
    assert.match(await readFile(customPath, "utf8"), /dl-claude/);

    // Uninstall runs with no T3CODE_HOME; only the recorded path can find dl's instance.
    const result = await removeT3SetupQuietly(h.deps({ env: { HOME: h.home } }));
    assert.equal(result.problem, undefined, result.problem);
    assert.equal(result.removed, true);
    assert.deepEqual(await json(customPath), { theme: "dark" });
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "the state goes only after the restore");
  });

  it("keeps the state file when the recorded settings file can't be restored", async () => {
    const h = await fakeHome({ theme: "dark" });
    const base = join(h.home, "custom-t3");
    const customPath = join(base, "userdata", "settings.json");
    assert.equal(await t3SetupCommand([], capture().io, h.deps({ env: { HOME: h.home, T3CODE_HOME: base } })), 0);
    await writeFile(customPath, "{ not json");
    const result = await removeT3SetupQuietly(h.deps({ env: { HOME: h.home } }));
    assert.ok(result.problem);
    assert.equal(result.removed, false);
    assert.ok(existsSync(h.statePath), "a later dl t3 remove needs the state");
  });

  it("leaves T3 Code alone and keeps the state and backup when its server is running", async () => {
    const h = await fakeHome({ theme: "dark" });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    assert.ok(existsSync(`${h.path}.bak`));
    await writeFile(join(h.home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242 }));

    const result = await removeT3SetupQuietly(h.deps({
      pidAlive: (pid) => pid === 4242,
      run: async () => ({ code: 1, stdout: "" }),
      commandLine: async () => "t3 serve --port 3773",
    }));
    assert.ok(result.problem);
    assert.match(result.problem!, /T3 Code's server is running|kill 4242/);
    assert.equal(result.removed, false);
    assert.ok((await json(h.path)).providerInstances["dl-claude"], "settings untouched");
    assert.ok(existsSync(h.statePath), "state kept");
    assert.ok(existsSync(`${h.path}.bak`), "backup kept");
  });

  it("restores the backup when the settings file is gone, then removes the backup and the state", async () => {
    const original = { theme: "dark", providerInstances: { claude: { driver: "claudeAgent", enabled: true } } };
    const h = await fakeHome(original);
    const before = await readFile(h.path, "utf8");
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    assert.ok(existsSync(`${h.path}.bak`));
    // The settings file vanished, but dl's backup and the state are still there.
    await rm(h.path, { force: true });

    const result = await removeT3SetupQuietly(h.deps());
    assert.equal(result.problem, undefined);
    assert.equal(result.removed, false);
    assert.equal(result.restoredBackup, true);
    assert.equal(result.backupRemoved, true);
    assert.equal(await readFile(h.path, "utf8"), before, "the person's original bytes are back");
    assert.equal(existsSync(`${h.path}.bak`), false, "the backup is gone once restored");
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "the change was undone, so the state goes");
  });

  it("keeps the state when the settings file and its backup are both gone", async () => {
    const h = await fakeHome({ theme: "dark" });
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    await rm(h.path, { force: true });
    await rm(`${h.path}.bak`, { force: true });

    const result = await removeT3SetupQuietly(h.deps());
    assert.ok(result.problem, "dl can't confirm T3 Code is clean");
    assert.equal(result.removed, false);
    assert.ok(existsSync(h.statePath), "the state is left in place when the outcome is uncertain");
  });

  it("does not claim a backup (or write the state) when the first copy fails", async () => {
    const original = { theme: "dark" };
    const h = await fakeHome(original);
    const copyFile = async () => {
      const error = new Error("disk full") as NodeJS.ErrnoException;
      error.code = "EIO";
      throw error;
    };
    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, h.deps({ copyFile })), 1);
    assert.match(err(), /couldn't back up/);
    assert.deepEqual(await json(h.path), original, "settings unchanged");
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "no state claiming a backup");
    assert.equal(existsSync(`${h.path}.bak`), false);
  });

  it("leaves nothing applied when the settings write fails: no state, no .pending, no .bak", async () => {
    const original = { theme: "dark" };
    const h = await fakeHome(original);
    const before = await readFile(h.path, "utf8");
    // A directory where the atomic settings write's temp file goes makes writeFile fail, for root too.
    await mkdir(`${h.path}.dl-${process.pid}.tmp`);

    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, h.deps()), 1);
    assert.match(err(), /couldn't write/);
    assert.equal(await readFile(h.path, "utf8"), before, "settings unchanged");
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "no state file");
    assert.equal(existsSync(`${h.statePath}.pending`), false, "no .pending left");
    assert.equal(existsSync(`${h.path}.bak`), false, "no orphan .bak");
  });

  it("rolls the settings back when the state rename fails: no state, no .pending, no .bak", async () => {
    const original = { theme: "dark" };
    const h = await fakeHome(original);
    const before = await readFile(h.path, "utf8");

    const { io, err } = capture();
    const rename = async () => { throw new Error("rename failed"); };
    assert.equal(await t3SetupCommand([], io, h.deps({ rename })), 1);
    assert.match(err(), /rename failed/);
    assert.equal(await readFile(h.path, "utf8"), before, "settings rolled back to their original bytes");
    await assert.rejects(readFile(h.statePath), { code: "ENOENT" }, "no state file");
    assert.equal(existsSync(`${h.statePath}.pending`), false, "no .pending left");
    assert.equal(existsSync(`${h.path}.bak`), false, "no orphan .bak");
  });

  it("removes v1's dl-new instance and restores what it replaced", async () => {
    const v1 = { driver: "claudeAgent", displayName: "dl.new", environment: [{ name: "ANTHROPIC_AUTH_TOKEN", value: KEY, sensitive: true }] };
    const original = {
      providerInstances: { "dl-new": v1, claude: { driver: "claudeAgent" } },
      providerModelPreferences: { "dl-new": { hiddenModels: ["x"] } },
      defaultModelSelection: { instanceId: "dl-new", model: "dl.new" },
    };
    const h = await fakeHome(original);
    const result = await removeT3SetupQuietly(h.deps());
    assert.equal(result.removed, true);
    const after = await json(h.path);
    assert.deepEqual(Object.keys(after.providerInstances), ["claude"]);
    assert.equal(after.defaultModelSelection, undefined);
    assert.equal(after.providerModelPreferences, undefined);
  });

  it("leaves a person's own dl-claude instance (not dl's shape) untouched", async () => {
    const person = { driver: "claudeAgent", displayName: "my claude", enabled: true };
    const original = {
      providerInstances: { "dl-claude": person },
      providerModelPreferences: { "dl-claude": { hiddenModels: ["x"] } },
      defaultModelSelection: { instanceId: "dl-claude", model: "mine" },
    };
    const h = await fakeHome(original);
    const result = await removeT3SetupQuietly(h.deps());
    assert.equal(result.removed, false);
    assert.ok(result.problem, "reported, not silently changed");
    assert.deepEqual(await json(h.path), original);
  });
});

describe("dl t3 setup on the macOS desktop app (found by its server, 3 Dec)", () => {
  it("reads the app bundle from a command line inside a .app", () => {
    assert.deepEqual(bundleOf("/Applications/T3 Code.app/Contents/Resources/app/server.js --port 3773"), { name: "T3 Code", path: "/Applications/T3 Code.app" });
    assert.deepEqual(bundleOf("/Users/s/Applications/T3Code Nightly.app/Contents/MacOS/T3Code"), { name: "T3Code Nightly", path: "/Users/s/Applications/T3Code Nightly.app" });
    assert.equal(bundleOf("t3 serve --port 3773"), undefined);
    assert.equal(bundleOf(undefined), undefined);
  });

  it("treats a server running inside the app bundle as the app: quits it, writes, reopens it by path", async () => {
    const h = await fakeHome({ theme: "dark" });
    await writeFile(join(h.home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ pid: 52735 }));
    let alive = true;
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "osascript") {
        assert.equal((await json(h.path)).providerInstances, undefined, "not written before the quit");
        setTimeout(() => (alive = false), 0);
        return { code: 0, stdout: "" };
      }
      if (command === "open") {
        assert.ok((await json(h.path)).providerInstances["dl-claude"], "written before the reopen");
        return { code: 0, stdout: "" };
      }
      return { code: 1, stdout: "" }; // pgrep finds nothing by name
    };
    const { io, out, err } = capture();
    const d = h.deps({
      platform: "darwin",
      run,
      pidAlive: (pid) => pid === 52735 && alive,
      commandLine: async () => "/Applications/T3 Code.app/Contents/Frameworks/T3 Code Helper.app/Contents/MacOS/T3 Code Helper server.js",
      sleep: async (ms) => (h.calls.push(`sleep ${ms}`), await new Promise((r) => setTimeout(r, 1))),
    });
    assert.equal(await t3SetupCommand([], io, d), 0, err());
    assert.ok(out().startsWith(`${RESTART_NOTICE}\n`));
    assert.ok(h.calls.includes(`osascript -e quit app "T3 Code"`));
    assert.equal(h.calls.at(-1), "open -a /Applications/T3 Code.app");
    assert.ok(!h.calls.some((call) => /pkill|kill /.test(call)));
  });
});

describe("dl t3", () => {
  it("macOS: focuses an already set-up running T3 Code instead of restarting it", async () => {
    // Already set up: just focus. T3 Code is not quit and nothing is written.
    const h = await fakeHome();
    assert.equal(await t3SetupCommand([], capture().io, h.deps()), 0);
    const before = await readFile(h.path, "utf8");
    h.calls.length = 0;
    const deps = h.deps({
      platform: "darwin",
      run: async (command, args) => {
        h.calls.push(`${command} ${args.join(" ")}`);
        if (command === "pgrep" && args[0] === "-x") return { code: 0, stdout: "4242\n" };
        if (command === "pgrep") return { code: 1, stdout: "" };
        return { code: 0, stdout: "" };
      },
      sleep: async () => undefined,
      pidAlive: () => true,
    });
    const { io, out, err } = capture();
    assert.equal(await t3OpenCommand([], io, deps), 0, err());
    assert.ok(!h.calls.some((call) => call.startsWith("osascript")), `no quit: ${h.calls.join(" | ")}`);
    assert.ok(h.calls.includes("open -a T3 Code"), h.calls.join(" | "));
    assert.ok(out().includes("already set up"), out());
    assert.ok(out().trimEnd().endsWith(OPEN_DONE_LINE));
    assert.equal(await readFile(h.path, "utf8"), before, "nothing written");
  });

  it("macOS: when T3 Code is open and not set up, quits it, writes, then reopens and focuses it", async () => {
    const h = await fakeHome({ theme: "dark" });
    let running = true;
    const deps = h.deps({
      platform: "darwin",
      run: async (command, args) => {
        h.calls.push(`${command} ${args.join(" ")}`);
        if (command === "osascript") {
          assert.deepEqual(await json(h.path), { theme: "dark" }, "not written before the quit");
          running = false;
          return { code: 0, stdout: "" };
        }
        if (command === "pgrep" && args[0] === "-x") return { code: running ? 0 : 1, stdout: running ? "4242\n" : "" };
        if (command === "pgrep") return { code: 1, stdout: "" };
        if (command === "open" && args[0] !== "-Ra") {
          assert.ok((await json(h.path)).providerInstances["dl-claude"], "written before the reopen");
        }
        return { code: 0, stdout: "" };
      },
      sleep: async () => undefined,
      pidAlive: () => running,
    });
    const { io, out, err } = capture();
    assert.equal(await t3OpenCommand([], io, deps), 0, err());
    assert.ok(h.calls.includes(`osascript -e quit app "T3 Code"`), h.calls.join(" | "));
    assert.ok(h.calls.includes("open -a T3 Code"), h.calls.join(" | "));
    assert.ok(out().trimEnd().endsWith(OPEN_DONE_LINE));
    assert.equal((await json(h.path)).providerInstances["dl-claude"].displayName, "dl claude");
  });

  it("anywhere but macOS it says the app is macOS-only and changes nothing", async () => {
    const h = await fakeHome({ theme: "dark" });
    const { io, err } = capture();
    assert.notEqual(await t3OpenCommand([], io, h.deps({ platform: "linux" })), 0);
    assert.match(err(), /macOS/);
    assert.match(err(), /https:\/\/github\.com\/pingdotgg\/t3code\/releases/);
    assert.doesNotMatch(err(), /serve|server/);
    assert.deepEqual(await json(h.path), { theme: "dark" });
    assert.deepEqual(h.calls, []);
  });

  it("looks in /Applications and ~/Applications, not only to LaunchServices", () => {
    assert.deepEqual(appFolders("/Users/sina"), ["/Applications", "/Users/sina/Applications"]);
  });

  it("finds an app in ~/Applications that LaunchServices doesn't report, and opens that path", async () => {
    const h = await fakeHome();
    const bundle = join(h.home, "Applications", "T3 Code.app");
    await mkdir(bundle, { recursive: true });
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "open" && args[0] === "-Ra") return { code: 1, stdout: "" };
      if (command === "open") return { code: 0, stdout: "" };
      return { code: 1, stdout: "" };
    };
    const { io, out, err } = capture();
    assert.equal(await t3OpenCommand([], io, h.deps({ platform: "darwin", run, sleep: async () => undefined })), 0, err());
    assert.ok(h.calls.includes(`open -a ${bundle}`), h.calls.join(" | "));
    assert.ok(out().trimEnd().endsWith(OPEN_DONE_LINE));
  });

  it("finds an app in an Applications folder when LaunchServices can't", async () => {
    const h = await fakeHome();
    const apps = join(h.home, "Somewhere", "Applications");
    const bundle = join(apps, "T3 Code.app");
    await mkdir(bundle, { recursive: true });
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "open" && args[0] === "-Ra") return { code: 1, stdout: "" };
      if (command === "open") return { code: 0, stdout: "" };
      return { code: 1, stdout: "" };
    };
    const { io, err } = capture();
    assert.equal(await t3OpenCommand([], io, h.deps({ platform: "darwin", run, appFolders: [apps], sleep: async () => undefined })), 0, err());
    assert.ok(h.calls.includes(`open -a ${bundle}`), h.calls.join(" | "));
  });

  it("finds an app that is running but that LaunchServices and Spotlight don't know", async () => {
    const h = await fakeHome();
    const bundle = "/Volumes/T3 Code 1.2/T3 Code.app";
    let listings = 0;
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "pgrep" && args[0] === "-lf") return { code: 0, stdout: listings++ === 0 ? `  4242 ${bundle}/Contents/MacOS/T3 Code\n` : "" };
      if (command === "open" && args[0] !== "-Ra") return { code: 0, stdout: "" };
      return { code: 1, stdout: "" };
    };
    const { io, err } = capture();
    assert.equal(await t3OpenCommand([], io, h.deps({ platform: "darwin", run, sleep: async () => undefined })), 0, err());
    assert.ok(h.calls.includes(`open -a ${bundle}`), h.calls.join(" | "));
  });

  it("finds a channel build (T3 Code (Beta).app) that LaunchServices' exact-name lookup misses", async () => {
    const h = await fakeHome();
    const apps = join(h.home, "Applications");
    const bundle = join(apps, "T3 Code (Beta).app");
    await mkdir(bundle, { recursive: true });
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "open" && args[0] === "-Ra") return { code: 1, stdout: "" };
      if (command === "open") return { code: 0, stdout: "" };
      return { code: 1, stdout: "" };
    };
    const { io, err } = capture();
    assert.equal(await t3OpenCommand([], io, h.deps({ platform: "darwin", run, sleep: async () => undefined })), 0, err());
    assert.ok(h.calls.includes(`open -a ${bundle}`), h.calls.join(" | "));
  });

  it("regression #611: a T3 Code (Beta).app in /Applications opens the app by path, never the browser", async () => {
    // Ash's report (6 Dec, #611 asked to pin it): on a Mac whose app is "T3 Code (Beta).app", dl t3
    // opened the browser. The exact-name `open -Ra "T3 Code"` probe can't see a channel build, and
    // that probe alone was the whole check; dl looked "not installed" and silently ran the server.
    const h = await fakeHome();
    const systemApplications = join(ROOT, "Applications"); // stands in for /Applications
    const bundle = join(systemApplications, "T3 Code (Beta).app");
    await mkdir(bundle, { recursive: true });
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      if (command === "open" && args[0] === "-Ra") return { code: 1, stdout: "" };
      if (command === "open") return { code: 0, stdout: "" };
      return { code: 1, stdout: "" };
    };
    const { io, out, err } = capture();
    const code = await t3OpenCommand([], io, h.deps({ platform: "darwin", run, appFolders: [systemApplications], sleep: async () => undefined }));
    assert.equal(code, 0, err());
    assert.ok(h.calls.includes(`open -a ${bundle}`), h.calls.join(" | "));
    assert.ok(out().trimEnd().endsWith(OPEN_DONE_LINE), out());
  });

  it("says why it didn't open the app (with the open -Ra exit code) instead of falling back silently", async () => {
    const h = await fakeHome();
    const run = async (command: string, args: string[]): Promise<RunResult> => (h.calls.push(`${command} ${args.join(" ")}`), { code: 1, stdout: "" });
    const { io, out, err } = capture();
    const code = await t3OpenCommand([], io, h.deps({ platform: "darwin", run, sleep: async () => undefined }));
    assert.equal(code, 1);
    assert.match(err(), /T3 Code's desktop app wasn't found \(T3 Code, T3 Code \(Beta\), T3 Code \(Nightly\)\)/);
    assert.match(err(), /open -Ra "T3 Code": exit 1/);
    assert.match(err(), /https:\/\/github\.com\/pingdotgg\/t3code\/releases/);
    assert.ok(!h.calls.some((call) => call.startsWith("open -a")), h.calls.join(" | "));
    assert.ok(out().startsWith("Checking T3 Code…\n"));
  });

  it("--browser is gone: it says so and doesn't look for the app", async () => {
    const h = await fakeHome();
    const { io, err } = capture();
    assert.notEqual(await t3OpenCommand(["--browser"], io, h.deps({ platform: "darwin" })), 0);
    assert.match(err(), /--browser/);
    assert.match(err(), /desktop app/);
    assert.doesNotMatch(err(), /serve|server/i);
    assert.deepEqual(h.calls, [], "nothing looked for the app");
  });

  it("prints setup's own error and doesn't open the app when setup fails", async () => {
    const h = await fakeHome("{not json");
    const run = async (command: string, args: string[]): Promise<RunResult> => (h.calls.push(`${command} ${args.join(" ")}`), { code: 0, stdout: "" });
    const { io, err } = capture();
    assert.equal(await t3OpenCommand([], io, h.deps({ platform: "darwin", run, sleep: async () => undefined })), 1);
    assert.match(err(), /isn't valid JSON/);
    assert.deepEqual(h.calls, ["open -Ra T3 Code"], "found the app, then stopped before opening it");
  });

  it("ends within the cap when nothing answers, instead of sitting silent", async () => {
    const h = await fakeHome();
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      return new Promise<RunResult>(() => {});
    };
    const { io, out, err } = capture();
    assert.equal(await t3OpenCommand([], io, h.deps({ platform: "darwin", run, detectTimeoutMs: 20 })), 1);
    assert.match(err(), /Couldn't find the T3 Code app/);
    assert.ok(out().startsWith("Checking T3 Code…\n"));
    assert.deepEqual(h.calls, ["open -Ra T3 Code"]);
  });

  it("setup ends within the cap too when looking for T3 Code hangs", async () => {
    const h = await fakeHome();
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      h.calls.push(`${command} ${args.join(" ")}`);
      return new Promise<RunResult>(() => {});
    };
    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, h.deps({ platform: "darwin", run, detectTimeoutMs: 20 })), 1);
    assert.match(err(), /Couldn't tell whether T3 Code is running/);
  });
});
