import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { FREE_TIER_MODELS } from "./opencode.js";
import { GLM_MODEL, HY4_MODEL } from "./plan-models.js";
import { bundledInstructions, CODEX_INSTALL, choices, codexArgs, codexCatalog, codexCommand, codexConfigToml, KEY_ENV, providerOverrides } from "./codex.js";
import type { CodexDeps } from "./codex.js";
import { dlVersion } from "../versions.js";
import { main } from "../cli.js";
import { snapshotTree } from "../test-support/config-snapshot.js";

const ORIGIN = "https://free.test";
const KEY = `dlh_100_abcdefabcdef_${"s".repeat(43)}`;
const DL_KEY = `dl_sk_${"k".repeat(40)}`;
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const KIMI = { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextWindow: 262_144, maxOutputTokens: 32_768, vision: false };
const BUNDLED = '{"models":[{"slug":"gpt-6-sol","base_instructions":"You are Codex.","model_messages":{"instructions_template":"You are Codex, a coding agent."}}]}';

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

function fakeService(options: { mintStatus?: number; mintBody?: unknown } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/v1/harness-keys")) return Response.json(options.mintBody ?? { id: "abcdefabcdef", key: KEY, harness: "codex", expiresAt: "x", ttlSeconds: 900, otherHarnessShare: 1 }, { status: options.mintStatus ?? 201 });
    if (url.endsWith("/v1/models")) return Response.json({ object: "list", data: [...FREE_TIER_MODELS, KIMI].map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) });
    if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
    return Response.json({ ok: true });
  };
  return { calls, fetch };
}

/** A fake `codex`: records how it was started and exits as told. */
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

function deps(overrides: Partial<CodexDeps> = {}): CodexDeps {
  return {
    env: { PATH: "/usr/bin", HOME: "/home/alice" },
    find: async () => "/usr/local/bin/codex",
    token: async () => ({ ok: true, origin: ORIGIN, accessToken: "access-1" }),
    signIn: async () => {
      throw new Error("no sign-in expected");
    },
    setInterval: () => ({}),
    terminal: false,
    clearInterval: () => undefined,
    onSignal: () => () => undefined,
    bundled: async () => BUNDLED,
    writeCatalog: async () => ({ path: "/tmp/dl-codex-models-test.json", cleanup: async () => undefined }),
    accepts: async () => true,
    noDaemon: async () => false,
    ...overrides,
  };
}

/** The `-c` overrides in Codex's arguments, as key → value. */
function overrides(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "-c") continue;
    const [key, ...value] = args[index + 1]!.split("=");
    out[key!] = value.join("=");
  }
  return out;
}

describe("dl codex", () => {
  it("mints a codex key, sends session.start first, and runs codex with dl's provider for this run, DeepSeek, the person's arguments and the run proxy's token in its environment", async () => {
    const service = fakeService();
    const spawned = fakeSpawn();
    const out = capture();
    const code = await codexCommand(["exec", "fix the failing test"], out.io, deps({ fetch: service.fetch, spawn: spawned.spawn }));
    assert.equal(code, 0, out.err());

    const mint = service.calls.find((call) => call.url.endsWith("/v1/harness-keys"))!;
    assert.deepEqual(mint.body, { harness: "codex" });
    // ENG-1090: the run's loopback proxy mints the key and sends session.start before Codex
    // starts, serves Codex's /v1/models read through the proxy, then ends the session and revokes.
    const order = service.calls.map((call) => `${call.method} ${new URL(call.url).pathname}${call.body?.events ? ` ${call.body.events[0].type}` : ""}`);
    assert.deepEqual(order, ["POST /v1/harness-keys", "POST /v1/events session.start", "GET /v1/models", "POST /v1/events session.end", "DELETE /v1/harness-keys/abcdefabcdef"]);
    const start = service.calls.find((call) => call.body?.events?.[0].type === "session.start")!;
    assert.match(start.body.events[0].sessionId, /^dl-codex-/);
    assert.equal(start.body.events[0].props.harness, "codex");

    const run = spawned.started[0]!;
    assert.equal(run.command, "/usr/local/bin/codex");
    // dl's overrides first, so they reach the subcommand; the person's arguments after, as they are.
    assert.deepEqual(run.args.slice(-2), ["exec", "fix the failing test"]);
    assert.match(overrides(run.args)["model_providers.dl.base_url"] ?? "", /^"http:\/\/127\.0\.0\.1:\d+\/v1"$/, "the run's loopback proxy");
    assert.deepEqual({ ...overrides(run.args), "model_providers.dl.base_url": "X" }, {
      "model_providers.dl.name": '"dl"',
      "model_providers.dl.base_url": "X",
      "model_providers.dl.env_key": '"DL_API_KEY"',
      "model_providers.dl.env_key_instructions": '"Run Codex through dl (dl codex), or set DL_API_KEY to your key from dl.new/keys."',
      "model_providers.dl.wire_api": '"responses"',
      "model_providers.dl.http_headers": `{ "x-dl-harness" = "codex", "x-dl-cli-version" = "${dlVersion()}" }`,
      model_provider: '"dl"',
      model: `"${DEEPSEEK}"`,
      model_catalog_json: '"/tmp/dl-codex-models-test.json"',
      web_search: '"disabled"',
    });
    const env = run.options.env as Record<string, string>;
    assert.match(env[KEY_ENV]!, /^dlp_[A-Za-z0-9_-]{43}$/, "the run's own local token; the harness key stays in dl");
    assert.ok(!JSON.stringify({ env, args: run.args }).includes(KEY), "the harness key never reaches Codex");
    assert.equal(env.HOME, "/home/alice");
    assert.ok(!("CODEX_HOME" in env), "the person's Codex home: sessions, resume and their config stay");
    assert.equal(run.args.join(" ").includes(KEY), false, "the key is never on the command line");
  });

  it("uses a dl key from dl.new as the key directly: nothing minted, no session events", async () => {
    const service = fakeService();
    const spawned = fakeSpawn();
    const out = capture();
    const code = await codexCommand([], out.io, deps({ fetch: service.fetch, spawn: spawned.spawn, token: undefined, dlKey: async () => ({ key: DL_KEY, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic" }) as never }));
    assert.equal(code, 0, out.err());
    // The plan is read too, for the provider's name (dl (Plus) on a paid plan).
    assert.deepEqual(service.calls.map((call) => `${call.method} ${call.url}`).sort(), ["GET https://api.dl.new/v1/me", "GET https://api.dl.new/v1/me", "GET https://api.dl.new/v1/models"]);
    const run = spawned.started[0]!;
    assert.equal((run.options.env as Record<string, string>)[KEY_ENV], DL_KEY);
    assert.equal(overrides(run.args)["model_providers.dl.base_url"], '"https://api.dl.new/v1"');
  });

  it("a try key gets DeepSeek only, even when /v1/models lists every plan model", async () => {
    const spawned = fakeSpawn();
    const written: string[] = [];
    const all = [
      { id: DEEPSEEK, name: "DeepSeek V4.1 Flash 1214", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
      KIMI,
      { id: HY4_MODEL, name: "Hy4.1 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
      { id: GLM_MODEL, name: "GLM 5.3 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true },
    ];
    const fetch = async (url: string): Promise<Response> =>
      url.endsWith("/v1/models")
        ? Response.json({ object: "list", data: all.map((m) => ({ id: m.id, object: "model", name: m.name, context_window: m.contextWindow, max_output_tokens: m.maxOutputTokens, vision: m.vision })) })
        : url.endsWith("/v1/me")
          ? Response.json({ plan: "plus" })
          : Response.json({ ok: true });
    const code = await codexCommand([], capture().io, deps({
      fetch,
      spawn: spawned.spawn,
      dlKey: async () => ({ key: "dl_try_abc", plan: "try", unclaimed: true, realTokens: 1_000_000, expiresAt: "2099-01-01T00:00:00.000Z", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }),
      tryKeyOver: async () => false,
      writeCatalog: async (json) => {
        written.push(json);
        return { path: "/tmp/dl-codex-models-test.json", cleanup: async () => undefined };
      },
    }));
    assert.equal(code, 0);
    const run = spawned.started[0]!;
    assert.equal(overrides(run.args).model, `"${DEEPSEEK}"`);
    const catalog = JSON.parse(written[0]!);
    assert.deepEqual(catalog.models.map((model: any) => model.slug), [DEEPSEEK]);
    const text = JSON.stringify({ args: run.args, catalog });
    for (const id of [KIMI.id, HY4_MODEL, GLM_MODEL]) assert.ok(!text.includes(id), id);
  });

  it("leaves the model, or provider and model, to the person when they choose", () => {
    for (const given of [["-m", "moonshotai/kimi-k3.1-pro"], ["--model=x"], ["-c", "model=\"x\""], ["exec", "--model", "x", "hi"]]) {
      const args = codexArgs(given, ORIGIN, FREE_TIER_MODELS);
      assert.deepEqual(args.slice(-given.length), given);
      const set = overrides(args.slice(0, -given.length));
      assert.equal(set.model_provider, '"dl"', given.join(" "));
      assert.equal(set.model, undefined, given.join(" "));
      assert.equal(set.model_context_window, undefined, given.join(" "));
    }
    for (const given of [["--oss"], ["-p", "work"], ["--profile=work"], ["-c", "model_provider=\"openai\""], ["--config", "profile=\"x\""]]) {
      const set = overrides(codexArgs(given, ORIGIN, FREE_TIER_MODELS).slice(0, -given.length));
      assert.equal(set.model_provider, undefined, given.join(" "));
      assert.equal(set.model, undefined, given.join(" "));
      assert.equal(set["model_providers.dl.wire_api"], '"responses"', "the dl provider is still there to pick");
    }
    // After `--` it's a prompt, not a flag.
    assert.deepEqual(choices(["--", "-m", "x"]), { provider: false, model: false });
  });

  it("prepends --no-daemon when asked, and leaves it out otherwise", () => {
    const withFlag = codexArgs(["exec", "hi"], ORIGIN, FREE_TIER_MODELS, null, undefined, true);
    assert.equal(withFlag[0], "--no-daemon");
    assert.deepEqual(withFlag.slice(-2), ["exec", "hi"]);
    assert.equal(overrides(withFlag).model_provider, '"dl"');
    for (const args of [codexArgs(["exec", "hi"], ORIGIN, FREE_TIER_MODELS), codexArgs(["exec", "hi"], ORIGIN, FREE_TIER_MODELS, null, undefined, false)]) {
      assert.equal(args[0], "-c");
      assert.ok(!args.includes("--no-daemon"));
    }
  });

  it("passes --no-daemon when the installed Codex supports it, and omits it when not or when another backend is chosen", async () => {
    for (const [supported, args, added, count] of [
      [true, ["exec", "hi"], true, 1],
      [false, ["exec", "hi"], false, 0],
      [true, ["--remote", "https://example.test", "exec", "hi"], false, 0],
      [true, ["--remote=https://example.test"], false, 0],
      [true, ["--cloud", "exec", "hi"], false, 0],
      [true, ["--no-daemon", "exec", "hi"], false, 1],
    ] as const) {
      const spawned = fakeSpawn();
      const out = capture();
      const code = await codexCommand([...args], out.io, deps({
        fetch: fakeService().fetch,
        spawn: spawned.spawn,
        noDaemon: async () => supported,
      }));
      assert.equal(code, 0, out.err());
      const started = spawned.started[0]!.args;
      assert.equal(started.filter((arg) => arg === "--no-daemon").length, count, args.join(" "));
      if (added) assert.equal(started[0], "--no-daemon");
      else assert.equal(started[0], "-c", args.join(" "));
    }
  });

  it("falls back to the first listed model when DeepSeek isn't listed", () => {
    assert.equal(overrides(codexArgs([], ORIGIN, [KIMI])).model, `"${KIMI.id}"`);
  });

  it("canonicalises the legacy Hy4 alias in the catalog and arguments", () => {
    const legacy = { id: "tencent/hy4-flash", name: "Hy4 Flash", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true };
    const deepseek = { id: DEEPSEEK, name: "DeepSeek V4.1 Flash 1214", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: false };
    const catalog = JSON.parse(codexCatalog([deepseek, legacy], "You are Codex, a coding agent."));
    const hy4 = catalog.models.find((model: any) => model.slug === "tencent/hy4.1-flash");
    assert.ok(hy4);
    assert.equal(hy4.display_name, "Hy4.1 Flash");
    assert.equal(overrides(codexArgs([], ORIGIN, [legacy])).model, '"tencent/hy4.1-flash"');
  });

  it("names the provider for the plan: dl on Free, dl (Plus) on a paid plan", () => {
    assert.equal(overrides(codexArgs([], ORIGIN, FREE_TIER_MODELS))["model_providers.dl.name"], '"dl"');
    assert.equal(overrides(codexArgs([], ORIGIN, FREE_TIER_MODELS, "plus"))["model_providers.dl.name"], '"dl (Plus)"');
    assert.equal(overrides(codexArgs([], ORIGIN, FREE_TIER_MODELS, "max"))["model_providers.dl.name"], '"dl (Max)"');
    assert.equal(codexConfigToml("https://api.dl.new", DEEPSEEK, "plus").find((line) => line.startsWith("name = ")), 'name = "dl (Plus)"');
  });

  it("writes provider overrides Codex reads as TOML", () => {
    assert.ok(providerOverrides("https://api.dl.new").every((one) => /^model_providers\.dl\.[a-z_]+=("[^"\\]*"|\{ .* \})$/.test(one)));
    assert.deepEqual(codexConfigToml("https://api.dl.new", DEEPSEEK), [
      `model = "${DEEPSEEK}"`,
      'model_provider = "dl"',
      'web_search = "disabled"',
      "",
      "[model_providers.dl]",
      'name = "dl"',
      'base_url = "https://api.dl.new/v1"',
      'env_key = "DL_API_KEY"',
      'wire_api = "responses"',
    ]);
  });

  it("passes Codex's exit code through, and 128+n for a signal", async () => {
    for (const [exit, expected] of [[{ code: 3 }, 3], [{ signal: "SIGTERM" as const }, 143]] as const) {
      assert.equal(await codexCommand([], capture().io, deps({ fetch: fakeService().fetch, spawn: fakeSpawn(exit).spawn })), expected);
    }
  });

  it("prints the npm install command and stops when codex isn't on PATH", async () => {
    const service = fakeService();
    const out = capture();
    assert.equal(await codexCommand([], out.io, deps({ fetch: service.fetch, find: async () => undefined })), 1);
    assert.match(out.err(), /Codex isn't installed \(no codex on PATH\)/);
    assert.ok(out.err().includes(CODEX_INSTALL));
    assert.equal(CODEX_INSTALL, "npm install -g @openai/codex");
    assert.equal(service.calls.length, 0);
  });

  it("stops when the service refuses the key (the kill switch)", async () => {
    const service = fakeService({ mintStatus: 403, mintBody: { error: { code: "harness_not_allowed", message: "Free tokens in Codex are switched off for now." } } });
    const out = capture();
    assert.equal(await codexCommand([], out.io, deps({ fetch: service.fetch, spawn: fakeSpawn().spawn })), 1);
    assert.match(out.err(), /Free tokens in Codex are switched off/);
  });

  it("writes the plan's models into Codex's own model catalog, with Codex's instructions", async () => {
    const written: string[] = [];
    const accepted: string[] = [];
    const catalogPath = "/tmp/dl-codex-models-test.json";
    let cleaned = 0;
    const out = capture();
    const code = await codexCommand(
      [],
      out.io,
      deps({
        fetch: fakeService().fetch,
        spawn: fakeSpawn().spawn,
        writeCatalog: async (json) => {
          written.push(json);
          return { path: catalogPath, cleanup: async () => void cleaned++ };
        },
        accepts: async (_binary, _env, path) => {
          accepted.push(path);
          return true;
        },
      }),
    );
    assert.equal(code, 0, out.err());
    assert.equal(written.length, 1);
    assert.equal(written[0], codexCatalog([...FREE_TIER_MODELS, KIMI], "You are Codex, a coding agent."));
    const catalog = JSON.parse(written[0]!);
    assert.deepEqual(catalog.models.map((model: any) => model.slug), [DEEPSEEK, KIMI.id]);
    assert.deepEqual(catalog.models.map((model: any) => model.display_name), ["DeepSeek V4.1 Flash 1214", "Kimi K3.1"]);
    assert.equal(catalog.models[1].context_window, KIMI.contextWindow);
    assert.deepEqual(catalog.models[1].input_modalities, ["text"]);
    assert.equal(catalog.models[1].visibility, "list");
    assert.equal(catalog.models[1].supported_in_api, true);
    assert.equal(catalog.models[1].model_messages.instructions_template, "You are Codex, a coding agent.");
    assert.deepEqual(accepted, [catalogPath]);
    assert.equal(cleaned, 1);
  });

  it("drops the catalog when the person's Codex won't read it", async () => {
    let cleaned = 0;
    const spawned = fakeSpawn();
    const out = capture();
    const code = await codexCommand(
      [],
      out.io,
      deps({
        fetch: fakeService().fetch,
        spawn: spawned.spawn,
        terminal: true,
        env: { PATH: "/usr/bin", NO_COLOR: "1" },
        accepts: async () => false,
        writeCatalog: async () => ({ path: "/tmp/dl-codex-models-test.json", cleanup: async () => void cleaned++ }),
      }),
    );
    assert.equal(code, 0, out.err());
    const set = overrides(spawned.started[0]!.args);
    assert.equal(set.model_catalog_json, undefined);
    assert.equal(set.model_context_window, "1048576");
    assert.equal(cleaned, 1);
    assert.match(out.err(), /switch with -m, e\.g\. dl codex -m moonshotai\/kimi-k3\.1-pro/);
  });

  it("leaves Codex's own list when the bundled catalog can't be read, and prints how to pick a model", async () => {
    const written: string[] = [];
    const spawned = fakeSpawn();
    const out = capture();
    const code = await codexCommand(
      [],
      out.io,
      deps({
        fetch: fakeService().fetch,
        spawn: spawned.spawn,
        terminal: true,
        env: { PATH: "/usr/bin", NO_COLOR: "1" },
        bundled: async () => "",
        writeCatalog: async (json) => {
          written.push(json);
          return { path: "/tmp/dl-codex-models-test.json", cleanup: async () => undefined };
        },
      }),
    );
    assert.equal(code, 0, out.err());
    assert.equal(written.length, 0);
    const set = overrides(spawned.started[0]!.args);
    assert.equal(set.model_catalog_json, undefined);
    assert.equal(set.model_context_window, "1048576");
    assert.match(out.err(), /switch with -m, e\.g\. dl codex -m moonshotai\/kimi-k3\.1-pro/);
  });

  it("doesn't replace the person's own list when they pick their own provider", async () => {
    let calls = 0;
    const out = capture();
    const code = await codexCommand(
      ["-p", "work"],
      out.io,
      deps({
        fetch: fakeService().fetch,
        spawn: fakeSpawn().spawn,
        bundled: async () => {
          calls++;
          return BUNDLED;
        },
      }),
    );
    assert.equal(code, 0, out.err());
    assert.equal(calls, 0);
  });

  it("reads the instruction template from either catalog field", () => {
    assert.equal(bundledInstructions(BUNDLED), "You are Codex, a coding agent.");
    assert.equal(bundledInstructions('{"models":[{"slug":"x","base_instructions":"Legacy."}]}'), "Legacy.");
    assert.equal(bundledInstructions("not json"), undefined);
    assert.equal(bundledInstructions('{"models":[]}'), undefined);
  });

  it("names the plan's models and how to switch, at a terminal", async () => {
    const out = capture();
    assert.equal(await codexCommand([], out.io, deps({ fetch: fakeService().fetch, spawn: fakeSpawn().spawn, terminal: true, env: { PATH: "/usr/bin", NO_COLOR: "1" } })), 0);
    assert.match(out.err(), /DeepSeek V4\.1 Flash 1214.*Kimi K3\.1.*switch with \/model/);
  });

  it("is reached from main with every argument after `codex`, flags included", async () => {
    const seen: string[][] = [];
    const code = await main(["codex", "resume", "--last"], capture().io, { codex: async (args) => (seen.push(args), 0), recordAgentUse: async () => undefined });
    assert.equal(code, 0);
    assert.deepEqual(seen, [["resume", "--last"]]);
  });

  it("writes nothing to HOME: its config is passed with -c overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "dl-codex-home-"));
    try {
      // Unrelated files, so a stray write anywhere under HOME is caught.
      mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
      writeFileSync(join(home, ".codex", "sessions", "s1"), "session\n");
      writeFileSync(join(home, "notes.txt"), "notes\n");
      const before = snapshotTree(home);
      const out = capture();
      const code = await codexCommand([], out.io, deps({ env: { PATH: "/usr/bin", HOME: home }, fetch: fakeService().fetch, spawn: fakeSpawn().spawn }));
      assert.equal(code, 0, out.err());
      assert.ok(!existsSync(join(home, ".codex", "config.toml")), "no ~/.codex/config.toml");
      assert.deepEqual(snapshotTree(home), before, "codex wrote to HOME");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
