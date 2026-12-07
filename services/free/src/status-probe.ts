import type { DurableObjectNamespace } from "cloudflare:workers";
import type { Fetch } from "../../shared/src/github.js";
import { readFreeConfig, type FreeConfig } from "./config.js";
import { DEEPSEEK_MODEL, modelById, onUpstream, upstreamsOf, type FreeModel } from "./models.js";
import { exchangeRules, isRegistryProvider, providerKey, providerSettings, PROVIDERS, type ProviderId } from "./providers.js";
import type { StatusObject, UptimeReport } from "./status-object.js";

/**
 * The status page's uptime probes: every minute (STATUS_CRON, a cron trigger), one tiny
 * non-streaming request per target through the service's own public API, so the page shows what
 * a person would get. Each result goes to the StatusObject (status-object.ts), which keeps the
 * minute, its hour and its day.
 *
 * The targets are the models the page names, from the live config: DeepSeek on its own provider,
 * Ultra Fast on the Fast plans' upstream, Kimi, Hy4 Flash and GLM 5.3 Flash. A target whose
 * provider has no key, is paused or doesn't serve the model is left out, never an error.
 *
 * The probe's key is one of the admins' API tokens (STATUS_PROBE_KEY, a secret): without it
 * nothing runs. The request goes to STATUS_PROBE_ORIGIN (default https://api.dl.new, the public
 * path), so it is the same route a person's request takes.
 */

/** Every minute. Must be in `triggers.crons` in both wrangler configs. */
export const STATUS_CRON = "* * * * *";
/** Where the probe goes when STATUS_PROBE_ORIGIN isn't set: the public API. */
export const STATUS_PROBE_DEFAULT_ORIGIN = "https://api.dl.new";
/** How long a probe waits for its answer. */
export const STATUS_PROBE_TIMEOUT_MS = 20_000;
/** The prompt a probe sends: the shortest answer that proves the model works. */
export const STATUS_PROBE_PROMPT = "Reply with the single word: ok";

/** One model the status page shows, and the provider it is probed on. */
export interface StatusTarget {
  id: string;
  name: string;
  modelId: string;
  /** The Fast plans' upstream (Ultra Fast), shown apart from the standard route. */
  fast: boolean;
  provider: string;
}

/** The env the status probes need: the StatusObject's binding. */
export interface StatusEnv {
  STATUS: DurableObjectNamespace<StatusObject>;
}

/** The models the status page names, in the order it shows them, from the live config. */
export function statusTargets(config: FreeConfig): StatusTarget[] {
  const out: StatusTarget[] = [];
  const deepseek = modelById(DEEPSEEK_MODEL);
  // `provider` is where the probe's request lands: the model's own route when it has a key and is
  // on (a registry model's, firstChoice serving everyone first), else its first upstream
  // (firstChoice, then backups: before and after the own provider) that does. So Hy4 Flash, whose
  // own provider is DeepInfra, is probed on DeepInfra even when only that key is set.
  const add = (id: string, name: string, model: FreeModel | undefined, fast: boolean): void => {
    if (!model) return;
    const provider = probeProvider(config, model);
    if (provider === undefined) return;
    out.push({ id, name, modelId: model.id, fast, provider });
  };
  if (deepseek) {
    add("deepseek", "DeepSeek V4.1 Flash", deepseek, false);
    const fast = PROVIDERS.find((provider) => provider.fastTier === true);
    if (fast) add("fast-deepseek", "Ultra Fast", onUpstream(deepseek, fast.id), true);
  }
  add("kimi", "Kimi K3.1", modelById("moonshotai/kimi-k3.1-pro"), false);
  add("glm", "GLM 5.3 Flash", modelById("z-ai/glm-5.3-flash"), false);
  add("hy4", "Hy4 Flash", modelById("tencent/hy4-flash"), false);
  return out;
}

/** Whether `provider` has a key and is on: what a probe on it needs (its credit budgets aside). */
export function providerServing(config: FreeConfig, provider: string): boolean {
  if (isRegistryProvider(provider)) return providerKey(config, provider) !== undefined && providerSettings(config, provider).status === "on";
  // A legacy id: OpenAI's and Luminal's keys, or OpenRouter's (which has no ProviderSpec any more).
  if (provider === "openai") return config.openaiApiKey !== undefined;
  if (provider === "luminal") return config.luminalApiKey !== undefined;
  if (provider === "openrouter") return config.openRouterApiKey !== undefined;
  return providerKey(config, provider as ProviderId) !== undefined;
}

/**
 * Where a probe of `model` lands (the model's `provider`): the route a standard person gets, from
 * the model's `provider` and keys alone (no spend). A registry model is probed on its own provider
 * only (it can't reach a firstChoice, those serve non-registry models). Otherwise the usual route —
 * DeepSeek's own provider, Luminal, or OpenRouter when Luminal has no key — then its firstChoice,
 * with the gated Fireworks pilot (Fast plans only) left out, then its backups.
 */
export function probeProvider(config: FreeConfig, model: FreeModel): string | undefined {
  if (isRegistryProvider(model.provider)) return providerServing(config, model.provider) && exchangeRules(config, model)?.allow.length !== 0 ? model.provider : undefined;
  const usual = model.provider === "luminal" && !providerServing(config, "luminal") ? "openrouter" : model.provider;
  if (providerServing(config, usual)) return usual;
  const first = (model.firstChoice ?? []).find((upstream) => (upstream.provider as string) !== "fireworks" && providerServing(config, upstream.provider));
  if (first) return first.provider;
  const backup = (model.backups ?? []).find((upstream) => providerServing(config, upstream.provider));
  return backup?.provider;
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

/** One probe of one target. Never throws: a failure is `ok: false` and a short code. */
export async function probeTarget(fetcher: Fetch, config: FreeConfig, target: StatusTarget, now: () => number): Promise<{ ok: boolean; error: string | null }> {
  const origin = config.statusProbeOrigin || STATUS_PROBE_DEFAULT_ORIGIN;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATUS_PROBE_TIMEOUT_MS);
  try {
    let response: Response;
    let text: string;
    try {
      response = await fetcher(`${origin}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.statusProbeKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: target.modelId, messages: [{ role: "user", content: STATUS_PROBE_PROMPT }], max_tokens: 8, stream: false }),
    // (The service then routes GLM→DeepSeek when Liquid is paused: the probe is what a person gets.)
        signal: controller.signal,
      });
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
  const config = readFreeConfig(env);
  if (config.statusProbeKey === "") {
    console.warn("status probe: no STATUS_PROBE_KEY");
    return;
  }
  const atMinute = Math.floor(now() / 60_000);
  const targets = statusTargets(config);
  if (targets.length === 0) return;
  const settled = await Promise.allSettled(targets.map((target) => probeTarget(fetcher, config, target, now)));
  // probeTarget never rejects, but a thrown one (a bug) still counts, and as unreachable.
  const outcomes = settled.map((outcome) => (outcome.status === "fulfilled" ? outcome.value : { ok: false, error: "unreachable" }));
  if (probeUnavailable(outcomes)) {
    console.warn("status probe: the probe's key or allowance is refused, skipping this minute");
    return;
  }
  const results = targets.map((target, index) => ({ targetId: target.id, atMinute, ok: outcomes[index]!.ok, error: outcomes[index]!.error }));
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

/** One target as the admin endpoint shows it: its name and route, and its totals over the range. */
export interface UptimeTargetView {
  id: string;
  name: string;
  probes: number;
  ok: number;
  fast: boolean;
  modelId: string;
  provider: string;
}

/** What GET /admin/status/uptime answers: the report's days and hours, and every target's totals. */
export interface UptimeView {
  now: number;
  fromDay: number;
  toDay: number;
  targets: UptimeTargetView[];
  days: UptimeReport["days"];
}

/**
 * The report with each target named: every target the config has now (so a target with no
 * probes yet still shows), and any the report has that the config no longer does.
 */
export function uptimeJson(report: UptimeReport, config: FreeConfig): UptimeView {
  const totals = new Map(report.targets.map((target) => [target.id, target]));
  const targets: UptimeTargetView[] = statusTargets(config).map((target) => {
    const total = totals.get(target.id);
    return { id: target.id, name: target.name, probes: total?.probes ?? 0, ok: total?.ok ?? 0, fast: target.fast, modelId: target.modelId, provider: target.provider };
  });
  const known = new Set(targets.map((target) => target.id));
  for (const total of report.targets) {
    if (known.has(total.id)) continue;
    targets.push({ id: total.id, name: total.id, probes: total.probes, ok: total.ok, fast: false, modelId: "", provider: "" });
  }
  return { now: report.now, fromDay: report.fromDay, toDay: report.toDay, targets, days: report.days };
}
