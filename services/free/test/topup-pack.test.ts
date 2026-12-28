import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, type Service, openRelayCompletion, openRelayUsage } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { checkoutParams, signatureHeader } from "../src/stripe.js";
import { countedFactor, countedLimit } from "../src/plans.js";
import { isTopupPack, LITE_TOPUP_PACK, packById, packCounted, packEligibility, packWeekLimitMessage, packWeekOpensAt, packsPerWeek, TOPUP_PACK_DEFAULTS } from "../src/topup-pack.js";
import { weekStart } from "../src/week.js";

/**
 * The DeepSeek top-up pack (ENG-366): $20 for 1B real tokens at the 95.5% mix, 90 days from the
 * purchase, for a paying account. Each is its own DeepSeek-scoped token top-up, drawn only after
 * the plan's week is spent, oldest expiry first, and only for DeepSeek requests. A Fast plan's
 * request paid from a pack goes over the Standard route. Sizes live in config (TOPUP_PACKS); the
 * default is the $20 ds-1b pack. ENG-471: one pack a week (Monday 00:00 UTC, `perWeek` in config).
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

async function world(vars: Record<string, string> = {}, options: { email?: boolean } = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...BILLING, ...vars }, options);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account `githubId` a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "lite" | "starter" | "plus" | "max" | "fast20", githubId = 100): Promise<void> {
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

/** The decoded body of an alert email captured by the fake ALERT_EMAIL binding. */
function emailBody(raw: string): string {
  const match = /Content-Transfer-Encoding: base64\r?\n\r?\n([\s\S]*)$/.exec(raw);
  return match ? Buffer.from(match[1]!.replace(/\s+/g, ""), "base64").toString("utf8") : raw;
}

/** The next Monday 00:00 UTC after `now`, as the refusal's nextAvailableAt writes it. */
const nextMonday = (now: number) => new Date(packWeekOpensAt(now)).toISOString();

/** Moves the clock to the Monday 00:00 UTC after `now`, plus `after` ms: a new week. */
function nextWeek(service: Service, after = 0): void {
  service.clock.now = packWeekOpensAt(service.clock.now) + after;
}

/** The 402 a second pack in the same week gets: topup_limit / pack_week, with when the next opens. */
function assertPackWeekRefusal(body: Record<string, any>, now: number): void {
  assert.equal(body.error.code, "topup_limit");
  assert.equal(body.error.message, packWeekLimitMessage(now));
  assert.equal(body.error.reason, "pack_week");
  assert.equal(body.error.nextAvailableAt, nextMonday(now));
  assert.equal(body.error.pack, "ds-1b");
}

/** A dl.new web session for `user` (the /web/topup/checkout route's caller). */
async function webSession(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function usageOf(service: Service, token: string): Promise<Record<string, any>> {
  const response = await service.request("GET", "/v1/usage", { token, ip: ip() });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, any>;
}

describe("the DeepSeek top-up pack: config and copy", () => {
  it("ships the $20 ds-1b pack; the Lite pack is a config switch (ENG-454 slice 2)", () => {
    assert.deepEqual(TOPUP_PACK_DEFAULTS, [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90, plans: ["starter", "plus", "max", "fast20", "fast60", "fast129", "fast500"] }]);
    assert.equal(config().topupPacks.length, 1);
    assert.equal(packById(config().topupPacks, "ds-1b")?.usd, 20);
    assert.equal(packById(config().topupPacks, "ds-50m"), undefined, "not live until the owner adds it");
    assert.deepEqual(LITE_TOPUP_PACK, { id: "ds-50m", usd: 2, realDeepseekTokens: 50_000_000, days: 90, plans: ["lite"], unlimited: true });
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

  it("takes an optional perWeek (a positive whole), and one pack a week when it is unset", () => {
    assert.equal(packsPerWeek(PACK), 1, "unset: one a week");
    assert.equal(packsPerWeek({ ...PACK, perWeek: 2 }), 2);
    assert.equal(isTopupPack({ ...PACK, perWeek: 2 }), true);
    assert.equal(isTopupPack({ ...PACK, perWeek: undefined }), true);
    for (const perWeek of [0, -1, 1.5, "2", null]) assert.equal(isTopupPack({ ...PACK, perWeek }), false, String(perWeek));
    const packs = config({ TOPUP_PACKS: JSON.stringify([{ ...PACK, perWeek: 2 }]) }).topupPacks;
    assert.equal(packsPerWeek(packs[0]!), 2);
    assert.throws(() => config({ TOPUP_PACKS: JSON.stringify([{ ...PACK, perWeek: 0 }]) }), /perWeek/);
  });

  it("opens the next pack at the next Monday 00:00 UTC, and says so", () => {
    // NOW is a Wednesday: the week opened Monday 2 Nov, the next opens Monday 9 Nov.
    const now = Date.parse("2026-11-04T12:00:00.000Z");
    assert.equal(packWeekOpensAt(now), Date.parse("2026-11-09T00:00:00.000Z"));
    assert.equal(packWeekOpensAt(Date.parse("2026-11-09T00:00:00.000Z")), Date.parse("2026-11-16T00:00:00.000Z"), "a Monday opens the next");
    assert.equal(packWeekLimitMessage(now), "You've used this week's pack. Your next pack opens Mon 9 Nov 00:00 UTC.");
    assert.equal(packWeekLimitMessage(Date.parse("2026-12-31T23:59:59.000Z")), "You've used this week's pack. Your next pack opens Mon 4 Jan 00:00 UTC.");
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
    // USD is what dl.new/pricing quotes: Adaptive Pricing must not switch to the visitor's currency.
    assert.deepEqual(params.adaptive_pricing, { enabled: false });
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

  it("refuses a second pack in the same week (402 topup_limit / pack_week) without making a Stripe session", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    const first = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(first.status, 200, await first.clone().text());
    const sessions = service.calls.stripe.length;
    await buyPack(service, "cs_week_1");
    const refused = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(refused.status, 402, await refused.clone().text());
    assertPackWeekRefusal((await refused.json()) as Record<string, any>, service.clock.now);
    assert.equal(service.calls.stripe.length, sessions, "no Stripe session for a refused pack");
  });

  it("allows the first pack of a new week (the clock moved past Monday 00:00 UTC)", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    await buyPack(service, "cs_week_1");
    const sameWeek = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(sameWeek.status, 402);
    nextWeek(service);
    // The access token lasts an hour: a new week needs a new sign-in.
    const fresh = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const sessions = service.calls.stripe.length;
    const made = await service.request("POST", "/v1/topup/checkout", { token: fresh, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(made.status, 200, await made.clone().text());
    assert.match(((await made.json()) as { url: string }).url, /^https:\/\/checkout\.stripe\.com\//);
    assert.equal(service.calls.stripe.length, sessions + 1, "the new week's pack makes its session");
  });

  it("refuses an admin and a complimentary-plan account the same way", async () => {
    // An admin (ADMIN_GITHUB_IDS) on a paid plan: the week's ceiling still applies.
    const admin = await world({ ADMIN_GITHUB_IDS: String(ADMIN_ID) });
    await subscribe(admin.service, "plus", ADMIN_ID);
    await buyPack(admin.service, "cs_admin_1", { githubId: ADMIN_ID });
    const adminToken = (await admin.service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const adminRefused = await admin.service.request("POST", "/v1/topup/checkout", { token: adminToken, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(adminRefused.status, 402, await adminRefused.clone().text());
    assertPackWeekRefusal((await adminRefused.json()) as Record<string, any>, admin.service.clock.now);
    // A complimentary plan (POST /admin/people/:id/plan's subscriptionId) is a paid plan too.
    const { service, token } = await world();
    await service.account(100).applySubscription({ subscriptionId: "complimentary_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier: "plus", trial: { trialing: false, trialEnd: null } });
    await buyPack(service, "cs_comp_1");
    const compRefused = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(compRefused.status, 402, await compRefused.clone().text());
    assertPackWeekRefusal((await compRefused.json()) as Record<string, any>, service.clock.now);
  });

  it("refuses a second pack from the web checkout too, and the /usage account view says when the next opens", async () => {
    const { service } = await world();
    await subscribe(service, "plus");
    const web = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    const first = await service.request("POST", "/web/topup/checkout", { token: web, body: { pack: "ds-1b" }, headers: DL });
    assert.equal(first.status, 200, await first.clone().text());
    await buyPack(service, "cs_web_1");
    const sessions = service.calls.stripe.length;
    const refused = await service.request("POST", "/web/topup/checkout", { token: web, body: { pack: "ds-1b" }, headers: DL });
    assert.equal(refused.status, 402, await refused.clone().text());
    assertPackWeekRefusal((await refused.json()) as Record<string, any>, service.clock.now);
    assert.equal(service.calls.stripe.length, sessions, "no Stripe session for a refused pack");
    // The /usage card's data (the markup lives in another repo): used this week, with the line.
    const account = await service.request("GET", "/web/account", { token: web, headers: DL });
    assert.equal(account.status, 200, await account.clone().text());
    const view = (await account.json()) as Record<string, any>;
    assert.deepEqual(view.topupPacks, [
      {
        id: "ds-1b",
        usd: 20,
        realTokens: 1_000_000_000,
        days: 90,
        perWeek: 1,
        usedThisWeek: true,
        nextAvailableAt: nextMonday(service.clock.now),
        message: packWeekLimitMessage(service.clock.now),
      },
    ]);
    // A new week: the card offers the pack again.
    nextWeek(service);
    const fresh = (await (await service.request("GET", "/web/account", { token: web, headers: DL })).json()) as Record<string, any>;
    assert.equal(fresh.topupPacks[0].usedThisWeek, false);
    assert.equal(fresh.topupPacks[0].nextAvailableAt, null);
    assert.equal(fresh.topupPacks[0].message, null);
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
    payment_intent: `pi_${id}`,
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
    // ENG-471: a second pack in the same week is refused at checkout, before any Stripe session.
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const sessions = service.calls.stripe.length;
    const refused = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(refused.status, 402, await refused.clone().text());
    assertPackWeekRefusal((await refused.json()) as Record<string, any>, service.clock.now);
    assert.equal(service.calls.stripe.length, sessions, "no Stripe session for a refused pack");
    assert.equal((await activePacks(service)).length, 1);
  });

  it("grants two packs in different weeks", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    const first = await signed(service, "checkout.session.completed", session("cs_week_a"), "evt_week_a");
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    // The next week: the checkout sells the second pack, and its session grants it.
    nextWeek(service);
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const made = await service.request("POST", "/v1/topup/checkout", { token, ip: ip(), body: { pack: "ds-1b" } });
    assert.equal(made.status, 200, await made.clone().text());
    const second = await signed(service, "checkout.session.completed", session("cs_week_b"), "evt_week_b");
    assert.equal(((await second.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const packs = await activePacks(service);
    assert.deepEqual(packs.map((pack: { id: string }) => pack.id), ["pack:cs_week_a", "pack:cs_week_b"]);
    assert.equal(await service.account(100).packsGrantedSince(weekStart(service.clock.now)), 1, "this week's count is the new pack");
  });

  it("refuses and refunds a second paid session in the same week (ENG-874)", async () => {
    const { service } = await world({ ALERT_EMAIL_TO: "owner@example.com" }, { email: true });
    await subscribe(service, "starter");
    const first = await signed(service, "checkout.session.completed", session("cs_pack_first"), "evt_pack_first");
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const second = await signed(service, "checkout.session.completed", session("cs_pack_second"), "evt_pack_second");
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as { outcome: string }).outcome, "topup_pack_week_limit");
    const packs = await activePacks(service);
    assert.deepEqual(packs.map((pack: { id: string }) => pack.id), ["pack:cs_pack_first"]);
    const refunds = service.calls.stripe.filter((call) => call.path === "/v1/refunds");
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0]!.form.get("payment_intent"), "pi_cs_pack_second");
    assert.equal(refunds[0]!.form.get("metadata[dl_reason]"), "pack_week_limit");
    assert.equal(refunds[0]!.form.get("metadata[checkout]"), "cs_pack_second");
    const alerts = service.calls.emails.filter((message) => message.raw.includes("Subject: dl.new: second top-up pack in one week not granted"));
    assert.equal(alerts.length, 1);
    const body = emailBody(alerts[0]!.raw);
    assert.match(body, /pack:cs_pack_first/);
    assert.match(body, /cs_pack_second/);
  });

  it("keeps a replayed paid session granted and never refunds it (ENG-874)", async () => {
    const { service } = await world({}, { email: true });
    await subscribe(service, "starter");
    const first = await signed(service, "checkout.session.completed", session("cs_pack_replay"), "evt_pack_replay_1");
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const replay = await signed(service, "checkout.session.completed", session("cs_pack_replay"), "evt_pack_replay_2");
    assert.equal(replay.status, 200);
    assert.equal(((await replay.json()) as { outcome: string }).outcome, "topup_pack_granted");
    assert.equal(service.calls.stripe.filter((call) => call.path === "/v1/refunds").length, 0);
    assert.equal((await activePacks(service)).length, 1);
  });

  it("still answers 200 and alerts the owner when Stripe refuses the refund (ENG-874)", async () => {
    const { service } = await world({ ALERT_EMAIL_TO: "owner@example.com" }, { email: true });
    await subscribe(service, "starter");
    const first = await signed(service, "checkout.session.completed", session("cs_pack_ok"), "evt_pack_ok");
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    service.setStripe((path) => {
      if (path === "/v1/refunds") return Response.json({ error: { code: "charge_already_refunded", message: "Charge has already been refunded." } }, { status: 400 });
      return Response.json({ id: "cs_test", url: "https://checkout.stripe.com/c/pay/cs_test" });
    });
    const second = await signed(service, "checkout.session.completed", session("cs_pack_fail"), "evt_pack_fail");
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as { outcome: string }).outcome, "topup_pack_week_limit");
    assert.equal((await activePacks(service)).length, 1);
    const alerts = service.calls.emails.filter((message) => message.raw.includes("Subject: dl.new: second top-up pack in one week not granted"));
    assert.equal(alerts.length, 1);
    const body = emailBody(alerts[0]!.raw);
    assert.match(body, /Not refunded: Charge has already been refunded\./);
    assert.match(body, /Refund it in the Stripe Dashboard\./);
  });

  it("never limits the Lite unlimited pack: two sessions in one week both grant (ENG-874)", async () => {
    const packs = JSON.stringify([...TOPUP_PACK_DEFAULTS, LITE_TOPUP_PACK]);
    const { service } = await world({ TOPUP_PACKS: packs }, { email: true });
    await subscribe(service, "lite");
    const lite = (id: string) => ({
      ...session(id),
      amount_subtotal: 200,
      amount_total: 200,
      metadata: { github_id: "100", product: "topup_pack", pack: "ds-50m", pack_usd: "2", pack_real_tokens: "50000000", pack_days: "90" },
    });
    const first = await signed(service, "checkout.session.completed", lite("cs_lite_week_1"), "evt_lite_week_1");
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const second = await signed(service, "checkout.session.completed", lite("cs_lite_week_2"), "evt_lite_week_2");
    assert.equal(((await second.json()) as { outcome: string }).outcome, "topup_pack_granted");
    const active = await activePacks(service);
    assert.deepEqual(active.map((pack: { id: string }) => pack.id), ["pack:cs_lite_week_1", "pack:cs_lite_week_2"]);
    assert.equal(service.calls.stripe.filter((call) => call.path === "/v1/refunds").length, 0);
  });

  it("grants a pack that pays asynchronously, once per event id (ENG-633)", async () => {
    const { service } = await world();
    await subscribe(service, "starter");
    const first = await signed(service, "checkout.session.async_payment_succeeded", session("cs_pack_async"), "evt_pack_async");
    assert.equal(((await first.json()) as { outcome: string }).outcome, "topup_pack_granted");
    assert.equal((await activePacks(service)).length, 1);
    // A retried delivery under the same event id grants nothing more.
    const retry = await signed(service, "checkout.session.async_payment_succeeded", session("cs_pack_async"), "evt_pack_async");
    assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as { duplicate?: boolean }).duplicate, true);
    assert.equal((await activePacks(service)).length, 1);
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
    const { service, token } = await world({ OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", PLAN_TOKENS_PLUS_KIMI: "1000", PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    // Spend both meters first, then add the pack: Kimi and DeepSeek are both at their cap.
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(2000, 10)));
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
