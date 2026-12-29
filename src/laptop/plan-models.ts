import { DL_DEFAULT_MODEL, planName } from "./dl-key.js";

/**
 * The models on the person's dl plan, as each agent dl sets up shows them. Every plan has
 * DeepSeek V4.1 Flash 1214; paid plans may add Kimi K3.1, Hy4.1 Flash and GLM 5.3 Flash
 * (services/free/src/plans.ts). What a key may use is what the service's GET /v1/models lists
 * for it (opencode.ts freeTierModels reads it): each is offered in an agent only when it's
 * listed there.
 */

/** Kimi K3.1 Pro's id on the service (Plus and Max). */
export const KIMI_MODEL = "moonshotai/kimi-k3.1-pro";
/** Hy4.1 Flash's id on the service (paid plans whose GET /v1/models lists it). */
export const HY4_MODEL = "tencent/hy4.1-flash";
/** ENG-1187: Hy4's old id, a hidden accepted alias of HY4_MODEL on the service. */
export const HY4_ALIAS_MODEL = "tencent/hy4-flash";
/** GLM 5.3 Flash's id on the service (paid plans whose GET /v1/models lists it). */
export const GLM_MODEL = "z-ai/glm-5.3-flash";
export const DEEPSEEK_MODEL = DL_DEFAULT_MODEL;
/** ENG-751: the Ultra Fast entry's id (Fireworks ultra-fast route, a Fast plan's weekly allowance). */
export const ULTRAFAST_MODEL = "deepseek/deepseek-v4.1-flash-ultrafast";

/** The names users see, as on dl.new: "DeepSeek V4.1 Flash 1214", "Kimi K3.1", "Hy4.1 Flash", "GLM 5.3 Flash"; else the service's name. */
export function planModelName(model: { id: string; name?: string }): string {
  if (model.id === DEEPSEEK_MODEL) return "DeepSeek V4.1 Flash 1214";
  if (model.id === ULTRAFAST_MODEL) return "DeepSeek V4.1 Flash Ultra Fast";
  if (model.id === KIMI_MODEL) return "Kimi K3.1";
  if (isHy4Model(model.id)) return "Hy4.1 Flash";
  if (model.id === GLM_MODEL) return "GLM 5.3 Flash";
  return model.name || model.id;
}

/** Whether the key's models include the model with this id. */
export function hasModel(models: readonly { id: string }[], id: string): boolean {
  return models.some((model) => model.id === id);
}

/** Whether the key's models include the Ultra Fast entry (a Fast plan, or both plans kept after a switch). */
export function hasUltrafast(models: readonly { id: string }[]): boolean {
  return hasModel(models, ULTRAFAST_MODEL);
}

/** Whether the key's models include Kimi K3.1 (Plus and Max). */
export function hasKimi(models: readonly { id: string }[]): boolean {
  return hasModel(models, KIMI_MODEL);
}

/** Whether the key's models include Hy4.1 Flash (either its current id or the old alias). */
export function hasHy4(models: readonly { id: string }[]): boolean {
  return models.some((model) => isHy4Model(model.id));
}

/** Whether an id is Hy4.1 Flash's current id or its old accepted alias. */
export function isHy4Model(id: string): boolean {
  return id === HY4_MODEL || id === HY4_ALIAS_MODEL;
}

/** The id dl writes for a model: Hy4's old alias becomes its current id; others unchanged. */
export function canonicalModelId(id: string): string {
  return id === HY4_ALIAS_MODEL ? HY4_MODEL : id;
}

/** Whether the key's models include GLM 5.3 Flash. */
export function hasGlm(models: readonly { id: string }[]): boolean {
  return hasModel(models, GLM_MODEL);
}

/**
 * A dl model's name wherever a picker shows it: "dl / DeepSeek V4.1 Flash 1214 (Free)",
 * "dl / Kimi K3.1 (Plus)". The plan is the saved dl key's (`null` is Free); an older
 * Autopilot free tier sign-in is Free too.
 */
export function planModelLabel(model: { id: string; name?: string }, plan: string | null | undefined): string {
  return `dl / ${planModelName(model)} (${planName(plan)})`;
}

/**
 * The dl provider's display name wherever a picker shows it: "dl" on Free, "dl (Plus)" on a paid
 * plan, matching the "dl / <Model> (<Plan>)" model names above. Agents that sort providers by
 * name add their own leading space (opencode.ts PROVIDER_NAME); this is the name itself.
 *
 * GET /v1/me names the Free plan "free" (a string, not null), so Free is any case of "free" and
 * a blank plan, not just null: otherwise a Free account would read "dl (Free)".
 */
export function planProviderName(plan: string | null | undefined): string {
  const name = planName(plan?.trim() || null);
  return name.toLowerCase() === "free" ? "dl" : `dl (${name})`;
}

/**
 * The one line after an agent is set up: "Models on your plan: DeepSeek V4.1 Flash 1214, Kimi K3.1 —
 * switch with /model". `switchHow` is the agent's own way ("switch with /models"); left out with
 * one model, as there's nothing to switch to.
 */
export function planModelsLine(names: readonly string[], switchHow?: string): string {
  if (names.length <= 1) return `Model on your plan: ${names[0] ?? planModelName({ id: DEEPSEEK_MODEL })}`;
  return `Models on your plan: ${names.join(", ")}${switchHow ? ` — ${switchHow}` : ""}`;
}

/** The plan's models in the order users know them: DeepSeek, Kimi, Hy4, GLM, then the rest. */
export function planOrder<T extends { id: string }>(models: readonly T[]): T[] {
  const rank = (id: string) => (id === DEEPSEEK_MODEL ? 0 : id === ULTRAFAST_MODEL ? 1 : id === KIMI_MODEL ? 2 : isHy4Model(id) ? 3 : id === GLM_MODEL ? 4 : 5);
  return [...models].sort((a, b) => rank(a.id) - rank(b.id));
}

/** Claude Code's four model rows. */
export type ClaudeRole = "opus" | "sonnet" | "haiku" | "fable";

/**
 * Which of the key's models each Claude Code row is: Opus is Kimi K3.1 when the key lists it,
 * Haiku is Hy4.1 Flash when listed, Fable is GLM 5.3 Flash when listed, and Sonnet is always
 * DeepSeek. A row whose model isn't listed falls back to DeepSeek. ENG-751: a Fast-only account
 * (the Ultra Fast entry listed, no Standard DeepSeek) gets the Ultra Fast entry on all four rows;
 * an account listing both keeps the standard rows and claude.ts adds Ultra Fast as its own row.
 */
export function claudePlanRoles(models: readonly { id: string }[]): Record<ClaudeRole, string> {
  if (hasUltrafast(models) && !hasModel(models, DEEPSEEK_MODEL)) {
    return { opus: ULTRAFAST_MODEL, sonnet: ULTRAFAST_MODEL, haiku: ULTRAFAST_MODEL, fable: ULTRAFAST_MODEL };
  }
  return {
    opus: hasKimi(models) ? KIMI_MODEL : DEEPSEEK_MODEL,
    sonnet: DEEPSEEK_MODEL,
    haiku: hasHy4(models) ? HY4_MODEL : DEEPSEEK_MODEL,
    fable: hasGlm(models) ? GLM_MODEL : DEEPSEEK_MODEL,
  };
}
