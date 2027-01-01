import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { agentSpawn } from "./executable.js";
import { tomlInlineTable } from "./grok.js";
import { harnessHeaders, launchHarness, type HarnessLaunch, type LaunchDeps, type LaunchIO } from "./harness-launch.js";
import { DEFAULT_MODEL, FREE_TIER_MODELS, freeTierModels, type FreeTierModel } from "./opencode.js";
import { canonicalModelId, planModelName, planModelsLine, planOrder, planProviderName } from "./plan-models.js";
import { deepseekOnly } from "./try-key.js";

/**
 * `dl codex [codex args...]`: the person's own Codex CLI (github.com/openai/codex, npm
 * @openai/codex, binary `codex`) on their dl plan. The flow (sign-in, key, session events, exit
 * code) is harness-launch.ts's; this file is how Codex is told where dl is.
 *
 * Codex speaks only the OpenAI Responses API (`wire_api = "responses"`), which the service serves
 * at /v1/responses (services/free/src/responses.ts), translated onto the same chat completions
 * path every agent uses: the plan's models (DeepSeek V4.1 Flash 1214 by default, the others in /model),
 * on the same allowance.
 *
 * How it's configured, for this run only, without touching ~/.codex/config.toml: `-c` overrides
 * on Codex's command line (Codex's own way to set config for one run, read as TOML values), put
 * before the person's arguments so they reach subcommands too (`dl codex exec …`, `dl codex
 * resume …`). They define a provider `dl` (base URL the service's /v1, `wire_api = "responses"`,
 * the key from DL_API_KEY) and pick it with the default model, unless the person picks a provider
 * or model themselves (`-m`, `--oss`, `-p`, or their own `-c model…`), which then win. The
 * person's Codex home stays as it is: sessions, `codex resume`, MCP servers, AGENTS.md and
 * their own config all work. (A separate CODEX_HOME would hide them, and Codex refuses to put its
 * helper binaries under a temporary one.)
 *  - Codex 0.177+ warns at startup when a `-c` override runs it without its shared background
 *    server ("Running without the shared background server…"). Its global `--no-daemon` flag
 *    (before the subcommand) turns that server off and removes the warning, so dl passes it when
 *    the installed Codex accepts it (`codex --help` lists it) and the person didn't ask for
 *    another backend (`--remote`, `--cloud`) or already pass `--no-daemon`. Older Codex
 *    versions don't know the flag, so dl leaves it out there.
 *  - The key is only in Codex's environment (DL_API_KEY), never on its command line.
 *  - `x-dl-harness: codex` lets the service word an expired key's refusal for Codex.
 *  - Hosted web search is off: the service has none, so Codex doesn't offer the model a tool
 *    that can't run.
 *  - The model list in /model: Codex only knows its own models, so dl writes a catalog for this
 *    run (`model_catalog_json`, a private temporary file) from the plan's models (GET /v1/models),
 *    reusing the instruction template from the person's own bundled Codex catalog (`codex debug
 *    models --bundled`) so model behavior is unchanged. Each entry carries its own context window.
 *    If the bundled catalog can't be read, dl skips the catalog (Codex's own list) and says how to
 *    pick a model with `-m`. Before handing the catalog over, dl also checks that the person's
 *    Codex reads it (`codex debug models -c model_catalog_json=…`): a catalog it can't parse would
 *    stop Codex starting, so dl drops it and falls back to `-m` when it doesn't.
 */

export const HARNESS = "codex" as const;
/** The provider id in Codex's config. */
export const PROVIDER_ID = "dl";
/** The variable Codex reads the key from (the provider's `env_key`). */
export const KEY_ENV = "DL_API_KEY";
/** The npm package and official install command, printed when `codex` isn't on PATH. */
export const CODEX_PACKAGE = "@openai/codex";
export const CODEX_INSTALL = `npm install -g ${CODEX_PACKAGE}`;

type Env = Record<string, string | undefined>;

/** A TOML string (what Codex's `-c key=value` reads): JSON's escaping is valid TOML basic-string escaping. */
const toml = (value: string) => JSON.stringify(value);

/** The `-c` overrides that define the dl provider (also what the by-hand steps put in config.toml). */
export function providerOverrides(origin: string, plan: string | null | undefined = null, version: string | undefined = undefined): string[] {
  const at = `model_providers.${PROVIDER_ID}`;
  return [
    `${at}.name=${toml(planProviderName(plan))}`,
    `${at}.base_url=${toml(`${origin}/v1`)}`,
    `${at}.env_key=${toml(KEY_ENV)}`,
    `${at}.env_key_instructions=${toml("Run Codex through dl (dl codex), or set DL_API_KEY to your key from dl.new/keys.")}`,
    `${at}.wire_api=${toml("responses")}`,
    `${at}.http_headers=${tomlInlineTable(harnessHeaders(HARNESS, version))}`,
  ];
}

/** What the person chose themselves on Codex's command line (dl doesn't choose that, then). */
export function choices(args: readonly string[]): { provider: boolean; model: boolean } {
  let provider = false;
  let model = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (arg === "--oss" || /^--(profile|local-provider)(=|$)/.test(arg) || arg === "-p") provider = true;
    if (/^--model(=|$)/.test(arg) || arg === "-m" || /^-m./.test(arg)) model = true;
    // -c key=value / --config key=value / -ckey=value
    const config = arg === "-c" || arg === "--config" ? args[index + 1] : /^--config=/.test(arg) ? arg.slice("--config=".length) : /^-c./.test(arg) ? arg.slice(2) : undefined;
    if (config !== undefined) {
      const key = config.split("=")[0]!.trim();
      if (key === "model_provider" || key === "profile") provider = true;
      if (key === "model") model = true;
    }
  }
  return { provider, model };
}

/** The default model: DeepSeek V4.1 Flash 1214 when the plan has it, else the plan's first. */
function mainModel(models: readonly FreeTierModel[]): FreeTierModel {
  return models.find((model) => model.id === DEFAULT_MODEL) ?? models[0]!;
}

/** Whether the person's arguments already pick another backend or turn the daemon off themselves. */
export function wantsOtherBackend(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--no-daemon" || arg === "--remote" || arg.startsWith("--remote=") || arg === "--cloud") return true;
  }
  return false;
}

/** Codex's arguments: dl's `-c` overrides first, then the person's own, as they are. */
export function codexArgs(args: readonly string[], origin: string, models: readonly FreeTierModel[], plan: string | null | undefined = null, catalogPath?: string, noDaemon = false): string[] {
  const picked = choices(args);
  const main = mainModel(models);
  const withCatalog = catalogPath !== undefined && !picked.provider;
  const overrides = [
    ...providerOverrides(origin, plan),
    ...(picked.provider ? [] : [`model_provider=${toml(PROVIDER_ID)}`]),
    ...(picked.provider || picked.model ? [] : [`model=${toml(canonicalModelId(main.id))}`]),
    ...(withCatalog ? [`model_catalog_json=${toml(catalogPath)}`] : []),
    ...(picked.provider || picked.model || withCatalog ? [] : [`model_context_window=${main.contextWindow}`]),
    `web_search=${toml("disabled")}`,
  ];
  return [...(noDaemon ? ["--no-daemon"] : []), ...overrides.flatMap((override) => ["-c", override]), ...args];
}

/** Codex's environment: the person's, plus the key. */
export function codexEnv(parent: Env, key: string): Env {
  return { ...parent, [KEY_ENV]: key };
}

/** Extra pieces `dl codex` needs, replaceable in tests. */
export interface CodexDeps extends LaunchDeps {
  /** `codex debug models --bundled`'s output; runs the binary unless replaced. */
  bundled?: (binary: string, env: Env) => Promise<string>;
  /** Writes dl's catalog for this run; a 0600 file in the temp directory unless replaced. */
  writeCatalog?: (json: string) => Promise<{ path: string; cleanup: () => Promise<void> }>;
  /** Whether the person's Codex reads the catalog at `path`; runs `codex debug models -c` unless replaced. */
  accepts?: (binary: string, env: Env, path: string) => Promise<boolean>;
  /** Whether the person's Codex accepts `--no-daemon`; runs `codex --help` unless replaced. */
  noDaemon?: (binary: string, env: Env) => Promise<boolean>;
}

/** How long dl waits for Codex to print its bundled catalog. */
export const BUNDLED_CATALOG_TIMEOUT_MS = 10_000;
/** How much of that output is kept (14 entries with ~26 KB templates each). */
const BUNDLED_CATALOG_MAX_BYTES = 8 * 1024 * 1024;

/** Runs the person's Codex with `args`, capturing stdout; "" when it fails or takes too long. */
function codexOutput(binary: string, args: string[], env: Env, hostPlatform: NodeJS.Platform): Promise<string> {
  return new Promise((resolve) => {
    const plan = agentSpawn(binary, args, hostPlatform, env);
    if (plan.refused) {
      // A fixed probe ("--version", "debug models -c") never carries %, so a shim can't be probed safely here: no catalog.
      resolve("");
      return;
    }
    const child = nodeSpawn(plan.command, plan.args, {
      stdio: ["ignore", "pipe", "ignore"],
      env: env as NodeJS.ProcessEnv,
      ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < BUNDLED_CATALOG_MAX_BYTES) stdout += chunk;
    });
    const timer = setTimeout(() => child.kill(), BUNDLED_CATALOG_TIMEOUT_MS);
    timer.unref?.();
    const done = (value: string) => {
      clearTimeout(timer);
      resolve(value);
    };
    child.on("error", () => done(""));
    child.on("close", (code) => done(code === 0 ? stdout : ""));
  });
}

/** Whether the person's Codex accepts the global `--no-daemon` flag (Codex 0.177+). */
export function supportsNoDaemon(binary: string, env: Env, hostPlatform: NodeJS.Platform = platform()): Promise<boolean> {
  return codexOutput(binary, ["--help"], env, hostPlatform)
    .then((stdout) => stdout.includes("--no-daemon"))
    .catch(() => false);
}

/** `codex debug models --bundled`'s JSON, or "" when it fails or takes too long. */
export function bundledCatalog(binary: string, env: Env, hostPlatform: NodeJS.Platform = platform()): Promise<string> {
  return codexOutput(binary, ["debug", "models", "--bundled"], env, hostPlatform);
}

/**
 * Whether the person's own Codex parses the catalog at `path` at startup. A catalog it can't read
 * is fatal there, so a version whose schema has moved on gets today's behavior instead.
 */
export function acceptsCatalog(binary: string, env: Env, path: string, hostPlatform: NodeJS.Platform = platform()): Promise<boolean> {
  return codexOutput(binary, ["debug", "models", "-c", `model_catalog_json=${toml(path)}`], env, hostPlatform).then((stdout) => stdout !== "");
}

/** The instruction template in Codex's bundled catalog, which every generated entry must carry. */
export function bundledInstructions(catalogJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(catalogJson);
  } catch {
    return undefined;
  }
  const models = (parsed as { models?: unknown } | undefined)?.models;
  if (!Array.isArray(models)) return undefined;
  for (const model of models as Array<{ model_messages?: { instructions_template?: unknown }; base_instructions?: unknown }>) {
    const template = model?.model_messages?.instructions_template ?? model?.base_instructions;
    if (typeof template === "string" && template.trim() !== "") return template;
  }
  return undefined;
}

/**
 * dl's Codex model catalog for this run: the plan's models in the order users know them, each with
 * Codex's own instructions so the model behaves as it does today.
 */
export function codexCatalog(models: readonly FreeTierModel[], instructions: string): string {
  const entries = planOrder(models).map((model, index) => ({
    slug: canonicalModelId(model.id),
    display_name: planModelName(model),
    description: `${planModelName(model)} on dl`,
    priority: index + 1,
    visibility: "list",
    supported_in_api: true,
    shell_type: "unified_exec",
    support_verbosity: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    experimental_supported_tools: [],
    supported_reasoning_levels: [],
    input_modalities: model.vision ? ["text", "image"] : ["text"],
    context_window: model.contextWindow,
    model_messages: { instructions_template: instructions },
  }));
  return JSON.stringify({ models: entries }, null, 2) + "\n";
}

/** dl's catalog in a private temporary file, removed after the run. */
export async function writeCatalogFile(json: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const path = join(tmpdir(), `dl-codex-models-${randomUUID()}.json`);
  await writeFile(path, json, { mode: 0o600 });
  return { path, cleanup: () => rm(path, { force: true }) };
}

/** The line after dl codex sets up Codex: the plan's models, and how to switch. */
export function codexModelsLine(models: readonly FreeTierModel[], catalog: boolean): string {
  const ordered = planOrder(models);
  const main = mainModel(models);
  const example = canonicalModelId(ordered.find((model) => canonicalModelId(model.id) !== canonicalModelId(main.id))?.id ?? ordered[0]?.id ?? main.id);
  return planModelsLine(ordered.map(planModelName), catalog ? "switch with /model" : `switch with -m, e.g. dl codex -m ${example}`);
}

/**
 * The config.toml for setting Codex up by hand (router.ts's steps): the same provider, with the
 * key in DL_API_KEY. `models` are the plan's ids, the default first.
 */
export function codexConfigToml(origin: string, model: string, plan: string | null | undefined = null): string[] {
  return [
    `model = ${toml(model)}`,
    `model_provider = ${toml(PROVIDER_ID)}`,
    `web_search = ${toml("disabled")}`,
    "",
    `[model_providers.${PROVIDER_ID}]`,
    `name = ${toml(planProviderName(plan))}`,
    `base_url = ${toml(`${origin}/v1`)}`,
    `env_key = ${toml(KEY_ENV)}`,
    `wire_api = ${toml("responses")}`,
  ];
}

export function codexLaunch(deps: CodexDeps = {}): HarnessLaunch {
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return {
    harness: HARNESS,
    command: "dl codex",
    product: "Codex",
    sessionPrefix: "dl-codex",
    // ENG-1090: Codex reads DL_API_KEY once at start; a per-run proxy (proxy.ts createRunProxy) holds the harness key so a refused refresh re-mints without a restart.
    runProxy: true,
    missing: CODEX_INSTALL,
    binaries: { posix: ["codex"], win32: ["codex.cmd", "codex.exe", "codex"] },
    prepare: async ({ env, args, origin, key, binary, plan: planPromise, tryKey }) => {
      const [listed, plan] = await Promise.all([freeTierModels(call, origin, key), planPromise()]);
      // A try key serves DeepSeek alone (402 try_model_limited for any other model).
      const only = tryKey ? (deps.deepseekOnly ?? deepseekOnly)(listed) : listed;
      const models = tryKey && only.length === 0 ? FREE_TIER_MODELS : only;
      // A try key reads Free-like ("dl", "dl / DeepSeek V4.1 Flash 1214 (Free)"): no paid-plan copy.
      const effectivePlan = tryKey ? null : plan;
      const picked = choices(args);
      let catalog: { path: string; cleanup: () => Promise<void> } | undefined;
      if (!picked.provider) {
        try {
          const bundled = await (deps.bundled ?? ((command: string, environment: Env) => bundledCatalog(command, environment, deps.platform ?? platform())))(binary, env);
          const instructions = bundledInstructions(bundled);
          if (instructions) {
            const written = await (deps.writeCatalog ?? writeCatalogFile)(codexCatalog(models, instructions));
            const accepts = deps.accepts ?? ((command: string, environment: Env, path: string) => acceptsCatalog(command, environment, path, deps.platform ?? platform()));
            const accepted = await Promise.resolve()
              .then(() => accepts(binary, env, written.path))
              .then((ok) => ok === true)
              .catch(() => false);
            if (accepted) catalog = written;
            else await written.cleanup();
          }
        } catch {
          catalog = undefined;
        }
      }
      const noDaemon = !wantsOtherBackend(args) && (await Promise.resolve()
        .then(() => (deps.noDaemon ?? ((command: string, environment: Env) => supportsNoDaemon(command, environment, deps.platform ?? platform())))(binary, env))
        .then((ok) => ok === true)
        .catch(() => false));
      return { env: codexEnv(env, key), args: codexArgs(args, origin, models, effectivePlan, catalog?.path, noDaemon), removed: [], models: codexModelsLine(models, catalog !== undefined), cleanup: catalog?.cleanup };
    },
  };
}

export async function codexCommand(args: string[], io: LaunchIO, deps: CodexDeps = {}): Promise<number> {
  return launchHarness(codexLaunch(deps), args, io, deps);
}
