import { directoryFor } from "./directory-rpc.js";
import { VITALS_OBJECT_NAME } from "./vitals-usage.js";
import {
  ERRORS_BACKFILL_DAYS_PER_TICK,
  ERRORS_CHUNK_MS,
  ERRORS_CHUNKS_PER_DAY,
  ERRORS_REFRESH_INTERVAL_MS,
  ERRORS_ROLLUP_VERSION,
  errorsDayDate,
  errorsDaySettled,
  errorsWindow,
  type ErrorsRollupChunk,
  type ErrorsRollupCombo,
  type ErrorsRollupDay,
  type RollupErrors,
} from "./vitals-errors.js";
import type { VitalsObject } from "./vitals-object.js";
import { DAY_MS } from "./week.js";

/**
 * ENG-1164: the errors rollup writer, run on the 10-minute tick (app.ts). It fills the VITALS
 * Durable Object (vitals-object.ts) by asking the Directory for bounded 6-hour slices of the raw
 * request log (rollupErrorsChunk: SQL aggregates over `requests`, one indexed range per call, no
 * gate() and no scan of the whole log). Each UTC day is read in at most 4 chunk RPCs, assembled
 * here and stored as one ErrorsRollupDay, so serving GET /v1/admin/rollup-errors.json never
 * touches the Directory and every Directory call stays small (well under 250 ms CPU).
 *
 * Work per tick: today is re-read (its current chunks only), a stored day that is not settled
 * yet is re-read, and up to ERRORS_BACKFILL_DAYS_PER_TICK missing past days in the 8-day window
 * are filled newest first. A day that fails keeps the previously stored copy and is retried on a
 * later tick. Returns quietly when VITALS is unbound (tests without it).
 */

interface ErrorsDirectoryStub {
  rollupErrorsChunk(input: { from: number; until: number }): Promise<ErrorsRollupChunk>;
}

function mergeCombo(map: Map<string, ErrorsRollupCombo>, combo: ErrorsRollupCombo): void {
  const key = `${combo.status}\u0000${combo.provider}\u0000${combo.model}`;
  const current = map.get(key);
  if (!current) {
    map.set(key, { status: combo.status, provider: combo.provider, model: combo.model, recovered: combo.recovered, final: combo.final, superseded: combo.superseded, upstreamErrors: combo.upstreamErrors });
    return;
  }
  current.recovered += combo.recovered;
  current.final += combo.final;
  current.superseded += combo.superseded;
  current.upstreamErrors += combo.upstreamErrors;
}

/** Reads one UTC day from its non-future 6-hour chunks (or until `now` for today) and builds its row. */
async function readErrorsDay(directoryStub: ErrorsDirectoryStub, day: number, now: number): Promise<ErrorsRollupDay> {
  const dayStart = day * DAY_MS;
  let requests = 0;
  let errors = 0;
  const combos = new Map<string, ErrorsRollupCombo>();
  for (let chunk = 0; chunk < ERRORS_CHUNKS_PER_DAY; chunk += 1) {
    const from = dayStart + chunk * ERRORS_CHUNK_MS;
    // Today is still being written: read only up to `now`, and skip chunks that have not started.
    if (from >= now) break;
    const until = Math.min(dayStart + (chunk + 1) * ERRORS_CHUNK_MS, now);
    if (until <= from) continue;
    const result = await directoryStub.rollupErrorsChunk({ from, until });
    requests += result.requests;
    errors += result.errors;
    for (const combo of result.combos) mergeCombo(combos, combo);
  }
  const sorted = [...combos.values()].sort((a, b) => a.status.localeCompare(b.status) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  let recovered = 0;
  let superseded = 0;
  let finalRequests = 0;
  for (const combo of sorted) {
    recovered += combo.recovered;
    superseded += combo.superseded;
    finalRequests += combo.final;
  }
  return {
    date: errorsDayDate(day),
    settled: errorsDaySettled(now, day),
    updatedAt: new Date(now).toISOString(),
    requests,
    errors,
    recovered,
    superseded,
    finalRequests,
    combos: sorted,
  };
}

const DEFINITIONS: RollupErrors["definitions"] = {
  request: "one provider attempt is one row in `requests`; all attempts of one request share github_id and at",
  recovered: "failed attempt whose request also wrote a status = 'ok' row (served by a later attempt or failover)",
  final: "the last row of a request that never wrote an ok row: the failure (or cancel) the client saw; one per failed request",
  superseded: "an earlier failed attempt of a request that also ended in a final failure",
  upstreamError: "failed rows of the combo with upstream_error = 1 (the provider failed); the rest are client cancels or closes (upstream_error = 0)",
};

export async function refreshRollupErrors(
  env: { DIRECTORY?: { getByName(name: string): unknown }; VITALS?: { getByName(name: string): VitalsObject } },
  now: number,
): Promise<void> {
  const vitals = env.VITALS?.getByName(VITALS_OBJECT_NAME);
  if (!vitals) return;
  if (!env.DIRECTORY) return;
  const lastAt = await vitals.rollupErrorsAt();
  if (lastAt !== null && now - lastAt < ERRORS_REFRESH_INTERVAL_MS) return;
  const startedAt = Date.now();
  const { today, firstDay, lastDay } = errorsWindow(now);
  // A rollup stored by an older version (ENG-1164 v2 adds upstreamErrors) is not reused: every
  // day in the window is rebuilt from the request log (today now, past days 2 per tick).
  const storedPrev = await vitals.rollupErrors();
  const prev = storedPrev !== null && storedPrev.version === ERRORS_ROLLUP_VERSION ? storedPrev : undefined;
  const byDate = new Map<string, ErrorsRollupDay>();
  const dayOfDate = (date: string): number => Math.floor(Date.parse(`${date}T00:00:00.000Z`) / DAY_MS);
  for (const day of prev?.days ?? []) {
    const number = dayOfDate(day.date);
    if (Number.isFinite(number) && number >= firstDay && number <= lastDay) byDate.set(day.date, day);
  }

  const directoryStub = directoryFor(env as never, "cron:rollup-errors", () => now) as unknown as ErrorsDirectoryStub;
  // A Worker on the new code talking to a Directory DO still on the old version (deploy switch):
  // skip quietly until the Directory answers with the method.
  if (typeof directoryStub.rollupErrorsChunk !== "function") return;

  const recompute: number[] = [today];
  for (const day of prev?.days ?? []) {
    const number = dayOfDate(day.date);
    if (number >= firstDay && number < today && !day.settled) recompute.push(number);
  }
  const missing: number[] = [];
  for (let day = today - 1; day >= firstDay; day -= 1) {
    if (!byDate.has(errorsDayDate(day))) missing.push(day);
  }
  const backfill = missing.slice(0, ERRORS_BACKFILL_DAYS_PER_TICK);

  let computed = 0;
  let failed = 0;
  for (const day of [...recompute, ...backfill]) {
    try {
      const next = await readErrorsDay(directoryStub, day, now);
      byDate.set(next.date, next);
      computed += 1;
    } catch (error) {
      failed += 1;
      console.error(`rollup errors: day ${errorsDayDate(day)} failed`, error instanceof Error ? error.name : "error");
    }
  }
  if (computed === 0 && !prev) return;
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const stored: RollupErrors = {
    source: "rollup",
    version: ERRORS_ROLLUP_VERSION,
    generatedAt: new Date(now).toISOString(),
    from: new Date(firstDay * DAY_MS).toISOString(),
    to: new Date(now).toISOString(),
    days,
    definitions: DEFINITIONS,
  };
  await vitals.saveRollupErrors({ at: now, errors: stored });
  console.log(
    `rollup errors refreshed: ${days.length} days (${computed} computed${failed ? `, ${failed} failed` : ""}) in ${Math.max(0, Date.now() - startedAt)} ms`,
  );
}
