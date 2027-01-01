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
  /** Set when the command line can't be handed to the child safely (a .cmd shim and an argument with %): do not spawn. */
  refused?: string;
}

/**
 * Quotes one argument for the command line cmd.exe /s /c executes: the standard CommandLineToArgvW
 * rules every C runtime program (node, the .cmd shim's batch wrapper, the agent CLI) undoes, so
 * spaces, embedded quotes and backslashes arrive unchanged.
 */
function quoteForCmd(argument: string): string {
  if (argument === "") return '""';
  if (/^[A-Za-z0-9_\-.:\\/+=@,]+$/.test(argument)) return argument;
  // Backslashes are literal except before a quote: double them there, and at the end so the
  // closing quote isn't escaped. Then escape each quote so the runtime reads it as a literal.
  const quoted = argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${quoted}"`;
}

/**
 * How to spawn `command` on `platform`. On Windows a .cmd/.bat shim can't be spawned directly
 * (Node refuses without a shell), so it runs through cmd.exe /d /s /c with the arguments quoted
 * for cmd. Everything else is spawned as-is.
 *
 * cmd.exe expands %VAR% even inside double quotes (so `fix the 100% bug` can lose text and
 * `%PATH%`-looking text is substituted). The batch body itself still runs through the cmd parser,
 * so % was already unsafe for a shim. An argument containing % is therefore refused up front:
 * callers check `refused` and tell the person, rather than letting cmd silently alter the text.
 */
export function agentSpawn(command: string, args: string[], platform: NodeJS.Platform, env: Env = process.env): AgentSpawn {
  if (platform !== "win32") return { command, args };
  const lower = command.toLowerCase();
  if (!lower.endsWith(".cmd") && !lower.endsWith(".bat")) return { command, args };
  const percent = args.find((argument) => argument.includes("%"));
  if (percent !== undefined) {
    return {
      command: env.ComSpec || process.env.ComSpec || "cmd.exe",
      args,
      windowsVerbatimArguments: true,
      refused: `Windows runs this agent through a .cmd shim (cmd.exe), which expands %VAR% in its arguments. Remove the % from the argument: ${percent.length > 80 ? `${percent.slice(0, 80)}…` : percent}`,
    };
  }
  const cmdLine = `${quoteForCmd(command)}${args.length ? ` ${args.map(quoteForCmd).join(" ")}` : ""}`;
  return {
    command: env.ComSpec || process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    windowsVerbatimArguments: true,
  };
}
