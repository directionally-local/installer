import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, approveTerminal, authorize, completion, createService, FakeState, finishGitHub, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, PRICES, webhook, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { countCopyMethods, freeCapacityFullByDay, FUNNEL_EVENT_SCHEMA, FUNNEL_PROPS_MAX_BYTES, funnelJoins, funnelReport, recordFunnelEvent, refusalRows, type FunnelEvent, type FunnelProps } from "../src/funnel-events.js";
import { parseAccountId } from "../src/accounts.js";
import { INTERNAL_ACCOUNT_SCHEMA } from "../src/internal-accounts.js";
import { adminCookie } from "./admin-web.js";

/**
 * The funnel (funnel-events.ts): one idempotent row per step, allowlisted props only, and the
 * counts GET /admin/funnel reads back. The end-to-end cases drive the Worker: a Free plan
 * refusal (once per GitHub id a day), a sign-up, its key and its first request.
 */

const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };

function funnelState(): FakeState {
  const state = new FakeState("funnel");
  for (const statement of FUNNEL_EVENT_SCHEMA) state.storage.sql.exec(statement);
  for (const statement of INTERNAL_ACCOUNT_SCHEMA) state.storage.sql.exec(statement);
  return state;
}

function propsOf(state: FakeState, id: string): string | null | undefined {
  return state.storage.sql.exec<{ props: string | null }>("SELECT props FROM funnel_events WHERE id = ?", id).toArray()[0]?.props;
}

type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined } };
/** The Directory's SQL, for asserting the row's id and props exactly. */
const directoryDb = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

async function adminToken(service: Service): Promise<string> {
  return (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

type GithubUser = { id: number; login: string; email?: string; createdAt?: string; publicRepos?: number };

async function github(service: Service, user: GithubUser, page = "/signin", extra: Record<string, unknown> = {}) {
  const fragment = await githubRoundTrip(service, user, `https://dl.new${page}`);
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

async function funnel(service: Service, query = ""): Promise<any> {
  const response = await service.request("GET", `/admin/funnel${query}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function copies(service: Service, query = ""): Promise<any> {
  const response = await service.request("GET", `/admin/funnel/copies${query}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

describe("funnel-events: the rows", () => {
  it("keeps one row per id: a retry returns false and writes nothing", () => {
    const state = funnelState();
    assert.equal(recordFunnelEvent(state.storage.sql, { id: "one", at: 1, event: "signin_finished" }), true);
    assert.equal(recordFunnelEvent(state.storage.sql, { id: "one", at: 2, event: "signin_finished" }), false);
    assert.equal(state.storage.sql.exec("SELECT id FROM funnel_events").toArray().length, 1);
  });

  it("fills in the account a later call knows, and never replaces one", () => {
    const state = funnelState();
    recordFunnelEvent(state.storage.sql, { id: "checkout", at: 1, event: "checkout_started", props: { plan: "plus" } });
    assert.equal(recordFunnelEvent(state.storage.sql, { id: "checkout", at: 2, event: "checkout_started", account: 42, props: { plan: "plus" } }), false);
    assert.equal(state.storage.sql.exec<{ account: number }>("SELECT account FROM funnel_events WHERE id = ?", "checkout").toArray()[0]!.account, 42);
    recordFunnelEvent(state.storage.sql, { id: "checkout", at: 3, event: "checkout_started", account: 43 });
    assert.equal(state.storage.sql.exec<{ account: number }>("SELECT account FROM funnel_events WHERE id = ?", "checkout").toArray()[0]!.account, 42);
  });

  it("keeps only allowlisted props, and drops props over the size limit while still writing the row", () => {
    const state = funnelState();
    const withEmail = { via: "trial", reason: "age", email: "someone@example.com" } as FunnelProps;
    assert.equal(recordFunnelEvent(state.storage.sql, { id: "props", at: 1, event: "free_refused", props: withEmail }), true);
    assert.deepEqual(JSON.parse(propsOf(state, "props")!), { via: "trial", reason: "age" });

    const big = "x".repeat(FUNNEL_PROPS_MAX_BYTES + 1);
    assert.equal(recordFunnelEvent(state.storage.sql, { id: "big", at: 2, event: "free_refused", props: { via: big } }), true);
    assert.equal(propsOf(state, "big"), null);
    assert.equal(state.storage.sql.exec("SELECT COUNT(*) AS n FROM funnel_events WHERE id = ?", "big").toArray()[0]?.n, 1);
  });

  it("names the signal check that refuses a Free plan sign-in", async () => {
    // trial-web.ts reaches the Worker's modules (cloudflare:workers), so load it after the harness's hooks.
    const { freePlanSignalReason } = await import("../src/trial-web.js");
    const config = { freePlanMinAccountAgeDays: 90 };
    assert.equal(freePlanSignalReason(undefined, config), "no_signals");
    assert.equal(freePlanSignalReason({ trial: true, level: "starter", batchFlagged: false, networkLimited: false, accountAgeDays: 400 }, config), "starter_level");
    assert.equal(freePlanSignalReason({ trial: true, level: "full", batchFlagged: true, networkLimited: false, accountAgeDays: 400 }, config), "batch");
    assert.equal(freePlanSignalReason({ trial: true, level: "full", batchFlagged: false, networkLimited: true, accountAgeDays: 400 }, config), "network");
    assert.equal(freePlanSignalReason({ trial: true, level: "full", batchFlagged: false, networkLimited: false, accountAgeDays: 10 }, config), "age");
    assert.equal(freePlanSignalReason({ trial: true, level: "full", batchFlagged: false, networkLimited: false }, config), "age");
    assert.equal(freePlanSignalReason({ trial: true, level: "full", batchFlagged: false, networkLimited: false, accountAgeDays: 400 }, config), null);
  });

  it("reads back which gate refused which GitHub id (ENG-561)", () => {
    const state = funnelState();
    recordFunnelEvent(state.storage.sql, { id: "refuse:1:2026-12-11", at: 1000, event: "free_refused", account: 1, props: { reason: "batch" } });
    recordFunnelEvent(state.storage.sql, { id: "refuse:2:2026-12-11", at: 2000, event: "free_refused", account: 2, props: { reason: "starter_level" } });
    // No account and no readable reason: still a row, so support sees the attempt rather than a gap.
    recordFunnelEvent(state.storage.sql, { id: "refuse:3:2026-12-11", at: 3000, event: "free_refused", props: { via: "trial" } });
    // Another event in the window is not a refusal.
    recordFunnelEvent(state.storage.sql, { id: "paid:9", at: 1500, event: "paid", account: 9 });

    assert.deepEqual(refusalRows(state.storage.sql, { since: 0, until: 5000 }), [
      { id: "refuse:3:2026-12-11", at: 3000, account: null, reason: null },
      { id: "refuse:2:2026-12-11", at: 2000, account: 2, reason: "starter_level" },
      { id: "refuse:1:2026-12-11", at: 1000, account: 1, reason: "batch" },
    ]);
    // One account, and the window still applies.
    assert.deepEqual(refusalRows(state.storage.sql, { since: 0, until: 5000, account: 1 }).map((row) => row.reason), ["batch"]);
    assert.deepEqual(refusalRows(state.storage.sql, { since: 0, until: 1500, account: 1 }), [{ id: "refuse:1:2026-12-11", at: 1000, account: 1, reason: "batch" }]);
    assert.deepEqual(refusalRows(state.storage.sql, { since: 4000, until: 5000 }), []);
  });

  it("counts install_copied rows by the copy button's method, and anything else as none", () => {    const rows = [{ props: '{"method":"curl"}' }, { props: '{"method":"npm"}' }, { props: '{"method":"bogus"}' }, { props: null }, { props: "not json" }, { props: "{}" }];
    assert.deepEqual(countCopyMethods(rows), { curl: 1, npm: 1, none: 4 });
  });

  it("counts per event and distinct accounts in the window, and lists the accounts created in it", () => {
    const state = funnelState();
    recordFunnelEvent(state.storage.sql, { id: "a-create", at: 1100, event: "account_created", account: 42, props: { via: "free_plan" } });
    recordFunnelEvent(state.storage.sql, { id: "a-key", at: 1200, event: "key_created", account: 42, props: { via: "tool" } });
    recordFunnelEvent(state.storage.sql, { id: "a-first", at: 1300, event: "first_request", account: 42, props: { tool: "claude-code" } });
    recordFunnelEvent(state.storage.sql, { id: "a-signin", at: 1400, event: "signin_finished", account: 42, props: { via: "open" } });
    recordFunnelEvent(state.storage.sql, { id: "b-create", at: 500, event: "account_created", account: 43, props: { via: "trial" } });

    const report = funnelReport(state.storage.sql, { since: 1000, until: 2000 });
    assert.deepEqual(report.events.account_created, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.key_created, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.first_request, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.signin_finished, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.free_refused, { count: 0, accounts: 0 });
    assert.deepEqual(report.newAccounts, [{ account: 42, createdAt: 1100, via: "free_plan", keys: 1, firstRequestAt: 1300, firstOkAt: null, tool: "claude-code", visitor: null, install: null }]);
  });

  it("leaves internal service accounts out of every count and the new accounts, and deletes nothing", () => {
    const state = funnelState();
    const seed = (id: string, at: number, event: FunnelEvent, account?: number) => recordFunnelEvent(state.storage.sql, { id, at, event, account });
    // A normal account and an internal one take the same steps; a web visit has no account at all.
    for (const account of [42, 7]) {
      seed(`create-${account}`, 1000 + account, "account_created", account);
      seed(`key-${account}`, 1100 + account, "key_created", account);
      seed(`first-${account}`, 1200 + account, "first_request", account);
    }
    seed("visit", 1300, "web_visit");
    state.storage.sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", 7, "internal test", 1000, ADMIN_ID);

    const report = funnelReport(state.storage.sql, { since: 0, until: 2000 });
    assert.deepEqual(report.events.account_created, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.key_created, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.first_request, { count: 1, accounts: 1 });
    // A row with no account is unaffected: the correlated match is never true for NULL.
    assert.deepEqual(report.events.web_visit, { count: 1, accounts: 0 });
    assert.deepEqual(report.newAccounts.map((entry) => entry.account), [42]);
    // Nothing is deleted: the internal account's rows are still there, only left out on read.
    assert.equal(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM funnel_events WHERE account = ?", 7).toArray()[0]!.n, 3);
  });

  it("computes each step's conversion from the previous step's distinct accounts", () => {
    const state = funnelState();
    const seed = (id: string, at: number, event: FunnelEvent, account?: number) => recordFunnelEvent(state.storage.sql, { id, at, event, account });
    for (const account of [1, 2, 3, 4]) seed(`install-${account}`, 100 + account, "install_finished", account);
    seed("install-1-again", 200, "install_finished", 1); // a second row for one account still counts once
    for (const account of [1, 2]) seed(`cli-${account}`, 300 + account, "cli_started", account);
    for (const account of [1, 2, 3]) seed(`signin-${account}`, 400 + account, "signin_finished", account);
    // No account_created rows: the next step has a zero-account denominator.
    for (const account of [1, 2]) seed(`key-${account}`, 500 + account, "key_created", account);
    for (const account of [1, 2]) seed(`checkout-${account}`, 550 + account, "checkout_started", account);
    seed("paid-1", 600, "paid", 1);
    for (const account of [1, 2, 3]) seed(`first-${account}`, 700 + account, "first_request", account);

    const report = funnelReport(state.storage.sql, { since: 0, until: 10_000 });
    assert.deepEqual(report.conversion, {
      // The funnel starts at the website (ENG-151): its two steps are anonymous (0 accounts), so
      // install_finished has no account denominator either; the dashboard reads each step's count.
      web_visit: null, // the first step has no previous step
      install_copied: null, // the previous step had 0 accounts
      install_finished: null, // the previous step had 0 accounts
      cli_started: 0.5, // 2 / 4
      signin_finished: 1.5, // 3 / 2
      account_created: 0, // 0 / 3
      key_created: null, // the previous step had 0 accounts
      first_request: 1.5, // 3 / 2
      checkout_started: 0.6667, // 2 / 3
      paid: 0.5, // 1 / 2
      limit_hit: 0, // 0 / 1
      topup_granted: null, // the previous step had 0 accounts
      cancelled: null,
      refunded: null,
      free_refused: null,
      selftest: null, // a branch event (ENG-166): its own count is what's read
      // Experiment A1's branch events: their own counts are what's read.
      a1_assigned: null,
      a1_sent: null,
      a1_skipped: null,
      // ENG-951's activation nudge branch events: their own counts are what's read.
      d1_assigned: null,
      d1_sent: null,
      d1_skipped: null,
      // Experiment C1's branch events: their own counts are what's read.
      c1_assigned: null,
      c1_sent: null,
      low_cache_check: null, // ENG-676: one row per account the rule evaluated
      r1_assigned: null, // a branch event (ENG-478): its own count is what's read
      r1_shown: null, // a branch event (ENG-478): its own count is what's read
      invite_shown: null, // a branch event (ENG-479): its own count is what's read
      // ENG-658's checkout steps: branch/diagnostic events, their own counts are what's read.
      checkout_clicked: null,
      checkout_redirected: null,
      // ENG-706's try keys: branch events on unclaimed keys, their own counts are what's read.
      try_issued: null,
      try_first_request: null,
      try_hit_cap: null,
      try_expired: null,
      try_claimed: null,
      try_refused: null, // ENG-723: one row per refused issue attempt, props.reason says why
      first_ok_request: null,
    });
  });
});

describe("funnel-events: the website's visit and install-command copy (ENG-151)", () => {
  const VISITOR = "3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e11";
  const row = (service: Service, id: string) => directoryDb(service).prepare("SELECT id, event, account, props FROM funnel_events WHERE id = ?").get(id);

  it("records one visit and one copy per visitor per UTC day, with only the allowlisted props", async () => {
    const service = await world();
    const visit = { visitorId: VISITOR, path: "/pricing", utm_source: "producthunt", utm_campaign: "launch", referrer: "https://www.producthunt.com/posts/dl-new?ref=x", variant: "b" };
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: visit, ip: "192.0.2.20" })).status, 204);
    // A reload or a second page load the same UTC day: still one row (the first one's props).
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: { ...visit, path: "/" }, ip: "192.0.2.20" })).status, 204);
    const copy = { visitorId: VISITOR, path: "/", variant: "b" };
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: copy, ip: "192.0.2.20" })).status, 204);
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: copy, ip: "192.0.2.20" })).status, 204);
    await service.settle(); // the rows are written after the response (c.background)

    const report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.web_visit, { count: 1, accounts: 0 });
    assert.deepEqual(report.events.install_copied, { count: 1, accounts: 0 });

    const day = Math.floor(service.clock.now / DAY);
    const visitRow = row(service, `visit:${VISITOR}:${day}`);
    assert.ok(visitRow, "one row under visit:<visitorId>:<utc-day>");
    assert.equal(visitRow!.event, "web_visit");
    assert.equal(visitRow!.account, null, "anonymous: no account is attached");
    // The page's path, only the tags' values, the referring host (not the URL) and the variant.
    assert.deepEqual(JSON.parse(String(visitRow!.props)), { path: "/pricing", utm_source: "producthunt", utm_campaign: "launch", referrer: "www.producthunt.com", variant: "b" });
    const copyRow = row(service, `copy:${VISITOR}:${day}`);
    assert.ok(copyRow, "one row under copy:<visitorId>:<utc-day>");
    assert.equal(copyRow!.event, "install_copied");
    assert.equal(copyRow!.account, null);
    assert.deepEqual(JSON.parse(String(copyRow!.props)), { path: "/", variant: "b" });
  });

  it("reports the curl, npm and none copy counts for a window, and each goes up by one", async () => {
    const service = await world();
    const now = service.clock.now;
    const window = `?since=${now - 60_000}&until=${now + 60_000}`;
    const before = await copies(service, window);
    assert.deepEqual({ since: before.since, until: before.until }, { since: now - 60_000, until: now + 60_000 });

    const post = (visitorId: string, method?: string) =>
      service.request("POST", "/v1/telemetry/install-copied", { body: { visitorId, path: "/", ...(method === undefined ? {} : { method }) }, ip: "192.0.2.26" });
    assert.equal((await post("11111111-1111-4111-8111-111111111111", "curl")).status, 204);
    assert.equal((await post("22222222-2222-4222-8222-222222222222", "npm")).status, 204);
    assert.equal((await post("33333333-3333-4333-8333-333333333333")).status, 204);
    await service.settle();

    const after = await copies(service, window);
    assert.equal(after.curl, before.curl + 1);
    assert.equal(after.npm, before.npm + 1);
    assert.equal(after.none, before.none + 1);
  });

  it("keeps the install method the copy button used: curl", async () => {
    const service = await world();
    const copy = { visitorId: VISITOR, path: "/", method: "curl" };
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: copy, ip: "192.0.2.23" })).status, 204);
    await service.settle();

    const copyRow = row(service, `copy:${VISITOR}:${Math.floor(service.clock.now / DAY)}`);
    assert.ok(copyRow, "one row under copy:<visitorId>:<utc-day>");
    assert.equal(copyRow!.event, "install_copied");
    assert.deepEqual(JSON.parse(String(copyRow!.props)), { path: "/", method: "curl" });
  });

  it("keeps the install method the copy button used: npm", async () => {
    const service = await world();
    const copy = { visitorId: VISITOR, path: "/", method: "npm" };
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: copy, ip: "192.0.2.24" })).status, 204);
    await service.settle();

    const copyRow = row(service, `copy:${VISITOR}:${Math.floor(service.clock.now / DAY)}`);
    assert.ok(copyRow, "one row under copy:<visitorId>:<utc-day>");
    assert.equal(copyRow!.event, "install_copied");
    assert.deepEqual(JSON.parse(String(copyRow!.props)), { path: "/", method: "npm" });
  });

  it("leaves out a method that isn't curl or npm instead of refusing the copy", async () => {
    const service = await world();
    const copy = { visitorId: VISITOR, path: "/", method: "wget" };
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: copy, ip: "192.0.2.25" })).status, 204);
    await service.settle();

    const copyRow = row(service, `copy:${VISITOR}:${Math.floor(service.clock.now / DAY)}`);
    assert.ok(copyRow, "the copy still counts");
    const props = JSON.parse(String(copyRow!.props));
    assert.deepEqual(props, { path: "/" });
    assert.equal("method" in props, false, "a bad method is left out, not stored");
  });

  it("counts again the next UTC day, and leaves out a bad optional field instead of the event", async () => {
    const service = await world();
    // Nothing here is a page path, a tag, a referring host or a variant; the email and login keys
    // aren't props at all. The visit still counts, with no props (so no PII).
    const bad = { visitorId: VISITOR, path: "/account", utm_source: "Product Hunt!", utm_campaign: "", referrer: "https://dl.new/signin?email=x@example.com", variant: "z", email: "someone@example.com", login: "someone" };
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: bad, ip: "192.0.2.21" })).status, 204);
    await service.settle();
    const day = Math.floor(service.clock.now / DAY);
    const first = row(service, `visit:${VISITOR}:${day}`);
    assert.ok(first);
    assert.equal(first!.props, null, "no path, tag, host or variant survived; no email or login either");
    assert.doesNotMatch(String(first!.props ?? ""), /someone|example\.com|account/i);

    // The same visitor the next UTC day is a new row.
    service.clock.now += DAY;
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: VISITOR, path: "/" }, ip: "192.0.2.21" })).status, 204);
    await service.settle();
    const report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.web_visit, { count: 2, accounts: 0 });
  });

  it("accepts the text/plain body navigator.sendBeacon sends, and refuses a missing visitor id or a GET", async () => {
    const service = await world();
    // sendBeacon(string) sends text/plain; the endpoint reads the text as JSON, so no preflight.
    const fetch = (service.handler as unknown as { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> }).fetch;
    const beacon = await fetch(new Request("https://free.test/v1/telemetry/install-copied", {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8", "cf-connecting-ip": "192.0.2.22" },
      body: JSON.stringify({ visitorId: VISITOR, path: "/" }),
    }), service.env, undefined);
    assert.equal(beacon.status, 204);
    await service.settle();
    assert.equal(row(service, `copy:${VISITOR}:${Math.floor(service.clock.now / DAY)}`)?.event, "install_copied");

    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: { path: "/" } })).status, 400);
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: { visitorId: "abc" } })).status, 400);
    assert.equal((await service.request("GET", "/v1/telemetry/visit")).status, 404);
    assert.equal((await service.request("GET", "/v1/telemetry/install-copied")).status, 404);
  });
});

describe("funnel-events: install to paid", () => {
  it("records every finished install report as its own row, and keeps a GET a 404", async () => {
    const service = await world();
    const body = { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.60.0", result: "ok", via: "run" };
    // The same body twice in the same minute from the same IP: two reports, two rows.
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body, ip: "192.0.2.10" })).status, 204);
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body, ip: "192.0.2.10" })).status, 204);
    const report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.install_finished, { count: 2, accounts: 0 });
    const rows = directoryDb(service).prepare("SELECT id, props FROM funnel_events WHERE event = 'install_finished'").all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(String(row.id), /^install:[0-9a-f-]{36}$/, "a random UUID per report, no device id");
      assert.deepEqual(JSON.parse(String(row.props)), { os: "linux", result: "ok" });
    }
    assert.notEqual(rows[0]!.id, rows[1]!.id, "two reports, two ids");
    // A browser or a scanner asking for the path is not an install report.
    assert.equal((await service.request("GET", "/v1/telemetry/install")).status, 404);
  });

  it("records a CLI sign-in start by its one-time code", async () => {
    const service = await world();
    const started = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl" } });
    assert.equal(started.status, 200, await started.clone().text());
    const { userCode } = (await started.json()) as { userCode: string };
    const row = directoryDb(service).prepare("SELECT account, props FROM funnel_events WHERE id = ?").get(`cli:${userCode}`);
    assert.ok(row, "one row under cli:<code>");
    assert.equal(row!.account, null, "the account is known only when the browser approves");
    assert.deepEqual(JSON.parse(String(row!.props)), { tool: "dl" });
    const report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.cli_started, { count: 1, accounts: 0 });
  });

  it("records the checkout, the first payment once and the cancellation once", async () => {
    const service = await world();
    const stripe = new FakeStripe(service);
    const session = await buy(service, stripe, "starter", "pay@example.com");
    let report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.checkout_started, { count: 1, accounts: 0 }, "bought signed out");
    const checkout = directoryDb(service).prepare("SELECT props FROM funnel_events WHERE id = ?").get(`checkout:${session.id}`);
    assert.deepEqual(JSON.parse(String(checkout!.props)), { plan: "starter" });

    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_pay_funnel");
    report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.paid, { count: 1, accounts: 0 }, "unclaimed at the webhook: no account yet");
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    const paid = directoryDb(service).prepare("SELECT props FROM funnel_events WHERE id = ?").get(`paid:${subscription.id}`);
    assert.deepEqual(JSON.parse(String(paid!.props)), { plan: "starter", amountCents: 700 });

    // Claiming, then a renewal: the same id, so the first payment stays one row.
    await emailSignIn(service, "pay@example.com", session.id);
    const invoice = {
      id: "in_renew_funnel",
      customer: session.customer,
      billing_reason: "subscription_cycle",
      total_excluding_tax: 700,
      parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
      lines: { data: [{ price: { id: PRICES.starter }, amount: 700, period: { end: subscription.current_period_end } }] },
    };
    assert.equal((await webhook(service, "invoice.paid", invoice, "evt_inv_funnel")).body.outcome, "plan_active");
    report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.paid, { count: 1, accounts: 1 });

    // A cancellation delivered twice: one row.
    const deleted = { ...stripe.subscriptionObject(subscription), status: "canceled" };
    await webhook(service, "customer.subscription.deleted", deleted, "evt_del_funnel_1");
    await webhook(service, "customer.subscription.deleted", deleted, "evt_del_funnel_2");
    report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.cancelled, { count: 1, accounts: 1 });
    assert.equal(directoryDb(service).prepare("SELECT COUNT(*) AS n FROM funnel_events WHERE id = ?").get(`cancel:${subscription.id}`)!.n, 1);
  });

  it("labels an unpaid web sign-up 'web' and a paid one 'paid'", async () => {
    const free = await world();
    await setConfig(free, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(free, { id: 8050, login: "labelfree", email: "labelfree@example.com", createdAt });
    assert.equal(joined.status, 200, await joined.clone().text());
    const freeAccount = parseAccountId(((await joined.json()) as any).account.accountId)!;
    assert.equal(directoryDb(free).prepare("SELECT admitted_via FROM people WHERE github_id = ?").get(freeAccount)!.admitted_via, "web");

    const paid = await world();
    const stripe = new FakeStripe(paid);
    const session = await buy(paid, stripe, "starter", "labelpaid@example.com");
    const signedIn = await emailSignIn(paid, "labelpaid@example.com", session.id);
    const paidAccount = parseAccountId(signedIn.account.accountId)!;
    assert.equal(directoryDb(paid).prepare("SELECT admitted_via FROM people WHERE github_id = ?").get(paidAccount)!.admitted_via, "paid");
  });

  it("records a limit refusal once per account, limit and UTC day", async () => {
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" });
    await setConfig(service, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(service, { id: 8060, login: "limit", email: "limit@example.com", createdAt });
    assert.equal(joined.status, 200, await joined.clone().text());
    const token = ((await joined.json()) as { token: string }).token;
    const made = await service.request("POST", "/web/api-keys", { token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const chat = () =>
      service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal((await chat()).status, 200);
    await service.settle();
    assert.equal((await chat()).status, 200);
    await service.settle();

    const refused = await chat();
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(((await refused.json()) as any).error.code, "free_plan_limit");
    let report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.limit_hit, { count: 1, accounts: 1 });
    // Again the same day: the id is the same, so still one.
    assert.equal((await chat()).status, 402);
    report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.limit_hit, { count: 1, accounts: 1 });
    // The next UTC day is a new row.
    service.clock.now += DAY;
    assert.equal((await chat()).status, 402);
    report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.limit_hit, { count: 2, accounts: 1 });
  });
});

describe("funnel-events: through the Worker", () => {
  it("records a Free plan refusal once per GitHub id a day", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on", freePlanMinAccountAgeDays: 365 });
    const young = { id: 8020, login: "young", email: "young@example.com", createdAt: "2026-05-01T00:00:00Z" };
    assert.equal((await github(service, young, "/trial", { trial: true })).status, 403);
    assert.equal((await github(service, young, "/trial", { trial: true })).status, 403);
    let report = await funnel(service);
    assert.deepEqual(report.events.free_refused, { count: 1, accounts: 1 });

    service.clock.now = NOW + DAY;
    assert.equal((await github(service, young, "/trial", { trial: true })).status, 403);
    report = await funnel(service);
    assert.deepEqual(report.events.free_refused, { count: 2, accounts: 1 });
  });

  it("reads which gate refused a GitHub id from GET /admin/funnel/refused (ENG-561)", async () => {
    const service = await world();
    // The account is Full on its own signals (200 days old, 3 repos) but the Free plan wants 365.
    await setConfig(service, { freePlan: "on", freePlanMinAccountAgeDays: 365 });
    const user = { id: 8040, login: "aged", email: "aged@example.com", createdAt: new Date(NOW - 200 * DAY).toISOString() };
    assert.equal((await github(service, user, "/trial", { trial: true })).status, 403);

    const refused = async (query: string, cookie?: string) => {
      const response = await service.request("GET", `/admin/funnel/refused${query}`, { headers: cookie ? { cookie } : {} });
      return { status: response.status, body: response.status === 200 ? ((await response.json()) as any) : undefined };
    };
    // Admin-only, like the rest of /admin/funnel.
    assert.equal((await refused("?since=0")).status, 401);
    const cookie = await adminCookie(service);
    const all = await refused("?since=0", cookie);
    assert.equal(all.status, 200);
    assert.equal(all.body.rows.length, 1);
    assert.equal(all.body.rows[0].account, 8040);
    assert.equal(all.body.rows[0].reason, "age", "the gate that fired, not the 90-day message they were shown");
    assert.equal((await refused("?since=0&account=8040", cookie)).body.rows.length, 1);
    assert.equal((await refused("?since=0&account=8041", cookie)).body.rows.length, 0);
    assert.equal((await refused("?since=0&account=nope", cookie)).status, 400);
  });

  it("records a Free plan sign-up, its key (once) and its first request", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const response = await github(service, { id: 8030, login: "funnel", email: "funnel@example.com", createdAt });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as any;
    const account = parseAccountId(body.account.accountId);
    assert.ok(account, body.account.accountId);

    const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    assert.match(key, /^dl_sk_/);

    const headers = { "user-agent": "claude-cli/2.1 (external, cli)" };
    const first = await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers });
    assert.equal(first.status, 200, await first.clone().text());

    const now = service.clock.now;
    const report = await funnel(service, `?since=${now - 60_000}&until=${now + 60_000}`);
    // The id is written in both app.ts and account-object.ts: one row proves the write is idempotent.
    assert.deepEqual(report.events.key_created, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.first_request, { count: 1, accounts: 1 });
    const row = report.newAccounts.find((entry: any) => entry.account === account);
    assert.ok(row, JSON.stringify(report.newAccounts));
    assert.equal(row.via, "free_plan");
    assert.equal(row.keys, 1);
    assert.ok(row.firstRequestAt);
    assert.equal(row.tool, "claude-code");

    const second = await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers });
    assert.equal(second.status, 200, await second.clone().text());
    const after = await funnel(service, `?since=${now - 60_000}&until=${now + 60_000}`);
    assert.deepEqual(after.events.first_request, { count: 1, accounts: 1 });
  });

  it("records a finished device sign-in and the account it admitted, and refuses a non-admin and a backwards window", async () => {
    const service = await world();
    const user = await service.signIn({ id: 8040, login: "notadmin" });
    const token = await adminToken(service);
    const forbidden = await service.request("GET", "/admin/funnel", { token: user.access_token });
    assert.equal(forbidden.status, 401, "ENG-410: a device-flow token is never an admin one");
    const bad = await service.request("GET", "/admin/funnel?since=200&until=100", { headers: { cookie: await adminCookie(service) } });
    assert.equal(bad.status, 400);

    // Two device sign-ins (the member's, the admin's) wrote two rows for two accounts, and the two
    // admitted accounts are listed with the way they came in.
    const response = await service.request("GET", "/admin/funnel", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200);
    const report = (await response.json()) as any;
    assert.deepEqual(report.events.signin_finished, { count: 2, accounts: 2 });
    assert.deepEqual(
      report.newAccounts.map((entry: any) => entry.via).sort(),
      ["admin", "open"],
    );
  });
});

describe("funnel-events: first successful request (ENG-890)", () => {
  it("writes first_ok_request once on the first status ok request, not on a failed or abandoned first attempt", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(service, { id: 8090, login: "okfirst", email: "okfirst@example.com", createdAt });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);
    const record = (at: number, status: string) =>
      service.directory().recordRequest({ githubId: account, isAdmin: false, at, model: MODEL, promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status, latencyMs: 100 });
    const until = NOW + 1_000_000;
    await record(NOW + 60_000, "abandoned");
    let report = await funnel(service, `?since=0&until=${until}`);
    assert.deepEqual(report.events.first_request, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.first_ok_request, { count: 0, accounts: 0 });
    let row = report.newAccounts.find((entry: any) => entry.account === account);
    assert.ok(row, JSON.stringify(report.newAccounts));
    assert.equal(row.firstRequestAt, NOW + 60_000);
    assert.equal(row.firstOkAt, null);
    await record(NOW + 120_000, "upstream_error");
    report = await funnel(service, `?since=0&until=${until}`);
    assert.deepEqual(report.events.first_ok_request, { count: 0, accounts: 0 });
    await record(NOW + 180_000, "ok");
    await record(NOW + 240_000, "ok");
    report = await funnel(service, `?since=0&until=${until}`);
    assert.deepEqual(report.events.first_request, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.first_ok_request, { count: 1, accounts: 1 });
    row = report.newAccounts.find((entry: any) => entry.account === account);
    assert.equal(row.firstRequestAt, NOW + 60_000, "the first attempt stays");
    assert.equal(row.firstOkAt, NOW + 180_000, "the first successful request has its own time");
    assert.equal(directoryDb(service).prepare("SELECT first_ok_at FROM people WHERE github_id = ?").get(account)!.first_ok_at, NOW + 180_000, "people.first_ok_at mirrors it");
  });
});

describe("funnel-events: the terminal sign-up funnel (ENG-889)", () => {
  const INSTALL_ID = "0123456789abcdef0123456789abcdef";
  const from = (service: Service, ip: string): Service["request"] => (method, path, options = {}) => service.request(method, path, { ...options, ip });

  it("joins a terminal install, its sign-in, the account, key and first request, and reports the step conversion", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    let report = await funnel(service, "?since=0");
    assert.deepEqual(report.terminal, { installs: 0, loginsStarted: 0, linked: 0, accounts: { new: 0, returning: 0 }, steps: { installed: 0, cliStarted: 0, accountCreated: 0, keyCreated: 0, firstRequest: 0, firstOk: 0 }, conversion: { cliStarted: null, accountCreated: null, keyCreated: null, firstRequest: null, firstOk: null } });
    // install.sh's count with its install id, then dl's sign-in start with the same id.
    const installBody = { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.92.0", result: "ok", via: "run", installId: INSTALL_ID };
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: installBody, ip: "192.0.2.10" })).status, 204);
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop", installId: INSTALL_ID } })).json()) as any;
    // Before approval: both rows exist and carry the install id, neither has an account.
    report = await funnel(service, "?since=0");
    assert.equal(report.terminal.installs, 1);
    assert.equal(report.terminal.loginsStarted, 1);
    assert.equal(report.terminal.linked, 0);
    const cliRow = directoryDb(service).prepare("SELECT account, install FROM funnel_events WHERE id = ?").get(`cli:${started.userCode}`);
    assert.equal(cliRow!.account, null);
    assert.equal(cliRow!.install, INSTALL_ID);
    const installRow = directoryDb(service).prepare("SELECT account, install FROM funnel_events WHERE event = 'install_finished'").get();
    assert.equal(installRow!.install, INSTALL_ID);
    assert.equal(installRow!.account, null);
    // The person signs up in the browser (Free plan, GitHub old enough) and approves the code.
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(service, { id: 8070, login: "fromterm", email: "fromterm@example.com", createdAt });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);
    const approved = await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token: signup.token, headers: DL });
    assert.equal(approved.status, 200, await approved.clone().text());
    // One account id on the install's row and on the sign-in row now.
    assert.equal(directoryDb(service).prepare("SELECT account FROM funnel_events WHERE event = 'install_finished'").get()!.account, account);
    assert.equal(directoryDb(service).prepare("SELECT account FROM funnel_events WHERE id = ?").get(`cli:${started.userCode}`)!.account, account);
    // dl polls its key (key_created), then makes its first request (first_request).
    const poll = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: started.loginId } });
    assert.equal(poll.status, 200, await poll.clone().text());
    const got = (await poll.json()) as any;
    const chat = await service.request("POST", "/v1/chat/completions", { token: got.key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(chat.status, 200, await chat.clone().text());
    report = await funnel(service, "?since=0");
    assert.equal(report.terminal.installs, 1);
    assert.equal(report.terminal.loginsStarted, 1);
    assert.equal(report.terminal.linked, 1);
    assert.deepEqual(report.terminal.steps, { installed: 1, cliStarted: 1, accountCreated: 1, keyCreated: 1, firstRequest: 1, firstOk: 1 });
    assert.deepEqual(report.terminal.conversion, { cliStarted: 1, accountCreated: 1, keyCreated: 1, firstRequest: 1, firstOk: 1 });
    assert.deepEqual(report.terminal.accounts, { new: 1, returning: 0 });
  });

  it("does not count a returning account's earlier sign-up or its later steps as a new sign-up", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    // An account that already exists (signed up an hour before this install).
    const signup = await github(service, { id: 8075, login: "returning", email: "returning@example.com", createdAt });
    assert.equal(signup.status, 200, await signup.clone().text());
    const first = (await signup.json()) as any;
    const account = parseAccountId(first.account.accountId);
    assert.ok(account, first.account.accountId);
    service.clock.now = NOW + 3_600_000;
    // A fresh install on another computer, signed in by the same account.
    const installId = "fedcba9876543210fedcba9876543210";
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.93.0", result: "ok", via: "run", installId }, ip: "192.0.2.14" })).status, 204);
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop", installId } })).json()) as any;
    const again = await github(service, { id: 8075, login: "returning", email: "returning@example.com", createdAt });
    assert.equal(again.status, 200, await again.clone().text());
    const token = ((await again.json()) as any).token;
    const approved = await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token, headers: DL });
    assert.equal(approved.status, 200, await approved.clone().text());
    const poll = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: started.loginId } });
    assert.equal(poll.status, 200, await poll.clone().text());
    const got = (await poll.json()) as any;
    const chat = await service.request("POST", "/v1/chat/completions", { token: got.key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(chat.status, 200, await chat.clone().text());
    assert.ok(directoryDb(service).prepare("SELECT 1 AS n FROM funnel_events WHERE event = 'first_ok_request' AND account = ?").get(account), "a returning account's ok request has its own first_ok_request row");
    const report = await funnel(service, "?since=0");
    assert.equal(report.terminal.installs, 1);
    assert.equal(report.terminal.loginsStarted, 1);
    assert.equal(report.terminal.linked, 1, "the install is linked to the account");
    assert.deepEqual(report.terminal.accounts, { new: 0, returning: 1 }, "the account existed before the install");
    assert.deepEqual(report.terminal.steps, { installed: 0, cliStarted: 0, accountCreated: 0, keyCreated: 0, firstRequest: 0, firstOk: 0 }, "a returning account's sign-up, key and request are not a new sign-up");
    assert.deepEqual(report.terminal.conversion, { cliStarted: null, accountCreated: null, keyCreated: null, firstRequest: null, firstOk: null });
  });

  it("counts firstOk only for a successful request after the install: a failed first attempt is firstRequest, not firstOk, and a pre-install ok is excluded", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const installId = "00112233445566778899aabbccddeeff";
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.94.0", result: "ok", via: "run", installId }, ip: "192.0.2.15" })).status, 204);
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop", installId } })).json()) as any;
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(service, { id: 8085, login: "firstokterm", email: "firstokterm@example.com", createdAt });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);
    assert.equal((await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token: signup.token, headers: DL })).status, 200);
    const poll = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: started.loginId } });
    assert.equal(poll.status, 200, await poll.clone().text());
    // An ok request before the install (same account) does not count: below the install-time boundary.
    await service.directory().funnelEvent({ id: `pre-ok:${account}`, at: NOW - 60_000, event: "first_ok_request", account });
    const until = NOW + 1_000_000;
    const record = (at: number, status: string) =>
      service.directory().recordRequest({ githubId: account, isAdmin: false, at, model: MODEL, promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status, latencyMs: 100 });
    // A failed first attempt after the install: firstRequest, but no firstOk.
    await record(NOW + 60_000, "abandoned");
    let report = await funnel(service, `?since=0&until=${until}`);
    assert.equal(report.terminal.steps.firstRequest, 1);
    assert.equal(report.terminal.steps.firstOk, 0, "a failed attempt is not a success, and the pre-install ok row is left out");
    assert.equal(report.terminal.conversion.firstOk, 0);
    // The first ok request after the install counts once; a second ok adds nothing.
    await record(NOW + 120_000, "ok");
    await record(NOW + 180_000, "ok");
    report = await funnel(service, `?since=0&until=${until}`);
    assert.deepEqual(report.terminal.steps, { installed: 1, cliStarted: 1, accountCreated: 1, keyCreated: 1, firstRequest: 1, firstOk: 1 });
    assert.equal(report.terminal.conversion.firstOk, 1);
  });

  it("drops a malformed install id without refusing the count or the sign-in", async () => {
    const service = await world();
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.92.0", result: "ok", via: "run", installId: "not-an-id" }, ip: "192.0.2.11" })).status, 204);
    assert.equal(directoryDb(service).prepare("SELECT install FROM funnel_events WHERE event = 'install_finished'").get()!.install, null);
    const started = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", installId: "../../x" } });
    assert.equal(started.status, 200, await started.clone().text());
    const { userCode } = (await started.json()) as any;
    assert.equal(directoryDb(service).prepare("SELECT install FROM funnel_events WHERE id = ?").get(`cli:${userCode}`)!.install, null);
  });

  it("records the install id on a device code and links the account at the device sign-in", async () => {
    const service = await world({ FREE_PLAN_DEVICE_SIGN_IN: "true" });
    await setConfig(service, { freePlan: "on", freePlanDeviceSignIn: true });
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.92.0", result: "ok", via: "run", installId: INSTALL_ID }, ip: "192.0.2.12" })).status, 204);
    const request = from(service, "192.0.2.13");
    const issued = (await (await request("POST", "/v1/device/code", { body: { install_id: INSTALL_ID } })).json()) as { device_code: string; user_code: string };
    const { state, cookie } = await authorize(request, issued.user_code);
    const user = { id: 8080, login: "devterm", email: "devterm@example.com", createdAt: new Date(NOW - 400 * DAY).toISOString() };
    const page = (await finishGitHub(request, user, state, cookie)).page;
    const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
    assert.equal(token.status, 200, page);
    const installRow = directoryDb(service).prepare("SELECT account FROM funnel_events WHERE event = 'install_finished'").get();
    assert.notEqual(installRow!.account, null);
    const report = await funnel(service, "?since=0");
    assert.equal(report.terminal.linked, 1);
    assert.equal(report.terminal.steps.installed, 1);
  });
});

describe("funnel-events: the end-to-end all-visitor join (ENG-988)", () => {
  const VID = "3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e11";
  const INSTALL = "0123456789abcdef0123456789abcdef";
  const rowOf = (service: Service, where: string, ...args: unknown[]) => directoryDb(service).prepare(`SELECT * FROM funnel_events WHERE ${where}`).get(...args);

  it("joins one visitor from web_visit → account_created → key → first_ok → paid by visitor id, and reports it in the joined funnel", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    // The page's beacon: a tagged visit, then a copied install command.
    const visit = { visitorId: VID, path: "/pricing", utm_source: "producthunt", utm_campaign: "launch", referrer: "https://www.producthunt.com/posts/x", variant: "a" };
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: visit, ip: "192.0.2.30" })).status, 204);
    assert.equal((await service.request("POST", "/v1/telemetry/install-copied", { body: { visitorId: VID, path: "/pricing", method: "curl" }, ip: "192.0.2.30" })).status, 204);
    await service.settle();

    // A GitHub sign-up from that page: the page's sesh body carries the visitor id and the first touch.
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(service, { id: 8100, login: "visitor", email: "visitor@example.com", createdAt }, "/signin", {
      visitorId: VID,
      firstTouch: { source: "producthunt", medium: "social", campaign: "launch", ref: "www.producthunt.com", path: "/pricing", at: NOW - 60_000 },
    });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);

    // The account's key and first successful request carry the same visitor id.
    const made = await service.request("POST", "/web/api-keys", { token: signup.token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const first = await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(first.status, 200, await first.clone().text());

    // The anonymous beacon rows and the account's rows all carry the visitor id.
    assert.equal(rowOf(service, "event = 'account_created' AND account = ?", account)!.visitor, VID);
    assert.equal(rowOf(service, "event = 'key_created' AND account = ?", account)!.visitor, VID);
    assert.equal(rowOf(service, "event = 'first_ok_request' AND account = ?", account)!.visitor, VID);
    assert.equal(rowOf(service, "event = 'web_visit'")!.visitor, VID);
    assert.equal(rowOf(service, "event = 'install_copied'")!.visitor, VID);

    // Trace by visitor id: every step of this sign-up, oldest first.
    const traceRes = await service.request("GET", `/admin/funnel/trace?visitor=${VID}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(traceRes.status, 200, await traceRes.clone().text());
    const trace = (await traceRes.json()) as any;
    assert.equal(trace.account, account);
    const events = trace.rows.map((row: any) => row.event);
    for (const step of ["web_visit", "install_copied", "account_created", "key_created", "first_request", "first_ok_request"]) assert.ok(events.includes(step), `${step} in ${JSON.stringify(events)}`);
    assert.ok(trace.rows.every((row: any) => row.visitor === VID));
    assert.ok(trace.rows[0].at <= trace.rows[trace.rows.length - 1].at, "oldest first");

    // The joined report: one source/campaign row with the whole path, and coverage at 1.
    const report = await funnel(service, "?since=0");
    const row = report.joined.bySource.find((entry: any) => entry.source === "producthunt" && entry.campaign === "launch");
    assert.ok(row, JSON.stringify(report.joined.bySource));
    assert.equal(row.visits, 1);
    assert.equal(row.installCopied, 1);
    assert.equal(row.signUps, 1);
    assert.equal(row.keyCreated, 1);
    assert.equal(row.firstRequest, 1);
    assert.equal(row.firstOk, 1);
    assert.equal(row.paid, 0);
    assert.equal(row.path, "/pricing");
    const pathRow = report.joined.byPath.find((entry: any) => entry.path === "/pricing");
    assert.ok(pathRow, JSON.stringify(report.joined.byPath));
    assert.equal(pathRow.signUps, 1);
    assert.equal(pathRow.firstOk, 1);
    assert.equal(pathRow.visits, 1);
    assert.equal(pathRow.installCopied, 1);
    assert.deepEqual(report.joined.coverage, { signUps: 1, withVisitor: 1, withInstall: 0, withSource: 1, unknownSource: 0, visitorShare: 1, installShare: 0, unknownSourceShare: 0 });
    assert.equal(report.newAccounts[0].visitor, VID);
    assert.equal(report.newAccounts[0].install, null);
  });

  it("keeps the landing path for the new public pages and drops private ones (ENG-988)", async () => {
    const service = await world();
    const publicPaths = ["/free", "/vs/openrouter", "/caching", "/teams", "/install", "/start", "/bill", "/support", "/blog", "/grok", "/codex", "/opencode", "/cline", "/pi"];
    for (let i = 0; i < publicPaths.length; i += 1) {
      const path = publicPaths[i];
      const visitorId = `3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e${String(i).padStart(2, "0")}`;
      const res = await service.request("POST", "/v1/telemetry/visit", { body: { visitorId, path }, ip: "192.0.2.31" });
      assert.equal(res.status, 204, `${path}: ${await res.clone().text()}`);
    }
    await service.settle();
    for (let i = 0; i < publicPaths.length; i += 1) {
      const path = publicPaths[i];
      const visitorId = `3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e${String(i).padStart(2, "0")}`;
      const stored = rowOf(service, "event = 'web_visit' AND visitor = ?", visitorId);
      assert.ok(stored, `web_visit row for ${path}`);
      assert.ok(String(stored.props).includes(`"path":"${path}"`), `${path} in ${stored.props}`);
    }
    const privatePaths = ["/account", "/signin", "/claim/abc"];
    for (let i = 0; i < privatePaths.length; i += 1) {
      const path = privatePaths[i];
      const visitorId = `3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2f${String(i).padStart(2, "0")}`;
      const res = await service.request("POST", "/v1/telemetry/visit", { body: { visitorId, path }, ip: "192.0.2.32" });
      assert.equal(res.status, 204, `${path}: ${await res.clone().text()}`);
    }
    await service.settle();
    for (let i = 0; i < privatePaths.length; i += 1) {
      const path = privatePaths[i];
      const visitorId = `3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2f${String(i).padStart(2, "0")}`;
      const stored = rowOf(service, "event = 'web_visit' AND visitor = ?", visitorId);
      assert.ok(stored, `web_visit row for ${path}`);
      assert.equal(stored.props, null, `${path} must not be kept: ${stored.props}`);
    }
  });

  it("does not stamp a visitor id on a returning sign-in, only at sign-up (ENG-988)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const visitorOf = (githubId: number) => directoryDb(service).prepare("SELECT visitor_id FROM people WHERE github_id = ?").get(githubId)!.visitor_id;
    // A sign-up with no visitor id: the account has none.
    const first = await github(service, { id: 8150, login: "ret1", email: "ret1@example.com", createdAt }, "/signin");
    assert.equal(first.status, 200, await first.clone().text());
    const acct = parseAccountId(((await first.json()) as any).account.accountId);
    assert.ok(acct, "account id");
    assert.equal(visitorOf(acct), null, "no visitor id at sign-up");
    // A returning sign-in that carries a visitor id: the account still has none.
    const again = await github(service, { id: 8150, login: "ret1", email: "ret1@example.com", createdAt }, "/signin", { visitorId: VID });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(visitorOf(acct), null, "a returning sign-in never stamps a visitor id");
    // A new account signed up with the same visitor id keeps it.
    const fresh = await github(service, { id: 8151, login: "ret2", email: "ret2@example.com", createdAt }, "/signin", { visitorId: VID });
    assert.equal(fresh.status, 200, await fresh.clone().text());
    const freshAcct = parseAccountId(((await fresh.json()) as any).account.accountId);
    assert.ok(freshAcct, "new account id");
    assert.equal(visitorOf(freshAcct), VID, "a new account keeps the visitor id from sign-up");
  });

  it("joins a paid checkout by visitor id: checkout_started and paid carry it from the page's checkout body", async () => {
    const service = await world({ CARD_TRIAL: "false" });
    await setConfig(service, { freePlan: "on" });
    const stripe = new FakeStripe(service);
    // A sign-up that came from this visitor's page, then its plan Checkout on the same page.
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const joined = await github(service, { id: 8110, login: "payer988", email: "payer988@example.com", createdAt }, "/signin", { visitorId: VID });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter", visitorId: VID }, token: signup.token, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.pay(sessionId, "payer988@example.com");
    // The Checkout Session's metadata carries the visitor id (and the client reference id).
    const form = stripe.sessions.get(session.id)!.form;
    assert.equal(form.get("metadata[visitor_id]"), VID);
    assert.equal(form.get("client_reference_id"), VID);
    assert.equal(rowOf(service, "id = ?", `checkout:${session.id}`)!.visitor, VID);
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_988_paid");
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    const paidRow = rowOf(service, "id = ?", `paid:${subscription.id}`);
    assert.equal(paidRow!.visitor, VID);
    // The webhook's paid row may have no account yet (the claim sets it on its own write); the account's claim gives it.
    const claimed = await service.request("POST", "/web/checkout/claim", { body: { sessionId: session.id }, token: signup.token, headers: DL });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    assert.equal(rowOf(service, "id = ?", `paid:${subscription.id}`)!.account, account);
    assert.equal(rowOf(service, "id = ?", `paid:${subscription.id}`)!.visitor, VID);
    const report = await funnel(service, "?since=0");
    assert.equal(report.joined.totals.paid, 1, "the paid row joins by its visitor id");
    const row = report.joined.bySource.find((entry: any) => entry.signUps > 0);
    assert.ok(row, JSON.stringify(report.joined.bySource));
    assert.equal(row.paid, 1, "a paid row whose account is set later (at claim) counts once for that account");
    assert.equal(row.mrrListUsd, 7);
    assert.ok(report.joined.coverage.withVisitor >= 1);
  });

  it("links the install id and the visitor id from a terminal install + browser sign-in, and the unknown-source share for sign-ups with no id", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    // The landing page's beacon: a visit whose tags say where the visitor came from.
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: VID, path: "/", utm_source: "home" }, ip: "192.0.2.39" })).status, 204);
    await service.settle();
    // install.sh's count carries both ids; dl's sign-in start carries both too.
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.99.0", result: "ok", via: "home", installId: INSTALL, visitorId: VID }, ip: "192.0.2.40" })).status, 204);
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", installId: INSTALL, visitorId: VID } })).json()) as any;
    assert.equal(rowOf(service, "id = ?", `cli:${started.userCode}`)!.visitor, VID);
    // A sign-up with no touches and no visitor id at all: unknown source.
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    const anon = await github(service, { id: 8101, login: "anon988", email: "anon988@example.com", createdAt });
    assert.equal(anon.status, 200, await anon.clone().text());
    // The approving account with the install id gets both ids on its rows.
    const v = await github(service, { id: 8102, login: "term988", email: "term988@example.com", createdAt });
    const signup = (await v.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.equal((await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token: signup.token, headers: DL })).status, 200);
    assert.equal(rowOf(service, "id = ?", `cli:${started.userCode}`)!.account, account);
    assert.equal(rowOf(service, "event = 'install_finished'")!.account, account);
    const report = await funnel(service, "?since=0");
    assert.equal(report.joined.coverage.signUps, 2);
    assert.equal(report.joined.coverage.withVisitor, 1);
    assert.equal(report.joined.coverage.withInstall, 1);
    assert.equal(report.joined.coverage.unknownSource, 1);
    assert.equal(report.joined.coverage.unknownSourceShare, 0.5);
    const unknown = report.joined.bySource.find((row: any) => row.source === "unknown");
    assert.ok(unknown);
    assert.equal(unknown.signUps, 1);
    const byVisitor = report.joined.bySource.find((row: any) => row.source === "home");
    assert.ok(byVisitor, "a sign-up with a visitor id and no touch takes its source from the visitor's first visit");
    assert.equal(byVisitor.signUps, 1);
    assert.equal(byVisitor.installs, 1);
  });

  it("adds d1Request and week1Active stickiness to joined rows (ENG-995)", async () => {
    const service = await world();
    await setConfig(service, { freePlan: "on" });
    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    // Account 8160: signs up from a tagged visit, then makes a request on day 0 and on day 1.
    const visit = { visitorId: VID, path: "/pricing", utm_source: "producthunt", utm_campaign: "launch", referrer: "https://www.producthunt.com/posts/x" };
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: visit, ip: "192.0.2.50" })).status, 204);
    await service.settle();
    const joined = await github(service, { id: 8160, login: "sticky", email: "sticky@example.com", createdAt }, "/signin", {
      visitorId: VID,
      firstTouch: { source: "producthunt", medium: "social", campaign: "launch", ref: "www.producthunt.com", path: "/pricing", at: NOW - 60_000 },
    });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);
    const made = await service.request("POST", "/web/api-keys", { token: signup.token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const day0 = await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "day zero" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(day0.status, 200, await day0.clone().text());
    service.clock.now += DAY;
    const day1 = await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "day one" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(day1.status, 200, await day1.clone().text());
    // Account 8161: signs up from a different landing path and makes no request.
    const VID2 = "3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e22";
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: VID2, path: "/free", utm_source: "producthunt", utm_campaign: "launch", referrer: "https://www.producthunt.com/posts/x" }, ip: "192.0.2.51" })).status, 204);
    await service.settle();
    const quiet = await github(service, { id: 8161, login: "quiet", email: "quiet@example.com", createdAt }, "/signin", {
      visitorId: VID2,
      firstTouch: { source: "producthunt", medium: "social", campaign: "launch", ref: "www.producthunt.com", path: "/free", at: NOW - 60_000 },
    });
    assert.equal(quiet.status, 200, await quiet.clone().text());
    const report = await funnel(service, "?since=0");
    const row = report.joined.bySource.find((entry: any) => entry.source === "producthunt" && entry.campaign === "launch");
    assert.ok(row, JSON.stringify(report.joined.bySource));
    assert.equal(row.signUps, 2);
    assert.equal(row.d1Request, 1);
    assert.equal(row.week1Active, 1);
    const activePath = report.joined.byPath.find((entry: any) => entry.path === "/pricing");
    assert.ok(activePath, JSON.stringify(report.joined.byPath));
    assert.equal(activePath.d1Request, 1);
    assert.equal(activePath.week1Active, 1);
    const quietPath = report.joined.byPath.find((entry: any) => entry.path === "/free");
    assert.ok(quietPath, JSON.stringify(report.joined.byPath));
    assert.equal(quietPath.signUps, 1);
    assert.equal(quietPath.d1Request, 0);
    assert.equal(quietPath.week1Active, 0);
    assert.equal(report.joined.totals.d1Request, 1);
    assert.equal(report.joined.totals.week1Active, 1);
  });

  it("keeps a malformed visitor id out of every row without refusing the request", async () => {
    const service = await world();
    assert.equal((await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: "not valid!", path: "/" } })).status, 400);
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body: { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.99.0", result: "ok", via: "run", visitorId: "<script>" }, ip: "192.0.2.41" })).status, 204);
    await service.settle();
    assert.equal(rowOf(service, "event = 'install_finished'")!.visitor, null);
    assert.equal(rowOf(service, "event = 'install_finished'")!.install, null);
    const started = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", visitorId: "../../etc/passwd" } });
    assert.equal(started.status, 200, await started.clone().text());
    const { userCode } = (await started.json()) as any;
    assert.equal(rowOf(service, "id = ?", `cli:${userCode}`)!.visitor, null);
  });
});

describe("funnel-events: per-account event joins (ENG-997)", () => {
  function joinState(): FakeState {
    const state = funnelState();
    state.storage.sql.exec("CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, github_id INTEGER NOT NULL, is_admin INTEGER NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL)");
    state.storage.sql.exec("CREATE TABLE IF NOT EXISTS person_daily (day INTEGER NOT NULL, github_id INTEGER NOT NULL, is_admin INTEGER NOT NULL, requests INTEGER NOT NULL, errors INTEGER NOT NULL, PRIMARY KEY (day, github_id, is_admin))");
    state.storage.sql.exec("CREATE TABLE IF NOT EXISTS people (github_id INTEGER PRIMARY KEY, login TEXT NOT NULL)");
    return state;
  }

  it("returns zeros and the three email keys on an empty window, and funnelReport carries joins", () => {
    const state = joinState();
    const joins = funnelJoins(state.storage.sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins, {
      limitHit: { accounts: 0, hadRequestBefore: 0, checkoutAfter: 0, paidAfter: 0 },
      freeRefused: { accounts: 0, signedUp: 0, checkoutAfter: 0, paidAfter: 0 },
      emails: {
        a1_sent: { sent: 0, requestWithin48h: 0, share: 0 },
        d1_sent: { sent: 0, requestWithin48h: 0, share: 0 },
        c1_sent: { sent: 0, requestWithin48h: 0, share: 0 },
      },
    });
    const report = funnelReport(state.storage.sql, { since: 1000, until: 5000 });
    assert.deepEqual(report.joins, joins);
  });

  it("joins limit_hit to a prior request, a later checkout and a later paid", () => {
    const state = joinState();
    const sql = state.storage.sql;
    recordFunnelEvent(sql, { id: "10-fr", at: 1000, event: "first_request", account: 10 });
    recordFunnelEvent(sql, { id: "10-lh", at: 1500, event: "limit_hit", account: 10 });
    recordFunnelEvent(sql, { id: "10-co", at: 2000, event: "checkout_started", account: 10 });
    recordFunnelEvent(sql, { id: "10-paid", at: 3000, event: "paid", account: 10 });
    recordFunnelEvent(sql, { id: "11-lh", at: 1500, event: "limit_hit", account: 11 });
    recordFunnelEvent(sql, { id: "12-lh", at: 1500, event: "limit_hit", account: 12 });
    recordFunnelEvent(sql, { id: "12-paid", at: 1400, event: "paid", account: 12 });
    recordFunnelEvent(sql, { id: "13-lh", at: 500, event: "limit_hit", account: 13 });
    recordFunnelEvent(sql, { id: "13-co", at: 2000, event: "checkout_started", account: 13 });
    const joins = funnelJoins(sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins.limitHit, { accounts: 3, hadRequestBefore: 1, checkoutAfter: 1, paidAfter: 1 });
  });

  it("joins limit_hit to a later checkout/paid from the earliest limit_hit, not an arbitrary row", () => {
    const state = joinState();
    const sql = state.storage.sql;
    // Two limit_hit rows (1000 and 3000) with a checkout at 2000 and paid at 3500: the checkout is
    // after the earliest limit_hit, so it counts even though it is before the latest one.
    recordFunnelEvent(sql, { id: "60-lh-1", at: 1000, event: "limit_hit", account: 60 });
    recordFunnelEvent(sql, { id: "60-lh-2", at: 3000, event: "limit_hit", account: 60 });
    recordFunnelEvent(sql, { id: "60-co", at: 2000, event: "checkout_started", account: 60 });
    recordFunnelEvent(sql, { id: "60-paid", at: 3500, event: "paid", account: 60 });
    // A single limit_hit at 3000 with a checkout at 2000: the checkout is before it, so it does not count.
    recordFunnelEvent(sql, { id: "61-lh", at: 3000, event: "limit_hit", account: 61 });
    recordFunnelEvent(sql, { id: "61-co", at: 2000, event: "checkout_started", account: 61 });
    const joins = funnelJoins(sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins.limitHit, { accounts: 2, hadRequestBefore: 0, checkoutAfter: 1, paidAfter: 1 });
  });

  it("counts hadRequestBefore against the earliest limit_hit in the window, not the latest", () => {
    const state = joinState();
    const sql = state.storage.sql;
    // limit_hits at 1000 and 3000, first_request at 2000: after the earliest limit_hit, so not before.
    recordFunnelEvent(sql, { id: "62-lh-1", at: 1000, event: "limit_hit", account: 62 });
    recordFunnelEvent(sql, { id: "62-lh-2", at: 3000, event: "limit_hit", account: 62 });
    recordFunnelEvent(sql, { id: "62-fr", at: 2000, event: "first_request", account: 62 });
    // limit_hits at 1000 and 3000, first_request at 900: at or before the earliest limit_hit, so before.
    recordFunnelEvent(sql, { id: "63-lh-1", at: 1000, event: "limit_hit", account: 63 });
    recordFunnelEvent(sql, { id: "63-lh-2", at: 3000, event: "limit_hit", account: 63 });
    recordFunnelEvent(sql, { id: "63-fr", at: 900, event: "first_request", account: 63 });
    // limit_hits at 1000 and 3000, first_ok_request at 900: the same boundary for first_ok_request.
    recordFunnelEvent(sql, { id: "64-lh-1", at: 1000, event: "limit_hit", account: 64 });
    recordFunnelEvent(sql, { id: "64-lh-2", at: 3000, event: "limit_hit", account: 64 });
    recordFunnelEvent(sql, { id: "64-ok", at: 900, event: "first_ok_request", account: 64 });
    const joins = funnelJoins(sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins.limitHit, { accounts: 3, hadRequestBefore: 2, checkoutAfter: 0, paidAfter: 0 });
  });

  it("counts hadRequestBefore as the union of first_request and first_ok_request", () => {
    const state = joinState();
    const sql = state.storage.sql;
    // first_ok_request before limit_hit, with no first_request row at all.
    recordFunnelEvent(sql, { id: "70-ok", at: 900, event: "first_ok_request", account: 70 });
    recordFunnelEvent(sql, { id: "70-lh", at: 1000, event: "limit_hit", account: 70 });
    // A first_request after limit_hit does not count as before.
    recordFunnelEvent(sql, { id: "71-lh", at: 1000, event: "limit_hit", account: 71 });
    recordFunnelEvent(sql, { id: "71-fr", at: 1500, event: "first_request", account: 71 });
    const joins = funnelJoins(sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins.limitHit, { accounts: 2, hadRequestBefore: 1, checkoutAfter: 0, paidAfter: 0 });
  });

  it("joins free_refused to sign-up, checkout and paid, counting each account once", () => {
    const state = joinState();
    const sql = state.storage.sql;
    recordFunnelEvent(sql, { id: "20-ref", at: 1500, event: "free_refused", account: 20 });
    recordFunnelEvent(sql, { id: "20-created", at: 1800, event: "account_created", account: 20 });
    recordFunnelEvent(sql, { id: "20-paid", at: 2500, event: "paid", account: 20 });
    recordFunnelEvent(sql, { id: "21-ref-1", at: 1500, event: "free_refused", account: 21 });
    recordFunnelEvent(sql, { id: "21-ref-2", at: 1600, event: "free_refused", account: 21 });
    const joins = funnelJoins(sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins.freeRefused, { accounts: 2, signedUp: 1, checkoutAfter: 0, paidAfter: 1 });
  });

  it("leaves out internal accounts, rows with no account and explicit exclusions", () => {
    const state = joinState();
    const sql = state.storage.sql;
    sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (30, 'bot', 0, 1)");
    recordFunnelEvent(sql, { id: "30-lh", at: 1500, event: "limit_hit", account: 30 });
    recordFunnelEvent(sql, { id: "30-paid", at: 2000, event: "paid", account: 30 });
    recordFunnelEvent(sql, { id: "null-lh", at: 1500, event: "limit_hit" });
    recordFunnelEvent(sql, { id: "31-lh", at: 1500, event: "limit_hit", account: 31 });
    recordFunnelEvent(sql, { id: "32-lh", at: 1500, event: "limit_hit", account: 32 });
    sql.exec("INSERT INTO people (github_id, login) VALUES (32, 'Priya')");
    const joins = funnelJoins(sql, { since: 1000, until: 5000, excludeLogins: ["priya"] });
    assert.deepEqual(joins.limitHit, { accounts: 1, hadRequestBefore: 0, checkoutAfter: 0, paidAfter: 0 });
    const excluded = funnelJoins(sql, { since: 1000, until: 5000, excludeAccounts: [31] });
    assert.equal(excluded.limitHit.accounts, 1);
  });

  it("joins email kinds to a non-error request within 48h via requests or person_daily", () => {
    const state = joinState();
    const sql = state.storage.sql;
    const T = 10 * DAY;
    recordFunnelEvent(sql, { id: "40-a1", at: T, event: "a1_sent", account: 40 });
    sql.exec("INSERT INTO requests (github_id, is_admin, at, status) VALUES (40, 0, ?, 'ok')", T + 3_600_000);
    recordFunnelEvent(sql, { id: "41-d1", at: T, event: "d1_sent", account: 41 });
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, errors) VALUES (?, 41, 0, 3, 0)", Math.floor((T + 47 * 3_600_000) / DAY));
    recordFunnelEvent(sql, { id: "42-c1", at: T, event: "c1_sent", account: 42 });
    sql.exec("INSERT INTO requests (github_id, is_admin, at, status) VALUES (42, 0, ?, 'ok')", T + 49 * 3_600_000);
    recordFunnelEvent(sql, { id: "43-c1", at: T, event: "c1_sent", account: 43 });
    sql.exec("INSERT INTO requests (github_id, is_admin, at, status) VALUES (43, 0, ?, 'error')", T + 3_600_000);
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, errors) VALUES (?, 43, 0, 2, 2)", Math.floor((T + 3_600_000) / DAY));
    const joins = funnelJoins(sql, { since: T - 1000, until: T + 1000 });
    assert.deepEqual(joins.emails.a1_sent, { sent: 1, requestWithin48h: 1, share: 1 });
    assert.deepEqual(joins.emails.d1_sent, { sent: 1, requestWithin48h: 1, share: 1 });
    assert.deepEqual(joins.emails.c1_sent, { sent: 2, requestWithin48h: 0, share: 0 });
  });

  it("counts a person_daily fallback only for a UTC day wholly inside the 48h window", () => {
    const state = joinState();
    const sql = state.storage.sql;
    const T = 10 * DAY;
    // 45: sent mid-day (12:00 UTC); a person_daily row only on the send's own UTC day is not counted.
    const midDay = T + 12 * 3_600_000;
    recordFunnelEvent(sql, { id: "45-a1", at: midDay, event: "a1_sent", account: 45 });
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, errors) VALUES (?, 45, 0, 3, 0)", Math.floor(midDay / DAY));
    // 46: sent at 00:00 UTC; the day that starts at +48h crosses the window's end, so it is not counted.
    recordFunnelEvent(sql, { id: "46-a1", at: T, event: "a1_sent", account: 46 });
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, errors) VALUES (?, 46, 0, 3, 0)", Math.floor((T + 48 * 3_600_000) / DAY));
    // 47: sent at 00:00 UTC; the next UTC day is wholly inside [T, T + 48h], so it is counted.
    recordFunnelEvent(sql, { id: "47-a1", at: T, event: "a1_sent", account: 47 });
    sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, errors) VALUES (?, 47, 0, 3, 0)", Math.floor((T + 24 * 3_600_000) / DAY));
    const joins = funnelJoins(sql, { since: T - 1000, until: midDay + 1000 });
    assert.deepEqual(joins.emails.a1_sent, { sent: 3, requestWithin48h: 1, share: 0.3333 });
  });

  it("rounds the email share to 4 decimals and skips missing tables", () => {
    const state = funnelState();
    const sql = state.storage.sql;
    const T = 10 * DAY;
    recordFunnelEvent(sql, { id: "50-a1", at: T, event: "a1_sent", account: 50 });
    recordFunnelEvent(sql, { id: "51-a1", at: T, event: "a1_sent", account: 51 });
    recordFunnelEvent(sql, { id: "52-a1", at: T, event: "a1_sent", account: 52 });
    const joins = funnelJoins(sql, { since: T - 1000, until: T + 1000 });
    assert.deepEqual(joins.emails.a1_sent, { sent: 3, requestWithin48h: 0, share: 0 });
    sql.exec("CREATE TABLE requests (github_id INTEGER NOT NULL, is_admin INTEGER NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL)");
    sql.exec("INSERT INTO requests (github_id, is_admin, at, status) VALUES (50, 0, ?, 'ok'), (51, 0, ?, 'ok')", T + 1000, T + 1000);
    const withRequests = funnelJoins(sql, { since: T - 1000, until: T + 1000 });
    assert.deepEqual(withRequests.emails.a1_sent, { sent: 3, requestWithin48h: 2, share: 0.6667 });
  });

  it("runs funnelJoins and funnelReport without an internal_accounts table and counts the row", () => {
    const state = new FakeState("funnel");
    for (const statement of FUNNEL_EVENT_SCHEMA) state.storage.sql.exec(statement);
    const sql = state.storage.sql;
    recordFunnelEvent(sql, { id: "80-lh", at: 1500, event: "limit_hit", account: 80 });
    recordFunnelEvent(sql, { id: "80-created", at: 1600, event: "account_created", account: 80 });
    const joins = funnelJoins(sql, { since: 1000, until: 5000 });
    assert.deepEqual(joins.limitHit, { accounts: 1, hadRequestBefore: 0, checkoutAfter: 0, paidAfter: 0 });
    const report = funnelReport(sql, { since: 1000, until: 5000 });
    assert.deepEqual(report.events.limit_hit, { count: 1, accounts: 1 });
    assert.deepEqual(report.events.account_created, { count: 1, accounts: 1 });
    assert.deepEqual(report.newAccounts.map((entry) => entry.account), [80]);
  });
});

describe("funnel-events: free_capacity_full refusals by day (ENG-980)", () => {
  it("counts limit_hit rows with limit free_capacity_full per UTC day, zeros included, internal accounts left out", () => {
    const state = funnelState();
    // 26 Nov 2026: two accounts refused at the cap (the funnel keeps one row per account, limit
    // and UTC day); another limit that day is not counted here.
    recordFunnelEvent(state.storage.sql, { id: "limit:100:free_capacity_full:20807", at: NOW, event: "limit_hit", account: 100, props: { limit: "free_capacity_full" } });
    recordFunnelEvent(state.storage.sql, { id: "limit:101:free_capacity_full:20807", at: NOW + 60_000, event: "limit_hit", account: 101, props: { limit: "free_capacity_full" } });
    recordFunnelEvent(state.storage.sql, { id: "limit:102:free_plan_limit:20807", at: NOW + 120_000, event: "limit_hit", account: 102, props: { limit: "free_plan_limit" } });
    // The next day, one more.
    recordFunnelEvent(state.storage.sql, { id: "limit:103:free_capacity_full:20808", at: NOW + DAY, event: "limit_hit", account: 103, props: { limit: "free_capacity_full" } });
    // An internal account's refusal is not a person: left out like every funnel number.
    recordFunnelEvent(state.storage.sql, { id: "limit:104:free_capacity_full:20807", at: NOW + 180_000, event: "limit_hit", account: 104, props: { limit: "free_capacity_full" } });
    state.storage.sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, ?, ?, ?)", 104, "team", NOW, ADMIN_ID);
    const byDay = freeCapacityFullByDay(state.storage.sql, { days: 4, now: NOW + DAY });
    assert.deepEqual(byDay.map((row) => row.day), ["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"]);
    assert.deepEqual(byDay[0], { day: "2026-11-24", refusals: 0, accounts: 0 }, "a day with none is still reported");
    assert.deepEqual(byDay[1], { day: "2026-11-25", refusals: 0, accounts: 0 });
    assert.deepEqual(byDay[2], { day: "2026-11-26", refusals: 2, accounts: 2 });
    assert.deepEqual(byDay[3], { day: "2026-11-27", refusals: 1, accounts: 1 });
  });
});

describe("funnel-events: the window is clamped to 24h and the account index (ENG-1156)", () => {
  // A widening all-time read (since=0) on the Directory DO spent ~30s CPU per call and the DO's
  // 32s CPU limit reset it; these pin the clamp and the funnel_events(account, event, at) index.
  const UNTIL = NOW + 10 * DAY;

  it("clamps since=0 to the last 24h ending at until, and reports the window actually read", () => {
    const state = funnelState();
    recordFunnelEvent(state.storage.sql, { id: "old", at: UNTIL - 2 * DAY, event: "account_created", account: 50 });
    recordFunnelEvent(state.storage.sql, { id: "in", at: UNTIL - 60_000, event: "account_created", account: 51 });
    const report = funnelReport(state.storage.sql, { since: 0, until: UNTIL });
    assert.equal(report.since, UNTIL - DAY, "since=0 reads the last 24h, never all-time");
    assert.equal(report.until, UNTIL);
    assert.deepEqual(report.newAccounts.map((entry) => entry.account), [51]);
    assert.deepEqual(report.events.account_created, { count: 1, accounts: 1 });
  });

  it("clamps a wider explicit window (multi-day since..until) to the last 24h ending at until", () => {
    const state = funnelState();
    recordFunnelEvent(state.storage.sql, { id: "old", at: UNTIL - 3 * DAY, event: "key_created", account: 60 });
    recordFunnelEvent(state.storage.sql, { id: "in", at: UNTIL - 3_600_000, event: "key_created", account: 61 });
    const report = funnelReport(state.storage.sql, { since: UNTIL - 7 * DAY, until: UNTIL });
    assert.equal(report.since, UNTIL - DAY);
    assert.deepEqual(report.events.key_created, { count: 1, accounts: 1 });
  });

  it("keeps a window that is already within 24h exactly as asked", () => {
    const state = funnelState();
    recordFunnelEvent(state.storage.sql, { id: "in", at: UNTIL - 3_600_000, event: "key_created", account: 70 });
    const since = UNTIL - 2 * 3_600_000;
    const report = funnelReport(state.storage.sql, { since, until: UNTIL });
    assert.equal(report.since, since);
    assert.equal(report.until, UNTIL);
    assert.deepEqual(report.events.key_created, { count: 1, accounts: 1 });
  });

  it("the schema carries funnel_events(account, event, at) and the report's per-account lookups use it", () => {
    const state = funnelState();
    const names = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'funnel_events'").toArray().map((row) => row.name);
    assert.ok(names.includes("funnel_events_account_event_at"), `indexes: ${names.join(", ")}`);
    const plan = state.storage.sql
      .exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT (SELECT COUNT(*) FROM funnel_events k WHERE k.event = 'key_created' AND k.account = c.account) FROM funnel_events c WHERE c.event = 'account_created'")
      .toArray()
      .map((row) => row.detail)
      .join("\n");
    assert.match(plan, /funnel_events_account_event_at/, plan);
  });

  it("GET /admin/funnel?days=N honours days up to the 24h cap and rejects an invalid days", async () => {
    const service = await world();
    await funnel(service); // first request creates the Directory DO instance
    const dir = service.namespaces.DIRECTORY!.instances.get("directory")!.state;
    const seed = (id: string, at: number, event: FunnelEvent, account: number, props: FunnelProps | null = null) =>
      dir.storage.sql.exec("INSERT INTO funnel_events (id, at, event, account, props) VALUES (?, ?, ?, ?, ?)", id, at, event, account, props ? JSON.stringify(props) : null);
    seed("in", NOW - 60_000, "key_created", 80);
    // ?days=6 asks for 6 days back; it is clamped to the last 24h and the response says so.
    const six = await funnel(service, "?days=6");
    assert.equal(six.since, NOW - DAY);
    assert.equal(six.until, NOW);
    assert.deepEqual(six.events.key_created, { count: 1, accounts: 1 });
    // A within-24h days=1 is the default window.
    const one = await funnel(service, "?days=1");
    assert.equal(one.since, NOW - DAY);
    for (const bad of ["days=0", "days=-1", "days=91", "days=abc"]) {
      const response = await service.request("GET", `/admin/funnel?${bad}`, { headers: { cookie: await adminCookie(service) } });
      assert.equal(response.status, 400, bad);
    }
  });
});
