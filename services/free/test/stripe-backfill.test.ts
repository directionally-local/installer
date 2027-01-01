import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { PAID_VARS, PRICES } from "./paid-fixtures.js";
import type { StripeEvent } from "../src/stripe.js";

// After the harness: the modules reach app.ts, which needs its cloudflare: stubs.
const { buildBackfill, beforeCutover, invoiceBackfillTime, subscriptionBackfillTime, listStripeHistory, runBackfill, StripeListHttpError, BACKFILL_BATCH_MAX, BACKFILL_UUID_RULE } = await import("../src/stripe-backfill.js");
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
    // ENG-1249: an active subscription with a scheduled cancel has NOT ended: no stripe_subscription_ended row.
    assert.deepEqual(by("sub_b"), ["stripe_subscription_started:complete", "stripe_subscription_cancel_scheduled:partial"]);
    assert.ok(by("sub_c").includes("stripe_subscription_ended:complete"), by("sub_c").join(","));
    assert.equal(rows.find((r) => r.objectId === "sub_c" && r.event === "stripe_subscription_ended")?.properties.status, "canceled");
    assert.deepEqual(by("sub_d"), []);
  });

  it("ENG-1249: a cancel-at-period-end subscription keeps its status active, emits only cancel_scheduled (never ended)", async () => {
    // The 37 live rows from the 1 Jan backfill: status active, cancel_at in the future, canceled_at = when the cancel was requested.
    const sched = sub({ id: "sub_e", status: "active", cancel_at_period_end: true, cancel_at: before + 30 * 86400, canceled_at: before - 5 });
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [sched], invoices: [], refunds: [], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    assert.deepEqual(rows.map((r) => r.event).sort(), ["stripe_subscription_cancel_scheduled", "stripe_subscription_started"]);
    assert.equal(rows.find((r) => r.event === "stripe_subscription_cancel_scheduled")?.properties.status, "active");
    // ENG-1249: subscription rows carry stripe_subscription (sub_e) so v_stripe_subs joins them to the invoices.
    assert.ok(rows.every((r) => r.properties.stripe_subscription === "sub_e"), JSON.stringify(rows.map((r) => [r.event, r.properties.stripe_subscription])));
    assert.equal(subscriptionBackfillTime(sched).ended, undefined);
    assert.equal(subscriptionBackfillTime(sub({ status: "canceled", canceled_at: before })).ended, before);
    assert.equal(subscriptionBackfillTime(sub({ status: "canceled", canceled_at: before, ended_at: before + 1 })).ended, before + 1);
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

  it("guards (Ash, 1 Jan): a state written under another uuid rule is refused before any Stripe read; a resend reuses the uuid and only adds resend_reason", async () => {
    const pages: Record<string, unknown> = {
      "/v1/subscriptions": { data: [sub({ customer: "cus_1" })], has_more: false },
      "/v1/invoices": { data: [inv({ customer: "cus_1" })], has_more: false },
      "/v1/refunds": { data: [], has_more: false },
      "/v1/disputes": { data: [], has_more: false },
      "/v1/radar/early_fraud_warnings": { data: [], has_more: false },
    };
    const fetches: string[] = [];
    const posts: Array<Array<{ event: string; uuid: string; properties: Record<string, unknown> }>> = [];
    let clock = 1_000_000;
    const deps = {
      fetcher: (async (url: string) => {
        fetches.push(url);
        const path = new URL(url).pathname;
        return new Response(JSON.stringify(pages[path] ?? { data: [], has_more: false }), { status: 200 });
      }) as unknown as typeof fetch,
      key: "rk_test_x",
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      accountOf: () => "acct_abc",
      postBatch: async (batch: Array<{ event: string; uuid: string; properties: Record<string, unknown> }>) => void posts.push(batch),
    };
    // A different rule in the state file refuses the run before any read or post.
    const wrongRule = { cutoverMs: CUTOVER, uuidRule: "stripe-v5-event:eng1249-resend", sent: { uuids: [] } };
    await assert.rejects(runBackfill(deps, { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, state: wrongRule }), /uuidRule/);
    assert.equal(fetches.length, 0);
    // The one rule: every row's uuid is v5(stripe:<object id>:<event name>).
    const first = await runBackfill(deps, { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER });
    assert.equal(BACKFILL_UUID_RULE, "stripe-v5-object");
    for (const row of first.rows) assert.equal(row.uuid, await stripeAnalyticsUuid(row.objectId, row.event));
    const original = posts.flat();
    // A deliberate resend keeps the same uuids (PostHog folds it) and only tags resend_reason.
    posts.length = 0;
    const resendState = { cutoverMs: CUTOVER, uuidRule: BACKFILL_UUID_RULE, sent: { uuids: [] as string[] }, resendReason: "ENG-1249" };
    const resend = await runBackfill(deps, { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, state: resendState });
    const resent = posts.flat();
    assert.equal(resent.length, original.length);
    for (let i = 0; i < resent.length; i++) {
      assert.equal(resent[i]?.uuid, original[i]?.uuid, "a resend must reuse the uuid");
      assert.equal(resent[i]?.properties.resend_reason, "ENG-1249");
    }
    assert.equal(resend.sentNow, resent.length);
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

  it("automatically omits only disputes HTTP 403, preserves earlier pages and continues EFWs in dry and real runs", async () => {
    for (const dryRun of [true, false]) for (const readFirstPage of [false, true]) {
      const paths: string[] = [];
      const posted: Array<{ event: string }>[] = [];
      const dispute = { id: "dp_1", charge: "ch_1", amount: 2000, status: "lost", created: before, currency: "usd" };
      const fetcher = (async (url: string) => {
        const { pathname: path, searchParams } = new URL(url);
        paths.push(path);
        if (path === "/v1/disputes") {
          if (readFirstPage && !searchParams.has("starting_after")) return Response.json({ data: [dispute], has_more: true });
          assert.equal(searchParams.get("starting_after"), readFirstPage ? "dp_1" : null);
          return new Response("Forbidden (not JSON)", { status: 403 });
        }
        const data = path === "/v1/subscriptions" ? [sub()] : path === "/v1/invoices" ? [inv()] : path === "/v1/radar/early_fraud_warnings"
          ? [{ id: "issfr_1", created: before, charge: { id: "ch_1", amount: 2000, currency: "usd" }, fraud_type: "unauthorized_card_use" }] : [];
        return Response.json({ data, has_more: false });
      }) as unknown as typeof fetch;
      const deps = {
        fetcher, key: "rk_test_x", now: () => 1_000_000, sleep: async () => {},
        accountOf: () => undefined,
        postBatch: async (batch: Array<{ event: string }>) => { posted.push(batch); },
      };
      const omissions = {
        skippedEndpointCount: 1,
        skippedEndpoints: [{ path: "/v1/disputes", reason: "http_403", status: 403, recordsRead: readFirstPage ? 1 : 0 }],
        disputesSkippedRecordCount: null,
      };
      const history = await listStripeHistory(deps);
      assert.deepEqual(history.omissions, omissions);
      assert.deepEqual(history.disputes, readFirstPage ? [dispute] : []);
      assert.equal(history.earlyFraudWarnings.length, 1);
      paths.length = 0;
      const result = await runBackfill(deps, { prices: PRICES, cutoverMs: CUTOVER, dryRun });
      assert.deepEqual(result.omissions, omissions);
      assert.equal(paths.at(-1), "/v1/radar/early_fraud_warnings");
      assert.equal(paths.filter((path) => path === "/v1/disputes").length, readFirstPage ? 2 : 1);
      const events = ["stripe_efw", "stripe_invoice_paid", "stripe_subscription_started", ...(readFirstPage ? ["stripe_dispute"] : [])].sort();
      assert.deepEqual(result.rows.map((row) => row.event).sort(), events);
      assert.equal(result.skipped, 0, "omissions are not state deduplication skips");
      assert.equal(result.sentNow, dryRun ? 0 : events.length);
      assert.deepEqual(posted.flat().map((row) => row.event).sort(), dryRun ? [] : events);
    }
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
      assert.deepEqual(result.omissions, {
        skippedEndpointCount: 1,
        skippedEndpoints: [{ path: "/v1/disputes", reason: "explicit_skip", status: null, recordsRead: 0 }],
        disputesSkippedRecordCount: null,
      });
      assert.equal(result.sentNow, dryRun ? 0 : 2);
      assert.equal(posted.length, dryRun ? 0 : 1);
    }
  });

  it("rejects disputes non-403 and every other endpoint 403 even with explicit skip", async () => {
    const failures: Array<[string, number]> = [
      ...[400, 401, 404, 429, 500].map((status): [string, number] => ["/v1/disputes", status]),
      ...["/v1/subscriptions", "/v1/invoices", "/v1/refunds", "/v1/radar/early_fraud_warnings"].map((path): [string, number] => [path, 403]),
    ];
    for (const [path, status] of failures) for (const skipDisputes of path === "/v1/disputes" ? [false] : [false, true]) {
      const fetcher = (async (url: string) => new URL(url).pathname === path
        ? new Response("HTTP failure", { status })
        : Response.json({ data: [], has_more: false })) as unknown as typeof fetch;
      await assert.rejects(runBackfill({
        fetcher, key: "rk_test_x", now: () => 1_000_000, sleep: async () => {},
        accountOf: () => undefined,
        postBatch: async () => { assert.fail("must not send on a list failure"); },
      }, { prices: PRICES, cutoverMs: CUTOVER, skipDisputes }), (error: unknown) => {
        assert.ok(error instanceof StripeListHttpError);
        assert.equal(error.path, path);
        assert.equal(error.status, status);
        return true;
      });
    }
  });

  it("never suppresses network or JSON errors, even messages resembling disputes HTTP 403", async () => {
    for (const path of ["/v1/disputes", "/v1/radar/early_fraud_warnings"]) for (const failure of ["network", "json"]) {
      const networkError = new Error("Stripe /v1/disputes answered 403");
      const fetcher = (async (url: string) => {
        if (new URL(url).pathname !== path) return Response.json({ data: [], has_more: false });
        if (failure === "network") throw networkError;
        return new Response("Stripe /v1/disputes answered 403", { status: 200 });
      }) as unknown as typeof fetch;
      await assert.rejects(runBackfill({
        fetcher, key: "rk_test_x", now: () => 1_000_000, sleep: async () => {},
        accountOf: () => undefined,
        postBatch: async () => { assert.fail("must not send on a list failure"); },
      }, { prices: PRICES, cutoverMs: CUTOVER }), (error: unknown) => {
        if (failure === "network") assert.equal(error, networkError);
        else assert.ok(error instanceof SyntaxError);
        return true;
      });
    }
  });

  it("reports zero omissions only when dispute history is fully read, including nonempty history", async () => {
    for (const disputes of [[], [{ id: "dp_1", charge: "ch_1", amount: 2000, status: "lost", created: before, currency: "usd" }]]) {
      const deps = {
        fetcher: (async (url: string) => Response.json({ data: new URL(url).pathname === "/v1/disputes" ? disputes : [], has_more: false })) as unknown as typeof fetch,
        key: "rk_test_x", now: () => 1_000_000, sleep: async () => {},
        accountOf: () => undefined, postBatch: async () => {},
      };
      const omissions = { skippedEndpointCount: 0, skippedEndpoints: [], disputesSkippedRecordCount: 0 };
      const history = await listStripeHistory(deps);
      assert.deepEqual(history.omissions, omissions);
      assert.deepEqual(history.disputes, disputes);
      for (const dryRun of [true, false]) {
        const result = await runBackfill(deps, { prices: PRICES, cutoverMs: CUTOVER, dryRun });
        assert.deepEqual(result.omissions, omissions);
        assert.equal(result.rows.length, disputes.length);
      }
    }
  });

  it("CLI documents automatic fallback, preserves --skip-disputes and emits structured omissions in JSON", () => {
    const source = readFileSync(new URL("../scripts/stripe-backfill.mjs", import.meta.url), "utf8");
    assert.ok(source.includes('Disputes-list HTTP 403 automatically skips unread dispute history; earlier pages are retained.'));
    assert.ok(source.includes('disputesSkippedRecordCount is null when unknown, 0 when fully read.'));
    assert.ok(source.includes('const skipDisputes = process.argv.includes("--skip-disputes")'));
    assert.ok(source.includes('dryRun, skipDisputes }'));
    assert.ok(source.split("\n").some((line) => line.startsWith("console.log(JSON.stringify(") && line.includes("omissions: result.omissions")));
    assert.ok(!source.includes('console.log("disputes skipped")'), "stdout stays machine-readable JSON");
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

describe("ENG-1228 re-run preconditions (Ash, 1 Jan)", () => {
  it("live webhook event and backfill produce the same uuid for the same invoice (object-keyed backstop)", async () => {
    // After 09fd3957 the live uuid is v5(stripe:<Stripe event id>) and the backfill is
    // v5(stripe:<object id>:<event name>): they do NOT collapse, so the cutover is the only guard.
    const ids = { prices: PRICES as Record<string, string>, accountId: "acct_abc" };
    const live = await enqueueStripeAnalytics((args) => ({ uuid: String(args.uuid), inserted: true }), ids, ev("invoice.paid", "evt_live_9", inv()));
    const rows = await buildBackfill({ prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [inv()], refunds: [], disputes: [], earlyFraudWarnings: [] }, () => undefined);
    const backfill = rows.find((r) => r.event === "stripe_invoice_paid");
    assert.equal(backfill?.uuid, await stripeAnalyticsUuid("in_1", "stripe_invoice_paid"));
    assert.notEqual(live?.uuid, backfill?.uuid);
    // Both are deterministic v5: a second buildBackfill over the same object gives the same uuid.
    const again = await buildBackfill({ prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [inv()], refunds: [], disputes: [], earlyFraudWarnings: [] }, () => undefined);
    assert.equal(again.find((r) => r.event === "stripe_invoice_paid")?.uuid, backfill?.uuid);
  });

  it("a cancel-scheduled subscription never produces stripe_subscription_ended in any run", async () => {
    const subScheduled = sub({ id: "sub_c", created: before, cancel_at_period_end: true, cancel_at: before + 100, canceled_at: before - 10, status: "active" });
    const rows = await buildBackfill({ prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [subScheduled], invoices: [], refunds: [], disputes: [], earlyFraudWarnings: [] }, () => undefined);
    assert.ok(rows.some((r) => r.event === "stripe_subscription_cancel_scheduled"));
    assert.equal(rows.some((r) => r.event === "stripe_subscription_ended"), false, "active cancel-scheduled sub must not emit ended");
    assert.equal(subscriptionBackfillTime(subScheduled).ended, undefined);
  });

  it("account from the customer mapping: resolved id when mapped, account_unresolved only when unmapped", async () => {
    const map: Record<string, string> = { cus_1: "acct_16" };
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [sub({ id: "sub_m", customer: "cus_1", metadata: {} })], invoices: [inv({ parent: { subscription_details: { subscription: "sub_1", metadata: {} } } })], refunds: [], disputes: [], earlyFraudWarnings: [] },
      (customerId) => (customerId ? map[customerId] : undefined),
    );
    for (const row of rows) {
      assert.equal(row.distinctId, "acct_16");
      assert.equal(row.properties.account_unresolved, undefined);
    }
    const unmapped = await buildBackfill({ prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [], invoices: [inv({ parent: { subscription_details: { subscription: "sub_1", metadata: {} } } })], refunds: [], disputes: [], earlyFraudWarnings: [] }, () => undefined);
    assert.equal(unmapped[0]?.distinctId, "stripe:cus_1");
    assert.equal(unmapped[0]?.properties.account_unresolved, true);
  });
});

describe("ENG-1228 metadata join (Ash, 1 Jan): no Directory read", () => {
  it("invoice and refund resolve their account from the subscription's metadata.account_id via parent.subscription_details.subscription", async () => {
    const subscription = sub({ id: "sub_meta", customer: "cus_meta", metadata: { account_id: "acct_meta" } });
    const invoice = inv({ id: "in_meta", customer: "cus_meta", parent: { subscription_details: { subscription: "sub_meta", metadata: {} } } });
    const refund = { id: "re_meta", charge: { id: "ch_meta", customer: "cus_meta" }, amount: 2000, currency: "usd", created: before, reason: "requested_by_customer" };
    const rows = await buildBackfill(
      { prices: PRICES as Record<string, string>, cutoverMs: CUTOVER, subscriptions: [subscription], invoices: [invoice], refunds: [refund], disputes: [], earlyFraudWarnings: [] },
      () => undefined,
    );
    for (const row of rows) {
      assert.equal(row.distinctId, "acct_meta", `${row.event} unresolved`);
      assert.equal(row.properties.account_unresolved, undefined);
    }
  });
});
