import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { DL_UPDATE } from "./self-update.js";
import { isModelNotPriced } from "../model-prices.js";
import { palette } from "../ui.js";
import { RemoteApiError, RemoteClient, TERMINAL_STATUSES, type ModelCatalog, type RemoteConversation, type RemoteEvent } from "./client.js";
import {
  defaultRemoteName, loadRemotes, loadRemotesFile, normalizeServerUrl, recordLastUsed, REMOTE_NAME_RE, removeRemote, renameRemote, resolveRemote, resolveTarget,
  saveRemote, setDefaultRemote, type RemoteServer, type TargetReason,
} from "./config.js";
import { PAIRED_NAME } from "../local/layout.js";
import { detectGitHubRepository, snapshotWorkingTree } from "./git.js";
import { DEFAULT_MODEL, laptopModel } from "./settings.js";
import { sshCommandLine } from "./ssh.js";
import { openBrowser } from "./open-browser.js";
import { oneLine, printable } from "./printable.js";
import { withConnections, type Connections, type RemoteOpener } from "./tunnel.js";
import { outdatedServers, placeVersions, type ServerVersions } from "./update.js";
import type { SshExec } from "./ssh.js";
import { pinnedAutopilotVersion, pinnedHotcellVersion } from "../versions.js";

export { DEFAULT_MODEL, readAutopilotModel } from "./settings.js";

/**
 * `dl` on a laptop: send tasks to where agents run (this computer, or your own server),
 * follow them, and check out the pull requests. It talks to the server's API directly (the
 * same one Autopilot's `--on` uses, and shares its list of servers), so the laptop needs
 * nothing else.
 * Servers set up with `dl setup` are reached through an SSH tunnel that each command
 * opens and closes (see tunnel.ts); `open` lets tests swap the tunnel out.
 */

const execFileAsync = promisify(execFile);
const RUN_END_EVENTS = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** The model a task gets when neither -m nor the laptop's Autopilot picks one the server offers. */

export interface LaptopIO {
  out: (text: string) => void;
  err: (text: string) => void;
  color?: boolean;
}

const processIO: LaptopIO = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  color: process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== "dumb",
};

/** `dl connect <url>`: pair this laptop with a server. No keys are copied. */
export async function connect(
  input: { url: string; name?: string; open?: boolean; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> },
  io = processIO,
): Promise<RemoteServer> {
  const c = palette(io.color === true);
  const url = normalizeServerUrl(input.url);
  const name = input.name ?? defaultRemoteName(url);
  if (!REMOTE_NAME_RE.test(name)) throw new Error("Server names are 1-40 lowercase letters, digits, or dashes");
  const anonymous = new RemoteClient(url, undefined);
  const device = await anonymous.startDeviceAuthorization(clientName());
  io.out(`\n  ${c.bold("Connect this laptop")} ${c.dim(`to ${url}`)}\n\n`);
  io.out(`  Approve code ${c.bold(device.userCode)} in the browser you approve laptops with:\n     ${device.verificationUriComplete}\n`);
  if (input.open !== false && openBrowser(device.verificationUriComplete)) io.out(`     ${c.dim("(opened it for you)")}\n`);
  io.out(`  ${c.dim(`Or on the server: dl connect-laptop ${device.userCode}`)}\n\n  ${c.cyan("·")} Waiting for approval…\n`);
  const credential = await anonymous.waitForCredential(device, {
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.sleep ? { sleep: input.sleep } : {}),
  });
  const remote: RemoteServer = {
    name,
    url,
    token: credential.token,
    credentialId: credential.credentialId,
    expiresAt: credential.expiresAt,
    addedAt: new Date().toISOString(),
  };
  await new RemoteClient(url, remote.token).health();
  await saveRemote(remote);
  io.out(`${rewrite(io)}  ${c.green("✓")} Connected as ${c.bold(name)}  ${c.dim(`until ${remote.expiresAt.slice(0, 10)}`)}\n\n`);
  io.out(`  ${c.dim("Next, from inside a GitHub repository:")}\n     ${c.bold('dl run "fix the flaky checkout test"')}\n\n`);
  return remote;
}

/**
 * `dl run "task"`: the task runs in its own sandbox on the server, starting from this
 * checkout (uncommitted changes go along). Follows it until it ends; Ctrl-C only detaches.
 */
export async function run(input: {
  task: string;
  cwd: string;
  server?: string;
  model?: string;
  preferredModel?: string;
  repository?: string;
  detach?: boolean;
  /** `dl --no-local-changes`: start from the base commit and send no patch. */
  noLocalChanges?: boolean;
  signal?: AbortSignal;
  open?: RemoteOpener;
  /** This laptop's default model for the place (dl model, else Autopilot's); read from their configs unless replaced (tests). */
  autopilotModel?: (place: string) => Promise<string | undefined>;
}, io = processIO): Promise<number> {
  const { remote, reason } = await resolveTarget(input.server);
  const preferred = input.preferredModel ?? await (input.autopilotModel ?? laptopModel)(remote.name);
  return withConnections(input.open, async (connections) => runOn(await connections.client(remote), remote, reason, { ...input, ...(preferred ? { preferredModel: preferred } : {}) }, io));
}

async function runOn(client: RemoteClient, remote: RemoteServer, reason: TargetReason, input: Parameters<typeof run>[0], io: LaptopIO): Promise<number> {
  const c = palette(io.color === true);
  const repository = input.repository ?? await detectGitHubRepository(input.cwd);
  const snapshot = await snapshotWorkingTree(input.cwd, { localChanges: input.noLocalChanges !== true });
  const [workspaces, catalog] = await Promise.all([client.workspaces(), client.catalog()]);
  const workspace = workspaces[0];
  if (!workspace) throw new Error(`${remote.name} has no workspace this laptop can use`);
  const model = pickModel(catalog, input.model, input.preferredModel);

  const changes = snapshot.files.length ? ` + ${snapshot.files.length} local change${snapshot.files.length === 1 ? "" : "s"}` : "";
  const why = reason === "default" || reason === "last used" ? ` ${c.dim(`(${reason})`)}` : "";
  io.err(`\n  ${c.cyan("·")} Sending to ${c.bold(remote.name)}${why}: ${repository} at ${snapshot.baseCommit.slice(0, 7)}${changes}  ${c.dim(model)}\n`);
  const conversation = await client.createCodeConversation({
    workspaceId: workspace.id,
    model,
    repository,
    baseCommit: snapshot.baseCommit,
    ...(snapshot.patch ? { patch: snapshot.patch } : {}),
    idempotencyKey: `dl-${randomUUID()}`,
  });
  await client.submitTurn(conversation.conversationId, input.task, `dl-${randomUUID()}`);
  // Only a fallback (a default, or the only place, always wins), so failing to write it is harmless.
  await recordLastUsed(remote.name).catch(() => undefined);
  const id = conversation.conversationId.slice(0, 8);
  io.err(`${rewrite(io)}  ${c.green("✓")} Started ${c.bold(id)} on ${remote.name}  ${c.dim(`branch ${oneLine(conversation.branch ?? "?")}`)}\n`);
  if (input.detach) {
    io.err(`\n  ${c.dim("It runs on its own. Follow it:")} dl watch ${id}\n\n`);
    return 0;
  }
  io.err(`  ${c.dim(`Ctrl-C stops watching; the task keeps running (dl watch ${id}).`)}\n\n`);
  return follow(client, remote, conversation.conversationId, conversation.lastEventId, input.signal, io);
}

/** `dl runs`: tasks on every connected server, newest first. */
export async function runs(input: { server?: string; json?: boolean; open?: RemoteOpener }, io = processIO): Promise<void> {
  const remotes = input.server ? [await resolveRemote(input.server)] : await loadRemotes();
  if (remotes.length === 0) throw new Error('No tasks yet: dl run "TASK" sends one (or, for a server someone else set up: dl connect https://your-server)');
  return withConnections(input.open, (connections) => listRuns(remotes, connections, input.json === true, io));
}

async function listRuns(remotes: RemoteServer[], connections: Connections, json: boolean, io: LaptopIO): Promise<void> {
  const c = palette(io.color === true);
  const rows: Array<RemoteConversation & { server: string }> = [];
  for (const remote of remotes) {
    try {
      const list = await (await connections.client(remote)).listConversations();
      rows.push(...list.filter((entry) => entry.kind === "code").map((entry) => ({ ...entry, server: remote.name })));
    } catch (error) {
      io.err(`  ${c.red("✗")} ${remote.name}: ${describeError(error)}\n`);
    }
  }
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (json) {
    io.out(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  if (rows.length === 0) {
    io.out(`\n  No tasks yet. From inside a GitHub repository:  ${c.bold('dl run "fix the flaky checkout test"')}\n\n`);
    return;
  }
  const reasons = await failureReasons(rows, remotes, connections);
  io.out("\n");
  for (const entry of rows) {
    const running = entry.activeRunId !== null;
    const glyph = running ? c.cyan("◐") : entry.status === "completed" || entry.status === "merged" ? c.green("✓") : ["failed", "interrupted"].includes(entry.status) ? c.red("✗") : c.dim("○");
    const multi = remotes.length > 1 ? `${entry.server}  ` : "";
    io.out(`  ${glyph} ${entry.conversationId.slice(0, 8)}  ${multi}${oneLine(running ? "running" : entry.status).padEnd(11)} ${oneLine(entry.repository ?? "").padEnd(26)} ${c.dim(oneLine(entry.pullRequestURL ?? entry.branch ?? ""))}\n`);
    const reason = reasons.get(entry.conversationId);
    if (reason) io.out(`      ${c.dim(oneLine(reason, 100))}\n`);
  }
  io.out(`\n  ${c.dim("Follow one:")} dl watch <id>   ${c.dim("Check one out:")} dl pull <id>\n\n`);
}

/** `dl watch <id>`: replay and follow a task's output. */
export async function watch(input: { id: string; server?: string; signal?: AbortSignal; open?: RemoteOpener }, io = processIO): Promise<number> {
  return withConnections(input.open, async (connections) => {
    const { remote, run: found } = await findRun(input.id, input.server, connections);
    const client = await connections.client(remote);
    const finished = TERMINAL_STATUSES.has(found.status) && !found.activeRunId;
    return follow(client, remote, found.conversationId, 0, input.signal, io, finished ? found.lastEventId : undefined);
  });
}

export async function cancel(input: { id: string; server?: string; open?: RemoteOpener }, io = processIO): Promise<void> {
  const c = palette(io.color === true);
  await withConnections(input.open, async (connections) => {
    const { remote, run: found } = await findRun(input.id, input.server, connections);
    await (await connections.client(remote)).cancel(found.conversationId);
    io.out(`  ${c.green("✓")} Stopped ${found.conversationId.slice(0, 8)}\n`);
  });
}

/** `dl pull <id>`: check out a task's branch here. */
export async function pull(input: { id: string; server?: string; cwd: string; open?: RemoteOpener }, io = processIO): Promise<void> {
  const c = palette(io.color === true);
  // The server is only asked for the branch name; the code itself comes from GitHub.
  const { run: found } = await withConnections(input.open, (connections) => findRun(input.id, input.server, connections));
  const branch = found.branch;
  if (!branch) throw new Error("That task has no branch");
  if (found.activeRunId) io.err(`  ${c.yellow("!")} It's still running; you'll get what it has pushed so far.\n`);
  const git = (args: string[]) => execFileAsync("git", ["-C", input.cwd, ...args]);
  try {
    await git(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  } catch {
    throw new Error(`Branch ${branch} isn't on GitHub yet (a task pushes it when it finishes a step)`);
  }
  const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  if (exists) {
    await git(["switch", branch]);
    await git(["merge", "--ff-only", `origin/${branch}`]);
  } else {
    await git(["switch", "-c", branch, "--track", `origin/${branch}`]);
  }
  io.out(`  ${c.green("✓")} On ${c.bold(branch)}${found.pullRequestURL ? `  ${c.dim(oneLine(found.pullRequestURL))}` : ""}\n`);
}

/** `dl servers [remove NAME | rename OLD NEW]`: the servers this laptop is connected to. */
export async function servers(args: string[], io = processIO): Promise<number> {
  const c = palette(io.color === true);
  if (args[0] === "rename") return renameServer(args.slice(1), io);
  if (args[0] === "remove") {
    const name = args[1] ?? "";
    const removed = (await loadRemotes()).find((remote) => remote.name === name);
    if (!removed || !(await removeRemote(name))) {
      io.err(`  ${c.red("✗")} Not connected to "${name}".\n`);
      return 1;
    }
    const onServer = `sudo dl laptops remove "${clientName()}"`;
    io.out(`  ${c.green("✓")} Forgot ${name}. To disconnect it on the server too: ${removed.ssh ? `${sshCommandLine(removed.ssh)} '${onServer}'` : onServer}\n`);
    return 0;
  }
  const remotes = await loadRemotes();
  if (remotes.length === 0) {
    io.out(`\n  Nothing set up yet.  ${c.bold("dl setup")}  ${c.dim("or, for a server someone else set up:")} ${c.bold("dl connect https://your-server")}\n\n`);
    return 0;
  }
  const current = await defaultName();
  io.out("\n");
  for (const remote of remotes) io.out(`  ${mark(remote, current, c)} ${remote.name.padEnd(16)} ${where(remote)}  ${c.dim(`until ${remote.expiresAt.slice(0, 10)}`)}\n`);
  io.out(remotes.length > 1 ? `\n  ${c.dim(`● is where tasks go without --server. Change it: dl use NAME`)}\n\n` : "\n");
  return 0;
}

/** `dl use [NAME]`: set, or show, where commands go when no --server is given. */
export async function use(args: string[], io = processIO): Promise<number> {
  const c = palette(io.color === true);
  const name = args[0];
  if (name === undefined) {
    const file = await loadRemotesFile();
    if (file.remotes.length === 0) {
      io.out(`  Nothing set up yet.  ${c.bold("dl setup")}\n`);
      return 0;
    }
    const current = await defaultName();
    io.out(current
      ? `  Tasks go to ${c.bold(current)} unless you pass --server NAME.${file.remotes.length > 1 ? `  ${c.dim(`Change it: dl use NAME (${file.remotes.map((entry) => entry.name).join(", ")})`)}` : ""}\n`
      : `  No default yet. Pick one: dl use NAME  ${c.dim(`(${file.remotes.map((entry) => entry.name).join(", ")})`)}\n`);
    return 0;
  }
  try {
    const remote = await setDefaultRemote(name);
    io.out(`  ${c.green("✓")} Tasks now go to ${c.bold(remote.name)} ${c.dim(where(remote))} unless you pass --server NAME.\n`);
    return 0;
  } catch (error) {
    io.err(`  ${c.red("✗")} ${describeError(error)}\n`);
    return 1;
  }
}

/** Where a command without --server goes, or undefined when that's ambiguous. */
async function defaultName(): Promise<string | undefined> {
  return resolveTarget(undefined).then((target) => target.remote.name, () => undefined);
}

function mark(remote: RemoteServer, current: string | undefined, c: ReturnType<typeof palette>): string {
  return remote.name === current ? c.green("●") : c.dim("○");
}

/** `dl servers rename OLD NEW`: only this laptop's name for it; the server doesn't change. */
export async function renameServer(args: string[], io = processIO, path?: string): Promise<number> {
  const c = palette(io.color === true);
  const [from, to] = args;
  if (!from || !to || args.length > 2) {
    io.err(`  Usage: dl servers rename OLD NEW   ${c.dim("(names: lowercase letters, digits, and dashes)")}\n`);
    return 2;
  }
  try {
    await renameRemote(from, to, path);
  } catch (error) {
    io.err(`  ${c.red("✗")} ${(error as Error).message}.\n`.replace(/\.\.\n$/, ".\n"));
    return 1;
  }
  io.out(`  ${c.green("✓")} Renamed ${from} to ${c.bold(to)}  ${c.dim(`dl run --server ${to} …`)}\n`);
  return 0;
}

/** `dl status` on a laptop: what this is, which places it's connected to, what to type next. */
export async function laptopHome(
  io = processIO,
  open?: RemoteOpener,
  model: (place: string) => Promise<string | undefined> = laptopModel,
  versions?: { ssh: SshExec; latest?: () => Promise<ServerVersions | undefined>; laptop?: string; hotcell?: string; local?: () => Promise<ServerVersions | undefined> },
  /** The free tier account line (see free-tier.ts), when Autopilot here uses the free tier. */
  freeTier?: Promise<string | undefined>,
  /** The chosen free model line (see free-providers.ts), when Autopilot here uses the free tier. */
  freeModel?: Promise<string | undefined>,
): Promise<boolean> {
  const c = palette(io.color === true);
  const remotes = await loadRemotes();
  if (remotes.length === 0) return false;
  let running = 0;
  let total = 0;
  const providers = new Map<string, { provider?: string; model?: string }>();
  await withConnections(open, async (connections) => {
    for (const remote of remotes) {
      const client = await connections.client(remote).catch(() => undefined);
      const list = await client?.listConversations().catch(() => undefined);
      running += list?.filter((entry) => entry.activeRunId !== null).length ?? 0;
      total += list?.length ?? 0;
      const catalog = await client?.catalog().catch(() => undefined);
      providers.set(remote.name, { ...(catalog?.provider ? { provider: catalog.provider.name } : {}), ...(catalog?.defaultModel ? { model: catalog.defaultModel } : {}) });
    }
  });
  const [current, outdated, installed, freeTierText, freeModelText] = await Promise.all([
    defaultName(),
    versions ? outdatedServers(remotes, versions).catch(() => []) : Promise.resolve([]),
    versions ? placeVersions(remotes, versions).catch(() => new Map<string, ServerVersions>()) : Promise.resolve(new Map<string, ServerVersions>()),
    (freeTier ?? Promise.resolve(undefined)).catch(() => undefined),
    (freeModel ?? Promise.resolve(undefined)).catch(() => undefined),
  ]);
  const models = new Map(await Promise.all(remotes.map(async (remote) => [remote.name, await model(remote.name)] as const)));
  io.out(`\n  ${c.bold("Directionally Local")}  ${c.dim("on this computer")}\n\n`);
  io.out("  Coding agents that run on this computer or your own server: send a task, get a pull request back.\n\n");
  io.out(`  ${c.dim("Runs on".padEnd(11))}${remotes.map((remote) => `${mark(remote, current, c)} ${remote.name} ${c.dim(where(remote))}`).join(", ")}   ${c.dim(remotes.length > 1 ? "dl servers · dl use NAME" : "dl servers")}\n`);
  io.out(`  ${c.dim("Tasks".padEnd(11))}${running} running · ${total} in all   ${c.dim("dl runs")}\n`);
  for (const remote of remotes) {
    const info = providers.get(remote.name) ?? {};
    const chosen = models.get(remote.name) ?? info.model ?? DEFAULT_MODEL;
    const prefix = remotes.length > 1 ? `${remote.name} · ` : "";
    const first = remotes.indexOf(remote) === 0;
    io.out(`  ${c.dim((first ? "Model" : "").padEnd(11))}${prefix}${info.provider ? `${info.provider} · ` : ""}${chosen}${first ? `   ${c.dim("dl model · dl provider")}` : ""}\n`);
  }
  const laptop = versions?.laptop ?? pinnedAutopilotVersion();
  const laptopHotcell = versions?.hotcell ?? pinnedHotcellVersion();
  const places = (pick: (versions: ServerVersions) => string) =>
    remotes.map((remote) => `${remote.name} ${installed.has(remote.name) ? pick(installed.get(remote.name)!) : "?"}`).join(" · ");
  io.out(`  ${c.dim("Autopilot".padEnd(11))}${laptop} here · ${places((entry) => entry.autopilot)}\n`);
  io.out(`  ${c.dim("Hotcell".padEnd(11))}${laptopHotcell} here · ${places((entry) => entry.hotcell)}\n`);
  if (freeTierText) io.out(`  ${c.dim("Free tier".padEnd(11))}${freeTierText}\n`);
  if (freeModelText) io.out(`  ${c.dim("Free model".padEnd(11))}${freeModelText}   ${c.dim("dl models")}\n`);
  for (const remote of remotes) {
    const version = installed.get(remote.name);
    if (version && version.autopilot !== laptop) io.out(`  ${c.yellow("!")} ${remote.name} runs Autopilot ${version.autopilot}, this laptop ${laptop}   ${c.dim(`dl update ${remote.name}`)}\n`);
    if (version && version.hotcell !== laptopHotcell) io.out(`  ${c.yellow("!")} ${remote.name} runs Hotcell ${version.hotcell}, this dl pins ${laptopHotcell}   ${c.dim(`dl update ${remote.name}`)}\n`);
  }
  for (const entry of outdated) io.out(`  ${c.yellow("!")} ${entry.name} is behind: ${entry.notice}   ${c.dim(`dl update ${entry.name}`)}\n`);
  io.out("\n");
  // Bare dl goes where the default place is: plain Autopilot here, or a session on a server.
  const here = current === PAIRED_NAME;
  io.out(`  ${c.dim("Talk to an agent: type")}  ${c.bold("dl")}  ${c.dim(here ? "(Autopilot, in the folder you're in)" : "(inside a GitHub repository, it works on that repository; elsewhere, a chat)")}\n`);
  io.out(`  ${c.dim("Or hand off a one-off task:")}  ${c.bold('dl run "fix the flaky checkout test"')}\n\n`);
  return true;
}

/** What `dl status` shows on a laptop with no places: what's installed, and how to start. */
export interface ReadyHere {
  /** dl's own version. */
  dl: string;
  /** The Autopilot plain `dl` runs; undefined when none is installed. */
  autopilot?: string;
  /** Whether that Autopilot is the one installed with dl (else one on PATH). */
  bundled?: boolean;
  /** Where dl is installed, as the person would type it (~ for the home directory). */
  installedIn: string;
  /** False when that Autopilot has no provider yet (or the free tier isn't signed in); undefined when unknown. */
  setUp?: boolean;
  /** The free tier account line ("@login · 49.9M of 50M tokens left this week · resets Mon 09:00"), when Autopilot uses the free tier. */
  freeTier?: string;
  /** The chosen free model with its provider and speed ("DeepSeek V4.1 Flash 1214 · Luminal · ~85 tok/s"), when Autopilot uses the free tier. */
  freeModel?: string;
  /** dl's own sign-in ("Starter plan · key dl_sk_…ab12"); undefined when not signed in. */
  account?: string;
  /** The coding agents found here, the last used first ("Claude Code (last used), Cursor"). */
  agents?: string;
}

/** `dl status`'s line when Autopilot can't start a session yet. */
export const NOT_SIGNED_IN = "Autopilot has no provider yet: run dl autopilot in a project folder and choose one.";

/**
 * `dl status` on a laptop where nothing else is set up: plain `dl` works already (it runs
 * Autopilot in the folder you're in), so say that, what's installed where, and what's next.
 */
export function laptopReady(info: ReadyHere, io: LaptopIO = processIO): void {
  const c = palette(io.color === true);
  const row = (label: string, text: string) => io.out(`  ${c.dim(label.padEnd(11))}${text}\n`);
  io.out(`\n  ${c.bold("Directionally Local")}  ${c.dim("on this computer")}\n\n`);
  row("dl", `${info.dl} ${c.dim(`· installed in ${info.installedIn}`)}`);
  row("Account", info.account ?? `${c.yellow("not signed in")}   ${c.dim("run dl to sign in or sign up")}`);
  if (info.agents !== undefined) row("Agents", info.agents || c.dim("none found yet"));
  row("Autopilot", info.autopilot
    ? `${info.autopilot} ${c.dim(info.bundled === false ? "· the one on your PATH" : "· installed by dl")}`
    : c.dim("not installed · optional: dl autopilot downloads it"));
  if (info.autopilot && info.setUp === false && !info.account) io.out(`  ${c.yellow("!")} ${NOT_SIGNED_IN}\n`);
  else if (info.autopilot) {
    if (info.freeTier) row("Free tier", info.freeTier);
    if (info.freeModel) row("Free model", `${info.freeModel}   ${c.dim("dl models")}`);
  }
  io.out("\n");
  io.out(`  ${c.dim("Start, in a project folder:")}\n`);
  io.out(`     ${c.bold("dl")}          ${c.dim("open your coding agent (the last one you used is first)")}\n`);
  io.out(`     ${c.bold("dl claude")}   ${c.dim("open one directly: dl claude, dl opencode, dl pi, dl t3, dl autopilot")}\n`);
  io.out(`     ${c.bold("dl -c")}       ${c.dim("continue the last agent's latest session there")}\n`);
  io.out(`     ${c.bold("dl api-key")}  ${c.dim("your key and base URLs, for any other tool")}\n\n`);
  io.out(`  ${c.dim("Next steps")}\n`);
  io.out(`     ${c.bold('dl run "fix the flaky checkout test"')}   ${c.dim("a background task that ends in a pull request")}\n`);
  io.out(`     ${c.bold("dl setup")}    ${c.dim("set up where background tasks run: your own server, or this computer")}\n\n`);
  io.out(`  ${c.dim("A server of your own (on Ubuntu or Debian):")}\n`);
  io.out(`     curl -fsSL https://dl.new/install.sh | sudo DL_MODE=server sh\n`);
  io.out(`  ${c.dim("Already have one? Connect this laptop to it:")}\n`);
  io.out(`     dl connect https://your-server\n\n`);
}

async function follow(
  client: RemoteClient,
  remote: RemoteServer,
  conversationId: string,
  cursor: number,
  signal: AbortSignal | undefined,
  io: LaptopIO,
  replayUntil?: number,
): Promise<number> {
  const c = palette(io.color === true);
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const renderer = new EventRenderer(io, c);
  let outcome: string | undefined;
  let finalEvent: RemoteEvent | undefined;
  try {
    if (replayUntil === undefined || replayUntil > cursor) {
      for await (const event of client.events(conversationId, cursor, controller.signal)) {
        renderer.render(event);
        if (RUN_END_EVENTS.has(event.type)) {
          outcome = event.type;
          finalEvent = event;
        }
        if (replayUntil === undefined ? RUN_END_EVENTS.has(event.type) : event.id >= replayUntil) break;
      }
    }
    if (replayUntil !== undefined && !controller.signal.aborted) outcome ??= "completed";
  } finally {
    signal?.removeEventListener("abort", stop);
    controller.abort();
  }
  renderer.finish();
  const id = conversationId.slice(0, 8);
  if (!outcome) {
    io.err(`\n  ${c.dim(`Stopped watching ${id}; it keeps running on ${remote.name}.`)} dl watch ${id}\n`);
    return 0;
  }
  const final = await client.getConversation(conversationId);
  if (outcome === "completed") {
    io.err(`\n  ${c.green("✓")} ${c.bold(id)} done${final.pullRequestURL ? `  ${oneLine(final.pullRequestURL)}` : c.dim("  (no changes, so no pull request)")}\n`);
    if (final.pullRequestURL) io.err(`  ${c.dim("Check it out here:")} dl pull ${id}\n`);
    io.err("\n");
    return 0;
  }
  io.err(`\n  ${c.red("✗")} ${id} ${outcome}\n`);
  const reason = failureReason(finalEvent);
  if (reason) for (const line of wrap(reason, 100, 3)) io.err(`    ${c.dim(line)}\n`);
  if (renderer.unpriced || isModelNotPriced(JSON.stringify(final))) {
    io.err(`  This model isn't in your server's price list yet. Run ${c.bold("dl setup")} to refresh it, or pick another model with -m.\n`);
  } else {
    const hint = reason ? failureHint(reason) : undefined;
    if (hint) io.err(`  ${c.dim(hint)}\n`);
  }
  io.err("\n");
  return 1;
}

/** Writes the agent's text as it streams and one line per tool call. */
class EventRenderer {
  private midLine = false;
  /** Hotcell refused the model for lack of a price (a stale price list on the server). */
  unpriced = false;

  constructor(private readonly io: LaptopIO, private readonly c: ReturnType<typeof palette>) {}

  render(event: RemoteEvent): void {
    const data = event.data;
    if (event.type !== "assistant.delta" && !this.unpriced && isModelNotPriced(JSON.stringify(data))) this.unpriced = true;
    if (event.type === "assistant.delta") {
      const text = printable(typeof data.text === "string" ? data.text : typeof data.delta === "string" ? data.delta : "");
      if (!text) return;
      this.io.out(text);
      this.midLine = !text.endsWith("\n");
      return;
    }
    if (event.type === "tool.activity" && data.activity === "started") {
      const input = typeof data.input === "string" ? ` ${oneLine(data.input, 110)}` : "";
      this.line(`  ${this.c.dim(`› ${oneLine(String(data.tool ?? "tool"), 60)}${input}`)}`);
      return;
    }
    if (event.type === "tool.activity" && data.activity === "failed") {
      this.line(`  ${this.c.red(`✗ ${oneLine(String(data.tool ?? "tool"), 60)} failed`)}`);
      return;
    }
    if (event.type === "checkpoint.created" && typeof data.message === "string") {
      this.line(`  ${this.c.dim(`● ${oneLine(data.message, 100)}`)}`);
    }
  }

  finish(): void {
    if (this.midLine) this.io.out("\n");
    this.midLine = false;
  }

  private line(text: string): void {
    this.finish();
    this.io.out(`${text}\n`);
  }
}

async function findRun(id: string, server: string | undefined, connections: Connections): Promise<{ remote: RemoteServer; run: RemoteConversation }> {
  const needle = id.trim().toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/.test(needle)) throw new Error("Task IDs are the short hex IDs dl runs shows");
  const remotes = server ? [await resolveRemote(server)] : await loadRemotes();
  const matches: Array<{ remote: RemoteServer; run: RemoteConversation }> = [];
  const unreachable: string[] = [];
  for (const remote of remotes) {
    const list = await connections.client(remote).then((client) => client.listConversations(200)).catch((error: unknown) => {
      unreachable.push(`${remote.name}: ${describeError(error)}`);
      return [];
    });
    for (const entry of list) if (entry.conversationId.startsWith(needle)) matches.push({ remote, run: entry });
  }
  // Say why when a server couldn't be asked (e.g. its SSH tunnel failed), rather than "no task".
  if (matches.length === 0) throw new Error(`No task ${id} on ${server ?? "any connected server"}${unreachable.length ? `\n${unreachable.join("\n")}` : ""}`);
  if (matches.length > 1) throw new Error(`${id} matches several tasks; use more characters`);
  return matches[0]!;
}

/**
 * The task's model: -m/--model; else the laptop's model for the place (dl model, else
 * Autopilot's), if the place offers it; else the place's own default (the one chosen in
 * Autopilot's picker); else DEFAULT_MODEL, if offered. Never just the first in the list
 * (that's a whole catalog, in no useful order).
 */
export function pickModel(catalog: ModelCatalog | string[], requested: string | undefined, preferred: string | undefined): string {
  const { models, defaultModel, provider } = Array.isArray(catalog) ? { models: catalog, defaultModel: undefined, provider: undefined } : catalog;
  const how = `Pick one: dl run -m <model> "task"  (or dl model, for ${provider?.name ?? "the provider"}'s list)`;
  if (requested) {
    if (!models.includes(requested)) throw new Error(`The server doesn't offer ${requested}. ${how}`);
    return requested;
  }
  if (preferred && models.includes(preferred)) return preferred;
  if (defaultModel && models.includes(defaultModel)) return defaultModel;
  if (models.includes(DEFAULT_MODEL)) return DEFAULT_MODEL;
  if (models.length === 0) throw new Error(`The server offers no models; check its ${provider?.name ?? "provider"} key (dl provider)`);
  const tried = preferred && preferred !== DEFAULT_MODEL ? `your model (${preferred}) or ${DEFAULT_MODEL}` : DEFAULT_MODEL;
  throw new Error(`The server doesn't offer ${tried}. ${how}`);
}


/** Where a place is, as people know it: this computer, its URL, or the SSH destination its tunnel goes to. */
function where(remote: RemoteServer): string {
  if (remote.ssh) return `ssh ${remote.ssh.target}${remote.ssh.port ? `:${remote.ssh.port}` : ""}`;
  return remote.name === PAIRED_NAME ? "this computer" : remote.url;
}

function clientName(): string {
  const host = hostname().replace(/\.local$/, "").replace(/[^\p{L}\p{N} ._'()@-]/gu, "-").slice(0, 40) || "laptop";
  return `${host} (dl)`;
}

/** On a terminal, replace the previous "·" line with its outcome; elsewhere just add a line. */
function rewrite(io: LaptopIO): string {
  return io.color === true ? "\x1b[1F\x1b[2K" : "";
}

/** The reason a run ended, from its final event. Servers have used `reason`, `error` and `message`. */
export function failureReason(event: RemoteEvent | undefined): string | undefined {
  if (!event) return undefined;
  for (const key of ["reason", "error", "message", "detail"]) {
    const value = event.data[key];
    if (typeof value === "string" && printable(value).trim()) return printable(value).trim();
  }
  return undefined;
}

/** A next step for the reasons we recognise, or undefined. */
export function failureHint(reason: string): string | undefined {
  const text = reason.toLowerCase();
  if (/context window|token limit|too many tokens|maximum context/.test(text)) return "pick a model with a bigger window: dl model";
  if (/not priced|no such model|model not found|not offered|unknown model/.test(text)) return "pick another model: dl model";
  if (/rate limit|429|quota/.test(text)) return "wait a moment, or check the provider's key: dl provider";
  if (/git_push_failed|push failed|permission denied|bad credentials|401/.test(text)) return "check the GitHub token: dl provider github";
  if (/out of memory|oom|killed/.test(text)) return "the sandbox ran out of memory; try a smaller task";
  return undefined;
}

/** `text` broken into at most `maxLines` lines of `width`, with an ellipsis when it was cut. */
export function wrap(text: string, width: number, maxLines: number): string[] {
  const words = oneLine(text).split(" ").filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1]!.slice(0, width - 1)}…`;
  return kept;
}

/** How many failed tasks `dl runs` asks about; each one is a request. */
const REASON_LOOKUPS = 10;

/** One line per failed task, from its final event. */
async function failureReasons(
  rows: Array<RemoteConversation & { server: string }>,
  remotes: RemoteServer[],
  connections: Connections,
): Promise<Map<string, string>> {
  const reasons = new Map<string, string>();
  let lookups = 0;
  for (const entry of rows) {
    if (lookups >= REASON_LOOKUPS) break;
    if (entry.activeRunId !== null || !["failed", "interrupted"].includes(entry.status)) continue;
    const remote = remotes.find((candidate) => candidate.name === entry.server);
    if (!remote) continue;
    lookups++;
    const event = await connections.client(remote)
      .then((client) => client.lastEvent(entry.conversationId, entry.lastEventId))
      .catch(() => undefined);
    const reason = failureReason(event);
    if (reason) reasons.set(entry.conversationId, reason);
  }
  return reasons;
}

export function describeError(error: unknown): string {
  if (error instanceof RemoteApiError) return `${oneLine(error.message)} (${oneLine(error.code)})`;
  return oneLine(error instanceof Error ? error.message : String(error));
}
