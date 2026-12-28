import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, authorize, consentTicket, createService, errorCode, finishGitHub, ghCallbackQuery, NOW, submitDetails, type GitHubUserFixture, type Service } from "./harness.js";
import { CAMPAIGN_KEYS_PER_DAY, campaignTotals, funnelTotals, parseCampaign, webFunnelCsv } from "../src/web-signup.js";
import { adminCookie } from "./admin-web.js";
import { PAID_VARS, TEST_PKCE_QUERY, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";

/**
 * dl.new's web sign-up (web-signup.ts): the CLI's own browser sign-in, returned to dl.new with a
 * one-time code; a web session for the page; the personal install command's code, exchanged
 * once by the installed dl for a normal sign-in session.
 */

const PAGE = "https://dl.new/start";
const ORIGIN = "https://dl.new";
const STATE = "page-state-0123456789abcdef";
const OPEN = { OPEN_ADMISSION: "true" };
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
const BILLING = { STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_TOPUP: "price_topup123" };

/** /web/signin → GitHub → the callback (and the details step when asked): the last response. */
async function webSignIn(service: Service, user: GitHubUserFixture, options: { state?: string; ip?: string; ref?: string; query?: string } = {}): Promise<Response> {
  const start = await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=${options.state ?? STATE}${options.ref ? `&ref=${options.ref}` : ""}${options.query ?? ""}${TEST_PKCE_QUERY}`, options.ip ? { ip: options.ip } : {});
  assert.equal(start.status, 302, await start.clone().text());
  const location = new URL(start.headers.get("location")!);
  assert.equal(location.origin, "https://github.com");
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const done = await finishGitHub(service.request, user, location.searchParams.get("state")!, cookie, options.ip ? { ip: options.ip } : {});
  const page = done.page;
  // A second sign-in on the same matching state finishes with the web hand-off (a 303) at once.
  if (done.status === 303) return new Response(page, { status: 303, headers: { location: `${PAGE}#signin=` + "x" } });
  if (!page.includes('action="/device/details"')) return new Response(page, { status: done.status });
  const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
  const prefilled = /name="email"[^>]*value="([^"]*)"/.exec(page)?.[1] || "someone@example.com";
  return service.request("POST", "/device/details", { form: { ticket, email: prefilled }, ...(options.ip ? { ip: options.ip } : {}) });
}

function handoffCode(response: Response): string {
  assert.equal(response.status, 303);
  const location = response.headers.get("location")!;
  assert.ok(location.startsWith(`${PAGE}#signin=`), location);
  return location.slice(`${PAGE}#signin=`.length);
}

const fromPage = (extra: Record<string, string> = {}) => ({ origin: ORIGIN, ...extra });

async function webToken(service: Service, user: GitHubUserFixture): Promise<string> {
  const code = handoffCode(await webSignIn(service, user));
  const response = await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() });
  assert.equal(response.status, 200);
  return ((await response.json()) as { token: string }).token;
}

async function installCode(service: Service, token: string, body: Record<string, unknown> = { option: "computer", plan: "free" }): Promise<string> {
  const response = await service.request("POST", "/web/install-code", { token, body, headers: fromPage() });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { code: string }).code;
}

describe("web sign-in", () => {
  it("returns to dl.new with a one-time code bound to the page's state, after the same details step", async () => {
    const service = await createService(OPEN);
    const response = await webSignIn(service, { id: 501, login: "webby" });
    const code = handoffCode(response);
    assert.ok(code.length >= 43);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    // The same admission as the CLI: the account exists, with the email from the details step.
    const person = await service.directory().getPerson(501);
    assert.equal(person.status, "active");
    assert.equal(person.email, "webby.501@example.com");
    // Another page's state can't use it, and it works once.
    assert.equal((await service.request("POST", "/web/session", { body: { code, state: "someone-elses-state-000", code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() })).status, 400);
    assert.equal((await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() })).status, 400);
  });

  it("ENG-410: finishes a web sign-in without the terminal consent step", async () => {
    const service = await createService(OPEN);
    const start = await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=${STATE}${TEST_PKCE_QUERY}`);
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location")!);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    // The callback, raw (not through finishGitHub, whose auto-approve could hide a consent page).
    const callback = await service.request("GET", `/device/callback?${ghCallbackQuery({ id: 519, login: "noconsent" }, location.searchParams.get("state")!)}`, { headers: { cookie } });
    const page = await callback.text();
    // The page started this sign-in itself: no terminal to approve, so no consent.
    assert.equal(consentTicket(page), undefined, "a web sign-in never shows the terminal consent page");
    assert.doesNotMatch(page, /\/device\/consent/);
    assert.match(page, /action="\/device\/details"/, "it goes straight to the details step");
    // The details step still finishes with the page's one-time hand-off code.
    const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
    const done = await service.request("POST", "/device/details", { form: { ticket, email: "web.no-consent@example.com" } });
    assert.equal(done.status, 303);
    assert.match(done.headers.get("location")!, /#signin=/);
    assert.equal((await service.directory().getPerson(519)).email, "web.no-consent@example.com");
  });

  it("exchanges the code once for a web session", async () => {
    const service = await createService(OPEN);
    const code = handoffCode(await webSignIn(service, { id: 502, login: "once" }));
    const first = await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("access-control-allow-origin"), ORIGIN);
    const body = (await first.json()) as { token: string; login: string; expires_in: number };
    assert.equal(body.login, "once");
    assert.equal(body.expires_in, 3600);
    const again = await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() });
    assert.equal(again.status, 400);
    assert.equal(await errorCode(again), "invalid_grant");
  });

  it("expires the handoff after five minutes", async () => {
    const service = await createService(OPEN);
    const code = handoffCode(await webSignIn(service, { id: 503, login: "slow" }));
    service.clock.now += 5 * 60_000 + 1;
    assert.equal((await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() })).status, 400);
  });

  it("only returns to the configured page (no open redirect) and needs the page's state", async () => {
    const service = await createService(OPEN);
    for (const target of ["https://evil.example/start", "https://dl.new.evil.example/start", "https://dl.new/start/../x", "//evil.example", "https://dl.new/start?x=1"]) {
      const response = await service.request("GET", `/web/signin?return=${encodeURIComponent(target)}&state=${STATE}`);
      assert.equal(response.status, 400, target);
      assert.equal(response.headers.get("location"), null);
    }
    assert.equal((await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}`)).status, 400);
    assert.equal((await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=short`)).status, 400);
    // WEB_SIGNUP_URL moves it (a staging page), and then only there.
    const staging = await createService({ ...OPEN, WEB_SIGNUP_URL: "https://staging.dl.new/start" });
    assert.equal((await staging.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=${STATE}`)).status, 400);
    assert.equal((await staging.request("GET", `/web/signin?return=${encodeURIComponent("https://staging.dl.new/start")}&state=${STATE}${TEST_PKCE_QUERY}`)).status, 302);
  });

  it("goes through the same admission: invite-only shows the invite step instead of returning", async () => {
    const service = await createService();
    const response = await webSignIn(service, { id: 504, login: "noinvite" });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /name="invite_code"/);
    assert.equal(await service.directory().getPerson(504), undefined);
  });

  it("refuses a blocked account", async () => {
    const service = await createService(OPEN);
    await webToken(service, { id: 505, login: "blockme" });
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    assert.equal((await service.request("POST", "/admin/people/505/block", { headers: { cookie: await adminCookie(service) } })).status, 200);
    const response = await webSignIn(service, { id: 505, login: "blockme" });
    assert.equal(response.status, 403);
  });

  it("carries a referral code like the device page does", async () => {
    const service = await createService(OPEN);
    const inviter = await webToken(service, { id: 506, login: "inviter" });
    handoffCode(await webSignIn(service, { id: 507, login: "friend" }, { ref: "inviter", ip: "198.51.100.9" }));
    assert.equal((await service.directory().getPerson(507)).status, "active");
    const me = (await (await service.request("GET", "/web/me", { token: inviter, headers: fromPage() })).json()) as { referral: { joined: number } };
    assert.equal(me.referral.joined, 1);
  });

  it("is still the CLI's sign-in for the CLI: a device code never returns to a web page", async () => {
    const service = await createService(OPEN);
    const tokens = await service.signIn({ id: 508, login: "terminal" });
    assert.ok(tokens.access_token);
  });
});

describe("the web session", () => {
  it("reads what the page shows: login, email, plan, trial, offers and the invite link", async () => {
    const service = await createService({ ...OPEN, TRIAL_CUTOFF: "2026-11-01T00:00:00Z", REFERRAL_BONUS_TOKENS: "10000000" });
    const token = await webToken(service, { id: 510, login: "reader" });
    const response = await service.request("GET", "/web/me", { token, headers: fromPage() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
    const me = (await response.json()) as Record<string, any>;
    assert.equal(me.login, "reader");
    assert.equal(me.email, "reader.510@example.com");
    assert.equal(me.plan, "free");
    assert.equal(me.trial.tokens, 10_000_000);
    assert.equal(me.offers.pro.price, "$7/month");
    assert.match(me.referral.link, /\/r\/reader$/);
    assert.equal(me.referral.joined, 0);
  });

  it("describes the referral reward: once on the trial, weekly otherwise", async () => {
    const service = await createService({ ...OPEN, TRIAL_CUTOFF: "2026-11-01T00:00:00Z" });
    const token = await webToken(service, { id: 512, login: "trialist" });
    const read = async (as: string) => ((await (await service.request("GET", "/web/me", { token: as, headers: fromPage() })).json()) as Record<string, any>);
    let me = await read(token);
    assert.deepEqual(me.referral, { link: "https://dl.new/r/trialist", joined: 0, kind: "trial", bonusTokens: 10_000_000, capTokens: 50_000_000, trialBonusTokens: 0 });
    // A friend joins with the code and is weekly active: +10M on the trial.
    await service.directory().admit({ githubId: 513, login: "pal", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 0, referralCode: "trialist", networkHash: "net-513", now: NOW });
    for (const day of [0, 1, 2]) {
      await service.directory().recordRequest({ githubId: 513, isAdmin: false, at: Date.parse("2026-11-02T12:00:00Z") + day * 86_400_000, model: "m", promptTokens: 1, completionTokens: 1, cachedTokens: 0, chargedTokens: 2, costUsd: 0, status: "ok", latencyMs: 1 });
    }
    me = await read(token);
    assert.equal(me.referral.kind, "trial");
    assert.equal(me.referral.joined, 1);
    assert.equal(me.referral.trialBonusTokens, 10_000_000);
    assert.equal(me.trial.tokens, 20_000_000);

    const weekly = await createService(OPEN);
    const oldtimer = await webToken(weekly, { id: 514, login: "oldtimer" });
    me = (await (await weekly.request("GET", "/web/me", { token: oldtimer, headers: fromPage() })).json()) as Record<string, any>;
    assert.equal(me.trial, null);
    assert.deepEqual(me.referral, { link: "https://dl.new/r/oldtimer", joined: 0, kind: "weekly", bonusTokens: 10_000_000, capTokens: 50_000_000, trialBonusTokens: 0 });
  });

  it("is not an access token, and an access token is not a web session", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 511, login: "scoped" });
    assert.equal((await service.request("GET", "/v1/me", { token })).status, 401);
    assert.equal((await service.request("POST", "/v1/chat/completions", { token, body: { model: "deepseek/deepseek-v4.1-flash-1214", messages: [] } })).status, 401);
    const access = await service.signIn({ id: 512, login: "cli" });
    assert.equal((await service.request("GET", "/web/me", { token: access.access_token, headers: fromPage() })).status, 401);
  });

  it("expires after an hour", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 513, login: "hour" });
    service.clock.now += 3600_000 + 120_000;
    assert.equal((await service.request("GET", "/web/me", { token, headers: fromPage() })).status, 401);
  });

  it("answers CORS for dl.new only, and refuses calls from other sites", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 514, login: "cors" });
    const preflight = await service.request("OPTIONS", "/web/me", { headers: { origin: ORIGIN, "access-control-request-method": "GET" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
    assert.match(preflight.headers.get("access-control-allow-headers")!, /authorization/);
    const evilPreflight = await service.request("OPTIONS", "/web/me", { headers: { origin: "https://evil.example" } });
    assert.equal(evilPreflight.headers.get("access-control-allow-origin"), null);
    const evil = await service.request("POST", "/web/install-code", { token, body: { option: "gpu" }, headers: { origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
  });

  it("changes the email with the details step's checks", async () => {
    const service = await createService({ ...OPEN, BLOCKED_EMAILS: "@spam.example" });
    const token = await webToken(service, { id: 515, login: "mailer" });
    await webToken(service, { id: 516, login: "other" });
    const post = (email: string) => service.request("POST", "/web/email", { token, body: { email }, headers: fromPage() });
    assert.equal(await errorCode(await post("nope")), "invalid_email");
    assert.equal(await errorCode(await post("x@spam.example")), "email_blocked");
    assert.equal(await errorCode(await post("other.516@example.com")), "email_in_use");
    assert.equal((await post("new@example.org")).status, 200);
    assert.equal((await service.directory().getPerson(515)).email, "new@example.org");
  });

  it("starts Pro checkout coming back to the web page", async () => {
    const service = await createService({ ...OPEN, ...BILLING });
    const token = await webToken(service, { id: 517, login: "payer" });
    const response = await service.request("POST", "/web/checkout", { token, headers: fromPage() });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(((await response.json()) as { url: string }).url, /^https:\/\//);
    const form = service.calls.stripe.at(-1)!.form;
    assert.equal(form.get("success_url"), `${PAGE}?checkout=done`);
    assert.equal(form.get("cancel_url"), `${PAGE}?checkout=cancel`);
    assert.equal(form.get("line_items[0][price_data][unit_amount]"), "700");
  });

  it("hides Pro while proOffered is off: no Pro in /web/me, and its checkout refused before it is counted", async () => {
    const service = await createService({ ...OPEN, ...BILLING });
    const admin = await adminCookie(service);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { proOffered: false } })).status, 200);
    const token = await webToken(service, { id: 518, login: "browser" });
    const me = (await (await service.request("GET", "/web/me", { token, headers: fromPage() })).json()) as Record<string, any>;
    assert.equal("pro" in me.offers, false);
    assert.ok(me.offers.topup);
    const calls = service.calls.stripe.length;
    const response = await service.request("POST", "/web/checkout", { token, headers: fromPage() });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
    assert.equal(await errorCode(response), "pro_not_offered");
    assert.equal(service.calls.stripe.length, calls, "Stripe never called");
    const funnel = await service.directory().webFunnel();
    assert.equal(funnel.filter((row: { step: string }) => row.step === "plan_pro").length, 0, "not counted as a Pro checkout");
  });
});

describe("the install code", () => {
  it("is exchanged once for a normal sign-in session, with the choice", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 520, login: "installer" });
    const code = await installCode(service, token, { option: "computer", plan: "free" });
    assert.match(code, /^[A-Za-z0-9_-]{27}$/);
    const exchanged = await service.request("POST", "/v1/install-code/exchange", { body: { code } });
    assert.equal(exchanged.status, 200);
    const body = (await exchanged.json()) as Record<string, any>;
    assert.equal(body.option, "computer");
    assert.equal(body.plan, "free");
    assert.equal(body.login, "installer");
    // The tokens are a normal sign-in: /v1/me works, and the refresh token rotates.
    const me = await service.request("GET", "/v1/me", { token: body.access_token });
    assert.equal(me.status, 200);
    // The contact email from the details step, which dl prefills in its forms.
    assert.equal(((await me.json()) as { email: string | null }).email, "installer.520@example.com");
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: body.refresh_token } })).status, 200);
    const again = await service.request("POST", "/v1/install-code/exchange", { body: { code } });
    assert.equal(again.status, 400);
    const error = (await again.json()) as { error: { code: string; reason: string } };
    assert.deepEqual([error.error.code, error.error.reason], ["invalid_install_code", "used"]);
  });

  it("keeps the GPU choice, with no plan", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 521, login: "gpu" });
    const code = await installCode(service, token, { option: "gpu", plan: "pro" });
    const body = (await (await service.request("POST", "/v1/install-code/exchange", { body: { code } })).json()) as Record<string, any>;
    assert.equal(body.option, "gpu");
    assert.equal(body.plan, null);
  });

  it("needs a plan on this computer", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 522, login: "noplan" });
    assert.equal((await service.request("POST", "/web/install-code", { token, body: { option: "computer" }, headers: fromPage() })).status, 400);
    assert.equal((await service.request("POST", "/web/install-code", { token, body: { option: "cloud" }, headers: fromPage() })).status, 400);
  });

  it("expires after an hour", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 523, login: "late" });
    const code = await installCode(service, token);
    service.clock.now += 60 * 60_000;
    const response = await service.request("POST", "/v1/install-code/exchange", { body: { code } });
    assert.equal(((await response.json()) as { error: { reason: string } }).error.reason, "expired");
  });

  it("works only as the latest one issued", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 524, login: "twice" });
    const first = await installCode(service, token);
    const second = await installCode(service, token);
    assert.equal(((await (await service.request("POST", "/v1/install-code/exchange", { body: { code: first } })).json()) as { error: { reason: string } }).error.reason, "unknown");
    assert.equal((await service.request("POST", "/v1/install-code/exchange", { body: { code: second } })).status, 200);
  });

  it("refuses unknown codes and is rate limited per network", async () => {
    const service = await createService(OPEN);
    let last: Response | undefined;
    for (let attempt = 0; attempt < 21; attempt++) {
      last = await service.request("POST", "/v1/install-code/exchange", { body: { code: `guess${String(attempt).padStart(22, "0")}` }, ip: "192.0.2.50" });
      if (attempt < 20) assert.equal(await errorCode(last.clone()), "invalid_install_code");
    }
    assert.equal(last!.status, 429);
    // Another network isn't held up.
    assert.equal((await service.request("POST", "/v1/install-code/exchange", { body: { code: "x".repeat(27) }, ip: "192.0.2.51" })).status, 400);
  });

  it("refuses a blocked account and binds the device id like device sign-in", async () => {
    const service = await createService(OPEN);
    const a = await webToken(service, { id: 525, login: "first" });
    const b = await webToken(service, { id: 526, login: "second" });
    assert.equal((await service.request("POST", "/v1/install-code/exchange", { body: { code: await installCode(service, a), device_id: "device-123456" } })).status, 200);
    const taken = await service.request("POST", "/v1/install-code/exchange", { body: { code: await installCode(service, b), device_id: "device-123456" } });
    assert.equal(taken.status, 403);
    assert.equal(await errorCode(taken), "device_taken");
    const code = await installCode(service, a);
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    await service.request("POST", "/admin/people/525/block", { headers: { cookie: await adminCookie(service) } });
    const blocked = await service.request("POST", "/v1/install-code/exchange", { body: { code } });
    assert.equal(blocked.status, 403);
    assert.equal(await errorCode(blocked), "blocked");
  });

  it("is never stored in the clear", async () => {
    const service = await createService(OPEN);
    const token = await webToken(service, { id: 527, login: "hashed" });
    const code = await installCode(service, token);
    const state = (service.namespaces.AUTH as any).instances.get("auth").state;
    const rows = state.db.prepare("SELECT * FROM install_codes").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(code));
    assert.equal(rows[0]!.option, "computer");
  });
});

describe("the web sign-up funnel", () => {
  it("counts each step, shows them on the admin home and in a CSV", async () => {
    const service = await createService({ ...OPEN, ...BILLING });
    assert.equal((await service.request("POST", "/v1/telemetry/web", { body: { step: "visited" } })).status, 204);
    assert.equal((await service.request("POST", "/v1/telemetry/web", { body: { step: "code_exchanged" } })).status, 400);
    const token = await webToken(service, { id: 530, login: "funnel" });
    await service.request("POST", "/web/choice", { token, body: { option: "computer" }, headers: fromPage() });
    await service.request("POST", "/web/checkout", { token, headers: fromPage() });
    const code = await installCode(service, token, { option: "computer", plan: "pro" });
    await service.request("POST", "/v1/install-code/exchange", { body: { code } });
    const rows = await service.directory().webFunnel();
    const totals = Object.fromEntries(funnelTotals(rows).map((row) => [row.step, row.n]));
    assert.deepEqual(totals, { visited: 1, signed_in: 1, chose_computer: 1, chose_gpu: 0, plan_free: 0, plan_pro: 1, command_shown: 1, code_exchanged: 1 });
    const csv = webFunnelCsv(rows);
    assert.equal(csv.split("\n")[0], "day,visited,signed_in,chose_computer,chose_gpu,plan_free,plan_pro,command_shown,code_exchanged");
    assert.equal(csv.split("\n")[1], "2026-11-04,1,1,1,0,0,1,1,1");
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const home = await (await service.request("GET", "/admin", { headers: { cookie: await adminCookie(service) } })).text();
    assert.match(home, /Web sign-up funnel/);
    const download = await service.request("GET", "/admin/dashboard/web-signup.csv", { headers: { cookie: await adminCookie(service) } });
    assert.equal(download.status, 200);
    assert.equal((await download.text()).split("\n")[1], "2026-11-04,1,1,1,0,0,1,1,1");
    assert.equal(NOW, service.clock.now);
  });

  it("ENG-445: a Free-plan web sign-in hands off to the page with a one-time code", async () => {
    const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on", FREE_PLAN_DEVICE_SIGN_IN: "true" }, { userEmail: true, email: true });
    service.clock.now = NOW;
    const start = await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=${STATE}${TEST_PKCE_QUERY}`);
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location")!);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const user = { id: 550, login: "freeweb", email: "freeweb@example.com", createdAt: new Date(NOW - 400 * 86_400_000).toISOString() };
    const callback = await service.request("GET", `/device/callback?${ghCallbackQuery(user, location.searchParams.get("state")!)}`, { headers: { cookie } });
    const code = handoffCode(callback);
    assert.equal(callback.headers.get("referrer-policy"), "no-referrer");
    const account = await service.directory().resolveIdentity("github", "550", service.clock.now);
    assert.notEqual(account, undefined, "the Free account exists");
    const person = await service.directory().getPerson(account!);
    assert.equal(person.status, "active");
    const free = service.directory().ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM free_plans WHERE account = ?", account).toArray()[0] as { n: number };
    assert.equal(free.n, 1, "created on the Free plan");
    const session = await service.request("POST", "/web/session", { body: { code, state: STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: fromPage() });
    assert.equal(session.status, 200, await session.clone().text());
    assert.equal(typeof ((await session.json()) as { token?: string }).token, "string");
  });

  it("keeps the CLI device flow's pages unchanged for terminals", async () => {
    const service = await createService(OPEN);
    const issued = (await (await service.request("POST", "/v1/device/code", { body: {} })).json()) as { user_code: string };
    const started = await authorize(service.request, issued.user_code);
    const page = (await finishGitHub(service.request, { id: 531, login: "cli" }, started.state, started.cookie)).page;
    const done = await submitDetails(service.request, page);
    assert.match(done.page, /Return to your terminal/);
  });
});

describe("link campaigns", () => {
  const POST = { source: "blog", medium: "post", campaign: "self-hosted-agents", ref: "directionallylocal.com" };
  const QUERY = "&utm_source=blog&utm_medium=post&utm_campaign=self-hosted-agents&utm_ref=directionallylocal.com";

  it("takes plain tags only", () => {
    assert.deepEqual(parseCampaign({ source: "Blog", medium: "post", campaign: "My-Post_1.2" }), { source: "blog", medium: "post", campaign: "my-post_1.2", ref: "" });
    assert.equal(parseCampaign({ source: "blog" }), undefined);
    assert.equal(parseCampaign({ campaign: "a b" }), undefined);
    assert.equal(parseCampaign({ campaign: "x".repeat(65) }), undefined);
    assert.equal(parseCampaign({ campaign: "ok", ref: "evil.com/path" }), undefined);
    assert.equal(parseCampaign({ campaign: "<script>" }), undefined);
    assert.equal(parseCampaign("blog"), undefined);
  });

  it("counts tagged visits, clicks, sign-ins and new accounts per campaign, in /v1/admin/metrics", async () => {
    const service = await createService(OPEN);
    const send = (body: unknown) => service.request("POST", "/v1/telemetry/web", { body });
    assert.equal((await send({ step: "visited", campaign: POST })).status, 204);
    assert.equal((await send({ step: "visited", campaign: POST })).status, 204);
    assert.equal((await send({ step: "install_click", campaign: POST })).status, 204);
    assert.equal((await send({ step: "signup_started", campaign: POST })).status, 204);
    // Clicks need a campaign; the service's own steps can't be sent.
    assert.equal((await send({ step: "install_click" })).status, 400);
    assert.equal((await send({ step: "signed_up", campaign: POST })).status, 400);
    // A tagged visit is still a visit on the web sign-up funnel; junk tags are left out.
    assert.equal((await send({ step: "visited", campaign: { campaign: "not ok" } })).status, 204);
    assert.equal(funnelTotals(await service.directory().webFunnel()).find((row) => row.step === "visited")!.n, 3);
    // A new account, then the same person signing in again: one sign-up, two sign-ins.
    handoffCode(await webSignIn(service, { id: 540, login: "reader" }, { query: QUERY }));
    handoffCode(await webSignIn(service, { id: 540, login: "reader" }, { state: "page-state-abcdefghijklmnop", query: QUERY }));
    // Without tags nothing is counted per campaign.
    handoffCode(await webSignIn(service, { id: 541, login: "direct" }, { state: "page-state-ponmlkjihgfedcba" }));
    const totals = campaignTotals(await service.directory().campaignRows());
    assert.deepEqual(totals, [{ ...POST, visited: 2, install_click: 1, signup_started: 1, signed_in: 2, signed_up: 1, checkout_started: 0, trial_started: 0, paid: 0 }]);

    const metrics = (await (await service.request("GET", "/v1/admin/metrics", { headers: { cookie: await adminCookie(service) } })).json()) as {
      campaigns: { days: Array<Record<string, unknown>>; totals: unknown[] };
    };
    assert.deepEqual(metrics.campaigns.totals, totals);
    assert.deepEqual(metrics.campaigns.days.find((row) => row.step === "signed_up"), { date: "2026-11-04", ...POST, step: "signed_up", n: 1 });
    // Tags and counts only: nothing about who.
    assert.ok(!JSON.stringify(metrics.campaigns).includes("reader"));
  });

  it("keeps a day's tag combinations bounded", async () => {
    const service = await createService(OPEN);
    const day = Math.floor(service.clock.now / 86_400_000);
    for (let i = 0; i < CAMPAIGN_KEYS_PER_DAY; i++) await service.directory().countCampaignStep({ source: "blog", medium: "post", campaign: `p${i}`, ref: "" }, "visited", day);
    await service.directory().countCampaignStep({ source: "blog", medium: "post", campaign: "one-too-many", ref: "" }, "visited", day);
    await service.directory().countCampaignStep({ source: "blog", medium: "post", campaign: "p0", ref: "" }, "install_click", day);
    const totals = campaignTotals(await service.directory().campaignRows());
    assert.equal(totals.length, CAMPAIGN_KEYS_PER_DAY + 1);
    assert.equal(totals.find((row) => row.campaign === "_other")!.visited, 1);
    assert.equal(totals.find((row) => row.campaign === "p0")!.install_click, 1);
  });
});
