import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { base64urlEncode, sha256 } from "../../shared/src/auth.js";
import { createService, errorCode, ghCallbackQuery, type Service } from "./harness.js";
import { buy, DL, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, type SessionResponse } from "./paid-fixtures.js";
import { FakeGoogle, GOOGLE_VARS, googleRoundTrip } from "./google-fixtures.js";

/**
 * ENG-1065: server-side S256 PKCE binding for dl.new's web sign-in (GitHub, Google, /trial and
 * /web/signin). A start with a code_challenge stores it; the session exchange must then carry a
 * code_verifier whose base64url(SHA-256(verifier)) equals it. A start with no challenge is the
 * compat path: no verifier is stored and any verifier sent is ignored.
 */

const VERIFIER = "v".repeat(43);
const OTHER_VERIFIER = "w".repeat(43);

async function challengeOf(verifier: string): Promise<string> {
  return base64urlEncode(await sha256(verifier));
}

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; stripe: FakeStripe }> {
  const service = await createService({ ...PAID_VARS, ...vars }, { userEmail: true });
  return { service, stripe: new FakeStripe(service) };
}

/** GitHub round trip with an optional page PKCE challenge on the start. */
async function githubWithChallenge(
  service: Service,
  user: { id: number; login: string; email?: string | null },
  options: { returnTo?: string; challenge?: string; method?: string } = {},
): Promise<string> {
  const returnTo = options.returnTo ?? "https://dl.new/account";
  const query = options.challenge === undefined ? "" : `&code_challenge=${encodeURIComponent(options.challenge)}${options.method === undefined ? "" : `&code_challenge_method=${encodeURIComponent(options.method)}`}`;
  const start = await service.request("GET", `/web/auth/github?return=${encodeURIComponent(returnTo)}&state=${PAGE_STATE}${query}`);
  assert.equal(start.status, 302, await start.clone().text());
  const location = new URL(start.headers.get("location")!);
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const callback = await service.request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify(user))}&state=${location.searchParams.get("state")}`, { headers: { cookie } });
  assert.equal(callback.status, 303);
  const back = callback.headers.get("location")!;
  assert.ok(back.startsWith(`${returnTo}#`), back);
  return back.slice(returnTo.length + 1);
}

describe("ENG-1065: GitHub web sign-in PKCE", () => {
  it("start with a challenge: wrong or missing verifier is 400 invalid_grant and consumes the code; the right verifier signs in", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus");
    const challenge = await challengeOf(VERIFIER);
    const user = { id: 8101, login: "pkcegh", email: "pkcegh@example.com" };

    // Missing verifier: 400 invalid_grant, and the one-time code is consumed.
    const missing = await githubWithChallenge(service, user, { challenge, method: "S256" });
    assert.match(missing, /^signin=/);
    const code = missing.slice("signin=".length);
    const refused = await service.request("POST", "/web/auth/github/session", { body: { code, state: PAGE_STATE, sessionId: session.id }, headers: DL });
    assert.equal(refused.status, 400);
    assert.equal(await errorCode(refused), "invalid_grant");
    // The code is one-time: even the right verifier now fails.
    const replay = await service.request("POST", "/web/auth/github/session", { body: { code, state: PAGE_STATE, sessionId: session.id, code_verifier: VERIFIER }, headers: DL });
    assert.equal(replay.status, 400);
    assert.equal(await errorCode(replay), "invalid_grant");

    // Wrong verifier: 400 invalid_grant, code consumed.
    const wrong = await githubWithChallenge(service, user, { challenge, method: "S256" });
    const wrongCode = wrong.slice("signin=".length);
    const bad = await service.request("POST", "/web/auth/github/session", { body: { code: wrongCode, state: PAGE_STATE, sessionId: session.id, code_verifier: OTHER_VERIFIER }, headers: DL });
    assert.equal(bad.status, 400);
    assert.equal(await errorCode(bad), "invalid_grant");
    const afterBad = await service.request("POST", "/web/auth/github/session", { body: { code: wrongCode, state: PAGE_STATE, sessionId: session.id, code_verifier: VERIFIER }, headers: DL });
    assert.equal(afterBad.status, 400);

    // Correct verifier: 200 session.
    const good = await githubWithChallenge(service, user, { challenge, method: "S256" });
    const goodCode = good.slice("signin=".length);
    const ok = await service.request("POST", "/web/auth/github/session", { body: { code: goodCode, state: PAGE_STATE, sessionId: session.id, code_verifier: VERIFIER }, headers: DL });
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = (await ok.json()) as SessionResponse;
    assert.equal(body.created, true);
    assert.equal(body.account.email, "pkcegh@example.com");
  });

  it("start without a challenge + stray code_verifier: 200 (ignored, compat path)", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus");
    const fragment = await githubRoundTrip(service, { id: 8102, login: "compat", email: "compat@example.com" });
    const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: session.id, code_verifier: OTHER_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(((await response.json()) as SessionResponse).created, true);
  });

  it("rejects a non-S256 method or a malformed challenge at start with 400", async () => {
    const { service } = await world();
    const challenge = await challengeOf(VERIFIER);
    const base = `/web/auth/github?return=${encodeURIComponent("https://dl.new/account")}&state=${PAGE_STATE}`;
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}&code_challenge_method=plain`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}&code_challenge_method=s256`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=short`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${"a".repeat(44)}`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${"a".repeat(42)}`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge.replace("A", "+")}`)).status, 400);
    // Method absent with a valid challenge is accepted.
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}`)).status, 302);
  });

  it("the /trial (trial:true) flow enforces the same verifier rule", async () => {
    const { service } = await world();
    const challenge = await challengeOf(VERIFIER);
    const user = { id: 8103, login: "pkcetrial", email: "pkcetrial@example.com" };
    const fragment = await githubWithChallenge(service, user, { returnTo: "https://dl.new/trial", challenge, method: "S256" });
    const code = fragment.slice("signin=".length);
    const refused = await service.request("POST", "/web/auth/github/session", { body: { code, state: PAGE_STATE, trial: true, code_verifier: OTHER_VERIFIER }, headers: DL });
    assert.equal(refused.status, 400);
    assert.equal(await errorCode(refused), "invalid_grant");
    // Consumed: the right verifier no longer works on that code.
    const replay = await service.request("POST", "/web/auth/github/session", { body: { code, state: PAGE_STATE, trial: true, code_verifier: VERIFIER }, headers: DL });
    assert.equal(replay.status, 400);
    // A fresh round trip with the right verifier starts the trial.
    const fresh = await githubWithChallenge(service, user, { returnTo: "https://dl.new/trial", challenge, method: "S256" });
    const ok = await service.request("POST", "/web/auth/github/session", { body: { code: fresh.slice("signin=".length), state: PAGE_STATE, trial: true, code_verifier: VERIFIER }, headers: DL });
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = (await ok.json()) as any;
    assert.equal(body.trialStarted, true);
  });
});

describe("ENG-1065: Google web sign-in PKCE", () => {
  async function googleWorld(): Promise<{ service: Service; stripe: FakeStripe; google: FakeGoogle }> {
    const service = await createService({ ...PAID_VARS, ...GOOGLE_VARS }, { userEmail: true });
    return { service, stripe: new FakeStripe(service), google: await FakeGoogle.create(service) };
  }

  /** Google round trip with an optional page PKCE challenge on the start. */
  async function googleWithChallenge(
    service: Service,
    google: FakeGoogle,
    account: { sub: string; email: string },
    options: { challenge?: string; method?: string } = {},
  ): Promise<string> {
    google.nowSeconds = Math.floor(service.clock.now / 1000);
    const query = options.challenge === undefined ? "" : `&code_challenge=${encodeURIComponent(options.challenge)}${options.method === undefined ? "" : `&code_challenge_method=${encodeURIComponent(options.method)}`}`;
    const start = await service.request("GET", `/web/auth/google?return=${encodeURIComponent("https://dl.new/account")}&state=${PAGE_STATE}${query}`);
    assert.equal(start.status, 302, await start.clone().text());
    const location = new URL(start.headers.get("location")!);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const code = google.authorize(location, account);
    const callback = await service.request("GET", `/web/auth/google/callback?code=${encodeURIComponent(code)}&state=${location.searchParams.get("state")}`, { headers: { cookie } });
    assert.equal(callback.status, 303);
    const back = callback.headers.get("location")!;
    assert.ok(back.startsWith("https://dl.new/account#"), back);
    return back.slice("https://dl.new/account#".length);
  }

  it("start with a challenge: wrong/missing verifier is 400 invalid_grant and consumes the code; the right verifier signs in", async () => {
    const { service, stripe, google } = await googleWorld();
    const paid = await buy(service, stripe, "plus");
    const challenge = await challengeOf(VERIFIER);
    const ana = { sub: "9101", email: "pkcegoogle@gmail.com" };

    const missing = await googleWithChallenge(service, google, ana, { challenge, method: "S256" });
    const missingCode = missing.slice("signin=".length);
    const refused = await service.request("POST", "/web/auth/google/session", { body: { code: missingCode, state: PAGE_STATE, sessionId: paid.id }, headers: DL });
    assert.equal(refused.status, 400);
    assert.equal(await errorCode(refused), "invalid_grant");
    const replay = await service.request("POST", "/web/auth/google/session", { body: { code: missingCode, state: PAGE_STATE, sessionId: paid.id, code_verifier: VERIFIER }, headers: DL });
    assert.equal(replay.status, 400);

    const wrong = await googleWithChallenge(service, google, ana, { challenge, method: "S256" });
    const wrongCode = wrong.slice("signin=".length);
    const bad = await service.request("POST", "/web/auth/google/session", { body: { code: wrongCode, state: PAGE_STATE, sessionId: paid.id, code_verifier: OTHER_VERIFIER }, headers: DL });
    assert.equal(bad.status, 400);
    assert.equal(await errorCode(bad), "invalid_grant");

    const good = await googleWithChallenge(service, google, ana, { challenge, method: "S256" });
    const ok = await service.request("POST", "/web/auth/google/session", { body: { code: good.slice("signin=".length), state: PAGE_STATE, sessionId: paid.id, code_verifier: VERIFIER }, headers: DL });
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = (await ok.json()) as SessionResponse;
    assert.equal(body.created, true);
    assert.equal(body.account.email, "pkcegoogle@gmail.com");
  });

  it("start without a challenge + stray code_verifier: 200 (ignored, compat path)", async () => {
    const { service, stripe, google } = await googleWorld();
    const paid = await buy(service, stripe, "plus");
    const fragment = await googleRoundTrip(service, google, { sub: "9102", email: "compatgoogle@gmail.com" });
    const response = await service.request("POST", "/web/auth/google/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId: paid.id, code_verifier: OTHER_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(((await response.json()) as SessionResponse).created, true);
  });

  it("rejects a non-S256 method or a malformed challenge at start with 400", async () => {
    const { service } = await googleWorld();
    const challenge = await challengeOf(VERIFIER);
    const base = `/web/auth/google?return=${encodeURIComponent("https://dl.new/account")}&state=${PAGE_STATE}`;
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}&code_challenge_method=plain`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=short`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${"a".repeat(44)}`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}`)).status, 302);
  });
});

describe("ENG-1065: /web/signin PKCE", () => {
  const PAGE = "https://dl.new/start";
  const STATE = "page-state-0123456789abcdef";
  const OPEN = { OPEN_ADMISSION: "true" };

  async function signInWithChallenge(service: Service, user: { id: number; login: string; email?: string }, options: { challenge?: string; method?: string } = {}): Promise<Response> {
    const query = options.challenge === undefined ? "" : `&code_challenge=${encodeURIComponent(options.challenge)}${options.method === undefined ? "" : `&code_challenge_method=${encodeURIComponent(options.method)}`}`;
    const start = await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=${STATE}${query}`);
    assert.equal(start.status, 302, await start.clone().text());
    const location = new URL(start.headers.get("location")!);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const callback = await service.request("GET", `/device/callback?${ghCallbackQuery(user, location.searchParams.get("state")!)}`, { headers: { cookie } });
    if (callback.status === 303) return callback;
    const page = await callback.text();
    const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
    const prefilled = /name="email"[^>]*value="([^"]*)"/.exec(page)?.[1] || "someone@example.com";
    return service.request("POST", "/device/details", { form: { ticket, email: prefilled } });
  }

  function handoffCode(response: Response): string {
    assert.equal(response.status, 303);
    const location = response.headers.get("location")!;
    assert.ok(location.startsWith(`${PAGE}#signin=`), location);
    return location.slice(`${PAGE}#signin=`.length);
  }

  it("with a challenge: wrong verifier is 400 and consumes the code; the right verifier is 200", async () => {
    const service = await createService(OPEN);
    const challenge = await challengeOf(VERIFIER);
    const user = { id: 8201, login: "pkceweb" };

    const wrong = await signInWithChallenge(service, user, { challenge, method: "S256" });
    const wrongCode = handoffCode(wrong);
    const bad = await service.request("POST", "/web/session", { body: { code: wrongCode, state: STATE, code_verifier: OTHER_VERIFIER }, headers: { origin: "https://dl.new" } });
    assert.equal(bad.status, 400);
    assert.equal(await errorCode(bad), "invalid_grant");
    const replay = await service.request("POST", "/web/session", { body: { code: wrongCode, state: STATE, code_verifier: VERIFIER }, headers: { origin: "https://dl.new" } });
    assert.equal(replay.status, 400);

    const missing = await signInWithChallenge(service, user, { challenge, method: "S256" });
    const missingCode = handoffCode(missing);
    const noVerifier = await service.request("POST", "/web/session", { body: { code: missingCode, state: STATE }, headers: { origin: "https://dl.new" } });
    assert.equal(noVerifier.status, 400);

    const good = await signInWithChallenge(service, user, { challenge, method: "S256" });
    const ok = await service.request("POST", "/web/session", { body: { code: handoffCode(good), state: STATE, code_verifier: VERIFIER }, headers: { origin: "https://dl.new" } });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(typeof ((await ok.json()) as { token?: string }).token, "string");
  });

  it("without a challenge: unchanged, and a stray code_verifier is ignored", async () => {
    const service = await createService(OPEN);
    const response = await signInWithChallenge(service, { id: 8202, login: "compatweb" });
    const code = handoffCode(response);
    const ok = await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: OTHER_VERIFIER }, headers: { origin: "https://dl.new" } });
    assert.equal(ok.status, 200, await ok.clone().text());
  });

  it("rejects a non-S256 method or a malformed challenge at start with 400", async () => {
    const service = await createService(OPEN);
    const challenge = await challengeOf(VERIFIER);
    const base = `/web/signin?return=${encodeURIComponent(PAGE)}&state=${STATE}`;
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}&code_challenge_method=plain`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=short`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${"a".repeat(44)}`)).status, 400);
    assert.equal((await service.request("GET", `${base}&code_challenge=${challenge}`)).status, 302);
  });
});
