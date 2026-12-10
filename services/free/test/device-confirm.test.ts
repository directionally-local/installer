import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, approveTerminal, authorizeWith, consentTicket, createService, errorCode, submitDetails, type Service } from "./harness.js";

/**
 * ENG-410: a crafted `GET /device/authorize?user_code=<attacker's code>` link used to sign the
 * clicker in and auto-approve the attacker's pending code (account takeover). These tests start
 * the flow as the attacker's terminal (A) and hold the link up to a victim's browser (B).
 */

const code = (user: { id: number; login: string }) => encodeURIComponent(JSON.stringify(user));

async function issue(service: Service): Promise<{ user_code: string; device_code: string }> {
  return (await (await service.request("POST", "/v1/device/code", { body: { device_id: "attacker-laptop" } })).json()) as { user_code: string; device_code: string };
}

/** The terminal's poll, allowing for the 5-second interval since the last one. */
async function poll(service: Service, deviceCode: string): Promise<string> {
  service.clock.now += 5000;
  return errorCode(await service.request("POST", "/v1/device/token", { body: { device_code: deviceCode } }));
}

const confirmCookieOf = (page: Response) => page.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_confirm="))?.split(";")[0];

/** Browser B, signed in to GitHub as an admin, finishes the round trip A's code started. */
/** POST /device/consent, same-origin, from a given browser cookie (its `__Host-dl_oauth`). */
const consent = (service: Service, browserCookie: string | undefined, ticket: string, decision: string) =>
  service.request("POST", "/device/consent", { form: { ticket, decision }, headers: { origin: "https://free.test", ...(browserCookie ? { cookie: browserCookie } : {}) } });

async function victimThroughGitHub(service: Service, userCode: string, confirmCookie: string, victim: { id: number; login: string }): Promise<{ page: string; status: number; cookie: string }> {
  const started = await authorizeWith(service.request, userCode, confirmCookie);
  const callback = await service.request("GET", `/device/callback?code=${code(victim)}&state=${started.state}`, { headers: { cookie: started.cookie } });
  return { page: await callback.text(), status: callback.status, cookie: started.cookie };
}

describe("ENG-410: a link opened in someone else's browser", () => {
  it("the link itself (GET /device/authorize) signs nobody in and approves nothing", async () => {
    const service = await createService();
    const a = await issue(service);
    const b = await service.request("GET", `/device/authorize?user_code=${a.user_code}`);
    assert.equal(b.status, 405);
    assert.equal(b.headers.get("location"), null);
    assert.equal(b.headers.getSetCookie().length, 0);
    assert.equal(await poll(service, a.device_code), "authorization_pending");
  });

  it("a form posted by a browser that never saw the confirm page is refused", async () => {
    const service = await createService();
    const a = await issue(service);
    // B has no `__Host-dl_confirm` cookie at all.
    const post = await service.request("POST", "/device/authorize", { form: { user_code: a.user_code }, headers: { origin: "https://free.test" } });
    assert.equal(post.status, 403);
    assert.equal(post.headers.get("location"), null);
    // Nor does a made-up one work.
    assert.notEqual((await service.request("POST", "/device/authorize", { form: { user_code: a.user_code }, headers: { cookie: "__Host-dl_confirm=made-up", origin: "https://free.test" } })).status, 302);
    assert.notEqual((await service.request("POST", "/device/authorize", { form: { user_code: a.user_code }, headers: { cookie: "__Host-dl_oauth=someone", origin: "https://free.test" } })).status, 302);
    assert.equal(await poll(service, a.device_code), "authorization_pending");
  });

  it("two browsers, two cookie jars: nothing approves without a deliberate same-origin POST from the browser that saw the code, and GitHub sign-in alone approves nothing", async () => {
    // What this ships, exactly: approval needs a POST /device/consent from this site with the
    // consent page's one-time ticket, and reaching that page needs the confirm form to have been
    // POSTed from this site with that browser's `__Host-dl_confirm` grant. Approval is NOT bound
    // to the browser that started the flow (it can't be: the CLI's terminal isn't in the
    // browser). So a phishing confirm still reaches a consent screen -- which is the point of
    // that screen -- but it never signs anyone in silently, and it approves nothing unless the
    // person presses Approve there.
    const service = await createService({ OPEN_ADMISSION: "true" });
    // Browser A: the attacker's terminal's code, and A's own confirm grant (jar A).
    const a = await issue(service);
    const aPage = await service.request("GET", `/device?user_code=${a.user_code}`);
    const aConfirm = confirmCookieOf(aPage)!;
    // Browser B: a second jar. Same code, its own confirm grant.
    const bPage = await service.request("GET", `/device?user_code=${a.user_code}`);
    const bConfirm = confirmCookieOf(bPage)!;
    assert.ok(aConfirm && bConfirm);
    assert.notEqual(aConfirm, bConfirm, "two cookie jars, two grants");

    // B's confirm form (its own grant), then B's GitHub sign-in: it reaches the consent page.
    const done = await victimThroughGitHub(service, a.user_code, bConfirm, { id: ADMIN_ID, login: "owner" });
    assert.equal(done.status, 200);
    assert.match(done.page, /Approve this terminal/);
    assert.match(done.page, /Signed in as <strong>owner<\/strong>/);
    assert.match(done.page, new RegExp(a.user_code));
    // Signing in on GitHub, even for the attacker's code, approves nothing: still pending.
    assert.equal(await poll(service, a.device_code), "authorization_pending");
    // No ticket guessing.
    // A made-up ticket: no row, so no browser matches it; 403 either way, never a hint it exists.
    assert.equal((await consent(service, done.cookie, "guessed", "approve")).status, 403, "a made-up ticket");
    const ticket = consentTicket(done.page)!;
    assert.equal((await service.request("POST", "/device/consent", { form: { ticket, decision: "approve" }, headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal(await poll(service, a.device_code), "authorization_pending");
    // A's jar can't use B's ticket either without the one-use ticket itself (it is B's page's).
    // The confirm grant alone isn't enough: B's `__Host-dl_oauth` cookie is the ticket's browser.
    assert.equal((await service.request("POST", "/device/consent", { form: { ticket, decision: "approve" }, headers: { cookie: aConfirm, origin: "https://free.test" } })).status, 403);
    // A's GitHub-trip cookie (a different browser) is refused too, and the ticket stays unspent.
    assert.equal((await service.request("POST", "/device/consent", { form: { ticket, decision: "approve" }, headers: { cookie: done.cookie.replace("__Host-dl_oauth=", "__Host-dl_oauth=x"), origin: "https://free.test" } })).status, 403);
    assert.equal((await service.request("POST", "/device/consent", { form: { ticket, decision: "approve" }, headers: { cookie: done.cookie, origin: "https://free.test" } })).status, 200, "the browser that signed in to GitHub for it, with the ticket");
    // (That approval is the deliberate, same-origin POST the property requires: here it stands
    // in for B or the victim pressing Approve. Without it, every poll above stayed pending.)
  });

  it("ENG-410: the consent ticket is bound to its browser: the same ticket from another browser is 403 and the code stays pending", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const a = await issue(service);
    const bPage = await service.request("GET", `/device?user_code=${a.user_code}`);
    const done = await victimThroughGitHub(service, a.user_code, confirmCookieOf(bPage)!, { id: ADMIN_ID, login: "owner" });
    const ticket = consentTicket(done.page)!;
    assert.equal((await consent(service, done.cookie, ticket, "approve")).status, 200, "its own browser, then spent");
    const again = await issue(service);
    const cPage = await service.request("GET", `/device?user_code=${again.user_code}`);
    const cDone = await victimThroughGitHub(service, again.user_code, confirmCookieOf(cPage)!, { id: ADMIN_ID, login: "owner" });
    const cTicket = consentTicket(cDone.page)!;
    // No `__Host-dl_oauth`, and one from a different round trip: both refused, ticket unspent.
    assert.equal((await consent(service, undefined, cTicket, "approve")).status, 403);
    assert.equal((await consent(service, done.cookie, cTicket, "approve")).status, 403, "another browser's cookie");
    assert.equal(await poll(service, again.device_code), "authorization_pending");
    assert.equal((await consent(service, cDone.cookie, cTicket, "approve")).status, 200, "its own browser still works");
  });

  it("a deliberate approve finishes the sign-in (the old path did this silently from the link)", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const a = await issue(service);
    const bPage = await service.request("GET", `/device?user_code=${a.user_code}`);
    const bDone = await victimThroughGitHub(service, a.user_code, confirmCookieOf(bPage)!, { id: ADMIN_ID, login: "owner" });
    assert.equal(await poll(service, a.device_code), "authorization_pending");
    // The person pressing Approve on the consent page (an admin here, so no details step).
    const approved = await approveTerminal(service.request, bDone.page, "approve", bDone.cookie);
    assert.equal(approved.status, 200);
    // A new account's details step follows (the owner isn't one here); it finishes the sign-in.
    assert.match(approved.page, /action="\/device\/details"/);
    const details = await submitDetails(service.request, approved.page);
    assert.match(details.page, /Return to your terminal/);
    service.clock.now += 30_000;
    assert.equal((await service.request("POST", "/v1/device/token", { body: { device_code: a.device_code } })).status, 200);
  });
})

describe("ENG-555: a webview that sends no origin information", () => {
  // Slack's in-app browser on iOS: `Origin: null` (the page's no-referrer policy) and no Fetch
  // Metadata. The SameSite=Lax confirm cookie is the proof the form came from our own page.
  const webview = (cookie?: string) => ({ origin: "null", ...(cookie ? { cookie } : {}) });

  it("the confirm page's own form goes through to GitHub", async () => {
    const service = await createService();
    const a = await issue(service);
    const page = await service.request("GET", `/device?user_code=${a.user_code}`);
    const confirm = page.headers.getSetCookie().find((v) => v.startsWith("__Host-dl_confirm="))!.split(";")[0]!;
    const post = await service.request("POST", "/device/authorize", { form: { user_code: a.user_code }, headers: webview(confirm) });
    assert.equal(post.status, 302);
    assert.match(post.headers.get("location") ?? "", /github\.com\/login\/oauth\/authorize/);
  });

  it("still refuses without the cookie, or with any cross-site signal", async () => {
    const service = await createService();
    const a = await issue(service);
    const page = await service.request("GET", `/device?user_code=${a.user_code}`);
    const confirm = page.headers.getSetCookie().find((v) => v.startsWith("__Host-dl_confirm="))!.split(";")[0]!;
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: a.user_code }, headers: webview() })).status, 403);
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: a.user_code }, headers: { cookie: confirm } })).status, 302, "no Origin header at all, cookie present");
    const b = await issue(service);
    const pageB = await service.request("GET", `/device?user_code=${b.user_code}`);
    const confirmB = pageB.headers.getSetCookie().find((v) => v.startsWith("__Host-dl_confirm="))!.split(";")[0]!;
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: b.user_code }, headers: { ...webview(confirmB), "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await service.request("POST", "/device/authorize", { form: { user_code: b.user_code }, headers: { origin: "https://evil.example", cookie: confirmB } })).status, 403);
    assert.equal(await poll(service, b.device_code), "authorization_pending");
  });
});
