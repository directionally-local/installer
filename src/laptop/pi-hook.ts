/**
 * `dl pi hook install|remove`: an opt-in Pi 1.10.0 extension that continues the same prompt
 * on dl when the user's own provider stops on a usage or rate limit (ENG-749).
 *
 * Pi loads every extension in `$PI_CODING_AGENT_DIR/extensions` (`~/.pi/agent/extensions`)
 * on each run. The extension registers dl's provider itself (reading the saved dl key at Pi
 * start) and, when a provider other than dl answers HTTP 402 or 429, switches the session to
 * DeepSeek V4.1 Flash 1214 on dl and retries the same turn. Install writes one file there after
 * asking; remove deletes it. No key is written into the file.
 */
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LaptopIO } from "./commands.js";
import { dlKeyPath, readDlKey } from "./dl-key.js";
import { palette } from "../ui.js";
import { cliVersion, harnessHeaders } from "./harness-launch.js";

/** The extension's file name in Pi's extensions directory. */
export const EXTENSION_FILE = "dl-limit-switch.ts";
/** First line of the file dl writes; remove only takes out a file that starts with it. */
export const MARKER = "// Written by dl (dl pi hook install). Remove with: dl pi hook remove";
/** The provider id the extension registers: models are `dl/<id>`. */
export const PROVIDER_ID = "dl";
/** The model the session continues on: DeepSeek V4.1 Flash 1214 (opencode.ts DEFAULT_MODEL). */
export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const MODEL_NAME = "DeepSeek V4.1 Flash 1214";
/** The context window the extension gives the dl model: 256K, so Pi compacts around 200K (like OpenCode, ENG-155). */
export const CONTEXT_LIMIT = 262_144;
export const MAX_TOKENS = 65_536;
/** HTTP statuses that mean the user's own provider hit a usage or rate limit. */
export const LIMIT_STATUSES = [402, 429] as const;
/** What the person is told install does; Pi shows its own line when it switches. */
export const LIMIT_LINE = "Pi hit the provider's limit and continued on dl (DeepSeek V4.1 Flash 1214).";

type Env = Record<string, string | undefined>;

/** Pi's extensions directory, where it looks for extensions on every run. */
export function piExtensionsDir(env: Env = process.env, home: string = homedir()): string {
  return join(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"), "extensions");
}

/** The extension file install writes and remove deletes. */
export function piExtensionPath(env: Env = process.env, home: string = homedir()): string {
  return join(piExtensionsDir(env, home), EXTENSION_FILE);
}

/** Whether the file is the one dl wrote (its first line is MARKER); any read error is false. */
export function piExtensionIsOurs(file: string = piExtensionPath()): boolean {
  try {
    return readFileSync(file, "utf8").startsWith(MARKER);
  } catch {
    return false;
  }
}

/**
 * The extension's source: plain TypeScript for Pi's loader, no key inside. It reads dl's key
 * file when Pi starts (`${XDG_CONFIG_HOME:-~/.config}/directionallylocal/dl-key.json`); with
 * no key there, it does nothing.
 */
export function piLimitExtension(): string {
  const statuses = JSON.stringify(LIMIT_STATUSES).replace(/,/g, ", ");
  return `${MARKER}
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const PROVIDER_ID = ${JSON.stringify(PROVIDER_ID)}
const MODEL_ID = ${JSON.stringify(DEFAULT_MODEL)}
const MODEL_NAME = ${JSON.stringify(MODEL_NAME)}
const LIMIT_STATUSES = ${statuses}
// The headers dl asks of every agent it launches, for the dl version that installed this hook.
const DL_HEADERS = ${JSON.stringify(harnessHeaders("pi", cliVersion()))}
const LIMIT_LINE = ${JSON.stringify(LIMIT_LINE)}
const COMPAT = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, supportsUsageInStreaming: true, maxTokensField: "max_tokens", sendSessionAffinityHeaders: true, sessionAffinityFormat: "openrouter", promptCacheKeyMode: "disabled" }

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

export default function (pi) {
  const saved = readDlKey()
  if (!saved) return
  pi.on("session_start", async (_event, ctx) => {
    try {
      if (ctx.modelRegistry.getProvider(PROVIDER_ID)) return
      pi.registerProvider(PROVIDER_ID, {
        name: PROVIDER_ID,
        baseUrl: saved.baseUrl + "/v1",
        apiKey: saved.key,
        api: "openai-completions",
        headers: DL_HEADERS,
        models: [{
          type: "chat",
          id: MODEL_ID,
          name: MODEL_NAME,
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: ${CONTEXT_LIMIT},
          maxTokens: ${MAX_TOKENS},
          compat: COMPAT,
        }],
      })
    } catch {}
  })
  pi.on("after_provider_response", async (event, ctx) => {
    try {
      if (ctx.model?.provider === PROVIDER_ID) return
      if (!LIMIT_STATUSES.includes(event.status)) return
      const model = ctx.modelRegistry.find(PROVIDER_ID, MODEL_ID)
      if (!model) return
      if (await pi.setModel(model)) ctx.ui.notify(LIMIT_LINE, "info")
    } catch {}
  })
}
`;
}

function display(file: string, home: string = homedir()): string {
  return home && file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

function indent(text: string): string {
  return text.split("\n").map((line) => `    ${line}`).join("\n");
}

export interface PiHookDeps {
  io: LaptopIO;
  /** The extension file; piExtensionPath() unless replaced. */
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

/** `dl pi hook install`. */
export async function installPiHook(deps: PiHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const home = homedir();
  const file = deps.file ?? piExtensionPath();
  const shown = display(file, home);
  const state = await isOurs(file).catch(() => "other" as const);
  if (state === "ours") {
    io.out(`  ${c.green("✓")} The extension is already at ${shown}. Remove it with ${c.bold("dl pi hook remove")}\n`);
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
    `  When Pi's own provider stops on a usage or rate limit, the same prompt continues on dl (${MODEL_NAME}), with the same turn retried.\n\n` +
      `  It writes this to ${shown} (Pi loads it on every run; nothing else is changed):\n\n${indent(`${MARKER}\n… an extension that reads your dl key and registers the dl provider`)}\n\n`,
  );
  if (!deps.confirm) {
    io.err(`  ${c.red("✗")} dl asks before adding an extension to Pi; run this in a terminal. Nothing was changed.\n`);
    return 1;
  }
  if (!(await deps.confirm(`  Add it? [Y/n] `))) {
    io.out("  Not added; nothing was changed.\n");
    return 0;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, piLimitExtension(), { mode: 0o600 });
  io.out(
    `  ${c.green("✓")} Added ${shown}: Pi continues on dl when your provider hits its limit\n` +
      `    Remove it with ${c.bold("dl pi hook remove")}\n`,
  );
  return 0;
}

/** `dl pi hook remove`. */
export async function removePiHook(deps: PiHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const home = homedir();
  const file = deps.file ?? piExtensionPath();
  const shown = display(file, home);
  const state = await isOurs(file).catch(() => "other" as const);
  if (state === "missing") {
    io.out(`  ${c.green("✓")} dl's Pi extension isn't in ${shown}; nothing to remove.\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} wasn't written by dl; it was left alone.\n`);
    return 1;
  }
  await rm(file, { force: true });
  io.out(`  ${c.green("✓")} Removed dl's Pi extension (${shown})\n`);
  return 0;
}

/** dl's extension taken out without a word (`dl uninstall`); true when it was there. */
export async function removePiExtensionQuietly(file: string = piExtensionPath()): Promise<boolean> {
  if ((await isOurs(file).catch(() => "other" as const)) !== "ours") return false;
  await rm(file, { force: true });
  return true;
}

const USAGE = `  Usage: dl pi hook install   add a Pi extension: when your provider hits its limit, continue in dl
         dl pi hook remove    take it out again
`;

/** `dl pi hook …`. */
export async function piHookCommand(args: string[], deps: PiHookDeps): Promise<number> {
  const [action] = args;
  if (action === "install") return installPiHook(deps);
  if (action === "remove") return removePiHook(deps);
  deps.io.err(USAGE);
  return 2;
}
