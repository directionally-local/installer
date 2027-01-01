import assert from "node:assert/strict";
import { test } from "node:test";
import type { DetectedAgent } from "./agent-catalog.js";
import { plainStartLines, startLines, startLinesText } from "./start-lines.js";

const agent = (id: string, name: string, extra: Partial<DetectedAgent> = {}): DetectedAgent => ({ id, name, how: [id], ...extra });
const claude = agent("claude-code", "Claude Code", { dl: "claude" });
const codex = agent("codex", "Codex CLI", { dl: "codex" });
const cursor = agent("cursor", "Grok Build (formerly Cursor)");
const cline = agent("cline", "Cline");
const windsurf = agent("windsurf", "Windsurf", { noCustomModels: true });

test("one dl line per agent dl starts, in catalog order, then Autopilot", () => {
  assert.deepEqual(startLines([codex, claude], { used: {} }), [
    { command: "claude", label: "use your tokens in Claude Code" },
    { command: "codex", label: "use your tokens in Codex CLI" },
    { command: "autopilot", label: "use your tokens in Autopilot, our own coding agent" },
  ]);
});

test("the last used agent comes first", () => {
  const lines = startLines([claude, codex], { lastUsed: "codex", used: { codex: "2026-11-29T00:00:00Z" } });
  assert.deepEqual(lines.map((line) => line.command), ["codex", "claude", "autopilot"]);
});

test("apps dl can't start get one plain dl line; vendor-only agents get none", () => {
  const lines = startLines([cursor, claude, windsurf, cline], { used: {} });
  assert.deepEqual(lines.at(-1), { command: "", label: "set up Grok Build (formerly Cursor) and Cline" });
  assert.ok(!lines.some((line) => line.label.includes("Windsurf")));
});

test("nothing found: Autopilot only", () => {
  assert.deepEqual(startLines([], { used: {} }).map((line) => line.command), ["autopilot"]);
});

test("plain lines for the install script, and aligned text for dl agents", () => {
  const lines = startLines([claude, cursor], { used: {} });
  assert.equal(plainStartLines(lines), "dl claude\tuse your tokens in Claude Code\ndl autopilot\tuse your tokens in Autopilot, our own coding agent\ndl\tset up Grok Build (formerly Cursor)\n");
  assert.equal(startLinesText(lines), [
    "  To start, type:",
    "    dl claude      use your tokens in Claude Code",
    "    dl autopilot   use your tokens in Autopilot, our own coding agent",
    "    dl             set up Grok Build (formerly Cursor)",
    "",
  ].join("\n"));
});
