import { claudeSettingsRefusal } from "./claude-settings.js";
import { claudeCustomHeaders, launchHarness, onPath, type HarnessLaunch, type LaunchDeps, type LaunchIO } from "./harness-launch.js";
import { FREE_TIER_MODELS, freeTierModels, type FreeTierModel } from "./opencode.js";
import { claudePlanRoles, DEEPSEEK_MODEL, GLM_MODEL, HY4_MODEL, KIMI_MODEL, ULTRAFAST_MODEL, hasModel, hasUltrafast, planModelLabel, planModelsLine, type ClaudeRole } from "./plan-models.js";
import { deepseekOnly } from "./try-key.js";

/**
 * `dl claude [claude args...]`: the person's own Claude Code on the dl plan: DeepSeek, and the
 * plan's other models on their Claude Code rows (Kimi K3.1 as Opus, Hy4.1 Flash as Haiku, GLM 5.3
 * Flash as Fable, when the key's GET /v1/models lists them).
 * The flow is shared with `dl opencode` (harness-launch.ts); this file is Claude Code's part.
 *
 * 1. Free tier sign-in: Autopilot's (refreshed when it has expired). Not signed in: Autopilot's
 *    sign-in runs first (`autopilot auth directionally-local`), as on dl's first run.
 * 2. `claude` must be on PATH: dl never installs it, it prints the official install command.
 * 3. A short-lived harness key from the service (POST /v1/harness-keys): good for 15 minutes,
 *    refreshed every few minutes while Claude Code runs and revoked when it exits, so free tokens
 *    in Claude Code work only while dl claude runs. It goes to Claude Code in its environment
 *    (never on a command line, never logged or printed).
 * 4. Session events, as Autopilot sends them (POST /v1/events): session.start before Claude Code
 *    starts (so the dl-only check covers its requests), again every few hours for long sessions,
 *    and session.end when it exits. Counts only.
 * 5. Claude Code runs with every argument and the terminal passed through, with the environment
 *    below; its exit code is dl's. Nothing under ~/.claude is written. Its settings files are
 *    read first (claude-settings.ts): one that sets an Anthropic key or apiKeyHelper stops dl
 *    claude, since that key would win over dl's and go to the free tier.
 */

/**
 * The model Claude Code is told to use for its Default row and for any role the key's models don't
 * map elsewhere (Sonnet always; Opus, Haiku and Fable when their model isn't listed). The service
 * serves DeepSeek for any Claude model name; an open-model id it names exactly goes through the
 * plan.
 */
export const CLAUDE_MODEL = "deepseek/deepseek-v4.1-flash-1214";
/** On a plan with Kimi (its id in the key's /v1/models), Claude Code's Opus is Kimi K3.1. */
export const CLAUDE_OPUS_KIMI = KIMI_MODEL;
/** How a collapsed row is named: the model it repeats, after this prefix ("Same as Opus: dl / …"). */
export const SAME_AS_OPUS_PREFIX = "Same as Opus: ";
/** The models' real context window (DeepSeek V4.1 Flash 1214 and Kimi K3.1: 1M), declared to Claude Code, which doesn't know them. */
export const CLAUDE_CONTEXT_WINDOW = 1_048_576;
export const HARNESS = "claude-code" as const;
/** The official install command, printed when `claude` isn't on PATH. */
export const CLAUDE_INSTALL = "curl -fsSL https://claude.ai/install.sh | bash";
export const CLAUDE_INSTALL_NPM = "npm install -g @anthropic-ai/claude-code";

/**
 * Variables the person may have set that would send Claude Code elsewhere or with another
 * credential: left out of Claude Code's environment for this run only (dl says which, once).
 */
export const CONFLICTING_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
  "ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
  "ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
  "ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION",
  "ANTHROPIC_CUSTOM_MODEL_OPTION",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export { CLI_VERSION_HEADER, HARNESS_HEADER, REFRESH_EVERY_MS, SESSION_EVENT_EVERY_MS, claudeCustomHeaders, harnessHeaders } from "./harness-launch.js";

type Env = Record<string, string | undefined>;

export type ClaudeIO = LaunchIO;

export interface ClaudeDeps extends Omit<LaunchDeps, "find"> {
  /** Where `claude` is; looked up on PATH unless replaced. */
  findClaude?: (env: Env) => Promise<string | undefined>;
}

const BINARIES = { posix: ["claude"], win32: ["claude.exe", "claude.cmd", "claude"] };

/** `claude` on PATH, or undefined. */
export async function claudeOnPath(env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  return onPath(platform === "win32" ? BINARIES.win32 : BINARIES.posix, env, platform);
}

/**
 * Claude Code's environment: the person's, without CONFLICTING_ENV, plus the free tier's. Returns
 * the names it left out too, so dl can say so once.
 *
 * `models` is what the key may use (its /v1/models). On a paid plan each Claude Code row is the
 * model claudePlanRoles maps it to: Opus is Kimi K3.1 when listed, Haiku is Hy4.1 Flash when listed,
 * Fable is GLM 5.3 Flash when listed, and Sonnet is always DeepSeek; a row whose model isn't
 * listed is DeepSeek. Claude Code's own /model picker switches between them, each row named for
 * its model (the _NAME/_DESCRIPTION variables Claude Code reads when ANTHROPIC_BASE_URL is a
 * gateway); `plan` names the plan in those labels. On Free the models list is ignored: every row
 * is DeepSeek. Claude Code's duplicate-row check compares each row's `value`, which for a family
 * override is the role alias ("opus", "sonnet", "haiku", "fable"), not the model id: the four rows
 * never collapse, so on Free the Opus row carries the model's name and the other three say they
 * are the same model. `ANTHROPIC_DEFAULT_MODEL` is the picker's Default row: set it explicitly,
 * or Claude Code can show the Opus model there. Subagents stay on DeepSeek.
 */
export function claudeEnv(parent: Env, input: { origin: string; key: string; models?: readonly FreeTierModel[]; plan?: string | null }): { env: Env; removed: string[] } {
  const env: Env = { ...parent };
  const removed: string[] = [];
  for (const name of CONFLICTING_ENV) {
    if (env[name] !== undefined && env[name] !== "") removed.push(name);
    delete env[name];
  }
  const plan = input.plan ?? null;
  const free = !plan || plan.toLowerCase() === "free";
  const models = input.models ?? FREE_TIER_MODELS;
  // Free ignores the models list: every row is DeepSeek, as it always has been.
  const roles: Record<ClaudeRole, string> = free
    ? { opus: CLAUDE_MODEL, sonnet: CLAUDE_MODEL, haiku: CLAUDE_MODEL, fable: CLAUDE_MODEL }
    : claudePlanRoles(models);
  const deepseek = planModelLabel({ id: CLAUDE_MODEL }, plan);
  // ENG-751: the Ultra Fast entry (a Fast plan, or a kept one after a Standard switch). On a
  // Fast-only account it is the one model on every row and the default; on an account that lists
  // both, Standard stays the default and Ultra Fast gets its own /model row (below).
  const hasUltra = !free && hasUltrafast(models);
  const hasDeep = !free && hasModel(models, DEEPSEEK_MODEL);
  const defaultModel = hasUltra && !hasDeep ? ULTRAFAST_MODEL : CLAUDE_MODEL;
  const ultraLabel = planModelLabel({ id: ULTRAFAST_MODEL }, plan);
  const allDeepSeek = roles.opus === roles.sonnet && roles.sonnet === roles.haiku && roles.haiku === roles.fable && (roles.opus === CLAUDE_MODEL || roles.opus === ULTRAFAST_MODEL);
  const sameModel = (role: string) => `On your dl plan · ${role}: the same DeepSeek model on every row`;
  /** A paid plan row's note: its own model's words, or DeepSeek's. */
  const paidNote = (role: "Opus" | "Sonnet" | "Haiku" | "Fable"): string => {
    const id = roles[role.toLowerCase() as ClaudeRole];
    if (id === ULTRAFAST_MODEL) {
      return role === "Sonnet"
        ? "On your dl plan · Sonnet: DeepSeek V4.1 Flash Ultra Fast, the default, on the ultra-fast route, from your Fast weekly allowance"
        : `On your dl plan · ${role}: DeepSeek V4.1 Flash Ultra Fast, on the ultra-fast route, from your Fast weekly allowance`;
    }
    if (id === CLAUDE_MODEL) {
      if (allDeepSeek) return sameModel(role);
      return role === "Sonnet"
        ? "On your dl plan · Sonnet: DeepSeek V4.1 Flash 1214, the default, from your weekly budget"
        : `On your dl plan · ${role}: DeepSeek V4.1 Flash 1214, from your weekly budget`;
    }
    if (role === "Opus") return "On your dl plan · Opus: Kimi K3.1, its own weekly allowance";
    if (role === "Haiku") return "On your dl plan · Haiku: Hy4.1 Flash, from your weekly budget";
    return "On your dl plan · Fable: GLM 5.3 Flash, from your weekly budget";
  };
  // Claude Code keeps its four family rows (its duplicate check uses the role alias, not the model
  // id). On Free, name the Opus row and mark Sonnet, Haiku and Fable as the same model, so /model
  // doesn't read as four copies of one row. A paid plan names each row for its model.
  const row = (role: "Opus" | "Sonnet" | "Haiku" | "Fable") => {
    if (free) {
      return role === "Opus"
        ? { name: deepseek, note: "On your dl plan · Opus: DeepSeek V4.1 Flash 1214, the only model on Free" }
        : { name: `${SAME_AS_OPUS_PREFIX}${deepseek}`, note: `${SAME_AS_OPUS_PREFIX}DeepSeek V4.1 Flash 1214` };
    }
    return { name: planModelLabel({ id: roles[role.toLowerCase() as ClaudeRole] }, plan), note: paidNote(role) };
  };
  const opusRow = row("Opus");
  const sonnetRow = row("Sonnet");
  const haikuRow = row("Haiku");
  const fableRow = row("Fable");
  Object.assign(env, {
    ANTHROPIC_BASE_URL: `${input.origin}/anthropic`,
    // Sent as `Authorization: Bearer`; unlike ANTHROPIC_API_KEY it needs no approval prompt.
    ANTHROPIC_AUTH_TOKEN: input.key,
    // DeepSeek on every plan (Ultra Fast on a Fast-only account); /model moves to the other rows.
    ANTHROPIC_MODEL: defaultModel,
    // The Default row. Without it Claude Code may show Opus's model as the default.
    ANTHROPIC_DEFAULT_MODEL: defaultModel,
    ANTHROPIC_DEFAULT_OPUS_MODEL: roles.opus,
    ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: opusRow.name,
    ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION: opusRow.note,
    ANTHROPIC_DEFAULT_SONNET_MODEL: roles.sonnet,
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: sonnetRow.name,
    ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: sonnetRow.note,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: roles.haiku,
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: haikuRow.name,
    ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION: haikuRow.note,
    // Fable: GLM 5.3 Flash when the key lists it, else DeepSeek. Claude Code 2.1.332 reads these
    // three names; without them its own Fable row ("Fable 5.2 · $8/$40 per Mtok") stays.
    ANTHROPIC_DEFAULT_FABLE_MODEL: roles.fable,
    ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: fableRow.name,
    ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION: fableRow.note,
    // Older Claude Code versions read this one for background tasks.
    ANTHROPIC_SMALL_FAST_MODEL: defaultModel,
    CLAUDE_CODE_SUBAGENT_MODEL: defaultModel,
    // Claude Code's documented way to set an unrecognized model's window; without it, it warns
    // "doesn't recognize the model … assumes a context window of …" on every start.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(CLAUDE_CONTEXT_WINDOW),
    // No telemetry, error reports or update checks to Anthropic; no pre-release request fields.
    // Not the bundle flag CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: /status on 2.1.341 names it as
    // the reason /advisor, /import, /skill-doctor and /design-* are unavailable in the session.
    // These three are the same protections set explicitly instead.
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    // Who is calling, and which dl launched this session: Claude Code sends these on every
    // request (ANTHROPIC_CUSTOM_HEADERS, one `Name: value` a line; the person's own set was
    // removed above).
    ANTHROPIC_CUSTOM_HEADERS: claudeCustomHeaders(),
  });
  // ENG-751: an account that lists both Standard DeepSeek and Ultra Fast gets Ultra Fast as its
  // own /model row (Claude Code's custom model option row, read by 2.1.332+); the four family
  // rows keep the standard mapping and Standard stays the default.
  if (hasUltra && hasDeep) {
    env.ANTHROPIC_CUSTOM_MODEL_OPTION = ULTRAFAST_MODEL;
    env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME = ultraLabel;
    env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION = "On your dl plan · Ultra Fast: DeepSeek V4.1 Flash on the ultra-fast route, from your Fast weekly allowance";
  }
  return { env, removed };
}

/** The line after dl claude sets up Claude Code: which plan model each /model row is. */
export function claudeModelsLine(models: readonly FreeTierModel[], plan: string | null = null): string {
  const deepseek = planModelLabel({ id: CLAUDE_MODEL }, plan);
  // Free ignores the models list, as claudeEnv does: one DeepSeek model on every row.
  if (!plan || plan.toLowerCase() === "free") return planModelsLine([deepseek]);
  // ENG-751: a Fast-only account has the Ultra Fast entry alone (every row and the default).
  if (hasUltrafast(models) && !hasModel(models, DEEPSEEK_MODEL)) return planModelsLine([planModelLabel({ id: ULTRAFAST_MODEL }, plan)]);
  const mapped = new Set(Object.values(claudePlanRoles(models)));
  const rows = [
    { id: DEEPSEEK_MODEL, role: "Sonnet" },
    { id: KIMI_MODEL, role: "Opus" },
    { id: HY4_MODEL, role: "Haiku" },
    { id: GLM_MODEL, role: "Fable" },
  ];
  const parts = rows.filter(({ id }) => mapped.has(id)).map(({ id, role }) => `${planModelLabel({ id }, plan)} as ${role}`);
  // ENG-751: listing both plans adds Ultra Fast as its own /model row.
  if (hasUltrafast(models) && parts.length > 0) parts.push(`${planModelLabel({ id: ULTRAFAST_MODEL }, plan)} as its own /model row`);
  if (parts.length <= 1) return planModelsLine([deepseek]);
  return planModelsLine(parts, "switch with /model");
}

/**
 * What Claude Code prints on stdout in print mode (`claude -p`) the first time it sees a model it
 * doesn't know, as dl's DeepSeek is: one `[claude-code:unrecognized_model] {"model":…}` line
 * before the answer. dl moves it to stderr, so `dl claude -p "…"`'s stdout is only the answer.
 */
export const UNRECOGNIZED_MODEL_PREFIX = "[claude-code:unrecognized_model]";

/** Print mode (`-p`, `--print`), or stdout that isn't a terminal (a script reading it). */
export function claudePrintMode(args: string[], stdoutIsTerminal: boolean): boolean {
  return !stdoutIsTerminal || args.some((arg) => arg === "-p" || arg === "--print" || arg.startsWith("--print="));
}

/** `dl claude` for the shared launcher (harness-launch.ts). The key's /v1/models says which model each row is. */
export function claudeLaunch(deps: LaunchDeps = {}): HarnessLaunch {
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return {
    harness: HARNESS,
    command: "dl claude",
    product: "Claude Code",
    sessionPrefix: "dl-claude",
    // ENG-1090: Claude Code reads its key once at start; a per-run proxy (proxy.ts createRunProxy) holds the harness key so a refused refresh re-mints without a restart.
    runProxy: true,
    missing: `${CLAUDE_INSTALL}\n\n  or with npm: ${CLAUDE_INSTALL_NPM}`,
    binaries: BINARIES,
    stdoutDiagnostics: { prefix: UNRECOGNIZED_MODEL_PREFIX, when: claudePrintMode },
    check: (_args, { env, cwd }) => claudeSettingsRefusal("dl claude", "dl", { env, cwd }),
    prepare: async ({ env, args, origin, key, plan: planPromise, tryKey }) => {
      // A claude-code harness key (the old free tier sign-in) can't list models: DeepSeek only then.
      // A per-run proxy token (`dlp_`, ENG-1090) stands for that same harness key: same list.
      // /v1/me's plan is already in flight; wait for both together.
      const [listed, plan] = await Promise.all([key.startsWith("dlh_") || key.startsWith("dlp_") ? FREE_TIER_MODELS : freeTierModels(call, origin, key), planPromise()]);
      // A try key serves DeepSeek alone, and reads Free-like (every row DeepSeek, "Free" labels).
      const only = tryKey ? (deps.deepseekOnly ?? deepseekOnly)(listed) : listed;
      const models = tryKey && only.length === 0 ? FREE_TIER_MODELS : only;
      const effectivePlan = tryKey ? null : plan;
      return { ...claudeEnv(env, { origin, key, models, plan: effectivePlan }), args, models: claudeModelsLine(models, effectivePlan) };
    },
  };
}

export async function claudeCommand(args: string[], io: ClaudeIO, deps: ClaudeDeps = {}): Promise<number> {
  const { findClaude, ...rest } = deps;
  return launchHarness(claudeLaunch(rest), args, io, { ...rest, ...(findClaude ? { find: findClaude } : {}) });
}
