import { registerHooks } from "node:module";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";

/**
 * The export endpoint (ENG-574): bearer-token auth that fails closed, POST only, a per-IP rate
 * limit, and a gzipped NDJSON stream of every index shard, name and audit day.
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
const { default: worker } = await import("../src/index.js");

const ZONE = "directionallylocal.run";
const TOKEN = "export-token-test";
const PATH = "/admin/export/durable-objects";
/** The export tops the audit day index up with the last 90 calendar days from the clock. */
const FIXED_NOW = Date.parse("2026-12-12T00:30:00Z");

interface Fakes {
  spends: number;
}

function fakeEnv(vars: Record<string, string | undefined> = {}): { env: Record<string, unknown>; fakes: Fakes } {
  const fakes: Fakes = { spends: 0 };
  const env = {
    ZONE,
    DNS_PROVIDER: "manual",
    DL_EXPORT_TOKEN: TOKEN,
    ...vars,
    RATE_LIMITER: {
      getByName: () => ({
        spend: async () => ({ allowed: fakes.spends++ < 5, retryAfterSeconds: 12 }),
      }),
    },
    INDEX_OBJECT: {
      getByName: (name: string) => {
        if (name === "index-gaps") {
          return {
            listGaps: async () => ["broken"],
            exportData: async () => ({ tables: { index_gaps: [] } }),
          };
        }
        if (name === "audit-days") {
          return {
            listDays: async () => ["2026-12-12"],
            exportData: async () => ({ tables: { audit_days: [] } }),
          };
        }
        const shard = Number(name.replace(/^index-/, ""));
        return {
          list: async () => ({
            entries:
              shard === 0
                ? [
                    { name: "alice", status: "active", ownerKey: "k", updatedAt: 1 },
                    { name: "bob", status: "active", ownerKey: "k", updatedAt: 1 },
                  ]
                : [],
          }),
          exportData: async () => ({ tables: { entries: [] } }),
        };
      },
    },
    NAME_OBJECT: {
      getByName: (name: string) => ({ exportData: async () => ({ tables: { lease: [{ name }] } }) }),
    },
    AUDIT: {
      getByName: () => ({ exportData: async () => ({ tables: { audit: [{ subject: "alice" }] } }) }),
    },
  };
  return { env, fakes };
}

function exportRequest(method = "POST", authorization?: string): Request {
  return new Request(`https://names.${ZONE}${PATH}`, {
    method,
    ...(authorization === undefined ? {} : { headers: { authorization } }),
  });
}

describe("export auth", () => {
  it("refuses a request without a token", async () => {
    const { env } = fakeEnv();
    const response = await worker.fetch(exportRequest("POST"), env as never);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  });

  it("refuses a wrong token", async () => {
    const { env } = fakeEnv();
    for (const authorization of ["Bearer wrong", "Bearer", "Basic export-token-test", TOKEN]) {
      const response = await worker.fetch(exportRequest("POST", authorization), env as never);
      assert.equal(response.status, 401, String(authorization));
    }
  });

  it("fails closed when DL_EXPORT_TOKEN is unset", async () => {
    const { env } = fakeEnv({ DL_EXPORT_TOKEN: undefined });
    const response = await worker.fetch(exportRequest("POST", "Bearer "), env as never);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  });

  it("answers only POST", async () => {
    const { env } = fakeEnv();
    const response = await worker.fetch(exportRequest("GET", `Bearer ${TOKEN}`), env as never);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.deepEqual(await response.json(), { error: "method_not_allowed" });
  });
});

describe("export stream", () => {
  const realNow = Date.now;
  before(() => {
    Date.now = () => FIXED_NOW;
  });
  after(() => {
    Date.now = realNow;
  });

  it("streams every index shard, name and audit day as gzipped NDJSON, and reports index gaps", async () => {
    const { env } = fakeEnv();
    const response = await worker.fetch(exportRequest("POST", `Bearer ${TOKEN}`), env as never);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/gzip");
    assert.equal(response.headers.get("cache-control"), "no-store");

    const text = gunzipSync(new Uint8Array(await response.arrayBuffer())).toString("utf8");
    const lines = text.trimEnd().split("\n");
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(header.type, "header");
    assert.equal(header.version, 2);
    assert.equal(header.service, "name");
    assert.deepEqual(header.indexGaps, ["broken"]);

    const objects = lines.slice(1).map((line) => JSON.parse(line) as { kind: string; name: string });
    assert.equal(objects.length, lines.length - 1);
    assert.equal(objects.filter((object) => object.kind === "index").length, 16);
    const names = objects.filter((object) => object.kind === "name").map((object) => object.name);
    assert.ok(names.includes("alice"), JSON.stringify(names));
    assert.ok(names.includes("bob"), JSON.stringify(names));
    assert.ok(names.includes("broken"), "the gap is exported, not dropped");
    // The day index lists 2026-12-12; the export also covers the 90 calendar days ending today,
    // so audit days written before the index existed are not missed.
    const audit = objects.filter((object) => object.kind === "audit");
    assert.equal(audit.length, 90);
    assert.equal(audit[0]!.name, "audit-2026-09-14");
    assert.equal(audit[audit.length - 1]!.name, "audit-2026-12-12");
    assert.equal((header.counts as { audit: number }).audit, 90);
    assert.ok(!objects.some((object) => object.kind.includes("rate")), "RateLimiterObject is excluded");
  });

  it("rate limits to 5 per minute per IP", async () => {
    const { env } = fakeEnv();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await worker.fetch(exportRequest("POST", `Bearer ${TOKEN}`), env as never);
      assert.equal(response.status, 200, `attempt ${attempt}`);
      await response.arrayBuffer();
    }
    const limited = await worker.fetch(exportRequest("POST", `Bearer ${TOKEN}`), env as never);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "12");
    assert.deepEqual(await limited.json(), { error: "rate_limited" });
  });
});
