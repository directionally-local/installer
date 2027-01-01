export const PAGE_SIZE: number;
export const MAX_PAGE_SIZE: number;
export const MIN_INTERVAL_MS: number;
export function isOffPeak(date?: Date): boolean;
export function readAdminBearer(file: string, now?: number): string;
export interface BackfillArgs {
  apiBase: string;
  tokenFile: string;
  day: string;
  startAfterAt?: number;
  startAfterRowid?: number;
  pageSize: number;
  forceNow: boolean;
}
export function parseArgs(argv: readonly string[]): BackfillArgs;
export interface BackfillOptions {
  apiBase: string;
  bearer: string;
  day: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  startAfterAt?: number;
  startAfterRowid?: number;
  pageSize?: number;
  minIntervalMs?: number;
  forceNow?: boolean;
  onProgress?: (line: string) => void;
  offPeakCheck?: (() => boolean) | null;
}
export interface BackfillStats {
  day: string;
  pages: number;
  rows: number;
  events: number;
  skippedNoId: number;
  written: number;
  stopped?: string;
  cursor: { afterAt?: number; afterRowid?: number };
}
export function runBackfill(options: BackfillOptions): Promise<BackfillStats>;
