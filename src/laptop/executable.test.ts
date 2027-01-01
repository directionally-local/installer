import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { agentSpawn, DEFAULT_PATHEXT, executableNames, onPath } from "./executable.js";

describe("executableNames", () => {
  it("POSIX: the name itself", () => {
    assert.deepEqual(executableNames("claude", "linux"), ["claude"]);
  });

  it("win32: each PATHEXT extension, then the bare name", () => {
    assert.deepEqual(executableNames("claude", "win32", DEFAULT_PATHEXT), ["claude.COM", "claude.EXE", "claude.BAT", "claude.CMD", "claude"]);
  });

  it("win32: keeps the extension's case and drops duplicates", () => {
    assert.deepEqual(executableNames("claude", "win32", ".Exe;.cmd"), ["claude.Exe", "claude.cmd", "claude"]);
  });

  it("win32: a name that already ends with an extension is used as-is", () => {
    assert.deepEqual(executableNames("claude.CMD", "win32", DEFAULT_PATHEXT), ["claude.CMD"]);
  });
});

describe("onPath", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "dl-executable-test-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("win32 finds a .cmd shim on PATH", async () => {
    await writeFile(join(dir, "claude.cmd"), "", { mode: 0o755 });
    const found = await onPath(["claude"], { PATH: dir, PATHEXT: ".cmd" }, "win32");
    assert.ok(found, "found the shim");
    assert.ok(found!.endsWith("claude.cmd"), found);
  });
});

describe("agentSpawn", () => {
  it("POSIX: the command and arguments unchanged", () => {
    assert.deepEqual(agentSpawn("claude", ["--flag"], "linux"), { command: "claude", args: ["--flag"] });
  });

  it("win32 .cmd: through cmd.exe with verbatim arguments", () => {
    const plan = agentSpawn("C:\\x\\claude.cmd", ["--flag", "a b"], "win32", {});
    assert.ok(plan.command.endsWith("cmd.exe"), plan.command);
    assert.deepEqual(plan.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.match(plan.args[3]!, /C:\\x\\claude\.cmd/);
    assert.match(plan.args[3]!, /a b/);
    assert.equal(plan.windowsVerbatimArguments, true);
  });

  it("wraps the whole cmd line so a spaced path survives cmd /s", () => {
    const spawn = agentSpawn("C:\\Program Files\\npm\\claude.cmd", ["a b"], "win32");
    assert.equal(spawn.args[3], '""C:\\Program Files\\npm\\claude.cmd" "a b""');
    // cmd /s strips that outer quote pair, leaving the inner quoting intact.
    assert.equal(spawn.args[3]!.slice(1, -1), '"C:\\Program Files\\npm\\claude.cmd" "a b"');
  });

  it("win32 .cmd: ComSpec when the environment sets it", () => {
    const plan = agentSpawn("C:\\x\\claude.cmd", [], "win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" });
    assert.equal(plan.command, "C:\\Windows\\System32\\cmd.exe");
  });

  it("win32 .exe: the command and arguments unchanged", () => {
    assert.deepEqual(agentSpawn("C:\\x\\claude.exe", ["--flag"], "win32"), { command: "C:\\x\\claude.exe", args: ["--flag"] });
  });

  // ENG-318: cmd.exe expands %VAR% inside quotes, so an argument with % is refused, never altered.
  it("win32 .cmd: an argument with % (e.g. 100% or %PATH%) is refused instead of expanded by cmd", () => {
    const plan = agentSpawn("C:\\x\\claude.cmd", ["--flag", "fix the 100% bug"], "win32", {});
    assert.match(plan.refused ?? "", /%VAR%/, plan.refused);
    assert.match(plan.refused!, /fix the 100% bug/);
    assert.equal(plan.windowsVerbatimArguments, true);
  });

  it("win32 .cmd: a %PATH%-looking argument is refused too", () => {
    const plan = agentSpawn("C:\\x\\claude.cmd", ["echo %PATH%"], "win32", {});
    assert.match(plan.refused ?? "", /%VAR%/);
  });

  it("win32 .cmd: only a % triggers the refusal; ordinary arguments go through", () => {
    const plan = agentSpawn("C:\\x\\claude.cmd", ["--flag", "fix the \"100\" bug", "a & b"], "win32", {});
    assert.equal(plan.refused, undefined);
  });

  it("win32 .exe and POSIX: a % argument is passed through unchanged", () => {
    assert.deepEqual(agentSpawn("C:\\x\\claude.exe", ["100%"], "win32"), { command: "C:\\x\\claude.exe", args: ["100%"] });
    assert.deepEqual(agentSpawn("claude", ["100%"], "linux"), { command: "claude", args: ["100%"] });
  });

  it("win32 .cmd: embedded quotes and trailing backslashes are escaped for the C runtime", () => {
    const plan = agentSpawn("C:\\x\\claude.cmd", ['say "hi"', "end\\a", 'a "b"', 'x\\"y'], "win32", {});
    // Backslashes before a quote double and the quote is escaped; backslashes elsewhere stay literal.
    // (A trailing bare backslash is not quoted at all: it passes through as-is, as the C runtime reads it literally.)
    assert.equal(plan.args[3], '"C:\\x\\claude.cmd "say \\"hi\\"" end\\a "a \\"b\\"" "x\\\\\\"y""');
  });
});
