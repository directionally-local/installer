import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adminCookie } from "./admin-web.js";
import { adminSignIn, completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { PAID_VARS, WEBHOOK_SECRET } from "./paid-fixtures.js";
import { signatureHeader } from "../src/stripe.js";

/**
 * ENG-546: a 1B campaign prize must be spendable on Free. `POST /admin/people/:id/grant
 * {realTokens}` raises a Free winner's personal DeepSeek weekly cap to `freeGrantWeeklyUsdCap`
 * (default 20), never lowering one. A paid plan keeps its own cap. A cancelled plan past its end
 * is Free again, gets the prize cap, and its grant is spendable.
 *
 * Accounts are old free-tier GitHub ids, so they carry a GitHub id (the grant route and Stripe's
 * metadata take one) and no plan. Requests are uncached: 2,000,000 prompt + 10 completion costs
 * ~$0.62 on DeepSeek, about 3% of the $20 prize cap, and counts 2,000,000 x 0.02 = 40,000 against
 * the Free week (10M real = 200,000 counted at the owner's plan mix). The per-person rate limit
 * caps a test at ~55 requests a minute, so a spend() loop steps past its 429s, and a past $8 count
 * is read from `spentUsd`. Stripe's events are signed and delivered to POST /v1/billing/webhook;
 * their owner comes from the Directory's customer map.
 */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 9, 12); // a Monday
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
const PRICE_STARTER = "price_starter_eng546";
/** CACHED_TOKEN_WEIGHT at the owner's plan mix: a $8 DeepSeek week is ~13 requests of ~$0.62. */
const VARS = { ...PAID_VARS, ...KEYS, PAID_PLANS: "true", STRIPE_PRICE_STARTER: PRICE_STARTER, CACHED_TOKEN_WEIGHT: "0.02" };
/** Starter's own DeepSeek week (config.ts starterDeepseekWeeklyUsdCap). */
const STARTER_USD = 32;
/** The prize cap (FREE_GRANT_WEEKLY_USD_CAP's default). */
const PRIZE_USD = 20;
/** About what one request costs, rounded up. */
const REQUEST_USD = 0.63;

const BIG = () => completion(luminalUsage(2_000_000, 10));

const view = async (service: Service, githubId: number) =>
  (await (await service.request("GET", `/admin/people/${githubId}`, { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
const allowance = async (service: Service, githubId: number): Promise<Record<string, any>> => (await view(service, githubId)).allowance;
const cap = async (service: Service, githubId: number): Promise<number | null> => (await allowance(service, githubId))?.budgets?.deepseek?.usdPerWeek ?? null;

const enableFree = async (service: Service) => {
  assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
};

const grant = async (service: Service, githubId: number) => {
  const response = await service.request("POST", `/admin/people/${githubId}/grant`, { headers: { cookie: await adminCookie(service) }, body: { id: `prize-${githubId}`, realTokens: 1_000_000_000, days: 90 } });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as any).grant as { created: boolean; tokens: number };
};

/** Delivers a signed Stripe event; the owner is read from the customer map (Directory.mapCustomer). */
const webhook = async (service: Service, type: string, object: Record<string, unknown>, id: string) => {
  const created = Math.floor(service.clock.now / 1000);
  const body = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { outcome?: string }).outcome;
};

/** The subscription object the plan webhooks read (paid-web.ts isPlanEvent, stripe.ts periodEnd, planOfPrice). */
const subscription = (githubId: number, status: string, periodEndMs: number, cancelAtPeriodEnd: boolean) => ({
  id: `sub_${githubId}`,
  object: "subscription",
  customer: `cus_${githubId}`,
  status,
  current_period_end: Math.floor(periodEndMs / 1000),
  cancel_at_period_end: cancelAtPeriodEnd,
  metadata: { github_id: String(githubId), product: "plan" },
  items: { data: [{ price: { id: PRICE_STARTER } }] },
});

interface Session {
  access_token: string;
  refresh_token: string;
}

type Step = { n: number; status: number; spentUsd: number; topupLeft: number; code?: string };

/** One chat request on a refreshed session (an access token can read as expired after a jump), then 10 s on. */
async function chat(service: Service, githubId: number, session: Session): Promise<Step & { session: Session }> {
  const refreshed = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: session.refresh_token } });
  if (refreshed.status === 200) session = (await refreshed.json()) as Session;
  const result = await service.request("POST", "/v1/chat/completions", { token: session.access_token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
  const body = (await result.clone().json()) as any;
  const a = await allowance(service, githubId);
  service.clock.now += 10_000;
  await service.settle();
  return { n: 0, status: result.status, spentUsd: a.budgets.deepseek.spentUsd, topupLeft: a.topups.tokensLeft, ...(result.status === 200 ? {} : { code: body?.error?.code }), session };
}

/** Requests one at a time until one is refused by something other than the per-person rate (a 429 is stepped past), or `limit`. */
async function spend(service: Service, githubId: number, session: Session, limit: number): Promise<{ steps: Step[]; session: Session }> {
  const steps: Step[] = [];
  for (let i = 0; i < limit; i++) {
    const step = await chat(service, githubId, session);
    session = step.session;
    if (step.status === 429) {
      service.clock.now += 51_000;
      continue;
    }
    const { session: _s, ...rest } = step;
    steps.push({ ...rest, n: steps.length + 1 });
    if (step.status !== 200) break;
  }
  return { steps, session };
}

describe("ENG-546: a Free winner's cap rises to the prize cap", () => {
  it("a token grant takes a Free account's DeepSeek cap from 8 to 20", async () => {
    const id = 9701;
    const service = await createService(VARS, { email: true });
    service.clock.now = NOW;
    await adminSignIn(service.request);
    await enableFree(service);
    await service.signIn({ id, login: `free${id}` });

    assert.equal(await cap(service, id), 8, "Free's own cap before a prize");
    assert.equal((await grant(service, id)).created, true);
    assert.equal(await cap(service, id), PRIZE_USD, "the prize cap");
  });

  it("and requests are served past the $8 a free tier's DeepSeek week alone allows", async () => {
    const id = 9702;
    // No Free-plan week (the levels' Free tokens at 0): the old free tier's own $8 DeepSeek week,
    // which on its own holds the week's requests near $8.
    const service = await createService({ ...VARS, FREE_PLAN_WEEKLY_REAL_TOKENS: "10000000" }, { email: true });
    service.clock.now = NOW;
    service.setLuminal(BIG);
    await adminSignIn(service.request);
    const session: Session = await service.signIn({ id, login: `free${id}` });

    assert.equal(await cap(service, id), 8, "a $8 week before a prize");
    const unprized = await spend(service, id, session, 60);
    const spentBefore = unprized.steps.filter((step) => step.status === 200).at(-1)!.spentUsd;
    assert.ok(spentBefore < 8 + REQUEST_USD, `near its $8: ${spentBefore}`);

    await grant(service, id);
    assert.equal(await cap(service, id), PRIZE_USD, "the prize cap");
    const prized = await spend(service, id, unprized.session, 60);
    const served = prized.steps.filter((step) => step.status === 200);
    console.log(JSON.stringify({ case: "free", unprized: { requests: unprized.steps.length, spent: spentBefore }, prized: { requests: prized.steps.length, served: served.length, spent: served.at(-1)?.spentUsd, cap: await cap(service, id) } }));
    assert.ok(served.length > 0, JSON.stringify(prized.steps));
    assert.ok(served.at(-1)!.spentUsd > 8, `served past $8: ${served.at(-1)!.spentUsd}`);
    assert.ok(served.at(-1)!.spentUsd <= PRIZE_USD + REQUEST_USD, `held by the $20 prize cap: ${served.at(-1)!.spentUsd}`);
  });
});

describe("ENG-546: a paid plan keeps its own cap", () => {
  it("an active Starter's DeepSeek cap is the same before and after a token grant", async () => {
    const id = 9711;
    const service = await createService(VARS, { email: true });
    service.clock.now = NOW;
    await adminSignIn(service.request);
    await service.signIn({ id, login: `paid${id}` });
    await service.account(id).applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd: service.clock.now + 30 * DAY, eventAt: 1 });
    assert.equal(await service.account(id).setPlanTier("starter"), true);
    assert.equal((await service.account(id).planState(service.clock.now, [])).tier, "starter", "paying");

    const before = await cap(service, id);
    assert.equal(before, STARTER_USD, "Starter's own DeepSeek week");
    assert.equal((await grant(service, id)).created, true, "the grant is made");
    assert.equal(await cap(service, id), before, "a paid plan keeps its own cap");
  });
});

describe("ENG-546: a cancelled plan past its end is Free again, and its prize serves", () => {
  it("a Starter that cancels at its period end gets the prize cap of 20, not Starter's 32 and not Free's 8, and a request is served past the plan's own week", async () => {
    const id = 9721;
    const service = await createService(VARS, { email: true });
    service.clock.now = NOW;
    service.setLuminal(BIG);
    await adminSignIn(service.request);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on" } })).status, 200);
    await service.signIn({ id, login: "cancelled" });
    // A Free account that paid: its Free week is kept for after the plan ends.
    assert.equal(await service.account(id).startFreePlan(service.clock.now), true);
    // Stripe's owner for the plan webhooks (the Directory's customer map); the Starter price and the
    // plan product make the events the plan's (paid-web.ts isPlanEvent), not dl Pro's.
    await service.env.DIRECTORY.getByName("directory").mapCustomer(`cus_${id}`, id);
    const session: Session = await service.signIn({ id, login: "cancelled" });
    const periodEnd = NOW + 30 * DAY;
    await service.account(id).applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd, eventAt: 1 });
    await service.account(id).setTier("starter", service.clock.now);
    const paying = (await service.request("GET", `/admin/people/${id}`, { headers: { cookie: await adminCookie(service) } })).json() as Promise<any>;
    assert.equal((await paying).allowance.budgets.deepseek.usdPerWeek, STARTER_USD, "paying: Starter's own cap");

    const billingRow = await (service.env.ACCOUNT.getByName("gh:9721") as any).ctx.storage.sql.exec("SELECT pro_state, period_end, tier FROM billing").toArray();
    // The plan cancels at its end, and the prize is granted once it is Free again.
    // Stripe: cancel at the period end (updated), the period ends, the subscription is deleted.
    const sub = (status: string, cancelAtPeriodEnd: boolean) => ({ id: `sub_${id}`, object: "subscription", customer: `cus_${id}`, status, current_period_end: Math.floor(periodEnd / 1000), cancel_at_period_end: cancelAtPeriodEnd, metadata: { github_id: String(id), product: "plan" }, items: { data: [{ price: { id: PRICE_STARTER } }] } });
    const deliver = async (type: string, object: Record<string, unknown>, eventId: string) => {
      const created = Math.floor(service.clock.now / 1000);
      const body = JSON.stringify({ id: eventId, object: "event", type, created, data: { object } });
      const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as { outcome?: string }).outcome;
    };
    const cancelling = await deliver("customer.subscription.updated", sub("active", true), `evt_upd_${id}`);
    assert.ok(cancelling === "plan_active" || cancelling === "stale", `an active plan, cancelling at its end: ${cancelling}`);
    service.clock.now = periodEnd + 4 * DAY; // past the period end and the 3-day grace
    assert.equal(await deliver("customer.subscription.deleted", sub("canceled", true), `evt_del_${id}`), "plan_canceled");
    assert.equal(await service.account(id).plan(service.clock.now), "free", "not paying any more (past the grace)");

    service.clock.now = periodEnd + 5 * DAY;
    // The prize, granted once the plan has ended (the Free account it fell back to gets the prize cap).
    const grantResponse = await service.request("POST", `/admin/people/${id}/grant`, { headers: { cookie: await adminCookie(service) }, body: { id: "prize-9721", realTokens: 1_000_000_000, days: 90 } });
    assert.equal(grantResponse.status, 200, await grantResponse.clone().text());
    const prize = ((await grantResponse.json()) as any).grant as { tokens: number };

    // Free again, under the prize cap: a resumed request costs a little of the week, then the next
    // one is paid from the grant (the Free week's own room is small at this request size).
    const plan = await spend(service, id, session, 80);
    const planEnd = plan.steps.at(-1)!;

    // Free again: the prize cap, not Starter's 32 and not Free's 8.
    const after = (await (await service.request("GET", `/admin/people/${id}`, { headers: { cookie: await adminCookie(service) } })).json()) as any;
    console.log(JSON.stringify({ case: "cancelled", planEnd: { code: planEnd.code, spentUsd: planEnd.spentUsd, topupLeft: planEnd.topupLeft }, after: { cap: after.allowance?.budgets?.deepseek?.usdPerWeek, tier: (await service.account(id).planState(service.clock.now, [])).tier }, grantTokens: prize.tokens }));
    assert.equal(after.allowance.budgets.deepseek.usdPerWeek, PRIZE_USD, "the cancelled account's cap is the prize cap");

    // The winner signs in again (their old session lapsed with the plan): the same grant serves
    // past Free's own week, under the prize cap.
    const fresh = await service.signIn({ id, login: "cancelled" });
    let sessionAfter = { access_token: fresh.access_token, refresh_token: fresh.refresh_token };
    let served: Step | undefined;
    for (let i = 0; i < 30; i++) {
      const step = await chat(service, id, sessionAfter);
      sessionAfter = step.session;
      if (step.status === 200) { served = step; if (step.topupLeft < prize.tokens) break; }
      else if (step.code !== "invalid_token") break;
    }
    assert.ok(served && served.topupLeft < prize.tokens, `the grant served past Free's own week: ${JSON.stringify(served)}`);
  });
});
