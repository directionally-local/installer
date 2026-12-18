import { sha256Hex } from "../../shared/src/auth.js";
import { escapeHtml } from "../../shared/src/html.js";
import { DAY_MS } from "./week.js";
import { FOOTER } from "./user-emails.js";

/**
 * One-off emails from the owner to a filtered set of people (check-ins):
 * POST /admin/emails/broadcast {subject, text, audience, signedUpFrom?, signedUpTo?, dryRun, skipIfSent?, githubIds?, waiveCap?}.
 * With githubIds, only those accounts are candidates; every other rule still applies to them.
 * An optional waiveCap (admin-only one-off exception) skips ENG-704's per-person email cap for
 * this broadcast only.
 * The copy has no em or en dashes (refused). It is usually lowercase like user-emails.ts, but
 * capitals aren't refused: proper nouns ("GPT-6", "OpenAI") are fine, and the dashboard only
 * notes "has capitals". Its id is a hash of the subject and text (and the html, when there is
 * one), so the same message never goes to the same person twice, however often the call is
 * retried and whatever the filters. An optional html body goes beside the plain text; the stop
 * link is always added to it server-side (broadcastHtml), never taken from the caller.
 */

export type BroadcastAudience = "full" | "basic" | "starter" | "all";

export interface BroadcastRequest {
  subject: string;
  text: string;
  /** The html body beside the text, trimmed; undefined for a plain-text-only email. */
  html?: string;
  audience: BroadcastAudience;
  /** Signed up (people.admitted_at) at or after this, Unix ms; null for no bound. */
  from: number | null;
  /** Signed up before this, Unix ms; null for no bound. A plain date includes that whole day. */
  to: number | null;
  dryRun: boolean;
  /** An earlier broadcast's id: people it was sent to are skipped (resending a reworded email to the rest). */
  skipIfSent: string | null;
  /** Only these accounts (GitHub ids) are candidates, still filtered by every other rule; null for no list. */
  githubIds?: number[] | null;
  /**
   * Admin-only one-off exception; true skips ENG-704's per-person email cap (same-day, weekly,
   * paid fortnight) for this broadcast only; dedupe, active/stop/admin filters, attempt rule and
   * daily budget still apply.
   */
  waiveCap: boolean;
}

/** The email calendar shown before a broadcast send (Sina's schedule of user emails). */
export const EMAIL_CALENDAR_URL = "https://spacesheep.dev/@sina/email-calendar";

export const MAX_BROADCAST_SUBJECT = 200;
export const MAX_BROADCAST_TEXT = 10_000;
export const MAX_BROADCAST_HTML = 50_000;
/** At most this many sends per call; call again (same subject and text) for the rest. */
export const BROADCAST_BATCH = 100;
/** At most this many accounts in an explicit recipient list (githubIds). */
export const MAX_BROADCAST_GITHUB_IDS = 500;

const URL_OR_ADDRESS = /\bhttps?:\/\/[^\s<>"]+|[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+/g;

/** Why the copy is refused, or undefined when it's fine. */
export function broadcastCopyProblem(subject: string, text: string, html?: string): string | undefined {
  const parts: Array<readonly [string, string]> = [["subject", subject], ["text", text]];
  if (html !== undefined) parts.push(["html", html]);
  for (const [name, value] of parts) {
    if (/[—–]|&(?:mdash|ndash);/i.test(value)) return `The ${name} has an em or en dash; use a comma, a colon or a new sentence.`;
  }
  if (/[\r\n]/.test(subject)) return "The subject is one line.";
  return undefined;
}

/** Whether the subject or text has a capital letter outside URLs and addresses: a note, never a refusal. */
export function hasCapitals(subject: string, text: string): boolean {
  return [subject, text].some((value) => /[A-Z]/.test(value.replace(URL_OR_ADDRESS, "")));
}

/** Line breaks as typed, whatever the browser sent (a form posts CRLF): "\n" only, so the id is the same either way. */
export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * The optional html body, checked: trimmed, 1 to MAX_BROADCAST_HTML characters. Absent, null or
 * blank is no html at all (a plain-text-only email).
 */
export function parseHtml(html: unknown): { ok: true; html: string | undefined } | { ok: false; message: string } {
  if (html === undefined || html === null) return { ok: true, html: undefined };
  if (typeof html !== "string") return { ok: false, message: `The html is 1 to ${MAX_BROADCAST_HTML} characters.` };
  const trimmed = html.trim();
  if (trimmed === "") return { ok: true, html: undefined };
  if (trimmed.length > MAX_BROADCAST_HTML) return { ok: false, message: `The html is 1 to ${MAX_BROADCAST_HTML} characters.` };
  return { ok: true, html: trimmed };
}

/**
 * The subject and text of a one-off email, checked: trimmed subject, text with trailing space
 * removed. With an html body, it is checked too (parseHtml) and returned trimmed.
 */
export function parseCopy(subject: unknown, text: unknown, html?: unknown): { ok: true; subject: string; text: string; html?: string } | { ok: false; message: string } {
  if (typeof subject !== "string" || subject.trim() === "" || subject.length > MAX_BROADCAST_SUBJECT) return { ok: false, message: `Send a subject and a text. The subject is 1 to ${MAX_BROADCAST_SUBJECT} characters.` };
  if (typeof text !== "string" || text.trim() === "" || text.length > MAX_BROADCAST_TEXT) return { ok: false, message: `The text is 1 to ${MAX_BROADCAST_TEXT} characters.` };
  const parsedHtml = parseHtml(html);
  if (!parsedHtml.ok) return { ok: false, message: parsedHtml.message };
  const problem = broadcastCopyProblem(subject, text, parsedHtml.html);
  if (problem) return { ok: false, message: problem };
  return { ok: true, subject: subject.trim(), text: normalizeLineBreaks(text).replace(/\s+$/, ""), ...(parsedHtml.html !== undefined ? { html: parsedHtml.html } : {}) };
}

/** "2026-11-01" (the start of that UTC day) or a full ISO time. */
function parseTime(value: unknown, endOfDay: boolean): number | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "invalid";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const at = Date.parse(dateOnly ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(at)) return "invalid";
  return dateOnly && endOfDay ? at + DAY_MS : at;
}

export function parseBroadcast(body: Record<string, unknown>): { ok: true; value: BroadcastRequest } | { ok: false; message: string } {
  const usage =
    'Send {subject, text, html?, audience: "full" | "basic" | "starter" | "all", signedUpFrom?, signedUpTo?, dryRun: true | false, skipIfSent?, githubIds?, waiveCap?: true | false}; the dates are "YYYY-MM-DD" or ISO times.';
  const { audience, dryRun } = body;
  const copy = parseCopy(body.subject, body.text, body.html);
  if (!copy.ok) return { ok: false, message: copy.message };
  if (audience !== "full" && audience !== "basic" && audience !== "starter" && audience !== "all") return { ok: false, message: usage };
  if (typeof dryRun !== "boolean") return { ok: false, message: `${usage} dryRun is required, so a send is never an accident.` };
  const from = parseTime(body.signedUpFrom, false);
  const to = parseTime(body.signedUpTo, true);
  if (from === "invalid" || to === "invalid") return { ok: false, message: usage };
  const skip = body.skipIfSent;
  if (skip !== undefined && skip !== null && (typeof skip !== "string" || !/^b[0-9a-f]{16}$/.test(skip))) return { ok: false, message: `${usage} skipIfSent is an earlier broadcast's id.` };
  const githubIds = parseGithubIds(body.githubIds);
  if (githubIds === "invalid") return { ok: false, message: `${usage} githubIds is a list of 1 to ${MAX_BROADCAST_GITHUB_IDS} GitHub account ids (positive whole numbers).` };
  if (body.waiveCap !== undefined && typeof body.waiveCap !== "boolean") return { ok: false, message: `${usage} waiveCap is true or false.` };
  return { ok: true, value: { subject: copy.subject, text: copy.text, ...(copy.html !== undefined ? { html: copy.html } : {}), audience, from, to, dryRun, skipIfSent: typeof skip === "string" ? skip : null, githubIds, waiveCap: body.waiveCap === true } };
}

/** An optional explicit recipient list: 1 to MAX_BROADCAST_GITHUB_IDS positive integer ids, duplicates dropped. */
function parseGithubIds(value: unknown): number[] | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BROADCAST_GITHUB_IDS) return "invalid";
  if (!value.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) return "invalid";
  return [...new Set(value as number[])];
}

/** The audience narrowed to an explicit recipient list, when there is one; order kept. */
export function onlyListed<T extends { githubId: number }>(audience: T[], githubIds: number[] | null | undefined): T[] {
  if (!githubIds) return audience;
  const listed = new Set(githubIds);
  return audience.filter((person) => listed.has(person.githubId));
}

/**
 * The id recorded per person (user_emails kind "broadcast", period = id). The html, when there is
 * one, is part of it: adding or changing it is a different email. Without html the hashed string
 * is exactly the one it always was, so ids of plain-text broadcasts never change.
 */
export async function broadcastId(subject: string, text: string, html?: string): Promise<string> {
  const copy = html === undefined ? `broadcast:${subject}\n${text}` : `broadcast:${subject}\n${text}\n${html}`;
  return `b${(await sha256Hex(copy)).slice(0, 16)}`;
}

/** The text with the same stop footer every user email has. */
export function broadcastBody(text: string, unsubscribeUrl: string): string {
  return `${text}\n\n${FOOTER.replace("{unsubscribeUrl}", unsubscribeUrl)}\n`;
}

/**
 * The html body with the same stop footer, added here: the caller's html never has to carry the
 * stop link, and a broadcast always has one. The footer is a small muted paragraph after a blank
 * line, the same words as FOOTER, with the link escaped.
 */
export function broadcastHtml(html: string, unsubscribeUrl: string): string {
  const words = escapeHtml(FOOTER.replace("{unsubscribeUrl}", ""));
  const link = `<a href="${escapeHtml(unsubscribeUrl)}">${escapeHtml(unsubscribeUrl)}</a>`;
  const footer = `<p style="font-size: 12px; opacity: 0.7">${words}${link}</p>`;
  const closing = [...html.matchAll(/<\/body\s*>/gi)].at(-1);
  if (closing?.index !== undefined) {
    return `${html.slice(0, closing.index)}\n\n${footer}\n${html.slice(closing.index)}`;
  }
  return `${html}\n\n${footer}`;
}
