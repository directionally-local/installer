import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { DL_API_URL, DL_DEFAULT_MODEL, dlSignInOrigin, type DlKey } from "./dl-key.js";
import { formatTokens } from "./free-tier.js";
import { dlVersion } from "../versions.js";

/**
 * The unclaimed "try" key: on a first run with no saved dl key, dl asks the service for a
 * DeepSeek-only key and starts the agent straight away, with no browser sign-in. Contract (frozen,
 * ENG-706 slice 1 ↔ slice 2):
 *   - POST /v1/try-keys { deviceId, deviceName?, tool: "dl" } → { key, keyId, expiresAt, realTokens,
 *     model, baseUrl, anthropicBaseUrl }; any non-200 (error.signIn: true) falls back to sign-in.
 *   - GET /v1/me with the try key → 200 { plan: "try", try: { state: "live" | "spent" | "expired",
 *     expiresAt, realTokens, usedRealTokens }, models: [DeepSeek] }; 401 once claimed.
 *     state !== "live" means the key is over.
 *   - GET /v1/models lists DeepSeek alone; other models get 402 try_model_limited; /v1/harness-keys
 *     refuses a try key (403 try_unsupported), so the key goes straight into the agent env.
 *   - POST /v1/cli-login/start takes tryKey alongside { tool, deviceName } to claim it; poll still
 *     returns the normal key and may add claim: { status: "claimed" } | { status: "skipped", reason }.
 *     dl saves poll's key as today and ignores the claim status.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The one line printed when dl starts on a try key, from the numbers the server gave: "trying dl
 * free, 1M tokens for 24h, run `dl login` to keep going." The token amount is left out when the
 * server didn't say (just "trying dl free"), and so is the time left when expiresAt is missing or
 * unreadable.
 */
export function tryKeyLine(input: { realTokens?: number; expiresAt?: string }, now: number = Date.now()): string {
  const tokens = typeof input.realTokens === "number" && Number.isFinite(input.realTokens) && input.realTokens > 0 ? formatTokens(input.realTokens) : undefined;
  const at = typeof input.expiresAt === "string" ? Date.parse(input.expiresAt) : Number.NaN;
  const hours = Number.isFinite(at) ? Math.max(1, Math.round((at - now) / 3_600_000)) : undefined;
  return `trying dl free${tokens ? `, ${tokens} tokens` : ""}${hours === undefined ? "" : ` for ${hours}h`}, run \`dl login\` to keep going.`;
}

/** Says the try key's line on stderr (never stdout: a script's stdout is only the agent's answer). */
export async function sayTryKey(io: { err: (text: string) => void }, key: Pick<DlKey, "realTokens" | "expiresAt">, now: number = Date.now()): Promise<void> {
  io.err(`  ${tryKeyLine(key, now)}\n`);
}

/**
 * The models a try key may use: DeepSeek alone (the service refuses any other model with
 * 402 try_model_limited). Generic so this file needs nothing from the agents' model lists; a
 * caller whose list has no DeepSeek falls back to its own built-in list.
 */
export function deepseekOnly<T extends { id: string }>(models: readonly T[]): readonly T[] {
  return models.filter((model) => model.id === DL_DEFAULT_MODEL);
}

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
  /** Whether dl is at a terminal (tryKeyAtTerminal); the TTY check unless replaced (tests). */
  terminal?: boolean;
}

/**
 * Whether dl may ask for a try key now: a person at a terminal and not CI. Scripts, CI and pipes
 * skip it, so they never use up the shared daily cap or the per-IP and per-device limits.
 */
export function tryKeyAtTerminal(env: Env = process.env, terminal?: boolean): boolean {
  const ci = env.CI?.trim().toLowerCase();
  if (ci !== undefined && ci !== "" && ci !== "0" && ci !== "false") return false;
  if (terminal !== undefined) return terminal;
  return process.stdin?.isTTY === true && process.stdout?.isTTY === true;
}

/**
 * Asks the service for an unclaimed try key. Never throws: a network error, any non-200, a
 * malformed body or a missing key/expiresAt is a refusal (undefined), and the caller falls back
 * to the browser sign-in.
 */
export async function requestTryKey(deps: RequestTryKeyDeps = {}): Promise<DlKey | undefined> {
  const env = deps.env ?? process.env;
  if (!tryKeyAtTerminal(env, deps.terminal)) return undefined;
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const now = deps.now ?? Date.now;
  try {
    const deviceId = deps.deviceId ?? (await readOrCreateDeviceId(env));
    const deviceNameValue = deps.deviceName ?? deviceName();
    const source: Record<string, string> = { dlVersion: dlVersion(), os: process.platform };
    const utmSource = env.DL_UTM_SOURCE?.trim();
    if (utmSource) source.utmSource = utmSource;
    const utmMedium = env.DL_UTM_MEDIUM?.trim();
    if (utmMedium) source.utmMedium = utmMedium;
    const utmCampaign = env.DL_UTM_CAMPAIGN?.trim();
    if (utmCampaign) source.utmCampaign = utmCampaign;
    const referrer = env.DL_REFERRER?.trim();
    if (referrer) source.referrer = referrer;
    const response = await call(`${dlSignInOrigin(env)}${TRY_KEY_PATH}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ tool: "dl", deviceId, deviceName: deviceNameValue, source }),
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
    const realTokens = typeof body?.realTokens === "number" && Number.isFinite(body.realTokens) && body.realTokens > 0 ? body.realTokens : undefined;
    return {
      key,
      ...(typeof body?.keyId === "string" ? { keyId: body.keyId } : {}),
      plan: "try",
      unclaimed: true,
      expiresAt,
      ...(realTokens === undefined ? {} : { realTokens }),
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
    // 401: the key was claimed (the old try key is revoked), so it is over too.
    if (response.status === 401) return true;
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
