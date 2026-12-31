/**
 * ENG-1226: alarm-driven drain of `analytics_outbox` (DirectoryObject) to PostHog /batch and an R2
 * copy. One event per uuid everywhere; rows are kept >= 14 days after ack.
 *
 * The network calls are plain `fetch` and `bucket.put` so the tests can stub them.
 */
import {
  ANALYTICS_DRAIN_RETRY_MS,
  analyticsBatchBody,
  analyticsR2Lines,
  type AnalyticsOutboxRow,
} from "./analytics-outbox.js";

export const POSTHOG_BATCH_URL = "https://us.i.posthog.com/batch/";
const BATCH_MAX_ROWS = 200;
const R2_PREFIX = "analytics-outbox/";

/** The DirectoryObject methods the drain needs; DirectoryObject satisfies this. */
export interface AnalyticsOutboxStore {
  analyticsOutboxDue(now: number, limit?: number): AnalyticsOutboxRow[];
  analyticsOutboxAck(uuids: readonly string[], now: number, r2Ok: boolean): void;
  analyticsOutboxNeedsR2(limit?: number): AnalyticsOutboxRow[];
  analyticsOutboxMarkR2(uuids: readonly string[], now: number): void;
  analyticsOutboxFail(uuids: readonly string[], now: number, delayMs: number): void;
  analyticsOutboxPrune(now: number, keepDays?: number): number;
  analyticsOutboxHasPending(): boolean;
}

export interface AnalyticsDrainEnv {
  POSTHOG_TOKEN?: string;
  ANALYTICS_R2?: { put(key: string, value: string | ArrayBuffer | Uint8Array): Promise<unknown> };
}

export interface Fetcher {
  (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ ok: boolean; status: number; text?: () => Promise<string> }>;
}

export interface DrainResult {
  sent: number;
  failed: number;
  r2Keys: string[];
  pruned: number;
  pending: boolean;
}

/**
 * One drain pass. PostHog first, then the R2 copy for the rows PostHog acked (if the copy fails
 * the rows stay acked with r2_ms NULL and the next pass writes the copy alone). A failed PostHog
 * batch backs off every row in it; nothing is ever acked without PostHog confirming it.
 */
export async function drainAnalyticsOutbox(
  store: AnalyticsOutboxStore,
  env: AnalyticsDrainEnv,
  now: number,
  fetchFn: Fetcher = fetch as unknown as Fetcher,
): Promise<DrainResult> {
  const out: DrainResult = { sent: 0, failed: 0, r2Keys: [], pruned: 0, pending: false };
  const token = (env.POSTHOG_TOKEN ?? "").trim();

  if (!token) {
    // No token yet (e.g. before the secret is set): leave rows queued, do not retry-loop.
    out.pending = store.analyticsOutboxHasPending();
    out.pruned = store.analyticsOutboxPrune(now);
    return out;
  }

  const due = store.analyticsOutboxDue(now, BATCH_MAX_ROWS);
  if (due.length > 0) {
    const body = JSON.stringify(analyticsBatchBody(token, due));
    let ok = false;
    try {
      const res = await fetchFn(POSTHOG_BATCH_URL, { method: "POST", headers: { "content-type": "application/json" }, body });
      ok = res.ok;
    } catch {
      ok = false;
    }
    const uuids = due.map((r) => r.uuid);
    if (ok) {
      const r2 = await writeR2(env, due);
      store.analyticsOutboxAck(uuids, now, r2.ok);
      out.sent = due.length;
      if (r2.key) out.r2Keys.push(r2.key);
    } else {
      const attempt = Math.max(...due.map((r) => rowAttempt(r)));
      const delay = ANALYTICS_DRAIN_RETRY_MS[Math.min(attempt, ANALYTICS_DRAIN_RETRY_MS.length - 1)] ?? 3_600_000;
      store.analyticsOutboxFail(uuids, now, delay);
      out.failed = due.length;
    }
  }

  // Any acked rows still missing their R2 copy (a previous pass wrote PostHog but not R2).
  const needR2 = store.analyticsOutboxNeedsR2(BATCH_MAX_ROWS);
  if (needR2.length > 0) {
    const r2 = await writeR2(env, needR2);
    if (r2.ok) {
      store.analyticsOutboxMarkR2(needR2.map((r) => r.uuid), now);
      if (r2.key) out.r2Keys.push(r2.key);
    }
  }

  out.pruned = store.analyticsOutboxPrune(now);
  out.pending = store.analyticsOutboxHasPending();
  return out;
}

function rowAttempt(row: AnalyticsOutboxRow): number {
  const a = row.attempts;
  return typeof a === "number" && a >= 0 ? a : 0;
}

async function writeR2(env: AnalyticsDrainEnv, rows: readonly AnalyticsOutboxRow[]): Promise<{ ok: boolean; key?: string }> {
  const bucket = env.ANALYTICS_R2;
  if (!bucket) return { ok: false };
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return { ok: true };
  const key = `${R2_PREFIX}${new Date(first.tsMs).toISOString().slice(0, 10)}/${String(first.seq).padStart(12, "0")}-${String(last.seq).padStart(12, "0")}-${first.uuid}.jsonl`;
  try {
    await bucket.put(key, analyticsR2Lines(rows));
    return { ok: true, key };
  } catch {
    return { ok: false };
  }
}
