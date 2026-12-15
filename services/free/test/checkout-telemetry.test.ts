import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { cleanCheckoutEvent } from "../src/telemetry.js";
import { adminCookie } from "./admin-web.js";

/**
 * The plan page's two checkout steps (ENG-658): checkout_clicked says the click reached the API,
 * checkout_redirected says the browser navigated to Stripe's URL. Anonymous, one row per event,
 * and GET /admin/funnel/checkout reads them back.
 */

const SESSION = "cs_live_abc123456789";

async function world(): Promise<Service> {
  return createService({ ...PAID_VARS }, { userEmail: true });
}

async function checkoutRows(service: Service, query = "?since=0"): Promise<any> {
  const response = await service.request("GET", `/admin/funnel/checkout${query}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function funnel(service: Service, query = "?since=0"): Promise<any> {
  const response = await service.request("GET", `/admin/funnel${query}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

describe("checkout telemetry: the allowlist", () => {
  it("keeps a full valid body, with the referring host and Stripe's session id", () => {
    assert.deepEqual(
      cleanCheckoutEvent({ phase: "redirected", plan: "plus", signedIn: true, referrer: "https://news.ycombinator.com/x", ua: "Mozilla/5.0 (iPhone)", session: SESSION }),
      { phase: "redirected", plan: "plus", signedIn: true, referrer: "news.ycombinator.com", ua: "Mozilla/5.0 (iPhone)", session: SESSION },
    );
  });

  it("refuses an unknown phase and an unknown plan", () => {
    assert.equal(typeof cleanCheckoutEvent({ phase: "paid", plan: "plus", signedIn: false }), "string");
    assert.equal(typeof cleanCheckoutEvent({ phase: "clicked", plan: "platinum", signedIn: false }), "string");
    assert.equal(typeof cleanCheckoutEvent(undefined), "string");
  });

  it("drops a bad referrer, ua and session instead of refusing the event", () => {
    assert.deepEqual(
      cleanCheckoutEvent({ phase: "clicked", plan: "plus", signedIn: "yes", referrer: "not a url", ua: "\u0000\u0007  ", session: SESSION }),
      { phase: "clicked", plan: "plus", signedIn: false },
    );
    // The UA is the browser's own string: control characters stripped, trimmed, capped at 180.
    assert.equal((cleanCheckoutEvent({ phase: "clicked", plan: "plus", signedIn: false, ua: "Mozilla\u0000/5.0" }) as any).ua, "Mozilla/5.0");
    assert.equal((cleanCheckoutEvent({ phase: "clicked", plan: "plus", signedIn: false, ua: "a".repeat(200) }) as any).ua.length, 180);
  });

  it("keeps the session only for a redirect, and only when it is Stripe's id", () => {
    assert.equal("session" in (cleanCheckoutEvent({ phase: "clicked", plan: "plus", signedIn: false, session: SESSION }) as object), false);
    assert.equal("session" in (cleanCheckoutEvent({ phase: "redirected", plan: "plus", signedIn: false, session: "cs_live_short" }) as object), false);
    assert.equal("session" in (cleanCheckoutEvent({ phase: "redirected", plan: "plus", signedIn: false, session: "not-a-session" }) as object), false);
    assert.equal((cleanCheckoutEvent({ phase: "redirected", plan: "plus", signedIn: false, session: SESSION }) as any).session, SESSION);
  });
});

describe("checkout telemetry: through the Worker", () => {
  it("writes one row per step and reads them back newest first", async () => {
    const service = await world();
    const clicked = { phase: "clicked", plan: "plus", signedIn: false, referrer: "https://news.ycombinator.com/x", ua: "Mozilla/5.0 (iPhone)" };
    assert.equal((await service.request("POST", "/v1/telemetry/checkout", { body: clicked, ip: "192.0.2.30" })).status, 204);
    service.clock.now += 1000;
    const redirected = { phase: "redirected", plan: "plus", signedIn: true, session: SESSION };
    assert.equal((await service.request("POST", "/v1/telemetry/checkout", { body: redirected, ip: "192.0.2.30" })).status, 204);

    const { rows } = await checkoutRows(service);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].event, "checkout_redirected");
    assert.equal(rows[0].plan, "plus");
    assert.equal(rows[0].signedIn, "true");
    assert.equal(rows[0].session, SESSION);
    assert.equal(rows[0].account, null, "anonymous: no account is attached");
    assert.equal(rows[1].event, "checkout_clicked");
    assert.equal(rows[1].plan, "plus");
    assert.equal(rows[1].signedIn, "false");
    assert.equal(rows[1].referrer, "news.ycombinator.com");
    assert.equal(rows[1].ua, "Mozilla/5.0 (iPhone)");
    assert.equal(rows[1].session, null);

    const report = await funnel(service);
    assert.deepEqual(report.events.checkout_clicked, { count: 1, accounts: 0 });
    assert.deepEqual(report.events.checkout_redirected, { count: 1, accounts: 0 });
  });

  it("refuses a bad body and writes nothing", async () => {
    const service = await world();
    const response = await service.request("POST", "/v1/telemetry/checkout", { body: { phase: "clicked", plan: "platinum", signedIn: false }, ip: "192.0.2.31" });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as any).error.code, "invalid_request");
    assert.deepEqual((await checkoutRows(service)).rows, []);
  });
});

describe("checkout telemetry: sessions joined to their redirect", () => {
  /**
   * The question the issue asks: of the Checkout sessions the service created, how many tabs ever
   * reached Stripe. Each session's `checkout_started` row is joined to the page's
   * `checkout_redirected` row by the same Stripe session id.
   */
  it("marks a session redirected only when its tab reported leaving for Stripe", async () => {
    const service = await world();
    new FakeStripe(service);
    const open = async (plan: string) => {
      const response = await service.request("POST", "/web/checkout/plan", { body: { plan }, headers: DL });
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as any).sessionId as string;
    };
    const reached = await open("plus");
    service.clock.now += 60_000;
    const neverLeft = await open("starter");
    // Only the first tab reports that it left for Stripe's URL.
    const reported = await service.request("POST", "/v1/telemetry/checkout", { body: { phase: "redirected", plan: "plus", signedIn: false, referrer: "https://news.ycombinator.com/x", ua: "Mozilla/5.0", session: reached }, ip: "192.0.2.40" });
    assert.equal(reported.status, 204);

    const { summary, sessions } = await checkoutRows(service);
    assert.deepEqual(summary, { sessions: 2, redirected: 1, clicked: 0 });
    const bySession = new Map<string, any>(sessions.map((session: any) => [session.session, session]));
    assert.notEqual(bySession.get(reached).redirectedAt, null, "the tab that left Stripe is marked");
    assert.equal(bySession.get(reached).plan, "plus");
    assert.equal(bySession.get(reached).referrer, "news.ycombinator.com");
    assert.equal(bySession.get(neverLeft).redirectedAt, null, "a session nobody redirected from stays unmarked");
    assert.equal(bySession.get(neverLeft).plan, "starter");
  });
});
