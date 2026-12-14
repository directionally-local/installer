import { DAY_MS, isoDay } from "./week.js";

/**
 * A provider refusing a request (a 4xx other than 429: its content block, a malformed history it
 * won't read, a bad key), counted per UTC day, upstream, model, HTTP status, sanitised reason and
 * account (ENG-615). Counts only: `reason` is the identifier upstream-errors.ts keeps
 * (`error.code`/`error.type` when it is a plain identifier), never the provider's message, and no
 * request or answer text is stored. Unlike `refusals_daily` these rows keep the GitHub id, so an
 * account a provider keeps refusing can be seen; the CSV keeps counts, the admin JSON adds logins.
 */

/** Days of counts kept (same as the free tier's refusals). */
export const PROVIDER_REFUSALS_KEEP_DAYS = 120;

/** Refusals in one UTC day at which an account is shown in the digest and a review case is opened. */
export const PROVIDER_REFUSAL_ACCOUNT_THRESHOLD = 50;

/** Top accounts in the admin JSON. */
export const PROVIDER_REFUSAL_TOP_ACCOUNTS = 20;

/** One stored count: `day` is the UTC day number (ms / DAY_MS), `count` the requests. */
export interface ProviderRefusalRow {
  day: number;
  upstream: string;
  model: string;
  status: number;
  /** The provider's error code or type when it was a plain identifier; "" otherwise. Never its message. */
  reason: string;
  githubId: number;
  count: number;
}

/** A read row as the health CSV shows it: ISO day, and the distinct accounts behind it. */
export interface ProviderRefusalSummary {
  day: string;
  upstream: string;
  model: string;
  status: number;
  reason: string;
  requests: number;
  people: number;
}

/** An account in the admin JSON: login (null when the person is gone), requests, and the newest reason. */
export interface ProviderRefusalAccount {
  githubId: number;
  login: string | null;
  count: number;
  lastReason: string | null;
}

/** Rows grouped per day, upstream, model, status and reason, oldest first. */
export function summariseProviderRefusals(rows: readonly ProviderRefusalRow[]): ProviderRefusalSummary[] {
  const groups = new Map<string, { row: ProviderRefusalRow; requests: number; people: Set<number> }>();
  for (const row of rows) {
    const key = [row.day, row.upstream, row.model, row.status, row.reason].join("\u0000");
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { row, requests: 0, people: new Set() }));
    group.requests += row.count;
    if (row.githubId !== 0) group.people.add(row.githubId);
  }
  return [...groups.values()]
    .map(({ row, requests, people }) => ({
      day: isoDay(row.day * DAY_MS),
      upstream: row.upstream,
      model: row.model,
      status: row.status,
      reason: row.reason,
      requests,
      people: people.size,
    }))
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.upstream.localeCompare(b.upstream) ||
        a.model.localeCompare(b.model) ||
        a.status - b.status ||
        a.reason.localeCompare(b.reason),
    );
}
