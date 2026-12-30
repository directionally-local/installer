import { directoryFor } from "./directory-rpc.js";
import { summarizeRollupUsage, VITALS_OBJECT_NAME, type RollupActiveDay, type RollupPerson, type RollupPersonDay } from "./vitals-usage.js";
import type { VitalsObject } from "./vitals-object.js";

const DAY_MS = 86_400_000;

/**
 * ENG-1131 / ENG-1180: the 10-minute tick's rollup writer. Reads the Directory's bounded rollup
 * fragments with ONE RPC (rollupUsageRows: person_daily rows, people rows and active days for the
 * last `days` UTC days), builds the light rollup (summarizeRollupUsage) and stores it in the
 * VITALS Durable Object (vitals-object.ts), off the Directory. GET /v1/admin/rollup-usage.json
 * serves that object, so the stats feed keeps working while adminReportsOff is on.
 *
 * Never touches the Directory's gate() or any other Directory RPC. Returns quietly when VITALS
 * is unbound (tests without it).
 */
export async function refreshRollupUsage(
  env: { DIRECTORY?: { getByName(name: string): unknown }; VITALS?: { getByName(name: string): VitalsObject } },
  now: number,
  adminIds: readonly number[],
  days = 28,
): Promise<void> {
  const vitals = env.VITALS?.getByName(VITALS_OBJECT_NAME);
  if (!vitals) return;
  if (!env.DIRECTORY) return;
  const startedAt = Date.now();
  const windowDays = Math.max(1, Math.floor(days));
  const today = Math.floor(now / DAY_MS);
  const sinceDay = today - windowDays + 1;
  const untilDay = today + 1;
  const sinceMs = sinceDay * DAY_MS;
  const untilMs = untilDay * DAY_MS;
  const directoryStub = directoryFor(env as never, "cron:rollup-usage", () => now) as unknown as {
    rollupUsageRows(input: { sinceMs: number; untilMs: number; sinceDay: number; untilDay: number }): Promise<{ rows: RollupPersonDay[]; people: RollupPerson[]; activeDays: RollupActiveDay[] }>;
  };
  const fragments = await directoryStub.rollupUsageRows({ sinceMs, untilMs, sinceDay, untilDay });
  const usage = summarizeRollupUsage({ now, days: windowDays, adminIds, rows: fragments.rows, people: fragments.people, activeDays: fragments.activeDays });
  await vitals.saveRollupUsage({ at: now, usage });
  console.log(`rollup usage refreshed: ${usage.daily.length} days, ${usage.weeklyActive.length} weeks in ${Math.max(0, Date.now() - startedAt)} ms`);
}
