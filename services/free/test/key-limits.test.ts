import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, errorCode, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { weekEnd } from "../src/week.js";

/**
 * ENG-942: per-key weekly real-token limits (services/free). One request of
 * luminalUsage(900, 50) is 950 real tokens (prompt + completion).
 */

const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };

async function world() {
  const service = await createService({ ...PAID_VARS, ...KEYS }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(900, 50)));
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, email = "pat@example.com") {
  const session = await buy(service, stripe, "starter", email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

async function makeKey(service: Service, token: string, body: Record<string, unknown>) {
  const response = await service.request("POST", "/web/api-keys", { token, body, headers: DL });
  return { response, body: (await response.json()) as Record<string, any> };
}

async function listKeys(service: Service, token: string): Promise<Array<Record<string, any>>> {
  const response = await service.request("GET", "/web/api-keys", { token });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { keys: Array<Record<string, any>> }).keys;
}

function chat(service: Service, key: string) {
  return service.request("POST", "/v1/chat/completions", {
    token: key,
    headers: { "user-agent": "opencode/1.2" },
    body: { model: MODEL, messages: [{ role: "user", content: "hi" }] },
  });
}

describe("per-key weekly token limits (ENG-942)", () => {
  it("creates keys with weeklyLimit and lists weeklyLimit and weeklyUsed", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const a = await makeKey(service, token, { name: "a", weeklyLimit: 1000 });
    assert.equal(a.response.status, 201, JSON.stringify(a.body));
    assert.equal(a.body.weeklyLimit, 1000);
    assert.equal(a.body.weeklyUsed, 0);
    const b = await makeKey(service, token, { name: "b", weeklyLimit: 100000 });
    assert.equal(b.response.status, 201, JSON.stringify(b.body));
    assert.equal(b.body.weeklyLimit, 100000);
    const keys = await listKeys(service, token);
    const byName = Object.fromEntries(keys.map((key) => [key.name, key]));
    assert.equal(byName.a!.weeklyLimit, 1000);
    assert.equal(byName.a!.weeklyUsed, 0);
    assert.equal(byName.b!.weeklyLimit, 100000);
    assert.equal(byName.b!.weeklyUsed, 0);
  });

  it("refuses only the key over its limit with 402 key_limit and lets other keys work", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const a = await makeKey(service, token, { name: "a", weeklyLimit: 1000 });
    const b = await makeKey(service, token, { name: "b", weeklyLimit: 100000 });
    const keyA = a.body.key as string;
    const keyB = b.body.key as string;

    const first = await chat(service, keyA);
    assert.equal(first.status, 200, await first.clone().text());
    const afterFirst = await listKeys(service, token);
    assert.equal(afterFirst.find((key) => key.id === a.body.id)!.weeklyUsed, 950);

    // One-request overshoot allowed when nothing else is in flight: the second request goes
    // through (950 + 950 = 1900), and the third is refused.
    const second = await chat(service, keyA);
    assert.equal(second.status, 200, await second.clone().text());
    const afterSecond = await listKeys(service, token);
    assert.equal(afterSecond.find((key) => key.id === a.body.id)!.weeklyUsed, 1900);

    const third = await chat(service, keyA);
    assert.equal(third.status, 402, await third.clone().text());
    const refused = (await third.json()) as { error: Record<string, any> };
    assert.equal(refused.error.code, "key_limit");
    assert.match(refused.error.message, /weekly limit/);
    assert.match(refused.error.message, /Other keys on this account keep working/);
    assert.equal(refused.error.limit, 1000);
    assert.equal(refused.error.keyId, a.body.id);
    assert.equal(refused.error.used, 1900);
    assert.equal(refused.error.resetsAt, new Date(weekEnd(NOW)).toISOString());

    const other = await chat(service, keyB);
    assert.equal(other.status, 200, await other.clone().text());
  });

  it("updates and clears a key's limit with PUT, and validates the body", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const a = await makeKey(service, token, { name: "a", weeklyLimit: 1000 });
    const keyA = a.body.key as string;
    assert.equal((await chat(service, keyA)).status, 200);
    assert.equal((await chat(service, keyA)).status, 200);
    assert.equal((await chat(service, keyA)).status, 402);

    const cleared = await service.request("PUT", `/web/api-keys/${a.body.id}`, { token, body: { weeklyLimit: null }, headers: DL });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    const clearedBody = (await cleared.json()) as Record<string, any>;
    assert.equal(clearedBody.weeklyLimit, null);
    assert.equal(clearedBody.weeklyUsed, 1900);
    assert.equal((await chat(service, keyA)).status, 200);

    const raised = await service.request("PUT", `/web/api-keys/${a.body.id}`, { token, body: { weeklyLimit: 100000 }, headers: DL });
    assert.equal(raised.status, 200, await raised.clone().text());
    assert.equal(((await raised.json()) as Record<string, any>).weeklyLimit, 100000);
    assert.equal((await chat(service, keyA)).status, 200);

    const unknown = await service.request("PUT", "/web/api-keys/abcdef123456", { token, body: { weeklyLimit: 1000 }, headers: DL });
    assert.equal(unknown.status, 404);
    assert.equal(await errorCode(unknown), "key_not_found");

    for (const body of [{ weeklyLimit: 0 }, { weeklyLimit: -5 }, { weeklyLimit: 1.5 }, { weeklyLimit: "100" }, {}]) {
      const bad = await service.request("PUT", `/web/api-keys/${a.body.id}`, { token, body, headers: DL });
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(bad), "invalid_request");
    }
  });

  it("a key created without weeklyLimit has null and is never refused by a key limit", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const c = await makeKey(service, token, { name: "c" });
    assert.equal(c.response.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.weeklyLimit, null);
    const keyC = c.body.key as string;
    for (let i = 0; i < 3; i++) {
      const response = await chat(service, keyC);
      assert.equal(response.status, 200, await response.clone().text());
    }
    const keys = await listKeys(service, token);
    assert.equal(keys.find((key) => key.id === c.body.id)!.weeklyLimit, null);
    assert.equal(keys.find((key) => key.id === c.body.id)!.weeklyUsed, 2850);
  });

  it("resets the key's weekly usage with the account week (Monday 00:00 UTC)", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const a = await makeKey(service, token, { name: "a", weeklyLimit: 1000 });
    const keyA = a.body.key as string;
    assert.equal((await chat(service, keyA)).status, 200);
    assert.equal((await chat(service, keyA)).status, 200);
    assert.equal((await chat(service, keyA)).status, 402);

    service.clock.now = weekEnd(NOW) + 1000;
    const fresh = await chat(service, keyA);
    assert.equal(fresh.status, 200, await fresh.clone().text());
    const keys = await listKeys(service, token);
    assert.equal(keys.find((key) => key.id === a.body.id)!.weeklyUsed, 950);
  });

  it("holds in-flight requests' output allowance against the key's weekly limit", async () => {
    const { service, stripe } = await world();
    const { account, token } = await paidAccount(service, stripe);
    const a = await makeKey(service, token, { name: "a", weeklyLimit: 100_000 });
    const keyId = a.body.id;
    const limits = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    const first = await service.account(account).reserve({ pool: "deepseek", promptEstimate: 40_000, requestedMaxTokens: undefined, limits, now: service.clock.now, provider: "luminal", model: MODEL, keyId });
    assert.equal(first.ok, true);
    const second = await service.account(account).reserve({ pool: "deepseek", promptEstimate: 40_000, requestedMaxTokens: undefined, limits, now: service.clock.now, provider: "luminal", model: MODEL, keyId });
    assert.equal(second.ok, false);
    assert.equal(second.code, "key_limit");
  });

  it("rejects an invalid weeklyLimit on POST /web/api-keys", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    for (const weeklyLimit of [0, -5, 1.5, "100"]) {
      const bad = await makeKey(service, token, { name: "bad", weeklyLimit });
      assert.equal(bad.response.status, 400, JSON.stringify(weeklyLimit));
      assert.equal(bad.body.error.code, "invalid_request");
    }
  });
});
