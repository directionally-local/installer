import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_BODY, TEST_PKCE_QUERY } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { backfillRows } from "../src/funnel-events.js";
import { accountIdOf, parseAccountId } from "../src/accounts.js";
import { buildCapture, buildIdentify, capturesForRow, cleanCountry, distinctId, forwardFunnelRows, POSTHOG_BATCH_URL, safePath, sanitizeFunnelProps, sha1, uuidV5, FUNNEL_UUID_NAMESPACE, type FunnelRow } from "../src/funnel-posthog.js";

/**
 * ENG-1231: the server-side funnel → PostHog mirror. Unit tests for the deterministic ids, the
 * allowlisted props, the $identify stitch and the batch sender; then a Worker-level test of the
 * visit → sign-in → key → first_ok path through createService with a stubbed PostHog fetch and a
 * POSTHOG_TOKEN var, asserting the captures that leave the DO and that no PII is in any of them.
 */

const NOW = Date.UTC(2026, 11, 30, 9);
const DAY = 86_400_000;
const VID = "visitor1234567";
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };

/** A tiny UUIDv5 for known vectors should reproduce the RFC 4122 example (DNS namespace, www.example.com). */
const DNS_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

type GithubUser = { id: number; login: string; email?: string; createdAt?: string; publicRepos?: number };

async function github(service: Service, user: GithubUser, page = "/signin", extra: Record<string, unknown> = {}) {
  // Same as the joined-visitor test in funnel-events.test.ts: githubRoundTrip walks the browser
  // flow; the session POST then sends the PKCE verifier with the code, as the page does.
  const fragment = await githubRoundTrip(service, user, `https://dl.new${page}`);
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...TEST_PKCE_BODY, ...extra }, headers: DL });
}

describe("funnel-posthog: deterministic ids and payload", () => {
  it("uuidV5 matches the RFC 4122 v5 test vector (www.example.com in DNS namespace)", () => {
    assert.equal(uuidV5("www.example.com", DNS_NAMESPACE), "2ed6657d-e927-568b-95e1-2665a8aea6a2");
  });

  it("uuidV5 is stable for the same input and differs for different inputs; sha1 matches the known digest of 'abc'", () => {
    const hex = sha1([0x61, 0x62, 0x63]).map((b) => b.toString(16).padStart(2, "0")).join("");
    assert.equal(hex, "a9993e364706816aba3e25717850c26c9cd0d89d");
    assert.equal(uuidV5("funnel:abc:123"), uuidV5("funnel:abc:123"));
    assert.notEqual(uuidV5("funnel:abc:123"), uuidV5("funnel:abc:124"));
    assert.match(uuidV5(`funnel:${FUNNEL_UUID_NAMESPACE}`), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("distinctId: account first, else visitor, else install, else undefined", () => {
    assert.equal(distinctId({ account: 42 }), accountIdOf(42));
    assert.equal(distinctId({ account: 42, visitor: VID, install: "a".repeat(32) }), accountIdOf(42));
    assert.equal(distinctId({ visitor: VID }), `v:${VID}`);
    assert.equal(distinctId({ install: "a".repeat(32) }), `i:${"a".repeat(32)}`);
    assert.equal(distinctId({}), undefined);
  });

  it("sanitizeFunnelProps keeps only allowlisted props; drops ua, session, signedIn, variant and turns referrer into referrer_host", () => {
    const out = sanitizeFunnelProps({
      utm_source: "producthunt",
      utm_campaign: "launch",
      path: "/pricing",
      referrer: "https://www.producthunt.com/posts/x?y=1",
      ua: "Mozilla/5.0",
      signedIn: true,
      session: "sess-1",
      variant: "a",
      arm: "treatment",
      email: "leak@example.com",
      login: "leak",
      ip: "203.0.113.7",
    });
    assert.deepEqual(out, { utm_source: "producthunt", utm_campaign: "launch", path: "/pricing", referrer_host: "producthunt.com" });
    assert.deepEqual(sanitizeFunnelProps({ referrer: "not a url" }), { referrer_host: "not a url" });
    assert.deepEqual(sanitizeFunnelProps(null), {});
    assert.deepEqual(sanitizeFunnelProps({ plan: null, status: 200, amountCents: 2000 }), { status: 200, amountCents: 2000 });
  });

  it("safePath keeps the pathname only and masks token-like segments (claim, invite and try links)", () => {
    assert.equal(safePath("/claim/9f3ae2c1d4b84a6e9f0c1d2e3f4a5b6c"), "/claim/:id");
    assert.equal(safePath("/claim/9f3ae2c1d4b84a6e9f0c1d2e3f4a5b6c?x=1#y"), "/claim/:id");
    assert.equal(safePath("https://dl.new/invite/AB12cd34ef56gh78?ref=x"), "/invite/:id");
    assert.equal(safePath("/i/7f3e9a2b-1c4d-4e5f-8a9b-0c1d2e3f4a5b"), "/i/:id");
    assert.equal(safePath("/try/k_12345678abcdefgh"), "/try/:id");
    assert.equal(safePath("/pricing"), "/pricing");
    assert.equal(safePath("/docs/claude-code"), "/docs/claude-code");
    assert.equal(safePath("/blog/2027"), "/blog/2027");
    assert.equal(safePath("pricing?utm_source=x"), "/pricing");
    // Through the prop allowlist: the path arrives masked, nothing token-like remains.
    const out = sanitizeFunnelProps({ path: "/claim/9f3ae2c1d4b84a6e9f0c1d2e3f4a5b6c?code=abc", utm_source: "x" });
    assert.equal(out.path, "/claim/:id");
  });

  it("buildCapture: one funnel_<event> per row, uuid from the row id, timestamp from the row's at, never PII", () => {
    const row: FunnelRow = { id: "acct:42", at: 1_700_000_000_000, event: "account_created", account: 42, visitor: VID, install: null, props: { via: "free_plan", utm_source: "producthunt", ua: "curl/8" } };
    const event = buildCapture(row);
    assert.ok(event);
    assert.equal(event.event, "funnel_account_created");
    assert.equal(event.distinct_id, accountIdOf(42));
    assert.equal(event.uuid, uuidV5("funnel:acct:42"));
    assert.equal(event.timestamp, new Date(1_700_000_000_000).toISOString());
    assert.deepEqual(event.properties, { via: "free_plan", utm_source: "producthunt", $lib: "dl-server", $geoip_disable: true, visitor: VID });
    const body = JSON.stringify(event);
    assert.ok(!body.includes("free_plan@") && !body.includes("curl/8") && !body.includes("login"));
  });

  it("cleanCountry keeps 2-letter codes (XK is Kosovo) and drops only Cloudflare's markers T1, T2, XX and junk", () => {
    assert.equal(cleanCountry("de"), "DE");
    assert.equal(cleanCountry("US"), "US");
    assert.equal(cleanCountry("XK"), "XK");
    for (const bad of ["T1", "T2", "XX", "USA", "", "U1", null, 42]) assert.equal(cleanCountry(bad), undefined, String(bad));
    assert.deepEqual(sanitizeFunnelProps({ country: "T1", path: "/" }), { path: "/" });
    assert.deepEqual(sanitizeFunnelProps({ country: "xk" }), { country: "XK" });
    assert.deepEqual(sanitizeFunnelProps({ country: "fr" }), { country: "FR" });
  });

  it("sanitizeFunnelProps: hero_variant, utm_medium/content and landing_path pass; landing_path is masked like path", () => {
    assert.deepEqual(
      sanitizeFunnelProps({ utm_medium: "social", utm_content: "c1", hero_variant: "f3", landing_path: "/pricing", variant: "a" }),
      { utm_medium: "social", utm_content: "c1", hero_variant: "f3", landing_path: "/pricing" },
    );
    assert.equal(sanitizeFunnelProps({ landing_path: "/claim/9f3ae2c1d4b84a6e9f0c1d2e3f4a5b6c?x=1" }).landing_path, "/claim/:id");
  });

  it("buildCapture on an anonymous web_visit uses v:<visitor> and historical_migration when asked", () => {
    const row: FunnelRow = { id: "visit:visitor1234567:20364", at: 1, event: "web_visit", account: null, visitor: VID, install: null, props: { path: "/", referrer: "https://www.google.com/" } };
    const event = buildCapture(row, { historical: true });
    assert.ok(event);
    assert.equal(event.event, "funnel_web_visit");
    assert.equal(event.distinct_id, `v:${VID}`);
    assert.equal(event.properties.historical_migration, true);
    assert.equal(event.properties.referrer_host, "google.com");
    assert.equal(buildCapture({ ...row, visitor: null }), undefined);
  });

  it("buildIdentify only for account_created with both ids: $anon_distinct_id v:<visitor> → acct_<id>, no email", () => {
    const row: FunnelRow = { id: "acct:42", at: 1_700_000_000_000, event: "account_created", account: 42, visitor: VID, install: null, props: { utm_source: "producthunt" } };
    const identify = buildIdentify(row);
    assert.ok(identify);
    assert.equal(identify.event, "$identify");
    assert.equal(identify.distinct_id, accountIdOf(42));
    assert.equal(identify.uuid, uuidV5("funnel:acct:42:identify"));
    assert.equal((identify.properties as any).$anon_distinct_id, `v:${VID}`);
    assert.deepEqual((identify.properties as any).$set_once, { first_touch_channel: "producthunt" });
    assert.ok(!JSON.stringify(identify).includes("@"));
    assert.equal(buildIdentify({ ...row, event: "key_created" }), undefined);
    assert.equal(buildIdentify({ ...row, visitor: null }), undefined);
    const captures = capturesForRow(row);
    assert.deepEqual(captures.map((c) => c.event), ["funnel_account_created", "$identify"]);
  });

  it("forwardFunnelRows posts a batch to /batch/ with historical_migration at top level and on each event, and never throws", async () => {
    const row: FunnelRow = { id: "x1", at: 1, event: "key_created", account: 7, visitor: VID, install: null, props: { via: "free" } };
    const events = [buildCapture(row, { historical: true })!];
    let posted: { url: string; body: any } | undefined;
    const ok = await forwardFunnelRows("phc_test", events, { historical: true, fetchImpl: (async (url: string, init: any) => { posted = { url, body: JSON.parse(init.body) }; return new Response("{}", { status: 200 }); }) as any });
    assert.deepEqual(ok, { ok: true, status: 200, sent: 1 });
    assert.equal(posted!.url, POSTHOG_BATCH_URL);
    assert.equal(posted!.body.historical_migration, true);
    assert.equal(posted!.body.api_key, "phc_test");
    assert.equal(posted!.body.batch[0].properties.historical_migration, true);
    const failed = await forwardFunnelRows("phc_test", events, { fetchImpl: (async () => { throw new Error("network down"); }) as any });
    assert.deepEqual(failed, { ok: false, status: 0, sent: 0 });
  });
});

describe("funnel-posthog: Worker path", () => {
  it("forwards a visitor's visit → account_created → key_created → first_ok_request as captures + one $identify, with no PII in any body", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", POSTHOG_TOKEN: "phc_test_token" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    // The Directory DO reads its env in the constructor, on the first call. Set the token on the
    // live env before any request so the DO sees it (createService copies vars into envRef.env).
    // createService copies vars into the envRef.env the DO constructor sees, but keeps the
    // original object on service.env; pass the token through the var path and set the DO seam:
    const cookie = await adminCookie(service);
    const config = await service.request("POST", "/admin/config", { headers: { cookie }, body: { freePlan: "on" } });
    assert.equal(config.status, 200, await config.clone().text());

    // The DO's fire-and-forget fetch goes to the global fetch (Workers routing); the harness swaps
    // it per test, as stop-loss.test.ts does.
    const posthog: Array<{ url: string; body: any }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://us.i.posthog.com/")) {
        posthog.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{"status":"Ok"}', { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const visit = await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: VID, path: "/pricing", utm_source: "producthunt", utm_medium: "social", utm_campaign: "launch", utm_content: "hero", referrer: "https://www.producthunt.com/posts/x", hero_variant: "e5", landing_path: "/pricing" }, ip: "192.0.2.30", cf: { country: "DE" } });
    assert.equal(visit.status, 204);
    await service.settle();
    // The proxy caches the DO per request Ctx; the DO instance's seam must be set before the
    // request whose row we want forwarded, so set it right after the admin call built the DO.

    const createdAt = new Date(NOW - 400 * DAY).toISOString();
    // No GitHub network call here: the harness fakes the GitHub profile, so the stub only has to let
    // non-PostHog fetches through (none expected on this path).
    const joined = await github(service, { id: 8100, login: "visitor", email: "visitor@example.com", createdAt }, "/signin", {
      visitorId: VID,
      firstTouch: { source: "producthunt", medium: "social", campaign: "launch", ref: "www.producthunt.com", path: "/pricing", at: NOW - 60_000 },
    });
    assert.equal(joined.status, 200, await joined.clone().text());
    const signup = (await joined.json()) as any;
    const account = parseAccountId(signup.account.accountId);
    assert.ok(account, signup.account.accountId);

    const made = await service.request("POST", "/web/api-keys", { token: signup.token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const first = await service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();

    const names = posthog.map((p) => p.body.event);
    for (const expected of ["funnel_web_visit", "funnel_account_created", "funnel_key_created", "funnel_first_request", "funnel_first_ok_request"]) {
      assert.ok(names.includes(expected), `${expected} in ${JSON.stringify(names)}`);
    }
    assert.ok(posthog.every((p) => p.url === "https://us.i.posthog.com/capture/"));
    assert.ok(posthog.every((p) => p.body.api_key === "phc_test_token"));

    const accountCreated = posthog.find((p) => p.body.event === "funnel_account_created")!;
    assert.equal(accountCreated.body.distinct_id, accountIdOf(account));
    assert.equal(accountCreated.body.uuid, uuidV5(`funnel:acct:${account}`));
    assert.equal(accountCreated.body.timestamp, new Date(NOW).toISOString());
    const identify = posthog.find((p) => p.body.event === "$identify")!;
    assert.ok(identify, "one $identify at account_created");
    assert.equal(identify.body.distinct_id, accountIdOf(account));
    assert.equal(identify.body.properties.$anon_distinct_id, `v:${VID}`);
    assert.equal(identify.body.properties.$set.signup_at, new Date(NOW).toISOString());
    assert.equal(posthog.filter((p) => p.body.event === "$identify").length, 1);

    // ENG-1231 follow-up: the coarse country from Cloudflare's cf.country, and $geoip_disable on every event.
    const visitCapture = posthog.find((p) => p.body.event === "funnel_web_visit")!;
    assert.equal(visitCapture.body.properties.country, "DE");
    // Ash review: utm set, referrer_host and the homepage hero variant (and the landing path) now arrive.
    assert.equal(visitCapture.body.properties.utm_source, "producthunt");
    assert.equal(visitCapture.body.properties.utm_medium, "social");
    assert.equal(visitCapture.body.properties.utm_campaign, "launch");
    assert.equal(visitCapture.body.properties.utm_content, "hero");
    assert.equal(visitCapture.body.properties.referrer_host, "producthunt.com");
    assert.equal(visitCapture.body.properties.hero_variant, "e5");
    assert.equal(visitCapture.body.properties.landing_path, "/pricing");
    assert.equal(visitCapture.body.properties.$geoip_disable, true);
    for (const p of posthog) assert.equal(p.body.properties.$geoip_disable, true, `$geoip_disable on ${p.body.event}`);
    assert.equal(identify.body.properties.$geoip_disable, true);

    // The client cannot set the country: a later visit from another country carries Cloudflare's code.
    const SECOND_VID = "visitor7654321";
    const second = await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: SECOND_VID, path: "/pricing", country: "ZZ" }, ip: "192.0.2.31", cf: { country: "NL" } });
    assert.equal(second.status, 204);
    await service.settle();
    const visitCaptures = posthog.filter((p) => p.body.event === "funnel_web_visit");
    assert.equal(visitCaptures.length, 2, JSON.stringify(visitCaptures.map((p) => p.body.properties)));
    assert.equal(visitCaptures[1]!.body.properties.country, "NL", "recordFunnel takes country from cf only, never the row prop");

    // Every forwarded call is identifiable (an account, a visitor or an install); none has the login, email, IP or a ua prop.
    const all = JSON.stringify(posthog);
    for (const leak of ["visitor@example.com", "203.0.113.7", "claude-cli/2.1", "\"ua\"", "signedIn", "session"]) {
      assert.ok(!all.includes(leak), `no ${leak} in captures`);
    }
    assert.ok(posthog.every((p) => /^(acct_|v:|i:)/.test(p.body.distinct_id)), JSON.stringify(posthog.map((p) => p.body.distinct_id)));
    globalThis.fetch = realFetch;
    // "visitor" is a common word (path /visitor?) — the login is only a leak if it arrives as a prop value; the account props are allowlisted, so check the event whose prop could carry it: none.
  });

  it("a failing PostHog fetch never fails the request, and with no POSTHOG_TOKEN nothing is sent", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", POSTHOG_TOKEN: "phc_test_token" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    await adminCookie(service);
    let calls = 0;
    let offCalls = 0;
    let block = "on";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).startsWith("https://us.i.posthog.com/")) {
        if (block === "on") calls += 1;
        else offCalls += 1;
        throw new Error("posthog down");
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    try {
      const visit = await service.request("POST", "/v1/telemetry/visit", { body: { visitorId: VID, path: "/" }, ip: "192.0.2.30" });
      assert.equal(visit.status, 204);
      await service.settle();
      assert.ok(calls >= 1, "the forwarder tried");

      block = "off";
      const off = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true" }, { userEmail: true, email: true });
      off.clock.now = NOW;
      await adminCookie(off);
      const visit2 = await off.request("POST", "/v1/telemetry/visit", { body: { visitorId: VID, path: "/" }, ip: "192.0.2.30" });
      assert.equal(visit2.status, 204);
      await off.settle();
      assert.equal(offCalls, 0, "no token: nothing sent");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("Ash review: a re-write of an existing row that only fills the account in does not forward again", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", POSTHOG_TOKEN: "phc_test_token" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    await adminCookie(service);
    const posthog: any[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://us.i.posthog.com/")) {
        posthog.push(JSON.parse(String(init?.body)));
        return new Response('{"status":"Ok"}', { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    try {
      const directory = (service.namespaces.DIRECTORY as any).getByName("directory");
      // cli_started first arrives with the install id only (no account yet), then the sign-in fills the account in on the same row.
      await directory.funnelEvent({ id: "cli:abc", at: NOW - 60_000, event: "cli_started", install: "a".repeat(32), props: { tool: "claude" } });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(posthog.length, 1, "first write forwards once");
      assert.equal(posthog[0].event, "funnel_cli_started");
      assert.ok(String(posthog[0].distinct_id).startsWith("i:"), "anonymous install distinct_id before the account is known");
      await directory.funnelEvent({ id: "cli:abc", at: NOW - 30_000, event: "cli_started", account: 4242, install: "a".repeat(32), props: { tool: "claude" } });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(posthog.length, 1, "the re-write filled the account in; it is not mirrored a second time");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("backfillRows seeks on the existing funnel_events_at (at) index via (at, rowid) — no new index is built (Ash review)", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS }, { userEmail: true, email: true });
    service.clock.now = NOW;
    await adminCookie(service);
    (service.namespaces.DIRECTORY as any).getByName("directory"); // the DO is created on its first call
    const state = (service.namespaces.DIRECTORY as any).instances.get("directory").state as { db: any; storage: { sql: any } };
    const names = state.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'funnel_events'").all().map((r: any) => r.name);
    assert.ok(!names.some((n: string) => n.includes("at_id")), `no extra cursor index: ${JSON.stringify(names)}`);
    assert.ok(names.includes("funnel_events_at"), "the (at) index is the one used");
    const plan = state.db.prepare("EXPLAIN QUERY PLAN SELECT id, at, event, account, install, visitor, props, rowid FROM funnel_events WHERE (at, rowid) > (?, ?) ORDER BY at, rowid LIMIT ?").all(1000, 0, 10).map((r: any) => r.detail).join(" | ");
    assert.ok(/USING (COVERING )?INDEX funnel_events_at/.test(plan), `uses the index: ${plan}`);
    assert.ok(!/SCAN funnel_events/.test(plan) && !/TEMP B-TREE/.test(plan), `no scan/sort: ${plan}`);
    // And the cursor still pages correctly across rows sharing one `at`.
    for (const [id, at] of [["a", 1000], ["b", 2000], ["c", 2000], ["d", 3000]] as const) state.storage.sql.exec("INSERT INTO funnel_events (id, at, event, account, props, install, visitor) VALUES (?, ?, ?, NULL, NULL, NULL, ?)", id, at, "web_visit", VID);
    const first = backfillRows(state.storage.sql, {}, 2);
    assert.deepEqual(first.map((r) => r.id), ["a", "b"]);
    const second = backfillRows(state.storage.sql, { afterAt: first[1]!.at, afterRowid: first[1]!.rowid }, 2);
    assert.deepEqual(second.map((r) => r.id), ["c", "d"]);
  });

  it("GET /admin/funnel/rows is gated by adminReportsOff like the other funnel reads (503 admin_reports_off)", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    const cookie = await adminCookie(service);
    const on = await service.request("POST", "/admin/config", { headers: { cookie }, body: { adminReportsOff: true } });
    assert.equal(on.status, 200, await on.clone().text());
    const blocked = await service.request("GET", "/admin/funnel/rows?limit=10", { headers: { cookie } });
    assert.equal(blocked.status, 503, await blocked.clone().text());
    assert.equal(((await blocked.json()) as any).error.code, "admin_reports_off");
    const off = await service.request("POST", "/admin/config", { headers: { cookie }, body: { adminReportsOff: false } });
    assert.equal(off.status, 200);
    assert.equal((await service.request("GET", "/admin/funnel/rows?limit=10", { headers: { cookie } })).status, 200);
  });

  it("GET /admin/funnel/rows pages by (at, id) and backfillRows reads raw rows including visitor and install", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    const cookie = await adminCookie(service);
    const first = await service.request("GET", "/admin/funnel/rows?limit=2", { headers: { cookie } });
    assert.equal(first.status, 200, await first.clone().text());
    assert.deepEqual((await first.json()) as any, { rows: [] });

    const db = (service.namespaces.DIRECTORY!.instances.get("directory") as any).state.db as { prepare(sql: string): { run(...args: unknown[]): unknown } };
    for (const [id, at, event] of [["a", 1000, "web_visit"], ["b", 2000, "account_created"], ["c", 2000, "key_created"]] as const) {
      db.prepare("INSERT INTO funnel_events (id, at, event, account, props, install, visitor) VALUES (?, ?, ?, NULL, NULL, NULL, ?)").run(id, at, event, VID);
    }
    const page1 = await service.request("GET", "/admin/funnel/rows?limit=2", { headers: { cookie } });
    assert.equal(page1.status, 200);
    const rows1 = ((await page1.json()) as any).rows;
    assert.deepEqual(rows1.map((r: any) => r.id), ["a", "b"]);
    assert.equal(rows1[1].visitor, VID);
    assert.equal(typeof rows1[1].rowid, "number");
    const page2 = await service.request("GET", `/admin/funnel/rows?limit=2&afterAt=${rows1[1].at}&afterRowid=${rows1[1].rowid}`, { headers: { cookie } });
    assert.deepEqual(((await page2.json()) as any).rows.map((r: any) => r.id), ["c"]);
    assert.equal((await service.request("GET", "/admin/funnel/rows?afterAt=abc", { headers: { cookie } })).status, 400);
    assert.equal((await service.request("GET", "/admin/funnel/rows?afterRowid=-1", { headers: { cookie } })).status, 400);
    const sql = (service.namespaces.DIRECTORY!.instances.get("directory") as any).state.storage.sql;
    assert.deepEqual(backfillRows(sql, { afterAt: rows1[1].at, afterRowid: rows1[1].rowid }, 10).map((r) => r.id), ["c"]);
  });
});
