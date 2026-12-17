import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { main } from "../cli.js";
import {
  CONTEXT_LIMIT,
  DEFAULT_MODEL,
  LIMIT_ERROR_TYPES,
  MARKER,
  MODEL_NAME,
  PLUGIN_FILE,
  PLUGIN_ID,
  PROVIDER_ID,
  installOpencodeHook,
  opencodeHookCommand,
  opencodeLimitPlugin,
  opencodePluginPath,
  opencodePluginsDir,
  removeOpencodeHook,
  removeOpencodePluginQuietly,
} from "./opencode-hook.js";

let root: string;
let file: string;
let keyFile: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dl-oc-hook-"));
  file = join(root, ".config", "opencode", "plugins", PLUGIN_FILE);
  keyFile = join(root, ".config", "directionallylocal", "dl-key.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function signedIn() {
  await mkdir(join(root, ".config", "directionallylocal"), { recursive: true });
  await writeFile(keyFile, JSON.stringify({ version: 1, key: "dl_sk_test", baseUrl: "https://api.dl.new", plan: null, savedAt: "2026-12-17T00:00:00.000Z" }));
}

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => { out += t; }, err: (t: string) => { err += t; } }, out: () => out, err: () => err };
}

describe("dl opencode hook: paths", () => {
  it("uses $XDG_CONFIG_HOME/opencode/plugins, else ~/.config/opencode/plugins", () => {
    assert.equal(opencodePluginsDir({ XDG_CONFIG_HOME: "/x" }, "/home/u"), "/x/opencode/plugins");
    assert.equal(opencodePluginsDir({}, "/home/u"), "/home/u/.config/opencode/plugins");
    assert.equal(opencodePluginPath({ XDG_CONFIG_HOME: "/x" }, "/home/u"), `/x/opencode/plugins/${PLUGIN_FILE}`);
  });
});

describe("dl opencode hook: the plugin source", () => {
  it("is a marked OpenCode 2 plugin that registers dl and switches on a limit, with no key inside", () => {
    const source = opencodeLimitPlugin();
    assert.equal(source.split("\n")[0], MARKER);
    assert.match(source, /from "@opencode\/plugin"/);
    assert.match(source, new RegExp(`id: ${JSON.stringify(PLUGIN_ID)}`));
    assert.match(source, /ctx\.provider\.transform/);
    assert.match(source, /editor\.get\(providerID\)/);
    assert.match(source, /"@opencode\/ai\/providers\/openai-compatible"/);
    assert.match(source, /ctx\.session\.hook\("retry"/);
    assert.match(source, /ctx\.session\.switchModel/);
    assert.match(source, /event\.decision = \{ retry: true, delay: 300 \}/);
    assert.match(source, new RegExp(JSON.stringify(DEFAULT_MODEL).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(source, new RegExp(JSON.stringify(MODEL_NAME).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(source, new RegExp(`limit: \\{ context: ${CONTEXT_LIMIT}, output: 65536 \\}`));
    assert.match(source, new RegExp(JSON.stringify(PROVIDER_ID)));
    for (const type of LIMIT_ERROR_TYPES) assert.match(source, new RegExp(type.replace(/[.]/g, "\\.")));
    // The key is read at OpenCode start from dl's own key file; no key value is written here.
    assert.match(source, /directionallylocal", "dl-key\.json"/);
    assert.match(source, /apiKey: saved\.key/);
  });
});

describe("dl opencode hook install/remove", () => {
  it("asks, writes the plugin, and a second install changes nothing", async () => {
    await signedIn();
    const cap = capture();
    const questions: string[] = [];
    const code = await installOpencodeHook({ io: cap.io, file, keyFile, confirm: async (q) => { questions.push(q); return true; } });
    assert.equal(code, 0);
    assert.equal(questions.length, 1);
    assert.match(questions[0]!, /Add it\?/);
    assert.match(cap.out(), /Added/);
    assert.equal(await readFile(file, "utf8"), opencodeLimitPlugin());
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const again = capture();
    assert.equal(await installOpencodeHook({ io: again.io, file, keyFile, confirm: async () => true }), 0);
    assert.match(again.out(), /already/);
  });

  it("changes nothing without a yes, or without a terminal to ask on", async () => {
    await signedIn();
    const no = capture();
    assert.equal(await installOpencodeHook({ io: no.io, file, keyFile, confirm: async () => false }), 0);
    assert.match(no.out(), /Not added/);
    await assert.rejects(stat(file));

    const tty = capture();
    assert.equal(await installOpencodeHook({ io: tty.io, file, keyFile }), 1);
    assert.match(tty.err(), /run this in a terminal/);
    await assert.rejects(stat(file));
  });

  it("refuses when dl isn't signed in on this computer", async () => {
    const cap = capture();
    assert.equal(await installOpencodeHook({ io: cap.io, file, keyFile, confirm: async () => true }), 1);
    assert.match(cap.err(), /dl login/);
    await assert.rejects(stat(file));
  });

  it("leaves a file it didn't write alone, on install and on remove", async () => {
    await signedIn();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "export default {}\n");
    const inst = capture();
    assert.equal(await installOpencodeHook({ io: inst.io, file, keyFile, confirm: async () => true }), 1);
    assert.match(inst.err(), /wasn't written by dl/);
    const rem = capture();
    assert.equal(await removeOpencodeHook({ io: rem.io, file, keyFile }), 1);
    assert.match(rem.err(), /wasn't written by dl/);
    assert.equal(await readFile(file, "utf8"), "export default {}\n");
  });

  it("removes dl's plugin and says so when there's nothing to remove", async () => {
    await signedIn();
    await installOpencodeHook({ io: capture().io, file, keyFile, confirm: async () => true });
    const cap = capture();
    assert.equal(await removeOpencodeHook({ io: cap.io, file, keyFile }), 0);
    assert.match(cap.out(), /Removed dl's OpenCode plugin/);
    await assert.rejects(stat(file));
    const again = capture();
    assert.equal(await removeOpencodeHook({ io: again.io, file, keyFile }), 0);
    assert.match(again.out(), /nothing to remove/);
  });

  it("removes quietly only when the file is dl's", async () => {
    await signedIn();
    await installOpencodeHook({ io: capture().io, file, keyFile, confirm: async () => true });
    assert.equal(await removeOpencodePluginQuietly(file), true);
    assert.equal(await removeOpencodePluginQuietly(file), false);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "// someone else's plugin\n");
    assert.equal(await removeOpencodePluginQuietly(file), false);
    assert.equal(await readFile(file, "utf8"), "// someone else's plugin\n");
  });

  it("prints usage for anything else", async () => {
    const cap = capture();
    assert.equal(await opencodeHookCommand(["nope"], { io: cap.io, file }), 2);
    assert.match(cap.err(), /Usage: dl opencode hook install/);
  });
});

describe("dl opencode hook: cli", () => {
  it("`dl opencode hook` reaches the hook command, not the OpenCode binary", async () => {
    const cap = capture();
    const code = await main(["opencode", "hook", "nope"], cap.io, { terminal: false, recordAgentUse: async () => undefined });
    assert.equal(code, 2);
    assert.match(cap.err(), /Usage: dl opencode hook install/);
  });
});
