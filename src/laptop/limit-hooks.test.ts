import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../cli.js";
import assert from "node:assert/strict";
import {
  CLINE_HOOK_COMMAND,
  CLINE_HOOK_FILE,
  CLINE_MARKER,
  CODEX_HOOK_COMMAND,
  CODEX_HOOK_EVENT,
  CURSOR_HOOK_COMMAND,
  GROK_HOOK_COMMAND,
  GROK_HOOK_FILE,
  clineHookCommand,
  clineHookIsOurs,
  clineHookPath,
  clineHookScript,
  codexHookCommand,
  codexHookEntry,
  codexHookSetup,
  codexHooksPath,
  cursorHookCommand,
  cursorHookEntry,
  cursorHookSetup,
  cursorHooksPath,
  grokHookCommand,
  grokHookIsOurs,
  grokHookJson,
  grokHookPath,
  installClineHook,
  installCodexHook,
  installCursorHook,
  installGrokHook,
  removeClineHook,
  removeClineHookQuietly,
  removeCodexHook,
  removeCodexHookQuietly,
  removeCursorHook,
  removeCursorHookQuietly,
  removeGrokHook,
  removeGrokHookQuietly,
  withCodexHook,
  withCursorHook,
  withoutCodexHook,
  withoutCursorHook,
} from "./limit-hooks.js";

let root: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dl-limit-hooks-"));
  file = join(root, "hooks.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const NOW = () => new Date("2026-11-03T10:15:00.000Z");
const BACKUP_SUFFIX = ".dl-backup-2026-11-03T10-15-00-000Z";

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => { out += t; }, err: (t: string) => { err += t; } }, out: () => out, err: () => err };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function stdinFor(payload: unknown): Readable {
  return Readable.from([JSON.stringify(payload)]);
}

describe("limit hook paths", () => {
  it("uses CODEX_HOME, else ~/.codex", () => {
    assert.equal(codexHooksPath({}, "/home/u"), "/home/u/.codex/hooks.json");
    assert.equal(codexHooksPath({ CODEX_HOME: "/x" }, "/home/u"), "/x/hooks.json");
    assert.equal(codexHooksPath({ CODEX_HOME: "  /x  " }, "/home/u"), "/x/hooks.json");
  });

  it("uses HOME, else the given home, for Grok, Cursor and Cline", () => {
    assert.equal(grokHookPath({}, "/home/u"), "/home/u/.grok/hooks/" + GROK_HOOK_FILE);
    assert.equal(grokHookPath({ HOME: "/x" }, "/home/u"), "/x/.grok/hooks/" + GROK_HOOK_FILE);
    assert.equal(cursorHooksPath({}, "/home/u"), "/home/u/.cursor/hooks.json");
    assert.equal(cursorHooksPath({ HOME: "/x" }, "/home/u"), "/x/.cursor/hooks.json");
    assert.equal(clineHookPath({}, "/home/u"), "/home/u/.cline/hooks/" + CLINE_HOOK_FILE);
    assert.equal(clineHookPath({ HOME: "/x" }, "/home/u"), "/x/.cline/hooks/" + CLINE_HOOK_FILE);
    assert.equal(GROK_HOOK_FILE, "dl-limit-note.json");
    assert.equal(CLINE_HOOK_FILE, "TaskError.sh");
  });

  it("has the expected hook commands and marker", () => {
    assert.equal(CODEX_HOOK_EVENT, "PostModelRequest");
    assert.equal(CODEX_HOOK_COMMAND, "dl codex hook notify");
    assert.equal(GROK_HOOK_COMMAND, "dl grok hook notify");
    assert.equal(CURSOR_HOOK_COMMAND, "dl cursor hook notify");
    assert.equal(CLINE_HOOK_COMMAND, "dl cline hook notify");
    assert.equal(CLINE_MARKER, "# Written by dl (dl cline hook install). Remove with: dl cline hook remove");
  });
});

describe("Codex hook", () => {
  it("merges into an existing hooks.json, preserves other keys/events, and backs it up", async () => {
    await mkdir(join(root, ".codex"), { recursive: true });
    const existing = {
      model: "gpt-5",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "say stop" }] }],
        PostModelRequest: [{ hooks: [{ type: "command", command: "say request" }] }],
      },
    };
    await writeFile(file, JSON.stringify(existing, null, 2));
    const cap = capture();
    assert.equal(await installCodexHook({ io: cap.io, file, confirm: async () => true, now: NOW }), 0);
    assert.match(cap.out(), /Added to/);
    const next = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(next, {
      model: "gpt-5",
      hooks: {
        Stop: existing.hooks.Stop,
        PostModelRequest: [...existing.hooks.PostModelRequest, codexHookEntry()],
      },
    });
    const backup = file + BACKUP_SUFFIX;
    assert.deepEqual(JSON.parse(await readFile(backup, "utf8")), existing);
    assert.match(cap.out(), /Backup:/);
    assert.equal(codexHookSetup(file), true);

    const again = capture();
    assert.equal(await installCodexHook({ io: again.io, file, confirm: async () => true, now: NOW }), 0);
    assert.match(again.out(), /already/);
    assert.equal((await readdir(root)).filter((name) => name.includes(".dl-backup-")).length, 1);
  });

  it("installs into a missing file without a backup", async () => {
    await mkdir(join(root, ".codex"), { recursive: true });
    const cap = capture();
    assert.equal(await installCodexHook({ io: cap.io, file, confirm: async () => true, now: NOW }), 0);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { hooks: { PostModelRequest: [codexHookEntry()] } });
    assert.equal(await exists(file + BACKUP_SUFFIX), false);
    assert.doesNotMatch(cap.out(), /after backing it up/);
    assert.match(cap.out(), /\/hooks/);
  });

  it("removes only dl's entry, keeps the rest, and backs up", async () => {
    await mkdir(join(root, ".codex"), { recursive: true });
    const existing = {
      model: "gpt-5",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "say stop" }] }],
        PostModelRequest: [
          { hooks: [{ type: "command", command: "say request" }] },
          { hooks: [{ type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 }] },
        ],
      },
    };
    await writeFile(file, JSON.stringify(existing, null, 2));
    const cap = capture();
    assert.equal(await removeCodexHook({ io: cap.io, file, now: NOW }), 0);
    assert.match(cap.out(), /Removed dl's Codex hook/);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      model: "gpt-5",
      hooks: { Stop: existing.hooks.Stop, PostModelRequest: [{ hooks: [{ type: "command", command: "say request" }] }] },
    });
    assert.deepEqual(JSON.parse(await readFile(file + BACKUP_SUFFIX, "utf8")), existing);
    assert.match(cap.out(), /Backup:/);

    const again = capture();
    assert.equal(await removeCodexHook({ io: again.io, file, now: NOW }), 0);
    assert.match(again.out(), /nothing to remove/);
  });

  it("removes an entry sharing a group with someone else's, and drops empty groups and keys", () => {
    const shared = { hooks: { PostModelRequest: [{ hooks: [{ type: "command", command: CODEX_HOOK_COMMAND }, { type: "command", command: "notify-send limit" }] }] } };
    assert.deepEqual(withoutCodexHook(shared).settings, { hooks: { PostModelRequest: [{ hooks: [{ type: "command", command: "notify-send limit" }] }] } });
    assert.deepEqual(withoutCodexHook(withCodexHook({}).settings), { settings: {}, removed: 1 });
    assert.deepEqual(withoutCodexHook({ hooks: { Stop: [{ hooks: [] }] } }), { settings: { hooks: { Stop: [{ hooks: [] }] } }, removed: 0 });
  });

  it("refuses invalid JSON and the wrong shape", async () => {
    await mkdir(join(root, ".codex"), { recursive: true });
    await writeFile(file, "{not json");
    const inst = capture();
    assert.equal(await installCodexHook({ io: inst.io, file, confirm: async () => true }), 1);
    assert.match(inst.err(), /Nothing was changed/);
    const rem = capture();
    assert.equal(await removeCodexHook({ io: rem.io, file }), 1);
    assert.match(rem.err(), /Nothing was changed/);
    assert.equal(await readFile(file, "utf8"), "{not json");

    await writeFile(file, JSON.stringify({ hooks: [] }));
    const shape = capture();
    assert.equal(await installCodexHook({ io: shape.io, file, confirm: async () => true }), 1);
    assert.match(shape.err(), /isn't the shape Codex documents/);
    assert.equal(codexHookSetup(file), false);

    await writeFile(file, JSON.stringify({ hooks: { PostModelRequest: {} } }));
    assert.equal(await installCodexHook({ io: capture().io, file, confirm: async () => true }), 1);
    assert.equal(codexHookSetup(file), false);
    assert.throws(() => withCodexHook({ hooks: null }), /isn't an object/);
    assert.throws(() => withCodexHook({ hooks: { PostModelRequest: null } }), /isn't a list/);
  });

  it("changes nothing without a yes or without a terminal to ask on", async () => {
    await mkdir(join(root, ".codex"), { recursive: true });
    const tty = capture();
    assert.equal(await installCodexHook({ io: tty.io, file }), 1);
    assert.match(tty.err(), /run this in a terminal/);
    assert.equal(await exists(file), false);

    const no = capture();
    assert.equal(await installCodexHook({ io: no.io, file, confirm: async () => false }), 0);
    assert.match(no.out(), /Not added/);
    assert.equal(await exists(file), false);

    await writeFile(file, JSON.stringify({ hooks: {} }));
    const noExisting = capture();
    assert.equal(await installCodexHook({ io: noExisting.io, file, confirm: async () => false }), 0);
    assert.equal(await readFile(file, "utf8"), JSON.stringify({ hooks: {} }));
    assert.equal(await exists(file + BACKUP_SUFFIX), false);
  });

  it("removes quietly only when dl's hook is present", async () => {
    await mkdir(join(root, ".codex"), { recursive: true });
    assert.equal(await removeCodexHookQuietly(file, NOW()), undefined);
    assert.equal(await installCodexHook({ io: capture().io, file, confirm: async () => true, now: NOW }), 0);
    const quiet = await removeCodexHookQuietly(file, NOW());
    assert.deepEqual(quiet, { backup: file + BACKUP_SUFFIX });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {});
    assert.equal(await removeCodexHookQuietly(file, NOW()), undefined);

    await writeFile(file, "{not json");
    assert.equal(await removeCodexHookQuietly(file, NOW()), undefined);
    assert.equal(await readFile(file, "utf8"), "{not json");
  });

  it("prints usage for anything else", async () => {
    const cap = capture();
    assert.equal(await codexHookCommand(["nope"], { io: cap.io, file }), 2);
    assert.match(cap.err(), /Usage: dl codex hook install/);
    assert.match(cap.err(), /dl codex hook remove/);
    const empty = capture();
    assert.equal(await codexHookCommand([], { io: empty.io, file }), 2);
    assert.match(empty.err(), /Usage: dl codex hook install/);
  });

  it("notify prints nothing and returns 0 for a limit or an unknown payload", async () => {
    for (const payload of [
      { hook_event_name: "PostModelRequest", status: "failed", error: "You've hit your usage limit." },
      { hook_event_name: "PostModelRequest", status: "completed" },
    ]) {
      const cap = capture();
      assert.equal(await codexHookCommand(["notify"], { io: cap.io, file, stdin: stdinFor(payload) }), 0);
      assert.equal(cap.out(), "");
      assert.equal(cap.err(), "");
    }
  });
});

describe("Grok hook", () => {
  it("writes the hook JSON 0600 and a second install changes nothing", async () => {
    await mkdir(join(root, ".grok"), { recursive: true });
    const cap = capture();
    const questions: string[] = [];
    assert.equal(
      await installGrokHook({ io: cap.io, file, confirm: async (q) => { questions.push(q); return true; } }),
      0,
    );
    assert.equal(questions.length, 1);
    assert.match(questions[0]!, /Add it\?/);
    assert.match(cap.out(), /Added/);
    assert.equal(await readFile(file, "utf8"), grokHookJson());
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(grokHookIsOurs(file), true);

    const again = capture();
    assert.equal(await installGrokHook({ io: again.io, file, confirm: async () => true }), 0);
    assert.match(again.out(), /already/);
  });

  it("leaves a foreign file alone on install and remove", async () => {
    await mkdir(join(root, ".grok"), { recursive: true });
    await writeFile(file, JSON.stringify({ hooks: { StopFailure: [{ hooks: [{ type: "command", command: "other" }] }] } }));
    const foreign = await readFile(file, "utf8");
    assert.equal(grokHookIsOurs(file), false);
    const inst = capture();
    assert.equal(await installGrokHook({ io: inst.io, file, confirm: async () => true }), 1);
    assert.match(inst.err(), /wasn't written by dl/);
    const rem = capture();
    assert.equal(await removeGrokHook({ io: rem.io, file }), 1);
    assert.match(rem.err(), /wasn't written by dl; it was left alone/);
    assert.equal(await readFile(file, "utf8"), foreign);

    await writeFile(file, "not json");
    assert.equal(grokHookIsOurs(file), false);
    assert.equal(await installGrokHook({ io: capture().io, file, confirm: async () => true }), 1);
    assert.equal(await removeGrokHook({ io: capture().io, file }), 1);
    assert.equal(await readFile(file, "utf8"), "not json");
  });

  it("changes nothing without a yes or without a terminal to ask on", async () => {
    const tty = capture();
    assert.equal(await installGrokHook({ io: tty.io, file }), 1);
    assert.match(tty.err(), /run this in a terminal/);
    assert.equal(await exists(file), false);

    const no = capture();
    assert.equal(await installGrokHook({ io: no.io, file, confirm: async () => false }), 0);
    assert.match(no.out(), /Not added/);
    assert.equal(await exists(file), false);
  });

  it("removes the hook and says so when there's nothing to remove", async () => {
    const missing = capture();
    assert.equal(await removeGrokHook({ io: missing.io, file }), 0);
    assert.match(missing.out(), /nothing to remove/);
    assert.equal(await installGrokHook({ io: capture().io, file, confirm: async () => true }), 0);
    const rem = capture();
    assert.equal(await removeGrokHook({ io: rem.io, file }), 0);
    assert.match(rem.out(), /Removed dl's Grok hook/);
    assert.equal(await exists(file), false);
    const again = capture();
    assert.equal(await removeGrokHook({ io: again.io, file }), 0);
    assert.match(again.out(), /nothing to remove/);
  });

  it("removes quietly only when the file is dl's", async () => {
    assert.equal(await removeGrokHookQuietly(file), false);
    assert.equal(await installGrokHook({ io: capture().io, file, confirm: async () => true }), 0);
    assert.equal(await removeGrokHookQuietly(file), true);
    assert.equal(await removeGrokHookQuietly(file), false);
    await writeFile(file, "not ours");
    assert.equal(await removeGrokHookQuietly(file), false);
    assert.equal(await readFile(file, "utf8"), "not ours");
  });

  it("prints usage for anything else", async () => {
    const cap = capture();
    assert.equal(await grokHookCommand(["nope"], { io: cap.io, file }), 2);
    assert.match(cap.err(), /Usage: dl grok hook install/);
    assert.match(cap.err(), /dl grok hook remove/);
  });

  it("notify prints nothing and returns 0 for a limit or an unknown payload", async () => {
    for (const payload of [
      { hook_event_name: "StopFailure", error: "rate_limit" },
      { hook_event_name: "StopFailure", error: "overloaded" },
    ]) {
      const cap = capture();
      assert.equal(await grokHookCommand(["notify"], { io: cap.io, file, stdin: stdinFor(payload) }), 0);
      assert.equal(cap.out(), "");
      assert.equal(cap.err(), "");
    }
  });
});

describe("Cursor hooks", () => {
  it("adds version 1 and both hooks to a missing file", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    const cap = capture();
    assert.equal(await installCursorHook({ io: cap.io, file, confirm: async () => true, now: NOW }), 0);
    assert.match(cap.out(), /Added to/);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      version: 1,
      hooks: { stop: [cursorHookEntry()], sessionEnd: [cursorHookEntry()] },
    });
    assert.equal(cursorHookSetup(file), true);
    assert.equal(await exists(file + BACKUP_SUFFIX), false);

    const again = capture();
    assert.equal(await installCursorHook({ io: again.io, file, confirm: async () => true, now: NOW }), 0);
    assert.match(again.out(), /already/);
  });

  it("merges stop/sessionEnd preserving other hooks, events and keys, and backs up", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    const existing = {
      version: 1,
      otherKey: "keep",
      hooks: {
        stop: [{ command: "say stop" }],
        sessionEnd: [{ command: "say end" }],
        PostToolUse: [{ command: "say tool" }],
      },
    };
    await writeFile(file, JSON.stringify(existing, null, 2));
    const cap = capture();
    assert.equal(await installCursorHook({ io: cap.io, file, confirm: async () => true, now: NOW }), 0);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      version: 1,
      otherKey: "keep",
      hooks: {
        stop: [{ command: "say stop" }, cursorHookEntry()],
        sessionEnd: [{ command: "say end" }, cursorHookEntry()],
        PostToolUse: [{ command: "say tool" }],
      },
    });
    assert.deepEqual(JSON.parse(await readFile(file + BACKUP_SUFFIX, "utf8")), existing);
    assert.match(cap.out(), /Backup:/);
  });

  it("rejects a version other than 1 and the wrong shape", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 2, hooks: {} }));
    const v2 = capture();
    assert.equal(await installCursorHook({ io: v2.io, file, confirm: async () => true }), 1);
    assert.match(v2.err(), /version/);
    assert.match(v2.err(), /Nothing was changed/);
    assert.equal(cursorHookSetup(file), false);

    assert.throws(() => withCursorHook({ version: 2, hooks: {} }), /version/);
    assert.throws(() => withCursorHook({ hooks: [] }), /isn't an object/);
    assert.throws(() => withCursorHook({ hooks: { stop: {} } }), /hooks\.stop/);
    assert.throws(() => withCursorHook({ hooks: { sessionEnd: {} } }), /hooks\.sessionEnd/);
    assert.throws(() => withCursorHook({ hooks: null }), /isn't an object/);
    assert.throws(() => withCursorHook({ hooks: { stop: null } }), /hooks\.stop/);

    await writeFile(file, "{not json");
    const invalid = capture();
    assert.equal(await installCursorHook({ io: invalid.io, file, confirm: async () => true }), 1);
    assert.match(invalid.err(), /Nothing was changed/);
    assert.equal(await removeCursorHook({ io: capture().io, file }), 1);
  });

  it("removes only dl's entries, keeps the rest, and backs up", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    const existing = {
      version: 1,
      otherKey: "keep",
      hooks: {
        stop: [{ command: "say stop" }, { command: CURSOR_HOOK_COMMAND, timeout: 10 }],
        sessionEnd: [{ command: CURSOR_HOOK_COMMAND, timeout: 10 }],
        PostToolUse: [{ command: "say tool" }],
      },
    };
    await writeFile(file, JSON.stringify(existing, null, 2));
    const cap = capture();
    assert.equal(await removeCursorHook({ io: cap.io, file, now: NOW }), 0);
    assert.match(cap.out(), /Removed dl's Cursor hooks/);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      version: 1,
      otherKey: "keep",
      hooks: { stop: [{ command: "say stop" }], PostToolUse: [{ command: "say tool" }] },
    });
    assert.deepEqual(JSON.parse(await readFile(file + BACKUP_SUFFIX, "utf8")), existing);

    const again = capture();
    assert.equal(await removeCursorHook({ io: again.io, file, now: NOW }), 0);
    assert.match(again.out(), /nothing to remove/);
  });

  it("drops stop/sessionEnd keys left empty while keeping version", () => {
    const installed = withCursorHook({}).settings;
    assert.deepEqual(withoutCursorHook(installed), { settings: { version: 1 }, removed: 2 });
    const shared = { hooks: { stop: [{ command: CURSOR_HOOK_COMMAND }, { command: "notify-send limit" }] } };
    assert.deepEqual(withoutCursorHook(shared).settings, { hooks: { stop: [{ command: "notify-send limit" }] } });
  });

  it("changes nothing without a yes or without a terminal to ask on", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    const tty = capture();
    assert.equal(await installCursorHook({ io: tty.io, file }), 1);
    assert.match(tty.err(), /run this in a terminal/);
    assert.equal(await exists(file), false);

    const no = capture();
    assert.equal(await installCursorHook({ io: no.io, file, confirm: async () => false }), 0);
    assert.match(no.out(), /Not added/);
    assert.equal(await exists(file), false);
  });

  it("removes quietly only when dl's hooks are present", async () => {
    await mkdir(join(root, ".cursor"), { recursive: true });
    assert.equal(await removeCursorHookQuietly(file, NOW()), undefined);
    assert.equal(await installCursorHook({ io: capture().io, file, confirm: async () => true, now: NOW }), 0);
    const quiet = await removeCursorHookQuietly(file, NOW());
    assert.deepEqual(quiet, { backup: file + BACKUP_SUFFIX });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1 });
    assert.equal(await removeCursorHookQuietly(file, NOW()), undefined);

    await writeFile(file, "{not json");
    assert.equal(await removeCursorHookQuietly(file, NOW()), undefined);
    assert.equal(await readFile(file, "utf8"), "{not json");
  });

  it("prints usage for anything else", async () => {
    const cap = capture();
    assert.equal(await cursorHookCommand(["nope"], { io: cap.io, file }), 2);
    assert.match(cap.err(), /Usage: dl cursor hook install/);
    assert.match(cap.err(), /dl cursor hook remove/);
  });

  it("notify prints {} and returns 0 for a limit or an unknown payload", async () => {
    for (const payload of [
      { hook_event_name: "stop", status: "error", error_message: "429 Too Many Requests" },
      { hook_event_name: "stop", status: "ok" },
    ]) {
      const cap = capture();
      assert.equal(await cursorHookCommand(["notify"], { io: cap.io, file, stdin: stdinFor(payload) }), 0);
      assert.equal(cap.out(), "{}\n");
      assert.equal(cap.err(), "");
    }
  });
});

describe("Cline hook", () => {
  it("writes an executable TaskError.sh with the marker and a second install changes nothing", async () => {
    const cap = capture();
    const questions: string[] = [];
    assert.equal(
      await installClineHook({ io: cap.io, file, confirm: async (q) => { questions.push(q); return true; } }),
      0,
    );
    assert.equal(questions.length, 1);
    assert.match(questions[0]!, /Add it\?/);
    assert.match(cap.out(), /Added/);
    const text = await readFile(file, "utf8");
    assert.equal(text, clineHookScript());
    assert.ok(text.startsWith("#!/bin/sh\n" + CLINE_MARKER));
    assert.match(text, /exec dl cline hook notify/);
    assert.equal((await stat(file)).mode & 0o777, 0o755);
    assert.equal(clineHookIsOurs(file), true);

    const again = capture();
    assert.equal(await installClineHook({ io: again.io, file, confirm: async () => true }), 0);
    assert.match(again.out(), /already/);
  });

  it("leaves a foreign file alone on install and remove", async () => {
    await mkdir(join(root, ".cline", "hooks"), { recursive: true });
    await writeFile(file, "#!/bin/sh\necho hi\n");
    const foreign = await readFile(file, "utf8");
    assert.equal(clineHookIsOurs(file), false);
    const inst = capture();
    assert.equal(await installClineHook({ io: inst.io, file, confirm: async () => true }), 1);
    assert.match(inst.err(), /wasn't written by dl/);
    const rem = capture();
    assert.equal(await removeClineHook({ io: rem.io, file }), 1);
    assert.match(rem.err(), /wasn't written by dl; it was left alone/);
    assert.equal(await readFile(file, "utf8"), foreign);
  });

  it("changes nothing without a yes or without a terminal to ask on", async () => {
    const tty = capture();
    assert.equal(await installClineHook({ io: tty.io, file }), 1);
    assert.match(tty.err(), /run this in a terminal/);
    assert.equal(await exists(file), false);

    const no = capture();
    assert.equal(await installClineHook({ io: no.io, file, confirm: async () => false }), 0);
    assert.match(no.out(), /Not added/);
    assert.equal(await exists(file), false);
  });

  it("removes the hook and says so when there's nothing to remove", async () => {
    const missing = capture();
    assert.equal(await removeClineHook({ io: missing.io, file }), 0);
    assert.match(missing.out(), /nothing to remove/);
    assert.equal(await installClineHook({ io: capture().io, file, confirm: async () => true }), 0);
    const rem = capture();
    assert.equal(await removeClineHook({ io: rem.io, file }), 0);
    assert.match(rem.out(), /Removed dl's Cline hook/);
    assert.equal(await exists(file), false);
  });

  it("removes quietly only when the file is dl's", async () => {
    assert.equal(await removeClineHookQuietly(file), false);
    assert.equal(await installClineHook({ io: capture().io, file, confirm: async () => true }), 0);
    assert.equal(await removeClineHookQuietly(file), true);
    assert.equal(await removeClineHookQuietly(file), false);
    await mkdir(join(root, ".cline", "hooks"), { recursive: true });
    await writeFile(file, "#!/bin/sh\necho hi\n");
    assert.equal(await removeClineHookQuietly(file), false);
    assert.equal(await readFile(file, "utf8"), "#!/bin/sh\necho hi\n");
  });

  it("prints usage for anything else", async () => {
    const cap = capture();
    assert.equal(await clineHookCommand(["nope"], { io: cap.io, file }), 2);
    assert.match(cap.err(), /Usage: dl cline hook install/);
    assert.match(cap.err(), /dl cline hook remove/);
  });

  it("notify prints {} and returns 0 for a limit or an unknown payload", async () => {
    for (const payload of [
      { hookName: "agent_error", error: { message: "429 Too Many Requests" } },
      { hookName: "task_complete" },
    ]) {
      const cap = capture();
      assert.equal(await clineHookCommand(["notify"], { io: cap.io, file, stdin: stdinFor(payload) }), 0);
      assert.equal(cap.out(), "{}\n");
      assert.equal(cap.err(), "");
    }
  });
});

describe("dl <agent> hook: cli", () => {
  for (const agent of ["codex", "grok", "cursor", "cline"]) {
    it(`dl ${agent} hook reaches the hook command, not the agent binary`, async () => {
      const cap = capture();
      const code = await main([agent, "hook", "nope"], cap.io, { terminal: false, recordAgentUse: async () => undefined });
      assert.equal(code, 2);
      assert.match(cap.err(), new RegExp(`Usage: dl ${agent} hook install`));
    });
  }
});
