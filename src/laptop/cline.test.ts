import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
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
  clineSettingsPath,
  dlClineProviderSettings,
  mainModel,
  setClineProvider,
  withDlProvider,
  type ClineDeps,
} from "./cline.js";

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
    assert.deepEqual(text.providers["openai-compatible"].settings, {
      provider: "openai-compatible",
      apiKey: KEY,
      model: DEEPSEEK,
      baseUrl: `${ORIGIN}/v1`,
    });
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
    assert.equal(during.providers["openai-compatible"].settings.apiKey, KEY);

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
      settings: { provider: PROVIDER_ID, apiKey: KEY, model: DEEPSEEK, baseUrl: `${ORIGIN}/v1` },
      updatedAt: "2026-12-31T00:00:00.000Z",
      tokenSource: "manual",
    });
  });
});
