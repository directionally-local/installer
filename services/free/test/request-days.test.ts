import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createInvite, createService, errorCode } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { accountIdOf } from "../src/accounts.js";
import { parseRequestDays, REQUEST_DAYS_SQL, REQUEST_DAYS_COVERAGE_SQL, REQUEST_DAYS_SUBSCRIPTION_SQL } from "../src/request-days.js";
import { DAY_MS } from "../src/week.js";

const PATH = "/v1/admin/analytics/request-days";
const RANGE = "from=2026-12-21&to=2027-01-01";
const ACCOUNT = 100;
const QUERY = "account=" + accountIdOf(ACCOUNT) + "&" + RANGE;
const AT = Date.parse("2027-01-01T12:34:56Z");
const ADMITTED_AT = Date.parse("2026-11-01T10:00:00Z");
const dayOf = (date: string) => Date.parse(date + "T00:00:00Z") / DAY_MS;

async function fixture(now = AT) {
  const service = await createService();
  service.clock.now = now;
  const cookie = await adminCookie(service);
  service.directory();
  const state = service.namespaces.DIRECTORY!.instances.get("directory")!.state;
  await state.settle();
  const sql = state.storage.sql;
  for (const id of [ACCOUNT, 200]) {
    sql.exec("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, 'active', ?, 'test')", id, "synthetic" + id, ADMITTED_AT);
  }
  const get = (query = QUERY) => service.request("GET", PATH + "?" + query, { headers: { cookie } });
  const row = (date: string, requests: number, account = ACCOUNT, admin = 0) => sql.exec(
    "INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, 0)",
    dayOf(date), account, admin, requests,
  );
  let checkout = 0;
  const claim = (subscription: string, account: number | null) => sql.exec(
    "INSERT INTO paid_checkouts (session_id, plan, subscription_id, paid_at, claimed_by) VALUES (?, 'fast60', ?, ?, ?)",
    "cs_synthetic" + ++checkout, subscription, now, account,
  );
  return { service, cookie, state, sql, get, row, claim };
}

describe("ENG-1270 bounded daily request counts", () => {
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

  it("uses exact UTC half-open bounds, sums admin variants, and proves covered missing days are zero", async () => {
    const { row, get } = await fixture();
    row("2026-12-20", 9000);
    row("2026-12-21", 2);
    row("2026-12-21", 3, ACCOUNT, 1);
    row("2026-12-22", 0);
    row("2026-12-31", 7);
    row("2027-01-01", 8000);
    row("2026-12-21", 7000, 200);
    row("2026-12-23", 6000, 200);
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      source: "person_daily", accountId: accountIdOf(ACCOUNT), from: "2026-12-21", to: "2027-01-01",
      fetchedAt: new Date(AT).toISOString(), definition: "request_attempts", coverage: "retained_daily_rollup",
      coverageFrom: "2026-12-20", admittedAt: new Date(ADMITTED_AT).toISOString(),
      days: Array.from({ length: 11 }, (_, offset) => {
        const date = new Date((dayOf("2026-12-21") + offset) * DAY_MS).toISOString().slice(0, 10);
        const requests = offset === 0 ? 5 : offset === 10 ? 7 : 0;
        return { date, requests, status: "observed" };
      }),
      knownRequests: 12, unknownDays: 0,
    });
  });

  it("returns unknown days with null coverage when the rollup is entirely empty, and 404 for an unknown person", async () => {
    const { get } = await fixture();
    const response = await get();
    assert.equal(response.status, 200);
    const body = await response.json() as { coverageFrom: string | null; admittedAt: string; days: Array<{ requests: number | null; status: string }>; knownRequests: number; unknownDays: number };
    assert.equal(body.coverageFrom, null);
    assert.equal(body.admittedAt, new Date(ADMITTED_AT).toISOString());
    assert.equal(body.days.length, 11);
    assert.ok(body.days.every((day) => day.requests === null && day.status === "unknown"));
    assert.equal(body.knownRequests, 0);
    assert.equal(body.unknownDays, 11);
    assert.equal((await get("account=acct_zzz&" + RANGE)).status, 404);
  });

  it("uses global coverage from another account before the requested range to prove missing days are zero", async () => {
    const { row, get } = await fixture();
    row("2026-12-20", 10, 200);
    const response = await get();
    assert.equal(response.status, 200);
    const body = await response.json() as { coverageFrom: string; days: Array<{ requests: number; status: string }>; knownRequests: number; unknownDays: number };
    assert.equal(body.coverageFrom, "2026-12-20");
    assert.equal(body.days.length, 11);
    assert.ok(body.days.every((day) => day.requests === 0 && day.status === "observed"));
    assert.equal(body.knownRequests, 0);
    assert.equal(body.unknownDays, 0);
  });

  it("keeps days before global coverage unknown, even before account admission", async () => {
    const { sql, row, get } = await fixture();
    sql.exec("UPDATE people SET admitted_at = ? WHERE github_id = ?", Date.parse("2026-12-25T12:00:00Z"), ACCOUNT);
    row("2026-12-23", 10, 200);
    const response = await get("account=acct_2s&from=2026-12-21&to=2026-12-25");
    assert.equal(response.status, 200);
    const body = await response.json() as { coverageFrom: string; days: unknown[]; knownRequests: number; unknownDays: number };
    assert.equal(body.coverageFrom, "2026-12-23");
    assert.deepEqual(body.days, [
      { date: "2026-12-21", requests: null, status: "unknown" },
      { date: "2026-12-22", requests: null, status: "unknown" },
      { date: "2026-12-23", requests: 0, status: "before_account" },
      { date: "2026-12-24", requests: 0, status: "before_account" },
    ]);
    assert.equal(body.knownRequests, 0);
    assert.equal(body.unknownDays, 2);
  });

  it("uses the UTC admission day for before_account zeros, with actual observed evidence taking precedence", async () => {
    const { sql, row, get } = await fixture();
    const admittedAt = "2026-12-24T23:59:59.999Z";
    sql.exec("UPDATE people SET admitted_at = ? WHERE github_id = ?", Date.parse(admittedAt), ACCOUNT);
    row("2026-12-20", 10, 200);
    row("2026-12-21", 4); // Real activity can predate the recorded admission timestamp.
    row("2026-12-22", 0); // Even an explicit zero row remains observed before admission.
    const response = await get("account=acct_2s&from=2026-12-21&to=2026-12-26");
    assert.equal(response.status, 200);
    const body = await response.json() as { coverageFrom: string; admittedAt: string; days: unknown[]; knownRequests: number; unknownDays: number };
    assert.equal(body.coverageFrom, "2026-12-20");
    assert.equal(body.admittedAt, admittedAt);
    assert.deepEqual(body.days, [
      { date: "2026-12-21", requests: 4, status: "observed" },
      { date: "2026-12-22", requests: 0, status: "observed" },
      { date: "2026-12-23", requests: 0, status: "before_account" },
      { date: "2026-12-24", requests: 0, status: "observed" },
      { date: "2026-12-25", requests: 0, status: "observed" },
    ]);
    assert.equal(body.knownRequests, 4);
    assert.equal(body.unknownDays, 0);
  });

  it("resolves only indexed checkout claims, ignoring nulls and duplicate claims, rejecting ambiguity", async () => {
    const { service, claim, row, get } = await fixture();
    const bySub = (sub: string) => get("subscription=" + sub + "&" + RANGE);
    assert.equal((await bySub("sub_missing")).status, 404);
    claim("sub_unclaimed", null);
    assert.equal((await bySub("sub_unclaimed")).status, 404);
    claim("sub_mapped", null);
    claim("sub_mapped", ACCOUNT);
    claim("sub_mapped", ACCOUNT);
    claim("sub_unrelated", 200);
    row("2026-12-21", 9);
    const mapped = await bySub("sub_mapped");
    assert.equal(mapped.status, 200);
    assert.deepEqual(await mapped.json(), await (await get()).json());
    claim("sub_mapped", 200);
    const ambiguous = await bySub("sub_mapped");
    assert.equal(ambiguous.status, 409);
    assert.equal(await errorCode(ambiguous), "ambiguous_subscription");
    claim("sub_deleted", 999);
    assert.equal((await bySub("sub_deleted")).status, 404);
    assert.deepEqual(service.calls.stripe, []);
    assert.deepEqual(service.calls.posthog, []);
  });

  it("rejects invalid parameters before calling the source", async () => {
    const { service, cookie, get } = await fixture();
    let reads = 0;
    service.directory().requestDays = async () => { reads++; throw new Error("must validate before source read"); };
    const invalid = [
      "", RANGE, "account=acct_2s", "account=acct_2s&from=2026-12-21", "account=acct_2s&to=2027-01-01",
      "account=acct_2s&subscription=sub_test&" + RANGE,
      "account=acct_2s&account=acct_2s&" + RANGE,
      "subscription=sub_test&subscription=sub_test&" + RANGE,
      QUERY + "&from=2026-12-21", QUERY + "&to=2027-01-01", QUERY + "&sql=SELECT",
      ...["", "100", "acct_", "acct_0", "acct_02s", "acct_2S", "acct_2s!", "acct_zzzzzzzzzzzz", "acct_99999999999", "acct_2s%20", "acct_2s%0A"].map((id) => "account=" + id + "&" + RANGE),
      ...["", "sub_", "other_test", "sub_test%20", "sub_test%0A", "sub_test%0D", "sub_a-b", "sub_" + "a".repeat(256)].map((id) => "subscription=" + id + "&" + RANGE),
      ...["2026-12-1", "2026-13-01", "2026-12-32", "2026-02-29", "2026-12-21T00:00:00Z", "2026-12-21%20", "2026-12-21%0A", "2026-12-21%0D", "2026-00-01", "2026-12-00"].map((date) => "account=acct_2s&from=" + date + "&to=2027-01-01"),
      "account=acct_2s&from=2026-12-21&to=2026-12-31T23:59:59Z",
      "account=acct_2s&from=2026-12-21&to=2027-01-01%0A",
      "account=acct_2s&from=2026-12-21&to=2026-12-21",
      "account=acct_2s&from=2026-12-22&to=2026-12-21",
      "account=acct_2s&from=2026-11-30&to=2027-01-01", // 32 days
      "account=acct_2s&from=2026-11-26&to=2026-11-27", // older than 35 UTC days
      "account=acct_2s&from=2026-12-21&to=2027-01-02", // includes unfinished current day
      "account=acct_2s&from=2027-01-02&to=2027-01-03", // future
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

  it("accepts real leap days, exactly 31 days, the 35-day floor, and to=today even just after midnight", async () => {
    const { get } = await fixture(Date.parse("2028-03-01T00:00:00.001Z"));
    const response = await get("account=acct_2s&from=2028-02-29&to=2028-03-01");
    assert.equal(response.status, 200);
    const body = await response.json() as { days: Array<{ date: string }> };
    assert.deepEqual(body.days.map((day) => day.date), ["2028-02-29"]);
    for (const query of ["from=2026-12-01&to=2027-01-01", "from=2026-11-27&to=2026-11-28"]) {
      assert.ok(parseRequestDays(new URLSearchParams("account=acct_2s&" + query), AT));
    }
    assert.equal(parseRequestDays(new URLSearchParams("account=acct_2s&from=2028-02-30&to=2028-03-01"), Date.parse("2028-03-01")), undefined);
    assert.equal(parseRequestDays(new URLSearchParams(QUERY), Date.parse("2026-12-31T23:59:59.999Z")), undefined);
    assert.ok(parseRequestDays(new URLSearchParams(QUERY), Date.parse("2027-01-01T00:00:00Z")));
  });

  it("reads all 62 admin-variant rows in a maximum window, using the existing bounded indexes", async () => {
    const { sql, row, get } = await fixture();
    for (let i = 0; i < 31; i++) {
      const date = new Date((dayOf("2026-12-01") + i) * DAY_MS).toISOString().slice(0, 10);
      row(date, 1);
      row(date, 2, ACCOUNT, 1);
    }
    const response = await get("account=acct_2s&from=2026-12-01&to=2027-01-01");
    assert.equal(response.status, 200);
    const body = await response.json() as { knownRequests: number; unknownDays: number; days: Array<{ requests: number }> };
    assert.equal(body.knownRequests, 93);
    assert.equal(body.unknownDays, 0);
    assert.equal(body.days.length, 31);
    assert.ok(body.days.every((day) => day.requests === 3));
    const sourcePlan = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN " + REQUEST_DAYS_SQL, ACCOUNT, dayOf("2026-12-01"), dayOf("2027-01-01")).toArray();
    assert.ok(sourcePlan.some((row) => /SEARCH person_daily USING INDEX person_daily_person .*github_id=.*day>.*day</.test(row.detail)), JSON.stringify(sourcePlan));
    assert.ok(sourcePlan.every((row) => !/SCAN person_daily/.test(row.detail)), JSON.stringify(sourcePlan));
    const coveragePlan = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN " + REQUEST_DAYS_COVERAGE_SQL).toArray();
    assert.ok(coveragePlan.some((row) => /SEARCH person_daily USING PRIMARY KEY/.test(row.detail)), JSON.stringify(coveragePlan));
    assert.ok(coveragePlan.every((row) => !/SCAN person_daily/.test(row.detail)), JSON.stringify(coveragePlan));
    const subPlan = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN " + REQUEST_DAYS_SUBSCRIPTION_SQL, "sub_test").toArray();
    assert.ok(subPlan.some((row) => /SEARCH paid_checkouts USING INDEX paid_checkouts_subscription/.test(row.detail)), JSON.stringify(subPlan));
    assert.ok(subPlan.every((row) => !/SCAN paid_checkouts/.test(row.detail)), JSON.stringify(subPlan));
  });

  it("performs only SELECTs on the source, without writes, alarms, account fanout or enqueue", async () => {
    const { service, state, sql, claim, row, get } = await fixture();
    claim("sub_readonly", ACCOUNT);
    row("2026-12-21", 4);
    await get(); // warm the normal runtime/auth reads before locking Directory storage
    const alarm = state.alarm;
    const accounts = service.namespaces.ACCOUNT!.instances.size;
    const changes = sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    const exec = sql.exec.bind(sql);
    const queries: string[] = [];
    const original = service.directory().requestDays.bind(service.directory());
    service.directory().requestDays = async (...args: Parameters<typeof original>) => {
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        queries.push(query);
        assert.match(query, /^SELECT /);
        return exec(query, ...bindings);
      }) as typeof sql.exec;
      try { return await original(...args); }
      finally { sql.exec = exec; }
    };
    sql.exec("PRAGMA query_only = ON");
    try {
      const response = await get("subscription=sub_readonly&" + RANGE);
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(queries, [REQUEST_DAYS_SUBSCRIPTION_SQL, "SELECT github_id, admitted_at FROM people WHERE github_id = ?", REQUEST_DAYS_COVERAGE_SQL, REQUEST_DAYS_SQL]);
      assert.equal(queries.filter((query) => query === REQUEST_DAYS_COVERAGE_SQL).length, 1);
      assert.equal(sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n, changes);
      assert.equal(state.alarm, alarm);
      assert.equal(service.namespaces.ACCOUNT!.instances.size, accounts);
      assert.deepEqual(service.calls.stripe, []);
      assert.deepEqual(service.calls.posthog, []);
    } finally { sql.exec("PRAGMA query_only = OFF"); }
  });

  it("propagates failed selector, person, coverage and range reads rather than reporting zero", async () => {
    const { service, sql, claim, row } = await fixture();
    claim("sub_readfailure", ACCOUNT);
    row("2026-12-20", 10, 200);
    const input = parseRequestDays(new URLSearchParams("subscription=sub_readfailure&" + RANGE), AT)!;
    assert.ok(input);
    const exec = sql.exec.bind(sql);
    for (const failedQuery of [REQUEST_DAYS_SUBSCRIPTION_SQL, "SELECT github_id, admitted_at FROM people WHERE github_id = ?", REQUEST_DAYS_COVERAGE_SQL, REQUEST_DAYS_SQL]) {
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (query === failedQuery) throw new Error("synthetic read failure");
        return exec(query, ...bindings);
      }) as typeof sql.exec;
      try {
        await assert.rejects(service.directory().requestDays(input, AT), /synthetic read failure/);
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
