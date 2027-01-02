export const DAY_MS: number;
export const MAX_DAYS: number;
export const MIN_INTERVAL_MS: number;
export function isOffPeak(date?: Date): boolean;
export function readAdminBearer(file: string, now?: number): string;
export interface BackfillArgs {
  apiBase: string;
  tokenFile: string;
  from: string;
  to: string;
  forceNow: boolean;
  cost: boolean;
}
export function parseArgs(argv: readonly string[]): BackfillArgs;
export interface BackfillOptions {
  apiBase: string;
  bearer: string;
  from: string;
  to: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  forceNow?: boolean;
  cost?: boolean;
  onProgress?: (line: string) => void;
  offPeakCheck?: (() => boolean) | null;
}
export interface BackfillStats {
  days: number;
  okDays: number;
  accounts: number;
  enqueued: number;
  requests: number;
  tokensReal: number;
  tokensCounted: number;
  costListNano: number;
  costBilledNano: number;
  costCreditNano: number;
  stopped?: string;
  lastDay?: string;
  nextDay?: string;
}
export function runBackfill(options: BackfillOptions): Promise<BackfillStats>;
