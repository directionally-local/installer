#!/usr/bin/env node
// ENG-1288: one-off resumable admin backfill of PostHog `usage_day` events for past UTC days
// (before 2027-01-01, the scheduled job's first day), one UTC day at a time, off-peak
// (00:00-06:00 UTC) unless --force-now.
//
//   node services/free/scripts/usage-day-backfill.mjs \
//        --from=2026-11-18 --to=2026-12-31 \
//        [--admin-token-file=/root/work/secrets/admin-tok.json] \
//        [--api-base=https://free.directionallylocal.com] [--force-now] [--cost]
//
// Each day is one POST /admin/analytics/usage-day-backfill; the server enforces <=1 day/s and the
// off-peak window. The script paces at least 1100 ms between requests and prints a line per day,
// so a stop resumes with --from=<nextDay> (the outbox uuid is deterministic, so a re-run is
// idempotent and inserts 0 rows).
//
// ENG-1292: --cost posts to /admin/analytics/usage-day-cost-backfill instead, enqueuing the
// `usage_day_cost` companion events (source `day_cost`) for 18 Nov 2026–1 Jan 2027; everything
// else (pacing, stop reasons, stats, progress lines) is unchanged.

import { MIN_INTERVAL_MS, isOffPeak, readAdminBearer } from "./funnel-posthog-backfill.mjs";

export { MIN_INTERVAL_MS, isOffPeak, readAdminBearer };

export const DAY_MS = 86_400_000;
export const MAX_DAYS = 120;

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

function dayStartMs(day) {
  const [year, month, date] = day.split("-").map(Number);
  return Date.UTC(year, month - 1, date);
}

/** Parse the flags; unknown flags are fatal (a typo must not silently change the pass). */
export function parseArgs(argv) {
  const out = { apiBase: "https://free.directionallylocal.com", tokenFile: "/root/work/secrets/admin-tok.json", from: undefined, to: undefined, forceNow: false, cost: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--admin-token-file") out.tokenFile = value();
    else if (flag === "--api-base") out.apiBase = value().replace(/\/+$/, "");
    else if (flag === "--from") out.from = value();
    else if (flag === "--to") out.to = value();
    else if (flag === "--force-now") out.forceNow = true;
    else if (flag === "--cost") out.cost = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (out.from === undefined) throw new Error("--from is required (YYYY-MM-DD)");
  if (out.to === undefined) throw new Error("--to is required (YYYY-MM-DD)");
  if (!validUtcDay(out.from)) throw new Error("--from must be a UTC date YYYY-MM-DD");
  if (!validUtcDay(out.to)) throw new Error("--to must be a UTC date YYYY-MM-DD");
  if (out.from > out.to) throw new Error("--from must be on or before --to");
  const days = Math.floor((dayStartMs(out.to) - dayStartMs(out.from)) / DAY_MS) + 1;
  if (days > MAX_DAYS) throw new Error(`--from..--to must span at most ${MAX_DAYS} days`);
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fmtUsd = (nano) => (nano / 1e9).toFixed(4);

/** Every UTC day from `from` to `to` inclusive, as YYYY-MM-DD strings. */
function utcDays(from, to) {
  if (!validUtcDay(from)) throw new Error("--from must be a UTC date YYYY-MM-DD");
  if (!validUtcDay(to)) throw new Error("--to must be a UTC date YYYY-MM-DD");
  if (from > to) throw new Error("--from must be on or before --to");
  const start = dayStartMs(from);
  const end = dayStartMs(to);
  const count = Math.floor((end - start) / DAY_MS) + 1;
  if (count > MAX_DAYS) throw new Error(`--from..--to must span at most ${MAX_DAYS} days`);
  const days = [];
  for (let i = 0; i < count; i++) days.push(new Date(start + i * DAY_MS).toISOString().slice(0, 10));
  return days;
}

/** The backfill loop over an injected fetch/clock, so tests can run it without the network. */
export async function runBackfill({ apiBase, bearer, from, to, fetchImpl = fetch, now = Date.now, sleepMs = sleep, minIntervalMs = MIN_INTERVAL_MS, forceNow = false, cost = false, onProgress = () => {}, offPeakCheck = null }) {
  const days = utcDays(from, to);
  const stats = {
    days: 0,
    okDays: 0,
    accounts: 0,
    enqueued: 0,
    requests: 0,
    tokensReal: 0,
    tokensCounted: 0,
    costListNano: 0,
    costBilledNano: 0,
    costCreditNano: 0,
    stopped: undefined,
    lastDay: undefined,
    nextDay: undefined,
  };
  let lastRequest = -Infinity;
  const stamp = () => { const t = now(); return Number.isFinite(t) ? t : 0; };
  const pace = async () => { if (lastRequest >= 0) { const wait = lastRequest + minIntervalMs - stamp(); if (wait > 0) await sleepMs(wait); } lastRequest = stamp(); };
  for (const day of days) {
    if (offPeakCheck && !offPeakCheck()) {
      stats.stopped = "off_peak";
      stats.nextDay = day;
      break;
    }
    await pace();
    stats.days += 1;
    stats.lastDay = day;
    let response;
    try {
      response = await fetchImpl(`${apiBase}/admin/analytics/${cost ? "usage-day-cost-backfill" : "usage-day-backfill"}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "user-agent": "dl-admin/1" },
        body: JSON.stringify({ day, ...(forceNow ? { forceNow: true } : {}) }),
      });
    } catch {
      stats.stopped = "edge_error";
      stats.nextDay = day;
      break;
    }
    if (response.status === 503) {
      let code;
      try { code = (await response.json())?.error?.code; } catch { code = undefined; }
      stats.stopped = code === "admin_reports_off" ? "admin_reports_off" : "http_503";
      stats.nextDay = day;
      break;
    }
    if (response.status === 409) {
      let code;
      try { code = (await response.json())?.error?.code; } catch { code = undefined; }
      stats.stopped = code === "off_peak" ? "off_peak" : code === "cost_coverage_missing" ? "cost_coverage_missing" : "http_409";
      stats.nextDay = day;
      break;
    }
    if (response.status === 429) {
      stats.stopped = "rate_limited";
      stats.nextDay = day;
      break;
    }
    if (!response.ok) {
      stats.stopped = `http_${response.status}`;
      stats.nextDay = day;
      break;
    }
    let body;
    try { body = await response.json(); } catch {
      stats.stopped = "bad_json";
      stats.nextDay = day;
      break;
    }
    const accounts = Number(body?.accounts) || 0;
    const enqueued = Number(body?.enqueued) || 0;
    const personRows = Number(body?.personRows) || 0;
    const personRequests = Number(body?.personRequests) || 0;
    const financeRows = Number(body?.financeRows) || 0;
    const requests = Number(body?.requests) || 0;
    const tokensReal = Number(body?.tokensReal) || 0;
    const tokensCounted = Number(body?.tokensCounted) || 0;
    const costListNano = Number(body?.costListNano) || 0;
    const costBilledNano = Number(body?.costBilledNano) || 0;
    const costCreditNano = Number(body?.costCreditNano) || 0;
    stats.okDays += 1;
    stats.accounts += accounts;
    stats.enqueued += enqueued;
    stats.requests += requests;
    stats.tokensReal += tokensReal;
    stats.tokensCounted += tokensCounted;
    stats.costListNano += costListNano;
    stats.costBilledNano += costBilledNano;
    stats.costCreditNano += costCreditNano;
    onProgress(`day ${day}: ok accounts ${accounts} enqueued ${enqueued} person_rows ${personRows} person_requests ${personRequests} finance_rows ${financeRows} requests ${requests} tokens_real ${tokensReal} tokens_counted ${tokensCounted} cost_list_usd ${fmtUsd(costListNano)} cost_billed_usd ${fmtUsd(costBilledNano)} cost_credit_usd ${fmtUsd(costCreditNano)}`);
  }
  return stats;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("usage-day-backfill.mjs")) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.forceNow && !isOffPeak()) { console.error("outside the off-peak window (00:00-06:00 UTC); run it then, or pass --force-now to override (not recommended)."); process.exit(3); }
  const bearer = readAdminBearer(args.tokenFile);
  const stats = await runBackfill({ apiBase: args.apiBase, bearer, from: args.from, to: args.to, forceNow: args.forceNow, cost: args.cost, offPeakCheck: args.forceNow ? null : () => isOffPeak(), onProgress: (line) => console.log(line) });
  const how = stats.stopped ? `STOPPED (${stats.stopped})` : "done";
  console.log(`${how}: days ${stats.days}, ok ${stats.okDays}, accounts ${stats.accounts}, enqueued ${stats.enqueued}, requests ${stats.requests}, tokens_real ${stats.tokensReal}, tokens_counted ${stats.tokensCounted}, cost_list_usd ${fmtUsd(stats.costListNano)}, cost_billed_usd ${fmtUsd(stats.costBilledNano)}, cost_credit_usd ${fmtUsd(stats.costCreditNano)}${stats.stopped ? `, resume --from=${stats.nextDay}` : ""}`);
  if (stats.stopped) process.exit(4);
}
