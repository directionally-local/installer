import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseUsage } from "../src/quota.js";
import { parseInferactUsage } from "../src/inferact-usage.js";
import { meterStream, type StreamOutcome } from "../src/sse.js";

async function metered(value: unknown, parser?: typeof parseUsage) {
  const wire = `data: ${JSON.stringify({ usage: value })}\n\ndata: [DONE]\n\n`;
  const bytes = new TextEncoder().encode(wire);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, ++offset));
    },
  });
  let outcome: StreamOutcome | undefined;
  const output = meterStream(body, async (result) => { outcome = result; }, undefined, parser);
  assert.equal(await new Response(output).text(), wire);
  assert.equal(outcome?.upstreamFailed, false);
  return outcome?.usage;
}

describe("Inferact cached usage (JSON and fragmented SSE)", () => {
  const usage = { prompt_tokens: 100, completion_tokens: 10 };
  async function check(value: unknown, expected: number) {
    const before = structuredClone(value);
    assert.equal(parseInferactUsage(value)?.cachedTokens, expected);
    assert.equal((await metered(value, parseInferactUsage))?.cachedTokens, expected);
    assert.deepEqual(value, before);
  }

  it("accepts top-level-only cache hits, floors and preserves cost", async () => {
    const value = Object.freeze({ ...usage, prompt_cache_hit_tokens: 60.9, cost: 0.125 });
    await check(value, 60);
    assert.equal(parseInferactUsage(value)?.costUsd, 0.125);
  });

  it("prefers valid standard cached tokens, including zero", async () => {
    for (const cached of [0, 40, 40.9]) {
      await check(Object.freeze({ ...usage, prompt_tokens_details: Object.freeze({ cached_tokens: cached }), prompt_cache_hit_tokens: 60 }), Math.floor(cached));
    }
  });

  it("falls back when standard cached tokens are absent or invalid", async () => {
    for (const details of [undefined, null, {}, { cached_tokens: undefined }, { cached_tokens: null }, { cached_tokens: -1 }, { cached_tokens: NaN }, { cached_tokens: Infinity }, { cached_tokens: "40" }, { cached_tokens: {} }, "malformed"]) {
      if (details && typeof details === "object") Object.freeze(details);
      await check(Object.freeze({ ...usage, prompt_tokens_details: details, prompt_cache_hit_tokens: 60.9 }), 60);
    }
  });

  it("rejects negative, nonfinite and malformed fallback counts", async () => {
    for (const cached of [undefined, null, -1, NaN, Infinity, -Infinity, "60", {}, [], true]) {
      await check({ ...usage, prompt_cache_hit_tokens: cached }, 0);
    }
  });

  it("clamps both formats without falling back from a valid standard count", async () => {
    await check({ ...usage, prompt_cache_hit_tokens: 200 }, 100);
    await check({ ...usage, prompt_tokens_details: { cached_tokens: 200 }, prompt_cache_hit_tokens: 60 }, 100);
    await check({ ...usage, prompt_tokens: 0, prompt_cache_hit_tokens: 60 }, 0);
  });

  it("preserves shared validation of missing or invalid usage", async () => {
    for (const value of [undefined, null, false, "bad", [], {}, { prompt_tokens: -1, completion_tokens: 10 }, { prompt_tokens: 100, completion_tokens: "10", prompt_cache_hit_tokens: 60 }]) {
      assert.equal(parseInferactUsage(value), undefined);
      assert.equal(await metered(value, parseInferactUsage), undefined);
    }
  });

  it("does not enable the fallback in shared parseUsage or default meterStream", async () => {
    const value = { ...usage, prompt_cache_hit_tokens: 60 };
    assert.equal(parseUsage(value)?.cachedTokens, 0);
    assert.equal((await metered(value))?.cachedTokens, 0);
    const standard = { ...value, prompt_tokens_details: { cached_tokens: 20 } };
    assert.equal(parseUsage(standard)?.cachedTokens, 20);
    assert.equal((await metered(standard))?.cachedTokens, 20);
  });
});
