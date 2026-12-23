import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, MODEL, NOW, type Service } from "./harness.js";
import { PRICES, PAID_VARS, DL, FakeStripe } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { ULTRAFAST_MODEL } from "../src/models.js";
import { countedLimit, isFastPlan, isPaidPlan, isPlanOnSale, planLimitFor, planLimits, planName } from "../src/plans.js";
import { decide } from "../src/plan-limits.js";
import { PLANS, planOfPrice } from "../src/plan-prices.js";
import { adminCookie } from "./admin-web.js";

/**
 * The Fast plans (ENG-274): $20/$60/$129 DeepSeek-only plans with a hard weekly real-token cap
 * (40M/120M/260M), served by the Fireworks Ultra-fast route. The plan is chosen server-side from
 * the account; a standard plan, Free or trial can never reach the upstream client-side, and the
 * existing GitHub-id allowlist pilot keeps working.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });
const DAY = 86_400_000;

let ips = 0;
const ip = () => `10.21.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", LUMINAL_API_KEY: "lum-test", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, admin, token };
}

/** Makes account `githubId` a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "fast20" | "fast60" | "fast129" | "fast500", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

function rows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

describe("Fast plans: the numbers", () => {
  it("is four DeepSeek-only plans (Fast $500 at 1B included) with fast20 retired from sale", () => {
    const cfg = config();
    for (const [tier, real, price] of [["fast20", 40_000_000, 20], ["fast60", 120_000_000, 60], ["fast129", 260_000_000, 129], ["fast500", 1_000_000_000, 500]] as const) {
      assert.ok(isFastPlan(tier));
      assert.ok(isPaidPlan(tier));
      assert.deepEqual(planLimits(tier, cfg).map((limit) => [limit.model, limit.realTokens, limit.countedTokens]), [[ULTRAFAST_MODEL, real, countedLimit(real, cfg.cachedTokenWeight)]]);
      assert.equal(PLANS[tier].priceUsd, price);
      assert.equal(planName(tier), `Fast $${price}`);
      // No Kimi: it is a standard-plan perk.
      assert.equal(planLimitFor(tier, KIMI, cfg), undefined);
    }
    assert.equal(planName("starter"), "Starter");
    // ENG-346: fast20 stays a valid plan but is no longer sold; the rest of the Fast line is.
    assert.equal(isPlanOnSale("fast20"), false);
    assert.equal(isPlanOnSale("fast60"), true);
    assert.equal(isPlanOnSale("fast129"), true);
    assert.equal(isPlanOnSale("fast500"), true);
  });

  it("maps the Stripe price ids to the Fast plans", () => {
    const cfg = config({ STRIPE_PRICE_FAST20: "price_a", STRIPE_PRICE_FAST60: "price_b", STRIPE_PRICE_FAST129: "price_c", STRIPE_PRICE_FAST500: "price_d", STRIPE_PRICE_STARTER: "price_s" });
    assert.equal(planOfPrice(cfg.stripe.prices!, "price_a"), "fast20");
    assert.equal(planOfPrice(cfg.stripe.prices!, "price_b"), "fast60");
    assert.equal(planOfPrice(cfg.stripe.prices!, "price_c"), "fast129");
    assert.equal(planOfPrice(cfg.stripe.prices!, "price_d"), "fast500");
    assert.equal(planOfPrice(cfg.stripe.prices!, "price_s"), "starter");
  });

  it("enforces the weekly cap in counted tokens with no fallback, and offers the next Fast plan", () => {
    const cfg = config();
    const limit = countedLimit(40_000_000, cfg.cachedTokenWeight);
    const serve = decide({ plan: "fast20", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: limit - 1 }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(serve.kind, "serve");
    const refuse = decide({ plan: "fast20", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: limit }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(refuse.kind, "refuse");
    if (refuse.kind === "refuse") {
      assert.equal(refuse.code, "plan_limit");
      assert.match(refuse.message, /DeepSeek V4\.1 Flash Ultra Fast weekly limit reached/);
      // The next plan on the Fast line, never a standard one.
      assert.match(refuse.message, /Upgrade to Fast \$60 for ~120M\/week/);
      assert.equal(refuse.details.upgradePlan, "fast60");
    }
    // fast129 now offers fast500 (ENG-346); fast500 is the top of the line.
    const next = decide({ plan: "fast129", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: countedLimit(260_000_000, cfg.cachedTokenWeight) }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(next.kind, "refuse");
    if (next.kind === "refuse") {
      assert.match(next.message, /Upgrade to Fast \$500 for ~1B\/week/);
      assert.equal(next.details.upgradePlan, "fast500");
    }
    const top = decide({ plan: "fast500", requested: ULTRAFAST_MODEL, counted: { [ULTRAFAST_MODEL]: countedLimit(1_000_000_000, cfg.cachedTokenWeight) }, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(top.kind, "refuse");
    if (top.kind === "refuse") assert.doesNotMatch(top.message, /Upgrade to/);
  });

  it("refuses Kimi on a Fast plan, naming DeepSeek only", () => {
    const cfg = config();
    const refuse = decide({ plan: "fast20", requested: KIMI, counted: {}, fallback: true, deepseekAvailable: true, config: cfg, now: NOW });
    assert.equal(refuse.kind, "refuse");
    if (refuse.kind === "refuse") {
      assert.equal(refuse.code, "provider_limit");
      assert.match(refuse.message, /isn't in your Fast \$20 plan, which includes DeepSeek V4\.1 Flash Ultra Fast/);
    }
  });
});

describe("Fast plans: routing", () => {
  it("serves a Fast plan's DeepSeek on Fireworks Ultra-fast, both ids (old id back-compat)", async () => {
    const { service, token } = await world({ ...PAID_VARS, FIREWORKS_API_KEY: "fw_test" });
    await subscribe(service, "fast20");
    // ENG-751: the old Standard id keeps routing ultra-fast for a Fast-only account.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    assert.equal(service.calls.fireworks[0]!.body.model, "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast");
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [[ULTRAFAST_MODEL, "fireworks", "ok"]]);
    // The Ultra Fast entry itself does the same.
    assert.equal((await chat(service, token, ULTRAFAST_MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 2);
  });

  it("never sends a standard plan to Fireworks, even with the key and an empty allowlist", async () => {
    const { service, token } = await world({ ...PAID_VARS, FIREWORKS_API_KEY: "fw_test" });
    await subscribe(service, "starter");
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 0);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["luminal"]);
  });

  it("keeps the GitHub-id allowlist pilot working on a standard plan", async () => {
    const { service, token } = await world({ ...PAID_VARS, FIREWORKS_API_KEY: "fw_test", FIREWORKS_ALLOWLIST: "100" });
    await subscribe(service, "starter");
    assert.equal((await chat(service, token, MODEL)).status, 200);
    assert.equal(service.calls.fireworks.length, 1);
    assert.deepEqual(rows(service).map((row) => row.upstream), ["fireworks"]);
  });

  it("ENG-751: the Ultra Fast entry never falls back to the Standard route when Fireworks is paused", async () => {
    const { service, token } = await world({ ...PAID_VARS, FIREWORKS_API_KEY: "fw_test", FIREWORKS_STATUS: "paused" });
    await subscribe(service, "fast20");
    assert.equal((await chat(service, token, MODEL)).status, 503);
    assert.equal(service.calls.fireworks.length, 0);
    assert.equal(service.calls.luminal.length, 0, "never silently served on the Standard route");
  });

  it("ENG-751: the Ultra Fast entry never retries on the Standard route when Fireworks fails", async () => {
    const { service, token } = await world({ ...PAID_VARS, FIREWORKS_API_KEY: "fw_test" });
    await subscribe(service, "fast20");
    service.setFireworks(() => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }));
    assert.equal((await chat(service, token, MODEL)).status, 503);
    assert.equal(service.calls.fireworks.length, 1);
    assert.equal(service.calls.luminal.length, 0);
  });
});

describe("Fast plans: /web/plans", () => {
  it("lists the Fast cards behind the toggle, priced and capped, with fastAvailable", async () => {
    const { service } = await world({ ...PAID_VARS });
    const body = (await (await service.request("GET", "/web/plans", { headers: DL })).json()) as Record<string, any>;
    assert.deepEqual(body.plans.map((plan: any) => plan.id), ["lite", "starter", "plus", "max"]);
    assert.deepEqual(body.fastPlans.map((plan: any) => [plan.id, plan.priceUsd]), [["fast60", 60], ["fast129", 129], ["fast500", 500]]);
    assert.deepEqual(body.fastPlans.map((plan: any) => plan.models[0]!.tokensPerWeek), [120_000_000, 260_000_000, 1_000_000_000]);
    assert.equal(body.available, true);
    assert.equal(body.fastAvailable, true);
  });

  it("keeps standard Checkout available when a Fast price isn't set, and hides Fast", async () => {
    const { service } = await world({ ...PAID_VARS, STRIPE_PRICE_FAST500: "" });
    const body = (await (await service.request("GET", "/web/plans", { headers: DL })).json()) as Record<string, any>;
    assert.equal(body.available, true);
    assert.equal(body.fastAvailable, false);
  });

  it("keeps fast20 out of the public catalogue and lists fast500 at 1B (ENG-346)", async () => {
    const { service } = await world({ ...PAID_VARS });
    const response = await service.request("GET", "/v1/plans");
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, any>;
    assert.deepEqual(body.fastPlans.map((plan: any) => [plan.id, plan.models[0].realTokensPerWeek]), [["fast60", 120_000_000], ["fast129", 260_000_000], ["fast500", 1_000_000_000]]);
  });

  it("refuses a Fast $20 Checkout and sells Fast $500 at its own price", async () => {
    const { service } = await world({ ...PAID_VARS });
    const stripe = new FakeStripe(service);
    const refused = await service.request("POST", "/web/checkout/plan", { body: { plan: "fast20" }, headers: DL });
    assert.equal(refused.status, 400);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "plan_retired");
    assert.match(error.message, /Ultra Fast \$20 is no longer sold/);
    assert.equal(stripe.sessions.size, 0, "no Checkout Session for a retired plan");
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "fast500" }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const form = stripe.sessions.get(((await response.json()) as any).sessionId)!.form;
    assert.equal(form.get("line_items[0][price]"), PRICES.fast500);
    assert.equal(form.get("metadata[plan]"), "fast500");
    assert.equal(form.get("discounts[0][coupon]"), null);
  });

  it("keeps an existing Fast $20 subscriber served and metered at 40M a week", async () => {
    const { service, token } = await world({ ...PAID_VARS, FIREWORKS_API_KEY: "fw_test" });
    await subscribe(service, "fast20");
    assert.equal((await chat(service, token, MODEL)).status, 200);
    const usage = (await (await service.request("GET", "/v1/usage", { token })).json()) as Record<string, any>;
    assert.equal(usage.plan, "fast20");
    assert.deepEqual(usage.models.map((model: any) => [model.model, model.realLimit]), [[ULTRAFAST_MODEL, 40_000_000]]);
  });
});
