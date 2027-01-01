/**
 * The providers the free tier buys tokens from: one typed list, so a new provider is one entry
 * here, its models in models.ts, its settings in runtime-config.ts and its key as a secret (see
 * the README, "Providers").
 *
 * Each provider has its own prepaid credit and weekly credit budget, and its spend is tracked
 * apart (directory-object.ts). OpenAI and Luminal came first and keep their own settings
 * (`openaiCreditUsd`, `luminalCreditUsd` and the weekly ones; `providerCredit.openai` and the like
 * are aliases) and their own behaviour when the credit runs out: OpenAI falls back to DeepSeek,
 * Luminal pauses with a retryable 503 `upstream_unavailable`. Every later provider is "registry"
 * style: its settings are `provider<Setting>.<id>`, and when it can't serve (paused, out of
 * credit, its weekly budget used, or a person's opt-in cap reached) its models leave /v1/models;
 * a request for one from Autopilot gets the 402 `provider_limit` naming DeepSeek as the
 * alternative, and from another coding agent a retryable 503 `upstream_unavailable` (ENG-1047).
 *
 * A model can have more than one upstream (models.ts `backups`: GLM 5.3 Flash on Open Relay).
 * `registryRoute` says which of them can serve it now, in order; the model is
 * blocked only when none can. Such a model's access and per-person cap are its own (models.ts
 * `plans`, `ownCaps`; `modelPersonWeeklyUsd.<key>`), and each upstream can hold it to a weekly
 * share of its credit (`modelWeeklyCredit.<provider>.<key>`), so the models on one provider
 * can't starve each other.
 *
 * A model can also have upstreams tried before its own provider (models.ts `firstChoice`:
 * DeepSeek and Kimi K3.1 Pro on Open Relay). Each serves while its provider is on, lists the
 * model and is within its budgets (upstreamBlock); otherwise, or when it fails before anything
 * reaches the client, the model's own provider serves as before (`firstChoiceUpstreams`). Access,
 * per-person caps and the allowance stay the model's own provider's.
 *
 * Nothing here is secret: the keys are only named (`keyEnv`), never read.
 */

import { openRelayRules, shapeOpenRelayRequest, type ShapedRequest } from "./openrelay-shape.js";
import type { FreeConfig, Prices } from "./config.js";
import { DEEPSEEK_MODEL, FREE_MODELS, isFirstChoice, servedBy, upstreamsOf, type FreeModel } from "./models.js";
export function mKEY(m: FreeModel): string { return m.id.slice(m.id.lastIndexOf("/") + 1); }

export type ProviderId = "openai" | "luminal" | "openrelay" | "deepinfra" | "relace" | "inferact" | "fireworks" | "autoloops" | "openrouter";
export const PROVIDER_IDS: readonly ProviderId[] = ["openai", "luminal", "openrelay", "deepinfra", "relace", "inferact", "fireworks", "autoloops", "openrouter"];

/** How the service talks to it: OpenAI's Responses API, or chat completions. */
export type ApiStyle = "openai-chat" | "openai-responses";

export type ProviderStatus = "on" | "paused";
export const PROVIDER_STATUSES: readonly ProviderStatus[] = ["on", "paused"];

/** ENG-383: an invalid provider status env var pauses that provider and logs this warning. */
export function invalidProviderStatusMessage(envName: string, raw: string): string {
  return `${envName} must be "on" or "paused" (got "${raw}"); pausing that provider.`;
}

/** Who a registry provider serves: dl Pro only (admins too, for testing), or every plan. */
export type ProviderPlans = "pro" | "all";
export const PROVIDER_PLANS: readonly ProviderPlans[] = ["pro", "all"];

export interface ProviderSpec {
  id: ProviderId;
  name: string;
  website: string;
  /** The API's base URL; chat requests go to `${baseUrl}/chat/completions` (or `/responses`). */
  baseUrl: string;
  apiStyle: ApiStyle;
  /** The secret that holds its API key (`wrangler secret put <keyEnv>`). */
  keyEnv: string;
  /** "legacy": its own setting names and credit behaviour (see above); "registry": the generic ones. */
  kind: "legacy" | "registry";
  /**
   * Registry only: the per-person weekly cap (`providerPersonWeeklyUsd.<id>`) holds everyone,
   * whatever the plans and opt-in say. Without it the cap holds only while the provider is opt-in
   * or Pro-only.
   */
  capsEveryone?: boolean;
  /**
   * A per-person pilot (ENG-266): only the GitHub ids in `providerAllowlist.<id>` are served by
   * it, and nobody else ever is — not as a default, a first choice or a backup. An empty list
   * serves nobody. It is never a general fallback for a model. OpenRouter's list can be turned
   * off at runtime with `providerAllowlistOnly.openrouter` (ENG-1223); it still has no `fastTier`.
   */
  allowlistedOnly?: boolean;
  /**
   * The Fast plans' upstream (ENG-274): an account on a Fast plan is served by it for the
   * model's own route, exactly as an allowlisted pilot id is. Standard plans never are.
   */
  fastTier?: boolean;
  /** Never shown in the public provider list (/v1/providers): a per-person pilot customers can't choose. */
  hidden?: boolean;
}

export const PROVIDERS: readonly ProviderSpec[] = [
  { id: "openai", name: "OpenAI", website: "https://openai.com/", baseUrl: "https://api.openai.com/v1", apiStyle: "openai-responses", keyEnv: "OPENAI_API_KEY", kind: "legacy" },
  { id: "luminal", name: "Luminal", website: "https://luminal.com/", baseUrl: "https://flash.luminal.cloud/v1", apiStyle: "openai-chat", keyEnv: "LUMINAL_API_KEY", kind: "legacy" },
  {
    id: "openrelay",
    name: "Open Relay",
    website: "https://openrelay.inc/",
    // OpenAI-compatible chat completions (https://docs.openrelay.inc/docs/inference/openai-sdks).
    baseUrl: "https://inference.openrelay.inc/v1",
    apiStyle: "openai-chat",
    keyEnv: "OPENRELAY_API_KEY",
    kind: "registry",
    capsEveryone: true,
  },
  {
    id: "deepinfra",
    name: "DeepInfra",
    website: "https://deepinfra.com/",
    // OpenAI-compatible: POST /chat/completions, GET /models (https://deepinfra.com/docs/openai_api).
    baseUrl: "https://api.deepinfra.com/v1/openai",
    apiStyle: "openai-chat",
    keyEnv: "DEEPINFRA_API_KEY",
    kind: "registry",
    capsEveryone: true,
  },
  {
    id: "relace",
    name: "Relace",
    website: "https://relace.ai/",
    // OpenAI-compatible chat completions (https://models.relace.ai/v1).
    baseUrl: "https://models.relace.ai/v1",
    apiStyle: "openai-chat",
    keyEnv: "RELACE_API_KEY",
    kind: "registry",
    capsEveryone: true,
  },
  {
    id: "inferact",
    name: "Inferact",
    website: "https://inferact.ai/",
    // OpenAI-compatible chat completions (https://us.api.inferact.ai/v1).
    baseUrl: "https://us.api.inferact.ai/v1",
    apiStyle: "openai-chat",
    keyEnv: "INFERACT_API_KEY",
    kind: "registry",
    capsEveryone: true,
    hidden: true,
  },
  {
    id: "fireworks",
    name: "Fireworks",
    website: "https://fireworks.ai/",
    // OpenAI-compatible chat completions (https://docs.fireworks.ai/api-reference/).
    baseUrl: "https://api.fireworks.ai/inference/v1",
    apiStyle: "openai-chat",
    keyEnv: "FIREWORKS_API_KEY",
    kind: "registry",
    // The Fast plans' upstream (ENG-274) and a per-person pilot (ENG-266): only an account on a
    // Fast plan or a GitHub id on `providerAllowlist.fireworks` reaches it as a first choice, and it
    // is never named in a public list. Its one ungated route is Hy4.1 Flash's backup (ENG-604):
    // every plan fails over to it when DeepInfra can't serve.
    allowlistedOnly: true,
    fastTier: true,
    hidden: true,
  },
  {
    id: "autoloops",
    name: "Autoloops",
    website: "https://autoloops.ai/",
    baseUrl: "https://api.autoloops.ai/v1",
    apiStyle: "openai-chat",
    keyEnv: "AUTOLOOPS_API_KEY",
    kind: "registry",
    hidden: true,
    // ENG-1152: hidden first-choice upstream with a rollout gate: a nonempty allowlist retains
    // the internal pilot on every request path; clearing it explicitly opens eligibility to all.
    // Eligible callers follow firstChoicePercent / tierPriority like other upstreams. Unlike
    // Fireworks' allowlistedOnly pilot, an empty list opens rather than closes eligibility.
    // The first-choice path does NOT enforce providerPersonWeeklyUsd (capsEveryone included).
    capsEveryone: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    website: "https://openrouter.ai/",
    baseUrl: "https://openrouter.ai/api/v1",
    apiStyle: "openai-chat",
    keyEnv: "OPENROUTER_API_KEY",
    kind: "registry",
    // ENG-1223: a per-person pilot (Standard DeepSeek, GLM 5.3 Flash, Hy4.1 Flash); only the GitHub
    // ids in `providerAllowlist.openrouter` reach it, never a default, first choice or backup for
    // anyone else and never named publicly. Its cash accounting (usage.cost) and privacy pin
    // (data_collection "deny", zdr true, allow_fallbacks false) are unchanged.
    allowlistedOnly: true,
    hidden: true,
  },
];

/** The registry-style providers: the ones with `provider<Setting>.<id>` settings. */
export type RegistryProviderId = "openrelay" | "deepinfra" | "relace" | "inferact" | "fireworks" | "autoloops" | "openrouter";

export function providerSpec(id: ProviderId): ProviderSpec {
  return PROVIDERS.find((provider) => provider.id === id)!;
}

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
}

export function isRegistryProvider(value: unknown): value is RegistryProviderId {
  return isProviderId(value) && providerSpec(value).kind === "registry";
}

/** A provider's models (its own and the ones it is a backup upstream of), in FREE_MODELS order. */
export function providerModels(id: ProviderId): FreeModel[] {
  return FREE_MODELS.filter((model) => servedBy(model, id));
}

/** The short key a model's own settings use: its id after the last "/" ("glm-5.3-flash"). */
export function modelKey(model: FreeModel): string {
  return model.id.slice(model.id.lastIndexOf("/") + 1);
}

/** What the generic settings say about one provider, whatever their names. */
export interface ProviderSettings {
  status: ProviderStatus;
  /** Prepaid credit, USD: at or past it the provider is out of credit. */
  creditUsd: number;
  /** The most its credit may spend a week on everyone but admins; undefined: no weekly budget. */
  weeklyCreditUsd: number | undefined;
  /**
   * Opt-in: never a default or a fallback, only served to people who pick one of its models, and
   * held to `personWeeklyUsd` a person a week (besides the open-models budget).
   */
  optIn: boolean;
  personWeeklyUsd: number | undefined;
  /**
   * Which plans may use its models: "pro" (dl Pro subscribers and admins only; free accounts get
   * 402 `provider_limit` reason `pro_only`) or "all". With "pro", `personWeeklyUsd` is Pro's
   * weekly ration of it, opt-in or not.
   */
  plans: ProviderPlans;
  /** The model ids that are on. */
  models: readonly string[];
}



/** The settings registry providers keep in the config, by their setting names. */
export type RegistrySettingsConfig = {
  "providerStatus.openrouter": ProviderStatus;
  "providerCredit.openrouter": number;
  "providerWeeklyCredit.openrouter": number | undefined;
  "providerPersonWeeklyUsd.openrouter": number | undefined;
  "providerOptIn.openrouter": boolean;
  "providerPlans.openrouter": ProviderPlans;
  "providerModels.openrouter": readonly string[];
  /**
   * ENG-781: when true, Standard DeepSeek's first choice is the best measured ready first-choice
   * upstream (reliability then speed, with hysteresis) for every caller, instead of the
   * `firstChoicePercent` splits. Off (the default): routing is unchanged.
   */
  performanceRouting: boolean;
  /**
   * ENG-904: tiered minimum-speed routing for Standard DeepSeek (default false). On: the first
   * choice is picked per caller tier (internal, paid, free) from each upstream's recent measured
   * speed against the tier's floor, with hysteresis; providers below the floor or unmeasured are
   * emergency backups only. Off: routing is unchanged.
   */
  tieredSpeedRouting: boolean;
  /** ENG-904: the minimum recent median tok/s a first-choice upstream needs for each caller tier. */
  "tierMinTokensPerSecond.internal": number;
  "tierMinTokensPerSecond.paid": number;
  "tierMinTokensPerSecond.free": number;
  /** ENG-904: the paid tier's target speed (tok/s): providers at or above it rank before the rest of the tier's qualifiers. */
  "tierTargetTokensPerSecond.paid": number;
  /** ENG-904: preferred first-choice providers per tier, in order (listed before unlisted, list order first). */
  "tierPriority.internal": readonly string[];
  "tierPriority.paid": readonly string[];
  "tierPriority.free": readonly string[];
  /** ENG-904: providers never used as a first choice for free callers while a non-excluded provider qualifies (cash providers). */
  "tierExcludeFromFirst.free": readonly string[];
  /** ENG-904: how often (ms) the per-tier speed state is evaluated and the ranked order recorded. */
  tierEvaluationIntervalMs: number;
  /** ENG-904: consecutive evaluations above/below the floor needed to recover or demote a provider. */
  tierSwitchEvaluations: number;
  /** ENG-815: percent tok/s a challenger must beat the tier's current first choice by before the first choice moves (default 25; 0 = no margin). */
  tierSwitchSpeedMarginPercent: number;
  /** ENG-904: the recent-traffic window (ms) for the tier speed measure (30 to 60 minutes; default 45). */
  tierMeasureWindowMs: number;
  /** ENG-966: absolute TTFT cap (ms) per tier; 0 = off. */
  "tierMaxTtftMs.internal": number;
  "tierMaxTtftMs.paid": number;
  "tierMaxTtftMs.free": number;
  /** ENG-966: percent of the 24h baseline TTFT a traffic-measured TTFT may reach before the provider is below floor; 0 = off. */
  tierTtftBaselineRatioPercent: number;
  /** ENG-904: Ultra Fast measured median target (tok/s); monitoring only in this slice. */
  ultraTargetTps: number;
  /** ENG-904: Ultra Fast measured median floor (tok/s); below it is flagged in admin, routing unchanged. */
  ultraFloorTps: number;
  /** ENG-815: adaptive routing selector in shadow mode (default false). On: it computes and logs decisions, never changes routing. */
  adaptiveSelectorShadow: boolean;
  /** ENG-1036: always send `stream: true` upstream and buffer server-side for non-stream clients (default false). */
  alwaysStreamUpstream: boolean;
  /** ENG-815: use the per-attempt upstream-only adapter (default false = approximate legacy adapter). */
  selectorUsePerAttempt: boolean;
  /** ENG-815: recent window (ms) for the selector's speed evidence (default 300000). */
  selectorRecentWindowMs: number;
  /** ENG-815: baseline window (ms) for the selector's speed evidence and reliability (default 1800000). */
  selectorBaselineWindowMs: number;
  /** ENG-815: minimum speed samples in the recent window before traffic/probes measure speed (default 3). */
  selectorMinRecentSamples: number;
  /** ENG-815: minimum speed samples in the baseline window before traffic/probes measure speed (default 3). */
  selectorMinBaselineSamples: number;
  /** ENG-815: minimum baseline success percent for a provider to be reliable (default 80). */
  selectorMinSuccessPercent: number;
  /** ENG-815: minimum baseline traffic attempts before reliability is computed from traffic (default 5). */
  selectorMinReliabilityAttempts: number;
  /** ENG-815: a sample older than this (ms) is stale and not usable as speed evidence (default 1800000). */
  selectorMaxSampleAgeMs: number;
  /** ENG-815: how often (ms) the shadow selector evaluates and logs (default 60000). */
  selectorEvaluationIntervalMs: number;
  /** ENG-815 dwell: consecutive evaluations a challenger must lead before first choice switches on paid/internal (default 5; 0/1 = no dwell; free is unchanged). */
  selectorDwellEvaluations: number;
  /** GLM 5.3 Flash's per-person weekly cap, USD, across its upstreams (models.ts `ownCaps`); undefined: none. */
  "modelPersonWeeklyUsd.glm-5.3-flash": number | undefined;
  /** Kimi K3.1 Pro's per-person weekly cap, USD, across its upstreams (models.ts `ownCaps`); undefined: none. */
  "modelPersonWeeklyUsd.kimi-k3.1-pro": number | undefined;
  "providerStatus.openrelay": ProviderStatus;
  "providerCredit.openrelay": number;
  "providerWeeklyCredit.openrelay": number | undefined;
  "providerPersonWeeklyUsd.openrelay": number | undefined;
  "providerOptIn.openrelay": boolean;
  "providerPlans.openrelay": ProviderPlans;
  "providerModels.openrelay": readonly string[];
  /** The most of Open Relay's weekly budget one model may use (everyone but admins), USD; undefined: no share of its own. */
  "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214": number | undefined;
  "modelWeeklyCredit.openrelay.kimi-k3.1-pro": number | undefined;
  /**
   * The share of people, 0 to 100, served DeepSeek by Open Relay first (firstChoiceFor); the rest
   * get Luminal first. Only while `providerModels.openrelay` lists DeepSeek and Open Relay can serve.
   */
  "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": number;
  /**
   * ENG-709: the share of people, 0 to 100, whose DeepSeek requests with an estimated real
   * prompt under `LUMINAL_SHORT_PROMPT_TOKENS` are served by Luminal first (sticky split on
   * `splitBucket(personId, "luminal", model.id)`). 0 (the default): nobody. Long prompts keep
   * the normal routing (Open Relay first when its share is set).
   */
  "luminalShortPromptPercent.deepseek-v4.1-flash-1214": number;
  "providerStatus.deepinfra": ProviderStatus;
  "providerCredit.deepinfra": number;
  "providerWeeklyCredit.deepinfra": number | undefined;
  "providerPersonWeeklyUsd.deepinfra": number | undefined;
  "providerOptIn.deepinfra": boolean;
  "providerPlans.deepinfra": ProviderPlans;
  "providerModels.deepinfra": readonly string[];
  /** The most of DeepInfra's weekly budget one model may use (everyone but admins), USD; undefined: no share of its own. */
  "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214": number | undefined;
  "modelWeeklyCredit.deepinfra.kimi-k3.1-pro": number | undefined;
  /** The share of people, 0 to 100, served each model by DeepInfra before its own provider (after Open Relay). */
  "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": number;
  "firstChoicePercent.deepinfra.kimi-k3.1-pro": number;
  "providerStatus.relace": ProviderStatus;
  "providerCredit.relace": number;
  "providerWeeklyCredit.relace": number | undefined;
  "providerPersonWeeklyUsd.relace": number | undefined;
  "providerOptIn.relace": boolean;
  "providerPlans.relace": ProviderPlans;
  "providerModels.relace": readonly string[];
  /** The most of Relace's weekly budget one model may use (everyone but admins), USD; undefined: no share of its own. */
  "modelWeeklyCredit.relace.deepseek-v4.1-flash-1214": number | undefined;
  /**
   * The share of people, 0 to 100, served DeepSeek by Relace first (after Open Relay and DeepInfra,
   * before Luminal). Relace is the third first-choice upstream of DeepSeek.
   */
  "firstChoicePercent.relace.deepseek-v4.1-flash-1214": number;
  "percent.force.relace.deepseek-v4.1-flash-1214": boolean | null;
  "providerStatus.inferact": ProviderStatus;
  "providerCredit.inferact": number;
  "providerWeeklyCredit.inferact": number | undefined;
  "providerPersonWeeklyUsd.inferact": number | undefined;
  "providerOptIn.inferact": boolean;
  "providerPlans.inferact": ProviderPlans;
  "providerModels.inferact": readonly string[];
  /** The most of Inferact's weekly budget one model may use (everyone but admins), USD; undefined: no share of its own. */
  "modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214": number | undefined;
  /**
   * The share of people, 0 to 100, served DeepSeek by Inferact first (after Open Relay, DeepInfra and Relace,
   * before Luminal). Inferact is the fourth first-choice upstream of DeepSeek.
   */
  "firstChoicePercent.inferact.deepseek-v4.1-flash-1214": number;
  "percent.force.inferact.deepseek-v4.1-flash-1214": boolean | null;
  "providerStatus.fireworks": ProviderStatus;
  "providerCredit.fireworks": number;
  "providerWeeklyCredit.fireworks": number | undefined;
  "providerPersonWeeklyUsd.fireworks": number | undefined;
  "providerOptIn.fireworks": boolean;
  "providerPlans.fireworks": ProviderPlans;
  "providerModels.fireworks": readonly string[];
  /**
   * The balance under which the owner is told Fireworks is running low (ENG-604), USD: its
   * `providerCredit.fireworks` minus what we have metered spending on it. Checked on the
   * 10-minute cron, posted to #product-eng at most once an hour while it stays under. 0: off.
   */
  "providerLowBalance.fireworks": number;
  /**
   * The GitHub ids this per-person pilot serves (`allowlistedOnly`), and only they. Empty: nobody.
   * Not a public setting and never a fallback: a person not on the list keeps the model's normal
   * upstreams with no error.
   */
  "providerAllowlist.fireworks": readonly number[];
  /**
   * ENG-1152 rollout gate: nonempty retains pilot-only eligibility on every request path; empty
   * explicitly opens eligibility to everyone. Eligible callers follow firstChoicePercent and
   * tierPriority. This does not enforce the existing per-person upstream spend cap.
   */
  "providerAllowlist.autoloops": readonly number[];
  /**
   * ENG-1223: the GitHub ids this per-person pilot serves (`allowlistedOnly`), and only they.
   * Empty: nobody. Not a public setting and never a fallback: a person not on the list keeps the
   * model's normal upstreams with no error.
   */
  "providerAllowlist.openrouter": readonly number[];
  /**
   * ENG-1223: whether `providerAllowlist.openrouter` limits who OpenRouter serves (default true).
   * False: the limit is off and every caller may be routed to OpenRouter by the ordinary rules
   * (its status, credit and weekly budget; the tiered `tierPriority` order for Standard DeepSeek,
   * its last backup for GLM 5.3 Flash and Hy4.1 Flash). The allowlist list itself is left as it
   * is, so turning the limit back on restores it. While the limit is off and tiered speed routing
   * is on, OpenRouter is a ready allowlistedOnly pilot, so tiered routing stays off for Standard
   * DeepSeek and it is served first (the ENG-1198 pilot rule); back to true restores the pilot
   * exactly. Still never a Fast route, a public list or a status target (`hidden`).
   */
  "providerAllowlistOnly.openrouter": boolean;
  "providerStatus.autoloops": ProviderStatus;
  "providerCredit.autoloops": number;
  "providerWeeklyCredit.autoloops": number | undefined;
  "providerPersonWeeklyUsd.autoloops": number | undefined;
  "providerOptIn.autoloops": boolean;
  "providerPlans.autoloops": ProviderPlans;
  "providerModels.autoloops": readonly string[];
  /**
   * ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot).
   * The most of Autoloops' weekly budget one model may use (everyone but admins), USD; undefined: no share of its own.
   */
  "modelWeeklyCredit.autoloops.deepseek-v4.1-flash-1017": number | undefined;
  /**
   * ENG-1152: the share of people, 0 to 100, served DeepSeek by Autoloops first (after Fireworks,
   * Open Relay and DeepInfra, before Luminal; its position is the `firstChoice` order). Sticky
   * like the others. 0 (the default): nobody goes to Autoloops first.
   */
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214": number;
  /**
   * ENG-385: the canary cap's explicit force, per first-choice upstream and model. `true` lets a
   * `firstChoicePercent` above FIRST_CHOICE_CANARY_PERCENT route as written; null (the default)
   * keeps the cap until the upstream has served a real request successfully in the last 24h.
   */
  "percent.force.openrelay.deepseek-v4.1-flash-1214": boolean | null;
  "percent.force.deepinfra.deepseek-v4.1-flash-1214": boolean | null;
  "percent.force.deepinfra.kimi-k3.1-pro": boolean | null;
  /** ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot). */
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1017": number;
  /** ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot). */
  "percent.force.autoloops.deepseek-v4.1-flash-1017": boolean | null;
  /** ENG-1152: ENG-385: force Autoloops' DeepSeek share above the 10% canary cap (true), or clear the force (null). */
  "percent.force.autoloops.deepseek-v4.1-flash-1214": boolean | null;
};

/**
 * The defaults. Open Relay: paused until the owner turns it on, $200 of credit, $25 a week
 * (about 8 weeks), every plan, not opt-in; no per-model share of its week until one is set.
 * GLM 5.3 Flash is free for every plan (models.ts `plans`). Its per-person cap is $0.50 a week
 * across its upstreams (about 15M tokens at the ration mix; about 9M if nothing is a cache
 * read). Past it, or past its upstreams' budgets, DeepSeek serves. Kimi K3.1 Pro's per-person
 * cap is $0.25 a week (about 330K tokens at the ration mix).
 * DeepInfra: paused until the owner turns it on, $1,000 of promo credit, $25 a week, every plan,
 * not opt-in, capped a person a week like Open Relay. The second first-choice upstream for
 * DeepSeek, after Open Relay; nobody is sent to it first until a share is set, and its models
 * are on by default (unlike Open Relay's, which are off until listed).
 * Relace: paused until the owner turns it on, $0 of credit, $0 a week, every plan, not opt-in,
 * capped a person a week like Open Relay. The third first-choice upstream for DeepSeek, after
 * Open Relay and DeepInfra and before Luminal; nobody is sent to it first until a share is set,
 * and its only model is a firstChoice upstream, so `providerModels.relace` is [] by default.
 */
export const REGISTRY_DEFAULTS: RegistrySettingsConfig = {
  "providerStatus.openrouter": "paused",
  "providerCredit.openrouter": 0,
  "providerWeeklyCredit.openrouter": 0,
  "providerPersonWeeklyUsd.openrouter": undefined,
  "providerOptIn.openrouter": false,
  "providerPlans.openrouter": "all",
  // ENG-1223: the three models it is a pilot upstream of (DeepSeek, GLM 5.3 Flash, Hy4.1 Flash).
  "providerModels.openrouter": providerModels("openrouter")
    .filter((model) => model.enabledByDefault !== false)
    .map((model) => model.id),
  "providerAllowlist.openrouter": [],
  // ENG-1223: only the allowlisted ids reach OpenRouter until this is turned off in live config.
  "providerAllowlistOnly.openrouter": true,
  // ENG-781: performance routing off: today's firstChoicePercent routing applies.
  performanceRouting: false,
  // ENG-904: tiered minimum-speed routing off: today's routing applies byte for byte.
  tieredSpeedRouting: false,
  "tierMinTokensPerSecond.internal": 300,
  "tierMinTokensPerSecond.paid": 200,
  "tierMinTokensPerSecond.free": 60,
  "tierTargetTokensPerSecond.paid": 300,
  "tierPriority.internal": ["inferact", "relace"],
  "tierPriority.paid": ["inferact", "relace"],
  "tierPriority.free": ["openrelay", "deepinfra"],
  "tierExcludeFromFirst.free": ["inferact", "relace", "fireworks"],
  tierEvaluationIntervalMs: 5 * 60_000,
  tierSwitchEvaluations: 2,
  // ENG-815 cache-aware routing: the tier first choice only moves when the challenger is 25% faster.
  tierSwitchSpeedMarginPercent: 25,
  tierMeasureWindowMs: 45 * 60_000,
  // ENG-966: TTFT gates on by default with the agreed thresholds (0 = off via runtime config).
  "tierMaxTtftMs.internal": 4000,
  "tierMaxTtftMs.paid": 6000,
  "tierMaxTtftMs.free": 10000,
  tierTtftBaselineRatioPercent: 200,
  ultraTargetTps: 1200,
  ultraFloorTps: 800,
  // ENG-815: adaptive selector shadow off: it computes and logs only, never routes.
  adaptiveSelectorShadow: false,
  alwaysStreamUpstream: false,
  // ENG-815: approximate legacy adapter until the per-attempt swap.
  selectorUsePerAttempt: false,
  selectorRecentWindowMs: 300_000,
  selectorBaselineWindowMs: 1_800_000,
  selectorMinRecentSamples: 3,
  selectorMinBaselineSamples: 3,
  selectorMinSuccessPercent: 80,
  selectorMinReliabilityAttempts: 5,
  selectorMaxSampleAgeMs: 1_800_000,
  selectorEvaluationIntervalMs: 60_000,
  selectorDwellEvaluations: 5,
  "modelPersonWeeklyUsd.glm-5.3-flash": 0.5,
  "modelPersonWeeklyUsd.kimi-k3.1-pro": 0.25,
  "providerStatus.openrelay": "paused",
  "providerCredit.openrelay": 200,
  "providerWeeklyCredit.openrelay": 25,
  "providerPersonWeeklyUsd.openrelay": 0.5,
  "providerOptIn.openrelay": false,
  "providerPlans.openrelay": "all",
  // Not the models it is the first choice for (DeepSeek, Kimi): those only once listed.
  "providerModels.openrelay": providerModels("openrelay")
    .filter((model) => model.enabledByDefault !== false && !isFirstChoice(model, "openrelay"))
    .map((model) => model.id),
  "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214": undefined,
  "modelWeeklyCredit.openrelay.kimi-k3.1-pro": undefined,
  // Nobody is sent to Open Relay first until a share is set.
  "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 0,
  "luminalShortPromptPercent.deepseek-v4.1-flash-1214": 0,
  "providerStatus.deepinfra": "paused",
  "providerCredit.deepinfra": 1000,
  "providerWeeklyCredit.deepinfra": 25,
  "providerPersonWeeklyUsd.deepinfra": 0.5,
  "providerOptIn.deepinfra": false,
  "providerPlans.deepinfra": "all",
  // Both models it is the second first-choice upstream for (DeepSeek, Kimi): on by default.
  "providerModels.deepinfra": providerModels("deepinfra")
    .filter((model) => model.enabledByDefault !== false)
    .map((model) => model.id),
  "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214": undefined,
  "modelWeeklyCredit.deepinfra.kimi-k3.1-pro": undefined,
  // Nobody is sent to DeepInfra first until a share is set.
  "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 0,
  "firstChoicePercent.deepinfra.kimi-k3.1-pro": 0,
  // Relace: registered but off; enabling is a live-config decision. The third first-choice
  // upstream of DeepSeek (after Open Relay and DeepInfra, before Luminal).
  "providerStatus.relace": "paused",
  "providerCredit.relace": 0,
  "providerWeeklyCredit.relace": 0,
  "providerPersonWeeklyUsd.relace": 0.5,
  "providerOptIn.relace": false,
  "providerPlans.relace": "all",
  // Its only model is a firstChoice upstream of DeepSeek, so this is [] by default.
  "providerModels.relace": providerModels("relace")
    .filter((model) => model.enabledByDefault !== false && !isFirstChoice(model, "relace"))
    .map((model) => model.id),
  "modelWeeklyCredit.relace.deepseek-v4.1-flash-1214": undefined,
  // Nobody is sent to Relace first until a share is set.
  "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 0,
  "percent.force.relace.deepseek-v4.1-flash-1214": null,
  // Inferact: registered but off; enabling is a live-config decision. The fourth first-choice
  // upstream of DeepSeek (after Open Relay, DeepInfra and Relace, before Luminal).
  "providerStatus.inferact": "paused",
  "providerCredit.inferact": 0,
  "providerWeeklyCredit.inferact": 0,
  "providerPersonWeeklyUsd.inferact": 0.5,
  "providerOptIn.inferact": false,
  "providerPlans.inferact": "all",
  // Its only model is a firstChoice upstream of DeepSeek, so this is [] by default.
  "providerModels.inferact": providerModels("inferact")
    .filter((model) => model.enabledByDefault !== false && !isFirstChoice(model, "inferact"))
    .map((model) => model.id),
  "modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214": undefined,
  // Nobody is sent to Inferact first until a share is set.
  "firstChoicePercent.inferact.deepseek-v4.1-flash-1214": 0,
  "percent.force.inferact.deepseek-v4.1-flash-1214": null,
  // Fireworks Ultra-fast (ENG-266): a per-person pilot. On by default, but an empty allowlist
  // serves nobody, so a deploy changes nothing until the owner names the people. No weekly budget
  // and no per-person cap: the provider credit is the only stop (billed monthly at cost).
  "providerStatus.fireworks": "on",
  "providerCredit.fireworks": 100000,
  "providerWeeklyCredit.fireworks": undefined,
  "providerPersonWeeklyUsd.fireworks": undefined,
  "providerOptIn.fireworks": false,
  "providerPlans.fireworks": "pro",
  "providerModels.fireworks": providerModels("fireworks").map((model) => model.id),
  // ENG-604: warn the owner at $10 left, so Hy4's failover and the Fast plans are topped up
  // before the balance runs out. The live value is set in /admin/config (the real balance).
  "providerLowBalance.fireworks": 10,
  "providerAllowlist.fireworks": [],
  // Autoloops: registered but off; enabling is a live-config decision.
  "providerStatus.autoloops": "paused",
  "providerCredit.autoloops": 0,
  "providerWeeklyCredit.autoloops": 0,
  "providerPersonWeeklyUsd.autoloops": 0.5,
  "providerOptIn.autoloops": false,
  "providerPlans.autoloops": "all",
  "providerModels.autoloops": providerModels("autoloops")
    .filter((model) => model.enabledByDefault !== false && !isFirstChoice(model, "autoloops"))
    .map((model) => model.id),
  "providerAllowlist.autoloops": [],
  // ENG-1089: these old 1017-named keys are kept only so saved config keeps validating (Autoloops now serves Standard DeepSeek only via the allowlisted internal pilot).
  "modelWeeklyCredit.autoloops.deepseek-v4.1-flash-1017": undefined,
  // ENG-1152: nobody is sent to Autoloops first until a share is set.
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214": 0,
  // ENG-385: no first-choice share above the canary cap is forced until the owner says so.
  "percent.force.openrelay.deepseek-v4.1-flash-1214": null,
  "percent.force.deepinfra.deepseek-v4.1-flash-1214": null,
  "percent.force.deepinfra.kimi-k3.1-pro": null,
  // ENG-1089: kept so saved config keeps validating.
  "firstChoicePercent.autoloops.deepseek-v4.1-flash-1017": 0,
  "percent.force.autoloops.deepseek-v4.1-flash-1017": null,
  // ENG-1152: ENG-385: no first-choice share above the canary cap is forced until the owner says so.
  "percent.force.autoloops.deepseek-v4.1-flash-1214": null,
};

/** The config fields provider settings read. */
export type ProviderConfig = Pick<FreeConfig, "openaiCreditUsd" | "openaiWeeklyCreditUsd" | "luminalCreditUsd" | "luminalWeeklyCreditUsd"> & RegistrySettingsConfig;

export function providerSettings(config: ProviderConfig, id: ProviderId): ProviderSettings {
  const all = (provider: ProviderId) => providerModels(provider).map((model) => model.id);
  if (id === "openai") return { status: "on", creditUsd: config.openaiCreditUsd, weeklyCreditUsd: config.openaiWeeklyCreditUsd, optIn: false, personWeeklyUsd: undefined, plans: "all", models: all("openai") };
  if (id === "luminal") return { status: "on", creditUsd: config.luminalCreditUsd, weeklyCreditUsd: config.luminalWeeklyCreditUsd, optIn: false, personWeeklyUsd: undefined, plans: "all", models: all("luminal") };
  return {
    status: config[`providerStatus.${id}`],
    creditUsd: config[`providerCredit.${id}`],
    weeklyCreditUsd: config[`providerWeeklyCredit.${id}`],
    optIn: config[`providerOptIn.${id}`],
    personWeeklyUsd: config[`providerPersonWeeklyUsd.${id}`],
    plans: config[`providerPlans.${id}`],
    models: config[`providerModels.${id}`],
  };
}

/** Whether a provider has its API key. */
export function providerKey(config: ProviderKeys, id: ProviderId): string | undefined {
  switch (id) {
    case "openai":
      return config.openaiApiKey;
    case "luminal":
      return config.luminalApiKey;
    case "openrelay":
      return config.openrelayApiKey;
    case "deepinfra":
      return config.deepinfraApiKey;
    case "relace":
      return config.relaceApiKey;
    case "inferact":
      return config.inferactApiKey;
    case "fireworks":
      return config.fireworksApiKey;
    case "autoloops":
      return config.autoloopsApiKey;
    case "openrouter":
      return config.openRouterApiKey;
  }
}

/** The config fields that hold the providers' keys. */
export type ProviderKeys = Pick<FreeConfig, "openaiApiKey" | "luminalApiKey" | "openrelayApiKey" | "deepinfraApiKey" | "relaceApiKey" | "inferactApiKey" | "fireworksApiKey" | "autoloopsApiKey" | "openRouterApiKey">;

/** Credit numbers for every provider: used since the start (everyone, probes included), and this week by everyone but admins. */
export interface ProviderSpend {
  usedUsd: Partial<Record<ProviderId, number>>;
  weekUsd: Partial<Record<ProviderId, number>>;
  /** This week's spend by everyone but admins per model and upstream, keyed `modelSpendKey`. */
  modelWeekUsd?: Partial<Record<string, number>>;
}

/** The key of one model's spend on one upstream in `ProviderSpend.modelWeekUsd`: "deepinfra:z-ai/glm-5.3-flash". */
export function modelSpendKey(provider: string, modelId: string): string {
  return `${provider}:${modelId}`;
}

/** The most of `provider`'s weekly credit `model` may use (`modelWeeklyCredit.<provider>.<key>`), or undefined. */
export function modelWeeklyCap(config: Partial<RegistrySettingsConfig>, model: FreeModel, provider: ProviderId): number | undefined {
  const value = (config as Record<string, unknown>)[`modelWeeklyCredit.${provider}.${modelKey(model)}`];
  return typeof value === "number" ? value : undefined;
}

/**
 * Who may use a model: its own `plans` (GLM 5.3 Flash: "all"), else its provider's
 * `providerPlans.<id>` (Fireworks: "pro"). The Pro-only rule is per model, never per provider.
 */
export function modelPlans(config: ProviderConfig, model: FreeModel): ProviderPlans {
  if (model.plans) return model.plans;
  return isRegistryProvider(model.provider) ? providerSettings(config, model.provider).plans : "all";
}

/**
 * A person's weekly cap on a model, USD, or undefined for none: a model with `ownCaps` its own
 * (`modelPersonWeeklyUsd.<key>`, every plan, across its upstreams), else its provider's while
 * that caps it (personCapped).
 */
export function personCapUsd(config: ProviderConfig, model: FreeModel): number | undefined {
  if (model.ownCaps) {
    const value = (config as Record<string, unknown>)[`modelPersonWeeklyUsd.${modelKey(model)}`];
    return typeof value === "number" ? value : undefined;
  }
  if (!isRegistryProvider(model.provider)) return undefined;
  const settings = providerSettings(config, model.provider);
  return personCapped(model.provider, settings) ? settings.personWeeklyUsd : undefined;
}

/**
 * Where a person's weekly spend on a model is counted (Directory `personProviderWeek` keys): a
 * model with `ownCaps` under "model:<id>", across its upstreams; any other under its provider.
 */
export function personSpendKey(model: FreeModel): string {
  return model.ownCaps ? `model:${model.id}` : model.provider;
}

/**
 * Why a registry provider's model can't be served right now, or undefined when it can. In order:
 * no key, the provider or the model paused, the credit used up, the weekly budget used, a free
 * account asking for a Pro-only provider (`plan` "free"), the person's weekly cap reached
 * (`personWeekUsd`; admins pass undefined for both). The cap is the opt-in cap, and with `plans`
 * "pro" Pro's weekly ration.
 */
export type ProviderBlock = "no_key" | "paused" | "out_of_credit" | "weekly_budget" | "pro_only" | "person_cap";

export function registryBlock(
  config: ProviderConfig & ProviderKeys,
  model: FreeModel,
  spend: ProviderSpend,
  personWeekUsd?: number,
  plan?: "free" | "pro",
  personId?: number,
): ProviderBlock | undefined {
  return registryRoute(config, model, spend, personWeekUsd, plan, personId).block;
}

/**
 * Why one upstream of a model can't serve it now, or undefined: no key, the provider or the model
 * paused there, its credit used up, its weekly budget used, or the model's own weekly share of it
 * (`modelWeeklyCredit.<provider>.<key>`) used. Nothing about the person. OpenAI and Luminal are
 * providers too, so this also says why the default upstream is "none".
 */
export function upstreamBlock(config: ProviderConfig & ProviderKeys, model: FreeModel, provider: ProviderId, spend: ProviderSpend): ProviderBlock | undefined {
  const settings = providerSettings(config, provider);
  if (providerKey(config, provider) === undefined) return "no_key";
  if (settings.status !== "on" || !settings.models.includes(model.id)) return "paused";
  if ((spend.usedUsd[provider] ?? 0) >= settings.creditUsd) return "out_of_credit";
  if (settings.weeklyCreditUsd !== undefined && (spend.weekUsd[provider] ?? 0) >= settings.weeklyCreditUsd) return "weekly_budget";
  const share = modelWeeklyCap(config, model, provider);
  if (share !== undefined && (spend.modelWeekUsd?.[modelSpendKey(provider, model.id)] ?? 0) >= share) return "weekly_budget";
  return undefined;
}

/**
 * ENG-751: whether the gated Fireworks ultra-fast route can serve the Ultra Fast entry now: the
 * provider is keyed and on, its credit and weekly budget have room. Unlike `upstreamBlock` it
 * does not require the new model id in `providerModels.fireworks`, since a live override of that
 * list predates the Ultra Fast entry.
 */
export function ultrafastBlock(config: ProviderConfig & ProviderKeys, model: FreeModel, spend: ProviderSpend): ProviderBlock | undefined {
  const settings = providerSettings(config, "fireworks");
  if (providerKey(config, "fireworks") === undefined) return "no_key";
  if (settings.status !== "on") return "paused";
  if ((spend.usedUsd.fireworks ?? 0) >= settings.creditUsd) return "out_of_credit";
  if (settings.weeklyCreditUsd !== undefined && (spend.weekUsd.fireworks ?? 0) >= settings.weeklyCreditUsd) return "weekly_budget";
  const share = modelWeeklyCap(config, model, "fireworks");
  if (share !== undefined && (spend.modelWeekUsd?.[modelSpendKey("fireworks", model.id)] ?? 0) >= share) return "weekly_budget";
  return undefined;
}

/** What `registryRoute` says about a model. */
export interface RegistryRoute {
  /** The upstreams that can serve it now, in the order to try them. */
  upstreams: RegistryProviderId[];
  /** Why it can't serve this caller, or undefined. */
  block?: ProviderBlock;
  /** The upstream the block is about (the model's own provider for a block about the person). */
  blockProvider?: RegistryProviderId;
}

/**
 * Which of a registry model's upstreams can serve it now, and why it can't when none can (or
 * the person can't use it). In order: every upstream's own block (upstreamBlock), then a free
 * account asking for a Pro-only model (`plan` "free"; modelPlans), then the person's weekly cap
 * (`personWeekUsd`, the spend personSpendKey counts; admins pass undefined for both). An
 * `allowlistedOnly` pilot upstream (OpenRouter, ENG-1223) is left out unless `personId` is on its
 * allowlist. When no upstream can serve, the block is the first upstream's that a fallback may
 * follow (FALLBACK_BLOCKS: its credit or budget), else the first one with a key, else "no_key".
 */
export function registryRoute(config: ProviderConfig & ProviderKeys, model: FreeModel, spend: ProviderSpend, personWeekUsd?: number, plan?: "free" | "pro", personId?: number): RegistryRoute {
  if (!isRegistryProvider(model.provider)) return { upstreams: [] };
  const blocks = upstreamsOf(model)
    .filter((upstream): upstream is typeof upstream & { provider: RegistryProviderId } => isRegistryProvider(upstream.provider))
    // ENG-1223: the allowlisted OpenRouter pilot is left out for every caller not on its allowlist,
    // so it is never a default, first choice or backup for them (ENG-1223: unless
    // `providerAllowlistOnly.openrouter` is false, when every caller gets it as the last
    // backup). Fireworks' Hy4.1 Flash backup stays ungated (ENG-604): its allowlist only gates its
    // first-choice routes.
    .filter((upstream) => upstream.provider !== "openrouter" || providerAllows(config, "openrouter", personId))
    .map((upstream) => ({ provider: upstream.provider, block: upstreamBlock(config, model, upstream.provider, spend) }));
  const upstreams = blocks.filter((entry) => entry.block === undefined).map((entry) => entry.provider);
  if (upstreams.length === 0) {
    // The block named is the model's own provider's before a first-choice upstream's.
    const own = [...blocks.filter((entry) => entry.provider === model.provider), ...blocks.filter((entry) => entry.provider !== model.provider)];
    const chosen = own.find((entry) => FALLBACK_BLOCKS.includes(entry.block!)) ?? own.find((entry) => entry.block !== "no_key") ?? own[0]!;
    return { upstreams, block: chosen.block!, blockProvider: chosen.provider };
  }
  if (plan === "free" && modelPlans(config, model) === "pro") return { upstreams, block: "pro_only", blockProvider: model.provider };
  const cap = personCapUsd(config, model);
  if (personWeekUsd !== undefined && cap !== undefined && personWeekUsd >= cap) return { upstreams, block: "person_cap", blockProvider: upstreams[0]! };
  return { upstreams };
}

/**
 * The account numbers (personId) in a provider's eligibility gate. Fireworks' allowlistedOnly
 * pilot serves nobody on an empty list (except Fast plans); Autoloops' rollout gate opens to
 * everyone on an empty list. OpenRouter retains its pilot list even when its runtime flag
 * opens last-resort access to unlisted callers. Other providers have no allowlist gate.
 */
export function providerAllowlist(config: Partial<RegistrySettingsConfig>, id: ProviderId): readonly number[] {
  if (id !== "autoloops" && providerSpec(id).allowlistedOnly !== true) return [];
  const value = (config as Record<string, unknown>)[`providerAllowlist.${id}`];
  return Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0) : [];
}

/**
 * ENG-1223: whether `providerAllowlist.<id>` currently limits who an `allowlistedOnly` provider
 * serves: `providerAllowlistOnly.<id>` when the provider has that setting (OpenRouter, default
 * true), else always true for every other gated provider (Fireworks). False: the allowlist still
 * names the pilot callers (providerAllowlist); everyone else may use it only as a last resort.
 */
function allowlistGates(config: Partial<RegistrySettingsConfig>, id: ProviderId): boolean {
  if (providerSpec(id).allowlistedOnly !== true) return false;
  if (id !== "openrouter") return true;
  return config["providerAllowlistOnly.openrouter"] !== false;
}

/**
 * Whether `provider` may serve this caller at all, before shares, ranking, backups or affinity.
 * Autoloops: a nonempty list admits only its pilot ids (not unknown callers or other Fast plans);
 * empty explicitly opens everyone. Fireworks keeps its closed-empty pilot and Fast-plan access.
 * OpenRouter: its list admits pilot callers; when providerAllowlistOnly.openrouter is false,
 * unlisted callers may use the last resort. Fast exclusion is enforced by the routing helpers.
 */
export function providerAllows(config: Partial<RegistrySettingsConfig>, id: ProviderId, personId: number | undefined, fast = false): boolean {
  if (id === "autoloops") {
    const allowlist = providerAllowlist(config, id);
    return allowlist.length === 0 || (typeof personId === "number" && allowlist.includes(personId));
  }
  if (providerSpec(id).allowlistedOnly !== true) return true;
  if (!allowlistGates(config, id)) return true;
  if (fast && providerSpec(id).fastTier === true) return true;
  return typeof personId === "number" && providerAllowlist(config, id).includes(personId);
}

/**
 * ENG-880: one caller class whose usable routes must not be lost to a pause. The last-upstream
 * guard checks every class, so a provider only Fast plans or an allowlist can reach is never
 * counted as a Standard caller's fallback.
 */
export interface RouteCaller {
  /** A representative account id (only the allowlist checks read it): non-allowlisted for the standard classes. */
  personId: number;
  /** Fast plan capacity, the `fast` flag routeServing takes. */
  fast: boolean;
  /** "free" for a caller without a paid plan or dl Pro (a Pro-only model is refused); undefined for a paid/admin caller. */
  plan?: "free";
}

/** The caller classes the last-upstream guard protects: Free, Standard paid and Fast (non-allowlisted), plus an allowlisted Standard caller when any allowlist is set. */
export function routeCallers(config: Partial<RegistrySettingsConfig>): RouteCaller[] {
  const allowlisted = PROVIDERS.flatMap((spec) => providerAllowlist(config, spec.id));
  const allowlist = new Set(allowlisted);
  let personId = 1;
  while (allowlist.has(personId)) personId += 1;
  const callers: RouteCaller[] = [
    { personId, fast: false, plan: "free" },
    { personId, fast: false },
    { personId, fast: true },
  ];
  if (allowlisted.length > 0) callers.push({ personId: allowlisted[0]!, fast: false });
  return callers;
}

/**
 * ENG-880: whether `provider` is a usable upstream of `model` for a caller of this class right
 * now, by the same rules the request path uses: `upstreamBlock` (key, pause, model listed, credit
 * and weekly budgets), `providerAllows` for a first-choice pilot and the Ultra Fast entry,
 * pro-only models for a free caller. Person-level caps, cooldowns and measured routing order are
 * not part of this check.
 */
export function routeUsable(config: ProviderConfig & ProviderKeys, model: FreeModel, provider: string, spend: ProviderSpend, caller: RouteCaller): boolean {
  if (!upstreamsOf(model).some((entry) => entry.provider === provider)) return false;
  if (model.ultraFastOnly === true) {
    return provider === "fireworks" && providerAllows(config, provider, caller.personId, caller.fast) && ultrafastBlock(config, model, spend) === undefined;
  }
  if (isRegistryProvider(model.provider)) {
    // registryRoute: own provider and backups through upstreamBlock; a pro-only model refuses a free caller.
    // ENG-1223: the allowlisted OpenRouter pilot serves its allowlist only (Fireworks' Hy4 backup stays ungated, ENG-604).
    // ENG-1223: and never a Fast caller: routeServing never sends Fast traffic to OpenRouter
    // (registry backups and tiered routing are Standard only), whatever the allowlist limit says.
    if (caller.plan === "free" && modelPlans(config, model) === "pro") return false;
    if (provider === "openrouter" && (caller.fast || !providerAllows(config, provider, caller.personId))) return false;
    return isProviderId(provider) && upstreamBlock(config, model, provider, spend) === undefined;
  }
  if (provider === "openai") return config.openaiApiKey !== undefined && (spend.usedUsd.openai ?? 0) < config.openaiCreditUsd;
  if (provider === "luminal") return config.luminalApiKey !== undefined && (spend.usedUsd.luminal ?? 0) < config.luminalCreditUsd;
  if (!isProviderId(provider)) return false;
  // A firstChoice upstream (or an allowlistedOnly pilot backup, ENG-1223): a gated pilot serves
  // only its allowlist or a Fast plan. ENG-1223: OpenRouter is a Standard-route upstream only
  // (firstChoiceUpstreams and routeServing keep Fast routes off it), so a Fast caller never
  // counts it, limit on or off and whether or not tiered routing ranks it.
  if (provider === "openrouter" && caller.fast) return false;
  return providerAllows(config, provider, caller.personId, caller.fast) && upstreamBlock(config, model, provider, spend) === undefined;
}

/**
 * The `firstChoice` upstreams (models.ts) of a model whose own provider isn't a registry one
 * (DeepSeek on Luminal) that can serve this caller now, in order; [] when none can or it has
 * none. Eligibility is filtered here BEFORE tier/performance ranking, emergency backups and
 * affinity: Autoloops' nonempty-list rollout gate and Fireworks' pilot/Fast gate cannot be bypassed
 * by any of those paths. A registry model's own upstreams are in registryRoute.
 */
export function firstChoiceUpstreams(config: ProviderConfig & ProviderKeys, model: FreeModel, spend: ProviderSpend, personId?: number, fast = false): RegistryProviderId[] {
  return (model.firstChoice ?? [])
    .map((upstream) => upstream.provider)
    // ENG-1223: only actual allowlisted Standard callers get pilot selection. Opening the
    // fallback globally must not disable tiered/performance routing or enter the split;
    // routeServing appends OpenRouter after every ordinary DeepSeek upstream instead.
    .filter((provider) => provider !== "openrouter" || (!fast && personId !== undefined && providerAllowlist(config, "openrouter").includes(personId)))
    .filter((provider): provider is RegistryProviderId => isRegistryProvider(provider) && providerAllows(config, provider, personId, fast) && upstreamBlock(config, model, provider, spend) === undefined);
}

/** A `firstChoicePercent` value: a whole percent, 0 to 100. */
export function isFirstChoicePercent(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100;
}

/** The share of people, 0 to 100, `provider` serves `model` first for (`firstChoicePercent.<provider>.<key>`); 0 when unset. */
export function firstChoicePercent(config: Partial<RegistrySettingsConfig>, model: FreeModel, provider: ProviderId): number {
  const value = (config as Record<string, unknown>)[`firstChoicePercent.${provider}.${modelKey(model)}`];
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/** A new first-choice upstream is canaried: a share above this counts as this (ENG-385). */
export const FIRST_CHOICE_CANARY_PERCENT = 10;

/**
 * `firstChoicePercent(...)` as routing uses it (ENG-385). There is no ceiling: a forced share, or
 * one whose upstream has served a real request successfully in the last 24h (`recentlyOk`),
 * routes as written at any value 0-100. Otherwise a share above FIRST_CHOICE_CANARY_PERCENT counts
 * as the canary; a share of the canary or under counts as written. The Fast plans' upstream
 * (Fireworks) is never capped: its allowlist gates it and a standard account never reaches it.
 */
export function firstChoicePercentCapped(
  config: Partial<RegistrySettingsConfig>,
  model: FreeModel,
  provider: ProviderId,
  recentlyOk?: ProviderId | readonly ProviderId[],
): number {
  const raw = firstChoicePercent(config, model, provider);
  const forced = (config as Record<string, unknown>)['percent.force.' + provider + '.' + modelKey(model)] === true;
  const served = Array.isArray(recentlyOk) ? recentlyOk.indexOf(provider) !== -1 : recentlyOk === provider;
  if (forced || served) return raw;
  return raw > FIRST_CHOICE_CANARY_PERCENT ? FIRST_CHOICE_CANARY_PERCENT : raw;
}

/**
 * The share a person gets, in the split: `firstChoiceFor` on the canary-capped share (ENG-385).
 * A gated pilot (Fireworks) keeps `firstChoiceFor`'s allowlist rule, whatever the share says.
 */
export function firstChoiceServing(
  config: Partial<RegistrySettingsConfig>,
  model: FreeModel,
  provider: ProviderId,
  personId: string | number | undefined,
  fast: boolean,
  recentlyOk?: ProviderId | readonly ProviderId[],
): boolean {
  if (!providerAllows(config, provider, typeof personId === "number" ? personId : undefined, fast)) return false;
  if (providerSpec(provider).allowlistedOnly === true) return firstChoiceFor(config, model, provider, personId, fast);
  const percent = firstChoicePercentCapped(config, model, provider, recentlyOk);
  if (percent >= 100) return true;
  if (percent <= 0 || personId === undefined) return false;
  return splitBucket(personId, provider, model.id) < percent;
}

/**
 * A person's fixed place, 0 to 99, in the split of `model` on `provider` (FNV-1a of the three). The
 * same person always gets the same place, so they stay on one upstream (and its prompt cache), and
 * raising the share only adds people: everyone already on it stays.
 */
export function splitBucket(personId: string | number, provider: string, modelId: string): number {
  const text = `${provider}:${modelId}:${personId}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

/** ENG-709: the estimated real prompt-token cutoff for the short-prompt Luminal share; the cut is exclusive (under it). */
export const LUMINAL_SHORT_PROMPT_TOKENS = 50_000;

/** ENG-709: the share of people, 0 to 100, whose short DeepSeek prompts go to Luminal first; 0 when unset. */
export function luminalShortPromptPercent(config: Partial<RegistrySettingsConfig>, model: FreeModel): number {
  const value = (config as Record<string, unknown>)[`luminalShortPromptPercent.${modelKey(model)}`];
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/**
 * ENG-709: whether Luminal is tried first for this request: the person's sticky place in the
 * Luminal split (`splitBucket`) is under `luminalShortPromptPercent`, and the estimated real
 * prompt tokens are under `LUMINAL_SHORT_PROMPT_TOKENS`. A caller without an id or a prompt size
 * is outside the split. Not canary-capped: Luminal is DeepSeek's own provider.
 */
export function luminalShortPromptFor(config: Partial<RegistrySettingsConfig>, model: FreeModel, personId: string | number | undefined, promptTokens: number | undefined): boolean {
  const percent = luminalShortPromptPercent(config, model);
  if (percent <= 0 || personId === undefined || promptTokens === undefined || !(promptTokens < LUMINAL_SHORT_PROMPT_TOKENS)) return false;
  if (percent >= 100) return true;
  return splitBucket(personId, "luminal", model.id) < percent;
}

/**
 * Whether `provider`, a `firstChoice` upstream of `model` (DeepSeek: Open Relay), is tried first
 * for this person: their place in the split is under `firstChoicePercent` (100: everyone; 0:
 * nobody), after providerAllows checks eligibility. A caller without an id (availability checks)
 * is outside the split unless it is 100 AND the provider permits unknown callers.
 * A gated upstream (Fireworks) is first for exactly the people on its allowlist or on a Fast
 * plan (`fast`), whatever the percent says — and for nobody else, whatever their bucket.
 */
export function firstChoiceFor(config: Partial<RegistrySettingsConfig>, model: FreeModel, provider: ProviderId, personId: string | number | undefined, fast = false): boolean {
  if (!providerAllows(config, provider, typeof personId === "number" ? personId : undefined, fast)) return false;
  if (providerSpec(provider).allowlistedOnly === true) {
    return (typeof personId === "number" || fast) && providerAllows(config, provider, typeof personId === "number" ? personId : undefined, fast);
  }
  const percent = firstChoicePercent(config, model, provider);
  if (percent >= 100) return true;
  if (percent <= 0 || personId === undefined) return false;
  return splitBucket(personId, provider, model.id) < percent;
}

/**
 * Whether a person's weekly spend on the provider is capped: always for a provider that caps
 * everyone (Open Relay), else while it is opt-in or Pro-only (Pro's ration).
 */
export function personCapped(id: RegistryProviderId, settings: ProviderSettings): boolean {
  return (providerSpec(id).capsEveryone === true || settings.optIn || settings.plans === "pro") && settings.personWeeklyUsd !== undefined;
}

/**
 * The blocks after which a model with a `fallback` (GLM 5.3 Flash) is served by that fallback
 * instead of refused: its upstreams' credit or weekly budgets, or the person's cap. Never a
 * pause or a missing key (the model isn't offered then), nor a Pro-only refusal.
 */
export const FALLBACK_BLOCKS: readonly ProviderBlock[] = ["out_of_credit", "weekly_budget", "person_cap"];

/** Whether a model is for dl Pro only: its own `plans`, else its provider's `providerPlans.<id>` (modelPlans). */
export function proOnly(config: ProviderConfig, model: FreeModel): boolean {
  return isRegistryProvider(model.provider) && modelPlans(config, model) === "pro";
}

/**
 * The token mix a ration in dollars is shown in: a coding agent's typical turn, mostly cache
 * reads. An estimate for "about N tokens", never what is charged (that is the dollars).
 */
export const RATION_MIX = { cached: 0.6, input: 0.32, output: 0.08 } as const;

/**
 * About how many tokens `usd` buys of `model` at its credit prices and RATION_MIX, to two
 * significant digits. Credit prices when the model has them (Kimi's own-capped ration stays
 * ~330K), otherwise its prices (GLM 5.3 Flash has no model-level creditPrices so unchanged).
 */
export function approxTokens(model: FreeModel, usd: number): number {
  const prices = model.billedPrices ?? model.creditPrices ?? model.prices;
  const perMillion = RATION_MIX.cached * prices.cached + RATION_MIX.input * prices.input + RATION_MIX.output * prices.output;
  if (!(usd > 0) || !(perMillion > 0)) return 0;
  const tokens = (usd / perMillion) * 1_000_000;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(tokens)) - 1);
  return Math.round(tokens / step) * step;
}

/** A person's weekly ration of a Pro-only model: its dollars, what is used, and about how many tokens. */
export interface Ration {
  usdPerWeek: number;
  usedUsd: number;
  remainingUsd: number;
  approxTokensPerWeek: number;
  approxTokensLeft: number;
}

/** The ration of `model` for someone who spent `usedUsd` of the provider this week; undefined with no per-person cap. */
export function rationOf(config: ProviderConfig, model: FreeModel, usedUsd: number): Ration | undefined {
  if (!isRegistryProvider(model.provider)) return undefined;
  const cap = personCapUsd(config, model);
  if (cap === undefined) return undefined;
  const used = Math.min(cap, Math.max(0, usedUsd));
  const remaining = Math.max(0, cap - used);
  return { usdPerWeek: cap, usedUsd: round6(used), remainingUsd: round6(remaining), approxTokensPerWeek: approxTokens(model, cap), approxTokensLeft: approxTokens(model, remaining) };
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * The models the service offers at all: every model of OpenAI and Luminal, and a registry
 * model once one of its upstreams has a key and the model is on there. Before then a registry
 * model is invisible: not in /v1/status, /v1/me or /v1/models, as if it weren't defined.
 */
export function offeredModels(config: ProviderConfig & ProviderKeys, options: { ultrafast?: boolean } = {}): FreeModel[] {
  // ENG-751: the Ultra Fast entry is offered only to an account with Fast-plan capacity (the
  // caller says so with `ultrafast`); every public or plan-agnostic list leaves it out.
  return FREE_MODELS.filter((model) => (model.ultraFastOnly !== true || options.ultrafast === true) && (!isRegistryProvider(model.provider) || listedUpstream(config, model) !== undefined));
}

/**
 * The upstreams a registry model is configured on (a key, and on in `providerModels.<id>`), in
 * order, whatever their credit: the first is where /v1/providers lists it, the rest its other
 * providers. A `hidden` provider (a per-person pilot) is never listed or named here.
 */
export function configuredUpstreams(config: ProviderConfig & ProviderKeys, model: FreeModel): RegistryProviderId[] {
  return upstreamsOf(model)
    .map((upstream) => upstream.provider)
    .filter((provider): provider is RegistryProviderId => isRegistryProvider(provider) && providerSpec(provider).hidden !== true && providerKey(config, provider) !== undefined && providerSettings(config, provider).models.includes(model.id));
}

/**
 * The upstream a registry model is listed under, or undefined when none is configured: the first
 * configured upstream in routing order.
 */
export function listedUpstream(config: ProviderConfig & ProviderKeys, model: FreeModel): RegistryProviderId | undefined {
  return configuredUpstreams(config, model)[0];
}

/**
 * The providers public GET /v1/providers should name for `model`, in order: the listing upstream
 * first, then the rest, derived from the routing inputs only. The endpoint sorts them by provider
 * id in each model's flat `providers` list (no order promise). A hidden provider (Fireworks) is
 * never named.
 * `ownUnready` says the model's own legacy provider (Luminal or OpenAI) is out of credit: it is
 * left out while a first-choice upstream can serve, and still listed when nothing else can.
 * ENG-783: with performanceRouting or tieredSpeedRouting on, the order is neutral (configured
 * order of the ready upstreams, own provider last), never the firstChoicePercent split.
 */
export function publicUpstreams(config: ProviderConfig & ProviderKeys, model: FreeModel, spend: ProviderSpend, ownUnready = false): ProviderId[] {
  const named = (provider: ProviderId): boolean =>
    providerSpec(provider).hidden !== true &&
    providerKey(config, provider) !== undefined &&
    (isRegistryProvider(provider) ? providerSettings(config, provider).models.includes(model.id) : provider === model.provider);
  if (isRegistryProvider(model.provider)) {
    const ordered = upstreamsOf(model)
      .map((upstream) => upstream.provider)
      .filter((provider): provider is ProviderId => isProviderId(provider) && named(provider));
    const ready = ordered.filter((provider) => upstreamBlock(config, model, provider, spend) === undefined);
    return ready.length > 0 ? ready : ordered;
  }
  const own = isProviderId(model.provider) && named(model.provider) ? model.provider : undefined;
  if (!model.firstChoice || model.firstChoice.length === 0) return own ? [own] : [];
  const firsts = model.firstChoice
    .map((upstream) => upstream.provider)
    .filter((provider): provider is RegistryProviderId => isRegistryProvider(provider) && named(provider) && upstreamBlock(config, model, provider, spend) === undefined);
  // ENG-783: under performanceRouting / tieredSpeedRouting the first choice is picked live from
  // measured performance (per caller tier for tiered), not from the firstChoicePercent split, so
  // the public order stays neutral (ENG-777: no provider order is promised): every ready
  // first-choice upstream in its configured order, then the model's own provider, never reordered
  // by firstChoicePercent. With both flags off, the order is unchanged.
  if (config.performanceRouting === true || config.tieredSpeedRouting === true) {
    if (firsts.length > 0) return [...firsts, ...(own && !ownUnready ? [own] : [])];
    return own ? [own] : [];
  }
  const chosen = firsts.filter((provider) => firstChoicePercent(config, model, provider) > 0);
  if (chosen.length > 0) return [...chosen, ...firsts.filter((provider) => !chosen.includes(provider)), ...(own && !ownUnready ? [own] : [])];
  if (firsts.length > 0 && ownUnready) return firsts;
  const listed = [...(own && !ownUnready ? [own] : []), ...firsts];
  if (listed.length > 0) return listed;
  return own ? [own] : [];
}

/**
 * What /v1/providers, /v1/models and /v1/me say about a model's access. `free`: the models the
 * Free plan serves (DeepSeek V4.1 Flash); `trusted`: GPT-6; `pro`: dl Pro only; `opt-in`: a
 * credit-limited provider; `plan`: a paid-plan model (GLM 5.3 Flash, Hy4.1 Flash: on the paid
 * plans with their own weekly caps, never on Free, which is DeepSeek only).
 */
export type Access = "free" | "trusted" | "opt-in" | "pro" | "plan";

export function accessOf(config: ProviderConfig, model: FreeModel): Access {
  if (model.family === "gpt6") return "trusted";
  if (!isRegistryProvider(model.provider)) return "free";
  // A model's own plans (GLM 5.3 Flash "all", Kimi K3.1 "pro") override its provider's plans
  // and opt-in.
  if (model.plans) return model.plans === "pro" ? "pro" : "plan";
  const settings = providerSettings(config, model.provider);
  return settings.plans === "pro" ? "pro" : settings.optIn ? "opt-in" : "plan";
}

/** What the Pro-only lines need: the ration's size, the Upgrade link (null while Pro isn't offered) and when the week resets. */
export interface ProLimitContext {
  approxTokensPerWeek?: number;
  upgradeUrl?: string | null;
  /** The week's end, ISO. */
  resetsAt?: string | null;
  /** A paying plan's request (dl.new plans, a trial): the lines say nothing about free tokens. */
  paid?: boolean;
}

/** "Monday 30 Nov, 00:00 UTC": when a week ending at `iso` resets. */
export function resetDay(iso: string): string {
  const date = new Date(iso);
  const weekday = date.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `${weekday} ${day}, 00:00 UTC`;
}

/** "about 140K tokens a week" (the ration's size), or "" without one. */
function rationPhrase(tokens: number | undefined): string {
  return tokens && tokens > 0 ? `about ${formatRationTokens(tokens)} tokens a week` : "";
}

/** 140000 → "140K", 1200000 → "1.2M". */
export function formatRationTokens(n: number): string {
  const trim = (v: number) => v.toFixed(1).replace(/\.0$/, "");
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trim(n / 1_000)}K`;
  return String(Math.round(n));
}

/**
 * The 402 a blocked registry model gets: the same shape as `gpt_limit`, with DeepSeek as the
 * alternative. `plans` "pro" changes two lines: a free account's (`pro_only`) names the Pro perk
 * and its Upgrade link, and Pro's used-up ration (`person_cap`) says when it resets. Provider
 * names and credit wording are never shown (ENG-822).
 */
export function providerLimitMessage(model: FreeModel, block: ProviderBlock, providerName: string, plans: ProviderPlans = "all", pro: ProLimitContext = {}): string {
  const use = `Use ${DEEPSEEK_MODEL} instead: /model.`;
  // Plain "DeepSeek": the alternative's id is in the error's `alternative`.
  const deepseek = "DeepSeek";
  switch (block) {
    case "no_key":
    case "paused":
      return `${model.name} is unavailable right now. ${use}`;
    case "out_of_credit":
      return `${model.name} is unavailable right now. ${use}`;
    case "weekly_budget": {
      const resets = pro.resetsAt ? ` It resets on ${resetDay(pro.resetsAt)}.` : "";
      return `${model.name} is unavailable right now.${resets} ${use}`;
    }
    case "pro_only": {
      const ration = rationPhrase(pro.approxTokensPerWeek);
      if (!pro.upgradeUrl) return `${model.name} is for dl Pro subscribers only. ${use}`;
      return ration ? `${model.name} is a dl Pro perk: ${ration}, then ${deepseek}. Upgrade: ${pro.upgradeUrl}` : `${model.name} is a dl Pro perk. Upgrade: ${pro.upgradeUrl}`;
    }
    case "person_cap": {
      if (plans !== "pro") {
        const ration = rationPhrase(pro.approxTokensPerWeek);
        const resets = pro.resetsAt ? ` It resets on ${resetDay(pro.resetsAt)}.` : "";
        return `You've used this week's free ${model.name}${ration ? ` (${ration})` : ""}.${resets} ${use}`;
      }
      const ration = rationPhrase(pro.approxTokensPerWeek);
      const resets = pro.resetsAt ? ` It resets on ${resetDay(pro.resetsAt)}` : " It resets next week";
      return `You've used this week's ${model.name} with dl Pro${ration ? ` (${ration})` : ""}.${resets}; ${deepseek} keeps working: /model.`;
    }
  }
}

/**
 * The one line a request served by a model's fallback carries (header `x-dl-notice`), when the
 * requested model's provider was at a limit (FALLBACK_BLOCKS): which model served instead, and
 * when the requested one is back. Provider names and credit wording are never shown (ENG-822).
 * `resetsAt` (ISO) is the week's end, for the weekly blocks; out of credit has no reset day.
 */
export function providerFallbackNotice(model: FreeModel, block: ProviderBlock, providerName: string, fallbackName: string, input: { resetsAt?: string | null; approxTokensPerWeek?: number; paid?: boolean } = {}): string {
  const until = input.resetsAt ? ` until it resets on ${resetDay(input.resetsAt)}` : " for now";
  const back = input.resetsAt ? `until it resets on ${resetDay(input.resetsAt)}` : "until it's back";
  if (block === "person_cap") {
    const ration = rationPhrase(input.approxTokensPerWeek);
    return `You've used this week's free ${model.name}${ration ? ` (${ration})` : ""}; ${fallbackName} serves${until}.`;
  }
  if (block === "weekly_budget") return `${model.name} is unavailable right now; ${fallbackName} serves ${back}.`;
  return `${model.name} is unavailable right now; ${fallbackName} serves until it's back.`;
}

/** Model ids a registry provider serves (any of them, as its own, a backup or a first choice). */
export function isRegistryModelList(value: readonly unknown[]): value is string[] {
  const ids = new Set(FREE_MODELS.filter((model) => upstreamsOf(model).some((upstream) => isRegistryProvider(upstream.provider))).map((model) => model.id));
  return value.length <= 50 && value.every((entry) => typeof entry === "string" && ids.has(entry));
}

// ─── Open Relay requests ─────────────────────────────────────────────────────

/**
 * The fields of a client's chat request passed to Open Relay. Its gateway ignores parameters it
 * doesn't support rather than refusing them (https://docs.openrelay.inc/docs/inference/chat-completions),
 * but only the standard ones go: nothing OpenRouter-specific, and no client `user` or `metadata`.
 */
export const OPENRELAY_FIELDS = ["messages", "tools", "tool_choice", "parallel_tool_calls", "response_format", "temperature", "top_p", "stop", "seed", "frequency_penalty", "presence_penalty", "reasoning_effort"] as const;

/**
 * The client chat-completion fields forwarded to every OpenAI-compatible upstream that used to
 * spread the raw client body (ENG-440). Same standard set as Open Relay: no routing, privacy,
 * logging, metadata, client `user`, `stream_options`, `thinking` or unknown fields.
 */
export const CHAT_FIELDS = [...OPENRELAY_FIELDS] as const;

/**
 * A chat completions body built only from CHAT_FIELDS, with OpenRouter's `reasoning: {effort}`
 * mapped to `reasoning_effort` when not already set, then `extra` merged on top (model, output
 * cap, `user`, `stream`, `stream_options`, provider routing, etc.).
 */
export function chatPayload(body: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of CHAT_FIELDS) if (body[field] !== undefined) payload[field] = body[field];
  const effort = (body.reasoning as { effort?: unknown } | null | undefined)?.effort;
  if (typeof effort === "string" && payload.reasoning_effort === undefined) payload.reasoning_effort = effort;
  return { ...payload, ...extra };
}

/**
 * A chat completions body for Open Relay: the client's fields above, Open Relay's model id, the
 * reservation's output limit as `max_tokens`, usage on streams (the gateway adds it anyway), and
 * the person's hashed id as `user` (never the GitHub id). OpenRouter's `reasoning: {effort}`
 * becomes `reasoning_effort`.
 */
export function openRelayPayload(body: Record<string, unknown>, input: { model: FreeModel; maxTokens: number; stream: boolean; user?: string; cacheKey?: string }): Record<string, unknown> {
  return openRelayRequest(body, input).payload;
}

/**
 * openRelayPayload shaped to the model's rules on Open Relay (openrelay-shape.ts: safe tool
 * names, no loose `strict`, `max_tokens` inside the window), with the tool names to give back
 * to the client in the answer when any were renamed.
 */
export function openRelayRequest(body: Record<string, unknown>, input: { model: FreeModel; maxTokens: number; stream: boolean; user?: string; cacheKey?: string }): ShapedRequest {
  return shapeOpenRelayRequest(plainOpenRelayPayload(body, input), openRelayRules(input.model.upstreamModel, input.model.contextWindow));
}

/** At most this many characters of a prompt cache key are sent upstream. */
const CACHE_KEY_CHARS = 128;

/**
 * The prompt cache key to send upstream: the client's own `prompt_cache_key` when it sent a
 * non-empty one, else the conversation's session key. Never invented: undefined when neither is
 * set. Trimmed and cut to 128 characters, as the field takes.
 */
export function cacheKeyOf(body: Record<string, unknown>, sessionKey?: string | null): string | undefined {
  const client = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key.trim().slice(0, CACHE_KEY_CHARS) : "";
  if (client) return client;
  const session = sessionKey?.trim().slice(0, CACHE_KEY_CHARS);
  return session ? session : undefined;
}

/**
 * Whether WE add a `prompt_cache_key` for a model served by Open Relay: only DeepSeek. This says
 * nothing about a client's own field: `prompt_cache_key` is not in OPENRELAY_FIELDS, so one the
 * client sends is dropped downstream, and Kimi, GLM and Hy4 are sent none. Keyed on the model's
 * `line`, never on a string id: the client-facing id (`deepseek/deepseek-v4.1-flash-1214`) and the
 * Open Relay wire id (`openrelay/deepseek-v4.1-flash`) differ, so an id-prefix test silently stops
 * matching if an id is ever renamed.
 */
export function takesPromptCacheKey(model: FreeModel): boolean {
  // ENG-751: the Ultra Fast entry is never sent to Open Relay, so it never takes its cache key.
  return model.line === "deepseek" && model.ultraFastOnly !== true;
}

function plainOpenRelayPayload(body: Record<string, unknown>, input: { model: FreeModel; maxTokens: number; stream: boolean; user?: string; cacheKey?: string }): Record<string, unknown> {
  const payload: Record<string, unknown> = { model: input.model.upstreamModel };
  for (const field of OPENRELAY_FIELDS) if (body[field] !== undefined) payload[field] = body[field];
  if (input.cacheKey) payload.prompt_cache_key = input.cacheKey;
  const effort = (body.reasoning as { effort?: unknown } | null | undefined)?.effort;
  if (typeof effort === "string" && payload.reasoning_effort === undefined) payload.reasoning_effort = effort;
  payload.max_tokens = input.maxTokens;
  payload.stream = input.stream;
  if (input.stream) payload.stream_options = { include_usage: true };
  if (input.user) payload.user = input.user;
  return payload;
}

/** Nano-USD a dollar: Open Relay reports cost in billionths of a dollar. */
const NANO_PER_USD = 1_000_000_000;

/**
 * What Open Relay charged for a request, USD: `openrelay.cost_nano_usd` on a response body and on
 * a stream's last chunk (seen live 2026-11-24, with `priced_at: "online"`), or the
 * `OpenRelay-Cost-Nano-USD` header (non-streamed responses). Undefined when neither says, or
 * says 0 (the caller then charges the usage at the model's prices).
 */
export function openRelayCharge(parsed: unknown, header?: string | null): number | undefined {
  const block = (parsed as { openrelay?: unknown } | null)?.openrelay;
  const raw = block && typeof block === "object" && !Array.isArray(block) ? (block as Record<string, unknown>).cost_nano_usd : undefined;
  const fromBody = typeof raw === "string" ? Number(raw) : raw;
  const nano = typeof fromBody === "number" && Number.isFinite(fromBody) ? fromBody : header ? Number(header) : NaN;
  return Number.isFinite(nano) && nano > 0 ? nano / NANO_PER_USD : undefined;
}

/** Open Relay's "the prompt doesn't fit the model's window" (400, code `context_length_exceeded`). */
export function contextTooLong(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } } | null;
    return parsed?.error?.code === "context_length_exceeded";
  } catch {
    return false;
  }
}

/** OpenRouter reports actual USD, including valid zero-cost requests. */
export function openRouterCharge(parsed: unknown): number | undefined {
  const cost = (parsed as { usage?: { cost?: unknown } } | null)?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** Registry OpenRouter requests never permit another host or client routing/identity fields. */
export function openRouterPayload(body: Record<string, unknown>, input: { model: FreeModel; maxTokens: number; stream: boolean }): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of OPENRELAY_FIELDS) if (body[field] !== undefined) payload[field] = body[field];
  return { ...payload, model: input.model.upstreamModel, max_tokens: input.maxTokens, stream: input.stream,
    usage: { include: true }, ...(input.stream ? { stream_options: { include_usage: true } } : {}),
    // ENG-1223: no host pin; zdr + data_collection "deny" keep every model on a zero-retention host.
    provider: { data_collection: "deny", allow_fallbacks: false, zdr: true } };
}

/** Actual provider cash cost, never the person's token-price allowance. */
export function reportedCharge(parsed: unknown, header?: string | null): number | undefined {
  return openRouterCharge(parsed) ?? openRelayCharge(parsed, header);
}
