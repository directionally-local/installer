/**
 * Alert delivery for the stats feed Worker (ENG-406): one plain-text email to
 * ALERT_EMAIL_TO through Cloudflare's optional `send_email` binding, at most once per hour.
 */

export const ALERT_INTERVAL_MS = 3600 * 1000;
export const ALERT_LAST_KEY = "alert:last";
export const ALERT_LAST_TTL_SECONDS = 7200;
export const DEFAULT_ALERT_FROM = "alerts@dl.new";

/** Minimal structural KV surface used by the stats Worker. */
export interface StatsKv {
  getWithMetadata(key: string): Promise<{ value: string | null; metadata?: Record<string, unknown> | null }>;
  put(key: string, value: string, options?: { expirationTtl?: number; metadata?: Record<string, unknown> }): Promise<void>;
}

/** Cloudflare's `send_email` binding: `send(new EmailMessage(from, to, raw))`. */
export interface EmailBinding {
  send(message: unknown): Promise<unknown>;
}

export interface AlertEnv {
  STATS_KV: StatsKv;
  ALERT_EMAIL?: EmailBinding;
  ALERT_EMAIL_FROM?: string;
  ALERT_EMAIL_TO?: string;
}

/** UTF-8 to base64 with web APIs only. */
function base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** An RFC 2047 header word when the value isn't plain ASCII. */
function headerValue(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${base64(clean)}?=`;
}

/**
 * A small RFC 5322 message: plain text, UTF-8, base64 body. Enough for an alert; no
 * dependency needed. The subject is one line, CR/LF stripped, truncated to 150 chars.
 */
export function mimeMessage(input: { from: string; to: string; subject: string; body: string; now: number; messageId: string }): string {
  const domain = input.from.split("@")[1] ?? "dl.new";
  const subject = input.subject.replace(/[\r\n]+/g, " ").slice(0, 150);
  const body = base64(input.body).replace(/.{1,76}/g, "$&\r\n");
  return [
    `From: dl stats feed <${input.from}>`,
    `To: <${input.to}>`,
    `Subject: ${headerValue(subject)}`,
    `Date: ${new Date(input.now).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${input.messageId}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

/**
 * Sends one plain-text email through the `send_email` binding. Never throws: returns false
 * when the binding or recipient is missing or the binding refuses the message.
 */
export async function sendAlert(env: AlertEnv, message: string, now: number = Date.now()): Promise<boolean> {
  const binding = env.ALERT_EMAIL;
  const to = env.ALERT_EMAIL_TO;
  if (!binding || !to) {
    console.error("stats alert: email binding or recipient not configured");
    return false;
  }
  const from = env.ALERT_EMAIL_FROM ?? DEFAULT_ALERT_FROM;
  const body = `${message}\n\nSent by the stats feed Worker (ENG-406).\n`;
  const raw = mimeMessage({ from, to, subject: message, body, now, messageId: crypto.randomUUID() });
  try {
    // Only reached where the binding exists (Cloudflare); the module is never loaded elsewhere.
    const { EmailMessage } = await import("cloudflare:email"); // portable-exception: optional send_email binding
    await binding.send(new EmailMessage(from, to, raw));
    return true;
  } catch (error) {
    console.error("stats alert: email failed", error instanceof Error ? error.message : String(error));
    return false;
  }
}

/**
 * Sends an alert at most once per ALERT_INTERVAL_MS. Never throws. Returns true when an email
 * was sent (and `alert:last` recorded), false when rate-limited or delivery failed.
 */
export async function maybeAlert(env: AlertEnv, message: string, now: number): Promise<boolean> {
  try {
    const { value } = await env.STATS_KV.getWithMetadata(ALERT_LAST_KEY);
    if (value !== null && value !== "") {
      const last = Number(value);
      if (Number.isFinite(last) && now - last < ALERT_INTERVAL_MS) return false;
    }
  } catch (error) {
    console.error("stats alert: rate-limit read failed", error instanceof Error ? error.message : String(error));
    return false;
  }
  const sent = await sendAlert(env, message, now);
  if (!sent) return false;
  try {
    await env.STATS_KV.put(ALERT_LAST_KEY, String(now), { expirationTtl: ALERT_LAST_TTL_SECONDS });
  } catch (error) {
    console.error("stats alert: rate-limit write failed", error instanceof Error ? error.message : String(error));
  }
  return true;
}
