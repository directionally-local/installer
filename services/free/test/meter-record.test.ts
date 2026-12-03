import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL } from "./harness.js";

/**
 * ENG-142: the per-person weekly meter (Account DO `family_tokens`, plus the week's spend and
 * top-ups) and the rollup (Directory `person_daily`) disagreed by up to 80x on tool-key accounts.
 * The charge and its request record used to be two calls from the request's execution context:
 * a client that hung up let Cloudflare end that context after the charge had committed and
 * before the record was written, so the person was counted for requests the stats never saw.
 *
 * The invariant now: the settle writes its own request record, in the same call. A settle made
 * straight on the account object with no follow-up call from the caller must leave exactly one
 * row behind, and the meter must agree with it.
 */
describe("ENG-142: a settle writes its request record in the same call", () => {
  it("logs the request from inside AccountObject.settle, with the tokens it charged", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test" });
    await service.signIn({ id: 100, login: "alice" });
    const account = service.account(100) as any;
    const limits = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    const reserved = await account.reserve({ pool: "deepseek", promptEstimate: 1_000, requestedMaxTokens: 100, limits, now: service.clock.now, provider: "luminal", model: MODEL });
    assert.equal(reserved.ok, true);
    const usage = { promptTokens: 1_200, completionTokens: 34, cachedTokens: 1_000, costUsd: undefined };
    const settled = await account.settle({
      reservationId: reserved.reservationId,
      charged: 254,
      costUsd: 0.001,
      rawTokens: 1_234,
      usage,
      limits,
      now: service.clock.now,
      record: { githubId: 100, isAdmin: false, at: service.clock.now, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal", ttfbMs: 40, ttftMs: 90 },
      credit: { chargeNothing: false, prices: { input: 0.035, cached: 0.006, output: 0.315 } },
    });
    const detail = (await service.directory().personDetail(100, service.clock.now)) as { weekly: Array<{ requests: number; tokensIn: number; tokensOut: number; tokensCharged: number }> };
    const week = detail.weekly.at(-1)!;
    assert.equal(week.requests, 1, "the settle wrote its request record");
    assert.equal(week.tokensIn, 1_200);
    assert.equal(week.tokensOut, 34);
    assert.equal(week.tokensCharged, 254);
    // And the meter agrees with the row: the number the limits and the dashboard read is the
    // same as the number the usage stats and the stats feed are built on.
    const allowance = (await account.allowance(service.clock.now, limits)) as { budgets: { deepseek: { tokensThisWeek: number } } };
    assert.equal(allowance.budgets.deepseek.tokensThisWeek, 1_234);
    assert.deepEqual(settled.alerts, [], "no alerts for a plain request");
  });
});
