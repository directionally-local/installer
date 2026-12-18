import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { terminalSequence } from "./claude-code-hook.js";
import {
  NOTE_LINES,
  clineNote,
  codexNote,
  cursorNote,
  grokNote,
  limitLooksLike,
  notifyAgentNote,
  readTranscriptTail,
  showNote,
} from "./limit-note.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dl-limit-note-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function stdinFor(payload: unknown): Readable {
  return Readable.from([typeof payload === "string" ? payload : JSON.stringify(payload)]);
}

describe("limitLooksLike", () => {
  it("matches usage and rate limit messages", () => {
    for (const text of [
      "You've hit your usage limit. Try again later.",
      "429 Too Many Requests",
      "rate_limit_error",
      "insufficient_quota",
      "RESOURCE_EXHAUSTED",
      "You have reached your quota",
      "Your credit balance is too low",
      "limit reached",
      "exceeded your current limit",
      "rate limit",
      "usage_limit",
      "resource-exhausted",
    ]) {
      assert.equal(limitLooksLike(text), true, text);
    }
  });

  it("does not match other errors or non-strings", () => {
    for (const text of ["invalid_request_error", "401 unauthorized", "ENOENT", "model not found", "", "quotation"]) {
      assert.equal(limitLooksLike(text), false, text);
    }
    for (const value of [undefined, null, 429, {}, ["429"]]) {
      assert.equal(limitLooksLike(value), false);
    }
  });
});

describe("codexNote", () => {
  it("returns the note for a failed PostModelRequest limit", () => {
    assert.equal(
      codexNote({ hook_event_name: "PostModelRequest", status: "failed", error: "You've hit your usage limit. Try again later." }),
      NOTE_LINES.codex,
    );
    assert.equal(codexNote({ hook_event_name: "PostModelRequest", status: "failed", error: "429 Too Many Requests" }), NOTE_LINES.codex);
  });

  it("returns undefined for other payloads", () => {
    assert.equal(codexNote({ hook_event_name: "PostModelRequest", status: "completed", error: "429" }), undefined);
    assert.equal(codexNote({ hook_event_name: "PostModelRequest", status: "failed", error: "invalid_request_error" }), undefined);
    assert.equal(codexNote({ hook_event_name: "Stop", status: "failed", error: "429" }), undefined);
    assert.equal(codexNote(undefined), undefined);
    assert.equal(codexNote([]), undefined);
  });
});

describe("grokNote", () => {
  it("returns the note for a StopFailure rate limit", () => {
    assert.equal(grokNote({ hook_event_name: "StopFailure", error: "rate_limit" }), NOTE_LINES.grok);
    assert.equal(grokNote({ hookEventName: "stop_failure", errorDetails: "429 Too Many Requests" }), NOTE_LINES.grok);
    assert.equal(grokNote({ hookEventName: "stop_failure", lastAssistantMessage: "You've reached your usage limit" }), NOTE_LINES.grok);
  });

  it("returns undefined for other payloads", () => {
    assert.equal(grokNote({ hook_event_name: "StopFailure", error: "overloaded" }), undefined);
    assert.equal(grokNote({ hook_event_name: "Stop", error: "rate_limit" }), undefined);
    assert.equal(grokNote({ hookEventName: "stop_failure", error: "network" }), undefined);
    assert.equal(grokNote(null), undefined);
  });
});

describe("readTranscriptTail", () => {
  it("reads at most the last maxBytes as utf8", async () => {
    const file = join(root, "transcript.jsonl");
    await writeFile(file, "abcdefghij");
    assert.equal(readTranscriptTail(file, 4), "ghij");
    assert.equal(readTranscriptTail(file), "abcdefghij");
  });

  it("returns undefined on a missing or unreadable file", async () => {
    assert.equal(readTranscriptTail(join(root, "missing.jsonl")), undefined);
    assert.equal(readTranscriptTail(root), undefined);
  });
});

describe("cursorNote", () => {
  it("returns the note for a stop error with a limit message", () => {
    assert.equal(cursorNote({ hook_event_name: "stop", status: "error", error_message: "429 Too Many Requests" }), NOTE_LINES.cursor);
    assert.equal(cursorNote({ hook_event_name: "stop", status: "error", error: "rate_limit_error" }), NOTE_LINES.cursor);
  });

  it("reads the transcript when the stop error message has no limit text", async () => {
    const file = join(root, "transcript.jsonl");
    await writeFile(file, JSON.stringify({ role: "assistant", content: "You have reached your usage limit." }) + "\n");
    assert.equal(cursorNote({ hook_event_name: "stop", status: "error", error_message: "provider error", transcript_path: file }), NOTE_LINES.cursor);
  });

  it("returns undefined when the transcript has no limit text or is missing", async () => {
    const file = join(root, "transcript.jsonl");
    await writeFile(file, JSON.stringify({ role: "assistant", content: "all good" }) + "\n");
    assert.equal(cursorNote({ hook_event_name: "stop", status: "error", error_message: "provider error", transcript_path: file }), undefined);
    assert.equal(cursorNote({ hook_event_name: "stop", status: "error", error_message: "provider error", transcript_path: join(root, "missing.jsonl") }), undefined);
  });

  it("uses the injected transcript reader", () => {
    const seen: string[] = [];
    const note = cursorNote(
      { hook_event_name: "stop", status: "error", transcript_path: "/some/path" },
      (path) => {
        seen.push(path);
        return "insufficient_quota";
      },
    );
    assert.equal(note, NOTE_LINES.cursor);
    assert.deepEqual(seen, ["/some/path"]);
  });

  it("returns the note for a sessionEnd error with a limit message", () => {
    assert.equal(cursorNote({ hook_event_name: "sessionEnd", reason: "error", error_message: "429 Too Many Requests" }), NOTE_LINES.cursor);
    assert.equal(cursorNote({ hook_event_name: "sessionEnd", reason: "error", error: "insufficient_quota" }), NOTE_LINES.cursor);
    assert.equal(cursorNote({ hook_event_name: "sessionEnd", reason: "completed", error_message: "429" }), undefined);
  });

  it("returns undefined for other payloads", () => {
    assert.equal(cursorNote({ hook_event_name: "stop", status: "ok", error_message: "429" }), undefined);
    assert.equal(cursorNote({ hook_event_name: "stop", status: "error", error_message: "invalid_request_error" }), undefined);
    assert.equal(cursorNote({ hook_event_name: "beforeSubmitPrompt" }), undefined);
    assert.equal(cursorNote("nope"), undefined);
  });
});

describe("clineNote", () => {
  it("returns the note for an agent_error with a limit message", () => {
    assert.equal(clineNote({ hookName: "agent_error", error: { message: "429 Too Many Requests" } }), NOTE_LINES.cline);
    assert.equal(clineNote({ hookName: "agent_error", error: { message: "You've hit your usage limit." } }), NOTE_LINES.cline);
  });

  it("returns undefined for other payloads", () => {
    assert.equal(clineNote({ hookName: "agent_error", error: { message: "invalid_request_error" } }), undefined);
    assert.equal(clineNote({ hookName: "agent_error", error: "429" }), undefined);
    assert.equal(clineNote({ hookName: "task_complete", error: { message: "429" } }), undefined);
    assert.equal(clineNote(undefined), undefined);
  });
});

describe("showNote", () => {
  it("writes the terminal notification and window title to a tty file", async () => {
    const tty = join(root, "tty");
    let ran = false;
    assert.equal(
      showNote(NOTE_LINES.codex, {
        tty,
        env: {},
        run: () => {
          ran = true;
          return { status: 0 };
        },
      }),
      true,
    );
    assert.equal(ran, false);
    const written = await readFile(tty, "utf8");
    assert.equal(written, terminalSequence(NOTE_LINES.codex, {}));
    assert.match(written, /Codex hit its limit\. Continue in dl: dl codex/);
    assert.match(written, /\x1b\]2;/);
    assert.match(written, /\x1b\]9;/);
  });

  it("falls back to osascript on macOS", () => {
    const calls: { command: string; args: string[] }[] = [];
    const ok = showNote(NOTE_LINES.codex, {
      tty: join(root, "missing-dir", "tty"),
      platform: "darwin",
      run: (command, args) => {
        calls.push({ command, args });
        return { status: 0 };
      },
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "osascript");
    assert.equal(calls[0]!.args[0], "-e");
    assert.match(calls[0]!.args[1]!, /display notification/);
    assert.match(calls[0]!.args[1]!, /Codex hit its limit/);
    assert.match(calls[0]!.args[1]!, /with title "dl"/);
  });

  it("falls back to notify-send on Linux", () => {
    const calls: { command: string; args: string[] }[] = [];
    const ok = showNote(NOTE_LINES.grok, {
      tty: join(root, "missing-dir", "tty"),
      platform: "linux",
      run: (command, args) => {
        calls.push({ command, args });
        return { status: 0 };
      },
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "notify-send");
    assert.deepEqual(calls[0]!.args, ["dl", NOTE_LINES.grok]);
  });

  it("returns false when the desktop notification fails or the platform is unknown", () => {
    const tty = join(root, "missing-dir", "tty");
    assert.equal(showNote(NOTE_LINES.codex, { tty, platform: "linux", run: () => ({ status: 1 }) }), false);
    assert.equal(showNote(NOTE_LINES.codex, { tty, platform: "linux", run: () => ({ status: null }) }), false);
    assert.equal(showNote(NOTE_LINES.codex, { tty, platform: "linux", run: () => undefined }), false);
    assert.equal(showNote(NOTE_LINES.codex, { tty, platform: "linux", run: () => { throw new Error("boom"); } }), false);
    let ran = false;
    assert.equal(
      showNote(NOTE_LINES.codex, {
        tty,
        platform: "win32",
        run: () => {
          ran = true;
          return { status: 0 };
        },
      }),
      false,
    );
    assert.equal(ran, false);
  });
});

describe("notifyAgentNote", () => {
  it("calls show with the note line for a limit payload", async () => {
    const cases: [Parameters<typeof notifyAgentNote>[0], unknown, string][] = [
      ["codex", { hook_event_name: "PostModelRequest", status: "failed", error: "You've hit your usage limit." }, NOTE_LINES.codex],
      ["grok", { hook_event_name: "StopFailure", error: "rate_limit" }, NOTE_LINES.grok],
      ["cursor", { hook_event_name: "stop", status: "error", error_message: "429 Too Many Requests" }, NOTE_LINES.cursor],
      ["cline", { hookName: "agent_error", error: { message: "429 Too Many Requests" } }, NOTE_LINES.cline],
    ];
    for (const [agent, payload, expected] of cases) {
      const lines: string[] = [];
      const code = await notifyAgentNote(agent, stdinFor(payload), {
        show: (line) => {
          lines.push(line);
          return true;
        },
      });
      assert.equal(code, 0, agent);
      assert.deepEqual(lines, [expected], agent);
    }
  });

  it("does not call show for another payload or invalid JSON, and always returns 0", async () => {
    for (const payload of [
      { hook_event_name: "PostModelRequest", status: "completed", error: "429" },
      { hook_event_name: "StopFailure", error: "overloaded" },
      "not json",
      "",
    ]) {
      const lines: string[] = [];
      const code = await notifyAgentNote("codex", stdinFor(payload), {
        show: (line) => {
          lines.push(line);
          return true;
        },
      });
      assert.equal(code, 0);
      assert.deepEqual(lines, []);
    }
  });

  it("never throws when show throws", async () => {
    const code = await notifyAgentNote(
      "codex",
      stdinFor({ hook_event_name: "PostModelRequest", status: "failed", error: "429 Too Many Requests" }),
      { show: () => { throw new Error("boom"); } },
    );
    assert.equal(code, 0);
  });

  it("reads the Cursor transcript through readTranscriptTail", async () => {
    const file = join(root, "transcript.jsonl");
    await writeFile(file, "You have reached your usage limit.\n");
    const lines: string[] = [];
    const code = await notifyAgentNote(
      "cursor",
      stdinFor({ hook_event_name: "stop", status: "error", error_message: "provider error", transcript_path: file }),
      {
        show: (line) => {
          lines.push(line);
          return true;
        },
      },
    );
    assert.equal(code, 0);
    assert.deepEqual(lines, [NOTE_LINES.cursor]);
  });
});
