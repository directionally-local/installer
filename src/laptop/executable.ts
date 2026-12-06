import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";

type Env = Record<string, string | undefined>;

/** Windows' default executable extensions, used when PATHEXT isn't set. */
export const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * The file names to look for when resolving `name` on PATH. POSIX has one: the name itself.
 * Windows tries each PATHEXT extension first (keeping the extension's case), then the bare name.
 * A name that already carries one of those extensions is used as-is.
 */
export function executableNames(name: string, platform: NodeJS.Platform, pathext?: string): string[] {
  if (platform !== "win32") return [name];
  const extensions = (pathext ?? DEFAULT_PATHEXT)
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
  const lower = name.toLowerCase();
  if (extensions.some((extension) => lower.endsWith(extension.toLowerCase()))) return [name];
  return [...new Set([...extensions.map((extension) => name + extension), name])];
}

/**
 * The first of `names` on PATH, or undefined. Each name is expanded for the platform
 * (executableNames) and probed with X_OK, as dl has always done.
 */
export async function onPath(names: string[], env: Env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      for (const candidate of executableNames(name, platform, env.PATHEXT)) {
        const path = join(dir, candidate);
        if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
      }
    }
  }
  return undefined;
}

/** How to start an agent: the command, its arguments, and whether cmd.exe should get them verbatim. */
export interface AgentSpawn {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Quotes one argument for cmd.exe. Safe characters pass through; anything else is wrapped in
 * double quotes with embedded quotes doubled. Arguments are handed to cmd.exe verbatim, so
 * passing untrusted arguments through a .cmd shim is out of scope.
 * Note: %VAR% inside an argument is still expanded by cmd even inside quotes, so this is not a
 * general-purpose escaper.
 */
function quoteForCmd(argument: string): string {
  if (argument === "") return '""';
  if (/^[A-Za-z0-9_\-.:\\/+=@,]+$/.test(argument)) return argument;
  return `"${argument.replace(/"/g, '""')}"`;
}

/**
 * How to spawn `command` on `platform`. On Windows a .cmd/.bat shim can't be spawned directly
 * (Node refuses without a shell), so it runs through cmd.exe /d /s /c with the arguments quoted
 * for cmd. Everything else is spawned as-is.
 */
export function agentSpawn(command: string, args: string[], platform: NodeJS.Platform, env: Env = process.env): AgentSpawn {
  if (platform !== "win32") return { command, args };
  const lower = command.toLowerCase();
  if (!lower.endsWith(".cmd") && !lower.endsWith(".bat")) return { command, args };
  const cmdLine = `${quoteForCmd(command)}${args.length ? ` ${args.map(quoteForCmd).join(" ")}` : ""}`;
  return {
    command: env.ComSpec || process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    windowsVerbatimArguments: true,
  };
}
