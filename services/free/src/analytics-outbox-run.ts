import { ANALYTICS_BATCH_SIZE, analyticsOutboxDrain, type DrainDeps, type DrainResult } from "./analytics-outbox.js";

export const ANALYTICS_RUN_MAX_BATCHES = 10;
export const ANALYTICS_RUN_MAX_DURATION_MS = 5_000;

export interface OutboxRunDeps extends Omit<DrainDeps, "limit"> {
  /** Bounds may be lowered, never raised above the alarm safety caps. */
  batchSize?: number;
  maxBatches?: number;
  maxDurationMs?: number;
}

export interface OutboxRunResult extends DrainResult {
  /** Single-pass drain calls, including an empty or failed pass. */
  batches: number;
}

function validateBound(name: string, value: number, cap: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > cap) {
    throw new RangeError(`analytics outbox: ${name} must be an integer between 1 and ${cap}`);
  }
}

/**
 * Bounded alarm-only orchestration. The single-pass drain still owns all ack, R2,
 * pruning and backoff behavior. The deadline is checked BETWEEN passes: an in-flight
 * pass is allowed to finish, even when it takes longer than the run budget.
 */
export async function analyticsOutboxRun(deps: OutboxRunDeps): Promise<OutboxRunResult> {
  const batchSize = deps.batchSize ?? ANALYTICS_BATCH_SIZE;
  const maxBatches = deps.maxBatches ?? ANALYTICS_RUN_MAX_BATCHES;
  const maxDurationMs = deps.maxDurationMs ?? ANALYTICS_RUN_MAX_DURATION_MS;
  validateBound("batchSize", batchSize, ANALYTICS_BATCH_SIZE);
  validateBound("maxBatches", maxBatches, ANALYTICS_RUN_MAX_BATCHES);
  validateBound("maxDurationMs", maxDurationMs, ANALYTICS_RUN_MAX_DURATION_MS);

  const result: OutboxRunResult = { sent: 0, r2: 0, deleted: 0, failed: false, batches: 0 };
  if (!deps.token) return result;
  const startedAt = deps.now();
  while (result.batches < maxBatches) {
    if (result.batches > 0 && deps.now() - startedAt >= maxDurationMs) break;
    const batch = await analyticsOutboxDrain({ ...deps, limit: batchSize });
    result.batches++;
    result.sent += batch.sent;
    result.r2 += batch.r2;
    result.deleted += batch.deleted;
    result.failed = batch.failed;
    if (batch.backoffMs !== undefined) result.backoffMs = batch.backoffMs;
    // Only a full successful delivery warrants another pass. R2 retries or pruning
    // alone are not delivery progress and must not spin on a deferred/empty queue.
    if (batch.failed || batch.sent === 0 || batch.sent < batchSize) break;
  }
  return result;
}
