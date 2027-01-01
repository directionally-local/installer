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

export const ACTIVATION_ROLLUP_VERSION = 1;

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
   * false when first_request_at was never recorded for any sign-up of that day (ENG-88: the
   * first_request_at write started later, so older days report 0 with recorded=false).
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
  /** What a first request means here (so readers do not compare it with /admin/funnel's person_totals count). */
  definitions: {
    firstRequest: "people.first_request_at within the sign-up's UTC day";
    experimentReach: "distinct external accounts per arm per UTC day, first assignment row per account";
  };
}
