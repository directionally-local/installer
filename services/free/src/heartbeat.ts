/**
 * ENG-1204: the off-box dead-man alert for dl-test. Every monitor we had lived on dl-test, so
 * when the box went dark on 29 Dec (timers dead, sshd broken, /dev/null wrong) the alarms died
 * with it: 75 minutes with no alert. This module is the half that does NOT run on dl-test:
 *
 *  - `POST /admin/heartbeat` (admin bearer, 1/min from dl-test's dl-heartbeat.timer) stores a
 *    small JSON beat: the checks the on-box script ran (test -c /dev/null, ssh-keyscan, failed
 *    dl-* units, disk/inode %) and whether each passed.
 *  - The ~2-minute cron (HEARTBEAT_CRON, 26 runs an hour staggered off the other crons) calls
 *    runHeartbeatWatch: when there is
 *    no beat for HEARTBEAT_STALE_MS (4 min) or a check has failed on HEARTBEAT_FAIL_STREAK (2)
 *    consecutive beats, it posts one alert to #product-eng naming Ash and Mateo, with the
 *    runbook line (ssh from the agents box will not work if sshd is broken: AWS console →
 *    dl-test-aws → Connect / reboot). When the beats resume or the checks pass it posts one
 *    "recovered" line. If the incident is still open at HEARTBEAT_ESCALATE_MS (20 min), one
 *    labelled follow-up goes to the same #product-eng channel for Ash and Mateo (no repeat spam
 *    while an incident stays open: one alert, one follow-up, one recovery per incident).
 *
 * State lives in its own tiny Durable Object (HeartbeatObject, binding HEARTBEAT, object
 * "heartbeat", heartbeat-object.ts), not the Directory DO: the Directory is the hot-path object
 * the ENG-1180 work pulled load off, and the watcher must keep working when it is overloaded.
 * Alert text is #product-eng only (Slack webhook, like the price-drift and burn alerts); it
 * never goes to the owner email/webhook. A beat POST refused for a bad credential is counted
 * apart from the beat (heartbeat-object.ts recordRefusedBeat): refusals never count as the box
 * being alive, and when the box is silent with 2 or more refused beats the silent alert names
 * them ("N refused beats since HH:MM UTC (last: reason) — likely HEARTBEAT_KEY, not the box").
 * The beat has its own credential (HEARTBEAT_KEY) so it still posts when the admin login on
 * dl-test is down.
 * The on-box script on dl-test is /root/work/tools/dl-heartbeat/dl-heartbeat.py (dl-infra
 * ops/heartbeat); the watcher is alert-only, no self-heal.
 */

import type { Fetch } from "../../shared/src/github.js";
import { MATEO_MENTION } from "./price-drift.js";
import { PRODUCT_ENG_OWNER_MENTION } from "./alerts.js";
import { postSlackText } from "./slack-feedback.js";

/**
 * About every 2 minutes (2 or 3; 26 runs an hour). Must be in `triggers.crons` in both wrangler
 * configs. The minutes are chosen off PROBE_CRON (5-59/10: 5, 15, 25, 35, 45, 55) and
 * STATUS_CRON (2-59/5: 2, 7, 12, ...), so no minute fires this watcher together with the
 * 10-minute tick or the status probes (the ENG-1180 stagger); minute 0 stays free of the 01:00
 * digest. Largest gap is 3 minutes: a beat 4 minutes old is caught by the next run (typically
 * 4-6 minutes after the last beat).
 */
export const HEARTBEAT_CRON = "1,4,6,9,11,14,16,19,21,24,26,29,31,34,36,39,41,44,46,49,51,53,54,56,58,59 * * * *";
/** No beat for this long: the box or its timer is considered dark. */
export const HEARTBEAT_STALE_MS = 4 * 60_000;
/** A check that fails on this many consecutive beats alerts. */
export const HEARTBEAT_FAIL_STREAK = 2;
/** Still dark (or still failing) this long after the first alert: one second alert escalates to Sina. */
export const HEARTBEAT_ESCALATE_MS = 20 * 60_000;
/** The server-side floor between stored beats: a burst can't overwrite the history the streak counts on. */
export const HEARTBEAT_MIN_INTERVAL_MS = 30_000;
/** The #product-eng alert mentions Ash then Mateo (the two who fix dl-test). */
export const HEARTBEAT_MENTIONS = `${PRODUCT_ENG_OWNER_MENTION} ${MATEO_MENTION}`;
/** The one runbook line every alert carries. */
export const HEARTBEAT_RUNBOOK_LINE = "AWS console → dl-test-aws → Connect / reboot; ssh from agents box will not work if sshd is broken";

/** One beat as dl-test's timer sends it: `checks` name -> passed. */
export interface HeartbeatPayload {
  source: string;
  ts: number;
  bootId?: string;
  checks: Record<string, boolean>;
  detail?: Record<string, string>;
}

/** One stored beat: the latest checks and the previous accepted beat's checks (for the 2-in-a-row rule). */
export interface HeartbeatRecord {
  source: string;
  receivedAt: number;
  clientTs: number;
  bootId?: string;
  checks: Record<string, boolean>;
  /** The accepted beat before this one: a check failing on both is the 2-consecutive-beats rule. */
  prevChecks?: Record<string, boolean>;
  detail?: Record<string, string>;
}

/** One open incident's state, stored between cron runs. Cleared (null) on recovery. */
export interface HeartbeatIncidentState {
  active: boolean;
  kind?: "stale" | "failing";
  openedAt?: number;
  escalatedAt?: number;
  failing?: string[];
  firstAlertAt?: number;
}

/**
 * Refused beat POSTs since the last accepted beat (a 401 for a wrong or missing credential). Kept
 * apart from the beat: refusals never count as the box being alive (Ash, ENG-1204 review).
 */
export interface HeartbeatRefusals {
  count: number;
  firstAt: number;
  lastAt: number;
  reason: string;
}

const MAX_SOURCE_CHARS = 64;
const MAX_CHECK_NAME_CHARS = 64;
const MAX_CHECKS = 32;
const MAX_BOOT_ID_CHARS = 128;
const MAX_DETAIL_CHARS = 300;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses and validates a POST /admin/heartbeat body; undefined when it is not a valid beat. */
export function parseHeartbeat(body: unknown): HeartbeatPayload | undefined {
  if (!isPlainObject(body)) return undefined;
  const { source, ts, bootId, checks, detail } = body;
  if (typeof source !== "string" || source.length === 0 || source.length > MAX_SOURCE_CHARS) return undefined;
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return undefined;
  if (bootId !== undefined && (typeof bootId !== "string" || bootId.length > MAX_BOOT_ID_CHARS)) return undefined;
  if (!isPlainObject(checks)) return undefined;
  const entries = Object.entries(checks);
  if (entries.length === 0 || entries.length > MAX_CHECKS) return undefined;
  const cleanChecks: Record<string, boolean> = {};
  for (const [name, value] of entries) {
    if (name.length === 0 || name.length > MAX_CHECK_NAME_CHARS || typeof value !== "boolean") return undefined;
    cleanChecks[name] = value;
  }
  if (detail !== undefined) {
    if (!isPlainObject(detail)) return undefined;
    for (const [name, value] of Object.entries(detail)) {
      if (name.length === 0 || name.length > MAX_CHECK_NAME_CHARS || typeof value !== "string" || value.length > MAX_DETAIL_CHARS) return undefined;
    }
  }
  return {
    source,
    ts,
    ...(bootId !== undefined ? { bootId } : {}),
    checks: cleanChecks,
    ...(detail !== undefined ? { detail: detail as Record<string, string> } : {}),
  };
}

/** What the cron's evaluation decided (and the messages derive from). */
export interface HeartbeatEvaluation {
  /** True when there is no beat at all, or the last one is HEARTBEAT_STALE_MS old or more. */
  silent: boolean;
  lastAt?: number;
  silenceMs?: number;
  /** Checks that were false on the latest beat and the one before it. */
  failing: string[];
  /** One alert for a newly opened incident. */
  shouldAlert: boolean;
  /** The one second alert 20 min into an incident that never recovered. */
  shouldEscalate: boolean;
  /** The incident that was open is over: the beat is back / the checks pass. */
  recovered: boolean;
  reason: "ok" | "stale" | "failing";
  /** Refused beat POSTs since the last accepted beat, when there were 2 or more (named in the silent alert). */
  refusals?: HeartbeatRefusals;
}

/**
 * Pure decision for one cron run: silent (no beat in 4 min) or failing (a check false on 2
 * consecutive beats) opens an incident with one alert; while it stays open there is no repeat,
 * only the single 20-minute escalation; everything back to ok closes it with one recovery.
 */
export function evaluateHeartbeat(input: { now: number; record?: HeartbeatRecord; incident?: HeartbeatIncidentState; refusals?: HeartbeatRefusals }): HeartbeatEvaluation {
  const { now, record, incident, refusals } = input;
  const lastAt = record?.receivedAt;
  const silenceMs = lastAt === undefined ? undefined : Math.max(0, now - lastAt);
  // Silent is decided by accepted beats only: a refused POST never refreshes this clock.
  const silent = lastAt === undefined || silenceMs! >= HEARTBEAT_STALE_MS;
  const failing = silent
    ? []
    : Object.entries(record!.checks)
        .filter(([name, ok]) => ok === false && record!.prevChecks?.[name] === false)
        .map(([name]) => name);
  const reason: HeartbeatEvaluation["reason"] = silent ? "stale" : failing.length > 0 ? "failing" : "ok";
  const open = incident?.active === true;
  // Refusals since the last accepted beat: named in the silent alert when there are 2 or more.
  const named = silent && refusals !== undefined && refusals.count >= 2 ? refusals : undefined;
  const base = { silent, ...(lastAt !== undefined ? { lastAt } : {}), ...(silenceMs !== undefined ? { silenceMs } : {}), failing, shouldAlert: false, shouldEscalate: false, recovered: false, reason, ...(named ? { refusals: named } : {}) };
  if (reason === "ok") return { ...base, recovered: open };
  const kind: "stale" | "failing" = reason === "stale" ? "stale" : "failing";
  // A different kind of incident opens right away (the beat came back but checks fail, or vice versa).
  if (!open || incident?.kind !== kind || incident.openedAt === undefined) return { ...base, shouldAlert: true };
  const shouldEscalate = incident.escalatedAt === undefined && now - incident.openedAt >= HEARTBEAT_ESCALATE_MS;
  return { ...base, shouldEscalate };
}

/** UTC "HH:MM UTC" for alert lines. */
function utcClock(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

/** The alert for a silent box (no beat for 4 min, or never any beat). */
export function heartbeatSilentMessage(input: { now: number; lastReceivedAt?: number; bootId?: string; source?: string; refusals?: HeartbeatRefusals }): string {
  const last = input.lastReceivedAt === undefined ? "no heartbeat ever received" : `last beat ${utcClock(input.lastReceivedAt)}${input.bootId ? `, boot ${input.bootId}` : ""}`;
  const minutes = input.lastReceivedAt === undefined ? undefined : Math.floor((input.now - input.lastReceivedAt) / 60_000);
  const silence = minutes === undefined ? "" : ` (no beat for ${minutes} min)`;
  const who = input.source ? `${input.source}` : "dl-test";
  const refused = input.refusals && input.refusals.count >= 2
    ? ` ${input.refusals.count} refused beats since ${utcClock(input.lastReceivedAt ?? input.refusals.firstAt)} (last: ${input.refusals.reason}) — likely HEARTBEAT_KEY, not the box.`
    : "";
  return `${HEARTBEAT_MENTIONS} ${who} heartbeat silent${silence}: ${last}.${refused} Off-box watcher: the box may be down, or its timers/sshd broken. Runbook: ${HEARTBEAT_RUNBOOK_LINE}.`;
}

/** The alert for checks that failed on 2 consecutive beats, naming them (with their detail when given). */
export function heartbeatFailingMessage(input: { now: number; failing: string[]; detail?: Record<string, string> }): string {
  const names = input.failing.map((name) => {
    const detail = input.detail?.[name];
    return detail ? `${name} (${detail})` : name;
  });
  return `${HEARTBEAT_MENTIONS} dl-test heartbeat check failing on 2 consecutive beats: ${names.join(", ")}. Runbook: ${HEARTBEAT_RUNBOOK_LINE}.`;
}

/**
 * The one follow-up 20 minutes into an incident that has not recovered: plain text to Ash and
 * Mateo, a follow-up to the alert above (no "escalate to Sina" wording: that call is Ash's).
 */
export function heartbeatFollowUpMessage(input: { now: number; kind: "stale" | "failing"; openedAt?: number; silenceMs?: number; failing?: string[] }): string {
  const since = input.openedAt !== undefined ? ` since ${utcClock(input.openedAt)}` : "";
  if (input.kind === "failing") return `${HEARTBEAT_MENTIONS} dl-test heartbeat follow-up (20 min): still failing${since}: ${(input.failing ?? []).join(", ") || "a check"}. Same alert as above; Runbook: ${HEARTBEAT_RUNBOOK_LINE}.`;
  const minutes = Math.max(1, Math.round((input.silenceMs ?? 0) / 60_000));
  return `${HEARTBEAT_MENTIONS} dl-test heartbeat follow-up (20 min): still silent${since} (no beat for ${minutes} min). Same alert as above; Runbook: ${HEARTBEAT_RUNBOOK_LINE}.`;
}

/** The one recovery line when a silent/failing incident ends. */
export function heartbeatRecoveredMessage(input: { now: number; reason: "stale" | "failing"; silenceMs?: number; failing?: string[] }): string {
  if (input.reason === "failing") return `dl-test heartbeat recovered: checks pass again (${(input.failing ?? []).join(", ") || "all checks"}).`;
  const minutes = Math.max(1, Math.round((input.silenceMs ?? 0) / 60_000));
  return `dl-test heartbeat recovered: beats are back after ${minutes} min dark.`;
}

/** What runHeartbeatWatch did, for POST /admin/heartbeat/check and tests. */
export interface HeartbeatWatchResult {
  evaluated: HeartbeatEvaluation;
  posted: "alert" | "escalate" | "recovered" | "none";
}

/** The HeartbeatObject's RPCs (heartbeat-object.ts): this module never touches the Directory. */
export interface HeartbeatStore {
  state(): Promise<{ record?: HeartbeatRecord; incident?: HeartbeatIncidentState; refusals?: HeartbeatRefusals }>;
  saveIncident(input: { incident: HeartbeatIncidentState | null }): Promise<void>;
}

/** What runHeartbeatWatch needs from env: the HEARTBEAT DO binding and the #product-eng webhook. */
export interface HeartbeatWatchEnv {
  HEARTBEAT?: { getByName(name: string): HeartbeatStore };
  PRODUCT_ENG_WEBHOOK_URL?: string;
  SLACK_ALERT_WEBHOOK_URL?: string;
  /** True on the staging Worker (SITE_BASE_URL https://staging.dl.new): every post is marked TEST (not real). */
  staging?: boolean;
}

/** The HeartbeatObject's name in its namespace. */
export const HEARTBEAT_OBJECT_NAME = "heartbeat";

/**
 * One cron run of the off-box watcher: read the last beat and the incident from the HEARTBEAT DO,
 * decide, post one #product-eng line when the decision calls for it, then store the incident
 * change. The incident state moves only when the post succeeded, so a failed Slack post is
 * retried on the next run. Never touches the Directory DO.
 */
export async function runHeartbeatWatch(env: HeartbeatWatchEnv, fetcher: Fetch, now: () => number): Promise<HeartbeatWatchResult> {
  const at = now();
  const stub = env.HEARTBEAT?.getByName(HEARTBEAT_OBJECT_NAME);
  if (!stub) {
    console.error("dl-test heartbeat: no HEARTBEAT binding; watcher skipped");
    return { evaluated: evaluateHeartbeat({ now: at }), posted: "none" };
  }
  const { record, incident, refusals } = await stub.state();
  const evaluated = evaluateHeartbeat({ now: at, record, incident, refusals });
  const none: HeartbeatWatchResult = { evaluated, posted: "none" };
  if (!evaluated.shouldAlert && !evaluated.shouldEscalate && !evaluated.recovered) return none;
  const webhook = env.PRODUCT_ENG_WEBHOOK_URL ?? env.SLACK_ALERT_WEBHOOK_URL;
  if (!webhook) {
    console.error("dl-test heartbeat: no #product-eng webhook configured; alert not posted");
    return none;
  }
  let text: string;
  let posted: HeartbeatWatchResult["posted"];
  let next: HeartbeatIncidentState | null;
  if (evaluated.recovered) {
    posted = "recovered";
    text = heartbeatRecoveredMessage({ now: at, reason: incident?.kind ?? "stale", ...(evaluated.silenceMs !== undefined ? { silenceMs: evaluated.silenceMs } : {}), failing: incident?.failing });
    next = null;
  } else if (evaluated.shouldAlert) {
    const kind = evaluated.reason === "failing" ? "failing" : "stale";
    posted = "alert";
    text = kind === "stale"
      ? heartbeatSilentMessage({ now: at, ...(record?.receivedAt !== undefined ? { lastReceivedAt: record.receivedAt } : {}), ...(record?.bootId ? { bootId: record.bootId } : {}), ...(record?.source ? { source: record.source } : {}), ...(evaluated.refusals ? { refusals: evaluated.refusals } : {}) })
      : heartbeatFailingMessage({ now: at, failing: evaluated.failing, detail: record?.detail });
    next = { active: true, kind, openedAt: at, ...(kind === "failing" ? { failing: evaluated.failing } : {}), firstAlertAt: at };
  } else {
    posted = "escalate";
    const kind = incident?.kind ?? (evaluated.reason === "failing" ? "failing" : "stale");
    text = heartbeatFollowUpMessage({ now: at, kind, ...(incident?.openedAt !== undefined ? { openedAt: incident.openedAt } : {}), ...(evaluated.silenceMs !== undefined ? { silenceMs: evaluated.silenceMs } : {}), failing: incident?.failing ?? evaluated.failing });
    next = { ...(incident ?? { active: true, openedAt: at }), escalatedAt: at };
  }
  // Sina, 19 Dec: a proof run never posts to #product-eng looking like a real alert.
  const message = env.staging === true ? `TEST (not real): ${text}` : text;
  const sent = await postSlackText(webhook, message, fetcher, 5000, "dl-test heartbeat");
  if (!sent) return none;
  await stub.saveIncident({ incident: next });
  return { evaluated, posted };
}
