import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { GPU_FIRST_RUN_HINT, main, splitPassthrough, type MainOptions } from "../cli.js";
import { PATHS } from "../layout.js";
import { PAIRED_NAME } from "../local/layout.js";
import { ScriptedPrompter } from "../prompt.js";
import { fakeTunnels, type FakeTunnel } from "../test-support/fake-tunnel.js";
import { DEFAULT_MODEL, type LaptopIO } from "./commands.js";
import { loadRemotes, saveRemote, type RemoteServer } from "./config.js";
import type { SetupOptions } from "./setup.js";
import { autopilotOnPath, bundledAutopilot, openSession, planSession, startHere, supportsAttachRemote, type AutopilotCommand, type SessionChild, type SessionInput, type SessionSpawner } from "./session.js";
import { MAX_HANDOFFS } from "./gpu-handoff.js";
import type { LocalModel } from "./local-agents.js";
import { loadSessions, rememberSession } from "./session-store.js";
import { loadSettings, placeModel } from "./settings.js";
import { createOpener, type RemoteOpener } from "./tunnel.js";

/** Every "update dl" hint says dl update, however dl was installed. */
const UPDATE = "dl update";

const TOKEN = "aster_laptop_token_0000000000000000000000000000000000";
const NEW_ID = "7c1d2e3f-0000-4000-8000-000000000000";
const NEW_ID_1 = "7c1d2e3f-0000-4000-8000-000000000001";
const OLD_ID = "3f2a9c1e-0000-4000-8000-000000000000";
const OTHER_ID = "9a8b7c6d-0000-4000-8000-000000000000";
const CHAT_ID = "c0ffee00-0000-4000-8000-000000000000";
const CHAT_ID_1 = "c0ffee00-0000-4000-8000-000000000001";

/** The parts of the API a session asks for: workspaces, models, and one conversation. */
class FakeApi {
  models = ["01-ai/yi-large", DEFAULT_MODEL];
  /** A newer server also says which provider the catalog comes from, and its default model. */
  provider: { id: string; name: string } | undefined;
  defaultModel: string | undefined;
  /** Conversation ID -> status; missing means 404. */
  readonly conversations = new Map<string, string>();
  /** Conversation ID -> the run it's working on, for the ones that are live. */
  readonly activeRuns = new Map<string, string>();
  /** Conversation ID -> its model, for the ones /model switched from the server's default. */
  readonly conversationModels = new Map<string, string>();
  readonly requests: string[] = [];
  private server: Server | undefined;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const path = new URL(req.url ?? "/", this.url).pathname;
    this.requests.push(`${req.method} ${path}`);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: "invalid_credential", message: "no" } });
    if (path === "/api/v1/workspaces") return send(200, { workspaces: [{ id: "default", displayName: "Default" }] });
    if (path === "/api/v1/models") return send(200, { models: this.models, ...(this.provider ? { provider: this.provider } : {}), ...(this.defaultModel ? { defaultModel: this.defaultModel } : {}) });
    if (path === "/api/v1/conversations") return send(200, { conversations: [] });
    const id = decodeURIComponent(path.replace(/^\/api\/v1\/conversations\//, ""));
    const status = this.conversations.get(id);
    if (status) return send(200, { conversationId: id, workspaceId: "default", model: this.conversationModels.get(id) ?? DEFAULT_MODEL, status, activeRunId: this.activeRuns.get(id) ?? null, lastEventId: 1, createdAt: "", updatedAt: "", kind: id.startsWith("c") ? "chat" : "code", ...(id.startsWith("c") ? {} : { repository: "me/app" }) });
    send(404, { error: { code: "not_found", message: "No such conversation" } });
  }
}

interface Launch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  patch?: string;
  patchMode?: number;
  /** Set when the fake refused a flag combination, as the real attach-remote does. */
  refused?: string;
  /** Whether every tunnel was still open when Autopilot started. */
  tunnelsOpen?: boolean;
}

/**
 * A stand-in for `autopilot attach-remote`: records how it was started, writes the state file
 * the way Autopilot does once the conversation exists, and exits with `code` (unless held).
 */
class FakeAutopilot {
  readonly launches: Launch[] = [];
  readonly children: Array<EventEmitter & SessionChild & { signals: string[] }> = [];
  code = 0;
  hold = false;
  /** The model /model switches to during the session (set between launches to simulate it). */
  switchTo: string | undefined;
  tunnels: FakeTunnel[] = [];
  private codeCount = 0;
  private chatCount = 0;

  constructor(private readonly api: FakeApi) {}

  /** A new conversation's id: the first is the one tests name, later ones count up. */
  private nextId(chat: boolean): string {
    const count = chat ? this.chatCount++ : this.codeCount++;
    const base = chat ? CHAT_ID : NEW_ID;
    return count === 0 ? base : `${base.slice(0, -1)}${count}`;
  }

  readonly spawn = (command: string, args: string[], env: NodeJS.ProcessEnv): SessionChild => {
    const launch: Launch = { command, args, env, tunnelsOpen: this.tunnels.every((tunnel) => !tunnel.killed) };
    this.launches.push(launch);
    const child = Object.assign(new EventEmitter(), {
      signals: [] as string[],
      kill(signal?: NodeJS.Signals) {
        child.signals.push(signal ?? "SIGTERM");
        setImmediate(() => child.emit("exit", null, signal ?? "SIGTERM"));
        return true;
      },
    });
    this.children.push(child);
    void (async () => {
      const flag = (name: string) => args[args.indexOf(name) + 1];
      // Like the real attach-remote (checkFlags): reconnecting refuses every creation flag, exit 2.
      const creation = ["--workspace", "--kind", "--repo", "--model", "--base-commit", "--patch-file"].filter((name) => args.includes(name));
      if (args.includes("--conversation") && creation.length > 0) {
        launch.refused = `--conversation with ${creation.join(", ")}`;
        setImmediate(() => child.emit("exit", 2, null));
        return;
      }
      const patchFile = args.includes("--patch-file") ? flag("--patch-file") : undefined;
      if (patchFile) {
        launch.patch = await readFile(patchFile, "utf8");
        launch.patchMode = (await stat(patchFile)).mode & 0o777;
      }
      const chat = args.includes("--kind") && flag("--kind") === "chat";
      const id = args.includes("--conversation") ? flag("--conversation")! : this.nextId(chat);
      this.api.conversations.set(id, "ready");
      // The conversation runs on the model it was created with until /model switches it.
      const launchModel = args.includes("--model") ? flag("--model") : undefined;
      if (launchModel) this.api.conversationModels.set(id, launchModel);
      if (this.switchTo) this.api.conversationModels.set(id, this.switchTo);
      await writeFile(flag("--state-file")!, JSON.stringify(chat ? { conversationId: id } : { conversationId: id, branch: `aster/${id.slice(0, 8)}`, repository: flag("--repo") ?? "me/app" }));
      if (!this.hold) child.emit("exit", this.code, null);
    })();
    return child;
  };
}

const roots: string[] = [];
let root: string;
let api: FakeApi;
let autopilot: FakeAutopilot;
const previous = { remotes: process.env.AUTOPILOT_REMOTES_FILE, xdg: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME };

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dl-session-test-")));
  roots.push(root);
  process.env.AUTOPILOT_REMOTES_FILE = join(root, "remotes.json");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  // dl model's state and the box's agent choice (agent.json) live here, never in the real home.
  process.env.XDG_STATE_HOME = join(root, "state");
  api = new FakeApi();
  await api.start();
  autopilot = new FakeAutopilot(api);
});

afterEach(async () => {
  await api.stop();
  for (const [key, value] of [["AUTOPILOT_REMOTES_FILE", previous.remotes], ["XDG_CONFIG_HOME", previous.xdg], ["XDG_STATE_HOME", previous.state]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AUTOPILOT: AutopilotCommand = { command: "/usr/local/bin/node", args: ["/opt/dl/node_modules/autopilot-ai/bin/autopilot.mjs"] };

function place(name: string, url: string, extra: Partial<RemoteServer> = {}): RemoteServer {
  return { name, url, token: TOKEN, credentialId: `cred-${name}`, expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T00:00:00.000Z", ...extra };
}

function capture(): LaptopIO & { text: () => string } {
  let text = "";
  return { out: (chunk) => { text += chunk; }, err: (chunk) => { text += chunk; }, color: false, text: () => text };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
}

/** A clone with one pushed commit whose origin says GitHub (the commits come from a local bare repository). */
async function checkout(name = "checkout"): Promise<string> {
  const origin = join(root, `${name}-origin.git`);
  const dir = join(root, name);
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  execFileSync("git", ["clone", "--quiet", origin, dir], { stdio: "ignore" });
  await writeFile(join(dir, "README.md"), "hello\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "initial");
  git(dir, "push", "--quiet", "origin", "main");
  git(dir, "remote", "set-url", "origin", "git@github.com:me/app.git");
  return dir;
}

function session(input: Partial<SessionInput> & { cwd: string }, io: LaptopIO): Promise<number | undefined> {
  return openSession({
    autopilot: async () => AUTOPILOT,
    probe: async () => true,
    placeModel: async () => undefined,
    spawn: autopilot.spawn,
    signals: new EventEmitter(),
    ...input,
  }, io);
}

const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

describe("dl inside a project", () => {
  it("starts a new conversation every time, and dl -c reopens the latest", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    await writeFile(join(dir, "README.md"), "hello\nlocal edit\n");
    const first = capture();
    assert.equal(await session({ cwd: dir }, first), 0);

    const launch = autopilot.launches[0]!;
    assert.equal(launch.command, AUTOPILOT.command);
    const args = launch.args.slice(1);
    assert.equal(launch.args[0], AUTOPILOT.args[0]);
    assert.equal(args[0], "attach-remote");
    assert.equal(flag(args, "--workspace"), "default");
    assert.equal(flag(args, "--repo"), "me/app");
    assert.equal(flag(args, "--model"), DEFAULT_MODEL);
    assert.equal(flag(args, "--base-commit"), git(dir, "rev-parse", "HEAD"));
    assert.equal(flag(args, "--title"), "dl-test · me/app");
    assert.equal(args.includes("--conversation"), false);
    assert.match(launch.patch ?? "", /\+local edit/);
    assert.equal(launch.patchMode, 0o600);
    assert.equal(existsSync(flag(args, "--patch-file")!), false, "the patch file is deleted afterwards");
    assert.equal(existsSync(flag(args, "--state-file")!), false, "so is the state file");
    assert.equal(launch.env.AUTOPILOT_REMOTE_URL, api.url);
    assert.equal(launch.env.AUTOPILOT_REMOTE_TOKEN, TOKEN);
    assert.ok(!launch.args.some((arg) => arg.includes(TOKEN)), "the token is never in argv");
    assert.match(first.text(), /· Connecting to dl-test · me\/app … {2}\(new conversation from [0-9a-f]{7} \+ 1 local change, deepseek\/deepseek-v4\.1-flash-1214\)\n/);
    assert.match(first.text(), /It keeps running on dl-test\. Type dl -c here to come back, or dl runs\.\n/);

    const file = join(root, "config", "directionallylocal", "sessions.json");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, "config", "directionallylocal"))).mode & 0o777, 0o700);
    assert.deepEqual((await loadSessions(file)).map(({ updatedAt: _, ...entry }) => entry), [
      { place: "dl-test", repository: "me/app", root: dir, conversationId: NEW_ID, branch: "aster/7c1d2e3f" },
    ]);

    // Bare dl again: another conversation, not the first one.
    const again = capture();
    assert.equal(await session({ cwd: join(dir) }, again), 0);
    const second = autopilot.launches[1]!.args.slice(1);
    assert.equal(second.includes("--conversation"), false);
    assert.equal(flag(second, "--repo"), "me/app");
    assert.match(again.text(), /new conversation from/);
    assert.deepEqual((await loadSessions(file)).map((entry) => entry.conversationId).sort(), [NEW_ID, NEW_ID_1].sort());

    // dl -c: the latest one started from this checkout.
    const resumed = capture();
    assert.equal(await session({ cwd: join(dir), continue: true }, resumed), 0);
    const reconnect = autopilot.launches[2]!.args.slice(1);
    assert.equal(flag(reconnect, "--conversation"), NEW_ID_1);
    assert.equal(reconnect.includes("--workspace"), false);
    assert.equal(reconnect.includes("--patch-file"), false);
    assert.match(resumed.text(), /Connecting to dl-test · me\/app … {2}\(7c1d2e3f\)/);
    assert.equal((await loadSessions(file)).length, 2);
  });

  it("uses the server's default model when the place has none saved", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    api.models = ["01-ai/yi-large", "moonshotai/kimi-k2.6"];
    api.provider = { id: "openrouter", name: "OpenRouter" };
    api.defaultModel = "moonshotai/kimi-k2.6";
    const dir = await checkout();
    assert.equal(await session({ cwd: dir }, capture()), 0);
    assert.equal(flag(autopilot.launches[0]!.args, "--model"), "moonshotai/kimi-k2.6", "the server's default, not a hard-coded id");
  });

  it("remembers a model switched to inside a session, and the next one starts on it", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    autopilot.switchTo = "01-ai/yi-large";
    assert.equal(await session({ cwd: dir }, capture()), 0);
    assert.equal(flag(autopilot.launches[0]!.args, "--model"), DEFAULT_MODEL);
    assert.deepEqual((await loadSettings()).placeModels, { "dl-test": "01-ai/yi-large" }, "the /model switch is the place's model now");

    // The next session (reading dl's settings, as the real placeModel does) starts on it.
    autopilot.switchTo = undefined;
    assert.equal(await session({ cwd: dir, placeModel: (name) => placeModel(name) }, capture()), 0);
    assert.equal(flag(autopilot.launches[1]!.args, "--model"), "01-ai/yi-large");
    assert.deepEqual((await loadSettings()).placeModels, { "dl-test": "01-ai/yi-large" }, "unchanged without a switch");

    // Resuming a conversation and switching there remembers too.
    const resumed = capture();
    autopilot.switchTo = DEFAULT_MODEL;
    assert.equal(await session({ cwd: dir, continue: true }, resumed), 0);
    assert.deepEqual((await loadSettings()).placeModels, { "dl-test": DEFAULT_MODEL });
  });

  it("a model named with -m is used for that session only, not remembered", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    assert.equal(await session({ cwd: dir, model: "01-ai/yi-large" }, capture()), 0);
    assert.equal(flag(autopilot.launches[0]!.args, "--model"), "01-ai/yi-large");
    assert.deepEqual((await loadSettings()).placeModels, undefined, "-m stays a one-off");
  });

  it("asks before sending local changes that look like a key, and starts from the base commit", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    await writeFile(join(dir, "connect.test.ts"), 'const apiKey = "sk-deepseek-1234567890abcdefghij";\n');
    const prompter = new ScriptedPrompter({ "How should this session start?": "" });
    const io = capture();
    assert.equal(await session({ cwd: dir, prompter }, io), 0);
    assert.match(io.text(), /! Your local changes include something that looks like an API key:\n {4}connect\.test\.ts:1\n/);
    assert.match(io.text(), /Agents get a copy of your changes, and keys never leave this computer\./);
    assert.ok(prompter.asked.some((question) => question.includes("How should this session start?")), prompter.asked.join("\n"));
    const args = autopilot.launches[0]!.args;
    assert.equal(args.includes("--patch-file"), false, "no patch is sent");
    assert.equal(flag(args, "--base-commit"), git(dir, "rev-parse", "HEAD"));
    assert.match(io.text(), /new conversation from [0-9a-f]{7}, /, "the detail says no local changes");
  });

  it("Cancel at that question opens nothing", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    await writeFile(join(dir, "connect.test.ts"), 'const apiKey = "sk-deepseek-1234567890abcdefghij";\n');
    const prompter = new ScriptedPrompter({ "How should this session start?": "cancel" });
    assert.equal(await session({ cwd: dir, prompter }, capture()), 130);
    assert.equal(autopilot.launches.length, 0, "no session");
  });

  it("dl --no-local-changes sends no patch and asks nothing", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    await writeFile(join(dir, "connect.test.ts"), 'const apiKey = "sk-deepseek-1234567890abcdefghij";\n');
    const prompter = new ScriptedPrompter({});
    const io = capture();
    assert.equal(await session({ cwd: dir, noLocalChanges: true, prompter }, io), 0);
    assert.deepEqual(prompter.asked, [], "nothing to ask");
    assert.equal(autopilot.launches[0]!.args.includes("--patch-file"), false);
    assert.doesNotMatch(io.text(), /looks like an API key/);
  });

  it("says how to start without local changes when attach-remote refuses the patch", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    autopilot.code = 3;
    const io = capture();
    assert.equal(await session({ cwd: dir }, io), 1);
    assert.match(io.text(), /Start without your local changes: dl --no-local-changes/);
  });

  it("dl -c picks the latest conversation for this folder and place", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    await saveRemote(place("other", api.url));
    const dir = await checkout();
    const clone = await checkout("second");
    await rememberSession({ place: "dl-test", repository: "me/app", root: dir, conversationId: OLD_ID });
    await rememberSession({ place: "dl-test", repository: "me/app", root: dir, conversationId: NEW_ID });
    await rememberSession({ place: "other", repository: "me/app", root: dir, conversationId: OTHER_ID });
    for (const id of [OLD_ID, NEW_ID, OTHER_ID]) api.conversations.set(id, "completed");

    const byDefault = capture();
    assert.equal(await session({ cwd: dir, continue: true }, byDefault), 0);
    assert.equal(flag(autopilot.launches[0]!.args, "--conversation"), NEW_ID, "the latest here on the default place");
    // Two places: the line says why this one, and how to pick the other (once, not a second "on dl-test").
    assert.match(byDefault.text(), /· Connecting to dl-test \(default\) · me\/app … .*\n {4}dl use NAME to change where dl runs\n/);
    assert.equal(byDefault.text().match(/dl-test/g)?.length, 2, "the place is named on the Connecting line and the goodbye line only");

    const named = capture();
    assert.equal(await session({ cwd: dir, server: "other", continue: true }, named), 0);
    assert.equal(flag(autopilot.launches[1]!.args, "--conversation"), OTHER_ID, "another place keeps its own");
    assert.match(named.text(), /· Connecting to other · me\/app/);
    assert.doesNotMatch(named.text(), /dl use NAME/, "a place named with --server needs no hint");

    // Another checkout has no earlier session here: -c starts a new one.
    const elsewhere = capture();
    assert.equal(await session({ cwd: clone, continue: true }, elsewhere), 0);
    assert.equal(flag(autopilot.launches[2]!.args, "--conversation"), undefined);
    assert.match(elsewhere.text(), /! No earlier session here; starting a new one\./);

    // Bare dl here starts another, not the latest.
    assert.equal(await session({ cwd: dir }, capture()), 0);
    assert.equal(flag(autopilot.launches[3]!.args, "--conversation"), undefined);
  });

  it("dl -c starts a new conversation when the remembered one is gone", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    for (const status of [undefined, "destroyed"]) {
      await rememberSession({ place: "dl-test", repository: "me/app", root: dir, conversationId: OLD_ID });
      api.conversations.delete(OLD_ID);
      if (status) api.conversations.set(OLD_ID, status);
      const io = capture();
      assert.equal(await session({ cwd: dir, continue: true }, io), 0);
      assert.match(io.text(), /! The last conversation for me\/app on dl-test is gone; starting a new one\./);
      assert.equal(flag(autopilot.launches.at(-1)!.args, "--conversation"), undefined);
      assert.equal(flag(autopilot.launches.at(-1)!.args, "--repo"), "me/app");
      assert.ok(!(await loadSessions()).some((entry) => entry.conversationId === OLD_ID), "the gone one is forgotten");
    }
  });

  it("dl new is an alias of bare dl: a new conversation, the old one stays in the history", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    await rememberSession({ place: "dl-test", repository: "me/app", root: dir, conversationId: OLD_ID });
    api.conversations.set(OLD_ID, "ready");
    assert.equal(await session({ cwd: dir }, capture()), 0);
    assert.equal(flag(autopilot.launches[0]!.args, "--conversation"), undefined);
    assert.deepEqual((await loadSessions()).map((entry) => entry.conversationId).sort(), [NEW_ID, OLD_ID].sort());
  });

  it("says in one line when an earlier session here is still live", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    const clone = await checkout("second");
    await rememberSession({ place: "dl-test", repository: "me/app", root: dir, conversationId: OLD_ID });
    api.conversations.set(OLD_ID, "running");
    api.activeRuns.set(OLD_ID, "run-1");

    const working = capture();
    assert.equal(await session({ cwd: dir }, working), 0);
    assert.match(working.text(), / {2}1 earlier session here is still working · dl -c to rejoin\n/);
    assert.equal(working.text().match(/earlier session/g)?.length, 1, "one line, nothing else");

    // Waiting for the person reads differently.
    api.conversations.set(OLD_ID, "waiting_approval");
    api.activeRuns.delete(OLD_ID);
    const waiting = capture();
    assert.equal(await session({ cwd: dir }, waiting), 0);
    assert.match(waiting.text(), /1 earlier session here is waiting for you · dl -c to rejoin/);

    // Two live ones: plural.
    api.conversations.set(NEW_ID, "running");
    api.activeRuns.set(NEW_ID, "run-2");
    const both = capture();
    assert.equal(await session({ cwd: dir }, both), 0);
    assert.match(both.text(), /2 earlier sessions here are still working · dl -c to rejoin/);

    // Nothing live: no line.
    for (const id of [OLD_ID, NEW_ID]) {
      api.conversations.set(id, "completed");
      api.activeRuns.delete(id);
    }
    const quiet = capture();
    assert.equal(await session({ cwd: dir }, quiet), 0);
    assert.doesNotMatch(quiet.text(), /earlier session/);

    // Another checkout has no earlier session here, so nothing to say.
    api.conversations.set(OLD_ID, "running");
    api.activeRuns.set(OLD_ID, "run-1");
    const elsewhere = capture();
    assert.equal(await session({ cwd: clone }, elsewhere), 0);
    assert.doesNotMatch(elsewhere.text(), /earlier session/);
  });

  it("holds the SSH tunnel open for the whole session and closes it when Autopilot exits", { timeout: 30_000 }, async () => {
    await saveRemote(place("box", "http://127.0.0.1:4096", { ssh: { target: "root@203.0.113.10" } }));
    const tunnels = fakeTunnels(Number(new URL(api.url).port), { delayMs: 5 });
    autopilot.tunnels = tunnels.spawned;
    const open = createOpener({ spawn: tunnels.spawn, pollMs: 5 });
    const dir = await checkout();
    assert.equal(await session({ cwd: dir, open }, capture()), 0);
    assert.equal(tunnels.spawned.length, 1);
    const launch = autopilot.launches[0]!;
    assert.equal(launch.tunnelsOpen, true, "open while Autopilot runs");
    const port = Number(tunnels.spawned[0]!.args.at(-2)!.split(":")[1]);
    assert.equal(launch.env.AUTOPILOT_REMOTE_URL, `http://127.0.0.1:${port}`, "Autopilot talks to the local end of the tunnel");
    assert.equal(tunnels.spawned[0]!.killed, true, "closed afterwards");
  });

  it("doesn't stop on Ctrl-C while Autopilot runs, and passes SIGTERM and SIGHUP on", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    const signals = new EventEmitter();
    autopilot.hold = true;
    const io = capture();
    const running = session({ cwd: dir, signals }, io);
    while (autopilot.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const child = autopilot.children[0]!;
    signals.emit("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(child.signals, [], "Autopilot gets Ctrl-C from the terminal itself");
    signals.emit("SIGTERM");
    assert.equal(await running, 1);
    assert.deepEqual(child.signals, ["SIGTERM"]);
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) assert.equal(signals.listenerCount(name), 0, `${name} handler removed`);
    assert.doesNotMatch(io.text(), /It keeps running/);
    assert.deepEqual((await loadSessions()).map((entry) => entry.conversationId), [NEW_ID], "remembered even so");
  });

  it("Ctrl-C before Autopilot starts stops dl and closes the connection", async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    const signals = new EventEmitter();
    let closed = false;
    const open: RemoteOpener = async () => {
      setTimeout(() => signals.emit("SIGINT"), 5);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { url: api.url, close: async () => { closed = true; } };
    };
    const running = session({ cwd: dir, signals, open }, capture());
    assert.equal(await running, 130);
    assert.equal(closed, true);
    assert.equal(autopilot.launches.length, 0);
  });

  it("opens a new chat outside a repository every time, with the place's default model", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    api.models = ["deepseek-v4-pro", "deepseek-v4-flash"];
    api.provider = { id: "deepseek", name: "DeepSeek" };
    api.defaultModel = "deepseek-v4-pro";
    const plain = join(root, "plain");
    await mkdir(plain);
    const first = capture();
    assert.equal(await session({ cwd: plain }, first), 0);
    const args = autopilot.launches[0]!.args.slice(1);
    assert.equal(args[0], "attach-remote");
    assert.equal(flag(args, "--kind"), "chat");
    assert.equal(flag(args, "--workspace"), "default");
    assert.equal(flag(args, "--model"), "deepseek-v4-pro", "the model chosen in Autopilot's picker, as the place reports it");
    assert.equal(flag(args, "--title"), "dl-test · chat");
    assert.ok(!args.includes("--repo") && !args.includes("--base-commit") && !args.includes("--patch-file"), "no repository, no snapshot");
    assert.match(first.text(), /· Connecting to dl-test · chat … {2}\(new chat, deepseek-v4-pro\)\n/);
    assert.match(first.text(), /It keeps running on dl-test\. Type dl -c here to come back/);
    assert.deepEqual((await loadSessions()).map(({ updatedAt: _, ...entry }) => entry), [{ place: "dl-test", root: await realpath(plain), kind: "chat", conversationId: CHAT_ID }]);

    // Bare dl again in the same directory: another chat, not the first one.
    const again = capture();
    assert.equal(await session({ cwd: plain }, again), 0);
    assert.equal(flag(autopilot.launches[1]!.args, "--conversation"), undefined);
    assert.equal(flag(autopilot.launches[1]!.args, "--kind"), "chat");
    assert.match(again.text(), /new chat, deepseek-v4-pro/);

    // dl -c: the latest chat here, with no creation flags (attach-remote refuses them).
    const resumed = capture();
    assert.equal(await session({ cwd: plain, continue: true }, resumed), 0);
    assert.equal(flag(autopilot.launches[2]!.args, "--conversation"), CHAT_ID_1);
    assert.equal(autopilot.launches[2]!.args.includes("--kind"), false, "reopening passes no creation flags, which attach-remote refuses");
    assert.equal(autopilot.launches[2]!.refused, undefined);
    assert.match(resumed.text(), /Connecting to dl-test · chat … {2}\(c0ffee00\)/);

    // Another directory gets its own.
    const other = join(root, "other");
    await mkdir(other);
    assert.equal(await session({ cwd: other }, capture()), 0);
    assert.equal(flag(autopilot.launches[3]!.args, "--conversation"), undefined);
    assert.equal((await loadSessions()).length, 3);

    // dl new: the same as bare dl.
    assert.equal(await session({ cwd: plain }, capture()), 0);
    assert.equal(flag(autopilot.launches[4]!.args, "--conversation"), undefined);
    assert.equal((await loadSessions()).length, 4);
  });

  it("opens a chat in a repository that can't have a code session, saying why in one line", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const elsewhere = join(root, "gitlab");
    git(root, "init", "--quiet", elsewhere);
    git(elsewhere, "remote", "add", "origin", "https://gitlab.com/me/app.git");
    const io = capture();
    assert.equal(await session({ cwd: elsewhere }, io), 0);
    assert.match(io.text(), /! gitlab's origin isn't on GitHub, so this is a chat, not a session on its code\.\n\n {2}· Connecting to dl-test · chat …/);
    assert.equal(flag(autopilot.launches[0]!.args, "--kind"), "chat");
    assert.deepEqual(await planSession(elsewhere), { kind: "chat", root: await realpath(elsewhere), note: "gitlab's origin isn't on GitHub, so this is a chat, not a session on its code." });

    const noRemote = join(root, "loose");
    git(root, "init", "--quiet", noRemote);
    assert.match((await planSession(noRemote)).note ?? "", /loose has no origin remote, so this is a chat/);

    // A GitHub repository with nothing pushed yet can't start a code session: the note, and no chat in its place.
    const fresh = join(root, "fresh");
    git(root, "init", "--quiet", fresh);
    git(fresh, "remote", "add", "origin", "https://github.com/me/fresh.git");
    const empty = capture();
    assert.equal(await session({ cwd: fresh }, empty), undefined);
    assert.match(empty.text(), /! This repository has no commits yet; push a first commit before running remotely\./);
    assert.equal(autopilot.launches.length, 1);
  });

  it("says to pick a place when several are set up and none is the default", async () => {
    await saveRemote(place("a", api.url));
    await saveRemote(place("b", api.url));
    const file = JSON.parse(await readFile(process.env.AUTOPILOT_REMOTES_FILE!, "utf8")) as Record<string, unknown>;
    delete file.default;
    await writeFile(process.env.AUTOPILOT_REMOTES_FILE!, JSON.stringify(file));
    const io = capture();
    assert.equal(await session({ cwd: await checkout() }, io), undefined);
    assert.match(io.text(), /! Several places are set up \(a, b\)\. Pick one with --server NAME/);
    await assert.rejects(() => session({ cwd: join(root, "checkout"), server: "nope" }, capture()), /Nothing named "nope" is set up/);
  });

  it("says how to update when Autopilot is missing or too old", { timeout: 30_000 }, async () => {
    await saveRemote(place("dl-test", api.url));
    const dir = await checkout();
    const missing = capture();
    assert.equal(await session({ cwd: dir, autopilot: async () => undefined }, missing), 1);
    assert.match(missing.text(), new RegExp(`✗ The Autopilot that comes with dl isn't installed\\. Update: ${UPDATE}`));
    const old = capture();
    assert.equal(await session({ cwd: dir, probe: async () => false }, old), 1);
    assert.match(old.text(), new RegExp(`✗ The Autopilot that comes with dl is too old to open a session\\. Update: ${UPDATE}`));
    assert.equal(autopilot.launches.length, 0);
    autopilot.code = 2;
    const unknown = capture();
    assert.equal(await session({ cwd: dir }, unknown), 1);
    assert.match(unknown.text(), new RegExp(`too old to open a session\\. Update: ${UPDATE}`));
    const failed = capture();
    autopilot.code = 1;
    assert.equal(await session({ cwd: dir }, failed), 1);
    assert.doesNotMatch(failed.text(), /Update:|It keeps running/, "Autopilot already said what went wrong");
  });
});

/** A stand-in for plain `autopilot`: records how it was started and exits with `code` (unless held). */
class FakePlainAutopilot {
  readonly launches: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string | undefined }> = [];
  readonly children: Array<EventEmitter & SessionChild & { signals: string[] }> = [];
  code: number | null = 0;
  hold = false;
  readonly spawn: SessionSpawner = (command, args, env, options = {}) => {
    this.launches.push({ command, args, env, cwd: options.cwd });
    const child = Object.assign(new EventEmitter(), {
      signals: [] as string[],
      kill(signal?: NodeJS.Signals) {
        child.signals.push(signal ?? "SIGTERM");
        setImmediate(() => child.emit("exit", null, signal ?? "SIGTERM"));
        return true;
      },
    });
    this.children.push(child);
    if (!this.hold) setImmediate(() => child.emit("exit", this.code, null));
    return child;
  };
}

describe("dl on this computer", () => {
  let plain: FakePlainAutopilot;
  beforeEach(() => { plain = new FakePlainAutopilot(); });
  const local = (input: Partial<SessionInput> & { cwd: string }, io: LaptopIO) => session({ spawn: plain.spawn, ...input }, io);

  it("starts plain autopilot in this folder, a new session every time, with nothing sent anywhere", async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    const dir = await checkout();
    await writeFile(join(dir, "README.md"), "hello\nlocal edit\n");
    const io = capture();
    assert.equal(await local({ cwd: dir }, io), 0);
    assert.equal(await local({ cwd: dir }, io), 0);
    assert.equal(plain.launches.length, 2);
    for (const launch of plain.launches) {
      assert.equal(launch.command, AUTOPILOT.command);
      assert.deepEqual(launch.args, AUTOPILOT.args, "just `autopilot`: no attach-remote, no flags");
      assert.equal(launch.cwd, dir);
      assert.equal(launch.env.AUTOPILOT_REMOTE_URL, undefined);
      assert.equal(launch.env.AUTOPILOT_REMOTE_TOKEN, undefined);
    }
    assert.equal(io.text(), "", "dl gets out of the way: Autopilot owns the terminal");
    assert.deepEqual(api.requests, [], "the local server isn't asked anything");
    assert.equal(autopilot.launches.length, 0);
    assert.deepEqual(await loadSessions(), [], "nothing remembered: going back is Autopilot's /resume and -c");
  });

  it("works in a folder that isn't a git repository, or whose origin isn't on GitHub", async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    const loose = join(root, "loose");
    await mkdir(loose);
    const gitlab = join(root, "gitlab");
    git(root, "init", "--quiet", gitlab);
    git(gitlab, "remote", "add", "origin", "https://gitlab.com/me/app.git");
    const fresh = join(root, "fresh");
    git(root, "init", "--quiet", fresh);
    git(fresh, "remote", "add", "origin", "https://github.com/me/fresh.git");
    for (const dir of [loose, gitlab, fresh]) {
      const io = capture();
      assert.equal(await local({ cwd: dir }, io), 0, dir);
      assert.equal(plain.launches.at(-1)!.cwd, dir);
      assert.equal(io.text(), "", "no chat note, no push-first note");
    }
  });

  it("dl -c is autopilot -c; -m and what came after -- pass through", async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    const dir = join(root, "plain");
    await mkdir(dir);
    assert.equal(await local({ cwd: dir, continue: true }, capture()), 0);
    assert.deepEqual(plain.launches[0]!.args, [...AUTOPILOT.args, "-c"]);
    assert.equal(await local({ cwd: dir, model: "deepseek-v4-pro", args: ["--session", "abc", "fix it"] }, capture()), 0);
    assert.deepEqual(plain.launches[1]!.args, [...AUTOPILOT.args, "-m", "deepseek-v4-pro", "--session", "abc", "fix it"]);
    assert.equal(await local({ cwd: dir, continue: true, args: ["--verbose"] }, capture()), 0);
    assert.deepEqual(plain.launches[2]!.args, [...AUTOPILOT.args, "-c", "--verbose"]);
  });

  it("returns Autopilot's exit code, and says how to update when it's missing", async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    const dir = join(root, "plain");
    await mkdir(dir);
    plain.code = 7;
    assert.equal(await local({ cwd: dir }, capture()), 7);
    const missing = capture();
    assert.equal(await local({ cwd: dir, autopilot: async () => undefined }, missing), 1);
    assert.match(missing.text(), /✗ Autopilot isn't installed: dl autopilot downloads it\./);
  });

  it("leaves Ctrl-C to Autopilot and passes SIGTERM and SIGHUP on", async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    const dir = join(root, "plain");
    await mkdir(dir);
    const signals = new EventEmitter();
    plain.hold = true;
    const running = local({ cwd: dir, signals }, capture());
    while (plain.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const child = plain.children[0]!;
    signals.emit("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(child.signals, [], "Autopilot gets Ctrl-C from the terminal itself");
    signals.emit("SIGHUP");
    assert.equal(await running, 129);
    assert.deepEqual(child.signals, ["SIGHUP"]);
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) assert.equal(signals.listenerCount(name), 0, `${name} handler removed`);
  });

  it("with a server too, the default place decides, and --server forces the server", { timeout: 30_000 }, async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    await saveRemote(place("box", api.url));
    const dir = await checkout();
    // This computer is the default (the first one set up): plain autopilot.
    assert.equal(await local({ cwd: dir }, capture()), 0);
    assert.equal(plain.launches.length, 1);
    // --server box: attach-remote on the server, unchanged.
    const named = capture();
    assert.equal(await session({ cwd: dir, server: "box" }, named), 0);
    assert.equal(autopilot.launches.length, 1);
    assert.equal(autopilot.launches[0]!.args[1], "attach-remote");
    assert.equal(flag(autopilot.launches[0]!.args, "--repo"), "me/app");
    assert.match(named.text(), /· Connecting to box · me\/app/);
    // The server as the default: bare dl goes there.
    const file = JSON.parse(await readFile(process.env.AUTOPILOT_REMOTES_FILE!, "utf8")) as Record<string, unknown>;
    await writeFile(process.env.AUTOPILOT_REMOTES_FILE!, JSON.stringify({ ...file, default: "box" }));
    assert.equal(await session({ cwd: dir }, capture()), 0);
    assert.equal(autopilot.launches.length, 2);
    assert.equal(plain.launches.length, 1, "not plain autopilot");
    assert.equal(autopilot.launches[1]!.args[1], "attach-remote");
    // ...and --server this-computer brings it back here.
    assert.equal(await local({ cwd: dir, server: PAIRED_NAME }, capture()), 0);
    assert.deepEqual(plain.launches.at(-1)!.args, AUTOPILOT.args);
  });
});

describe("arguments after --", () => {
  it("are split off before dl reads its own flags", () => {
    assert.deepEqual(splitPassthrough(["-c"]), { argv: ["-c"], passthrough: [] });
    assert.deepEqual(splitPassthrough(["-c", "--", "--session", "abc"]), { argv: ["-c"], passthrough: ["--session", "abc"] });
    assert.deepEqual(splitPassthrough(["--", "-m", "x", "--", "y"]), { argv: [], passthrough: ["-m", "x", "--", "y"] });
  });
});

describe("finding Autopilot", () => {
  it("uses the autopilot-ai installed with dl, else one on PATH", async () => {
    assert.match(bundledAutopilot() ?? "", /node_modules[\\/]autopilot-ai[\\/]bin[\\/]autopilot\.mjs$/);
    assert.equal(bundledAutopilot(() => { throw new Error("not found"); }), undefined);
    const bin = join(root, "bin");
    await mkdir(bin);
    assert.equal(await autopilotOnPath({ PATH: bin }), undefined);
    await writeFile(join(bin, "autopilot"), "#!/bin/sh\n");
    assert.equal(await autopilotOnPath({ PATH: bin }), undefined, "not executable");
    await chmod(join(bin, "autopilot"), 0o755);
    assert.equal(await autopilotOnPath({ PATH: `/nonexistent:${bin}` }), join(bin, "autopilot"));
  });

  it("knows an Autopilot has attach-remote when its help lists --state-file", async () => {
    const script = async (name: string, body: string) => {
      const path = join(root, name);
      await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return { command: path, args: [] };
    };
    assert.equal(await supportsAttachRemote(await script("new", `[ "$1" = attach-remote ] && echo "  --state-file <path>  where to write the conversation"`)), true);
    assert.equal(await supportsAttachRemote(await script("old", `echo "Usage: autopilot [options] [command] [task...]"`)), false);
    assert.equal(await supportsAttachRemote(await script("broken", "exit 1")), false);
    assert.equal(await supportsAttachRemote({ command: join(root, "nope"), args: [] }), false);
  });
});

describe("dl routing for projects", () => {
  it("dl status with nothing set up is the overview of what to type", async () => {
    const cwd = process.cwd();
    const plain = join(root, "plain");
    await mkdir(plain);
    process.chdir(plain);
    try {
      let text = "";
      const io = { out: (chunk: string) => { text += chunk; }, err: (chunk: string) => { text += chunk; } };
      // Not at a terminal, dl new can't open a session, and says so.
      assert.equal(await main(["new"], io, { terminal: false, root: false, serverState: async () => undefined }), 1);
      assert.match(text, /dl new starts a new session in a terminal: dl/);
      await saveRemote(place("dl-test", api.url));
      text = "";
      assert.equal(await main(["status"], io, { terminal: true, root: false, serverState: async () => undefined, autopilotAuth: async () => undefined }), 0);
      assert.match(text, /on this computer/, "dl status: the overview, anywhere");
      assert.match(text.replace(/\x1b\[[0-9;]*m/g, ""), /Talk to an agent: type {2}dl/);
    } finally {
      process.chdir(cwd);
    }
  });
});

// A patched Node, so these don't depend on the runner's: CI's cache once had 22.23.3, which dl
// rightly refuses (CVE-2026-111497) before starting Autopilot.
const PATCHED_NODE = "24.22.1";

const plainText = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

describe("dl the first time on a laptop", () => {
  let plain: FakePlainAutopilot;
  let setups: SetupOptions[];
  afterEach(() => mock.restoreAll());
  beforeEach(() => {
    plain = new FakePlainAutopilot();
    setups = [];
    const realFetch = globalThis.fetch;
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://127.0.0.1:")) return realFetch(url, init);
      assert.ok(["https://session.example.test/v1/me?week=1&r1=1", "https://session.example.test/v1/invite/shown"].includes(url), "unexpected network request: " + url);
      return Response.json({});
    });
  });

  /** main() as a laptop with nothing set up sees it: not root, no server state, fakes for Autopilot and setup. */
  const laptop = (prompter?: ScriptedPrompter, extra: Partial<MainOptions> = {}): MainOptions => ({
    terminal: true,
    root: false,
    serverState: async () => undefined,
    session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, probe: async () => true, placeModel: async () => undefined, spawn: plain.spawn, signals: new EventEmitter() },
    setup: async (options) => { setups.push(options); return 0; },
    autopilotAuth: async () => undefined,
    // A GPU box (or `dl -- ARGS`): plain dl is Autopilot there. A laptop's bare dl is the router (router.test.ts, and below).
    gpuBox: async () => true,
    detectAgents: async () => [],
    dlKey: async () => undefined,
    signIn: async () => ({ key: "sk_test_session", plan: null, baseUrl: "https://session.example.test", anthropicBaseUrl: "https://session.example.test/anthropic", savedAt: "" }),
    keyFetch: async (url) => {
      assert.equal(url, "https://session.example.test/v1/me");
      return new Response(null, { status: 200 });
    },
    ...(prompter ? { prompter } : {}),
    ...extra,
  });

  async function inside<T>(dir: string, work: () => Promise<T>): Promise<T> {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      return await work();
    } finally {
      process.chdir(cwd);
    }
  }

  it("bare dl on a GPU box is plain autopilot in this folder, with nothing set up, installed or asked first", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const io = capture();
    const prompter = new ScriptedPrompter({});
    assert.equal(await inside(dir, () => main([], io, laptop(prompter))), 0);
    assert.equal(plain.launches.length, 1);
    assert.deepEqual(plain.launches[0]!.args, AUTOPILOT.args, "just `autopilot`: its own first run picks the provider");
    assert.equal(plain.launches[0]!.cwd, dir);
    assert.equal(plain.launches[0]!.env.AUTOPILOT_LAUNCHED_BY, "dl", "Autopilot knows dl started it, so its exit hint says dl -c");
    assert.match(plain.launches[0]!.env.DL_VERSION ?? "", /^\d+\.\d+\.\d+/, "Autopilot shows dl's version, not its own");
    assert.equal(plain.launches[0]!.env.DL_UPDATE_COMMAND, "dl update", "and dl's own update command, which updates dl however it was installed");
    assert.equal(plain.launches[0]!.env.PATH, process.env.PATH, "the rest of the environment is the person's own");
    assert.deepEqual(setups, [], "no setup wizard: no place, no Docker, no sandbox image, no services");
    assert.deepEqual(prompter.asked, [], "nothing asked: no place, no provider picker, no GitHub token");
    assert.equal(io.text(), "", "dl gets out of the way");
    assert.deepEqual(await loadRemotes(), [], "nothing saved: still nothing set up");
    // dl -c and dl new are plain autopilot too, and what came after -- passes through.
    assert.equal(await inside(dir, () => main(["-c"], capture(), laptop())), 0);
    assert.deepEqual(plain.launches[1]!.args, [...AUTOPILOT.args, "-c"]);
    assert.equal(await inside(dir, () => main(["new", "--", "--verbose"], capture(), laptop())), 0);
    assert.deepEqual(plain.launches[2]!.args, [...AUTOPILOT.args, "--verbose"]);
    assert.equal(api.requests.length, 0);
  });

  it("a GPU box's first run stays Autopilot's GPU first run, with one line on dl agent first", async () => {
    const dir = join(root, "gpu-first");
    await mkdir(dir);
    const io = capture();
    const routed: unknown[] = [];
    assert.equal(await inside(dir, () => main([], io, laptop(undefined, { gpuBox: async () => "first-run", router: async () => (routed.push(1), 0) }))), 0);
    assert.equal(plain.launches.length, 1, "Autopilot, which offers to serve a model on the GPUs");
    assert.deepEqual(routed, [], "not the router");
    assert.equal(plainText(io.text()), `  ${GPU_FIRST_RUN_HINT}\n`);
    assert.match(GPU_FIRST_RUN_HINT, /dl agent picks the coding agent/);
  });

  it("bare dl on a laptop is the router: dl -c continues there; dl -- ARGS and -m stay Autopilot's", async () => {
    const dir = join(root, "router");
    await mkdir(dir);
    const routed: Array<{ continue?: boolean; skipCheck?: boolean }> = [];
    const options = laptop(undefined, { gpuBox: async () => false, router: async (_deps, run) => (routed.push(run ?? {}), 0) });
    assert.equal(await inside(dir, () => main([], capture(), options)), 0);
    assert.equal(await inside(dir, () => main(["-c"], capture(), options)), 0);
    assert.equal(await inside(dir, () => main(["new"], capture(), options)), 0);
    // --skip-check is the router's (the first run's setup check), not Autopilot's.
    assert.equal(await inside(dir, () => main(["--skip-check"], capture(), options)), 0);
    assert.deepEqual(routed, [{ continue: false }, { continue: true }, {}, { continue: false, skipCheck: true }]);
    assert.equal(plain.launches.length, 0);
    assert.equal(await inside(dir, () => main(["--", "--verbose"], capture(), options)), 0);
    assert.equal(await inside(dir, () => main(["-m", "kimi-k2"], capture(), options)), 0);
    assert.equal(plain.launches.length, 2, "Autopilot's own flags go to Autopilot");
  });

  it("dl claude, opencode, pi and t3 become the last used agent", async () => {
    const used: string[] = [];
    const run = async () => 0;
    const options = laptop(undefined, { recordAgentUse: async (id) => void used.push(id), claude: run, opencode: run, pi: run, t3Open: run });
    for (const name of ["claude", "opencode", "pi", "t3"]) assert.equal(await main([name], capture(), options), 0);
    assert.deepEqual(used, ["claude-code", "opencode", "pi", "t3"]);
  });

  it("dl -- ARGS runs Autopilot with them without a terminal too (scripts, CI); bare dl there is the overview", async () => {
    const dir = join(root, "scripted");
    await mkdir(dir);
    const script = (extra: Partial<MainOptions> = {}) => laptop(undefined, { terminal: false, boxSummary: async () => "GPU BOX\n", ...extra });
    let io = capture();
    assert.equal(await inside(dir, () => main(["--", "-p", "say ok"], io, script())), 0);
    assert.equal(plain.launches.length, 1);
    assert.deepEqual(plain.launches[0]!.args, [...AUTOPILOT.args, "-p", "say ok"]);
    assert.equal(io.text(), "", "stdout is Autopilot's: no status screen, no box summary");
    assert.equal(await inside(dir, () => main(["--", "--version"], capture(), script())), 0);
    assert.deepEqual(plain.launches[1]!.args, [...AUTOPILOT.args, "--version"]);
    assert.equal(await inside(dir, () => main(["-c", "--", "-p", "next"], capture(), script())), 0);
    assert.deepEqual(plain.launches[2]!.args, [...AUTOPILOT.args, "-c", "-p", "next"]);
    assert.equal(await inside(dir, () => main(["new", "--", "-p", "hi"], capture(), script())), 0);
    assert.deepEqual(plain.launches[3]!.args, [...AUTOPILOT.args, "-p", "hi"]);
    // Bare dl with nothing for Autopilot and no terminal: the overview, and no Autopilot.
    io = capture();
    assert.equal(await inside(dir, () => main([], io, script())), 0);
    assert.equal(plain.launches.length, 4);
    assert.match(plainText(io.text()), /GPU BOX/);
  });

  /** Autopilot that asks dl for `dl model up` (writes the GPU handoff) on the launches listed. */
  const asking = (on: number[], text = JSON.stringify({ version: 1, action: "model-up", gpu: { vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", count: 2, vramGb: 24 } })): SessionSpawner => (command, args, env, options) => {
    if (on.includes(plain.launches.length) && env.DL_GPU_HANDOFF) writeFileSync(env.DL_GPU_HANDOFF, text, { mode: 0o600 });
    return plain.spawn(command, args, env, options);
  };
  const gpuLaptop = (spawn: SessionSpawner, modelUp: SessionInput["modelUp"]) =>
    laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn, signals: new EventEmitter(), handoffTmp: root, ...(modelUp ? { modelUp } : {}) } });

  it("the install script's auto-start (bare dl): Autopilot's yes to a private model runs dl model up, then Autopilot again on it", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const requests: unknown[] = [];
    plain.code = 0;
    const io = capture();
    assert.equal(await inside(dir, () => main([], io, gpuLaptop(asking([0]), async (request) => { requests.push(request); return { ok: true, model: "Qwen/Qwen3-4B" }; }))), 0);
    assert.equal(plain.launches.length, 2, "Autopilot, dl model up, Autopilot again");
    const handoff = plain.launches[0]!.env.DL_GPU_HANDOFF!;
    assert.match(handoff, /dl-gpu-[^/]+\/handoff\.json$/, "a private file Autopilot can write the request to");
    assert.deepEqual(requests, [{ version: 1, action: "model-up", gpu: { vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", count: 2, vramGb: 24 } }]);
    assert.equal(plain.launches[0]!.env.DL_GPU_RESULT, undefined);
    assert.equal(plain.launches[1]!.env.DL_GPU_RESULT, "ok", "the relaunch knows it worked (and opens on the vllm provider dl model up saved)");
    assert.equal(plain.launches[1]!.env.DL_GPU_ERROR, undefined);
    assert.deepEqual(JSON.parse(plain.launches[1]!.env.DL_GPU!), { vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", count: 2, vramGb: 24 }, "and doesn't probe the GPUs again");
    assert.deepEqual(plain.launches[1]!.args, plain.launches[0]!.args);
    assert.equal(existsSync(dirname(handoff)), false, "the private directory is removed");
  });

  it("a failed dl model up says why and relaunches Autopilot with the error type", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const io = capture();
    assert.equal(await inside(dir, () => main([], io, gpuLaptop(asking([0]), async () => ({ ok: false, errorType: "smoke_failed", message: "Smoke test failed for Qwen/Qwen3-4B" })))), 0);
    assert.equal(plain.launches[1]!.env.DL_GPU_RESULT, "failed");
    assert.equal(plain.launches[1]!.env.DL_GPU_ERROR, "smoke_failed");
    assert.match(plainText(io.text()), /✗ Smoke test failed for Qwen\/Qwen3-4B/);
  });

  it("a failure passes the model, the reason and the log; Retry and Pick another come back to dl model up", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const io = capture();
    const requests: unknown[] = [];
    const retry = JSON.stringify({ version: 1, action: "model-up", model: "qwen-old" });
    const pick = JSON.stringify({ version: 1, action: "model-up", pick: true });
    let launch = 0;
    const spawn: SessionSpawner = (command, args, env, options) => {
      const text = [JSON.stringify({ version: 1, action: "model-up" }), retry, pick][launch++];
      if (text && env.DL_GPU_HANDOFF) writeFileSync(env.DL_GPU_HANDOFF, text, { mode: 0o600 });
      return plain.spawn(command, args, env, options);
    };
    const failed = { ok: false as const, errorType: "smoke_failed" as const, message: "Chat test: the model returned no text,\nthinking mode used all tokens", log: "/home/me/.directionallylocal/logs/x-up.log", model: "qwen-old",
      details: ["The vLLM container is still running: docker logs dl-model-1", "Reproduce: curl -sS --max-time 30 -X POST 'http://127.0.0.1:8000/v1/chat/completions' -H 'content-type: application/json' -d '{}'"] };
    assert.equal(await inside(dir, () => main([], io, gpuLaptop(spawn, async (request) => { requests.push(request); return failed; }))), 0);
    const env = plain.launches[1]!.env;
    assert.equal(env.DL_GPU_MODEL, "qwen-old");
    assert.equal(env.DL_GPU_REASON, "Chat test: the model returned no text, thinking mode used all tokens", "one line");
    assert.equal(env.DL_GPU_LOG, "/home/me/.directionallylocal/logs/x-up.log");
    assert.deepEqual(requests, [
      { version: 1, action: "model-up" },
      { version: 1, action: "model-up", model: "qwen-old" },
      { version: 1, action: "model-up", pick: true, avoid: "qwen-old" },
    ], "Retry names the model; Pick another marks the one that failed");
    assert.match(plainText(io.text()), /Log: \/home\/me\/\.directionallylocal\/logs\/x-up\.log/);
    assert.match(plainText(io.text()), /\n {4}The vLLM container is still running: docker logs dl-model-1\n {4}Reproduce: curl -sS --max-time 30 -X POST 'http:\/\/127\.0\.0\.1:8000\/v1\/chat\/completions' -H 'content-type: application\/json' -d '\{\}'\n/, "uncut, one line each");
  });

  it("an Autopilot that never asks (older, or no GPU) runs once, as before; a bad request is ignored", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    let called = 0;
    const modelUp = async () => { called++; return { ok: true as const, model: "x" }; };
    assert.equal(await inside(dir, () => main([], capture(), gpuLaptop(plain.spawn, modelUp))), 0);
    assert.equal(plain.launches.length, 1);
    assert.equal(await inside(dir, () => main([], capture(), gpuLaptop(asking([1], JSON.stringify({ version: 2, action: "model-up" })), modelUp))), 0);
    assert.equal(await inside(dir, () => main([], capture(), gpuLaptop(asking([2], "not json"), modelUp))), 0);
    assert.equal(plain.launches.length, 3);
    assert.equal(called, 0);
  });

  it("stops relaunching after a few model-up requests, and keeps Autopilot's exit code", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    plain.code = 7;
    let called = 0;
    assert.equal(await inside(dir, () => main([], capture(), gpuLaptop(asking([0, 1, 2, 3, 4, 5]), async () => { called++; return { ok: false, errorType: "cancelled", message: "Cancelled." }; }))), 7);
    assert.equal(called, MAX_HANDOFFS);
    assert.equal(plain.launches.length, MAX_HANDOFFS + 1);
    assert.equal(plain.launches.at(-1)!.env.DL_GPU_HANDOFF, undefined, "the last relaunch can't ask again, so Autopilot doesn't offer a retry");
  });

  describe("How will your team use it? (the team chat after the model)", () => {
    const MODEL_UP = JSON.stringify({ version: 1, action: "model-up" });
    /** Autopilot writes `requests[n]` on its n-th launch (model-up, then the answer to the question). */
    const answering = (requests: Array<string | undefined>): SessionSpawner => {
      let launch = 0;
      return (command, args, env, options) => {
        const text = requests[launch++];
        if (text && env.DL_GPU_HANDOFF) writeFileSync(env.DL_GPU_HANDOFF, text, { mode: 0o600 });
        return plain.spawn(command, args, env, options);
      };
    };
    const withChat = (spawn: SessionSpawner, chatUp: SessionInput["chatUp"], signals = new EventEmitter()) =>
      laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn, signals, handoffTmp: root,
        modelUp: async () => ({ ok: true, model: "Qwen/Qwen3-Coder-30B" }), ...(chatUp ? { chatUp } : {}) } });

    it("after a model that passed, the relaunch offers the question (DL_CHAT_SETUP); a failure doesn't", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      assert.equal(await inside(dir, () => main([], capture(), withChat(answering([MODEL_UP]), undefined))), 0);
      assert.equal(plain.launches[0]!.env.DL_CHAT_SETUP, undefined);
      assert.equal(plain.launches[1]!.env.DL_CHAT_SETUP, "1");
      assert.equal(plain.launches.length, 2, "Terminal agent: Autopilot just opens, as today");
      const failing = laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn: answering([MODEL_UP]), signals: new EventEmitter(), handoffTmp: root,
        modelUp: async () => ({ ok: false, errorType: "smoke_failed", message: "Smoke test failed" }) } });
      assert.equal(await inside(dir, () => main([], capture(), failing)), 0);
      assert.equal(plain.launches[3]!.env.DL_CHAT_SETUP, undefined);
    });

    it("Browser chat: dl sets up the chat with the model's name and exits, without the agent", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const calls: unknown[] = [];
      const chatUp: SessionInput["chatUp"] = async (request, _io, context) => { calls.push([request, context.model]); return { ok: true, url: "https://box.ts.net", hasAdmin: true }; };
      assert.equal(await inside(dir, () => main([], capture(), withChat(answering([MODEL_UP, JSON.stringify({ version: 1, action: "chat-up", use: "browser" })]), chatUp))), 0);
      assert.deepEqual(calls, [[{ version: 1, action: "chat-up", use: "browser" }, "Qwen/Qwen3-Coder-30B"]]);
      assert.equal(plain.launches.length, 2, "no third Autopilot");
    });

    it("Browser chat that couldn't be set up exits 1", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const chatUp: SessionInput["chatUp"] = async () => ({ ok: false, message: "Tailscale sign-in didn't finish." });
      assert.equal(await inside(dir, () => main([], capture(), withChat(answering([MODEL_UP, JSON.stringify({ version: 1, action: "chat-up", use: "browser" })]), chatUp))), 1);
    });

    it("Both: the chat, then the agent once more, without the question", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      let called = 0;
      const chatUp: SessionInput["chatUp"] = async () => { called++; return { ok: false, message: "HTTPS certificates are still off." }; };
      assert.equal(await inside(dir, () => main([], capture(), withChat(answering([MODEL_UP, JSON.stringify({ version: 1, action: "chat-up", use: "both" })]), chatUp))), 0);
      assert.equal(called, 1);
      assert.equal(plain.launches.length, 3, "the agent opens even when the chat couldn't be set up");
      assert.equal(plain.launches[2]!.env.DL_GPU_RESULT, undefined);
      assert.equal(plain.launches[2]!.env.DL_CHAT_SETUP, undefined, "not asked again");
    });

    it("API endpoint: offered after a model that passed (DL_API_SETUP); dl turns it on, prints it and exits", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const calls: unknown[] = [];
      const options = laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn: answering([MODEL_UP, JSON.stringify({ version: 1, action: "api-up" })]),
        signals: new EventEmitter(), handoffTmp: root, modelUp: async () => ({ ok: true, model: "Qwen/Qwen3-Coder-30B" }),
        chatUp: async () => { throw new Error("no team chat for the API endpoint"); },
        apiUp: async (request) => { calls.push(request); return { ok: true }; } } });
      assert.equal(await inside(dir, () => main([], capture(), options)), 0);
      assert.equal(plain.launches[0]!.env.DL_API_SETUP, undefined);
      assert.equal(plain.launches[1]!.env.DL_API_SETUP, "1");
      assert.deepEqual(calls, [{ version: 1, action: "api-up" }]);
      assert.equal(plain.launches.length, 2, "no third Autopilot: the endpoint screen is the last thing");
    });

    it("API endpoint that couldn't be turned on exits 1", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const options = laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn: answering([MODEL_UP, JSON.stringify({ version: 1, action: "api-up" })]),
        signals: new EventEmitter(), handoffTmp: root, modelUp: async () => ({ ok: true, model: "Qwen/Qwen3-Coder-30B" }), apiUp: async () => ({ ok: false }) } });
      assert.equal(await inside(dir, () => main([], capture(), options)), 1);
    });

    it("Ctrl-C during the chat setup stops its waits, not dl", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const signals = new EventEmitter();
      let aborted = false;
      const chatUp: SessionInput["chatUp"] = async (_request, _io, context) => {
        signals.emit("SIGINT");
        aborted = context.signal.aborted;
        return { ok: true, url: "https://box.ts.net", hasAdmin: false };
      };
      assert.equal(await inside(dir, () => main([], capture(), withChat(answering([MODEL_UP, JSON.stringify({ version: 1, action: "chat-up", use: "browser" })]), chatUp, signals))), 0);
      assert.equal(aborted, true);
      assert.equal(signals.listenerCount("SIGINT"), 0, "its handler is gone afterwards");
    });
  });

  describe("Which coding agent? (after Terminal agent or Both)", () => {
    const MODEL_UP = JSON.stringify({ version: 1, action: "model-up" });
    const MODEL: LocalModel = { name: "default", model: "Qwen/Qwen3-Coder-30B", baseUrl: "http://127.0.0.1:8000/v1", context: 65536, output: 16384, engine: "vllm", image: "vllm/vllm-openai:v0.20.0" };
    const answering = (requests: Array<string | undefined>): SessionSpawner => {
      let launch = 0;
      return (command, args, env, options) => {
        const text = requests[launch++];
        if (text && env.DL_GPU_HANDOFF) writeFileSync(env.DL_GPU_HANDOFF, text, { mode: 0o600 });
        return plain.spawn(command, args, env, options);
      };
    };
    type Launch = { agent: string; model: string; options: unknown };
    const agentLaptop = (spawn: SessionSpawner, extra: Partial<SessionInput> = {}) => {
      const launches: Launch[] = [];
      let saved: string | undefined;
      const options = laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn, signals: new EventEmitter(), handoffTmp: root,
        modelUp: async () => ({ ok: true, model: "Qwen/Qwen3-Coder-30B" }),
        chatUp: async () => ({ ok: true, url: "https://box.ts.net", hasAdmin: true }),
        localModel: async () => MODEL,
        installedAgents: async () => ({ autopilot: true, "claude-code": true, opencode: false, pi: true }),
        agentChoice: { read: async () => saved as never, save: async (agent) => { saved = agent; } },
        launchAgent: async (agent, model, launchOptions) => { launches.push({ agent, model: model.model, options: launchOptions }); return 5; },
        ...extra } });
      return { options, launches, saved: () => saved, save: (agent: string) => { saved = agent; } };
    };

    it("the relaunch after a model that passed lists the other agents and whether each is installed", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const box = agentLaptop(answering([MODEL_UP]));
      assert.equal(await inside(dir, () => main([], capture(), box.options)), 0);
      assert.equal(plain.launches[0]!.env.DL_AGENTS, undefined);
      assert.deepEqual(JSON.parse(plain.launches[1]!.env.DL_AGENTS!), [{ id: "claude-code", installed: true }, { id: "opencode", installed: false }, { id: "pi", installed: true }]);
      assert.equal(box.saved(), undefined, "Autopilot (no request): nothing saved, Autopilot opens");
    });

    it("Terminal agent + Claude Code: saved for the box and opened on the model; its exit code is dl's", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const box = agentLaptop(answering([MODEL_UP, JSON.stringify({ version: 1, action: "agent", agent: "claude-code" })]));
      assert.equal(await inside(dir, () => main([], capture(), box.options)), 5);
      assert.equal(box.saved(), "claude-code");
      assert.deepEqual(box.launches, [{ agent: "claude-code", model: "Qwen/Qwen3-Coder-30B", options: {} }]);
      assert.equal(plain.launches.length, 2, "no third Autopilot");
    });

    it("Both + Pi: the team chat, then Pi", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const box = agentLaptop(answering([MODEL_UP, JSON.stringify({ version: 1, action: "chat-up", use: "both", agent: "pi" })]));
      assert.equal(await inside(dir, () => main([], capture(), box.options)), 5);
      assert.equal(box.saved(), "pi");
      assert.deepEqual(box.launches.map((l) => l.agent), ["pi"]);
      assert.equal(plain.launches.length, 2);
    });

    it("a CLI that isn't installed: saved, the install command, and dl stops cleanly", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const io = capture();
      const box = agentLaptop(answering([MODEL_UP, JSON.stringify({ version: 1, action: "agent", agent: "opencode" })]));
      assert.equal(await inside(dir, () => main([], io, box.options)), 0);
      assert.equal(box.saved(), "opencode");
      assert.equal(box.launches.length, 0);
      assert.match(plainText(io.text()), /Plain dl opens OpenCode on this box's model from now on\./);
      assert.match(plainText(io.text()), /curl -fsSL https:\/\/opencode\.ai\/v2\/install \| bash/);
    });

    it("plain dl opens the saved agent on the model, with -c and the arguments after --", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const box = agentLaptop(plain.spawn);
      box.save("pi");
      assert.equal(await inside(dir, () => main(["-c", "--", "--verbose"], capture(), box.options)), 5);
      assert.deepEqual(box.launches, [{ agent: "pi", model: "Qwen/Qwen3-Coder-30B", options: { continue: true, args: ["--verbose"] } }]);
      assert.equal(plain.launches.length, 0, "no Autopilot");
    });

    it("plain dl with a saved agent but no model on the box opens Autopilot and says why; --from-claude-code is always Autopilot", async () => {
      const dir = join(root, "fresh");
      await mkdir(dir);
      const io = capture();
      const box = agentLaptop(plain.spawn, { localModel: async () => undefined });
      box.save("claude-code");
      assert.equal(await inside(dir, () => main([], io, box.options)), 0);
      assert.equal(plain.launches.length, 1);
      assert.match(plainText(io.text()), /dl opens Claude Code on this box's model, and there is none now \(dl model up\)\. Opening Autopilot\./);
      const withModel = agentLaptop(plain.spawn);
      withModel.save("claude-code");
      assert.equal(await inside(dir, () => main(["--from-claude-code"], capture(), withModel.options)), 0);
      assert.equal(withModel.launches.length, 0);
      assert.equal(plain.launches.length, 2);
    });
  });

  it("dl --from-claude-code is autopilot --from-claude-code in this folder", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    assert.equal(await inside(dir, () => main(["--from-claude-code"], capture(), laptop())), 0);
    assert.deepEqual(plain.launches[0]!.args, [...AUTOPILOT.args, "--from-claude-code"]);
    assert.equal(plain.launches[0]!.cwd, dir);
    assert.equal(await inside(dir, () => main(["--from-claude-code", "-m", "deepseek-v4-pro"], capture(), laptop())), 0);
    assert.deepEqual(plain.launches[1]!.args, [...AUTOPILOT.args, "-m", "deepseek-v4-pro", "--from-claude-code"]);
    const io = capture();
    assert.equal(await inside(dir, () => main(["--from-claude-code", "-c"], io, laptop())), 2);
    assert.match(io.text(), /use it on its own/);
    assert.equal(plain.launches.length, 2);
  });

  it("passes an invite link's DL_REFERRAL to Autopilot, and keeps passing it on later runs until the free tier sign-in", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const config = process.env.XDG_CONFIG_HOME!;
    const withEnv = (extra: Record<string, string>) => laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn: plain.spawn, signals: new EventEmitter(), referral: { env: { XDG_CONFIG_HOME: config, ...extra } } } });
    // The install script started dl with the link's code.
    assert.equal(await inside(dir, () => main([], capture(), withEnv({ DL_REFERRAL: "Octo" }))), 0);
    assert.equal(plain.launches[0]!.env.DL_REFERRAL, "octo");
    assert.equal(await readFile(join(config, "directionallylocal", "pending-referral"), "utf8"), "octo\n");
    // A later dl, without the variable, and with no sign-in yet: still passed on.
    assert.equal(await inside(dir, () => main(["-c"], capture(), withEnv({}))), 0);
    assert.equal(plain.launches[1]!.env.DL_REFERRAL, "octo");
    // Autopilot signs in to the free tier during that run: its config gets a refresh token.
    await mkdir(join(config, "autopilot"), { recursive: true });
    await writeFile(join(config, "autopilot", "config.json"), JSON.stringify({ provider: "directionally-local", providers: { "directionally-local": { apiKey: "at", refreshToken: "rt" } } }));
    assert.equal(await inside(dir, () => main([], capture(), withEnv({}))), 0);
    assert.equal(plain.launches[2]!.env.DL_REFERRAL, undefined, "credited: no longer passed on");
    await assert.rejects(readFile(join(config, "directionallylocal", "pending-referral"), "utf8"), "and no longer kept");
  });

  it("passes dl.new's install code to Autopilot once: the first start only, from the variable or the kept file", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const config = process.env.XDG_CONFIG_HOME!;
    const code = "AbCdEfGhIjKlMnOpQrStUvWxYz0";
    const withEnv = (extra: Record<string, string>) =>
      laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, spawn: plain.spawn, signals: new EventEmitter(), installCode: { env: { XDG_CONFIG_HOME: config, ...extra } } } });
    // The install script started dl with the command's code.
    assert.equal(await inside(dir, () => main([], capture(), withEnv({ DL_INSTALL_CODE: code }))), 0);
    assert.equal(plain.launches[0]!.env.DL_INSTALL_CODE, code);
    assert.equal(await inside(dir, () => main([], capture(), withEnv({}))), 0);
    assert.equal(plain.launches[1]!.env.DL_INSTALL_CODE, undefined, "used once");
    // dl wasn't started by the install script: the kept code goes to the first dl, then is gone.
    await mkdir(join(config, "directionallylocal"), { recursive: true });
    await writeFile(join(config, "directionallylocal", "pending-install-code"), `${code}\n`);
    assert.equal(await inside(dir, () => main([], capture(), withEnv({}))), 0);
    assert.equal(plain.launches[2]!.env.DL_INSTALL_CODE, code);
    await assert.rejects(readFile(join(config, "directionallylocal", "pending-install-code"), "utf8"));
  });

  it("only needs a Node that Autopilot runs on", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir);
    const io = capture();
    assert.equal(await startHere({ cwd: dir, autopilot: async () => AUTOPILOT, spawn: plain.spawn, signals: new EventEmitter(), nodeVersion: "20.11.0" }, io), 1);
    assert.match(io.text(), /✗ Node\.js 20 is unsupported[\s\S]*Update Node \(nodejs\.org, or your package manager\), then run dl again\./);
    assert.equal(plain.launches.length, 0);
    assert.equal(await startHere({ cwd: dir, autopilot: async () => AUTOPILOT, spawn: plain.spawn, signals: new EventEmitter(), nodeVersion: "24.22.1" }, capture()), 0);
    assert.equal(plain.launches.length, 1);
  });

  it("as root with no server install, is plain autopilot too: root gets the coding agent like everyone", async () => {
    const dir = join(root, "fresh");
    await mkdir(dir, { recursive: true });
    const prompter = new ScriptedPrompter({});
    assert.equal(await inside(dir, () => main([], capture(), laptop(prompter, { root: true }))), 0);
    assert.deepEqual(plain.launches.map((launch) => launch.args), [AUTOPILOT.args]);
    assert.equal(await inside(dir, () => main(["-c"], capture(), laptop(undefined, { root: true }))), 0);
    assert.equal(await inside(dir, () => main(["new"], capture(), laptop(undefined, { root: true }))), 0);
    assert.deepEqual(plain.launches.map((launch) => launch.args), [AUTOPILOT.args, [...AUTOPILOT.args, "-c"], AUTOPILOT.args]);
    assert.deepEqual(setups, [], "no server setup, nothing asked");
    assert.deepEqual(prompter.asked, []);
  });

  it("without a terminal, says what this is instead", async () => {
    for (const extra of [{ terminal: false }, { terminal: false, root: true }]) {
      const io = capture();
      assert.equal(await main([], io, laptop(undefined, extra)), 0);
      assert.match(io.text(), /on this computer[\s\S]*dl -c {7}continue the last agent's latest session there/);
      assert.doesNotMatch(io.text(), /isn't set up on this machine/);
      assert.equal(plain.launches.length, 0);
      assert.deepEqual(setups, []);
    }
  });

  it("with this computer set up, bare dl and dl -c are unchanged; with a server as the default, so is the session there", { timeout: 30_000 }, async () => {
    await saveRemote(place(PAIRED_NAME, api.url));
    const dir = await checkout();
    assert.equal(await inside(dir, () => main([], capture(), laptop())), 0);
    assert.equal(await inside(dir, () => main(["-c"], capture(), laptop())), 0);
    assert.deepEqual(plain.launches.map((launch) => launch.args), [AUTOPILOT.args, [...AUTOPILOT.args, "-c"]]);
    assert.deepEqual(setups, []);

    await saveRemote(place("box", api.url));
    const file = JSON.parse(await readFile(process.env.AUTOPILOT_REMOTES_FILE!, "utf8")) as Record<string, unknown>;
    await writeFile(process.env.AUTOPILOT_REMOTES_FILE!, JSON.stringify({ ...file, default: "box" }));
    const io = capture();
    assert.equal(await inside(dir, () => main([], io, laptop(undefined, { session: { nodeVersion: PATCHED_NODE, autopilot: async () => AUTOPILOT, probe: async () => true, placeModel: async () => undefined, spawn: autopilot.spawn, signals: new EventEmitter() } }))), 0);
    assert.equal(autopilot.launches[0]!.args[1], "attach-remote");
    assert.match(plainText(io.text()), /· Connecting to box \(default\) · me\/app/);
    assert.equal(plain.launches.length, 2, "not plain autopilot");
  });

  it("dl run with nowhere to send tasks asks where they run, sets that up, then sends the task", { timeout: 30_000 }, async () => {
    const dir = await checkout();
    const runs: Array<{ task: string; cwd: string }> = [];
    for (const [answer, expected] of [["2", "local"], ["1", "server"]] as const) {
      setups = [];
      const prompter = new ScriptedPrompter({ "Where should background tasks run?": answer });
      const io = capture();
      const code = await inside(dir, () => main(["run", "fix", "the", "test"], io, laptop(prompter, {
        setup: async (options) => { setups.push(options); await saveRemote(place(expected === "local" ? PAIRED_NAME : "box", api.url)); return 0; },
        run: async (input) => { runs.push({ task: input.task, cwd: input.cwd }); return 0; },
      })));
      assert.equal(code, 0);
      assert.doesNotMatch(plainText(io.text()), /Background tasks keep going/, "only the server option keeps going when the laptop sleeps");
      assert.deepEqual(prompter.asked.map((question) => plainText(question).trim()), ["Where should background tasks run?"]);
      assert.equal(setups.length, 1);
      assert.equal(setups[0]!.place, expected, "straight into that setup, without asking where again");
      assert.equal(runs.at(-1)!.task, "fix the test");
      await writeFile(process.env.AUTOPILOT_REMOTES_FILE!, JSON.stringify({ remotes: [] }));
    }
    assert.equal(runs.length, 2);
  });

  it("dl run asks nothing once a place is set up, and outside a GitHub repository stops before asking", async () => {
    const loose = join(root, "loose");
    await mkdir(loose);
    const prompter = new ScriptedPrompter({});
    const io = capture();
    assert.equal(await inside(loose, () => main(["run", "fix it"], io, laptop(prompter, { run: async () => 0 }))), 1);
    assert.match(io.text(), /no "origin" git remote; pass --repo owner\/name/);
    assert.deepEqual(prompter.asked, []);
    assert.deepEqual(setups, []);

    await saveRemote(place("box", api.url));
    let sent = 0;
    assert.equal(await inside(loose, () => main(["run", "fix it"], capture(), laptop(prompter, { run: async () => { sent++; return 0; } }))), 0);
    assert.equal(sent, 1);
    assert.deepEqual(prompter.asked, []);
    assert.deepEqual(setups, []);
  });

  it("dl setup still sets things up when asked", async () => {
    assert.equal(await main(["setup"], capture(), laptop()), 0);
    assert.equal(setups.length, 1);
    assert.equal(setups[0]!.place, undefined, "its own question: where should they run");
  });
});
