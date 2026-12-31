/**
 * Note-only limit hooks for agents that fire a hook on a usage or rate limit but can't switch
 * model and discard or ignore hook output: Codex CLI, Grok Build, Cursor and Cline (ENG-749).
 *
 * Each install asks before writing, backs up a settings file it merges into, and remove takes
 * out only dl's own entry. The hook command reads the agent's payload on stdin and shows the
 * "continue in dl" note (limit-note.ts).
 */
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LaptopIO } from "./commands.js";
import { palette } from "../ui.js";
import { NOTE_LINES, notifyAgentNote } from "./limit-note.js";

/** Codex CLI's hook event that fires after a model request. */
export const CODEX_HOOK_EVENT = "PostModelRequest";
/** What Codex runs; how dl recognises its own entry. */
export const CODEX_HOOK_COMMAND = "dl codex hook notify";
/** What Grok Build runs; how dl recognises its own hook. */
export const GROK_HOOK_COMMAND = "dl grok hook notify";
/** Grok Build's hook file name in ~/.grok/hooks. */
export const GROK_HOOK_FILE = "dl-limit-note.json";
/** What Cursor runs; how dl recognises its own entries. */
export const CURSOR_HOOK_COMMAND = "dl cursor hook notify";
/** What Cline runs; how dl recognises its own hook. */
export const CLINE_HOOK_COMMAND = "dl cline hook notify";
/** Cline's hook file name in ~/.cline/hooks. */
export const CLINE_HOOK_FILE = "TaskError.sh";
/** First lines of the hook script dl writes; remove only takes out a file that starts with it. */
export const CLINE_MARKER = "# Written by dl (dl cline hook install). Remove with: dl cline hook remove";

type Env = Record<string, string | undefined>;

/** Codex CLI's user hooks file: $CODEX_HOME/hooks.json, else ~/.codex/hooks.json. */
export function codexHooksPath(env: Env = process.env, home: string = homedir()): string {
  return join(env.CODEX_HOME?.trim() || join(home, ".codex"), "hooks.json");
}

/** Grok Build's hook file: $HOME/.grok/hooks/dl-limit-note.json. */
export function grokHookPath(env: Env = process.env, home: string = homedir()): string {
  return join(env.HOME?.trim() || home, ".grok", "hooks", GROK_HOOK_FILE);
}

/** Cursor's user hooks file: $HOME/.cursor/hooks.json. */
export function cursorHooksPath(env: Env = process.env, home: string = homedir()): string {
  return join(env.HOME?.trim() || home, ".cursor", "hooks.json");
}

/** Cline's hook script: $HOME/.cline/hooks/TaskError.sh. */
export function clineHookPath(env: Env = process.env, home: string = homedir()): string {
  return join(env.HOME?.trim() || home, ".cline", "hooks", CLINE_HOOK_FILE);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOurs(hook: unknown, command: string): boolean {
  return isObject(hook) && typeof hook.command === "string" && hook.command.trim().startsWith(command);
}

/** Thrown when a settings file isn't the shape the agent documents; nothing is changed. */
export class UnexpectedSettings extends Error {}

export interface LimitHookDeps {
  io: LaptopIO;
  /** The settings or hook file; the agent's default path unless replaced. */
  file?: string;
  /** Asks a yes/no question; resolves true for yes. Absent: there's no terminal to ask on. */
  confirm?: (question: string) => Promise<boolean>;
  /** For the backup's name. */
  now?: () => Date;
  /** The hook payload for notify. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

function display(file: string, home: string = homedir()): string {
  return home && file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

function indent(text: string): string {
  return text.split("\n").map((line) => `    ${line}`).join("\n");
}

async function readJsonObject(file: string): Promise<{ value: Record<string, unknown>; exists: boolean }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { value: {}, exists: false };
    throw error;
  }
  if (!text.trim()) return { value: {}, exists: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UnexpectedSettings("it isn't valid JSON");
  }
  if (!isObject(parsed)) throw new UnexpectedSettings("it isn't a JSON object");
  return { value: parsed, exists: true };
}

async function backupJson(file: string, now: Date): Promise<string> {
  const backup = `${file}.dl-backup-${now.toISOString().replace(/[:.]/g, "-")}`;
  await copyFile(file, backup);
  return backup;
}

async function writeJsonAtomic(file: string, settings: Record<string, unknown>): Promise<void> {
  const mode = await stat(file).then((info) => info.mode & 0o777).catch(() => 0o600);
  const temporary = `${file}.dl-${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode });
  await rename(temporary, file);
}

/* ---------------------------------------------------------------------------------------------
 * Codex CLI: hooks.PostModelRequest in hooks.json
 * ------------------------------------------------------------------------------------------- */

/** The entry dl adds under hooks.PostModelRequest. */
export function codexHookEntry(): { hooks: { type: "command"; command: string; timeout: number }[] } {
  return { hooks: [{ type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 }] };
}

/** Settings with dl's Codex hook merged in; other events, groups and keys are kept. */
export function withCodexHook(settings: Record<string, unknown>): { settings: Record<string, unknown>; added: boolean } {
  const hooks = settings.hooks === undefined ? {} : settings.hooks;
  if (!isObject(hooks)) throw new UnexpectedSettings("its \"hooks\" isn't an object");
  const groups = hooks[CODEX_HOOK_EVENT] === undefined ? [] : hooks[CODEX_HOOK_EVENT];
  if (!Array.isArray(groups)) throw new UnexpectedSettings(`its "hooks.${CODEX_HOOK_EVENT}" isn't a list`);
  if (groups.some((group) => isObject(group) && Array.isArray(group.hooks) && group.hooks.some((hook) => isOurs(hook, CODEX_HOOK_COMMAND)))) {
    return { settings, added: false };
  }
  return { settings: { ...settings, hooks: { ...hooks, [CODEX_HOOK_EVENT]: [...groups, codexHookEntry()] } }, added: true };
}

/** Settings without dl's Codex hook: only dl's entries and the groups/keys they leave empty. */
export function withoutCodexHook(settings: Record<string, unknown>): { settings: Record<string, unknown>; removed: number } {
  const hooks = settings.hooks;
  if (!isObject(hooks) || !Array.isArray(hooks[CODEX_HOOK_EVENT])) return { settings, removed: 0 };
  let removed = 0;
  const groups = (hooks[CODEX_HOOK_EVENT] as unknown[]).flatMap((group) => {
    if (!isObject(group) || !Array.isArray(group.hooks)) return [group];
    const kept = group.hooks.filter((hook) => !isOurs(hook, CODEX_HOOK_COMMAND));
    removed += group.hooks.length - kept.length;
    if (kept.length === group.hooks.length) return [group];
    return kept.length ? [{ ...group, hooks: kept }] : [];
  });
  if (removed === 0) return { settings, removed };
  const { [CODEX_HOOK_EVENT]: _dropped, ...otherEvents } = hooks;
  const nextHooks = groups.length ? { ...otherEvents, [CODEX_HOOK_EVENT]: groups } : otherEvents;
  const { hooks: _hooks, ...rest } = settings;
  return { settings: Object.keys(nextHooks).length ? { ...rest, hooks: nextHooks } : rest, removed };
}

/** True when Codex's hooks file parses and already has dl's hook. */
export function codexHookSetup(file: string = codexHooksPath()): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isObject(parsed)) return false;
    return withCodexHook(parsed).added === false;
  } catch {
    return false;
  }
}

/** `dl codex hook install`. */
export async function installCodexHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? codexHooksPath();
  const shown = display(file);
  let current: { value: Record<string, unknown>; exists: boolean };
  try {
    current = await readJsonObject(file);
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't use ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  let next: { settings: Record<string, unknown>; added: boolean };
  try {
    next = withCodexHook(current.value);
  } catch (error) {
    io.err(`  ${c.red("✗")} ${shown} isn't the shape Codex documents: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  if (!next.added) {
    io.out(`  ${c.green("✓")} The hook is already in ${shown}. Remove it with ${c.bold("dl codex hook remove")}\n`);
    return 0;
  }
  const snippet = JSON.stringify({ hooks: { [CODEX_HOOK_EVENT]: [codexHookEntry()] } }, null, 2);
  io.out(
    `  When Codex stops on a usage or rate limit, this hook shows:\n    ${NOTE_LINES.codex}\n` +
      `  ${c.dim("(as a terminal notification and the window title: Codex doesn't show hook output)")}\n\n` +
      `  It adds this to ${shown}${current.exists ? ", after backing it up" : ""}:\n\n${indent(snippet)}\n\n` +
      `  Codex asks you to trust a new hook: run ${c.bold("/hooks")} in Codex once (or pass --dangerously-bypass-hook-trust).\n\n`,
  );
  if (!deps.confirm) {
    io.err(`  ${c.red("✗")} dl asks before changing Codex's settings; run this in a terminal. Nothing was changed.\n`);
    return 1;
  }
  if (!(await deps.confirm(`  Add it? [Y/n] `))) {
    io.out("  Not added; nothing was changed.\n");
    return 0;
  }
  const now = deps.now ?? (() => new Date());
  try {
    await mkdir(dirname(file), { recursive: true });
    const backup = current.exists ? await backupJson(file, now()) : undefined;
    await writeJsonAtomic(file, next.settings);
    io.out(
      `  ${c.green("✓")} Added to ${shown}: under hooks.${CODEX_HOOK_EVENT}, ${JSON.stringify(codexHookEntry())}\n` +
        (backup ? `    ${c.dim(`Backup: ${display(backup)}`)}\n` : "") +
        `    Run /hooks in Codex once to trust it\n` +
        `    Remove it with ${c.bold("dl codex hook remove")}\n`,
    );
    return 0;
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't write ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
}

/** `dl codex hook remove`. */
export async function removeCodexHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? codexHooksPath();
  const shown = display(file);
  let current: { value: Record<string, unknown>; exists: boolean };
  try {
    current = await readJsonObject(file);
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't use ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  const next = withoutCodexHook(current.value);
  if (next.removed === 0) {
    io.out(`  ${c.green("✓")} dl's Codex hook isn't in ${shown}; nothing to remove.\n`);
    return 0;
  }
  const now = deps.now ?? (() => new Date());
  try {
    const backup = await backupJson(file, now());
    await writeJsonAtomic(file, next.settings);
    io.out(`  ${c.green("✓")} Removed dl's Codex hook from ${shown}\n    ${c.dim(`Backup: ${display(backup)}`)}\n`);
    return 0;
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't write ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
}

/** dl's Codex hook taken out without a word (`dl uninstall`); undefined when not there or unreadable. */
export async function removeCodexHookQuietly(file: string = codexHooksPath(), now: Date = new Date()): Promise<{ backup: string } | undefined> {
  const current = await readJsonObject(file).catch(() => undefined);
  if (!current) return undefined;
  const next = withoutCodexHook(current.value);
  if (next.removed === 0) return undefined;
  const backup = await backupJson(file, now);
  await writeJsonAtomic(file, next.settings);
  return { backup };
}

const CODEX_USAGE = `  Usage: dl codex hook install   add the hook that shows how to continue in dl when Codex hits its limit
         dl codex hook remove    take it out again
`;

/** `dl codex hook …`. */
export async function codexHookCommand(args: string[], deps: LimitHookDeps): Promise<number> {
  const [action] = args;
  if (action === "install") return installCodexHook(deps);
  if (action === "remove") return removeCodexHook(deps);
  if (action === "notify") {
    await notifyAgentNote("codex", deps.stdin ?? process.stdin);
    return 0;
  }
  deps.io.err(CODEX_USAGE);
  return 2;
}

/* ---------------------------------------------------------------------------------------------
 * Grok Build: ~/.grok/hooks/dl-limit-note.json
 * ------------------------------------------------------------------------------------------- */

/** The hook file dl writes for Grok Build. */
export function grokHookJson(): string {
  return `${JSON.stringify({ hooks: { StopFailure: [{ matcher: "rate_limit", hooks: [{ type: "command", command: GROK_HOOK_COMMAND, timeout: 10 }] }] } }, null, 2)}\n`;
}

function grokTextIsOurs(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed) || !isObject(parsed.hooks) || !Array.isArray(parsed.hooks.StopFailure)) return false;
    return parsed.hooks.StopFailure.some(
      (group) => isObject(group) && Array.isArray(group.hooks) && group.hooks.some((hook) => isOurs(hook, GROK_HOOK_COMMAND)),
    );
  } catch {
    return false;
  }
}

/** Whether the file is the Grok hook dl wrote; any read error is false. */
export function grokHookIsOurs(file: string = grokHookPath()): boolean {
  try {
    return grokTextIsOurs(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

async function grokState(file: string): Promise<"ours" | "other" | "missing"> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  return grokTextIsOurs(text) ? "ours" : "other";
}

/** `dl grok hook install`. */
export async function installGrokHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? grokHookPath();
  const shown = display(file);
  const state = await grokState(file).catch(() => "other" as const);
  if (state === "ours") {
    io.out(`  ${c.green("✓")} The hook is already at ${shown}. Remove it with ${c.bold("dl grok hook remove")}\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} exists and wasn't written by dl. Nothing was changed.\n`);
    return 1;
  }
  io.out(
    `  When Grok Build ends a turn on a rate limit, this hook shows:\n    ${NOTE_LINES.grok}\n` +
      `  ${c.dim("(as a terminal notification and the window title: Grok ignores hook output)")}\n\n` +
      `  It writes this to ${shown} (Grok loads it on every run; nothing else is changed):\n\n${indent(grokHookJson().trimEnd())}\n\n`,
  );
  if (!deps.confirm) {
    io.err(`  ${c.red("✗")} dl asks before adding a hook to Grok Build; run this in a terminal. Nothing was changed.\n`);
    return 1;
  }
  if (!(await deps.confirm(`  Add it? [Y/n] `))) {
    io.out("  Not added; nothing was changed.\n");
    return 0;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, grokHookJson(), { mode: 0o600 });
  io.out(
    `  ${c.green("✓")} Added ${shown}: Grok shows the note when a turn ends on a rate limit\n` +
      `    Remove it with ${c.bold("dl grok hook remove")}\n`,
  );
  return 0;
}

/** `dl grok hook remove`. */
export async function removeGrokHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? grokHookPath();
  const shown = display(file);
  const state = await grokState(file).catch(() => "other" as const);
  if (state === "missing") {
    io.out(`  ${c.green("✓")} dl's Grok hook isn't in ${shown}; nothing to remove.\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} wasn't written by dl; it was left alone.\n`);
    return 1;
  }
  await rm(file, { force: true });
  io.out(`  ${c.green("✓")} Removed dl's Grok hook (${shown})\n`);
  return 0;
}

/** dl's Grok hook taken out without a word (`dl uninstall`); true when it was there. */
export async function removeGrokHookQuietly(file: string = grokHookPath()): Promise<boolean> {
  if ((await grokState(file).catch(() => "other" as const)) !== "ours") return false;
  await rm(file, { force: true });
  return true;
}

const GROK_USAGE = `  Usage: dl grok hook install   add the hook that shows how to continue in dl when Grok Build hits its rate limit
         dl grok hook remove    take it out again
`;

/** `dl grok hook …`. */
export async function grokHookCommand(args: string[], deps: LimitHookDeps): Promise<number> {
  const [action] = args;
  if (action === "install") return installGrokHook(deps);
  if (action === "remove") return removeGrokHook(deps);
  if (action === "notify") {
    await notifyAgentNote("grok", deps.stdin ?? process.stdin);
    return 0;
  }
  deps.io.err(GROK_USAGE);
  return 2;
}

/* ---------------------------------------------------------------------------------------------
 * Cursor: hooks.stop and hooks.sessionEnd in hooks.json
 * ------------------------------------------------------------------------------------------- */

/** The entry dl adds to hooks.stop and hooks.sessionEnd. */
export function cursorHookEntry(): { command: string; timeout: number } {
  return { command: CURSOR_HOOK_COMMAND, timeout: 10 };
}

/** Settings with dl's Cursor hooks merged in; other hooks, events and keys are kept. */
export function withCursorHook(settings: Record<string, unknown>): { settings: Record<string, unknown>; added: boolean } {
  if ("version" in settings && settings.version !== 1) throw new UnexpectedSettings("its \"version\" isn't 1");
  const hooks = settings.hooks === undefined ? {} : settings.hooks;
  if (!isObject(hooks)) throw new UnexpectedSettings("its \"hooks\" isn't an object");
  const stop = hooks.stop === undefined ? [] : hooks.stop;
  if (!Array.isArray(stop)) throw new UnexpectedSettings("its \"hooks.stop\" isn't a list");
  const sessionEnd = hooks.sessionEnd === undefined ? [] : hooks.sessionEnd;
  if (!Array.isArray(sessionEnd)) throw new UnexpectedSettings("its \"hooks.sessionEnd\" isn't a list");
  const hasStop = stop.some((entry) => isOurs(entry, CURSOR_HOOK_COMMAND));
  const hasSessionEnd = sessionEnd.some((entry) => isOurs(entry, CURSOR_HOOK_COMMAND));
  const added = !hasStop || !hasSessionEnd;
  const nextHooks: Record<string, unknown> = {
    ...hooks,
    stop: hasStop ? stop : [...stop, cursorHookEntry()],
    sessionEnd: hasSessionEnd ? sessionEnd : [...sessionEnd, cursorHookEntry()],
  };
  return { settings: { ...settings, version: 1, hooks: nextHooks }, added };
}

/** Settings without dl's Cursor hooks: only dl's entries and the keys they leave empty. */
export function withoutCursorHook(settings: Record<string, unknown>): { settings: Record<string, unknown>; removed: number } {
  const hooks = settings.hooks;
  if (!isObject(hooks)) return { settings, removed: 0 };
  let removed = 0;
  const nextHooks: Record<string, unknown> = { ...hooks };
  for (const key of ["stop", "sessionEnd"] as const) {
    const entries = hooks[key];
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((entry) => !isOurs(entry, CURSOR_HOOK_COMMAND));
    removed += entries.length - kept.length;
    if (kept.length === entries.length) continue;
    if (kept.length) nextHooks[key] = kept;
    else delete nextHooks[key];
  }
  if (removed === 0) return { settings, removed };
  const { hooks: _hooks, ...rest } = settings;
  return { settings: Object.keys(nextHooks).length ? { ...rest, hooks: nextHooks } : rest, removed };
}

/** True when Cursor's hooks file parses and already has dl's hooks. */
export function cursorHookSetup(file: string = cursorHooksPath()): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isObject(parsed)) return false;
    return withCursorHook(parsed).added === false;
  } catch {
    return false;
  }
}

/** `dl cursor hook install`. */
export async function installCursorHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? cursorHooksPath();
  const shown = display(file);
  let current: { value: Record<string, unknown>; exists: boolean };
  try {
    current = await readJsonObject(file);
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't use ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  let next: { settings: Record<string, unknown>; added: boolean };
  try {
    next = withCursorHook(current.value);
  } catch (error) {
    io.err(`  ${c.red("✗")} ${shown} isn't the shape Cursor documents: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  if (!next.added) {
    io.out(`  ${c.green("✓")} The hooks are already in ${shown}. Remove them with ${c.bold("dl cursor hook remove")}\n`);
    return 0;
  }
  const snippet = JSON.stringify({ version: 1, hooks: { stop: [cursorHookEntry()], sessionEnd: [cursorHookEntry()] } }, null, 2);
  io.out(
    `  When Grok Build (formerly Cursor) stops on an error whose message says the provider hit a usage or rate limit, this hook shows:\n    ${NOTE_LINES.cursor}\n` +
      `  ${c.dim("(as a terminal or desktop notification: the app doesn't show hook output)")}\n\n` +
      `  It adds this to ${shown}${current.exists ? ", after backing it up" : ""}:\n\n${indent(snippet)}\n\n`,
  );
  if (!deps.confirm) {
    io.err(`  ${c.red("✗")} dl asks before changing Cursor's settings; run this in a terminal. Nothing was changed.\n`);
    return 1;
  }
  if (!(await deps.confirm(`  Add it? [Y/n] `))) {
    io.out("  Not added; nothing was changed.\n");
    return 0;
  }
  const now = deps.now ?? (() => new Date());
  try {
    await mkdir(dirname(file), { recursive: true });
    const backup = current.exists ? await backupJson(file, now()) : undefined;
    await writeJsonAtomic(file, next.settings);
    io.out(
      `  ${c.green("✓")} Added to ${shown}: hooks.stop and hooks.sessionEnd with ${JSON.stringify(cursorHookEntry())}\n` +
        (backup ? `    ${c.dim(`Backup: ${display(backup)}`)}\n` : "") +
        `    Remove them with ${c.bold("dl cursor hook remove")}\n`,
    );
    return 0;
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't write ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
}

/** `dl cursor hook remove`. */
export async function removeCursorHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? cursorHooksPath();
  const shown = display(file);
  let current: { value: Record<string, unknown>; exists: boolean };
  try {
    current = await readJsonObject(file);
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't use ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  const next = withoutCursorHook(current.value);
  if (next.removed === 0) {
    io.out(`  ${c.green("✓")} dl's Cursor hooks aren't in ${shown}; nothing to remove.\n`);
    return 0;
  }
  const now = deps.now ?? (() => new Date());
  try {
    const backup = await backupJson(file, now());
    await writeJsonAtomic(file, next.settings);
    io.out(`  ${c.green("✓")} Removed dl's Cursor hooks from ${shown}\n    ${c.dim(`Backup: ${display(backup)}`)}\n`);
    return 0;
  } catch (error) {
    io.err(`  ${c.red("✗")} Couldn't write ${shown}: ${(error as Error).message}. Nothing was changed.\n`);
    return 1;
  }
}

/** dl's Cursor hooks taken out without a word (`dl uninstall`); undefined when not there or unreadable. */
export async function removeCursorHookQuietly(file: string = cursorHooksPath(), now: Date = new Date()): Promise<{ backup: string } | undefined> {
  const current = await readJsonObject(file).catch(() => undefined);
  if (!current) return undefined;
  const next = withoutCursorHook(current.value);
  if (next.removed === 0) return undefined;
  const backup = await backupJson(file, now);
  await writeJsonAtomic(file, next.settings);
  return { backup };
}

const CURSOR_USAGE = `  Usage: dl cursor hook install   add hooks that show how to continue in dl when Grok Build (formerly Cursor) stops on a limit
         dl cursor hook remove    take them out again
`;

/** `dl cursor hook …`. */
export async function cursorHookCommand(args: string[], deps: LimitHookDeps): Promise<number> {
  const [action] = args;
  if (action === "install") return installCursorHook(deps);
  if (action === "remove") return removeCursorHook(deps);
  if (action === "notify") {
    await notifyAgentNote("cursor", deps.stdin ?? process.stdin);
    deps.io.out("{}\n");
    return 0;
  }
  deps.io.err(CURSOR_USAGE);
  return 2;
}

/* ---------------------------------------------------------------------------------------------
 * Cline: ~/.cline/hooks/TaskError.sh
 * ------------------------------------------------------------------------------------------- */

/** The hook script dl writes for Cline. */
export function clineHookScript(): string {
  return `#!/bin/sh\n${CLINE_MARKER}\nexec ${CLINE_HOOK_COMMAND}\n`;
}

const CLINE_PREFIX = `#!/bin/sh\n${CLINE_MARKER}`;

/** Whether the file is the Cline hook dl wrote (starts with the marker); any read error is false. */
export function clineHookIsOurs(file: string = clineHookPath()): boolean {
  try {
    return readFileSync(file, "utf8").startsWith(CLINE_PREFIX);
  } catch {
    return false;
  }
}

async function clineState(file: string): Promise<"ours" | "other" | "missing"> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  return text.startsWith(CLINE_PREFIX) ? "ours" : "other";
}

/** `dl cline hook install`. */
export async function installClineHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? clineHookPath();
  const shown = display(file);
  const state = await clineState(file).catch(() => "other" as const);
  if (state === "ours") {
    io.out(`  ${c.green("✓")} The hook is already at ${shown}. Remove it with ${c.bold("dl cline hook remove")}\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} exists and wasn't written by dl. Nothing was changed.\n`);
    return 1;
  }
  io.out(
    `  When a Cline task fails on a usage or rate limit, this hook shows:\n    ${NOTE_LINES.cline}\n` +
      `  ${c.dim("(as a terminal or desktop notification: Cline doesn't show hook output; hooks are off in --yolo)")}\n\n` +
      `  It writes this to ${shown} (Cline runs it on TaskError; nothing else is changed):\n\n${indent(clineHookScript().trimEnd())}\n\n`,
  );
  if (!deps.confirm) {
    io.err(`  ${c.red("✗")} dl asks before adding a hook to Cline; run this in a terminal. Nothing was changed.\n`);
    return 1;
  }
  if (!(await deps.confirm(`  Add it? [Y/n] `))) {
    io.out("  Not added; nothing was changed.\n");
    return 0;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, clineHookScript(), { mode: 0o755 });
  io.out(
    `  ${c.green("✓")} Added ${shown}: Cline shows the note when a task fails on a limit\n` +
      `    Remove it with ${c.bold("dl cline hook remove")}\n`,
  );
  return 0;
}

/** `dl cline hook remove`. */
export async function removeClineHook(deps: LimitHookDeps): Promise<number> {
  const { io } = deps;
  const c = palette(io.color === true);
  const file = deps.file ?? clineHookPath();
  const shown = display(file);
  const state = await clineState(file).catch(() => "other" as const);
  if (state === "missing") {
    io.out(`  ${c.green("✓")} dl's Cline hook isn't in ${shown}; nothing to remove.\n`);
    return 0;
  }
  if (state === "other") {
    io.err(`  ${c.red("✗")} ${shown} wasn't written by dl; it was left alone.\n`);
    return 1;
  }
  await rm(file, { force: true });
  io.out(`  ${c.green("✓")} Removed dl's Cline hook (${shown})\n`);
  return 0;
}

/** dl's Cline hook taken out without a word (`dl uninstall`); true when it was there. */
export async function removeClineHookQuietly(file: string = clineHookPath()): Promise<boolean> {
  if ((await clineState(file).catch(() => "other" as const)) !== "ours") return false;
  await rm(file, { force: true });
  return true;
}

const CLINE_USAGE = `  Usage: dl cline hook install   add the hook that shows how to continue in dl when a Cline task fails on a limit
         dl cline hook remove    take it out again
`;

/** `dl cline hook …`. */
export async function clineHookCommand(args: string[], deps: LimitHookDeps): Promise<number> {
  const [action] = args;
  if (action === "install") return installClineHook(deps);
  if (action === "remove") return removeClineHook(deps);
  if (action === "notify") {
    await notifyAgentNote("cline", deps.stdin ?? process.stdin);
    deps.io.out("{}\n");
    return 0;
  }
  deps.io.err(CLINE_USAGE);
  return 2;
}
