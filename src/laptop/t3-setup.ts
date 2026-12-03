import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { browserSignIn, readDlKey, type DlKey, type SignInIO } from "./dl-key.js";
import { t3SettingsPath } from "./t3.js";

/**
 * `dl t3 setup`: writes a dl.new provider instance into T3 Code's settings
 * (~/.t3/userdata/settings.json) so a T3 Code user gets dl with nothing pasted.
 *
 * T3 Code reads its provider instances from that file. The entry dl writes is T3 Code's own
 * Claude agent driver (`claudeAgent`) pointed at dl's Anthropic-style endpoint, with the
 * person's long-lived dl key as ANTHROPIC_AUTH_TOKEN. Every other key and every other provider
 * instance is kept. The file is written atomically (a 0600 temp file renamed over it), and the
 * first change to an existing file keeps one backup (`settings.json.bak`).
 *
 * T3 Code's server rewrites this file while it runs, so dl refuses to write while it is up
 * (server-runtime.json names the server's pid). A file that isn't a JSON object is never
 * rewritten. The key is never printed.
 */

type Env = Record<string, string | undefined>;

/** T3 Code's provider instance id for dl.new. */
export const DL_NEW_INSTANCE = "dl-new";
export const DL_NEW_DISPLAY_NAME = "dl.new";
export const DL_NEW_BASE_URL = "https://api.dl.new/anthropic";

export const T3_SETUP_USAGE = `  Usage: dl t3 setup

  Puts dl.new into T3 Code's settings (~/.t3/userdata/settings.json): one provider instance
  ("dl-new") that T3 Code's desktop, web and phone apps use with your dl plan, so nothing is
  pasted. Quit T3 Code first (its server keeps the file in memory); rerunning it changes nothing,
  and the first change keeps a backup (settings.json.bak).
`;

export interface T3SetupIO {
  out: (text: string) => void;
  err: (text: string) => void;
  color?: boolean;
}

export interface T3SetupDeps {
  /** The environment HOME comes from; process.env unless replaced. */
  env?: Env;
  /** T3 Code's settings file; ~/.t3/userdata/settings.json under HOME unless replaced. */
  t3Settings?: string;
  /** The key saved by dl's own sign-in; readDlKey(env) unless replaced. */
  readDlKey?: () => Promise<DlKey | undefined>;
  /** The browser sign-in, when there's a terminal and no saved key; browserSignIn unless replaced. */
  signIn?: (io: SignInIO) => Promise<DlKey | undefined>;
  /** Whether there's a terminal to sign in on; stdin and stderr being TTYs unless replaced. */
  terminal?: boolean;
  /** Whether a pid is alive; process.kill(pid, 0) unless replaced. */
  pidAlive?: (pid: number) => boolean;
}

/** The provider instance dl writes: T3 Code's Claude agent on dl's Anthropic endpoint. */
export function dlNewInstance(key: string): Record<string, unknown> {
  return {
    driver: "claudeAgent",
    displayName: DL_NEW_DISPLAY_NAME,
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: DL_NEW_BASE_URL, sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: key, sensitive: true },
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
    ],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether an instance already carries a non-empty ANTHROPIC_AUTH_TOKEN. */
function hasAuthToken(instance: Record<string, unknown>): boolean {
  const environment = instance.environment;
  if (!Array.isArray(environment)) return false;
  return environment.some(
    (entry) => isObject(entry) && entry.name === "ANTHROPIC_AUTH_TOKEN" && typeof entry.value === "string" && entry.value.trim() !== "",
  );
}

/** Whether a pid is alive: process.kill(pid, 0) succeeds, or fails with EPERM (someone else's). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether T3 Code's server is running: server-runtime.json names a live pid. */
async function t3Running(stateDir: string, alive: (pid: number) => boolean): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(stateDir, "server-runtime.json"), "utf8"));
    if (!isObject(parsed)) return false;
    const pid = parsed.pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && alive(pid);
  } catch {
    return false;
  }
}

/** Writes settings atomically, keeping one backup of an existing file; an error message or undefined. */
async function writeSettings(path: string, settings: Record<string, unknown>, options: { backup?: boolean } = {}): Promise<string | undefined> {
  try {
    await mkdir(dirname(path), { recursive: true });
    if (options.backup) {
      await copyFile(path, `${path}.bak`, fsConstants.COPYFILE_EXCL /* only the first time */).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
    }
    const temp = `${path}.dl-${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
    return undefined;
  } catch (error) {
    return `couldn't write ${path}: ${(error as Error).message}`;
  }
}

/**
 * `dl t3 setup`: writes dl.new into T3 Code's settings. Refuses while T3 Code runs, and never
 * rewrites a file it can't read as a JSON object. Uses the key dl's sign-in saved, or signs in
 * at a terminal; with neither, says to run `dl` once. Returns 0 when the entry is there (written
 * now or already), 1 when it couldn't be.
 */
export async function t3SetupCommand(args: string[], io: T3SetupIO, deps: T3SetupDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    io.out(T3_SETUP_USAGE);
    return 0;
  }
  if (args.length > 0) {
    io.err(T3_SETUP_USAGE);
    return 2;
  }
  const env = deps.env ?? process.env;
  const path = deps.t3Settings ?? t3SettingsPath(env);
  const alive = deps.pidAlive ?? pidAlive;
  if (await t3Running(dirname(path), alive)) {
    io.err(`  T3 Code is running, and its server would overwrite ${path}. Quit T3 Code (or stop its server) and run dl t3 setup again.\n`);
    return 1;
  }

  let text: string | undefined;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      io.err(`  couldn't read ${path}: ${(error as Error).message}\n`);
      return 1;
    }
  }
  let settings: Record<string, unknown> = {};
  if (text !== undefined && text.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      io.err(`  ${path} isn't valid JSON, so dl left it alone.\n`);
      return 1;
    }
    if (!isObject(parsed)) {
      io.err(`  ${path} isn't a JSON object, so dl left it alone.\n`);
      return 1;
    }
    settings = parsed;
  }

  const instances = settings.providerInstances;
  if (instances !== undefined && !isObject(instances)) {
    io.err(`  providerInstances in ${path} isn't an object, so dl left it alone.\n`);
    return 1;
  }
  const current = instances?.[DL_NEW_INSTANCE];
  if (current !== undefined && !isObject(current)) {
    io.err(`  providerInstances.${DL_NEW_INSTANCE} in ${path} isn't an object, so dl left it alone.\n`);
    return 1;
  }
  if (current !== undefined && hasAuthToken(current)) {
    io.out(`  dl.new is already set up in T3 Code's settings (${path}). Open T3 Code and pick dl.new.\n`);
    return 0;
  }

  let key = await (deps.readDlKey ?? (() => readDlKey(env)))();
  if (!key) {
    const terminal = deps.terminal ?? (process.stdin.isTTY === true && process.stderr.isTTY === true);
    if (!terminal) {
      io.err("  dl needs a dl key to write into T3 Code's settings. Run dl once to sign in, then run dl t3 setup again.\n");
      return 1;
    }
    key = await (deps.signIn ?? ((signInIO) => browserSignIn(signInIO, { env })))({
      out: io.out,
      err: io.err,
      ...(io.color === undefined ? {} : { color: io.color }),
    });
    if (!key) return 1;
  }

  const next: Record<string, unknown> = {
    ...settings,
    providerInstances: { ...instances, [DL_NEW_INSTANCE]: dlNewInstance(key.key) },
  };
  const problem = await writeSettings(path, next, { backup: text !== undefined });
  if (problem) {
    io.err(`  ${problem}\n`);
    return 1;
  }
  io.out(`  dl.new was written into T3 Code's settings (${path}). Open T3 Code and pick dl.new; there's nothing to paste.\n`);
  return 0;
}
