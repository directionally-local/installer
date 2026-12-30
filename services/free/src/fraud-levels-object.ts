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
 *  - claimAlert({ key, kind, count, ids, windowStart, windowEnd, at }): dedupe for one alert post.
 */
import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { appendFraudLevel, claimFraudAlert, currentFraudLevel, fraudLevelHistory, countByLevel, FRAUD_LEVELS_SCHEMA, type FraudLevelChangeRow } from "./fraud-levels-store.js";
import type { FraudLevel } from "./fraud-scorer.js";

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

  /** Claims an alert key; true the first time only (so one alert per window bucket posts once). */
  async claimAlert(input: { key: string; kind: string; count: number; ids: readonly string[]; windowStart: number; windowEnd: number; at: number }): Promise<boolean> {
    return claimFraudAlert(this.ctx.storage.sql, input);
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
