/**
 * Limit notes for agents that fire a hook on a usage or rate limit but can't switch model and
 * discard or ignore hook output (Codex CLI, Grok Build, Cursor, Cline). The hook command
 * `dl <agent> hook notify` reads the agent's payload on stdin, and when it is a limit shows a
 * "continue in dl" note directly to the user: a terminal notification and window title written
 * to /dev/tty, falling back to a desktop notification.
 */
import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { readHookInput, terminalSequence } from "./claude-code-hook.js";

/** The line each agent's hook shows when it stops on a limit. */
export const NOTE_LINES = {
  codex: "Codex hit its limit. Continue in dl: dl codex",
  grok: "Grok hit its limit. Continue in dl: dl grok",
  cursor: "Grok Build (formerly Cursor) hit its limit. Continue in dl: dl api-key cursor",
  cline: "Cline hit its limit. Continue in dl: dl conductor",
} as const;

const LIMIT_RE = /\b429\b|rate[ _-]?limit|usage[ _-]?limit|too many requests|\bquota\b|insufficient[ _-]?(?:quota|credits?|balance)|credit balance|limit (?:reached|exceeded)|exceeded[^.]{0,24}limit|resource[ _-]?exhausted/i;

/** True only when `text` is a string that reads like a usage or rate limit message. */
export function limitLooksLike(text: unknown): boolean {
  return typeof text === "string" && LIMIT_RE.test(text);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The note Codex's PostModelRequest hook should show, if the payload is a failed limit. */
export function codexNote(payload: unknown): string | undefined {
  if (!isObject(payload)) return undefined;
  if (payload.hook_event_name !== "PostModelRequest") return undefined;
  if (payload.status !== "failed") return undefined;
  return limitLooksLike(payload.error) ? NOTE_LINES.codex : undefined;
}

/** The note Grok Build's StopFailure hook should show, if the payload is a rate limit. */
export function grokNote(payload: unknown): string | undefined {
  if (!isObject(payload)) return undefined;
  if (payload.hook_event_name !== "StopFailure" && payload.hookEventName !== "stop_failure") return undefined;
  if (payload.error === "rate_limit" || limitLooksLike(payload.errorDetails) || limitLooksLike(payload.lastAssistantMessage)) {
    return NOTE_LINES.grok;
  }
  return undefined;
}

/** At most the last `maxBytes` of a file as utf8; undefined on any error. */
export function readTranscriptTail(path: string, maxBytes = 65536): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    return buffer.toString("utf8", 0, read);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed or unusable; nothing else to do.
      }
    }
  }
}

/** The note Cursor's stop / sessionEnd hooks should show, if the payload is a limit. */
export function cursorNote(payload: unknown, readTranscript: (path: string) => string | undefined = readTranscriptTail): string | undefined {
  if (!isObject(payload)) return undefined;
  if (payload.hook_event_name === "sessionEnd") {
    if (payload.reason === "error" && (limitLooksLike(payload.error_message) || limitLooksLike(payload.error))) {
      return NOTE_LINES.cursor;
    }
    return undefined;
  }
  if (payload.hook_event_name === "stop" && payload.status === "error") {
    if (limitLooksLike(payload.error_message) || limitLooksLike(payload.error)) return NOTE_LINES.cursor;
    if (typeof payload.transcript_path === "string" && payload.transcript_path && limitLooksLike(readTranscript(payload.transcript_path))) {
      return NOTE_LINES.cursor;
    }
  }
  return undefined;
}

/** The note Cline's agent_error hook should show, if the error message is a limit. */
export function clineNote(payload: unknown): string | undefined {
  if (!isObject(payload)) return undefined;
  if (payload.hookName !== "agent_error") return undefined;
  if (!isObject(payload.error)) return undefined;
  return limitLooksLike(payload.error.message) ? NOTE_LINES.cline : undefined;
}

export interface ShowNoteDeps {
  /** Where to write the terminal sequence; /dev/tty unless replaced. */
  tty?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Runs a desktop notification command; spawnSync unless replaced. */
  run?: (command: string, args: string[]) => { status?: number | null } | undefined;
}

/**
 * Shows the note to the user: first as a terminal notification and window title on /dev/tty,
 * else as a desktop notification (osascript on macOS, notify-send on Linux). Never throws;
 * true when something was shown.
 */
export function showNote(line: string, deps: ShowNoteDeps = {}): boolean {
  const tty = deps.tty ?? "/dev/tty";
  try {
    let fd: number | undefined;
    try {
      fd = openSync(tty, "w");
      writeSync(fd, terminalSequence(line, deps.env ?? process.env));
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return true;
  } catch {
    // No terminal to write to: fall back to a desktop notification.
  }
  try {
    const platform = deps.platform ?? process.platform;
    let command: string;
    let args: string[];
    if (platform === "darwin") {
      command = "osascript";
      args = ["-e", `display notification ${JSON.stringify(line)} with title "dl"`];
    } else if (platform === "linux") {
      command = "notify-send";
      args = ["dl", line];
    } else {
      return false;
    }
    const run = deps.run ?? ((cmd: string, argv: string[]) => spawnSync(cmd, argv, { timeout: 2000, stdio: "ignore" }));
    const result = run(command, args);
    return result?.status === 0;
  } catch {
    return false;
  }
}

export interface NotifyAgentNoteDeps {
  show?: (line: string) => boolean;
  stdinTimeoutMs?: number;
}

/** `dl <agent> hook notify`: reads the hook payload, shows the note on a limit. Always 0. */
export async function notifyAgentNote(
  agent: "codex" | "grok" | "cursor" | "cline",
  stdin: NodeJS.ReadableStream & { isTTY?: boolean },
  deps: NotifyAgentNoteDeps = {},
): Promise<number> {
  try {
    const text = await readHookInput(stdin, deps.stdinTimeoutMs ?? 3000);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return 0;
    }
    const line =
      agent === "codex"
        ? codexNote(payload)
        : agent === "grok"
          ? grokNote(payload)
          : agent === "cursor"
            ? cursorNote(payload)
            : clineNote(payload);
    if (line) {
      try {
        (deps.show ?? ((note: string) => showNote(note)))(line);
      } catch {
        // A failed notification never changes the exit code.
      }
    }
  } catch {
    // Never throw from a hook.
  }
  return 0;
}
