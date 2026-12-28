import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, FakeStripe, PAID_VARS, PAGE_STATE, githubRoundTrip, webhook, type SessionResponse, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { FakeGoogle, GOOGLE_VARS, googleRoundTrip } from "./google-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { parseTouch, touchFromCampaign, touchFromFlat } from "../src/web-signup.js";

/**
 * ENG-607: every route into the service keeps the account's first and last touch (web-signup.ts
 * Touch JSON) on the people row, next to the flat signup_source/signup_campaign ENG-477 already
 * stores. The first touch is written once; the last touch only moves forward.
 */

const KEYS = { OPENAI_API_KEY: "sk_test_dummy", OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
const NOW = Date.UTC(2026, 11, 10, 10);
const DAY = 86_400_000;

interface PersonTouchRow {
  first_touch: string | null;
  last_touch: string | null;
  last_touch_at: number | null;
  signup_source: string | null;
  signup_campaign: string | null;
}

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  return service;
}

/** A full touch, with any field overridden. */
function touch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { source: "producthunt", medium: "social", campaign: "launch", content: "post", ref: "t.co", path: "/pricing", at: NOW - DAY, ...overrides };
}

/** The account OAuth round trip, then the page's session POST with `extra` fields. */
async function githubSession(service: Service, user: { id: number; login: string }, extra: Record<string, unknown> = {}, returnTo = "https://dl.new/account") {
  const fragment = await githubRoundTrip(service, user, returnTo);
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", {
    body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, ...extra },
    headers: DL,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as SessionResponse;
  const sub = JSON.parse(Buffer.from(body.token.split(".")[1]!, "base64url").toString()).sub as string;
  const account = Number(sub);
  const person = (await service.directory().getPerson(account)) as unknown as PersonTouchRow | undefined;
  assert.ok(person, "the session's account has a person row");
  return { person, account, token: body.token, created: body.created };
}

const personOf = async (service: Service, account: number) => (await service.directory().getPerson(account)) as unknown as PersonTouchRow;

describe("parseTouch (ENG-607)", () => {
  it("keeps only the allowlisted keys", () => {
    const parsed = parseTouch({ ...touch(), evil: "x", email: "a@b.c" }, NOW);
    assert.deepEqual(parsed, { source: "producthunt", medium: "social", campaign: "launch", content: "post", ref: "t.co", path: "/pricing", at: NOW - DAY });
    assert.ok(parsed && !("evil" in parsed));
  });

  it("rejects a tag that isn't plain", () => {
    assert.equal(parseTouch({ campaign: "Not A Tag" }, NOW), undefined);
    assert.equal(parseTouch({ source: "<script>" }, NOW), undefined);
    assert.equal(parseTouch({ ref: "https://evil.example/x" }, NOW), undefined);
    assert.equal(parseTouch({ content: "a b" }, NOW), undefined);
  });

  it("caps the path", () => {
    assert.equal(parseTouch({ path: "/" + "a".repeat(128) }, NOW), undefined);
    assert.ok(parseTouch({ path: "/" + "a".repeat(127) }, NOW));
    assert.equal(parseTouch({ path: "no-slash" }, NOW), undefined);
  });

  it("clamps a future at to now, and defaults a missing one", () => {
    assert.equal(parseTouch({ campaign: "launch", at: NOW + DAY }, NOW)?.at, NOW);
    assert.equal(parseTouch({ campaign: "launch" }, NOW)?.at, NOW);
    assert.equal(parseTouch({ campaign: "launch", at: -5 }, NOW)?.at, NOW);
    assert.equal(parseTouch({ campaign: "launch", at: 1.5 }, NOW)?.at, NOW);
    assert.equal(parseTouch({ campaign: "launch", at: "123" }, NOW)?.at, NOW);
  });

  it("returns undefined for an empty object and for junk", () => {
    assert.equal(parseTouch({}, NOW), undefined);
    assert.equal(parseTouch({ source: "", medium: "", campaign: "", content: "", ref: "", path: "" }, NOW), undefined);
    assert.equal(parseTouch(null, NOW), undefined);
    assert.equal(parseTouch(undefined, NOW), undefined);
    assert.equal(parseTouch("x", NOW), undefined);
    assert.equal(parseTouch([], NOW), undefined);
    assert.equal(parseTouch(7, NOW), undefined);
  });

  it("derives a touch from a flat campaign or a plain source", () => {
    const campaign = { source: "x", medium: "launch", campaign: "sina", ref: "t.co" };
    assert.deepEqual(touchFromCampaign(campaign, NOW), { source: "x", medium: "launch", campaign: "sina", content: "", ref: "t.co", path: "", at: NOW });
    assert.deepEqual(touchFromFlat(campaign, undefined, NOW), touchFromCampaign(campaign, NOW));
    assert.deepEqual(touchFromFlat(undefined, "direct", NOW), { source: "direct", medium: "", campaign: "", content: "", ref: "", path: "", at: NOW });
    assert.equal(touchFromFlat(undefined, undefined, NOW), undefined);
    assert.equal(touchFromFlat("Old Page Text", undefined, NOW), undefined);
  });
});

describe("GitHub session touches (ENG-607)", () => {
  it("stores a new Free account's first and last touch", async () => {
    const service = await world();
    const first = touch({ campaign: "first", at: NOW - 2 * DAY });
    const last = touch({ campaign: "last", at: NOW - DAY });
    const { person } = await githubSession(service, { id: 987654401, login: "touch-new" }, { firstTouch: first, lastTouch: last });
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 2 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...last, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);
  });

  it("moves last_touch forward on a newer sign-in and never overwrites first_touch", async () => {
    const service = await world();
    const first = touch({ campaign: "first", at: NOW - 3 * DAY });
    const last = touch({ campaign: "last", at: NOW - 2 * DAY });
    const { account } = await githubSession(service, { id: 987654402, login: "touch-again" }, { firstTouch: first, lastTouch: last });

    const newer = touch({ campaign: "newer", at: NOW - DAY });
    await githubSession(service, { id: 987654402, login: "touch-again" }, { lastTouch: newer });
    let person = await personOf(service, account);
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 3 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...newer, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);

    const older = touch({ campaign: "older", at: NOW - 5 * DAY });
    await githubSession(service, { id: 987654402, login: "touch-again" }, { lastTouch: older });
    person = await personOf(service, account);
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 3 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...newer, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);
  });

  it("leaves all three null for a session with no touch", async () => {
    const service = await world();
    const { person } = await githubSession(service, { id: 987654403, login: "touch-none" });
    assert.equal(person.first_touch, null);
    assert.equal(person.last_touch, null);
    assert.equal(person.last_touch_at, null);
  });

  it("keeps the flat campaign and source, and derives a first touch from them", async () => {
    const service = await world();
    const campaign = { source: "lucentcode", medium: "partner", campaign: "lucentcode", ref: "" };
    const { person } = await githubSession(service, { id: 987654404, login: "touch-flat" }, { campaign, source: "lucentcode" });
    assert.equal(person.signup_source, "lucentcode");
    assert.equal(person.signup_campaign, "lucentcode");
    assert.deepEqual(JSON.parse(person.first_touch!), { source: "lucentcode", medium: "partner", campaign: "lucentcode", content: "", ref: "", path: "", at: NOW });
    assert.deepEqual(JSON.parse(person.last_touch!), JSON.parse(person.first_touch!));
    assert.equal(person.last_touch_at, NOW);
  });

  it("stores touches on a /trial sign-up", async () => {
    const service = await world();
    const first = touch({ campaign: "trial-first", at: NOW - 2 * DAY });
    const last = touch({ campaign: "trial-last", at: NOW - DAY });
    const { person } = await githubSession(service, { id: 987654405, login: "touch-trial" }, { trial: true, firstTouch: first, lastTouch: last }, "https://dl.new/trial");
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 2 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...last, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);
  });
});

describe("Checkout claim touches (ENG-607)", () => {
  it("backfills first_touch and sets last_touch on a claim, and an older second claim changes neither", async () => {
    const service = await world({ CARD_TRIAL: "false" });
    const stripe = new FakeStripe(service);
    const { account, token } = await githubSession(service, { id: 987654406, login: "touch-claim" });
    assert.equal((await personOf(service, account)).first_touch, null);

    const first = touch({ campaign: "claim-first", at: NOW - 2 * DAY });
    const last = touch({ campaign: "claim-last", at: NOW - DAY });
    const checkout = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter", firstTouch: first, lastTouch: last }, headers: DL });
    assert.equal(checkout.status, 200, await checkout.clone().text());
    const { sessionId } = (await checkout.json()) as { sessionId: string };
    const paid = stripe.pay(sessionId);
    assert.equal(stripe.sessions.get(sessionId)!.form.get("metadata[first_touch]"), JSON.stringify({ ...first, at: NOW - 2 * DAY }));
    assert.equal(stripe.sessions.get(sessionId)!.form.get("metadata[last_touch]"), JSON.stringify({ ...last, at: NOW - DAY }));
    const claimed = await service.request("POST", "/web/checkout/claim", { body: { sessionId }, token });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    await service.settle();
    let person = await personOf(service, account);
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 2 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...last, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);

    // End the first subscription so the account has no plan: a second claim can then land.
    const subscription = stripe.subscriptions.get(paid.subscription!)!;
    assert.equal((await webhook(service, "customer.subscription.deleted", stripe.subscriptionObject(subscription))).status, 200);

    // A second claim with an older touch: neither the first nor the last touch moves.
    const older = touch({ campaign: "claim-older", at: NOW - 4 * DAY });
    const second = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter", firstTouch: older, lastTouch: older }, headers: DL });
    assert.equal(second.status, 200, await second.clone().text());
    const secondId = ((await second.json()) as { sessionId: string }).sessionId;
    stripe.pay(secondId);
    const again = await service.request("POST", "/web/checkout/claim", { body: { sessionId: secondId }, token });
    assert.equal(again.status, 200, await again.clone().text());
    await service.settle();
    person = await personOf(service, account);
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 2 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...last, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);
  });

  it("a checkout another account wins on a race leaves this account's touches null", async () => {
    const service = await world({ CARD_TRIAL: "false" });
    const stripe = new FakeStripe(service);
    const { account, token } = await githubSession(service, { id: 987654407, login: "touch-race" });
    const first = touch({ campaign: "race-first", at: NOW - 2 * DAY });
    const last = touch({ campaign: "race-last", at: NOW - DAY });
    const checkout = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter", firstTouch: first, lastTouch: last }, headers: DL });
    assert.equal(checkout.status, 200, await checkout.clone().text());
    const { sessionId } = (await checkout.json()) as { sessionId: string };
    stripe.pay(sessionId);
    // The race the ordering in claimCheckout exists for: this request read the row as unclaimed,
    // and another account claims it before this one's claim lands. The touches must stay off the
    // account that didn't get the checkout.
    const dir = service.directory();
    const realClaim = dir.claimPaidCheckout.bind(dir);
    dir.claimPaidCheckout = async (id: string, _account: number, at: number) => {
      await realClaim(id, 987654499, at);
      return "taken" as const;
    };
    const claimed = await service.request("POST", "/web/checkout/claim", { body: { sessionId }, token });
    assert.equal(claimed.status, 409, await claimed.clone().text());
    const person = await personOf(service, account);
    assert.equal(person.first_touch, null);
    assert.equal(person.last_touch, null);
    assert.equal(person.last_touch_at, null);
  });
});

describe("pilot and team touches (ENG-607)", () => {
  it("stores a pilot sign-in's touch", async () => {
    const service = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "ana@example.com", ...GOOGLE_VARS });
    const google = await FakeGoogle.create(service);
    const first = touch({ campaign: "pilot-first", at: NOW - 2 * DAY });
    const last = touch({ campaign: "pilot-last", at: NOW - DAY });
    const fragment = await googleRoundTrip(service, google, { sub: "110169484474386276334", email: "ana@example.com", name: "Ana Example" });
    const response = await service.request("POST", "/web/auth/google/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, firstTouch: first, lastTouch: last, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    const account = Number.parseInt(body.account.accountId.slice(5), 36);
    const person = await personOf(service, account);
    assert.deepEqual(JSON.parse(person.first_touch!), { ...first, at: NOW - 2 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...last, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);
  });

  it("advances last_touch when a team invite is accepted with a newer touch", async () => {
    const service = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "@example.com", ...GOOGLE_VARS });
    const google = await FakeGoogle.create(service);
    const admin = await adminCookie(service);
    await service.signIn({ id: 100, login: "alice" });
    const created = await service.request("POST", "/admin/teams", { headers: { cookie: admin }, body: { owner: 100, tier: "team", seats: 2 } });
    assert.equal(created.status, 201, await created.clone().text());
    const team = ((await created.json()) as { team: { id: string } }).team;
    const invited = await service.request("POST", `/admin/teams/${team.id}/invites`, { headers: { cookie: admin }, body: { email: "ana@example.com" } });
    assert.equal(invited.status, 201, await invited.clone().text());
    const message = [...service.calls.userEmail].reverse().find((entry) => entry.to === "ana@example.com");
    assert.ok(message, "an invite email went out");
    const inviteToken = /https:\/\/dl\.new\/join\?token=([A-Za-z0-9_-]+)/.exec(String(message.text))![1]!;

    const older = touch({ campaign: "join-first", at: NOW - 2 * DAY });
    const fragment = await googleRoundTrip(service, google, { sub: "110169484474386276334", email: "ana@example.com", name: "Ana Example" });
    const signed = await service.request("POST", "/web/auth/google/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, firstTouch: older, lastTouch: older, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(signed.status, 200, await signed.clone().text());
    const session = (await signed.json()) as SessionResponse;
    const account = Number.parseInt(session.account.accountId.slice(5), 36);
    assert.equal((await personOf(service, account)).last_touch_at, NOW - 2 * DAY);

    const newer = touch({ campaign: "join-later", at: NOW - DAY });
    const joined = await service.request("POST", "/web/team/join", { token: session.token, body: { token: inviteToken, lastTouch: newer } });
    assert.equal(joined.status, 200, await joined.clone().text());
    const person = await personOf(service, account);
    assert.deepEqual(JSON.parse(person.first_touch!), { ...older, at: NOW - 2 * DAY });
    assert.deepEqual(JSON.parse(person.last_touch!), { ...newer, at: NOW - DAY });
    assert.equal(person.last_touch_at, NOW - DAY);
  });
});
