import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createInvite, createService, luminalUsage, MODEL, type Service } from "./harness.js";

/**
 * ENG-898: when no provider can serve a request, the 503 names the real cause (weekly caps,
 * paused providers) instead of claiming "dl is paused while we top up" whenever the Luminal
 * credit is used up.
 */

let ips = 0;
const ip = () => `10.44.${Math.floor(++ips / 250) % 250}.${ips % 250}`;
const HOOK = "https://alerts.test/hook";

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({
    LUMINAL_API_KEY: "lum-test",
    LUMINAL_CREDIT_USD: "0.01",
    OPENRELAY_API_KEY: "or-test",
    OPENRELAY_MODELS: MODEL,
    DEEPINFRA_API_KEY: "di-test",
    DEEPINFRA_MODELS: MODEL,
    ALERT_WEBHOOK_URL: HOOK,
    ...vars,
  });
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

async function errorOf(response: Response): Promise<Record<string, any>> {
  return ((await response.json()) as { error: Record<string, any> }).error;
}

const creditAlerts = (service: Service) =>
  service.calls.webhooks.map((hook) => String(hook.body.text)).filter((text) => text.includes("credit used up") || text.includes("upstream_credit_exhausted"));

describe("ENG-898: a no-route 503 names the real reason", () => {
  it("S10b: first-choice providers at their weekly caps with Luminal credit used up is a weekly limit, not a top-up pause", async () => {
    const { service, token } = await member({
      OPENRELAY_STATUS: "on",
      OPENRELAY_CREDIT_USD: "1000",
      OPENRELAY_WEEKLY_CREDIT_USD: "0",
      DEEPINFRA_STATUS: "on",
      DEEPINFRA_CREDIT_USD: "1000",
      DEEPINFRA_WEEKLY_CREDIT_USD: "0",
    });
    // The first request runs on Luminal (the only route with room) and spends past its $0.01
    // credit, so a top-up pause alert would fire if the old credit branch were taken.
    service.setLuminal(() => completion(luminalUsage(200_000, 50_000)));
    assert.equal((await chat(service, token)).status, 200);
    const refused = await chat(service, token);
    assert.equal(refused.status, 503);
    const error = await errorOf(refused);
    assert.equal(error.code, "upstream_unavailable");
    assert.equal(error.reason, "no_upstream");
    assert.equal(error.message, "No provider can serve DeepSeek V4.1 Flash 1214 right now: the providers are at their weekly limit, paused or out of service. Try again later.");
    assert.deepEqual(creditAlerts(service), [], "no top-up pause alert");
  });

  it("S2f: paused providers with Luminal credit used up say paused, not a top-up pause", async () => {
    const { service, token } = await member({
      OPENRELAY_STATUS: "paused",
      DEEPINFRA_STATUS: "paused",
    });
    service.setLuminal(() => completion(luminalUsage(200_000, 50_000)));
    assert.equal((await chat(service, token)).status, 200);
    const refused = await chat(service, token);
    assert.equal(refused.status, 503);
    const error = await errorOf(refused);
    assert.equal(error.code, "upstream_unavailable");
    assert.equal(error.message, "No provider can serve DeepSeek V4.1 Flash 1214 right now: the providers are paused or out of service. Try again later.");
    assert.deepEqual(creditAlerts(service), []);
  });
});
