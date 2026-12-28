export const DEFAULT_API_BASE: string;
export const DEFAULT_SITE_URL: string;
export const DEFAULT_EMAIL_DOMAIN: string;
export const DEFAULT_STATE_FILE: string;
export const DEFAULT_LOG_FILE: string;
export const DEFAULT_TIMEOUT_MS: number;
export const CHAT_MODEL: string;
export const ADMIN_TOKEN_REFRESH_MARGIN_MS: number;
export function readAdminTokenCache(cacheFile: string, now?: number): string;
export function writeAdminTokenCache(cacheFile: string, accessToken: string, expiresIn: unknown, now?: number): void;
export function readAdminSessionToken(sessionFile: string, now?: number): string;

export type ParsedArgs = {
  apiBase?: string;
  siteUrl?: string;
  emailDomain?: string;
  existingEmail?: string;
  stateFile?: string;
  logFile?: string;
  webhookFile?: string;
  dryRun: boolean;
  json: boolean;
  help: boolean;
};
export type CheckResult = {
  ok: boolean;
  detail: string;
  poolFull: boolean;
  existingAccount: "ok" | "failed" | "skipped";
};
export type CleanupResult = {
  skipped: boolean;
  eligible: number;
  deleted: number;
  failed: number;
};
export type AlertState = {
  status: "green" | "red";
  since: number;
  lastRunAt?: number;
  lastOkAt?: number;
  lastFailureAt?: number;
  lastAlertAt?: number;
  consecutiveFailures: number;
};

export function parseArgs(argv: string[]): ParsedArgs;
export function generateEmail(nowMs: number, randHex?: string, domain?: string): string;
export function safeDetail(value: unknown, max?: number): string;
export function accountNumberFromToken(token: unknown): number | null;
export function extractCode(body: unknown): string;
export function classifyPlans(status: number, body: unknown): { ok: boolean; available: boolean; capacityFull: boolean; detail: string };
export function nextState(prevState: AlertState | undefined, result: { ok: boolean }, now: number): { state: AlertState; action: "alert" | "recovery" | "none" };

export function runCheck(options: {
  apiBase: string;
  siteUrl: string;
  adminToken?: string;
  email?: string;
  existingEmail?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: number;
  log?: (message: string) => void;
}): Promise<CheckResult>;

export function runCleanup(options: {
  apiBase: string;
  adminToken?: string;
  existingEmail?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  maxCalls?: number;
  limit?: number;
}): Promise<CleanupResult>;

export function runOnce(options: {
  apiBase: string;
  siteUrl: string;
  adminToken?: string;
  adminRefreshToken?: string;
  adminTokenCacheFile?: string;
  adminSessionFile?: string;
  email?: string;
  emailDomain?: string;
  existingEmail?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  postImpl?: typeof fetch;
  now?: number;
  stateFile?: string;
  logFile?: string;
  webhookUrl?: string;
  log?: (message: string) => void;
}): Promise<{
  result: CheckResult;
  prev: AlertState;
  next: AlertState;
  action: "alert" | "recovery" | "none";
  exitCode: number;
  durationMs: number;
  cleanup: CleanupResult;
}>;

export function readConfig(env?: Record<string, string | undefined>, args?: ParsedArgs): {
  apiBase: string;
  siteUrl: string;
  emailDomain: string;
  existingEmail: string;
  stateFile: string;
  logFile: string;
  webhookFile: string;
  webhookUrl: string;
  timeoutMs: number;
  adminToken: string;
  adminRefreshToken: string;
  adminTokenCacheFile: string;
  adminSessionFile: string;
  dryRun: boolean;
  json: boolean;
};

export function runCli(
  argv: string[],
  env?: Record<string, string | undefined>,
  io?: { stdout?: (line: string) => void; stderr?: (line: string) => void },
  deps?: { fetchImpl?: typeof fetch; now?: number },
): Promise<number>;
