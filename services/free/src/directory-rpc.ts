/**
 * ENG-1180 / ENG-1201: the Worker's proxy around the Directory Durable Object.
 *
 * Every Directory call made through it is counted for a per-minute call log, grouped by RPC
 * method and by the route that sent it (or a fixed label for cron jobs, background work and
 * AccountObject's own calls), and retried through the DO overload error. The tally lives in the
 * Worker isolate and only console.logs one line per active minute; it never touches the
 * Directory (no extra DO RPCs, no DO CPU), so calls that fail with the overload error before
 * reaching the DO are counted too.
 *
 * No `cloudflare:workers` import here (types only from app.ts): modules the tests load without
 * the Workers harness import this file directly.
 */
import type { Ctx, Env } from "./app.js";

/** ENG-1180: base delays (ms) between retries of a Directory DO call that failed with the overload error (~8.9s total). */
export const directoryRetryDelays = [200, 400, 800, 1500, 2500, 3500];

/** ENG-1180: hard cap on the total time spent waiting between Directory DO retries. */
export const DIRECTORY_RETRY_MAX_WAIT_MS = 9000;

/**
 * ENG-1180 step 4: the gate read (method `gate`, every chat and API request's runtime config)
 * gets a longer retry window than other Directory calls. A deploy switch cold-starts every
 * isolate and the Directory DO; at the 29 Dec 12:19:51 UTC promote the DO answered "Durable
 * Object is overloaded. Requests queued for too long." for ~18 s (12:20:40–12:20:58, 29 requests
 * failed), longer than the default ~9 s retry budget, so requests gave up while the DO was
 * still waking. These delays (jittered 0.75–1.25x) sum to 30 s, capped at
 * 30 s (Ash review: 60 s would hang every chat request for a minute in a real Directory outage
 * and the retries each add load to a DO that is already queueing).
 */
export const gateOverloadRetryDelays = [200, 400, 800, 1500, 2500, 3500, 5000, 5000, 5000, 6100];

/** ENG-1180 step 4: hard cap on the total time spent waiting between gate retries (ms). */
export const GATE_OVERLOAD_RETRY_MAX_WAIT_MS = 30_000;

/**
 * ENG-1180: true only for the Directory DO's cutover error ("Durable Object is overloaded. Requests queued for too long.").
 * This error is thrown before the request reaches the DO, so retrying is safe; timeouts/connection losses may have
 * already run (money spend/write safety), so never retry them.
 */
export function isDoOverloadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.toLowerCase().includes("durable object is overloaded");
}

export interface RetryDoOverloadOptions {
  delays?: readonly number[];
  maxWaitMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** ENG-1180: retry fn while it throws the DO overload error, waiting a jittered delay between attempts within maxWaitMs; rethrow anything else at once. */
export async function retryDoOverload<T>(fn: () => Promise<T> | T, options: RetryDoOverloadOptions = {}): Promise<T> {
  const delays = options.delays ?? directoryRetryDelays;
  const maxWaitMs = options.maxWaitMs ?? DIRECTORY_RETRY_MAX_WAIT_MS;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  let waited = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!isDoOverloadError(error) || attempt >= delays.length) throw error;
      const remaining = maxWaitMs - waited;
      if (remaining <= 0) throw error;
      const base = delays[attempt];
      if (base === undefined) throw error;
      attempt++;
      const jittered = Math.round(base * (0.75 + 0.5 * random()));
      const delay = Math.min(jittered, remaining);
      waited += delay;
      await sleep(delay);
    }
  }
}

function directoryRetryDelaysFor(env: Pick<Env, "DO_OVERLOAD_RETRY_MS">): readonly number[] {
  const raw = env.DO_OVERLOAD_RETRY_MS;
  if (raw === undefined) return directoryRetryDelays;
  const parsed = raw.split(",").map((part) => Number(part.trim())).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length > 0 ? parsed : directoryRetryDelays;
}

// ENG-1201: per-minute tally of Directory DO RPC calls, grouped by route and method.
// Module-level so one Worker isolate emits one summary line per minute instead of one per call.
let directoryCallMinute: number | undefined;
let directoryCallCounts = new Map<string, number>();

/** Clears the Directory call tally (tests only). */
export function resetDirectoryCallLogForTests(): void {
  directoryCallMinute = undefined;
  directoryCallCounts = new Map();
}

const PATH_SEGMENT_MAX = 16;
const VERSION_SEGMENT = /^v\d+$/;

/**
 * ENG-1201: the pathname as a log key, never raw. Any segment with a digit or longer than 16
 * characters becomes ":id", so tokens and ids in the path (/v1/claim/<token>, /v1/cli-login/<code>,
 * /admin/people/<n>, /v1/keys/<id>) neither reach the Cloudflare logs nor split the tallies.
 * The version prefix (v1, v2) is kept as is.
 */
function directoryCallPath(pathname: string): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return path;
  return path
    .split("/")
    .map((segment) => {
      if (segment === "" || VERSION_SEGMENT.test(segment)) return segment;
      if (/[0-9]/.test(segment) || segment.length > PATH_SEGMENT_MAX) return ":id";
      return segment;
    })
    .join("/");
}

function directoryCallRoute(c: Ctx): string {
  const method = c.request?.method;
  const pathname = c.url?.pathname;
  // Bare fake ctx objects in older tests have neither; keep them countable under one key.
  if (!method || !pathname) return "(unknown)";
  return `${method} ${directoryCallPath(pathname)}`;
}

function flushDirectoryCallLog(minute: number, counts: Map<string, number>): void {
  if (counts.size === 0) return;
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const shown = entries.slice(0, 40);
  const omitted = entries.slice(40);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  const parts = shown.map(([key, n]) => `${key}=${n}`);
  if (omitted.length > 0) parts.push(`other=${omitted.reduce((sum, [, n]) => sum + n, 0)}`);
  const stamp = new Date(minute * 60000).toISOString().slice(0, 16) + "Z";
  console.log(`directory calls ${stamp} total=${total}: ${parts.join(", ")}`);
}

function recordDirectoryCall(route: string, method: string, at: number): void {
  try {
    const minute = Math.floor(at / 60000);
    if (directoryCallMinute === undefined) {
      directoryCallMinute = minute;
    } else if (minute !== directoryCallMinute) {
      // A call in a new minute closes the previous minute's tally; an empty minute logs nothing.
      flushDirectoryCallLog(directoryCallMinute, directoryCallCounts);
      directoryCallMinute = minute;
      directoryCallCounts = new Map();
    }
    // Bare fake ctx objects in older tests have no request/url: one fallback bucket.
    const key = route === "(unknown)" ? "(unknown) ?" : `${route} ${method}`;
    directoryCallCounts.set(key, (directoryCallCounts.get(key) ?? 0) + 1);
  } catch {
    // Tallying must never break a Directory call.
  }
}

/** ENG-1180 step 4: the overload retry plan for one gate read. */
export interface GateRetryPlan {
  delays: readonly number[];
  maxWaitMs?: number;
}

/**
 * ENG-1180 step 4: the overload retry schedule for the gate read of a request (runtime(c)).
 * - With no usable cached fallback: the long schedule (delays sum 30 s, hard cap 30 s), so a
 *   deploy switch's cold start is waited out instead of failing the request: at the 29 Dec
 *   12:19:51 UTC promote the Directory DO answered overloaded for ~18 s (12:20:40–12:20:58, 29
 *   requests failed), longer than the default ~9 s budget.
 * - With a usable cached fallback (the caller-less stale gate, or the caller's cached person
 *   plus the shared gate): the default ~9 s schedule, so the fallback is served quickly instead
 *   of the request hanging behind 30 s of retries (Ash review on #1192).
 * - DO_OVERLOAD_RETRY_MS (tests) overrides both.
 */
export function gateRetryPlan(env: Pick<Env, "DO_OVERLOAD_RETRY_MS">, hasFallback: boolean): GateRetryPlan {
  if (env.DO_OVERLOAD_RETRY_MS !== undefined) return { delays: directoryRetryDelaysFor(env) };
  return hasFallback
    ? { delays: directoryRetryDelays, maxWaitMs: DIRECTORY_RETRY_MAX_WAIT_MS }
    : { delays: gateOverloadRetryDelays, maxWaitMs: GATE_OVERLOAD_RETRY_MAX_WAIT_MS };
}

/**
 * ENG-1180 step 4: one `gate` read of the Directory stub for a request's runtime(c), counted in
 * the per-minute call log under "gate" and retried through the DO overload error with the plan
 * from `gateRetryPlan`. Only the runtime gate read (every chat, API and web request) uses the
 * long schedule; other gate callers (admin views, personLimits) keep `directory(c)` unchanged.
 */
export function directoryGate<T>(c: Ctx, args: readonly unknown[], hasFallback: boolean): Promise<T> {
  const now = () => (typeof c.now === "function" ? c.now() : Date.now());
  const stub = c.env.DIRECTORY.getByName("directory");
  recordDirectoryCall(directoryCallRoute(c), "gate", now());
  const plan = gateRetryPlan(c.env, hasFallback);
  // Reflect.apply, not value.apply(): on a Cloudflare RPC stub reading `.apply` is an RPC lookup.
  const value = Reflect.get(stub, "gate", stub) as (...a: unknown[]) => Promise<T>;
  return retryDoOverload(() => Reflect.apply(value, stub, args as unknown[]), { delays: plan.delays, ...(plan.maxWaitMs !== undefined ? { maxWaitMs: plan.maxWaitMs } : {}) });
}

/**
 * ENG-1201: a Directory stub whose RPC calls are counted for the per-minute call log (grouped by
 * route label and method) and retried through the DO overload error with `delays` (empty: none).
 */
export function countedDirectory<T extends object>(stub: T, route: () => string, now: () => number, delays: readonly number[]): T {
  return new Proxy(stub, {
    get(target, prop) {
      // Test hook: the raw stub below this proxy (a test fault injected on it reaches every call).
      if (prop === "__dlStub") return stub;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const method = typeof prop === "string" ? prop : String(prop);
      // Reflect.apply, not value.apply(): on a Cloudflare RPC stub reading `.apply` is an RPC lookup.
      return (...args: unknown[]) => {
        // Count once per call, not per retry attempt inside retryDoOverload.
        recordDirectoryCall(route(), method, now());
        return retryDoOverload(() => Reflect.apply(value, target, args), { delays });
      };
    },
  });
}

const directoryProxies = new WeakMap<Ctx, ReturnType<Env["DIRECTORY"]["getByName"]>>();

export function directory(c: Ctx) {
  const cached = directoryProxies.get(c);
  if (cached) return cached;
  const now = () => (typeof c.now === "function" ? c.now() : Date.now());
  const proxy = countedDirectory(c.env.DIRECTORY.getByName("directory"), () => directoryCallRoute(c), now, directoryRetryDelaysFor(c.env));
  directoryProxies.set(c, proxy);
  return proxy;
}

/**
 * ENG-1201: a counted Directory proxy for callers outside an HTTP route (cron jobs, the fetch
 * pre-route custom-host check, internal helpers). Same per-minute call log under the fixed route
 * label; no overload retry, exactly like calling the stub directly.
 */
export function directoryFor(env: Pick<Env, "DIRECTORY">, route: string, now: () => number) {
  return countedDirectory(env.DIRECTORY.getByName("directory"), () => route, now, []);
}
