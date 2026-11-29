import { AUTOPILOT_ID, type DetectedAgent } from "./agent-catalog.js";
import { orderAgents, type AgentHistory } from "./router.js";

/**
 * How to start each coding agent found here on dl, one `dl <command>` per line: what the
 * install script ends with (instead of starting dl itself), so the first thing someone types is
 * the command they'll use every time, and what `dl agents` prints.
 *
 * The CLIs dl starts itself (`dl claude`, `dl codex`…) come first, the last used on top, then
 * Autopilot, dl's own agent. Apps dl can't start (Cursor, Cline…) are set up from plain `dl`,
 * which gets one line naming them. Agents that only use their own vendor's models get none.
 */
export interface StartLine {
  /** What to type, without "dl " in front: "claude", "autopilot", "" for plain dl. */
  command: string;
  /** What it does: "use your tokens in Claude Code". */
  label: string;
}

export function startLines(found: readonly DetectedAgent[], history: AgentHistory): StartLine[] {
  const ordered = orderAgents(found.filter((agent) => agent.id !== AUTOPILOT_ID), history);
  const lines: StartLine[] = [];
  const seen = new Set<string>();
  for (const agent of ordered) {
    if (!agent.dl || seen.has(agent.dl)) continue;
    seen.add(agent.dl);
    lines.push({ command: agent.dl, label: `use your tokens in ${agent.name}` });
  }
  lines.push({ command: "autopilot", label: "use your tokens in Autopilot, our own coding agent" });
  const apps = ordered.filter((agent) => !agent.dl && !agent.noCustomModels).map((agent) => agent.name);
  if (apps.length) lines.push({ command: "", label: `set up ${listNames(apps)}` });
  return lines;
}

/** "Cursor", "Cursor and Cline", "Cursor, Cline and Zed", "Cursor, Cline, Zed and 2 more". */
function listNames(names: readonly string[]): string {
  const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : [...names];
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

/** `dl agents --plain`: "dl claude<TAB>use your tokens in Claude Code", one per line, for the install script. */
export function plainStartLines(lines: readonly StartLine[]): string {
  return lines.map((line) => `${line.command ? `dl ${line.command}` : "dl"}\t${line.label}\n`).join("");
}

/** `dl agents`: the same lines, aligned, under one heading. */
export function startLinesText(lines: readonly StartLine[], bold: (text: string) => string = (text) => text): string {
  const typed = lines.map((line) => (line.command ? `dl ${line.command}` : "dl"));
  const width = Math.max(...typed.map((text) => text.length)) + 3;
  return `  To start, type:\n${lines.map((line, index) => `    ${bold(typed[index]!.padEnd(width))}${line.label}\n`).join("")}`;
}
