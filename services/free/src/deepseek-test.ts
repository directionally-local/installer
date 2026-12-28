/**
 * ENG-514: the 4-week Plus/Max no-weekly-DeepSeek-cap test (dark until the runtime setting is on).
 * The account's shadow meter records every request exactly as today. While eligible, an
 * experimental DeepSeek request is admitted without the DeepSeek per-model cap and without
 * drawing the shared converted budget; Hy4 and GLM keep their own caps and their full budget.
 * A per-account weekly guard in actual provider dollars ($9 Plus, $28 Max) latches the account
 * uncapped-off for the rest of the UTC week: the latch ends the uncapped path only, and usage
 * served uncapped stays exempt from the plan's normal meters and is never applied retroactively.
 */
import { readMeta, writeMeta, type MeterSql } from "./plan-meter.js";
import { BUDGET_UNITS, type PlanTier } from "./plans.js";
import { weekEnd, weekStart } from "./week.js";

export type DeepseekTestPlan = "plus" | "max";

// ENG-514 slice 2: the global stop-loss (stop-loss-object.ts). Kept here so both the coordinator
// and the tests can read them without loading the Durable Object module.
export const STOP_LOSS_STOP_USD = 400;
export const STOP_LOSS_HEADROOM_USD = 390;
export const STOP_LOSS_WEEKS = 4;
export const STOP_LOSS_HEARTBEAT_STALE_MS = 5 * 60_000;
export const STOP_LOSS_RESERVATION_TTL_MS = 15 * 60_000;

/** The per-account weekly guard, actual provider dollars (Sina, 10 Dec 2026). */
export const DEEPSEEK_TEST_GUARD_USD: Readonly<Record<DeepseekTestPlan, number>> = { plus: 9, max: 28 };

/**
 * Joe's approved copy (ENG-514, 13 Dec 2026), verbatim: never reworded, capitalised or
 * re-punctuated, and never "unlimited".
 */
export const DEEPSEEK_TEST_UNCAPPED_LINE = "deepseek: no weekly cap during this test. fair use applies, and heavy use can end the test early.";
export const DEEPSEEK_TEST_GUARD_LINE = "deepseek fair-use limit reached for this test. you're back on the standard weekly allowance until mon 00:00 UTC.";
export const DEEPSEEK_TEST_ENDED_LINE = "deepseek fair-use limit reached. this test has ended. you're back on the standard weekly allowance until mon 00:00 UTC.";

export const DEEPSEEK_TEST_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS deepseek_test_spend (
     week_start INTEGER PRIMARY KEY,
     usd        REAL NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS deepseek_test_usage (
     week_start INTEGER PRIMARY KEY,
     counted    INTEGER NOT NULL DEFAULT 0,
     units      INTEGER NOT NULL DEFAULT 0
   )`,
  // One row per guard fight this account had, with its time and the spend it latched at.
  `CREATE TABLE IF NOT EXISTS deepseek_test_events (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     at        INTEGER NOT NULL,
     type      TEXT NOT NULL,
     spend_usd REAL NOT NULL
   )`,
];

const LATCH_META = "deepseek_test_latch";

/** The test plan an account is eligible for, when the setting is on and it is Plus or Max. */
export function deepseekTestPlan(plan: PlanTier, on: boolean): DeepseekTestPlan | undefined {
  if (!on) return undefined;
  return plan === "plus" || plan === "max" ? plan : undefined;
}

/** The test state: the plan, its guard, and whether the account is uncapped right now. */
export function deepseekTestState(input: { plan: PlanTier; on: boolean; latchGuardUsd: number; spendUsd: number }): { plan: DeepseekTestPlan; guardUsd: number; uncapped: boolean } | undefined {
  const plan = deepseekTestPlan(input.plan, input.on);
  if (plan === undefined) return undefined;
  const guardUsd = DEEPSEEK_TEST_GUARD_USD[plan];
  const latchedForPlan = input.latchGuardUsd > 0 && guardUsd <= input.latchGuardUsd;
  return { plan, guardUsd, uncapped: input.spendUsd < guardUsd && !latchedForPlan };
}

/**
 * The counted tokens a week's experimental-DeepSeek draw exempts from the shared budget: the
 * stored budget units (counted × the asked model's rate × BUDGET_UNITS) back at counted tokens.
 * The one conversion every rebuilt meter uses, so the exemption is the same number everywhere.
 */
export function deepseekTestExemptCounted(units: number): number {
  return Math.max(0, units) / BUDGET_UNITS;
}

/**
 * ENG-1119: the week's experimental-DeepSeek usage that stays exempt from the plan's normal
 * meters after the guard latch. `budgetUnits` is in budget units of counted × asked rate for the
 * shared budget; `counted` is counted tokens for DeepSeek's own meter.
 */
export function deepseekTestExempt(state: { deepseekTestBudgetUnits?: number; deepseekTestCounted?: number }): { budgetUnits: number; counted: number } {
  return { budgetUnits: deepseekTestExemptCounted(state.deepseekTestBudgetUnits ?? 0), counted: Math.max(0, state.deepseekTestCounted ?? 0) };
}

/** The coordinator's public state, as the UI needs it (a subset of StopLossState). */
export interface DeepseekTestCoordinator {
  activatedAt: number | null;
  endsAt: number | null;
  tripped: boolean;
  tripReason: string | null;
}

export type DeepseekTestReason = "guard" | "stop_loss" | "ended" | "inactive" | null;

export interface DeepseekTestEffective {
  plan: DeepseekTestPlan;
  guardUsd: number;
  guardLatched: boolean;
  guardSpendUsd: number;
  /** The test window's end (from the coordinator's activation), or null before activation. */
  endsAt: number | null;
  /** True only while it is actually served uncapped: activated, inside the window, not tripped, under the guard. */
  uncapped: boolean;
  /** Why it is capped (or null while uncapped). */
  reason: DeepseekTestReason;
}

/**
 * The effective state for the UI and the pack paths: the account's own test state AND the global
 * coordinator's (activated, inside the 4-week window, not tripped). A test that is not activated,
 * tripped, or past its window reads capped, which is what the serving path does.
 */
export function deepseekTestEffective(input: { plan: PlanTier; on: boolean; latchGuardUsd: number; spendUsd: number; now: number; coordinator?: DeepseekTestCoordinator | undefined }): DeepseekTestEffective | undefined {
  const state = deepseekTestState(input);
  if (state === undefined) return undefined;
  const coordinator = input.coordinator;
  const activatedAt = coordinator?.activatedAt ?? null;
  const endsAt = coordinator?.endsAt ?? null;
  const tripped = coordinator?.tripped === true;
  const active = activatedAt !== null && input.now >= activatedAt && (endsAt === null || input.now < endsAt);
  const guardLatched = input.latchGuardUsd > 0 && state.guardUsd <= input.latchGuardUsd;
  const guardHit = guardLatched || input.spendUsd >= state.guardUsd;
  const uncapped = state.uncapped && active && !tripped;
  const reason: DeepseekTestReason = uncapped ? null : guardHit ? "guard" : tripped ? "stop_loss" : endsAt !== null && input.now >= endsAt ? "ended" : "inactive";
  return { plan: state.plan, guardUsd: state.guardUsd, guardLatched, guardSpendUsd: input.spendUsd, endsAt, uncapped, reason };
}

/** The line the test state carries (ENG-514): the uncapped line, the guard's, the ended one, or none. */
export function deepseekTestLine(effective: DeepseekTestEffective | undefined): string | null {
  if (effective === undefined) return null;
  if (effective.uncapped) return DEEPSEEK_TEST_UNCAPPED_LINE;
  if (effective.reason === "guard") return DEEPSEEK_TEST_GUARD_LINE;
  if (effective.reason === "stop_loss" || effective.reason === "ended") return DEEPSEEK_TEST_ENDED_LINE;
  return null;
}

/**
 * The state object the account and usage pages show while the test applies: a state and its
 * guard, never a sentinel allowance. `state` is "uncapped" only while the account is actually
 * served without the DeepSeek cap; `reason` says why when it is capped.
 */
export function deepseekCapStateView(effective: DeepseekTestEffective | undefined, now: number): {
  state: "uncapped" | "capped";
  plan: DeepseekTestPlan;
  guardUsd: number;
  guardLatched: boolean;
  reason: DeepseekTestReason;
  testEndsAt: string | null;
  resetsAt: string;
  notice: string | null;
} | null {
  if (effective === undefined) return null;
  return {
    state: effective.uncapped ? "uncapped" : "capped",
    plan: effective.plan,
    guardUsd: effective.guardUsd,
    guardLatched: effective.guardLatched,
    reason: effective.reason,
    testEndsAt: effective.endsAt === null ? null : new Date(effective.endsAt).toISOString(),
    resetsAt: new Date(weekEnd(now)).toISOString(),
    notice: deepseekTestLine(effective),
  };
}

export function addDeepseekTestSpend(sql: MeterSql, now: number, usd: number): void {
  if (!(usd > 0)) return;
  sql.exec("INSERT INTO deepseek_test_spend (week_start, usd) VALUES (?, ?) ON CONFLICT(week_start) DO UPDATE SET usd = usd + excluded.usd", weekStart(now), Math.max(0, usd));
}

export function deepseekTestSpendThisWeek(sql: MeterSql, now: number): number {
  return sql.exec<{ usd: number }>("SELECT usd FROM deepseek_test_spend WHERE week_start = ?", weekStart(now)).toArray()[0]?.usd ?? 0;
}

/** Records an experimental DeepSeek request's counted tokens and the shared-budget units it drew. */
export function addDeepseekTestUsage(sql: MeterSql, now: number, counted: number, units: number): void {
  if (!(counted > 0) && !(units > 0)) return;
  sql.exec(
    "INSERT INTO deepseek_test_usage (week_start, counted, units) VALUES (?, ?, ?) ON CONFLICT(week_start) DO UPDATE SET counted = counted + excluded.counted, units = units + excluded.units",
    weekStart(now),
    Math.max(0, Math.round(counted)),
    Math.max(0, Math.round(units)),
  );
}

export function deepseekTestUsageThisWeek(sql: MeterSql, now: number): { counted: number; units: number } {
  const row = sql.exec<{ counted: number; units: number }>("SELECT counted, units FROM deepseek_test_usage WHERE week_start = ?", weekStart(now)).toArray()[0];
  return { counted: row?.counted ?? 0, units: row?.units ?? 0 };
}

/** Latches the account back onto the shadow meter for this UTC week, at the guard it latched at. */
export function latchDeepseekTest(sql: MeterSql, now: number, guardUsd: number): void {
  const already = deepseekTestLatchGuard(sql, now);
  writeMeta(sql, LATCH_META, `${weekStart(now)}:${guardUsd}`);
  if (already !== guardUsd) sql.exec("INSERT INTO deepseek_test_events (at, type, spend_usd) VALUES (?, 'guard', ?)", now, guardUsd);
}

/** The guard the account latched at this UTC week (USD); 0 when not latched this week. */
export function deepseekTestLatchGuard(sql: MeterSql, now: number): number {
  const stored = readMeta(sql, LATCH_META);
  if (stored === undefined) return 0;
  const [week, guard] = stored.split(":");
  if (week !== String(weekStart(now))) return 0;
  const value = Number(guard);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function deepseekTestLatched(sql: MeterSql, now: number): boolean {
  return deepseekTestLatchGuard(sql, now) > 0;
}

export function clearDeepseekTestLatch(sql: MeterSql): void {
  writeMeta(sql, LATCH_META, undefined);
}
