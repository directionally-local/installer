/**
 * ENG-1237: the light activation + experiment-reach rollup, stored in the same off-Directory
 * VITALS Durable Object as the usage rollup (vitals-usage.ts) and served on the same route,
 * GET /v1/admin/rollup-usage.json, section `activation`, so the stats feed can quote it while
 * adminReportsOff is on and the heavy /admin/funnel report answer 503.
 *
 * Two questions, both per UTC day, counts only, no logins:
 *   - first request same day: of the external new sign-ups admitted that UTC day, how many made
 *     their first request that same UTC day (people.admitted_at and people.first_request_at).
 *   - experiment reach: external accounts assigned to each experiment arm that UTC day, from the
 *     assignment rows the experiment writes into funnel_events (a1_assigned, d1_assigned,
 *     r1_assigned, c1_assigned), deduped to the first row per account and arm.
 *
 * Built by the same hourly tick as the usage rollup (rollup-usage.ts) from one narrow Directory
 * RPC (rollupActivationSummary: SQL aggregates only, no per-account rows over the wire).
 */

export const ACTIVATION_ROLLUP_VERSION = 3;

/**
 * ENG-1237 (Ash 09:05 SGT, 1 Jan): referred sign-ups bucketed by the FRIEND'S sign-up day, so
 * the REF10 before/after (reward 100M -> 10M/side, live 26 Dec) is readable without the 28-day
 * window smearing the switch. Each day is date(referrals.at), the moment the friend signed in
 * with the code. Two definitions, kept as separate fields:
 *   ok:       referrals rows with outcome 'ok' (the dashboard's signups and referrals.csv; the
 *             pair's CURRENT outcome, so a pair that later turns same_network drops out).
 *   rewarded: ok rows that also have a referral_rewards row (friend made their first request and
 *             the reward was paid), on the friend's sign-up day, not referral_rewards.at.
 *             CAPPED per referrer: at most 3 rewarded friends each since the 26 Dec switch, 10
 *             before it (referralRewardMax) — part of what REF10 changed, so read `rewarded`
 *             with that cap in mind.
 * Starts at 18 Dec 2026 (so Amos has data from 19 Dec), i.e. EARLIER than the 28-day usage window
 * when that starts later; older days still carry their referred counts. Not filtered through the
 * external list: every ok row counts, as in the dashboard and the feed's all-time number.
 */
import { DAY_MS } from "./week.js";

export const REFERRED_SIGNUPS_START_DAY = Math.floor(Date.UTC(2026, 11, 18) / DAY_MS);

export interface ActivationReferredDay {
  /** UTC day, yyyy-mm-dd (= date(referrals.at)). */
  date: string;
  /** referrals rows with outcome 'ok' (current outcome) whose friend signed in that day. */
  ok: number;
  /** Of those, the ones with a referral_rewards row (reward paid; capped per referrer). */
  rewarded: number;
  /**
   * ENG-1237 (Amos 12:46 SGT): of the day's ok referred friends, how many made their first
   * request within 24h of sign-up (people.first_request_at between referrals.at and
   * referrals.at + 24h), split by whether the reward was paid. A referred friend with no first
   * request in that window did not activate.
   */
  firstRequest24h: { rewarded: number; notRewarded: number };
}

/** Funnel event that records an experiment arm assignment, and the props key holding the arm. */
export interface ActivationExperimentSpec {
  /** Funnel event name written when an account is assigned to the experiment. */
  event: string;
  /** props key on that row holding the arm ("treatment" | "control" | "held_out" | ...). */
  armKey: string;
}

/**
 * The experiments whose assignment rows exist in funnel_events today. D1 replaced A1, so both
 * are listed; a new experiment adds one line here (and its assignment row to funnel_events).
 */
export const ACTIVATION_EXPERIMENTS: readonly (ActivationExperimentSpec & { id: string })[] = [
  { id: "a1", event: "a1_assigned", armKey: "variant" },
  { id: "d1", event: "d1_assigned", armKey: "variant" },
  { id: "r1", event: "r1_assigned", armKey: "arm" },
  { id: "c1", event: "c1_assigned", armKey: "variant" },
];

/** One experiment's reach on one UTC day: assigned accounts per arm. */
export interface ActivationExperimentDay {
  id: string;
  assigned: Record<string, number>;
}

/** One UTC day of the activation rollup. date is yyyy-mm-dd (UTC). */
export interface ActivationRollupDaily {
  date: string;
  /** External new sign-ups admitted this UTC day (not blocked, not admin, not internal, not synthetic). */
  newSignupsNotBlocked: number;
  /** Of those, how many made their first request the same UTC day. */
  firstRequestSameDay: number;
  /** firstRequestSameDay / newSignupsNotBlocked, 4 places; 0 when no sign-ups. */
  firstRequestSameDayRate: number;
  /**
   * false on UTC days before ENG-88's first full day (3 Dec 2026 UTC; the funnel event log ENG-138
   * merged 05:56 UTC on 2 Dec); true from then on, so a day with sign-ups and no first requests
   * (firstRequestSameDay 0) is a real zero, not a missing record.
   */
  firstRequestRecorded: boolean;
  /** Arm reach per experiment; [] when no assignment rows fall on this day. */
  experiments: ActivationExperimentDay[];
}

export interface RollupActivation {
  source: "rollup";
  version: number;
  generatedAt: string;
  from: string;
  to: string;
  daily: ActivationRollupDaily[];
  /** The experiments this rollup reads; anything not listed here is not covered. */
  experiments: string[];
  /** Referred sign-ups by the friend's sign-up UTC day (referrals.at), from 18 Dec; see ActivationReferredDay. */
  referredSignupsBySignupDay?: ActivationReferredDay[];
  /** What a first request means here (so readers do not compare it with /admin/funnel's person_totals count). */
  definitions: {
    firstRequest: "people.first_request_at within the sign-up's UTC day";
    experimentReach: "distinct external accounts per arm per UTC day, first assignment row per account";
    referredSignupsBySignupDay?: string;
  };
}
