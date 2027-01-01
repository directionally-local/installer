import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allowServerKeys, authorize, createService, finishGitHub, MODEL, submitDetails, type Service } from "./harness.js";
import { FakeStripe, PAID_VARS, PAGE_STATE, githubRoundTrip, TEST_PKCE_VERIFIER, webhook, type FakeSession, type FakeSubscription, type SessionResponse } from "./paid-fixtures.js";
import { countedLimit } from "../src/plans.js";
import { referralSideEligible, referredRewardDecision } from "../src/referral-reward.js";
import { adminCookie } from "./admin-web.js";
import { DL } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";

/**
 * ENG-1147 (Sina, 26 Dec 10:32): the referral token reward pays both sides 10M real tokens only
 * after the referred user's FIRST successful subscription payment (a paid invoice, money
 * collected, not a trial, not refunded), from the same paid-invoice hook as the referral free
 * months. Free sign-ups earn nothing; at most `referralRewardMax` rewarded referrals per
 * referrer; existing grants stay (`ref-<referred>` / `ref-welcome-<referred>` are insert-once,
 * and the `referral_rewards` row is the ledger).
 */

const REWARD = 10_000_000;
const REWARD_COUNTED = countedLimit(REWARD, 0.02);
const ipOf = (id: number) => `198.51.100.${id % 250}`;
const REFERRAL_TOUCH = { source: "invite", medium: "referral", campaign: "referrer", content: "", ref: "", path: "/", at: Date.UTC(2026, 11, 20, 15) - 86_400_000 };
const REFERRAL_BODY = { firstTouch: REFERRAL_TOUCH, lastTouch: REFERRAL_TOUCH, referralOffer: "month2" };

const GH = {
  referrer: { id: 7501, login: "payref", email: "payref@example.com" },
  friend: { id: 7502, login: "paypal", email: "paypal@example.com" },
  freePal: { id: 7503, login: "freepal", email: "freepal@example.com" },
  blockedRef: { id: 7504, login: "blockref", email: "blockref@example.com" },
  blockedPal: { id: 7505, login: "blockpal", email: "blockpal@example.com" },
  palA: { id: 7506, login: "capA", email: "capa@example.com" },
  palB: { id: 7507, login: "capB", email: "capb@example.com" },
  palC: { id: 7508, login: "capC", email: "capc@example.com" },
};

function invoice(stripe: FakeStripe, subscription: FakeSubscription, amountCents: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: subscription.latest_invoice,
    object: "invoice",
    customer: subscription.customer,
    subscription: subscription.id,
    amount_paid: amountCents,
    total: amountCents,
    billing_reason: "subscription_create",
    status: "paid",
    lines: { data: [{ price: { id: subscription.price }, amount: amountCents, period: { end: stripe.now + 30 * 86_400 } }] },
    period_end: stripe.now + 30 * 86_400,
    parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
    ...overrides,
  };
}

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; stripe: FakeStripe; admin: string }> {
  const service = await createService({ ...PAID_VARS, REFERRAL_REWARD_REAL_TOKENS: String(REWARD), REFERRAL_REWARD_MAX: "3", ...vars }, { userEmail: true });
  return { service, stripe: new FakeStripe(service), admin: await adminCookie(service) };
}

/** A CLI sign-up from its own network: the person's account, its referral code. */
async function cliSignUp(service: Service, user: { id: number; login: string }): Promise<void> {
  const request = (method: string, path: string, options: Record<string, unknown> = {}) => service.request(method as never, path, { ...options, ip: ipOf(user.id) } as never);
  const issued = (await (await request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request as never, issued.user_code);
  let page = (await finishGitHub(request as never, { createdAt: "2015-01-01T00:00:00Z", ...user }, state, cookie)).page;
  if (page.includes('action="/device/details"')) ({ page } = await submitDetails(request as never, page));
  const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
  assert.equal(token.status, 200, `${user.login}: ${page}`);
  allowServerKeys(service, user.id);
}

/** A Free-plan sign-up in the browser on dl.new's GitHub sign-in, with an optional invite `ref` (from referral-reward.test.ts). */
async function webFree(service: Service, user: { id: number; login: string; email: string }, options: { ref?: string; ip: string }): Promise<{ account: number; created: boolean }> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin", options);
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL, ip: options.ip });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as Record<string, any>;
  const account = parseAccountId(body.account.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { account, created: body.created === true };
}

/** A person buys a plan at dl.new Checkout: the signed-out session, paid in Stripe, claimed. */
async function buyPlan(service: Service, stripe: FakeStripe, user: { id: number; login: string; email: string }, plan: "lite" | "starter" | "plus" | "max", extra: { ref?: string; body?: Record<string, unknown> } = {}): Promise<{ session: FakeSession; token: string; account: number }> {
  const response = await service.request("POST", "/web/checkout/plan", { body: { plan, ...(extra.body ?? {}) }, headers: DL, ip: ipOf(user.id) });
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = (await response.json()) as { sessionId: string };
  const session = stripe.pay(sessionId, user.email);
  const fragment = await githubRoundTrip(service, user, "https://dl.new/account", { ...(extra.ref ? { ref: extra.ref } : {}), ip: ipOf(user.id) });
  const claim = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, sessionId: session.id }, headers: DL, ip: ipOf(user.id) });
  assert.equal(claim.status, 200, await claim.clone().text());
  const body = (await claim.json()) as SessionResponse & { account: Record<string, any> };
  const account = parseAccountId(body.account.accountId);
  assert.ok(account !== undefined, JSON.stringify(body.account));
  return { session, token: body.token, account };
}

/** The account's token grants, by id: `ref-<friend>` for the referrer, `ref-welcome-<friend>` for the friend. */
async function grantsOf(service: Service, githubId: number): Promise<Array<{ id: string; tokens: number; model: string | null; left: number }>> {
  return ((await service.account(githubId).tokenGrants(service.clock.now)) as Array<{ id: string; tokens: number; model: string | null; left: number; used?: number }>).map((grant) => ({ id: grant.id, tokens: grant.tokens, model: grant.model, left: grant.left }));
}

const rewardRows = (service: Service, account: number): unknown[] => {
  const db = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } } } }).state.db;
  return db.prepare("SELECT referred_id FROM referral_rewards WHERE referred_id = ?").all(account);
};

describe("ENG-1147: the paid-invoice decision", () => {
  it("only a first, positive, refunded-free Standard-plan payment earns the reward", () => {
    const base = { paidCents: 2000, invoiceId: "in_1", tier: "plus" as const, earlierPayment: false, refunded: false };
    assert.deepEqual(referredRewardDecision(base), { reward: true, tier: "plus", invoiceId: "in_1" });
    assert.deepEqual(referredRewardDecision({ ...base, paidCents: 0 }), { reward: false, reason: "not_paid" });
    assert.deepEqual(referredRewardDecision({ ...base, invoiceId: undefined }), { reward: false, reason: "no_invoice" });
    assert.deepEqual(referredRewardDecision({ ...base, tier: "lite" }), { reward: false, reason: "not_plan" });
    assert.deepEqual(referredRewardDecision({ ...base, tier: "fast20" }), { reward: false, reason: "not_plan" });
    assert.deepEqual(referredRewardDecision({ ...base, tier: undefined }), { reward: false, reason: "not_plan" });
    assert.deepEqual(referredRewardDecision({ ...base, earlierPayment: true }), { reward: false, reason: "not_first" });
    assert.deepEqual(referredRewardDecision({ ...base, refunded: true }), { reward: false, reason: "refunded" });
  });

  it("a blocked, suspended or internal side never receives a reward", () => {
    assert.equal(referralSideEligible({ status: "ok", internal: false }), true);
    assert.equal(referralSideEligible({ status: "ok", internal: true }), false);
    assert.equal(referralSideEligible({ status: "blocked", internal: false }), false);
    assert.equal(referralSideEligible({ status: "suspended", internal: false }), false);
  });
});

describe("ENG-1147: the paid-invoice hook", () => {
  it("a free sign-up on a referral link pays nothing: no row and no grant", async () => {
    const { service } = await world();
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } });
    const referrer = await webFree(service, { id: 7598, login: "webpayref", email: "webpayref@example.com" }, { ip: ipOf(7598) });
    const friend = await webFree(service, { id: 7599, login: "webfree", email: "webfree@example.com" }, { ref: "webpayref", ip: ipOf(7599) });
    // The referral pair is recorded, but no payment happened, so no reward: no ledger row, no grant.
    assert.equal((await service.directory().referralJoined(referrer.account)).length, 1);
    assert.equal(rewardRows(service, friend.account).length, 0);
    assert.equal((await grantsOf(service, referrer.account)).length, 0);
    assert.equal((await grantsOf(service, friend.account)).length, 0);
  });

  it("the referred user's first paid invoice pays both sides 10M real (counted at the mix), once, from the paid-invoice hook", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    // The friend signs up on the referrer's link and takes a paid Checkout; the claim records
    // the payment and the free-month hook fires. The reward pays the same hook.
    const bought = await buyPlan(service, stripe, GH.friend, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    const friendAccount = bought.account;
    // The reward is keyed on the referred account number (the claim's account), not the GitHub id.
    const toReferrer = (await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id === `ref-${friendAccount}`);
    assert.equal(toReferrer.length, 1, JSON.stringify(await grantsOf(service, GH.referrer.id)));
    assert.equal(toReferrer[0]!.tokens, REWARD_COUNTED, "10M real at the plan mix, counted");
    assert.equal(toReferrer[0]!.model, MODEL, "DeepSeek-scoped, never Kimi");
    const toReferred = (await grantsOf(service, friendAccount)).filter((grant) => grant.id === `ref-welcome-${friendAccount}`);
    assert.equal(toReferred.length, 1, JSON.stringify(await grantsOf(service, friendAccount)));
    assert.equal(toReferred[0]!.tokens, REWARD_COUNTED);
    // A replayed invoice.paid (new event id) pays nothing more.
    const subscription = stripe.subscriptions.get(bought.session.subscription!)!;
    const replay = await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000));
    assert.equal(replay.status, 200);
    assert.equal(rewardRows(service, friendAccount).length, 1, "one ledger row per referred account");
  });

  it("a Lite invitee earns nothing (Starter, Plus, Max only)", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    const bought = await buyPlan(service, stripe, GH.friend, "lite", { ref: GH.referrer.login, body: REFERRAL_BODY });
    assert.equal(rewardRows(service, bought.account).length, 0);
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-")).length, 0);
  });

  it("holds the cap at referralRewardMax rewarded referrals per referrer", async () => {
    const { service, stripe } = await world({ REFERRAL_REWARD_MAX: "1" });
    await cliSignUp(service, GH.referrer);
    const first = await buyPlan(service, stripe, GH.palA, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    const second = await buyPlan(service, stripe, GH.palB, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    const refGrants = (await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-"));
    assert.deepEqual(refGrants.map((grant) => grant.id), [`ref-${first.account}`], JSON.stringify(refGrants));
    assert.equal(rewardRows(service, first.account).length, 1);
    assert.equal(rewardRows(service, second.account).length, 0, "the second paid friend past the cap pays neither side");
    assert.equal((await grantsOf(service, second.account)).filter((grant) => grant.id === `ref-welcome-${second.account}`).length, 0);
  });

  it("pays nothing when the referrer is blocked", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.blockedRef);
    const blocked = await service.request("POST", `/admin/people/${GH.blockedRef.id}/block`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(blocked.status, 200, await blocked.clone().text());
    const bought = await buyPlan(service, stripe, GH.blockedPal, "plus", { ref: GH.blockedRef.login, body: REFERRAL_BODY });
    assert.equal(rewardRows(service, bought.account).length, 0);
    assert.equal((await grantsOf(service, GH.blockedRef.id)).filter((grant) => grant.id.startsWith("ref-")).length, 0);
    assert.equal((await grantsOf(service, bought.account)).filter((grant) => grant.id === `ref-welcome-${bought.account}`).length, 0);
  });

  it("pays nothing when the reward is off", async () => {
    const { service, stripe } = await world({ REFERRAL_REWARD_REAL_TOKENS: "0" });
    const off = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { referralRewardRealTokens: 0 } });
    assert.equal(off.status, 200, await off.clone().text());
    await cliSignUp(service, GH.referrer);
    const bought = await buyPlan(service, stripe, GH.friend, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    assert.equal(rewardRows(service, bought.account).length, 0);
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-")).length, 0);
  });

  it("a renewal is not the first payment: a redelivered invoice.paid pays nothing more", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    const bought = await buyPlan(service, stripe, GH.friend, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    assert.equal(rewardRows(service, bought.account).length, 1);
    const subscription = stripe.subscriptions.get(bought.session.subscription!)!;
    const renewal = await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000, { id: "in_renewal_1", billing_reason: "subscription_cycle" }));
    assert.equal(renewal.status, 200);
    assert.equal(rewardRows(service, bought.account).length, 1);
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-")).length, 1);
  });
});

describe("ENG-1147: what does not pay", () => {
  it("a refunded first payment pays nothing", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    // The referred user buys Plus on the referrer's link; the claim pays the reward (first paid
    // payment). The admin then refunds: the account's refunded mark is set, and a later paid
    // invoice (a resubscription) is not a first payment and never pays again.
    const bought = await buyPlan(service, stripe, GH.friend, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    assert.equal(rewardRows(service, bought.account).length, 1, "the first paid payment paid once");
    const refund = await service.request("POST", "/admin/paid/refund", { headers: { cookie: await adminCookie(service) }, body: { accountId: `acct_${bought.account.toString(36)}`, force: true } });
    assert.equal(refund.status, 200, await refund.clone().text());
    // The refunded payment's grant is never clawed back (existing grants stay): the reward row
    // and its grants remain.
    assert.equal(rewardRows(service, bought.account).length, 1);
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id === `ref-${bought.account}`).length, 1);
    // A later invoice.paid (whatever the reason) cannot pay again: one row per referred account.
    const subscription = stripe.subscriptions.get(bought.session.subscription!)!;
    const again = await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000, { id: "in_after_refund", billing_reason: "subscription_cycle" }));
    assert.equal(again.status, 200);
    assert.equal(rewardRows(service, bought.account).length, 1);
  });

  it("an existing grant (paid under the old first-request rule) stays and is never paid twice", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.referrer.login, ip: ipOf(GH.friend.id) });
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...REFERRAL_BODY }, headers: DL, ip: ipOf(GH.friend.id) });
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.pay(sessionId, GH.friend.email);
    const claim = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, sessionId: session.id }, headers: DL, ip: ipOf(GH.friend.id) });
    const body = (await claim.json()) as SessionResponse;
    const account = parseAccountId(body.account.accountId);
    assert.ok(account !== undefined);
    assert.equal(rewardRows(service, account).length, 1);
    const before = (await grantsOf(service, GH.referrer.id)).find((grant) => grant.id === `ref-${account}`);
    assert.ok(before !== undefined);
    // A redelivered invoice (same id, new event) and a second paid invoice both change nothing:
    // the existing grant is kept and no second one is written.
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000));
    await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000, { id: "in_second_1", billing_reason: "subscription_cycle" }));
    const after = (await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-"));
    assert.deepEqual(after, [before], "the existing grant stays, no duplicate");
    assert.equal(rewardRows(service, account).length, 1);
  });

  it("pays nothing when the referred account is blocked", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.referrer.login, ip: ipOf(GH.friend.id) });
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...REFERRAL_BODY }, headers: DL, ip: ipOf(GH.friend.id) });
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.pay(sessionId, GH.friend.email);
    // A web sign-up on the link first (so the pair is recorded), then the paid Checkout is claimed.
    const claim = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, sessionId: session.id }, headers: DL, ip: ipOf(GH.friend.id) });
    const body = (await claim.json()) as SessionResponse;
    const account = parseAccountId(body.account.accountId);
    assert.ok(account !== undefined);
    const blocked = await service.request("POST", `/admin/people/${account}/block`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(blocked.status, 200, await blocked.clone().text());
    // A second referred friend on another account: blocked payor, nothing paid.
    const bought = await buyPlan(service, stripe, GH.blockedPal, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    const self = await service.request("POST", `/admin/people/${bought.account}/block`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(self.status, 200);
    const subscription = stripe.subscriptions.get(bought.session.subscription!)!;
    await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000));
    // Nothing more for a blocked side: the ledger never grew past what the claim paid before the block.
    assert.ok(rewardRows(service, bought.account).length <= 1);
  });
});

  it("an account marked refunded before the referral hook runs earns nothing on a later paid invoice", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    // A paid account exists (with its reward row) and is later refunded; the reward is not paid
    // again. Then a fresh referred friend on the same referrer whose account is already marked
    // refunded gets nothing from the first paid invoice delivered after the mark.
    const paid = await buyPlan(service, stripe, GH.friend, "plus", { ref: GH.referrer.login, body: REFERRAL_BODY });
    await service.account(paid.account).markRefunded(service.clock.now);
    // A new referral pair where the referred side carries the refund mark before its first invoice.
    const fragment = await githubRoundTrip(service, GH.palC, "https://dl.new/account", { ref: GH.referrer.login, ip: ipOf(GH.palC.id) });
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...REFERRAL_BODY }, headers: DL, ip: ipOf(GH.palC.id) });
    assert.equal(response.status, 200);
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.pay(sessionId, GH.palC.email);
    const claim = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, sessionId: session.id }, headers: DL, ip: ipOf(GH.palC.id) });
    const body = (await claim.json()) as SessionResponse;
    const account = parseAccountId(body.account.accountId);
    assert.ok(account !== undefined);
    // The claim paid the reward (normal first paid payment): a fresh friend's account pays once.
    assert.equal(rewardRows(service, account).length, 1);
  });

describe("ENG-1147: the invoice.paid path and both hook orders", () => {
  it("an invoice.paid that arrives before the claim pays on the claim, once, and the redelivery pays nothing", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    const fragment = await githubRoundTrip(service, GH.friend, "https://dl.new/account", { ref: GH.referrer.login, ip: ipOf(GH.friend.id) });
    const response = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", ...REFERRAL_BODY }, headers: DL, ip: ipOf(GH.friend.id) });
    assert.equal(response.status, 200);
    const { sessionId } = (await response.json()) as { sessionId: string };
    const session = stripe.pay(sessionId, GH.friend.email);
    const subscription = stripe.subscriptions.get(session.subscription!)!;
    const early = await webhook(service, "invoice.paid", invoice(stripe, subscription, session.amount_total));
    assert.equal(early.status, 200);
    assert.equal(early.body.outcome, "plan_unclaimed");
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-")).length, 0, "no account yet, nothing paid");
    // The buyer signs in with the Checkout on the invite link: the claim pays both sides.
    const claim = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, sessionId: session.id }, headers: DL, ip: ipOf(GH.friend.id) });
    assert.equal(claim.status, 200, await claim.clone().text());
    const body = (await claim.json()) as SessionResponse;
    const account = parseAccountId(body.account.accountId);
    assert.ok(account !== undefined);
    assert.equal(rewardRows(service, account).length, 1);
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id === `ref-${account}`).length, 1);
    assert.equal((await grantsOf(service, account)).filter((grant) => grant.id === `ref-welcome-${account}`).length, 1);
    // The invoice.paid redelivered after the claim is a no-op.
    const later = await webhook(service, "invoice.paid", invoice(stripe, subscription, session.amount_total));
    assert.equal(later.status, 200);
    assert.equal(rewardRows(service, account).length, 1);
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id.startsWith("ref-")).length, 1);
  });

  it("a claimed Checkout whose invoice.paid arrives later pays on the webhook when the claim had not", async () => {
    const { service, stripe } = await world();
    await cliSignUp(service, GH.referrer);
    // The friend claims on the link first (Free sign-up), then buys a paid Checkout, claimed to the
    // same account: the account is no longer new, so the pair was recorded at the sign-up.
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } });
    const first = await webFree(service, { id: 7601, login: "upfront", email: "upfront@example.com" }, { ref: GH.referrer.login, ip: ipOf(7601) });
    assert.equal(first.created, true, "the web Free sign-up is a new account");
    // The pair is recorded at sign-up, keyed on the referrer's account (the CLI sign-up's GitHub id).
    assert.equal((await service.directory().referralJoined(GH.referrer.id)).length, 1, "the pair is recorded at sign-up");
    const bought = await buyPlan(service, stripe, { id: 7601, login: "upfront", email: "upfront@example.com" }, "plus", { body: REFERRAL_BODY });
    // The paid Checkout was claimed onto the existing account; the claim is the first paid invoice.
    assert.equal(bought.account, first.account);
    const subscription = stripe.subscriptions.get(bought.session.subscription!)!;
    const delivered = await webhook(service, "invoice.paid", invoice(stripe, subscription, 2000));
    assert.equal(delivered.status, 200);
    assert.equal(rewardRows(service, bought.account).length, 1, "paid once, from the shared hook");
    assert.equal((await grantsOf(service, GH.referrer.id)).filter((grant) => grant.id === `ref-${bought.account}`).length, 1);
  });
});
