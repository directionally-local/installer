import { directoryFor } from "./directory-rpc.js";
import { VITALS_OBJECT_NAME, type RollupUsage } from "./vitals-usage.js";
import type { VitalsObject } from "./vitals-object.js";

/** ENG-1131 (Ash review): the rollup refreshes at most once an hour, not every 10-minute tick. */
export const ROLLUP_REFRESH_INTERVAL_MS = 3_600_000;

/**
 * ENG-1131 / ENG-1180: the tick's rollup writer. Reads the Directory's rollup totals with ONE RPC
 * (rollupUsageSummary: the Directory counts in SQL over person_daily, people, internal_accounts
 * and the active days for the last `days` UTC days and returns only the day and week totals) and
 * stores them in the VITALS Durable Object (vitals-object.ts), off the Directory. GET
 * /v1/admin/rollup-usage.json serves that object, so the stats feed keeps working while
 * adminReportsOff is on.
 *
 * Throttled: when a rollup exists and is younger than ROLLUP_REFRESH_INTERVAL_MS (1 hour), the
 * tick returns without calling the Directory at all. Never touches the Directory's gate() or any
 * other Directory RPC. Returns quietly when VITALS is unbound (tests without it).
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
  const at = await vitals.rollupUsageAt();
  if (at !== null && now - at < ROLLUP_REFRESH_INTERVAL_MS) return;
  const startedAt = Date.now();
  const windowDays = Math.max(1, Math.floor(days));
  const directoryStub = directoryFor(env as never, "cron:rollup-usage", () => now) as unknown as {
    rollupUsageSummary(input: { now: number; days: number; adminIds: readonly number[] }): Promise<RollupUsage>;
  };
  const usage = await directoryStub.rollupUsageSummary({ now, days: windowDays, adminIds });
  await vitals.saveRollupUsage({ at: now, usage });
  console.log(`rollup usage refreshed: ${usage.daily.length} days, ${usage.weeklyActive.length} weeks in ${Math.max(0, Date.now() - startedAt)} ms`);
}
