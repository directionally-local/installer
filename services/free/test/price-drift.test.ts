import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { policyOf, type Policy } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import type { ProviderAttempt } from "../src/provider-ledger.js";
import { RATE_VERSION } from "../src/models.js";
import { weekStart } from "../src/week.js";
const { runPriceDrift } = await import("../src/app.js");
import {
  MATEO_MENTION,
  PRICE_DRIFT_ALERT_WINDOW_MS,
  PRICE_DRIFT_MIN_REAL_TOKENS,
  PRICE_DRIFT_MIN_REQUESTS,
  priceDriftChecks,
  priceDriftMessage,
  type PriceDriftRow,
} from "../src/price-drift.js";

/**
 * ENG-912: the price-drift alarm compares provider-reported billed cost
 * (provider_attempts.reported_usd) with models.ts creditPrices for the same token mix, per
 * upstream+model over the trailing hour.
 */

const HOOK = "https://hooks.slack.com/services/eng";
const OPENRELAY_TABLE_PER_REQUEST = 0.0048; // 1M cached * $0.004/1M + 1000 output * $0.80/1M

function row(overrides: Partial<PriceDriftRow> = {}): PriceDriftRow {
  return {
    upstream: "openrelay",
    model: MODEL,
    requests: PRICE_DRIFT_MIN_REQUESTS,
    freshTokens: 0,
    cachedTokens: 1_000_000,
    outputTokens: 0,
    billedUsd: 0.004,
    attempts: 0,
    reportedAttempts: 0,
    ...overrides,
  };
}

function policy(service: Service): Policy {
  return policyOf(readFreeConfig(service.env as unknown as Record<string, unknown>));
}

async function recordDrift(service: Service, creditUsd: number, count = 10, at = NOW - 60_000): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const providerAttempt: ProviderAttempt = {
      at,
      githubId: 500,
      isAdmin: false,
      plan: "free",
      model: MODEL,
      provider: "openrelay",
      promptTokens: 1_000_000,
      cachedTokens: 1_000_000,
      completionTokens: 1000,
      rateVersion: RATE_VERSION,
      actualUsd: creditUsd,
      reportedUsd: creditUsd,
      shadowUsd: 0,
      incrementalUsd: 0,
      status: "ok",
      estimated: 0,
      uncapped: 0,
      internal: 0,
      weekStart: weekStart(NOW),
    };
    await service.directory().recordRequest(
      {
        githubId: 500,
        isAdmin: false,
        at,
        model: MODEL,
        promptTokens: 1_000_000,
        completionTokens: 1000,
        cachedTokens: 1_000_000,
        chargedTokens: 1_001_000,
        costUsd: 0,
        status: "ok",
        latencyMs: 1,
        upstream: "openrelay",
        creditUsd,
        providerAttempt,
      },
      policy(service),
    );
  }
}

async function recordAborted(service: Service, upstream: string, creditUsd: number, count = 10): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const providerAttempt: ProviderAttempt = {
      at: NOW - 60_000,
      githubId: 500,
      isAdmin: false,
      plan: "free",
      model: MODEL,
      provider: upstream,
      promptTokens: 150000,
      cachedTokens: 0,
      completionTokens: 0,
      rateVersion: RATE_VERSION,
      actualUsd: 0,
      reportedUsd: null,
      shadowUsd: 0,
      incrementalUsd: 0,
      status: "abandoned",
      estimated: 1,
      uncapped: 0,
      internal: 0,
      weekStart: weekStart(NOW),
    };
    await service.directory().recordRequest(
      {
        githubId: 500,
        isAdmin: false,
        at: NOW - 60_000,
        model: MODEL,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        chargedTokens: 0,
        costUsd: 0,
        status: "abandoned",
        latencyMs: null,
        upstream,
        creditUsd,
        providerAttempt,
      },
      policy(service),
    );
  }
}

describe("price drift checks", () => {
  it("does not flag exactly 1.25x table, and flags 1.26x", () => {
    const atThreshold = priceDriftChecks([row({ billedUsd: 0.004 * 1.25 })]);
    assert.equal(atThreshold.length, 1);
    assert.equal(atThreshold[0]!.ratio, 1.25);
    assert.equal(atThreshold[0]!.flagged, false);

    const above = priceDriftChecks([row({ billedUsd: 0.004 * 1.26 })]);
    assert.equal(above.length, 1);
    assert.equal(above[0]!.flagged, true);
  });

  it("does not flag a mix shift to all-fresh tokens when billed equals table for that mix", () => {
    // All fresh: 1M * $0.18/1M = $0.18 table; billed the same.
    const checks = priceDriftChecks([row({ freshTokens: 1_000_000, cachedTokens: 0, outputTokens: 0, billedUsd: 0.18 })]);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]!.ratio, 1);
    assert.equal(checks[0]!.flagged, false);
  });

  it("does not flag a thin sample: fewer than 10 requests or under 1M real tokens", () => {
    const fewRequests = priceDriftChecks([row({ requests: PRICE_DRIFT_MIN_REQUESTS - 1, billedUsd: 0.004 * 2 })]);
    assert.equal(fewRequests[0]!.enoughSample, false);
    assert.equal(fewRequests[0]!.flagged, false);

    const fewTokens = priceDriftChecks([row({ cachedTokens: PRICE_DRIFT_MIN_REAL_TOKENS - 1, billedUsd: 0.004 * 2 })]);
    assert.equal(fewTokens[0]!.enoughSample, false);
    assert.equal(fewTokens[0]!.flagged, false);
  });

  it("compares OpenRouter at the model's own list prices (what the ledger charges), not Luminal's creditPrices", () => {
    // OpenRouter DeepSeek 1214 list prices: $0.035 in / $0.006 cached / $0.315 out per 1M.
    // 1M cached tokens cost $0.006; at Luminal's creditPrices ($0.0029) this would read as 2.07x.
    const checks = priceDriftChecks([row({ upstream: "openrouter", cachedTokens: 1_000_000, outputTokens: 0, billedUsd: 0.006 })]);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]!.ratio, 1);
    assert.equal(checks[0]!.flagged, false);
    assert.ok(Math.abs(checks[0]!.tablePerMillionUsd - 0.006) < 1e-12);
  });

  it("skips an unknown model", () => {
    const checks = priceDriftChecks([row({ model: "unknown/model" })]);
    assert.deepEqual(checks, []);
  });

  it("formats the Slack message with Mateo, upstream, model, dollars and table", () => {
    const check = priceDriftChecks([row({ billedUsd: 0.004 * 1.3 })])[0]!;
    const message = priceDriftMessage(check);
    assert.ok(message.includes(MATEO_MENTION));
    assert.ok(message.includes("<@U0CU6TC4JMP>"));
    assert.ok(message.includes("openrelay"));
    assert.ok(message.includes(MODEL));
    assert.ok(message.includes("$"));
    assert.ok(message.includes("table"));
    assert.ok(message.includes("+30.0%"));
  });
});

describe("price drift service", () => {
  it("posts one Slack line to #product-eng at 1.3x table and respects the one-day cooldown", async () => {
    assert.equal(PRICE_DRIFT_ALERT_WINDOW_MS, 24 * 60 * 60_000);
    const service = await createService({ PRODUCT_ENG_WEBHOOK_URL: HOOK });
    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST * 1.3);
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      service.calls.webhooks.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("ok");
    };
    const checks = await runPriceDrift(service.env as never, fetcher, () => service.clock.now);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]!.flagged, true);
    assert.equal(checks[0]!.posted, true);
    assert.equal(service.calls.webhooks.length, 1);
    const post = service.calls.webhooks[0]!;
    assert.equal(post.url, HOOK);
    const text = String(post.body.text);
    assert.ok(text.startsWith(`${MATEO_MENTION} `));
    assert.match(text, /price-drift: openrelay deepseek\/deepseek-v4\.1-flash-1214/);
    assert.ok(text.includes("+30.0%"));

    await runPriceDrift(service.env as never, fetcher, () => service.clock.now + 1000);
    assert.equal(service.calls.webhooks.length, 1, "cooldown suppresses a second post within the day");

    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST * 1.3, 10, service.clock.now + 23 * 60 * 60_000 - 60_000);
    const stillCooling = await runPriceDrift(service.env as never, fetcher, () => service.clock.now + 23 * 60 * 60_000);
    assert.equal(stillCooling[0]!.posted, undefined);
    assert.equal(service.calls.webhooks.length, 1, "cooldown still suppresses at 23h");

    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST * 1.3, 10, service.clock.now + 24 * 60 * 60_000 - 60_000);
    const afterDay = await runPriceDrift(service.env as never, fetcher, () => service.clock.now + 24 * 60 * 60_000);
    assert.equal(afterDay[0]!.posted, true);
    assert.equal(service.calls.webhooks.length, 2, "re-alerts after the one-day cooldown");
  });

  it("does not claim the cooldown slot when the Slack post fails, and retries on the next tick", async () => {
    const service = await createService({ PRODUCT_ENG_WEBHOOK_URL: HOOK });
    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST * 1.3);
    let fail = true;
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      service.calls.webhooks.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return fail ? new Response("fail", { status: 500 }) : new Response("ok");
    };
    const first = await runPriceDrift(service.env as never, fetcher, () => service.clock.now);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.flagged, true);
    assert.equal(first[0]!.posted, undefined);
    assert.equal(service.calls.webhooks.length, 1);

    fail = false;
    const second = await runPriceDrift(service.env as never, fetcher, () => service.clock.now + 1000);
    assert.equal(second.length, 1);
    assert.equal(second[0]!.posted, true);
    assert.equal(service.calls.webhooks.length, 2, "retries on the next tick after a failed post");
  });

  it("does not flag aborted/no-usage estimated charges mixed with normal usage", async () => {
    const service = await createService({ PRODUCT_ENG_WEBHOOK_URL: HOOK });
    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST);
    await recordAborted(service, "openrelay", 1.5);
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      service.calls.webhooks.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("ok");
    };
    const checks = await runPriceDrift(service.env as never, fetcher, () => service.clock.now);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]!.flagged, false);
    assert.ok(Math.abs(checks[0]!.ratio - 1) < 1e-9);
    assert.equal(checks[0]!.requests, 10);
    assert.equal(service.calls.webhooks.length, 0);
  });

  it("does not flag a non-reporting provider whose credit_usd includes estimated charges", async () => {
    const service = await createService({ PRODUCT_ENG_WEBHOOK_URL: HOOK });
    for (let i = 0; i < 10; i += 1) {
      const providerAttempt: ProviderAttempt = {
        at: NOW - 60_000,
        githubId: 500,
        isAdmin: false,
        plan: "free",
        model: MODEL,
        provider: "deepinfra",
        promptTokens: 1_000_000,
        cachedTokens: 1_000_000,
        completionTokens: 1000,
        rateVersion: RATE_VERSION,
        actualUsd: OPENRELAY_TABLE_PER_REQUEST,
        reportedUsd: null,
        shadowUsd: 0,
        incrementalUsd: 0,
        status: "ok",
        estimated: 0,
        uncapped: 0,
        internal: 0,
        weekStart: weekStart(NOW),
      };
      await service.directory().recordRequest(
        {
          githubId: 500,
          isAdmin: false,
          at: NOW - 60_000,
          model: MODEL,
          promptTokens: 1_000_000,
          completionTokens: 1000,
          cachedTokens: 1_000_000,
          chargedTokens: 1_001_000,
          costUsd: 0,
          status: "ok",
          latencyMs: 1,
          upstream: "deepinfra",
          creditUsd: OPENRELAY_TABLE_PER_REQUEST,
          providerAttempt,
        },
        policy(service),
      );
    }
    await recordAborted(service, "deepinfra", 1.5);
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      service.calls.webhooks.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("ok");
    };
    const checks = await runPriceDrift(service.env as never, fetcher, () => service.clock.now);
    assert.equal(checks.length, 0);
    assert.equal(service.calls.webhooks.length, 0);
  });

  it("does not post when billed is only 1.2x table", async () => {
    const service = await createService({ PRODUCT_ENG_WEBHOOK_URL: HOOK });
    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST * 1.2);
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      service.calls.webhooks.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("ok");
    };
    const checks = await runPriceDrift(service.env as never, fetcher, () => service.clock.now);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]!.flagged, false);
    assert.equal(service.calls.webhooks.length, 0);
  });

  it("serves GET /admin/price-drift?minutes=60 and rejects minutes=0", async () => {
    const service = await createService({ PRODUCT_ENG_WEBHOOK_URL: HOOK });
    await recordDrift(service, OPENRELAY_TABLE_PER_REQUEST * 1.3);
    const cookie = await adminCookie(service);
    const response = await service.request("GET", "/admin/price-drift?minutes=60", { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { minutes: number; threshold: number; checks: Array<{ upstream: string; model: string; ratio: number; flagged: boolean }> };
    assert.equal(body.minutes, 60);
    assert.equal(body.threshold, 0.25);
    const check = body.checks.find((entry) => entry.upstream === "openrelay" && entry.model === MODEL);
    assert.ok(check, "openrelay row is present");
    assert.ok(Math.abs(check.ratio - 1.3) < 1e-9);
    assert.equal(check.flagged, true);

    const bad = await service.request("GET", "/admin/price-drift?minutes=0", { headers: { cookie } });
    assert.equal(bad.status, 400);
  });
});
