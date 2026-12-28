import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, completion, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, PAID_VARS, githubRoundTrip, PAGE_STATE, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";

/**
 * ENG-993: `GET /v1/usage` (the payload `dl usage` renders) carries the weekly real-token guard
 * (ENG-317): the cap, this week's real tokens and cache share, the mode and whether the week has
 * reached the cap. The same object as `/web/account` `limits[].costGuard` plus `cacheShare`;
 * absent where no guard applies (Free, the Fast line, the uncapped test).
 */

const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test" };

let ips = 0;
const ip = () => `10.47.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...vars });
  await service.signIn({ id: 100, login: "alice" });
  return service;
}

async function subscribe(service: Service, tier: "starter" | "plus" | "max" | "fast20", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

async function webSession(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

async function apiKey(service: Service, web: string): Promise<string> {
  const made = await service.request("POST", "/web/api-keys", { token: web, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return ((await made.json()) as { key: string }).key;
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

describe("ENG-993: /v1/usage costGuard", () => {
  it("sends the guard on a Plus account: cap, this week's real tokens and cache share, mode; matches /web/account", async () => {
    const service = await world();
    await subscribe(service, "plus");
    const web = await webSession(service, { id: 100, login: "alice" });
    const key = await apiKey(service, web);
    // 100k prompt (96k cached) + 1k output: 97,000 real tokens, 96.0% cached.
    service.setLuminal(() => completion(luminalUsage(100_000, 1_000, 96_000)));
    const served = await chat(service, key, MODEL);
    assert.equal(served.status, 200, await served.clone().text());

    const usage = (await (await service.request("GET", "/v1/usage", { token: key })).json()) as Record<string, any>;
    const me = (await (await service.request("GET", "/web/account", { token: web, headers: DL })).json()) as Record<string, any>;
    const row = usage.models.find((entry: Record<string, any>) => entry.model === MODEL);
    const webRow = me.limits.find((entry: Record<string, any>) => entry.model === MODEL);
    assert.ok(usage.costGuard, "/v1/usage carries the top-level guard");
    assert.equal(usage.costGuard.plan, "plus");
    assert.equal(usage.costGuard.limitRealTokens, 343_000_000);
    assert.equal(usage.costGuard.cacheShare, 0.96);
    assert.ok(usage.costGuard.usedRealTokens >= 97_000, String(usage.costGuard.usedRealTokens));
    assert.equal(usage.costGuard.binds, false);
    assert.equal(typeof usage.costGuard.mode, "string");
    // the DeepSeek row carries the same numbers, plus the mode the dashboard bar has
    const { plan: _plan, ...topGuard } = usage.costGuard;
    assert.deepEqual(row.costGuard, topGuard);
    assert.equal(row.costGuard.mode, webRow.costGuard.mode);
    assert.equal(row.costGuard.limitRealTokens, webRow.costGuard.limitRealTokens);
    assert.equal(row.costGuard.usedRealTokens, webRow.costGuard.usedRealTokens);
    assert.equal(row.costGuard.binds, webRow.costGuard.binds);
    // a non-guard plan row (Kimi on Plus) never carries it
    const kimi = usage.models.find((entry: Record<string, any>) => entry.model === "moonshotai/kimi-k3.1-pro");
    if (kimi) assert.equal(kimi.costGuard, undefined);
    // the plan's mix rides along so the CLI prints the assumed share from the service
    assert.equal(usage.mix.cached, 0.955);
  });

  it("is null on Free and carries the plan's own cap on Lite; absent under the uncapped test", async () => {
    const free = await world();
    const freeWeb = await webSession(free, { id: 100, login: "alice" });
    const freeKey = await apiKey(free, freeWeb);
    const freeUsage = (await (await free.request("GET", "/v1/usage", { token: freeKey })).json()) as Record<string, any>;
    assert.equal(freeUsage.error, undefined, JSON.stringify(freeUsage.error));
    assert.equal(freeUsage.costGuard, null);

    const starter = await world();
    await subscribe(starter, "starter");
    const starterWeb = await webSession(starter, { id: 100, login: "alice" });
    const starterKey = await apiKey(starter, starterWeb);
    const starterUsage = (await (await starter.request("GET", "/v1/usage", { token: starterKey })).json()) as Record<string, any>;
    assert.equal(starterUsage.costGuard.plan, "starter");
    assert.equal(starterUsage.costGuard.limitRealTokens, 120_000_000);
    assert.equal(starterUsage.costGuard.usedRealTokens, 0);
    assert.equal(starterUsage.costGuard.cacheShare, null, "no prompt tokens yet");
    assert.equal(starterUsage.costGuard.binds, false);

    // ENG-514: under the uncapped test Plus has no DeepSeek cap, so no guard is sent
    const uncapped = await world({ PLAN_COST_GUARD: "observe", DEEPSEEK_UNCAPPED_TEST: "on" });
    await subscribe(uncapped, "plus");
    const uncappedWeb = await webSession(uncapped, { id: 100, login: "alice" });
    const uncappedKey = await apiKey(uncapped, uncappedWeb);
    const uncappedUsage = (await (await uncapped.request("GET", "/v1/usage", { token: uncappedKey })).json()) as Record<string, any>;
    assert.equal(uncappedUsage.error, undefined, JSON.stringify(uncappedUsage.error));
    if (uncappedUsage.deepseekTest?.uncapped === true) {
      assert.equal(uncappedUsage.costGuard, null);
      assert.equal(uncappedUsage.models.find((entry: Record<string, any>) => entry.model === MODEL).costGuard, undefined);
    }
  });
});
