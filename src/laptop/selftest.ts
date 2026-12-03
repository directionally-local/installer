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
 * Each step stops the run when it fails, with one line saying what to do about it. The result
 * (pass, or which step failed) is reported to POST /v1/selftest unless telemetry is off
 * (telemetry.ts); the report is best effort and never throws. The key is never printed.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type SelfTestStep = "key" | "model" | "token" | "file";

export interface SelfTestResult {
  ok: boolean;
  step?: SelfTestStep;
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
    out(`  ${c.red("✗")} key not accepted\n`);
    out("  dl.new didn't accept your key. Sign in again with dl login.\n\n");
    return finish({ ok: false, step: "key" });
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
    }
  } catch {
    // A thrown request is this step failing.
  }
  if (!answered) {
    out(`  ${c.red("✗")} one token generated\n`);
    out("  The model didn't answer. Check your connection and run dl again; if it keeps failing, sign in again with dl login.\n\n");
    return finish({ ok: false, step: "token" });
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
      body: JSON.stringify(result.ok ? { result: "pass" } : { result: "fail", step: result.step }),
      redirect: "error",
      signal: AbortSignal.timeout(SELF_TEST_REPORT_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status === 202;
  } catch {
    return false;
  }
}
