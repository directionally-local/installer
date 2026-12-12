import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { exportTables, importTables, type TableDump } from "../../shared/src/do-export.js";


/**
 * A sharded cache of names for admin listing. Never the source of truth: `NameObject`
 * updates its shard with an RPC call, and a failed update only means a stale listing.
 */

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
      // The audit days the name service has written (ENG-574), so the nightly export can list
      // them instead of guessing at 90 calendar days. `audit-<YYYY-MM-DD>` objects upsert their
      // day on their first append, so this never needs a migration.
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS audit_days (
           day TEXT PRIMARY KEY,
           at  INTEGER NOT NULL
         )`,
      );
      // Names whose shard write failed (ENG-574), kept on the `index-gaps` instance only. The
      // nightly export reports them in its header and exports the names anyway, so a stale index
      // never costs a name its backup.
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS index_gaps (
           name TEXT PRIMARY KEY,
           at   INTEGER NOT NULL
         )`,
      );
    });
  }

  /** The audit days written so far, oldest first. The backup export's `audit` list. */
  async auditDays(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ day: string }>("SELECT day FROM audit_days ORDER BY day").toArray().map((row) => row.day);
  }

  /** Records that a day's audit log exists. */
  async markAuditDay(day: string, at: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO audit_days (day, at) VALUES (?, ?) ON CONFLICT(day) DO NOTHING", day, at);
  }

  /** Names whose index update failed, oldest first. */
  async indexGaps(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM index_gaps ORDER BY name").toArray().map((row) => row.name);
  }

  /** Adds a name whose shard could not be updated, so the nightly export reports it. */
  async recordIndexGap(name: string, at: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO index_gaps (name, at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at", name, at);
  }

  /** Drops a name from the gap list once its shard write has succeeded. */
  async clearIndexGap(name: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM index_gaps WHERE name = ?", name);
  }

  /** Every table's rows, for the nightly backup (ENG-574). Read-only. */
  async exportData(): Promise<{ tables: TableDump }> {
    return { tables: exportTables(this.ctx.storage.sql) };
  }

  /** Replaces this index shard's contents with a backup's. Only reachable through `/__restore`. */
  async importData(input: { tables: TableDump }): Promise<{ tables: number; rows: number }> {
    return importTables(this.ctx.storage.sql, input.tables, (callback) => this.ctx.storage.transactionSync(callback));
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
