import { forgetDlKey, readDlKey, type DlKey } from "./dl-key.js";

/**
 * `dl logout` (ENG-883): forget dl's key on this computer and, best effort, revoke it on the
 * service first, so a key copied from this machine stops working too. The revoke is the key's own
 * DELETE /v1/keys/self (services/free/src/app.ts): a key can revoke itself and nothing else.
 * The file is removed even when dl.new can't be reached; the message says which happened.
 */

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface LogoutIO {
  out: (text: string) => void;
  err: (text: string) => void;
}

export interface LogoutDeps {
  env?: Env;
  /** dl's own sign-in (dl-key.ts); read from dl's config unless replaced. */
  dlKey?: () => Promise<DlKey | undefined>;
  /** Removes the saved key (0600 file); the real one unless replaced. */
  forget?: () => Promise<void>;
  fetch?: Fetch;
  timeoutMs?: number;
}

const REVOKE_TIMEOUT_MS = 4_000;

/** Keys the service can revoke by themselves: dl's own API keys (not an unclaimed try key). */
const isAccountKey = (key: DlKey): boolean => key.unclaimed !== true && (key.key.startsWith("dl_sk_") || key.key.startsWith("dlk_"));

/** Reads error.code from a JSON error body without throwing on non-JSON or unexpected shapes. */
async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "error" in body) {
      const error = (body as { error?: unknown }).error;
      if (error && typeof error === "object" && "code" in error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
    }
  } catch {
    // Non-JSON body: no code to inspect.
  }
  return undefined;
}

/** Whether the DELETE /v1/keys/self response proves the key no longer works. */
async function isRevoked(response: Response): Promise<boolean> {
  if (response.ok) return true;
  if (response.status === 404) return (await errorCode(response)) === "key_not_found";
  if (response.status === 401) return (await errorCode(response)) === "invalid_key";
  return false;
}

export async function logoutCommand(io: LogoutIO, deps: LogoutDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const key = await (deps.dlKey ?? (() => readDlKey(env)))();
  let revoked: "yes" | "no" | "none" = "none";
  if (key && isAccountKey(key)) {
    try {
      const response = await (deps.fetch ?? fetch)(`${key.baseUrl.replace(/\/+$/, "")}/v1/keys/self`, {
        method: "DELETE",
        headers: { accept: "application/json", authorization: `Bearer ${key.key}` },
        redirect: "error",
        signal: AbortSignal.timeout(deps.timeoutMs ?? REVOKE_TIMEOUT_MS),
      });
      // Only a 2xx, or a 401/404 whose error code says the key is invalid/gone, proves it no longer works.
      // An old server answers DELETE /v1/keys/self with 401 invalid_token, which does not mean revoked.
      revoked = (await isRevoked(response)) ? "yes" : "no";
    } catch {
      revoked = "no";
    }
  }
  await (deps.forget ?? (() => forgetDlKey(env)))();
  if (revoked === "yes") io.out("  Signed out: dl's key is gone from here and revoked, so it no longer works anywhere.\n");
  else if (revoked === "no") io.out("  Signed out on this computer: dl's key is gone from here, but dl.new couldn't be reached to revoke it. It still works where it was copied; revoke it at https://dl.new/keys.\n");
  else io.out("  Not signed in on this computer: there is no dl key here.\n");
  return 0;
}
