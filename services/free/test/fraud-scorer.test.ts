import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateFraudAlerts, FALLBACK_RULES, FRAUD_LEVELS, fraudLevelChangedEvent, fraudLevelRank, isSmallFirstCharge, parseFraudRules, scoreFraud, type FraudRules } from "../src/fraud-scorer.js";

/**
 * ENG-1230: the fraud-level scorer (fraud-scorer.ts) is pure and threshold-free in the repo:
 * the level names, the reason codes, the hard rules and the scoring shape live here; the
 * tuned thresholds live in the private rules file on dl-test. These tests exercise the hard
 * rules with the safe fallback rules only (no private numbers in the repo).
 */

// Deliberately arbitrary fixture numbers for these tests only (71, 137, ...), nothing like the
// real thresholds, which live in the private rules file and never in the repo.
const SAMPLE_RULES: FraudRules = {
  ...FALLBACK_RULES,
  weights: { cvc_fail: 71, country_mismatch: 53, efw: 197, dispute: 89, dispute_lost: 199, reviewer_block: 211, card_across_accounts: 67, small_first_charge_burst: 73, failed_payment_spike: 79 },
  suspectedAt: 137,
  confirmedAt: 223,
  confirmReasons: ["efw", "dispute_lost", "reviewer_block"],
  cardAcrossAccounts: 7,
  smallFirstChargeBurst: 11,
  failedPaymentSpike: 13,
  smallFirstChargeUsd: 5,
  alert: { failedPaymentSpike: 13, cvcFailSpike: 17, smallChargeBurst: 19, cardAcrossAccounts: 7, suspectedJump: 23, windowMin: 5 },
};

describe("ENG-1230 fraud scorer: levels", () => {
  it("orders the five levels exactly as the schema names them", () => {
    assert.deepEqual([...FRAUD_LEVELS], ["legitimate", "likely_legitimate", "ambiguous", "suspected", "confirmed"]);
    assert.ok(fraudLevelRank("legitimate") < fraudLevelRank("likely_legitimate"));
    assert.ok(fraudLevelRank("likely_legitimate") < fraudLevelRank("ambiguous"));
    assert.ok(fraudLevelRank("ambiguous") < fraudLevelRank("suspected"));
    assert.ok(fraudLevelRank("suspected") < fraudLevelRank("confirmed"));
  });

  it("returns likely_legitimate for a new account with no signals, legitimate with clean history", () => {
    const none = scoreFraud({ signals: {}, rules: SAMPLE_RULES });
    assert.equal(none.level, "likely_legitimate");
    assert.deepEqual(none.reasons, []);
    assert.equal(none.prevLevel, "legitimate");
    assert.equal(scoreFraud({ signals: {}, rules: SAMPLE_RULES, cleanHistory: true }).level, "legitimate");
  });
});

describe("ENG-1230 fraud scorer: hard rules", () => {
  it("a failed CVC ALONE is at most suspected, never confirmed", () => {
    const lone = scoreFraud({ signals: { cvcCheck: "fail" }, rules: SAMPLE_RULES });
    assert.notEqual(lone.level, "confirmed");
    assert.ok(fraudLevelRank(lone.level) <= fraudLevelRank("suspected"));
    assert.deepEqual(lone.reasons, ["cvc_fail"]);
    // even with a huge cvc_fail weight the clamp holds
    const huge = scoreFraud({ signals: { cvcCheck: "fail" }, rules: { ...SAMPLE_RULES, weights: { cvc_fail: 99991 } } });
    assert.equal(huge.level, "suspected");
  });

  it("a CVC fail plus actual evidence can reach confirmed", () => {
    const withEvidence = scoreFraud({ signals: { cvcCheck: "fail", efw: true }, rules: SAMPLE_RULES });
    assert.equal(withEvidence.level, "confirmed");
    assert.ok(withEvidence.reasons.includes("efw"));
    assert.ok(withEvidence.reasons.includes("cvc_fail"));
  });

  it("country mismatch plus CVC fail reaches confirmed by score when both are present", () => {
    const s = scoreFraud({ signals: { cvcCheck: "fail", countryMismatch: true }, rules: { ...SAMPLE_RULES, suspectedAt: 101, confirmedAt: 119 } });
    assert.equal(s.level, "confirmed");
  });

  it("an EFW, a lost dispute or a reviewer block is confirmed on its own", () => {
    assert.equal(scoreFraud({ signals: { efw: true }, rules: SAMPLE_RULES }).level, "confirmed");
    assert.equal(scoreFraud({ signals: { disputeLost: true }, rules: SAMPLE_RULES }).level, "confirmed");
    assert.equal(scoreFraud({ signals: { reviewerBlocked: true }, rules: SAMPLE_RULES }).level, "confirmed");
  });

  it("never lowers the level: a scorer call cannot make a confirmed account legitimate again", () => {
    const s = scoreFraud({ signals: {}, rules: SAMPLE_RULES, current: "confirmed", cleanHistory: true });
    assert.equal(s.level, "confirmed");
    assert.equal(s.prevLevel, "confirmed");
  });

  it("records the reasons and set_by as rule:<id>, never free text", () => {
    const s = scoreFraud({ signals: { cvcCheck: "fail", countryMismatch: true }, rules: SAMPLE_RULES });
    assert.ok(s.reasons.includes("cvc_fail"));
    assert.ok(s.reasons.includes("country_mismatch"));
    assert.match(s.setBy, /^rule:[a-z_]+$/);
  });
});

describe("ENG-1230 fraud scorer: alerts", () => {
  it("raises one alert per kind over threshold, keyed on the 5-minute bucket (floor(at/5min))", () => {
    const alerts = evaluateFraudAlerts({ windowStart: 1000, windowEnd: 4000, failedPayments: 31, cvcFails: 0, smallFirstCharges: 0, cardAcrossAccounts: 0, newSuspected: 0, idsByKind: { failed_payment_spike: ["acct_x"] } }, SAMPLE_RULES);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.kind, "failed_payment_spike");
    assert.equal(alerts[0]!.count, 31);
    assert.deepEqual(alerts[0]!.ids, ["acct_x"]);
    assert.equal(alerts[0]!.key, `failed_payment_spike:${Math.floor(4000 / 300000)}`);
    // a second tick 5 minutes later in the same bucket is the same key; the next bucket is a new one
    const sameBucket = evaluateFraudAlerts({ windowStart: 1000, windowEnd: 4000 + 1000, failedPayments: 31, cvcFails: 0, smallFirstCharges: 0, cardAcrossAccounts: 0, newSuspected: 0 }, SAMPLE_RULES);
    assert.equal(sameBucket[0]!.key, alerts[0]!.key);
    const nextBucket = evaluateFraudAlerts({ windowStart: 1000, windowEnd: 300000, failedPayments: 31, cvcFails: 0, smallFirstCharges: 0, cardAcrossAccounts: 0, newSuspected: 0 }, SAMPLE_RULES);
    assert.notEqual(nextBucket[0]!.key, alerts[0]!.key);
  });

  it("an alert lists only the ids of its own kind", () => {
    const alerts = evaluateFraudAlerts(
      { windowStart: 1, windowEnd: 2, failedPayments: 31, cvcFails: 37, smallFirstCharges: 0, cardAcrossAccounts: 0, newSuspected: 0, idsByKind: { failed_payment_spike: ["acct_fail"], cvc_fail_spike: ["acct_cvc"] } },
      SAMPLE_RULES,
    );
    const byKind = Object.fromEntries(alerts.map((a) => [a.kind, a.ids]));
    assert.deepEqual(byKind.failed_payment_spike, ["acct_fail"]);
    assert.deepEqual(byKind.cvc_fail_spike, ["acct_cvc"]);
  });

  it("all five alert kinds fire at their thresholds", () => {
    const alerts = evaluateFraudAlerts(
      { windowStart: 1, windowEnd: 2, failedPayments: 13, cvcFails: 17, smallFirstCharges: 19, cardAcrossAccounts: 7, newSuspected: 23 },
      SAMPLE_RULES,
    );
    assert.deepEqual(alerts.map((a) => a.kind).sort(), ["card_across_accounts", "cvc_fail_spike", "failed_payment_spike", "small_charge_burst", "suspected_jump"]);
  });

  it("a small first charge is judged against the rules threshold", () => {
    assert.equal(isSmallFirstCharge(300, SAMPLE_RULES), true);
    assert.equal(isSmallFirstCharge(5000, SAMPLE_RULES), false);
    assert.equal(isSmallFirstCharge(0, SAMPLE_RULES), false);
  });
});

describe("ENG-1230 fraud scorer: rules and event shape", () => {
  it("parseFraudRules accepts a JSON string (a Worker secret) and applies its thresholds", () => {
    const fromString = parseFraudRules(JSON.stringify({ suspectedAt: 41, confirmedAt: 83, weights: { cvc_fail: 47 } }));
    assert.equal(fromString.suspectedAt, 41);
    assert.equal(fromString.confirmedAt, 83);
    assert.equal(scoreFraud({ signals: { cvcCheck: "fail" }, rules: fromString }).level, "suspected");
    assert.notEqual(scoreFraud({ signals: { cvcCheck: "fail" }, rules: { ...fromString, weights: { cvc_fail: 99991 } } }).level, "confirmed");
    assert.equal(parseFraudRules("{not json").confirmedAt, Number.POSITIVE_INFINITY);
  });

  it("parseFraudRules falls back to the inert default (no thresholds in the repo) and never confirms on CVC alone", () => {
    const broken = parseFraudRules(null);
    assert.equal(broken.confirmedAt, Number.POSITIVE_INFINITY);
    assert.equal(broken.suspectedAt, Number.POSITIVE_INFINITY);
    assert.deepEqual(broken.weights, {});
    assert.equal(scoreFraud({ signals: { cvcCheck: "fail" }, rules: broken }).level !== "confirmed", true);
    assert.equal(scoreFraud({ signals: { cvcCheck: "fail" }, rules: broken }).level, "ambiguous");
    // hard single confirms still work on the default (they come from Stripe/the reviewer)
    assert.equal(scoreFraud({ signals: { efw: true }, rules: broken }).level, "confirmed");
  });

  it("the fraud_level_changed event carries only the schema fields and a deterministic fraud:<id> uuid", () => {
    const event = fraudLevelChangedEvent({ distinctId: "acct_1", changeId: 42, level: "suspected", prevLevel: "legitimate", reasons: ["cvc_fail"], setBy: "rule:score", at: 1700000000000 });
    assert.equal(event.event, "fraud_level_changed");
    assert.equal(event.uuid, "fraud:42");
    assert.deepEqual(Object.keys(event.properties).sort(), ["level", "prev_level", "reasons", "set_by"]);
    assert.equal(event.properties.level, "suspected");
    assert.equal(event.properties.prev_level, "legitimate");
    // no PII keys anywhere
    const json = JSON.stringify(event);
    assert.ok(!/email|name|@|login|ip/i.test(json.replace(/"reasons"|"set_by"|"prev_level"|"fraud_level_changed"|"distinctId"/g, "")));
  });
});
