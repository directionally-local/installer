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
    await service.settle();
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
    await service.settle();
    const rows = ledgerDb(service).prepare("SELECT * FROM fraud_level_changes").all();
    assert.equal(rows.length, 0);
  });
});

describe("ENG-1230 fraud rules from config, never a repo threshold", () => {
  it("fraudRulesFor reads the runtime override (fraudRules) and falls back when absent", async () => {
    const { service } = await world();
    const fallback = fraudRulesFor(service as never);
    assert.deepEqual(fallback, FALLBACK_RULES);
    const tuned = fraudRulesFor(service as never, { suspectedAt: 47, alert: { failedPaymentSpike: 29 } });
    assert.equal(tuned.suspectedAt, 47);
    assert.equal(tuned.alert.failedPaymentSpike, 29);
    assert.equal(tuned.confirmedAt, FALLBACK_RULES.confirmedAt);
  });

  it("the scorer never confirms from a cvc fail alone under any parsed rules", () => {
    const rules = parseFraudRules({ weights: { cvc_fail: 99991 }, suspectedAt: 3, confirmedAt: 5 });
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
    await service.settle();
    const rows = ledgerDb(service).prepare("SELECT level, reasons, set_by FROM fraud_level_changes").all() as Array<Record<string, any>>;
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.level, "confirmed");
    assert.ok(String(rows[0]!.reasons).includes("efw"));
    assert.equal(stripe.refunds.length, 0, "classification never refunds or blocks");
  });
});

// Tuned rules for the alert tests (the repo default is inert: no thresholds in the repo).
// Deliberately arbitrary fixture numbers for the alert tests only; the tuned numbers live in the private rules file.
const TUNED_ALERT_RULES = { alert: { failedPaymentSpike: 13, cvcFailSpike: 17, smallChargeBurst: 19, cardAcrossAccounts: 7, suspectedJump: 23, windowMin: 5 }, cardAcrossAccounts: 7 };

describe("ENG-1230 fraud alerts: 5-minute tick", () => {
  it("records signals and raises one alert per kind per 5-minute bucket to #product-eng", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    const t0 = NOW;
    for (let i = 0; i < 13; i++) await ledger.recordSignal({ kind: "failed_payment", ids: [`cus_${i}`], at: t0 });
    await ledger.recordSignal({ kind: "cvc_fail", ids: ["acct_1"], at: t0 });
    const posts: string[] = [];
    const fetchIt = (async (url: string, init?: RequestInit) => {
      assert.equal(url, "https://hooks.slack.com/services/T000/B000/product-eng");
      posts.push(String(JSON.parse(String(init?.body ?? "{}")).text ?? ""));
      return new Response("ok");
    }) as never;
    const env = { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/product-eng", FRAUD_RULES: TUNED_ALERT_RULES };
    const posted = await runFraudAlertTick({ env, now: t0 + 1000, fetch: fetchIt });
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.kind, "failed_payment_spike");
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.includes("FRAUD ALERT") && posts[0]!.includes("failed_payment_spike"));
    assert.ok(posts[0]!.includes("nothing was blocked"));
    // same tick: the key is claimed, nothing posts twice
    const again = await runFraudAlertTick({ env, now: t0 + 1000, fetch: fetchIt });
    assert.equal(again.length, 0);
    assert.equal(posts.length, 1);
    // the next tick 5 minutes later: the signals are now outside the 5-minute window, so nothing re-posts
    const nextTick = await runFraudAlertTick({ env, now: t0 + 1000 + 5 * 60_000, fetch: fetchIt });
    assert.equal(nextTick.length, 0);
    assert.equal(posts.length, 1);
  });

  it("never posts to the ops SLACK_ALERT_WEBHOOK_URL, and posts nothing when PRODUCT_ENG_WEBHOOK_URL is unset", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    for (let i = 0; i < 13; i++) await ledger.recordSignal({ kind: "failed_payment", ids: [`cus_${i}`], at: NOW });
    let called = 0;
    const fetchIt = (async () => { called += 1; return new Response("ok"); }) as never;
    const posted = await runFraudAlertTick({ env: { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, PRODUCT_ENG_WEBHOOK_URL: undefined, FRAUD_RULES: TUNED_ALERT_RULES }, now: NOW + 1000, fetch: fetchIt });
    assert.deepEqual(posted, []);
    assert.equal(called, 0, "no webhook called with PRODUCT_ENG unset (the ops webhook is never a fallback)");
  });

  it("a clean window posts nothing", async () => {
    const { service } = await world();
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    let called = 0;
    const fetchIt = (async () => { called += 1; return new Response("ok"); }) as never;
    const posted = await runFraudAlertTick({ env: { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/product-eng", FRAUD_RULES: TUNED_ALERT_RULES }, now: NOW, fetch: fetchIt });
    assert.deepEqual(posted, []);
    assert.equal(called, 0);
  });
});

describe("ENG-1230 card reuse across accounts", () => {
  it("three accounts on one card fingerprint hash note card_across_accounts with the account ids", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const { noteCardFingerprint, hashCardFingerprint } = await import("../src/fraud-signals.js");
    const fp = "cardfp_test_abc123";
    const hash = await hashCardFingerprint(fp);
    assert.notEqual(hash, fp, "the raw fingerprint never reaches the ledger");
    const rules = parseFraudRules({ cardAcrossAccounts: 7 });
    const c = { env: service.namespaces, now: () => NOW, fetch: (service as any).fetch as never } as never;
    for (let i = 1; i <= 6; i++) assert.equal(await noteCardFingerprint(c, { fingerprint: fp, accountId: `acct_${i}`, rules }), i);
    assert.equal((await ledger.signalCounts(NOW - 60_000, NOW + 60_000)).cardAcrossAccounts, 0, "six accounts are below the fixture threshold (7)");
    assert.equal(await noteCardFingerprint(c, { fingerprint: fp, accountId: "acct_7", rules }), 7);
    const counts = await ledger.signalCounts(NOW - 60_000, NOW + 60_000);
    assert.equal(counts.cardAcrossAccounts, 1);
    assert.ok(counts.idsByKind.card_across_accounts.includes("acct_1") && counts.idsByKind.card_across_accounts.includes("acct_7"));
    const rows = ledgerDb(service).prepare("SELECT fp_hash, account_id FROM fraud_card_fingerprints").all() as Array<Record<string, any>>;
    assert.equal(rows.length, 7);
    assert.equal(rows[0]!.fp_hash, hash);
  });
});

describe("ENG-1230 outbox and failed-checkout signals", () => {
  it("a classification enqueues fraud_level_changed into the outbox (fraud:<change id>, timestamp = row at) when the Directory has analyticsEnqueue", async () => {
    const { service } = await world();
    const dir = service.directory();
    const calls: Array<Record<string, unknown>> = [];
    (dir as any).analyticsEnqueue = async (input: Record<string, unknown>) => {
      calls.push(input);
      return input.recordId;
    };
    
    const { classifyAccount } = await import("../src/fraud-signals.js");
    // classifyAccount needs env.FRAUD_LEVELS + env.DIRECTORY (the harness exposes both as namespaces)
    const runtimeEnv = { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS, DIRECTORY: service.namespaces.DIRECTORY };
    const res = await classifyAccount({ env: runtimeEnv, now: () => NOW, fetch: (service as any).fetch as never } as never, { accountId: "acct_out1", signals: { efw: true } });
    assert.equal(res.result.changed, true);
    assert.equal(res.event?.event, "fraud_level_changed");
    assert.equal(res.event?.uuid, `fraud:${res.event?.uuid?.replace("fraud:", "")}`);
    const row = ledgerDb(service).prepare("SELECT id, at FROM fraud_level_changes WHERE account_id = ?").get("acct_out1") as { id: number; at: number };
    assert.equal(res.event?.uuid, `fraud:${row.id}`);
    assert.equal(res.event?.timestamp, row.at);
    const enq = calls.find((x) => x.recordId === String(row.id));
    assert.ok(enq, "analyticsEnqueue was called with the change id as recordId (outbox hashes v5 fraud:<id>)");
    assert.equal(enq!.source, "fraud");
    assert.equal(enq!.event, "fraud_level_changed");
    assert.equal(enq!.distinctId, "acct_out1");
    assert.equal(enq!.tsMs, row.at);
    const props = enq!.props as Record<string, unknown>;
    assert.equal(props.level, "confirmed");
    assert.deepEqual(Object.keys(props).sort(), ["account_type", "level", "prev_level", "reasons", "set_by"]);
  });

  it("without analyticsEnqueue on the Directory (before ENG-1226 merges) the classification still lands and nothing throws", async () => {
    const { service } = await world();
    const { classifyAccount } = await import("../src/fraud-signals.js");
    const runtimeEnv = { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS, DIRECTORY: service.namespaces.DIRECTORY };
    const res = await classifyAccount({ env: runtimeEnv, now: () => NOW, fetch: (service as any).fetch as never } as never, { accountId: "acct_out2", signals: { efw: true } });
    assert.equal(res.result.changed, true);
    assert.equal(res.event?.uuid, "fraud:1");
  });

  it("a failed Checkout attempt with an incorrect_cvc decline records failed_payment and cvc_fail signals (stripe:<cus> ids), and no block is added", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "victim@example.com");
    const pi = stripe.decline(session.id);
    (pi as any).last_payment_error = { code: "card_declined", decline_code: "incorrect_cvc", message: "Your card's security code is incorrect." };
    const res = await webhook(service, "payment_intent.payment_failed", pi);
    assert.equal(res.status, 200);
    await service.settle();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const counts = await ledger.signalCounts(NOW - 60_000, NOW + 60_000);
    assert.equal(counts.failedPayments, 1);
    assert.equal(counts.cvcFails, 1);
    assert.ok(counts.idsByKind.failed_payment_spike.some((id: string) => id.startsWith("stripe:cus_")));
    assert.ok(counts.idsByKind.cvc_fail_spike.some((id: string) => id.startsWith("stripe:cus_")));
  });
});

describe("ENG-1230 small first charge signal", () => {
  it("a small first charge on a verdict records small_first_charge using the FRAUD_RULES threshold, and the tick raises the alert", async () => {
    const service = await createService({ ...PAID_VARS, SLACK_ALERT_WEBHOOK_URL: SLACK, FRAUD_RULES: JSON.stringify({ smallFirstChargeUsd: 2500 }) }, { userEmail: true, email: true });
    const stripe = new FakeStripe(service);
    const session = await buy(service, stripe, "plus", "small@example.com");
    cardOf(stripe, session, { cvc: "fail" });
    await emailSignIn(service, "small@example.com", session.id);
    await service.settle();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const counts = await ledger.signalCounts(NOW - 60_000, NOW + 60_000);
    assert.equal(counts.smallFirstCharges, 1, JSON.stringify(counts));
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    const posted = await runFraudAlertTick({ env: { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/product-eng", FRAUD_RULES: JSON.stringify({ alert: { smallChargeBurst: 1 } }) }, now: NOW + 1000, fetch: (async () => new Response("ok")) as never });
    assert.ok(posted.some((a) => a.kind === "small_charge_burst"), JSON.stringify(posted));
  });
});

describe("ENG-1230 per-kind alert cooldown", () => {
  it("a kind that keeps firing re-alerts only after the cooldown (when set in the rules)", async () => {
    const { service } = await world();
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    const { runFraudAlertTick } = await import("../src/fraud-signals.js");
    const env = { FRAUD_LEVELS: service.namespaces.FRAUD_LEVELS as never, PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/product-eng", FRAUD_RULES: JSON.stringify({ alert: { failedPaymentSpike: 13, cooldownMin: 60 } }) };
    const fetchIt = (async () => new Response("ok")) as never;
    // bucket 1 (NOW): posts
    for (let i = 0; i < 13; i++) await ledger.recordSignal({ kind: "failed_payment", ids: [`cus_${i}`], at: NOW });
    const first = await runFraudAlertTick({ env, now: NOW + 1000, fetch: fetchIt });
    assert.equal(first.length, 1);
    // next 5-minute bucket, still inside the 60-minute cooldown: suppressed though the bucket is new
    const t1 = NOW + 1000 + 5 * 60_000;
    for (let i = 0; i < 13; i++) await ledger.recordSignal({ kind: "failed_payment", ids: [`cus_${i}`], at: t1 });
    assert.equal((await runFraudAlertTick({ env, now: t1 + 1000, fetch: fetchIt })).length, 0);
    // past the cooldown: posts again
    const t2 = t1 + 60 * 60_000;
    for (let i = 0; i < 13; i++) await ledger.recordSignal({ kind: "failed_payment", ids: [`cus_${i}`], at: t2 });
    assert.equal((await runFraudAlertTick({ env, now: t2 + 1000, fetch: fetchIt })).length, 1);
  });
});

describe("ENG-1230 GET /admin/fraud-levels", () => {
  it("returns counts, recent changes and alerts (read-only) for an admin", async () => {
    const { service } = await world();
    const { adminCookie } = await import("./admin-web.js");
    const ledger = service.fraudLevels();
    await service.namespaces.FRAUD_LEVELS!.instances.get("classification")!.state.pending;
    await ledger.setFraudLevel({ accountId: "acct_adm", level: "suspected", prevLevel: "legitimate", reasons: ["cvc_fail"], setBy: "rule:score", at: NOW });
    const cookie = await adminCookie(service);
    const res = await service.request("GET", "/admin/fraud-levels", { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.counts.suspected, 1);
    assert.equal(body.changes[0].account_id, "acct_adm");
    assert.equal(body.changes[0].level, "suspected");
    const one = (await (await service.request("GET", "/admin/fraud-levels?account=acct_adm", { headers: { cookie } })).json()) as any;
    assert.equal(one.changes.length, 1);
    // an unauthenticated request is refused
    assert.equal((await service.request("GET", "/admin/fraud-levels")).status, 401);
  });
});
