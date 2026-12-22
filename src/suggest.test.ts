import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { main } from "./cli.js";
import { suggestCommand, unknownCommandText } from "./suggest.js";

describe("a mistyped command", () => {
  it("names the command it's closest to", () => {
    for (const [typed, command] of [["clade", "claude"], ["cluade", "claude"], ["Claude", "claude"], ["opncode", "opencode"], ["usgae", "usage"], ["satus", "status"], ["curser", "cursor"], ["clines", "cline hook"], ["cline", "cline hook"]] as const) {
      assert.equal(suggestCommand(typed), command, typed);
    }
  });

  it("guesses nothing when no command is close", () => {
    for (const typed of ["launch", "deploy", "xy", "x".repeat(5000)]) assert.equal(suggestCommand(typed), undefined, typed.slice(0, 20));
    assert.equal(unknownCommandText("launch"), 'Unknown command "launch".\nRun dl --help for all commands.\n');
  });

  it("never suggests a command that starts with another letter", () => {
    assert.equal(suggestCommand("install"), undefined, "not uninstall, its opposite");
    assert.notEqual(suggestCommand("api"), "pi");
  });

  it("dl prints two lines, not the whole help, and exits 2", async () => {
    let out = "";
    let err = "";
    assert.equal(await main(["clade"], { out: (text) => { out += text; }, err: (text) => { err += text; } }), 2);
    assert.equal(out, "");
    assert.equal(err, 'Unknown command "clade". Did you mean dl claude?\nRun dl --help for all commands.\n');
  });
});
