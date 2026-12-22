import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { arch, homedir, hostname, platform } from "node:os";
import { dirname, join } from "node:path";
import { palette } from "../ui.js";
import { FREE_TIER_DEFAULT_URL } from "./free-tier.js";
import { imageProtocol, introBlock, mascotPng, rockFrame, WAITING_TEXT, welcomeHandle, welcomeText, type ImageProtocol } from "./onboarding.js";
import { isHeadless, openBrowser } from "./open-browser.js";
import { oneLine } from "./printable.js";
import { installIdPath, readInstallId } from "./install-id.js";
import { resolveTrySource } from "./try-source.js";
import { telemetryOff } from "./telemetry.js";
import { CLAIM_KEY_FIELD, requestTryKey, tryKeyOver } from "./try-key.js";

/**
 * dl's own sign-in: a dl key (dl_sk_…) for the person's dl.new account, on whatever plan they
 * have there (free or paid), with no Autopilot involved. It's the browser sign-in dl.new already
 * runs for CLIs (`/cli-login`, services/free/src/paid-web.ts):
 *
 * (the service at https://api.dl.new):
 *   1. POST <service>/v1/cli-login/start {tool: "dl", deviceName} → {loginId, userCode, verificationUri, interval, expiresIn}
 *   2. dl opens verificationUri (dl.new/cli-login?code=…) in the browser; the person signs in or
 *      signs up there (and picks a plan), checks the code and approves.
 *   3. dl polls POST <service>/v1/cli-login/poll {loginId} every `interval` seconds: 428
 *      authorization_pending, 429 slow_down, 403 access_denied, 410 expired_token, or (once)
 *      200 {key, keyId, accountId, plan, baseUrl, anthropicBaseUrl}.
 *
 * The key is kept in ~/.config/directionallylocal/dl-key.json (0600) and given to the agent dl
 * routes (as its API key, with base URL https://api.dl.new/v1 or /anthropic). It's never logged;
 * it's printed only when the person asks for it to set up an agent by hand.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface DlKey {
  key: string;
  keyId?: string;
  accountId?: string;
  /** The account's plan when it signed in ("starter", "pro", …); null is Free. */
  plan?: string | null;
  /** True for an unclaimed try key (no account yet); absent on an account key. */
  unclaimed?: boolean;
  /** When an unclaimed try key stops working (ISO time); absent on an account key. */
  expiresAt?: string;
  /** The real tokens an unclaimed try key comes with (POST /v1/try-keys); absent on an account key. */
  realTokens?: number;
  /** The API's origin, https://api.dl.new (no /v1). */
  baseUrl: string;
  /** https://api.dl.new/anthropic */
  anthropicBaseUrl: string;
  savedAt: string;
}

/** The public API address the keys work against. */
export const DL_API_URL = "https://api.dl.new";
/** The model dl's plans default to (any OpenAI-style tool can pick another from GET /v1/models). */
export const DL_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";

const REQUEST_TIMEOUT_MS = 15_000;
const REPORT_TIMEOUT_MS = 4_000;
/** /v1/me's plan, read on every agent launch: short, with the saved plan as the fallback. */
const PLAN_TIMEOUT_MS = 2_000;
/** The paid plans GET /v1/usage names (GET /v1/me calls them all "pro"). */
const USAGE_PLANS = new Set(["starter", "plus", "max", "fast20", "fast60", "fast129", "fast500"]);

/** Where the dl key lives: ${XDG_CONFIG_HOME:-~/.config}/directionallylocal/dl-key.json. */
export function dlKeyPath(env: Env = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
  return join(configHome, "directionallylocal", "dl-key.json");
}

function origin(raw: string): string {
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Where the browser sign-in starts and is polled: DL_SERVICE_URL (a test service), else https://api.dl.new. */
export function dlSignInOrigin(env: Env = process.env): string {
  return origin(env.DL_SERVICE_URL?.trim() || DL_API_URL);
}

/** Where agent requests go: DL_SERVICE_URL (a test service), AUTOPILOT_DL_FREE_URL, else free.directionallylocal.com. */
export function dlServiceOrigin(env: Env = process.env): string {
  return origin(env.DL_SERVICE_URL?.trim() || env.AUTOPILOT_DL_FREE_URL?.trim() || FREE_TIER_DEFAULT_URL);
}

/** The saved dl key, or undefined (none, unreadable, or not a dl key). */
export async function readDlKey(env: Env = process.env, path: string = dlKeyPath(env)): Promise<DlKey | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<DlKey> & { version?: unknown };
    if (value.version !== 1 || typeof value.key !== "string" || !value.key.trim()) return undefined;
    const baseUrl = typeof value.baseUrl === "string" && /^https?:\/\/[^\s/]+$/.test(value.baseUrl) ? value.baseUrl : DL_API_URL;
    return {
      key: value.key.trim(),
      ...(typeof value.keyId === "string" ? { keyId: value.keyId } : {}),
      ...(typeof value.accountId === "string" ? { accountId: value.accountId } : {}),
      plan: typeof value.plan === "string" ? value.plan : null,
      ...(value.unclaimed === true ? { unclaimed: true } : {}),
      ...(typeof value.expiresAt === "string" ? { expiresAt: value.expiresAt } : {}),
      ...(typeof value.realTokens === "number" && Number.isFinite(value.realTokens) && value.realTokens > 0 ? { realTokens: value.realTokens } : {}),
      baseUrl,
      anthropicBaseUrl: typeof value.anthropicBaseUrl === "string" && value.anthropicBaseUrl.startsWith("http") ? value.anthropicBaseUrl : `${baseUrl}/anthropic`,
      savedAt: typeof value.savedAt === "string" ? value.savedAt : "",
    };
  } catch {
    return undefined;
  }
}

/**
 * The plan GET /v1/me reports for this key ("free", "plus", "starter", "max", …), so a picker
 * follows an upgrade or downgrade rather than the plan saved at sign-in. /v1/me reports "pro" for
 * every paid account (the service's free/pro split), so when it says "pro" dl also reads
 * GET /v1/usage, whose plan names the paid tier ("plus", "starter", "max", "fast20", …). Undefined
 * when the service can't be read in time or says nothing useful: the caller falls back to the
 * saved plan. Never throws.
 */
export async function dlKeyPlan(key: Pick<DlKey, "key" | "baseUrl">, deps: { fetch?: Fetch; timeoutMs?: number } = {}): Promise<string | undefined> {
  try {
    const base = key.baseUrl.replace(/\/+$/, "");
    const timeoutMs = deps.timeoutMs ?? PLAN_TIMEOUT_MS;
    const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    const headers = { accept: "application/json", authorization: `Bearer ${key.key}` };
    const response = await call(`${base}/v1/me`, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return undefined;
    const body = (await response.json().catch(() => undefined)) as { plan?: unknown } | undefined;
    const plan = typeof body?.plan === "string" ? body.plan.trim().toLowerCase() : "";
    if (!plan) return undefined;
    if (plan !== "pro") return plan;
    // /v1/me's "pro" is the service's free/pro split; /v1/usage names the paid plan.
    try {
      const usage = await call(`${base}/v1/usage`, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      if (!usage.ok) return plan;
      const usageBody = (await usage.json().catch(() => undefined)) as { plan?: unknown } | undefined;
      const paid = typeof usageBody?.plan === "string" ? usageBody.plan.trim().toLowerCase() : "";
      return USAGE_PLANS.has(paid) ? paid : plan;
    } catch {
      return plan;
    }
  } catch {
    return undefined;
  }
}

export async function saveDlKey(key: DlKey, env: Env = process.env, path: string = dlKeyPath(env)): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ version: 1, ...key }, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}

export async function forgetDlKey(env: Env = process.env, path: string = dlKeyPath(env)): Promise<void> {
  await rm(path, { force: true });
}

/** The OpenAI-style and Anthropic-style base URLs for a key. */
export function keyUrls(key: Pick<DlKey, "baseUrl" | "anthropicBaseUrl">): { openai: string; anthropic: string } {
  return { openai: `${key.baseUrl.replace(/\/+$/, "")}/v1`, anthropic: key.anthropicBaseUrl };
}

/** "dl_sk_…a1b2": enough to tell keys apart, never the key. */
export function maskKey(key: string): string {
  return key.length > 14 ? `${key.slice(0, 6)}…${key.slice(-4)}` : "dl_sk_…";
}

/** The service's names for its fast plans. */
const FAST_PLAN_NAMES: Record<string, string> = { fast20: "Fast $20", fast60: "Fast $60", fast129: "Fast $129", fast500: "Fast $500" };

/** "Starter" for "starter"; "Fast $20" for "fast20"; "Free" when there's no paid plan. */
export function planName(plan: string | null | undefined): string {
  if (!plan) return "Free";
  const fast = FAST_PLAN_NAMES[plan.toLowerCase()];
  if (fast) return fast;
  return plan.slice(0, 1).toUpperCase() + plan.slice(1);
}

export interface SignInIO {
  out: (text: string) => void;
  err: (text: string) => void;
  color?: boolean;
}

export interface SignInDeps {
  env?: Env;
  fetch?: Fetch;
  /** Opens the URL in the browser; false when it couldn't (the link is shown either way). */
  open?: (url: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** This computer's name, shown on the approval page. */
  deviceName?: string;
  /** Where the key is saved; dlKeyPath(env) unless replaced. */
  path?: string;
  /** The one line about what dl is, printed first (the first run); omitted on a re-sign-in. */
  intro?: boolean;
  /** No browser here (an SSH session, Linux with no display): the link is shown, not opened. isHeadless(env) unless replaced. */
  headless?: boolean;
  /** The mascot beside the intro line (null: none); detected from the terminal unless replaced. */
  image?: { protocol: ImageProtocol; png: Buffer } | null;
  /** Animate the wait for the browser (a terminal); on with colour unless replaced. */
  spin?: boolean;
  /** Asks the service for an unclaimed try key on a first run; requestTryKey unless replaced. */
  requestTryKey?: () => Promise<DlKey | undefined>;
  /** A saved try key to attach to the account on this sign-in, sent as tryKey (dlKeyOrSignIn passes it). */
  claimKey?: string;
  /** Whether dl is at a terminal, for the try key (try-key.ts tryKeyAtTerminal); the TTY check unless replaced. */
  terminal?: boolean;
  /** The install script's id to send on the sign-in start (ENG-889); read from the config dir unless set. */
  installId?: string;
  /** ENG-988: the first-party visitor id (dl_vid) from the install command; read from the env / pending-source unless set. */
  visitorId?: string;
}

/** The mascot to draw beside the intro, when this terminal draws inline images. */
function detectImage(env: Env): { protocol: ImageProtocol; png: Buffer } | undefined {
  const protocol = imageProtocol(env, process.stdout.isTTY === true);
  const png = protocol ? mascotPng() : undefined;
  return protocol && png ? { protocol, png } : undefined;
}

/** The first run's line: what dl is, in the product's words. */
export const DL_PITCH = "dl gives your coding agent open models (DeepSeek, Kimi) on one flat plan.";

function deviceName(): string {
  return hostname().replace(/\.local$/, "").replace(/[^\x20-\x7e]/g, "").slice(0, 64).trim() || "computer";
}

async function post(call: Fetch, url: string, body: unknown, timeoutMs = REQUEST_TIMEOUT_MS, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, any> | undefined }> {
  const response = await call(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, body: (await response.json().catch(() => undefined)) as Record<string, any> | undefined };
}

/**
 * The browser sign-in, start to finish, in this terminal. Saves and returns the key, or undefined
 * after saying why not (denied, expired, the service unreachable).
 */
export async function browserSignIn(io: SignInIO, deps: SignInDeps = {}): Promise<DlKey | undefined> {
  const env = deps.env ?? process.env;
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const c = palette(io.color === true);
  const service = dlSignInOrigin(env);
  // ENG-889: the install script's id (next to dl-key.json unless a test path says where), sent on
  // the start so the service can join this install to the account that approves the sign-in.
  // An opted-out computer sends no install id either (ENG-889, Ash review): no link to an account.
  const installId = telemetryOff(env) ? undefined : (deps.installId ?? (await readInstallId(env, deps.path ? join(dirname(deps.path), "install-id") : installIdPath(env))));

  if (deps.intro !== false) io.out(introBlock(c.bold(DL_PITCH), (deps.image === undefined ? detectImage(env) : deps.image) ?? undefined));
  // A saved unclaimed try key is attached to the account on this sign-in, so its usage carries over.
  let claimKey = deps.claimKey;
  if (!claimKey) {
    const saved = await readDlKey(env, deps.path ?? dlKeyPath(env));
    if (saved?.unclaimed === true) claimKey = saved.key;
  }
  // ENG-988: the first-party visitor id the install command carried (DL_VISITOR_ID / pending-source),
  // sent on the start so the account joins the visit. Off with telemetry off, like the install id.
  const visitorId = telemetryOff(env) ? undefined : (deps.visitorId ?? (await resolveTrySource({ env })).visitorId);
  let started: { status: number; body: Record<string, any> | undefined };
  try {
    started = await post(call, `${service}/v1/cli-login/start`, { tool: "dl", deviceName: deps.deviceName ?? deviceName(), ...(installId ? { installId } : {}), ...(visitorId ? { visitorId } : {}), ...(claimKey ? { [CLAIM_KEY_FIELD]: claimKey } : {}) });
  } catch (error) {
    io.err(`\n  ${c.red("✗")} Couldn't reach dl.new to sign in (${error instanceof Error ? error.message : String(error)}). Check your connection and run dl again.\n`);
    return undefined;
  }
  const login = started.body;
  if (started.status !== 200 || typeof login?.loginId !== "string" || typeof login.userCode !== "string" || typeof login.verificationUri !== "string") {
    const message = typeof login?.error?.message === "string" ? oneLine(login.error.message, 300) : `dl.new answered HTTP ${started.status}.`;
    io.err(`\n  ${c.red("✗")} Couldn't start the sign-in: ${message}\n`);
    return undefined;
  }
  const url: string = login.verificationUri;
  // A headless box (SSH, no display): never claim a browser is opening; the link is the way in.
  const opened = !(deps.headless ?? isHeadless(env)) && (deps.open ?? openBrowser)(url);
  io.out(`\n  ${opened ? "Opening dl.new in your browser to sign in or sign up." : "Open this link in a browser to sign in or sign up:"}\n`);
  io.out(`    ${c.dim("Code")}   ${c.bold(login.userCode)}   ${c.dim("(check it matches the page)")}\n`);
  io.out(`    ${c.dim("Link")}   ${c.cyan(url)}${opened ? c.dim("   (if it didn't open)") : ""}\n\n`);

  // The wait: a rocking spinner at a terminal (the line is redrawn in place), else one plain line.
  const spin = deps.spin ?? io.color === true;
  const waiting = (frame: string) => `\r\x1b[2K  ${c.cyan(frame)} ${WAITING_TEXT} ${c.dim("(Ctrl-C to stop)")}`;
  let tick = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  if (spin) {
    io.out(waiting(rockFrame(tick++)));
    timer = setInterval(() => io.out(waiting(rockFrame(tick++))), 120);
    timer.unref?.();
  } else {
    io.out(`  ${c.dim(`${WAITING_TEXT}… (Ctrl-C to stop)`)}\n`);
  }
  // Stops the spinner and clears its line, before anything else is printed.
  const settle = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    io.out("\r\x1b[2K");
  };

  try {
    let interval = Math.max(1, typeof login.interval === "number" ? login.interval : 2) * 1000;
    const deadline = now() + Math.max(60, typeof login.expiresIn === "number" ? login.expiresIn : 600) * 1000;
    let failures = 0;
    while (now() < deadline) {
      await sleep(interval);
      let polled: { status: number; body: Record<string, any> | undefined };
      try {
        polled = await post(call, `${service}/v1/cli-login/poll`, { loginId: login.loginId });
        failures = 0;
      } catch {
        // A blip while waiting: keep waiting, unless the service stays away.
        if (++failures >= 5) {
          settle();
          io.err(`  ${c.red("✗")} Lost the connection to dl.new while waiting. Run dl again to sign in.\n`);
          return undefined;
        }
        continue;
      }
      if (polled.status === 200 && typeof polled.body?.key === "string") {
        const body = polled.body;
        const baseUrl = typeof body.baseUrl === "string" && /^https?:\/\/[^\s/]+\/?$/.test(body.baseUrl) ? body.baseUrl.replace(/\/+$/, "") : DL_API_URL;
        const key: DlKey = {
          key: body.key,
          ...(typeof body.keyId === "string" ? { keyId: body.keyId } : {}),
          ...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
          plan: typeof body.plan === "string" ? body.plan : null,
          baseUrl,
          anthropicBaseUrl: typeof body.anthropicBaseUrl === "string" && body.anthropicBaseUrl.startsWith("http") ? body.anthropicBaseUrl : `${baseUrl}/anthropic`,
          savedAt: new Date(now()).toISOString(),
        };
        await saveDlKey(key, env, deps.path);
        // The waiting line becomes the welcome.
        settle();
        io.out(`${!spin && io.color === true ? "\x1b[1F\x1b[2K" : ""}  ${c.green("✓")} ${welcomeText(welcomeHandle(body.login, body.email))} ${c.dim(`${planName(key.plan)} plan`)}\n`);
        return key;
      }
      const code = polled.body?.error?.code;
      if (code === "authorization_pending") continue;
      if (code === "slow_down") {
        interval += 1000;
        continue;
      }
      settle();
      if (code === "access_denied") {
        io.err(`  ${c.red("✗")} The sign-in was denied in the browser. Run dl to try again.\n`);
        return undefined;
      }
      if (code === "expired_token") break;
      const message = typeof polled.body?.error?.message === "string" ? oneLine(polled.body.error.message, 300) : `dl.new answered HTTP ${polled.status}.`;
      io.err(`  ${c.red("✗")} The sign-in didn't finish: ${message}\n`);
      return undefined;
    }
    settle();
    io.err(`  ${c.red("✗")} The sign-in expired before it was approved. Run dl to try again.\n`);
    return undefined;
  } finally {
    settle();
  }
}

/**
 * The saved key; else one made from an older Autopilot free tier sign-in (`migrate`, so an update
 * doesn't sign anyone out); else (in a terminal) a browser sign-in now.
 */
export async function dlKeyOrSignIn(io: SignInIO, deps: SignInDeps & { interactive?: boolean; read?: () => Promise<DlKey | undefined>; migrate?: () => Promise<DlKey | undefined> } = {}): Promise<DlKey | undefined> {
  const env = deps.env ?? process.env;
  const terminal = deps.interactive !== false && (deps.terminal ?? deps.interactive ?? (process.stdin.isTTY === true && process.stderr.isTTY === true));
  const saved = await (deps.read ?? (() => readDlKey(env, deps.path)))();
  if (saved) {
    // An expired or spent try key is claimed through the normal browser sign-in; no new try key.
    if (saved.unclaimed === true && (await tryKeyOver(saved, { fetch: deps.fetch, now: deps.now }))) {
      if (!terminal) return undefined;
      return browserSignIn(io, { ...deps, claimKey: saved.key });
    }
    return saved;
  }
  if (!terminal) {
    io.err("  dl needs you signed in. Run dl login in a terminal, then retry this command.\n");
    return undefined;
  }
  const migrated = await deps.migrate?.().catch(() => undefined);
  if (migrated) return migrated;
  // First run: try an unclaimed try key (no browser sign-in); a refusal falls back to sign-in.
  // The caller says the try key's line (try-key.ts sayTryKey), once per launch.
  const tried = await (deps.requestTryKey ?? (() => requestTryKey({ env, fetch: deps.fetch, now: deps.now, terminal: deps.terminal })))().catch(() => undefined);
  if (tried) {
    await saveDlKey(tried, env, deps.path);
    return tried;
  }
  return browserSignIn(io, deps);
}

export interface AgentRequest {
  name: string;
  os: string;
  arch: string;
  dlVersion: string;
  found: string[];
}

/** The request body for an agent dl doesn't know: the name cut to 80 characters, one line. */
export function agentRequest(name: string, found: readonly string[], dlVersion: string): AgentRequest {
  return { name: oneLine(name, 80).slice(0, 80), os: platform(), arch: arch(), dlVersion, found: [...found] };
}

/**
 * Tells the service which agent someone uses that dl doesn't know (POST /v1/agent-request), so
 * the owner hears about it. Best effort and quick: it never throws, and nothing waits on it
 * longer than a few seconds. With a dl key, it's sent as the Bearer token (who asked).
 */
export async function reportAgentRequest(request: AgentRequest, deps: { env?: Env; fetch?: Fetch; key?: string } = {}): Promise<boolean> {
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  try {
    const result = await post(call, `${dlServiceOrigin(deps.env ?? process.env)}/v1/agent-request`, request, REPORT_TIMEOUT_MS, deps.key ? { authorization: `Bearer ${deps.key}` } : {});
    return result.status === 200 && result.body?.ok === true;
  } catch {
    return false;
  }
}
