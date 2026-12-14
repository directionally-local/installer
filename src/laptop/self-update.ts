import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { updateCommand } from "../install-method.js";
import { palette } from "../ui.js";
import { compareSemver, dlVersion, pinnedAutopilotVersion } from "../versions.js";
import { autopilotHome, downloadedAutopilotVersion, ownAutopilot, pathAutopilotVersion } from "./autopilot.js";
import { autopilotSpec, npmInstall } from "./autopilot-install.js";
import type { UpdateIO } from "./update.js";

/**
 * `dl update` with no place named: dl itself first, then the Autopilot it pins.
 *
 * It asks npm for the newest dl. When there is one, it runs the installer for how this dl was
 * installed (updateCommand() is the same choice, as a line to copy), without asking, and then
 * hands over to the new dl, which checks its own pinned Autopilot and updates the default
 * place. When dl is current it does that check here: a missing or different bundled Autopilot
 * means dl is reinstalled at its own version, which brings the pinned one back.
 *
 * Every "update dl" hint says DL_UPDATE, so there's one command to remember.
 */

/** What every "update dl" hint says, and what Autopilot is told dl's update command is. */
export const DL_UPDATE = "dl update";

/** Set for the new dl after an update, so it goes straight to the Autopilot and the place. */
export const SELF_DONE_ENV = "DL_UPDATE_SELF_DONE";

/** The install script as it ships in dl's own package (package.json "files"), beside package.json. */
const SHIPPED_SCRIPT = "install.sh";
const REGISTRY_LATEST = "https://registry.npmjs.org/directionallylocal/latest";
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** How many of the installer's last lines a failure shows. */
const TAIL = 15;

/** npm's `latest` dl. Throws with what went wrong: the registry error is part of the message. */
export async function latestDlVersion(fetcher: typeof fetch = fetch, timeoutMs = 5_000): Promise<string> {
  let response: Response;
  try {
    response = await fetcher(REGISTRY_LATEST, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new Error(name === "TimeoutError" || name === "AbortError" ? `npm didn't answer in ${Math.round(timeoutMs / 1000)} s` : `couldn't reach npm (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!response.ok) throw new Error(`npm answered ${response.status}`);
  let version: unknown;
  try {
    version = ((await response.json()) as { version?: unknown }).version;
  } catch {
    throw new Error("npm's answer wasn't JSON");
  }
  if (typeof version !== "string" || !EXACT_VERSION.test(version)) throw new Error("npm's answer had no version");
  return version;
}

/** How long a check for a newer dl is good for: once a day. */
const AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How long an install that couldn't write (a global npm prefix without sudo) is left alone. */
export const PERMISSION_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;

/** How old an install lock has to be before another launch takes it over. */
const LOCK_STALE_MS = 10 * 60 * 1000;

/** Whether an installer's output shows it couldn't write (a global npm prefix without sudo, a read-only install). */
export function permissionFailure(output: readonly string[]): boolean {
  return output.some((line) => /EACCES|EPERM|permission denied|read-only file system/i.test(line));
}

/** Where the daily check's result is kept: $XDG_CONFIG_HOME/dl/auto-update.json, or ~/.config/dl/auto-update.json. */
export function autoUpdateStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(config, "dl", "auto-update.json");
}

interface AutoUpdateState {
  checkedAt: number;
  /** The version npm gave; absent when that check failed. */
  latest?: string;
  /** An install that couldn't write is left alone until then (epoch ms). */
  failedUntil?: number;
}

export interface AutoUpdateDeps {
  current: string;
  latest: () => Promise<string>;
  /** Runs the installer; its exit code and the lines it printed. */
  install: () => Promise<{ code: number; output: readonly string[] }>;
  io: UpdateIO;
  now?: () => number;
  stateFile?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Checks npm for a newer dl at most once a day, and installs it before an agent starts.
 *
 * The check's result is kept in a small state file, so a run within 24 hours of the last
 * check — successful or not — doesn't ask npm again. `DL_NO_AUTO_UPDATE=1` and CI turn it off. A state
 * file that can't be read or written is ignored: it only means the next run checks again.
 * Never throws; a failed check or install is reported as "failed".
 */
export async function autoUpdate(deps: AutoUpdateDeps): Promise<"updated" | "current" | "skipped" | "failed"> {
  const env = deps.env ?? process.env;
  if (on(env.DL_NO_AUTO_UPDATE) || on(env.CI)) return "skipped";
  const now = deps.now ?? Date.now;
  const stateFile = deps.stateFile ?? autoUpdateStateFile(env);
  const state = readAutoUpdateState(stateFile);
  // A permission failure is left alone for a week: the same install would fail the same way.
  if (state?.failedUntil !== undefined && now() < state.failedUntil) return "skipped";
  if (state && now() - state.checkedAt < AUTO_UPDATE_INTERVAL_MS) return "skipped";
  let latest: string;
  try {
    latest = await deps.latest();
  } catch {
    // Remember the attempt, not a version: an offline laptop would otherwise pay the check's
    // timeout on every launch. It is tried again after the interval, like a successful check.
    writeAutoUpdateState(stateFile, { checkedAt: now(), ...(state?.latest ? { latest: state.latest } : {}) });
    return "failed";
  }
  writeAutoUpdateState(stateFile, { checkedAt: now(), latest });
  let newer: boolean;
  try {
    newer = compareSemver(deps.current, latest) < 0;
  } catch {
    return "failed";
  }
  if (!newer) return "current";
  // Two launches at once would both run the installer; the second one waits for the next launch.
  const lockFile = `${stateFile}.lock`;
  if (!takeLock(lockFile, now)) return "skipped";
  let result: { code: number; output: readonly string[] };
  try {
    result = await deps.install();
  } catch {
    return "failed";
  } finally {
    try {
      unlinkSync(lockFile);
    } catch {
      // Already gone: nothing to release.
    }
  }
  const failedUntil = result.code !== 0 && permissionFailure(result.output) ? now() + PERMISSION_BACKOFF_MS : undefined;
  writeAutoUpdateState(stateFile, { checkedAt: now(), latest, ...(failedUntil === undefined ? {} : { failedUntil }) });
  return result.code === 0 ? "updated" : "failed";
}

/** A switch that's on unless it's unset or says 0/false: CI=false and CI=0 aren't CI. */
function on(value: string | undefined): boolean {
  const text = value?.trim();
  return text !== undefined && text !== "" && !/^(0|false)$/i.test(text);
}

/**
 * Takes the install lock, so two launches don't both run the installer. False when another
 * launch holds a fresh one; a lock older than ten minutes is taken over. A lock that can't be
 * made for another reason is ignored: the install goes ahead unlocked.
 */
function takeLock(path: string, now: () => number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, "wx"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return true;
      try {
        if (now() - statSync(path).mtimeMs < LOCK_STALE_MS) return false;
        unlinkSync(path);
      } catch {
        return true;
      }
    }
  }
  return false;
}

function readAutoUpdateState(path: string): AutoUpdateState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { checkedAt?: unknown; latest?: unknown; failedUntil?: unknown };
    if (typeof parsed.checkedAt !== "number" || !Number.isFinite(parsed.checkedAt)) return undefined;
    if (parsed.latest !== undefined && typeof parsed.latest !== "string") return undefined;
    return {
      checkedAt: parsed.checkedAt,
      ...(typeof parsed.latest === "string" ? { latest: parsed.latest } : {}),
      ...(typeof parsed.failedUntil === "number" && Number.isFinite(parsed.failedUntil) ? { failedUntil: parsed.failedUntil } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeAutoUpdateState(path: string, state: AutoUpdateState): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state)}\n`);
  } catch {
    // A state file that can't be written only means the next run checks again.
  }
}

/**
 * The newest dl a daily check has seen: the `latest` in the state autoUpdate writes, or undefined
 * when there's no usable state. A local file read, never a request, and never a throw: `dl
 * --version` must print whether or not npm was reachable the last time anything checked.
 */
export function cachedLatestDlVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const state = readAutoUpdateState(autoUpdateStateFile(env));
  return state?.latest !== undefined && EXACT_VERSION.test(state.latest) ? state.latest : undefined;
}

/** ` (latest <cached>)` when the cached dl is newer than this one, else "": the rest of `dl --version`'s line. */
export function latestNote(installed: string, cached: string | undefined): string {
  if (cached === undefined || !EXACT_VERSION.test(cached)) return "";
  try {
    return compareSemver(installed, cached) < 0 ? ` (latest ${cached})` : "";
  } catch {
    return "";
  }
}

/**
 * `dl --version`'s line: the installed version, and the cached latest when it's newer. The cache
 * is only read at a terminal and outside CI, so piped output and scripts keep getting just the
 * version. Never blocks and never fails: a missing or unreadable cache means the plain version.
 */
export function versionLine(deps: { installed?: string; terminal?: boolean; env?: NodeJS.ProcessEnv } = {}): string {
  const env = deps.env ?? process.env;
  const installed = deps.installed ?? dlVersion();
  if (!(deps.terminal ?? process.stdout.isTTY === true) || on(env.CI)) return installed;
  let cached: string | undefined;
  try {
    cached = cachedLatestDlVersion(env);
  } catch {
    return installed;
  }
  return `${installed}${latestNote(installed, cached)}`;
}

/** One installer run: a command, its arguments and environment, and the script for its stdin. */
export interface InstallerRun {
  command: string;
  args: string[];
  /** Added to dl's own environment. */
  env: Record<string, string>;
  /** Fetch the install script and pipe it to the command's stdin. */
  script: boolean;
  /** Where the install script is. */
  url?: string;
  /** What the person would type, for the failure message. */
  display: string;
}

/** The install script's home from dl's package directory: DL_HOME/dl/lib/node_modules/directionallylocal. */
export function scriptHome(packageRoot: string): string | undefined {
  return packageRoot.match(/^(.*)\/dl\/lib\/node_modules\/directionallylocal\/?$/)?.[1];
}

/**
 * The installer that puts `version` in place, from updateCommand() (the line every hint used
 * to print, chosen by install method), so `dl update` runs what the person would have typed:
 *   `npm install -g directionallylocal`  npm, at that exact version
 *   `curl … | sh`        the install script as this user (root too), into this dl's own DL_HOME, without
 *                        starting dl afterwards or touching the shell's startup file
 *   `curl … | sudo sh`   the install script as root (through sudo unless already root, with
 *                        the environment on sudo's command line, as sudo drops it). On a server
 *                        it runs `dl up`, which installs the server's pinned Autopilot and Hotcell.
 * DL_VERSION pins the script to `version` either way. The script itself is the one this dl's
 * package shipped with (shippedInstallScript), not one downloaded now: it came with dl from npm
 * (with provenance) or in the bundle checked against its SHA-256, and it checks what it
 * downloads (the bundle against dl-bundles.txt, or npm). `url` is only for the line to type by hand.
 */
export function installerFor(command: string, version: string, facts: { uid: number | undefined; packageRoot: string }): InstallerRun {
  if (/^npm (install|i) -g directionallylocal(@\S*)?$/.test(command.trim())) {
    const spec = `directionallylocal@${version}`;
    return { command: "npm", args: ["install", "-g", "--no-audit", "--no-fund", spec], env: {}, script: false, display: `npm install -g ${spec}` };
  }
  const piped = command.trim().match(/^curl -fsSL (\S+) \| (sudo )?sh$/);
  if (!piped) throw new Error(`don't know how to run "${command}"`);
  const url = piped[1]!;
  if (piped[2]) {
    const env = { DL_VERSION: version };
    if (facts.uid === 0) return { command: "sh", args: ["-s"], env, script: true, url, display: `curl -fsSL ${url} | DL_VERSION=${version} sh` };
    return {
      command: "sudo",
      args: ["env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), "sh", "-s"],
      env: {},
      script: true,
      url,
      display: `curl -fsSL ${url} | sudo DL_VERSION=${version} sh`,
    };
  }
  const home = scriptHome(facts.packageRoot);
  // DL_MODE=laptop: it's this copy in DL_HOME that's updated, even on a machine dl up also set up.
  const env: Record<string, string> = {
    DL_MODE: "laptop",
    DL_VERSION: version,
    DL_NO_START: "1",
    DL_NO_MODIFY_PATH: "1",
    ...(home ? { DL_HOME: home } : {}),
  };
  return { command: "sh", args: ["-s"], env, script: true, url, display: `curl -fsSL ${url} | DL_VERSION=${version} sh` };
}

/**
 * The install script this dl was installed with: install.sh in its own package directory.
 * `dl update` used to fetch https://dl.new/install.sh and run it after checking only for "#!",
 * so whoever could change that response ran code here (as root on a server). Running the copy
 * that came with dl needs no new trust: it's as verified as dl itself.
 */
export function shippedInstallScript(packageRoot: string): string {
  const path = join(packageRoot, SHIPPED_SCRIPT);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${path} is missing (${error instanceof Error ? error.message : String(error)}); reinstall dl`);
  }
  if (!text.startsWith("#!")) throw new Error(`${path} isn't the install script; reinstall dl`);
  return text;
}

/** Runs an installer, each line of its output to `line`; resolves with its exit code. */
export type InstallerRunner = (run: InstallerRun & { input?: string }, line: (text: string) => void) => Promise<number>;

const realRunner: InstallerRunner = (run, line) =>
  new Promise((resolve) => {
    const child = spawn(run.command, run.args, {
      env: { ...process.env, ...run.env },
      // The script comes on stdin; a prompt (sudo's password, dl up on a server) uses the terminal.
      stdio: [run.input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
    });
    for (const stream of [child.stdout!, child.stderr!]) {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop() ?? "";
        for (const text of lines) line(text);
      });
      stream.on("end", () => { if (rest) line(rest); });
    }
    if (run.input !== undefined) {
      child.stdin!.on("error", () => {});
      child.stdin!.end(run.input);
    }
    child.on("error", (error) => {
      line(`${run.command}: ${error.message}`);
      resolve(127);
    });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });

/** Runs the new dl (`dl update` again, told dl is done), with the terminal; resolves with its exit code. */
const realRerun = (args: string[], packageRoot: string): Promise<number> => {
  const home = scriptHome(packageRoot);
  const wrapper = home ? join(home, "bin", "dl") : undefined;
  const [command, prefix] = wrapper && existsSync(wrapper) ? [wrapper, []] : [process.execPath, [process.argv[1] ?? join(packageRoot, "bin", "directionallylocal.mjs")]];
  return new Promise((resolve) => {
    const child = spawn(command, [...prefix, "update", ...args], { stdio: "inherit", env: { ...process.env, [SELF_DONE_ENV]: "1" } });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
};

/** Where `dl update` with no NAME goes after dl: the default place, nothing, or why not. */
export type DefaultPlace =
  | { kind: "none" }
  | { kind: "place"; name: string; updatable: boolean }
  | { kind: "unclear"; message: string };

export interface DlUpdateDeps {
  io: UpdateIO;
  /** `--check`: only say whether there's a newer dl. */
  check?: boolean;
  /** `--wait`, passed on to the place's update. */
  wait?: boolean;
  /** This run is the new dl, after an update: dl is done. Defaults to DL_UPDATE_SELF_DONE. */
  selfDone?: boolean;
  /** The command that updates this dl, as a hint would print it; updateCommand() by default. */
  command?: string;
  current?: string;
  uid?: number | undefined;
  packageRoot?: string;
  latest?: () => Promise<string>;
  /** The install script to run: the one in dl's package directory (shippedInstallScript) by default. */
  readScript?: (packageRoot: string) => string;
  runInstaller?: InstallerRunner;
  /** Runs the new dl's `dl update` (with these arguments) once dl is updated. */
  rerun?: (args: string[]) => Promise<number>;
  /** The installed dl's version and pinned Autopilot, read from disk after an update. */
  installedPins?: () => { version: string; autopilot: string | undefined } | undefined;
  /** The Autopilot installed for dl (bundled or downloaded; undefined when none), and the one dl pins. */
  bundledAutopilot?: () => string | undefined;
  /** Downloads this Autopilot version into dl's home; resolves to an error message, or undefined. */
  downloadAutopilot?: (version: string) => Promise<string | undefined>;
  /** The version of the Autopilot dl downloaded into its home (undefined when none): what a download is checked by. */
  downloadedAutopilot?: () => string | undefined;
  /** The version of an `autopilot` on PATH (undefined when none): only for a note after a download. */
  pathAutopilot?: () => Promise<string | undefined>;
  pinnedAutopilot?: () => string;
  /** The place `dl update` with no NAME updates, and updating it (today's `dl update [NAME]`). */
  defaultPlace?: () => Promise<DefaultPlace>;
  updatePlace?: (args: string[]) => Promise<number>;
}

/** `dl update [--check] [--wait]` with no NAME: dl, then its pinned Autopilot, then the default place. */
export async function dlUpdate(deps: DlUpdateDeps): Promise<number> {
  const c = palette(deps.io.color === true);
  const current = deps.current ?? dlVersion();
  const selfDone = deps.selfDone ?? process.env[SELF_DONE_ENV] === "1";
  let checkFailed = false;

  if (!selfDone) {
    let latest: string | undefined;
    try {
      latest = await (deps.latest ?? (() => latestDlVersion()))();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (deps.check) {
        deps.io.err(`  ${c.red("✗")} Couldn't check for a newer dl: ${why}.\n`);
        return 1;
      }
      deps.io.err(`  ${c.yellow("!")} Couldn't check for a newer dl: ${why}. Checking this one's Autopilot.\n`);
      checkFailed = true;
    }
    if (latest !== undefined) {
      const newer = compareSemver(current, latest) < 0;
      if (deps.check) {
        deps.io.out(newer ? `  dl ${latest} is out (this is ${current}). Update: ${c.bold(DL_UPDATE)}\n` : `  dl ${current} is up to date.\n`);
        return 0;
      }
      if (!newer) {
        deps.io.out(`  dl ${current} is up to date.\n`);
      } else {
        deps.io.out(`  ${c.bold(`Updating dl ${current} → ${latest}`)}\n`);
        const code = await install(latest, deps, c);
        if (code !== 0) return code;
        deps.io.out(`  ${c.green("✓")} dl ${latest} is installed.\n`);
        // A place to update: the new dl does that, with its own code and pins. Otherwise the
        // new dl's pinned Autopilot is checked here, from its package.json on disk, so this
        // doesn't depend on what the new dl's own `dl update` does.
        const place = await (deps.defaultPlace ?? noPlace)();
        if (place.kind === "place" && place.updatable) {
          const packageRoot = deps.packageRoot ?? defaultPackageRoot();
          return (deps.rerun ?? ((args) => realRerun(args, packageRoot)))(deps.wait ? ["--wait"] : []);
        }
        const installed = (deps.installedPins ?? (() => installedPins(deps.packageRoot ?? defaultPackageRoot())))();
        return afterDl(installed?.version ?? latest, installed?.autopilot, false, place, deps, c);
      }
    }
  }

  const place = await (deps.defaultPlace ?? noPlace)();
  const code = await afterDl(current, (deps.pinnedAutopilot ?? pinnedAutopilotVersion)(), !selfDone, place, deps, c);
  return code !== 0 ? code : checkFailed ? 1 : 0;
}

const noPlace = async (): Promise<DefaultPlace> => ({ kind: "none" });

/** dl's version and pinned Autopilot, read from its package.json now (after an update, the new one's). */
function installedPins(packageRoot: string): { version: string; autopilot: string | undefined } | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: unknown; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    if (typeof pkg.version !== "string") return undefined;
    // A devDependency since Autopilot became optional; a dependency before.
    const pin = pkg.devDependencies?.["autopilot-ai"] ?? pkg.dependencies?.["autopilot-ai"];
    return { version: pkg.version, autopilot: typeof pin === "string" ? pin : undefined };
  } catch {
    return undefined;
  }
}

/**
 * Autopilot is optional: when it isn't installed, that's fine (`dl autopilot` downloads it).
 * When it is, it's brought to the version dl pins (downloaded again into dl's home,
 * autopilot-install.ts); then the default place, as `dl update` always did.
 */
async function afterDl(
  current: string,
  pinned: string | undefined,
  _reinstall: boolean,
  place: DefaultPlace,
  deps: DlUpdateDeps,
  c: ReturnType<typeof palette>,
): Promise<number> {
  const env = process.env;
  // dl's own Autopilot as the given pin ranks them: after an update, this process is the old dl,
  // whose own pin may match an old global autopilot-ai that dl no longer runs.
  const installedNow = deps.bundledAutopilot ?? (() => ownAutopilot(pinned === undefined ? { env } : { env, pin: pinned })?.version);
  const installed = installedNow();
  if (!installed) {
    deps.io.out(`  ${c.dim("· Autopilot isn't installed. It's optional: dl autopilot downloads it.")}\n`);
  } else if (pinned === undefined || installed === pinned) {
    deps.io.out(`  ${c.green("✓")} Autopilot ${installed} is installed${pinned === undefined ? "" : ` ${c.dim(`(the one dl ${current} pins)`)}`}.\n`);
  } else {
    deps.io.out(`  ${c.yellow("!")} dl ${current} pins Autopilot ${pinned}, and ${installed} is installed. Downloading ${pinned}.\n`);
    const failure = await (deps.downloadAutopilot ?? ((version: string) => npmInstall(autopilotSpec(env, version), autopilotHome(env), env)))(pinned);
    // Checked by the copy just downloaded into dl's home (the one dl runs), never by an
    // `autopilot` elsewhere on PATH.
    const after = (deps.downloadedAutopilot ?? (() => downloadedAutopilotVersion(env)))();
    if (failure || after !== pinned) {
      deps.io.err(`  ${c.red("✗")} Couldn't update Autopilot to ${pinned}${failure ? `: ${failure}` : after ? ` (found ${after})` : ""}.\n`);
      return 1;
    }
    deps.io.out(`  ${c.green("✓")} Autopilot ${pinned} is installed.\n`);
    const onPath = await (deps.pathAutopilot ?? (() => pathAutopilotVersion(env)))().catch(() => undefined);
    if (onPath !== undefined && onPath !== pinned) {
      let which = "Another";
      try {
        if (compareSemver(onPath, pinned) < 0) which = "An older";
      } catch {
        // not a version: "Another"
      }
      deps.io.out(`  ${c.dim(`· ${which} Autopilot (${onPath}) is also on your PATH; dl uses its own copy.`)}\n`);
    }
  }

  if (place.kind === "unclear") {
    deps.io.out(`  ${c.dim(`${place.message.replace(/\.?$/, ".")} To update one: dl update NAME`)}\n`);
  } else if (place.kind === "place" && !place.updatable) {
    deps.io.out(`  ${c.dim(`${place.name} wasn't set up by this laptop; on that server: sudo dl up`)}\n`);
  } else if (place.kind === "place" && deps.updatePlace) {
    return deps.updatePlace(deps.wait ? [place.name, "--wait"] : [place.name]);
  }
  return 0;
}

/** Runs the installer for `version`, streaming its lines; on failure, says so with its last lines. */
async function install(version: string, deps: DlUpdateDeps, c: ReturnType<typeof palette>): Promise<number> {
  const command = deps.command ?? updateCommand();
  let run: InstallerRun;
  try {
    run = installerFor(command, version, { uid: "uid" in deps ? deps.uid : process.getuid?.(), packageRoot: deps.packageRoot ?? defaultPackageRoot() });
  } catch (error) {
    deps.io.err(`  ${c.red("✗")} Can't update dl here: ${error instanceof Error ? error.message : String(error)}.\n`);
    return 1;
  }
  let input: string | undefined;
  if (run.script) {
    try {
      input = (deps.readScript ?? shippedInstallScript)(deps.packageRoot ?? defaultPackageRoot());
    } catch (error) {
      deps.io.err(`  ${c.red("✗")} Couldn't get the install script: ${error instanceof Error ? error.message : String(error)}.\n    By hand: ${run.display}\n`);
      return 1;
    }
  }
  const tail: string[] = [];
  const code = await (deps.runInstaller ?? realRunner)({ ...run, ...(input === undefined ? {} : { input }) }, (text) => {
    if (!text.trim()) return;
    tail.push(text);
    if (tail.length > TAIL) tail.shift();
    deps.io.out(`    ${c.dim(text)}\n`);
  });
  if (code !== 0) {
    deps.io.err(`\n  ${c.red("✗")} Updating dl to ${version} failed (${run.command} exited with ${code}). Its last lines:\n`);
    for (const text of tail) deps.io.err(`    ${text}\n`);
    deps.io.err(`  By hand: ${run.display}\n\n`);
    return code;
  }
  return 0;
}

function defaultPackageRoot(): string {
  return dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));
}
