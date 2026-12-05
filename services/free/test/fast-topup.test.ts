import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, NOW, type Service } from "./harness.js";
import { ConfigError, readFreeConfig } from "../src/config.js";
import { countedLimit } from "../src/plans.js";
import { limitRefusal } from "../src/plan-limits.js";
import { signatureHeader } from "../src/stripe.js";

/**
 * Fast top-up packs (ENG-274): the config defaults and parser, a Fast account's pack Checkout with
 * an inline price, the webhook that grants counted tokens, and the Fast plans' at-cap message.
 */

const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const SECRET = "<redacted>";
const BILLING = { STRIPE_SECRET_KEY: "<redacted>", STRIPE_WEBHOOK_SECRET: SECRET };
const DAY = 86_400_000;
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

let ips = 0;
const ip = () => `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", PAID_PLANS: "true", LUMINAL_API_KEY: "<redacted>", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account 100 a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max" | "fast20" | "fast60" | "fast129", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

async function meOf(service: Service, token: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/v1/me", { token, ip: ip() });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

async function signed(service: Service, type: string, object: Record<string, unknown>, id: string): Promise<Response> {
  const body = JSON.stringify({ id, object: "event", type, created: Math.floor(service.clock.now / 1000), data: { object } });
  return service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(SECRET, Math.floor(service.clock.now / 1000), body) } });
}

describe("Fast top-up packs: config", () => {
  it("defaults to 50M for $6 and 100M for $12, valid 90 days", () => {
    assert.deepEqual(readFreeConfig(BASE).offers.fastTopup, {
      packs: [
        { tokens: 50_000_000, priceUsd: 6 },
        { tokens: 100_000_000, priceUsd: 12 },
      ],
      validDays: 90,
    });
  });

  it("parses FAST_TOPUP_PACKS as tokens:USD pairs, sorted by tokens", () => {
    const parsed = config({ FAST_TOPUP_PACKS: "100000000:12,50000000:6", FAST_TOPUP_VALID_DAYS: "30" });
    assert.deepEqual(parsed.offers.fastTopup, {
      packs: [
        { tokens: 50_000_000, priceUsd: 6 },
        { tokens: 100_000_000, priceUsd: 12 },
      ],
      validDays: 30,
    });
    // Missing or empty: the defaults.
    assert.deepEqual(config({ FAST_TOPUP_PACKS: "" }).offers.fastTopup.packs, readFreeConfig(BASE).offers.fastTopup.packs);
    for (const bad of ["0:6", "50000000:0", "50000000", "50000000:6:1", "-1:6", "50000000:abc"]) {
      assert.throws(() => config({ FAST_TOPUP_PACKS: bad }), ConfigError, bad);
    }
  });

  it("shows the packs in offers() with exact labels and prices", async () => {
    const { offers } = await import("../src/app.js");
    assert.deepEqual(offers(readFreeConfig(BASE)).fastTopup, {
      validDays: 90,
      packs: [
        { tokens: 50_000_000, tokensLabel: "50M", priceUsd: 6, price: "$6" },
        { tokens: 100_000_000, tokensLabel: "100M", priceUsd: 12, price: "$12" },
      ],
    });
  });
});

describe("Fast top-up packs: checkout", () => {
  it("sells a pack to a Fast account with an inline price, no Stripe Price needed", async () => {
    const { service, token } = await world(BILLING);
    await subscribe(service, "fast20");
    const response = await service.request("POST", "/v1/billing/checkout", { token, ip: ip(), body: { product: "topup", pack: 50_000_000 } });
    assert.equal(response.status, 200, await response.clone().text());
    const form = service.calls.stripe.at(-1)!.form;
    assert.equal(form.get("line_items[0][price_data][unit_amount]"), "600");
    assert.equal(form.get("line_items[0][price_data][currency]"), "usd");
    assert.equal(form.get("line_items[0][quantity]"), "1");
    assert.equal(form.get("line_items[0][price]"), null);
    assert.equal(form.get("metadata[topup_kind]"), "tokens");
    assert.equal(form.get("metadata[topup_tokens]"), "50000000");
    assert.equal(form.get("metadata[topup_counted]"), String(countedLimit(50_000_000, 0.02)));
    assert.equal(form.get("metadata[topup_counted]"), "3205000");
    assert.equal(form.get("metadata[plan]"), "fast20");
  });

  it("refuses a pack to a standard plan, and an unknown pack", async () => {
    const { service, token } = await world(BILLING);
    await subscribe(service, "plus");
    const refused = await service.request("POST", "/v1/billing/checkout", { token, ip: ip(), body: { product: "topup", pack: 50_000_000 } });
    assert.equal(refused.status, 403);
    const error = await errorOf(refused);
    assert.equal(error.code, "fast_topup_unavailable");
    assert.equal(error.message, "Fast top-ups come with the Fast plans. Pick a Fast plan at dl.new to top up.");
    const unknown = await service.request("POST", "/v1/billing/checkout", { token, ip: ip(), body: { product: "topup", pack: 123 } });
    assert.equal(unknown.status, 400);
    assert.equal((await errorOf(unknown)).code, "invalid_request");
  });
});

describe("Fast top-up packs: the webhook", () => {
  it("grants the counted tokens once, for 90 days", async () => {
    const { service, token } = await world(BILLING);
    await subscribe(service, "fast20");
    const session = {
      id: "cs_fast_1",
      object: "checkout.session",
      mode: "payment",
      client_reference_id: "100",
      customer: "cus_100",
      payment_status: "paid",
      amount_subtotal: 600,
      amount_total: 654,
      metadata: { github_id: "100", product: "topup", topup_kind: "tokens", topup_tokens: "50000000", topup_counted: "3205000", plan: "fast20" },
    };
    assert.equal((await signed(service, "checkout.session.completed", session, "evt_fast_1")).status, 200);
    let me = await meOf(service, token);
    assert.equal(me.topupTokensLeft, 3_205_000);
    assert.equal(me.allowance.topups.tokensExpiresAt, new Date(NOW + 90 * DAY).toISOString());
    // A second delivery of the same session adds nothing.
    assert.equal((await signed(service, "checkout.session.completed", session, "evt_fast_2")).status, 200);
    me = await meOf(service, token);
    assert.equal(me.topupTokensLeft, 3_205_000);
  });

  it("serves a fast20 account past the cap off the pack, not the week", async () => {
    const { service, token } = await world(BILLING);
    await subscribe(service, "fast20");
    // 40M real tokens at the plan mix: 2,564,000 counted, exactly the weekly limit.
    service.setLuminal(() => completion(luminalUsage(2_564_000, 0)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402);
    assert.equal((await errorOf(refused)).code, "plan_limit");
    // The 50M pack's Checkout completes: 3,205,000 counted, scoped to DeepSeek.
    const session = {
      id: "cs_fast_2",
      object: "checkout.session",
      mode: "payment",
      client_reference_id: "100",
      customer: "cus_100",
      payment_status: "paid",
      amount_subtotal: 600,
      amount_total: 654,
      metadata: { github_id: "100", product: "topup", topup_kind: "tokens", topup_tokens: "50000000", topup_counted: "3205000", plan: "fast20" },
    };
    assert.equal((await signed(service, "checkout.session.completed", session, "evt_fast_2")).status, 200);
    assert.equal((await meOf(service, token)).topupTokensLeft, 3_205_000);
    // The next request is served, charged to the pack: the plan's week stays at its cap.
    service.setLuminal(() => completion(luminalUsage(1_000, 0)));
    const served = await chat(service, token, MODEL);
    assert.equal(served.status, 200, await served.clone().text());
    assert.ok((await meOf(service, token)).topupTokensLeft < 3_205_000);
    const usage = await service.request("GET", "/v1/usage", { token, ip: ip() });
    assert.equal(usage.status, 200, await usage.clone().text());
    const meter = ((await usage.json()) as Record<string, any>).models.find((entry: Record<string, any>) => entry.model === MODEL);
    assert.equal(meter.countedUsed, 2_564_000, "the plan's week did not grow");
  });
});

describe("Fast plans: the at-cap message", () => {
  it("tells a fast20 account to top up or move to Fast Plus", async () => {
    const { service, token } = await world();
    await subscribe(service, "fast20");
    // 40M real tokens at the plan mix: 2,564,000 counted, exactly the weekly limit.
    service.setLuminal(() => completion(luminalUsage(2_564_000, 0)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    assert.equal(error.message, "You've used 40M of 40M this week. Resets Mon 00:00 UTC. Top up 50M for $6, or move to Fast Plus: 120M/week for $60.");
    assert.deepEqual(error.topUp, { tokens: 50_000_000, priceUsd: 6 });
  });

  it("tells a fast129 account to top up, with no plan above it", async () => {
    const { service, token } = await world();
    await subscribe(service, "fast129");
    // 260M real tokens at the plan mix: 16,666,000 counted.
    service.setLuminal(() => completion(luminalUsage(16_666_000, 0)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402);
    const error = await errorOf(refused);
    assert.equal(error.code, "plan_limit");
    assert.equal(error.message, "You've used 260M of 260M this week. Resets Mon 00:00 UTC. Top up 50M for $6.");
    assert.deepEqual(error.topUp, { tokens: 50_000_000, priceUsd: 6 });
  });

  it("leaves a standard plan's limit message unchanged", () => {
    const refusal = limitRefusal("plus", { model: MODEL, name: "DeepSeek V4.1 Flash", counted: 9_615_000, limit: 9_615_000, realLimit: 150_000_000 }, NOW, readFreeConfig(BASE));
    assert.equal(refusal.message, "DeepSeek V4.1 Flash weekly limit reached, resumes Mon 00:00 UTC (in 4d 12h). Upgrade to Max for ~450M/week: dl.new/upgrade");
    assert.equal(refusal.details.topUp, undefined);
  });
});
