/**
 * Experiment A1: the +30 minute "no first request" nudge email (nudge_30), a 50/50 account
 * holdout. The arm is a pure function of the account number, so it is the same on every tick and
 * after a restart: sha256("a1:" + accountId), first byte even = treatment, odd = control. Nothing
 * is stored to remember it; the funnel's a1_assigned row records it for reporting.
 *
 * ENG-951's activation nudge (nudge_d1) uses the same 50/50 holdout under its own prefix,
 * sha256("d1:" + accountId), recorded as d1_assigned for reporting.
 */

export type NudgeVariant = "treatment" | "control";

/** The nudge goes 30 minutes after the account was made. */
export const NUDGE_AFTER_MS = 30 * 60_000;
/** ... inside a 10-minute window, so each account is due on exactly one 10-minute tick. */
export const NUDGE_WINDOW_MS = 10 * 60_000;

/** The account's arm: sha256("a1:" + accountId), first byte even = treatment, odd = control. */
export async function nudgeVariant(accountId: number): Promise<NudgeVariant> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`a1:${accountId}`)));
  return bytes[0]! % 2 === 0 ? "treatment" : "control";
}

/** ENG-951's activation nudge arm: sha256("d1:" + accountId), first byte even = treatment, odd = control. */
export async function d1NudgeVariant(accountId: number): Promise<NudgeVariant> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`d1:${accountId}`)));
  return bytes[0]! % 2 === 0 ? "treatment" : "control";
}
