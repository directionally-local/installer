import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

/**
 * The Durable Object classes import `cloudflare:workers`; under node:test it resolves to a
 * stub base class, as in routes.test.ts. Registered before the dynamic imports below.
 */
const STUB = `data:text/javascript,${encodeURIComponent(`
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
`)}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: STUB, format: "module", shortCircuit: true };
    return next(specifier, context);
  },
});

const { AuditObject } = await import("../src/audit-object.js");
const { IndexObject } = await import("../src/index-object.js");
type IndexBackupState = import("../src/index-object.js").IndexBackupState;
const { NameObject } = await import("../src/name-object.js");
const { BACKUP_CRON, runNameBackup } = await import("../src/backup.js");
type NameBackupDocument = import("../src/backup.js").NameBackupDocument;
type NameBackupEnv = import("../src/backup.js").NameBackupEnv;
const { openBackup } = await import("../../shared/src/backup-codec.js");

/** ENG-574: the name service's exportData, the nightly export and its size gate. */

const KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64");
const AT = Date.parse("2026-12-11T00:30:00Z");
const SGT_DATE = "2026-12-11";

// ─── a node:sqlite stand-in for the Workers storage, enough for the three classes ──────────

class FakeSql {
  constructor(private readonly db: DatabaseSync) {}
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
    const rows = this.db.prepare(query).all(...(bindings.map((value) => (value === undefined ? null : value)) as never[])) as T[];
    return { toArray: () => rows, one: () => rows[0]!, rowsRead: rows.length };
  }
}

function fakeState(name: string) {
  const db = new DatabaseSync(":memory:");
  const sql = new FakeSql(db);
  return {
    id: { name, toString: () => name },
    storage: {
      sql,
      transactionSync<T>(callback: () => T): T {
        db.exec("BEGIN");
        try {
          const result = callback();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      async setAlarm() {},
      async deleteAlarm() {},
      async getAlarm() {
        return null;
      },
    },
    async blockConcurrencyWhile<T>(callback: () => Promise<T>) {
      return callback();
    },
  };
}

describe("exportData / importData on the name service's objects", () => {
  it("NameObject exports lease and events, and a restore replaces them", async () => {
    const object = new NameObject(fakeState("alice") as never, {} as never);
    await object.claim({ name: "alice", ownerKey: "owner-key", dnsTarget: "203.0.113.9", now: 1_000 });
    const dump = (await object.exportData()).tables as Record<string, Array<Record<string, unknown>>>;
    assert.equal(dump.lease!.length, 1);
    assert.equal(dump.lease![0]!.name, "alice");
    assert.ok(dump.events!.length >= 1);

    await object.release(2_000);
    const released = (await object.exportData()).tables as Record<string, Array<Record<string, unknown>>>;
    assert.equal(released.lease![0]!.status, "released");

    await object.importData({ tables: dump });
    const restored = (await object.exportData()).tables as Record<string, Array<Record<string, unknown>>>;
    assert.equal(restored.lease![0]!.status, "active");
    assert.equal(restored.lease![0]!.dns_target, "203.0.113.9");
  });

  it("IndexObject exports entries and IndexObject's backup state round-trips", async () => {
    const object = new IndexObject(fakeState("index-0") as never, {} as never);
    await object.upsert({ name: "alice", status: "active", ownerKey: "k", updatedAt: 1 });
    const entries = (await object.exportData()).tables.entries as unknown[];
    assert.equal(entries.length, 1);
    assert.equal(await object.backupState(), undefined);
    const state: IndexBackupState = { sgtDate: "2026-12-11", names: 1, bytes: 10, compressedBytes: 10, at: 1 };
    await object.recordBackupState(state);
    assert.deepEqual(await object.backupState(), state);
  });

  it("AuditObject exports and restores its rows", async () => {
    const object = new AuditObject(fakeState("audit-2026-12-11") as never, {} as never);
    await object.append({ at: 1, actor: "owner", action: "claim", subject: "alice", detail: "active" });
    const dump = await object.exportData();
    assert.equal((dump.tables.audit as unknown[]).length, 1);
    await object.importData({ tables: { audit: [] } });
    assert.equal(((await object.exportData()).tables.audit as unknown[]).length, 0);
    await object.importData({ tables: dump.tables });
    assert.equal(((await object.exportData()).tables.audit as unknown[]).length, 1);
  });
});

// ─── runNameBackup against fakes ───────────────────────────────────────────────────────────

interface Capture {
  puts: Array<{ url: string; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> }>;
  alerts: string[];
}

function fetcher(capture: Capture) {
  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    if (url.startsWith("https://dl-user-data-backup.s3.us-east-1.amazonaws.com/")) {
      capture.puts.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body as Uint8Array<ArrayBuffer> });
      return new Response("", { status: 200 });
    }
    if (url.startsWith("https://hooks.slack.com/")) {
      capture.alerts.push((JSON.parse(String(init.body)) as { text: string }).text);
      return new Response("ok");
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

interface FakeEnvOptions {
  names: string[];
  /** Adds 60 KB of incompressible hex to a name's lease, so the 20 KB gate passes. */
  pad?: boolean;
  state?: IndexBackupState;
}

function fakeEnv(options: FakeEnvOptions): { env: NameBackupEnv; state: { value?: IndexBackupState } } {
  const state = { value: options.state };
  const entriesFor = (shard: number): string[] => (shard === 0 ? options.names : []);
  const indexObject = (shard: number) => {
    const entries = entriesFor(shard);
    return {
      async exportData() {
        return { tables: { entries: entries.map((name) => ({ name, status: "active", owner_key: "k", updated_at: 1 })) } };
      },
      async list(cursor: string | undefined, limit: number) {
        const start = cursor ? entries.indexOf(cursor) + 1 : 0;
        const page = entries.slice(start, start + limit);
        const last = page[page.length - 1];
        return { entries: page.map((name) => ({ name, status: "active", ownerKey: "k", updatedAt: 1 })), ...(start + page.length < entries.length && last ? { cursor: last } : {}) };
      },
      async backupState() {
        return state.value;
      },
      async recordBackupState(next: IndexBackupState) {
        state.value = next;
      },
    };
  };
  const big = options.pad
    ? [...crypto.getRandomValues(new Uint8Array(30_000))].map((byte) => byte.toString(16).padStart(2, "0")).join("")
    : null;
  return {
    state,
    env: {
      BACKUP_ENC_KEY: KEY,
      BACKUP_S3_ACCESS_KEY_ID: "AKIDBACKUPTEST",
      BACKUP_S3_SECRET_ACCESS_KEY: "backup-secret-test",
      SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/test",
      INDEX_OBJECT: {
        getByName: (name: string) => (name === "backup-state" ? indexObject(-1) : indexObject(Number(name.split("-")[1] ?? -1))),
      },
      NAME_OBJECT: {
        getByName: (name: string) => ({
          async exportData() {
            return { tables: { lease: [{ name, owner_key: "k", status: "active", dns_target: big, created_at: 1, updated_at: 1, lease_expires_at: 2, grace_expires_at: null, quarantine_until: null }], events: [] } };
          },
        }),
      },
      AUDIT: {
        getByName: (key: string) => ({
          async exportData() {
            return { tables: { audit: key === "audit-2026-12-11" ? [{ at: 1, actor: "owner", action: "claim", subject: "alice", detail: "active" }] : [] } };
          },
        }),
      },
    } as unknown as NameBackupEnv,
  };
}

describe("runNameBackup", () => {
  it("exports every shard, every name and 90 days of audit to name/<date>.json.gz", async () => {
    const { env, state } = fakeEnv({ names: ["alice", "bob"], pad: true });
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runNameBackup(env, { now: () => AT, fetch: fetcher(capture) });

    assert.equal(result.ok, true);
    assert.equal(capture.alerts.length, 0);
    assert.equal(capture.puts.length, 1);
    const put = capture.puts[0]!;
    assert.equal(put.url, `https://dl-user-data-backup.s3.us-east-1.amazonaws.com/name/${SGT_DATE}.json.gz`);
    assert.match(put.headers.authorization!, /^AWS4-HMAC-SHA256 /);

    const document = JSON.parse(await openBackup(put.body, KEY)) as NameBackupDocument;
    assert.equal(document.service, "name");
    assert.equal(document.sgtDate, SGT_DATE);
    assert.equal(document.counts.names, 2);
    assert.deepEqual(Object.keys(document.names).sort(), ["alice", "bob"]);
    assert.equal((document.index["index-0"]?.entries as unknown[]).length, 2);
    assert.equal(Object.keys(document.index).length, 16);
    assert.equal(Object.keys(document.audit).length, 90);
    assert.equal(document.audit[SGT_DATE]!.length, 1);
    assert.equal(state.value?.names, 2);
  });

  it("does not upload 0 names and alerts one line", async () => {
    const { env } = fakeEnv({ names: [] });
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runNameBackup(env, { now: () => AT, fetch: fetcher(capture) });
    assert.equal(result.ok, false);
    assert.equal(capture.puts.length, 0);
    assert.equal(capture.alerts[0], `dl backup name ${SGT_DATE}: NOT UPLOADED, 0 names exported; names 0`);
  });

  it("skips a second run on the same day", async () => {
    const first = fakeEnv({ names: ["alice"], pad: true });
    const captureOne: Capture = { puts: [], alerts: [] };
    assert.equal((await runNameBackup(first.env, { now: () => AT, fetch: fetcher(captureOne) })).ok, true);

    const captureTwo: Capture = { puts: [], alerts: [] };
    const result = await runNameBackup(first.env, { now: () => AT, fetch: fetcher(captureTwo) });
    assert.equal(result.skipped, true);
    assert.equal(captureTwo.puts.length, 0);
  });

  it("refuses under 90% of the last good count", async () => {
    const { env } = fakeEnv({ names: ["alice"], pad: true, state: { sgtDate: "2026-12-10", names: 100, bytes: 1, compressedBytes: 1, at: 1 } });
    const capture: Capture = { puts: [], alerts: [] };
    const result = await runNameBackup(env, { now: () => AT, fetch: fetcher(capture) });
    assert.equal(result.ok, false);
    assert.equal(capture.puts.length, 0);
    assert.match(capture.alerts[0]!, /under 90% of the last good 100/);
  });

  it("uses 00:30 UTC as its cron", () => {
    assert.equal(BACKUP_CRON, "30 0 * * *");
  });
});
