import { mkdtempSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DL_NEW_BASE_URL, t3SetupCommand, type T3SetupDeps } from "./t3-setup.js";
import { main } from "../cli.js";

const KEY = `dl_sk_${"k".repeat(40)}`;
const HOME = mkdtempSync(join(tmpdir(), "dl-t3-setup-test-"));
let homes = 0;
after(() => rm(HOME, { recursive: true, force: true }));

const ENTRY = {
  driver: "claudeAgent",
  displayName: "dl.new",
  environment: [
    { name: "ANTHROPIC_BASE_URL", value: DL_NEW_BASE_URL, sensitive: false },
    { name: "ANTHROPIC_AUTH_TOKEN", value: KEY, sensitive: true },
    { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
  ],
};

function capture() {
  let out = "";
  let err = "";
  return { io: { out: (t: string) => void (out += t), err: (t: string) => void (err += t) }, out: () => out, err: () => err };
}

function deps(overrides: Partial<T3SetupDeps> = {}): T3SetupDeps {
  return {
    env: { HOME: join(HOME, `home-${++homes}`) },
    readDlKey: async () => ({ key: KEY, baseUrl: "https://api.dl.new", anthropicBaseUrl: DL_NEW_BASE_URL, savedAt: "" }),
    terminal: false,
    pidAlive: () => false,
    ...overrides,
  };
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("dl t3 setup", () => {
  it("creates the settings file and its directory with the dl.new entry, mode 600", async () => {
    const d = deps();
    const path = join(d.env!.HOME!, ".t3", "userdata", "settings.json");
    const { io, out, err } = capture();
    assert.equal(await t3SetupCommand([], io, d), 0);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { providerInstances: { "dl-new": ENTRY } });
    assert.equal(await mode(path), 0o600);
    assert.match(out(), /dl\.new was written into T3 Code's settings/);
    assert.match(out(), /nothing to paste/);
    assert.equal(err(), "");
    assert.deepEqual((await readdir(join(d.env!.HOME!, ".t3", "userdata"))).sort(), ["settings.json"], "nothing to back up");
  });

  it("keeps every other key and provider instance, and keeps one backup of the existing file", async () => {
    const dir = join(HOME, "existing");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    const original = {
      theme: "dark",
      providerInstances: {
        claude: { driver: "claude", enabled: true },
        opencode: { driver: "opencode", enabled: false, serverUrl: "" },
      },
      customModels: [{ slug: "mine", name: "Mine" }],
    };
    await writeFile(path, JSON.stringify(original));
    const { io, out } = capture();
    assert.equal(await t3SetupCommand([], io, deps({ t3Settings: path })), 0);

    const saved = JSON.parse(await readFile(path, "utf8"));
    for (const [key, value] of Object.entries(original)) {
      if (key === "providerInstances") continue;
      assert.equal(JSON.stringify(saved[key]), JSON.stringify(value), `${key} is unchanged`);
    }
    for (const [id, instance] of Object.entries(original.providerInstances)) {
      assert.equal(JSON.stringify(saved.providerInstances[id]), JSON.stringify(instance), `providerInstances.${id} is unchanged`);
    }
    assert.deepEqual(saved.providerInstances["dl-new"], ENTRY);
    assert.deepEqual(JSON.parse(await readFile(`${path}.bak`, "utf8")), original);
    assert.equal(await mode(path), 0o600);
    assert.deepEqual((await readdir(dir)).sort(), ["settings.json", "settings.json.bak"]);
    assert.match(out(), /written into T3 Code's settings/);
  });

  it("is a no-op on the second run: the file is unchanged and no second backup appears", async () => {
    const dir = join(HOME, "second");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    await writeFile(path, JSON.stringify({ theme: "dark" }));
    const d = deps({ t3Settings: path });
    assert.equal(await t3SetupCommand([], capture().io, d), 0);
    const first = await readFile(path, "utf8");
    const backup = await readFile(`${path}.bak`, "utf8");

    const { io, out } = capture();
    assert.equal(await t3SetupCommand([], io, d), 0);
    assert.equal(await readFile(path, "utf8"), first);
    assert.equal(await readFile(`${path}.bak`, "utf8"), backup);
    assert.deepEqual((await readdir(dir)).sort(), ["settings.json", "settings.json.bak"]);
    assert.match(out(), /already set up/);
  });

  it("leaves an existing dl-new entry alone without reading a key", async () => {
    const dir = join(HOME, "already");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    const original = { providerInstances: { "dl-new": ENTRY } };
    await writeFile(path, JSON.stringify(original));
    const { io, out } = capture();
    const d = deps({ t3Settings: path, readDlKey: async () => assert.fail("no key read expected") });
    assert.equal(await t3SetupCommand([], io, d), 0);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), original);
    assert.deepEqual((await readdir(dir)).sort(), ["settings.json"], "no backup");
    assert.match(out(), /already set up/);
  });

  it("refuses malformed JSON and leaves the file exactly as it was", async () => {
    const dir = join(HOME, "broken");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    await writeFile(path, "{ not json");
    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, deps({ t3Settings: path })), 1);
    assert.equal(await readFile(path, "utf8"), "{ not json");
    assert.match(err(), /isn't valid JSON/);
    assert.match(err(), /left it alone/);
    assert.deepEqual((await readdir(dir)).sort(), ["settings.json"]);
  });

  it("refuses while T3 Code is running, naming the quit and the retry", async () => {
    const dir = join(HOME, "running");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    await writeFile(join(dir, "server-runtime.json"), JSON.stringify({ pid: process.pid }));
    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, deps({ t3Settings: path, pidAlive: undefined })), 1);
    assert.match(err(), /T3 Code is running/);
    assert.match(err(), /would overwrite/);
    assert.match(err(), /Quit T3 Code \(or stop its server\)/);
    assert.match(err(), /dl t3 setup again/);
    await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" }, "nothing written");
    assert.deepEqual((await readdir(dir)).sort(), ["server-runtime.json"]);
  });

  it("never prints the key, in output or errors", async () => {
    const dir = join(HOME, "secret");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    const { io, out, err } = capture();
    assert.equal(await t3SetupCommand([], io, deps({ t3Settings: path })), 0);
    assert.ok(out().length > 0);
    assert.doesNotMatch(out(), new RegExp(KEY));
    assert.doesNotMatch(err(), new RegExp(KEY));

    const noKey = capture();
    const d = deps({ t3Settings: join(dir, "other.json"), readDlKey: async () => undefined });
    assert.equal(await t3SetupCommand([], noKey.io, d), 1);
    assert.match(noKey.err(), /Run dl once to sign in/);
    assert.doesNotMatch(noKey.out() + noKey.err(), new RegExp(KEY));
  });

  it("signs in at a terminal when there is no saved key", async () => {
    const dir = join(HOME, "signin");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    const { io } = capture();
    let asked = 0;
    const d = deps({
      t3Settings: path,
      terminal: true,
      readDlKey: async () => undefined,
      signIn: async () => (++asked, { key: KEY, baseUrl: "https://api.dl.new", anthropicBaseUrl: DL_NEW_BASE_URL, savedAt: "" }),
    });
    assert.equal(await t3SetupCommand([], io, d), 0);
    assert.equal(asked, 1);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).providerInstances["dl-new"], ENTRY);
  });

  it("leaves a providerInstances that isn't an object alone, and shows its usage", async () => {
    const dir = join(HOME, "instances");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "settings.json");
    await writeFile(path, JSON.stringify({ providerInstances: [] }));
    const { io, err } = capture();
    assert.equal(await t3SetupCommand([], io, deps({ t3Settings: path })), 1);
    assert.match(err(), /providerInstances .* isn't an object/);
    assert.equal(await readFile(path, "utf8"), JSON.stringify({ providerInstances: [] }));
    const help = capture();
    assert.equal(await t3SetupCommand(["--help"], help.io, deps({ t3Settings: path })), 0);
    assert.match(help.out(), /Usage: dl t3 setup/);
    assert.equal(await t3SetupCommand(["extra"], help.io, deps({ t3Settings: path })), 2);
  });

  it("is reached as dl t3 setup, while every other t3 argument still goes to t3", async () => {
    let setupArgs: string[] | undefined;
    let t3Args: string[] | undefined;
    const { io } = capture();
    const recordAgentUse = async () => undefined;
    assert.equal(
      await main(["t3", "setup"], io, {
        t3Setup: async (args) => ((setupArgs = args), 0),
        t3: async () => assert.fail("t3 must not run for setup"),
        recordAgentUse,
        reportPick: () => undefined,
      }),
      0,
    );
    assert.deepEqual(setupArgs, []);
    assert.equal(t3Args, undefined);

    assert.equal(
      await main(["t3", "serve", "--port", "3773"], io, {
        t3Setup: async () => assert.fail("setup must not run"),
        t3: async (args) => ((t3Args = args), 0),
        recordAgentUse,
        reportPick: () => undefined,
      }),
      0,
    );
    assert.deepEqual(t3Args, ["serve", "--port", "3773"]);
  });
});
