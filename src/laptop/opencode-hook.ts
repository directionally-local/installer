/**
 * `dl opencode hook install|remove`: an opt-in OpenCode 2 plugin that continues the same
 * conversation on dl when the user's own provider stops on a usage or rate limit (ENG-733).
 *
 * The signal: OpenCode 2's plugin API has `ctx.session.hook("retry", event)`, which runs after
 * OpenCode classifies a provider failure (the event carries `model`, `error {type, message,
 * status}` and `attempt`) and before any retry is scheduled. The plugin calls
 * `ctx.session.switchModel({ sessionID, model: { providerID: "dl", id } })` and sets
 * `event.decision = { retry: true, delay }`, so the same turn retries on dl's model (tested
 * against OpenCode 2.5.1, ENG-732). OpenCode 1 has no retry hook, so it gets nothing here.
 *
 * The plugin registers dl's provider itself with `ctx.provider.transform` (`dl`, the service's
 * OpenAI-compatible endpoint, the user's dl key read at OpenCode start), so nothing else in the
 * user's OpenCode config is edited. OpenCode auto-discovers it from the global plugins directory
 * (`$XDG_CONFIG_HOME/opencode/plugins/`, `~/.config/opencode/plugins/`): install writes one file
 * there (after asking), remove deletes it. No key is written into the file.
 */
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LaptopIO } from "./commands.js";
import { dlKeyPath, readDlKey } from "./dl-key.js";
import { palette } from "../ui.js";

/** The plugin's id and the file name in OpenCode's global plugins directory. */
export const PLUGIN_ID = "dl.limit-switch";
export const PLUGIN_FILE = "dl-limit-switch.ts";
/** First line of the file dl writes; remove only takes out a file that starts with it. */
export const MARKER = "// Written by dl (dl opencode hook install). Remove with: dl opencode hook remove";
/** The provider id the plugin registers: models are `dl/<id>`. */
export const PROVIDER_ID = "dl";
/** The model the conversation continues on: DeepSeek V4.1 Flash 1214 (opencode.ts DEFAULT_MODEL). */
export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const MODEL_NAME = "DeepSeek V4.1 Flash 1214";
/** The context limit dl gives OpenCode (opencode.ts OPENCODE_CONTEXT_LIMIT). */
export const CONTEXT_LIMIT = 262_144;
/**
 * OpenCode 2's retry-hook error types for limits (ENG-732); status 429 is also a limit
 * whatever its type. Anything else is left to OpenCode's own retry.
 */
export const LIMIT_ERROR_TYPES = [
  "provider.quota",
  "provider.free-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.go-limit",
] as const;
/** What the person is told install does; OpenCode itself shows its retry line when it switches. */
export const LIMIT_LINE = "OpenCode hit the provider's limit and continued on dl (DeepSeek V4.1 Flash 1214).";

type Env = Record<string, string | undefined>;

/** OpenCode's global plugins directory, where it looks for plugins on every run. */
export function opencodePluginsDir(env: Env = process.env, home: string = homedir()): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(configHome, "opencode", "plugins");
}

/** The plugin file install writes and remove deletes. */
export function opencodePluginPath(env: Env = process.env, home: string = homedir()): string {
  return join(opencodePluginsDir(env, home), PLUGIN_FILE);
}

/** Whether the file is the one dl wrote (its first line is MARKER); any read error is false. */
export function opencodePluginIsOurs(file: string = opencodePluginPath()): boolean {
  try {
    return readFileSync(file, "utf8").startsWith(MARKER);
  } catch {
    return false;
  }
}

/**
 * The plugin's source: plain TypeScript for OpenCode's loader, no key inside. It reads dl's key
 * file when OpenCode starts (`${XDG_CONFIG_HOME:-~/.config}/directionallylocal/dl-key.json`); with
 * no key there, it does nothing.
 */
export function opencodeLimitPlugin(): string {
  const types = JSON.stringify(LIMIT_ERROR_TYPES);
  return `${MARKER}
import { Plugin, Provider, Model } from "@opencode/plugin"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const PROVIDER_ID = ${JSON.stringify(PROVIDER_ID)}
const MODEL_ID = ${JSON.stringify(DEFAULT_MODEL)}

function readDlKey() {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config")
  try {
    const saved = JSON.parse(readFileSync(join(configHome, "directionallylocal", "dl-key.json"), "utf8"))
    if (typeof saved?.key === "string" && saved.key && typeof saved?.baseUrl === "string" && saved.baseUrl) {
      return { key: saved.key, baseUrl: saved.baseUrl.replace(/\\/+$/, "") }
    }
  } catch {}
  return undefined
}

export default Plugin.define({
  id: ${JSON.stringify(PLUGIN_ID)},
  async setup(ctx) {
    const saved = readDlKey()
    if (!saved) return
    const providerID = Provider.ID.make(PROVIDER_ID)
    const model = { ...Model.Info.default(providerID, Model.ID.make(MODEL_ID)), name: ${JSON.stringify(MODEL_NAME)}, limit: { context: ${CONTEXT_LIMIT}, output: 65536 } }
    await ctx.provider.transform((editor) => {
      if (editor.get(providerID)) return
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: PROVIDER_ID,
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: saved.baseUrl + "/v1", apiKey: saved.key },
        },
        models: [model],
      })
    })
    await ctx.session.hook("retry", async (event) => {
      if (event.model.providerID === PROVIDER_ID) return
      const limit = event.error.status === 429 || ${types}.includes(event.error.type)
      if (!limit) return
      await ctx.session.switchModel({ sessionID: event.sessionID, model: { providerID: PROVIDER_ID, id: MODEL_ID } })
      event.decision = { retry: true, delay: 300 }
    })
  },
})
`;
}

function display(file: string, home: string = homedir()): string {
  return home && file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

function indent(text: string): string {
  return text.split("\n").map((line) => `    ${line}`).join("\n");
}

export interface OpencodeHookDeps {
  io: LaptopIO;
  /** The plugin file; opencodePluginPath() unless replaced. */
  file?: string;
  /** The dl key file read to check the person is signed in; dlKeyPath() unless replaced. */
  keyFile?: string;
  /** Asks a yes/no question; resolves true for yes. Absent: there's no terminal to ask on. */
  confirm?: (question: string) => Promise<boolean>;
}

/** Whether the file is the one dl wrote (its first line is MARKER). */
async function isOurs(file: string): Promise<"ours" | "other" | "missing"> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  return text.startsWith(MARKER) ? "ours" : "other";
}

/** `dl opencode hook install`. */
export async function installOpencodeHook(deps: OpencodeHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const home = homedir();
  const file = deps.file ?? opencodePluginPath();
  const shown = display(file, home);
  const state = await isOurs(file).catch(() => "other" as const);
  if (state === "ours") {
    io.out(`  ${c.green("✓")} The plugin is already at ${shown}. Remove it with ${c.bold("dl opencode hook remove")}\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} exists and wasn't written by dl. Nothing was changed.\n`);
    return 1;
  }
  const key = await readDlKey(undefined, deps.keyFile ?? dlKeyPath()).catch(() => undefined);
  if (!key) {
    io.err(`  ${c.red("✗")} dl has no key saved on this computer yet. Sign in first (${c.bold("dl login")}), then run this again. Nothing was changed.\n`);
    return 1;
  }
  io.out(
    `  When OpenCode 2's own provider stops on a usage or rate limit, the same conversation continues on dl (${MODEL_NAME}), with the same turn retried. OpenCode 2 only.\n\n` +
      `  It writes this to ${shown} (OpenCode loads it on every run; nothing else is changed):\n\n${indent(`${MARKER}\n… a plugin that reads your dl key and registers the dl provider`)}\n\n`,
  );
  if (!deps.confirm) {
    io.err(`  ${c.red("✗")} dl asks before adding a plugin to OpenCode; run this in a terminal. Nothing was changed.\n`);
    return 1;
  }
  if (!(await deps.confirm(`  Add it? [Y/n] `))) {
    io.out("  Not added; nothing was changed.\n");
    return 0;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, opencodeLimitPlugin(), { mode: 0o600 });
  io.out(
    `  ${c.green("✓")} Added ${shown}: OpenCode 2 continues on dl when your provider hits its limit\n` +
      `    Remove it with ${c.bold("dl opencode hook remove")}\n`,
  );
  return 0;
}

/** `dl opencode hook remove`. */
export async function removeOpencodeHook(deps: OpencodeHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const home = homedir();
  const file = deps.file ?? opencodePluginPath();
  const shown = display(file, home);
  const state = await isOurs(file).catch(() => "other" as const);
  if (state === "missing") {
    io.out(`  ${c.green("✓")} dl's OpenCode plugin isn't in ${shown}; nothing to remove.\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} wasn't written by dl; it was left alone.\n`);
    return 1;
  }
  await rm(file, { force: true });
  io.out(`  ${c.green("✓")} Removed dl's OpenCode plugin (${shown})\n`);
  return 0;
}

/** dl's plugin taken out without a word (`dl uninstall`); true when it was there. */
export async function removeOpencodePluginQuietly(file: string = opencodePluginPath()): Promise<boolean> {
  if ((await isOurs(file).catch(() => "other" as const)) !== "ours") return false;
  await rm(file, { force: true });
  return true;
}

const USAGE = `  Usage: dl opencode hook install   add an OpenCode 2 plugin: when your provider hits its limit, continue in dl
         dl opencode hook remove    take it out again
`;

/** `dl opencode hook …`. */
export async function opencodeHookCommand(args: string[], deps: OpencodeHookDeps): Promise<number> {
  const [action] = args;
  if (action === "install") return installOpencodeHook(deps);
  if (action === "remove") return removeOpencodeHook(deps);
  deps.io.err(USAGE);
  return 2;
}
