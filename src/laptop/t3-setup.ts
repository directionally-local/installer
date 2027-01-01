import { execFile } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CLAUDE_CONTEXT_WINDOW, CLAUDE_MODEL, SAME_AS_OPUS_PREFIX } from "./claude.js";
import { claudeCustomHeaders } from "./harness-launch.js";
import { launchDlKey, type LaunchAuthDeps } from "./launch-auth.js";
import { browserSignIn, dlKeyPath, readDlKey, type DlKey, type SignInIO } from "./dl-key.js";
import { FREE_TIER_MODELS, freeTierModels } from "./opencode.js";
import { canonicalModelId, claudePlanRoles, planModelLabel, planModelName, planOrder } from "./plan-models.js";
import { deepseekOnly } from "./try-key.js";

/**
 * `dl t3` / `dl t3 setup` / `dl t3 remove`: a "dl claude" provider in T3 Code with nothing pasted.
 *
 * T3 Code reads its provider instances from ~/.t3/userdata/settings.json ($T3CODE_HOME/userdata
 * when set). dl writes one instance, "dl-claude": T3 Code's own Claude agent driver
 * (`claudeAgent`) pointed at dl's Anthropic-style endpoint with the person's dl key as
 * ANTHROPIC_AUTH_TOKEN, listing dl's models (DeepSeek V4.1 Flash 1214 first, then Kimi K3.1, Hy4.1
 * Flash and GLM 5.3 Flash when the plan's GET /v1/models lists them) and hiding T3 Code's bundled
 * Claude models under it. New threads start on it: defaultModelSelection is set to dl claude ·
 * DeepSeek. What that replaced
 * (defaultModelSelection, providerModelPreferences) is kept in t3-setup.json next to dl's key,
 * mode 600, so `dl t3 remove` puts it back exactly.
 *
 * T3 Code's server keeps the file in memory and writes it back, so it must not run while dl
 * writes. The macOS desktop app is quit (osascript), the file written once it has exited, and
 * the app opened again. A `t3` server (Linux, or the CLI anywhere) isn't restarted by dl: it
 * prints the command and changes nothing. A file that isn't a JSON object is never rewritten;
 * the first change keeps one backup (settings.json.bak); writes are a 0600 temp file renamed
 * over it; every other key is kept. The key is never printed.
 */

type Env = Record<string, string | undefined>;

/** T3 Code's provider instance id for dl claude. */
export const DL_CLAUDE_INSTANCE = "dl-claude";
export const DL_CLAUDE_DISPLAY_NAME = "dl claude";
export const DL_CLAUDE_ACCENT = "#E2591B";
/** The instance v1 of dl t3 setup wrote; replaced by dl-claude. */
export const V1_INSTANCE = "dl-new";
const V1_DISPLAY_NAME = "dl.new";
/** The desktop app's name (macOS). */
export const T3_APP = "T3 Code";

/**
 * T3 Code lists its bundled Claude catalog under every Claude-type provider; these are hidden
 * under dl claude so its picker shows dl's models only (T3 Code's model-manifest.json, 3 Dec 2026).
 */
export const T3_BUNDLED_CLAUDE_SLUGS = [
  "claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5",
  "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5",
  "claude-sonnet-5", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-haiku-4-5",
] as const;

export const RESTART_NOTICE = "T3 Code needs to restart to load dl claude. Restarting in 3s… (Ctrl-C to cancel)";
export const DONE_LINE = `Done. Open T3 Code: new threads start on dl claude · ${planModelName({ id: CLAUDE_MODEL })}.`;
const RESTART_DELAY_MS = 3_000;
const QUIT_TIMEOUT_MS = 15_000;
const QUIT_POLL_MS = 500;
/** How long looking for T3 Code may take before dl says it can't tell. */
const DETECT_TIMEOUT_MS = 20_000;

export const T3_SETUP_USAGE = `  Usage: dl t3 setup | dl t3 remove

  dl t3 setup adds "dl claude" to T3 Code (~/.t3/userdata/settings.json): T3 Code's Claude agent on
  your dl plan, with DeepSeek V4.1 Flash 1214 (and Kimi K3.1, Hy4.1 Flash and GLM 5.3 Flash when your plan
  lists them), and makes it the model new threads start on. Signs in first if needed; nothing is pasted. If the T3 Code app is open it is
  restarted (macOS); a running t3 server is left alone and the command to restart it is shown.
  Rerunning it changes nothing. The first change keeps a backup (settings.json.bak).

  dl t3 remove takes dl claude out again and puts back the default model it replaced. A model picked
  inside T3 Code that dl doesn't serve won't work while it runs on dl; dl t3 remove undoes what
  setup wrote.
`;

export interface T3SetupIO {
  out: (text: string) => void;
  err: (text: string) => void;
  color?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
}

export interface T3SetupDeps {
  /** The environment HOME, T3CODE_HOME and XDG_CONFIG_HOME come from; process.env unless replaced. */
  env?: Env;
  /** T3 Code's settings file; t3SetupSettingsPath(env) unless replaced. */
  t3Settings?: string;
  /** Where what dl replaced is kept; t3SetupStatePath(env) unless replaced. */
  statePath?: string;
  /** The key saved by dl's own sign-in; readDlKey(env) unless replaced. */
  readDlKey?: () => Promise<DlKey | undefined>;
  /** The browser sign-in, when there's a terminal and no saved key; browserSignIn unless replaced. */
  signIn?: (io: SignInIO) => Promise<DlKey | undefined>;
  /** Whether there's a terminal to sign in on; stdin and stderr being TTYs unless replaced. */
  terminal?: boolean;
  fetch?: LaunchAuthDeps["fetch"];
  /** The models the key may use (GET /v1/models); freeTierModels unless replaced. */
  models?: (key: DlKey) => Promise<readonly { id: string }[]>;
  /** The DeepSeek-only filter for a try key; try-key.ts deepseekOnly unless replaced (tests). */
  deepseekOnly?: typeof deepseekOnly;
  /** Whether a pid is alive; process.kill(pid, 0) unless replaced. */
  pidAlive?: (pid: number) => boolean;
  /** process.platform unless replaced. */
  platform?: NodeJS.Platform;
  /** Runs a program (pgrep, osascript, open) without a shell; execFile unless replaced. */
  run?: (command: string, args: string[]) => Promise<RunResult>;
  sleep?: (ms: number) => Promise<void>;
  /** How long looking for T3 Code may take before dl says it can't tell; 20 s unless replaced. */
  detectTimeoutMs?: number;
  /** A pid's command line, for the restart command; /proc/PID/cmdline unless replaced. */
  commandLine?: (pid: number) => Promise<string | undefined>;
  /** Where to look for the app bundle; /Applications and ~/Applications unless replaced. */
  appFolders?: readonly string[];
  /** Copies a file (the first-change backup); copyFile unless replaced. */
  copyFile?: typeof copyFile;
  /** Renames a file (the state file's pending write); node:fs/promises rename unless replaced. */
  rename?: typeof rename;
}

/** T3 Code's settings file: $T3CODE_HOME/userdata/settings.json, else ~/.t3/userdata/settings.json. */
export function t3SetupSettingsPath(env: Env): string {
  const base = env.T3CODE_HOME?.trim() || join(env.HOME || homedir(), ".t3");
  return join(base, "userdata", "settings.json");
}

/** What dl t3 setup replaced, next to dl's key: ~/.config/directionallylocal/t3-setup.json. */
export function t3SetupStatePath(env: Env): string {
  return join(dirname(dlKeyPath(env)), "t3-setup.json");
}

/** The provider instance dl writes: T3 Code's Claude agent on dl's Anthropic endpoint. */
export function dlClaudeInstance(input: { key: string; origin: string; models: readonly { id: string }[]; plan?: string | null; version?: string }): Record<string, unknown> {
  const env = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
  const plan = input.plan ?? null;
  const roles = claudePlanRoles(input.models);
  // Free is a key whose rows are all DeepSeek (as claudeEnv treats it): one model, so the Opus
  // row carries the name and the other rows say they are the same. A paid key, whose model list
  // includes Kimi/Hy4/GLM, names each row for its model even when the saved plan is stale.
  const allDeepSeek = roles.opus === CLAUDE_MODEL && roles.sonnet === CLAUDE_MODEL && roles.haiku === CLAUDE_MODEL && roles.fable === CLAUDE_MODEL;
  const free = allDeepSeek && (!plan || plan.toLowerCase() === "free");
  // The same labels `dl claude` shows its model rows (claudeEnv): T3 Code's picker reads them
  // from here, so a Plus key shows "dl / Kimi K3.1 (Plus)" and "dl / DeepSeek … (Plus)", and a
  // Free key names the Opus row and marks the other three as the same model.
  const deepseek = planModelLabel({ id: CLAUDE_MODEL }, plan);
  const rowName = (role: keyof typeof roles) =>
    free ? (role === "opus" ? deepseek : `${SAME_AS_OPUS_PREFIX}${deepseek}`) : planModelLabel({ id: roles[role] }, plan);
  return {
    driver: "claudeAgent",
    displayName: DL_CLAUDE_DISPLAY_NAME,
    accentColor: DL_CLAUDE_ACCENT,
    enabled: true,
    config: {
      customModels: planOrder(input.models).map((model) => ({ slug: canonicalModelId(model.id), name: planModelName(model), capabilities: {} })),
    },
    environment: [
      env("ANTHROPIC_BASE_URL", `${input.origin}/anthropic`),
      env("ANTHROPIC_AUTH_TOKEN", input.key, true),
      env("ANTHROPIC_API_KEY", ""),
      env("ANTHROPIC_MODEL", CLAUDE_MODEL),
      env("ANTHROPIC_DEFAULT_OPUS_MODEL", roles.opus),
      env("ANTHROPIC_DEFAULT_OPUS_MODEL_NAME", rowName("opus")),
      env("ANTHROPIC_DEFAULT_SONNET_MODEL", roles.sonnet),
      env("ANTHROPIC_DEFAULT_SONNET_MODEL_NAME", rowName("sonnet")),
      env("ANTHROPIC_DEFAULT_HAIKU_MODEL", roles.haiku),
      env("ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME", rowName("haiku")),
      env("ANTHROPIC_DEFAULT_FABLE_MODEL", roles.fable),
      env("ANTHROPIC_DEFAULT_FABLE_MODEL_NAME", rowName("fable")),
      env("ANTHROPIC_SMALL_FAST_MODEL", CLAUDE_MODEL),
      env("CLAUDE_CODE_MAX_CONTEXT_TOKENS", String(CLAUDE_CONTEXT_WINDOW)),
      // Who is calling and which dl set this instance up: the T3 Code Claude driver sends these
      // on every request (ANTHROPIC_CUSTOM_HEADERS, one `Name: value` a line).
      env("ANTHROPIC_CUSTOM_HEADERS", claudeCustomHeaders(input.version)),
    ],
  };
}

/** dl claude's providerModelPreferences entry: T3 Code's Claude models hidden, dl's in order. */
export function dlClaudePreferences(models: readonly { id: string }[]): Record<string, unknown> {
  return { hiddenModels: [...T3_BUNDLED_CLAUDE_SLUGS], modelOrder: planOrder(models).map((model) => canonicalModelId(model.id)) };
}

export const DL_CLAUDE_DEFAULT_SELECTION = { instanceId: DL_CLAUDE_INSTANCE, model: CLAUDE_MODEL };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `actual` has everything `wanted` has (T3 Code may add its own fields when it rewrites). */
function covers(actual: unknown, wanted: unknown): boolean {
  if (Array.isArray(wanted)) {
    return Array.isArray(actual) && actual.length === wanted.length && wanted.every((item, i) => covers(actual[i], item));
  }
  if (isObject(wanted)) return isObject(actual) && Object.entries(wanted).every(([key, value]) => covers(actual[key], value));
  return actual === wanted;
}

/** A setting's value before dl changed it; `present: false` when the key wasn't there. */
interface Saved {
  present: boolean;
  value?: unknown;
}

/** t3-setup.json: what dl t3 setup replaced. */
export interface T3SetupState {
  version: 1;
  settings: string;
  providerInstances: Saved;
  providerModelPreferences: Saved;
  defaultModelSelection: Saved;
  /** Whether dl t3 setup created settings.json.bak on its first change (a .bak already there is the person's). */
  backupCreated?: boolean;
}

const saved = (settings: Record<string, unknown>, key: string): Saved =>
  Object.hasOwn(settings, key) ? { present: true, value: settings[key] } : { present: false };

/** Whether `instance` is dl claude's own provider instance (not just any instance with its id). */
export function isDlClaudeInstance(instance: unknown): boolean {
  return isObject(instance) && instance.driver === "claudeAgent" && instance.displayName === DL_CLAUDE_DISPLAY_NAME;
}

/** Whether `instance` is the one v1 of dl t3 setup wrote (dl-new). */
export function isV1Instance(instance: unknown): boolean {
  return isObject(instance) && instance.driver === "claudeAgent" && instance.displayName === V1_DISPLAY_NAME;
}

/**
 * The settings with dl claude in, and what it replaced (only when it wasn't there yet: a refresh
 * keeps the first record). `changed` is false when everything is already as dl writes it.
 */
export function applySetup(
  settings: Record<string, unknown>,
  input: { instance: Record<string, unknown>; preferences: Record<string, unknown>; path: string; previous?: T3SetupState },
): { next: Record<string, unknown>; changed: boolean; fresh: boolean; state?: T3SetupState } {
  const instances = isObject(settings.providerInstances) ? settings.providerInstances : {};
  const current = instances[DL_CLAUDE_INSTANCE];
  const prefs = settings.providerModelPreferences;
  const currentPrefs = isObject(prefs) ? prefs[DL_CLAUDE_INSTANCE] : undefined;
  const v1 = isV1Instance(instances[V1_INSTANCE]);
  const fresh = current === undefined;
  if (!fresh && !v1 && covers(current, input.instance) && covers(currentPrefs, input.preferences)) {
    return { next: settings, changed: false, fresh: false };
  }

  const nextInstances: Record<string, unknown> = { ...instances };
  if (v1) delete nextInstances[V1_INSTANCE];
  const base = isObject(current) ? current : {};
  const baseConfig = isObject(base.config) ? base.config : {};
  nextInstances[DL_CLAUDE_INSTANCE] = { ...base, ...input.instance, config: { ...baseConfig, ...(input.instance.config as Record<string, unknown>) } };
  const next: Record<string, unknown> = {
    ...settings,
    providerInstances: nextInstances,
    providerModelPreferences: { ...(isObject(prefs) ? prefs : {}), [DL_CLAUDE_INSTANCE]: input.preferences },
  };
  if (!fresh) return { next, changed: true, fresh: false };

  next.defaultModelSelection = { ...DL_CLAUDE_DEFAULT_SELECTION };
  // A default that's already dl claude's (left from an earlier setup) isn't what it replaced.
  const ours = isObject(settings.defaultModelSelection) && settings.defaultModelSelection.instanceId === DL_CLAUDE_INSTANCE;
  const state: T3SetupState = {
    version: 1,
    settings: input.path,
    providerInstances: { present: Object.hasOwn(settings, "providerInstances") },
    providerModelPreferences: saved(settings, "providerModelPreferences"),
    defaultModelSelection: ours && input.previous ? input.previous.defaultModelSelection : ours ? { present: false } : saved(settings, "defaultModelSelection"),
  };
  return { next, changed: true, fresh: true, state };
}

/**
 * The settings without dl claude, with what setup replaced put back: defaultModelSelection only
 * while it is still dl claude's, providerModelPreferences as it was apart from the person's own
 * changes since. `changed` is false when there's nothing of dl's in them.
 */
export function applyRemove(settings: Record<string, unknown>, state?: T3SetupState): { next: Record<string, unknown>; changed: boolean } {
  const next: Record<string, unknown> = { ...settings };
  let changed = false;

  const instances = isObject(settings.providerInstances) ? settings.providerInstances : undefined;
  // Only dl's own shape counts: a person's instance that happens to use the id stays.
  const hasCurrent = isDlClaudeInstance(instances?.[DL_CLAUDE_INSTANCE]);
  const hasV1 = isV1Instance(instances?.[V1_INSTANCE]);

  if (instances && (hasCurrent || hasV1)) {
    const rest = { ...instances };
    if (hasCurrent) delete rest[DL_CLAUDE_INSTANCE];
    if (hasV1) delete rest[V1_INSTANCE];
    if (Object.keys(rest).length === 0 && !state?.providerInstances.present) delete next.providerInstances;
    else next.providerInstances = rest;
    changed = true;
  }

  const prefs = settings.providerModelPreferences;
  if (isObject(prefs)) {
    const rest = { ...prefs };
    let prefsChanged = false;
    if (Object.hasOwn(prefs, DL_CLAUDE_INSTANCE)) {
      delete rest[DL_CLAUDE_INSTANCE];
      const before = state?.providerModelPreferences;
      const beforeOurs = before?.present && isObject(before.value) ? before.value[DL_CLAUDE_INSTANCE] : undefined;
      if (beforeOurs !== undefined) rest[DL_CLAUDE_INSTANCE] = beforeOurs;
      prefsChanged = true;
    }
    if (hasV1 && Object.hasOwn(prefs, V1_INSTANCE)) {
      delete rest[V1_INSTANCE];
      prefsChanged = true;
    }
    if (prefsChanged) {
      const before = state?.providerModelPreferences;
      if (Object.keys(rest).length > 0) next.providerModelPreferences = rest;
      else if (before?.present && before.value === null) next.providerModelPreferences = null;
      else if (before?.present) next.providerModelPreferences = rest;
      else delete next.providerModelPreferences;
      changed = true;
    }
  }

  const selection = settings.defaultModelSelection;
  if (isObject(selection) && (selection.instanceId === DL_CLAUDE_INSTANCE || (hasV1 && selection.instanceId === V1_INSTANCE))) {
    const before = state?.defaultModelSelection;
    if (before?.present) next.defaultModelSelection = before.value;
    else delete next.defaultModelSelection;
    changed = true;
  }
  return { next, changed };
}

/** `work`, or "timeout" once `ms` has passed. The timer counts, so a hung lookup ends at the cap. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => done("timeout"), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        fail(error);
      },
    );
  });
}

/** Reads T3 Code's settings: {} when there's no file, a message when it isn't a JSON object. */
async function readSettings(path: string): Promise<{ settings: Record<string, unknown>; exists: boolean } | { problem: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { settings: {}, exists: false };
    return { problem: `couldn't read ${path}: ${(error as Error).message}` };
  }
  if (text.trim() === "") return { settings: {}, exists: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problem: `${path} isn't valid JSON, so dl left it alone.` };
  }
  if (!isObject(parsed)) return { problem: `${path} isn't a JSON object, so dl left it alone.` };
  if (parsed.providerInstances !== undefined && !isObject(parsed.providerInstances)) {
    return { problem: `providerInstances in ${path} isn't an object, so dl left it alone.` };
  }
  const current = isObject(parsed.providerInstances) ? parsed.providerInstances[DL_CLAUDE_INSTANCE] : undefined;
  if (current !== undefined && !isDlClaudeInstance(current)) {
    return { problem: `providerInstances.${DL_CLAUDE_INSTANCE} in ${path} isn't dl's, so dl left it alone.` };
  }
  return { settings: parsed, exists: true };
}

/** Writes a file atomically, mode 600: a temp file renamed over it. */
async function writeAtomic(path: string, text: string, dirMode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
  const temp = `${path}.dl-${process.pid}.tmp`;
  await writeFile(temp, text, { mode: 0o600 });
  await rename(temp, path);
}

/** Copies `path` to `<path>.bak` once (COPYFILE_EXCL); `created` is true only when this call made it. */
async function backupOnce(path: string, copy: typeof copyFile): Promise<{ created: boolean } | { problem: string }> {
  try {
    await copy(path, `${path}.bak`, fsConstants.COPYFILE_EXCL);
    return { created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { created: false };
    return { problem: `couldn't back up ${path}: ${(error as Error).message}` };
  }
}

/** Writes settings atomically, keeping one backup of an existing file; an error message or undefined. */
async function writeSettings(path: string, settings: Record<string, unknown>, backup: boolean): Promise<string | undefined> {
  try {
    if (backup) {
      await copyFile(path, `${path}.bak`, fsConstants.COPYFILE_EXCL /* only the first time */).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
    }
    await writeAtomic(path, `${JSON.stringify(settings, null, 2)}\n`);
    return undefined;
  } catch (error) {
    return `couldn't write ${path}: ${(error as Error).message}`;
  }
}

function parseState(text: string): T3SetupState | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (!isObject(value) || value.version !== 1) return undefined;
    const ok = (s: unknown) => isObject(s) && typeof s.present === "boolean";
    if (!ok(value.providerInstances) || !ok(value.providerModelPreferences) || !ok(value.defaultModelSelection)) return undefined;
    return value as unknown as T3SetupState;
  } catch {
    return undefined;
  }
}

async function readState(path: string): Promise<T3SetupState | undefined> {
  try {
    return parseState(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The state file, and whether it exists at all (a malformed one is `exists: true, state: undefined`). */
async function readStateFile(path: string): Promise<{ exists: boolean; state?: T3SetupState }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { exists: false };
  }
  return { exists: true, state: parseState(text) };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function run(command: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000 }, (error, stdout) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? "") });
    });
  });
}

async function procCommandLine(pid: number): Promise<string | undefined> {
  try {
    const parts = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
    if (parts.length === 0) return undefined;
    return parts.map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
  } catch {
    return undefined;
  }
}

/** macOS has no /proc: the command line from `ps`. */
function psCommandLine(runner: (command: string, args: string[]) => Promise<RunResult>): (pid: number) => Promise<string | undefined> {
  return async (pid) => {
    const result = await runner("ps", ["-o", "command=", "-p", String(pid)]);
    const line = result.stdout.trim();
    return result.code === 0 && line !== "" ? line : undefined;
  };
}

interface Resolved {
  env: Env;
  path: string;
  statePath: string;
  platform: NodeJS.Platform;
  alive: (pid: number) => boolean;
  run: (command: string, args: string[]) => Promise<RunResult>;
  sleep: (ms: number) => Promise<void>;
  detectTimeoutMs: number;
  commandLine: (pid: number) => Promise<string | undefined>;
  copyFile: typeof copyFile;
  rename: typeof rename;
}

function resolve(deps: T3SetupDeps): Resolved {
  const env = deps.env ?? process.env;
  return {
    env,
    path: deps.t3Settings ?? t3SetupSettingsPath(env),
    statePath: deps.statePath ?? t3SetupStatePath(env),
    platform: deps.platform ?? process.platform,
    alive: deps.pidAlive ?? pidAlive,
    run: deps.run ?? run,
    sleep: deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    detectTimeoutMs: deps.detectTimeoutMs ?? DETECT_TIMEOUT_MS,
    commandLine: deps.commandLine ?? ((deps.platform ?? process.platform) === "darwin" ? psCommandLine(deps.run ?? run) : procCommandLine),
    copyFile: deps.copyFile ?? copyFile,
    rename: deps.rename ?? rename,
  };
}

/** T3 Code's server pid, when server-runtime.json names a live one. */
async function serverPid(r: Resolved): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dirname(r.path), "server-runtime.json"), "utf8"));
    const pid = isObject(parsed) ? parsed.pid : undefined;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && r.alive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** The T3 Code desktop app (macOS): its name for osascript and, when known, its bundle path. */
interface AppBundle {
  name: string;
  path?: string;
}

/** `/Applications/T3 Code.app/Contents/...` → that bundle; undefined when the line isn't inside a .app. */
export function bundleOf(commandLine: string | undefined): AppBundle | undefined {
  const match = commandLine ? /^(.*?\/([^/]+)\.app)\/Contents\//.exec(commandLine) : null;
  return match ? { name: match[2]!, path: match[1]! } : undefined;
}

/**
 * The running T3 Code desktop app (macOS), if any. The desktop app runs T3's server inside its
 * bundle, so the server's own command line names the app; else a process named "T3 Code", else any
 * running app bundle whose path names T3. Looks only; never signals anything.
 */
async function runningApp(r: Resolved, serverPid?: number): Promise<AppBundle | undefined> {
  if (r.platform !== "darwin") return undefined;
  if (serverPid !== undefined) {
    const own = bundleOf(await r.commandLine(serverPid));
    if (own) return own;
  }
  if ((await r.run("pgrep", ["-x", T3_APP])).code === 0) return { name: T3_APP };
  const listed = await r.run("pgrep", ["-lf", "\\.app/Contents/MacOS/"]);
  for (const line of listed.stdout.split("\n")) {
    const bundle = bundleOf(line.replace(/^\s*\d+\s+/, ""));
    if (bundle && /t3/i.test(bundle.name)) return bundle;
  }
  return undefined;
}

/**
 * Runs `write` with T3 Code not running. Not running: just writes. The macOS app: says so, waits
 * 3 s (Ctrl-C cancels), quits it, waits for it to exit, writes, opens it again. A t3 server:
 * prints the command that restarts it with the change and writes nothing (1).
 */
/** Whether T3 Code is running, and the desktop app when that's what runs it. */
async function detectRunning(r: Resolved): Promise<{ pid?: number; app?: AppBundle }> {
  const pid = await serverPid(r);
  return { pid, app: await runningApp(r, pid) };
}

async function withT3Stopped(io: T3SetupIO, r: Resolved, command: string, write: () => Promise<number>): Promise<number> {
  const found = await withTimeout(detectRunning(r), r.detectTimeoutMs);
  if (found === "timeout") {
    io.err(`Couldn't tell whether T3 Code is running (it took over ${r.detectTimeoutMs / 1000}s). Quit T3 Code (Cmd+Q) and run ${command} again.\n`);
    return 1;
  }
  const { pid, app } = found;
  if (!app && pid === undefined) return await write();

  if (!app && pid !== undefined) {
    if (command === "dl uninstall") {
      // Uninstall removes dl, so "kill && dl uninstall && start" would be unusable.
      io.err(
        `T3 Code's server is running (pid ${pid}) and keeps ${r.path} in memory, so dl didn't change it.\n` +
          `Quit T3 Code (Cmd+Q) and run dl uninstall again to finish; dl is left installed until it succeeds.\n`,
      );
      return 1;
    }
    const start = (await r.commandLine(pid)) ?? "t3 serve";
    io.err(
      `T3 Code's server is running (pid ${pid}) and keeps ${r.path} in memory, so dl didn't change it.\n` +
        `Restart it with this, from the same place you started it:\n\n` +
        `  kill ${pid} && ${command} && ${start}\n\n` +
        `(If it runs as T3 Code's service: t3 service stop && ${command} && t3 service start)\n`,
    );
    return 1;
  }

  io.out(`${RESTART_NOTICE}\n`);
  await r.sleep(RESTART_DELAY_MS);
  await r.run("osascript", ["-e", `quit app "${app!.name}"`]);
  let waited = 0;
  while ((await runningApp(r)) !== undefined || (pid !== undefined && r.alive(pid))) {
    if (waited >= QUIT_TIMEOUT_MS) {
      io.err(`T3 Code didn't quit within ${QUIT_TIMEOUT_MS / 1000}s, so dl didn't change its settings. Quit it and run ${command} again.\n`);
      return 1;
    }
    await r.sleep(QUIT_POLL_MS);
    waited += QUIT_POLL_MS;
  }
  const code = await write();
  if ((await r.run("open", ["-a", app!.path ?? app!.name])).code !== 0) io.out("Open T3 Code again.\n");
  return code;
}

async function defaultModels(key: DlKey): Promise<readonly { id: string }[]> {
  return await freeTierModels((url, init) => fetch(url, init), key.baseUrl, key.key);
}

function usage(args: string[], io: T3SetupIO): number | undefined {
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    io.out(T3_SETUP_USAGE);
    return 0;
  }
  if (args.length > 0) {
    io.err(T3_SETUP_USAGE);
    return 2;
  }
  return undefined;
}

/**
 * `dl t3 setup`: adds dl claude to T3 Code and makes it the model new threads start on. Signs in
 * first when dl has no key (at a terminal). 0 when dl claude is there (now or already), 1 when it
 * couldn't be written.
 */
export async function t3SetupCommand(args: string[], io: T3SetupIO, deps: T3SetupDeps = {}): Promise<number> {
  const shown = usage(args, io);
  if (shown !== undefined) return shown;
  const r = resolve(deps);

  const first = await readSettings(r.path);
  if ("problem" in first) {
    io.err(`${first.problem}\n`);
    return 1;
  }

  const key = await launchDlKey(await (deps.readDlKey ?? (() => readDlKey(r.env)))(), io, {
    env: r.env, terminal: deps.terminal, fetch: deps.fetch,
    signIn: () => (deps.signIn ?? ((signInIO) => browserSignIn(signInIO, { env: r.env })))(io),
  });
  if (!key) return 1;
  const listed = await (deps.models ?? defaultModels)(key);
  // A try key serves DeepSeek alone (402 try_model_limited for any other model), and reads Free-like.
  const only = key.unclaimed === true ? (deps.deepseekOnly ?? deepseekOnly)(listed) : listed;
  const models = key.unclaimed === true && only.length === 0 ? FREE_TIER_MODELS : only;
  const input = { instance: dlClaudeInstance({ key: key.key, origin: key.baseUrl, models, plan: key.unclaimed === true ? null : key.plan ?? null }), preferences: dlClaudePreferences(models), path: r.path };

  if (!applySetup(first.settings, input).changed) {
    // Already set up: write nothing and leave a running app alone. `dl t3` then just focuses it.
    io.out(`dl claude is already set up in T3 Code (${r.path}).\n`);
    return 0;
  }

  let fresh = false;
  const code = await withT3Stopped(io, r, "dl t3 setup", async () => {
    // Read again: T3 Code may have written the file as it quit.
    const now = await readSettings(r.path);
    if ("problem" in now) {
      io.err(`${now.problem}\n`);
      return 1;
    }
    const result = applySetup(now.settings, { ...input, previous: await readState(r.statePath) });
    if (!result.changed) return 0;
    fresh = result.fresh;
    // Back up first, and record only what actually happened: a failed copy must not leave a
    // state file claiming dl created a .bak it didn't (uninstall would delete the person's).
    let backupCreated = false;
    if (now.exists) {
      const backup = await backupOnce(r.path, r.copyFile);
      if ("problem" in backup) {
        io.err(`${backup.problem}\n`);
        return 1;
      }
      backupCreated = backup.created;
    }
    if (result.state) result.state.backupCreated = backupCreated;
    const removeBackup = async () => {
      if (backupCreated) await rm(`${r.path}.bak`, { force: true }).catch(() => undefined);
    };
    // Write the state to a .pending file first, then the settings, then rename the state into
    // place. A failure at any step leaves nothing applied: no state, no orphan .pending or .bak.
    const pendingPath = `${r.statePath}.pending`;
    if (result.state) {
      try {
        await writeAtomic(pendingPath, `${JSON.stringify(result.state, null, 2)}\n`, 0o700);
      } catch (error) {
        io.err(`couldn't write ${pendingPath}: ${(error as Error).message}\n`);
        await removeBackup();
        return 1;
      }
    }
    const problem = await writeSettings(r.path, result.next, false);
    if (problem) {
      io.err(`${problem}\n`);
      if (result.state) await rm(pendingPath, { force: true }).catch(() => undefined);
      await removeBackup();
      return 1;
    }
    if (result.state) {
      try {
        await r.rename(pendingPath, r.statePath);
      } catch (error) {
        io.err(`couldn't write ${r.statePath}: ${(error as Error).message}\n`);
        await rm(pendingPath, { force: true }).catch(() => undefined);
        // Roll the settings back so nothing is applied.
        if (now.exists && backupCreated) {
          await r.copyFile(`${r.path}.bak`, r.path).catch(() => undefined);
        } else if (!now.exists) {
          await rm(r.path, { force: true }).catch(() => undefined);
        }
        await removeBackup();
        return 1;
      }
    }
    return 0;
  });
  if (code !== 0) return code;
  io.out(fresh ? `Added dl claude to T3 Code (${r.path}).\n` : `Updated dl claude in T3 Code (${r.path}).\n`);
  io.out(`${DONE_LINE}\n`);
  return 0;
}

/** `dl t3 remove`: takes dl claude out of T3 Code and puts back the default it replaced. */
export async function t3RemoveCommand(args: string[], io: T3SetupIO, deps: T3SetupDeps = {}): Promise<number> {
  const shown = usage(args, io);
  if (shown !== undefined) return shown;
  const r = resolve(deps);

  const first = await readSettings(r.path);
  if ("problem" in first) {
    io.err(`${first.problem}\n`);
    return 1;
  }
  const state = await readState(r.statePath);
  if (!applyRemove(first.settings, state).changed) {
    await rm(r.statePath, { force: true });
    io.out(`dl claude isn't in T3 Code (${r.path}); nothing to remove.\n`);
    return 0;
  }
  const code = await withT3Stopped(io, r, "dl t3 remove", async () => {
    const now = await readSettings(r.path);
    if ("problem" in now) {
      io.err(`${now.problem}\n`);
      return 1;
    }
    const result = applyRemove(now.settings, state);
    if (result.changed) {
      const problem = await writeSettings(r.path, result.next, now.exists);
      if (problem) {
        io.err(`${problem}\n`);
        return 1;
      }
    }
    await rm(r.statePath, { force: true });
    return 0;
  });
  if (code !== 0) return code;
  io.out(`Done. dl claude is removed from T3 Code (${r.path}).\n`);
  return 0;
}

/** Where the macOS app bundle lives: the system folder and the person's own. */
export function appFolders(home: string): string[] {
  return ["/Applications", join(home, "Applications")];
}

/** Whether `path` is a directory (a .app bundle); any error means no. */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The app bundle in `folder` (macOS): "T3 Code.app", else a channel build named with a suffix.
 * T3 Code ships Stable, Beta and Nightly; its desktop package.json names the default
 * "T3 Code (Beta)", so on a beta machine the bundle is "T3 Code (Beta).app" and LaunchServices'
 * exact-name lookup misses it. The person still wants the app.
 */
async function bundleIn(folder: string): Promise<AppBundle | undefined> {
  const exact = join(folder, `${T3_APP}.app`);
  if (await isDirectory(exact)) return { name: T3_APP, path: exact };
  let entries: string[];
  try {
    entries = (await readdir(folder)).filter((entry) => entry.startsWith(T3_APP) && entry.endsWith(".app")).sort();
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const path = join(folder, entry);
    if (await isDirectory(path)) return { name: entry.slice(0, -".app".length), path };
  }
  return undefined;
}

/** What looking for the app found, and what to tell the person when it found nothing. */
export interface AppLookup {
  app?: AppBundle;
  /** `open -Ra "T3 Code"`'s exit code, when that check ran. */
  launchServicesCode?: number;
  /** Everything dl looked at, in order; the first entry is the LaunchServices check. */
  looked: string[];
}

/**
 * Finds the T3 Code desktop app (macOS) without launching it. Does not rely on one LaunchServices
 * probe: `open -Ra` by name, then any "T3 Code*.app" (channel builds) in the two Applications
 * folders, then Spotlight by display-name prefix (an app kept elsewhere, e.g. launched from the
 * DMG), then a copy that is already running. It returns the bundle path, so opening does not need
 * LaunchServices to know the name. One exact-name probe made `dl t3` miss the app on a machine
 * whose app is "T3 Code (Beta).app" (6 Dec).
 */
async function findApp(r: Resolved, folders: readonly string[]): Promise<AppLookup> {
  const probe = `open -Ra "${T3_APP}"`;
  const looked = [probe];
  const byName = await r.run("open", ["-Ra", T3_APP]);
  if (byName.code === 0) return { app: { name: T3_APP }, launchServicesCode: 0, looked };
  const launchServicesCode = byName.code;

  for (const folder of folders) {
    looked.push(folder);
    const bundle = await bundleIn(folder);
    if (bundle) return { app: bundle, launchServicesCode, looked };
  }

  // Spotlight by display-name prefix, so a channel build ("T3 Code (Beta).app") in another folder
  // is found too; each result is checked to be a real bundle before it is used.
  looked.push("Spotlight");
  const found = await r.run("mdfind", ['kMDItemDisplayName == "T3 Code*"']);
  if (found.code === 0) {
    for (const line of found.stdout.split("\n")) {
      const path = line.trim().replace(/\/$/, "");
      const name = path.split("/").at(-1) ?? "";
      if (name.startsWith(T3_APP) && name.endsWith(".app") && (await isDirectory(path))) {
        return { app: { name: name.slice(0, -".app".length), path }, launchServicesCode, looked };
      }
    }
  }

  const running = await runningApp(r);
  if (running) return { app: running, launchServicesCode, looked };
  return { launchServicesCode, looked };
}

/** A recorded settings path is usable only when it looks like a T3 Code settings file. */
function recordedSettingsPath(state: T3SetupState | undefined): string | undefined {
  const settings = state?.settings;
  if (typeof settings !== "string" || !isAbsolute(settings)) return undefined;
  if (basename(settings) !== "settings.json") return undefined;
  if (basename(dirname(settings)) !== "userdata") return undefined;
  return settings;
}

/**
 * Takes dl claude out of T3 Code without a word (`dl uninstall`): puts back what dl t3 setup
 * replaced (t3-setup.json), writes only when dl's entry is there, removes the first-change
 * backup only when dl recorded creating it, and drops the state file. Never throws.
 *
 * The state file names the settings file dl wrote (a custom T3CODE_HOME included), so it is
 * preferred over the environment. T3 Code's server keeps the file in memory, so the write runs
 * with T3 Code stopped; if it can't be stopped, nothing is written and the state and backup stay.
 */
export async function removeT3SetupQuietly(
  deps: Pick<T3SetupDeps, "env" | "t3Settings" | "statePath" | "platform" | "pidAlive" | "run" | "sleep" | "commandLine" | "detectTimeoutMs" | "copyFile"> = {},
): Promise<{ removed: boolean; backupRemoved: boolean; settingsPath: string; restoredBackup?: boolean; problem?: string }> {
  const r = resolve(deps);
  const recorded = await readStateFile(r.statePath);
  let chosenPath = r.path;
  if (recorded.exists) {
    const settings = recordedSettingsPath(recorded.state);
    if (settings === undefined) {
      return {
        removed: false,
        backupRemoved: false,
        settingsPath: chosenPath,
        problem: `${r.statePath} doesn't say where dl wrote T3 Code's settings, so dl left it alone. Remove providerInstances.${DL_CLAUDE_INSTANCE} from T3 Code's settings by hand.`,
      };
    }
    chosenPath = settings;
  }
  const state = recorded.state;

  const first = await readSettings(chosenPath);
  if ("problem" in first) return { removed: false, backupRemoved: false, settingsPath: chosenPath, problem: first.problem };
  if (!applyRemove(first.settings, state).changed) {
    if (first.exists) {
      // Confirmed clean: nothing of dl's is there, so the state file has nothing left to undo.
      await rm(r.statePath, { force: true }).catch(() => undefined);
      return { removed: false, backupRemoved: false, settingsPath: chosenPath };
    }
    // Absent is not confirmed clean: dl's first-change backup may still hold the person's file.
    const backupPath = `${chosenPath}.bak`;
    try {
      await r.copyFile(backupPath, chosenPath, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        // Something appeared meanwhile: clean only if it has no dl content.
        const again = await readSettings(chosenPath);
        if (!("problem" in again) && !applyRemove(again.settings, state).changed) {
          await rm(r.statePath, { force: true }).catch(() => undefined);
          return { removed: false, backupRemoved: false, settingsPath: chosenPath };
        }
        return {
          removed: false,
          backupRemoved: false,
          settingsPath: chosenPath,
          problem: `${chosenPath} appeared while dl was restoring it, and dl can't confirm T3 Code is clean; left ${r.statePath} in place.`,
        };
      }
      if (code === "ENOENT") {
        return {
          removed: false,
          backupRemoved: false,
          settingsPath: chosenPath,
          problem: `dl can't confirm T3 Code is clean: ${chosenPath} is gone and there's no backup to restore; left ${r.statePath} in place.`,
        };
      }
      return {
        removed: false,
        backupRemoved: false,
        settingsPath: chosenPath,
        problem: `couldn't restore ${chosenPath} from ${backupPath}: ${(error as Error).message}; left ${r.statePath} in place.`,
      };
    }
    // Restored: the target now holds those exact bytes, so dl's backup is no longer needed.
    const backupRemoved = state?.backupCreated === true
      && (await rm(backupPath, { force: true }).then(() => true, () => false));
    await rm(r.statePath, { force: true }).catch(() => undefined);
    return { removed: false, backupRemoved, settingsPath: chosenPath, restoredBackup: true };
  }

  let instruction = "";
  let innerProblem: string | undefined;
  let wrote = false;
  const quietIo: T3SetupIO = { out: () => {}, err: (text) => { instruction += text; } };
  const code = await withT3Stopped(quietIo, { ...r, path: chosenPath }, "dl uninstall", async () => {
    // Read again: T3 Code may have written the file as it quit.
    const now = await readSettings(chosenPath);
    if ("problem" in now) {
      innerProblem = now.problem;
      return 1;
    }
    const result = applyRemove(now.settings, state);
    if (!result.changed) return 0;
    const problem = await writeSettings(chosenPath, result.next, false);
    if (problem) {
      innerProblem = problem;
      return 1;
    }
    wrote = true;
    return 0;
  });
  if (code !== 0) {
    const problem = [innerProblem, instruction.trim()].filter(Boolean).join(" ")
      || `couldn't remove dl claude from T3 Code (${chosenPath})`;
    return { removed: false, backupRemoved: false, settingsPath: chosenPath, problem };
  }

  let backupRemoved = false;
  if (wrote && state?.backupCreated === true) {
    backupRemoved = await rm(`${chosenPath}.bak`, { force: true }).then(() => true, () => false);
  }
  await rm(r.statePath, { force: true }).catch(() => undefined);
  return { removed: wrote, backupRemoved, settingsPath: chosenPath };
}

/** Whether the T3 Code desktop app is installed (macOS); `open -Ra` finds it without launching it. */
async function appInstalled(r: Resolved): Promise<boolean> {
  return (await r.run("open", ["-Ra", T3_APP])).code === 0;
}

export const OPEN_DONE_LINE = "T3 Code is open. New threads start on dl claude.";
export const T3_MACOS_ONLY_LINE = "The T3 Code desktop app is a macOS app. dl t3 only sets up and opens that app now, so it can't run here. On a Mac, install it from https://github.com/pingdotgg/t3code/releases, then run dl t3.";
export const T3_BROWSER_GONE_LINE = "dl t3 --browser is gone: dl t3 only sets up and opens the T3 Code desktop app (macOS) now. Install it from https://github.com/pingdotgg/t3code/releases, then run dl t3.";
export const T3_NO_ARGS_LINE = "dl t3 doesn't take arguments anymore: it only sets up and opens the T3 Code desktop app (macOS). Use dl t3 setup or dl t3 remove.";

/**
 * `dl t3`: on a Mac with the T3 Code app, makes sure dl claude is in it (signing in on the first
 * run, which also starts the app again) and opens it. Without the app it says why and how to
 * install it, and stops. Anywhere but macOS it says the app is macOS-only and stops.
 */
export async function t3OpenCommand(args: string[], io: T3SetupIO, deps: T3SetupDeps = {}): Promise<number> {
  if (args.length > 0) {
    io.err(`${args.includes("--browser") ? T3_BROWSER_GONE_LINE : T3_NO_ARGS_LINE}\n`);
    return 2;
  }
  const r = resolve(deps);
  if (r.platform !== "darwin") {
    io.err(`${T3_MACOS_ONLY_LINE}\n`);
    return 1;
  }
  io.out("Checking T3 Code…\n");

  const found = await withTimeout(findApp(r, deps.appFolders ?? appFolders(r.env.HOME?.trim() || homedir())), r.detectTimeoutMs);
  if (found === "timeout") {
    io.err(`Couldn't find the T3 Code app (looking took over ${r.detectTimeoutMs / 1000}s). Install it from https://github.com/pingdotgg/t3code/releases, then run dl t3 again.\n`);
    return 1;
  }
  if (!found.app) {
    io.err(
      `T3 Code's desktop app wasn't found (T3 Code, T3 Code (Beta), T3 Code (Nightly)), so dl didn't open it ` +
        `(${found.looked[0]}: exit ${found.launchServicesCode ?? "?"}).\n` +
        `Looked in ${found.looked.slice(1).join(", ")} and among running apps.\n` +
        `Install it from https://github.com/pingdotgg/t3code/releases, then run dl t3 again.\n`,
    );
    return 1;
  }

  const code = await t3SetupCommand([], io, deps);
  if (code !== 0) return code;
  const target = found.app.path ?? found.app.name;
  const opened = await withTimeout(r.run("open", ["-a", target]), r.detectTimeoutMs);
  if (opened === "timeout" || opened.code !== 0) {
    io.err(`Couldn't open T3 Code (${target}): open ${opened === "timeout" ? `took over ${r.detectTimeoutMs / 1000}s` : `exited ${opened.code}`}. Open it from Applications.\n`);
    return 1;
  }
  io.out(`${OPEN_DONE_LINE}\n`);
  return 0;
}
