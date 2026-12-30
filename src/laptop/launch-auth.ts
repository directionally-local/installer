import { browserSignIn, type DlKey, type SignInIO } from "./dl-key.js";

/** Default budget for GET /v1/me when verifying a saved key on launch (matches harness-launch's
 * 10 s request budget; the old 2 s cut off launches whenever /v1/me took 2–6 s). */
export const CHECK_KEY_TIMEOUT_MS = 10_000;

export interface LaunchAuthDeps {
  env?: Record<string, string | undefined>;
  terminal?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  signIn?: () => Promise<DlKey | undefined>;
  timeoutMs?: number;
}

export type DlKeyCheck = "valid" | "invalid" | "unavailable";

/**
 * Checks a saved dl key against GET /v1/me: 200 is "valid", 401 is "invalid", and any other
 * status, network error or timeout is "unavailable" (a launch must not mistake a service outage
 * for a revoked key). An unclaimed try-key is "valid" without any request. Never deletes saved state.
 */
export async function checkDlKey(saved: DlKey, deps: Pick<LaunchAuthDeps, "fetch" | "timeoutMs"> = {}): Promise<DlKeyCheck> {
  if (saved.unclaimed) return "valid"; // Try-key expiry/claiming stays with the existing try-key flow.
  try {
    const response = await (deps.fetch ?? fetch)(saved.baseUrl.replace(/\/+$/, "") + "/v1/me", {
      headers: { accept: "application/json", authorization: ["Bearer", saved.key].join(" ") },
      redirect: "error", signal: AbortSignal.timeout(deps.timeoutMs ?? CHECK_KEY_TIMEOUT_MS),
    });
    // Only the status is needed; release even a streaming or stalled response immediately.
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 200) return "valid";
    if (response.status === 401) return "invalid";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

/** A launch must not mistake a service outage for a revoked key. Never deletes saved state. */
export async function launchDlKey(saved: DlKey | undefined, io: SignInIO, deps: LaunchAuthDeps = {}): Promise<DlKey | undefined> {
  if (saved) {
    const check = await checkDlKey(saved, deps);
    if (check === "valid") return saved;
    if (check === "unavailable") {
      io.err("  Couldn't verify your dl sign-in. Your saved key is unchanged. Check your connection and retry.\n");
      return undefined;
    }
  }
  if (!(deps.terminal ?? (process.stdin.isTTY === true && process.stderr.isTTY === true))) {
    io.err("  dl needs you signed in. Run dl login in a terminal, then retry this command.\n");
    return undefined;
  }
  const key = await (deps.signIn ?? (() => browserSignIn(io, { env: deps.env, intro: false })))();
  if (!key) io.err("  Not signed in. Run dl login to retry.\n");
  return key;
}
