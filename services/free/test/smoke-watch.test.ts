import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WATCH_DEFAULTS,
  defaultSlackPoster,
  formatCheckLines,
  parseWatchArgs,
  readState,
  readWatchConfig,
  runWatch,
  writeState,
} from "../scripts/smoke-watch.mjs";

/**
 * ENG-828: the prod smoke watch's argument/config parsing, failure/recovery dedupe, Slack
 * posting, forced-failure test mode, state file handling and human check formatting.
 */

const FAIL_RESULT = {
  ok: false,
  checks: [
    { name: "site-health", ok: false, detail: "GET /health 503" },
    { name: "plans", ok: true, detail: "ok" },
  ],
  skipped: [],
};

const PASS_RESULT = {
  ok: true,
  checks: [{ name: "site-health", ok: true, detail: "ok" }],
  skipped: [],
};

function watchConfig(env: Record<string, string | undefined> = {}, argv: string[] = []) {
  return readWatchConfig(env, parseWatchArgs(argv));
}

function missingStatePath() {
  return join(tmpdir(), `dl-smoke-watch-missing-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}

function recordingSlack(results: boolean[] = []) {
  const calls: Array<{ text: string; target: { channel: string; threadTs?: string } }> = [];
  let index = 0;
  const slack = async (text: string, target: { channel: string; threadTs?: string }) => {
    calls.push({ text, target });
    const result = results[index] ?? true;
    index += 1;
    return result;
  };
  return { calls, slack };
}

describe("parseWatchArgs and readWatchConfig", () => {
  it("parses defaults and every flag", () => {
    assert.deepEqual(parseWatchArgs([]), {
      stateFile: undefined,
      channel: undefined,
      threadTs: undefined,
      slackTokenFile: undefined,
      forceFailForTest: false,
      json: false,
      help: false,
    });
    const parsed = parseWatchArgs([
      "--state-file=/tmp/state.json",
      "--channel=C123",
      "--thread-ts=1700000000.000100",
      "--slack-token-file=/tmp/token",
      "--force-fail-for-test",
      "--json",
    ]);
    assert.equal(parsed.stateFile, "/tmp/state.json");
    assert.equal(parsed.channel, "C123");
    assert.equal(parsed.threadTs, "1700000000.000100");
    assert.equal(parsed.slackTokenFile, "/tmp/token");
    assert.equal(parsed.forceFailForTest, true);
    assert.equal(parsed.json, true);
    assert.equal(parseWatchArgs(["--help"]).help, true);
    assert.equal(parseWatchArgs(["-h"]).help, true);
    assert.throws(() => parseWatchArgs(["--bogus"]), /unknown argument: --bogus/);
  });

  it("refuses --force-fail-for-test without --thread-ts", () => {
    assert.throws(() => parseWatchArgs(["--force-fail-for-test"]), /--force-fail-for-test requires --thread-ts/);
    assert.throws(() => parseWatchArgs(["--force-fail-for-test", "--thread-ts="]), /--force-fail-for-test requires --thread-ts/);
  });

  it("uses defaults, env and flag precedence", () => {
    const defaults = readWatchConfig({}, parseWatchArgs([]));
    assert.equal(defaults.stateFile, WATCH_DEFAULTS.stateFile);
    assert.equal(defaults.channel, WATCH_DEFAULTS.channel);
    assert.equal(defaults.threadTs, "");
    assert.equal(defaults.slackTokenFile, "");
    assert.equal(defaults.slackToken, "");
    assert.equal(defaults.forceFailForTest, false);
    assert.equal(defaults.prefix, "");
    assert.equal(defaults.smoke.apiBase, "https://api.dl.new");
    assert.equal(defaults.smoke.siteUrl, "https://dl.new");

    const env = {
      SMOKE_WATCH_STATE_FILE: "/env/state.json",
      SMOKE_WATCH_CHANNEL: "CENV",
      SMOKE_WATCH_THREAD_TS: "111.222",
      SMOKE_WATCH_SLACK_TOKEN_FILE: "/env/token",
      SMOKE_API_BASE: "https://api.example.test",
    };
    const fromEnv = readWatchConfig(env, parseWatchArgs([]));
    assert.equal(fromEnv.stateFile, "/env/state.json");
    assert.equal(fromEnv.channel, "CENV");
    assert.equal(fromEnv.threadTs, "111.222");
    assert.equal(fromEnv.slackTokenFile, "/env/token");
    assert.equal(fromEnv.smoke.apiBase, "https://api.example.test");

    const fromFlags = readWatchConfig(
      env,
      parseWatchArgs([
        "--state-file=/flag/state.json",
        "--channel=CFLAG",
        "--thread-ts=333.444",
        "--slack-token-file=/flag/token",
      ]),
    );
    assert.equal(fromFlags.stateFile, "/flag/state.json");
    assert.equal(fromFlags.channel, "CFLAG");
    assert.equal(fromFlags.threadTs, "333.444");
    assert.equal(fromFlags.slackTokenFile, "/flag/token");
  });

  it("reads the Slack token from the token file and sets the test-mode prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "dl-smoke-watch-token-"));
    try {
      const tokenFile = join(dir, "slack-token");
      writeFileSync(tokenFile, "xoxb-dummy-token\n");
      const config = readWatchConfig(
        { SMOKE_WATCH_SLACK_TOKEN_FILE: tokenFile },
        parseWatchArgs(["--force-fail-for-test", "--thread-ts=1700000000.000100"]),
      );
      assert.equal(config.slackToken, "xoxb-dummy-token");
      assert.equal(config.forceFailForTest, true);
      assert.equal(config.prefix, "TEST (not real): ");

      const envToken = readWatchConfig(
        { SMOKE_WATCH_SLACK_TOKEN: "xoxb-env-token", SMOKE_WATCH_SLACK_TOKEN_FILE: tokenFile },
        parseWatchArgs([]),
      );
      assert.equal(envToken.slackToken, "xoxb-env-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runWatch dedupe and transitions", () => {
  it("posts once on failure and once on recovery, deduped across runs", async () => {
    const config = watchConfig();
    const { calls, slack } = recordingSlack();
    const results = [FAIL_RESULT, FAIL_RESULT, PASS_RESULT, PASS_RESULT];
    let index = 0;
    const runSmokeImpl = async () => results[index++]!;
    const start = Date.UTC(2026, 11, 20, 12, 0, 0);
    let t = start;
    const now = () => t;
    let state = readState(missingStatePath());

    // 1st failing run: one failure message mentioning Ash and every failing check.
    let watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, false);
    assert.equal(watch.messages.length, 1);
    const first = watch.messages[0]!;
    assert.equal(first.kind, "failure");
    assert.equal(first.posted, true);
    assert.match(first.text, /<@U0CM8BFKG85>/);
    assert.match(first.text, /site-health/);
    assert.match(first.text, /GET \/health 503/);
    assert.match(first.text, /1 failed, 1 passed/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target.channel, WATCH_DEFAULTS.channel);
    assert.equal(calls[0]!.target.threadTs, undefined);
    assert.equal(watch.state.ok, false);
    assert.equal(watch.state.alerted, true);
    assert.equal(watch.state.alertedAt, new Date(start).toISOString());
    assert.equal(watch.state.downSince, new Date(start).toISOString());
    assert.deepEqual(watch.state.failing, ["site-health"]);
    assert.equal(watch.state.lastRun, new Date(start).toISOString());
    assert.equal(watch.state.lastOk, null);
    state = watch.state;

    // 2nd failing run: deduped, no message, downSince unchanged.
    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.messages.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(watch.state.alerted, true);
    assert.equal(watch.state.downSince, new Date(start).toISOString());
    assert.equal(watch.state.lastRun, new Date(t).toISOString());
    state = watch.state;

    // 1st passing run: one recovery message with the down duration.
    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, true);
    assert.equal(watch.messages.length, 1);
    const recovery = watch.messages[0]!;
    assert.equal(recovery.kind, "recovery");
    assert.equal(recovery.posted, true);
    assert.match(recovery.text, /recovered/);
    assert.match(recovery.text, /all 1 checks passed/);
    assert.match(recovery.text, /was failing 30m since/);
    assert.equal(calls.length, 2);
    assert.equal(watch.state.ok, true);
    assert.equal(watch.state.alerted, false);
    assert.equal(watch.state.alertedAt, null);
    assert.equal(watch.state.downSince, null);
    assert.deepEqual(watch.state.failing, []);
    assert.equal(watch.state.lastOk, new Date(t).toISOString());
    state = watch.state;

    // Next passing run: no message.
    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.messages.length, 0);
    assert.equal(calls.length, 2);
  });

  it("retries the failure alert when the Slack post fails", async () => {
    const config = watchConfig();
    const { calls, slack } = recordingSlack([false, true]);
    const runSmokeImpl = async () => FAIL_RESULT;
    let t = Date.UTC(2026, 11, 20, 12, 0, 0);
    const now = () => t;
    let state = readState(missingStatePath());

    let watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.messages.length, 1);
    assert.equal(watch.messages[0]!.posted, false);
    assert.equal(watch.state.alerted, false);
    assert.equal(watch.state.alertedAt, null);
    assert.equal(watch.state.downSince, null);
    state = watch.state;

    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.messages.length, 1);
    assert.equal(watch.messages[0]!.posted, true);
    assert.equal(watch.state.alerted, true);
    assert.equal(watch.state.downSince, new Date(t).toISOString());
    assert.equal(calls.length, 2);
  });

  it("forced-failure test mode posts a prefixed, mention-free message in the thread and recovers prefixed", async () => {
    const config = watchConfig({}, ["--force-fail-for-test", "--thread-ts=1700000000.000100"]);
    const { calls, slack } = recordingSlack();
    const runSmokeImpl = async () => PASS_RESULT;
    let t = Date.UTC(2026, 11, 20, 12, 0, 0);
    const now = () => t;
    let state = readState(missingStatePath());

    let watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, false);
    assert.ok(watch.result.checks.some((check) => check.name === "test:forced" && check.ok === false));
    assert.equal(watch.messages.length, 1);
    const failure = watch.messages[0]!;
    assert.equal(failure.kind, "failure");
    assert.ok(failure.text.startsWith("TEST (not real): "));
    assert.ok(!failure.text.includes("@U0CM"));
    assert.ok(!failure.text.includes("<@"));
    assert.match(failure.text, /test:forced/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target.channel, WATCH_DEFAULTS.channel);
    assert.equal(calls[0]!.target.threadTs, "1700000000.000100");
    assert.equal(watch.state.test, true);
    state = watch.state;

    // Second run without the forced failure on the same state: recovery, still test-prefixed.
    const recoveryConfig = { ...config, forceFailForTest: false };
    t += 15 * 60_000;
    watch = await runWatch({ config: recoveryConfig, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, true);
    assert.equal(watch.messages.length, 1);
    const recovery = watch.messages[0]!;
    assert.equal(recovery.kind, "recovery");
    assert.ok(recovery.text.startsWith("TEST (not real): "));
    assert.ok(!recovery.text.includes("@U0CM"));
    assert.ok(!recovery.text.includes("<@"));
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.target.threadTs, "1700000000.000100");
    assert.equal(watch.state.test, false);
    assert.equal(watch.state.alerted, false);
  });

  it("keeps the TEST prefix on recovery after a forced-failure run even without the force flag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dl-smoke-watch-testmode-"));
    try {
      const stateFile = join(dir, "state.json");
      const threadTs = "1700000000.000100";
      const { calls, slack } = recordingSlack();
      const runSmokeImpl = async () => PASS_RESULT;
      let t = Date.UTC(2026, 11, 20, 12, 0, 0);
      const now = () => t;

      const forcedConfig = readWatchConfig({}, parseWatchArgs(["--force-fail-for-test", `--thread-ts=${threadTs}`, `--state-file=${stateFile}`]));
      let watch = await runWatch({ config: forcedConfig, state: readState(stateFile), runSmokeImpl, slack, now });
      assert.equal(watch.ok, false);
      assert.equal(watch.messages.length, 1);
      assert.ok(watch.messages[0]!.text.startsWith("TEST (not real): "));
      assert.equal(watch.state.test, true);
      assert.equal(watch.state.alerted, true);
      writeState(stateFile, watch.state);

      const recoveryConfig = readWatchConfig({}, parseWatchArgs([`--thread-ts=${threadTs}`, `--state-file=${stateFile}`]));
      assert.equal(recoveryConfig.forceFailForTest, false);
      assert.equal(recoveryConfig.prefix, "");
      t += 15 * 60_000;
      watch = await runWatch({ config: recoveryConfig, state: readState(stateFile), runSmokeImpl, slack, now });
      assert.equal(watch.ok, true);
      assert.equal(watch.messages.length, 1);
      const recovery = watch.messages[0]!;
      assert.equal(recovery.kind, "recovery");
      assert.ok(recovery.text.startsWith("TEST (not real): "));
      assert.ok(!recovery.text.includes("<@"));
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.target.threadTs, threadTs);
      assert.equal(watch.state.test, false);
      assert.equal(watch.state.alerted, false);
      assert.equal(watch.state.downSince, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries a failed recovery post on the next passing run and keeps downSince until it succeeds", async () => {
    const config = watchConfig();
    const { calls, slack } = recordingSlack([true, false, true]);
    const results = [FAIL_RESULT, PASS_RESULT, PASS_RESULT];
    let index = 0;
    const runSmokeImpl = async () => results[index++]!;
    let t = Date.UTC(2026, 11, 20, 12, 0, 0);
    const now = () => t;
    let state = readState(missingStatePath());

    let watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.messages.length, 1);
    assert.equal(watch.messages[0]!.posted, true);
    assert.equal(watch.state.alerted, true);
    const downSince = watch.state.downSince;
    assert.equal(downSince, new Date(t).toISOString());
    state = watch.state;

    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, true);
    assert.equal(watch.messages.length, 1);
    assert.equal(watch.messages[0]!.kind, "recovery");
    assert.equal(watch.messages[0]!.posted, false);
    assert.equal(watch.state.alerted, true);
    assert.equal(watch.state.downSince, downSince);
    state = watch.state;

    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, true);
    assert.equal(watch.messages.length, 1);
    assert.equal(watch.messages[0]!.kind, "recovery");
    assert.equal(watch.messages[0]!.posted, true);
    assert.equal(watch.state.alerted, false);
    assert.equal(watch.state.downSince, null);
    assert.equal(calls.length, 3);
  });

  it("keeps state.test false and never adds the TEST prefix on normal failure and recovery", async () => {
    const config = watchConfig();
    const { slack } = recordingSlack();
    const results = [FAIL_RESULT, PASS_RESULT];
    let index = 0;
    const runSmokeImpl = async () => results[index++]!;
    let t = Date.UTC(2026, 11, 20, 12, 0, 0);
    const now = () => t;
    let state = readState(missingStatePath());

    let watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.state.test, false);
    assert.ok(!watch.messages[0]!.text.startsWith("TEST (not real): "));
    state = watch.state;

    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.state.test, false);
    assert.equal(watch.messages[0]!.kind, "recovery");
    assert.ok(!watch.messages[0]!.text.startsWith("TEST (not real): "));
  });

  it("records a thrown smoke run as a failing smoke-watch:run check and dedupes", async () => {
    const config = watchConfig();
    const { calls, slack } = recordingSlack();
    const runSmokeImpl = async () => {
      throw new Error("boom\nsecond line");
    };
    let t = Date.UTC(2026, 11, 20, 12, 0, 0);
    const now = () => t;
    let state = readState(missingStatePath());

    let watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.ok, false);
    assert.equal(watch.result.checks.length, 1);
    assert.equal(watch.result.checks[0]!.name, "smoke-watch:run");
    assert.equal(watch.result.checks[0]!.ok, false);
    assert.equal(watch.result.checks[0]!.detail, "boom");
    assert.equal(watch.messages.length, 1);
    assert.match(watch.messages[0]!.text, /smoke-watch:run/);
    assert.match(watch.messages[0]!.text, /boom/);
    assert.equal(calls.length, 1);
    state = watch.state;

    t += 15 * 60_000;
    watch = await runWatch({ config, state, runSmokeImpl, slack, now });
    assert.equal(watch.messages.length, 0);
    assert.equal(calls.length, 1);
  });
});

describe("state file", () => {
  it("writeState creates parent dirs, round-trips, and readState falls back to defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "dl-smoke-watch-state-"));
    try {
      const file = join(dir, "nested", "deeper", "state.json");
      const defaults = { ok: null, failing: [], lastRun: null, lastOk: null, alerted: false, alertedAt: null, downSince: null, test: false };
      assert.deepEqual(readState(file), defaults);

      const state = {
        ok: false,
        failing: ["site-health"],
        lastRun: "2026-12-20T12:00:00.000Z",
        lastOk: null,
        alerted: true,
        alertedAt: "2026-12-20T12:00:00.000Z",
        downSince: "2026-12-20T12:00:00.000Z",
        test: false,
      };
      writeState(file, state);
      assert.ok(existsSync(file));
      assert.deepEqual(readState(file), state);

      const recovered = {
        ok: true,
        failing: [],
        lastRun: "2026-12-20T12:15:00.000Z",
        lastOk: "2026-12-20T12:15:00.000Z",
        alerted: false,
        alertedAt: null,
        downSince: null,
        test: false,
      };
      writeState(file, recovered);
      assert.deepEqual(readState(file), recovered);

      writeFileSync(file, "{not json");
      assert.deepEqual(readState(file), defaults);

      writeFileSync(file, JSON.stringify({ ok: "yes", failing: "nope", alerted: 1 }));
      assert.deepEqual(readState(file), defaults);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check formatting and secrets", () => {
  it("keeps plan-probe extra fields and formats human check lines", async () => {
    const probeCheck = {
      name: "models:plan-probe:deepseek:openai",
      ok: true,
      detail: "deepseek/deepseek-v4.1-flash-1214 route=openai status=200 latency=123ms",
      model: "deepseek/deepseek-v4.1-flash-1214",
      route: "openai",
      status: 200,
      latency_ms: 123,
    };
    const result = {
      ok: true,
      checks: [probeCheck],
      skipped: [
        { name: "checkout-test-mode", detail: "read-only prod mode" },
        { name: "models:fast", detail: "WARNING: SMOKE_FAST_API_KEY is not set" },
      ],
    };
    const config = watchConfig();
    const { slack } = recordingSlack();
    const watch = await runWatch({
      config,
      state: readState(missingStatePath()),
      runSmokeImpl: async () => result,
      slack,
      now: () => Date.UTC(2026, 11, 20, 12, 0, 0),
    });
    assert.equal(watch.ok, true);
    assert.equal(watch.result.checks[0]!.model, "deepseek/deepseek-v4.1-flash-1214");
    assert.equal(watch.result.checks[0]!.route, "openai");
    assert.equal(watch.result.checks[0]!.status, 200);
    assert.equal(watch.result.checks[0]!.latency_ms, 123);
    assert.deepEqual(formatCheckLines(watch.result), [
      "PASS models:plan-probe:deepseek:openai: deepseek/deepseek-v4.1-flash-1214 route=openai status=200 latency=123ms",
      "SKIP checkout-test-mode: read-only prod mode",
      "WARN models:fast: WARNING: SMOKE_FAST_API_KEY is not set",
    ]);
  });

  it("never prints credentials or tokens in messages or check lines", async () => {
    const apiKey = "sk_test_dummy_api_key_value";
    const slackToken = "xoxb-dummy-slack-token-value";
    const config = readWatchConfig(
      { SMOKE_API_KEY: apiKey, SMOKE_WATCH_SLACK_TOKEN: slackToken },
      parseWatchArgs([]),
    );
    assert.equal(config.smoke.apiKey, apiKey);
    assert.equal(config.slackToken, slackToken);
    const { calls, slack } = recordingSlack();
    const failing = {
      ok: false,
      checks: [{ name: "models:deepseek", ok: false, detail: "POST /v1/chat/completions 401 unauthorized" }],
      skipped: [],
    };
    const watch = await runWatch({
      config,
      state: readState(missingStatePath()),
      runSmokeImpl: async () => failing,
      slack,
      now: () => Date.UTC(2026, 11, 20, 12, 0, 0),
    });
    const printed = [...formatCheckLines(watch.result), ...watch.messages.map((message) => message.text), ...calls.map((call) => call.text)].join("\n");
    assert.ok(!printed.includes(apiKey));
    assert.ok(!printed.includes(slackToken));
    assert.ok(!printed.includes("sk_test_dummy"));
    assert.ok(!printed.includes("xoxb-dummy"));
  });

  it("defaultSlackPoster posts JSON to chat.postMessage and never leaks the token on error", async () => {
    const requests: Array<{ url: string; init: any }> = [];
    const fetchImpl = async (url: any, init: any) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const poster = defaultSlackPoster({ token: "xoxb-dummy-token", fetchImpl });
    assert.equal(await poster("hello", { channel: "C0CN7NFBH96", threadTs: "1700000000.000100" }), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "https://slack.com/api/chat.postMessage");
    assert.equal(requests[0]!.init.method, "POST");
    assert.equal(requests[0]!.init.headers.authorization, "Bearer xoxb-dummy-token");
    assert.deepEqual(JSON.parse(requests[0]!.init.body), {
      channel: "C0CN7NFBH96",
      text: "hello",
      unfurl_links: false,
      thread_ts: "1700000000.000100",
    });

    const topLevel = defaultSlackPoster({ token: "xoxb-dummy-token", fetchImpl });
    assert.equal(await topLevel("top", { channel: "C0CN7NFBH96" }), true);
    const topBody = JSON.parse(requests[1]!.init.body);
    assert.equal("thread_ts" in topBody, false);

    const notOk = defaultSlackPoster({
      token: "xoxb-dummy-token",
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), { status: 200 }),
    });
    assert.equal(await notOk("x", { channel: "C" }), false);

    const logs: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const failing = defaultSlackPoster({
        token: "xoxb-dummy-token",
        fetchImpl: async () => {
          throw new Error("network down");
        },
      });
      assert.equal(await failing("x", { channel: "C" }), false);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    assert.ok(!logs.join("\n").includes("xoxb-dummy-token"));
  });
});
