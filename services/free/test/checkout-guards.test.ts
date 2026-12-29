import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { CHECKOUT_SESSIONS_PER_ACCOUNT_DAY, CHECKOUT_SESSIONS_PER_NETWORK_HOUR, checkoutSessionKeys, cleanDomainList, domainBlocked, isCheckoutBlockedDomain } from "../src/checkout-guards.js";

/**
 * ENG-1135 Piece 2: checkout guards that don't depend on Stripe Radar.
 *  - throwaway email domains (runtime config `checkoutBlockedDomains`) are refused at Checkout;
 *  - a network may open at most 2 Checkout sessions an hour;
 *  - a signed-in account may open at most 3 Checkout sessions a day.
 */

const PAGE = (vid: string) => ({ origin: "https://dl.new", cookie: `dl_vid=${vid}` });

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

async function post(service: Service, body: Record<string, unknown>, options: { ip?: string; headers?: Record<string, string>; token?: string } = {}) {
  const response = await service.request("POST", "/web/checkout/plan", { body, headers: { ...DL, ...(options.headers ?? {}) }, ...(options.ip ? { ip: options.ip } : {}), ...(options.token ? { token: options.token } : {}) });
  return { status: response.status, body: (await response.json()) as any };
}

describe("ENG-1135 checkout guards: pure helpers", () => {
  it("accepts bare hostnames and rejects schemes, paths and single labels", () => {
    assert.equal(isCheckoutBlockedDomain("kryzenteam.com"), true);
    assert.equal(isCheckoutBlockedDomain("kalmirio.riohub.us"), true);
    assert.equal(isCheckoutBlockedDomain("https://kryzenteam.com"), false);
    assert.equal(isCheckoutBlockedDomain("kryzenteam.com/x"), false);
    assert.equal(isCheckoutBlockedDomain("localhost"), false);
    assert.equal(isCheckoutBlockedDomain("-bad.com"), false);
  });

  it("cleanDomainList trims, lower-cases and dedupes", () => {
    assert.deepEqual(cleanDomainList([" Kryzenteam.com ", "kryzenteam.com", ".dfx.codes", "bad/thing", 5]), ["kryzenteam.com", "dfx.codes"]);
  });

  it("checkoutSessionKeys ends the network key in :ipNet so rateKey hashes it (no raw IP in the DO name)", () => {
    const keys = checkoutSessionKeys({ network: "203.0.113.7", account: 42 });
    assert.ok(keys.networkKey.endsWith(":203.0.113.7"), keys.networkKey);
    assert.equal(keys.networkKey, "paid:checkout-net:ip:203.0.113.7");
    assert.equal(keys.accountKey, "paid:checkout:acct:42");
    assert.equal(checkoutSessionKeys({ network: "203.0.113.7" }).accountKey, undefined);
  });

  it("domainBlocked matches the domain and its subdomains only", () => {
    assert.equal(domainBlocked("a@kryzenteam.com", ["kryzenteam.com"]), true);
    assert.equal(domainBlocked("a@mail.kryzenteam.com", ["kryzenteam.com"]), true);
    assert.equal(domainBlocked("a@notkryzenteam.com", ["kryzenteam.com"]), false);
    assert.equal(domainBlocked("not-an-email", ["kryzenteam.com"]), false);
  });
});

describe("ENG-1135 checkout guards: runtime config endpoint", () => {
  it("refuses a throwaway email domain at Checkout, 403 checkout_domain_blocked", async () => {
    const { service } = await world();
    // The owner turns the list on at runtime (no deploy).
    const set = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { checkoutBlockedDomains: ["kryzenteam.com"] } });
    assert.equal(set.status, 200, await set.clone().text());
    const refused = await post(service, { plan: "plus", email: "tester@kryzenteam.com" }, { headers: PAGE("visitor-0000-aa11"), ip: "198.51.100.40" });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "checkout_domain_blocked");
    // A subdomain is refused too.
    const sub = await post(service, { plan: "plus", email: "x@mail.kryzenteam.com" }, { headers: PAGE("visitor-0000-aa12"), ip: "198.51.100.41" });
    assert.equal(sub.status, 403);
    // Another domain still opens.
    const ok = await post(service, { plan: "plus", email: "real@example.com" }, { headers: PAGE("visitor-0000-aa13"), ip: "198.51.100.42" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it("caps a network at 2 Checkout sessions an hour", async () => {
    const { service } = await world();
    const ip = "198.51.100.50";
    for (let i = 0; i < CHECKOUT_SESSIONS_PER_NETWORK_HOUR; i++) {
      const r = await post(service, { plan: "plus" }, { headers: PAGE(`visitor-0000-bb${10 + i}`), ip });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const capped = await post(service, { plan: "plus" }, { headers: PAGE("visitor-0000-bb99"), ip });
    assert.equal(capped.status, 429, JSON.stringify(capped.body));
    assert.equal(capped.body.error.code, "rate_limited");
    // Another network is unaffected.
    const other = await post(service, { plan: "plus" }, { headers: PAGE("visitor-0000-bb98"), ip: "198.51.100.51" });
    assert.equal(other.status, 200, JSON.stringify(other.body));
  });

  it("caps a signed-in account at 3 Checkout sessions a day across networks", async () => {
    const { service, stripe } = await world();
    const email = "buyer@example.com";
    const session = await buy(service, stripe, "starter", email);
    const signedIn = await emailSignIn(service, email, session.id);
    // A paying account can open a second plan Checkout (ENG-753) on another plan; rotate networks.
    for (let i = 0; i < CHECKOUT_SESSIONS_PER_ACCOUNT_DAY; i++) {
      const r = await post(service, { plan: "plus" }, { headers: PAGE(`visitor-0000-cc${10 + i}`), ip: `198.51.100.${60 + i}`, token: signedIn.token });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const capped = await post(service, { plan: "plus" }, { headers: PAGE("visitor-0000-cc99"), ip: "198.51.100.70", token: signedIn.token });
    assert.equal(capped.status, 429, JSON.stringify(capped.body));
    assert.equal(capped.body.error.code, "rate_limited");
  });
});
