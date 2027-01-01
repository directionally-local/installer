#!/usr/bin/env node
// ENG-1231: one-off replay of the R2 funnel archive (dl-analytics-raw) to PostHog, one UTC day at a time.
//
// Run from dl-test through tsx because it imports the TS event builders:
//
//   POSTHOG_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
//     npx tsx services/free/scripts/funnel-posthog-r2-replay.mjs --day=2026-11-16 [--bucket=dl-analytics-raw] [--dry-run]
//
// Reads the archived NDJSON.gz objects under events/dt=<day>/source=funnel/ through the Cloudflare
// R2 REST API (never the Worker or the Directory DO), rebuilds the PostHog capture events and
// $identify records, and sends them in batches with historical_migration: true. A re-run is
// idempotent by event uuid. Tokens are read from the environment only: checked for presence,
// never printed or written to disk.

import { gunzipSync } from "node:zlib";
import { buildCaptureFromArchive, buildIdentifyFromArchive, forwardFunnelRows } from "../src/funnel-posthog.ts";
import { parseUtcDay } from "../src/funnel-r2.ts";

export const DEFAULT_BUCKET = "dl-analytics-raw";
export const DEFAULT_PACE_MS = 250;
export const DEFAULT_BATCH_SIZE = 200;
export const MAX_BATCH_SIZE = 500;
export const RETRY_DELAY_MS = 5000;

/** Parse the flags; unknown flags are fatal (a typo must not silently change the pass). */
export function parseArgs(argv) {
  const out = { day: undefined, bucket: DEFAULT_BUCKET, dryRun: false, paceMs: DEFAULT_PACE_MS, batchSize: DEFAULT_BATCH_SIZE };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    const numberValue = () => {
      const raw = value();
      if (raw === undefined || String(raw).trim() === "") throw new Error(`${flag} requires a number`);
      return Number(raw);
    };
    if (flag === "--day") out.day = value();
    else if (flag === "--bucket") out.bucket = value();
    else if (flag === "--dry-run") out.dryRun = true;
    else if (flag === "--pace-ms") out.paceMs = numberValue();
    else if (flag === "--batch-size") out.batchSize = numberValue();
    else throw new Error(`unknown argument ${flag}`);
  }
  if (typeof out.day !== "string" || !parseUtcDay(out.day)) throw new Error("--day is required and must be a valid UTC calendar day (YYYY-MM-DD)");
  if (typeof out.bucket !== "string" || out.bucket.length === 0) throw new Error("--bucket must be a non-empty bucket name");
  if (!Number.isFinite(out.paceMs) || out.paceMs < 0) throw new Error("--pace-ms must be a finite number >= 0");
  if (!Number.isFinite(out.batchSize)) throw new Error("--batch-size must be a finite number");
  out.batchSize = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(out.batchSize)));
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isValidArchiveRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (typeof value.uuid !== "string" || value.uuid.length === 0) return false;
  if (typeof value.event !== "string" || value.event.length === 0) return false;
  if (typeof value.distinct_id !== "string" || value.distinct_id.length === 0) return false;
  if (typeof value.ts_ms !== "number" || !Number.isFinite(value.ts_ms) || !Number.isSafeInteger(value.ts_ms) || value.ts_ms < 0) return false;
  if (value.props !== undefined && value.props !== null && (typeof value.props !== "object" || Array.isArray(value.props))) return false;
  return true;
}

function listIsTruncated(info, count) {
  if (!info || typeof info !== "object") return false;
  if (info.is_truncated === true || info.truncated === true || info.has_more === true) return true;
  if (info.is_truncated === false || info.truncated === false || info.has_more === false) return false;
  if (typeof info.cursor === "string" && info.cursor.length > 0) return true;
  if (typeof info.next_cursor === "string" && info.next_cursor.length > 0) return true;
  if (typeof info.total_count === "number" && info.total_count > count) return true;
  if (typeof info.total_pages === "number" && info.total_pages > 1) return true;
  return false;
}

/** The next-page cursor of a truncated R2 list, or undefined when the API did not send one. */
function nextListCursor(info) {
  if (!info || typeof info !== "object") return undefined;
  if (typeof info.cursor === "string" && info.cursor.length > 0) return info.cursor;
  if (typeof info.next_cursor === "string" && info.next_cursor.length > 0) return info.next_cursor;
  return undefined;
}

/** Replay one archived UTC day over an injected fetch/clock, so tests can run it without the network. */
export async function runReplay({ day, bucket = DEFAULT_BUCKET, accountId, apiToken, token, dryRun = false, batchSize = DEFAULT_BATCH_SIZE, paceMs = DEFAULT_PACE_MS, fetchImpl = fetch, now = Date.now, sleepMs = sleep, onProgress = () => {} }) {
  if (!parseUtcDay(day)) throw new Error("day must be a valid UTC calendar day (YYYY-MM-DD)");
  if (!Number.isFinite(paceMs) || paceMs < 0) throw new Error("paceMs must be a finite number >= 0");
  if (!Number.isFinite(batchSize)) throw new Error("batchSize must be a finite number");
  const limit = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(batchSize)));
  const stats = { day, bucket, objects: 0, rows: 0, events: 0, identifies: 0, duplicates: 0, batches: 0, sent: 0, failedBatches: 0, stopped: undefined, dryRun: Boolean(dryRun) };
  const prefix = `events/dt=${day}/source=funnel/`;
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects`;
  const authHeaders = { authorization: `Bearer ${apiToken}`, "user-agent": "dl.new-funnel-r2-replay/1" };
  let lastPost = null;
  const stamp = () => { const t = now(); return Number.isFinite(t) ? t : 0; };
  const pace = async () => {
    if (lastPost !== null) {
      const wait = lastPost + paceMs - stamp();
      if (wait > 0) await sleepMs(wait);
    }
    lastPost = stamp();
  };

  // The R2 REST list defaults to per_page 20 and pages through result_info.cursor; ask for 1000
  // per page and keep following the cursor until the API says the list is complete. A truncated
  // list with no cursor is fatal: never drop objects silently.
  const listUrl = `${base}?prefix=${prefix}&per_page=1000`;
  const keySet = new Set();
  const seenCursors = new Set();
  let cursor;
  for (let page = 0; ; page++) {
    const url = cursor === undefined ? listUrl : `${listUrl}&cursor=${encodeURIComponent(cursor)}`;
    let listResponse;
    try {
      listResponse = await fetchImpl(url, { headers: authHeaders });
    } catch (error) {
      throw new Error(`R2 list failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!listResponse.ok) throw new Error(`R2 list failed: HTTP ${listResponse.status}`);
    let listBody;
    try { listBody = await listResponse.json(); } catch { throw new Error("R2 list failed: invalid JSON"); }
    if (listBody?.success === false) {
      const message = Array.isArray(listBody.errors) && listBody.errors[0]?.message ? listBody.errors[0].message : "success=false";
      throw new Error(`R2 list failed: ${message}`);
    }
    if (!Array.isArray(listBody?.result)) throw new Error("R2 list failed: result is not an array");
    for (const entry of listBody.result) {
      if (entry && typeof entry.key === "string" && entry.key.startsWith(prefix)) keySet.add(entry.key);
    }
    if (!listIsTruncated(listBody.result_info, listBody.result.length)) break;
    const next = nextListCursor(listBody.result_info);
    if (next === undefined) throw new Error(`R2 list is truncated for prefix ${prefix} with no cursor; refusing to drop objects`);
    if (seenCursors.has(next)) throw new Error(`R2 list cursor repeated for prefix ${prefix}; refusing to loop`);
    if (page >= 99) throw new Error(`R2 list still truncated after 100 pages for prefix ${prefix}; refusing to drop objects`);
    seenCursors.add(next);
    cursor = next;
  }
  const keys = [...keySet].sort();

  const seen = new Set();
  for (const key of keys) {
    const objectResponse = await fetchImpl(`${base}/${encodeURIComponent(key)}`, { headers: authHeaders });
    if (!objectResponse.ok) throw new Error(`R2 get ${key} failed: HTTP ${objectResponse.status}`);
    const bytes = new Uint8Array(await objectResponse.arrayBuffer());
    let text;
    try { text = gunzipSync(bytes).toString("utf8"); } catch (error) { throw new Error(`object ${key} line 1: bad gzip (${error instanceof Error ? error.message : String(error)})`); }
    const lines = text.split("\n");
    const records = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (raw.trim() === "") continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch (error) { throw new Error(`object ${key} line ${i + 1}: malformed JSON (${error instanceof Error ? error.message : String(error)})`); }
      if (!isValidArchiveRecord(parsed)) throw new Error(`object ${key} line ${i + 1}: invalid archive record`);
      records.push(parsed);
    }
    stats.objects += 1;
    stats.rows += records.length;
    const objectEvents = [];
    let objectIdentifies = 0;
    let objectDuplicates = 0;
    for (const record of records) {
      const capture = buildCaptureFromArchive(record, { historical: true });
      const identify = buildIdentifyFromArchive(record, { historical: true });
      for (const event of [capture, identify]) {
        if (!event) continue;
        if (seen.has(event.uuid)) {
          objectDuplicates += 1;
          stats.duplicates += 1;
          continue;
        }
        seen.add(event.uuid);
        objectEvents.push(event);
        if (event.event === "$identify") {
          objectIdentifies += 1;
          stats.identifies += 1;
        }
      }
    }
    stats.events += objectEvents.length;
    let objectBatches = 0;
    if (!dryRun) {
      for (let i = 0; i < objectEvents.length; i += limit) {
        const batch = objectEvents.slice(i, i + limit);
        await pace();
        let result = await forwardFunnelRows(token, batch, { historical: true, fetchImpl });
        if (!result.ok) {
          stats.failedBatches += 1;
          await sleepMs(RETRY_DELAY_MS);
          await pace();
          result = await forwardFunnelRows(token, batch, { historical: true, fetchImpl });
          if (!result.ok) {
            stats.failedBatches += 1;
            stats.stopped = "batch_failed";
            break;
          }
        }
        stats.batches += 1;
        stats.sent += result.sent;
        objectBatches += 1;
      }
    }
    onProgress(`object ${key}: rows ${records.length}, events ${objectEvents.length}, identifies ${objectIdentifies}, duplicates ${objectDuplicates}, batches ${objectBatches}`);
    if (stats.stopped) break;
  }
  const how = stats.stopped ? `STOPPED (${stats.stopped})` : "done";
  onProgress(`${how}: day ${day}, objects ${stats.objects}, rows ${stats.rows}, events ${stats.events}, identifies ${stats.identifies}, duplicates ${stats.duplicates}, batches ${stats.batches}, sent ${stats.sent}, dry-run ${stats.dryRun}`);
  return stats;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("funnel-posthog-r2-replay.mjs")) {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(2); }
  const token = process.env.POSTHOG_TOKEN ?? "";
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? "";
  if (!args.dryRun && !token) { console.error("POSTHOG_TOKEN is not set; pass it in this shell's environment (never written to disk) or use --dry-run."); process.exit(2); }
  if (!accountId || !apiToken) { console.error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set in this shell's environment (never written to disk)."); process.exit(2); }
  try {
    const stats = await runReplay({ day: args.day, bucket: args.bucket, accountId, apiToken, token: args.dryRun ? "" : token, dryRun: args.dryRun, batchSize: args.batchSize, paceMs: args.paceMs, onProgress: (line) => console.log(line) });
    if (stats.stopped) process.exit(4);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
