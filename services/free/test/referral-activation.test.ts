import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DAY_MS } from "../src/week.js";
import { DEFAULT_REFERRAL_ACTIVATION_BAR, referralActivated, utcDay } from "../src/referrals.js";

/**
 * ENG-1147: the referral reward pays out only once the referred account reaches the activation
 * bar: >= 1M real tokens served on >= 2 distinct UTC days within 14 days of sign-up (the sign-up
 * UTC day is day 0; the window runs day 0 to day 13 inclusive).
 */

const SIGNUP = Date.parse("2026-12-01T08:30:00.000Z");
const D0 = utcDay(SIGNUP);

describe("ENG-1147: the referral activation bar", () => {
  it("has Ash's default bar: 1M real tokens on 2 UTC days within 14 days", () => {
    assert.deepEqual(DEFAULT_REFERRAL_ACTIVATION_BAR, { realTokens: 1_000_000, days: 2, windowDays: 14 });
  });

  it("does not count a single heavy day", () => {
    assert.equal(referralActivated([{ day: D0, realTokens: 5_000_000 }], SIGNUP), false);
  });

  it("does not count two days each under the threshold", () => {
    assert.equal(
      referralActivated(
        [
          { day: D0, realTokens: 600_000 },
          { day: D0 + 1, realTokens: 600_000 },
        ],
        SIGNUP,
      ),
      false,
    );
  });

  it("counts two distinct UTC days at the threshold inside the window", () => {
    assert.equal(
      referralActivated(
        [
          { day: D0, realTokens: 1_000_000 },
          { day: D0 + 1, realTokens: 1_000_000 },
        ],
        SIGNUP,
      ),
      true,
    );
    assert.equal(
      referralActivated(
        [
          { day: D0 + 3, realTokens: 1_200_000 },
          { day: D0 + 13, realTokens: 1_000_000 },
        ],
        SIGNUP,
      ),
      true,
      "the last day of the 14-day window (day 13) still counts",
    );
  });

  it("does not count days outside the 14-day window", () => {
    // Day 14 is the first day out; day 13 with day 14 is only one qualifying day.
    assert.equal(
      referralActivated(
        [
          { day: D0 + 13, realTokens: 1_000_000 },
          { day: D0 + 14, realTokens: 1_000_000 },
        ],
        SIGNUP,
      ),
      false,
    );
    assert.equal(
      referralActivated(
        [
          { day: D0, realTokens: 1_000_000 },
          { day: D0 + 20, realTokens: 9_000_000 },
        ],
        SIGNUP,
      ),
      false,
    );
  });

  it("does not count a day before sign-up", () => {
    assert.equal(
      referralActivated(
        [
          { day: D0 - 1, realTokens: 1_000_000 },
          { day: D0 + 1, realTokens: 1_000_000 },
        ],
        SIGNUP,
      ),
      false,
    );
  });
});
