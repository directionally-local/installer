import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { main } from "../cli.js";
import { dlVersion } from "../versions.js";
import {
  CONTEXT_LIMIT,
  DEFAULT_MODEL,
  EXTENSION_FILE,
  LIMIT_LINE,
  LIMIT_STATUSES,
  MARKER,
  MAX_TOKENS,
  MODEL_NAME,
  PROVIDER_ID,
  installPiHook,
  piExtensionIsOurs,
  piExtensionPath,
  piExtensionsDir,
  piHookCommand,
  piLimitExtension,
  removePiExtensionQuietly,
  removePiHook,
} from "./pi-hook.js";

let root: string;
let file: string;
let keyFile: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dl-pi-hook-"));
  file = join(root, ".pi", "agent", "extensions", EXTENSION_FILE);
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("dl pi hook: paths", () => {
  it("uses $PI_CODING_AGENT_DIR/extensions, else ~/.pi/agent/extensions", () => {
    assert.equal(piExtensionsDir({ PI_CODING_AGENT_DIR: "/x" }, "/home/u"), "/x/extensions");
    assert.equal(piExtensionsDir({}, "/home/u"), "/home/u/.pi/agent/extensions");
    assert.equal(piExtensionPath({}, "/home/u"), `/home/u/.pi/agent/extensions/${EXTENSION_FILE}`);
    assert.equal(piExtensionPath({ PI_CODING_AGENT_DIR: "/x" }, "/home/u"), `/x/extensions/${EXTENSION_FILE}`);
    assert.equal(EXTENSION_FILE, "dl-limit-switch.ts");
  });

  it("recognises only a file that starts with the marker", async () => {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, `${MARKER}\nexport default {}\n`);
    assert.equal(piExtensionIsOurs(file), true);
    await writeFile(file, "// someone else's extension\n");
    assert.equal(piExtensionIsOurs(file), false);
    assert.equal(piExtensionIsOurs(join(root, "missing.ts")), false);
  });
});

describe("dl pi hook: the extension source", () => {
  it("is a marked Pi extension that registers dl and switches on a limit, with no key inside", () => {
    const source = piLimitExtension();
    assert.equal(source.split("\n")[0], MARKER);
    assert.match(source, /export default function \(pi\)/);
    assert.match(source, /pi\.registerProvider/);
    assert.match(source, /ctx\.modelRegistry\.getProvider\(PROVIDER_ID\)/);
    assert.match(source, /pi\.on\("after_provider_response"/);
    assert.match(source, new RegExp(`const LIMIT_STATUSES = \\[${LIMIT_STATUSES.join(", ")}\\]`));
    assert.match(source, /ctx\.modelRegistry\.find\(PROVIDER_ID, MODEL_ID\)/);
    assert.match(source, /pi\.setModel\(model\)/);
    assert.match(source, new RegExp(escapeRegExp(JSON.stringify(LIMIT_LINE))));
    assert.match(source, new RegExp(escapeRegExp(JSON.stringify(DEFAULT_MODEL))));
    assert.match(source, new RegExp(escapeRegExp(JSON.stringify(MODEL_NAME))));
    assert.match(source, new RegExp(`contextWindow: ${CONTEXT_LIMIT}`));
    assert.match(source, new RegExp(`maxTokens: ${MAX_TOKENS}`));
    assert.match(source, new RegExp(escapeRegExp(JSON.stringify(PROVIDER_ID))));
    for (const key of ["supportsStore", "supportsDeveloperRole", "supportsReasoningEffort", "supportsUsageInStreaming", "maxTokensField", "sendSessionAffinityHeaders", "sessionAffinityFormat", "promptCacheKeyMode"]) {
      assert.match(source, new RegExp(key));
    }
    assert.match(source, /replace\(\/\\\/\+\$\/, ""\)/);
    // The key is read at Pi start from dl's own key file; no key value is written here.
    assert.match(source, /directionallylocal", "dl-key\.json"/);
    assert.match(source, /apiKey: saved\.key/);
    // It names itself and the dl that wrote it, on every request.
    assert.ok(source.includes(`const DL_HEADERS = ${JSON.stringify({ "x-dl-harness": "pi", "x-dl-cli-version": dlVersion() })}`), "the dl headers, with this dl's version");
    assert.match(source, /headers: DL_HEADERS/);
    assert.doesNotMatch(source, /dl_sk_|dlh_|sk_test/);
  });
});

describe("dl pi hook install/remove", () => {
  it("asks, writes the extension, and a second install changes nothing", async () => {
    await signedIn();
    const cap = capture();
    const questions: string[] = [];
    const code = await installPiHook({ io: cap.io, file, keyFile, confirm: async (q) => { questions.push(q); return true; } });
    assert.equal(code, 0);
    assert.equal(questions.length, 1);
    assert.match(questions[0]!, /Add it\?/);
    assert.match(cap.out(), /Added/);
    assert.equal(await readFile(file, "utf8"), piLimitExtension());
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const again = capture();
    assert.equal(await installPiHook({ io: again.io, file, keyFile, confirm: async () => true }), 0);
    assert.match(again.out(), /already/);
  });

  it("changes nothing without a yes, or without a terminal to ask on", async () => {
    await signedIn();
    const no = capture();
    assert.equal(await installPiHook({ io: no.io, file, keyFile, confirm: async () => false }), 0);
    assert.match(no.out(), /Not added/);
    await assert.rejects(stat(file));

    const tty = capture();
    assert.equal(await installPiHook({ io: tty.io, file, keyFile }), 1);
    assert.match(tty.err(), /run this in a terminal/);
    await assert.rejects(stat(file));
  });

  it("refuses when dl isn't signed in on this computer", async () => {
    const cap = capture();
    assert.equal(await installPiHook({ io: cap.io, file, keyFile, confirm: async () => true }), 1);
    assert.match(cap.err(), /dl login/);
    await assert.rejects(stat(file));
  });

  it("leaves a file it didn't write alone, on install and on remove", async () => {
    await signedIn();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "export default {}\n");
    const inst = capture();
    assert.equal(await installPiHook({ io: inst.io, file, keyFile, confirm: async () => true }), 1);
    assert.match(inst.err(), /wasn't written by dl/);
    const rem = capture();
    assert.equal(await removePiHook({ io: rem.io, file, keyFile }), 1);
    assert.match(rem.err(), /wasn't written by dl/);
    assert.equal(await readFile(file, "utf8"), "export default {}\n");
  });

  it("removes dl's extension and says so when there's nothing to remove", async () => {
    await signedIn();
    await installPiHook({ io: capture().io, file, keyFile, confirm: async () => true });
    const cap = capture();
    assert.equal(await removePiHook({ io: cap.io, file, keyFile }), 0);
    assert.match(cap.out(), /Removed dl's Pi extension/);
    await assert.rejects(stat(file));
    const again = capture();
    assert.equal(await removePiHook({ io: again.io, file, keyFile }), 0);
    assert.match(again.out(), /nothing to remove/);
  });

  it("removes quietly only when the file is dl's", async () => {
    await signedIn();
    await installPiHook({ io: capture().io, file, keyFile, confirm: async () => true });
    assert.equal(await removePiExtensionQuietly(file), true);
    assert.equal(await removePiExtensionQuietly(file), false);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "// someone else's extension\n");
    assert.equal(await removePiExtensionQuietly(file), false);
    assert.equal(await readFile(file, "utf8"), "// someone else's extension\n");
  });

  it("prints usage for anything else", async () => {
    const cap = capture();
    assert.equal(await piHookCommand(["nope"], { io: cap.io, file }), 2);
    assert.match(cap.err(), /Usage: dl pi hook install/);
  });
});

describe("dl pi hook: cli", () => {
  it("`dl pi hook` reaches the hook command, not the Pi binary", async () => {
    const cap = capture();
    const code = await main(["pi", "hook", "nope"], cap.io, { terminal: false, recordAgentUse: async () => undefined });
    assert.equal(code, 2);
    assert.match(cap.err(), /Usage: dl pi hook install/);
  });
});
