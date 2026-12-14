import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, emailSignIn, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, webhook } from "./paid-fixtures.js";
import { FakeGoogle, GOOGLE_VARS, googleRoundTrip } from "./google-fixtures.js";
import { newestTouch, parseTouch, parseTouches, touchFromJson, touchJson, touchesFromBody, type Touch } from "../src/attribution.js";

/**
 * ENG-607 (attribution 3/5): the service stores the first and last touch a sign-up came from on
 * the account, for every route — GitHub web sign-in (Free, trial, paid), Google, the CLI's
 * device sign-in, a claimed Checkout — and backfills the first touch from a Checkout that carried
 * one. First touch is written once; the last advances only on a newer touch; nothing outside the
 * allowlist is kept.
 */

const NOW = Date.UTC(2026, 11, 10, 10);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const FIRST = { source: "joe", medium: "social", campaign: "launch-week", content: "hero", ref: "t.co", path: "/blog/launch", at: NOW - 2 * DAY };
const LAST = { source: "google", medium: "cpc", campaign: "brand", content: "", ref: "google.com", path: "/pricing", at: NOW - 2 * HOUR };
const KEYS = { PAID_PLANS: "true", FREE_PLAN: "on", OPENAI_API_KEY: "sk-openai-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  return service;
}

/** The person row of the session a response issued (the JWT's `sub` is the account number). */
async function personOf(service: Service, response: Response): Promise<Record<string, any>> {
  const { token } = (await response.json()) as { token: string };
  const sub = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string;
  const person = await service.directory().getPerson(Number(sub));
  assert.ok(person, "the session's account has a person row");
  return person as unknown as Record<string, any>;
}

/** The account OAuth round trip, then the page's session POST with `extra` fields. */
async function signInPost(service: Service, user: { id: number; login: string }, extra: Record<string, unknown> = {}, sessionId?: unknown): Promise<Response> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/account");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", {
    body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...(sessionId === undefined ? {} : { sessionId }), ...extra },
    headers: DL,
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response;
}

function stored(json: string | null): Touch | undefined {
  return touchFromJson(json);
}

/** The touch as the service stores it (every allowlisted field, lowercased, `at` as given). */
function normalized(touch: Record<string, unknown>): Touch {
  return parseTouch({ content: "", ref: "", path: "", ...touch })!;
}

describe("attribution: the touch object", () => {
  it("keeps only the allowlisted fields, lowercased, and refuses an invalid value whole", () => {
    assert.deepEqual(parseTouch({ source: " Joe ", medium: "Social", campaign: "Launch-Week", content: "", ref: "t.co", path: "/pricing", at: NOW, evil: "1" }), {
      source: "joe",
      medium: "social",
      campaign: "launch-week",
      content: "",
      ref: "t.co",
      path: "/pricing",
      at: NOW,
    });
    assert.equal(parseTouch({ source: "<script>", campaign: "x" }), undefined, "an invalid tag refuses the touch");
    assert.equal(parseTouch({ campaign: "x", path: "no-slash" }), undefined);
    assert.equal(parseTouch({ campaign: "x", path: "/a b" }), undefined);
    assert.equal(parseTouch({ campaign: "x", at: "yesterday" }), undefined);
    assert.equal(parseTouch({}), undefined, "nothing carried is no touch");
    assert.equal(parseTouch(null), undefined);
    assert.equal(parseTouch("campaign"), undefined);
  });

  it("stamps a missing `at` with the server time, never the future, and keeps a bounded JSON", () => {
    const { lastTouch } = parseTouches({ lastTouch: { source: "direct" } }, NOW);
    assert.equal(lastTouch?.at, NOW);
    const future = parseTouches({ lastTouch: { source: "direct", at: NOW + 30 * DAY } }, NOW).lastTouch;
    assert.equal(future?.at, NOW, "a skewed browser clock can't push the last touch into the future");
    const long = parseTouch({ source: "a".repeat(64), medium: "b".repeat(64), campaign: "c".repeat(64), content: "d".repeat(64), ref: `${"e".repeat(50)}.com`, path: `/${"p".repeat(199)}`, at: NOW })!;
    const json = touchJson(long);
    assert.ok(json.length <= 480, `bounded (${json.length})`);
    assert.deepEqual(touchFromJson(json), { ...long, path: touchFromJson(json)!.path });
  });

  it("folds the flat campaign an older page sends into both touches, and never makes the page's plain source one", () => {
    const touches = touchesFromBody({ campaign: { source: "x", medium: "launch", campaign: "sina", ref: "" } }, NOW);
    assert.deepEqual(touches.firstTouch, { source: "x", medium: "launch", campaign: "sina", content: "", ref: "", path: "", at: NOW });
    assert.deepEqual(touches.lastTouch, touches.firstTouch);
    assert.deepEqual(touchesFromBody({ source: "direct" }, NOW), {}, "a bare visit is not a touch");
    assert.deepEqual(touchesFromBody({}, NOW), {});
  });

  it("picks the newer touch", () => {
    const a = { ...FIRST };
    const b = { ...LAST };
    assert.equal(newestTouch(a, b), b);
    assert.equal(newestTouch(b, a), b);
    assert.equal(newestTouch(undefined, a), a);
  });
});

describe("attribution: the account stores its first and last touch (ENG-607)", () => {
  it("stores both on a Free sign-up", async () => {
    const service = await world();
    const person = await personOf(service, await signInPost(service, { id: 910000001, login: "touch-free" }, { firstTouch: FIRST, lastTouch: LAST }));
    assert.deepEqual(stored(person.first_touch), normalized(FIRST));
    assert.deepEqual(stored(person.last_touch), normalized(LAST));
    assert.equal(person.last_touch_at, LAST.at);
  });

  it("never overwrites the first touch and advances the last only on a newer touch", async () => {
    const service = await world();
    const user = { id: 910000002, login: "touch-again" };
    await signInPost(service, user, { firstTouch: FIRST, lastTouch: LAST });
    // A later sign-in from a different link, and an older last touch: the first stays, the last stays.
    const older = { source: "old", medium: "email", campaign: "welcome", at: NOW - 5 * DAY };
    const second = await personOf(service, await signInPost(service, user, { firstTouch: { source: "other", campaign: "other-link", at: NOW - 10 * DAY }, lastTouch: older }));
    assert.deepEqual(stored(second.first_touch), normalized(FIRST));
    assert.deepEqual(stored(second.last_touch), normalized(LAST), "an out-of-order last touch never rewinds it");
    // A newer one advances it.
    const newer = { source: "hn", medium: "social", campaign: "ask-hn", at: NOW - 60_000 };
    const third = await personOf(service, await signInPost(service, user, { lastTouch: newer }));
    assert.deepEqual(stored(third.last_touch), normalized(newer));
    assert.equal(third.last_touch_at, newer.at);
    assert.deepEqual(stored(third.first_touch), normalized(FIRST));
  });

  it("drops an unknown or malformed touch and leaves both null with none", async () => {
    const service = await world();
    const bad = await personOf(service, await signInPost(service, { id: 910000003, login: "touch-bad" }, { firstTouch: { source: "<script>", campaign: "x" }, lastTouch: {} }));
    assert.equal(bad.first_touch, null);
    assert.equal(bad.last_touch, null);
    const none = await personOf(service, await signInPost(service, { id: 910000004, login: "touch-none" }));
    assert.equal(none.first_touch, null);
    assert.equal(none.last_touch, null);
  });

  it("backfills the first touch from a Checkout, and leaves an account that has one alone", async () => {
    const service = await world();
    const stripe = new FakeStripe(service);
    // A buyer with no account: the Checkout carries the touches, the claim makes the account.
    const started = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter", firstTouch: FIRST, lastTouch: LAST }, headers: DL });
    assert.equal(started.status, 200, await started.clone().text());
    const { sessionId } = (await started.json()) as { sessionId: string };
    assert.equal(stripe.sessions.get(sessionId)!.form.get("metadata[first_touch]"), touchJson({ ...FIRST }));
    stripe.pay(sessionId, "touch-buyer@example.com");
    const claimed = await emailSignIn(service, "touch-buyer@example.com", sessionId);
    const account = claimed.account as { id?: number };
    const person = await service.directory().getPerson(Number(JSON.parse(Buffer.from(claimed.token.split(".")[1]!, "base64url").toString()).sub));
    assert.ok(person);
    assert.deepEqual(stored(person!.first_touch), normalized(FIRST), "the Checkout's touch backfills the new account");
    assert.deepEqual(stored(person!.last_touch), normalized(LAST));
    void account;

    // An account that already has a first touch claims a plan: its first touch stays.
    const user = { id: 910000005, login: "touch-existing" };
    await signInPost(service, user, { firstTouch: { source: "joe", campaign: "own-first", at: NOW - 3 * DAY } });
    const paid = await service.request("POST", "/web/checkout/plan", { body: { plan: "plus", firstTouch: { source: "checkout", campaign: "other-first", at: NOW - 2 * HOUR }, lastTouch: { source: "checkout", campaign: "other-last", at: NOW - HOUR } }, headers: DL });
    assert.equal(paid.status, 200, await paid.clone().text());
    const { sessionId: paidSession } = (await paid.json()) as { sessionId: string };
    stripe.pay(paidSession, "existing@example.com");
    const again = await signInPost(service, user, {}, paidSession);
    const after = await personOf(service, again);
    assert.deepEqual(stored(after.first_touch), { source: "joe", medium: "", campaign: "own-first", content: "", ref: "", path: "", at: NOW - 3 * DAY });
    assert.deepEqual(stored(after.last_touch), { source: "checkout", medium: "", campaign: "other-last", content: "", ref: "", path: "", at: NOW - HOUR }, "the newer Checkout touch advances the last");
  });

  it("takes the touch from a Checkout before its webhook has come", async () => {
    const service = await world();
    const stripe = new FakeStripe(service);
    const started = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter", lastTouch: LAST }, headers: DL });
    assert.equal(started.status, 200, await started.clone().text());
    const { sessionId } = (await started.json()) as { sessionId: string };
    stripe.pay(sessionId, "early@example.com");
    // No webhook: the claim reads the Checkout itself.
    const claimed = await emailSignIn(service, "early@example.com", sessionId);
    const sub = JSON.parse(Buffer.from(claimed.token.split(".")[1]!, "base64url").toString()).sub as string;
    const person = await service.directory().getPerson(Number(sub));
    assert.deepEqual(stored(person!.first_touch), normalized(LAST), "a last touch alone is the earliest one we know");
    assert.deepEqual(stored(person!.last_touch), normalized(LAST));
    // The webhook later writes the same row without wiping them.
    const session = stripe.sessions.get(sessionId)!;
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false));
    const after = await service.directory().getPerson(Number(sub));
    assert.deepEqual(stored(after!.first_touch), normalized(LAST));
  });
});

describe("attribution: the other routes into an account", () => {
  it("stores the touches a Google sign-up carries", async () => {
    const service = await createService({ ...PAID_VARS, ...GOOGLE_VARS, ...KEYS }, { userEmail: true, email: true });
    service.clock.now = NOW;
    const stripe = new FakeStripe(service);
    const google = await FakeGoogle.create(service);
    const started = await service.request("POST", "/web/checkout/plan", { body: { plan: "starter" }, headers: DL });
    assert.equal(started.status, 200, await started.clone().text());
    const { sessionId } = (await started.json()) as { sessionId: string };
    stripe.pay(sessionId, "touch-google@example.com");
    const fragment = await googleRoundTrip(service, google, { sub: "110169484474386276334", email: "touch-google@example.com" });
    const response = await service.request("POST", "/web/auth/google/session", {
      body: { code: fragment.slice("signin=".length), state: PAGE_STATE, sessionId, firstTouch: FIRST, lastTouch: LAST },
      headers: DL,
    });
    assert.equal(response.status, 200, await response.clone().text());
    const person = await personOf(service, response);
    assert.deepEqual(stored(person.first_touch), normalized(FIRST));
    assert.deepEqual(stored(person.last_touch), normalized(LAST));
  });

  it("advances the last touch when dl's browser sign-in is approved", async () => {
    const service = await world();
    const signed = await signInPost(service, { id: 910000006, login: "touch-cli" }, { firstTouch: FIRST, lastTouch: LAST });
    const { token } = (await signed.json()) as { token: string };
    // A dl.new account's person row is keyed by the account number, not the GitHub id.
    const account = Number(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub);
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop" } })).json()) as { userCode: string };
    const newer = { source: "hn", medium: "social", campaign: "ask-hn", at: NOW - 60_000 };
    const approved = await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token, headers: DL, body: { lastTouch: newer } });
    assert.equal(approved.status, 200, await approved.clone().text());
    const person = await service.directory().getPerson(account);
    assert.deepEqual(stored(person!.last_touch), normalized(newer));
    assert.deepEqual(stored(person!.first_touch), normalized(FIRST));
  });
});
