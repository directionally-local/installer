/**
 * ENG-771: per-arm outcome counts for experiments A1 (the +30 minute nudge email) and R1 (the
 * tokens-left line). Assigned-account cohorts, counts only, no logins. Read by
 * GET /admin/experiments/outcomes.
 */

/**
 * dl 0.79.0 released 2026-12-10T11:18:25+08:00 = 03:18:25Z, the first dl with the R1 tokens-left
 * line; the r1=1 marker, so only clients that show the line get assigned, shipped in dl 0.80.0.
 */
export const R1_LINE_SHIPPED_AT = Date.UTC(2026, 11, 10, 3, 18, 25);

const DAY = 86_400_000;
const R1_MIN_MINOR = 79;

/** The part of Durable Object SQL storage used here (same style as funnel-events.ts). */
interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export interface A1Arm {
  assigned: number;
  d1: { eligible: number; firstRequest: number };
  h72: { eligible: number; firstRequest: number };
  unsub7d: { eligible: number; unsubscribed: number };
}

export interface R1Arm {
  assigned: number;
  shown: number;
  week1: { eligible: number; active: number };
}

/** ENG-951's activation nudge (nudge_d1): first request within 7 days of assignment, per arm. */
export interface D1Arm {
  assigned: number;
  d7: { eligible: number; firstRequest: number };
}

export interface ExperimentOutcomes {
  a1: { startsAt: string | null; arms: { treatment: A1Arm; control: A1Arm } };
  r1: { startsAt: string; arms: { treatment: R1Arm; control: R1Arm } };
  d1: { arms: { treatment: D1Arm; control: D1Arm } };
}

/** Parses a funnel row's props JSON; null when absent or not an object. */
export function parseProps(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

/** Parses an optional leading "v" and dotted numeric major.minor.patch; null when unparseable. */
export function parseVersion(version: string | null): ParsedVersion | null {
  if (version === null) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * Whether a reported dl version is at least 0.<minor>. Unknown or unparseable versions are kept
 * (true): r1_assigned is only written when the client sent r1=1, so only a version that parses
 * as below the line's release is excluded.
 */
export function versionAtLeast(version: string | null, minor: number): boolean {
  const parsed = parseVersion(version);
  if (parsed === null) return true;
  return parsed.major > 0 || (parsed.major === 0 && parsed.minor >= minor);
}

type Arm = "treatment" | "control";

interface CohortEntry {
  arm: Arm;
  assignedAt: number;
}

type CohortRow = {
  account: number;
  at: number;
  props: string | null;
};

function a1Cohort(sql: Sql): Map<number, CohortEntry> {
  const cohort = new Map<number, CohortEntry>();
  // Internal service accounts drop out, as in GET /admin/funnel's counts, so the arm totals add up
  // to the funnel's a1_assigned accounts.
  for (const row of sql
    .exec<CohortRow>(
      "SELECT account, at, props FROM funnel_events WHERE event = 'a1_assigned' AND account IS NOT NULL AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account) ORDER BY at, id",
    )
    .toArray()) {
    if (cohort.has(row.account)) continue;
    const variant = parseProps(row.props)?.variant;
    if (variant !== "treatment" && variant !== "control") continue;
    cohort.set(row.account, { arm: variant, assignedAt: row.at });
  }
  return cohort;
}

function d1Cohort(sql: Sql): Map<number, CohortEntry> {
  const cohort = new Map<number, CohortEntry>();
  // Internal service accounts drop out, as in GET /admin/funnel's counts.
  for (const row of sql
    .exec<CohortRow>(
      "SELECT account, at, props FROM funnel_events WHERE event = 'd1_assigned' AND account IS NOT NULL AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account) ORDER BY at, id",
    )
    .toArray()) {
    if (cohort.has(row.account)) continue;
    const variant = parseProps(row.props)?.variant;
    if (variant !== "treatment" && variant !== "control") continue;
    cohort.set(row.account, { arm: variant, assignedAt: row.at });
  }
  return cohort;
}

function r1Cohort(sql: Sql): Map<number, CohortEntry> {
  const cohort = new Map<number, CohortEntry>();
  for (const row of sql
    .exec<CohortRow>(
      "SELECT account, at, props FROM funnel_events WHERE event = 'r1_assigned' AND account IS NOT NULL AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account) ORDER BY at, id",
    )
    .toArray()) {
    if (cohort.has(row.account)) continue;
    const arm = parseProps(row.props)?.arm;
    if (arm !== "treatment" && arm !== "control") continue;
    cohort.set(row.account, { arm, assignedAt: row.at });
  }
  return cohort;
}

interface PersonFacts {
  first_request_at: number | null;
  email_stop: number | null;
  email_stop_at: number | null;
}

function peopleFacts(sql: Sql, accounts: number[]): Map<number, PersonFacts> {
  const facts = new Map<number, PersonFacts>();
  if (accounts.length === 0) return facts;
  const rows = sql
    .exec<{ github_id: number; first_request_at: number | null; email_stop: number | null; email_stop_at: number | null }>(
      "SELECT github_id, first_request_at, email_stop, email_stop_at FROM people WHERE github_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(accounts),
    )
    .toArray();
  for (const row of rows) {
    facts.set(row.github_id, { first_request_at: row.first_request_at, email_stop: row.email_stop, email_stop_at: row.email_stop_at });
  }
  return facts;
}

function dlVersions(sql: Sql, accounts: number[]): Map<number, string | null> {
  const versions = new Map<number, string | null>();
  if (accounts.length === 0) return versions;
  const rows = sql
    .exec<{ github_id: number; dl_version: string | null }>(
      "SELECT github_id, dl_version FROM agent_pick_people WHERE github_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(accounts),
    )
    .toArray();
  for (const row of rows) versions.set(row.github_id, row.dl_version);
  return versions;
}

function emptyA1Arm(): A1Arm {
  return { assigned: 0, d1: { eligible: 0, firstRequest: 0 }, h72: { eligible: 0, firstRequest: 0 }, unsub7d: { eligible: 0, unsubscribed: 0 } };
}

function emptyR1Arm(): R1Arm {
  return { assigned: 0, shown: 0, week1: { eligible: 0, active: 0 } };
}

function emptyD1Arm(): D1Arm {
  return { assigned: 0, d7: { eligible: 0, firstRequest: 0 } };
}

/** Per-arm outcome counts for experiments A1 and R1 (assigned-account cohorts; counts only). */
export function experimentOutcomes(sql: Sql, input: { now: number; nudgeStartsAt: number }): ExperimentOutcomes {
  const { now, nudgeStartsAt } = input;

  // A1: the nudge experiment's assigned accounts, deduped to the first row per account.
  const a1Arms: { treatment: A1Arm; control: A1Arm } = { treatment: emptyA1Arm(), control: emptyA1Arm() };
  const a1 = a1Cohort(sql);
  const facts = peopleFacts(sql, [...a1.keys()]);
  for (const [account, entry] of a1) {
    const arm = a1Arms[entry.arm];
    arm.assigned += 1;
    const fact = facts.get(account);
    const firstRequestAt = fact?.first_request_at ?? null;
    if (entry.assignedAt <= now - DAY) {
      arm.d1.eligible += 1;
      if (firstRequestAt !== null && firstRequestAt <= entry.assignedAt + DAY) arm.d1.firstRequest += 1;
    }
    if (entry.assignedAt <= now - 3 * DAY) {
      arm.h72.eligible += 1;
      if (firstRequestAt !== null && firstRequestAt <= entry.assignedAt + 3 * DAY) arm.h72.firstRequest += 1;
    }
    if (entry.assignedAt <= now - 7 * DAY) {
      arm.unsub7d.eligible += 1;
      const stopAt = fact?.email_stop_at ?? null;
      if (fact?.email_stop === 1 && stopAt !== null && stopAt >= entry.assignedAt && stopAt <= entry.assignedAt + 7 * DAY) arm.unsub7d.unsubscribed += 1;
    }
  }

  // R1: the tokens-left line's assigned accounts, deduped to the first row per account, then
  // filtered to clients whose reported dl version is not below 0.79 (unknown versions are kept).
  const r1Arms: { treatment: R1Arm; control: R1Arm } = { treatment: emptyR1Arm(), control: emptyR1Arm() };
  const r1 = r1Cohort(sql);
  const versions = dlVersions(sql, [...r1.keys()]);
  const kept = new Map<number, CohortEntry>();
  for (const [account, entry] of r1) {
    if (!versionAtLeast(versions.get(account) ?? null, R1_MIN_MINOR)) continue;
    kept.set(account, entry);
  }

  const shownSet = new Set<number>();
  for (const row of sql.exec<{ account: number }>("SELECT DISTINCT account FROM funnel_events WHERE event = 'r1_shown' AND account IS NOT NULL").toArray()) {
    shownSet.add(row.account);
  }

  const activeDays = new Map<number, Set<number>>();
  if (kept.size > 0) {
    let minDay = Infinity;
    let maxDay = -Infinity;
    for (const entry of kept.values()) {
      const day = Math.floor(entry.assignedAt / DAY);
      if (day < minDay) minDay = day;
      if (day > maxDay) maxDay = day;
    }
    const rows = sql
      .exec<{ github_id: number; day: number }>(
        "SELECT github_id, day FROM person_daily WHERE requests > 0 AND day >= ? AND day < ? AND github_id IN (SELECT value FROM json_each(?))",
        minDay,
        maxDay + 7,
        JSON.stringify([...kept.keys()]),
      )
      .toArray();
    for (const row of rows) {
      let days = activeDays.get(row.github_id);
      if (!days) {
        days = new Set<number>();
        activeDays.set(row.github_id, days);
      }
      days.add(row.day);
    }
  }

  for (const [account, entry] of kept) {
    const arm = r1Arms[entry.arm];
    arm.assigned += 1;
    if (shownSet.has(account)) arm.shown += 1;
    if (entry.assignedAt <= now - 7 * DAY) {
      arm.week1.eligible += 1;
      const startDay = Math.floor(entry.assignedAt / DAY);
      const days = activeDays.get(account);
      if (days) {
        for (let day = startDay; day <= startDay + 6; day++) {
          if (days.has(day)) {
            arm.week1.active += 1;
            break;
          }
        }
      }
    }
  }

  // D1: ENG-951's activation nudge, assigned 24 to 48 hours after sign-up with no first request;
  // the ticket's readout is first request within 7 days of assignment, exposed vs holdout.
  const d1Arms: { treatment: D1Arm; control: D1Arm } = { treatment: emptyD1Arm(), control: emptyD1Arm() };
  const d1 = d1Cohort(sql);
  const d1Facts = peopleFacts(sql, [...d1.keys()]);
  for (const [account, entry] of d1) {
    const arm = d1Arms[entry.arm];
    arm.assigned += 1;
    if (entry.assignedAt <= now - 7 * DAY) {
      arm.d7.eligible += 1;
      const firstRequestAt = d1Facts.get(account)?.first_request_at ?? null;
      if (firstRequestAt !== null && firstRequestAt <= entry.assignedAt + 7 * DAY) arm.d7.firstRequest += 1;
    }
  }

  return {
    a1: { startsAt: nudgeStartsAt > 0 ? new Date(nudgeStartsAt).toISOString() : null, arms: a1Arms },
    r1: { startsAt: new Date(R1_LINE_SHIPPED_AT).toISOString(), arms: r1Arms },
    d1: { arms: d1Arms },
  };
}
