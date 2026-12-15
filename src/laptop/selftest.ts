import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { palette } from "../ui.js";
import { DL_DEFAULT_MODEL, type DlKey } from "./dl-key.js";
import { telemetryOff } from "./telemetry.js";

/**
 * The first-run setup self-test: four quick checks that the key dl just saved actually works
 * here, so a broken setup is caught now rather than in the middle of someone's first task.
 *
 *   1. key    GET  /v1/me                 the key is accepted
 *   2. model  GET  /v1/models             the key has a model to use
 *   3. token  POST /v1/chat/completions   one token comes back
 *   4. file   a temp file written and read back (TMPDIR, disk space)
 *
 * Each step stops the run when it fails, with one line saying what to do about it. When the
 * service answers with its own refusal (a 402 with the allowance spent, a 429 queue, a 403, a
 * 5xx), that answer is shown as it is (ENG-481): the status, the code, the service's message and
 * the next step for that status, rather than one connection line for every failure. The result
 * (pass, or which step failed and why) is reported to POST /v1/selftest unless telemetry is off
 * (telemetry.ts); the report is best effort and never throws. The key is never printed.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type SelfTestStep = "key" | "model" | "token" | "file";

/** Why a check failed, from the status the service answered with (ENG-481). */
export type SelfTestFailureReason = "network" | "cap" | "rate" | "refused" | "server" | "other";

export interface SelfTestResult {
  ok: boolean;
  step?: SelfTestStep;
  /** The non-200 status the service answered with; left out when the request threw or it answered 200. */
  status?: number;
  /** Why it failed; left out on a pass. */
  reason?: SelfTestFailureReason;
}

export interface SelfTestDeps {
  env?: Env;
  fetch?: Fetch;
  /** Where the temp file goes; os.tmpdir() unless replaced. */
  tmp?: string;
  out?: (text: string) => void;
  color?: boolean;
}

export const SELF_TEST_KEY_TIMEOUT_MS = 8_000;
export const SELF_TEST_MODEL_TIMEOUT_MS = 8_000;
export const SELF_TEST_TOKEN_TIMEOUT_MS = 35_000;
export const SELF_TEST_REPORT_TIMEOUT_MS = 4_000;

/** The API's origin: the base URL without trailing slashes or a trailing /v1. */
function origin(raw: string): string {
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** What the service's error body says, as much as the self-test shows (services/free/src/errors.ts). */
interface ServiceError {
  code?: string;
  message?: string;
  plansUrl?: string;
  resetsAt?: string;
  upgradeLine?: string;
}

/** The service's message is shown on one line: longer than this is cut. */
const ERROR_MESSAGE_MAX = 400;

/** A trimmed, bounded string from the body, or undefined. */
function shortText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text === "" ? undefined : text.slice(0, max);
}

/**
 * The service's error body, `{"error": {"code", "message", ...extra}}`, as the self-test shows it.
 * Never throws: a body that isn't JSON, or isn't that shape, is empty.
 */
async function serviceError(response: Response): Promise<ServiceError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {};
  }
  const error = (body as { error?: unknown } | null | undefined)?.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return {};
  const raw = error as Record<string, unknown>;
  const upgrade = raw.upgrade && typeof raw.upgrade === "object" && !Array.isArray(raw.upgrade) ? (raw.upgrade as Record<string, unknown>) : undefined;
  return {
    code: shortText(raw.code, 80),
    message: shortText(raw.message, ERROR_MESSAGE_MAX),
    plansUrl: shortText(raw.plansUrl, 300),
    resetsAt: typeof raw.resetsAt === "string" && Number.isFinite(Date.parse(raw.resetsAt)) ? raw.resetsAt : undefined,
    upgradeLine: shortText(upgrade?.line, 300) ?? shortText(upgrade?.url, 300),
  };
}

/** Why a failed check failed, from the status the service answered with. */
function failureReason(status: number | undefined, threw: boolean): SelfTestFailureReason {
  if (threw) return "network";
  if (status === undefined) return "other";
  if (status === 402) return "cap";
  if (status === 429) return "rate";
  if (status === 401 || status === 403 || status === 404) return "refused";
  if (status >= 500 && status <= 599) return "server";
  return "other";
}

/** "Mon, Nov 16, 2026, 00:00 UTC": an ISO time as an unambiguous UTC date and time. */
function utcTime(iso: string): string {
  const date = new Date(iso);
  const day = date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
  return `${day}, ${time} UTC`;
}

/** Today's advice for a one-token call that failed without an answer. */
const CONNECTION_ADVICE = "The model didn't answer. Check your connection and run dl again; if it keeps failing, sign in again with dl login.";

/** The one line that says what to do about a failed one-token call, by the status it answered with. */
function nextStep(status: number | undefined, failure: ServiceError, retryAfter: number | undefined): string {
  if (status === undefined) return CONNECTION_ADVICE;
  if (status === 401) return "dl.new didn't accept your key. Sign in again with dl login.";
  if (status === 402) {
    const reset = failure.resetsAt ? ` It resets ${utcTime(failure.resetsAt)}.` : "";
    const where = failure.plansUrl ?? failure.upgradeLine;
    const point = where === undefined ? "Pick a plan at https://dl.new/pricing." : /^https?:\/\//.test(where) ? `Pick a plan at ${where}.` : where;
    return `Your allowance is spent.${reset} ${point}`;
  }
  if (status === 403) return failure.message ?? "dl.new refused this request. Write to contact@directionallylocal.com.";
  if (status === 404) return "dl.new doesn't offer this model right now. Pick a plan at https://dl.new/pricing.";
  if (status === 429) {
    const wait = retryAfter !== undefined ? ` Try again in ${retryAfter} seconds.` : "";
    return `dl.new is busy right now.${wait} Run dl again.`;
  }
  if (status >= 500 && status <= 599) return "This is on our side, not your setup. Try again in a minute; if it keeps failing, write to contact@directionallylocal.com.";
  return failure.message ?? CONNECTION_ADVICE;
}

/** Runs the four checks in order, printing each result; stops at the first failure. */
export async function runSelfTest(key: Pick<DlKey, "key" | "baseUrl">, deps: SelfTestDeps = {}): Promise<SelfTestResult> {
  const env = deps.env ?? process.env;
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const out = deps.out ?? ((text: string) => process.stdout.write(text));
  const c = palette(deps.color === true);
  const base = origin(key.baseUrl);
  const headers = { accept: "application/json", authorization: `Bearer ${key.key}` };
  // Every exit reports first; the report's own result doesn't change the outcome.
  const finish = async (result: SelfTestResult): Promise<SelfTestResult> => {
    await reportSelfTest(result, key, { env, fetch: deps.fetch });
    return result;
  };

  out(`\n  ${c.dim("Checking your setup…")}\n`);

  // 1. The key is accepted.
  let keyStatus: number | undefined;
  try {
    const response = await call(`${base}/v1/me`, { headers, redirect: "error", signal: AbortSignal.timeout(SELF_TEST_KEY_TIMEOUT_MS) });
    await response.body?.cancel().catch(() => undefined);
    keyStatus = response.status;
  } catch {
    out(`  ${c.red("✗")} key not accepted\n`);
    out("  Couldn't reach dl.new to check your key. Check your connection and run dl again.\n\n");
    return finish({ ok: false, step: "key" });
  }
  if (keyStatus !== 200) {
    out(`  ${c.red("✗")} key not accepted (HTTP ${keyStatus})\n`);
    out("  dl.new didn't accept your key. Sign in again with dl login.\n\n");
    return finish({ ok: false, step: "key", status: keyStatus, reason: failureReason(keyStatus, false) });
  }
  out(`  ${c.green("✓")} key accepted\n`);

  // 2. The key has a model: dl's default when it's listed, else the first one.
  let model: string | undefined;
  try {
    const response = await call(`${base}/v1/models`, { headers, redirect: "error", signal: AbortSignal.timeout(SELF_TEST_MODEL_TIMEOUT_MS) });
    if (response.status === 200) {
      const body = (await response.json().catch(() => undefined)) as { data?: unknown } | undefined;
      const data = Array.isArray(body?.data) ? (body.data as Array<{ id?: unknown }>) : [];
      const ids = data.map((entry) => (typeof entry?.id === "string" ? entry.id : "")).filter((id) => id !== "");
      const first = ids[0];
      if (first) model = ids.includes(DL_DEFAULT_MODEL) ? DL_DEFAULT_MODEL : first;
    }
  } catch {
    // A thrown request is this step failing.
  }
  if (!model) {
    out(`  ${c.red("✗")} model reachable\n`);
    out("  dl.new didn't list a model for your key. Run dl login to get a fresh key, then try again.\n\n");
    return finish({ ok: false, step: "model" });
  }
  out(`  ${c.green("✓")} model reachable (${model})\n`);

  // 3. One token comes back.
  let answered = false;
  let status: number | undefined;
  let threw = false;
  let failure: ServiceError = {};
  let retryAfter: number | undefined;
  try {
    const response = await call(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Say ok" }], max_tokens: 1 }),
      redirect: "error",
      signal: AbortSignal.timeout(SELF_TEST_TOKEN_TIMEOUT_MS),
    });
    if (response.status === 200) {
      const body = (await response.json().catch(() => undefined)) as { choices?: unknown } | undefined;
      answered = Array.isArray(body?.choices) && body.choices.length > 0;
    } else {
      // The service's own refusal: show it rather than one connection line for every failure.
      status = response.status;
      failure = await serviceError(response);
      const header = response.headers.get("retry-after")?.trim();
      retryAfter = header !== undefined && /^\d+$/.test(header) ? Number(header) : undefined;
    }
  } catch {
    // A thrown request is this step failing.
    threw = true;
  }
  if (!answered) {
    const suffix = status === undefined ? "" : failure.code ? ` (HTTP ${status} · ${failure.code})` : ` (HTTP ${status})`;
    out(`  ${c.red("✗")} one token generated${suffix}\n`);
    if (failure.message) out(`  ${failure.message}\n`);
    const advice = nextStep(status, failure, retryAfter);
    if (advice !== failure.message) out(`  ${advice}\n`);
    out("\n");
    return finish({ ok: false, step: "token", ...(status !== undefined ? { status } : {}), reason: failureReason(status, threw) });
  }
  out(`  ${c.green("✓")} one token generated\n`);

  // 4. A file can be written and read back where temp files go.
  const dirBase = deps.tmp ?? tmpdir();
  let wrote = false;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(dirBase, "dl-selftest-"));
    const file = join(dir, "check.txt");
    await writeFile(file, "dl ok\n", { mode: 0o600 });
    wrote = (await readFile(file, "utf8")) === "dl ok\n";
  } catch {
    wrote = false;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (!wrote) {
    out(`  ${c.red("✗")} a file written and read back\n`);
    out(`  Couldn't write a file in ${dirBase}. Check TMPDIR and free disk space.\n\n`);
    return finish({ ok: false, step: "file" });
  }
  out(`  ${c.green("✓")} a file written and read back\n`);

  out(`\n  ${c.green("✓")} your key works — you're ready\n\n`);
  return finish({ ok: true });
}

/**
 * Tells the service how the self-test went (POST /v1/selftest): pass, or which step failed.
 * Best effort: off with DL_NO_TELEMETRY or DO_NOT_TRACK (telemetry.ts), quick, and never throws.
 */
export async function reportSelfTest(result: SelfTestResult, key: Pick<DlKey, "key" | "baseUrl">, deps: { env?: Env; fetch?: Fetch } = {}): Promise<boolean> {
  if (telemetryOff(deps.env ?? process.env)) return false;
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  try {
    const response = await call(`${origin(key.baseUrl)}/v1/selftest`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${key.key}` },
      body: JSON.stringify(
        result.ok
          ? { result: "pass" }
          : {
              result: "fail",
              step: result.step,
              ...(result.status !== undefined ? { status: result.status } : {}),
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            },
      ),
      redirect: "error",
      signal: AbortSignal.timeout(SELF_TEST_REPORT_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status === 202;
  } catch {
    return false;
  }
}
