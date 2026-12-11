import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { exportTables, importTables, type TableDump } from "../../shared/src/do-export.js";

/** The last successful export's size, from the `backup-state` index instance's `backup_state` row. */
export interface IndexBackupState {
  /** The SGT date of the run (`YYYY-MM-DD`). */
  sgtDate: string;
  names: number;
  /** The uploaded file's size in bytes. */
  bytes: number;
  /** The gzip size (the size gate's measure). */
  compressedBytes: number;
  /** When the upload finished. */
  at: number;
}

interface IndexBackupStateRow {
  id: number;
  sgt_date: string;
  names: number;
  bytes: number;
  compressed_bytes: number;
  at: number;
}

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
      // The backup's own state row (ENG-574). Created on every instance; only the
      // `backup-state` instance (backup.ts) writes it. No migration.
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS backup_state (
           id               INTEGER PRIMARY KEY CHECK (id = 1),
           sgt_date         TEXT NOT NULL,
           names            INTEGER NOT NULL,
           bytes            INTEGER NOT NULL,
           compressed_bytes INTEGER NOT NULL DEFAULT 0,
           at               INTEGER NOT NULL
         )`,
      );
    });
  }

  /** Every table's rows, for the nightly backup (ENG-574). Read-only. */
  async exportData(): Promise<{ tables: TableDump }> {
    return { tables: exportTables(this.ctx.storage.sql) };
  }

  /** Replaces this index shard's contents with a backup's. Only reachable through `/__restore`. */
  async importData(input: { tables: TableDump }): Promise<{ tables: number; rows: number }> {
    return importTables(this.ctx.storage.sql, input.tables, (callback) => this.ctx.storage.transactionSync(callback));
  }

  /** The last successful export's count and size, for the nightly size gate. */
  async backupState(): Promise<IndexBackupState | undefined> {
    const row = this.ctx.storage.sql.exec<IndexBackupStateRow>("SELECT * FROM backup_state WHERE id = 1").toArray()[0];
    return row ? { sgtDate: row.sgt_date, names: row.names, bytes: row.bytes, compressedBytes: row.compressed_bytes, at: row.at } : undefined;
  }

  /** Records a successful export, after its upload lands. */
  async recordBackupState(input: IndexBackupState): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO backup_state (id, sgt_date, names, bytes, compressed_bytes, at) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         sgt_date = excluded.sgt_date,
         names = excluded.names,
         bytes = excluded.bytes,
         compressed_bytes = excluded.compressed_bytes,
         at = excluded.at`,
      input.sgtDate,
      input.names,
      input.bytes,
      input.compressedBytes,
      input.at,
    );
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
