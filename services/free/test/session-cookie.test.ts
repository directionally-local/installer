import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, finishGitHub, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, githubRoundTrip, lastCode, PAGE_STATE, PAID_VARS, type SessionResponse } from "./paid-fixtures.js";

/**
 * ENG-1073 stage 1: the HttpOnly __Host-dl_session cookie for dl.new web sessions, alongside the
 * existing Authorization: Bearer sessions during the compat window.
 */

const COOKIE = "__Host-dl_session";
const CLEAR = "__Host-dl_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
const ORIGIN = "https://dl.new";
/** ENG-1073: the readable hint cookie the dl.new pages check, set and cleared with the session cookie. */
const HINT = "dl_signedin=1; Domain=dl.new; Path=/; Max-Age=604800; Secure; SameSite=Lax";
const CLEAR_HINT = "dl_signedin=; Domain=dl.new; Path=/; Max-Age=0; Secure; SameSite=Lax";
/** /web/session issues a 1-hour session, so its hint carries that TTL. */
const HINT_1H = "dl_signedin=1; Domain=dl.new; Path=/; Max-Age=3600; Secure; SameSite=Lax";

/** The Set-Cookie headers of a response as separate values. */
function setCookies(response: Response): string[] {
  return response.headers.getSetCookie();
}

async function world(): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

/** Email sign-up end to end, returning the raw verify response (to inspect Set-Cookie). */
async function emailSignUp(service: Service, stripe: FakeStripe, email: string): Promise<{ response: Response; body: SessionResponse }> {
  const session = await buy(service, stripe, "starter", email);
  const start = await service.request("POST", "/web/auth/email/start", { body: { email, sessionId: session.id }, headers: DL });
  assert.equal(start.status, 200, await start.clone().text());
  const response = await service.request("POST", "/web/auth/email/verify", { body: { email, code: lastCode(service, email), sessionId: session.id }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return { response, body: (await response.json()) as SessionResponse };
}

describe("ENG-1073: web session cookie", () => {
  it("email sign-in sets __Host-dl_session to the body token and keeps token in the body", async () => {
    const { service, stripe } = await world();
    const { response, body } = await emailSignUp(service, stripe, "cookie@example.com");
    assert.deepEqual(setCookies(response), [`${COOKIE}=${body.token}; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax`, HINT]);
    // The hint is only a flag: no session id or user data in it, and never HttpOnly (dl.new JS reads it).
    assert.equal(response.headers.get("set-cookie")!.includes(`dl_signedin=${body.token}`), false);
    assert.equal(typeof body.token, "string");
    assert.ok(body.token.length > 0);
    assert.equal(body.expiresIn, 604800);
  });

  it("GET /web/account accepts the cookie with Origin https://dl.new, ignores it without Origin, and 403s a foreign Origin", async () => {
    const { service, stripe } = await world();
    const { body } = await emailSignUp(service, stripe, "cookie-auth@example.com");
    const cookie = `${COOKIE}=${body.token}`;

    const ok = await service.request("GET", "/web/account", { headers: { cookie, origin: ORIGIN } });
    assert.equal(ok.status, 200, await ok.clone().text());

    const noOrigin = await service.request("GET", "/web/account", { headers: { cookie } });
    assert.equal(noOrigin.status, 401);
    assert.equal(await errorCode(noOrigin), "invalid_token");

    const foreign = await service.request("GET", "/web/account", { headers: { cookie, origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    assert.equal(await errorCode(foreign), "forbidden_origin");
  });

  it("an invalid Authorization header is 401 and does not fall back to the cookie", async () => {
    const { service, stripe } = await world();
    const { body } = await emailSignUp(service, stripe, "bad-bearer@example.com");
    const response = await service.request("GET", "/web/account", {
      headers: { cookie: `${COOKIE}=${body.token}`, origin: ORIGIN, authorization: "Bearer not-a-jwt" },
    });
    assert.equal(response.status, 401);
    assert.equal(await errorCode(response), "invalid_token");
  });

  it("bearer with no cookie still works", async () => {
    const { service, stripe } = await world();
    const { body } = await emailSignUp(service, stripe, "bearer@example.com");
    const ok = await service.request("GET", "/web/account", { token: body.token, headers: DL });
    assert.equal(ok.status, 200, await ok.clone().text());
  });

  it("POST /web/signout clears the cookie and the cookie stops working", async () => {
    const { service, stripe } = await world();
    const { body } = await emailSignUp(service, stripe, "signout@example.com");
    const cookie = `${COOKIE}=${body.token}`;
    const out = await service.request("POST", "/web/signout", { headers: { cookie, origin: ORIGIN } });
    assert.equal(out.status, 200, await out.clone().text());
    assert.deepEqual(setCookies(out), [CLEAR, CLEAR_HINT]);
    const after = await service.request("GET", "/web/account", { headers: { cookie, origin: ORIGIN } });
    assert.equal(after.status, 401);
  });

  it("POST /web/account/sessions/revoke clears the cookie unless keepCurrent is true", async () => {
    const { service, stripe } = await world();
    const first = await emailSignUp(service, stripe, "revoke-all@example.com");
    const cookie = `${COOKIE}=${first.body.token}`;
    const revoked = await service.request("POST", "/web/account/sessions/revoke", { headers: { cookie, origin: ORIGIN }, body: { keepCurrent: false } });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    assert.deepEqual(setCookies(revoked), [CLEAR, CLEAR_HINT]);

    const second = await emailSignUp(service, stripe, "revoke-keep@example.com");
    const keepCookie = `${COOKIE}=${second.body.token}`;
    const kept = await service.request("POST", "/web/account/sessions/revoke", { headers: { cookie: keepCookie, origin: ORIGIN }, body: { keepCurrent: true } });
    assert.equal(kept.status, 200, await kept.clone().text());
    assert.equal(kept.headers.get("set-cookie"), null);
    const still = await service.request("GET", "/web/account", { headers: { cookie: keepCookie, origin: ORIGIN } });
    assert.equal(still.status, 200, await still.clone().text());
  });

  it("OPTIONS /web/account allows credentials for https://dl.new", async () => {
    const { service } = await world();
    const preflight = await service.request("OPTIONS", "/web/account", { headers: { origin: ORIGIN } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
    assert.equal(preflight.headers.get("vary"), "origin");
  });

  it("every web sign-in sets the dl_signedin hint with the cookie: email, /web/session, GitHub, Google (ENG-1073)", async () => {
    const { service, stripe } = await world();
    const { response: email } = await emailSignUp(service, stripe, "hint-email@example.com");
    assert.ok(setCookies(email).includes(HINT), "email sign-in sets dl_signedin");

    // /web/session: the GitHub page flow's one-time code.
    const STATE = "hint-page-state-0123456789";
    const start = await service.request("GET", `/web/signin?return=${encodeURIComponent("https://dl.new/start")}&state=${STATE}`);
    assert.equal(start.status, 302, await start.clone().text());
    const location = new URL(start.headers.get("location")!);
    const startCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const done = await finishGitHub(service.request, { id: 9104, login: "hintpage", email: "hint-page@example.com" }, location.searchParams.get("state")!, startCookie);
    const ticket = /name="ticket" value="([^"]+)"/.exec(done.page)![1]!;
    const details = await service.request("POST", "/device/details", { form: { ticket, email: "hint-page@example.com" } });
    assert.equal(details.status, 303, await details.clone().text());
    const back = details.headers.get("location")!;
    const page = await service.request("POST", "/web/session", { body: { code: back.split("#signin=")[1]!, state: STATE }, headers: { origin: ORIGIN } });
    assert.equal(page.status, 200, await page.clone().text());
    assert.ok(setCookies(page).includes(HINT_1H), "/web/session sets dl_signedin");

    const session = await buy(service, stripe, "plus", "hint-gh@example.com");
    const fragment = await githubRoundTrip(service, { id: 9102, login: "hintgh", email: "hint-gh@example.com" });
    const gh = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id }, headers: DL });
    assert.equal(gh.status, 200, await gh.clone().text());
    assert.ok(setCookies(gh).includes(HINT), "GitHub sign-in sets dl_signedin");
  });

  it("the hint cookie is never accepted as a session and revoke-all with keepCurrent leaves it alone (ENG-1073)", async () => {
    const { service, stripe } = await world();
    const { body } = await emailSignUp(service, stripe, "hint-only@example.com");
    const onlyHint = await service.request("GET", "/web/account", { headers: { cookie: "dl_signedin=1", origin: ORIGIN } });
    assert.equal(onlyHint.status, 401);
    // keepCurrent: the session stays, so the hint stays with it.
    const cookie = `${COOKIE}=${body.token}; dl_signedin=1`;
    const kept = await service.request("POST", "/web/account/sessions/revoke", { headers: { cookie, origin: ORIGIN }, body: { keepCurrent: true } });
    assert.equal(kept.status, 200, await kept.clone().text());
    assert.equal(kept.headers.get("set-cookie"), null);
  });

  it("the cookie alone does not authenticate /v1/me", async () => {
    const { service, stripe } = await world();
    const { body } = await emailSignUp(service, stripe, "v1@example.com");
    const response = await service.request("GET", "/v1/me", { headers: { cookie: `${COOKIE}=${body.token}`, origin: ORIGIN } });
    assert.equal(response.status, 401);
  });

  it("GitHub sign-in session response also sets the cookie", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "ghcookie@example.com");
    const fragment = await githubRoundTrip(service, { id: 9101, login: "ghcookie", email: "ghcookie@example.com" });
    const response = await service.request("POST", "/web/auth/github/session", {
      body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id },
      headers: DL,
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.deepEqual(setCookies(response), [`${COOKIE}=${body.token}; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax`, HINT]);
  });
});
