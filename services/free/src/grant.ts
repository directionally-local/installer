/**
 * Giving free tokens by GitHub username, from the admin dashboard or POST /v1/admin/grant
 * {logins}. Each login is resolved to its numeric GitHub id (stable; a login can be renamed).
 * Someone already signed up is set to Full with reason "admin", like the level endpoint; a
 * blocked account is never changed. Someone who hasn't signed up gets a pre-grant: one row per
 * id, used once, so their first sign-up admits them at Full with reason "admin".
 */

/** At most this many usernames per call. */
export const MAX_GRANT_LOGINS = 50;

/** What happened to one username. */
export type GrantOutcome =
  /** Raised to Full (reason "admin"). */
  | "granted"
  /** Already Full; the level is now the admin's choice, so a sign-in can't lower it. */
  | "already_full"
  /** No account yet: Full at their first sign-up. */
  | "pregranted"
  /** Blocked: not changed. */
  | "blocked"
  /** Not a GitHub user (or not a valid username). */
  | "not_found"
  /** GitHub didn't answer (or rate-limited); nothing changed, try again. */
  | "github_error";

export interface GrantResult {
  /** As typed, after cleaning (no @, no URL). */
  input: string;
  outcome: GrantOutcome;
  /** GitHub's current spelling and id, when it was found. */
  login?: string;
  githubId?: number;
  /** The personal weekly dollar cap in place after the grant (a pre-grant's, at sign-in), when there is one. */
  usdPerWeek?: number;
}

/** The highest personal weekly dollar cap one grant can give. */
export const MAX_GRANT_USD = 1000;

/**
 * A one-time token grant (ENG-95): `POST /admin/people/:githubId/grant {id, realTokens, days?}`.
 * `realTokens` is in REAL tokens with caching applied, like the plans' figures, and is converted
 * to the counted tokens the account is charged at the plan mix (countedLimit). It is kept as a
 * token top-up scoped to the DeepSeek model (AccountObject.grantTopup), spent only after the
 * person's own weekly allowance, and it serves past a plan's own caps: the Free plan's week, a
 * paid plan's model. Never Kimi, which shares DeepSeek's family budget but costs ~27x more.
 */

/** The most real tokens one grant can give (100B: far past any plan, a mistake stops here). */
export const MAX_GRANT_REAL_TOKENS = 100_000_000_000;

/** A grant lasts at most this many days. */
export const MAX_GRANT_DAYS = 366;

/** A grant's days when the admin leaves `days` out. */
export const DEFAULT_GRANT_DAYS = 30;

export const TOKEN_GRANT_USAGE = `Send {id: "a short name, the same on a retry", realTokens: a whole number of real tokens above 0 (at most ${MAX_GRANT_REAL_TOKENS}), days?: 1-${MAX_GRANT_DAYS} (default ${DEFAULT_GRANT_DAYS})}.`;

export interface TokenGrant {
  /** The admin's own name for it: the idempotency key (the same id never grants twice). */
  id: string;
  /** Real tokens with caching applied (converted to counted at the plan mix). */
  realTokens: number;
  days: number;
}

/** One token grant as the admin sent it, or "invalid" (TOKEN_GRANT_USAGE says what it takes). */
export function parseTokenGrant(body: Record<string, unknown>): TokenGrant | "invalid" {
  const rawId = typeof body.id === "string" ? body.id.trim() : "";
  const realTokens = body.realTokens;
  const days = body.days === undefined || body.days === null ? DEFAULT_GRANT_DAYS : body.days;
  // Printable ASCII only: the id goes in a log key and a SQL primary key.
  if (rawId === "" || rawId.length > 64 || !/^[\x20-\x7e]+$/.test(rawId)) return "invalid";
  if (typeof realTokens !== "number" || !Number.isSafeInteger(realTokens) || realTokens <= 0 || realTokens > MAX_GRANT_REAL_TOKENS) return "invalid";
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_GRANT_DAYS) return "invalid";
  return { id: rawId, realTokens, days };
}

/**
 * A grant's personal weekly dollar cap as the admin sent it: a number (JSON) or a form field's
 * text, 0 to MAX_GRANT_USD. Undefined (left out, or an empty field) means the
 * grantWeeklyUsdCap setting; 0 means no personal cap, only the level.
 */
export function parseGrantUsd(value: unknown): number | undefined | "invalid" {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  const amount = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim().replace(/^\$/, "")) : Number.NaN;
  return Number.isFinite(amount) && amount >= 0 && amount <= MAX_GRANT_USD ? Math.round(amount * 100) / 100 : "invalid";
}

/** "$20", "$2.50": a weekly dollar amount for the admin pages. */
export function grantUsdText(usd: number): string {
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}

/** GitHub's rule: letters, digits and single hyphens, not at either end, 1 to 39 characters. */
const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

/** One pasted entry as a username: a leading "@" and github.com URLs are accepted. */
export function cleanLogin(raw: string): string {
  let value = raw.trim();
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)/i.exec(value);
  if (url) value = url[1]!;
  return value.replace(/^@+/, "");
}

/**
 * The usernames in what the owner pasted: separated by spaces, commas or new lines; duplicates
 * (ignoring case) kept once, in order. `invalid` holds entries that can't be a GitHub username.
 */
export function parseLogins(text: string): { logins: string[]; invalid: string[] } {
  const logins: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const part of text.split(/[\s,;]+/)) {
    if (part === "") continue;
    const login = cleanLogin(part);
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (LOGIN.test(login) ? logins : invalid).push(login);
  }
  return { logins, invalid };
}

export const GRANT_LABELS: Record<GrantOutcome, string> = {
  granted: "granted",
  already_full: "already full",
  pregranted: "not signed up yet (pre-granted)",
  blocked: "blocked (not changed)",
  not_found: "not a GitHub user",
  github_error: "GitHub didn't answer, try again",
};
