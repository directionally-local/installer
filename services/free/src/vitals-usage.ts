/**
 * ENG-1131 / ENG-1180: the light usage rollup the hourly tick builds and stores in the VITALS
 * Durable Object (vitals-object.ts), off the Directory DO. Pure types and constants: no
 * cloudflare:workers import, so tests and the writer can use it directly.
 *
 * The rollup is the stats feed's source while adminReportsOff is on: the heavy admin report
 * reads answer 503 then, and GET /v1/admin/rollup-usage.json serves this object instead.
 */

import type { RollupActivation } from "./vitals-activation.js";

export const VITALS_OBJECT_NAME = "vitals";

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
  /**
   * ENG-1237: the activation + experiment-reach rollup, built by the same tick into the same
   * VITALS row and read by /v1/admin/rollup-usage.json. Absent on a rollup written before
   * ENG-1237 or when its read failed that hour (the usage half is still served).
   */
  activation?: RollupActivation;
}
