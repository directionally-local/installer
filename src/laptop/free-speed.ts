import { dlKeyPlan, type DlKey } from "./dl-key.js";
import { readAgentHistory } from "./router.js";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The Free vs paid route line (ENG-940): words only, no tok/s numbers. */
export const FREE_SPEED_LINE = "Free runs on the standard route. Paid plans run on the faster route: https://dl.new/pricing";

/**
 * Whether the Free speed line is due: only for a Free plan, and at most once per UTC day.
 * Paid plans, missing plans and unparseable plans never see it.
 */
export function freeSpeedDue(plan: string | null | undefined, shownAt: string | undefined, now: Date): boolean {
  if (typeof plan !== "string" || plan.trim().toLowerCase() !== "free") return false;
  if (!shownAt) return true;
  const shown = new Date(shownAt);
  if (Number.isNaN(shown.getTime())) return true;
  return shown.toISOString().slice(0, 10) !== now.toISOString().slice(0, 10);
}

/**
 * The Free speed line for this key, or undefined when it isn't due. Reads the plan fresh from the
 * service (dlKeyPlan never throws, 2 s default timeout) and the last-shown time from agents.json.
 * Does not write the history: callers mark it after printing. Never throws.
 */
export async function freeSpeedLine(
  key: Pick<DlKey, "key" | "baseUrl">,
  deps: { fetch?: Fetch; timeoutMs?: number; historyPath?: string; now?: () => Date } = {},
): Promise<string | undefined> {
  try {
    const plan = await dlKeyPlan(key, { fetch: deps.fetch, timeoutMs: deps.timeoutMs });
    const history = await readAgentHistory(deps.historyPath);
    return freeSpeedDue(plan, history.freeSpeedShown, deps.now?.() ?? new Date()) ? FREE_SPEED_LINE : undefined;
  } catch {
    return undefined;
  }
}
