import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { FREE_TIER_MODELS, type FreeTierModel } from "./opencode.js";
import {
  CLINE_INSTALL,
  PROVIDER_ID,
  clineArgs,
  clineCommand,
  clineHasDlPieces,
  clineSettingsPath,
  dlClineProviderEntry,
  dlClineProviderSettings,
  mainModel,
  removeClineSetupQuietly,
  setClineProvider,
  withDlProvider,
  type ClineDeps,
} from "./cline.js";
import { dlVersion } from "../versions.js";

const ORIGIN = "https://free.test";
const KEY = `dlh_100_abcdefabcdef_${"s".repeat(43)}`;
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const KIMI: FreeTierModel = { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextWindow: 262_144, maxOutputTokens: 32_768, vision: false };

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => void (out += t), err: (t: string) => void (err += t) }, out: () => out, err: () => err };
}

function fakeService(options: { models?: readonly FreeTierModel[] } = {}) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/v1/harness-keys")) return Response.json({ id: "abcdefabcdef", key: KEY, harness: "cline", expiresAt: "x", ttlSeconds: 900, otherHarnessShare: 1 }, { status: 201 });
    if (url.endsWith("/v1/models")) return Response.json({ object: "list", data: (options.models ?? [...FREE_TIER_MODELS, KIMI]).map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) });
    if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
    return Response.json({ ok: true });
  };
  return { calls, fetch };
}

function fakeSpawn(exit: { code?: number | null; signal?: NodeJS.Signals | null } = { code: 0 }, settingsFile?: string) {
  const started: Array<{ command: string; args: string[]; options: SpawnOptions; settingsText?: string }> = [];
  const spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    started.push({ command, args, options, ...(settingsFile ? { settingsText: readFileSync(settingsFile, "utf8") } : {}) });
    const child = new EventEmitter() as ChildProcess;
    (child as unknown as { kill: () => boolean }).kill = () => true;
    setImmediate(() => child.emit("exit", exit.code ?? null, exit.signal ?? null));
    return child;
  };
  return { started, spawn, settingsFile };
}

function deps(overrides: Partial<ClineDeps> = {}): ClineDeps {
  return {
    env: { PATH: "/usr/bin", HOME: "/home/alice" },
    find: async () => "/usr/local/bin/cline",
    token: async () => ({ ok: true, origin: ORIGIN, accessToken: "access-1" }),
    signIn: async () => {
      throw new Error("no sign-in expected");
    },
    setInterval: () => ({}),
    terminal: false,
    clearInterval: () => undefined,
    onSignal: () => () => undefined,
    ...overrides,
  };
}

async function tempSettings(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dl-cline-"));
  const path = join(dir, ".cline", "data", "settings", "providers.json");
  await mkdir(join(dir, ".cline", "data", "settings"), { recursive: true });
  return { dir, path };
}

describe("dl cline", () => {
  it("settings path is ~/.cline/data/settings/providers.json", () => {
    assert.equal(clineSettingsPath({ HOME: "/home/alice" }), "/home/alice/.cline/data/settings/providers.json");
  });

  it("writes dl's openai-compatible provider and launches cline with it, the key never in argv", async (t) => {
    const { dir, path } = await tempSettings();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const service = fakeService({ models: FREE_TIER_MODELS });
    const spawned = fakeSpawn({ code: 0 }, path);
    const out = capture();
    const code = await clineCommand(["fix", "the failing test"], out.io, deps({ fetch: service.fetch, spawn: spawned.spawn, clineSettings: path }));
    assert.equal(code, 0, out.err());

    // What cline saw at spawn: read before the immediate fake exit ran dl's cleanup.
    const text = JSON.parse(spawned.started[0]!.settingsText!);
    assert.equal(text.version, 1);
    assert.equal(text.lastUsedProvider, "openai-compatible");
    // ENG-1090: Cline's provider entry points at the run's loopback proxy with the run's own
    // local token; the harness key stays in dl (and never reaches Cline's settings or argv).
    const settings = text.providers["openai-compatible"].settings as Record<string, unknown>;
    assert.match(String(settings.apiKey), /^dlp_[A-Za-z0-9_-]{43}$/);
    assert.match(String(settings.baseUrl), /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.deepEqual({ ...settings, apiKey: "X", baseUrl: "X" }, {
      provider: "openai-compatible",
      apiKey: "X",
      model: DEEPSEEK,
      baseUrl: "X",
      // Cline sends these on every request: it is Cline, launched by this dl.
      headers: { "x-dl-harness": "cline", "x-dl-cli-version": dlVersion() },
    });
    assert.ok(!spawned.started[0]!.settingsText!.includes(KEY), "the harness key never reaches Cline's settings");
    assert.equal(text.providers["openai-compatible"].tokenSource, "manual");

    const run = spawned.started[0]!;
    assert.equal(run.command, "/usr/local/bin/cline");
    assert.deepEqual(run.args, ["--provider", "openai-compatible", "-m", DEEPSEEK, "fix", "the failing test"]);
    assert.equal(run.args.some((arg) => arg.includes(KEY)), false, "the key is never on the command line");

    // When dl cline exits the file dl created is gone again.
    await assert.rejects(stat(path), { code: "ENOENT" });
  });

  it("keeps the person's other providers intact and restores their bytes on exit", async (t) => {
    const { dir, path } = await tempSettings();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = `${JSON.stringify({ version: 1, lastUsedProvider: "anthropic", modes: { act: "anthropic" }, providers: { anthropic: { settings: { provider: "anthropic", apiKey: "sk-ant", model: "claude-sonnet-5.5" }, updatedAt: "2026-01-01T00:00:00.000Z", tokenSource: "manual" } } }, null, 2)}\n`;
    await writeFile(path, original);
    const service = fakeService();
    const spawned = fakeSpawn({ code: 0 }, path);
    const out = capture();
    const code = await clineCommand([], out.io, deps({ fetch: service.fetch, spawn: spawned.spawn, clineSettings: path }));
    assert.equal(code, 0, out.err());

    const during = JSON.parse(spawned.started[0]!.settingsText!);
    assert.equal(during.providers.anthropic.settings.apiKey, "sk-ant", "the person's provider is untouched");
    assert.equal(during.modes.act, "anthropic");
    assert.match((during.providers["openai-compatible"].settings as { apiKey: string }).apiKey, /^dlp_[A-Za-z0-9_-]{43}$/, "dl's own run token, not the harness key");

    const after = await readFile(path, "utf8");
    assert.equal(after, original, "the person's file is restored byte for byte");
  });

  it("refuses to overwrite a providers.json that isn't valid JSON", async (t) => {
    const { dir, path } = await tempSettings();
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path, "{ not json");
    const out = capture();
    const code = await clineCommand([], out.io, deps({ fetch: fakeService().fetch, spawn: fakeSpawn().spawn, clineSettings: path }));
    assert.equal(code, 1);
    assert.match(out.err(), /isn't valid JSON/);
    assert.equal(await readFile(path, "utf8"), "{ not json");
  });

  it("a try key gets DeepSeek only", async () => {
    const models = mainModel(FREE_TIER_MODELS) ? [FREE_TIER_MODELS[0]!] : [];
    assert.deepEqual(clineArgs([], models), ["--provider", "openai-compatible", "-m", DEEPSEEK]);
  });

  it("the person's own -m wins over dl's default", () => {
    const models = [FREE_TIER_MODELS[0]!, KIMI];
    assert.deepEqual(clineArgs(["-m", "moonshotai/kimi-k3.1-pro", "hi"], models), ["--provider", "openai-compatible", "-m", "moonshotai/kimi-k3.1-pro", "hi"]);
    assert.deepEqual(clineArgs(["--model=moonshotai/kimi-k3.1-pro"], models), ["--provider", "openai-compatible", "--model=moonshotai/kimi-k3.1-pro"]);
  });

  it("overlapping runs keep dl's entry until the last one exits", async (t) => {
    const { dir, path } = await tempSettings();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = '{"version":1,"lastUsedProvider":"openai","providers":{"openai":{"settings":{"provider":"openai","apiKey":"sk-openai","model":"gpt-5"}}}}\n';
    await writeFile(path, original);
    const a = await setClineProvider(path, { origin: ORIGIN, key: KEY, models: [FREE_TIER_MODELS[0]!], plan: null }, { runId: "a" });
    if ("error" in a) assert.fail(a.error);
    const b = await setClineProvider(path, { origin: ORIGIN, key: KEY, models: [FREE_TIER_MODELS[0]!], plan: null }, { runId: "b" });
    if ("error" in b) assert.fail(b.error);
    await a.cleanup?.();
    assert.equal(JSON.parse(await readFile(path, "utf8")).providers["openai-compatible"].settings.apiKey, KEY, "b still needs dl's entry");
    await b.cleanup?.();
    assert.equal(await readFile(path, "utf8"), original);
  });

  it("the settings entry carries baseUrl ending in /v1 and the default model", () => {
    const s = dlClineProviderSettings({ origin: "https://api.dl.new", key: KEY, models: [FREE_TIER_MODELS[0]!, KIMI], plan: "plus" });
    assert.equal(s.baseUrl, "https://api.dl.new/v1");
    assert.equal(s.model, DEEPSEEK);
    assert.equal(s.provider, PROVIDER_ID);
  });

  it("withDlProvider on a missing file builds the cline auth shape", () => {
    const text = withDlProvider(undefined, { origin: ORIGIN, key: KEY, models: [FREE_TIER_MODELS[0]!] }, "2026-12-31T00:00:00.000Z");
    const parsed = JSON.parse(text);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.lastUsedProvider, PROVIDER_ID);
    assert.deepEqual(parsed.modes, {});
    assert.deepEqual(parsed.providers[PROVIDER_ID], {
      settings: { provider: PROVIDER_ID, apiKey: KEY, model: DEEPSEEK, baseUrl: `${ORIGIN}/v1`, headers: { "x-dl-harness": "cline", "x-dl-cli-version": dlVersion() } },
      updatedAt: "2026-12-31T00:00:00.000Z",
      tokenSource: "manual",
    });
  });
});

describe("dl uninstall only takes out dl's own entry", () => {
  // What `cline auth --provider openai-compatible --apikey … --baseurl …` writes for someone's
  // own gateway: the same shape dl writes, so only the origin and key prefix tell them apart.
  const personEntry = (settings: Record<string, unknown>) => ({
    settings: { provider: PROVIDER_ID, model: DEEPSEEK, ...settings },
    updatedAt: "2026-12-30T00:00:00.000Z",
    tokenSource: "manual",
  });
  async function testSettings(t: { after: (fn: () => Promise<void>) => void }, providers: Record<string, unknown>, lastUsedProvider = PROVIDER_ID): Promise<string> {
    const { dir, path } = await tempSettings();
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path, `${JSON.stringify({ version: 1, lastUsedProvider, modes: {}, providers }, null, 2)}\n`);
    return path;
  }

  it("keeps the person's own OpenRouter entry after removeClineSetupQuietly", async (t) => {
    const openrouter = personEntry({ apiKey: "sk-or-v1-abc123", baseUrl: "https://openrouter.ai/api/v1" });
    const anthropic = { settings: { provider: "anthropic", apiKey: "sk-ant", model: "claude-sonnet-5.5" }, updatedAt: "2026-01-01T00:00:00.000Z", tokenSource: "manual" };
    const path = await testSettings(t, { anthropic, [PROVIDER_ID]: openrouter });
    const before = await readFile(path, "utf8");
    const result = await removeClineSetupQuietly({ clineSettings: path });
    assert.equal(result.removed, false);
    assert.equal(result.fileRemoved, false);
    assert.equal(result.problem, undefined);
    assert.equal(await readFile(path, "utf8"), before, "the person's file is byte for byte as it was");
  });

  it("keeps a local gateway entry, and a dl origin with a non-dl key, and a dl key on another origin", async (t) => {
    const cases: Array<Record<string, unknown>> = [
      personEntry({ apiKey: "ollama", baseUrl: "http://localhost:11434/v1" }),
      personEntry({ apiKey: "dl_sk_looks_like_dl", baseUrl: "https://openrouter.ai/api/v1" }),
      personEntry({ apiKey: KEY, baseUrl: "https://gateway.example.com/v1" }),
      // A look-alike host: exact origin only, not a suffix or subdomain match.
      personEntry({ apiKey: KEY, baseUrl: "https://api.dl.new.evil.example/v1" }),
      // A local gateway on 127.0.0.1 with its own key isn't a dl run proxy (no dlp_ token).
      personEntry({ apiKey: "local-gateway-key", baseUrl: "http://127.0.0.1:8080/v1" }),
      personEntry({ apiKey: `dlp_${"a".repeat(43)}`, baseUrl: "http://127.0.0.1.evil.example:1/v1" }),
    ];
    for (const entry of cases) {
      const path = await testSettings(t, { [PROVIDER_ID]: entry });
      const before = await readFile(path, "utf8");
      const result = await removeClineSetupQuietly({ clineSettings: path });
      assert.equal(result.removed, false, JSON.stringify(entry.settings));
      assert.equal(await readFile(path, "utf8"), before);
    }
  });

  it("takes out dl's entry for a dl key on api.dl.new, a dl key on free.directionallylocal.com and a harness key, leaving the person's own entry in place", async (t) => {
    for (const [baseUrl, apiKey] of [
      ["https://api.dl.new/v1", `dl_sk_${"k".repeat(40)}`],
      ["https://free.directionallylocal.com/v1", `dl_sk_${"k".repeat(40)}`],
      ["https://free.directionallylocal.com/v1", KEY],
      ["https://api.dl.new/v1", `dlh_100_abcdefabcdef_${"s".repeat(43)}`],
      // ENG-1090: a crashed dl cline run's own loopback proxy entry (127.0.0.1 + the run's dlp_ token).
      ["http://127.0.0.1:54321/v1", `dlp_${"a".repeat(43)}`],
    ] as const) {
      // A run that left dl's entry behind (a crashed dl cline), beside the person's own entry
      // under another provider id, and dl's first-change backup of the file.
      const person = personEntry({ apiKey: "sk-or-v1-abc123", baseUrl: "https://openrouter.ai/api/v1" });
      const path = await testSettings(t, { openrouter: person, [PROVIDER_ID]: dlClineProviderEntry({ origin: baseUrl.replace(/\/v1$/, ""), key: apiKey, models: [FREE_TIER_MODELS[0]!], plan: null }, "2026-12-31T00:00:00.000Z") });
      await writeFile(`${path}.dl-backup`, "person's older bytes\n");
      assert.equal(clineHasDlPieces(path), true);
      const result = await removeClineSetupQuietly({ clineSettings: path });
      assert.equal(result.removed, true, baseUrl);
      assert.equal(result.problem, undefined);
      assert.equal(result.backupRemoved, true);
      const after = JSON.parse(await readFile(path, "utf8"));
      assert.equal(after.providers[PROVIDER_ID], undefined, "dl's entry is gone");
      assert.deepEqual(after.providers.openrouter, person, "the person's own openrouter entry is untouched");
      assert.equal(existsSync(`${path}.dl-backup`), false);
    }
  });

  it("leaves an interrupted run's backup and registry alone when the file holds no dl entry", async (t) => {
    const path = await testSettings(t, { [PROVIDER_ID]: personEntry({ apiKey: "sk-or-v1-abc123", baseUrl: "https://openrouter.ai/api/v1" }) });
    await writeFile(`${path}.dl-backup`, "person's older bytes\n");
    await mkdir(join(path, "..", ".dl-cline", "runs", "999999"), { recursive: true });
    const result = await removeClineSetupQuietly({ clineSettings: path });
    assert.equal(result.removed, false);
    assert.equal(result.backupRemoved, false);
    assert.equal(result.registryRemoved, false);
    assert.match(result.problem ?? "", /left .*dl-backup.* and \.dl-cline run registry in place/);
    assert.equal(readFileSync(`${path}.dl-backup`, "utf8"), "person's older bytes\n");
  });

  it("dl uninstall on a machine with only someone's own OpenRouter entry removes nothing of Cline's", async (t) => {
    const { dir } = await tempSettings();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, ".cline", "data", "settings", "providers.json");
    const own = `${JSON.stringify({ version: 1, lastUsedProvider: PROVIDER_ID, modes: {}, providers: { [PROVIDER_ID]: personEntry({ apiKey: "sk-or-v1-abc123", baseUrl: "https://openrouter.ai/api/v1" }) } }, null, 2)}\n`;
    await writeFile(path, own);
    assert.equal(clineHasDlPieces(path), false, "uninstall does not list Cline's settings as dl's");
    const result = await removeClineSetupQuietly({ clineSettings: path });
    assert.equal(result.removed, false);
    assert.equal(await readFile(path, "utf8"), own);
    assert.equal(result.problem, undefined, "no backup or registry exists, so nothing to warn about");
  });

  it("deletes the file when it holds only dl's entry", async (t) => {
    const path = await testSettings(t, { [PROVIDER_ID]: personEntry({ apiKey: `dl_sk_${"k".repeat(40)}`, baseUrl: "https://api.dl.new/v1" }) });
    assert.equal(clineHasDlPieces(path), true);
    const result = await removeClineSetupQuietly({ clineSettings: path });
    assert.equal(result.removed, true);
    assert.equal(result.fileRemoved, true);
    assert.equal(existsSync(path), false, "only dl's entry was in the file, so the file goes");
  });
});
