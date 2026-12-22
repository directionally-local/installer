import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { foldCohorts, foldTopCounts, requestAgent } from "../src/agent-picks.js";
import { toolLabel, toolName } from "../src/tool-keys.js";

/**
 * Which coding agent a request counts under (agent-picks.ts requestAgent), and the per-sign-up
 * table's folding: real agents keep their names, libraries and "nothing" become "other".
 */

const agent = (headers: Record<string, string>, tool = true) => requestAgent({ tool, headers: new Headers(headers) });

describe("requestAgent", () => {
  it("names an old Autopilot build from its User-Agent", () => {
    assert.equal(agent({ "user-agent": "autopilot/3.37.4" }), "autopilot");
    assert.equal(agent({ "user-agent": "Autopilot/3.37.4" }), "autopilot");
  });

  it("names a bare undici client as node, an unknown client as other, and ai-sdk as ai-sdk", () => {
    assert.equal(agent({ "user-agent": "undici" }), "node");
    assert.equal(agent({ "user-agent": "Go-http-client/1.1" }), "other");
    assert.equal(agent({ "user-agent": "ai-sdk/4.0" }), "ai-sdk");
  });

  it("names ZCode from the x-title header", () => {
    assert.equal(agent({ "x-title": "ZCode" }), "zcode");
    assert.equal(agent({ "x-title": "ZCode", "user-agent": "undici" }), "zcode");
  });

  it("counts a claude/ User-Agent as claude-code", () => {
    assert.equal(agent({ "user-agent": "claude/1.2.3" }), "claude-code");
    assert.equal(toolName(new Headers({ "user-agent": "claude/1.2.3" })), "claude");
  });

  it("names the common other/<token> clients and leaves browsers and HTTP libraries as other", () => {
    assert.equal(agent({ "x-title": "hermes-agent" }), "hermes");
    assert.equal(agent({ "x-title": "Hermes Agent" }), "hermes");
    assert.equal(agent({ "x-title": "workbuddy" }), "workbuddy");
    assert.equal(agent({ "x-title": "axonhub" }), "axonhub");
    assert.equal(agent({ "x-title": "manescode" }), "manescode");
    assert.equal(agent({ "x-title": "pi" }), "pi");
    assert.equal(agent({ "x-title": "omp" }), "omp");
    assert.equal(agent({ "x-title": "ai-sdk" }), "ai-sdk");
    // Browsers stay other: a Mozilla/5.0 title or User-Agent is not a coding agent.
    assert.equal(agent({ "x-title": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" }), "other");
    assert.equal(agent({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" }), "other");
    // HTTP libraries stay other too.
    assert.equal(agent({ "user-agent": "Go-http-client/1.1" }), "other");
    assert.equal(toolLabel(new Headers({ "x-title": "Hermes Agent" })), "hermes");
  });
});

describe("foldCohorts", () => {
  it("keeps real agent names by name and folds libraries into other", () => {
    const rows = foldCohorts([
      { week: "2026-11-02", agent: "zcode", signups: 3, eligible: 2, retained: 1 },
      { week: "2026-11-02", agent: "autopilot", signups: 2, eligible: 2, retained: 1 },
      { week: "2026-11-02", agent: "other", signups: 1, eligible: 1, retained: 0 },
      { week: "2026-11-02", agent: "node", signups: 1, eligible: 1, retained: 0 },
      { week: "2026-11-02", agent: "ai-sdk", signups: 1, eligible: 1, retained: 0 },
    ]);
    assert.deepEqual(rows.map((row) => row.agent), ["zcode", "autopilot", "other"]);
    assert.deepEqual(rows.find((row) => row.agent === "other"), { week: "2026-11-02", agent: "other", signups: 3, eligible: 3, retained: 0 });
  });

  it("folds only beyond the top five, per week", () => {
    const week = "2026-11-02";
    const rows = foldCohorts(["a", "b", "c", "d", "e", "f", "g"].map((name, i) => ({ week, agent: name, signups: 10 - i, eligible: 10 - i, retained: 0 })));
    assert.deepEqual(rows.map((row) => row.agent), ["a", "b", "c", "d", "e", "other"]);
    assert.equal(rows.at(-1)!.signups, 9);
  });
});

describe("foldTopCounts (the sign-up week's source and agent tables)", () => {
  const rows = (counts: Record<string, number>, name: string) => foldTopCounts(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])), name);

  it("keeps five rows and folds the rest into one other row", () => {
    const out = rows({ a: 6, b: 5, c: 4, d: 3, e: 2, f: 1, g: 1 }, "source");
    assert.deepEqual(out, [{ source: "a", people: 6 }, { source: "b", people: 5 }, { source: "c", people: 4 }, { source: "d", people: 3 }, { source: "e", people: 2 }, { source: "other", people: 2 }]);
  });

  it("adds the fold to a key already named other instead of writing a second other row", () => {
    // Too many names for five rows, so something folds, and a real "other" source is present.
    const out = rows({ blog: 9, x: 8, ph: 7, gh: 6, hn: 5, other: 2, reddit: 1 }, "source");
    assert.equal(out.filter((row) => row.source === "other").length, 1);
    assert.deepEqual(out.filter((row) => row.source === "other")[0], { source: "other", people: 3 });
  });

  it("writes no other row when nothing needs folding", () => {
    assert.deepEqual(rows({ blog: 2, direct: 1 }, "source"), [{ source: "blog", people: 2 }, { source: "direct", people: 1 }]);
  });
});
