import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { DL_API_URL, dlSignInOrigin, type DlKey } from "./dl-key.js";

/**
 * The unclaimed "try" key: on a first run with no saved dl key, dl asks the service for a
 * DeepSeek-only key (1M real tokens, 24h) and starts the agent straight away, with no browser
 * sign-in. Contract (fixed):
 *   - POST /v1/try-keys { deviceId, deviceName?, tool: "dl" } → { key, keyId, expiresAt, realTokens,
 *     model, baseUrl, anthropicBaseUrl }; any refusal falls back to sign-in.
 *   - GET /v1/me with the try key → { plan: "try", try: { state: "live" | "spent" | "expired",
 *     expiresAt, realTokens, usedRealTokens } }; state !== "live" means the key is over.
 *   - POST /v1/cli-login/start takes tryKey alongside { tool, deviceName } to claim it.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The one line printed when dl starts on a try key. */
export const TRY_KEY_LINE = "trying dl free, 1M tokens for 24h, run `dl login` to keep going.";
/** The issue endpoint, relative to the service origin. */
export const TRY_KEY_PATH = "/v1/try-keys";
/** The field in POST /v1/cli-login/start that attaches a saved try key to the account. */
export const CLAIM_KEY_FIELD = "tryKey";
/** How long GET /v1/me may take when checking whether a try key is over. */
export const TRY_KEY_STATE_TIMEOUT_MS = 2_000;

/** Where this computer's device id lives: ${XDG_CONFIG_HOME:-~/.config}/directionallylocal/device-id. */
export function deviceIdPath(env: Env = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
  return join(configHome, "directionallylocal", "device-id");
}

/** This computer's name, shown on the approval page (same rule as dl-key.ts). */
function deviceName(): string {
  return hostname().replace(/\.local$/, "").replace(/[^\x20-\x7e]/g, "").slice(0, 64).trim() || "computer";
}

/**
 * The saved device id, or a fresh one saved atomically (0600). A read or write failure never
 * throws: the fresh id is returned anyway, so a first run still works on a read-only home.
 */
export async function readOrCreateDeviceId(env: Env = process.env, path: string = deviceIdPath(env)): Promise<string> {
  try {
    const existing = (await readFile(path, "utf8")).trim();
    if (/^[A-Za-z0-9._-]{8,64}$/.test(existing)) return existing;
  } catch {
    // No device id yet (or unreadable): make one below.
  }
  const id = randomUUID();
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, `${id}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch {
    // A read-only home still gets a working id for this run.
  }
  return id;
}

export interface RequestTryKeyDeps {
  env?: Env;
  fetch?: Fetch;
  deviceName?: string;
  deviceId?: string;
  now?: () => number;
}

/**
 * Asks the service for an unclaimed try key. Never throws: a network error, any non-200, a
 * malformed body or a missing key/expiresAt is a refusal (undefined), and the caller falls back
 * to the browser sign-in.
 */
export async function requestTryKey(deps: RequestTryKeyDeps = {}): Promise<DlKey | undefined> {
  const env = deps.env ?? process.env;
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const now = deps.now ?? Date.now;
  try {
    const deviceId = deps.deviceId ?? (await readOrCreateDeviceId(env));
    const deviceNameValue = deps.deviceName ?? deviceName();
    const response = await call(`${dlSignInOrigin(env)}${TRY_KEY_PATH}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ tool: "dl", deviceId, deviceName: deviceNameValue }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) return undefined;
    const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    const key = typeof body?.key === "string" ? body.key.trim() : "";
    const expiresAt = typeof body?.expiresAt === "string" ? body.expiresAt : "";
    if (!key || !expiresAt.trim()) return undefined;
    const baseUrl = typeof body?.baseUrl === "string" && /^https?:\/\/[^\s/]+$/.test(body.baseUrl) ? body.baseUrl : DL_API_URL;
    const anthropicBaseUrl = typeof body?.anthropicBaseUrl === "string" && body.anthropicBaseUrl.startsWith("http") ? body.anthropicBaseUrl : `${baseUrl}/anthropic`;
    return {
      key,
      ...(typeof body?.keyId === "string" ? { keyId: body.keyId } : {}),
      plan: "try",
      unclaimed: true,
      expiresAt,
      baseUrl,
      anthropicBaseUrl,
      savedAt: new Date(now()).toISOString(),
    };
  } catch {
    return undefined;
  }
}

/** True only for an unclaimed try key whose local expiresAt has passed. */
export function tryKeyExpired(key: Pick<DlKey, "unclaimed" | "expiresAt">, now: number = Date.now()): boolean {
  if (key.unclaimed !== true || typeof key.expiresAt !== "string") return false;
  const at = Date.parse(key.expiresAt);
  return Number.isFinite(at) && at <= now;
}

/**
 * Whether a try key is over (expired or spent). A locally expired key is over without a network
 * call; otherwise GET /v1/me reports the server state ("live" is still good, "spent"/"expired" is
 * over). Any failure falls back to the local expiry answer, so a network blip never blocks the
 * launch. Never throws.
 */
export async function tryKeyOver(key: Pick<DlKey, "key" | "baseUrl" | "unclaimed" | "expiresAt">, deps: { fetch?: Fetch; now?: () => number } = {}): Promise<boolean> {
  let now = Date.now();
  try {
    now = (deps.now ?? Date.now)();
    if (tryKeyExpired(key, now)) return true;
    const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    const base = key.baseUrl.replace(/\/+$/, "");
    const response = await call(`${base}/v1/me`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${key.key}` },
      redirect: "error",
      signal: AbortSignal.timeout(TRY_KEY_STATE_TIMEOUT_MS),
    });
    if (response.status !== 200) return tryKeyExpired(key, now);
    const body = (await response.json().catch(() => undefined)) as { plan?: unknown; try?: { state?: unknown } } | undefined;
    if (body?.plan !== "try" || typeof body.try?.state !== "string") return tryKeyExpired(key, now);
    const state = body.try.state;
    if (state === "live") return false;
    if (state === "spent" || state === "expired") return true;
    return tryKeyExpired(key, now);
  } catch {
    try {
      return tryKeyExpired(key, now);
    } catch {
      return false;
    }
  }
}
