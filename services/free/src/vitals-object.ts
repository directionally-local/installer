import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import type { RollupUsage } from "./vitals-usage.js";
import type { RollupErrors } from "./vitals-errors.js";

/**
 * ENG-1131 / ENG-1180: the light usage rollup's storage, a tiny Durable Object of its own
 * (binding VITALS, class VitalsObject), NOT the Directory DO. The tick writes the rollup here
 * at most once an hour (rollup-usage.ts) and GET /v1/admin/rollup-usage.json reads it, so the
 * stats feed keeps working while adminReportsOff is on and the heavy admin report reads answer
 * 503.
 *
 * One row (id = 1) in one SQLite table: generated_at (epoch ms) and body (JSON RollupUsage).
 *
 *   saveRollupUsage({at, usage})  INSERT OR REPLACE row 1.
 *   rollupUsage()                 the stored RollupUsage, or null when absent/unparseable.
 *   rollupUsageAt()               the stored generated_at (epoch ms), or null when absent.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rollup_usage (
     id           INTEGER PRIMARY KEY CHECK (id = 1),
     generated_at INTEGER NOT NULL,
     body         TEXT NOT NULL
   )`,
  // ENG-1164: the daily errors rollup, its own row so its refresh never rewrites the usage rollup.
  `CREATE TABLE IF NOT EXISTS rollup_errors (
     id           INTEGER PRIMARY KEY CHECK (id = 1),
     generated_at INTEGER NOT NULL,
     body         TEXT NOT NULL
   )`,
];

export class VitalsObject extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    });
  }

  /** Stores the rollup (row id = 1). */
  async saveRollupUsage(input: { at: number; usage: RollupUsage }): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO rollup_usage (id, generated_at, body) VALUES (1, ?, ?)",
      input.at,
      JSON.stringify(input.usage),
    );
  }

  /** The stored rollup, or null when absent or unparseable. Never touches the Directory. */
  async rollupUsage(): Promise<RollupUsage | null> {
    const row = this.ctx.storage.sql.exec<{ body: string }>("SELECT body FROM rollup_usage WHERE id = 1").toArray()[0];
    if (!row) return null;
    try {
      return JSON.parse(row.body) as RollupUsage;
    } catch {
      return null;
    }
  }

  /** The stored rollup's generated_at (epoch ms), or null when absent. Never loads the body. */
  async rollupUsageAt(): Promise<number | null> {
    const row = this.ctx.storage.sql.exec<{ generated_at: number }>("SELECT generated_at FROM rollup_usage WHERE id = 1").toArray()[0];
    return row ? row.generated_at : null;
  }

  /** Stores the errors rollup (row id = 1). ENG-1164. */
  async saveRollupErrors(input: { at: number; errors: RollupErrors }): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO rollup_errors (id, generated_at, body) VALUES (1, ?, ?)",
      input.at,
      JSON.stringify(input.errors),
    );
  }

  /** The stored errors rollup, or null when absent or unparseable. Never touches the Directory. */
  async rollupErrors(): Promise<RollupErrors | null> {
    const row = this.ctx.storage.sql.exec<{ body: string }>("SELECT body FROM rollup_errors WHERE id = 1").toArray()[0];
    if (!row) return null;
    try {
      return JSON.parse(row.body) as RollupErrors;
    } catch {
      return null;
    }
  }

  /** The stored errors rollup's generated_at (epoch ms), or null when absent. Never loads the body. */
  async rollupErrorsAt(): Promise<number | null> {
    const row = this.ctx.storage.sql.exec<{ generated_at: number }>("SELECT generated_at FROM rollup_errors WHERE id = 1").toArray()[0];
    return row ? row.generated_at : null;
  }
}
