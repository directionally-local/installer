/**
 * The models the free tier serves, and the weekly allowance each one draws from.
 *
 * The providers (providers.ts), each on its own prepaid credit: OpenAI (the default), Luminal,
 * which serves DeepSeek, DeepInfra, which serves Hy4.1 Flash and GLM 5.3 Flash while its credit
 * lasts, and Open Relay, which serves Kimi K3.1 Pro, is GLM 5.3 Flash's backup upstream and,
 * when on for them, the first-choice upstream of DeepSeek and Kimi (`firstChoice`). A model's
 * `family` is the weekly dollar budget it spends: every GPT-6 model shares the GPT-6 budget, and
 * the open models (DeepSeek, Kimi, GLM, Hy4) share the "deepseek" one, much larger (DeepSeek costs a
 * fraction as much per token). A model's `pool` is its weekly token allowance inside that: Luna, Sol and
 * Astra each have one; DeepSeek has no token cap, only its dollar budget.
 *
 * Prices are USD per million tokens, from the providers' own pages on 2026-11-06 (DeepInfra's on
 * 2026-12-29):
 *   - OpenAI: https://developers.openai.com/api/docs/models/<id> (input / cached input / output)
 *   - Luminal: https://luminal.com/pricing
 * `prices` is what the person's weekly dollar allowance is charged; `creditPrices` is the
 * provider's list credit rate, and the optional `billedPrices` is the invoiced rate when the
 * provider bills a discount off that list (used for recorded supplier cost and credit spend).
 */

import type { Prices } from "./config.js";

/** Who serves a model (see providers.ts). */
export type Provider = "openai" | "luminal" | "openrelay" | "deepinfra" | "relace" | "inferact" | "fireworks" | "openrouter" | "autoloops";

/**
 * A model's line, as /v1/providers shows it: what the model is, whoever serves it. Not a
 * budget: DeepSeek, GLM and Kimi all spend the one open-models budget (`family` "deepseek").
 */
export type ModelLine = "gpt6" | "deepseek" | "glm" | "kimi" | "hy4";

/** A weekly token allowance: one per model. */
export type Pool = "luna" | "sol" | "astra" | "deepseek";

export const POOLS: readonly Pool[] = ["luna", "sol", "astra", "deepseek"];

/**
 * Tokens a week in each pool, per person; null for no token cap. Luna's is the `weeklyTokens`
 * setting (this is its default). DeepSeek has none: its dollar budget is the only limit, so a
 * token count can never stop it before the dollars do.
 */
export const POOL_TOKENS: Readonly<Record<Pool, number | null>> = {
  luna: 50_000_000,
  sol: 10_000_000,
  astra: 3_000_000,
  deepseek: null,
};

/**
 * A weekly dollar budget: every GPT-6 model shares "gpt6"; the open models (DeepSeek, Kimi,
 * GLM) share "deepseek", the open-models budget. Adding a provider or an open model never adds a
 * budget: a person's open-models week is the same whichever of them they use.
 */
export type Family = "gpt6" | "deepseek";

export const FAMILIES: readonly Family[] = ["gpt6", "deepseek"];

export interface FreeModel {
  /** The id clients send and see. Stable: it doesn't change when the wire id does. */
  id: string;
  name: string;
  provider: Provider;
  /** The id the provider's API takes. */
  upstreamModel: string;
  pool: Pool;
  /** The weekly dollar budget its usage counts against. */
  family: Family;
  /** USD per million tokens charged to the person's weekly dollar allowance. */
  prices: Prices;
  /** USD per million tokens charged to the provider's credit pool; `prices` when unset. */
  creditPrices?: Prices;
  /** USD per million tokens the provider actually bills (an invoiced discount off creditPrices), when it differs; `prices`/`creditPrices` otherwise. */
  billedPrices?: Prices;
  contextWindow: number;
  maxOutputTokens: number;
  vision: boolean;
  reasoning: boolean;
  /**
   * The model to retry on when this one's provider fails or its credit runs out. On a registry
   * provider (GLM 5.3 Flash), the model that serves once its provider's budget or the person's
   * cap is used up (providers.ts FALLBACK_BLOCKS).
   */
  fallback?: string;
  /** What the model is (see ModelLine); the budget is `family`. */
  line: ModelLine;
  /** Off until the provider's `providerModels.<id>` setting lists it (default: on). */
  enabledByDefault?: boolean;
  /**
   * More upstreams for the same model, tried in order after its own provider (`provider`,
   * `upstreamModel`, `creditPrices`): when the one before can't serve (its limits) or fails
   * before anything reaches the client (429, 5xx, a timeout). Each is on while its provider's
   * `providerModels.<id>` lists the model. See `upstreamsOf`.
   */
  backups?: readonly ModelUpstream[];
  /**
   * Upstreams tried before its own provider, in order, each only while its provider is on and
   * lists the model (`providerModels.<id>`) and is within its budgets (providers.ts
   * upstreamBlock). Off, or failing before anything reaches the client (429, 5xx, a timeout, a
   * prompt longer than it takes), the request goes on to the model's own provider as before.
   * DeepSeek and Kimi K3.1 Pro: Open Relay first, when the owner turns it on.
   */
  firstChoice?: readonly ModelUpstream[];
  /**
   * ENG-751: the Ultra Fast entry. Served only on the gated Fireworks ultra-fast route (its one
   * `firstChoice` upstream), never on its own provider or any other: `routeServing` refuses when
   * that upstream cannot serve instead of falling back to the Standard route.
   */
  ultraFastOnly?: boolean;
  /**
   * Who may use it, whatever its providers' `providerPlans.<id>` and opt-in say: "all" keeps a
   * model free for everyone on a provider whose other models are Pro-only. Unset: its provider's
   * plans and opt-in decide.
   */
  plans?: "all" | "pro";
  /**
   * Its per-person weekly cap is its own (`modelPersonWeeklyUsd.<key>`, providers.ts), counted
   * across all its upstreams, instead of its providers' `providerPersonWeeklyUsd.<id>`; and its
   * spend doesn't count toward those.
   */
  ownCaps?: boolean;
}

/** One upstream of a model: who serves it, under what id, and at what credit prices. */
export interface ModelUpstream {
  provider: Provider;
  upstreamModel: string;
  /** What this upstream's credit is charged when it doesn't report a cost; the model's `prices` when unset. */
  creditPrices?: Prices;
  /** What this upstream actually bills per million tokens when it discounts its list creditPrices. */
  billedPrices?: Prices;
}

export const FREE_MODELS: readonly FreeModel[] = [
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    provider: "openai",
    upstreamModel: "gpt-6-luna",
    pool: "luna",
    family: "gpt6",
    prices: { input: 0.1, cached: 0.01, output: 0.5 },
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    vision: true,
    reasoning: true,
    fallback: "deepseek/deepseek-v4.1-flash-1214",
    line: "gpt6",
  },
  {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    provider: "openai",
    upstreamModel: "gpt-6.1-sol",
    pool: "sol",
    family: "gpt6",
    prices: { input: 2, cached: 0.1, output: 10 },
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    vision: true,
    reasoning: true,
    fallback: "deepseek/deepseek-v4.1-flash-1214",
    line: "gpt6",
  },
  {
    id: "gpt-6-astra",
    name: "GPT-6 Astra",
    provider: "openai",
    upstreamModel: "gpt-6-astra",
    pool: "astra",
    family: "gpt6",
    prices: { input: 10, cached: 1, output: 50 },
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    vision: true,
    reasoning: true,
    fallback: "deepseek/deepseek-v4.1-flash-1214",
    line: "gpt6",
  },
  {
    id: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    provider: "luminal",
    upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    pool: "deepseek",
    family: "deepseek",
    // What OpenRouter billed us for the same model: the person's allowance means the same
    // whichever provider served.
    prices: { input: 0.035, cached: 0.006, output: 0.315 },
    // Luminal's own list price: what its credit is charged.
    creditPrices: { input: 0.1425, cached: 0.0029, output: 0.57 },
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    // Reads images on Luminal and Open Relay alike (both checked with test images, 2026-12-01).
    vision: true,
    reasoning: true,
    line: "deepseek",
    firstChoice: [
      // Fireworks Ultra-fast (ENG-266): a per-person pilot for the GitHub ids in
      // `providerAllowlist.fireworks`, and nobody else (providers.ts providerAllows). It is a
      // first-choice upstream, not a fallback: for everyone off its list it never appears in
      // routing. Orders first so an allowlisted person always starts here. Fireworks prices for
      // the 1214 Ultra-fast router, USD per million tokens (input / cache read / output),
      // 2026-12-29: the Fireworks invoice (usage summary, 21-28 Dec) bills the "DeepSeek V4.1
      // Flash 1214 (Ultrafast)" bucket at $0.375 / $0.0075 / $1.50 per Mtok (0.375e-6 / 7.5e-9 /
      // 1.5e-6 per token), 3.2x below the old 1.20 / 0.024 / 4.80; those old values were wrong.
      { provider: "fireworks", upstreamModel: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast", creditPrices: { input: 0.375, cached: 0.0075, output: 1.5 } },
      // Open Relay, before Luminal while `providerModels.openrelay` lists it, for the people in
      // `firstChoicePercent.openrelay.deepseek-v4.1-flash-1214` (providers.ts firstChoiceFor). Its prices
      // re-checked 2026-12-18 against https://openrelay.inc/models/deepseek-v4.1-flash (Sync tier) and
      // matched against `cost_nano_usd` on live requests ($0.18 / $0.004 / $0.80 per 1M; the 26 Nov
      // values 0.035 / 0.01 / 0.33 were stale); it reports its cost, these count only when it doesn't.
      // ENG-785: Open Relay now serves 1214. Its context is 384K: a longer prompt still fails over
      // to the next upstream (a 400 context_length_exceeded).
      { provider: "openrelay", upstreamModel: "openrelay/deepseek-v4.1-flash", creditPrices: { input: 0.18, cached: 0.004, output: 0.80 } },
      // DeepInfra, second (after Open Relay, before Luminal). OpenAI-compatible; ids from
      // https://api.deepinfra.com/v1/openai/models on 2026-12-16 (ENG-686, 1214). 2026-12-29: the
      // DeepInfra invoice bills DeepSeek V4.1 Flash 1214 at 49% of list, $0.098 / $0.00294 /
      // $0.294 per Mtok (input / cached / output), so keep the list price 0.20 / 0.006 / 0.60 in
      // creditPrices and record the billed rate in billedPrices (a separate DeepStart credit line
      // sits on top and is not modelled here).
      { provider: "deepinfra", upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214", creditPrices: { input: 0.2, cached: 0.006, output: 0.6 }, billedPrices: { input: 0.098, cached: 0.00294, output: 0.294 } },
      // ENG-819: Relace after Open Relay and DeepInfra, before Luminal; OpenAI-compatible. 2026-12-29:
      // Relace's invoice bills $0.10 / $0.002 / $0.40 per Mtok (input / cached / output) since
      // 23 Dec 2026 (1.33x the earlier 0.075 / 0.0015 / 0.30; tokens match the invoice on 28 Dec).
      { provider: "relace", upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214", creditPrices: { input: 0.10, cached: 0.002, output: 0.40 } },
      // ENG-1152: Autoloops is a hidden first-choice upstream of Standard DeepSeek now (it was the
      // internal-only pilot of ENG-1089). It serves whoever its `firstChoicePercent.autoloops.<model>`
      // share and the tiered `tierPriority` lists put on it, like the other first-choice upstreams,
      // and is never in a public provider list. Its one
      // wire id is `deepseek-v4.1-flash` (https://api.autoloops.ai/v1/models, 2026-12-24); prices are
      // the ones its usage cost reports (0.141 / 0.00282 / 0.564 per 1M input / cached / output).
      { provider: "autoloops", upstreamModel: "deepseek-v4.1-flash", creditPrices: { input: 0.141, cached: 0.00282, output: 0.564 } },
      // ENG-824: disabled backup after Relace; USD/M from https://inferact.ai/pricing.
      { provider: "inferact", upstreamModel: "deepseek-v4.1-flash-1214", creditPrices: { input: 0.09, cached: 0.003, output: 0.36 } },
      // ENG-1223: OpenRouter is a per-person pilot (providers.ts allowlistedOnly, only the account
      // numbers in `providerAllowlist.openrouter` reach it, never a default, first choice or backup
      // for anyone else, and never in a public provider list). Cash provider: charged at the
      // reported `usage.cost`, so no creditPrices.
      { provider: "openrouter", upstreamModel: "deepseek/deepseek-v4.1-flash-1214" },
    ],
  },
  // ENG-751: the Ultra Fast entry, the second DeepSeek model id. DeepSeek V4.1 Flash on the gated
  // Fireworks ultra-fast route only (never the Standard upstreams), drawn from a Fast plan's
  // weekly allowance: a Fast-plan account's model, and on an account with both plans listed
  // alongside the Standard entry. Its own provider stays non-registry Luminal so no public list
  // names Fireworks (a hidden provider); `ultraFastOnly` keeps routing on the one firstChoice
  // upstream and never on Luminal. Prices are the Fireworks Ultra-fast list prices (the same
  // 1214 Ultra-fast router the Standard entry's pilot uses), USD per million tokens. 2026-12-29:
  // the Fireworks invoice bills 0.375 / 0.0075 / 1.50 per Mtok as the billed credit rate (prices
  // stays the Fast plan allowance price).
  {
    id: "deepseek/deepseek-v4.1-flash-ultrafast",
    name: "DeepSeek V4.1 Flash Ultra Fast",
    provider: "luminal",
    upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 1.2, cached: 0.024, output: 4.8 },
    creditPrices: { input: 0.375, cached: 0.0075, output: 1.5 },
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    vision: true,
    reasoning: true,
    line: "deepseek",
    ultraFastOnly: true,
    firstChoice: [{ provider: "fireworks", upstreamModel: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast", creditPrices: { input: 0.375, cached: 0.0075, output: 1.5 } }],
  },
  // Kimi K3.1 Pro: Open Relay first (its prices, https://openrelay.inc/models/kimi-k3.1-pro,
  // matched against `cost_nano_usd` on live requests 2026-11-26; its context is 256K, so a longer
  // prompt goes on to DeepInfra), DeepInfra its backup (its list prices, USD per million tokens;
  // a 51% promo may apply, the list price is the safe upper bound). Charged at the request's price
  // ceilings, so a person's open-models week can't stretch further on Kimi than it costs.
  // Moonshot's list price is $2 / $0.20 / $10.
  {
    id: "moonshotai/kimi-k3.1-pro",
    name: "Kimi K3.1",
    provider: "openrelay",
    upstreamModel: "openrelay/kimi-k3.1-pro",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 2.1, cached: 0.25, output: 10.5 },
    creditPrices: { input: 0.24, cached: 0.2, output: 7 },
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    // Always reasons; reasoning is billed as output.
    reasoning: true,
    line: "kimi",
    // dl Pro only on the free tier (paid plans carry their own Kimi allowance): Open Relay serves
    // DeepSeek first-choice for everyone, so the model keeps its own Pro rule. Its per-person cap
    // is its own (modelPersonWeeklyUsd.kimi-k3.1-pro).
    plans: "pro",
    ownCaps: true,
    backups: [
      { provider: "deepinfra", upstreamModel: "moonshotai/Kimi-K3.1-Pro", creditPrices: { input: 1.9, cached: 0.19, output: 9.5 } },
    ],
  },
  // GLM 5.3 Flash, in every plan with its own weekly cap (ENG-287). Served by DeepInfra
  // (https://deepinfra.com/zai-org/GLM-5.3-Flash), which lists it live on 2026-12-05; its list
  // prices, USD per million tokens (input / cached input / output), what the credit is charged:
  // $0.15 / $0.03 / $0.50, about $0.0379 per million real tokens at the plan mix (plans.ts).
  // Open Relay stays a backup while `providerModels.openrelay` lists it; past both, DeepSeek
  // (its `fallback`). Its access and per-person cap are its own (`plans`, `ownCaps`).
  {
    id: "z-ai/glm-5.3-flash",
    name: "GLM 5.3 Flash",
    provider: "deepinfra",
    upstreamModel: "zai-org/GLM-5.3-Flash",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 0.15, cached: 0.03, output: 0.5 },
    // 1M in on DeepInfra's catalog; 131K out there is its assistant cap, 32K here keeps a
    // request well inside it and inside Open Relay's window.
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    // DeepInfra lists image input; not tried with an image yet.
    vision: false,
    // Reasons before it answers; billed as output.
    reasoning: true,
    fallback: "deepseek/deepseek-v4.1-flash-1214",
    line: "glm",
    backups: [
      // Open Relay: its list price is its credit price; it reports its cost (`openrelay.cost_nano_usd`).
      { provider: "openrelay", upstreamModel: "openrelay/glm-5.3-flash" },
      // ENG-1223: OpenRouter as a second source for GLM, allowlisted pilot only (providers.ts
      // allowlistedOnly, `providerAllowlist.openrouter`); cash, charged at the reported usage.cost.
      { provider: "openrouter", upstreamModel: "z-ai/glm-5.3-flash" },
    ],
    plans: "all",
    ownCaps: true,
  },
  // Hy4.1 Flash, in every standard plan with its own weekly cap (ENG-287). Served by DeepInfra
  // (https://deepinfra.com/tencent/Hy4.1-flash), which lists it on 2026-12-29; its list prices,
  // USD per million tokens: $0.07 / $0.003 / $0.281, billed 20% off ($0.056 / $0.0024 / $0.2248;
  // DeepInfra's live `estimated_cost` matches), about $0.0060 per million real tokens at the plan
  // mix (plans.ts). Falls back to DeepSeek when its cap is spent (plan-limits.ts).
  // ENG-1185: DeepInfra deprecates `tencent/Hy4-flash` on 5 Jan 2027 02:20 UTC and redirects it to
  // this model at its price. The old id stays a hidden alias of HY4_MODEL.
  // ENG-604: Fireworks is its second upstream, so a DeepInfra failure or pause still serves Hy4.1.
  // Fireworks' regular tier (`hy4p1-flash`; never the cheaper spot route, which carries no uptime
  // promise), at list prices. It is a backup, not a gated first choice: every plan fails over to
  // it, and `providerAllowlist.fireworks` (the Fast DeepSeek pilot) does not gate it.
  {
    id: "tencent/hy4.1-flash",
    name: "Hy4.1 Flash",
    provider: "deepinfra",
    upstreamModel: "tencent/Hy4.1-flash",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 0.056, cached: 0.0024, output: 0.2248 },
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    // DeepInfra lists image input; not tried with an image yet.
    vision: false,
    reasoning: true,
    fallback: "deepseek/deepseek-v4.1-flash-1214",
    line: "hy4",
    backups: [
      // ENG-604/ENG-1185: Fireworks, second, while `providerModels.fireworks` lists this model. Its
      // list prices, USD per million tokens (input / cached input / output): $0.07 / $0.003 / $0.281.
      { provider: "fireworks", upstreamModel: "accounts/fireworks/models/hy4p1-flash", creditPrices: { input: 0.07, cached: 0.003, output: 0.281 } },
      // ENG-1223: OpenRouter as a second source for Hy4, allowlisted pilot only (providers.ts
      // allowlistedOnly, `providerAllowlist.openrouter`); cash, charged at the reported usage.cost.
      { provider: "openrouter", upstreamModel: "tencent/hy4.1-flash" },
    ],
  },
];

/** A model's upstreams in the order they're tried: its `firstChoice`, its own provider, then its `backups`. */
export function upstreamsOf(model: FreeModel): ModelUpstream[] {
  const own: ModelUpstream = { provider: model.provider, upstreamModel: model.upstreamModel, ...(model.creditPrices ? { creditPrices: model.creditPrices } : {}), ...(model.billedPrices ? { billedPrices: model.billedPrices } : {}) };
  return [...(model.firstChoice ?? []), own, ...(model.backups ?? [])];
}

/** The upstreams other than the model's own provider: its `firstChoice` and `backups`. */
function otherUpstreams(model: FreeModel): ModelUpstream[] {
  return [...(model.firstChoice ?? []), ...(model.backups ?? [])];
}

/**
 * The model as one of its upstreams serves it: that provider, wire id and credit prices; the id,
 * name, prices and budget stay the model's. The model itself for its own provider.
 */
export function onUpstream(model: FreeModel, provider: Provider): FreeModel {
  if (provider === model.provider) return model;
  const upstream = otherUpstreams(model).find((entry) => entry.provider === provider);
  if (!upstream) return model;
  const { creditPrices: _credit, billedPrices: _billed, ...rest } = model;
  return { ...rest, provider: upstream.provider, upstreamModel: upstream.upstreamModel, ...(upstream.creditPrices ? { creditPrices: upstream.creditPrices } : {}), ...(upstream.billedPrices ? { billedPrices: upstream.billedPrices } : {}) };
}

/** Whether `provider` is a `firstChoice` upstream of the model: tried before its own provider. */
export function isFirstChoice(model: FreeModel, provider: string): boolean {
  return (model.firstChoice ?? []).some((entry) => entry.provider === provider);
}

/** Whether `provider` is one of the model's upstreams. */
export function servedBy(model: FreeModel, provider: string): boolean {
  // ENG-751: the Ultra Fast entry is served only on the gated Fireworks ultra-fast route, never
  // by its placeholder own provider (Luminal).
  if (model.ultraFastOnly === true) return provider === "fireworks";
  return model.provider === provider || otherUpstreams(model).some((entry) => entry.provider === provider);
}

/** The model a request gets when it doesn't name one, and the one the pickers lead with. */
export const DEFAULT_MODEL = "gpt-6-luna";

/** The DeepSeek model: every GPT-6 model's fallback. */
export const DEEPSEEK_MODEL = "deepseek/deepseek-v4.1-flash-1214";

/** ENG-785: the old Standard DeepSeek id, kept as a hidden accepted alias of DEEPSEEK_MODEL. */
export const DEEPSEEK_ALIAS_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/** ENG-1185: the Hy4.1 Flash model and the old Hy4 Flash id, kept as a hidden accepted alias. */
export const HY4_MODEL = "tencent/hy4.1-flash";
export const HY4_ALIAS_MODEL = "tencent/hy4-flash";

/** The canonical model id: the old 1017 and Hy4 Flash aliases resolve to their models, every other id is itself. */
export function canonicalModelId(id: string): string {
  if (id === DEEPSEEK_ALIAS_MODEL) return DEEPSEEK_MODEL;
  if (id === HY4_ALIAS_MODEL) return HY4_MODEL;
  return id;
}

/** ENG-751: the Ultra Fast DeepSeek entry (Fireworks ultra-fast route, a Fast plan's weekly allowance). */
export const ULTRAFAST_MODEL = "deepseek/deepseek-v4.1-flash-ultrafast";

export const ALLOWED_MODELS: readonly string[] = FREE_MODELS.map((model) => model.id);

export function modelById(id: unknown): FreeModel | undefined {
  const canonical = typeof id === "string" ? canonicalModelId(id) : id;
  return typeof canonical === "string" ? FREE_MODELS.find((model) => model.id === canonical) : undefined;
}

export function isFreeModelId(id: unknown): id is string {
  return modelById(id) !== undefined;
}

/** The pool a model's tokens come from; undefined for a model the free tier doesn't serve. */
export function poolOf(id: unknown): Pool | undefined {
  return modelById(id)?.pool;
}

/** The dollar budget a model's usage counts against; undefined for a model the free tier doesn't serve. */
export function familyOf(id: unknown): Family | undefined {
  return modelById(id)?.family;
}

/** The dollar budget a pool's usage counts against. */
export function familyOfPool(pool: Pool): Family {
  return pool === "deepseek" ? "deepseek" : "gpt6";
}

/** The models that draw from one pool. */
export function modelsInPool(pool: Pool): FreeModel[] {
  return FREE_MODELS.filter((model) => model.pool === pool);
}

/** The model to retry on when `id`'s provider fails, if it has one. */
export function fallbackOf(id: unknown): FreeModel | undefined {
  const model = modelById(id);
  return model?.fallback ? modelById(model.fallback) : undefined;
}

/** What a model's usage costs at its allowance prices. */
export function allowancePrices(model: FreeModel): Prices {
  return model.prices;
}

/** What a model's usage costs its provider's credit pool: the billed rate when set (`billedPrices`), else its `creditPrices`, else `prices`. */
export function creditPrices(model: FreeModel): Prices {
  return model.billedPrices ?? model.creditPrices ?? model.prices;
}

/**
 * The version of the price table. Bump it in the same change whenever any model's `prices` or
 * `creditPrices` change, so a ledger row says which rates it was costed at.
 */
export const RATE_VERSION = "2026-12-29b";

/**
 * What one provider attempt costs at list rate: OpenRouter is billed at the model's own list
 * prices; every other upstream at its `creditPrices`, which `onUpstream` already swapped in.
 */
export function attemptListPrices(model: FreeModel, provider: Provider): Prices {
  return provider === "openrouter" ? model.prices : creditPrices(model);
}

/**
 * What one provider attempt costs at the provider's list rate, BEFORE any invoiced discount
 * (`billedPrices`): OpenRouter at the model's own list prices; every other upstream at its
 * list `creditPrices` (the upstream's own entry from `onUpstream`, not `creditPrices()` which
 * already prefers the invoiced `billedPrices`). ENG-1292: the analytics events' `cost_list_nano`
 * (cost before provider-level discounts).
 */
export function providerListPrices(model: FreeModel, provider: Provider): Prices {
  if (provider === "openrouter") return model.prices;
  const upstream = onUpstream(model, provider);
  return upstream.creditPrices ?? model.prices;
}
