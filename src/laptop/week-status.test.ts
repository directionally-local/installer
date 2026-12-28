import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatTwoSig, formatWeekStatus, weekStatus, type WeekStatusInput } from "./week-status.js";

/**
 * Experiment R1's line (ENG-478): real tokens at the plan mix, treatment only, silent on any
 * failure, and the shown beacon only after a line was rendered.
 */

const KEY = { key: "dl_sk_test", baseUrl: "https://api.example" };

function treatment(overrides: Partial<WeekStatusInput> = {}): WeekStatusInput {
  return { r1: { arm: "treatment" }, week: { leftAtMix: 240_000_000 }, ...overrides };
}

/** A fetch that answers with `body` (or throws) and records every URL it was asked for. */
function fakeFetch(body: unknown, options: { status?: number; throws?: boolean } = {}) {
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    if (options.throws) throw new Error("network down");
    return new Response(JSON.stringify(body), { status: options.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, urls };
}

describe("formatTwoSig: two significant figures, rounded down", () => {
  it("keeps whole M/B suffixes and drops a zero second digit", () => {
    assert.equal(formatTwoSig(240_000_000), "240M");
    assert.equal(formatTwoSig(47_000_000), "47M");
    assert.equal(formatTwoSig(9_900_000), "9.9M");
    assert.equal(formatTwoSig(1_200_000), "1.2M");
    assert.equal(formatTwoSig(1_000_000_000), "1B");
  });

  it("rounds down, never up", () => {
    assert.equal(formatTwoSig(9_999_999), "9.9M");
    assert.equal(formatTwoSig(47_999_999), "47M");
    assert.equal(formatTwoSig(1_999_999_999), "1.9B");
  });
});

describe("formatWeekStatus: the line", () => {
  it("prints the base line for a treatment account", () => {
    assert.equal(formatWeekStatus(treatment()), "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC");
  });

  it("prints nothing for control and for no arm", () => {
    assert.equal(formatWeekStatus(treatment({ r1: { arm: "control" } })), undefined);
    assert.equal(formatWeekStatus(treatment({ r1: { arm: null } })), undefined);
    assert.equal(formatWeekStatus(treatment({ r1: null })), undefined);
  });

  it("says the week is used up, with no packs, Kimi or upsell", () => {
    assert.equal(
      formatWeekStatus(treatment({ week: { leftAtMix: 0, packLeftAtMix: 5_000_000, kimiLeftAtMix: 1_200_000 } })),
      "weekly DeepSeek tokens used up · resets Mon 00:00 UTC",
    );
  });

  it("appends top-up packs on the same line", () => {
    assert.equal(
      formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000, packLeftAtMix: 12_000_000 } })),
      "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC + ~12M in top-up packs",
    );
  });

  it("renders a 1B pack as ~1B, the real tokens the backend sends", () => {
    assert.equal(
      formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000, packLeftAtMix: 1_000_000_000 } })),
      "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC + ~1B in top-up packs",
    );
  });

  it("never appends pack text from a counted value: no packLeftAtMix means no packs", () => {
    // A 1B pack is 64.1M counted; the line must not read that as a balance.
    const line = formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000 } }));
    assert.equal(line, "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC");
    assert.doesNotMatch(line!, /top-up packs/);
    assert.doesNotMatch(formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000, packLeftAtMix: 0 } }))!, /top-up packs/);
  });

  it("appends Kimi when the backend sends a positive kimiLeftAtMix", () => {
    assert.equal(
      formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000, kimiLeftAtMix: 1_200_000 } })),
      "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC · Kimi ~1.2M left",
    );
    // Null (no Kimi row on the plan), zero and absent all print nothing.
    for (const kimiLeftAtMix of [null, 0, undefined]) {
      assert.doesNotMatch(formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000, kimiLeftAtMix } }))!, /Kimi/);
    }
  });

  it("prints a live trial's own meter, with no reset, packs or Kimi", () => {
    assert.equal(
      formatWeekStatus(treatment({ week: { trial: true, leftAtMix: 9_500_000 } })),
      "~9.5M free trial tokens left · doesn't reset",
    );
    // A trial has no weekly reset and never draws on packs or Kimi, even if the backend sent them.
    const line = formatWeekStatus(treatment({ week: { trial: true, leftAtMix: 9_500_000, packLeftAtMix: 5_000_000, kimiLeftAtMix: 1_200_000 } }));
    assert.equal(line, "~9.5M free trial tokens left · doesn't reset");
    assert.doesNotMatch(line!, /top-up packs|Kimi|resets/);
  });

  it("says a trial is used up", () => {
    assert.equal(formatWeekStatus(treatment({ week: { trial: true, leftAtMix: 0 } })), "free trial tokens used up");
  });

  it("prints nothing for a week with no DeepSeek cap during the test (ENG-1121)", () => {
    assert.equal(formatWeekStatus(treatment({ week: { leftAtMix: 240_000_000, uncapped: true } })), undefined);
    assert.equal(formatWeekStatus(treatment({ week: { uncapped: true, packLeftAtMix: 5_000_000, kimiLeftAtMix: 1_200_000 } })), undefined);
  });

  it("prints nothing without a readable week", () => {
    assert.equal(formatWeekStatus(treatment({ week: null })), undefined);
    assert.equal(formatWeekStatus(treatment({ week: {} })), undefined);
  });
});

describe("weekStatus: the fetch", () => {
  it("reads /v1/me?week=1&r1=1 and renders the line", async () => {
    const { fetch, urls } = fakeFetch(treatment());
    assert.equal(await weekStatus(KEY, { fetch }), "~240M DeepSeek tokens left this week · resets Mon 00:00 UTC");
    // The marker says this client can render the line, so only it may be assigned (ENG-478).
    assert.equal(urls[0], "https://api.example/v1/me?week=1&r1=1");
  });

  it("sends the shown beacon only after a rendered line", async () => {
    const shown = fakeFetch(treatment());
    await weekStatus(KEY, { fetch: shown.fetch });
    assert.equal(shown.urls.length, 2);
    assert.equal(shown.urls[1], "https://api.example/v1/me?week=1&r1=shown");

    const control = fakeFetch(treatment({ r1: { arm: "control" } }));
    assert.equal(await weekStatus(KEY, { fetch: control.fetch }), undefined);
    assert.equal(control.urls.length, 1, "no beacon without a line");
  });

  it("returns undefined on a non-200, a parse failure, a fetch error or a timeout, without throwing", async () => {
    assert.equal(await weekStatus(KEY, { fetch: fakeFetch(treatment(), { status: 500 }).fetch }), undefined);
    const bad = async () => new Response("not json", { status: 200 });
    assert.equal(await weekStatus(KEY, { fetch: bad }), undefined);
    assert.equal(await weekStatus(KEY, { fetch: fakeFetch(treatment(), { throws: true }).fetch }), undefined);
    const timeout = async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    };
    assert.equal(await weekStatus(KEY, { fetch: timeout }), undefined);
  });
});
