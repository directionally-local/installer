import type { DurableObjectNamespace } from "cloudflare:workers";
import { ADMIN_URL } from "./admin-url.js";
import type { EmailBinding } from "./alerts.js";
import type { Fetch } from "../../shared/src/github.js";
import { readFreeConfig, type FreeConfig } from "./config.js";
import { applyOverrides, type Overrides } from "./runtime-config.js";
import { DEEPSEEK_MODEL, HY4_MODEL, modelById, onUpstream, ULTRAFAST_MODEL, type FreeModel } from "./models.js";
import { firstChoicePercentCapped, isRegistryProvider, providerKey, providerModels, providerSettings, providerSpec, PROVIDERS, ultrafastBlock, upstreamBlock, type ProviderId, type ProviderSpend } from "./providers.js";
import { slotOf, type StatusObject, type UptimeReport } from "./status-object.js";
import { countedDirectory } from "./directory-rpc.js";

/**
 * The status page's uptime probes: every minute (STATUS_CRON, a cron trigger), one tiny
 * non-streaming request per target through the service's own public API, so the page shows what
 * a person would get. Each result goes to the StatusObject (status-object.ts), which keeps the
 * minute, its hour and its day.
 *
 * The targets are the models the page names, from the live config: DeepSeek on its own provider,
 * Ultra Fast on the Fast plans' upstream, Kimi, Hy4.1 Flash and GLM 5.3 Flash. A target whose
 * provider has no key, is paused or doesn't serve the model is left out, never an error.
 *
 * The probe's key is one of the admins' API tokens (STATUS_PROBE_KEY, a secret): without it
 * nothing runs. The request goes to STATUS_PROBE_ORIGIN (default https://api.dl.new, the public
 * path), so it is the same route a person's request takes. Ultra Fast is the exception: the public
 * Ultra Fast route is gated to Fast-plan accounts and the probe's key has none, so its probe goes
 * directly to the Fireworks ultra-fast upstream with the service's own Fireworks key (ENG-766).
 */

/**
 * Every 5 minutes, at minutes 2, 7, 12, ... (ENG-1180 step 2): staggered off PROBE_CRON's
 * minutes (5, 15, 25, ...), so the status probes never run on the same minute as the 10-minute
 * Directory-reading tick. Must be in `triggers.crons` in both wrangler configs. 1/min costs
 * ~$25-35/mo in Cron CPU; 5 minutes is the agreed cadence pending Sina (Ash's line). Each run is
 * one slot (status-object.ts STATUS_SLOT_MS): running at minute 2 of a slot still lands in that
 * slot (slotOf floors to the 5-minute slot), an hour counts up to 12 slots, and the page computes
 * % from probes/ok, so it stays correct.
 */
export const STATUS_CRON = "2-59/5 * * * *";
/** Where the probe goes when STATUS_PROBE_ORIGIN isn't set: the public API. */
export const STATUS_PROBE_DEFAULT_ORIGIN = "https://api.dl.new";
/** How long a probe waits for its answer. */
export const STATUS_PROBE_TIMEOUT_MS = 20_000;
/** The prompt a probe sends: the shortest answer that proves the model works. */
export const STATUS_PROBE_PROMPT = "Reply with the single word: ok";
/**
 * The probe's output budget. Reasoning models (DeepSeek V4.1 Flash, Kimi K3.1 Pro, the Fireworks
 * Ultra Fast DeepSeek) spend tokens on reasoning before any content; 8 left content empty
 * (finish_reason "length"), so the probe failed (ENG-766).
 */
export const STATUS_PROBE_MAX_TOKENS = 256;
/** The probe's user agent: a plain browser signature, never a script one (the edge refuses those). */
export const STATUS_PROBE_USER_AGENT = "Mozilla/5.0 (compatible; dl status probe; +https://dl.new/health)";

/** Nothing spent: what statusTargets reads when it is called without the live spend (tests, view). */
const EMPTY_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {} };

/** One model the status page shows, and the upstreams we serve it on. */
export interface StatusTarget {
  id: string;
  name: string;
  modelId: string;
  /** The Fast plans' upstream (Ultra Fast), shown apart from the standard route. */
  fast: boolean;
  /** Every upstream we are actively serving this model on, all probed each minute; the row fails if any fails. */
  providers: string[];
}

/** The env the status probes need: the StatusObject's and the Directory's bindings. */
export interface StatusEnv {
  STATUS: DurableObjectNamespace<StatusObject>;
  DIRECTORY: DurableObjectNamespace;
  ALERT_EMAIL?: EmailBinding;
}

/** The Directory's gate as the status cron reads it (app.ts runProbes reads the same). */
interface DirectoryGate {
  gate(now: number): Promise<{ overrides: Overrides; providerSpend: ProviderSpend; paused: boolean; cooledDown?: readonly string[]; recentlyOk?: Array<{ upstream: string; model: string }> }>;
  /** True the first time this key is claimed (the probe alarm is sent at most once a day). */
  claimProbeAlarm(key: string): Promise<boolean>;
}

/**
 * The models the status page names, in the order it shows them, from the live config (after the
 * Directory's overrides, and `spend` when the cron has it): one row per model, over every upstream
 * we serve it on.
 */
export function statusTargets(config: FreeConfig, spend: ProviderSpend = EMPTY_SPEND, cooledDown: readonly string[] = [], all = false, recentlyOk: readonly { upstream: string; model: string }[] = []): StatusTarget[] {
  const out: StatusTarget[] = [];
  const add = (id: string, name: string, model: FreeModel | undefined, fast: boolean): void => {
    if (!model) return;
    // `all`: every row whatever its routing, for naming history. Only names are read from it.
    const providers = servingProviders(config, model, spend, cooledDown, recentlyOk);
    if (!all && providers.length === 0) return;
    out.push({ id, name, modelId: model.id, fast, providers });
  };
  const deepseek = modelById(DEEPSEEK_MODEL);
  if (deepseek) {
    add("deepseek", "DeepSeek V4.1 Flash 1214", deepseek, false);
    // ENG-751/ENG-766: Ultra Fast is its own model id on the gated Fireworks ultra-fast route;
    // servingProviders checks the live way (its key, status, credit and budget).
    add("fast-deepseek", "Ultra Fast", modelById(ULTRAFAST_MODEL), true);
  }
  add("kimi", "Kimi K3.1", modelById("moonshotai/kimi-k3.1-pro"), false);
  add("glm", "GLM 5.3 Flash", modelById("z-ai/glm-5.3-flash"), false);
  add("hy4", "Hy4.1 Flash", modelById(HY4_MODEL), false);
  return out;
}

/**
 * Whether `provider` can serve `model` right now, by the same rules app.ts and probeTargets use: a
 * registry provider needs a key and "on"; on the conventional route (or as the model's own
 * provider) also its credit and weekly budget (upstreamBlock) and the model on its list
 * (`providerModels.<id>`, else a 400 model_not_allowed); a first choice needs only the first two
 * (firstChoiceUpstreams). The legacy ids take a key and credit, as app.ts providerReady reads
 * them.
 */
export function providerServing(config: FreeConfig, provider: string, model: FreeModel, spend: ProviderSpend = EMPTY_SPEND): boolean {
  if (isRegistryProvider(provider)) {
    if (!providerModels(provider).some((served) => served.id === model.id)) return false;
    // First choice (app.ts firstChoiceUpstreams): a key and on. The conventional route, and the
    // registry models, also need `providerModels.<id>` (else a 400 model_not_allowed) and credit.
    const ownRoute = model.provider === provider || !(model.firstChoice ?? []).some((upstream) => upstream.provider === provider);
    if (!ownRoute) return providerKey(config, provider) !== undefined && providerSettings(config, provider).status === "on";
    if (!providerSettings(config, provider).models.includes(model.id)) return false;
    return upstreamBlock(config, model, provider, spend) === undefined;
  }
  if (provider === "openai") return config.openaiApiKey !== undefined && (spend.usedUsd.openai ?? 0) < config.openaiCreditUsd;
  if (provider === "luminal") return config.luminalApiKey !== undefined && (spend.usedUsd.luminal ?? 0) < config.luminalCreditUsd;
  if (provider === "openrouter") return config.openRouterApiKey !== undefined;
  return false;
}

/**
 * Every upstream we are actively serving `model` on this minute, in routing order, as a standard
 * person gets it (app.ts routeServing, without the person- or spend-gated `primaryUpstream`
 * override). A registry model is served by its own provider, then its backups (ENG-604). Otherwise:
 * the usual provider (its own, Luminal's credit, or OpenRouter when Luminal has no key), then the
 * firstChoice upstreams that serve everyone (`firstChoicePercent > 0`), then the backups app.ts
 * would retry on. The gated Fireworks first-choice pilot is left out: only Fast plans and its
 * allowlist reach it there; as a backup it is a route everyone gets.
 */
export function servingProviders(config: FreeConfig, model: FreeModel, spend: ProviderSpend = EMPTY_SPEND, cooledDown: readonly string[] = [], recentlyOk: readonly { upstream: string; model: string }[] = []): string[] {
  // ENG-385: only this model's own successes exempt an upstream from the canary cap.
  const recentlyOkProviders = recentlyOk.filter((row) => row.model === model.id).map((row) => row.upstream as ProviderId);
  // A model is also served on any registry provider that lists it (as /admin/config shows): that
  // is a route people get, so the row probes it. Pro-only providers serve dl Pro only and never
  // reach here.
  const name = model.id.slice(model.id.lastIndexOf("/") + 1);
  const listedOn = (provider: string) => isRegistryProvider(provider) && providerKey(config, provider) !== undefined
    && providerSettings(config, provider).models.some((entry) => entry === model.id || entry.endsWith("/" + name))
    && providerSettings(config, provider).plans !== "pro" && providerSettings(config, provider).status === "on"
    && upstreamBlock(config, model, provider, spend) === undefined;
  const ready = (provider: string) => !cooledDown.includes(provider) && (providerServing(config, provider, model, spend) || listedOn(provider));
  // ENG-751/ENG-766: the Ultra Fast entry is served only on the gated Fireworks ultra-fast route
  // (its one firstChoice upstream), never on its placeholder own provider or any other.
  if (model.ultraFastOnly === true) {
    const fast = PROVIDERS.find((entry) => entry.fastTier === true);
    return fast && ultrafastBlock(config, model, spend) === undefined ? [fast.id] : [];
  }
  if (isRegistryProvider(model.provider)) {
    // ENG-604: a backup upstream is a route people get too (Hy4.1 Flash's Fireworks), so the page
    // probes it: with DeepInfra paused, Hy4 is served by Fireworks, not dark.
    // ENG-1223: the allowlisted OpenRouter pilot backup is not a route everyone gets.
    const own = ready(model.provider) ? [model.provider] : [];
    const backups = (model.backups ?? []).map((upstream) => upstream.provider as string).filter((provider) => provider !== "openrouter" && ready(provider));
    return [...new Set([...own, ...backups])];
  }
  const usual = usualServing(config, model, spend);
  // The firstChoice upstreams with a share (`firstChoicePercent > 0`) that can serve, less the
  // gated pilot (Fireworks: Fast plans and its allowlist only, never a person's standard route).
  // ENG-385: the share is the canary-capped one, so a 25% canaried upstream still counts in the
  // mix (at 10%) but the page never claims traffic a person can't get.
  const serving = (model.firstChoice ?? [])
    .map((upstream) => ({
      provider: upstream.provider as string,
      share: firstChoicePercentCapped(config, model, upstream.provider as ProviderId, recentlyOkProviders),
    }))
    .filter((entry) => entry.provider !== "fireworks" && entry.share > 0 && ready(entry.provider));
  // ENG-1182: with tieredSpeedRouting on, Standard DeepSeek's first choice is picked live from
  // measured speed among every ready first-choice upstream (tierFirstChoiceProviders), not the
  // firstChoicePercent split. Those upstreams serve traffic even when their share is 0, so the
  // status row must probe them (with all shares 0 the row vanished: deepseek had no provider).
  // The allowlisted pilot (Fireworks) and non-registry own providers are not tiered first choices.
  const tiered = config.tieredSpeedRouting === true
    ? (model.firstChoice ?? [])
        .map((upstream) => upstream.provider as string)
        .filter((provider) => isRegistryProvider(provider) && providerSpec(provider).allowlistedOnly !== true
          && provider !== "fireworks" && ready(provider))
    : [];
  // What everyone gets first: a firstChoice upstream at 100%, else the usual provider. Then every
  // other serving upstream (the mix the split sends people to), and the backups app.ts retries on.
  const first = [...serving.filter((entry) => entry.share >= 100).map((entry) => entry.provider), ...tiered, ...(usual !== undefined && ready(usual) ? [usual] : []), ...serving.map((entry) => entry.provider)];
  // A backup is a route everyone gets (Hy4's Fireworks, ENG-604), unlike the first-choice pilot
  // above: no allowlist gates it, so it is probed.
  const backups = (model.backups ?? []).map((upstream) => upstream.provider as string).filter((provider) => ready(provider));
  return [...new Set([...first, ...backups])];
}

/** app.ts usualServing, without the person- or spend-gated "primaryUpstream" override. */
function usualServing(config: FreeConfig, model: FreeModel, spend: ProviderSpend): string | undefined {
  if (providerServing(config, model.provider, model, spend)) return model.provider;
  const backup = model.fallback ? modelById(model.fallback) : undefined;
  if (backup && providerServing(config, backup.provider, backup, spend)) return backup.provider;
  // DeepSeek's old route: OpenRouter, when Luminal has no key at all (no credit either).
  if (model.provider === "luminal" && config.luminalApiKey === undefined && config.openRouterApiKey !== undefined) return "openrouter";
  return undefined;
}

/** The provider a row shows: its first serving upstream (the usual route first by construction). */
export function probeProvider(config: FreeConfig, model: FreeModel, spend: ProviderSpend = EMPTY_SPEND, cooledDown: readonly string[] = []): string | undefined {
  return servingProviders(config, model, spend, cooledDown)[0];
}

/** A failed probe's short code: a timeout, or anything else that stopped it reaching the model. */
export function probeFailure(error: unknown, aborted: boolean): "timeout" | "unreachable" {
  if (aborted) return "timeout";
  return error instanceof Error && error.name === "AbortError" ? "timeout" : "unreachable";
}

/** What a response's status and body say: a non-2xx is `http_<status>`, else the content is read. */
export function classifyContent(status: number, text: string | undefined): { ok: boolean; error: string | null } {
  if (status < 200 || status > 299) return { ok: false, error: `http_${status}` };
  if (text === undefined) return { ok: false, error: "bad_json" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "bad_json" };
  }
  const content = (body as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim() === "" || /^\.+$/.test(content.trim())) return { ok: false, error: "empty" };
  return { ok: true, error: null };
}

/**
 * A daily alert the owners act on (Sina, 7 Dec: "we need something in place"), at most once a day:
 * the probe key dead is the one seen so far (two days of a refused probe showed as "no data").
 */
async function dailyProbeAlarm(env: Record<string, unknown>, config: FreeConfig, reason: "key_refused", atMs: number, outcomes: ReadonlyArray<{ error: string | null }>): Promise<void> {
  const directory = countedDirectory((env.DIRECTORY as DurableObjectNamespace<DirectoryGate>).getByName("directory"), () => "cron:status-probes", () => atMs, []);
  const at = atMs;
  const day = Math.floor(at / (24 * 60 * 60 * 1000));
  if (!(await directory.claimProbeAlarm(`${reason}:${day}`))) return;
  const alert = {
    subject: "dl.new status page: every probe failed, the page cannot report",
    text: `dl.new status page: every model's probe failed at ${new Date(at).toISOString()} with ${[...new Set(outcomes.map((outcome) => outcome.error ?? "unknown"))].join(", ")}. A 401 or 403 means the probe key was refused (revoked, or no plan): set a working one as STATUS_PROBE_KEY on the free service. The admin view names each row's error.`,
    footer: "Sent at most once a day while this lasts.",
  };
  const { deliverAlerts } = await import("./alerts.js");
  await deliverAlerts({ alerts: [alert], config, emailBinding: env.ALERT_EMAIL as EmailBinding | undefined, fetch: (env.__FETCH as Fetch | undefined) ?? fetch, adminUrl: ADMIN_URL, now: at });
}

/** One probe of one target. Never throws: a failure is `ok: false` and a short code. */
export async function probeTarget(fetcher: Fetch, config: FreeConfig, target: StatusTarget, provider: string = target.providers[0] ?? "", now: () => number): Promise<{ ok: boolean; error: string | null }> {
  const origin = config.statusProbeOrigin || STATUS_PROBE_DEFAULT_ORIGIN;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATUS_PROBE_TIMEOUT_MS);
  try {
    let response: Response;
    let text: string;
    try {
      if (target.fast) {
        // ENG-766: public Ultra Fast is gated to Fast-plan accounts and the probe's key has none
        // (503 no_upstream), so probe the Fireworks ultra-fast upstream directly with our own key.
        const fast = PROVIDERS.find((entry) => entry.fastTier === true);
        const key = providerKey(config, "fireworks");
        const model = modelById(ULTRAFAST_MODEL);
        if (!fast || !key || !model) return { ok: false, error: "unreachable" };
        response = await fetcher(`${fast.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": STATUS_PROBE_USER_AGENT },
          body: JSON.stringify({
            model: onUpstream(model, "fireworks").upstreamModel,
            messages: [{ role: "user", content: STATUS_PROBE_PROMPT }],
            max_tokens: STATUS_PROBE_MAX_TOKENS,
            stream: false,
          }),
          signal: controller.signal,
        });
      } else {
        response = await fetcher(`${origin}/v1/chat/completions`, {
          method: "POST",
          // A browser-like UA: the edge blocks script-ish user agents outright (an outage looked like
          // "no data" once because of it, ENG-386), and the probe must pass the same edge a person does.
          headers: { authorization: `Bearer ${config.statusProbeKey}`, "content-type": "application/json", "user-agent": STATUS_PROBE_USER_AGENT },
          body: JSON.stringify({ model: target.modelId, messages: [{ role: "user", content: STATUS_PROBE_PROMPT }], max_tokens: STATUS_PROBE_MAX_TOKENS, stream: false }),
          signal: controller.signal,
        });
      }
      text = await response.text();
    } catch (error) {
      return { ok: false, error: probeFailure(error, controller.signal.aborted) };
    }
    return classifyContent(response.status, text);
  } finally {
    clearTimeout(timer);
  }
}

/** The status codes that are about the probe's own key or allowance, never the model: 401, 402, 403, 429. */
const PROBE_AUTH_FAILURES = new Set(["http_401", "http_402", "http_403", "http_429"]);

/**
 * Whether every target failed for the probe's own key or allowance (a revoked key, the probe
 * account's weekly 402, a rate limit): the service refuses all callers alike then, so it isn't
 * an outage and the minute is skipped, not written as failures for every model at once.
 */
export function probeUnavailable(results: ReadonlyArray<{ ok: boolean; error: string | null }>): boolean {
  return results.length > 0 && results.every((result) => !result.ok && result.error !== null && PROBE_AUTH_FAILURES.has(result.error));
}

/** Runs every target's probe in parallel and records the results. Never throws. */
export async function runStatusProbes(env: Record<string, unknown>, fetcher: Fetch, now: () => number): Promise<void> {
  const envConfig = readFreeConfig(env);
  if (envConfig.statusProbeKey === "") {
    console.warn("status probe: no STATUS_PROBE_KEY");
    return;
  }
  // The live routing, as runProbes (app.ts) reads it: the Directory's overrides and provider spend,
  // not the env defaults (where every registry provider starts paused).
  const directory = countedDirectory((env.DIRECTORY as DurableObjectNamespace<DirectoryGate>).getByName("directory"), () => "cron:status-probes", () => now(), []);
  const gate = await directory.gate(now());
  const config = applyOverrides(envConfig, gate.overrides);
  if (config.paused || gate.paused) return;
  const atMinute = slotOf(now());
  const targets = statusTargets(config, gate.providerSpend, gate.cooledDown ?? [], false, gate.recentlyOk ?? []);
  if (targets.length === 0) return;
  // Every serving upstream of every model, in parallel. A model's row fails if ANY of them fails: a
  // status row must fail when the upstream most people hit fails (the 7 Dec outage was Open Relay
  // while Luminal answered), so the row is the AND of its upstreams, never just the usual one.
  const jobs = targets.flatMap((target) => target.providers.map((provider) => ({ target, provider })));
  const settled = await Promise.allSettled(jobs.map((job) => probeTarget(fetcher, config, job.target, job.provider, now)));
  // probeTarget never rejects, but a thrown one (a bug) still counts, and as unreachable.
  const outcomes = settled.map((outcome) => (outcome.status === "fulfilled" ? outcome.value : { ok: false, error: "unreachable" }));
  if (probeUnavailable(outcomes)) {
    // Every upstream refused it: the probe's key is dead (revoked, or its plan gone), not a provider
    // outage. Say so loudly, once a day, and fall through to write the refused minutes, so the page
    // shows "no data" instead of a fake 100% (ENG-386: two days of silence looked like health).
    await dailyProbeAlarm(env, config, "key_refused", now(), outcomes);
    console.error("status probe: every upstream refused the probe's key (revoked or no plan): the status page cannot report until a working key is set");
  }
  const results = targets.map((target) => {
    const own = jobs.map((job, index) => (job.target === target ? outcomes[index]! : undefined)).filter((outcome) => outcome !== undefined);
    const failed = target.providers.filter((_provider, index) => !own[index]!.ok);
    const details = own.map((outcome, index) => (outcome.ok ? null : `${target.providers[index]}:${outcome.error ?? "unreachable"}`)).filter((detail) => detail !== null);
    // The error names the failing upstreams (status_minute only: the admin JSON keeps counts and
    // the per-target provider never appears on a public page).
    return { targetId: target.id, atMinute, ok: failed.length === 0, error: failed.length === 0 ? null : details.join(",") };
  });
  const status = (env.STATUS as StatusEnv["STATUS"]).getByName("status");
  await status.fetch(
    new Request("https://status.internal/probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ results }),
    }),
  );
}

/** The StatusObject's uptime report over the last `days` days, as of `now`. */
export async function statusUptime(status: StatusEnv["STATUS"], days: number, now: number): Promise<UptimeReport> {
  const response = await status.getByName("status").fetch(new Request(`https://status.internal/uptime?days=${days}&now=${now}`));
  return (await response.json()) as UptimeReport;
}

/** What a void deleted (or, on a dry run, would delete): rows per rollup. */
export interface StatusVoidResult {
  minutes: number;
  hours: number;
  days: number;
}

/**
 * Voids a window of history (POST /admin/status/void): the StatusObject drops every minute, hour
 * and day bucket the window touches (whole-bucket by design, status-object.ts #void). `dryRun`
 * counts only.
 */
export async function statusVoid(status: StatusEnv["STATUS"], from: number, to: number, dryRun = false): Promise<StatusVoidResult> {
  const response = await status.getByName("status").fetch(
    new Request("https://status.internal/void", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from, to, dryRun }),
    }),
  );
  if (!response.ok) throw new Error(`status void: ${response.status}`);
  return ((await response.json()) as { deleted: StatusVoidResult }).deleted;
}

/** One target as the admin endpoint shows it: its name and route, and its totals over the range. */
export interface UptimeTargetView {
  id: string;
  name: string;
  probes: number;
  ok: number;
  fast: boolean;
  modelId: string;
  provider: string;
  /** `provider:error` of the target's latest failed minute (admin only, never on the public page). */
  lastError?: string;
}

/** What GET /admin/status/uptime answers: the report's days and hours, and every target's totals. */
export interface UptimeView {
  now: number;
  fromDay: number;
  toDay: number;
  targets: UptimeTargetView[];
  days: UptimeReport["days"];
}

/** What GET /v1/health/uptime answers: counts only, per target and per hour. Never a provider, a model id or an error. */
export interface PublicUptimeView {
  now: number;
  fromDay: number;
  toDay: number;
  targets: Array<{ id: string; name: string; probes: number; ok: number }>;
  days: UptimeReport["days"];
}

/**
 * The public report (the site's read key): each target's id, name and counts, and the days and
 * hours per target. No provider, model id or error: the page shows models, not our vendors.
 */
export function publicUptimeJson(report: UptimeReport, config: FreeConfig): PublicUptimeView {
  // The headline counts the summary window (1 day), the history stays 90: see STATUS_SUMMARY_DAYS.
  const totals = new Map((report.summaryTargets ?? report.targets).map((target) => [target.id, target]));
  const targets = statusTargets(config).map((target) => {
    const total = totals.get(target.id);
    return { id: target.id, name: target.name, probes: total?.probes ?? 0, ok: total?.ok ?? 0 };
  });
  const known = new Set(targets.map((target) => target.id));
  const every = statusTargets(config, EMPTY_SPEND, [], true);
  for (const total of report.targets) if (!known.has(total.id)) targets.push({ id: total.id, name: every.find((target) => target.id === total.id)?.name ?? total.id, probes: total.probes, ok: total.ok });
  return {
    now: report.now,
    fromDay: report.fromDay,
    toDay: report.toDay,
    targets,
    days: report.days.map((day) => ({ day: day.day, hours: day.hours })),
  };
}

/**
 * The report with each target named: every target the config has now (so a target with no
 * probes yet still shows), and any the report has that the config no longer does.
 */
export function uptimeJson(report: UptimeReport, config: FreeConfig): UptimeView {
  const totals = new Map(report.targets.map((target) => [target.id, target]));
  const lastErrors = new Map((report.lastErrors ?? []).map((row) => [row.id, row.error]));
  // The config's targets name the rows (a probe-only target falls back to its id below).
  const targets: UptimeTargetView[] = statusTargets(config).map((target) => {
    const total = totals.get(target.id);
    const lastError = lastErrors.get(target.id);
    return { id: target.id, name: target.name, probes: total?.probes ?? 0, ok: total?.ok ?? 0, fast: target.fast, modelId: target.modelId, provider: target.providers[0] ?? "", ...(typeof lastError === "string" ? { lastError } : {}) };
  });
  // A probe written while a route was up keeps its row for 90 days: name it from the model list, not
  // from today's routing, so the page names a model that is down right now instead of showing its id.
  const known = new Set(targets.map((target) => target.id));
  const every = statusTargets(config, EMPTY_SPEND, [], true);
  for (const total of report.targets) {
    if (known.has(total.id)) continue;
    const row = every.find((target) => target.id === total.id);
    targets.push({ id: total.id, name: row?.name ?? total.id, probes: total.probes, ok: total.ok, fast: row?.fast ?? false, modelId: row?.modelId ?? "", provider: "" });
  }
  return { now: report.now, fromDay: report.fromDay, toDay: report.toDay, targets, days: report.days };
}
