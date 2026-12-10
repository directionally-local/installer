/**
 * The invite line after a session (ENG-479): dl asks the service once, at the end of a clean
 * interactive session, whether to show the person their own referral link. The service decides
 * (the reward is on, the account has a code, it made a request in the last day, and it hasn't
 * been shown the line in 7 days); dl only prints what it answers.
 *
 * Best effort, never fails or delays a session (3 s cap), and never logs the key or the link.
 * Print mode (`-p`, `--print`) and CI runs get no output: the caller also only asks at a real
 * terminal.
 */

export const INVITE_TIMEOUT_MS = 3_000;

export interface InviteOffer {
  origin: string;
  key: string;
  io: { err: (text: string) => void };
  env?: Record<string, string | undefined>;
  args?: string[];
  terminal: boolean;
  exitCode: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * Whether this run may be offered the invite line: a clean exit, a real terminal, not CI, and not
 * print mode. Print mode and CI runs get no output; the caller also only asks at a real terminal.
 */
export function inviteWanted(input: { terminal: boolean; exitCode: number; args?: string[]; env?: Record<string, string | undefined> }): boolean {
  if (input.exitCode !== 0) return false;
  if (!input.terminal) return false;
  if (input.env?.CI) return false;
  const args = input.args ?? [];
  if (args.includes("-p") || args.includes("--print")) return false;
  return true;
}

/**
 * Asks the service whether to show the invite line, and prints it to stderr when it says yes.
 * Returns the line shown, or undefined. Never throws: a failed or slow ask prints nothing.
 */
export async function offerInvite(input: InviteOffer): Promise<string | undefined> {
  if (!inviteWanted(input)) return undefined;
  try {
    const call = input.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    const response = await call(`${input.origin.replace(/\/+$/, "")}/v1/invite/shown`, {
      method: "POST",
      headers: { accept: "application/json", authorization: `Bearer ${input.key}` },
      redirect: "error",
      signal: AbortSignal.timeout(INVITE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body = (await response.json().catch(() => undefined)) as { show?: unknown; line?: unknown } | undefined;
    if (!body || body.show !== true || typeof body.line !== "string" || body.line.length === 0) return undefined;
    input.io.err("  " + body.line + "\n");
    return body.line;
  } catch {
    return undefined;
  }
}
