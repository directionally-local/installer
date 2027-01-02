import type { Ctx } from "./app.js";
import { directory } from "./directory-rpc.js";
import type { FreeConfig } from "./config.js";
import { json } from "./errors.js";
import { plausibleEmail } from "./email-guard.js";
import { timingSafeEqual } from "../../shared/src/auth.js";
import { DAY_MS, weekStart } from "./week.js";

/**
 * The shared email log (ENG-674): one queryable record of every outbound user email, written by
 * the broadcast path and readable by agents over HTTPS with EMAIL_LOG_TOKEN. The Directory owns
 * the SQLite table; this module holds the types, validation, query parsing and routes.
 */

export type EmailLogSource = "send_email" | "mailbox" | "broadcast" | "automated";

export interface EmailLogEntry {
  address: string;
  subject: string;
  purpose: string;
  sender: string;
  ts: number;
  messageId: string;
  source: EmailLogSource;
  agent?: string | null;
  createdAt?: number;
  skipReason?: string | null;
}

export interface EmailLogRow {
  address: string;
  subject: string;
  purpose: string;
  sender: string;
  ts: number;
  messageId: string;
  source: EmailLogSource;
  agent: string | null;
  skipReason: string | null;
}

export interface EmailLogFilter {
  from?: number;
  to?: number;
  sender?: string;
  address?: string;
  purpose?: string;
  limit?: number;
}

export interface EmailLogCheck {
  found: boolean;
  count: number;
  lastTs: number | null;
  entries: EmailLogRow[];
}

export interface EmailLogCheckQuery {
  address: string;
  purpose: string;
  days: number;
  since: number;
}

export const EMAIL_LOG_SCHEMA = [
  // Every outbound user email (ENG-674): one row per (message_id, address), so a Gmail Sent
  // backfill and a live write cannot double count. Addresses, senders and message ids are stored
  // lower-case; purpose is trimmed and lower-case.
  `CREATE TABLE IF NOT EXISTS email_log (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     address    TEXT NOT NULL,
     subject    TEXT NOT NULL,
     purpose    TEXT NOT NULL,
     sender     TEXT NOT NULL,
     ts         INTEGER NOT NULL,
     message_id TEXT NOT NULL,
     source     TEXT NOT NULL,
     agent      TEXT,
     created_at INTEGER NOT NULL,
     skip_reason TEXT
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS email_log_message_address ON email_log (message_id, address)`,
  `CREATE INDEX IF NOT EXISTS email_log_ts ON email_log (ts)`,
  `CREATE INDEX IF NOT EXISTS email_log_address ON email_log (address)`,
];

/** An address as the log stores it: trimmed and lower-case. */
export function normaliseAddress(value: string): string {
  return value.trim().toLowerCase();
}

/** A message id as the log stores it: angle brackets stripped, trimmed and lower-case. */
export function normaliseMessageId(value: string): string {
  return value.replace(/[<>]/g, "").trim().toLowerCase();
}

/** Validates and normalises one entry from a POST /email-log body. */
export function parseEmailLogEntry(raw: unknown): { ok: true; value: EmailLogEntry } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, message: "Each entry must be an object." };
  const r = raw as Record<string, unknown>;
  if (typeof r.address !== "string") return { ok: false, message: "address must be a string." };
  const address = normaliseAddress(r.address);
  if (!plausibleEmail(address)) return { ok: false, message: "address must be a valid email address." };
  if (typeof r.sender !== "string") return { ok: false, message: "sender must be a string." };
  const sender = normaliseAddress(r.sender);
  if (!plausibleEmail(sender)) return { ok: false, message: "sender must be a valid email address." };
  if (typeof r.subject !== "string") return { ok: false, message: "subject must be a string." };
  const subject = r.subject;
  if (subject.length < 1 || subject.length > 300 || subject.trim() === "") return { ok: false, message: "subject must be 1 to 300 characters." };
  if (typeof r.purpose !== "string") return { ok: false, message: "purpose must be a string." };
  const purpose = r.purpose.trim().toLowerCase();
  if (purpose.length < 1 || purpose.length > 80) return { ok: false, message: "purpose must be 1 to 80 characters." };
  const ts = r.ts;
  if (typeof ts !== "number" || !Number.isInteger(ts) || ts <= 0) return { ok: false, message: "ts must be a positive integer (Unix ms)." };
  if (typeof r.messageId !== "string") return { ok: false, message: "messageId must be a string." };
  const messageId = normaliseMessageId(r.messageId);
  if (messageId.length < 1 || messageId.length > 512) return { ok: false, message: "messageId must be 1 to 512 characters." };
  const source = r.source;
  if (source !== "send_email" && source !== "mailbox" && source !== "broadcast" && source !== "automated") return { ok: false, message: "source must be send_email, mailbox, broadcast or automated." };
  let agent: string | null = null;
  if (r.agent !== undefined && r.agent !== null) {
    if (typeof r.agent !== "string") return { ok: false, message: "agent must be a string." };
    if (r.agent.length > 40) return { ok: false, message: "agent can be at most 40 characters." };
    agent = r.agent;
  }
  let createdAt: number | undefined;
  if (r.createdAt !== undefined && r.createdAt !== null) {
    if (typeof r.createdAt !== "number" || !Number.isInteger(r.createdAt) || r.createdAt <= 0) return { ok: false, message: "createdAt must be a positive integer (Unix ms)." };
    createdAt = r.createdAt;
  }
  let skipReason: string | undefined;
  if (r.skipReason !== undefined && r.skipReason !== null) {
    if (typeof r.skipReason !== "string") return { ok: false, message: "skipReason must be a string." };
    const normalised = r.skipReason.trim().toLowerCase();
    if (normalised.length < 1 || normalised.length > 80) return { ok: false, message: "skipReason must be 1 to 80 characters." };
    skipReason = normalised;
  }
  return {
    ok: true,
    value: {
      address,
      subject,
      purpose,
      sender,
      ts,
      messageId,
      source,
      agent,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(skipReason !== undefined ? { skipReason } : {}),
    },
  };
}

function parseDateBoundary(raw: string, endOfDay: boolean): number | undefined {
  const value = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const ms = Date.parse(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Parses GET /email-log (and the admin read) query params into a filter. */
export function parseEmailLogListQuery(params: URLSearchParams): { ok: true; value: EmailLogFilter } | { ok: false; message: string } {
  const filter: EmailLogFilter = {};
  const fromRaw = params.get("from");
  if (fromRaw !== null && fromRaw.trim() !== "") {
    const from = parseDateBoundary(fromRaw, false);
    if (from === undefined) return { ok: false, message: "from must be YYYY-MM-DD or an ISO datetime." };
    filter.from = from;
  }
  const toRaw = params.get("to");
  if (toRaw !== null && toRaw.trim() !== "") {
    const to = parseDateBoundary(toRaw, true);
    if (to === undefined) return { ok: false, message: "to must be YYYY-MM-DD or an ISO datetime." };
    filter.to = to;
  }
  const sender = params.get("sender");
  if (sender !== null && sender.trim() !== "") filter.sender = normaliseAddress(sender);
  const address = params.get("address");
  if (address !== null && address.trim() !== "") filter.address = normaliseAddress(address);
  const purpose = params.get("purpose");
  if (purpose !== null && purpose.trim() !== "") filter.purpose = purpose.trim().toLowerCase();
  const limitRaw = params.get("limit");
  if (limitRaw === null || limitRaw.trim() === "") filter.limit = 100;
  else {
    const limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { ok: false, message: "limit must be an integer from 1 to 500." };
    filter.limit = limit;
  }
  return { ok: true, value: filter };
}

/** Parses GET /email-log/check query params: address and purpose required, days 1..90 (default 14). */
export function parseEmailLogCheckQuery(params: URLSearchParams, now: number): { ok: true; value: EmailLogCheckQuery } | { ok: false; message: string } {
  const addressRaw = params.get("address");
  if (addressRaw === null || addressRaw.trim() === "") return { ok: false, message: "address is required." };
  const address = normaliseAddress(addressRaw);
  if (!plausibleEmail(address)) return { ok: false, message: "address must be a valid email address." };
  const purposeRaw = params.get("purpose");
  if (purposeRaw === null || purposeRaw.trim() === "") return { ok: false, message: "purpose is required." };
  const purpose = purposeRaw.trim().toLowerCase();
  if (purpose.length > 80) return { ok: false, message: "purpose can be at most 80 characters." };
  const daysRaw = params.get("days");
  let days = 14;
  if (daysRaw !== null && daysRaw.trim() !== "") {
    days = Number(daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return { ok: false, message: "days must be an integer from 1 to 90." };
  }
  return { ok: true, value: { address, purpose, days, since: now - days * DAY_MS } };
}

async function emailLogPost(c: Ctx): Promise<Response> {
  let body: unknown;
  try {
    body = await c.request.json();
  } catch {
    return json({ error: "Send a JSON object: { entries: [...] }." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Send a JSON object: { entries: [...] }." }, 400);
  const rawEntries = (body as Record<string, unknown>).entries;
  if (!Array.isArray(rawEntries)) return json({ error: "entries must be a list." }, 400);
  if (rawEntries.length < 1 || rawEntries.length > 500) return json({ error: "entries must have 1 to 500 items." }, 400);
  const entries: EmailLogEntry[] = [];
  for (const raw of rawEntries) {
    const parsed = parseEmailLogEntry(raw);
    if (!parsed.ok) return json({ error: parsed.message }, 400);
    entries.push(parsed.value);
  }
  const { inserted } = await directory(c).logEmailEntries(entries);
  return json({ inserted });
}

async function emailLogList(c: Ctx): Promise<Response> {
  const parsed = parseEmailLogListQuery(c.url.searchParams);
  if (!parsed.ok) return json({ error: parsed.message }, 400);
  const entries = await directory(c).listEmailLog(parsed.value);
  return json({ entries });
}

async function emailLogCheck(c: Ctx): Promise<Response> {
  const parsed = parseEmailLogCheckQuery(c.url.searchParams, c.now());
  if (!parsed.ok) return json({ error: parsed.message }, 400);
  const { address, purpose, days, since } = parsed.value;
  const result = await directory(c).checkEmailLog({ address, purpose, since });
  return json({ address, purpose, days, ...result });
}

/** The machine route: POST /email-log, GET /email-log and GET /email-log/check, bearer-token only. */
export async function emailLogRoute(c: Ctx, method: string, path: string): Promise<Response> {
  const expected = c.env.EMAIL_LOG_TOKEN?.trim();
  if (!expected) return json({ error: "email_log_unconfigured" }, 503);
  const header = c.request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || !timingSafeEqual(match[1] ?? "", expected)) return json({ error: "unauthorized" }, 401);
  if (path === "/email-log") {
    if (method === "POST") return emailLogPost(c);
    if (method === "GET") return emailLogList(c);
    return json({ error: "method_not_allowed" }, 405);
  }
  if (path === "/email-log/check") {
    if (method !== "GET") return json({ error: "method_not_allowed" }, 405);
    return emailLogCheck(c);
  }
  return json({ error: "not_found" }, 404);
}

/** The admin read (GET /admin/emails/log): same filters, already behind the admin session check. */
export async function adminEmailLog(c: Ctx, _config: FreeConfig): Promise<Response> {
  const parsed = parseEmailLogListQuery(c.url.searchParams);
  if (!parsed.ok) return json({ error: parsed.message }, 400);
  const store = directory(c);
  const [entries, capSkips] = await Promise.all([store.listEmailLog(parsed.value), store.emailCapSkips(c.now())]);
  return json({ entries, capSkips });
}

/** ENG-703: the admin read (GET /admin/emails/stats): unsubscribe counts and email volume, counts only. */
export async function adminEmailStats(c: Ctx): Promise<Response> {
  const daysRaw = c.url.searchParams.get("days");
  let days = 7;
  if (daysRaw !== null && daysRaw.trim() !== "") {
    days = Number(daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return json({ error: "days must be an integer from 1 to 90." }, 400);
  }
  const now = c.now();
  const since = now - days * DAY_MS;
  const weekStartMs = weekStart(now);
  const stats = await directory(c).emailStats({ since, weekStart: weekStartMs });
  return json({ now, days, since, weekStart: weekStartMs, unsubscribed: stats.unsubscribed, volume: stats.volume });
}
