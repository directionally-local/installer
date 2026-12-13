import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createService, type Service } from "./harness.js";
import { accountObjectName } from "../src/accounts.js";
import { EXPORT_PATH } from "../src/export.js";

/** ENG-574: the free service's export endpoint, its auth and its rate limit. */

const TOKEN = "export-token-test";
const EXPORT_VARS = {
  OPEN_ADMISSION: "true",
  REQUIRE_GITHUB_ACTIVITY: "false",
  FULL_MIN_ACCOUNT_AGE_DAYS: "0",
  FULL_MIN_PUBLIC_REPOS: "0",
  FULL_MIN_CONTRIBUTIONS: "0",
  DL_EXPORT_TOKEN: TOKEN,
};

type Line = Record<string, unknown>;

function export_(target: Service, options: { token?: string; method?: string; ip?: string } = {}): Promise<Response> {
  return target.request(options.method ?? "POST", EXPORT_PATH, { headers: { authorization: `Bearer ${options.token ?? TOKEN}` }, ip: options.ip });
}

/** Parses a gzipped NDJSON body into its JSON lines, reading the whole stream. */
async function lines(response: Response): Promise<Line[]> {
  const text = gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

describe("POST /admin/export/durable-objects", () => {
  it("is 401 without a token", async () => {
    const target = await createService(EXPORT_VARS);
    const response = await target.request("POST", EXPORT_PATH);
    assert.equal(response.status, 401);
    assert.equal((await response.json() as { error: string }).error, "unauthorized");
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  it("is 401 with a wrong token", async () => {
    const target = await createService(EXPORT_VARS);
    assert.equal((await export_(target, { token: "not-the-token" })).status, 401);
  });

  it("fails closed (401) when DL_EXPORT_TOKEN is unset", async () => {
    const target = await createService({ ...EXPORT_VARS, DL_EXPORT_TOKEN: "" });
    assert.equal((await export_(target, { token: "" })).status, 401);
    assert.equal((await export_(target, { token: "anything" })).status, 401);
  });

  it("is 405 for a non-POST with the right token", async () => {
    const target = await createService(EXPORT_VARS);
    const response = await export_(target, { method: "GET" });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  });

  it("streams every account in the directory, plus directory, auth and status, as gzipped NDJSON", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });

    const response = await export_(target);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/gzip");
    assert.equal(response.headers.get("cache-control"), "no-store");

    const parsed = await lines(response);
    const header = parsed[0]!;
    assert.equal(header.type, "header");
    assert.equal(header.version, 2);
    assert.equal(header.service, "free");
    const excluded = header.excluded as Array<{ class: string; reason: string }>;
    assert.equal(excluded[0]!.class, "RateLimiterObject");
    // ENG-603: raw telemetry is out of the Directory export and named in the header.
    const telemetry = excluded.filter((entry) => entry.class.startsWith("table:")).map((entry) => entry.class.slice("table:".length));
    assert.ok(telemetry.includes("requests") && telemetry.includes("events") && telemetry.includes("upstream_timings"), telemetry.join(","));
    assert.ok(telemetry.every((table) => table === "requests" || table === "events" || table === "upstream_timings" || table.startsWith("host_")), telemetry.join(","));
    assert.ok(excluded.filter((entry) => entry.class.startsWith("table:")).every((entry) => entry.reason === "raw telemetry, pruned at 35 days"));

    const objects = parsed.slice(1);
    assert.ok(objects.every((line) => line.type === "object"), "every line after the header is an object");
    const kinds = new Set(objects.map((line) => line.kind));
    assert.deepEqual([...kinds].sort(), ["account", "auth", "directory", "status"]);
    assert.ok(objects.every((line) => !String(line.kind).includes("rate")));

    // Every account the directory lists is in the export, named the way the service names it.
    const ids = await (target.directory().backupAccountIds() as Promise<number[]>);
    const expected = ids.map((id) => accountObjectName(id)).sort();
    const exported = objects.filter((line) => line.kind === "account").map((line) => line.name as string).sort();
    assert.deepEqual(exported, expected);
    assert.ok(exported.includes("gh:501") && exported.includes("gh:502"));
    assert.equal((header.counts as { accounts: number }).accounts, 2);
    assert.equal(objects.length, (header.counts as { objects: number }).objects, "every object counted is exported");

    // ENG-603: the Directory object carries no raw telemetry, and keeps the ledger and funnel tables.
    const directoryLine = objects.find((line) => line.kind === "directory")!;
    const tables = Object.keys(directoryLine.tables as Record<string, unknown>);
    for (const table of tables) {
      assert.ok(!["requests", "events", "upstream_timings"].includes(table) && !table.startsWith("host_"), `raw telemetry table exported: ${table}`);
    }
    assert.ok(tables.includes("provider_attempts"), "the ENG-514 ledger is kept");
    assert.ok(tables.includes("funnel_events"), "funnel events are kept");
    assert.ok(tables.includes("people"));
  });

  it("never exports a raw-telemetry table through the per-table call", async () => {
    const target = await createService(EXPORT_VARS);
    await assert.rejects(() => target.directory().exportTableData("requests") as Promise<unknown>, /table_not_exportable/);
    await assert.rejects(() => target.directory().exportTableData("host_daily") as Promise<unknown>, /table_not_exportable/);
    await assert.rejects(() => target.directory().exportTableData("no_such_table") as Promise<unknown>, /table_not_exportable/);
    const kept = await (target.directory().exportTableData("people") as Promise<{ table: string; rows: unknown[] }>);
    assert.equal(kept.table, "people");
  });

  it("rate limits to 5 a minute per IP", async () => {
    const target = await createService(EXPORT_VARS);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await export_(target, { ip: "203.0.113.7" });
      assert.equal(response.status, 200, `attempt ${attempt + 1}`);
      await response.arrayBuffer();
    }
    const limited = await export_(target, { ip: "203.0.113.7" });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal(limited.headers.get("cache-control"), "no-store");
  });
});
