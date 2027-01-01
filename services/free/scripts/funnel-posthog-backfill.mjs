#!/usr/bin/env node
// ENG-1231: one-off backfill of existing funnel_events rows to PostHog (lossy class, shared/analytics-events.md).
//
// Run from dl-test (off-peak, one pass), through tsx because it imports the TS event builder:
//
//   POSTHOG_TOKEN=... npx tsx services/free/scripts/funnel-posthog-backfill.mjs \
//        --admin-token-file=/root/work/secrets/admin-tok.json \
//        [--api-base=https://free.directionallylocal.com] [--start-after-at=<ms> --start-after-rowid=<n>] [--dry-run]
//
// The PostHog ingestion token comes from the POSTHOG_TOKEN environment variable only: checked for
// presence, never printed, never written to disk, never in the admin log lines. Admin auth reuses
// dl-test's shared rotating login (/root/work/secrets/admin-tok.json + its .session cache, read-only
// here; an expired session is just an error: run tools/adm.py once to refresh it under the flock).
//
// One pass, oldest first, resumable with --start-after-at/--start-after-rowid. Every HTTP page and
// every /batch/ POST waits at least 1100 ms after the previous one (<=1 req/s on the DO). Each batch
// has historical_migration: true at the top level and on every event, so a re-run is idempotent by
// uuid (UUIDv5 of "funnel:<funnel_events.id>").
//
// Every page line carries the cursor after it. On any non-OK page response, or a batch that still
// fails after its one retry, the script stops with the cursor on the last page printed, so a resume
// never skips the page it stopped on (a batch is re-sent idempotently).

import { readFileSync } from "node:fs";
import { capturesForRow, forwardFunnelRows } from "../src/funnel-posthog.ts";

export const PAGE_SIZE = 500;
/** Ash review: page size stays at or under 500; a larger --page-size is clamped. */
export const MAX_PAGE_SIZE = 500;
export const MIN_INTERVAL_MS = 1100;
/** Off-peak window (UTC hours): the backfill refuses to start outside 00:00-06:00 UTC. */
export const OFF_PEAK_FIRST_UTC_HOUR = 0;
export const OFF_PEAK_LAST_UTC_HOUR = 6;

/** True inside the off-peak window [00:00, 06:00) UTC. */
export function isOffPeak(date = new Date()) {
  const hour = date.getUTCHours();
  return hour >= OFF_PEAK_FIRST_UTC_HOUR && hour < OFF_PEAK_LAST_UTC_HOUR;
}

/** Parse the flags; unknown flags are fatal (a typo must not silently change the pass). */
export function parseArgs(argv) {
  const out = { apiBase: "https://free.directionallylocal.com", tokenFile: "/root/work/secrets/admin-tok.json", startAfterAt: undefined, startAfterRowid: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--admin-token-file") out.tokenFile = value();
    else if (flag === "--api-base") out.apiBase = value().replace(/\/+$/, "");
    else if (flag === "--start-after-at") out.startAfterAt = Number(value());
    else if (flag === "--start-after-rowid") out.startAfterRowid = Number(value());
    else if (flag === "--dry-run") out.dryRun = true;
    else if (flag === "--page-size") out.pageSize = Number(value());
    else if (flag === "--force-now") out.forceNow = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (out.startAfterRowid !== undefined && out.startAfterAt === undefined) throw new Error("--start-after-rowid needs --start-after-at");
  if (out.startAfterAt !== undefined && !Number.isSafeInteger(out.startAfterAt)) throw new Error("--start-after-at must be a Unix time in ms");
  if (out.startAfterRowid !== undefined && (!Number.isSafeInteger(out.startAfterRowid) || out.startAfterRowid < 0)) throw new Error("--start-after-rowid must be a whole number >= 0");
  if (out.pageSize !== undefined && (!Number.isSafeInteger(out.pageSize) || out.pageSize < 1)) throw new Error("--page-size must be a whole number from 1 to 500");
  if (out.pageSize !== undefined && out.pageSize > MAX_PAGE_SIZE) out.pageSize = MAX_PAGE_SIZE;
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The cached admin bearer from the shared login's .session file (same file adm.py keeps, read-only
 * here). Expired or absent: throws, so the operator refreshes through tools/adm.py under its flock
 * rather than this script racing it.
 */
export function readAdminBearer(file, now = Date.now()) {
  let session;
  try {
    session = JSON.parse(readFileSync(file + ".session", "utf8"));
  } catch {
    throw new Error("no cached admin session; run `python3 /root/work/tools/adm.py GET /admin/config` on dl-test once to refresh it");
  }
  if (!session || typeof session.access_token !== "string" || session.expires_at * 1000 - 120_000 <= now) throw new Error("admin session cache expired; refresh it with tools/adm.py on dl-test");
  return session.access_token;
}

/** The cursor as printed: the last row sent (or the start flags when nothing has been sent yet). */
function cursorText(afterAt, afterRowid) {
  return afterAt === undefined ? "start" : `afterAt=${afterAt} afterRowid=${afterRowid ?? 0}`;
}

/** The backfill loop over an injected fetch/clock, so tests can run it without the network. */
export async function runBackfill({ apiBase, bearer, token, fetchImpl = fetch, now = Date.now, sleepMs = sleep, startAfterAt, startAfterRowid, pageSize = PAGE_SIZE, minIntervalMs = MIN_INTERVAL_MS, onProgress = () => {}, offPeakCheck = null }) {
  const stats = { pages: 0, rows: 0, events: 0, identified: 0, skippedNoId: 0, sent: 0, failedBatches: 0, stopped: undefined, cursor: { afterAt: startAfterAt, afterRowid: startAfterRowid } };
  const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(pageSize)));
  let lastRequest = -Infinity;
  // A call stamp: real time is now(); the fake clock in tests advances through sleepMs, so the
  // wait is computed from the clock the fetch sees.
  const stamp = () => { const t = now(); return Number.isFinite(t) ? t : 0; };
  const pace = async () => { if (lastRequest >= 0) { const wait = lastRequest + minIntervalMs - stamp(); if (wait > 0) await sleepMs(wait); } lastRequest = stamp(); };
  let afterAt = startAfterAt;
  let afterRowid = startAfterRowid;
  for (;;) {
    if (offPeakCheck && !offPeakCheck()) { stats.stopped = "off_peak"; break; }
    const query = new URLSearchParams({ limit: String(limit) });
    if (afterAt !== undefined) { query.set("afterAt", String(afterAt)); query.set("afterRowid", String(afterRowid ?? 0)); }
    await pace();
    let response;
    try {
      response = await fetchImpl(`${apiBase}/admin/funnel/rows?${query}`, { headers: { authorization: `Bearer ${bearer}`, "user-agent": "dl-admin/1" } });
    } catch {
      // A network failure at the edge (525/1101 or worse): stop rather than hammer the Worker.
      stats.stopped = "edge_error";
      break;
    }
    if (response.status === 503) {
      // adminReportsOff (or the Worker protecting itself): stop and resume later; the cursor is kept.
      let code;
      try { code = (await response.json())?.error?.code; } catch { code = undefined; }
      stats.stopped = code === "admin_reports_off" ? "admin_reports_off" : "http_503";
      break;
    }
    if (response.status >= 500) { stats.stopped = `http_${response.status}`; break; }
    // Ash review: any other non-OK (4xx: an expired session, a bad cursor) stops here with the
    // cursor of the last completed page, so the pass resumes at this page rather than crashing.
    if (!response.ok) { stats.stopped = `http_${response.status}`; break; }
    let body;
    try { body = await response.json(); } catch { stats.stopped = "bad_json"; break; }
    const rows = Array.isArray(body?.rows) ? body.rows : [];
    if (rows.length === 0) break;
    stats.pages += 1;
    stats.rows += rows.length;
    const events = [];
    for (const row of rows) {
      const captures = capturesForRow(row, { historical: true });
      if (captures.length === 0) stats.skippedNoId += 1;
      for (const capture of captures) { events.push(capture); if (capture.event === "$identify") stats.identified += 1; }
    }
    stats.events += events.length;
    if (events.length > 0 && token) {
      await pace();
      let result = await forwardFunnelRows(token, events, { historical: true, fetchImpl });
      if (!result.ok) {
        stats.failedBatches += 1;
        await sleepMs(5000);
        await pace();
        result = await forwardFunnelRows(token, events, { historical: true, fetchImpl });
        if (!result.ok) {
          stats.failedBatches += 1;
          stats.sent += result.sent;
          // Ash review: a batch that still fails after its retry stops the pass; the cursor stays at
          // the previous page's end, and a resume re-sends this page (idempotent by uuid).
          stats.stopped = "batch_failed";
          onProgress(`page ${stats.pages}: rows ${stats.rows}, sent ${result.sent}, status ${result.status}, resume from ${cursorText(afterAt, afterRowid)}`);
          break;
        }
      }
      stats.sent += result.sent;
      // Ash review: the cursor the pass stands at is on every page line (after the page is stored
      // and sent; a stop before this line resumes from the previous page's printed cursor).
      onProgress(`page ${stats.pages}: rows ${stats.rows}, sent ${result.sent}, status ${result.status}, resume from ${cursorText(afterAt, afterRowid)}`);
    } else {
      stats.sent += events.length;
      onProgress(`page ${stats.pages}: rows ${stats.rows}, would send ${events.length}, resume from ${cursorText(afterAt, afterRowid)}${token ? "" : " (dry run: no POSTHOG_TOKEN)"}`);
    }
    const last = rows[rows.length - 1];
    afterAt = last.at;
    afterRowid = last.rowid;
    stats.cursor = { afterAt, afterRowid };
    onProgress(`page ${stats.pages}: stored, cursor now ${cursorText(afterAt, afterRowid)}`);
    if (rows.length < limit) break;
  }
  return stats;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("funnel-posthog-backfill.mjs")) {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.POSTHOG_TOKEN ?? "";
  if (!token && !args.dryRun) { console.error("POSTHOG_TOKEN is not set; pass it in this shell's environment (never written to disk) or use --dry-run."); process.exit(2); }
  if (!args.forceNow && !isOffPeak()) { console.error("outside the off-peak window (00:00-06:00 UTC); run it then, or pass --force-now to override (not recommended)."); process.exit(3); }
  const bearer = readAdminBearer(args.tokenFile);
  const stats = await runBackfill({ apiBase: args.apiBase, bearer, token: args.dryRun ? "" : token, startAfterAt: args.startAfterAt, startAfterRowid: args.startAfterRowid, pageSize: args.pageSize ?? PAGE_SIZE, offPeakCheck: args.forceNow ? null : () => isOffPeak(), onProgress: (line) => console.log(line) });
  const how = stats.stopped ? `STOPPED (${stats.stopped})` : "done";
  console.log(`${how}: pages ${stats.pages}, rows ${stats.rows}, events ${stats.events}, sent ${stats.sent}, identify ${stats.identified}, skipped-no-id ${stats.skippedNoId}, failed-batches ${stats.failedBatches}, resume afterAt=${stats.cursor.afterAt} afterRowid=${stats.cursor.afterRowid}`);
  if (stats.stopped) process.exit(4);
}
