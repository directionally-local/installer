/**
 * ENG-1131 / ENG-1180: the light usage rollup the 10-minute tick builds and stores in the VITALS
 * Durable Object (vitals-object.ts), off the Directory DO. Pure types and helpers: no
 * cloudflare:workers import, so tests and the writer can use it directly.
 *
 * The rollup is the stats feed's source while adminReportsOff is on: the heavy admin report
 * reads answer 503 then, and GET /v1/admin/rollup-usage.json serves this object instead.
 */

export const VITALS_OBJECT_NAME = "vitals";

const DAY_MS = 86_400_000;

/** One UTC day of the rollup. date is yyyy-mm-dd (UTC). */
export interface RollupUsageDaily {
  date: string;
  activePeople: number;
  newSignups: number;
  activePeopleInclInternal: number;
  newSignupsInclInternal: number;
  requests: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  cachedShare: number;
  costUsd: number;
  errors: number;
}

/** One UTC week (Monday start) of the rollup. weekStart is the Monday's yyyy-mm-dd (UTC). */
export interface RollupUsageWeekly {
  weekStart: string;
  activePeople: number;
  activePeopleNotBlocked: number;
  activePeopleInclInternal: number;
  activePeopleInclInternalNotBlocked: number;
}

export interface RollupUsage {
  source: "rollup";
  generatedAt: string;
  from: string;
  to: string;
  daily: RollupUsageDaily[];
  weeklyActive: RollupUsageWeekly[];
}

/** One person_daily row (day = UTC day number = floor(ms / 86400000)). */
export interface RollupPersonDay {
  day: number;
  githubId: number;
  isAdmin: boolean;
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  costUsd: number;
  errors: number;
}

/** One people row (small: no email). */
export interface RollupPerson {
  githubId: number;
  admittedAt: number;
  admittedVia: string;
  status: string;
  login?: string;
}

/** One (day, githubId) with activity: person_daily UNION daily_activity WHERE events > 0. */
export interface RollupActiveDay {
  day: number;
  githubId: number;
}

/** Monday 00:00 UTC of the UTC day containing dayMs, as yyyy-mm-dd. */
export function weekStartIso(dayMs: number): string {
  const date = new Date(dayMs);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - sinceMonday)).toISOString().slice(0, 10);
}

function isoDayOfDayNumber(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isSyntheticLogin(login: string | undefined): boolean {
  return typeof login === "string" && login.endsWith("@synthetic.dl.new");
}

/**
 * Builds the rollup from the Directory's bounded fragments. Window: the last `days` UTC days
 * ending with now's UTC day (from = start of (today - days + 1) UTC day, to = now). daily has one
 * row per day in the window, oldest first; weeklyActive has every UTC week (Monday start) that
 * overlaps the window, oldest first.
 *
 * Exclusions (the "external" numbers): adminIds, any githubId with a person_daily row
 * isAdmin=true, any githubId whose people row has admittedVia === "admin", and any githubId whose
 * people.login ends with "@synthetic.dl.new". The *InclInternal numbers apply no exclusions.
 */
export function summarizeRollupUsage(input: {
  now: number;
  days: number;
  adminIds: readonly number[];
  rows: readonly RollupPersonDay[];
  people: readonly RollupPerson[];
  activeDays: readonly RollupActiveDay[];
}): RollupUsage {
  const days = Math.max(1, Math.floor(input.days));
  const today = Math.floor(input.now / DAY_MS);
  const firstDay = today - days + 1;
  const untilDay = today + 1;

  const adminIds = new Set<number>(input.adminIds);
  const peopleById = new Map<number, RollupPerson>();
  for (const person of input.people) peopleById.set(person.githubId, person);

  // Excluded from the external numbers: admins, admitted via admin, synthetic logins, and any
  // githubId with an is_admin person_daily row.
  const excluded = new Set<number>(adminIds);
  for (const person of input.people) {
    if (person.admittedVia === "admin" || isSyntheticLogin(person.login)) excluded.add(person.githubId);
  }
  for (const row of input.rows) {
    if (row.isAdmin) excluded.add(row.githubId);
  }
  const blocked = new Set<number>();
  for (const person of input.people) {
    if (person.status === "blocked") blocked.add(person.githubId);
  }

  // Distinct active github ids per day, and per week (Monday start day number).
  const activeByDay = new Map<number, Set<number>>();
  const activeByWeek = new Map<number, Set<number>>();
  for (const entry of input.activeDays) {
    if (entry.day < firstDay || entry.day >= untilDay) continue;
    let daySet = activeByDay.get(entry.day);
    if (!daySet) activeByDay.set(entry.day, (daySet = new Set()));
    daySet.add(entry.githubId);
    const weekStartDay = entry.day - ((entry.day + 3) % 7);
    let weekSet = activeByWeek.get(weekStartDay);
    if (!weekSet) activeByWeek.set(weekStartDay, (weekSet = new Set()));
    weekSet.add(entry.githubId);
  }

  // New sign-ups per UTC day (admitted_at in that day).
  const signupsByDay = new Map<number, { all: number; external: number }>();
  for (const person of input.people) {
    const day = Math.floor(person.admittedAt / DAY_MS);
    if (day < firstDay || day >= untilDay) continue;
    let counts = signupsByDay.get(day);
    if (!counts) signupsByDay.set(day, (counts = { all: 0, external: 0 }));
    counts.all += 1;
    if (!excluded.has(person.githubId)) counts.external += 1;
  }

  // Usage sums per day from the non-admin person_daily rows.
  const usageByDay = new Map<number, { requests: number; tokensIn: number; tokensCached: number; tokensOut: number; costUsd: number; errors: number }>();
  for (const row of input.rows) {
    if (row.isAdmin) continue;
    if (row.day < firstDay || row.day >= untilDay) continue;
    let sums = usageByDay.get(row.day);
    if (!sums) usageByDay.set(row.day, (sums = { requests: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0, costUsd: 0, errors: 0 }));
    sums.requests += row.requests;
    sums.tokensIn += row.promptTokens;
    sums.tokensCached += row.cachedTokens;
    sums.tokensOut += row.completionTokens;
    sums.costUsd += row.costUsd;
    sums.errors += row.errors;
  }

  const daily: RollupUsageDaily[] = [];
  for (let day = firstDay; day < untilDay; day += 1) {
    const active = activeByDay.get(day);
    let activePeople = 0;
    if (active) for (const githubId of active) if (!excluded.has(githubId)) activePeople += 1;
    const signups = signupsByDay.get(day);
    const sums = usageByDay.get(day);
    const tokensIn = sums?.tokensIn ?? 0;
    const tokensCached = sums?.tokensCached ?? 0;
    daily.push({
      date: isoDayOfDayNumber(day),
      activePeople,
      newSignups: signups?.external ?? 0,
      activePeopleInclInternal: active?.size ?? 0,
      newSignupsInclInternal: signups?.all ?? 0,
      requests: sums?.requests ?? 0,
      tokensIn,
      tokensCached,
      tokensOut: sums?.tokensOut ?? 0,
      cachedShare: tokensIn > 0 ? round(tokensCached / tokensIn, 4) : 0,
      costUsd: round(sums?.costUsd ?? 0, 2),
      errors: sums?.errors ?? 0,
    });
  }

  const weeklyActive: RollupUsageWeekly[] = [];
  for (const weekStartDay of [...activeByWeek.keys()].sort((a, b) => a - b)) {
    const active = activeByWeek.get(weekStartDay)!;
    let activePeople = 0;
    let activePeopleNotBlocked = 0;
    let activePeopleInclInternalNotBlocked = 0;
    for (const githubId of active) {
      const isBlocked = blocked.has(githubId);
      if (!isBlocked) activePeopleInclInternalNotBlocked += 1;
      if (excluded.has(githubId)) continue;
      activePeople += 1;
      if (!isBlocked) activePeopleNotBlocked += 1;
    }
    weeklyActive.push({
      weekStart: isoDayOfDayNumber(weekStartDay),
      activePeople,
      activePeopleNotBlocked,
      activePeopleInclInternal: active.size,
      activePeopleInclInternalNotBlocked,
    });
  }

  return {
    source: "rollup",
    generatedAt: new Date(input.now).toISOString(),
    from: new Date(firstDay * DAY_MS).toISOString(),
    to: new Date(input.now).toISOString(),
    daily,
    weeklyActive,
  };
}
