export const PAGE_SIZE: number;
export const MIN_INTERVAL_MS: number;
export interface BackfillArgs {
  apiBase: string;
  tokenFile: string;
  startAfterAt?: number;
  startAfterId?: string;
  dryRun: boolean;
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
  startAfterId?: string;
  pageSize?: number;
  minIntervalMs?: number;
  onProgress?: (line: string) => void;
}
export interface BackfillStats {
  pages: number;
  rows: number;
  events: number;
  identified: number;
  skippedNoId: number;
  sent: number;
  failedBatches: number;
  cursor: { afterAt?: number; afterId?: string };
}
export function runBackfill(options: BackfillOptions): Promise<BackfillStats>;
