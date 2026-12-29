import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { HEARTBEAT_AUTH_CHECK, HEARTBEAT_MIN_INTERVAL_MS, type HeartbeatIncidentState, type HeartbeatRecord } from "./heartbeat.js";

/**
 * ENG-1204: the dl-test heartbeat's state, a tiny Durable Object of its own (binding HEARTBEAT,
 * class HeartbeatObject), NOT the Directory DO: the Directory is the hot-path object the ENG-1180
 * work pulled load off, and the watcher must keep working when the Directory is overloaded or
 * resetting.
 *
 * One row (id = 1) in one SQLite table: the last accepted beat (`record`, JSON HeartbeatRecord)
 * and the open incident (`incident`, JSON HeartbeatIncidentState or NULL). The watcher and every
 * beat hit only this object.
 *
 *   storeBeat({at, record})    the 1-minute beat: 30 s floor between accepted beats; the new
 *                              record keeps the previous beat's checks as prevChecks.
 *   recordRefusal({at})        a POST /admin/heartbeat refused for a bad credential: the box is
 *                              alive but its beat was rejected. Stored as a beat whose only check
 *                              is `auth: false`, so 2 refusals alert "auth" (not "box down").
 *   state()                    {record?, incident?} for the watcher and GET /admin/heartbeat.
 *   saveIncident({incident})   writes the open incident, or NULL after a recovery.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS heartbeat (
     id       INTEGER PRIMARY KEY CHECK (id = 1),
     record   TEXT,
     incident TEXT
   )`,
];

export class HeartbeatObject extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO heartbeat (id, record, incident) VALUES (1, NULL, NULL)");
    });
  }

  /** The stored row's JSON values as objects (undefined when NULL or unparseable). */
  #row(): { record?: HeartbeatRecord; incident?: HeartbeatIncidentState } {
    const row = this.ctx.storage.sql.exec<{ record: string | null; incident: string | null }>("SELECT record, incident FROM heartbeat WHERE id = 1").toArray()[0];
    const parse = <T>(raw: string | null): T | undefined => {
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return undefined;
      }
    };
    const record = parse<HeartbeatRecord>(row?.record ?? null);
    const incident = parse<HeartbeatIncidentState>(row?.incident ?? null);
    return { ...(record !== undefined ? { record } : {}), ...(incident !== undefined ? { incident } : {}) };
  }

  /**
   * Stores one beat. A beat less than 30 s after the previous accepted one is ignored (accepted
   * false). The stored record keeps the previous beat's checks as `prevChecks`, for the
   * 2-consecutive-beats rule.
   */
  async storeBeat(input: { at: number; record: HeartbeatRecord }): Promise<{ accepted: boolean; previousReceivedAt?: number }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const previous = this.#row().record;
      if (previous && input.at - previous.receivedAt < HEARTBEAT_MIN_INTERVAL_MS) return { accepted: false, previousReceivedAt: previous.receivedAt };
      const next: HeartbeatRecord = { ...input.record, ...(previous ? { prevChecks: previous.checks } : {}) };
      sql.exec("UPDATE heartbeat SET record = ? WHERE id = 1", JSON.stringify(next));
      return { accepted: true, ...(previous ? { previousReceivedAt: previous.receivedAt } : {}) };
    });
  }

  /**
   * Records a beat POST refused for a wrong or missing credential: the box is still alive, so
   * this is a beat whose only check is `auth: false` (kept: the previous beat's checks, or the
   * previous refusal's, so 2 in a row read as failing `auth`). Same 30 s floor as storeBeat.
   */
  async recordRefusal(input: { at: number; reason?: string }): Promise<{ accepted: boolean }> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const previous = this.#row().record;
      if (previous && input.at - previous.receivedAt < HEARTBEAT_MIN_INTERVAL_MS) return { accepted: false };
      const refusal: HeartbeatRecord = {
        source: "unknown",
        receivedAt: input.at,
        clientTs: input.at,
        checks: { [HEARTBEAT_AUTH_CHECK]: false },
        ...(previous ? { prevChecks: previous.checks } : {}),
        detail: { [HEARTBEAT_AUTH_CHECK]: input.reason || "beat refused: wrong or missing credential (401)" },
      };
      sql.exec("UPDATE heartbeat SET record = ? WHERE id = 1", JSON.stringify(refusal));
      return { accepted: true };
    });
  }

  /** The last beat and the open incident (undefined when absent). */
  async state(): Promise<{ record?: HeartbeatRecord; incident?: HeartbeatIncidentState }> {
    return this.#row();
  }

  /** Saves the open incident, or clears it (null) after a recovery. */
  async saveIncident(input: { incident: HeartbeatIncidentState | null }): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE heartbeat SET incident = ? WHERE id = 1", input.incident === null ? null : JSON.stringify(input.incident));
  }
}
