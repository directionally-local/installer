import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { buildExportChunk, exportTables, tableNames, type ExportChunk, type ExportChunkCursor, type ExportPageLimits, type TableDump } from "../../shared/src/do-export.js";

/**
 * The status page's uptime counts (status-probe.ts), one object named "status": every minute's
 * probe of every target, rolled up as it is written into hours and days, so the page reads 90
 * days of history without scanning a minute's rows.
 *
 *   status_minute   one row per target per 5-minute slot (at_minute holds the slot): whether it
 *                   answered, and the short code when it didn't. Kept 7 days, for the last day's detail
 *   status_hour     per UTC day, hour and target: probes and how many worked
 *   status_day      per UTC day and target: probes and how many worked. Kept 90 days
 *
 * A minute's row is the idempotency key: a retried run in the same minute finds it and counts
 * nothing twice. Counts only: never a prompt or an answer.
 */

/** Raw slots kept: 7 days (STATUS_MINUTE_KEEP_MINUTES / 5 slots in STATUS_SLOT_MS units). */
export const STATUS_MINUTE_KEEP_MINUTES = 7 * 1440;
/** Days kept in the daily rollup: 90. */
export const STATUS_DAY_KEEP = 90;
/**
 * The page's headline: uptime over this window, not 90 days. Uptime began at a known moment (7 Dec,
 * when probes first ran), and across an unprobed history the ratio read ~68% and looked like an outage
 * to a buyer (Sina, 8 Dec). The 90 days are still collected; this only chooses the window shown.
 */
export const STATUS_SUMMARY_DAYS = 1;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Hours in a UTC day: a row's hour index is day * this + hour (the same as floor(ms / HOUR_MS)). */
const HOURS_PER_DAY = 24;

/** The UTC day a moment falls in (days since the epoch). */
export function dayOf(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

/** The UTC hour of the day a moment falls in (0 to 23). */
export function hourOf(ms: number): number {
  return Math.floor(ms / HOUR_MS) % 24;
}

/** The status probe's cadence (STATUS_CRON, every 5 minutes): one result slot per run. */
export const STATUS_SLOT_MS = 5 * 60_000;

/** The slot a moment falls in (probe runs in the same slot count once). */
export function slotOf(ms: number): number {
  return Math.floor(ms / STATUS_SLOT_MS);
}

/** One target's result for one slot, as the probe run posts it. */
export interface StatusResult {
  targetId: string;
  /** The UTC slot (`slotOf(at)`, 5 minutes each): the idempotency key with the target. */
  atMinute: number;
  ok: boolean;
  error: string | null;
}

/** One hour of one day for one target. */
export interface UptimeHour {
  hour: number;
  probes: number;
  ok: number;
}

/** One day with any rows: each target's hours. */
export interface UptimeDay {
  day: number;
  /** Per target id, its hours that day (only the hours with rows). */
  hours: Record<string, UptimeHour[]>;
}

/** One target's totals over the range. */
export interface UptimeTarget {
  id: string;
  probes: number;
  ok: number;
}

/** What GET /uptime answers: the days and hours with rows, and each target's totals. */
export interface UptimeReport {
  now: number;
  fromDay: number;
  toDay: number;
  days: UptimeDay[];
  targets: UptimeTarget[];
  /** Totals over the summary window (STATUS_SUMMARY_DAYS), what the page headlines. */
  summaryTargets?: UptimeTarget[];
  /** Each target's latest failed minute's error, admin only (never the public page). */
  lastErrors?: Array<{ id: string; error: string }>;
}

interface HourRow {
  day: number;
  target_id: string;
  hour: number;
  probes: number;
  ok: number;
}

interface TargetRow {
  target_id: string;
  probes: number;
  ok: number;
}

export class StatusObject extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS status_minute (
           at_minute INTEGER NOT NULL,
           target_id TEXT NOT NULL,
           ok        INTEGER NOT NULL,
           error     TEXT,
           PRIMARY KEY (at_minute, target_id)
         ) WITHOUT ROWID`,
      );
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS status_hour (
           day       INTEGER NOT NULL,
           hour      INTEGER NOT NULL,
           target_id TEXT NOT NULL,
           probes    INTEGER NOT NULL,
           ok        INTEGER NOT NULL,
           PRIMARY KEY (day, hour, target_id)
         ) WITHOUT ROWID`,
      );
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS status_day (
           day       INTEGER NOT NULL,
           target_id TEXT NOT NULL,
           probes    INTEGER NOT NULL,
           ok        INTEGER NOT NULL,
           PRIMARY KEY (day, target_id)
         ) WITHOUT ROWID`,
      );
    });
  }

  /** Every table's rows, for the export (ENG-574). Read-only. */
  async exportData(): Promise<{ tables: TableDump }> {
    return { tables: exportTables(this.ctx.storage.sql) };
  }

  /**
   * One chunk of this object's tables, for the export (ENG-691): rows paged so no single RPC
   * return can grow past Cloudflare's 32 MiB limit. Read-only.
   */
  async exportChunk(cursor: ExportChunkCursor | null = null, limits: ExportPageLimits = {}): Promise<ExportChunk> {
    return buildExportChunk(this.ctx.storage.sql, tableNames(this.ctx.storage.sql), cursor, limits);
  }


  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (request.method === "POST" && path === "/probe") return this.#probe(request);
    if (request.method === "POST" && path === "/void") return this.#void(request);
    if (request.method === "GET" && path === "/uptime") return this.#uptime(new URL(request.url));
    return new Response("not found", { status: 404 });
  }

  /** Records a run's results: each minute once, rolled up into its hour and day. */
  async #probe(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const results = parseResults(body);
    if (!results) return new Response("bad request", { status: 400 });
    return Response.json({ inserted: this.#insert(results) });
  }

  /**
   * Inserts each result not already recorded for its slot; returns how many were new. One
   * transaction for the batch: the slot row is the idempotency key, so a retried run in the same
   * 5-minute slot counts nothing twice. The column keeps its `at_minute` name (a slot, 5 minutes).
   */
  #insert(results: StatusResult[]): number {
    let inserted = 0;
    this.ctx.storage.transactionSync(() => {
      for (const result of results) {
        const atMinute = result.atMinute;
        const at = atMinute * STATUS_SLOT_MS;
        const day = dayOf(at);
        const hour = hourOf(at);
        const ok = result.ok ? 1 : 0;
        // The slot row is the idempotency key: a result already recorded (a retried run in the
        // same slot) changes nothing, and `changes()` stays 0.
        const sql = this.ctx.storage.sql;
        sql.exec("INSERT INTO status_minute (at_minute, target_id, ok, error) VALUES (?, ?, ?, ?) ON CONFLICT(at_minute, target_id) DO NOTHING", atMinute, result.targetId, ok, result.error);
        const changed = sql.exec<{ changed: number }>("SELECT changes() AS changed").one().changed;
        if (changed === 0) continue;
        this.ctx.storage.sql.exec(
          `INSERT INTO status_hour (day, hour, target_id, probes, ok) VALUES (?, ?, ?, 1, ?)
           ON CONFLICT(day, hour, target_id) DO UPDATE SET probes = probes + 1, ok = ok + excluded.ok`,
          day,
          hour,
          result.targetId,
          ok,
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO status_day (day, target_id, probes, ok) VALUES (?, ?, 1, ?)
           ON CONFLICT(day, target_id) DO UPDATE SET probes = probes + 1, ok = ok + excluded.ok`,
          day,
          result.targetId,
          ok,
        );
        inserted++;
      }
      // Prune once per batch, from the latest slot it recorded: slots kept 7 days, days 90.
      const latest = Math.max(...results.map((result) => result.atMinute));
      this.ctx.storage.sql.exec("DELETE FROM status_minute WHERE at_minute < ?", latest - Math.ceil(STATUS_MINUTE_KEEP_MINUTES / 5));
      this.ctx.storage.sql.exec("DELETE FROM status_day WHERE day < ?", dayOf(latest * STATUS_SLOT_MS) - (STATUS_DAY_KEEP - 1));
    });
    return inserted;
  }

  /**
   * Drops a window of history (POST /admin/status/void, Ash's spec: "drops those minutes from the
   * minute, hour and day rollups and logs it in config_log"). Whole-bucket by design: a voided hour
   * loses every probe in it, and a voided day every probe in that day, not just the window's
   * minutes, because the hour and day rows are counts with no minutes left to subtract from. That
   * also makes the void idempotent: re-running it finds nothing and deletes 0.
   *
   * `dryRun` counts what would go (SELECT COUNT(*)) and deletes nothing, same shape.
   */
  async #void(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const parsed = parseVoid(body);
    if (!parsed) return new Response("bad request", { status: 400 });
    const { from, to, dryRun } = parsed;
    // The slot, hour and day buckets the window touches, inclusive on both ends: every bucket whose
    // start falls in [start(from), start(to)].
    const fromSlot = slotOf(from);
    const toSlot = slotOf(to);
    const fromHour = Math.floor(from / HOUR_MS);
    const toHour = Math.floor(to / HOUR_MS);
    const fromDay = dayOf(from);
    const toDay = dayOf(to);
    const sql = this.ctx.storage.sql;
    const count = (query: string, ...bindings: number[]): number => sql.exec<{ n: number }>(query, ...bindings).one().n;
    const deleted = this.ctx.storage.transactionSync(() => {
      if (dryRun) {
        return {
          minutes: count("SELECT COUNT(*) AS n FROM status_minute WHERE at_minute BETWEEN ? AND ?", fromSlot, toSlot),
          hours: count("SELECT COUNT(*) AS n FROM status_hour WHERE (day * ? + hour) BETWEEN ? AND ?", HOURS_PER_DAY, fromHour, toHour),
          days: count("SELECT COUNT(*) AS n FROM status_day WHERE day BETWEEN ? AND ?", fromDay, toDay),
        };
      }
      sql.exec("DELETE FROM status_minute WHERE at_minute BETWEEN ? AND ?", fromSlot, toSlot);
      const minutes = sql.exec<{ changed: number }>("SELECT changes() AS changed").one().changed;
      sql.exec("DELETE FROM status_hour WHERE (day * ? + hour) BETWEEN ? AND ?", HOURS_PER_DAY, fromHour, toHour);
      const hours = sql.exec<{ changed: number }>("SELECT changes() AS changed").one().changed;
      sql.exec("DELETE FROM status_day WHERE day BETWEEN ? AND ?", fromDay, toDay);
      const days = sql.exec<{ changed: number }>("SELECT changes() AS changed").one().changed;
      return { minutes, hours, days };
    });
    return Response.json({ deleted });
  }

  /** The days and hours (per target) with rows in the range, and each target's totals. */
  #uptime(url: URL): Response {
    const rawDays = url.searchParams.get("days");
    const days = rawDays === null ? 90 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > STATUS_DAY_KEEP) return new Response("bad request", { status: 400 });
    const rawNow = url.searchParams.get("now");
    const now = rawNow === null ? Date.now() : Number(rawNow);
    if (!Number.isInteger(now)) return new Response("bad request", { status: 400 });
    const toDay = dayOf(now);
    const fromDay = toDay - (days - 1);
    const hours = this.ctx.storage.sql
      .exec<HourRow>("SELECT day, target_id, hour, probes, ok FROM status_hour WHERE day >= ? AND day <= ? ORDER BY day, target_id, hour", fromDay, toDay)
      .toArray();
    const targets = this.ctx.storage.sql
      .exec<TargetRow>("SELECT target_id, SUM(probes) AS probes, SUM(ok) AS ok FROM status_hour WHERE day >= ? AND day <= ? GROUP BY target_id ORDER BY target_id", fromDay, toDay)
      .toArray();
    const byDay = new Map<number, Record<string, UptimeHour[]>>();
    for (const row of hours) {
      let day = byDay.get(row.day);
      if (!day) byDay.set(row.day, (day = {}));
      const list = (day[row.target_id] ??= []);
      list.push({ hour: row.hour, probes: row.probes, ok: row.ok });
    }
    const report: UptimeReport = {
      now,
      fromDay,
      toDay,
      days: [...byDay.entries()].sort((a, b) => a[0] - b[0]).map(([day, hours]) => ({ day, hours })),
      targets: targets.map((row) => ({ id: row.target_id, probes: row.probes, ok: row.ok })),
      summaryTargets: this.ctx.storage.sql.exec<TargetRow>("SELECT target_id, SUM(probes) AS probes, SUM(ok) AS ok FROM status_day WHERE day >= ? AND day <= ? GROUP BY target_id ORDER BY target_id", toDay - (STATUS_SUMMARY_DAYS - 1), toDay).toArray().map((row) => ({ id: row.target_id, probes: row.probes, ok: row.ok })),
      // The latest slot that wrote any failed minute: what each failed target said, for the admin view.
      lastErrors: this.ctx.storage.sql.exec<{ id: string; error: string }>("SELECT target_id AS id, error FROM status_minute WHERE ok = 0 AND error IS NOT NULL AND at_minute = (SELECT MAX(at_minute) FROM status_minute WHERE ok = 0) GROUP BY target_id ORDER BY target_id").toArray(),
    };
    return Response.json(report);
  }
}

/** A void's window, or undefined when it isn't {from, to} epoch ms with from < to (and optional dryRun). */
function parseVoid(body: unknown): { from: number; to: number; dryRun: boolean } | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { from, to, dryRun } = body as { from?: unknown; to?: unknown; dryRun?: unknown };
  if (!Number.isInteger(from) || !Number.isInteger(to)) return undefined;
  if ((from as number) >= (to as number)) return undefined;
  if (dryRun !== undefined && typeof dryRun !== "boolean") return undefined;
  return { from: from as number, to: to as number, dryRun: dryRun === true };
}

/** A posted body's results, or undefined when it isn't the shape the run sends. */
function parseResults(body: unknown): StatusResult[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const results = (body as { results?: unknown }).results;
  if (!Array.isArray(results)) return undefined;
  const out: StatusResult[] = [];
  for (const entry of results) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { targetId, atMinute, ok, error } = entry as { targetId?: unknown; atMinute?: unknown; ok?: unknown; error?: unknown };
    if (typeof targetId !== "string" || !Number.isInteger(atMinute) || typeof ok !== "boolean") return undefined;
    if (error !== null && error !== undefined && typeof error !== "string") return undefined;
    out.push({ targetId, atMinute: atMinute as number, ok, error: typeof error === "string" ? error : null });
  }
  return out;
}
