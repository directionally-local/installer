import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RECONCILE_SINCE_MS, reconcilePayments, stripePaidCheckout } from "../src/paid-reconcile.js";

/** A paid_checkouts row as the store keeps it (only the columns the reconcile reads). */
function row(sessionId: string, amountCents = 350, trial = 0, paidAt = RECONCILE_SINCE_MS + 60_000) {
  return { session_id: sessionId, amount_cents: amountCents, trial, paid_at: paidAt } as any;
}

const AFTER_LAUNCH = Math.floor(RECONCILE_SINCE_MS / 1000) + 3600;
const BEFORE_LAUNCH = Math.floor(RECONCILE_SINCE_MS / 1000) - 3600;

const paidSession = (id: string, amount = 350, created = AFTER_LAUNCH) => ({
  id,
  mode: "subscription",
  status: "complete",
  payment_status: "paid",
  amount_total: amount,
  created,
  metadata: { product: "plan", plan: "starter" },
  customer_details: { email: "buyer@example.com" },
});

describe("stripePaidCheckout", () => {
  it("reads a paid plan Checkout", () => {
    const out = stripePaidCheckout(paidSession("cs_1"));
    assert.equal(out?.sessionId, "cs_1");
    assert.equal(out?.amountCents, 350);
    assert.equal(out?.plan, "starter");
    assert.equal(out?.paidAt, new Date(AFTER_LAUNCH * 1000).toISOString());
  });

  it("leaves out a card trial, an unpaid checkout and other products", () => {
    assert.equal(stripePaidCheckout({ ...paidSession("cs_2"), payment_status: "no_payment_required" }), undefined);
    assert.equal(stripePaidCheckout({ ...paidSession("cs_3"), status: "open" }), undefined);
    assert.equal(stripePaidCheckout({ ...paidSession("cs_4"), amount_total: 0 }), undefined);
    assert.equal(stripePaidCheckout({ ...paidSession("cs_5"), metadata: { product: "topup" } }), undefined);
    assert.equal(stripePaidCheckout({ ...paidSession("cs_6"), mode: "payment" }), undefined);
  });
});

describe("reconcilePayments", () => {
  it("agrees when every paid Checkout was recorded, price and all", () => {
    const sessions = [stripePaidCheckout(paidSession("cs_1")), stripePaidCheckout(paidSession("cs_2"))].filter((s) => s !== undefined);
    const out = reconcilePayments([row("cs_1"), row("cs_2")], sessions);
    assert.deepEqual({ ok: out.ok, stripePaid: out.stripePaid, recorded: out.recorded }, { ok: true, stripePaid: 2, recorded: 2 });
    assert.deepEqual(out.missing, []);
    assert.deepEqual(out.extra, []);
  });

  it("names the payment Stripe took that our webhook never recorded", () => {
    const sessions = [stripePaidCheckout(paidSession("cs_1")), stripePaidCheckout(paidSession("cs_9"))].filter((s) => s !== undefined);
    const out = reconcilePayments([row("cs_1")], sessions);
    assert.equal(out.ok, false);
    assert.deepEqual(out.missing.map((s) => s.sessionId), ["cs_9"]);
    assert.equal(out.missing[0]?.amountCents, 350);
  });

  it("counts a recorded payment Stripe no longer lists as extra, and ignores trials on both sides", () => {
    const out = reconcilePayments([row("cs_1"), row("cs_old"), row("cs_trial", 0, 1)], [stripePaidCheckout(paidSession("cs_1"))!]);
    assert.equal(out.recorded, 2, "the $0 trial row is not a payment");
    assert.equal(out.ok, false);
    assert.deepEqual(out.extra, ["cs_old"]);
  });

  it("starts at launch, so pre-launch test purchases are not a permanent mismatch", () => {
    // Sina's own 29 Nov test checkouts: in Stripe, never in paid_checkouts (and reset since).
    const out = reconcilePayments([row("cs_1")], [stripePaidCheckout(paidSession("cs_1"))!, stripePaidCheckout(paidSession("cs_test", 1000, BEFORE_LAUNCH))!]);
    assert.equal(out.ok, true);
    assert.equal(out.stripePaid, 1);
  });
});
