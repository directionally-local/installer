import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, liquidCompletion, luminalUsage, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { checkoutParams, signatureHeader } from "../src/stripe.js";
import { countedFactor, countedLimit } from "../src/plans.js";
import { isTopupPack, packById, packCounted, packEligibility, packPerWeek, TOPUP_PACK_DEFAULTS } from "../src/topup-pack.js";

/**
 * The DeepSeek top-up pack (ENG-366): $20 for 1B real tokens at the 95.5% mix, 90 days from the
 * purchase, for a paying account. Packs stack and can be bought again; each is its own
 * DeepSeek-scoped token top-up, drawn only after the plan's week is spent, oldest expiry first,
 * and only for DeepSeek requests. A Fast plan's request paid from a pack goes over the Standard
 * route. Sizes live in config (TOPUP_PACKS); the default is the $20 ds-1b pack.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const DAY = 86_400_000;
const SECRET = "whsec_test_pack_0123456789";
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: "fw_test" };
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: SECRET };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

const PACK = TOPUP_PACK_DEFAULTS[0]!;
const COUNTED = countedLimit(1_000_000_000, config().cachedTokenWeight);

let ips = 0;
const ip = () => `10.31.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...BILLING, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account `githubId` a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max" | "fast20", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

/** Adds a pack straight to an account, as the webhook's grant does (`sessionId` makes it unique). */
async function buyPack(service: Service, sessionId: string, options: { createdAt?: number; days?: number; githubId?: number } = {}): Promise<void> {
  const createdAt = options.createdAt ?? service.clock.now;
  await service.account(options.githubId ?? 100).buyPack({ sessionId, tokens: COUNTED, createdAt, expiresAt: createdAt + (options.days ?? 90) * DAY });
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

/** A usage object that spends a plan's tiny test meter in one request. */
const big = () => completion(luminalUsage(2000, 10));

const activePacks = (service: Service, now = service.clock.now) => service.account(100).packsActive(now);

async function usageOf(service: Service, token: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/v1/usage", { token, ip: ip() });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

describe("the DeepSeek top-up pack: config and copy", () => {
  it("ships one pack, the $20 ds-1b: 1B real DeepSeek tokens, 90 days", () => {
    assert.deepEqual(TOPUP_PACK_DEFAULTS, [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90, perWeek: 1 }]);
    assert.equal(packPerWeek(TOPUP_PACK_DEFAULTS[0]!), 1);
    assert.equal(config().topupPacks.length, 1);
    assert.equal(packById(config().topupPacks, "ds-1b")?.usd, 20);
  });

  it("reads sizes from TOPUP_PACKS, so a $5 pack is a config change; refuses bad JSON and duplicate ids", () => {
    const packs = config({ TOPUP_PACKS: JSON.stringify([{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90 }, { id: "ds-250m", usd: 5, realDeepseekTokens: 250_000_000, days: 90 }]) }).topupPacks;
    assert.deepEqual(packs.map((pack) => [pack.id, pack.usd]), [["ds-1b", 20], ["ds-250m", 5]]);
    assert.equal(config({ TOPUP_PACKS: "[]" }).topupPacks.length, 0, "an empty list sells none");
    assert.throws(() => config({ TOPUP_PACKS: "{not json" }));
    assert.throws(() => config({ TOPUP_PACKS: JSON.stringify([{ id: "ds-1b", usd: 1.5, realDeepseekTokens: 1, days: 1 }]) }), /whole and positive/);
    assert.throws(() => config({ TOPUP_PACKS: JSON.stringify([TOPUP_PACK_DEFAULTS[0], TOPUP_PACK_DEFAULTS[0]]) }), /duplicate ids/);
    assert.equal(isTopupPack({ id: "Bad Id", usd: 5, realDeepseekTokens: 1, days: 1 }), false);
  });

  it("counts 1B real as 64.1M counted at the plan mix, and only for a paid plan (never a trial)", () => {
    assert.equal(packCounted(PACK, config().cachedTokenWeight), 64_100_000);
    assert.deepEqual(packEligibility({ plan: "starter", trial: false, pack: PACK }), { available: true, pack: PACK });
    assert.deepEqual(packEligibility({ plan: "fast60", trial: false, pack: PACK }), { available: true, pack: PACK });
    assert.deepEqual(packEligibility({ plan: "none", trial: false, pack: PACK }), { available: false, reason: "not_paid" });
    assert.deepEqual(packEligibility({ plan: "plus", trial: true, pack: PACK }), { available: false, reason: "not_paid" });
    assert.deepEqual(packEligibility({ plan: "plus", trial: false, pack: undefined }), { available: false, reason: "unknown_pack" });
  });
});

describe("the DeepSeek top-up pack: Checkout", () => {
  it("is a one-time payment priced inline from config (no Stripe Price), tagged topup_pack with what it sells", () => {
    const params = checkoutParams({ product: "topup_pack", config: config().stripe, githubId: 100, login: "alice", customerId: null, pack: PACK });
    assert.equal(params.mode, "payment");
    const line = (params.line_items as Array<Record<string, any>>)[0]!;
    assert.equal(line.quantity, 1);
    assert.equal(line.price, undefined, "no dashboard Price");
    assert.equal(line.price_data.currency, "usd");
    assert.equal(line.price_data.unit_amount, 2000);
    assert.equal(line.price_data.product_data.name, "DeepSeek top-up: 1B tokens, 90 days");
    assert.deepEqual(params.metadata, { github_id: "100", github_login: "alice", product: "topup_pack", pack: "ds-1b", pack_usd: "20", pack_real_tokens: "1000000000", pack_days: "90" });
    assert.equal(params.success_url, "https://dl.new/billing/success?product=topup_pack");
    assert.equal(params.customer_creation, "always");
    assert.deepEqual(params.payment_intent_data, { metadata: params.metadata });
  });

  it("opens from POST /v1/topup/checkout for a paid plan, and refuses a free plan or an unknown pack", async () => {
    const { service, token } = await world();
    const free = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(free.status, 403);
    const freeError = ((await free.json()) as any).error;
    assert.equal(freeError.code, "pack_not_available");
    assert.equal(freeError.reason, "not_paid");
    await subscribe(service, "plus");
    const made = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(made.status, 200, await made.clone().text());
    assert.match(((await made.json()) as { url: string }).url, /^https:\/\/checkout\.stripe\.com\//);
    const form = service.calls.stripe.at(-1)!.form;
    assert.equal(form.get("mode"), "payment");
    assert.equal(form.get("line_items[0][price_data][unit_amount]"), "2000");
    assert.equal(form.get("metadata[product]"), "topup_pack");
    assert.equal(form.get("metadata[pack]"), "ds-1b");
    const unknown = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "nope" } });
    assert.equal(unknown.status, 403);
    assert.equal(((await unknown.json()) as any).error.reason, "unknown_pack");
  });

  it("refuses a second pack in the same week with 402 topup_limit, and makes no Stripe session", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    await buyPack(service, "cs_this_week", { createdAt: service.clock.now - DAY });
    const before = service.calls.stripe.length;
    const refused = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(refused.status, 402, await refused.clone().text());
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "topup_limit");
    assert.equal(error.reason, "pack_week");
    assert.match(String(error.message), /You've used this week's DeepSeek pack\. The next one opens \d{1,2} [A-Z][a-z]{2} 00:00 UTC\./);
    assert.equal(service.calls.stripe.length, before, "no Checkout Session is made");
  });

  it("does not count a pack bought last week: checkout still opens", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    await buyPack(service, "cs_last_week", { createdAt: service.clock.now - 7 * DAY });
    const made = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(made.status, 200, await made.clone().text());
  });

  it("holds an admin account to the same per-week rule", async () => {
    const { service } = await world();
    const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    await subscribe(service, "plus", ADMIN_ID);
    await buyPack(service, "cs_admin_week", { createdAt: service.clock.now - DAY, githubId: ADMIN_ID });
    const refused = await service.request("POST", "/v1/topup/checkout", { token: admin, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(((await refused.json()) as any).error.code, "topup_limit");
  });

  it("sells a pack to a Fast plan too (it is a paid plan)", async () => {
    const { service, token } = await world();
    await subscribe(service, "fast20");
    const made = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(made.status, 200, await made.clone().text());
  });

  it("never sells the old $1 dollar top-up to a paid account", async () => {
    const { service, token } = await world({ STRIPE_PRICE_TOPUP: "price_topup123" });
    await subscribe(service, "starter");
    const refused = await service.request("POST", "/v1/billing/checkout", { token, ip: ip(), body: { product: "topup" } });
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as any).error.code, "topup_not_for_plans");
  });
});

describe("the DeepSeek top-up pack: the webhook's grant", () => {
  const session = (id: string, githubId = 100) => ({
    id,
    object: "checkout.session",
    mode: "payment",
    client_reference_id: String(githubId),
    customer: `cus_${githubId}`,
    payment_status: "paid",
    amount_subtotal: 2000,
    amount_total: 2000,
    metadata: { github_id: String(githubId), product: "topup_pack", pack: "ds-1b", pack_usd: "20", pack_real_tokens: "1000000000", pack_days: "90" },
  });

  async function signed(svc: Service, type: string, object: Record<string, unknown>, id: string): Promise<Response> {
    const body = JSON.stringify({ id, object: "event", type, created: Math.floor(svc.clock.now / 1000), data: { object } });
    return svc.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(SECRET, Math.floor(svc.clock.now / 1000), body) } });
  }

  it("adds 1B real tokens at the plan mix for 90 days, scoped to DeepSeek, once per session", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    const first = await signed(service, "checkout.session.completed", session("cs_pack_1"), "evt_pack_1");
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    let packs = await activePacks(service);
    assert.deepEqual(packs.map((pack: { id: string; tokens: number; expiresAt: number }) => [pack.id, pack.tokens, pack.expiresAt]), [["pack:cs_pack_1", COUNTED, service.clock.now + 90 * DAY]]);
    // A replay (another event id, the same session) grants nothing more.
    await signed(service, "checkout.session.completed", session("cs_pack_1"), "evt_pack_2");
    packs = await activePacks(service);
    assert.equal(packs.length, 1);
    // Packs stack: a second session is a second grant.
    await signed(service, "checkout.session.completed", session("cs_pack_2"), "evt_pack_3");
    packs = await activePacks(service);
    assert.deepEqual(packs.map((pack: { id: string }) => pack.id), ["pack:cs_pack_1", "pack:cs_pack_2"]);
  });

  it("grants nothing for an unpaid session", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    const unpaid = { ...session("cs_pack_unpaid"), payment_status: "unpaid" };
    const response = await signed(service, "checkout.session.completed", unpaid, "evt_pack_unpaid");
    assert.equal(((await response.json()) as { outcome: string }).outcome, "unpaid");
    assert.equal((await activePacks(service)).length, 0);
  });
});

describe("the DeepSeek top-up pack: drawing", () => {
  it("serves past a spent plan week, oldest expiry first, and shows in /v1/usage", async () => {
    const { service, token } = await world({ PLAN_TOKENS_STARTER_DEEPSEEK: "1000" });
    await subscribe(service, "starter");
    // Two packs: the first expires sooner and is drawn first.
    await buyPack(service, "cs_old", { createdAt: service.clock.now - DAY });
    await buyPack(service, "cs_new", { createdAt: service.clock.now, days: 180 });
    // Spend the plan's week: 2,010 counted against a 64 counted limit.
    service.setLuminal(() => big());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    // The week is spent; the request is carried by the pack, over the plan meter.
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    const packs = await activePacks(service);
    assert.equal(packs[0]!.used, 510, "the older pack paid first");
    assert.equal(packs[1]!.used, 0, "the newer pack is untouched");
    // /v1/usage reports each pack's remaining real tokens and expiry.
    const usage = await usageOf(service, token);
    assert.deepEqual(usage.packs.map((pack: any) => [pack.remainingCountedTokens, pack.expiresAt]), [[COUNTED - 510, new Date(packs[0]!.expiresAt).toISOString()], [COUNTED, new Date(packs[1]!.expiresAt).toISOString()]]);
    assert.equal(usage.packs[0]!.remainingRealTokens, Math.round((COUNTED - 510) / countedFactor(config().cachedTokenWeight)));
  });

  it("stops serving once every pack has expired", async () => {
    const { service, token } = await world({ PLAN_TOKENS_STARTER_DEEPSEEK: "1000" });
    await subscribe(service, "starter");
    await buyPack(service, "cs_expired", { createdAt: service.clock.now - 100 * DAY });
    service.setLuminal(() => big());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal((await activePacks(service)).length, 0);
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_limit");
  });

  it("a Kimi request at its cap never draws from the pack", async () => {
    const { service, token } = await world({ LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on", PLAN_TOKENS_PLUS_KIMI: "1000", PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    // Spend both meters first, then add the pack: Kimi and DeepSeek are both at their cap.
    service.setLiquid(() => liquidCompletion(luminalUsage(2000, 10)));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    await service.settle();
    service.setLuminal(() => big());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    await buyPack(service, "cs_kimi");
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(((await refused.json()) as any).error.code, "plan_limit");
    assert.equal((await activePacks(service))[0]!.used, 0, "the pack is DeepSeek's only");
  });

  it("a Fast plan's pack-paid request goes over the Standard route, never Fireworks", async () => {
    const { service, token } = await world({ PLAN_TOKENS_FAST20_DEEPSEEK: "1000" });
    await subscribe(service, "fast20");
    await buyPack(service, "cs_fast");
    service.setFireworks(() => completion(luminalUsage(2000, 10)));
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    // The plan's own week is served Ultra-fast, on Fireworks.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal(service.calls.fireworks.length, 1);
    // The week spent, the pack carries it over the Standard route.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal(service.calls.fireworks.length, 1, "the pack never uses the Ultra-fast route");
    assert.equal(service.calls.luminal.length, 1, "the pack served over the Standard route");
    assert.equal((await activePacks(service))[0]!.used > 0, true);
  });
});
