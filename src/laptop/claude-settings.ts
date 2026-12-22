import { readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Credentials and redirects in Claude Code's own settings files, checked (read only) before dl
 * starts Claude Code. dl leaves the person's ANTHROPIC_API_KEY and similar variables out of
 * Claude Code's environment, but a settings file's `env` block or `apiKeyHelper` wins over the
 * environment dl gives it. With dl's base URL in place, that key would go to dl's free tier (or
 * this box's model) instead of to Anthropic. And an `env` block that sets ANTHROPIC_BASE_URL,
 * a model key or a Bedrock/Vertex/Foundry switch would redirect Claude Code away from what dl
 * set up. So dl refuses to start and says which file and setting; it never prints the value.
 * DL_ALLOW_CLAUDE_SETTINGS_KEY=1 starts anyway; DL_ALLOW_CLAUDE_SETTINGS_ENV=1 ignores the
 * redirect keys (credentials are still refused).
 */

/** The settings that carry a credential Claude Code would send. */
export const SETTINGS_ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
export const ALLOW_SETTINGS_KEY_ENV = "DL_ALLOW_CLAUDE_SETTINGS_KEY";
export const ALLOW_SETTINGS_ENV_ENV = "DL_ALLOW_CLAUDE_SETTINGS_ENV";

/** The env keys that redirect Claude Code away from what dl set up. */
export const SETTINGS_REDIRECT_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

/** ANTHROPIC_DEFAULT_* model keys (ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, …). */
function isRedirectEnvKey(name: string): boolean {
  return (SETTINGS_REDIRECT_ENV_KEYS as readonly string[]).includes(name) || (name.startsWith("ANTHROPIC_DEFAULT_") && name.includes("_MODEL"));
}

type Env = Record<string, string | undefined>;

export interface SettingsKey {
  /** The file, with the home folder shown as ~. */
  file: string;
  /** `env.ANTHROPIC_API_KEY` or `apiKeyHelper`. */
  setting: string;
}

export interface SettingsCheckInput {
  env: Env;
  /** The folder Claude Code starts in, for its project settings. */
  cwd: string;
  readFile?: (path: string) => Promise<string>;
}

/** The settings files Claude Code reads that dl checks: user (~/.claude or CLAUDE_CONFIG_DIR) and this folder's project ones. */
export function claudeSettingsFiles(env: Env, cwd: string): string[] {
  const home = env.HOME || homedir();
  const files = [join(home, ".claude", "settings.json")];
  if (env.CLAUDE_CONFIG_DIR) files.push(join(resolve(cwd, env.CLAUDE_CONFIG_DIR), "settings.json"));
  files.push(join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json"));
  return [...new Set(files.map((file) => resolve(file)))];
}

function present(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return value !== undefined && value !== null && value !== false;
}

interface SettingsScan {
  credentials: SettingsKey[];
  redirects: SettingsKey[];
}

/** Read each settings file once and collect its credential and redirect settings. */
async function scanSettings(input: SettingsCheckInput): Promise<SettingsScan> {
  const read = input.readFile ?? ((path: string) => fsReadFile(path, "utf8"));
  const home = input.env.HOME || homedir();
  const credentials: SettingsKey[] = [];
  const redirects: SettingsKey[] = [];
  for (const path of claudeSettingsFiles(input.env, input.cwd)) {
    let settings: unknown;
    try {
      settings = JSON.parse(await read(path));
    } catch {
      continue;
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
    const file = path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
    const { env, apiKeyHelper } = settings as { env?: unknown; apiKeyHelper?: unknown };
    if (env && typeof env === "object" && !Array.isArray(env)) {
      const block = env as Record<string, unknown>;
      for (const name of SETTINGS_ENV_KEYS) {
        if (present(block[name])) credentials.push({ file, setting: `env.${name}` });
      }
      for (const name of Object.keys(block)) {
        if (isRedirectEnvKey(name) && present(block[name])) redirects.push({ file, setting: `env.${name}` });
      }
    }
    if (present(apiKeyHelper)) credentials.push({ file, setting: "apiKeyHelper" });
  }
  return { credentials, redirects };
}

/** Every credential setting in those files. A missing, unreadable or invalid file has none. */
export async function claudeSettingsKeys(input: SettingsCheckInput): Promise<SettingsKey[]> {
  return (await scanSettings(input)).credentials;
}

/** Every env setting that would redirect Claude Code away from what dl set up. */
export async function claudeSettingsRedirectKeys(input: SettingsCheckInput): Promise<SettingsKey[]> {
  return (await scanSettings(input)).redirects;
}

function allowed(env: Env, name: string): boolean {
  const value = env[name];
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/**
 * Why `command` won't start Claude Code, or undefined when no settings file holds a credential
 * or redirect (or DL_ALLOW_CLAUDE_SETTINGS_KEY is set; DL_ALLOW_CLAUDE_SETTINGS_ENV ignores
 * redirects). `destination` says where a credential would go.
 */
export async function claudeSettingsRefusal(command: string, destination: string, input: SettingsCheckInput): Promise<string | undefined> {
  if (allowed(input.env, ALLOW_SETTINGS_KEY_ENV)) return undefined;
  const { credentials, redirects } = await scanSettings(input);
  const redirectsBlocked = allowed(input.env, ALLOW_SETTINGS_ENV_ENV) ? [] : redirects;
  const found = [...credentials, ...redirectsBlocked];
  if (found.length === 0) return undefined;
  const lines = found.map((one) => `    ${one.file}: ${one.setting}`).join("\n");
  const remove =
    `  Remove ${found.length === 1 ? "it" : "them"} from ${new Set(found.map((one) => one.file)).size === 1 ? "that file" : "those files"} to use ${command}. `;
  const credential = credentials.length > 0;
  const redirect = redirectsBlocked.length > 0;
  if (credential && redirect) {
    return (
      `${command} won't start Claude Code: its settings set a credential that would win over dl's and be sent to ${destination}, ` +
      `and environment variables that would redirect Claude Code away from what dl set up:\n` +
      `${lines}\n` +
      remove +
      `To start anyway, set ${ALLOW_SETTINGS_KEY_ENV}=1 (credential) or ${ALLOW_SETTINGS_ENV_ENV}=1 (redirect).`
    );
  }
  if (credential) {
    return (
      `${command} won't start Claude Code: its settings set a credential that would win over dl's and be sent to ${destination}:\n` +
      `${lines}\n` +
      remove +
      `To start anyway, set ${ALLOW_SETTINGS_KEY_ENV}=1.`
    );
  }
  return (
    `${command} won't start Claude Code: its settings set environment variables that would redirect Claude Code away from what dl set up:\n` +
    `${lines}\n` +
    remove +
    `To start anyway, set ${ALLOW_SETTINGS_ENV_ENV}=1.`
  );
}
