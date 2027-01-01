import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASH_MENTION, rollbackCommand } from "../scripts/canary.mjs";
import { parseArgs, readConfig, recordStagingBaseline, runStagingRollback } from "../scripts/staging-rollback.mjs";

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const CONFIG_PATH = "services/free/.wrangler.staging.jsonc";
const RUN_URL = "https://github.com/directionally-local/installer/actions/runs/12345";

function makeConfig(stateFile: string, overrides: Record<string, any> = {}) {
  return {
    config: CONFIG_PATH,
    wrangler: "wrangler@4.156.2",
    stateFile,
    slackWebhook: "https://hooks.slack.test/services/eng",
    noSlack: false,
    ...overrides,
  };
}

function makeExec(options: { status?: unknown; statusRaw?: string; statusRawAfterDeploy?: string; statusCode?: number; statusThrows?: boolean; deployFails?: boolean; deploySucceedsSilently?: boolean; rollbackFails?: boolean } = {}) {
  const calls: string[][] = [];
  // The fake tracks the live deployment: a successful `versions deploy <id>@100%` changes what
  // `deployments status` reports next, so the rollback read-back can verify it (ENG-1275).
  let status: any = options.status ?? { versions: [{ version_id: OLD, percentage: 100 }] };
  let deployed = false;
  const exec = async (args: string[]) => {
    calls.push(args);
    if (args.includes("deployments") && args.includes("status")) {
      if (options.statusThrows) throw new Error("wrangler exploded");
      if (deployed && options.statusRawAfterDeploy !== undefined) return { code: 0, stdout: options.statusRawAfterDeploy, stderr: "" };
      if (options.statusRaw !== undefined) return { code: options.statusCode ?? 0, stdout: options.statusRaw, stderr: "" };
      return { code: options.statusCode ?? 0, stdout: JSON.stringify(status), stderr: options.statusCode ? "forbidden" : "" };
    }
    if (args.includes("versions") && args.includes("deploy")) {
      deployed = true;
      if (options.deployFails) return { code: 1, stdout: "", stderr: "deploy exploded" };
      if (options.rollbackFails) return { code: 1, stdout: "", stderr: 'Invalid deployment: The version cannot be deployed because it has a resource the migration created' };
      const assigned = args.map((arg) => /^([0-9a-f-]{36})@(\d+)%$/.exec(arg)).find(Boolean);
      if (assigned && !options.deploySucceedsSilently) status = { versions: [{ version_id: assigned[1], percentage: Number(assigned[2]) }] };
      return { code: 0, stdout: "deployed", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

function makeFetch(options: { slackStatus?: number; slackThrows?: boolean } = {}) {
  const posts: Array<{ url: string; body: any }> = [];
  const fetchImpl = async (url: string | URL, init: any = {}) => {
    posts.push({ url: String(url), body: JSON.parse(init.body) });
    if (options.slackThrows) throw new Error("slack down");
    return new Response("ok", { status: options.slackStatus ?? 200 });
  };
  return { fetchImpl, posts };
}

function tempStateFile() {
  const dir = mkdtempSync(join(tmpdir(), "staging-rollback-"));
  return join(dir, "staging-rollback.json");
}

function writeState(stateFile: string, state: unknown) {
  writeFileSync(stateFile, JSON.stringify(state));
}

describe("staging rollback: record baseline", () => {
  it("picks the live version with the highest percentage and writes the state file", async () => {
    const stateFile = tempStateFile();
    const { exec, calls } = makeExec({
      status: {
        versions: [
          { version_id: OLD, percentage: 90 },
          { version_id: NEW, percentage: 10 },
          { version_id: "33333333-3333-4333-8333-333333333333", percentage: 0 },
        ],
      },
    });
    const logs: string[] = [];
    const result = await recordStagingBaseline(makeConfig(stateFile), { exec, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, true);
    assert.equal(result.previousVersionId, OLD);
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(state.stagingPreviousVersionId, OLD);
    assert.equal(Number.isNaN(Date.parse(state.recordedAt)), false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["--yes", "wrangler@4.156.2", "deployments", "status", "--json", "-c", CONFIG_PATH]);
  });

  it("fails closed when the status cannot be read (throw, non-zero exit, non-JSON)", async () => {
    for (const options of [
      { statusThrows: true },
      { statusCode: 1 },
      { statusRaw: "not json" },
    ]) {
      const stateFile = tempStateFile();
      const { exec } = makeExec(options);
      const logs: string[] = [];
      const result = await recordStagingBaseline(makeConfig(stateFile), { exec, log: (line: string) => logs.push(line) });
      assert.equal(result.ok, false, JSON.stringify(options));
      assert.equal(existsSync(stateFile), false, "no state file is written when the status is unreadable");
      assert.match(logs.join("\n"), /FAILED to read the deployment status/);
    }
  });

  it("records null and succeeds on a first-ever deploy with no live version", async () => {
    const stateFile = tempStateFile();
    const { exec } = makeExec({ status: { versions: [] } });
    const logs: string[] = [];
    const result = await recordStagingBaseline(makeConfig(stateFile), { exec, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, true);
    assert.equal(result.previousVersionId, null);
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(state.stagingPreviousVersionId, null);
    assert.match(logs.join("\n"), /no live version/);
  });
});

describe("staging rollback: rollback", () => {
  it("rolls back to previous@100% and posts one Slack message with the mention, staging and run URL", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2026-12-22T00:00:00.000Z" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), {
      exec,
      fetchImpl,
      log: (line: string) => logs.push(line),
      env: {
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "directionally-local/installer",
        GITHUB_RUN_ID: "12345",
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, true);
    const deployCall = calls.find((args) => args.includes("versions") && args.includes("deploy"));
    assert.ok(deployCall, "deploy command was run");
    assert.ok(deployCall!.includes(`${OLD}@100%`));
    assert.ok(deployCall!.includes("-y"));
    assert.ok(deployCall!.includes("--message"));
    assert.ok(deployCall!.includes("staging rollback"));
    assert.ok(deployCall!.includes("-c"));
    assert.ok(deployCall!.includes(CONFIG_PATH));
    assert.equal(posts.length, 1);
    const text = posts[0]!.body.text;
    assert.ok(text.startsWith(ASH_MENTION));
    assert.match(text, /staging/i);
    assert.ok(text.includes(RUN_URL));
    assert.ok(text.includes(`${OLD}@100%`));
  });

  it("does nothing when the live version is already the recorded previous version", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2026-12-22T00:00:00.000Z" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 100 }] } });
    const { fetchImpl, posts } = makeFetch();
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl, log: () => {} });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("deploy")), false);
    assert.equal(posts.length, 0);
  });

  it("does nothing when there is no state file", async () => {
    const stateFile = tempStateFile();
    const { exec, calls } = makeExec();
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.length, 0);
    assert.equal(posts.length, 0);
    assert.match(logs.join("\n"), /no staging baseline recorded; nothing to do/);
  });

  it("fails closed and does not deploy when the live status is unreadable", async () => {
    for (const options of [{ statusThrows: true }, { statusCode: 1 }, { statusRaw: "not json" }]) {
      const stateFile = tempStateFile();
      writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2026-12-22T00:00:00.000Z" });
      const { exec, calls } = makeExec(options);
      const { fetchImpl, posts } = makeFetch();
      const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl, log: () => {} });
      assert.equal(result.ok, false, JSON.stringify(options));
      assert.equal(result.rolledBack, false);
      assert.equal(calls.some((args) => args.includes("deploy")), false);
      assert.equal(posts.length, 1);
      assert.match(posts[0]!.body.text, /ROLLBACK FAILED/);
    }
  });

  it("fails loudly and does not deploy when the recorded previous id is null", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: null, recordedAt: "2026-12-22T00:00:00.000Z" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("deploy")), false);
    assert.equal(posts.length, 1);
    assert.match(posts[0]!.body.text, /ROLLBACK FAILED/);
    assert.match(logs.join("\n"), /roll back by hand/);
  });

  it("returns ok:false and logs the manual rollback command when the deploy command fails", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2026-12-22T00:00:00.000Z" });
    const { exec } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] }, deployFails: true });
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const config = makeConfig(stateFile);
    const result = await runStagingRollback(config, { exec, fetchImpl, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(posts.length, 1);
    assert.match(posts[0]!.body.text, /ROLLBACK FAILED/);
    assert.ok(logs.join("\n").includes(rollbackCommand(config, OLD)));
  });

  it("suppresses the Slack post with --no-slack", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2026-12-22T00:00:00.000Z" });
    const { exec } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const { fetchImpl, posts } = makeFetch();
    const result = await runStagingRollback(makeConfig(stateFile, { noSlack: true }), { exec, fetchImpl, log: () => {} });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, true);
    assert.equal(posts.length, 0);
  });

  it("logs a Slack failure without failing the rollback", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2026-12-22T00:00:00.000Z" });
    const { exec } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const { fetchImpl, posts } = makeFetch({ slackStatus: 500 });
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, true);
    assert.equal(posts.length, 1);
    assert.match(logs.join("\n"), /Slack post failed/);
  });
});

describe("staging rollback: args and config", () => {
  it("parses --record, --rollback, --no-slack, --config and --state-file", () => {
    assert.deepEqual(parseArgs(["--config=a.jsonc", "--state-file=/tmp/s.json", "--record"]), {
      config: "a.jsonc",
      stateFile: "/tmp/s.json",
      record: true,
      rollback: false,
      noSlack: false,
      help: false,
    });
    assert.equal(parseArgs(["--rollback", "--no-slack"]).noSlack, true);
    assert.equal(parseArgs(["--help"]).help, true);
    assert.throws(() => parseArgs(["--record", "--rollback"]), /choose one/);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  });

  it("reads wrangler, webhook and noSlack from env and args", () => {
    const config = readConfig(
      { WRANGLER: "wrangler@9.9.9", PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.test/x" },
      parseArgs(["--config=a.jsonc", "--state-file=/tmp/s.json", "--no-slack"]),
    );
    assert.equal(config.wrangler, "wrangler@9.9.9");
    assert.equal(config.slackWebhook, "https://hooks.slack.test/x");
    assert.equal(config.noSlack, true);
    assert.equal(config.config, "a.jsonc");
    assert.equal(config.stateFile, "/tmp/s.json");
  });
});

describe("staging rollback: ENG-1275 pending migrations and verified rollbacks", () => {
  const LIVE_SHA = "27b5f357e7ab890bc0fbaa88250d075261667b8b";
  const prodConfig = JSON.parse(readFileSync("services/free/wrangler.cloudflare.jsonc", "utf8"));
  const stagingWranglerConfig = { ...prodConfig, name: "directionallylocal-free-staging" };
  const liveConfig = { ...prodConfig, migrations: prodConfig.migrations.filter((entry: any) => entry.tag !== "v6") };

  function versionFetch() {
    return async (url: string | URL) => {
      if (String(url).includes("/versions/")) {
        return new Response(JSON.stringify({ success: true, errors: [], result: { annotations: { "workers/message": `canary ${LIVE_SHA} run=1 attempt=1 2027-01-01T00:00:00.000Z`, "workers/triggered_by": "upload" } } }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
  }

  it("records forwardFixOnly when the staging deploy adds a migration the live code does not have", async () => {
    const stateFile = tempStateFile();
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: OLD, percentage: 100 }] } });
    const logs: string[] = [];
    const config = makeConfig(stateFile, { accountId: "acct-id", apiToken: "cf-token", wranglerConfig: stagingWranglerConfig });
    const result = await recordStagingBaseline(config, { exec, log: (line: string) => logs.push(line), fetchImpl: versionFetch(), gitShow: () => JSON.stringify(liveConfig) });
    assert.equal(result.ok, true);
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(state.stagingPreviousVersionId, OLD);
    assert.equal(state.forwardFixOnly, true);
    assert.deepEqual(state.migrationCheck.tags, ["v6"]);
    assert.match(logs.join("\n"), /FORWARD-FIX ONLY: this deploy adds migration\(s\) v6/);
    assert.equal(calls.length, 1, "only the deployments status read");
  });

  it("does not attempt a rollback when forwardFixOnly was recorded, and reports the real live version", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2027-01-01T00:00:00.000Z", forwardFixOnly: true, migrationCheck: { known: true, blocked: true, tags: ["v6"] } });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] } });
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl: fetchImpl as unknown as typeof fetch, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), false, "no rollback deploy");
    assert.equal(posts.length, 1);
    const text = posts[0]!.body.text;
    assert.match(text, /FORWARD-FIX ONLY/);
    assert.ok(text.includes(`Live is \`${NEW}@100%\``));
    const joined = logs.join("\n");
    assert.match(joined, /FORWARD-FIX ONLY/);
    assert.match(joined, /NOT attempting a rollback/);
    assert.match(joined, new RegExp(`Live is ${NEW}@100%`));
  });

  it("does not post a rollback when the rollback command succeeds but the live version did not change", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2027-01-01T00:00:00.000Z" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] }, deploySucceedsSilently: true });
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl: fetchImpl as unknown as typeof fetch, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), true, "rollback was attempted");
    assert.equal(posts.length, 1);
    const text = posts[0]!.body.text;
    assert.match(text, /ROLLBACK FAILED/);
    assert.ok(text.includes(`Live is \`${NEW}@100%\``));
    assert.match(logs.join("\n"), /ROLLBACK NOT CONFIRMED: live reads back as .*@100%/);
  });

  it("posts ROLLBACK FAILED with live unknown when the read-back after the rollback attempt fails", async () => {
    const stateFile = tempStateFile();
    writeState(stateFile, { stagingPreviousVersionId: OLD, recordedAt: "2027-01-01T00:00:00.000Z" });
    const { exec, calls } = makeExec({ status: { versions: [{ version_id: NEW, percentage: 100 }] }, statusRawAfterDeploy: "not json" });
    const { fetchImpl, posts } = makeFetch();
    const logs: string[] = [];
    const result = await runStagingRollback(makeConfig(stateFile), { exec, fetchImpl: fetchImpl as unknown as typeof fetch, log: (line: string) => logs.push(line) });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, false);
    assert.equal(calls.some((args) => args.includes("versions") && args.includes("deploy")), true, "rollback was attempted");
    assert.equal(posts.length, 1);
    const text = posts[0]!.body.text;
    assert.match(text, /ROLLBACK FAILED/);
    assert.match(text, /Live is `unknown`/);
    assert.match(text, /could not be read back/);
    assert.match(logs.join("\n"), /could not read the live deployment back/);
  });
});
