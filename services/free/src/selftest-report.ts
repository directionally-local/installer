/**
 * The first-run setup check (ENG-166): dl's router runs four checks after the first sign-in
 * (installed from installer's src/laptop/selftest.ts) and reports the outcome here, so activation
 * can be measured: how many first runs pass, and where the others stop.
 *
 *   POST /v1/selftest {result: "pass" | "fail", step?} → 202 {ok: true}
 *     with the dl key, any other key or an access token. 400 invalid_request; 401; 429 past
 *     SELFTEST_PER_HOUR an hour per account.
 *
 * One funnel row (funnel-events.ts) per account per UTC day, id selftest:<githubId>:<day>, props
 * {result} and, on a fail, {step}: "key" (the key was refused), "model" (no model listed for it),
 * "token" (the model didn't generate a token) or "file" (no temp file could be written).
 */

export const SELFTEST_PATH = "/v1/selftest";
export const SELFTEST_MAX_BYTES = 1024;
export const SELFTEST_PER_HOUR = 20;

/** The four steps of the check, in the order dl runs them. */
export const SELFTEST_STEPS = ["key", "model", "token", "file"] as const;
export type SelfTestStep = (typeof SELFTEST_STEPS)[number];

export interface SelfTestReport {
  result: "pass" | "fail";
  /** The first step that failed; null on a pass (a pass with a step drops it). */
  step: SelfTestStep | null;
}

/** Checks a POST /v1/selftest body. Unknown fields are ignored. */
export function parseSelfTestReport(body: unknown): { ok: true; value: SelfTestReport } | { ok: false; message: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, message: 'Send {result: "pass" | "fail", step?}.' };
  const raw = body as Record<string, unknown>;
  if (raw.result !== "pass" && raw.result !== "fail") return { ok: false, message: 'result is "pass" or "fail".' };
  const step = typeof raw.step === "string" && (SELFTEST_STEPS as readonly string[]).includes(raw.step) ? (raw.step as SelfTestStep) : null;
  // A failure says where it stopped, so the row can be read without the client's log.
  if (raw.result === "fail" && !step) return { ok: false, message: 'A failed check names its step: "key", "model", "token" or "file".' };
  return { ok: true, value: { result: raw.result, step: raw.result === "fail" ? step : null } };
}
