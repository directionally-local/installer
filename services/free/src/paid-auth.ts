/**
 * The AuthObject's part of dl.new's accounts (docs/web-api-paid.md): 6-digit email codes, the
 * GitHub round trip for dl.new's own sign-in (not the device code), its one-time handoff back
 * to the page, and cli-login (dl claude's browser sign-in). Short-lived rows only; every secret
 * is stored as its SHA-256.
 */

import { base64urlEncode, randomToken, sha256, sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import { newUserCode } from "./codes.js";
import type { Sql } from "./dashboard-data.js";

/** An email code works this long. */
export const EMAIL_CODE_TTL_MS = 10 * 60_000;
/** A new code to the same address waits this long after the last one. */
export const EMAIL_CODE_RESEND_MS = 30_000;
/** Wrong tries before a code stops working. */
export const EMAIL_CODE_ATTEMPTS = 5;
/** A captured sign-in email (staging only) is kept this long. */
export const SIGNIN_EMAIL_CAPTURE_TTL_MS = 30 * 60_000;
const OAUTH_TTL_MS = 10 * 60_000;
const HANDOFF_TTL_MS = 5 * 60_000;
/** A cli-login waits this long for the browser. */
export const CLI_LOGIN_TTL_MS = 10 * 60_000;
/** How often the CLI may poll (seconds). */
export const CLI_LOGIN_INTERVAL_S = 2;
const CLI_LOGIN_COLUMNS = "login_hash, user_code, tool, device_name, status, account, created_at, expires_at, last_poll_at, try_key_hash, try_claim, visitor_id";

export const PAID_AUTH_SCHEMA = [
  // `purpose`: "signin" (sign-up and sign-in) or "change:<account>" (a contact-email change, bound to that account).
  `CREATE TABLE IF NOT EXISTS email_codes (
     email_norm TEXT NOT NULL,
     purpose    TEXT NOT NULL,
     code_hash  TEXT NOT NULL,
     attempts   INTEGER NOT NULL,
     sent_at    INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (email_norm, purpose)
   )`,
  `CREATE TABLE IF NOT EXISTS account_oauth (
     state_hash      TEXT PRIMARY KEY,
     browser_hash    TEXT NOT NULL,
     page_state_hash TEXT NOT NULL,
     return_url      TEXT NOT NULL,
     referral_code   TEXT,
     pkce_challenge  TEXT,
     expires_at      INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS account_handoffs (
     code_hash      TEXT PRIMARY KEY,
     state_hash     TEXT NOT NULL,
     github_id      INTEGER NOT NULL,
     login          TEXT NOT NULL,
     email          TEXT NOT NULL,
     referral_code  TEXT,
     pkce_challenge TEXT,
     expires_at     INTEGER NOT NULL
   )`,
  // "Continue with Google" (google.ts): the round trip's state, PKCE verifier and nonce, and its one-time handoff to the page.
  `CREATE TABLE IF NOT EXISTS google_oauth (
     state_hash      TEXT PRIMARY KEY,
     browser_hash    TEXT NOT NULL,
     page_state_hash TEXT NOT NULL,
     return_url      TEXT NOT NULL,
     verifier        TEXT NOT NULL,
     nonce           TEXT NOT NULL,
     pkce_challenge  TEXT,
     expires_at      INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS google_handoffs (
     code_hash      TEXT PRIMARY KEY,
     state_hash     TEXT NOT NULL,
     subject        TEXT NOT NULL,
     email          TEXT NOT NULL,
     pkce_challenge TEXT,
     expires_at     INTEGER NOT NULL
   )`,
  // Claims live separately: an old AuthObject sees a claimed login as consumed, never as
  // an unknown status that it might poll indefinitely after rollback. No raw keys are stored.
  ...["cli_logins", "cli_login_issuance"].map((table) => `CREATE TABLE IF NOT EXISTS ${table} (
     login_hash   TEXT PRIMARY KEY,
     user_code    TEXT NOT NULL UNIQUE,
     tool         TEXT NOT NULL,
     device_name  TEXT,
     status       TEXT NOT NULL,
     account      INTEGER,
     created_at   INTEGER NOT NULL,
     expires_at   INTEGER NOT NULL,
     last_poll_at INTEGER,
     try_key_hash TEXT,
     try_claim    TEXT,
     install_id   TEXT,
     visitor_id   TEXT${table === "cli_login_issuance" ? ", claim_id TEXT NOT NULL" : ""}
   )`),
  // Staging-only capture of sign-in code emails (SIGNIN_EMAIL_CAPTURE): never written in prod.
  `CREATE TABLE IF NOT EXISTS signin_email_capture (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     email_norm TEXT NOT NULL,
     to_addr TEXT NOT NULL,
     purpose TEXT NOT NULL,
     subject TEXT NOT NULL,
     body TEXT NOT NULL,
     captured_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS signin_email_capture_email ON signin_email_capture (email_norm, id)`,
];

/** ENG-706 / ENG-889 / ENG-988: try_key_hash, try_claim, install_id and visitor_id on cli_logins and cli_login_issuance tables created before them. */
export function migrateCliLoginTryKey(sql: Sql): void {
  for (const table of ["cli_logins", "cli_login_issuance"]) {
    const columns = sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((column) => column.name);
    if (!columns.includes("try_key_hash")) sql.exec(`ALTER TABLE ${table} ADD COLUMN try_key_hash TEXT`);
    if (!columns.includes("try_claim")) sql.exec(`ALTER TABLE ${table} ADD COLUMN try_claim TEXT`);
    if (!columns.includes("install_id")) sql.exec(`ALTER TABLE ${table} ADD COLUMN install_id TEXT`);
    if (!columns.includes("visitor_id")) sql.exec(`ALTER TABLE ${table} ADD COLUMN visitor_id TEXT`);
  }
}

/** Every expired row goes (the AuthObject's hourly alarm). */
export function prunePaidAuth(sql: Sql, now: number): void {
  sql.exec("DELETE FROM email_codes WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM account_oauth WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM account_handoffs WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM cli_logins WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM cli_login_issuance WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM google_oauth WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM google_handoffs WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM signin_email_capture WHERE expires_at <= ?", now);
}

export function pendingPaidAuth(sql: Sql): number {
  return (
    sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM email_codes) + (SELECT COUNT(*) FROM account_oauth) + (SELECT COUNT(*) FROM account_handoffs) + (SELECT COUNT(*) FROM cli_logins) + (SELECT COUNT(*) FROM cli_login_issuance) + (SELECT COUNT(*) FROM google_oauth) + (SELECT COUNT(*) FROM google_handoffs) + (SELECT COUNT(*) FROM signin_email_capture) AS n").toArray()[0]?.n ?? 0
  );
}

/** Six random digits, uniformly (rejection sampling). */
export function newEmailCode(): string {
  const limit = 4_294_000_000; // the largest multiple of 1,000,000 below 2^32
  for (;;) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (value < limit) return String(value % 1_000_000).padStart(6, "0");
  }
}

function codeHash(emailNorm: string, purpose: string, code: string): Promise<string> {
  return sha256Hex(`email-code:${emailNorm}:${purpose}:${code}`);
}

export type EmailCodeIssue = { ok: true; code: string; expiresAt: number } | { ok: false; retryAfter: number };

/** A new code for an address and purpose, replacing any earlier one; refused within 30 s of the last. */
export async function issueEmailCode(sql: Sql, input: { emailNorm: string; purpose: string; now: number }): Promise<EmailCodeIssue> {
  const last = sql.exec<{ sent_at: number }>("SELECT sent_at FROM email_codes WHERE email_norm = ? AND purpose = ?", input.emailNorm, input.purpose).toArray()[0];
  if (last && input.now - last.sent_at < EMAIL_CODE_RESEND_MS) return { ok: false, retryAfter: Math.ceil((EMAIL_CODE_RESEND_MS - (input.now - last.sent_at)) / 1000) };
  const code = newEmailCode();
  const expiresAt = input.now + EMAIL_CODE_TTL_MS;
  // ENG-1066 (INS-4): a reissue keeps the wrong-try count for the address, so asking for another
  // code never resets the attempts.
  sql.exec(
    `INSERT INTO email_codes (email_norm, purpose, code_hash, attempts, sent_at, expires_at) VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT(email_norm, purpose) DO UPDATE SET code_hash = excluded.code_hash, sent_at = excluded.sent_at, expires_at = excluded.expires_at`,
    input.emailNorm,
    input.purpose,
    await codeHash(input.emailNorm, input.purpose, code),
    input.now,
    expiresAt,
  );
  return { ok: true, code, expiresAt };
}

/** Forgets a code whose email didn't go out, so the person can ask again at once. */
export function dropEmailCode(sql: Sql, emailNorm: string, purpose: string): void {
  sql.exec("DELETE FROM email_codes WHERE email_norm = ? AND purpose = ?", emailNorm, purpose);
}

export type EmailCodeCheck = { ok: true } | { ok: false; reason: "invalid"; attemptsLeft: number } | { ok: false; reason: "expired" };

/** Checks a code: used once on success; dead after EMAIL_CODE_ATTEMPTS wrong tries or once expired. */
export async function verifyEmailCode(sql: Sql, input: { emailNorm: string; purpose: string; code: string; now: number }): Promise<EmailCodeCheck> {
  const row = sql
    .exec<{ code_hash: string; attempts: number; expires_at: number }>("SELECT code_hash, attempts, expires_at FROM email_codes WHERE email_norm = ? AND purpose = ?", input.emailNorm, input.purpose)
    .toArray()[0];
  if (!row || row.expires_at <= input.now || row.attempts >= EMAIL_CODE_ATTEMPTS) return { ok: false, reason: "expired" };
  const valid = /^[0-9]{6}$/.test(input.code) && timingSafeEqual(await codeHash(input.emailNorm, input.purpose, input.code), row.code_hash);
  if (valid) {
    dropEmailCode(sql, input.emailNorm, input.purpose);
    return { ok: true };
  }
  const attempts = row.attempts + 1;
  if (attempts >= EMAIL_CODE_ATTEMPTS) {
    dropEmailCode(sql, input.emailNorm, input.purpose);
    return { ok: false, reason: "expired" };
  }
  sql.exec("UPDATE email_codes SET attempts = ? WHERE email_norm = ? AND purpose = ?", attempts, input.emailNorm, input.purpose);
  return { ok: false, reason: "invalid", attemptsLeft: EMAIL_CODE_ATTEMPTS - attempts };
}

// ─── GitHub for dl.new accounts ─────────────────────────────────────────────

/**
 * Starts dl.new's GitHub round trip: the URL's `state` and the browser cookie that binds it.
 * `referralCode` (ENG-111): the invite code the sign-in page carried (`dl.new/r/<code>`'s cookie),
 * kept through GitHub's redirect so a new Free account can record it.
 */
export async function beginAccountOAuth(sql: Sql, input: { returnUrl: string; pageState: string; referralCode?: string | null; pkceChallenge?: string | null; now: number }): Promise<{ state: string; browser: string }> {
  const state = randomToken();
  const browser = randomToken();
  sql.exec(
    "INSERT INTO account_oauth (state_hash, browser_hash, page_state_hash, return_url, referral_code, pkce_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    await sha256Hex(state),
    await sha256Hex(browser),
    await sha256Hex(input.pageState),
    input.returnUrl,
    input.referralCode ?? null,
    input.pkceChallenge ?? null,
    input.now + OAUTH_TTL_MS,
  );
  return { state, browser };
}

export async function isAccountOAuthState(sql: Sql, state: string, now: number): Promise<boolean> {
  return sql.exec("SELECT 1 FROM account_oauth WHERE state_hash = ? AND expires_at > ?", await sha256Hex(state), now).toArray().length > 0;
}

/** Consumes the state: once, unexpired, with its browser cookie. */
export async function claimAccountOAuth(sql: Sql, input: { state: string; browser: string; now: number }): Promise<{ returnUrl: string; pageStateHash: string; referralCode: string | null; pkceChallenge: string | null } | undefined> {
  const stateHash = await sha256Hex(input.state);
  const row = sql.exec<{ browser_hash: string; page_state_hash: string; return_url: string; referral_code: string | null; pkce_challenge: string | null; expires_at: number }>("SELECT * FROM account_oauth WHERE state_hash = ?", stateHash).toArray()[0];
  if (!row) return undefined;
  sql.exec("DELETE FROM account_oauth WHERE state_hash = ?", stateHash);
  if (row.expires_at <= input.now || !timingSafeEqual(await sha256Hex(input.browser), row.browser_hash)) return undefined;
  return { returnUrl: row.return_url, pageStateHash: row.page_state_hash, referralCode: row.referral_code ?? null, pkceChallenge: row.pkce_challenge ?? null };
}

/** Adds `account_oauth.referral_code` to tables made before ENG-111 (AuthObject's constructor). */
export function migrateAccountOAuth(sql: Sql): void {
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('account_oauth')").toArray().map((column) => column.name);
  if (!columns.includes("referral_code")) sql.exec("ALTER TABLE account_oauth ADD COLUMN referral_code TEXT");
  if (!columns.includes("pkce_challenge")) sql.exec("ALTER TABLE account_oauth ADD COLUMN pkce_challenge TEXT");
}

/** The one-time code that hands a finished GitHub sign-in (with its verified email) back to the page. */
/** Adds `account_handoffs.details` (the no-card trial) and `.referral_code` (ENG-111) to tables made before them. */
export function migrateAccountHandoffs(sql: Sql): void {
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('account_handoffs')").toArray().map((column) => column.name);
  if (!columns.includes("details")) sql.exec("ALTER TABLE account_handoffs ADD COLUMN details TEXT");
  if (!columns.includes("referral_code")) sql.exec("ALTER TABLE account_handoffs ADD COLUMN referral_code TEXT");
  if (!columns.includes("pkce_challenge")) sql.exec("ALTER TABLE account_handoffs ADD COLUMN pkce_challenge TEXT");
}

/** Adds `google_oauth.pkce_challenge` (the page's S256 PKCE binding) to tables made before it. */
export function migrateGoogleOAuth(sql: Sql): void {
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('google_oauth')").toArray().map((column) => column.name);
  if (!columns.includes("pkce_challenge")) sql.exec("ALTER TABLE google_oauth ADD COLUMN pkce_challenge TEXT");
}

/** Adds `google_handoffs.pkce_challenge` (the page's S256 PKCE binding) to tables made before it. */
export function migrateGoogleHandoffs(sql: Sql): void {
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('google_handoffs')").toArray().map((column) => column.name);
  if (!columns.includes("pkce_challenge")) sql.exec("ALTER TABLE google_handoffs ADD COLUMN pkce_challenge TEXT");
}

/** S256: base64url(SHA-256(verifier)) equals the stored challenge. */
async function pkceMatches(verifier: string | undefined, challenge: string): Promise<boolean> {
  if (typeof verifier !== "string" || verifier.length === 0) return false;
  return timingSafeEqual(base64urlEncode(await sha256(verifier)), challenge);
}

/**
 * `details`: what a no-card trial's GitHub sign-in read at the callback (trial-web.ts: the
 * account's level from its GitHub signals), as JSON; null for every other sign-in.
 * `referralCode`: the invite code the sign-in carried (ENG-111), for a new Free account.
 */
export async function issueAccountHandoff(sql: Sql, input: { pageStateHash: string; githubId: number; login: string; email: string; details?: string | null; referralCode?: string | null; pkceChallenge?: string | null; now: number }): Promise<string> {
  const code = randomToken();
  sql.exec(
    "INSERT INTO account_handoffs (code_hash, state_hash, github_id, login, email, details, referral_code, pkce_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    await sha256Hex(code),
    input.pageStateHash,
    input.githubId,
    input.login,
    input.email,
    input.details ?? null,
    input.referralCode ?? null,
    input.pkceChallenge ?? null,
    input.now + HANDOFF_TTL_MS,
  );
  return code;
}

export async function claimAccountHandoff(sql: Sql, input: { code: string; state: string; codeVerifier?: string; now: number }): Promise<{ githubId: number; login: string; email: string; details: string | null; referralCode: string | null } | undefined> {
  const codeHash = await sha256Hex(input.code);
  const row = sql.exec<{ state_hash: string; github_id: number; login: string; email: string; details: string | null; referral_code: string | null; pkce_challenge: string | null; expires_at: number }>("SELECT * FROM account_handoffs WHERE code_hash = ?", codeHash).toArray()[0];
  if (!row) return undefined;
  sql.exec("DELETE FROM account_handoffs WHERE code_hash = ?", codeHash);
  if (row.expires_at <= input.now || !timingSafeEqual(await sha256Hex(input.state), row.state_hash)) return undefined;
  if (row.pkce_challenge !== null && !(await pkceMatches(input.codeVerifier, row.pkce_challenge))) return undefined;
  return { githubId: row.github_id, login: row.login, email: row.email, details: row.details ?? null, referralCode: row.referral_code ?? null };
}

// ─── Google for dl.new accounts ─────────────────────────────────────────────

/**
 * Starts the Google round trip: the URL's `state`, the browser cookie that binds it, and the
 * PKCE verifier and nonce kept here until the callback (they never reach the page).
 */
export async function beginGoogleOAuth(sql: Sql, input: { returnUrl: string; pageState: string; verifier: string; nonce: string; pkceChallenge?: string | null; now: number }): Promise<{ state: string; browser: string }> {
  const state = randomToken();
  const browser = randomToken();
  sql.exec(
    "INSERT INTO google_oauth (state_hash, browser_hash, page_state_hash, return_url, verifier, nonce, pkce_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    await sha256Hex(state),
    await sha256Hex(browser),
    await sha256Hex(input.pageState),
    input.returnUrl,
    input.verifier,
    input.nonce,
    input.pkceChallenge ?? null,
    input.now + OAUTH_TTL_MS,
  );
  return { state, browser };
}

/** Consumes the state: once, unexpired, with its browser cookie. */
export async function claimGoogleOAuth(
  sql: Sql,
  input: { state: string; browser: string; now: number },
): Promise<{ returnUrl: string; pageStateHash: string; verifier: string; nonce: string; pkceChallenge: string | null } | undefined> {
  const stateHash = await sha256Hex(input.state);
  const row = sql
    .exec<{ browser_hash: string; page_state_hash: string; return_url: string; verifier: string; nonce: string; pkce_challenge: string | null; expires_at: number }>("SELECT * FROM google_oauth WHERE state_hash = ?", stateHash)
    .toArray()[0];
  if (!row) return undefined;
  sql.exec("DELETE FROM google_oauth WHERE state_hash = ?", stateHash);
  if (row.expires_at <= input.now || !timingSafeEqual(await sha256Hex(input.browser), row.browser_hash)) return undefined;
  return { returnUrl: row.return_url, pageStateHash: row.page_state_hash, verifier: row.verifier, nonce: row.nonce, pkceChallenge: row.pkce_challenge ?? null };
}

/** The one-time code that hands a verified Google sign-in back to the page (as GitHub's). */
export async function issueGoogleHandoff(sql: Sql, input: { pageStateHash: string; subject: string; email: string; pkceChallenge?: string | null; now: number }): Promise<string> {
  const code = randomToken();
  sql.exec(
    "INSERT INTO google_handoffs (code_hash, state_hash, subject, email, pkce_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    await sha256Hex(code),
    input.pageStateHash,
    input.subject,
    input.email,
    input.pkceChallenge ?? null,
    input.now + HANDOFF_TTL_MS,
  );
  return code;
}

export async function claimGoogleHandoff(sql: Sql, input: { code: string; state: string; codeVerifier?: string; now: number }): Promise<{ subject: string; email: string } | undefined> {
  const codeHash = await sha256Hex(input.code);
  const row = sql.exec<{ state_hash: string; subject: string; email: string; pkce_challenge: string | null; expires_at: number }>("SELECT * FROM google_handoffs WHERE code_hash = ?", codeHash).toArray()[0];
  if (!row) return undefined;
  sql.exec("DELETE FROM google_handoffs WHERE code_hash = ?", codeHash);
  if (row.expires_at <= input.now || !timingSafeEqual(await sha256Hex(input.state), row.state_hash)) return undefined;
  if (row.pkce_challenge !== null && !(await pkceMatches(input.codeVerifier, row.pkce_challenge))) return undefined;
  return { subject: row.subject, email: row.email };
}

// ─── cli-login ──────────────────────────────────────────────────────────────

export type CliLoginStatus = "pending" | "approved" | "denied";

export interface CliLoginView {
  userCode: string;
  tool: string;
  deviceName: string | null;
  status: CliLoginStatus | "expired";
  createdAt: number;
  expiresAt: number;
}

interface CliLoginRow {
  login_hash: string;
  user_code: string;
  tool: string;
  device_name: string | null;
  status: CliLoginStatus;
  account: number | null;
  created_at: number;
  expires_at: number;
  last_poll_at: number | null;
  try_key_hash: string | null;
  try_claim: string | null;
  install_id: string | null;
  visitor_id: string | null;
}

export async function startCliLogin(sql: Sql, input: { tool: string; deviceName: string | null; now: number; tryKeyHash?: string | null; installId?: string | null; visitorId?: string | null }): Promise<{ loginId: string; userCode: string; expiresAt: number }> {
  const loginId = randomToken();
  const expiresAt = input.now + CLI_LOGIN_TTL_MS;
  for (let attempt = 0; ; attempt++) {
    const userCode = newUserCode();
    if (sql.exec("SELECT 1 FROM cli_logins WHERE user_code = ? UNION ALL SELECT 1 FROM cli_login_issuance WHERE user_code = ?", userCode, userCode).toArray().length > 0) {
      if (attempt > 20) throw new Error("Couldn't find a free user code.");
      continue;
    }
    sql.exec(
      "INSERT INTO cli_logins (login_hash, user_code, tool, device_name, status, created_at, expires_at, try_key_hash, install_id, visitor_id) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
      await sha256Hex(loginId),
      userCode,
      input.tool,
      input.deviceName,
      input.now,
      expiresAt,
      input.tryKeyHash ?? null,
      input.installId ?? null,
      input.visitorId ?? null,
    );
    return { loginId, userCode, expiresAt };
  }
}

export function cliLogin(sql: Sql, userCode: string, now: number): CliLoginView | undefined {
  const row = sql.exec<CliLoginRow>(`SELECT ${CLI_LOGIN_COLUMNS} FROM cli_logins WHERE user_code = ? UNION ALL SELECT ${CLI_LOGIN_COLUMNS} FROM cli_login_issuance WHERE user_code = ? LIMIT 1`, userCode, userCode).toArray()[0];
  if (!row) return undefined;
  return { userCode: row.user_code, tool: row.tool, deviceName: row.device_name, status: row.expires_at <= now ? "expired" : row.status, createdAt: row.created_at, expiresAt: row.expires_at };
}

/** The browser's answer, once, while pending. */
export function decideCliLogin(sql: Sql, input: { userCode: string; account: number; approve: boolean; now: number }): "approved" | "denied" | "missing" | "expired" | "decided" {
  const row = sql.exec<CliLoginRow>("SELECT * FROM cli_logins WHERE user_code = ?", input.userCode).toArray()[0];
  if (!row) {
    const claimed = sql.exec<CliLoginRow>("SELECT * FROM cli_login_issuance WHERE user_code = ?", input.userCode).toArray()[0];
    return claimed ? claimed.expires_at <= input.now ? "expired" : "decided" : "missing";
  }
  if (row.expires_at <= input.now) return "expired";
  if (row.status !== "pending") return "decided";
  const status = input.approve ? "approved" : "denied";
  sql.exec("UPDATE cli_logins SET status = ?, account = ? WHERE user_code = ?", status, input.account, input.userCode);
  return status;
}

export type CliPoll =
  | { status: "pending" | "slow_down" | "denied" | "expired" }
  | { status: "approved"; account: number; tool: string; deviceName: string | null; tryClaim: "claimed" | "refused" | null; claimId?: string };

/** Legacy RPC contract: approval is consumed at poll, exactly as before the issuance protocol. */
export async function pollCliLogin(sql: Sql, input: { loginId: string; now: number }): Promise<CliPoll> {
  return pollCliLoginHash(sql, { loginHash: await sha256Hex(input.loginId), now: input.now });
}

/** New RPC only. Called inside an AuthObject transaction, after hashing the bearer. */
export function claimCliLogin(sql: Sql, input: { loginHash: string; now: number; claimId: string }): CliPoll {
  return pollCliLoginHash(sql, input);
}

function pollCliLoginHash(sql: Sql, input: { loginHash: string; now: number; claimId?: string }): CliPoll {
  const loginHash = input.loginHash;
  const row = sql.exec<CliLoginRow>("SELECT * FROM cli_logins WHERE login_hash = ?", loginHash).toArray()[0];
  if (!row) {
    const claimed = input.claimId ? sql.exec<CliLoginRow>("SELECT * FROM cli_login_issuance WHERE login_hash = ?", loginHash).toArray()[0] : undefined;
    return { status: claimed && claimed.expires_at > input.now ? "slow_down" : "expired" };
  }
  if (row.expires_at <= input.now) return { status: "expired" };
  if (row.status === "denied") {
    sql.exec("DELETE FROM cli_logins WHERE login_hash = ?", loginHash);
    return { status: "denied" };
  }
  if (row.status === "approved" && row.account !== null) {
    if (input.claimId) sql.exec(`INSERT INTO cli_login_issuance (${CLI_LOGIN_COLUMNS}, claim_id) SELECT ${CLI_LOGIN_COLUMNS}, ? FROM cli_logins WHERE login_hash = ?`, input.claimId, loginHash);
    sql.exec("DELETE FROM cli_logins WHERE login_hash = ?", loginHash);
    const tryClaim = row.try_key_hash === null ? null : row.try_claim === "claimed" ? "claimed" : "refused";
    return { status: "approved", account: row.account, tool: row.tool, deviceName: row.device_name, tryClaim, ...(input.claimId ? { claimId: input.claimId } : {}) };
  }
  const tooSoon = row.last_poll_at !== null && input.now - row.last_poll_at < CLI_LOGIN_INTERVAL_S * 1000 - 250;
  sql.exec("UPDATE cli_logins SET last_poll_at = ? WHERE login_hash = ?", input.now, loginHash);
  return { status: tooSoon ? "slow_down" : "pending" };
}

/** ENG-889: the install script's id a cli-login carried (POST /v1/cli-login/start), for linking the account at approval; null when it carried none. */
export function cliLoginInstallId(sql: Sql, userCode: string): string | null {
  const row = sql.exec<{ install_id: string | null }>("SELECT install_id FROM cli_logins WHERE user_code = ?", userCode).toArray()[0];
  return row?.install_id ?? null;
}

/** ENG-988: the first-party visitor id a cli-login carried (POST /v1/cli-login/start), or null when none. */
export function cliLoginVisitorId(sql: Sql, userCode: string): string | null {
  const row = sql.exec<{ visitor_id: string | null }>("SELECT visitor_id FROM cli_logins WHERE user_code = ?", userCode).toArray()[0];
  return row?.visitor_id ?? null;
}

// ─── staging-only sign-in email capture ─────────────────────────────────────

export interface SigninEmailCapture {
  to: string;
  purpose: string;
  subject: string;
  text: string;
  capturedAt: number;
  expiresAt: number;
}

interface SigninEmailCaptureRow {
  to_addr: string;
  purpose: string;
  subject: string;
  body: string;
  captured_at: number;
  expires_at: number;
}

/** Stores a sign-in code email instead of sending it (staging only). */
export function captureSigninEmail(sql: Sql, input: { emailNorm: string; to: string; purpose: string; subject: string; text: string; now: number }): void {
  sql.exec("DELETE FROM signin_email_capture WHERE expires_at <= ?", input.now);
  sql.exec(
    "INSERT INTO signin_email_capture (email_norm, to_addr, purpose, subject, body, captured_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    input.emailNorm,
    input.to,
    input.purpose,
    input.subject,
    input.text,
    input.now,
    input.now + SIGNIN_EMAIL_CAPTURE_TTL_MS,
  );
}

/** The newest unexpired captured sign-in email for an address, if any. */
export function latestSigninEmailCapture(sql: Sql, input: { emailNorm: string; now: number }): SigninEmailCapture | undefined {
  const row = sql
    .exec<SigninEmailCaptureRow>("SELECT to_addr, purpose, subject, body, captured_at, expires_at FROM signin_email_capture WHERE email_norm = ? AND expires_at > ? ORDER BY id DESC LIMIT 1", input.emailNorm, input.now)
    .toArray()[0];
  if (!row) return undefined;
  return { to: row.to_addr, purpose: row.purpose, subject: row.subject, text: row.body, capturedAt: row.captured_at, expiresAt: row.expires_at };
}

/** Transactional release only for a known no-key outcome. Unknown outcomes consume consent.
 * INSERT, not REPLACE: a legacy-created user-code collision must fail closed, never overwrite.
 */
export function finishCliLogin(sql: Sql, input: { loginHash: string; claimId: string; retry: boolean }): void {
  if (input.retry) sql.exec(`INSERT INTO cli_logins (${CLI_LOGIN_COLUMNS}) SELECT ${CLI_LOGIN_COLUMNS} FROM cli_login_issuance WHERE login_hash = ? AND claim_id = ?`, input.loginHash, input.claimId);
  sql.exec("DELETE FROM cli_login_issuance WHERE login_hash = ? AND claim_id = ?", input.loginHash, input.claimId);
}

