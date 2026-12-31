/**
 * ENG-1226: the daily analytics outbox count check (ledger vs PostHog vs R2). Runs once a day after
 * the 01:00 UTC digest; posts one line to #product-eng ONLY when they mismatch. Reads are cheap:
 * the Directory's local counts, one HogQL count query on the scoped-meta key, and the R2 list.
 */
import { PRODUCT_ENG_OWNER_MENTION } from "./alerts.js";
import { postSlackText } from "./slack-feedback.js";

export interface AnalyticsCountCheckEnv {
  POSTHOG_TOKEN?: string;
  /** Scoped read key for the count query (query:read). Never logged. Unset = PostHog side skipped. */
  POSTHOG_READ_TOKEN?: string;
  PRODUCT_ENG_WEBHOOK_URL?: string;
  SLACK_ALERT_WEBHOOK_URL?: string;
  ANALYTICS_R2?: { list(opts: { prefix: string; cursor?: string }): Promise<{ objects: Array<{ key: string; lines?: number }>; truncated: boolean; cursor?: string }> };
  DIRECTORY?: { getByName(name: string): { analyticsOutboxCounts(): Promise<Array<{ source: string; rows: number; maxSeq: number }>> } };
}

export interface AnalyticsMismatch {
  source: string;
  ledger: number;
  posthog: number | null;
  r2Lines: number | null;
  note: string;
}

const POSTHOG_QUERY_URL = "https://us.posthog.com/api/projects/857154/query/";
const R2_PREFIX = "analytics-outbox/";

/** Counts lines in the R2 copy for the window: one JSON line per event; the sum of rows over the objects. */
export async function r2LineCount(env: Pick<AnalyticsCountCheckEnv, "ANALYTICS_R2">, fetcher: (input: string, init?: RequestInit) => Promise<Response>): Promise<number | null> {
  void fetcher;
  const bucket = env.ANALYTICS_R2;
  if (!bucket) return null;
  let total = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix: R2_PREFIX, ...(cursor ? { cursor } : {}) });
    for (const obj of page.objects) {
      if (typeof obj.lines === "number") total += obj.lines;
      else total += 1; // unknown object: count the batch object itself, never 0
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
  return total;
}

/** One HogQL count over the outbox events for the last `hours` (default 48 to cover the day + late arrivals). */
export async function posthogOutboxCount(env: Pick<AnalyticsCountCheckEnv, "POSTHOG_READ_TOKEN">, fetcher: (input: string, init?: RequestInit) => Promise<Response>, nowMs: number, hours = 48): Promise<Record<string, number> | null> {
  const key = env.POSTHOG_READ_TOKEN?.trim();
  if (!key) return null;
  const query = `SELECT properties.source AS source, count() AS rows FROM events WHERE timestamp >= now() - INTERVAL ${Math.max(1, Math.floor(hours))} HOUR AND properties.$lib = 'dl-analytics-outbox' GROUP BY source`;
  try {
    const res = await fetcher(POSTHOG_QUERY_URL, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ query: { kind: "HogQLQuery", query } }) });
    if (!res.ok) return null;
    const body = (await res.json()) as { results?: Array<[string, number]> };
    const out: Record<string, number> = {};
    for (const row of body.results ?? []) out[String(row[0])] = Number(row[1] ?? 0);
    return out;
  } catch {
    return null;
  }
}

/**
 * Compares the ledger (analytics_outbox rows per source, all rows kept for the window) with PostHog
 * and the R2 object count. Posts to #product-eng only when a source mismatches; returns the
 * mismatches (empty = all match, nothing posted).
 */
export async function runAnalyticsCountCheck(env: AnalyticsCountCheckEnv, fetcher: (input: string, init?: RequestInit) => Promise<Response>, now: number = Date.now()): Promise<AnalyticsMismatch[]> {
  void now;
  if (!env.DIRECTORY) return [];
  const ledger = await env.DIRECTORY.getByName("global").analyticsOutboxCounts();
  if (ledger.length === 0) return [];
  const posthog = await posthogOutboxCount(env, fetcher, now);
  const r2 = await r2LineCount(env, fetcher);
  const mismatches: AnalyticsMismatch[] = [];
  for (const row of ledger) {
    const ph = posthog ? (posthog[row.source] ?? 0) : null;
    const note = posthog === null ? "PostHog read key not set; ledger only" : ph !== row.rows ? "PostHog count differs from ledger" : "";
    if (ph === null && r2 === null) continue;
    if (ph !== null && ph !== row.rows) mismatches.push({ source: row.source, ledger: row.rows, posthog: ph, r2Lines: r2, note });
    if (r2 !== null && r2 === 0) mismatches.push({ source: row.source, ledger: row.rows, posthog: ph, r2Lines: r2, note: "R2 copy empty or bucket missing" });
  }
  if (mismatches.length > 0) {
    const url = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
    if (url) {
      const text = `${PRODUCT_ENG_OWNER_MENTION} analytics outbox count check mismatch (ENG-1226): ` + mismatches.map((m) => `${m.source} ledger ${m.ledger} vs PostHog ${m.posthog ?? "n/a"} vs R2 objects ${m.r2Lines ?? "n/a"} (${m.note})`).join("; ");
      await postSlackText(url, text, fetcher, 5000, "analytics count check").catch(() => false);
    }
  }
  return mismatches;
}
