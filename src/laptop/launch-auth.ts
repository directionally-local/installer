import { browserSignIn, type DlKey, type SignInIO } from "./dl-key.js";

export interface LaunchAuthDeps {
  env?: Record<string, string | undefined>;
  terminal?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  signIn?: () => Promise<DlKey | undefined>;
}

/** A launch must not mistake a service outage for a revoked key. Never deletes saved state. */
export async function launchDlKey(saved: DlKey | undefined, io: SignInIO, deps: LaunchAuthDeps = {}): Promise<DlKey | undefined> {
  if (saved?.unclaimed) return saved; // Try-key expiry/claiming stays with the existing try-key flow.
  if (saved) {
    try {
      const response = await (deps.fetch ?? fetch)(saved.baseUrl.replace(/\/+$/, "") + "/v1/me", {
        headers: { accept: "application/json", authorization: ["Bearer", saved.key].join(" ") },
        redirect: "error", signal: AbortSignal.timeout(2_000),
      });
      // Only the status is needed; release even a streaming or stalled response immediately.
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 200) return saved;
      if (response.status !== 401) throw new Error("unavailable");
    } catch {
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
