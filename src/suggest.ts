/** The commands a mistyped one is compared with: the ones people type (`dl --help` has them all). */
export const COMMANDS = [
  "acp", "agent", "agents", "api-key", "autopilot", "cancel", "claude", "claude-code", "cline", "codex", "conductor", "connect", "cursor",
  "doctor", "evals", "grok", "help", "invite", "keys", "laptops", "local", "login", "logout", "logs", "model", "models",
  "new", "opencode", "pair", "pi", "preview", "previews", "provider", "proxy", "pull", "run", "runs", "servers", "setup",
  "status", "t3", "ui", "uninstall", "up", "update", "usage", "use", "watch", "zed",
] as const;

/** Edits between two words: insert, delete, replace, or swap two neighbours. */
function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/**
 * The closest command to a mistyped one: one edit away, or two for words of six letters or more.
 * Only commands with the same first letter count, so `install` never suggests `uninstall`.
 */
export function suggestCommand(typed: string): string | undefined {
  const word = typed.toLowerCase();
  if (word.length < 3 || word.length > 20) return undefined;
  const [closest] = COMMANDS.filter((command) => command[0] === word[0]).map((command) => ({ command, edits: distance(word, command) })).sort((a, b) => a.edits - b.edits);
  if (!closest || closest.edits > (word.length >= 6 ? 2 : 1)) return undefined;
  // `dl cline` alone is no command; its hook is.
  return closest.command === "cline" ? "cline hook" : closest.command;
}

/** What an unknown command prints: the likely one, and where the rest are. */
export function unknownCommandText(typed: string): string {
  const near = suggestCommand(typed);
  return `Unknown command "${typed}".${near ? ` Did you mean dl ${near}?` : ""}\nRun dl --help for all commands.\n`;
}
