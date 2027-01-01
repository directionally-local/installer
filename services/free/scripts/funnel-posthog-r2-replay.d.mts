export const DEFAULT_BUCKET: string;
export const DEFAULT_PACE_MS: number;
export const DEFAULT_BATCH_SIZE: number;
export const MAX_BATCH_SIZE: number;
export const RETRY_DELAY_MS: number;
export interface ReplayArgs {
  day: string;
  bucket: string;
  dryRun: boolean;
  paceMs: number;
  batchSize: number;
}
export function parseArgs(argv: readonly string[]): ReplayArgs;
export interface ReplayOptions {
  day: string;
  bucket?: string;
  accountId?: string;
  apiToken?: string;
  token?: string;
  dryRun?: boolean;
  batchSize?: number;
  paceMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  onProgress?: (line: string) => void;
}
export interface ReplayStats {
  day: string;
  bucket: string;
  objects: number;
  rows: number;
  events: number;
  identifies: number;
  duplicates: number;
  batches: number;
  sent: number;
  failedBatches: number;
  stopped?: string;
  dryRun: boolean;
}
export function runReplay(options: ReplayOptions): Promise<ReplayStats>;
