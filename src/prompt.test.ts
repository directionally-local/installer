import { PassThrough, Writable } from "node:stream";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseKeys, PromptCancelled, ScriptedPrompter, TtyPrompter, type PromptTerminal, type SelectOption } from "./prompt.js";

const PLACES: SelectOption[] = [
  { value: "local", label: "On this computer", detail: "start now · nothing to rent" },
  { value: "server", label: "On my own server", detail: "needs SSH access" },
];
const SERVERS: SelectOption[] = [
  { value: "0", label: "box", detail: "root@203.0.113.10" },
  { value: "another", label: "Another server", input: { prompt: "  Server address\n  › ", placeholder: "user@host[:port], e.g. root@203.0.113.10" } },
];
const QUESTION = "  Where\n  › ";
const SECTIONS: SelectOption[] = [
  { value: "ours", label: "Autopilot", accent: "— recommended", detail: "(downloads when picked)", heading: "Use our coding agent" },
  { value: "a", label: "Claude Code", detail: "claude", heading: "I also found these on your computer" },
  { value: "b", label: "OpenCode", detail: "opencode" },
];

/** A terminal in a test: keys go in, what's drawn comes out. `raw: false` is a pipe or dumb terminal. */
function fakeTerminal(raw = true, color = false) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  const rawModes: boolean[] = [];
  if (raw) {
    input.isTTY = true;
    input.setRawMode = (mode: boolean) => { rawModes.push(mode); return input; };
  }
  let written = "";
  const output = new Writable({ write(chunk, _encoding, done) { written += String(chunk); done(); } }) as Writable & { columns?: number };
  output.columns = 80;
  const terminal: PromptTerminal = { input, output, close: () => {} };
  const prompter = new TtyPrompter({ open: () => terminal, color, env: {} });
  return { prompter, input, rawModes, out: () => written, type: (keys: string) => input.write(keys) };
}

/** Replays what was written onto a virtual screen: the frame a user would see. */
function screen(output: string): string[] {
  const lines: string[] = [""];
  let row = 0;
  for (const match of output.matchAll(/\x1b\[\??(\d*)([A-Za-z])|\n|[^\x1b\n]+/g)) {
    const [token, count, code] = match;
    if (token === "\n") {
      row++;
      lines[row] ??= "";
    } else if (code === "F") {
      row = Math.max(0, row - Number(count || 1));
    } else if (code === "K") {
      lines[row] = "";
    } else if (code === "J") {
      lines.length = row + 1;
      lines[row] = "";
    } else if (!code) {
      lines[row] = (lines[row] ?? "") + token;
    }
  }
  return lines.map((line) => line.trimEnd()).filter((line, index, all) => line || index < all.length - 1);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await tick();
  assert.ok(check(), "timed out");
}

describe("select on a terminal", () => {
  it("draws an arrow-key list, moves with ↑/↓, and picks with Enter", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select(QUESTION, PLACES, 0);
    await tick();
    assert.deepEqual(screen(tty.out()), [
      "  Where  1 of 2 · Enter to pick",
      "  › On this computer  start now · nothing to rent",
      "    On my own server  needs SSH access",
    ]);
    assert.ok(tty.out().startsWith("\x1b[?25l"), "the cursor is hidden while choosing");
    tty.type("\x1b[B");
    await tick();
    assert.deepEqual(screen(tty.out()).slice(1), ["    On this computer  start now · nothing to rent", "  › On my own server  needs SSH access"]);
    tty.type("\r");
    assert.deepEqual(await picked, { value: "server" });
    // What's left is what an answered prompt leaves, for ui.answered() to replace.
    assert.deepEqual(screen(tty.out()), ["  Where  2 of 2 · Enter to pick", "  › On my own server"]);
    assert.deepEqual(tty.rawModes, [true, false]);
    assert.ok(tty.out().endsWith("\x1b[?25h"), "the cursor is back");
  });

  it("keeps a question that starts with a blank line on one frame (the router's shape)", async () => {
    const tty = fakeTerminal();
    const options: SelectOption[] = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
    const picked = tty.prompter.select("\n  Which?\n  › ", options, 0);
    await tick();
    assert.deepEqual(screen(tty.out()), ["", "  Which?  1 of 2 · Enter to pick", "  › A", "    B"]);
    // ↓, ↓, ↑: the frame keeps its four rows (blank, question, two options) and the question
    // stays the second line, so no redraw leaves a blank line behind.
    for (const key of ["\x1b[B", "\x1b[B", "\x1b[A"]) {
      tty.type(key);
      await tick();
      const frame = screen(tty.out());
      assert.equal(frame.length, 4, "the frame keeps its rows");
      assert.match(frame[1]!, /^ {2}Which\?  \d of 2 · Enter to pick$/);
    }
    tty.type("\r");
    assert.deepEqual(await picked, { value: "b" });
    // The pick leaves the blank line and the question, with the answer on the first list row.
    assert.deepEqual(screen(tty.out()), ["", "  Which?  2 of 2 · Enter to pick", "  › B"]);
  });

  it("wraps around, takes j/k, and jumps to a typed number", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select(QUESTION, [...PLACES, { value: "third", label: "Third" }], 0);
    tty.type("\x1b[A"); // up from the first: the last
    await tick();
    assert.match(screen(tty.out())[3]!, /^ {2}› Third/);
    tty.type("j"); // down from the last: the first
    await tick();
    assert.match(screen(tty.out())[1]!, /^ {2}› On this computer/);
    tty.type("2");
    await tick();
    assert.match(screen(tty.out())[2]!, /^ {2}› On my own server/);
    tty.type("k\r");
    assert.deepEqual(await picked, { value: "local" });
  });

  it("starts on the preselected option", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select(QUESTION, PLACES, 1);
    await tick();
    assert.match(screen(tty.out())[2]!, /^ {2}› On my own server/);
    tty.type("\r");
    assert.deepEqual(await picked, { value: "server" });
  });

  for (const [name, key] of [["Esc", "\x1b"], ["Ctrl-C", "\x03"]] as const) {
    it(`cancels on ${name}, erasing itself and restoring the terminal`, async () => {
      const tty = fakeTerminal();
      const listeners = process.listenerCount("SIGINT");
      const picked = tty.prompter.select(QUESTION, PLACES, 0);
      await tick();
      assert.equal(process.listenerCount("SIGINT"), listeners + 1, "a stray SIGINT restores the terminal too");
      tty.type(key);
      await assert.rejects(picked, PromptCancelled);
      assert.deepEqual(screen(tty.out()), []);
      assert.deepEqual(tty.rawModes, [true, false]);
      assert.ok(tty.out().endsWith("\x1b[?25h"));
      assert.equal(process.listenerCount("SIGINT"), listeners, "no signal handler left behind");
    });
  }

  it("turns the last option into a text input, with Esc back to the list", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select("  Server\n  › ", SERVERS, 0);
    tty.type("2\r");
    await tick();
    assert.deepEqual(screen(tty.out()), [
      "  Server  2 of 2 · Enter to pick",
      "  Another server · Esc to go back",
      "  › ▏user@host[:port], e.g. root@203.0.113.10",
    ]);
    tty.type("\r"); // nothing typed: stays
    tty.type("\x1b"); // back to the list
    await tick();
    assert.match(screen(tty.out())[2]!, /^ {2}› Another server/);
    tty.type("\rroot@203.0.113.99");
    tty.type("\x7f7:2222");
    await tick();
    assert.equal(screen(tty.out())[2], "  › root@203.0.113.97:2222▏");
    tty.type("\r");
    assert.deepEqual(await picked, { value: "another", text: "root@203.0.113.97:2222" });
    assert.deepEqual(screen(tty.out()), ["  Server  2 of 2 · Enter to pick", "  › root@203.0.113.97:2222"]);
  });

  it("keeps each line within the terminal's width", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select(QUESTION, [{ value: "a", label: "A", detail: "x".repeat(200) }], 0);
    await tick();
    for (const line of screen(tty.out())) assert.ok(line.length < 80, line);
    tty.type("\r");
    await picked;
  });

  it("splits terminal input into keys", () => {
    assert.deepEqual(parseKeys("\x1b[A\x1bOBj\r"), ["up", "down", { text: "j" }, "enter"]);
    assert.deepEqual(parseKeys("ab\x7f\x15\x1b\x03"), [{ text: "ab" }, "backspace", "clear", "escape", "cancel"]);
  });
});

describe("right after another program closes (settleMs)", () => {
  it("drops keys typed ahead and the terminal's late replies; then takes the answer", async () => {
    const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
    input.isTTY = true;
    input.setRawMode = () => input;
    const output = new Writable({ write(_chunk, _encoding, done) { done(); } }) as Writable & { columns?: number };
    const prompter = new TtyPrompter({ open: () => ({ input, output, close: () => {} }), color: false, env: {}, settleMs: 40 });
    const picked = prompter.select(QUESTION, PLACES, 0);
    input.write("\r");
    input.write("\x1b]11;rgb:0000/0000/0000\x1b\\");
    await new Promise((resolve) => setTimeout(resolve, 80));
    input.write("\x1b[B\r");
    assert.deepEqual(await picked, { value: "server" }, "the early Enter didn't pick the default");
  });

  it("skips a terminal's OSC reply instead of reading it as Esc", () => {
    assert.deepEqual(parseKeys("\x1b]11;rgb:0000/0000/0000\x07\r"), ["enter"]);
    assert.deepEqual(parseKeys("\x1b]11;rgb:1/2/3\x1b\\j"), [{ text: "j" }]);
  });
});

describe("select without a terminal that does raw mode", () => {
  it("falls back to the numbered prompt", async () => {
    const tty = fakeTerminal(false);
    const picked = tty.prompter.select(QUESTION, PLACES, 0);
    await waitFor(() => tty.out().includes("›"));
    assert.match(tty.out(), /1 {2}On this computer {3}start now · nothing to rent\n {2}2 {2}On my own server {3}needs SSH access/);
    assert.match(tty.out(), / {2}Where {2}1 or 2 · Enter for 1\n {2}› /);
    tty.type("2\n");
    assert.deepEqual(await picked, { value: "server" });
  });

  it("takes Enter for the preselected one, and an address typed straight in", async () => {
    const preselected = fakeTerminal(false);
    const first = preselected.prompter.select(QUESTION, PLACES, 1);
    await waitFor(() => preselected.out().includes("›"));
    assert.match(preselected.out(), /Enter for 2/);
    preselected.type("\n");
    assert.deepEqual(await first, { value: "server" });

    const typed = fakeTerminal(false);
    const server = typed.prompter.select("  Server\n  › ", SERVERS, 0);
    await waitFor(() => typed.out().includes("›"));
    assert.match(typed.out(), /1 or 2, or user@host\[:port\] · Enter for 1/);
    typed.type("root@203.0.113.10\n");
    assert.deepEqual(await server, { value: "another", text: "root@203.0.113.10" });
  });

  it("asks the input option's own prompt when it's picked by number", async () => {
    const tty = fakeTerminal(false);
    const picked = tty.prompter.select("  Server\n  › ", SERVERS, 0);
    await waitFor(() => tty.out().includes("›"));
    tty.type("2\n");
    await waitFor(() => tty.out().includes("Server address"));
    tty.type("me@host:2222\n");
    assert.deepEqual(await picked, { value: "another", text: "me@host:2222" });
  });
});

describe("ScriptedPrompter.select", () => {
  it("answers by number, value, label, or Enter for the preselected one", async () => {
    assert.deepEqual(await new ScriptedPrompter({ Where: "2" }).select("Where", PLACES), { value: "server" });
    assert.deepEqual(await new ScriptedPrompter({ Where: "local" }).select("Where", PLACES), { value: "local" });
    assert.deepEqual(await new ScriptedPrompter({ Where: "On my own server" }).select("Where", PLACES), { value: "server" });
    assert.deepEqual(await new ScriptedPrompter({ Where: "" }).select("Where", PLACES, 1), { value: "server" });
    await assert.rejects(new ScriptedPrompter({ Where: "9" }).select("Where", PLACES), /no option "9"/);
  });

  it("asks an input option's prompt, or takes the text directly", async () => {
    const prompter = new ScriptedPrompter({ "Server address": "me@host", Server: "2" });
    assert.deepEqual(await prompter.select("  Server\n  › ", SERVERS), { value: "another", text: "me@host" });
    assert.deepEqual(prompter.asked, ["  Server\n  › ", "  Server address\n  › "]);
    assert.deepEqual(await new ScriptedPrompter({ Server: "root@x" }).select("Server", SERVERS), { value: "another", text: "root@x" });
  });
});

describe("TtyPrompter.edit", () => {
  const ASK = "  Work email  from your GitHub sign-in, Enter to keep\n  › ";

  it("starts with the prefill; Enter keeps it and leaves the answered prompt", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.edit(ASK, "maya@acme.ai");
    await waitFor(() => t.out().includes("maya@acme.ai"));
    assert.deepEqual(screen(t.out()), ["  Work email  from your GitHub sign-in, Enter to keep", "  › maya@acme.ai▏"]);
    t.type("\r");
    assert.equal(await answer, "maya@acme.ai");
    assert.deepEqual(screen(t.out()), ["  Work email  from your GitHub sign-in, Enter to keep", "  › maya@acme.ai"]);
    assert.deepEqual(t.rawModes, [true, false]);
  });

  it("edits the prefill: Backspace, Ctrl-U and typing", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.edit(ASK, "8× B300");
    await waitFor(() => t.out().includes("B300"));
    t.type("\x7f\x7f\x7f\x7fH100");
    await tick();
    t.type("\x15sam@x.io\r");
    assert.equal(await answer, "sam@x.io");
  });

  it("Esc returns null and erases the question", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.edit(ASK, "maya@acme.ai");
    await waitFor(() => t.out().includes("maya@acme.ai"));
    t.type("\x1b");
    assert.equal(await answer, null);
    assert.deepEqual(screen(t.out()), []);
  });

  it("Ctrl-C cancels", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.edit(ASK, "");
    await waitFor(() => t.out().includes("›"));
    t.type("\x03");
    await assert.rejects(answer, PromptCancelled);
  });

  it("without a raw terminal: a plain line, Enter on nothing keeps the prefill", async () => {
    const t = fakeTerminal(false);
    const answer = t.prompter.edit(ASK, "maya@acme.ai");
    t.type("\n");
    assert.equal(await answer, "maya@acme.ai");
  });

  it("ScriptedPrompter: \"<esc>\" goes back, \"\" keeps the prefill", async () => {
    const scripted = new ScriptedPrompter({ Email: "", Company: "<esc>" });
    assert.equal(await scripted.edit("Email", "a@b.co"), "a@b.co");
    assert.equal(await scripted.edit("Company", ""), null);
  });
});

describe("select: an accent and notes below the label", () => {
  const ENGINES: SelectOption[] = [
    { value: "first", label: "First engine", accent: "(an accent)", detail: "a note under the label · recommended", detailBelow: true },
    { value: "open-source", label: "Open-source engine (vLLM)", detail: "free · starts now · what most providers run", detailBelow: true },
  ];

  it("draws each option on two lines with a blank line between, and moves the cursor", async () => {
    const t = fakeTerminal();
    const picked = t.prompter.select("  How should this GPU serve glm-flash?\n  › ", ENGINES, 1);
    await waitFor(() => t.out().includes("what most providers run"));
    assert.deepEqual(screen(t.out()), [
      "  How should this GPU serve glm-flash?  2 of 2 · Enter to pick",
      "    First engine (an accent)",
      "    a note under the label · recommended",
      "",
      "  › Open-source engine (vLLM)",
      "    free · starts now · what most providers run",
    ]);
    t.type("\x1b[A\r");
    assert.deepEqual(await picked, { value: "first" });
    assert.deepEqual(screen(t.out()), ["  How should this GPU serve glm-flash?  1 of 2 · Enter to pick", "  › First engine"]);
  });

  it("the numbered fallback shows the accent and the note under the label", async () => {
    const t = fakeTerminal(false);
    const picked = t.prompter.select("  How should this GPU serve glm-flash?\n  › ", ENGINES);
    t.type("\n");
    assert.deepEqual(await picked, { value: "first" });
    assert.match(t.out(), /1  First engine \(an accent\)\n     a note under the label/);
  });
});

describe("select: section headings", () => {
  it("draws each heading over its section, notes aligned within it, and ↑/↓ skips the headings", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select(QUESTION, SECTIONS, 0);
    await tick();
    assert.deepEqual(screen(tty.out()), [
      "  Where  1 of 3 · Enter to pick",
      "",
      "  Use our coding agent",
      "  › Autopilot — recommended  (downloads when picked)",
      "",
      "  I also found these on your computer",
      "    Claude Code  claude",
      "    OpenCode     opencode",
    ]);
    tty.type("\x1b[B");
    await tick();
    assert.equal(screen(tty.out())[6], "  › Claude Code  claude");
    tty.type("\r");
    assert.deepEqual(await picked, { value: "a" });
  });

  it("shows the headings in the numbered fallback too, numbering only the options", async () => {
    const tty = fakeTerminal(false);
    const picked = tty.prompter.select(QUESTION, SECTIONS, 0);
    await waitFor(() => tty.out().includes("›"));
    assert.match(tty.out(), /^ {2}Use our coding agent\n {2}1 {2}Autopilot — recommended {3}\(downloads when picked\)\n\n {2}I also found these on your computer\n {2}2 {2}Claude Code {3}claude\n {2}3 {2}OpenCode {6}opencode/);
    tty.type("3\n");
    assert.deepEqual(await picked, { value: "b" });
  });
});

describe("select: the current row is obvious", () => {
  /** The one line of `output` wrapped in inverse video, with ANSI stripped. */
  const bar = (output: string) => output.split("\n").find((line) => line.includes("\x1b[7m"))!.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();

  it("with colour, exactly one row is inverse video: the current one", async () => {
    const tty = fakeTerminal(true, true);
    const picked = tty.prompter.select(QUESTION, PLACES, 0);
    await tick();
    const first = tty.out();
    assert.equal((first.match(/\x1b\[7m/g) ?? []).length, 1, "one bar");
    assert.equal(bar(first), "  › On this computer  start now · nothing to rent");
    const before = first.length;
    tty.type("\x1b[B");
    await tick();
    const next = tty.out().slice(before);
    assert.equal((next.match(/\x1b\[7m/g) ?? []).length, 1, "one bar after ↓");
    assert.equal(bar(next), "  › On my own server  needs SSH access");
    tty.type("\r");
    assert.deepEqual(await picked, { value: "server" });
  });

  it("the header counts the cursor: 1 of 2, 2 of 2, and back", async () => {
    const tty = fakeTerminal();
    const picked = tty.prompter.select(QUESTION, PLACES, 0);
    await tick();
    assert.equal(screen(tty.out())[0], "  Where  1 of 2 · Enter to pick");
    tty.type("\x1b[B");
    await tick();
    assert.equal(screen(tty.out())[0], "  Where  2 of 2 · Enter to pick");
    tty.type("\x1b[A");
    await tick();
    assert.equal(screen(tty.out())[0], "  Where  1 of 2 · Enter to pick");
    tty.type("\r");
    await picked;
  });

  it("headings are dim, and ↑/↓ and digits skip them", async () => {
    const tty = fakeTerminal(true, true);
    const picked = tty.prompter.select(QUESTION, SECTIONS, 0);
    await tick();
    assert.match(tty.out(), /\x1b\[2mUse our coding agent\x1b\[22m/);
    assert.match(tty.out(), /\x1b\[2mI also found these on your computer\x1b\[22m/);
    assert.doesNotMatch(tty.out(), /\x1b\[1mUse our coding agent/);
    // ↓ goes to the first option under the next heading, not the heading itself.
    tty.type("\x1b[B");
    await tick();
    assert.equal(screen(tty.out())[0], "  Where  2 of 3 · Enter to pick");
    assert.match(screen(tty.out())[6]!, /^ {2}› Claude Code/);
    // ↑ from the first wraps to the last option.
    tty.type("\x1b[A\x1b[A");
    await tick();
    assert.equal(screen(tty.out())[0], "  Where  3 of 3 · Enter to pick");
    assert.match(screen(tty.out())[7]!, /^ {2}› OpenCode/);
    // A digit jumps to an option, never a heading.
    tty.type("2");
    await tick();
    assert.equal(screen(tty.out())[0], "  Where  2 of 3 · Enter to pick");
    assert.match(screen(tty.out())[6]!, /^ {2}› Claude Code/);
    tty.type("\r");
    assert.deepEqual(await picked, { value: "a" });
  });

  const INLINE: SelectOption[] = [
    { value: "box", label: "box" },
    { value: "another", label: "Another server", input: { prompt: "  Server address\n  › ", placeholder: "user@host", inline: true } },
  ];

  it("an inline input row keeps the caret outside the inverse bar", async () => {
    const tty = fakeTerminal(true, true);
    const picked = tty.prompter.select("  Server\n  › ", INLINE, 1);
    await tick();
    // The inverse bar covers only the marker; the caret (an inverse space) starts right after it.
    assert.match(tty.out(), /\x1b\[7m  \x1b\[36m›\x1b\[39m \x1b\[27m\x1b\[7m \x1b\[27m/);
    // The placeholder follows the caret, outside the bar too.
    assert.match(tty.out(), /\x1b\[27m\x1b\[7m \x1b\[27m\x1b\[2muser@host/);
    tty.type("\x1b");
    await assert.rejects(picked, PromptCancelled);
  });

  it("typing in an inline input row shows the text and caret outside the bar, and Enter answers", async () => {
    const tty = fakeTerminal(true, true);
    const picked = tty.prompter.select("  Server\n  › ", INLINE, 1);
    await tick();
    const before = tty.out().length;
    tty.type("x");
    await tick();
    const next = tty.out().slice(before);
    assert.match(next, /\x1b\[7m  \x1b\[36m›\x1b\[39m \x1b\[27mx\x1b\[7m \x1b\[27m/);
    tty.type("\r");
    assert.deepEqual(await picked, { value: "another", text: "x" });
  });
});
