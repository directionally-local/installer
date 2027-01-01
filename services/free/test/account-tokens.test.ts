import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createInvite, createService, errorCode } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { accountIdOf } from "../src/accounts.js";
import {
  ACCOUNT_TOKENS_INTERNAL_SQL,
  ACCOUNT_TOKENS_MAX_ROWS,
  ACCOUNT_TOKENS_PEOPLE_SQL,
  ACCOUNT_TOKENS_ROWS_SQL,
  ACCOUNT_TOKENS_TOTALS_SQL,
  ACCOUNT_TOKENS_TOP_SQL,
  parseAccountTokens,
} from "../src/account-tokens.js";
import { DAY_MS } from "../src/week.js";

const PATH = "/v1/admin/analytics/account-tokens";
const AT = Date.parse("2027-01-01T12:34:56Z");
const dayOf = (date: string) => Date.parse(date + "T00:00:00Z") / DAY_MS;
const SINCE = dayOf("2026-12-28") * DAY_MS;
const QUERY = `since=${SINCE}&until=${AT}`;

async function fixture(now = AT) {
  const service = await createService();
  service.clock.now = now;
  const cookie = await adminCookie(service);
  service.directory();
  const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state;
  await state.settle();
  const sql = state.storage.sql;
  const person = (id: number, login: string, admittedVia = "test", status = "active") =>
    sql.exec("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, ?)", id, login, status, Date.parse("2026-11-01T10:00:00Z"), admittedVia);
  const internal = (account: number, name: string) =>
    sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", account, name, now, ADMIN_ID);
  const row = (date: string, account: number, prompt: number, completion: number, options: { requests?: number; admin?: number } = {}) => sql.exec(
    "INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0, 0)",
    dayOf(date), account, options.admin ?? 0, options.requests ?? 1, prompt, completion,
  );
  const get = (query = QUERY) => service.request("GET", PATH + "?" + query, { headers: { cookie } });
  return { service, cookie, state, sql, person, internal, row, get };
}

describe("ENG-1277 bounded account token totals", () => {
  it("requires the normal admin browser session, not anonymous or person/admin device tokens", async () => {
    const service = await createService();
    const url = PATH + "?" + QUERY;
    assert.equal((await service.request("GET", url)).status, 401);
    const person = await service.signIn({ id: 200, login: "synthetic" }, { invite: await createInvite(service) });
    assert.equal((await service.request("GET", url, { token: person.access_token })).status, 401);
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    assert.equal((await service.request("GET", url, { token: admin.access_token })).status, 401);
  });

  it("stays available with reports off without enabling metrics or customer-supplier reports", async () => {
    const { service, cookie, get } = await fixture();
    assert.equal((await service.request("POST", "/v1/admin/config", { headers: { cookie }, body: { adminReportsOff: true } })).status, 200);
    assert.equal((await get()).status, 200);
    for (const path of ["/v1/admin/metrics", "/v1/admin/customer-supplier-cost.json?since=1&until=2"]) {
      const response = await service.request("GET", path, { headers: { cookie } });
      assert.equal(response.status, 503);
      assert.equal(await errorCode(response), "admin_reports_off");
    }
  });

  it("sums prompt + completion over whole UTC days, keeps all-row and non-admin totals apart, ranks top accounts and labels them", async () => {
    const { person, internal, row, get } = await fixture();
    person(100, "alice");
    person(200, "bob", "admin");
    person(300, "svc-bot@example.test", "test", "blocked");
    person(400, "agent@synthetic.dl.new");
    internal(400, "agents");
    // 27 Dec is before since (excluded). 100 has both an is_admin=0 and is_admin=1 row on 29 Dec.
    row("2026-12-27", 100, 9_000_000, 9_000_000);
    row("2026-12-28", 100, 1000, 100);
    row("2026-12-29", 100, 2000, 200);
    row("2026-12-29", 100, 7, 3, { admin: 1, requests: 2 });
    row("2026-12-30", 200, 500, 50, { requests: 3 });
    row("2026-12-30", 300, 300, 30, { admin: 1, requests: 4 });
    row("2027-01-01", 400, 4000, 400);
    row("2026-12-28", 500, 10, 5);
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json() as {
      source: string; basis: string; granularity: string; definition: string;
      since: number; until: number; sinceIso: string; untilIso: string; fetchedAt: string;
      fromDate: string; toDate: string; days: number; rowCap: number; windowRows: number;
      totals: { allRows: Record<string, number>; nonAdmin: Record<string, number> };
      topLimit: number;
      top: Array<{ rank: number; accountId: string; login: string | null; labels: string[]; requests: number; promptTokens: number; completionTokens: number; realTokens: number; shareOfAllRealTokens: number }>;
    };
    assert.deepEqual(
      { ...body, top: undefined },
      {
        source: "person_daily", basis: "retained_daily_rollup", granularity: "utc_day",
        definition: "real_tokens_prompt_plus_completion",
        since: SINCE, until: AT, sinceIso: "2026-12-28T00:00:00.000Z", untilIso: new Date(AT).toISOString(),
        fetchedAt: new Date(AT).toISOString(), fromDate: "2026-12-28", toDate: "2027-01-01", days: 5,
        rowCap: ACCOUNT_TOKENS_MAX_ROWS, windowRows: 7,
        totals: {
          allRows: { accounts: 5, requests: 13, promptTokens: 7817, completionTokens: 788, realTokens: 8605 },
          nonAdmin: { accounts: 4, requests: 7, promptTokens: 7510, completionTokens: 755, realTokens: 8265 },
        },
        topLimit: 5, top: undefined,
      },
    );
    // 100: 3300 real (both admin variants); 400: 4400 real; 200: 550; 300: 330; 500: 15.
    assert.deepEqual(body.top, [
      { rank: 1, accountId: accountIdOf(400), login: "agent@synthetic.dl.new", labels: ["internal_service", "synthetic"], requests: 1, promptTokens: 4000, completionTokens: 400, realTokens: 4400, shareOfAllRealTokens: 0.5113 },
      { rank: 2, accountId: accountIdOf(100), login: "alice", labels: ["admin"], requests: 4, promptTokens: 3007, completionTokens: 303, realTokens: 3310, shareOfAllRealTokens: 0.3847 },
      { rank: 3, accountId: accountIdOf(200), login: "bob", labels: ["admin"], requests: 3, promptTokens: 500, completionTokens: 50, realTokens: 550, shareOfAllRealTokens: 0.0639 },
      { rank: 4, accountId: accountIdOf(300), login: "svc-bot@example.test", labels: ["admin", "blocked"], requests: 4, promptTokens: 300, completionTokens: 30, realTokens: 330, shareOfAllRealTokens: 0.0383 },
      { rank: 5, accountId: accountIdOf(500), login: null, labels: ["unlisted"], requests: 1, promptTokens: 10, completionTokens: 5, realTokens: 15, shareOfAllRealTokens: 0.0017 },
    ]);
  });

  it("orders ties by github_id, honours limit, and treats an empty window as zeros", async () => {
    const { row, get } = await fixture();
    row("2026-12-29", 900, 5, 5);
    row("2026-12-29", 300, 5, 5);
    row("2026-12-29", 600, 5, 5);
    const response = await get(QUERY + "&limit=2");
    assert.equal(response.status, 200);
    const body = await response.json() as { topLimit: number; top: Array<{ accountId: string; rank: number }>; totals: { allRows: { accounts: number } } };
    assert.equal(body.topLimit, 2);
    assert.deepEqual(body.top.map((entry) => [entry.rank, entry.accountId]), [[1, accountIdOf(300)], [2, accountIdOf(600)]]);
    assert.equal(body.totals.allRows.accounts, 3);
    const week = await get(`since=${dayOf("2026-12-26") * DAY_MS}&until=${AT}`);
    assert.equal(week.status, 200);
    const weekBody = await week.json() as { windowRows: number; days: number; toDate: string; top: Array<{ shareOfAllRealTokens: number }>; totals: { allRows: { accounts: number; realTokens: number }; nonAdmin: { accounts: number; realTokens: number } } };
    assert.equal(weekBody.windowRows, 3);
    assert.equal(weekBody.days, 7);
    assert.equal(weekBody.toDate, "2027-01-01");
    assert.equal(weekBody.top.length, 3);
    assert.equal(weekBody.top[0]!.shareOfAllRealTokens, 0.3333);
    assert.deepEqual(weekBody.totals.allRows, { accounts: 3, requests: 3, promptTokens: 15, completionTokens: 15, realTokens: 30 });
    const empty = await get(`since=${dayOf("2026-12-26") * DAY_MS}&until=${dayOf("2026-12-28") * DAY_MS}`);
    assert.equal(empty.status, 200);
    const emptyBody = await empty.json() as { windowRows: number; days: number; toDate: string; top: unknown[]; totals: { allRows: { accounts: number; realTokens: number }; nonAdmin: { accounts: number; realTokens: number } } };
    assert.equal(emptyBody.windowRows, 0);
    assert.equal(emptyBody.days, 2);
    assert.equal(emptyBody.toDate, "2026-12-27");
    assert.deepEqual(emptyBody.top, []);
    assert.deepEqual(emptyBody.totals.nonAdmin, { accounts: 0, requests: 0, promptTokens: 0, completionTokens: 0, realTokens: 0 });
  });

  it("rejects sub-day historical cutoffs and accepts today's in-progress day or a UTC day boundary", async () => {
    const { get } = await fixture();
    // until inside today (1 Jan) is allowed; today's rows are included as of the read.
    assert.equal((await get(`since=${SINCE}&until=${dayOf("2027-01-01") * DAY_MS + 1}`)).status, 200);
    // until at a completed day's boundary ends the window there (half-open).
    const boundary = await get(`since=${SINCE}&until=${dayOf("2027-01-01") * DAY_MS}`);
    assert.equal(boundary.status, 200);
    const body = await boundary.json() as { fromDate: string; toDate: string; days: number };
    assert.deepEqual([body.fromDate, body.toDate, body.days], ["2026-12-28", "2026-12-31", 4]);
    // until mid-day on a completed UTC day is a sub-day historical cutoff: rejected.
    const subDay = await get(`since=${SINCE}&until=${dayOf("2026-12-30") * DAY_MS + 12 * 3_600_000}`);
    assert.equal(subDay.status, 400);
    assert.equal(await errorCode(subDay), "invalid_request");
  });

  it("rejects invalid parameters before calling the source", async () => {
    const { service, cookie, get } = await fixture();
    let reads = 0;
    service.directory().accountTokenTotals = async () => { reads++; throw new Error("must validate before source read"); };
    const invalid = [
      "", `since=${SINCE}`, `until=${AT}`, `since=${SINCE}&until=${AT}&since=${SINCE}`, `since=${SINCE}&until=${AT}&until=${AT}`,
      QUERY + "&sql=SELECT", QUERY + "&limit=", QUERY + "&limit=0", QUERY + "&limit=51", QUERY + "&limit=1.5", QUERY + "&limit=-1", QUERY + "&limit=05", QUERY + "&limit=1&limit=2",
      `since=${SINCE}&until=${SINCE}`, `since=${SINCE}&until=${SINCE - 1}`,
      `since=${SINCE + 1000}&until=${AT}`, // since not a UTC day boundary
      `since=-${SINCE}&until=${AT}`, `since=${SINCE}&until=${AT}%0A`, `since=${SINCE}.0&until=${AT}`, `since=${SINCE}&until=${AT}+1`,
      `since=${dayOf("2026-12-25") * DAY_MS}&until=${AT}`, // 8 UTC days
      `since=${SINCE}&until=${AT + 3_600_000}`, // future
      `since=${SINCE}&until=${dayOf("2026-12-31") * DAY_MS + 1000}`, // historical sub-day cutoff
      `since=${dayOf("2027-01-02") * DAY_MS}&until=${dayOf("2027-01-03") * DAY_MS}`, // future window
    ];
    for (const query of invalid) {
      const response = await get(query);
      assert.equal(response.status, 400, query);
      assert.equal(await errorCode(response), "invalid_request", query);
      service.clock.now += 1100;
    }
    assert.equal((await service.request("POST", PATH + "?" + QUERY, { headers: { cookie, origin: "https://free.test" } })).status, 405);
    assert.equal(reads, 0);
  });

  it("accepts exactly 7 UTC days and the limit bounds 1..50", async () => {
    const now = AT;
    const since = dayOf("2026-12-26") * DAY_MS;
    assert.ok(parseAccountTokens(new URLSearchParams(`since=${since}&until=${now}`), now));
    assert.ok(parseAccountTokens(new URLSearchParams(`since=${SINCE}&until=${now}&limit=1`), now));
    assert.ok(parseAccountTokens(new URLSearchParams(`since=${SINCE}&until=${now}&limit=50`), now));
    assert.equal(parseAccountTokens(new URLSearchParams(`since=${dayOf("2026-12-25") * DAY_MS}&until=${now}`), now), undefined);
    // At exactly the next UTC midnight of an in-progress day, until is a boundary: the window ends before the new day.
    const justAfterMidnight = Date.parse("2027-01-01T00:00:00.001Z");
    const parsed = parseAccountTokens(new URLSearchParams(`since=${SINCE}&until=${justAfterMidnight}`), justAfterMidnight);
    assert.deepEqual(parsed, { since: SINCE, until: justAfterMidnight, dayFrom: dayOf("2026-12-28"), dayUntil: dayOf("2027-01-02"), limit: 5 });
  });

  it("refuses a window above the source-row cap before aggregating", async () => {
    const { service, state, sql, get } = await fixture();
    const day = dayOf("2026-12-30");
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors)
       SELECT ?, i, 0, 1, 10, 0, 5, 0, 0, 0 FROM n`,
      ACCOUNT_TOKENS_MAX_ROWS + 1, day,
    );
    await state.settle();
    const queries: string[] = [];
    const original = service.directory().accountTokenTotals.bind(service.directory());
    service.directory().accountTokenTotals = async (...args: Parameters<typeof original>) => {
      service.directory().accountTokenTotals = original;
      const exec = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => { queries.push(query); return exec(query, ...bindings); }) as typeof sql.exec;
      try { return await original(...args); } finally { sql.exec = exec; }
    };
    const response = await get();
    assert.equal(response.status, 413);
    assert.equal(await errorCode(response), "window_too_large");
    assert.deepEqual(queries, [ACCOUNT_TOKENS_ROWS_SQL]);
    // Exactly at the cap is still served.
    sql.exec("DELETE FROM person_daily WHERE day = ? AND github_id = ?", day, ACCOUNT_TOKENS_MAX_ROWS + 1);
    sql.exec("UPDATE person_daily SET prompt_tokens = 1 WHERE day = ?", day);
    const atCap = await get();
    assert.equal(atCap.status, 200);
    const body = await atCap.json() as { windowRows: number };
    assert.equal(body.windowRows, ACCOUNT_TOKENS_MAX_ROWS);
  });

  it("performs only SELECTs on the source, without writes, alarms, account fanout or enqueue", async () => {
    const { service, state, sql, person, row, get } = await fixture();
    person(100, "alice");
    row("2026-12-28", 100, 1000, 100);
    await get(); // warm the normal runtime/auth reads before locking Directory storage
    const alarm = state.alarm;
    const accounts = service.namespaces.ACCOUNT!.instances.size;
    const changes = sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    const exec = sql.exec.bind(sql);
    const queries: string[] = [];
    const original = service.directory().accountTokenTotals.bind(service.directory());
    service.directory().accountTokenTotals = async (...args: Parameters<typeof original>) => {
      service.directory().accountTokenTotals = original;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        queries.push(query);
        assert.match(query, /^SELECT /);
        return exec(query, ...bindings);
      }) as typeof sql.exec;
      try { return await original(...args); } finally { sql.exec = exec; }
    };
    sql.exec("PRAGMA query_only = ON");
    try {
      const response = await get();
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(queries, [ACCOUNT_TOKENS_ROWS_SQL, ACCOUNT_TOKENS_TOTALS_SQL, ACCOUNT_TOKENS_TOP_SQL, ACCOUNT_TOKENS_PEOPLE_SQL, ACCOUNT_TOKENS_INTERNAL_SQL]);
      assert.equal(sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n, changes);
      assert.equal(state.alarm, alarm);
      assert.equal(service.namespaces.ACCOUNT!.instances.size, accounts);
      assert.deepEqual(service.calls.stripe, []);
      assert.deepEqual(service.calls.posthog, []);
    } finally { sql.exec("PRAGMA query_only = OFF"); }
  });

  it("propagates failed source reads rather than reporting zero", async () => {
    const { service, sql, row } = await fixture();
    row("2026-12-28", 100, 1000, 100);
    const input = parseAccountTokens(new URLSearchParams(QUERY), AT)!;
    assert.ok(input);
    const exec = sql.exec.bind(sql);
    for (const failedQuery of [ACCOUNT_TOKENS_ROWS_SQL, ACCOUNT_TOKENS_TOTALS_SQL, ACCOUNT_TOKENS_TOP_SQL, ACCOUNT_TOKENS_PEOPLE_SQL, ACCOUNT_TOKENS_INTERNAL_SQL]) {
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (query === failedQuery) throw new Error("synthetic read failure");
        return exec(query, ...bindings);
      }) as typeof sql.exec;
      try {
        await assert.rejects(service.directory().accountTokenTotals(input, [ADMIN_ID], AT), /synthetic read failure/);
      } finally { sql.exec = exec; }
    }
  });

  it("keeps the existing per-session admin rate limiter", async () => {
    const { get } = await fixture();
    let limited = false;
    for (let i = 0; i < 61; i++) {
      const response = await get();
      if (response.status === 429) { limited = true; break; }
      assert.equal(response.status, 200);
    }
    assert.ok(limited, "ordinary admin rate limit must apply");
  });
});
