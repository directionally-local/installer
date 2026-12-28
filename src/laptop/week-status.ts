import type { DlKey } from "./dl-key.js";

/**
 * The one line dl prints before a coding agent starts, for accounts in experiment R1's treatment
 * arm (ENG-478): "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC". Every number is
 * real tokens at the plan mix (the same unit as dl.new/pricing), never counted tokens. Control
 * accounts, admins and internal accounts see nothing; a failed read prints nothing and never
 * delays the agent by more than the 1.5 s timeout.
 *
 * The first request carries `r1=1` because only a client that can render the line may be
 * assigned: old dl versions also ask for `?week=1` for their first-tokens line but never show
 * this one, and assigning them would dilute the experiment (ENG-478).
 */

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The reset line every form of the message ends with. */
const RESETS = "resets Mon 00:00 UTC";

/** The parsed /v1/me body (only the fields this line reads). */
export interface WeekStatusInput {
  r1?: { arm?: unknown } | null;
  week?: { leftAtMix?: unknown; uncapped?: unknown; packLeftAtMix?: unknown; kimiLeftAtMix?: unknown; trial?: unknown } | null;
}

/**
 * Two significant figures, rounded down, with a whole M/B (or k) suffix: 240M, 47M, 9.9M, 1.2M,
 * 1B. A zero second digit keeps no decimal (1B, 47M), so the line never overstates what is left.
 */
export function formatTwoSig(n: number): string {
  const value = Math.max(0, Math.floor(n));
  if (value < 1_000) return String(value);
  const factor = Math.pow(10, Math.floor(Math.log10(value)) - 1);
  const truncated = Math.floor(value / factor) * factor;
  const [size, suffix] = truncated >= 1e9 ? [1e9, "B"] : truncated >= 1e6 ? [1e6, "M"] : [1e3, "k"];
  const mantissa = truncated / size;
  return `${Number.isInteger(mantissa) ? String(mantissa) : mantissa.toFixed(1)}${suffix}`;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The line, or undefined when this account isn't in R1's treatment arm (or the view can't be
 * read). Pure: the caller fetches and prints.
 */
export function formatWeekStatus(input: WeekStatusInput): string | undefined {
  if (input.r1?.arm !== "treatment") return undefined;
  const week = input.week;
  if (!week || typeof week !== "object") return undefined;
  // ENG-514/U1, ENG-1121: a week with no DeepSeek cap during the test prints nothing (no line,
  // no beacon) rather than claiming there is no weekly cap.
  if (week.uncapped === true) return undefined;
  // A live trial's own meter is what is enforced (ENG-478): its line never mentions the plan's
  // week, top-up packs or Kimi, and a trial has no weekly reset.
  if (week.trial === true) {
    const trialLeft = number(week.leftAtMix);
    if (trialLeft === undefined) return undefined;
    if (trialLeft === 0) return "free trial tokens used up";
    return `~${formatTwoSig(trialLeft)} free trial tokens left · doesn't reset`;
  }
  const left = number(week.leftAtMix);
  if (left === undefined) return undefined;
  if (left === 0) return `weekly DeepSeek tokens used up · ${RESETS}`;
  let line = `~${formatTwoSig(left)} DeepSeek tokens left this week · ${RESETS}`;
  // The backend sends real tokens for both: counted tokens are never shown to a person.
  const pack = number(week.packLeftAtMix);
  if (pack !== undefined && pack > 0) line += ` + ~${formatTwoSig(pack)} in top-up packs`;
  const kimi = number(week.kimiLeftAtMix);
  if (kimi !== undefined && kimi > 0) line += ` · Kimi ~${formatTwoSig(kimi)} left`;
  return line;
}

export interface WeekStatusDeps {
  fetch?: Fetch;
  timeoutMs?: number;
}

/** How long the line may delay a launch: the whole read, beacon aside. */
export const WEEK_STATUS_TIMEOUT_MS = 1_500;

/**
 * GET /v1/me?week=1&r1=1 on the dl key and the line for it, or undefined: not in the treatment
 * arm, no week, a failed read, a non-200, a timeout or a parse failure. Never throws. `r1=1` is
 * the marker that says this client can render the line, so only such clients are assigned
 * (ENG-478). After a line is rendered, a fire-and-forget GET with `r1=shown` records the
 * impression; its errors are dropped.
 */
export async function weekStatus(key: Pick<DlKey, "key" | "baseUrl">, deps: WeekStatusDeps = {}): Promise<string | undefined> {
  try {
    const base = key.baseUrl.replace(/\/+$/, "");
    const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    const timeoutMs = deps.timeoutMs ?? WEEK_STATUS_TIMEOUT_MS;
    const headers = { accept: "application/json", authorization: `Bearer ${key.key}` };
    const response = await call(`${base}/v1/me?week=1&r1=1`, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return undefined;
    const body = (await response.json().catch(() => undefined)) as WeekStatusInput | undefined;
    if (!body) return undefined;
    const line = formatWeekStatus(body);
    if (!line) return undefined;
    try {
      void call(`${base}/v1/me?week=1&r1=shown`, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
    } catch {
      // The beacon is best effort: a lost impression never affects the line.
    }
    return line;
  } catch {
    return undefined;
  }
}
