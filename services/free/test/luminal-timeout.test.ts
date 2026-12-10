import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { SMALL_PROMPT_TOKENS, TOKENS_PER_EXTRA_SECOND, LUMINAL_TIMEOUT_MAX_SECONDS, luminalFirstByteTimeoutForPrompt } from "../src/config.js";

/**
 * ENG-511: Luminal is the last DeepSeek upstream, so it only receives the prompts nothing else
 * takes, and those need 10-40 s of prefill (measured 10 Dec: 10.3 s at 50k real prompt tokens,
 * 28.3 s at 200k, 39.4 s at 400k). A flat 12 s failed 55 of 56 real requests. The wait now grows
 * with the prompt, on top of the configured floor.
 */
describe("Luminal first-byte timeout grows with the prompt (ENG-511)", () => {
  const base = 12;

  it("gives a small prompt exactly the configured floor", () => {
    assert.equal(luminalFirstByteTimeoutForPrompt(base, 0), base);
    assert.equal(luminalFirstByteTimeoutForPrompt(base, 2 * SMALL_PROMPT_TOKENS), base);
    assert.equal(luminalFirstByteTimeoutForPrompt(base, 2 * SMALL_PROMPT_TOKENS + 8_000), base + 0.5);
  });

  it("covers the measured prefill with margin at the sizes that actually reach Luminal", () => {
    const seconds = (realTokens: number) => luminalFirstByteTimeoutForPrompt(base, realTokens * 2);
    // Measured first token: 10.3 s at 50k, 28.3 s at 200k, 39.4 s at 400k.
    assert.ok(seconds(50_000) >= 10.3, "50k prompt tokens are served within the wait");
    assert.ok(seconds(200_000) >= 28.3, "200k prompt tokens are served within the wait");
    assert.ok(seconds(400_000) >= 39.4, "400k prompt tokens are served within the wait");
  });

  it("never waits longer than the cap and never goes backwards", () => {
    assert.equal(luminalFirstByteTimeoutForPrompt(base, 2 * 10_000_000), LUMINAL_TIMEOUT_MAX_SECONDS);
    let previous = 0;
    for (let estimate = 0; estimate <= 2_000_000; estimate += 20_000) {
      const value = luminalFirstByteTimeoutForPrompt(base, estimate);
      assert.ok(value >= previous, `monotone at ${estimate}`);
      assert.ok(value >= base && value <= LUMINAL_TIMEOUT_MAX_SECONDS, `inside the bounds at ${estimate}`);
      previous = value;
    }
    assert.ok(TOKENS_PER_EXTRA_SECOND > 0);
  });
});

/**
 * The same rule seen from the request: a prompt big enough for Luminal only still gives up at a
 * wait that grew past the floor, and the request still fails over to the next upstream.
 */
describe("a big prompt waits longer on Luminal before failing over (ENG-511)", () => {
  let ips = 0;
  const ip = () => `10.31.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

  function rows(service: Service): Array<{ upstream: string; status: string }> {
    service.directory();
    const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
    return db.prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string }>;
  }

  it("uses the grown timeout, not the configured floor", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      LUMINAL_API_KEY: "lum-test",
      // 0.05 s floor, so the grown wait is measurable without a slow test.
      LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
      OPENRELAY_API_KEY: "or_test_secret",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: MODEL,
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0",
    });
    service.setOpenRelay(() => Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) }));
    service.setLuminal(() => new Promise<Response>(() => undefined));
    const token = (await service.signIn({ id: 502, login: "p502" })).access_token;
    // ~20k prompt tokens by the estimator (2 bytes a token): 10k real, past the small prompt.
    const content = "x".repeat(40_000);
    const started = Date.now();
    const response = await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content }] } });
    await response.text();
    const elapsed = Date.now() - started;
    assert.equal(response.status, 200, "the next upstream still served it");
    assert.ok(elapsed >= 200, `waited past the 0.05 s floor on a big prompt (waited ${elapsed} ms)`);
    assert.ok(elapsed < 5_000, `still gave up and failed over quickly (waited ${elapsed} ms)`);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "upstream_timeout"], ["openrelay", "ok"]]);
  });
});
