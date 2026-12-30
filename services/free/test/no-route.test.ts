import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createInvite, createService, luminalUsage, MODEL, type Service } from "./harness.js";

/**
 * ENG-898 / ENG-1047: when no provider can serve a request, the answer is a retryable 503
 * `upstream_unavailable` with a generic message - no provider names, no limit or billing wording.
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

describe("ENG-898 / ENG-1047: a no-route 503 is a retryable upstream_unavailable", () => {
  it("S10b: first-choice providers at their weekly caps with Luminal credit used up: no top-up pause alert, generic 503", async () => {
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
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS); the credit is seen next.
    service.clock.now += 2_000;
    const refused = await chat(service, token);
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), "30");
    const error = await errorOf(refused);
    assert.equal(error.code, "upstream_unavailable");
    assert.equal(error.reason, "no_upstream");
    assert.equal(error.message, "This model is temporarily unavailable. Try again in a moment.");
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfter, 30);
    assert.deepEqual(creditAlerts(service), [], "no top-up pause alert");
  });

  it("S2f: paused providers with Luminal credit used up: generic 503, not a top-up pause", async () => {
    const { service, token } = await member({
      OPENRELAY_STATUS: "paused",
      DEEPINFRA_STATUS: "paused",
    });
    service.setLuminal(() => completion(luminalUsage(200_000, 50_000)));
    assert.equal((await chat(service, token)).status, 200);
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS); the credit is seen next.
    service.clock.now += 2_000;
    const refused = await chat(service, token);
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), "30");
    const error = await errorOf(refused);
    assert.equal(error.code, "upstream_unavailable");
    assert.equal(error.reason, "no_upstream");
    assert.equal(error.message, "This model is temporarily unavailable. Try again in a moment.");
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfter, 30);
    assert.deepEqual(creditAlerts(service), []);
  });
});
