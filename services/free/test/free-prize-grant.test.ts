import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adminCookie } from "./admin-web.js";
import { adminSignIn, completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";

/**
 * ENG-546: a 1B campaign grant must be spendable on Free. A token grant raises a Free winner's
 * personal weekly spend cap to freeGrantWeeklyUsdCap (default 20), never lowering one; a paid
 * plan keeps its own cap.
 */
const DAY = 86_400_000;
const KEYS = { LUMINAL_API_KEY: "lum-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
let seq = 0;
const view = async (service: Service, githubId: number) =>
  (await (await service.request("GET", `/admin/people/${githubId}`, { headers: { cookie: await adminCookie(service) } })).json()) as any;

describe("ENG-546: the prize on Free", () => {
  it("raises a Free winner's spend cap to 20, and the grant is spent past the 8-dollar Free cap", async () => {
    const id = 9000 + ++seq;
    const service = await createService({ ...PAID_VARS, ...KEYS }, { email: true });
    await adminSignIn(service.request);
    const token = (await service.signIn({ id, login: "w" + id })).access_token as string;
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { freePlan: "on", freePlanWeeklyRealTokens: 1_000_000 } });
    const capBefore = (await view(service, id)).allowance?.budgets?.deepseek?.usdPerWeek;
    const g = await service.request("POST", `/admin/people/${id}/grant`, { headers: { cookie: await adminCookie(service) }, body: { id: `prize-${id}`, realTokens: 1_000_000_000, days: 90 } });
    assert.equal(g.status, 200, await g.clone().text());
    const grant = ((await g.json()) as any).grant;
    assert.equal(grant.realLeft, 1_000_000_000);
    const capAfter = (await view(service, id)).allowance?.budgets?.deepseek?.usdPerWeek;
    assert.equal(capBefore, 8, "Free's own cap before a prize");
    assert.equal(capAfter, 20, "the prize cap");

    // Big uncached requests: the 1M Free week goes in one, and each after that is paid from the grant.
    service.setLuminal(() => completion(luminalUsage(5_000_000, 10)));
    const chat = () => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
    let status = 0;
    let spentUsd = 0;
    let left = grant.tokens;
    for (let i = 0; i < 120; i++) {
      const r = await chat();
      service.clock.now += 2_100;
      status = r.status;
      await service.settle();
      const now = await view(service, id);
      spentUsd = now.allowance?.budgets?.deepseek?.spentUsd ?? 0;
      left = now.allowance?.topups?.tokensLeft ?? left;
      if (status !== 200) break;
    }
    assert.ok(spentUsd > 8, `spent past Free's $8: ${spentUsd}`);
    assert.ok(left < grant.tokens, "the grant was spent");
  });

  it("never lowers a paid account's own cap", async () => {
    const id = 9100 + ++seq;
    const service = await createService({ ...PAID_VARS, ...KEYS }, { email: true });
    await adminSignIn(service.request);
    await service.account(id).applySubscription({ subscriptionId: `sub_${id}`, state: "active", periodEnd: service.clock.now + 30 * DAY, eventAt: 1 });
    await service.account(id).setPlanTier("starter");
    await service.signIn({ id, login: "p" + id });
    const before = await view(service, id);
    const paidCapBefore = before.allowance?.budgets?.deepseek?.usdPerWeek ?? before.allowance?.personalCap;
    await service.request("POST", `/admin/people/${id}/grant`, { headers: { cookie: await adminCookie(service) }, body: { id: `prize-${id}`, realTokens: 1_000_000_000, days: 90 } });
    const after = await view(service, id);
    const paidCapAfter = after.allowance?.budgets?.deepseek?.usdPerWeek ?? after.allowance?.personalCap;
    console.log("PAID " + JSON.stringify({ paidCapBefore, paidCapAfter, keys: Object.keys(after.allowance ?? {}) }));
    assert.equal(paidCapAfter, paidCapBefore, "a paid plan keeps its own cap");
  });
});
