import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeSshServer } from "../test-support/fake-ssh.js";
import { fakeTunnels } from "../test-support/fake-tunnel.js";
import { ScriptedPrompter } from "../prompt.js";
import { RecordingUi } from "../ui.js";
import { loadRemotes, loadRemotesFile, saveRemote, type RemoteServer, type SshAccess } from "./config.js";
import { ConnectCancelled } from "./connect.js";
import { PromptCancelled } from "../prompt.js";
import type { ConnectResult } from "../provider.js";
import type { ServerAnswers } from "./remote-install.js";
import { loadSettings } from "./settings.js";
import { serverLabel, setupForTasks, setupWizard, type LocalSetup, type SetupDeps, type SetupOptions } from "./setup.js";
import { createOpener } from "./tunnel.js";
import { dlVersion } from "../versions.js";

const GH = `gho_${"a".repeat(36)}`;
const TOKEN = `aster_laptop_token_${"0".repeat(34)}`;
/** What Autopilot's picker chose, as `autopilot connect --state-file` writes it. */
const DEEPSEEK: ConnectResult = { provider: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "sk-deepseek-secretsecret", apiKeyEnv: "DEEPSEEK_API_KEY", keyRequired: true, model: "deepseek-v4-pro" };
const OLLAMA: ConnectResult = { provider: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: null, apiKeyEnv: null, keyRequired: false, model: "qwen3:32b" };
const HOST_KEY = "ED25519 SHA256:4er7fTPpU8cVFYvwlpUUkw1UK9Z1I14SS7PH26m+sbo";
const WIRE_DEEPSEEK = { id: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: DEEPSEEK.apiKey, apiKeyEnv: "DEEPSEEK_API_KEY" };

let root: string;
let api: Server;
let apiPort: number;
let healthChecks: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dl-setup-"));
  healthChecks = [];
  // Autopilot on the server's loopback, reached only through the (fake) tunnel.
  api = createServer((req, res) => {
    healthChecks.push(String(req.headers.authorization));
    const ok = req.url === "/api/v1/health" && req.headers.authorization === `Bearer ${TOKEN}`;
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(ok ? '{"status":"ok","capabilities":[]}' : '{"error":{"code":"invalid_credential","message":"no"}}');
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address();
  apiPort = typeof address === "object" && address ? address.port : 0;
});

afterEach(async () => {
  api.closeAllConnections();
  await new Promise<void>((resolve) => api.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

function deps(server: FakeSshServer, answers: Record<string, string>, extra: Partial<SetupDeps> = {}) {
  const ui = new RecordingUi();
  const prompter = new ScriptedPrompter({ "Use your GitHub CLI login": "", "server's host key": "y", ...answers });
  const forgotten: SshAccess[] = [];
  let text = "";
  const tunnels = fakeTunnels(apiPort, { delayMs: 5 });
  const connects: Array<{ modelOnly?: boolean }> = [];
  const sessions: RemoteServer[] = [];
  const value: SetupDeps = {
    newUi: () => ui,
    prompter,
    write: (chunk) => { text += chunk; },
    color: false,
    ssh: server.exec,
    hostKeys: { fingerprints: async () => [HOST_KEY], forget: async (access) => { forgotten.push(access); } },
    open: createOpener({ spawn: tunnels.spawn, pollMs: 5 }),
    sources: {
      env: {},
      home: "/home/me",
      readFile: async (path) => {
        if (path === "/home/me/.ssh/config") return "Host box\n  HostName 203.0.113.10\n  User root\n\nHost *\n  ServerAliveInterval 30\n";
        return undefined;
      },
      listDir: async () => ["config", "id_ed25519", "id_ed25519.pub", "work", "work.pub"],
      gh: async () => GH,
      fetch: (async (url: string | URL) => String(url).includes("github") ? Response.json({ login: "sinameraji" }) : Response.json({})) as typeof fetch,
    },
    hostname: "sinas-mbp.local",
    remotesFile: join(root, "remotes.json"),
    settingsFile: join(root, "config.json"),
    connect: async (options) => { connects.push(options); return DEEPSEEK; },
    // Nothing chosen in Autopilot by default: the picker runs, as before.
    autopilotProvider: async () => undefined,
    openSession: async (remote) => { sessions.push(remote); return 0; },
    // The same on every machine the tests run on (Windows has its own test).
    platform: "linux",
    registry: { has: async () => true, latest: async () => undefined },
    now: () => new Date("2026-10-28T09:00:00.000Z"),
    ...extra,
  };
  return { deps: value, ui, prompter, text: () => text, tunnels, connects, sessions, forgotten };
}

/** "On this computer" as the wizard sees it: installs (recording what it was given), then stores what the wizard gathered. */
function fakeLocal(remote: RemoteServer, needs: Array<"provider" | "github"> = ["provider", "github"]) {
  const installs: Array<Parameters<LocalSetup>[0]["answers"]> = [];
  const configured: ServerAnswers[] = [];
  const localSetup: LocalSetup = async ({ answers }) => { installs.push(answers); return { remote, capacity: 4, needs }; };
  return { installs, configured, localSetup, localConfigure: async (answers: ServerAnswers) => { configured.push(answers); } };
}

describe("dl setup on a laptop", () => {
  it("sets up a server from ~/.ssh/config, hands provider and model to Autopilot's picker, then opens a session; the second time asks nothing", async () => {
    const server = new FakeSshServer();
    const first = deps(server, { Where: "2", Server: "1", "Use your GitHub CLI login (sinameraji)? It stays on your server.": "" });
    const remote = await setupWizard(first.deps);

    assert.match(first.text(), /Directionally Local\n  Background coding agents\. Where should they run\?/);
    assert.ok(!/\d {2}On this computer/.test(first.text()), "the places are a list to pick from, not printed numbers");
    const events = first.ui.events;
    assert.ok(events.includes("answered Where | On my own server"));
    assert.ok(events.includes("done ssh | root@203.0.113.10  Ubuntu 24.04 · arm64"), events.join("\n"));
    assert.ok(events.includes(`line info New server | first connection to root@203.0.113.10; its SSH host key is ${HOST_KEY}`), events.join("\n"));
    assert.ok(first.prompter.asked.some((question) => question.includes("server's host key")), "asked before anything was sent");
    assert.ok(events.includes("line done Host key | trusted"));
    assert.ok(events.includes("done Installing dl | 0.2.0"));
    assert.ok(events.includes("done image | built"));
    assert.ok(events.includes("done access | private · reached over SSH"));
    // Install first, then Autopilot's own picker (one line of its outcome), then GitHub, then one quiet store.
    assert.deepEqual(first.connects, [{}], "the whole picker: provider, key and model");
    const provider = events.indexOf("line done Provider | DeepSeek · deepseek-v4-pro · key stays on your server");
    assert.ok(provider > events.indexOf("done access | private · reached over SSH"), events.join("\n"));
    assert.ok(events.indexOf("answered GitHub | signed in as sinameraji · from the GitHub CLI") > provider);
    assert.ok(events.includes("done keys | DeepSeek · GitHub"));
    assert.ok(events.includes("line done This laptop | connected as box"));
    assert.ok(!events.some((event) => event.startsWith("ready") || event.startsWith("item") || event.includes("Model")), "no Ready screen and no model list of dl's own");
    assert.match(first.text(), /\n {2}✓ Ready · fits ~6 agents at once\n$/, "one line, then the session");
    assert.deepEqual(first.sessions, [remote], "a session opens right away, on the new place");
    assert.deepEqual(first.prompter.asked, ["Where", "Server", "Is that the server's host key? Continue and send it your keys", "Use your GitHub CLI login (sinameraji)? It stays on your server."]);

    // The server was installed without keys, then got them in a second pass, on stdin; never in a command line.
    const passes = server.calls.filter((call) => call.command.includes("--answers-stdin"));
    assert.equal(passes.length, 2);
    assert.deepEqual(JSON.parse(passes[0]!.input!), {});
    assert.deepEqual(JSON.parse(passes[1]!.input!), { provider: WIRE_DEEPSEEK, githubToken: GH });
    assert.ok(server.calls.findIndex((call) => call.command.includes("--needs")) > server.calls.indexOf(passes[0]!), "asked what it lacks once installed");
    for (const call of server.calls) assert.ok(!call.command.includes(GH) && !call.command.includes(DEEPSEEK.apiKey!));
    assert.deepEqual(server.paired, ["sinas-mbp (dl)"]);
    // The model is dl's to remember, per place.
    assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { box: "deepseek-v4-pro" });

    const expected: RemoteServer = {
      name: "box", url: "http://127.0.0.1:4096", token: TOKEN, credentialId: "cred-1", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z", ssh: { target: "box" }, managedBy: "dl-setup",
    };
    assert.deepEqual(remote, expected);
    assert.deepEqual(await loadRemotes(join(root, "remotes.json")), [expected]);
    assert.ok(first.tunnels.spawned.length > 0 && first.tunnels.spawned.every((tunnel) => tunnel.killed), "every tunnel was closed");

    const again = deps(server, { Where: "2", Server: "1" });
    await setupWizard(again.deps);
    assert.deepEqual(again.prompter.asked, ["Where", "Server"], "no key or model questions the second time");
    assert.deepEqual(again.connects, [], "Autopilot's picker isn't run again either");
    assert.ok(again.ui.events.includes("line done Keys | already on your server"));
    assert.equal(server.calls.filter((call) => call.command.includes("--answers-stdin")).length, 3, "one repair pass, no key pass");
    assert.deepEqual(server.paired, ["sinas-mbp (dl)"], "the saved credential still works, so no second pairing");
    assert.equal((await loadRemotes(join(root, "remotes.json"))).length, 1);
    assert.deepEqual(again.sessions.map((entry) => entry.name), ["box"], "and a session opens again");
  });

  it("stores a keyless provider without a key, and asks only for what the server lacks", async () => {
    const server = new FakeSshServer();
    server.installed = true;
    server.keys.add("github");
    const run = deps(server, { Where: "2", Server: "1" }, { connect: async () => OLLAMA });
    await setupWizard(run.deps);
    assert.deepEqual(run.prompter.asked, ["Where", "Server", "Is that the server's host key? Continue and send it your keys"], "GitHub is already there");
    assert.deepEqual(server.answers.at(-1), { provider: { id: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: null, apiKeyEnv: null } });
    assert.ok(run.ui.events.includes("line done Provider | Ollama · qwen3:32b · key stays on your server"));
    assert.ok(run.ui.events.includes("done keys | Ollama"));
    assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { box: "qwen3:32b" });
  });

  it("never installs an older dl over a server's newer one, and says to update this laptop", async () => {
    const server = new FakeSshServer();
    server.installed = true;
    server.dlVersion = "99.0.0";
    const run = deps(server, { Where: "2", Server: "1" });
    assert.equal((await setupWizard(run.deps))?.name, "box", "setup goes on with the server's own dl");
    assert.ok(!server.calls.some((call) => call.command.includes("dl-install.sh")));
    assert.equal(server.dlVersion, "99.0.0");
    const hint = "dl update";
    assert.match(run.text(), new RegExp(`! box runs dl 99\\.0\\.0, newer than this laptop's ${dlVersion().replace(/\./g, "\\.")}\\. Update this laptop: ${hint}\n`));
  });

  it("with an unpublished dl here, installs npm's latest on a server that has none", async () => {
    const server = new FakeSshServer();
    const run = deps(server, { Where: "2", Server: "1" }, { registry: { has: async () => false, latest: async () => "0.10.1" } });
    await setupWizard(run.deps);
    assert.ok(server.calls.some((call) => call.command.includes("DL_INSTALL_ONLY=1 DL_VERSION=0.10.1 sh \"$d/dl-install.sh\"")));
    assert.match(run.text(), new RegExp(`! This laptop's dl ${dlVersion().replace(/\./g, "\\.")} isn't on npm \\(a development build\\?\\), so box gets npm's latest dl \\(0\\.10\\.1\\) instead\\.`));
  });

  it("stops quietly when Autopilot's picker is cancelled; the install stays and the next run picks up there", async () => {
    const server = new FakeSshServer();
    const run = deps(server, { Where: "2", Server: "1" }, { connect: async () => { throw new ConnectCancelled(); } });
    await assert.rejects(() => setupWizard(run.deps), PromptCancelled);
    assert.ok(server.installed, "the server is installed");
    assert.equal(server.calls.filter((call) => call.command.includes("--answers-stdin")).length, 1, "no key pass");
    assert.deepEqual(run.sessions, []);
    const again = deps(server, { Where: "2", Server: "1" });
    await setupWizard(again.deps);
    assert.deepEqual(again.connects, [{}], "asked again, since the server still lacks it");
  });

  it("stops before sending anything when the new server's host key isn't confirmed, and forgets the key", async () => {
    const server = new FakeSshServer();
    const run = deps(server, { Where: "2", Server: "1", "server's host key": "" });
    await assert.rejects(() => setupWizard(run.deps), /Stopped before sending anything to root@203\.0\.113\.10[\s\S]*ssh-keygen -lf/);
    assert.deepEqual(run.forgotten.map((access) => access.target), ["box"]);
    assert.ok(!server.installed, "nothing installed");
    assert.ok(!server.calls.some((call) => call.input), "no secret went over stdin");
    assert.deepEqual(run.connects, [], "not even the provider picker ran");
  });

  it("without a terminal, keeps going on a new host key and prints its fingerprint", async () => {
    const server = new FakeSshServer();
    const run = deps(server, { Where: "2", Server: "1", "Use your GitHub CLI login (sinameraji)? It stays on your server.": "" }, { interactive: false });
    await setupWizard(run.deps);
    assert.ok(run.ui.events.includes(`line info New server | first connection: trusted its host key (accept-new) · ${HOST_KEY}`), run.ui.events.join("\n"));
    assert.ok(!run.prompter.asked.some((question) => question.includes("host key")));
  });

  it("doesn't ask about a server ssh already knows", async () => {
    const server = new FakeSshServer();
    server.newHost = false;
    const run = deps(server, { Where: "2", Server: "1", "Use your GitHub CLI login (sinameraji)? It stays on your server.": "" });
    await setupWizard(run.deps);
    assert.ok(!run.prompter.asked.some((question) => question.includes("host key")));
    assert.ok(!run.ui.events.some((event) => event.startsWith("line info New server")));
  });

  it("tries the keys in ~/.ssh without asking when the server refuses the default ones", async () => {
    const server = new FakeSshServer();
    server.acceptedKeys = ["/home/me/.ssh/work"];
    const run = deps(server, { Where: "2", "Server address": "admin@198.51.100.7:2222", Server: "2", "Use your GitHub CLI": "y" });
    server.probe = "1000\nadmin\ndebian 12\nx86_64\nsudo\n";
    const remote = await setupWizard(run.deps);
    const events = run.ui.events;
    assert.ok(!events.some((event) => event.startsWith("fail")), "a refused default key isn't a failure");
    assert.ok(!run.prompter.asked.includes("SSH key"), "nothing to pick");
    const ssh = events.slice(events.indexOf("plan ssh"), events.findIndex((event) => event.startsWith("done ssh")) + 1);
    assert.deepEqual(ssh, ["plan ssh", "start ssh", "plan keys", "start keys", "start keys", "plan ssh", "done ssh | admin@198.51.100.7:2222 with ~/.ssh/work · Debian 12 · x86_64"]);
    assert.ok(events.some((event) => event.startsWith("line info New server")), "the host key saved on the refused try is still reported");
    const probes = server.calls.filter((call) => call.command.startsWith("id -u")).map((call) => call.access.identityFile);
    assert.deepEqual(probes, [undefined, "/home/me/.ssh/id_ed25519", "/home/me/.ssh/work"], "ssh's defaults, then id_* first, then the rest");
    assert.deepEqual(remote?.ssh, { target: "admin@198.51.100.7", port: 2222, identityFile: "/home/me/.ssh/work" });
    assert.equal(remote?.name, "198-51-100-7", "no hostname from the server: its address");
    assert.ok(server.calls.slice(probes.length).every((call) => call.access.identityFile === "/home/me/.ssh/work"), "the working key is used from then on");
    const commands = server.calls.map((call) => call.command);
    assert.ok(commands.some((command) => command.includes(`sudo -n env DL_INSTALL_ONLY=1 DL_VERSION=${dlVersion()} sh "$d/dl-install.sh"`)));
    assert.ok(commands.includes("sudo -n dl up --needs --access ssh"));
    assert.ok(commands.includes("sudo -n dl up --access ssh --answers-stdin --events json"));
    assert.ok(events.includes("done access | private · reached over SSH"));
  });

  it("names a typed server after its own hostname, and keeps names unique", async () => {
    const remotesFile = join(root, "remotes.json");
    const other: RemoteServer = { name: "ubuntu-4gb-nbg1-1", url: "http://127.0.0.1:4096", token: "aster_other", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-01T00:00:00.000Z", ssh: { target: "root@192.0.2.1" } };
    await saveRemote(other, remotesFile);
    const server = new FakeSshServer();
    server.probe = "0\nroot\nubuntu 24.04\naarch64\nroot\nUbuntu-4GB-nbg1-1\n";
    const run = deps(server, { Where: "2", "Server address": "root@91.107.187.162", Server: "2", "GitHub CLI": "y" });
    const remote = await setupWizard(run.deps);
    assert.equal(remote?.name, "ubuntu-4gb-nbg1-1-2");
    assert.ok(run.ui.events.includes("line done This laptop | connected as ubuntu-4gb-nbg1-1-2"));
    assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { "ubuntu-4gb-nbg1-1-2": "deepseek-v4-pro" }, "the model follows the place to its final name");

    assert.equal(serverLabel("Web_01.prod"), "web-01-prod");
    assert.equal(serverLabel("localhost"), undefined);
    assert.equal(serverLabel("---"), undefined);
    assert.equal(serverLabel("a".repeat(60))?.length, 36, "room for -2");
  });

  it("uses only the key named with --identity", async () => {
    const server = new FakeSshServer();
    server.acceptedKeys = ["/home/me/keys/hetzner"];
    const run = deps(server, { Where: "2", Server: "root@203.0.113.10", "GitHub CLI": "y" }, { identityFile: "/home/me/keys/hetzner" });
    const remote = await setupWizard(run.deps);
    assert.equal(server.calls.filter((call) => call.command.startsWith("id -u")).length, 1);
    assert.ok(run.ui.events.includes("done ssh | root@203.0.113.10 with ~/keys/hetzner · Ubuntu 24.04 · arm64"));
    assert.deepEqual(remote?.ssh, { target: "root@203.0.113.10", identityFile: "/home/me/keys/hetzner" });
    assert.equal(remote?.name, "ubuntu-4gb-nbg1-1");

    const refused = new FakeSshServer();
    refused.acceptedKeys = [];
    const again = deps(refused, { Where: "2", Server: "root@203.0.113.10" }, { identityFile: "/home/me/.ssh/work" });
    await assert.rejects(() => setupWizard(again.deps), /root@203\.0\.113\.10 didn't accept ~\/\.ssh\/work\.[\s\S]*ssh-copy-id -i ~\/\.ssh\/id_ed25519\.pub root@203\.0\.113\.10/);
    assert.equal(refused.calls.length, 1, "no search when a key was named");
    assert.ok(again.ui.events.includes("fail ssh | ~/.ssh/work not accepted"));
  });

  it("explains what to do when no key works", async () => {
    const server = new FakeSshServer();
    server.acceptedKeys = [];
    const run = deps(server, { Where: "2", Server: "root@203.0.113.10" });
    await assert.rejects(() => setupWizard(run.deps), (error: Error) => {
      assert.equal(error.message, [
        "root@203.0.113.10 didn't accept this computer's SSH keys (the default ones, ~/.ssh/id_ed25519, ~/.ssh/work).",
        "  Add your public key to the server (it asks for the password once):",
        "     ssh-copy-id -i ~/.ssh/id_ed25519.pub root@203.0.113.10",
        "  If your key has a passphrase, load it first with: ssh-add",
        "  Or name the key this server takes: dl setup --identity ~/.ssh/KEY",
      ].join("\n"));
      return true;
    });
    assert.equal(server.calls.filter((call) => call.command.startsWith("id -u")).length, 3);
    assert.deepEqual(run.ui.events.filter((event) => event.startsWith("fail")), ["fail ssh | none of your SSH keys was accepted"], "one failure, at the end");
  });

  it("suggests making a key when ~/.ssh has none", async () => {
    const server = new FakeSshServer();
    server.acceptedKeys = [];
    const run = deps(server, { Where: "2", Server: "me@203.0.113.10:2222" });
    run.deps.sources.listDir = async () => ["config", "known_hosts"];
    await assert.rejects(() => setupWizard(run.deps), /\(the default ones\)[\s\S]*ssh-keygen -t ed25519\n {5}ssh-copy-id -i ~\/\.ssh\/id_ed25519\.pub -p 2222 me@203\.0\.113\.10/);
    assert.ok(run.ui.events.includes("fail ssh | SSH key not accepted"));
  });

  it("stops before installing anything on an unsupported OS", async () => {
    const server = new FakeSshServer();
    server.probe = "0\nroot\nubuntu 20.04\nx86_64\nroot\n";
    const run = deps(server, { Where: "2", Server: "root@203.0.113.10" });
    await assert.rejects(() => setupWizard(run.deps), /runs Ubuntu 20\.04; Directionally Local needs/);
    assert.equal(server.calls.length, 1);
  });

  it("says on-this-computer is coming soon when it isn't built in", async () => {
    const server = new FakeSshServer();
    const run = deps(server, { Where: "", "Set up on your own server instead?": "n" });
    assert.equal(await setupWizard(run.deps), undefined);
    assert.ok(run.ui.events.includes("line info On this computer | coming soon"));
    assert.equal(server.calls.length, 0);
  });

  it("installs on this computer first, then stores what Autopilot's picker and the GitHub CLI gave, and opens a session", async () => {
    const local: RemoteServer = { name: "this-computer", url: "http://127.0.0.1:4096", token: "aster_x", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z" };
    const fake = fakeLocal(local);
    const run = deps(new FakeSshServer(), { Where: "1", "GitHub CLI": "" }, fake);
    assert.deepEqual(await setupWizard(run.deps), local);
    assert.deepEqual(fake.installs, [undefined], "installed without keys");
    assert.deepEqual(fake.configured, [{ provider: { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: DEEPSEEK.apiKey, apiKeyEnv: "DEEPSEEK_API_KEY" }, githubToken: GH }]);
    assert.deepEqual(await loadRemotes(join(root, "remotes.json")), [{ ...local, managedBy: "dl-setup" }], "dl setup stamps its own place");
    const events = run.ui.events;
    assert.ok(events.includes("line done Provider | DeepSeek · deepseek-v4-pro · key stays on this computer"), events.join("\n"));
    assert.ok(run.prompter.asked.includes("Use your GitHub CLI login (sinameraji)? It stays on this computer."), run.prompter.asked.join("\n"));
    assert.ok(events.includes("plan keys") && events.includes("done keys | DeepSeek · GitHub"));
    assert.ok(!events.some((event) => event.includes("your server")), "nothing says 'server' for this computer");
    assert.match(run.text(), /✓ Ready · fits ~4 agents at once\n$/);
    assert.deepEqual(run.sessions, [local]);
    assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { "this-computer": "deepseek-v4-pro" });
    assert.ok(!run.prompter.asked.some((question) => question.includes("by default")), "one place: no default question");

    // Set up already: nothing to gather, no picker, straight to the session.
    const done = fakeLocal(local, []);
    const again = deps(new FakeSshServer(), { Where: "1" }, done);
    await setupWizard(again.deps);
    assert.deepEqual(again.connects, []);
    assert.deepEqual(done.configured, []);
    assert.ok(again.ui.events.includes("line done Keys | already on this computer"));
    assert.deepEqual(again.sessions, [local]);
  });

  it("a run killed at the picker saves no place, so dl asks again instead of opening a session", async () => {
    const local: RemoteServer = { name: "this-computer", url: "http://127.0.0.1:4096", token: "aster_x", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z" };
    const killed = deps(new FakeSshServer(), { Where: "1" }, {
      ...fakeLocal(local),
      connect: async () => { throw new PromptCancelled(); },
    });
    await assert.rejects(() => setupWizard(killed.deps), PromptCancelled);
    assert.deepEqual(await loadRemotes(join(root, "remotes.json")), [], "no place saved before the keys are stored");
    assert.deepEqual(killed.sessions, [], "no session before the picker");

    // Run again: the picker is shown again, and only then does a session open.
    const again = deps(new FakeSshServer(), { Where: "1", "GitHub CLI": "" }, fakeLocal(local));
    await setupWizard(again.deps);
    assert.deepEqual(again.connects, [{}], "the picker is shown again");
    assert.deepEqual(again.sessions, [local]);
    assert.deepEqual(await loadRemotes(join(root, "remotes.json")), [{ ...local, managedBy: "dl-setup" }]);
  });

  it("without a session to open (no terminal), ends on the Ready line and what to type", async () => {
    const local: RemoteServer = { name: "this-computer", url: "http://127.0.0.1:4096", token: "aster_x", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z" };
    const run = deps(new FakeSshServer(), { Where: "1" }, { ...fakeLocal(local, []), openSession: undefined });
    await setupWizard(run.deps);
    assert.match(run.text(), /✓ Ready · fits ~4 agents at once\n {2}Type dl to talk to an agent; dl status shows where they run\.\n\n$/);
  });

  describe("this computer after a server", () => {
    const local: RemoteServer = { name: "this-computer", url: "http://127.0.0.1:4096", token: "aster_x", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z" };
    const QUESTION = "Make this computer the default? Tasks and sessions go to box now";
    const KEYS = { Where: "1", "GitHub CLI": "" };
    const localRun = (server: FakeSshServer, answers: Record<string, string>, extra: Partial<SetupDeps> = {}) =>
      deps(server, { ...KEYS, ...answers }, { ...fakeLocal(local), ...extra });

    /** A server set up first: it becomes the default by itself. */
    async function serverFirst(): Promise<FakeSshServer> {
      const server = new FakeSshServer();
      await setupWizard(deps(server, { Where: "2", Server: "1", "GitHub CLI": "" }).deps);
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "box");
      return server;
    }

    it("asks once whether this computer should be the default, and Enter makes it so", async () => {
      const server = await serverFirst();
      const run = localRun(server, { [QUESTION]: "" });
      await setupWizard(run.deps);
      assert.ok(run.prompter.asked.includes(QUESTION), run.prompter.asked.join("\n"));
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "this-computer");
      assert.ok(run.ui.events.includes("answered Default | this computer"));
      assert.equal((await loadSettings(join(root, "config.json"))).askedLocalDefault, true);

      // Already the default: a re-run asks nothing and says nothing about it.
      const again = localRun(server, {});
      await setupWizard(again.deps);
      assert.ok(!again.prompter.asked.some((question) => question.includes("default")));
      assert.ok(!again.ui.events.some((event) => event.includes("Default")));
    });

    it("keeps the server on no, says how to change it, and doesn't ask again on a re-run", async () => {
      const server = await serverFirst();
      const run = localRun(server, { [QUESTION]: "n" });
      await setupWizard(run.deps);
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "box");
      assert.ok(run.ui.events.includes("line info Default | still box · dl use this-computer to run here instead"), run.ui.events.join("\n"));

      const again = localRun(server, {});
      await setupWizard(again.deps);
      assert.ok(!again.prompter.asked.some((question) => question.includes("default")), "asked once");
      assert.ok(again.ui.events.includes("line info Default | still box · dl use this-computer to run here instead"));
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "box");
    });

    it("asks on a re-run when this computer was set up before dl asked", async () => {
      const server = await serverFirst();
      await saveRemote(local, join(root, "remotes.json"));
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "box");
      const run = localRun(server, { [QUESTION]: "y" });
      await setupWizard(run.deps);
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "this-computer");
    });

    it("without a terminal keeps the default and prints dl use this-computer", async () => {
      const server = await serverFirst();
      const run = localRun(server, {}, { interactive: false });
      await setupWizard(run.deps);
      assert.ok(!run.prompter.asked.some((question) => question.includes("default")));
      assert.equal((await loadRemotesFile(join(root, "remotes.json"))).default, "box");
      assert.ok(run.ui.events.includes("line info Default | still box · dl use this-computer to run here instead"));
      assert.equal((await loadSettings(join(root, "config.json"))).askedLocalDefault, undefined, "a later run at a terminal still asks");
    });
  });

  it("on Windows doesn't offer this computer: says why, then sets up a server", async () => {
    const server = new FakeSshServer();
    let called = false;
    const run = deps(server, { Server: "1", "GitHub CLI": "" }, {
      platform: "win32",
      localSetup: async () => { called = true; throw new Error("not on Windows"); },
    });
    const remote = await setupWizard(run.deps);
    assert.equal(remote?.name, "box");
    assert.equal(called, false);
    assert.ok(!run.prompter.asked.some((question) => question.includes("Where")), "no choice with one real option");
    const info = run.ui.events.find((event) => event.startsWith("line info On this computer"));
    assert.match(info ?? "", /isn't supported on Windows yet; connect a server instead[\s\S]*WSL 2/);
    assert.ok(run.ui.events.includes("answered Where | On my own server"));
  });

  describe("from dl run, with the place already chosen", () => {
    const local: RemoteServer = { name: "this-computer", url: "http://127.0.0.1:4096", token: "aster_x", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z" };

    it("this computer: no title, no Where, the keys and GitHub token that sandboxes need, and no session after Ready", async () => {
      const run = deps(new FakeSshServer(), { "GitHub CLI": "" }, { ...fakeLocal(local), openSession: undefined, place: "local" });
      assert.deepEqual(await setupWizard(run.deps), local);
      assert.ok(!run.prompter.asked.some((question) => question.includes("Where")), run.prompter.asked.join("\n"));
      assert.doesNotMatch(run.text(), /Where should (they|background tasks) run/);
      assert.deepEqual(run.connects, [{}], "the provider for the sandboxes, from Autopilot's picker");
      assert.ok(run.prompter.asked.some((question) => question.includes("Use your GitHub CLI login")), "the GitHub token is asked here, where pull requests need it");
      assert.match(run.text(), /✓ Ready · fits ~4 agents at once\n$/, "the task follows; no 'Type dl' hint");
    });

    it("a server: straight to which server", async () => {
      const run = deps(new FakeSshServer(), { Server: "1", "GitHub CLI": "" }, { openSession: undefined, place: "server" });
      assert.equal((await setupWizard(run.deps))?.name, "box");
      assert.ok(!run.prompter.asked.some((question) => question.includes("Where")));
    });

    it("asks where tasks run (this computer needs Docker), and on Windows goes to a server without asking", async () => {
      const chosen: SetupOptions[] = [];
      const setUp = async (options: SetupOptions) => { chosen.push(options); return 0; };
      let text = "";
      const io = { out: (chunk: string) => { text += chunk; }, err: (chunk: string) => { text += chunk; }, color: false };
      const prompter = new ScriptedPrompter({ "Where should background tasks run?": "This computer" });
      assert.equal(await setupForTasks({ io, terminal: true, prompter, platform: "darwin", setUp }), 0);
      assert.equal(chosen[0]!.place, "local");
      assert.deepEqual(prompter.asked.map((question) => question.trim()), ["Where should background tasks run?"]);
      assert.doesNotMatch(text, /Background tasks keep going/, "true only of a server, so it's said there");

      const asked: Array<{ question: string; options: string[] }> = [];
      const listing = (platform: NodeJS.Platform) => ({ select: async (question: string, list: Array<{ label: string; detail?: string }>) => {
        asked.push({ question: question.trim(), options: list.map((option) => `${option.label}${option.detail ? ` — ${option.detail}` : ""}`) });
        return { value: "server" };
      } }) as unknown as ScriptedPrompter;
      assert.equal(await setupForTasks({ io, terminal: true, prompter: listing("darwin"), platform: "darwin", setUp }), 0);
      assert.deepEqual(asked[0], { question: "Where should background tasks run?", options: ["My own server — keeps going when this laptop sleeps · needs SSH access", "This computer — needs Docker Desktop or OrbStack"] });
      assert.equal(chosen[1]!.place, "server");
      assert.equal(await setupForTasks({ io, terminal: true, prompter: listing("linux"), platform: "linux", setUp }), 0);
      assert.deepEqual(asked[1]!.options, ["My own server — keeps going when this laptop sleeps · needs SSH access", "This computer — needs Docker"]);

      const never = new ScriptedPrompter({});
      assert.equal(await setupForTasks({ io, terminal: true, prompter: never, platform: "win32", setUp }), 0);
      assert.deepEqual(never.asked, []);
      assert.equal(chosen[3]!.place, "server");
    });
  });

  describe("reusing the provider Autopilot already has", () => {
    const REUSED = { kind: "provider" as const, result: { provider: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "sk-deepseek-secretsecret", apiKeyEnv: "DEEPSEEK_API_KEY", keyRequired: true, model: "deepseek-v4-pro" } };

    it("reuses a provider with a key without opening the picker, and says so in one line", async () => {
      const server = new FakeSshServer();
      const run = deps(server, { Where: "2", Server: "1", "GitHub CLI": "" }, { autopilotProvider: async () => REUSED });
      await setupWizard(run.deps);
      assert.deepEqual(run.connects, [], "Autopilot's picker isn't run");
      assert.ok(run.ui.events.includes("line info Provider | Using your DeepSeek key from Autopilot. Change: dl provider"), run.ui.events.join("\n"));
      assert.deepEqual(server.answers.at(-1), { provider: WIRE_DEEPSEEK, githubToken: GH });
      assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { box: "deepseek-v4-pro" });
      for (const call of server.calls) assert.ok(!call.command.includes(REUSED.result.apiKey), "the key never appears in a command line");
    });

    it("reuses a keyless provider without asking, and the line has no 'key'", async () => {
      const server = new FakeSshServer();
      server.installed = true;
      server.keys.add("github");
      const run = deps(server, { Where: "2", Server: "1" }, {
        autopilotProvider: async () => ({ kind: "provider", result: { provider: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: null, apiKeyEnv: null, keyRequired: false, model: "qwen3:32b" } }),
      });
      await setupWizard(run.deps);
      assert.deepEqual(run.connects, []);
      assert.ok(run.ui.events.includes("line info Provider | Using your Ollama from Autopilot. Change: dl provider"));
      assert.deepEqual(server.answers.at(-1), { provider: { id: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: null, apiKeyEnv: null } });
      assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { box: "qwen3:32b" });
    });

    it("makes a server key for the free tier instead of copying the one-hour access token", async () => {
      const server = new FakeSshServer();
      const created: Array<{ origin: string; token: string; name: string }> = [];
      const run = deps(server, { Where: "2", Server: "1", "GitHub CLI": "" }, {
        autopilotProvider: async () => ({ kind: "free-tier", origin: "https://free.example.com", accessToken: "access-token", model: "gpt-6-luna" }),
        createServerKey: async (origin, token, name) => { created.push({ origin, token, name }); return { key: "dlk_583231_ab_secret" }; },
      });
      await setupWizard(run.deps);
      assert.deepEqual(run.connects, []);
      assert.deepEqual(created, [{ origin: "https://free.example.com", token: "access-token", name: "box" }]);
      assert.ok(run.ui.events.includes("line info Provider | Using your free tier account from Autopilot. Change: dl provider"));
      assert.deepEqual(server.answers.at(-1), {
        provider: { id: "directionally-local", baseUrl: "https://free.example.com/v1", apiKey: "dlk_583231_ab_secret", apiKeyEnv: "DIRECTIONALLY_LOCAL_API_KEY" },
        githubToken: GH,
      });
      assert.deepEqual((await loadSettings(join(root, "config.json"))).placeModels, { box: "gpt-6-luna" });
      for (const call of server.calls) assert.ok(!call.command.includes("access-token"), "the access token never reaches the server");
    });

    it("says why the free tier couldn't make a key, then falls back to the picker", async () => {
      const server = new FakeSshServer();
      const run = deps(server, { Where: "2", Server: "1", "GitHub CLI": "" }, {
        autopilotProvider: async () => ({ kind: "free-tier", origin: "https://free.example.com", accessToken: "access-token" }),
        createServerKey: async () => ({ problem: "the free tier's server-key limit is reached" }),
      });
      await setupWizard(run.deps);
      assert.ok(run.ui.events.includes("line info Provider | Couldn't reuse your free tier account (the free tier's server-key limit is reached); asking instead."), run.ui.events.join("\n"));
      assert.deepEqual(run.connects, [{}], "the picker opens as before");
      assert.deepEqual(server.answers.at(-1), { provider: WIRE_DEEPSEEK, githubToken: GH });
    });

    it("opens the picker when Autopilot has nothing chosen yet", async () => {
      const server = new FakeSshServer();
      const run = deps(server, { Where: "2", Server: "1", "GitHub CLI": "" }, { autopilotProvider: async () => undefined });
      await setupWizard(run.deps);
      assert.deepEqual(run.connects, [{}]);
      assert.ok(run.ui.events.includes("line done Provider | DeepSeek · deepseek-v4-pro · key stays on your server"));
    });
  });
});
