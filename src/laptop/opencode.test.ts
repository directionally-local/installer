import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import {
  FREE_TIER_MODELS,
  KEY_ENV,
  majorVersion,
  OPENCODE_CONTEXT_LIMIT,
  OPENCODE_INSTALL,
  opencodeArgs,
  opencodeCommand,
  opencodeConfig,
  PROVIDER_NAME,
  providerName,
  type OpencodeDeps,
} from "./opencode.js";
import { main } from "../cli.js";
import { dlVersion } from "../versions.js";
import { opencodeLimitPlugin } from "./opencode-hook.js";
import { GLM_MODEL, HY4_MODEL, KIMI_MODEL } from "./plan-models.js";

const ORIGIN = "https://free.test";
const KEY = `dlh_100_abcdefabcdef_${"s".repeat(43)}`;
const KIMI = { id: KIMI_MODEL, name: "Kimi K3.1 Pro", contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true };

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

/** A fake service: mints the key, lists models, takes events, refreshes and revokes. */
function fakeService(options: { mintStatus?: number; mintBody?: unknown; models?: Response } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/v1/harness-keys")) return Response.json(options.mintBody ?? { id: "abcdefabcdef", key: KEY, harness: "opencode", expiresAt: "x", ttlSeconds: 900 }, { status: options.mintStatus ?? 201 });
    if (url.endsWith("/v1/models")) return options.models ?? Response.json({ object: "list", data: FREE_TIER_MODELS.map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) });
    if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
    return Response.json({ ok: true });
  };
  return { calls, fetch };
}

/** A fake `opencode`: records how it was started and exits as told. */
function fakeSpawn(exit: { code?: number | null; signal?: NodeJS.Signals | null } = { code: 0 }) {
  const started: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  const spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    started.push({ command, args, options });
    const child = new EventEmitter() as ChildProcess;
    (child as unknown as { kill: () => boolean }).kill = () => true;
    setImmediate(() => child.emit("exit", exit.code ?? null, exit.signal ?? null));
    return child;
  };
  return { started, spawn };
}

function deps(overrides: Partial<OpencodeDeps> = {}): OpencodeDeps {
  return {
    env: { PATH: "/usr/bin", HOME: "/home/alice" },
    find: async () => "/usr/local/bin/opencode",
    version: async () => "2.3.1\n",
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

const configOf = (options: SpawnOptions) => JSON.parse((options.env as Record<string, string>).OPENCODE_CONFIG_CONTENT!) as Record<string, any>;

describe("dl opencode", () => {
  it("mints an opencode key, sends session.start first, and runs opencode with a private server, the person's arguments, and the free tier in its environment", async () => {
    const service = fakeService();
    const child = fakeSpawn();
    let eventsAtSpawn = -1;
    let pluginDir: string | undefined;
    let pluginSource: string | undefined;
    const spawn = (command: string, args: string[], options: SpawnOptions) => {
      eventsAtSpawn = service.calls.filter((call) => call.url.endsWith("/v1/events")).length;
      const plugins = configOf(options).plugins as string[] | undefined;
      pluginDir = plugins?.[0];
      if (pluginDir) pluginSource = readFileSync(join(pluginDir, "index.ts"), "utf8");
      return child.spawn(command, args, options);
    };
    const { io, err } = capture();
    const code = await opencodeCommand(["run", "fix the test", "--model", "dl/gpt-6.1-sol"], io, deps({ fetch: service.fetch, spawn }));
    assert.equal(code, 0);
    assert.equal(err(), "");

    const mint = service.calls[0]!;
    assert.deepEqual([mint.method, mint.url, mint.headers.authorization, mint.body], ["POST", `${ORIGIN}/v1/harness-keys`, "Bearer access-1", { harness: "opencode" }]);
    const models = service.calls.find((call) => call.url.endsWith("/v1/models"))!;
    assert.equal(models.headers.authorization, `Bearer ${KEY}`);
    const events = service.calls.filter((call) => call.url.endsWith("/v1/events"));
    assert.equal(eventsAtSpawn, 1, "session.start went out before OpenCode started");
    assert.deepEqual(events.map((call) => call.body.events[0].type), ["session.start", "session.end"]);
    assert.match(events[0]!.body.events[0].sessionId, /^dl-opencode-/);
    assert.equal(events[0]!.body.events[0].props.harness, "opencode");
    assert.ok(service.calls.some((call) => call.method === "DELETE" && call.url === `${ORIGIN}/v1/harness-keys/abcdefabcdef`), "the key ends with the session");

    const [run] = child.started;
    assert.equal(run!.command, "/usr/local/bin/opencode");
    assert.deepEqual(run!.args, ["--standalone", "run", "fix the test", "--model", "dl/gpt-6.1-sol"]);
    assert.equal(run!.options.stdio, "inherit");
    const env = run!.options.env as Record<string, string>;
    assert.equal(env[KEY_ENV], KEY);
    assert.equal(env.HOME, "/home/alice", "the rest of the environment passes through");
    const { plugins, ...configWithoutPlugins } = configOf(run!.options);
    assert.deepEqual(configWithoutPlugins, opencodeConfig({ origin: ORIGIN, models: FREE_TIER_MODELS }));
    // OpenCode sends the dl headers on every request: it is OpenCode, launched by this dl.
    assert.deepEqual((configWithoutPlugins.provider as any).dl.headers, { "x-dl-harness": "opencode", "x-dl-cli-version": dlVersion() });
    assert.ok(Array.isArray(plugins) && plugins.length === 1, "the OpenCode 2 limit-switch plugin is passed for this run");
    assert.ok(pluginDir, "the plugin directory was passed in the config");
    assert.equal(pluginSource, opencodeLimitPlugin(), "the temp dir holds the limit-switch plugin");
    await assert.rejects(stat(pluginDir!), "the temporary plugin directory is removed after the run");
    assert.ok(!run!.args.some((arg) => arg.includes(KEY)), "the key is never on the command line");
    assert.ok(!env.OPENCODE_CONFIG_CONTENT!.includes(KEY), "nor in the config: OpenCode reads it from the environment");
  });

  it("says once, dimmed, in a terminal what part of the free allowance it gets when that is less than all; nothing when piped", async () => {
    const mintBody = { id: "abcdefabcdef", key: KEY, harness: "opencode", expiresAt: "x", ttlSeconds: 900, otherHarnessShare: 0.5 };
    const shown = capture();
    assert.equal(await opencodeCommand([], shown.io, deps({ fetch: fakeService({ mintBody }).fetch, spawn: fakeSpawn().spawn, terminal: true })), 0);
    assert.equal(shown.err(), "  \x1b[2mModel on your plan: dl / DeepSeek V4.1 Flash 1214 (Free)\x1b[22m\n  \x1b[2mFree tokens: this agent gets 50% of your weekly free allowance.\x1b[22m\n");
    const piped = capture();
    assert.equal(await opencodeCommand([], piped.io, deps({ fetch: fakeService({ mintBody }).fetch, spawn: fakeSpawn().spawn })), 0);
    assert.equal(piped.err(), "");
  });

  it("passes OpenCode's exit code through, and 128+n for a signal", async () => {
    for (const [exit, expected] of [[{ code: 4 }, 4], [{ code: null, signal: "SIGTERM" as const }, 143]] as const) {
      assert.equal(await opencodeCommand([], capture().io, deps({ fetch: fakeService().fetch, spawn: fakeSpawn(exit).spawn })), expected);
    }
  });

  it("gives OpenCode 1 (no shared server, no --standalone) the person's arguments as they are", async () => {
    const child = fakeSpawn();
    await opencodeCommand(["--continue"], capture().io, deps({ version: async () => "1.14.3", fetch: fakeService().fetch, spawn: child.spawn }));
    assert.deepEqual(child.started[0]!.args, ["--continue"]);
  });

  it("gives OpenCode 1 no limit-switch plugin (it has no retry hook)", async () => {
    const child = fakeSpawn();
    await opencodeCommand([], capture().io, deps({ version: async () => "1.19.6\n", fetch: fakeService().fetch, spawn: child.spawn }));
    const config = configOf(child.started[0]!.options);
    assert.equal("plugins" in config, false);
  });

  it("refuses --server, whose server dl can't configure, and ends the key", async () => {
    const service = fakeService();
    const child = fakeSpawn();
    const { io, err } = capture();
    assert.equal(await opencodeCommand(["--server", "http://localhost:4096"], io, deps({ fetch: service.fetch, spawn: child.spawn })), 1);
    assert.match(err(), /can't use --server/);
    assert.equal(child.started.length, 0);
    assert.ok(service.calls.some((call) => call.method === "DELETE"));
  });

  it("replaces the person's OPENCODE_CONFIG_CONTENT for this run only, and says so", async () => {
    const child = fakeSpawn();
    const parent = { PATH: "/usr/bin", OPENCODE_CONFIG_CONTENT: '{"model":"anthropic/x"}', OPENCODE_CONFIG: "/home/alice/oc.json" };
    const { io, err } = capture();
    await opencodeCommand([], io, deps({ env: parent, fetch: fakeService().fetch, spawn: child.spawn }));
    const env = child.started[0]!.options.env as Record<string, string>;
    assert.equal(configOf(child.started[0]!.options).model, "dl/deepseek/deepseek-v4.1-flash-1214");
    assert.equal(env.OPENCODE_CONFIG, "/home/alice/oc.json", "their config file still loads, below dl's");
    assert.equal(parent.OPENCODE_CONFIG_CONTENT, '{"model":"anthropic/x"}', "dl's own environment is unchanged");
    assert.equal(err(), "  dl opencode: not passing OPENCODE_CONFIG_CONTENT to OpenCode for this session (it runs on dl's free tier).\n");
  });

  it("uses the built-in model list when the service's can't be read", async () => {
    const child = fakeSpawn();
    await opencodeCommand([], capture().io, deps({ fetch: fakeService({ models: new Response("nope", { status: 500 }) }).fetch, spawn: child.spawn }));
    assert.deepEqual(Object.keys(configOf(child.started[0]!.options).provider.dl.models), FREE_TIER_MODELS.map((model) => model.id));
  });

  it("names the dl key's plan in the provider's models", async () => {
    const child = fakeSpawn();
    const deepseek = FREE_TIER_MODELS[0]!;
    const service = fakeService({ models: Response.json({ object: "list", data: [deepseek, KIMI].map((model) => ({ id: model.id, name: model.name, context_window: model.contextWindow, max_output_tokens: model.maxOutputTokens, vision: model.vision })) }) });
    await opencodeCommand([], capture().io, deps({
      dlKey: async () => ({ key: "dl_sk_0123456789abcdef", plan: "plus", baseUrl: ORIGIN, anthropicBaseUrl: `${ORIGIN}/anthropic`, savedAt: "" }),
      fetch: service.fetch,
      spawn: child.spawn,
    }));
    const config = configOf(child.started[0]!.options);
    assert.equal(config.provider.dl.name, " dl (Plus)", "the provider heading follows the plan too");
    assert.equal(config.provider.dl.models[FREE_TIER_MODELS[0]!.id].name, "dl / DeepSeek V4.1 Flash 1214 (Plus)");
    assert.equal(config.provider.dl.models[KIMI_MODEL].name, "dl / Kimi K3.1 (Plus)");
    assert.equal(config.model, `dl/${FREE_TIER_MODELS[0]!.id}`);
  });

  it("a try key gets DeepSeek only, even when /v1/models lists every plan model", async () => {
    const child = fakeSpawn();
    const all = [
      { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
      { id: KIMI_MODEL, name: "Kimi K3.1 Pro", contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true },
      { id: HY4_MODEL, name: "Hy4.1 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
      { id: GLM_MODEL, name: "GLM 5.3 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
    ];
    const fetch = async (url: string): Promise<Response> =>
      url.endsWith("/v1/models")
        ? Response.json({ object: "list", data: all.map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) })
        : url.endsWith("/v1/me")
          ? Response.json({ plan: "plus" })
          : Response.json({ ok: true });
    const code = await opencodeCommand([], capture().io, deps({
      dlKey: async () => ({ key: "dl_try_abc", plan: "try", unclaimed: true, realTokens: 1_000_000, expiresAt: "2099-01-01T00:00:00.000Z", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      tryKeyOver: async () => false,
      fetch,
      spawn: child.spawn,
    }));
    assert.equal(code, 0);
    const config = configOf(child.started[0]!.options);
    assert.deepEqual(Object.keys(config.provider.dl.models), ["deepseek/deepseek-v4.1-flash-1214"]);
    assert.equal(config.model, "dl/deepseek/deepseek-v4.1-flash-1214");
    assert.equal(config.provider.dl.name, " dl", "a try key reads Free-like");
    assert.equal(config.provider.dl.models["deepseek/deepseek-v4.1-flash-1214"].name, "dl / DeepSeek V4.1 Flash 1214 (Free)");
    const text = JSON.stringify(config);
    for (const id of [KIMI_MODEL, HY4_MODEL, GLM_MODEL]) assert.ok(!text.includes(id), id);
    assert.ok(!text.includes("(Try)"), "no paid-plan copy on a try key");
  });

  it("prints the official install command and stops when opencode isn't on PATH", async () => {
    const service = fakeService();
    const child = fakeSpawn();
    const { io, err } = capture();
    assert.equal(await opencodeCommand([], io, deps({ find: async () => undefined, fetch: service.fetch, spawn: child.spawn })), 1);
    assert.ok(err().includes("OpenCode isn't installed (no opencode on PATH)"));
    assert.ok(err().includes(OPENCODE_INSTALL));
    assert.equal(service.calls.length, 0);
    assert.equal(child.started.length, 0);
  });

  it("runs the free tier sign-in first when not signed in, and stops if it fails", async () => {
    let signedIn = false;
    const child = fakeSpawn();
    const { io, out } = capture();
    const code = await opencodeCommand([], io, deps({
      terminal: true,
      token: async () => (signedIn ? { ok: true, origin: ORIGIN, accessToken: "access-2" } : { ok: false, reason: "signed_out" }),
      signIn: async () => (signedIn = true),
      fetch: fakeService().fetch,
      spawn: child.spawn,
    }));
    assert.equal(code, 0);
    assert.match(out(), /dl opencode uses your dl sign-in\. Signing in first/);
    assert.equal(child.started.length, 1);

    const failed = capture();
    assert.equal(await opencodeCommand([], failed.io, deps({ terminal: true, token: async () => ({ ok: false, reason: "signed_out" }), signIn: async () => false, spawn: child.spawn })), 1);
    assert.match(failed.err(), /so dl opencode can't start/);
    assert.equal(child.started.length, 1);
  });

  it("stops when the service refuses the key (the kill switch)", async () => {
    const child = fakeSpawn();
    const { io, err } = capture();
    const refused = fakeService({ mintStatus: 403, mintBody: { error: { code: "harness_not_allowed", message: "Free tokens in OpenCode are switched off for now." } } });
    assert.equal(await opencodeCommand([], io, deps({ fetch: refused.fetch, spawn: child.spawn })), 1);
    assert.match(err(), /switched off for now/);
    assert.equal(child.started.length, 0);
  });

  it("never reads or writes OpenCode's config files", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-opencode-home-"));
    try {
      const own = join(home, ".config", "opencode");
      await mkdir(own, { recursive: true });
      await writeFile(join(own, "opencode.json"), '{"model":"anthropic/x"}');
      await opencodeCommand([], capture().io, deps({ env: { PATH: "/usr/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config") }, fetch: fakeService().fetch, spawn: fakeSpawn().spawn }));
      assert.deepEqual(await readdir(home), [".config"]);
      assert.deepEqual(await readdir(own), ["opencode.json"]);
      assert.equal(await readFile(join(own, "opencode.json"), "utf8"), '{"model":"anthropic/x"}');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("is reached from main with every argument after `opencode`, flags included", async () => {
    let got: string[] | undefined;
    const code = await main(["opencode", "--continue", "-m", "dl/gpt-6-astra", "--help"], capture().io, { opencode: async (args) => ((got = args), 5), reportPick: () => undefined });
    assert.equal(code, 5);
    assert.deepEqual(got, ["--continue", "-m", "dl/gpt-6-astra", "--help"]);
  });
});

/** A model the service may list for a run (GPT-6, were it opened to other agents). */
const LUNA = { id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 1_050_000, maxOutputTokens: 128_000, vision: true };

describe("OpenCode's config for a run", () => {
  it("adds an OpenAI-compatible provider \"dl\" at the service's /v1 with the models the service lists, DeepSeek V4.1 Flash 1214 by default", () => {
    const config = opencodeConfig({ origin: ORIGIN, models: [LUNA, ...FREE_TIER_MODELS] });
    assert.equal(config.$schema, "https://opencode.ai/config.json");
    assert.equal(config.model, "dl/deepseek/deepseek-v4.1-flash-1214");
    assert.equal(config.small_model, "dl/deepseek/deepseek-v4.1-flash-1214");
    assert.deepEqual(config.agent, {
      title: { model: "dl/deepseek/deepseek-v4.1-flash-1214" },
      summary: { model: "dl/deepseek/deepseek-v4.1-flash-1214" },
      compaction: { model: "dl/deepseek/deepseek-v4.1-flash-1214" },
    });
    const provider = (config.provider as Record<string, any>).dl;
    assert.equal(provider.name, PROVIDER_NAME);
    assert.equal(provider.name.trim(), "dl", "the heading reads dl");
    assert.ok(provider.name < "A", "OpenCode 1.19.6 sorts providers by name: dl sorts before every letter- or digit-named provider");
    assert.equal(provider.npm, "@ai-sdk/openai-compatible");
    assert.deepEqual(provider.options, { baseURL: `${ORIGIN}/v1`, apiKey: `{env:${KEY_ENV}}`, includeUsage: true });
    assert.deepEqual(provider.models["gpt-6-luna"], { name: "dl / GPT-6 Luna (Free)", tool_call: true, attachment: true, modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: OPENCODE_CONTEXT_LIMIT, output: 128_000 } });
    assert.deepEqual(provider.models["deepseek/deepseek-v4.1-flash-1214"], { name: "dl / DeepSeek V4.1 Flash 1214 (Free)", tool_call: true, attachment: true, modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: OPENCODE_CONTEXT_LIMIT, output: 65_536 } });
    assert.deepEqual(Object.keys(provider.models), ["gpt-6-luna", "deepseek/deepseek-v4.1-flash-1214"]);
  });

  it("canonicalises the legacy Hy4 alias in the provider's models", () => {
    const legacy = { id: "tencent/hy4-flash", name: "Hy4 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true };
    const config = opencodeConfig({ origin: ORIGIN, models: [legacy], plan: "plus" });
    const provider = (config.provider as Record<string, any>).dl;
    assert.equal(provider.models["tencent/hy4.1-flash"].name, "dl / Hy4.1 Flash (Plus)");
    assert.equal("tencent/hy4-flash" in provider.models, false);
  });

  it("passes plugins through when given, and omits the key when not", () => {
    const withPlugins = opencodeConfig({ origin: ORIGIN, models: FREE_TIER_MODELS, plugins: ["/tmp/x"] });
    assert.deepEqual(withPlugins.plugins, ["/tmp/x"]);
    const without = opencodeConfig({ origin: ORIGIN, models: FREE_TIER_MODELS });
    assert.equal("plugins" in without, false);
    const empty = opencodeConfig({ origin: ORIGIN, models: FREE_TIER_MODELS, plugins: [] });
    assert.equal("plugins" in empty, false);
  });

  it("keeps a model's own context limit when its window is smaller than the cap", () => {
    const SMALL_WINDOW = { id: "small-window-model", name: "Small", contextWindow: 131_072, maxOutputTokens: 16_384, vision: false };
    const config = opencodeConfig({ origin: ORIGIN, models: [SMALL_WINDOW] });
    const provider = (config.provider as Record<string, any>).dl;
    assert.deepEqual(provider.models["small-window-model"].limit, { context: 131_072, output: 16_384 });
  });

  it("names the plan in the provider's models, and never touches the person's own providers", () => {
    const config = opencodeConfig({ origin: ORIGIN, models: [LUNA, ...FREE_TIER_MODELS], plan: "plus" });
    const provider = (config.provider as Record<string, any>).dl;
    assert.equal(provider.name, " dl (Plus)", "the provider heading follows the plan");
    assert.equal(provider.name.trim(), "dl (Plus)");
    assert.ok(provider.name < "A", "the leading space still sorts dl first on a paid plan");
    assert.equal(provider.models[FREE_TIER_MODELS[0]!.id].name, "dl / DeepSeek V4.1 Flash 1214 (Plus)");
    assert.equal(provider.models["gpt-6-luna"].name, "dl / GPT-6 Luna (Plus)");
    // Only dl's provider and top-level default/small model are set; no enabled/disabled lists.
    assert.deepEqual(Object.keys(config), ["$schema", "model", "small_model", "agent", "provider"]);
    assert.doesNotMatch(JSON.stringify(config), /disabled_providers|enabled_providers/);
  });

  it("names the provider for the plan: dl on Free, dl (Plus) and dl (Max) on a paid plan", () => {
    assert.equal(providerName(null), " dl");
    assert.equal(providerName(undefined), " dl");
    // The service's /v1/me says "free" for a Free account, not null.
    assert.equal(providerName("free"), " dl");
    assert.equal(providerName("Free"), " dl");
    assert.equal(providerName("plus"), " dl (Plus)");
    assert.equal(providerName("max"), " dl (Max)");
    assert.equal(providerName("plus").trim(), "dl (Plus)");
    assert.ok(providerName("plus") < "A", "the leading space is kept on every plan");
    assert.equal((opencodeConfig({ origin: ORIGIN, models: FREE_TIER_MODELS }).provider as Record<string, any>).dl.name, PROVIDER_NAME);
  });

  it("never makes a non-DeepSeek plan model the small model on a paid plan", () => {
    // A Plus key's /v1/models: Kimi first, as the service lists it. A naive "first model" pick
    // would make OpenCode run titles, summaries and compaction on Kimi (ENG-504).
    const KIMI = { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1", contextWindow: 262_144, maxOutputTokens: 32_768, vision: false };
    const config = opencodeConfig({ origin: ORIGIN, models: [KIMI, ...FREE_TIER_MODELS], plan: "plus" });
    assert.equal(config.model, "dl/deepseek/deepseek-v4.1-flash-1214");
    assert.equal(config.small_model, "dl/deepseek/deepseek-v4.1-flash-1214");
    const agent = config.agent as Record<string, { model: string }>;
    assert.deepEqual(Object.keys(agent).sort(), ["compaction", "summary", "title"]);
    for (const entry of Object.values(agent)) assert.equal(entry.model, "dl/deepseek/deepseek-v4.1-flash-1214");
    assert.doesNotMatch(JSON.stringify({ small_model: config.small_model, agent }), /kimi|moonshot|glm/i);
  });

  it("leaves the small model unset rather than pick a non-DeepSeek plan model", () => {
    const KIMI = { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1", contextWindow: 262_144, maxOutputTokens: 32_768, vision: false };
    const config = opencodeConfig({ origin: ORIGIN, models: [LUNA, KIMI] });
    assert.equal(config.model, "dl/gpt-6-luna");
    assert.equal("small_model" in config, false);
    assert.equal("agent" in config, false);
  });

  it("keeps the built-in list in step with the service's models other agents get (no GPT-6: Autopilot only)", async () => {
    // Read at run time: the service is outside dl's TypeScript project.
    const service = new URL("../../services/free/src/models.ts", import.meta.url).href;
    const { FREE_MODELS, DEFAULT_MODEL } = (await import(service)) as {
      FREE_MODELS: Array<{ id: string; name: string; contextWindow: number; maxOutputTokens: number; vision: boolean; provider: string; family: string; ultraFastOnly?: boolean }>;
      DEFAULT_MODEL: string;
    };
    // Not a registry provider's (opt-in) models: they serve only while that provider has a key
    // and is on, so dl offers them only when the service's /v1/models lists them.
    const { isRegistryProvider } = (await import(new URL("../../services/free/src/providers.ts", import.meta.url).href)) as { isRegistryProvider(value: unknown): boolean };
    assert.deepEqual(
      FREE_TIER_MODELS,
      // ENG-751: the Ultra Fast entry is offered only when /v1/models lists it for the account (a
      // Fast plan, or both plans kept after a switch); the built-in fallback stays DeepSeek only.
      FREE_MODELS.filter((model) => !isRegistryProvider(model.provider) && model.family !== "gpt6" && model.ultraFastOnly !== true).map((model) => ({ id: model.id, name: model.name, contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens, vision: model.vision })),
    );
    assert.equal(DEFAULT_MODEL, "gpt-6-luna");
    assert.ok(FREE_TIER_MODELS.every((model) => !model.id.startsWith("gpt-")), "no GPT-6 in dl's built-in list");
  });

  it("reads OpenCode's major version, and adds --standalone on 2 or an unknown version only", () => {
    assert.equal(majorVersion("2.3.1\n"), 2);
    assert.equal(majorVersion("opencode 1.14.3"), 1);
    assert.equal(majorVersion(""), undefined);
    assert.deepEqual(opencodeArgs(["-c"], 2), ["--standalone", "-c"]);
    assert.deepEqual(opencodeArgs(["-c"], undefined), ["--standalone", "-c"]);
    assert.deepEqual(opencodeArgs(["--standalone"], 2), ["--standalone"]);
    assert.deepEqual(opencodeArgs(["-c"], 1), ["-c"]);
  });
});

describe("dl opencode: a refused key refresh prints one line (ENG-1090)", () => {
  it("prints 'the session key was refused. Run dl opencode again to continue.' once, because OpenCode keeps the key it was started with", async () => {
    let tick: (() => void) | undefined;
    let err = "";
    const calls: string[] = [];
    const service = {
      fetch: async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${new URL(url).pathname}`);
        if (url.endsWith("/v1/harness-keys") && init.method === "POST") return Response.json({ id: "abcdefabcdef", key: KEY, harness: "opencode", expiresAt: "x", ttlSeconds: 900 }, { status: 201 });
        if (url.endsWith("/refresh")) return new Response("{}", { status: 404 });
        if (url.endsWith("/v1/models")) return Response.json({ object: "list", data: FREE_TIER_MODELS.map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) });
        return Response.json({ accepted: 1 }, { status: 202 });
      },
    };
    const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
    child.kill = () => true;
    let done = false;
    // Armed by the interval itself, so it starts only once the refresher it ticks exists: under
    // load the launch can take longer than a fixed 10 ms, and a tick before then would be lost.
    const code = await opencodeCommand([], { out: () => {}, err: (t) => void (err += t) }, deps({
      env: { PATH: "/usr/bin", HOME: "/home/alice", NO_COLOR: "1" },
      fetch: service.fetch,
      spawn: () => child as unknown as ChildProcess,
      setInterval: (fn) => {
        if (!tick) {
          tick = fn;
          setTimeout(() => { tick?.(); tick?.(); setTimeout(() => { done = true; child.emit("exit", 0, null); }, 10); }, 10);
        }
        return {};
      },
      terminal: false,
    }));
    // Let the refresh responses (two 404s) settle before the test ends: their then-callbacks
    // print the line, and an unresolved promise at test end fails the run.
    for (let i = 0; i < 100 && !err.includes("session key was refused"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(code, 0);
    assert.equal(done, true);
    const lines = err.split("\n").filter((line) => /session key was refused/.test(line));
    assert.equal(lines.length, 1, err);
    assert.equal(lines[0], "  dl opencode: the session key was refused. Run dl opencode again to continue.");
    assert.ok(calls.includes("POST /v1/harness-keys"));
    assert.ok(calls.filter((c) => c === "POST /v1/harness-keys/abcdefabcdef/refresh").length >= 1);
  });
});
