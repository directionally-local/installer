import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { constants as sqliteConstants, type DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createInvite, createService, errorCode, MODEL, NOW, type Service } from "./harness.js";

const DAY = 86_400_000;
/** SQLite's authorizer codes; node:sqlite's `constants` doesn't list them in every Node version. */
const SQLITE_OK = (sqliteConstants as Record<string, number>).SQLITE_OK ?? 0;
const SQLITE_READ = (sqliteConstants as Record<string, number>).SQLITE_READ ?? 20;
const at = (iso: string) => Date.parse(iso.length === 10 ? `${iso}T12:00:00Z` : iso);

/** The directory object's in-memory database and its live object. */
function directoryEntry(service: Service): { state: { db: DatabaseSync }; object: any } {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory") as never;
}

/** The browser sign-in for the dashboard, up to the page after GitHub. */
async function browserSignIn(
  service: Service,
  user: { id: number; login: string },
  callbackPath = "/device/callback",
): Promise<{ response: Response; cookie: string | undefined; location: string }> {
  const start = await service.request("GET", "/admin/signin");
  assert.equal(start.status, 302);
  const location = start.headers.get("location")!;
  const state = new URL(location).searchParams.get("state")!;
  const oauthCookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const response = await service.request("GET", `${callbackPath}?code=${encodeURIComponent(JSON.stringify(user))}&state=${encodeURIComponent(state)}`, {
    headers: { cookie: oauthCookie, origin: "null", "sec-fetch-site": "same-origin" },
  });
  const session = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("__Host-dl_admin="))
    ?.split(";")[0];
  return { response, cookie: session, location };
}

async function adminCookie(service: Service): Promise<string> {
  const { cookie } = await browserSignIn(service, { id: ADMIN_ID, login: "owner" });
  assert.ok(cookie);
  return cookie;
}

function parseCsv(text: string): Array<Record<string, string>> {
  const [header, ...rows] = text.trim().split("\r\n").map((line) => line.split(","));
  return rows.map((row) => Object.fromEntries(header!.map((name, index) => [name, row[index] ?? ""])));
}

async function csv(service: Service, cookie: string, table: string, query = ""): Promise<Array<Record<string, string>>> {
  if (table === "referrals" || table === "upstreams") {
    const { refreshDashboardCsvCache } = await import("../src/app.js");
    await refreshDashboardCsvCache(service.env as never, () => service.clock.now);
  }
  const response = await service.request("GET", `/admin/dashboard/${table}.csv${query}`, { headers: { cookie } });
  assert.equal(response.status, 200, table);
  assert.match(response.headers.get("content-type")!, /^text\/csv/);
  assert.match(response.headers.get("content-disposition")!, /^attachment; filename="free-/);
  return parseCsv(await response.text());
}

describe("admin dashboard sign-in", () => {
  it("signs an admin in through GitHub with exactly the registered callback", async () => {
    const service = await createService();
    const signedOut = await service.request("GET", "/admin");
    assert.equal(signedOut.status, 401);
    assert.match(await signedOut.text(), /href="\/admin\/signin"/);

    const { response, cookie, location } = await browserSignIn(service, { id: ADMIN_ID, login: "owner" });
    const authorize = new URL(location);
    assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(authorize.searchParams.get("redirect_uri"), "https://free.test/device/callback");
    assert.equal(service.calls.githubTokens.at(-1)?.redirect_uri, "https://free.test/device/callback");
    assert.equal(response.status, 200);
    assert.match(await response.text(), /http-equiv="refresh" content="0;url=\/admin"/);
    const setCookies = response.headers.getSetCookie();
    const session = setCookies.find((value) => value.startsWith("__Host-dl_admin="))!;
    for (const attribute of ["Path=/", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=3600"]) assert.ok(session.includes(attribute), attribute);
    assert.ok(setCookies.some((value) => value.startsWith("__Host-dl_admin_oauth=;") && value.includes("Max-Age=0")));

    const page = await service.request("GET", "/admin", { headers: { cookie: cookie! } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<form method="post" action="\/admin\/signout"><button type="submit" class="out">Sign out<\/button><\/form>/);
    assert.match(html, /Total Users/);
  });

  it("refuses people who aren't admins, without a session", async () => {
    const service = await createService();
    const { response, cookie } = await browserSignIn(service, { id: 100, login: "alice" });
    assert.equal(response.status, 403);
    assert.equal(cookie, undefined);
  });

  it("needs the state with the browser that started it, once", async () => {
    const service = await createService();
    const start = await service.request("GET", "/admin/signin");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const oauthCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const code = encodeURIComponent(JSON.stringify({ id: ADMIN_ID, login: "owner" }));
    const otherBrowser = await service.request("GET", `/device/callback?code=${code}&state=${state}`, { headers: { cookie: "__Host-dl_admin_oauth=someone-else", origin: "null", "sec-fetch-site": "same-origin" } });
    assert.equal(otherBrowser.status, 400);
    // The failed attempt used the state up.
    const retried = await service.request("GET", `/device/callback?code=${code}&state=${state}`, { headers: { cookie: oauthCookie, origin: "null", "sec-fetch-site": "same-origin" } });
    assert.equal(retried.status, 400);
    assert.equal(service.calls.githubTokens.length, 0);
  });

  it("can't replay an admin sign-in", async () => {
    const service = await createService();
    const start = await service.request("GET", "/admin/signin");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const path = `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: ADMIN_ID, login: "owner" }))}&state=${state}`;
    const first = await service.request("GET", path, { headers: { cookie, origin: "null", "sec-fetch-site": "same-origin" } });
    assert.equal(first.status, 200);
    assert.ok(first.headers.getSetCookie().some((value) => value.startsWith("__Host-dl_admin=")));
    const replay = await service.request("GET", path, { headers: { cookie, origin: "null", "sec-fetch-site": "same-origin" } });
    assert.equal(replay.status, 400);
    assert.ok(!replay.headers.getSetCookie().some((value) => value.startsWith("__Host-dl_admin=")));
  });

  it("still finishes sign-ins at the old /device/callback/admin path", async () => {
    const service = await createService();
    const { response, cookie } = await browserSignIn(service, { id: ADMIN_ID, login: "owner" }, "/device/callback/admin");
    assert.equal(response.status, 200);
    assert.ok(cookie);
    assert.equal(service.calls.githubTokens.at(-1)?.redirect_uri, "https://free.test/device/callback/admin");
  });

  it("takes the session cookie or its admin JWT as a bearer (never an access token), and expires the session", async () => {
    const service = await createService();
    const cookie = await adminCookie(service);
    const sessionToken = cookie.slice("__Host-dl_admin=".length);
    // ENG-410: the admin JWT is the same credential either way, so scripts can carry it.
    assert.equal((await service.request("GET", "/admin/people", { token: sessionToken })).status, 200);
    const accessToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    assert.equal((await service.request("GET", "/admin", { headers: { cookie: `__Host-dl_admin=${accessToken}` } })).status, 401);
    // ENG-410: an admin's device-flow access token is not an admin session, as a bearer or a cookie.
    assert.equal((await service.request("GET", "/admin", { token: accessToken })).status, 401);
    assert.equal((await service.request("GET", "/admin", { token: sessionToken })).status, 200);
    assert.equal((await service.request("GET", "/admin/people", { token: accessToken })).status, 401);
    service.clock.now += 3600_000 + 1000;
    assert.equal((await service.request("GET", "/admin", { headers: { cookie } })).status, 401);
  });

  it("stops a session when its id leaves ADMIN_GITHUB_IDS", async () => {
    const service = await createService();
    const cookie = await adminCookie(service);
    service.env.ADMIN_GITHUB_IDS = "2";
    assert.equal((await service.request("GET", "/admin", { headers: { cookie } })).status, 401);
  });

  it("signs out only from the site itself, and the cookie stops working", async () => {
    const service = await createService();
    const cookie = await adminCookie(service);
    const crossSite = await service.request("POST", "/admin/signout", { headers: { cookie, origin: "https://evil.example" } });
    assert.equal(crossSite.status, 403);
    assert.equal((await service.request("GET", "/admin", { headers: { cookie } })).status, 200);
    const out = await service.request("POST", "/admin/signout", { headers: { cookie, origin: "https://free.test" } });
    assert.equal(out.status, 303);
    assert.match(out.headers.get("set-cookie")!, /^__Host-dl_admin=; .*Max-Age=0/);
    assert.equal((await service.request("GET", "/admin", { headers: { cookie } })).status, 401);
  });

  it("serves the page and CSVs to the admin session only, never to anyone else's token (ENG-410)", async () => {
    const service = await createService();
    const cookie = await adminCookie(service);
    const ownerToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
    // A person's bearer, even as the session cookie, gets the sign-in page, not the dashboard.
    assert.equal((await service.request("GET", "/admin", { headers: { cookie: `__Host-dl_admin=${token}` } })).status, 401);
    assert.equal((await service.request("GET", "/admin", { token })).status, 401);
    assert.equal((await service.request("GET", "/admin", { token: ownerToken })).status, 401);
    assert.equal((await service.request("GET", "/admin", { headers: { cookie } })).status, 200);
    assert.equal((await service.request("GET", "/admin/dashboard/limits.csv", { headers: { cookie } })).status, 200);
    assert.equal((await service.request("GET", "/admin/dashboard/nope.csv", { headers: { cookie } })).status, 404);
    assert.equal((await service.request("GET", "/admin/dashboard/limits.csv")).status, 401);
    assert.equal((await service.request("GET", "/admin/dashboard/limits.csv", { token: ownerToken })).status, 401);
  });

  it("redirects the admin host's root to /admin, leaving the free host unchanged", async () => {
    const service = await createService();
    const adminRoot = await service.request("GET", "/", { origin: "https://admin.directionallylocal.com" });
    assert.equal(adminRoot.status, 302);
    assert.equal(adminRoot.headers.get("location"), "/admin");
    assert.equal(adminRoot.headers.get("cache-control"), "no-store");
    const freeRoot = await service.request("GET", "/");
    assert.equal(freeRoot.status, 404);
  });

  it("signs in on the admin host through the free-host GitHub callback and a one-time handoff", async () => {
    const service = await createService();
    const start = await service.request("GET", "/admin/signin", { origin: "https://admin.directionallylocal.com" });
    assert.equal(start.status, 302);
    const authorize = new URL(start.headers.get("location")!);
    assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(authorize.searchParams.get("redirect_uri"), "https://free.directionallylocal.com/device/callback");
    const state = authorize.searchParams.get("state")!;
    const setCookie = start.headers.get("set-cookie")!;
    assert.match(setCookie, /^__Secure-dl_admin_oauth=[^;]+; Domain=directionallylocal\.com; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    const oauthCookie = setCookie.split(";")[0]!;

    const callback = await service.request(
      "GET",
      `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: ADMIN_ID, login: "owner" }))}&state=${encodeURIComponent(state)}`,
      { origin: "https://free.directionallylocal.com", headers: { cookie: oauthCookie, origin: "null", "sec-fetch-site": "same-origin" } },
    );
    assert.equal(callback.status, 302);
    assert.equal(service.calls.githubTokens.at(-1)?.redirect_uri, "https://free.directionallylocal.com/device/callback");
    const handoffLocation = callback.headers.get("location")!;
    assert.ok(handoffLocation.startsWith("https://admin.directionallylocal.com/admin/signin/handoff?code="), handoffLocation);
    const callbackCookies = callback.headers.getSetCookie();
    assert.ok(!callbackCookies.some((value) => value.startsWith("__Host-dl_admin=")));
    assert.ok(callbackCookies.some((value) => value.startsWith("__Host-dl_admin_oauth=;") && value.includes("Max-Age=0")));
    assert.ok(callbackCookies.some((value) => value.startsWith("__Secure-dl_admin_oauth=;") && value.includes("Domain=directionallylocal.com") && value.includes("Max-Age=0")));

    const handoff = new URL(handoffLocation);
    const finish = await service.request("GET", handoff.pathname + handoff.search, { origin: "https://admin.directionallylocal.com" });
    assert.equal(finish.status, 200);
    const session = finish.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_admin="))!;
    assert.ok(session);
    for (const attribute of ["Path=/", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=3600"]) assert.ok(session.includes(attribute), attribute);
    assert.match(await finish.text(), /http-equiv="refresh" content="0;url=\/admin"/);
    const sessionCookie = session.split(";")[0]!;

    const dashboard = await service.request("GET", "/admin", { origin: "https://admin.directionallylocal.com", headers: { cookie: sessionCookie } });
    assert.equal(dashboard.status, 200);

    // The handoff code works once.
    const replay = await service.request("GET", handoff.pathname + handoff.search, { origin: "https://admin.directionallylocal.com" });
    assert.equal(replay.status, 400);

    // A handoff code is only accepted on the admin origin.
    const secondStart = await service.request("GET", "/admin/signin", { origin: "https://admin.directionallylocal.com" });
    const secondAuthorize = new URL(secondStart.headers.get("location")!);
    const secondState = secondAuthorize.searchParams.get("state")!;
    const secondCookie = secondStart.headers.get("set-cookie")!.split(";")[0]!;
    const secondCallback = await service.request(
      "GET",
      `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: ADMIN_ID, login: "owner" }))}&state=${encodeURIComponent(secondState)}`,
      { origin: "https://free.directionallylocal.com", headers: { cookie: secondCookie, origin: "null", "sec-fetch-site": "same-origin" } },
    );
    assert.equal(secondCallback.status, 302);
    const secondHandoff = new URL(secondCallback.headers.get("location")!);
    const wrongOrigin = await service.request("GET", secondHandoff.pathname + secondHandoff.search);
    assert.ok(wrongOrigin.status === 400 || wrongOrigin.status === 403, String(wrongOrigin.status));
  });
});

describe("admin dashboard page", () => {
  it("is plain HTML that works under a strict content security policy", async () => {
    const service = await createService();
    const response = await service.request("GET", "/admin", { headers: { cookie: await adminCookie(service) } });
    const csp = response.headers.get("content-security-policy")!;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    const nonce = /style-src 'nonce-([0-9a-f]+)'/.exec(csp)![1];
    // The one script (sorting and search) runs by the same nonce.
    assert.match(csp, new RegExp(`script-src 'nonce-${nonce}'`));
    const html = await response.text();
    assert.ok(html.includes(`<style nonce="${nonce}">`));
    assert.equal([...html.matchAll(/<script/g)].length, 1);
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    // Fonts and the logo come from dl.new, and nothing else from anywhere.
    assert.match(csp, /font-src https:\/\/dl\.new;/);
    assert.match(csp, /img-src https:\/\/dl\.new;/);
    assert.doesNotMatch(html, /<script src|\sstyle="|<link|@import/i);
    for (const [, url] of html.matchAll(/url\("([^"]+)"\)/g)) assert.match(url!, /^https:\/\/dl\.new\/fonts\//);
    for (const [, url] of html.matchAll(/(?:src|href)="((?:https?:)?\/\/[^"]*)"/gi)) assert.match(url!, /^https:\/\/dl\.new\//);
    assert.match(html, /name="viewport"/);
    assert.match(html, /prefers-color-scheme: dark/);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });
});

describe("admin dashboard numbers", () => {
  /**
   * NOW is Wednesday 2026-11-04; this week started Monday 2026-11-02.
   * A (100) and B (101) signed up the week of 10-12, C (102) the week of 10-26.
   * The admin (1) is busy every day and must never show up.
   */
  async function scenario(): Promise<{ service: Service; cookie: string }> {
    const service = await createService({ PER_PERSON_WEEKLY_USD_CAP: "5" });
    const directory = service.directory();
    const admit = (githubId: number, login: string, when: string, isAdmin = false) =>
      directory.admit({ githubId, login, isAdmin, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, maxActive: 100, now: at(when) });
    await admit(ADMIN_ID, "owner", "2026-10-12", true);
    await admit(100, "alice", "2026-10-12");
    await admit(101, "bob", "2026-10-13");
    await admit(102, "carol", "2026-10-26");
    // Bob pays inside the week of 10-12, so his cap hit that week counts as paid.
    await directory.recordPayment({ id: "in_bob", githubId: 101, kind: "pro", amountCents: 500, at: at("2026-10-13") });
    // GPT-6 requests: the limits table holds them to the GPT-6 budget.
    const request = (githubId: number, when: string, costUsd: number, chargedTokens = 1000) =>
      directory.recordRequest({
        githubId,
        isAdmin: githubId === ADMIN_ID,
        at: at(when),
        model: "gpt-6-luna",
        promptTokens: chargedTokens,
        completionTokens: 0,
        cachedTokens: 0,
        chargedTokens,
        costUsd,
        status: "ok",
        latencyMs: 100,
      });
    let eventId = 0;
    const event = (githubId: number, when: string) =>
      directory.recordEvents(githubId, [{ id: `e${++eventId}`, type: "session.start", sessionId: "s", at: at(when), props: {} }], NOW);

    // Week of 10-12: alice on three days, bob on one (a request that reaches the $5 cap, and an event).
    await request(100, "2026-10-12", 0.1);
    await request(100, "2026-10-13", 0.1);
    await event(100, "2026-10-14");
    await request(101, "2026-10-13", 6);
    await event(101, "2026-10-13");
    // Week of 10-19: alice reaches the $5 cap. She only pays in the current week (below), so
    // that earlier week still counts as a free cap hit.
    await request(100, "2026-10-20", 5.5);
    await directory.recordPayment({ id: "in_alice", githubId: 100, kind: "pro", amountCents: 500, at: NOW });
    // Week of 10-26: bob once; carol on three days (two things on the 26th count once).
    await request(101, "2026-10-27", 0.1);
    await request(102, "2026-10-26", 0.2);
    await event(102, "2026-10-26T18:00:00Z");
    await event(102, "2026-10-27");
    await request(102, "2026-10-29", 0.4);
    // This week: alice passes $5 on Tuesday; carol has a 1M-token grant and reaches 99% of it on Wednesday.
    await request(100, "2026-11-02", 3);
    await request(100, "2026-11-03", 2.5);
    await directory.recordGrant({ githubId: 102, tokensPerWeek: 1_000_000, usdPerWeek: undefined });
    await request(102, "2026-11-03", 0.2, 500_000);
    await request(102, "2026-11-04T09:00:00Z", 0.3, 495_000);
    // The admin, every day, heavily.
    for (let day = at("2026-10-12"); day <= NOW; day += DAY) {
      await request(ADMIN_ID, new Date(day).toISOString(), 50, 60_000_000);
      await event(ADMIN_ID, new Date(day).toISOString());
    }
    return { service, cookie: await adminCookie(service) };
  }

  it("counts weekly actives on 3+ days and on any day", async () => {
    const { service, cookie } = await scenario();
    const rows = await csv(service, cookie, "weekly-active");
    assert.equal(rows.length, 8);
    const byWeek = Object.fromEntries(rows.map((row) => [row.week_start, [Number(row.active_3_plus_days), Number(row.active_any_day)]]));
    assert.deepEqual(byWeek["2026-09-14"], [0, 0]);
    assert.deepEqual(byWeek["2026-10-12"], [1, 2]);
    assert.deepEqual(byWeek["2026-10-19"], [0, 1]);
    assert.deepEqual(byWeek["2026-10-26"], [1, 2]);
    assert.deepEqual(byWeek["2026-11-02"], [0, 2]);
  });

  it("shows retention by sign-up week for weeks that have ended", async () => {
    const { service, cookie } = await scenario();
    const rows = await csv(service, cookie, "retention");
    assert.deepEqual(
      rows.map((row) => [row.signup_week, row.people, row.week_1_active, row.week_1_share, row.week_2_active, row.week_2_share, row.week_4_active]),
      [
        ["2026-10-26", "1", "", "", "", "", ""],
        ["2026-10-12", "2", "1", "0.5", "1", "0.5", ""],
      ],
    );
  });

  it("reports cost per person per week with the median and the top 10", async () => {
    const { service, cookie } = await scenario();
    const weeks = Object.fromEntries((await csv(service, cookie, "weekly-cost")).map((row) => [row.week_start, row]));
    assert.equal(weeks["2026-11-02"]!.people, "2");
    assert.equal(Number(weeks["2026-11-02"]!.total_usd), 6);
    assert.equal(Number(weeks["2026-11-02"]!.median_usd_per_person), 3);
    assert.equal(Number(weeks["2026-10-26"]!.median_usd_per_person), 0.35);
    assert.equal(weeks["2026-10-19"]!.people, "1");
    const top = await csv(service, cookie, "top-cost");
    assert.deepEqual(top.map((row) => [row.week_start, row.rank, row.github_login, row.cost_usd]), [
      ["2026-11-02", "1", "alice", "5.5"],
      ["2026-11-02", "2", "carol", "0.5"],
    ]);
    const earlier = await csv(service, cookie, "top-cost", "?week=2026-10-26");
    assert.deepEqual(earlier.map((row) => row.github_login), ["carol", "bob"]);
  });

  it("lists who reached the token or dollar allowance, and on which day", async () => {
    const { service, cookie } = await scenario();
    const rows = await csv(service, cookie, "limits");
    assert.deepEqual(
      rows.map((row) => [row.week_start, row.github_login, row.reached_on, row.reached, row.token_allowance, row.usd_allowance]),
      [
        ["2026-11-02", "alice", "2026-11-03", "usd", "50000000", "5"],
        ["2026-11-02", "carol", "2026-11-04", "tokens", "1000000", "5"],
      ],
    );
  });

  it("counts referred people who became paid and referrers who paid", async () => {
    const service = await createService();
    const directory = service.directory();
    const admit = (githubId: number, login: string, referralCode?: string, networkHash?: string) =>
      directory.admit({ githubId, login, isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, maxActive: 100, referralCode, networkHash, now: NOW });
    await admit(100, "ref", undefined, "net-100");
    await admit(101, "pal", "ref", "net-101");
    await directory.recordPayment({ id: "in_pal", githubId: 101, kind: "pro", amountCents: 500, at: NOW });
    await directory.recordPayment({ id: "cs_pal", githubId: 101, kind: "topup", amountCents: 300, at: NOW });
    await directory.recordPayment({ id: "in_ref", githubId: 100, kind: "pro", amountCents: 500, at: NOW });
    const cookie = await adminCookie(service);
    const [row] = await csv(service, cookie, "referrals");
    assert.equal(row!.signups, "1");
    assert.equal(row!.became_paid, "1");
    assert.equal(row!.became_paid_subscription, "1");
    assert.equal(row!.became_paid_topup, "1");
    assert.equal(row!.referrer_paid, "1");
  });

  it("shows cap hits per week for the last 8 weeks, split by paid", async () => {
    const { service, cookie } = await scenario();
    const rows = await csv(service, cookie, "cap-hits");
    assert.equal(rows.length, 8);
    const byWeek = Object.fromEntries(rows.map((row) => [row.week_start, [Number(row.capped_free), Number(row.capped_paid)]]));
    assert.deepEqual(byWeek["2026-09-14"], [0, 0]);
    assert.deepEqual(byWeek["2026-10-12"], [0, 1]);
    assert.deepEqual(byWeek["2026-10-19"], [1, 0]);
    assert.deepEqual(byWeek["2026-11-02"], [1, 1]);
    const response = await service.request("GET", "/admin/people/plan-week", { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { people: unknown[]; total: number; capHits: Array<{ weekStart: string; cappedFree: number; cappedPaid: number }> };
    assert.equal(body.capHits.length, 8);
    const week = (start: string) => body.capHits.find((entry) => entry.weekStart === start);
    assert.deepEqual(week("2026-10-12"), { weekStart: "2026-10-12", cappedFree: 0, cappedPaid: 1 });
    assert.deepEqual(week("2026-10-19"), { weekStart: "2026-10-19", cappedFree: 1, cappedPaid: 0 });
    assert.deepEqual(week("2026-11-02"), { weekStart: "2026-11-02", cappedFree: 1, cappedPaid: 1 });
  });

  it("shows global spend against the caps, with admins kept apart", async () => {
    const { service, cookie } = await scenario();
    const [row] = await csv(service, cookie, "spend");
    assert.equal(Number(row!.week_usd), 6);
    assert.equal(row!.weekly_cap_usd, "2000");
    assert.equal(row!.total_cap_usd, "7000");
    assert.ok(Number(row!.admin_week_usd) > 100);
    assert.equal(row!.paused, "false");
    assert.equal(row!.admitted, "3");
    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    await service.request("POST", "/admin/pause", { headers: { cookie: await adminCookie(service) } });
    assert.equal((await csv(service, cookie, "spend"))[0]!.paused, "true");
  });

  it("builds the roll-up from an existing log the same as it keeps it", async () => {
    const { service } = await scenario();
    const entry = directoryEntry(service);
    const read = () => entry.state.db.prepare("SELECT * FROM daily_activity ORDER BY day, github_id").all();
    const live = read();
    assert.ok(live.length > 0);
    entry.state.db.exec("DELETE FROM daily_activity; DELETE FROM settings WHERE key = 'rollup:daily_activity'");
    entry.object = new entry.object.constructor(entry.state, service.env);
    assert.deepEqual(read(), live);
  });

  it("copies admin grants for the limit table", async () => {
    const service = await createService();
    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) });
    const grants = () => directoryEntry(service).state.db.prepare("SELECT * FROM grants").all().map((row) => ({ ...row }));
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { tokensPerWeek: 1_000_000 } });
    assert.deepEqual(grants(), [{ github_id: 100, weekly_tokens: 1_000_000, weekly_usd: null }]);
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { usdPerWeek: 2 } });
    assert.deepEqual(grants(), [{ github_id: 100, weekly_tokens: 1_000_000, weekly_usd: 2 }]);
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { tokensPerWeek: null, usdPerWeek: null } });
    assert.deepEqual(grants(), []);
  });
});

describe("admin dashboard daily retention", () => {
  /**
   * NOW is Wednesday 2026-11-04 12:00 UTC. Sign-up day 10-20: alice (D0, D1, D14), bob (D2 only),
   * dave (never), carol (blocked, D1) and the admin (every day). Sign-up day 11-02: erin (D0, a
   * session event but no request on D1, and D2, which is today and hasn't ended). gina signed up
   * today and made a request: a row with no cells yet. frank signed up 10-25 and is blocked.
   */
  async function retentionScenario(): Promise<{ service: Service; cookie: string }> {
    const service = await createService();
    const directory = service.directory();
    const admit = (githubId: number, login: string, when: string, isAdmin = false) =>
      directory.admit({ githubId, login, isAdmin, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, maxActive: 100, now: at(when) });
    const request = (githubId: number, when: string) =>
      directory.recordRequest({
        githubId,
        isAdmin: githubId === ADMIN_ID,
        at: at(when),
        model: MODEL,
        promptTokens: 1000,
        completionTokens: 0,
        cachedTokens: 0,
        chargedTokens: 1000,
        costUsd: 0.01,
        status: "ok",
        latencyMs: 100,
      });
    await admit(ADMIN_ID, "owner", "2026-10-20T08:00:00Z", true);
    await admit(100, "alice", "2026-10-20T09:00:00Z");
    await admit(101, "bob", "2026-10-20T23:30:00Z");
    await admit(102, "carol", "2026-10-20T10:00:00Z");
    await admit(103, "dave", "2026-10-20T11:00:00Z");
    await admit(104, "erin", "2026-11-02T07:00:00Z");
    await admit(105, "frank", "2026-10-25T07:00:00Z");
    await admit(106, "gina", "2026-11-04T08:00:00Z");
    await request(106, "2026-11-04T09:00:00Z");
    await request(100, "2026-10-20T09:30:00Z");
    await request(100, "2026-10-21");
    await request(100, "2026-11-03");
    await request(101, "2026-10-22");
    await request(102, "2026-10-21");
    await request(105, "2026-10-25T08:00:00Z");
    await request(104, "2026-11-02T08:00:00Z");
    await directory.recordEvents(104, [{ id: "r1", type: "session.start", sessionId: "s", at: at("2026-11-03"), props: {} }], NOW);
    await request(104, "2026-11-04T10:00:00Z");
    for (let day = at("2026-10-20"); day <= NOW; day += DAY) await request(ADMIN_ID, new Date(day).toISOString());
    const db = directoryEntry(service).state.db;
    db.prepare("UPDATE people SET status = 'blocked' WHERE github_id IN (102, 105)").run();
    return { service, cookie: await adminCookie(service) };
  }

  it("computes the share active on each day after sign-up, blank until the day has ended, without admins or blocked accounts", async () => {
    const { service, cookie } = await retentionScenario();
    const rows = await csv(service, cookie, "retention-daily");
    assert.deepEqual(Object.keys(rows[0]!), ["cohort", "size", "d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d14"]);
    const third = String(Math.round((1 / 3) * 1e6) / 1e6);
    assert.deepEqual(
      rows.map((row) => Object.values(row)),
      [
        ["2026-11-04", "1", "", "", "", "", "", "", "", "", ""],
        ["2026-11-02", "1", "1", "0", "", "", "", "", "", "", ""],
        ["2026-10-20", "3", third, third, third, "0", "0", "0", "0", "0", third],
      ],
    );

    const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const metrics = (await (await service.request("GET", "/admin/metrics", { headers: { cookie: await adminCookie(service) } })).json()) as { cohorts: Array<{ day: string; size: number; d: Record<string, number | null> }> };
    assert.deepEqual(metrics.cohorts, [
      { day: "2026-11-04", size: 1, d: { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null, 14: null } },
      { day: "2026-11-02", size: 1, d: { 0: 1, 1: 0, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null, 14: null } },
      { day: "2026-10-20", size: 3, d: { 0: 0.3333, 1: 0.3333, 2: 0.3333, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 14: 0.3333 } },
    ]);
  });
});

describe("admin dashboard install funnel", () => {
  it("shows scripts served → installs → sign-ups → first request → active, per day and per week, with a CSV", async () => {
    const service = await createService();
    const directory = service.directory();
    const post = async (kind: "download" | "install", body: Record<string, unknown>, when: string, times = 1) => {
      service.clock.now = at(when);
      for (let i = 0; i < times; i++) assert.equal((await service.request("POST", `/v1/telemetry/${kind}`, { body, ip: `192.0.2.${i}` })).status, 204);
    };
    const install = { os: "darwin", arch: "arm64", mode: "laptop", dlVersion: "0.13.0", result: "ok", via: "home" };
    await post("download", { route: "home", client: "curl" }, "2026-11-03", 5);
    await post("download", { route: "invite", client: "wget" }, "2026-11-03", 2);
    await post("download", { route: "run", client: "curl" }, "2026-11-04", 3);
    await post("download", { route: "home", client: "curl" }, "2026-10-28", 4);
    await post("install", install, "2026-11-03", 4);
    await post("install", { ...install, os: "linux", arch: "x64", mode: "server", result: "failed", failedStep: "dl_up" }, "2026-11-03", 2);
    await post("install", { ...install, result: "failed", failedStep: "node" }, "2026-11-04");
    await post("install", { ...install, os: "linux", result: "failed", failedStep: "preflight", failedReason: "arm32" }, "2026-11-04");
    service.clock.now = NOW;
    const admit = (githubId: number, login: string, when: string, isAdmin = false) =>
      directory.admit({ githubId, login, isAdmin, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, maxActive: 100, now: at(when) });
    await admit(ADMIN_ID, "owner", "2026-11-03", true);
    await admit(100, "alice", "2026-11-03");
    await admit(101, "bob", "2026-11-03");
    await admit(102, "carol", "2026-10-28");
    const request = (githubId: number, when: string) =>
      directory.recordRequest({ githubId, isAdmin: githubId === ADMIN_ID, at: at(when), model: MODEL, promptTokens: 10, completionTokens: 0, cachedTokens: 0, chargedTokens: 10, costUsd: 0.01, status: "ok", latencyMs: 100 });
    await request(100, "2026-11-03");
    await request(100, "2026-11-04");
    await request(102, "2026-10-28");
    await request(102, "2026-10-29");
    await request(102, "2026-10-30");
    await request(102, "2026-11-04");
    await request(ADMIN_ID, "2026-11-03");

    const cookie = await adminCookie(service);
    const rows = await csv(service, cookie, "install-funnel");
    const row = (period: string, start: string) => rows.find((r) => r.period === period && r.start === start)!;
    assert.equal(rows.filter((r) => r.period === "day").length, 14);
    assert.equal(rows.filter((r) => r.period === "week").length, 8);
    assert.deepEqual(row("day", "2026-11-03"), {
      period: "day", start: "2026-11-03", scripts_served: "7", served_home: "5", served_invite: "2", served_private_invite: "0", served_continue: "0", served_run: "0",
      installs_ok: "4", installs_failed: "2", signed_up: "2", first_request: "1", active: "1",
    });
    assert.deepEqual(
      [row("day", "2026-11-04").scripts_served, row("day", "2026-11-04").installs_failed, row("day", "2026-11-04").active],
      ["3", "2", "2"],
    );
    const thisWeek = row("week", "2026-11-02");
    assert.deepEqual([thisWeek.scripts_served, thisWeek.installs_ok, thisWeek.installs_failed, thisWeek.signed_up, thisWeek.first_request, thisWeek.active], ["10", "4", "4", "2", "1", "0"]);
    const lastWeek = row("week", "2026-10-26");
    assert.deepEqual([lastWeek.scripts_served, lastWeek.signed_up, lastWeek.first_request, lastWeek.active], ["4", "1", "1", "1"], "carol: 3 request days");

    const installs = await csv(service, cookie, "installs");
    assert.deepEqual(
      installs.map((r) => [r.kind, r.os, r.arch, r.mode, r.step, r.ok, r.failed]),
      [
        ["system", "darwin", "arm64", "laptop", "", "4", "1"],
        ["system", "linux", "x64", "server", "", "0", "2"],
        ["system", "linux", "arm64", "laptop", "", "0", "1"],
        ["failed_step", "", "", "", "dl_up", "", "2"],
        ["failed_step", "", "", "", "node", "", "1"],
        ["failed_step", "", "", "", "preflight:arm32", "", "1"],
      ],
    );
  });
});

describe("admin dashboard privacy", () => {
  // Columns that hold anything but counts, tokens, cost, time or who: never read by the dashboard.
  const FORBIDDEN = ["props", "session_id", "type", "model", "status", "received_at", "latency_ms", "note", "code_hash", "device_id", "old_value", "new_value", "changed_by_login"];
  const TABLES = new Set(["daily_activity", "people", "grants", "spend_weeks", "settings", "json_each", "queue", "queue_runs", "referrals", "subscriptions", "payments", "upstream_daily", "upstream_people", "upstream_timings", "download_daily", "install_daily", "refused_days", "provider_credit_weeks", "share_weeks", "dashboard_csv_cache", "internal_accounts"]);

  it("reads only allowed tables and columns", async () => {
    const { DASHBOARD_COLUMNS } = await import("../src/dashboard-data.js");
    const service = await createService();
    const cookie = await adminCookie(service);
    const { state } = directoryEntry(service);
    const db = state.db as DatabaseSync & { setAuthorizer?: (callback: ((...args: unknown[]) => number) | null) => void };

    // Every statement the Directory runs while the CSVs are served (the home page's own queries
    // are held to ADMIN_HOME_COLUMNS in home.test.ts).
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((query: string) => {
      statements.push(query);
      return prepare(query);
    }) as typeof db.prepare;
    // Where node:sqlite has it, SQLite itself reports each column read (while preparing, so a
    // read belongs to the statement being prepared).
    const reads: string[] = [];
    db.setAuthorizer?.((action, table, column) => {
      if (action === SQLITE_READ) reads.push(`${table}.${column}`);
      return SQLITE_OK;
    });
    try {
      for (const table of ["spend", "weekly-active", "retention", "retention-daily", "weekly-cost", "top-cost", "limits", "cap-hits", "queue", "referrals", "funnel", "install-funnel", "installs", "paid", "upstreams"]) await csv(service, cookie, table);
    } finally {
      db.prepare = prepare;
      db.setAuthorizer?.(null);
    }

    assert.ok(statements.length > 0);
    for (const statement of statements) {
      // ENG-385: the routing gate reads which upstreams served a model in the last 24h (the canary
      // cap). No person data, no request rows: the model id names the upstream's traffic, not
      // anyone. Both its columns are listed below, so the authorizer holds it to them too.
      if (/\bFROM\s+upstream_last_ok\b/i.test(statement)) continue;
      // The one status the dashboard reads: blocked accounts are left out of the daily cohorts
      // (people.status, held to DASHBOARD_COLUMNS by the authorizer below).
      const code = statement.replaceAll("p.status != 'blocked'", "").replace(/'[^']*'/g, "''").replace(/\/\*.*?\*\//g, "");
      for (const word of FORBIDDEN) assert.doesNotMatch(code, new RegExp(`\\b${word}\\b`, "i"), `${word} in: ${statement}`);
      const ctes = new Set([...code.matchAll(/\b(\w+)\s+AS\s*\(/gi)].map((match) => match[1]!.toLowerCase()));
      for (const match of code.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)) {
        const table = match[1]!.toLowerCase();
        assert.ok(TABLES.has(table) || ctes.has(table), `table ${table} in: ${statement}`);
      }
    }
    if (db.setAuthorizer) {
      assert.ok(reads.length > 0);
      const allowedIn = (columns: Readonly<Record<string, readonly string[]>>) =>
        new Set(Object.entries({ ...columns, json_each: ["value"] }).flatMap(([table, list]) => [...list, ""].map((column) => `${table}.${column}`)));
      // The gate's table is read too, so its columns are held to a list: upstream, model and at.
      const allowed = allowedIn({ ...DASHBOARD_COLUMNS, upstream_last_ok: ["upstream", "model", "at"], dashboard_csv_cache: ["name", "body", "built_at"] });
      for (const read of new Set(reads)) {
        const [table] = read.split(".");
        if (table === "null" || table === "undefined") continue; // subquery and CTE columns
        assert.ok(allowed.has(read), `reads ${read}`);
      }
    }
  });
});

describe("admin dashboard tokens and people per upstream", () => {
  /**
   * NOW is Wednesday 2026-11-04 (the week from Monday 11-02). Last week: alice on OpenRouter
   * (10-28) and carol on Luminal (10-29). This week: alice on Luminal and OpenAI, bob on Luminal
   * twice, and the admin on OpenAI (in the tokens, not in the people).
   */
  async function upstreamScenario(): Promise<{ service: Service; cookie: string }> {
    const service = await createService();
    const directory = service.directory();
    const admit = (githubId: number, login: string, isAdmin = false) =>
      directory.admit({ githubId, login, isAdmin, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, maxActive: 100, now: at("2026-10-20") });
    await admit(ADMIN_ID, "owner", true);
    await admit(100, "alice");
    await admit(101, "bob");
    await admit(102, "carol");
    const request = (githubId: number, when: string, upstream: "openai" | "luminal" | "openrouter", prompt: number, cached: number, out: number, usd: number) =>
      directory.recordRequest({
        githubId,
        isAdmin: githubId === ADMIN_ID,
        at: at(when),
        model: upstream === "openai" ? "openai/gpt-6-mini" : MODEL,
        promptTokens: prompt,
        completionTokens: out,
        cachedTokens: cached,
        chargedTokens: prompt + out,
        costUsd: usd,
        status: "ok",
        latencyMs: 100,
        upstream,
        creditUsd: upstream === "openrouter" ? 0 : usd,
      });
    await request(100, "2026-10-28", "openrouter", 1000, 200, 50, 0.01);
    await request(102, "2026-10-29", "luminal", 500, 0, 10, 0.001);
    await request(100, "2026-11-03", "luminal", 2000, 1500, 300, 0.02);
    await request(100, "2026-11-04", "openai", 4000, 0, 600, 0.05);
    await request(101, "2026-11-04T01:00:00Z", "luminal", 1000, 500, 40, 0.005);
    await request(101, "2026-11-04T02:00:00Z", "luminal", 2000, 500, 60, 0.005);
    await request(ADMIN_ID, "2026-11-04", "openai", 10_000, 0, 1000, 0.1);
    return { service, cookie: await adminCookie(service) };
  }

  const pick = (rows: Array<Record<string, string>>, window: string, upstream: string) => {
    const row = rows.find((r) => r.window === window && r.upstream === upstream)!;
    return [row.users, row.requests, row.prompt_tokens, row.cached_tokens, row.completion_tokens];
  };

  it("sums tokens in, cached and out, and counts people (admins left out), per upstream and in total", async () => {
    const { service, cookie } = await upstreamScenario();
    const rows = await csv(service, cookie, "upstreams");
    // This week.
    assert.deepEqual(pick(rows, "week", "openai"), ["1", "2", "14000", "0", "1600"]);
    assert.deepEqual(pick(rows, "week", "luminal"), ["2", "3", "5000", "2500", "400"]);
    assert.deepEqual(pick(rows, "week", "openrouter"), ["0", "0", "0", "0", "0"]);
    assert.deepEqual(pick(rows, "week", "total"), ["2", "5", "19000", "2500", "2000"], "alice counted once across two upstreams");
    // All time, from the first request.
    assert.deepEqual(pick(rows, "all_time", "openrouter"), ["1", "1", "1000", "200", "50"]);
    assert.deepEqual(pick(rows, "all_time", "luminal"), ["3", "4", "5500", "2500", "410"]);
    assert.deepEqual(pick(rows, "all_time", "openai"), ["1", "2", "14000", "0", "1600"]);
    assert.deepEqual(pick(rows, "all_time", "total"), ["3", "7", "20500", "2700", "2060"]);
    // Today.
    assert.deepEqual(pick(rows, "today", "luminal"), ["1", "2", "3000", "1000", "100"]);
    // All time has no timings (kept 15 days); the totals' cash and credit add up.
    const allTotal = rows.find((r) => r.window === "all_time" && r.upstream === "total")!;
    assert.equal(allTotal.ttft_median_ms, "");
    assert.equal(Number(allTotal.cash_usd), 0.01);
    assert.ok(Math.abs(Number(allTotal.credit_usd) - 0.181) < 1e-9);
  });

  it("keeps completion tokens and people with each request", async () => {
    const { service } = await upstreamScenario();
    const db = directoryEntry(service).state.db;
    const today = Math.floor(NOW / DAY);
    assert.deepEqual({ ...db.prepare("SELECT completion_tokens FROM upstream_daily WHERE day = ? AND upstream = 'openai'").get(today) }, { completion_tokens: 1600 });
    const day = (iso: string) => Math.floor(at(iso) / DAY);
    assert.deepEqual(
      db.prepare("SELECT upstream, github_id, first_day, last_day FROM upstream_people ORDER BY upstream, github_id").all().map((row) => ({ ...row })),
      [
        { upstream: "luminal", github_id: 100, first_day: day("2026-11-03"), last_day: day("2026-11-03") },
        { upstream: "luminal", github_id: 101, first_day: day("2026-11-04"), last_day: day("2026-11-04") },
        { upstream: "luminal", github_id: 102, first_day: day("2026-10-29"), last_day: day("2026-10-29") },
        { upstream: "openai", github_id: 100, first_day: day("2026-11-04"), last_day: day("2026-11-04") },
        { upstream: "openrouter", github_id: 100, first_day: day("2026-10-28"), last_day: day("2026-10-28") },
      ],
      "one row per person per upstream with the first and last day, and none for admins",
    );
    // A later request moves the last day on.
    await service.directory().recordRequest({ githubId: 102, isAdmin: false, at: NOW, model: MODEL, promptTokens: 1, completionTokens: 1, cachedTokens: 0, chargedTokens: 2, costUsd: 0, status: "ok", latencyMs: 1, upstream: "luminal" });
    assert.deepEqual({ ...db.prepare("SELECT first_day, last_day FROM upstream_people WHERE upstream = 'luminal' AND github_id = 102").get() }, { first_day: day("2026-10-29"), last_day: day("2026-11-04") });
  });

  it("builds completion tokens, missing days and people from the request log once, the same as it keeps them", async () => {
    const { service, cookie } = await upstreamScenario();
    const entry = directoryEntry(service);
    const db = entry.state.db;
    const read = () => ({
      daily: db.prepare("SELECT * FROM upstream_daily ORDER BY day, upstream").all().map((row) => ({ ...row })),
      people: db.prepare("SELECT * FROM upstream_people ORDER BY upstream, github_id").all().map((row) => ({ ...row })),
    });
    const live = read();
    assert.equal(live.daily.length, 5);
    const restart = () => {
      entry.object = new entry.object.constructor(entry.state, service.env);
    };
    // The log as it was before this change: no completion tokens, no people, and the days before
    // upstream_daily existed missing from it.
    const before = () => {
      db.exec(`UPDATE upstream_daily SET completion_tokens = 0; DELETE FROM upstream_daily WHERE day < ${Math.floor(at("2026-11-03") / DAY)}; DELETE FROM upstream_people`);
      db.exec("DELETE FROM settings WHERE key = 'rollup:upstream_tokens_people'");
    };
    before();
    restart();
    assert.deepEqual(read(), live);
    // Once only: a later start leaves the tables alone.
    db.exec("DELETE FROM upstream_people");
    restart();
    assert.equal(read().people.length, 0);
    // And running it again on built tables changes nothing.
    db.exec("DELETE FROM settings WHERE key = 'rollup:upstream_tokens_people'");
    restart();
    restart();
    assert.deepEqual(read(), live);
    assert.deepEqual(pick(await csv(service, cookie, "upstreams"), "all_time", "total"), ["3", "7", "20500", "2700", "2060"]);
  });

  it("shows compact numbers", async () => {
    const { compact } = await import("../src/dashboard-page.js");
    assert.deepEqual(
      [0, 412, 999, 1000, 2060, 12_345, 412_000_000, 2_300_000_000, 999_999, 41_249_999].map(compact),
      ["0", "412", "999", "1k", "2.06k", "12.3k", "412M", "2.3B", "1M", "41.2M"],
    );
  });
});
