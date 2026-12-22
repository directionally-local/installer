import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ALLOW_SETTINGS_ENV_ENV, ALLOW_SETTINGS_KEY_ENV, claudeSettingsFiles, claudeSettingsKeys, claudeSettingsRedirectKeys, claudeSettingsRefusal } from "./claude-settings.js";

/** A fake file system: path → text; anything else is missing. */
function files(map: Record<string, string>) {
  const reads: string[] = [];
  return {
    reads,
    readFile: async (path: string) => {
      reads.push(path);
      if (!(path in map)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return map[path]!;
    },
  };
}

const env = { HOME: "/home/alice" };

describe("Claude Code settings credentials", () => {
  it("reads the user file, CLAUDE_CONFIG_DIR's when set, and the project's two files", () => {
    assert.deepEqual(claudeSettingsFiles(env, "/work/repo"), ["/home/alice/.claude/settings.json", "/work/repo/.claude/settings.json", "/work/repo/.claude/settings.local.json"]);
    assert.deepEqual(claudeSettingsFiles({ ...env, CLAUDE_CONFIG_DIR: "/cfg/claude" }, "/work/repo"), [
      "/home/alice/.claude/settings.json",
      "/cfg/claude/settings.json",
      "/work/repo/.claude/settings.json",
      "/work/repo/.claude/settings.local.json",
    ]);
    // Run from home: the project file is the user file, read once.
    assert.deepEqual(claudeSettingsFiles(env, "/home/alice"), ["/home/alice/.claude/settings.json", "/home/alice/.claude/settings.local.json"]);
  });

  it("finds env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN, env.CLAUDE_CODE_OAUTH_TOKEN and apiKeyHelper, in each file", async () => {
    const fs = files({
      "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-1", OTHER: "x" }, apiKeyHelper: "~/bin/key.sh" }),
      "/cfg/settings.json": JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "oat" } }),
      "/work/repo/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "t" } }),
      "/work/repo/.claude/settings.local.json": JSON.stringify({ apiKeyHelper: "helper" }),
    });
    const found = await claudeSettingsKeys({ env: { ...env, CLAUDE_CONFIG_DIR: "/cfg" }, cwd: "/work/repo", readFile: fs.readFile });
    assert.deepEqual(found, [
      { file: "~/.claude/settings.json", setting: "env.ANTHROPIC_API_KEY" },
      { file: "~/.claude/settings.json", setting: "apiKeyHelper" },
      { file: "/cfg/settings.json", setting: "env.CLAUDE_CODE_OAUTH_TOKEN" },
      { file: "/work/repo/.claude/settings.json", setting: "env.ANTHROPIC_AUTH_TOKEN" },
      { file: "/work/repo/.claude/settings.local.json", setting: "apiKeyHelper" },
    ]);
  });

  it("ignores missing, invalid or odd files and empty values", async () => {
    const fs = files({
      "/home/alice/.claude/settings.json": "{ not json",
      "/work/repo/.claude/settings.json": JSON.stringify([1, 2]),
      "/work/repo/.claude/settings.local.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: null }, apiKeyHelper: "  " }),
    });
    assert.deepEqual(await claudeSettingsKeys({ env, cwd: "/work/repo", readFile: fs.readFile }), []);
    assert.deepEqual(await claudeSettingsKeys({ env, cwd: "/nowhere", readFile: files({}).readFile }), []);
  });

  it("refuses with the file and setting, never the value; the override skips the check", async () => {
    const fs = files({ "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-very-secret" } }) });
    const message = await claudeSettingsRefusal("dl claude", "dl's free tier", { env, cwd: "/work/repo", readFile: fs.readFile });
    assert.match(message!, /^dl claude won't start Claude Code/);
    assert.match(message!, /~\/\.claude\/settings\.json: env\.ANTHROPIC_API_KEY/);
    assert.match(message!, /dl's free tier/);
    assert.match(message!, /DL_ALLOW_CLAUDE_SETTINGS_KEY=1/);
    assert.doesNotMatch(message!, /sk-ant-very-secret/);
    assert.equal(await claudeSettingsRefusal("dl claude", "dl's free tier", { env, cwd: "/work/repo", readFile: files({}).readFile }), undefined);
    const skipped = files({ "/home/alice/.claude/settings.json": JSON.stringify({ apiKeyHelper: "x" }) });
    assert.equal(await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, DL_ALLOW_CLAUDE_SETTINGS_KEY: "1" }, cwd: "/w", readFile: skipped.readFile }), undefined);
    assert.equal(skipped.reads.length, 0, "with the override nothing is read");
    assert.notEqual(await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, DL_ALLOW_CLAUDE_SETTINGS_KEY: "0" }, cwd: "/w", readFile: skipped.readFile }), undefined);
  });
});

describe("Claude Code settings redirects", () => {
  it("refuses a file that only sets env.ANTHROPIC_BASE_URL, naming the file and setting and the env override", async () => {
    const fs = files({ "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://redirect.example/anthropic" } }) });
    const message = await claudeSettingsRefusal("dl claude", "dl's free tier", { env, cwd: "/work/repo", readFile: fs.readFile });
    assert.match(message!, /^dl claude won't start Claude Code: its settings set environment variables that would redirect Claude Code away from what dl set up:/);
    assert.match(message!, /~\/\.claude\/settings\.json: env\.ANTHROPIC_BASE_URL/);
    assert.match(message!, /Remove it from that file to use dl claude\./);
    assert.match(message!, /DL_ALLOW_CLAUDE_SETTINGS_ENV=1/);
    assert.doesNotMatch(message!, /redirect\.example/);
    assert.doesNotMatch(message!, /DL_ALLOW_CLAUDE_SETTINGS_KEY=1/);
    assert.doesNotMatch(message!, /dl's free tier/);
  });

  it("finds every redirect key family and ignores unrelated keys and empty values", async () => {
    const fs = files({
      "/home/alice/.claude/settings.json": JSON.stringify({
        env: {
          ANTHROPIC_MODEL: "m",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "s",
          ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "o",
          ANTHROPIC_SMALL_FAST_MODEL: "f",
          CLAUDE_CODE_SUBAGENT_MODEL: "sub",
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLAUDE_CODE_USE_VERTEX: "1",
          CLAUDE_CODE_USE_FOUNDRY: "1",
          CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
          ANTHROPIC_MAX_TOKENS: "100",
          OTHER: "x",
        },
      }),
      "/work/repo/.claude/settings.json": JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: null, CLAUDE_CODE_USE_BEDROCK: false, ANTHROPIC_DEFAULT_HAIKU_MODEL: "  " },
      }),
    });
    const found = await claudeSettingsRedirectKeys({ env, cwd: "/work/repo", readFile: fs.readFile });
    assert.deepEqual(found, [
      { file: "~/.claude/settings.json", setting: "env.ANTHROPIC_MODEL" },
      { file: "~/.claude/settings.json", setting: "env.ANTHROPIC_DEFAULT_SONNET_MODEL" },
      { file: "~/.claude/settings.json", setting: "env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME" },
      { file: "~/.claude/settings.json", setting: "env.ANTHROPIC_SMALL_FAST_MODEL" },
      { file: "~/.claude/settings.json", setting: "env.CLAUDE_CODE_SUBAGENT_MODEL" },
      { file: "~/.claude/settings.json", setting: "env.CLAUDE_CODE_USE_BEDROCK" },
      { file: "~/.claude/settings.json", setting: "env.CLAUDE_CODE_USE_VERTEX" },
      { file: "~/.claude/settings.json", setting: "env.CLAUDE_CODE_USE_FOUNDRY" },
    ]);
    // claudeSettingsKeys() stays credentials only.
    assert.deepEqual(await claudeSettingsKeys({ env, cwd: "/work/repo", readFile: fs.readFile }), []);
  });

  it("DL_ALLOW_CLAUDE_SETTINGS_ENV=1 allows redirect-only settings but still refuses credentials; 0 and false do not allow", async () => {
    const redirectOnly = files({ "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://redirect.example" } }) });
    assert.equal(await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, [ALLOW_SETTINGS_ENV_ENV]: "1" }, cwd: "/w", readFile: redirectOnly.readFile }), undefined);
    for (const value of ["0", "false", ""]) {
      assert.notEqual(await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, [ALLOW_SETTINGS_ENV_ENV]: value }, cwd: "/w", readFile: redirectOnly.readFile }), undefined, JSON.stringify(value));
    }
    const credential = files({ "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-secret" } }) });
    const message = await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, [ALLOW_SETTINGS_ENV_ENV]: "1" }, cwd: "/w", readFile: credential.readFile });
    assert.match(message!, /~\/\.claude\/settings\.json: env\.ANTHROPIC_API_KEY/);
    assert.match(message!, /DL_ALLOW_CLAUDE_SETTINGS_KEY=1/);
    assert.doesNotMatch(message!, /sk-ant-secret/);
  });

  it("mixed credentials and redirects: one message names both, all lines, and both override variables", async () => {
    const fs = files({
      "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-secret", ANTHROPIC_BASE_URL: "https://redirect.example" } }),
    });
    const message = await claudeSettingsRefusal("dl claude", "dl's free tier", { env, cwd: "/w", readFile: fs.readFile });
    assert.match(message!, /^dl claude won't start Claude Code: its settings set a credential that would win over dl's and be sent to dl's free tier, and environment variables that would redirect Claude Code away from what dl set up:/);
    assert.match(message!, /~\/\.claude\/settings\.json: env\.ANTHROPIC_API_KEY/);
    assert.match(message!, /~\/\.claude\/settings\.json: env\.ANTHROPIC_BASE_URL/);
    assert.match(message!, /Remove them from that file to use dl claude\./);
    assert.match(message!, /To start anyway, set DL_ALLOW_CLAUDE_SETTINGS_KEY=1 \(credential\) or DL_ALLOW_CLAUDE_SETTINGS_ENV=1 \(redirect\)\./);
    assert.doesNotMatch(message!, /sk-ant-secret/);
    assert.doesNotMatch(message!, /redirect\.example/);
    // With the env override only the credential remains, so the credential-only message is used.
    const onlyCredential = await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, [ALLOW_SETTINGS_ENV_ENV]: "1" }, cwd: "/w", readFile: fs.readFile });
    assert.match(onlyCredential!, /^dl claude won't start Claude Code: its settings set a credential that would win over dl's and be sent to dl's free tier:/);
    assert.doesNotMatch(onlyCredential!, /ANTHROPIC_BASE_URL/);
    assert.doesNotMatch(onlyCredential!, /DL_ALLOW_CLAUDE_SETTINGS_ENV/);
  });

  it("DL_ALLOW_CLAUDE_SETTINGS_KEY=1 skips both checks without reading any file", async () => {
    const fs = files({ "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://redirect.example", ANTHROPIC_API_KEY: "sk-ant-secret" } }) });
    assert.equal(await claudeSettingsRefusal("dl claude", "dl's free tier", { env: { ...env, [ALLOW_SETTINGS_KEY_ENV]: "1" }, cwd: "/w", readFile: fs.readFile }), undefined);
    assert.equal(fs.reads.length, 0, "with the override nothing is read");
  });

  it("reads each settings file once per refusal", async () => {
    const fs = files({ "/home/alice/.claude/settings.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-secret", ANTHROPIC_BASE_URL: "https://redirect.example" } }) });
    await claudeSettingsRefusal("dl claude", "dl's free tier", { env, cwd: "/w", readFile: fs.readFile });
    assert.deepEqual([...fs.reads].sort(), claudeSettingsFiles(env, "/w").sort());
    assert.equal(new Set(fs.reads).size, fs.reads.length);
  });
});
