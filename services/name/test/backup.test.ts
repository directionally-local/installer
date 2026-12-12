import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";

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
const { NameObject } = await import("../src/name-object.js");
const { exportName, AUDIT_DAYS_INSTANCE, INDEX_GAPS_INSTANCE } = await import("../src/export.js");
type NameExportEnv = import("../src/export.js").NameExportEnv;

/** ENG-574: the name service's exportData/importData, its audit-day and index-gap index, and the export endpoint. */

const TOKEN = "export-token-test";
const AT = Date.parse("2026-12-11T00:45:00Z");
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

  it("IndexObject exports entries, and remembers audit days and index gaps", async () => {
    const object = new IndexObject(fakeState("index-0") as never, {} as never);
    await object.upsert({ name: "alice", status: "active", ownerKey: "k", updatedAt: 1 });
    assert.equal(((await object.exportData()).tables.entries as unknown[]).length, 1);

    assert.deepEqual(await object.auditDays(), []);
    await object.markAuditDay("2026-12-10", 1);
    await object.markAuditDay("2026-12-11", 2);
    await object.markAuditDay("2026-12-11", 3);
    assert.deepEqual(await object.auditDays(), ["2026-12-10", "2026-12-11"]);

    assert.deepEqual(await object.indexGaps(), []);
    await object.recordIndexGap("bob", 1);
    await object.recordIndexGap("carol", 1);
    await object.clearIndexGap("bob");
    assert.deepEqual(await object.indexGaps(), ["carol"]);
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

// ─── the export endpoint against fakes ─────────────────────────────────────────────────────

type Line = Record<string, unknown>;

interface FakeOptions {
  names: string[];
  auditDays?: string[];
  gaps?: string[];
}

function fakeEnv(options: FakeOptions): NameExportEnv {
  const shardEntries = (shard: number) => (shard === 0 ? options.names : []);
  return {
    DL_EXPORT_TOKEN: TOKEN,
    INDEX_OBJECT: {
      getByName: (name: string) => {
        if (name === AUDIT_DAYS_INSTANCE) return { auditDays: async () => options.auditDays ?? [] } as never;
        if (name === INDEX_GAPS_INSTANCE) return { indexGaps: async () => options.gaps ?? [] } as never;
        const entries = shardEntries(Number(name.split("-")[1] ?? -1));
        return {
          async exportData() {
            return { tables: { entries: entries.map((entry) => ({ name: entry, status: "active", owner_key: "k", updated_at: 1 })) } };
          },
          async list(cursor: string | undefined, limit: number) {
            const start = cursor ? entries.indexOf(cursor) + 1 : 0;
            const page = entries.slice(start, start + limit);
            const last = page[page.length - 1];
            return { entries: page.map((entry) => ({ name: entry, status: "active", ownerKey: "k", updatedAt: 1 })), ...(start + page.length < entries.length && last ? { cursor: last } : {}) };
          },
        } as never;
      },
    } as never,
    NAME_OBJECT: {
      getByName: (name: string) => ({
        async exportData() {
          return { tables: { lease: [{ name, owner_key: "k", status: "active", dns_target: "203.0.113.9", created_at: 1, updated_at: 1, lease_expires_at: 2, grace_expires_at: null, quarantine_until: null }], events: [] } };
        },
      }),
    } as never,
    AUDIT: {
      getByName: (key: string) => ({
        async exportData() {
          return { tables: { audit: key === "audit-2026-12-11" ? [{ at: 1, actor: "owner", action: "claim", subject: "alice", detail: "active" }] : [] } };
        },
      }),
    } as never,
  };
}

async function readLines(response: Response): Promise<{ lines: Line[]; bytes: Uint8Array }> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b], "the body is gzip");
  const text = gunzipSync(Buffer.from(bytes)).toString("utf8");
  assert.ok(text.endsWith("\n"));
  return { lines: text.slice(0, -1).split("\n").map((entry) => JSON.parse(entry) as Line), bytes };
}

function request(body = ""): Request {
  return new Request("https://names.test/admin/export/durable-objects", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body });
}

describe("exportName", () => {
  it("streams gzipped NDJSON: header, one line per object, every count to match", async () => {
    const env = fakeEnv({ names: ["alice", "bob"], auditDays: ["2026-12-09"] });
    const response = await exportName(request(), env, AT);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/gzip");
    assert.equal(response.headers.get("cache-control"), "no-store");

    const { lines } = await readLines(response);
    const header = lines[0]!;
    assert.equal(header.type, "header");
    assert.equal(header.service, "name");
    assert.equal(header.sgtDate, SGT_DATE);
    const counts = header.counts as Record<string, number>;
    assert.equal(counts.index, 16);
    assert.equal(counts.name, 2);
    // The day index's 2026-12-09 plus the last 90 calendar days (2026-12-11 included once).
    assert.equal(counts.audit, 90);
    assert.equal(counts.objects, 16 + 2 + 90);
    assert.deepEqual(header.excluded, [{ class: "RateLimiterObject", reason: "nonces and rate-limit buckets, not user data" }]);
    assert.equal(header.indexGaps, undefined);

    const objects = lines.slice(1);
    assert.equal(objects.length, counts.objects);
    assert.ok(objects.every((entry) => entry.type === "object"));
    const kinds = objects.map((entry) => entry.kind as string);
    assert.equal(kinds.filter((kind) => kind === "index").length, 16);
    assert.deepEqual(objects.filter((entry) => entry.kind === "name").map((entry) => entry.name), ["alice", "bob"]);
    const audit = objects.filter((entry) => entry.kind === "audit");
    assert.ok(audit.some((entry) => entry.name === "2026-12-09"), "the day index's day is exported");
    assert.ok(audit.some((entry) => entry.name === "2026-12-11"), "today is exported");
    const today = audit.find((entry) => entry.name === "2026-12-11")!;
    assert.equal(((today.tables as Record<string, unknown[]>).audit ?? []).length, 1);
  });

  it("exports names the index lost and names them in the header instead of dropping them", async () => {
    const env = fakeEnv({ names: ["alice"], gaps: ["zed"] });
    const { lines } = await readLines(await exportName(request(), env, AT));
    const header = lines[0]!;
    assert.deepEqual(header.indexGaps, ["zed"]);
    assert.equal((header.counts as Record<string, number>).name, 2);
    assert.deepEqual(lines.slice(1).filter((entry) => entry.kind === "name").map((entry) => entry.name).sort(), ["alice", "zed"]);
  });

  it("is 404 without the token secret, 401 for a wrong token or no bearer, 405 for GET", async () => {
    const env = fakeEnv({ names: [] });
    const disabled = await exportName(request(), { ...env, DL_EXPORT_TOKEN: undefined }, AT);
    assert.equal(disabled.status, 404);

    const wrong = await exportName(new Request("https://names.test/x", { method: "POST", headers: { authorization: "Bearer nope" } }), env, AT);
    assert.equal(wrong.status, 401);
    const none = await exportName(new Request("https://names.test/x", { method: "POST" }), env, AT);
    assert.equal(none.status, 401);
    const get = await exportName(new Request("https://names.test/x"), env, AT);
    assert.equal(get.status, 405);
    for (const response of [wrong, none]) assert.doesNotMatch(await response.clone().text(), /export-token-test/);
  });
});
