import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { runFreeBackup, BACKUP_CRON, type FreeBackupDocument, type FreeBackupEnv } from "../src/backup.js";
import { openBackup } from "../../shared/src/backup-codec.js";

/** ENG-574: the nightly export, its size gate, and the backup_state row. */

const KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64");
const AT = Date.parse("2026-12-11T00:20:00Z"); // 00:20 UTC = 08:20 SGT, the cron's moment
const SGT_DATE = "2026-12-11";
const VARS = {
  OPEN_ADMISSION: "true",
  REQUIRE_GITHUB_ACTIVITY: "false",
  FULL_MIN_ACCOUNT_AGE_DAYS: "0",
  FULL_MIN_PUBLIC_REPOS: "0",
  FULL_MIN_CONTRIBUTIONS: "0",
  STARTER_WEEKLY_TOKENS: "0",
  NETWORK_SIGNUPS_PER_DAY: "1000",
  DOMAIN_SIGNUPS_PER_DAY: "1000",
  BACKUP_ENC_KEY: KEY,
  BACKUP_S3_ACCESS_KEY_ID: "AKIDBACKUPTEST",
  BACKUP_S3_SECRET_ACCESS_KEY: "backup-secret-test",
  SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/test",
};

interface Capture {
  puts: Array<{ url: string; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> }>;
  alerts: string[];
}

function fetcher(capture: Capture) {
  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    if (url.startsWith("https://dl-user-data-backup.s3.us-east-1.amazonaws.com/")) {
      const body = init.body as Uint8Array<ArrayBuffer>;
      capture.puts.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body });
      return new Response("", { status: 200 });
    }
    if (url.startsWith("https://hooks.slack.com/")) {
      capture.alerts.push((JSON.parse(String(init.body)) as { text: string }).text);
      return new Response("ok");
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

async function service(vars: Record<string, string> = VARS): Promise<Service> {
  return createService(vars);
}

async function signInOne(target: Service, id = 501): Promise<void> {
  await target.signIn({ id, login: `person${id}`, createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
}

/** The 20 KB gate needs real bytes: append an incompressible settings row before the export. */
async function pad(target: Service): Promise<void> {
  const directory = target.directory();
  const tables = (await directory.exportData()).tables;
  const random = [...crypto.getRandomValues(new Uint8Array(30_000))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  tables.settings = [...(tables.settings ?? []), { key: "test-pad", value: random }];
  await directory.importData({ tables });
}

describe("runFreeBackup", () => {
  it("exports every object, encrypts, PUTs the SGT-dated key and records the state", async () => {
    const target = await service();
    await signInOne(target);
    await pad(target);
    const capture: Capture = { puts: [], alerts: [] };

    const result = await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(capture) });

    assert.equal(result.ok, true);
    assert.equal(result.skipped, undefined);
    assert.equal(capture.alerts.length, 0);
    assert.equal(capture.puts.length, 1);
    const put = capture.puts[0]!;
    assert.equal(put.url, `https://dl-user-data-backup.s3.us-east-1.amazonaws.com/free/${SGT_DATE}.json.gz`);
    assert.match(put.headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDBACKUPTEST\/20261211\/us-east-1\/s3\/aws4_request, /);
    assert.equal(put.headers["x-amz-date"], "20261211T002000Z");
    assert.equal(put.headers["x-amz-content-sha256"]?.length, 64);

    const document = JSON.parse(await openBackup(put.body, KEY)) as FreeBackupDocument;
    assert.equal(document.version, 1);
    assert.equal(document.service, "free");
    assert.equal(document.sgtDate, SGT_DATE);
    assert.equal(document.counts.people, 1);
    assert.equal(document.counts.accounts, 1);
    const directoryTables = document.singletons.directory as Record<string, Array<Record<string, unknown>>>;
    assert.equal(directoryTables.people!.length, 1);
    assert.equal(directoryTables.people![0]!.github_id, 501);
    assert.ok(Object.keys(document.singletons.auth).length > 0);
    assert.ok(document.accounts["gh:501"], "the account object is keyed as the service keys it");
    assert.ok(Array.isArray(document.accounts["gh:501"]!.account));

    const state = await target.directory().backupState();
    assert.equal(state?.sgtDate, SGT_DATE);
    assert.equal(state?.people, 1);
    assert.equal(state?.bytes, put.body.length);
  });

  it("skips a second run on the same day instead of overwriting a locked object", async () => {
    const target = await service();
    await signInOne(target);
    await pad(target);
    const first: Capture = { puts: [], alerts: [] };
    assert.equal((await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(first) })).ok, true);

    const second: Capture = { puts: [], alerts: [] };
    const result = await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(second) });
    assert.equal(result.skipped, true);
    assert.equal(second.puts.length, 0);
    assert.equal(second.alerts.length, 0);
  });

  it("does not upload 0 people, and alerts one line", async () => {
    const target = await service();
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(capture) });
    assert.equal(result.ok, false);
    assert.equal(capture.puts.length, 0);
    assert.equal(capture.alerts.length, 1);
    assert.equal(capture.alerts[0], `dl backup free ${SGT_DATE}: NOT UPLOADED, 0 people exported; people 0, accounts 0`);
  });

  it("does not upload under 90% of the last good count", async () => {
    const target = await service();
    await signInOne(target);
    await target.directory().recordBackupState({ sgtDate: "2026-12-10", people: 100, accounts: 100, bytes: 1234, compressedBytes: 1234, at: AT - 86_400_000 });
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(capture) });
    assert.equal(result.ok, false);
    assert.equal(capture.puts.length, 0);
    assert.match(capture.alerts[0]!, /under 90% of the last good 100/);
  });

  it("does not upload a gzip under 20 KB", async () => {
    const target = await service();
    await signInOne(target); // a real person, but a tiny export
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(capture) });
    assert.equal(result.ok, false);
    assert.equal(capture.puts.length, 0);
    assert.match(capture.alerts[0]!, /under 20 KB/);
  });

  it("reports the missing secrets instead of throwing", async () => {
    const target = await service({ ...VARS, BACKUP_ENC_KEY: "", BACKUP_S3_ACCESS_KEY_ID: "" });
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runFreeBackup(target.env as FreeBackupEnv, { now: () => AT, fetch: fetcher(capture) });
    assert.equal(result.ok, false);
    assert.equal(capture.alerts.length, 1);
    assert.match(capture.alerts[0]!, /FAILED at config, missing BACKUP_ENC_KEY, BACKUP_S3_ACCESS_KEY_ID/);
  });

  it("uses 00:20 UTC as its cron", () => {
    assert.equal(BACKUP_CRON, "20 0 * * *");
  });
});
