import type { Ctx } from "./app.js";
import { directory as requestDirectory } from "./directory-rpc.js";
import { PRODUCT_ENG_OWNER_MENTION } from "./alerts.js";
import { postSlackText } from "./slack-feedback.js";
import { accountObjectName } from "./accounts.js";
import { sha256Hex, timingSafeEqual } from "../../shared/src/auth.js";
import { sgtDate } from "../../shared/src/backup-codec.js";
import { exportResponse, isDerivedCacheTable, type ExportChunk, type ExportChunkCursor, type ExportCursor, type ExportHeader, type ExportPageLimits } from "../../shared/src/do-export.js";
import { json } from "../../shared/src/problem.js";

/**
 * The free service's export endpoint (ENG-574, chunked by ENG-691): `POST /admin/export/durable-objects`
 * streams every Durable Object's tables as gzipped NDJSON, one line per object, so the nightly backup
 * puller can seal and upload it. Nothing is buffered: the response streams as it reads, and every
 * Durable Object RPC returns at most a bounded page (well under Cloudflare's 32 MiB RPC limit).
 *
 * The route is bearer-token only (`DL_EXPORT_TOKEN`, a Worker secret) and fails closed when the
 * secret is unset. `RateLimiterObject` is excluded on purpose: it holds throwaway token buckets
 * and nonces, never user data, and restoring stale buckets would only cause spurious rate limits.
 *
 * ENG-1184: the paged export must not hold one request open for minutes (29 Dec: one page ran 702s
 * while walking the Directory and thousands of Durable Objects, ending in a 500). Each page is
 * bounded by wall-clock time, rows and bytes; when a bound is hit the page returns its fragments
 * and the cursor for the next page, which the backup puller re-posts. A page over
 * EXPORT_SLOW_PAGE_MS logs and posts a #product-eng alarm (throttled).
 */

export const EXPORT_PATH = "/admin/export/durable-objects";
/** Paged exports need dozens of requests a night: 60 a minute, 1200 an hour, per client IP. */
export const EXPORT_RATE_LIMIT = { capacity: 60, perHour: 1200 };
/** ENG-1184: wall-clock budget per page, including the time awaiting Durable Object RPCs. */
export const EXPORT_PAGE_BUDGET_MS = 10_000;
/** ENG-1184: rows per page (many tiny rows could otherwise walk thousands of objects in one page). */
export const EXPORT_PAGE_MAX_ROWS = 20_000;
/** ENG-1184: a page slower than this is abnormal (budget 10s): log and alarm #product-eng. */
export const EXPORT_SLOW_PAGE_MS = 30_000;
/** Throttle for the slow-page alarm, one post per interval per worker isolate. */
export const EXPORT_SLOW_ALERT_INTERVAL_MS = 15 * 60_000;
let lastSlowExportAlertAt = -Infinity;

/** ENG-1184: alarm when one export call took longer than EXPORT_SLOW_PAGE_MS (never fails the export). */
async function alarmSlowExportCall(c: Ctx, startedAt: number, what: string): Promise<void> {
  const elapsed = c.now() - startedAt;
  if (elapsed < EXPORT_SLOW_PAGE_MS) return;
  console.warn(`export: slow ${what}: ${elapsed}ms`);
  if (c.now() - lastSlowExportAlertAt < EXPORT_SLOW_ALERT_INTERVAL_MS) return;
  const webhook = c.env.PRODUCT_ENG_WEBHOOK_URL;
  if (!webhook) return;
  lastSlowExportAlertAt = c.now();
  const text = `${PRODUCT_ENG_OWNER_MENTION} dl backup export: one ${what} took ${Math.round(elapsed / 1000)}s (alarm at ${EXPORT_SLOW_PAGE_MS / 1000}s, page budget ${EXPORT_PAGE_BUDGET_MS / 1000}s). The Directory Durable Object is a single hot spot: check its load before the next nightly run.`;
  try {
    await postSlackText(webhook, text, c.fetch, 5000, "slow export page");
  } catch {
    // the alarm never fails the export
  }
}

export async function exportDurableObjects(c: Ctx): Promise<Response> {
  const startedAt = c.now();
  // ENG-1066 (INS-6): the per-IP limiter runs before the token compare, so wrong-token floods are
  // charged and every refusal is logged (the key carries only the hashed network, never a token).
  const key = "export:ip:h" + (await sha256Hex(c.ipNet)).slice(0, 32);
  const outcome = await c.env.RATE_LIMITER.getByName(key).spend(key, EXPORT_RATE_LIMIT, 1, c.now());
  if (!outcome.allowed) {
    console.warn("export: rate limited", key);
    return refusal(429, "rate_limited", { "retry-after": String(outcome.retryAfterSeconds) });
  }

  const token = c.env.DL_EXPORT_TOKEN;
  if (typeof token !== "string" || token.length === 0) {
    console.warn("export: refused, DL_EXPORT_TOKEN is not set", key);
    return refusal(401, "unauthorized", { "www-authenticate": "Bearer" });
  }
  const header = c.request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !timingSafeEqual(match[1]!, token)) {
    console.warn("export: refused, bad bearer token", key);
    return refusal(401, "unauthorized", { "www-authenticate": "Bearer" });
  }
  if (c.request.method !== "POST") return refusal(405, "method_not_allowed", { allow: "POST" });

  const directory = requestDirectory(c);
  let ids: number[];
  try {
    ids = await directory.backupAccountIds();
  } catch {
    await alarmSlowExportCall(c, startedAt, "export enumerate");
    return refusal(500, "enumerate_failed");
  }

  // Raw telemetry (requests, upstream_timings, events, provider_attempts, host_*) and derived
  // caches (dashboard_csv_cache) are left out and named in the header.
  const excludedTables = await directory.exportExcludedTables();
  const exportHeader: ExportHeader = {
    type: "header",
    version: 2,
    service: "free",
    exportedAt: new Date(c.now()).toISOString(),
    sgtDate: sgtDate(c.now()),
    counts: { people: ids.length, accounts: ids.length, objects: ids.length + 3 },
    excluded: [
      { class: "RateLimiterObject", reason: "transient rate-limit buckets and nonces; no user data" },
      ...excludedTables.map((table) => ({
        class: `table:${table}`,
        reason: isDerivedCacheTable(table) ? "derived cache, rebuilt by the 10-minute tick" : "raw telemetry, pruned at 35 days",
      })),
    ],
  };

  // An empty body keeps the streaming export (ENG-574/ENG-691). A non-empty JSON body opts into
  // the paged export (ENG-937): each request serialises only a bounded slice of the Directory.
  const body = await c.request.text();
  if (body.length > 0) {
    const response = await exportPage(c, directory, exportHeader, body);
    await alarmSlowExportCall(c, startedAt, "export page");
    return response;
  }

  return exportResponse(exportHeader, async function* (): AsyncGenerator<string> {
    // Every object (and the Directory, whose raw telemetry stays out) streams table rows page by
    // page: no single RPC return and no single buffered string carries a whole big table.
    yield* streamExportObject("directory", "directory", directory);
    for (const id of ids) {
      const name = accountObjectName(id);
      yield* streamExportObject("account", name, c.env.ACCOUNT.getByName(name));
    }
    yield* streamExportObject("auth", "auth", c.env.AUTH.getByName("auth"));
    yield* streamExportObject("status", "status", c.env.STATUS.getByName("status"));
  });
}

/** A Durable Object that hands out its tables in bounded chunks (ENG-691). */
export interface ChunkedExportSource {
  exportChunk(cursor: ExportChunkCursor | null, limits: ExportPageLimits): Promise<ExportChunk>;
}

/**
 * Serializes one object as raw JSON fragments, in the exact shape `JSON.stringify({ type: "object",
 * kind, name, tables })` produced before: `{"type":"object","kind":…,"name":…,"tables":{…}}` plus a
 * trailing newline. Rows arrive chunk by chunk from `source.exportChunk`, so the Worker never holds
 * a whole table (or a whole big object line) in memory, and the wire format is unchanged.
 */
export async function* streamExportObject(kind: string, name: string, source: ChunkedExportSource, limits: ExportPageLimits = {}): AsyncGenerator<string> {
  yield `{"type":"object","kind":${JSON.stringify(kind)},"name":${JSON.stringify(name)},"tables":{`;
  let cursor: ExportChunkCursor | null = null;
  let currentTable: string | null = null;
  let rowsInTable = 0;
  let tablesOpened = 0;
  for (;;) {
    const chunk = await source.exportChunk(cursor, limits);
    for (const entry of chunk.entries) {
      if (entry.table !== currentTable) {
        if (currentTable !== null) yield "]";
        yield `${tablesOpened > 0 ? "," : ""}${JSON.stringify(entry.table)}:[`;
        tablesOpened++;
        currentTable = entry.table;
        rowsInTable = 0;
      }
      for (const row of entry.rows) {
        yield `${rowsInTable > 0 ? "," : ""}${JSON.stringify(row)}`;
        rowsInTable++;
      }
    }
    if (chunk.next === null) break;
    cursor = chunk.next;
  }
  if (currentTable !== null) yield "]";
  yield "}}\n";
}

interface PagedDirectory extends ChunkedExportSource {
  backupAccountIds(): Promise<number[]>;
}

interface ExportObjectRef {
  kind: string;
  name: string;
}

interface ExportPageCursor {
  object: ExportObjectRef;
  chunk: ExportChunkCursor | null;
  /** ENG-574: the account ids frozen on the first page; later pages walk this list, never a fresh read. */
  ids?: number[];
  /** ENG-975: legacy frozen account count, accepted for cursors minted before `ids` existed. */
  accounts?: number;
}

interface ExportPageResult {
  fragments: string[];
  next: ExportPageCursor | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExportCursor(value: unknown): value is ExportCursor {
  if (!isRecord(value)) return false;
  if ("rowid" in value) return typeof value.rowid === "number" && !("pk" in value);
  if ("pk" in value) return Array.isArray(value.pk) && !("rowid" in value);
  return false;
}

function isExportChunkCursor(value: unknown): value is ExportChunkCursor {
  if (!isRecord(value)) return false;
  if (typeof value.table !== "string") return false;
  return value.cursor === null || isExportCursor(value.cursor);
}

function parsePageRequest(body: string): { cursor: ExportPageCursor | null; maxBytes: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !("cursor" in parsed)) return null;
  const rawCursor = parsed.cursor;
  let cursor: ExportPageCursor | null = null;
  if (rawCursor !== null) {
    if (!isRecord(rawCursor)) return null;
    const object = rawCursor.object;
    if (!isRecord(object) || typeof object.kind !== "string" || typeof object.name !== "string") return null;
    const chunk = rawCursor.chunk;
    if (chunk !== null && !isExportChunkCursor(chunk)) return null;
    const accounts = rawCursor.accounts;
    if (accounts !== undefined) {
      if (typeof accounts !== "number" || !Number.isSafeInteger(accounts) || accounts < 0) return null;
    }
    const ids = rawCursor.ids;
    if (ids !== undefined) {
      if (!Array.isArray(ids)) return null;
      for (const id of ids) {
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) return null;
      }
    }
    cursor = { object: { kind: object.kind, name: object.name }, chunk: chunk as ExportChunkCursor | null };
    if (ids !== undefined) cursor.ids = ids as number[];
    if (accounts !== undefined) cursor.accounts = accounts;
  }
  const defaultBytes = 8 * 1024 * 1024;
  const maxAllowedBytes = 16 * 1024 * 1024;
  let maxBytes = defaultBytes;
  if (typeof parsed.maxBytes === "number" && Number.isFinite(parsed.maxBytes) && parsed.maxBytes > 0) {
    maxBytes = Math.min(maxAllowedBytes, Math.max(1, Math.floor(parsed.maxBytes)));
  }
  return { cursor, maxBytes };
}

function locateObject(refs: ExportObjectRef[], ids: number[], object: ExportObjectRef): number {
  switch (object.kind) {
    case "directory":
      return 0;
    case "auth":
      return 1 + ids.length;
    case "status":
      return 2 + ids.length;
    case "account": {
      const exact = refs.findIndex((ref) => ref.kind === "account" && ref.name === object.name);
      if (exact >= 0) return exact;
      const match = /:(\d+)$/.exec(object.name);
      if (!match) throw new Error("bad_cursor");
      const id = Number(match[1]);
      if (!Number.isSafeInteger(id)) throw new Error("bad_cursor");
      const nextIndex = ids.findIndex((candidate) => candidate > id);
      if (nextIndex >= 0) return 1 + nextIndex;
      return 1 + ids.length;
    }
    default:
      throw new Error("bad_cursor");
  }
}

function objectSource(c: Ctx, directory: PagedDirectory, ref: ExportObjectRef): ChunkedExportSource {
  switch (ref.kind) {
    case "directory":
      return directory;
    case "account":
      return c.env.ACCOUNT.getByName(ref.name);
    case "auth":
      return c.env.AUTH.getByName("auth");
    case "status":
      return c.env.STATUS.getByName("status");
    default:
      throw new Error("bad_cursor");
  }
}

async function buildExportPage(
  c: Ctx,
  directory: PagedDirectory,
  exportHeader: ExportHeader,
  cursor: ExportPageCursor | null,
  maxBytes: number,
): Promise<ExportPageResult> {
  // ENG-1184: the page's wall-clock budget starts with the request's own work (the account list
  // read below included), and the row count is capped too, so a page never walks thousands of
  // Durable Objects in one request.
  const startedAt = c.now();
  // ENG-574: freeze the account id list itself on the first page (carried in the cursor), so a
  // person deleted during the multi-page walk cannot shrink the list and leave the header's
  // counts.objects larger than the object lines the stream emits. A signup mid-walk (ENG-975)
  // adds nothing to the frozen list either. Old cursors carry only `accounts` (a count): keep
  // their frozen behaviour by slicing the live list to that count.
  let ids: number[];
  const liveIds = await directory.backupAccountIds();
  if (cursor === null) {
    ids = liveIds;
  } else if (cursor.ids !== undefined) {
    ids = cursor.ids;
  } else {
    const accounts = cursor.accounts ?? exportHeader.counts.accounts;
    ids = liveIds.slice(0, accounts);
  }
  // ENG-1157: every frozen id must produce a line. An id still in `people` is exported as an
  // account object; one deleted during the walk (no longer in `people`) is named in an `absent`
  // line instead, so the header's counts.objects stays true and nothing is silently dropped.
  const live = new Set(liveIds);
  // ENG-975: the frozen count stays on the cursor beside the id list, so a cursor minted before
  // `ids` existed (and any reader of `next.accounts`) still sees the frozen count.
  const accounts = ids.length;
  const refs: ExportObjectRef[] = [
    { kind: "directory", name: "directory" },
    ...ids.map((id) => ({ kind: "account", name: accountObjectName(id) })),
    { kind: "auth", name: "auth" },
    { kind: "status", name: "status" },
  ];

  const fragments: string[] = [];
  let chars = 0;
  let rowsInPage = 0;
  const emit = (fragment: string): void => {
    fragments.push(fragment);
    chars += fragment.length;
  };
  /** ENG-1184: any of the per-page bounds reached: return the fragments with a cursor for the next page. */
  const pageFull = (): boolean => chars >= maxBytes || rowsInPage >= EXPORT_PAGE_MAX_ROWS || c.now() - startedAt >= EXPORT_PAGE_BUDGET_MS;

  let index: number;
  let chunk: ExportChunkCursor | null;
  if (cursor === null) {
    emit(`${JSON.stringify(exportHeader)}\n`);
    index = 0;
    chunk = null;
  } else {
    index = locateObject(refs, ids, cursor.object);
    chunk = cursor.chunk;
  }

  // ENG-1157: an account whose person was deleted mid-walk is named in an `absent` line instead
  // of being dropped: the header's counts.objects still counts it, and the stream stays
  // consistent because every frozen id is either an object line or an absent line.
  while (index < refs.length) {
    const ref = refs[index]!;
    if (ref.kind === "account") {
      const id = ids[index - 1]!;
      if (!live.has(id)) {
        emit(`${JSON.stringify({ type: "absent", kind: "account", name: ref.name })}\n`);
        index++;
        if (index >= refs.length) return { fragments, next: null };
        if (pageFull()) return { fragments, next: { object: refs[index]!, chunk: null, ids, accounts } };
        continue;
      }
    }
    const source = objectSource(c, directory, ref);
    let currentTable: string | null = null;
    let rowsInTable = 0;
    let tablesOpened = 0;
    let resumeCursor: ExportChunkCursor | null = chunk;
    chunk = null;
    let firstChunk = true;

    if (resumeCursor === null) {
      emit(`{"type":"object","kind":${JSON.stringify(ref.kind)},"name":${JSON.stringify(ref.name)},"tables":{`);
    }

    for (;;) {
      const result = await source.exportChunk(resumeCursor, { maxBytes });
      if (firstChunk && resumeCursor !== null) {
        const idx = result.tables.indexOf(resumeCursor.table);
        if (idx < 0) throw new Error("bad_cursor");
        if (resumeCursor.cursor !== null) {
          currentTable = resumeCursor.table;
          rowsInTable = 1;
          tablesOpened = idx + 1;
        } else if (idx > 0) {
          currentTable = result.tables[idx - 1]!;
          rowsInTable = 1;
          tablesOpened = idx;
        } else {
          currentTable = null;
          rowsInTable = 0;
          tablesOpened = 0;
        }
      }
      firstChunk = false;

      for (const entry of result.entries) {
        if (entry.table !== currentTable) {
          if (currentTable !== null) emit("]");
          emit(`${tablesOpened > 0 ? "," : ""}${JSON.stringify(entry.table)}:[`);
          tablesOpened++;
          currentTable = entry.table;
          rowsInTable = 0;
        }
        for (const row of entry.rows) {
          emit(`${rowsInTable > 0 ? "," : ""}${JSON.stringify(row)}`);
          rowsInTable++;
          rowsInPage++;
        }
      }

      if (result.next !== null) {
        if (pageFull()) {
          return { fragments, next: { object: ref, chunk: result.next, ids, accounts } };
        }
        resumeCursor = result.next;
        continue;
      }

      if (currentTable !== null) emit("]");
      emit("}}\n");
      index++;
      if (index >= refs.length) return { fragments, next: null };
      if (pageFull()) return { fragments, next: { object: refs[index]!, chunk: null, ids, accounts } };
      break;
    }
  }
  return { fragments, next: null };
}

async function exportPage(c: Ctx, directory: PagedDirectory, exportHeader: ExportHeader, body: string): Promise<Response> {
  const request = parsePageRequest(body);
  if (request === null) return refusal(400, "bad_cursor");
  try {
    const page = await buildExportPage(c, directory, exportHeader, request.cursor, request.maxBytes);
    return json({ type: "export-page", version: 1, fragments: page.fragments, next: page.next });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "bad_cursor" || message === "table_not_exportable" || message === "bad_export_cursor") {
      return refusal(400, "bad_cursor");
    }
    return refusal(500, "export_failed");
  }
}

/** A refusal: `{error}` as JSON, never cached. */
function refusal(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json({ error: code }, status, headers);
}
