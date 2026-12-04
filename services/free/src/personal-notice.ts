import type { Sql } from "./dashboard-data.js";
import { DAY_MS } from "./week.js";

/**
 * A personal in-tool notice with a claim page (ENG-97): an admin writes one line for one person,
 * shown in their coding agent with a link to their own claim page on dl.new, where they claim a
 * one-time token grant (ENG-95's grantTopup, id `claim:<token>`).
 *
 *   POST   /admin/notice {githubId, text, expiresAt, grantTokens?, grantExpiresAt?} → {token, claimUrl}
 *   GET    /admin/notices → {notices}
 *   DELETE /admin/notice/:githubId
 *   GET    /v1/claim/:token  (public, CORS for dl.new) → ClaimView; opening it sets clickedAt
 *   POST   /v1/claim/:token {contact?} → applies the grant once, keeps the contact → ClaimView
 *
 * Shown out of band, never in the answer: the text (no claim URL) rides in the response's
 * `x-dl-notice` header, and the claim link is on the person's dl.new/usage card. At most once a
 * UTC day, until it expires, its link is opened, it is claimed, or deleted. The Directory keeps
 * the notices (one current per person; a replaced or deleted one is kept, marked, and its link is
 * dead); the person's AccountObject keeps a copy of the current one, so the request path reads it
 * in the reservation it makes anyway (no extra call unless one is due).
 */

/** grantTokens when the admin leaves it out: real tokens, like ENG-95's realTokens. */
export const DEFAULT_CLAIM_GRANT_TOKENS = 50_000_000;
/** A notice's text: at most this many characters (one line). */
export const NOTICE_TEXT_MAX = 300;
/** A notice lasts at most this long. */
export const NOTICE_MAX_MS = 366 * DAY_MS;
/** A claim's grant lasts this long when grantExpiresAt is left out. */
export const DEFAULT_CLAIM_GRANT_MS = 30 * DAY_MS;
export const CONTACT_KINDS = ["telegram", "whatsapp", "x"] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];
export const CONTACT_MAX = 100;
/** The claim token: 32 random bytes, base64url (43 characters). */
export const CLAIM_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Clubs by all-time real tokens, highest first. */
export const CLUBS = [
  { club: "1B", tokens: 1_000_000_000 },
  { club: "500M", tokens: 500_000_000 },
  { club: "100M", tokens: 100_000_000 },
] as const;
export type Club = (typeof CLUBS)[number]["club"];

export function clubFor(tokens: number): Club | null {
  return CLUBS.find((entry) => tokens >= entry.tokens)?.club ?? null;
}

export const NOTICE_USAGE = `Send {githubId: number, text: "one line, at most ${NOTICE_TEXT_MAX} characters", expiresAt: Unix ms in the future (at most a year), grantTokens?: real tokens (default ${DEFAULT_CLAIM_GRANT_TOKENS}), grantExpiresAt?: Unix ms (default ${DEFAULT_CLAIM_GRANT_MS / DAY_MS} days after the claim)}.`;

export interface NoticeInput {
  githubId: number;
  text: string;
  expiresAt: number;
  grantTokens: number;
  grantExpiresAt: number | null;
}

/** POST /admin/notice's body, or "invalid" (NOTICE_USAGE). `maxGrant`: the most real tokens a grant may give. */
export function parseNotice(body: Record<string, unknown>, now: number, maxGrant: number): NoticeInput | "invalid" {
  const { githubId, expiresAt } = body;
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const grantTokens = body.grantTokens === undefined || body.grantTokens === null ? DEFAULT_CLAIM_GRANT_TOKENS : body.grantTokens;
  const grantExpiresAt = body.grantExpiresAt === undefined || body.grantExpiresAt === null ? null : body.grantExpiresAt;
  if (typeof githubId !== "number" || !Number.isSafeInteger(githubId) || githubId <= 0) return "invalid";
  // One line of printable text (no control characters): it goes in the x-dl-notice header.
  if (text === "" || text.length > NOTICE_TEXT_MAX || /[\u0000-\u001f\u007f]/.test(text)) return "invalid";
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + NOTICE_MAX_MS) return "invalid";
  if (typeof grantTokens !== "number" || !Number.isSafeInteger(grantTokens) || grantTokens <= 0 || grantTokens > maxGrant) return "invalid";
  if (grantExpiresAt !== null && (typeof grantExpiresAt !== "number" || !Number.isSafeInteger(grantExpiresAt) || grantExpiresAt <= now || grantExpiresAt > now + NOTICE_MAX_MS)) return "invalid";
  return { githubId, text, expiresAt, grantTokens, grantExpiresAt: grantExpiresAt as number | null };
}

/** POST /v1/claim's contact: absent (undefined), valid, or "invalid". */
export function parseContact(value: unknown): { kind: ContactKind; value: string } | undefined | "invalid" {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return "invalid";
  const { kind, value: raw } = value as Record<string, unknown>;
  if (typeof kind !== "string" || !(CONTACT_KINDS as readonly string[]).includes(kind)) return "invalid";
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "" || text.length > CONTACT_MAX || /[\u0000-\u001f\u007f]/.test(text)) return "invalid";
  return { kind: kind as ContactKind, value: text };
}

/** The stored line: the text and its claim URL (the URL is stripped before the header). */
export function noticeLine(text: string, claimUrl: string): string {
  return `${text} ${claimUrl}`;
}

export function claimUrlFor(webOrigin: string, token: string): string {
  return `${webOrigin}/claim/${token}`;
}

// ─── The Directory's table ──────────────────────────────────────────────────

/**
 * Every notice made, by claim token. A person has at most one current one (deleted_at NULL);
 * replacing or deleting it sets deleted_at, and its link stops working. seen_*: shown in the
 * tool (first time, count, last time); clicked_at: the claim page was first opened; claimed_at:
 * the grant was applied. The contact is what the person typed on the claim page (user content).
 */
export const PERSONAL_NOTICE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS personal_notices (
     token            TEXT PRIMARY KEY,
     github_id        INTEGER NOT NULL,
     text             TEXT NOT NULL,
     expires_at       INTEGER NOT NULL,
     grant_tokens     INTEGER NOT NULL,
     grant_expires_at INTEGER,
     created_at       INTEGER NOT NULL,
     created_by       TEXT NOT NULL,
     deleted_at       INTEGER,
     seen_at          INTEGER,
     seen_count       INTEGER NOT NULL DEFAULT 0,
     last_seen_at     INTEGER,
     clicked_at       INTEGER,
     claimed_at       INTEGER,
     contact_kind     TEXT,
     contact_value    TEXT,
     contact_at       INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS personal_notices_person ON personal_notices (github_id, deleted_at)`,
];

export interface NoticeRow {
  token: string;
  github_id: number;
  text: string;
  expires_at: number;
  grant_tokens: number;
  grant_expires_at: number | null;
  created_at: number;
  created_by: string;
  deleted_at: number | null;
  seen_at: number | null;
  seen_count: number;
  last_seen_at: number | null;
  clicked_at: number | null;
  claimed_at: number | null;
  contact_kind: string | null;
  contact_value: string | null;
  contact_at: number | null;
}

/** Makes `input` the person's current notice under `token`; their previous one is marked deleted. */
export function saveNotice(sql: Sql, input: NoticeInput & { token: string; now: number; createdBy: string }): void {
  sql.exec("UPDATE personal_notices SET deleted_at = ? WHERE github_id = ? AND deleted_at IS NULL", input.now, input.githubId);
  sql.exec(
    "INSERT INTO personal_notices (token, github_id, text, expires_at, grant_tokens, grant_expires_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    input.token,
    input.githubId,
    input.text,
    input.expiresAt,
    input.grantTokens,
    input.grantExpiresAt,
    input.now,
    input.createdBy,
  );
}

/** Marks the person's current notice deleted; its token, or undefined when there was none. */
export function deleteNotice(sql: Sql, githubId: number, now: number): string | undefined {
  const token = sql.exec<{ token: string }>("SELECT token FROM personal_notices WHERE github_id = ? AND deleted_at IS NULL", githubId).toArray()[0]?.token;
  if (token) sql.exec("UPDATE personal_notices SET deleted_at = ? WHERE token = ?", now, token);
  return token;
}

/** The current (not deleted) notice with this token. */
export function currentNotice(sql: Sql, token: string): NoticeRow | undefined {
  return sql.exec<NoticeRow>("SELECT * FROM personal_notices WHERE token = ? AND deleted_at IS NULL", token).toArray()[0];
}

/** The person's current notice: not deleted, not claimed, not expired. */
export function currentNoticeFor(sql: Sql, githubId: number, now: number): NoticeRow | undefined {
  return sql
    .exec<NoticeRow>("SELECT * FROM personal_notices WHERE github_id = ? AND deleted_at IS NULL AND claimed_at IS NULL AND expires_at > ?", githubId, now)
    .toArray()[0];
}

export function noticeSeen(sql: Sql, token: string, now: number): void {
  sql.exec("UPDATE personal_notices SET seen_at = COALESCE(seen_at, ?), seen_count = seen_count + 1, last_seen_at = ? WHERE token = ?", now, now, token);
}

/** Sets clicked_at the first time; true when this call set it. */
export function noticeClicked(sql: Sql, token: string, now: number): boolean {
  return sql.exec("UPDATE personal_notices SET clicked_at = ? WHERE token = ? AND clicked_at IS NULL RETURNING token", now, token).toArray().length > 0;
}

/** Sets claimed_at (the first time) and the contact (when given, the latest wins). */
export function noticeClaimed(sql: Sql, token: string, now: number, contact: { kind: ContactKind; value: string } | undefined): void {
  sql.exec("UPDATE personal_notices SET claimed_at = COALESCE(claimed_at, ?), clicked_at = COALESCE(clicked_at, ?) WHERE token = ?", now, now, token);
  if (contact) sql.exec("UPDATE personal_notices SET contact_kind = ?, contact_value = ?, contact_at = ? WHERE token = ?", contact.kind, contact.value, now, token);
}

/** The admin's list, newest first (current and past). */
export function listNotices(sql: Sql, limit = 500): Array<NoticeRow & { login: string | null }> {
  return sql
    .exec<NoticeRow & { login: string | null }>(
      "SELECT n.*, p.login AS login FROM personal_notices n LEFT JOIN people p ON p.github_id = n.github_id ORDER BY n.created_at DESC, n.token LIMIT ?",
      limit,
    )
    .toArray();
}

// ─── The AccountObject's copy ───────────────────────────────────────────────

/**
 * The person's current notice, for the request path: the line to show, until when, whether it
 * stopped (its link was opened or it was claimed), and the UTC day it was last shown.
 */
export const ACCOUNT_NOTICE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS personal_notice (
     id         INTEGER PRIMARY KEY CHECK (id = 1),
     token      TEXT NOT NULL,
     line       TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     stopped    INTEGER NOT NULL DEFAULT 0,
     shown_day  INTEGER
   )`,
];

export function setAccountNotice(sql: Sql, input: { token: string; line: string; expiresAt: number }): void {
  sql.exec("INSERT OR REPLACE INTO personal_notice (id, token, line, expires_at, stopped, shown_day) VALUES (1, ?, ?, ?, 0, NULL)", input.token, input.line, input.expiresAt);
}

/** Stops the notice with `token` (link opened, claimed); null: removes whatever notice there is. */
export function stopAccountNotice(sql: Sql, token: string | null): void {
  if (token === null) sql.exec("DELETE FROM personal_notice");
  else sql.exec("UPDATE personal_notice SET stopped = 1 WHERE token = ?", token);
}

/** Whether a notice is due now: there is one, not stopped, not expired, not shown this UTC day. */
export function accountNoticeDue(sql: Sql, now: number): boolean {
  return sql.exec("SELECT 1 FROM personal_notice WHERE stopped = 0 AND expires_at > ? AND (shown_day IS NULL OR shown_day <> ?)", now, Math.floor(now / DAY_MS)).toArray().length > 0;
}

/** Takes today's showing: the line and its token when due (and marks today), else undefined. */
export function claimAccountNotice(sql: Sql, now: number): { token: string; line: string } | undefined {
  const row = sql
    .exec<{ token: string; line: string }>(
      "UPDATE personal_notice SET shown_day = ? WHERE stopped = 0 AND expires_at > ? AND (shown_day IS NULL OR shown_day <> ?) RETURNING token, line",
      Math.floor(now / DAY_MS),
      now,
      Math.floor(now / DAY_MS),
    )
    .toArray()[0];
  return row ? { token: row.token, line: row.line } : undefined;
}
