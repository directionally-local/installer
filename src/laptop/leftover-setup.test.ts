import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findLeftoverDlSetup } from "./leftover-setup.js";

/** A fresh home folder, removed when the test ends. */
async function tempHome(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "dl-leftover-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const CODEX_CONFIG = [
  'model = "gpt-6.2-astra"',
  'model_provider = "dl"',
  'web_search = "disabled"',
  "[model_providers.dl]",
  'name = "dl"',
  'base_url = "https://api.dl.new/v1"',
  'env_key = "DL_API_KEY"',
  'wire_api = "responses"',
  "",
].join("\n");

describe("leftover by-hand dl setup", () => {
  it("finds nothing in a clean home", async (t) => {
    const home = await tempHome(t);
    assert.deepEqual(await findLeftoverDlSetup({ env: { HOME: home } }), []);
  });

  it("names the codex provider and base_url with their exact lines", async (t) => {
    const home = await tempHome(t);
    await write(join(home, ".codex", "config.toml"), CODEX_CONFIG);
    const findings = await findLeftoverDlSetup({ env: { HOME: home } });
    const codex = findings.filter((finding) => finding.source === "codex");
    assert.equal(codex.length, 2);

    const provider = codex.find((finding) => finding.what.startsWith("model_provider"))!;
    assert.equal(provider.where, "~/.codex/config.toml:2");
    assert.equal(provider.breaks, true);
    assert.equal(provider.fix, "delete the model_provider line (line 2)");

    const baseUrl = codex.find((finding) => finding.what.startsWith("base_url"))!;
    assert.equal(baseUrl.where, "~/.codex/config.toml:6");
    assert.equal(baseUrl.breaks, true);
    assert.equal(baseUrl.fix, "delete the [model_providers.dl] table (lines 4-9)");
  });

  it("honours CODEX_HOME and shows a path outside home as it is", async (t) => {
    const home = await tempHome(t);
    const codexHome = await mkdtemp(join(tmpdir(), "dl-codex-home-"));
    t.after(() => rm(codexHome, { recursive: true, force: true }));
    await write(join(codexHome, "config.toml"), CODEX_CONFIG);
    const findings = await findLeftoverDlSetup({ env: { HOME: home, CODEX_HOME: codexHome } });
    const codex = findings.filter((finding) => finding.source === "codex");
    assert.equal(codex.length, 2);
    assert.ok(codex.every((finding) => finding.where.startsWith(`${codexHome}/config.toml:`)), codex.map((finding) => finding.where).join(", "));
  });

  it("leaves a non-dl codex base_url alone", async (t) => {
    const home = await tempHome(t);
    await write(
      join(home, ".codex", "config.toml"),
      ['model_provider = "openai"', "[model_providers.openai]", 'base_url = "https://api.openai.com/v1"', ""].join("\n"),
    );
    assert.deepEqual(await findLeftoverDlSetup({ env: { HOME: home } }), []);
  });

  it("names the claude env block without ever printing a value", async (t) => {
    const home = await tempHome(t);
    await write(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.dl.new/anthropic", ANTHROPIC_AUTH_TOKEN: "dlh_SUPERSECRET" } }),
    );
    const findings = await findLeftoverDlSetup({ env: { HOME: home } });
    const claude = findings.filter((finding) => finding.source === "claude");
    assert.equal(claude.length, 1);
    assert.match(claude[0]!.what, /ANTHROPIC_BASE_URL/);
    assert.match(claude[0]!.what, /ANTHROPIC_AUTH_TOKEN/);
    assert.match(claude[0]!.where, /^~\/\.claude\/settings\.json:\d+$/);
    assert.equal(claude[0]!.breaks, true);
    assert.ok(!JSON.stringify(findings).includes("SUPERSECRET"));
  });

  it("leaves a real Anthropic key in claude settings alone", async (t) => {
    const home = await tempHome(t);
    await write(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-real" } }));
    assert.deepEqual(await findLeftoverDlSetup({ env: { HOME: home } }), []);
  });

  it("notes dl claude in T3 Code and points at dl t3 remove", async (t) => {
    const home = await tempHome(t);
    await write(join(home, ".t3", "userdata", "settings.json"), JSON.stringify({ providerInstances: { "dl-claude": { driver: "claudeAgent" } } }));
    const findings = await findLeftoverDlSetup({ env: { HOME: home } });
    const t3 = findings.filter((finding) => finding.source === "t3");
    assert.equal(t3.length, 1);
    assert.equal(t3[0]!.breaks, false);
    assert.match(t3[0]!.fix, /dl t3 remove/);
  });

  it("names the shell variables set to dl, never their values", async (t) => {
    const home = await tempHome(t);
    const findings = await findLeftoverDlSetup({
      env: {
        HOME: home,
        ANTHROPIC_BASE_URL: "https://api.dl.new/anthropic",
        ANTHROPIC_AUTH_TOKEN: "dlh_SUPERSECRET",
        DL_API_KEY: "dl_xxx",
      },
    });
    const shell = findings.filter((finding) => finding.source === "shell");
    assert.ok(shell.some((finding) => finding.where === "environment: ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN"));
    assert.ok(shell.some((finding) => finding.what === "set to dl"));
    assert.ok(shell.some((finding) => finding.where === "environment: DL_API_KEY"));
    assert.ok(shell.some((finding) => finding.what === "set"));
    assert.ok(!JSON.stringify(findings).includes("SUPERSECRET"));
    assert.ok(!JSON.stringify(findings).includes("dl_xxx"));
  });

  it("skips process-env findings when dl launched the agent", async (t) => {
    const home = await tempHome(t);
    const findings = await findLeftoverDlSetup({
      env: {
        HOME: home,
        DL_HARNESS: "claude-code",
        ANTHROPIC_BASE_URL: "https://api.dl.new/anthropic",
        ANTHROPIC_AUTH_TOKEN: "dlh_SUPERSECRET",
        DL_API_KEY: "dl_xxx",
      },
    });
    assert.deepEqual(findings.filter((finding) => finding.source === "shell"), []);
  });

  it("finds a dl export in a shell profile with its line", async (t) => {
    const home = await tempHome(t);
    await write(join(home, ".zshrc"), "export ANTHROPIC_BASE_URL=https://api.dl.new/anthropic\n");
    const findings = await findLeftoverDlSetup({ env: { HOME: home } });
    const shell = findings.filter((finding) => finding.source === "shell");
    assert.equal(shell.length, 1);
    assert.equal(shell[0]!.where, "~/.zshrc:1");
    assert.equal(shell[0]!.breaks, true);
    assert.match(shell[0]!.fix, /launchctl unsetenv/);
  });

  it("leaves a real Anthropic base URL in the environment alone", async (t) => {
    const home = await tempHome(t);
    const findings = await findLeftoverDlSetup({ env: { HOME: home, ANTHROPIC_BASE_URL: "https://api.anthropic.com" } });
    assert.deepEqual(findings.filter((finding) => finding.source === "shell"), []);
  });
});
