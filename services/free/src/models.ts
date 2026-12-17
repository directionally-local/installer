/**
 * The models the free tier serves, and the weekly allowance each one draws from.
 *
 * The providers (providers.ts), each on its own prepaid credit: OpenAI (the default), Luminal,
 * which serves DeepSeek, DeepInfra, which serves Hy4 Flash and GLM 5.3 Flash while its credit
 * lasts, Liquid Inference, which serves Kimi and GLM 5.3 (off for now) and is GLM 5.3 Flash's
 * last upstream while it is paused, and Open Relay, GLM 5.3 Flash's backup upstream and, when on
 * for them, the first-choice upstream of DeepSeek and Kimi (`firstChoice`). A model's
 * `family` is the weekly dollar budget it spends: every GPT-6 model shares the GPT-6 budget, and
 * the open models (DeepSeek, Kimi, GLM, Hy4) share the "deepseek" one, much larger (DeepSeek costs a
 * fraction as much per token). A model's `pool` is its weekly token allowance inside that: Luna, Sol and
 * Astra each have one; DeepSeek has no token cap, only its dollar budget.
 *
 * Prices are USD per million tokens, from the providers' own pages on 2026-11-06 (DeepInfra's on
 * 2026-12-05):
 *   - OpenAI: https://developers.openai.com/api/docs/models/<id> (input / cached input / output)
 *   - Luminal: https://luminal.com/pricing
 * `prices` is what the person's weekly dollar allowance is charged; `creditPrices` is what the
 * provider's credit pool is charged (they differ for DeepSeek, whose Luminal list price is
 * higher than what OpenRouter billed us for the same model).
 */

import type { Prices } from "./config.js";

/** Who serves a model (see providers.ts). OpenRouter stays for the old setting; the free tier doesn't use it. */
export type Provider = "openai" | "luminal" | "liquid" | "openrelay" | "deepinfra" | "fireworks" | "openrouter" | "autoloops";

/**
 * A model's line, as /v1/providers shows it: what the model is, whoever serves it. Not a
 * budget: DeepSeek, GLM and Kimi all spend the one open-models budget (`family` "deepseek").
 */
export type ModelLine = "gpt6" | "deepseek" | "glm" | "kimi" | "hy4";

/**
 * A marketplace provider's per-request rules (Liquid Inference): the sellers that may serve the
 * model and the most it may cost, USD per million tokens. Both are runtime settings too
 * (providers.ts `exchangeRules`); these are the defaults.
 */
export interface ExchangeDefaults {
  allow: readonly string[];
  maxPrices: Prices;
}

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
  /** Marketplace rules (Liquid Inference only). */
  exchange?: ExchangeDefaults;
  /** Off until the provider's `providerModels.<id>` setting lists it (default: on). */
  enabledByDefault?: boolean;
  /**
   * More upstreams for the same model, tried in order after its own provider (`provider`,
   * `upstreamModel`, `exchange`, `creditPrices`): when the one before can't serve (its limits)
   * or fails before anything reaches the client (429, 5xx, a timeout, no eligible offer). Each is
   * on while its provider's `providerModels.<id>` lists the model. See `upstreamsOf`.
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
   * model free for everyone on a provider whose other models are Pro-only (GLM 5.3 Flash on
   * Liquid, where Kimi is a Pro perk). Unset: its provider's plans and opt-in decide.
   */
  plans?: "all" | "pro";
  /**
   * Its per-person weekly cap is its own (`modelPersonWeeklyUsd.<key>`, providers.ts), counted
   * across all its upstreams, instead of its providers' `providerPersonWeeklyUsd.<id>`; and its
   * spend doesn't count toward those.
   */
  ownCaps?: boolean;
}

/** One upstream of a model: who serves it, under what id, with what marketplace rules and credit prices. */
export interface ModelUpstream {
  provider: Provider;
  upstreamModel: string;
  exchange?: ExchangeDefaults;
  /** What this upstream's credit is charged when it doesn't report a cost; the model's `prices` when unset. */
  creditPrices?: Prices;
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
    fallback: "deepseek/deepseek-v4.1-flash-1017",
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
    fallback: "deepseek/deepseek-v4.1-flash-1017",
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
    fallback: "deepseek/deepseek-v4.1-flash-1017",
    line: "gpt6",
  },
  {
    id: "deepseek/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash",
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
      // 2026-12-16 (ENG-686), from the account's live billing summary: the "DeepSeek V4.1 Flash
      // 1214 (Ultrafast)" bucket is billed at 1.2e-6 / 2.4e-8 / 4.8e-6 per token ($1.20 / $0.024
      // / $4.80 per Mtok), the same as 1017 Ultra-fast, not models.dev's 0.375 / 0.0075 / 1.50.
      { provider: "fireworks", upstreamModel: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast", creditPrices: { input: 1.2, cached: 0.024, output: 4.8 } },
      // Open Relay, before Luminal while `providerModels.openrelay` lists it, for the people in
      // `firstChoicePercent.openrelay.deepseek-v4.1-flash-1017` (providers.ts firstChoiceFor). Its prices
      // (https://openrelay.inc/models/deepseek-v4.1-flash, matched against `cost_nano_usd` on
      // live requests 2026-11-26); it reports its cost, these count only when it doesn't. Its
      // context is 384K: a longer prompt goes on to Luminal (a 400 context_length_exceeded).
      // ENG-686: stays on 1017 until Open Relay serves 1214.
      { provider: "openrelay", upstreamModel: "openrelay/deepseek-v4.1-flash", creditPrices: { input: 0.035, cached: 0.01, output: 0.33 } },
      // DeepInfra, second (after Open Relay, before Luminal). OpenAI-compatible; ids from
      // https://api.deepinfra.com/v1/openai/models on 2026-12-16 (ENG-686, 1214). Its list prices,
      // USD per million tokens: a 51% promo may apply, but the list price is the safe upper bound.
      { provider: "deepinfra", upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214", creditPrices: { input: 0.2, cached: 0.006, output: 0.6 } },
      // Last in firstChoice, and its firstChoicePercent stays 0, so it is never picked as the
      // primary — it becomes a fallback after the usual provider (Luminal).
      { provider: "autoloops", upstreamModel: "deepseek-v4.1-flash", creditPrices: { input: 0.141, cached: 0.00282, output: 0.564 } },
    ],
  },
  // ENG-751: the Ultra Fast entry, the second DeepSeek model id. DeepSeek V4.1 Flash on the gated
  // Fireworks ultra-fast route only (never the Standard upstreams), drawn from a Fast plan's
  // weekly allowance: a Fast-plan account's model, and on an account with both plans listed
  // alongside the Standard entry. Its own provider stays non-registry Luminal so no public list
  // names Fireworks (a hidden provider); `ultraFastOnly` keeps routing on the one firstChoice
  // upstream and never on Luminal. Prices are the Fireworks Ultra-fast list prices (the same
  // 1214 Ultra-fast router the Standard entry's pilot uses), USD per million tokens.
  {
    id: "deepseek/deepseek-v4.1-flash-ultrafast",
    name: "DeepSeek V4.1 Flash Ultra Fast",
    provider: "luminal",
    upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 1.2, cached: 0.024, output: 4.8 },
    creditPrices: { input: 1.2, cached: 0.024, output: 4.8 },
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    vision: true,
    reasoning: true,
    line: "deepseek",
    ultraFastOnly: true,
    firstChoice: [{ provider: "fireworks", upstreamModel: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast", creditPrices: { input: 1.2, cached: 0.024, output: 4.8 } }],
  },
  // Liquid Inference (an exchange: each request goes to the cheapest seller that passes the
  // request's rules). Ids, limits and prices from https://liquidinference.ai/models/<id> and the
  // public offers (https://router.inference.ai.exchange/v1/exchange/offers) on 2026-11-23.
  // Kimi and GLM 5.3 draw the open-models budget, and both are dl Pro only by default
  // (`providerPlans.liquid`), with a small weekly ration a person (providers.ts), because the
  // Liquid credit is small. GLM 5.3 Flash (below) is on Liquid too, free for everyone.
  {
    id: "moonshotai/kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    provider: "liquid",
    upstreamModel: "kimi-k3.1-pro",
    pool: "deepseek",
    family: "deepseek",
    // Charged at the request's price ceilings (below), so a person's open-models week can't
    // stretch further on Kimi than it costs. Moonshot's list price is $2 / $0.20 / $10.
    prices: { input: 2.1, cached: 0.25, output: 10.5 },
    // The credit is charged what the exchange reports (`exchange.charge.total_usd`) when it
    // says; these, the ceilings plus the 5% exchange fee, only when it doesn't.
    creditPrices: { input: 2.205, cached: 0.2625, output: 11.025 },
    // 1,048,576 on every offer seen; 131,072 out on the zero-retention ones.
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    // Always reasons; reasoning is billed as output.
    reasoning: true,
    line: "kimi",
    firstChoice: [
      // Open Relay, before Liquid while `providerModels.openrelay` lists it. Its prices
      // (https://openrelay.inc/models/kimi-k3.1-pro, matched against `cost_nano_usd` on live
      // requests 2026-11-26). Its context is 256K: a longer prompt goes on to Liquid.
      { provider: "openrelay", upstreamModel: "openrelay/kimi-k3.1-pro", creditPrices: { input: 0.24, cached: 0.2, output: 7 } },
      // DeepInfra, second (after Open Relay, before Liquid). Its list prices, USD per million
      // tokens (a 51% promo may apply; the list price is the safe upper bound).
      { provider: "deepinfra", upstreamModel: "moonshotai/Kimi-K3.1-Pro", creditPrices: { input: 1.9, cached: 0.19, output: 9.5 } },
    ],
    exchange: {
      // Sellers that declare zero retention. Unverified: the handle is as the research saw it
      // on the providers page; the public offers carry no seller names. `privacy.retention:
      // "none"` is sent too, so a seller that can't keep it is never eligible either way.
      allow: ["deeprelay"],
      maxPrices: { input: 2.1, cached: 0.25, output: 10.5 },
    },
  },
  {
    id: "z-ai/glm-5.3",
    name: "GLM 5.3",
    provider: "liquid",
    upstreamModel: "glm-5.3",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 0.15, cached: 0.03, output: 0.6 },
    creditPrices: { input: 0.1575, cached: 0.0315, output: 0.63 },
    // 1,048,576 in and 65,536 out on the cheapest zero-retention offer (blackfuel); unverified
    // for the others.
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    // Text only.
    vision: false,
    reasoning: true,
    line: "glm",
    exchange: {
      // Checked by a live request on 2026-11-23 (served by blackfuel).
      allow: ["blackfuel", "Asari AI"],
      maxPrices: { input: 0.15, cached: 0.03, output: 0.6 },
    },
    // Defined, off: Kimi is the Liquid model the free tier starts with.
    enabledByDefault: false,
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
    fallback: "deepseek/deepseek-v4.1-flash-1017",
    line: "glm",
    backups: [
      // Open Relay: its list price is its credit price; it reports its cost (`openrelay.cost_nano_usd`).
      { provider: "openrelay", upstreamModel: "openrelay/glm-5.3-flash" },
      // Liquid Inference (paused today), with its own sellers and price ceilings, back when it
      // returns. Its settings (`exchangeAllow.glm-5.3-flash`, `exchangeMaxPrices...`) stay as they were.
      {
        provider: "liquid",
        upstreamModel: "glm-5.3-flash",
        exchange: {
          // The sellers that served it in the 24 Nov bake-off with `privacy.retention: "none"`, both
          // checked again by a live request on 2026-11-24: munitoai (the cheapest, $0.02765 /
          // $0.005743 / $0.09571, region "global") and tensorx ($0.20 / $0.05 / $0.50, region "eu").
          allow: ["munitoai", "tensorx"],
          // Admits both; the exchange picks the cheapest (munitoai) and keeps a session there.
          maxPrices: { input: 0.2, cached: 0.05, output: 0.5 },
        },
      },
    ],
    plans: "all",
    ownCaps: true,
  },
  // Hy4 Flash, in every standard plan with its own weekly cap (ENG-287). Served by DeepInfra
  // (https://deepinfra.com/tencent/Hy4-flash), which lists it live on 2026-12-05; its list prices,
  // USD per million tokens: $0.07 / $0.003 / $0.281, about $0.0075 per million real tokens at the
  // plan mix (plans.ts). Falls back to DeepSeek when its cap is spent (plan-limits.ts).
  // ENG-604: Fireworks is its second upstream, so a DeepInfra failure or pause still serves Hy4.
  // Fireworks' regular tier (never the cheaper `hy4-flash-spot`, which carries no uptime promise),
  // at the same list prices DeepInfra charges. It is a backup, not a gated first choice: every plan
  // fails over to it, and `providerAllowlist.fireworks` (the Fast DeepSeek pilot) does not gate it.
  {
    id: "tencent/hy4-flash",
    name: "Hy4 Flash",
    provider: "deepinfra",
    upstreamModel: "tencent/Hy4-flash",
    pool: "deepseek",
    family: "deepseek",
    prices: { input: 0.07, cached: 0.003, output: 0.281 },
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    // DeepInfra lists image input; not tried with an image yet.
    vision: false,
    reasoning: true,
    fallback: "deepseek/deepseek-v4.1-flash-1017",
    line: "hy4",
    backups: [
      // ENG-604: Fireworks, second, while `providerModels.fireworks` lists this model. Its list
      // prices, USD per million tokens (input / cached input / output), the same as DeepInfra's.
      { provider: "fireworks", upstreamModel: "accounts/fireworks/models/hy4-flash", creditPrices: { input: 0.07, cached: 0.003, output: 0.281 } },
    ],
  },
];

/** A model's upstreams in the order they're tried: its `firstChoice`, its own provider, then its `backups`. */
export function upstreamsOf(model: FreeModel): ModelUpstream[] {
  const own: ModelUpstream = { provider: model.provider, upstreamModel: model.upstreamModel, ...(model.exchange ? { exchange: model.exchange } : {}), ...(model.creditPrices ? { creditPrices: model.creditPrices } : {}) };
  return [...(model.firstChoice ?? []), own, ...(model.backups ?? [])];
}

/** The upstreams other than the model's own provider: its `firstChoice` and `backups`. */
function otherUpstreams(model: FreeModel): ModelUpstream[] {
  return [...(model.firstChoice ?? []), ...(model.backups ?? [])];
}

/**
 * The model as one of its upstreams serves it: that provider, wire id, marketplace rules and
 * credit prices; the id, name, prices and budget stay the model's. The model itself for its own provider.
 */
export function onUpstream(model: FreeModel, provider: Provider): FreeModel {
  if (provider === model.provider) return model;
  const upstream = otherUpstreams(model).find((entry) => entry.provider === provider);
  if (!upstream) return model;
  const { exchange: _exchange, creditPrices: _credit, ...rest } = model;
  return { ...rest, provider: upstream.provider, upstreamModel: upstream.upstreamModel, ...(upstream.exchange ? { exchange: upstream.exchange } : {}), ...(upstream.creditPrices ? { creditPrices: upstream.creditPrices } : {}) };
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
export const DEEPSEEK_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/** ENG-751: the Ultra Fast DeepSeek entry (Fireworks ultra-fast route, a Fast plan's weekly allowance). */
export const ULTRAFAST_MODEL = "deepseek/deepseek-v4.1-flash-ultrafast";

export const ALLOWED_MODELS: readonly string[] = FREE_MODELS.map((model) => model.id);

export function modelById(id: unknown): FreeModel | undefined {
  return typeof id === "string" ? FREE_MODELS.find((model) => model.id === id) : undefined;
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

/** What a model's usage costs its provider's credit pool. */
export function creditPrices(model: FreeModel): Prices {
  return model.creditPrices ?? model.prices;
}

/**
 * The version of the price table. Bump it in the same change whenever any model's `prices` or
 * `creditPrices` change, so a ledger row says which rates it was costed at.
 */
export const RATE_VERSION = "2026-12-17a";

/**
 * What one provider attempt costs at list rate: OpenRouter is billed at the model's own list
 * prices; every other upstream at its `creditPrices`, which `onUpstream` already swapped in.
 */
export function attemptListPrices(model: FreeModel, provider: Provider): Prices {
  return provider === "openrouter" ? model.prices : creditPrices(model);
}
