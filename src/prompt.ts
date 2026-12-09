import { openSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";
import { ReadStream, WriteStream } from "node:tty";
import { palette } from "./ui.js";

export interface SelectOption {
  value: string;
  label: string;
  /** A dim note after the label. */
  detail?: string;
  /** Words after the label in the accent colour, e.g. "(recommended)". */
  accent?: string;
  /** Show `detail` on its own line under the label (a list of a few options with longer notes). */
  detailBelow?: boolean;
  /** A quieter row (a fallback below the main choices): its label is dim until it's selected. */
  quiet?: boolean;
  /**
   * A section heading shown above this option (not an option itself: ↑/↓ and digits skip it),
   * after a blank line. Notes line up within each section.
   */
  heading?: string;
  /**
   * Picking this option asks for text instead (e.g. "Another server" → user@host).
   * `prompt` is the styled prompt for the numbered fallback (ui.prompt(…)); `placeholder`
   * is the dim hint shown in the empty input on a terminal.
   */
  input?: {
    prompt: string;
    placeholder: string;
    /**
     * The option is a text field in the list itself: with the cursor on it, typing goes straight
     * in (no Enter first), ↑/↓ still move, and Enter answers with what was typed.
     */
    inline?: boolean;
    /** Enter on an empty field answers with "" (e.g. "Enter to skip"). */
    allowEmpty?: boolean;
  };
}

export interface SelectResult {
  value: string;
  /** What was typed, when the picked option takes input. */
  text?: string;
}

/** The label column's width for each option: the widest label in its section (headings start one), plus 2. */
export function sectionWidths(options: readonly SelectOption[], length: (option: SelectOption) => number): number[] {
  const widths: number[] = [];
  let start = 0;
  for (let i = 0; i <= options.length; i++) {
    if (i === options.length || (i > start && options[i]!.heading)) {
      const width = Math.max(...options.slice(start, i).map(length)) + 2;
      for (let j = start; j < i; j++) widths.push(width);
      start = i;
    }
  }
  return widths;
}

/** Thrown when someone presses Esc or Ctrl-C at a question; the terminal is already restored. */
export class PromptCancelled extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "PromptCancelled";
  }
}

/** Questions `up` asks. Tests and unattended installs answer them without a terminal. */
export interface Prompter {
  choose(question: string, options: Array<{ value: string; label: string }>, fallback: string): Promise<string>;
  /**
   * One of a few options: an arrow-key list on a terminal, a numbered prompt otherwise.
   * `question` is ui.prompt(label). It ends like an answered text prompt (the question line
   * and `› choice`), so ui.answered() replaces it with the ✓ line.
   */
  select(question: string, options: SelectOption[], initial?: number): Promise<SelectResult>;
  /** Hidden input for keys and tokens. */
  secret(question: string): Promise<string>;
  text(question: string): Promise<string>;
  /**
   * A line of text that starts as `initial` (editable; Enter keeps it). Null when Esc is
   * pressed, so the caller can go back. Optional: without it callers use text(), with no Esc.
   */
  edit?(question: string, initial?: string): Promise<string | null>;
}

/** The terminal a prompt talks to: /dev/tty in real use, a fake in tests. */
export interface PromptTerminal {
  input: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  output: NodeJS.WritableStream & { columns?: number };
  close(): void;
}

function openDevTty(): PromptTerminal {
  let fd: number;
  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    throw new Error("No terminal to ask on; pass the answers as environment variables (see `dl --help`).");
  }
  const input = new ReadStream(fd);
  const output = new WriteStream(fd);
  return {
    input,
    output,
    close: () => {
      input.destroy();
      output.destroy();
      try { closeSync(fd); } catch { /* already closed with the streams */ }
    },
  };
}

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

/**
 * Reads from /dev/tty, so prompts work under `curl … | sh` where stdin is the script.
 * Without a terminal every question fails with the env var that answers it.
 */
export class TtyPrompter implements Prompter {
  private readonly open: () => PromptTerminal;
  private readonly color: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly settleMs: number;

  /**
   * `settleMs`: input arriving this soon after a question appears is dropped. Use it right after
   * another full-screen program exits: keys typed ahead while it closed, or the terminal's late
   * replies to its queries, would otherwise answer the question before anyone saw it.
   */
  constructor(options: { open?: () => PromptTerminal; color?: boolean; env?: NodeJS.ProcessEnv; settleMs?: number } = {}) {
    this.open = options.open ?? openDevTty;
    this.env = options.env ?? process.env;
    this.settleMs = options.settleMs ?? 0;
    this.color = options.color ?? (!this.env.NO_COLOR && this.env.TERM !== "dumb");
  }

  async choose(question: string, options: Array<{ value: string; label: string }>, fallback: string): Promise<string> {
    const lines = options.map((option, index) => `  ${index + 1}. ${option.label}`).join("\n");
    const answer = (await this.ask(`${question}\n${lines}\nChoice [1]: `, false)).trim();
    if (!answer) return options[0]?.value ?? fallback;
    const index = Number(answer) - 1;
    return options[index]?.value ?? options.find((option) => option.value === answer)?.value ?? fallback;
  }

  async select(question: string, options: SelectOption[], initial = 0): Promise<SelectResult> {
    if (options.length === 0) throw new Error("select() needs at least one option");
    const start = Math.min(Math.max(0, initial), options.length - 1);
    const terminal = this.open();
    const raw = typeof terminal.input.setRawMode === "function" && terminal.input.isTTY === true && this.env.TERM !== "dumb";
    if (!raw) {
      terminal.close();
      return this.numbered(question, options, start);
    }
    return new ArrowSelect(terminal, question, options, start, this.color, this.settleMs).run();
  }

  secret(question: string): Promise<string> {
    return this.ask(question, true);
  }

  text(question: string): Promise<string> {
    return this.ask(question, false);
  }

  async edit(question: string, initial = ""): Promise<string | null> {
    const terminal = this.open();
    const raw = typeof terminal.input.setRawMode === "function" && terminal.input.isTTY === true && this.env.TERM !== "dumb";
    if (!raw) {
      // A plain line: Esc can't be told apart here, so Enter on nothing keeps `initial`.
      terminal.close();
      const answer = await this.ask(question, false);
      return answer === "" ? initial : answer;
    }
    return new LineEdit(terminal, question, initial, this.color, this.settleMs).run();
  }

  /** The plain fallback: a numbered list, then a typed choice (Enter for the preselected one). */
  private async numbered(question: string, options: SelectOption[], start: number): Promise<SelectResult> {
    const c = palette(this.color);
    const full = (option: SelectOption) => `${option.label}${option.accent ? ` ${option.accent}` : ""}`;
    const shown = (option: SelectOption) => `${option.label}${option.accent ? ` ${c.accent(option.accent)}` : ""}`;
    const widths = sectionWidths(options, (option) => full(option).length);
    const list = options.map((option, index) => `${option.heading ? `${index > 0 ? "\n" : ""}  ${c.dim(option.heading)}\n` : ""}  ${c.cyan(String(index + 1))}  ${option.detail
      ? option.detailBelow ? `${shown(option)}\n     ${c.dim(option.detail)}` : `${shown(option)}${" ".repeat(widths[index]! - full(option).length)} ${c.dim(option.detail)}`
      : shown(option)}`).join("\n");
    const typed = options.find((option) => option.input);
    const range = options.length === 2 ? "1 or 2" : `1-${options.length}`;
    const hint = `${range}${typed ? `, or ${typed.input!.placeholder.split(",")[0]}` : ""} · Enter for ${start + 1}`;
    const split = question.lastIndexOf("\n");
    const styled = split >= 0 ? `${question.slice(0, split)}  ${c.dim(hint)}${question.slice(split)}` : question;
    for (let attempt = 1; ; attempt++) {
      const answer = (await this.ask(`${attempt === 1 ? `${list}\n\n` : ""}${styled}`, false)).trim();
      const index = answer === "" ? start : /^\d+$/.test(answer) ? Number(answer) - 1 : -1;
      const option = options[index];
      if (option?.input) return { value: option.value, text: (await this.ask(option.input.prompt, false)).trim() };
      if (option) return { value: option.value };
      if (typed && answer) return { value: typed.value, text: answer };
      if (attempt >= 3) throw new Error(`Pick one of ${range}`);
    }
  }

  private async ask(question: string, hidden: boolean): Promise<string> {
    const { input, output, close } = this.open();
    if (this.settleMs > 0) await drain(input, this.settleMs);
    // A styled prompt is "label line\n› ": print the label line ourselves and give readline
    // only the last line, so its redraws (and the hidden-input filter) stay on one line.
    const split = question.lastIndexOf("\n");
    const head = split >= 0 ? question.slice(0, split + 1) : "";
    const line = split >= 0 ? question.slice(split + 1) : question;
    if (head) output.write(head);
    return new Promise((resolve) => {
      const rl = createInterface({ input, output, terminal: input.isTTY === true });
      if (hidden) {
        // Echo nothing while the secret is typed.
        (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = (text: string) => {
          if (text.includes(line)) output.write(text);
        };
      }
      rl.question(line, (answer) => {
        if (hidden) output.write("\n");
        rl.close();
        close();
        resolve(answer.trim());
      });
    });
  }
}

/** Reads and drops whatever arrives on `input` for `ms` (typed-ahead keys, late terminal replies). */
async function drain(input: NodeJS.ReadableStream, ms: number): Promise<void> {
  const drop = () => {};
  input.on("data", drop);
  input.resume();
  await new Promise((resolve) => setTimeout(resolve, ms));
  input.off("data", drop);
  input.pause();
}

export type Key = "up" | "down" | "enter" | "escape" | "cancel" | "backspace" | "clear" | { text: string };

/** Splits a chunk of terminal input into keys (one chunk can hold several, e.g. a paste). */
export function parseKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  let text = "";
  const push = (key: Key) => {
    if (text) keys.push({ text });
    text = "";
    keys.push(key);
  };
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i]!;
    if (ch === "\x1b") {
      const next = chunk[i + 1];
      if (next === "]" || next === "P" || next === "_" || next === "^") {
        // OSC, DCS, APC, PM (a terminal's reply to a query, e.g. its colours): skip to BEL or ESC \.
        let end = i + 2;
        while (end < chunk.length && chunk[end] !== "\x07" && !(chunk[end] === "\x1b" && chunk[end + 1] === "\\")) end++;
        i = chunk[end] === "\x1b" ? end + 1 : end;
      } else if (next === "[" || next === "O") {
        // CSI / SS3: skip the parameters up to the final byte.
        let end = i + 2;
        while (end < chunk.length && !/[A-Za-z~]/.test(chunk[end]!)) end++;
        const final = chunk[end];
        if (final === "A") push("up");
        else if (final === "B") push("down");
        i = end;
      } else {
        push("escape");
      }
    } else if (ch === "\r" || ch === "\n") {
      push("enter");
    } else if (ch === "\x03" || ch === "\x04") {
      push("cancel");
    } else if (ch === "\x7f" || ch === "\b") {
      push("backspace");
    } else if (ch === "\x15") {
      push("clear");
    } else if (ch >= " ") {
      text += ch;
    }
  }
  if (text) keys.push({ text });
  return keys;
}

/**
 * The arrow-key list, drawn inline under the question in normal scrollback: ↑/↓ or j/k move
 * the `›` cursor, a digit jumps, Enter picks, Esc or Ctrl-C cancels. It redraws only its own
 * lines and hides the cursor meanwhile; raw mode and the cursor come back on every way out,
 * including a crash or a SIGINT/SIGTERM from elsewhere.
 */
class ArrowSelect {
  private cursor: number;
  private typing = false;
  private text = "";
  private digits = "";
  private drawn = 0;
  private readonly head: string;
  private readonly marker: string;
  private readonly caret: string;
  private readonly c: ReturnType<typeof palette>;

  constructor(
    private readonly terminal: PromptTerminal,
    question: string,
    private readonly options: SelectOption[],
    start: number,
    private readonly color: boolean,
    private readonly settleMs = 0,
  ) {
    this.c = palette(color);
    this.cursor = start;
    this.caret = color ? "\x1b[7m \x1b[27m" : "▏";
    const split = question.lastIndexOf("\n");
    this.head = split >= 0 ? question.slice(0, split) : question.trimEnd();
    this.marker = split >= 0 ? question.slice(split + 1) : `${this.c.cyan("›")} `;
  }

  run(): Promise<SelectResult> {
    const { input, output } = this.terminal;
    return new Promise((resolve, reject) => {
      let finished = false;
      const restore = () => {
        input.setRawMode?.(false);
        output.write(SHOW_CURSOR);
      };
      const onExit = () => restore();
      const onSignal = () => { restore(); process.exit(130); };
      const end = (outcome: () => void) => {
        if (finished) return;
        finished = true;
        input.off("data", onData);
        process.off("exit", onExit);
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        restore();
        this.terminal.close();
        outcome();
      };
      const readyAt = Date.now() + this.settleMs;
      const onData = (chunk: Buffer | string) => {
        // Input from before the list was on screen long enough to be read isn't an answer.
        if (Date.now() < readyAt) return;
        try {
          for (const key of parseKeys(typeof chunk === "string" ? chunk : chunk.toString("utf8"))) {
            const result = this.handle(key);
            if (result === "cancel") {
              this.erase(true);
              end(() => reject(new PromptCancelled()));
              return;
            }
            if (result) {
              // Leave what an answered text prompt leaves: the question and `› choice`.
              this.erase(false);
              const picked = this.options.find((option) => option.value === result.value)!;
              output.write(`${this.marker}${result.text === "" ? this.c.dim("skipped") : result.text ?? picked.label}\n`);
              end(() => resolve(result));
              return;
            }
          }
          this.draw();
        } catch (error) {
          end(() => reject(error));
        }
      };
      process.once("exit", onExit);
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      input.setRawMode!(true);
      input.on("data", onData);
      input.resume();
      output.write(HIDE_CURSOR);
      this.draw();
    });
  }

  /** Applies a key: a result when something was picked, "cancel" to stop, else nothing (redraw). */
  private handle(key: Key): SelectResult | "cancel" | undefined {
    if (key === "cancel") return "cancel";
    if (this.typing) {
      if (key === "escape") { this.typing = false; this.text = ""; }
      else if (key === "enter") return this.text.trim() ? { value: this.options[this.cursor]!.value, text: this.text.trim() } : undefined;
      else if (key === "backspace") this.text = this.text.slice(0, -1);
      else if (key === "clear") this.text = "";
      else if (typeof key === "object") this.text += key.text;
      return undefined;
    }
    if (key === "escape") return "cancel";
    const inline = this.options[this.cursor]!.input?.inline === true;
    if (inline && key === "enter") {
      const option = this.options[this.cursor]!;
      const text = this.text.trim();
      return text || option.input!.allowEmpty ? { value: option.value, text } : undefined;
    }
    if (inline && typeof key === "object") { this.text += key.text; return undefined; }
    if (inline && key === "backspace") { this.text = [...this.text].slice(0, -1).join(""); return undefined; }
    if (inline && key === "clear") { this.text = ""; return undefined; }
    if (key === "up") this.move(-1);
    else if (key === "down") this.move(1);
    else if (key === "enter") {
      const option = this.options[this.cursor]!;
      if (!option.input) return { value: option.value };
      this.typing = true;
    } else if (typeof key === "object") {
      for (const ch of key.text) {
        if (ch === "k") this.move(-1);
        else if (ch === "j") this.move(1);
        else if (/\d/.test(ch)) this.jump(ch);
      }
    }
    return undefined;
  }

  private move(by: number): void {
    this.digits = "";
    this.cursor = (this.cursor + by + this.options.length) % this.options.length;
  }

  /** A digit jumps to that option; with 10 or more, a second digit right after makes 10+. */
  private jump(digit: string): void {
    const combined = Number(this.digits + digit) - 1;
    if (this.digits && combined < this.options.length) {
      this.cursor = combined;
      this.digits = "";
      return;
    }
    const single = Number(digit) - 1;
    if (single >= 0 && single < this.options.length) this.cursor = single;
    this.digits = this.options.length >= 10 && single >= 0 ? digit : "";
  }

  private lines(): string[] {
    if (this.typing) {
      const option = this.options[this.cursor]!;
      const placeholder = this.text ? "" : this.c.dim(option.input!.placeholder);
      // The real cursor stays hidden (it sits below the list); draw one where typing goes.
      return [this.c.dim(`  ${option.label} · Esc to go back`), `${this.marker}${this.text}${this.caret}${placeholder}`];
    }
    const full = (option: SelectOption) => `${option.label}${option.accent ? ` ${option.accent}` : ""}`;
    const widths = sectionWidths(this.options, (option) => full(option).length);
    return this.options.flatMap((option, index) => {
      const head = option.heading ? ["", `  ${this.c.dim(option.heading)}`] : [];
      return [...head, ...this.row(option, index, widths[index]!, full)];
    });
  }

  /** One option's lines (a heading, if any, is drawn by lines()). */
  private row(option: SelectOption, index: number, width: number, full: (option: SelectOption) => string): string[] {
    const selected = index === this.cursor;
    if (option.input?.inline) {
      // The field itself: what's typed so far, or the dim placeholder.
      const shown = this.text ? (selected ? `${this.text}${this.caret}` : this.text) : selected ? `${this.caret}${this.c.dim(option.input.placeholder)}` : this.c.dim(option.label);
      const marker = `  ${selected ? this.c.cyan("›") : " "} `;
      if (!selected) return [`${marker}${shown}`];
      // The cue is the inverse marker only: a full-width bar would hide the caret (an inverse
      // space on an inverse background) and paint over the text being typed.
      return [this.color ? `\x1b[7m${marker}\x1b[27m${shown}` : `${marker}${shown}`];
    }
    const label = selected ? this.c.bold(option.label) : option.quiet ? this.c.dim(option.label) : option.label;
    const accent = option.accent ? ` ${this.c.accent(option.accent)}` : "";
    const pad = option.detail && !option.detailBelow ? " ".repeat(width - full(option).length) : "";
    const line = `  ${selected ? this.c.cyan("›") : " "} ${label}${accent}${pad}`;
    // Two-line options: the note on its own line, a blank line between options.
    if (option.detailBelow) {
      const note = option.detail ? this.fit("", this.c.dim(`    ${option.detail}`)) : undefined;
      return [
        selected ? this.highlight(line) : line,
        ...(note ? [selected ? this.highlight(note) : note] : []),
        ...(index < this.options.length - 1 ? [""] : []),
      ];
    }
    const fullLine = this.fit(line, option.detail ? this.c.dim(option.detail) : "");
    return [selected ? this.highlight(fullLine) : fullLine];
  }

  /**
   * The current row as a full-width inverse-video bar (colour only): the visible text padded to
   * the terminal's width. Without colour the `›` marker is the only cue.
   */
  private highlight(line: string): string {
    if (!this.color) return line;
    const columns = this.terminal.output.columns || 80;
    const visible = line.replace(/\x1b\[[0-9;]*m/g, "");
    // The bar is inverse already: the caret's own inverse toggles would end it early.
    const body = line.replace(/\x1b\[(?:7|27)m/g, "");
    return `\x1b[7m${body}${" ".repeat(Math.max(0, columns - 1 - visible.length))}\x1b[27m`;
  }

  /** Redraws the header and the lines under it in place; lines never wrap, so the count holds. */
  private draw(): void {
    // A question can start with a blank line (the router's "\n  Which coding agent?"), so the
    // header is more than one physical row: write and count each row, or every redraw rewinds short.
    const lines = [...this.header().split("\n"), ...this.lines()];
    const rewind = this.drawn > 0 ? `\x1b[${this.drawn}F` : "";
    // When there are fewer lines than last time (typing mode), clear what's left below.
    const stale = this.drawn > lines.length ? "\x1b[J" : "";
    this.terminal.output.write(`${rewind}${lines.map((line) => `\x1b[2K${line}\n`).join("")}${stale}`);
    this.drawn = lines.length;
  }

  /** The question and where the cursor is: "1 of 7 · Enter to pick". */
  private header(): string {
    return this.fit(this.head, this.c.dim(`  ${this.cursor + 1} of ${this.options.length} · Enter to pick`));
  }

  /** Erases the list (and, when cancelling, the question too). */
  private erase(all: boolean): void {
    const headRows = this.header().split("\n").length;
    // A pick keeps the header rows (the question), rewritten with the position at pick time, and
    // leaves the cursor on the first list row for the answer; a cancel takes the question too,
    // leaving any blank line above it.
    const up = all ? this.drawn - headRows + 1 : this.drawn;
    const rewind = up > 0 ? `\x1b[${up}F` : "";
    const header = this.header().split("\n").map((line) => `\x1b[2K${line}\n`).join("");
    this.terminal.output.write(all ? `${rewind}\x1b[J` : `${rewind}${header}\x1b[J`);
    this.drawn = 0;
  }

  /** `styled` plus a dim tail, the tail cut so the line fits the terminal's width. */
  private fit(styled: string, tail: string): string {
    const columns = this.terminal.output.columns || 80;
    const visible = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    const room = columns - 1 - visible(styled).length;
    const plainTail = visible(tail);
    if (plainTail.length <= room) return `${styled}${tail}`;
    if (room <= 1) return styled;
    return `${styled}${this.c.dim(`${plainTail.slice(0, room - 1)}…`)}`;
  }
}

/**
 * One line of input in raw mode, starting as `initial`: typing edits it, Backspace deletes,
 * Ctrl-U clears, Enter answers, Esc returns null (go back), Ctrl-C cancels. On Enter it leaves
 * what an answered text prompt leaves (the question and `› answer`), so ui.answered() and
 * ui.rejected() replace it; on Esc it erases the question.
 */
class LineEdit {
  private text: string;
  private readonly head: string;
  private readonly marker: string;
  private readonly caret: string;

  constructor(
    private readonly terminal: PromptTerminal,
    question: string,
    initial: string,
    color: boolean,
    private readonly settleMs = 0,
  ) {
    this.text = initial;
    this.caret = color ? "\x1b[7m \x1b[27m" : "▏";
    const split = question.lastIndexOf("\n");
    this.head = split >= 0 ? question.slice(0, split) : "";
    this.marker = split >= 0 ? question.slice(split + 1) : question;
  }

  run(): Promise<string | null> {
    const { input, output } = this.terminal;
    return new Promise((resolve, reject) => {
      let finished = false;
      const restore = () => {
        input.setRawMode?.(false);
        output.write(SHOW_CURSOR);
      };
      const onExit = () => restore();
      const onSignal = () => { restore(); process.exit(130); };
      const end = (outcome: () => void) => {
        if (finished) return;
        finished = true;
        input.off("data", onData);
        process.off("exit", onExit);
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        restore();
        this.terminal.close();
        outcome();
      };
      const readyAt = Date.now() + this.settleMs;
      const onData = (chunk: Buffer | string) => {
        if (Date.now() < readyAt) return;
        for (const key of parseKeys(typeof chunk === "string" ? chunk : chunk.toString("utf8"))) {
          if (key === "cancel") {
            output.write(`\r\x1b[2K${this.head ? "\x1b[1F\x1b[J" : ""}`);
            end(() => reject(new PromptCancelled()));
            return;
          }
          if (key === "escape") {
            output.write(`\r\x1b[2K${this.head ? "\x1b[1F\x1b[J" : ""}`);
            end(() => resolve(null));
            return;
          }
          if (key === "enter") {
            output.write(`\r\x1b[2K${this.marker}${this.text}\n`);
            const answer = this.text.trim();
            end(() => resolve(answer));
            return;
          }
          if (key === "backspace") this.text = [...this.text].slice(0, -1).join("");
          else if (key === "clear") this.text = "";
          else if (typeof key === "object") this.text += key.text;
        }
        this.draw();
      };
      process.once("exit", onExit);
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      input.setRawMode!(true);
      input.on("data", onData);
      input.resume();
      output.write(`${HIDE_CURSOR}${this.head ? `${this.head}\n` : ""}`);
      this.draw();
    });
  }

  private draw(): void {
    this.terminal.output.write(`\r\x1b[2K${this.marker}${this.text}${this.caret}`);
  }
}

/** Answers from a map (tests); a missing answer is a test bug, so it throws. */
export class ScriptedPrompter implements Prompter {
  readonly asked: string[] = [];

  constructor(private readonly answers: Record<string, string>) {}

  async choose(question: string): Promise<string> {
    return this.answer(question);
  }

  /**
   * An answer is a number (1-based), an option's value or label, or "" for the preselected
   * one. Picking an option that takes input then asks its prompt; other text goes to it directly.
   */
  async select(question: string, options: SelectOption[], initial = 0): Promise<SelectResult> {
    const answer = this.answer(question).trim();
    const index = answer === "" ? initial : /^\d+$/.test(answer) ? Number(answer) - 1 : options.findIndex((option) => option.value === answer || option.label === answer);
    const option = options[index];
    if (option?.input?.inline) return { value: option.value, text: "" };
    if (option?.input) return { value: option.value, text: this.answer(option.input.prompt).trim() };
    if (option) return { value: option.value };
    const typed = options.find((entry) => entry.input);
    if (typed) return { value: typed.value, text: answer };
    throw new Error(`no option "${answer}" for: ${question}`);
  }

  async secret(question: string): Promise<string> {
    return this.answer(question);
  }

  async text(question: string): Promise<string> {
    return this.answer(question);
  }

  /** "<esc>" presses Esc (null); "" keeps `initial`; anything else replaces it. */
  async edit(question: string, initial = ""): Promise<string | null> {
    const answer = this.answer(question);
    if (answer === "<esc>") return null;
    return answer === "" ? initial : answer.trim();
  }

  private answer(question: string): string {
    this.asked.push(question);
    const key = Object.keys(this.answers).find((fragment) => question.includes(fragment));
    if (key === undefined) throw new Error(`unexpected question: ${question}`);
    return this.answers[key]!;
  }
}
