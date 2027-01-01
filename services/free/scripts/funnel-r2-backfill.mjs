#!/usr/bin/env node
// ENG-1259: one-off resumable admin backfill of funnel_events rows into the R2 archive
// (dl-analytics-raw), one UTC day at a time, off-peak (00:00-06:00 UTC) unless --force-now.
//
//   node services/free/scripts/funnel-r2-backfill.mjs \
//        --day=2027-01-01 [--admin-token-file=/root/work/secrets/admin-tok.json] \
//        [--api-base=https://free.directionallylocal.com] \
//        [--start-after-at=<ms> --start-after-rowid=<n>] [--page-size=500] [--force-now]
//
// Each page is one POST /admin/analytics/funnel-r2; the server enforces <=1 page/s and the
// off-peak window. The script paces at least 1100 ms between requests and prints the cursor
// after every page, so a stop resumes at the page it stopped on (the archive key is
// deterministic, so a re-run overwrites the same object).

import { MIN_INTERVAL_MS, isOffPeak, readAdminBearer } from "./funnel-posthog-backfill.mjs";

export { MIN_INTERVAL_MS, isOffPeak, readAdminBearer };

export const PAGE_SIZE = 500;
export const MAX_PAGE_SIZE = 500;

function validUtcDay(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const startMs = Date.UTC(year, month - 1, date);
  const d = new Date(startMs);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === date;
}

/** Parse the flags; unknown flags are fatal (a typo must not silently change the pass). */
export function parseArgs(argv) {
  const out = { apiBase: "https://free.directionallylocal.com", tokenFile: "/root/work/secrets/admin-tok.json", day: undefined, startAfterAt: undefined, startAfterRowid: undefined, pageSize: PAGE_SIZE, forceNow: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--admin-token-file") out.tokenFile = value();
    else if (flag === "--api-base") out.apiBase = value().replace(/\/+$/, "");
    else if (flag === "--day") out.day = value();
    else if (flag === "--start-after-at") out.startAfterAt = Number(value());
    else if (flag === "--start-after-rowid") out.startAfterRowid = Number(value());
    else if (flag === "--page-size") out.pageSize = Number(value());
    else if (flag === "--force-now") out.forceNow = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (out.day === undefined) throw new Error("--day is required (YYYY-MM-DD)");
  if (!validUtcDay(out.day)) throw new Error("--day must be a UTC date YYYY-MM-DD");
  if (out.startAfterRowid !== undefined && out.startAfterAt === undefined) throw new Error("--start-after-rowid needs --start-after-at");
  if (out.startAfterAt !== undefined && (!Number.isSafeInteger(out.startAfterAt) || out.startAfterAt < 0)) throw new Error("--start-after-at must be a Unix time in ms (a whole number >= 0)");
  if (out.startAfterRowid !== undefined && (!Number.isSafeInteger(out.startAfterRowid) || out.startAfterRowid < 0)) throw new Error("--start-after-rowid must be a whole number >= 0");
  if (!Number.isSafeInteger(out.pageSize) || out.pageSize < 1) throw new Error("--page-size must be a whole number from 1 to 500");
  if (out.pageSize > MAX_PAGE_SIZE) out.pageSize = MAX_PAGE_SIZE;
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The cursor as printed: the last row archived (or the start flags when nothing has been sent yet). */
function cursorText(afterAt, afterRowid) {
  return afterAt === undefined ? "start" : `afterAt=${afterAt} afterRowid=${afterRowid ?? 0}`;
}

/** The backfill loop over an injected fetch/clock, so tests can run it without the network. */
export async function runBackfill({ apiBase, bearer, day, fetchImpl = fetch, now = Date.now, sleepMs = sleep, startAfterAt, startAfterRowid, pageSize = PAGE_SIZE, minIntervalMs = MIN_INTERVAL_MS, forceNow = false, onProgress = () => {}, offPeakCheck = null }) {
  const stats = { day, pages: 0, rows: 0, events: 0, skippedNoId: 0, written: 0, stopped: undefined, cursor: { afterAt: startAfterAt, afterRowid: startAfterRowid } };
  const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(pageSize)));
  let lastRequest = -Infinity;
  const stamp = () => { const t = now(); return Number.isFinite(t) ? t : 0; };
  const pace = async () => { if (lastRequest >= 0) { const wait = lastRequest + minIntervalMs - stamp(); if (wait > 0) await sleepMs(wait); } lastRequest = stamp(); };
  let afterAt = startAfterAt;
  let afterRowid = startAfterRowid;
  for (;;) {
    if (offPeakCheck && !offPeakCheck()) { stats.stopped = "off_peak"; break; }
    await pace();
    let response;
    try {
      response = await fetchImpl(`${apiBase}/admin/analytics/funnel-r2`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "user-agent": "dl-admin/1" },
        body: JSON.stringify({ day, limit, ...(afterAt !== undefined ? { afterAt, afterRowid: afterRowid ?? 0 } : {}), ...(forceNow ? { forceNow: true } : {}) }),
      });
    } catch {
      stats.stopped = "edge_error";
      break;
    }
    if (response.status === 503) {
      let code;
      try { code = (await response.json())?.error?.code; } catch { code = undefined; }
      stats.stopped = code === "admin_reports_off" ? "admin_reports_off" : "http_503";
      break;
    }
    if (response.status === 409) {
      let code;
      try { code = (await response.json())?.error?.code; } catch { code = undefined; }
      stats.stopped = code === "off_peak" ? "off_peak" : "http_409";
      break;
    }
    if (!response.ok) { stats.stopped = `http_${response.status}`; break; }
    let body;
    try { body = await response.json(); } catch { stats.stopped = "bad_json"; break; }
    const rows = Number(body?.rows) || 0;
    const events = Number(body?.events) || 0;
    const skippedNoId = Number(body?.skippedNoId) || 0;
    const written = Number(body?.written) || 0;
    stats.pages += 1;
    stats.rows += rows;
    stats.events += events;
    stats.skippedNoId += skippedNoId;
    stats.written += written;
    const next = body?.next;
    if (next && typeof next.afterAt === "number" && typeof next.afterRowid === "number") {
      afterAt = next.afterAt;
      afterRowid = next.afterRowid;
      stats.cursor = { afterAt, afterRowid };
    }
    onProgress(`page ${stats.pages}: rows ${stats.rows}, events ${stats.events}, written ${stats.written}, skipped-no-id ${stats.skippedNoId}, cursor ${cursorText(afterAt, afterRowid)}`);
    if (body?.done) break;
    if (!next) break;
  }
  return stats;
}

if (process.argv[1] && process.argv[1].endsWith("funnel-r2-backfill.mjs")) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.forceNow && !isOffPeak()) { console.error("outside the off-peak window (00:00-06:00 UTC); run it then, or pass --force-now to override (not recommended)."); process.exit(3); }
  const bearer = readAdminBearer(args.tokenFile);
  const stats = await runBackfill({ apiBase: args.apiBase, bearer, day: args.day, startAfterAt: args.startAfterAt, startAfterRowid: args.startAfterRowid, pageSize: args.pageSize, forceNow: args.forceNow, offPeakCheck: args.forceNow ? null : () => isOffPeak(), onProgress: (line) => console.log(line) });
  const how = stats.stopped ? `STOPPED (${stats.stopped})` : "done";
  console.log(`${how}: pages ${stats.pages}, rows ${stats.rows}, events ${stats.events}, written ${stats.written}, skipped-no-id ${stats.skippedNoId}, resume afterAt=${stats.cursor.afterAt} afterRowid=${stats.cursor.afterRowid}`);
  if (stats.stopped) process.exit(4);
}
