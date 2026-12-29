import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { HEARTBEAT_MIN_INTERVAL_MS, type HeartbeatIncidentState, type HeartbeatRecord, type HeartbeatRefusals } from "./heartbeat.js";

/**
 * ENG-1204: the dl-test heartbeat's state, a tiny Durable Object of its own (binding HEARTBEAT,
 * class HeartbeatObject), NOT the Directory DO: the Directory is the hot-path object the ENG-1180
 * work pulled load off, and the watcher must keep working when the Directory is overloaded or
 * resetting.
 *
 * One row (id = 1) in one SQLite table: the last accepted beat (`record`, JSON HeartbeatRecord),
 * the open incident (`incident`, JSON HeartbeatIncidentState or NULL) and the refused beat POSTs
 * since that beat (`refusals`, JSON HeartbeatRefusals or NULL). The watcher and every beat hit
 * only this object.
 *
 *   storeBeat({at, record})    the 1-minute beat: 30 s floor between accepted beats; the new
 *                              record keeps the previous beat's checks as prevChecks; clears
 *                              the refusal counter.
 *   recordRefusedBeat({at})    a POST /admin/heartbeat refused for a bad credential (401): kept
 *                              in `refusals` only, never in `record` (Ash, ENG-1204 review): a
 *                              refused POST touches no clock, no prevChecks and no floor, so an
 *                              anonymous caller cannot suppress the silent alert or block real
 *                              beats. The watcher names the refusals in the silent alert.
 *   state()                    {record?, incident?, refusals?} for the watcher and GET /admin/heartbeat.
 *   saveIncident({incident})   writes the open incident, or NULL after a recovery.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS heartbeat (
     id       INTEGER PRIMARY KEY CHECK (id = 1),
     record   TEXT,
     incident TEXT,
     refusals TEXT
   )`,
];

export class HeartbeatObject extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO heartbeat (id, record, incident, refusals) VALUES (1, NULL, NULL, NULL)");
      // An object created before the refusals column existed (an earlier build): add it.
      const columns = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('heartbeat')").toArray();
      if (!columns.some((column) => column.name === "refusals")) this.ctx.storage.sql.exec("ALTER TABLE heartbeat ADD COLUMN refusals TEXT");
    });
  }

  /** The stored row's JSON values as objects (undefined when NULL or unparseable). */
  #row(): { record?: HeartbeatRecord; incident?: HeartbeatIncidentState; refusals?: HeartbeatRefusals } {
    const row = this.ctx.storage.sql.exec<{ record: string | null; incident: string | null; refusals: string | null }>("SELECT record, incident, refusals FROM heartbeat WHERE id = 1").toArray()[0];
    const parse = <T>(raw: string | null | undefined): T | undefined => {
      if (raw === null || raw === undefined) return undefined;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return undefined;
      }
    };
    const record = parse<HeartbeatRecord>(row?.record ?? null);
    const incident = parse<HeartbeatIncidentState>(row?.incident ?? null);
    const refusals = parse<HeartbeatRefusals>(row?.refusals ?? null);
    return { ...(record !== undefined ? { record } : {}), ...(incident !== undefined ? { incident } : {}), ...(refusals !== undefined ? { refusals } : {}) };
  }

  /**
   * Stores one accepted beat. A beat less than 30 s after the previous accepted one is ignored
   * (accepted false). The stored record keeps the previous beat's checks as `prevChecks`, for the
   * 2-consecutive-beats rule. The refusal counter resets: the credential works.
   */
  async storeBeat(input: { at: number; record: HeartbeatRecord }): Promise<{ accepted: boolean; previousReceivedAt?: number }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const previous = this.#row().record;
      if (previous && input.at - previous.receivedAt < HEARTBEAT_MIN_INTERVAL_MS) return { accepted: false, previousReceivedAt: previous.receivedAt };
      const next: HeartbeatRecord = { ...input.record, ...(previous ? { prevChecks: previous.checks } : {}) };
      sql.exec("UPDATE heartbeat SET record = ?, refusals = NULL WHERE id = 1", JSON.stringify(next));
      return { accepted: true, ...(previous ? { previousReceivedAt: previous.receivedAt } : {}) };
    });
  }

  /**
   * Counts a beat POST refused for a wrong or missing credential since the last accepted beat.
   * Never touches `record`: the silent clock runs from accepted beats only, so a refusal (any
   * anonymous caller can post one) cannot keep a dead box from alerting, and it never fills the
   * 30 s floor that would turn real beats away.
   */
  async recordRefusedBeat(input: { at: number; reason?: string }): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const previous = this.#row().refusals;
      const next: HeartbeatRefusals = {
        count: (previous?.count ?? 0) + 1,
        firstAt: previous?.firstAt ?? input.at,
        lastAt: input.at,
        reason: (input.reason || "beat refused: wrong or missing credential (401)").slice(0, 200),
      };
      sql.exec("UPDATE heartbeat SET refusals = ? WHERE id = 1", JSON.stringify(next));
    });
  }

  /** The last beat, the open incident and the refusals since the last beat (undefined when absent). */
  async state(): Promise<{ record?: HeartbeatRecord; incident?: HeartbeatIncidentState; refusals?: HeartbeatRefusals }> {
    return this.#row();
  }

  /** Saves the open incident, or clears it (null) after a recovery. */
  async saveIncident(input: { incident: HeartbeatIncidentState | null }): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE heartbeat SET incident = ? WHERE id = 1", input.incident === null ? null : JSON.stringify(input.incident));
  }
}
