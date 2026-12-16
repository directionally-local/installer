import { credentials, type UsageDeps } from "./usage.js";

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
/** `dl invite` (ENG-699): an explicit command, so it may wait a little longer than the session line. */
export const INVITE_COMMAND_TIMEOUT_MS = 5_000;

export const INVITE_USAGE = `  Usage: dl invite [--json]

  dl invite        your personal invite link (dl.new/r/<code>) and what a friend gets
  dl invite --json the same as JSON

  Not signed in? Run dl login.
`;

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

/**
 * `dl invite [--json]` (ENG-699): the signed-in account's personal invite link and the service's
 * invite line, as the service sends them (`POST /v1/invite/shown` with {"surface":"cli-invite"},
 * so the amount and wording are never hardcoded here). Works piped: a plain print, no prompts.
 * The same saved credential as `dl usage` (dl's own key, else Autopilot's free tier sign-in).
 * Exit codes: 0 shown, 1 not signed in / key refused / no invite link available / could not be
 * read, 2 a bad argument.
 */
export async function inviteCommand(args: string[], io: { out: (text: string) => void; err: (text: string) => void }, deps: UsageDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  if (args.includes("--help") || args.includes("-h")) {
    io.out(INVITE_USAGE);
    return 0;
  }
  if (args.some((arg) => arg !== "--json")) {
    io.err(INVITE_USAGE);
    return 2;
  }
  const json = args.includes("--json");
  const now = deps.now ?? Date.now();
  const found = await credentials(deps, env, now);
  if (!found) {
    io.err("  Not signed in. Run `dl login` to sign in to dl.new.\n");
    return 1;
  }
  const call = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  let response: Response;
  try {
    response = await call(`${found.origin}/v1/invite/shown`, {
      method: "POST",
      headers: { accept: "application/json", authorization: `Bearer ${found.token}`, "content-type": "application/json" },
      body: JSON.stringify({ surface: "cli-invite" }),
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? INVITE_COMMAND_TIMEOUT_MS),
    });
  } catch {
    io.err("  Could not reach dl.new to read your invite link. Check your connection and try again.\n");
    return 1;
  }
  if (response.status === 401) {
    io.err("  Your dl key was not accepted (expired or revoked). Run `dl login` to sign in again.\n");
    return 1;
  }
  if (!response.ok) {
    io.err(`  Could not read your invite link from dl.new (HTTP ${response.status}).\n`);
    return 1;
  }
  const body = (await response.json().catch(() => undefined)) as { show?: unknown; link?: unknown; line?: unknown } | undefined;
  const link = typeof body?.link === "string" && body.link.length > 0 ? body.link : undefined;
  const line = typeof body?.line === "string" && body.line.length > 0 ? body.line : undefined;
  if (!body || body.show !== true || link === undefined || line === undefined) {
    io.err("  No invite link is available on this account right now.\n");
    return 1;
  }
  io.out(json ? `${JSON.stringify({ link, line }, null, 2)}\n` : `  ${link}\n\n  ${line}\n`);
  return 0;
}
