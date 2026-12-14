import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { autoUpdate, autoUpdateStateFile, PERMISSION_BACKOFF_MS, type AutoUpdateDeps } from "./self-update.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

const dirs: string[] = [];
function stateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "dl-auto-update-"));
  dirs.push(dir);
  return join(dir, "auto-update.json");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capture() {
  let out = "";
  let err = "";
  return { out: (text: string) => { out += text; }, err: (text: string) => { err += text; }, color: false, text: () => out + err };
}

function harness(overrides: Partial<AutoUpdateDeps> = {}) {
  const io = capture();
  let latestCalls = 0;
  let installCalls = 0;
  const deps: AutoUpdateDeps = {
    current: "0.16.0",
    latest: async () => { latestCalls++; return "0.16.0"; },
    install: async () => { installCalls++; return { code: 0, output: [] }; },
    io,
    now: () => NOW,
    stateFile: stateFile(),
    env: {},
    ...overrides,
  };
  return { io, deps, latestCalls: () => latestCalls, installCalls: () => installCalls };
}

function writeState(path: string, state: unknown): void {
  writeFileSync(path, typeof state === "string" ? state : JSON.stringify(state));
}

describe("autoUpdate", () => {
  it("does nothing when DL_NO_AUTO_UPDATE=1", async () => {
    const h = harness({ env: { DL_NO_AUTO_UPDATE: "1" } });
    assert.equal(await autoUpdate(h.deps), "skipped");
    assert.equal(h.latestCalls(), 0);
  });

  it("does nothing in CI", async () => {
    const h = harness({ env: { CI: "true" } });
    assert.equal(await autoUpdate(h.deps), "skipped");
    assert.equal(h.latestCalls(), 0);
  });

  it("skips a check made less than a day ago without asking npm", async () => {
    const h = harness();
    writeState(h.deps.stateFile!, { checkedAt: NOW - 1000, latest: "0.17.0" });
    assert.equal(await autoUpdate(h.deps), "skipped");
    assert.equal(h.latestCalls(), 0);
  });

  it("asks npm again when the last check is a day old", async () => {
    const h = harness();
    writeState(h.deps.stateFile!, { checkedAt: NOW - DAY - 1, latest: "0.16.0" });
    assert.equal(await autoUpdate(h.deps), "current");
    assert.equal(h.latestCalls(), 1);
  });

  it("writes the state and returns current when dl is up to date", async () => {
    const h = harness();
    assert.equal(await autoUpdate(h.deps), "current");
    assert.equal(h.installCalls(), 0);
    assert.deepEqual(JSON.parse(readFileSync(h.deps.stateFile!, "utf8")), { checkedAt: NOW, latest: "0.16.0" });
  });

  it("installs a newer dl and returns updated", async () => {
    const h = harness({ latest: async () => "0.17.0" });
    assert.equal(await autoUpdate(h.deps), "updated");
    assert.equal(h.installCalls(), 1);
    assert.deepEqual(JSON.parse(readFileSync(h.deps.stateFile!, "utf8")), { checkedAt: NOW, latest: "0.17.0" });
  });

  it("returns failed when the install fails, without throwing", async () => {
    const h = harness({ latest: async () => "0.17.0", install: async () => ({ code: 1, output: [] }) });
    assert.equal(await autoUpdate(h.deps), "failed");
  });

  it("leaves a permission failure alone for a week", async () => {
    const h = harness({ latest: async () => "0.17.0", install: async () => ({ code: 1, output: ["npm ERR! code EACCES"] }) });
    assert.equal(await autoUpdate(h.deps), "failed");
    assert.deepEqual(JSON.parse(readFileSync(h.deps.stateFile!, "utf8")), { checkedAt: NOW, latest: "0.17.0", failedUntil: NOW + PERMISSION_BACKOFF_MS });
    // Six days later: still skipped, and npm isn't asked.
    let calls = 0;
    assert.equal(await autoUpdate({ ...h.deps, now: () => NOW + 6 * DAY, latest: async () => { calls++; return "0.17.0"; } }), "skipped");
    assert.equal(calls, 0);
    // Seven days later: tried again.
    assert.equal(await autoUpdate({ ...h.deps, now: () => NOW + 7 * DAY, latest: async () => { calls++; return "0.17.0"; }, install: async () => ({ code: 0, output: [] }) }), "updated");
    assert.equal(calls, 1);
  });

  it("keeps the 24-hour rule for an ordinary failure", async () => {
    const h = harness({ latest: async () => "0.17.0", install: async () => ({ code: 1, output: ["npm ERR! network"] }) });
    assert.equal(await autoUpdate(h.deps), "failed");
    assert.deepEqual(JSON.parse(readFileSync(h.deps.stateFile!, "utf8")), { checkedAt: NOW, latest: "0.17.0" });
  });

  it("doesn't treat CI=false or CI=0 as CI", async () => {
    for (const value of ["false", "0", " FALSE "]) {
      const h = harness({ env: { CI: value } });
      assert.equal(await autoUpdate(h.deps), "current");
      assert.equal(h.latestCalls(), 1);
    }
  });

  it("doesn't treat DL_NO_AUTO_UPDATE=0 as off", async () => {
    const h = harness({ env: { DL_NO_AUTO_UPDATE: "0" } });
    assert.equal(await autoUpdate(h.deps), "current");
    assert.equal(h.latestCalls(), 1);
  });

  it("skips while another launch holds a fresh install lock", async () => {
    const h = harness({ latest: async () => "0.17.0" });
    writeFileSync(`${h.deps.stateFile!}.lock`, "");
    assert.equal(await autoUpdate(h.deps), "skipped");
    assert.equal(h.installCalls(), 0);
  });

  it("takes over a lock older than ten minutes", async () => {
    const h = harness({ latest: async () => "0.17.0" });
    const lock = `${h.deps.stateFile!}.lock`;
    writeFileSync(lock, "");
    const old = (NOW - 11 * 60 * 1000) / 1000;
    utimesSync(lock, old, old);
    assert.equal(await autoUpdate(h.deps), "updated");
    assert.equal(h.installCalls(), 1);
    assert.equal(existsSync(lock), false);
  });

  it("treats a corrupt state file as stale", async () => {
    const h = harness();
    writeState(h.deps.stateFile!, "not json");
    assert.equal(await autoUpdate(h.deps), "current");
    assert.equal(h.latestCalls(), 1);
  });

  it("remembers a failed check, so the timeout isn't paid on every launch", async () => {
    let calls = 0;
    const h = harness({ latest: async () => { calls++; throw new Error("offline"); } });
    assert.equal(await autoUpdate(h.deps), "failed");
    assert.equal(calls, 1);
    // A second run within 24 hours, with a check that would work now: no npm request either way.
    assert.equal(await autoUpdate({ ...h.deps, latest: async () => { calls++; return "0.17.0"; } }), "skipped");
    assert.equal(calls, 1);
  });

  it("keeps the last known version across a failed check", async () => {
    const h = harness({ latest: async () => { throw new Error("offline"); } });
    writeState(h.deps.stateFile!, { checkedAt: NOW - DAY - 1, latest: "0.16.5" });
    assert.equal(await autoUpdate(h.deps), "failed");
    assert.deepEqual(JSON.parse(readFileSync(h.deps.stateFile!, "utf8")), { checkedAt: NOW, latest: "0.16.5" });
  });

  it("keeps the state under XDG_CONFIG_HOME", () => {
    assert.equal(autoUpdateStateFile({ XDG_CONFIG_HOME: "/tmp/config" }), join("/tmp/config", "dl", "auto-update.json"));
  });
});
