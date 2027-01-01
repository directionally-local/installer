import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { main, readAnswers } from "./cli.js";
import { agentCapacity, parseDfFreeGb, parseInterfaceIp, parseMemTotalMb, parseOsRelease } from "./detect.js";
import { doctor, formatChecks } from "./doctor.js";
import { pinnedAutopilotVersion } from "./versions.js";
import { PATHS, autopilotUnit, envFile, hotcellUnit, parseEnvFile } from "./layout.js";
import { saveRemote } from "./laptop/config.js";
import { CODEX_TAIL } from "./laptop/leftover-setup.js";
import { ScriptedPrompter } from "./prompt.js";
import { readState, writeState } from "./state.js";
import { FakeSystem } from "./test-support/fake-system.js";
import { uninstall } from "./uninstall.js";
import { up } from "./up.js";
import { withCatalog } from "./test-support/fake-catalog.js";

const fetchOk = withCatalog((async () => Response.json({ login: "octo" })) as unknown as typeof fetch);

async function installed(): Promise<FakeSystem> {
  const system = new FakeSystem();
  await up(system, {
    prompter: new ScriptedPrompter({
      "Tailscale auth key": "tskey-auth-k1-abc",
      "OpenRouter API key": `sk-or-v1-${"a".repeat(40)}`,
      "GitHub token": `github_pat_${"b".repeat(40)}`,
    }),
    fetchImpl: fetchOk,
    sleep: async () => {},
  });
  return system;
}

describe("doctor", () => {
  it("passes on a healthy install and names a fix for each failure", async () => {
    const system = await installed();
    const healthy = await doctor(system, undefined, { env: {} });
    assert.deepEqual(healthy.filter((check) => !check.ok).map((check) => check.name), [], formatChecks(healthy));

    system.enabled.delete("hotcell.service");
    system.hotcellKeys.clear();
    const broken = await doctor(system, undefined, { env: {} });
    const failed = broken.filter((check) => !check.ok);
    assert.deepEqual(failed.map((check) => check.name), ["sandboxes", "model key"]);
    // Fixes are dl commands, never Tailscale, systemd, or journalctl.
    assert.match(formatChecks(broken), /✗ sandboxes[\s\S]*fix: dl logs hotcell · then dl up/);
    assert.doesNotMatch(formatChecks(broken), /journalctl|systemctl|tailscale serve/);
  });

  it("reports only password presence, without probing with it or changing files", async () => {
    const system = await installed();
    const password = "dummy-doctor-password-not-for-real-use";
    system.files.set(PATHS.autopilotEnv, { content: `AUTOPILOT_SERVER_PASSWORD=${password}\n`, mode: 0o640 });
    const files = structuredClone(system.files);
    const commands = system.commands.length;
    const probes: string[][] = [];
    const probe = system.probe.bind(system);
    system.probe = async (command: string, args: string[]) => {
      probes.push([command, ...args]);
      return probe(command, args);
    };

    const checks = await doctor(system, undefined, { env: {} });
    assert.deepEqual(checks.find((check) => check.name === "agent server password"), {
      name: "agent server password", ok: true, detail: "configured", fix: "sudo dl up",
    });
    assert.match(formatChecks(checks), /✓ agent server password +configured/);
    for (const output of [JSON.stringify(checks), formatChecks(checks), JSON.stringify(probes), JSON.stringify(system.logs)]) {
      assert.ok(!output.includes(password), "password never leaves the presence check");
    }
    assert.deepEqual(system.files, files, "doctor never changes the env file");
    assert.equal(system.commands.length, commands, "doctor runs no mutating commands");
  });

  for (const [name, content] of [
    ["missing key", "OTHER_SETTING=dummy\n"],
    ["empty key", "AUTOPILOT_SERVER_PASSWORD=\n"],
    ["missing file", undefined],
  ] as const) {
    it(`warns about the agent server password with a ${name}`, async () => {
      const system = await installed();
      if (content === undefined) system.files.delete(PATHS.autopilotEnv);
      else system.files.set(PATHS.autopilotEnv, { content, mode: 0o640 });
      const files = structuredClone(system.files);
      const checks = await doctor(system, undefined, { env: {} });
      assert.deepEqual(checks.find((check) => check.name === "agent server password"), {
        name: "agent server password", ok: true, warn: true,
        detail: "missing; legacy API has no password", fix: "sudo dl up",
      });
      assert.match(formatChecks(checks), /! agent server password +missing; legacy API has no password\n +fix: sudo dl up/);
      assert.deepEqual(system.files, files, "doctor is read-only even when the password is missing");
      assert.equal(checks.find((check) => check.name === "agent server API")?.ok, true, "bearer API health is unchanged");
    });
  }

  it("names leftover by-hand setup and points at the exact line", async () => {
    const system = new FakeSystem();
    system.files.set("/home/alice/.codex/config.toml", { content: 'model_provider = "dl"\n\n[model_providers.dl]\nbase_url = "https://api.dl.new/v1"\n', mode: 0o644 });
    const checks = await doctor(system, new Date(), { env: { HOME: "/home/alice" } });
    const codex = checks.find((check) => check.name === "codex config");
    assert.ok(codex, "a codex config check is added");
    assert.equal(codex.ok, false);
    assert.match(codex.detail, /~\/\.codex\/config\.toml:1/);
    assert.match(codex.detail, /model_provider/);
    assert.equal(
      codex.fix,
      "delete the [model_providers.dl] table (lines 3-5), delete the model_provider line (line 1), then use dl codex — it sets the provider for one run and leaves ~/.codex/config.toml alone. Keep them only if you want plain codex on dl, where just the DeepSeek model works.",
    );
    assert.equal(codex.fix!.split(CODEX_TAIL).length - 1, 1, "the shared codex tail appears once");
    assert.equal(codex.fix!.split("delete the").length - 1, 2, "each instruction is said once");
  });

  it("renders the shell environment detail once, with a colon", async () => {
    const checks = await doctor(new FakeSystem(), new Date(), {
      env: { HOME: "/home/alice", ANTHROPIC_BASE_URL: "https://api.dl.new/anthropic", ANTHROPIC_AUTH_TOKEN: "token-value" },
    });
    const shell = checks.find((check) => check.name === "shell environment");
    assert.ok(shell, "a shell environment check is added");
    assert.equal(shell.detail, "environment: ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: set to dl");
    assert.ok(!formatChecks(checks).includes("token-value"), "never prints a value");

    const keyOnly = await doctor(new FakeSystem(), new Date(), { env: { HOME: "/home/alice", DL_API_KEY: "key-value" } });
    const key = keyOnly.find((check) => check.name === "shell environment");
    assert.ok(key, "a shell environment check is added for DL_API_KEY");
    assert.equal(key.detail, "environment: DL_API_KEY: set");
    assert.ok(!formatChecks(keyOnly).includes("key-value"), "never prints a value");
  });

  it("warns about dl claude in T3 Code and shows how to remove it", async () => {
    const system = await installed();
    system.files.set("/home/alice/.t3/userdata/settings.json", {
      content: JSON.stringify({ providerInstances: { "dl-claude": { driver: "claudeAgent" } } }),
      mode: 0o644,
    });
    const checks = await doctor(system, new Date(), { env: { HOME: "/home/alice" } });
    const t3 = checks.find((check) => check.name === "T3 Code");
    assert.ok(t3, "a T3 Code check is added");
    assert.equal(t3.ok, true);
    assert.equal(t3.warn, true);
    assert.match(formatChecks(checks), /! T3 Code [\s\S]*dl t3 remove/);
  });
});

describe("doctor: model prices", () => {
  it("counts the models, warns (not fails) after a week, and fails when the list is missing", async () => {
    const system = await installed();
    const check = async (now = new Date()) => (await doctor(system, now, { env: {} })).find((entry) => entry.name === "model prices")!;
    assert.deepEqual(await check(), { name: "model prices", ok: true, detail: "3 models · updated today", fix: "sudo dl up (downloads them from openrouter.ai)" });

    const later = new Date(Date.now() + 10 * 86_400_000);
    const stale = await check(later);
    assert.equal(stale.ok, true);
    assert.equal(stale.warn, true);
    assert.equal(stale.detail, "3 models · 10 days old; dl up refreshes it");
    const text = formatChecks(await doctor(system, later, { env: {} }));
    assert.match(text, /! model prices +3 models · 10 days old; dl up refreshes it\n/);
    assert.match(text, /All good/);

    system.files.delete(PATHS.modelPrices);
    const missing = await check();
    assert.equal(missing.ok, false);
    assert.match(formatChecks(await doctor(system, undefined, { env: {} })), /✗ model prices +missing; tasks fail with "model not priced"\n +fix: sudo dl up/);
  });
});

describe("doctor over SSH access", () => {
  it("skips the Tailscale checks and says how it's reached", async () => {
    const system = await installed();
    const state = (await readState(system))!;
    await writeState(system, { ...state, access: { mode: "ssh", url: "http://127.0.0.1:4096" } });
    const commands = system.commands.length;
    const checks = await doctor(system, undefined, { env: {} });
    assert.deepEqual(checks.filter((check) => !check.ok).map((check) => check.name), []);
    assert.ok(!checks.some((check) => check.name === "private access" || check.name === "reachable"));
    assert.match(checks.find((check) => check.name === "installed")!.detail, /, over SSH from your laptop$/);
    assert.equal(system.commands.length, commands, "doctor only probes");
  });
});

describe("uninstall", () => {
  it("removes services and software but keeps data by default", async () => {
    const system = await installed();
    system.containers.push("abc123");
    await uninstall(system);
    assert.deepEqual([...system.enabled], ["docker.service"], "none of ours left enabled; Docker stays");
    for (const unit of ["hotcell.service", "autopilot.service", "directionallylocal-metadata-block.service"]) {
      assert.equal(system.files.has(`${PATHS.units}/${unit}`), false, unit);
    }
    assert.equal(await system.exists(PATHS.root), false);
    assert.ok(system.ran.includes("docker rm -f abc123"));
    assert.ok(system.ran.includes("tailscale serve --https=443 http://127.0.0.1:4096 off"));
    assert.ok(system.files.has(PATHS.githubEnv), "config is kept without --purge");
    assert.ok(system.users.has("autopilot"));
  });

  it("--purge also removes config, data, accounts, and the sandbox image", async () => {
    const system = await installed();
    await uninstall(system, { purge: true });
    for (const path of [PATHS.state, PATHS.githubEnv, PATHS.hotcellEnv, PATHS.asterConfig]) assert.equal(system.files.has(path), false, path);
    assert.ok(system.ran.includes("userdel autopilot") && system.ran.includes("userdel hotcell"));
    assert.ok(system.ran.includes(`docker image rm directionallylocal-cell:${pinnedAutopilotVersion()}`));
  });
});

describe("host detection", () => {
  it("parses the facts preflight needs", () => {
    assert.deepEqual(parseOsRelease('ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n'), { id: "ubuntu", versionId: "24.04", codename: "noble", prettyName: "Ubuntu 24.04.1 LTS" });
    assert.equal(parseMemTotalMb("MemTotal:       16303972 kB\nMemFree: 1 kB\n"), 15922);
    assert.equal(parseDfFreeGb("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 83886080 4194304 73400320 6% /\n"), 70);
    assert.equal(parseInterfaceIp("4: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0"), "172.17.0.1");
    assert.equal(parseInterfaceIp(""), undefined);
  });

  it("estimates capacity from memory and CPUs", () => {
    assert.equal(agentCapacity({ memoryMb: 4096, cpus: 2 }, 1024), 2);
    assert.equal(agentCapacity({ memoryMb: 65536, cpus: 16 }, 1024), 32);
    assert.equal(agentCapacity({ memoryMb: 65536, cpus: 4 }, 1024), 8, "CPU-bound");
    assert.equal(agentCapacity({ memoryMb: 2048, cpus: 1 }, 1024), 1, "always at least one");
  });
});

describe("rendered files", () => {
  it("round-trips env files and refuses values that could inject lines", () => {
    const text = envFile("test", { A: "1", B_C: "x=y" });
    assert.deepEqual(parseEnvFile(text), { A: "1", B_C: "x=y" });
    assert.throws(() => envFile("test", { A: "1\nEVIL=1" }), /invalid env entry/);
    assert.throws(() => envFile("test", { "a-b": "1" }), /invalid env entry/);
  });

  it("runs both services as unprivileged users with a read-only system", () => {
    for (const unit of [hotcellUnit(), autopilotUnit()]) {
      assert.match(unit, /^User=(hotcell|autopilot)$/m);
      assert.match(unit, /^ProtectSystem=strict$/m);
      assert.match(unit, /^NoNewPrivileges=true$/m);
    }
    assert.match(autopilotUnit(), /serve --hostname 127\.0\.0\.1 --port 4096/);
  });
});

describe("package", () => {
  it("names its repository, which npm checks against the release's provenance", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { repository?: { url?: string } };
    // A missing or different URL fails `npm publish --provenance` with E422.
    assert.equal(pkg.repository?.url, "git+https://github.com/directionally-local/installer.git");
  });
});

describe("cli", () => {
  // Bare `dl` reads the laptop's remotes; keep this machine's own out of it.
  const previousRemotes = process.env.AUTOPILOT_REMOTES_FILE;
  let remotesRoot = "";
  before(async () => {
    remotesRoot = await mkdtemp(join(tmpdir(), "dl-cli-"));
    process.env.AUTOPILOT_REMOTES_FILE = join(remotesRoot, "remotes.json");
  });
  after(async () => {
    if (previousRemotes === undefined) delete process.env.AUTOPILOT_REMOTES_FILE;
    else process.env.AUTOPILOT_REMOTES_FILE = previousRemotes;
    await rm(remotesRoot, { recursive: true, force: true });
  });

  it("prints help and rejects unknown commands", async () => {
    let out = "";
    let err = "";
    const io = { out: (text: string) => { out += text; }, err: (text: string) => { err += text; } };
    assert.equal(await main(["--help"], io), 0);
    assert.match(out, /dl up \[--dry-run\]/);
    assert.match(out, /^Directionally Local: dl gives your coding agent open models \(DeepSeek, Kimi\) on one\nflat plan\./);
    assert.match(out, /dl +the first time: sign in or sign up at dl\.new[\s\S]*dl setup +set up or repair where background tasks run[\s\S]*The first time, it asks where tasks run/);
    assert.match(out, /dl provider +the provider and GitHub token on each place \(dl keys is the same\)/);
    assert.match(out, /--autopilot-version <x\.y\.z> +default: the version this dl ships with \(\d+\.\d+\.\d+\)/);
    assert.match(out, /dl use \[NAME\] +where tasks and bare dl go without --server/);
    assert.match(out, /dl api-key +your dl key and base URLs for any other tool \(Grok Build, Cline/);
    assert.match(out, /dl autopilot \[ARGS\] +Autopilot here, downloaded the first time/);
    assert.match(out, /dl -c, --continue +this computer: the last agent's latest session in this folder; a server:\n +reopen the latest session/);
    assert.match(out, /-m\/--model MODEL/);
    assert.match(out, /dl local status[\s\S]*dl local uninstall[\s\S]*On the server:/);
    assert.doesNotMatch(out, /background coding agents on your own server/i);
    assert.equal(await main(["launch"], io), 2);
    assert.match(err, /Unknown command "launch"/);
    // A server-only command off a server explains what this is, and how to set up a server.
    out = "";
    assert.equal(await main(["previews"], io, { root: true, serverState: async () => undefined }), 1, "previews explains itself, even off a server");
    assert.match(out, /isn't set up on this machine[\s\S]*run on this computer or on your own server[\s\S]*curl -fsSL https:\/\/dl\.new\/install\.sh \| sudo DL_MODE=server sh/);
    out = "";
    assert.equal(await main(["use"], io), 0);
    assert.match(out, /Nothing set up yet\. {2}dl/);
    out = "";
    assert.equal(await main(["--version"], io), 0);
    assert.match(out, /^\d+\.\d+\.\d+\n$/);
  });

  it("lists the laptop's setup commands in help and checks their flags", async () => {
    let out = "";
    let err = "";
    const io = { out: (text: string) => { out += text; }, err: (text: string) => { err += text; } };
    assert.equal(await main(["help"], io), 0);
    assert.match(out, /Used by the laptop's setup[\s\S]*dl up --access ssh --answers-stdin --events json[\s\S]*dl up --needs \[--access ssh\][\s\S]*dl pair --name NAME --json/);
    assert.equal(await main(["up", "--events", "xml"], io), 2);
    assert.match(err, /--events takes json/);
    assert.equal(await main(["up", "--access", "public", "--needs"], io), 2);
    assert.match(err, /--access must be tailscale, loopback or ssh/);
    err = "";
    assert.equal(await main(["pair", "--name", "MacBook"], io), 2, "the JSON is the only form");
    assert.match(err, /Usage: dl pair --name NAME --json/);
    assert.equal(await main(["pair", "--json"], io), 2);
  });

  it("dl status shows the laptop's overview", async () => {
    let out = "";
    const io = { out: (text: string) => { out += text; }, err: () => {} };
    // Stubs: never the real Autopilot, its config or the network.
    const laptop = { root: false, serverState: async () => undefined, dlKey: async () => undefined, detectAgents: async () => [], autopilotAuth: async () => ({ active: "openrouter", setUp: true }), freeTierAccount: async () => { throw new Error("not on the free tier: not asked"); }, freeModel: async () => { throw new Error("not on the free tier: not asked"); } };
    // Right after the install script: no places yet, but plain dl works, so say what's installed and how to start.
    assert.equal(await main(["status"], io, laptop), 0);
    assert.doesNotMatch(out, /isn't set up/);
    assert.doesNotMatch(out, /no provider yet/);
    assert.doesNotMatch(out, /Free tier/);
    assert.match(out, /Directionally Local {2}on this computer\n\n {2}dl {9}\d+\.\d+\.\d+ · installed in \S+\n {2}Account {4}not signed in {3}run dl to sign in or sign up\n {2}Agents {5}none found yet\n {2}Autopilot {2}(\d+\.\d+\.\d+ · installed by dl|not installed · optional: dl autopilot downloads it)\n/);
    assert.match(out, /Start, in a project folder:\n {5}dl {10}open your coding agent \(the last one you used is first\)\n {5}dl claude {3}open one directly[^\n]*\n {5}dl -c {7}continue the last agent's latest session there\n/);
    assert.match(out, /Next steps\n {5}dl run "fix the flaky checkout test" {3}a background task that ends in a pull request\n {5}dl setup {4}set up where background tasks run/);
    assert.match(out, /curl -fsSL https:\/\/dl\.new\/install\.sh \| sudo DL_MODE=server sh\n/);
    assert.match(out, /dl connect https:\/\/your-server/);
    // Before Autopilot has a provider (first run not finished): one line says so.
    out = "";
    assert.equal(await main(["status"], io, { ...laptop, autopilotAuth: async () => ({ active: "directionally-local", setUp: false }) }), 0);
    assert.match(out, /installed by dl\n {2}! Autopilot has no provider yet: run dl autopilot in a project folder and choose one\.\n/);
    assert.doesNotMatch(out, /Free tier/);
    // Signed in to the free tier: who, what's left this week and when it comes back, in local time.
    const free = { ...laptop, autopilotAuth: async () => ({ active: "directionally-local", setUp: true }), freeModel: async () => undefined };
    const resetsAt = "2026-11-09T00:00:00.000Z";
    const reset = new Date(resetsAt).toLocaleDateString("en-US", { weekday: "short" }) + " " + new Date(resetsAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    out = "";
    assert.equal(await main(["status"], io, { ...free, freeTierAccount: async () => ({ login: "octo", remaining: 49_900_000, tokensPerWeek: 50_000_000, resetsAt }) }), 0);
    assert.ok(out.includes(`installed by dl\n  Free tier  @octo · 49.9M of 50M tokens left this week · resets ${reset}\n`), out);
    out = "";
    assert.equal(await main(["status"], io, { ...free, freeTierAccount: async () => ({ login: "octo" }) }), 0);
    assert.match(out, /installed by dl\n {2}Free tier {2}@octo\n\n/, "the service couldn't be asked: the login only");
    // dl Pro's prompt, when the service sends one, under the account line; dl status asks it to count as seen.
    out = "";
    let asked: { showsProPrompt?: boolean } | undefined;
    const prompt = { text: "You've hit this week's free limit. dl Pro: $7/month for higher limits and early access to new models.", upgradeUrl: "https://dl.new/account" };
    assert.equal(await main(["status"], io, { ...free, freeTierAccount: async (options) => ((asked = options), { login: "octo", proPrompt: prompt }) }), 0);
    assert.ok(out.includes(`  Free tier  @octo\n             ${prompt.text} Upgrade: https://dl.new/account\n`), out);
    assert.deepEqual(asked, { showsProPrompt: true });
    // The chosen free model, with its provider and measured speed.
    out = "";
    assert.equal(await main(["status"], io, { ...free, freeTierAccount: async () => ({ login: "octo" }), freeModel: async () => "DeepSeek V4.1 Flash · Luminal · ~85 tok/s" }), 0);
    assert.match(out, /installed by dl\n {2}Free tier {2}@octo\n {2}Free model DeepSeek V4\.1 Flash · Luminal · ~85 tok\/s {3}dl models\n\n/);
    for (const account of [async () => undefined, async () => { throw new Error("offline"); }]) {
      out = "";
      assert.equal(await main(["status"], io, { ...free, freeTierAccount: account }), 0);
      assert.doesNotMatch(out, /Free tier/);
      assert.match(out, /installed by dl\n\n/);
    }
    // As root, with no server install: the same overview, as the install script gives root the plain install too.
    out = "";
    assert.equal(await main(["status"], io, { ...laptop, root: true }), 0);
    assert.match(out, /Directionally Local {2}on this computer\n/);
    assert.doesNotMatch(out, /isn't set up on this machine/);
    await saveRemote({ name: "box", url: "http://127.0.0.1:9", token: "aster_x", credentialId: "c", expiresAt: "2027-01-01T00:00:00.000Z", addedAt: "2026-10-28T09:00:00.000Z" });
    out = "";
    assert.equal(await main(["status"], io, laptop), 0);
    assert.match(out, /Directionally Local {2}on this computer[\s\S]*Runs on +● box/);
    assert.doesNotMatch(out, /Free tier/);
    out = "";
    assert.equal(await main(["status"], io, { ...free, freeTierAccount: async () => ({ login: "octo", remaining: 800, tokensPerWeek: 50_000_000, resetsAt }) }), 0);
    assert.match(out, /Hotcell .*\n {2}Free tier {2}@octo · 800 of 50M tokens left this week · resets /, "with places too");
    out = "";
    assert.equal(await main(["status"], io, { ...free, freeTierAccount: async () => ({ login: "octo" }), freeModel: async () => "GPT-6 Luna · OpenAI" }), 0);
    assert.match(out, /Free tier {2}@octo\n {2}Free model GPT-6 Luna · OpenAI {3}dl models\n/, "with places too");
    assert.match(await (async () => { out = ""; await main(["--help"], io); return out; })(), /dl models +the free tier's models, their providers and measured speeds/);
    assert.match(await (async () => { out = ""; await main(["--help"], io); return out; })(), /dl status +where your agents run, their provider, model and versions, and what they're doing/);
  });

  it("dl pair off a server says it isn't installed", { skip: existsSync(PATHS.state) && "this machine is a server" }, async () => {
    let err = "";
    const io = { out: () => {}, err: (text: string) => { err += text; } };
    assert.equal(await main(["pair", "--name", "MacBook", "--json"], io), 1);
    assert.match(err, /isn't installed on this server yet; run dl up first/);
  });

  it("reads the stdin answers to the end, or to the first line that parses", async () => {
    assert.equal(await readAnswers(Readable.from(['{"openrouterKey":', '"sk-or-x"}'])), '{"openrouterKey":"sk-or-x"}');
    // A laptop that leaves the channel open: the object ends a line, so reading stops there.
    const open = new Readable({ read() {} });
    open.push('{"githubToken":\n"ghp_x"}\n');
    assert.equal(await readAnswers(open), '{"githubToken":\n"ghp_x"}\n');
    await assert.rejects(readAnswers(Object.assign(Readable.from([]), { isTTY: true })), /from a pipe, not a terminal/);
  });
});

describe("dl models", () => {
  it("prints the free tier's providers table, as JSON with --json", async () => {
    let out = "";
    const io = { out: (text: string) => { out += text; }, err: () => {} };
    const seen: Array<{ json?: boolean }> = [];
    const modelsCommand = async (cmdIo: { out: (text: string) => void }, options: { json?: boolean } = {}) => { seen.push(options); cmdIo.out("table\n"); return 0; };
    assert.equal(await main(["models"], io, { modelsCommand }), 0);
    assert.equal(await main(["models", "--json"], io, { modelsCommand }), 0);
    assert.equal(out, "table\ntable\n");
    assert.deepEqual(seen.map((options) => options.json), [false, true]);
  });
});
