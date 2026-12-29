import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { createService, type Service } from "./harness.js";
import { accountObjectName } from "../src/accounts.js";
import { EXPORT_PAGE_BUDGET_MS, EXPORT_PAGE_MAX_ROWS, EXPORT_PATH, EXPORT_RATE_LIMIT, EXPORT_SLOW_PAGE_MS, streamExportObject } from "../src/export.js";
import { isExcludedFromExport } from "../../shared/src/do-export.js";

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

function export_(target: Service, options: { token?: string; method?: string; ip?: string; body?: unknown } = {}): Promise<Response> {
  return target.request(options.method ?? "POST", EXPORT_PATH, { headers: { authorization: `Bearer ${options.token ?? TOKEN}` }, ip: options.ip, body: options.body });
}

/** Parses a gzipped NDJSON body into its JSON lines, reading the whole stream. */
async function lines(response: Response): Promise<Line[]> {
  const text = gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

/** The object's own SQLite database, read directly as an oracle for the export tests. */
function rawDb(target: Service, namespace: "DIRECTORY" | "ACCOUNT" | "AUTH" | "STATUS", name: string): DatabaseSync {
  const ns = target.namespaces[namespace] as unknown as { instances: Map<string, { state: { db: DatabaseSync } }> };
  return ns.instances.get(name)!.state.db;
}

/** Every table's rows straight from SQLite, in SQLite's own table order. */
function rawTables(db: DatabaseSync, options: { userDataOnly?: boolean } = {}): Record<string, unknown[]> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) != '_cf_' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  const dump: Record<string, unknown[]> = {};
  for (const name of names) {
    if (options.userDataOnly && isExcludedFromExport(name)) continue;
    dump[name] = (db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all() as Record<string, unknown>[]).map((row) => ({ ...row }));
  }
  return dump;
}

/** Counts each row JSON string so a duplicate or missing row is caught regardless of order. */
function multiset(rows: unknown[]): string[] {
  return rows.map((row) => JSON.stringify(row)).sort();
}

function assertSameTables(actual: Record<string, unknown[]>, expected: Record<string, unknown[]>): void {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), "table set matches");
  for (const table of Object.keys(expected)) {
    assert.deepEqual(multiset(actual[table] ?? []), multiset(expected[table]!), `${table}: every row exactly once`);
  }
}

/** Walks exportChunk with the given limits until next is null, concatenating rows per table. */
async function collectChunks(
  source: { exportChunk(cursor: unknown, limits?: unknown): Promise<{ tables: string[]; entries: Array<{ table: string; rows: unknown[] }>; next: unknown }> },
  limits: { maxRows?: number; maxBytes?: number },
): Promise<{ tables: Record<string, unknown[]>; order: string[]; calls: number; maxRowsInChunk: number; tableOrder: string[] }> {
  const tables: Record<string, unknown[]> = {};
  const order: string[] = [];
  let cursor: unknown = null;
  let calls = 0;
  let maxRowsInChunk = 0;
  let tableOrder: string[] = [];
  for (;;) {
    const chunk = await source.exportChunk(cursor, limits);
    calls++;
    assert.ok(calls < 100_000, "chunk walk terminates");
    tableOrder = chunk.tables;
    let rowsInChunk = 0;
    for (const entry of chunk.entries) {
      if (!tables[entry.table]) {
        tables[entry.table] = [];
        order.push(entry.table);
      }
      tables[entry.table]!.push(...entry.rows);
      rowsInChunk += entry.rows.length;
    }
    maxRowsInChunk = Math.max(maxRowsInChunk, rowsInChunk);
    if (chunk.next === null) break;
    cursor = chunk.next;
  }
  return { tables, order, calls, maxRowsInChunk, tableOrder };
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

  it("limits wrong-token requests before refusing them and logs the refusal (ENG-1066)", async () => {
    const target = await createService(EXPORT_VARS);
    const warned: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args);
    try {
      for (let attempt = 0; attempt < EXPORT_RATE_LIMIT.capacity; attempt++) {
        const response = await export_(target, { token: "not-the-token", ip: "203.0.113.9" });
        assert.equal(response.status, 401, `attempt ${attempt + 1}`);
      }
      const limited = await export_(target, { token: "not-the-token", ip: "203.0.113.9" });
      assert.equal(limited.status, 429, "the limiter is spent before the token compare");
    } finally {
      console.warn = warn;
    }
    assert.ok(warned.some((args) => String(args[0]).includes("export: refused, bad bearer token")));
    assert.ok(warned.every((args) => !String(args.join(" ")).includes("not-the-token")), "the token is never logged");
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
    // ENG-603/ENG-937: raw telemetry and derived caches are out of the Directory export and named in the header.
    const tableEntries = excluded.filter((entry) => entry.class.startsWith("table:"));
    const telemetry = tableEntries.map((entry) => entry.class.slice("table:".length));
    assert.ok(telemetry.includes("requests") && telemetry.includes("events") && telemetry.includes("upstream_timings"), telemetry.join(","));
    assert.ok(telemetry.includes("provider_attempts"), telemetry.join(","));
    assert.ok(telemetry.includes("dashboard_csv_cache"), telemetry.join(","));
    // ENG-1148: the per-account supplier cost rollup (kept 60 days, admin-only) stays out too.
    assert.ok(telemetry.includes("supplier_cost_daily"), telemetry.join(","));
    assert.ok(
      telemetry.every(
        (table) =>
          table === "requests" ||
          table === "events" ||
          table === "upstream_timings" ||
          table === "provider_attempts" ||
          table === "dashboard_csv_cache" ||
          table === "supplier_cost_daily" ||
          table.startsWith("host_"),
      ),
      telemetry.join(","),
    );
    for (const entry of tableEntries) {
      const table = entry.class.slice("table:".length);
      if (table === "dashboard_csv_cache") assert.equal(entry.reason, "derived cache, rebuilt by the 10-minute tick");
      else if (table === "supplier_cost_daily") assert.equal(entry.reason, "derived cache, rebuilt by the 10-minute tick");
      else assert.equal(entry.reason, "raw telemetry, pruned at 35 days", table);
    }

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

    // ENG-603/ENG-937: the Directory object carries no raw telemetry or derived caches, and keeps the funnel tables.
    const directoryLine = objects.find((line) => line.kind === "directory")!;
    const tables = Object.keys(directoryLine.tables as Record<string, unknown>);
    for (const table of tables) {
      assert.ok(
        !["requests", "events", "upstream_timings", "provider_attempts", "dashboard_csv_cache"].includes(table) && !table.startsWith("host_"),
        `excluded table exported: ${table}`,
      );
    }
    assert.ok(!tables.includes("provider_attempts"), "provider_attempts is raw telemetry, not exported");
    assert.ok(!tables.includes("dashboard_csv_cache"), "dashboard_csv_cache is a derived cache, not exported");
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

  it("rate limits to 60 a minute per IP", async () => {
    const target = await createService(EXPORT_VARS);
    for (let attempt = 0; attempt < EXPORT_RATE_LIMIT.capacity; attempt++) {
      const response = await export_(target, { ip: "203.0.113.7" });
      assert.equal(response.status, 200, `attempt ${attempt + 1}`);
      await response.arrayBuffer();
    }
    const limited = await export_(target, { ip: "203.0.113.7" });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal(limited.headers.get("cache-control"), "no-store");
  });

  it("pages the Directory export in tiny chunks without losing or duplicating a row (ENG-691)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();

    const walked = await collectChunks(directory, { maxRows: 1, maxBytes: 64 });
    assert.ok(walked.calls > 1, "tiny limits really split the export across RPCs");
    assert.ok(walked.maxRowsInChunk <= 1, "row cap honoured");
    assert.deepEqual(walked.order, walked.tableOrder, "tables stream in export order");
    assertSameTables(walked.tables, rawTables(rawDb(target, "DIRECTORY", "directory"), { userDataOnly: true }));

    await assert.rejects(() => directory.exportChunk({ table: "no_such_table", cursor: null }, {}), /table_not_exportable/);
  });

  it("chunks account, auth and status tables without losing or duplicating a row (ENG-691)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const auth = target.namespaces.AUTH!.getByName("auth") as { exportChunk(cursor: unknown, limits?: unknown): Promise<{ tables: string[]; entries: Array<{ table: string; rows: unknown[] }>; next: unknown }> };
    const status = target.namespaces.STATUS!.getByName("status") as typeof auth;

    for (const [id, name, object] of [
      [501, accountObjectName(501), target.account(501)],
      [502, accountObjectName(502), target.account(502)],
    ] as const) {
      const walked = await collectChunks(object, { maxRows: 1, maxBytes: 64 });
      assert.ok(walked.calls > 1, `${name}: tiny limits split across RPCs`);
      assert.ok(walked.maxRowsInChunk <= 1, `${name}: row cap honoured`);
      assertSameTables(walked.tables, rawTables(rawDb(target, "ACCOUNT", name)));
      assert.ok(id > 0);
    }

    for (const [name, object, namespace] of [
      ["auth", auth, "AUTH"],
      ["status", status, "STATUS"],
    ] as const) {
      const walked = await collectChunks(object, { maxRows: 1, maxBytes: 64 });
      assertSameTables(walked.tables, rawTables(rawDb(target, namespace, name)));
    }

    const account = target.account(501);
    await assert.rejects(() => account.exportChunk({ table: "no_such_table", cursor: null }, {}), /table_not_exportable/);
  });

  it("streams an object line as fragments in exactly the wire format the backup puller parses", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();

    const fragments: string[] = [];
    for await (const fragment of streamExportObject("directory", "directory", directory, { maxRows: 1, maxBytes: 64 })) fragments.push(fragment);
    assert.ok(fragments.length > 2, "the object line is emitted in several fragments");
    const text = fragments.join("");

    // Compact JSON, the old key order, and one trailing newline: byte-for-byte what JSON.stringify
    // of the old whole-object line produced.
    assert.ok(text.startsWith('{"type":"object","kind":"directory","name":"directory","tables":{'));
    assert.ok(text.endsWith("}}\n"));
    assert.equal(text.trimEnd(), JSON.stringify(JSON.parse(text)));
    const parsed = JSON.parse(text) as { type: string; kind: string; name: string; tables: Record<string, unknown[]> };
    assert.deepEqual(Object.keys(parsed), ["type", "kind", "name", "tables"]);
    const expected = rawTables(rawDb(target, "DIRECTORY", "directory"), { userDataOnly: true });
    assert.deepEqual(Object.keys(parsed.tables), Object.keys(expected), "table order unchanged");
    assertSameTables(parsed.tables, expected);
  });

  it("exports request_finance rows and keeps them content-free (ENG-902)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();
    const at = Date.UTC(2026, 10, 4, 12, 0, 0);
    await directory.recordRequest({
      githubId: 501,
      isAdmin: false,
      at,
      model: "test-model",
      promptTokens: 1000,
      completionTokens: 50,
      cachedTokens: 200,
      chargedTokens: 1050,
      costUsd: 0.02,
      status: "ok",
      latencyMs: 100,
    });

    const walked = await collectChunks(directory, { maxRows: 1, maxBytes: 64 });
    assert.ok(walked.tables.request_finance, "request_finance is exported");
    assert.equal(walked.tables.request_finance!.length, 1);
    for (const table of ["requests", "events"]) {
      assert.ok(!walked.tables[table], `raw telemetry table exported: ${table}`);
    }
    for (const table of Object.keys(walked.tables)) {
      assert.ok(!table.startsWith("host_"), `raw telemetry table exported: ${table}`);
    }

    const row = walked.tables.request_finance![0] as Record<string, unknown>;
    const columns = Object.keys(row);
    const forbidden = /prompt(?!_tokens)|body|email|login|name|secret|source|content/i;
    for (const column of columns) {
      assert.ok(!forbidden.test(column), `content-bearing column: ${column}`);
    }
    assert.deepEqual(columns.sort(), [
      "account_id",
      "at",
      "cached_tokens",
      "charged_tokens",
      "charged_usd",
      "completion_tokens",
      "currency",
      "id",
      "is_admin",
      "model",
      "prompt_tokens",
      "provider",
      "rate_provenance",
      "schema_version",
      "status",
      "supplier_cash_usd",
      "supplier_credit_usd",
      "upstream_outcome",
    ]);
    const values = JSON.stringify(row);
    assert.ok(!values.includes("person501"), "no login in the row");
    assert.equal(row.account_id, 501);
    assert.equal(row.prompt_tokens, 1000);
    assert.equal(row.cached_tokens, 200);
    assert.equal(row.rate_provenance, "openrouter_cash");
  });

  it("paged export reconstructs the exact legacy NDJSON (ENG-937)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();
    await directory.recordRequest({
      githubId: 501,
      isAdmin: false,
      at: Date.UTC(2026, 10, 4, 12, 0, 0),
      model: "test-model",
      promptTokens: 1000,
      completionTokens: 50,
      cachedTokens: 200,
      chargedTokens: 1050,
      costUsd: 0.02,
      status: "ok",
      latencyMs: 100,
    });

    const legacyResponse = await export_(target);
    assert.equal(legacyResponse.status, 200);
    const legacyText = gunzipSync(Buffer.from(await legacyResponse.arrayBuffer())).toString("utf8");

    const fragments: string[] = [];
    let cursor: unknown = null;
    let pages = 0;
    for (;;) {
      const response = await export_(target, { body: { cursor, maxBytes: 64 } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal(response.headers.get("cache-control"), "no-store");
      const page = (await response.json()) as { type: string; version: number; fragments: string[]; next: unknown };
      assert.equal(page.type, "export-page");
      assert.equal(page.version, 1);
      fragments.push(...page.fragments);
      pages++;
      assert.ok(pages < 10_000, "paged walk terminates");
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.ok(pages > 3, `expected several pages, got ${pages}`);
    const text = fragments.join("");
    assert.equal(text, legacyText);
    assert.equal(text.split("\n").filter((line) => line.includes('"type":"header"')).length, 1, "header appears only once");
    const legacyLines = legacyText.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
    const pagedLines = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
    assert.deepEqual(pagedLines, legacyLines);
  });

  it("paged export resumes mid-object and at object boundaries (ENG-937)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();
    await directory.recordRequest({
      githubId: 501,
      isAdmin: false,
      at: Date.UTC(2026, 10, 4, 12, 0, 0),
      model: "test-model",
      promptTokens: 1000,
      completionTokens: 50,
      cachedTokens: 200,
      chargedTokens: 1050,
      costUsd: 0.02,
      status: "ok",
      latencyMs: 100,
    });

    const legacyResponse = await export_(target);
    const legacyText = gunzipSync(Buffer.from(await legacyResponse.arrayBuffer())).toString("utf8");

    const fragments: string[] = [];
    let cursor: unknown = null;
    let pages = 0;
    let midObject = 0;
    let objectBoundary = 0;
    for (;;) {
      const response = await export_(target, { body: { cursor, maxBytes: 32 } });
      assert.equal(response.status, 200);
      const page = (await response.json()) as { fragments: string[]; next: { object: unknown; chunk: unknown } | null };
      fragments.push(...page.fragments);
      pages++;
      assert.ok(pages < 10_000, "paged walk terminates");
      if (page.next === null) break;
      if (page.next.chunk !== null) midObject++;
      else objectBoundary++;
      cursor = page.next;
    }
    assert.ok(midObject > 0, "at least one page resumes mid-object");
    assert.ok(objectBoundary > 0, "at least one page resumes at an object boundary");
    assert.equal(fragments.join(""), legacyText);
  });

  it("refuses malformed paged cursors with 400 bad_cursor (ENG-937)", async () => {
    const target = await createService(EXPORT_VARS);
    const badKind = await export_(target, { body: { cursor: { object: { kind: "nope", name: "x" }, chunk: null } } });
    assert.equal(badKind.status, 400);
    assert.equal(badKind.headers.get("cache-control"), "no-store");
    assert.deepEqual(await badKind.json(), { error: "bad_cursor" });

    const badTable = await export_(target, {
      body: { cursor: { object: { kind: "directory", name: "directory" }, chunk: { table: "no_such_table", cursor: null } } },
    });
    assert.equal(badTable.status, 400);
    assert.deepEqual(await badTable.json(), { error: "bad_cursor" });

    const notJson = await export_(target, { body: "not json" });
    assert.equal(notJson.status, 400);
    assert.deepEqual(await notJson.json(), { error: "bad_cursor" });

    // ENG-975: the frozen account count in the cursor must be a non-negative safe integer.
    const negativeAccounts = await export_(target, {
      body: { cursor: { object: { kind: "directory", name: "directory" }, chunk: null, accounts: -1 } },
    });
    assert.equal(negativeAccounts.status, 400);
    assert.deepEqual(await negativeAccounts.json(), { error: "bad_cursor" });

    const stringAccounts = await export_(target, {
      body: { cursor: { object: { kind: "directory", name: "directory" }, chunk: null, accounts: "2" } },
    });
    assert.equal(stringAccounts.status, 400);
    assert.deepEqual(await stringAccounts.json(), { error: "bad_cursor" });

    // ENG-574: the frozen id list in the cursor must be an array of non-negative safe integers.
    for (const ids of ["501", [501, "502"], [501, -1], [501, 1.5], { 0: 501 }]) {
      const badIds = await export_(target, {
        body: { cursor: { object: { kind: "directory", name: "directory" }, chunk: null, ids } },
      });
      assert.equal(badIds.status, 400, JSON.stringify(ids));
      assert.deepEqual(await badIds.json(), { error: "bad_cursor" });
    }
  });

  it("paged first page carries the same header fields (ENG-937)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const response = await export_(target, { body: { cursor: null } });
    assert.equal(response.status, 200);
    const page = (await response.json()) as { fragments: string[] };
    const header = JSON.parse(page.fragments[0]!.trimEnd()) as Record<string, unknown>;
    assert.equal(header.type, "header");
    assert.equal(header.version, 2);
    assert.equal(header.service, "free");
    assert.deepEqual(header.counts, { people: 2, accounts: 2, objects: 5 });
    const excluded = header.excluded as Array<{ class: string; reason: string }>;
    assert.equal(excluded[0]!.class, "RateLimiterObject");
    assert.ok(excluded.some((entry) => entry.class === "table:provider_attempts" && entry.reason === "raw telemetry, pruned at 35 days"));
    assert.ok(excluded.some((entry) => entry.class === "table:dashboard_csv_cache" && entry.reason === "derived cache, rebuilt by the 10-minute tick"));
  });

  it("paged export freezes the account count across pages when a signup lands mid-walk (ENG-975)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });

    const firstResponse = await export_(target, { body: { cursor: null, maxBytes: 32 } });
    assert.equal(firstResponse.status, 200);
    const page = (await firstResponse.json()) as { fragments: string[]; next: { accounts?: number } | null };
    const header = JSON.parse(page.fragments[0]!.trimEnd()) as { counts: { people: number; accounts: number; objects: number } };
    assert.deepEqual(header.counts, { people: 2, accounts: 2, objects: 5 });
    assert.notEqual(page.next, null, "the first page is not the whole export");
    assert.equal(page.next!.accounts, 2, "the cursor freezes the account count");

    // A signup lands mid-walk: the Directory now lists three accounts.
    await target.signIn({ id: 503, login: "person503", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });

    const fragments: string[] = [...page.fragments];
    let cursor: unknown = page.next;
    let pages = 1;
    for (;;) {
      const response = await export_(target, { body: { cursor, maxBytes: 32 } });
      assert.equal(response.status, 200);
      const next = (await response.json()) as { fragments: string[]; next: { accounts?: number } | null };
      fragments.push(...next.fragments);
      pages++;
      assert.ok(pages < 10_000, "paged walk terminates");
      if (next.next === null) break;
      assert.equal(next.next.accounts, 2, "every later cursor keeps the frozen account count");
      cursor = next.next;
    }

    const parsed = fragments
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const exportedHeader = parsed[0]!;
    assert.equal(exportedHeader.type, "header");
    assert.equal((exportedHeader.counts as { objects: number }).objects, 5);
    const objects = parsed.slice(1);
    assert.equal(objects.length, 5, "1 directory + 2 accounts + auth + status");
    assert.ok(objects.every((line) => line.type === "object"));
    assert.ok(!fragments.join("").includes('"name":"gh:503"'), "the account created mid-walk is not exported");
    const accountNames = objects.filter((line) => line.kind === "account").map((line) => line.name as string).sort();
    assert.deepEqual(accountNames, ["gh:501", "gh:502"]);
  });

  it("paged export names a person deleted mid-walk in an absent line instead of dropping it", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 503, login: "person503", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });

    const firstResponse = await export_(target, { body: { cursor: null, maxBytes: 32 } });
    assert.equal(firstResponse.status, 200);
    const page = (await firstResponse.json()) as { fragments: string[]; next: { ids?: number[] } | null };
    const header = JSON.parse(page.fragments[0]!.trimEnd()) as { counts: { people: number; accounts: number; objects: number } };
    assert.deepEqual(header.counts, { people: 3, accounts: 3, objects: 6 });
    assert.notEqual(page.next, null, "the first page is not the whole export");
    assert.deepEqual(page.next!.ids, [501, 502, 503], "the cursor freezes the account id list");

    // A person is deleted mid-walk: the Directory no longer lists 502.
    await target.directory().deletePerson({
      githubId: 502,
      accounts: [502],
      login: "person502",
      audit: {},
      actor: { githubId: 1, login: "owner", now: target.clock.now },
    });
    assert.deepEqual(await (target.directory().backupAccountIds() as Promise<number[]>), [501, 503], "502 is gone from people");

    const fragments: string[] = [...page.fragments];
    let cursor: unknown = page.next;
    let pages = 1;
    for (;;) {
      const response = await export_(target, { body: { cursor, maxBytes: 32 } });
      assert.equal(response.status, 200);
      const next = (await response.json()) as { fragments: string[]; next: { ids?: number[] } | null };
      fragments.push(...next.fragments);
      pages++;
      assert.ok(pages < 10_000, "paged walk terminates");
      if (next.next === null) break;
      assert.deepEqual(next.next.ids, [501, 502, 503], "every later cursor keeps the frozen id list");
      cursor = next.next;
    }

    const parsed = fragments
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const exportedHeader = parsed[0]!;
    assert.equal(exportedHeader.type, "header");
    assert.equal((exportedHeader.counts as { objects: number }).objects, 6);
    const objects = parsed.filter((line) => line.type === "object");
    const absent = parsed.filter((line) => line.type === "absent");
    assert.equal(objects.length, 5, "1 directory + 2 accounts + auth + status");
    assert.equal(absent.length, 1, "the deleted person is named once");
    assert.deepEqual(absent[0], { type: "absent", kind: "account", name: "gh:502" });
    const accountNames = objects.filter((line) => line.kind === "account").map((line) => line.name as string).sort();
    assert.deepEqual(accountNames, ["gh:501", "gh:503"], "the deleted id is not exported as an object");
    assert.ok(!fragments.join("").includes('"type":"object","kind":"account","name":"gh:502"'), "no object line for the deleted person");
    assert.equal(objects.length + absent.length, 3 + (exportedHeader.counts as { accounts: number }).accounts, "every frozen id is an object or an absent line");
  });

  it("paged export never ends with next: null while a frozen id is unvisited", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 502, login: "person502", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    await target.signIn({ id: 503, login: "person503", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });

    // A cursor whose frozen list names an id the walk has not reached yet must not be the end.
    const midWalk = await export_(target, {
      body: { cursor: { object: { kind: "account", name: "gh:501" }, chunk: null, ids: [501, 502, 503] }, maxBytes: 32 },
    });
    assert.equal(midWalk.status, 200);
    const midPage = (await midWalk.json()) as { fragments: string[]; next: { ids?: number[] } | null };
    assert.notEqual(midPage.next, null, "a page that stops before the last frozen id is not the end");
    assert.deepEqual(midPage.next!.ids, [501, 502, 503]);

    // A cursor that resumes at the last frozen id (status) is the end only after it is emitted.
    const last = await export_(target, {
      body: { cursor: { object: { kind: "status", name: "status" }, chunk: null, ids: [501, 502, 503] }, maxBytes: 32 },
    });
    assert.equal(last.status, 200);
    const lastPage = (await last.json()) as { fragments: string[]; next: unknown };
    assert.equal(lastPage.next, null);
    assert.ok(lastPage.fragments.join("").includes('"kind":"status"'), "the last frozen object is emitted before next: null");

    // A legacy cursor (count only) still freezes the count and never emits next: null early.
    const legacy = await export_(target, {
      body: { cursor: { object: { kind: "account", name: "gh:501" }, chunk: null, accounts: 3 }, maxBytes: 32 },
    });
    assert.equal(legacy.status, 200);
    const legacyPage = (await legacy.json()) as { fragments: string[]; next: { accounts?: number } | null };
    assert.notEqual(legacyPage.next, null);
    assert.equal(legacyPage.next!.accounts, 3);
  });

  it("bounds one export page by wall-clock time: stops at the budget and resumes on the next page (ENG-1184)", async () => {
    const signInFour = async (target: Service) => {
      for (const id of [501, 502, 503, 504]) await target.signIn({ id, login: `person${id}`, createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    };
    const walk = async (target: Service): Promise<{ pages: number; text: string }> => {
      const fragments: string[] = [];
      let cursor: unknown = null;
      let pages = 0;
      for (;;) {
        const response = await export_(target, { body: { cursor } });
        assert.equal(response.status, 200);
        const page = (await response.json()) as { fragments: string[]; next: unknown };
        fragments.push(...page.fragments);
        pages++;
        assert.ok(pages < 1000, "paged walk terminates");
        if (page.next === null) break;
        cursor = page.next;
      }
      return { pages, text: fragments.join("") };
    };

    // Baseline: no artificial delay, everything in one page.
    const plain = await createService({ ...EXPORT_VARS, PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/X" });
    await signInFour(plain);
    const baseline = await walk(plain);
    assert.equal(baseline.pages, 1, "small dataset fits in one page without the budget");

    // Each Durable Object RPC costs 4s of wall-clock time: after 3 calls the 10s budget is spent, so
    // the page must come back early instead of walking every account in one request.
    const slow = await createService({ ...EXPORT_VARS, PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/X" });
    await signInFour(slow);
    // Reference: the paged export of this same service before any clock delay is added.
    const referenceFragments: string[] = [];
    for (let cursor: unknown = null, guard = 0; ; guard++) {
      const response = await export_(slow, { body: { cursor } });
      const page = (await response.json()) as { fragments: string[]; next: unknown };
      referenceFragments.push(...page.fragments);
      assert.ok(guard < 10, "reference fits in a few pages");
      if (page.next === null) break;
      cursor = page.next;
    }
    const referenceText = referenceFragments.join("");
    const delay = (obj: { exportChunk: (...args: any[]) => Promise<unknown> }) => {
      const original = obj.exportChunk.bind(obj);
      obj.exportChunk = async (...args: unknown[]) => {
        slow.clock.now += 4000;
        return original(...args);
      };
    };
    delay(slow.directory());
    for (const id of [501, 502, 503, 504]) delay(slow.account(id));
    const budgeted = await walk(slow);
    assert.ok(budgeted.pages > baseline.pages, `time budget splits the walk (pages ${budgeted.pages} vs ${baseline.pages})`);
    assert.equal(budgeted.text, referenceText, "the fragments across budgeted pages are the exact export");
  });

  it("caps rows per page: a page returns after the row budget and the next page resumes (ENG-1184)", async () => {
    const target = await createService(EXPORT_VARS);
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();
    const original = directory.exportChunk.bind(directory);
    const TOTAL = EXPORT_PAGE_MAX_ROWS + 2_500;
    const CHUNK = 1_000;
    directory.exportChunk = async (cursor: unknown, limits: unknown) => {
      const chunkCursor = cursor as { table: string; cursor: { rowid: number } | null } | null;
      if (chunkCursor === null) {
        const rows = Array.from({ length: CHUNK }, (_, i) => ({ i }));
        return { tables: ["many", "tail"], entries: [{ table: "many", rows }], next: { table: "many", cursor: { rowid: CHUNK } } };
      }
      if (chunkCursor.table === "many") {
        const start = chunkCursor.cursor!.rowid;
        const rows = Array.from({ length: Math.min(CHUNK, TOTAL - start) }, (_, i) => ({ i: start + i }));
        const next = start + rows.length < TOTAL ? { table: "many", cursor: { rowid: start + rows.length } } : null;
        return { tables: ["many", "tail"], entries: [{ table: "many", rows }], next };
      }
      return original(cursor, limits);
    };
    const fragments: string[] = [];
    let cursor: unknown = null;
    let pages = 0;
    let rowsInFirstPage = 0;
    for (;;) {
      const response = await export_(target, { body: { cursor } });
      assert.equal(response.status, 200);
      const page = (await response.json()) as { fragments: string[]; next: unknown; type: string };
      assert.equal(page.type, "export-page");
      if (pages === 0) rowsInFirstPage = page.fragments.join("").split('"i":').length - 1;
      fragments.push(...page.fragments);
      pages++;
      assert.ok(pages < 200, "bounded walk terminates");
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.ok(pages > 1, `row budget splits the walk (pages ${pages})`);
    assert.equal(rowsInFirstPage, EXPORT_PAGE_MAX_ROWS, "the first page stops at the row budget, not the whole table");
    const all = fragments.join("");
    assert.equal(all.split('"i":').length - 1, TOTAL, "every row is emitted exactly once across the pages");
  });

  it("alarms #product-eng when an export call exceeds 30s (ENG-1184)", async () => {
    const ENG_HOOK = "https://hooks.slack.com/services/T/B/X";
    const target = await createService({ ...EXPORT_VARS, PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK });
    await target.signIn({ id: 501, login: "person501", createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
    const directory = target.directory();
    const original = directory.exportChunk.bind(directory);
    directory.exportChunk = async (...args: unknown[]) => {
      target.clock.now += EXPORT_SLOW_PAGE_MS + 1_000;
      return original(...args);
    };
    const response = await export_(target, { body: { cursor: null } });
    assert.equal(response.status, 200, "the export itself still succeeds");
    const posts = target.calls.webhooks.filter((hook) => hook.url === ENG_HOOK && String(hook.body.text).includes("dl backup export: one export page took"));
    assert.equal(posts.length, 1, JSON.stringify(target.calls.webhooks));
    assert.match(String(posts[0]!.body.text), /^<@U0CM8BFKG85> dl backup export: one export page took \d+s \(alarm at 30s/);

    // A second slow page right after is throttled (no alert storm).
    const again = await export_(target, { body: { cursor: null } });
    assert.equal(again.status, 200);
    assert.equal(target.calls.webhooks.filter((hook) => hook.url === ENG_HOOK && String(hook.body.text).includes("dl backup export: one export page took")).length, 1);
  });
});
