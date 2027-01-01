import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { FREE_TIER_MODELS, type FreeTierModel } from "./opencode.js";
import { GLM_MODEL, HY4_MODEL } from "./plan-models.js";
import {
  DL_TABLE_MARKER,
  GROK_INSTALL,
  GROK_INSTALL_POWERSHELL,
  GROK_TABLES_BACKUP_SUFFIX,
  KEY_ENV,
  dlModelTables,
  dlSessionSummary,
  grokArgs,
  grokCommand,
  grokConfigPath,
  mergeGrokConfig,
  modelTableId,
  removeGrokSetupQuietly,
  setGrokModels,
  withoutDlModels,
  type GrokDeps,
} from "./grok.js";
import { dlVersion } from "../versions.js";

const ORIGIN = "https://free.test";
const KEY = `dlh_100_abcdefabcdef_${"s".repeat(43)}`;
const DL_KEY = `dl_sk_${"k".repeat(40)}`;
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const KIMI: FreeTierModel = { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextWindow: 262_144, maxOutputTokens: 32_768, vision: false };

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

function fakeService(options: { mintStatus?: number; mintBody?: unknown; models?: readonly FreeTierModel[] } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/v1/harness-keys")) return Response.json(options.mintBody ?? { id: "abcdefabcdef", key: KEY, harness: "grok", expiresAt: "x", ttlSeconds: 900, otherHarnessShare: 1 }, { status: options.mintStatus ?? 201 });
    if (url.endsWith("/v1/models")) return Response.json({ object: "list", data: (options.models ?? [...FREE_TIER_MODELS, KIMI]).map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) });
    if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
    return Response.json({ ok: true });
  };
  return { calls, fetch };
}

/** A fake `grok`: records how it was started (and the config it saw) and exits as told. */
function fakeSpawn(exit: { code?: number | null; signal?: NodeJS.Signals | null } = { code: 0 }, config?: string) {
  const started: Array<{ command: string; args: string[]; options: SpawnOptions; configText?: string }> = [];
  const spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    started.push({ command, args, options, ...(config ? { configText: readFileSync(config, "utf8") } : {}) });
    const child = new EventEmitter() as ChildProcess;
    (child as unknown as { kill: () => boolean }).kill = () => true;
    setImmediate(() => child.emit("exit", exit.code ?? null, exit.signal ?? null));
    return child;
  };
  return { started, spawn };
}

function deps(overrides: Partial<GrokDeps> = {}): GrokDeps {
  return {
    env: { PATH: "/usr/bin", HOME: "/home/alice" },
    find: async () => "/usr/local/bin/grok",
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

/** A temporary config.toml for one test. */
async function tempConfig(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dl-grok-"));
  return { dir, path: join(dir, "config.toml") };
}

describe("dl grok", () => {
  it("writes one dl-deepseek table and launches grok with it, the key only in the environment", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const service = fakeService({ models: FREE_TIER_MODELS });
    const spawned = fakeSpawn({ code: 0 }, path);
    const out = capture();
    const code = await grokCommand(["fix", "the failing test"], out.io, deps({ fetch: service.fetch, spawn: spawned.spawn, grokConfig: path }));
    assert.equal(code, 0, out.err());

    const text = spawned.started[0]!.configText!;
    assert.equal(text.match(/^\[model\./gm)?.length, 1);
    assert.match(text, /^\[model\.dl-deepseek\]$/m);
    // ENG-1090: the table points Grok Build at the run's loopback proxy (http://127.0.0.1:<port>/v1).
    assert.match(text, new RegExp(`base_url = "http://127\\.0\\.0\\.1:\\d+/v1"`));
    assert.ok(text.includes('env_key = "DL_GROK_API_KEY"'));
    assert.ok(text.includes('api_backend = "chat_completions"'));
    assert.ok(text.includes(`extra_headers = { "x-dl-harness" = "grok", "x-dl-cli-version" = "${dlVersion()}" }`), "the service counts the request as Grok Build's, from this dl");
    assert.ok(text.includes(`context_window = ${FREE_TIER_MODELS[0]!.contextWindow}`));
    assert.ok(text.includes(DL_TABLE_MARKER));
    assert.equal(text.includes(KEY), false, "the key is never in the file");

    const run = spawned.started[0]!;
    assert.equal(run.command, "/usr/local/bin/grok");
    assert.deepEqual(run.args, ["-m", "dl-deepseek", "fix", "the failing test"]);
    const env = run.options.env as Record<string, string>;
    assert.match(env[KEY_ENV]!, /^dlp_[A-Za-z0-9_-]{43}$/, "the run's own local token; the harness key stays in dl");
    assert.ok(!JSON.stringify({ env, args: run.args, text }).includes(KEY), "the harness key never reaches Grok Build");
    assert.equal(env.HOME, "/home/alice");
    assert.equal(run.args.join(" ").includes(KEY), false, "the key is never on the command line");
  });

  it("writes two tables on Plus and still launches DeepSeek", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const service = fakeService();
    const spawned = fakeSpawn({ code: 0 }, path);
    const out = capture();
    const code = await grokCommand(
      [],
      out.io,
      deps({
        fetch: service.fetch,
        spawn: spawned.spawn,
        grokConfig: path,
        token: undefined,
        dlKey: async () => ({ key: DL_KEY, baseUrl: ORIGIN, anthropicBaseUrl: `${ORIGIN}/anthropic`, plan: "plus", savedAt: "" }),
      }),
    );
    assert.equal(code, 0, out.err());
    const text = spawned.started[0]!.configText!;
    assert.equal(text.match(/^\[model\./gm)?.length, 2);
    assert.match(text, /^\[model\.dl-deepseek\]$/m);
    assert.match(text, /^\[model\.dl-kimi\]$/m);
    assert.ok(text.includes('name = "dl / DeepSeek V4.1 Flash 1214 (Plus)"'));
    assert.ok(text.includes('name = "dl / Kimi K3.1 (Plus)"'));
    assert.deepEqual(spawned.started[0]!.args, ["-m", "dl-deepseek"]);
  });

  it("a try key gets DeepSeek only, even when /v1/models lists every plan model", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const all: FreeTierModel[] = [
      FREE_TIER_MODELS[0]!,
      KIMI,
      { id: HY4_MODEL, name: "Hy4.1 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
      { id: GLM_MODEL, name: "GLM 5.3 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
    ];
    const service = fakeService({ models: all });
    const spawned = fakeSpawn({ code: 0 }, path);
    const code = await grokCommand([], capture().io, deps({
      fetch: service.fetch,
      spawn: spawned.spawn,
      grokConfig: path,
      dlKey: async () => ({ key: "dl_try_abc", plan: "try", unclaimed: true, realTokens: 1_000_000, expiresAt: "2099-01-01T00:00:00.000Z", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      tryKeyOver: async () => false,
    }));
    assert.equal(code, 0);
    const text = spawned.started[0]!.configText!;
    assert.equal(text.match(/^\[model\./gm)?.length, 1);
    assert.match(text, /^\[model\.dl-deepseek\]$/m);
    assert.deepEqual(spawned.started[0]!.args, ["-m", "dl-deepseek"]);
    for (const id of [KIMI.id, HY4_MODEL, GLM_MODEL]) assert.ok(!text.includes(id), id);
  });

  it("keeps the person's tables and default byte for byte, and a re-run replaces dl's tables", () => {
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\nbase_url = "https://api.x.ai/v1"\n`;
    const free = mergeGrokConfig(person, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null });
    assert.equal(withoutDlModels(free).text, person, "the person's bytes come back when dl's pieces are stripped");
    assert.equal(free.match(/^\[model\.dl-/gm)?.length, 1);
    assert.ok(free.includes('name = "dl / DeepSeek V4.1 Flash 1214 (Free)"'));
    assert.ok(free.includes(`\n\n${DL_TABLE_MARKER}\n[model.dl-deepseek]`), "one blank line before dl's tables");

    const plus = mergeGrokConfig(free, { origin: ORIGIN, models: [FREE_TIER_MODELS[0]!, KIMI], plan: "plus" });
    assert.equal(withoutDlModels(plus).text, person);
    assert.equal(plus.match(/^\[model\.dl-/gm)?.length, 2);
    assert.equal(plus.match(/^# managed by dl/gm)?.length, 3);
    assert.ok(plus.includes('name = "dl / Kimi K3.1 (Plus)"'));
    assert.equal(plus.includes("(Free)"), false);
    assert.equal(mergeGrokConfig(plus, { origin: ORIGIN, models: [FREE_TIER_MODELS[0]!, KIMI], plan: "plus" }), plus, "merging twice is the same text");
  });

  it("canonicalises the legacy Hy4 alias in dl's tables", () => {
    const legacy = { id: "tencent/hy4-flash", name: "Hy4 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true };
    const tables = dlModelTables({ origin: ORIGIN, models: [legacy], plan: "plus" });
    assert.match(tables, /^\[model\.dl-tencent\]$/m);
    assert.ok(tables.includes('model = "tencent/hy4.1-flash"'));
    assert.ok(tables.includes('name = "dl / Hy4.1 Flash (Plus)"'));
  });

  it("merges into a file with no trailing newline, or only the person's table", () => {
    const noNewline = `[models]\ndefault = "grok-4.5"`;
    const merged = mergeGrokConfig(noNewline, { origin: ORIGIN, models: FREE_TIER_MODELS });
    assert.equal(withoutDlModels(merged).text, `[models]\ndefault = "grok-4.5"\n`, "the person's bytes come back when dl's pieces are stripped");
    assert.match(merged, /^\[model\.dl-deepseek\]$/m);
    assert.ok(merged.endsWith("\n"));
    assert.equal(merged.endsWith("\n\n"), false);

    const onlyPerson = `[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    const merged2 = mergeGrokConfig(onlyPerson, { origin: ORIGIN, models: FREE_TIER_MODELS });
    assert.ok(merged2.startsWith(onlyPerson));
    assert.match(merged2, /^\[model\.dl-deepseek\]$/m);

    // A file that held only dl's tables becomes dl's [models] plus dl's tables.
    const onlyDl = `${DL_TABLE_MARKER}\n[model.dl-deepseek]\nmodel = "x"\n`;
    const merged3 = mergeGrokConfig(onlyDl, { origin: ORIGIN, models: FREE_TIER_MODELS });
    assert.equal(withoutDlModels(merged3).text, "");
    assert.ok(merged3.includes(dlModelTables({ origin: ORIGIN, models: FREE_TIER_MODELS })));
  });

  it("puts the original file back on cleanup, keeps a backup, and removes a file dl created", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    await writeFile(path, original);
    const written = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null });
    if ("error" in written) assert.fail(written.error);
    assert.notEqual(await readFile(path, "utf8"), original);
    assert.equal(await readFile(`${path}${GROK_TABLES_BACKUP_SUFFIX}`, "utf8"), original);
    await written.cleanup?.();
    assert.equal(await readFile(path, "utf8"), original);

    const missing = join(dir, "missing", "config.toml");
    const created = await setGrokModels(missing, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null });
    if ("error" in created) assert.fail(created.error);
    assert.match(await readFile(missing, "utf8"), /^\[model\.dl-deepseek\]$/m);
    await created.cleanup?.();
    await assert.rejects(readFile(missing, "utf8"), { code: "ENOENT" });
  });

  it("cleans the tables a crashed run left behind, even when the file wouldn't change", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    // Exactly what dl would write: merging is a no-op, but the tables are still dl's to remove.
    await writeFile(path, `${dlModelTables({ origin: ORIGIN, models: FREE_TIER_MODELS })}\n`);
    const run = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null });
    if ("error" in run) assert.fail(run.error);
    assert.ok(run.cleanup, "a crashed run's tables are still cleaned on exit");
    await run.cleanup?.();
    assert.equal(await readFile(path, "utf8"), "");
  });

  it("keeps dl's tables while another run is live, and restores after the last", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    await writeFile(path, original);
    const a = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "a" });
    if ("error" in a) assert.fail(a.error);
    const b = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "b" });
    if ("error" in b) assert.fail(b.error);
    assert.ok(a.cleanup && b.cleanup, "both runs have a cleanup");

    await a.cleanup?.();
    assert.match(await readFile(path, "utf8"), /^\[model\.dl-deepseek\]$/m, "a's exit leaves dl's tables for b");

    await b.cleanup?.();
    assert.equal(await readFile(path, "utf8"), original, "the last exit restores the person's bytes");
  });

  it("prunes a dead run's registry dir on start", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    // A child that has exited: its pid is provably dead (kill(pid, 0) throws ESRCH).
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise<void>((resolve) => dead.on("exit", () => resolve()));
    const stale = join(dir, ".dl-grok", "runs", String(dead.pid!));
    await mkdir(stale, { recursive: true });

    const run = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "live" });
    if ("error" in run) assert.fail(run.error);
    await assert.rejects(stat(stale), { code: "ENOENT" }, "the dead run's dir is gone");
    await run.cleanup?.();
  });

  it("keeps a person's own [model.dl-…] table that has no marker above it", async (t) => {
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.dl-things]\nmodel = "mine"\nbase_url = "https://example.test/v1"\n`;
    const result = withoutDlModels(person);
    assert.equal(result.removed, 0);
    assert.equal(result.text, person, "no marker means not dl's");

    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path, person);
    const run = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "person" });
    if ("error" in run) assert.fail(run.error);
    const during = await readFile(path, "utf8");
    assert.equal(withoutDlModels(during).text, person, "the person's table is untouched while dl's tables are added");
    assert.match(during, /^\[model\.dl-deepseek\]$/m);
    await run.cleanup?.();
    assert.equal(await readFile(path, "utf8"), person, "and it survives the cleanup byte for byte");
  });

  it("leaves the person's model choice alone and adds -m dl-deepseek otherwise", () => {
    for (const given of [["-m", "x"], ["--model=x"], ["-mX"], ["--model", "x"]]) {
      assert.deepEqual(grokArgs(given, FREE_TIER_MODELS), given, given.join(" "));
    }
    assert.deepEqual(grokArgs(["exec", "hi"], FREE_TIER_MODELS), ["-m", "dl-deepseek", "exec", "hi"]);
    // After `--`, -m is a prompt, not a flag.
    assert.deepEqual(grokArgs(["--", "-m", "x"], FREE_TIER_MODELS), ["-m", "dl-deepseek", "--", "-m", "x"]);
    // Falls back to the first listed model when DeepSeek isn't listed.
    assert.deepEqual(grokArgs([], [KIMI]), ["-m", "dl-kimi"]);
  });

  it("passes every argument after grok through and passes the exit code through", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const spawned = fakeSpawn({ code: 3 });
    const code = await grokCommand(["resume", "--last"], capture().io, deps({ fetch: fakeService({ models: FREE_TIER_MODELS }).fetch, spawn: spawned.spawn, grokConfig: path }));
    assert.equal(code, 3);
    assert.deepEqual(spawned.started[0]!.args, ["-m", "dl-deepseek", "resume", "--last"]);
  });

  it("prints both install commands and stops when grok isn't on PATH", async () => {
    const service = fakeService();
    const out = capture();
    assert.equal(await grokCommand([], out.io, deps({ fetch: service.fetch, find: async () => undefined })), 1);
    assert.match(out.err(), /Grok Build isn't installed \(no grok on PATH\)/);
    assert.ok(out.err().includes(GROK_INSTALL));
    assert.ok(out.err().includes(GROK_INSTALL_POWERSHELL));
    assert.equal(service.calls.length, 0);
  });

  it("stops when the service refuses the key", async () => {
    const service = fakeService({ mintStatus: 403, mintBody: { error: { code: "harness_not_allowed", message: "Free tokens in Grok Build are switched off for now." } } });
    const out = capture();
    assert.equal(await grokCommand([], out.io, deps({ fetch: service.fetch, spawn: fakeSpawn().spawn })), 1);
    assert.match(out.err(), /Free tokens in Grok Build are switched off/);
  });

  it("uses a dl key from dl.new directly: nothing minted, no session events, and the file only names DL_GROK_API_KEY", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const service = fakeService({ models: FREE_TIER_MODELS });
    const spawned = fakeSpawn({ code: 0 }, path);
    const out = capture();
    const code = await grokCommand(
      [],
      out.io,
      deps({
        fetch: service.fetch,
        spawn: spawned.spawn,
        grokConfig: path,
        token: undefined,
        dlKey: async () => ({ key: DL_KEY, baseUrl: ORIGIN, anthropicBaseUrl: `${ORIGIN}/anthropic`, plan: null, savedAt: "" }),
      }),
    );
    assert.equal(code, 0, out.err());
    assert.deepEqual(service.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`).sort(), ["GET /v1/me", "GET /v1/me", "GET /v1/models"]);
    const text = spawned.started[0]!.configText!;
    assert.equal(text.includes(DL_KEY), false);
    assert.ok(text.includes('env_key = "DL_GROK_API_KEY"'));
    assert.equal((spawned.started[0]!.options.env as Record<string, string>)[KEY_ENV], DL_KEY);
  });

  it("writes the marked session_summary inside the person's [models], after its header", () => {
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    const merged = mergeGrokConfig(person, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null });
    assert.ok(merged.startsWith(`[models]\n${DL_TABLE_MARKER}\nsession_summary = "dl-deepseek"\ndefault = "grok-4.5"\n`));
    assert.ok(merged.includes('default = "grok-4.5"'), "the person's default is unchanged");
    assert.equal(merged.match(/^session_summary = /gm)?.length, 1);
    assert.equal(mergeGrokConfig(merged, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }), merged, "merging twice is the same text");
    assert.equal(withoutDlModels(merged).text, person);
  });

  it("creates a marked [models] with the session_summary when the person has none", () => {
    const person = `[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    const merged = mergeGrokConfig(person, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null });
    assert.ok(merged.includes(`${DL_TABLE_MARKER}\n[models]\n${DL_TABLE_MARKER}\nsession_summary = "dl-deepseek"\n`));
    assert.equal(withoutDlModels(merged).text, person);
    assert.equal(mergeGrokConfig(merged, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }), merged);
  });

  it("leaves a person's own unmarked session_summary alone", () => {
    const person = `[models]\ndefault = "grok-4.5"\nsession_summary = "grok-4.6"\n`;
    const result = withoutDlModels(person);
    assert.equal(result.removed, 0);
    assert.equal(result.text, person);
  });

  it("names the session_summary model after dl's default table", () => {
    assert.equal(dlSessionSummary(FREE_TIER_MODELS), `${DL_TABLE_MARKER}\nsession_summary = "dl-deepseek"`);
    assert.equal(dlSessionSummary([]), "");
    assert.equal(dlSessionSummary([KIMI]), `${DL_TABLE_MARKER}\nsession_summary = "dl-kimi"`);
  });

  it("keeps the session_summary while another run is live, and restores after the last", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    await writeFile(path, original);
    const a = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "a" });
    if ("error" in a) assert.fail(a.error);
    const b = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "b" });
    if ("error" in b) assert.fail(b.error);

    await a.cleanup?.();
    assert.match(await readFile(path, "utf8"), /^session_summary = "dl-deepseek"$/m, "a's exit leaves the session_summary for b");

    await b.cleanup?.();
    assert.equal(await readFile(path, "utf8"), original, "the last exit restores the person's bytes");
  });

  it("removes dl tables and their sub-tables, leaving the rest", () => {
    const text = `[models]\ndefault = "grok-4.5"\n\n${DL_TABLE_MARKER}\n[model.dl-deepseek]\nmodel = "x"\n\n[model.dl-deepseek.extra]\nfoo = "bar"\n\n[model.person]\nmodel = "p"\n`;
    const result = withoutDlModels(text);
    assert.equal(result.removed, 2);
    assert.equal(result.text, `[models]\ndefault = "grok-4.5"\n\n[model.person]\nmodel = "p"\n`);
  });

  it("escapes quotes and backslashes so the tables stay valid TOML", () => {
    const odd: FreeTierModel = { id: "acme/quote-model", name: 'Quote "and" \\ backslash', contextWindow: 1000, maxOutputTokens: 100, vision: false };
    const tables = dlModelTables({ origin: ORIGIN, models: [odd], plan: null });
    assert.ok(tables.includes('name = "dl / Quote \\"and\\" \\\\ backslash (Free)"'));
    for (const line of tables.split("\n")) {
      if (/^(model|base_url|name|env_key|api_backend) = /.test(line)) {
        assert.doesNotThrow(() => JSON.parse(line.slice(line.indexOf("= ") + 2)), line);
      }
    }
  });

  it("names table ids and the config path", () => {
    assert.equal(modelTableId({ id: DEEPSEEK }), "dl-deepseek");
    assert.equal(modelTableId({ id: "moonshotai/kimi-k3.1-pro" }), "dl-kimi");
    assert.equal(modelTableId({ id: "Acme/Weird Model" }), "dl-acme");
    assert.equal(modelTableId({ id: "My_Vendor/x" }), "dl-my-vendor");
    assert.equal(grokConfigPath({ HOME: "/home/alice" }), "/home/alice/.grok/config.toml");
  });
});

describe("removeGrokSetupQuietly (dl uninstall)", () => {
  it("restores the person's bytes, including an unmarked dl-mine table, and removes the backup and registry", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\nbase_url = "https://api.x.ai/v1"\n\n[model.dl-mine]\nmodel = "mine"\nbase_url = "https://example.test/v1"\n`;
    await writeFile(path, person);
    const run = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "1" });
    if ("error" in run) assert.fail(run.error);
    assert.notEqual(await readFile(path, "utf8"), person);
    assert.ok(existsSync(`${path}${GROK_TABLES_BACKUP_SUFFIX}`));
    assert.ok(existsSync(join(dir, ".dl-grok", "runs", "1")));

    const result = await removeGrokSetupQuietly({ grokConfig: path });
    assert.equal(result.problem, undefined);
    assert.ok(result.removed > 0);
    assert.equal(result.backupRemoved, true);
    assert.equal(result.registryRemoved, true);
    assert.equal(await readFile(path, "utf8"), person);
    assert.equal(existsSync(`${path}${GROK_TABLES_BACKUP_SUFFIX}`), false);
    assert.equal(existsSync(join(dir, ".dl-grok")), false);

    assert.deepEqual(await removeGrokSetupQuietly({ grokConfig: path }), { removed: 0, fileRemoved: false, backupRemoved: false, registryRemoved: false });
  });

  it("deletes a config dl created, and is a no-op the second time", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const run = await setGrokModels(path, { origin: ORIGIN, models: FREE_TIER_MODELS, plan: null }, { runId: "1" });
    if ("error" in run) assert.fail(run.error);
    assert.ok(existsSync(path));

    const result = await removeGrokSetupQuietly({ grokConfig: path });
    assert.equal(result.fileRemoved, true);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(join(dir, ".dl-grok")), false);

    assert.deepEqual(await removeGrokSetupQuietly({ grokConfig: path }), { removed: 0, fileRemoved: false, backupRemoved: false, registryRemoved: false });
  });

  it("restores the backup when the config is gone, then removes the backup and is a no-op", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    const backup = `${path}${GROK_TABLES_BACKUP_SUFFIX}`;
    await writeFile(backup, person);
    assert.equal(existsSync(path), false);

    const result = await removeGrokSetupQuietly({ grokConfig: path });
    assert.equal(result.problem, undefined);
    assert.equal(result.restoredBackup, true);
    assert.equal(result.backupRemoved, true);
    assert.equal(await readFile(path, "utf8"), person, "the person's config is back");
    assert.equal(existsSync(backup), false, "the target holds those exact bytes, so the backup goes");

    // A second uninstall finds nothing to do and reports no problem.
    assert.deepEqual(await removeGrokSetupQuietly({ grokConfig: path }), { removed: 0, fileRemoved: false, backupRemoved: false, registryRemoved: false });
  });

  it("leaves the backup alone when the config has no dl content", async (t) => {
    const { dir, path } = await tempConfig();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const person = `[models]\ndefault = "grok-4.5"\n\n[model.grok-4.5]\nmodel = "grok-4.5"\n`;
    const backup = `${path}${GROK_TABLES_BACKUP_SUFFIX}`;
    await writeFile(path, person);
    await writeFile(backup, "an older copy\n");

    const result = await removeGrokSetupQuietly({ grokConfig: path });
    assert.equal(result.removed, 0);
    assert.equal(result.backupRemoved, false);
    assert.ok(result.problem, "warns instead of deleting");
    assert.equal(await readFile(path, "utf8"), person);
    assert.equal(existsSync(backup), true);
  });
});
