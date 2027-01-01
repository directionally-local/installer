export const PAGE_SIZE: number;
export const MAX_PAGE_SIZE: number;
export const MIN_INTERVAL_MS: number;
export const OFF_PEAK_FIRST_UTC_HOUR: number;
export const OFF_PEAK_LAST_UTC_HOUR: number;
export function isOffPeak(date?: Date): boolean;
export interface BackfillArgs {
  apiBase: string;
  tokenFile: string;
  startAfterAt?: number;
  startAfterRowid?: number;
  dryRun: boolean;
  pageSize?: number;
  forceNow?: boolean;
}
export function parseArgs(argv: readonly string[]): BackfillArgs;
export function readAdminBearer(file: string, now?: number): string;
export interface BackfillOptions {
  apiBase: string;
  bearer: string;
  token: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  startAfterAt?: number;
  startAfterRowid?: number;
  pageSize?: number;
  minIntervalMs?: number;
  onProgress?: (line: string) => void;
  offPeakCheck?: (() => boolean) | null;
}
export interface BackfillStats {
  pages: number;
  rows: number;
  events: number;
  identified: number;
  skippedNoId: number;
  sent: number;
  failedBatches: number;
  stopped?: string;
  cursor: { afterAt?: number; afterRowid?: number };
}
export function runBackfill(options: BackfillOptions): Promise<BackfillStats>;
