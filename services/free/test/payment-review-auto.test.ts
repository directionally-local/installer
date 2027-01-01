import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, webhook, type FakeSession, type FakeFailureEvent } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { applyOverrides, RUNTIME_SETTINGS, validateValue } from "../src/runtime-config.js";
import { parseAccountId } from "../src/accounts.js";
import type { Ctx } from "../src/app.js";
import type { PaymentReviewRow } from "../src/payment-review-store.js";
import { PROBE_CRON } from "../src/probes.js";
const { autoReviewDecision, evaluatePaymentReview, runPaymentReviewAuto, runPaymentReviewAutoCron, REVIEW_AUTO_MAX_ROWS, REVIEW_AUTO_WINDOW_MS } = await import("../src/payment-review-auto.js");

const SLACK = "https://hooks.slack.com/services/T000/B000/eng1256-test";
const clean = { fraud: false, blocked: false, failedIntents: 0, cvc: "pass", riskScore: 68, releaseEligible: true };
// Source attributes only: ENG-1256's two 31 Dec cases (MX Visa, same fingerprint,
// CVC pass, score 68, country mismatch, clean history). Entirely synthetic IDs/data;
// these are NOT raw customer exports. See ticket for source attributes, never copy exports here.
const FIXTURES = ["a", "b"].map((suffix) => ({
  id: "ch_eng1256_31dec_" + suffix, object: "charge", status: "succeeded", paid: true,
  captured: true, refunded: false, amount_refunded: 0, disputed: false,
  created: Date.parse("2026-12-31T10:00:00Z") / 1000,
  payment_method_details: { type: "card", card: { brand: "visa", country: "MX", fingerprint: "fp_eng1256_synthetic_mx_visa", checks: { cvc_check: "pass" } } },
  billing_details: { address: { country: "US" } }, outcome: { risk_score: 68, risk_level: "elevated" },
}));

async function world(mode: "off" | "shadow" | "on" = "shadow") {
  const service = await createService({ ...PAID_VARS, PAYMENT_REVIEW_AUTO: mode, EFW_AUTO_REFUND: "false", SLACK_ALERT_WEBHOOK_URL: SLACK }, { userEmail: true, email: true });
  service.clock.now = Date.parse("2026-12-31T12:00:00Z");
  const stripe = new FakeStripe(service);
  const url = new URL("https://free.test/admin/payment-review");
  const c = { request: new Request(url), url, env: service.env, config: readFreeConfig(service.env), now: () => service.clock.now, fetch: service.handlerFetcher, ip: "127.0.0.1", ipNet: "127.0.0.1", base: url.origin, statusCache: { at: 0 }, providersCache: { at: 0 }, emailGapMs: 0 } as unknown as Ctx;
  return { service, stripe, c };
}

async function payment(service: Service, stripe: FakeStripe, fixture = 0) {
  const session = await buy(service, stripe, "plus", "synthetic" + fixture + "@example.com");
  const intent = stripe.paymentIntents.get(session.payment_intent!)!;
  stripe.charges.delete(intent.charge);
  intent.charge = FIXTURES[fixture]!.id;
  const charge = structuredClone({ ...FIXTURES[fixture]!, customer: session.customer });
  stripe.charges.set(charge.id, charge);
  stripe.invoices.get(intent.invoice)!.charge = charge.id;
  return { session, charge, intent };
}

function firstInvoiceEvent(stripe: FakeStripe, session: FakeSession): Record<string, any> {
  const invoice = stripe.invoices.get(stripe.subscriptions.get(session.subscription!)!.latest_invoice!)!;
  return { ...invoice, billing_reason: "subscription_create", total: invoice.amount_paid,
    parent: { subscription_details: { subscription: session.subscription, metadata: session.metadata } },
    lines: { data: [{ price: { id: session.price }, period: { end: stripe.now + 30 * 86400 } }] } };
}

function rowOf(service: Service, session: FakeSession): Promise<PaymentReviewRow> {
  return service.directory().paymentReviewRow(session.subscription!);
}
async function record(service: Service, session: FakeSession, chargeId: string): Promise<PaymentReviewRow> {
  await service.directory().recordPaymentReview({ subscriptionId: session.subscription, invoiceId: "in_first_1", customerId: session.customer, githubId: null, chargeId, signals: ["country_mismatch"], hold: true, at: service.clock.now });
  return rowOf(service, session);
}
function noDestructiveActions(service: Service, stripe: FakeStripe) {
  assert.equal(stripe.refunds.length, 0);
  assert.equal(stripe.expired.length, 0);
  assert.ok(service.calls.stripe.every((call) => call.method !== "DELETE" && call.path !== "/v1/refunds"));
  assert.ok([...stripe.subscriptions.values()].every((sub) => sub.status === "active"));
  assert.deepEqual(service.directory().ctx.storage.sql.exec("SELECT * FROM checkout_failures").toArray(), []);
}
const alertTexts = (s: Service) => s.calls.webhooks.filter((call) => call.url === SLACK).map((call) => String(call.body.text));
function failed(id: string, customer: string, fingerprint: string, created: number): FakeFailureEvent {
  return { id: "evt_" + id, object: "event", type: "payment_intent.payment_failed", created, data: { object: { id, object: "payment_intent", customer, status: "requires_payment_method", created, latest_charge: null, last_payment_error: { payment_method: { id: "pm_synthetic_" + id, object: "payment_method", type: "card", card: { fingerprint } } } } } };
}

describe("ENG-1256 pure ordered tree", () => {
  it("all five rules and precedence", () => {
    const cases = [
      [{ ...clean, fraud: true, blocked: true, cvc: "fail", riskScore: 99 }, 1, "hold"],
      [{ ...clean, blocked: true, cvc: "fail", riskScore: 99 }, 2, "hold"],
      [{ ...clean, failedIntents: 2, cvc: "fail" }, 2, "hold"],
      [{ ...clean, cvc: "fail", riskScore: 99 }, 3, "hold"],
      [{ ...clean, riskScore: 75 }, 4, "hold"],
      [clean, 5, "release"],
    ] as const;
    for (const [evidence, rule, action] of cases) {
      const decision = autoReviewDecision(evidence);
      assert.equal(decision.rule, rule);
      assert.equal(decision.action, action);
      assert.ok(decision.reason);
    }
  });
  it("75 boundary, missing/nonfinite score, null/unchecked CVC and unsupported signals", () => {
    assert.equal(autoReviewDecision({ ...clean, riskScore: 74.999 }).action, "release");
    for (const riskScore of [-1, 75, 100, 101, null, undefined, NaN, Infinity, -Infinity]) assert.equal(autoReviewDecision({ ...clean, riskScore }).rule, 4);
    for (const cvc of [null, undefined, "unchecked", "fail", "PASS"]) assert.equal(autoReviewDecision({ ...clean, cvc }).rule, 3);
    assert.equal(autoReviewDecision({ ...clean, releaseIssue: "unsupported hold signals" }).action, "hold");
    assert.equal(autoReviewDecision({ ...clean, releaseEligible: undefined }).action, "hold");
    assert.equal(autoReviewDecision({ ...clean, fraud: undefined }).rule, 1);
    assert.equal(autoReviewDecision({ ...clean, failedIntents: undefined }).rule, 2);
  });
  it("config defaults, env validation, runtime enum validation and override", async () => {
    const { service } = await world();
    const { PAYMENT_REVIEW_AUTO: _mode, ...configVars } = service.env;
    assert.equal(readFreeConfig(configVars).paymentReviewAuto, "shadow");
    for (const mode of ["off", "shadow", "on"] as const) {
      assert.equal(readFreeConfig({ ...configVars, PAYMENT_REVIEW_AUTO: mode }).paymentReviewAuto, mode);
      assert.equal(validateValue(RUNTIME_SETTINGS.paymentReviewAuto, mode), mode);
      assert.equal(applyOverrides(readFreeConfig(configVars), { paymentReviewAuto: mode }).paymentReviewAuto, mode);
    }
    for (const bad of ["enforce", "", true, 1, null]) assert.equal(validateValue(RUNTIME_SETTINGS.paymentReviewAuto, bad), "invalid");
    assert.throws(() => readFreeConfig({ ...configVars, PAYMENT_REVIEW_AUTO: "enforce" }), /PAYMENT_REVIEW_AUTO/);
  });
});

describe("ENG-1256 evidence", () => {
  it("two synthetic 31 Dec MX Visa fixtures both release with the same fingerprint", async () => {
    const { service, stripe, c } = await world();
    for (const fixture of [0, 1]) {
      const { session } = await payment(service, stripe, fixture);
      await emailSignIn(service, "synthetic" + fixture + "@example.com", session.id);
      assert.deepEqual(await evaluatePaymentReview(c, await rowOf(service, session)), { action: "release", rule: 5, reason: "CVC pass, risk_score <75, complete clean history, supported hold signals" });
    }
    assert.equal(alertTexts(service).length, 2);
    assert.ok(alertTexts(service).every((text) => text.includes("would release (rule 5)")));
    const scans = service.calls.stripe.filter((call) => call.path === "/v1/events");
    assert.ok(scans.length > 0);
    assert.ok(scans.every((call) => !call.form.has("customer") && ![...call.form.keys()].some((key) => key.startsWith("expand")) && call.form.get("type") === "payment_intent.payment_failed" && call.form.get("created[gte]") === String(stripe.now - 86400) && call.form.get("created[lte]") === String(stripe.now)));
    noDestructiveActions(service, stripe);
  });
  for (const kind of ["efw", "dispute"] as const) for (const sameCharge of [true, false]) {
    it(kind + " on held charge or another charge for same customer is rule 1", async () => {
      const { service, stripe, c } = await world();
      const { session, charge } = await payment(service, stripe);
      const row = await record(service, session, charge.id);
      stripe.charges.set("ch_synthetic_other", { id: "ch_synthetic_other", customer: session.customer });
      (kind === "efw" ? stripe.efws : stripe.disputes).push({ id: "evt_synthetic_fraud", charge: sameCharge ? charge.id : "ch_synthetic_other", created: stripe.now });
      const decision = await evaluatePaymentReview(c, row);
      assert.equal(decision.rule, 1);
      assert.equal(decision.action, "hold");
      assert.ok(service.calls.stripe.filter((call) => ["/v1/disputes", "/v1/radar/early_fraud_warnings"].includes(call.path)).every((call) => !call.form.has("customer")));
      noDestructiveActions(service, stripe);
    });
  }
  it("cross-customer fingerprint failures count distinct PI ids within rolling 24h", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const fp = charge.payment_method_details.card.fingerprint;
    stripe.failureEvents.push(failed("pi_synthetic_old", "cus_other", fp, stripe.now - 86401), failed("pi_synthetic_one", "cus_other1", fp, stripe.now - 1));
    assert.equal((await evaluatePaymentReview(c, row)).action, "release");
    stripe.failureEvents.push(failed("pi_synthetic_two", "cus_other2", fp, stripe.now - 86400));
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
    stripe.failureEvents[2] = failed("pi_synthetic_two", session.customer!, "fp_other", stripe.now - 86400);
    assert.equal((await evaluatePaymentReview(c, row)).action, "release", "one fingerprint match plus one customer match is not two of either");
    stripe.failureEvents.push(failed("pi_synthetic_three", session.customer!, "fp_another", stripe.now));
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2, "two customer matches hold even with other fingerprints");
  });
  it("an old PI retried today counts by event time, not PI creation", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const fp = charge.payment_method_details.card.fingerprint;
    const oldPI = failed("pi_old_retried", session.customer!, fp, stripe.now - 1);
    oldPI.data.object.created = stripe.now - 7 * 86400;
    stripe.failureEvents.push(oldPI, failed("pi_other_failure", session.customer!, fp, stripe.now));
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
    oldPI.created = stripe.now - 86401;
    assert.equal((await evaluatePaymentReview(c, row)).action, "release", "failure outside event-time window is excluded");
    oldPI.created = stripe.now + 1;
    assert.equal((await evaluatePaymentReview(c, row)).action, "release", "future event excluded");
  });
  it("repeated failure events for a single PI count once per customer/fingerprint", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const event = failed("pi_repeat", session.customer!, charge.payment_method_details.card.fingerprint, stripe.now);
    const retry = structuredClone(event);
    retry.id = "evt_repeat_retry"; retry.created--;
    stripe.failureEvents.push(event, retry);
    assert.equal((await evaluatePaymentReview(c, row)).action, "release");
    stripe.failureEvents.push(failed("pi_distinct", session.customer!, "fp_other", stripe.now));
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
  });
  it("failure snapshots count even when the PI later succeeded and cleared its error", async () => {
    const { service, stripe, c } = await world();
    const { session, charge, intent } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    stripe.failureEvents.push(failed(intent.id, session.customer!, charge.payment_method_details.card.fingerprint, stripe.now - 1), failed("pi_other", session.customer!, "fp_other", stripe.now));
    const decision = await evaluatePaymentReview(c, row);
    assert.equal(decision.rule, 2);
    assert.ok(!service.calls.stripe.some((call) => call.path === "/v1/payment_intents" || call.path === "/v1/payment_intents/" + intent.id), "never reads mutable current PI state");
    assert.equal(stripe.charges.get(intent.charge)!.status, "succeeded");
    const current = await stripe.handle("/v1/payment_intents/" + intent.id, new URLSearchParams(), "GET").json() as Record<string, unknown>;
    assert.equal(current.status, "succeeded");
    assert.equal(current.last_payment_error, null);
  });
  it("string PaymentMethod references use bounded GETs and fail closed on lookup or identity errors", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const event = failed("pi_pm_reference", "cus_other", charge.payment_method_details.card.fingerprint, stripe.now);
    const pm = event.data.object.last_payment_error!.payment_method;
    assert.ok(pm && typeof pm !== "string");
    event.data.object.last_payment_error!.payment_method = pm.id;
    stripe.failureEvents.push(event);
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2, "missing PM fails closed");
    stripe.paymentMethods.set(pm.id, pm);
    assert.equal((await evaluatePaymentReview(c, row)).action, "release");
    assert.ok(service.calls.stripe.some((call) => call.path === "/v1/payment_methods/" + pm.id && call.method === "GET"));
    service.setStripe((path, form, method) => path === "/v1/payment_methods/" + pm.id ? Response.json({ ...pm, id: "pm_wrong" }) : stripe.handle(path, form, method));
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
  });
  it("failure event timestamp and snapshot shape are validated", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const event = failed("pi_shape", session.customer!, charge.payment_method_details.card.fingerprint, stripe.now);
    for (const malformed of [
      { ...event, created: "today" }, { ...event, created: -1 }, { ...event, created: stripe.now + 0.5 },
      { ...event, created: null }, { ...event, type: "payment_intent.succeeded" },
      { ...event, data: null }, { ...event, data: { object: { id: "pi_shape" } } },
      { ...event, data: { object: { ...event.data.object, id: null } } },
      { ...event, id: { id: "evt_not_a_string" } },
      { ...event, data: { object: { ...event.data.object, id: { id: "pi_not_a_string" } } } },
      { ...event, data: { object: { ...event.data.object, last_payment_error: { payment_method: { card: { fingerprint: "fp_incomplete_pm" } } } } } },
    ]) {
      service.setStripe((path, form, method) => path === "/v1/events" ? Response.json({ object: "list", data: [malformed], has_more: false }) : stripe.handle(path, form, method));
      const decision = await evaluatePaymentReview(c, row);
      assert.equal(decision.action, "hold"); assert.equal(decision.rule, 2);
    }
  });
  it("PaymentMethod resolutions share the evidence read budget", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    for (let i = 0; i < 50; i++) {
      const event = failed("pi_budget_" + i, "cus_other_" + i, "fp_other_" + i, stripe.now);
      const pm = event.data.object.last_payment_error!.payment_method;
      assert.ok(pm && typeof pm !== "string");
      stripe.paymentMethods.set(pm.id, pm);
      event.data.object.last_payment_error!.payment_method = pm.id;
      stripe.failureEvents.push(event);
    }
    const before = service.calls.stripe.length;
    const decision = await evaluatePaymentReview(c, row);
    assert.equal(decision.rule, 2); assert.match(decision.reason, /budget exhausted/);
    assert.ok(service.calls.stripe.length - before <= 40);
  });
  it("out-of-range, non-number and non-finite Stripe risk scores fail closed", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    for (const score of [-1, 101, "68", true, {}, null, NaN, Infinity, -Infinity]) {
      Object.assign(charge.outcome, { risk_score: score });
      const decision = await evaluatePaymentReview(c, row);
      assert.equal(decision.action, "hold"); assert.equal(decision.rule, 4);
    }
    charge.outcome.risk_score = 0;
    assert.equal((await evaluatePaymentReview(c, row)).action, "release");
  });
  for (const scope of ["customer", "fingerprint"]) it("checkout " + scope + " blocklist is rule 2", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const key = scope === "customer" ? "checkout-customer:" + session.customer : "checkout-fingerprint:" + charge.payment_method_details.card.fingerprint;
    await service.directory().recordCheckoutFailure({ keys: [key], at: service.clock.now, windowMs: 86400000, limit: 1, blockMs: 60000 });
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
  });
  it("missing evidence, refunds, inactive subscriptions and unsupported signals never release", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const original = structuredClone(charge);
    for (const mutate of [
      () => { charge.outcome.risk_score = undefined as any; },
      () => { charge.payment_method_details.card.checks.cvc_check = null as any; },
      () => { charge.refunded = true; },
      () => { charge.amount_refunded = 1; },
      () => { charge.disputed = true; },
      () => { charge.customer = null as any; },
      () => { charge.payment_method_details.card.fingerprint = undefined as any; },
    ]) {
      Object.assign(charge, structuredClone(original)); mutate();
      const decision = await evaluatePaymentReview(c, row);
      assert.equal(decision.action, "hold"); assert.ok(decision.reason);
    }
    Object.assign(charge, structuredClone(original));
    for (const signals of ["[]", '["cvc_fail"]', '["country_mismatch","unknown"]', "bad JSON"]) assert.equal((await evaluatePaymentReview(c, { ...row, signals })).action, "hold");
    stripe.subscriptions.get(session.subscription!)!.status = "canceled";
    assert.match((await evaluatePaymentReview(c, row)).reason, /inactive/);
  });
  for (const endpoint of ["/v1/radar/early_fraud_warnings", "/v1/disputes", "/v1/events"]) {
    it(endpoint + " lookup, malformed and truncated pagination fail closed", async () => {
      const { service, stripe, c } = await world();
      const { session, charge } = await payment(service, stripe);
      const row = await record(service, session, charge.id);
      for (const failure of ["lookup", "malformed", "truncated", "repeated", "empty"]) {
        let page = 0;
        service.setStripe((path, form, method) => {
          if (path !== endpoint) return stripe.handle(path, form, method);
          page++;
          if (failure === "lookup") return Response.json({ error: { message: "synthetic private Stripe detail" } }, { status: 500 });
          if (failure === "malformed") return Response.json({ data: [] });
          if (failure === "empty") return Response.json({ data: [], has_more: true });
          return Response.json({ data: [{ id: "synthetic_page_" + (failure === "repeated" ? 1 : page) }], has_more: true });
        });
        const decision = await evaluatePaymentReview(c, row);
        assert.equal(decision.action, "hold", failure);
        assert.ok(decision.reason);
        assert.doesNotMatch(decision.reason, /private Stripe detail/);
        assert.ok(page <= 3, "bounded pagination");
      }
    });
  }
  it("complete pagination resolves failed latest_charge across customers on page two", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    for (let i = 0; i < 99; i++) stripe.failureEvents.push(failed("pi_synthetic_unrelated_" + i, "cus_unrelated", "fp_unrelated", stripe.now));
    const latest = (id: string) => {
      const event = failed(id, "cus_another", "unused", stripe.now);
      event.data.object.last_payment_error = null;
      event.data.object.latest_charge = "ch_" + id;
      stripe.charges.set("ch_" + id, { id: "ch_" + id, object: "charge", customer: "cus_another", status: "failed", payment_method_details: { card: { fingerprint: charge.payment_method_details.card.fingerprint } } });
      return event;
    };
    stripe.failureEvents.push(latest("pi_synthetic_latest1"));
    assert.equal((await evaluatePaymentReview(c, row)).action, "release");
    stripe.failureEvents.push(latest("pi_synthetic_latest2"));
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
    assert.ok(service.calls.stripe.some((call) => call.path === "/v1/events" && call.form.has("starting_after")));
    service.setStripe((path, form, method) => path === "/v1/events" && form.has("starting_after") ? Response.json({}, { status: 500 }) : stripe.handle(path, form, method));
    const failedPage = await evaluatePaymentReview(c, row);
    assert.equal(failedPage.action, "hold");
    assert.match(failedPage.reason, /lookup failed/);
  });
  it("hung JSON body is bounded, aborted and fails closed", async (t) => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    let signal: AbortSignal | null | undefined;
    let parsing = false;
    const hung = { ...c, fetch: async (_input: string, init?: RequestInit) => {
      signal = init?.signal;
      return { ok: true, json: () => { parsing = true; return new Promise(() => {}); } } as Response;
    } };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = evaluatePaymentReview(hung, row);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(parsing, true);
    t.mock.timers.tick(5000);
    const decision = await pending;
    assert.equal(decision.action, "hold");
    assert.match(decision.reason, /timed out/);
    assert.equal(signal?.aborted, true);
  });
  it("missing fraud charge.customer and failed PI fingerprint fail closed", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    stripe.efws.push({ id: "issfr_synthetic_missing", charge: "ch_synthetic_missing" });
    stripe.charges.set("ch_synthetic_missing", { id: "ch_synthetic_missing" });
    assert.equal((await evaluatePaymentReview(c, row)).rule, 1);
    stripe.efws = [];
    const missing = failed("pi_synthetic_missing", "cus_other", "unused", stripe.now);
    missing.data.object.last_payment_error = { payment_method: null };
    stripe.failureEvents.push(missing);
    assert.equal((await evaluatePaymentReview(c, row)).rule, 2);
  });
});

describe("ENG-1256 modes and release", () => {
  it("off preserves initial alert and performs no extra Stripe reads or sweeps", async () => {
    const { service, stripe, c } = await world("off");
    const { session } = await payment(service, stripe);
    await emailSignIn(service, "synthetic0@example.com", session.id);
    assert.equal(alertTexts(service).length, 1);
    assert.doesNotMatch(alertTexts(service)[0]!, /paymentReviewAuto|rule [1-5]/);
    assert.ok(!service.calls.stripe.some((call) => ["/v1/events", "/v1/disputes", "/v1/radar/early_fraud_warnings"].includes(call.path)));
    const before = service.calls.stripe.length;
    assert.deepEqual(await runPaymentReviewAuto(c), { evaluated: 0, released: 0 });
    assert.equal(await runPaymentReviewAutoCron(service.env as never, service.handlerFetcher, c.now), undefined);
    assert.equal(service.calls.stripe.length, before);
    assert.equal((await rowOf(service, session)).held, 1);
    noDestructiveActions(service, stripe);
  });
  it("shadow reevaluates existing rows and alerts rule changes without activation/state changes", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const signed = await emailSignIn(service, "synthetic0@example.com", session.id);
    const owner = parseAccountId(signed.account.accountId)!;
    const row = await rowOf(service, session);
    const messages = service.calls.userEmail.length;
    const subscriptions = await service.account(owner).listSubscriptions();
    assert.equal(await service.account(owner).paidPlan(service.clock.now), null);
    await runPaymentReviewAuto(c);
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 1, "initial success consumes same observation, not activation");
    service.clock.now += 23 * 60 * 60_000;
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 1, "unchanged daily observation is deduped within 24h");
    charge.outcome.risk_score = 75;
    await runPaymentReviewAuto(c);
    assert.deepEqual(await rowOf(service, session), row);
    assert.deepEqual(await service.account(owner).listSubscriptions(), subscriptions);
    assert.equal(await service.account(owner).paidPlan(service.clock.now), null);
    assert.equal(service.calls.userEmail.length, messages);
    const posts = alertTexts(service);
    assert.match(posts[0]!, /would release \(rule 5\)/);
    assert.equal(posts.filter((text) => text.includes("would hold (rule 4)")).length, 1);
    noDestructiveActions(service, stripe);
  });
  it("on releases via existing activation exactly once, including subsequent webhook", async () => {
    const { service, stripe, c } = await world("on");
    const { session } = await payment(service, stripe);
    const signed = await emailSignIn(service, "synthetic0@example.com", session.id);
    const owner = parseAccountId(signed.account.accountId)!;
    assert.equal((await rowOf(service, session)).held, 1, "initial inline alert cannot race hold application");
    assert.deepEqual(await runPaymentReviewAuto(c), { evaluated: 1, released: 1 });
    assert.equal((await rowOf(service, session)).held, 0);
    assert.equal(await service.account(owner).paidPlan(service.clock.now), "plus");
    const welcomes = service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length;
    assert.equal(welcomes, 1);
    const releaseAlert = alertTexts(service).at(-1)!;
    assert.match(releaseAlert, /released via admin release path/);
    assert.match(releaseAlert, /plan activated/);
    assert.doesNotMatch(releaseAlert, /NOT activated|POST \/admin\/payment-review\/release/);
    assert.equal(alertTexts(service).length, 2, "actual release outcome alerts despite initial would-release");
    assert.deepEqual(await runPaymentReviewAuto(c), { evaluated: 0, released: 0 });
    await webhook(service, "invoice.paid", firstInvoiceEvent(stripe, session));
    assert.equal(service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length, welcomes);
    noDestructiveActions(service, stripe);
  });
  it("unbound hold waits for a later claim, then releases on the next sweep", async () => {
    const { service, stripe, c } = await world("on");
    const { session } = await payment(service, stripe);
    const result = await webhook(service, "invoice.paid", firstInvoiceEvent(stripe, session));
    assert.equal(result.status, 200);
    assert.equal((await rowOf(service, session)).github_id, null);
    assert.equal((await runPaymentReviewAuto(c)).released, 0);
    assert.equal((await rowOf(service, session)).held, 1);
    await emailSignIn(service, "synthetic0@example.com", session.id);
    assert.notEqual((await rowOf(service, session)).github_id, null);
    assert.equal((await runPaymentReviewAuto(c)).released, 1);
    noDestructiveActions(service, stripe);
  });
  it("fresh evidence immediately before release defeats a stale clean observation", async () => {
    const { service, stripe, c } = await world("on");
    const { session, charge } = await payment(service, stripe);
    await emailSignIn(service, "synthetic0@example.com", session.id);
    let reads = 0;
    service.setStripe((path, form, method) => {
      if (path === "/v1/charges/" + charge.id && ++reads === 2) charge.refunded = true;
      return stripe.handle(path, form, method);
    });
    assert.equal((await runPaymentReviewAuto(c)).released, 0);
    assert.equal((await rowOf(service, session)).held, 1);
    assert.equal(reads, 2);
    noDestructiveActions(service, stripe);
  });
  it("failed admin invoice lookup retains hold and can retry without consuming activation", async () => {
    const { service, stripe, c } = await world("on");
    const { session } = await payment(service, stripe);
    const signed = await emailSignIn(service, "synthetic0@example.com", session.id);
    const owner = parseAccountId(signed.account.accountId)!;
    let invoices = 0;
    service.setStripe((path, form, method) => path === "/v1/invoices/in_first_1" && ++invoices === 3 ? Response.json({}, { status: 500 }) : stripe.handle(path, form, method));
    assert.equal((await runPaymentReviewAuto(c)).released, 0);
    assert.equal((await rowOf(service, session)).held, 1);
    assert.equal(await service.account(owner).paidPlan(service.clock.now), null);
    assert.equal(service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length, 0);
    assert.equal((await runPaymentReviewAuto(c)).released, 1);
    assert.equal(service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length, 1);
    noDestructiveActions(service, stripe);
  });
  it("same-rule reason changes alert, unchanged outcomes do not", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    charge.outcome.risk_score = 75;
    await emailSignIn(service, "synthetic0@example.com", session.id);
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 1);
    charge.outcome.risk_score = -1;
    await runPaymentReviewAuto(c);
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 2, "same rule/action with a different fixed reason must alert");
    const text = alertTexts(service).at(-1)!;
    assert.match(text, /expected 0..100/);
    assert.match(text, /plan NOT activated/);
    assert.ok(text.includes("\nRelease: POST /admin/payment-review/release?subscription=" + session.subscription + "\n"));
    noDestructiveActions(service, stripe);
  });
  it("failed sweep alert delivery retries next cadence, not after 24h", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    await record(service, session, charge.id);
    let attempts = 0;
    const failing: Ctx["fetch"] = async (input, init) => {
      if (String(input) === SLACK) { attempts++; return new Response("unavailable", { status: 503 }); }
      return c.fetch(input, init);
    };
    const cron = (fetcher = c.fetch) => runPaymentReviewAutoCron(service.env as never, fetcher, c.now);
    assert.equal((await cron(failing))!.evaluated, 1);
    assert.equal(attempts, 1);
    assert.equal(await cron(), undefined, "failure must not remove bounded sweep cadence");
    service.clock.now += REVIEW_AUTO_WINDOW_MS;
    assert.equal((await cron())!.evaluated, 1);
    assert.equal(alertTexts(service).length, 1, "delivery retried successfully within 24h");
    service.clock.now += REVIEW_AUTO_WINDOW_MS;
    await cron();
    assert.equal(alertTexts(service).length, 1, "successful delivery deduped");
    noDestructiveActions(service, stripe);
  });
  it("a crashed delivery claim cannot suppress the next sweep", async () => {
    const { service, stripe, c } = await world();
    const { session, charge } = await payment(service, stripe);
    const row = await record(service, session, charge.id);
    const decision = await evaluatePaymentReview(c, row);
    const key = "payment-review-auto-alert:" + JSON.stringify([session.subscription, "shadow", decision.rule, decision.action, decision.reason, "held"]);
    const delivery = key + ":delivery:" + Math.floor(service.clock.now / REVIEW_AUTO_WINDOW_MS);
    await service.directory().markBillingEvent(delivery, "payment_review_auto.alert", service.clock.now);
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 0, "current crashed claim still serializes this window");
    service.clock.now += REVIEW_AUTO_WINDOW_MS;
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 1, "next window recovers without deleting the crashed claim");
    noDestructiveActions(service, stripe);
  });
  it("initial unavailable alert does not consume the sweep observation", async () => {
    const { service, stripe, c } = await world();
    const { session } = await payment(service, stripe);
    delete service.env.SLACK_ALERT_WEBHOOK_URL;
    await emailSignIn(service, "synthetic0@example.com", session.id);
    assert.equal(alertTexts(service).length, 0);
    service.env.SLACK_ALERT_WEBHOOK_URL = SLACK;
    await runPaymentReviewAuto(c);
    await runPaymentReviewAuto(c);
    assert.equal(alertTexts(service).length, 1);
    noDestructiveActions(service, stripe);
  });
  it("a failed released alert retries without repeating activation", async () => {
    const { service, stripe, c } = await world("on");
    const { session } = await payment(service, stripe);
    await emailSignIn(service, "synthetic0@example.com", session.id);
    const failing = { ...c, fetch: (async (input, init) => String(input) === SLACK ? new Response("unavailable", { status: 503 }) : c.fetch(input, init)) as Ctx["fetch"] };
    assert.equal((await runPaymentReviewAuto(failing)).released, 1);
    assert.equal((await rowOf(service, session)).held, 0);
    const welcomes = service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length;
    assert.equal(welcomes, 1);
    service.clock.now += REVIEW_AUTO_WINDOW_MS;
    assert.deepEqual(await runPaymentReviewAuto(c), { evaluated: 1, released: 0 });
    const text = alertTexts(service).at(-1)!;
    assert.match(text, /released via admin release path/);
    assert.match(text, /plan activated/);
    assert.doesNotMatch(text, /NOT activated|POST \/admin\/payment-review\/release/);
    assert.equal(service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length, welcomes);
    assert.deepEqual(await runPaymentReviewAuto(c), { evaluated: 0, released: 0 });
    noDestructiveActions(service, stripe);
  });
  it("a concurrent completed release is not re-held when the Directory reports already released", async (t) => {
    const { service, stripe, c } = await world("on");
    const { session } = await payment(service, stripe);
    const signed = await emailSignIn(service, "synthetic0@example.com", session.id);
    const owner = parseAccountId(signed.account.accountId)!;
    const dir = service.directory();
    const original = dir.releasePaymentReview.bind(dir);
    t.mock.method(dir, "releasePaymentReview", async (subscription: string, now: number) => {
      await original(subscription, now);
      return false;
    });
    const { releaseReviewHold } = await import("../src/payment-review.js");
    assert.equal((await releaseReviewHold(c, session.subscription!)).released, false);
    assert.equal((await rowOf(service, session)).held, 0);
    assert.equal(await service.account(owner).paidPlan(service.clock.now), "plus");
    noDestructiveActions(service, stripe);
  });
  for (const failure of ["activation", "directory-throw", "directory-false"] as const) {
    it(failure + " failure restores the shared Account hold and retry activates once", async (t) => {
      const { service, stripe, c } = await world("on");
      const { session } = await payment(service, stripe);
      const signed = await emailSignIn(service, "synthetic0@example.com", session.id);
      const owner = parseAccountId(signed.account.accountId)!;
      const dir = service.directory();
      const injected = t.mock.method(dir, failure === "activation" ? "recordPayment" : "releasePaymentReview", async () => {
        assert.equal(await service.account(owner).paidPlan(service.clock.now), "plus", "failure is after Account enabling");
        if (failure === "directory-false") return false;
        throw new Error("synthetic mid-activation failure");
      });
      const { releaseReviewHold } = await import("../src/payment-review.js");
      await assert.rejects(releaseReviewHold(c, session.subscription!));
      assert.equal((await rowOf(service, session)).held, 1);
      assert.equal(await service.account(owner).paidPlan(service.clock.now), null, "Account still enforces hold");
      injected.mock.restore();
      assert.equal((await runPaymentReviewAuto(c)).released, 1);
      assert.equal(await service.account(owner).paidPlan(service.clock.now), "plus");
      assert.equal(service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length, 1);
      assert.deepEqual(await runPaymentReviewAuto(c), { evaluated: 0, released: 0 });
      await webhook(service, "invoice.paid", firstInvoiceEvent(stripe, session));
      assert.equal(service.calls.userEmail.filter((email) => email.subject === "thanks for backing dl").length, 1);
      noDestructiveActions(service, stripe);
    });
  }
  it("cron cadence and bounded rotating sweep use existing DO methods", async () => {
    const { service, stripe, c } = await world();
    for (let i = 0; i < REVIEW_AUTO_MAX_ROWS + 2; i++) await service.directory().recordPaymentReview({ subscriptionId: "sub_synthetic_" + i, invoiceId: null, customerId: null, githubId: null, chargeId: null, signals: ["country_mismatch"], hold: true, at: service.clock.now });
    const cron = () => runPaymentReviewAutoCron(service.env as never, service.handlerFetcher, c.now);
    assert.deepEqual(await cron(), { evaluated: REVIEW_AUTO_MAX_ROWS, released: 0 });
    assert.equal(await cron(), undefined);
    service.clock.now += REVIEW_AUTO_WINDOW_MS;
    assert.deepEqual(await cron(), { evaluated: REVIEW_AUTO_MAX_ROWS, released: 0 });
    assert.equal(alertTexts(service).length, REVIEW_AUTO_MAX_ROWS + 2, "rotation eventually visits old holds");
    const tick = service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> };
    service.clock.now += REVIEW_AUTO_WINDOW_MS;
    await tick.scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env as never);
    assert.equal(await cron(), undefined, "10 minute app hook claimed sweep cadence");
    noDestructiveActions(service, stripe);
  });
});
