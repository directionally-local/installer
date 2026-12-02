import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, FakeState, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { FUNNEL_EVENT_SCHEMA, FUNNEL_PROPS_MAX_BYTES, funnelReport, recordFunnelEvent, type FunnelEvent, type FunnelProps } from "../src/funnel-events.js";
import { parseAccountId } from "../src/accounts.js";

/**
 * The funnel (funnel-events.ts): one idempotent row per step, allowlisted props only, and the
 * counts GET /admin/funnel reads back. The end-to-end cases drive the Worker: a Free plan
 * refusal (once per GitHub id a day), a sign-up, its key and its first request.
 */

const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };

function funnelState(): FakeState {
  const state = new FakeState("funnel");
  for (const statement of FUNNEL_EVENT_SCHEMA) state.storage.sql.exec(statement);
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
  const response = await service.request("POST", "/admin/config", { token: await adminToken(service), body });
  assert.equal(response.status, 200, await response.clone().text());
}

type GithubUser = { id: number; login: string; email?: string; createdAt?: string; publicRepos?: number };

async function github(service: Service, user: GithubUser, page = "/signin", extra: Record<string, unknown> = {}) {
  const fragment = await githubRoundTrip(service, user, `https://dl.new${page}`);
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...extra }, headers: DL });
}

async function funnel(service: Service, query = ""): Promise<any> {
  const response = await service.request("GET", `/admin/funnel${query}`, { token: await adminToken(service) });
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
    assert.deepEqual(report.newAccounts, [{ account: 42, createdAt: 1100, via: "free_plan", keys: 1, firstRequestAt: 1300, tool: "claude-code" }]);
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
      install_finished: null, // the first step has no previous step
      cli_started: 0.5, // 2 / 4
      signin_finished: 1.5, // 3 / 2
      account_created: 0, // 0 / 3
      key_created: null, // the previous step had 0 accounts
      checkout_started: 1, // 2 / 2
      paid: 0.5, // 1 / 2
      first_request: 3, // 3 / 1
      limit_hit: 0, // 0 / 3
      topup_granted: null, // the previous step had 0 accounts
      cancelled: null,
      refunded: null,
      free_refused: null,
    });
  });
});

describe("funnel-events: install to paid", () => {
  it("records a finished install once per body and minute, and keeps a GET a 404", async () => {
    const service = await world();
    const body = { os: "linux", arch: "x64", mode: "laptop", dlVersion: "0.60.0", result: "ok", via: "run" };
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body, ip: "192.0.2.10" })).status, 204);
    // The same report again inside the minute: a retried send, one row.
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body, ip: "192.0.2.10" })).status, 204);
    let report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.install_finished, { count: 1, accounts: 0 });
    const rows = directoryDb(service).prepare("SELECT id, props FROM funnel_events WHERE event = 'install_finished'").all();
    assert.equal(rows.length, 1);
    assert.match(String(rows[0]!.id), /^install:[0-9a-f]{64}$/, "a hash of the body and the minute, no device id");
    assert.deepEqual(JSON.parse(String(rows[0]!.props)), { os: "linux", result: "ok" });
    // The next minute is another install.
    service.clock.now += 60_000;
    assert.equal((await service.request("POST", "/v1/telemetry/install", { body, ip: "192.0.2.11" })).status, 204);
    report = await funnel(service, "?since=0");
    assert.deepEqual(report.events.install_finished, { count: 2, accounts: 0 });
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
    assert.equal(forbidden.status, 403);
    const bad = await service.request("GET", "/admin/funnel?since=200&until=100", { token });
    assert.equal(bad.status, 400);

    // Two device sign-ins (the member's, the admin's) wrote two rows for two accounts, and the two
    // admitted accounts are listed with the way they came in.
    const response = await service.request("GET", "/admin/funnel", { token });
    assert.equal(response.status, 200);
    const report = (await response.json()) as any;
    assert.deepEqual(report.events.signin_finished, { count: 2, accounts: 2 });
    assert.deepEqual(
      report.newAccounts.map((entry: any) => entry.via).sort(),
      ["admin", "open"],
    );
  });
});
