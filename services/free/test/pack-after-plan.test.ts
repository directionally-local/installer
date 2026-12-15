import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-651: a top-up pack is prepaid value. A pack bought on a paid plan keeps serving to its own
 * expiry after the subscription's period end (#818 stopped the plan itself there): the account is
 * on the Free plan while it holds one, the Free week serves first and the pack after it, and the
 * pack stops once it expires or is exhausted. An admin grant is allowance, not value paid for, so
 * it stops with the plan.
 */

const DAY = 86_400_000;
const GRANT_ID = "eng651";
const GRANT_ROW = `grant:${GRANT_ID}`;

async function world() {
  const service = await createService({ ...PAID_VARS, FREE_PLAN: "on", FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  // The Free plan's switch is a runtime setting (default off): turn it on, as live has it.
  await setConfig(service, { freePlan: "on" });
  return { service, stripe };
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "plus") {
  const session = await buy(service, stripe, plan, "c@example.com");
  const signed = await emailSignIn(service, "c@example.com", session.id);
  const account = parseAccountId(signed.account.accountId)!;
  const made = await service.request("POST", "/web/api-keys", { token: signed.token, body: {}, headers: DL });
  const key = ((await made.json()) as { key: string }).key;
  const person = (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
  const subscription = stripe.subscriptions.get(session.subscription!)!;
  return { session, signed, account, key, person, subscription };
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

const state = (service: Service, person: any) => person.planState(service.clock.now, [MODEL]);

async function cancelAtPeriodEnd(service: Service, stripe: FakeStripe, subscription: any): Promise<number> {
  service.clock.now += 60_000;
  subscription.cancel_at = subscription.current_period_end;
  await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(subscription));
  return subscription.current_period_end * 1000;
}

/**
 * An admin's token grant as the route stores it (`grant:` + its id): counted tokens, scoped to
 * DeepSeek, spent after the plan's own allowance (grant.ts / AccountObject.grantTopup). Called
 * directly because the admin route takes a GitHub id and these are email sign-up accounts.
 */
async function adminGrant(service: Service, person: any): Promise<void> {
  // A long life: the grant must still be there (and refused) after the plan's period end.
  await person.grantTopup({ id: GRANT_ROW, tokens: 64_100, createdAt: service.clock.now, expiresAt: service.clock.now + 365 * DAY, model: MODEL });
}

/** Spends the tiny Free week in one request. */
const big = () => completion(luminalUsage(2_000, 10));
/** A request the pack carries after the Free week is spent. */
const small = () => completion(luminalUsage(500, 10));

describe("a top-up pack after its plan's period end (ENG-651)", () => {
  it("keeps serving from the pack, on Free, until its own expiry, and never draws the admin grant", async () => {
    const { service, stripe } = await world();
    const { key, person, subscription } = await paidAccount(service, stripe);
    // A pack and an admin grant, both taken while the plan is on.
    await person.buyPack({ sessionId: "cs_eng651", tokens: 100_000, createdAt: service.clock.now, expiresAt: service.clock.now + 90 * DAY });
    await adminGrant(service, person);
    assert.ok((await person.grantTokensLeft(service.clock.now)) > 0, "the grant is room while the plan is on");
    const periodEnd = await cancelAtPeriodEnd(service, stripe, subscription);

    service.clock.now = periodEnd + 60_000;
    const after = await state(service, person);
    assert.equal(after.tier, "none", "the plan itself stopped at the period end (#818)");
    assert.equal(after.freePlan, true, "the pack keeps the account on the Free plan");

    // The Free week serves first: one request spends it.
    service.setLuminal(big);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const freeWeek = (await state(service, person)).counted[MODEL] ?? 0;
    assert.ok(freeWeek > 0, "the Free week served the first request");

    // With the Free week spent, the pack carries the next request.
    service.setLuminal(small);
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await state(service, person)).counted[MODEL] ?? 0, freeWeek, "a request served from the pack does not touch the Free week");
    const packs = await person.packsActive(service.clock.now);
    assert.equal(packs.length, 1);
    assert.ok(packs[0]!.used > 0, "the pack paid for it");

    // The admin grant taken on the plan was neither drawn nor usable.
    const grantRow = (await person.tokenGrants(service.clock.now)).find((row: any) => row.id === GRANT_ROW);
    assert.ok(grantRow, "the grant is still stored");
    assert.equal(grantRow.used, 0, "the grant stopped with the plan, even next to a serving pack");
  });

  it("refuses the pack at its own expiry", async () => {
    const { service, stripe } = await world();
    const { key, person, subscription } = await paidAccount(service, stripe);
    const expiresAt = service.clock.now + 2 * DAY;
    await person.buyPack({ sessionId: "cs_eng651_exp", tokens: 100_000, createdAt: service.clock.now, expiresAt });
    const periodEnd = await cancelAtPeriodEnd(service, stripe, subscription);

    service.clock.now = Math.max(periodEnd, expiresAt) + 60_000;
    assert.equal((await state(service, person)).freePlan, false, "no pack room, so no Free plan");
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_required");
  });

  it("serves no admin grant once the plan has ended", async () => {
    const { service, stripe } = await world();
    const { key, person, subscription } = await paidAccount(service, stripe);
    await adminGrant(service, person);
    const periodEnd = await cancelAtPeriodEnd(service, stripe, subscription);

    service.clock.now = periodEnd + 60_000;
    assert.equal(await person.grantTokensLeft(service.clock.now), 0, "the grant no longer counts as room");
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    assert.equal(((await refused.json()) as any).error.code, "plan_required");
  });
});
