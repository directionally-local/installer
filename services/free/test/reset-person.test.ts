import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, errorCode, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, webhook, type SessionResponse, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

/**
 * POST /admin/people/:githubId/reset (app.ts deletePerson with `reset`): Stripe first (cancel,
 * refund, delete the customer), then the person deleted with their money records too.
 */

type Db = { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined } };

type FakeCharge = {
  id: string;
  customer: string;
  amount: number;
  amount_refunded: number;
  refunded: boolean;
  status: string;
};

/** FakeStripe plus what the reset reads and writes: lists, charges, refunds by charge, customer deletion. */
class ResetStripe extends FakeStripe {
  override charges = new Map<string, FakeCharge>();
  deletedCustomers = new Set<string>();
  /** A path (and method) answered with a Stripe API error, for the failure test. */
  failOn: { method: string; path: RegExp } | null = null;

  override pay(sessionId: string, email?: string) {
    const session = super.pay(sessionId, email);
    this.charges.set(`ch_${session.subscription}`, { id: `ch_${session.subscription}`, customer: session.customer!, amount: session.amount_total, amount_refunded: 0, refunded: false, status: "succeeded" });
    return session;
  }

  /** A refund made in Stripe's dashboard (not through dl). */
  refundInDashboard(chargeId: string): void {
    const charge = this.charges.get(chargeId)!;
    charge.amount_refunded = charge.amount;
    charge.refunded = true;
  }

  override handle(path: string, form: URLSearchParams, method: string): Response {
    if (this.failOn && this.failOn.method === method && this.failOn.path.test(path)) {
      return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
    }
    const page = (data: unknown[]) => Response.json({ object: "list", data, has_more: false });
    if (method === "GET" && path === "/v1/subscriptions") {
      return page([...this.subscriptions.values()].filter((sub) => sub.customer === form.get("customer")).map((sub) => this.subscriptionObject(sub)));
    }
    if (method === "GET" && path === "/v1/charges") return page([...this.charges.values()].filter((charge) => charge.customer === form.get("customer")));
    let match = /^\/v1\/customers\/(.+)$/.exec(path);
    if (method === "DELETE" && match) {
      if (this.deletedCustomers.has(match[1]!)) return Response.json({ error: { code: "resource_missing", message: `No such customer: '${match[1]}'` } }, { status: 404 });
      this.deletedCustomers.add(match[1]!);
      return Response.json({ id: match[1], deleted: true });
    }
    match = /^\/v1\/invoices\/(.+)$/.exec(path);
    if (method === "GET" && match) {
      const sub = [...this.subscriptions.values()].find((entry) => entry.latest_invoice === match![1]);
      return Response.json({ id: match[1], payment_intent: `pi_for_${match[1]}`, customer: sub?.customer ?? null });
    }
    if (method === "POST" && path === "/v1/refunds" && form.get("charge")) {
      const charge = this.charges.get(form.get("charge")!);
      if (!charge) return Response.json({ error: { code: "resource_missing", message: "No such charge" } }, { status: 404 });
      if (charge.refunded) return Response.json({ error: { type: "invalid_request_error", code: "charge_already_refunded", message: `Charge ${charge.id} has already been refunded.` } }, { status: 400 });
      const amount = Number(form.get("amount") ?? charge.amount - charge.amount_refunded);
      charge.amount_refunded += amount;
      charge.refunded = charge.amount_refunded >= charge.amount;
      this.refunds.push(form);
      return Response.json({ id: `re_${this.refunds.length}`, amount, charge: charge.id });
    }
    return super.handle(path, form, method);
  }
}

const GH = { id: 5005, login: "octo", email: "octo@example.com" };

/** The #growth Slack webhook (ENG-485, ENG-560): money in and money out both post here. */
const GROWTH = "https://hooks.slack.com/services/T000/B000/growth";
const growthPosts = (service: Service): string[] =>
  service.calls.webhooks.filter((call) => call.url === GROWTH).map((call) => String(call.body.text ?? ""));

async function world() {
  const service = await createService({ ...PAID_VARS, GROWTH_WEBHOOK_URL: GROWTH }, { userEmail: true });
  const stripe = new ResetStripe(service);
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  const admin = await adminCookie(service);
  return { service, stripe, admin };
}

/** Buys a plan and claims it with a GitHub sign-in on dl.new; the first invoice paid; one chat request. */
async function paidGithubPerson(service: Service, stripe: ResetStripe) {
  const session = await buy(service, stripe, "starter", GH.email);
  const fragment = await githubRoundTrip(service, GH);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as SessionResponse;
  assert.equal(body.created, true);
  const account = parseAccountId(body.account.accountId)!;
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  const paid = await webhook(service, "invoice.paid", {
    id: subscription.latest_invoice,
    object: "invoice",
    customer: session.customer,
    subscription: session.subscription,
    amount_paid: session.amount_total,
    total_excluding_tax: session.amount_total,
    billing_reason: "subscription_create",
    lines: { data: [{ price: { id: subscription.price }, amount: session.amount_total, period: { end: subscription.current_period_end } }] },
  });
  assert.equal(paid.status, 200);
  const key = ((await (await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" } })).json()) as { key: string }).key;
  service.setLuminal(() => completion(luminalUsage(1000, 50, 0)));
  assert.equal((await service.request("POST", "/v1/chat/completions", { token: key, headers: { "user-agent": "opencode/1.2" }, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } })).status, 200);
  await service.settle();
  return { session, account, token: body.token, key };
}

const reset = (service: Service, cookie: string, githubId: number, body: unknown) => service.request("POST", `/admin/people/${githubId}/reset`, { headers: { cookie }, body });
const db = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;
const count = (database: Db, query: string, ...args: unknown[]) => Number(database.prepare(query).get(...args)!.n);

/** Rows anywhere in the Directory that still point at the account or the person's Stripe objects. */
function leftovers(database: Db, account: number, customer: string, subscription: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { name } of database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '_cf_%'").all() as Array<{ name: string }>) {
    if (name === "config_log") continue;
    const columns = (database.prepare("SELECT name FROM pragma_table_info(?)").all(name) as Array<{ name: string }>).map((row) => row.name);
    const where: string[] = [];
    const args: unknown[] = [];
    for (const column of ["github_id", "account", "claimed_by", "referred_id"]) if (columns.includes(column)) where.push(`${column} = ?`), args.push(account);
    for (const column of ["customer_id"]) if (columns.includes(column)) where.push(`${column} = ?`), args.push(customer);
    for (const column of ["subscription_id"]) if (columns.includes(column)) where.push(`${column} = ?`), args.push(subscription);
    if (name === "identities") where.push("subject = ?"), args.push(String(GH.id));
    if (where.length === 0) continue;
    const n = count(database, `SELECT COUNT(*) AS n FROM "${name}" WHERE ${where.join(" OR ")}`, ...args);
    if (n > 0) out[name] = n;
  }
  return out;
}

describe("POST /admin/people/:githubId/reset", () => {
  it("cancels the subscription, refunds the charge, deletes the customer, then every row, money included", async () => {
    const { service, stripe, admin } = await world();
    const { session, account, key, token } = await paidGithubPerson(service, stripe);
    const directoryDb = db(service);
    assert.equal(count(directoryDb, "SELECT COUNT(*) AS n FROM payments WHERE github_id = ?", account), 1, "the setup recorded a payment");
    assert.equal(count(directoryDb, "SELECT COUNT(*) AS n FROM customers WHERE github_id = ?", account), 1);
    assert.equal((await service.request("POST", "/web/billing/refund-request", { token, body: { reason: "demo" } })).status, 200);

    // The plain delete still refuses a paying person.
    assert.equal(await errorCode(await service.request("POST", `/admin/people/${GH.id}/delete`, { headers: { cookie: await adminCookie(service) }, body: { confirmLogin: GH.login } })), "active_subscription");

    const response = await reset(service, admin, GH.id, { confirmLogin: "@Octo" });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { reset: boolean; githubId: number; login: string; stripe: Record<string, number>; removed: Record<string, number> };
    assert.equal(body.reset, true);
    assert.equal(body.githubId, GH.id);
    assert.equal(body.login, GH.login);
    assert.deepEqual(body.stripe, { subscriptionsCanceled: 1, refunds: 1, refundedCents: session.amount_total, customersDeleted: 1 });
    assert.ok(session.amount_total > 0);
    assert.equal(body.removed["directory.payments"], 1);
    assert.equal(body.removed["directory.customers"], 1);
    assert.equal(body.removed["directory.paid_checkouts"], 1);
    assert.equal(body.removed["directory.refund_requests"], 1);
    assert.equal(body.removed["directory.people"], 1);
    assert.equal(body.removed["directory.identities"], 1);
    assert.equal(body.removed["account.billing"], 1);

    // Stripe: canceled, refunded in full with an idempotency key, customer gone.
    assert.equal(stripe.subscriptions.get(session.subscription!)!.status, "canceled");
    assert.equal(stripe.charges.get(`ch_${session.subscription}`)!.refunded, true);
    assert.ok(stripe.deletedCustomers.has(session.customer!));
    const refundCall = service.calls.stripe.find((call) => call.path === "/v1/refunds" && call.method === "POST")!;
    assert.match(refundCall.headers["idempotency-key"]!, /^reset-refund-ch_/);
    // ENG-1295: the admin reset marks the cancellation, so cancel_why never emails a reset person.
    assert.deepEqual(
      { ...(directoryDb.prepare("SELECT kind FROM billing_events WHERE id = ?").get(`cancel-source:${session.subscription}`) as { kind: string }) },
      { kind: "admin_reset" },
    );

    // Nothing left that points at them; the key stops.
    assert.deepEqual(leftovers(directoryDb, account, session.customer!, session.subscription!), {});
    assert.equal(await errorCode(await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [] } })), "invalid_key");
    const log = directoryDb.prepare("SELECT key, changed_by FROM config_log WHERE key LIKE 'person_reset:%'").all().map((row) => ({ ...row }));
    assert.deepEqual(log, [{ key: `person_reset:${GH.id}:${GH.login}`, changed_by: ADMIN_ID }]);

    // Again: nobody left.
    assert.equal((await reset(service, admin, GH.id, { confirmLogin: GH.login })).status, 404);
  });

  it("a reset's refund posts one #growth line per refunded charge, with no email, name or id (ENG-560)", async () => {
    const { service, stripe, admin } = await world();
    const { session } = await paidGithubPerson(service, stripe);
    const response = await reset(service, admin, GH.id, { confirmLogin: GH.login });
    assert.equal(response.status, 200, await response.clone().text());
    const lines = growthPosts(service).filter((text) => text.startsWith("Refund"));
    assert.equal(lines.length, 1, growthPosts(service).join("\n---\n"));
    assert.equal(lines[0], `Refund — $${session.amount_total / 100} (account-reset)\nMoney out, not revenue.\ncc <@U0CN6QB1P8Q>`);
    // Never the customer's email, login, account or Stripe ids.
    assert.ok(!lines[0]!.includes(GH.email), lines[0]);
    assert.ok(!lines[0]!.includes(GH.login), lines[0]);
    assert.ok(!lines[0]!.includes(session.customer!), lines[0]);
    assert.ok(!lines[0]!.includes(session.subscription!), lines[0]);
    // And the refund is still never a payment row.
    assert.ok(!/New subscription|Renewal|Plan change|Top-up/.test(lines[0]!), lines[0]);
  });

  it("is fine with a charge refunded and a subscription canceled in Stripe already", async () => {
    const { service, stripe, admin } = await world();
    const { session } = await paidGithubPerson(service, stripe);
    stripe.refundInDashboard(`ch_${session.subscription}`);
    stripe.subscriptions.get(session.subscription!)!.status = "canceled";
    const response = await reset(service, admin, GH.id, { confirmLogin: GH.login });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { stripe: Record<string, number> };
    assert.deepEqual(body.stripe, { subscriptionsCanceled: 0, refunds: 0, refundedCents: 0, customersDeleted: 1 });
    assert.equal(stripe.refunds.length, 0);
    // No refund happened, so #growth gets no refund line (ENG-560).
    assert.deepEqual(growthPosts(service).filter((text) => text.startsWith("Refund")), []);
  });

  it("ignores Stripe's 'already refunded' and 'No such customer' (a rerun after a partial reset)", async () => {
    const { service, stripe, admin } = await world();
    const { session, account } = await paidGithubPerson(service, stripe);
    // Stripe still lists the charge as refundable but refuses: refunded meanwhile. The customer is gone already.
    const original = stripe.handle.bind(stripe);
    stripe.handle = (path, form, method) => {
      if (method === "POST" && path === "/v1/refunds") return Response.json({ error: { code: "charge_already_refunded", message: "Charge has already been refunded." } }, { status: 400 });
      return original(path, form, method);
    };
    stripe.deletedCustomers.add(session.customer!);
    const response = await reset(service, admin, GH.id, { confirmLogin: GH.login });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(((await response.json()) as { stripe: Record<string, number> }).stripe, { subscriptionsCanceled: 1, refunds: 0, refundedCents: 0, customersDeleted: 0 });
    assert.deepEqual(leftovers(db(service), account, session.customer!, session.subscription!), {});
  });

  it("stops before deleting anything on a Stripe error (502 with what was done), and a rerun finishes", async () => {
    const { service, stripe, admin } = await world();
    const { session, account, key } = await paidGithubPerson(service, stripe);
    stripe.failOn = { method: "POST", path: /^\/v1\/refunds$/ };
    const failed = await reset(service, admin, GH.id, { confirmLogin: GH.login });
    assert.equal(failed.status, 502);
    const error = ((await failed.json()) as { error: { code: string; stripe: Record<string, number> } }).error;
    assert.equal(error.code, "billing_error");
    assert.deepEqual(error.stripe, { subscriptionsCanceled: 1, refunds: 0, refundedCents: 0, customersDeleted: 0 });
    const directoryDb = db(service);
    assert.equal(count(directoryDb, "SELECT COUNT(*) AS n FROM people WHERE github_id = ?", account), 1);
    assert.equal(count(directoryDb, "SELECT COUNT(*) AS n FROM payments WHERE github_id = ?", account), 1);
    assert.equal(count(directoryDb, "SELECT COUNT(*) AS n FROM identities WHERE account = ?", account), 1);
    assert.equal(count(directoryDb, "SELECT COUNT(*) AS n FROM config_log WHERE key LIKE 'person_reset:%'"), 0);
    assert.equal((await service.request("GET", "/v1/models", { token: key })).status, 200, "the key still works");

    stripe.failOn = null;
    const again = await reset(service, admin, GH.id, { confirmLogin: GH.login });
    assert.equal(again.status, 200, await again.clone().text());
    assert.deepEqual(((await again.json()) as { stripe: Record<string, number> }).stripe, { subscriptionsCanceled: 0, refunds: 1, refundedCents: session.amount_total, customersDeleted: 1 });
    assert.deepEqual(leftovers(directoryDb, account, session.customer!, session.subscription!), {});
  });

  it("refuses an admin (409), a wrong login (400) and a non-admin caller", async () => {
    const { service, stripe, admin } = await world();
    const { token } = await paidGithubPerson(service, stripe);
    const self = await reset(service, admin, ADMIN_ID, { confirmLogin: "owner" });
    assert.equal(self.status, 409);
    assert.equal(await errorCode(self), "is_admin");
    const wrong = await reset(service, admin, GH.id, { confirmLogin: "octopus" });
    assert.equal(wrong.status, 400);
    assert.equal(await errorCode(wrong), "login_mismatch");
    assert.equal(await errorCode(await reset(service, admin, GH.id, {})), "invalid_request");
    assert.equal((await reset(service, admin, 999_999, { confirmLogin: "nobody" })).status, 404);
    assert.equal((await reset(service, token, GH.id, { confirmLogin: GH.login })).status, 401);
    // Nothing touched in Stripe or here.
    assert.equal(stripe.refunds.length, 0);
    assert.equal(service.calls.stripe.filter((call) => call.method === "DELETE").length, 0);
    assert.equal((await service.request("GET", "/web/account", { token, headers: DL })).status, 200);
  });

  it("after a reset, a fresh GitHub sign-in is a brand-new person with zero usage", async () => {
    const { service, stripe, admin } = await world();
    const first = await paidGithubPerson(service, stripe);
    assert.equal((await reset(service, admin, GH.id, { confirmLogin: GH.login })).status, 200);

    // Unknown again: GitHub alone doesn't sign in.
    const unknown = await service.request("POST", "/web/auth/github/session", { body: { code: (await githubRoundTrip(service, GH)).slice(7), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(await errorCode(unknown), "no_account");

    const session = await buy(service, stripe, "starter", GH.email);
    const fragment = await githubRoundTrip(service, GH);
    const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice(7), state: PAGE_STATE, sessionId: session.id, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, true);
    assert.notEqual(parseAccountId(body.account.accountId), first.account);
    const week = (await (await service.request("GET", "/web/usage", { token: body.token, headers: DL })).json()) as { totals: { requests: number; countedTokens: number } };
    assert.equal(week.totals.requests, 0);
    assert.equal(week.totals.countedTokens, 0);
    const billing = (await (service.namespaces.ACCOUNT as any).getByName(`acct:${parseAccountId(body.account.accountId)}`).billing()) as { refundedAt: number | null; firstInvoiceId: string | null };
    assert.equal(billing.refundedAt, null);
    assert.equal(billing.firstInvoiceId, stripe.subscriptions.get(session.subscription!)!.latest_invoice, "the new subscription's, not the old one's");
  });
});
