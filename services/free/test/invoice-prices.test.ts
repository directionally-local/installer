import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEEPSEEK_MODEL, attemptListPrices, creditPrices, modelById, onUpstream, providerListPrices, upstreamsOf, ULTRAFAST_MODEL } from "../src/models.js";

/**
 * ENG-1196: provider prices in models.ts reconciled with vendor invoices (2026-12-29).
 * Fireworks and Relace bill the invoiced rates directly; DeepInfra keeps its list price in
 * creditPrices and records the invoiced 49%-of-list rate in billedPrices.
 */

const FIREWORKS_BILLED = { input: 0.375, cached: 0.0075, output: 1.5 };
const RELACE_BILLED = { input: 0.10, cached: 0.002, output: 0.40 };
const DEEPINFRA_LIST = { input: 0.2, cached: 0.006, output: 0.6 };
const DEEPINFRA_BILLED = { input: 0.098, cached: 0.00294, output: 0.294 };

describe("ENG-1196: invoiced provider prices", () => {
  it("DeepSeek's Fireworks upstream bills 0.375 / 0.0075 / 1.5 per Mtok", () => {
    const model = modelById(DEEPSEEK_MODEL)!;
    const fireworks = upstreamsOf(model).find((upstream) => upstream.provider === "fireworks");
    assert.ok(fireworks);
    assert.deepEqual(fireworks!.creditPrices, FIREWORKS_BILLED);
    assert.deepEqual(onUpstream(model, "fireworks").creditPrices, FIREWORKS_BILLED);
    assert.deepEqual(attemptListPrices(onUpstream(model, "fireworks"), "fireworks"), FIREWORKS_BILLED);
  });

  it("Ultra Fast keeps its allowance prices and bills Fireworks at the invoiced rate", () => {
    const ultrafast = modelById(ULTRAFAST_MODEL)!;
    assert.deepEqual(ultrafast.prices, { input: 1.2, cached: 0.024, output: 4.8 });
    assert.deepEqual(ultrafast.creditPrices, FIREWORKS_BILLED);
    const firstChoice = ultrafast.firstChoice!.find((upstream) => upstream.provider === "fireworks");
    assert.ok(firstChoice);
    assert.deepEqual(firstChoice!.creditPrices, FIREWORKS_BILLED);
    assert.deepEqual(creditPrices(onUpstream(ultrafast, "fireworks")), FIREWORKS_BILLED);
  });

  it("DeepSeek's Relace upstream bills 0.10 / 0.002 / 0.40 per Mtok", () => {
    const model = modelById(DEEPSEEK_MODEL)!;
    const relace = upstreamsOf(model).find((upstream) => upstream.provider === "relace");
    assert.ok(relace);
    assert.deepEqual(relace!.creditPrices, RELACE_BILLED);
    assert.deepEqual(onUpstream(model, "relace").creditPrices, RELACE_BILLED);
    assert.deepEqual(attemptListPrices(onUpstream(model, "relace"), "relace"), RELACE_BILLED);
  });

  it("DeepSeek's DeepInfra upstream keeps list creditPrices and records the billed rate", () => {
    const model = modelById(DEEPSEEK_MODEL)!;
    const deepinfra = upstreamsOf(model).find((upstream) => upstream.provider === "deepinfra");
    assert.ok(deepinfra);
    assert.deepEqual(deepinfra!.creditPrices, DEEPINFRA_LIST);
    assert.deepEqual(deepinfra!.billedPrices, DEEPINFRA_BILLED);
    assert.deepEqual(creditPrices(onUpstream(model, "deepinfra")), DEEPINFRA_BILLED);
    assert.deepEqual(attemptListPrices(onUpstream(model, "deepinfra"), "deepinfra"), DEEPINFRA_BILLED);
    // DeepSeek's own (Luminal) credit prices are unchanged.
    assert.deepEqual(model.creditPrices, { input: 0.1425, cached: 0.0029, output: 0.57 });
    assert.deepEqual(creditPrices(model), { input: 0.1425, cached: 0.0029, output: 0.57 });
  });

  it("other DeepInfra models are untouched", () => {
    const kimi = modelById("moonshotai/kimi-k3.1-pro")!;
    const kimiDeepinfra = upstreamsOf(kimi).find((upstream) => upstream.provider === "deepinfra");
    assert.ok(kimiDeepinfra);
    assert.deepEqual(kimiDeepinfra!.creditPrices, { input: 1.9, cached: 0.19, output: 9.5 });
    assert.equal(kimiDeepinfra!.billedPrices, undefined);
    assert.deepEqual(creditPrices(modelById("z-ai/glm-5.3-flash")!), { input: 0.15, cached: 0.03, output: 0.5 });
    assert.deepEqual(creditPrices(modelById("tencent/hy4.1-flash")!), { input: 0.056, cached: 0.0024, output: 0.2248 });
  });

  it("providerListPrices returns the provider's list rate before invoiced discounts (ENG-1292)", () => {
    const deepseek = modelById(DEEPSEEK_MODEL)!;
    assert.deepEqual(providerListPrices(deepseek, "deepinfra"), DEEPINFRA_LIST);
    assert.deepEqual(providerListPrices(deepseek, "openrelay"), { input: 0.18, cached: 0.004, output: 0.80 });
    assert.deepEqual(providerListPrices(deepseek, "openrouter"), deepseek.prices);
    assert.deepEqual(providerListPrices(deepseek, "luminal"), { input: 0.1425, cached: 0.0029, output: 0.57 });
  });

  it("DeepSeek's upstream order is unchanged", () => {
    assert.deepEqual(
      upstreamsOf(modelById(DEEPSEEK_MODEL)!).map((upstream) => upstream.provider),
      ["fireworks", "openrelay", "deepinfra", "relace", "autoloops", "inferact", "openrouter", "luminal"],
    );
  });
});
