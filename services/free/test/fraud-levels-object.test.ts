import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, NOW, type Service } from "./harness.js";
import { buy, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { claimFraudAlert, currentFraudLevel, fraudLevelHistory, FRAUD_LEVELS_SCHEMA } from "../src/fraud-levels-store.js";
import { classifyAccount, fraudRulesFor } from "../src/fraud-signals.js";
import { FALLBACK_RULES, parseFraudRules, scoreFraud } from "../src/fraud-scorer.js";

/**
 * ENG-1230: the FraudLevelObject is a NEW DO (not the Directory), append-only across 5 levels;
 * a reversal is a new event; it never blocks, refunds or suspends anyone; the signals come
 * from the existing payment-review / EFW / dispute paths and never make those paths fail.
 */

const SLACK = "https://hooks.slack.com/services/T000/B000/alerts";

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS, SLACK_ALERT_WEBHOOK_URL: SLACK }, { userEmail: true, email: true });
  return { service, stripe: new FakeStripe(service) };
}

function cardOf(stripe: FakeStripe, session: any, over: { cvc?: string; cardCountry?: string; billingCountry?: string } = {}): string {
  const intent = stripe.paymentIntents.get(session.payment_intent!)!;
  const charge = stripe.charges.get(intent.charge)!;
  charge.billing_details = { address: { country: over.billingCountry === undefined ? "US" : over.billingCountry } };
  charge.payment_method_details = {
    type: "card",
    card: { brand: "amex", country: over.cardCountry === undefined ? "US" : over.cardCountry, checks: { cvc_check: over.cvc === undefined ? "pass" : over.cvc } },
  };
  const invoice = stripe.invoices.get(intent.invoice)!;
  (invoice as any).customer_address = { country: over.billingCountry === undefined ? "US" : over.billingCountry };
  return intent.charge;
}

function ledgerDb(service: Service): DatabaseSync {
  service.fraudLevels();
  return (service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state as unknown as { db: DatabaseSync }).db;
}

describe("ENG-1230 FraudLevelObject: append-only ledger", () => {
  it("appends a row per classification, newest is current, and a reversal is a new row (nothing overwritten)", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const first = await ledger.setFraudLevel({ accountId: "acct_a", level: "suspected", prevLevel: "legitimate", reasons: ["cvc_fail"], setBy: "rule:score", at: NOW });
    const second = await ledger.setFraudLevel({ accountId: "acct_a", level: "confirmed", prevLevel: "suspected", reasons: ["efw"], setBy: "rule:efw", at: NOW + 1000 });
    const reversal = await ledger.setFraudLevel({ accountId: "acct_a", level: "legitimate", prevLevel: "confirmed", reasons: ["reviewer"], setBy: "human", at: NOW + 2000 });
    assert.ok(second.id > first.id && reversal.id > second.id);
    const history = await ledger.fraudLevelHistory("acct_a");
    assert.deepEqual(history.map((r: any) => r.level), ["suspected", "confirmed", "legitimate"]);
    assert.deepEqual(history.map((r: any) => r.prev_level), ["legitimate", "suspected", "confirmed"]);
    assert.equal((await ledger.fraudLevel("acct_a")).level, "legitimate");
  });

  it("never touches the Directory: the account's rows are only in the FRAUD_LEVELS object", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    await ledger.setFraudLevel({ accountId: "acct_b", level: "suspected", prevLevel: "legitimate", reasons: ["cvc_fail"], setBy: "rule:score", at: NOW });
    const db = ledgerDb(service);
    assert.equal((await ledger.fraudLevel("acct_b")).level, "suspected");
    const shim = { exec: (_q: string, ...p: unknown[]) => (db.prepare(_q).all(...(p as never[])) as Array<Record<string, unknown>>) } as unknown as Parameters<typeof currentFraudLevel>[0];
    assert.equal(currentFraudLevel(shim, "acct_b")?.level, "suspected");
    const dirEntry = service.namespaces.DIRECTORY!.instances.get("directory");
    if (dirEntry) {
      const dirDb = (dirEntry.state as unknown as { db: DatabaseSync }).db;
      const tables = dirDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%fraud%'").all();
      assert.equal(tables.length, 0, "no fraud table in the Directory");
    }
  });

  it("claims one alert key once (a second claim of the same window bucket is false)", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    const input = { key: "failed_payment_spike:1-2", kind: "failed_payment_spike", count: 9, ids: ["acct_x"], windowStart: 1, windowEnd: 2, at: NOW };
    assert.equal(await ledger.claimAlert(input), true);
    assert.equal(await ledger.claimAlert(input), false);
  });

  it("the schema is the append-only table plus the alert dedupe table", () => {
    assert.ok(FRAUD_LEVELS_SCHEMA.some((s) => s.includes("CREATE TABLE IF NOT EXISTS fraud_level_changes")));
    assert.ok(FRAUD_LEVELS_SCHEMA.some((s) => s.includes("CREATE TABLE IF NOT EXISTS fraud_level_alerts")));
  });
});

describe("ENG-1230 FraudLevelObject: wired to the Payment Review signals", () => {
  it("a cvc-fail first payment classifies the account as suspected-level (never confirmed) and the hold behaviour is unchanged", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "victim@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    const signedIn = await emailSignIn(service, "victim@example.com", session.id);
    // hold still applies: plan not granted (ENG-1135 behaviour unchanged)
    const view = (await (await service.request("GET", "/web/account", { token: signedIn.token })).json()) as any;
    assert.deepEqual(view.plans, []);
    const accountId = (view.account?.id ?? view.accountId ?? (view as any).id) as string | undefined;
    const db = ledgerDb(service);
    const rows = db.prepare("SELECT account_id, level, prev_level, reasons, set_by FROM fraud_level_changes").all() as Array<Record<string, any>>;
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.prev_level, "legitimate");
    assert.notEqual(rows[0]!.level, "confirmed");
    assert.ok(["ambiguous", "suspected"].includes(String(rows[0]!.level)));
    assert.ok(String(rows[0]!.reasons).includes("cvc_fail"));
    assert.match(String(rows[0]!.set_by), /^rule:/);
    if (accountId) assert.equal(rows[0]!.account_id, accountId);
    assert.equal(stripe.refunds.length, 0, "classification never refunds");
  });

  it("a clean first payment writes no row (no noise for a legitimate buyer)", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "clean@example.com");
    cardOf(stripe, session, { cvc: "pass", cardCountry: "US", billingCountry: "US" });
    await emailSignIn(service, "clean@example.com", session.id);
    const rows = ledgerDb(service).prepare("SELECT * FROM fraud_level_changes").all();
    assert.equal(rows.length, 0);
  });
});

describe("ENG-1230 fraud rules from config, never a repo threshold", () => {
  it("fraudRulesFor reads the runtime override (fraudRules) and falls back when absent", async () => {
    const { service } = await world();
    const fallback = fraudRulesFor(service as never);
    assert.deepEqual(fallback, FALLBACK_RULES);
    const tuned = fraudRulesFor(service as never, { suspectedAt: 45, alert: { failedPaymentSpike: 3 } });
    assert.equal(tuned.suspectedAt, 45);
    assert.equal(tuned.alert.failedPaymentSpike, 3);
    assert.equal(tuned.confirmedAt, FALLBACK_RULES.confirmedAt);
  });

  it("the scorer never confirms from a cvc fail alone under any parsed rules", () => {
    const rules = parseFraudRules({ weights: { cvc_fail: 10000 }, suspectedAt: 1, confirmedAt: 2 });
    assert.notEqual(scoreFraud({ signals: { cvcCheck: "fail" }, rules }).level, "confirmed");
  });
});

describe("ENG-1230 EFW and dispute", () => {
  it("radar.early_fraud_warning.created is handled and classifies the account as confirmed", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "efw@example.com");
    const chargeId = cardOf(stripe, session, { cvc: "pass" });
    const signedIn = await emailSignIn(service, "efw@example.com", session.id);
    assert.ok(signedIn.token);
    const res = await webhook(service, "radar.early_fraud_warning.created", { id: "efw_1", charge: chargeId, fraud_type: "unauthorized_use_of_card" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rows = ledgerDb(service).prepare("SELECT level, reasons, set_by FROM fraud_level_changes").all() as Array<Record<string, any>>;
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.level, "confirmed");
    assert.ok(String(rows[0]!.reasons).includes("efw"));
    assert.equal(stripe.refunds.length, 0, "classification never refunds or blocks");
  });
});

describe("ENG-1230 fraud alerts: 5-minute tick", () => {
  it("records signals and raises one alert per kind per window bucket to #product-eng", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    const t0 = NOW;
    for (let i = 0; i < 5; i++) await ledger.recordSignal({ kind: "failed_payment", ids: [`cus_${i}`], at: t0 });
    await ledger.recordSignal({ kind: "cvc_fail", ids: ["acct_1"], at: t0 });
    const posts: string[] = [];
    const fetchIt = (async (url: string, init?: RequestInit) => {
      posts.push(String(JSON.parse(String(init?.body ?? "{}")).text ?? ""));
      return new Response("ok");
    }) as never;
    const posted = await runFraudAlertTick({ env: { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, SLACK_ALERT_WEBHOOK_URL: SLACK }, now: t0 + 1000, fetch: fetchIt });
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.kind, "failed_payment_spike");
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.includes("FRAUD ALERT") && posts[0]!.includes("failed_payment_spike"));
    assert.ok(posts[0]!.includes("nothing was blocked"));
    // same window again: the key is claimed, nothing posts twice
    const again = await runFraudAlertTick({ env: { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, SLACK_ALERT_WEBHOOK_URL: SLACK }, now: t0 + 1000, fetch: fetchIt });
    assert.equal(again.length, 0);
    assert.equal(posts.length, 1);
  });

  it("a clean window posts nothing", async () => {
    const { service } = await world();
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    let called = 0;
    const fetchIt = (async () => { called += 1; return new Response("ok"); }) as never;
    const posted = await runFraudAlertTick({ env: { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, SLACK_ALERT_WEBHOOK_URL: SLACK }, now: NOW, fetch: fetchIt });
    assert.deepEqual(posted, []);
    assert.equal(called, 0);
  });
});
