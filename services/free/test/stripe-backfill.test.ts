import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { PAID_VARS, PRICES } from "./paid-fixtures.js";
import type { StripeEvent } from "../src/stripe.js";

// After the harness: the modules reach app.ts, which needs its cloudflare: stubs.
const { buildBackfill, beforeCutover, invoiceBackfillTime, runBackfill, BACKFILL_BATCH_MAX } = await import("../src/stripe-backfill.js");
const { stripeAnalyticsUuid, enqueueStripeAnalytics } = await import("../src/stripe-analytics.js");

const CUTOVER = Date.parse("2027-01-01T02:30:00Z");
const before = Math.floor(CUTOVER / 1000) - 3600;
const after = Math.floor(CUTOVER / 1000) + 3600;

const sub = (extra: Record<string, unknown> = {}) => ({
  id: "sub_1",
  customer: "cus_1",
  created: before,
  status: "active",
  cancel_at_period_end: false,
  metadata: { account_id: "acct_abc" },
  items: { data: [{ price: { id: PRICES.plus } }] },
  ...extra,
});
const inv = (extra: Record<string, unknown> = {}) => ({
  id: "in_1",
  customer: "cus_1",
  created: before,
  status: "paid",
  currency: "usd",
  amount_paid: 2000,
  total: 2000,
  tax: 0,
  billing_reason: "subscription_cycle",
  status_transitions: { paid_at: before },
  lines: { data: [{ price: { id: PRICES.plus }, amount: 2000, period: { start: before, end: before + 30 * 86400 } }] },
  parent: { subscription_details: { subscription: "sub_1", metadata: { account_id: "acct_abc" } } },
  ...extra,
});

describe("stripe backfill (ENG-1228)", () => {
  it("rebuilds events from objects, backfill=true and fidelity labels", async () => {
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [sub()], invoices: [inv()], refunds: [], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    const names = rows.map((r) => r.event).sort();
    assert.deepEqual(names, ["stripe_invoice_paid", "stripe_subscription_started"]);
    for (const row of rows) {
      assert.equal(row.properties.backfill, true);
      assert.equal(row.properties.fidelity, "complete");
      assert.equal(row.distinctId, "acct_abc");
    }
    const paid = rows.find((r) => r.event === "stripe_invoice_paid");
    assert.equal(paid?.properties.plan, "plus");
    assert.equal(paid?.properties.list_cents, 2000);
    // Same uuid rule as the live webhook: a live event for the same invoice collapses to one row.
    assert.equal(paid?.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
  });

  it("cutover compares event time, not period end: paid before cutover, period ending after → included", async () => {
    const paidBefore = inv({ status_transitions: { paid_at: before }, period_end: after, lines: { data: [{ price: { id: PRICES.plus }, amount: 2000, period: { start: before, end: after } }] } });
    const paidAfter = inv({ id: "in_2", status_transitions: { paid_at: after } });
    assert.equal(invoiceBackfillTime(paidBefore), before);
    assert.equal(beforeCutover(invoiceBackfillTime(paidBefore), CUTOVER), true);
    assert.equal(beforeCutover(invoiceBackfillTime(paidAfter), CUTOVER), false);
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [paidBefore, paidAfter], refunds: [], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    assert.deepEqual(rows.map((r) => r.event), ["stripe_invoice_paid"]);
    assert.equal(rows[0]?.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
  });

  it("subscriptions: started before cutover complete; scheduled cancel partial; ended before cutover; created after cutover excluded", async () => {
    const started = sub({ id: "sub_a", created: before });
    const scheduled = sub({ id: "sub_b", created: before, cancel_at_period_end: true, cancel_at: before + 100, canceled_at: before - 10 });
    const ended = sub({ id: "sub_c", created: before, status: "canceled", canceled_at: before });
    const later = sub({ id: "sub_d", created: after });
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [started, scheduled, ended, later], invoices: [], refunds: [], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    const by = (id: string) => rows.filter((r) => r.objectId === id).map((r) => `${r.event}:${String(r.properties.fidelity)}`);
    assert.deepEqual(by("sub_a"), ["stripe_subscription_started:complete"]);
    assert.ok(by("sub_b").includes("stripe_subscription_cancel_scheduled:partial"), by("sub_b").join(","));
    assert.ok(by("sub_c").includes("stripe_subscription_ended:complete"), by("sub_c").join(","));
    assert.deepEqual(by("sub_d"), []);
  });

  it("refunds come from /v1/refunds as their own objects; disputes and EFWs from their created time", async () => {
    const rows = await buildBackfill(
      {
        prices: PRICES as Record<string, string>,
        cutoverMs: CUTOVER,
        subscriptions: [],
        invoices: [],
        refunds: [{ id: "re_1", charge: { id: "ch_1", customer: "cus_1" }, amount: 2000, currency: "usd", created: before, reason: "requested_by_customer" }],
        disputes: [{ id: "dp_1", charge: "ch_1", amount: 2000, status: "lost", created: before, currency: "usd", customer: "cus_1" }],
        earlyFraudWarnings: [{ id: "issfr_1", charge: { id: "ch_1", customer: "cus_1", amount: 2000, currency: "usd" }, fraud_type: "unauthorized_card_use", created: before }],
      },
      (customerId) => (customerId === "cus_1" ? "acct_abc" : undefined),
    );
    const by = Object.fromEntries(rows.map((r) => [r.objectId, r.event]));
    assert.equal(by.re_1, "stripe_refund");
    assert.equal(by.dp_1, "stripe_dispute");
    assert.equal(by.issfr_1, "stripe_efw");
    const refund = rows.find((r) => r.objectId === "re_1");
    assert.equal(refund?.uuid, await stripeAnalyticsUuid("re_1", "stripe_refund"));
    assert.equal(refund?.distinctId, "acct_abc");
    assert.equal(refund?.properties.amount_cents, 2000);
    const efw = rows.find((r) => r.objectId === "issfr_1");
    assert.equal(efw?.properties.amount_cents, 2000);
  });

  it("paid_at falling back to created → fidelity partial; plan change from proration lines → stripe_subscription_changed partial", async () => {
    const legacy = inv({ status_transitions: undefined, paid_at: before });
    const change = inv({
      id: "in_chg",
      billing_reason: "subscription_update",
      lines: { data: [
        { price: { id: PRICES.plus }, amount: -1000, proration: true },
        { price: { id: PRICES.max }, amount: 4000, proration: true },
        { price: { id: PRICES.max }, amount: 6000, proration: false },
      ] },
    });
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [legacy, change], refunds: [], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    const legacyRow = rows.find((r) => r.objectId === "in_1" && r.event === "stripe_invoice_paid");
    assert.equal(legacyRow?.properties.fidelity, "partial");
    const chg = rows.find((r) => r.event === "stripe_subscription_changed");
    assert.ok(chg, "no plan-change row");
    assert.equal(chg?.uuid, await stripeAnalyticsUuid("in_chg", "stripe_subscription_changed"));
    assert.equal(chg?.properties.from_plan, "plus");
    assert.equal(chg?.properties.to_plan, "max");
    assert.equal(chg?.properties.proration_cents, 4000);
    assert.equal(chg?.properties.fidelity, "partial");
    // no account metadata: stripe:<cus> + account_unresolved, never stripe_customer:
    const unresolved = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [inv({ parent: { subscription_details: { subscription: "sub_1", metadata: {} } } })], refunds: [], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    const paid = unresolved.find((r) => r.event === "stripe_invoice_paid");
    assert.equal(paid?.distinctId, "stripe:cus_1");
    assert.equal(paid?.properties.account_unresolved, true);
    assert.ok(!JSON.stringify(unresolved).includes("stripe_customer:"));
  });

  it("live rows are keyed on the Stripe event id and backfill rows on the object: they never collide; the cutover is the guard", async () => {
    const ids = { prices: PRICES as Record<string, string>, accountId: "acct_abc" };
    const live = await enqueueStripeAnalytics((args) => ({ uuid: String(args.uuid), inserted: true }), ids, ev("invoice.paid", "evt_live_1", inv()));
    const rows = await buildBackfill({ prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [inv()], refunds: [], disputes: [], earlyFraudWarnings: [] }, () => undefined);
    const backfill = rows.find((r) => r.event === "stripe_invoice_paid");
    assert.equal(backfill?.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
    assert.notEqual(live?.uuid, backfill?.uuid);
    // Event time before the cutover -> backfill; at or after -> left to live.
    const after2 = await buildBackfill({ prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [inv({ id: "in_late", status_transitions: { paid_at: Math.floor(CUTOVER / 1000) } })], refunds: [], disputes: [], earlyFraudWarnings: [] }, () => undefined);
    assert.equal(after2.length, 0);
  });

  it("no PII in a backfilled payload", async () => {
    const rows = await buildBackfill(
      {
        prices: PRICES as Record<string, string>,
        cutoverMs: CUTOVER,
        subscriptions: [sub({ customer_email: "leak@example.com", customer_name: "Leak Person" })],
        invoices: [inv({ customer_email: "leak@example.com", customer_address: { line1: "1 Leak Street" } })],
        refunds: [],
        disputes: [],
        earlyFraudWarnings: [],
      },
      () => undefined,
    );
    const text = JSON.stringify(rows);
    for (const forbidden of ["leak@example.com", "Leak Person", "Leak Street"]) assert.ok(!text.includes(forbidden), forbidden);
  });

  it("runBackfill is idempotent and batched with historical_migration=true; ≤1 req/s pacing", async () => {
    const pages: Record<string, unknown> = {
      "/v1/subscriptions": { data: [sub({ customer: "cus_1" })], has_more: false },
      "/v1/invoices": { data: [inv({ customer: "cus_1" }), inv({ id: "in_2", status_transitions: { paid_at: after } })], has_more: false },
      "/v1/refunds": { data: [], has_more: false },
      "/v1/disputes": { data: [], has_more: false },
      "/v1/radar/early_fraud_warnings": { data: [], has_more: false },
    };
    const calls: number[] = [];
    const posts: Array<{ batch: unknown[]; historical: boolean }> = [];
    let clock = 1_000_000;
    const fetcher = (async (url: string) => {
      calls.push(clock);
      clock += 10; // fast responses; the pacer must still space the requests
      const path = new URL(url).pathname;
      return new Response(JSON.stringify(pages[path] ?? { data: [], has_more: false }), { status: 200 });
    }) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const deps = {
      fetcher,
      key: "rk_test_x",
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      accountOf: (customerId: string | undefined) => (customerId === "cus_1" ? "acct_abc" : undefined),
      postBatch: async (batch: Array<{ event: string; uuid: string }>, historical: boolean) => void posts.push({ batch, historical }),
    };
    const first = await runBackfill(deps, { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER });
    assert.equal(first.sentNow, 2);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.historical, true);
    // five list endpoints, each after a 1s gap (the first needs no wait)
    assert.equal(calls.length, 5);
    assert.ok(sleeps.length >= 4, sleeps.join(","));
    for (let i = 1; i < calls.length; i++) assert.ok((calls[i] ?? 0) - (calls[i - 1] ?? 0) >= 1000, `gap ${i}: ${(calls[i] ?? 0) - (calls[i - 1] ?? 0)}ms`);
    const state = { cutoverMs: CUTOVER, sent: { uuids: first.rows.map((r) => r.uuid) } };
    const second = await runBackfill(deps, { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, state });
    assert.equal(second.sentNow, 0);
    assert.equal(posts.length, 1);
    assert.equal(BACKFILL_BATCH_MAX, 100);
  });

  it("skipDisputes explicitly omits only dispute history in dry and real runs", async () => {
    for (const dryRun of [true, false]) {
      const paths: string[] = [];
      const posted: unknown[][] = [];
      const fetcher = (async (url: string) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === "/v1/disputes") return new Response("Forbidden", { status: 403 });
        const data = path === "/v1/subscriptions" ? [sub()] : path === "/v1/invoices" ? [inv()] : [];
        return Response.json({ data, has_more: false });
      }) as unknown as typeof fetch;
      const result = await runBackfill({
        fetcher, key: "rk_test_x", now: () => 1_000_000, sleep: async () => {},
        accountOf: () => undefined,
        postBatch: async (batch) => { posted.push(batch); },
      }, { prices: PRICES, cutoverMs: CUTOVER, skipDisputes: true, dryRun });
      assert.deepEqual(paths, ["/v1/subscriptions", "/v1/invoices", "/v1/refunds", "/v1/radar/early_fraud_warnings"]);
      assert.deepEqual(result.rows.map((r) => r.event).sort(), ["stripe_invoice_paid", "stripe_subscription_started"]);
      assert.equal(result.sentNow, dryRun ? 0 : 2);
      assert.equal(posted.length, dryRun ? 0 : 1);
    }
  });

  it("dispute errors fail by default and skipDisputes never hides other endpoint errors", async () => {
    for (const [skipDisputes, deniedPath] of [[false, "/v1/disputes"], [true, "/v1/refunds"], [true, "/v1/radar/early_fraud_warnings"]] as const) {
      const fetcher = (async (url: string) => new URL(url).pathname === deniedPath
        ? new Response("Forbidden", { status: 403 })
        : Response.json({ data: [], has_more: false })) as unknown as typeof fetch;
      await assert.rejects(runBackfill({
        fetcher, key: "rk_test_x", now: () => 1_000_000, sleep: async () => {},
        accountOf: () => undefined,
        postBatch: async () => { assert.fail("must not send on a list failure"); },
      }, { prices: PRICES, cutoverMs: CUTOVER, skipDisputes }), { message: `Stripe ${deniedPath} answered 403` });
    }
  });

  it("CLI exposes --skip-disputes and logs the explicit omission", () => {
    const source = readFileSync(new URL("../scripts/stripe-backfill.mjs", import.meta.url), "utf8");
    assert.ok(source.includes('const skipDisputes = process.argv.includes("--skip-disputes")'));
    assert.ok(source.includes('if (skipDisputes) console.log("disputes skipped")'));
    assert.ok(source.includes('dryRun, skipDisputes }'));
  });

  it("expand is sent as expand[]=… (live Stripe 400s 'Invalid array' on a bare expand=)", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      const q = new URL(url).searchParams;
      // Live Stripe: `expand=data.charge` -> 400; only the bracketed array form is accepted.
      if (q.has("expand") || /[?&]expand=/.test(url)) return new Response(JSON.stringify({ error: { message: "Invalid array" } }), { status: 400 });
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }) as unknown as typeof fetch;
    const deps = {
      fetcher,
      key: "rk_test_x",
      now: () => 1_000_000,
      sleep: async () => {},
      accountOf: () => undefined,
      postBatch: async () => {},
    };
    await runBackfill(deps, { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER });
    assert.equal(urls.length, 5);
    for (const path of ["/v1/refunds?", "/v1/radar/early_fraud_warnings?"]) {
      const url = urls.find((u) => u.includes(path)) ?? "";
      assert.ok(url.includes("expand[]=data.charge"), `${path} must send expand[]: ${url}`);
    }
  });
});

function ev(type: string, id: string, object: Record<string, unknown>): StripeEvent {
  return { id, type, created: before, data: { object } } as StripeEvent;
}
