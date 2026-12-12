import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { exportTables, importTables, type TableDump } from "../../shared/src/do-export.js";

/**
 * A sharded cache of names for admin listing. Never the source of truth: `NameObject`
 * updates its shard with an RPC call, and a failed update only means a stale listing.
 *
 * Two extra instances of this class hold the export's own bookkeeping (ENG-574): the days the
 * audit log has rows for (`audit-days`) and the names whose shard update failed (`index-gaps`).
 * Both are plain SQL tables created on every instance; only those two instances write them.
 */

/** The instance that lists the UTC days the audit log has rows for. */
export const AUDIT_DAYS_INSTANCE = "audit-days";
/** The instance that lists the names whose index shard update failed. */
export const INDEX_GAPS_INSTANCE = "index-gaps";

export interface IndexEntry {
  name: string;
  status: string;
  ownerKey: string;
  updatedAt: number;
}

interface EntryRow {
  name: string;
  status: string;
  owner_key: string;
  updated_at: number;
}

export class IndexObject extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS entries (
           name       TEXT PRIMARY KEY,
           status     TEXT NOT NULL,
           owner_key  TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         )`,
      );
      // The audit days the export enumerates (ENG-574). Only the `audit-days` instance writes it.
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS audit_days (
           day TEXT PRIMARY KEY,
           at  INTEGER NOT NULL
         )`,
      );
      // Names whose shard update failed, so the export can report them (ENG-574). Only the
      // `index-gaps` instance writes it.
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS index_gaps (
           name TEXT PRIMARY KEY,
           at   INTEGER NOT NULL
         )`,
      );
    });
  }

  /** Every table's rows, for the export (ENG-574). Read-only. */
  async exportData(): Promise<{ tables: TableDump }> {
    return { tables: exportTables(this.ctx.storage.sql) };
  }

  /** Replaces this index shard's contents with a backup's. Only reachable through `/__restore`. */
  async importData(input: { tables: TableDump }): Promise<{ tables: number; rows: number }> {
    return importTables(this.ctx.storage.sql, input.tables, (callback) => this.ctx.storage.transactionSync(callback));
  }

  /** Records that the audit log has rows for `day` (`YYYY-MM-DD`). Idempotent. */
  async recordDay(day: string, at: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO audit_days (day, at) VALUES (?, ?) ON CONFLICT(day) DO NOTHING", day, at);
  }

  /** Every day the audit log has rows for, oldest first. */
  async listDays(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ day: string }>("SELECT day FROM audit_days ORDER BY day").toArray().map((row) => row.day);
  }

  /** Records that `name`'s shard update failed. Idempotent; the latest failure wins. */
  async addGap(name: string, at: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO index_gaps (name, at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at", name, at);
  }

  /** Every name whose shard update failed, in name order. */
  async listGaps(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM index_gaps ORDER BY name").toArray().map((row) => row.name);
  }

  /** Clears a name's gap after its shard update succeeds. */
  async removeGap(name: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM index_gaps WHERE name = ?", name);
  }

  async upsert(entry: IndexEntry): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO entries (name, status, owner_key, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         status = excluded.status,
         owner_key = excluded.owner_key,
         updated_at = excluded.updated_at`,
      entry.name,
      entry.status,
      entry.ownerKey,
      entry.updatedAt,
    );
  }

  async remove(name: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM entries WHERE name = ?", name);
  }

  /** Names after `cursor`, in name order. The cursor is the last name of the previous page. */
  async list(cursor: string | undefined, limit: number): Promise<{ entries: IndexEntry[]; cursor?: string }> {
    const size = Math.min(Math.max(1, limit), 200);
    const rows = cursor
      ? this.ctx.storage.sql.exec<EntryRow>("SELECT * FROM entries WHERE name > ? ORDER BY name LIMIT ?", cursor, size + 1).toArray()
      : this.ctx.storage.sql.exec<EntryRow>("SELECT * FROM entries ORDER BY name LIMIT ?", size + 1).toArray();
    const page = rows.slice(0, size);
    const last = page[page.length - 1];
    return {
      entries: page.map((row) => ({ name: row.name, status: row.status, ownerKey: row.owner_key, updatedAt: row.updated_at })),
      ...(rows.length > size && last ? { cursor: last.name } : {}),
    };
  }
}
