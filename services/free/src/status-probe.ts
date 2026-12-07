import type { DurableObjectNamespace } from "cloudflare:workers";
import type { Fetch } from "../../shared/src/github.js";
import { readFreeConfig, type FreeConfig } from "./config.js";
import { DEEPSEEK_MODEL, modelById, onUpstream, servedBy, type FreeModel } from "./models.js";
import { providerKey, providerSettings, PROVIDERS, type ProviderId } from "./providers.js";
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
  const add = (target: StatusTarget, model: FreeModel | undefined, provider: ProviderId): void => {
    if (!model || !servedBy(model, provider)) return;
    if (providerKey(config, provider) === undefined) return;
    if (providerSettings(config, provider).status !== "on") return;
    out.push(target);
  };
  if (deepseek) {
    // DeepSeek's own provider is Luminal, a legacy provider (not a ProviderId).
    const own = deepseek.provider as ProviderId;
    add({ id: "deepseek", name: "DeepSeek V4.1 Flash", modelId: DEEPSEEK_MODEL, fast: false, provider: own }, deepseek, own);
    const fast = PROVIDERS.find((provider) => provider.fastTier === true);
    if (fast) add({ id: "fast-deepseek", name: "Ultra Fast", modelId: DEEPSEEK_MODEL, fast: true, provider: fast.id }, onUpstream(deepseek, fast.id), fast.id);
  }
  add({ id: "kimi", name: "Kimi K3.1", modelId: "moonshotai/kimi-k3.1-pro", fast: false, provider: "liquid" }, modelById("moonshotai/kimi-k3.1-pro"), "liquid");
  // Hy4 Flash is on OpenRouter, which has no ProviderSpec any more: a key is all it needs.
  if (config.openRouterApiKey !== undefined && modelById("tencent/hy4-flash")) out.push({ id: "hy4", name: "Hy4 Flash", modelId: "tencent/hy4-flash", fast: false, provider: "openrouter" });
  add({ id: "glm", name: "GLM 5.3 Flash", modelId: "z-ai/glm-5.3-flash", fast: false, provider: "liquid" }, modelById("z-ai/glm-5.3-flash"), "liquid");
  return out;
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
