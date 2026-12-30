import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateFraudAlerts, FALLBACK_RULES, FRAUD_LEVELS, fraudLevelChangedEvent, fraudLevelRank, isSmallFirstCharge, parseFraudRules, scoreFraud, type FraudRules } from "../src/fraud-scorer.js";

/**
 * ENG-1230: the fraud-level scorer (fraud-scorer.ts) is pure and threshold-free in the repo:
 * the level names, the reason codes, the hard rules and the scoring shape live here; the
 * tuned thresholds live in the private rules file on dl-test. These tests exercise the hard
 * rules with the safe fallback rules only (no private numbers in the repo).
 */

const RULES: FraudRules = {
  ...FALLBACK_RULES,
  weights: { cvc_fail: 40, country_mismatch: 20, efw: 100, dispute: 60, dispute_lost: 100, reviewer_block: 100, card_across_accounts: 30, small_first_charge_burst: 30, failed_payment_spike: 30, signup_burst_network: 25, github_account_age: 20 },
  suspectedAt: 60,
  confirmedAt: 100,
  confirmReasons: ["efw", "dispute_lost", "reviewer_block"],
  cardAcrossAccounts: 3,
  smallFirstChargeBurst: 5,
  failedPaymentSpike: 5,
  signupBurstNetwork: 10,
  githubAgeBurstDays: 7,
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
    const none = scoreFraud({ signals: {}, rules: RULES });
    assert.equal(none.level, "likely_legitimate");
    assert.deepEqual(none.reasons, []);
    assert.equal(none.prevLevel, "legitimate");
    assert.equal(scoreFraud({ signals: {}, rules: RULES, cleanHistory: true }).level, "legitimate");
  });
});

describe("ENG-1230 fraud scorer: hard rules", () => {
  it("a failed CVC ALONE is at most suspected, never confirmed", () => {
    const lone = scoreFraud({ signals: { cvcCheck: "fail" }, rules: RULES });
    assert.notEqual(lone.level, "confirmed");
    assert.ok(fraudLevelRank(lone.level) <= fraudLevelRank("suspected"));
    assert.deepEqual(lone.reasons, ["cvc_fail"]);
    // even with a huge cvc_fail weight the clamp holds
    const huge = scoreFraud({ signals: { cvcCheck: "fail" }, rules: { ...RULES, weights: { cvc_fail: 1000 } } });
    assert.equal(huge.level, "suspected");
  });

  it("a CVC fail plus actual evidence can reach confirmed", () => {
    const withEvidence = scoreFraud({ signals: { cvcCheck: "fail", efw: true }, rules: RULES });
    assert.equal(withEvidence.level, "confirmed");
    assert.ok(withEvidence.reasons.includes("efw"));
    assert.ok(withEvidence.reasons.includes("cvc_fail"));
  });

  it("country mismatch plus CVC fail reaches confirmed by score when both are present", () => {
    const s = scoreFraud({ signals: { cvcCheck: "fail", countryMismatch: true }, rules: { ...RULES, suspectedAt: 40, confirmedAt: 60 } });
    assert.equal(s.level, "confirmed");
  });

  it("an EFW, a lost dispute or a reviewer block is confirmed on its own", () => {
    assert.equal(scoreFraud({ signals: { efw: true }, rules: RULES }).level, "confirmed");
    assert.equal(scoreFraud({ signals: { disputeLost: true }, rules: RULES }).level, "confirmed");
    assert.equal(scoreFraud({ signals: { reviewerBlocked: true }, rules: RULES }).level, "confirmed");
  });

  it("never lowers the level: a scorer call cannot make a confirmed account legitimate again", () => {
    const s = scoreFraud({ signals: {}, rules: RULES, current: "confirmed", cleanHistory: true });
    assert.equal(s.level, "confirmed");
    assert.equal(s.prevLevel, "confirmed");
  });

  it("records the reasons and set_by as rule:<id>, never free text", () => {
    const s = scoreFraud({ signals: { cvcCheck: "fail", countryMismatch: true }, rules: RULES });
    assert.ok(s.reasons.includes("cvc_fail"));
    assert.ok(s.reasons.includes("country_mismatch"));
    assert.match(s.setBy, /^rule:[a-z_]+$/);
  });
});

describe("ENG-1230 fraud scorer: alerts", () => {
  it("raises one alert per kind over threshold, keyed by the window bucket", () => {
    const alerts = evaluateFraudAlerts({ windowStart: 1000, windowEnd: 4000, failedPayments: 12, cvcFails: 0, smallFirstCharges: 0, cardAcrossAccounts: 0, signupBurstNetwork: 0, newSuspected: 0, ids: ["acct_x"] }, RULES);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.kind, "failed_payment_spike");
    assert.equal(alerts[0]!.count, 12);
    assert.equal(alerts[0]!.key, "failed_payment_spike:1000-4000");
    const again = evaluateFraudAlerts({ windowStart: 1000, windowEnd: 4000, failedPayments: 12, cvcFails: 0, smallFirstCharges: 0, cardAcrossAccounts: 0, signupBurstNetwork: 0, newSuspected: 0 }, RULES);
    assert.equal(again[0]!.key, alerts[0]!.key);
  });

  it("all six alert kinds fire at their thresholds", () => {
    const alerts = evaluateFraudAlerts(
      { windowStart: 1, windowEnd: 2, failedPayments: 5, cvcFails: 5, smallFirstCharges: 5, cardAcrossAccounts: 3, signupBurstNetwork: 10, newSuspected: 5 },
      RULES,
    );
    assert.deepEqual(alerts.map((a) => a.kind).sort(), ["card_across_accounts", "cvc_fail_spike", "failed_payment_spike", "signup_burst_network", "small_charge_burst", "suspected_jump"]);
  });

  it("a small first charge is judged against the private threshold", () => {
    assert.equal(isSmallFirstCharge(300, RULES), true);
    assert.equal(isSmallFirstCharge(50000, RULES), false);
    assert.equal(isSmallFirstCharge(0, RULES), false);
  });
});

describe("ENG-1230 fraud scorer: rules and event shape", () => {
  it("parseFraudRules falls back safely and never confirms on CVC alone", () => {
    const broken = parseFraudRules(null);
    assert.equal(broken.confirmedAt, FALLBACK_RULES.confirmedAt);
    assert.equal(scoreFraud({ signals: { cvcCheck: "fail" }, rules: broken }).level !== "confirmed", true);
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
