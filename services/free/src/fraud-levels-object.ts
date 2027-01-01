/**
 * ENG-1230: the FraudLevelObject — a NEW Durable Object (not the Directory) holding the
 * append-only fraud classification of every account across 5 levels.
 *
 * One object, named "classification", holds every account's rows (a single-writer ledger makes
 * the append-only guarantee simple, and the table is small: one row per change). It never
 * reads or writes the Directory, and it never blocks, refunds or suspends anyone: it only
 * records a level. The scorer (fraud-scorer.ts) is pure; this object stores its rows and
 * returns them so the callers (Stripe webhooks, sign-ups, the admin release path) can emit
 * `fraud_level_changed` to the analytics outbox (Mateo's ENG-1226) and post a #product-eng
 * alert through the existing alerts webhook path.
 *
 * Methods (callable with `stub.setFraudLevel({...})` / `stub.fraudLevel(account)` etc.):
 *  - setFraudLevel({ accountId, level, prevLevel, reasons, setBy, at, accountType }): appends a row;
 *  - fraudLevel(accountId): the newest row (current level) or null;
 *  - fraudLevelHistory(accountId): every row, oldest first;
 *  - enqueueAlerts / pendingAlerts / claimAlert / acknowledgeAlert / releaseAlert: durable delivery.
 */
import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { acknowledgeFraudAlert, enqueueFraudAlerts, pendingFraudAlerts, releaseFraudAlert, appendFraudLevel, cardFingerprintAccounts, claimFraudAlert, currentFraudLevel, fraudLevelHistory, countByLevel, fraudWindowCounts, lastFraudAlertAt, pruneFraudSignals, recentFraudAlerts, recentFraudChanges, recordCardFingerprint, recordFraudSignal, FRAUD_LEVELS_SCHEMA, type FraudLevelChangeRow, type FraudSignalKind } from "./fraud-levels-store.js";
import type { FraudAlert, FraudLevel } from "./fraud-scorer.js";

export interface FraudLevelsEnv {
  /** #product-eng webhook for the 5-minute alerts (never logged). */
  PRODUCT_ENG_WEBHOOK_URL?: string;
  SLACK_ALERT_WEBHOOK_URL?: string;
}

export class FraudLevelObject extends DurableObject<FraudLevelsEnv> {
  constructor(ctx: DurableObjectState, env: FraudLevelsEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of FRAUD_LEVELS_SCHEMA) this.ctx.storage.sql.exec(statement);
    });
  }

  /** Appends one classification row; returns it with its id (the change id for the event uuid). */
  async setFraudLevel(input: { accountId: string; level: FraudLevel; prevLevel: FraudLevel; reasons: readonly string[]; setBy: string; at: number; accountType?: string | null }): Promise<FraudLevelChangeRow> {
    return appendFraudLevel(this.ctx.storage.sql, input);
  }

  /** The current (newest) classification of an account, or null. */
  async fraudLevel(accountId: string): Promise<FraudLevelChangeRow | null> {
    return currentFraudLevel(this.ctx.storage.sql, accountId) ?? null;
  }

  /** Every classification of an account, oldest first. */
  async fraudLevelHistory(accountId: string): Promise<FraudLevelChangeRow[]> {
    return fraudLevelHistory(this.ctx.storage.sql, accountId);
  }

  /** Records one alert-window signal (failed payment, CVC fail, small charge, card reuse, suspected). */
  async recordSignal(input: { kind: FraudSignalKind; ids: readonly string[]; amountUsd?: number | null; at: number }): Promise<void> {
    recordFraudSignal(this.ctx.storage.sql, input);
  }

  /** The signal counts of the window [start, end), pruned to the last 2 days. */
  async signalCounts(start: number, end: number): Promise<ReturnType<typeof fraudWindowCounts>> {
    pruneFraudSignals(this.ctx.storage.sql, end - 2 * 86_400_000);
    return fraudWindowCounts(this.ctx.storage.sql, start, end);
  }

  /** Records a card fingerprint hash for an account and returns the distinct accounts on that card (window). */
  async recordCardFingerprint(input: { fpHash: string; accountId: string; at: number; windowMs?: number }): Promise<number> {
    return recordCardFingerprint(this.ctx.storage.sql, input);
  }

  /** The accounts seen on a card fingerprint hash (for the reuse alert's ids). */
  async cardFingerprintAccounts(fpHash: string, at: number, windowMs?: number): Promise<string[]> {
    return cardFingerprintAccounts(this.ctx.storage.sql, fpHash, at, windowMs);
  }

  /** When the last alert of a kind was posted (ms), 0 when never (for the per-kind cooldown). */
  async lastAlertAt(kind: string): Promise<number> {
    return lastFraudAlertAt(this.ctx.storage.sql, kind);
  }

  /** Persist payloads independently of the expiring signal window and posted history. */
  async enqueueAlerts(alerts: FraudAlert[]): Promise<void> {
    enqueueFraudAlerts(this.ctx.storage.sql, alerts);
  }

  async pendingAlerts(): Promise<FraudAlert[]> {
    return pendingFraudAlerts(this.ctx.storage.sql);
  }

  /** Atomically check cooldown and reserve a bounded lease; no posted history is written. */
  async claimAlert(input: { key: string; at: number; cooldownMs: number }): Promise<string | null> {
    return this.ctx.storage.transactionSync(() => claimFraudAlert(this.ctx.storage.sql, input));
  }

  /** Commit successful delivery and remove the pending payload in the same transaction. */
  async acknowledgeAlert(input: { key: string; token: string; at: number }): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => acknowledgeFraudAlert(this.ctx.storage.sql, input));
  }

  async releaseAlert(input: { key: string; token: string }): Promise<void> {
    releaseFraudAlert(this.ctx.storage.sql, input);
  }

  /** The most recent classification changes (newest first; admin view, read-only). */
  async recentChanges(limit = 50): Promise<FraudLevelChangeRow[]> {
    return recentFraudChanges(this.ctx.storage.sql, limit);
  }

  /** The most recent alerts posted (newest first; admin view, read-only). */
  async recentAlerts(limit = 20): Promise<Array<{ key: string; kind: string; count: number; window_start: number; window_end: number; posted_at: number }>> {
    return recentFraudAlerts(this.ctx.storage.sql, limit);
  }

  /** How many accounts are currently at each level (admin view). */
  async levelCounts(): Promise<Record<string, number>> {
    return {
      legitimate: countByLevel(this.ctx.storage.sql, "legitimate"),
      likely_legitimate: countByLevel(this.ctx.storage.sql, "likely_legitimate"),
      ambiguous: countByLevel(this.ctx.storage.sql, "ambiguous"),
      suspected: countByLevel(this.ctx.storage.sql, "suspected"),
      confirmed: countByLevel(this.ctx.storage.sql, "confirmed"),
    };
  }
}
