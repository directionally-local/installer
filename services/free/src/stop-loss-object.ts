import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { DAY_MS, weekStart } from "./week.js";
import { STOP_LOSS_HEADROOM_USD, STOP_LOSS_HEARTBEAT_STALE_MS, STOP_LOSS_RESERVATION_TTL_MS, STOP_LOSS_STOP_USD, STOP_LOSS_WEEKS } from "./deepseek-test.js";

/**
 * ENG-514 slice 2: the global stop-loss of the 4-week uncapped-DeepSeek test (Sina chose B on
 * 12 Dec: only the uncapped Plus/Max cohort's incremental spend, actual - shadow, per week).
 * One object, named "deepseek-test", holds durable reservations and settlements:
 *
 * - Before an uncapped attempt is admitted its estimated max cost is reserved here.
 * - Uncapped attempts stop being admitted once settled + reserved >= $390 (headroom).
 * - A settlement that takes the week past $400 latches the object: no further uncapped request
 *   is admitted until Sina re-enables it, across restarts and across Mondays.
 * - Admin rollback and the 4-week end latch it too; an alarm fires at the end with no traffic.
 * - The first trip, a manual rollback and the end each post one line to #growth and #product-eng,
 *   deduplicated per event.
 *
 * A request whose account reservation ended up capped (the per-account $9/$28 guard latched
 * between routing and the reservation) releases its coordinator reservation instead of settling
 * it, so capped traffic never counts toward the cohort's stop-loss.
 */

export interface StopLossEnv {
  GROWTH_WEBHOOK_URL?: string;
  /** The #product-eng webhook; when unset, the routing-safety webhook (also #product-eng). */
  PRODUCT_ENG_WEBHOOK_URL?: string;
  SLACK_ALERT_WEBHOOK_URL?: string;
}

export type StopLossReason = "cap" | "rollback" | "ended";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS state (
     id           INTEGER PRIMARY KEY CHECK (id = 1),
     activated_at INTEGER,
     ends_at      INTEGER,
     tripped_at   INTEGER,
     trip_reason  TEXT,
     heartbeat_at INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS reservations (
     id           TEXT PRIMARY KEY,
     account      INTEGER NOT NULL,
     plan         TEXT NOT NULL,
     estimate_usd REAL NOT NULL,
     week_start   INTEGER NOT NULL,
     created_at   INTEGER NOT NULL,
     expires_at   INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS settled (
     week_start      INTEGER PRIMARY KEY,
     incremental_usd REAL NOT NULL DEFAULT 0,
     attempts        INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS cohort (
     week_start INTEGER NOT NULL,
     account    INTEGER NOT NULL,
     first_at   INTEGER NOT NULL,
     PRIMARY KEY (week_start, account)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS settled_ids (
     id TEXT PRIMARY KEY,
     at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS events (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     type       TEXT NOT NULL,
     key        TEXT UNIQUE,
     at         INTEGER NOT NULL,
     week_start INTEGER,
     account    INTEGER,
     reason     TEXT,
     detail     TEXT
   )`,
];

export interface StopLossState {
  activatedAt: number | null;
  endsAt: number | null;
  tripped: boolean;
  tripReason: string | null;
  tripAt: number | null;
  weekStart: number;
  settledUsd: number;
  reservedUsd: number;
  stopUsd: number;
  headroomUsd: number;
  heartbeatAt: number | null;
  accounts: number;
}

export type AdmitResult = { ok: true; id: string } | { ok: false; reason: "tripped" | "ended" | "inactive" | "headroom" | "stale" | "unavailable" };

export class StopLossObject extends DurableObject<StopLossEnv> {
  constructor(ctx: DurableObjectState, env: StopLossEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    });
  }

  /** The state row, created on first use. */
  #row(now: number): { activated_at: number | null; ends_at: number | null; tripped_at: number | null; trip_reason: string | null; heartbeat_at: number | null } {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ activated_at: number | null; ends_at: number | null; tripped_at: number | null; trip_reason: string | null; heartbeat_at: number | null }>("SELECT activated_at, ends_at, tripped_at, trip_reason, heartbeat_at FROM state WHERE id = 1").toArray()[0];
    if (row) return row;
    sql.exec("INSERT INTO state (id, activated_at, ends_at, tripped_at, trip_reason, heartbeat_at) VALUES (1, NULL, NULL, NULL, NULL, ?)", now);
    return { activated_at: null, ends_at: null, tripped_at: null, trip_reason: null, heartbeat_at: now };
  }

  #beat(now: number): void {
    this.ctx.storage.sql.exec("UPDATE state SET heartbeat_at = ? WHERE id = 1", now);
  }

  /** Arms the next heartbeat; never later than the test's end when that is sooner. */
  async #arm(now: number): Promise<void> {
    const row = this.#row(now);
    const next = row.ends_at !== null && row.ends_at > now ? Math.min(now + 60_000, row.ends_at) : now + 60_000;
    await this.ctx.storage.setAlarm(next);
  }

  /** Drops reservations past their TTL (their spend, if any, is settled by id later). */
  #expire(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM settled_ids WHERE at < ?", now - 35 * DAY_MS);
  }

  #set(now: number): StopLossState {
    this.#expire(now);
    const row = this.#row(now);
    const sql = this.ctx.storage.sql;
    const week = weekStart(now);
    const settled = sql.exec<{ incremental_usd: number }>("SELECT incremental_usd FROM settled WHERE week_start = ?", week).toArray()[0]?.incremental_usd ?? 0;
    const reserved = sql.exec<{ usd: number | null }>("SELECT SUM(estimate_usd) AS usd FROM reservations WHERE week_start = ?", week).toArray()[0]?.usd ?? 0;
    const accounts = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cohort WHERE week_start = ?", week).toArray()[0]?.n ?? 0;
    return {
      activatedAt: row.activated_at,
      endsAt: row.ends_at,
      tripped: row.tripped_at !== null,
      tripReason: row.trip_reason,
      tripAt: row.tripped_at,
      weekStart: week,
      settledUsd: settled,
      reservedUsd: reserved,
      stopUsd: STOP_LOSS_STOP_USD,
      headroomUsd: STOP_LOSS_HEADROOM_USD,
      heartbeatAt: row.heartbeat_at,
      accounts,
    };
  }

  /**
   * Reserves an uncapped attempt's estimated max cost. Refused when the test is latched or over,
   * when the coordinator's heartbeat is stale with work in flight, or once settled + reserved
   * reaches the headroom (which trips it). `stopUsd`/`headroomUsd` default to the real figures;
   * only tests pass others.
   */
  async admit(input: { account: number; plan: string; estimateUsd: number; now: number; stopUsd?: number; headroomUsd?: number }): Promise<AdmitResult> {
    const { now } = input;
    const stopUsd = input.stopUsd ?? STOP_LOSS_STOP_USD;
    const headroomUsd = input.headroomUsd ?? STOP_LOSS_HEADROOM_USD;
    let row = this.#row(now);
    if (row.tripped_at !== null) {
      this.#beat(now);
      await this.#arm(now);
      return { ok: false, reason: "tripped" };
    }
    this.#expire(now);
    const live = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM reservations WHERE expires_at > ?", now).toArray()[0]?.n ?? 0;
    if (row.heartbeat_at !== null && row.activated_at !== null && now - row.heartbeat_at > STOP_LOSS_HEARTBEAT_STALE_MS && live > 0) {
      await this.#arm(now);
      return { ok: false, reason: "stale" };
    }
    // Explicit activation only: no admission before POST /admin/deepseek-test/activate.
    if (row.activated_at === null || now < row.activated_at) {
      await this.#arm(now);
      return { ok: false, reason: "inactive" };
    }
    if (row.ends_at !== null && now >= row.ends_at) {
      await this.#latch("ended", "the 4-week window ended", now, stopUsd);
      return { ok: false, reason: "ended" };
    }
    const week = weekStart(now);
    const settled = this.ctx.storage.sql.exec<{ usd: number | null }>("SELECT incremental_usd AS usd FROM settled WHERE week_start = ?", week).toArray()[0]?.usd ?? 0;
    const reserved = this.ctx.storage.sql.exec<{ usd: number | null }>("SELECT SUM(estimate_usd) AS usd FROM reservations WHERE week_start = ?", week).toArray()[0]?.usd ?? 0;
    // At the headroom, refuse and serve capped; only a settled total at the stop latches.
    if (settled + reserved >= headroomUsd) {
      await this.#arm(now);
      return { ok: false, reason: "headroom" };
    }
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT INTO reservations (id, account, plan, estimate_usd, week_start, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      input.account,
      input.plan,
      Math.max(0, input.estimateUsd),
      week,
      now,
      now + STOP_LOSS_RESERVATION_TTL_MS,
    );
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO cohort (week_start, account, first_at) VALUES (?, ?, ?)", week, input.account, now);
    this.#beat(now);
    await this.#arm(now);
    return { ok: true, id };
  }

  /**
   * Settles a reservation once. Counts even when its 15-minute reservation already expired (a long
   * stream), using the caller's `weekStart` (the attempt's start week). Idempotent per reservation
   * id through `settled_ids`, and latches once the week's settled total reaches the stop.
   */
  async settle(input: { id: string; incrementalUsd: number; weekStart: number; now: number; stopUsd?: number }): Promise<{ settled: boolean }> {
    const { now } = input;
    this.#beat(now);
    await this.#arm(now);
    const seen = this.ctx.storage.sql.exec("SELECT 1 FROM settled_ids WHERE id = ?", input.id).toArray();
    if (seen.length > 0) return { settled: false };
    this.ctx.storage.sql.exec("INSERT INTO settled_ids (id, at) VALUES (?, ?)", input.id, now);
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE id = ?", input.id);
    this.ctx.storage.sql.exec(
      "INSERT INTO settled (week_start, incremental_usd, attempts) VALUES (?, ?, 1) ON CONFLICT(week_start) DO UPDATE SET incremental_usd = incremental_usd + excluded.incremental_usd, attempts = attempts + 1",
      input.weekStart,
      Math.max(0, input.incrementalUsd),
    );
    const total = this.ctx.storage.sql.exec<{ usd: number }>("SELECT incremental_usd AS usd FROM settled WHERE week_start = ?", input.weekStart).toArray()[0]?.usd ?? 0;
    if (total >= (input.stopUsd ?? STOP_LOSS_STOP_USD)) await this.#latch("cap", "the weekly stop was reached", now, input.stopUsd);
    return { settled: true };
  }

  /** Drops a reservation without settling it (the account reservation ended up capped). */
  async release(input: { id: string; now: number }): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE id = ?", input.id);
    this.#beat(input.now);
    await this.#arm(input.now);
  }

  /** The stop-loss state and this week's totals. */
  async state(now: number): Promise<StopLossState> {
    this.#beat(now);
    await this.#arm(now);
    return this.#set(now);
  }

  /**
   * Activates the test window at the given Monday 00:00 UTC (the only accepted moment). Idempotent:
   * an existing activation is returned unchanged.
   */
  async activate(input: { at: number; now: number }): Promise<StopLossState> {
    const row = this.#row(input.now);
    if (row.activated_at === null) {
      this.ctx.storage.sql.exec("UPDATE state SET activated_at = ?, ends_at = ? WHERE id = 1", input.at, input.at + STOP_LOSS_WEEKS * 7 * DAY_MS);
      this.#event("activated", `activated:${input.at}`, input.now, weekStart(input.at), null, null, null);
    }
    this.#beat(input.now);
    await this.#arm(input.now);
    return this.#set(input.now);
  }

  /** Manual rollback: latches with reason "rollback"; works with no other request. */
  async rollback(input: { reason: string; now: number }): Promise<StopLossState> {
    await this.#latch("rollback", input.reason, input.now);
    this.#beat(input.now);
    await this.#arm(input.now);
    return this.#set(input.now);
  }

  /** Ends the test now: latches with reason "ended"; works with no other request. */
  async end(now: number): Promise<StopLossState> {
    await this.#latch("ended", "ended by hand", now);
    this.#beat(now);
    await this.#arm(now);
    return this.#set(now);
  }

  async events(): Promise<Array<{ type: string; at: number; reason: string | null; detail: string | null }>> {
    return this.ctx.storage.sql
      .exec<{ type: string; at: number; reason: string | null; detail: string | null }>("SELECT type, at, reason, detail FROM events ORDER BY id DESC LIMIT 100")
      .toArray();
  }

  /** Hearts every minute; latches "ended" at the 4-week end without needing traffic. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const row = this.#row(now);
    this.#beat(now);
    if (row.tripped_at === null && row.ends_at !== null && now >= row.ends_at) await this.#latch("ended", "the 4-week window ended", now);
    else await this.#arm(now);
  }

  #event(type: string, key: string, at: number, week: number | null, account: number | null, reason: string | null, detail: string | null): boolean {
    const seen = this.ctx.storage.sql.exec("SELECT 1 FROM events WHERE key = ?", key).toArray();
    if (seen.length > 0) return false;
    this.ctx.storage.sql.exec("INSERT INTO events (type, key, at, week_start, account, reason, detail) VALUES (?, ?, ?, ?, ?, ?, ?)", type, key, at, week, account, reason, detail);
    return true;
  }

  async #latch(reason: StopLossReason, detail: string, now: number, stopUsd = STOP_LOSS_STOP_USD): Promise<void> {
    const row = this.#row(now);
    if (row.tripped_at === null) this.ctx.storage.sql.exec("UPDATE state SET tripped_at = ?, trip_reason = ? WHERE id = 1", now, reason);
    const key = `trip:${reason}:${row.activated_at ?? weekStart(now)}`;
    if (!this.#event("trip", key, now, weekStart(now), null, reason, detail)) return;
    const state = this.#set(now);
    const line = `ENG-514 stop-loss: the uncapped DeepSeek test is withdrawn (${detail}). $${state.settledUsd.toFixed(2)} settled this week (headroom $${STOP_LOSS_HEADROOM_USD}, stop $${stopUsd}). ${state.accounts} accounts in the test this week. ${new Date(now).toISOString()}.`;
    await this.#notify(line);
  }

  /** Posts one line to each configured webhook, giving up after 3 s; never throws. */
  async #notify(text: string): Promise<void> {
    // #product-eng: its own secret when set, else the routing-safety webhook, which posts there.
    const productEng = this.env.PRODUCT_ENG_WEBHOOK_URL ?? this.env.SLACK_ALERT_WEBHOOK_URL;
    for (const url of [this.env.GROWTH_WEBHOOK_URL, productEng]) {
      if (typeof url !== "string" || url === "") continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        await globalThis.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: controller.signal });
      } catch (error) {
        console.error("stop-loss notice failed", error instanceof Error ? error.name : "error");
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
