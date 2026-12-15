import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, completion, usage, MODEL, type Service } from "./harness.js";
import { modelById, type Pool } from "../src/models.js";
import type { Limits } from "../src/account-object.js";

/**
 * ENG-52: a model family's weekly dollar cap of exactly zero turns that family off on the weekly
 * reservation path. Token top-ups and dollar credit must not serve it behind the cap's back. A
 * positive cap that is used up keeps today's behavior: a top-up or credit may still serve.
 */

const SOL = "gpt-6.1-sol";
const PROMPT = 100_000;
const HOUR = 3_600_000;

function limits(weeklyUsd: number | undefined, deepseekWeeklyUsd?: number | null): Limits {
  return { weeklyTokens: 50_000_000, weeklyUsd, ...(deepseekWeeklyUsd === undefined ? {} : { deepseekWeeklyUsd }) };
}

async function person(id = 100): Promise<{ service: Service; account: any }> {
  const service = await createService({ OPEN_ADMISSION: "true" });
  await service.signIn({ id, login: `user${id}` });
  return { service, account: service.account(id) };
}

function reserve(service: Service, account: any, limitsIn: Limits, model = SOL, prompt = PROMPT) {
  const served = modelById(model)!;
  return account.reserve({ pool: served.pool as Pool, promptEstimate: prompt, requestedMaxTokens: undefined, limits: limitsIn, now: service.clock.now, provider: served.provider, model });
}

/** An unscoped token top-up: the old Checkout product and an admin's grant serve any model. */
const topUp = (account: any, service: Service) =>
  account.grantTopup({ id: "eng52-topup", tokens: 5_000_000, createdAt: service.clock.now, expiresAt: service.clock.now + HOUR });

const credit = (account: any, service: Service) =>
  account.grantCredit({ id: "eng52-credit", usd: 5, createdAt: service.clock.now, expiresAt: service.clock.now + HOUR });

/** One settled DeepSeek request, so the week's DeepSeek spend is real. */
async function spendOnDeepSeek(service: Service, id: number) {
  service.setOpenRouter(() => completion(usage(300, 20, 100, 0.002)));
  const token = (await service.signIn({ id, login: `user${id}` })).access_token;
  const response = await service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [] } });
  assert.equal(response.status, 200, await response.clone().text());
  await service.settle();
}

describe("ENG-52: a family cap of exactly zero is off, top-ups and credit included", () => {
  it("refuses GPT-6 with a zero cap even when an unscoped token top-up is left", async () => {
    const { service, account } = await person();
    await topUp(account, service);
    const result = await reserve(service, account, limits(0));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, "quota_exceeded");
    assert.equal(result.family, "gpt6");
  });

  it("refuses GPT-6 with a zero cap even when dollar credit is left", async () => {
    const { service, account } = await person();
    await credit(account, service);
    const result = await reserve(service, account, limits(0));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, "quota_exceeded");
    assert.equal(result.family, "gpt6");
  });

  it("refuses DeepSeek with a zero cap through either legacy balance", async () => {
    const withTopUp = await person(101);
    await topUp(withTopUp.account, withTopUp.service);
    const a = await reserve(withTopUp.service, withTopUp.account, limits(5, 0), MODEL);
    assert.equal(a.ok, false, JSON.stringify(a));
    assert.equal(a.code, "quota_exceeded");
    assert.equal(a.family, "deepseek");

    const withCredit = await person(102);
    await credit(withCredit.account, withCredit.service);
    const b = await reserve(withCredit.service, withCredit.account, limits(5, 0), MODEL);
    assert.equal(b.ok, false, JSON.stringify(b));
    assert.equal(b.code, "quota_exceeded");
    assert.equal(b.family, "deepseek");
  });

  it("still serves a spent positive cap through a top-up", async () => {
    const { service, account } = await person(103);
    await topUp(account, service);
    await spendOnDeepSeek(service, 103);
    // The cap is positive but the week's spend is past it: the family is spent, not off.
    const result = await reserve(service, account, limits(5, 0.001), MODEL);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.source, "topup");
  });

  it("still serves a spent positive cap through credit", async () => {
    const { service, account } = await person(104);
    await credit(account, service);
    await spendOnDeepSeek(service, 104);
    const result = await reserve(service, account, limits(5, 0.001), MODEL);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.source, "credit");
  });

  it("leaves a paid plan's meter reservations alone", async () => {
    const { service, account } = await person(105);
    const meter = { kind: "tokens" as const, model: MODEL, limit: 1_000_000_000, cachedTokenWeight: 0.02 };
    const served = modelById(MODEL)!;
    const result = await account.reserve({ pool: served.pool as Pool, promptEstimate: PROMPT, requestedMaxTokens: undefined, limits: limits(0), now: service.clock.now, provider: served.provider, model: MODEL, meter });
    assert.equal(result.ok, true, JSON.stringify(result));
  });

  it("keeps a zero GPT-6 cap from zeroing DeepSeek, and points the refusal there (ENG-43)", async () => {
    const { service, account } = await person(106);
    await topUp(account, service);
    const result = await reserve(service, account, limits(0));
    assert.equal(result.ok, false);
    assert.equal(result.family, "gpt6");
    assert.equal(result.deepseekLeft, true, "a zero GPT-6 cap must leave DeepSeek's week alone");
    assert.ok(result.allowance.remaining !== 0, "the DeepSeek allowance is untouched by GPT-6's cap");
  });
});
