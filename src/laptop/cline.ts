import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { harnessHeaders, launchHarness, type HarnessLaunch, type LaunchDeps, type LaunchIO } from "./harness-launch.js";
import { DL_API_URL } from "./dl-key.js";
import { FREE_TIER_DEFAULT_URL } from "./free-tier.js";
import { FREE_TIER_MODELS, freeTierModels, type FreeTierModel } from "./opencode.js";
import { canonicalModelId, DEEPSEEK_MODEL, planModelLabel, planModelsLine, planOrder } from "./plan-models.js";
import { deepseekOnly } from "./try-key.js";

/**
 * `dl cline [cline args...]`: the person's own Cline CLI (`cline`, npm package `cline`) on their
 * dl plan. The flow (sign-in, key, session events, exit code) is harness-launch.ts's; this file
 * is how Cline is told where dl is.
 *
 * Cline CLI (v3.x) keeps its provider settings in `~/.cline/data/settings/providers.json`, the
 * same file the VS Code extension reads (Cline CLI: `--data-dir`, default ~/.cline/data):
 *   { "version": 1, "lastUsedProvider": "openai-compatible", "modes": {},
 *     "providers": { "openai-compatible": { "settings": { "provider": "openai-compatible",
 *       "apiKey": "…", "model": "deepseek/deepseek-v4.1-flash-1214", "baseUrl": "…/v1" },
 *       "updatedAt": "…", "tokenSource": "manual" } } }
 * (verified by running `cline auth --provider openai-compatible --apikey … --modelid … --baseurl …`
 * in a sandbox and reading the file it wrote; the schema is StoredProviderSettingsSchema in
 * github.com/cline/cline sdk/packages/core, provider id constant OPENAI_COMPATIBLE).
 *
 * dl writes its `openai-compatible` provider entry for this run only, the key never on the
 * command line: `-P openai-compatible` (so a saved cline login is not used), `-m <default>` unless
 * the person picked a model themselves (grok's picksModel rule), and restores the file (or
 * removes it if dl created it) when `dl cline` exits. The person's other providers and `modes`
 * are untouched; the first change of an existing file keeps `providers.json.dl-backup`. A run
 * registry under `.dl-cline/runs/<pid>/` keeps overlapping runs from restoring the file while
 * another live run still needs dl's entry.
 *
 * `dl uninstall` takes dl's entry back out only when it is dl's: baseUrl on a dl origin
 * (api.dl.new or free.directionallylocal.com) and a key dl's service issued (`dl_…`). Someone's
 * own openai-compatible entry (OpenRouter, a local gateway) has the same shape and is left alone.
 */

/** The harness id in dl's session events and the service's HARNESSES. */
export const HARNESS = "cline" as const;
/** Cline's OpenAI-compatible provider id (BUILT_IN_PROVIDER.OPENAI_COMPATIBLE). */
export const PROVIDER_ID = "openai-compatible" as const;
/** The official install command, printed when `cline` isn't on PATH. */
export const CLINE_INSTALL = "npm install -g cline";
/** The suffix of the first-change backup of the person's providers.json. */
export const CLINE_SETTINGS_BACKUP_SUFFIX = ".dl-backup";

type Env = Record<string, string | undefined>;

/** Where Cline's configuration lives: ~/.cline (HOME from the environment). */
export function clineConfigDir(env: Env): string {
  return join(env.HOME?.trim() || homedir(), ".cline");
}

/** Cline's provider settings: ~/.cline/data/settings/providers.json. */
export function clineSettingsPath(env: Env): string {
  return join(clineConfigDir(env), "data", "settings", "providers.json");
}

/** The model dl serves as Cline's default: DeepSeek when the list has it, else the first. */
export function mainModel(models: readonly FreeTierModel[]): FreeTierModel | undefined {
  return models.find((model) => model.id === DEEPSEEK_MODEL) ?? models[0];
}

/** What dl writes into Cline's provider settings for a run. */
export interface ClineSettingsInput {
  /** The service's origin (no /v1). */
  origin: string;
  /** The run's key (a dl key, or the harness key of this run). */
  key: string;
  /** The models the key may use, from /v1/models. */
  models: readonly FreeTierModel[];
  /** The account's plan, for the display names; null is Free. */
  plan?: string | null;
  /** The dl version for the CLI version header; the running one unless replaced (tests). */
  version?: string;
}

/** The `settings` object dl writes for the `openai-compatible` provider entry. */
export function dlClineProviderSettings(input: ClineSettingsInput): Record<string, unknown> {
  const main = mainModel(input.models);
  return {
    provider: PROVIDER_ID,
    apiKey: input.key,
    ...(main ? { model: canonicalModelId(main.id) } : {}),
    baseUrl: `${input.origin}/v1`,
    // Who is calling and which dl launched this run, on every request made on this entry.
    headers: harnessHeaders(HARNESS, input.version),
  };
}

/** The full provider entry (`providers["openai-compatible"]`) dl writes, shaped like cline auth's. */
export function dlClineProviderEntry(input: ClineSettingsInput, now: string = new Date().toISOString()): Record<string, unknown> {
  return { settings: dlClineProviderSettings(input), updatedAt: now, tokenSource: "manual" };
}

/**
 * The person's settings JSON with dl's `openai-compatible` entry written: their other providers,
 * modes, lastUsedProvider and every other key stay exactly as they were. `before` missing or
 * unparseable means dl starts a fresh object (a file that can't be parsed is an error before
 * this is called, so that path is never reached here). Returns the text to write, ending in a
 * newline, formatted as cline auth writes it (2-space JSON).
 */
export function withDlProvider(before: string | undefined, input: ClineSettingsInput, now: string = new Date().toISOString()): string {
  const base = parseSettings(before) ?? {};
  const providers = isObject(base.providers) ? { ...base.providers } : {};
  providers[PROVIDER_ID] = dlClineProviderEntry(input, now);
  const next = { ...base, version: base.version ?? 1, lastUsedProvider: PROVIDER_ID, modes: isObject(base.modes) ? base.modes : {}, providers };
  return `${JSON.stringify(next, null, 2)}\n`;
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSettings(text: string | undefined): Record<string, any> | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a pid is alive: kill(pid, 0) succeeds, or fails with anything but ESRCH. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Removes the run dirs of dead pids (all-digit names), keeping `keep`. Never throws. */
async function pruneClineRuns(runsDir: string, keep?: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(runsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keep || !/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pidAlive(pid)) continue;
    await rm(join(runsDir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

async function remainingClineRuns(runsDir: string): Promise<number> {
  try {
    const entries = await readdir(runsDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

/** Writes `text` to `path` atomically (a 0600 temp file renamed over it), creating the folder. */
async function writeSettings(path: string, text: string, options: { backup?: boolean; existed?: boolean } = {}): Promise<string | undefined> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (options.backup && options.existed) {
      await copyFile(path, `${path}${CLINE_SETTINGS_BACKUP_SUFFIX}`, fsConstants.COPYFILE_EXCL).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
    }
    const temp = `${path}.dl-${process.pid}.tmp`;
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, path);
    return undefined;
  } catch (error) {
    return `couldn't write ${path}: ${(error as Error).message}`;
  }
}

/**
 * Writes dl's provider settings into Cline's providers.json for this run, with the same run
 * registry shape as grok's model tables: `<settings dir>/.dl-cline/runs/<runId>/` keep overlapping
 * runs from restoring the file while another live run still needs dl's entry. `cleanup` removes
 * this run's dir, prunes dead runs, and only when no run is left restores the file (the exact
 * text from before this run, or deletes it when dl created it; no backup on restore). Nothing
 * changed and nothing of dl's in the file means no cleanup. A file that exists but is not JSON
 * is a hard error: dl never overwrites a person's settings it cannot parse.
 */
export async function setClineProvider(
  path: string,
  input: ClineSettingsInput,
  options: { runId?: string; now?: string } = {},
): Promise<{ error: string } | { cleanup?: () => Promise<void> }> {
  const runId = options.runId ?? String(process.pid);
  // Alongside the settings folder (grok: <grok dir>/.dl-grok/runs): <settings dir>/.dl-cline/runs,
  // i.e. ~/.cline/data/settings/.dl-cline/runs.
  const runsDir = join(dirname(path), ".dl-cline", "runs");
  const runDir = join(runsDir, runId);
  let registry = false;
  try {
    await mkdir(runDir, { recursive: true });
    await pruneClineRuns(runsDir, runId);
    registry = true;
  } catch {
    registry = false;
  }

  let existing: string | undefined;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { error: `couldn't read ${path}: ${(error as Error).message}` };
    }
  }
  if (existing !== undefined && parseSettings(existing) === undefined) {
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    return { error: `${path} isn't valid JSON; dl won't overwrite Cline's settings. Fix or remove the file, then run dl cline again.` };
  }
  const now = options.now ?? new Date().toISOString();
  const merged = withDlProvider(existing, input, now);
  // Settings identical to what is already there are another live dl run's: this run still needs
  // them, so it joins the registry and restores only when the last run exits.
  if (merged !== existing) {
    const problem = await writeSettings(path, merged, { backup: true, existed: existing !== undefined });
    if (problem) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { error: problem };
    }
  }
  // What the file was before dl's first change in this registry: the exact text, or a marker
  // when dl created the file. The first run to change the file records it; the last run to exit
  // restores it (an overlapping second run sees the first run's output as "existing", so its
  // own view would otherwise restore dl's entry rather than the person's bytes).
  const recordPath = join(runsDir, "original");
  const createdPath = join(runsDir, "created");
  if (merged !== existing && !existsSync(recordPath) && !existsSync(createdPath)) {
    if (existing === undefined) await writeFile(createdPath, "", { mode: 0o600 }).catch(() => undefined);
    else await writeFile(recordPath, existing, { mode: 0o600 }).catch(() => undefined);
  }
  const cleanup = async () => {
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    if (registry && (await remainingClineRuns(runsDir)) > 0) return;
    let text: string | undefined;
    let created = false;
    if (registry) {
      text = await readFile(recordPath, "utf8").catch(() => undefined);
      created = text === undefined && existsSync(createdPath);
    }
    await rm(recordPath, { force: true }).catch(() => undefined);
    await rm(createdPath, { force: true }).catch(() => undefined);
    // Last run out: the registry folder is empty and goes too.
    await rm(runsDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(join(dirname(runsDir)), { recursive: true, force: true }).catch(() => undefined);
    if (text !== undefined) {
      // The person's file as it was before this run (byte for byte), including their own
      // openai-compatible entry if they had one.
      await writeSettings(path, text, { backup: false, existed: true });
      await rm(`${path}${CLINE_SETTINGS_BACKUP_SUFFIX}`, { force: true }).catch(() => undefined);
      return;
    }
    if (created || (existing === undefined && text === undefined && !registry)) {
      await rm(path, { force: true });
      await rm(`${path}${CLINE_SETTINGS_BACKUP_SUFFIX}`, { force: true }).catch(() => undefined);
    }
  };
  return { cleanup };
}

/** Whether the person picked a model themselves before any `--` (`-m X`, `-mX`, `--model X`, `--model=X`). */
function picksModel(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "-m" || /^-m./.test(arg) || arg === "--model" || /^--model=/.test(arg)) return true;
  }
  return false;
}

/**
 * Cline's arguments: `--provider openai-compatible` (a saved cline login must not win) and, unless
 * the person picked a model themselves, `-m <default model id>`; then their arguments.
 */
export function clineArgs(args: readonly string[], models: readonly FreeTierModel[]): string[] {
  const main = mainModel(models);
  const out: string[] = ["--provider", PROVIDER_ID];
  if (main && !picksModel(args)) out.push("-m", canonicalModelId(main.id));
  return [...out, ...args];
}

/** The line before Cline starts: the plan's models, and how to switch. */
export function clineModelsLine(models: readonly FreeTierModel[], plan: string | null = null): string {
  return planModelsLine(planOrder(models).map((model) => planModelLabel(model, plan)), "switch with -m (or change the model in Cline's settings)");
}

/** What dl cline needs from the shared flow, plus where Cline's settings are. */
export interface ClineDeps extends LaunchDeps {
  /** Cline's providers.json; ~/.cline/data/settings/providers.json (HOME from the environment) unless replaced. */
  clineSettings?: string;
}

/** The launch spec for Cline CLI: dl's provider entry in its settings for this run. */
export function clineLaunch(deps: ClineDeps = {}): HarnessLaunch {
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return {
    harness: HARNESS,
    command: "dl cline",
    product: "Cline",
    sessionPrefix: "dl-cline",
    // ENG-1090: Cline reads its provider key from providers.json at start; a per-run proxy (proxy.ts createRunProxy) holds the harness key so a refused refresh re-mints without a restart.
    runProxy: true,
    missing: CLINE_INSTALL,
    binaries: { posix: ["cline"], win32: ["cline.exe", "cline.cmd", "cline"] },
    prepare: async ({ env, args, origin, key, plan: planPromise, tryKey }) => {
      const [listed, plan] = await Promise.all([freeTierModels(call, origin, key), planPromise()]);
      const only = tryKey ? (deps.deepseekOnly ?? deepseekOnly)(listed) : listed;
      const models = tryKey && only.length === 0 ? FREE_TIER_MODELS : only;
      const effectivePlan = tryKey ? null : plan;
      const path = deps.clineSettings ?? clineSettingsPath(env);
      const written = await setClineProvider(path, { origin, key, models, plan: effectivePlan });
      if ("error" in written) return { error: written.error };
      return {
        env,
        args: clineArgs(args, models),
        removed: [],
        models: clineModelsLine(models, effectivePlan),
        ...(written.cleanup ? { cleanup: written.cleanup, notes: [`Wrote dl's provider settings to ${path} for this run; they're removed when dl cline exits.`] } : {}),
      };
    },
  };
}

/** `dl cline [args...]`: Cline CLI on the person's dl plan. */
export async function clineCommand(args: string[], io: LaunchIO, deps: ClineDeps = {}): Promise<number> {
  return launchHarness(clineLaunch(deps), args, io, deps);
}

/** What removeClineSetupQuietly did. */
export interface ClineSetupRemoval {
  /** dl's openai-compatible entry was taken out of the person's providers.json. */
  removed: boolean;
  /** providers.json was deleted because nothing but dl's entry was in it. */
  fileRemoved: boolean;
  /** The .dl-backup file was removed. */
  backupRemoved: boolean;
  /** The .dl-cline run registry was removed. */
  registryRemoved: boolean;
  /** A message when a file it read couldn't be written, or a warning (a backup dl left in place). */
  problem?: string;
}

/** The origins dl's service is served from: api.dl.new (dl keys, the hosted API) and free.directionallylocal.com (free tier). */
const DL_ORIGINS = new Set([new URL(DL_API_URL).origin, new URL(FREE_TIER_DEFAULT_URL).origin]);

/** The key prefixes dl's service issues: dl keys, harness keys, try keys, Autopilot keys, old tool keys, management keys. */
const DL_KEY_PREFIXES = ["dl_sk_", "dlh_", "dl_try_", "dl_ak_", "dlk_", "dl_mk_"];

/** Whether a URL is on one of dl's own origins (exact scheme + host, no port, http or https). */
function isDlOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && DL_ORIGINS.has(url.origin);
  } catch {
    return false;
  }
}

/**
 * Whether a URL is a per-run loopback proxy (`http://127.0.0.1:<port>`, ENG-1090): what a
 * `dl cline` run writes with its random `dlp_` token.
 */
function isRunProxyOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && /^\d+$/.test(url.port) && Number(url.port) > 0;
  } catch {
    return false;
  }
}

/**
 * Whether an openai-compatible entry in providers.json is dl's: `cline auth --provider
 * openai-compatible` also writes `tokenSource: "manual"` for someone's own OpenRouter or local
 * gateway, so an entry is dl's only when its baseUrl is a dl origin (api.dl.new or
 * free.directionallylocal.com) and its key is one dl's service issued (`dl_…`), or it is a
 * run's own loopback proxy (`http://127.0.0.1:<port>`) with the run's `dlp_` token (ENG-1090:
 * left behind by a crashed run, so `dl uninstall` or the next run can take it out). Anything
 * else is the person's own and dl never touches it.
 */
function dlOwnedProvider(entry: unknown): boolean {
  if (!isObject(entry) || !isObject(entry.settings)) return false;
  const s = entry.settings;
  if (s.provider !== PROVIDER_ID || typeof s.baseUrl !== "string" || typeof s.apiKey !== "string") return false;
  if (isRunProxyOrigin(s.baseUrl)) return /^dlp_[A-Za-z0-9_-]{43}$/.test(s.apiKey);
  return isDlOrigin(s.baseUrl) && DL_KEY_PREFIXES.some((prefix) => s.apiKey.startsWith(prefix));
}

/**
 * The person's providers.json with dl's `openai-compatible` entry taken out, or undefined when
 * the file holds no dl-owned entry (then dl leaves the file alone). Object key order is kept; the
 * text ends in a newline, formatted as cline auth writes it (2-space JSON).
 */
function withoutDlProvider(text: string): { text: string; fileRemoved: boolean } | undefined {
  const parsed = parseSettings(text);
  if (parsed === undefined || !isObject(parsed.providers) || !dlOwnedProvider(parsed.providers[PROVIDER_ID])) return undefined;
  const providers = { ...parsed.providers };
  delete providers[PROVIDER_ID];
  if (Object.keys(providers).length === 0 && parsed.lastUsedProvider === PROVIDER_ID) return { text: "", fileRemoved: true };
  const next = { ...parsed, providers, ...(parsed.lastUsedProvider === PROVIDER_ID ? { lastUsedProvider: Object.keys(providers)[0]! } : {}) };
  return { text: `${JSON.stringify(next, null, 2)}\n`, fileRemoved: false };
}

/**
 * Whether Cline's providers.json, dl's backup of it, or the run registry show dl was there
 * (`dl uninstall` reads this to list what it will take out). An openai-compatible entry is
 * dl's only when `dlOwnedProvider` says so, so someone's own OpenRouter or local entry in the
 * same file does not count.
 */
export function clineHasDlPieces(path: string): boolean {
  try {
    if (withoutDlProvider(readFileSync(path, "utf8")) !== undefined) return true;
  } catch {
    // no file
  }
  return existsSync(join(dirname(path), ".dl-cline")) || existsSync(`${path}${CLINE_SETTINGS_BACKUP_SUFFIX}`);
}

/**
 * Takes dl out of Cline's own settings (`dl uninstall`): removes only the `openai-compatible`
 * provider entry when it is dl's (dlOwnedProvider: a dl origin and a dl key), leaves the person's
 * other providers and their own openai-compatible entry as they were, and deletes the file only
 * when nothing else is in it. Removes the run registry and the first-change backup only when
 * there was a dl-owned entry taken out (otherwise a backup left by an interrupted run is left
 * in place and reported). Never throws.
 */
export async function removeClineSetupQuietly(deps: { env?: Env; clineSettings?: string } = {}): Promise<ClineSetupRemoval> {
  const env = deps.env ?? process.env;
  const path = deps.clineSettings ?? clineSettingsPath(env);
  const none: ClineSetupRemoval = { removed: false, fileRemoved: false, backupRemoved: false, registryRemoved: false };
  const backupPath = `${path}${CLINE_SETTINGS_BACKUP_SUFFIX}`;
  let existing: string | undefined;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ...none, problem: `couldn't read ${path}: ${(error as Error).message}` };
  }
  let removed = false;
  let fileRemoved = false;
  let problem: string | undefined;
  if (existing !== undefined) {
    const stripped = withoutDlProvider(existing);
    if (stripped !== undefined) {
      if (stripped.fileRemoved) {
        try {
          await rm(path, { force: true });
          fileRemoved = true;
          removed = true;
        } catch (error) {
          problem = `couldn't remove ${path}: ${(error as Error).message}`;
        }
      } else {
        const writeProblem = await writeSettings(path, stripped.text, { backup: false, existed: true });
        if (writeProblem) problem = writeProblem;
        else removed = true;
      }
    }
  }
  const registry = join(dirname(path), ".dl-cline");
  if (!removed) {
    // Nothing of dl's taken out: a backup or registry still there is the person's only copy of a
    // file dl didn't change (or a stale copy an interrupted run left), so dl leaves it and says so.
    const leftover = [existsSync(backupPath) ? backupPath : undefined, existsSync(registry) ? ".dl-cline run registry" : undefined].filter((piece): piece is string => piece !== undefined);
    if (leftover.length > 0) problem = `${path} has no dl content; left ${leftover.join(" and ")} in place.`;
    return { ...none, problem };
  }
  const registryRemoved = existsSync(registry) && (await rm(registry, { recursive: true, force: true }).then(() => true, () => false));
  const backupRemoved = existsSync(backupPath) && (await rm(backupPath, { force: true }).then(() => true, () => false));
  return { removed, fileRemoved, backupRemoved, registryRemoved, ...(problem ? { problem } : {}) };
}

