/** Weeks run Monday 00:00 UTC to the next Monday, for allowances, spend and metrics. */

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

export function weekStart(now: number): number {
  const date = new Date(now);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - sinceMonday);
}

export function weekEnd(now: number): number {
  return weekStart(now) + WEEK_MS;
}

export function dayStart(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** "3d 4h", "5h 12m", "12m": the time until `at`. */
export function timeLeft(now: number, at: number): string {
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}
