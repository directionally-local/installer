import { readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DL_CLAUDE_INSTANCE, t3SetupSettingsPath } from "./t3-setup.js";

/**
 * Read-only detection of leftover by-hand dl setup on a laptop: a Codex provider, a Claude Code
 * env block, a T3 Code provider, or exported variables that redirect plain `claude`, `codex` or
 * T3 Code to dl. It only reads files and the environment; it never writes, edits, or makes a
 * network request. Each finding names the exact file:line and the exact fix.
 */

type Env = Record<string, string | undefined>;

export type LeftoverSource = "codex" | "claude" | "t3" | "shell";

export interface LeftoverFinding {
  source: LeftoverSource;
  /** Human phrase, e.g. `model_provider = "dl"`. NEVER a secret value. */
  what: string;
  /** `~/.codex/config.toml:6`, `environment: ANTHROPIC_BASE_URL`, `~/.zshrc:12`. */
  where: string;
  /** Exactly what to remove/run. */
  fix: string;
  /** true when plain claude/codex is redirected to dl (a real problem); false for notes. */
  breaks: boolean;
}

export interface LeftoverInput {
  env?: Env;
  cwd?: string;
  home?: string;
  readFile?: (path: string) => Promise<string | undefined>;
}

/** The old v1 id `dl t3 setup` wrote; still worth reporting. */
const V1_INSTANCE = "dl-new";

const SHELL_PROFILES = [".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile", ".profile"] as const;

/** True when the URL's hostname is exactly api.dl.new. */
export function isDlBaseUrl(value: string): boolean {
  try {
    return new URL(value.trim()).hostname === "api.dl.new";
  } catch {
    return false;
  }
}

/** A path under home shown with `~`; anything else as it is. */
function displayPath(path: string, home: string): string {
  if (path === home) return "~";
  if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

/** The 1-based line of the first line containing `needle`, or undefined. */
function findLine(text: string, needle: string): number | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) if (lines[i]!.includes(needle)) return i + 1;
  return undefined;
}

const CODEX_TAIL =
  "then use dl codex — it sets the provider for one run and leaves ~/.codex/config.toml alone. Keep them only if you want plain codex on dl, where just the DeepSeek model works.";

function codexBaseUrlFix(id: string | undefined, start: number, end: number): string {
  if (id === undefined || start === end) return `delete this line, ${CODEX_TAIL}`;
  return `delete this line and the [model_providers.${id}] table (lines ${start}-${end}), ${CODEX_TAIL}`;
}

function codexModelProviderFix(id: string, start: number, end: number): string {
  return `delete this line (and the [model_providers.${id}] table, lines ${start}-${end}), ${CODEX_TAIL}`;
}

/**
 * Codex's config.toml, line by line (no TOML dependency): a dl `base_url` and a top-level
 * `model_provider` naming that provider. `file` is already the path to show.
 */
export function codexFindings(text: string, file: string): LeftoverFinding[] {
  const lines = text.split(/\r?\n/);

  // Table headers and their line ranges (header .. line before the next header, or EOF).
  const tables: Array<{ name: string; start: number; end: number }> = [];
  let open: { name: string; start: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(lines[i]!);
    if (!header) continue;
    if (open) tables.push({ ...open, end: i });
    open = { name: header[1]!, start: i + 1 };
  }
  if (open) tables.push({ ...open, end: lines.length });

  const ranges = new Map<string, { start: number; end: number }>();
  for (const table of tables) {
    const match = /^model_providers\.([A-Za-z0-9_-]+)$/.exec(table.name);
    if (match) ranges.set(match[1]!, { start: table.start, end: table.end });
  }

  const baseUrlFindings: LeftoverFinding[] = [];
  const modelProviderHits: Array<{ line: number; id: string }> = [];
  const dlProviders = new Map<string, { start: number; end: number }>();
  let currentTable: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) {
      currentTable = header[1]!;
      continue;
    }

    const dotted = /^\s*model_providers\.([A-Za-z0-9_-]+)\.base_url\s*=\s*("([^"]*)"|'([^']*)')/.exec(line);
    if (dotted) {
      const id = dotted[1]!;
      const url = dotted[3] ?? dotted[4] ?? "";
      if (isDlBaseUrl(url)) {
        const range = { start: lineNo, end: lineNo };
        dlProviders.set(id, range);
        baseUrlFindings.push({
          source: "codex",
          what: `base_url = "${url}"`,
          where: `${file}:${lineNo}`,
          fix: codexBaseUrlFix(id, range.start, range.end),
          breaks: true,
        });
      }
      continue;
    }

    const baseUrl = /^\s*base_url\s*=\s*("([^"]*)"|'([^']*)')/.exec(line);
    if (baseUrl) {
      const url = baseUrl[2] ?? baseUrl[3] ?? "";
      if (isDlBaseUrl(url)) {
        const tableMatch = currentTable ? /^model_providers\.([A-Za-z0-9_-]+)$/.exec(currentTable) : null;
        const id = tableMatch?.[1];
        const range = id ? ranges.get(id) ?? { start: lineNo, end: lineNo } : { start: lineNo, end: lineNo };
        if (id) dlProviders.set(id, range);
        baseUrlFindings.push({
          source: "codex",
          what: `base_url = "${url}"`,
          where: `${file}:${lineNo}`,
          fix: codexBaseUrlFix(id, range.start, range.end),
          breaks: true,
        });
      }
      continue;
    }

    const modelProvider = /^\s*model_provider\s*=\s*("([^"]*)"|'([^']*)')/.exec(line);
    if (modelProvider && currentTable === undefined) {
      modelProviderHits.push({ line: lineNo, id: modelProvider[2] ?? modelProvider[3] ?? "" });
    }
  }

  const findings = [...baseUrlFindings];
  for (const hit of modelProviderHits) {
    const range = dlProviders.get(hit.id);
    if (!range) continue;
    findings.push({
      source: "codex",
      what: `model_provider = "${hit.id}"`,
      where: `${file}:${hit.line}`,
      fix: codexModelProviderFix(hit.id, range.start, range.end),
      breaks: true,
    });
  }
  return findings;
}

/** Claude Code's settings.json: a dl base URL in the env block, with the token names beside it. */
function claudeFindings(text: string, file: string): LeftoverFinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const env = (parsed as Record<string, unknown>).env;
  if (typeof env !== "object" || env === null || Array.isArray(env)) return [];
  const entries = Object.entries(env as Record<string, unknown>);
  const baseKeys = entries.filter(([, value]) => typeof value === "string" && isDlBaseUrl(value)).map(([key]) => key);
  if (baseKeys.length === 0) return [];
  const tokenKeys = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "DL_API_KEY"].filter((key) => Object.hasOwn(env as object, key));
  const names = [...baseKeys, ...tokenKeys];
  const line = findLine(text, `"${baseKeys[0]!}"`);
  return [
    {
      source: "claude",
      what: `env block sets ${names.join(", ")}`,
      where: line === undefined ? file : `${file}:${line}`,
      fix: `remove ${names.join(", ")} from the env block in ${file}, then use dl claude — it sets them for its own run and leaves the file alone. Keep them only if you want plain claude on dl, where just the DeepSeek model works.`,
      breaks: true,
    },
  ];
}

/** T3 Code's settings.json: dl claude (or the old dl-new), and hand-added dl providers. */
function t3Findings(text: string, file: string): LeftoverFinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const instances = (parsed as Record<string, unknown>).providerInstances;
  if (typeof instances !== "object" || instances === null || Array.isArray(instances)) return [];
  const record = instances as Record<string, unknown>;
  const findings: LeftoverFinding[] = [];

  const dlKey = Object.hasOwn(record, DL_CLAUDE_INSTANCE) ? DL_CLAUDE_INSTANCE : Object.hasOwn(record, V1_INSTANCE) ? V1_INSTANCE : undefined;
  if (dlKey) {
    const line = findLine(text, `"${dlKey}"`);
    findings.push({
      source: "t3",
      what: `the "dl claude" provider`,
      where: line === undefined ? file : `${file}:${line}`,
      fix: `dl t3 remove — it takes the dl claude provider out and puts back the default model it replaced.`,
      breaks: false,
    });
  }

  for (const [id, instance] of Object.entries(record)) {
    if (id === DL_CLAUDE_INSTANCE || id === V1_INSTANCE) continue;
    if (typeof instance !== "object" || instance === null || Array.isArray(instance)) continue;
    const environment = (instance as Record<string, unknown>).environment;
    if (!Array.isArray(environment)) continue;
    const handAdded = environment.some((item) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
      const entry = item as Record<string, unknown>;
      return entry.name === "ANTHROPIC_BASE_URL" && typeof entry.value === "string" && isDlBaseUrl(entry.value);
    });
    if (!handAdded) continue;
    const line = findLine(text, `"${id}"`);
    findings.push({
      source: "t3",
      what: `the "${id}" provider`,
      where: line === undefined ? file : `${file}:${line}`,
      fix: `remove that provider from T3 Code's settings (~/.t3/userdata/settings.json), or use dl t3 setup which manages "dl claude" for you.`,
      breaks: false,
    });
  }
  return findings;
}

/** The process environment: redirects to dl, and a hand-exported DL_API_KEY. */
function shellEnvFindings(env: Env): LeftoverFinding[] {
  if (env.DL_HARNESS !== undefined && env.DL_HARNESS !== "") return [];
  const findings: LeftoverFinding[] = [];
  const names: string[] = [];
  for (const name of ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) {
    const value = env[name];
    if (typeof value === "string" && isDlBaseUrl(value)) names.push(name);
  }
  if (names.includes("ANTHROPIC_BASE_URL") && env.ANTHROPIC_AUTH_TOKEN !== undefined && env.ANTHROPIC_AUTH_TOKEN !== "") {
    names.push("ANTHROPIC_AUTH_TOKEN");
  }
  if (names.length > 0) {
    const launchctl = names.map((name) => `launchctl unsetenv ${name}`).join("; ");
    findings.push({
      source: "shell",
      what: `${names.join(", ")} set to dl`,
      where: `environment: ${names.join(", ")}`,
      fix: `unset ${names.join(" ")} in this shell and delete their export lines from your shell profile; if they were set with launchctl, run ${launchctl}. dl claude sets them only for its own runs.`,
      breaks: true,
    });
  }
  if (env.DL_API_KEY !== undefined && env.DL_API_KEY !== "") {
    findings.push({
      source: "shell",
      what: "DL_API_KEY",
      where: "environment: DL_API_KEY",
      fix: "if you exported it by hand for another tool, unset DL_API_KEY (and launchctl unsetenv DL_API_KEY); dl codex and dl claude set it only for their own runs.",
      breaks: false,
    });
  }
  return findings;
}

/** A shell profile's export lines: dl base URLs, and a hand-exported DL_API_KEY. */
function profileFindings(text: string, file: string): LeftoverFinding[] {
  const findings: LeftoverFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trimStart().startsWith("#")) continue;
    const lineNo = i + 1;

    const base = /^\s*(?:export\s+)?(ANTHROPIC_BASE_URL|OPENAI_BASE_URL)=(.+)$/.exec(line);
    if (base) {
      const name = base[1]!;
      let value = base[2]!.trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      if (isDlBaseUrl(value)) {
        findings.push({
          source: "shell",
          what: `export of ${name}`,
          where: `${file}:${lineNo}`,
          fix: `delete this line (and, if it was also set with launchctl, run launchctl unsetenv ${name}) so plain claude/codex use their own settings; dl claude sets it only for its own runs.`,
          breaks: true,
        });
      }
      continue;
    }

    const key = /^\s*(?:export\s+)?(ANTHROPIC_AUTH_TOKEN|DL_API_KEY)=/.exec(line);
    if (key && key[1] === "DL_API_KEY") {
      findings.push({
        source: "shell",
        what: "export of DL_API_KEY",
        where: `${file}:${lineNo}`,
        fix: "delete this line if you set it by hand; dl sets it only for its own runs.",
        breaks: false,
      });
    }
  }
  return findings;
}

/** Every leftover by-hand dl setup on this laptop, in codex, claude, t3, shell order. */
export async function findLeftoverDlSetup(input: LeftoverInput = {}): Promise<LeftoverFinding[]> {
  const env = input.env ?? process.env;
  const cwd = input.cwd ?? process.cwd();
  const home = input.home ?? (env.HOME || homedir());
  const read = async (path: string): Promise<string | undefined> => {
    try {
      return await (input.readFile ?? ((file: string) => fsReadFile(file, "utf8")))(path);
    } catch {
      return undefined;
    }
  };

  const findings: LeftoverFinding[] = [];

  // Codex: $CODEX_HOME/config.toml, else ~/.codex/config.toml.
  const codexPath = env.CODEX_HOME ? join(env.CODEX_HOME, "config.toml") : join(home, ".codex", "config.toml");
  const codexText = await read(codexPath);
  if (codexText !== undefined) findings.push(...codexFindings(codexText, displayPath(codexPath, home)));

  // Claude Code: user-level settings only, ~/.claude and $CLAUDE_CONFIG_DIR.
  const claudePaths = [join(home, ".claude", "settings.json")];
  if (env.CLAUDE_CONFIG_DIR) claudePaths.push(resolve(cwd, env.CLAUDE_CONFIG_DIR, "settings.json"));
  for (const path of [...new Set(claudePaths)]) {
    const text = await read(path);
    if (text !== undefined) findings.push(...claudeFindings(text, displayPath(path, home)));
  }

  // T3 Code: $T3CODE_HOME/userdata/settings.json, else ~/.t3/userdata/settings.json.
  const t3Path = t3SetupSettingsPath({ ...env, HOME: home });
  const t3Text = await read(t3Path);
  if (t3Text !== undefined) findings.push(...t3Findings(t3Text, displayPath(t3Path, home)));

  // Shell: the process environment, then the profile files in order.
  findings.push(...shellEnvFindings(env));
  for (const name of SHELL_PROFILES) {
    const path = join(home, name);
    const text = await read(path);
    if (text !== undefined) findings.push(...profileFindings(text, displayPath(path, home)));
  }

  return findings;
}
