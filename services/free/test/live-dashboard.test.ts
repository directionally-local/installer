import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { base64urlEncode } from "../../shared/src/auth.js";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import {
  accessTeamDomain,
  aiReferrals,
  allowedEmails,
  checkAccess,
  cloudflareVisits,
  cloudflareVisitsRange,
  liveExclusions,
  resetAccessKeyCache,
  siteFunnel,
  stripeMrr,
  subscriptionMonthlyCents,
  subscriptionsMrr,
  verifyAccessToken,
  type MrrData,
} from "../src/live-dashboard.js";
import { liveHref, modelLabel, providerLabel } from "../src/live-dashboard-page.js";
import { resolveLiveRange } from "../src/live-stats.js";

/**
 * ENG-720: the live business dashboard at GET /live. Pure tests for every source (Stripe
 * subscription MRR, Cloudflare visits, site funnel/AI referrals, Access token checks) and
 * end-to-end runs through the Worker with the sources stubbed.
 */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 12); // 2026-12-17 12:00 UTC = 20:00 SGT
const PERIOD_END_S = Math.floor((NOW + 19 * DAY) / 1000); // in the future
const JWT_TEAM = "live-test.cloudflareaccess.com";
const JWT_AUD = "aud-live-test";
const VIEWER_EMAIL = "viewer@example.com";
const EXCLUDED_ACCOUNT_ID = "acct_9ix"; // synthetic test account 12345
const EXCLUDED_ACCOUNT = 12345;
const EXCLUDED_LOGIN = "removed-test-user";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const signal = () => new AbortController().signal;

// ─── Stripe: the subscription filter ────────────────────────────────────────

function sub(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sub_1",
    status: "active",
    cancel_at_period_end: false,
    cancel_at: null,
    current_period_end: PERIOD_END_S,
    items: {
      data: [
        {
          price: { type: "recurring", currency: "usd", unit_amount: 2000, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } },
          quantity: 1,
        },
      ],
    },
    ...over,
  };
}

function withPrice(price: Record<string, unknown>, quantity = 1, over: Record<string, unknown> = {}): Record<string, unknown> {
  return sub({ items: { data: [{ price, quantity }] }, ...over });
}

describe("live dashboard: the subscription MRR filter", () => {
  it("counts active renewing subscriptions at list price and leaves out ending ones", () => {
    assert.deepEqual(subscriptionMonthlyCents(sub(), NOW), { active: true, renewing: true, cents: 2000 });
    assert.deepEqual(subscriptionMonthlyCents(sub({ cancel_at_period_end: true }), NOW), { active: true, renewing: false, cents: 0 });
    // This Stripe API keeps cancel_at_period_end false and dates a scheduled cancel in cancel_at.
    assert.deepEqual(subscriptionMonthlyCents(sub({ cancel_at: PERIOD_END_S }), NOW), { active: true, renewing: false, cents: 0 });
    // A cancel date further out still counts: it renews before then.
    assert.deepEqual(subscriptionMonthlyCents(sub({ cancel_at: PERIOD_END_S + 31 * 86_400 }), NOW), { active: true, renewing: true, cents: 2000 });
    // A trial that has not ended yet is not paying.
    assert.deepEqual(subscriptionMonthlyCents(sub({ trial_end: Math.floor((NOW + 2 * DAY) / 1000) }), NOW), { active: true, renewing: false, cents: 0 });
    // Only active subscriptions count.
    assert.deepEqual(subscriptionMonthlyCents(sub({ status: "past_due" }), NOW), { active: false, renewing: false, cents: 0 });
    assert.deepEqual(subscriptionMonthlyCents(sub({ status: "trialing" }), NOW), { active: false, renewing: false, cents: 0 });
  });

  it("normalises yearly prices, skips metered and non-USD items, sums items", () => {
    const yearly = withPrice({ type: "recurring", currency: "usd", unit_amount: 12000, recurring: { interval: "year", interval_count: 1 } });
    assert.equal(subscriptionMonthlyCents(yearly, NOW).cents, 1000);
    const metered = withPrice({ type: "recurring", currency: "usd", unit_amount: 5000, recurring: { interval: "month", interval_count: 1, usage_type: "metered" } });
    assert.deepEqual(subscriptionMonthlyCents(metered, NOW), { active: true, renewing: true, cents: 0 });
    const eur = withPrice({ type: "recurring", currency: "eur", unit_amount: 2000, recurring: { interval: "month", interval_count: 1 } });
    assert.equal(subscriptionMonthlyCents(eur, NOW).cents, 0);
    const twoItems = sub({
      items: {
        data: [
          { price: { type: "recurring", currency: "usd", unit_amount: 700, recurring: { interval: "month", interval_count: 1 } }, quantity: 1 },
          { price: { type: "recurring", currency: "usd", unit_amount: 1300, recurring: { interval: "month", interval_count: 1 } }, quantity: 1 },
        ],
      },
    });
    assert.equal(subscriptionMonthlyCents(twoItems, NOW).cents, 2000);
  });

  it("paginates the subscription list and totals only renewing subscriptions", async () => {
    const urls: string[] = [];
    const fetcher: Fetch = async (url, init) => {
      urls.push(String(url));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer rk_test");
      if (!String(url).includes("starting_after=sub_2")) {
        return Response.json({
          data: [sub({ id: "sub_1" }), withPrice({ type: "recurring", currency: "usd", unit_amount: 6000, recurring: { interval: "month", interval_count: 1 } }, 1, { id: "sub_2" })],
          has_more: true,
        });
      }
      return Response.json({ data: [sub({ id: "sub_3", cancel_at_period_end: true })], has_more: false });
    };
    const out = await subscriptionsMrr({ key: "rk_test", fetch: fetcher, now: NOW, signal: signal() });
    assert.deepEqual(out, { mrrCents: 8000, activeSubscriptions: 3, renewingSubscriptions: 2, endingSubscriptions: 1 });
    assert.equal(urls.length, 2);
    assert.match(urls[0]!, /^https:\/\/api\.stripe\.com\/v1\/subscriptions\?status=active&limit=100&expand/);
    assert.match(urls[1]!, /starting_after=sub_2/);
  });
});

// ─── Stripe: MRR from the subscription filter ───────────────────────────────

describe("live dashboard: Stripe MRR", () => {
  it("reads GET /v1/subscriptions?status=active on every load and applies the ENG-484 rule", async () => {
    const calls: string[] = [];
    const fetcher: Fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/v2/data/analytics/metric_query")) throw new Error("the Metrics API must not be called");
      if (String(url).includes("/v1/subscriptions")) {
        return Response.json({
          data: [
            sub({ id: "sub_renewing" }),
            sub({ id: "sub_far_cancel", cancel_at: PERIOD_END_S + 31 * 86_400 }),
            sub({ id: "sub_period_end", cancel_at: PERIOD_END_S }),
            sub({ id: "sub_flag", cancel_at_period_end: true }),
          ],
          has_more: false,
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const data: MrrData = await stripeMrr({ now: NOW, key: "rk_test", fetch: fetcher, signal: signal() });
    assert.deepEqual(data, { mrrCents: 4000, activeSubscriptions: 4, renewingSubscriptions: 2, endingSubscriptions: 2 });
    assert.equal(calls.length, 1);
    assert.match(calls[0]!, /^https:\/\/api\.stripe\.com\/v1\/subscriptions\?status=active&limit=100&expand/);
  });

  it("surfaces a Stripe failure as an error and does not hide it", async () => {
    const fetcher: Fetch = async () => Response.json({ error: { message: "Stripe is down" } }, { status: 500 });
    await assert.rejects(stripeMrr({ now: NOW, key: "rk_test", fetch: fetcher, signal: signal() }), /Stripe subscriptions HTTP 500: Stripe is down/);
  });

  it("fails loudly if pagination runs past its cap or has_more has no cursor", async () => {
    const endless: Fetch = async () => Response.json({ data: [sub()], has_more: true });
    await assert.rejects(stripeMrr({ now: NOW, key: "rk_test", fetch: endless, signal: signal() }), /more than 100 pages/);
    const noCursor: Fetch = async () => Response.json({ data: [], has_more: true });
    await assert.rejects(stripeMrr({ now: NOW, key: "rk_test", fetch: noCursor, signal: signal() }), /has_more is true without a cursor/);
  });

  it("needs the read key", async () => {
    const fetcher: Fetch = async () => {
      throw new Error("no fetch expected");
    };
    await assert.rejects(stripeMrr({ now: NOW, key: undefined, fetch: fetcher, signal: signal() }), /STRIPE_READ_KEY is not set/);
  });
});

// ─── Cloudflare GraphQL visits ──────────────────────────────────────────────

describe("live dashboard: site visits (Cloudflare GraphQL)", () => {
  it("sums real-browser HTML page loads per window, bots left out", async () => {
    let seen: { query: string; variables: Record<string, string> } | undefined;
    const fetcher: Fetch = async (url, init) => {
      assert.equal(String(url), "https://api.cloudflare.com/client/v4/graphql");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cf-token");
      seen = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
      return Response.json({
        data: {
          viewer: {
            zones: [
              {
                today: [{ count: 10, dimensions: { userAgentBrowser: "Chrome" } }, { count: 5, dimensions: { userAgentBrowser: "HeadlessBot" } }],
                week: [{ count: 100, dimensions: { userAgentBrowser: "Safari" } }],
                month: [{ count: 400, dimensions: { userAgentBrowser: "Firefox" } }, { count: 2, dimensions: {} }],
              },
            ],
          },
        },
      });
    };
    const counts = await cloudflareVisits({ zoneId: "zone123", token: "cf-token", now: NOW, fetch: fetcher, signal: signal() });
    assert.deepEqual(counts, { today: 10, last7d: 100, last28d: 402 });
    assert.equal(seen?.variables.z, "zone123");
    assert.equal(seen?.variables.t0, "2026-12-17T00:00:00Z");
    assert.equal(seen?.variables.w0, new Date(NOW - 7 * DAY).toISOString().replace(/\.\d{3}Z$/, "Z"));
    assert.equal(seen?.variables.m0, new Date(NOW - 28 * DAY).toISOString().replace(/\.\d{3}Z$/, "Z"));
    assert.match(seen?.query ?? "", /edgeResponseContentTypeName: "html"/);
    assert.match(seen?.query ?? "", /requestSource: "eyeball"/);
  });

  it("surfaces GraphQL errors and missing settings as errors", async () => {
    const errors: Fetch = async () => Response.json({ errors: [{ message: "invalid zone" }] });
    await assert.rejects(cloudflareVisits({ zoneId: "zone123", token: "cf-token", now: NOW, fetch: errors, signal: signal() }), /Cloudflare GraphQL: invalid zone/);
    await assert.rejects(cloudflareVisits({ zoneId: "zone123", token: undefined, now: NOW, fetch: errors, signal: signal() }), /CF_ANALYTICS_TOKEN is not set/);
    await assert.rejects(cloudflareVisits({ zoneId: undefined, token: "cf-token", now: NOW, fetch: errors, signal: signal() }), /CF_ANALYTICS_ZONE_ID is not set/);
  });
});

describe("live dashboard: range site visits (Cloudflare GraphQL)", () => {
  it("asks for the selected window and sums real-browser HTML page loads, bots left out", async () => {
    let seen: { query: string; variables: Record<string, string> } | undefined;
    const fetcher: Fetch = async (url, init) => {
      assert.equal(String(url), "https://api.cloudflare.com/client/v4/graphql");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cf-token");
      seen = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
      return Response.json({
        data: {
          viewer: {
            zones: [
              {
                range: [
                  { count: 10, dimensions: { userAgentBrowser: "Chrome" } },
                  { count: 5, dimensions: { userAgentBrowser: "HeadlessBot" } },
                ],
              },
            ],
          },
        },
      });
    };
    const fromMs = Date.UTC(2026, 11, 10);
    const toMs = Date.UTC(2026, 11, 17);
    const visits = await cloudflareVisitsRange({ zoneId: "zone123", token: "cf-token", fromMs, toMs, fetch: fetcher, signal: signal() });
    assert.equal(visits, 10);
    assert.equal(seen?.variables.z, "zone123");
    assert.equal(seen?.variables.t0, "2026-12-10T00:00:00Z");
    assert.equal(seen?.variables.t1, "2026-12-17T00:00:00Z");
    assert.match(seen?.query ?? "", /range: httpRequestsAdaptiveGroups/);
    assert.match(seen?.query ?? "", /edgeResponseContentTypeName: "html"/);
    assert.match(seen?.query ?? "", /requestSource: "eyeball"/);
  });

  it("surfaces GraphQL errors and missing settings as errors", async () => {
    const errors: Fetch = async () => Response.json({ errors: [{ message: "invalid zone" }] });
    await assert.rejects(cloudflareVisitsRange({ zoneId: "zone123", token: "cf-token", fromMs: NOW - DAY, toMs: NOW, fetch: errors, signal: signal() }), /Cloudflare GraphQL: invalid zone/);
    await assert.rejects(cloudflareVisitsRange({ zoneId: "zone123", token: undefined, fromMs: NOW - DAY, toMs: NOW, fetch: errors, signal: signal() }), /CF_ANALYTICS_TOKEN is not set/);
    await assert.rejects(cloudflareVisitsRange({ zoneId: undefined, token: "cf-token", fromMs: NOW - DAY, toMs: NOW, fetch: errors, signal: signal() }), /CF_ANALYTICS_ZONE_ID is not set/);
  });
});

// ─── directionallylocal.com: site funnel and AI referrals ───────────────────

describe("live dashboard: site funnel and AI referrals", () => {
  const siteFetch: Fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer stats-token");
    if (String(url) === "https://directionallylocal.com/api/funnel?days=28") {
      return Response.json({
        from: "2026-11-20",
        to: "2026-12-17",
        days: 28,
        byEvent: { page_view: 15, cta_click: 4, section_view: 0 },
        byName: {},
        pageViewsByPath: { "/": 10 },
        pageViewsByRef: { direct: 9, "google.com": 6, "x.com": 3 },
        rows: [],
      });
    }
    if (String(url) === "https://directionallylocal.com/api/ai-referrals?days=28") {
      return Response.json({ from: "2026-11-20", to: "2026-12-17", days: 28, total: 22, byAssistant: { chatgpt: 20, claude: 2 }, byDay: {}, byPath: {}, rows: [] });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  it("trims the site funnel to page views, referring sources and events", async () => {
    const data = await siteFunnel({ base: "https://directionallylocal.com", token: "stats-token", fetch: siteFetch, signal: signal() });
    assert.equal(data.pageViews, 15);
    assert.deepEqual(data.byRef, [
      { source: "direct", views: 9 },
      { source: "google.com", views: 6 },
      { source: "x.com", views: 3 },
    ]);
    assert.deepEqual(data.events, [
      { event: "page_view", count: 15 },
      { event: "cta_click", count: 4 },
    ]);
  });

  it("reads AI-assistant referrals by assistant", async () => {
    const data = await aiReferrals({ base: "https://directionallylocal.com", token: "stats-token", fetch: siteFetch, signal: signal() });
    assert.equal(data.total, 22);
    assert.deepEqual(data.byAssistant, [
      { assistant: "chatgpt", visits: 20 },
      { assistant: "claude", visits: 2 },
    ]);
  });

  it("turns a refused token or missing secret into an error", async () => {
    const notFound: Fetch = async () => new Response("Not found", { status: 404 });
    await assert.rejects(siteFunnel({ base: "https://directionallylocal.com", token: "bad", fetch: notFound, signal: signal() }), /site funnel HTTP 404/);
    await assert.rejects(aiReferrals({ base: "https://directionallylocal.com", token: undefined, fetch: notFound, signal: signal() }), /SITE_STATS_TOKEN is not set/);
  });
});

// ─── Access token checks ────────────────────────────────────────────────────

let signingKey: CryptoKey;
let publicJwk: Record<string, unknown>;

before(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  signingKey = pair.privateKey;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  publicJwk = { kty: "RSA", n: exported.n, e: exported.e, alg: "RS256", kid: "kid-1", use: "sig" };
});

async function signAccessToken(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "kid-1", typ: "JWT" }): Promise<string> {
  const head = base64urlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const payload = base64urlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(`${head}.${payload}`));
  return `${head}.${payload}.${base64urlEncode(new Uint8Array(signature))}`;
}

function accessClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const nowSec = Math.floor(NOW / 1000);
  return { iss: `https://${JWT_TEAM}`, aud: [JWT_AUD], exp: nowSec + 3600, iat: nowSec, email: VIEWER_EMAIL, type: "app", ...over };
}

const jwksFetch: Fetch = async (url) => {
  assert.equal(String(url), `https://${JWT_TEAM}/cdn-cgi/access/certs`);
  return Response.json({ keys: [publicJwk] });
};

describe("live dashboard: Cloudflare Access", () => {
  it("parses the allowlist and the team domain", () => {
    assert.deepEqual(allowedEmails(" Viewer@Example.com , other@example.com "), ["viewer@example.com", "other@example.com"]);
    assert.deepEqual(allowedEmails(undefined), []);
    assert.equal(accessTeamDomain("https://Live-Test.cloudflareaccess.com/"), "live-test.cloudflareaccess.com");
    assert.equal(accessTeamDomain(""), undefined);
    assert.equal(accessTeamDomain("not a domain"), undefined);
  });

  it("accepts a valid Access token and rejects bad ones", async () => {
    resetAccessKeyCache();
    const good = await signAccessToken(accessClaims());
    const claims = await verifyAccessToken(good, { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch);
    assert.equal(claims?.email, VIEWER_EMAIL);
    // Expired.
    assert.equal(await verifyAccessToken(await signAccessToken(accessClaims({ exp: Math.floor(NOW / 1000) - 3600 })), { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch), undefined);
    // Wrong audience.
    assert.equal(await verifyAccessToken(await signAccessToken(accessClaims({ aud: ["another-app"] })), { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch), undefined);
    // Wrong issuer.
    assert.equal(await verifyAccessToken(await signAccessToken(accessClaims({ iss: "https://evil.cloudflareaccess.com" })), { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch), undefined);
    // Not an app token.
    assert.equal(await verifyAccessToken(await signAccessToken(accessClaims({ type: "warp" })), { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch), undefined);
    // Tampered payload (signature no longer matches).
    const [head, , signature] = good.split(".");
    const tampered = `${head}.${base64urlEncode(new TextEncoder().encode(JSON.stringify(accessClaims({ email: "other@example.com" }))))}.${signature}`;
    assert.equal(await verifyAccessToken(tampered, { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch), undefined);
    // An unknown key id.
    assert.equal(await verifyAccessToken(await signAccessToken(accessClaims(), { alg: "RS256", kid: "kid-other" }), { teamDomain: JWT_TEAM, audience: JWT_AUD, nowMs: NOW }, jwksFetch), undefined);
  });

  it("checkAccess allows the allowed email only, and refuses without configuration", async () => {
    resetAccessKeyCache();
    const token = await signAccessToken(accessClaims());
    const env = (over: Record<string, string | undefined> = {}) =>
      ({ LIVE_DASHBOARD_EMAILS: VIEWER_EMAIL, CF_ACCESS_TEAM_DOMAIN: JWT_TEAM, CF_ACCESS_AUD: JWT_AUD, ...over }) as never;
    const req = (headers: Record<string, string>) => new Request("https://free.test/live", { headers });

    assert.deepEqual(await checkAccess({ request: req({ "cf-access-jwt-assertion": token, "cf-access-authenticated-user-email": VIEWER_EMAIL }), env: env(), fetch: jwksFetch, nowMs: NOW }), { ok: true, email: VIEWER_EMAIL });

    const noToken = (await checkAccess({ request: req({}), env: env(), fetch: jwksFetch, nowMs: NOW })) as { ok: boolean; status: number };
    assert.equal(noToken.status, 403);

    const otherEmail = await signAccessToken(accessClaims({ email: "someone@example.com" }));
    const notAllowed = (await checkAccess({ request: req({ "cf-access-jwt-assertion": otherEmail }), env: env(), fetch: jwksFetch, nowMs: NOW })) as { ok: boolean; status: number };
    assert.equal(notAllowed.status, 403);

    const mismatch = (await checkAccess({ request: req({ "cf-access-jwt-assertion": token, "cf-access-authenticated-user-email": "someone@example.com" }), env: env(), fetch: jwksFetch, nowMs: NOW })) as { ok: boolean; status: number };
    assert.equal(mismatch.status, 403);

    const unconfigured = (await checkAccess({ request: req({ "cf-access-jwt-assertion": token }), env: env({ CF_ACCESS_TEAM_DOMAIN: "" }), fetch: jwksFetch, nowMs: NOW })) as { ok: boolean; status: number };
    assert.equal(unconfigured.status, 503);

    // Without CF_ACCESS_AUD a token for another Access app on the team must not pass.
    const noAud = (await checkAccess({ request: req({ "cf-access-jwt-assertion": token }), env: env({ CF_ACCESS_AUD: "" }), fetch: jwksFetch, nowMs: NOW })) as { ok: boolean; status: number };
    assert.equal(noAud.status, 503);

    const emptyAllowlist = (await checkAccess({ request: req({ "cf-access-jwt-assertion": token }), env: env({ LIVE_DASHBOARD_EMAILS: "" }), fetch: jwksFetch, nowMs: NOW })) as { ok: boolean; status: number };
    assert.equal(emptyAllowlist.status, 403);
  });
});

// ─── End to end through the Worker ──────────────────────────────────────────

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function funnelEvent(db: DatabaseSync, id: string, at: number, event: string, account: number | null = null): void {
  db.prepare("INSERT INTO funnel_events (id, at, event, account, props) VALUES (?, ?, ?, ?, NULL)").run(id, at, event, account);
}

function person(db: DatabaseSync, id: number, login: string, at: number, firstTouch: string | null = null): void {
  db.prepare(
    "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, first_touch, last_touch, last_touch_at) VALUES (?, ?, 'active', ?, 'web', ?, ?, ?)",
  ).run(id, login, at, firstTouch, firstTouch, firstTouch === null ? null : at);
}

const touch = (campaign: string) => JSON.stringify({ source: "x", medium: "social", campaign, content: "", ref: "", path: "", at: NOW - DAY });

async function liveWorld(overrides: Record<string, string> = {}): Promise<{ service: Service; db: DatabaseSync; token: string }> {
  resetAccessKeyCache();
  const service = await createService({
    LIVE_DASHBOARD_EMAILS: VIEWER_EMAIL,
    CF_ACCESS_TEAM_DOMAIN: JWT_TEAM,
    CF_ACCESS_AUD: JWT_AUD,
    STRIPE_READ_KEY: "rk_test_live",
    CF_ANALYTICS_TOKEN: "cf-analytics-test",
    CF_ANALYTICS_ZONE_ID: "zone-test",
    SITE_STATS_TOKEN: "site-stats-test",
    SITE_BASE_URL: "https://directionallylocal.com",
    LIVE_DASHBOARD_EXCLUDE: `${EXCLUDED_ACCOUNT_ID},${EXCLUDED_LOGIN}`,
    ...overrides,
  });
  service.clock.now = NOW;
  const db = dbOf(service);
  const token = await signAccessToken(accessClaims());
  return { service, db, token };
}

/** Stubs for every outbound source: Stripe, Cloudflare Access certs, Cloudflare GraphQL, the site API. */
function stubSources(service: Service, options: { stripe?: "ok" | "down" } = {}): { stripeCalls: Array<{ path: string; method: string; body: string }>; externalUrls: string[] } {
  const stripeCalls: Array<{ path: string; method: string; body: string }> = [];
  const externalUrls: string[] = [];
  const mode = options.stripe ?? "ok";
  service.setStripe((path, _form, method, rawBody) => {
    stripeCalls.push({ path, method, body: rawBody });
    // The Metrics API answers with a different number (and keeps scheduled cancellations in
    // MRR); the page must still use our subscription rule and never call this endpoint.
    if (path === "/v2/data/analytics/metric_query" && method === "POST") {
      return Response.json({ data: [{ timestamp: "2026-12-17T00:00:00Z", dimensions: {}, results: [{ name: "revenue.mrr", currency: "usd", value: 56900 }] }] });
    }
    if (path === "/v1/subscriptions" && method === "GET") {
      if (mode === "down") return Response.json({ error: { message: "down" } }, { status: 500 });
      return Response.json({
        data: [
          sub({ id: "sub_renewing" }),
          withPrice(
            { type: "recurring", currency: "usd", unit_amount: 6000, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } },
            1,
            { id: "sub_far_cancel", cancel_at: PERIOD_END_S + 31 * 86_400 },
          ),
          sub({ id: "sub_ending", cancel_at: PERIOD_END_S }),
        ],
        has_more: false,
      });
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  });
  service.setExternalFetch((url) => {
    externalUrls.push(url);
    if (url === `https://${JWT_TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [publicJwk] });
    if (url === "https://api.cloudflare.com/client/v4/graphql") {
      return Response.json({
        data: {
          viewer: {
            zones: [
              {
                range: [{ count: 10, dimensions: { userAgentBrowser: "Chrome" } }],
              },
            ],
          },
        },
      });
    }
    const funnelMatch = /^https:\/\/directionallylocal\.com\/api\/funnel\?days=(\d+)$/.exec(url);
    if (funnelMatch) {
      const days = Number(funnelMatch[1]);
      return Response.json({ from: "2026-11-20", to: "2026-12-17", days, byEvent: { page_view: 15, cta_click: 4 }, byName: {}, pageViewsByPath: {}, pageViewsByRef: { direct: 9, "google.com": 6 }, rows: [] });
    }
    const aiMatch = /^https:\/\/directionallylocal\.com\/api\/ai-referrals\?days=(\d+)$/.exec(url);
    if (aiMatch) {
      const days = Number(aiMatch[1]);
      return Response.json({ from: "2026-11-20", to: "2026-12-17", days, total: 22, byAssistant: { chatgpt: 20, claude: 2 }, byDay: {}, byPath: {}, rows: [] });
    }
    throw new Error(`unexpected external fetch ${url}`);
  });
  return { stripeCalls, externalUrls };
}

function daily(db: DatabaseSync, day: number, githubId: number, opts: { requests?: number; errors?: number; isAdmin?: number } = {}): void {
  db.prepare(
    "INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, ?)",
  ).run(day, githubId, opts.isAdmin ?? 0, opts.requests ?? 1, opts.errors ?? 0);
}

function personWithStatus(db: DatabaseSync, id: number, login: string, status: string, at: number): void {
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (?, ?, ?, ?, 'web')").run(id, login, status, at);
}

function seed(service: Service, db: DatabaseSync): void {
  // Funnel today: two install reports (one anonymous), sign-ups: one normal account, one admin
  // account, one internal_accounts account, one explicitly excluded account, one excluded login
  // and one blocked account; first request and paid by the normal account.
  db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (4242, 'test-internal', ?, 1)").run(NOW - 10 * DAY);
  funnelEvent(db, "install-1", NOW - 3_600_000, "install_finished");
  funnelEvent(db, "install-2", NOW - 1_800_000, "install_finished");
  funnelEvent(db, "signup-555", NOW - 1_000_000, "account_created", 555);
  funnelEvent(db, "signup-admin", NOW - 1_000_000, "account_created", ADMIN_ID);
  funnelEvent(db, "signup-internal", NOW - 1_000_000, "account_created", 4242);
  funnelEvent(db, "signup-excluded", NOW - 1_000_000, "account_created", EXCLUDED_ACCOUNT);
  funnelEvent(db, "first-555", NOW - 900_000, "first_request", 555);
  funnelEvent(db, "paid-555", NOW - 800_000, "paid", 555);
  // Referrals: two ok sign-ups on "alpha" (one paid), one on "beta", one blocked.
  person(db, 601, "alice", NOW - DAY, touch("partner-a"));
  person(db, 602, "bob", NOW - DAY);
  person(db, 603, "carol", NOW - DAY, touch("partner-b"));
  person(db, 604, "blocked-user", NOW - DAY);
  db.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (601, 999, 'alpha', ?, 'ok')").run(NOW - DAY);
  db.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (602, 999, 'alpha', ?, 'ok')").run(NOW - DAY);
  db.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (603, 999, 'beta', ?, 'ok')").run(NOW - DAY);
  db.prepare("INSERT INTO referrals (referred_id, referrer_id, code, at, outcome) VALUES (604, 999, 'beta', ?, 'self')").run(NOW - DAY);
  db.prepare("INSERT INTO payments (id, github_id, kind, amount_cents, at) VALUES ('pay-601', 601, 'pro', 2000, ?)").run(NOW - DAY);
  // Attribution: 601 arrived on partner-a and paid today.
  db.prepare("INSERT INTO paid_checkouts (session_id, plan, paid_at, claimed_by, trial) VALUES ('cs_test_a', 'plus', ?, 601, 0)").run(NOW - 3_600_000);
  // A person with the excluded login and a blocked person are left out of every count.
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (777, ?, 'active', ?, 'web')").run(EXCLUDED_LOGIN, NOW - 1_000_000);
  funnelEvent(db, "signup-excluded-login", NOW - 1_000_000, "account_created", 777);
  db.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via) VALUES (778, 'blocked-signup', 'blocked', ?, 'web')").run(NOW - 1_000_000);
  funnelEvent(db, "signup-blocked", NOW - 1_000_000, "account_created", 778);
}

/** Retention seed: three sign-up weeks, activity across them, and excluded accounts. */
function seedRetention(db: DatabaseSync): void {
  const dayOf = (ms: number) => Math.floor(ms / DAY);
  const at = (month: number, day: number) => Date.UTC(2026, month - 1, day);
  // Cohort A: sign-up week 2026-11-30 (Mon). Four counted people.
  person(db, 101, "ret-a1", at(12, 1));
  person(db, 102, "ret-a2", at(12, 2));
  person(db, 103, "ret-a3", at(12, 3));
  person(db, 104, "ret-a4", at(12, 4));
  // Excluded from cohort A: blocked, internal, and admin activity.
  personWithStatus(db, 105, "ret-blocked", "blocked", at(12, 1));
  person(db, 106, "ret-internal", at(12, 1));
  db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (106, 'ret-internal', ?, 1)").run(NOW - 10 * DAY);
  // Cohort B: sign-up week 2026-12-07. Two counted people.
  person(db, 201, "ret-b1", at(12, 8));
  person(db, 202, "ret-b2", at(12, 9));
  // Cohort C: sign-up week 2026-12-14. One counted person.
  person(db, 301, "ret-c1", at(12, 15));

  // History starts 2026-11-18, before the default 28d range's first UTC day (2026-11-19).
  daily(db, dayOf(at(11, 18)), 101);
  // Cohort A week 0: 101 (12-01), 102 (12-02) -> 2 of 4.
  daily(db, dayOf(at(12, 1)), 101);
  daily(db, dayOf(at(12, 2)), 102);
  // Cohort A week 1: 101 (12-08), 103 (12-09), 104 (12-10) -> 3 of 4.
  daily(db, dayOf(at(12, 8)), 101);
  daily(db, dayOf(at(12, 9)), 103);
  daily(db, dayOf(at(12, 10)), 104);
  // Cohort B week 0: 201 (12-08) -> 1 of 2.
  daily(db, dayOf(at(12, 8)), 201);
  // Latest day 2026-12-17: 101, 102, 104 active -> DAU 3; 103 on 12-16 -> WAU 4;
  // 201 on 12-08 -> MAU 5.
  daily(db, dayOf(at(12, 16)), 103);
  daily(db, dayOf(at(12, 17)), 101);
  daily(db, dayOf(at(12, 17)), 102);
  daily(db, dayOf(at(12, 17)), 104);
  // Excluded activity on the latest day must not count.
  daily(db, dayOf(at(12, 17)), 105);
  daily(db, dayOf(at(12, 17)), 106);
  daily(db, dayOf(at(12, 17)), 107, { isAdmin: 1 });
}

/** Token burn / Cache seed: two external accounts across three days plus every excluded kind. */
function seedBurn(db: DatabaseSync): void {
  const dayOf = (ms: number) => Math.floor(ms / DAY);
  const at = (month: number, day: number) => Date.UTC(2026, month - 1, day);
  const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
  const KIMI = "moonshotai/kimi-k3.1-pro";
  const burn = (
    dayMs: number,
    githubId: number,
    opts: { isAdmin?: number; model: string; provider: string; requests: number; prompt: number; cached: number; completion: number },
  ) => {
    db.prepare(
      "INSERT INTO burn_daily (day, github_id, is_admin, model, provider, requests, prompt_tokens, cached_tokens, completion_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    ).run(dayOf(dayMs), githubId, opts.isAdmin ?? 0, opts.model, opts.provider, opts.requests, opts.prompt, opts.cached, opts.completion);
  };
  person(db, 501, "burn-deepseek", at(12, 1));
  person(db, 502, "burn-kimi", at(12, 1));
  // Counted rows: 501 DeepSeek on Open Relay, 502 Kimi on DeepInfra.
  burn(at(12, 10), 501, { model: DEEPSEEK, provider: "openrelay", requests: 2, prompt: 1000, cached: 400, completion: 100 });
  burn(at(12, 10), 502, { model: KIMI, provider: "deepinfra", requests: 1, prompt: 500, cached: 100, completion: 50 });
  burn(at(12, 15), 501, { model: DEEPSEEK, provider: "openrelay", requests: 1, prompt: 300, cached: 0, completion: 30 });
  burn(at(12, 16), 501, { model: DEEPSEEK, provider: "openrelay", requests: 3, prompt: 2000, cached: 1500, completion: 200 });
  burn(at(12, 16), 502, { model: KIMI, provider: "deepinfra", requests: 1, prompt: 100, cached: 50, completion: 10 });
  // Excluded rows: admin, internal_accounts, blocked person, excluded account id, excluded login.
  const excluded = { model: "gpt-6-astra", provider: "openai", requests: 5, prompt: 5000, cached: 1000, completion: 500 };
  burn(at(12, 10), ADMIN_ID, { ...excluded, isAdmin: 1 });
  db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (4343, 'burn-internal', ?, 1)").run(NOW - 10 * DAY);
  burn(at(12, 10), 4343, excluded);
  personWithStatus(db, 905, "burn-blocked", "blocked", at(12, 1));
  burn(at(12, 10), 905, excluded);
  burn(at(12, 10), EXCLUDED_ACCOUNT, excluded);
  person(db, 903, EXCLUDED_LOGIN, at(12, 1));
  burn(at(12, 10), 903, excluded);
}

describe("live dashboard: GET /live through the Worker", () => {
  it("renders the Acquisition tab with tabs, range controls, growth chart and range-aware tiles", async () => {
    const { service, db, token } = await liveWorld();
    seed(service, db);
    const { stripeCalls } = stubSources(service);
    const response = await service.request("GET", "/live", { headers: { "cf-access-jwt-assertion": token, "cf-access-authenticated-user-email": VIEWER_EMAIL } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const body = await response.text();

    // Tabs: Acquisition is active; all five tabs are linked.
    assert.match(body, /<a class="tab active"[^>]*aria-current="page">Acquisition<\/a>/);
    for (const tab of ["retention", "monetization", "token-burn", "cache"]) {
      assert.match(body, new RegExp(`tab=${tab}`));
    }
    // Range presets and the custom form.
    for (const preset of ["7d", "28d", "90d", "all"]) {
      assert.match(body, new RegExp(`range=${preset}`));
    }
    assert.match(body, /name="from" value="2026-11-20"/);
    assert.match(body, /name="to" value="2026-12-17"/);
    assert.match(body, /2026-11-20 to 2026-12-17 SGT · 28 days/);
    assert.match(body, /UTC day \/ Mon–Sun UTC week/);

    // Growth tile: inline SVG bars, big total, Day|Week toggle with week link carrying bucket=week.
    assert.match(body, /<svg /);
    assert.match(body, /<svg viewBox="0 0 360 190"/);
    assert.match(body, /class="bar"/);
    assert.match(body, /<b class="big">1<\/b>/);
    assert.match(body, /bucket=week/);
    assert.match(body, /Sign-up growth/);

    // Funnel tile: single selected-range column, visits (Cloudflare) and install reports (anonymous) as context,
    // then sign-ups → first request → paid as distinct-account steps.
    // Sign-ups is 1: the admin, internal_accounts, excluded, excluded-login and blocked accounts drop out.
    assert.match(body, /<td class="l">Site visits<\/td><td><b>10<\/b><\/td>/);
    assert.match(body, /<td class="l">Install reports \(anonymous\)<\/td><td><b>2<\/b><\/td>/);
    assert.match(body, /<td class="l">Sign-ups<\/td><td><b>1<\/b><\/td>/);
    assert.match(body, /<td class="l">First request<\/td><td><b>1<\/b><span class="conv">100\.0% of sign-ups<\/span><\/td>/);
    assert.match(body, /<td class="l">Paid<\/td><td><b>1<\/b><span class="conv">100\.0% of first request<\/span><\/td>/);
    assert.doesNotMatch(body, /of installs/i);
    assert.doesNotMatch(body, /of site visits/i);
    assert.match(body, /not tied to accounts and not a prerequisite for sign-ups/);

    // Referrals tile: alpha sign-ups 2 and paid 1; the blocked row is left out; beta has 1 sign-up.
    assert.match(body, /<code>alpha<\/code><\/td><td>2<\/td><td>1<\/td>/);
    assert.match(body, /<code>beta<\/code><\/td><td>1<\/td><td>0<\/td>/);

    // Attribution tile: partner-a and partner-b from first-touch tags, paid subs at list price.
    assert.match(body, /<code>partner-a<\/code><\/td><td>0<\/td><td>1<\/td><td>1<\/td><td>\$20\.00<\/td>/);
    assert.match(body, /<code>partner-b<\/code><\/td><td>0<\/td><td>1<\/td><td>0<\/td><td>\$0\.00<\/td>/);
    // 602 and 604 carry no campaign tag: two unknown sign-ups; the excluded login (777) is left out.
    assert.match(body, /\(no campaign tag\)<\/span><\/td><td>–<\/td><td>2<\/td><td>0<\/td>/);

    // How they found us tile: the same two untagged sign-ups, neither with a clue.
    assert.match(body, /id="tile-foundUs"/);
    assert.match(body, /0 of 2 sign-ups with no tag/);

    // Site funnel and AI referrals tiles.
    assert.match(body, /<b class="big">15<\/b>/);
    assert.match(body, /<td class="l">google\.com<\/td><td>6<\/td>/);
    assert.match(body, /<td class="l">chatgpt<\/td><td>20<\/td>/);

    // Each tile has a fetched-at line (12:00 UTC = 20:00:00 SGT), and the page shows the signed-in email.
    assert.match(body, /fetched 2026-12-17 20:00:00 SGT/);
    assert.match(body, /viewer@example\.com/);
    // Acquisition does not fetch Stripe.
    assert.equal(stripeCalls.length, 0);
  });

  it("renders the Monetization tab with MRR, paid customers, referrals and attribution, and no growth chart", async () => {
    const { service, db, token } = await liveWorld();
    seed(service, db);
    const { stripeCalls } = stubSources(service);
    const response = await service.request("GET", "/live?tab=monetization", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /<a class="tab active"[^>]*aria-current="page">Monetization<\/a>/);
    // MRR tile: the subscription rule ($20 renewing + $60 with a far cancel date), not the
    // Metrics API's number, even though the stub would answer 56900.
    assert.match(body, /Stripe · active subscriptions/);
    assert.match(body, /<b class="big">\$80\.00<\/b>/);
    assert.match(body, /2 renewing of 3 active/);
    assert.match(body, /active 3 · renewing 2 · ending at next period boundary 1/);
    assert.doesNotMatch(body, /\$569\.00/);
    assert.match(body, /Paid customers/);
    assert.match(body, /<b class="big">1<\/b>/);
    assert.match(body, /paid accounts in range/);
    assert.match(body, /<code>alpha<\/code><\/td><td>2<\/td><td>1<\/td>/);
    assert.match(body, /<code>beta<\/code><\/td><td>1<\/td><td>0<\/td>/);
    assert.doesNotMatch(body, /id="tile-growth"/);
    assert.doesNotMatch(body, /Sign-up growth/);
    assert.ok(stripeCalls.some((call) => call.path === "/v1/subscriptions"));
    assert.ok(stripeCalls.every((call) => call.path === "/v1/subscriptions"));
  });

  it("renders the Token burn and Cache tabs as real tiles without fetching any external source", async () => {
    const { service, db, token } = await liveWorld();
    seedBurn(db);
    const { stripeCalls, externalUrls } = stubSources(service);
    const headers = { "cf-access-jwt-assertion": token };
    // Warm the Access signing-key cache so the requests below make no outbound fetch at all.
    const warm = await service.request("GET", "/live?tab=cache", { headers });
    assert.equal(warm.status, 200);
    externalUrls.length = 0;

    const cache = await service.request("GET", "/live?tab=cache", { headers });
    assert.equal(cache.status, 200);
    const cacheBody = await cache.text();
    assert.match(cacheBody, /<section id="tile-cache">/);
    assert.match(cacheBody, /<h2>Cache<\/h2>/);
    assert.doesNotMatch(cacheBody, /coming in the next slice/);
    assert.doesNotMatch(cacheBody, /ENG-739/);

    const tokenBurn = await service.request("GET", "/live?tab=token-burn", { headers });
    assert.equal(tokenBurn.status, 200);
    const tokenBurnBody = await tokenBurn.text();
    assert.match(tokenBurnBody, /<section id="tile-burn">/);
    assert.match(tokenBurnBody, /<h2>Token burn<\/h2>/);
    assert.doesNotMatch(tokenBurnBody, /coming in the next slice/);
    assert.doesNotMatch(tokenBurnBody, /ENG-739/);

    assert.equal(stripeCalls.length, 0);
    assert.deepEqual(externalUrls, []);

    const unknown = await service.request("GET", "/live?tab=zzz", { headers });
    assert.equal(unknown.status, 200);
    const unknownBody = await unknown.text();
    assert.match(unknownBody, /<a class="tab active"[^>]*aria-current="page">Acquisition<\/a>/);
    assert.match(unknownBody, /Sign-up growth/);
  });

  it("honours range presets, custom dates and invalid-date fallbacks", async () => {
    const { service, db, token } = await liveWorld();
    seed(service, db);
    // An old sign-up outside 28 days but inside 90 days.
    funnelEvent(db, "signup-556", NOW - 60 * DAY, "account_created", 556);
    const { externalUrls } = stubSources(service);
    const headers = { "cf-access-jwt-assertion": token };
    const signUps = (body: string) => {
      const match = /<td class="l">Sign-ups<\/td><td><b>(\d+)<\/b>/.exec(body);
      assert.ok(match, "Sign-ups row present");
      return Number(match[1]);
    };

    const def = await (await service.request("GET", "/live", { headers })).text();
    assert.equal(signUps(def), 1);

    const d90 = await (await service.request("GET", "/live?range=90d", { headers })).text();
    assert.equal(signUps(d90), 2);

    const all = await (await service.request("GET", "/live?range=all", { headers })).text();
    assert.equal(signUps(all), 2);

    const custom = await (await service.request("GET", "/live?from=2026-12-14&to=2026-12-16", { headers })).text();
    assert.equal(signUps(custom), 0);
    assert.match(custom, /2026-12-14 to 2026-12-16 SGT · 3 days/);

    const bad = await (await service.request("GET", "/live?from=oops&to=2026-12-10", { headers })).text();
    assert.match(bad, /Enter both dates as YYYY-MM-DD, showing the last 28 days\./);
    assert.match(bad, /2026-11-20 to 2026-12-17 SGT · 28 days/);

    const reversed = await (await service.request("GET", "/live?from=2026-12-12&to=2026-12-10", { headers })).text();
    assert.match(reversed, /From is after To, showing the last 28 days\./);

    // A to-date with no next day (9999-12-31) and an over-cap custom range both fall back to 28d, not 500.
    const rollover = await service.request("GET", "/live?from=2026-12-01&to=9999-12-31", { headers });
    assert.equal(rollover.status, 200);
    const rolloverBody = await rollover.text();
    assert.match(rolloverBody, /Enter both dates as YYYY-MM-DD, showing the last 28 days\./);
    assert.match(rolloverBody, /2026-11-20 to 2026-12-17 SGT · 28 days/);
    const ancient = await service.request("GET", "/live?from=1970-01-01&to=2026-12-17", { headers });
    assert.equal(ancient.status, 200);
    const ancientBody = await ancient.text();
    assert.match(ancientBody, /Ranges are limited to 366 days, showing the last 28 days\./);
    assert.match(ancientBody, /2026-11-20 to 2026-12-17 SGT · 28 days/);

    const d7 = await (await service.request("GET", "/live?range=7d", { headers })).text();
    assert.match(d7, /2026-12-11 to 2026-12-17 SGT · 7 days/);
    assert.ok(externalUrls.some((url) => url === "https://directionallylocal.com/api/funnel?days=7"));
    assert.ok(externalUrls.some((url) => url === "https://directionallylocal.com/api/ai-referrals?days=7"));
  });

  it("keeps the tab and range in the Refresh form", async () => {
    const { service, db, token } = await liveWorld();
    seed(service, db);
    stubSources(service);
    const response = await service.request("GET", "/live?tab=monetization&from=2026-12-01&to=2026-12-10", {
      headers: { "cf-access-jwt-assertion": token },
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /<input type="hidden" name="tab" value="monetization">/);
    assert.match(body, /<input type="hidden" name="from" value="2026-12-01">/);
    assert.match(body, /<input type="hidden" name="to" value="2026-12-10">/);
  });

  it("renders the week bucket with the Week toggle active and week table header", async () => {
    const { service, db, token } = await liveWorld();
    seed(service, db);
    stubSources(service);
    const response = await service.request("GET", "/live?tab=acquisition&bucket=week", {
      headers: { "cf-access-jwt-assertion": token },
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /<a class="chip active"[^>]*aria-current="true">Week<\/a>/);
    assert.match(body, /Week starting \(UTC\)/);
  });

  it("keeps a failing source to its own tile", async () => {
    const { service, db, token } = await liveWorld();
    seed(service, db);
    stubSources(service, { stripe: "down" });
    const response = await service.request("GET", "/live?tab=monetization", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /Source error: Error: Stripe subscriptions HTTP 500: down/);
    assert.match(body, /<b class="big">1<\/b>/);
    assert.match(body, /<code>alpha<\/code><\/td><td>2<\/td><td>1<\/td>/);
  });

  it("serves no numbers without a valid Access token or configuration", async () => {
    const { service, db } = await liveWorld();
    seed(service, db);
    stubSources(service);
    const noToken = await service.request("GET", "/live", {});
    assert.equal(noToken.status, 403);
    const noTokenBody = await noToken.text();
    assert.match(noTokenBody, /Sign in through Cloudflare Access/);
    assert.doesNotMatch(noTokenBody, /\$80\.00|\$20\.00/);

    const unconfigured = await liveWorld({ CF_ACCESS_TEAM_DOMAIN: "" });
    stubSources(unconfigured.service);
    const token = await signAccessToken(accessClaims());
    const response = await unconfigured.service.request("GET", "/live", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 503);
    assert.match(await response.text(), /Access isn&#39;t configured/);

    const noAud = await liveWorld({ CF_ACCESS_AUD: "" });
    stubSources(noAud.service);
    const audResponse = await noAud.service.request("GET", "/live", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(audResponse.status, 503);
    assert.match(await audResponse.text(), /Access isn&#39;t configured/);
  });

  it("parses the exclusion list from env: acct_ ids, numbers and logins", () => {
    const out = liveExclusions({ adminGithubIds: new Set([1]) }, "acct_9ix, 42, ExcludedLogin, acct_notbase36-ish");
    assert.deepEqual([...out.excludeAccounts].sort(), [1, 42, EXCLUDED_ACCOUNT].sort());
    assert.deepEqual([...out.excludeLogins].sort(), ["acct_notbase36-ish", "excludedlogin"].sort());
    // No secret and no admin ids: no extra exclusions.
    const empty = liveExclusions({ adminGithubIds: new Set([5]) }, undefined);
    assert.deepEqual(empty, { excludeAccounts: [5], excludeLogins: [] });
  });
});

describe("live dashboard: Retention tab through the Worker", () => {
  it("renders the Active users and Cohort retention tiles with charts, heatmap and tables", async () => {
    const { service, db, token } = await liveWorld();
    seedRetention(db);
    const { stripeCalls, externalUrls } = stubSources(service);
    const headers = { "cf-access-jwt-assertion": token, "cf-access-authenticated-user-email": VIEWER_EMAIL };
    // Warm the Access signing-key cache so the retention request itself makes no outbound fetch.
    const warm = await service.request("GET", "/live?tab=cache", { headers });
    assert.equal(warm.status, 200);
    externalUrls.length = 0;

    const response = await service.request("GET", "/live?tab=retention", { headers });
    assert.equal(response.status, 200);
    const body = await response.text();

    assert.match(body, /<a class="tab active"[^>]*aria-current="page">Retention<\/a>/);
    assert.match(body, /<section id="tile-activity">/);
    assert.match(body, /<section id="tile-cohorts">/);
    assert.match(body, /<h2>Active users<\/h2>/);
    assert.match(body, /<h2>Cohort retention<\/h2>/);
    assert.match(body, /2026-11-20 to 2026-12-17 SGT/);
    assert.doesNotMatch(body, /coming in the next slice/);
    assert.doesNotMatch(body, /ENG-738/);

    // Latest stat tiles: DAU 3, WAU 4, MAU 5, DAU/MAU 60.0%, labelled with the latest UTC day.
    assert.match(body, /<span class="label">Latest DAU<\/span><span class="value">3<\/span><span class="caption">2026-12-17 UTC<\/span>/);
    assert.match(body, /<span class="label">Latest WAU<\/span><span class="value">4<\/span><span class="caption">2026-12-17 UTC<\/span>/);
    assert.match(body, /<span class="label">Latest MAU<\/span><span class="value">5<\/span><span class="caption">2026-12-17 UTC<\/span>/);
    assert.match(body, /<span class="label">DAU \/ MAU<\/span><span class="value">60\.0%<\/span><span class="caption">2026-12-17 UTC<\/span>/);

    // Line chart with three series and the legend wording.
    assert.match(body, /<svg viewBox="0 0 360 190" role="img" aria-label="Active users per UTC day: DAU, WAU and MAU"/);
    assert.match(body, /class="line line-dau"/);
    assert.match(body, /class="line line-wau"/);
    assert.match(body, /class="line line-mau"/);
    assert.match(body, /DAU — active that day/);
    assert.match(body, /WAU — active in the trailing 7 days including that day/);
    assert.match(body, /MAU — active in the trailing 30 days including that day/);

    // Activity table view: 29 UTC days in the default 28d SGT range, latest row 2026-12-17.
    assert.match(body, /<th class="l">UTC day<\/th><th>DAU<\/th><th>WAU<\/th><th>MAU<\/th>/);
    assert.match(body, /<tr><td class="l">2026-12-17<\/td><td>3<\/td><td>4<\/td><td>5<\/td><\/tr>/);
    const activityRows = body.match(/<tr><td class="l">2026-\d\d-\d\d<\/td><td>\d+<\/td><td>\d+<\/td><td>\d+<\/td><\/tr>/g) ?? [];
    assert.equal(activityRows.length, 29);
    assert.doesNotMatch(body, /Activity history starts/);

    // Heatmap: cohort rows, percentages with level classes and titles, – for incomplete weeks.
    assert.match(body, /<table class="heat">/);
    assert.match(body, /<th class="l">Sign-up week \(Mon UTC\)<\/th><th>Size<\/th><th>W0<\/th><th>W1<\/th>/);
    assert.match(body, /<tr><td class="l">2026-11-30<\/td><td>4<\/td><td class="cell lv2" title="2 of 4">50%<\/td><td class="cell lv3" title="3 of 4">75%<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">2026-12-07<\/td><td>2<\/td><td class="cell lv2" title="1 of 2">50%<\/td><td class="cell na">–<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">2026-12-14<\/td><td>1<\/td><td class="cell na">–<\/td><td class="cell na">–<\/td><\/tr>/);

    // Average retention curve and its table view.
    assert.match(body, /Average retention curve/);
    assert.match(body, /class="line line-avg"/);
    assert.match(body, /<th class="l">Week<\/th><th>Average retention<\/th><th>Cohorts counted<\/th>/);
    assert.match(body, /<tr><td class="l">W0<\/td><td>50\.0%<\/td><td>2<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">W1<\/td><td>75\.0%<\/td><td>1<\/td><\/tr>/);

    // Notes.
    assert.match(body, /Source: person_daily; active day = at least 1 non-error request that UTC day; distinct accounts; blocked, internal and admin accounts excluded\./);
    assert.match(body, /Weekly cohorts by sign-up week \(people\.admitted_at, Mon–Sun UTC\); week 0 is the sign-up week\./);

    // Retention reads only the Directory: no Stripe and no external data fetch.
    assert.equal(stripeCalls.length, 0);
    assert.deepEqual(externalUrls, []);
  });

  it("applies the selected range to activity days and cohort rows", async () => {
    const { service, db, token } = await liveWorld();
    seedRetention(db);
    stubSources(service);
    const headers = { "cf-access-jwt-assertion": token };

    const d7 = await (await service.request("GET", "/live?tab=retention&range=7d", { headers })).text();
    assert.match(d7, /2026-12-11 to 2026-12-17 SGT/);
    const rows7 = d7.match(/<tr><td class="l">2026-\d\d-\d\d<\/td><td>\d+<\/td><td>\d+<\/td><td>\d+<\/td><\/tr>/g) ?? [];
    assert.equal(rows7.length, 8);
    assert.match(d7, /<tr><td class="l">2026-12-10<\/td>/);
    assert.doesNotMatch(d7, /<tr><td class="l">2026-11-20<\/td>/);

    const custom = await (await service.request("GET", "/live?tab=retention&from=2026-12-07&to=2026-12-17", { headers })).text();
    assert.match(custom, /2026-12-07 to 2026-12-17 SGT/);
    // Only sign-up weeks in the range: 2026-12-07 and 2026-12-14, not 2026-11-30.
    assert.match(custom, /<tr><td class="l">2026-12-07<\/td><td>2<\/td>/);
    assert.match(custom, /<tr><td class="l">2026-12-14<\/td><td>1<\/td>/);
    assert.doesNotMatch(custom, /<tr><td class="l">2026-11-30<\/td>/);
    // One completed week and one partial week: a single W0 column.
    assert.match(custom, /<th>W0<\/th>/);
    assert.doesNotMatch(custom, /<th>W1<\/th>/);
  });

  it("shows the history note when activity history starts after the range start", async () => {
    const { service, db, token } = await liveWorld();
    const dayOf = (ms: number) => Math.floor(ms / DAY);
    person(db, 101, "late-a", Date.UTC(2026, 11, 10));
    daily(db, dayOf(Date.UTC(2026, 11, 10)), 101);
    stubSources(service);
    const response = await service.request("GET", "/live?tab=retention", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /Activity history starts 2026-12-10 \(UTC\); days before then have no data\./);
    // Points start at historyStart, not at the range's first UTC day.
    assert.match(body, /<tr><td class="l">2026-12-10<\/td>/);
    assert.doesNotMatch(body, /<tr><td class="l">2026-11-19<\/td>/);
  });

  it("shows empty states when there is no activity or no sign-ups", async () => {
    const { service, token } = await liveWorld();
    stubSources(service);
    const response = await service.request("GET", "/live?tab=retention", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /No activity recorded yet\./);
    assert.match(body, /No sign-ups in the selected range\./);
    assert.match(body, /Source: person_daily/);
    assert.match(body, /Weekly cohorts by sign-up week/);
  });

  it("keeps the Retention tab fail-closed without a valid Access token", async () => {
    const { service, db } = await liveWorld();
    seedRetention(db);
    stubSources(service);
    const noToken = await service.request("GET", "/live?tab=retention", {});
    assert.equal(noToken.status, 403);
    const body = await noToken.text();
    assert.match(body, /Sign in through Cloudflare Access/);
    assert.doesNotMatch(body, /Active users|Cohort retention|Latest DAU/);
  });
});

describe("live dashboard: Token burn and Cache tabs through the Worker", () => {
  it("renders the Token burn tab with totals, charts, model/provider breakdowns and exclusions", async () => {
    const { service, db, token } = await liveWorld();
    seedBurn(db);
    const { stripeCalls, externalUrls } = stubSources(service);
    const headers = { "cf-access-jwt-assertion": token, "cf-access-authenticated-user-email": VIEWER_EMAIL };
    const warm = await service.request("GET", "/live?tab=cache", { headers });
    assert.equal(warm.status, 200);
    externalUrls.length = 0;

    const response = await service.request("GET", "/live?tab=token-burn", { headers });
    assert.equal(response.status, 200);
    const body = await response.text();

    assert.match(body, /<a class="tab active"[^>]*aria-current="page">Token burn<\/a>/);
    assert.match(body, /<section id="tile-burn">/);
    assert.match(body, /<h2>Token burn<\/h2>/);
    assert.match(body, /2026-11-20 to 2026-12-17 SGT/);
    assert.doesNotMatch(body, /coming in the next slice/);

    // Totals: 8 requests, 3,900 prompt + 390 completion = 4,290 real tokens; fresh 1,850, cached 2,050.
    assert.match(body, /<span class="label">Real tokens<\/span><span class="value">4,290<\/span>/);
    assert.match(body, /<span class="label">Fresh input<\/span><span class="value">1,850<\/span>/);
    assert.match(body, /<span class="label">Cached input<\/span><span class="value">2,050<\/span>/);
    assert.match(body, /<span class="label">Output<\/span><span class="value">390<\/span>/);
    assert.match(body, /8 requests in range/);

    // Tokens over time: stacked chart by kind and its table view.
    assert.match(body, /Tokens over time/);
    assert.match(body, /class="seg seg-fresh"/);
    assert.match(body, /class="seg seg-cached"/);
    assert.match(body, /class="seg seg-output"/);
    assert.match(body, /<th class="l">UTC day<\/th><th>Fresh input<\/th><th>Cached input<\/th><th>Output<\/th><th>Real tokens<\/th><th>Requests<\/th>/);
    assert.match(body, /<tr><td class="l">2026-12-10<\/td><td>1,000<\/td><td>500<\/td><td>150<\/td><td>1,650<\/td><td>3<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">2026-12-16<\/td><td>550<\/td><td>1,550<\/td><td>210<\/td><td>2,310<\/td><td>4<\/td><\/tr>/);

    // By model: DeepSeek V4.1 Flash 1214 3,630 (84.6%), Kimi K3.1 Pro 660 (15.4%); excluded admin model absent.
    assert.match(body, /By model/);
    assert.match(body, /DeepSeek V4\.1 Flash 1214/);
    assert.match(body, /Kimi K3\.1 Pro/);
    assert.match(body, /<tr><td class="l">DeepSeek V4\.1 Flash 1214<\/td><td>6<\/td><td>3,630<\/td><td>1,400<\/td><td>1,900<\/td><td>330<\/td><td>84\.6%<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">Kimi K3\.1 Pro<\/td><td>2<\/td><td>660<\/td><td>450<\/td><td>150<\/td><td>60<\/td><td>15\.4%<\/td><\/tr>/);
    assert.doesNotMatch(body, /GPT-6 Astra/);
    assert.doesNotMatch(body, /OpenAI/);

    // By provider: Open Relay and DeepInfra.
    assert.match(body, /By provider/);
    assert.match(body, /<tr><td class="l">Open Relay<\/td><td>6<\/td><td>3,630<\/td><td>1,400<\/td><td>1,900<\/td><td>330<\/td><td>84\.6%<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">DeepInfra<\/td><td>2<\/td><td>660<\/td><td>450<\/td><td>150<\/td><td>60<\/td><td>15\.4%<\/td><\/tr>/);

    // History note and source note.
    assert.match(body, /Per-account token data starts 2026-12-10 \(UTC\); earlier days have no data\./);
    assert.match(body, /Real tokens = prompt \+ completion tokens \(cached input counted at full 1x, as on \/pricing\)\./);

    assert.equal(stripeCalls.length, 0);
    assert.deepEqual(externalUrls, []);
  });

  it("renders the Token burn tab with the week bucket", async () => {
    const { service, db, token } = await liveWorld();
    seedBurn(db);
    stubSources(service);
    const response = await service.request("GET", "/live?tab=token-burn&bucket=week", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /<a class="chip active"[^>]*aria-current="true">Week<\/a>/);
    assert.match(body, /<th class="l">Week starting \(UTC\)<\/th><th>Fresh input<\/th>/);
    assert.match(body, /<tr><td class="l">2026-12-07<\/td><td>1,000<\/td><td>500<\/td><td>150<\/td><td>1,650<\/td><td>3<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">2026-12-14<\/td><td>850<\/td><td>1,550<\/td><td>240<\/td><td>2,640<\/td><td>5<\/td><\/tr>/);
    assert.match(body, /<span class="label">Real tokens<\/span><span class="value">4,290<\/span>/);
  });

  it("renders the Cache tab with hit share, trend line, volumes and breakdowns", async () => {
    const { service, db, token } = await liveWorld();
    seedBurn(db);
    const { stripeCalls, externalUrls } = stubSources(service);
    const headers = { "cf-access-jwt-assertion": token, "cf-access-authenticated-user-email": VIEWER_EMAIL };
    const warm = await service.request("GET", "/live?tab=cache", { headers });
    assert.equal(warm.status, 200);
    externalUrls.length = 0;

    const response = await service.request("GET", "/live?tab=cache", { headers });
    assert.equal(response.status, 200);
    const body = await response.text();

    assert.match(body, /<a class="tab active"[^>]*aria-current="page">Cache<\/a>/);
    assert.match(body, /<section id="tile-cache">/);
    assert.match(body, /<h2>Cache<\/h2>/);
    assert.match(body, /2026-11-20 to 2026-12-17 SGT/);
    assert.doesNotMatch(body, /coming in the next slice/);

    // Totals: 2,050 / 3,900 = 52.6% cache hit share.
    assert.match(body, /<span class="label">Cache hit share<\/span><span class="value">52\.6%<\/span>/);
    assert.match(body, /<span class="label">Cached tokens<\/span><span class="value">2,050<\/span>/);
    assert.match(body, /<span class="label">Fresh tokens<\/span><span class="value">1,850<\/span>/);
    assert.match(body, /<span class="label">Prompt tokens<\/span><span class="value">3,900<\/span>/);

    // Trend line and table view.
    assert.match(body, /Cache hit share over time/);
    assert.match(body, /class="line line-cache"/);
    assert.match(body, /<th class="l">UTC day<\/th><th>Cache hit share<\/th><th>Prompt<\/th><th>Cached<\/th><th>Fresh<\/th>/);
    assert.match(body, /<tr><td class="l">2026-12-10<\/td><td>33\.3%<\/td><td>1,500<\/td><td>500<\/td><td>1,000<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">2026-12-16<\/td><td>73\.8%<\/td><td>2,100<\/td><td>1,550<\/td><td>550<\/td><\/tr>/);

    // Cached vs fresh input chart and table.
    assert.match(body, /Cached vs fresh input/);
    assert.match(body, /class="seg seg-cached"/);
    assert.match(body, /class="seg seg-fresh"/);
    assert.match(body, /<th class="l">UTC day<\/th><th>Cached input<\/th><th>Fresh input<\/th><th>Prompt tokens<\/th>/);

    // By model and provider tables with share cells and exclusions.
    assert.match(body, /<tr><td class="l">DeepSeek V4\.1 Flash 1214<\/td><td class="share lv3">57\.6%<\/td><td>3,300<\/td><td>1,900<\/td><td>1,400<\/td><td>330<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">Kimi K3\.1 Pro<\/td><td class="share lv1">25\.0%<\/td><td>600<\/td><td>150<\/td><td>450<\/td><td>60<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">Open Relay<\/td><td class="share lv3">57\.6%<\/td><td>3,300<\/td><td>1,900<\/td><td>1,400<\/td><td>330<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">DeepInfra<\/td><td class="share lv1">25\.0%<\/td><td>600<\/td><td>150<\/td><td>450<\/td><td>60<\/td><\/tr>/);
    assert.doesNotMatch(body, /GPT-6 Astra/);
    assert.doesNotMatch(body, /OpenAI/);

    assert.match(body, /Per-account token data starts 2026-12-10 \(UTC\); earlier days have no data\./);
    assert.match(body, /Cache hit share = cached prompt tokens ÷ prompt tokens\./);

    assert.equal(stripeCalls.length, 0);
    assert.deepEqual(externalUrls, []);
  });

  it("renders the Cache tab with the week bucket", async () => {
    const { service, db, token } = await liveWorld();
    seedBurn(db);
    stubSources(service);
    const response = await service.request("GET", "/live?tab=cache&bucket=week", { headers: { "cf-access-jwt-assertion": token } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /<a class="chip active"[^>]*aria-current="true">Week<\/a>/);
    assert.match(body, /<th class="l">Week starting \(UTC\)<\/th><th>Cache hit share<\/th>/);
    assert.match(body, /<tr><td class="l">2026-12-07<\/td><td>33\.3%<\/td><td>1,500<\/td><td>500<\/td><td>1,000<\/td><\/tr>/);
    assert.match(body, /<tr><td class="l">2026-12-14<\/td><td>64\.6%<\/td><td>2,400<\/td><td>1,550<\/td><td>850<\/td><\/tr>/);
  });

  it("applies the selected range to the Token burn and Cache tabs", async () => {
    const { service, db, token } = await liveWorld();
    seedBurn(db);
    stubSources(service);
    const headers = { "cf-access-jwt-assertion": token };

    const d7 = await (await service.request("GET", "/live?tab=token-burn&range=7d", { headers })).text();
    assert.match(d7, /2026-12-11 to 2026-12-17 SGT/);
    assert.match(d7, /<span class="label">Real tokens<\/span><span class="value">4,290<\/span>/);

    const custom = await (await service.request("GET", "/live?tab=token-burn&from=2026-12-15&to=2026-12-16", { headers })).text();
    assert.match(custom, /2026-12-15 to 2026-12-16 SGT/);
    assert.match(custom, /<span class="label">Real tokens<\/span><span class="value">2,640<\/span>/);
    assert.match(custom, /<span class="label">Fresh input<\/span><span class="value">850<\/span>/);
    assert.match(custom, /<span class="label">Cached input<\/span><span class="value">1,550<\/span>/);
    assert.match(custom, /<span class="label">Output<\/span><span class="value">240<\/span>/);
    assert.doesNotMatch(custom, /Per-account token data starts/);

    const cacheCustom = await (await service.request("GET", "/live?tab=cache&from=2026-12-15&to=2026-12-16", { headers })).text();
    assert.match(cacheCustom, /2026-12-15 to 2026-12-16 SGT/);
    assert.match(cacheCustom, /<span class="label">Cache hit share<\/span><span class="value">64\.6%<\/span>/);
  });

  it("shows empty states when burn_daily has no rows", async () => {
    const { service, token } = await liveWorld();
    stubSources(service);
    const headers = { "cf-access-jwt-assertion": token };
    const burn = await (await service.request("GET", "/live?tab=token-burn", { headers })).text();
    assert.match(burn, /No token data in the selected range\./);
    assert.match(burn, /Real tokens = prompt \+ completion tokens/);
    assert.doesNotMatch(burn, /Per-account token data starts/);
    assert.doesNotMatch(burn, /<svg/);

    const cache = await (await service.request("GET", "/live?tab=cache", { headers })).text();
    assert.match(cache, /No cache data in the selected range\./);
    assert.match(cache, /Cache hit share = cached prompt tokens/);
    assert.doesNotMatch(cache, /<svg/);
  });

  it("keeps the Token burn and Cache tabs fail-closed without a valid Access token", async () => {
    const { service, db } = await liveWorld();
    seedBurn(db);
    stubSources(service);
    for (const tab of ["token-burn", "cache"]) {
      const response = await service.request("GET", `/live?tab=${tab}`, {});
      assert.equal(response.status, 403);
      const body = await response.text();
      assert.match(body, /Sign in through Cloudflare Access/);
      assert.doesNotMatch(body, /4,290|2,050|52\.6%|Token burn|Cache hit share/);
    }
  });
});

describe("live dashboard: display labels", () => {
  it("maps provider ids and model ids to display names", () => {
    assert.equal(providerLabel("openrelay"), "Open Relay");
    assert.equal(providerLabel("deepinfra"), "DeepInfra");
    assert.equal(providerLabel("unknown-provider"), "unknown-provider");
    assert.equal(modelLabel("deepseek/deepseek-v4.1-flash-1214"), "DeepSeek V4.1 Flash 1214");
    assert.equal(modelLabel("moonshotai/kimi-k3.1-pro"), "Kimi K3.1 Pro");
    assert.equal(modelLabel("unknown/model"), "unknown/model");
  });
});

describe("live dashboard: liveHref", () => {
  const range = resolveLiveRange({ now: NOW });
  const custom = resolveLiveRange({ now: NOW, from: "2026-12-01", to: "2026-12-10" });
  const state = { tab: "acquisition" as const, range, bucket: "day" as const };

  it("keeps the tab, range and bucket unless overridden", () => {
    assert.equal(liveHref(state), "?tab=acquisition&range=28d");
    assert.equal(liveHref(state, { tab: "monetization" }), "?tab=monetization&range=28d");
    assert.equal(liveHref(state, { preset: "7d" }), "?tab=acquisition&range=7d");
    assert.equal(liveHref(state, { preset: "all" }), "?tab=acquisition&range=all");
    assert.equal(liveHref({ ...state, range: custom }), "?tab=acquisition&from=2026-12-01&to=2026-12-10");
    assert.equal(liveHref({ ...state, range: custom }, { preset: "90d" }), "?tab=acquisition&range=90d");
    assert.equal(liveHref(state, { fromDay: "2026-12-14", toDay: "2026-12-16" }), "?tab=acquisition&from=2026-12-14&to=2026-12-16");
    assert.equal(liveHref(state, { bucket: "week" }), "?tab=acquisition&range=28d&bucket=week");
    assert.equal(liveHref({ ...state, bucket: "week" }), "?tab=acquisition&range=28d&bucket=week");
    assert.equal(liveHref({ ...state, bucket: "week" }, { bucket: "day" }), "?tab=acquisition&range=28d");
  });
});
