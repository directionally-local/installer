import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, emailSignIn, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, PRICES, WEBHOOK_SECRET, webhook, TEST_PKCE_VERIFIER, freshCheckoutIp } from "./paid-fixtures.js";
import { countedLimit } from "../src/plans.js";
import { checkoutParams, signatureHeader } from "../src/stripe.js";
import { LITE_TOPUP_PACK, packMetadata, packSellsTo, TOPUP_PACK_DEFAULTS } from "../src/topup-pack.js";
import { weekStart } from "../src/week.js";

/**
 * ENG-454 slice 2: the Lite top-up. $2 for 50M real DeepSeek tokens, 90 days, any number of
 * times, one click from the cap-hit line. Reuses the pack path (ENG-366/ENG-471): the same
 * `topupPacks` config, the same inline Stripe price, the same DeepSeek-scoped grant. What is new
 * is the plan split — Lite gets `ds-50m` and no weekly ceiling; Starter, Plus and Max keep the
 * $20 `ds-1b` and its one-a-week rule — and that both routes refuse the other plan's pack.
 */

const DAY = 86_400_000;
const SECRET = WEBHOOK_SECRET;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: "fw_test" };
const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: SECRET };
const LITE = LITE_TOPUP_PACK;
const COUNTED = countedLimit(50_000_000, 0.02);

let ips = 0;
const ip = () => `10.44.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  // The live switch for the Lite pack is this config list (POST /admin/config).
  const packs = JSON.stringify([...TOPUP_PACK_DEFAULTS, LITE_TOPUP_PACK]);
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...BILLING, TOPUP_PACKS: packs, ...vars });
  // The account exists before any plan does (as in the pack tests: signIn makes the people row).
  await service.signIn({ id: 100, login: "alice" });
  return service;
}

/** Makes account `githubId` a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "lite" | "starter" | "plus", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** A dl.new web session for `user` (the /web/* routes' caller). */
async function webSession(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function accountView(service: Service, web: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/web/account", { token: web, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

/** A pack Checkout Session as Stripe's webhook delivers it (pack metadata straight from config). */
function session(id: string, pack: { id: string; usd: number; realDeepseekTokens: number; days: number }, githubId = 100): Record<string, unknown> {
  return {
    id,
    object: "checkout.session",
    mode: "payment",
    client_reference_id: String(githubId),
    customer: `cus_${githubId}`,
    payment_status: "paid",
    amount_subtotal: pack.usd * 100,
    amount_total: pack.usd * 100,
    metadata: { github_id: String(githubId), product: "topup_pack", ...packMetadata({ ...pack, unlimited: true }) },
  };
}

async function signed(service: Service, object: Record<string, unknown>, id: string): Promise<Response> {
  const body = JSON.stringify({ id, object: "event", type: "checkout.session.completed", created: Math.floor(service.clock.now / 1000), data: { object } });
  return service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(SECRET, Math.floor(service.clock.now / 1000), body) } });
}

describe("ENG-454 slice 2: the Lite top-up pack", () => {
  it("offers Lite the $2/50M pack and nothing else, and other plans the $20 one", async () => {
    const liteService = await world();
    await subscribe(liteService, "lite");
    const liteWeb = await webSession(liteService, { id: 100, login: "alice", email: "alice@example.com" });
    const lite = await accountView(liteService, liteWeb);
    assert.deepEqual(lite.topupPacks, [{ id: "ds-50m", usd: 2, realTokens: 50_000_000, days: 90, perWeek: 0, usedThisWeek: false, nextAvailableAt: null, message: null }]);

    const plusService = await world();
    await subscribe(plusService, "plus");
    const plusWeb = await webSession(plusService, { id: 100, login: "alice", email: "alice@example.com" });
    const plus = await accountView(plusService, plusWeb);
    assert.deepEqual(plus.topupPacks.map((pack: { id: string }) => pack.id), ["ds-1b"], "the $20 pack stays for Starter and up");

    // No plan (or a trial): no pack is sold, so the list would be empty.
    assert.equal(packSellsTo(TOPUP_PACK_DEFAULTS[0]!, "none"), false);
    assert.equal(packSellsTo(TOPUP_PACK_DEFAULTS[0]!, null), false);
  });

  it("sells the Lite pack any number of times, never hitting the weekly ceiling", async () => {
    const service = await world();
    await subscribe(service, "lite");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const web = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    for (const sessionId of ["cs_lite_1", "cs_lite_2"]) {
      const made = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-50m" } });
      assert.equal(made.status, 200, await made.clone().text());
      const granted = await signed(service, session(sessionId, LITE), `evt_${sessionId}`);
      assert.equal(((await granted.json()) as { outcome: string }).outcome, "topup_pack_granted");
    }
    assert.equal(await service.account(100).packsGrantedSince(weekStart(service.clock.now)), 2, "both counted, both granted");
    // Still on sale: no 402, a third Checkout starts, from the web route this time.
    const third = await service.request("POST", "/web/topup/checkout", { token: web, body: { pack: "ds-50m" }, headers: DL });
    assert.equal(third.status, 200, await third.clone().text());
    // And the account view still says it is on sale.
    const view = await accountView(service, web);
    assert.equal(view.topupPacks[0].usedThisWeek, false);
    assert.equal(view.topupPacks[0].perWeek, 0, "0 is no ceiling");
  });

  it("refuses the other plan's pack on both routes", async () => {
    const liteService = await world();
    await subscribe(liteService, "lite");
    const liteToken = (await liteService.signIn({ id: 100, login: "alice" })).access_token;
    const liteWeb = await webSession(liteService, { id: 100, login: "alice", email: "alice@example.com" });
    for (const [route, token, headers] of [
      ["/v1/topup/checkout", liteToken, {}],
      ["/web/topup/checkout", liteWeb, DL],
    ] as const) {
      const refused = await liteService.request("POST", route, { token, ip: ip(), body: { pack: "ds-1b" }, headers });
      assert.equal(refused.status, 403, await refused.clone().text());
      const error = ((await refused.json()) as { error: Record<string, any> }).error;
      assert.equal(error.code, "pack_not_available");
      assert.equal(error.reason, "not_for_plan");
    }

    const starterService = await world();
    await subscribe(starterService, "starter");
    const starterToken = (await starterService.signIn({ id: 100, login: "alice" })).access_token;
    const refused = await starterService.request("POST", "/v1/topup/checkout", { token: starterToken, ip: ip(), body: { pack: "ds-50m" } });
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.equal(((await refused.json()) as any).error.reason, "not_for_plan");
  });

  it("grants 50M real tokens (3.2M counted) for 90 days, scoped to DeepSeek", async () => {
    const service = await world();
    await subscribe(service, "lite");
    const granted = await signed(service, session("cs_lite_grant", LITE), "evt_lite_grant");
    assert.equal(((await granted.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const packs = await service.account(100).packsActive(service.clock.now);
    assert.deepEqual(packs.map((pack: { id: string; tokens: number; expiresAt: number }) => [pack.id, pack.tokens, pack.expiresAt]), [["pack:cs_lite_grant", COUNTED, service.clock.now + 90 * DAY]]);
    // Scoped to DeepSeek: a pack never pays for Kimi, Hy4 or GLM.
    const grant = (await service.account(100).tokenGrants(service.clock.now)).find((row: { id: string; model: string | null }) => row.id === "pack:cs_lite_grant");
    assert.equal(grant?.model, "deepseek/deepseek-v4.1-flash-1214");
    // A replay grants nothing more.
    await signed(service, session("cs_lite_grant", LITE), "evt_lite_grant_replay");
    assert.equal((await service.account(100).packsActive(service.clock.now)).length, 1);
  });
});

describe("ENG-454 slice 2: the pack on the cap-hit line", () => {
  it("offers the Lite pack, not the $20 one, in a Lite account's 402", async () => {
    // A tiny Lite DeepSeek meter so one request spends the week.
    const service = await world({ PLAN_TOKENS_LITE_DEEPSEEK: "1000" });
    await subscribe(service, "lite");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const first = await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: "deepseek/deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "hello" }] } });
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const refused = await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: "deepseek/deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "hello" }] } });
    const body = (await refused.json()) as Record<string, any>;
    assert.equal(refused.status, 402, JSON.stringify(body));
    // The offer names the Lite pack and its price; the site links straight to it.
    assert.match(body.error.message, /\$2 of DeepSeek, 50M tokens/);
    assert.equal(body.error.topup.pack, "ds-50m");
    assert.equal(body.error.topup.usd, 2);
    assert.equal(body.error.topup.realTokens, 50_000_000);
    // One click on that line: the Checkout, then the grant, then the same request is served
    // from the pack past the plan's meter (the end-to-end the ticket asks for).
    const made = await service.request("POST", "/web/topup/checkout", { token: (await webSession(service, { id: 100, login: "alice", email: "alice@example.com" })), body: { pack: body.error.topup.pack }, headers: DL });
    assert.equal(made.status, 200, await made.clone().text());
    const granted = await signed(service, session("cs_lite_caphit", LITE), "evt_lite_caphit");
    assert.equal(((await granted.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const served = await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: "deepseek/deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "hello" }] } });
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    const drawn = await service.account(100).packsActive(service.clock.now);
    assert.ok(drawn.some((pack: { id: string; used: number }) => pack.id === "pack:cs_lite_caphit" && pack.used > 0), "the request drew from the pack");
  });
});

describe("ENG-454 slice 2: the pack's Stripe line", () => {
  it("is a one-time $2 payment, priced inline from config, tagged with what it sells", () => {
    const params = checkoutParams({
      product: "topup_pack",
      config: { secretKey: "sk", webhookSecret: undefined, priceTopup: undefined, successUrl: "https://dl.new/account", cancelUrl: "https://dl.new/", portalReturnUrl: "https://dl.new/billing" },
      githubId: 100,
      login: "alice",
      customerId: null,
      pack: LITE,
    }) as any;
    assert.equal(params.mode, "payment");
    assert.equal(params.line_items[0].price_data.unit_amount, 200);
    assert.equal(params.line_items[0].price_data.product_data.name, "DeepSeek top-up: 50M tokens, 90 days");
    assert.equal(params.metadata.pack, "ds-50m");
    assert.equal(params.metadata.pack_real_tokens, "50000000");
    assert.equal(params.metadata.pack_days, "90");
  });
});

describe("ENG-454: a Lite card trial holds no GPT-6 launch bonus", () => {
  /** The first real charge after a card trial: the plan starts (trial-web.ts finishCardTrial). */
  async function convert(service: Service, stripe: FakeStripe, sessionId: string, email: string): Promise<number> {
    const session = stripe.startTrial(sessionId, email);
    const claimedSession = await emailSignIn(service, email, sessionId);
    const account = Number(JSON.parse(Buffer.from(claimedSession.token.split(".")[1]!, "base64url").toString()).sub);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false));
    // Day 30: Stripe charges the first month and the subscription goes active.
    service.clock.now += 30 * 86_400_000;
    subscription.status = "active";
    subscription.trial_end = null;
    const amount = subscription.price === PRICES.lite ? 300 : 700;
    await webhook(service, "invoice.paid", {
      id: `in_${session.subscription}_real`,
      customer: subscription.customer,
      billing_reason: "subscription_cycle",
      amount_paid: amount,
      total: amount,
      subscription: subscription.id,
      lines: { data: [{ price: { id: subscription.price }, period: { end: Math.floor(service.clock.now / 1000) + 30 * 86_400 } }] },
    });
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
    await service.settle();
    return account;
  }

  it("grants the bonus on a converted Starter trial and never on a converted Lite one", async () => {
    for (const [plan, granted] of [["lite", false], ["starter", true]] as const) {
      const service = await createService({ ...PAID_VARS, ...KEYS, ...BILLING, PAID_PLANS: "true", GPT6_BONUS: "true", GPT6_PRESEND_GUARD: "enforce" }, { userEmail: true });
      const stripe = new FakeStripe(service);
      const started = await service.request("POST", "/web/checkout/plan", { body: { plan }, headers: DL, ip: freshCheckoutIp() });
      assert.equal(started.status, 200, await started.clone().text());
      const { sessionId, trial } = (await started.json()) as { sessionId: string; trial: boolean };
      assert.equal(trial, true, `${plan} offers the card trial`);
      const account = await convert(service, stripe, sessionId, `trial-${plan}@example.com`);
      const bonus = await service.directory().gpt6BonusStatus(account, { weeklyUsd: 2, runRateUsdPerWeek: 0, remainingCreditUsd: 5000, now: service.clock.now, endsAt: Date.UTC(2027, 0, 31) });
      assert.equal(bonus.granted, granted, plan);
      // The conversion email follows the grant: a Lite trial says nothing about a bonus.
      const text = service.calls.userEmail.map((message) => String(message.text ?? "")).join("\n");
      assert.equal(/launch bonus/i.test(text), granted, `${plan} email`);
    }
  });
});
