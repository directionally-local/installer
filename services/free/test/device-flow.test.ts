import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adminSignIn, ADMIN_ID, approveTerminal, authorize, authorizeWith, consentTicket, cookieHeader, createInvite, createService, errorCode, startBrowserFlow, submitDetails, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";

/** POST /device/consent, same-origin, with (or without) the browser's cookies. */
const consent = (service: Service, browserCookie: string | undefined, ticket: string, decision: string) =>
  service.request("POST", "/device/consent", { form: { ticket, decision }, headers: { origin: "https://free.test", ...(browserCookie ? { cookie: browserCookie } : {}) } });

describe("device code", () => {
  it("issues an RFC 8628 code with a verification link", async () => {
    const service = await createService();
    const response = await service.request("POST", "/v1/device/code", { body: {} });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.match(String(body.user_code), /^[A-Z]{4}-[0-9]{4}$/);
    assert.equal(typeof body.device_code, "string");
    assert.ok(String(body.device_code).length >= 40);
    assert.equal(body.verification_uri, "https://free.test/device");
    assert.equal(body.verification_uri_complete, `https://free.test/device?user_code=${body.user_code}`);
    assert.equal(body.interval, 5);
    assert.equal(body.expires_in, 900);
  });

  it("rate-limits code requests per IP", async () => {
    const service = await createService();
    for (let index = 0; index < 60; index++) assert.equal((await service.request("POST", "/v1/device/code", { body: {} })).status, 200);
    const limited = await service.request("POST", "/v1/device/code", { body: {} });
    assert.equal(limited.status, 429);
    const body = (await limited.json()) as { error: { code: string; retryAfter: number } };
    assert.equal(body.error.code, "rate_limited");
    assert.ok(body.error.retryAfter > 0);
    assert.equal((await service.request("POST", "/v1/device/code", { body: {}, ip: "198.51.100.1" })).status, 200);
  });
});

describe("polling", () => {
  it("is pending, then slow_down when too fast, then pending again after the interval", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string };
    const poll = () => service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
    assert.equal(await errorCode(await poll()), "authorization_pending");
    service.clock.now += 1000;
    const fast = await poll();
    assert.equal(fast.status, 400);
    const body = (await fast.json()) as { error: { code: string; interval: number } };
    assert.equal(body.error.code, "slow_down");
    assert.equal(body.error.interval, 10);
    service.clock.now += 10_000;
    assert.equal(await errorCode(await poll()), "authorization_pending");
  });

  it("expires after fifteen minutes", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string; user_code: string };
    service.clock.now += 14 * 60_000;
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending", "still good after 14 minutes");
    assert.match(await (await service.request("GET", `/device?user_code=${issued.user_code}`)).text(), new RegExp(issued.user_code));
    service.clock.now += 60_001;
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "expired_token");
    const page = await service.request("GET", `/device?user_code=${issued.user_code}`);
    assert.match(await page.text(), /unknown or has expired/);
  });

  it("treats an unknown device code as expired", async () => {
    const service = await createService();
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: "nope" } })), "expired_token");
  });
});

describe("browser sign-in", () => {
  it("signs an admin in without an invite and pays out tokens once", async () => {
    const service = await createService();
    const flow = await startBrowserFlow(service.request, { id: ADMIN_ID, login: "owner" });
    assert.match(flow.page, /signed in/);
    const first = await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } });
    assert.equal(first.status, 200);
    const tokens = (await first.json()) as Record<string, unknown>;
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 3600);
    assert.equal(typeof tokens.access_token, "string");
    assert.equal(typeof tokens.refresh_token, "string");
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })), "expired_token");
  });

  it("shows the person's invite link and what it earns once signed in, as selectable text", async () => {
    const service = await createService();
    const flow = await startBrowserFlow(service.request, { id: ADMIN_ID, login: "Owner" });
    assert.match(flow.page, /Signed in as Owner\. Return to your terminal; you can close this tab\./);
    assert.match(flow.page, /<strong>Invite friends and you both get \+10M tokens a week\.<\/strong>/);
    assert.match(flow.page, /Your invite link: <code class="link-text" style="user-select: all;[^"]*">https:\/\/dl\.new\/r\/owner<\/code>/);
    assert.match(flow.page, /up to \+50M a week/);
    assert.doesNotMatch(flow.page, /<script|<button/, "the CSP allows no scripts, so no Copy button");
    // The same link /v1/me gives.
    const tokens = (await (await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })).json()) as { access_token: string };
    const me = (await (await service.request("GET", "/v1/me", { token: tokens.access_token })).json()) as { referral: { link: string } };
    assert.equal(me.referral.link, "https://dl.new/r/owner");
  });

  it("leaves the invite out when invites earn nothing", async () => {
    const service = await createService({ REFERRAL_BONUS_TOKENS: "0" });
    const flow = await startBrowserFlow(service.request, { id: ADMIN_ID, login: "owner" });
    assert.match(flow.page, /Signed in as owner\./);
    assert.doesNotMatch(flow.page, /Invite friends/);
  });

  it("shows the code, the product name and what is collected before GitHub", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string };
    const page = await service.request("GET", `/device?user_code=${issued.user_code.toLowerCase().replace("-", "")}`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, new RegExp(issued.user_code));
    assert.match(html, /<h1>Sign in to dl<\/h1>/);
    assert.match(html, /<title>Confirm sign-in · dl<\/title>/);
    assert.match(html, /Continue with GitHub/);
    assert.match(html, /This isn't my code/);
    assert.match(html, /never store your prompts, completions, code, file paths\s+or file contents/);
    assert.match(html, /href="https:\/\/directionallylocal\.com\/privacy\/"/);
    assert.doesNotMatch(html, /<script/);
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /font-src https:\/\/dl\.new;/);
    assert.doesNotMatch(csp, /script-src/);
  });

  it("the confirm page lets its GitHub button reach github.com (form-action), and no other page widens it", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string };
    const confirm = await service.request("GET", `/device?user_code=${issued.user_code}`);
    const csp = confirm.headers.get("content-security-policy") ?? "";
    // /device/authorize answers the form with a 302 to github.com; the browser blocks a form-action
    // destination that isn't listed, and by then the code has been spent (every terminal sign-in broke).
    assert.match(csp, /form-action 'self' https:\/\/github\.com/);
    assert.doesNotMatch(csp, /script-src/);
    const entry = await service.request("GET", "/device");
    assert.match(entry.headers.get("content-security-policy") ?? "", /form-action 'self';/, "the code-entry page keeps the strict policy");
  });

  it("links the privacy policy and terms on the sign-in pages", async () => {
    const service = await createService();
    const entry = await (await service.request("GET", "/device")).text();
    assert.match(entry, /<a href="https:\/\/directionallylocal\.com\/privacy\/">Privacy<\/a> · <a href="https:\/\/directionallylocal\.com\/terms\/">Terms<\/a>/);
    const done = await (await service.request("GET", "/device/callback?error=access_denied&state=x")).text();
    assert.match(done, /directionallylocal\.com\/privacy\//);
  });

  it("binds the OAuth state to the device code and the browser that started it", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    const { state, cookie, location } = await authorize(service.request, issued.user_code);
    assert.match(location, /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
    assert.match(location, /redirect_uri=https%3A%2F%2Ffree\.test%2Fdevice%2Fcallback/);
    assert.match(cookie, /^__Host-dl_oauth=/);
    const code = encodeURIComponent(JSON.stringify({ id: 42, login: "mallory" }));

    // Without the browser cookie, or with a made-up state, the callback is refused.
    assert.equal((await service.request("GET", `/device/callback?code=${code}&state=${state}`)).status, 400);
    assert.equal((await service.request("GET", `/device/callback?code=${code}&state=madeup`, { headers: { cookie } })).status, 400);
    // Another browser's cookie doesn't fit this state.
    const other = await authorize(service.request, issued.user_code);
    assert.equal((await service.request("GET", `/device/callback?code=${code}&state=${state}`, { headers: { cookie: other.cookie } })).status, 400);
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending");

    // The right pair works once; a replay is refused.
    const ok = await service.request("GET", `/device/callback?code=${code}&state=${other.state}`, { headers: { cookie: other.cookie } });
    assert.equal(ok.status, 200);
    assert.equal((await service.request("GET", `/device/callback?code=${code}&state=${other.state}`, { headers: { cookie: other.cookie } })).status, 400);
  });

  /** POST /device/consent from a given jar, same-origin. */

  it("ENG-410: signs in only from the confirm page's own form, never from a link", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    // A link (GET) does nothing at all.
    const link = await service.request("GET", `/device/authorize?user_code=${issued.user_code}`);
    assert.equal(link.status, 405);
    assert.equal(link.headers.get("location"), null);
    // The confirm page sets a cookie bound to this browser and this code.
    const confirm = await service.request("GET", `/device?user_code=${issued.user_code}`);
    const cookie = confirm.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_confirm="));
    assert.ok(cookie, "a confirm cookie");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    // A POST without it (or from another site) is refused, and nothing opened.
    const noCookie = await service.request("POST", "/device/authorize", { form: { user_code: issued.user_code }, headers: { origin: "https://free.test" } });
    assert.equal(noCookie.status, 403);
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: issued.user_code }, headers: { cookie: cookie.split(";")[0]!, origin: "https://evil.example" } })).status, 403);
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: "ABCD-9999" }, headers: { cookie: cookie.split(";")[0]!, origin: "https://free.test" } })).status, 400, "the grant is for its own code");
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending");
  });

  it("ENG-410: a grant from another browser's confirm page fails", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string };
    // Browser B gets its own grant for A's code, but A's browser's grant is what A's form would carry.
    const b = await service.request("GET", `/device?user_code=${issued.user_code}`);
    const bCookie = b.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_confirm="))!.split(";")[0]!;
    const a = await service.request("GET", `/device?user_code=${issued.user_code}`);
    const aCookie = a.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_confirm="))!.split(";")[0]!;
    const ok = await service.request("POST", "/device/authorize", { form: { user_code: issued.user_code }, headers: { cookie: aCookie, origin: "https://free.test" } });
    assert.equal(ok.status, 302);
    // The first use spent every grant for the code: B's now goes nowhere.
    const again = await service.request("POST", "/device/authorize", { form: { user_code: issued.user_code }, headers: { cookie: bCookie, origin: "https://free.test" } });
    assert.notEqual(again.status, 302);
  });

  it("ENG-410: after GitHub, the terminal waits for the person to approve it", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    const { state, cookie: oauth } = await authorize(service.request, issued.user_code);
    const callback = await service.request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: 100, login: "alice" }))}&state=${state}`, { headers: { cookie: oauth } });
    const page = await callback.text();
    assert.equal(callback.status, 200);
    assert.match(page, /<title>Approve this terminal · dl<\/title>/);
    assert.match(page, /Signed in as <strong>alice<\/strong>/);
    assert.match(page, new RegExp(issued.user_code));
    assert.match(page, /<form method="post" action="\/device\/consent">/);
    assert.match(page, /Not me \/ cancel/);
    // Signed in on GitHub is not approved: the terminal keeps waiting.
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending");
    // The consent form must come from the page, and with its one-time ticket.
    const ticket = consentTicket(page)!;
    // The right ticket from another browser (no `__Host-dl_oauth`) is refused, and stays unspent.
    assert.equal((await consent(service, undefined, ticket, "approve")).status, 403);
    assert.equal((await consent(service, "__Host-dl_oauth=someone-else", ticket, "approve")).status, 403);
    assert.equal((await service.request("POST", "/device/consent", { form: { ticket, decision: "approve" }, headers: { cookie: oauth, origin: "https://evil.example" } })).status, 403);
    assert.equal((await consent(service, oauth, "not-a-ticket", "approve")).status, 403, "a made-up ticket");
    service.clock.now += 5000;
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending");

    const approved = await approveTerminal(service.request, page, "approve", oauth);
    assert.equal(approved.status, 200);
    // A new account's details step follows consent; its form finishes the sign-in.
    assert.match(approved.page, /action="\/device\/details"/);
    const details = await submitDetails(service.request, approved.page);
    assert.match(details.page, /signed in/);
    // The CLI's polls after consent: the approval lands, then pays out.
    let paid = await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
    for (let poll = 0; poll < 6 && paid.status !== 200; poll++) {
      service.clock.now += 30_000;
      paid = await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
    }
    assert.equal(paid.status, 200);
    // A replayed ticket approves nothing twice: spent, so no browser matches it any more.
    assert.equal((await consent(service, oauth, ticket, "approve")).status, 403);
  });

  it("ENG-410: 'Not me / cancel' on the consent page denies the waiting terminal", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    const { state, cookie } = await authorize(service.request, issued.user_code);
    const page = await (await service.request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: 100, login: "alice" }))}&state=${state}`, { headers: { cookie } })).text();
    const cancelled = await approveTerminal(service.request, page, "cancel", cookie);
    assert.match(cancelled.page, /cancelled/);
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "access_denied");
  });

  it("ENG-410: the grant-free server begin is only webSignIn's; no other route starts a GitHub trip for a code", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    // Neither the confirm page (a GET), the authorize routes (POST, no grant), nor the web
    // sign-in (a GET with no dl.new page it may return to) opens a GitHub trip for this code.
    const tried = [
      await service.request("GET", `/device?user_code=${issued.user_code}`),
      await service.request("POST", "/device/authorize", { form: { user_code: issued.user_code }, headers: { origin: "https://free.test" } }),
      await service.request("POST", `/v1/admin/authorize`, { form: { user_code: issued.user_code } }),
      await service.request("GET", "/web/signin?return=x&state=y"),
    ];
    for (const response of tried) assert.notEqual(response.headers.get("location")?.includes("github.com"), true);
    // No `state` was minted for it (the callback would need one to do anything).
    const auth = service.namespaces.AUTH!.getByName("auth") as unknown as { ctx: { storage: { sql: { exec(q: string, ...a: unknown[]): { toArray(): unknown[] } } } } };
    const states = auth.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM oauth_states").toArray() as Array<{ n: number }>;
    assert.equal(states[0]!.n, 0);
  });

  it("reports access_denied when the person cancels", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    const page = await service.request("POST", "/device/deny", { form: { user_code: issued.user_code }, headers: { origin: "https://free.test" } });
    assert.match(await page.text(), /cancelled/);
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "access_denied");
  });

  it("refuses a cancel posted from another site, or with no sign it came from the page", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, {}] as Array<Record<string, string>>) {
      assert.equal((await service.request("POST", "/device/deny", { form: { user_code: issued.user_code }, headers })).status, 403, JSON.stringify(headers));
    }
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending");
    // Fetch Metadata alone is enough when the Origin is hidden.
    const ok = await service.request("POST", "/device/deny", { form: { user_code: issued.user_code }, headers: { origin: "null", "sec-fetch-site": "same-origin" } });
    assert.equal(ok.status, 200);
  });

  it("says when the code was requested on the confirm page", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string };
    assert.match(await (await service.request("GET", `/device?user_code=${issued.user_code}`)).text(), /requested just now/);
    service.clock.now += 7 * 60_000;
    assert.match(await (await service.request("GET", `/device?user_code=${issued.user_code}`)).text(), /requested 7 minutes ago/);
  });

  it("rate-limits the browser steps on a user code per network", async () => {
    const service = await createService();
    // An unknown code is a 400 (the enter-code page again) until the bucket is empty.
    for (let index = 0; index < 120; index++) assert.equal((await service.request("GET", "/device?user_code=ABCD-1234", { ip: "198.51.100.9" })).status, 400);
    const page = await service.request("GET", "/device?user_code=ABCD-1235", { ip: "198.51.100.9" });
    assert.equal(page.status, 429);
    assert.ok(Number(page.headers.get("retry-after")) > 0);
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: "ABCD-1235" }, headers: { origin: "https://free.test" }, ip: "198.51.100.9" })).status, 429);
    assert.equal((await service.request("POST", "/device/deny", { form: { user_code: "ABCD-1235" }, headers: { origin: "https://free.test" }, ip: "198.51.100.9" })).status, 429);
    // Another network isn't affected, and the page without a code isn't limited.
    assert.equal((await service.request("GET", "/device?user_code=ABCD-1235", { ip: "198.51.100.10" })).status, 400);
    assert.equal((await service.request("GET", "/device", { ip: "198.51.100.9" })).status, 200);
  });

  it("reports access_denied when GitHub sign-in is refused", async () => {
    const service = await createService();
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    const { state, cookie } = await authorize(service.request, issued.user_code);
    await service.request("GET", `/device/callback?error=access_denied&state=${state}`, { headers: { cookie } });
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "access_denied");
  });

  it("asks for an invite, rejects a bad one, admits with a good one", async () => {
    const service = await createService();
    const invite = await createInvite(service);
    const flow = await startBrowserFlow(service.request, { id: 100, login: "alice" });
    assert.match(flow.page, /invite-only/);
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })), "authorization_pending");
    const ticket = /name="ticket" value="([^"]+)"/.exec(flow.page)![1]!;

    const bad = await service.request("POST", "/device/invite", { form: { ticket, invite_code: "DL-ZZZZ-ZZZZ" } });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /isn&#39;t valid/);

    const good = await service.request("POST", "/device/invite", { form: { ticket, invite_code: invite.toLowerCase() } });
    assert.match(await good.text(), /signed in/);
    service.clock.now += 5000;
    assert.equal((await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })).status, 200);

    // An invite works once.
    const other = await startBrowserFlow(service.request, { id: 101, login: "bob" });
    const otherTicket = /name="ticket" value="([^"]+)"/.exec(other.page)![1]!;
    const reused = await service.request("POST", "/device/invite", { form: { ticket: otherTicket, invite_code: invite } });
    assert.match(await reused.text(), /already used/);
  });

  it("reports invite_required when the person has no code, saying what the page said", async () => {
    const service = await createService();
    const flow = await startBrowserFlow(service.request, { id: 100, login: "alice" });
    const ticket = /name="ticket" value="([^"]+)"/.exec(flow.page)![1]!;
    const page = await (await service.request("POST", "/device/no-invite", { form: { ticket } })).text();
    const body = (await (await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })).json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "invite_required");
    assert.match(body.error.message, /invite-only/);
    assert.ok(page.includes(body.error.message), "the page and the terminal say the same thing");
  });

  it("enforces MAX_ACTIVE_USERS, not counting admins", async () => {
    const service = await createService({ MAX_ACTIVE_USERS: "1" });
    await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) });
    await createInvite(service);
    const flow = await startBrowserFlow(service.request, { id: 101, login: "bob" });
    assert.equal(flow.status, 403);
    assert.match(flow.page, /full/);
    const body = (await (await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })).json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "cohort_full");
    assert.ok(flow.page.includes(body.error.message));
    // People already in can still sign in on another machine.
    await service.signIn({ id: 100, login: "alice" });
  });

  it("admits a GitHub account younger than MIN_GITHUB_ACCOUNT_AGE_DAYS as Starter, without asking for an invite", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const flow = await startBrowserFlow(service.request, { id: 100, login: "fresh", createdAt: "2026-10-20T00:00:00Z" });
    assert.equal(flow.status, 200);
    assert.match(flow.page, /signed in/i);
    const response = await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } });
    assert.equal(response.status, 200);
  });

  it("gives one grant per device", async () => {
    const service = await createService();
    await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service), deviceId: "device-0001" });
    const flow = await startBrowserFlow(service.request, { id: 101, login: "alias" }, "device-0001");
    assert.equal(flow.status, 403);
    const body = (await (await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } })).json()) as { error: { code: string; reason: string } };
    assert.equal(body.error.code, "access_denied");
    assert.equal(body.error.reason, "device_taken");
  });

  it("stops new sign-ins while paused", async () => {
    const service = await createService({ PAUSED: "true" });
    assert.equal(await errorCode(await service.request("POST", "/v1/device/code", { body: {} })), "service_paused");
  });

  it("tells a waiting terminal when the free tier was paused before the browser step", async () => {
    const service = await createService();
    const admin = await adminSignIn(service.request);
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string; user_code: string };
    await service.request("POST", "/admin/pause", { headers: { cookie: admin } });
    // The confirm page's own form, paused: the terminal is told instead of waiting out its code.
    const confirm = await service.request("GET", `/device?user_code=${issued.user_code}`);
    const confirmCookie = confirm.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_confirm="))!.split(";")[0]!;
    const page = await service.request("POST", "/device/authorize", { form: { user_code: issued.user_code }, headers: { cookie: confirmCookie, origin: "https://free.test" } });
    assert.equal(page.status, 503);
    const html = await page.text();
    const body = (await (await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })).json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "service_paused");
    assert.ok(html.includes(body.error.message.replace(/'/g, "&#39;")));
  });
});

describe("Free plan from the terminal (ENG-152)", () => {
  const FREE_VARS = { ...PAID_VARS, FREE_PLAN: "on" };

  it("makes the Free account at the device sign-in: command, GitHub, first request", async () => {
    const service = await createService({ ...FREE_VARS, FREE_PLAN_DEVICE_SIGN_IN: "true" });
    service.clock.now = Date.UTC(2026, 10, 26, 9);
    const flow = await startBrowserFlow(service.request, { id: 8101, login: "terminalfree", createdAt: "2026-05-01T00:00:00Z" });
    assert.match(flow.page, /Signed in as terminalfree\. Return to your terminal; you can close this tab\./);
    assert.doesNotMatch(flow.page, /pick a plan/i);
    const token = await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } });
    assert.equal(token.status, 200, await token.clone().text());
    const tokens = (await token.json()) as { access_token?: string };
    assert.equal(typeof tokens.access_token, "string");
  });

  it("keeps today's steps while the switch is off", async () => {
    const service = await createService(FREE_VARS);
    service.clock.now = Date.UTC(2026, 10, 26, 9);
    // With the switch off the flow still stops at the details step: today's extra steps.
    const flow = await startBrowserFlow(service.request, { id: 8102, login: "terminalheld", createdAt: "2026-05-01T00:00:00Z" }, undefined, { stopAtDetails: true });
    assert.doesNotMatch(flow.page, /Signed in as terminalheld/);
    assert.match(flow.page, /email/i);
    const token = await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } });
    assert.equal(await errorCode(token), "authorization_pending");
  });

  it("refuses a GitHub account that can't get Free, and makes no account", async () => {
    const service = await createService({ ...FREE_VARS, FREE_PLAN_DEVICE_SIGN_IN: "true" });
    service.clock.now = Date.UTC(2026, 10, 26, 9);
    // 30 days old: younger than Free's 90-day minimum.
    const flow = await startBrowserFlow(service.request, { id: 8103, login: "tooyoung", createdAt: "2026-10-27T00:00:00Z" });
    assert.match(flow.page, /Can(?:&#39;|')t start on the Free plan/);
    assert.match(flow.page, /older than 90 days/);
    const token = await service.request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } });
    assert.notEqual(token.status, 200);
  });

  it("ENG-410: with no verified GitHub email, the details step follows consent instead of an admission", async () => {
    const service = await createService({ ...FREE_VARS, FREE_PLAN_DEVICE_SIGN_IN: "true" });
    service.clock.now = Date.UTC(2026, 10, 26, 9);
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string; device_code: string };
    const { state, cookie } = await authorize(service.request, issued.user_code);
    // A Free-eligible new account whose /user/emails reports no verified email: there is no
    // inbox to put on the account, so it must take the details step, not be admitted silently.
    const user = { id: 8104, login: "noemail", email: null, createdAt: "2026-05-01T00:00:00Z" };
    const callback = await service.request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify(user))}&state=${state}`, { headers: { cookie } });
    const page = await callback.text();
    assert.ok(consentTicket(page), "the terminal still consents first");
    const approved = await approveTerminal(service.request, page, "approve", cookie);
    assert.match(approved.page, /action="\/device\/details"/, "the details step, not an admission");
    assert.equal(await service.directory().getPerson(8104), undefined, "no account before an email is given");
    assert.equal(await errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: issued.device_code } })), "authorization_pending");
    // The details form's own email finishes the sign-in.
    const details = await submitDetails(service.request, approved.page, { email: "noemail.free@example.com" });
    assert.match(details.page, /signed in/);
    assert.equal((await service.directory().getPerson(8104)).email, "noemail.free@example.com");
  });
});
