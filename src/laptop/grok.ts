import { constants as fsConstants, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { harnessHeaders, launchHarness, type HarnessLaunch, type LaunchDeps, type LaunchIO } from "./harness-launch.js";
import { DEFAULT_MODEL, FREE_TIER_MODELS, freeTierModels, type FreeTierModel } from "./opencode.js";
import { canonicalModelId, KIMI_MODEL, planModelLabel, planModelsLine, planOrder } from "./plan-models.js";
import { deepseekOnly } from "./try-key.js";

/**
 * `dl grok [grok args...]`: the person's own Grok Build (xAI's `grok` CLI) on their dl plan. The
 * flow (sign-in, key, session events, exit code) is harness-launch.ts's; this file is how Grok
 * Build is told where dl is.
 *
 * Grok Build reads `~/.grok/config.toml`, one `[model.<id>]` table per model, and picks the
 * default from `[models] default`. dl writes its tables there for this run only:
 *  - Each table names the service's model id, `base_url` the service's /v1, the display name
 *    ("dl / DeepSeek V4.1 Flash 1214 (Free)"), `env_key = "DL_GROK_API_KEY"`, the chat completions
 *    backend and the model's context window from /v1/models.
 *  - The key is never in the file: Grok Build reads it from DL_GROK_API_KEY, which dl puts in the
 *    child's environment. Grok Build's lookup order is the table's `api_key`, then `env_key`, then
 *    a grok login, then XAI_API_KEY, so the environment variable wins over a stale login.
 *  - `grok -m <table id>` picks dl's default (DeepSeek) unless the person chose a model themselves.
 *  - `[models] session_summary` names that default table too, so Grok Build asks dl for session
 *    titles and summaries instead of a model dl does not serve (grok-4.6), which dl would refuse.
 *  - The person's own tables, their `[models] default` and any `session_summary` of their own are
 *    left exactly as they were; dl's tables and key are removed again when `dl grok` exits. The
 *    first change of an existing file keeps a copy at config.toml.dl-backup.
 */

/** The harness id in dl's session events and the service's HARNESSES. */
export const HARNESS = "grok" as const;
/** The provider id in Grok Build's config (the `dl` in `[model.dl-…]`). */
export const PROVIDER_ID = "dl";
/** The variable Grok Build reads the key from (each table's `env_key`). */
export const KEY_ENV = "DL_GROK_API_KEY";
/** The official install command, printed when `grok` isn't on PATH. */
export const GROK_INSTALL = "curl -fsSL https://x.ai/cli/install.sh | bash";
/** The official Windows install command, printed as the alternative. */
export const GROK_INSTALL_POWERSHELL = "irm https://x.ai/cli/install.ps1 | iex";
/** The comment above each table dl writes, so a later run can find and replace them. */
export const DL_TABLE_MARKER = "# managed by dl (dl grok)";
/** The suffix of the first-change backup of the person's config.toml. */
export const GROK_TABLES_BACKUP_SUFFIX = ".dl-backup";

type Env = Record<string, string | undefined>;

/** A TOML basic string: JSON's escaping is valid TOML basic-string escaping. */
const toml = (value: string) => JSON.stringify(value);

/** Where Grok Build's config lives: ~/.grok/config.toml (HOME from the environment). */
export function grokConfigPath(env: Env): string {
  return join(env.HOME || homedir(), ".grok", "config.toml");
}

/**
 * The `[model.<id>]` table id for a service model: `dl-deepseek` for DeepSeek, `dl-kimi` for
 * Kimi, else `dl-` plus the vendor part of the id (before the first `/`), lowercased with every
 * character outside [a-z0-9-] replaced by `-`.
 */
export function modelTableId(model: { id: string }): string {
  if (model.id === DEFAULT_MODEL) return "dl-deepseek";
  if (model.id === KIMI_MODEL) return "dl-kimi";
  const vendor = model.id.split("/")[0] ?? model.id;
  return `dl-${vendor.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
}

/** The model dl serves as Grok Build's default: DeepSeek when the list has it, else the first. */
export function mainModel(models: readonly FreeTierModel[]): FreeTierModel | undefined {
  return models.find((model) => model.id === DEFAULT_MODEL) ?? models[0];
}

/**
 * The `[models]` lines that point Grok Build's session titles and summaries at dl. Grok Build reads
 * `models.session_summary` (a model/table id) for session titles and summaries, so setting it to
 * dl's default table means titles are served by dl instead of a model dl does not serve (Grok
 * Build's own default, grok-4.6, would log a failed request every session). Empty when there is no
 * model to name.
 */
export function dlSessionSummary(models: readonly FreeTierModel[]): string {
  const main = mainModel(models);
  if (!main) return "";
  return [DL_TABLE_MARKER, `session_summary = ${toml(modelTableId(main))}`].join("\n");
}

/** What dl writes into Grok Build's config for a run. */
export interface GrokModelsInput {
  /** The service's origin (no /v1). */
  origin: string;
  /** The models the key may use, from /v1/models. */
  models: readonly FreeTierModel[];
  /** The account's plan, for the display names; null is Free. */
  plan?: string | null;
  /** The dl version for the CLI version header; the running one unless replaced (tests). */
  version?: string;
}

/** A TOML inline table of string pairs: `{ "a" = "b", "c" = "d" }`. */
export function tomlInlineTable(pairs: Record<string, string>): string {
  return `{ ${Object.entries(pairs).map(([key, value]) => `${toml(key)} = ${toml(value)}`).join(", ")} }`;
}

/**
 * The TOML blocks dl writes, one per model in planOrder (DeepSeek first), each preceded by
 * DL_TABLE_MARKER and separated by one blank line. String values are TOML basic strings;
 * `context_window` is a bare integer. No key is in here.
 */
export function dlModelTables(input: GrokModelsInput): string {
  return planOrder(input.models)
    .map((model) =>
      [
        DL_TABLE_MARKER,
        `[model.${modelTableId(model)}]`,
        `model = ${toml(canonicalModelId(model.id))}`,
        `base_url = ${toml(`${input.origin}/v1`)}`,
        `name = ${toml(planModelLabel(model, input.plan))}`,
        `env_key = ${toml(KEY_ENV)}`,
        `api_backend = ${toml("chat_completions")}`,
        `context_window = ${model.contextWindow}`,
        // So the service counts the request as Grok Build's (and knows which dl launched it).
        `extra_headers = ${tomlInlineTable(harnessHeaders(HARNESS, input.version))}`,
      ].join("\n"),
    )
    .join("\n\n");
}

/**
 * `text` without dl's pieces: a `[model.dl-…]` table is dl's only when DL_TABLE_MARKER is on
 * the line directly above its header (dl always writes it there), so a person's own `dl-*` table
 * with no marker survives byte for byte. A marked table's sub-tables (headers whose name starts
 * with the marked name plus ".") go with it, as does the marker line. Inside any `[models]` table,
 * a `session_summary = …` line is dl's only when DL_TABLE_MARKER is directly above it; both lines
 * go. A `[models]` header is dl's only when DL_TABLE_MARKER is directly above it: its marker line
 * always goes, and the header goes too when nothing of the person's is left in the table. Every
 * other byte of every other table, including `[models] default` and the person's own
 * `session_summary`, is left as it was. Trailing blank lines are trimmed and the result ends with
 * exactly one newline when anything remains. `removed` counts dl-owned pieces removed: model table
 * headers (parents and sub-tables), the `[models]` header dl created, and dl's session_summary
 * key line.
 */
export function withoutDlModels(text: string): { text: string; removed: number } {
  const lines = text.split("\n");
  const headers: Array<{ at: number; name: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const match = /^\s*\[([^\]]+)\]/.exec(lines[index]!);
    if (match) headers.push({ at: index, name: match[1]!.trim() });
  }
  const owned = new Set<string>();
  for (const header of headers) {
    if (!header.name.startsWith("model.dl-")) continue;
    if (header.at > 0 && lines[header.at - 1]!.trim() === DL_TABLE_MARKER) owned.add(header.name);
  }
  const parents = [...owned];
  const drop = new Set<number>();
  let removed = 0;
  for (let at = 0; at < headers.length; at++) {
    const header = headers[at]!;
    const isDl = owned.has(header.name) || parents.some((name) => header.name.startsWith(`${name}.`));
    if (!isDl) continue;
    removed++;
    const end = headers[at + 1]?.at ?? lines.length;
    for (let index = header.at; index < end; index++) drop.add(index);
    if (header.at > 0 && lines[header.at - 1]!.trim() === DL_TABLE_MARKER) drop.add(header.at - 1);
  }
  // dl's session_summary inside any [models] table: the line directly above it is the marker.
  for (let at = 0; at < headers.length; at++) {
    const header = headers[at]!;
    if (header.name !== "models") continue;
    const end = headers[at + 1]?.at ?? lines.length;
    for (let index = header.at + 1; index < end; index++) {
      if (!/^session_summary\s*=/.test(lines[index]!.trim())) continue;
      if (lines[index - 1]!.trim() !== DL_TABLE_MARKER) continue;
      drop.add(index);
      drop.add(index - 1);
      removed++;
    }
  }
  // A [models] header dl created: its marker line goes, and the header too when nothing of the
  // person's is left in the table.
  for (let at = 0; at < headers.length; at++) {
    const header = headers[at]!;
    if (header.name !== "models") continue;
    if (header.at === 0 || lines[header.at - 1]!.trim() !== DL_TABLE_MARKER) continue;
    drop.add(header.at - 1);
    const end = headers[at + 1]?.at ?? lines.length;
    let empty = true;
    for (let index = header.at + 1; index < end; index++) {
      if (drop.has(index)) continue;
      if (lines[index]!.trim() !== "") {
        empty = false;
        break;
      }
    }
    if (empty) {
      drop.add(header.at);
      removed++;
    }
  }
  const kept = lines.filter((_, index) => !drop.has(index));
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  return { text: kept.length > 0 ? `${kept.join("\n")}\n` : "", removed };
}

/**
 * The person's config with dl's tables replaced: their own tables and `[models] default` stay
 * exactly as they were, dl's `session_summary` goes inside their `[models]` table (or a
 * `[models]` table dl creates), then a blank line and dl's tables. A file that had only dl's
 * tables (or nothing) becomes just dl's tables plus a newline. Merging the same input twice is the
 * same text.
 */
export function mergeGrokConfig(existing: string, input: GrokModelsInput): string {
  const base = withoutDlModels(existing).text;
  const summary = dlSessionSummary(input.models);
  let summaryBase = base;
  if (summary !== "") {
    const lines = base.split("\n");
    const at = lines.findIndex((line) => {
      const match = /^\s*\[([^\]]+)\]/.exec(line);
      return match !== null && match[1]!.trim() === "models";
    });
    if (at >= 0) {
      lines.splice(at + 1, 0, ...summary.split("\n"));
      summaryBase = lines.join("\n");
    } else if (base === "") {
      summaryBase = `${DL_TABLE_MARKER}\n[models]\n${summary}\n`;
    } else {
      summaryBase = `${base}\n${DL_TABLE_MARKER}\n[models]\n${summary}\n`;
    }
  }
  const tables = dlModelTables(input);
  if (!tables) return summaryBase;
  return summaryBase ? `${summaryBase}\n${tables}\n` : `${tables}\n`;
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
 * Grok Build's arguments: `-m <default table>` first, unless the person picked a model themselves,
 * in which case their arguments are returned unchanged. The default table is DeepSeek's when the
 * list has it, else the first model's.
 */
export function grokArgs(args: readonly string[], models: readonly FreeTierModel[]): string[] {
  if (picksModel(args)) return [...args];
  const main = mainModel(models);
  if (!main) return [...args];
  return ["-m", modelTableId(main), ...args];
}

/** Grok Build's environment: the person's, plus the key under DL_GROK_API_KEY. */
export function grokEnv(parent: Env, key: string): Env {
  return { ...parent, [KEY_ENV]: key };
}

/** The line after dl grok sets up Grok Build: the plan's models, and how to switch. */
export function grokModelsLine(models: readonly FreeTierModel[], plan: string | null = null): string {
  return planModelsLine(planOrder(models).map((model) => planModelLabel(model, plan)), "switch with /model");
}

/** How writeGrokConfig is told whether to keep a first-change backup. */
export interface GrokWriteOptions {
  /** Copy the file to `<path>.dl-backup` before writing (only when it existed). */
  backup?: boolean;
  /** Whether the file existed before this run. */
  existed?: boolean;
}

/**
 * Writes `text` to `path` atomically (a 0600 temp file renamed over it), creating the folder.
 * On the first change of an existing file, copies it once to `<path>.dl-backup` (COPYFILE_EXCL;
 * an existing backup is fine). Returns an error message, or undefined; never throws.
 */
export async function writeGrokConfig(path: string, text: string, options: GrokWriteOptions = {}): Promise<string | undefined> {
  try {
    await mkdir(dirname(path), { recursive: true });
    if (options.backup && options.existed) {
      await copyFile(path, `${path}${GROK_TABLES_BACKUP_SUFFIX}`, fsConstants.COPYFILE_EXCL).catch((error: unknown) => {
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

/** How setGrokModels identifies this run in the config's run registry. */
export interface GrokRunOptions {
  /** The run's id, a folder under `<config dir>/.dl-grok/runs/`; the pid by default. */
  runId?: string;
}

/** The folder of run dirs for a config: `<dir>/.dl-grok/runs`. */
function grokRunsDir(path: string): string {
  return join(dirname(path), ".dl-grok", "runs");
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
async function pruneGrokRuns(runsDir: string, keep?: string): Promise<void> {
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

/** The run dirs still in the registry after this run's own dir is gone. */
async function remainingGrokRuns(runsDir: string): Promise<number> {
  try {
    const entries = await readdir(runsDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

/**
 * Writes dl's model tables into Grok Build's config for this run. Reads the file (missing means
 * empty; unreadable is an error), merges, and writes only when the text differs. A run registry
 * under the config's folder (`<dir>/.dl-grok/runs/<runId>/`) keeps overlapping runs from restoring
 * the file while another live run still needs dl's tables. `cleanup` removes this run's dir, prunes
 * dead runs, and only when no run is left re-reads the file and writes it back without dl's tables
 * (no backup), deleting it again when it didn't exist before and nothing else is left. Nothing
 * changed and nothing of dl's in the file means no cleanup.
 */
export async function setGrokModels(
  path: string,
  input: GrokModelsInput,
  options: GrokRunOptions = {},
): Promise<{ error: string } | { cleanup?: () => Promise<void> }> {
  const runId = options.runId ?? String(process.pid);
  const runsDir = grokRunsDir(path);
  const runDir = join(runsDir, runId);
  // A registry failure must not stop grok: without it, cleanup always restores (the old behavior).
  let registry = false;
  try {
    await mkdir(runDir, { recursive: true });
    await pruneGrokRuns(runsDir, runId);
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
  const before = existing ?? "";
  const merged = mergeGrokConfig(before, input);
  // Tables a crashed run left behind are dl's too: clean them even when the text wouldn't change.
  const leftovers = withoutDlModels(before).removed > 0;
  if (merged === before && !leftovers) {
    // No cleanup is returned, so this run's dir must not be left behind.
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    return {};
  }
  if (merged !== before) {
    const problem = await writeGrokConfig(path, merged, { backup: true, existed: existing !== undefined });
    if (problem) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { error: problem };
    }
  }
  const cleanup = async () => {
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    if (registry) {
      await pruneGrokRuns(runsDir);
      // Another live run still needs dl's tables: leave the file alone.
      if ((await remainingGrokRuns(runsDir)) > 0) return;
    }
    let now: string;
    try {
      now = await readFile(path, "utf8");
    } catch {
      return;
    }
    const restored = withoutDlModels(now).text;
    if (existing === undefined && restored === "") {
      await rm(path, { force: true });
      return;
    }
    await writeGrokConfig(path, restored, { backup: false, existed: true });
  };
  return { cleanup };
}

/** What dl grok needs from the shared flow, plus where Grok Build's config is. */
export interface GrokDeps extends LaunchDeps {
  /** Grok Build's config file; ~/.grok/config.toml (HOME from the environment) unless replaced. */
  grokConfig?: string;
}

/** The launch spec for Grok Build: dl's tables in its config for this run, the key in its environment. */
export function grokLaunch(deps: GrokDeps = {}): HarnessLaunch {
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return {
    harness: HARNESS,
    command: "dl grok",
    product: "Grok Build",
    sessionPrefix: "dl-grok",
    // ENG-1090: Grok Build reads its key once at start; a per-run proxy (proxy.ts createRunProxy) holds the harness key so a refused refresh re-mints without a restart.
    runProxy: true,
    missing: `${GROK_INSTALL}\n\n  or on Windows (PowerShell): ${GROK_INSTALL_POWERSHELL}`,
    binaries: { posix: ["grok"], win32: ["grok.exe", "grok.cmd", "grok"] },
    prepare: async ({ env, args, origin, key, plan: planPromise, tryKey }) => {
      const [listed, plan] = await Promise.all([freeTierModels(call, origin, key), planPromise()]);
      // A try key serves DeepSeek alone (402 try_model_limited for any other model).
      const only = tryKey ? (deps.deepseekOnly ?? deepseekOnly)(listed) : listed;
      const models = tryKey && only.length === 0 ? FREE_TIER_MODELS : only;
      // A try key reads Free-like ("dl / DeepSeek V4.1 Flash 1214 (Free)"): no paid-plan copy.
      const effectivePlan = tryKey ? null : plan;
      const path = deps.grokConfig ?? grokConfigPath(env);
      const written = await setGrokModels(path, { origin, models, plan: effectivePlan });
      if ("error" in written) return { error: written.error };
      return {
        env: grokEnv(env, key),
        args: grokArgs(args, models),
        removed: [],
        models: grokModelsLine(models, effectivePlan),
        ...(written.cleanup ? { cleanup: written.cleanup, notes: [`Wrote dl's model tables to ${path} for this run; they're removed when dl grok exits.`] } : {}),
      };
    },
  };
}

/** `dl grok [args...]`: Grok Build on the person's dl plan. */
export async function grokCommand(args: string[], io: LaunchIO, deps: GrokDeps = {}): Promise<number> {
  return launchHarness(grokLaunch(deps), args, io, deps);
}

/** What removeGrokSetupQuietly did. */
export interface GrokSetupRemoval {
  /** dl-owned pieces taken out of the config (table headers, dl's session_summary). */
  removed: number;
  /** The config file was deleted because nothing but dl's content was in it. */
  fileRemoved: boolean;
  /** config.toml.dl-backup was removed. */
  backupRemoved: boolean;
  /** The .dl-grok run registry was removed. */
  registryRemoved: boolean;
  /** The config was missing, so dl's backup of the person's original was copied back to it. */
  restoredBackup?: boolean;
  /** A message when a config it could read and restore couldn't be written, or a warning. */
  problem?: string;
}

/**
 * Takes dl out of Grok Build's own config (`dl uninstall`): removes only dl-marked pieces
 * (`withoutDlModels`), deletes the config when nothing else is left, and prunes the run registry.
 * dl's first-change backup is deleted after a confirmed restore of a present config, or after the
 * backup itself was copied back to a missing config (the target then holds those exact bytes).
 * Never throws; a failed write or a backup left in place is reported.
 */
export async function removeGrokSetupQuietly(
  deps: { env?: Env; grokConfig?: string } = {},
): Promise<GrokSetupRemoval> {
  const env = deps.env ?? process.env;
  const path = deps.grokConfig ?? grokConfigPath(env);
  const none: GrokSetupRemoval = { removed: 0, fileRemoved: false, backupRemoved: false, registryRemoved: false };
  const backupPath = `${path}${GROK_TABLES_BACKUP_SUFFIX}`;
  let existing: string | undefined;
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ...none, problem: `couldn't read ${path}: ${(error as Error).message}` };
    }
  }

  let removed = 0;
  let fileRemoved = false;
  let restoredBackup = false;
  let problem: string | undefined;
  if (existing !== undefined) {
    const result = withoutDlModels(existing);
    removed = result.removed;
    if (removed > 0) {
      if (result.text === "") {
        try { await rm(path, { force: true }); fileRemoved = true; } catch (error) {
          return { ...none, removed, problem: `couldn't remove ${path}: ${(error as Error).message}` };
        }
      } else {
        const writeProblem = await writeGrokConfig(path, result.text, { backup: false, existed: true });
        if (writeProblem) return { ...none, removed, problem: writeProblem };
      }
    } else if (existsSync(backupPath)) {
      // Nothing of dl's to take out, so the backup is the person's only copy: leave it.
      problem = `${path} has no dl content; left its backup ${backupPath} in place.`;
    }
  } else if (existsSync(backupPath)) {
    // The config is gone but dl's backup of the person's original is still there: put it back.
    try {
      await copyFile(backupPath, path, fsConstants.COPYFILE_EXCL);
      restoredBackup = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        problem = `couldn't restore ${path} from ${backupPath}: ${(error as Error).message}`;
      }
      // EEXIST: something appeared at path meanwhile; leave both alone.
    }
  }

  // Only a confirmed restore (of a present config, or of the backup itself) lets dl delete it.
  // On the fileRemoved path the backup is dl's first-change copy of a file that held only dl's
  // content, so it was empty/whitespace: deleting it loses no person's bytes.
  const restored = existing !== undefined && removed > 0 && problem === undefined;
  const backupRemoved = (restored || (restoredBackup && problem === undefined)) && existsSync(backupPath) &&
    (await rm(backupPath, { force: true }).then(() => true, () => false));
  const registry = join(dirname(path), ".dl-grok");
  const registryRemoved = existsSync(registry) &&
    (await rm(registry, { recursive: true, force: true }).then(() => true, () => false));
  return {
    removed,
    fileRemoved,
    backupRemoved,
    registryRemoved,
    ...(restoredBackup ? { restoredBackup } : {}),
    ...(problem ? { problem } : {}),
  };
}
